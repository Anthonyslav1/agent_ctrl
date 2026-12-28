import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AdapterStatus, AgentKind, AppState, Task, TaskPreview, WorktreeAssignment } from "@acs/shared";
import { verifyCheckout } from "../worktrees.js";
import { createControlServer } from "../app.js";
import type { AgentAdapter } from "../adapters/AgentAdapter.js";
import { normalizeCodexRateLimits } from "../limits/codexRateLimits.js";
import { codexEnvironment } from "../adapters/CodexAppServerAdapter.js";
import { atReserve } from "../limits/autoHandover.js";
import { profileNames } from "../codexExtra.js";
import type { AccountAdapter } from "../codexAccounts.js";
import { resolveLimitStatus } from "../limits/limitStatus.js";

// A hosted Windows disk can take several seconds to flush one series of state changes.
vi.setConfig({ testTimeout: process.env.GITHUB_ACTIONS ? 90_000 : 45_000 });

type Turn = Parameters<AgentAdapter["startSession"]>[0];
const servers: Array<{ close(): unknown }> = [];
afterEach(() => {
  servers.splice(0).forEach(s => s.close());
  vi.unstubAllEnvs();
});

function status(id: AgentKind): AdapterStatus {
  const lastCheckedAt = new Date().toISOString();
  return { id, label: id, installed: true, health: "ready", authStatus: "authenticated", executionMode: "managed",
    lastCheckedAt, limits: { adapterId: id, label: id, source: "unavailable", level: "unknown", thresholdPercent: 50, lastCheckedAt, message: "" },
    capabilities: { startSession: true, resumeSession: true, streamEvents: true, interrupt: true, semanticControl: true,
      approvalGatedMutation: true, desktopObservation: false } };
}

function signal(five: number, week: number) {
  return normalizeCodexRateLimits({ rateLimits: {
    primary: { windowDurationMins: 300, usedPercent: 100 - five },
    secondary: { windowDurationMins: 10080, usedPercent: 100 - week },
  } });
}

const names = ["team-a", "team-b", "team-c", "team-d", "team-e"];

async function fixture(live = false, pooled = false, managed = false) {
  if (managed) vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "1");
  vi.stubEnv("AGENT_CONTROL_LIVE_AGENTS", live ? "1" : "0");
  const root = mkdtempSync(join(tmpdir(), "acs-parallel-"));
  const cwd = join(root, "sample repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  if (live) {
    git("init", "-q", cwd);
    writeFileSync(join(cwd, "note.txt"), "original");
    git("-C", cwd, "add", "note.txt");
    git("-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    writeFileSync(join(cwd, "note.txt"), "unsaved");
  }
  const turns: Turn[] = [];
  const held = new Map<string, () => void>();
  const used: number[] = [];
  const interrupted: number[] = [];
  const accounts = Array.from({ length: 6 }, (_, i) => ({ identity: "private-login-" + i, five: 79, week: 62, missing: false }));
  const adapter = (id: AgentKind, slot = 0): AgentAdapter => ({
    id, label: id, async detect() { return status(id); }, async checkLimits() { return status(id).limits; },
    async startSession(input) {
      used.push(slot);
      turns.push(input);
      input.callbacks.onStatus("running");
      await new Promise<void>(resolve => held.set(input.session.id, resolve));
    },
    async sendMessage() {},
    async interrupt(sessionId) {
      interrupted.push(slot);
      const turn = turns.find(t => t.session.id === sessionId);
      if (!turn || !held.has(sessionId)) return false;
      turn.callbacks.onStatus("interrupted");
      held.get(sessionId)!();
      held.delete(sessionId);
      return true;
    },
  });
  const limits = { five: 83, week: 65, claude: 72 };
  const clients = new Map<number, AccountAdapter>();
  const client = (slot: number) => {
    if (!clients.has(slot)) clients.set(slot, {
      ...adapter("codex", slot),
      async inspectAccount() {
        const a = accounts[slot];
        if (a.missing) throw new Error("Unavailable");
        return { identity: a.identity || undefined, signal: a.identity ? signal(a.five, a.week) : undefined };
      },
    });
    return clients.get(slot)!;
  };
  const service = await createControlServer({
    cwd: live ? cwd : root, dataDir: join(root, "data"), worktreeRoot: join(root, "worktrees"),
    port: 0, adapterStatuses: [status("codex"), status("claude")], adapters: { codex: adapter("codex"), claude: adapter("claude") },
    codexAccountFactory: pooled ? client : undefined,
    codexExtra: managed ? { profiles: names, client } : undefined,
    usageReader: async ({ adapterId }) => adapterId === "codex" ? signal(limits.five, limits.week) : { remainingPercent: limits.claude },
  });
  await new Promise<void>(resolve => service.server.listen(0, service.host, resolve));
  servers.push(service.server);
  const address = service.server.address();
  if (!address || typeof address === "string") throw new Error();
  const api = async (path: string, body?: unknown, method = body ? "POST" : "GET") => {
    const res = await fetch("http://127.0.0.1:" + address.port + "/api/" + path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const result = await res.json();
    if (!res.ok) throw new Error(JSON.stringify(result));
    return result;
  };
  const state = (): AppState => service.store.snapshot();
  const projectId = state().projects[0].id;
  await api("projects/" + projectId, { primaryAgentProfileId: "codex/default", orchestration: { workerProfileIds: ["claude/default", "codex/default"] } }, "PATCH");
  const plan = (worktrees?: WorktreeAssignment[]) => api("tasks/preview", { projectId, prompt: "Review the outline", worktrees }) as Promise<TaskPreview>;
  const start = (p: TaskPreview) => api("task-previews/" + p.id + "/approve", {}) as Promise<Task>;
  const finish = (turn: Turn) => { turn.callbacks.onStatus("completed"); held.get(turn.session.id)?.(); };
  const configure = (slot: number, action = "enable") => api("codex-accounts/" + slot, { action });
  return { git, turns, held, api, limits, state, start, plan, finish, cwd, accounts, configure, used, interrupted, clients };
}

function turnReport(state: AppState) {
  return JSON.stringify(state.sessions.map(s => [s.status, s.transcript.at(-1)?.message]));
}

const rows: WorktreeAssignment[] = [
  { profileId: "codex/default", instruction: "Change the title", mode: "may_modify" },
  { profileId: "claude/default", instruction: "Change the footer", mode: "may_modify" },
];

it("sets CODEX_HOME only for the additional login and keeps shared API keys out", () => {
  vi.stubEnv("CODEX_HOME", "initial");
  vi.stubEnv("OPENAI_API_KEY", "fixture-key");
  const env = codexEnvironment("second");
  expect(env.CODEX_HOME).toBe("second");
  expect(env.OPENAI_API_KEY).toBeUndefined();
  expect(process.env.CODEX_HOME).toBe("initial");
});

it("accepts unique Codex Extra aliases and rejects path names, duplicates and extra slots", () => {
  expect(profileNames({ version: 1, profiles: names })).toEqual(names);
  for (const profiles of [["a"], ["a", "a"], ["a", "../b"], ["a", "C:\\tmp"], [...names, "sixth"]]) {
    expect(() => profileNames({ version: 1, profiles })).toThrow();
  }
});

it.each(["five", "week"] as const)("Codex Extra hands off a running task on the %s window at 10% remaining", async key => {
  const f = await fixture(false, false, true);
  const profiles = () => f.state().agentProfiles.filter(p => p.codexAccount);
  expect(profiles().map(p => p.codexAccount?.profile)).toEqual(names);
  await expect(f.configure(2, "disable")).rejects.toThrow("Codex Extra");
  await expect(f.api("providers/codex/action", { action: "sign_in" })).rejects.toThrow("Codex Extra");
  await f.start(await f.plan());
  expect(f.used).toEqual([1]);
  f.turns[0].callbacks.onMessage("assistant", "Verified rounding");
  for (let slot = 1; slot <= names.length; slot++) {
    f.accounts[slot][key] = 10.1;
    await f.api("health");
    expect(f.interrupted).toHaveLength(slot - 1);
    // The first account recovers just before the last one reaches its reserve.
    if (slot === names.length) f.accounts[1][key] = 92;
    f.accounts[slot][key] = 10;
    // The adapter's reserve notification must initiate the refresh without an operator or cockpit.
    f.clients.get(slot)!.onReserve!();
    await vi.waitFor(() => expect(f.state().handoverRecords).toHaveLength(slot), { timeout: 5000 });
    expect(profiles()[slot - 1].codexAccount?.state).toBe("reserve");
    expect(f.used).toEqual([1, 2, 3, 4, 5, 1].slice(0, slot + 1));
    if (slot === 1) expect(f.turns[1].prompt).toContain("Verified rounding");
  }
  expect(f.interrupted).toEqual([1, 2, 3, 4, 5]);
  // With nobody left to receive the task, never abort an in-flight read until
  // the provider refuses it. Preserve exactly one checkpoint on refusal.
  f.accounts[1][key] = 10;
  await f.api("health");
  expect(f.interrupted).toEqual([1, 2, 3, 4, 5]);
  expect(f.state().providerDiagnostics.find(d => d.adapterId === "codex")?.status).toBe("unavailable");
  const last = f.turns[5];
  last.callbacks.onEvent("error", "Usage limit exceeded");
  last.callbacks.onStatus("failed");
  f.held.get(last.session.id)?.();
  await vi.waitFor(() => expect(f.state().handoverRecords.filter(h => h.status === "pending")).toHaveLength(1));
  expect(f.used).toEqual([1, 2, 3, 4, 5, 1]);
});

it("skips unavailable Codex Extra profiles, blocks false readiness and recovers after a refresh", async () => {
  const f = await fixture(false, false, true);
  const diagnostic = () => f.state().providerDiagnostics.find(d => d.adapterId === "codex");
  for (const a of f.accounts) a.missing = true;
  await f.api("health");
  expect(diagnostic()?.status).toBe("unavailable");
  expect(f.state().agentProfiles.filter(p => p.codexAccount?.state === "ready")).toHaveLength(0);
  f.accounts[3].missing = false;
  await f.api("health");
  expect(diagnostic()?.status).toBe("ready");
  await f.start(await f.plan());
  expect(f.used).toEqual([3]);
  f.finish(f.turns[0]);
});

it.each(["five", "week"] as const)("hands off a live read across five isolated Codex accounts at the %s boundary", async key => {
  const f = await fixture(false, true);
  for (const slot of [5, 3, 2, 4]) await f.configure(slot);
  const preview = await f.plan();
  await f.start(preview);
  expect(f.used).toEqual([1]);
  const first = f.turns[0];
  first.callbacks.onMessage("assistant", "Checked the voucher rounding rule");
  f.accounts[1][key] = 10.1;
  await f.api("health");
  expect(f.interrupted).toEqual([]);
  for (const slot of [1, 2, 3, 4, 5]) {
    f.accounts[slot][key] = 10;
    await f.api("health");
    await vi.waitFor(() => expect(f.state().handoverRecords).toHaveLength(slot), { timeout: 5000 });
    expect(f.used).toEqual([1, 2, 3, 4, 5].slice(0, slot + 1));
    if (slot === 1) {
      expect(f.turns[1].session.id).not.toBe(first.session.id);
      expect(f.turns[1].session.stepId).toBe(first.session.stepId);
      expect(f.turns[1].prompt).toContain("Checked the voucher rounding rule");
    }
    if (slot === 4) {
      // A refused read only stops once a receiver is available. A hard limit saves a checkpoint.
      const last = f.turns[4];
      last.callbacks.onEvent("error", "Usage limit exceeded");
      last.callbacks.onStatus("failed");
      f.held.get(last.session.id)?.();
      await vi.waitFor(() => expect(f.state().handoverRecords).toHaveLength(5));
    }
  }
  expect(f.interrupted).toEqual([1, 2, 3, 4]);
  expect(f.state().handoverRecords.filter(h => h.status === "pending")).toHaveLength(1);
  expect(JSON.stringify(f.state())).not.toContain("private-login-");
});

it("skips duplicated, offline and signed-out accounts, then wraps from slot five on the next task", async () => {
  const f = await fixture(false, true);
  f.accounts[2].identity = f.accounts[1].identity;
  f.accounts[3].missing = true;
  f.accounts[4].identity = "";
  for (const i of [2, 3, 4, 5]) await f.configure(i);
  const states = () => f.state().agentProfiles.filter(p => p.codexAccount).map(p => p.codexAccount!.state);
  expect(states()).toEqual(["ready", "duplicate", "unavailable", "signed_out", "ready"]);
  f.accounts[1].week = 9;
  await f.api("health");
  await f.start(await f.plan());
  expect(f.used).toEqual([5]);
  await expect(f.configure(5, "disable")).rejects.toThrow();
  f.accounts[1].week = 95;
  f.accounts[5].five = 10;
  await f.api("health");
  await vi.waitFor(() => expect(f.used).toEqual([5, 1]));
  expect(f.interrupted).toEqual([5]);
  await expect(f.configure(6)).rejects.toThrow();
});

it("returns to a recovered Codex account and never switches providers when the entire pool is low", async () => {
  const f = await fixture(false, true);
  await f.configure(2);
  await f.start(await f.plan());
  f.accounts[1].week = 10;
  await f.api("health");
  await vi.waitFor(() => expect(f.used).toEqual([1, 2]));
  f.accounts[1].week = 98;
  f.accounts[2].five = 9;
  await f.api("health");
  await vi.waitFor(() => expect(f.used).toEqual([1, 2, 1]));
  expect(f.interrupted).toEqual([1, 2]);
  f.accounts[1].five = 0;
  await f.api("health");
  expect(f.used).toEqual([1, 2, 1]);
  const t = f.turns[2];
  t.callbacks.onEvent("error", "Usage limit exceeded");
  t.callbacks.onStatus("failed");
  f.held.get(t.session.id)?.();
  await vi.waitFor(() => expect(f.state().handoverRecords.find(h => h.status === "pending")).toBeDefined());
  expect(f.used).toEqual([1, 2, 1]);
});

it("moves a pending edit to a fresh Codex approval on the same branch, skipping low weekly capacity", async () => {
  const f = await fixture(false, true);
  await f.configure(2);
  await f.configure(3);
  await f.start(await f.plan(rows.slice(0, 1)));
  const before = f.state().approvals[0];
  f.accounts[1].five = 10;
  f.accounts[2].week = 9;
  await f.api("health");
  const after = f.state().approvals.find(a => a.status === "pending")!;
  expect(after.profileId).toBe("codex/account/3");
  expect(after.projectId).toBe(before.projectId);
  expect(f.used).toEqual([]);
  await expect(f.api("approvals/" + before.id + "/approve", {})).rejects.toThrow();
  await f.api("approvals/" + after.id + "/approve", {});
  expect(f.used).toEqual([3]);
  expect(f.turns[0].mode).toBe("may_modify");
});

it("keeps 10.1%, rotates on either boundary, ignores stale answers", () => {
  for (const [five, week, label] of [[10, 99, "5-hour limit"], [99, 10, "Weekly limit"], [10.1, 100, undefined]] as const) {
    const status = resolveLimitStatus({ adapterId: "codex", label: "Codex", providerLimit: signal(five, week) });
    expect(atReserve({ limits: status, label: "Codex" })?.window).toBe(label);
    expect(atReserve({ limits: { ...status, latestReadUnanswered: true }, label: "Codex" })).toBeUndefined();
  }
});

it.each(["week", "five"] as const)("hands a running read to the other agent exactly once at the %s limit", async (key) => {
  const f = await fixture();
  const preview = await f.plan();
  expect(preview.delegationPlan).toBeDefined();
  await f.start(preview);
  expect(f.turns[0].session.adapterId).toBe("codex");
  f.limits[key] = 10;
  await f.api("health");
  await f.api("health");
  await vi.waitFor(() => expect(f.turns).toHaveLength(2));
  expect(f.turns[1].session.adapterId).toBe("claude");
  expect(f.turns[1].prompt).toContain("10% remaining");
  expect(f.held.size).toBe(1);
  expect(f.state().handoverRecords.filter(h => h.status === "continued")).toHaveLength(1);
});

it("creates two clean branches at Start, with two independent approvals and writer locks", async () => {
  const f = await fixture(true);
  const preview = await f.plan(rows);
  expect(f.git("-C", f.cwd, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  await f.start(preview);
  await expect(f.start(preview)).rejects.toThrow();
  const pending = f.state().approvals.filter(a => a.status === "pending");
  expect(pending).toHaveLength(2);
  expect(f.turns).toHaveLength(0);
  for (const a of pending) await f.api("approvals/" + a.id + "/approve", {});
  await vi.waitFor(() => expect(f.turns, turnReport(f.state())).toHaveLength(2), { timeout: 40_000 });
  expect(new Set(f.turns.map(t => t.cwd)).size).toBe(2);
  expect(Object.values(f.state().projectLocks).filter(l => l.holder)).toHaveLength(2);
  for (const t of f.turns) {
    expect(f.git("-C", t.cwd, "branch", "--show-current")).toContain("agent-ctrl/" + t.session.adapterId);
    expect(readFileSync(join(t.cwd, "note.txt"), "utf8")).toBe("original");
    f.finish(t);
  }
  expect(readFileSync(join(f.cwd, "note.txt"), "utf8")).toBe("unsaved");
  await vi.waitFor(() => expect(Object.values(f.state().projectLocks).some(l => l.holder)).toBe(false), { timeout: 40_000 });
});

it("refuses an unrelated repository even if its branch has the assigned name", async () => {
  const f = await fixture(true);
  await f.start(await f.plan(rows.slice(0, 1)));
  const projects = f.state().projects;
  const lane = projects.find(p => p.worktree)!;
  const parent = projects.find(p => p.id === lane.worktree!.parentId)!;
  await expect(verifyCheckout(lane, parent)).resolves.toBeUndefined();
  const other = mkdtempSync(join(tmpdir(), "acs-unrelated-"));
  f.git("clone", "-q", "--no-local", f.cwd, other);
  f.git("-C", other, "switch", "-q", "-c", lane.worktree!.branch);
  expect(f.git("-C", other, "branch", "--show-current").trimEnd()).toBe(lane.worktree!.branch);
  await expect(verifyCheckout({ ...lane, rootPath: other }, parent)).rejects.toThrow("worktree or branch changed");
});

it("refuses to start a writer if someone switched the assigned branch outside the app", async () => {
  const f = await fixture(true);
  await f.start(await f.plan(rows.slice(0, 1)));
  const lane = f.state().projects.find(p => p.worktree)!;
  f.git("-C", lane.rootPath, "switch", "-q", "-c", "other-branch");
  await f.api("approvals/" + f.state().approvals[0].id + "/approve", {});
  await vi.waitFor(() => expect(f.state().approvals[0].status).toBe("failed"), { timeout: 40_000 });
  expect(f.turns).toHaveLength(0);
  expect(Object.values(f.state().projectLocks).some(l => l.holder)).toBe(false);
});

it("stops automatic retries if both agents refuse before their usage readings update", async () => {
  const f = await fixture();
  await f.start(await f.plan());
  for (const index of [0, 1]) {
    await vi.waitFor(() => expect(f.turns).toHaveLength(index + 1));
    const t = f.turns[index];
    t.callbacks.onEvent("error", "Usage limit exceeded");
    t.callbacks.onStatus("failed");
    f.held.get(t.session.id)?.();
  }
  await vi.waitFor(() => expect(f.state().handoverRecords).toHaveLength(2));
  expect(f.turns).toHaveLength(2);
  const paused = f.state().handoverRecords.find(h => h.status === "pending");
  expect(paused).toBeDefined();
  expect(paused?.quota?.remaining).toBeUndefined();
  expect(paused?.suggestedAdapterId).toBeUndefined();
});

it("replaces a pending writer and requires a new approval without creating files in Safe mode", async () => {
  const f = await fixture();
  await f.start(await f.plan(rows.slice(0, 1)));
  const old = f.state().approvals[0];
  f.limits.week = 9;
  await f.api("health");
  expect(f.turns).toHaveLength(0);
  expect(f.state().approvals.find(a => a.status === "pending")?.adapterId).toBe("claude");
  await expect(f.api("approvals/" + old.id + "/approve", {})).rejects.toThrow();
  const lane = f.state().projects.find(p => p.worktree)!;
  expect(existsSync(lane.rootPath)).toBe(false);
});

it("preserves edit permissions on the original turn and queues a fresh approval on provider refusal", async () => {
  const f = await fixture(true);
  await f.start(await f.plan(rows.slice(0, 1)));
  await f.api("approvals/" + f.state().approvals[0].id + "/approve", {});
  await vi.waitFor(() => expect(f.turns.length, turnReport(f.state())).toBe(1), { timeout: 40_000 });
  const writer = f.turns[0];
  f.limits.five = 10;
  await f.api("health");
  expect(f.held.has(writer.session.id)).toBe(true);
  writer.callbacks.onEvent("error", "Rate limit exceeded");
  writer.callbacks.onStatus("failed");
  f.held.get(writer.session.id)?.();
  await vi.waitFor(() => expect(f.state().approvals.find(a => a.status === "pending")?.adapterId).toBe("claude"), { timeout: 40_000 });
  expect(f.turns).toHaveLength(1);
  expect(f.state().handoverRecords).toHaveLength(1);
  expect(Object.values(f.state().projectLocks).some(l => l.holder)).toBe(false);
});

it("pauses when neither agent has room and never creates a duplicate request", async () => {
  const f = await fixture();
  f.limits.five = 10;
  f.limits.claude = 0;
  await f.api("health");
  await f.start(await f.plan(rows.slice(0, 1)));
  await f.api("health");
  expect(f.turns).toHaveLength(0);
  expect(f.state().handoverRecords).toHaveLength(1);
  expect(f.state().handoverRecords[0].status).toBe("pending");
  expect(f.state().approvals.filter(a => a.status === "pending")).toHaveLength(0);
  f.limits.claude = 55;
  await f.api("health");
  expect(f.state().handoverRecords[0].suggestedAdapterId).toBe("claude");
  expect(f.turns).toHaveLength(0);
});

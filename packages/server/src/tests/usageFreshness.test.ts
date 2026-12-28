import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { AdapterStatus, AgentKind, AgentLimitStatus, AppState } from "@acs/shared";
import { createControlServer } from "../app.js";
import { KEEP_UNANSWERED_FIGURE_MS, PLAN_FRESH_FOR_MS, USAGE_FRESH_FOR_MS, USAGE_REFRESH_INTERVAL_MS } from "../limits/freshness.js";
import type { LimitSignal } from "../limits/limitStatus.js";
import { rememberingLastFigure, type LimitReader } from "../limits/providerProbes.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/**
 * Plays the read of the agents' usage figures. Codex and Antigravity answer with a figure the test can
 * change; Claude Code and Ollama report none, as in the app. It counts reads and how many ran at once.
 */
class StandInUsage {
  codexRemaining: number | undefined = 62;
  reads = 0;
  running = 0;
  mostAtOnce = 0;
  private release: (() => void) | undefined;
  private held: Promise<void> | undefined;

  /** Makes every read wait until `letGo` is called. */
  hold(): void {
    this.held = new Promise<void>((resolve) => { this.release = resolve; });
  }

  letGo(): void {
    this.release?.();
    this.held = undefined;
  }

  readonly read: LimitReader = async ({ adapterId }) => {
    if (adapterId !== "codex") return undefined;
    this.reads += 1;
    this.running += 1;
    this.mostAtOnce = Math.max(this.mostAtOnce, this.running);
    try {
      if (this.held) await this.held;
      return this.codexRemaining === undefined ? undefined : ({ remainingPercent: this.codexRemaining, window: "5-hour limit" } satisfies LimitSignal);
    } finally {
      this.running -= 1;
    }
  };
}

describe("freshness of usage figures", () => {
  const servers: Array<{ close: () => void }> = [];
  const sockets: WebSocket[] = [];

  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.terminate();
    for (const server of servers.splice(0)) server.close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  async function start(reader: LimitReader) {
    // Only the interval and the clock are stood in for. Requests and sockets run on real timers.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const cwd = mkdtempSync(join(tmpdir(), "acs-usage-test-"));
    const control = await createControlServer({
      cwd,
      port: 0,
      adapterStatuses: (["codex", "claude", "antigravity", "ollama"] as AgentKind[]).map(status),
      usageReader: reader,
      policyPath: join(cwd, "no-policy.json"),
    });
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);
    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;
    const codex = async () => ((await (await fetch(`${baseUrl}/api/state`)).json()) as AppState).adapters.find((adapter) => adapter.id === "codex")!.limits;
    const askFromTaskInfo = async () => (await (await fetch(`${baseUrl}/api/usage/refresh`, { method: "POST" })).json()) as { refreshed: boolean; limits: AgentLimitStatus[] };
    const connect = () => new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/api/events`);
      sockets.push(socket);
      socket.once("open", () => resolve(socket));
      socket.once("error", reject);
    });
    return { baseUrl, codex, askFromTaskInfo, connect };
  }

  it("reads once at start-up and not again when the state is fetched", async () => {
    const usage = new StandInUsage();
    const { codex } = await start(usage.read);
    expect(usage.reads).toBe(1);

    for (let index = 0; index < 5; index += 1) await codex();
    expect(usage.reads).toBe(1);
    const limits = await codex();
    expect(limits.source).toBe("provider");
    expect(limits.remainingPercent).toBe(62);
  });

  it("starts no reads on a timer while no cockpit is connected", async () => {
    const usage = new StandInUsage();
    await start(usage.read);

    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(usage.reads).toBe(1);
  });

  it("reads every two minutes while a cockpit is connected, and stops when it leaves", async () => {
    const usage = new StandInUsage();
    const { codex, connect } = await start(usage.read);
    const socket = await connect();
    // The figures were read a moment ago, so connecting does not read them again.
    expect(usage.reads).toBe(1);

    usage.codexRemaining = 48;
    await vi.advanceTimersByTimeAsync(2 * MINUTE - SECOND);
    expect(usage.reads).toBe(1);
    expect((await codex()).remainingPercent).toBe(62);

    await vi.advanceTimersByTimeAsync(SECOND);
    await waitFor(async () => usage.reads === 2);
    await waitFor(async () => (await codex()).remainingPercent === 48);
    const read = await codex();
    expect(Date.now() - new Date(read.lastCheckedAt).getTime()).toBeLessThan(SECOND);

    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await waitFor(async () => usage.reads === 3);

    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.close();
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 100));
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(usage.reads).toBe(3);
  });

  it("reads when a cockpit connects after a pause", async () => {
    const usage = new StandInUsage();
    const { codex, connect } = await start(usage.read);
    usage.codexRemaining = 40;
    vi.setSystemTime(Date.now() + 10 * MINUTE);

    await connect();
    await waitFor(async () => usage.reads === 2);
    await waitFor(async () => (await codex()).remainingPercent === 40);
  });

  it("reads when Task info opens, unless the figures are less than half a minute old", async () => {
    const usage = new StandInUsage();
    const { askFromTaskInfo } = await start(usage.read);

    const early = await askFromTaskInfo();
    expect(early.refreshed).toBe(false);
    expect(usage.reads).toBe(1);

    usage.codexRemaining = 33;
    vi.setSystemTime(Date.now() + 31 * SECOND);
    const later = await askFromTaskInfo();
    expect(later.refreshed).toBe(true);
    expect(usage.reads).toBe(2);
    expect(later.limits.find((limit) => limit.adapterId === "codex")?.remainingPercent).toBe(33);

    // The read just made counts as fresh for the next half minute.
    expect((await askFromTaskInfo()).refreshed).toBe(false);
    expect(usage.reads).toBe(2);
  });

  it("never runs two reads at once, whoever asks", async () => {
    const usage = new StandInUsage();
    const { baseUrl, askFromTaskInfo, connect } = await start(usage.read);
    await connect();
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    usage.hold();

    const fromTaskInfo = [askFromTaskInfo(), askFromTaskInfo(), askFromTaskInfo()];
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await waitFor(async () => usage.running === 1);
    // "Check agents again" asks for the readiness checks as well. It waits for the read that is running.
    const checkAgain = fetch(`${baseUrl}/api/health`).then((response) => response.json());
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(usage.running).toBe(1);
    expect(usage.reads).toBe(2);

    usage.letGo();
    const answers = await Promise.all(fromTaskInfo);
    expect(answers.every((answer) => answer.refreshed)).toBe(true);
    await checkAgain;
    expect(usage.mostAtOnce).toBe(1);
    expect(usage.reads).toBe(3);
  });

  it("shows a figure kept after an unanswered read with the time it was read, and as unknown once it is too old", async () => {
    const usage = new StandInUsage();
    const { codex, askFromTaskInfo } = await start(rememberingLastFigure(usage.read, () => Date.now()));
    const firstRead = (await codex()).lastCheckedAt;
    expect((await codex()).figureReadAt).toBe(firstRead);
    expect((await codex()).latestReadUnanswered).toBeUndefined();

    usage.codexRemaining = undefined;
    vi.setSystemTime(Date.now() + 4 * MINUTE);
    await askFromTaskInfo();
    const kept = await codex();
    expect(kept.source).toBe("provider");
    expect(kept.remainingPercent).toBe(62);
    expect(kept.latestReadUnanswered).toBe(true);
    expect(Math.abs(new Date(kept.figureReadAt!).getTime() - new Date(firstRead).getTime())).toBeLessThan(SECOND);
    expect(new Date(kept.lastCheckedAt).getTime() - new Date(kept.figureReadAt!).getTime()).toBeGreaterThanOrEqual(4 * MINUTE - SECOND);

    vi.setSystemTime(Date.now() + 7 * MINUTE);
    await askFromTaskInfo();
    const unknown = await codex();
    expect(unknown.source).toBe("unavailable");
    expect(unknown.remainingPercent).toBeUndefined();
    expect(unknown.figureReadAt).toBeUndefined();
    expect(unknown.latestReadUnanswered).toBeUndefined();
  });

  it("keeps an unanswered figure up to the limit the one rule sets, and not past it", async () => {
    const usage = new StandInUsage();
    const { codex, askFromTaskInfo } = await start(rememberingLastFigure(usage.read, () => Date.now()));
    usage.codexRemaining = undefined;

    // Each ask is far enough from the last one to start a read of its own.
    vi.setSystemTime(Date.now() + KEEP_UNANSWERED_FIGURE_MS - USAGE_FRESH_FOR_MS - SECOND);
    expect((await askFromTaskInfo()).refreshed).toBe(true);
    expect((await codex()).remainingPercent).toBe(62);

    vi.setSystemTime(Date.now() + USAGE_FRESH_FOR_MS + 2 * SECOND);
    expect((await askFromTaskInfo()).refreshed).toBe(true);
    expect((await codex()).source).toBe("unavailable");
  });

  it("takes every age limit from the one file that sets them", () => {
    expect(USAGE_REFRESH_INTERVAL_MS).toBe(2 * MINUTE);
    expect(USAGE_FRESH_FOR_MS).toBe(30 * SECOND);
    expect(PLAN_FRESH_FOR_MS).toBe(5 * SECOND);
    expect(KEEP_UNANSWERED_FIGURE_MS).toBe(10 * MINUTE);
    // A kept figure outlives several regular reads, so one missed read never empties the card.
    expect(KEEP_UNANSWERED_FIGURE_MS).toBeGreaterThan(2 * USAGE_REFRESH_INTERVAL_MS);
    expect(USAGE_FRESH_FOR_MS).toBeLessThan(USAGE_REFRESH_INTERVAL_MS);
  });

  it("uses the agent's own figure over a configured one, and the configured one where the agent reports none", async () => {
    vi.stubEnv("AGENT_CONTROL_LIMIT_CODEX_REMAINING", "90");
    vi.stubEnv("AGENT_CONTROL_LIMIT_CLAUDE_REMAINING", "50");
    const usage = new StandInUsage();
    const { baseUrl } = await start(usage.read);

    const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as AppState;
    const codex = state.adapters.find((adapter) => adapter.id === "codex")!.limits;
    const claude = state.adapters.find((adapter) => adapter.id === "claude")!.limits;
    expect(codex.source).toBe("provider");
    expect(codex.remainingPercent).toBe(62);
    expect(codex.configuredIgnored).toBe(true);
    expect(claude.source).toBe("configured");
    expect(claude.remainingPercent).toBe(50);
    expect(claude.configuredIgnored).toBeUndefined();
    expect(state.agentProfiles.find((profile) => profile.id === "codex/default")?.limits.remainingPercent).toBe(62);
  });

  it("reads again before a plan is built, so the plan is routed with the figure of that moment", async () => {
    const usage = new StandInUsage();
    const { baseUrl } = await start(usage.read);
    usage.codexRemaining = 0;
    vi.setSystemTime(Date.now() + 6 * SECOND);

    const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as AppState;
    const response = await fetch(`${baseUrl}/api/tasks/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: state.projects[0]!.id, prompt: "Read README.md and say what it is for. Do not modify any files." }),
    });
    expect(response.status).toBeLessThan(300);
    expect(usage.reads).toBe(2);
    const after = (await (await fetch(`${baseUrl}/api/state`)).json()) as AppState;
    expect(after.adapters.find((adapter) => adapter.id === "codex")?.limits.remainingPercent).toBe(0);
  });
});

function status(id: AgentKind): AdapterStatus {
  const labels: Record<AgentKind, string> = { codex: "Codex", claude: "Claude Code", antigravity: "Antigravity", ollama: "Ollama" };
  const checkedAt = new Date().toISOString();
  return {
    id,
    label: labels[id],
    health: id === "ollama" ? "missing" : "ready",
    installed: id !== "ollama",
    authStatus: "unknown",
    executionMode: id === "antigravity" ? "managed_read_only" : "managed",
    capabilities: {
      startSession: true,
      resumeSession: true,
      streamEvents: true,
      interrupt: true,
      semanticControl: true,
      desktopObservation: id === "antigravity",
      approvalGatedMutation: id !== "antigravity",
    },
    limits: {
      adapterId: id,
      label: labels[id],
      source: "unavailable",
      level: "unknown",
      message: "Not read yet.",
      thresholdPercent: 50,
      lastCheckedAt: checkedAt,
    },
    lastCheckedAt: checkedAt,
  };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for condition.");
}

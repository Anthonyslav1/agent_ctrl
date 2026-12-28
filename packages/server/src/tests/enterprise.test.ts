import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { AdapterStatus, AgentKind, AppState, ApprovalRequest, Project, Task, TaskPreview } from "@acs/shared";
import { createControlServer, type ControlServerOptions } from "../app.js";
import { findBinary } from "../adapters/processUtils.js";
import { AuditLog } from "../audit.js";
import { loadPolicy } from "../policy.js";

// A hosted Windows disk can take several seconds to flush one series of state changes.
vi.setConfig({ testTimeout: process.env.GITHUB_ACTIONS ? 90_000 : 45_000 });

describe("deployment controls", () => {
  // Each of these tests starts a service. On its own that takes well under a second, but the first one
  // ran past the 5-second default when the whole suite ran in parallel on a busy machine.

  const servers: Array<{ close: () => void }> = [];

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
    vi.unstubAllEnvs();
  });

  async function start(options: Partial<ControlServerOptions> = {}) {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
    const cwd = mkdtempSync(join(tmpdir(), "acs-deploy-"));
    const control = await createControlServer({
      cwd,
      port: 0,
      adapterStatuses: adapterStatuses(),
      policyPath: join(cwd, "no-policy.json"),
      allowScriptedPlanStart: true,
      ...options,
    });
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);
    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    return { cwd, port, baseUrl: `http://127.0.0.1:${port}`, store: control.store };
  }

  describe("requests to the local service", () => {
    it("accepts its own page and local tools, and refuses other pages", async () => {
      const { port } = await start();

      expect((await call(port, "GET", "/api/state")).status).toBe(200);
      expect((await call(port, "GET", "/api/state", { Origin: `http://127.0.0.1:${port}` })).status).toBe(200);
      expect((await call(port, "GET", "/api/state", { Origin: `http://localhost:${port}`, Host: `localhost:${port}` })).status).toBe(200);

      const otherSite = await call(port, "POST", "/api/setup/complete", { Origin: "https://example.com" }, { liveExecutionEnabled: true });
      expect(otherSite.status).toBe(403);
      expect(otherSite.body.code).toBe("ORIGIN_NOT_ALLOWED");

      const otherLocalApp = await call(port, "GET", "/api/state", { Origin: "http://localhost:3000" });
      expect(otherLocalApp.status).toBe(403);

      const sandboxed = await call(port, "GET", "/api/state", { Origin: "null" });
      expect(sandboxed.status).toBe(403);

      const crossSiteWithoutOrigin = await call(port, "GET", "/api/backups/export", { "Sec-Fetch-Site": "cross-site" });
      expect(crossSiteWithoutOrigin.status).toBe(403);

      const rebound = await call(port, "GET", "/api/state", { Host: `attacker.example:${port}` });
      expect(rebound.status).toBe(403);
      expect(rebound.body.code).toBe("HOST_NOT_ALLOWED");

      const state = (await call(port, "GET", "/api/state")).body as unknown as AppState;
      expect(state.globalSettings.onboarding.status).not.toBe("completed");
      expect(state.liveAgentsEnabled).toBe(false);
    });

    it("refuses the event socket to other pages", async () => {
      const { port } = await start();
      expect(await socketOpens(port, `http://127.0.0.1:${port}`)).toBe(true);
      expect(await socketOpens(port, undefined)).toBe(true);
      expect(await socketOpens(port, "https://example.com")).toBe(false);
      expect(await socketOpens(port, "http://localhost:3000")).toBe(false);
    });

    it("requires the session secret when one is set", async () => {
      const { port } = await start({ sessionToken: "a-secret-for-this-launch" });

      const without = await call(port, "GET", "/api/state");
      expect(without.status).toBe(401);
      expect(without.body.code).toBe("SESSION_REQUIRED");
      expect((await call(port, "GET", "/api/state", { Cookie: "agent_ctrl_session=wrong-secret-for-launch" })).status).toBe(401);
      expect((await call(port, "GET", "/api/state", { Cookie: "theme=dark; agent_ctrl_session=a-secret-for-this-launch" })).status).toBe(200);
      expect((await call(port, "GET", "/api/state", { "X-Agent-Ctrl-Token": "a-secret-for-this-launch" })).status).toBe(200);

      expect(await socketOpens(port, `http://127.0.0.1:${port}`)).toBe(false);
      expect(await socketOpens(port, `http://127.0.0.1:${port}`, { Cookie: "agent_ctrl_session=a-secret-for-this-launch" })).toBe(true);
      // With a secret set, a development page on this machine is no longer trusted.
      expect((await call(port, "GET", "/api/state", { Origin: "http://127.0.0.1:5173", Cookie: "agent_ctrl_session=a-secret-for-this-launch" })).status).toBe(403);
    });
  });

  describe("pages on other local addresses", () => {
    it("accepts no other page unless it is named", async () => {
      const { port } = await start();
      expect((await call(port, "GET", "/api/state", { Origin: "http://127.0.0.1:5173" })).status).toBe(403);

      const named = await start({ allowedOrigins: ["http://127.0.0.1:5173"] });
      expect((await call(named.port, "GET", "/api/state", { Origin: "http://127.0.0.1:5173" })).status).toBe(200);
      expect((await call(named.port, "GET", "/api/state", { Origin: "http://localhost:5173" })).status).toBe(403);
    });

    it("refuses a request from another local page that sends no origin", async () => {
      const { port } = await start();
      expect((await call(port, "GET", "/api/backups/export", { "Sec-Fetch-Site": "same-site" })).status).toBe(403);
      expect((await call(port, "GET", "/api/state", { "Sec-Fetch-Site": "same-origin" })).status).toBe(200);
      expect((await call(port, "GET", "/api/state", { "Sec-Fetch-Site": "none" })).status).toBe(200);
    });

    it("applies the same checks however the API path is written", async () => {
      const { port } = await start({ sessionToken: "a-secret-for-this-launch" });
      for (const path of ["/API/state", "/Api/State", "//api/state", "/api"]) {
        expect((await call(port, "GET", path)).status, path).not.toBe(200);
      }
      expect((await call(port, "POST", "/API/setup/complete", {}, { liveExecutionEnabled: true })).status).toBe(401);
      expect((await call(port, "PATCH", "/API/settings", {}, { liveExecutionEnabled: true })).status).toBe(401);
      const state = (await call(port, "GET", "/api/state", { "X-Agent-Ctrl-Token": "a-secret-for-this-launch" })).body as unknown as AppState;
      expect(state.globalSettings.onboarding.status).not.toBe("completed");

      const open = await start();
      const otherSite = await call(open.port, "POST", "/API/setup/complete", { Origin: "https://example.com" }, { liveExecutionEnabled: true });
      expect(otherSite.status).toBe(403);
      // Anything that is not a plain read of the cockpit's own files is held to the API checks.
      expect((await call(open.port, "POST", "/", { Origin: "https://example.com" }, {})).status).toBe(403);
      expect((await call(open.port, "GET", "/API/state")).status).toBe(404);
    });

    it.runIf(process.platform === "win32")("does not find a program that sits in the folder the service was started from", async () => {
      const planted = mkdtempSync(join(tmpdir(), "acs-planted-"));
      copyFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "where.exe"), join(planted, "acs-planted-tool.exe"));
      const startedIn = process.cwd();
      process.chdir(planted);
      try {
        expect(await findBinary("acs-planted-tool")).toBeUndefined();
        expect(await findBinary("where")).toMatch(/where\.exe$/i);
      } finally {
        process.chdir(startedIn);
      }
    });

    it("starts nothing on a real project while the Demo is showing", async () => {
      const { baseUrl } = await start();
      const preview = (await post(`${baseUrl}/api/tasks/preview`, { prompt: "Explain how the README is organized" })) as TaskPreview;
      const real = (await post(`${baseUrl}/api/tasks`, { prompt: "Review the app and verify the settings flow" })) as Task;
      const session = ((await (await fetch(`${baseUrl}/api/state`)).json()) as AppState).sessions.find((candidate) => candidate.taskId === real.id)!;
      await post(`${baseUrl}/api/demo/start`, {});

      const attempts: Array<[string, unknown]> = [
        ["/api/tasks", { prompt: "Review the app and verify the settings flow" }],
        ["/api/tasks/preview", { prompt: "Explain how the README is organized" }],
        [`/api/task-previews/${preview.id}/approve`, {}],
        [`/api/tasks/${real.id}/replan`, {}],
        [`/api/sessions/${session.id}/message`, { text: "Summarize the task.", mode: "read_only" }],
      ];
      for (const [path, body] of attempts) {
        const refused = await fetch(`${baseUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        expect(refused.status, path).toBe(409);
        expect(((await refused.json()) as { code: string }).code, path).toBe("DEMO_ACTIVE");
      }

      await post(`${baseUrl}/api/demo/exit`, {});
      const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as AppState;
      expect(state.tasks).toHaveLength(1);
      expect(state.taskPreviews.find((candidate) => candidate.id === preview.id)?.status).toBe("pending");
      const after = await fetch(`${baseUrl}/api/tasks/preview`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: "Explain how the README is organized" }) });
      expect(after.status).toBe(201);
    });

    it("takes the session secret out of the environment that agents inherit", async () => {
      vi.stubEnv("AGENT_CONTROL_SESSION_TOKEN", "a-secret-from-the-environment");
      const { port } = await start();
      expect(process.env.AGENT_CONTROL_SESSION_TOKEN).toBeUndefined();
      expect((await call(port, "GET", "/api/state")).status).toBe(401);
      expect((await call(port, "GET", "/api/state", { "X-Agent-Ctrl-Token": "a-secret-from-the-environment" })).status).toBe(200);
    });
  });

  describe("starting a plan in one request, without a person reading it", () => {
    const EDITING_REQUEST = "Implement a small UI improvement";
    const startInOneRequest = (baseUrl: string, prompt = EDITING_REQUEST) =>
      fetch(`${baseUrl}/api/tasks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt }) });
    const setting = (baseUrl: string, scriptedPlanStartEnabled: boolean) =>
      fetch(`${baseUrl}/api/settings`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scriptedPlanStartEnabled }) });
    const stateOf = async (baseUrl: string) => (await (await fetch(`${baseUrl}/api/state`)).json()) as AppState;

    it("is switched off by default, says where to switch it on, and starts nothing", async () => {
      const { baseUrl } = await start({ allowScriptedPlanStart: false });

      const refused = await startInOneRequest(baseUrl);
      expect(refused.status).toBe(403);
      const body = (await refused.json()) as { code: string; error: string; recoveryAction: string };
      expect(body.code).toBe("SCRIPTED_PLAN_START_OFF");
      expect(body.recoveryAction).toContain("Let scripts start a plan without showing it to you");
      expect(body.recoveryAction).toContain("Settings");

      const state = await stateOf(baseUrl);
      expect(state.globalSettings.scriptedPlanStartEnabled).not.toBe(true);
      expect(state.tasks).toHaveLength(0);
      expect(state.taskPreviews).toHaveLength(0);
      expect(state.sessions).toHaveLength(0);

      // The two-step way, where a person reads the plan, is not affected.
      const preview = await fetch(`${baseUrl}/api/tasks/preview`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: EDITING_REQUEST }) });
      expect(preview.status).toBe(201);
    });

    it("works once a person switches it on, still asks before an edit, and is written to the audit log", async () => {
      const { baseUrl } = await start({ allowScriptedPlanStart: false });
      expect((await setting(baseUrl, true)).status).toBe(200);
      expect((await stateOf(baseUrl)).globalSettings.scriptedPlanStartEnabled).toBe(true);

      const started = await startInOneRequest(baseUrl);
      expect(started.status).toBe(201);
      const task = (await started.json()) as Task;

      const state = await stateOf(baseUrl);
      const decision = state.decisionRecords.find((candidate) => candidate.taskId === task.id && candidate.title === "Plan approved automatically for an API caller");
      expect(decision?.rationale).toContain("No person reviewed this plan");
      expect(state.decisionRecords.some((candidate) => candidate.taskId === task.id && candidate.title === "Supervisor plan approved")).toBe(false);
      // The route started the plan. It allowed nothing else: the step that edits files waits for a person.
      const requests = state.approvals.filter((approval) => approval.taskId === task.id);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((approval) => approval.status === "pending")).toBe(true);
      expect(requests.some((approval) => approval.risks.includes("workspace-write"))).toBe(true);
      expect(state.projectLocks[task.projectId!]?.holder).toBeUndefined();

      expect((await setting(baseUrl, false)).status).toBe(200);
      expect((await startInOneRequest(baseUrl)).status).toBe(403);

      const audit = await (await fetch(`${baseUrl}/api/audit/export`)).text();
      expect(audit).toContain("Starting a plan without a person reading it switched on");
      expect(audit).toContain("Plan approved automatically for an API caller");
      expect(audit).toContain("Starting a plan without a person reading it switched off");
      expect(((await (await fetch(`${baseUrl}/api/audit/verify`)).json()) as { ok: boolean }).ok).toBe(true);
    });

    it("is blocked by the organization policy, whatever the setting says", async () => {
      const policyFile = join(mkdtempSync(join(tmpdir(), "acs-policy-")), "policy.json");
      writeFileSync(policyFile, JSON.stringify({ scriptedPlanStart: "blocked" }));
      const { baseUrl } = await start({ policyPath: policyFile, allowScriptedPlanStart: true });

      const refused = await startInOneRequest(baseUrl);
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { code: string }).code).toBe("POLICY_SCRIPTED_PLAN_START_BLOCKED");

      const switchedOn = await setting(baseUrl, true);
      expect(switchedOn.status).toBe(403);
      expect(((await switchedOn.json()) as { code: string }).code).toBe("POLICY_SCRIPTED_PLAN_START_BLOCKED");
      const state = await stateOf(baseUrl);
      expect(state.policy).toMatchObject({ managed: true, scriptedPlanStartBlocked: true, liveExecutionBlocked: false, exportsBlocked: false });
      expect(state.globalSettings.scriptedPlanStartEnabled).not.toBe(true);
      expect(state.tasks).toHaveLength(0);
    });

    it("reads the policy setting strictly", () => {
      const read = (content: unknown) => {
        const file = join(mkdtempSync(join(tmpdir(), "acs-policy-")), "policy.json");
        writeFileSync(file, JSON.stringify(content));
        return loadPolicy(file).summary;
      };

      expect(read({ scriptedPlanStart: "allowed" })).toMatchObject({ managed: true, scriptedPlanStartBlocked: false });
      expect(read({ exports: "blocked" }).scriptedPlanStartBlocked).toBe(false);
      const misspelled = read({ scriptedPlanStart: "no" });
      expect(misspelled.scriptedPlanStartBlocked).toBe(true);
      expect(misspelled.issue).toContain('"scriptedPlanStart" must be "blocked" or "allowed"');
      expect(read({ someNewRule: true }).scriptedPlanStartBlocked).toBe(true);
    });

    it("cannot be switched on by a restored backup or by the setup wizard", async () => {
      const { baseUrl } = await start({ allowScriptedPlanStart: false });

      const backup = (await (await fetch(`${baseUrl}/api/backups/export`)).json()) as { state: AppState };
      backup.state.globalSettings.scriptedPlanStartEnabled = true;
      const restored = await fetch(`${baseUrl}/api/backups/restore`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(backup) });
      expect(restored.status).toBe(200);
      expect((await stateOf(baseUrl)).globalSettings.scriptedPlanStartEnabled).not.toBe(true);
      expect((await startInOneRequest(baseUrl)).status).toBe(403);

      const setup = await fetch(`${baseUrl}/api/setup/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ liveExecutionEnabled: false, scriptedPlanStartEnabled: true, globalSettings: { scriptedPlanStartEnabled: true } }),
      });
      expect(setup.status).toBe(200);
      expect((await stateOf(baseUrl)).globalSettings.scriptedPlanStartEnabled).not.toBe(true);
      const refused = await startInOneRequest(baseUrl);
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { code: string }).code).toBe("SCRIPTED_PLAN_START_OFF");
    });

    it("is refused while the Demo is showing, switched on or not", async () => {
      const { baseUrl } = await start({ allowScriptedPlanStart: false });
      await setting(baseUrl, true);
      await post(`${baseUrl}/api/demo/start`, {});

      const refused = await startInOneRequest(baseUrl);
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { code: string }).code).toBe("DEMO_ACTIVE");
      await post(`${baseUrl}/api/demo/exit`, {});
      expect((await stateOf(baseUrl)).tasks).toHaveLength(0);
    });
  });

  describe("the removed Antigravity handoff", () => {
    async function antigravitySession(baseUrl: string) {
      const task = (await post(`${baseUrl}/api/tasks`, { prompt: "Review the app and verify the settings flow" })) as Task;
      const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as AppState;
      const session = state.sessions.find((candidate) => candidate.taskId === task.id && candidate.adapterId === "antigravity");
      expect(session).toBeDefined();
      return session!;
    }

    it("has no route that opens Antigravity or records a result from it, with or without the Demo showing", async () => {
      const { baseUrl } = await start();
      const session = await antigravitySession(baseUrl);
      const ask = (route: string) =>
        fetch(`${baseUrl}/api/sessions/${session.id}/${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: "Verify the UI interactively.", summary: "Done elsewhere." }),
        });

      expect((await ask("launch-handoff")).status).toBe(404);
      expect((await ask("complete-handoff")).status).toBe(404);
      await post(`${baseUrl}/api/demo/start`, {});
      expect((await ask("launch-handoff")).status).toBe(404);
      expect((await ask("complete-handoff")).status).toBe(404);
      await post(`${baseUrl}/api/demo/exit`, {});

      const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as AppState;
      expect(state.approvals.filter((approval) => approval.sessionId === session.id && approval.title.includes("handoff"))).toHaveLength(0);
      expect(state.sessions.find((candidate) => candidate.id === session.id)?.artifacts?.some((artifact) => artifact.title === "Interactive handoff result") ?? false).toBe(false);
    });

    it("opens nothing when a request saved by an earlier version is allowed", async () => {
      const { baseUrl, store } = await start();
      const session = await antigravitySession(baseUrl);
      const saved = {
        id: "apr_saved_by_an_earlier_version",
        projectId: session.projectId,
        taskId: session.taskId,
        stepId: session.stepId,
        sessionId: session.id,
        adapterId: "antigravity",
        title: "Launch Antigravity handoff",
        description: "Open a visible Antigravity terminal for interactive mutation and provider-native approvals.",
        status: "pending",
        action: { kind: "desktop_control", target: "Antigravity terminal", intent: "Verify the UI interactively." },
        risks: ["desktop-control", "workspace-write"],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as unknown as ApprovalRequest;
      store.upsertApproval(saved);

      await post(`${baseUrl}/api/approvals/${saved.id}/approve`, {});
      let answered: ApprovalRequest | undefined;
      for (let attempt = 0; attempt < 50 && answered?.status !== "failed"; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        answered = ((await (await fetch(`${baseUrl}/api/state`)).json()) as AppState).approvals.find((candidate) => candidate.id === saved.id);
      }
      expect(answered?.status).toBe("failed");
      expect(answered?.error).toContain("no longer part of agent_ctrl");
      const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as AppState;
      expect(state.sessions.find((candidate) => candidate.id === session.id)?.status).not.toBe("running");
      expect(state.projectLocks[session.projectId!]?.holder).toBeUndefined();
    });
  });

  describe("audit log", () => {
    it("carries on after a line that was cut off while it was being written", () => {
      const file = join(mkdtempSync(join(tmpdir(), "acs-audit-")), "audit.jsonl");
      const log = new AuditLog(file);
      log.append({ actor: "human", action: "Approval granted" });
      log.append({ actor: "human", action: "Approval denied" });
      // A crash left half an entry at the end of the file, with no line break after it.
      writeFileSync(file, `${readFileSync(file, "utf8")}{"seq":3,"at":"2026-01-01T00:00:00.000Z","user":"someone","act`);

      const reopened = new AuditLog(file);
      reopened.append({ actor: "system", action: "Service started" });
      reopened.append({ actor: "human", action: "Approval granted" });
      expect(reopened.verify()).toMatchObject({ ok: true, entries: 4, incompleteLines: 1 });
      expect(new AuditLog(file).verify()).toMatchObject({ ok: true, entries: 4, incompleteLines: 1 });
    });

    it("keeps one chain when two copies of the service write to the same file", () => {
      const file = join(mkdtempSync(join(tmpdir(), "acs-audit-")), "audit.jsonl");
      const first = new AuditLog(file);
      const second = new AuditLog(file);
      first.append({ actor: "human", action: "Approval granted" });
      second.append({ actor: "human", action: "Approval denied" });
      first.append({ actor: "system", action: "Session completed" });
      second.append({ actor: "human", action: "Task recovered" });
      expect(first.verify()).toMatchObject({ ok: true, entries: 4 });
    });

    it("chains entries, survives a restart, and detects a changed or removed entry", () => {
      const file = join(mkdtempSync(join(tmpdir(), "acs-audit-")), "audit.jsonl");
      const log = new AuditLog(file);
      log.append({ actor: "human", action: "Approval granted", category: "approval", taskId: "task_1" });
      log.append({ actor: "human", action: "Approval denied", category: "approval", taskId: "task_1", detail: "Not allowed by the user." });
      const reopened = new AuditLog(file);
      reopened.append({ actor: "system", action: "Service started" });
      expect(reopened.verify()).toMatchObject({ ok: true, entries: 3 });

      const lines = readFileSync(file, "utf8").trim().split("\n");
      writeFileSync(file, `${[lines[0], lines[1].replace("Approval denied", "Approval granted"), lines[2]].join("\n")}\n`);
      expect(new AuditLog(file).verify()).toMatchObject({ ok: false, brokenAt: 2 });

      writeFileSync(file, `${[lines[0], lines[2]].join("\n")}\n`);
      expect(new AuditLog(file).verify()).toMatchObject({ ok: false, brokenAt: 2 });

      writeFileSync(file, `${lines.join("\n")}\n`);
      expect(new AuditLog(file).verify()).toMatchObject({ ok: true, entries: 3 });
    });

    it("records decisions with the signed-in user and keeps them when the task record is deleted", async () => {
      const { baseUrl, cwd } = await start();
      const task = (await post(`${baseUrl}/api/tasks`, { prompt: "Implement an audited fixture" })) as Task;
      await post(`${baseUrl}/api/tasks/${task.id}/recover`, {});
      await post(`${baseUrl}/api/tasks/${task.id}/archive`, {});
      expect((await fetch(`${baseUrl}/api/tasks/${task.id}`, { method: "DELETE" })).status).toBe(204);

      const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as AppState;
      expect(state.decisionRecords.some((decision) => decision.taskId === task.id)).toBe(false);

      const verification = (await (await fetch(`${baseUrl}/api/audit/verify`)).json()) as { ok: boolean; entries: number };
      expect(verification.ok).toBe(true);
      const exported = await (await fetch(`${baseUrl}/api/audit/export`)).text();
      const entries = exported.trim().split("\n").map((line) => JSON.parse(line) as { action: string; taskId?: string; user: string; hash: string });
      expect(entries.length).toBe(verification.entries);
      expect(entries[0].action).toBe("Service started");
      expect(entries.some((entry) => entry.taskId === task.id && entry.action === "Task recovered")).toBe(true);
      expect(entries.at(-1)).toMatchObject({ action: "Task record deleted", taskId: task.id });
      expect(entries.every((entry) => entry.user.length > 0 && entry.hash.length === 64)).toBe(true);
      expect(readFileSync(join(cwd, "data", "audit", "audit.jsonl"), "utf8")).toBe(exported);
    });
  });

  describe("organization policy", () => {
    it("applies no restrictions when there is no policy file", () => {
      const policy = loadPolicy(join(mkdtempSync(join(tmpdir(), "acs-policy-")), "absent.json"));
      expect(policy.summary).toEqual({ managed: false, liveExecutionBlocked: false, exportsBlocked: false, updateCheckBlocked: false, scriptedPlanStartBlocked: false });
      expect(policy.allowsAgent("ollama")).toBe(true);
      expect(policy.allowsFolder(tmpdir())).toBe(true);
    });

    it("applies the strictest settings when the policy file cannot be read", () => {
      const file = join(mkdtempSync(join(tmpdir(), "acs-policy-")), "policy.json");
      writeFileSync(file, "{ liveExecution: blocked ");
      const policy = loadPolicy(file);
      expect(policy.summary.managed).toBe(true);
      expect(policy.summary.liveExecutionBlocked).toBe(true);
      expect(policy.summary.exportsBlocked).toBe(true);
      expect(policy.summary.issue).toBeTruthy();
    });

    it("reads a setting it cannot use as the stricter one, and names the problem", () => {
      const file = join(mkdtempSync(join(tmpdir(), "acs-policy-")), "policy.json");
      writeFileSync(file, JSON.stringify({ liveExecution: "block", allowedAgents: "codex", allowedProjectRoots: "C:/work" }));
      const policy = loadPolicy(file);
      expect(policy.summary.liveExecutionBlocked).toBe(true);
      expect(policy.summary.exportsBlocked).toBe(false);
      expect(policy.summary.allowedAgents).toEqual([]);
      expect(policy.allowsAgent("codex")).toBe(false);
      expect(policy.allowsFolder(tmpdir())).toBe(false);
      expect(policy.summary.issue).toContain("liveExecution");
      expect(policy.summary.issue).toContain("allowedAgents");
    });

    it("applies the strictest settings when the file holds a setting it does not know", () => {
      const file = join(mkdtempSync(join(tmpdir(), "acs-policy-")), "policy.json");
      writeFileSync(file, JSON.stringify({ liveExecutions: "blocked" }));
      const policy = loadPolicy(file);
      expect(policy.summary.liveExecutionBlocked).toBe(true);
      expect(policy.summary.exportsBlocked).toBe(true);
      expect(policy.summary.issue).toContain("liveExecutions");
    });

    it("reads the documented values without reporting a problem", () => {
      const file = join(mkdtempSync(join(tmpdir(), "acs-policy-")), "policy.json");
      writeFileSync(file, JSON.stringify({ liveExecution: "allowed", exports: "blocked", allowedAgents: ["codex", "claude"] }));
      const policy = loadPolicy(file);
      expect(policy.summary).toMatchObject({ managed: true, liveExecutionBlocked: false, exportsBlocked: true, allowedAgents: ["codex", "claude"] });
      expect(policy.summary.issue).toBeUndefined();
    });

    it("applies the folder rule to where a link leads", () => {
      const allowedRoot = mkdtempSync(join(tmpdir(), "acs-allowed-root-"));
      const outside = mkdtempSync(join(tmpdir(), "acs-outside-root-"));
      const link = join(allowedRoot, "linked");
      symlinkSync(outside, link, "junction");
      const file = join(mkdtempSync(join(tmpdir(), "acs-policy-")), "policy.json");
      writeFileSync(file, JSON.stringify({ allowedProjectRoots: [allowedRoot] }));
      const policy = loadPolicy(file);
      expect(policy.allowsFolder(allowedRoot)).toBe(true);
      expect(policy.allowsFolder(join(allowedRoot, "not-created-yet"))).toBe(true);
      expect(policy.allowsFolder(link)).toBe(false);
      expect(policy.allowsFolder(join(link, "not-created-yet"))).toBe(false);
    });

    // The machine-wide file sits under ProgramData on Windows, which a test can point at a folder of its own.
    it.runIf(process.platform === "win32")("lets the environment variable tighten the machine-wide policy, never replace it", () => {
      const programData = mkdtempSync(join(tmpdir(), "acs-programdata-"));
      mkdirSync(join(programData, "agent_ctrl"));
      writeFileSync(join(programData, "agent_ctrl", "policy.json"), JSON.stringify({ liveExecution: "blocked", allowedAgents: ["codex", "claude"] }));
      vi.stubEnv("ProgramData", programData);

      vi.stubEnv("AGENT_CONTROL_POLICY_FILE", join(programData, "nothing-here.json"));
      expect(loadPolicy().summary).toMatchObject({ managed: true, liveExecutionBlocked: true, allowedAgents: ["codex", "claude"] });

      const second = join(programData, "second.json");
      writeFileSync(second, JSON.stringify({ liveExecution: "allowed", exports: "blocked", allowedAgents: ["claude", "ollama"] }));
      vi.stubEnv("AGENT_CONTROL_POLICY_FILE", second);
      expect(loadPolicy().summary).toMatchObject({ managed: true, liveExecutionBlocked: true, exportsBlocked: true, allowedAgents: ["claude"] });
    });

    it("blocks live agents, unlisted agents, folders outside the allowed roots, and exports", async () => {
      const allowedRoot = mkdtempSync(join(tmpdir(), "acs-allowed-root-"));
      const outside = mkdtempSync(join(tmpdir(), "acs-outside-root-"));
      const policyFile = join(mkdtempSync(join(tmpdir(), "acs-policy-")), "policy.json");
      writeFileSync(policyFile, JSON.stringify({
        liveExecution: "blocked",
        allowedAgents: ["codex"],
        allowedProjectRoots: [allowedRoot],
        exports: "blocked",
      }));
      vi.stubEnv("AGENT_CONTROL_LIVE_AGENTS", "1");
      const { baseUrl } = await start({ policyPath: policyFile });

      let state = (await (await fetch(`${baseUrl}/api/state`)).json()) as AppState;
      expect(state.policy).toMatchObject({ managed: true, liveExecutionBlocked: true, exportsBlocked: true, allowedAgents: ["codex"] });
      expect(state.liveAgentsEnabled).toBe(false);

      const enable = await fetch(`${baseUrl}/api/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ liveExecutionEnabled: true }),
      });
      expect(enable.status).toBe(403);
      expect(((await enable.json()) as { code: string }).code).toBe("POLICY_LIVE_EXECUTION_BLOCKED");
      await post(`${baseUrl}/api/setup/complete`, { liveExecutionEnabled: true });
      state = (await (await fetch(`${baseUrl}/api/state`)).json()) as AppState;
      expect(state.liveAgentsEnabled).toBe(false);
      expect(state.globalSettings.liveExecutionEnabled).toBe(false);

      const refused = await fetch(`${baseUrl}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rootPath: outside }),
      });
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { code: string }).code).toBe("POLICY_FOLDER_NOT_ALLOWED");
      // The folder the service started in was registered before any rule was checked. It cannot be used either.
      const defaultFolder = await fetch(`${baseUrl}/api/tasks/preview`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Implement a small change" }),
      });
      expect(defaultFolder.status).toBe(403);
      expect(((await defaultFolder.json()) as { code: string }).code).toBe("POLICY_FOLDER_NOT_ALLOWED");

      const project = (await post(`${baseUrl}/api/projects`, { rootPath: allowedRoot })) as Project;
      expect(project.status).toBe("active");

      await fetch(`${baseUrl}/api/health`);
      state = (await (await fetch(`${baseUrl}/api/state`)).json()) as AppState;
      const antigravity = state.agentProfiles.find((profile) => profile.adapterId === "antigravity");
      expect(antigravity?.health).toBe("disabled");
      const preview = (await post(`${baseUrl}/api/tasks/preview`, { projectId: project.id, prompt: "Implement a small change" })) as TaskPreview;
      expect(preview.delegationPlan!.workers.every((worker) => worker.adapterId === "codex")).toBe(true);
      const override = await fetch(`${baseUrl}/api/task-previews/${preview.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workerOverrides: [{ assignmentId: preview.delegationPlan!.workers[0].id, profileId: antigravity!.id }] }),
      });
      expect(override.status).toBe(403);
      expect(((await override.json()) as { code: string }).code).toBe("POLICY_AGENT_NOT_ALLOWED");

      expect((await fetch(`${baseUrl}/api/projects/${project.id}/export`)).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/backups/export`)).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/audit/export`)).status).toBe(200);
    });
  });
});

function call(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: { ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}), ...headers },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => { text += chunk; });
        response.on("end", () => {
          let parsed: Record<string, unknown> = {};
          try {
            parsed = JSON.parse(text) as Record<string, unknown>;
          } catch {
            parsed = {};
          }
          resolve({ status: response.statusCode ?? 0, body: parsed });
        });
      },
    );
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

function socketOpens(port: number, origin: string | undefined, headers: Record<string, string> = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/events`, { origin, headers });
    const finish = (opened: boolean) => {
      socket.removeAllListeners();
      socket.on("error", () => undefined);
      socket.terminate();
      resolve(opened);
    };
    socket.once("open", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("unexpected-response", () => finish(false));
  });
}

async function post(url: string, body: unknown): Promise<unknown> {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return response.json();
}

function adapterStatuses(): AdapterStatus[] {
  const checkedAt = new Date().toISOString();
  const labels: Record<AgentKind, string> = { codex: "Codex", claude: "Claude Code", antigravity: "Antigravity", ollama: "Ollama" };
  return (Object.keys(labels) as AgentKind[]).map((adapterId) => ({
    id: adapterId,
    label: labels[adapterId],
    health: adapterId === "claude" ? "disabled" : adapterId === "ollama" ? "missing" : "ready",
    installed: adapterId !== "ollama",
    authStatus: adapterId === "claude" ? "unauthenticated" : "unknown",
    executionMode: adapterId === "antigravity" ? "managed_read_only" : adapterId === "claude" ? "disabled" : "managed",
    capabilities: {
      startSession: true,
      resumeSession: true,
      streamEvents: true,
      interrupt: true,
      semanticControl: true,
      desktopObservation: false,
      approvalGatedMutation: adapterId !== "antigravity",
    },
    limits: {
      adapterId,
      label: labels[adapterId],
      source: "unavailable",
      level: "unknown",
      message: "Provider quota is unavailable in deterministic tests.",
      thresholdPercent: 50,
      lastCheckedAt: checkedAt,
    },
    lastCheckedAt: checkedAt,
  }));
}

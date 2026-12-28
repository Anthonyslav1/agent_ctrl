import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AdapterStatus,
  AgentKind,
  AgentLimitStatus,
  AgentSession,
  AppState,
  ApprovalRequest,
  EntityStatus,
  HandoverRecord,
  SessionEventLevel,
  Task,
  TaskPreview,
} from "@acs/shared";
import type { AdapterRunCallbacks, AgentAdapter } from "../adapters/AgentAdapter.js";
import { CliAgentAdapter } from "../adapters/CliAgentAdapter.js";
import { createControlServer, type ControlServerOptions } from "../app.js";

// A hosted Windows disk can take several seconds to flush one series of state changes.
vi.setConfig({ testTimeout: process.env.GITHUB_ACTIONS ? 90_000 : 45_000 });

const READ_ONLY_REQUEST = "Read README.md in this folder and give a one-sentence assessment of it. Do not modify any files.";

/**
 * Plays an agent whose turn stays open until the test ends it. When it is stopped it reports the turn
 * as failed, which is what a real agent process does when it is ended from outside: in the live runs
 * of 28 November 2026 a stopped Claude Code turn ended with "exited with code unknown" and a failed status.
 */
class HeldAgent implements AgentAdapter {
  readonly id = "claude" as const;
  readonly label = "Claude Code";
  /** When true a turn answers and completes at once instead of staying open. */
  answerAtOnce = false;
  /** What the agent reports for a turn that was stopped. Claude Code's process ends as failed, Codex reported completed. */
  reportsWhenStopped: "failed" | "completed" = "failed";
  readonly modes: Array<string | undefined> = [];
  private readonly open = new Map<string, { callbacks: AdapterRunCallbacks; end: () => void }>();

  async detect(): Promise<AdapterStatus> {
    return status("claude");
  }

  async checkLimits(): Promise<AgentLimitStatus> {
    return unknownLimit("claude");
  }

  async startSession(input: Parameters<AgentAdapter["startSession"]>[0]): Promise<void> {
    this.modes.push(input.mode);
    input.callbacks.onStatus("running");
    if (this.answerAtOnce) {
      input.callbacks.onMessage("assistant", "DECISION: accept. The README states its purpose in one line.");
      input.callbacks.onStatus("completed");
      return;
    }
    await new Promise<void>((resolve) => this.open.set(input.session.id, { callbacks: input.callbacks, end: resolve }));
  }

  async sendMessage(input: Parameters<AgentAdapter["sendMessage"]>[0]): Promise<void> {
    await this.startSession({ ...input, prompt: input.text });
  }

  async interrupt(sessionId: string): Promise<boolean> {
    const turn = this.open.get(sessionId);
    if (!turn) return false;
    this.open.delete(sessionId);
    if (this.reportsWhenStopped === "failed") turn.callbacks.onEvent("error", "Claude Code exited with code unknown");
    turn.callbacks.onStatus(this.reportsWhenStopped);
    turn.end();
    return true;
  }

  isWorkingOn(sessionId: string | undefined): boolean {
    return sessionId !== undefined && this.open.has(sessionId);
  }

  /** Ends an open turn the way a turn ends on its own: with a reply, as completed. */
  finish(sessionId: string): void {
    const turn = this.open.get(sessionId);
    if (!turn) throw new Error("This agent has no open turn for that session.");
    this.open.delete(sessionId);
    turn.callbacks.onMessage("assistant", "DECISION: accept. The step is done.");
    turn.callbacks.onStatus("completed");
    turn.end();
  }
}

describe("a helper step that is allowed before its turn", () => {
  const servers: Array<{ close: () => void }> = [];

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
    vi.unstubAllEnvs();
  });

  it("waits for the Lead to finish its brief, then starts with edit rights", async () => {
    const { baseUrl, agent, projectId } = await startService(servers);
    const preview = (await postJson(`${baseUrl}/api/tasks/preview`, { projectId, prompt: "Implement a small UI improvement", maxWorkerCount: 1 })) as TaskPreview;
    expect(preview.delegationPlan?.workers.map((worker) => worker.mutating)).toEqual([true]);
    const task = (await postJson(`${baseUrl}/api/task-previews/${preview.id}/approve`, {})) as Task;

    const stepOf = async (role: "lead" | "worker" | "judge") =>
      ((await getJson(`${baseUrl}/api/state`)) as AppState).tasks.find((candidate) => candidate.id === task.id)!.steps.find((step) => step.orchestrationRole === role)!;
    await waitFor(async () => agent.isWorkingOn((await stepOf("lead")).sessionId), 5000);
    const leadSessionId = (await stepOf("lead")).sessionId!;
    const workerSessionId = (await stepOf("worker")).sessionId!;

    // The request for the helper's edit is on screen as soon as the plan starts, and the person allows it at once.
    let state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const request = state.approvals.find((candidate) => candidate.taskId === task.id && candidate.status === "pending")!;
    expect(request.sessionId).toBe(workerSessionId);
    await postJson(`${baseUrl}/api/approvals/${request.id}/approve`, {});

    await new Promise((resolve) => setTimeout(resolve, 300));
    state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(agent.isWorkingOn(workerSessionId)).toBe(false);
    expect(agent.isWorkingOn(leadSessionId)).toBe(true);
    expect(state.approvals.find((candidate) => candidate.id === request.id)?.status).toBe("approved");
    // Nothing is editing yet, so the writer lock is free for other work in the folder.
    expect(state.projectLocks[projectId]?.holder).toBeUndefined();
    expect(state.sessions.find((candidate) => candidate.id === workerSessionId)?.transcript.at(-1)?.message).toContain("starts when the steps before it have finished");

    agent.finish(leadSessionId);
    await waitFor(async () => agent.isWorkingOn(workerSessionId), 5000);
    expect(agent.modes).toEqual(["read_only", "may_modify"]);
    state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.projectLocks[projectId]?.holder?.approvalId).toBe(request.id);

    agent.finish(workerSessionId);
    await waitFor(async () => agent.isWorkingOn((await stepOf("judge")).sessionId), 5000);
    agent.finish((await stepOf("judge")).sessionId!);
    await waitFor(async () => ((await getJson(`${baseUrl}/api/state`)) as AppState).tasks.find((candidate) => candidate.id === task.id)?.status === "completed", 5000);
    state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.projectLocks[projectId]?.holder).toBeUndefined();
  });

  it("starts at once when the steps before it are already done", async () => {
    const { baseUrl, agent, projectId } = await startService(servers);
    const preview = (await postJson(`${baseUrl}/api/tasks/preview`, { projectId, prompt: "Implement a small UI improvement", maxWorkerCount: 1 })) as TaskPreview;
    const task = (await postJson(`${baseUrl}/api/task-previews/${preview.id}/approve`, {})) as Task;
    const steps = async () => ((await getJson(`${baseUrl}/api/state`)) as AppState).tasks.find((candidate) => candidate.id === task.id)!.steps;
    await waitFor(async () => agent.isWorkingOn((await steps()).find((step) => step.orchestrationRole === "lead")?.sessionId), 5000);
    agent.finish((await steps()).find((step) => step.orchestrationRole === "lead")!.sessionId!);
    await waitFor(async () => (await steps()).find((step) => step.orchestrationRole === "lead")?.status === "completed", 5000);

    const state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const request = state.approvals.find((candidate) => candidate.taskId === task.id && candidate.status === "pending")!;
    await postJson(`${baseUrl}/api/approvals/${request.id}/approve`, {});
    await waitFor(async () => agent.isWorkingOn(request.sessionId), 5000);
    expect(agent.modes).toEqual(["read_only", "may_modify"]);
  });

  it("holds the task as paused when the helper's request is refused, and offers the same agent again", async () => {
    const { baseUrl, agent, projectId } = await startService(servers);
    agent.answerAtOnce = true;
    const preview = (await postJson(`${baseUrl}/api/tasks/preview`, { projectId, prompt: "Implement a small UI improvement", maxWorkerCount: 1 })) as TaskPreview;
    const task = (await postJson(`${baseUrl}/api/task-previews/${preview.id}/approve`, {})) as Task;
    const read = async () => {
      const state = (await getJson(`${baseUrl}/api/state`)) as AppState;
      return { state, task: state.tasks.find((candidate) => candidate.id === task.id)! };
    };
    await waitFor(async () => (await read()).task.steps.find((step) => step.orchestrationRole === "lead")?.status === "completed", 5000);

    let now = await read();
    const request = now.state.approvals.find((candidate) => candidate.taskId === task.id && candidate.status === "pending")!;
    await postJson(`${baseUrl}/api/approvals/${request.id}/deny`, { reason: "Not this way." });

    // The refused step did nothing, and the steps behind it wait on it. The task reads as stopped, not as working.
    now = await read();
    expect(now.task.steps.find((step) => step.id === request.stepId)?.status).toBe("interrupted");
    expect(now.task.status).toBe("interrupted");
    const paused = now.state.handoverRecords.find((candidate) => candidate.taskId === task.id && candidate.status === "pending")!;
    expect(paused.trigger).toBe("denial");
    // A refusal says nothing against the agent, so the same agent is offered.
    expect(paused.suggestedAdapterId).toBe("claude");

    // Continuing asks again, under a name a person can read, and the task then runs to the end.
    await postJson(`${baseUrl}/api/handovers/${paused.id}/continue`, {});
    now = await read();
    const again = now.state.approvals.find((candidate) => candidate.taskId === task.id && candidate.status === "pending")!;
    expect(again.title).toBe("Try the refused step again");
    expect(now.task.status).toBe("awaiting_approval");
    await postJson(`${baseUrl}/api/approvals/${again.id}/approve`, {});
    // A second press of Allow, sent before the screen caught up, is the same answer and not an error.
    const repeated = await fetch(`${baseUrl}/api/approvals/${again.id}/approve`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(repeated.status).toBe(200);
    await waitFor(async () => (await read()).task.status === "completed", 8000);
  });
});

describe("stopping and recovering a working agent", () => {
  const servers: Array<{ close: () => void }> = [];

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("records a stopped turn as interrupted, with one continuation for the same agent and no edit rights", async () => {
    const { baseUrl, agent } = await startService(servers);
    const { task, leadSessionId } = await startReadOnlyTask(baseUrl, agent);

    const stop = (await postJson(`${baseUrl}/api/sessions/${leadSessionId}/interrupt`, {})) as { interrupted: boolean };
    expect(stop.interrupted).toBe(true);
    expect(agent.isWorkingOn(leadSessionId)).toBe(false);

    const state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const current = state.tasks.find((candidate) => candidate.id === task.id)!;
    const session = state.sessions.find((candidate) => candidate.id === leadSessionId)!;
    expect(session.status).toBe("interrupted");
    expect(current.steps.find((step) => step.orchestrationRole === "lead")?.status).toBe("interrupted");
    // The helper and the checking step are still queued behind the stopped step. The task is not running.
    expect(current.status).toBe("interrupted");

    const handovers = state.handoverRecords.filter((handover) => handover.taskId === task.id);
    expect(handovers).toHaveLength(1);
    expect(handovers[0]?.trigger).toBe("interruption");
    expect(handovers[0]?.status).toBe("pending");
    expect(handovers[0]?.suggestedAdapterId).toBe("claude");
    expect(handovers[0]?.mutating).toBe(false);

    expect(state.projectLocks[task.projectId!]?.holder).toBeUndefined();
    const titles = state.decisionRecords.filter((decision) => decision.taskId === task.id).map((decision) => decision.title);
    expect(titles).toContain("Agent stopped");
    expect(titles).toContain("Session interrupted");
    expect(titles).not.toContain("Session failed");

    const audit = (await getJson(`${baseUrl}/api/audit/verify`)) as { ok: boolean; entries: number };
    expect(audit.ok).toBe(true);
    const auditText = await (await fetch(`${baseUrl}/api/audit/export`)).text();
    expect(auditText).toContain("Agent stopped");

    // A second Stop finds nothing to stop and changes nothing.
    const again = (await postJson(`${baseUrl}/api/sessions/${leadSessionId}/interrupt`, {})) as { interrupted: boolean };
    expect(again.interrupted).toBe(false);
    const after = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(after.sessions.find((candidate) => candidate.id === leadSessionId)?.status).toBe("interrupted");
    expect(after.handoverRecords.filter((handover) => handover.taskId === task.id)).toHaveLength(1);
  });

  it("routes a continuation again when the usage figures in hand were old and a new read changes the choice", async () => {
    let claudeRemaining = 80;
    let reads = 0;
    let release: (() => void) | undefined;
    let held: Promise<void> | undefined;
    const { baseUrl, agent } = await startService(servers, {
      usageReader: async ({ adapterId }) => {
        if (adapterId !== "claude") return undefined;
        reads += 1;
        if (held) await held;
        return { remainingPercent: claudeRemaining, window: "5-hour limit" };
      },
    });
    const { task, leadSessionId } = await startReadOnlyTask(baseUrl, agent);
    const readsBeforeStop = reads;

    // Claude Code runs out while the figure the app holds is 40 seconds old.
    claudeRemaining = 0;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 40 * 1000);
    held = new Promise<void>((resolve) => { release = resolve; });

    const stop = (await postJson(`${baseUrl}/api/sessions/${leadSessionId}/interrupt`, {})) as { interrupted: boolean };
    expect(stop.interrupted).toBe(true);
    const handoverOf = async () => ((await getJson(`${baseUrl}/api/state`)) as AppState).handoverRecords.find((handover) => handover.taskId === task.id && handover.trigger === "interruption")!;
    // With the old figure the stopped agent is offered again, and a new read has been started.
    expect((await handoverOf()).suggestedAdapterId).toBe("claude");
    await waitFor(async () => reads === readsBeforeStop + 1);

    release?.();
    await waitFor(async () => (await handoverOf()).suggestedAdapterId !== "claude");
    const state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const stopped = state.handoverRecords.filter((candidate) => candidate.taskId === task.id && candidate.trigger === "interruption");
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.status).toBe("pending");
    expect(state.adapters.find((adapter) => adapter.id === "claude")?.limits.remainingPercent).toBe(0);
    expect(state.decisionRecords.some((decision) => decision.taskId === task.id && decision.title === "Routed handover continuation again")).toBe(true);
    // One read answered both the stop and the continuation. Nothing was read twice.
    expect(reads).toBe(readsBeforeStop + 1);
  });

  it("does not start the next step when a stopped turn is reported as completed", async () => {
    // On 30 November 2026 a stopped Codex turn came back as completed, and the helper's turn then started by itself.
    const { baseUrl, agent } = await startService(servers);
    agent.reportsWhenStopped = "completed";
    const { task, leadSessionId } = await startReadOnlyTask(baseUrl, agent);

    const stop = (await postJson(`${baseUrl}/api/sessions/${leadSessionId}/interrupt`, {})) as { interrupted: boolean };
    expect(stop.interrupted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));

    const state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const current = state.tasks.find((candidate) => candidate.id === task.id)!;
    expect(current.steps.map((step) => `${step.orchestrationRole}:${step.status}`)).toEqual(["lead:interrupted", "worker:queued", "judge:queued"]);
    expect(current.status).toBe("interrupted");
    expect(state.sessions.find((candidate) => candidate.id === leadSessionId)?.status).toBe("interrupted");
    expect(state.sessions.filter((candidate) => candidate.taskId === task.id && candidate.status === "running")).toHaveLength(0);
    expect(state.handoverRecords.filter((handover) => handover.taskId === task.id && handover.status === "pending")).toHaveLength(1);
    const titles = state.decisionRecords.filter((decision) => decision.taskId === task.id).map((decision) => decision.title);
    expect(titles).not.toContain("Session completed");
    expect(titles).not.toContain("Lead delegation brief completed");
  });

  it("recovers a working task into one continuation, and the continued task runs to the end", async () => {
    const { baseUrl, agent } = await startService(servers);
    const { task, leadSessionId } = await startReadOnlyTask(baseUrl, agent);

    const recovered = (await postJson(`${baseUrl}/api/tasks/${task.id}/recover`, {})) as Task;
    expect(recovered.status).toBe("interrupted");
    expect(recovered.recoveryCount).toBe(1);
    expect(agent.isWorkingOn(leadSessionId)).toBe(false);

    let state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.sessions.find((candidate) => candidate.id === leadSessionId)?.status).toBe("interrupted");
    expect(state.tasks.find((candidate) => candidate.id === task.id)?.status).toBe("interrupted");
    const pending = state.handoverRecords.filter((handover) => handover.taskId === task.id && handover.status === "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]?.trigger).toBe("manual");
    expect(pending[0]?.sessionId).toBe(leadSessionId);
    expect(pending[0]?.suggestedAdapterId).toBe("claude");
    expect(pending[0]?.mutating).toBe(false);
    expect(state.projectLocks[task.projectId!]?.holder).toBeUndefined();
    expect(state.decisionRecords.some((decision) => decision.taskId === task.id && decision.title === "Task recovered")).toBe(true);
    expect(state.decisionRecords.some((decision) => decision.taskId === task.id && decision.title === "Session failed")).toBe(false);

    // Continue from the saved point. From here the agent answers at once.
    agent.answerAtOnce = true;
    const continued = (await postJson(`${baseUrl}/api/handovers/${pending[0]!.id}/continue`, {})) as HandoverRecord;
    expect(continued.status).toBe("continued");
    state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const approval = state.approvals.find((candidate) => candidate.id === continued.continuationApprovalId) as ApprovalRequest;
    expect(approval.status).toBe("pending");
    expect(approval.adapterId).toBe("claude");
    expect(approval.action.kind === "agent_turn" && approval.action.mutating).toBe(false);
    await postJson(`${baseUrl}/api/approvals/${approval.id}/approve`, {});

    await waitFor(async () => {
      const next = (await getJson(`${baseUrl}/api/state`)) as AppState;
      return next.tasks.find((candidate) => candidate.id === task.id)?.status === "completed";
    }, 8000);

    state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const finished = state.tasks.find((candidate) => candidate.id === task.id)!;
    const roles = finished.steps.map((step) => `${step.orchestrationRole}:${step.status}`);
    // The stopped Lead step is replaced by its continuation, then the helper and the Lead's check run as planned.
    expect(roles).toEqual(["lead:cancelled", "worker:completed", "judge:completed", "lead:completed"]);
    expect(finished.leadVerdicts?.at(-1)?.verdict).toBe("accept");
    // Every turn of this read-only task ran without edit rights, the continuation included.
    expect(agent.modes.every((mode) => mode === "read_only")).toBe(true);
    const audit = (await getJson(`${baseUrl}/api/audit/verify`)) as { ok: boolean };
    expect(audit.ok).toBe(true);
  });
});

describe("stopping a command-line agent process", () => {
  // A stand-in for an agent: a process that starts a child of its own, reports the child's id and then keeps working.
  const agentScript = [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    "console.log(JSON.stringify({ started: child.pid }));",
    "setInterval(() => {}, 1000);",
  ].join(" ");

  function nodeAgent(): CliAgentAdapter {
    return new CliAgentAdapter({
      id: "claude",
      label: "Claude Code",
      command: process.execPath,
      resolveCommand: async () => process.execPath,
      versionArgs: ["--version"],
      liveArgs: (prompt) => ["-e", agentScript, prompt],
    });
  }

  async function startTurn(adapter: CliAgentAdapter, sessionId: string) {
    const statuses: EntityStatus[] = [];
    const events: Array<{ level: SessionEventLevel; message: string }> = [];
    let startedChild: number | undefined;
    const session: AgentSession = { id: sessionId, adapterId: "claude", title: "Held turn", status: "queued", transcript: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const finished = adapter.startSession({
      session,
      prompt: "work",
      cwd: process.cwd(),
      mode: "read_only",
      liveAgentsEnabled: true,
      callbacks: {
        onStatus: (value) => statuses.push(value),
        onEvent: (level, message) => {
          events.push({ level, message });
          if (level === "stdout") {
            try {
              startedChild = (JSON.parse(message) as { started?: number }).started ?? startedChild;
            } catch {
              // Not the line that reports the child.
            }
          }
        },
        onMessage: () => undefined,
        onArtifact: () => undefined,
        onToolCall: () => undefined,
        onExternalSessionId: () => undefined,
        requestApproval: async () => false,
      },
    });
    await waitFor(async () => startedChild !== undefined, 10000);
    return { statuses, events, finished, child: startedChild! };
  }

  it("reports the stop as interrupted and ends what the agent had started", async () => {
    const adapter = nodeAgent();
    const turn = await startTurn(adapter, "session-stop");
    expect(isRunning(turn.child)).toBe(true);

    expect(await adapter.interrupt("session-stop")).toBe(true);
    await turn.finished;

    expect(turn.statuses).toEqual(["running", "interrupted"]);
    expect(turn.events.some((event) => event.level === "error")).toBe(false);
    expect(turn.events.at(-1)?.message).toBe("Claude Code was stopped before it finished.");
    // Ending a process on Windows leaves its children running unless the whole tree is ended.
    if (process.platform === "win32") {
      await waitFor(async () => !isRunning(turn.child), 5000);
    } else if (isRunning(turn.child)) {
      process.kill(turn.child);
    }
    expect(await adapter.interrupt("session-stop")).toBe(false);
  });

  it("stops a working agent when the service shuts down", async () => {
    const adapter = nodeAgent();
    const turn = await startTurn(adapter, "session-shutdown");

    await adapter.dispose();
    await turn.finished;

    expect(turn.statuses).toEqual(["running", "interrupted"]);
    if (process.platform === "win32") {
      await waitFor(async () => !isRunning(turn.child), 5000);
    } else if (isRunning(turn.child)) {
      process.kill(turn.child);
    }
  });
});

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function startService(servers: Array<{ close: () => void }>, extra: Partial<ControlServerOptions> = {}) {
  vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
  const cwd = mkdtempSync(join(tmpdir(), "acs-stop-test-"));
  const agent = new HeldAgent();
  const control = await createControlServer({
    cwd,
    port: 0,
    adapterStatuses: (["codex", "claude", "antigravity", "ollama"] as AgentKind[]).map(status),
    adapters: { claude: agent },
    policyPath: join(cwd, "no-policy.json"),
    ...extra,
  });
  control.server.keepAliveTimeout = 60_000;
  await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
  servers.push(control.server);
  const address = control.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://${control.host}:${port}`;

  const state = (await getJson(`${baseUrl}/api/state`)) as AppState;
  const project = state.projects[0]!;
  await patchJson(`${baseUrl}/api/projects/${project.id}`, { primaryAgentProfileId: "claude/default" });
  await patchJson(`${baseUrl}/api/projects/${project.id}/orchestration`, { maxWorkerCount: 1, workerProfileIds: ["claude/default"] });
  return { baseUrl, agent, projectId: project.id };
}

async function startReadOnlyTask(baseUrl: string, agent: HeldAgent) {
  const state = (await getJson(`${baseUrl}/api/state`)) as AppState;
  const preview = (await postJson(`${baseUrl}/api/tasks/preview`, { projectId: state.projects[0]!.id, prompt: READ_ONLY_REQUEST, maxWorkerCount: 1 })) as TaskPreview;
  expect(preview.delegationPlan?.leadAdapterId).toBe("claude");
  expect(preview.delegationPlan?.workers.map((worker) => worker.adapterId)).toEqual(["claude"]);
  const task = (await postJson(`${baseUrl}/api/task-previews/${preview.id}/approve`, {})) as Task;

  let leadSessionId: string | undefined;
  await waitFor(async () => {
    const next = (await getJson(`${baseUrl}/api/state`)) as AppState;
    leadSessionId = next.tasks.find((candidate) => candidate.id === task.id)?.steps.find((step) => step.orchestrationRole === "lead")?.sessionId;
    return agent.isWorkingOn(leadSessionId);
  }, 5000);
  return { task, leadSessionId: leadSessionId! };
}

function status(id: AgentKind): AdapterStatus {
  const labels: Record<AgentKind, string> = { codex: "Codex", claude: "Claude Code", antigravity: "Antigravity", ollama: "Ollama" };
  return {
    id,
    label: labels[id],
    health: id === "ollama" ? "missing" : "ready",
    installed: id !== "ollama",
    authStatus: id === "claude" ? "authenticated" : "unknown",
    executionMode: id === "antigravity" ? "managed_read_only" : "managed",
    capabilities: {
      startSession: true,
      resumeSession: true,
      streamEvents: true,
      interrupt: true,
      semanticControl: true,
      // As on a real machine: only Antigravity can look at the desktop, and it cannot edit.
      desktopObservation: id === "antigravity",
      approvalGatedMutation: id !== "antigravity",
    },
    limits: unknownLimit(id),
    lastCheckedAt: new Date().toISOString(),
  };
}

function unknownLimit(id: AgentKind): AgentLimitStatus {
  return {
    adapterId: id,
    label: id,
    source: "unavailable",
    level: "unknown",
    message: "Provider quota is unavailable in deterministic tests.",
    thresholdPercent: 50,
    lastCheckedAt: new Date().toISOString(),
  };
}

async function getJson(url: string): Promise<unknown> {
  return (await fetch(url)).json();
}

async function postJson(url: string, body: unknown): Promise<unknown> {
  return (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
}

async function patchJson(url: string, body: unknown): Promise<unknown> {
  return (await fetch(url, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  const deadline = process.env.GITHUB_ACTIONS ? Math.max(30_000, timeoutMs) : timeoutMs;
  while (Date.now() - started < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error("Timed out waiting for condition");
}

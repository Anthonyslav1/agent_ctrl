import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentSession, AppState, DecisionRecord, HandoverRecord, Task } from "@acs/shared";
import { StateStore } from "../store.js";

describe("StateStore handover persistence", () => {
  it("keeps handover and decision records when a transcript is trimmed", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "acs-store-test-"));
    const store = await StateStore.open({
      dbPath: join(cwd, "control-plane.sqlite"),
      cwd,
      host: "127.0.0.1",
      port: 0,
      liveAgentsEnabled: false,
    });
    const task = buildTask();
    const session = buildSession();
    const handover = buildHandover();
    const decision = buildDecision();

    store.upsertTask(task);
    store.upsertSession({
      ...session,
      transcript: Array.from({ length: 350 }, (_, index) => ({
        id: `event-${index}`,
        sessionId: session.id,
        adapterId: "codex",
        level: "stdout",
        message: `event ${index}`,
        createdAt: "2026-06-20T00:00:00.000Z",
      })),
    });
    store.upsertHandover(handover);
    store.appendDecision(decision);

    store.updateSession(session.id, (existing) => ({
      ...existing,
      transcript: existing.transcript.slice(-300),
    }));

    const snapshot = store.snapshot();
    expect(snapshot.projects[0]?.orchestration.maxWorkerCount).toBe(2);
    expect(snapshot.sessions[0]?.transcript).toHaveLength(300);
    expect(snapshot.handoverRecords.find((candidate) => candidate.id === handover.id)).toBeDefined();
    expect(snapshot.decisionRecords.find((candidate) => candidate.id === decision.id)).toBeDefined();
  });

  it("starts new installs in setup and treats legacy project state as already onboarded", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "acs-onboarding-test-"));
    const dbPath = join(cwd, "control-plane.sqlite");
    const options = { dbPath, cwd, host: "127.0.0.1", port: 0, liveAgentsEnabled: false };
    const store = await StateStore.open(options);
    expect(store.snapshot().globalSettings.onboarding.status).toBe("pending");

    const legacy = store.snapshot() as unknown as { globalSettings: { onboarding?: unknown } };
    delete legacy.globalSettings.onboarding;
    store.replaceState(legacy as unknown as AppState);

    const reopened = await StateStore.open(options);
    expect(reopened.snapshot().globalSettings.onboarding.status).toBe("completed");
    expect(reopened.snapshot().globalSettings.appMode).toBe("workspace");
  });
});

function buildTask(): Task {
  return {
    id: "task-1",
    title: "Task",
    prompt: "Implement change",
    status: "running",
    supervisorId: "supervisor",
    steps: [],
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
  };
}

function buildSession(): AgentSession {
  return {
    id: "session-1",
    adapterId: "codex",
    taskId: "task-1",
    title: "Session",
    status: "running",
    transcript: [],
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
  };
}

function buildHandover(): HandoverRecord {
  return {
    id: "handover-1",
    taskId: "task-1",
    sessionId: "session-1",
    trigger: "failure",
    status: "pending",
    summary: "Failure checkpoint",
    completedWork: [],
    blockers: ["Failed"],
    nextPrompt: "Continue",
    mutating: true,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
  };
}

function buildDecision(): DecisionRecord {
  return {
    id: "decision-1",
    taskId: "task-1",
    sessionId: "session-1",
    actor: "system",
    category: "handover",
    title: "Checkpoint",
    rationale: "Created handover",
    createdAt: "2026-06-20T00:00:00.000Z",
  };
}

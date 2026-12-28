import { describe, expect, it } from "vitest";
import type { AdapterStatus, AgentKind, DecisionRecord, Task } from "@acs/shared";
import { buildHandoverRecord, formatPromptWithHandover, suggestContinuationAdapter } from "../handovers.js";

describe("handover records", () => {
  it("builds a deterministic checkpoint and routes around exhausted adapters", () => {
    const task = buildTask("Implement a UI change");
    const step = task.steps[1]!;
    const session = {
      id: "session-codex",
      adapterId: "codex" as const,
      taskId: task.id,
      stepId: step.id,
      title: step.title,
      status: "failed" as const,
      transcript: [],
      createdAt: "2026-06-20T00:00:00.000Z",
      updatedAt: "2026-06-20T00:00:00.000Z",
    };

    const handover = buildHandoverRecord({
      id: "handover-1",
      task,
      step,
      session,
      trigger: "failure",
      message: "Codex exited with code 1.",
      adapters: [
        adapter("codex", 0),
        adapter("claude", 100),
        adapter("antigravity", 100),
      ],
      decisions: [
        {
          id: "decision-1",
          taskId: task.id,
          actor: "supervisor",
          category: "plan",
          title: "Use Codex",
          rationale: "Codex owns workspace edits.",
          createdAt: "2026-06-20T00:00:00.000Z",
        },
      ],
      createdAt: "2026-06-20T00:00:00.000Z",
    });

    expect(handover.status).toBe("pending");
    expect(handover.suggestedAdapterId).toBe("claude");
    expect(handover.routeDecision?.selectedAdapterId).toBe("claude");
    expect(handover.routeDecision?.candidates.find((candidate) => candidate.adapterId === "codex")?.disposition).toBe(
      "excluded",
    );
    expect(handover.completedWork).toContain("Claude Code Scope and risk review");
    expect(handover.blockers).toContain("Codex exited with code 1.");
    expect(handover.nextPrompt).toContain("Do not repeat completed work");
  });

  it("prefers Antigravity for visual verification when available", () => {
    const task = buildTask("Verify the browser UI");
    const suggestion = suggestContinuationAdapter({
      task,
      step: task.steps[2],
      failedAdapterId: "claude",
      mutating: false,
      adapters: [adapter("codex", 100), adapter("claude", 0), adapter("antigravity", 90)],
    });

    expect(suggestion.adapterId).toBe("antigravity");
  });

  it("reuses Codex for mutation before falling back to read-only Antigravity", () => {
    const task = buildTask("Implement a UI change");
    const codex = adapter("codex", 80);
    const antigravity = adapter("antigravity", 100);
    antigravity.capabilities.approvalGatedMutation = false;

    const suggestion = suggestContinuationAdapter({
      task,
      step: task.steps[1],
      failedAdapterId: "codex",
      mutating: true,
      adapters: [codex, antigravity],
    });

    expect(suggestion.adapterId).toBe("codex");
    expect(suggestion.reason).toContain("safely perform approved mutation");
  });

  it("injects latest handover and recent decisions into prompts", () => {
    const task = buildTask("Fix failing tests");
    const decisions: DecisionRecord[] = [
      {
        id: "decision-1",
        taskId: task.id,
        actor: "human",
        category: "approval",
        title: "Approved test fix",
        rationale: "Proceed after reviewing the failing test.",
        createdAt: "2026-06-20T00:00:00.000Z",
      },
    ];
    const prompt = formatPromptWithHandover({
      prompt: "Continue now.",
      task,
      step: task.steps[1],
      handovers: [
        {
          id: "handover-1",
          taskId: task.id,
          trigger: "interruption",
          status: "pending",
          summary: "Codex was interrupted after locating the failing test.",
          completedWork: ["Located failing test"],
          blockers: ["Need to patch assertion"],
          nextPrompt: "Continue",
          suggestedAdapterId: "codex",
          mutating: true,
          createdAt: "2026-06-20T00:00:00.000Z",
          updatedAt: "2026-06-20T00:00:00.000Z",
        },
      ],
      decisions,
    });

    expect(prompt).toContain("Latest handover: Codex was interrupted");
    expect(prompt).toContain("Known blockers: Need to patch assertion");
    expect(prompt).toContain("DECISION:");
    expect(prompt).toContain("Approved test fix");
  });
});

function buildTask(prompt: string): Task {
  return {
    id: "task-1",
    title: prompt,
    prompt,
    status: "running",
    supervisorId: "supervisor",
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    steps: [
      {
        id: "step-1",
        taskId: "task-1",
        adapterId: "claude",
        title: "Scope and risk review",
        prompt: "Review",
        status: "completed",
        createdAt: "2026-06-20T00:00:00.000Z",
        updatedAt: "2026-06-20T00:00:00.000Z",
      },
      {
        id: "step-2",
        taskId: "task-1",
        adapterId: "codex",
        title: "Implement approved workspace change",
        prompt,
        status: "failed",
        createdAt: "2026-06-20T00:00:00.000Z",
        updatedAt: "2026-06-20T00:00:00.000Z",
      },
      {
        id: "step-3",
        taskId: "task-1",
        adapterId: "antigravity",
        title: "Visual and desktop verification",
        prompt,
        status: "queued",
        createdAt: "2026-06-20T00:00:00.000Z",
        updatedAt: "2026-06-20T00:00:00.000Z",
      },
    ],
  };
}

function adapter(id: AgentKind, remainingPercent: number): AdapterStatus {
  return {
    id,
    label: id,
    health: "ready",
    installed: true,
    capabilities: {
      startSession: true,
      resumeSession: true,
      streamEvents: true,
      interrupt: true,
      semanticControl: true,
      desktopObservation: id === "antigravity",
      approvalGatedMutation: true,
    },
    limits: {
      adapterId: id,
      label: id,
      source: "provider",
      level: remainingPercent === 0 ? "critical" : "ok",
      message: `${remainingPercent}%`,
      thresholdPercent: 50,
      remainingPercent,
      usedPercent: 100 - remainingPercent,
      lastCheckedAt: "2026-06-20T00:00:00.000Z",
    },
    lastCheckedAt: "2026-06-20T00:00:00.000Z",
  };
}

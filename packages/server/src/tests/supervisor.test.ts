import { describe, expect, it } from "vitest";
import type { AdapterStatus, AgentKind, AgentProfile } from "@acs/shared";
import { RuleBasedSupervisorProvider } from "../supervisor/ruleBasedSupervisor.js";

describe("RuleBasedSupervisorProvider", () => {
  it("plans primary-led work across a lead, worker agents, and a lead verdict", async () => {
    const supervisor = new RuleBasedSupervisorProvider();
    const plan = await supervisor.planTask({
      taskId: "task-1",
      title: "Build UI",
      prompt: "Implement a browser UI verification flow",
      cwd: "/repo",
      adapters: [adapter("claude"), adapter("codex"), adapter("antigravity")],
      handovers: [],
      decisions: [],
    });

    expect(plan.supervisorId).toContain("provider-agnostic");
    expect(plan.delegationPlan?.leadAdapterId).toBe("claude");
    expect(plan.delegationPlan?.workers).toHaveLength(2);
    expect(plan.steps.map((step) => step.orchestrationRole)).toEqual(["lead", "worker", "worker", "judge"]);
    expect(plan.steps.map((step) => step.adapterId)).toEqual(["claude", "codex", "antigravity", "claude"]);
    expect(plan.steps.find((step) => step.adapterId === "codex")?.requiresApproval).toBe(true);
    expect(plan.steps.find((step) => step.adapterId === "antigravity")?.requiresApproval).toBe(false);
    expect(plan.steps.every((step) => step.routeDecision.selectedAdapterId === step.adapterId)).toBe(true);
  });

  it("uses a project primary as the lead while preserving workers for delegated execution", async () => {
    const supervisor = new RuleBasedSupervisorProvider();
    const plan = await supervisor.planTask({
      taskId: "task-1",
      title: "Review",
      prompt: "Review this code without changing files",
      cwd: "/repo",
      primaryProfileId: "codex/default",
      adapters: [adapter("claude"), adapter("codex"), adapter("antigravity"), adapter("ollama")],
      profiles: [
        profile("claude/default", adapter("claude")),
        profile("codex/default", adapter("codex")),
        profile("antigravity/default", adapter("antigravity")),
        profile("ollama/qwen", adapter("ollama")),
      ],
      handovers: [],
      decisions: [],
    });

    expect(plan.delegationPlan?.leadProfileId).toBe("codex/default");
    expect(plan.steps[0]?.profileId).toBe("codex/default");
    expect(plan.delegationPlan?.workers[0]?.adapterId).toBe("antigravity");
    expect(plan.delegationPlan?.workers.some((worker) => worker.profileId === "codex/default")).toBe(false);
  });
});

function adapter(id: AgentKind): AdapterStatus {
  return {
    id,
    label: id === "codex" ? "Codex" : id === "claude" ? "Claude Code" : id === "ollama" ? "Ollama" : "Antigravity",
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
      level: "ok",
      message: "100% remaining",
      thresholdPercent: 50,
      remainingPercent: 100,
      usedPercent: 0,
      lastCheckedAt: "2026-06-20T00:00:00.000Z",
    },
    lastCheckedAt: "2026-06-20T00:00:00.000Z",
  };
}

function profile(id: string, status: AdapterStatus): AgentProfile {
  return {
    id,
    adapterId: status.id,
    providerType: status.id,
    label: status.label,
    builtIn: true,
    enabled: true,
    local: status.id === "ollama",
    capabilities: status.capabilities,
    limits: status.limits,
    health: status.health,
    createdAt: status.lastCheckedAt,
    updatedAt: status.lastCheckedAt,
  };
}

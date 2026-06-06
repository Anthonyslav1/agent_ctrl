import { describe, expect, it } from "vitest";
import { RuleBasedSupervisorProvider } from "../supervisor/ruleBasedSupervisor.js";

describe("RuleBasedSupervisorProvider", () => {
  it("plans provider-agnostic work across Claude, Codex, and Antigravity", async () => {
    const supervisor = new RuleBasedSupervisorProvider();
    const plan = await supervisor.planTask({
      taskId: "task-1",
      title: "Build UI",
      prompt: "Implement a browser UI verification flow",
      cwd: "/repo",
    });

    expect(plan.supervisorId).toContain("provider-agnostic");
    expect(plan.steps.map((step) => step.adapterId)).toEqual(["claude", "codex", "antigravity"]);
    expect(plan.steps.find((step) => step.adapterId === "codex")?.requiresApproval).toBe(true);
    expect(plan.steps.find((step) => step.adapterId === "antigravity")?.requiresApproval).toBe(true);
  });
});

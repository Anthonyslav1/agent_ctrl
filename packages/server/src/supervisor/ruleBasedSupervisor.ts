import type { SupervisorPlan, SupervisorProvider } from "./SupervisorProvider.js";
import type { PlanTaskInput } from "./SupervisorProvider.js";
import { now } from "../utils.js";
import { buildPrimaryLedPlan } from "./delegationPlanner.js";

export class RuleBasedSupervisorProvider implements SupervisorProvider {
  readonly id = "provider-agnostic-rule-supervisor";
  readonly label = "Provider-agnostic supervisor";

  async planTask(input: PlanTaskInput): Promise<SupervisorPlan> {
    const plan = buildPrimaryLedPlan({
      taskId: input.taskId,
      projectId: input.projectId ?? "proj_default",
      title: input.title,
      prompt: input.prompt,
      adapters: input.adapters,
      profiles: input.profiles,
      primaryProfileId: input.primaryProfileId,
      orchestrationPolicy: input.orchestrationPolicy,
      attachedSkillIds: input.attachedSkillIds,
      createdAt: now(),
    });

    return {
      supervisorId: this.id,
      ...plan,
    };
  }
}

import type { AgentKind } from "@acs/shared";

export interface PlanTaskInput {
  taskId: string;
  title: string;
  prompt: string;
  cwd: string;
}

export interface PlannedStep {
  adapterId: AgentKind;
  title: string;
  prompt: string;
  mutating: boolean;
  requiresApproval: boolean;
  approvalDescription?: string;
}

export interface SupervisorPlan {
  supervisorId: string;
  steps: PlannedStep[];
}

export interface SupervisorProvider {
  id: string;
  label: string;
  planTask(input: PlanTaskInput): Promise<SupervisorPlan>;
}

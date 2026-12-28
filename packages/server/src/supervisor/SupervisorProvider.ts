import type {
  AdapterStatus,
  AgentKind,
  AgentProfile,
  AgentProfileId,
  AgentRouteDecision,
  DecisionRecord,
  DelegationPlan,
  HandoverRecord,
  OrchestrationStepRole,
  ProjectOrchestrationPolicy,
  WorkerAssignment,
} from "@acs/shared";

export interface PlanTaskInput {
  taskId: string;
  title: string;
  prompt: string;
  cwd: string;
  projectId?: string;
  primaryProfileId?: AgentProfileId;
  orchestrationPolicy?: ProjectOrchestrationPolicy;
  adapters: AdapterStatus[];
  profiles?: AgentProfile[];
  handovers: HandoverRecord[];
  decisions: DecisionRecord[];
  attachedSkillIds?: string[];
}

export interface PlannedStep {
  adapterId: AgentKind;
  profileId?: AgentProfileId;
  orchestrationRole?: OrchestrationStepRole;
  stage?: number;
  workerAssignmentId?: string;
  workerAssignments?: WorkerAssignment[];
  title: string;
  prompt: string;
  mutating: boolean;
  requiresApproval: boolean;
  approvalDescription?: string;
  routeDecision: AgentRouteDecision;
  attachedSkillIds?: string[];
}

export interface SupervisorPlan {
  supervisorId: string;
  steps: PlannedStep[];
  delegationPlan?: DelegationPlan;
}

export interface SupervisorProvider {
  id: string;
  label: string;
  planTask(input: PlanTaskInput): Promise<SupervisorPlan>;
}

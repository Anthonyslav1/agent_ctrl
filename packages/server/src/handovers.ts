import type {
  AdapterStatus,
  AgentKind,
  AgentProfile,
  AgentProfileId,
  AgentRouteDecision,
  AgentSession,
  DecisionRecord,
  DelegationContext,
  HandoverRecord,
  HandoverTrigger,
  Task,
  TaskStep,
} from "@acs/shared";
import { promptLooksMutating } from "./approvals/classifier.js";
import { routeAgent } from "./routing/agentRouter.js";

export interface HandoverInput {
  id: string;
  task: Task;
  session?: AgentSession;
  step?: TaskStep;
  trigger: HandoverTrigger;
  message: string;
  adapters: AdapterStatus[];
  profiles?: AgentProfile[];
  primaryProfileId?: AgentProfileId;
  decisions: DecisionRecord[];
  createdAt: string;
  sourceEventId?: string;
}

export function buildHandoverRecord(input: HandoverInput): HandoverRecord {
  const mutating = isMutatingContinuation(input.task, input.step);
  // A person stopping an agent, or refusing its request, says nothing against the agent, so the same
  // agent is offered again. Only a failure or a usage limit is a reason to route around it.
  const stoppedByPerson = input.trigger === "manual" || input.trigger === "interruption" || input.trigger === "denial";
  const stoppedAdapterId = input.session?.adapterId ?? input.step?.adapterId;
  const stoppedProfileId = input.session?.profileId ?? input.step?.profileId;
  const routeDecision = routeContinuation({
    task: input.task,
    step: input.step,
    failedAdapterId: stoppedByPerson ? undefined : stoppedAdapterId,
    failedProfileId: stoppedByPerson ? undefined : stoppedProfileId,
    preferredAdapterId: stoppedByPerson ? stoppedAdapterId : undefined,
    preferredProfileId: stoppedByPerson ? stoppedProfileId : undefined,
    adapters: input.adapters,
    profiles: input.profiles,
    primaryProfileId: input.primaryProfileId,
    mutating,
  });
  const completedWork = completedWorkForTask(input.task);
  const blockers = blockersForInput(input);
  const recentDecisions = input.decisions
    .filter((decision) => decision.taskId === input.task.id)
    .slice(0, 5)
    .map((decision) => `${decision.title}: ${decision.rationale}`);

  return {
    id: input.id,
    projectId: input.task.projectId,
    taskId: input.task.id,
    sessionId: input.session?.id,
    stepId: input.step?.id,
    adapterId: input.session?.adapterId ?? input.step?.adapterId,
    profileId: input.session?.profileId ?? input.step?.profileId,
    trigger: input.trigger,
    status: "pending",
    summary: [
      `${input.trigger} checkpoint for ${input.task.title}.`,
      input.message,
      input.step ? `Current step: ${input.step.title} (${input.step.status}).` : undefined,
      completedWork.length ? `Completed: ${completedWork.join("; ")}.` : undefined,
      recentDecisions.length ? `Recent decisions: ${recentDecisions.join(" | ")}.` : undefined,
    ]
      .filter(Boolean)
      .join(" "),
    completedWork,
    blockers,
    nextPrompt: buildContinuationPrompt(input.task, input.step, input.message, completedWork, blockers, recentDecisions),
    suggestedAdapterId: routeDecision.selectedAdapterId,
    suggestedProfileId: routeDecision.selectedProfileId,
    suggestedReason: routeDecision.reason,
    routeDecision,
    delegationContext: buildDelegationContext(input.task, input.step),
    mutating,
    sourceEventId: input.sourceEventId,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
  };
}

export function suggestContinuationAdapter(input: {
  task: Task;
  step?: TaskStep;
  failedAdapterId?: AgentKind;
  failedProfileId?: AgentProfileId;
  adapters: AdapterStatus[];
  profiles?: AgentProfile[];
  primaryProfileId?: AgentProfileId;
  mutating: boolean;
}): { adapterId?: AgentKind; reason?: string } {
  const routeDecision = routeContinuation(input);

  return {
    adapterId: routeDecision.selectedAdapterId,
    reason: routeDecision.reason,
  };
}

function routeContinuation(input: {
  task: Task;
  step?: TaskStep;
  failedAdapterId?: AgentKind;
  failedProfileId?: AgentProfileId;
  preferredAdapterId?: AgentKind;
  preferredProfileId?: AgentProfileId;
  adapters: AdapterStatus[];
  profiles?: AgentProfile[];
  primaryProfileId?: AgentProfileId;
  mutating: boolean;
}): AgentRouteDecision {
  const routeInput = {
    phase: "continuation",
    title: input.step?.title,
    // A planned step's own instructions are written by the app and mention desktop control and changes in
    // every task. Read as the user's request, they sent a stopped Lead turn to an agent that can see the desktop.
    prompt: input.step?.orchestrationRole ? input.task.prompt : `${input.task.prompt}\n${input.step?.prompt ?? ""}`,
    adapters: input.adapters,
    profiles: input.profiles,
    primaryProfileId: input.preferredProfileId ?? input.primaryProfileId,
    preference: input.preferredAdapterId ? [input.preferredAdapterId] : undefined,
    mutating: input.mutating,
    excludeAdapterIds: input.failedAdapterId ? [input.failedAdapterId] : [],
    excludeProfileIds: input.failedProfileId ? [input.failedProfileId] : [],
  } as const;
  const routed = routeAgent(routeInput);

  if (!input.mutating) {
    return routed;
  }

  if (routeCanMutate(routed, input.adapters, input.profiles)) {
    return routed.fallback
      ? {
          ...routed,
          reason: `Reusing ${routed.selectedLabel ?? routed.selectedAdapterId} because no other continuation profile can safely perform approved mutation.`,
        }
      : routed;
  }

  const capableAdapters = input.adapters.filter(
    (adapter) =>
      adapter.capabilities.approvalGatedMutation &&
      adapter.capabilities.startSession &&
      adapter.health !== "missing" &&
      adapter.health !== "disabled",
  );
  const capableProfiles = input.profiles?.filter(
    (profile) =>
      profile.enabled &&
      profile.capabilities.approvalGatedMutation &&
      profile.capabilities.startSession &&
      profile.health !== "missing" &&
      profile.health !== "disabled",
  );
  const safeFallback = routeAgent({
    ...routeInput,
    adapters: capableAdapters,
    profiles: capableProfiles?.length ? capableProfiles : undefined,
    excludeAdapterIds: [],
    excludeProfileIds: [],
  });

  return {
    ...safeFallback,
    fallback: true,
    reason: `Reusing ${safeFallback.selectedLabel ?? safeFallback.selectedAdapterId} because no other continuation profile can safely perform approved mutation. ${safeFallback.reason}`,
  };
}

function routeCanMutate(
  route: AgentRouteDecision,
  adapters: AdapterStatus[],
  profiles?: AgentProfile[],
): boolean {
  const profile = route.selectedProfileId
    ? profiles?.find((candidate) => candidate.id === route.selectedProfileId)
    : undefined;
  const adapter = adapters.find((candidate) => candidate.id === route.selectedAdapterId);
  return Boolean((profile?.capabilities ?? adapter?.capabilities)?.approvalGatedMutation);
}

export function formatPromptWithHandover(input: {
  prompt: string;
  task?: Task;
  step?: TaskStep;
  handovers: HandoverRecord[];
  decisions: DecisionRecord[];
}): string {
  if (!input.task) {
    return input.prompt;
  }

  const latestHandover = input.handovers
    .filter((handover) => handover.taskId === input.task?.id)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
  const recentDecisions = input.decisions
    .filter((decision) => decision.taskId === input.task?.id)
    .slice(0, 6);

  return [
    "You are continuing work inside Agent Control System.",
    "Use the handover context below before acting. Do not repeat completed work.",
    "When you make a material choice, emit a short line starting with DECISION:.",
    "If you stop before finishing or need another agent to continue, emit a short line starting with HANDOVER:.",
    "",
    `Original task: ${input.task.title}`,
    input.task.prompt,
    input.step ? `Current step: ${input.step.title} (${input.step.status})` : undefined,
    latestHandover ? `Latest handover: ${latestHandover.summary}` : undefined,
    input.task.delegationPlan ? `Delegation plan: ${input.task.delegationPlan.summary}` : undefined,
    input.step?.workerAssignmentId
      ? `Current worker assignment: ${input.step.workerAssignmentId}`
      : undefined,
    input.task.leadVerdicts?.length
      ? `Latest lead verdict: ${input.task.leadVerdicts.at(-1)?.verdict} - ${input.task.leadVerdicts.at(-1)?.rationale}`
      : undefined,
    latestHandover?.blockers.length ? `Known blockers: ${latestHandover.blockers.join("; ")}` : undefined,
    recentDecisions.length
      ? ["Recent decisions:", ...recentDecisions.map((decision) => `- ${decision.title}: ${decision.rationale}`)].join("\n")
      : undefined,
    "",
    "Current instruction:",
    input.prompt,
  ]
    .filter(Boolean)
    .join("\n");
}

function buildContinuationPrompt(
  task: Task,
  step: TaskStep | undefined,
  message: string,
  completedWork: string[],
  blockers: string[],
  recentDecisions: string[],
): string {
  return [
    "Continue this supervised task from the handover checkpoint.",
    `Task: ${task.title}`,
    task.prompt,
    step ? `Interrupted step: ${step.title}` : undefined,
    `Checkpoint reason: ${message}`,
    completedWork.length ? `Completed work: ${completedWork.join("; ")}` : undefined,
    blockers.length ? `Known blockers: ${blockers.join("; ")}` : undefined,
    recentDecisions.length ? `Recent decisions: ${recentDecisions.join(" | ")}` : undefined,
    "Do not repeat completed work. State what you will continue, then proceed only after approval.",
  ]
    .filter(Boolean)
    .join("\n");
}

function completedWorkForTask(task: Task): string[] {
  return task.steps
    .filter((step) => step.status === "completed")
    .map((step) => `${adapterLabel(step.adapterId)} ${step.title}`);
}

function buildDelegationContext(task: Task, step?: TaskStep): DelegationContext | undefined {
  const workerResults = task.delegationPlan?.workers
    .map((worker) => worker.result)
    .filter((result): result is NonNullable<typeof result> => Boolean(result));
  const lastVerdict = task.leadVerdicts?.at(-1);

  if (!task.delegationPlan && !workerResults?.length && !lastVerdict) {
    return undefined;
  }

  return {
    delegationPlanId: task.delegationPlan?.id,
    leadProfileId: task.delegationPlan?.leadProfileId,
    leadAdapterId: task.delegationPlan?.leadAdapterId,
    workerAssignmentId: step?.workerAssignmentId,
    lastVerdict,
    workerResults: workerResults ?? [],
  };
}

function blockersForInput(input: HandoverInput): string[] {
  const blockers = [input.message];

  if (input.step && input.step.status !== "completed") {
    blockers.push(`${input.step.title} is ${input.step.status}.`);
  }

  return [...new Set(blockers)];
}

/**
 * Whether the continuation needs to edit. The stopped step decides: the Lead's planning and checking
 * turns never edit, and a helper step edits only when the plan said so. The wording of a step's own
 * instructions is not a guide, because the Lead's instructions mention changes in every task.
 */
function isMutatingContinuation(task: Task, step?: TaskStep): boolean {
  if (step?.orchestrationRole === "lead" || step?.orchestrationRole === "judge") {
    return false;
  }
  const assignment = step?.workerAssignmentId
    ? task.delegationPlan?.workers.find((worker) => worker.id === step.workerAssignmentId)
    : undefined;
  if (assignment) {
    return assignment.mutating;
  }
  return promptLooksMutating(`${task.prompt}\n${step?.prompt ?? ""}\n${step?.title ?? ""}`);
}

function adapterLabel(adapterId: AgentKind): string {
  if (adapterId === "codex") {
    return "Codex";
  }
  if (adapterId === "claude") {
    return "Claude Code";
  }
  if (adapterId === "ollama") {
    return "Ollama";
  }

  return "Antigravity";
}

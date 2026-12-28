import type {
  AdapterStatus,
  AgentKind,
  AgentProfile,
  AgentProfileId,
  AgentRouteCandidate,
  AgentRouteDecision,
  AgentRoutePhase,
  AgentTaskIntent,
  BudgetSnapshot,
  DelegationPlan,
  ProjectOrchestrationPolicy,
  QuotaRoutingReason,
  WorkerAssignment,
  WorkerAssignmentIntent,
} from "@acs/shared";
import { promptLooksMutating } from "../approvals/classifier.js";
import { normalizeOrchestrationPolicy } from "../orchestration/policy.js";
import { detectTaskIntents, routeAgent } from "../routing/agentRouter.js";
import type { PlannedStep, SupervisorPlan } from "./SupervisorProvider.js";

interface BuildPrimaryLedPlanInput {
  taskId: string;
  projectId: string;
  title: string;
  prompt: string;
  adapters: AdapterStatus[];
  profiles?: AgentProfile[];
  primaryProfileId?: AgentProfileId;
  orchestrationPolicy?: ProjectOrchestrationPolicy;
  createdAt: string;
  attachedSkillIds?: string[];
}

interface WorkerSpec {
  slot: number;
  stage: number;
  role: AgentRoutePhase;
  title: string;
  expectedOutput: string;
  mutating: boolean;
  intent: WorkerAssignmentIntent;
  preference: AgentKind[];
  prompt: string;
}

export function buildPrimaryLedPlan(input: BuildPrimaryLedPlanInput): Omit<SupervisorPlan, "supervisorId"> {
  const policy = normalizeOrchestrationPolicy(input.orchestrationPolicy);
  const mutating = promptLooksMutating(input.prompt);
  const intents = detectTaskIntents(input.prompt, mutating);
  const leadRoute = routeAgent({
    phase: "scoping",
    title: "Lead mission planning",
    prompt: input.prompt,
    adapters: input.adapters,
    profiles: input.profiles,
    primaryProfileId: input.primaryProfileId,
    mutating: false,
    preferenceProfiles: input.primaryProfileId ? [input.primaryProfileId] : undefined,
  });
  const workerSpecs = buildWorkerSpecs({
    prompt: input.prompt,
    mutating,
    intents,
    maxWorkerCount: policy.maxWorkerCount,
  });
  const leadProfileId = leadRoute.selectedProfileId;
  const leadLabel = leadRoute.selectedLabel ?? adapterLabel(leadRoute.selectedAdapterId);
  const workers = workerSpecs.map((spec) =>
    buildWorkerAssignment({
      spec,
      prompt: input.prompt,
      title: input.title,
      adapters: input.adapters,
      profiles: input.profiles?.filter((profile) => policy.workerProfileIds.includes(profile.id)),
      leadProfileId,
      policy,
      createdAt: input.createdAt,
    }),
  );
  const judgeRoute: AgentRouteDecision = {
    ...leadRoute,
    phase: "verification",
    reason: `${leadLabel} will judge worker outputs, decide whether to accept, request another pass, escalate, or ask the operator.`,
    createdAt: input.createdAt,
  };
  const delegationPlan: DelegationPlan = {
    id: `dpl_${input.taskId}`,
    projectId: input.projectId,
    leadProfileId,
    leadAdapterId: leadRoute.selectedAdapterId,
    leadLabel,
    authority: policy.primaryAuthority,
    leadMode: policy.leadMode,
    maxWorkerCount: policy.maxWorkerCount,
    schedulingMode: policy.schedulingMode,
    optimizationMode: policy.optimizationMode,
    summary: buildDelegationSummary(leadLabel, workers, policy),
    leadPrompt: buildLeadPrompt(input.prompt, input.title, workers, policy),
    judgePrompt: buildJudgePrompt(input.prompt, input.title, workers),
    budget: buildBudgetSnapshot(input.adapters, input.profiles),
    workers,
    deferred: collectDeferredReasons(workers.map((worker) => worker.routeDecision)),
    approvalRequirements: workers
      .filter((worker) => worker.requiresApproval)
      .map((worker) => `${worker.title}: ${worker.approvalDescription ?? "approval required"}`),
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
  };

  return {
    delegationPlan,
    steps: [
      {
        adapterId: leadRoute.selectedAdapterId,
        profileId: leadRoute.selectedProfileId,
        orchestrationRole: "lead",
        stage: 0,
        title: "Lead plan and delegation brief",
        prompt: delegationPlan.leadPrompt,
        mutating: false,
        requiresApproval: false,
        routeDecision: leadRoute,
        workerAssignments: workers,
        attachedSkillIds: input.attachedSkillIds,
      },
      ...workers.map((worker): PlannedStep => ({
        adapterId: worker.adapterId,
        profileId: worker.profileId,
        orchestrationRole: "worker",
        stage: worker.stage,
        workerAssignmentId: worker.id,
        title: worker.title,
        prompt: worker.prompt,
        mutating: worker.mutating,
        requiresApproval: worker.requiresApproval,
        approvalDescription: worker.approvalDescription,
        routeDecision: worker.routeDecision,
        attachedSkillIds: input.attachedSkillIds,
      })),
      {
        adapterId: judgeRoute.selectedAdapterId,
        profileId: judgeRoute.selectedProfileId,
        orchestrationRole: "judge",
        stage: workers.length + 1,
        title: "Lead verdict and synthesis",
        prompt: delegationPlan.judgePrompt,
        mutating: false,
        requiresApproval: false,
        routeDecision: judgeRoute,
        workerAssignments: workers,
        attachedSkillIds: input.attachedSkillIds,
      },
    ],
  };
}

function buildWorkerAssignment(input: {
  spec: WorkerSpec;
  prompt: string;
  title: string;
  adapters: AdapterStatus[];
  profiles?: AgentProfile[];
  leadProfileId?: AgentProfileId;
  policy: ProjectOrchestrationPolicy;
  createdAt: string;
}): WorkerAssignment {
  const routeDecision = routeAgent({
    phase: input.spec.role,
    title: input.spec.title,
    prompt: input.prompt,
    adapters: input.adapters,
    profiles: input.profiles,
    mutating: input.spec.mutating,
    preference: input.spec.preference,
    preferenceProfiles: buildQuotaSaverProfilePreference({
      profiles: input.profiles,
      leadProfileId: input.leadProfileId,
      mutating: input.spec.mutating,
      intent: input.spec.intent,
    }),
    excludeProfileIds:
      !input.spec.mutating && (input.policy.leadMode === "judge_mostly" || input.policy.leadMode === "judge_only")
        ? [input.leadProfileId].filter((profileId): profileId is AgentProfileId => Boolean(profileId))
        : undefined,
  });
  const selected = routeDecision.candidates.find(
    (candidate) =>
      candidate.adapterId === routeDecision.selectedAdapterId && candidate.profileId === routeDecision.selectedProfileId,
  );
  const requiresApproval =
    input.spec.mutating ||
    input.spec.intent === "desktop";
  const label = routeDecision.selectedLabel ?? adapterLabel(routeDecision.selectedAdapterId);

  return {
    id: `wrk_${input.spec.slot}`,
    slot: input.spec.slot,
    stage: input.spec.stage,
    role: input.spec.role,
    title: input.spec.title,
    prompt: input.spec.prompt,
    expectedOutput: input.spec.expectedOutput,
    intent: input.spec.intent,
    mutating: input.spec.mutating,
    requiresApproval,
    approvalDescription: requiresApproval
      ? `${label} needs approval for ${input.spec.title.toLowerCase()}. ${routeDecision.reason}`
      : undefined,
    adapterId: routeDecision.selectedAdapterId,
    profileId: routeDecision.selectedProfileId,
    routeDecision,
    quotaRationale: selected?.reason ?? routeDecision.reason,
    status: "planned",
  };
}

function buildWorkerSpecs(input: {
  prompt: string;
  mutating: boolean;
  intents: AgentTaskIntent[];
  maxWorkerCount: number;
}): WorkerSpec[] {
  const visual = input.intents.includes("visual") || input.intents.includes("desktop");
  const desktop = input.intents.includes("desktop");
  const cappedCount = Math.max(1, Math.min(5, input.maxWorkerCount));
  const specs: WorkerSpec[] = [
    input.mutating
      ? {
          slot: 1,
          stage: 1,
          role: "implementation",
          title: "Worker implementation pass",
          expectedOutput: "A concise implementation result, changed areas, verification performed, and blockers.",
          mutating: true,
          intent: input.intents.includes("network") ? "network" : "mutating",
          preference: ["codex", "claude", "ollama", "antigravity"],
          prompt: [
            "You are worker agent 1 under a primary lead.",
            "Implement the approved workspace change after approval and writer-lock access.",
            "Keep the result scoped. Emit DECISION: for material choices and HANDOVER: if blocked.",
            "",
            input.prompt,
          ].join("\n"),
        }
      : {
          slot: 1,
          stage: 1,
          role: "scoping",
          title: "Worker analysis pass",
          expectedOutput: "A read-only analysis summary, likely risks, and recommended next checks.",
          mutating: false,
          intent: "read_only",
          preference: ["ollama", "claude", "codex", "antigravity"],
          prompt: [
            "You are worker agent 1 under a primary lead.",
            "Analyze the mission in read-only mode and avoid workspace changes.",
            "Emit DECISION: for material choices and HANDOVER: if blocked.",
            "",
            input.prompt,
          ].join("\n"),
        },
    {
      slot: 2,
      stage: 2,
      role: "verification",
      title: visual ? (desktop ? "Worker desktop verification" : "Worker visual verification") : "Worker independent verification",
      expectedOutput: visual
        ? "A verification report covering observed UI/desktop behavior and remaining risk."
        : "An independent review of the worker result and remaining risk.",
      mutating: false,
      intent: desktop ? "desktop" : visual ? "visual" : "read_only",
      preference: visual ? ["antigravity", "ollama", "codex", "claude"] : ["ollama", "codex", "claude", "antigravity"],
      prompt: [
        "You are worker agent 2 under a primary lead.",
        visual
          ? "Verify the visual or desktop behavior semantically where available. Do not perform destructive actions."
          : "Independently verify the mission outcome in read-only mode.",
        "Emit DECISION: for material choices and HANDOVER: if blocked.",
        "",
        input.prompt,
      ].join("\n"),
    },
  ];

  return specs.slice(0, cappedCount);
}

function buildLeadPrompt(
  prompt: string,
  title: string,
  workers: WorkerAssignment[],
  policy: ProjectOrchestrationPolicy,
): string {
  return [
    "You are the primary lead agent for this Agent Control System mission.",
    "Your job is to instruct and judge worker agents, conserve scarce provider quota, and keep the operator oriented.",
    "Do not perform implementation work unless it is clearly safer or cheaper than delegation.",
    "The operator approved preview-first orchestration. Stay inside the approved worker envelope below.",
    `Policy: ${policy.leadMode}, ${policy.schedulingMode}, ${policy.optimizationMode}, max ${policy.maxWorkerCount} workers.`,
    "",
    `Mission: ${title}`,
    prompt,
    "",
    "Approved worker envelope:",
    ...workers.map(
      (worker) =>
        `- Worker ${worker.slot}: ${worker.title} via ${worker.routeDecision.selectedLabel ?? worker.adapterId}; expected output: ${worker.expectedOutput}; quota reason: ${worker.quotaRationale}`,
    ),
    "",
    "Emit short DECISION: lines for meaningful delegation or risk choices.",
    "If more workers, a different agent, mutation beyond the preview, or desktop control is needed, emit HANDOVER: with the requested change instead of doing it.",
  ].join("\n");
}

function buildJudgePrompt(prompt: string, title: string, workers: WorkerAssignment[]): string {
  return [
    "You are the primary lead agent judging the worker outputs for this mission.",
    "Review the task context, recent decisions, handovers, and worker transcripts already injected by the control system.",
    "Return one of: accept, request_worker_pass, escalate, synthesize, ask_human.",
    "Explain the rationale and avoid repeating completed work.",
    "",
    `Mission: ${title}`,
    prompt,
    "",
    "Expected worker outputs:",
    ...workers.map((worker) => `- Worker ${worker.slot}: ${worker.expectedOutput}`),
    "",
    "Emit DECISION: with your verdict and HANDOVER: only if another agent must continue.",
  ].join("\n");
}

function buildDelegationSummary(
  leadLabel: string,
  workers: WorkerAssignment[],
  policy: ProjectOrchestrationPolicy,
): string {
  return `${leadLabel} leads and judges; ${workers.length} staged worker agent(s) handle scoped work under ${policy.optimizationMode}.`;
}

function buildQuotaSaverProfilePreference(input: {
  profiles?: AgentProfile[];
  leadProfileId?: AgentProfileId;
  mutating: boolean;
  intent: WorkerAssignmentIntent;
}): AgentProfileId[] | undefined {
  if (!input.profiles?.length) {
    return undefined;
  }

  return input.profiles
    .filter((profile) => profile.id !== input.leadProfileId)
    .map((profile) => ({
      profile,
      score: workerProfileScore(profile, input.mutating, input.intent),
    }))
    .sort((left, right) => right.score - left.score)
    .map(({ profile }) => profile.id);
}

function workerProfileScore(profile: AgentProfile, mutating: boolean, intent: WorkerAssignmentIntent): number {
  let score = 0;

  if (profile.health === "ready") {
    score += 25;
  } else if (profile.health === "degraded") {
    score += 5;
  } else {
    score -= 60;
  }

  if (profile.local) {
    score += mutating || intent === "desktop" || intent === "visual" ? 5 : 60;
  }
  if (mutating && profile.adapterId === "codex") {
    score += 45;
  }
  if (mutating && profile.adapterId === "claude") {
    score += 25;
  }
  if ((intent === "visual" || intent === "desktop") && profile.adapterId === "antigravity") {
    score += 50;
  }

  if (profile.limits.source === "provider" || profile.limits.source === "configured") {
    const remaining = profile.limits.remainingPercent;
    if (remaining !== undefined) {
      if (remaining <= 0) {
        score -= 100;
      } else {
        score += Math.min(25, remaining / 4);
      }
    }
    if (profile.limits.level === "warning") {
      score -= 15;
    }
    if (profile.limits.level === "critical") {
      score -= 35;
    }
  }

  return score;
}

function buildBudgetSnapshot(adapters: AdapterStatus[], profiles?: AgentProfile[]): BudgetSnapshot[] {
  const agents: Array<{
    profileId?: AgentProfileId;
    adapterId: AgentKind;
    label: string;
    local: boolean;
    limitSource: BudgetSnapshot["limitSource"];
    limitLevel: BudgetSnapshot["limitLevel"];
    remainingPercent?: number;
  }> = profiles?.length
    ? profiles.map((profile) => ({
        profileId: profile.id,
        adapterId: profile.adapterId,
        label: profile.label,
        local: profile.local,
        limitSource: profile.limits.source,
        limitLevel: profile.limits.level,
        remainingPercent: profile.limits.remainingPercent,
      }))
    : adapters.map((adapter) => ({
        adapterId: adapter.id,
        label: adapter.label,
        local: adapter.id === "ollama",
        limitSource: adapter.limits.source,
        limitLevel: adapter.limits.level,
        remainingPercent: adapter.limits.remainingPercent,
      }));

  return agents.map((agent) => ({
    profileId: agent.profileId,
    adapterId: agent.adapterId,
    label: agent.label,
    costClass: costClass(agent.adapterId, agent.local),
    limitSource: agent.limitSource,
    limitLevel: agent.limitLevel,
    remainingPercent: agent.remainingPercent,
    rationale: budgetRationale(agent.label, agent.limitSource, agent.limitLevel, agent.remainingPercent, agent.local),
  }));
}

function collectDeferredReasons(routes: AgentRouteDecision[]): QuotaRoutingReason[] {
  const reasons = new Map<string, QuotaRoutingReason>();

  for (const route of routes) {
    for (const candidate of route.candidates) {
      if (candidate.disposition !== "excluded" && candidate.disposition !== "downranked") {
        continue;
      }

      const key = `${candidate.profileId ?? candidate.adapterId}-${candidate.disposition}-${candidate.reason}`;
      reasons.set(key, toQuotaRoutingReason(candidate));
    }
  }

  return [...reasons.values()];
}

function toQuotaRoutingReason(candidate: AgentRouteCandidate): QuotaRoutingReason {
  return {
    profileId: candidate.profileId,
    adapterId: candidate.adapterId,
    label: candidate.label,
    disposition: candidate.disposition,
    remainingPercent: candidate.remainingPercent,
    limitSource: candidate.limitSource,
    limitLevel: candidate.limitLevel,
    reason: candidate.reason,
  };
}

function budgetRationale(
  label: string,
  source: BudgetSnapshot["limitSource"],
  level: BudgetSnapshot["limitLevel"],
  remainingPercent: number | undefined,
  local: boolean,
): string {
  const quota =
    source === "provider" || source === "configured"
      ? remainingPercent === undefined
        ? `${source} quota is available without a percentage`
        : `${remainingPercent}% ${source} quota remains`
      : "no authoritative quota available";
  return `${label}: ${local ? "local runtime" : "provider runtime"}; ${quota}; ${level}.`;
}

function costClass(adapterId: AgentKind, local: boolean): BudgetSnapshot["costClass"] {
  if (local || adapterId === "ollama") {
    return "local";
  }
  if (adapterId === "codex" || adapterId === "claude") {
    return "premium";
  }
  if (adapterId === "antigravity") {
    return "standard";
  }
  return "unknown";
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

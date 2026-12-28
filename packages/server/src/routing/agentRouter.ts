import type {
  AdapterStatus,
  AgentCapabilities,
  AgentKind,
  AgentLimitStatus,
  AgentProfile,
  AgentProfileId,
  AgentProviderType,
  AgentRouteCandidate,
  AgentRouteDecision,
  AgentRoutePhase,
  AgentTaskIntent,
} from "@acs/shared";
import { HANDOVER_RESERVE } from "@acs/shared";
import { promptLooksMutating } from "../approvals/classifier.js";
import { now } from "../utils.js";

export interface RouteAgentInput {
  phase: AgentRoutePhase;
  prompt: string;
  adapters: AdapterStatus[];
  profiles?: AgentProfile[];
  title?: string;
  mutating?: boolean;
  excludeAdapterIds?: AgentKind[];
  excludeProfileIds?: AgentProfileId[];
  preference?: AgentKind[];
  preferenceProfiles?: AgentProfileId[];
  primaryProfileId?: AgentProfileId;
}

interface CandidateEvaluation {
  agent: RouteableAgent;
  score: number;
  blockers: string[];
  cautions: string[];
}

interface RouteableAgent {
  profileId?: AgentProfileId;
  adapterId: AgentKind;
  providerType?: AgentProviderType;
  label: string;
  health: AdapterStatus["health"];
  enabled: boolean;
  capabilities: AgentCapabilities;
  limits: AgentLimitStatus;
}

const ALL_ADAPTERS: AgentKind[] = ["codex", "claude", "antigravity", "ollama"];

export function routeAgent(input: RouteAgentInput): AgentRouteDecision {
  const intents = detectTaskIntents(`${input.title ?? ""}\n${input.prompt}`, input.mutating);
  const preference = input.preference ?? defaultPreference(input.phase, intents);
  const profilePreference = buildProfilePreference(input);
  const agents = input.profiles?.length ? agentsFromProfiles(input.profiles) : agentsFromAdapters(input.adapters);
  const orderedAgents = orderAgents(agents, preference, profilePreference);
  const evaluations = orderedAgents.map((agent) =>
    evaluateCandidate({
      agent,
      intents,
      preference,
      profilePreference,
      excludeAdapterIds: input.excludeAdapterIds ?? [],
      excludeProfileIds: input.excludeProfileIds ?? [],
    }),
  );
  const viable = evaluations.filter((candidate) => candidate.blockers.length === 0);
  const fallback = viable.length === 0;
  const selected = [...(fallback ? evaluations : viable)].sort((left, right) => right.score - left.score)[0];

  if (!selected) {
    const adapterId = preference[0] ?? "codex";
    return {
      phase: input.phase,
      intents,
      selectedAdapterId: adapterId,
      selectedLabel: adapterLabel(adapterId),
      reason: `${adapterLabel(adapterId)} selected as fallback because no adapters were detected.`,
      fallback: true,
      candidates: [],
      createdAt: now(),
    };
  }

  const candidates = evaluations
    .map((candidate) => toRouteCandidate(candidate, selected.agent))
    .sort((left, right) => right.score - left.score);

  return {
    phase: input.phase,
    intents,
    selectedAdapterId: selected.agent.adapterId,
    selectedProfileId: selected.agent.profileId,
    selectedLabel: selected.agent.label,
    reason: buildSelectedReason(selected, input.phase, intents, fallback),
    fallback,
    candidates,
    createdAt: now(),
  };
}

export function detectTaskIntents(text: string, mutatingOverride?: boolean): AgentTaskIntent[] {
  const intents = new Set<AgentTaskIntent>();
  const mutating = mutatingOverride ?? promptLooksMutating(text);

  if (mutating) {
    intents.add("mutating");
  }
  if (/\b(review|scope|risk|plan|analysis|audit)\b/i.test(text)) {
    intents.add("review");
  }
  if (/\b(ui|browser|visual|screen|screenshot|layout|responsive|css)\b/i.test(text)) {
    intents.add("visual");
  }
  if (/\b(desktop|click|window|ide|antigravity|open app)\b/i.test(text)) {
    intents.add("desktop");
  }
  if (/\b(network|http|https|curl|wget|api|install|npm|pip|github|gh)\b/i.test(text)) {
    intents.add("network");
  }

  return intents.size > 0 ? [...intents] : ["unknown"];
}

function defaultPreference(phase: AgentRoutePhase, intents: AgentTaskIntent[]): AgentKind[] {
  const mutating = intents.includes("mutating");
  const visualOrDesktop = intents.includes("visual") || intents.includes("desktop");
  const review = intents.includes("review");

  if (phase === "scoping") {
    return ["claude", "codex", "antigravity"];
  }

  if (phase === "implementation") {
    return mutating ? ["codex", "claude", "antigravity"] : ["codex", "claude", "antigravity"];
  }

  if (phase === "verification") {
    return visualOrDesktop ? ["antigravity", "codex", "claude"] : ["codex", "claude", "antigravity"];
  }

  if (mutating) {
    return ["codex", "claude", "antigravity"];
  }
  if (visualOrDesktop) {
    return ["antigravity", "codex", "claude"];
  }
  if (review) {
    return ["claude", "codex", "antigravity"];
  }

  return ["codex", "claude", "antigravity"];
}

function agentsFromAdapters(adapters: AdapterStatus[]): RouteableAgent[] {
  return adapters.map((adapter) => ({
    adapterId: adapter.id,
    providerType: adapter.id,
    label: adapter.label,
    health: adapter.health,
    enabled: true,
    capabilities: adapter.capabilities,
    limits: adapter.limits,
  }));
}

function agentsFromProfiles(profiles: AgentProfile[]): RouteableAgent[] {
  return profiles.map((profile) => ({
    profileId: profile.id,
    adapterId: profile.adapterId,
    providerType: profile.providerType,
    label: profile.label,
    health: profile.health,
    enabled: profile.enabled,
    capabilities: profile.capabilities,
    limits: profile.limits,
  }));
}

function buildProfilePreference(input: RouteAgentInput): AgentProfileId[] {
  return [
    ...(input.primaryProfileId ? [input.primaryProfileId] : []),
    ...(input.preferenceProfiles ?? []),
  ].filter((profileId, index, values) => values.indexOf(profileId) === index);
}

function orderAgents(agents: RouteableAgent[], preference: AgentKind[], profilePreference: AgentProfileId[]): RouteableAgent[] {
  const byProfileId = new Map(agents.filter((agent) => agent.profileId).map((agent) => [agent.profileId!, agent]));
  const profileOrdered = profilePreference
    .map((profileId) => byProfileId.get(profileId))
    .filter((agent): agent is RouteableAgent => Boolean(agent));
  const remainingAfterProfiles = agents.filter((agent) => !agent.profileId || !profilePreference.includes(agent.profileId));
  const adapterOrdered = preference.flatMap((adapterId) =>
    remainingAfterProfiles.filter((agent) => agent.adapterId === adapterId),
  );
  const remaining = remainingAfterProfiles.filter((agent) => !preference.includes(agent.adapterId));
  return [...profileOrdered, ...adapterOrdered, ...remaining];
}

function evaluateCandidate(input: {
  agent: RouteableAgent;
  intents: AgentTaskIntent[];
  preference: AgentKind[];
  profilePreference: AgentProfileId[];
  excludeAdapterIds: AgentKind[];
  excludeProfileIds: AgentProfileId[];
}): CandidateEvaluation {
  const profilePreferenceIndex =
    input.agent.profileId && input.profilePreference.includes(input.agent.profileId)
      ? input.profilePreference.indexOf(input.agent.profileId)
      : undefined;
  const adapterPreferenceIndex = input.preference.includes(input.agent.adapterId)
    ? input.preference.indexOf(input.agent.adapterId)
    : ALL_ADAPTERS.length;
  let score =
    profilePreferenceIndex !== undefined
      ? 115 - profilePreferenceIndex * 8
      : 100 - adapterPreferenceIndex * 20;
  const blockers: string[] = [];
  const cautions: string[] = [];
  const { agent } = input;

  if (agent.profileId && input.excludeProfileIds.includes(agent.profileId)) {
    blockers.push(`${agent.label} was explicitly excluded`);
    score -= 80;
  }

  if (input.excludeAdapterIds.includes(agent.adapterId)) {
    blockers.push(`${agent.label} was the interrupted or failed agent`);
    score -= 80;
  }

  if (!agent.enabled) {
    blockers.push(`${agent.label} is disabled`);
    score -= 80;
  }

  if (!agent.capabilities.startSession) {
    blockers.push(`${agent.label} cannot start sessions`);
    score -= 80;
  }
  if (!agent.capabilities.semanticControl) {
    blockers.push(`${agent.label} lacks semantic control`);
    score -= 60;
  }
  if (input.intents.includes("mutating") && !agent.capabilities.approvalGatedMutation) {
    blockers.push(`${agent.label} lacks write approval capability`);
    score -= 80;
  }
  if (input.intents.includes("desktop") && !agent.capabilities.desktopObservation) {
    blockers.push(`${agent.label} lacks desktop observation`);
    score -= 60;
  }

  if (agent.health === "missing" || agent.health === "disabled") {
    blockers.push(`${agent.label} is ${agent.health}`);
    score -= 70;
  } else if (agent.health === "degraded") {
    cautions.push(`${agent.label} health is degraded`);
    score -= 25;
  }

  const quota = quotaReason(agent);
  if (quota.kind === "blocked") {
    blockers.push(quota.reason);
    score -= 90;
  } else if (quota.kind === "caution") {
    cautions.push(quota.reason);
    score -= quota.penalty;
  }

  return {
    agent,
    score,
    blockers,
    cautions,
  };
}

function quotaReason(agent: RouteableAgent):
  | { kind: "ok" }
  | { kind: "blocked"; reason: string }
  | { kind: "caution"; reason: string; penalty: number } {
  const limit = agent.limits;
  const authoritative = limit.source === "provider" || limit.source === "configured";

  if (!authoritative || limit.remainingPercent === undefined) {
    return { kind: "ok" };
  }

  if (limit.remainingPercent <= 0) {
    return {
      kind: "blocked",
      reason: `${agent.label} exhausted (${limit.remainingPercent}% ${limit.source} quota)`,
    };
  }

  if (limit.remainingPercent <= HANDOVER_RESERVE) {
    return {
      kind: "blocked",
      reason: `${agent.label} is at the handover reserve (${limit.remainingPercent}% left)`,
    };
  }

  if (limit.level === "warning") {
    return {
      kind: "caution",
      reason: `${agent.label} warning quota (${limit.remainingPercent}% left)`,
      penalty: 12,
    };
  }

  if (limit.level === "notice") {
    return {
      kind: "caution",
      reason: `${agent.label} quota nearing threshold (${limit.remainingPercent}% left)`,
      penalty: 5,
    };
  }

  return { kind: "ok" };
}

function toRouteCandidate(candidate: CandidateEvaluation, selected: RouteableAgent): AgentRouteCandidate {
  const disposition =
    candidate.agent.adapterId === selected.adapterId && candidate.agent.profileId === selected.profileId
      ? "selected"
      : candidate.blockers.length > 0
        ? "excluded"
        : candidate.cautions.length > 0
          ? "downranked"
          : "candidate";

  return {
    profileId: candidate.agent.profileId,
    adapterId: candidate.agent.adapterId,
    label: candidate.agent.label,
    providerType: candidate.agent.providerType,
    health: candidate.agent.health,
    limitSource: candidate.agent.limits.source,
    limitLevel: candidate.agent.limits.level,
    remainingPercent: candidate.agent.limits.remainingPercent,
    disposition,
    reason:
      candidate.blockers[0] ??
      candidate.cautions[0] ??
      `${candidate.agent.label} is available for this phase`,
    score: candidate.score,
  };
}

function buildSelectedReason(
  selected: CandidateEvaluation,
  phase: AgentRoutePhase,
  intents: AgentTaskIntent[],
  fallback: boolean,
): string {
  const label = selected.agent.label;
  const intentText = intents.join(", ");
  const caution = selected.cautions[0] ? ` despite ${selected.cautions[0].toLowerCase()}` : "";

  if (fallback) {
    const blocker = selected.blockers[0] ?? "every candidate had blocking issues";
    return `${label} selected as fallback for ${phase} because no clean candidate was available; ${blocker}.`;
  }

  return `${label} selected for ${phase} (${intentText})${caution}.`;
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

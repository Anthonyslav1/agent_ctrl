import { HANDOVER_RESERVE, type AgentLimitStatus, type AgentProfile, type AgentSession, type Project, type Task, type TaskStep } from "@acs/shared";
import { nextAccounts } from "../codexAccounts.js";
import { routeAgent } from "../routing/agentRouter.js";
import { windowLabel } from "./codexRateLimits.js";

export function quotaWindow(limit: AgentLimitStatus) {
  if (limit.source === "unavailable" || limit.latestReadUnanswered) return;
  const windows = [limit.provider?.primary, limit.provider?.secondary]
    .filter((w) => w && Number.isFinite(w.remainingPercent) && (!w.resetAt || Date.parse(w.resetAt) > Date.now()))
    .sort((a, b) => a!.remainingPercent - b!.remainingPercent);
  const tightest = windows[0];
  const remaining = tightest?.remainingPercent ?? limit.remainingPercent;
  const reset = tightest ? tightest.resetAt : limit.resetAt;
  if (remaining === undefined || !Number.isFinite(remaining) || (reset && Date.parse(reset) <= Date.now())) return;
  return { remaining, window: tightest ? windowLabel(tightest.windowDurationMins) : limit.window ?? "usage limit" };
}

export function atReserve(profile?: Pick<AgentProfile, "limits" | "label">) {
  if (!profile) return;
  const figure = quotaWindow(profile.limits);
  if (!figure || figure.remaining > HANDOVER_RESERVE) return;
  return { ...figure, reason: `${profile.label} has ${figure.remaining}% remaining on its ${figure.window.toLowerCase()}.` };
}

/** Only isolated Codex sign-ins represent independent capacity. Ordinary aliases still share one account. */
export function replacement(project: Project, task: Task, step: TaskStep, from: AgentSession, profiles: AgentProfile[], mutating: boolean, pooled = false) {
  if (pooled && from.adapterId === "codex") {
    for (const candidate of nextAccounts(profiles, from.profileId)) {
      const route = routeAgent({ phase: "continuation", prompt: task.prompt, title: step.title, mutating,
        adapters: [], profiles: [candidate], primaryProfileId: candidate.id });
      if (!route.fallback) return route;
    }
    return;
  }
  const team = new Set([project.primaryAgentProfileId, ...project.orchestration.workerProfileIds]);
  const eligible = profiles.filter((p) => {
    if (!team.has(p.id) || p.adapterId === from.adapterId || !p.enabled || p.health !== "ready" ||
      p.executionMode === "disabled" || p.executionMode === "interactive_handoff" ||
      (mutating && p.executionMode !== "managed") || p.authStatus === "unauthenticated") return false;
    if (p.local) return true;
    return (quotaWindow(p.limits)?.remaining ?? 0) > HANDOVER_RESERVE;
  });
  if (!eligible.length) return;
  const route = routeAgent({
    phase: "continuation", prompt: task.prompt, title: step.title, mutating,
    adapters: [], profiles: eligible, primaryProfileId: project.primaryAgentProfileId,
  });
  return route.fallback ? undefined : route;
}

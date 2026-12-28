import type {
  AgentLimitBucket,
  AgentLimitStatus,
  AgentMessage,
  AgentProfile,
  AgentSession,
  AppState,
  ApprovalRequest,
  HandoverRecord,
  SessionArtifact,
  SessionEvent,
  Task,
  TaskPreview,
} from "@acs/shared";

export type NextAction =
  | { kind: "approval"; approval: ApprovalRequest }
  | { kind: "preview"; preview: TaskPreview }
  | { kind: "handover"; handover: HandoverRecord }
  | { kind: "none" };

export interface QuotaViewModel {
  grouped: boolean;
  available: boolean;
  allExhausted: boolean;
  unavailable: boolean;
  remainingPercent?: number;
  usableBuckets: AgentLimitBucket[];
}

export interface MissionViewModel {
  sessions: AgentSession[];
  messages: AgentMessage[];
  artifacts: SessionArtifact[];
  logs: SessionEvent[];
}

export function selectNextAction(state: AppState, projectId?: string, taskId?: string): NextAction {
  const approval = state.approvals.find(
    (candidate) =>
      candidate.status === "pending" &&
      (!projectId || candidate.projectId === projectId) &&
      (!taskId || candidate.taskId === taskId),
  );
  if (approval) return { kind: "approval", approval };

  const preview = state.taskPreviews.find(
    (candidate) => candidate.status === "pending" && (!projectId || candidate.projectId === projectId),
  );
  if (preview) return { kind: "preview", preview };

  const handover = state.handoverRecords.find(
    (candidate) => candidate.status === "pending" && (!projectId || candidate.projectId === projectId) && (!taskId || candidate.taskId === taskId),
  );
  return handover ? { kind: "handover", handover } : { kind: "none" };
}

export function selectQuotaViewModel(limit: AgentLimitStatus): QuotaViewModel {
  const groups = limit.provider?.groups ?? [];
  if (groups.length) {
    const buckets = groups.flatMap((group) => group.buckets);
    const usableBuckets = buckets.filter((bucket) => !bucket.disabled && bucket.remainingPercent > 0);
    return {
      grouped: true,
      available: usableBuckets.length > 0,
      allExhausted: usableBuckets.length === 0 && buckets.some((bucket) => !bucket.disabled),
      unavailable: false,
      remainingPercent: usableBuckets.length ? Math.max(...usableBuckets.map((bucket) => bucket.remainingPercent)) : 0,
      usableBuckets,
    };
  }

  const authoritative = limit.source === "provider" || limit.source === "configured";
  return {
    grouped: false,
    available: authoritative && limit.remainingPercent !== undefined ? limit.remainingPercent > 0 : false,
    allExhausted: authoritative && limit.remainingPercent !== undefined ? limit.remainingPercent <= 0 : false,
    unavailable: !authoritative || limit.remainingPercent === undefined,
    remainingPercent: authoritative ? limit.remainingPercent : undefined,
    usableBuckets: [],
  };
}

export function selectMissionView(state: AppState, task?: Task): MissionViewModel {
  if (!task) return { sessions: [], messages: [], artifacts: [], logs: [] };
  const sessions = state.sessions.filter((session) => session.taskId === task.id);
  return {
    sessions,
    messages: sessions.flatMap((session) => session.messages ?? []).sort(byCreatedAt),
    artifacts: sessions.flatMap((session) => session.artifacts ?? []).sort(byCreatedAt),
    logs: sessions.flatMap((session) => session.transcript).sort(byCreatedAt),
  };
}

export function profilesForProject(state: AppState, projectId?: string): AgentProfile[] {
  const project = state.projects.find((candidate) => candidate.id === projectId);
  if (!project) return [];
  const ids = new Set([project.primaryAgentProfileId, ...project.orchestration.workerProfileIds]);
  const usesCodex = state.agentProfiles.some(p => p.adapterId === "codex" && ids.has(p.id));
  return state.agentProfiles.filter((profile) => ids.has(profile.id) || (usesCodex && profile.codexAccount));
}

function byCreatedAt(left: { createdAt: string }, right: { createdAt: string }): number {
  return left.createdAt.localeCompare(right.createdAt);
}

/** How long ago a figure was read, in words: "just now", "1 min ago", "12 min ago", "3 h ago". */
export function timeAgo(iso: string | undefined, nowMs: number): string {
  const then = iso ? new Date(iso).getTime() : Number.NaN;
  if (Number.isNaN(then)) return "at an unknown time";
  const minutes = Math.floor(Math.max(0, nowMs - then) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}

/**
 * The address a "new version" notice may link to: an HTTPS page, or a page on this computer, which is
 * how a stand-in feed is reached in tests. Anything else is not turned into a link.
 */
export function downloadPageLink(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return undefined;
    if (parsed.protocol === "https:") return parsed.toString();
    const local = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
    return parsed.protocol === "http:" && local ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The age of a usage figure, in the one wording used for it everywhere: "Read 2 min ago." A figure kept
 * after an unanswered read says so in the same line. Only a figure from the agent's own service has an age.
 */
export function figureAge(limit: AgentLimitStatus, nowMs: number): { words: string; earlier: boolean } | undefined {
  if (limit.source !== "provider") return undefined;
  const earlier = limit.latestReadUnanswered === true;
  const read = `Read ${timeAgo(limit.figureReadAt ?? limit.lastCheckedAt, nowMs)}.`;
  return { words: earlier ? `${read} The latest read was not answered.` : read, earlier };
}

import type { AgentKind, AgentLimitLevel, AgentLimitSource, AgentLimitStatus } from "@acs/shared";
import { HANDOVER_RESERVE } from "@acs/shared";
import { now } from "../utils.js";

interface LimitStatusInput {
  adapterId: AgentKind;
  label: string;
  providerLimit?: LimitSignal;
  providerOnly?: boolean;
}

export interface LimitSignal {
  remainingPercent?: number;
  usedPercent?: number;
  resetAt?: string;
  window?: string;
  thresholdPercent?: number;
  message?: string;
  details?: string;
  /** Set on a figure that is being kept because the latest read was not answered: the time it was read. */
  keptFrom?: string;
  provider?: AgentLimitStatus["provider"];
}

const DEFAULT_LIMIT_THRESHOLD = 50;

export function resolveLimitStatus(input: LimitStatusInput): AgentLimitStatus {
  const checkedAt = now();
  const { signal: configured, issue: configIssue } = input.providerOnly ? { signal: undefined, issue: undefined } : readConfiguredLimit(input.adapterId);
  const configuredHasFigure = hasFigure(configured);
  // The figure the agent's own service reports is the one used. A configured figure stands in only when the
  // service reports none. A configured threshold moves the warning line in both cases: it is not a usage
  // figure, so on its own it never becomes the source.
  const thresholdOnly =
    configured !== undefined &&
    !configuredHasFigure &&
    !configured.resetAt &&
    !configured.window &&
    !configured.message &&
    !configured.details;
  const providerReports = reportsFigure(input.providerLimit);
  const resolved = input.providerLimit && (providerReports || !configured || thresholdOnly)
    ? {
        source: "provider" as const,
        signal: configured?.thresholdPercent !== undefined
          ? { ...input.providerLimit, thresholdPercent: configured.thresholdPercent }
          : input.providerLimit,
      }
    : configured && !thresholdOnly
      ? { source: "configured" as const, signal: configured }
      : undefined;
  const configuredIgnored = providerReports && configuredHasFigure ? true : undefined;
  const thresholdPercent = clampPercent(
    resolved?.signal.thresholdPercent ??
      configured?.thresholdPercent ??
      readNumberEnv("AGENT_CONTROL_LIMIT_THRESHOLD") ??
      DEFAULT_LIMIT_THRESHOLD,
  );

  if (!resolved) {
    return {
      adapterId: input.adapterId,
      label: input.label,
      source: "unavailable",
      level: "unknown",
      thresholdPercent,
      message: input.adapterId === "antigravity" ? "No Antigravity local quota service detected." : `No authoritative ${input.label} quota signal is available.`,
      lastCheckedAt: checkedAt,
      details:
        "Set AGENT_CONTROL_LIMITS_JSON or AGENT_CONTROL_LIMIT_<ADAPTER>_REMAINING to enable quota warnings.",
      configIssue,
    };
  }

  return {
    ...buildLimitStatus(input, resolved.source, resolved.signal, thresholdPercent, checkedAt),
    configIssue,
    configuredIgnored,
    // The time the figure shown was read. For a figure kept after an unanswered read that is an earlier time.
    figureReadAt: resolved.source === "provider" ? resolved.signal.keptFrom ?? checkedAt : undefined,
    latestReadUnanswered: resolved.source === "provider" && resolved.signal.keptFrom ? true : undefined,
  };
}

function hasFigure(signal: LimitSignal | undefined): boolean {
  return signal?.remainingPercent !== undefined || signal?.usedPercent !== undefined;
}

/** A service reports usage either as one figure or as figures per group of models. */
function reportsFigure(signal: LimitSignal | undefined): boolean {
  return hasFigure(signal) || (signal?.provider?.groups?.length ?? 0) > 0;
}

function buildLimitStatus(
  input: LimitStatusInput,
  source: AgentLimitSource,
  signal: LimitSignal,
  thresholdPercent: number,
  checkedAt: string,
): AgentLimitStatus {
  const remainingPercent =
    signal.remainingPercent !== undefined
      ? clampPercent(signal.remainingPercent)
      : signal.usedPercent !== undefined
        ? clampPercent(100 - signal.usedPercent)
        : undefined;
  const usedPercent =
    signal.usedPercent !== undefined
      ? clampPercent(signal.usedPercent)
      : remainingPercent !== undefined
        ? clampPercent(100 - remainingPercent)
        : undefined;

  if (remainingPercent === undefined && usedPercent === undefined) {
    return {
      adapterId: input.adapterId,
      label: input.label,
      source,
      level: "unknown",
      thresholdPercent,
      resetAt: signal.resetAt,
      window: signal.window,
      message: signal.message ?? "Usage signal is available, but no percentage was provided.",
      details: signal.details,
      provider: signal.provider,
      lastCheckedAt: checkedAt,
    };
  }

  const level = levelForRemaining(remainingPercent ?? clampPercent(100 - usedPercent!), thresholdPercent);
  const message =
    signal.message ??
    `${input.label} has ${remainingPercent ?? clampPercent(100 - usedPercent!)}% usage remaining.`;

  return {
    adapterId: input.adapterId,
    label: input.label,
    source,
    level,
    thresholdPercent,
    remainingPercent,
    usedPercent,
    resetAt: signal.resetAt,
    window: signal.window,
    message,
    details: signal.details,
    provider: signal.provider,
    lastCheckedAt: checkedAt,
  };
}

export function isLimitWarning(status: AgentLimitStatus): boolean {
  if (status.source !== "configured" && status.source !== "provider") {
    return false;
  }

  return status.level === "warning" || status.level === "critical";
}

export function limitWarningKey(status: AgentLimitStatus): string {
  return [
    status.adapterId,
    status.level,
    status.remainingPercent ?? "unknown",
    status.resetAt ?? "no-reset",
    status.window ?? "no-window",
  ].join(":");
}

function levelForRemaining(remainingPercent: number, thresholdPercent: number): AgentLimitLevel {
  if (remainingPercent <= HANDOVER_RESERVE) {
    return "critical";
  }

  if (remainingPercent <= thresholdPercent) {
    return "warning";
  }

  if (remainingPercent <= thresholdPercent + 15) {
    return "notice";
  }

  return "ok";
}

function readConfiguredLimit(adapterId: AgentKind): { signal?: LimitSignal; issue?: string } {
  const fromJson = readConfiguredLimitJson(adapterId);
  if (fromJson.signal) {
    return fromJson;
  }
  const issue = fromJson.issue;

  const prefix = `AGENT_CONTROL_LIMIT_${adapterId.toUpperCase()}_`;
  const remainingPercent = readNumberEnv(`${prefix}REMAINING`);
  const usedPercent = readNumberEnv(`${prefix}USED`);
  const thresholdPercent = readNumberEnv(`${prefix}THRESHOLD`);
  const resetAt = process.env[`${prefix}RESET_AT`];
  const window = process.env[`${prefix}WINDOW`];
  const message = process.env[`${prefix}MESSAGE`];
  const details = process.env[`${prefix}DETAILS`];

  if (
    remainingPercent === undefined &&
    usedPercent === undefined &&
    thresholdPercent === undefined &&
    !resetAt &&
    !window &&
    !message &&
    !details
  ) {
    return { issue };
  }

  return {
    signal: {
      remainingPercent,
      usedPercent,
      thresholdPercent,
      resetAt,
      window,
      message,
      details,
    },
    issue,
  };
}

function readConfiguredLimitJson(adapterId: AgentKind): { signal?: LimitSignal; issue?: string } {
  const raw = process.env.AGENT_CONTROL_LIMITS_JSON;
  if (!raw) {
    return {};
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, LimitSignal | undefined>;
    return { signal: parsed?.[adapterId] };
  } catch {
    // A typo in the setting must not hide the figures the provider reports, so the setting is ignored and reported.
    return { issue: "AGENT_CONTROL_LIMITS_JSON could not be read, so it was ignored. Check that it is valid JSON." };
  }
}

function readNumberEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }

  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

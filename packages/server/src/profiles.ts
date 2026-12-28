import type { AdapterStatus, AgentCapabilities, AgentKind, AgentLimitStatus, AgentProfile, AgentProfileId, AgentProviderType } from "@acs/shared";
import { now } from "./utils.js";

export const DEFAULT_PRIMARY_PROFILE_ID = "codex/default";

const EMPTY_CAPABILITIES: AgentCapabilities = {
  startSession: false,
  resumeSession: false,
  streamEvents: false,
  interrupt: false,
  semanticControl: false,
  desktopObservation: false,
  approvalGatedMutation: false,
};

export function builtInProfileId(adapterId: AgentKind): AgentProfileId {
  return `${adapterId}/default`;
}

export function profileAdapterId(profileId: AgentProfileId, profiles: AgentProfile[]): AgentKind | undefined {
  return profiles.find((profile) => profile.id === profileId)?.adapterId;
}

export function syncProfilesWithAdapters(input: {
  existingProfiles: AgentProfile[];
  adapters: AdapterStatus[];
}): AgentProfile[] {
  const timestamp = now();
  const adapterById = new Map(input.adapters.map((adapter) => [adapter.id, adapter]));
  const existingById = new Map(input.existingProfiles.map((profile) => [profile.id, profile]));
  const builtIns = (["codex", "claude", "antigravity"] as AgentKind[]).map((adapterId) =>
    createProfileFromAdapter({
      adapterId,
      profileId: builtInProfileId(adapterId),
      label: adapterLabel(adapterId),
      providerType: adapterId,
      builtIn: true,
      timestamp,
      adapter: adapterById.get(adapterId),
      existing: existingById.get(builtInProfileId(adapterId)),
    }),
  );

  const custom = input.existingProfiles
    .filter((profile) => !profile.builtIn)
    .map((profile) => {
      const adapter = adapterById.get(profile.adapterId);
      return {
        ...profile,
        health: adapter?.health ?? profile.health,
        capabilities: adapter?.capabilities ?? profile.capabilities,
        limits: scopedProfileLimits(adapter?.limits ?? profile.limits, profile.quotaFamily) ?? profile.limits,
        details: adapter?.details ?? profile.details,
        executionMode: profile.executionMode ?? adapter?.executionMode,
        authStatus: adapter?.authStatus ?? profile.authStatus,
        updatedAt: timestamp,
      };
    });

  return [...builtIns, ...custom];
}

export function createAgentProfile(input: {
  providerType: AgentProviderType;
  label: string;
  model?: string;
  command?: string;
  argsTemplate?: string[];
  enabled?: boolean;
  adapter?: AdapterStatus;
}): AgentProfile {
  const timestamp = now();
  const adapterId = adapterIdForProvider(input.providerType);
  const profileId = profileIdForInput(input.providerType, input.model, input.label);
  const adapter = input.adapter;

  return {
    id: profileId,
    adapterId,
    providerType: input.providerType,
    label: input.label,
    model: input.model,
    command: input.command,
    argsTemplate: input.argsTemplate,
    builtIn: false,
    enabled: input.enabled ?? true,
    local: input.providerType === "ollama",
    executionMode: input.providerType === "ollama" ? "managed" : adapter?.executionMode,
    authStatus: adapter?.authStatus,
    quotaFamily: input.providerType === "antigravity" ? "gemini" : "default",
    capabilities: adapter?.capabilities ?? capabilitiesForProvider(input.providerType),
    limits:
      scopedProfileLimits(adapter?.limits, input.providerType === "antigravity" ? "gemini" : "default") ??
      {
        adapterId,
        label: input.label,
        source: "unavailable",
        level: "unknown",
        message: "No provider quota signal is available for this profile.",
        thresholdPercent: 50,
        lastCheckedAt: timestamp,
      },
    health: adapter?.health ?? "missing",
    details: adapter?.details,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function createProfileFromAdapter(input: {
  adapterId: AgentKind;
  profileId: AgentProfileId;
  label: string;
  providerType: AgentProviderType;
  builtIn: boolean;
  timestamp: string;
  adapter?: AdapterStatus;
  existing?: AgentProfile;
}): AgentProfile {
  const adapter = input.adapter;

  return {
    id: input.profileId,
    adapterId: input.adapterId,
    providerType: input.providerType,
    label: input.label,
    description: input.existing?.description,
    builtIn: input.builtIn,
    enabled: adapter?.authStatus === "unauthenticated" ? false : (input.existing?.enabled ?? true),
    local: input.adapterId === "ollama",
    executionMode:
      input.existing?.executionMode ??
      adapter?.executionMode ??
      (input.adapterId === "antigravity" ? "managed_read_only" : "managed"),
    authStatus: adapter?.authStatus ?? input.existing?.authStatus,
    quotaFamily: input.existing?.quotaFamily ?? (input.adapterId === "antigravity" ? "gemini" : "default"),
    capabilities: adapter?.capabilities ?? EMPTY_CAPABILITIES,
    limits:
      scopedProfileLimits(adapter?.limits, input.existing?.quotaFamily ?? (input.adapterId === "antigravity" ? "gemini" : "default")) ??
      {
        adapterId: input.adapterId,
        label: input.label,
        source: "unavailable",
        level: "unknown",
        message: "Adapter has not been detected yet.",
        thresholdPercent: 50,
        lastCheckedAt: input.timestamp,
      },
    health: adapter?.health ?? "missing",
    details: adapter?.details,
    createdAt: input.existing?.createdAt ?? input.timestamp,
    updatedAt: input.timestamp,
  };
}

function adapterIdForProvider(providerType: AgentProviderType): AgentKind {
  return providerType === "custom" ? "ollama" : providerType;
}

function capabilitiesForProvider(providerType: AgentProviderType): AgentCapabilities {
  if (providerType === "ollama") {
    return {
      startSession: true,
      resumeSession: false,
      streamEvents: true,
      interrupt: true,
      semanticControl: true,
      desktopObservation: false,
      approvalGatedMutation: true,
    };
  }

  return EMPTY_CAPABILITIES;
}

function profileIdForInput(providerType: AgentProviderType, model: string | undefined, label: string): AgentProfileId {
  if (providerType === "ollama") {
    return `ollama/${slug(model ?? label)}`;
  }

  return `${providerType}/${slug(label)}`;
}

function adapterLabel(adapterId: AgentKind): string {
  if (adapterId === "codex") {
    return "Codex";
  }
  if (adapterId === "claude") {
    return "Claude Code";
  }
  if (adapterId === "antigravity") {
    return "Antigravity";
  }

  return "Ollama";
}

function slug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || "default";
}

function scopedProfileLimits(limit: AgentLimitStatus | undefined, family: AgentProfile["quotaFamily"]): AgentLimitStatus | undefined {
  if (!limit || !family || family === "default" || !limit.provider?.groups?.length) return limit;
  const group = limit.provider.groups.find((candidate) =>
    family === "gemini" ? /gemini/i.test(candidate.label) : /claude|gpt/i.test(candidate.label),
  );
  if (!group) return limit;
  const usable = group.buckets.filter((bucket) => !bucket.disabled);
  const remainingPercent = usable.length ? Math.min(...usable.map((bucket) => bucket.remainingPercent)) : 0;
  const level = remainingPercent <= 10 ? "critical" : remainingPercent <= limit.thresholdPercent ? "warning" : "ok";
  return {
    ...limit,
    remainingPercent,
    usedPercent: 100 - remainingPercent,
    level,
    message: `${group.label}: ${remainingPercent}% remaining across usable windows.`,
  };
}

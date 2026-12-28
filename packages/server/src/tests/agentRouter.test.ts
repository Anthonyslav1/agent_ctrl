import { describe, expect, it } from "vitest";
import type { AdapterHealth, AdapterStatus, AgentKind, AgentLimitLevel, AgentLimitSource, AgentProfile } from "@acs/shared";
import { routeAgent } from "../routing/agentRouter.js";

describe("agent router", () => {
  it("chooses Codex for mutating implementation when healthy and quota is available", () => {
    const route = routeAgent({
      phase: "implementation",
      prompt: "Implement the dashboard fix",
      adapters: [adapter("codex", 80), adapter("claude", 100), adapter("antigravity", 100)],
      mutating: true,
    });

    expect(route.selectedAdapterId).toBe("codex");
    expect(route.fallback).toBe(false);
  });

  it("routes mutation away from Codex when Codex has zero authoritative quota", () => {
    const route = routeAgent({
      phase: "implementation",
      prompt: "Implement the dashboard fix",
      adapters: [adapter("codex", 0), adapter("claude", 100), adapter("antigravity", 100)],
      mutating: true,
    });

    expect(route.selectedAdapterId).toBe("claude");
    expect(route.candidates.find((candidate) => candidate.adapterId === "codex")?.disposition).toBe("excluded");
    expect(route.candidates.find((candidate) => candidate.adapterId === "codex")?.reason).toContain("exhausted");
  });

  it("downranks warning quota without excluding the adapter", () => {
    const route = routeAgent({
      phase: "implementation",
      prompt: "Implement the dashboard fix",
      adapters: [adapter("codex", 0), adapter("claude", 40), adapter("antigravity", 100)],
      mutating: true,
    });

    expect(route.selectedAdapterId).toBe("claude");
    expect(route.candidates.find((candidate) => candidate.adapterId === "claude")?.disposition).toBe("selected");
    expect(route.reason).toContain("despite");
  });

  it("prefers Antigravity for visual verification when available", () => {
    const route = routeAgent({
      phase: "verification",
      prompt: "Verify the responsive browser UI",
      adapters: [adapter("codex", 100), adapter("claude", 100), adapter("antigravity", 90)],
      mutating: false,
    });

    expect(route.selectedAdapterId).toBe("antigravity");
  });

  it("does not hold an unknown usage figure against an agent", () => {
    const route = routeAgent({
      phase: "implementation",
      prompt: "Implement the dashboard fix",
      adapters: [
        adapter("codex", undefined, {
          source: "unavailable",
          level: "unknown",
        }),
        adapter("claude", 100),
        adapter("antigravity", 100),
      ],
      mutating: true,
    });

    expect(route.selectedAdapterId).toBe("codex");
  });

  it("creates an explicit fallback route when every adapter is exhausted", () => {
    const route = routeAgent({
      phase: "implementation",
      prompt: "Implement the dashboard fix",
      adapters: [adapter("codex", 0), adapter("claude", 0), adapter("antigravity", 0)],
      mutating: true,
    });

    expect(route.selectedAdapterId).toBe("codex");
    expect(route.fallback).toBe(true);
    expect(route.reason).toContain("fallback");
  });

  it("uses project primary profile as a routing bias when the profile is suitable", () => {
    const adapters = [adapter("codex", 100), adapter("claude", 100), adapter("antigravity", 100)];
    const profiles = adapters.map((candidate) => profile(`${candidate.id}/default`, candidate));
    const route = routeAgent({
      phase: "implementation",
      prompt: "Implement the dashboard fix",
      adapters,
      profiles,
      primaryProfileId: "claude/default",
      mutating: true,
    });

    expect(route.selectedAdapterId).toBe("claude");
    expect(route.selectedProfileId).toBe("claude/default");
    expect(route.candidates.find((candidate) => candidate.profileId === "claude/default")?.disposition).toBe("selected");
  });
});

function adapter(
  id: AgentKind,
  remainingPercent: number | undefined,
  overrides: {
    source?: AgentLimitSource;
    level?: AgentLimitLevel;
    health?: AdapterHealth;
  } = {},
): AdapterStatus {
  const level =
    overrides.level ??
    (remainingPercent === undefined
      ? "unknown"
      : remainingPercent <= 10
        ? "critical"
        : remainingPercent <= 50
          ? "warning"
          : "ok");

  return {
    id,
    label: id === "codex" ? "Codex" : id === "claude" ? "Claude Code" : "Antigravity",
    health: overrides.health ?? "ready",
    installed: true,
    capabilities: {
      startSession: true,
      resumeSession: true,
      streamEvents: true,
      interrupt: true,
      semanticControl: true,
      desktopObservation: id === "antigravity",
      approvalGatedMutation: true,
    },
    limits: {
      adapterId: id,
      label: id,
      source: overrides.source ?? "provider",
      level,
      message: remainingPercent === undefined ? "No provider quota" : `${remainingPercent}% remaining`,
      thresholdPercent: 50,
      remainingPercent,
      usedPercent: remainingPercent === undefined ? undefined : 100 - remainingPercent,
      lastCheckedAt: "2026-06-20T00:00:00.000Z",
    },
    lastCheckedAt: "2026-06-20T00:00:00.000Z",
  };
}

function profile(id: string, status: AdapterStatus): AgentProfile {
  return {
    id,
    adapterId: status.id,
    providerType: status.id,
    label: status.label,
    builtIn: true,
    enabled: true,
    local: status.id === "ollama",
    capabilities: status.capabilities,
    limits: status.limits,
    health: status.health,
    createdAt: status.lastCheckedAt,
    updatedAt: status.lastCheckedAt,
  };
}

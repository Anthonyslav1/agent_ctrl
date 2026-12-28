import { describe, expect, it } from "vitest";
import type { AdapterStatus } from "@acs/shared";
import { normalizeCodexRateLimits, windowLabel } from "../limits/codexRateLimits.js";
import { resolveLimitStatus } from "../limits/limitStatus.js";
import { routeAgent } from "../routing/agentRouter.js";

describe("Codex rate-limit normalization", () => {
  it("prefers the codex limit bucket when present", () => {
    const signal = normalizeCodexRateLimits({
      rateLimits: {
        limitId: "default",
        primary: {
          usedPercent: 10,
          resetsAt: 1781817600,
          windowDurationMins: 60,
        },
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          limitName: "Codex",
          planType: "plus",
          rateLimitReachedType: "rate_limit_reached",
          primary: {
            usedPercent: 65,
            resetsAt: 1781821200,
            windowDurationMins: 300,
          },
          secondary: {
            usedPercent: 20,
            resetsAt: null,
            windowDurationMins: null,
          },
        },
      },
    });

    expect(signal?.usedPercent).toBe(65);
    expect(signal?.remainingPercent).toBe(35);
    expect(signal?.resetAt).toBe("2026-06-18T22:20:00.000Z");
    expect(signal?.window).toBe("5-hour limit");
    expect(signal?.provider?.limitId).toBe("codex");
    expect(signal?.provider?.limitName).toBe("Codex");
    expect(signal?.provider?.planType).toBe("plus");
    expect(signal?.provider?.rateLimitReachedType).toBe("rate_limit_reached");
    expect(signal?.provider?.secondary?.remainingPercent).toBe(80);
  });

  it("falls back to the historical single bucket", () => {
    const signal = normalizeCodexRateLimits({
      rateLimits: {
        limitId: "default",
        primary: {
          usedPercent: 12,
          resetsAt: null,
          windowDurationMins: null,
        },
      },
      rateLimitsByLimitId: null,
    });

    expect(signal?.usedPercent).toBe(12);
    expect(signal?.remainingPercent).toBe(88);
    expect(signal?.resetAt).toBeUndefined();
    expect(signal?.window).toBe("Usage limit");
  });

  it("falls back to individual spend-control remaining percent", () => {
    const signal = normalizeCodexRateLimits({
      rateLimits: {
        limitId: "codex",
        individualLimit: {
          remainingPercent: 7,
          resetsAt: 1781821200,
        },
      },
    });

    expect(signal?.remainingPercent).toBe(7);
    expect(signal?.usedPercent).toBe(93);
    expect(signal?.resetAt).toBe("2026-06-18T22:20:00.000Z");
  });

  it("returns undefined when no real quota percent is present", () => {
    expect(
      normalizeCodexRateLimits({
        rateLimits: {
          limitId: "codex",
          limitName: "Codex",
        },
      }),
    ).toBeUndefined();
  });

  // The payload below is what `account/rateLimits/read` returned on 28 November 2026 for an account whose
  // weekly usage was spent, with the account identifier removed. The 5-hour window was almost unused.
  const exhaustedWeekly = {
    ordinaryUsageAllowed: false,
    rateLimits: {
      limitId: "codex",
      limitName: null,
      normalModelSlug: null,
      primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: 1795884897 },
      secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1795980956 },
      credits: { hasCredits: false, unlimited: false, balance: "0" },
      individualLimit: null,
      spendControlReached: false,
      planType: "plus",
      rateLimitReachedType: "rate_limit_reached",
    },
    rateLimitsByLimitId: {
      codex: {
        limitId: "codex",
        limitName: null,
        normalModelSlug: null,
        primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: 1795884897 },
        secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1795980956 },
        credits: { hasCredits: false, unlimited: false, balance: "0" },
        individualLimit: null,
        spendControlReached: false,
        planType: "plus",
        rateLimitReachedType: "rate_limit_reached",
      },
    },
    accountId: "<redacted>",
  };

  it("reports the spent weekly window, not the fresh 5-hour window, for a real exhausted account", () => {
    const signal = normalizeCodexRateLimits(exhaustedWeekly);

    expect(signal?.remainingPercent).toBe(0);
    expect(signal?.usedPercent).toBe(100);
    expect(signal?.resetAt).toBe("2026-11-29T19:35:56.000Z");
    expect(signal?.window).toBe("Weekly limit");
    expect(signal?.message).toBe("Codex has 0% remaining on the weekly limit.");
    expect(signal?.provider?.primary?.remainingPercent).toBe(99);
    expect(signal?.provider?.secondary?.remainingPercent).toBe(0);
    expect(signal?.provider?.rateLimitReachedType).toBe("rate_limit_reached");
  });

  it("routes work away from the real exhausted account and says why", () => {
    const limits = resolveLimitStatus({ adapterId: "codex", label: "Codex", providerLimit: normalizeCodexRateLimits(exhaustedWeekly) });
    expect(limits.source).toBe("provider");
    expect(limits.level).toBe("critical");
    expect(limits.remainingPercent).toBe(0);
    expect(limits.resetAt).toBe("2026-11-29T19:35:56.000Z");

    const withClaude = routeAgent({
      phase: "implementation",
      prompt: "Add one line at the end of README.md",
      adapters: [status("codex", limits), status("claude")],
      mutating: true,
    });
    expect(withClaude.selectedAdapterId).toBe("claude");
    expect(withClaude.fallback).toBe(false);
    const codex = withClaude.candidates.find((candidate) => candidate.adapterId === "codex");
    expect(codex?.disposition).toBe("excluded");
    expect(codex?.reason).toBe("Codex exhausted (0% provider quota)");

    const alone = routeAgent({
      phase: "implementation",
      prompt: "Add one line at the end of README.md",
      adapters: [status("codex", limits)],
      mutating: true,
    });
    expect(alone.selectedAdapterId).toBe("codex");
    expect(alone.fallback).toBe(true);
    expect(alone.reason).toContain("Codex exhausted (0% provider quota)");
  });

  it("picks the window with less left when neither is spent", () => {
    const signal = normalizeCodexRateLimits({
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: 1795884897 },
        secondary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: 1795980956 },
      },
    });

    expect(signal?.remainingPercent).toBe(20);
    expect(signal?.window).toBe("5-hour limit");
    expect(signal?.resetAt).toBe("2026-11-28T16:54:57.000Z");
  });

  it("names windows by their length", () => {
    expect(windowLabel(300)).toBe("5-hour limit");
    expect(windowLabel(10080)).toBe("Weekly limit");
    expect(windowLabel(1440)).toBe("Daily limit");
    expect(windowLabel(4320)).toBe("3-day limit");
    expect(windowLabel(45)).toBe("45-minute limit");
    expect(windowLabel(undefined)).toBe("Usage limit");
  });
});

function status(id: "codex" | "claude", limits?: AdapterStatus["limits"]): AdapterStatus {
  const label = id === "codex" ? "Codex" : "Claude Code";
  return {
    id,
    label,
    health: "ready",
    installed: true,
    capabilities: {
      startSession: true,
      resumeSession: true,
      streamEvents: true,
      interrupt: true,
      semanticControl: true,
      desktopObservation: false,
      approvalGatedMutation: true,
    },
    limits: limits ?? resolveLimitStatus({ adapterId: id, label }),
    lastCheckedAt: new Date(0).toISOString(),
  };
}

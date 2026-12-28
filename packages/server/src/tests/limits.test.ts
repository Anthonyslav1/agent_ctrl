import { afterEach, describe, expect, it, vi } from "vitest";
import { isLimitWarning, resolveLimitStatus } from "../limits/limitStatus.js";

describe("limit status", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("warns when an adapter has 50 percent or less remaining", () => {
    vi.stubEnv("AGENT_CONTROL_LIMIT_CLAUDE_REMAINING", "50");

    const status = resolveLimitStatus({
      adapterId: "claude",
      label: "Claude Code",
    });

    expect(status.remainingPercent).toBe(50);
    expect(status.thresholdPercent).toBe(50);
    expect(status.level).toBe("warning");
    expect(isLimitWarning(status)).toBe(true);
  });

  it("supports one JSON configuration for all adapters", () => {
    vi.stubEnv(
      "AGENT_CONTROL_LIMITS_JSON",
      JSON.stringify({
        codex: {
          remainingPercent: 8,
          resetAt: "2026-06-12T12:00:00.000Z",
          window: "daily",
        },
        antigravity: {
          usedPercent: 20,
        },
      }),
    );

    const codex = resolveLimitStatus({
      adapterId: "codex",
      label: "Codex",
    });
    const antigravity = resolveLimitStatus({
      adapterId: "antigravity",
      label: "Antigravity",
    });

    expect(codex.level).toBe("critical");
    expect(codex.remainingPercent).toBe(8);
    expect(codex.resetAt).toBe("2026-06-12T12:00:00.000Z");
    expect(antigravity.level).toBe("ok");
    expect(antigravity.remainingPercent).toBe(80);
  });

  it("reports unknown when no limit signal is configured", () => {
    const status = resolveLimitStatus({
      adapterId: "claude",
      label: "Claude Code",
    });

    expect(status.level).toBe("unknown");
    expect(status.source).toBe("unavailable");
    expect(isLimitWarning(status)).toBe(false);
  });

  it("uses the provider's figure when no configuration is present", () => {
    const status = resolveLimitStatus({
      adapterId: "codex",
      label: "Codex",
      providerLimit: {
        remainingPercent: 42,
        message: "Provider value",
      },
    });

    expect(status.source).toBe("provider");
    expect(status.remainingPercent).toBe(42);
    expect(status.message).toBe("Provider value");
  });

  it("uses the provider's figure when one is reported, and says that the configured figure is not used", () => {
    vi.stubEnv("AGENT_CONTROL_LIMIT_CODEX_REMAINING", "80");

    const status = resolveLimitStatus({
      adapterId: "codex",
      label: "Codex",
      providerLimit: {
        remainingPercent: 20,
      },
    });

    expect(status.source).toBe("provider");
    expect(status.remainingPercent).toBe(20);
    expect(status.configuredIgnored).toBe(true);
  });

  it("uses the configured figure only when the provider reports none", () => {
    vi.stubEnv("AGENT_CONTROL_LIMIT_CODEX_REMAINING", "80");

    const status = resolveLimitStatus({ adapterId: "codex", label: "Codex" });

    expect(status.source).toBe("configured");
    expect(status.remainingPercent).toBe(80);
    expect(status.configuredIgnored).toBeUndefined();
  });

  it("uses the configured figure when the provider answers without a figure", () => {
    vi.stubEnv("AGENT_CONTROL_LIMIT_CODEX_REMAINING", "80");

    const status = resolveLimitStatus({
      adapterId: "codex",
      label: "Codex",
      providerLimit: { message: "The service answered without a percentage." },
    });

    expect(status.source).toBe("configured");
    expect(status.remainingPercent).toBe(80);
    expect(status.configuredIgnored).toBeUndefined();
  });

  it("treats figures reported per group of models as the provider's figure", () => {
    vi.stubEnv("AGENT_CONTROL_LIMIT_ANTIGRAVITY_REMAINING", "80");

    const status = resolveLimitStatus({
      adapterId: "antigravity",
      label: "Antigravity",
      providerLimit: {
        message: "Groups were read, but no bucket applies.",
        provider: { groups: [{ label: "Gemini Models", buckets: [{ label: "Weekly", remainingPercent: 0, usedPercent: 100, disabled: true }] }] },
      },
    });

    expect(status.source).toBe("provider");
    expect(status.configuredIgnored).toBe(true);
  });

  it("applies a configured threshold to the provider's figure when both a figure and a threshold are configured", () => {
    vi.stubEnv("AGENT_CONTROL_LIMIT_CODEX_REMAINING", "80");
    vi.stubEnv("AGENT_CONTROL_LIMIT_CODEX_THRESHOLD", "70");

    const status = resolveLimitStatus({
      adapterId: "codex",
      label: "Codex",
      providerLimit: { remainingPercent: 64 },
    });

    expect(status.source).toBe("provider");
    expect(status.remainingPercent).toBe(64);
    expect(status.thresholdPercent).toBe(70);
    expect(status.level).toBe("warning");
  });

  it("applies a configured threshold to the configured figure when the provider reports none", () => {
    vi.stubEnv("AGENT_CONTROL_LIMIT_CLAUDE_REMAINING", "64");
    vi.stubEnv("AGENT_CONTROL_LIMIT_CLAUDE_THRESHOLD", "70");

    const status = resolveLimitStatus({ adapterId: "claude", label: "Claude Code" });

    expect(status.source).toBe("configured");
    expect(status.thresholdPercent).toBe(70);
    expect(status.level).toBe("warning");
  });

  it("carries the read time of a figure that is kept after an unanswered read", () => {
    const status = resolveLimitStatus({
      adapterId: "codex",
      label: "Codex",
      providerLimit: { remainingPercent: 45, keptFrom: "2026-12-01T10:00:00.000Z" },
    });

    expect(status.source).toBe("provider");
    expect(status.figureReadAt).toBe("2026-12-01T10:00:00.000Z");
    expect(status.latestReadUnanswered).toBe(true);
    expect(new Date(status.lastCheckedAt).getTime()).toBeGreaterThan(new Date(status.figureReadAt!).getTime());
  });

  it("lets a threshold on its own move the warning line without replacing the provider figure", () => {
    vi.stubEnv("AGENT_CONTROL_LIMIT_CODEX_THRESHOLD", "70");

    const status = resolveLimitStatus({
      adapterId: "codex",
      label: "Codex",
      providerLimit: { remainingPercent: 64 },
    });

    expect(status.source).toBe("provider");
    expect(status.remainingPercent).toBe(64);
    expect(status.thresholdPercent).toBe(70);
    expect(status.level).toBe("warning");
  });

  it("does not let a threshold on its own stand in for a usage figure when the provider reports none", () => {
    vi.stubEnv("AGENT_CONTROL_LIMIT_CLAUDE_THRESHOLD", "30");

    const status = resolveLimitStatus({
      adapterId: "claude",
      label: "Claude Code",
    });

    expect(status.source).toBe("unavailable");
    expect(status.level).toBe("unknown");
    expect(status.thresholdPercent).toBe(30);
    expect(status.remainingPercent).toBeUndefined();
  });

  it("treats a threshold set through the JSON setting the same way", () => {
    vi.stubEnv("AGENT_CONTROL_LIMITS_JSON", JSON.stringify({ codex: { thresholdPercent: 30 } }));

    const status = resolveLimitStatus({
      adapterId: "codex",
      label: "Codex",
      providerLimit: { remainingPercent: 0, resetAt: "2026-11-29T19:35:56.000Z", window: "Weekly limit" },
    });

    expect(status.source).toBe("provider");
    expect(status.remainingPercent).toBe(0);
    expect(status.thresholdPercent).toBe(30);
    expect(status.level).toBe("critical");
    expect(status.resetAt).toBe("2026-11-29T19:35:56.000Z");
  });

  it("ignores configuration JSON it cannot read and keeps the provider figure", () => {
    vi.stubEnv("AGENT_CONTROL_LIMITS_JSON", "{ codex: 8 ");

    const status = resolveLimitStatus({
      adapterId: "codex",
      label: "Codex",
      providerLimit: { remainingPercent: 64 },
    });

    expect(status.source).toBe("provider");
    expect(status.remainingPercent).toBe(64);
    expect(status.configIssue).toContain("AGENT_CONTROL_LIMITS_JSON");
  });

  it("gives a figure that was just read its own read time, and marks nothing as unanswered", () => {
    const status = resolveLimitStatus({ adapterId: "codex", label: "Codex", providerLimit: { remainingPercent: 45 } });

    expect(status.figureReadAt).toBe(status.lastCheckedAt);
    expect(status.latestReadUnanswered).toBeUndefined();
  });

  it("gives a configured figure no read time, since it was not read from anywhere", () => {
    vi.stubEnv("AGENT_CONTROL_LIMIT_CLAUDE_REMAINING", "50");

    const status = resolveLimitStatus({ adapterId: "claude", label: "Claude Code" });

    expect(status.source).toBe("configured");
    expect(status.figureReadAt).toBeUndefined();
  });

  it("carries no tally of local activity: an agent that reports no usage has no number of any kind", () => {
    const status = resolveLimitStatus({ adapterId: "claude", label: "Claude Code" });

    expect(status.source).toBe("unavailable");
    expect(status.message).toBe("No authoritative Claude Code quota signal is available.");
    expect(isLimitWarning(status)).toBe(false);
    for (const key of ["estimate", "observedTurns", "usedPercent", "remainingPercent"]) {
      expect(key in status && (status as unknown as Record<string, unknown>)[key] !== undefined, key).toBe(false);
    }
    expect(JSON.stringify(status)).not.toMatch(/observed|turns/i);
  });
});

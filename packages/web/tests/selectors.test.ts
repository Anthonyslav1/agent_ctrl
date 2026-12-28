import { describe, expect, it } from "vitest";
import type { AgentLimitStatus, AppState } from "@acs/shared";
import { figureAge, selectNextAction, selectQuotaViewModel, timeAgo } from "../src/selectors.js";

describe("quota view model", () => {
  it("keeps grouped quota available when Gemini has budget and Claude/GPT is exhausted", () => {
    const view = selectQuotaViewModel(groupedLimit([
      { label: "Gemini Models", remainingPercent: 95.5 },
      { label: "Claude and GPT models", remainingPercent: 0 },
    ]));

    expect(view.available).toBe(true);
    expect(view.allExhausted).toBe(false);
    expect(view.remainingPercent).toBe(95.5);
  });

  it("reports all exhausted only when every enabled bucket is empty", () => {
    const view = selectQuotaViewModel(groupedLimit([
      { label: "Gemini Models", remainingPercent: 0 },
      { label: "Claude and GPT models", remainingPercent: 0 },
    ]));

    expect(view.available).toBe(false);
    expect(view.allExhausted).toBe(true);
  });

  it("does not count a disabled 100 percent bucket as usable", () => {
    const view = selectQuotaViewModel(groupedLimit([
      { label: "Weekly", remainingPercent: 0 },
      { label: "Five Hour", remainingPercent: 100, disabled: true },
    ]));

    expect(view.available).toBe(false);
    expect(view.allExhausted).toBe(true);
  });

  it("keeps unavailable distinct from exhausted", () => {
    const view = selectQuotaViewModel({
      adapterId: "claude",
      label: "Claude Code",
      source: "unavailable",
      level: "unknown",
      message: "No official quota source detected.",
      thresholdPercent: 50,
      lastCheckedAt: new Date(0).toISOString(),
    });

    expect(view.unavailable).toBe(true);
    expect(view.allExhausted).toBe(false);
  });

  it("shows a Codex account with a spent weekly limit as out of usage", () => {
    // What the service reported on 28 November 2026 for an account whose weekly usage was spent
    // while its 5-hour window was almost unused.
    const view = selectQuotaViewModel({
      adapterId: "codex",
      label: "Codex",
      source: "provider",
      level: "critical",
      thresholdPercent: 50,
      remainingPercent: 0,
      usedPercent: 100,
      resetAt: "2026-11-29T19:35:56.000Z",
      window: "Weekly limit",
      message: "Codex has 0% remaining on the weekly limit.",
      details: "Read via Codex app-server account/rateLimits/read (codex).",
      provider: {
        limitId: "codex",
        planType: "plus",
        rateLimitReachedType: "rate_limit_reached",
        primary: { name: "primary", usedPercent: 1, remainingPercent: 99, resetAt: "2026-11-28T16:54:57.000Z", windowDurationMins: 300 },
        secondary: { name: "secondary", usedPercent: 100, remainingPercent: 0, resetAt: "2026-11-29T19:35:56.000Z", windowDurationMins: 10080 },
      },
      lastCheckedAt: "2026-11-28T12:33:00.000Z",
    });

    expect(view.grouped).toBe(false);
    expect(view.allExhausted).toBe(true);
    expect(view.available).toBe(false);
    expect(view.unavailable).toBe(false);
    expect(view.remainingPercent).toBe(0);
  });
});

describe("next action", () => {
  it("shows one pending approval before preview or handover", () => {
    const state = {
      approvals: [{ id: "approval", status: "pending", projectId: "project", taskId: "task" }],
      taskPreviews: [{ id: "preview", status: "pending", projectId: "project" }],
      handoverRecords: [{ id: "handover", status: "pending", projectId: "project", taskId: "task" }],
    } as AppState;

    const action = selectNextAction(state, "project", "task");
    expect(action.kind).toBe("approval");
  });
});

describe("the time a usage figure was read", () => {
  const read = "2026-12-02T10:00:00.000Z";
  const after = (ms: number) => new Date(read).getTime() + ms;

  it("counts in minutes, then hours, then days", () => {
    expect(timeAgo(read, after(20 * 1000))).toBe("just now");
    expect(timeAgo(read, after(60 * 1000))).toBe("1 min ago");
    expect(timeAgo(read, after(2 * 60 * 1000 + 59 * 1000))).toBe("2 min ago");
    expect(timeAgo(read, after(3 * 60 * 60 * 1000))).toBe("3 h ago");
    expect(timeAgo(read, after(49 * 60 * 60 * 1000))).toBe("2 d ago");
  });

  it("does not show a time in the future or a time it cannot read as a number", () => {
    expect(timeAgo(read, after(-5000))).toBe("just now");
    expect(timeAgo(undefined, after(0))).toBe("at an unknown time");
    expect(timeAgo("not a time", after(0))).toBe("at an unknown time");
  });
});

describe("the age of a usage figure on its card", () => {
  const read = "2026-12-02T10:00:00.000Z";
  const now = new Date(read).getTime() + 2 * 60 * 1000;
  const base: AgentLimitStatus = {
    adapterId: "codex",
    label: "Codex",
    source: "provider",
    level: "ok",
    message: "Codex has 62% remaining.",
    thresholdPercent: 50,
    remainingPercent: 62,
    lastCheckedAt: read,
    figureReadAt: read,
  };

  it("uses one wording for a figure just read and for one kept after an unanswered read", () => {
    expect(figureAge(base, now)).toEqual({ words: "Read 2 min ago.", earlier: false });
    expect(figureAge({ ...base, lastCheckedAt: new Date(now).toISOString(), latestReadUnanswered: true }, now)).toEqual({
      words: "Read 2 min ago. The latest read was not answered.",
      earlier: true,
    });
  });

  it("gives no age to a figure that was not read from the agent's own service", () => {
    expect(figureAge({ ...base, source: "configured", figureReadAt: undefined }, now)).toBeUndefined();
    expect(figureAge({ ...base, source: "unavailable", figureReadAt: undefined, remainingPercent: undefined }, now)).toBeUndefined();
  });
});

function groupedLimit(
  buckets: Array<{ label: string; remainingPercent: number; disabled?: boolean }>,
): AgentLimitStatus {
  return {
    adapterId: "antigravity",
    label: "Antigravity",
    source: "provider",
    level: "warning",
    message: "Grouped quota",
    thresholdPercent: 50,
    lastCheckedAt: new Date(0).toISOString(),
    provider: {
      groups: [
        {
          label: "Provider limits",
          buckets: buckets.map((bucket, index) => ({
            id: String(index),
            label: bucket.label,
            remainingPercent: bucket.remainingPercent,
            usedPercent: 100 - bucket.remainingPercent,
            disabled: bucket.disabled,
          })),
        },
      ],
    },
  };
}

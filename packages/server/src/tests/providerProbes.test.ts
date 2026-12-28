import { afterEach, describe, expect, it, vi } from "vitest";
import type { LimitSignal } from "../limits/limitStatus.js";
import { parseLimitSignal, probeProviderLimitSignal, rememberingLastFigure } from "../limits/providerProbes.js";

describe("provider usage probes", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("does not treat prompt history as provider quota", () => {
    const signal = parseLimitSignal(
      JSON.stringify({
        "electron-persisted-atom-state": {
          "prompt-history": {
            thread: [
              "Codex: 50% remaining, 50% used, source provider, level warning.",
            ],
          },
        },
      }),
    );

    expect(signal).toBeUndefined();
  });

  it("does not parse generic explicit usage text as provider quota", () => {
    const signal = parseLimitSignal("remainingPercent: 42");

    expect(signal).toBeUndefined();
  });

  describe("when a usage read is not answered", () => {
    const input = { adapterId: "codex" as const, label: "Codex" };
    const minute = 60 * 1000;

    function reader(answers: Array<LimitSignal | undefined | Error>) {
      let time = Date.parse("2026-12-01T10:00:00.000Z");
      const read = rememberingLastFigure(async () => {
        const answer = answers.shift();
        if (answer instanceof Error) throw answer;
        return answer;
      }, () => time);
      return { read, wait: (ms: number) => { time += ms; } };
    }

    it("keeps the last figure for ten minutes and says when it was read", async () => {
      const { read, wait } = reader([{ remainingPercent: 45, window: "5-hour limit" }, undefined, new Error("timed out"), undefined]);
      expect((await read(input))?.remainingPercent).toBe(45);

      wait(4 * minute);
      const kept = await read(input);
      expect(kept?.remainingPercent).toBe(45);
      expect(kept?.details).toContain("The latest read was not answered");
      expect(kept?.details).toContain("2026-12-01T10:00:00.000Z");

      wait(5 * minute);
      expect((await read(input))?.remainingPercent).toBe(45);
      wait(2 * minute);
      expect(await read(input)).toBeUndefined();
    });

    it("keeps an account with nothing left as it is until its reset time", async () => {
      const { read, wait } = reader([{ remainingPercent: 0, resetAt: "2026-12-01T13:05:00.000Z", window: "Weekly limit" }, undefined, undefined]);
      expect((await read(input))?.remainingPercent).toBe(0);
      wait(3 * 60 * minute);
      expect((await read(input))?.remainingPercent).toBe(0);
      wait(10 * minute);
      expect(await read(input)).toBeUndefined();
    });

    it("has nothing to keep when no read was ever answered, and takes a new figure as soon as one arrives", async () => {
      const { read } = reader([undefined, { remainingPercent: 80 }, undefined, { remainingPercent: 62 }]);
      expect(await read(input)).toBeUndefined();
      expect((await read(input))?.remainingPercent).toBe(80);
      expect((await read(input))?.remainingPercent).toBe(80);
      const fresh = await read(input);
      expect(fresh?.remainingPercent).toBe(62);
      expect(fresh?.details).toBeUndefined();
    });
  });

  it("returns unavailable when the Antigravity local quota service is absent", async () => {
    vi.stubEnv("AGENT_CONTROL_ANTIGRAVITY_SIDECAR_PORT", "1");

    const signal = await probeProviderLimitSignal({
      adapterId: "antigravity",
      label: "Antigravity",
    });

    expect(signal).toBeUndefined();
  });
});

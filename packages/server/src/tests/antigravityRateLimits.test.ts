import { describe, expect, it } from "vitest";
import {
  normalizeAntigravityQuotaSummary,
  parseNetstatListeningPorts,
  probeAntigravityRateLimits,
} from "../limits/antigravityRateLimits.js";

describe("Antigravity rate-limit normalization", () => {
  it("normalizes grouped weekly and five-hour quota buckets", () => {
    const signal = normalizeAntigravityQuotaSummary(sampleQuotaResponse());

    expect(signal?.remainingPercent).toBe(90.7);
    expect(signal?.usedPercent).toBe(9.3);
    expect(signal?.resetAt).toBe("2026-06-20T00:58:16.000Z");
    expect(signal?.window).toBe("5h");
    expect(signal?.message).toContain("Gemini Models available");
    expect(signal?.message).toContain("Claude and GPT models exhausted");
    expect(signal?.provider?.groups).toHaveLength(2);
    expect(signal?.provider?.groups?.[0]?.buckets[0]?.remainingPercent).toBe(97.6);
    expect(signal?.provider?.groups?.[1]?.buckets[1]?.disabled).toBe(true);
  });

  it("keeps disabled buckets visible but excludes them from the top-level alert", () => {
    const signal = normalizeAntigravityQuotaSummary({
      response: {
        groups: [
          {
            displayName: "Disabled group",
            buckets: [
              {
                bucketId: "disabled-low",
                displayName: "Disabled low",
                remainingFraction: 0,
                disabled: true,
              },
              {
                bucketId: "active-high",
                displayName: "Active high",
                remainingFraction: 0.8,
              },
            ],
          },
        ],
      },
    });

    expect(signal?.remainingPercent).toBe(80);
    expect(signal?.provider?.groups?.[0]?.buckets[0]?.disabled).toBe(true);
  });

  it("returns undefined when no quota groups are present", () => {
    expect(normalizeAntigravityQuotaSummary({ response: { groups: [] } })).toBeUndefined();
  });
});

describe("Antigravity local quota probe", () => {
  it("discovers the sidecar and calls the language-server quota RPC", async () => {
    const calls: Array<{ port: number; path: string; token?: string }> = [];

    const signal = await probeAntigravityRateLimits({
      listeningPorts: [64178, 64179],
      timeoutMs: 25,
      requestText: async (request) => {
        calls.push({
          port: request.port,
          path: request.path,
          token: request.headers?.["x-codeium-csrf-token"],
        });

        if (request.port === 64179 && request.path === "/healthz") {
          return {
            statusCode: 200,
            headers: {},
            body: JSON.stringify({ status: "ok" }),
          };
        }

        if (request.port === 64179 && request.path === "/") {
          return {
            statusCode: 200,
            headers: {},
            body: '<script>window.__APP_CONFIG__ = {"productName":"antigravity","csrfToken":"secret-csrf","appVersion":"2.1.4"};</script>',
          };
        }

        if (
          request.port === 64178 &&
          request.protocol === "https:" &&
          request.path === "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary"
        ) {
          expect(request.headers?.["x-codeium-csrf-token"]).toBe("secret-csrf");
          expect(request.body).toBe(JSON.stringify({ forceRefresh: false }));
          return {
            statusCode: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify(sampleQuotaResponse()),
          };
        }

        throw new Error("Unexpected local request");
      },
    });

    expect(signal?.remainingPercent).toBe(90.7);
    expect(JSON.stringify(signal)).not.toContain("secret-csrf");
    expect(calls.some((call) => call.port === 64178 && call.token === "secret-csrf")).toBe(true);
  });

  it("parses loopback listening ports from netstat output", () => {
    expect(
      parseNetstatListeningPorts(`
  TCP    127.0.0.1:64178        0.0.0.0:0              LISTENING       17560
  TCP    127.0.0.1:64179        0.0.0.0:0              LISTENING       17560
  TCP    0.0.0.0:4317           0.0.0.0:0              LISTENING       1234
`),
    ).toEqual([64178, 64179]);
  });
});

function sampleQuotaResponse() {
  return {
    response: {
      groups: [
        {
          displayName: "Gemini Models",
          description: "Models within this group: Gemini Flash, Gemini Pro",
          buckets: [
            {
              bucketId: "gemini-weekly",
              displayName: "Weekly Limit",
              description: "You have used some of your weekly limit.",
              window: "weekly",
              remainingFraction: 0.97613084,
              resetTime: "2026-06-26T19:58:16Z",
            },
            {
              bucketId: "gemini-5h",
              displayName: "Five Hour Limit",
              window: "5h",
              remainingFraction: 0.9067853,
              resetTime: "2026-06-20T00:58:16Z",
            },
          ],
        },
        {
          displayName: "Claude and GPT models",
          buckets: [
            {
              bucketId: "3p-weekly",
              displayName: "Weekly Limit",
              window: "weekly",
              remainingFraction: 0,
              resetTime: "2026-06-25T00:09:04Z",
            },
            {
              bucketId: "3p-5h",
              displayName: "Five Hour Limit",
              window: "5h",
              remainingFraction: 1,
              disabled: true,
              resetTime: "2026-06-20T01:09:04Z",
            },
          ],
        },
      ],
      description:
        "Within each group, models share a weekly limit and a 5-hour limit.",
    },
  };
}

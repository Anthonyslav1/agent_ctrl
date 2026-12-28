import { describe, expect, it } from "vitest";
import { parseAntigravityDiagnostic } from "../adapters/AntigravityAgentAdapter.js";

describe("Antigravity adapter diagnostics", () => {
  it("normalizes explicit CLI authentication failures without exposing the log", () => {
    const result = parseAntigravityDiagnostic("Failed to get OAuth token: You are not logged into Antigravity.");
    expect(result).toEqual({ unauthenticated: true, message: "Antigravity CLI is not authenticated." });
  });

  it("does not call a signed-in tool unauthenticated because of its start-up log lines", () => {
    // Lines from a real start: the tool reports no token for a few milliseconds, then signs in.
    const log = [
      "E1128 13:05:13.423269 13092 log.go:398] Failed to poll ListExperiments: error getting token source: You are not logged into Antigravity.",
      "W1128 13:05:13.424395 13092 log_context.go:117] Cache(availableModels): Singleflight refresh failed: error getting token source: You are not logged into Antigravity.",
      "I1128 13:05:13.431330 13092 server.go:2240] Auth succeeded, refreshing features and managers",
    ].join("\n");
    expect(parseAntigravityDiagnostic(log).unauthenticated).toBe(false);
  });

  it("still reports a missing sign-in when no success follows", () => {
    const log = [
      "I1128 13:10:47.559778 8764 server.go:492] Language server listening on random port at 53511 for HTTP",
      "E1128 13:10:48.540163 8764 log.go:398] Failed to poll ListExperiments: error getting token source: You are not logged into Antigravity.",
    ].join("\n");
    expect(parseAntigravityDiagnostic(log).unauthenticated).toBe(true);
  });

  it("recognizes a tool that is too old to run", () => {
    const result = parseAntigravityDiagnostic('This version of Antigravity CLI is no longer supported. Please run "agy update", /logout, then log in again to continue using the product.');
    expect(result.unauthenticated).toBe(false);
    expect(result.message).toContain("agy update");
  });

  it("recognizes Windows project-link privilege failures", () => {
    const result = parseAntigravityDiagnostic("symlink C:/source C:/target: A required privilege is not held by the client.");
    expect(result.unauthenticated).toBe(false);
    expect(result.message).toContain("symlink privileges");
  });
});

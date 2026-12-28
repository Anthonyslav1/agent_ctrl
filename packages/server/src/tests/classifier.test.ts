import { describe, expect, it } from "vitest";
import { classifyApprovalAction, promptLooksMutating, requiresWorkspaceLock } from "../approvals/classifier.js";

describe("approval classifier", () => {
  it("classifies mutating and network shell commands", () => {
    const risks = classifyApprovalAction({
      kind: "command",
      command: "npm install express",
      cwd: "/repo",
      mutating: true,
    });

    expect(risks).toContain("shell-command");
    expect(risks).toContain("workspace-write");
    expect(risks).toContain("network");
    expect(requiresWorkspaceLock(risks)).toBe(true);
  });

  it("classifies destructive commands", () => {
    const risks = classifyApprovalAction({
      kind: "command",
      command: "rm -rf dist",
      cwd: "/repo",
      mutating: true,
    });

    expect(risks).toContain("destructive");
  });

  it("detects implementation prompts as mutating", () => {
    expect(promptLooksMutating("Please implement the new dashboard")).toBe(true);
    expect(promptLooksMutating("Please inspect the current dashboard")).toBe(false);
  });

  it("reads everyday requests to rework a file as editing requests", () => {
    for (const request of [
      "Sort the notes in notes.txt alphabetically",
      "Rename the helper to formatDate",
      "Rewrite the introduction of the README",
      "Replace tabs with spaces in src",
      "Clean up the unused imports",
      "Move the constants into their own file",
    ]) {
      expect(promptLooksMutating(request), request).toBe(true);
    }
    expect(promptLooksMutating("Explain how the notes are stored")).toBe(false);
    expect(promptLooksMutating("Review the README without changing or rewriting anything")).toBe(false);
  });

  it("does not treat explicit read-only instructions as mutation requests", () => {
    expect(promptLooksMutating("Review this fixture in read-only mode and do not use tools or modify files.")).toBe(false);
    expect(promptLooksMutating("Review the code without changing files.")).toBe(false);
  });

  it("keeps a positive mutation request when a later sentence narrows the review", () => {
    expect(promptLooksMutating("Implement the dashboard, then do not modify the generated assets.")).toBe(true);
  });
});

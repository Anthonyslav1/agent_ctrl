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
});

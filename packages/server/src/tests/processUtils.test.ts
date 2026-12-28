import { describe, expect, it } from "vitest";
import { selectWindowsBinaryCandidate } from "../adapters/processUtils.js";

describe("Windows binary selection", () => {
  it("prefers a native executable over extensionless and command shims", () => {
    expect(
      selectWindowsBinaryCandidate([
        "C:\\Users\\USER\\AppData\\Roaming\\npm\\claude",
        "C:\\Users\\USER\\AppData\\Roaming\\npm\\claude.cmd",
        "C:\\Users\\USER\\.local\\bin\\claude.exe",
      ]),
    ).toBe("C:\\Users\\USER\\.local\\bin\\claude.exe");
  });

  it("preserves lookup order among candidates of the same kind", () => {
    expect(selectWindowsBinaryCandidate(["C:\\first\\tool.exe", "C:\\second\\tool.exe"]))
      .toBe("C:\\first\\tool.exe");
  });

  it("falls back to a command shim when no native executable exists", () => {
    expect(selectWindowsBinaryCandidate(["C:\\tools\\agent", "C:\\tools\\agent.cmd"]))
      .toBe("C:\\tools\\agent.cmd");
  });
});

import { describe, expect, it } from "vitest";
import type { AgentSession, EntityStatus, SessionEventLevel } from "@acs/shared";
import { CliAgentAdapter } from "../adapters/CliAgentAdapter.js";

describe("CliAgentAdapter", () => {
  it("streams a dry-run turn without invoking the CLI", async () => {
    const adapter = new CliAgentAdapter({
      id: "claude",
      label: "Claude Code",
      command: "definitely-not-a-real-agent",
      versionArgs: ["--version"],
      liveArgs: (prompt) => ["-p", prompt],
    });
    const statuses: EntityStatus[] = [];
    const events: Array<{ level: SessionEventLevel; message: string }> = [];
    const session: AgentSession = {
      id: "session-1",
      adapterId: "claude",
      title: "Dry run",
      status: "queued",
      transcript: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await adapter.startSession({
      session,
      prompt: "Analyze the repo",
      cwd: process.cwd(),
      liveAgentsEnabled: false,
      callbacks: {
        onStatus: (status) => statuses.push(status),
        onEvent: (level, message) => events.push({ level, message }),
      },
    });

    expect(statuses).toEqual(["running", "completed"]);
    expect(events.some((event) => event.level === "success")).toBe(true);
  });
});

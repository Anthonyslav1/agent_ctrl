import type { AgentKind } from "@acs/shared";
import type { AgentAdapter } from "./AgentAdapter.js";
import { CliAgentAdapter } from "./CliAgentAdapter.js";

export function createAdapters(): Record<AgentKind, AgentAdapter> {
  return {
    codex: new CliAgentAdapter({
      id: "codex",
      label: "Codex",
      command: "codex",
      versionArgs: ["--version"],
      liveArgs: (prompt) => ["exec", "--json", "--sandbox", "workspace-write", prompt],
      capabilities: {
        resumeSession: true,
      },
    }),
    claude: new CliAgentAdapter({
      id: "claude",
      label: "Claude Code",
      command: "claude",
      versionArgs: ["--version"],
      liveArgs: (prompt) => ["-p", prompt],
      capabilities: {
        resumeSession: true,
      },
    }),
    antigravity: new CliAgentAdapter({
      id: "antigravity",
      label: "Antigravity",
      command: "agy",
      versionArgs: ["--version"],
      liveUnsupportedReason:
        "Antigravity CLI is currently exposed as an interactive TUI. The adapter records the approved handoff and leaves the session ready for semantic CLI/desktop integration.",
      capabilities: {
        resumeSession: true,
        desktopObservation: true,
      },
    }),
  };
}

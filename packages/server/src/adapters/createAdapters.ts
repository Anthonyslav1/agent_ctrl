import type { AgentAuthStatus, AgentKind, AgentSession, MessageMode } from "@acs/shared";
import type { AgentAdapter } from "./AgentAdapter.js";
import { AntigravityAgentAdapter } from "./AntigravityAgentAdapter.js";
import { CliAgentAdapter } from "./CliAgentAdapter.js";
import { CodexAppServerAdapter } from "./CodexAppServerAdapter.js";
import { OllamaAgentAdapter } from "./OllamaAgentAdapter.js";
import { runCommand, type CommandResult } from "./processUtils.js";

/**
 * Keeps a managed Claude Code turn apart from the user's own Claude Code setup.
 *
 * `--bare` is the strictest mode, but in it Claude Code accepts only an API key and never reads a
 * plan sign-in, so a signed-in user without a key got "Not logged in" on every turn. Without a key
 * the turn instead skips every settings source, every configured MCP server and every skill.
 */
export function claudeIsolationArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  return env.ANTHROPIC_API_KEY ? ["--bare"] : ["--setting-sources=", "--strict-mcp-config", "--disable-slash-commands"];
}

export function buildClaudeLiveArgs(prompt: string, session: AgentSession, mode: MessageMode): string[] {
  return [
    "-p",
    // Managed turns should use only the control plane's injected task context.
    ...claudeIsolationArgs(),
    "--verbose",
    "--output-format",
    "stream-json",
    "--permission-mode",
    mode === "read_only" ? "plan" : "acceptEdits",
    ...(mode === "read_only" ? ["--tools=Read,Glob,Grep"] : []),
    ...(session.externalSessionId ? ["--resume", session.externalSessionId] : []),
    prompt,
  ];
}

/**
 * Reads the answer of `claude auth status`. Only an answer that says so counts as a missing sign-in.
 * A check that was cut off before it answered has no exit code: on a busy machine the command can take
 * longer than its time limit, and reporting that as "not signed in" switched a signed-in agent off.
 */
export function readClaudeAuthStatus(result: CommandResult): AgentAuthStatus {
  try {
    const parsed = JSON.parse(result.stdout) as { loggedIn?: boolean };
    if (typeof parsed.loggedIn === "boolean") return parsed.loggedIn ? "authenticated" : "unauthenticated";
  } catch {
    // No readable answer. The exit code decides below.
  }
  if (result.code === null) return "unknown";
  return result.code === 0 ? "unknown" : "unauthenticated";
}

export function createAdapters(): Record<AgentKind, AgentAdapter> {
  return {
    codex: new CodexAppServerAdapter(),
    claude: new CliAgentAdapter({
      id: "claude",
      label: "Claude Code",
      command: "claude",
      versionArgs: ["--version"],
      liveArgs: buildClaudeLiveArgs,
      parseOutput: parseClaudeOutput,
      logStdout: false,
      executionMode: "managed",
      authProbe: async (binaryPath) => readClaudeAuthStatus(await runCommand(binaryPath, ["auth", "status"], { timeoutMs: 6000 })),
      capabilities: {
        resumeSession: true,
      },
    }),
    antigravity: new AntigravityAgentAdapter(),
    ollama: new OllamaAgentAdapter(),
  };
}

export function parseClaudeOutput(stdout: string): { message?: string; externalSessionId?: string } {
  const messages: string[] = [];
  let resultMessage: string | undefined;
  let externalSessionId: string | undefined;
  for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
    try {
      const parsed = JSON.parse(line) as {
        type?: unknown;
        result?: unknown;
        session_id?: unknown;
        message?: { content?: Array<{ type?: unknown; text?: unknown }> };
      };
      if (!externalSessionId && typeof parsed.session_id === "string") externalSessionId = parsed.session_id;
      if (parsed.type === "assistant") {
        for (const content of parsed.message?.content ?? []) {
          if (content.type === "text" && typeof content.text === "string" && content.text.trim()) {
            messages.push(content.text.trim());
          }
        }
      }
      if (parsed.type === "result" && typeof parsed.result === "string" && parsed.result.trim()) {
        resultMessage = parsed.result.trim();
      }
    } catch {
      // Ignore non-JSON diagnostics; stderr is captured separately.
    }
  }
  return {
    message: [...new Set(messages)].join("\n\n") || resultMessage,
    externalSessionId,
  };
}

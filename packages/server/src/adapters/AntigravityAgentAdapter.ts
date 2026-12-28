import { spawn, type ChildProcess } from "node:child_process";
import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AdapterStatus,
  AgentCapabilities,
  AgentAuthStatus,
  AgentLimitStatus,
  AgentProfile,
  AgentSession,
  MessageMode,
} from "@acs/shared";
import { resolveLimitStatus } from "../limits/limitStatus.js";
import { now } from "../utils.js";
import { findBinary, runCommand } from "./processUtils.js";
import type { AdapterRunCallbacks, AgentAdapter } from "./AgentAdapter.js";

const CAPABILITIES: AgentCapabilities = {
  startSession: true,
  resumeSession: true,
  streamEvents: true,
  interrupt: true,
  semanticControl: true,
  desktopObservation: true,
  approvalGatedMutation: false,
};

export class AntigravityAgentAdapter implements AgentAdapter {
  readonly id = "antigravity" as const;
  readonly label = "Antigravity";
  private readonly activeProcesses = new Map<string, ChildProcess>();
  private runtimeAuthStatus: AgentAuthStatus = "unknown";

  async detect(): Promise<AdapterStatus> {
    const binaryPath = await findBinary("agy");
    const checkedAt = now();
    const limits = await this.checkLimits();
    if (!binaryPath) {
      return {
        id: this.id,
        label: this.label,
        health: "missing",
        installed: false,
        capabilities: CAPABILITIES,
        executionMode: "managed_read_only",
        authStatus: "unknown",
        limits,
        details: "agy was not found on PATH.",
        lastCheckedAt: checkedAt,
      };
    }
    const version = await runCommand(binaryPath, ["--version"], { timeoutMs: 6000 });
    return {
      id: this.id,
      label: this.label,
      health:
        this.runtimeAuthStatus === "unauthenticated"
          ? "disabled"
          : version.code === 0 && this.runtimeAuthStatus === "authenticated"
            ? "ready"
            : "degraded",
      installed: true,
      binaryPath,
      version: (version.stdout || version.stderr).trim().split(/\r?\n/)[0],
      capabilities: CAPABILITIES,
      executionMode: "managed_read_only",
      authStatus: this.runtimeAuthStatus,
      limits,
      details:
        this.runtimeAuthStatus === "unauthenticated"
          ? "agy is installed but its CLI session is not authenticated. Sign in through the Antigravity CLI before managed turns."
          : this.runtimeAuthStatus === "authenticated"
            ? "Managed read-only turns use agy --print --sandbox. Antigravity does not edit files here."
            : "agy is installed; managed CLI authentication has not been verified. The first live read-only turn will verify it.",
      lastCheckedAt: checkedAt,
    };
  }

  async checkLimits(): Promise<AgentLimitStatus> {
    return resolveLimitStatus({ adapterId: this.id, label: this.label });
  }

  async startSession(input: {
    session: AgentSession;
    prompt: string;
    cwd: string;
    profile?: AgentProfile;
    mode?: MessageMode;
    liveAgentsEnabled: boolean;
    callbacks: AdapterRunCallbacks;
  }): Promise<void> {
    input.callbacks.onStatus("running");
    if (input.mode === "may_modify") {
      input.callbacks.onEvent("warning", "Antigravity can review this task, but it cannot edit files here. Continue with Codex or Claude Code.");
      input.callbacks.onStatus("interrupted");
      return;
    }
    if (!input.liveAgentsEnabled) {
      input.callbacks.onEvent("info", "Dry-run mode is active. agy --print was not invoked.");
      input.callbacks.onMessage("assistant", `Antigravity received the read-only turn: ${input.prompt.slice(0, 220)}`);
      input.callbacks.onStatus("completed");
      return;
    }

    const command = (await findBinary("agy")) ?? "agy";
    const logPath = join(tmpdir(), `agent-ctrl-agy-${input.session.id}-${Date.now()}.log`);
    const args = ["--print", "--sandbox", "--print-timeout", "60s", "--log-file", logPath];
    if (input.session.externalSessionId) args.push("--conversation", input.session.externalSessionId);
    args.push(input.prompt);
    await new Promise<void>((resolve) => {
      const child = spawn(command, args, {
        cwd: input.cwd,
        env: process.env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: false,
      });
      this.activeProcesses.set(input.session.id, child);
      let output = "";
      let settled = false;
      let terminalError: Error | undefined;
      let diagnosticPoll: NodeJS.Timeout | undefined;
      const finish = async (code: number | null, error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (diagnosticPoll) clearInterval(diagnosticPoll);
        this.activeProcesses.delete(input.session.id);
        const diagnostic = await readAntigravityDiagnostic(logPath);
        await unlink(logPath).catch(() => undefined);

        if (diagnostic.unauthenticated) {
          this.runtimeAuthStatus = "unauthenticated";
          input.callbacks.onEvent("error", "Antigravity CLI is not authenticated. Sign in to agy before using managed turns.");
          input.callbacks.onStatus("failed");
          resolve();
          return;
        }
        if (error) {
          input.callbacks.onEvent("error", error.message);
          input.callbacks.onStatus("failed");
          resolve();
          return;
        }

        if (/no longer supported|please run "?agy update/i.test(output)) {
          input.callbacks.onEvent("error", "This version of the Antigravity command-line tool is no longer supported. Run agy update in a terminal, then sign in again.");
          input.callbacks.onStatus("failed");
          resolve();
          return;
        }
        const conversationId = output.match(/--conversation\s+([0-9a-f-]{20,})/i)?.[1];
        if (conversationId) input.callbacks.onExternalSessionId(conversationId);
        if (output.trim()) input.callbacks.onMessage("assistant", output.trim());
        const completed = code === 0 && output.trim().length > 0;
        if (completed) this.runtimeAuthStatus = "authenticated";
        input.callbacks.onEvent(
          completed ? "success" : "error",
          completed
            ? "Antigravity completed the managed read-only turn."
            : diagnostic.message ??
                (code === 0
                  ? "Antigravity returned no answer. Its command-line tool may be out of date or need a fresh sign-in: run agy --print \"hello\" in a terminal to see what it says."
                  : `Antigravity exited with code ${code ?? "unknown"} without a response.`),
        );
        input.callbacks.onStatus(completed ? "completed" : "failed");
        resolve();
      };
      const timeout = setTimeout(() => {
        terminalError = new Error("Antigravity managed turn timed out after 75 seconds.");
        child.kill("SIGTERM");
        setTimeout(() => void finish(null, terminalError), 1500);
      }, 75_000);
      diagnosticPoll = setInterval(() => {
        void readAntigravityDiagnostic(logPath).then((diagnostic) => {
          if (settled || !diagnostic.unauthenticated) return;
          child.kill("SIGTERM");
          setTimeout(() => void finish(1), 500);
        });
      }, 2000);
      child.stdout?.on("data", (chunk) => {
        const text = chunk.toString();
        output += text;
        for (const line of text.split(/\r?\n/).filter(Boolean)) input.callbacks.onEvent("stdout", line);
      });
      child.stderr?.on("data", (chunk) => {
        for (const line of chunk.toString().split(/\r?\n/).filter(Boolean)) input.callbacks.onEvent("stderr", line);
      });
      child.on("error", (error) => {
        void finish(null, error);
      });
      child.on("exit", (code) => {
        void finish(code, terminalError);
      });
    });
  }

  async sendMessage(input: {
    session: AgentSession;
    text: string;
    cwd: string;
    profile?: AgentProfile;
    mode?: MessageMode;
    liveAgentsEnabled: boolean;
    callbacks: AdapterRunCallbacks;
  }): Promise<void> {
    await this.startSession({ ...input, prompt: input.text });
  }

  async interrupt(sessionId: string): Promise<boolean> {
    const child = this.activeProcesses.get(sessionId);
    if (!child) return false;
    child.kill("SIGTERM");
    this.activeProcesses.delete(sessionId);
    return true;
  }

  async dispose(): Promise<void> {
    for (const child of this.activeProcesses.values()) child.kill("SIGTERM");
    this.activeProcesses.clear();
  }
}

function lastIndexOfPattern(text: string, pattern: RegExp): number {
  let last = -1;
  for (const match of text.matchAll(pattern)) last = match.index ?? last;
  return last;
}

export function parseAntigravityDiagnostic(log: string): { unauthenticated: boolean; message?: string } {
  // The tool logs "not logged in" while it starts, then "Auth succeeded" a few milliseconds later when it is
  // signed in. Only a "not logged in" line with no later success means the sign-in is missing.
  const notSignedIn = lastIndexOfPattern(log, /you are not logged into antigravity|failed to get oauth token|not authenticated, trying silent auth/gi);
  const signedIn = lastIndexOfPattern(log, /auth succeeded/gi);
  if (notSignedIn >= 0 && notSignedIn > signedIn) {
    return {
      unauthenticated: true,
      message: "Antigravity CLI is not authenticated.",
    };
  }
  if (/no longer supported|please run "?agy update/i.test(log)) {
    return {
      unauthenticated: false,
      message: "This version of the Antigravity command-line tool is no longer supported. Run agy update in a terminal, then sign in again.",
    };
  }
  if (/required privilege is not held|symlink .* privilege/i.test(log)) {
    return {
      unauthenticated: false,
      message: "Antigravity could not prepare its project link because Windows symlink privileges are unavailable.",
    };
  }
  return { unauthenticated: false };
}

async function readAntigravityDiagnostic(logPath: string): Promise<{ unauthenticated: boolean; message?: string }> {
  try {
    return parseAntigravityDiagnostic(await readFile(logPath, "utf8"));
  } catch {
    return { unauthenticated: false };
  }
}

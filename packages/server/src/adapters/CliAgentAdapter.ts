import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  AdapterStatus,
  AgentCapabilities,
  AgentKind,
  AgentLimitStatus,
  AgentProfile,
  AgentSession,
  EntityStatus,
  AgentAuthStatus,
  AgentExecutionMode,
  MessageMode,
} from "@acs/shared";
import { delay, now } from "../utils.js";
import { resolveLimitStatus } from "../limits/limitStatus.js";
import { findBinary, runCommand, stopProcessTree } from "./processUtils.js";
import type { AdapterRunCallbacks, AgentAdapter } from "./AgentAdapter.js";

interface CliAdapterOptions {
  id: AgentKind;
  label: string;
  command: string;
  versionArgs: string[];
  resolveCommand?: () => Promise<string | undefined>;
  liveArgs?: (prompt: string, session: AgentSession, mode: MessageMode) => string[];
  parseOutput?: (stdout: string) => { message?: string; externalSessionId?: string };
  logStdout?: boolean;
  liveUnsupportedReason?: string;
  capabilities?: Partial<AgentCapabilities>;
  executionMode?: AgentExecutionMode;
  authProbe?: (binaryPath: string) => Promise<AgentAuthStatus>;
}

const DEFAULT_CAPABILITIES: AgentCapabilities = {
  startSession: true,
  resumeSession: false,
  streamEvents: true,
  interrupt: true,
  semanticControl: true,
  desktopObservation: false,
  approvalGatedMutation: true,
};

export class CliAgentAdapter implements AgentAdapter {
  readonly id: AgentKind;
  readonly label: string;
  private readonly command: string;
  private readonly versionArgs: string[];
  private readonly resolveCommand?: () => Promise<string | undefined>;
  private readonly liveArgs?: (prompt: string, session: AgentSession, mode: MessageMode) => string[];
  private readonly parseOutput?: (stdout: string) => { message?: string; externalSessionId?: string };
  private readonly logStdout: boolean;
  private readonly liveUnsupportedReason?: string;
  private readonly capabilities: AgentCapabilities;
  private readonly executionMode: AgentExecutionMode;
  private readonly authProbe?: (binaryPath: string) => Promise<AgentAuthStatus>;
  private readonly activeProcesses = new Map<string, ChildProcessWithoutNullStreams>();
  /** Sessions whose process was stopped on request. Their exit is a stop, not a failure. */
  private readonly stoppedSessions = new Set<string>();

  constructor(options: CliAdapterOptions) {
    this.id = options.id;
    this.label = options.label;
    this.command = options.command;
    this.versionArgs = options.versionArgs;
    this.resolveCommand = options.resolveCommand;
    this.liveArgs = options.liveArgs;
    this.parseOutput = options.parseOutput;
    this.logStdout = options.logStdout ?? true;
    this.liveUnsupportedReason = options.liveUnsupportedReason;
    this.capabilities = {
      ...DEFAULT_CAPABILITIES,
      ...options.capabilities,
    };
    this.executionMode = options.executionMode ?? "managed";
    this.authProbe = options.authProbe;
  }

  async detect(): Promise<AdapterStatus> {
    const binaryPath = await this.resolveCommandPath();
    const checkedAt = now();
    const limits = await this.checkLimits();

    if (!binaryPath) {
      return {
        id: this.id,
        label: this.label,
        health: "missing",
        installed: false,
        capabilities: this.capabilities,
        limits,
        details: `${this.command} was not found on PATH.`,
        lastCheckedAt: checkedAt,
      };
    }

    const version = await runCommand(binaryPath, this.versionArgs, { timeoutMs: 6000 });
    const authStatus = this.authProbe ? await this.authProbe(binaryPath) : "unknown";
    const versionText = (version.stdout || version.stderr).trim().split(/\r?\n/)[0];

    return {
      id: this.id,
      label: this.label,
      health: authStatus === "unauthenticated" ? "disabled" : version.code === 0 ? "ready" : "degraded",
      installed: true,
      binaryPath,
      version: version.code === 0 ? versionText : undefined,
      capabilities: this.capabilities,
      executionMode: authStatus === "unauthenticated" ? "disabled" : this.executionMode,
      authStatus,
      limits,
      details:
        authStatus === "unauthenticated"
          ? `${this.label} is installed but not authenticated.`
          : version.code === 0
            ? undefined
            : version.stderr || "Binary found, but version probe failed.",
      lastCheckedAt: checkedAt,
    };
  }

  async checkLimits(): Promise<AgentLimitStatus> {
    return resolveLimitStatus({
      adapterId: this.id,
      label: this.label,
    });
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
    await this.runTurn(input.session, input.prompt, input.cwd, input.mode ?? "may_modify", input.liveAgentsEnabled, input.callbacks);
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
    await this.runTurn(input.session, input.text, input.cwd, input.mode ?? "may_modify", input.liveAgentsEnabled, input.callbacks);
  }

  async interrupt(sessionId: string): Promise<boolean> {
    const child = this.activeProcesses.get(sessionId);
    if (!child) {
      return false;
    }

    this.stoppedSessions.add(sessionId);
    this.activeProcesses.delete(sessionId);
    await stopProcessTree(child);
    return true;
  }

  async dispose(): Promise<void> {
    const running = [...this.activeProcesses.entries()];
    this.activeProcesses.clear();
    for (const [sessionId] of running) this.stoppedSessions.add(sessionId);
    await Promise.all(running.map(([, child]) => stopProcessTree(child)));
  }

  private async runTurn(
    session: AgentSession,
    prompt: string,
    cwd: string,
    mode: MessageMode,
    liveAgentsEnabled: boolean,
    callbacks: AdapterRunCallbacks,
  ): Promise<void> {
    callbacks.onStatus("running");

    if (!liveAgentsEnabled || !this.liveArgs || this.liveUnsupportedReason) {
      await this.runDryTurn(prompt, liveAgentsEnabled, callbacks);
      callbacks.onStatus("completed");
      return;
    }

    await this.runLiveTurn(session, prompt, cwd, mode, callbacks);
  }

  private async resolveCommandPath(): Promise<string | undefined> {
    return (await this.resolveCommand?.()) ?? (await findBinary(this.command));
  }

  private async runDryTurn(
    prompt: string,
    liveAgentsEnabled: boolean,
    callbacks: AdapterRunCallbacks,
  ): Promise<void> {
    callbacks.onEvent(
      "info",
      liveAgentsEnabled && this.liveUnsupportedReason
        ? this.liveUnsupportedReason
        : "Dry-run mode is active. Set AGENT_CONTROL_LIVE_AGENTS=1 to invoke supported local agent CLIs after approval.",
    );
    await delay(250);
    callbacks.onEvent("stdout", `${this.label} received the delegated turn: ${prompt.slice(0, 220)}`);
    await delay(250);
    callbacks.onEvent(
      "success",
      `${this.label} completed the simulated turn. The control plane, approvals, lock, and event stream are active.`,
    );
  }

  private async runLiveTurn(
    session: AgentSession,
    prompt: string,
    cwd: string,
    mode: MessageMode,
    callbacks: AdapterRunCallbacks,
  ): Promise<void> {
    const command = (await this.resolveCommandPath()) ?? this.command;

    return new Promise((resolve) => {
      const args = this.liveArgs?.(prompt, session, mode) ?? [];
      callbacks.onEvent("info", `Starting ${command} ${args.slice(0, -1).join(" ")}`.trim());

      const child = spawn(command, args, {
        cwd,
        shell: false,
        windowsHide: true,
      });

      this.stoppedSessions.delete(session.id);
      this.activeProcesses.set(session.id, child);
      child.stdin.end();
      let stdout = "";
      child.stdout.on("data", (chunk) => {
        const text = chunk.toString();
        stdout += text;
        for (const line of text.split(/\r?\n/)) {
          if (this.logStdout && line.trim().length > 0) {
            callbacks.onEvent("stdout", line);
          }
        }
      });
      child.stderr.on("data", (chunk) => {
        for (const line of chunk.toString().split(/\r?\n/)) {
          if (line.trim().length > 0) {
            callbacks.onEvent("stderr", line);
          }
        }
      });
      child.on("error", (error) => {
        if (this.activeProcesses.get(session.id) === child) this.activeProcesses.delete(session.id);
        this.stoppedSessions.delete(session.id);
        callbacks.onEvent("error", error.message);
        callbacks.onStatus("failed");
        resolve();
      });
      child.on("exit", (code) => {
        if (this.activeProcesses.get(session.id) === child) this.activeProcesses.delete(session.id);
        if (this.stoppedSessions.delete(session.id)) {
          // The process ended because it was stopped on request. What it had written so far is not an error.
          callbacks.onEvent("warning", `${this.label} was stopped before it finished.`);
          callbacks.onStatus("interrupted");
          resolve();
          return;
        }
        const status: EntityStatus = code === 0 ? "completed" : "failed";
        if (code === 0 && stdout.trim()) {
          const parsed = this.parseOutput?.(stdout) ?? { message: stdout.trim() };
          if (parsed.externalSessionId) callbacks.onExternalSessionId(parsed.externalSessionId);
          if (parsed.message) callbacks.onMessage("assistant", parsed.message);
        }
        if (code !== 0 && stdout.trim()) {
          // The agent's own explanation of a failed start, such as a missing sign-in, is the useful line.
          const reason = this.parseOutput?.(stdout)?.message;
          if (reason) callbacks.onEvent("error", `${this.label} said: ${reason.slice(0, 500)}`);
        }
        callbacks.onEvent(code === 0 ? "success" : "error", `${this.label} exited with code ${code ?? "unknown"}`);
        callbacks.onStatus(status);
        resolve();
      });
    });
  }
}

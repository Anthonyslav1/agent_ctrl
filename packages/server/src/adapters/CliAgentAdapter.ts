import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { AdapterStatus, AgentCapabilities, AgentKind, AgentSession, EntityStatus } from "@acs/shared";
import { delay, now } from "../utils.js";
import { findBinary, runCommand } from "./processUtils.js";
import type { AdapterRunCallbacks, AgentAdapter } from "./AgentAdapter.js";

interface CliAdapterOptions {
  id: AgentKind;
  label: string;
  command: string;
  versionArgs: string[];
  liveArgs?: (prompt: string) => string[];
  liveUnsupportedReason?: string;
  capabilities?: Partial<AgentCapabilities>;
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
  private readonly liveArgs?: (prompt: string) => string[];
  private readonly liveUnsupportedReason?: string;
  private readonly capabilities: AgentCapabilities;
  private readonly activeProcesses = new Map<string, ChildProcessWithoutNullStreams>();

  constructor(options: CliAdapterOptions) {
    this.id = options.id;
    this.label = options.label;
    this.command = options.command;
    this.versionArgs = options.versionArgs;
    this.liveArgs = options.liveArgs;
    this.liveUnsupportedReason = options.liveUnsupportedReason;
    this.capabilities = {
      ...DEFAULT_CAPABILITIES,
      ...options.capabilities,
    };
  }

  async detect(): Promise<AdapterStatus> {
    const binaryPath = await findBinary(this.command);
    const checkedAt = now();

    if (!binaryPath) {
      return {
        id: this.id,
        label: this.label,
        health: "missing",
        installed: false,
        capabilities: this.capabilities,
        details: `${this.command} was not found on PATH.`,
        lastCheckedAt: checkedAt,
      };
    }

    const version = await runCommand(this.command, this.versionArgs, { timeoutMs: 6000 });
    const versionText = (version.stdout || version.stderr).trim().split(/\r?\n/)[0];

    return {
      id: this.id,
      label: this.label,
      health: version.code === 0 ? "ready" : "degraded",
      installed: true,
      binaryPath,
      version: version.code === 0 ? versionText : undefined,
      capabilities: this.capabilities,
      details: version.code === 0 ? undefined : version.stderr || "Binary found, but version probe failed.",
      lastCheckedAt: checkedAt,
    };
  }

  async startSession(input: {
    session: AgentSession;
    prompt: string;
    cwd: string;
    liveAgentsEnabled: boolean;
    callbacks: AdapterRunCallbacks;
  }): Promise<void> {
    await this.runTurn(input.session, input.prompt, input.cwd, input.liveAgentsEnabled, input.callbacks);
  }

  async sendMessage(input: {
    session: AgentSession;
    text: string;
    cwd: string;
    liveAgentsEnabled: boolean;
    callbacks: AdapterRunCallbacks;
  }): Promise<void> {
    await this.runTurn(input.session, input.text, input.cwd, input.liveAgentsEnabled, input.callbacks);
  }

  async interrupt(sessionId: string): Promise<boolean> {
    const child = this.activeProcesses.get(sessionId);
    if (!child) {
      return false;
    }

    child.kill("SIGTERM");
    this.activeProcesses.delete(sessionId);
    return true;
  }

  private async runTurn(
    session: AgentSession,
    prompt: string,
    cwd: string,
    liveAgentsEnabled: boolean,
    callbacks: AdapterRunCallbacks,
  ): Promise<void> {
    callbacks.onStatus("running");

    if (!liveAgentsEnabled || !this.liveArgs || this.liveUnsupportedReason) {
      await this.runDryTurn(prompt, liveAgentsEnabled, callbacks);
      callbacks.onStatus("completed");
      return;
    }

    await this.runLiveTurn(session, prompt, cwd, callbacks);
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

  private runLiveTurn(
    session: AgentSession,
    prompt: string,
    cwd: string,
    callbacks: AdapterRunCallbacks,
  ): Promise<void> {
    return new Promise((resolve) => {
      const args = this.liveArgs?.(prompt) ?? [];
      callbacks.onEvent("info", `Starting ${this.command} ${args.slice(0, -1).join(" ")}`.trim());

      const child = spawn(this.command, args, {
        cwd,
        shell: false,
        windowsHide: true,
      });

      this.activeProcesses.set(session.id, child);
      child.stdout.on("data", (chunk) => {
        for (const line of chunk.toString().split(/\r?\n/)) {
          if (line.trim().length > 0) {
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
        this.activeProcesses.delete(session.id);
        callbacks.onEvent("error", error.message);
        callbacks.onStatus("failed");
        resolve();
      });
      child.on("exit", (code) => {
        this.activeProcesses.delete(session.id);
        const status: EntityStatus = code === 0 ? "completed" : "failed";
        callbacks.onEvent(code === 0 ? "success" : "error", `${this.label} exited with code ${code ?? "unknown"}`);
        callbacks.onStatus(status);
        resolve();
      });
    });
  }
}

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { HANDOVER_RESERVE } from "@acs/shared";
import type {
  AdapterStatus,
  AgentCapabilities,
  AgentLimitStatus,
  AgentProfile,
  AgentSession,
  MessageMode,
} from "@acs/shared";
import { normalizeCodexRateLimits, resolveCodexBinaryPath } from "../limits/codexRateLimits.js";
import { resolveLimitStatus } from "../limits/limitStatus.js";
import { now } from "../utils.js";
import { runCommand } from "./processUtils.js";
import type { AdapterRunCallbacks, AgentAdapter } from "./AgentAdapter.js";

type JsonObject = Record<string, unknown>;

const CAPABILITIES: AgentCapabilities = {
  startSession: true,
  resumeSession: true,
  streamEvents: true,
  interrupt: true,
  semanticControl: true,
  desktopObservation: false,
  approvalGatedMutation: true,
};

/** A separate child environment keeps an extra login out of the default Codex home. */
export function codexEnvironment(home?: string): NodeJS.ProcessEnv {
  if (!home) return process.env;
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: home };
  for (const key of Object.keys(env)) {
    if (/^(OPENAI_API_KEY|OPENAI_BASE_URL|CODEX_API_KEY|CODEX_ACCESS_TOKEN|CHATGPT_ACCESS_TOKEN|CODEX_HOME)$/i.test(key) && key !== "CODEX_HOME") delete env[key];
  }
  return env;
}

export interface CodexReading {
  identity?: string;
  signal?: ReturnType<typeof normalizeCodexRateLimits>;
}

export class CodexAppServerAdapter implements AgentAdapter {
  constructor(private readonly home?: string, private readonly extra?: {
    binary: string;
    stateDir: string;
    verify(): string;
  }) {}

  private async accountIdentity(): Promise<string | undefined> {
    const result = asObject(await this.request("account/read", { refreshToken: false }));
    const account = asObject(result.account);
    if (account.type !== "chatgpt" || typeof account.email !== "string" || !account.email.trim()) return;
    // Compare logins in memory without putting an email address in state, logs or exports.
    return createHash("sha256").update(account.email.trim().toLowerCase()).digest("hex");
  }

  // Only these fixed messages may reach the UI. The CLI can include private
  // paths and identity details in stderr and in errors returned over RPC.
  accountIssue?: string;

  async inspectAccount(): Promise<CodexReading> {
    this.accountIssue = undefined;
    const delay = Number(process.env.AGENT_CONTROL_CODEX_RPC_TIMEOUT_MS) || 7000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stage = "Check the profile, login and holds in Codex Extra.";
    const read = async (): Promise<CodexReading> => {
      const bound = this.extra?.verify();
      stage = "Could not start the native Codex app-server.";
      await this.ensureServer();
      stage = "Check the signed-in account in Codex Extra.";
      const identity = await this.accountIdentity();
      if (bound && bound !== identity) throw new Error("Check your Codex Extra sign-in.");
      if (!identity) return {};
      stage = "Could not read usage. Check your connection and refresh accounts.";
      const signal = normalizeCodexRateLimits(await this.request("account/rateLimits/read", {}));
      stage = "The profile changed. Check the sign-in and restart Agent Control.";
      if (bound && this.extra?.verify() !== identity) throw new Error("Codex Extra sign-in changed.");
      return { identity, signal };
    };
    try {
      return await Promise.race([read(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Account check timed out.")), delay);
      })]);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      this.accountIssue = /os error 5\b|EACCES|EPERM|access is denied/i.test(message)
        ? "Windows denied access to the Codex profile. Run from your signed-in Windows account."
        : message === "Account check timed out." ? "Usage check timed out. Refresh accounts." : stage;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  // Checked again on the same app-server that will start the turn, including after a restart.
  expectedIdentity?: string;
  onReserve?: () => void;
  readonly id = "codex" as const;
  readonly label = "Codex";
  private process?: ChildProcessWithoutNullStreams;
  private initialized?: Promise<void>;
  private nextRequestId = 1;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private readonly callbacksByThread = new Map<string, AdapterRunCallbacks>();
  private readonly turnsByThread = new Map<string, { resolve(): void; sessionId: string }>();
  private readonly threadBySession = new Map<string, { threadId: string; mode: MessageMode }>();
  // Codex can start sub-agents of its own, each on a thread the app did not open. Their turns are tracked
  // here so that stopping a session's turn also stops the work it handed to them.
  private readonly activeTurnByThread = new Map<string, string>();
  private readonly subAgentThreads = new Map<string, Set<string>>();

  async detect(): Promise<AdapterStatus> {
    const binaryPath = this.extra?.binary ?? await resolveCodexBinaryPath();
    const checkedAt = now();
    const limits = await this.checkLimits();
    if (!binaryPath) {
      return {
        id: this.id,
        label: this.label,
        health: "missing",
        installed: false,
        capabilities: CAPABILITIES,
        executionMode: "managed",
        authStatus: "unknown",
        limits,
        details: "Codex was not found.",
        lastCheckedAt: checkedAt,
      };
    }

    const version = await runCommand(binaryPath, ["--version"], { timeoutMs: 6000 });
    return {
      id: this.id,
      label: this.label,
      health: version.code === 0 ? "ready" : "degraded",
      installed: true,
      binaryPath,
      version: (version.stdout || version.stderr).trim().split(/\r?\n/)[0],
      capabilities: CAPABILITIES,
      executionMode: "managed",
      authStatus: "authenticated",
      limits,
      details: version.code === 0 ? "Managed through the local Codex app-server." : version.stderr,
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
    if (!input.liveAgentsEnabled) {
      input.callbacks.onStatus("running");
      input.callbacks.onEvent("info", "Dry-run mode is active. Codex app-server was not invoked.");
      input.callbacks.onMessage("assistant", `Codex received the delegated turn: ${input.prompt.slice(0, 220)}`);
      input.callbacks.onStatus("completed");
      return;
    }
    try {
      await this.runTurn(input.session, input.prompt, input.cwd, input.mode ?? "may_modify", input.callbacks);
    } catch (error) {
      // turn/start can refuse a request before a turn/completed notification exists.
      if (!(error instanceof Error) || !/usageLimitExceeded|rate[_ ]limit[_ ]exceeded|quota (?:exceeded|exhausted)|usage limit (?:reached|exceeded)/i.test(error.message)) throw error;
      input.callbacks.onEvent("error", "Usage limit exceeded");
      input.callbacks.onStatus("failed");
    }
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
    const thread = this.threadBySession.get(sessionId);
    if (!thread) return false;
    const active = this.turnsByThread.get(thread.threadId);
    if (!active) return false;
    try {
      await this.request("turn/interrupt", { threadId: thread.threadId, turnId: active.sessionId });
    } catch {
      this.process?.kill("SIGTERM");
      return true;
    }
    // Stopping the turn does not stop a sub-agent it started: in a live run one kept working for 39 seconds.
    for (const subThreadId of this.subAgentThreadsOf(thread.threadId)) {
      const turnId = this.activeTurnByThread.get(subThreadId);
      if (turnId) await this.request("turn/interrupt", { threadId: subThreadId, turnId }).catch(() => undefined);
    }
    return true;
  }

  private subAgentThreadsOf(threadId: string): string[] {
    const found: string[] = [];
    const queue = [threadId];
    while (queue.length) {
      for (const child of this.subAgentThreads.get(queue.shift()!) ?? []) {
        if (child !== threadId && !found.includes(child)) {
          found.push(child);
          queue.push(child);
        }
      }
    }
    return found;
  }

  async dispose(): Promise<void> {
    const child = this.process;
    this.process = undefined;
    this.initialized = undefined;
    if (!child || child.killed) return;
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private async runTurn(
    session: AgentSession,
    prompt: string,
    cwd: string,
    mode: MessageMode,
    callbacks: AdapterRunCallbacks,
  ): Promise<void> {
    callbacks.onStatus("running");
    await this.ensureServer();

    if ((this.home || this.expectedIdentity) && (!this.expectedIdentity ||
        (this.extra && this.extra.verify() !== this.expectedIdentity) || await this.accountIdentity() !== this.expectedIdentity)) {
      throw new Error("The Codex sign-in changed. Check accounts again before resuming.");
    }

    let threadId = session.externalSessionId;
    const remembered = this.threadBySession.get(session.id);
    if (remembered?.mode === mode) threadId = remembered.threadId;

    const sandbox = mode === "read_only" ? "read-only" : "workspace-write";
    if (threadId) {
      try {
        const resumed = asObject(await this.request("thread/resume", {
          threadId,
          cwd,
          sandbox,
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
        }));
        threadId = readNestedString(resumed, "thread", "id") ?? threadId;
      } catch {
        threadId = undefined;
      }
    }

    if (!threadId) {
      const started = asObject(await this.request("thread/start", {
        cwd,
        sandbox,
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        ephemeral: false,
      }));
      threadId = readNestedString(started, "thread", "id");
    }
    if (!threadId) throw new Error("Codex app-server did not return a thread id.");

    this.threadBySession.set(session.id, { threadId, mode });
    this.callbacksByThread.set(threadId, callbacks);
    callbacks.onExternalSessionId(threadId);
    callbacks.onEvent("info", `Codex thread ${threadId} started in ${sandbox} mode.`);

    const turn = asObject(await this.request("turn/start", {
      threadId,
      input: [{ type: "text", text: prompt, text_elements: [] }],
      cwd,
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandboxPolicy:
        mode === "read_only"
          ? { type: "readOnly", networkAccess: false }
          : { type: "workspaceWrite", writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
    }));
    const turnId = readNestedString(turn, "turn", "id") ?? session.id;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.turnsByThread.delete(threadId!);
        callbacks.onStatus("failed");
        reject(new Error("Codex app-server turn timed out after 10 minutes."));
      }, 10 * 60 * 1000);
      this.turnsByThread.set(threadId!, {
        sessionId: turnId,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
  }

  private async ensureServer(): Promise<void> {
    if (this.initialized) return this.initialized;
    this.initialized = this.startServer().catch(error => {
      this.initialized = undefined;
      this.process?.kill();
      throw error;
    });
    return this.initialized;
  }

  private async startServer(): Promise<void> {
    const command = this.extra?.binary ?? await resolveCodexBinaryPath();
    if (!command) throw new Error("Codex binary is unavailable.");
    const flags: string[] = [];
    if (this.extra) {
      this.extra.verify();
      // Use the native executable directly on Windows. Keep app-server SQLite
      // files and logs separate from Codex Extra's own running worker.
      await mkdir(this.extra.stateDir, { recursive: true, mode: 0o700 });
      const dir = JSON.stringify(this.extra.stateDir);
      flags.push("-c", 'cli_auth_credentials_store="file"', "-c", "sqlite_home=" + dir, "-c", "log_dir=" + dir);
    }
    const child = spawn(command, [...flags, "app-server", "--listen", "stdio://"], {
      shell: false, windowsHide: true, env: codexEnvironment(this.home), cwd: this.extra?.stateDir,
    });
    this.process = child;
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (!line.trim()) return;
      try {
        void this.handleMessage(JSON.parse(line) as JsonObject);
      } catch {
        // App-server stdout is JSONL; malformed lines are diagnostics only.
      }
    });
    child.stdin.on("error", () => undefined);
    let accessDenied = false;
    child.stderr.on("data", (chunk: Buffer) => {
      if (/os error 5\b|access is denied/i.test(chunk.toString())) accessDenied = true;
    });
    child.on("error", () => undefined);
    child.on("close", () => {
      const error = new Error(accessDenied ? "Access is denied to the Codex profile." : "Codex app-server exited.");
      for (const request of this.pending.values()) request.reject(error);
      for (const [threadId, turn] of this.turnsByThread) {
        this.callbacksByThread.get(threadId)?.onStatus("failed");
        turn.resolve();
      }
      this.pending.clear();
      this.turnsByThread.clear();
      this.activeTurnByThread.clear();
      this.subAgentThreads.clear();
      this.process = undefined;
      this.initialized = undefined;
    });

    await this.request("initialize", {
      clientInfo: { name: "agent_ctrl", title: "agent_ctrl", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });
    this.send({ method: "initialized", params: {} });
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const requestId = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      this.send({ id: requestId, method, params });
    });
  }

  private send(message: unknown): void {
    if (!this.process?.stdin.writable) throw new Error("Codex app-server is not running.");
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private async handleMessage(message: JsonObject): Promise<void> {
    if (typeof message.id === "number" && ("result" in message || "error" in message) && typeof message.method !== "string") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
      else pending.resolve(message.result);
      return;
    }

    const method = typeof message.method === "string" ? message.method : "";
    const params = asObject(message.params);
    if (method === "account/rateLimits/updated" && this.onReserve && this.turnsByThread.size) {
      const remaining = normalizeCodexRateLimits(params)?.remainingPercent;
      if (remaining !== undefined && remaining <= HANDOVER_RESERVE) this.onReserve();
    }
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    const callbacks = threadId ? this.callbacksByThread.get(threadId) : undefined;

    // Kept for every thread, including those of sub-agents, which have no session of their own.
    if (threadId && method === "turn/started") {
      const turnId = readNestedString(params, "turn", "id");
      if (turnId) this.activeTurnByThread.set(threadId, turnId);
    }
    if (threadId && method === "turn/completed") this.activeTurnByThread.delete(threadId);
    if (threadId && method === "item/started") {
      const item = asObject(params.item);
      if (item.type === "subAgentActivity" && typeof item.agentThreadId === "string" && item.agentThreadId !== threadId) {
        const known = this.subAgentThreads.get(threadId) ?? new Set<string>();
        if (!known.has(item.agentThreadId)) {
          known.add(item.agentThreadId);
          this.subAgentThreads.set(threadId, known);
          callbacks?.onEvent("info", "Codex started a sub-agent of its own. Its work is not shown here. Stopping this turn stops it too.");
        }
      }
    }

    if ((typeof message.id === "number" || typeof message.id === "string") && method.endsWith("requestApproval")) {
      const command = typeof params.command === "string" ? params.command : undefined;
      const isFile = method.includes("fileChange");
      const approved = callbacks
        ? await callbacks.requestApproval({
            title: isFile ? "Approve Codex file change" : "Approve Codex command",
            description: typeof params.reason === "string" ? params.reason : command ?? "Codex requested a protected action.",
            action: isFile
              ? { kind: "file_write", path: typeof params.grantRoot === "string" ? params.grantRoot : ".", operation: "edit" }
              : { kind: "command", command: command ?? "unknown command", cwd: typeof params.cwd === "string" ? params.cwd : ".", mutating: true },
          })
        : false;
      this.send({ id: message.id, result: { decision: approved ? "accept" : "decline" } });
      return;
    }

    if (!callbacks) return;
    if (method === "item/agentMessage/delta" && typeof params.delta === "string") {
      callbacks.onEvent("stdout", params.delta, { providerItemId: params.itemId, partial: true });
      return;
    }
    if (method === "turn/diff/updated" && typeof params.diff === "string") {
      callbacks.onArtifact({ type: "file_change", title: "Codex turn diff", diff: params.diff, confidence: "provider" });
      return;
    }
    if (method === "item/completed") {
      this.handleCompletedItem(asObject(params.item), callbacks);
      return;
    }
    if (method === "error") callbacks.onEvent("error", JSON.stringify(params));
    if (method === "warning") callbacks.onEvent("warning", typeof params.message === "string" ? params.message : JSON.stringify(params));
    if (method === "turn/completed" && threadId) {
      // A turn that was stopped also ends with turn/completed. Its status says "interrupted", and reading
      // that as completed made the app start the next planned step after the user pressed Stop.
      const status = readNestedString(params, "turn", "status");
      if (status === "failed" && /usageLimitExceeded|rate[_ ]limit[_ ]exceeded|quota (?:exceeded|exhausted)/i.test(JSON.stringify(asObject(params.turn).error))) {
        callbacks.onEvent("error", "Usage limit exceeded");
      }
      callbacks.onStatus(status === "failed" ? "failed" : status === "interrupted" ? "interrupted" : "completed");
      this.turnsByThread.get(threadId)?.resolve();
      this.turnsByThread.delete(threadId);
    }
  }

  private handleCompletedItem(item: JsonObject, callbacks: AdapterRunCallbacks): void {
    const type = typeof item.type === "string" ? item.type : "";
    const providerItemId = typeof item.id === "string" ? item.id : undefined;
    if (type === "agentMessage" && typeof item.text === "string") callbacks.onMessage("assistant", item.text, providerItemId);
    if (type === "plan" && typeof item.text === "string") {
      callbacks.onArtifact({ type: "plan", title: "Codex plan", summary: item.text, confidence: "provider" });
    }
    if (type === "commandExecution" && typeof item.command === "string") {
      callbacks.onArtifact({
        type: "command",
        title: "Codex command",
        command: item.command,
        summary: typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : undefined,
        confidence: "provider",
      });
    }
    if (type === "fileChange" && Array.isArray(item.changes)) {
      for (const raw of item.changes) {
        const change = asObject(raw);
        callbacks.onArtifact({
          type: "file_change",
          title: `Changed ${typeof change.path === "string" ? change.path : "file"}`,
          path: typeof change.path === "string" ? change.path : undefined,
          diff: typeof change.diff === "string" ? change.diff : undefined,
          confidence: "provider",
        });
      }
    }
  }
}

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function readNestedString(value: JsonObject, key: string, nestedKey: string): string | undefined {
  const nested = asObject(value[key]);
  return typeof nested[nestedKey] === "string" ? nested[nestedKey] : undefined;
}

import { readFile, readdir, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { spawn } from "node:child_process";
import type {
  AdapterStatus,
  AgentCapabilities,
  AgentLimitStatus,
  AgentProfile,
  AgentSession,
  MessageMode,
  OllamaModelInfo,
} from "@acs/shared";
import { resolveLimitStatus } from "../limits/limitStatus.js";
import { now } from "../utils.js";
import type { AdapterRunCallbacks, AgentAdapter } from "./AgentAdapter.js";
import { findBinary, runCommand } from "./processUtils.js";

type OllamaMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: OllamaToolCall[];
  tool_name?: string;
};

type OllamaToolCall = { function: { name: string; arguments: Record<string, unknown> } };
type OllamaChatResponse = { message?: OllamaMessage; error?: string };

const CAPABILITIES: AgentCapabilities = {
  startSession: true,
  resumeSession: false,
  streamEvents: true,
  interrupt: true,
  semanticControl: true,
  desktopObservation: false,
  approvalGatedMutation: true,
};

const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";

const TOOLS = [
  tool("read_file", "Read a UTF-8 file inside the project.", { path: stringProperty() }, ["path"]),
  tool("list_files", "List files inside a project directory.", { path: stringProperty() }, ["path"]),
  tool("search_text", "Search project files for a text query.", { path: stringProperty(), query: stringProperty() }, ["path", "query"]),
  tool("write_file", "Write complete UTF-8 content to a project file after approval.", { path: stringProperty(), content: stringProperty() }, ["path", "content"]),
  tool("run_command", "Run a shell command in the project after approval.", { command: stringProperty() }, ["command"]),
  tool("network_request", "Perform an approved HTTP GET request.", { target: stringProperty() }, ["target"]),
];

export class OllamaAgentAdapter implements AgentAdapter {
  readonly id = "ollama" as const;
  readonly label = "Ollama";
  private readonly controllers = new Map<string, AbortController>();
  private readonly baseUrl: string;

  /** `baseUrl` is where the local Ollama service listens. Tests point it at a stand-in on another port. */
  constructor(options: { baseUrl?: string } = {}) {
    this.baseUrl = options.baseUrl ?? DEFAULT_OLLAMA_URL;
  }

  async detect(): Promise<AdapterStatus> {
    const binaryPath = await findBinary("ollama");
    const checkedAt = now();
    const limits = await this.checkLimits();
    if (!binaryPath) {
      return { id: this.id, label: this.label, health: "missing", installed: false, capabilities: CAPABILITIES, executionMode: "managed", authStatus: "unknown", limits, details: "ollama was not found on PATH.", lastCheckedAt: checkedAt };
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
      details: version.code === 0 ? "Local model runtime with approval-mediated tools." : version.stderr,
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
    const model = input.profile?.model ?? "qwen3.6:27b";
    if (!input.liveAgentsEnabled) {
      input.callbacks.onEvent("info", `Dry-run mode is active. Ollama ${model} was not invoked.`);
      input.callbacks.onMessage("assistant", `Ollama ${model} received the delegated turn: ${input.prompt.slice(0, 220)}`);
      input.callbacks.onStatus("completed");
      return;
    }

    const controller = new AbortController();
    this.controllers.set(input.session.id, controller);
    const messages: OllamaMessage[] = [
      { role: "system", content: "You are a coding worker inside agent_ctrl. Use the provided tools. Never claim a tool ran unless its result is returned." },
      { role: "user", content: input.prompt },
    ];
    try {
      for (let turn = 0; turn < 12; turn += 1) {
        const response = await ollamaChat(this.baseUrl, model, messages, input.mode === "read_only" ? TOOLS.slice(0, 3) : TOOLS, controller.signal);
        if (response.error) throw new Error(response.error);
        const assistant = response.message;
        if (!assistant) throw new Error("Ollama returned no message.");
        messages.push(assistant);
        if (assistant.content) input.callbacks.onMessage("assistant", assistant.content);
        const calls = assistant.tool_calls ?? [];
        if (!calls.length) break;
        for (const call of calls) {
          const result = await this.executeTool(call, input.cwd, input.callbacks, input.mode ?? "read_only");
          messages.push({ role: "tool", tool_name: call.function.name, content: result });
          input.callbacks.onMessage("tool", `${call.function.name}: ${result}`);
        }
      }
      input.callbacks.onStatus("completed");
    } catch (error) {
      input.callbacks.onEvent("error", error instanceof Error ? error.message : String(error));
      input.callbacks.onStatus(controller.signal.aborted ? "interrupted" : "failed");
    } finally {
      this.controllers.delete(input.session.id);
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
    const controller = this.controllers.get(sessionId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  private async executeTool(call: OllamaToolCall, cwd: string, callbacks: AdapterRunCallbacks, mode: MessageMode): Promise<string> {
    const name = call.function.name;
    const args = call.function.arguments;
    const providerCallId = `${name}:${Date.now()}`;
    const mutating = name === "write_file" || name === "run_command" || name === "network_request";
    callbacks.onToolCall({ providerCallId, name, arguments: args, mutating, status: "proposed" });
    if (mutating && mode === "read_only") return "Denied: this turn is read-only.";

    let approved = true;
    if (name === "write_file") {
      approved = await callbacks.requestApproval({
        title: "Approve Ollama file write",
        description: `Write ${String(args.path ?? "file")}`,
        action: { kind: "file_write", path: String(args.path ?? ""), operation: "edit" },
      });
    } else if (name === "run_command") {
      approved = await callbacks.requestApproval({
        title: "Approve Ollama command",
        description: String(args.command ?? "command"),
        action: { kind: "command", command: String(args.command ?? ""), cwd, mutating: true },
      });
    } else if (name === "network_request") {
      approved = await callbacks.requestApproval({
        title: "Approve Ollama network request",
        description: String(args.target ?? "network request"),
        action: { kind: "network", target: String(args.target ?? "") },
      });
    }
    if (!approved) {
      callbacks.onToolCall({ providerCallId, name, arguments: args, mutating, status: "denied", result: "Denied by operator." });
      return "Denied by operator.";
    }

    callbacks.onToolCall({ providerCallId, name, arguments: args, mutating, status: "executing" });
    try {
      const result = await runTool(name, args, cwd);
      callbacks.onToolCall({ providerCallId, name, arguments: args, mutating, status: "completed", result });
      if (name === "write_file") callbacks.onArtifact({ type: "file_change", title: `Ollama wrote ${String(args.path)}`, path: String(args.path), confidence: "provider" });
      if (name === "run_command") callbacks.onArtifact({ type: "command", title: "Ollama command", command: String(args.command), summary: result, confidence: "provider" });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      callbacks.onToolCall({ providerCallId, name, arguments: args, mutating, status: "failed", error: message });
      return `Tool failed: ${message}`;
    }
  }
}

export async function listOllamaModels(baseUrl: string = DEFAULT_OLLAMA_URL): Promise<OllamaModelInfo[]> {
  const response = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Ollama model discovery failed with ${response.status}.`);
  const data = (await response.json()) as { models?: Array<{ name?: string; size?: number; modified_at?: string }> };
  return (data.models ?? []).filter((model): model is { name: string; size?: number; modified_at?: string } => Boolean(model.name)).map((model) => ({
    name: model.name,
    size: model.size ?? 0,
    local: (model.size ?? 0) > 0,
    modifiedAt: model.modified_at,
  }));
}

async function ollamaChat(baseUrl: string, model: string, messages: OllamaMessage[], tools: unknown[], signal: AbortSignal): Promise<OllamaChatResponse> {
  const response = await fetch(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, tools, stream: false, think: false }),
    signal,
  });
  return (await response.json()) as OllamaChatResponse;
}

async function runTool(name: string, args: Record<string, unknown>, cwd: string): Promise<string> {
  if (name === "read_file") return (await readFile(projectPath(cwd, String(args.path ?? "")), "utf8")).slice(0, 120_000);
  if (name === "list_files") return (await readdir(projectPath(cwd, String(args.path ?? ".")), { withFileTypes: true })).map((entry) => `${entry.isDirectory() ? "dir" : "file"} ${entry.name}`).join("\n");
  if (name === "search_text") {
    const root = projectPath(cwd, String(args.path ?? "."));
    const query = String(args.query ?? "");
    const entries = await readdir(root, { withFileTypes: true });
    const matches: string[] = [];
    for (const entry of entries.filter((candidate) => candidate.isFile()).slice(0, 100)) {
      const content = await readFile(resolve(root, entry.name), "utf8").catch(() => "");
      if (content.includes(query)) matches.push(entry.name);
    }
    return matches.join("\n") || "No matches.";
  }
  if (name === "write_file") {
    await writeFile(projectPath(cwd, String(args.path ?? "")), String(args.content ?? ""), "utf8");
    return "File written.";
  }
  if (name === "run_command") return runShell(String(args.command ?? ""), cwd);
  if (name === "network_request") {
    const response = await fetch(String(args.target ?? ""), { signal: AbortSignal.timeout(15000) });
    return (await response.text()).slice(0, 50_000);
  }
  throw new Error(`Unknown tool ${name}.`);
}

function projectPath(cwd: string, requested: string): string {
  const target = resolve(cwd, requested);
  const rel = relative(resolve(cwd), target);
  if (rel.startsWith("..") || resolve(rel) === rel) throw new Error("Tool path escapes the project root.");
  return target;
}

function runShell(command: string, cwd: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), 60_000);
    child.stdout.on("data", (chunk) => (output += chunk.toString()));
    child.stderr.on("data", (chunk) => (output += chunk.toString()));
    child.on("error", reject);
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolvePromise(output.slice(0, 100_000));
      else reject(new Error(output || `Command exited with ${code}.`));
    });
  });
}

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[]): unknown {
  return { type: "function", function: { name, description, parameters: { type: "object", properties, required } } };
}

function stringProperty(): unknown {
  return { type: "string" };
}

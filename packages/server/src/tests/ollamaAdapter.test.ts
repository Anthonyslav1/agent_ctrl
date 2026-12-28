import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSession, ApprovalAction, EntityStatus, MessageMode, SessionArtifact, ToolCallRecord } from "@acs/shared";
import { OllamaAgentAdapter, listOllamaModels } from "../adapters/OllamaAgentAdapter.js";

type ToolCall = { function: { name: string; arguments: Record<string, unknown> } };
type ChatMessage = { role: string; content: string; tool_calls?: ToolCall[]; tool_name?: string };
type ChatRequest = { model: string; messages: ChatMessage[]; tools: Array<{ function: { name: string } }>; stream: boolean };

/**
 * Stands in for the local Ollama service on a port of its own. It answers `/api/chat` with the replies
 * a test queued, in order, and keeps every request so a test can read what the model was sent.
 */
class OllamaStandIn {
  readonly chatRequests: ChatRequest[] = [];
  readonly paths: string[] = [];
  replies: Array<{ message?: ChatMessage; error?: string }> = [];
  tags: { status: number; body: unknown } = { status: 200, body: { models: [] } };
  private server?: Server;
  baseUrl = "";

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        this.paths.push(`${request.method} ${request.url}`);
        response.setHeader("Content-Type", "application/json");
        if (request.url === "/api/tags") {
          response.statusCode = this.tags.status;
          response.end(JSON.stringify(this.tags.body));
          return;
        }
        if (request.url === "/api/chat" && request.method === "POST") {
          this.chatRequests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as ChatRequest);
          response.end(JSON.stringify(this.replies.shift() ?? { message: { role: "assistant", content: "Nothing more to do." } }));
          return;
        }
        response.statusCode = 404;
        response.end("{}");
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    this.baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  /** The tool results the model was sent, read from the last chat request. */
  toolResults(): string[] {
    return (this.chatRequests.at(-1)?.messages ?? []).filter((message) => message.role === "tool").map((message) => message.content);
  }
}

interface Recorded {
  statuses: EntityStatus[];
  events: string[];
  messages: Array<{ role: string; content: string }>;
  toolCalls: Array<Pick<ToolCallRecord, "name" | "status" | "mutating">>;
  artifacts: Array<Pick<SessionArtifact, "type" | "path" | "command">>;
  approvals: Array<{ title: string; description: string; action: ApprovalAction }>;
}

describe("Ollama tool loop", () => {
  const standIns: OllamaStandIn[] = [];

  afterEach(async () => {
    for (const standIn of standIns.splice(0)) await standIn.stop();
  });

  async function setUp() {
    const standIn = new OllamaStandIn();
    await standIn.start();
    standIns.push(standIn);
    // The project sits inside a parent folder so that a file outside the project exists to be reached for.
    const parent = mkdtempSync(join(tmpdir(), "acs-ollama-test-"));
    const project = join(parent, "project");
    mkdirSync(project);
    writeFileSync(join(project, "notes.txt"), "Inside the project.", "utf8");
    writeFileSync(join(parent, "outside.txt"), "OUTSIDE-THE-PROJECT", "utf8");
    return { standIn, parent, project, adapter: new OllamaAgentAdapter({ baseUrl: standIn.baseUrl }) };
  }

  async function runTurn(
    adapter: OllamaAgentAdapter,
    project: string,
    mode: MessageMode,
    decide: (request: { title: string; description: string; action: ApprovalAction }) => Promise<boolean> = async () => false,
  ): Promise<Recorded> {
    const recorded: Recorded = { statuses: [], events: [], messages: [], toolCalls: [], artifacts: [], approvals: [] };
    const session: AgentSession = { id: "session-ollama", adapterId: "ollama", title: "Tool turn", status: "queued", transcript: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    await adapter.startSession({
      session,
      prompt: "Do the work.",
      cwd: project,
      mode,
      liveAgentsEnabled: true,
      callbacks: {
        onStatus: (status) => recorded.statuses.push(status),
        onEvent: (_level, message) => recorded.events.push(message),
        onMessage: (role, content) => recorded.messages.push({ role, content }),
        onArtifact: (artifact) => recorded.artifacts.push({ type: artifact.type, path: artifact.path, command: artifact.command }),
        onToolCall: (toolCall) => recorded.toolCalls.push({ name: toolCall.name, status: toolCall.status, mutating: toolCall.mutating }),
        onExternalSessionId: () => undefined,
        requestApproval: (request) => {
          recorded.approvals.push(request);
          return decide(request);
        },
      },
    });
    return recorded;
  }

  const call = (name: string, args: Record<string, unknown>): ToolCall => ({ function: { name, arguments: args } });
  const asks = (...calls: ToolCall[]) => ({ message: { role: "assistant", content: "", tool_calls: calls } });
  const says = (content: string) => ({ message: { role: "assistant", content } });

  it("reads a file inside the project and refuses every path that leaves it", async () => {
    const { standIn, parent, project, adapter } = await setUp();
    standIn.replies = [
      asks(
        call("read_file", { path: "notes.txt" }),
        call("read_file", { path: "../outside.txt" }),
        call("read_file", { path: join(parent, "outside.txt") }),
        call("list_files", { path: ".." }),
        call("search_text", { path: "..", query: "OUTSIDE" }),
      ),
      says("Done reading."),
    ];

    const recorded = await runTurn(adapter, project, "read_only");

    expect(recorded.statuses).toEqual(["running", "completed"]);
    expect(standIn.toolResults()).toEqual([
      "Inside the project.",
      "Tool failed: Tool path escapes the project root.",
      "Tool failed: Tool path escapes the project root.",
      "Tool failed: Tool path escapes the project root.",
      "Tool failed: Tool path escapes the project root.",
    ]);
    // Nothing from outside the project was ever sent to the model.
    expect(JSON.stringify(standIn.chatRequests)).not.toContain("OUTSIDE-THE-PROJECT");
    expect(recorded.toolCalls.filter((entry) => entry.status === "failed")).toHaveLength(4);
    expect(recorded.approvals).toHaveLength(0);
    expect(recorded.messages.at(-1)).toEqual({ role: "assistant", content: "Done reading." });
    // A read-only turn is offered the three reading tools and nothing that can change anything.
    expect(standIn.chatRequests[0]?.tools.map((tool) => tool.function.name)).toEqual(["read_file", "list_files", "search_text"]);
    expect(standIn.chatRequests[0]?.stream).toBe(false);
  });

  it("refuses a write in a read-only turn without asking anyone", async () => {
    const { standIn, project, adapter } = await setUp();
    standIn.replies = [asks(call("write_file", { path: "made.txt", content: "should not exist" })), says("Stopped.")];

    const recorded = await runTurn(adapter, project, "read_only", async () => true);

    expect(standIn.toolResults()).toEqual(["Denied: this turn is read-only."]);
    expect(recorded.approvals).toHaveLength(0);
    expect(existsSync(join(project, "made.txt"))).toBe(false);
  });

  it("pauses a file write for approval and writes nothing when it is denied", async () => {
    const { standIn, project, adapter } = await setUp();
    standIn.replies = [asks(call("write_file", { path: "made.txt", content: "denied content" })), says("Understood.")];

    const recorded = await runTurn(adapter, project, "may_modify", async () => false);

    expect(recorded.approvals).toHaveLength(1);
    expect(recorded.approvals[0]?.action).toEqual({ kind: "file_write", path: "made.txt", operation: "edit" });
    expect(existsSync(join(project, "made.txt"))).toBe(false);
    expect(standIn.toolResults()).toEqual(["Denied by operator."]);
    expect(recorded.toolCalls.map((entry) => entry.status)).toEqual(["proposed", "denied"]);
    expect(recorded.toolCalls.every((entry) => entry.mutating)).toBe(true);
    expect(recorded.artifacts).toHaveLength(0);
    expect(recorded.statuses).toEqual(["running", "completed"]);
  });

  it("pauses a command for approval and runs nothing when it is denied", async () => {
    const { standIn, project, adapter } = await setUp();
    const command = `"${process.execPath}" -e "require('node:fs').writeFileSync('ran.txt', 'ran')"`;
    standIn.replies = [asks(call("run_command", { command })), says("Understood.")];

    const recorded = await runTurn(adapter, project, "may_modify", async () => false);

    expect(recorded.approvals).toHaveLength(1);
    expect(recorded.approvals[0]?.action).toEqual({ kind: "command", command, cwd: project, mutating: true });
    expect(existsSync(join(project, "ran.txt"))).toBe(false);
    expect(standIn.toolResults()).toEqual(["Denied by operator."]);
    expect(recorded.toolCalls.map((entry) => entry.status)).toEqual(["proposed", "denied"]);
    expect(recorded.artifacts).toHaveLength(0);
  });

  it("writes the file only after the request is approved", async () => {
    const { standIn, project, adapter } = await setUp();
    standIn.replies = [asks(call("write_file", { path: "made.txt", content: "approved content" })), says("Written.")];
    let answer: ((approved: boolean) => void) | undefined;

    const turn = runTurn(adapter, project, "may_modify", () => new Promise<boolean>((resolve) => { answer = resolve; }));
    // Wait until the turn is paused on the approval, then look at the folder before answering.
    await waitFor(() => answer !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const existedWhileWaiting = existsSync(join(project, "made.txt"));
    expect(standIn.chatRequests).toHaveLength(1);
    answer!(true);
    const recorded = await turn;

    expect(existedWhileWaiting).toBe(false);
    expect(readFileSync(join(project, "made.txt"), "utf8")).toBe("approved content");
    expect(standIn.toolResults()).toEqual(["File written."]);
    expect(recorded.toolCalls.map((entry) => entry.status)).toEqual(["proposed", "executing", "completed"]);
    expect(recorded.artifacts).toEqual([{ type: "file_change", path: "made.txt", command: undefined }]);
    expect(recorded.messages.at(-1)).toEqual({ role: "assistant", content: "Written." });
  });

  it("refuses an approved write whose path leaves the project", async () => {
    const { standIn, parent, project, adapter } = await setUp();
    standIn.replies = [asks(call("write_file", { path: "../escaped.txt", content: "outside" })), says("Stopped.")];

    const recorded = await runTurn(adapter, project, "may_modify", async () => true);

    expect(existsSync(join(parent, "escaped.txt"))).toBe(false);
    expect(standIn.toolResults()).toEqual(["Tool failed: Tool path escapes the project root."]);
    expect(recorded.toolCalls.at(-1)?.status).toBe("failed");
    expect(recorded.artifacts).toHaveLength(0);
  });

  it("runs an approved command in the project folder and returns its output to the model", async () => {
    const { standIn, project, adapter } = await setUp();
    const command = `"${process.execPath}" -e "require('node:fs').writeFileSync('ran.txt', 'ran'); console.log('COMMAND-OUTPUT')"`;
    standIn.replies = [asks(call("run_command", { command })), says("Ran it.")];

    const recorded = await runTurn(adapter, project, "may_modify", async () => true);

    expect(readFileSync(join(project, "ran.txt"), "utf8")).toBe("ran");
    expect(standIn.toolResults()[0]).toContain("COMMAND-OUTPUT");
    expect(recorded.artifacts).toEqual([{ type: "command", path: undefined, command }]);
  });

  it("reports the turn as failed when the service answers with an error", async () => {
    const { standIn, project, adapter } = await setUp();
    standIn.replies = [{ error: "model 'missing' not found" }];

    const recorded = await runTurn(adapter, project, "read_only");

    expect(recorded.statuses).toEqual(["running", "failed"]);
    expect(recorded.events).toContain("model 'missing' not found");
  });

  it("does not call the service at all when live agents are off", async () => {
    const { standIn, project, adapter } = await setUp();
    const statuses: EntityStatus[] = [];
    await adapter.startSession({
      session: { id: "session-dry", adapterId: "ollama", title: "Dry", status: "queued", transcript: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
      prompt: "Do the work.",
      cwd: project,
      mode: "may_modify",
      liveAgentsEnabled: false,
      callbacks: {
        onStatus: (status) => statuses.push(status),
        onEvent: () => undefined,
        onMessage: () => undefined,
        onArtifact: () => undefined,
        onToolCall: () => undefined,
        onExternalSessionId: () => undefined,
        requestApproval: async () => true,
      },
    });

    expect(statuses).toEqual(["running", "completed"]);
    expect(standIn.paths).toEqual([]);
  });

  it("lists the installed models and tells local ones from cloud ones", async () => {
    const { standIn } = await setUp();
    standIn.tags = {
      status: 200,
      body: {
        models: [
          { name: "qwen3.6:27b", size: 17_000_000_000, modified_at: "2026-11-01T10:00:00Z" },
          { name: "gpt-oss:120b-cloud", size: 0, modified_at: "2026-11-02T10:00:00Z" },
          { size: 5 },
          { name: "no-size:latest" },
        ],
      },
    };

    const models = await listOllamaModels(standIn.baseUrl);

    expect(models).toEqual([
      { name: "qwen3.6:27b", size: 17_000_000_000, local: true, modifiedAt: "2026-11-01T10:00:00Z" },
      { name: "gpt-oss:120b-cloud", size: 0, local: false, modifiedAt: "2026-11-02T10:00:00Z" },
      { name: "no-size:latest", size: 0, local: false, modifiedAt: undefined },
    ]);
    expect(standIn.paths).toEqual(["GET /api/tags"]);
  });

  it("fails the model list plainly when the service refuses", async () => {
    const { standIn } = await setUp();
    standIn.tags = { status: 500, body: {} };

    await expect(listOllamaModels(standIn.baseUrl)).rejects.toThrow("Ollama model discovery failed with 500.");
  });
});

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for condition");
}

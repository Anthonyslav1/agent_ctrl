import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, EntityStatus, SessionEventLevel } from "@acs/shared";
import { CliAgentAdapter } from "../adapters/CliAgentAdapter.js";
import { CodexAppServerAdapter } from "../adapters/CodexAppServerAdapter.js";
import { buildClaudeLiveArgs, claudeIsolationArgs, parseClaudeOutput, readClaudeAuthStatus } from "../adapters/createAdapters.js";

describe("CliAgentAdapter", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const managedSession = (): AgentSession => ({
    id: "session-1",
    adapterId: "claude",
    title: "Managed turn",
    status: "queued",
    transcript: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  it("isolates managed Claude turns from user-level customizations when an API key is set", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key-for-args-only");
    const args = buildClaudeLiveArgs("Inspect the fixture", managedSession(), "read_only");

    expect(args).toContain("--bare");
    expect(args).toContain("--permission-mode");
    expect(args).toContain("plan");
    expect(args.at(-1)).toBe("Inspect the fixture");
  });

  it("keeps a plan sign-in usable by not launching Claude in bare mode without an API key", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const args = buildClaudeLiveArgs("Inspect the fixture", managedSession(), "read_only");

    // Bare mode reads only an API key. A user signed in on a plan would get "Not logged in" on every turn.
    expect(args).not.toContain("--bare");
    expect(args).toContain("--setting-sources=");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--disable-slash-commands");
    expect(args).toContain("--tools=Read,Glob,Grep");
    expect(args.at(-1)).toBe("Inspect the fixture");
    expect(claudeIsolationArgs({})).toEqual(["--setting-sources=", "--strict-mcp-config", "--disable-slash-commands"]);
    expect(claudeIsolationArgs({ ANTHROPIC_API_KEY: "k" })).toEqual(["--bare"]);
  });

  it("reads the reason Claude gives when a turn cannot start", () => {
    expect(parseClaudeOutput([
      '{"type":"system","subtype":"init","session_id":"session-9"}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"Not logged in · Please run /login"}]},"session_id":"session-9"}',
      '{"type":"result","result":"Not logged in · Please run /login","is_error":true,"session_id":"session-9"}',
    ].join("\n")).message).toBe("Not logged in · Please run /login");
  });

  it("normalizes Claude JSON output and its resumable session id", () => {
    expect(parseClaudeOutput([
      '{"type":"system","session_id":"session-123"}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"CLAUDE_OK"}]},"session_id":"session-123"}',
      '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"hidden"}]},"session_id":"session-123"}',
      '{"type":"result","result":"","session_id":"session-123"}',
    ].join("\n"))).toEqual({
      message: "CLAUDE_OK",
      externalSessionId: "session-123",
    });
  });

  it("does not read a sign-in check that was cut off as a missing sign-in", () => {
    // On 30 November 2026 the check took 9 seconds on a busy machine, against a limit of 6, for an account that was signed in.
    expect(readClaudeAuthStatus({ code: null, stdout: "", stderr: "" })).toBe("unknown");
    expect(readClaudeAuthStatus({ code: 0, stdout: '{"loggedIn": true, "authMethod": "claude.ai"}', stderr: "" })).toBe("authenticated");
    expect(readClaudeAuthStatus({ code: 1, stdout: '{"loggedIn": false}', stderr: "" })).toBe("unauthenticated");
    expect(readClaudeAuthStatus({ code: 1, stdout: "", stderr: "not logged in" })).toBe("unauthenticated");
    expect(readClaudeAuthStatus({ code: 0, stdout: "not json", stderr: "" })).toBe("unknown");
  });

  it("reads the end of a stopped Codex turn as interrupted", async () => {
    // The app-server ends every turn with turn/completed. The turn's own status tells a stop from a finish.
    const adapter = new CodexAppServerAdapter();
    const internals = adapter as unknown as {
      callbacksByThread: Map<string, { onStatus(status: EntityStatus): void; onEvent(): void }>;
      handleMessage(message: Record<string, unknown>): Promise<void>;
    };
    const endOf = async (turnStatus: string): Promise<EntityStatus[]> => {
      const statuses: EntityStatus[] = [];
      internals.callbacksByThread.set("thread-1", { onStatus: (status) => statuses.push(status), onEvent: () => undefined });
      await internals.handleMessage({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: turnStatus } } });
      return statuses;
    };

    expect(await endOf("interrupted")).toEqual(["interrupted"]);
    expect(await endOf("completed")).toEqual(["completed"]);
    expect(await endOf("failed")).toEqual(["failed"]);
  });

  it("stops the sub-agents a Codex turn started when the turn is stopped", async () => {
    // In a live run on 30 November 2026 Codex started a sub-agent on a thread of its own. Stopping the
    // session's turn left that sub-agent working for another 39 seconds.
    const adapter = new CodexAppServerAdapter();
    const events: string[] = [];
    const requests: Array<{ method: string; params: unknown }> = [];
    const internals = adapter as unknown as {
      callbacksByThread: Map<string, { onStatus(status: EntityStatus): void; onEvent(level: string, message: string): void }>;
      turnsByThread: Map<string, { resolve(): void; sessionId: string }>;
      threadBySession: Map<string, { threadId: string; mode: string }>;
      request(method: string, params: unknown): Promise<unknown>;
      handleMessage(message: Record<string, unknown>): Promise<void>;
    };
    internals.request = async (method, params) => {
      requests.push({ method, params });
      return {};
    };
    internals.threadBySession.set("session-1", { threadId: "thread-lead", mode: "read_only" });
    internals.turnsByThread.set("thread-lead", { resolve: () => undefined, sessionId: "turn-lead" });
    internals.callbacksByThread.set("thread-lead", { onStatus: () => undefined, onEvent: (_level, message) => events.push(message) });

    await internals.handleMessage({ method: "turn/started", params: { threadId: "thread-lead", turn: { id: "turn-lead" } } });
    await internals.handleMessage({ method: "item/started", params: { threadId: "thread-lead", item: { type: "subAgentActivity", id: "item-1", agentThreadId: "thread-sub" } } });
    await internals.handleMessage({ method: "turn/started", params: { threadId: "thread-sub", turn: { id: "turn-sub" } } });
    // A sub-agent of the sub-agent whose turn has already ended needs no stop.
    await internals.handleMessage({ method: "item/started", params: { threadId: "thread-sub", item: { type: "subAgentActivity", id: "item-2", agentThreadId: "thread-sub-2" } } });
    await internals.handleMessage({ method: "turn/started", params: { threadId: "thread-sub-2", turn: { id: "turn-sub-2" } } });
    await internals.handleMessage({ method: "turn/completed", params: { threadId: "thread-sub-2", turn: { id: "turn-sub-2", status: "completed" } } });

    expect(await adapter.interrupt("session-1")).toBe(true);

    expect(requests).toEqual([
      { method: "turn/interrupt", params: { threadId: "thread-lead", turnId: "turn-lead" } },
      { method: "turn/interrupt", params: { threadId: "thread-sub", turnId: "turn-sub" } },
    ]);
    expect(events.filter((message) => message.startsWith("Codex started a sub-agent of its own."))).toHaveLength(1);
  });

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
        onMessage: () => undefined,
        onArtifact: () => undefined,
        onToolCall: () => undefined,
        onExternalSessionId: () => undefined,
        requestApproval: async () => false,
      },
    });

    expect(statuses).toEqual(["running", "completed"]);
    expect(events.some((event) => event.level === "success")).toBe(true);
  });
});

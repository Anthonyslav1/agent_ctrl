import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type {
  AdapterStatus,
  AgentSession,
  AppState,
  ApprovalRequest,
  ControlEvent,
  Task,
  WorkspaceLock,
} from "@acs/shared";

interface DatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): unknown;
  };
}

const STATE_KEY = "app_state";

export interface StoreOptions {
  dbPath: string;
  host: string;
  port: number;
  liveAgentsEnabled: boolean;
}

export class StateStore {
  private constructor(
    private readonly db: DatabaseSyncLike,
    private state: AppState,
  ) {}

  static async open(options: StoreOptions): Promise<StateStore> {
    mkdirSync(dirname(options.dbPath), { recursive: true });
    const sqlite = await import("node:sqlite");
    const db = new sqlite.DatabaseSync(options.dbPath) as DatabaseSyncLike;
    db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");

    const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(STATE_KEY) as
      | { value: string }
      | undefined;

    const state = row?.value
      ? (JSON.parse(row.value) as AppState)
      : createInitialState(options.host, options.port, options.liveAgentsEnabled);

    state.liveAgentsEnabled = options.liveAgentsEnabled;
    state.server = {
      ...state.server,
      host: options.host,
      port: options.port,
    };

    const store = new StateStore(db, state);
    store.persist();
    return store;
  }

  snapshot(): AppState {
    return structuredClone(this.state);
  }

  setAdapters(adapters: AdapterStatus[]): AppState {
    this.state.adapters = adapters;
    this.persist();
    return this.snapshot();
  }

  upsertTask(task: Task): Task {
    const index = this.state.tasks.findIndex((existing) => existing.id === task.id);
    if (index >= 0) {
      this.state.tasks[index] = task;
    } else {
      this.state.tasks.unshift(task);
    }

    this.persist();
    return task;
  }

  updateTask(taskId: string, update: (task: Task) => Task): Task | undefined {
    const task = this.state.tasks.find((candidate) => candidate.id === taskId);
    if (!task) {
      return undefined;
    }

    return this.upsertTask(update(structuredClone(task)));
  }

  upsertSession(session: AgentSession): AgentSession {
    const index = this.state.sessions.findIndex((existing) => existing.id === session.id);
    if (index >= 0) {
      this.state.sessions[index] = session;
    } else {
      this.state.sessions.unshift(session);
    }

    this.persist();
    return session;
  }

  updateSession(sessionId: string, update: (session: AgentSession) => AgentSession): AgentSession | undefined {
    const session = this.state.sessions.find((candidate) => candidate.id === sessionId);
    if (!session) {
      return undefined;
    }

    return this.upsertSession(update(structuredClone(session)));
  }

  upsertApproval(approval: ApprovalRequest): ApprovalRequest {
    const index = this.state.approvals.findIndex((existing) => existing.id === approval.id);
    if (index >= 0) {
      this.state.approvals[index] = approval;
    } else {
      this.state.approvals.unshift(approval);
    }

    this.persist();
    return approval;
  }

  updateApproval(
    approvalId: string,
    update: (approval: ApprovalRequest) => ApprovalRequest,
  ): ApprovalRequest | undefined {
    const approval = this.state.approvals.find((candidate) => candidate.id === approvalId);
    if (!approval) {
      return undefined;
    }

    return this.upsertApproval(update(structuredClone(approval)));
  }

  setWorkspaceLock(workspaceLock: WorkspaceLock): WorkspaceLock {
    this.state.workspaceLock = workspaceLock;
    this.persist();
    return structuredClone(workspaceLock);
  }

  appendEvent(event: ControlEvent): ControlEvent {
    this.state.events.unshift(event);
    this.state.events = this.state.events.slice(0, 300);
    this.persist();
    return event;
  }

  private persist(): void {
    this.db
      .prepare("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)")
      .run(STATE_KEY, JSON.stringify(this.state));
  }
}

function createInitialState(host: string, port: number, liveAgentsEnabled: boolean): AppState {
  return {
    adapters: [],
    tasks: [],
    sessions: [],
    approvals: [],
    workspaceLock: {
      queue: [],
    },
    events: [],
    liveAgentsEnabled,
    server: {
      startedAt: new Date().toISOString(),
      host,
      port,
    },
  };
}

export type AgentKind = "codex" | "claude" | "antigravity";

export type EntityStatus =
  | "idle"
  | "queued"
  | "planning"
  | "awaiting_approval"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "cancelled";

export type AdapterHealth = "ready" | "missing" | "degraded" | "disabled";

export interface AgentCapabilities {
  startSession: boolean;
  resumeSession: boolean;
  streamEvents: boolean;
  interrupt: boolean;
  semanticControl: boolean;
  desktopObservation: boolean;
  approvalGatedMutation: boolean;
}

export interface AdapterStatus {
  id: AgentKind;
  label: string;
  health: AdapterHealth;
  installed: boolean;
  binaryPath?: string;
  version?: string;
  details?: string;
  capabilities: AgentCapabilities;
  lastCheckedAt: string;
}

export interface TaskStep {
  id: string;
  taskId: string;
  adapterId: AgentKind;
  title: string;
  prompt: string;
  status: EntityStatus;
  sessionId?: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Task {
  id: string;
  title: string;
  prompt: string;
  status: EntityStatus;
  supervisorId: string;
  steps: TaskStep[];
  createdAt: string;
  updatedAt: string;
}

export interface AgentSession {
  id: string;
  adapterId: AgentKind;
  taskId?: string;
  stepId?: string;
  title: string;
  status: EntityStatus;
  transcript: SessionEvent[];
  createdAt: string;
  updatedAt: string;
  externalSessionId?: string;
  currentProcessId?: number;
}

export type ApprovalRisk =
  | "workspace-write"
  | "shell-command"
  | "network"
  | "destructive"
  | "desktop-control"
  | "external-write";

export type ApprovalStatus = "pending" | "approved" | "denied" | "executing" | "completed" | "failed";

export type ApprovalAction =
  | {
      kind: "agent_turn";
      adapterId: AgentKind;
      prompt: string;
      cwd: string;
      mutating: boolean;
    }
  | {
      kind: "command";
      command: string;
      cwd: string;
      mutating: boolean;
    }
  | {
      kind: "file_write";
      path: string;
      operation: "create" | "edit" | "delete";
    }
  | {
      kind: "network";
      target: string;
    }
  | {
      kind: "desktop_control";
      target: string;
      intent: string;
    };

export interface ApprovalRequest {
  id: string;
  taskId?: string;
  stepId?: string;
  sessionId?: string;
  adapterId: AgentKind;
  title: string;
  description: string;
  status: ApprovalStatus;
  action: ApprovalAction;
  risks: ApprovalRisk[];
  createdAt: string;
  updatedAt: string;
  decidedAt?: string;
  decisionReason?: string;
  error?: string;
}

export interface WorkspaceLock {
  holder?: WorkspaceLockHolder;
  queue: WorkspaceLockHolder[];
}

export interface WorkspaceLockHolder {
  id: string;
  approvalId: string;
  sessionId?: string;
  adapterId: AgentKind;
  label: string;
  reason: string;
  status: "held" | "queued" | "released";
  requestedAt: string;
  acquiredAt?: string;
  releasedAt?: string;
}

export type SessionEventLevel = "info" | "stdout" | "stderr" | "warning" | "error" | "success";

export interface SessionEvent {
  id: string;
  sessionId: string;
  adapterId: AgentKind;
  level: SessionEventLevel;
  message: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

export type ControlEventType =
  | "task.created"
  | "task.updated"
  | "session.created"
  | "session.updated"
  | "session.event"
  | "approval.created"
  | "approval.updated"
  | "lock.updated"
  | "adapter.updated"
  | "system.ready";

export interface ControlEvent {
  id: string;
  type: ControlEventType;
  createdAt: string;
  payload: unknown;
}

export interface AppState {
  adapters: AdapterStatus[];
  tasks: Task[];
  sessions: AgentSession[];
  approvals: ApprovalRequest[];
  workspaceLock: WorkspaceLock;
  events: ControlEvent[];
  liveAgentsEnabled: boolean;
  server: {
    startedAt: string;
    host: string;
    port: number;
  };
}

export interface CreateTaskRequest {
  title?: string;
  prompt: string;
}

export interface SendMessageRequest {
  text: string;
}

export interface DenyApprovalRequest {
  reason?: string;
}

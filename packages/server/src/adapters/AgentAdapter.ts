import type {
  AdapterStatus,
  AgentKind,
  AgentLimitStatus,
  AgentProfile,
  AgentSession,
  AgentMessageRole,
  ApprovalAction,
  EntityStatus,
  MessageMode,
  SessionArtifact,
  SessionEventLevel,
  ToolCallRecord,
} from "@acs/shared";

export interface AdapterRunCallbacks {
  onEvent(level: SessionEventLevel, message: string, metadata?: Record<string, unknown>): void;
  onMessage(role: AgentMessageRole, content: string, providerItemId?: string): void;
  onArtifact(artifact: Omit<SessionArtifact, "id" | "sessionId" | "projectId" | "taskId" | "stepId" | "adapterId" | "createdAt">): void;
  onToolCall(toolCall: Omit<ToolCallRecord, "id" | "sessionId" | "projectId" | "createdAt" | "updatedAt">): void;
  onExternalSessionId(externalSessionId: string): void;
  requestApproval(input: { title: string; description: string; action: ApprovalAction }): Promise<boolean>;
  onStatus(status: EntityStatus): void;
}

export interface AgentAdapter {
  readonly id: AgentKind;
  readonly label: string;
  detect(): Promise<AdapterStatus>;
  checkLimits(): Promise<AgentLimitStatus>;
  startSession(input: {
    session: AgentSession;
    prompt: string;
    cwd: string;
    profile?: AgentProfile;
    mode?: MessageMode;
    liveAgentsEnabled: boolean;
    callbacks: AdapterRunCallbacks;
  }): Promise<void>;
  sendMessage(input: {
    session: AgentSession;
    text: string;
    cwd: string;
    profile?: AgentProfile;
    mode?: MessageMode;
    liveAgentsEnabled: boolean;
    callbacks: AdapterRunCallbacks;
  }): Promise<void>;
  interrupt(sessionId: string): Promise<boolean>;
  dispose?(): Promise<void>;
}

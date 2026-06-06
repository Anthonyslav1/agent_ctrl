import type { AdapterStatus, AgentKind, AgentSession, EntityStatus, SessionEventLevel } from "@acs/shared";

export interface AdapterRunCallbacks {
  onEvent(level: SessionEventLevel, message: string, metadata?: Record<string, unknown>): void;
  onStatus(status: EntityStatus): void;
}

export interface AgentAdapter {
  readonly id: AgentKind;
  readonly label: string;
  detect(): Promise<AdapterStatus>;
  startSession(input: {
    session: AgentSession;
    prompt: string;
    cwd: string;
    liveAgentsEnabled: boolean;
    callbacks: AdapterRunCallbacks;
  }): Promise<void>;
  sendMessage(input: {
    session: AgentSession;
    text: string;
    cwd: string;
    liveAgentsEnabled: boolean;
    callbacks: AdapterRunCallbacks;
  }): Promise<void>;
  interrupt(sessionId: string): Promise<boolean>;
}

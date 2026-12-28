import type { AgentKind, AgentProfileId, WorkspaceLock, WorkspaceLockHolder } from "@acs/shared";
import { id, now } from "../utils.js";

export interface LockRequestInput {
  approvalId: string;
  adapterId: AgentKind;
  profileId?: AgentProfileId;
  label: string;
  reason: string;
  sessionId?: string;
}

export interface LockRequestResult {
  holder: WorkspaceLockHolder;
  workspaceLock: WorkspaceLock;
}

export class WorkspaceLockManager {
  constructor(private workspaceLock: WorkspaceLock = { queue: [] }) {}

  snapshot(): WorkspaceLock {
    return structuredClone(this.workspaceLock);
  }

  restore(workspaceLock: WorkspaceLock): void {
    this.workspaceLock = structuredClone(workspaceLock);
  }

  request(input: LockRequestInput): LockRequestResult {
    const holder: WorkspaceLockHolder = {
      id: id("lock"),
      approvalId: input.approvalId,
      adapterId: input.adapterId,
      profileId: input.profileId,
      sessionId: input.sessionId,
      label: input.label,
      reason: input.reason,
      status: this.workspaceLock.holder ? "queued" : "held",
      requestedAt: now(),
      acquiredAt: this.workspaceLock.holder ? undefined : now(),
    };

    if (this.workspaceLock.holder) {
      this.workspaceLock.queue.push(holder);
    } else {
      this.workspaceLock.holder = holder;
    }

    return {
      holder,
      workspaceLock: this.snapshot(),
    };
  }

  releaseByApproval(approvalId: string): {
    workspaceLock: WorkspaceLock;
    released?: WorkspaceLockHolder;
    acquired?: WorkspaceLockHolder;
  } {
    let released: WorkspaceLockHolder | undefined;
    const current = this.workspaceLock.holder;

    if (current?.approvalId === approvalId) {
      released = {
        ...current,
        status: "released",
        releasedAt: now(),
      };

      const next = this.workspaceLock.queue.shift();
      this.workspaceLock.holder = next
        ? {
            ...next,
            status: "held",
            acquiredAt: now(),
          }
        : undefined;

      return {
        workspaceLock: this.snapshot(),
        released,
        acquired: this.workspaceLock.holder,
      };
    }

    const nextQueue = this.workspaceLock.queue.filter((queued) => {
      if (queued.approvalId === approvalId) {
        released = {
          ...queued,
          status: "released",
          releasedAt: now(),
        };
        return false;
      }

      return true;
    });

    this.workspaceLock.queue = nextQueue;
    return {
      workspaceLock: this.snapshot(),
      released,
    };
  }
}

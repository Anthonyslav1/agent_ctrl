import { describe, expect, it } from "vitest";
import { WorkspaceLockManager } from "../locks/WorkspaceLockManager.js";

describe("WorkspaceLockManager", () => {
  it("allows one writer and queues the next writer", () => {
    const manager = new WorkspaceLockManager();
    const first = manager.request({
      approvalId: "approval-a",
      adapterId: "codex",
      label: "Codex write",
      reason: "Implement change",
    });
    const second = manager.request({
      approvalId: "approval-b",
      adapterId: "claude",
      label: "Claude write",
      reason: "Apply follow-up",
    });

    expect(first.holder.status).toBe("held");
    expect(second.holder.status).toBe("queued");
    expect(second.workspaceLock.queue).toHaveLength(1);

    const release = manager.releaseByApproval("approval-a");

    expect(release.released?.status).toBe("released");
    expect(release.acquired?.approvalId).toBe("approval-b");
    expect(release.workspaceLock.holder?.status).toBe("held");
    expect(release.workspaceLock.queue).toHaveLength(0);
  });
});

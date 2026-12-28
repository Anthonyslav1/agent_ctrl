import type { AppState, ApprovalRequest } from "@acs/shared";

const timestamp = "2026-01-15T10:00:00.000Z";

export class DemoRuntime {
  private state?: AppState;

  start(base: AppState): AppState {
    this.state = createDemoState(base);
    return this.snapshot();
  }

  reset(base: AppState): AppState {
    return this.start(base);
  }

  active(): boolean {
    return Boolean(this.state);
  }

  snapshot(): AppState {
    if (!this.state) throw new Error("Demo is not running.");
    return structuredClone(this.state);
  }

  decideApproval(approvalId: string, approved: boolean): ApprovalRequest | undefined {
    if (!this.state) return undefined;
    const approval = this.state.approvals.find((candidate) => candidate.id === approvalId);
    if (!approval || approval.status !== "pending") return undefined;
    approval.status = approved ? "completed" : "denied";
    approval.decidedAt = new Date().toISOString();
    approval.updatedAt = approval.decidedAt;
    const task = this.state.tasks.find((candidate) => candidate.id === approval.taskId);
    const session = this.state.sessions.find((candidate) => candidate.id === approval.sessionId);
    if (approved && task && session) {
      task.status = "completed";
      task.updatedAt = approval.updatedAt;
      session.status = "completed";
      session.updatedAt = approval.updatedAt;
      session.messages?.push({
        id: "demo_msg_done",
        sessionId: session.id,
        projectId: session.projectId,
        adapterId: "codex",
        profileId: "codex/default",
        role: "assistant",
        content: "The change is complete. I updated the welcome heading and checked the page at desktop and mobile sizes.",
        createdAt: approval.updatedAt,
      });
      session.artifacts?.push({
        id: "demo_artifact",
        sessionId: session.id,
        projectId: session.projectId,
        taskId: task.id,
        adapterId: "codex",
        type: "file_change",
        title: "Updated src/App.tsx",
        path: "src/App.tsx",
        diff: "@@ -8,1 +8,1 @@\n-<h1>Welcome</h1>\n+<h1>Welcome back</h1>",
        summary: "Changed the main heading.",
        confidence: "provider",
        createdAt: approval.updatedAt,
      });
    } else if (task && session) {
      task.status = "interrupted";
      session.status = "interrupted";
    }
    return structuredClone(approval);
  }

  stop(): void {
    this.state = undefined;
  }
}

function createDemoState(base: AppState): AppState {
  const projectId = "demo_project";
  const taskId = "demo_task";
  const sessionId = "demo_session";
  const approvalId = "demo_approval";
  const codex = base.agentProfiles.find((profile) => profile.adapterId === "codex");
  const antigravity = base.agentProfiles.find((profile) => profile.adapterId === "antigravity");
  const profiles = [codex, antigravity].filter(Boolean).map((profile) => ({
    ...profile!,
    health: "ready" as const,
    authStatus: "authenticated" as const,
    enabled: true,
    limits: {
      ...profile!.limits,
      source: "provider" as const,
      level: "ok" as const,
      provider: profile!.adapterId === "codex" ? {
        primary: { name: "primary" as const, usedPercent: 28, remainingPercent: 72, windowDurationMins: 300 },
        secondary: { name: "secondary" as const, usedPercent: 14, remainingPercent: 86, windowDurationMins: 10080 },
      } : undefined,
      latestReadUnanswered: undefined, configuredIgnored: undefined, configIssue: undefined, resetAt: undefined, window: undefined,
      remainingPercent: profile!.adapterId === "codex" ? 72 : 91,
      usedPercent: profile!.adapterId === "codex" ? 28 : 9,
      message: "Demo usage",
      lastCheckedAt: timestamp,
    },
  }));

  return {
    projects: [{
      id: projectId,
      name: "Sample website",
      rootPath: "Demo only - no files are touched",
      primaryAgentProfileId: "codex/default",
      orchestration: {
        primaryAuthority: "preview_first",
        leadMode: "judge_mostly",
        maxWorkerCount: 2,
        schedulingMode: "staged_saver",
        optimizationMode: "quota_saver",
        workerProfileIds: ["codex/default", "antigravity/default"],
      },
      status: "active",
      createdAt: timestamp,
      updatedAt: timestamp,
    }],
    activeProjectId: projectId,
    agentProfiles: profiles,
    skillDefinitions: [],
    taskPreviews: [],
    adapters: base.adapters,
    tasks: [{
      id: taskId,
      projectId,
      title: "Improve the welcome heading",
      prompt: "Change the welcome heading to say Welcome back, then check the page.",
      status: "awaiting_approval",
      supervisorId: "demo",
      steps: [],
      createdAt: timestamp,
      updatedAt: timestamp,
      lastActivityAt: timestamp,
      recoveryCount: 0,
    }],
    sessions: [{
      id: sessionId,
      projectId,
      profileId: "codex/default",
      adapterId: "codex",
      taskId,
      title: "Update the heading",
      status: "awaiting_approval",
      transcript: [],
      messages: [
        {
          id: "demo_msg_operator",
          sessionId,
          projectId,
          adapterId: "codex",
          role: "operator",
          content: "Change the welcome heading to say Welcome back, then check the page.",
          createdAt: timestamp,
        },
        {
          id: "demo_msg_agent",
          sessionId,
          projectId,
          adapterId: "codex",
          profileId: "codex/default",
          role: "assistant",
          content: "I found the heading in src/App.tsx. I am ready to make the one-line change.",
          createdAt: "2026-01-15T10:00:04.000Z",
        },
      ],
      toolCalls: [],
      artifacts: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    }],
    approvals: [{
      id: approvalId,
      projectId,
      taskId,
      sessionId,
      adapterId: "codex",
      profileId: "codex/default",
      title: "Change the welcome heading",
      description: "Codex wants to edit src/App.tsx.",
      status: "pending",
      action: {
        kind: "file_write",
        path: "src/App.tsx",
        operation: "edit",
      },
      risks: ["workspace-write"],
      createdAt: "2026-01-15T10:00:05.000Z",
      updatedAt: "2026-01-15T10:00:05.000Z",
    }],
    handoverRecords: [],
    decisionRecords: [],
    workspaceLock: { projectId, queue: [] },
    projectLocks: { [projectId]: { projectId, queue: [] } },
    events: [],
    liveAgentsEnabled: false,
    providerDiagnostics: profiles.map((profile) => ({
      adapterId: profile.adapterId,
      label: profile.label,
      status: "ready" as const,
      summary: "Ready in Demo",
      primaryAction: "recheck" as const,
      checkedAt: timestamp,
    })),
    appVersion: base.appVersion,
    globalSettings: {
      ...base.globalSettings,
      appMode: "demo",
      onboarding: { version: 1, status: "completed", currentStep: "finish", completedAt: timestamp },
    },
    server: base.server,
  };
}

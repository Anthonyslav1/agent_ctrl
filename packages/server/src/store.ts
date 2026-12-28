import { mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import type {
  AdapterStatus,
  AgentProfile,
  AgentSession,
  AppState,
  ApprovalRequest,
  ControlEvent,
  DecisionRecord,
  GlobalSettings,
  HandoverRecord,
  ProviderDiagnostic,
  Project,
  SkillDefinition,
  Task,
  TaskPreview,
  WorkspaceLock,
} from "@acs/shared";
import { normalizeOrchestrationPolicy } from "./orchestration/policy.js";
import { DEFAULT_PRIMARY_PROFILE_ID } from "./profiles.js";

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
  cwd: string;
  host: string;
  port: number;
  liveAgentsEnabled: boolean;
  appVersion?: string;
}

export class StateStore {
  private constructor(
    private readonly db: DatabaseSyncLike,
    private state: AppState,
    private readonly forcedLiveAgentsEnabled: boolean,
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

    migrateState(state, options);
    state.server = {
      ...state.server,
      host: options.host,
      port: options.port,
    };

    const store = new StateStore(db, state, options.liveAgentsEnabled);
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

  setProviderDiagnostics(providerDiagnostics: ProviderDiagnostic[]): AppState {
    this.state.providerDiagnostics = providerDiagnostics;
    this.persist();
    return this.snapshot();
  }

  updateGlobalSettings(update: (settings: GlobalSettings) => GlobalSettings): AppState {
    this.state.globalSettings = update(structuredClone(this.state.globalSettings));
    this.state.liveAgentsEnabled = this.forcedLiveAgentsEnabled || this.state.globalSettings.liveExecutionEnabled;
    this.persist();
    return this.snapshot();
  }

  setProjects(projects: Project[]): AppState {
    this.state.projects = projects;
    this.persist();
    return this.snapshot();
  }

  upsertProject(project: Project): Project {
    const index = this.state.projects.findIndex((existing) => existing.id === project.id);
    if (index >= 0) {
      this.state.projects[index] = project;
    } else {
      this.state.projects.unshift(project);
    }

    this.state.projectLocks[project.id] ??= {
      projectId: project.id,
      queue: [],
    };
    this.persist();
    return project;
  }

  updateProject(projectId: string, update: (project: Project) => Project): Project | undefined {
    const project = this.state.projects.find((candidate) => candidate.id === projectId);
    if (!project) {
      return undefined;
    }

    return this.upsertProject(update(structuredClone(project)));
  }

  setActiveProject(projectId: string): AppState {
    this.state.activeProjectId = projectId;
    this.state.globalSettings.defaultProjectId = projectId;
    this.persist();
    return this.snapshot();
  }

  setAgentProfiles(agentProfiles: AgentProfile[]): AppState {
    this.state.agentProfiles = agentProfiles;
    this.persist();
    return this.snapshot();
  }

  upsertAgentProfile(profile: AgentProfile): AgentProfile {
    const index = this.state.agentProfiles.findIndex((existing) => existing.id === profile.id);
    if (index >= 0) {
      this.state.agentProfiles[index] = profile;
    } else {
      this.state.agentProfiles.unshift(profile);
    }

    this.persist();
    return profile;
  }

  updateAgentProfile(profileId: string, update: (profile: AgentProfile) => AgentProfile): AgentProfile | undefined {
    const profile = this.state.agentProfiles.find((candidate) => candidate.id === profileId);
    if (!profile) {
      return undefined;
    }

    return this.upsertAgentProfile(update(structuredClone(profile)));
  }

  setSkillDefinitions(skillDefinitions: SkillDefinition[]): AppState {
    this.state.skillDefinitions = skillDefinitions;
    this.persist();
    return this.snapshot();
  }

  upsertTaskPreview(taskPreview: TaskPreview): TaskPreview {
    const index = this.state.taskPreviews.findIndex((existing) => existing.id === taskPreview.id);
    if (index >= 0) {
      this.state.taskPreviews[index] = taskPreview;
    } else {
      this.state.taskPreviews.unshift(taskPreview);
    }

    this.persist();
    return taskPreview;
  }

  updateTaskPreview(
    previewId: string,
    update: (taskPreview: TaskPreview) => TaskPreview,
  ): TaskPreview | undefined {
    const taskPreview = this.state.taskPreviews.find((candidate) => candidate.id === previewId);
    if (!taskPreview) {
      return undefined;
    }

    return this.upsertTaskPreview(update(structuredClone(taskPreview)));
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

  deleteTaskRecords(taskId: string): boolean {
    if (!this.state.tasks.some((task) => task.id === taskId)) return false;
    const sessionIds = new Set(this.state.sessions.filter((session) => session.taskId === taskId).map((session) => session.id));
    this.state.tasks = this.state.tasks.filter((task) => task.id !== taskId);
    this.state.sessions = this.state.sessions.filter((session) => session.taskId !== taskId);
    this.state.approvals = this.state.approvals.filter((approval) => approval.taskId !== taskId);
    this.state.handoverRecords = this.state.handoverRecords.filter((handover) => handover.taskId !== taskId);
    this.state.decisionRecords = this.state.decisionRecords.filter((decision) => decision.taskId !== taskId);
    this.state.taskPreviews = this.state.taskPreviews.filter((preview) => preview.approvedTaskId !== taskId);
    this.state.events = this.state.events.filter((event) => {
      const payload = event.payload as { taskId?: string; sessionId?: string } | undefined;
      return payload?.taskId !== taskId && (!payload?.sessionId || !sessionIds.has(payload.sessionId));
    });
    this.persist();
    return true;
  }

  replaceState(state: AppState): AppState {
    this.state = structuredClone(state);
    this.persist();
    return this.snapshot();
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

  upsertHandover(handover: HandoverRecord): HandoverRecord {
    const index = this.state.handoverRecords.findIndex((existing) => existing.id === handover.id);
    if (index >= 0) {
      this.state.handoverRecords[index] = handover;
    } else {
      this.state.handoverRecords.unshift(handover);
    }

    this.persist();
    return handover;
  }

  updateHandover(
    handoverId: string,
    update: (handover: HandoverRecord) => HandoverRecord,
  ): HandoverRecord | undefined {
    const handover = this.state.handoverRecords.find((candidate) => candidate.id === handoverId);
    if (!handover) {
      return undefined;
    }

    return this.upsertHandover(update(structuredClone(handover)));
  }

  appendDecision(decision: DecisionRecord): DecisionRecord {
    this.state.decisionRecords.unshift(decision);
    this.persist();
    return decision;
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
    if (workspaceLock.projectId) {
      this.state.projectLocks[workspaceLock.projectId] = workspaceLock;
    }
    this.persist();
    return structuredClone(workspaceLock);
  }

  setProjectLock(projectId: string, workspaceLock: WorkspaceLock): WorkspaceLock {
    const lock = {
      ...workspaceLock,
      projectId,
    };
    this.state.projectLocks[projectId] = lock;
    if (this.state.activeProjectId === projectId) {
      this.state.workspaceLock = lock;
    }
    this.persist();
    return structuredClone(lock);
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
    projects: [],
    agentProfiles: [],
    skillDefinitions: [],
    taskPreviews: [],
    adapters: [],
    tasks: [],
    sessions: [],
    approvals: [],
    handoverRecords: [],
    decisionRecords: [],
    workspaceLock: {
      queue: [],
    },
    projectLocks: {},
    events: [],
    liveAgentsEnabled,
    providerDiagnostics: [],
    appVersion: "0.1.0",
    globalSettings: {
      defaultPrimaryAgentProfileId: DEFAULT_PRIMARY_PROFILE_ID,
      skillRoots: [],
      liveExecutionEnabled: liveAgentsEnabled,
      appMode: "workspace",
      onboarding: {
        version: 1,
        status: "pending",
        currentStep: "welcome",
      },
    },
    server: {
      startedAt: new Date().toISOString(),
      host,
      port,
    },
  };
}

function migrateState(state: AppState, options: StoreOptions): void {
  const hadExistingProjects = Array.isArray(state.projects) && state.projects.length > 0;
  state.handoverRecords ??= [];
  state.decisionRecords ??= [];
  state.projects ??= [];
  state.agentProfiles ??= [];
  state.skillDefinitions ??= [];
  state.taskPreviews ??= [];
  state.projectLocks ??= {};
  state.globalSettings ??= {
    defaultPrimaryAgentProfileId: DEFAULT_PRIMARY_PROFILE_ID,
    skillRoots: [],
    liveExecutionEnabled: options.liveAgentsEnabled,
    appMode: "workspace",
    onboarding: {
      version: 1,
      status: "pending",
      currentStep: "welcome",
    },
  };
  state.globalSettings.defaultPrimaryAgentProfileId ??= DEFAULT_PRIMARY_PROFILE_ID;
  state.globalSettings.skillRoots ??= [];
  state.globalSettings.liveExecutionEnabled ??= options.liveAgentsEnabled;
  state.globalSettings.appMode ??= "workspace";
  state.globalSettings.onboarding ??= {
    version: 1,
    status: hadExistingProjects ? "completed" : "pending",
    currentStep: hadExistingProjects ? "finish" : "welcome",
    completedAt: hadExistingProjects ? new Date().toISOString() : undefined,
  };
  state.providerDiagnostics ??= [];
  state.appVersion = options.appVersion ?? state.appVersion ?? "0.1.0";
  state.liveAgentsEnabled = options.liveAgentsEnabled || state.globalSettings.liveExecutionEnabled;

  if (state.projects.length === 0) {
    const timestamp = new Date().toISOString();
    const project: Project = {
      id: "proj_default",
      name: basename(options.cwd) || "Default Project",
      rootPath: options.cwd,
      primaryAgentProfileId: state.globalSettings.defaultPrimaryAgentProfileId,
      orchestration: normalizeOrchestrationPolicy(undefined),
      status: "active",
      configSource: "global",
      lastOpenedAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    state.projects = [project];
    state.activeProjectId = project.id;
    state.globalSettings.defaultProjectId = project.id;
  }

  const activeProject = state.projects.find((project) => project.id === state.activeProjectId) ?? state.projects[0];
  state.activeProjectId = activeProject.id;
  state.globalSettings.defaultProjectId ??= activeProject.id;

  state.projects = state.projects.map((project) => ({
    ...project,
    orchestration: normalizeOrchestrationPolicy(project.orchestration),
  }));

  for (const project of state.projects) {
    state.projectLocks[project.id] ??= {
      projectId: project.id,
      queue: [],
    };
  }

  const defaultProjectId = activeProject.id;
  state.tasks = state.tasks.map((task) => ({
    ...task,
    projectId: task.projectId ?? defaultProjectId,
    attachedSkillIds: task.attachedSkillIds ?? [],
    lastActivityAt: task.lastActivityAt ?? task.updatedAt,
    recoveryCount: task.recoveryCount ?? 0,
    steps: task.steps.map((step) => ({
      ...step,
      projectId: step.projectId ?? task.projectId ?? defaultProjectId,
      attachedSkillIds: step.attachedSkillIds ?? [],
    })),
  }));
  state.sessions = state.sessions.map((session) => ({
    ...session,
    projectId:
      session.projectId ??
      (session.taskId ? state.tasks.find((task) => task.id === session.taskId)?.projectId ?? defaultProjectId : defaultProjectId),
    messages:
      session.messages ??
      session.transcript.map((event) => ({
        id: `msg_${event.id}`,
        sessionId: session.id,
        projectId: event.projectId ?? session.projectId ?? defaultProjectId,
        adapterId: session.adapterId,
        profileId: session.profileId,
        role: event.level === "stdout" || event.level === "success" ? ("assistant" as const) : ("system" as const),
        content: event.message,
        createdAt: event.createdAt,
      })),
    toolCalls: session.toolCalls ?? [],
    artifacts: session.artifacts ?? [],
  }));
  state.approvals = state.approvals.map((approval) => ({
    ...approval,
    projectId:
      approval.projectId ??
      (approval.taskId ? state.tasks.find((task) => task.id === approval.taskId)?.projectId ?? defaultProjectId : defaultProjectId),
  }));
  state.handoverRecords = state.handoverRecords.map((handover) => ({
    ...handover,
    projectId:
      handover.projectId ?? state.tasks.find((task) => task.id === handover.taskId)?.projectId ?? defaultProjectId,
  }));
  state.decisionRecords = state.decisionRecords.map((decision) => ({
    ...decision,
    projectId:
      decision.projectId ??
      (decision.taskId ? state.tasks.find((task) => task.id === decision.taskId)?.projectId ?? defaultProjectId : decision.projectId),
  }));
  state.workspaceLock = {
    projectId: activeProject.id,
    ...(state.projectLocks[activeProject.id] ?? state.workspaceLock ?? { queue: [] }),
  };
  state.projectLocks[activeProject.id] = state.workspaceLock;
}

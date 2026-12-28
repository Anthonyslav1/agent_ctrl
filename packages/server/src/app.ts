import express, { type ErrorRequestHandler } from "express";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { WebSocketServer } from "ws";
import type {
  AgentKind,
  AgentLimitStatus,
  AgentMessage,
  AgentProfile,
  AgentProfileId,
  AgentSession,
  AdapterStatus,
  ApprovalRequest,
  AppState,
  BackupEnvelope,
  ControlEvent,
  DecisionActor,
  DecisionCategory,
  DecisionRecord,
  DelegationPlan,
  EntityStatus,
  HandoverRecord,
  HandoverTrigger,
  LeadVerdict,
  MessageMode,
  ProviderConnectionAction,
  ProviderDiagnostic,
  Project,
  SessionEvent,
  SessionArtifact,
  SkillDefinition,
  Task,
  TaskPreview,
  TaskPreviewStep,
  TaskStep,
  WorkerAssignment,
  WorkerResult,
  ToolCallRecord,
  UpdateSettingsRequest,
} from "@acs/shared";
import { HANDOVER_RESERVE } from "@acs/shared";
import { classifyApprovalAction, requiresWorkspaceLock } from "./approvals/classifier.js";
import type { CodexExtraPool } from "./codexExtra.js";
import { CodexAccounts, nextAccounts, slotOf, withAccountProfiles, type AccountAdapter } from "./codexAccounts.js";
import { createAdapters } from "./adapters/createAdapters.js";
import type { AgentAdapter } from "./adapters/AgentAdapter.js";
import { listOllamaModels } from "./adapters/OllamaAgentAdapter.js";
import { EventBus } from "./events.js";
import { DemoRuntime } from "./demo.js";
import { buildHandoverRecord, formatPromptWithHandover } from "./handovers.js";
import { atReserve, quotaWindow, replacement } from "./limits/autoHandover.js";
import { isLimitWarning, limitWarningKey, resolveLimitStatus } from "./limits/limitStatus.js";
import { probeProviderLimitSignal, type LimitReader } from "./limits/providerProbes.js";
import { PLAN_FRESH_FOR_MS, USAGE_FRESH_FOR_MS, USAGE_REFRESH_INTERVAL_MS } from "./limits/freshness.js";
import { checkAssignment, head, prepareWorktrees, verifyCheckout, worktreePlan } from "./worktrees.js";
import { WorkspaceLockManager } from "./locks/WorkspaceLockManager.js";
import { normalizeOrchestrationPolicy } from "./orchestration/policy.js";
import { createAgentProfile, syncProfilesWithAdapters } from "./profiles.js";
import { discoverSkills } from "./skills.js";
import { RuleBasedSupervisorProvider } from "./supervisor/ruleBasedSupervisor.js";
import { StateStore } from "./store.js";
import { AuditLog } from "./audit.js";
import { loadPolicy } from "./policy.js";
import { UpdateChecker } from "./updateCheck.js";
import { observeWorkspaceChanges, snapshotWorkspace, type WorkspaceSnapshot } from "./workspaceChanges.js";
import { assertNonEmptyString, compactTitle, id, InputError, isRecord, now } from "./utils.js";

export interface ControlServerOptions {
  cwd?: string;
  port?: number;
  dataDir?: string;
  webDistPath?: string;
  appVersion?: string;
  /** Where the organization policy file is read from. Defaults to the machine-wide location. */
  policyPath?: string;
  /** When set, every API request and the event socket must carry this secret. The desktop shell sets one per launch. */
  sessionToken?: string;
  /** Pages on other local addresses that may call the API, such as the development server's page. None by default. */
  allowedOrigins?: string[];
  adapterStatuses?: AdapterStatus[];
  /** Stands in for the built-in adapter of an agent. Tests use it to play a provider without starting one. */
  adapters?: Partial<Record<AgentKind, AgentAdapter>>;
  /** Stands in for the read of an agent's usage figures. Tests use it to count reads and to change the answer. */
  usageReader?: LimitReader;
  codexExtra?: CodexExtraPool;
  /** Stand-ins for isolated Codex accounts in tests. */
  codexAccountFactory?: (slot: number) => AccountAdapter;
  /** How often usage figures are read again while a cockpit is connected. Two minutes by default. */
  usageRefreshIntervalMs?: number;
  worktreeRoot?: string;
  /**
   * Turns on the daily check for a newer version. The programs that run the app for a person turn it on.
   * It is off otherwise, so a test or a script that embeds the service contacts nothing.
   */
  checkForUpdates?: boolean;
  /** The address the check asks. Defaults to `AGENT_CONTROL_UPDATE_URL`, then to the project's release feed. */
  updateUrl?: string;
  /**
   * Stands in for the setting that lets a script start a plan in one request. Test servers set it.
   * The organization policy still applies.
   */
  allowScriptedPlanStart?: boolean;
  folderSelector?: () => Promise<string | undefined>;
  providerActionHandler?: (
    adapterId: AgentKind,
    action: ProviderConnectionAction,
  ) => Promise<{ launched: boolean; instructions?: string }>;
}

export async function createControlServer(options: ControlServerOptions = {}) {
  const host = "127.0.0.1";
  const port = options.port ?? Number(process.env.PORT ?? 4317);
  const cwd = options.cwd ?? process.cwd();
  const dataDir = resolve(options.dataDir ?? process.env.AGENT_CONTROL_DATA_DIR ?? resolve(cwd, "data"));
  const policy = loadPolicy(options.policyPath);
  const audit = new AuditLog(resolve(dataDir, "audit", "audit.jsonl"));
  const sessionToken = options.sessionToken ?? process.env.AGENT_CONTROL_SESSION_TOKEN;
  // Agents are started with this process's environment. The secret is taken out of it, so that an agent
  // cannot read the secret and then answer its own requests through the API.
  delete process.env.AGENT_CONTROL_SESSION_TOKEN;
  // A page on another local address may call the API only when it is named: the development server names
  // its own page. Nothing is accepted by default, and nothing at all once a session secret is set.
  const extraOrigins = sessionToken
    ? []
    : (options.allowedOrigins ?? (process.env.AGENT_CONTROL_ALLOWED_ORIGINS ?? "").split(",")).map((origin) => origin.trim()).filter(Boolean);
  const forcedLiveAgentsEnabled = process.env.AGENT_CONTROL_LIVE_AGENTS === "1" && !policy.summary.liveExecutionBlocked;
  const providerProbesEnabled = process.env.AGENT_CONTROL_PROVIDER_PROBES !== "0";
  const readUsage: LimitReader | undefined = options.usageReader ?? (providerProbesEnabled ? probeProviderLimitSignal : undefined);
  const usageRefreshIntervalMs = options.usageRefreshIntervalMs ?? USAGE_REFRESH_INTERVAL_MS;
  const store = await StateStore.open({
    dbPath: resolve(dataDir, "control-plane.sqlite"),
    cwd,
    host,
    port,
    liveAgentsEnabled: forcedLiveAgentsEnabled,
    appVersion: options.appVersion,
  });
  store.setProjects(store.snapshot().projects.map((project) => ({
    ...project,
    status: project.status === "archived" ? "archived" : project.worktree?.simulated || existsSync(project.rootPath) ? "active" : "missing",
  })));
  if (policy.summary.liveExecutionBlocked && store.snapshot().globalSettings.liveExecutionEnabled) {
    store.updateGlobalSettings((settings) => ({ ...settings, liveExecutionEnabled: false }));
  }
  audit.append({
    actor: "system",
    action: "Service started",
    category: "session",
    detail: policy.summary.managed ? "An organization policy is in force." : "No organization policy is in force.",
  });
  const bus = new EventBus();
  const adapters: Record<AgentKind, AgentAdapter> = { ...createAdapters(), ...options.adapters };
  const managed = options.codexExtra;
  if (managed) adapters.codex = managed.client(1);
  const accountSlots = (state: AppState) => managed
    ? managed.profiles.slice(1).map((_, i) => i + 2)
    : state.globalSettings.codexAccountSlots ?? [];
  for (const adapter of Object.values(adapters)) {
    if (policy.allowsAgent(adapter.id)) continue;
    const refuse = async (): Promise<void> => {
      throw new Error("This agent is turned off by your organization's policy, so it did not run.");
    };
    adapter.startSession = refuse;
    adapter.sendMessage = refuse;
  }
  const accounts = new CodexAccounts(adapters.codex, managed?.client ?? options.codexAccountFactory, () => {
    // Confirm the source and all receivers together when the active account reports a low window.
    if (activeTurns.size && !demo.active()) void refreshAdapters("usage").catch(() => undefined);
  });
  const supervisor = new RuleBasedSupervisorProvider();
  const lockManagers = new Map<string, WorkspaceLockManager>();
  const emittedLimitWarnings = new Map<AgentKind, string>();
  const providerApprovalResolvers = new Map<string, (approved: boolean) => void>();
  // Sessions a person stopped. An agent process that is stopped ends like a failed one, so the stop is remembered here.
  const stoppedByRequest = new Set<string>();
  // Tasks whose recovery is in progress. Recovery saves one continuation for the task, so the stopped turns do not add their own.
  const recoveringTasks = new Set<string>();
  // Requests a person allowed before the step's turn had come. They start when the steps before them have finished.
  const heldForEarlierSteps = new Set<string>();
  type Turn = { mode: MessageMode; quota?: HandoverRecord["quota"]; stop?: Promise<boolean>; advised?: boolean; refused?: boolean };
  const activeTurns = new Map<string, Turn>();
  const demo = new DemoRuntime();
  let lastAdapterRefreshAt = 0;
  // The read of the agents that is running now, if one is. There is never a second one beside it.
  let refreshInFlight: { promise: Promise<AppState>; full: boolean } | undefined;
  let connectedCockpits = 0;
  let usageTimer: ReturnType<typeof setInterval> | undefined;
  const updates = options.checkForUpdates
    ? new UpdateChecker({
        url: options.updateUrl,
        currentVersion: store.snapshot().appVersion,
        recordPath: resolve(dataDir, "update-check.json"),
      })
    : undefined;
  let updateTimer: ReturnType<typeof setInterval> | undefined;
  const app = express();
  const server = createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  server.on("close", () => {
    if (usageTimer) clearInterval(usageTimer);
    usageTimer = undefined;
    if (updateTimer) clearInterval(updateTimer);
    updateTimer = undefined;
    accounts.close();
    for (const adapter of Object.values(adapters)) void adapter.dispose?.();
  });

  app.disable("x-powered-by");
  // Routes answer only to the path as written. Otherwise "/API/state" would reach the handler for "/api/state".
  app.set("case sensitive routing", true);
  app.use(express.json({ limit: "25mb" }));
  app.use((request, response, next) => {
    // Only a plain read of the cockpit's own files goes unchecked. Everything else is an API request, however its path is written.
    const readsPage = (request.method === "GET" || request.method === "HEAD") && !/^\/+api(?:\/|$)/i.test(request.path);
    const problem = requestProblem(request.headers, request.socket.remoteAddress, request.socket.localPort, !readsPage);
    if (problem) {
      response.status(problem.status).json({ error: problem.message, code: problem.code });
      return;
    }
    next();
  });

  // The Demo promises that no agent and no file is used. While it is showing, nothing that would plan or
  // start work on a real project is accepted, whoever asks.
  const startsRealWork = [
    /^\/api\/tasks$/,
    /^\/api\/tasks\/preview$/,
    /^\/api\/tasks\/[^/]+\/replan$/,
    /^\/api\/task-previews\/[^/]+\/approve$/,
    /^\/api\/sessions\/[^/]+\/message$/,
    /^\/api\/handovers\/[^/]+\/continue$/,
  ];
  app.use((request, response, next) => {
    if (request.method === "POST" && demo.active() && startsRealWork.some((pattern) => pattern.test(request.path))) {
      response.status(409).json({
        error: "The Demo is showing, so nothing was started on a real project.",
        code: "DEMO_ACTIVE",
        recoveryAction: "Leave the Demo, then try again.",
      });
      return;
    }
    next();
  });

  /**
   * Decides whether a request may reach the service. The service listens on the loopback
   * address, which every program and every browser tab on the machine can reach, so the
   * address alone is not proof of who is asking.
   */
  function requestProblem(
    headers: IncomingHttpHeaders,
    remoteAddress: string | undefined,
    localPort: number | undefined,
    isApi: boolean,
  ): { status: number; code: string; message: string } | undefined {
    if (!isLoopbackAddress(remoteAddress)) {
      return { status: 403, code: "NOT_LOCAL", message: "Agent Control System is localhost-only." };
    }
    // A page on another site can point its own name at 127.0.0.1. Its name still shows in the Host header.
    if (headers.host && !isLoopbackHostName(headers.host)) {
      return { status: 403, code: "HOST_NOT_ALLOWED", message: "This address is not the local agent_ctrl service." };
    }
    if (!isApi) return undefined;
    const origin = headers.origin;
    if (typeof origin === "string" && origin.length > 0 && !isOwnOrigin(origin, localPort)) {
      return { status: 403, code: "ORIGIN_NOT_ALLOWED", message: "Requests from other pages are not accepted." };
    }
    // A browser leaves the Origin header off some requests. It still says where the request came from:
    // another site, or another page on this machine that was not named above.
    const fetchSite = headers["sec-fetch-site"];
    if (fetchSite === "cross-site" || (fetchSite === "same-site" && !origin)) {
      return { status: 403, code: "ORIGIN_NOT_ALLOWED", message: "Requests from other pages are not accepted." };
    }
    if (sessionToken && !carriesSessionToken(headers)) {
      return { status: 401, code: "SESSION_REQUIRED", message: "This request did not come from the agent_ctrl window." };
    }
    return undefined;
  }

  function isOwnOrigin(origin: string, localPort: number | undefined): boolean {
    if (extraOrigins.includes(origin)) return true;
    try {
      const url = new URL(origin);
      return url.protocol === "http:" && isLoopbackHostName(url.host) && Number(url.port || 80) === localPort;
    } catch {
      return false;
    }
  }

  function carriesSessionToken(headers: IncomingHttpHeaders): boolean {
    const fromHeader = headers["x-agent-ctrl-token"];
    const fromCookie = (headers.cookie ?? "")
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("agent_ctrl_session="))
      ?.slice("agent_ctrl_session=".length);
    return [typeof fromHeader === "string" ? fromHeader : undefined, fromCookie].some((candidate) => {
      if (!candidate || !sessionToken) return false;
      const given = Buffer.from(candidate);
      const expected = Buffer.from(sessionToken);
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
  }

  function publish(type: ControlEvent["type"], payload: unknown, projectId?: string): ControlEvent {
    const event = bus.publish(type, payload, projectId);
    store.appendEvent(event);
    return event;
  }

  function recordDecision(input: {
    projectId?: string;
    taskId?: string;
    sessionId?: string;
    stepId?: string;
    approvalId?: string;
    eventId?: string;
    adapterId?: AgentKind;
    profileId?: AgentProfileId;
    actor: DecisionActor;
    category: DecisionCategory;
    title: string;
    rationale: string;
  }): DecisionRecord {
    const decision: DecisionRecord = {
      id: id("dec"),
      ...input,
      projectId: input.projectId ?? inferProjectId(input),
      createdAt: now(),
    };
    store.appendDecision(decision);
    // The Demo keeps its practice decisions in a state of its own and never calls this. A decision that
    // arrives here was made on a real project, so it is audited even while the Demo is showing.
    audit.append({
      actor: decision.actor,
      action: decision.title,
      category: decision.category,
      projectId: decision.projectId,
      taskId: decision.taskId,
      detail: decision.rationale,
    });
    publish("decision.created", decision, decision.projectId);
    return decision;
  }

  function activeProject(): Project {
    const state = store.snapshot();
    const project = state.projects.find((candidate) => candidate.id === state.activeProjectId) ?? state.projects[0];
    if (!project) {
      throw new Error("No project is registered.");
    }

    return project;
  }

  function projectForId(projectId?: string): Project {
    const state = store.snapshot();
    const resolvedId = projectId ?? state.activeProjectId;
    const project = state.projects.find((candidate) => candidate.id === resolvedId) ?? (projectId ? undefined : state.projects[0]);
    if (!project) {
      throw new InputError("projectId is required");
    }

    return project;
  }

  function projectRoot(projectId?: string): string {
    return projectForId(projectId).rootPath;
  }

  function profileForId(profileId?: AgentProfileId): AgentProfile | undefined {
    return profileId ? store.snapshot().agentProfiles.find((profile) => profile.id === profileId) : undefined;
  }

  function lockManagerForProject(projectId: string): WorkspaceLockManager {
    const existing = lockManagers.get(projectId);
    if (existing) {
      return existing;
    }

    const manager = new WorkspaceLockManager(
      store.snapshot().projectLocks[projectId] ?? {
        projectId,
        queue: [],
      },
    );
    lockManagers.set(projectId, manager);
    return manager;
  }

  function persistProjectLock(projectId: string, manager: WorkspaceLockManager) {
    const lock = store.setProjectLock(projectId, manager.snapshot());
    publish("lock.updated", lock, projectId);
    return lock;
  }

  function reconcileRuntimeStateAfterRestart(): string[] {
    const approvalsToResume: string[] = [];

    for (const [projectId] of Object.entries(store.snapshot().projectLocks)) {
      const manager = lockManagerForProject(projectId);
      let holder = manager.snapshot().holder;

      while (holder) {
        const state = store.snapshot();
        const approval = state.approvals.find((candidate) => candidate.id === holder?.approvalId);

        if (approval?.status === "approved") {
          approvalsToResume.push(approval.id);
          break;
        }

        if (approval?.status === "executing") {
          const error = "Agent execution stopped because the control server restarted.";
          store.updateApproval(approval.id, (candidate) => ({
            ...candidate,
            status: "failed",
            error,
            updatedAt: now(),
          }));

          const session = approval.sessionId
            ? state.sessions.find((candidate) => candidate.id === approval.sessionId)
            : undefined;
          if (session && (session.status === "running" || session.status === "planning")) {
            const interrupted = store.updateSession(session.id, (candidate) => ({
              ...candidate,
              status: "interrupted",
              updatedAt: now(),
            }));
            if (session.taskId && session.stepId) {
              setStepStatus(session.taskId, session.stepId, "interrupted", error);
            }
            if (interrupted) {
              createHandoverForSession(interrupted, "interruption", error);
            }
          }

          recordDecision({
            projectId,
            taskId: approval.taskId,
            sessionId: approval.sessionId,
            stepId: approval.stepId,
            approvalId: approval.id,
            adapterId: approval.adapterId,
            profileId: approval.profileId,
            actor: "system",
            category: "lock",
            title: "Orphaned writer lock released",
            rationale: error,
          });
        }

        const release = manager.releaseByApproval(holder.approvalId);
        persistProjectLock(projectId, manager);
        holder = release.acquired;
      }
    }

    return approvalsToResume;
  }

  function skillsForIds(skillIds: string[] | undefined): SkillDefinition[] {
    if (!skillIds?.length) {
      return [];
    }

    const byId = new Map(store.snapshot().skillDefinitions.map((skill) => [skill.id, skill]));
    return skillIds.map((skillId) => byId.get(skillId)).filter((skill): skill is SkillDefinition => Boolean(skill));
  }

  function formatSkillContext(skillIds: string[] | undefined): string | undefined {
    const skills = skillsForIds(skillIds);
    if (skills.length === 0) {
      return undefined;
    }

    return [
      "Attached workflow skills:",
      ...skills.map((skill) => `- ${skill.title}: ${skill.description} (source: ${skill.sourceKind})`),
      "Use these as workflow guidance. Do not execute skill scripts directly unless the selected agent/runtime already supports that skill safely.",
    ].join("\n");
  }

  function inferProjectId(input: {
    projectId?: string;
    taskId?: string;
    sessionId?: string;
    approvalId?: string;
  }): string | undefined {
    const state = store.snapshot();
    return (
      input.projectId ??
      (input.taskId ? state.tasks.find((task) => task.id === input.taskId)?.projectId : undefined) ??
      (input.sessionId ? state.sessions.find((session) => session.id === input.sessionId)?.projectId : undefined) ??
      (input.approvalId ? state.approvals.find((approval) => approval.id === input.approvalId)?.projectId : undefined)
    );
  }

  /**
   * Reads the agents again. "full" runs each agent's readiness check and reads its usage figures; "usage"
   * reads the usage figures only and leaves readiness as it was last found, so that the regular read
   * starts no readiness check. One read runs at a time: a request that arrives while one is running
   * shares its result. A request for a full read that arrives during a usage-only read waits its turn.
   */
  function refreshAdapters(mode: "full" | "usage" = "full"): Promise<AppState> {
    const running = refreshInFlight;
    if (running) {
      if (mode === "usage" || running.full) return running.promise;
      return running.promise.catch(() => undefined).then(() => refreshAdapters(mode));
    }
    const promise = readAdapters(mode).finally(() => {
      if (refreshInFlight?.promise === promise) refreshInFlight = undefined;
    });
    refreshInFlight = { promise, full: mode === "full" };
    return promise;
  }

  async function readAdapters(mode: "full" | "usage"): Promise<AppState> {
    const known = store.snapshot().adapters;
    const detectedStatuses = (
      mode === "usage" && known.length > 0
        ? known
        : options.adapterStatuses ?? (await Promise.all(Object.values(adapters).map((adapter) => adapter.detect())))
    ).map((status): AdapterStatus =>
      policy.allowsAgent(status.id)
        ? status
        : { ...status, health: "disabled", executionMode: "disabled", details: "Turned off by your organization's policy." },
    );
    const slots = accountSlots(store.snapshot());
    const codex = detectedStatuses.find(a => a.id === "codex");
    const pool = slots.length ? await accounts.read(slots, Boolean(codex?.installed && policy.allowsAgent("codex") &&
      (providerProbesEnabled || options.codexAccountFactory))) : [];
    if (!slots.length) accounts.resetPrimary();
    const statuses = await Promise.all(
      detectedStatuses.map(async (status) => {
        if (status.id === "codex" && pool.length) return { ...status, limits: pool[0].limits };
        // The agent's own figure is always asked for. A configured figure is used only when none comes back.
        const providerLimit = readUsage
          ? await readUsage({
              adapterId: status.id,
              label: status.label,
              binaryPath: status.binaryPath,
            }).catch(() => undefined)
          : undefined;
        return {
          ...status,
          limits: resolveLimitStatus({
            adapterId: status.id,
            label: status.label,
            providerLimit,
          }),
        };
      }),
    );
    const state = store.setAdapters(statuses);
    const profiles = withAccountProfiles(syncProfilesWithAdapters({
      existingProfiles: state.agentProfiles,
      adapters: statuses,
    }), pool, managed?.profiles);
    store.setAgentProfiles(profiles);
    store.setProviderDiagnostics(statuses.map(status => {
      const diagnostic = providerDiagnosticFor(status);
      if (status.id !== "codex" || !pool.length || diagnostic.status !== "ready") return diagnostic;
      const count = profiles.filter(p => p.enabled && p.codexAccount?.state === "ready").length;
      if (count) return { ...diagnostic, summary: count + " of " + pool.length + " Codex accounts ready." };
      return { ...diagnostic, status: "unavailable" as const, summary: "No Codex account has verified capacity.",
        details: pool.find(row => row.issue)?.issue ?? "Refresh accounts in Settings to check both usage windows." };
    }));
    lastAdapterRefreshAt = Date.now();
    publish("adapter.updated", statuses);
    publish("profile.updated", profiles);
    for (const status of statuses) {
      publishLimitStatus(status.limits);
    }
    checkReserve();
    return store.snapshot();
  }

  function providerDiagnosticFor(status: AdapterStatus): ProviderDiagnostic {
    const checkedAt = status.lastCheckedAt || now();
    if (!status.installed || status.health === "missing") {
      return {
        adapterId: status.id,
        label: status.label,
        status: "not_installed",
        summary: `${status.label} is not installed.`,
        details: status.details,
        primaryAction: "install",
        checkedAt,
      };
    }
    if (status.authStatus === "unauthenticated") {
      return {
        adapterId: status.id,
        label: status.label,
        status: "sign_in_required",
        summary: `Sign in to ${status.label} to use it.`,
        details: status.details,
        primaryAction: "sign_in",
        checkedAt,
      };
    }
    if (status.id === "antigravity" && status.health === "degraded") {
      return {
        adapterId: status.id,
        label: status.label,
        status: "app_closed",
        summary: "Open Antigravity, then check again.",
        details: status.details,
        primaryAction: "open_app",
        checkedAt,
      };
    }
    if (status.health === "ready") {
      return {
        adapterId: status.id,
        label: status.label,
        status: "ready",
        summary: `${status.label} is ready.`,
        details: status.details,
        primaryAction: "recheck",
        checkedAt,
      };
    }
    return {
      adapterId: status.id,
      label: status.label,
      status: "unavailable",
      summary: `${status.label} is unavailable right now.`,
      details: status.details,
      primaryAction: "recheck",
      checkedAt,
    };
  }

  async function refreshAdaptersIfStale(maxAgeMs = PLAN_FRESH_FOR_MS): Promise<AppState> {
    const state = store.snapshot();
    if (state.adapters.length > 0 && Date.now() - lastAdapterRefreshAt <= maxAgeMs) {
      return state;
    }

    return refreshAdapters();
  }

  /**
   * Why `POST /api/tasks` may not start a plan, if it may not. That route builds a plan and starts it in
   * one request, so nobody reads the plan first. It is for scripts, and only once a person has switched it on.
   */
  function scriptedPlanStartRefusal(): { error: string; code: string; recoveryAction: string } | undefined {
    if (policy.summary.scriptedPlanStartBlocked) {
      return {
        error: "Your organization's policy does not allow a plan to start without a person reading it.",
        code: "POLICY_SCRIPTED_PLAN_START_BLOCKED",
        recoveryAction: "Ask your administrator if you need this changed.",
      };
    }
    if (options.allowScriptedPlanStart || store.snapshot().globalSettings.scriptedPlanStartEnabled === true) return undefined;
    return {
      error: "Starting a plan without a person reading it is switched off.",
      code: "SCRIPTED_PLAN_START_OFF",
      recoveryAction:
        'Switch on "Let scripts start a plan without showing it to you" in Settings. Or send the request to POST /api/tasks/preview and start the plan after reading it.',
    };
  }

  function updateCheckAllowed(): boolean {
    return (
      updates !== undefined &&
      !policy.summary.updateCheckBlocked &&
      store.snapshot().globalSettings.updateCheckEnabled !== false &&
      !demo.active()
    );
  }

  /** Asks for the latest version when the check is switched on and a day has passed since the last one. */
  function checkForUpdateIfDue(): void {
    if (!updates || !updateCheckAllowed()) return;
    void updates.checkIfDue().then((changed) => {
      if (changed) publish("update.available", updates.notice());
    });
  }

  /** The notice the cockpit shows. Nothing is shown in the Demo or while the check is switched off. */
  function updateNotice(): AppState["update"] {
    return updateCheckAllowed() ? updates?.notice() : undefined;
  }

  function usageIsStale(): boolean {
    return Date.now() - lastAdapterRefreshAt > USAGE_FRESH_FOR_MS;
  }

  /** Reads the usage figures again unless they were read within the last half minute. The Demo's figures are made up and are left alone. */
  async function refreshUsageIfStale(): Promise<{ refreshed: boolean; state: AppState }> {
    if (demo.active() || !usageIsStale()) return { refreshed: false, state: store.snapshot() };
    return { refreshed: true, state: await refreshAdapters("usage") };
  }

  /**
   * Keep reading during unattended work. An idle service with no clients does not poll.
   */
  function watchUsageWhileConnected(): void {
    if (connectedCockpits <= 0 && !activeTurns.size) {
      if (usageTimer) clearInterval(usageTimer);
      usageTimer = undefined;
      return;
    }
    if (usageTimer) return;
    usageTimer = setInterval(() => {
      if (demo.active()) return;
      void refreshAdapters("usage").catch(() => undefined);
    }, usageRefreshIntervalMs);
    usageTimer.unref?.();
  }

  async function refreshSkills(): Promise<SkillDefinition[]> {
    const state = store.snapshot();
    const skillDefinitions = await discoverSkills({
      cwd,
      configuredRoots: state.globalSettings.skillRoots,
      existing: state.skillDefinitions,
    });
    store.setSkillDefinitions(skillDefinitions);
    publish("skills.updated", skillDefinitions);
    return skillDefinitions;
  }

  function publishLimitStatus(limitStatus: AgentLimitStatus): void {
    publish("limit.updated", limitStatus);

    if (!isLimitWarning(limitStatus)) {
      emittedLimitWarnings.delete(limitStatus.adapterId);
      return;
    }

    const warningKey = limitWarningKey(limitStatus);
    if (emittedLimitWarnings.get(limitStatus.adapterId) === warningKey) {
      return;
    }

    emittedLimitWarnings.set(limitStatus.adapterId, warningKey);
    const event = publish("limit.warning", limitStatus);
    recordDecision({
      adapterId: limitStatus.adapterId,
      actor: "system",
      category: "limit",
      title: `${limitStatus.label} quota ${limitStatus.level}`,
      rationale: limitStatus.message,
      eventId: event.id,
    });

  }

  function eligibleRoute(session: AgentSession, mutating: boolean) {
    const state = store.snapshot();
    const task = state.tasks.find((t) => t.id === session.taskId);
    const step = task?.steps.find((s) => s.id === session.stepId && s.sessionId === session.id);
    const project = state.projects.find((p) => p.id === session.projectId);
    if (!project || !task || !step || project.status !== "active" || task.archivedAt) return;
    // Refusals can arrive before the usage API updates. Don't cycle back to a provider that
    // already yielded this exact step. A manually resumed step can start a fresh chain.
    const pooled = session.adapterId === "codex" && accountSlots(state).length > 0;
    const yielded = new Set<string>();
    let current = session.id;
    const visited = new Set<string>();
    while (!visited.has(current)) {
      visited.add(current);
      const prior = state.handoverRecords.find(h => h.quota && h.stepId === step.id && h.continuationSessionId === current);
      if (!prior?.adapterId || !prior.sessionId) break;
      const key = pooled && prior.adapterId === "codex" ? "slot" + slotOf(prior.profileId) : prior.adapterId;
      if (yielded.has(key)) break;
      // Reuse a recovered account after a reset, but never loop on a hard refusal.
      if (!pooled || prior.quota?.remaining === undefined) yielded.add(key);
      current = prior.sessionId;
    }
    return replacement(project, task, step, session, state.agentProfiles.filter((p) =>
      !yielded.has(pooled && p.adapterId === "codex" ? "slot" + slotOf(p.id) : p.adapterId) &&
      policy.allowsAgent(p.adapterId)), mutating, pooled);
  }

  // Keep the logical step, stage and worker assignment. A new provider never inherits a
  // native conversation ID, a running process, or permission granted to another writer.
  function transferAtReserve(session: AgentSession, prompt: string, mutating: boolean,
    quota: NonNullable<HandoverRecord["quota"]>, approval?: ApprovalRequest): boolean {
    const state = store.snapshot();
    const task = state.tasks.find((t) => t.id === session.taskId);
    const step = task?.steps.find((s) => s.id === session.stepId && s.sessionId === session.id);
    if (!task || !step || task.archivedAt || continuationSavedByPerson(session) || demo.active()) return false;
    const route = eligibleRoute(session, mutating);
    const needsApproval = mutating || Boolean(approval);
    const timestamp = now();
    const reason = quota.reason + (route ? " Switching to " + route.selectedLabel + "." : " No eligible replacement has confirmed capacity.");
    const snapshot = buildHandoverRecord({
      id: id("hnd"), task, step, session, trigger: "limit", message: reason,
      adapters: state.adapters.filter((a) => policy.allowsAgent(a.id)),
      profiles: state.agentProfiles.filter((p) => policy.allowsAgent(p.adapterId)),
      decisions: state.decisionRecords, createdAt: timestamp,
    });
    const old = store.updateSession(session.id, (s) => ({ ...s, status: "interrupted", updatedAt: timestamp }));
    publish("session.updated", old, task.projectId);
    if (approval) {
      heldForEarlierSteps.delete(approval.id);
      failApproval(approval, "Superseded by a usage handover. Permission does not transfer.");
    }
    const checkpoint: HandoverRecord = {
      ...snapshot, mutating, quota, routeDecision: route,
      summary: [snapshot.summary, session.messages?.filter(m => m.role === "assistant").at(-1)?.content.slice(-1200),
        session.artifacts?.filter(a => a.type === "file_change").map(a => a.path).filter(Boolean).slice(0, 20).join(", ")]
        .filter(Boolean).join("\n"),
      suggestedAdapterId: route?.selectedAdapterId, suggestedProfileId: route?.selectedProfileId,
      suggestedReason: reason, nextPrompt: prompt,
    };
    if (route) {
      const next: TaskStep = {
        ...step, prompt, routeDecision: route, adapterId: route.selectedAdapterId, profileId: route.selectedProfileId,
        status: needsApproval ? "awaiting_approval" : "queued", updatedAt: timestamp,
      };
      const fresh = buildSession(task, next, next.status);
      next.sessionId = fresh.id;
      const updated = store.updateTask(task.id, (t) => {
        t.steps = t.steps.map((s) => s.id === step.id ? next : s);
        const worker = t.delegationPlan?.workers.find((w) => w.id === next.workerAssignmentId);
        if (worker) Object.assign(worker, { adapterId: next.adapterId, profileId: next.profileId, routeDecision: route, quotaRationale: reason });
        t.status = rollupTaskStatus(t.steps);
        t.updatedAt = timestamp;
        return t;
      })!;
      store.upsertSession(fresh);
      publish("session.created", fresh, task.projectId);
      publish("task.updated", updated, task.projectId);
      checkpoint.status = "continued";
      checkpoint.continuationSessionId = fresh.id;
      if (needsApproval) {
        const request = createApproval(updated, next, fresh, mutating, reason +
          (mutating ? " Review the new writer before allowing edits." : " Review the replacement agent."));
        store.upsertApproval(request);
        publish("approval.created", request, task.projectId);
        checkpoint.continuationApprovalId = request.id;
      }
    } else {
      setStepStatus(task.id, step.id, "interrupted", reason);
    }
    store.upsertHandover(checkpoint);
    publish("handover.created", checkpoint, task.projectId);
    recordDecision({ projectId: task.projectId, taskId: task.id, stepId: step.id, sessionId: session.id,
      actor: "system", category: "handover", title: route ? "Automatic usage handover" : "Waiting for capacity", rationale: reason });
    if (approval?.status === "approved") releaseApprovalLock(approval);
    if (route && !needsApproval) scheduleNextDelegatedTurn(task.id);
    return true;
  }

  function checkReserve() {
    if (demo.active()) return;
    const state = store.snapshot();
    // A restart or a previous pause must never silently resubmit a saved request.
    for (const saved of state.handoverRecords.filter(h => h.quota && h.status === "pending")) {
      const source = state.sessions.find(s => s.id === saved.sessionId);
      if (!source) continue;
      const route = eligibleRoute(source, saved.mutating);
      const original = state.agentProfiles.find(p => p.id === source.profileId && p.enabled && p.health === "ready" &&
        p.authStatus !== "unauthenticated" && (!p.codexAccount || p.codexAccount.state === "ready") &&
        policy.allowsAgent(p.adapterId) && (!saved.mutating || p.capabilities.approvalGatedMutation) &&
        (quotaWindow(p.limits)?.remaining ?? 0) > HANDOVER_RESERVE);
      const target = route?.selectedProfileId ?? original?.id;
      if (saved.suggestedProfileId === target) continue;
      const updated = store.upsertHandover({ ...saved, routeDecision: route, suggestedProfileId: target,
        suggestedAdapterId: route?.selectedAdapterId ?? original?.adapterId,
        suggestedReason: route?.reason ?? (original ? original.label + " has capacity again." : "Waiting for capacity."),
        updatedAt: now() });
      publish("handover.updated", updated, updated.projectId);
    }
    for (const session of state.sessions) {
      if (!session.taskId || !["running", "awaiting_approval"].includes(session.status)) continue;
      const quota = atReserve(state.agentProfiles.find((p) => p.id === session.profileId));
      if (!quota || stoppedByRequest.has(session.id) || recoveringTasks.has(session.taskId)) continue;
      if (session.status === "awaiting_approval") {
        const approval = state.approvals.find((a) => a.sessionId === session.id && a.status === "pending" && a.action.kind === "agent_turn");
        if (approval?.action.kind === "agent_turn" && !activeTurns.has(session.id)) {
          transferAtReserve(session, approval.action.prompt, approval.action.mutating, quota, approval);
        }
        continue;
      }
      const turn = activeTurns.get(session.id);
      if (!turn || turn.quota || turn.stop || state.approvals.some((a) => a.sessionId === session.id && a.status === "pending")) continue;
      // Never cut a write in half. Complete its diff under the lock, then check the reserve
      // before another turn. Read-only turns can yield as soon as the provider confirms stop.
      if (turn.mode === "may_modify" || !eligibleRoute(session, false)) {
        if (!turn.advised) appendSessionEvent(session.id, "warning", quota.reason + " This turn will finish before the next assignment.");
        turn.advised = true;
        continue;
      }
      turn.quota = quota;
      turn.stop = getAdapter(session)?.interrupt(session.id).catch(() => false) ?? Promise.resolve(false);
      void turn.stop.then((stopped) => {
        if (!stopped) { turn.quota = undefined; turn.stop = undefined; }
      });
    }
  }


  function rerouteHandover(
    handoverId: string,
    input: { session: AgentSession; trigger: HandoverTrigger; message: string; sourceEventId?: string },
  ): void {
    const state = store.snapshot();
    const current = state.handoverRecords.find((candidate) => candidate.id === handoverId);
    if (!current || current.status !== "pending") return;
    const task = state.tasks.find((candidate) => candidate.id === current.taskId);
    if (!task) return;
    const rerouted = buildHandoverRecord({
      id: current.id,
      task,
      session: input.session,
      step: current.stepId ? task.steps.find((candidate) => candidate.id === current.stepId) : undefined,
      trigger: input.trigger,
      message: input.message,
      adapters: state.adapters.filter((adapter) => policy.allowsAgent(adapter.id)),
      profiles: state.agentProfiles.filter((profile) => policy.allowsAgent(profile.adapterId)),
      primaryProfileId: projectForId(task.projectId).primaryAgentProfileId,
      decisions: state.decisionRecords,
      sourceEventId: input.sourceEventId,
      createdAt: current.createdAt,
    });
    if (rerouted.suggestedAdapterId === current.suggestedAdapterId && rerouted.suggestedProfileId === current.suggestedProfileId) return;
    const updated = store.upsertHandover({
      ...current,
      suggestedAdapterId: rerouted.suggestedAdapterId,
      suggestedProfileId: rerouted.suggestedProfileId,
      suggestedReason: rerouted.suggestedReason,
      routeDecision: rerouted.routeDecision,
      updatedAt: now(),
    });
    publish("handover.updated", updated, updated.projectId);
    if (rerouted.routeDecision) {
      recordDecision({
        projectId: updated.projectId,
        taskId: task.id,
        sessionId: input.session.id,
        stepId: current.stepId,
        adapterId: rerouted.routeDecision.selectedAdapterId,
        profileId: rerouted.routeDecision.selectedProfileId,
        actor: "supervisor",
        category: "routing",
        title: "Routed handover continuation again",
        rationale: `Usage figures were read again. ${rerouted.routeDecision.reason}`,
      });
    }
  }

  function getAdapter(session: AgentSession): AgentAdapter | undefined {
    return session.adapterId === "codex" ? accounts.forSession(session) : adapters[session.adapterId];
  }

  function buildSession(task: Task, step: TaskStep, status: EntityStatus): AgentSession {
    const timestamp = now();
    return {
      id: id("ses"),
      projectId: task.projectId,
      profileId: step.profileId,
      adapterId: step.adapterId,
      taskId: task.id,
      stepId: step.id,
      title: step.title,
      status,
      transcript: [],
      messages: [],
      toolCalls: [],
      artifacts: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  function appendSessionEvent(
    sessionId: string,
    level: SessionEvent["level"],
    message: string,
    metadata?: Record<string, unknown>,
  ): SessionEvent | undefined {
    let created: SessionEvent | undefined;

    store.updateSession(sessionId, (session) => {
      created = {
        id: id("sev"),
        sessionId,
        projectId: session.projectId,
        adapterId: session.adapterId,
        profileId: session.profileId,
        level,
        message,
        metadata,
        createdAt: now(),
      };

      session.transcript.push(created);
      session.transcript = session.transcript.slice(-300);
      session.updatedAt = now();
      return session;
    });

    if (created) {
      publish("session.event", created, created.projectId);
      captureAgentCheckpoint(created, message);
      captureToolRequest(created);
    }

    return created;
  }

  function appendSessionMessage(
    sessionId: string,
    role: AgentMessage["role"],
    content: string,
    providerItemId?: string,
  ): AgentMessage | undefined {
    let created: AgentMessage | undefined;
    store.updateSession(sessionId, (session) => {
      created = {
        id: id("msg"),
        sessionId,
        projectId: session.projectId,
        adapterId: session.adapterId,
        profileId: session.profileId,
        role,
        content,
        providerItemId,
        createdAt: now(),
      };
      session.messages = [...(session.messages ?? []), created].slice(-300);
      session.updatedAt = now();
      return session;
    });
    if (created) publish("session.message", created, created.projectId);
    return created;
  }

  function appendSessionArtifact(
    sessionId: string,
    input: Omit<SessionArtifact, "id" | "sessionId" | "projectId" | "taskId" | "stepId" | "adapterId" | "createdAt">,
  ): SessionArtifact | undefined {
    let created: SessionArtifact | undefined;
    store.updateSession(sessionId, (session) => {
      created = {
        id: id("art"),
        sessionId,
        projectId: session.projectId,
        taskId: session.taskId,
        stepId: session.stepId,
        adapterId: session.adapterId,
        ...input,
        createdAt: now(),
      };
      const artifacts = session.artifacts ?? [];
      const duplicate = created.diff && artifacts.find((artifact) => artifact.diff === created?.diff && artifact.path === created?.path);
      session.artifacts = duplicate ? artifacts : [...artifacts, created].slice(-200);
      session.updatedAt = now();
      return session;
    });
    if (created) publish("session.artifact", created, created.projectId);
    return created;
  }

  function updateSessionToolCall(
    sessionId: string,
    input: Omit<ToolCallRecord, "id" | "sessionId" | "projectId" | "createdAt" | "updatedAt">,
  ): ToolCallRecord | undefined {
    let updated: ToolCallRecord | undefined;
    store.updateSession(sessionId, (session) => {
      const calls = session.toolCalls ?? [];
      const existing = calls.find((call) => input.providerCallId && call.providerCallId === input.providerCallId);
      const timestamp = now();
      updated = existing
        ? { ...existing, ...input, updatedAt: timestamp }
        : { id: id("tool"), sessionId, projectId: session.projectId, ...input, createdAt: timestamp, updatedAt: timestamp };
      session.toolCalls = existing ? calls.map((call) => (call.id === existing.id ? updated! : call)) : [...calls, updated];
      session.updatedAt = timestamp;
      return session;
    });
    if (updated) publish("tool.updated", updated, updated.projectId);
    return updated;
  }

  function requestProviderApproval(
    sessionId: string,
    input: { title: string; description: string; action: ApprovalRequest["action"] },
  ): Promise<boolean> {
    const session = store.snapshot().sessions.find((candidate) => candidate.id === sessionId);
    if (!session) return Promise.resolve(false);
    const timestamp = now();
    const approval: ApprovalRequest = {
      id: id("apr"),
      projectId: session.projectId,
      taskId: session.taskId,
      stepId: session.stepId,
      sessionId,
      adapterId: session.adapterId,
      profileId: session.profileId,
      title: input.title,
      description: input.description,
      status: "pending",
      action: input.action,
      risks: classifyApprovalAction(input.action),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    store.upsertApproval(approval);
    publish("approval.created", approval, approval.projectId);
    appendSessionEvent(sessionId, "warning", `${input.title} is waiting for operator approval.`);
    return new Promise<boolean>((resolveApproval) => providerApprovalResolvers.set(approval.id, resolveApproval));
  }

  function captureToolRequest(event: SessionEvent): void {
    const toolRequest = event.metadata?.toolRequest;
    if (!isRecord(toolRequest)) {
      return;
    }

    const session = store.snapshot().sessions.find((candidate) => candidate.id === event.sessionId);
    if (!session) {
      return;
    }

    const approval = createToolRequestApproval(session, toolRequest, event.id);
    if (!approval) {
      return;
    }

    store.upsertApproval(approval);
    publish("approval.created", approval, approval.projectId);
    recordDecision({
      projectId: approval.projectId,
      taskId: approval.taskId,
      sessionId: approval.sessionId,
      stepId: approval.stepId,
      approvalId: approval.id,
      eventId: event.id,
      adapterId: approval.adapterId,
      profileId: approval.profileId,
      actor: "system",
      category: "approval",
      title: "Ollama tool approval requested",
      rationale: approval.description,
    });
  }

  function captureAgentCheckpoint(event: SessionEvent, message: string): void {
    const decisionMatches = [...message.matchAll(/^DECISION:\s*(.+)$/gim)];
    for (const match of decisionMatches) {
      const session = store.snapshot().sessions.find((candidate) => candidate.id === event.sessionId);
      recordDecision({
        taskId: session?.taskId,
        sessionId: event.sessionId,
        stepId: session?.stepId,
        eventId: event.id,
        adapterId: event.adapterId,
        actor: "agent",
        category: "session",
        title: "Agent decision",
        rationale: match[1].trim(),
      });
    }

    const handoverMatches = [...message.matchAll(/^HANDOVER:\s*(.+)$/gim)];
    for (const match of handoverMatches) {
      const session = store.snapshot().sessions.find((candidate) => candidate.id === event.sessionId);
      if (session) {
        createHandoverForSession(session, "agent_handover", match[1].trim(), event.id);
      }
    }
  }

  function createHandoverForSession(
    session: AgentSession,
    trigger: HandoverTrigger,
    message: string,
    sourceEventId?: string,
  ): HandoverRecord | undefined {
    if (!session.taskId) {
      return undefined;
    }

    const state = store.snapshot();
    if (
      state.handoverRecords.some(
        (handover) => handover.sessionId === session.id && handover.trigger === trigger && handover.status === "pending",
      )
    ) {
      return undefined;
    }

    const task = state.tasks.find((candidate) => candidate.id === session.taskId);
    if (!task) {
      return undefined;
    }

    const step = session.stepId ? task.steps.find((candidate) => candidate.id === session.stepId) : undefined;
    const project = projectForId(task.projectId);
    const handover = buildHandoverRecord({
      id: id("hnd"),
      task,
      session,
      step,
      trigger,
      message,
      adapters: state.adapters.filter((adapter) => policy.allowsAgent(adapter.id)),
      profiles: state.agentProfiles.filter((profile) => policy.allowsAgent(profile.adapterId)),
      primaryProfileId: project.primaryAgentProfileId,
      decisions: state.decisionRecords,
      sourceEventId,
      createdAt: now(),
    });

    store.upsertHandover(handover);
    publish("handover.created", handover, handover.projectId);
    recordDecision({
      projectId: handover.projectId,
      taskId: task.id,
      sessionId: session.id,
      stepId: session.stepId,
      eventId: sourceEventId,
      adapterId: session.adapterId,
      profileId: session.profileId,
      actor: "system",
      category: "handover",
      title: "Handover checkpoint created",
      rationale: handover.summary,
    });
    if (handover.routeDecision) {
      recordDecision({
        projectId: handover.projectId,
        taskId: task.id,
        sessionId: session.id,
        stepId: session.stepId,
        eventId: sourceEventId,
        adapterId: handover.routeDecision.selectedAdapterId,
        profileId: handover.routeDecision.selectedProfileId,
        actor: "supervisor",
        category: "routing",
        title: "Routed handover continuation",
        rationale: handover.routeDecision.reason,
      });
    }
    // The agent above was chosen with the figures in hand. When those are more than half a minute old they
    // are read again, and the choice is made again if the new figures change it.
    if (usageIsStale() && !demo.active()) {
      void refreshAdapters("usage")
        .then(() => rerouteHandover(handover.id, { session, trigger, message, sourceEventId }))
        .catch(() => undefined);
    }
    return handover;
  }

  function promptForSession(session: AgentSession, prompt: string): string {
    const state = store.snapshot();
    const task = session.taskId ? state.tasks.find((candidate) => candidate.id === session.taskId) : undefined;
    const step = task && session.stepId ? task.steps.find((candidate) => candidate.id === session.stepId) : undefined;

    const skillContext = formatSkillContext([
      ...(task?.attachedSkillIds ?? []),
      ...(step?.attachedSkillIds ?? []),
    ]);

    const wrapped = formatPromptWithHandover({
      prompt,
      task,
      step,
      handovers: state.handoverRecords,
      decisions: state.decisionRecords,
    });

    return [skillContext, wrapped].filter(Boolean).join("\n\n");
  }

  function setStepStatus(taskId: string, stepId: string, status: EntityStatus, notes?: string): void {
    store.updateTask(taskId, (task) => {
      task.steps = task.steps.map((step) =>
        step.id === stepId
          ? {
              ...step,
              status,
              notes: notes ?? step.notes,
              updatedAt: now(),
            }
          : step,
      );
      task.status = rollupTaskStatus(task.steps);
      task.updatedAt = now();
      publish("task.updated", task, task.projectId);
      return task;
    });
  }

  /** True when every step planned before this one has finished or been set aside. */
  function earlierStepsFinished(task: Task, step: TaskStep): boolean {
    return task.steps
      .filter((candidate) => (candidate.stage ?? 0) < (step.stage ?? 0))
      .every((candidate) => candidate.status === "completed" || candidate.status === "cancelled");
  }

  /**
   * Whether an allowed request is for a planned step whose turn has not come yet. Only the plan's own
   * request for a step counts: a follow-up message a person sends is carried out when it is allowed.
   */
  function waitsForEarlierSteps(approval: ApprovalRequest): boolean {
    if (approval.action.kind !== "agent_turn" || !approval.taskId || !approval.stepId) return false;
    const task = store.snapshot().tasks.find((candidate) => candidate.id === approval.taskId);
    const step = task?.steps.find((candidate) => candidate.id === approval.stepId);
    if (!task || !step || step.status !== "awaiting_approval" || approval.action.prompt !== step.prompt) return false;
    return !earlierStepsFinished(task, step);
  }

  /** Carries out a request a person has allowed: takes the writer lock when the action needs it, then runs it. */
  function startApprovedAction(approved: ApprovalRequest): void {
    if (requiresWorkspaceLock(approved.risks)) {
      const projectId = approved.projectId ?? activeProject().id;
      const manager = lockManagerForProject(projectId);
      const lockResult = manager.request({
        approvalId: approved.id,
        adapterId: approved.adapterId,
        profileId: approved.profileId,
        sessionId: approved.sessionId,
        label: approved.title,
        reason: approved.description,
      });
      persistProjectLock(projectId, manager);
      recordDecision({
        projectId,
        taskId: approved.taskId,
        sessionId: approved.sessionId,
        stepId: approved.stepId,
        approvalId: approved.id,
        adapterId: approved.adapterId,
        profileId: approved.profileId,
        actor: "system",
        category: "lock",
        title: lockResult.holder.status === "queued" ? "Writer lock queued" : "Writer lock acquired",
        rationale: lockResult.holder.reason,
      });

      if (lockResult.holder.status === "queued") {
        if (approved.sessionId) {
          appendSessionEvent(approved.sessionId, "info", "Approved and queued behind the current writer lock.");
        }
        return;
      }
    }
    void executeApproval(approved.id);
  }

  function scheduleNextDelegatedTurn(taskId: string): void {
    const state = store.snapshot();
    const task = state.tasks.find((candidate) => candidate.id === taskId);
    if (!task) {
      return;
    }

    const hasActiveSession = state.sessions.some(
      (session) => session.taskId === taskId && (session.status === "running" || session.status === "planning"),
    );
    if (hasActiveSession) {
      return;
    }

    // A step that was allowed before its turn starts now, if the steps before it are done.
    for (const approval of state.approvals.filter((candidate) => candidate.taskId === taskId && heldForEarlierSteps.has(candidate.id))) {
      if (approval.status !== "approved") {
        heldForEarlierSteps.delete(approval.id);
        continue;
      }
      const heldStep = task.steps.find((candidate) => candidate.id === approval.stepId);
      if (heldStep && earlierStepsFinished(task, heldStep)) {
        heldForEarlierSteps.delete(approval.id);
        startApprovedAction(approval);
        return;
      }
    }

    const nextStep = task.steps
      .filter((step) => step.status === "queued")
      .sort((left, right) => (left.stage ?? 0) - (right.stage ?? 0))
      .find((step) =>
        task.steps
          .filter((candidate) => (candidate.stage ?? 0) < (step.stage ?? 0))
          .every((candidate) => candidate.status === "completed" || candidate.status === "cancelled"),
      );
    if (!nextStep?.sessionId) {
      return;
    }

    const session = state.sessions.find((candidate) => candidate.id === nextStep.sessionId);
    if (!session) {
      return;
    }

    store.updateSession(session.id, (updatedSession) => ({
      ...updatedSession,
      status: "running",
      updatedAt: now(),
    }));
    setStepStatus(task.id, nextStep.id, "running");
    publish(
      "session.updated",
      store.snapshot().sessions.find((candidate) => candidate.id === session.id),
      session.projectId,
    );
    appendSessionEvent(
      session.id,
      "info",
      `Starting staged ${nextStep.orchestrationRole ?? "delegated"} turn at stage ${nextStep.stage ?? 0}.`,
    );
    void runSession(session.id, nextStep.prompt, undefined, "read_only");
  }

  function captureOrchestrationResult(sessionId: string, status: EntityStatus): void {
    if (status !== "completed" && status !== "failed" && status !== "interrupted") {
      return;
    }

    const state = store.snapshot();
    const session = state.sessions.find((candidate) => candidate.id === sessionId);
    const task = session?.taskId ? state.tasks.find((candidate) => candidate.id === session.taskId) : undefined;
    const step = task && session?.stepId ? task.steps.find((candidate) => candidate.id === session.stepId) : undefined;
    if (!session || !task || !step) {
      return;
    }

    if (step.workerAssignmentId) {
      const result = buildWorkerResult(session, step.workerAssignmentId, status);
      const updated = store.updateTask(task.id, (existingTask) => ({
        ...existingTask,
        delegationPlan: updateDelegationWorker(existingTask.delegationPlan, step.workerAssignmentId!, result),
        steps: existingTask.steps.map((existingStep) =>
          existingStep.id === step.id
            ? {
                ...existingStep,
                notes: result.summary,
                updatedAt: now(),
              }
            : existingStep,
        ),
        updatedAt: now(),
      }));
      publish("task.updated", updated, updated?.projectId);
      recordDecision({
        projectId: task.projectId,
        taskId: task.id,
        sessionId: session.id,
        stepId: step.id,
        adapterId: session.adapterId,
        profileId: session.profileId,
        actor: "system",
        category: "delegation",
        title: "Worker result recorded",
        rationale: result.summary,
      });
      return;
    }

    if (step.orchestrationRole === "judge") {
      const verdict = buildLeadVerdict(task.id, session, step);
      const updated = store.updateTask(task.id, (existingTask) => ({
        ...existingTask,
        leadVerdicts: [...(existingTask.leadVerdicts ?? []), verdict],
        steps: existingTask.steps.map((existingStep) =>
          existingStep.id === step.id
            ? {
                ...existingStep,
                leadVerdict: verdict,
                notes: verdict.summary,
                updatedAt: now(),
              }
            : existingStep,
        ),
        updatedAt: now(),
      }));
      publish("task.updated", updated, updated?.projectId);
      recordDecision({
        projectId: task.projectId,
        taskId: task.id,
        sessionId: session.id,
        stepId: step.id,
        adapterId: session.adapterId,
        profileId: session.profileId,
        actor: "supervisor",
        category: "judgment",
        title: "Lead verdict recorded",
        rationale: verdict.rationale,
      });
      return;
    }

    if (step.orchestrationRole === "lead" && status === "completed") {
      recordDecision({
        projectId: task.projectId,
        taskId: task.id,
        sessionId: session.id,
        stepId: step.id,
        adapterId: session.adapterId,
        profileId: session.profileId,
        actor: "supervisor",
        category: "delegation",
        title: "Lead delegation brief completed",
        rationale: summarizeTranscript(session),
      });
    }
  }

  async function executeApproval(approvalId: string): Promise<void> {
    const approval = store.snapshot().approvals.find((candidate) => candidate.id === approvalId);
    if (!approval || approval.status !== "approved") {
      return;
    }

    const session = store.snapshot().sessions.find((candidate) => candidate.id === approval.sessionId);
    if (!session && approval.action.kind === "agent_turn") {
      failApproval(approval, "Session not found for approved action.");
      return;
    }

    const providerResolver = providerApprovalResolvers.get(approvalId);
    if (providerResolver) {
      providerApprovalResolvers.delete(approvalId);
      store.updateApproval(approvalId, (updatedApproval) => ({ ...updatedApproval, status: "executing", updatedAt: now() }));
      publish("approval.updated", store.snapshot().approvals.find((candidate) => candidate.id === approvalId), approval.projectId);
      providerResolver(true);
      return;
    }

    // A request to open Antigravity's own window, saved by an earlier version. That handoff no longer exists.
    if ((approval.action as { kind: string }).kind === "desktop_control") {
      failApproval(approval, "Opening Antigravity in its own window is no longer part of agent_ctrl, so nothing was opened.");
      releaseApprovalLock(approval);
      return;
    }

    if (approval.action.kind !== "agent_turn") {
      if (session) appendSessionEvent(session.id, "success", "Approved tool action completed.");
      store.updateApproval(approvalId, (updatedApproval) => ({
        ...updatedApproval,
        status: "completed",
        updatedAt: now(),
      }));
      publish("approval.updated", store.snapshot().approvals.find((candidate) => candidate.id === approvalId), approval.projectId);
      const projectId = approval.projectId ?? session?.projectId ?? activeProject().id;
      const manager = lockManagerForProject(projectId);
      const release = manager.releaseByApproval(approvalId);
      persistProjectLock(projectId, manager);
      if (release.released) {
        recordDecision({
          projectId,
          sessionId: release.released.sessionId,
          approvalId: release.released.approvalId,
          adapterId: release.released.adapterId,
          profileId: release.released.profileId,
          actor: "system",
          category: "lock",
          title: "Writer lock released",
          rationale: release.released.reason,
        });
      }
      if (release.acquired) {
        void executeApproval(release.acquired.approvalId);
      }
      return;
    }

    const prompt = approval.action.kind === "agent_turn" ? approval.action.prompt : approval.description;
    await runSession(session!.id, prompt, approval.id, approval.action.mutating ? "may_modify" : "read_only");
  }

  async function runSession(sessionId: string, prompt: string, approvalId?: string, mode: MessageMode = "may_modify"): Promise<void> {
    const session = store.snapshot().sessions.find((candidate) => candidate.id === sessionId);
    if (!session) {
      return;
    }

    const approval = approvalId ? store.snapshot().approvals.find((a) => a.id === approvalId) : undefined;
    const quota = atReserve(profileForId(session.profileId));
    if (quota && !activeTurns.has(session.id) && transferAtReserve(session, prompt, mode === "may_modify", quota, approval)) return;
    const turn: Turn = { mode };
    activeTurns.set(session.id, turn);
    watchUsageWhileConnected();
    const adapter = getAdapter(session);
    const runCwd = projectRoot(session.projectId);
    const profile = profileForId(session.profileId);
    let finalStatus: EntityStatus = "running";
    stoppedByRequest.delete(sessionId);
    // For a step that may edit, the project folder is read before and after, because agents do not reliably report their edits.
    let folderBefore: WorkspaceSnapshot | undefined;
    const turnStartedAt = now();

    if (approvalId) {
      store.updateApproval(approvalId, (approval) => ({
        ...approval,
        status: "executing",
        updatedAt: now(),
      }));
      const executingApproval = store.snapshot().approvals.find((approval) => approval.id === approvalId);
      publish("approval.updated", executingApproval, executingApproval?.projectId);
    }

    try {
      if (!adapter) throw new Error("This Codex slot is disabled. Reconnect it in Settings to continue.");
      const checkout = projectForId(session.projectId);
      if (session.adapterId === "codex" && store.snapshot().liveAgentsEnabled) {
        const slots = accountSlots(store.snapshot());
        const slot = slotOf(session.profileId);
        const assigned = slot === 1 ? profileForId("codex/default") : profile;
        if ((slot > 1 && (!slots.includes(slot) || !assigned?.enabled)) ||
          (slots.length && (assigned?.codexAccount?.state !== "ready" || !assigned.enabled))) {
          throw new Error("This Codex account is unavailable. Check accounts in Settings before resuming.");
        }
      }
      if (checkout.worktree?.simulated && store.snapshot().liveAgentsEnabled) {
        throw new Error("This is a simulated worktree. Create a new live assignment to work on a real branch.");
      }
      if (!policy.allowsFolder(runCwd)) {
        throw new Error("Your organization's policy does not allow agents to work in this folder, so this step did not run.");
      }
      if (checkout.worktree && !checkout.worktree.simulated) {
        await verifyCheckout(checkout, projectForId(checkout.worktree.parentId));
      }
      if (mode === "may_modify" && store.snapshot().liveAgentsEnabled) {
        folderBefore = await snapshotWorkspace(runCwd, { exclude: [dataDir] });
        if (!folderBefore) {
          appendSessionEvent(sessionId, "warning", "The project folder could not be read before this step, so the files it changes will not be listed under Changes.");
        }
      }
      appendSessionMessage(sessionId, "operator", prompt);
      const wrappedPrompt = promptForSession(session, prompt);
      await adapter.startSession({
        session,
        prompt: wrappedPrompt,
        cwd: runCwd,
        profile,
        mode,
        liveAgentsEnabled: store.snapshot().liveAgentsEnabled,
        callbacks: {
          onEvent: (level, message, metadata) => appendSessionEvent(sessionId, level, message, metadata),
          onMessage: (role, content, providerItemId) => appendSessionMessage(sessionId, role, content, providerItemId),
          onArtifact: (artifact) => appendSessionArtifact(sessionId, artifact),
          onToolCall: (toolCall) => updateSessionToolCall(sessionId, toolCall),
          onExternalSessionId: (externalSessionId) => {
            store.updateSession(sessionId, (updatedSession) => ({ ...updatedSession, externalSessionId, updatedAt: now() }));
          },
          requestApproval: (input) => requestProviderApproval(sessionId, input),
          onStatus: (reported) => {
            if (reported === "failed" && !turn.stop && !stoppedByRequest.has(sessionId)) {
              const current = store.snapshot().sessions.find(s => s.id === sessionId);
              if (current && usageLimitFailure({ transcript: current.transcript.filter(e => e.createdAt >= turnStartedAt) }).limited) {
                turn.refused = true;
                turn.quota = { window: "Usage limit", reason: (profile?.label ?? session.adapterId) + " reported a usage limit. Check any partial changes before continuing." };
              }
            }
            if (turn.quota && reported !== "running" && !stoppedByRequest.has(sessionId)) {
              finalStatus = "interrupted";
              return;
            }
            // A turn that a person stopped is interrupted, whatever the agent reported on its way out. A stopped
            // process ends like a failed one, and a stopped Codex turn was reported as completed, which started the next step.
            const status: EntityStatus =
              (reported === "failed" || reported === "completed") && stoppedByRequest.has(sessionId) ? "interrupted" : reported;
            if (status !== "running") stoppedByRequest.delete(sessionId);
            finalStatus = status;
            const updated = store.updateSession(sessionId, (updatedSession) => ({
              ...updatedSession,
              status,
              updatedAt: now(),
            }));
            publish(
              "session.updated",
              updated ?? store.snapshot().sessions.find((candidate) => candidate.id === sessionId),
              updated?.projectId ?? session.projectId,
            );
            recordDecision({
              projectId: updated?.projectId ?? session.projectId,
              taskId: updated?.taskId,
              sessionId,
              stepId: updated?.stepId,
              adapterId: updated?.adapterId ?? session.adapterId,
              profileId: updated?.profileId ?? session.profileId,
              actor: "system",
              category: "session",
              title: status === "running" ? "Session started" : `Session ${status}`,
              rationale: `${updated?.title ?? session.title} is ${status}.`,
            });

            if (session.taskId && session.stepId) {
              setStepStatus(session.taskId, session.stepId, status);
            }
            if ((status === "failed" || status === "interrupted") && updated) {
              const agentLabel = profileForId(updated.profileId)?.label ?? updated.adapterId;
              const limit = status === "failed" ? usageLimitFailure(updated) : { limited: false as const };
              // A turn that was allowed to edit may have changed files before it stopped. The Changes tab cannot show that.
              const partial = mode === "may_modify" ? " It was allowed to edit, so check the project folder for changes it made before it stopped." : "";
              // A stop by a person already saved a continuation for this work. A second one would offer the same step twice.
              if (status === "failed" || !continuationSavedByPerson(updated)) {
                createHandoverForSession(
                  updated,
                  limit.limited ? "limit" : status === "failed" ? "failure" : "interruption",
                  limit.limited
                    ? `${agentLabel} reached its usage limit${limit.retryAt ? ` and can be used again at ${limit.retryAt}` : ""}.${partial}`
                    : `${updated.title} is ${status}.${partial}`,
                );
              }
            }
            if (status === "completed" || status === "failed" || status === "interrupted") {
              captureOrchestrationResult(sessionId, status);
            }
            if (status === "completed" && updated?.taskId) {
              scheduleNextDelegatedTurn(updated.taskId);
            }
          },
        },
      });
    } catch (error) {
      if (turn.quota && !stoppedByRequest.has(sessionId)) {
        finalStatus = "interrupted";
        return;
      }
      const stopped = stoppedByRequest.delete(sessionId);
      const endedAs: EntityStatus = stopped ? "interrupted" : "failed";
      finalStatus = endedAs;
      const message = error instanceof Error ? error.message : String(error);
      const event = appendSessionEvent(sessionId, stopped ? "warning" : "error", message);
      const updated = store.updateSession(sessionId, (updatedSession) => ({
        ...updatedSession,
        status: endedAs,
        updatedAt: now(),
      }));
      if (session.taskId && session.stepId) {
        setStepStatus(session.taskId, session.stepId, endedAs);
      }
      if (updated && (!stopped || !continuationSavedByPerson(updated))) {
        createHandoverForSession(updated, stopped ? "interruption" : "failure", message, event?.id);
      }
      captureOrchestrationResult(sessionId, endedAs);
    } finally {
      const confirmed = turn.refused || (turn.stop && await turn.stop);
      activeTurns.delete(sessionId);
      watchUsageWhileConnected();
      // Compared while this step still holds the writer lock, so that the next step's edits are not counted as its own.
      if (folderBefore) {
        await recordFolderChanges(sessionId, folderBefore, turnStartedAt).catch(() => undefined);
      }
      for (const providerApproval of store
        .snapshot()
        .approvals.filter(
          (candidate) =>
            candidate.sessionId === sessionId &&
            candidate.status === "executing" &&
            candidate.action.kind !== "agent_turn",
        )) {
        store.updateApproval(providerApproval.id, (candidate) => ({ ...candidate, status: finalStatus === "completed" ? "completed" : "failed", updatedAt: now() }));
        const projectId = providerApproval.projectId ?? session.projectId ?? activeProject().id;
        const manager = lockManagerForProject(projectId);
        manager.releaseByApproval(providerApproval.id);
        persistProjectLock(projectId, manager);
        publish("approval.updated", store.snapshot().approvals.find((candidate) => candidate.id === providerApproval.id), projectId);
      }
      if (approvalId) {
        store.updateApproval(approvalId, (approval) => ({
          ...approval,
          status: finalStatus === "completed" ? "completed" : "failed",
          updatedAt: now(),
          error: finalStatus === "completed" ? undefined : "Approved agent turn did not complete successfully.",
        }));
        const approval = store.snapshot().approvals.find((approval) => approval.id === approvalId);
        publish("approval.updated", approval, approval?.projectId);

        const projectId = approval?.projectId ?? session.projectId ?? activeProject().id;
        const manager = lockManagerForProject(projectId);
        const release = manager.releaseByApproval(approvalId);
        persistProjectLock(projectId, manager);
        if (release.released) {
          recordDecision({
            projectId,
            sessionId: release.released.sessionId,
            approvalId: release.released.approvalId,
            adapterId: release.released.adapterId,
            profileId: release.released.profileId,
            actor: "system",
            category: "lock",
            title: "Writer lock released",
            rationale: release.released.reason,
          });
        }

        if (release.acquired) {
          recordDecision({
            projectId,
            sessionId: release.acquired.sessionId,
            approvalId: release.acquired.approvalId,
            adapterId: release.acquired.adapterId,
            profileId: release.acquired.profileId,
            actor: "system",
            category: "lock",
            title: "Queued writer lock acquired",
            rationale: release.acquired.reason,
          });
          appendSessionEvent(
            release.acquired.sessionId ?? "",
            "info",
            "Single-writer lock acquired. Starting queued approved action.",
          );
          void executeApproval(release.acquired.approvalId);
        }
      }
      if (finalStatus === "interrupted" && !stoppedByRequest.has(sessionId) && !continuationSavedByPerson(session)) {
        const latest = store.snapshot().sessions.find((s) => s.id === sessionId);
        if (latest && (latest.status === "running" || latest.status === "awaiting_approval")) {
          const savedApproval = approvalId ? store.snapshot().approvals.find(a => a.id === approvalId) : undefined;
          if (!(confirmed && turn.quota && transferAtReserve(latest, prompt, mode === "may_modify", turn.quota, savedApproval))) {
            const stopped = store.updateSession(sessionId, s => ({ ...s, status: "interrupted", updatedAt: now() }))!;
            if (session.taskId && session.stepId) setStepStatus(session.taskId, session.stepId, "interrupted");
            createHandoverForSession(stopped, "interruption", "The previous turn ended without a confirmed transfer. Check the task before continuing.");
          }
        }
      }
    }
  }

  /**
   * Lists what a step changed in the project folder, read from the folder itself. A change the agent
   * reported with its own diff during the step is not listed a second time.
   */
  async function recordFolderChanges(sessionId: string, before: WorkspaceSnapshot, since: string): Promise<void> {
    const observed = await observeWorkspaceChanges(before);
    if (!observed) {
      appendSessionEvent(sessionId, "warning", "The project folder could not be compared after this step, so the files it changed are not listed under Changes.");
      return;
    }
    const folderPath = (path: string) => relative(before.root, resolve(before.root, path)).split(sep).join("/").toLowerCase();
    const reported = new Set(
      (store.snapshot().sessions.find((candidate) => candidate.id === sessionId)?.artifacts ?? [])
        .filter((artifact) => artifact.type === "file_change" && artifact.confidence === "provider" && artifact.path && artifact.diff && artifact.createdAt >= since)
        .map((artifact) => folderPath(artifact.path!)),
    );
    let listed = 0;
    for (const change of observed.changes) {
      if (reported.has(change.path.toLowerCase())) continue;
      appendSessionArtifact(sessionId, {
        type: "file_change",
        title: `${change.kind === "added" ? "Added" : change.kind === "deleted" ? "Deleted" : "Changed"} ${change.path}`,
        path: change.path,
        diff: change.diff,
        summary: change.note,
        confidence: "workspace-snapshot",
      });
      listed += 1;
    }
    if (listed) {
      appendSessionEvent(sessionId, "info", `${listed} changed ${listed === 1 ? "file was" : "files were"} found in the project folder after this step. See Changes.`);
    }
    if (observed.unlisted) {
      const note = `This step changed more files than are listed here. Up to ${observed.unlisted} more ${observed.unlisted === 1 ? "file is" : "files are"} not shown: check the project folder for the rest.`;
      appendSessionArtifact(sessionId, { type: "file_change", title: "More files changed", summary: note, confidence: "workspace-snapshot" });
      appendSessionEvent(sessionId, "warning", note);
    }
  }

  /** True when a person's Stop or Recover has already saved, or is about to save, a continuation that covers this session. */
  function continuationSavedByPerson(session: AgentSession): boolean {
    if (session.taskId && recoveringTasks.has(session.taskId)) return true;
    return store.snapshot().handoverRecords.some(
      (handover) =>
        handover.status === "pending" &&
        handover.taskId === session.taskId &&
        (handover.trigger === "manual" || (handover.trigger === "interruption" && handover.sessionId === session.id)),
    );
  }

  function failApproval(approval: ApprovalRequest, message: string): void {
    store.upsertApproval({
      ...approval,
      status: "failed",
      error: message,
      updatedAt: now(),
    });
    publish("approval.updated", store.snapshot().approvals.find((candidate) => candidate.id === approval.id));
  }

  function releaseApprovalLock(approval: ApprovalRequest): void {
    const projectId = approval.projectId ?? activeProject().id;
    const manager = lockManagerForProject(projectId);
    const release = manager.releaseByApproval(approval.id);
    persistProjectLock(projectId, manager);
    if (release.acquired) void executeApproval(release.acquired.approvalId);
  }

  function createApproval(task: Task, step: TaskStep, session: AgentSession, mutating: boolean, description: string): ApprovalRequest {
    const actionCwd = projectRoot(task.projectId);
    const action: ApprovalRequest["action"] = {
      kind: "agent_turn",
      adapterId: step.adapterId,
      profileId: step.profileId,
      prompt: step.prompt,
      cwd: actionCwd,
      mutating,
    };
    const risks = classifyApprovalAction(action);
    const timestamp = now();

    return {
      id: id("apr"),
      projectId: task.projectId,
      taskId: task.id,
      stepId: step.id,
      sessionId: session.id,
      adapterId: step.adapterId,
      profileId: step.profileId,
      title: step.title,
      description,
      status: "pending",
      action,
      risks,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  async function buildTaskPreview(input: {
    projectId?: string;
    title?: string;
    prompt: string;
    attachedSkillIds?: string[];
    maxWorkerCount?: number;
  }): Promise<TaskPreview> {
      const project = projectForId(input.projectId);
      // The folder rule also covers projects that were registered before the policy was set.
      if (!policy.allowsFolder(project.rootPath)) {
        throw new InputError(
          "Your organization's policy does not allow agents to work in this folder.",
          "POLICY_FOLDER_NOT_ALLOWED",
          403,
          "Open a folder inside a location your administrator has allowed.",
        );
      }
      const title = input.title && input.title.trim().length > 0 ? input.title.trim() : compactTitle(input.prompt);
      const timestamp = now();
      const previewId = id("tpv");
      const planningState = await refreshAdaptersIfStale();
    const planningProfiles = planningState.agentProfiles.filter(p => policy.allowsAgent(p.adapterId) &&
      (!p.codexAccount || p.codexAccount.state === "ready"));
    const availableProfile = (id: string) => {
      const profile = planningState.agentProfiles.find(p => p.id === id);
      return profile?.codexAccount && profile.codexAccount.state !== "ready"
        ? nextAccounts(planningProfiles, id)[0]?.id ?? id : id;
    };
    const plan = await supervisor.planTask({
      taskId: previewId,
      projectId: project.id,
      title,
      prompt: input.prompt,
      cwd: project.rootPath,
      adapters: planningState.adapters.filter((adapter) => policy.allowsAgent(adapter.id)),
      profiles: planningProfiles,
      primaryProfileId: availableProfile(project.primaryAgentProfileId),
      orchestrationPolicy: normalizeOrchestrationPolicy({
        ...project.orchestration,
        workerProfileIds: project.orchestration.workerProfileIds.map(availableProfile),
        maxWorkerCount: input.maxWorkerCount ?? project.orchestration.maxWorkerCount,
      }),
      handovers: planningState.handoverRecords.filter((handover) => handover.projectId === project.id),
      decisions: planningState.decisionRecords.filter((decision) => decision.projectId === project.id),
      attachedSkillIds: input.attachedSkillIds ?? [],
    });

    return {
      id: previewId,
      projectId: project.id,
      title,
      prompt: input.prompt,
      status: "pending",
      supervisorId: plan.supervisorId,
      delegationPlan: plan.delegationPlan,
      attachedSkillIds: input.attachedSkillIds ?? [],
      steps: plan.steps.map((step) => {
        const previewStep: TaskPreviewStep = {
          id: id("pst"),
          previewId,
          projectId: project.id,
          profileId: step.profileId,
          adapterId: step.adapterId,
          orchestrationRole: step.orchestrationRole,
          stage: step.stage,
          workerAssignmentId: step.workerAssignmentId,
          workerAssignments: step.workerAssignments,
          title: step.title,
          prompt: step.prompt,
          mutating: step.mutating,
          requiresApproval: step.requiresApproval,
          approvalDescription: step.approvalDescription,
          routeDecision: step.routeDecision,
          risks: classifyApprovalAction(previewStepAction(project, step.adapterId, step.profileId, step.prompt, step.mutating)),
          attachedSkillIds: step.attachedSkillIds ?? input.attachedSkillIds ?? [],
        };
        return previewStep;
      }),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  function previewStepAction(
    project: Project,
    adapterId: AgentKind,
    profileId: AgentProfileId | undefined,
    prompt: string,
    mutating: boolean,
  ): ApprovalRequest["action"] {
    return {
      kind: "agent_turn",
      adapterId,
      profileId,
      prompt,
      cwd: project.rootPath,
      mutating,
    };
  }

  function approveTaskPreview(previewId: string, approvedBy: "person" | "api-caller" = "person"): Task {
    const preview = store.snapshot().taskPreviews.find((candidate) => candidate.id === previewId);
    if (!preview) {
      throw new InputError("Task preview not found");
    }
    if (preview.status !== "pending") {
      throw new InputError(`Task preview is already ${preview.status}`);
    }

    const timestamp = now();
    let task: Task = {
      id: id("task"),
      projectId: preview.projectId,
      title: preview.title,
      prompt: preview.prompt,
      status: "planning",
      supervisorId: preview.supervisorId,
      attachedSkillIds: preview.attachedSkillIds,
      delegationPlan: materializeDelegationPlan(preview),
      leadVerdicts: [],
      steps: preview.steps.map((step) => ({
        id: id("step"),
        taskId: "",
        projectId: preview.projectId,
        profileId: step.profileId,
        adapterId: step.adapterId,
        orchestrationRole: step.orchestrationRole,
        stage: step.stage,
        workerAssignmentId: step.workerAssignmentId,
        workerAssignments: step.workerAssignments,
        title: step.title,
        prompt: step.prompt,
        status: step.requiresApproval ? "awaiting_approval" : "queued",
        routeDecision: step.routeDecision,
        attachedSkillIds: step.attachedSkillIds,
        createdAt: timestamp,
        updatedAt: timestamp,
      })),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    task.steps = task.steps.map((step) => ({
      ...step,
      taskId: task.id,
    }));
    task.status = rollupTaskStatus(task.steps);
    store.upsertTask(task);
    publish("task.created", task, task.projectId);
    recordDecision({
      projectId: task.projectId,
      taskId: task.id,
      actor: approvedBy === "api-caller" ? "system" : "supervisor",
      category: "plan",
      title: approvedBy === "api-caller" ? "Plan approved automatically for an API caller" : "Supervisor plan approved",
      rationale: `${approvedBy === "api-caller" ? "No person reviewed this plan: it was created and approved in one request. " : ""}Created ${task.steps.length} delegated step(s): ${task.steps
        .map((step) => `${step.title} via ${step.routeDecision?.selectedLabel ?? step.adapterId}`)
        .join("; ")}.`,
    });

    for (const step of task.steps) {
      if (step.routeDecision) {
        recordDecision({
          projectId: task.projectId,
          taskId: task.id,
          stepId: step.id,
          adapterId: step.adapterId,
          profileId: step.profileId,
          actor: "supervisor",
          category: "routing",
          title: `Routed ${step.title}`,
          rationale: step.routeDecision.reason,
        });
      }

      const previewStep = preview.steps.find((candidate) => candidate.title === step.title && candidate.adapterId === step.adapterId);
      const session = buildSession(task, step, previewStep?.requiresApproval ? "awaiting_approval" : "queued");
      store.upsertSession(session);
      publish("session.created", session, session.projectId);
      task = attachSessionToStep(task.id, step.id, session.id);

      if (previewStep?.requiresApproval) {
        const approval = createApproval(
          task,
          { ...step, sessionId: session.id },
          session,
          previewStep.mutating,
          previewStep.approvalDescription ?? "Approve this delegated agent turn.",
        );
        store.upsertApproval(approval);
        publish("approval.created", approval, approval.projectId);
        recordDecision({
          projectId: task.projectId,
          taskId: task.id,
          sessionId: session.id,
          stepId: step.id,
          approvalId: approval.id,
          adapterId: approval.adapterId,
          profileId: approval.profileId,
          actor: "system",
          category: "approval",
          title: "Approval requested",
          rationale: approval.description,
        });
        appendSessionEvent(session.id, "warning", "Waiting for human approval before this agent turn can run.");
      } else {
        appendSessionEvent(session.id, "info", "Read-only delegated turn queued by staged supervisor.");
      }
    }

    checkReserve();
    scheduleNextDelegatedTurn(task.id);

    store.updateTaskPreview(preview.id, (existingPreview) => ({
      ...existingPreview,
      status: "approved",
      approvedTaskId: task.id,
      updatedAt: now(),
    }));
    publish("task.preview.updated", store.snapshot().taskPreviews.find((candidate) => candidate.id === preview.id), preview.projectId);
    return store.snapshot().tasks.find((candidate) => candidate.id === task.id) ?? task;
  }

  app.patch("/api/settings", (request, response) => {
    const body = (isRecord(request.body) ? request.body : {}) as UpdateSettingsRequest;
    if (body.liveExecutionEnabled === true && policy.summary.liveExecutionBlocked) {
      response.status(403).json({
        error: "Your organization's policy does not allow agents to run on this computer.",
        code: "POLICY_LIVE_EXECUTION_BLOCKED",
        recoveryAction: "Ask your administrator if you need this changed.",
      });
      return;
    }
    if (body.updateCheckEnabled === true && policy.summary.updateCheckBlocked) {
      response.status(403).json({
        error: "Your organization's policy switches off the check for new versions on this computer.",
        code: "POLICY_UPDATE_CHECK_BLOCKED",
        recoveryAction: "Ask your administrator if you need this changed.",
      });
      return;
    }
    if (body.scriptedPlanStartEnabled === true && policy.summary.scriptedPlanStartBlocked) {
      response.status(403).json({
        error: "Your organization's policy does not allow a plan to start without a person reading it.",
        code: "POLICY_SCRIPTED_PLAN_START_BLOCKED",
        recoveryAction: "Ask your administrator if you need this changed.",
      });
      return;
    }
    const scriptedStartBefore = store.snapshot().globalSettings.scriptedPlanStartEnabled === true;
    if (typeof body.scriptedPlanStartEnabled === "boolean" && body.scriptedPlanStartEnabled !== scriptedStartBefore) {
      audit.append({
        actor: "human",
        action: body.scriptedPlanStartEnabled
          ? "Starting a plan without a person reading it switched on"
          : "Starting a plan without a person reading it switched off",
        category: "manual",
      });
    }
    const updateCheckBefore = store.snapshot().globalSettings.updateCheckEnabled !== false;
    if (typeof body.updateCheckEnabled === "boolean" && body.updateCheckEnabled !== updateCheckBefore) {
      audit.append({
        actor: "human",
        action: body.updateCheckEnabled ? "Check for new versions switched on" : "Check for new versions switched off",
        category: "manual",
      });
    }
    const liveBefore = store.snapshot().globalSettings.liveExecutionEnabled;
    if (typeof body.liveExecutionEnabled === "boolean" && body.liveExecutionEnabled !== liveBefore) {
      audit.append({
        actor: "human",
        action: body.liveExecutionEnabled ? "Connected agents switched on" : "Connected agents switched off",
        category: "manual",
      });
    }
    const updated = store.updateGlobalSettings((settings) => ({
      ...settings,
      liveExecutionEnabled:
        typeof body.liveExecutionEnabled === "boolean" ? body.liveExecutionEnabled : settings.liveExecutionEnabled,
      updateCheckEnabled:
        typeof body.updateCheckEnabled === "boolean" ? body.updateCheckEnabled : settings.updateCheckEnabled,
      scriptedPlanStartEnabled:
        typeof body.scriptedPlanStartEnabled === "boolean" ? body.scriptedPlanStartEnabled : settings.scriptedPlanStartEnabled,
      appMode: body.appMode === "demo" || body.appMode === "workspace" ? body.appMode : settings.appMode,
      onboarding: body.onboarding
        ? {
            ...settings.onboarding,
            ...body.onboarding,
            version: 1,
          }
        : settings.onboarding,
    }));
    checkForUpdateIfDue();
    response.json(updated);
  });

  app.post("/api/setup/complete", (request, response) => {
    const enableLive = isRecord(request.body) && request.body.liveExecutionEnabled === true && !policy.summary.liveExecutionBlocked;
    const completedAt = now();
    audit.append({
      actor: "human",
      action: enableLive ? "Setup finished with connected agents switched on" : "Setup finished with connected agents switched off",
      category: "manual",
    });
    const updated = store.updateGlobalSettings((settings) => ({
      ...settings,
      liveExecutionEnabled: enableLive,
      appMode: "workspace",
      onboarding: {
        ...settings.onboarding,
        version: 1,
        status: "completed",
        currentStep: "finish",
        completedAt,
        liveExecutionConsentAt: enableLive ? completedAt : settings.onboarding.liveExecutionConsentAt,
      },
    }));
    response.json(updated);
  });

  app.post("/api/setup/safe-test", async (_request, response, next) => {
    try {
      const state = await refreshAdapters();
      const ready = state.providerDiagnostics.filter((diagnostic) => diagnostic.status === "ready");
      const checkedAt = now();
      store.updateGlobalSettings((settings) => ({
        ...settings,
        onboarding: { ...settings.onboarding, safeTestCompletedAt: checkedAt },
      }));
      response.json({ ok: ready.length > 0, ready, checkedAt });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/providers/check-all", async (_request, response, next) => {
    try {
      response.json((await refreshAdapters()).providerDiagnostics);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/providers/:id/check", async (request, response, next) => {
    try {
      const state = await refreshAdapters();
      const diagnostic = state.providerDiagnostics.find((candidate) => candidate.adapterId === request.params.id);
      if (!diagnostic) throw new InputError("Provider was not found.", "PROVIDER_NOT_FOUND", 404, "Check installed providers again.");
      response.json(diagnostic);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/providers/:id/action", async (request, response, next) => {
    try {
      const action = isRecord(request.body) ? request.body.action : undefined;
      const allowed: ProviderConnectionAction[] = ["recheck", "sign_in", "open_app", "install", "enable"];
      if (typeof action !== "string" || !allowed.includes(action as ProviderConnectionAction)) {
        throw new InputError("Choose a valid provider action.", "INVALID_PROVIDER_ACTION");
      }
      const adapterId = request.params.id;
      if (!isAgentKind(adapterId)) throw new InputError("Provider was not found.", "PROVIDER_NOT_FOUND", 404);
      if (managed && adapterId === "codex" && action === "sign_in") throw new InputError("Manage sign-ins in Codex Extra.");
      if (action === "enable") {
        const profile = store.snapshot().agentProfiles.find((candidate) => candidate.adapterId === request.params.id);
        if (profile) store.updateAgentProfile(profile.id, (candidate) => ({ ...candidate, enabled: true, updatedAt: now() }));
      }
      const handled = action !== "recheck" && action !== "enable" && options.providerActionHandler
        ? await options.providerActionHandler(adapterId, action as ProviderConnectionAction)
        : undefined;
      const state = await refreshAdapters();
      const diagnostic = state.providerDiagnostics.find((candidate) => candidate.adapterId === request.params.id);
      if (!diagnostic) throw new InputError("Provider was not found.", "PROVIDER_NOT_FOUND", 404);
      const instructions = handled?.instructions ?? (action === "sign_in"
        ? `Finish signing in with ${diagnostic.label}, then choose Check again.`
        : action === "open_app"
          ? `Open ${diagnostic.label}, then choose Check again.`
          : action === "install"
            ? `Install ${diagnostic.label} from its official website, then choose Check again.`
            : undefined);
      response.json({ diagnostic, instructions, launched: handled?.launched ?? false });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/demo/start", (_request, response) => {
    store.updateGlobalSettings((settings) => ({ ...settings, appMode: "demo" }));
    response.json(demo.start(store.snapshot()));
  });

  app.post("/api/demo/reset", (_request, response) => {
    response.json(demo.reset(store.snapshot()));
  });

  app.post("/api/demo/exit", (_request, response) => {
    demo.stop();
    const state = store.updateGlobalSettings((settings) => ({ ...settings, appMode: "workspace" }));
    checkForUpdateIfDue();
    response.json(state);
  });

  // Asked for by the cockpit when Task info opens. It answers at once when the figures are fresh.
  app.post("/api/usage/refresh", async (_request, response, next) => {
    try {
      const { refreshed, state } = await refreshUsageIfStale();
      response.json({ refreshed, limits: state.adapters.map((adapter) => adapter.limits) });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/health", async (_request, response, next) => {
    try {
      const state = await refreshAdapters();
      response.json({
        ok: true,
        server: state.server,
        liveAgentsEnabled: state.liveAgentsEnabled,
        adapters: state.adapters,
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/state", (_request, response) => {
    response.json({ ...(demo.active() ? demo.snapshot() : store.snapshot()), policy: policy.summary, update: updateNotice() });
  });

  let changingAccount = false;
  app.post("/api/codex-accounts/:slot", async (request, response, next) => {
    if (managed) return response.status(409).json({ error: "Manage these accounts in Codex Extra." });
    if (changingAccount) return response.status(409).json({ error: "Finish the current Codex account change first." });
    changingAccount = true;
    try {
      const action = isRecord(request.body) ? request.body.action : undefined;
      if (!/^[2-5]$/.test(request.params.slot) || (action !== "sign_in" && action !== "enable" && action !== "disable")) {
        throw new InputError("Choose an additional Codex account from 2 to 5.");
      }
      const slot = Number(request.params.slot);
      const state = store.snapshot();
      const slots = state.globalSettings.codexAccountSlots ?? [];
      if (demo.active() || !policy.allowsAgent("codex") || policy.summary.liveExecutionBlocked ||
          (action !== "disable" && !providerProbesEnabled && !options.codexAccountFactory)) {
        throw new InputError("Leave Demo and enable Codex usage checks before connecting accounts.");
      }
      if (action === "enable" && !accounts.hasSavedHome(slot)) {
        throw new InputError("No saved Codex login in that slot yet. Choose Sign in.");
      }
      if (action === "sign_in" && slots.includes(slot)) {
        throw new InputError("Disable this slot before changing its sign-in.");
      }
      if (state.sessions.some(s => s.adapterId === "codex" && slotOf(s.profileId) === slot &&
        (activeTurns.has(s.id) || ["running", "awaiting_approval", "queued", "planning"].includes(s.status)))) {
        throw new InputError("Finish or recover this account's active tasks first.");
      }
      if (action === "sign_in") {
        const signedIn = await new Promise<boolean>((resolve, reject) => {
          void accounts.signIn(slot, resolve).catch(reject);
        });
        if (!signedIn) throw new InputError("Codex sign-in did not finish. Try again in Settings.");
        if (demo.active()) throw new InputError("Leave Demo and enable the saved account.");
      }
      const selected = new Set(slots);
      if (action === "disable") selected.delete(slot);
      else selected.add(slot);
      // Don't race an existing poll or retain its readings for an account that was just changed.
      await refreshInFlight?.promise.catch(() => undefined);
      store.updateGlobalSettings(settings => ({ ...settings, codexAccountSlots: [...selected].sort() }));
      if (action === "disable") await accounts.drop(slot);
      await refreshAdapters();
      audit.append({ actor: "human", category: "manual", action: "Codex account " + slot +
        (action === "disable" ? " disabled" : " enabled") });
      response.json({ slot, enabled: selected.has(slot) });
    } catch (error) {
      next(error);
    } finally {
      changingAccount = false;
    }
  });

  app.get("/api/profiles", (_request, response) => {
    response.json(store.snapshot().agentProfiles);
  });

  app.post("/api/projects/select-folder", async (_request, response, next) => {
    try {
      const selectedPath = await (options.folderSelector ?? selectNativeProjectFolder)();
      response.json(selectedPath ? { path: selectedPath, cancelled: false } : { cancelled: true });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/projects", async (request, response, next) => {
    try {
      const requestedPath = assertNonEmptyString(isRecord(request.body) ? request.body.rootPath : undefined, "rootPath").trim();
      if (!isAbsolute(requestedPath)) {
        throw new InputError(
          "Enter the full path to the folder.",
          "PROJECT_PATH_NOT_ABSOLUTE",
          400,
          "Start from the drive or the root, for example C:\\Users\\you\\Projects\\my-app.",
        );
      }
      const rootPath = resolve(requestedPath);
      if (!policy.allowsFolder(rootPath)) {
        throw new InputError(
          "Your organization's policy does not allow projects in this folder.",
          "POLICY_FOLDER_NOT_ALLOWED",
          403,
          "Choose a folder inside a location your administrator has allowed.",
        );
      }
      const metadata = await stat(rootPath).catch(() => undefined);
      if (!metadata?.isDirectory()) {
        throw new InputError(
          "That folder does not exist.",
          "PROJECT_FOLDER_NOT_FOUND",
          400,
          "Check the path or choose a different folder.",
        );
      }

      const timestamp = now();
      const body = isRecord(request.body) ? request.body : {};
      const comparableRoot = process.platform === "win32" ? rootPath.toLowerCase() : rootPath;
      const existing = store.snapshot().projects.find((project) => {
        const comparable = process.platform === "win32" ? resolve(project.rootPath).toLowerCase() : resolve(project.rootPath);
        return comparable === comparableRoot;
      });
      if (existing) {
        // The folder exists, so a project that was removed or marked missing is open again, with its tasks.
        const reopened =
          existing.status === "active"
            ? existing
            : (store.updateProject(existing.id, (project) => ({ ...project, status: "active", lastOpenedAt: timestamp, updatedAt: timestamp })) ?? existing);
        store.setActiveProject(reopened.id);
        if (reopened !== existing) publish("project.updated", reopened, reopened.id);
        response.json(reopened);
        return;
      }
      const overlapping = store.snapshot().projects.find((project) => {
        const comparable = process.platform === "win32" ? resolve(project.rootPath).toLowerCase() : resolve(project.rootPath);
        return comparableRoot.startsWith(`${comparable}${sep}`) || comparable.startsWith(`${comparableRoot}${sep}`);
      });
      if (overlapping && body.confirmNested !== true) {
        throw new InputError(
          `This folder overlaps the registered project “${overlapping.name}”.`,
          "NESTED_PROJECT",
          409,
          "Confirm that you want both folders registered.",
        );
      }
      const primaryAgentProfileId =
        typeof body.primaryAgentProfileId === "string"
          ? body.primaryAgentProfileId
          : store.snapshot().globalSettings.defaultPrimaryAgentProfileId;
      const orchestration = isRecord(body.orchestration)
        ? normalizeOrchestrationPolicy(body.orchestration)
        : normalizeOrchestrationPolicy(undefined);
      const project: Project = {
        id: id("proj"),
        name: typeof body.name === "string" && body.name.trim().length > 0 ? body.name.trim() : basename(rootPath),
        rootPath,
        primaryAgentProfileId,
        orchestration,
        status: "active",
        configSource: existsSync(resolve(rootPath, ".agent_ctrl", "config.json")) ? "project-file" : "global",
        lastOpenedAt: timestamp,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      store.upsertProject(project);
      audit.append({ actor: "human", action: "Project folder added", category: "manual", projectId: project.id, detail: project.name });
      publish("project.created", project, project.id);
      response.status(201).json(project);
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/projects/:id", (request, response, next) => {
    try {
      const body = isRecord(request.body) ? request.body : {};
      const updated = store.updateProject(request.params.id, (project) => ({
        ...project,
        name: typeof body.name === "string" && body.name.trim().length > 0 ? body.name.trim() : project.name,
        primaryAgentProfileId:
          typeof body.primaryAgentProfileId === "string" ? body.primaryAgentProfileId : project.primaryAgentProfileId,
        orchestration: isRecord(body.orchestration)
          ? normalizeOrchestrationPolicy({ ...project.orchestration, ...body.orchestration })
          : project.orchestration,
        pinned: typeof body.pinned === "boolean" ? body.pinned : project.pinned,
        status:
          body.status === "active" || body.status === "archived" || body.status === "missing" ? body.status : project.status,
        updatedAt: now(),
      }));
      if (!updated) {
        response.status(404).json({ error: "Project not found" });
        return;
      }
      publish("project.updated", updated, updated.id);
      response.json(updated);
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/projects/:id/orchestration", (request, response, next) => {
    try {
      const body = isRecord(request.body) ? request.body : {};
      const updated = store.updateProject(request.params.id, (project) => ({
        ...project,
        orchestration: normalizeOrchestrationPolicy({ ...project.orchestration, ...body }),
        updatedAt: now(),
      }));
      if (!updated) {
        response.status(404).json({ error: "Project not found" });
        return;
      }
      publish("project.updated", updated, updated.id);
      recordDecision({
        projectId: updated.id,
        actor: "human",
        category: "budget",
        title: "Orchestration policy updated",
        rationale: `Max workers ${updated.orchestration.maxWorkerCount}; ${updated.orchestration.leadMode}; ${updated.orchestration.optimizationMode}.`,
      });
      response.json(updated);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/projects/:id/activate", (request, response) => {
    const project = store.snapshot().projects.find((candidate) => candidate.id === request.params.id);
    if (!project) {
      response.status(404).json({ error: "Project not found" });
      return;
    }

    const updated = store.updateProject(project.id, (existingProject) => ({
      ...existingProject,
      lastOpenedAt: now(),
      updatedAt: now(),
    }));
    store.setActiveProject(project.id);
    const lock = store.snapshot().projectLocks[project.id] ?? { projectId: project.id, queue: [] };
    store.setWorkspaceLock(lock);
    publish("project.updated", updated ?? project, project.id);
    response.json(store.snapshot());
  });

  app.post("/api/projects/:id/remove", (request, response) => {
    const project = store.updateProject(request.params.id, (candidate) => ({
      ...candidate,
      status: "archived",
      updatedAt: now(),
    }));
    if (!project) {
      response.status(404).json({ error: "Project not found", code: "PROJECT_NOT_FOUND" });
      return;
    }
    audit.append({ actor: "human", action: "Project removed from agent_ctrl", category: "manual", projectId: project.id, detail: project.name });
    const state = store.snapshot();
    if (state.activeProjectId === project.id) {
      const fallback = state.projects.find((candidate) => candidate.id !== project.id && candidate.status === "active");
      if (fallback) store.setActiveProject(fallback.id);
    }
    publish("project.updated", project, project.id);
    response.json(project);
  });

  app.post("/api/projects/:id/relocate", async (request, response, next) => {
    try {
      const requestedPath = assertNonEmptyString(isRecord(request.body) ? request.body.rootPath : undefined, "rootPath").trim();
      if (!isAbsolute(requestedPath)) {
        throw new InputError("Enter the full path to the folder.", "PROJECT_PATH_NOT_ABSOLUTE", 400, "Start from the drive or the root.");
      }
      const rootPath = resolve(requestedPath);
      if (!policy.allowsFolder(rootPath)) {
        throw new InputError(
          "Your organization's policy does not allow projects in this folder.",
          "POLICY_FOLDER_NOT_ALLOWED",
          403,
          "Choose a folder inside a location your administrator has allowed.",
        );
      }
      const metadata = await stat(rootPath).catch(() => undefined);
      if (!metadata?.isDirectory()) throw new InputError("Choose an existing folder.", "PROJECT_FOLDER_MISSING", 400);
      const comparableRoot = process.platform === "win32" ? rootPath.toLowerCase() : rootPath;
      const duplicate = store.snapshot().projects.find((project) => {
        const comparable = process.platform === "win32" ? resolve(project.rootPath).toLowerCase() : resolve(project.rootPath);
        return project.id !== request.params.id && comparable === comparableRoot;
      });
      if (duplicate) throw new InputError(`That folder is already registered as “${duplicate.name}”.`, "DUPLICATE_PROJECT", 409, "Open the existing project instead.");
      const updated = store.updateProject(request.params.id, (project) => ({
        ...project,
        rootPath,
        name: isRecord(request.body) && typeof request.body.name === "string" && request.body.name.trim() ? request.body.name.trim() : basename(rootPath),
        status: "active",
        updatedAt: now(),
      }));
      if (!updated) throw new InputError("Project not found.", "PROJECT_NOT_FOUND", 404);
      store.setActiveProject(updated.id);
      publish("project.updated", updated, updated.id);
      response.json(updated);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/profiles", (request, response, next) => {
    try {
      const body = isRecord(request.body) ? request.body : {};
      const providerType =
        body.providerType === "codex" ||
        body.providerType === "claude" ||
        body.providerType === "antigravity" ||
        body.providerType === "ollama" ||
        body.providerType === "custom"
          ? body.providerType
          : "ollama";
      const label = assertNonEmptyString(body.label, "label");
      const adapterId = providerType === "custom" ? "ollama" : providerType;
      const adapter = store.snapshot().adapters.find((candidate) => candidate.id === adapterId);
      const profile = createAgentProfile({
        providerType,
        label,
        model: typeof body.model === "string" ? body.model : undefined,
        command: typeof body.command === "string" ? body.command : undefined,
        argsTemplate: Array.isArray(body.argsTemplate)
          ? body.argsTemplate.filter((arg): arg is string => typeof arg === "string")
          : undefined,
        enabled: typeof body.enabled === "boolean" ? body.enabled : true,
        adapter,
      });
      if (body.quotaFamily === "gemini" || body.quotaFamily === "claude_gpt" || body.quotaFamily === "default") {
        profile.quotaFamily = body.quotaFamily;
      }
      if (body.executionMode === "managed" || body.executionMode === "managed_read_only" || body.executionMode === "interactive_handoff" || body.executionMode === "disabled") {
        profile.executionMode = body.executionMode;
      }
      store.upsertAgentProfile(profile);
      publish("profile.created", profile);
      response.status(201).json(profile);
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/profiles/:id", (request, response, next) => {
    try {
      const body = isRecord(request.body) ? request.body : {};
      if (request.params.id.startsWith("codex/account/")) throw new InputError("Manage Codex accounts in Settings.");
      const updated = store.updateAgentProfile(request.params.id, (profile) => ({
        ...profile,
        label: typeof body.label === "string" && body.label.trim().length > 0 ? body.label.trim() : profile.label,
        model: typeof body.model === "string" ? body.model : profile.model,
        command: typeof body.command === "string" ? body.command : profile.command,
        argsTemplate: Array.isArray(body.argsTemplate)
          ? body.argsTemplate.filter((arg): arg is string => typeof arg === "string")
          : profile.argsTemplate,
        enabled: typeof body.enabled === "boolean" ? body.enabled : profile.enabled,
        quotaFamily:
          body.quotaFamily === "gemini" || body.quotaFamily === "claude_gpt" || body.quotaFamily === "default"
            ? body.quotaFamily
            : profile.quotaFamily,
        executionMode:
          body.executionMode === "managed" || body.executionMode === "managed_read_only" || body.executionMode === "interactive_handoff" || body.executionMode === "disabled"
            ? body.executionMode
            : profile.executionMode,
        updatedAt: now(),
      }));
      if (!updated) {
        response.status(404).json({ error: "Profile not found" });
        return;
      }
      publish("profile.updated", updated);
      response.json(updated);
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/skills", async (_request, response, next) => {
    try {
      response.json(await refreshSkills());
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/ollama/models", async (_request, response, next) => {
    try {
      response.json(await listOllamaModels());
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/events", (_request, response) => {
    response.status(426).json({
      error: "Use a WebSocket connection for /api/events.",
    });
  });

  app.post("/api/tasks/preview", async (request, response, next) => {
    try {
      const prompt = assertNonEmptyString(isRecord(request.body) ? request.body.prompt : undefined, "prompt");
      const title =
        isRecord(request.body) && typeof request.body.title === "string" && request.body.title.trim().length > 0
          ? request.body.title.trim()
          : compactTitle(prompt);
      const projectId = isRecord(request.body) && typeof request.body.projectId === "string" ? request.body.projectId : undefined;
      const attachedSkillIds =
        isRecord(request.body) && Array.isArray(request.body.attachedSkillIds)
          ? request.body.attachedSkillIds.filter((skillId): skillId is string => typeof skillId === "string")
          : [];
      const maxWorkerCount =
        isRecord(request.body) && typeof request.body.maxWorkerCount === "number" ? request.body.maxWorkerCount : undefined;
      let preview: TaskPreview;
      if (isRecord(request.body) && request.body.worktrees !== undefined) {
        const project = store.snapshot().projects.find((p) => p.id === projectId);
        if (!project || project.status !== "active" || project.worktree || !policy.allowsFolder(project.rootPath)) {
          throw new InputError("Choose the original project folder to create parallel tasks.");
        }
        const state = await refreshAdaptersIfStale();
        const simulated = !state.liveAgentsEnabled;
        const base = simulated ? "simulation" : await head(project);
        preview = worktreePlan(request.body.worktrees, project, state.agentProfiles.filter((p) => policy.allowsAgent(p.adapterId)),
          base, simulated, title, prompt, attachedSkillIds);
      } else {
        preview = await buildTaskPreview({ projectId, title, prompt, attachedSkillIds, maxWorkerCount });
      }
      recordDecision({
        projectId: preview.projectId,
        actor: "supervisor",
        category: "plan",
        title: "Task preview created",
        rationale: `Previewed ${preview.steps.length} delegated step(s) for ${preview.title}.`,
      });
      store.upsertTaskPreview(preview);
      publish("task.preview.created", preview, preview.projectId);
      response.status(201).json(preview);
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/task-previews/:id", (request, response, next) => {
    try {
      const body = isRecord(request.body) ? request.body : {};
      if (store.snapshot().taskPreviews.some((p) => p.id === request.params.id && p.worktrees)) {
        throw new InputError("Cancel and recreate this worktree plan to change assignments.");
      }
      const requestedProfileIds = [
        body.leadProfileId,
        ...(Array.isArray(body.workerOverrides) ? body.workerOverrides : []).map((override) => (isRecord(override) ? override.profileId : undefined)),
        ...(Array.isArray(body.stepOverrides) ? body.stepOverrides : []).map((override) => (isRecord(override) ? override.profileId : undefined)),
      ].filter((value): value is string => typeof value === "string");
      const blockedProfile = requestedProfileIds.map((profileId) => profileForId(profileId)).find((profile) => profile && !policy.allowsAgent(profile.adapterId));
      if (blockedProfile) {
        throw new InputError(
          `${blockedProfile.label} is turned off by your organization's policy.`,
          "POLICY_AGENT_NOT_ALLOWED",
          403,
          "Choose an agent your organization allows.",
        );
      }
      const updated = store.updateTaskPreview(request.params.id, (preview) => {
        const attachedSkillIds = Array.isArray(body.attachedSkillIds)
          ? body.attachedSkillIds.filter((skillId): skillId is string => typeof skillId === "string")
          : preview.attachedSkillIds;
        const stepOverrides = Array.isArray(body.stepOverrides) ? body.stepOverrides : [];
        const workerOverrides = Array.isArray(body.workerOverrides) ? body.workerOverrides : [];
        const leadProfile = typeof body.leadProfileId === "string" ? profileForId(body.leadProfileId) : undefined;
        const overriddenWorkers = preview.delegationPlan
          ? preview.delegationPlan.workers.map((worker) => {
              const override = workerOverrides.find(
                (candidate): candidate is Record<string, unknown> =>
                  isRecord(candidate) && candidate.assignmentId === worker.id,
              );
              if (!override || override.disabled === true) {
                return worker;
              }
              const profile = typeof override.profileId === "string" ? profileForId(override.profileId) : undefined;
              const adapterId = isAgentKind(override.adapterId) ? override.adapterId : profile?.adapterId ?? worker.adapterId;
              return {
                ...worker,
                profileId: profile?.id ?? worker.profileId,
                adapterId,
                routeDecision: {
                  ...worker.routeDecision,
                  selectedAdapterId: adapterId,
                  selectedProfileId: profile?.id ?? worker.routeDecision.selectedProfileId,
                  selectedLabel: profile?.label ?? worker.routeDecision.selectedLabel,
                  reason: profile
                    ? `You chose ${profile.label}. ${worker.routeDecision.reason}`
                    : worker.routeDecision.reason,
                },
                quotaRationale: profile ? `You chose ${profile.label} for this step.` : worker.quotaRationale,
                approvalDescription:
                  profile && worker.approvalDescription
                    ? `${profile.label} needs approval for ${worker.title.toLowerCase()}. You chose ${profile.label} for this step.`
                    : worker.approvalDescription,
              };
            })
          : undefined;
        return {
          ...preview,
          title: typeof body.title === "string" && body.title.trim().length > 0 ? body.title.trim() : preview.title,
          attachedSkillIds,
          delegationPlan: preview.delegationPlan
            ? {
                ...preview.delegationPlan,
                leadProfileId: leadProfile?.id ?? preview.delegationPlan.leadProfileId,
                leadAdapterId: leadProfile?.adapterId ?? preview.delegationPlan.leadAdapterId,
                leadLabel: leadProfile?.label ?? preview.delegationPlan.leadLabel,
                workers: overriddenWorkers ?? preview.delegationPlan.workers,
                maxWorkerCount:
                  typeof body.maxWorkerCount === "number"
                    ? Math.max(1, Math.min(5, Math.round(body.maxWorkerCount)))
                    : preview.delegationPlan.maxWorkerCount,
                updatedAt: now(),
              }
            : preview.delegationPlan,
          steps: preview.steps.map((step) => {
            const override = stepOverrides.find(
              (candidate): candidate is Record<string, unknown> =>
                isRecord(candidate) && candidate.stepId === step.id,
            );
            const workerOverride = step.workerAssignmentId
              ? overriddenWorkers?.find((worker) => worker.id === step.workerAssignmentId)
              : undefined;
            const leadOverride =
              leadProfile && (step.orchestrationRole === "lead" || step.orchestrationRole === "judge")
                ? leadProfile
                : undefined;
            if (!override) {
              return {
                ...step,
                profileId: leadOverride?.id ?? workerOverride?.profileId ?? step.profileId,
                adapterId: leadOverride?.adapterId ?? workerOverride?.adapterId ?? step.adapterId,
                approvalDescription: workerOverride?.approvalDescription ?? step.approvalDescription,
                workerAssignments:
                  step.orchestrationRole === "lead" || step.orchestrationRole === "judge"
                    ? overriddenWorkers ?? step.workerAssignments
                    : step.workerAssignments,
                routeDecision: leadOverride
                  ? step.routeDecision
                    ? {
                        ...step.routeDecision,
                        selectedAdapterId: leadOverride.adapterId,
                        selectedProfileId: leadOverride.id,
                        selectedLabel: leadOverride.label,
                        reason: `You chose ${leadOverride.label} as Lead. ${step.routeDecision.reason}`.trim(),
                      }
                    : step.routeDecision
                  : workerOverride
                    ? workerOverride.routeDecision
                    : step.routeDecision,
                attachedSkillIds,
              };
            }
            const profile = typeof override.profileId === "string" ? profileForId(override.profileId) : undefined;
            const adapterId = isAgentKind(override.adapterId) ? override.adapterId : profile?.adapterId ?? step.adapterId;
            const stepSkillIds = Array.isArray(override.attachedSkillIds)
              ? override.attachedSkillIds.filter((skillId): skillId is string => typeof skillId === "string")
              : attachedSkillIds;
            return {
              ...step,
              profileId: profile?.id ?? step.profileId,
              adapterId,
              attachedSkillIds: stepSkillIds,
              routeDecision: step.routeDecision
                ? {
                    ...step.routeDecision,
                    selectedAdapterId: adapterId,
                    selectedProfileId: profile?.id ?? step.routeDecision.selectedProfileId,
                    selectedLabel: profile?.label ?? step.routeDecision.selectedLabel,
                    reason: profile
                      ? `You chose ${profile.label}. ${step.routeDecision.reason}`
                      : step.routeDecision.reason,
                  }
                : step.routeDecision,
            };
          }),
          updatedAt: now(),
        };
      });
      if (!updated) {
        response.status(404).json({ error: "Task preview not found" });
        return;
      }
      for (const override of Array.isArray(body.workerOverrides) ? body.workerOverrides : []) {
        if (!isRecord(override) || override.disabled === true) continue;
        const worker = updated.delegationPlan?.workers.find((candidate) => candidate.id === override.assignmentId);
        if (!worker) continue;
        recordDecision({
          projectId: updated.projectId,
          actor: "human",
          category: "delegation",
          title: "Helper agent changed",
          rationale: `Chose ${worker.routeDecision.selectedLabel ?? worker.adapterId} for "${worker.title}" in the plan for "${updated.title}".`,
        });
      }
      publish("task.preview.updated", updated, updated.projectId);
      response.json(updated);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/task-previews/:id/cancel", (request, response) => {
    if (preparing.has(request.params.id)) return response.status(409).json({ error: "Worktrees are being prepared." });
    const updated = store.updateTaskPreview(request.params.id, (preview) => ({ ...preview, status: "cancelled", updatedAt: now() }));
    if (!updated) {
      response.status(404).json({ error: "Task preview not found" });
      return;
    }
    publish("task.preview.updated", updated, updated.projectId);
    response.json(updated);
  });

  const preparing = new Set<string>();
  app.post("/api/task-previews/:id/approve", async (request, response, next) => {
    const previewId = request.params.id;
    if (preparing.has(previewId)) return response.status(409).json({ error: "Already preparing these branches." });
    preparing.add(previewId);
    try {
      const preview = store.snapshot().taskPreviews.find((p) => p.id === previewId);
      if (!preview?.worktrees) return response.status(201).json(approveTaskPreview(previewId));
      const parent = store.snapshot().projects.find((p) => p.id === preview.projectId);
      if (!parent || preview.status !== "pending") throw new InputError("This plan is no longer available.");
      const simulated = preview.worktrees.simulated;
      const validate = () => {
        const state = store.snapshot();
        if (state.liveAgentsEnabled === simulated || demo.active() ||
          !state.projects.some((p) => p.id === parent.id && p.rootPath === parent.rootPath && p.status === "active") ||
          !state.taskPreviews.some((p) => p.id === previewId && p.status === "pending")) {
          throw new InputError("The workspace or execution mode changed. Review a new plan.");
        }
        for (const step of preview.steps) {
          checkAssignment(state.agentProfiles.find((p) => p.id === step.profileId && p.adapterId === step.adapterId && policy.allowsAgent(p.adapterId)), step.mutating, simulated);
        }
      };
      await refreshAdaptersIfStale();
      validate();
      const lanes = await prepareWorktrees(parent, preview, (folder) => policy.allowsFolder(folder), options.worktreeRoot);
      validate();
      const tasks = lanes.map((project, i) => {
        store.upsertProject(project);
        publish("project.created", project, project.id);
        audit.append({ actor: "human", action: simulated ? "Simulated worktree" : "Git worktree created",
          category: "manual", projectId: project.id, detail: project.worktree!.branch });
        const step = preview.steps[i];
        const laneId = id("tpv");
        store.upsertTaskPreview({ ...preview, id: laneId, worktrees: undefined, projectId: project.id,
          title: compactTitle(step.title), steps: [{ ...step, projectId: project.id, previewId: laneId, requiresApproval: step.mutating }] });
        return approveTaskPreview(laneId);
      });
      const updated = store.updateTaskPreview(previewId, (p) => ({ ...p, status: "approved", approvedTaskId: tasks[0].id, updatedAt: now() }));
      publish("task.preview.updated", updated, parent.id);
      response.status(201).json(tasks[0]);
    } catch (error) {
      next(error);
    } finally {
      preparing.delete(previewId);
    }
  });

  app.post("/api/tasks", async (request, response, next) => {
    try {
      const refusal = scriptedPlanStartRefusal();
      if (refusal) {
        response.status(403).json(refusal);
        return;
      }
      const prompt = assertNonEmptyString(isRecord(request.body) ? request.body.prompt : undefined, "prompt");
      const title =
        isRecord(request.body) && typeof request.body.title === "string" && request.body.title.trim().length > 0
          ? request.body.title.trim()
          : compactTitle(prompt);
      const projectId = isRecord(request.body) && typeof request.body.projectId === "string" ? request.body.projectId : undefined;
      const attachedSkillIds =
        isRecord(request.body) && Array.isArray(request.body.attachedSkillIds)
          ? request.body.attachedSkillIds.filter((skillId): skillId is string => typeof skillId === "string")
          : [];
      const maxWorkerCount =
        isRecord(request.body) && typeof request.body.maxWorkerCount === "number" ? request.body.maxWorkerCount : undefined;
      const preview = await buildTaskPreview({ projectId, title, prompt, attachedSkillIds, maxWorkerCount });
      store.upsertTaskPreview(preview);
      publish("task.preview.created", preview, preview.projectId);
      const task = approveTaskPreview(preview.id, "api-caller");
      response.status(201).json(task);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/tasks/:id/replan", async (request, response, next) => {
    try {
      const task = store.snapshot().tasks.find((candidate) => candidate.id === request.params.id);
      if (!task) {
        response.status(404).json({ error: "Task not found" });
        return;
      }

      const body = isRecord(request.body) ? request.body : {};
      const prompt =
        typeof body.prompt === "string" && body.prompt.trim().length > 0
          ? `${task.prompt}\n\nReplan note: ${body.prompt.trim()}`
          : task.prompt;
      const preview = await buildTaskPreview({
        projectId: task.projectId,
        title: `${task.title} replan`,
        prompt,
        attachedSkillIds: task.attachedSkillIds ?? [],
        maxWorkerCount:
          typeof body.maxWorkerCount === "number" ? body.maxWorkerCount : task.delegationPlan?.maxWorkerCount,
      });
      store.upsertTaskPreview(preview);
      publish("task.preview.created", preview, preview.projectId);
      recordDecision({
        projectId: task.projectId,
        taskId: task.id,
        actor: "supervisor",
        category: "delegation",
        title: "Mission replan preview created",
        rationale: preview.delegationPlan?.summary ?? `Previewed ${preview.steps.length} step(s).`,
      });
      response.status(201).json(preview);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/tasks/:id/skills", (request, response, next) => {
    try {
      const body = isRecord(request.body) ? request.body : {};
      const skillIds = Array.isArray(body.skillIds)
        ? body.skillIds.filter((skillId): skillId is string => typeof skillId === "string")
        : [];
      const stepId = typeof body.stepId === "string" ? body.stepId : undefined;
      const knownSkillIds = new Set(store.snapshot().skillDefinitions.map((skill) => skill.id));
      const filteredSkillIds = skillIds.filter((skillId) => knownSkillIds.has(skillId));
      const task = store.updateTask(request.params.id, (existingTask) => {
        if (stepId) {
          return {
            ...existingTask,
            steps: existingTask.steps.map((step) =>
              step.id === stepId
                ? {
                    ...step,
                    attachedSkillIds: filteredSkillIds,
                    updatedAt: now(),
                  }
                : step,
            ),
            updatedAt: now(),
          };
        }

        return {
          ...existingTask,
          attachedSkillIds: filteredSkillIds,
          updatedAt: now(),
        };
      });
      if (!task) {
        response.status(404).json({ error: "Task not found" });
        return;
      }

      publish("task.updated", task, task.projectId);
      recordDecision({
        projectId: task.projectId,
        taskId: task.id,
        actor: "human",
        category: "manual",
        title: "Skills attached",
        rationale: filteredSkillIds.length ? `Attached ${filteredSkillIds.length} skill(s).` : "Cleared attached skills.",
      });
      response.json(task);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/tasks/:id/archive", (request, response, next) => {
    try {
      const current = store.snapshot().tasks.find((candidate) => candidate.id === request.params.id);
      if (!current) {
        response.status(404).json({ error: "Task not found", code: "TASK_NOT_FOUND" });
        return;
      }
      if (["queued", "planning", "running", "awaiting_approval"].includes(current.status)) {
        throw new InputError(
          "This task is still working or waiting for you.",
          "TASK_IN_PROGRESS",
          409,
          "Stop the task or answer its request, then archive it.",
        );
      }
      const task = store.updateTask(current.id, (candidate) => ({
        ...candidate,
        archivedAt: now(),
        updatedAt: now(),
      }))!;
      publish("task.updated", task, task.projectId);
      response.json(task);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/tasks/:id/restore", (request, response) => {
    const task = store.updateTask(request.params.id, (candidate) => ({
      ...candidate,
      archivedAt: undefined,
      updatedAt: now(),
    }));
    if (!task) {
      response.status(404).json({ error: "Task not found", code: "TASK_NOT_FOUND" });
      return;
    }
    publish("task.updated", task, task.projectId);
    response.json(task);
  });

  app.delete("/api/tasks/:id", (request, response, next) => {
    try {
      const task = store.snapshot().tasks.find((candidate) => candidate.id === request.params.id);
      if (!task) throw new InputError("Task not found.", "TASK_NOT_FOUND", 404);
      if (!task.archivedAt) {
        throw new InputError("Archive this task before deleting its record.", "TASK_NOT_ARCHIVED", 409, "Archive the task first.");
      }
      store.deleteTaskRecords(task.id);
      // The task's records are gone from the app. What was decided on it stays in the audit log.
      audit.append({ actor: "human", action: "Task record deleted", category: "manual", projectId: task.projectId, taskId: task.id, detail: task.title });
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/tasks/:id/recover", async (request, response, next) => {
    try {
      const state = store.snapshot();
      const task = state.tasks.find((candidate) => candidate.id === request.params.id);
      if (!task) throw new InputError("Task not found.", "TASK_NOT_FOUND", 404);
      const activeSessions = state.sessions.filter(
        (session) => session.taskId === task.id && ["queued", "planning", "running", "awaiting_approval"].includes(session.status),
      );
      const unconfirmedStops: string[] = [];
      recoveringTasks.add(task.id);
      try {
      for (const session of activeSessions) {
        // "Nothing to stop" is a normal answer for stale work. An interrupt that throws is a stop that could not be confirmed.
        let interruptFailed = false;
        stoppedByRequest.add(session.id);
        const stopped = await getAdapter(session)?.interrupt(session.id).catch(() => { interruptFailed = true; return false; }) ?? false;
        if (!stopped) stoppedByRequest.delete(session.id);
        if (interruptFailed) {
          const label = state.agentProfiles.find((profile) => profile.id === session.profileId)?.label ?? session.adapterId;
          if (!unconfirmedStops.includes(label)) unconfirmedStops.push(label);
        }
        store.updateSession(session.id, (candidate) => ({ ...candidate, status: "interrupted", currentProcessId: undefined, updatedAt: now() }));
        // The step that was working, or waiting on a request this recovery cancels, will not go on by itself.
        if (session.stepId && session.status !== "queued") setStepStatus(task.id, session.stepId, "interrupted");
      }
      const stopNote = unconfirmedStops.length ? ` ${unconfirmedStops.join(" and ")} did not confirm that it stopped.` : "";
      for (const approval of state.approvals.filter((candidate) => candidate.taskId === task.id && ["pending", "approved", "executing"].includes(candidate.status))) {
        store.updateApproval(approval.id, (candidate) => ({
          ...candidate,
          status: "failed",
          error: "Stopped during task recovery.",
          updatedAt: now(),
        }));
        const projectId = approval.projectId ?? task.projectId;
        if (projectId) {
          const manager = lockManagerForProject(projectId);
          manager.releaseByApproval(approval.id);
          persistProjectLock(projectId, manager);
        }
      }
      const recovered = store.updateTask(task.id, (candidate) => ({
        ...candidate,
        status: "interrupted",
        recoveryCount: (candidate.recoveryCount ?? 0) + 1,
        lastActivityAt: now(),
        updatedAt: now(),
      }))!;
      // The continuation is saved for the step that was working, or for the latest one when nothing was.
      const taskSessions = [...state.sessions].filter((session) => session.taskId === task.id).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const latestSession = taskSessions.find((session) => session.status === "running" || session.status === "planning") ?? taskSessions[0];
      if (latestSession) createHandoverForSession({ ...latestSession, status: "interrupted" }, "manual", `The operator recovered this task after it became stuck.${stopNote}`);
      recordDecision({
        projectId: task.projectId,
        taskId: task.id,
        actor: "human",
        category: "handover",
        title: "Task recovered",
        rationale: `Stopped stale work, released pending edit access, and saved a continuation checkpoint.${stopNote}`,
      });
      publish("task.updated", recovered, recovered.projectId);
      response.json(recovered);
      } finally {
        recoveringTasks.delete(task.id);
      }
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/sessions/:id/message", async (request, response, next) => {
    try {
      const text = assertNonEmptyString(isRecord(request.body) ? request.body.text : undefined, "text");
      const session = store.snapshot().sessions.find((candidate) => candidate.id === request.params.id);
      if (!session) {
        response.status(404).json({ error: "Session not found" });
        return;
      }

      if (store.snapshot().handoverRecords.some(h => h.sessionId === session.id && h.quota && h.status === "continued")) {
        return response.status(409).json({ error: "This session was handed over. Send the message to its replacement." });
      }
      const mode: MessageMode = isRecord(request.body) && request.body.mode === "read_only" ? "read_only" : "may_modify";
      if (mode === "read_only") {
        recordDecision({
          projectId: session.projectId,
          taskId: session.taskId,
          sessionId: session.id,
          stepId: session.stepId,
          adapterId: session.adapterId,
          profileId: session.profileId,
          actor: "human",
          category: "manual",
          title: "Read-only follow-up sent",
          rationale: text,
        });
        void runSession(session.id, text, undefined, "read_only");
        response.status(202).json({ started: true, sessionId: session.id });
        return;
      }

      const approval = createManualMessageApproval(session, text, mode);
      store.upsertApproval(approval);
      publish("approval.created", approval, approval.projectId);
      recordDecision({
        projectId: session.projectId,
        taskId: session.taskId,
        sessionId: session.id,
        stepId: session.stepId,
        approvalId: approval.id,
        adapterId: session.adapterId,
        profileId: session.profileId,
        actor: "human",
        category: "manual",
        title: "Manual message requested",
        rationale: text,
      });
      appendSessionEvent(session.id, "warning", "Manual message is approval-gated before it reaches the agent.");
      response.status(202).json(approval);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/sessions/:id/interrupt", async (request, response, next) => {
    try {
      const session = store.snapshot().sessions.find((candidate) => candidate.id === request.params.id);
      if (!session) {
        response.status(404).json({ error: "Session not found" });
        return;
      }

      stoppedByRequest.add(session.id);
      let interrupted = false;
      try {
        interrupted = await getAdapter(session)?.interrupt(session.id) ?? false;
      } finally {
        if (!interrupted) stoppedByRequest.delete(session.id);
      }
      const stoppedSession = store.updateSession(session.id, (updatedSession) => ({
        ...updatedSession,
        status: interrupted ? "interrupted" : updatedSession.status,
        updatedAt: now(),
      }));
      appendSessionEvent(
        session.id,
        interrupted ? "warning" : "info",
        interrupted ? "Interrupt sent to active agent process." : "No active agent process was found.",
      );
      if (interrupted) {
        if (session.taskId && session.stepId) setStepStatus(session.taskId, session.stepId, "interrupted");
        createHandoverForSession(stoppedSession ?? session, "interruption", "Human interrupted this active agent turn.");
        recordDecision({
          projectId: session.projectId,
          taskId: session.taskId,
          sessionId: session.id,
          actor: "human",
          category: "session",
          title: "Agent stopped",
          rationale: `Stopped ${store.snapshot().agentProfiles.find((profile) => profile.id === session.profileId)?.label ?? session.adapterId} while it was working.`,
        });
      }
      publish(
        "session.updated",
        store.snapshot().sessions.find((candidate) => candidate.id === session.id),
        session.projectId,
      );
      response.json({ interrupted });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/handovers/:id/continue", (request, response, next) => {
    try {
      const handover = store.snapshot().handoverRecords.find((candidate) => candidate.id === request.params.id);
      if (!handover) {
        response.status(404).json({ error: "Handover not found" });
        return;
      }
      if (handover.status !== "pending") {
        response.status(409).json({ error: `Handover is already ${handover.status}` });
        return;
      }

      const task = store.snapshot().tasks.find((candidate) => candidate.id === handover.taskId);
      if (!task) {
        response.status(404).json({ error: "Task not found for handover" });
        return;
      }

      const body = isRecord(request.body) ? request.body : {};
      const profile = typeof body.profileId === "string" ? profileForId(body.profileId) : profileForId(handover.suggestedProfileId);
      const adapterId = isAgentKind(body.adapterId) ? body.adapterId : profile?.adapterId ?? handover.suggestedAdapterId;
      if (!adapterId) {
        response.status(400).json({ error: "No continuation adapter is available." });
        return;
      }

      const prompt =
        typeof body.prompt === "string" && body.prompt.trim().length > 0
          ? body.prompt.trim()
          : handover.nextPrompt;
      const timestamp = now();
      // The continuation takes the place of the step that stopped, so the plan carries on after it:
      // a continued Lead turn is followed by the helpers, a continued helper turn by the Lead's check.
      const stoppedStep = handover.stepId ? task.steps.find((candidate) => candidate.id === handover.stepId) : undefined;
      const replaced = stoppedStep && stoppedStep.orchestrationRole && stoppedStep.status !== "completed" ? stoppedStep : undefined;
      const step: TaskStep = {
        id: id("step"),
        taskId: task.id,
        projectId: task.projectId,
        profileId: profile?.id ?? handover.suggestedProfileId,
        adapterId,
        orchestrationRole: replaced?.orchestrationRole,
        stage: replaced?.stage,
        workerAssignmentId: replaced?.workerAssignmentId,
        workerAssignments: replaced?.workerAssignments,
        title: continuationTitle(handover.trigger),
        prompt,
        status: "awaiting_approval",
        routeDecision: handover.routeDecision,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      const session: AgentSession = {
        id: id("ses"),
        projectId: task.projectId,
        profileId: step.profileId,
        adapterId,
        taskId: task.id,
        stepId: step.id,
        title: step.title,
        status: "awaiting_approval",
        transcript: [],
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      const taskWithStep = store.updateTask(task.id, (existingTask) => ({
        ...existingTask,
        status: "awaiting_approval",
        steps: [
          ...existingTask.steps.map((existingStep) =>
            existingStep.id === replaced?.id
              ? { ...existingStep, status: "cancelled" as const, notes: "Continued in a later step.", updatedAt: timestamp }
              : existingStep,
          ),
          { ...step, sessionId: session.id },
        ],
        updatedAt: timestamp,
      }));

      if (!taskWithStep) {
        response.status(404).json({ error: "Task not found for handover" });
        return;
      }

      store.upsertSession(session);
      publish("session.created", session, session.projectId);
      publish("task.updated", taskWithStep, taskWithStep.projectId);

      const approval = createApproval(
        taskWithStep,
        { ...step, sessionId: session.id },
        session,
        handover.mutating,
        `Continue "${taskWithStep.title}" with ${handover.routeDecision?.selectedLabel ?? adapterId}.`,
      );
      store.upsertApproval(approval);
      publish("approval.created", approval, approval.projectId);

      const updatedHandover = store.updateHandover(handover.id, (existingHandover) => ({
        ...existingHandover,
        status: "continued",
        continuationSessionId: session.id,
        continuationApprovalId: approval.id,
        updatedAt: now(),
      }));
      publish("handover.updated", updatedHandover, updatedHandover?.projectId);
      recordDecision({
        projectId: task.projectId,
        taskId: task.id,
        sessionId: session.id,
        stepId: step.id,
        approvalId: approval.id,
        adapterId,
        profileId: step.profileId,
        actor: "human",
        category: "handover",
        title: "Handover continuation requested",
        rationale: approval.description,
      });
      appendSessionEvent(session.id, "warning", "Waiting for approval before continuing from handover.");

      response.status(202).json(updatedHandover);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/handovers/:id/dismiss", (request, response) => {
    const handover = store.updateHandover(request.params.id, (candidate) => ({
      ...candidate,
      status: "dismissed",
      updatedAt: now(),
    }));
    if (!handover) {
      response.status(404).json({ error: "Continuation was not found", code: "HANDOVER_NOT_FOUND" });
      return;
    }
    recordDecision({
      projectId: handover.projectId,
      taskId: handover.taskId,
      actor: "human",
      category: "handover",
      title: "Continuation declined",
      rationale: `Chose not to continue this task${handover.suggestedAdapterId ? ` with ${handover.routeDecision?.selectedLabel ?? handover.suggestedAdapterId}` : ""} for now.`,
    });
    publish("handover.updated", handover, handover.projectId);
    response.json(handover);
  });

  app.patch("/api/approvals/:id", (request, response, next) => {
    try {
      const body = isRecord(request.body) ? request.body : {};
      const updated = store.updateApproval(request.params.id, (approval) => {
        if (approval.status !== "pending") throw new InputError("Only pending approvals can be edited");
        const prompt = typeof body.prompt === "string" && body.prompt.trim() ? body.prompt.trim() : undefined;
        return {
          ...approval,
          description: typeof body.description === "string" && body.description.trim() ? body.description.trim() : approval.description,
          action: prompt && approval.action.kind === "agent_turn" ? { ...approval.action, prompt } : approval.action,
          updatedAt: now(),
        };
      });
      if (!updated) {
        response.status(404).json({ error: "Approval not found" });
        return;
      }
      publish("approval.updated", updated, updated.projectId);
      response.json(updated);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/approvals/:id/approve", async (request, response, next) => {
    try {
      if (demo.active()) {
        const result = demo.decideApproval(request.params.id, true);
        if (!result) {
          response.status(404).json({ error: "Approval not found", code: "APPROVAL_NOT_FOUND" });
          return;
        }
        response.json(result);
        return;
      }
      const approval = store.snapshot().approvals.find((candidate) => candidate.id === request.params.id);
      if (!approval) {
        response.status(404).json({ error: "Approval not found" });
        return;
      }
      // A second press of Allow, sent before the screen caught up, is the same answer again and not a fault.
      if (approval.status === "approved" || approval.status === "executing" || approval.status === "completed") {
        response.json(approval);
        return;
      }
      if (approval.status !== "pending") {
        response.status(409).json({ error: `Approval is already ${approval.status}` });
        return;
      }

      const approved = store.upsertApproval({
        ...approval,
        status: "approved",
        decidedAt: now(),
        updatedAt: now(),
      });
      publish("approval.updated", approved, approved.projectId);
      recordDecision({
        projectId: approved.projectId,
        taskId: approved.taskId,
        sessionId: approved.sessionId,
        stepId: approved.stepId,
        approvalId: approved.id,
        adapterId: approved.adapterId,
        profileId: approved.profileId,
        actor: "human",
        category: "approval",
        title: "Approval granted",
        rationale: approved.description,
      });

      // A planned step that was allowed early waits for the steps before it. The helper is given the Lead's
      // brief, so it must not start while the Lead is still writing it.
      if (waitsForEarlierSteps(approved)) {
        heldForEarlierSteps.add(approved.id);
        if (approved.sessionId) {
          appendSessionEvent(approved.sessionId, "info", "Allowed. This step starts when the steps before it have finished.");
        }
        response.json(store.snapshot().approvals.find((candidate) => candidate.id === approved.id));
        return;
      }

      startApprovedAction(approved);
      response.json(store.snapshot().approvals.find((candidate) => candidate.id === approved.id));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/approvals/:id/deny", (request, response, next) => {
    try {
      if (demo.active()) {
        const result = demo.decideApproval(request.params.id, false);
        if (!result) {
          response.status(404).json({ error: "Approval not found", code: "APPROVAL_NOT_FOUND" });
          return;
        }
        response.json(result);
        return;
      }
      const approval = store.snapshot().approvals.find((candidate) => candidate.id === request.params.id);
      if (!approval) {
        response.status(404).json({ error: "Approval not found" });
        return;
      }

      const reason =
        isRecord(request.body) && typeof request.body.reason === "string" && request.body.reason.trim().length > 0
          ? request.body.reason.trim()
          : "Denied by operator.";
      const providerResolver = providerApprovalResolvers.get(approval.id);
      if (providerResolver) {
        providerApprovalResolvers.delete(approval.id);
        providerResolver(false);
      }
      const denied = store.upsertApproval({
        ...approval,
        status: "denied",
        decisionReason: reason,
        decidedAt: now(),
        updatedAt: now(),
      });
      publish("approval.updated", denied, denied.projectId);
      recordDecision({
        projectId: denied.projectId,
        taskId: denied.taskId,
        sessionId: denied.sessionId,
        stepId: denied.stepId,
        approvalId: denied.id,
        adapterId: denied.adapterId,
        profileId: denied.profileId,
        actor: "human",
        category: "approval",
        title: "Approval denied",
        rationale: reason,
      });

      const projectId = denied.projectId ?? activeProject().id;
      const manager = lockManagerForProject(projectId);
      const release = manager.releaseByApproval(denied.id);
      persistProjectLock(projectId, manager);
      if (release.released) {
        recordDecision({
          projectId,
          taskId: denied.taskId,
          sessionId: release.released.sessionId,
          approvalId: release.released.approvalId,
          adapterId: release.released.adapterId,
          profileId: release.released.profileId,
          actor: "system",
          category: "lock",
          title: "Writer lock released",
          rationale: release.released.reason,
        });
      }

      if (denied.sessionId) {
        store.updateSession(denied.sessionId, (session) => ({
          ...session,
          status: "cancelled",
          updatedAt: now(),
        }));
        appendSessionEvent(denied.sessionId, "warning", `Approval denied: ${reason}`);
        const deniedSession = store.snapshot().sessions.find((candidate) => candidate.id === denied.sessionId);
        if (deniedSession) {
          createHandoverForSession(deniedSession, "denial", `Approval denied: ${reason}`);
        }
      }
      if (denied.taskId && denied.stepId) {
        // A planned step that was refused did not run, and the steps after it are waiting on it. It is held as
        // stopped, so the task reads as paused until the person continues it. Marked cancelled, the task read
        // as working for good, because the steps behind it stayed queued and nothing would ever start them.
        setStepStatus(denied.taskId, denied.stepId, denied.action.kind === "agent_turn" ? "interrupted" : "cancelled", reason);
      }

      if (release.acquired) {
        void executeApproval(release.acquired.approvalId);
      }

      response.json(denied);
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/projects/:id/export", (request, response, next) => {
    try {
      const state = store.snapshot();
      const project = state.projects.find((candidate) => candidate.id === request.params.id);
      if (!project) throw new InputError("Project not found.", "PROJECT_NOT_FOUND", 404);
      if (policy.summary.exportsBlocked) {
        throw new InputError("Your organization's policy does not allow exports from this computer.", "POLICY_EXPORT_BLOCKED", 403, "Ask your administrator if you need this changed.");
      }
      audit.append({ actor: "human", action: "Project exported", category: "manual", projectId: project.id, detail: project.name });
      const taskIds = new Set(state.tasks.filter((task) => task.projectId === project.id).map((task) => task.id));
      const sessionIds = new Set(state.sessions.filter((session) => session.projectId === project.id).map((session) => session.id));
      const payload = {
        schemaVersion: 1,
        appVersion: state.appVersion,
        exportedAt: now(),
        project,
        tasks: state.tasks.filter((task) => taskIds.has(task.id)),
        sessions: state.sessions.filter((session) => sessionIds.has(session.id)),
        approvals: state.approvals.filter((approval) => approval.projectId === project.id),
        handovers: state.handoverRecords.filter((handover) => handover.projectId === project.id),
        decisions: state.decisionRecords.filter((decision) => decision.projectId === project.id),
      };
      response.setHeader("Content-Disposition", `attachment; filename="${safeFilename(project.name)}-agent-ctrl.json"`);
      response.json(payload);
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/backups/export", (_request, response) => {
    if (policy.summary.exportsBlocked) {
      response.status(403).json({
        error: "Your organization's policy does not allow exports from this computer.",
        code: "POLICY_EXPORT_BLOCKED",
        recoveryAction: "Ask your administrator if you need this changed.",
      });
      return;
    }
    audit.append({ actor: "human", action: "Full backup downloaded", category: "manual" });
    const state = store.snapshot();
    const payload: BackupEnvelope = {
      schemaVersion: 1,
      appVersion: state.appVersion,
      exportedAt: now(),
      state: sanitizeStateForBackup(state),
    };
    response.setHeader("Content-Disposition", `attachment; filename="agent-ctrl-backup-${payload.exportedAt.slice(0, 10)}.json"`);
    response.json(payload);
  });

  app.post("/api/backups/restore", async (request, response, next) => {
    try {
      const envelope = request.body as Partial<BackupEnvelope>;
      if (envelope.schemaVersion !== 1 || !isRecord(envelope.state)) {
        throw new InputError("This is not a supported agent_ctrl backup.", "INVALID_BACKUP", 400, "Choose a backup exported by this app.");
      }
      const current = store.snapshot();
      const preRestore: BackupEnvelope = {
        schemaVersion: 1,
        appVersion: current.appVersion,
        exportedAt: now(),
        state: sanitizeStateForBackup(current),
      };
      const backupDir = resolve(dataDir, "backups");
      await mkdir(backupDir, { recursive: true });
      await writeFile(
        resolve(backupDir, `before-restore-${preRestore.exportedAt.replace(/[:.]/g, "-")}.json`),
        JSON.stringify(preRestore),
        "utf8",
      );
      const incoming = structuredClone(envelope.state as unknown as AppState);
      if (!Array.isArray(incoming.projects) || !Array.isArray(incoming.tasks) || !incoming.globalSettings) {
        throw new InputError("The backup is incomplete.", "INVALID_BACKUP", 400, "Choose another backup file.");
      }
      incoming.server = current.server;
      incoming.appVersion = current.appVersion;
      incoming.globalSettings.appMode = "workspace";
      if (policy.summary.liveExecutionBlocked) incoming.globalSettings.liveExecutionEnabled = false;
      // A backup cannot switch this on. The choice made on this computer, in Settings, stays as it is.
      incoming.globalSettings.scriptedPlanStartEnabled = current.globalSettings.scriptedPlanStartEnabled;
      // Backups cannot connect a new login or import another machine's account availability.
      incoming.globalSettings.codexAccountSlots = current.globalSettings.codexAccountSlots;
      incoming.agentProfiles = [...current.agentProfiles.filter(p => p.codexAccount),
        ...incoming.agentProfiles.filter(p => !p.codexAccount && !p.id.startsWith("codex/account/") &&
          !current.agentProfiles.some(c => c.codexAccount && c.id === p.id))];
      incoming.liveAgentsEnabled = forcedLiveAgentsEnabled || incoming.globalSettings.liveExecutionEnabled;
      audit.append({ actor: "human", action: "Backup restored", category: "manual", detail: `Replaced the stored state with a backup made by version ${String(envelope.appVersion ?? "unknown")}.` });
      incoming.projectLocks = Object.fromEntries(incoming.projects.map((project) => [project.id, { projectId: project.id, queue: [] }]));
      incoming.workspaceLock = incoming.activeProjectId
        ? incoming.projectLocks[incoming.activeProjectId] ?? { projectId: incoming.activeProjectId, queue: [] }
        : { queue: [] };
      incoming.sessions = incoming.sessions.map((session) => ({
        ...session,
        currentProcessId: undefined,
        status: ["running", "planning", "queued"].includes(session.status) ? "interrupted" : session.status,
      }));
      demo.stop();
      response.json(store.replaceState(incoming));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/audit/verify", (_request, response) => {
    response.json(audit.verify());
  });

  app.get("/api/audit/export", (_request, response) => {
    response.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    response.setHeader("Content-Disposition", `attachment; filename="agent-ctrl-audit-${now().slice(0, 10)}.jsonl"`);
    response.send(audit.read());
  });

  app.get("/api/feedback/export", (_request, response) => {
    const state = store.snapshot();
    response.setHeader("Content-Disposition", "attachment; filename=agent-ctrl-feedback.json");
    response.json({
      appVersion: state.appVersion,
      exportedAt: now(),
      server: state.server,
      providers: state.providerDiagnostics.map(({ details: _details, ...diagnostic }) => diagnostic),
      recentActions: state.decisionRecords.slice(0, 100).map((decision) => ({
        category: decision.category,
        title: decision.title,
        createdAt: decision.createdAt,
      })),
    });
  });

  if (options.webDistPath && existsSync(options.webDistPath)) {
    app.use(express.static(options.webDistPath));
    app.use((request, response, next) => {
      if (request.method !== "GET" || request.path.startsWith("/api/")) return next();
      response.sendFile(join(options.webDistPath!, "index.html"));
    });
  }

  const errorHandler: ErrorRequestHandler = (error, _request, response, _next) => {
    const status = error instanceof InputError ? error.statusCode : 500;
    response.status(status).json({
      error: error instanceof InputError ? error.message : "Something went wrong inside agent_ctrl.",
      code: error instanceof InputError ? error.code : "INTERNAL_ERROR",
      recoveryAction: error instanceof InputError ? error.recoveryAction : "Try again. If the problem continues, close agent_ctrl and open it again.",
      technicalDetails: process.env.NODE_ENV === "development" && error instanceof Error ? error.message : undefined,
    });
  };
  app.use(errorHandler);

  server.on("upgrade", (request, socket, head) => {
    if (request.url !== "/api/events" || requestProblem(request.headers, request.socket.remoteAddress, request.socket.localPort, true)) {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  });

  wss.on("connection", (ws) => {
    for (const event of bus.recent()) {
      ws.send(JSON.stringify(event));
    }

    const unsubscribe = bus.subscribe((event) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(event));
      }
    });

    connectedCockpits += 1;
    watchUsageWhileConnected();
    // A cockpit that connects after a pause is shown figures read now, not the ones from before the pause.
    void refreshUsageIfStale().catch(() => undefined);

    ws.on("close", () => {
      unsubscribe();
      connectedCockpits -= 1;
      watchUsageWhileConnected();
    });
  });

  const approvalsToResume = reconcileRuntimeStateAfterRestart();
  await refreshAdapters();
  await refreshSkills();
  publish("system.ready", store.snapshot().server);
  if (updates) {
    // Looked at once an hour. The address is asked only when a day has passed since it was last asked.
    checkForUpdateIfDue();
    updateTimer = setInterval(checkForUpdateIfDue, 60 * 60 * 1000);
    updateTimer.unref?.();
  }
  for (const approvalId of approvalsToResume) {
    void executeApproval(approvalId);
  }

  return {
    app,
    server,
    host,
    port,
    store,
  };

  function attachSessionToStep(taskId: string, stepId: string, sessionId: string): Task {
    const updated = store.updateTask(taskId, (existingTask) => {
      existingTask.steps = existingTask.steps.map((existingStep) =>
        existingStep.id === stepId
          ? {
              ...existingStep,
              sessionId,
              updatedAt: now(),
            }
          : existingStep,
      );
      existingTask.updatedAt = now();
      return existingTask;
    });

    if (!updated) {
      throw new Error("Unable to attach session to task step.");
    }

    publish("task.updated", updated, updated.projectId);
    return updated;
  }

  function createManualMessageApproval(session: AgentSession, text: string, mode: MessageMode): ApprovalRequest {
    const action: ApprovalRequest["action"] = {
      kind: "agent_turn",
      adapterId: session.adapterId,
      profileId: session.profileId,
      prompt: text,
      cwd: projectRoot(session.projectId),
      mutating: mode === "may_modify",
    };
    const timestamp = now();

    return {
      id: id("apr"),
      projectId: session.projectId,
      taskId: session.taskId,
      stepId: session.stepId,
      sessionId: session.id,
      adapterId: session.adapterId,
      profileId: session.profileId,
      title: `Message ${session.title}`,
      description: "Approve sending this message with permission to modify the project.",
      status: "pending",
      action,
      risks: classifyApprovalAction(action),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  function createToolRequestApproval(
    session: AgentSession,
    toolRequest: Record<string, unknown>,
    eventId: string,
  ): ApprovalRequest | undefined {
    const kind = typeof toolRequest.kind === "string" ? toolRequest.kind : undefined;
    const mutating = toolRequest.mutating !== false;
    const action: ApprovalRequest["action"] | undefined =
      kind === "command" && typeof toolRequest.command === "string"
        ? {
            kind: "command",
            command: toolRequest.command,
            cwd: projectRoot(session.projectId),
            mutating,
          }
        : kind === "file_write" && typeof toolRequest.path === "string"
          ? {
              kind: "file_write",
              path: toolRequest.path,
              operation:
                toolRequest.operation === "delete" || toolRequest.operation === "edit" || toolRequest.operation === "create"
                  ? toolRequest.operation
                  : "edit",
            }
          : kind === "network" && typeof toolRequest.target === "string"
            ? {
                kind: "network",
                target: toolRequest.target,
              }
            : undefined;

    if (!action) {
      appendSessionEvent(session.id, "warning", "Ollama emitted an unrecognized tool request shape.", {
        sourceEventId: eventId,
      });
      return undefined;
    }

    const timestamp = now();
    return {
      id: id("apr"),
      projectId: session.projectId,
      taskId: session.taskId,
      stepId: session.stepId,
      sessionId: session.id,
      adapterId: session.adapterId,
      profileId: session.profileId,
      title: `Approve Ollama ${action.kind}`,
      description: "Approve an Ollama-requested tool action. Direct execution is recorded but not enabled in this MVP slice.",
      status: "pending",
      action,
      risks: classifyApprovalAction(action),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  function updateDelegationWorker(
    delegationPlan: DelegationPlan | undefined,
    assignmentId: string,
    result: WorkerResult,
  ): DelegationPlan | undefined {
    if (!delegationPlan) {
      return delegationPlan;
    }

    return {
      ...delegationPlan,
      workers: delegationPlan.workers.map((worker): WorkerAssignment =>
        worker.id === assignmentId
          ? {
              ...worker,
              status: result.status,
              result,
            }
          : worker,
      ),
      updatedAt: now(),
    };
  }

  function materializeDelegationPlan(preview: TaskPreview): DelegationPlan | undefined {
    if (!preview.delegationPlan) {
      return undefined;
    }

    return {
      ...preview.delegationPlan,
      workers: preview.delegationPlan.workers.map((worker) => {
        const step = preview.steps.find((candidate) => candidate.workerAssignmentId === worker.id);
        return {
          ...worker,
          status: step?.requiresApproval ? "planned" : "queued",
        };
      }),
      updatedAt: now(),
    };
  }

  function buildWorkerResult(
    session: AgentSession,
    assignmentId: string,
    status: EntityStatus,
  ): WorkerResult {
    const timestamp = now();
    const summary = summarizeTranscript(session);
    const decisions = extractDecisionLines(session);

    return {
      assignmentId,
      sessionId: session.id,
      status: status === "completed" ? "completed" : status === "failed" ? "failed" : "blocked",
      summary,
      artifacts: extractArtifactHints(session),
      blockers: status === "completed" ? [] : [summary],
      decisions,
      quotaSource: profileForId(session.profileId)?.limits.source ?? getAdapterLimitSource(session.adapterId),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  function buildLeadVerdict(taskId: string, session: AgentSession, step: TaskStep): LeadVerdict {
    const decision = extractDecisionLines(session).at(-1);
    const summary = summarizeTranscript(session);
    const verdict = readLeadVerdict(decision, summary);

    return {
      id: id("verdict"),
      taskId,
      stepId: step.id,
      sessionId: session.id,
      profileId: session.profileId,
      adapterId: session.adapterId,
      verdict,
      summary,
      rationale: decision ?? summary,
      createdAt: now(),
    };
  }

  function summarizeTranscript(session: AgentSession): string {
    return summarizeSession(session);
  }

  function extractArtifactHints(session: AgentSession): string[] {
    return session.transcript
      .flatMap((event) =>
        [...event.message.matchAll(/\b(?:changed|created|edited|wrote|verified)\s+([^\n\r]+)/gim)].map((match) =>
          match[1].trim(),
        ),
      )
      .slice(-8);
  }


  function getAdapterLimitSource(adapterId: AgentKind): WorkerResult["quotaSource"] {
    return store.snapshot().adapters.find((adapter) => adapter.id === adapterId)?.limits.source ?? "unavailable";
  }
}

function selectNativeProjectFolder(): Promise<string | undefined> {
  if (process.platform !== "win32") {
    throw new InputError("Native folder selection is currently available on Windows. Enter an absolute path instead.");
  }
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
    "$dialog.Description = 'Choose a project folder'",
    "$dialog.ShowNewFolderButton = $true",
    "if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.SelectedPath) }",
  ].join("; ");
  return new Promise((resolveSelection, rejectSelection) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-STA", "-Command", script],
      { timeout: 5 * 60 * 1000, windowsHide: false },
      (error, stdout) => {
        if (error && error.killed) {
          rejectSelection(new Error("Folder selection timed out."));
          return;
        }
        if (error) {
          rejectSelection(error);
          return;
        }
        resolveSelection(stdout.trim() || undefined);
      },
    );
  });
}

function safeFilename(value: string): string {
  const cleaned = value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").replace(/\s+/g, " ").trim();
  return cleaned || "project";
}

/**
 * Whether a failed turn stopped because the provider's usage ran out, and when the provider says it can be used again.
 * The patterns come from a real Codex failure: `"codexErrorInfo":"usageLimitExceeded"` with "try again at <time>".
 */
export function usageLimitFailure(session: Pick<AgentSession, "transcript">): { limited: boolean; retryAt?: string } {
  const text = session.transcript
    .filter((event) => event.level === "error" || event.level === "stderr" || event.level === "warning")
    .slice(-8)
    .map((event) => event.message)
    .join("\n");
  const limited = /usageLimitExceeded|hit your usage limit|usage limit (?:reached|exceeded)|rate[_ ]limit[_ ]exceeded|quota (?:exceeded|exhausted)/i.test(text);
  if (!limited) return { limited: false };
  const retryAt = text.match(/try again at ([^"\\\n]+?)(?:\.["\\\s]|\.$|["\\]|$)/i)?.[1]?.trim();
  return { limited: true, retryAt };
}

/** The agent's own last reply when there is one, otherwise the last thing its activity log recorded. */
export function summarizeSession(session: Pick<AgentSession, "transcript" | "messages" | "title" | "status">): string {
  const reply = (session.messages ?? []).filter((message) => message.role === "assistant").at(-1)?.content.trim();
  if (reply) return reply.length > 1500 ? `${reply.slice(0, 1497).trim()}...` : reply;
  const events = session.transcript
    .filter((event) => event.level !== "info")
    .slice(-5)
    .map((event) => event.message.trim())
    .filter(Boolean);
  return events.at(-1) ?? `${session.title} finished with status ${session.status}.`;
}

/** Every `DECISION:` line an agent wrote, from its activity log and from its replies, oldest first. */
export function extractDecisionLines(session: Pick<AgentSession, "transcript" | "messages">): string[] {
  const texts = [
    ...session.transcript.map((event) => event.message),
    ...(session.messages ?? []).filter((message) => message.role === "assistant").map((message) => message.content),
  ];
  return texts.flatMap((text) => [...text.matchAll(/^\s*DECISION:\s*(.+)$/gim)].map((match) => match[1].trim()));
}

/** The name of the step that carries a paused task on, in words a person reads on the request to allow it. */
export function continuationTitle(trigger: HandoverRecord["trigger"]): string {
  if (trigger === "denial") return "Try the refused step again";
  if (trigger === "manual") return "Continue after recovery";
  if (trigger === "interruption") return "Continue after a stop";
  if (trigger === "failure") return "Continue after a failed step";
  if (trigger === "limit") return "Continue after a usage limit";
  return "Continue the task";
}

/**
 * The Lead's verdict. Its DECISION line decides when it names a verdict: the first one named there is the
 * verdict, so "accept, nothing to escalate" is an acceptance. Only when that line names none is the rest of
 * the reply searched.
 */
export function readLeadVerdict(decision: string | undefined, reply: string): LeadVerdict["verdict"] {
  const named = decision ? firstVerdictNamed(decision) : undefined;
  return named ?? readVerdictKind(`${decision ?? ""}\n${reply}`);
}

function firstVerdictNamed(text: string): LeadVerdict["verdict"] | undefined {
  const patterns: Array<[LeadVerdict["verdict"], RegExp]> = [
    ["request_worker_pass", /\brequest[_ -]?worker[_ -]?pass\b/gi],
    ["escalate", /\bescalate\b/gi],
    ["ask_human", /\bask[_ -]?human\b/gi],
    ["synthesize", /\bsynthesize\b/gi],
    ["accept", /\baccept(?:ed|s)?\b/gi],
  ];
  let first: { verdict: LeadVerdict["verdict"]; at: number } | undefined;
  for (const [verdict, pattern] of patterns) {
    for (const match of text.matchAll(pattern)) {
      const at = match.index ?? 0;
      // "cannot accept" and "nothing to escalate" name a verdict only to rule it out.
      const clause = text.slice(Math.max(0, at - 40), at).split(/[.;:\n]/).at(-1) ?? "";
      if (/\b(?:not|no|never|cannot|can't|won't|don't|doesn't|nothing|without|unable|refus\w*|declin\w*)\b/i.test(clause)) continue;
      if (!first || at < first.at) first = { verdict, at };
      break;
    }
  }
  return first?.verdict;
}

export function readVerdictKind(text: string): LeadVerdict["verdict"] {
  if (/\brequest[_ -]?worker[_ -]?pass\b/i.test(text)) {
    return "request_worker_pass";
  }
  if (/\bescalate\b/i.test(text)) {
    return "escalate";
  }
  if (/\bask[_ -]?human\b/i.test(text)) {
    return "ask_human";
  }
  if (/\bsynthesize\b/i.test(text)) {
    return "synthesize";
  }

  return "accept";
}

function sanitizeStateForBackup(state: AppState): AppState {
  const copy = structuredClone(state);
  copy.globalSettings.appMode = "workspace";
  copy.providerDiagnostics = copy.providerDiagnostics.map(({ details: _details, ...diagnostic }) => diagnostic);
  copy.sessions = copy.sessions.map((session) => ({ ...session, currentProcessId: undefined }));
  copy.projectLocks = Object.fromEntries(copy.projects.map((project) => [project.id, { projectId: project.id, queue: [] }]));
  copy.workspaceLock = copy.activeProjectId
    ? copy.projectLocks[copy.activeProjectId] ?? { projectId: copy.activeProjectId, queue: [] }
    : { queue: [] };
  return copy;
}

function rollupTaskStatus(steps: TaskStep[]): EntityStatus {
  if (steps.some((step) => step.status === "failed")) {
    return "failed";
  }
  if (steps.some((step) => step.status === "awaiting_approval")) {
    return "awaiting_approval";
  }
  if (steps.some((step) => step.status === "running" || step.status === "planning")) {
    return "running";
  }
  // A stopped step holds the task until someone continues it. Steps still queued behind it are not running.
  if (steps.some((step) => step.status === "interrupted")) {
    return "interrupted";
  }
  if (steps.some((step) => step.status === "queued")) {
    return "running";
  }
  if (steps.every((step) => step.status === "completed" || step.status === "cancelled")) {
    return "completed";
  }

  return "idle";
}

function isLoopbackHostName(host: string): boolean {
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  return name === "127.0.0.1" || name === "localhost" || name === "[::1]";
}

function isLoopbackAddress(address: string | undefined): boolean {
  return (
    !address ||
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1" ||
    address === "localhost"
  );
}

function isAgentKind(value: unknown): value is AgentKind {
  return value === "codex" || value === "claude" || value === "antigravity" || value === "ollama";
}

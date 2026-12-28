export type AgentKind = "codex" | "claude" | "antigravity" | "ollama";
export type AgentProviderType = AgentKind | "custom";
export type AgentProfileId = string;

export type PrimaryAuthorityMode = "preview_first";
export type PrimaryLeadMode = "judge_mostly" | "equal_worker" | "judge_only";
export type WorkerSchedulingMode = "staged_saver" | "parallel_pool" | "per_phase";
export type QuotaOptimizationMode = "quota_saver" | "fastest_finish" | "highest_confidence";
export type AgentExecutionMode = "managed" | "managed_read_only" | "interactive_handoff" | "disabled";
export type AgentAuthStatus = "authenticated" | "unauthenticated" | "unknown";
export type AgentQuotaFamily = "gemini" | "claude_gpt" | "default";
export type MessageMode = "read_only" | "may_modify";
export type AppMode = "workspace" | "demo";
export type OnboardingStep = "welcome" | "project" | "providers" | "team" | "finish";

export interface OnboardingState {
  version: number;
  status: "pending" | "in_progress" | "completed";
  currentStep: OnboardingStep;
  completedAt?: string;
  liveExecutionConsentAt?: string;
  safeTestCompletedAt?: string;
}

export type ProviderDiagnosticStatus =
  | "ready"
  | "sign_in_required"
  | "not_installed"
  | "app_closed"
  | "unavailable";

export type ProviderConnectionAction =
  | "recheck"
  | "sign_in"
  | "open_app"
  | "install"
  | "enable";

export interface ProviderDiagnostic {
  adapterId: AgentKind;
  label: string;
  status: ProviderDiagnosticStatus;
  summary: string;
  details?: string;
  primaryAction: ProviderConnectionAction;
  checkedAt: string;
}

export interface UserFacingIssue {
  code: string;
  message: string;
  recoveryAction?: string;
  technicalDetails?: string;
}

export interface ProjectOrchestrationPolicy {
  primaryAuthority: PrimaryAuthorityMode;
  leadMode: PrimaryLeadMode;
  maxWorkerCount: number;
  schedulingMode: WorkerSchedulingMode;
  optimizationMode: QuotaOptimizationMode;
  workerProfileIds: AgentProfileId[];
}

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
  executionMode?: AgentExecutionMode;
  authStatus?: AgentAuthStatus;
  limits: AgentLimitStatus;
  lastCheckedAt: string;
}

export type ProjectStatus = "active" | "archived" | "missing";

export interface Project {
  worktree?: { parentId: string; branch: string; base: string; simulated: boolean };
  id: string;
  name: string;
  rootPath: string;
  primaryAgentProfileId: AgentProfileId;
  orchestration: ProjectOrchestrationPolicy;
  status: ProjectStatus;
  configSource?: "global" | "project-file";
  pinned?: boolean;
  lastOpenedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentProfile {
  /** A numbered Codex sign-in on this computer. No sign-in information goes into app state. */
  codexAccount?: { slot: number; profile?: string; issue?: string; state: "ready" | "reserve" | "unknown" | "duplicate" | "signed_out" | "unavailable" };
  id: AgentProfileId;
  adapterId: AgentKind;
  providerType: AgentProviderType;
  label: string;
  description?: string;
  model?: string;
  command?: string;
  argsTemplate?: string[];
  builtIn: boolean;
  enabled: boolean;
  local: boolean;
  executionMode?: AgentExecutionMode;
  authStatus?: AgentAuthStatus;
  quotaFamily?: AgentQuotaFamily;
  capabilities: AgentCapabilities;
  limits: AgentLimitStatus;
  health: AdapterHealth;
  details?: string;
  createdAt: string;
  updatedAt: string;
}

export type AgentLimitLevel = "ok" | "notice" | "warning" | "critical" | "unknown";

export type AgentLimitSource = "configured" | "provider" | "unavailable";

export interface AgentLimitStatus {
  adapterId: AgentKind;
  label: string;
  source: AgentLimitSource;
  level: AgentLimitLevel;
  message: string;
  thresholdPercent: number;
  remainingPercent?: number;
  usedPercent?: number;
  resetAt?: string;
  window?: string;
  lastCheckedAt: string;
  details?: string;
  /** Set when the usage configuration could not be read and was ignored. Names the setting, never its value. */
  configIssue?: string;
  /** True when a figure is set in the configuration and is not used, because the agent's own service reports one. */
  configuredIgnored?: boolean;
  /**
   * The time the figure shown was read from the agent's own service. Set for every such figure.
   * `lastCheckedAt` is the time of the latest attempt, which is later when that attempt was not answered.
   */
  figureReadAt?: string;
  /** True when the latest read was not answered and the figure shown is the one read before it. */
  latestReadUnanswered?: boolean;
  provider?: {
    limitId?: string;
    limitName?: string;
    planType?: string;
    rateLimitReachedType?: string;
    primary?: AgentLimitWindow;
    secondary?: AgentLimitWindow;
    groups?: AgentLimitGroup[];
  };
}

export interface AgentLimitWindow {
  name: "primary" | "secondary";
  usedPercent: number;
  remainingPercent: number;
  resetAt?: string;
  windowDurationMins?: number;
}

export interface AgentLimitGroup {
  label: string;
  description?: string;
  buckets: AgentLimitBucket[];
}

export interface AgentLimitBucket {
  id?: string;
  label: string;
  window?: string;
  remainingPercent: number;
  usedPercent: number;
  resetAt?: string;
  disabled?: boolean;
  details?: string;
}

export type AgentRoutePhase = "scoping" | "implementation" | "verification" | "continuation";

export type AgentTaskIntent = "mutating" | "review" | "visual" | "desktop" | "network" | "unknown";

export type AgentRouteDisposition = "selected" | "candidate" | "downranked" | "excluded";

export interface AgentRouteCandidate {
  profileId?: AgentProfileId;
  adapterId: AgentKind;
  label: string;
  providerType?: AgentProviderType;
  health: AdapterHealth;
  limitSource: AgentLimitSource;
  limitLevel: AgentLimitLevel;
  remainingPercent?: number;
  disposition: AgentRouteDisposition;
  reason: string;
  score: number;
}

export interface AgentRouteDecision {
  phase: AgentRoutePhase;
  intents: AgentTaskIntent[];
  selectedAdapterId: AgentKind;
  selectedProfileId?: AgentProfileId;
  selectedLabel?: string;
  reason: string;
  fallback: boolean;
  candidates: AgentRouteCandidate[];
  createdAt: string;
}

export type OrchestrationStepRole = "lead" | "worker" | "judge";

export type WorkerAssignmentRole = AgentRoutePhase;

export type WorkerAssignmentIntent = "read_only" | "mutating" | "visual" | "desktop" | "network";

export type WorkerAssignmentStatus =
  | "planned"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "blocked"
  | "skipped";

export type AgentCostClass = "local" | "standard" | "premium" | "unknown";

export interface BudgetSnapshot {
  profileId?: AgentProfileId;
  adapterId: AgentKind;
  label: string;
  costClass: AgentCostClass;
  limitSource: AgentLimitSource;
  limitLevel: AgentLimitLevel;
  remainingPercent?: number;
  rationale: string;
}

export interface QuotaRoutingReason {
  profileId?: AgentProfileId;
  adapterId: AgentKind;
  label: string;
  disposition: AgentRouteDisposition;
  remainingPercent?: number;
  limitSource: AgentLimitSource;
  limitLevel: AgentLimitLevel;
  reason: string;
}

export interface WorkerResult {
  assignmentId: string;
  sessionId?: string;
  status: WorkerAssignmentStatus;
  summary: string;
  artifacts: string[];
  blockers: string[];
  decisions: string[];
  quotaSource: AgentLimitSource;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerAssignment {
  id: string;
  slot: number;
  stage: number;
  role: WorkerAssignmentRole;
  title: string;
  prompt: string;
  expectedOutput: string;
  intent: WorkerAssignmentIntent;
  mutating: boolean;
  requiresApproval: boolean;
  approvalDescription?: string;
  adapterId: AgentKind;
  profileId?: AgentProfileId;
  routeDecision: AgentRouteDecision;
  quotaRationale: string;
  status: WorkerAssignmentStatus;
  result?: WorkerResult;
}

export type LeadVerdictKind = "accept" | "request_worker_pass" | "escalate" | "synthesize" | "ask_human";

export interface LeadVerdict {
  id: string;
  taskId: string;
  stepId?: string;
  sessionId?: string;
  profileId?: AgentProfileId;
  adapterId: AgentKind;
  verdict: LeadVerdictKind;
  summary: string;
  rationale: string;
  createdAt: string;
}

export interface DelegationPlan {
  id: string;
  projectId: string;
  leadProfileId?: AgentProfileId;
  leadAdapterId: AgentKind;
  leadLabel: string;
  authority: PrimaryAuthorityMode;
  leadMode: PrimaryLeadMode;
  maxWorkerCount: number;
  schedulingMode: WorkerSchedulingMode;
  optimizationMode: QuotaOptimizationMode;
  summary: string;
  leadPrompt: string;
  judgePrompt: string;
  budget: BudgetSnapshot[];
  workers: WorkerAssignment[];
  deferred: QuotaRoutingReason[];
  approvalRequirements: string[];
  createdAt: string;
  updatedAt: string;
}

export interface DelegationContext {
  delegationPlanId?: string;
  leadProfileId?: AgentProfileId;
  leadAdapterId?: AgentKind;
  workerAssignmentId?: string;
  lastVerdict?: LeadVerdict;
  workerResults: WorkerResult[];
}

export interface TaskStep {
  id: string;
  taskId: string;
  projectId?: string;
  profileId?: AgentProfileId;
  adapterId: AgentKind;
  orchestrationRole?: OrchestrationStepRole;
  stage?: number;
  workerAssignmentId?: string;
  workerAssignments?: WorkerAssignment[];
  leadVerdict?: LeadVerdict;
  title: string;
  prompt: string;
  status: EntityStatus;
  sessionId?: string;
  notes?: string;
  routeDecision?: AgentRouteDecision;
  attachedSkillIds?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface Task {
  id: string;
  projectId?: string;
  title: string;
  prompt: string;
  status: EntityStatus;
  supervisorId: string;
  steps: TaskStep[];
  delegationPlan?: DelegationPlan;
  leadVerdicts?: LeadVerdict[];
  attachedSkillIds?: string[];
  archivedAt?: string;
  lastActivityAt?: string;
  recoveryCount?: number;
  createdAt: string;
  updatedAt: string;
}

export type TaskPreviewStatus = "pending" | "approved" | "cancelled";

export interface TaskPreviewStep {
  id: string;
  previewId: string;
  projectId: string;
  profileId?: AgentProfileId;
  adapterId: AgentKind;
  orchestrationRole?: OrchestrationStepRole;
  stage?: number;
  workerAssignmentId?: string;
  workerAssignments?: WorkerAssignment[];
  title: string;
  prompt: string;
  mutating: boolean;
  requiresApproval: boolean;
  approvalDescription?: string;
  routeDecision?: AgentRouteDecision;
  risks: ApprovalRisk[];
  attachedSkillIds: string[];
}

export interface WorktreeAssignment {
  profileId: AgentProfileId;
  instruction: string;
  mode: MessageMode;
}

export interface TaskPreview {
  worktrees?: { base: string; simulated: boolean; branches: string[] };
  id: string;
  projectId: string;
  title: string;
  prompt: string;
  status: TaskPreviewStatus;
  supervisorId: string;
  steps: TaskPreviewStep[];
  delegationPlan?: DelegationPlan;
  attachedSkillIds: string[];
  createdAt: string;
  updatedAt: string;
  approvedTaskId?: string;
}

export type HandoverTrigger =
  | "limit"
  | "failure"
  | "interruption"
  | "denial"
  | "manual"
  | "agent_handover";

export type HandoverStatus = "pending" | "continued" | "dismissed";

export const HANDOVER_RESERVE = 10;

export interface HandoverRecord {
  quota?: { window: string; remaining?: number; reason: string };
  id: string;
  projectId?: string;
  taskId: string;
  sessionId?: string;
  stepId?: string;
  adapterId?: AgentKind;
  profileId?: AgentProfileId;
  trigger: HandoverTrigger;
  status: HandoverStatus;
  summary: string;
  completedWork: string[];
  blockers: string[];
  nextPrompt: string;
  suggestedAdapterId?: AgentKind;
  suggestedProfileId?: AgentProfileId;
  suggestedReason?: string;
  routeDecision?: AgentRouteDecision;
  delegationContext?: DelegationContext;
  mutating: boolean;
  sourceEventId?: string;
  continuationSessionId?: string;
  continuationApprovalId?: string;
  createdAt: string;
  updatedAt: string;
}

export type DecisionActor = "supervisor" | "agent" | "system" | "human";

export type DecisionCategory =
  | "plan"
  | "approval"
  | "lock"
  | "limit"
  | "handover"
  | "session"
  | "routing"
  | "delegation"
  | "judgment"
  | "budget"
  | "manual";

export interface DecisionRecord {
  id: string;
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
  createdAt: string;
}

export interface AgentSession {
  id: string;
  projectId?: string;
  profileId?: AgentProfileId;
  adapterId: AgentKind;
  taskId?: string;
  stepId?: string;
  title: string;
  status: EntityStatus;
  transcript: SessionEvent[];
  messages?: AgentMessage[];
  toolCalls?: ToolCallRecord[];
  artifacts?: SessionArtifact[];
  createdAt: string;
  updatedAt: string;
  externalSessionId?: string;
  currentProcessId?: number;
}

export type AgentMessageRole = "operator" | "assistant" | "system" | "tool";

export interface AgentMessage {
  id: string;
  sessionId: string;
  projectId?: string;
  adapterId: AgentKind;
  profileId?: AgentProfileId;
  role: AgentMessageRole;
  content: string;
  providerItemId?: string;
  createdAt: string;
}

export type ToolCallStatus = "proposed" | "approved" | "denied" | "executing" | "completed" | "failed";

export interface ToolCallRecord {
  id: string;
  sessionId: string;
  projectId?: string;
  providerCallId?: string;
  name: string;
  arguments: Record<string, unknown>;
  mutating: boolean;
  status: ToolCallStatus;
  approvalId?: string;
  result?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export type ArtifactConfidence = "provider" | "workspace-snapshot" | "inferred";
export type SessionArtifactType = "file_change" | "command" | "plan" | "summary" | "verification";

export interface SessionArtifact {
  id: string;
  sessionId: string;
  projectId?: string;
  taskId?: string;
  stepId?: string;
  adapterId: AgentKind;
  type: SessionArtifactType;
  title: string;
  path?: string;
  diff?: string;
  command?: string;
  summary?: string;
  confidence: ArtifactConfidence;
  createdAt: string;
}

export type ApprovalRisk =
  | "workspace-write"
  | "shell-command"
  | "network"
  | "destructive"
  | "external-write";

export type ApprovalStatus = "pending" | "approved" | "denied" | "executing" | "completed" | "failed";

export type ApprovalAction =
  | {
      kind: "agent_turn";
      adapterId: AgentKind;
      profileId?: AgentProfileId;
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
    };

export interface ApprovalRequest {
  id: string;
  projectId?: string;
  taskId?: string;
  stepId?: string;
  sessionId?: string;
  adapterId: AgentKind;
  profileId?: AgentProfileId;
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
  toolCallId?: string;
}

export interface WorkspaceLock {
  projectId?: string;
  holder?: WorkspaceLockHolder;
  queue: WorkspaceLockHolder[];
}

export interface WorkspaceLockHolder {
  id: string;
  approvalId: string;
  sessionId?: string;
  adapterId: AgentKind;
  profileId?: AgentProfileId;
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
  projectId?: string;
  adapterId: AgentKind;
  profileId?: AgentProfileId;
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
  | "session.message"
  | "session.artifact"
  | "tool.updated"
  | "approval.created"
  | "approval.updated"
  | "lock.updated"
  | "adapter.updated"
  | "limit.updated"
  | "limit.warning"
  | "handover.created"
  | "handover.updated"
  | "decision.created"
  | "project.created"
  | "project.updated"
  | "profile.created"
  | "profile.updated"
  | "task.preview.created"
  | "task.preview.updated"
  | "skills.updated"
  | "update.available"
  | "system.ready";

export interface ControlEvent {
  id: string;
  type: ControlEventType;
  createdAt: string;
  projectId?: string;
  payload: unknown;
}

export type SkillSourceKind = "repo" | "global" | "configured";

export interface SkillDefinition {
  id: string;
  name: string;
  title: string;
  description: string;
  sourceKind: SkillSourceKind;
  sourceRoot: string;
  path: string;
  hostCompatibility: AgentProviderType[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface GlobalSettings {
  codexAccountSlots?: number[];
  defaultProjectId?: string;
  defaultPrimaryAgentProfileId: AgentProfileId;
  skillRoots: string[];
  liveExecutionEnabled: boolean;
  /** Whether the app asks once a day if a newer version has been released. Absent means on. */
  updateCheckEnabled?: boolean;
  /**
   * Whether a script may start a plan in one request, without a person reading it first. Absent means off.
   * Steps that edit files still wait for approval either way.
   */
  scriptedPlanStartEnabled?: boolean;
  appMode: AppMode;
  onboarding: OnboardingState;
}

/** A newer released version, found by the daily check. The app downloads and installs nothing itself. */
export interface UpdateNotice {
  latestVersion: string;
  /** The page the notice links to. It opens in the user's browser. */
  downloadUrl: string;
  checkedAt: string;
}

/** What an organization policy file enforces on this machine. Carries no file paths other than the allowed project roots. */
export interface PolicySummary {
  managed: boolean;
  liveExecutionBlocked: boolean;
  exportsBlocked: boolean;
  /** True when the policy switches off the daily check for a newer version. */
  updateCheckBlocked: boolean;
  /** True when the policy forbids starting a plan in one request, without a person reading it first. */
  scriptedPlanStartBlocked: boolean;
  allowedAgents?: AgentKind[];
  allowedProjectRoots?: string[];
  issue?: string;
}

export interface AppState {
  policy?: PolicySummary;
  /** Set when the daily check has found a newer released version than this one. */
  update?: UpdateNotice;
  projects: Project[];
  activeProjectId?: string;
  agentProfiles: AgentProfile[];
  skillDefinitions: SkillDefinition[];
  taskPreviews: TaskPreview[];
  adapters: AdapterStatus[];
  tasks: Task[];
  sessions: AgentSession[];
  approvals: ApprovalRequest[];
  handoverRecords: HandoverRecord[];
  decisionRecords: DecisionRecord[];
  workspaceLock: WorkspaceLock;
  projectLocks: Record<string, WorkspaceLock>;
  events: ControlEvent[];
  liveAgentsEnabled: boolean;
  providerDiagnostics: ProviderDiagnostic[];
  appVersion: string;
  globalSettings: GlobalSettings;
  server: {
    startedAt: string;
    host: string;
    port: number;
  };
}

export interface CreateTaskRequest {
  projectId?: string;
  title?: string;
  prompt: string;
  attachedSkillIds?: string[];
}

export interface CreateTaskPreviewRequest {
  worktrees?: WorktreeAssignment[];
  projectId?: string;
  title?: string;
  prompt: string;
  attachedSkillIds?: string[];
  maxWorkerCount?: number;
}

export interface UpdateTaskPreviewRequest {
  title?: string;
  attachedSkillIds?: string[];
  maxWorkerCount?: number;
  leadProfileId?: AgentProfileId;
  stepOverrides?: Array<{
    stepId: string;
    profileId?: AgentProfileId;
    adapterId?: AgentKind;
    attachedSkillIds?: string[];
  }>;
  workerOverrides?: Array<{
    assignmentId: string;
    profileId?: AgentProfileId;
    adapterId?: AgentKind;
    disabled?: boolean;
  }>;
}

export interface CreateProjectRequest {
  rootPath: string;
  name?: string;
  primaryAgentProfileId?: AgentProfileId;
  orchestration?: Partial<ProjectOrchestrationPolicy>;
  confirmNested?: boolean;
}

export interface UpdateProjectRequest {
  name?: string;
  primaryAgentProfileId?: AgentProfileId;
  orchestration?: Partial<ProjectOrchestrationPolicy>;
  pinned?: boolean;
  status?: ProjectStatus;
}

export interface CreateAgentProfileRequest {
  providerType: AgentProviderType;
  label: string;
  model?: string;
  command?: string;
  argsTemplate?: string[];
  enabled?: boolean;
  executionMode?: AgentExecutionMode;
  quotaFamily?: AgentQuotaFamily;
}

export interface UpdateAgentProfileRequest {
  label?: string;
  model?: string;
  command?: string;
  argsTemplate?: string[];
  enabled?: boolean;
  executionMode?: AgentExecutionMode;
  quotaFamily?: AgentQuotaFamily;
}

export interface AttachSkillsRequest {
  skillIds: string[];
  stepId?: string;
}

export interface SendMessageRequest {
  text: string;
  mode?: MessageMode;
}

export interface UpdateApprovalRequest {
  prompt?: string;
  description?: string;
}

export interface OllamaModelInfo {
  name: string;
  size: number;
  local: boolean;
  modifiedAt?: string;
}

export interface DenyApprovalRequest {
  reason?: string;
}

export interface ContinueHandoverRequest {
  adapterId?: AgentKind;
  profileId?: AgentProfileId;
  prompt?: string;
}

export interface UpdateSettingsRequest {
  liveExecutionEnabled?: boolean;
  updateCheckEnabled?: boolean;
  scriptedPlanStartEnabled?: boolean;
  appMode?: AppMode;
  onboarding?: Partial<OnboardingState>;
}

export interface BackupEnvelope {
  schemaVersion: number;
  appVersion: string;
  exportedAt: string;
  state: AppState;
}

export interface ProjectExportEnvelope {
  schemaVersion: number;
  appVersion: string;
  exportedAt: string;
  project: Project;
  tasks: Task[];
  sessions: AgentSession[];
  approvals: ApprovalRequest[];
  handovers: HandoverRecord[];
  decisions: DecisionRecord[];
}

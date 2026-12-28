import type {
  AppState,
  ApprovalRequest,
  AttachSkillsRequest,
  ContinueHandoverRequest,
  CreateAgentProfileRequest,
  CreateProjectRequest,
  CreateTaskPreviewRequest,
  DenyApprovalRequest,
  HandoverRecord,
  Project,
  SendMessageRequest,
  SkillDefinition,
  Task,
  TaskPreview,
  UpdateAgentProfileRequest,
  UpdateProjectRequest,
  UpdateTaskPreviewRequest,
  AgentProfile,
  MessageMode,
  OllamaModelInfo,
  ProjectOrchestrationPolicy,
  UpdateApprovalRequest,
  UpdateSettingsRequest,
  ProviderDiagnostic,
  ProviderConnectionAction,
  BackupEnvelope,
} from "@acs/shared";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly recoveryAction?: string,
    public readonly technicalDetails?: string,
  ) {
    super(message);
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => undefined)) as {
      error?: string; code?: string; recoveryAction?: string; technicalDetails?: string;
    } | undefined;
    throw new ApiError(
      body?.error ?? `${response.status} ${response.statusText}`,
      body?.code,
      body?.recoveryAction,
      body?.technicalDetails,
    );
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function fetchState(): Promise<AppState> {
  return requestJson<AppState>("/api/state");
}

export function fetchHealth(): Promise<unknown> {
  return requestJson<unknown>("/api/health");
}

/** Asks the service to read the agents' usage figures again. It answers at once when they were read in the last half minute. */
export function refreshUsage(): Promise<{ refreshed: boolean }> {
  return requestJson<{ refreshed: boolean }>("/api/usage/refresh", { method: "POST" });
}

export function fetchSkills(): Promise<SkillDefinition[]> {
  return requestJson<SkillDefinition[]>("/api/skills");
}

export function fetchOllamaModels(): Promise<OllamaModelInfo[]> {
  return requestJson<OllamaModelInfo[]>("/api/ollama/models");
}

export function createProject(payload: CreateProjectRequest): Promise<Project> {
  return requestJson<Project>("/api/projects", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function selectProjectFolder(): Promise<{ path?: string; cancelled: boolean }> {
  return requestJson<{ path?: string; cancelled: boolean }>("/api/projects/select-folder", { method: "POST" });
}

export function updateProject(projectId: string, payload: UpdateProjectRequest): Promise<Project> {
  return requestJson<Project>(`/api/projects/${projectId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function updateProjectOrchestration(
  projectId: string,
  payload: Partial<ProjectOrchestrationPolicy>,
): Promise<Project> {
  return requestJson<Project>(`/api/projects/${projectId}/orchestration`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function activateProject(projectId: string): Promise<AppState> {
  return requestJson<AppState>(`/api/projects/${projectId}/activate`, {
    method: "POST",
  });
}

export function setCodexAccount(slot: number, action: "sign_in" | "enable" | "disable") {
  return requestJson<{ slot: number; enabled: boolean }>(`/api/codex-accounts/${slot}`, {
    method: "POST",
    body: JSON.stringify({ action }),
  });
}

export function createProfile(payload: CreateAgentProfileRequest): Promise<AgentProfile> {
  return requestJson<AgentProfile>("/api/profiles", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateProfile(profileId: string, payload: UpdateAgentProfileRequest): Promise<AgentProfile> {
  return requestJson<AgentProfile>(`/api/profiles/${profileId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function createTaskPreview(payload: CreateTaskPreviewRequest): Promise<TaskPreview> {
  return requestJson<TaskPreview>("/api/tasks/preview", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateTaskPreview(previewId: string, payload: UpdateTaskPreviewRequest): Promise<TaskPreview> {
  return requestJson<TaskPreview>(`/api/task-previews/${previewId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function approveTaskPreview(previewId: string): Promise<Task> {
  return requestJson<Task>(`/api/task-previews/${previewId}/approve`, {
    method: "POST",
  });
}

export function cancelTaskPreview(previewId: string): Promise<TaskPreview> {
  return requestJson<TaskPreview>(`/api/task-previews/${previewId}/cancel`, { method: "POST" });
}

export function replanTask(taskId: string, payload: { prompt?: string; maxWorkerCount?: number } = {}): Promise<TaskPreview> {
  return requestJson<TaskPreview>(`/api/tasks/${taskId}/replan`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function attachTaskSkills(taskId: string, payload: AttachSkillsRequest): Promise<Task> {
  return requestJson<Task>(`/api/tasks/${taskId}/skills`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function sendSessionMessage(
  sessionId: string,
  payload: SendMessageRequest & { mode: MessageMode },
): Promise<ApprovalRequest | { started: true; sessionId: string }> {
  return requestJson<ApprovalRequest | { started: true; sessionId: string }>(`/api/sessions/${sessionId}/message`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function interruptSession(sessionId: string): Promise<{ interrupted: boolean }> {
  return requestJson<{ interrupted: boolean }>(`/api/sessions/${sessionId}/interrupt`, {
    method: "POST",
  });
}

export function continueHandover(handoverId: string, payload: ContinueHandoverRequest = {}): Promise<HandoverRecord> {
  return requestJson<HandoverRecord>(`/api/handovers/${handoverId}/continue`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function approveRequest(approvalId: string): Promise<ApprovalRequest> {
  return requestJson<ApprovalRequest>(`/api/approvals/${approvalId}/approve`, {
    method: "POST",
  });
}

export function updateApproval(approvalId: string, payload: UpdateApprovalRequest): Promise<ApprovalRequest> {
  return requestJson<ApprovalRequest>(`/api/approvals/${approvalId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function denyRequest(approvalId: string, payload: DenyApprovalRequest): Promise<ApprovalRequest> {
  return requestJson<ApprovalRequest>(`/api/approvals/${approvalId}/deny`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateSettings(payload: UpdateSettingsRequest): Promise<AppState> {
  return requestJson<AppState>("/api/settings", { method: "PATCH", body: JSON.stringify(payload) });
}

export function completeSetup(liveExecutionEnabled: boolean): Promise<AppState> {
  return requestJson<AppState>("/api/setup/complete", {
    method: "POST",
    body: JSON.stringify({ liveExecutionEnabled }),
  });
}

export function runSafeSetupTest(): Promise<{ ok: boolean; ready: ProviderDiagnostic[]; checkedAt: string }> {
  return requestJson("/api/setup/safe-test", { method: "POST" });
}

export function checkProviders(): Promise<ProviderDiagnostic[]> {
  return requestJson<ProviderDiagnostic[]>("/api/providers/check-all", { method: "POST" });
}

export function runProviderAction(adapterId: string, action: ProviderConnectionAction): Promise<{ diagnostic: ProviderDiagnostic; instructions?: string }> {
  return requestJson(`/api/providers/${adapterId}/action`, {
    method: "POST",
    body: JSON.stringify({ action }),
  });
}

export function startDemo(): Promise<AppState> {
  return requestJson<AppState>("/api/demo/start", { method: "POST" });
}

export function resetDemo(): Promise<AppState> {
  return requestJson<AppState>("/api/demo/reset", { method: "POST" });
}

export function exitDemo(): Promise<AppState> {
  return requestJson<AppState>("/api/demo/exit", { method: "POST" });
}

export function archiveTask(taskId: string): Promise<Task> {
  return requestJson<Task>(`/api/tasks/${taskId}/archive`, { method: "POST" });
}

export function restoreTask(taskId: string): Promise<Task> {
  return requestJson<Task>(`/api/tasks/${taskId}/restore`, { method: "POST" });
}

export function recoverTask(taskId: string): Promise<Task> {
  return requestJson<Task>(`/api/tasks/${taskId}/recover`, { method: "POST" });
}

export function deleteTask(taskId: string): Promise<void> {
  return requestJson<void>(`/api/tasks/${taskId}`, { method: "DELETE" });
}

export function dismissHandover(handoverId: string): Promise<HandoverRecord> {
  return requestJson<HandoverRecord>(`/api/handovers/${handoverId}/dismiss`, { method: "POST" });
}

export function removeProject(projectId: string): Promise<Project> {
  return requestJson<Project>(`/api/projects/${projectId}/remove`, { method: "POST" });
}

export function relocateProject(projectId: string, rootPath: string): Promise<Project> {
  return requestJson<Project>(`/api/projects/${projectId}/relocate`, {
    method: "POST",
    body: JSON.stringify({ rootPath }),
  });
}

export function projectExportUrl(projectId: string): string {
  return `/api/projects/${projectId}/export`;
}

export const backupExportUrl = "/api/backups/export";
export const auditExportUrl = "/api/audit/export";

export function verifyAudit(): Promise<{ ok: boolean; entries: number; firstAt?: string; lastAt?: string; brokenAt?: number; reason?: string; incompleteLines?: number }> {
  return requestJson("/api/audit/verify");
}
export const feedbackExportUrl = "/api/feedback/export";

export async function restoreBackup(file: File): Promise<AppState> {
  const payload = JSON.parse(await file.text()) as BackupEnvelope;
  return requestJson<AppState>("/api/backups/restore", { method: "POST", body: JSON.stringify(payload) });
}

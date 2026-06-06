import type {
  AppState,
  ApprovalRequest,
  CreateTaskRequest,
  DenyApprovalRequest,
  SendMessageRequest,
  Task,
} from "@acs/shared";

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
    throw new Error(body?.error ?? `${response.status} ${response.statusText}`);
  }

  return (await response.json()) as T;
}

export function fetchState(): Promise<AppState> {
  return requestJson<AppState>("/api/state");
}

export function fetchHealth(): Promise<unknown> {
  return requestJson<unknown>("/api/health");
}

export function createTask(payload: CreateTaskRequest): Promise<Task> {
  return requestJson<Task>("/api/tasks", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function sendSessionMessage(sessionId: string, payload: SendMessageRequest): Promise<ApprovalRequest> {
  return requestJson<ApprovalRequest>(`/api/sessions/${sessionId}/message`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function interruptSession(sessionId: string): Promise<{ interrupted: boolean }> {
  return requestJson<{ interrupted: boolean }>(`/api/sessions/${sessionId}/interrupt`, {
    method: "POST",
  });
}

export function approveRequest(approvalId: string): Promise<ApprovalRequest> {
  return requestJson<ApprovalRequest>(`/api/approvals/${approvalId}/approve`, {
    method: "POST",
  });
}

export function denyRequest(approvalId: string, payload: DenyApprovalRequest): Promise<ApprovalRequest> {
  return requestJson<ApprovalRequest>(`/api/approvals/${approvalId}/deny`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

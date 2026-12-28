import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AppState, Project, Task, TaskPreview } from "@acs/shared";
import { createControlServer } from "../packages/server/src/app.js";

const runFile = promisify(execFile);
const fixture = await mkdtemp(join(tmpdir(), "agent-ctrl-orchestration-"));
await writeFile(join(fixture, "README.md"), "# Live orchestration smoke fixture\n", "utf8");
await runFile("git", ["init", "--quiet"], { cwd: fixture });

process.env.AGENT_CONTROL_LIVE_AGENTS = "1";
process.env.AGENT_CONTROL_PROVIDER_PROBES = "0";

const control = await createControlServer({ cwd: fixture, port: 0 });
await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
const address = control.server.address();
const port = typeof address === "object" && address ? address.port : 0;
const baseUrl = `http://${control.host}:${port}`;

try {
  let state = await request<AppState>("/api/state");
  const project = state.projects[0];
  if (!project) throw new Error("Smoke server did not create a default project.");
  const claude = state.agentProfiles.find((profile) => profile.id === "claude/default");
  const codex = state.agentProfiles.find((profile) => profile.id === "codex/default");
  if (claude?.health !== "ready" || claude.authStatus !== "authenticated") {
    throw new Error(`Claude is not ready (${claude?.health ?? "missing"}/${claude?.authStatus ?? "unknown"}).`);
  }
  if (codex?.health !== "ready") throw new Error(`Codex is not ready (${codex?.health ?? "missing"}).`);

  await request<Project>(`/api/projects/${project.id}`, "PATCH", { primaryAgentProfileId: claude.id });
  await request<Project>(`/api/projects/${project.id}/orchestration`, "PATCH", {
    maxWorkerCount: 1,
    workerProfileIds: [codex.id],
  });
  const preview = await request<TaskPreview>("/api/tasks/preview", "POST", {
    projectId: project.id,
    prompt: "Read README.md in this folder and give a one-sentence assessment of it. Do not modify any files.",
    maxWorkerCount: 1,
  });
  if (preview.delegationPlan?.leadAdapterId !== "claude") {
    throw new Error(`Expected Claude lead, got ${preview.delegationPlan?.leadAdapterId ?? "none"}.`);
  }
  const task = await request<Task>(`/api/task-previews/${preview.id}/approve`, "POST", {});

  const deadline = Date.now() + 6 * 60 * 1000;
  do {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    state = await request<AppState>("/api/state");
    const current = state.tasks.find((candidate) => candidate.id === task.id);
    if (current && ["completed", "failed", "interrupted", "cancelled"].includes(current.status)) break;
  } while (Date.now() < deadline);

  state = await request<AppState>("/api/state");
  const finishedTask = state.tasks.find((candidate) => candidate.id === task.id);
  const sessions = state.sessions.filter((session) => session.taskId === task.id);
  const summary = sessions.map((session) => ({
    adapter: session.adapterId,
    role: finishedTask?.steps.find((step) => step.id === session.stepId)?.orchestrationRole,
    status: session.status,
    assistantMessages: session.messages?.filter((message) => message.role === "assistant").length ?? 0,
    externalSession: Boolean(session.externalSessionId),
  }));
  console.log(JSON.stringify({ fixture, taskStatus: finishedTask?.status, sessions: summary }, null, 2));

  if (finishedTask?.status !== "completed") throw new Error(`Mission ended as ${finishedTask?.status ?? "missing"}.`);
  const verdict = finishedTask.leadVerdicts?.at(-1)?.verdict;
  if (verdict !== "accept" && verdict !== "synthesize") {
    throw new Error(`The Lead did not accept the result (verdict: ${verdict ?? "none"}).`);
  }
  if (!summary.some((session) => session.adapter === "claude" && session.assistantMessages > 0)) {
    throw new Error("Claude did not produce a normalized assistant message.");
  }
  if (!summary.some((session) => session.adapter === "codex" && session.assistantMessages > 0)) {
    throw new Error("Codex did not produce a normalized assistant message.");
  }
} finally {
  await new Promise<void>((resolve) => control.server.close(() => resolve()));
}

async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path} failed (${response.status}): ${await response.text()}`);
  return response.json() as Promise<T>;
}

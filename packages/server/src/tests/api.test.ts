import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AdapterStatus,
  AgentKind,
  AgentProfile,
  AppState,
  ApprovalRequest,
  HandoverRecord,
  Project,
  SkillDefinition,
  Task,
  TaskPreview,
} from "@acs/shared";
import { createControlServer } from "../app.js";

// A hosted Windows disk can take several seconds to flush one series of state changes.
vi.setConfig({ testTimeout: process.env.GITHUB_ACTIONS ? 90_000 : 45_000 });

describe("control API", () => {
  const servers: Array<{ close: () => void }> = [];

  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.close();
    }
    vi.unstubAllEnvs();
  });

  it("creates a supervised task and approval-gates mutating work", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");

    const cwd = mkdtempSync(join(tmpdir(), "acs-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);

    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    const created = (await postJson(`${baseUrl}/api/tasks`, {
      prompt: "Implement a small UI improvement",
    })) as Task;
    expect(created.steps).toHaveLength(4);
    expect(created.delegationPlan?.workers).toHaveLength(2);

    const state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const implementationStep = state.tasks
      .find((task) => task.id === created.id)
      ?.steps.find((step) => step.routeDecision?.phase === "implementation");
    const pending = state.approvals.find((approval) => approval.stepId === implementationStep?.id);

    expect(implementationStep?.routeDecision).toBeDefined();
    expect(implementationStep?.orchestrationRole).toBe("worker");
    expect(implementationStep?.adapterId).toBe(implementationStep?.routeDecision?.selectedAdapterId);
    expect(pending?.status).toBe("pending");
    expect(pending?.risks).toContain("workspace-write");
    expect(state.decisionRecords.some((decision) => decision.category === "routing")).toBe(true);

    const approved = (await postJson(`${baseUrl}/api/approvals/${pending?.id}/approve`, {})) as ApprovalRequest;
    expect(["approved", "executing", "completed"]).toContain(approved.status);

    await waitFor(async () => {
      const nextState = (await getJson(`${baseUrl}/api/state`)) as AppState;
      return nextState.approvals.find((approval) => approval.id === pending?.id)?.status === "completed";
    });
  });

  it("releases an orphaned writer lock after a server restart", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");

    const cwd = mkdtempSync(join(tmpdir(), "acs-restart-test-"));
    const firstControl = await createTestServer(cwd);
    await new Promise<void>((resolve) => firstControl.server.listen(0, firstControl.host, resolve));

    const firstAddress = firstControl.server.address();
    const firstPort = typeof firstAddress === "object" && firstAddress ? firstAddress.port : 0;
    const firstBaseUrl = `http://${firstControl.host}:${firstPort}`;
    const task = (await postJson(`${firstBaseUrl}/api/tasks`, {
      prompt: "Implement a restart recovery fixture",
    })) as Task;
    const firstState = (await getJson(`${firstBaseUrl}/api/state`)) as AppState;
    const approval = firstState.approvals.find((candidate) => candidate.taskId === task.id);
    const session = firstState.sessions.find((candidate) => candidate.id === approval?.sessionId);
    const projectId = task.projectId ?? approval?.projectId;
    expect(approval).toBeDefined();
    expect(session).toBeDefined();
    expect(projectId).toBeDefined();

    firstControl.store.upsertApproval({
      ...approval!,
      status: "executing",
      updatedAt: new Date().toISOString(),
    });
    firstControl.store.updateSession(session!.id, (candidate) => ({
      ...candidate,
      status: "running",
      updatedAt: new Date().toISOString(),
    }));
    firstControl.store.setProjectLock(projectId!, {
      projectId,
      holder: {
        id: "lock_orphaned",
        approvalId: approval!.id,
        sessionId: session!.id,
        adapterId: approval!.adapterId,
        profileId: approval!.profileId,
        label: approval!.title,
        reason: approval!.description,
        status: "held",
        requestedAt: new Date().toISOString(),
        acquiredAt: new Date().toISOString(),
      },
      queue: [],
    });
    await new Promise<void>((resolve) => firstControl.server.close(() => resolve()));

    const secondControl = await createTestServer(cwd);
    await new Promise<void>((resolve) => secondControl.server.listen(0, secondControl.host, resolve));
    servers.push(secondControl.server);
    const secondAddress = secondControl.server.address();
    const secondPort = typeof secondAddress === "object" && secondAddress ? secondAddress.port : 0;
    const secondBaseUrl = `http://${secondControl.host}:${secondPort}`;

    let recovered = (await getJson(`${secondBaseUrl}/api/state`)) as AppState;
    expect(recovered.projectLocks[projectId!]?.holder).toBeUndefined();
    expect(recovered.approvals.find((candidate) => candidate.id === approval!.id)?.status).toBe("failed");
    expect(recovered.sessions.find((candidate) => candidate.id === session!.id)?.status).toBe("interrupted");

    const nextTask = (await postJson(`${secondBaseUrl}/api/tasks`, {
      prompt: "Implement work after restart recovery",
    })) as Task;
    recovered = (await getJson(`${secondBaseUrl}/api/state`)) as AppState;
    const nextApproval = recovered.approvals.find(
      (candidate) => candidate.taskId === nextTask.id && candidate.status === "pending",
    );
    expect(nextApproval).toBeDefined();
    await postJson(`${secondBaseUrl}/api/approvals/${nextApproval!.id}/approve`, {});
    await waitFor(async () => {
      const state = (await getJson(`${secondBaseUrl}/api/state`)) as AppState;
      return state.approvals.find((candidate) => candidate.id === nextApproval!.id)?.status === "completed";
    });
  });

  it("creates a handover on denial and continues it behind approval", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");

    const cwd = mkdtempSync(join(tmpdir(), "acs-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);

    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    await postJson(`${baseUrl}/api/tasks`, {
      prompt: "Implement a small UI improvement",
    });
    const initialState = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const implementationStep = initialState.tasks[0]?.steps.find((step) => step.routeDecision?.phase === "implementation");
    const pending = initialState.approvals.find((approval) => approval.stepId === implementationStep?.id);
    expect(pending).toBeDefined();

    await postJson(`${baseUrl}/api/approvals/${pending?.id}/deny`, {
      reason: "Save quota for now.",
    });
    const deniedState = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const handover = deniedState.handoverRecords.find((candidate) => candidate.trigger === "denial");
    expect(handover?.status).toBe("pending");
    expect(handover?.summary).toContain("Save quota for now");
    expect(handover?.routeDecision).toBeDefined();

    const continued = (await postJson(`${baseUrl}/api/handovers/${handover?.id}/continue`, {})) as HandoverRecord;
    expect(continued.status).toBe("continued");
    expect(continued.continuationApprovalId).toBeDefined();
    expect(continued.continuationSessionId).toBeDefined();

    const continuedState = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(continuedState.sessions.some((session) => session.id === continued.continuationSessionId)).toBe(true);
    expect(continuedState.approvals.find((approval) => approval.id === continued.continuationApprovalId)?.status).toBe(
      "pending",
    );
  });

  it("registers projects, previews a plan, and materializes sessions only after approval", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");

    const cwd = mkdtempSync(join(tmpdir(), "acs-test-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "acs-project-"));
    mkdirSync(join(cwd, ".claude", "skills", "gstack", "demo-skill"), { recursive: true });
    writeFileSync(
      join(cwd, ".claude", "skills", "gstack", "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo workflow skill.\n---\n\n# Demo\n",
    );

    const control = await createTestServer(cwd, async () => projectRoot);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);

    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    const selectedFolder = (await postJson(`${baseUrl}/api/projects/select-folder`, {})) as {
      path?: string;
      cancelled: boolean;
    };
    expect(selectedFolder).toEqual({ path: projectRoot, cancelled: false });

    const project = (await postJson(`${baseUrl}/api/projects`, { rootPath: projectRoot })) as Project;
    expect(project.rootPath).toBe(projectRoot);
    await postJson(`${baseUrl}/api/projects/${project.id}/activate`, {});

    const skills = (await getJson(`${baseUrl}/api/skills`)) as SkillDefinition[];
    const demoSkill = skills.find((skill) => skill.name === "demo-skill");
    expect(demoSkill).toBeDefined();

    const preview = (await postJson(`${baseUrl}/api/tasks/preview`, {
      projectId: project.id,
      prompt: "Implement a small routed change",
      attachedSkillIds: demoSkill ? [demoSkill.id] : [],
    })) as TaskPreview;
    expect(preview.projectId).toBe(project.id);
    expect(preview.steps).toHaveLength(4);
    expect(preview.delegationPlan?.leadAdapterId).toBeDefined();
    expect(preview.delegationPlan?.workers).toHaveLength(2);
    expect(preview.steps.some((step) => step.attachedSkillIds.includes(demoSkill?.id ?? ""))).toBe(true);

    let state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.sessions.filter((session) => session.projectId === project.id)).toHaveLength(0);

    const task = (await postJson(`${baseUrl}/api/task-previews/${preview.id}/approve`, {})) as Task;
    expect(task.projectId).toBe(project.id);

    state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.sessions.filter((session) => session.projectId === project.id)).toHaveLength(4);
    const implementationApproval = state.approvals.find((approval) => approval.projectId === project.id);
    expect(implementationApproval?.action.kind).toBe("agent_turn");
    if (implementationApproval?.action.kind === "agent_turn") {
      expect(implementationApproval.action.cwd).toBe(projectRoot);
    }
  });

  it("updates project primary profile and creates Ollama profiles", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");

    const cwd = mkdtempSync(join(tmpdir(), "acs-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);

    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    const initial = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const project = initial.projects[0];
    expect(project).toBeDefined();

    const ollama = (await postJson(`${baseUrl}/api/profiles`, {
      providerType: "ollama",
      label: "Ollama Qwen",
      model: "qwen2.5-coder",
    })) as AgentProfile;
    expect(ollama.id).toBe("ollama/qwen2.5-coder");

    const updatedProject = (await patchJson(`${baseUrl}/api/projects/${project.id}`, {
      primaryAgentProfileId: "claude/default",
    })) as Project;
    expect(updatedProject.primaryAgentProfileId).toBe("claude/default");

    const policyProject = (await patchJson(`${baseUrl}/api/projects/${project.id}/orchestration`, {
      maxWorkerCount: 3,
    })) as Project;
    expect(policyProject.orchestration.maxWorkerCount).toBe(3);
  });

  it("creates a replan preview for an existing task", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");

    const cwd = mkdtempSync(join(tmpdir(), "acs-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);

    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    const task = (await postJson(`${baseUrl}/api/tasks`, {
      prompt: "Review the app without changing files",
    })) as Task;
    const preview = (await postJson(`${baseUrl}/api/tasks/${task.id}/replan`, {
      prompt: "Use one worker only",
      maxWorkerCount: 1,
    })) as TaskPreview;

    expect(preview.status).toBe("pending");
    expect(preview.delegationPlan?.workers).toHaveLength(1);
    expect(preview.title).toContain("replan");
  });

  it("supports read-only messages, editable mutation approvals and preview cancellation", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");

    const cwd = mkdtempSync(join(tmpdir(), "acs-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);

    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    const preview = (await postJson(`${baseUrl}/api/tasks/preview`, {
      prompt: "Inspect the settings flow",
    })) as TaskPreview;
    const cancelled = (await postJson(`${baseUrl}/api/task-previews/${preview.id}/cancel`, {})) as TaskPreview;
    expect(cancelled.status).toBe("cancelled");

    const task = (await postJson(`${baseUrl}/api/tasks`, {
      prompt: "Review the app and verify the settings flow",
    })) as Task;
    let state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const codexSession = state.sessions.find((session) => session.taskId === task.id && session.adapterId === "codex");
    const antigravitySession = state.sessions.find(
      (session) => session.taskId === task.id && session.adapterId === "antigravity",
    );
    expect(codexSession).toBeDefined();
    expect(antigravitySession).toBeDefined();

    const readOnly = (await postJson(`${baseUrl}/api/sessions/${codexSession?.id}/message`, {
      text: "Summarize current behavior only.",
      mode: "read_only",
    })) as { started: boolean };
    expect(readOnly.started).toBe(true);

    const proposed = (await postJson(`${baseUrl}/api/sessions/${codexSession?.id}/message`, {
      text: "Update the settings copy.",
      mode: "may_modify",
    })) as ApprovalRequest;
    expect(proposed.status).toBe("pending");
    expect(proposed.action.kind).toBe("agent_turn");

    const edited = (await patchJson(`${baseUrl}/api/approvals/${proposed.id}`, {
      description: "Update only the settings heading.",
      prompt: "Update only the settings heading.",
    })) as ApprovalRequest;
    expect(edited.description).toBe("Update only the settings heading.");
    expect(edited.action.kind === "agent_turn" ? edited.action.prompt : "").toBe("Update only the settings heading.");

    // Antigravity is a read-only agent like any other here. Nothing opens it in a window of its own.
    for (const route of ["launch-handoff", "complete-handoff"]) {
      const removed = await fetch(`${baseUrl}/api/sessions/${antigravitySession?.id}/${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Verify the UI interactively.", summary: "Done elsewhere." }),
      });
      expect(removed.status, route).toBe(404);
    }
    state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.sessions.find((session) => session.id === antigravitySession?.id)?.artifacts?.some((artifact) => artifact.title === "Interactive handoff result") ?? false).toBe(false);
    expect(state.approvals.some((approval) => (approval.action as { kind: string }).kind === "desktop_control")).toBe(false);
  });

  it("persists setup consent and keeps Demo isolated from real state", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
    const cwd = mkdtempSync(join(tmpdir(), "acs-setup-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);
    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    let state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.globalSettings.onboarding.status).toBe("pending");
    expect(state.providerDiagnostics.find((provider) => provider.adapterId === "codex")?.status).toBe("ready");

    const safeTest = (await postJson(`${baseUrl}/api/setup/safe-test`, {})) as { ok: boolean };
    expect(safeTest.ok).toBe(true);
    state = (await postJson(`${baseUrl}/api/setup/complete`, { liveExecutionEnabled: true })) as AppState;
    expect(state.globalSettings.onboarding.status).toBe("completed");
    expect(state.liveAgentsEnabled).toBe(true);

    const realTaskCount = state.tasks.length;
    const demoState = (await postJson(`${baseUrl}/api/demo/start`, {})) as AppState;
    expect(demoState.globalSettings.appMode).toBe("demo");
    expect(demoState.tasks[0]?.id).toBe("demo_task");
    await postJson(`${baseUrl}/api/approvals/demo_approval/approve`, {});
    const completedDemo = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(completedDemo.tasks[0]?.status).toBe("completed");
    expect(completedDemo.sessions[0]?.artifacts?.[0]?.path).toBe("src/App.tsx");

    state = (await postJson(`${baseUrl}/api/demo/exit`, {})) as AppState;
    expect(state.globalSettings.appMode).toBe("workspace");
    expect(state.tasks).toHaveLength(realTaskCount);
    expect(state.tasks.some((task) => task.id === "demo_task")).toBe(false);
  });

  it("archives, restores, recovers, deletes, exports, and validates backups", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
    const cwd = mkdtempSync(join(tmpdir(), "acs-lifecycle-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);
    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    const task = (await postJson(`${baseUrl}/api/tasks`, { prompt: "Implement a lifecycle fixture" })) as Task;
    const recovered = (await postJson(`${baseUrl}/api/tasks/${task.id}/recover`, {})) as Task;
    expect(recovered.status).toBe("interrupted");
    expect(recovered.recoveryCount).toBe(1);

    let archived = (await postJson(`${baseUrl}/api/tasks/${task.id}/archive`, {})) as Task;
    expect(archived.archivedAt).toBeTruthy();
    archived = (await postJson(`${baseUrl}/api/tasks/${task.id}/restore`, {})) as Task;
    expect(archived.archivedAt).toBeUndefined();

    const projectResponse = await fetch(`${baseUrl}/api/projects/${task.projectId}/export`);
    expect(projectResponse.status).toBe(200);
    const projectExport = await projectResponse.json() as { tasks: Task[] };
    expect(projectExport.tasks.some((candidate) => candidate.id === task.id)).toBe(true);

    const backupResponse = await fetch(`${baseUrl}/api/backups/export`);
    const backup = await backupResponse.json() as { schemaVersion: number; state: AppState };
    expect(backup.schemaVersion).toBe(1);
    expect(backup.state.projectLocks[task.projectId!]?.holder).toBeUndefined();

    const invalidRestore = await fetch(`${baseUrl}/api/backups/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ schemaVersion: 99 }),
    });
    expect(invalidRestore.status).toBe(400);
    expect((await invalidRestore.json() as { code: string }).code).toBe("INVALID_BACKUP");

    await postJson(`${baseUrl}/api/tasks/${task.id}/archive`, {});
    const deleteResponse = await fetch(`${baseUrl}/api/tasks/${task.id}`, { method: "DELETE" });
    expect(deleteResponse.status).toBe(204);
    const finalState = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(finalState.tasks.some((candidate) => candidate.id === task.id)).toBe(false);
  });

  it("refuses relative folder paths and reopens a removed project when its folder is opened again", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
    const cwd = mkdtempSync(join(tmpdir(), "acs-folders-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);
    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    const relative = await fetch(`${baseUrl}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rootPath: "some/relative/folder" }),
    });
    expect(relative.status).toBe(400);
    expect((await relative.json() as { code: string }).code).toBe("PROJECT_PATH_NOT_ABSOLUTE");

    const first = mkdtempSync(join(tmpdir(), "acs-folders-first-"));
    const project = (await postJson(`${baseUrl}/api/projects`, { rootPath: first })) as Project;
    expect(project.status).toBe("active");

    const removed = (await postJson(`${baseUrl}/api/projects/${project.id}/remove`, {})) as Project;
    expect(removed.status).toBe("archived");

    const reopened = (await postJson(`${baseUrl}/api/projects`, { rootPath: first })) as Project;
    expect(reopened.id).toBe(project.id);
    expect(reopened.status).toBe("active");
    let state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.activeProjectId).toBe(project.id);

    const second = mkdtempSync(join(tmpdir(), "acs-folders-second-"));
    const relativeMove = await fetch(`${baseUrl}/api/projects/${project.id}/relocate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rootPath: "elsewhere" }),
    });
    expect(relativeMove.status).toBe(400);
    const moved = (await postJson(`${baseUrl}/api/projects/${project.id}/relocate`, { rootPath: second })) as Project;
    expect(moved.id).toBe(project.id);
    expect(moved.status).toBe("active");
    expect(moved.rootPath.toLowerCase()).toBe(second.toLowerCase());
    state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.projects.filter((candidate) => candidate.id === project.id)).toHaveLength(1);
  });

  it("refuses to archive a task that is waiting, and records single-request plans as automatic", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
    const cwd = mkdtempSync(join(tmpdir(), "acs-archive-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);
    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    const task = (await postJson(`${baseUrl}/api/tasks`, { prompt: "Implement a fixture that waits for approval" })) as Task;
    let state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const planRecord = state.decisionRecords.find((decision) => decision.taskId === task.id && decision.category === "plan");
    expect(planRecord?.title).toBe("Plan approved automatically for an API caller");
    expect(planRecord?.actor).toBe("system");
    expect(state.decisionRecords.some((decision) => decision.title === "Supervisor plan approved")).toBe(false);

    await waitFor(async () => {
      const current = (await getJson(`${baseUrl}/api/state`)) as AppState;
      return current.tasks.find((candidate) => candidate.id === task.id)?.status === "awaiting_approval";
    });
    const refused = await fetch(`${baseUrl}/api/tasks/${task.id}/archive`, { method: "POST" });
    expect(refused.status).toBe(409);
    expect((await refused.json() as { code: string }).code).toBe("TASK_IN_PROGRESS");
    state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.tasks.find((candidate) => candidate.id === task.id)?.archivedAt).toBeUndefined();

    await postJson(`${baseUrl}/api/tasks/${task.id}/recover`, {});
    const archived = (await postJson(`${baseUrl}/api/tasks/${task.id}/archive`, {})) as Task;
    expect(archived.archivedAt).toBeTruthy();
  });

  it("restores a backup to the state it was taken from and keeps a copy of what it replaced", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
    const cwd = mkdtempSync(join(tmpdir(), "acs-backup-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);
    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    const kept = (await postJson(`${baseUrl}/api/tasks`, { prompt: "Review the fixture that exists before the backup" })) as Task;
    const backup = await (await fetch(`${baseUrl}/api/backups/export`)).json() as { schemaVersion: number; state: AppState };
    expect(backup.state.tasks.some((task) => task.id === kept.id)).toBe(true);

    const later = (await postJson(`${baseUrl}/api/tasks`, { prompt: "Review the fixture that is created after the backup" })) as Task;
    let state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.tasks.some((task) => task.id === later.id)).toBe(true);

    const restored = await fetch(`${baseUrl}/api/backups/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(backup),
    });
    expect(restored.status).toBe(200);
    state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.tasks.map((task) => task.id).sort()).toEqual(backup.state.tasks.map((task) => task.id).sort());
    expect(state.tasks.some((task) => task.id === later.id)).toBe(false);
    expect(state.projects.map((project) => project.id).sort()).toEqual(backup.state.projects.map((project) => project.id).sort());
    expect(state.decisionRecords.length).toBe(backup.state.decisionRecords.length);

    const safetyCopies = readdirSync(join(cwd, "data", "backups"));
    const safetyCopy = safetyCopies.find((name) => name.startsWith("before-restore-"));
    expect(safetyCopy).toBeTruthy();
  });

  it("keeps prompts and folder paths out of the feedback bundle", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
    const cwd = mkdtempSync(join(tmpdir(), "acs-feedback-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);
    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    const folder = mkdtempSync(join(tmpdir(), "acs-recognisable-folder-"));
    const project = (await postJson(`${baseUrl}/api/projects`, { rootPath: folder })) as Project;
    const marker = "zebra-crossing-marker-7341";
    await postJson(`${baseUrl}/api/tasks`, { projectId: project.id, prompt: `Implement the ${marker} change in the settings screen` });
    await waitFor(async () => {
      const current = (await getJson(`${baseUrl}/api/state`)) as AppState;
      return current.decisionRecords.length > 0;
    });

    const bundle = await (await fetch(`${baseUrl}/api/feedback/export`)).text();
    expect(bundle).not.toContain(marker);
    expect(bundle.toLowerCase()).not.toContain(folder.toLowerCase());
    expect(bundle.toLowerCase()).not.toContain(JSON.stringify(folder).slice(1, -1).toLowerCase());
    expect(bundle).not.toContain("acs-recognisable-folder-");
  });

  it("returns the same project for a duplicate folder and asks before registering a nested one", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
    const cwd = mkdtempSync(join(tmpdir(), "acs-nested-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);
    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    const outer = mkdtempSync(join(tmpdir(), "acs-nested-outer-"));
    const inner = join(outer, "packages", "inner");
    mkdirSync(inner, { recursive: true });

    const first = (await postJson(`${baseUrl}/api/projects`, { rootPath: outer })) as Project;
    const again = (await postJson(`${baseUrl}/api/projects`, { rootPath: outer })) as Project;
    expect(again.id).toBe(first.id);
    let state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.projects.filter((project) => project.rootPath.toLowerCase() === outer.toLowerCase())).toHaveLength(1);

    const nested = await fetch(`${baseUrl}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rootPath: inner }),
    });
    expect(nested.status).toBe(409);
    expect((await nested.json() as { code: string }).code).toBe("NESTED_PROJECT");
    state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.projects.some((project) => project.rootPath.toLowerCase() === inner.toLowerCase())).toBe(false);

    const confirmed = await fetch(`${baseUrl}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rootPath: inner, confirmNested: true }),
    });
    expect(confirmed.status).toBe(201);
    const innerProject = await confirmed.json() as Project;
    expect(innerProject.id).not.toBe(first.id);
    state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.projectLocks[first.id]).not.toBe(state.projectLocks[innerProject.id]);
  });

  it("stops cleanly when a review-only agent is chosen for an editing step", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
    const cwd = mkdtempSync(join(tmpdir(), "acs-unfit-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);
    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    const folder = mkdtempSync(join(tmpdir(), "acs-unfit-folder-"));
    writeFileSync(join(folder, "untouched.txt"), "original");
    const project = (await postJson(`${baseUrl}/api/projects`, { rootPath: folder })) as Project;
    let state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const reviewOnly = state.agentProfiles.find((profile) => profile.adapterId === "antigravity")!;
    expect(reviewOnly.capabilities.approvalGatedMutation).toBe(false);

    const preview = (await postJson(`${baseUrl}/api/tasks/preview`, {
      projectId: project.id,
      prompt: "Implement a small change to the heading",
    })) as TaskPreview;
    const editingStep = preview.delegationPlan!.workers.find((worker) => worker.mutating)!;
    const changed = (await patchJson(`${baseUrl}/api/task-previews/${preview.id}`, {
      workerOverrides: [{ assignmentId: editingStep.id, profileId: reviewOnly.id }],
    })) as TaskPreview;
    const changedStep = changed.delegationPlan!.workers.find((worker) => worker.id === editingStep.id)!;
    expect(changedStep.adapterId).toBe("antigravity");
    expect(changedStep.approvalDescription).toContain("Antigravity");
    expect(changedStep.approvalDescription).not.toContain("Codex");

    const task = (await postJson(`${baseUrl}/api/task-previews/${preview.id}/approve`, {})) as Task;
    state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    expect(state.decisionRecords.some((decision) => decision.title === "Helper agent changed" && decision.actor === "human")).toBe(true);
    const approval = state.approvals.find((candidate) => candidate.taskId === task.id && candidate.status === "pending")!;
    expect(approval.adapterId).toBe("antigravity");
    expect(approval.description).toContain("Antigravity");

    await postJson(`${baseUrl}/api/approvals/${approval.id}/approve`, {});
    await waitFor(async () => {
      const current = (await getJson(`${baseUrl}/api/state`)) as AppState;
      const step = current.tasks.find((candidate) => candidate.id === task.id)?.steps.find((candidate) => candidate.title === editingStep.title);
      return step?.status === "interrupted";
    }, 8000);

    state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const stoppedStep = state.tasks.find((candidate) => candidate.id === task.id)!.steps.find((candidate) => candidate.title === editingStep.title)!;
    expect(stoppedStep.adapterId).toBe("antigravity");
    expect(stoppedStep.notes).toContain("Antigravity can review this task, but it cannot edit files here");
    expect(state.handoverRecords.some((handover) => handover.taskId === task.id && handover.status === "pending")).toBe(true);
    expect(state.projectLocks[project.id]?.holder).toBeUndefined();
    expect(state.projectLocks[project.id]?.queue ?? []).toHaveLength(0);
    expect(readFileSync(join(folder, "untouched.txt"), "utf8")).toBe("original");
    expect(readdirSync(folder)).toEqual(["untouched.txt"]);
  });

  it("gives every helper step to the Lead when no helper is chosen", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
    const cwd = mkdtempSync(join(tmpdir(), "acs-pool-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);
    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    const folder = mkdtempSync(join(tmpdir(), "acs-pool-folder-"));
    const project = (await postJson(`${baseUrl}/api/projects`, { rootPath: folder })) as Project;
    const updated = (await patchJson(`${baseUrl}/api/projects/${project.id}/orchestration`, { workerProfileIds: [] })) as Project;
    expect(updated.orchestration.workerProfileIds).toEqual([]);

    const preview = (await postJson(`${baseUrl}/api/tasks/preview`, {
      projectId: project.id,
      prompt: "Implement a small change to the heading",
    })) as TaskPreview;
    const plan = preview.delegationPlan!;
    expect(plan.workers.length).toBeGreaterThan(0);
    expect(plan.workers.every((worker) => worker.adapterId === plan.leadAdapterId)).toBe(true);
  });

  it("rejects missing project roots", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");

    const cwd = mkdtempSync(join(tmpdir(), "acs-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);

    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;
    const response = await fetch(`${baseUrl}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rootPath: join(cwd, "missing") }),
    });

    expect(response.status).toBe(400);
  });

  it("does not report a usage figure as configured when only a warning threshold is set", async () => {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
    vi.stubEnv("AGENT_CONTROL_LIMIT_CODEX_THRESHOLD", "30");

    const cwd = mkdtempSync(join(tmpdir(), "acs-test-"));
    const control = await createTestServer(cwd);
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);

    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const state = (await getJson(`http://${control.host}:${port}/api/state`)) as AppState;
    const codex = state.agentProfiles.find((profile) => profile.id === "codex/default")!;

    // The threshold moves the warning line. It is not a figure, so the refresh must still ask the provider
    // and, with no provider answer, report no figure instead of claiming a configured source.
    expect(codex.limits.source).toBe("unavailable");
    expect(codex.limits.thresholdPercent).toBe(30);
    expect(codex.limits.remainingPercent).toBeUndefined();
    // No count of local activity stands in for the missing figure.
    expect(JSON.stringify(state.adapters.map((adapter) => adapter.limits))).not.toMatch(/estimate|observed/i);
    expect(JSON.stringify(state.agentProfiles.map((profile) => profile.limits))).not.toMatch(/estimate|observed/i);
  });
});

function createTestServer(cwd: string, folderSelector?: () => Promise<string | undefined>) {
  return createControlServer({ cwd, port: 0, adapterStatuses: testAdapterStatuses(), folderSelector, policyPath: join(cwd, "no-policy.json"), allowScriptedPlanStart: true });
}

function testAdapterStatuses(): AdapterStatus[] {
  const checkedAt = new Date().toISOString();
  const capabilities = {
    startSession: true,
    resumeSession: true,
    streamEvents: true,
    interrupt: true,
    semanticControl: true,
    desktopObservation: false,
    approvalGatedMutation: true,
  };
  const labels: Record<AgentKind, string> = {
    codex: "Codex",
    claude: "Claude Code",
    antigravity: "Antigravity",
    ollama: "Ollama",
  };

  return (Object.keys(labels) as AgentKind[]).map((adapterId) => ({
    id: adapterId,
    label: labels[adapterId],
    health: adapterId === "claude" ? "disabled" : adapterId === "ollama" ? "missing" : "ready",
    installed: adapterId !== "ollama",
    authStatus: adapterId === "claude" ? "unauthenticated" : "unknown",
    executionMode:
      adapterId === "antigravity" ? "managed_read_only" : adapterId === "claude" ? "disabled" : "managed",
    capabilities: {
      ...capabilities,
      approvalGatedMutation: adapterId !== "antigravity",
    },
    limits: {
      adapterId,
      label: labels[adapterId],
      source: "unavailable",
      level: "unknown",
      message: "Provider quota is unavailable in deterministic API tests.",
      thresholdPercent: 50,
      lastCheckedAt: checkedAt,
    },
    lastCheckedAt: checkedAt,
  }));
}

async function getJson(url: string): Promise<unknown> {
  const response = await fetch(url);
  return response.json();
}

async function postJson(url: string, body: unknown): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return response.json();
}

async function patchJson(url: string, body: unknown): Promise<unknown> {
  const response = await fetch(url, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return response.json();
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  const deadline = process.env.GITHUB_ACTIONS ? Math.max(30_000, timeoutMs) : timeoutMs;
  while (Date.now() - started < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 75));
  }
  throw new Error("Timed out waiting for condition");
}

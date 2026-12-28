import type { AgentSession, AppState, ApprovalRequest, Project, Task, TaskPreview } from "@acs/shared";
import { askPerson, confirm, pick, refuseInDemo, type Context } from "../context.js";
import { CliError, UsageError } from "../errors.js";
import { followTask, nextActionLines } from "../follow.js";
import { planLines, planView } from "../plan.js";
import {
  agentName,
  approvalTitle,
  formatTime,
  friendlyMessage,
  friendlyStatus,
  friendlyStepTitle,
  indent,
  isInternalAgentPrompt,
  table,
  verdictPhrase,
} from "../words.js";

const IN_PROGRESS = ["queued", "planning", "running", "awaiting_approval"];

export function projectFor(ctx: Context, state: AppState): Project {
  const open = state.projects.filter((project) => project.status !== "archived");
  const project = ctx.flags.project
    ? pick(open, ctx.flags.project, "project", "projects list")
    : open.find((candidate) => candidate.id === state.activeProjectId);
  if (!project) {
    throw new CliError("No folder is open.", "Open one with: agent-ctrl projects open <full path>", "NO_PROJECT");
  }
  if (project.status === "missing") {
    throw new CliError(
      `The folder for ${project.name} cannot be found.`,
      "Open the folder again with agent-ctrl projects open <full path>, or choose another project with agent-ctrl projects use <id>.",
      "PROJECT_FOLDER_MISSING",
    );
  }
  return project;
}

export async function taskNew(ctx: Context): Promise<void> {
  const prompt = ctx.args.join(" ").trim();
  if (!prompt) throw new UsageError('Describe the task: agent-ctrl task new "<request>"');
  let maxWorkerCount: number | undefined;
  if (ctx.flags.helpers !== undefined) {
    maxWorkerCount = Number(ctx.flags.helpers);
    if (!Number.isInteger(maxWorkerCount) || maxWorkerCount < 0) {
      throw new UsageError("--helpers takes a whole number, for example --helpers 1.");
    }
  }

  const before = await ctx.state();
  refuseInDemo(before, "starting a task");
  const project = projectFor(ctx, before);

  const preview = await ctx.client.post<TaskPreview>("/api/tasks/preview", { projectId: project.id, prompt, maxWorkerCount });
  const cancel = () => ctx.client.post<TaskPreview>(`/api/task-previews/${preview.id}/cancel`);
  let state: AppState;
  let answer: string;
  let view: ReturnType<typeof planView>;
  try {
    state = await ctx.state();
    view = planView(preview, state);
    for (const line of planLines(preview, state, view)) ctx.say(line);
    ctx.say();
    answer = await askPerson(ctx, 'Start this plan? Type "start" to begin, or "cancel" to drop it: ');
  } catch (error) {
    // A plan nobody answered is dropped, so it does not sit in the app waiting to be started.
    await cancel().catch(() => undefined);
    throw error;
  }

  if (!["start", "s", "y", "yes"].includes(answer)) {
    const cancelled = await cancel();
    ctx.result({ started: false, preview: cancelled, editsFiles: view.editsFiles, warnings: view.warnings }, () => {
      ctx.io.out("Cancelled. Nothing was started.");
    });
    return;
  }

  const since = new Date().toISOString();
  let task = await ctx.client.post<Task>(`/api/task-previews/${preview.id}/approve`);
  ctx.say(`Started task ${task.id}.`);
  state = await settle(ctx, task.id, since);
  task = state.tasks.find((candidate) => candidate.id === task.id) ?? task;
  ctx.result({ started: true, task, preview: { ...preview, status: "approved" }, editsFiles: view.editsFiles, warnings: view.warnings }, () => {
    ctx.io.out(`Status: ${friendlyStatus(task.status)}`);
    for (const line of nextActionLines(state, task)) ctx.io.out(line);
    ctx.io.out(`See the task: agent-ctrl task show ${task.id}`);
  });
}

/**
 * Follows a task after an action that set agents to work. With `--serve` this
 * always happens, because the service stops when the command ends.
 */
export async function settle(ctx: Context, taskId: string, since: string): Promise<AppState> {
  if (!ctx.flags.wait && !ctx.served) return ctx.state();
  ctx.say(ctx.served ? "Following the task until it needs you. The service stops when this command ends." : "Following the task until it needs you. Press Ctrl+C to stop following.");
  const state = await followTask(ctx, taskId, since);
  if (ctx.io.signal?.aborted) {
    ctx.say(ctx.served ? "Stopped. Work that was running has been cut off with the service." : "Stopped following. The task carries on in the service.");
  }
  return state;
}

export async function tasksList(ctx: Context): Promise<void> {
  const state = await ctx.state();
  const project = ctx.flags.all ? undefined : state.projects.length ? projectFor(ctx, state) : undefined;
  const tasks = state.tasks
    .filter((task) => !project || task.projectId === project.id)
    .filter((task) => ctx.flags.archived || !task.archivedAt)
    .sort((left, right) => (right.lastActivityAt ?? right.updatedAt).localeCompare(left.lastActivityAt ?? left.updatedAt));
  const waitingOn = (task: Task) => {
    const approval = state.approvals.find((candidate) => candidate.taskId === task.id && candidate.status === "pending");
    if (approval) return `approval ${approval.id}`;
    const handover = state.handoverRecords.find((candidate) => candidate.taskId === task.id && candidate.status === "pending");
    return handover ? `handover ${handover.id}` : "";
  };
  ctx.result(
    tasks.map((task) => ({
      id: task.id,
      projectId: task.projectId,
      title: task.title,
      status: task.status,
      archivedAt: task.archivedAt,
      updatedAt: task.updatedAt,
      waitingOn: waitingOn(task) || undefined,
    })),
    () => {
      if (project) ctx.io.out(`Project: ${project.name} (${project.rootPath})`);
      if (!tasks.length) {
        ctx.io.out('No tasks yet. Start one with: agent-ctrl task new "<request>"');
        return;
      }
      for (const line of table(
        ["ID", "STATUS", "WAITING ON", "UPDATED", "TITLE"],
        tasks.map((task) => [
          task.id,
          task.archivedAt ? "Archived" : friendlyStatus(task.status),
          waitingOn(task),
          formatTime(task.lastActivityAt ?? task.updatedAt),
          task.title,
        ]),
      )) {
        ctx.io.out(line);
      }
    },
  );
}

function visibleMessages(state: AppState, task: Task) {
  const sessions = state.sessions.filter((session) => session.taskId === task.id);
  const leads = (sessionId: string) => {
    const stepId = sessions.find((session) => session.id === sessionId)?.stepId;
    const role = task.steps.find((step) => step.id === stepId)?.orchestrationRole;
    return role === "lead" || role === "judge";
  };
  return sessions
    .flatMap((session) => session.messages ?? [])
    .filter(
      (message) =>
        message.role !== "system" &&
        !isInternalAgentPrompt(message.content) &&
        !(message.role === "operator" && message.content.trim() === task.prompt.trim()),
    )
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    .map((message) => ({
      id: message.id,
      sessionId: message.sessionId,
      createdAt: message.createdAt,
      role: message.role,
      speaker:
        message.role === "assistant"
          ? `${agentName(message.adapterId)}${leads(message.sessionId) ? " (Lead)" : ""}`
          : message.role === "operator"
            ? "You"
            : "Tool output",
      content: friendlyMessage(message.content),
    }));
}

export async function taskShow(ctx: Context): Promise<void> {
  const state = await ctx.state();
  const task = pick(state.tasks, ctx.args[0], "task", "tasks list");
  const project = state.projects.find((candidate) => candidate.id === task.projectId);
  const sessions = state.sessions.filter((session) => session.taskId === task.id);
  const messages = visibleMessages(state, task);
  const pendingApprovals = state.approvals.filter((approval) => approval.taskId === task.id && approval.status === "pending");
  const pendingHandovers = state.handoverRecords.filter((handover) => handover.taskId === task.id && handover.status === "pending");
  const changes = sessions
    .flatMap((session) => session.artifacts ?? [])
    .filter((artifact) => artifact.type === "file_change")
    .map((artifact) => ({ path: artifact.path ?? artifact.title, agent: agentName(artifact.adapterId), confidence: artifact.confidence }));

  ctx.result(
    {
      task,
      messages,
      leadVerdicts: task.leadVerdicts ?? [],
      pendingApprovals,
      pendingHandovers,
      changes,
      sessions: sessions.map((session) => ({
        id: session.id,
        adapterId: session.adapterId,
        stepId: session.stepId,
        title: session.title,
        status: session.status,
      })),
    },
    () => {
      const lead = task.delegationPlan?.leadLabel ?? agentName(task.steps.find((step) => step.orchestrationRole === "lead")?.adapterId ?? "agent");
      ctx.io.out(task.title);
      ctx.io.out(`ID:       ${task.id}`);
      ctx.io.out(`Status:   ${task.archivedAt ? "Archived" : friendlyStatus(task.status)}`);
      ctx.io.out(`Project:  ${project ? `${project.name} (${project.rootPath})` : "unknown"}`);
      ctx.io.out(`Lead:     ${lead}`);
      ctx.io.out(`Updated:  ${formatTime(task.lastActivityAt ?? task.updatedAt)}`);
      ctx.io.out("");
      ctx.io.out("Steps:");
      for (const [index, step] of task.steps.entries()) {
        const role = step.orchestrationRole === "lead" ? "Lead" : step.orchestrationRole === "judge" ? "Lead review" : "Helper";
        const agent = step.routeDecision?.selectedLabel ?? agentName(step.adapterId);
        ctx.io.out(`  ${index + 1}. ${friendlyStepTitle(step.title)} [${role}, ${agent}] ${friendlyStatus(step.status)}`);
      }
      ctx.io.out("");
      ctx.io.out("Conversation:");
      ctx.io.out("  You:");
      ctx.io.out(indent(task.prompt, "    "));
      for (const message of messages) {
        ctx.io.out(`  ${message.speaker}:`);
        ctx.io.out(indent(message.content, "    "));
      }
      if (!messages.length) {
        for (const step of task.steps.filter((candidate) => candidate.notes)) {
          const leadsStep = step.orchestrationRole === "lead" || step.orchestrationRole === "judge";
          ctx.io.out(`  ${agentName(step.adapterId)}${leadsStep ? " (Lead)" : ""}:`);
          ctx.io.out(indent(friendlyMessage(step.notes ?? ""), "    "));
        }
      }
      for (const verdict of task.leadVerdicts ?? []) {
        ctx.io.out("");
        ctx.io.out(`Lead verdict: ${verdictPhrase(verdict.verdict)}`);
        ctx.io.out(indent(friendlyMessage(verdict.rationale)));
      }
      if (changes.length) {
        ctx.io.out("");
        ctx.io.out("Changes:");
        for (const change of changes) ctx.io.out(`  ${change.path} (${change.agent})`);
      }
      ctx.io.out("");
      for (const line of nextActionLines(state, task)) ctx.io.out(line);
    },
  );
}

/** The agent a follow-up goes to when none is named: the Lead, or failing that the agent that worked last. */
function defaultSession(task: Task, sessions: AgentSession[]): AgentSession | undefined {
  const leadStep = task.steps.find((step) => step.orchestrationRole === "lead" || step.orchestrationRole === "judge");
  return sessions.find((session) => session.stepId === leadStep?.id) ?? sessions.at(-1);
}

export async function taskFollow(ctx: Context): Promise<void> {
  const text = ctx.args.slice(1).join(" ").trim();
  if (!ctx.args[0] || !text) throw new UsageError('Give the task and the message: agent-ctrl task follow <id> "<message>" [--edit]');
  const state = await ctx.state();
  refuseInDemo(state, "sending a message to an agent");
  const task = pick(state.tasks, ctx.args[0], "task", "tasks list");
  const sessions = state.sessions.filter((session) => session.taskId === task.id);
  const session = ctx.flags.session
    ? pick(sessions, ctx.flags.session, "agent session", `task show ${task.id} --json`)
    : defaultSession(task, sessions);
  if (!session) {
    throw new CliError("This task has no agent to send a message to yet.", "Start the task's plan first.", "NO_SESSION");
  }
  const agent = agentName(session.adapterId);
  const mode = ctx.flags.edit ? "may_modify" : "read_only";
  const since = new Date().toISOString();
  const response = await ctx.client.post<ApprovalRequest | { started: true; sessionId: string }>(
    `/api/sessions/${session.id}/message`,
    { text, mode },
  );

  if ("started" in response) {
    ctx.say(`Sent to ${agent} as a question. This cannot change your files.`);
    const after = await settle(ctx, task.id, since);
    const reply = after.sessions
      .find((candidate) => candidate.id === session.id)
      ?.messages?.filter((message) => message.role === "assistant" && message.createdAt >= since)
      .at(-1);
    ctx.result({ mode, started: true, sessionId: session.id, reply: reply?.content }, () => {
      if (reply) {
        ctx.io.out(`${agent}:`);
        ctx.io.out(indent(friendlyMessage(reply.content)));
      } else if (!ctx.flags.wait && !ctx.served) {
        ctx.io.out(`Read the answer with: agent-ctrl task show ${task.id}`);
      }
    });
    return;
  }

  ctx.result({ mode, started: false, approval: response }, () => {
    ctx.io.out(`Your message can change files, so it waits for your approval before it reaches ${agent}.`);
    ctx.io.out(`  Allow once:   agent-ctrl approval allow ${response.id}`);
    ctx.io.out(`  Don't allow:  agent-ctrl approval deny ${response.id}`);
  });
}

export async function taskStop(ctx: Context): Promise<void> {
  const state = await ctx.state();
  const task = pick(state.tasks, ctx.args[0], "task", "tasks list");
  const working = state.sessions.filter(
    (session) => session.taskId === task.id && (session.status === "running" || session.status === "planning"),
  );
  const stopped: Array<{ sessionId: string; agent: string; interrupted: boolean }> = [];
  for (const session of working) {
    const { interrupted } = await ctx.client.post<{ interrupted: boolean }>(`/api/sessions/${session.id}/interrupt`);
    stopped.push({ sessionId: session.id, agent: agentName(session.adapterId), interrupted });
  }
  ctx.result({ taskId: task.id, stopped }, () => {
    if (!stopped.length) {
      ctx.io.out("No agent is working on this task, so nothing was stopped.");
      if (IN_PROGRESS.includes(task.status)) {
        ctx.io.out(`To cancel requests that are waiting for you as well: agent-ctrl task recover ${task.id}`);
      }
      return;
    }
    for (const entry of stopped) {
      ctx.io.out(entry.interrupted ? `${entry.agent} was stopped.` : `${entry.agent} had nothing running, so nothing was stopped.`);
    }
  });
}

export async function taskRecover(ctx: Context): Promise<void> {
  const state = await ctx.state();
  const task = pick(state.tasks, ctx.args[0], "task", "tasks list");
  ctx.say(`Recover stops every agent on "${task.title}" and cancels requests that are waiting for you.`);
  ctx.say("Completed work is kept, and a checkpoint is saved so the task can be continued.");
  if (!(await confirm(ctx, "Recover this task?"))) {
    ctx.result({ recovered: false }, () => ctx.io.out("Nothing was changed."));
    return;
  }
  const recovered = await ctx.client.post<Task>(`/api/tasks/${task.id}/recover`);
  const after = await ctx.state();
  ctx.result({ recovered: true, task: recovered }, () => {
    ctx.io.out(`Recovered. Status: ${friendlyStatus(recovered.status)}`);
    for (const line of nextActionLines(after, recovered)) ctx.io.out(line);
  });
}

export async function taskArchive(ctx: Context): Promise<void> {
  const state = await ctx.state();
  const task = pick(state.tasks, ctx.args[0], "task", "tasks list");
  ctx.say(`This moves "${task.title}" out of the task list. It can be restored from Settings in the app.`);
  if (!(await confirm(ctx, "Archive this task?"))) {
    ctx.result({ archived: false }, () => ctx.io.out("Nothing was changed."));
    return;
  }
  const archived = await ctx.client.post<Task>(`/api/tasks/${task.id}/archive`);
  ctx.result({ archived: true, task: archived }, () => ctx.io.out(`Archived "${archived.title}".`));
}

export function approvalHeadline(approval: ApprovalRequest, state: AppState): string {
  const task = state.tasks.find((candidate) => candidate.id === approval.taskId);
  return `${approvalTitle(approval)}${task ? `, for "${task.title}"` : ""}`;
}

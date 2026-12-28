import type { AppState, Task } from "@acs/shared";
import { sleep, type Context } from "./context.js";
import { agentName, approvalConsequence, approvalTitle, friendlyMessage, handoverOpening, oneLine } from "./words.js";

const FINISHED = ["completed", "failed", "interrupted", "cancelled"];

/**
 * Prints what the agents report on a task until the task needs the person or
 * has finished, and returns the state at that moment. Ctrl+C stops the wait.
 */
export async function followTask(ctx: Context, taskId: string, since: string): Promise<AppState> {
  const seen = new Set<string>();
  let lastChange = Date.now();
  let quietPolls = 0;
  let state = await ctx.state();

  for (;;) {
    const task = state.tasks.find((candidate) => candidate.id === taskId);
    if (!task) return state;
    const sessions = state.sessions.filter((session) => session.taskId === taskId);
    const events = sessions
      .flatMap((session) => session.transcript)
      .filter((event) => event.createdAt >= since && !seen.has(event.id))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    for (const event of events) {
      seen.add(event.id);
      lastChange = Date.now();
      const mark = event.level === "error" ? "error: " : event.level === "warning" ? "note: " : "";
      ctx.say(`  [${agentName(event.adapterId)}] ${mark}${oneLine(friendlyMessage(event.message))}`);
    }

    const approvals = state.approvals.filter((approval) => approval.taskId === taskId);
    const working =
      sessions.some((session) => session.status === "running" || session.status === "planning") ||
      approvals.some((approval) => approval.status === "executing");
    const waitsForPerson =
      approvals.some((approval) => approval.status === "pending") ||
      state.handoverRecords.some((handover) => handover.taskId === taskId && handover.status === "pending");
    const idleFor = Date.now() - lastChange;
    const settled =
      !working && ((!hasRunnableStep(task) && (waitsForPerson || FINISHED.includes(task.status))) || idleFor > 5000);
    quietPolls = settled ? quietPolls + 1 : 0;
    if (quietPolls >= 2 || ctx.io.signal?.aborted) return state;

    await sleep(400, ctx.io.signal);
    if (ctx.io.signal?.aborted) return state;
    state = await ctx.state();
  }
}

/** A queued step whose earlier stages are done is about to start, so the task has not settled yet. */
function hasRunnableStep(task: Task): boolean {
  return task.steps
    .filter((step) => step.status === "queued")
    .some((step) =>
      task.steps
        .filter((candidate) => (candidate.stage ?? 0) < (step.stage ?? 0))
        .every((candidate) => candidate.status === "completed" || candidate.status === "cancelled"),
    );
}

/** What the person can do next on a task, with the command for it. One next action per task. */
export function nextActionLines(state: AppState, task: Task): string[] {
  const approval = state.approvals.find((candidate) => candidate.status === "pending" && candidate.taskId === task.id);
  if (approval) {
    return [
      "Waiting for you:",
      `  ${approvalTitle(approval)} (${approval.id})`,
      `  ${oneLine(approvalConsequence(approval))}`,
      `  Allow once:   agent-ctrl approval allow ${approval.id}`,
      `  Don't allow:  agent-ctrl approval deny ${approval.id}`,
    ];
  }
  const handover = state.handoverRecords.find((candidate) => candidate.status === "pending" && candidate.taskId === task.id);
  if (handover) {
    return [
      "Your choice:",
      `  ${handoverOpening(handover)} (${handover.id})`,
      `  Continue with ${agentName(handover.suggestedAdapterId ?? "agent")}:  agent-ctrl handover continue ${handover.id}`,
      `  Not now:  agent-ctrl handover dismiss ${handover.id}`,
    ];
  }
  if (state.approvals.some((candidate) => candidate.taskId === task.id && candidate.status === "approved")) {
    return ["Allowed. It starts when the step before it, or another change in this folder, has finished."];
  }
  if (task.status === "completed") {
    const verdict = task.leadVerdicts?.at(-1)?.verdict;
    if (verdict === "request_worker_pass") {
      return [`The Lead asked for another pass. Read its note, then reply: agent-ctrl task follow ${task.id} "<message>"`];
    }
    if (verdict === "ask_human" || verdict === "escalate") {
      return [`The Lead needs your input. Read its note, then reply: agent-ctrl task follow ${task.id} "<message>"`];
    }
    return ["Task complete. Nothing is waiting for you."];
  }
  if (task.status === "failed" || task.status === "interrupted") {
    return [
      "This task stopped. Completed work is saved.",
      `  Stop stale work and prepare a safe continuation:  agent-ctrl task recover ${task.id}`,
    ];
  }
  if (task.status === "cancelled") return ["This task was cancelled."];
  return ["The agents are working. Nothing is waiting for you."];
}

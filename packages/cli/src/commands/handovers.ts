import type { AppState, HandoverRecord } from "@acs/shared";
import { confirm, pick, refuseInDemo, type Context } from "../context.js";
import { CliError } from "../errors.js";
import { agentName, handoverOpening, indent } from "../words.js";

function pendingHandover(ctx: Context, state: AppState): HandoverRecord {
  const handover = pick(state.handoverRecords, ctx.args[0], "handover", "tasks list");
  if (handover.status !== "pending") {
    throw new CliError(
      `This handover is already ${handover.status}.`,
      "To see the tasks that are paused, run: agent-ctrl tasks list",
      "HANDOVER_NOT_PENDING",
    );
  }
  return handover;
}

function describe(ctx: Context, handover: HandoverRecord, state: AppState): void {
  const task = state.tasks.find((candidate) => candidate.id === handover.taskId);
  ctx.say(`Task: ${task?.title ?? handover.taskId}`);
  ctx.say(handoverOpening(handover));
  if (handover.blockers.length) {
    ctx.say("Open points:");
    for (const blocker of handover.blockers.slice(0, 5)) ctx.say(`  - ${blocker}`);
  }
}

export async function handoverContinue(ctx: Context): Promise<void> {
  const state = await ctx.state();
  refuseInDemo(state, "continuing a task");
  const handover = pendingHandover(ctx, state);
  const agent = handover.routeDecision?.selectedLabel ?? agentName(handover.suggestedAdapterId ?? "agent");
  describe(ctx, handover, state);
  ctx.say(`Continuing prepares the next step for ${agent}${handover.mutating ? ", which can edit files" : ""}.`);
  ctx.say("No agent runs yet: the step waits for your approval.");
  const text = handover.nextPrompt.trim();
  ctx.say("Request it will carry:");
  ctx.say(indent(text.length > 600 ? `${text.slice(0, 597).trim()}...` : text));
  if (!(await confirm(ctx, `Prepare the next step for ${agent}?`))) {
    ctx.result({ continued: false, handover }, () => ctx.io.out("Nothing was changed. The task is still paused."));
    return;
  }
  const continued = await ctx.client.post<HandoverRecord>(`/api/handovers/${handover.id}/continue`, {});
  ctx.result({ continued: true, handover: continued, approvalId: continued.continuationApprovalId }, () => {
    ctx.io.out(`The next step is ready and waits for your approval (${continued.continuationApprovalId}).`);
    ctx.io.out(`  Allow once:   agent-ctrl approval allow ${continued.continuationApprovalId}`);
    ctx.io.out(`  Don't allow:  agent-ctrl approval deny ${continued.continuationApprovalId}`);
  });
}

export async function handoverDismiss(ctx: Context): Promise<void> {
  const state = await ctx.state();
  const handover = pendingHandover(ctx, state);
  describe(ctx, handover, state);
  ctx.say("Dismissing leaves the task as it is. Its record and completed work are kept.");
  if (!(await confirm(ctx, "Dismiss this continuation?"))) {
    ctx.result({ dismissed: false, handover }, () => ctx.io.out("Nothing was changed. The task is still paused."));
    return;
  }
  const dismissed = await ctx.client.post<HandoverRecord>(`/api/handovers/${handover.id}/dismiss`);
  ctx.result({ dismissed: true, handover: dismissed }, () => ctx.io.out("Dismissed. The task was not continued."));
}

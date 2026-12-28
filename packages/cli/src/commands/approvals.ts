import type { AppState, ApprovalRequest } from "@acs/shared";
import { askPerson, confirm, pick, saidYes, type Context } from "../context.js";
import { CliError } from "../errors.js";
import { nextActionLines } from "../follow.js";
import { agentName, approvalConsequence, approvalTitle, formatTime, friendlyStatus, indent, oneLine, riskLabel, table } from "../words.js";
import { approvalHeadline, settle } from "./tasks.js";

/** Everything a person needs to see before answering a request: who asks, what will happen, where, and what it can touch. */
export function approvalLines(approval: ApprovalRequest, state: AppState): string[] {
  const project = state.projects.find((candidate) => candidate.id === approval.projectId);
  const action = approval.action;
  const lines = [
    approvalHeadline(approval, state),
    `Request:  ${approval.id}`,
    `Project:  ${project ? `${project.name} (${project.rootPath})` : "unknown"}`,
    "What will happen:",
    `  ${approvalConsequence(approval)}`,
  ];
  if (action.kind === "agent_turn") {
    lines.push(`  ${agentName(action.adapterId)} works in ${action.cwd}.`);
    lines.push(action.mutating ? "  It can edit files and run commands there." : "  It can read files there and cannot change them.");
  } else if (action.kind === "command") {
    lines.push(`  The command runs in ${action.cwd}.`);
  }
  lines.push(`Can:      ${approval.risks.length ? approval.risks.map(riskLabel).join(", ") : "Read only"}`);
  if (state.globalSettings.appMode === "demo") {
    lines.push("Mode:     Demo. Nothing reaches an agent and no file is changed.");
  } else if (!state.liveAgentsEnabled) {
    lines.push("Mode:     Safe mode. This will be simulated and nothing is sent to an agent.");
  } else {
    lines.push(`Mode:     Live. ${agentName(approval.adapterId)} will do this for real.`);
  }
  if (action.kind === "agent_turn") {
    const text = action.prompt.trim();
    lines.push("Request sent to the agent:");
    lines.push(indent(text.length > 900 ? `${text.slice(0, 897).trim()}...` : text));
  }
  return lines;
}

export async function approvalsList(ctx: Context): Promise<void> {
  const state = await ctx.state();
  const projectId = ctx.flags.project
    ? pick(state.projects, ctx.flags.project, "project", "projects list").id
    : undefined;
  const approvals = state.approvals
    .filter((approval) => ctx.flags.all || approval.status === "pending")
    .filter((approval) => !projectId || approval.projectId === projectId);
  ctx.result(
    approvals.map((approval) => ({
      ...approval,
      headline: approvalTitle(approval),
      consequence: approvalConsequence(approval),
      can: approval.risks.map(riskLabel),
      taskTitle: state.tasks.find((task) => task.id === approval.taskId)?.title,
    })),
    () => {
      if (!approvals.length) {
        ctx.io.out(ctx.flags.all ? "No requests have been made." : "Nothing is waiting for your approval.");
        return;
      }
      for (const line of table(
        ["ID", "STATE", "ASKED", "REQUEST", "CAN", "TASK"],
        approvals.map((approval) => [
          approval.id,
          approval.status === "pending" ? "Waiting for you" : friendlyStatus(approval.status),
          formatTime(approval.createdAt),
          approvalTitle(approval),
          approval.risks.map(riskLabel).join(", ") || "Read only",
          oneLine(state.tasks.find((task) => task.id === approval.taskId)?.title ?? "", 60),
        ]),
      )) {
        ctx.io.out(line);
      }
      ctx.io.out("");
      ctx.io.out("Allow once:   agent-ctrl approval allow <id>");
      ctx.io.out("Don't allow:  agent-ctrl approval deny <id>");
    },
  );
}

function pendingApproval(ctx: Context, state: AppState): ApprovalRequest {
  const approval = pick(state.approvals, ctx.args[0], "request", "approvals list");
  if (approval.status !== "pending") {
    throw new CliError(
      `This request is already ${friendlyStatus(approval.status).toLowerCase()}.`,
      "To see the requests that are waiting, run: agent-ctrl approvals list",
      "APPROVAL_NOT_PENDING",
    );
  }
  return approval;
}

export async function approvalAllow(ctx: Context): Promise<void> {
  const state = await ctx.state();
  const approval = pendingApproval(ctx, state);
  for (const line of approvalLines(approval, state)) ctx.say(line);
  ctx.say();
  if (!saidYes(await askPerson(ctx, "Allow once? [y/N] "))) {
    ctx.result({ allowed: false, approval }, () => {
      ctx.io.out("Not allowed. The request is still waiting.");
      ctx.io.out(`To refuse it: agent-ctrl approval deny ${approval.id}`);
    });
    return;
  }

  const since = new Date().toISOString();
  let updated = await ctx.client.post<ApprovalRequest>(`/api/approvals/${approval.id}/approve`);
  ctx.say("Allowed once.");
  const after = approval.taskId ? await settle(ctx, approval.taskId, since) : await ctx.state();
  updated = after.approvals.find((candidate) => candidate.id === approval.id) ?? updated;
  const task = after.tasks.find((candidate) => candidate.id === approval.taskId);
  ctx.result({ allowed: true, approval: updated, task }, () => {
    ctx.io.out(`Request: ${friendlyStatus(updated.status)}`);
    if (updated.error) ctx.io.out(`  ${updated.error}`);
    if (task) {
      ctx.io.out(`Task: ${friendlyStatus(task.status)}`);
      for (const line of nextActionLines(after, task)) ctx.io.out(line);
    }
  });
}

export async function approvalDeny(ctx: Context): Promise<void> {
  const state = await ctx.state();
  const approval = pendingApproval(ctx, state);
  const reason = ctx.flags.reason?.trim() || "Not allowed by the user.";
  for (const line of approvalLines(approval, state)) ctx.say(line);
  ctx.say();
  ctx.say("Refusing stops this step. Nothing in the project changes, and the task pauses so you can continue it another way.");
  ctx.say(`Reason recorded: ${reason}`);
  if (!(await confirm(ctx, "Don't allow this request?"))) {
    ctx.result({ denied: false, approval }, () => ctx.io.out("Nothing was changed. The request is still waiting."));
    return;
  }
  const denied = await ctx.client.post<ApprovalRequest>(`/api/approvals/${approval.id}/deny`, { reason });
  const after = await ctx.state();
  const task = after.tasks.find((candidate) => candidate.id === approval.taskId);
  ctx.result({ denied: true, approval: denied, task }, () => {
    ctx.io.out("Not allowed. The step did not run.");
    if (task) for (const line of nextActionLines(after, task)) ctx.io.out(line);
  });
}

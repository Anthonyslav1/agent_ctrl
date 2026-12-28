import type { AgentProfile, AppState, TaskPreview } from "@acs/shared";
import { agentName, friendlyStepTitle, plainReason, usageView } from "./words.js";

export interface PlanView {
  lead: string;
  helpers: Array<{ slot: number; title: string; agent: string; canEdit: boolean; expectedOutput?: string; why?: string }>;
  notUsed: string[];
  editsFiles: boolean;
  warnings: string[];
}

/** What a plan preview says before anything starts: who leads, who helps, whether files can change, and what to watch for. */
export function planView(preview: TaskPreview, state: AppState): PlanView {
  const plan = preview.delegationPlan;
  const profiles = state.agentProfiles;
  const inDemo = state.globalSettings.appMode === "demo";
  const label = (profileId: string | undefined, adapterId: string) =>
    profiles.find((profile) => profile.id === profileId)?.label ?? agentName(adapterId);

  const helpers: PlanView["helpers"] = plan
    ? plan.workers.map((worker) => ({
        slot: worker.slot,
        title: friendlyStepTitle(worker.title),
        agent: worker.routeDecision.selectedLabel ?? label(worker.profileId, worker.adapterId),
        canEdit: worker.mutating,
        expectedOutput: worker.expectedOutput,
        why: worker.routeDecision.fallback
          ? `Fallback: no better agent was available for this step, so ${worker.routeDecision.selectedLabel ?? agentName(worker.adapterId)} was chosen anyway.`
          : plainReason(worker.quotaRationale),
      }))
    : preview.steps
        .filter((step) => step.orchestrationRole !== "lead" && step.orchestrationRole !== "judge")
        .map((step, index) => ({
          slot: index + 1,
          title: friendlyStepTitle(step.title),
          agent: step.routeDecision?.selectedLabel ?? label(step.profileId, step.adapterId),
          canEdit: step.mutating,
        }));

  const leadStep = preview.steps.find((step) => step.orchestrationRole === "lead") ?? preview.steps[0];
  const lead = plan?.leadLabel ?? (leadStep ? label(leadStep.profileId, leadStep.adapterId) : "Automatic lead");
  // Only helper steps can edit. The Lead's own planning and review steps never do.
  const editsFiles = plan ? plan.workers.some((worker) => worker.mutating) : preview.steps.some((step) => step.mutating);

  const warnings: string[] = [];
  const chosen = plan
    ? [
        { profileId: plan.leadProfileId, mutating: false },
        ...plan.workers.map((worker) => ({ profileId: worker.profileId, mutating: worker.mutating })),
      ]
    : preview.steps.map((step) => ({ profileId: step.profileId, mutating: step.mutating }));
  for (const { profileId, mutating } of chosen) {
    const profile = profiles.find((candidate) => candidate.id === profileId);
    const note = profile ? unfitNote(profile, mutating, inDemo) : undefined;
    if (note && !warnings.includes(note)) warnings.push(note);
  }
  if (inDemo) {
    warnings.push("The app is showing the Demo. Nothing reaches an agent.");
  } else if (!state.liveAgentsEnabled) {
    warnings.push(
      "Safe mode is on, so this run is a simulation and nothing is sent to an agent. To run real agents: agent-ctrl settings live on",
    );
  } else {
    warnings.push("Live: starting this plan sends work to the agents above and uses their provider usage.");
  }

  return {
    lead,
    helpers,
    notUsed: (plan?.deferred ?? []).slice(0, 5).map((item) => plainReason(item.reason, item.label)),
    editsFiles,
    warnings,
  };
}

export function planLines(preview: TaskPreview, state: AppState, view: PlanView): string[] {
  const project = state.projects.find((candidate) => candidate.id === preview.projectId);
  const lines = [
    `Plan for: ${preview.title}`,
    `Project:  ${project ? `${project.name} (${project.rootPath})` : preview.projectId}`,
    `Lead:     ${view.lead} leads and checks the result.`,
  ];
  if (!view.helpers.length) {
    lines.push("Helpers:  none. The Lead does every step itself.");
  } else {
    lines.push("Helpers:");
    for (const helper of view.helpers) {
      lines.push(`  ${helper.slot}. ${helper.title}`);
      lines.push(`     Agent: ${helper.agent} (${helper.canEdit ? "can edit files, after your approval" : "reads only"})`);
      if (helper.expectedOutput) lines.push(`     Returns: ${helper.expectedOutput}`);
      if (helper.why) lines.push(`     Why: ${helper.why}`);
    }
  }
  for (const item of view.notUsed) lines.push(`Not used: ${item}`);
  lines.push("");
  lines.push(
    view.editsFiles
      ? "Files:    This plan includes a step that can edit files. You are asked once, before that step starts. If you allow it, the agent can edit files and run commands in this folder until the step ends."
      : "Files:    This plan does not edit files. Agents will inspect and explain.",
  );
  if (view.warnings.length) {
    lines.push("Warnings:");
    for (const warning of view.warnings) lines.push(`  - ${warning}`);
  }
  lines.push("Nothing has started yet.");
  return lines;
}

function unfitNote(profile: AgentProfile, mutating: boolean, inDemo: boolean): string | undefined {
  if (profile.health === "missing") return `${profile.label} is not installed, so its step cannot run.`;
  if (profile.authStatus === "unauthenticated") return `${profile.label} needs you to sign in before its step can run.`;
  if (
    mutating &&
    (profile.executionMode === "managed_read_only" ||
      profile.executionMode === "interactive_handoff" ||
      !profile.capabilities.approvalGatedMutation)
  ) {
    return `${profile.label} can review but cannot edit files here. Its editing step will stop when it starts.`;
  }
  if (usageView(profile.limits, inDemo).exhausted) {
    return `${profile.label} has no usage left. If you start this plan it will still be used and may stop early.`;
  }
  return undefined;
}

import type { AppState, ProviderDiagnostic } from "@acs/shared";
import type { Context } from "../context.js";
import { diagnosticLabel, executionModeLabel, formatTime, policyLines, signInLabel, table, usageView } from "../words.js";

export function modeOf(state: AppState): "demo" | "live" | "safe" {
  if (state.globalSettings.appMode === "demo") return "demo";
  return state.liveAgentsEnabled ? "live" : "safe";
}

export function modeLine(state: AppState): string {
  const mode = modeOf(state);
  if (mode === "demo") return "Demo mode. The app is showing practice data and nothing reaches an agent.";
  if (mode === "live") return "Live. Approved work is sent to the connected agents.";
  return "Safe mode. Agents are switched off and tasks run as simulations.";
}

export async function status(ctx: Context): Promise<void> {
  const state = await ctx.state();
  const project = state.projects.find((candidate) => candidate.id === state.activeProjectId);
  const waiting = {
    approvals: state.approvals.filter((approval) => approval.status === "pending").length,
    handovers: state.handoverRecords.filter((handover) => handover.status === "pending").length,
    plans: state.taskPreviews.filter((preview) => preview.status === "pending").length,
  };
  ctx.result(
    {
      service: {
        url: ctx.client.baseUrl,
        version: state.appVersion,
        startedAt: state.server.startedAt,
        inProcess: ctx.served,
        sessionSecret: ctx.client.sendsToken ? "sent" : "not sent",
      },
      mode: modeOf(state),
      liveAgentsEnabled: state.liveAgentsEnabled,
      policy: state.policy ?? { managed: false, liveExecutionBlocked: false, exportsBlocked: false, updateCheckBlocked: false, scriptedPlanStartBlocked: false },
      activeProject: project ? { id: project.id, name: project.name, rootPath: project.rootPath, status: project.status } : null,
      waitingForYou: waiting,
    },
    () => {
      ctx.io.out(`Service:  ${ctx.client.baseUrl}${ctx.served ? " (running inside this command)" : ""}`);
      ctx.io.out(`Version:  ${state.appVersion}, started ${formatTime(state.server.startedAt)}`);
      ctx.io.out(`Secret:   ${ctx.client.sendsToken ? "a session secret is sent with each request" : "no session secret is sent"}`);
      ctx.io.out(`Mode:     ${modeLine(state)}`);
      ctx.io.out(`Project:  ${project ? `${project.name} (${project.rootPath})` : "no folder is open"}`);
      const parts = [
        `${waiting.approvals} ${waiting.approvals === 1 ? "request" : "requests"} to allow`,
        `${waiting.handovers} paused ${waiting.handovers === 1 ? "task" : "tasks"} to continue`,
        `${waiting.plans} ${waiting.plans === 1 ? "plan" : "plans"} to start`,
      ];
      ctx.io.out(`Waiting:  ${parts.join(", ")}`);
      const [first, ...rest] = policyLines(state.policy);
      ctx.io.out(`Policy:   ${first}`);
      for (const line of rest) ctx.io.out(`          ${line}`);
    },
  );
}

export async function agents(ctx: Context): Promise<void> {
  let diagnostics: ProviderDiagnostic[] | undefined;
  if (ctx.flags.refresh) {
    diagnostics = await ctx.client.post<ProviderDiagnostic[]>("/api/providers/check-all");
  }
  const state = await ctx.state();
  diagnostics ??= state.providerDiagnostics;
  const inDemo = state.globalSettings.appMode === "demo";
  const rows = state.agentProfiles.map((profile) => {
    const diagnostic = diagnostics?.find((candidate) => candidate.adapterId === profile.adapterId);
    return {
      profile,
      diagnostic,
      usage: usageView(profile.limits, inDemo),
    };
  });

  ctx.result(
    rows.map(({ profile, diagnostic, usage }) => ({
      id: profile.id,
      adapterId: profile.adapterId,
      label: profile.label,
      enabled: profile.enabled,
      readiness: diagnostic?.status ?? "unavailable",
      summary: diagnostic?.summary,
      signIn: profile.authStatus ?? "unknown",
      executionMode: profile.executionMode ?? "managed",
      checkedAt: diagnostic?.checkedAt,
      usage: {
        source: profile.limits.source,
        tag: usage.tag,
        meaning: usage.meaning,
        remainingPercent: profile.limits.remainingPercent,
        window: profile.limits.window,
        resetAt: profile.limits.resetAt,
        groups: profile.limits.provider?.groups,
        exhausted: usage.exhausted,
        configIssue: usage.configIssue,
        checkedAt: profile.limits.lastCheckedAt,
        figureReadAt: profile.limits.figureReadAt,
        latestReadUnanswered: profile.limits.latestReadUnanswered ?? false,
        configuredIgnored: profile.limits.configuredIgnored ?? false,
      },
    })),
    () => {
      if (!rows.length) {
        ctx.io.out("No agents are known yet. Run: agent-ctrl agents --refresh");
        return;
      }
      for (const line of table(
        ["AGENT", "READY", "SIGN-IN", "WORK", "USAGE"],
        rows.map(({ profile, diagnostic, usage }) => [
          `${profile.label}${profile.enabled ? "" : " (off)"}`,
          diagnosticLabel(diagnostic?.status),
          signInLabel(profile.authStatus),
          executionModeLabel(profile.executionMode),
          `${usage.tag}${usage.figures.length === 1 ? `  ${usage.figures[0]}` : usage.figures.length ? "  by model family, see below" : "  no figure"}`,
        ]),
      )) {
        ctx.io.out(line);
      }
      for (const { profile, usage } of rows) {
        const details = [
          ...(usage.figures.length > 1 ? usage.figures : []),
          ...(usage.exhausted ? ["No usage left."] : []),
          ...usage.notes,
          ...(usage.configIssue ? [usage.configIssue] : []),
        ];
        if (!details.length) continue;
        ctx.io.out("");
        ctx.io.out(`${profile.label}:`);
        for (const detail of details) ctx.io.out(`  ${detail}`);
      }
      ctx.io.out("");
      const meanings = new Map(rows.map(({ usage }) => [usage.tag, usage.meaning]));
      for (const [tag, meaning] of meanings) ctx.io.out(`${tag}: ${meaning}.`);
    },
  );
}

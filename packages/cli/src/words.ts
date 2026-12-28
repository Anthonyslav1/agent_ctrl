import type {
  AgentExecutionMode,
  AgentLimitStatus,
  AgentProfile,
  ApprovalRequest,
  HandoverRecord,
  PolicySummary,
  ProviderDiagnosticStatus,
} from "@acs/shared";

/**
 * The words the cockpit uses for agents, states and requests, so a task reads
 * the same in a terminal as it does in the app window.
 */

export function agentName(value: string): string {
  const normalized = value.toLowerCase();
  if (normalized.includes("claude")) return "Claude Code";
  if (normalized.includes("antigravity")) return "Antigravity";
  if (normalized.includes("ollama")) return "Ollama";
  if (normalized.includes("codex")) return "Codex";
  return value === "agent" ? "another agent" : value;
}

export function friendlyStatus(status: string): string {
  const labels: Record<string, string> = {
    awaiting_approval: "Waiting for you",
    planned: "Not started",
    planning: "Planning",
    idle: "Idle",
    queued: "Waiting",
    running: "Working",
    completed: "Done",
    failed: "Needs attention",
    blocked: "Blocked",
    skipped: "Skipped",
    interrupted: "Stopped",
    cancelled: "Cancelled",
    degraded: "Limited",
    disabled: "Unavailable",
    missing: "Not installed",
    ready: "Ready",
  };
  return labels[status] ?? status.replaceAll("_", " ");
}

export function friendlyStepTitle(title: string): string {
  return title
    .replace(/^Worker\s+/i, "")
    .replace(/implementation pass/i, "Build the change")
    .replace(/analysis pass/i, "Review the task")
    .replace(/visual verification/i, "Check the interface")
    .replace(/independent verification/i, "Double-check the result");
}

export function diagnosticLabel(status: ProviderDiagnosticStatus | undefined): string {
  if (status === "ready") return "Ready";
  if (status === "sign_in_required") return "Sign in required";
  if (status === "not_installed") return "Not installed";
  if (status === "app_closed") return "App is closed";
  return "Unavailable";
}

export function signInLabel(authStatus: AgentProfile["authStatus"]): string {
  if (authStatus === "authenticated") return "Signed in";
  if (authStatus === "unauthenticated") return "Sign in required";
  return "Not checked";
}

export function executionModeLabel(mode: AgentExecutionMode | undefined): string {
  if (mode === "managed_read_only") return "Can review only";
  if (mode === "interactive_handoff") return "Opens in its own app";
  if (mode === "disabled") return "Unavailable";
  return "Can review and edit";
}

export function riskLabel(risk: string): string {
  const labels: Record<string, string> = {
    "workspace-write": "Edits files",
    "shell-command": "Runs commands",
    network: "Uses the internet",
    destructive: "May delete or overwrite",
    "external-write": "Changes something outside this folder",
  };
  return labels[risk] ?? risk;
}

export function approvalTitle(approval: ApprovalRequest): string {
  const agent = agentName(approval.adapterId);
  if (approval.action.kind === "agent_turn") {
    return approval.action.mutating ? `${agent} wants to work on your files` : `${agent} wants to continue this task`;
  }
  if (approval.action.kind === "command") return `${agent} wants to run a command`;
  if (approval.action.kind === "file_write") return `${agent} wants to edit a file`;
  if (approval.action.kind === "network") return `${agent} wants to use the internet`;
  return `${agent} is waiting for your answer`;
}

export function approvalConsequence(approval: ApprovalRequest): string {
  const action = approval.action;
  if (action.kind === "file_write") return `${action.operation === "delete" ? "Delete" : "Change"} ${action.path}`;
  if (action.kind === "command") return `Run: ${action.command}`;
  if (action.kind === "network") return `Connect to ${action.target}`;
  return approval.description;
}

export function handoverOpening(handover: HandoverRecord): string {
  const agent = handover.adapterId ? agentName(handover.adapterId) : "The agent";
  const exhausted = /has 0% remaining/i.test(handover.summary);
  const why =
    handover.trigger === "limit" || exhausted
      ? `${agent} is out of usage for now, so this task is paused.`
      : handover.trigger === "denial"
        ? "You did not allow the request, so that step did nothing and this task is paused."
        : handover.trigger === "failure"
          ? `${agent} could not finish its step, so this task is paused.`
          : handover.trigger === "manual"
            ? "This task was stopped and its progress was saved."
            : handover.trigger === "interruption"
              ? "This task was interrupted and its progress was saved."
              : `${agent} asked for this task to be continued by another agent.`;
  const done = handover.completedWork.length;
  const progress = done ? ` ${done} ${done === 1 ? "step is" : "steps are"} already done.` : "";
  return `${why}${progress} You can continue from where it stopped.`;
}

export function verdictPhrase(verdict: string): string {
  if (verdict === "request_worker_pass") return "Needs another pass";
  if (verdict === "ask_human" || verdict === "escalate") return "Needs your input";
  return "Accepted";
}

export function plainReason(reason: string, label?: string): string {
  const subject = label ?? "This agent";
  if (/lacks write approval capability/i.test(reason)) return `${subject} cannot edit files here.`;
  if (/was explicitly excluded/i.test(reason)) return `${subject} was left out of this step.`;
  if (/is available for this phase/i.test(reason)) {
    return reason.replace(/ is available for this phase\.?/i, " is available for this step.");
  }
  if (/0% remaining|out of usage|exhausted/i.test(reason)) return `${subject} has no usage left.`;
  if (/not installed|missing/i.test(reason)) return `${subject} is not installed.`;
  if (/unauthenticated|sign[- ]?in/i.test(reason)) return `${subject} needs you to sign in.`;
  return label && !reason.startsWith(label) ? `${label}: ${reason}` : reason;
}

export function isInternalAgentPrompt(content: string): boolean {
  return /^(You are (the primary lead agent|worker agent|the primary lead agent judging)|Continue this supervised task from the handover checkpoint)/i.test(
    content.trim(),
  );
}

export function friendlyMessage(message: string): string {
  // The first wording is what earlier versions wrote into saved conversations.
  if (/Antigravity mutation requires an interactive, approval-gated handoff|Antigravity can review this task, but it cannot edit files here/i.test(message)) {
    return "Antigravity can review this task, but it cannot edit files here. Switch to Codex or Claude Code to continue.";
  }
  if (/Dry-run mode is active/i.test(message)) {
    return "Simulated step. Agents are switched off, so nothing was sent to an agent and no file was changed.";
  }
  // In Safe mode an agent's only output is an echo of the request it would have been given.
  if (/^[\w .:-]{1,60} received the (delegated|read-only) turn: /i.test(message.trim())) {
    return "This step was simulated. Nothing was sent to the agent.";
  }
  return message;
}

export interface UsageView {
  /** LIVE, MANUAL, UNKNOWN or DEMO. */
  tag: string;
  /** What the tag says about where the figure came from. */
  meaning: string;
  /** One line per figure. Empty when the agent reports none. */
  figures: string[];
  /** True when every usable window is at zero. */
  exhausted: boolean;
  configIssue?: string;
  /** Lines about the figure itself: when it was read, and whether a configured figure is being left unused. */
  notes: string[];
}

/** Usage is grouped by model family when the agent reports it that way. Groups are never merged into one figure. */
export function usageView(limits: AgentLimitStatus, inDemo: boolean): UsageView {
  const age = inDemo ? undefined : figureAge(limits, Date.now());
  const source = inDemo
    ? { tag: "DEMO", meaning: "Made-up figures for practice" }
    : age?.earlier
      ? { tag: "EARLIER", meaning: "Reported by the agent's own service earlier" }
    : limits.source === "provider"
      ? { tag: "LIVE", meaning: "Reported by the agent's own service" }
      : limits.source === "configured"
        ? { tag: "MANUAL", meaning: "A figure set in agent_ctrl's configuration, not reported by the agent" }
        : { tag: "UNKNOWN", meaning: "This agent does not report how much usage is left" };
  const groups = limits.provider?.groups ?? [];
  const figures: string[] = [];
  let exhausted = false;
  if (groups.length) {
    const buckets = groups.flatMap((group) => group.buckets);
    exhausted =
      buckets.some((bucket) => !bucket.disabled) &&
      !buckets.some((bucket) => !bucket.disabled && bucket.remainingPercent > 0);
    for (const group of groups) {
      for (const bucket of group.buckets) {
        figures.push(
          `${group.label} / ${bucket.label}${bucket.disabled ? " (unavailable)" : ""}: ${percent(bucket.remainingPercent)}% remaining${resetNote(bucket.resetAt)}`,
        );
      }
    }
  } else if ((limits.source === "provider" || limits.source === "configured") && limits.remainingPercent !== undefined) {
    exhausted = limits.remainingPercent <= 0;
    figures.push(`${limits.window ?? "Usage"}: ${percent(limits.remainingPercent)}% remaining${resetNote(limits.resetAt)}`);
  }
  return {
    ...source,
    figures,
    exhausted,
    configIssue: inDemo ? undefined : limits.configIssue,
    notes: inDemo
      ? []
      : [
          ...(age ? [age.words] : []),
          ...(limits.configuredIgnored ? ["A figure is also set in the configuration. It is not used while the agent reports its own."] : []),
        ],
  };
}

/** How long ago a figure was read, in words: "just now", "1 min ago", "12 min ago", "3 h ago". The cockpit uses the same words. */
export function timeAgo(iso: string | undefined, nowMs: number): string {
  const then = iso ? new Date(iso).getTime() : Number.NaN;
  if (Number.isNaN(then)) return "at an unknown time";
  const minutes = Math.floor(Math.max(0, nowMs - then) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}

/** The age of a usage figure, in the wording the cockpit uses: "Read 2 min ago." */
export function figureAge(limits: AgentLimitStatus, nowMs: number): { words: string; earlier: boolean } | undefined {
  if (limits.source !== "provider") return undefined;
  const earlier = limits.latestReadUnanswered === true;
  const read = `Read ${timeAgo(limits.figureReadAt ?? limits.lastCheckedAt, nowMs)}.`;
  return { words: earlier ? `${read} The latest read was not answered.` : read, earlier };
}

export function policyLines(policy: PolicySummary | undefined): string[] {
  if (!policy?.managed) return ["No organization policy is in force."];
  const lines = ["Managed by your organization."];
  if (policy.issue) lines.push(policy.issue);
  if (policy.liveExecutionBlocked) lines.push("Connected agents are switched off by policy. Tasks run as simulations.");
  if (policy.allowedAgents) {
    lines.push(
      policy.allowedAgents.length
        ? `Agents allowed: ${policy.allowedAgents.map(agentName).join(", ")}.`
        : "No agent is allowed.",
    );
  }
  if (policy.allowedProjectRoots) {
    lines.push(`Projects must sit inside: ${policy.allowedProjectRoots.join(", ") || "(no folder is allowed)"}.`);
  }
  if (policy.exportsBlocked) lines.push("Project exports and full backups are blocked.");
  if (policy.updateCheckBlocked) lines.push("The daily check for a new version is switched off.");
  if (policy.scriptedPlanStartBlocked) lines.push("A plan cannot be started without a person reading it.");
  return lines;
}

export function formatTime(iso: string | undefined): string {
  if (!iso) return "";
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())} ${pad(time.getHours())}:${pad(time.getMinutes())}`;
}

export function formatClock(iso: string): string {
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return "--:--:--";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}`;
}

/** One line of text, shortened so a long agent reply does not flood the terminal. */
// Control characters, and the characters that reverse the reading direction of text. An agent writes much of
// what the CLI prints, and with these it could repaint a line the person is about to answer.
const TERMINAL_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Text for a terminal: line breaks and tabs stay, every other control character is dropped. */
export function plainTerminalText(text: string): string {
  return text.replace(TERMINAL_CONTROL, "");
}

/** JSON for a terminal: the same characters are written as escapes, so the data is unchanged for a program that reads it. */
export function jsonForTerminal(json: string): string {
  return json.replace(TERMINAL_CONTROL, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function oneLine(text: string, limit = 240): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 3).trim()}...` : flat;
}

/** Columns padded to the widest cell. The last column is left unpadded. */
export function table(headers: string[], rows: string[][]): string[] {
  const widths = headers.map((header, index) => Math.max(header.length, ...rows.map((row) => (row[index] ?? "").length)));
  const line = (cells: string[]) =>
    cells
      .map((cell, index) => (index === cells.length - 1 ? cell : cell.padEnd(widths[index])))
      .join("  ")
      .trimEnd();
  return [line(headers), ...rows.map(line)];
}

export function indent(text: string, prefix = "  "): string {
  return text
    .split(/\r?\n/)
    .map((line) => (line.length ? `${prefix}${line}` : line))
    .join("\n");
}

function percent(value: number): string {
  return String(Math.round(Math.max(0, Math.min(100, value))));
}

function resetNote(resetAt: string | undefined): string {
  const formatted = formatTime(resetAt);
  return formatted ? `, resets ${formatted}` : "";
}

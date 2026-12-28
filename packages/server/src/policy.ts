import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { AgentKind, PolicySummary } from "@acs/shared";

/**
 * Rules an organization sets for every copy of the app on a machine.
 *
 * The file sits where only an administrator can write: under ProgramData on
 * Windows and under /etc elsewhere. A file that is present and cannot be read,
 * or that holds a setting the app does not understand, is treated as the
 * strictest policy, never as no policy.
 *
 *   {
 *     "liveExecution": "blocked",
 *     "allowedAgents": ["codex", "claude"],
 *     "allowedProjectRoots": ["C:\\work"],
 *     "exports": "blocked",
 *     "updateCheck": "blocked",
 *     "scriptedPlanStart": "blocked"
 *   }
 *
 * `AGENT_CONTROL_POLICY_FILE` names a second file. Its rules are added to the
 * machine-wide file and can only tighten it, so a user cannot set the variable
 * to escape the policy.
 */
export interface OrganizationPolicy {
  summary: PolicySummary;
  allowsAgent(adapterId: AgentKind): boolean;
  allowsFolder(rootPath: string): boolean;
}

const AGENTS: AgentKind[] = ["codex", "claude", "antigravity", "ollama"];
const KNOWN_KEYS = new Set(["liveExecution", "allowedAgents", "allowedProjectRoots", "exports", "updateCheck", "scriptedPlanStart"]);
const UNMANAGED: PolicySummary = { managed: false, liveExecutionBlocked: false, exportsBlocked: false, updateCheckBlocked: false, scriptedPlanStartBlocked: false };

export function defaultPolicyPath(): string {
  return process.platform === "win32"
    ? join(process.env.ProgramData ?? "C:\\ProgramData", "agent_ctrl", "policy.json")
    : "/etc/agent_ctrl/policy.json";
}

/** Every machine-wide location. On Windows the fixed folder is read as well, in case ProgramData was redirected. */
function machinePolicyPaths(): string[] {
  const paths = [defaultPolicyPath()];
  if (process.platform === "win32") paths.push(join("C:\\ProgramData", "agent_ctrl", "policy.json"));
  return paths;
}

/**
 * Reads the policy. A path given by the program that embeds the service is the only file read.
 * Otherwise the machine-wide file applies, together with the file `AGENT_CONTROL_POLICY_FILE` names.
 */
export function loadPolicy(policyPath?: string): OrganizationPolicy {
  const candidates = policyPath
    ? [policyPath]
    : [...machinePolicyPaths(), ...(process.env.AGENT_CONTROL_POLICY_FILE ? [process.env.AGENT_CONTROL_POLICY_FILE] : [])];
  const seen = new Set<string>();
  let summary = UNMANAGED;
  for (const candidate of candidates) {
    const path = comparable(candidate);
    if (seen.has(path)) continue;
    seen.add(path);
    const presence = policyFilePresence(candidate);
    if (presence === "absent") continue;
    summary = combine(summary, presence === "present" ? readPolicyFile(candidate) : UNREADABLE);
  }
  return build(summary);
}

const UNREADABLE: PolicySummary = {
  managed: true,
  liveExecutionBlocked: true,
  exportsBlocked: true,
  updateCheckBlocked: true,
  scriptedPlanStartBlocked: true,
  issue: "The organization policy file could not be read, so the strictest settings apply. Ask your administrator to check it.",
};

/** Whether the file is there. Only "it does not exist" counts as absent: a folder that may not be looked into is not. */
function policyFilePresence(path: string): "present" | "absent" | "unknown" {
  try {
    statSync(path);
    return "present";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unknown";
  }
}

function readPolicyFile(path: string): PolicySummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    parsed = undefined;
  }
  if (!isRecord(parsed)) return UNREADABLE;

  // A setting the app does not understand is a rule the administrator believes is in force.
  // It is never read as "allowed": the strictest reading applies and the problem is named.
  const record: Record<string, unknown> = parsed;
  const problems: string[] = [];
  const unknownKeys = Object.keys(record).filter((key) => !KNOWN_KEYS.has(key));
  if (unknownKeys.length) problems.push(`unknown ${unknownKeys.length === 1 ? "setting" : "settings"} ${unknownKeys.map((key) => `"${key}"`).join(", ")}`);

  const switchSetting = (key: "liveExecution" | "exports" | "updateCheck" | "scriptedPlanStart"): boolean => {
    const value = record[key];
    if (value === undefined || value === "allowed") return false;
    if (value !== "blocked") problems.push(`"${key}" must be "blocked" or "allowed"`);
    return true;
  };
  const liveExecutionBlocked = switchSetting("liveExecution");
  const exportsBlocked = switchSetting("exports");
  const updateCheckBlocked = switchSetting("updateCheck");
  const scriptedPlanStartBlocked = switchSetting("scriptedPlanStart");

  let allowedAgents: AgentKind[] | undefined;
  if (record.allowedAgents !== undefined) {
    const listed = Array.isArray(record.allowedAgents) ? (record.allowedAgents as unknown[]) : undefined;
    if (!listed) problems.push('"allowedAgents" must be a list');
    else if (listed.some((entry) => !AGENTS.includes(entry as AgentKind))) problems.push(`"allowedAgents" may only name ${AGENTS.join(", ")}`);
    allowedAgents = AGENTS.filter((agent) => listed?.includes(agent));
  }

  let allowedProjectRoots: string[] | undefined;
  if (record.allowedProjectRoots !== undefined) {
    const listed = Array.isArray(record.allowedProjectRoots) ? (record.allowedProjectRoots as unknown[]) : undefined;
    const usable = (listed ?? []).filter((root): root is string => typeof root === "string" && isAbsolute(root.trim()));
    if (!listed) problems.push('"allowedProjectRoots" must be a list');
    else if (usable.length !== listed.length) problems.push('"allowedProjectRoots" must hold full folder paths');
    allowedProjectRoots = usable.map((root) => resolve(root.trim()));
  }

  const strictest = unknownKeys.length > 0;
  return {
    managed: true,
    liveExecutionBlocked: liveExecutionBlocked || strictest,
    exportsBlocked: exportsBlocked || strictest,
    updateCheckBlocked: updateCheckBlocked || strictest,
    scriptedPlanStartBlocked: scriptedPlanStartBlocked || strictest,
    allowedAgents,
    allowedProjectRoots,
    issue: problems.length
      ? `The organization policy file has a problem (${problems.join("; ")}), so the stricter reading applies. Ask your administrator to check it.`
      : undefined,
  };
}

/** Both sets of rules at once: something is allowed only when each file allows it. */
function combine(first: PolicySummary, second: PolicySummary): PolicySummary {
  if (!first.managed) return second;
  if (!second.managed) return first;
  const allowedAgents =
    first.allowedAgents && second.allowedAgents
      ? first.allowedAgents.filter((agent) => second.allowedAgents!.includes(agent))
      : first.allowedAgents ?? second.allowedAgents;
  const allowedProjectRoots =
    first.allowedProjectRoots && second.allowedProjectRoots
      ? sharedRoots(first.allowedProjectRoots, second.allowedProjectRoots)
      : first.allowedProjectRoots ?? second.allowedProjectRoots;
  return {
    managed: true,
    liveExecutionBlocked: first.liveExecutionBlocked || second.liveExecutionBlocked,
    exportsBlocked: first.exportsBlocked || second.exportsBlocked,
    updateCheckBlocked: first.updateCheckBlocked || second.updateCheckBlocked,
    scriptedPlanStartBlocked: first.scriptedPlanStartBlocked || second.scriptedPlanStartBlocked,
    allowedAgents,
    allowedProjectRoots,
    issue: [first.issue, second.issue].filter(Boolean).join(" ") || undefined,
  };
}

/** The folders that lie inside a root of both lists. */
function sharedRoots(first: string[], second: string[]): string[] {
  const shared: string[] = [];
  for (const left of first) {
    for (const right of second) {
      const inner = isInside(comparable(left), comparable(right)) ? left : isInside(comparable(right), comparable(left)) ? right : undefined;
      if (inner && !shared.includes(inner)) shared.push(inner);
    }
  }
  return shared;
}

function build(summary: PolicySummary): OrganizationPolicy {
  const roots = summary.allowedProjectRoots?.map(comparable);
  return {
    summary,
    allowsAgent: (adapterId) => !summary.allowedAgents || summary.allowedAgents.includes(adapterId),
    allowsFolder: (rootPath) => {
      if (!roots) return true;
      const candidate = comparable(rootPath);
      return roots.some((root) => isInside(candidate, root));
    },
  };
}

/**
 * The folder a path really leads to, in a form that can be compared. A link or junction placed inside
 * an allowed folder leads somewhere else, and it is that place the rule is applied to.
 */
function comparable(value: string): string {
  const real = realLocation(resolve(value));
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/** Follows links as far as the path exists. A folder that does not exist yet is placed under where its nearest existing parent really is. */
function realLocation(absolute: string): string {
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      return join(realpathSync.native(current), ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(basename(current));
      current = parent;
    }
  }
}

function isInside(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

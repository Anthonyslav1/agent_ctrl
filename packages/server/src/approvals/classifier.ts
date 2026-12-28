import type { ApprovalAction, ApprovalRisk } from "@acs/shared";

const MUTATING_PROMPT_TERMS = [
  "add",
  "alphabetize",
  "append",
  "apply",
  "build",
  "change",
  "clean up",
  "commit",
  "convert",
  "correct",
  "create",
  "delete",
  "edit",
  "fix",
  "implement",
  "improve",
  "insert",
  "install",
  "merge",
  "migrate",
  "modify",
  "move",
  "patch",
  "rearrange",
  "refactor",
  "reformat",
  "remove",
  "rename",
  "reorder",
  "replace",
  "rewrite",
  "run",
  "scaffold",
  "simplify",
  "sort",
  "split",
  "tidy",
  "translate",
  "update",
  "upgrade",
  "write",
];

const MUTATING_COMMAND_PATTERNS = [
  /\brm\b/i,
  /\bdel\b/i,
  /\bremove-item\b/i,
  /\bgit\s+(reset|checkout|clean|commit|merge|rebase|push)\b/i,
  /\bnpm\s+(install|update|audit\s+fix)\b/i,
  /\bpnpm\s+(install|update)\b/i,
  /\byarn\s+(add|install|upgrade)\b/i,
  /\bpip\s+install\b/i,
  /\bchmod\b/i,
  /\bmv\b/i,
  /\bmove-item\b/i,
  /\bcopy-item\b/i,
  />{1,2}/,
];

const NETWORK_PATTERNS = [
  /\bhttps?:\/\//i,
  /\bcurl\b/i,
  /\bwget\b/i,
  /\bnpm\s+(install|update|audit)\b/i,
  /\bpip\s+install\b/i,
  /\bgh\s+/i,
];

const DESTRUCTIVE_PATTERNS = [
  /\brm\s+(-rf|-fr)\b/i,
  /\bremove-item\b.*\b-recurse\b/i,
  /\bgit\s+(reset\s+--hard|clean\s+-fd)\b/i,
  /\bdel\s+\/s\b/i,
  /\bformat\b/i,
];

export function promptLooksMutating(prompt: string): boolean {
  const normalized = prompt.toLowerCase();
  const positiveTerms = MUTATING_PROMPT_TERMS.filter((term) => {
    const termPattern = new RegExp(`\\b${term}\\b`, "i");
    const negatedPattern = new RegExp(
      `\\b(?:do not|don't|without|never)\\b(?:\\s+\\w+){0,6}\\s+${termPattern.source}`,
      "i",
    );
    return termPattern.test(normalized) && !negatedPattern.test(normalized);
  });

  return positiveTerms.length > 0;
}

export function classifyApprovalAction(action: ApprovalAction): ApprovalRisk[] {
  const risks = new Set<ApprovalRisk>();

  if (action.kind === "agent_turn") {
    if (action.mutating) {
      risks.add("workspace-write");
      risks.add("shell-command");
    }
  }

  if (action.kind === "command") {
    risks.add("shell-command");

    if (action.mutating || MUTATING_COMMAND_PATTERNS.some((pattern) => pattern.test(action.command))) {
      risks.add("workspace-write");
    }

    if (NETWORK_PATTERNS.some((pattern) => pattern.test(action.command))) {
      risks.add("network");
    }

    if (DESTRUCTIVE_PATTERNS.some((pattern) => pattern.test(action.command))) {
      risks.add("destructive");
    }
  }

  if (action.kind === "file_write") {
    risks.add(action.operation === "delete" ? "destructive" : "workspace-write");
  }

  if (action.kind === "network") {
    risks.add("network");
  }

  return [...risks];
}

export function requiresWorkspaceLock(risks: ApprovalRisk[]): boolean {
  return risks.some((risk) => risk === "workspace-write" || risk === "destructive" || risk === "external-write");
}

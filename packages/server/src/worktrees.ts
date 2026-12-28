import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { basename, relative, resolve, sep } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import type { AgentProfile, Project, TaskPreview, TaskPreviewStep } from "@acs/shared";
import { id, InputError, isRecord, now } from "./utils.js";
import { atReserve } from "./limits/autoHandover.js";

const run = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  const result = await run("git", ["-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"), ...args],
    { cwd, windowsHide: true, timeout: 60000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return result.stdout.trim();
}

// A worktree can be removed or switched in Git between preview, approval and a follow-up.
export async function verifyCheckout(project: Project, parent: Project) {
  const lane = project.worktree;
  if (!lane || lane.simulated) return;
  try {
    const [checkout, common] = await Promise.all([
      git(project.rootPath, "rev-parse", "--show-toplevel", "--git-common-dir", "--abbrev-ref", "HEAD"),
      git(parent.rootPath, "rev-parse", "--git-common-dir"),
    ]);
    const [root, shared, branch] = checkout.split(/\r?\n/);
    // Git for Windows expands short directory names such as RUNNER~1. Compare
    // the existing directories on disk, while still requiring the assigned ref
    // and the same common Git directory as the active parent repository.
    if (root && shared && common && parent.id === lane.parentId && parent.status === "active" && branch === lane.branch &&
      relative(realpathSync.native(project.rootPath), realpathSync.native(root)) === "" &&
      relative(realpathSync.native(resolve(project.rootPath, shared)), realpathSync.native(resolve(parent.rootPath, common))) === "") return;
  } catch { /* A missing checkout cannot receive a turn. */ }
  throw new Error("The assigned Git worktree or branch changed. Restore " + lane.branch + " before continuing.");
}

export async function head(project: Project) {
  try {
    if (await git(project.rootPath, "rev-parse", "--show-prefix")) throw new Error();
    const base = await git(project.rootPath, "rev-parse", "--verify", "HEAD^{commit}");
    if (/^[0-9a-f]{40,64}$/.test(base)) return base;
  } catch { /* The user can open the repository root or stay in supervised mode. */ }
  throw new InputError("Open the root of a Git repository with a commit to use worktrees.", "GIT_ROOT_REQUIRED");
}

export function checkAssignment(profile: AgentProfile | undefined, mutating: boolean, simulated: boolean): asserts profile is AgentProfile {
  if (!profile?.enabled || (!simulated && (profile.health !== "ready" || profile.authStatus === "unauthenticated" ||
    (profile.codexAccount && profile.codexAccount.state !== "ready") ||
    !profile.capabilities.startSession || profile.executionMode === "disabled" || profile.executionMode === "interactive_handoff" ||
    (mutating && (!profile.capabilities.approvalGatedMutation || profile.executionMode !== "managed")) || atReserve(profile)))) {
    throw new InputError("Choose an available agent with enough usage and permission for its assignment.", "WORKTREE_AGENT_UNAVAILABLE");
  }
}

export function worktreePlan(rows: unknown, project: Project, profiles: AgentProfile[], base: string, simulated: boolean,
  title: string, prompt: string, attachedSkillIds: string[]): TaskPreview {
  if (!Array.isArray(rows) || !rows.length || rows.length > 5) throw new InputError("Choose one to five assignments.");
  const previewId = id("tpv");
  const timestamp = now();
  const steps = rows.map((row): TaskPreviewStep => {
    if (!isRecord(row) || typeof row.instruction !== "string" || !row.instruction.trim() ||
      (row.mode !== "read_only" && row.mode !== "may_modify")) throw new InputError("Give each agent a task and access level.");
    const profile = profiles.find((p) => p.id === row.profileId);
    const mutating = row.mode === "may_modify";
    checkAssignment(profile, mutating, simulated);
    return {
      id: id("pst"), previewId, projectId: project.id, profileId: profile.id, adapterId: profile.adapterId,
      title: row.instruction.trim(), orchestrationRole: "worker", stage: 0,
      prompt: ["Work independently in this Git worktree. Do not merge or switch branches.",
        mutating ? "Report changes and checks performed." : "Inspect only. Do not edit files.",
        "Shared goal: " + prompt, "Your assignment: " + row.instruction.trim()].join("\n"),
      mutating, requiresApproval: mutating, approvalDescription: profile.label + " needs permission to edit its own worktree.",
      risks: mutating ? ["workspace-write", "shell-command"] : [], attachedSkillIds,
    };
  });
  const branches = steps.map((step, i) => "agent-ctrl/" + step.adapterId + "-" + (i + 1) + "-" + previewId.slice(-8));
  return { id: previewId, projectId: project.id, status: "pending", supervisorId: "parallel-worktrees", title, prompt,
    attachedSkillIds, createdAt: timestamp, updatedAt: timestamp, steps, worktrees: { base, simulated, branches } };
}

export async function prepareWorktrees(project: Project, preview: TaskPreview, allowsFolder: (path: string) => boolean,
  root = resolve(homedir(), ".codex", "worktrees")): Promise<Project[]> {
  const { base, branches, simulated } = preview.worktrees!;
  if (project.status !== "active" || !allowsFolder(project.rootPath) || branches.length !== preview.steps.length ||
    !branches.length || branches.length > 5 || new Set(branches).size !== branches.length ||
    branches.some((b) => !/^agent-ctrl\/[a-z]+-[1-5]-[0-9a-f]{8}$/.test(b))) throw new InputError("Make a new worktree plan.");
  if (!simulated && await head(project) !== base) throw new InputError("HEAD changed. Review a new plan before branching.");
  const stamp = now();
  const projects = branches.map((branch, index): Project => {
    const folder = resolve(root, branch.replace("/", "-"), basename(project.rootPath));
    if (!simulated && (!allowsFolder(folder) || folder.startsWith(resolve(project.rootPath) + sep) || existsSync(folder))) {
      throw new InputError("This worktree destination is already in use or outside the permitted folders.", "WORKTREE_PATH_BLOCKED");
    }
    return { ...project, id: id("proj"), rootPath: folder, name: project.name + " · " + branch.split("/")[1],
      primaryAgentProfileId: preview.steps[index].profileId!, pinned: false,
      worktree: { parentId: project.id, branch, base, simulated }, createdAt: stamp, updatedAt: stamp, lastOpenedAt: stamp };
  });
  if (simulated) return projects;
  // Prepare every checkout before a single agent can start. Never discard a branch on a partial failure.
  for (const lane of projects) {
    try {
      await git(project.rootPath, "worktree", "add", "-b", lane.worktree!.branch, lane.rootPath, base);
    } catch {
      throw new InputError("Git could not create " + lane.worktree!.branch + ". No agent started. Inspect git worktree list for retained checkouts and make a new plan.", "WORKTREE_ADD_FAILED", 409);
    }
  }
  return projects;
}

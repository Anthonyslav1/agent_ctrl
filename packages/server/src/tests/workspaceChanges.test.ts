import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterStatus, AgentKind, AgentLimitStatus, AppState, Task } from "@acs/shared";
import type { AgentAdapter } from "../adapters/AgentAdapter.js";
import { createControlServer } from "../app.js";
import { observeWorkspaceChanges, snapshotWorkspace } from "../workspaceChanges.js";

// A hosted Windows disk can take several seconds to flush one series of state changes.
vi.setConfig({ testTimeout: process.env.GITHUB_ACTIONS ? 90_000 : 45_000 });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function repository(files: Record<string, string>, commit = true): string {
  const root = mkdtempSync(join(tmpdir(), "acs-changes-"));
  git(root, "init", "--quiet");
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  if (commit) {
    git(root, "add", "-A");
    git(root, "commit", "--quiet", "-m", "start");
  }
  return root;
}

function write(root: string, path: string, content: string | Buffer): void {
  const parts = path.split("/");
  if (parts.length > 1) mkdirSync(join(root, ...parts.slice(0, -1)), { recursive: true });
  writeFileSync(join(root, path), content);
}

async function changesAfter(root: string, edit: () => void, exclude: string[] = []) {
  const before = await snapshotWorkspace(root, { exclude });
  expect(before).toBeDefined();
  edit();
  const observed = await observeWorkspaceChanges(before!);
  expect(observed).toBeDefined();
  return observed!.changes;
}

describe("changes read from the project folder", () => {
  it("finds a changed, a new and a deleted file in a Git project, each with its difference", async () => {
    const root = repository({ "README.md": "# Title\n\nFirst line.\n", "src/old.txt": "going away\n", "keep.txt": "untouched\n" });

    const changes = await changesAfter(root, () => {
      write(root, "README.md", "# Title\n\nFirst line.\nChecked by the orchestration run.\n");
      write(root, "src/new.txt", "brand new\n");
      rmSync(join(root, "src/old.txt"));
    });

    expect(changes.map((change) => `${change.kind} ${change.path}`)).toEqual(["modified README.md", "added src/new.txt", "deleted src/old.txt"]);
    const readme = changes[0]!.diff!;
    expect(readme.startsWith("--- a/README.md\n+++ b/README.md\n@@")).toBe(true);
    expect(readme).toContain("+Checked by the orchestration run.");
    expect(readme).not.toContain(tmpdir());
    expect(changes[1]!.diff).toContain("--- /dev/null\n+++ b/src/new.txt\n");
    expect(changes[1]!.diff).toContain("+brand new");
    expect(changes[2]!.diff).toContain("--- a/src/old.txt\n+++ /dev/null\n");
    expect(changes[2]!.diff).toContain("-going away");
  });

  it("lists only what the step changed when the folder already had uncommitted work", async () => {
    const root = repository({ "a.txt": "one\n", "b.txt": "one\n" });
    // Both files were edited before the step. The step then touches only b.txt.
    write(root, "a.txt", "one\nmine, from before\n");
    write(root, "b.txt", "one\nmine, from before\n");
    write(root, "notes.txt", "an untracked note\n");

    const changes = await changesAfter(root, () => write(root, "b.txt", "one\nmine, from before\nadded by the step\n"));

    expect(changes.map((change) => `${change.kind} ${change.path}`)).toEqual(["modified b.txt"]);
    // The difference is against the file as the step found it, not against the last commit.
    expect(changes[0]!.diff).toContain("+added by the step");
    expect(changes[0]!.diff).not.toContain("+mine, from before");
  });

  it("works in a repository that has no commit yet", async () => {
    // The folder the live runs used: `git init` and one file that was never committed.
    const root = repository({ "README.md": "# Live orchestration smoke fixture\n" }, false);

    const changes = await changesAfter(root, () => write(root, "README.md", "# Live orchestration smoke fixture\nChecked by the orchestration run.\n"));

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ path: "README.md", kind: "modified" });
    expect(changes[0]!.diff).toContain("+Checked by the orchestration run.");
  });

  it("finds a file the step committed", async () => {
    const root = repository({ "a.txt": "one\n" });

    const changes = await changesAfter(root, () => {
      write(root, "a.txt", "one\ntwo\n");
      git(root, "commit", "--quiet", "-am", "by the step");
    });

    expect(changes.map((change) => `${change.kind} ${change.path}`)).toEqual(["modified a.txt"]);
    expect(changes[0]!.diff).toContain("+two");
  });

  it("reports nothing when nothing changed, and leaves the repository as it was", async () => {
    const root = repository({ "a.txt": "one\n" });
    write(root, "a.txt", "one\nuncommitted\n");
    const objectsBefore = countFiles(join(root, ".git", "objects"));
    const statusBefore = git(root, "status", "--porcelain");

    const changes = await changesAfter(root, () => undefined);

    expect(changes).toEqual([]);
    expect(countFiles(join(root, ".git", "objects"))).toBe(objectsBefore);
    expect(git(root, "status", "--porcelain")).toBe(statusBefore);
  });

  it("leaves out ignored files, the app's own data folder and anything outside the project folder", async () => {
    const top = repository({ ".gitignore": "build/\n", "app/main.txt": "one\n", "other/side.txt": "one\n" });
    const project = join(top, "app");

    const changes = await changesAfter(
      project,
      () => {
        write(project, "main.txt", "one\ntwo\n");
        write(project, "build/out.txt", "generated\n");
        write(project, "data/control-plane.sqlite", "the app's own records\n");
        write(top, "other/side.txt", "one\nchanged outside the project\n");
      },
      [join(project, "data")],
    );

    // Paths are given from the project folder, which here is a folder inside the repository.
    expect(changes.map((change) => `${change.kind} ${change.path}`)).toEqual(["modified main.txt"]);
  });

  it("lists a file that is not text, or is too large, without showing its contents", async () => {
    const root = repository({ "a.txt": "one\n" });

    const changes = await changesAfter(root, () => {
      write(root, "image.bin", Buffer.from([0, 1, 2, 3, 0, 255]));
      write(root, "large.txt", "x".repeat(300 * 1024));
    });

    expect(changes.map((change) => `${change.kind} ${change.path}`)).toEqual(["added image.bin", "added large.txt"]);
    expect(changes[0]!.diff).toBeUndefined();
    expect(changes[0]!.note).toBe("New file. This is not a text file, so its contents are not shown.");
    expect(changes[1]!.diff).toBeUndefined();
    expect(changes[1]!.note).toBe("New file. The file is too large to show (300 KB).");
  });

  it("compares a folder that is not a Git repository file by file", async () => {
    const root = mkdtempSync(join(tmpdir(), "acs-changes-plain-"));
    write(root, "notes.txt", "one\n");
    write(root, "old.txt", "going away\n");
    write(root, "node_modules/pkg/index.js", "module.exports = 1;\n");

    const changes = await changesAfter(root, () => {
      write(root, "notes.txt", "one\ntwo\n");
      write(root, "sub/new.txt", "new\n");
      rmSync(join(root, "old.txt"));
      write(root, "node_modules/pkg/index.js", "module.exports = 2;\n");
    });

    expect(changes.map((change) => `${change.kind} ${change.path}`)).toEqual(["modified notes.txt", "deleted old.txt", "added sub/new.txt"]);
    expect(changes[0]!.diff).toContain("+two");
    expect(existsSync(join(root, ".git"))).toBe(false);
  });

  it("shows only the edited line when Git wrote the file to the folder with Windows line endings", async () => {
    const root = repository({ "notes.txt": "one\ntwo\nthree\n" });
    // The folder holds the file as a Windows checkout does: the committed text with carriage returns added.
    git(root, "config", "core.autocrlf", "true");
    write(root, "notes.txt", "one\r\ntwo\r\nthree\r\n");

    const changes = await changesAfter(root, () => write(root, "notes.txt", "one\r\ntwo changed\r\nthree\r\n"));

    expect(changes.map((change) => `${change.kind} ${change.path}`)).toEqual(["modified notes.txt"]);
    const changedLines = changes[0]!.diff!.split("\n").filter((line) => /^[-+](?![-+])/.test(line));
    expect(changedLines).toEqual(["-two", "+two changed"]);
  });

  it("does not run a program that the repository's own settings name for file contents", async () => {
    const root = repository({ ".gitattributes": "*.txt filter=planted\n", "notes.txt": "one\n" });
    const marker = join(mkdtempSync(join(tmpdir(), "acs-changes-marker-")), "RAN.txt").replace(/\\/g, "/");
    git(root, "config", "filter.planted.clean", `node -e "require('fs').writeFileSync('${marker}','ran');process.stdin.pipe(process.stdout)"`);

    // Git runs the program when a file has the size it remembers and a different time, because it must then
    // read the contents to compare them. That is what this check must not set off.
    const rewrite = (content: string, secondsAhead: number) => {
      write(root, "notes.txt", content);
      const when = new Date(Date.now() + secondsAhead * 1000);
      utimesSync(join(root, "notes.txt"), when, when);
    };
    rewrite("two\n", 10);
    git(root, "status", "--porcelain");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    rewrite("six\n", 20);
    const changes = await changesAfter(root, () => rewrite("ten\n", 30));

    expect(existsSync(marker)).toBe(false);
    expect(changes.map((change) => `${change.kind} ${change.path}`)).toEqual(["modified notes.txt"]);
    expect(changes[0]!.diff).toContain("+ten");
  });

  it("lists a link without reading what it points at", async () => {
    const root = repository({ "README.md": "# Title\n" });
    const outside = join(mkdtempSync(join(tmpdir(), "acs-changes-outside-")), "private.txt");
    writeFileSync(outside, "a private line outside the project\n");
    let linked = true;

    const changes = await changesAfter(root, () => {
      try {
        symlinkSync(outside, join(root, "notes.txt"), "file");
      } catch {
        // This account may not create links. There is then nothing to check.
        linked = false;
      }
    });

    if (!linked) return;
    expect(changes.map((change) => `${change.kind} ${change.path}`)).toEqual(["added notes.txt"]);
    expect(changes[0]!.diff).toBeUndefined();
    expect(changes[0]!.note).toContain("link");
    expect(JSON.stringify(changes)).not.toContain("a private line");
  });

  it("says how many more files may have changed when it cannot list them all", async () => {
    const root = mkdtempSync(join(tmpdir(), "acs-changes-many-"));
    write(root, "keep.txt", "untouched\n");
    const before = await snapshotWorkspace(root);
    for (let index = 0; index < 130; index += 1) write(root, `made/file-${String(index).padStart(3, "0")}.txt`, `${index}\n`);

    const observed = await observeWorkspaceChanges(before!);

    expect(observed!.changes).toHaveLength(100);
    expect(observed!.unlisted).toBe(30);
  }, 120000);
});

/**
 * Plays an agent that edits the project the way the real ones did in the live runs: it changes a file
 * on disk and reports nothing about it.
 */
class SilentEditor implements AgentAdapter {
  readonly label: string;
  /** Reports the same file with a diff of its own, as an agent that uses its patch tool would. */
  reportsItsChange = false;
  /** Ends an editing turn as failed after the edit, as a turn that hits a usage limit part way does. */
  failsAfterEditing = false;

  constructor(readonly id: AgentKind = "codex") {
    this.label = id;
  }

  async detect(): Promise<AdapterStatus> {
    return status(this.id);
  }

  async checkLimits(): Promise<AgentLimitStatus> {
    return unknownLimit(this.id);
  }

  async startSession(input: Parameters<AgentAdapter["startSession"]>[0]): Promise<void> {
    input.callbacks.onStatus("running");
    if (input.mode === "may_modify") {
      writeFileSync(join(input.cwd, "README.md"), "# Fixture\nChecked by the orchestration run.\n");
      if (this.reportsItsChange) {
        input.callbacks.onArtifact({ type: "file_change", title: "Changed README.md", path: join(input.cwd, "README.md"), diff: "@@ reported by the agent @@", confidence: "provider" });
      }
      if (this.failsAfterEditing) {
        input.callbacks.onEvent("error", "The turn stopped part way.");
        input.callbacks.onStatus("failed");
        return;
      }
    }
    input.callbacks.onMessage("assistant", "DECISION: accept. Done.");
    input.callbacks.onStatus("completed");
  }

  async sendMessage(input: Parameters<AgentAdapter["sendMessage"]>[0]): Promise<void> {
    await this.startSession({ ...input, prompt: input.text });
  }

  async interrupt(): Promise<boolean> {
    return false;
  }
}

describe("the Changes of an editing step", () => {
  const servers: Array<{ close: () => void }> = [];

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
    vi.unstubAllEnvs();
  });

  async function runEditingTask(agent: SilentEditor) {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
    vi.stubEnv("AGENT_CONTROL_LIVE_AGENTS", "1");
    const cwd = repository({ "README.md": "# Fixture\n" }, false);
    const control = await createControlServer({
      cwd,
      port: 0,
      adapterStatuses: (["codex", "claude", "antigravity", "ollama"] as AgentKind[]).map(status),
      // Live execution is on in these tests, so every agent is a stand-in. A plan step that fell to a real
      // adapter would start that agent's own command-line tool.
      adapters: { codex: agent, claude: new SilentEditor("claude"), antigravity: new SilentEditor("antigravity"), ollama: new SilentEditor("ollama") },
      policyPath: join(cwd, "no-policy.json"),
      allowScriptedPlanStart: true,
    });
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);
    const address = control.server.address();
    const baseUrl = `http://${control.host}:${typeof address === "object" && address ? address.port : 0}`;

    const task = (await postJson(`${baseUrl}/api/tasks`, { prompt: "Add one line at the end of README.md that says: Checked by the orchestration run. Change no other file." })) as Task;
    let state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const approval = state.approvals.find((candidate) => candidate.taskId === task.id && candidate.status === "pending");
    expect(approval?.action.kind === "agent_turn" && approval.action.mutating).toBe(true);
    await postJson(`${baseUrl}/api/approvals/${approval!.id}/approve`, {});

    await waitFor(async () => {
      state = (await getJson(`${baseUrl}/api/state`)) as AppState;
      const current = state.approvals.find((candidate) => candidate.id === approval!.id);
      return current?.status === "completed" || current?.status === "failed";
    }, 10000);
    state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const session = state.sessions.find((candidate) => candidate.id === approval!.sessionId)!;
    return { state, session, projectId: task.projectId! };
  }

  it("lists an edit the agent did not report, read from the folder", async () => {
    const { state, session, projectId } = await runEditingTask(new SilentEditor());

    const changes = (session.artifacts ?? []).filter((artifact) => artifact.type === "file_change");
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ path: "README.md", title: "Changed README.md", confidence: "workspace-snapshot" });
    expect(changes[0]!.diff).toContain("+Checked by the orchestration run.");
    // The app's own records sit inside this project folder and are not counted as the agent's changes.
    expect(changes.some((artifact) => artifact.path?.startsWith("data/"))).toBe(false);
    expect(session.transcript.some((event) => event.message === "1 changed file was found in the project folder after this step. See Changes.")).toBe(true);
    expect(state.projectLocks[projectId]?.holder).toBeUndefined();
  });

  it("lists what a step changed before it failed", async () => {
    const agent = new SilentEditor();
    agent.failsAfterEditing = true;
    const { session } = await runEditingTask(agent);

    expect(session.status).toBe("failed");
    const changes = (session.artifacts ?? []).filter((artifact) => artifact.type === "file_change");
    expect(changes.map((artifact) => `${artifact.path} ${artifact.confidence}`)).toEqual(["README.md workspace-snapshot"]);
  });

  it("does not list a change a second time when the agent reported it with a diff", async () => {
    const agent = new SilentEditor();
    agent.reportsItsChange = true;
    const { session } = await runEditingTask(agent);

    const changes = (session.artifacts ?? []).filter((artifact) => artifact.type === "file_change");
    expect(changes.map((artifact) => artifact.confidence)).toEqual(["provider"]);
  });
});

function countFiles(folder: string): number {
  let count = 0;
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    count += entry.isDirectory() ? countFiles(join(folder, entry.name)) : 1;
  }
  return count;
}

function status(id: AgentKind): AdapterStatus {
  const labels: Record<AgentKind, string> = { codex: "Codex", claude: "Claude Code", antigravity: "Antigravity", ollama: "Ollama" };
  return {
    id,
    label: labels[id],
    health: id === "codex" ? "ready" : "missing",
    installed: id === "codex",
    authStatus: "unknown",
    executionMode: "managed",
    capabilities: { startSession: true, resumeSession: true, streamEvents: true, interrupt: true, semanticControl: true, desktopObservation: false, approvalGatedMutation: true },
    limits: unknownLimit(id),
    lastCheckedAt: new Date().toISOString(),
  };
}

function unknownLimit(id: AgentKind): AgentLimitStatus {
  return { adapterId: id, label: id, source: "unavailable", level: "unknown", message: "Provider quota is unavailable in deterministic tests.", thresholdPercent: 50, lastCheckedAt: new Date().toISOString() };
}

async function getJson(url: string): Promise<unknown> {
  return (await fetch(url)).json();
}

async function postJson(url: string, body: unknown): Promise<unknown> {
  return (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  const deadline = process.env.GITHUB_ACTIONS ? Math.max(30_000, timeoutMs) : timeoutMs;
  while (Date.now() - started < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error("Timed out waiting for condition");
}

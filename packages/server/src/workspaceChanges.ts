import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * What changed in a project folder while one step ran.
 *
 * Agents do not reliably say what they edited. In live runs Codex made its edit by running a shell
 * command and Claude Code reports no file changes at all, so the Changes tab stayed empty for edits
 * that were on disk. The folder itself is therefore read before and after every step that may edit:
 * the difference is what the step changed, whatever tool the agent used.
 *
 * Nothing here writes to the project folder or to its Git repository.
 */

export interface ObservedChange {
  /** Path inside the project, with forward slashes. */
  path: string;
  kind: "added" | "modified" | "deleted";
  /** A unified diff, when both versions are text and small enough to show. */
  diff?: string;
  /** Why there is no diff, in words the Changes tab can show. */
  note?: string;
}

interface FileState {
  exists: boolean;
  size: number;
  mtimeMs: number;
  /** Kept only for files small enough to compare and show. */
  content?: Buffer;
  /** True when the content was read from the commit, in the form Git stores, not from the folder. */
  fromCommit?: boolean;
  /** True for a link. What it points at may lie outside the project, so it is never read. */
  link?: boolean;
}

export interface ObservedChanges {
  changes: ObservedChange[];
  /** How many more files may have changed beyond the ones listed. Zero when the list is complete. */
  unlisted: number;
}

export interface WorkspaceSnapshot {
  root: string;
  mode: "git" | "plain";
  /** Git only: the commit the folder was on, and the folder's path inside the repository ("" at its top). */
  head?: string;
  prefix?: string;
  /** Git: every file that differed from the commit. Plain: every file in the folder. */
  files: Map<string, FileState>;
  excluded: string[];
}

export interface SnapshotOptions {
  /** Folders to leave out, such as the app's own data folder when it sits inside the project. */
  exclude?: string[];
}

const MAX_FILE_BYTES = 256 * 1024;
const MAX_KEPT_BYTES = 16 * 1024 * 1024;
const MAX_GIT_ENTRIES = 5000;
const MAX_PLAIN_FILES = 20000;
const MAX_DIFF_CHARS = 60000;
const MAX_CHANGES = 100;
const GIT_TIMEOUT_MS = 15000;
const PLAIN_SKIP = new Set([".git", "node_modules", ".hg", ".svn"]);

/** Reads the state of the folder. Returns undefined when it cannot be read within the limits, so that nothing is guessed. */
export async function snapshotWorkspace(root: string, options: SnapshotOptions = {}): Promise<WorkspaceSnapshot | undefined> {
  const absoluteRoot = resolve(root);
  const excluded = (options.exclude ?? [])
    .map((entry) => toProjectPath(absoluteRoot, entry))
    .filter((entry): entry is string => entry !== undefined && entry.length > 0);
  try {
    return (await snapshotGit(absoluteRoot, excluded)) ?? (await snapshotPlain(absoluteRoot, excluded));
  } catch {
    return undefined;
  }
}

/** Compares the folder with an earlier snapshot. Returns undefined when the folder can no longer be read the same way. */
export async function observeWorkspaceChanges(before: WorkspaceSnapshot): Promise<ObservedChanges | undefined> {
  try {
    const after = before.mode === "git" ? await snapshotGit(before.root, before.excluded) : await snapshotPlain(before.root, before.excluded);
    if (!after || after.mode !== before.mode) return undefined;
    const candidates = new Set<string>([...before.files.keys(), ...after.files.keys()]);

    // A commit made during the step leaves its files clean again. They are found by comparing the two commits.
    if (before.mode === "git" && before.head && after.head && before.head !== after.head) {
      const moved = await git(before.root, ["diff", "--no-ext-diff", "--name-only", "-z", before.head, after.head, "--", "."]);
      if (moved.code === 0) {
        for (const path of splitZero(moved.stdout)) {
          const projectPath = stripPrefix(path, before.prefix ?? "");
          if (projectPath && !isExcluded(projectPath, before.excluded)) candidates.add(projectPath);
        }
      }
    }

    const changes: ObservedChange[] = [];
    const ordered = [...candidates].sort();
    let unlisted = 0;
    for (const [index, path] of ordered.entries()) {
      if (changes.length >= MAX_CHANGES) {
        // The rest are not compared one by one. They are counted, so the list is never passed off as complete.
        unlisted = ordered.length - index;
        break;
      }
      let earlier = await versionBefore(before, path);
      const later = await versionNow(before.root, path, after.files.get(path));
      if (!earlier.exists && !later.exists) continue;
      if (earlier.fromCommit && earlier.content && later.content) {
        earlier = { ...earlier, content: inCheckedOutForm(earlier.content, later.content) };
      }
      if (earlier.exists && later.exists) {
        if (earlier.content && later.content) {
          if (earlier.content.equals(later.content)) continue;
        } else if (earlier.size === later.size && earlier.mtimeMs === later.mtimeMs && earlier.mtimeMs !== 0) {
          continue;
        }
      }
      const kind: ObservedChange["kind"] = !earlier.exists ? "added" : !later.exists ? "deleted" : "modified";
      changes.push({ path, kind, ...(await describeChange(path, kind, earlier, later)) });
    }
    return { changes, unlisted };
  } catch {
    return undefined;
  }
}

/**
 * Git stores text with plain line feeds and, on Windows, usually writes it to the folder with carriage
 * returns added. Compared as stored, every line of an edited file would count as changed. The stored
 * copy is therefore put in the form the folder uses before the two are compared.
 */
function inCheckedOutForm(stored: Buffer, checkedOut: Buffer): Buffer {
  if (looksBinary(stored) || looksBinary(checkedOut)) return stored;
  if (!checkedOut.includes("\r\n") || stored.includes("\r")) return stored;
  return Buffer.from(stored.toString("latin1").replace(/\n/g, "\r\n"), "latin1");
}

async function snapshotGit(root: string, excluded: string[]): Promise<WorkspaceSnapshot | undefined> {
  const inside = await git(root, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.toString("utf8").trim() !== "true") return undefined;
  // A repository can name a program that Git runs on file contents while it compares them. One set in the
  // repository's own configuration is the folder's choice, not the user's, so Git is not asked to compare
  // and the folder is read file by file instead. Git answers 1 here when no such setting exists.
  const filters = await git(root, ["config", "--includes", "--show-scope", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"]);
  if (filters.code !== 0 && filters.code !== 1) return undefined;
  if (filters.stdout.toString("utf8").split(/\r?\n/).some((line) => /^(?:local|worktree|command)\s/.test(line))) return undefined;
  const prefix = (await git(root, ["rev-parse", "--show-prefix"])).stdout.toString("utf8").trim();
  const headResult = await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const head = headResult.code === 0 ? headResult.stdout.toString("utf8").trim() : undefined;
  const status = await git(root, ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."]);
  if (status.code !== 0) return undefined;

  const files = new Map<string, FileState>();
  const entries = splitZero(status.stdout);
  let kept = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const paths = [entry.slice(3)];
    // A rename or copy is followed by the path it came from.
    if (code.includes("R") || code.includes("C")) {
      index += 1;
      if (entries[index]) paths.push(entries[index]!);
    }
    for (const repositoryPath of paths) {
      const path = stripPrefix(repositoryPath, prefix);
      if (!path || isExcluded(path, excluded) || files.has(path)) continue;
      if (files.size >= MAX_GIT_ENTRIES) return undefined;
      const state = await readState(root, path, kept < MAX_KEPT_BYTES);
      kept += state.content?.length ?? 0;
      files.set(path, state);
    }
  }
  return { root, mode: "git", head, prefix, files, excluded };
}

async function snapshotPlain(root: string, excluded: string[]): Promise<WorkspaceSnapshot | undefined> {
  const files = new Map<string, FileState>();
  let kept = 0;
  const pending = [""];
  while (pending.length) {
    const folder = pending.pop()!;
    const entries = await readdir(join(root, folder), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (PLAIN_SKIP.has(entry.name) || isExcluded(path, excluded)) continue;
      if (entry.isDirectory()) {
        pending.push(path);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (files.size >= MAX_PLAIN_FILES) return undefined;
        const state = await readState(root, path, kept < MAX_KEPT_BYTES);
        kept += state.content?.length ?? 0;
        files.set(path, state);
      }
    }
  }
  return { root, mode: "plain", files, excluded };
}

async function readState(root: string, path: string, keepContent: boolean): Promise<FileState> {
  const absolute = join(root, path);
  try {
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) return { exists: true, size: info.size, mtimeMs: info.mtimeMs, link: true };
    if (!info.isFile()) return { exists: false, size: 0, mtimeMs: 0 };
    const content = keepContent && info.size <= MAX_FILE_BYTES ? await readFile(absolute) : undefined;
    return { exists: true, size: info.size, mtimeMs: info.mtimeMs, content };
  } catch {
    return { exists: false, size: 0, mtimeMs: 0 };
  }
}

/** The file as it was when the snapshot was taken. A file that matched the commit then is read from the commit. */
async function versionBefore(before: WorkspaceSnapshot, path: string): Promise<FileState> {
  const recorded = before.files.get(path);
  if (recorded) return recorded;
  if (before.mode !== "git" || !before.head) return { exists: false, size: 0, mtimeMs: 0 };
  const object = `${before.head}:${before.prefix ?? ""}${path}`;
  const size = await git(before.root, ["cat-file", "-s", object]);
  if (size.code !== 0) return { exists: false, size: 0, mtimeMs: 0 };
  const bytes = Number(size.stdout.toString("utf8").trim());
  if (!Number.isFinite(bytes) || bytes > MAX_FILE_BYTES) return { exists: true, size: bytes, mtimeMs: 0 };
  const shown = await git(before.root, ["cat-file", "blob", object]);
  return shown.code === 0
    ? { exists: true, size: bytes, mtimeMs: 0, content: shown.stdout, fromCommit: true }
    : { exists: true, size: bytes, mtimeMs: 0 };
}

async function versionNow(root: string, path: string, listed: FileState | undefined): Promise<FileState> {
  return listed ?? readState(root, path, true);
}

async function describeChange(path: string, kind: ObservedChange["kind"], earlier: FileState, later: FileState): Promise<Pick<ObservedChange, "diff" | "note">> {
  if (earlier.link || later.link) {
    return { note: `${label(kind)}. This is a link to another place, so its contents are not shown.` };
  }
  const earlierKnown = !earlier.exists || earlier.content !== undefined;
  const laterKnown = !later.exists || later.content !== undefined;
  if (!earlierKnown || !laterKnown) {
    return { note: `${label(kind)}. The file is too large to show (${formatBytes(Math.max(earlier.size, later.size))}).` };
  }
  const left = earlier.content ?? Buffer.alloc(0);
  const right = later.content ?? Buffer.alloc(0);
  if (looksBinary(left) || looksBinary(right)) {
    return { note: `${label(kind)}. This is not a text file, so its contents are not shown.` };
  }
  const diff = await unifiedDiff(path, kind, left, right);
  return diff ? { diff } : { note: `${label(kind)}. The difference could not be worked out.` };
}

/** Runs Git's own comparison on two temporary copies, outside the project, and rewrites the headers to the project path. */
async function unifiedDiff(path: string, kind: ObservedChange["kind"], left: Buffer, right: Buffer): Promise<string | undefined> {
  const folder = await mkdtemp(join(tmpdir(), "agent-ctrl-diff-"));
  try {
    await writeFile(join(folder, "before"), left);
    await writeFile(join(folder, "after"), right);
    const result = await git(folder, ["-c", "core.autocrlf=false", "-c", "core.safecrlf=false", "diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=3", "--", "before", "after"]);
    // Git answers 1 when the files differ. Anything else means it could not compare them.
    if (result.code !== 1) return undefined;
    const text = result.stdout.toString("utf8");
    const firstHunk = text.indexOf("\n@@");
    if (firstHunk < 0) return undefined;
    const header = [`--- ${kind === "added" ? "/dev/null" : `a/${path}`}`, `+++ ${kind === "deleted" ? "/dev/null" : `b/${path}`}`].join("\n");
    const body = text.slice(firstHunk + 1).replace(/\r\n/g, "\n");
    const whole = `${header}\n${body}`;
    return whole.length > MAX_DIFF_CHARS ? `${whole.slice(0, MAX_DIFF_CHARS)}\n... the rest of this difference is not shown ...\n` : whole;
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

let emptyHooksFolder: string | undefined;

/**
 * Runs Git to read, never to write. A repository can name a program for Git to run while it reads
 * (a file-system monitor, a hook, an outside comparison tool). Those are switched off: looking at a
 * project folder must not start a program the folder chose. Git is also told not to refresh its index
 * file, which it otherwise rewrites while reading the status.
 */
function git(cwd: string, args: string[]): Promise<{ code: number; stdout: Buffer }> {
  emptyHooksFolder ??= mkdtempSync(join(tmpdir(), "agent-ctrl-no-hooks-"));
  return new Promise((resolvePromise) => {
    execFile("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", `core.hooksPath=${emptyHooksFolder}`, ...args], { cwd, encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : -1) : 0;
      resolvePromise({ code, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "") });
    });
  });
}

function splitZero(output: Buffer): string[] {
  return output.toString("utf8").split("\0").filter((entry) => entry.length > 0);
}

/** Turns a path as Git names it, from the top of the repository, into a path inside the project folder. */
function stripPrefix(repositoryPath: string, prefix: string): string | undefined {
  if (!prefix) return repositoryPath;
  return repositoryPath.startsWith(prefix) ? repositoryPath.slice(prefix.length) : undefined;
}

function toProjectPath(root: string, target: string): string | undefined {
  const rel = relative(root, resolve(root, target));
  if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return rel.split(sep).join("/");
}

function isExcluded(path: string, excluded: string[]): boolean {
  return excluded.some((entry) => path === entry || path.startsWith(`${entry}/`));
}

function looksBinary(content: Buffer): boolean {
  return content.subarray(0, 8000).includes(0);
}

function label(kind: ObservedChange["kind"]): string {
  return kind === "added" ? "New file" : kind === "deleted" ? "File deleted" : "File changed";
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

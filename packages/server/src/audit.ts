import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname } from "node:path";
import { now } from "./utils.js";

/**
 * An append-only record of what people and the app decided.
 *
 * Each line carries the hash of the line before it, so an entry that is edited,
 * removed or reordered without redoing every later hash breaks the chain and
 * `verify` reports where. The hashes carry no secret: someone who can write the
 * file can rewrite the chain from the changed entry onward, replace the whole
 * file, or cut entries from the end, and the check will pass. It guards against
 * damage and casual edits. An organization that needs proof against a
 * determined user should forward the file to a store the user cannot write to.
 */
export interface AuditEntry {
  seq: number;
  at: string;
  user: string;
  actor: string;
  action: string;
  category?: string;
  projectId?: string;
  taskId?: string;
  detail?: string;
  prev: string;
  hash: string;
}

export interface AuditInput {
  actor: string;
  action: string;
  category?: string;
  projectId?: string;
  taskId?: string;
  detail?: string;
}

export interface AuditVerification {
  ok: boolean;
  entries: number;
  firstAt?: string;
  lastAt?: string;
  brokenAt?: number;
  reason?: string;
  /** Lines that are not a complete entry, such as one cut off by a crash. They are skipped. */
  incompleteLines?: number;
}

const GENESIS = "0".repeat(64);

export class AuditLog {
  private seq = 0;
  private head = GENESIS;
  private readonly user: string;

  /** The size the file had after this log last read or wrote it. A different size means someone else wrote to it. */
  private knownSize = -1;

  constructor(readonly filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.user = currentUser();
    this.resume();
  }

  /**
   * Takes the sequence number and the chain head from the file. A last line that was cut off while
   * it was being written is closed with a line break, so the next entry starts on a line of its own.
   */
  private resume(): void {
    if (existsSync(this.filePath)) {
      const text = readFileSync(this.filePath, "utf8");
      if (text.length > 0 && !text.endsWith("\n")) appendFileSync(this.filePath, "\n", "utf8");
    }
    const last = readEntries(this.filePath).entries.at(-1);
    this.seq = last?.seq ?? 0;
    this.head = last?.hash ?? GENESIS;
    this.knownSize = sizeOf(this.filePath);
  }

  append(input: AuditInput): AuditEntry {
    // Another copy of the service may have written to the same file. Its entries are followed, not overwritten in the chain.
    if (sizeOf(this.filePath) !== this.knownSize) this.resume();
    const body = bodyOf({
      seq: this.seq + 1,
      at: now(),
      user: this.user,
      actor: input.actor,
      action: input.action,
      category: input.category,
      projectId: input.projectId,
      taskId: input.taskId,
      detail: input.detail,
      prev: this.head,
    });
    const entry: AuditEntry = { ...body, hash: hashOf(body) };
    appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
    this.seq = entry.seq;
    this.head = entry.hash;
    this.knownSize = sizeOf(this.filePath);
    return entry;
  }

  /**
   * Checks the chain. A line that is not a complete entry, such as one cut off by a crash, is counted
   * and skipped: the entries around it must still follow one another, so skipping it cannot hide a removed entry.
   */
  verify(): AuditVerification {
    let entries: AuditEntry[];
    let incompleteLines: number;
    try {
      ({ entries, incompleteLines } = readEntries(this.filePath));
    } catch (error) {
      return { ok: false, entries: 0, reason: error instanceof Error ? error.message : "The audit log could not be read." };
    }
    const summary = (result: Pick<AuditVerification, "ok" | "brokenAt" | "reason">): AuditVerification => ({
      ...result,
      entries: entries.length,
      firstAt: entries[0]?.at,
      lastAt: entries.at(-1)?.at,
      incompleteLines: incompleteLines || undefined,
    });
    let previous = GENESIS;
    for (const [index, entry] of entries.entries()) {
      const position = index + 1;
      if (entry.seq !== position) {
        return summary({ ok: false, brokenAt: position, reason: "An entry is missing or out of order." });
      }
      if (entry.prev !== previous) {
        return summary({ ok: false, brokenAt: position, reason: "An earlier entry was changed or removed." });
      }
      if (hashOf(bodyOf(entry)) !== entry.hash) {
        return summary({ ok: false, brokenAt: position, reason: "This entry was changed after it was written." });
      }
      previous = entry.hash;
    }
    return summary({ ok: true });
  }

  read(): string {
    return existsSync(this.filePath) ? readFileSync(this.filePath, "utf8") : "";
  }
}

// The fields are always written in this order, so the hash can be recomputed from a parsed line.
function bodyOf(entry: Omit<AuditEntry, "hash">): Omit<AuditEntry, "hash"> {
  return {
    seq: entry.seq,
    at: entry.at,
    user: entry.user,
    actor: entry.actor,
    action: entry.action,
    category: entry.category,
    projectId: entry.projectId,
    taskId: entry.taskId,
    detail: entry.detail,
    prev: entry.prev,
  };
}

function hashOf(body: Omit<AuditEntry, "hash">): string {
  return createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

function readEntries(filePath: string): { entries: AuditEntry[]; incompleteLines: number } {
  if (!existsSync(filePath)) return { entries: [], incompleteLines: 0 };
  const entries: AuditEntry[] = [];
  let incompleteLines = 0;
  for (const line of readFileSync(filePath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as AuditEntry;
      if (typeof parsed?.seq !== "number" || typeof parsed.hash !== "string") throw new Error("not an entry");
      entries.push(parsed);
    } catch {
      incompleteLines += 1;
    }
  }
  return { entries, incompleteLines };
}

function sizeOf(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

function currentUser(): string {
  try {
    return userInfo().username;
  } catch {
    return "unknown";
  }
}

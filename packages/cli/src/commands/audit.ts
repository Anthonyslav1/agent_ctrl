import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Context } from "../context.js";
import { CliError } from "../errors.js";
import { formatTime, jsonForTerminal } from "../words.js";

interface AuditVerification {
  ok: boolean;
  entries: number;
  firstAt?: string;
  lastAt?: string;
  brokenAt?: number;
  reason?: string;
  incompleteLines?: number;
}

export async function auditVerify(ctx: Context): Promise<number> {
  const verification = await ctx.client.get<AuditVerification>("/api/audit/verify");
  ctx.result(verification, () => {
    if (verification.ok) {
      const span = verification.entries
        ? `, from ${formatTime(verification.firstAt)} to ${formatTime(verification.lastAt)}`
        : "";
      ctx.io.out(`The audit log is intact: ${verification.entries} ${verification.entries === 1 ? "entry" : "entries"}${span}.`);
      if (verification.incompleteLines) {
        ctx.io.out(`${verification.incompleteLines} ${verification.incompleteLines === 1 ? "line was" : "lines were"} cut off while being written and skipped.`);
      }
      ctx.io.out("The check finds damage and an entry altered on its own. It cannot show that entries were cut from the end or that the whole chain was rewritten.");
      return;
    }
    ctx.io.out(
      verification.brokenAt
        ? `The audit log does not check out at entry ${verification.brokenAt} of ${verification.entries}.`
        : "The audit log could not be checked.",
    );
    if (verification.reason) ctx.io.out(verification.reason);
  });
  return verification.ok ? 0 : 1;
}

export async function auditExport(ctx: Context): Promise<void> {
  const log = await ctx.client.text("/api/audit/export");
  const entries = log.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
  const target = ctx.args[0];
  if (!target) {
    // The log is already one JSON document per line. Control characters are written as JSON escapes, which leaves every entry's content as it was.
    if (log.length) ctx.io.out(jsonForTerminal(log.replace(/\r?\n$/, "").replace(/\r\n/g, "\n")));
    return;
  }
  const file = resolve(ctx.io.cwd, target);
  try {
    writeFileSync(file, log, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new CliError(
      code === "EEXIST" ? `${file} already exists, so nothing was written.` : `${file} could not be written.`,
      code === "EEXIST" ? "Choose another file name, or move the existing file away first." : "Check that the folder exists and can be written to.",
      "EXPORT_NOT_WRITTEN",
    );
  }
  ctx.result({ file, entries }, () => {
    ctx.io.out(`Wrote ${entries} audit ${entries === 1 ? "entry" : "entries"} to ${file}.`);
    ctx.io.out("The log can contain task titles and command text.");
  });
}

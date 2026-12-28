import type { AppState } from "@acs/shared";
import type { ApiClient } from "./client.js";
import { CliError, Interrupted, UsageError } from "./errors.js";
import type { ServiceStarter } from "./serve.js";

/** Everything the CLI touches outside its own code, so tests can stand in for the terminal. */
export interface CliIo {
  /** Writes one line to standard output. */
  out(line: string): void;
  /** Writes one line to standard error. */
  err(line: string): void;
  /** Asks the person at the terminal and returns what they typed. Absent when nobody is there to answer. */
  prompt?: (question: string) => Promise<string>;
  env: Record<string, string | undefined>;
  cwd: string;
  /** Aborted when the person presses Ctrl+C. */
  signal?: AbortSignal;
  /** Starts the in-process service for `--serve`. */
  startService?: ServiceStarter;
}

export interface Flags {
  json: boolean;
  yes: boolean;
  wait: boolean;
  edit: boolean;
  refresh: boolean;
  all: boolean;
  archived: boolean;
  project?: string;
  reason?: string;
  session?: string;
  helpers?: string;
}

export interface Context {
  io: CliIo;
  client: ApiClient;
  flags: Flags;
  /** The words after the command name. */
  args: string[];
  /** True when the service runs inside this command and stops with it. */
  served: boolean;
  /** Text for the person. Under --json it goes to standard error so standard output stays machine-readable. */
  say(line?: string): void;
  /** The command's result: one JSON document under --json, otherwise the human rendering. */
  result(value: unknown, human: () => void): void;
  state(): Promise<AppState>;
}

/**
 * Asks the person at the keyboard. Used for the decisions that are never
 * automated: starting a plan, allowing a request, switching connected agents on.
 */
export async function askPerson(ctx: Context, question: string): Promise<string> {
  if (!ctx.io.prompt) {
    throw new UsageError("This step needs a person at an interactive terminal. Nothing was changed.");
  }
  if (ctx.io.signal?.aborted) throw new Interrupted();
  try {
    return (await ctx.io.prompt(question)).trim().toLowerCase();
  } catch (error) {
    if (ctx.io.signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw new Interrupted();
    throw error;
  }
}

export function saidYes(answer: string): boolean {
  return answer === "y" || answer === "yes";
}

/** Confirms an action that changes nothing in a project folder. `--yes` answers it. */
export async function confirm(ctx: Context, question: string): Promise<boolean> {
  if (ctx.flags.yes) return true;
  if (!ctx.io.prompt) {
    throw new UsageError("This command asks for confirmation. Run it in an interactive terminal, or add --yes.");
  }
  return saidYes(await askPerson(ctx, `${question} [y/N] `));
}

/** Finds a record by its id, or by the start of its id when that is unambiguous. */
export function pick<T extends { id: string }>(items: T[], given: string | undefined, noun: string, listCommand: string): T {
  if (!given) {
    throw new UsageError(`Give the ${noun} id. To see the ids, run: agent-ctrl ${listCommand}`);
  }
  const exact = items.find((item) => item.id === given);
  if (exact) return exact;
  const matches = items.filter((item) => item.id.startsWith(given));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new CliError(`"${given}" matches more than one ${noun}.`, "Type more of the id.", "AMBIGUOUS_ID");
  }
  throw new CliError(`No ${noun} has the id "${given}".`, `To see the ids, run: agent-ctrl ${listCommand}`, "NOT_FOUND");
}

/** Demo mode never reaches an agent, so commands that would start real work are refused while it is showing. */
export function refuseInDemo(state: AppState, what: string): void {
  if (state.globalSettings.appMode === "demo") {
    throw new CliError(
      `The app is showing the Demo, so ${what} is not available from the command line.`,
      "Leave the Demo in the app, then run this again.",
      "DEMO_MODE",
    );
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((done) => {
    if (signal?.aborted) {
      done();
      return;
    }
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      done();
    }
    signal?.addEventListener("abort", finish, { once: true });
  });
}

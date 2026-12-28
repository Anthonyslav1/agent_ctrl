import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { AppState } from "@acs/shared";
import { ApiClient, DEFAULT_SERVICE_URL, normalizeServiceUrl } from "./client.js";
import { approvalAllow, approvalDeny, approvalsList } from "./commands/approvals.js";
import { auditExport, auditVerify } from "./commands/audit.js";
import { handoverContinue, handoverDismiss } from "./commands/handovers.js";
import { agents, status } from "./commands/overview.js";
import { projectsList, projectsOpen, projectsRemove, projectsUse } from "./commands/projects.js";
import { settingsLive } from "./commands/settings.js";
import { taskArchive, taskFollow, taskNew, taskRecover, taskShow, taskStop, tasksList } from "./commands/tasks.js";
import { watch } from "./commands/watch.js";
import type { CliIo, Context, Flags } from "./context.js";
import { CliError, Interrupted, UsageError } from "./errors.js";
import { jsonForTerminal, plainTerminalText } from "./words.js";
import { defaultServeDataDir, lockDataDir, newSessionSecret, startLocalService, type StartedService } from "./serve.js";
import { givesTokenOnCommandLine, readTokenFile, TOKEN_ON_COMMAND_LINE } from "./tokenFile.js";

export const VERSION = "0.1.0";

interface Command {
  words: string[];
  usage: string;
  summary: string;
  run(ctx: Context): Promise<number | void>;
  /** Set for the decisions a person makes at the keyboard. `--yes` is refused and so is a terminal with nobody at it. */
  inPerson?: string;
}

const COMMANDS: Command[] = [
  { words: ["status"], usage: "status", summary: "Service, Safe mode or Live, and organization policy", run: status },
  { words: ["agents"], usage: "agents [--refresh]", summary: "Readiness, sign-in state and usage of each agent", run: agents },
  { words: ["projects", "list"], usage: "projects list", summary: "Registered project folders", run: projectsList },
  { words: ["projects", "open"], usage: "projects open <full path>", summary: "Register a folder and make it the current project", run: projectsOpen },
  { words: ["projects", "use"], usage: "projects use <id>", summary: "Choose the project new tasks go to", run: projectsUse },
  { words: ["projects", "remove"], usage: "projects remove <id>", summary: "Take a project out of agent_ctrl. Its folder is not touched", run: projectsRemove },
  {
    words: ["task", "new"],
    usage: 'task new "<request>" [--helpers <n>]',
    summary: "Show the plan for a request, then ask Start or Cancel",
    run: taskNew,
    inPerson: "A plan starts only after a person has read it, so --yes is not accepted for task new.",
  },
  { words: ["tasks", "list"], usage: "tasks list [--all] [--archived]", summary: "Tasks in the current project", run: tasksList },
  { words: ["task", "show"], usage: "task show <id>", summary: "Conversation, Lead verdict, and what is waiting for you", run: taskShow },
  { words: ["task", "follow"], usage: 'task follow <id> "<message>" [--edit]', summary: "Ask a follow-up, or with --edit ask for a change", run: taskFollow },
  { words: ["task", "stop"], usage: "task stop <id>", summary: "Stop the agents working on a task", run: taskStop },
  { words: ["task", "recover"], usage: "task recover <id>", summary: "Stop stale work and prepare a safe continuation", run: taskRecover },
  { words: ["task", "archive"], usage: "task archive <id>", summary: "Move a finished task out of the list", run: taskArchive },
  { words: ["approvals", "list"], usage: "approvals list [--all]", summary: "Requests that are waiting for you", run: approvalsList },
  {
    words: ["approval", "allow"],
    usage: "approval allow <id>",
    summary: "Show what a request will do, then ask before allowing it once",
    run: approvalAllow,
    inPerson: "A request is allowed only by a person who has read it, so --yes is not accepted for approval allow.",
  },
  { words: ["approval", "deny"], usage: "approval deny <id> [--reason <text>]", summary: "Refuse a request", run: approvalDeny },
  { words: ["handover", "continue"], usage: "handover continue <id>", summary: "Prepare the next step of a paused task", run: handoverContinue },
  { words: ["handover", "dismiss"], usage: "handover dismiss <id>", summary: "Leave a paused task as it is", run: handoverDismiss },
  { words: ["watch"], usage: "watch [taskId]", summary: "Stream events until you press Ctrl+C", run: watch },
  { words: ["audit", "verify"], usage: "audit verify", summary: "Check the audit log for altered entries", run: auditVerify },
  { words: ["audit", "export"], usage: "audit export [file]", summary: "Write the audit log to a file, or print it", run: auditExport },
  { words: ["settings", "live"], usage: "settings live on|off", summary: "Switch connected agents on or off", run: settingsLive },
];

/** A group name on its own means its list. */
const SHORT_FORMS: Record<string, string[]> = {
  projects: ["projects", "list"],
  tasks: ["tasks", "list"],
  approvals: ["approvals", "list"],
};

export function helpText(): string {
  const width = Math.max(...COMMANDS.map((command) => command.usage.length));
  return [
    "agent-ctrl: the agent_ctrl workflow from a terminal",
    "",
    "Usage: agent-ctrl <command> [options]",
    "",
    "Commands:",
    ...COMMANDS.map((command) => `  ${command.usage.padEnd(width)}  ${command.summary}`),
    "",
    "Connection:",
    `  --url <address>     The running service. Default: AGENT_CONTROL_URL, then ${DEFAULT_SERVICE_URL}`,
    "  --token-file <path> A file whose first line is the service's session secret. Default:",
    "                      AGENT_CONTROL_SESSION_TOKEN. The secret is never given on the command line,",
    "                      where other programs on this computer can read it",
    "  --serve             Run the service inside this command instead of connecting to one",
    "  --data-dir <path>   Data folder for --serve",
    "",
    "Output and confirmation:",
    "  --json              Print the result as JSON. Questions and progress go to standard error",
    "  --yes, -y           Answer yes to a confirmation that changes nothing in a project folder.",
    "                      Never accepted for task new, approval allow, or settings live on",
    "  --wait              After starting work, follow the task until it needs you",
    "  --project <id>      Use this project instead of the current one",
    "  --help, -h          Show this help",
    "  --version, -v       Show the version",
  ].join("\n");
}

function parse(argv: string[]) {
  if (givesTokenOnCommandLine(argv)) throw new UsageError(TOKEN_ON_COMMAND_LINE);
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        url: { type: "string" },
        "token-file": { type: "string" },
        serve: { type: "boolean" },
        "data-dir": { type: "string" },
        json: { type: "boolean" },
        yes: { type: "boolean", short: "y" },
        wait: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        project: { type: "string" },
        reason: { type: "string" },
        session: { type: "string" },
        helpers: { type: "string" },
        edit: { type: "boolean" },
        refresh: { type: "boolean" },
        all: { type: "boolean" },
        archived: { type: "boolean" },
      },
    });
  } catch (error) {
    // Keep the first sentence. The rest of the built-in message is advice about positional arguments.
    const reason = error instanceof Error ? error.message.split(/(?<=\.)\s/)[0] : "The command line could not be read.";
    throw new UsageError(reason, "Run agent-ctrl --help for the commands and options.");
  }
}

function findCommand(positionals: string[]): { command: Command; args: string[] } {
  const words = SHORT_FORMS[positionals[0]] && positionals.length === 1 ? SHORT_FORMS[positionals[0]] : positionals;
  const command = COMMANDS.filter((candidate) => candidate.words.every((word, index) => words[index] === word)).sort(
    (left, right) => right.words.length - left.words.length,
  )[0];
  if (!command) {
    const group = COMMANDS.filter((candidate) => candidate.words[0] === positionals[0]);
    throw new UsageError(
      group.length
        ? `Unknown ${positionals[0]} command. Try: ${group.map((candidate) => `agent-ctrl ${candidate.usage}`).join(" | ")}`
        : `Unknown command "${positionals.join(" ")}". Run agent-ctrl --help for the list.`,
    );
  }
  return { command, args: words.slice(command.words.length) };
}

/** Runs one command and returns the exit code: 0 done, 1 failed, 2 refused or misused, 130 interrupted. */
export async function runCli(argv: string[], terminal: CliIo): Promise<number> {
  // Everything printed or asked passes through here, so no agent-written text reaches the terminal with control characters in it.
  const io: CliIo = {
    ...terminal,
    out: (line) => terminal.out(plainTerminalText(line)),
    err: (line) => terminal.err(plainTerminalText(line)),
    prompt: terminal.prompt ? (question) => terminal.prompt!(plainTerminalText(question)) : undefined,
  };
  let json = argv.includes("--json");
  let service: StartedService | undefined;
  let unlock: (() => void) | undefined;

  try {
    const { values, positionals } = parse(argv);
    json = values.json === true;
    if (values.version) {
      io.out(VERSION);
      return 0;
    }
    if (values.help || positionals.length === 0 || positionals[0] === "help") {
      io.out(helpText());
      return 0;
    }

    const { command, args } = findCommand(positionals);
    if (command.inPerson) {
      if (values.yes) throw new UsageError(command.inPerson);
      if (!io.prompt) {
        throw new UsageError(
          `agent-ctrl ${command.words.join(" ")} asks a person to confirm, and no interactive terminal is attached. Nothing was changed.`,
        );
      }
    }

    // A file named on the command line is the more deliberate choice, so it comes before the environment.
    const suppliedSecret = values["token-file"] !== undefined ? readTokenFile(values["token-file"], io.cwd) : io.env.AGENT_CONTROL_SESSION_TOKEN;
    let client: ApiClient;
    if (values.serve) {
      if (values.url) throw new UsageError("Use --url to reach a running service or --serve to run one here, not both.");
      const dataDir = values["data-dir"] ? resolve(io.cwd, values["data-dir"]) : defaultServeDataDir(io.env);
      // A secret for this run only, unless one was supplied, so no other program can call the service meanwhile.
      const secret = suppliedSecret || newSessionSecret();
      unlock = lockDataDir(dataDir);
      service = await (io.startService ?? startLocalService)({ cwd: io.cwd, dataDir, sessionToken: secret });
      client = new ApiClient(normalizeServiceUrl(service.url), secret);
    } else {
      if (values["data-dir"]) throw new UsageError("--data-dir applies to --serve only.");
      client = new ApiClient(
        normalizeServiceUrl(values.url ?? io.env.AGENT_CONTROL_URL ?? DEFAULT_SERVICE_URL),
        suppliedSecret,
      );
    }

    const flags: Flags = {
      json,
      yes: values.yes === true,
      wait: values.wait === true,
      edit: values.edit === true,
      refresh: values.refresh === true,
      all: values.all === true,
      archived: values.archived === true,
      project: values.project,
      reason: values.reason,
      session: values.session,
      helpers: values.helpers,
    };
    const ctx: Context = {
      io,
      client,
      flags,
      args,
      served: service !== undefined,
      say: (line = "") => (json ? io.err(line) : io.out(line)),
      result: (value, human) => (json ? io.out(jsonForTerminal(JSON.stringify(value, null, 2))) : human()),
      state: () => client.get<AppState>("/api/state"),
    };
    return (await command.run(ctx)) ?? 0;
  } catch (error) {
    if (error instanceof Interrupted) {
      io.err("Interrupted. Nothing further was done.");
      return 130;
    }
    const usage = error instanceof UsageError;
    const known = usage || error instanceof CliError;
    const message = known ? (error as Error).message : `Something went wrong inside agent-ctrl: ${error instanceof Error ? error.message : String(error)}`;
    const recoveryAction = error instanceof CliError || error instanceof UsageError ? error.recoveryAction : undefined;
    const code = error instanceof CliError ? error.code : usage ? "USAGE" : "INTERNAL_ERROR";
    if (json) {
      io.err(JSON.stringify({ error: message, code, recoveryAction }));
    } else {
      io.err(`Error: ${message}`);
      if (recoveryAction) io.err(`What to do: ${recoveryAction}`);
    }
    return usage ? 2 : 1;
  } finally {
    await service?.stop().catch(() => undefined);
    unlock?.();
  }
}

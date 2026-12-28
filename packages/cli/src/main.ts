import { createInterface } from "node:readline/promises";
import { runCli } from "./cli.js";

// With --serve the service loads Node's SQLite module, which Node still announces as experimental.
// That notice is for whoever maintains the service, not for the person running a command.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  if (String(warning).includes("SQLite is an experimental feature")) return;
  (emitWarning as (...args: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

const interrupt = new AbortController();
process.on("SIGINT", () => {
  // A second Ctrl+C ends the command at once.
  if (interrupt.signal.aborted) process.exit(130);
  interrupt.abort();
});

// A person can answer only when both ends are a terminal. Piped input is never taken as a person's answer.
const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);

async function prompt(question: string): Promise<string> {
  // Questions go to standard error so standard output carries only the command's result.
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  terminal.on("SIGINT", () => interrupt.abort());
  try {
    return await new Promise<string>((answered, abandoned) => {
      // Input that ends before an answer (Ctrl+D, a closed terminal) counts as walking away, not as an answer.
      terminal.once("close", () => abandoned(Object.assign(new Error("The terminal was closed."), { name: "AbortError" })));
      terminal.question(question, { signal: interrupt.signal }).then(answered, abandoned);
    });
  } finally {
    terminal.close();
  }
}

const code = await runCli(process.argv.slice(2), {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  prompt: interactive ? prompt : undefined,
  env: process.env,
  cwd: process.cwd(),
  signal: interrupt.signal,
});

// Let the output drain, then end the process even if an agent adapter left a timer running.
process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));

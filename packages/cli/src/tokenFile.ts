import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { UsageError } from "./errors.js";

/**
 * The session secret is never given on the command line, where other programs on the computer,
 * including an agent the service has started, can read it. It comes from the environment or from
 * the first line of a file that only its owner can read.
 */
export const TOKEN_ON_COMMAND_LINE =
  "--token is not accepted, because other programs on this computer can read a command line. Set AGENT_CONTROL_SESSION_TOKEN, or keep the secret in a file and pass --token-file <path>.";

/** True when `--token` or `--token=value` appears among the options. `--token-file` is a different option. */
export function givesTokenOnCommandLine(argv: string[]): boolean {
  for (const word of argv) {
    if (word === "--") return false;
    if (word === "--token" || word.startsWith("--token=")) return true;
  }
  return false;
}

/** Why a file with these permissions may not hold the secret, if it may not. Windows has no such permission bits. */
export function tokenFilePermissionProblem(mode: number, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === "win32") return undefined;
  return (mode & 0o044) !== 0 ? "can be read by other users of this computer" : undefined;
}

/** Reads the secret from the first line of a file. The secret is never part of an error message. */
export function readTokenFile(path: string, cwd: string, platform: NodeJS.Platform = process.platform): string {
  const file = resolve(cwd, path);
  let mode: number;
  try {
    const stats = statSync(file);
    if (!stats.isFile()) throw new UsageError(`The token file ${file} is not a file.`, "Give --token-file the path of a file whose first line is the session secret.");
    mode = stats.mode;
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`The token file ${file} does not exist or cannot be opened.`, "Check the path given to --token-file, or set AGENT_CONTROL_SESSION_TOKEN instead.");
  }
  const problem = tokenFilePermissionProblem(mode, platform);
  if (problem) {
    throw new UsageError(`The token file ${file} ${problem}, so it was not used.`, `Make it readable by you alone, for example: chmod 600 "${file}"`);
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new UsageError(`The token file ${file} could not be read.`, "Check that you may read the file.");
  }
  const secret = text.replace(/^\uFEFF/, "").split(/\r?\n/)[0]!.trim();
  if (!secret) throw new UsageError(`The token file ${file} has an empty first line.`, "Put the session secret on the first line of the file.");
  return secret;
}

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function findBinary(command: string): Promise<string | undefined> {
  const lookup = process.platform === "win32" ? "where.exe" : "which";
  return runCommand(lookup, [command], { timeoutMs: 4000 }).then((result) => {
    if (result.code !== 0) {
      return undefined;
    }

    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)[0];
  });
}

export function runCommand(command: string, args: string[], options: { timeoutMs?: number } = {}): Promise<CommandResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child: ChildProcessWithoutNullStreams;

    try {
      child = spawn(command, args, {
        shell: false,
        stdio: "pipe",
        windowsHide: true,
      });
    } catch (error) {
      resolve({
        code: 1,
        stdout,
        stderr: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const timeout = options.timeoutMs
      ? setTimeout(() => {
          child.kill("SIGTERM");
        }, options.timeoutMs)
      : undefined;

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      if (timeout) {
        clearTimeout(timeout);
      }
      resolve({
        code: 1,
        stdout,
        stderr: stderr || error.message,
      });
    });
    child.on("exit", (code) => {
      if (timeout) {
        clearTimeout(timeout);
      }
      resolve({ code, stdout, stderr });
    });
  });
}

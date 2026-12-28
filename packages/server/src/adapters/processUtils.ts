import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";

/**
 * A folder that holds no project files. On Windows a program lookup searches the current folder before
 * the search path, so a lookup made from inside a project would find, and the app would then run, a
 * program that the project itself carries. Lookups and readiness probes run from here.
 */
export function neutralFolder(): string | undefined {
  return process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32") : undefined;
}

/** A Windows system program by its full path, so that it is never taken from the current folder. */
export function systemProgram(name: string): string {
  return process.platform === "win32" ? join(neutralFolder()!, name) : name;
}

/**
 * Stops a child process together with everything it started.
 *
 * On Windows, `child.kill()` ends only the process itself. An agent's own children, such as a command
 * it was running, would keep going after the user pressed Stop. `taskkill /T` ends the whole tree,
 * addressed by the child's own process id. Resolves once the stop request has been carried out.
 */
export function stopProcessTree(child: ChildProcess, waitMs = 3000): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  if (process.platform !== "win32") {
    child.kill("SIGTERM");
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, waitMs);
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { shell: false, stdio: "ignore", windowsHide: true });
      killer.on("error", () => {
        child.kill("SIGTERM");
        done();
      });
      killer.on("exit", (code) => {
        // taskkill fails when the process ended on its own in the meantime. Ending it directly is then harmless.
        if (code !== 0) child.kill("SIGTERM");
        done();
      });
    } catch {
      child.kill("SIGTERM");
      done();
    }
  });
}

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function findBinary(command: string): Promise<string | undefined> {
  const lookup = process.platform === "win32" ? "where.exe" : "which";
  return runCommand(process.platform === "win32" ? systemProgram(lookup) : lookup, [command], { timeoutMs: 4000 }).then((result) => {
    if (result.code !== 0) {
      return undefined;
    }

    const candidates = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return process.platform === "win32" ? selectWindowsBinaryCandidate(candidates) : candidates[0];
  });
}

export function selectWindowsBinaryCandidate(candidates: string[]): string | undefined {
  const rank = (candidate: string) => {
    const normalized = candidate.toLowerCase();
    if (normalized.endsWith(".exe")) return 0;
    if (normalized.endsWith(".com")) return 1;
    if (normalized.endsWith(".cmd")) return 2;
    if (normalized.endsWith(".bat")) return 3;
    return 4;
  };

  return candidates
    .map((candidate, index) => ({ candidate, index, rank: rank(candidate) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)[0]?.candidate;
}

export function runCommand(command: string, args: string[], options: { timeoutMs?: number; cwd?: string } = {}): Promise<CommandResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child: ChildProcessWithoutNullStreams;

    try {
      child = spawn(command, args, {
        cwd: options.cwd ?? neutralFolder(),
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

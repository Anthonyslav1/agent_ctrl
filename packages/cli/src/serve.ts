import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CliError } from "./errors.js";

export interface StartedService {
  /** The loopback address the service is listening on. */
  url: string;
  stop(): Promise<void>;
}

export interface ServiceStartOptions {
  /** The folder the command was run from. A new data folder registers it as the first project. */
  cwd: string;
  dataDir: string;
  /** Required on every request, so no other program on the machine can call the service while it runs. */
  sessionToken: string;
}

export type ServiceStarter = (options: ServiceStartOptions) => Promise<StartedService>;

/**
 * Runs the same local service the app runs, inside this command, on a free
 * loopback port. It stops when the command ends.
 */
export const startLocalService: ServiceStarter = async (options) => {
  const { createControlServer } = await import("@acs/server/src/app.js");
  const control = await createControlServer({
    cwd: options.cwd,
    port: 0,
    dataDir: options.dataDir,
    sessionToken: options.sessionToken,
  });
  await new Promise<void>((done, failed) => {
    control.server.once("error", failed);
    control.server.listen(0, control.host, done);
  });
  const address = control.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://${control.host}:${port}`,
    stop: () =>
      new Promise<void>((done) => {
        control.server.close(() => done());
        control.server.closeAllConnections();
      }),
  };
};

/** Where `--serve` keeps its data when no folder is named. Kept apart from the app's own data folder. */
export function defaultServeDataDir(env: Record<string, string | undefined>): string {
  if (env.AGENT_CONTROL_DATA_DIR) return resolve(env.AGENT_CONTROL_DATA_DIR);
  if (process.platform === "win32") {
    return join(env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "agent_ctrl-cli");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "agent_ctrl-cli");
  }
  return join(env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "agent_ctrl-cli");
}

export function newSessionSecret(): string {
  return randomBytes(32).toString("hex");
}

/**
 * The service keeps its state as one record and writes the whole record back,
 * so two services on one data folder would overwrite each other's work. This
 * lock lets one `--serve` command at a time use a folder.
 */
export function lockDataDir(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true });
  const lockPath = join(dataDir, "cli-serve.lock");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(lockPath, String(process.pid), { flag: "wx" });
      return () => rmSync(lockPath, { force: true });
    } catch {
      let holder = Number.NaN;
      try {
        holder = Number(readFileSync(lockPath, "utf8").trim());
      } catch {
        // The lock went away between the two calls. Try again.
      }
      if (isRunning(holder)) {
        throw new CliError(
          "Another agent-ctrl command is already running a service on this data folder.",
          "Wait for it to finish, or name a different folder with --data-dir. If no other command is running, delete cli-serve.lock in that folder.",
          "DATA_DIR_IN_USE",
        );
      }
      // The command that wrote the lock is gone, so the lock is stale.
      rmSync(lockPath, { force: true });
    }
  }
  throw new CliError("The data folder could not be locked.", "Check that the folder can be written to.", "DATA_DIR_LOCK_FAILED");
}

function isRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

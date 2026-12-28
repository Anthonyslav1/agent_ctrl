import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterStatus, AgentKind, AppState } from "@acs/shared";
import { createControlServer } from "@acs/server/src/app.js";
import { runCli } from "../cli.js";
import type { ServiceStarter } from "../serve.js";

export interface TestService {
  url: string;
  /** The folder the service was started in. A new data folder registers it as the first project. */
  cwd: string;
  close(): Promise<void>;
  state(): Promise<AppState>;
  post(path: string, body?: unknown): Promise<Response>;
}

/**
 * A service that never reaches a provider: fixed agent statuses, provider
 * probes off, connected agents off, a throwaway data folder, and a policy path
 * that does not exist so a policy on the machine running the tests is ignored.
 */
export async function startTestService(options: { sessionToken?: string; cwd?: string; dataDir?: string } = {}): Promise<TestService> {
  const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), "agent-ctrl-cli-project-"));
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "agent-ctrl-cli-data-"));
  const control = await createControlServer({
    cwd,
    port: 0,
    dataDir,
    policyPath: join(dataDir, "no-policy.json"),
    adapterStatuses: deterministicStatuses(),
    sessionToken: options.sessionToken,
  });
  await new Promise<void>((done) => control.server.listen(0, control.host, done));
  const address = control.server.address();
  const url = `http://${control.host}:${typeof address === "object" && address ? address.port : 0}`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options.sessionToken ? { "x-agent-ctrl-token": options.sessionToken } : {}),
  };
  return {
    url,
    cwd,
    close: () =>
      new Promise<void>((done) => {
        control.server.close(() => done());
        control.server.closeAllConnections();
      }),
    state: async () => (await (await fetch(`${url}/api/state`, { headers })).json()) as AppState,
    post: (path, body) => fetch(`${url}${path}`, { method: "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) }),
  };
}

/** Starts the deterministic service where `--serve` would start the real one. */
export function testServiceStarter(started: TestService[] = []): ServiceStarter {
  return async ({ cwd, dataDir, sessionToken }) => {
    const service = await startTestService({ cwd, dataDir, sessionToken });
    started.push(service);
    return { url: service.url, stop: () => service.close() };
  };
}

export interface RunOptions {
  /** What the person types, in order. Giving any makes the run interactive. */
  answers?: string[];
  env?: Record<string, string | undefined>;
  cwd?: string;
  signal?: AbortSignal;
  startService?: ServiceStarter;
  /** Called with each line as it is printed. */
  onOutput?: (line: string) => void;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Every question the CLI asked. */
  questions: string[];
  json<T = unknown>(): T;
}

/** Runs one CLI command with a stand-in terminal. Confirmations come from `answers`, never from real input. */
export async function run(service: { url: string } | undefined, args: string[], options: RunOptions = {}): Promise<RunResult> {
  const out: string[] = [];
  const err: string[] = [];
  const questions: string[] = [];
  const answers = options.answers ? [...options.answers] : undefined;
  const code = await runCli(service ? [...args, "--url", service.url] : args, {
    out: (line) => {
      out.push(line);
      options.onOutput?.(line);
    },
    err: (line) => {
      err.push(line);
      options.onOutput?.(line);
    },
    prompt: answers
      ? async (question) => {
          questions.push(question);
          const answer = answers.shift();
          if (answer === undefined) throw new Error(`The CLI asked a question the test did not expect: ${question}`);
          return answer;
        }
      : undefined,
    env: options.env ?? {},
    cwd: options.cwd ?? tmpdir(),
    signal: options.signal,
    startService: options.startService,
  });
  return {
    code,
    stdout: out.join("\n"),
    stderr: err.join("\n"),
    questions,
    json: <T>() => JSON.parse(out.join("\n")) as T,
  };
}

export async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error("The expected state was not reached in time.");
    await new Promise((done) => setTimeout(done, 50));
  }
}

function deterministicStatuses(): AdapterStatus[] {
  const checkedAt = new Date().toISOString();
  const labels: Record<AgentKind, string> = {
    codex: "Codex",
    claude: "Claude Code",
    antigravity: "Antigravity",
    ollama: "Ollama",
  };
  return (Object.keys(labels) as AgentKind[]).map((adapterId) => ({
    id: adapterId,
    label: labels[adapterId],
    health: adapterId === "codex" || adapterId === "antigravity" ? "ready" : adapterId === "claude" ? "disabled" : "missing",
    installed: adapterId !== "ollama",
    authStatus: adapterId === "claude" ? "unauthenticated" : "authenticated",
    executionMode: adapterId === "antigravity" ? "managed_read_only" : adapterId === "claude" ? "disabled" : "managed",
    capabilities: {
      startSession: true,
      resumeSession: true,
      streamEvents: true,
      interrupt: true,
      semanticControl: true,
      desktopObservation: false,
      approvalGatedMutation: adapterId !== "antigravity",
    },
    limits: {
      adapterId,
      label: labels[adapterId],
      source: "unavailable",
      level: "unknown",
      message: "Provider usage is unavailable in deterministic tests.",
      thresholdPercent: 50,
      lastCheckedAt: checkedAt,
    },
    lastCheckedAt: checkedAt,
  }));
}

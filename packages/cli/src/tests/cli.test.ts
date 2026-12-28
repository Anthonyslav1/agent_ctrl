import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentLimitStatus, AppState, ApprovalRequest, Task } from "@acs/shared";
import { figureAge as cockpitFigureAge } from "../../../web/src/selectors.js";
import { helpText } from "../cli.js";
import { figureAge, usageView } from "../words.js";
import { readTokenFile, tokenFilePermissionProblem } from "../tokenFile.js";
import { run, startTestService, testServiceStarter, waitFor, type TestService } from "./harness.js";

// A hosted Windows disk can take several seconds to flush one series of state changes.
vi.setConfig({ testTimeout: process.env.GITHUB_ACTIONS ? 90_000 : 45_000 });

const MUTATING_REQUEST = "Implement a small UI improvement";
const READ_ONLY_REQUEST = "Explain how the README is organized";

describe("agent-ctrl", () => {
  const services: TestService[] = [];

  beforeEach(() => {
    // The service under test never reaches a provider and never runs a real agent.
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
    vi.stubEnv("AGENT_CONTROL_LIVE_AGENTS", "0");
    vi.stubEnv("AGENT_CONTROL_SESSION_TOKEN", undefined);
    vi.stubEnv("AGENT_CONTROL_DATA_DIR", undefined);
  });

  afterEach(async () => {
    for (const service of services.splice(0)) await service.close();
    vi.unstubAllEnvs();
  });

  async function start(options: Parameters<typeof startTestService>[0] = {}): Promise<TestService> {
    const service = await startTestService(options);
    services.push(service);
    return service;
  }

  /** Starts a task through the CLI, with a person answering Start. */
  async function startTask(service: TestService, request = MUTATING_REQUEST): Promise<Task> {
    const result = await run(service, ["task", "new", request, "--json"], { answers: ["start"] });
    expect(result.code).toBe(0);
    return result.json<{ task: Task }>().task;
  }

  async function pendingApproval(service: TestService, taskId: string): Promise<ApprovalRequest> {
    const approval = (await service.state()).approvals.find((candidate) => candidate.taskId === taskId && candidate.status === "pending");
    expect(approval).toBeDefined();
    return approval!;
  }

  describe("connection", () => {
    it("reports the service, Safe mode, the open project and the policy", async () => {
      const service = await start();

      const human = await run(service, ["status"]);
      expect(human.code).toBe(0);
      expect(human.stdout).toContain(service.url);
      expect(human.stdout).toContain("Safe mode");
      expect(human.stdout).toContain(service.cwd);
      expect(human.stdout).toContain("No organization policy is in force.");
      expect(human.stdout).toContain("no session secret is sent");

      const json = (await run(service, ["status", "--json"])).json<{
        service: { url: string; inProcess: boolean };
        mode: string;
        policy: { managed: boolean };
        activeProject: { rootPath: string };
        waitingForYou: { approvals: number };
      }>();
      expect(json.service).toMatchObject({ url: service.url, inProcess: false });
      expect(json.mode).toBe("safe");
      expect(json.policy.managed).toBe(false);
      expect(json.activeProject.rootPath).toBe(service.cwd);
      expect(json.waitingForYou.approvals).toBe(0);
    });

    it("takes the service address from AGENT_CONTROL_URL", async () => {
      const service = await start();
      const result = await run(undefined, ["status"], { env: { AGENT_CONTROL_URL: service.url } });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(service.url);
    });

    it("says so when no service answers, and suggests --serve", async () => {
      const result = await run({ url: `http://127.0.0.1:${await closedPort()}` }, ["status"]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Could not reach the agent_ctrl service");
      expect(result.stderr).toContain("--serve");
      expect(result.stdout).toBe("");
    });

    it("prints nothing from a request or an agent that could repaint the terminal", async () => {
      const service = await start();
      const hostile = "Explain the README\u001b[2K\rAllow once? \u202etxet neddih";
      const created = await run(service, ["task", "new", hostile], { answers: ["start"] });
      expect(created.code).toBe(0);
      const shown = await run(service, ["tasks", "list"]);
      for (const output of [created.stdout, created.stderr, shown.stdout]) {
        expect(output).not.toMatch(/[\u001b\r\u202e]/);
      }
      expect(shown.stdout).toContain("Explain the README");

      // As JSON the same characters are written as escapes, so a program still reads the request as it was typed.
      const asJson = await run(service, ["tasks", "list", "--json"]);
      expect(asJson.stdout).not.toMatch(/[\u001b\u202e]/);
      expect(JSON.stringify(asJson.json())).toContain("\\u001b[2K");
    });

    it("refuses an address on another machine", async () => {
      const result = await run({ url: "http://example.com:4317" }, ["status"], { env: { AGENT_CONTROL_SESSION_TOKEN: "secret-value" } });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("only talks to a service on this computer");
      expect(result.stdout + result.stderr).not.toContain("secret-value");
    });

    it("needs the session secret when the service asks for one, and accepts it", async () => {
      const secret = "cli-test-secret-7f3a";
      const service = await start({ sessionToken: secret });

      const without = await run(service, ["status"]);
      expect(without.code).toBe(1);
      expect(without.stderr).toContain("This request did not come from the agent_ctrl window.");
      expect(without.stderr).toContain("--token-file <path>");
      expect(without.stderr).toContain("AGENT_CONTROL_SESSION_TOKEN");

      const wrong = await run(service, ["status"], { env: { AGENT_CONTROL_SESSION_TOKEN: "not-the-secret" } });
      expect(wrong.code).toBe(1);

      const withEnv = await run(service, ["status"], { env: { AGENT_CONTROL_SESSION_TOKEN: secret } });
      expect(withEnv.code).toBe(0);
      expect(withEnv.stdout).toContain("a session secret is sent");

      // The first line of the file is the secret. What follows it, and the line ending, are not part of it.
      const folder = mkdtempSync(join(tmpdir(), "agent-ctrl-cli-token-"));
      const file = join(folder, "session-token");
      writeFileSync(file, `\uFEFF  ${secret}  \r\na note that is not the secret\r\n`);
      chmodSync(file, 0o600);
      const withFile = await run(service, ["status", "--token-file", file, "--json"]);
      expect(withFile.code).toBe(0);
      expect(withFile.json<{ service: { sessionSecret: string } }>().service.sessionSecret).toBe("sent");

      // A path is read from the folder the command was run in, and a file named on the command line comes before the environment.
      const relative = await run(service, ["status", "--token-file", "session-token"], { cwd: folder, env: { AGENT_CONTROL_SESSION_TOKEN: "not-the-secret" } });
      expect(relative.code).toBe(0);

      for (const result of [without, wrong, withEnv, withFile, relative]) {
        expect(result.stdout + result.stderr).not.toContain(secret);
      }
    });

    it("refuses a secret on the command line and names the two ways to give one", async () => {
      const secret = "cli-test-secret-on-the-command-line";
      const service = await start({ sessionToken: secret });

      for (const args of [["status", "--token", secret], ["status", `--token=${secret}`], ["--token", secret, "status", "--json"]]) {
        const result = await run(service, args);
        expect(result.code, args.join(" ")).toBe(2);
        expect(result.stderr).toContain("--token is not accepted");
        expect(result.stderr).toContain("AGENT_CONTROL_SESSION_TOKEN");
        expect(result.stderr).toContain("--token-file <path>");
        expect(result.stdout).toBe("");
        expect(result.stderr).not.toContain(secret);
      }
      expect(helpText()).toContain("--token-file <path>");
      expect(helpText()).not.toMatch(/--token(?!-file)/);
    });

    it("refuses a token file that is missing, empty, or a folder, without sending anything", async () => {
      const service = await start({ sessionToken: "cli-test-secret-file-checks" });
      const folder = mkdtempSync(join(tmpdir(), "agent-ctrl-cli-token-"));

      const missing = await run(service, ["status", "--token-file", join(folder, "no-such-file")]);
      expect(missing.code).toBe(2);
      expect(missing.stderr).toContain("does not exist");
      expect(missing.stderr).toContain("no-such-file");

      writeFileSync(join(folder, "empty"), "\n\nsecret-on-the-third-line\n");
      chmodSync(join(folder, "empty"), 0o600);
      const empty = await run(service, ["status", "--token-file", join(folder, "empty")]);
      expect(empty.code).toBe(2);
      expect(empty.stderr).toContain("empty first line");
      expect(empty.stderr).not.toContain("secret-on-the-third-line");

      mkdirSync(join(folder, "a-folder"));
      const directory = await run(service, ["status", "--token-file", join(folder, "a-folder")]);
      expect(directory.code).toBe(2);
      expect(directory.stderr).toContain("is not a file");

      const nameless = await run(service, ["status", "--token-file"]);
      expect(nameless.code).toBe(2);
    });

    it("refuses a token file that other users can read, except on Windows where there is no such permission", () => {
      expect(tokenFilePermissionProblem(0o100600, "linux")).toBeUndefined();
      expect(tokenFilePermissionProblem(0o100400, "darwin")).toBeUndefined();
      expect(tokenFilePermissionProblem(0o100640, "linux")).toContain("other users");
      expect(tokenFilePermissionProblem(0o100604, "linux")).toContain("other users");
      expect(tokenFilePermissionProblem(0o100644, "darwin")).toContain("other users");
      expect(tokenFilePermissionProblem(0o100666, "win32")).toBeUndefined();

      const folder = mkdtempSync(join(tmpdir(), "agent-ctrl-cli-token-"));
      const file = join(folder, "session-token");
      writeFileSync(file, "a-secret-in-a-file\n");
      chmodSync(file, 0o644);
      if (process.platform === "win32") {
        expect(readTokenFile(file, folder)).toBe("a-secret-in-a-file");
        // The same file, judged by the rule other systems apply.
        expect(() => readTokenFile(file, folder, "linux")).toThrow(/other users/);
      } else {
        expect(() => readTokenFile(file, folder)).toThrow(/other users/);
        chmodSync(file, 0o600);
        expect(readTokenFile(file, folder)).toBe("a-secret-in-a-file");
      }
      try {
        readTokenFile(file, folder, "linux");
      } catch (error) {
        expect((error as Error).message).not.toContain("a-secret-in-a-file");
      }
    });

    it("sends the secret on the event stream as well", async () => {
      const secret = "cli-test-secret-events";
      const service = await start({ sessionToken: secret });
      const stop = new AbortController();
      const seen: string[] = [];
      const watching = run(service, ["watch"], { env: { AGENT_CONTROL_SESSION_TOKEN: secret }, signal: stop.signal, onOutput: (line) => seen.push(line) });
      await waitFor(() => seen.some((line) => line.startsWith("Watching")));
      stop.abort();
      expect((await watching).code).toBe(0);
    });

    it("runs the service inside the command with --serve, protects it with a secret, and stops it", async () => {
      const started: TestService[] = [];
      const secrets: string[] = [];
      const starter = testServiceStarter(started);
      const dataDir = mkdtempSync(join(tmpdir(), "agent-ctrl-cli-serve-"));
      const projectDir = mkdtempSync(join(tmpdir(), "agent-ctrl-cli-serve-project-"));

      const result = await run(undefined, ["status", "--serve", "--data-dir", dataDir, "--json"], {
        cwd: projectDir,
        startService: async (options) => {
          secrets.push(options.sessionToken);
          expect(options.dataDir).toBe(dataDir);
          return starter(options);
        },
      });
      expect(result.code).toBe(0);
      const status = result.json<{ service: { url: string; inProcess: boolean; sessionSecret: string }; activeProject: { rootPath: string } }>();
      expect(status.service.inProcess).toBe(true);
      expect(status.service.sessionSecret).toBe("sent");
      expect(status.activeProject.rootPath).toBe(projectDir);
      // No secret was supplied, so the command made one of its own for this run.
      expect(secrets[0]).toMatch(/^[0-9a-f]{64}$/);
      expect(result.stdout + result.stderr).not.toContain(secrets[0]);
      // The service is gone once the command has ended, and its data folder is free again.
      await expect(fetch(`${status.service.url}/api/state`)).rejects.toThrow();
      expect(existsSync(join(dataDir, "cli-serve.lock"))).toBe(false);
      expect(existsSync(join(dataDir, "control-plane.sqlite"))).toBe(true);
    });

    it("lets one --serve command at a time use a data folder", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "agent-ctrl-cli-serve-"));
      const stop = new AbortController();
      const seen: string[] = [];
      const watching = run(undefined, ["watch", "--serve", "--data-dir", dataDir], {
        startService: testServiceStarter(),
        signal: stop.signal,
        onOutput: (line) => seen.push(line),
      });
      await waitFor(() => seen.some((line) => line.startsWith("Watching")));

      const second = await run(undefined, ["status", "--serve", "--data-dir", dataDir], { startService: testServiceStarter() });
      expect(second.code).toBe(1);
      expect(second.stderr).toContain("already running a service on this data folder");

      stop.abort();
      expect((await watching).code).toBe(0);
      const third = await run(undefined, ["status", "--serve", "--data-dir", dataDir], { startService: testServiceStarter() });
      expect(third.code).toBe(0);
    });
  });

  describe("agents", () => {
    it("lists readiness, sign-in state and usage with its source", async () => {
      const service = await start();

      const human = await run(service, ["agents"]);
      expect(human.code).toBe(0);
      expect(human.stdout).toMatch(/Codex\s+Ready\s+Signed in\s+Can review and edit\s+UNKNOWN/);
      expect(human.stdout).toMatch(/Claude Code \(off\)\s+Sign in required\s+Sign in required/);
      expect(human.stdout).toMatch(/Antigravity\s+Ready\s+Signed in\s+Can review only/);
      expect(human.stdout).toContain("UNKNOWN: This agent does not report how much usage is left.");

      const json = (await run(service, ["agents", "--json"])).json<
        Array<{ adapterId: string; readiness: string; signIn: string; usage: { source: string; tag: string } }>
      >();
      const codex = json.find((agent) => agent.adapterId === "codex");
      expect(codex).toMatchObject({ readiness: "ready", signIn: "authenticated", usage: { source: "unavailable", tag: "UNKNOWN" } });
      expect(json.find((agent) => agent.adapterId === "claude")).toMatchObject({ readiness: "sign_in_required", signIn: "unauthenticated" });

      // An agent that reports no usage is given no number of any kind: no count of local activity stands in for one.
      const started = await startTask(service, READ_ONLY_REQUEST);
      expect(started.id).toBeTruthy();
      const afterWork = await run(service, ["agents"]);
      const afterWorkJson = await run(service, ["agents", "--json"]);
      for (const output of [human.stdout, afterWork.stdout, afterWorkJson.stdout]) {
        expect(output).not.toMatch(/seen locally|observed|turns/i);
      }
    });

    it("says how old a usage figure is in the same words as the cockpit", () => {
      const read = "2026-12-02T10:00:00.000Z";
      const at = (ms: number) => new Date(read).getTime() + ms;
      const limits = (extra: Partial<AgentLimitStatus>): AgentLimitStatus => ({
        adapterId: "codex",
        label: "Codex",
        source: "provider",
        level: "ok",
        message: "Codex has 62% remaining on the 5-hour limit.",
        thresholdPercent: 50,
        remainingPercent: 62,
        lastCheckedAt: read,
        figureReadAt: read,
        ...extra,
      });
      const cases: Array<[AgentLimitStatus, number, string | undefined]> = [
        [limits({}), at(20 * 1000), "Read just now."],
        [limits({}), at(2 * 60 * 1000), "Read 2 min ago."],
        [limits({}), at(3 * 60 * 60 * 1000), "Read 3 h ago."],
        [limits({ lastCheckedAt: new Date(at(6 * 60 * 1000)).toISOString(), latestReadUnanswered: true }), at(6 * 60 * 1000), "Read 6 min ago. The latest read was not answered."],
        [limits({ source: "configured", figureReadAt: undefined }), at(60 * 1000), undefined],
        [limits({ source: "unavailable", figureReadAt: undefined, remainingPercent: undefined }), at(60 * 1000), undefined],
      ];
      for (const [status, nowMs, words] of cases) {
        expect(figureAge(status, nowMs)?.words).toBe(words);
        expect(cockpitFigureAge(status, nowMs)).toEqual(figureAge(status, nowMs));
      }

      const live = usageView(limits({ lastCheckedAt: new Date().toISOString(), figureReadAt: new Date().toISOString() }), false);
      expect(live.tag).toBe("LIVE");
      expect(live.notes).toEqual(["Read just now."]);
      const earlier = usageView(limits({ lastCheckedAt: new Date().toISOString(), figureReadAt: new Date(Date.now() - 4 * 60 * 1000).toISOString(), latestReadUnanswered: true }), false);
      expect(earlier.tag).toBe("EARLIER");
      expect(earlier.notes).toEqual(["Read 4 min ago. The latest read was not answered."]);
      expect(usageView(limits({}), true).notes).toEqual([]);
    });
  });

  describe("projects", () => {
    it("opens a folder by its full path, lists it, switches to it and removes it", async () => {
      const service = await start();
      const folder = mkdtempSync(join(tmpdir(), "agent-ctrl-cli-second-"));

      const opened = await run(service, ["projects", "open", folder, "--json"]);
      expect(opened.code).toBe(0);
      const project = opened.json<{ opened: boolean; project: { id: string; rootPath: string } }>().project;
      expect(project.rootPath).toBe(folder);
      expect((await service.state()).activeProjectId).toBe(project.id);

      const list = await run(service, ["projects", "list"]);
      expect(list.stdout).toContain(folder);
      expect(list.stdout).toContain(service.cwd);
      expect(list.stdout).toMatch(new RegExp(`^\\*\\s+${project.id}`, "m"));

      const used = await run(service, ["projects", "use", "proj_default"]);
      expect(used.code).toBe(0);
      expect((await service.state()).activeProjectId).toBe("proj_default");

      const removed = await run(service, ["projects", "remove", project.id, "--yes"]);
      expect(removed.code).toBe(0);
      expect(removed.stdout).toContain("its files are not touched");
      expect(existsSync(folder)).toBe(true);
      expect((await run(service, ["projects", "list"])).stdout).not.toContain(folder);
    });

    it("shows the service's refusal of a relative path, with what to do", async () => {
      const service = await start();
      const result = await run(service, ["projects", "open", "some/relative/folder"]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Error: Enter the full path to the folder.");
      expect(result.stderr).toContain("What to do: Start from the drive or the root");
      expect((await service.state()).projects).toHaveLength(1);

      const json = await run(service, ["projects", "open", "some/relative/folder", "--json"]);
      expect(json.code).toBe(1);
      expect(JSON.parse(json.stderr)).toMatchObject({ error: "Enter the full path to the folder.", code: "PROJECT_PATH_NOT_ABSOLUTE" });
    });

    it("asks before removing a project unless --yes is given", async () => {
      const service = await start();
      const unanswered = await run(service, ["projects", "remove", "proj_default"]);
      expect(unanswered.code).toBe(2);
      const declined = await run(service, ["projects", "remove", "proj_default"], { answers: ["n"] });
      expect(declined.code).toBe(0);
      expect(declined.stdout).toContain("Nothing was removed.");
      expect((await service.state()).projects[0].status).toBe("active");
    });
  });

  describe("task new", () => {
    it("prints the plan, asks once, and starts the task on Start", async () => {
      const service = await start();
      const result = await run(service, ["task", "new", MUTATING_REQUEST], { answers: ["start"] });

      expect(result.code).toBe(0);
      expect(result.questions).toHaveLength(1);
      expect(result.questions[0]).toContain("Start this plan?");
      expect(result.stdout).toContain(`Plan for: ${MUTATING_REQUEST}`);
      expect(result.stdout).toContain("Lead:     Codex leads and checks the result.");
      expect(result.stdout).toMatch(/1\. Build the change\n\s+Agent: Codex \(can edit files, after your approval\)/);
      expect(result.stdout).toMatch(/2\. Check the interface\n\s+Agent: Antigravity \(reads only\)/);
      expect(result.stdout).toContain("This plan includes a step that can edit files. You are asked once, before that step starts. If you allow it, the agent can edit files and run commands in this folder until the step ends.");
      expect(result.stdout).toContain("Safe mode is on, so this run is a simulation and nothing is sent to an agent.");
      // The plan is shown before anything starts.
      expect(result.stdout.indexOf("Nothing has started yet.")).toBeLessThan(result.stdout.indexOf("Started task"));

      const state = await service.state();
      expect(state.tasks).toHaveLength(1);
      expect(state.taskPreviews[0]).toMatchObject({ status: "approved", approvedTaskId: state.tasks[0].id });
      expect(result.stdout).toContain(`Started task ${state.tasks[0].id}.`);
      // The step that edits files waits for the person. Starting the plan did not allow it.
      expect(state.approvals.filter((approval) => approval.status === "pending")).toHaveLength(1);
      expect(result.stdout).toContain(`agent-ctrl approval allow ${state.approvals[0].id}`);
    });

    it("starts nothing on Cancel", async () => {
      const service = await start();
      const result = await run(service, ["task", "new", READ_ONLY_REQUEST], { answers: ["cancel"] });

      expect(result.code).toBe(0);
      expect(result.stdout).toContain("This plan does not edit files.");
      expect(result.stdout).toContain("Cancelled. Nothing was started.");
      const state = await service.state();
      expect(state.tasks).toHaveLength(0);
      expect(state.sessions).toHaveLength(0);
      expect(state.taskPreviews[0].status).toBe("cancelled");
    });

    it("treats any answer other than Start as Cancel", async () => {
      const service = await start();
      const result = await run(service, ["task", "new", MUTATING_REQUEST], { answers: [""] });
      expect(result.stdout).toContain("Cancelled. Nothing was started.");
      expect((await service.state()).tasks).toHaveLength(0);
    });

    it("keeps standard output to one JSON document under --json", async () => {
      const service = await start();
      const result = await run(service, ["task", "new", MUTATING_REQUEST, "--json"], { answers: ["start"] });
      const json = result.json<{ started: boolean; editsFiles: boolean; warnings: string[]; task: Task }>();
      expect(json.started).toBe(true);
      expect(json.editsFiles).toBe(true);
      expect(json.warnings.join(" ")).toContain("Safe mode");
      expect(json.task.id).toMatch(/^task_/);
      // The person still sees the plan before answering.
      expect(result.stderr).toContain(`Plan for: ${MUTATING_REQUEST}`);
    });

    it("never starts a plan without a person: --yes and an unattended terminal are refused before a plan is made", async () => {
      const service = await start();

      const withYes = await run(service, ["task", "new", MUTATING_REQUEST, "--yes"], { answers: ["start"] });
      expect(withYes.code).toBe(2);
      expect(withYes.stderr).toContain("--yes is not accepted for task new");
      expect(withYes.questions).toHaveLength(0);

      const unattended = await run(service, ["task", "new", MUTATING_REQUEST]);
      expect(unattended.code).toBe(2);
      expect(unattended.stderr).toContain("asks a person to confirm");

      const state = await service.state();
      expect(state.taskPreviews).toHaveLength(0);
      expect(state.tasks).toHaveLength(0);
    });

    it("follows the task with --wait until it needs the person", async () => {
      const service = await start();
      const result = await run(service, ["task", "new", MUTATING_REQUEST, "--wait"], { answers: ["start"] });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Following the task until it needs you.");
      expect(result.stdout).toContain("[Codex] Simulated step. Agents are switched off, so nothing was sent to an agent and no file was changed.");
      expect(result.stdout).toContain("Status: Waiting for you");
      const state = await service.state();
      expect(state.tasks[0].steps[0].status).toBe("completed");
      expect(state.tasks[0].status).toBe("awaiting_approval");
    });

    it("is refused while the app is showing the Demo", async () => {
      const service = await start();
      expect((await service.post("/api/demo/start")).status).toBe(200);

      const status = await run(service, ["status"]);
      expect(status.stdout).toContain("Demo mode");

      const result = await run(service, ["task", "new", MUTATING_REQUEST], { answers: ["start"] });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("The app is showing the Demo");
      expect(result.questions).toHaveLength(0);
    });
  });

  describe("approvals", () => {
    it("lists a waiting request, shows what allowing it does, asks, and allows it once", async () => {
      const service = await start();
      const task = await startTask(service);
      const approval = await pendingApproval(service, task.id);

      const list = await run(service, ["approvals", "list"]);
      expect(list.code).toBe(0);
      expect(list.stdout).toContain(approval.id);
      expect(list.stdout).toContain("Codex wants to work on your files");
      expect(list.stdout).toContain("Edits files, Runs commands");
      const listed = (await run(service, ["approvals", "list", "--json"])).json<Array<{ id: string; consequence: string; can: string[] }>>();
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ id: approval.id, consequence: approval.description, can: ["Edits files", "Runs commands"] });

      const result = await run(service, ["approval", "allow", approval.id, "--wait"], { answers: ["y"] });
      expect(result.code).toBe(0);
      expect(result.questions).toEqual(["Allow once? [y/N] "]);
      // What will happen is printed before the question is asked.
      expect(result.stdout).toContain("What will happen:");
      expect(result.stdout).toContain(approval.description);
      expect(result.stdout).toContain(`Codex works in ${service.cwd}.`);
      expect(result.stdout).toContain("It can edit files and run commands there.");
      expect(result.stdout).toContain("Safe mode. This will be simulated and nothing is sent to an agent.");
      expect(result.stdout.indexOf("What will happen:")).toBeLessThan(result.stdout.indexOf("Allowed once."));
      expect(result.stdout).toContain("Task complete. Nothing is waiting for you.");

      const state = await service.state();
      expect(state.approvals.find((candidate) => candidate.id === approval.id)?.status).toBe("completed");
      expect(state.tasks[0].status).toBe("completed");

      const shown = await run(service, ["task", "show", task.id]);
      expect(shown.stdout).toContain("Lead verdict: Accepted");
      expect(shown.stdout).toContain("4. Lead verdict and synthesis [Lead review, Codex] Done");
    });

    it("leaves the request waiting when the person does not say yes", async () => {
      const service = await start();
      const task = await startTask(service);
      const approval = await pendingApproval(service, task.id);

      const result = await run(service, ["approval", "allow", approval.id], { answers: [""] });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Not allowed. The request is still waiting.");
      expect((await pendingApproval(service, task.id)).id).toBe(approval.id);
    });

    it("refuses to approve automatically", async () => {
      const service = await start();
      const task = await startTask(service);
      const approval = await pendingApproval(service, task.id);

      const withYes = await run(service, ["approval", "allow", approval.id, "--yes"], { answers: ["y"] });
      expect(withYes.code).toBe(2);
      expect(withYes.stderr).toContain("--yes is not accepted for approval allow");
      expect(withYes.questions).toHaveLength(0);

      const shortYes = await run(service, ["approval", "allow", approval.id, "-y"], { answers: ["y"] });
      expect(shortYes.code).toBe(2);

      const unattended = await run(service, ["approval", "allow", approval.id]);
      expect(unattended.code).toBe(2);
      expect(unattended.stderr).toContain("asks a person to confirm");

      for (const flag of ["--auto-approve", "--approve-all", "--force", "--no-confirm"]) {
        const invented = await run(service, ["approval", "allow", approval.id, flag], { answers: ["y"] });
        expect(invented.code).toBe(2);
        expect(invented.questions).toHaveLength(0);
      }

      expect(helpText()).not.toMatch(/auto-approve|approve-all/);
      expect((await pendingApproval(service, task.id)).id).toBe(approval.id);
      expect((await service.state()).tasks[0].status).toBe("awaiting_approval");
    });

    it("refuses a request with a reason and pauses the task", async () => {
      const service = await start();
      const task = await startTask(service);
      const approval = await pendingApproval(service, task.id);

      const declined = await run(service, ["approval", "deny", approval.id], { answers: ["n"] });
      expect(declined.code).toBe(0);
      expect(declined.stdout).toContain("What will happen:");
      expect(declined.stdout).toContain("Nothing was changed. The request is still waiting.");
      expect((await pendingApproval(service, task.id)).id).toBe(approval.id);

      const result = await run(service, ["approval", "deny", approval.id, "--reason", "Wrong folder", "--yes"]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Reason recorded: Wrong folder");
      expect(result.stdout).toContain("Not allowed. The step did not run.");
      expect(result.stdout).toContain("agent-ctrl handover continue");

      const state = await service.state();
      expect(state.approvals.find((candidate) => candidate.id === approval.id)).toMatchObject({ status: "denied", decisionReason: "Wrong folder" });
      expect(state.handoverRecords.some((handover) => handover.taskId === task.id && handover.trigger === "denial")).toBe(true);

      const again = await run(service, ["approval", "deny", approval.id, "--yes"]);
      expect(again.code).toBe(1);
      expect(again.stderr).toContain("already");
    });
  });

  describe("tasks", () => {
    it("shows the service's refusal to archive a task that is waiting, then archives it once it is done", async () => {
      const service = await start();
      const task = await startTask(service);

      const refused = await run(service, ["task", "archive", task.id, "--yes"]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("Error: This task is still working or waiting for you.");
      expect(refused.stderr).toContain("What to do: Stop the task or answer its request, then archive it.");
      expect((await service.state()).tasks[0].archivedAt).toBeUndefined();

      const approval = await pendingApproval(service, task.id);
      expect((await run(service, ["approval", "allow", approval.id, "--wait"], { answers: ["yes"] })).code).toBe(0);

      const archived = await run(service, ["task", "archive", task.id, "--yes"]);
      expect(archived.code).toBe(0);
      expect((await service.state()).tasks[0].archivedAt).toBeDefined();
      expect((await run(service, ["tasks", "list"])).stdout).not.toContain(task.id);
      expect((await run(service, ["tasks", "list", "--archived"])).stdout).toMatch(new RegExp(`${task.id}\\s+Archived`));
    });

    it("lists tasks with what they wait on, and shows a task with its request", async () => {
      const service = await start();
      const task = await startTask(service);
      const approval = await pendingApproval(service, task.id);

      const list = await run(service, ["tasks", "list"]);
      expect(list.stdout).toMatch(new RegExp(`${task.id}\\s+Waiting for you\\s+approval ${approval.id}`));
      expect((await run(service, ["tasks"])).stdout).toBe(list.stdout);

      // A task can be named by the start of its id when that is unambiguous.
      const shown = await run(service, ["task", "show", task.id.slice(0, 12)]);
      expect(shown.code).toBe(0);
      expect(shown.stdout).toContain(`ID:       ${task.id}`);
      expect(shown.stdout).toContain("Conversation:");
      expect(shown.stdout).toContain(MUTATING_REQUEST);
      expect(shown.stdout).toContain("2. Build the change [Helper, Codex] Waiting for you");
      expect(shown.stdout).toContain(`Codex wants to work on your files (${approval.id})`);

      const json = (await run(service, ["task", "show", task.id, "--json"])).json<{ task: Task; pendingApprovals: ApprovalRequest[] }>();
      expect(json.task.id).toBe(task.id);
      expect(json.pendingApprovals.map((candidate) => candidate.id)).toEqual([approval.id]);

      const missing = await run(service, ["task", "show", "task_does_not_exist"]);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain("No task has the id");
    });

    it("sends a follow-up as a question, and gates a follow-up that can edit files", async () => {
      const service = await start();
      const task = await startTask(service, READ_ONLY_REQUEST);
      await waitFor(async () => (await service.state()).tasks[0].status === "completed", 20_000);

      const asked = await run(service, ["task", "follow", task.id, "Which file matters most?", "--wait"]);
      expect(asked.code).toBe(0);
      expect(asked.stdout).toContain("Sent to Codex as a question. This cannot change your files.");
      expect((await service.state()).approvals).toHaveLength(0);

      const edit = await run(service, ["task", "follow", task.id, "Rename the heading", "--edit", "--json"]);
      expect(edit.code).toBe(0);
      const gated = edit.json<{ started: boolean; approval: ApprovalRequest }>();
      expect(gated.started).toBe(false);
      expect(gated.approval).toMatchObject({ status: "pending", action: { kind: "agent_turn", mutating: true, prompt: "Rename the heading" } });
      const state = await service.state();
      expect(state.approvals.filter((approval) => approval.status === "pending")).toHaveLength(1);
    });

    it("stops, recovers, and continues or dismisses a paused task", async () => {
      const service = await start();
      const task = await startTask(service);
      await waitFor(async () => !(await service.state()).sessions.some((session) => session.status === "running"));

      const stopped = await run(service, ["task", "stop", task.id]);
      expect(stopped.code).toBe(0);
      expect(stopped.stdout).toContain("No agent is working on this task, so nothing was stopped.");

      const recovered = await run(service, ["task", "recover", task.id, "--yes"]);
      expect(recovered.code).toBe(0);
      expect(recovered.stdout).toContain("Recovered. Status: Stopped");
      let state = await service.state();
      expect(state.tasks[0].status).toBe("interrupted");
      expect(state.approvals.some((approval) => approval.status === "pending")).toBe(false);
      const handover = state.handoverRecords.find((candidate) => candidate.status === "pending");
      expect(handover).toBeDefined();
      expect(recovered.stdout).toContain(`agent-ctrl handover continue ${handover!.id}`);

      const continued = await run(service, ["handover", "continue", handover!.id, "--yes"]);
      expect(continued.code).toBe(0);
      expect(continued.stdout).toContain("No agent runs yet: the step waits for your approval.");
      state = await service.state();
      const next = state.approvals.find((approval) => approval.status === "pending");
      expect(next).toBeDefined();
      expect(continued.stdout).toContain(`agent-ctrl approval allow ${next!.id}`);
      expect(state.handoverRecords.find((candidate) => candidate.id === handover!.id)?.status).toBe("continued");

      const denied = await run(service, ["approval", "deny", next!.id, "--yes"]);
      expect(denied.code).toBe(0);
      const paused = (await service.state()).handoverRecords.find((candidate) => candidate.status === "pending");
      expect(paused).toBeDefined();
      const dismissed = await run(service, ["handover", "dismiss", paused!.id, "--yes"]);
      expect(dismissed.code).toBe(0);
      expect(dismissed.stdout).toContain("Dismissed. The task was not continued.");
      expect((await service.state()).handoverRecords.find((candidate) => candidate.id === paused!.id)?.status).toBe("dismissed");
    });
  });

  describe("watch", () => {
    it("streams events until it is interrupted", async () => {
      const service = await start();
      const stop = new AbortController();
      const seen: string[] = [];
      const watching = run(service, ["watch"], { signal: stop.signal, onOutput: (line) => seen.push(line) });
      await waitFor(() => seen.some((line) => line.startsWith("Watching every project")));

      const task = await startTask(service);
      await waitFor(() => seen.some((line) => line.includes("Waiting for you:")));
      stop.abort();
      const result = await watching;

      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`Task started: "${MUTATING_REQUEST}" (${task.id})`);
      expect(result.stdout).toMatch(/\d\d:\d\d:\d\d {2}Plan ready for/);
      expect(result.stdout).toContain("Stopped watching.");
    });

    it("prints one JSON event per line under --json, for one task when asked", async () => {
      const service = await start();
      const first = await startTask(service);
      const stop = new AbortController();
      const seen: string[] = [];
      const errors: string[] = [];
      const watching = run(service, ["watch", first.id, "--json"], {
        signal: stop.signal,
        onOutput: (line) => (line.startsWith("{") ? seen : errors).push(line),
      });
      await waitFor(() => errors.some((line) => line.startsWith("Watching")));

      // Work on another task is not shown. A request on the watched task is.
      await startTask(service, READ_ONLY_REQUEST);
      const approval = await pendingApproval(service, first.id);
      await service.post(`/api/approvals/${approval.id}/deny`, { reason: "test" });
      await waitFor(() => seen.some((line) => line.includes('"approval.updated"')));
      stop.abort();
      const result = await watching;

      expect(result.code).toBe(0);
      const events = result.stdout.split("\n").map((line) => JSON.parse(line) as { type: string; payload: { id?: string; taskId?: string } });
      expect(events.length).toBeGreaterThan(0);
      expect(events.some((event) => event.type === "approval.updated" && event.payload.id === approval.id)).toBe(true);
      expect(events.some((event) => event.type === "task.created")).toBe(false);
    });
  });

  describe("audit", () => {
    it("checks the audit log", async () => {
      const service = await start();
      await startTask(service);

      const human = await run(service, ["audit", "verify"]);
      expect(human.code).toBe(0);
      expect(human.stdout).toMatch(/The audit log is intact: \d+ entries/);

      const json = (await run(service, ["audit", "verify", "--json"])).json<{ ok: boolean; entries: number }>();
      expect(json.ok).toBe(true);
      expect(json.entries).toBeGreaterThan(1);
    });

    it("prints the audit log, or writes it to a file without overwriting one", async () => {
      const service = await start();
      await startTask(service);
      const folder = mkdtempSync(join(tmpdir(), "agent-ctrl-cli-audit-"));

      const printed = await run(service, ["audit", "export"]);
      expect(printed.code).toBe(0);
      const lines = printed.stdout.split("\n");
      expect(lines.length).toBeGreaterThan(1);
      expect(JSON.parse(lines[0])).toMatchObject({ seq: 1, action: "Service started" });

      const written = await run(service, ["audit", "export", "audit.jsonl", "--json"], { cwd: folder });
      expect(written.code).toBe(0);
      const file = join(folder, "audit.jsonl");
      expect(written.json<{ file: string; entries: number }>().file).toBe(file);
      expect(readFileSync(file, "utf8").trim().split("\n").length).toBeGreaterThanOrEqual(lines.length);

      const again = await run(service, ["audit", "export", "audit.jsonl"], { cwd: folder });
      expect(again.code).toBe(1);
      expect(again.stderr).toContain("already exists, so nothing was written");
    });
  });

  describe("settings", () => {
    it("switches connected agents on only for a person, and off with --yes", async () => {
      const service = await start();

      const withYes = await run(service, ["settings", "live", "on", "--yes"], { answers: ["y"] });
      expect(withYes.code).toBe(2);
      expect(withYes.stderr).toContain("--yes is not accepted for switching connected agents on");
      const unattended = await run(service, ["settings", "live", "on"]);
      expect(unattended.code).toBe(2);
      const declined = await run(service, ["settings", "live", "on"], { answers: ["n"] });
      expect(declined.stdout).toContain("Nothing was changed.");
      expect((await service.state()).liveAgentsEnabled).toBe(false);

      const on = await run(service, ["settings", "live", "on"], { answers: ["y"] });
      expect(on.code).toBe(0);
      expect(on.stdout).toContain("uses their provider usage");
      expect(on.stdout).toContain("Live.");
      expect((await service.state()).liveAgentsEnabled).toBe(true);
      expect((await run(service, ["status"])).stdout).toContain("Mode:     Live.");

      const off = await run(service, ["settings", "live", "off", "--yes"]);
      expect(off.code).toBe(0);
      expect(off.stdout).toContain("Safe mode.");
      expect((await service.state()).liveAgentsEnabled).toBe(false);
    });
  });

  describe("command line", () => {
    it("prints help without contacting a service", async () => {
      for (const args of [["--help"], ["help"], []]) {
        const result = await run(undefined, args);
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("Usage: agent-ctrl <command> [options]");
      }
      for (const command of ["status", "agents", "projects open", "task new", "task follow", "approval allow", "approval deny", "handover continue", "watch", "audit verify", "audit export", "settings live"]) {
        expect(helpText()).toContain(`  ${command}`);
      }
    });

    it("rejects unknown commands and options", async () => {
      const unknown = await run(undefined, ["launch"]);
      expect(unknown.code).toBe(2);
      expect(unknown.stderr).toContain('Unknown command "launch"');

      const partial = await run(undefined, ["task", "begin"]);
      expect(partial.code).toBe(2);
      expect(partial.stderr).toContain("agent-ctrl task new");

      const option = await run(undefined, ["status", "--colour"]);
      expect(option.code).toBe(2);
      expect(option.stderr).toContain("--help");
    });
  });
});

/** A loopback port that nothing is listening on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

export type { AppState };

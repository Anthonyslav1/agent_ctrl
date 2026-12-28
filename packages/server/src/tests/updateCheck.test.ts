import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterStatus, AgentKind, AppState } from "@acs/shared";
import { createControlServer, type ControlServerOptions } from "../app.js";
import { loadPolicy } from "../policy.js";
import { DEFAULT_UPDATE_URL, isNewerVersion, readRelease, RELEASES_PAGE, UpdateChecker } from "../updateCheck.js";

const HOUR = 60 * 60 * 1000;

/** A release feed on this computer. Every test asks this one and none asks the real address. */
class StandInFeed {
  readonly requests: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders }> = [];
  answer: { status: number; body: string } | "hang up" = { status: 200, body: JSON.stringify({ tag_name: "v0.2.0" }) };
  private server: Server | undefined;
  url = "";

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      this.requests.push({ method: request.method, url: request.url, headers: request.headers });
      if (this.answer === "hang up") {
        request.socket.destroy();
        return;
      }
      response.writeHead(this.answer.status, { "Content-Type": "application/json" });
      response.end(this.answer.body);
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    this.url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/releases/latest`;
  }

  stop(): void {
    this.server?.closeAllConnections();
    this.server?.close();
  }
}

describe("version comparison", () => {
  it("knows a later release from an equal or earlier one", () => {
    expect(isNewerVersion("0.2.0", "0.1.0")).toBe(true);
    expect(isNewerVersion("v0.1.1", "0.1.0")).toBe(true);
    expect(isNewerVersion("1.0.0", "0.9.9")).toBe(true);
    expect(isNewerVersion("0.10.0", "0.9.0")).toBe(true);
    expect(isNewerVersion("0.1.0", "0.1.0")).toBe(false);
    expect(isNewerVersion("0.0.9", "0.1.0")).toBe(false);
    expect(isNewerVersion("0.1.0", "0.1.0-beta.1")).toBe(true);
    expect(isNewerVersion("0.1.0-beta.2", "0.1.0")).toBe(false);
  });

  it("never treats text that is not a version as later", () => {
    expect(isNewerVersion("latest", "0.1.0")).toBe(false);
    expect(isNewerVersion("2", "0.1.0")).toBe(false);
    expect(isNewerVersion("9.9.9; rm -rf", "0.1.0")).toBe(false);
    expect(isNewerVersion("0.2.0", "unknown")).toBe(false);
  });
});

describe("the answer of the release feed", () => {
  it("reads the version and links only to the project's release pages", () => {
    expect(readRelease({ tag_name: "v0.2.0", html_url: `${RELEASES_PAGE}/tag/v0.2.0` }, DEFAULT_UPDATE_URL)).toEqual({ version: "0.2.0", page: `${RELEASES_PAGE}/tag/v0.2.0` });
    expect(readRelease({ tag_name: "0.2.0", html_url: "https://example.com/get-it-here" }, DEFAULT_UPDATE_URL)).toEqual({ version: "0.2.0", page: RELEASES_PAGE });
    expect(readRelease({ tag_name: "0.2.0", html_url: "javascript:alert(1)" }, DEFAULT_UPDATE_URL)?.page).toBe(RELEASES_PAGE);
    expect(readRelease({ tag_name: "0.2.0", html_url: "https://github.com/Anthonyslav1/agent_ctrl/releases.evil.example/x" }, DEFAULT_UPDATE_URL)?.page).toBe(RELEASES_PAGE);
    expect(readRelease({ tag_name: "0.2.0" }, DEFAULT_UPDATE_URL)?.page).toBe(RELEASES_PAGE);
  });

  it("accepts a page on the host of an address the organization has set", () => {
    const asked = "https://updates.example.org/agent_ctrl/latest.json";
    expect(readRelease({ version: "0.3.0", html_url: "https://updates.example.org/agent_ctrl/0.3.0" }, asked)?.page).toBe("https://updates.example.org/agent_ctrl/0.3.0");
    expect(readRelease({ version: "0.3.0", html_url: "https://elsewhere.example.org/0.3.0" }, asked)?.page).toBe(RELEASES_PAGE);
  });

  it("reads nothing from an answer in another shape", () => {
    expect(readRelease(undefined, DEFAULT_UPDATE_URL)).toBeUndefined();
    expect(readRelease("0.2.0", DEFAULT_UPDATE_URL)).toBeUndefined();
    expect(readRelease({ tag_name: 2 }, DEFAULT_UPDATE_URL)).toBeUndefined();
    expect(readRelease({ tag_name: "newest" }, DEFAULT_UPDATE_URL)).toBeUndefined();
    expect(readRelease({ message: "Not Found" }, DEFAULT_UPDATE_URL)).toBeUndefined();
  });
});

describe("the daily check for a newer version", () => {
  const servers: Array<{ close: () => void }> = [];
  const feeds: StandInFeed[] = [];

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
    for (const feed of feeds.splice(0)) feed.stop();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  async function feed(): Promise<StandInFeed> {
    const standIn = new StandInFeed();
    await standIn.start();
    feeds.push(standIn);
    return standIn;
  }

  async function service(options: Partial<ControlServerOptions> & { dataDir?: string } = {}) {
    vi.stubEnv("AGENT_CONTROL_PROVIDER_PROBES", "0");
    // The hourly look and the clock are stood in for. Requests run on real timers.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const cwd = mkdtempSync(join(tmpdir(), "acs-update-test-"));
    const dataDir = options.dataDir ?? join(cwd, "data");
    const control = await createControlServer({
      cwd,
      port: 0,
      dataDir,
      appVersion: "0.1.0",
      adapterStatuses: (["codex", "claude", "antigravity", "ollama"] as AgentKind[]).map(status),
      policyPath: join(cwd, "no-policy.json"),
      ...options,
    });
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);
    const address = control.server.address();
    const baseUrl = `http://${control.host}:${typeof address === "object" && address ? address.port : 0}`;
    const state = async () => (await (await fetch(`${baseUrl}/api/state`)).json()) as AppState;
    const post = (path: string) => fetch(`${baseUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const setting = (updateCheckEnabled: boolean) =>
      fetch(`${baseUrl}/api/settings`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ updateCheckEnabled }) });
    return { baseUrl, dataDir, state, post, setting, close: () => new Promise<void>((resolve) => control.server.close(() => resolve())) };
  }

  it("asks one address once a day, shows the newer version, and names no user or machine in the request", async () => {
    const standIn = await feed();
    standIn.answer = { status: 200, body: JSON.stringify({ tag_name: "v0.2.0", html_url: "https://example.com/elsewhere" }) };
    const { state, dataDir } = await service({ checkForUpdates: true, updateUrl: standIn.url });

    await waitFor(async () => (await state()).update !== undefined);
    const notice = (await state()).update!;
    expect(notice.latestVersion).toBe("0.2.0");
    // The feed named a page on another site. The notice links to the project's release page instead.
    expect(notice.downloadUrl).toBe(RELEASES_PAGE);

    expect(standIn.requests).toHaveLength(1);
    const request = standIn.requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url).toBe("/releases/latest");
    expect(request.headers["user-agent"]).toBe("agent_ctrl");
    for (const header of ["cookie", "authorization", "referer", "origin", "x-agent-ctrl-token", "from"]) {
      expect(request.headers[header], header).toBeUndefined();
    }
    const sent = JSON.stringify(request.headers).toLowerCase();
    expect(sent).not.toContain("0.1.0");
    expect(sent).not.toContain(dataDir.toLowerCase().replace(/\\/g, "\\\\"));

    // It is looked at once an hour and asked once a day.
    await vi.advanceTimersByTimeAsync(23 * HOUR);
    expect(standIn.requests).toHaveLength(1);
    standIn.answer = { status: 200, body: JSON.stringify({ tag_name: "v0.3.0" }) };
    await vi.advanceTimersByTimeAsync(HOUR);
    await waitFor(async () => (await state()).update?.latestVersion === "0.3.0");
    expect(standIn.requests).toHaveLength(2);
  });

  it("does not ask again after a restart on the same day, and keeps the notice", async () => {
    const standIn = await feed();
    const first = await service({ checkForUpdates: true, updateUrl: standIn.url });
    await waitFor(async () => (await first.state()).update !== undefined);
    await first.close();

    const second = await service({ checkForUpdates: true, updateUrl: standIn.url, dataDir: first.dataDir });
    expect((await second.state()).update?.latestVersion).toBe("0.2.0");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(standIn.requests).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(first.dataDir, "update-check.json"), "utf8")).latestVersion).toBe("0.2.0");
  });

  it("contacts nothing unless the program that runs the service turns the check on", async () => {
    const standIn = await feed();
    vi.stubEnv("AGENT_CONTROL_UPDATE_URL", standIn.url);
    const { state } = await service();

    await vi.advanceTimersByTimeAsync(49 * HOUR);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(standIn.requests).toHaveLength(0);
    expect((await state()).update).toBeUndefined();
  });

  it("uses the address in AGENT_CONTROL_UPDATE_URL when one is set", async () => {
    const standIn = await feed();
    vi.stubEnv("AGENT_CONTROL_UPDATE_URL", standIn.url);
    const { state } = await service({ checkForUpdates: true });

    await waitFor(async () => (await state()).update !== undefined);
    expect(standIn.requests).toHaveLength(1);
  });

  it("shows nothing when the latest release is the one that is running", async () => {
    const standIn = await feed();
    standIn.answer = { status: 200, body: JSON.stringify({ tag_name: "v0.1.0" }) };
    const { state } = await service({ checkForUpdates: true, updateUrl: standIn.url });

    await waitFor(async () => standIn.requests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await state()).update).toBeUndefined();
  });

  it.each([
    ["an error from the feed", { status: 500, body: "{}" } as const],
    ["an answer that is not JSON", { status: 200, body: "<html>sign in</html>" } as const],
    ["an answer with no version in it", { status: 200, body: JSON.stringify({ message: "Not Found" }) } as const],
    ["a connection that is dropped", "hang up" as const],
  ])("stays silent after %s, and does not ask again that day", async (_name, answer) => {
    const standIn = await feed();
    standIn.answer = answer;
    const { state } = await service({ checkForUpdates: true, updateUrl: standIn.url });

    await waitFor(async () => standIn.requests.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const after = await state();
    expect(after.update).toBeUndefined();
    expect(after.events.some((event) => event.type === "update.available")).toBe(false);
    expect(after.decisionRecords.some((decision) => /version|update/i.test(decision.title))).toBe(false);

    await vi.advanceTimersByTimeAsync(5 * HOUR);
    expect(standIn.requests).toHaveLength(1);
  });

  it("is never made while the Demo is showing, and shows no notice there", async () => {
    const standIn = await feed();
    const { state, post } = await service({ checkForUpdates: true, updateUrl: standIn.url });
    await waitFor(async () => (await state()).update !== undefined);
    expect(standIn.requests).toHaveLength(1);

    await post("/api/demo/start");
    expect((await state()).update).toBeUndefined();
    await vi.advanceTimersByTimeAsync(49 * HOUR);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(standIn.requests).toHaveLength(1);

    // Leaving the Demo makes the check that had fallen due.
    await post("/api/demo/exit");
    await waitFor(async () => standIn.requests.length === 2);
    expect((await state()).update?.latestVersion).toBe("0.2.0");
  });

  it("stops when the switch in Settings is turned off, and starts again when it is turned on", async () => {
    const standIn = await feed();
    const { state, setting } = await service({ checkForUpdates: true, updateUrl: standIn.url });
    await waitFor(async () => (await state()).update !== undefined);

    expect((await setting(false)).status).toBe(200);
    const off = await state();
    expect(off.globalSettings.updateCheckEnabled).toBe(false);
    expect(off.update).toBeUndefined();
    await vi.advanceTimersByTimeAsync(49 * HOUR);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(standIn.requests).toHaveLength(1);

    expect((await setting(true)).status).toBe(200);
    await waitFor(async () => standIn.requests.length === 2);
    expect((await state()).update?.latestVersion).toBe("0.2.0");
  });

  it("is switched off by the organization policy, and Settings cannot switch it back on", async () => {
    const standIn = await feed();
    const policyFile = join(mkdtempSync(join(tmpdir(), "acs-policy-")), "policy.json");
    writeFileSync(policyFile, JSON.stringify({ updateCheck: "blocked" }));
    const { state, setting } = await service({ checkForUpdates: true, updateUrl: standIn.url, policyPath: policyFile });

    await vi.advanceTimersByTimeAsync(49 * HOUR);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(standIn.requests).toHaveLength(0);
    const current = await state();
    expect(current.policy).toMatchObject({ managed: true, updateCheckBlocked: true, liveExecutionBlocked: false, exportsBlocked: false });
    expect(current.update).toBeUndefined();

    const refused = await setting(true);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { code: string }).code).toBe("POLICY_UPDATE_CHECK_BLOCKED");
    expect((await setting(false)).status).toBe(200);
    expect(standIn.requests).toHaveLength(0);
  });

  it("reads the policy setting strictly", () => {
    const write = (content: unknown) => {
      const file = join(mkdtempSync(join(tmpdir(), "acs-policy-")), "policy.json");
      writeFileSync(file, JSON.stringify(content));
      return loadPolicy(file).summary;
    };

    expect(write({ updateCheck: "allowed" })).toMatchObject({ managed: true, updateCheckBlocked: false });
    expect(write({ exports: "blocked" }).updateCheckBlocked).toBe(false);
    const misspelled = write({ updateCheck: "off" });
    expect(misspelled.updateCheckBlocked).toBe(true);
    expect(misspelled.issue).toContain('"updateCheck" must be "blocked" or "allowed"');
    // A setting the app does not know is read as the strictest policy, and that includes this check.
    expect(write({ telemetry: "blocked" }).updateCheckBlocked).toBe(true);
    expect(loadPolicy(join(tmpdir(), "acs-no-such-policy.json")).summary.updateCheckBlocked).toBe(false);
  });

  it("asks only an HTTPS address or one on this computer", async () => {
    const recordPath = join(mkdtempSync(join(tmpdir(), "acs-update-record-")), "update-check.json");
    for (const address of ["http://updates.example.org/latest", "ftp://127.0.0.1/latest", "not an address", "https://user:secret@example.org/latest"]) {
      const checker = new UpdateChecker({ url: address, currentVersion: "0.1.0", recordPath });
      expect(checker.due(), address).toBe(false);
      expect(await checker.checkIfDue(), address).toBe(false);
    }
    expect(new UpdateChecker({ url: "https://updates.example.org/latest", currentVersion: "0.1.0", recordPath }).due()).toBe(true);
    expect(new UpdateChecker({ url: "http://127.0.0.1:9/latest", currentVersion: "0.1.0", recordPath }).due()).toBe(true);
  });
});

function status(id: AgentKind): AdapterStatus {
  const labels: Record<AgentKind, string> = { codex: "Codex", claude: "Claude Code", antigravity: "Antigravity", ollama: "Ollama" };
  const checkedAt = new Date().toISOString();
  return {
    id,
    label: labels[id],
    health: id === "ollama" ? "missing" : "ready",
    installed: id !== "ollama",
    authStatus: "unknown",
    executionMode: id === "antigravity" ? "managed_read_only" : "managed",
    capabilities: {
      startSession: true,
      resumeSession: true,
      streamEvents: true,
      interrupt: true,
      semanticControl: true,
      desktopObservation: false,
      approvalGatedMutation: id !== "antigravity",
    },
    limits: { adapterId: id, label: labels[id], source: "unavailable", level: "unknown", message: "Not read.", thresholdPercent: 50, lastCheckedAt: checkedAt },
    lastCheckedAt: checkedAt,
  };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for condition.");
}

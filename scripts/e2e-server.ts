import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { AdapterStatus, AgentKind } from "@acs/shared";
import { createControlServer } from "../packages/server/src/app.js";

const cwd = process.cwd();
process.env.AGENT_CONTROL_PROVIDER_PROBES = "0";
process.env.AGENT_CONTROL_LIVE_AGENTS = "0";
const dataDir = mkdtempSync(resolve(tmpdir(), "agent-ctrl-e2e-"));
const port = 5173;
// A release feed on this computer stands in for the real one, so the browser tests can see the notice of
// a newer version without anything leaving the machine.
const feed = createServer((request, response) => {
  const address = feed.address();
  const feedPort = typeof address === "object" && address ? address.port : 0;
  response.writeHead(200, { "Content-Type": request.url === "/download" ? "text/plain" : "application/json" });
  response.end(request.url === "/download" ? "Stand-in download page." : JSON.stringify({ tag_name: "v9.9.9", html_url: `http://127.0.0.1:${feedPort}/download` }));
});
await new Promise<void>((ready) => feed.listen(0, "127.0.0.1", ready));
const feedAddress = feed.address();
const updateUrl = `http://127.0.0.1:${typeof feedAddress === "object" && feedAddress ? feedAddress.port : 0}/releases/latest`;
const control = await createControlServer({
  cwd,
  dataDir,
  port,
  webDistPath: resolve(cwd, "packages", "web", "dist"),
  policyPath: resolve(dataDir, "no-policy.json"),
  adapterStatuses: deterministicStatuses(),
  checkForUpdates: true,
  updateUrl,
});
control.server.listen(port, control.host, () => {
  console.log(`agent_ctrl deterministic test server listening on http://${control.host}:${port}`);
});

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
      message: "Provider usage is unavailable in deterministic browser tests.",
      thresholdPercent: 50,
      lastCheckedAt: checkedAt,
    },
    lastCheckedAt: checkedAt,
  }));
}

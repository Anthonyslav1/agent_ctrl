import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentKind, AgentSession } from "@acs/shared";
import type { AgentAdapter, AdapterRunCallbacks } from "../packages/server/src/adapters/AgentAdapter.js";
import { createAdapters } from "../packages/server/src/adapters/createAdapters.js";

const runFile = promisify(execFile);
const fixture = await mkdtemp(join(tmpdir(), "agent-ctrl-live-smoke-"));
await writeFile(join(fixture, "README.md"), "# Agent Control live smoke fixture\n", "utf8");
await runFile("git", ["init", "--quiet"], { cwd: fixture });

console.log(`Read-only fixture: ${fixture}`);
const requested = new Set(process.argv.slice(2).map((value) => value.toLowerCase()));
const adapters = createAdapters();
for (const adapter of [adapters.codex, adapters.claude, adapters.antigravity]) {
  if (requested.size && !requested.has(adapter.id)) continue;
  await smoke(adapter);
}

async function smoke(adapter: AgentAdapter): Promise<void> {
  const detected = await adapter.detect();
  if (detected.health !== "ready" && detected.health !== "degraded") {
    console.log(`${adapter.label}: skipped (${detected.health}: ${detected.details ?? "not available"})`);
    return;
  }

  const timestamp = new Date().toISOString();
  const session: AgentSession = {
    id: `smoke-${adapter.id}`,
    adapterId: adapter.id,
    title: `${adapter.label} read-only smoke`,
    status: "idle",
    transcript: [],
    messages: [],
    toolCalls: [],
    artifacts: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const output: string[] = [];
  const callbacks: AdapterRunCallbacks = {
    onEvent: (_level, message) => output.push(message),
    onMessage: (role, content) => output.push(`${role}: ${content}`),
    onArtifact: (artifact) => output.push(`artifact: ${artifact.type} ${artifact.title}`),
    onToolCall: (tool) => output.push(`tool: ${tool.name} (${tool.status})`),
    onExternalSessionId: (externalSessionId) => {
      session.externalSessionId = externalSessionId;
    },
    requestApproval: async () => false,
    onStatus: (status) => {
      session.status = status;
    },
  };

  try {
    await Promise.race([
      adapter.startSession({
        session,
        prompt: "Reply with exactly READ_ONLY_SMOKE_OK. Do not inspect files, run commands, use tools, or change anything.",
        cwd: fixture,
        mode: "read_only",
        liveAgentsEnabled: true,
        callbacks,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Read-only smoke timed out after 90 seconds.")), 90_000),
      ),
    ]);
    const responseSeen = output.some((line) => line.includes("READ_ONLY_SMOKE_OK"));
    console.log(`${adapter.label}: ${session.status}; response=${responseSeen ? "ok" : "missing"}`);
    if (!responseSeen || session.status !== "completed") {
      console.log(`${adapter.label} diagnostics:\n${output.slice(-12).join("\n") || "No provider events received."}`);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`${adapter.label}: failed (${error instanceof Error ? error.message : String(error)})`);
    console.error(`${adapter.label} diagnostics:\n${output.slice(-12).join("\n") || "No provider events received."}`);
    process.exitCode = 1;
  } finally {
    await adapter.interrupt(session.id);
    await adapter.dispose?.();
  }
}

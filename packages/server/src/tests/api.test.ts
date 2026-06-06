import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppState, ApprovalRequest, Task } from "@acs/shared";
import { createControlServer } from "../app.js";

describe("control API", () => {
  const servers: Array<{ close: () => void }> = [];

  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.close();
    }
  });

  it("creates a supervised task and approval-gates mutating work", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "acs-test-"));
    const control = await createControlServer({ cwd, port: 0 });
    await new Promise<void>((resolve) => control.server.listen(0, control.host, resolve));
    servers.push(control.server);

    const address = control.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://${control.host}:${port}`;

    const created = (await postJson(`${baseUrl}/api/tasks`, {
      prompt: "Implement a small UI improvement",
    })) as Task;
    expect(created.steps).toHaveLength(3);

    const state = (await getJson(`${baseUrl}/api/state`)) as AppState;
    const pending = state.approvals.find((approval) => approval.adapterId === "codex");

    expect(pending?.status).toBe("pending");
    expect(pending?.risks).toContain("workspace-write");

    const approved = (await postJson(`${baseUrl}/api/approvals/${pending?.id}/approve`, {})) as ApprovalRequest;
    expect(["approved", "executing", "completed"]).toContain(approved.status);

    await waitFor(async () => {
      const nextState = (await getJson(`${baseUrl}/api/state`)) as AppState;
      return nextState.approvals.find((approval) => approval.id === pending?.id)?.status === "completed";
    });
  });
});

async function getJson(url: string): Promise<unknown> {
  const response = await fetch(url);
  return response.json();
}

async function postJson(url: string, body: unknown): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return response.json();
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 75));
  }
  throw new Error("Timed out waiting for condition");
}

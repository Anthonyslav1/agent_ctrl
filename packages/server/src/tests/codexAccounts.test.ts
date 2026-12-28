import { afterEach, expect, it, vi } from "vitest";
import { CodexAppServerAdapter } from "../adapters/CodexAppServerAdapter.js";
import type { AdapterRunCallbacks } from "../adapters/AgentAdapter.js";

// Exercise the real JSONL adapter with separate local processes, including the environment at spawn.
// Only the external binary is replaced. No real login or provider access is needed.
vi.mock("node:child_process", async (original) => {
  const native = await original<typeof import("node:child_process")>();
  const standIn = String.raw`
    const home = process.env.CODEX_HOME;
    const send = payload => process.stdout.write(JSON.stringify(payload) + "\n");
    const threadId = home + "-" + process.pid;
    require("node:readline").createInterface({input:process.stdin}).on("line", line => {
      const {id, method, params} = JSON.parse(line);
      if (method === "initialized") return;
      if (method === "account/read") return send({ id, result: {account:{type:"chatgpt", email:home+"@example.invalid"}}});
      if (method === "account/rateLimits/read") return send({id, result:{rateLimits:{
        primary:{windowDurationMins:300, usedPercent:home==="second"?20:90},
        secondary:{windowDurationMins:10080, usedPercent:15}
      }}});
      if (method === "thread/start") return send({id, result:{thread:{id:threadId}}});
      if (method === "turn/start") {
        if (params.threadId !== threadId) return send({id,error:{message:"wrong account"}});
        if (params.input[0].text === "refuse") return send({id,error:{message:"usageLimitExceeded"}});
        send({id,result:{turn:{id:"turn"}}});
        if (home === "primary") setTimeout(()=>send({method:"account/rateLimits/updated",params:{
          rateLimits:{secondary:{windowDurationMins:10080,usedPercent:90}}
        }}),10);
        setTimeout(()=>send({method:"turn/completed",params:{threadId,turn:{id:"turn",status:"completed"}}}),30);
        return;
      }
      send({id,result:{}});
    });
  `;
  return { ...native, spawn: (command: string, args: string[], options: import("node:child_process").SpawnOptions) => {
    if (command !== process.execPath || args[0] !== "app-server") throw new Error("Unexpected launch");
    return native.spawn(process.execPath, ["-e", standIn], options);
  } };
});

afterEach(() => vi.unstubAllEnvs());

it("reads and runs in separate Codex homes, verifies identity before a turn and handles a direct refusal", async () => {
  vi.stubEnv("AGENT_CONTROL_CODEX_BINARY", process.execPath);
  vi.stubEnv("AGENT_CONTROL_CODEX_RPC_TIMEOUT_MS", "15000");
  vi.stubEnv("CODEX_HOME", "primary");
  const one = new CodexAppServerAdapter();
  const two = new CodexAppServerAdapter("second");
  try {
    const [a, b] = await Promise.all([one.inspectAccount(), two.inspectAccount()]);
    expect(a.signal?.remainingPercent).toBe(10);
    expect(b.signal?.remainingPercent).toBe(80);
    expect(a.identity).not.toEqual(b.identity);
    expect(JSON.stringify([a, b])).not.toContain("@example.invalid");
    const callbacks: AdapterRunCallbacks = { onEvent: vi.fn(), onMessage: vi.fn(), onToolCall: vi.fn(),
      onArtifact: vi.fn(), onExternalSessionId: vi.fn(), requestApproval: async () => false, onStatus: vi.fn() };
    const turn = (client: CodexAppServerAdapter, prompt: string) => client.startSession({
      session: { id: prompt, adapterId: "codex", title: prompt, status: "running", transcript: [], createdAt: "", updatedAt: "" },
      mode: "read_only", prompt, cwd: process.cwd(), callbacks, liveAgentsEnabled: true,
    });
    const onReserve = vi.fn();
    one.onReserve = onReserve;
    one.expectedIdentity = a.identity;
    two.expectedIdentity = a.identity;
    await expect(turn(two, "wrong-login")).rejects.toThrow("sign-in changed");
    expect(callbacks.onExternalSessionId).not.toHaveBeenCalled();
    two.expectedIdentity = b.identity;
    await Promise.all([turn(one, "first"), turn(two, "second")]);
    expect(callbacks.onExternalSessionId).toHaveBeenCalledWith(expect.stringMatching(/^primary-/));
    expect(callbacks.onExternalSessionId).toHaveBeenCalledWith(expect.stringMatching(/^second-/));
    expect(onReserve).toHaveBeenCalledOnce();
    await turn(two, "refuse");
    expect(callbacks.onEvent).toHaveBeenCalledWith("error", "Usage limit exceeded");
    expect(callbacks.onStatus).toHaveBeenLastCalledWith("failed");
    expect(process.env.CODEX_HOME).toBe("primary");
  } finally {
    await Promise.all([one.dispose(), two.dispose()]);
  }
}, 30000);

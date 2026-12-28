import { describe, expect, it } from "vitest";
import type { AgentMessage, SessionEvent } from "@acs/shared";
import { extractDecisionLines, readLeadVerdict, readVerdictKind, summarizeSession, usageLimitFailure } from "../app.js";

function event(message: string, level: SessionEvent["level"] = "info"): SessionEvent {
  return { id: `evt_${message.length}`, sessionId: "ses_1", adapterId: "codex", level, message, createdAt: "2026-01-01T00:00:00.000Z" };
}

function reply(content: string): AgentMessage {
  return { id: `msg_${content.length}`, sessionId: "ses_1", adapterId: "codex", role: "assistant", content, createdAt: "2026-01-01T00:00:01.000Z" };
}

describe("reading what the Lead decided", () => {
  // Taken from a real Codex turn: the decision is in the reply, and the activity log holds only runtime lines.
  const realLeadSession = {
    title: "Lead verdict and synthesis",
    status: "completed" as const,
    transcript: [event("Codex app-server turn started."), event("Turn completed.", "success")],
    messages: [
      reply("DECISION: ask_human — Please provide the fixture or Worker 1's assessment, since the handover records completion but includes neither.\nHANDOVER: Paste the fixture here so I can assess it in one sentence."),
    ],
  };

  it("finds a decision written in the agent's reply", () => {
    const lines = extractDecisionLines(realLeadSession);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("ask_human");
    expect(readVerdictKind(`${lines.at(-1)}\n${summarizeSession(realLeadSession)}`)).toBe("ask_human");
  });

  it("uses the agent's reply as the summary of its work, not a runtime line", () => {
    expect(summarizeSession(realLeadSession)).toContain("Please provide the fixture");
    expect(summarizeSession(realLeadSession)).not.toBe("Turn completed.");
  });

  it("still reads decisions and summaries from the activity log when there is no reply", () => {
    const session = {
      title: "Worker analysis pass",
      status: "completed" as const,
      transcript: [event("DECISION: request_worker_pass because the check was skipped", "stdout"), event("Finished.", "stdout")],
      messages: [],
    };
    expect(extractDecisionLines(session)).toEqual(["request_worker_pass because the check was skipped"]);
    expect(readVerdictKind(extractDecisionLines(session).at(-1) ?? "")).toBe("request_worker_pass");
    expect(summarizeSession(session)).toBe("Finished.");
  });

  it("treats a plain acceptance as accepted", () => {
    const session = { ...realLeadSession, messages: [reply("DECISION: accept. The worker's assessment is sound.")] };
    expect(readVerdictKind(extractDecisionLines(session).at(-1) ?? "")).toBe("accept");
  });
});

describe("recognizing a turn that stopped on a usage limit", () => {
  it("reads the limit and the retry time from a real Codex failure", () => {
    // The error line Codex produced when its usage ran out part way through an editing turn.
    const line = '{"error":{"message":"You\u2019ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 29th, 2026 8:35 PM.","codexErrorInfo":"usageLimitExceeded","additionalDetails":null},"willRetry":false}';
    const result = usageLimitFailure({ transcript: [event("Codex app-server turn started."), event(line, "error")] });
    expect(result.limited).toBe(true);
    expect(result.retryAt).toBe("Nov 29th, 2026 8:35 PM");
  });

  it("does not call an ordinary failure a usage limit", () => {
    expect(usageLimitFailure({ transcript: [event("Claude Code exited with code 1", "error")] })).toEqual({ limited: false });
    expect(usageLimitFailure({ transcript: [event("The limit of the array was reached", "info")] })).toEqual({ limited: false });
  });
});

describe("the verdict in the Lead's DECISION line", () => {
  it("takes the verdict the line names first, whatever the rest of the reply mentions", () => {
    expect(readLeadVerdict("accept. The helper's summary is accurate, so there is nothing to escalate.", "Nothing to escalate.")).toBe("accept");
    expect(readLeadVerdict("accept", "I considered whether to escalate or ask_human and saw no reason to.")).toBe("accept");
    expect(readLeadVerdict("ask_human, since the fixture is missing", "I would accept it once the fixture is there.")).toBe("ask_human");
  });

  it("does not take a verdict that the line rules out", () => {
    expect(readLeadVerdict("I cannot accept this result; ask_human", "")).toBe("ask_human");
    expect(readLeadVerdict("do not accept, request_worker_pass", "")).toBe("request_worker_pass");
  });

  it("searches the reply when the line names no verdict", () => {
    expect(readLeadVerdict("The README is short.", "Verdict: ask_human")).toBe("ask_human");
    expect(readLeadVerdict(undefined, "Everything is in order.")).toBe("accept");
  });
});

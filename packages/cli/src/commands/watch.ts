import WebSocket from "ws";
import type { ControlEvent } from "@acs/shared";
import { pick, type Context } from "../context.js";
import { CliError } from "../errors.js";
import { agentName, formatClock, friendlyMessage, friendlyStatus, isInternalAgentPrompt, oneLine } from "../words.js";

/** Events that repeat on every refresh of the agents and say nothing about a task. */
const BACKGROUND = new Set(["adapter.updated", "profile.updated", "limit.updated", "skills.updated", "system.ready"]);

type Payload = Record<string, unknown>;

function record(value: unknown): Payload {
  return typeof value === "object" && value !== null ? (value as Payload) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function describe(event: ControlEvent): string | undefined {
  const payload = record(event.payload);
  const agent = text(payload.adapterId) ? agentName(text(payload.adapterId)) : "";
  switch (event.type) {
    case "task.created":
      return `Task started: "${text(payload.title)}" (${text(payload.id)})`;
    case "task.updated":
      return `Task "${text(payload.title)}": ${payload.archivedAt ? "Archived" : friendlyStatus(text(payload.status))}`;
    case "task.preview.created":
      return `Plan ready for "${text(payload.title)}". Nothing has started yet.`;
    case "task.preview.updated":
      return `Plan for "${text(payload.title)}": ${text(payload.status)}`;
    case "session.created":
      return `${agent} was given a step: ${text(payload.title)}`;
    case "session.updated":
      return `${agent}: ${friendlyStatus(text(payload.status))} (${text(payload.title)})`;
    case "session.event": {
      const message = text(payload.message);
      const mark = payload.level === "error" ? "error: " : payload.level === "warning" ? "note: " : "";
      return `${agent}: ${mark}${oneLine(friendlyMessage(message))}`;
    }
    case "session.message": {
      const content = text(payload.content);
      if (payload.role === "system" || isInternalAgentPrompt(content)) return undefined;
      const speaker = payload.role === "operator" ? "You" : payload.role === "tool" ? "Tool output" : agent;
      return `${speaker} said: ${oneLine(friendlyMessage(content))}`;
    }
    case "session.artifact":
      return `${agent} reported a ${text(payload.type).replace("_", " ")}: ${text(payload.path) || text(payload.title)}`;
    case "tool.updated":
      return `Tool ${text(payload.name)}: ${text(payload.status)}`;
    case "approval.created":
      return `Waiting for you: ${text(payload.title)} (${text(payload.id)})`;
    case "approval.updated":
      return `Request ${text(payload.id)}: ${payload.status === "pending" ? "Waiting for you" : friendlyStatus(text(payload.status))}`;
    case "handover.created":
      return `Task paused: ${oneLine(text(payload.summary))} (${text(payload.id)})`;
    case "handover.updated":
      return `Handover ${text(payload.id)}: ${text(payload.status)}`;
    case "decision.created":
      return `Recorded: ${text(payload.title)}`;
    case "lock.updated": {
      const holder = record(payload.holder);
      return holder.label ? `Edit access is held by: ${text(holder.label)}` : "Edit access is free.";
    }
    case "limit.warning":
      return `Usage warning: ${oneLine(text(payload.message))}`;
    case "project.created":
      return `Project opened: ${text(payload.name)}`;
    case "project.updated":
      return `Project updated: ${text(payload.name)}`;
    case "update.available":
      return payload.latestVersion ? `Version ${text(payload.latestVersion)} of agent_ctrl is available.` : undefined;
    default:
      return BACKGROUND.has(event.type) ? undefined : event.type;
  }
}

export async function watch(ctx: Context): Promise<number> {
  // Asking for the state first gives a clear error when the service is away or wants its secret.
  const state = await ctx.state();
  const task = ctx.args[0] ? pick(state.tasks, ctx.args[0], "task", "tasks list") : undefined;
  const sessionTask = new Map(state.sessions.map((session) => [session.id, session.taskId]));
  const startedAt = new Date().toISOString();

  const belongsToTask = (event: ControlEvent): boolean => {
    if (!task) return true;
    const payload = record(event.payload);
    if (event.type.startsWith("session.") && event.type !== "session.created" && event.type !== "session.updated") {
      return sessionTask.get(text(payload.sessionId)) === task.id;
    }
    if (event.type.startsWith("task.") && !event.type.startsWith("task.preview")) return payload.id === task.id;
    return payload.taskId === task.id;
  };

  return new Promise<number>((done, failed) => {
    const socket = new WebSocket(ctx.client.eventsUrl, { headers: ctx.client.authHeaders() });
    let opened = false;
    let stoppedByPerson = false;
    const stop = () => {
      stoppedByPerson = true;
      socket.close();
    };

    socket.on("open", () => {
      opened = true;
      ctx.say(
        `Watching ${task ? `"${task.title}"` : "every project"} on ${ctx.client.baseUrl}. Press Ctrl+C to stop.`,
      );
      if (ctx.io.signal?.aborted) stop();
      else ctx.io.signal?.addEventListener("abort", stop, { once: true });
    });

    socket.on("message", (data) => {
      let event: ControlEvent;
      try {
        event = JSON.parse(String(data)) as ControlEvent;
      } catch {
        return;
      }
      const payload = record(event.payload);
      if (event.type === "session.created") sessionTask.set(text(payload.id), text(payload.taskId) || undefined);
      // The service replays its recent events on connection. Only what happens from now on is shown.
      if (event.createdAt < startedAt || !belongsToTask(event)) return;
      if (ctx.flags.json) {
        ctx.io.out(JSON.stringify(event));
        return;
      }
      const line = describe(event);
      if (line) ctx.io.out(`${formatClock(event.createdAt)}  ${line}`);
    });

    socket.on("error", () => {
      if (!opened) {
        failed(new CliError("The event stream could not be opened.", "Check that the service is running, then try again.", "EVENTS_UNAVAILABLE"));
      }
    });

    socket.on("close", () => {
      ctx.io.signal?.removeEventListener("abort", stop);
      if (stoppedByPerson) {
        ctx.say("Stopped watching.");
        done(0);
      } else if (opened) {
        failed(new CliError("The service closed the event stream.", "Check that the service is still running.", "EVENTS_CLOSED"));
      }
    });
  });
}

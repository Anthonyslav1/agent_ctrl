import express, { type ErrorRequestHandler } from "express";
import { createServer, type IncomingMessage } from "node:http";
import { resolve } from "node:path";
import { WebSocketServer } from "ws";
import type {
  AgentKind,
  AgentSession,
  ApprovalRequest,
  AppState,
  ControlEvent,
  EntityStatus,
  SessionEvent,
  Task,
  TaskStep,
} from "@acs/shared";
import { classifyApprovalAction, requiresWorkspaceLock } from "./approvals/classifier.js";
import { createAdapters } from "./adapters/createAdapters.js";
import type { AgentAdapter } from "./adapters/AgentAdapter.js";
import { EventBus } from "./events.js";
import { WorkspaceLockManager } from "./locks/WorkspaceLockManager.js";
import { RuleBasedSupervisorProvider } from "./supervisor/ruleBasedSupervisor.js";
import { StateStore } from "./store.js";
import { assertNonEmptyString, compactTitle, id, InputError, isRecord, now } from "./utils.js";

export interface ControlServerOptions {
  cwd?: string;
  port?: number;
}

export async function createControlServer(options: ControlServerOptions = {}) {
  const host = "127.0.0.1";
  const port = options.port ?? Number(process.env.PORT ?? 4317);
  const cwd = options.cwd ?? process.cwd();
  const liveAgentsEnabled = process.env.AGENT_CONTROL_LIVE_AGENTS === "1";
  const store = await StateStore.open({
    dbPath: resolve(cwd, "data", "control-plane.sqlite"),
    host,
    port,
    liveAgentsEnabled,
  });
  const bus = new EventBus();
  const adapters = createAdapters();
  const supervisor = new RuleBasedSupervisorProvider();
  const lockManager = new WorkspaceLockManager(store.snapshot().workspaceLock);
  const app = express();
  const server = createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb" }));
  app.use(rejectNonLoopback);

  function publish(type: ControlEvent["type"], payload: unknown): ControlEvent {
    const event = bus.publish(type, payload);
    store.appendEvent(event);
    return event;
  }

  async function refreshAdapters(): Promise<AppState> {
    const statuses = await Promise.all(Object.values(adapters).map((adapter) => adapter.detect()));
    const state = store.setAdapters(statuses);
    publish("adapter.updated", statuses);
    return state;
  }

  function getAdapter(adapterId: AgentKind): AgentAdapter {
    return adapters[adapterId];
  }

  function buildSession(task: Task, step: TaskStep, status: EntityStatus): AgentSession {
    const timestamp = now();
    return {
      id: id("ses"),
      adapterId: step.adapterId,
      taskId: task.id,
      stepId: step.id,
      title: step.title,
      status,
      transcript: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  function appendSessionEvent(
    sessionId: string,
    level: SessionEvent["level"],
    message: string,
    metadata?: Record<string, unknown>,
  ): SessionEvent | undefined {
    let created: SessionEvent | undefined;

    store.updateSession(sessionId, (session) => {
      created = {
        id: id("sev"),
        sessionId,
        adapterId: session.adapterId,
        level,
        message,
        metadata,
        createdAt: now(),
      };

      session.transcript.push(created);
      session.transcript = session.transcript.slice(-300);
      session.updatedAt = now();
      return session;
    });

    if (created) {
      publish("session.event", created);
    }

    return created;
  }

  function setStepStatus(taskId: string, stepId: string, status: EntityStatus, notes?: string): void {
    store.updateTask(taskId, (task) => {
      task.steps = task.steps.map((step) =>
        step.id === stepId
          ? {
              ...step,
              status,
              notes: notes ?? step.notes,
              updatedAt: now(),
            }
          : step,
      );
      task.status = rollupTaskStatus(task.steps);
      task.updatedAt = now();
      publish("task.updated", task);
      return task;
    });
  }

  async function executeApproval(approvalId: string): Promise<void> {
    const approval = store.snapshot().approvals.find((candidate) => candidate.id === approvalId);
    if (!approval || approval.status !== "approved") {
      return;
    }

    const session = store.snapshot().sessions.find((candidate) => candidate.id === approval.sessionId);
    if (!session) {
      failApproval(approval, "Session not found for approved action.");
      return;
    }

    const prompt = approval.action.kind === "agent_turn" ? approval.action.prompt : approval.description;
    await runSession(session.id, prompt, approval.id);
  }

  async function runSession(sessionId: string, prompt: string, approvalId?: string): Promise<void> {
    const session = store.snapshot().sessions.find((candidate) => candidate.id === sessionId);
    if (!session) {
      return;
    }

    const adapter = getAdapter(session.adapterId);
    let finalStatus: EntityStatus = "running";

    if (approvalId) {
      store.updateApproval(approvalId, (approval) => ({
        ...approval,
        status: "executing",
        updatedAt: now(),
      }));
      publish("approval.updated", store.snapshot().approvals.find((approval) => approval.id === approvalId));
    }

    try {
      await adapter.startSession({
        session,
        prompt,
        cwd,
        liveAgentsEnabled,
        callbacks: {
          onEvent: (level, message, metadata) => appendSessionEvent(sessionId, level, message, metadata),
          onStatus: (status) => {
            finalStatus = status;
            store.updateSession(sessionId, (updatedSession) => ({
              ...updatedSession,
              status,
              updatedAt: now(),
            }));
            publish("session.updated", store.snapshot().sessions.find((candidate) => candidate.id === sessionId));

            if (session.taskId && session.stepId) {
              setStepStatus(session.taskId, session.stepId, status);
            }
          },
        },
      });
    } catch (error) {
      finalStatus = "failed";
      appendSessionEvent(sessionId, "error", error instanceof Error ? error.message : String(error));
      store.updateSession(sessionId, (updatedSession) => ({
        ...updatedSession,
        status: "failed",
        updatedAt: now(),
      }));
      if (session.taskId && session.stepId) {
        setStepStatus(session.taskId, session.stepId, "failed");
      }
    } finally {
      if (approvalId) {
        store.updateApproval(approvalId, (approval) => ({
          ...approval,
          status: finalStatus === "completed" ? "completed" : "failed",
          updatedAt: now(),
          error: finalStatus === "completed" ? undefined : "Approved agent turn did not complete successfully.",
        }));
        publish("approval.updated", store.snapshot().approvals.find((approval) => approval.id === approvalId));

        const release = lockManager.releaseByApproval(approvalId);
        store.setWorkspaceLock(release.workspaceLock);
        publish("lock.updated", release.workspaceLock);

        if (release.acquired) {
          appendSessionEvent(
            release.acquired.sessionId ?? "",
            "info",
            "Single-writer lock acquired. Starting queued approved action.",
          );
          void executeApproval(release.acquired.approvalId);
        }
      }
    }
  }

  function failApproval(approval: ApprovalRequest, message: string): void {
    store.upsertApproval({
      ...approval,
      status: "failed",
      error: message,
      updatedAt: now(),
    });
    publish("approval.updated", store.snapshot().approvals.find((candidate) => candidate.id === approval.id));
  }

  function createApproval(task: Task, step: TaskStep, session: AgentSession, mutating: boolean, description: string): ApprovalRequest {
    const action: ApprovalRequest["action"] =
      step.adapterId === "antigravity" && !mutating
        ? {
            kind: "desktop_control",
            target: "Antigravity semantic session",
            intent: step.prompt,
          }
        : {
            kind: "agent_turn",
            adapterId: step.adapterId,
            prompt: step.prompt,
            cwd,
            mutating,
          };
    const risks = classifyApprovalAction(action);
    const timestamp = now();

    return {
      id: id("apr"),
      taskId: task.id,
      stepId: step.id,
      sessionId: session.id,
      adapterId: step.adapterId,
      title: step.title,
      description,
      status: "pending",
      action,
      risks,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  app.get("/api/health", async (_request, response, next) => {
    try {
      const state = await refreshAdapters();
      response.json({
        ok: true,
        server: state.server,
        liveAgentsEnabled: state.liveAgentsEnabled,
        adapters: state.adapters,
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/state", (_request, response) => {
    response.json(store.snapshot());
  });

  app.get("/api/events", (_request, response) => {
    response.status(426).json({
      error: "Use a WebSocket connection for /api/events.",
    });
  });

  app.post("/api/tasks", async (request, response, next) => {
    try {
      const prompt = assertNonEmptyString(isRecord(request.body) ? request.body.prompt : undefined, "prompt");
      const title =
        isRecord(request.body) && typeof request.body.title === "string" && request.body.title.trim().length > 0
          ? request.body.title.trim()
          : compactTitle(prompt);
      const timestamp = now();
      const taskId = id("task");
      const plan = await supervisor.planTask({
        taskId,
        title,
        prompt,
        cwd,
      });

      let task: Task = {
        id: taskId,
        title,
        prompt,
        status: "planning",
        supervisorId: plan.supervisorId,
        steps: plan.steps.map((step) => ({
          id: id("step"),
          taskId,
          adapterId: step.adapterId,
          title: step.title,
          prompt: step.prompt,
          status: step.requiresApproval ? "awaiting_approval" : "queued",
          createdAt: timestamp,
          updatedAt: timestamp,
        })),
        createdAt: timestamp,
        updatedAt: timestamp,
      };

      task.status = rollupTaskStatus(task.steps);
      store.upsertTask(task);
      publish("task.created", task);

      for (const plannedStep of plan.steps) {
        const step = task.steps.find(
          (candidate) => candidate.adapterId === plannedStep.adapterId && candidate.title === plannedStep.title,
        );
        if (!step) {
          continue;
        }

        const session = buildSession(task, step, plannedStep.requiresApproval ? "awaiting_approval" : "queued");
        store.upsertSession(session);
        publish("session.created", session);
        task = attachSessionToStep(task.id, step.id, session.id);

        if (plannedStep.requiresApproval) {
          const approval = createApproval(
            task,
            { ...step, sessionId: session.id },
            session,
            plannedStep.mutating,
            plannedStep.approvalDescription ?? "Approve this delegated agent turn.",
          );
          store.upsertApproval(approval);
          publish("approval.created", approval);
          appendSessionEvent(session.id, "warning", "Waiting for human approval before this agent turn can run.");
        } else {
          appendSessionEvent(session.id, "info", "Read-only delegated turn queued by supervisor.");
          void runSession(session.id, plannedStep.prompt);
        }
      }

      response.status(201).json(store.snapshot().tasks.find((candidate) => candidate.id === taskId));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/sessions/:id/message", async (request, response, next) => {
    try {
      const text = assertNonEmptyString(isRecord(request.body) ? request.body.text : undefined, "text");
      const session = store.snapshot().sessions.find((candidate) => candidate.id === request.params.id);
      if (!session) {
        response.status(404).json({ error: "Session not found" });
        return;
      }

      const approval = createManualMessageApproval(session, text);
      store.upsertApproval(approval);
      publish("approval.created", approval);
      appendSessionEvent(session.id, "warning", "Manual message is approval-gated before it reaches the agent.");
      response.status(202).json(approval);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/sessions/:id/interrupt", async (request, response, next) => {
    try {
      const session = store.snapshot().sessions.find((candidate) => candidate.id === request.params.id);
      if (!session) {
        response.status(404).json({ error: "Session not found" });
        return;
      }

      const interrupted = await getAdapter(session.adapterId).interrupt(session.id);
      store.updateSession(session.id, (updatedSession) => ({
        ...updatedSession,
        status: interrupted ? "interrupted" : updatedSession.status,
        updatedAt: now(),
      }));
      appendSessionEvent(
        session.id,
        interrupted ? "warning" : "info",
        interrupted ? "Interrupt sent to active agent process." : "No active agent process was found.",
      );
      publish("session.updated", store.snapshot().sessions.find((candidate) => candidate.id === session.id));
      response.json({ interrupted });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/approvals/:id/approve", async (request, response, next) => {
    try {
      const approval = store.snapshot().approvals.find((candidate) => candidate.id === request.params.id);
      if (!approval) {
        response.status(404).json({ error: "Approval not found" });
        return;
      }
      if (approval.status !== "pending") {
        response.status(409).json({ error: `Approval is already ${approval.status}` });
        return;
      }

      const approved = store.upsertApproval({
        ...approval,
        status: "approved",
        decidedAt: now(),
        updatedAt: now(),
      });
      publish("approval.updated", approved);

      if (requiresWorkspaceLock(approved.risks)) {
        const lockResult = lockManager.request({
          approvalId: approved.id,
          adapterId: approved.adapterId,
          sessionId: approved.sessionId,
          label: approved.title,
          reason: approved.description,
        });
        store.setWorkspaceLock(lockResult.workspaceLock);
        publish("lock.updated", lockResult.workspaceLock);

        if (lockResult.holder.status === "queued") {
          if (approved.sessionId) {
            appendSessionEvent(approved.sessionId, "info", "Approved and queued behind the current writer lock.");
          }
          response.json(store.snapshot().approvals.find((candidate) => candidate.id === approved.id));
          return;
        }
      }

      void executeApproval(approved.id);
      response.json(store.snapshot().approvals.find((candidate) => candidate.id === approved.id));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/approvals/:id/deny", (request, response, next) => {
    try {
      const approval = store.snapshot().approvals.find((candidate) => candidate.id === request.params.id);
      if (!approval) {
        response.status(404).json({ error: "Approval not found" });
        return;
      }

      const reason =
        isRecord(request.body) && typeof request.body.reason === "string" && request.body.reason.trim().length > 0
          ? request.body.reason.trim()
          : "Denied by operator.";
      const denied = store.upsertApproval({
        ...approval,
        status: "denied",
        decisionReason: reason,
        decidedAt: now(),
        updatedAt: now(),
      });
      publish("approval.updated", denied);

      const release = lockManager.releaseByApproval(denied.id);
      store.setWorkspaceLock(release.workspaceLock);
      publish("lock.updated", release.workspaceLock);

      if (denied.sessionId) {
        store.updateSession(denied.sessionId, (session) => ({
          ...session,
          status: "cancelled",
          updatedAt: now(),
        }));
        appendSessionEvent(denied.sessionId, "warning", `Approval denied: ${reason}`);
      }
      if (denied.taskId && denied.stepId) {
        setStepStatus(denied.taskId, denied.stepId, "cancelled", reason);
      }

      if (release.acquired) {
        void executeApproval(release.acquired.approvalId);
      }

      response.json(denied);
    } catch (error) {
      next(error);
    }
  });

  const errorHandler: ErrorRequestHandler = (error, _request, response, _next) => {
    const status = error instanceof InputError ? error.statusCode : 500;
    response.status(status).json({
      error: error instanceof Error ? error.message : "Unexpected server error",
    });
  };
  app.use(errorHandler);

  server.on("upgrade", (request, socket, head) => {
    if (!isLoopbackRequest(request) || request.url !== "/api/events") {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  });

  wss.on("connection", (ws) => {
    for (const event of bus.recent()) {
      ws.send(JSON.stringify(event));
    }

    const unsubscribe = bus.subscribe((event) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(event));
      }
    });

    ws.on("close", unsubscribe);
  });

  await refreshAdapters();
  publish("system.ready", store.snapshot().server);

  return {
    app,
    server,
    host,
    port,
    store,
  };

  function attachSessionToStep(taskId: string, stepId: string, sessionId: string): Task {
    const updated = store.updateTask(taskId, (existingTask) => {
      existingTask.steps = existingTask.steps.map((existingStep) =>
        existingStep.id === stepId
          ? {
              ...existingStep,
              sessionId,
              updatedAt: now(),
            }
          : existingStep,
      );
      existingTask.updatedAt = now();
      return existingTask;
    });

    if (!updated) {
      throw new Error("Unable to attach session to task step.");
    }

    publish("task.updated", updated);
    return updated;
  }

  function createManualMessageApproval(session: AgentSession, text: string): ApprovalRequest {
    const action: ApprovalRequest["action"] = {
      kind: "agent_turn",
      adapterId: session.adapterId,
      prompt: text,
      cwd,
      mutating: true,
    };
    const timestamp = now();

    return {
      id: id("apr"),
      taskId: session.taskId,
      stepId: session.stepId,
      sessionId: session.id,
      adapterId: session.adapterId,
      title: `Message ${session.title}`,
      description: "Approve sending this manual message to the agent. It may trigger workspace changes.",
      status: "pending",
      action,
      risks: classifyApprovalAction(action),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }
}

function rollupTaskStatus(steps: TaskStep[]): EntityStatus {
  if (steps.some((step) => step.status === "failed")) {
    return "failed";
  }
  if (steps.some((step) => step.status === "awaiting_approval")) {
    return "awaiting_approval";
  }
  if (steps.some((step) => step.status === "running" || step.status === "queued" || step.status === "planning")) {
    return "running";
  }
  if (steps.every((step) => step.status === "completed" || step.status === "cancelled")) {
    return "completed";
  }

  return "idle";
}

function rejectNonLoopback(request: express.Request, response: express.Response, next: express.NextFunction): void {
  if (!isLoopbackAddress(request.socket.remoteAddress)) {
    response.status(403).json({ error: "Agent Control System is localhost-only." });
    return;
  }

  next();
}

function isLoopbackRequest(request: IncomingMessage): boolean {
  return isLoopbackAddress(request.socket.remoteAddress);
}

function isLoopbackAddress(address: string | undefined): boolean {
  return (
    !address ||
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1" ||
    address === "localhost"
  );
}

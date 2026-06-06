import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity,
  Check,
  CircleAlert,
  LockKeyhole,
  Monitor,
  Plus,
  RefreshCw,
  Send,
  Settings,
  ShieldCheck,
  Square,
  Terminal,
  X,
} from "lucide-react";
import type { AgentSession, AppState, ApprovalRequest, ControlEvent, EntityStatus, Task } from "@acs/shared";
import {
  approveRequest,
  createTask,
  denyRequest,
  fetchHealth,
  fetchState,
  interruptSession,
  sendSessionMessage,
} from "./api";
import "./styles.css";

type RightTab = "approvals" | "adapters";

function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [taskPrompt, setTaskPrompt] = useState("");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [messageText, setMessageText] = useState("");
  const [rightTab, setRightTab] = useState<RightTab>("approvals");

  const load = async () => {
    try {
      setState(await fetchState());
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    }
  };

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    const protocol = window.location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${protocol}://${window.location.host}/api/events`);

    socket.onmessage = (message) => {
      const event = JSON.parse(message.data) as ControlEvent;
      if (event.type) {
        void load();
      }
    };
    socket.onerror = () => setError("Event stream disconnected");
    return () => socket.close();
  }, []);

  const selectedTask = useMemo(() => {
    if (!state?.tasks.length) {
      return undefined;
    }
    return state.tasks.find((task) => task.id === selectedTaskId) ?? state.tasks[0];
  }, [selectedTaskId, state?.tasks]);

  const selectedSession = useMemo(() => {
    if (!state?.sessions.length) {
      return undefined;
    }
    const fromSelection = state.sessions.find((session) => session.id === selectedSessionId);
    const fromTask = selectedTask
      ? state.sessions.find((session) => session.taskId === selectedTask.id)
      : undefined;
    return fromSelection ?? fromTask ?? state.sessions[0];
  }, [selectedSessionId, selectedTask, state?.sessions]);

  const pendingApprovals = state?.approvals.filter((approval) => approval.status === "pending") ?? [];

  async function onCreateTask(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!taskPrompt.trim()) {
      return;
    }

    try {
      const task = await createTask({ prompt: taskPrompt });
      setTaskPrompt("");
      setSelectedTaskId(task.id);
      await load();
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : String(createError));
    }
  }

  async function onSendMessage(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedSession || !messageText.trim()) {
      return;
    }

    try {
      await sendSessionMessage(selectedSession.id, { text: messageText });
      setMessageText("");
      setRightTab("approvals");
      await load();
    } catch (sendError) {
      setError(sendError instanceof Error ? sendError.message : String(sendError));
    }
  }

  async function runAndReload(action: () => Promise<unknown>) {
    try {
      await action();
      await load();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError));
    }
  }

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">
            <Activity size={18} />
          </div>
          <div>
            <h1>Agent Control</h1>
            <p>Supervisor cockpit</p>
          </div>
        </div>
        <div className="top-actions">
          <StatusPill status={state?.liveAgentsEnabled ? "running" : "idle"} label={state?.liveAgentsEnabled ? "Live agents" : "Dry run"} />
          <StatusPill status={pendingApprovals.length > 0 ? "awaiting_approval" : "completed"} label={`${pendingApprovals.length} approvals`} />
          <IconButton title="Refresh adapters" onClick={() => runAndReload(fetchHealth)}>
            <RefreshCw size={17} />
          </IconButton>
        </div>
      </header>

      {error ? (
        <div className="error-strip">
          <CircleAlert size={16} />
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}>
            <X size={15} />
          </button>
        </div>
      ) : null}

      <main className="workspace">
        <aside className="panel left-rail">
          <form className="task-form" onSubmit={onCreateTask}>
            <label htmlFor="taskPrompt">New supervised task</label>
            <textarea
              id="taskPrompt"
              value={taskPrompt}
              onChange={(event) => setTaskPrompt(event.target.value)}
              rows={5}
              placeholder="Implement a feature, investigate a bug, or verify a flow"
            />
            <button className="primary-action" type="submit">
              <Plus size={17} />
              <span>Create task</span>
            </button>
          </form>

          <SectionHeader icon={<ShieldCheck size={16} />} label="Tasks" count={state?.tasks.length ?? 0} />
          <div className="stack-list">
            {state?.tasks.map((task) => (
              <TaskButton
                key={task.id}
                task={task}
                active={selectedTask?.id === task.id}
                onClick={() => {
                  setSelectedTaskId(task.id);
                  setSelectedSessionId(null);
                }}
              />
            ))}
          </div>

          <SectionHeader icon={<Terminal size={16} />} label="Sessions" count={state?.sessions.length ?? 0} />
          <div className="stack-list session-list">
            {state?.sessions.map((session) => (
              <SessionButton
                key={session.id}
                session={session}
                active={selectedSession?.id === session.id}
                onClick={() => setSelectedSessionId(session.id)}
              />
            ))}
          </div>
        </aside>

        <section className="panel main-stage">
          <div className="stage-header">
            <div>
              <h2>{selectedTask?.title ?? "No task selected"}</h2>
              <p>{selectedTask?.prompt ?? "Create a task to start the supervisor."}</p>
            </div>
            {state?.workspaceLock.holder ? (
              <div className="lock-chip">
                <LockKeyhole size={15} />
                <span>{state.workspaceLock.holder.label}</span>
              </div>
            ) : (
              <div className="lock-chip open">
                <LockKeyhole size={15} />
                <span>Writer lock open</span>
              </div>
            )}
          </div>

          <div className="steps-grid">
            {selectedTask?.steps.map((step) => (
              <div key={step.id} className="step-tile">
                <div className="step-top">
                  <AgentBadge adapterId={step.adapterId} />
                  <StatusPill status={step.status} label={step.status.replace("_", " ")} />
                </div>
                <h3>{step.title}</h3>
                <p>{step.notes ?? step.prompt}</p>
              </div>
            ))}
          </div>

          <div className="console-header">
            <div>
              <h2>{selectedSession?.title ?? "Session console"}</h2>
              <p>{selectedSession ? selectedSession.adapterId : "No session events yet"}</p>
            </div>
            <div className="console-actions">
              {selectedSession ? (
                <IconButton title="Interrupt session" onClick={() => runAndReload(() => interruptSession(selectedSession.id))}>
                  <Square size={16} />
                </IconButton>
              ) : null}
            </div>
          </div>

          <div className="event-console">
            {selectedSession?.transcript.length ? (
              selectedSession.transcript
                .slice()
                .reverse()
                .map((event) => (
                  <div key={event.id} className={`console-line ${event.level}`}>
                    <span>{new Date(event.createdAt).toLocaleTimeString()}</span>
                    <strong>{event.level}</strong>
                    <p>{event.message}</p>
                  </div>
                ))
            ) : (
              <div className="empty-state">No events</div>
            )}
          </div>

          <form className="message-form" onSubmit={onSendMessage}>
            <input
              value={messageText}
              onChange={(event) => setMessageText(event.target.value)}
              placeholder="Send an approval-gated message to the selected agent"
              disabled={!selectedSession}
            />
            <IconButton title="Send message" disabled={!selectedSession || !messageText.trim()}>
              <Send size={17} />
            </IconButton>
          </form>
        </section>

        <aside className="panel right-rail">
          <div className="segmented">
            <button className={rightTab === "approvals" ? "active" : ""} type="button" onClick={() => setRightTab("approvals")}>
              <ShieldCheck size={15} />
              <span>Approvals</span>
            </button>
            <button className={rightTab === "adapters" ? "active" : ""} type="button" onClick={() => setRightTab("adapters")}>
              <Settings size={15} />
              <span>Adapters</span>
            </button>
          </div>

          {rightTab === "approvals" ? (
            <ApprovalQueue approvals={state?.approvals ?? []} onApprove={runAndReload} onDeny={runAndReload} />
          ) : (
            <div className="adapter-list">
              {state?.adapters.map((adapter) => (
                <div key={adapter.id} className="adapter-row">
                  <div className="adapter-icon">{adapter.id === "antigravity" ? <Monitor size={17} /> : <Terminal size={17} />}</div>
                  <div>
                    <h3>{adapter.label}</h3>
                    <p>{adapter.binaryPath ?? adapter.details ?? "Not detected"}</p>
                    <small>{adapter.version ?? adapter.health}</small>
                  </div>
                  <StatusPill status={adapter.health === "ready" ? "completed" : "failed"} label={adapter.health} />
                </div>
              ))}
            </div>
          )}
        </aside>
      </main>
    </div>
  );
}

function ApprovalQueue({
  approvals,
  onApprove,
  onDeny,
}: {
  approvals: ApprovalRequest[];
  onApprove: (action: () => Promise<unknown>) => Promise<void>;
  onDeny: (action: () => Promise<unknown>) => Promise<void>;
}) {
  const [reasons, setReasons] = useState<Record<string, string>>({});

  return (
    <div className="approval-list">
      {approvals.length === 0 ? <div className="empty-state">No approvals</div> : null}
      {approvals.map((approval) => (
        <div key={approval.id} className={`approval-row ${approval.status}`}>
          <div className="approval-top">
            <AgentBadge adapterId={approval.adapterId} />
            <StatusPill status={approval.status === "pending" ? "awaiting_approval" : approval.status} label={approval.status} />
          </div>
          <h3>{approval.title}</h3>
          <p>{approval.description}</p>
          <div className="risk-list">
            {approval.risks.map((risk) => (
              <span key={risk}>{risk}</span>
            ))}
          </div>
          {approval.status === "pending" ? (
            <>
              <input
                value={reasons[approval.id] ?? ""}
                onChange={(event) => setReasons((current) => ({ ...current, [approval.id]: event.target.value }))}
                placeholder="Denial reason"
              />
              <div className="row-actions">
                <IconButton title="Approve" onClick={() => onApprove(() => approveRequest(approval.id))}>
                  <Check size={16} />
                </IconButton>
                <IconButton
                  title="Deny"
                  onClick={() => onDeny(() => denyRequest(approval.id, { reason: reasons[approval.id] }))}
                >
                  <X size={16} />
                </IconButton>
              </div>
            </>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function TaskButton({ task, active, onClick }: { task: Task; active: boolean; onClick: () => void }) {
  return (
    <button className={`list-item ${active ? "active" : ""}`} type="button" onClick={onClick}>
      <div>
        <strong>{task.title}</strong>
        <span>{task.steps.length} steps</span>
      </div>
      <StatusDot status={task.status} />
    </button>
  );
}

function SessionButton({ session, active, onClick }: { session: AgentSession; active: boolean; onClick: () => void }) {
  return (
    <button className={`list-item ${active ? "active" : ""}`} type="button" onClick={onClick}>
      <div>
        <strong>{session.title}</strong>
        <span>{session.adapterId}</span>
      </div>
      <StatusDot status={session.status} />
    </button>
  );
}

function AgentBadge({ adapterId }: { adapterId: string }) {
  return <span className={`agent-badge ${adapterId}`}>{adapterId}</span>;
}

function StatusPill({ status, label }: { status: EntityStatus | string; label: string }) {
  return <span className={`status-pill ${status}`}>{label}</span>;
}

function StatusDot({ status }: { status: EntityStatus }) {
  return <span className={`status-dot ${status}`} title={status} />;
}

function IconButton({
  title,
  children,
  onClick,
  disabled,
}: {
  title: string;
  children: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
}) {
  return (
    <button className="icon-button" type="button" title={title} aria-label={title} onClick={onClick} disabled={disabled}>
      {children}
    </button>
  );
}

function SectionHeader({ icon, label, count }: { icon: React.ReactNode; label: string; count: number }) {
  return (
    <div className="section-header">
      <span>
        {icon}
        {label}
      </span>
      <strong>{count}</strong>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);

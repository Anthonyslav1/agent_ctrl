import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  AlertTriangle,
  ArrowUp,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  FileCode2,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Lock,
  Menu,
  MessageSquare,
  PanelRight,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings as SettingsIcon,
  ShieldCheck,
  Square,
  Terminal,
  Workflow,
  X,
} from "lucide-react";
import type {
  AgentProfile,
  AgentSession,
  ApprovalRequest,
  AppState,
  ControlEvent,
  MessageMode,
  Project,
  SessionArtifact,
  SessionEvent,
  Task,
  TaskPreview,
} from "@acs/shared";
import {
  activateProject,
  approveRequest,
  approveTaskPreview,
  attachTaskSkills,
  cancelTaskPreview,
  continueHandover,
  createProfile,
  createProject,
  createTaskPreview,
  denyRequest,
  fetchHealth,
  fetchOllamaModels,
  fetchState,
  interruptSession,
  replanTask,
  sendSessionMessage,
  selectProjectFolder,
  updateApproval,
  updateProjectOrchestration,
  updateTaskPreview,
  archiveTask,
  recoverTask,
  restoreTask,
  refreshUsage,
  exitDemo,
  ApiError,
  dismissHandover,
  relocateProject,
  removeProject,
} from "./api";
import { downloadPageLink, figureAge, profilesForProject, selectMissionView, selectNextAction, selectQuotaViewModel } from "./selectors";
import { OnboardingWizard } from "./onboarding/OnboardingWizard";
import { SettingsPanel } from "./settings/SettingsPanel";
import { usePresence } from "./motion";
import { usePanelFocus, usePanelKeys } from "./panelKeys";
import type { PresenceState } from "./motion";
import "@fontsource-variable/ibm-plex-sans";
import "./styles.css";
import "./workspace.css";
import { HANDOVER_RESERVE, type WorktreeAssignment } from "@acs/shared";
import { HandoverLine, Mark, UsageStrip, usageWindows, Waves, WorkflowChoice } from "./WorkspaceTools";

type WorkspaceTab = "conversation" | "diff" | "logs";
type Issue = { message: string; recoveryAction?: string; technicalDetails?: string };

// (22) What is typed, the chosen mode and the chosen recipient belong to one task.
const composerDrafts = new Map<string, { message: string; mode: MessageMode; sessionId?: string }>();

function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [error, setError] = useState<{ message: string; recoveryAction?: string; technicalDetails?: string }>();
  const [selectedTaskId, setSelectedTaskId] = useState<string>();
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [taskSearch, setTaskSearch] = useState("");
  const [tasksOpen, setTasksOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [manualPathOpen, setManualPathOpen] = useState(false);
  const [manualPath, setManualPath] = useState("");
  const [folderIssue, setFolderIssue] = useState<string>();
  const [draft, setDraft] = useState<{ projectId: string; prompt: string; rows: WorktreeAssignment[] }>();
  const [retrying, setRetrying] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [dismissedUpdate, setDismissedUpdate] = useState(() => readDismissedUpdate());
  const folderDialogPending = useRef(false);
  const [pending, setPending] = useState(0);
  const [notice, setNotice] = useState<{ text: string; undo?: () => Promise<unknown> }>();
  const [checkedNote, setCheckedNote] = useState(false);
  const contextPresence = usePresence(contextOpen);
  const settingsPresence = usePresence(settingsOpen);
  // Escape and Tab act on the topmost open panel. Closing sets the same state the close buttons set,
  // so a panel closed from the keyboard leaves along the same path.
  usePanelKeys([
    { name: "settings", open: settingsOpen, close: () => setSettingsOpen(false) },
    { name: "task-info", open: contextOpen, close: () => setContextOpen(false) },
  ]);
  usePanelFocus("settings", settingsOpen);
  usePanelFocus("task-info", contextOpen);

  const load = async () => {
    try {
      setState(await fetchState());
      setError(undefined);
    } catch (reason) {
      setError(issueFrom(reason));
    }
  };

  useEffect(() => void load(), []);
  // Opening Task info asks for the usage figures again. The service answers at once when they are fresh,
  // and the new figures arrive through the event stream like every other change.
  useEffect(() => {
    if (contextOpen) void refreshUsage().catch(() => undefined);
  }, [contextOpen]);
  useEffect(() => {
    const protocol = location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${protocol}://${location.host}/api/events`);
    let loading = false;
    let another = false;
    const reload = () => {
      if (loading) { another = true; return; }
      loading = true;
      void load().finally(() => {
        loading = false;
        if (another) { another = false; reload(); }
      });
    };
    socket.onmessage = (message) => {
      const event = JSON.parse(message.data) as ControlEvent;
      if (event.type) reload();
    };
    let closedByApp = false;
    const stopped = () => {
      if (closedByApp) return;
      setError({ message: "Live updates stopped.", recoveryAction: "This screen may be out of date. Refresh the page or restart agent_ctrl to see current activity." });
    };
    socket.onerror = stopped;
    socket.onclose = stopped;
    return () => { closedByApp = true; socket.close(); };
  }, []);

  const run = async (action: () => Promise<unknown>) => {
    // Counted, so that the cockpit can show that a press was received while the service is still answering.
    setPending((count) => count + 1);
    try {
      await action();
      await load();
      setError(undefined);
    } catch (reason) {
      setError(issueFrom(reason));
    } finally {
      setPending((count) => Math.max(0, count - 1));
    }
  };

  const activateFolderPath = async (rootPath: string) => {
    if (!state) return;
    const cleanPath = rootPath.trim();
    if (!cleanPath) {
      setFolderIssue("Enter a folder path first.");
      setManualPathOpen(true);
      return;
    }
    const normalizedPath = cleanPath.toLowerCase();
    const existing = state.projects.find((candidate) => candidate.rootPath.toLowerCase() === normalizedPath);
    let selected = existing;
    if (!selected) {
      try {
        selected = await createProject({ rootPath: cleanPath });
      } catch (reason) {
        if (reason instanceof ApiError && reason.code === "NESTED_PROJECT" && confirm(`${reason.message}\n\nRegister it anyway?`)) {
          selected = await createProject({ rootPath: cleanPath, confirmNested: true });
        } else {
          throw reason;
        }
      }
    }
    await activateProject(selected.id);
    setSelectedTaskId(undefined);
    setTaskSearch("");
    setNewTaskOpen(false);
    setTasksOpen(false);
    setManualPathOpen(false);
    setManualPath("");
    setFolderIssue(undefined);
  };

  const openProjectPath = async (rootPath: string) => {
    try {
      await activateFolderPath(rootPath);
      await load();
      setError(undefined);
    } catch (reason) {
      const issue = issueFrom(reason);
      setFolderIssue(issue.message);
      setManualPathOpen(true);
      setError(issue);
    }
  };

  const openProjectFolder = async () => {
    if (!state || folderDialogPending.current) return;
    folderDialogPending.current = true;
    try {
      let selection: { path?: string; cancelled: boolean };
      try {
        selection = await selectProjectFolder();
      } catch (reason) {
        // The picker itself failed or timed out: say so where the user is looking and offer the path field.
        setFolderIssue("The folder picker could not be opened. Paste the folder path instead.");
        setManualPathOpen(true);
        setError({ ...issueFrom(reason), recoveryAction: "Paste the folder path to open it without the picker." });
        return;
      }
      // Closing the picker without choosing is not a failure, so it raises nothing.
      if (selection.cancelled || !selection.path) return;
      try {
        await activateFolderPath(selection.path);
        await load();
        setError(undefined);
      } catch (reason) {
        const issue = issueFrom(reason);
        setFolderIssue(issue.message);
        setManualPathOpen(true);
        setError(issue);
      }
    } finally {
      folderDialogPending.current = false;
    }
  };

  const locateMissingProject = async (projectId: string) => {
    if (folderDialogPending.current) return;
    folderDialogPending.current = true;
    try {
      await run(async () => {
        const selection = await selectProjectFolder();
        if (selection.cancelled || !selection.path) return;
        await relocateProject(projectId, selection.path);
      });
    } finally {
      folderDialogPending.current = false;
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      if (!state || settingsOpen) return;
      if (state.globalSettings.onboarding.status !== "completed" && state.globalSettings.appMode !== "demo") return;
      if (event.key.toLowerCase() === "o") { event.preventDefault(); void openProjectFolder(); }
      if (event.key.toLowerCase() === "n") { event.preventDefault(); setNewTaskOpen(true); }
      if (event.key === ",") { event.preventDefault(); setSettingsOpen(true); }
      if (event.key.toLowerCase() === "b") { event.preventDefault(); setTasksOpen((value) => !value); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  if (!state && error) return <main className="offline-screen"><AlertTriangle size={24} /><h1>agent_ctrl could not start</h1><p>{error.message}</p><span>Wait a moment, then try again. If it still does not start, close agent_ctrl and open it again.</span><button disabled={retrying} aria-busy={retrying} onClick={() => { setRetrying(true); void load().finally(() => setRetrying(false)); }}><RefreshCw size={15} className={retrying ? "spinning" : undefined} />{retrying ? "Trying again..." : "Try again"}</button></main>;
  if (!state) return <div className="boot-screen"><span className="boot-mark" />Starting agent_ctrl...</div>;
  const openProjects = state.projects.filter((candidate) => candidate.status !== "archived");
  const project = openProjects.find((candidate) => candidate.id === state.activeProjectId) ?? openProjects[0];
  const familyId = project?.worktree?.parentId ?? project?.id;
  const family = openProjects.filter((p) => (p.worktree?.parentId ?? p.id) === familyId);
  const tasks = state.tasks.filter((task) => family.some(p => p.id === task.projectId) && !task.archivedAt);
  const filteredTasks = tasks.filter((task) => task.title.toLowerCase().includes(taskSearch.toLowerCase()));
  const task = tasks.find((candidate) => candidate.id === selectedTaskId) ?? tasks.find(t => t.projectId === project?.id) ?? tasks[0];
  const taskProject = family.find(p => p.id === task?.projectId) ?? project;
  const preview = state.taskPreviews.find((candidate) => candidate.projectId === project?.id && candidate.status === "pending");
  const focusProject = (newTaskOpen || preview) ? project : taskProject;
  const profiles = profilesForProject(state, focusProject?.id);
  const exhaustedProfiles = profiles.filter((profile) => selectQuotaViewModel(profile.limits).allExhausted);
  const updatePage = downloadPageLink(state.update?.downloadUrl);
  const newVersion = state.update && updatePage && dismissedUpdate !== state.update.latestVersion ? state.update.latestVersion : undefined;

  const selectProject = (projectId: string) =>
    run(async () => {
      await activateProject(projectId);
      setSelectedTaskId(undefined);
      setTaskSearch("");
      setNewTaskOpen(false);
      setTasksOpen(false);
    });

  if (state.globalSettings.onboarding.status !== "completed" && state.globalSettings.appMode !== "demo") {
    return <OnboardingWizard state={state} run={run} openFolder={openProjectFolder} openPath={openProjectPath} folderIssue={folderIssue} issue={error} />;
  }

  return (
    <div className="cockpit-shell" data-busy={pending > 0 ? "true" : undefined} aria-busy={pending > 0}>
      {pending > 0 ? <div className="busy-line" role="status"><span>Working on it...</span></div> : null}
      {state.globalSettings.appMode === "demo" ? <div className="demo-banner"><Play size={13} /><span><b>Demo mode</b> Practice safely. No providers or files are used.</span><button onClick={() => void run(exitDemo)}>Exit demo</button></div> : null}
      <WorkspaceBar
        state={state}
        project={project}
        worktreeTask={(focusProject?.worktree || state.agentProfiles.some(p => p.codexAccount)) && !newTaskOpen && !preview ? task : undefined}
        profiles={profiles}
        onProject={selectProject}
        onOpenProject={openProjectFolder}
        refreshing={refreshing}
        checkedNote={checkedNote}
        onRefresh={() => {
          if (refreshing) return;
          setRefreshing(true);
          setCheckedNote(false);
          void run(fetchHealth).finally(() => {
            setRefreshing(false);
            setCheckedNote(true);
            window.setTimeout(() => setCheckedNote(false), 6000);
          });
        }}
        onTasks={() => setTasksOpen((value) => !value)}
        onContext={() => setContextOpen((value) => !value)}
        onSettings={() => setSettingsOpen(true)}
      />
      {error ? <div className="error-banner" role="alert"><AlertTriangle size={15} /><span><b>{error.message}</b>{error.recoveryAction ? <small>{error.recoveryAction}</small> : null}{error.technicalDetails ? <details><summary>Technical details</summary>{error.technicalDetails}</details> : null}</span><button onClick={() => setError(undefined)} aria-label="Dismiss error"><X size={14} /></button></div> : null}
      {manualPathOpen ? <ManualPathPanel
        path={manualPath}
        issue={folderIssue}
        onPath={setManualPath}
        onCancel={() => { setManualPathOpen(false); setFolderIssue(undefined); }}
        onOpen={() => void openProjectPath(manualPath)}
      /> : null}
      {newVersion ? <div className="workspace-notice update-notice" role="status"><ArrowUpRight size={14} /><span><b>Version {newVersion} of agent_ctrl is available.</b> You have {state.appVersion}. Nothing is downloaded until you choose to.</span><a href={updatePage} target="_blank" rel="noreferrer">Open the download page</a><button onClick={() => { rememberDismissedUpdate(newVersion); setDismissedUpdate(newVersion); }} aria-label="Hide this notice">Not now</button></div> : null}
      {state.globalSettings.appMode !== "demo" && state.providerDiagnostics.length > 0 && !state.providerDiagnostics.some((diagnostic) => diagnostic.status === "ready") ? <div className="workspace-notice"><AlertTriangle size={14} /><span><b>No coding agent is ready.</b> Connect one before starting real work.</span><button onClick={() => setSettingsOpen(true)}>Open settings</button></div> : null}
      {notice ? <div className="workspace-notice" role="status"><Check size={14} /><span>{notice.text}</span>{notice.undo ? <button onClick={() => { const undo = notice.undo!; setNotice(undefined); void run(undo); }}>Undo</button> : null}<button onClick={() => setNotice(undefined)} aria-label="Dismiss notice"><X size={14} /></button></div> : null}
      {state.globalSettings.appMode !== "demo" && !state.liveAgentsEnabled ? <div className="workspace-notice safe-mode-notice"><ShieldCheck size={14} /><span><b>Safe mode: agents are switched off.</b> Tasks here are simulated. No agent is contacted and no file changes.</span>{state.policy?.liveExecutionBlocked ? <small>Set by your organization.</small> : <button onClick={() => setSettingsOpen(true)}>Switch agents on</button>}</div> : null}
      {exhaustedProfiles.length ? <div className="workspace-notice"><AlertTriangle size={14} /><span><b>{exhaustedProfiles.map((profile) => profile.label).join(" and ")} {exhaustedProfiles.length === 1 ? "is" : "are"} out of usage.</b> {exhaustedProfiles.length === profiles.length ? "No other agent is set up for this project, so a new task may still be given to an agent with no usage left." : `agent_ctrl will avoid ${exhaustedProfiles.length === 1 ? "it" : "them"} until usage resets.`}{usageResetNote(exhaustedProfiles)}</span><button onClick={() => setContextOpen(true)}>View usage</button></div> : null}
      {project?.status === "missing" ? <div className="workspace-notice"><FolderOpen size={14} /><span><b>This folder moved or is unavailable.</b> Locate it again or remove it from agent_ctrl.</span><button onClick={() => void locateMissingProject(project.id)}>Locate folder</button><button onClick={() => { if (confirm("Remove this project from agent_ctrl? Its files will not be deleted.")) void run(() => removeProject(project.id)); }}>Remove from agent_ctrl</button></div> : null}
      <div className={`cockpit-body ${contextOpen ? "context-visible" : ""}`}>
        <TaskRail
          className={tasksOpen ? "open" : ""}
          project={project}
          tasks={filteredTasks}
          hasTasks={tasks.length > 0}
          family={family}
          usage={<UsageStrip profiles={profiles} demo={state.globalSettings.appMode === "demo"} onOpen={() => setContextOpen(true)} />}
          selectedTask={preview || newTaskOpen ? undefined : task}
          search={taskSearch}
          onSearch={setTaskSearch}
          onTask={(taskId) => { setSelectedTaskId(taskId); setNewTaskOpen(false); setTasksOpen(false); }}
          onNew={() => { setNewTaskOpen(true); setTasksOpen(false); }}
          archivedCount={state.tasks.filter((candidate) => candidate.projectId === project?.id && candidate.archivedAt).length}
          onArchived={() => setSettingsOpen(true)}
        />
        <main className="workspace">
          {preview && !newTaskOpen ? (
            <PlanPreviewView
              preview={preview}
              profiles={state.agentProfiles}
              simulated={!state.liveAgentsEnabled && state.globalSettings.appMode !== "demo"}
              run={run}
              onApproved={(taskId) => { setSelectedTaskId(taskId); setNewTaskOpen(false); }}
              onCancelled={(prompt) => {
                const rows: WorktreeAssignment[] = preview.worktrees ? preview.steps.map(step => ({
                  profileId: step.profileId!, instruction: step.title, mode: step.mutating ? "may_modify" : "read_only",
                })) : [];
                setDraft({ projectId: preview.projectId, prompt, rows });
                setNewTaskOpen(true);
              }}
            />
          ) : newTaskOpen || !task ? (
            <NewTaskView
              key={project?.id}
              profiles={state.agentProfiles}
              simulated={!state.liveAgentsEnabled}
              project={project}
              selectedSkillIds={selectedSkillIds}
              initialPrompt={draft && draft.projectId === project?.id ? draft.prompt : ""}
              initialRows={draft && draft.projectId === project?.id ? draft.rows : []}
              run={run}
              onCreated={() => { setDraft(undefined); setNewTaskOpen(false); }}
            />
          ) : (
            <TaskWorkspace key={task.id} state={state} project={taskProject} task={task} run={run} onArchived={(archived) => setNotice({ text: `"${archived.title}" was archived. Archived tasks are listed at the foot of the task list and in Settings.`, undo: () => restoreTask(archived.id) })} />
          )}
        </main>
        {contextPresence.mounted ? <ContextRail
          motionState={contextPresence.state}
          closing={!contextOpen}
          onTransitionEnd={contextPresence.onTransitionEnd}
          state={state}
          project={focusProject}
          task={newTaskOpen ? undefined : task}
          profiles={profiles}
          selectedSkillIds={selectedSkillIds}
          setSelectedSkillIds={setSelectedSkillIds}
          run={run}
          onClose={() => setContextOpen(false)}
        /> : null}
        {contextPresence.mounted ? <button className={`context-backdrop ${contextPresence.state === "open" ? "open" : ""}`} data-panel-part="task-info" onClick={() => setContextOpen(false)} aria-label="Close Task info" tabIndex={-1} /> : null}
      </div>
      {settingsPresence.mounted ? <SettingsPanel state={state} project={project} run={run} issue={error} onClose={() => setSettingsOpen(false)} motionState={settingsPresence.state} closing={!settingsOpen} onTransitionEnd={settingsPresence.onTransitionEnd} /> : null}
    </div>
  );
}

function WorkspaceBar({ state, project, worktreeTask, profiles, refreshing, checkedNote, onProject, onOpenProject, onRefresh, onTasks, onContext, onSettings }: {
  state: AppState; project?: Project; worktreeTask?: Task; profiles: AgentProfile[]; refreshing: boolean; checkedNote: boolean; onProject(id: string): void; onOpenProject(): void; onRefresh(): void; onTasks(): void; onContext(): void; onSettings(): void;
}) {
  const current = worktreeTask?.steps.find(step => step.status === "running" || step.status === "awaiting_approval") ?? worktreeTask?.steps[0];
  const lead = state.agentProfiles.find((profile) => profile.id === (current?.profileId ?? project?.primaryAgentProfileId));
  const lock = project ? state.projectLocks[worktreeTask?.projectId ?? project.id] : undefined;
  const unavailable = profiles.filter((profile) => profile.health === "missing" || profile.health === "disabled").length;
  const inDemo = state.globalSettings.appMode === "demo";
  const activeProjects = state.projects.filter((candidate) => candidate.status === "active" &&
    (!candidate.worktree || candidate.id === project?.id || !state.projects.some(p => p.id === candidate.worktree?.parentId && p.status === "active")));
  const lastChecked = state.providerDiagnostics.map((diagnostic) => diagnostic.checkedAt).sort().pop();
  const refreshLabel = refreshing ? "Checking agents" : "Check agents again";
  const unavailableLabel = `${unavailable} ${unavailable === 1 ? "agent is" : "agents are"} unavailable`;
  return (
    <header className="workspace-bar">
      <button className="mobile-icon" onClick={onTasks} aria-label="Toggle tasks"><Menu size={16} /></button>
      <div className="wordmark"><Mark />agent_ctrl</div>
      <div className="bar-divider" />
      <div className="project-picker">
        <label className="project-select">
          <FolderGit2 size={15} />
          <select value={project?.id ?? ""} onChange={(event) => onProject(event.target.value)} aria-label="Current folder">
            {activeProjects.map((candidate) => <option value={candidate.id} key={candidate.id}>{candidate.name}{activeProjects.length > 1 && !inDemo ? ` (in ${parentFolderName(candidate.rootPath)})` : ""}</option>)}
          </select>
          <ChevronDown size={12} />
        </label>
        <button className="open-folder-button" onClick={onOpenProject} aria-label="Open folder" title="Open folder"><FolderOpen size={15} /><span>Open folder</span></button>
      </div>
      <span className="project-path" title={inDemo ? undefined : project?.rootPath}>{inDemo ? "Practice workspace" : worktreeTask ? state.projects.find(p => p.id === worktreeTask.projectId)?.worktree?.branch ?? shortPath(project?.rootPath) : shortPath(project?.rootPath)}</span>
      <div className="bar-status">
        {state.liveAgentsEnabled
          ? <StatusBadge tone="ok">Live</StatusBadge>
          : <button className="status-badge muted badge-button" onClick={onSettings} title="Agents are switched off. Tasks are simulated: no agent is contacted and no file changes. Open Settings to switch agents on.">Safe mode</button>}
        <button className="bar-stat bar-stat-button" onClick={onContext} title="See agents and how much usage each has left"><i className="dot ok" /><b>{lead?.label ?? "No agent"}</b></button>
        {lock?.holder ? <span className="bar-stat"><Lock size={12} />A file change is finishing</span> : null}
        <button className="icon-quiet" onClick={onRefresh} disabled={refreshing} aria-busy={refreshing} aria-label={refreshLabel} title={`${refreshLabel}${lastChecked ? `. Last checked at ${new Date(lastChecked).toLocaleTimeString()}` : ""}`}><RefreshCw size={14} className={refreshing ? "spinning" : undefined} /></button>
        {checkedNote ? <span className="bar-stat" role="status">Agents and usage checked just now</span> : null}
        <button className="icon-quiet" data-opens="settings" onClick={onSettings} aria-label="Open settings" title="Settings"><SettingsIcon size={15} /></button>
        <button className="details-button" data-opens="task-info" onClick={onContext} aria-label={unavailable ? `Open task info, ${unavailableLabel}` : "Open task info"}><PanelRight size={15} /><span>Task info</span>{unavailable ? <i title={unavailableLabel}>{unavailable}</i> : null}</button>
      </div>
    </header>
  );
}

function ManualPathPanel({ path, issue, onPath, onOpen, onCancel }: {
  path: string;
  issue?: string;
  onPath(value: string): void;
  onOpen(): void;
  onCancel(): void;
}) {
  return (
    <form className="manual-path-panel" onSubmit={(event) => { event.preventDefault(); onOpen(); }}>
      <FolderOpen size={16} />
      <span>
        <b>Open a folder by path</b>
        <small>{issue ?? "Paste an absolute folder path if the picker is not available."}</small>
      </span>
      <input value={path} onChange={(event) => onPath(event.target.value)} placeholder="C:\\Users\\you\\Projects\\my-app" aria-label="Folder path" autoFocus />
      <button type="submit">Open folder</button>
      <button type="button" onClick={onCancel} aria-label="Cancel folder path"><X size={14} /></button>
    </form>
  );
}

function TaskRail({ className, project, usage, family, tasks, hasTasks, selectedTask, search, onSearch, onTask, onNew, archivedCount, onArchived }: {
  usage: React.ReactNode; family: Project[]; className: string; project?: Project; tasks: Task[]; hasTasks: boolean; selectedTask?: Task; search: string; onSearch(value: string): void;
  onTask(id: string): void; onNew(): void; archivedCount: number; onArchived(): void;
}) {
  return (
    <aside className={`task-rail ${className}`}>
      <div className="rail-actions">
        <button className="new-task" onClick={onNew}><Plus size={14} />New task</button>
      </div>
      <label className="task-search"><Search size={14} /><input value={search} onChange={(event) => onSearch(event.target.value)} placeholder="Search tasks" /></label>
      <span className="section-label">Recent</span>
      <nav className="task-list">
        {tasks.map((task) => {
          const branch = family.find(p => p.id === task.projectId)?.worktree?.branch;
          const agent = task.steps[0]?.adapterId;
          return <button key={task.id} title={branch} className={`task-row ${task.id === selectedTask?.id ? "active" : ""}`} onClick={() => onTask(task.id)}>
            <StatusDot status={task.status} />
            <span><b>{task.title}</b><small>{branch && agent ? <><GitBranch size={11} /> {accountName(agent, task.steps[0]?.profileId)} · {friendlyStatus(task.status)}</> : <>{friendlyStatus(task.status)} · {startedAgo(task.createdAt)}</>}</small></span>
          </button>;
        })}
        {!tasks.length ? <div className="rail-empty">{hasTasks ? "No matching tasks." : "No tasks in this folder yet."}</div> : null}
      </nav>
      {archivedCount ? <button className="rail-archived" onClick={onArchived} title="Archived tasks are listed in Settings, where you can restore them">Archived tasks ({archivedCount})</button> : null}
      {usage}
      <div className="rail-footer">{project?.name ?? "No folder open"}</div>
    </aside>
  );
}

function NewTaskView({ project, profiles, simulated, selectedSkillIds, initialPrompt, initialRows, run, onCreated }: {
  initialRows: WorktreeAssignment[];
  profiles: AgentProfile[]; simulated: boolean;
  project?: Project; selectedSkillIds: string[]; initialPrompt: string; run(action: () => Promise<unknown>): Promise<void>; onCreated(): void;
}) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const [rows, setRows] = useState<WorktreeAssignment[]>(initialRows);
  const valid = prompt.trim() && project && rows.every(r => r.profileId && r.instruction.trim());
  const submit = () => {
    if (!valid || !project) return;
    void run(async () => { await createTaskPreview({ projectId: project.id, prompt, attachedSkillIds: selectedSkillIds, worktrees: rows.length ? rows : undefined }); setPrompt(""); onCreated(); });
  };
  return (
    <section className="empty-workspace">
      <Waves />
      <div className="empty-composer">
        <div className="empty-kicker"><FolderGit2 size={14} />{project?.name}</div>
        <h1>{project ? "Start a task" : "Open a folder to start"}</h1>
        {project && !project.worktree && <WorkflowChoice profiles={profiles} rows={rows} change={setRows} simulated={simulated} />}
        <div className="brief-box">
        <textarea aria-label="Task prompt" autoFocus value={prompt} onChange={(event) => setPrompt(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); } }} placeholder={rows.length ? "Describe the shared goal for these branches…" : "What would you like your agents to do?"} />
        <div className="composer-row">
          <span>{selectedSkillIds.length ? `${selectedSkillIds.length} instructions added` : rows.length ? rows.length === 1 ? "1 separate branch" : rows.length + " separate branches" : "Review the plan before work starts"}</span>
          <button className="primary-button" disabled={!valid} title="Show the plan for this request (Ctrl+Enter)" onClick={submit}><ArrowUp size={15} />Continue</button>
        </div>
        </div>
      </div>
    </section>
  );
}

function PlanPreviewView({ preview, profiles, simulated, run, onApproved, onCancelled }: {
  preview: TaskPreview; profiles: AgentProfile[]; simulated: boolean; run(action: () => Promise<unknown>): Promise<void>; onApproved(taskId: string): void; onCancelled(prompt: string): void;
}) {
  // Only helper steps can edit: the Lead's own planning and review steps never do.
  const editsFiles = preview.steps.some(step => step.mutating);
  const branches = preview.worktrees;
  const plan = preview.delegationPlan;
  const helperCount = plan?.workers.length ?? 0;
  const planSentence = plan
    ? `${plan.leadLabel} leads and checks the result. ${helperCount === 0 ? "No helpers are needed." : helperCount === 1 ? "One helper does the focused work." : `${helperCount} helpers do the focused work${plan.schedulingMode === "staged_saver" ? ", one at a time" : ""}.`}`
    : "";
  const outOfUsage = [...new Set((plan ? [plan.leadProfileId, ...plan.workers.map((worker) => worker.profileId)] : [])
    .map((profileId) => profiles.find((profile) => profile.id === profileId))
    .filter((profile): profile is AgentProfile => Boolean(profile) && selectQuotaViewModel(profile!.limits).allExhausted)
    .map((profile) => profile.label))];
  return (
    <section className="task-workspace">
      <TaskHeader title={preview.title} status="plan ready" meta={branches ? ["Parallel worktrees", "Independent agents", "Nothing has started yet"] : [`${preview.delegationPlan?.leadLabel ?? "Automatic lead"} leads`, `${preview.delegationPlan?.workers.length ?? 0} helpers`, "Nothing has started yet"]} />
      <div className="scroll-pane plan-pane">
        <div className="conversation-turn operator"><Avatar icon={<MessageSquare size={12} />} /><div><TurnLabel>You</TurnLabel><p>{preview.prompt}</p></div></div>
        <section className="preview-card">
          <div className="preview-title"><Workflow size={15} /><b>Who will do what</b><StatusBadge tone="notice">READY</StatusBadge></div>
          {branches ? <p>{branches.simulated ? "Simulated branches. No files will be created." : "Start creates separate Git worktrees from commit " + branches.base.slice(0, 8) + ". Local edits stay in the original folder. Branches are never merged automatically."}</p> : <p>{planSentence}</p>}
          <div className="worker-preview-list">
            {branches && preview.steps.map((step, i) => <div key={step.id} className="branch-preview"><GitBranch size={16}/><div><b>{profiles.find(p => p.id === step.profileId)?.label} · {step.mutating ? "Edit with approval" : "Read only"}</b><p>{step.title}</p><code>{branches.branches[i]}</code></div></div>)}
            {preview.delegationPlan?.workers.map((worker) => (
              <div className="worker-preview" key={worker.id}>
                <span>Helper {worker.slot}</span><b>{friendlyStepTitle(worker.title)}</b>
                <label className="worker-agent">Agent for this step
                  <select aria-label={`Agent for helper ${worker.slot}`} value={worker.profileId ?? ""} onChange={(event) => void run(() => updateTaskPreview(preview.id, { workerOverrides: [{ assignmentId: worker.id, profileId: event.target.value }] }))}>
                    {profiles.filter((profile) => profile.enabled).map((profile) => <option key={profile.id} value={profile.id}>{profile.label}</option>)}
                  </select>
                </label>
                <p>{worker.expectedOutput}</p>{unfitNote(worker, profiles) ? <small className="critical-text" role="status">{unfitNote(worker, profiles)}</small> : null}<small>{worker.routeDecision.fallback ? `Fallback: no better agent was available for this step, so ${worker.routeDecision.selectedLabel ?? agentName(worker.adapterId)} was chosen anyway.` : plainReason(worker.quotaRationale)}</small>
              </div>
            ))}
          </div>
          {preview.delegationPlan?.deferred.length ? <div className="avoid-list">{preview.delegationPlan.deferred.slice(0, 5).map((item) => <span key={`${item.label}-${item.reason}`}>Not used: {plainReason(item.reason, item.label)}</span>)}</div> : null}
        </section>
        <section className="inline-action">
          <div><ShieldCheck size={15} /><b>Start this plan</b><span>YOUR CHOICE</span></div>
          <p>{branches ? "Read-only agents start together. Each writer waits for approval on its branch." : editsFiles ? "This plan includes a step that can edit files. You are asked once, before that step starts. If you allow it, the agent can edit files and run commands in this folder until the step ends." : "This plan does not edit files. Agents will inspect and explain."}</p>
          {outOfUsage.length ? <p className="simulation-note">{outOfUsage.join(" and ")} {outOfUsage.length === 1 ? "has" : "have"} no usage left. If you start this plan, {outOfUsage.length === 1 ? "it" : "they"} will still be used and may stop early.</p> : null}
          {simulated ? <p className="simulation-note">Agents are switched off, so this run will be a simulation and nothing will be sent to an agent. To run real agents, turn on "Run connected agents" in Settings.</p> : null}
          <div className="action-buttons">
            <button className="primary-button" onClick={() => void run(async () => { const task = await approveTaskPreview(preview.id); onApproved(task.id); })}><Check size={14} />Start</button>
            <button onClick={() => void run(async () => { await cancelTaskPreview(preview.id); onCancelled(preview.prompt); })}><X size={14} />Cancel</button>
          </div>
        </section>
      </div>
    </section>
  );
}

function TaskWorkspace({ state, project, task, run, onArchived }: {
  state: AppState; project?: Project; task: Task; run(action: () => Promise<unknown>): Promise<void>; onArchived(task: Task): void;
}) {
  const [tab, setTab] = useState<WorkspaceTab>("conversation");
  const view = selectMissionView(state, task);
  const draft = composerDrafts.get(task.id);
  const [message, setMessage] = useState(draft?.message ?? "");
  const [mode, setMode] = useState<MessageMode>(draft?.mode ?? "read_only");
  const [sessionId, setSessionId] = useState<string | undefined>(draft?.sessionId);
  const [showOptions, setShowOptions] = useState(false);
  useEffect(() => { composerDrafts.set(task.id, { message, mode, sessionId }); }, [task.id, message, mode, sessionId]);
  const leadStep = task.steps.find((step) => step.orchestrationRole === "lead" || step.orchestrationRole === "judge");
  const currentSessions = view.sessions.filter(s => task.steps.some(step => step.sessionId === s.id) || !s.stepId);
  const defaultSession = currentSessions.find((session) => session.id === leadStep?.sessionId) ?? currentSessions[0];
  const selectedSession = currentSessions.find((session) => session.id === sessionId) ?? defaultSession;
  const nextAction = selectNextAction(state, project?.id, task.id);
  const lock = project ? state.projectLocks[project.id] : undefined;
  const lead = task.steps.find(s => s.status === "running" || s.status === "awaiting_approval") ??
    task.steps.find(s => s.orchestrationRole === "lead" && s.status !== "cancelled") ?? task.steps[0];
  const runningSessions = view.sessions.filter((session) => session.status === "running");
  const [stopNote, setStopNote] = useState<string>();
  const taskApprovalIds = new Set(state.approvals.filter((approval) => approval.taskId === task.id).map((approval) => approval.id));
  const queuedBehindAnotherChange = (lock?.queue ?? []).some((entry) => taskApprovalIds.has(entry.approvalId));
  // Allowed before its turn: the request is neither waiting for an answer nor holding or queued for the writer lock.
  const allowedBeforeItsTurn = state.approvals.some((approval) =>
    approval.taskId === task.id && approval.status === "approved" && lock?.holder?.approvalId !== approval.id && !(lock?.queue ?? []).some((entry) => entry.approvalId === approval.id));
  const inProgress = ["queued", "planning", "running", "awaiting_approval"].includes(task.status);
  const send = () => {
    if (!selectedSession || !message.trim()) return;
    // `run` reports a failure itself and does not throw, so the text is cleared inside it, only after the message was accepted.
    void run(async () => { await sendSessionMessage(selectedSession.id, { text: message.trim(), mode }); setMessage(""); });
  };
  return (
    <section className="task-workspace">
      <TaskHeader
        title={task.title}
        status={task.status.replace("_", " ")}
        meta={[...(project?.worktree ? [(project.worktree.simulated ? "Simulated · " : "") + project.worktree.branch] : []), `Agent: ${state.agentProfiles.find(p => p.id === lead?.profileId)?.label ?? agentName(lead?.adapterId ?? "codex")}`, friendlyStatus(task.status), ...(queuedBehindAnotherChange ? ["Waiting for another change to finish"] : allowedBeforeItsTurn ? ["Allowed. Starts when the step before it has finished"] : lock?.holder ? ["Finishing an approved file change"] : []), ...(stopNote ? [stopNote] : [])]}
        actions={<>{!runningSessions.length && !project?.worktree ? <button className="quiet-button" title="Ask for a new plan for the same request. This task stays open." onClick={() => void run(() => replanTask(task.id))}><GitBranch size={14} />Plan again</button> : null}{runningSessions.map((session) => <button key={session.id} className="quiet-button" onClick={() => void run(async () => { const result = await interruptSession(session.id); setStopNote(result.interrupted ? `${agentName(session.adapterId)} was stopped.` : `${agentName(session.adapterId)} had nothing running, so nothing was stopped.`); })}><Square size={14} />Stop {agentName(session.adapterId)}</button>)}{["failed", "interrupted", "running", "awaiting_approval"].includes(task.status) ? <button className="quiet-button" title="Stops every agent on this task and cancels requests waiting for you, so the task can continue safely." onClick={() => void run(async () => { await recoverTask(task.id); setStopNote("Recovered: its agents were stopped and waiting requests were cancelled"); })}><RefreshCw size={14} />Recover</button> : null}<button className="quiet-button" disabled={inProgress} title={inProgress ? "This task is still working or waiting for you. Stop it before archiving." : "Move this task out of the list. You can restore it from Settings."} onClick={() => void run(async () => { await archiveTask(task.id); onArchived(task); })}>Archive</button></>}
      />
      <HandoverLine state={state} task={task} />
      {project?.worktree && !project.worktree.simulated && <details className="branch-details">
        <summary><GitBranch size={14}/> {project.worktree.branch}</summary>
        <code>{project.rootPath}</code>
        <span>Started from {project.worktree.base.slice(0, 8)}. Review the diff in Changes before merging in Git.</span>
      </details>}
      <div className="workspace-tabs">
        {(["conversation", "diff", "logs"] as WorkspaceTab[]).map((item) => <button key={item} className={tab === item ? "active" : ""} onClick={() => setTab(item)}>{item === "conversation" ? <MessageSquare size={13} /> : item === "diff" ? <FileCode2 size={13} /> : <Terminal size={13} />}{tabLabel(item)}</button>)}
      </div>
      <div className="scroll-pane">
        {tab === "conversation" ? <ConversationView profiles={state.agentProfiles} task={task} view={view} nextAction={nextAction} run={run} simulated={!state.liveAgentsEnabled && state.globalSettings.appMode !== "demo"} /> : null}
        {tab === "diff" ? <DiffView artifacts={view.artifacts} /> : null}
        {tab === "logs" ? <LogsView logs={view.logs} /> : null}
      </div>
      <form className="task-composer" onSubmit={(event) => { event.preventDefault(); send(); }}>
        <div className="composer-mode">
          <button type="button" className={mode === "read_only" ? "active" : ""} onClick={() => setMode("read_only")} title="The agent can answer and inspect files, but cannot edit them">Ask</button>
          <button type="button" className={mode === "may_modify" ? "active warning" : ""} onClick={() => setMode("may_modify")} title="The agent can propose edits; you approve before they happen">Edit files</button>
          <button type="button" className="more-options" onClick={() => setShowOptions((value) => !value)}>More options</button>
        </div>
        {showOptions ? <label className="agent-target">Send to <select value={selectedSession?.id ?? ""} onChange={(event) => setSessionId(event.target.value)} aria-label="Choose agent">
          {currentSessions.map((session) => <option key={session.id} value={session.id}>{sessionOptionLabel(session, task)}</option>)}
        </select></label> : null}
        <textarea aria-label="Message" value={message} onChange={(event) => setMessage(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); } }} placeholder={selectedSession ? mode === "read_only" ? "Ask a question about this task..." : "Describe the change you want..." : "No agent is available yet."} disabled={!selectedSession} />
        <button className="send-button" disabled={!selectedSession || !message.trim()} aria-label="Send message"><Send size={15} /></button>
        <small>{mode === "read_only" ? "This cannot change your files." : "You will approve before files or commands are changed."}</small>
      </form>
    </section>
  );
}

function ConversationView({ task, view, nextAction, run, simulated, profiles }: {
  profiles: AgentProfile[];
  task: Task; view: ReturnType<typeof selectMissionView>; nextAction: ReturnType<typeof selectNextAction>; run(action: () => Promise<unknown>): Promise<void>; simulated: boolean;
}) {
  const visibleMessages = view.messages.filter((message) =>
    message.role !== "system" &&
    !isInternalAgentPrompt(message.content) &&
    !(message.role === "operator" && message.content.trim() === task.prompt.trim())
  );
  const leadsTask = (sessionId: string) => {
    const stepId = view.sessions.find((session) => session.id === sessionId)?.stepId;
    const role = task.steps.find((step) => step.id === stepId)?.orchestrationRole;
    return role === "lead" || role === "judge";
  };
  const speaker = (message: (typeof visibleMessages)[number]) =>
    message.role === "assistant" ? `${accountName(message.adapterId, view.sessions.find(s => s.id === message.sessionId)?.profileId)}${leadsTask(message.sessionId) ? " (Lead)" : ""}`
      : message.role === "operator" ? "You"
      : message.role === "tool" ? "Tool output"
      : message.role;
  const lastVerdict = task.leadVerdicts?.at(-1)?.verdict;
  const leadWantsMore = lastVerdict === "ask_human" || lastVerdict === "escalate" || lastVerdict === "request_worker_pass";
  const actionKey = nextAction.kind === "approval" ? nextAction.approval.id : nextAction.kind === "handover" ? nextAction.handover.id : nextAction.kind;
  return (
    <div className="conversation">
      <div className="conversation-turn operator"><Avatar icon={<MessageSquare size={12} />} /><div><TurnLabel>You</TurnLabel><p>{task.prompt}</p></div></div>
      {visibleMessages.map((message) => <div className={`conversation-turn ${message.role}`} key={message.id}><Avatar icon={message.role === "operator" ? <MessageSquare size={12} /> : message.role === "tool" ? <Terminal size={12} /> : <Bot size={12} />} /><div><TurnLabel>{speaker(message)}</TurnLabel><p>{friendlyMessage(message.content)}</p></div></div>)}
      {!visibleMessages.length ? task.steps.filter((step) => step.notes).map((step) => <div className="conversation-turn assistant" key={step.id}><Avatar icon={<Bot size={12} />} /><div><TurnLabel>{agentName(step.adapterId)}{step.orchestrationRole === "lead" || step.orchestrationRole === "judge" ? " (Lead)" : ""}</TurnLabel><p>{friendlyMessage(step.notes ?? "")}</p></div></div>) : null}
      {task.leadVerdicts?.map((verdict) => <div className="verdict" key={verdict.id}><TurnLabel>Lead</TurnLabel> <b>{verdictPhrase(verdict.verdict)}</b><p>{verdict.rationale}</p></div>)}
      <NextActionCard profiles={profiles} key={actionKey} action={nextAction} run={run} simulated={simulated} />
      {nextAction.kind === "none" && task.status === "completed" ? (leadWantsMore
        ? <div className="mission-failed"><AlertTriangle size={16} /><b>{lastVerdict === "request_worker_pass" ? "The Lead asked for another pass" : "The Lead needs your input"}</b><span>The agents have stopped. Read the Lead's note above, then reply below to continue.</span></div>
        : <div className="mission-complete"><Check size={16} /><b>Task complete</b><span>Nothing is waiting for you.</span></div>) : null}
      {nextAction.kind === "none" && (task.status === "failed" || task.status === "interrupted") ? <div className="mission-failed"><AlertTriangle size={16} /><b>This task stopped</b><span>Your completed work is saved. Use Recover above to stop stale work and prepare a safe continuation.</span></div> : null}
    </div>
  );
}

function NextActionCard({ action, run, simulated, profiles }: {
  profiles: AgentProfile[];
  action: ReturnType<typeof selectNextAction>; run(action: () => Promise<unknown>): Promise<void>; simulated: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [reason, setReason] = useState("");
  const cardRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    const typing = active instanceof HTMLElement && (["TEXTAREA", "INPUT", "SELECT"].includes(active.tagName) || active.isContentEditable);
    const hasText = active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement ? active.value.trim().length > 0 : false;
    // An empty, auto-focused box does not count as typing. Focus lands on the card so a stray Enter cannot approve anything.
    if (!typing || !hasText) cardRef.current?.focus({ preventScroll: true });
  }, []);
  if (action.kind === "none" || action.kind === "preview") return null;
  if (action.kind === "handover") {
    const handover = action.handover;
    if (handover.quota && !handover.suggestedAdapterId) return <section className="inline-action handover"><div><Workflow size={15}/><b>Waiting for capacity</b></div><p>No other agent on this team has confirmed capacity. Check usage again after a reset or change your team in Task info.</p><div className="action-buttons"><button className="primary-button" onClick={() => void run(fetchHealth)}>Check again</button><button onClick={() => void run(() => dismissHandover(handover.id))}>Not now</button></div></section>;
    const sameAgent = handover.suggestedProfileId ? handover.suggestedProfileId === handover.profileId :
      Boolean(handover.suggestedAdapterId) && handover.suggestedAdapterId === handover.adapterId;
    const stopUnconfirmed = handover.summary.match(/([^.]*did not confirm that it stopped\.)/i)?.[1]?.trim();
    return <section className="inline-action handover"><div><Workflow size={15} /><b>{sameAgent ? "Continue this task" : "Continue with another agent"}</b><span>YOUR CHOICE</span></div><p>{handover.quota ? handover.quota.reason + " An agent is available to continue." : handoverOpening(handover)}</p>{stopUnconfirmed ? <p className="simulation-note">{stopUnconfirmed} Check that no agent is still running before you continue.</p> : null}<p className="muted">{friendlyRouteReason(handover.suggestedReason, handover.suggestedAdapterId)}</p><div className="action-buttons"><button className="primary-button" onClick={() => void run(() => continueHandover(handover.id))}><Play size={14} />Continue with {accountName(handover.suggestedAdapterId ?? "agent", handover.suggestedProfileId)}</button><button onClick={() => void run(() => dismissHandover(handover.id))}><X size={14} />Not now</button></div></section>;
  }
  const approval = action.approval;
  const label = profiles.find(p => p.id === approval.profileId && p.codexAccount)?.label ?? accountName(approval.adapterId, approval.profileId);
  const defaultText = approval.action.kind === "agent_turn" ? approval.action.prompt : approval.description;
  // Only an agent's request text can be edited. A command, a file change or a network call is what it is.
  const editable = approval.action.kind === "agent_turn";
  return (
    <section className="inline-action approval-card" ref={cardRef} tabIndex={-1} aria-label={approvalTitle(approval, label)}>
      <div><ShieldCheck size={15} /><b>{approvalTitle(approval, label)}</b><span>YOUR CHOICE</span></div>
      {editing ? <textarea value={text || defaultText} onChange={(event) => setText(event.target.value)} aria-label="Edit request" /> : <p className="approval-summary">{approvalConsequence(approval, label)}</p>}
      {simulated ? <p className="simulation-note">Agents are switched off, so allowing this only simulates the step. No agent is contacted and no file changes.</p> : null}
      <div className="risk-tags">{approval.risks.map((risk) => <span key={risk}>{riskLabel(risk)}</span>)}</div>
      <div className="action-buttons">
        {editing ? <button className="primary-button" onClick={() => void run(async () => { await updateApproval(approval.id, approval.action.kind === "agent_turn" ? { prompt: text || defaultText } : { description: text || defaultText }); setEditing(false); })}><Check size={14} />Save request</button> : <button className="primary-button" onClick={() => void run(() => approveRequest(approval.id))}><Check size={14} />Allow once</button>}
        <button onClick={() => void run(() => denyRequest(approval.id, { reason: reason || "Not allowed by the user." }))}><X size={14} />Don't allow</button>
        {editable ? <button onClick={() => { setText(defaultText); setEditing((value) => !value); }}><Pencil size={14} />Edit request</button> : null}
        <input className="deny-reason" value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Add a reason (optional)" />
      </div>
    </section>
  );
}

function DiffView({ artifacts }: { artifacts: SessionArtifact[] }) {
  const changes = artifacts.filter((artifact) => artifact.type === "file_change");
  if (!changes.length) return <HonestEmpty icon={<FileCode2 size={20} />} title="No file changes were detected for this task." body="agent_ctrl compares the project folder before and after each step that may edit files, and lists here what changed. Files that Git ignores are left out." />;
  return <div className="diff-list">{changes.map((artifact) => <section className="diff-file" key={artifact.id}><div><b>{artifact.path ?? artifact.title}</b><StatusBadge tone={artifact.confidence === "provider" ? "ok" : "notice"}>{confidenceLabel(artifact.confidence)}</StatusBadge></div>{artifact.diff ? <pre>{artifact.diff}</pre> : <p>{artifact.summary ?? "The agent reported a change to this file without saying what changed."}</p>}</section>)}</div>;
}

function LogsView({ logs }: { logs: SessionEvent[] }) {
  const [level, setLevel] = useState("all");
  const filtered = level === "all" ? logs : logs.filter((event) => event.level === level);
  return <div className="logs-view"><div className="log-filter"><span>Filters</span><select value={level} onChange={(event) => setLevel(event.target.value)}><option value="all">All levels</option><option value="info">Info</option><option value="success">Success</option><option value="stdout">Output</option><option value="stderr">Error output</option><option value="warning">Warnings</option><option value="error">Errors</option></select></div>{filtered.map((event) => <div className={`log-line ${event.level}`} key={event.id}><time>{new Date(event.createdAt).toLocaleTimeString()}</time><b>{agentName(event.adapterId)}</b><span>{event.message}</span></div>)}{!filtered.length ? <HonestEmpty icon={<Terminal size={20} />} title="No events" body="Agent runtime events will appear here." /> : null}</div>;
}

function ContextRail({ motionState, closing, onTransitionEnd, state, project, task, profiles, selectedSkillIds, setSelectedSkillIds, run, onClose }: {
  motionState: PresenceState; closing: boolean; onTransitionEnd(event: React.TransitionEvent<HTMLElement>): void; state: AppState; project?: Project; task?: Task; profiles: AgentProfile[]; selectedSkillIds: string[]; setSelectedSkillIds(ids: string[]): void; run(action: () => Promise<unknown>): Promise<void>; onClose(): void;
}) {
  const [showSkills, setShowSkills] = useState(false);
  const [showPool, setShowPool] = useState(false);
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [ollamaSearch, setOllamaSearch] = useState<"idle" | "searching" | "failed" | "empty" | "found">("idle");
  const inDemo = state.globalSettings.appMode === "demo";
  const nowMs = useNow(30 * 1000);
  const helperLimit = project?.orchestration.maxWorkerCount;
  const findOllamaModels = () => {
    if (ollamaSearch === "searching") return;
    setOllamaSearch("searching");
    fetchOllamaModels()
      .then((models) => {
        const local = models.filter((model) => model.local).map((model) => model.name);
        setOllamaModels(local);
        setOllamaSearch(local.length ? "found" : "empty");
      })
      .catch(() => { setOllamaModels([]); setOllamaSearch("failed"); });
  };
  const attachedIds = task?.attachedSkillIds ?? selectedSkillIds;
  const toggleSkill = (skillId: string) => {
    const next = toggleId(attachedIds, skillId);
    if (task) void run(() => attachTaskSkills(task.id, { skillIds: next }));
    else setSelectedSkillIds(next);
  };
  const toggleProfile = (profileId: string) => {
    if (!project) return;
    void run(() => updateProjectOrchestration(project.id, { workerProfileIds: toggleId(project.orchestration.workerProfileIds, profileId) }));
  };
  return (
    <aside className={`context-rail ${motionState === "open" ? "open" : ""}`} data-panel="task-info" role="dialog" aria-modal="true" aria-label="Task info" tabIndex={-1} inert={closing} onTransitionEnd={onTransitionEnd}>
      <button className="context-close" onClick={onClose} aria-label="Close Task info"><X size={15} /></button>
      <header className="context-header"><b>Task info</b><span>Agents, usage, and instructions</span></header>
      <ContextSection title="Agents">
        {project?.worktree && <div className="branch-label"><GitBranch size={14}/>{project.worktree.branch}</div>}
        <div className="lead-node">{project?.worktree ? "Agent" : "Lead"} · {state.agentProfiles.find(p => p.id === task?.steps.find(s => s.orchestrationRole === "lead" || project?.worktree)?.profileId)?.label ?? task?.delegationPlan?.leadLabel ?? state.agentProfiles.find((profile) => profile.id === project?.primaryAgentProfileId)?.label ?? "None"}</div>
        {task?.delegationPlan?.workers.length ? <div className="delegate-arrow">delegates to</div> : null}
        {(task?.delegationPlan?.workers ?? []).map((worker) => <div className="worker-node" key={worker.id}><b>{worker.routeDecision.selectedLabel ?? agentName(worker.adapterId)}</b><StatusDot status={worker.status === "blocked" || worker.status === "skipped" ? "failed" : worker.status === "planned" ? "queued" : worker.status} /><span>{friendlyStatus(worker.status)}</span></div>)}
        {!task?.delegationPlan?.workers.length ? <span className="muted">No helpers assigned.</span> : null}
      </ContextSection>
      <ContextSection title="Usage">
        <p className="pool-note">Auto handover at {HANDOVER_RESERVE}% remaining in either window. A new writer always needs approval.</p>
        {profiles.map((profile) => <ProfileQuota key={profile.id} profile={profile} inDemo={inDemo} nowMs={nowMs} />)}
      </ContextSection>
      <ContextSection title="Helpers" action={<button onClick={() => setShowPool((value) => !value)}>{showPool ? "Done" : "Edit"}</button>}>
        {state.agentProfiles.filter((profile) => profile.enabled).map((profile) => <label className="pool-row" key={profile.id}><input type="checkbox" checked={project?.orchestration.workerProfileIds.includes(profile.id) ?? false} disabled={!showPool} onChange={() => toggleProfile(profile.id)} /><span>{profile.label}</span><small>{executionModeLabel(profile.executionMode)}{profile.health === "ready" ? "" : ` / ${friendlyStatus(profile.health)}`}</small></label>)}
        {helperLimit ? <p className="pool-note">Up to {helperLimit} {helperLimit === 1 ? "helper works" : "helpers work"} on a task. Changes here apply to new plans.{project && !project.orchestration.workerProfileIds.length ? " No helper is ticked, so the Lead does every step itself." : ""}</p> : null}
        {showPool ? <button className="discover-ollama" disabled={ollamaSearch === "searching"} aria-busy={ollamaSearch === "searching"} onClick={findOllamaModels}><RefreshCw size={13} className={ollamaSearch === "searching" ? "spinning" : undefined} />{ollamaSearch === "searching" ? "Looking for local models..." : "Find local Ollama models"}</button> : null}
        {showPool && ollamaSearch === "failed" ? <p className="pool-note" role="status">Ollama is not running. Start Ollama, then look again.</p> : null}
        {showPool && ollamaSearch === "empty" ? <p className="pool-note" role="status">No local models found. Pull a model in Ollama, then look again.</p> : null}
        {ollamaModels.map((model) => {
          const added = state.agentProfiles.some((profile) => profile.providerType === "ollama" && profile.model === model);
          return <button className="model-row" key={model} disabled={added} onClick={() => void run(() => createProfile({ providerType: "ollama", label: `Ollama ${model}`, model, enabled: true }))}>{added ? <Check size={12} /> : <Plus size={12} />}{model}{added ? " (added)" : ""}</button>;
        })}
      </ContextSection>
      <ContextSection title="Instructions" action={<button onClick={() => setShowSkills((value) => !value)}>{showSkills ? "Done" : "Edit"}</button>}>
        {state.skillDefinitions.filter((skill) => attachedIds.includes(skill.id)).map((skill) => <div className="skill-row" key={skill.id}><StatusDot status="completed" /><span><b>{skill.title}</b><small title={skill.description}>{skill.description || skill.sourceKind}</small></span></div>)}
        {!attachedIds.length ? <span className="muted">No special instructions.</span> : <p className="pool-note">Agents are given each instruction's name and short description, not its full text.</p>}
        {showSkills ? <div className="skill-picker">{state.skillDefinitions.map((skill) => <label key={skill.id} title={skill.description}><input type="checkbox" checked={attachedIds.includes(skill.id)} onChange={() => toggleSkill(skill.id)} />{skill.title}</label>)}</div> : null}
      </ContextSection>
    </aside>
  );
}

function ProfileQuota({ profile, inDemo, nowMs }: { profile: AgentProfile; inDemo: boolean; nowMs: number }) {
  const vm = selectQuotaViewModel(profile.limits);
  const windows = usageWindows(profile);
  const age = inDemo ? undefined : figureAge(profile.limits, nowMs);
  const source = inDemo
    ? { tag: "DEMO", meaning: "Made-up figures for practice" }
    : age?.earlier
      ? { tag: "EARLIER", meaning: "Reported by the agent's own service earlier" }
    : profile.limits.source === "provider"
      ? { tag: "LIVE", meaning: "Reported by the agent's own service" }
      : profile.limits.source === "configured"
        ? { tag: "MANUAL", meaning: "A figure set in agent_ctrl's configuration, not reported by the agent" }
        : { tag: "UNKNOWN", meaning: "This agent does not report how much usage is left" };
  return <div className="quota-card"><div><b>{profile.label}</b><span title={source.meaning}>{source.tag}</span></div><small className="quota-source">{source.meaning}.</small>{age ? <small className={`quota-source quota-age ${age.earlier ? "critical-text" : ""}`} role={age.earlier ? "status" : undefined}>{age.words}</small> : null}{profile.limits.configuredIgnored && !inDemo ? <small className="quota-source">A figure is also set in the configuration. It is not used while the agent reports its own.</small> : null}{profile.limits.configIssue && !inDemo ? <small className="quota-source critical-text">{profile.limits.configIssue}</small> : null}{profile.authStatus === "unauthenticated" ? <p className="critical-text">Sign in required</p> : vm.grouped ? profile.limits.provider?.groups?.map((group) => <div className="quota-group" key={group.label}><b>{group.label}</b>{group.buckets.map((bucket) => <QuotaBar key={`${group.label}-${bucket.id ?? bucket.label}`} label={`${bucket.label}${bucket.disabled ? " (unavailable)" : ""}`} percent={bucket.remainingPercent} disabled={bucket.disabled} resetAt={bucket.resetAt} />)}</div>) : windows.map((w, i) => <QuotaBar key={i} {...w}/>)}</div>;
}

function QuotaBar({ label, percent, disabled, resetAt }: { label: string; percent: number; disabled?: boolean; resetAt?: string }) {
  const reset = formatReset(resetAt);
  return <div className={`quota-bar ${disabled ? "disabled" : percent <= HANDOVER_RESERVE ? "near-limit" : ""}`}><span>{label}</span><b>{formatPercent(percent)}% remaining</b><div><i style={{ width: `${Math.max(0, Math.min(100, percent))}%` }} /></div>{reset ? <small>Resets {reset}</small> : null}</div>;
}

function TaskHeader({ title, status, meta, actions }: { title: string; status: string; meta: string[]; actions?: React.ReactNode }) {
  return <header className="task-header"><div className="title-row"><StatusDot status={status.includes("complete") ? "completed" : status.includes("fail") ? "failed" : "running"} /><h1>{title}</h1><span>{status}</span>{actions ? <div className="header-actions">{actions}</div> : null}</div><div className="task-meta">{meta.map((item) => <span key={item}>{item}</span>)}</div></header>;
}

function ContextSection({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  return <section className="context-section"><div className="context-title"><span>{title}</span>{action}</div>{children}</section>;
}

function HonestEmpty({ icon, title, body }: { icon: React.ReactNode; title: string; body: string }) {
  return <div className="honest-empty">{icon}<b>{title}</b><span>{body}</span></div>;
}

function Avatar({ icon }: { icon: React.ReactNode }) { return <span className="avatar">{icon}</span>; }
function TurnLabel({ children }: { children: React.ReactNode }) { return <span className="turn-label">{children}</span>; }
function StatusBadge({ children, tone }: { children: React.ReactNode; tone: "ok" | "notice" | "muted" }) { return <span className={`status-badge ${tone}`}>{children}</span>; }
function StatusDot({ status }: { status: string }) { return <i className={`status-dot ${status}`} title={status} />; }
/** The current time, refreshed on an interval so that "checked 2 min ago" keeps counting while a panel is open. */
function useNow(everyMs: number) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), everyMs);
    return () => window.clearInterval(timer);
  }, [everyMs]);
  return nowMs;
}
function formatPercent(value: number) { return Number.isInteger(value) ? String(value) : value.toFixed(1); }
function formatReset(resetAt?: string) {
  if (!resetAt) return undefined;
  const time = new Date(resetAt);
  if (Number.isNaN(time.getTime())) return undefined;
  const sameDay = time.toDateString() === new Date().toDateString();
  return sameDay
    ? `at ${time.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
    : `on ${time.toLocaleDateString([], { month: "short", day: "numeric" })} at ${time.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}
function usageResetNote(profiles: AgentProfile[]) {
  const times = profiles
    .flatMap((profile) => [profile.limits.resetAt, ...(profile.limits.provider?.groups ?? []).flatMap((group) => group.buckets.map((bucket) => bucket.resetAt))])
    .filter((value): value is string => Boolean(value) && !Number.isNaN(new Date(value as string).getTime()) && new Date(value as string).getTime() > Date.now())
    .sort((left, right) => new Date(left).getTime() - new Date(right).getTime());
  const reset = formatReset(times[0]);
  return reset ? ` The next reset is ${reset}.` : "";
}
function unfitNote(worker: { mutating: boolean; profileId?: string; adapterId: string }, profiles: AgentProfile[]) {
  const profile = profiles.find((candidate) => candidate.id === worker.profileId);
  if (!profile) return undefined;
  if (profile.health === "missing") return `${profile.label} is not installed, so this step cannot run.`;
  if (profile.authStatus === "unauthenticated") return `${profile.label} needs you to sign in before this step can run.`;
  if (worker.mutating && (profile.executionMode === "managed_read_only" || profile.executionMode === "interactive_handoff" || !profile.capabilities.approvalGatedMutation)) {
    return `${profile.label} can review but cannot edit files here. This step will stop when it starts.`;
  }
  if (selectQuotaViewModel(profile.limits).allExhausted) return `${profile.label} has no usage left.`;
  return undefined;
}
/** A long path with its middle left out, so that both the drive and the folder itself stay readable. */
function shortPath(rootPath?: string) {
  if (!rootPath || rootPath.length <= 56) return rootPath;
  const parts = rootPath.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 4) return rootPath;
  const separator = rootPath.includes("\\") ? "\\" : "/";
  return `${parts[0]}${separator}...${separator}${parts.slice(-2).join(separator)}`;
}
/** When a task was started, in the words the task list shows: "just now", "5 min ago", "3 h ago", or the date. */
function startedAgo(createdAt: string) {
  const minutes = Math.floor((Date.now() - new Date(createdAt).getTime()) / 60000);
  if (!Number.isFinite(minutes) || minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
  return `on ${new Date(createdAt).toLocaleDateString([], { month: "short", day: "numeric" })}`;
}
function parentFolderName(rootPath: string) {
  const parts = rootPath.split(/[\\/]+/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 2] : rootPath;
}
function plainReason(reason: string, label?: string) {
  const subject = label ?? "This agent";
  if (/lacks write approval capability/i.test(reason)) return `${subject} cannot edit files here.`;
  if (/was explicitly excluded/i.test(reason)) return `${subject} was left out of this step.`;
  if (/is available for this phase/i.test(reason)) return reason.replace(/ is available for this phase\.?/i, " is available for this step.");
  if (/0% remaining|out of usage|exhausted/i.test(reason)) return `${subject} has no usage left.`;
  if (/not installed|missing/i.test(reason)) return `${subject} is not installed.`;
  if (/unauthenticated|sign[- ]?in/i.test(reason)) return `${subject} needs you to sign in.`;
  return label && !reason.startsWith(label) ? `${label}: ${reason}` : reason;
}
function handoverOpening(handover: { trigger: string; adapterId?: string; completedWork: string[]; blockers: string[]; summary: string }) {
  const agent = handover.adapterId ? agentName(handover.adapterId) : "The agent";
  const exhausted = /has 0% remaining/i.test(handover.summary);
  const why =
    handover.trigger === "limit" || exhausted ? `${agent} is out of usage for now, so this task is paused.`
    : handover.trigger === "denial" ? "You refused this step. It will wait here until you choose how to continue."
    : handover.trigger === "failure" ? `${agent} could not finish its step, so this task is paused.`
    : handover.trigger === "manual" ? "This task was stopped and its progress was saved."
    : handover.trigger === "interruption" ? "This task was interrupted and its progress was saved."
    : `${agent} asked for this task to be continued by another agent.`;
  const done = handover.completedWork.length;
  const progress = done ? ` ${done} ${done === 1 ? "step is" : "steps are"} already done.` : "";
  const retryAt = handover.summary.match(/can be used again at ([^.]+)\./i)?.[1];
  const retry = retryAt ? ` ${agent} can be used again at ${retryAt}.` : "";
  const partial = /check the project folder for changes it made before it stopped/i.test(handover.summary)
    ? " It was allowed to edit, so check the project folder for changes it made before it stopped."
    : "";
  return `${why}${retry}${progress}${partial} You can continue from where it stopped.`;
}
function verdictPhrase(verdict: string) {
  if (verdict === "request_worker_pass") return "Needs another pass";
  if (verdict === "ask_human" || verdict === "escalate") return "Needs your input";
  return "Accepted";
}
function confidenceLabel(confidence: SessionArtifact["confidence"]) {
  if (confidence === "provider") return "Agent reported";
  if (confidence === "workspace-snapshot") return "Workspace detected";
  return "Inferred";
}
function toggleId(values: string[], value: string) { return values.includes(value) ? values.filter((candidate) => candidate !== value) : [...values, value]; }
function accountName(adapter: string, profile?: string) {
  const slot = /^codex\/account\/([2-5])$/.exec(profile ?? "");
  return adapter === "codex" && slot ? "Codex " + slot[1] : agentName(adapter);
}
function agentName(value: string) {
  const normalized = value.toLowerCase();
  if (normalized.includes("claude")) return "Claude Code";
  if (normalized.includes("antigravity")) return "Antigravity";
  if (normalized.includes("ollama")) return "Ollama";
  if (normalized.includes("codex")) return "Codex";
  return value === "agent" ? "another agent" : value;
}
function sessionOptionLabel(session: AgentSession, task: Task) {
  const role = task.steps.find((step) => step.id === session.stepId)?.orchestrationRole;
  const roleLabel = role === "lead" ? "lead" : role === "judge" ? "final review" : role === "worker" ? "helper" : "agent";
  return `${accountName(session.adapterId, session.profileId)} - ${roleLabel}`;
}
function tabLabel(tab: WorkspaceTab) {
  return tab === "conversation" ? "Chat" : tab === "diff" ? "Changes" : "Activity";
}
function friendlyStatus(status: string) {
  const labels: Record<string, string> = {
    awaiting_approval: "Waiting for you",
    planned: "Not started",
    queued: "Waiting",
    running: "Working",
    completed: "Done",
    failed: "Needs attention",
    blocked: "Blocked",
    skipped: "Skipped",
    interrupted: "Stopped",
    cancelled: "Cancelled",
    degraded: "Limited",
    disabled: "Unavailable",
    missing: "Not installed",
  };
  return labels[status] ?? status.replaceAll("_", " ");
}
function friendlyStepTitle(title: string) {
  return title
    .replace(/^Worker\s+/i, "")
    .replace(/implementation pass/i, "Build the change")
    .replace(/analysis pass/i, "Review the task")
    .replace(/visual verification/i, "Check the interface")
    .replace(/independent verification/i, "Double-check the result");
}
function executionModeLabel(mode: AgentProfile["executionMode"]) {
  if (mode === "managed_read_only") return "Can review only";
  if (mode === "interactive_handoff") return "Opens in its own app";
  if (mode === "disabled") return "Unavailable";
  return "Can review and edit";
}
function riskLabel(risk: string) {
  const labels: Record<string, string> = {
    "workspace-write": "Edits files",
    "shell-command": "Runs commands",
    network: "Uses the internet",
    destructive: "May delete or overwrite",
    "external-write": "Changes something outside this folder",
  };
  return labels[risk] ?? risk;
}
function approvalTitle(approval: ApprovalRequest, agent: string) {
  if (approval.action.kind === "agent_turn") return `${agent} wants to work on your files`;
  if (approval.action.kind === "command") return `${agent} wants to run a command`;
  if (approval.action.kind === "file_write") return `${agent} wants to edit a file`;
  if (approval.action.kind === "network") return `${agent} wants to use the internet`;
  return `${agent} is waiting for your answer`;
}
function approvalConsequence(approval: ApprovalRequest, label: string) {
  if (approval.action.kind === "file_write") return `${approval.action.operation === "delete" ? "Delete" : "Change"} ${approval.action.path}`;
  if (approval.action.kind === "command") return `Run: ${approval.action.command}`;
  if (approval.action.kind === "network") return `Connect to ${approval.action.target}`;
  // One approval covers the agent's whole step. A real run showed an agent editing a file and running commands under it without asking again.
  const edits = approval.risks.includes("workspace-write");
  const commands = approval.risks.includes("shell-command");
  const powers = [edits ? "edit files" : "", commands ? "run commands" : ""].filter(Boolean).join(" and ");
  const step = friendlyStepTitle(approval.title);
  return powers
    ? `${label} will carry out this step: ${step}. If you allow it, it can ${powers} in this folder until the step ends, without asking again.`
    : `${label} will carry out this step: ${step}.`;
}
function isInternalAgentPrompt(content: string) {
  return /^(Work independently in this Git worktree|You are (the primary lead agent|worker agent|the primary lead agent judging)|Continue this supervised task from the handover checkpoint)/i.test(content.trim()) || /received the (delegated|read-only) turn: You are continuing work inside Agent Control System/i.test(content);
}
function friendlyMessage(message: string) {
  // The first wording is what earlier versions wrote into saved conversations.
  if (/Antigravity mutation requires an interactive, approval-gated handoff|Antigravity can review this task, but it cannot edit files here/i.test(message)) {
    return "Antigravity can review this task, but it cannot edit files here. Switch to Codex or Claude Code to continue.";
  }
  if (/Dry-run mode is active/i.test(message) || /\breceived the (?:delegated|read-only) turn:/i.test(message)) {
    return "Simulated step. Agents are switched off, so nothing was sent to an agent and no file was changed.";
  }
  return message;
}
function friendlyRouteReason(reason?: string, adapterId?: string) {
  if (!reason) return undefined;
  if (/no other continuation profile can safely perform approved mutation/i.test(reason)) {
    return `${agentName(adapterId ?? "agent")} can safely continue this work.`;
  }
  if (/selected as fallback|no clean candidate/i.test(reason)) {
    return `${agentName(adapterId ?? "agent")} is the best available choice right now.`;
  }
  if (/ selected for /i.test(reason)) {
    return `${agentName(adapterId ?? "agent")} is suggested to continue.`;
  }
  return reason;
}

// A notice the person has put aside stays away for that version and comes back for the next one.
const DISMISSED_UPDATE_KEY = "agent_ctrl.dismissedUpdate";
function readDismissedUpdate(): string | undefined {
  try {
    return window.localStorage.getItem(DISMISSED_UPDATE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}
function rememberDismissedUpdate(version: string) {
  try {
    window.localStorage.setItem(DISMISSED_UPDATE_KEY, version);
  } catch {
    // Without storage the notice is hidden until the page is loaded again.
  }
}

function issueFrom(reason: unknown): Issue {
  if (reason instanceof ApiError) {
    return { message: reason.message, recoveryAction: reason.recoveryAction, technicalDetails: reason.technicalDetails };
  }
  return {
    message: reason instanceof Error ? reason.message : String(reason),
    recoveryAction: "Try the action again. If it still fails, close agent_ctrl and open it again.",
  };
}

createRoot(document.getElementById("root")!).render(<App />);

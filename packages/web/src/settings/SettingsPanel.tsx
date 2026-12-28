import { Building2, Download, ExternalLink, FolderX, Play, RefreshCw, RotateCcw, Settings, ShieldCheck, Trash2, Upload, X } from "lucide-react";
import { useState } from "react";
import type { ReactNode, TransitionEvent } from "react";
import { HANDOVER_RESERVE, type AppState, type Project } from "@acs/shared";
import { usageWindows } from "../WorkspaceTools";
import {
  auditExportUrl,
  backupExportUrl,
  checkProviders,
  deleteTask,
  feedbackExportUrl,
  projectExportUrl,
  removeProject,
  resetDemo,
  restoreBackup,
  restoreTask,
  startDemo,
  setCodexAccount,
  updateProject,
  updateSettings,
  verifyAudit,
} from "../api";
import { ProviderRow } from "../onboarding/OnboardingWizard";
import { downloadPageLink } from "../selectors";

export function SettingsPanel({ state, project, run, issue, onClose, motionState = "open", closing = false, onTransitionEnd }: {
  state: AppState;
  project?: Project;
  run(action: () => Promise<unknown>): Promise<void>;
  issue?: { message: string; recoveryAction?: string };
  onClose(): void;
  motionState?: "open" | "closed";
  /** True from the moment the panel is asked to close until it has left. Its controls take no focus meanwhile. */
  closing?: boolean;
  onTransitionEnd?(event: TransitionEvent<HTMLElement>): void;
}) {
  const archivedTasks = state.tasks.filter((task) => task.projectId === project?.id && task.archivedAt);
  const [restored, setRestored] = useState(false);
  const [auditResult, setAuditResult] = useState<string>();
  const policy = state.policy;
  const liveBlocked = policy?.liveExecutionBlocked ?? false;
  const exportsBlocked = policy?.exportsBlocked ?? false;
  const updateCheckBlocked = policy?.updateCheckBlocked ?? false;
  const scriptedStartBlocked = policy?.scriptedPlanStartBlocked ?? false;
  const updatePage = downloadPageLink(state.update?.downloadUrl);
  const checkAudit = () => run(async () => {
    const result = await verifyAudit();
    setAuditResult(result.ok
      ? `${result.entries} ${result.entries === 1 ? "entry" : "entries"} checked. The chain is unbroken.${result.incompleteLines ? ` ${result.incompleteLines} ${result.incompleteLines === 1 ? "line was" : "lines were"} cut off while being written and skipped.` : ""}`
      : `The audit log does not check out${result.brokenAt ? ` at entry ${result.brokenAt}` : ""}. ${result.reason ?? ""}`.trim());
  });
  // The same agents the setup wizard offers as Lead: switched on, installed and signed in.
  const leadChoices = state.agentProfiles.filter((profile) => profile.enabled &&
    (!profile.codexAccount || profile.codexAccount.state === "ready") && profile.health !== "missing" && profile.authStatus !== "unauthenticated" && (!policy?.allowedAgents || policy.allowedAgents.includes(profile.adapterId)));
  const currentLead = state.agentProfiles.find((profile) => profile.id === project?.primaryAgentProfileId);
  return <div className="settings-overlay" data-state={motionState} data-panel="settings" role="dialog" aria-modal="true" aria-labelledby="settings-title" tabIndex={-1} inert={closing}>
    <button className="settings-backdrop" onClick={onClose} aria-label="Dismiss settings backdrop" tabIndex={-1} />
    <section className="settings-panel" onTransitionEnd={onTransitionEnd}>
      <header><div><Settings size={18} /><span><b id="settings-title">Settings</b><small>Connections, data, and app information</small></span></div><button onClick={onClose} aria-label="Close settings"><X size={17} /></button></header>
      <div className="settings-scroll">
        {issue ? <div className="inline-issue" role="alert"><b>{issue.message}</b>{issue.recoveryAction ? <span>{issue.recoveryAction}</span> : null}</div> : null}
        {policy?.managed ? <SettingsSection title="Managed by your organization">
          <div className="managed-note"><Building2 size={16} /><span>Some settings on this computer are set by your organization and cannot be changed here.</span></div>
          <ul className="managed-list">
            {liveBlocked ? <li>Agents cannot be switched on. Tasks run as simulations only.</li> : null}
            {policy.allowedAgents ? <li>{policy.allowedAgents.length ? `Only these agents can be used: ${policy.allowedAgents.map(agentLabel).join(", ")}.` : "No agent can be used."}</li> : null}
            {policy.allowedProjectRoots ? <li>{policy.allowedProjectRoots.length ? `Projects must be inside: ${policy.allowedProjectRoots.join(", ")}.` : "No folder can be added as a project."}</li> : null}
            {exportsBlocked ? <li>Project exports and full backups cannot be downloaded.</li> : null}
            {updateCheckBlocked ? <li>The daily check for a new version is switched off.</li> : null}
            {scriptedStartBlocked ? <li>A plan cannot be started without a person reading it.</li> : null}
          </ul>
          {policy.issue ? <p className="setting-note critical-text" role="alert">{policy.issue}</p> : null}
        </SettingsSection> : null}

        <SettingsSection title="Agents" action={<button onClick={() => void run(checkProviders)}><RefreshCw size={13} />Check again</button>}>
          <label className="setting-toggle"><span><b>Run connected agents</b><small>{liveBlocked ? "Switched off by your organization." : "Switched off, tasks are only simulated: no agent is contacted and no file changes. Switched on, risky actions still require approval."}</small></span><input type="checkbox" disabled={liveBlocked} checked={state.globalSettings.liveExecutionEnabled && !liveBlocked} onChange={(event) => void run(() => updateSettings({ liveExecutionEnabled: event.target.checked }))} /></label>
          <label className="setting-toggle"><span><b>Let scripts start a plan without showing it to you</b><small>{scriptedStartBlocked ? "Managed by your organization." : "Off unless you switch it on. Steps that change files still wait for your approval, and each such start is written to the audit log."}</small></span><input type="checkbox" disabled={scriptedStartBlocked} checked={state.globalSettings.scriptedPlanStartEnabled === true && !scriptedStartBlocked} onChange={(event) => void run(() => updateSettings({ scriptedPlanStartEnabled: event.target.checked }))} /></label>
          <div className="provider-list settings-provider-list">{state.providerDiagnostics.map((provider) => <ProviderRow key={provider.adapterId} diagnostic={provider} run={run} />)}</div>
        </SettingsSection>

        {!liveBlocked && state.globalSettings.appMode !== "demo" && (!policy?.allowedAgents || policy.allowedAgents.includes("codex")) &&
          <CodexAccounts state={state} run={run} />}

        <SettingsSection title="Current project">
          {project ? <><div className="project-setting"><span><b>{project.name}</b><small>{project.rootPath}</small></span>{exportsBlocked ? null : <a href={projectExportUrl(project.id)}><Download size={14} />Export</a>}</div>
            <p className="setting-note">{exportsBlocked ? "Exports are switched off by your organization." : "The export file contains this project's prompts, agent replies and folder path. Keep it somewhere private."}</p>
            <label className="setting-select"><span><b>Lead for new tasks</b><small>The Lead you choose is a preference. agent_ctrl can still pick another agent when the Lead cannot do a step, is unavailable, is out of usage, or the step is not safe for it. Tasks already started keep their Lead.</small></span>
              <select aria-label="Lead for new tasks" value={project.primaryAgentProfileId} onChange={(event) => void run(() => updateProject(project.id, { primaryAgentProfileId: event.target.value }))}>
                {currentLead && !leadChoices.some((profile) => profile.id === currentLead.id) ? <option value={currentLead.id} disabled>{currentLead.label} (not ready)</option> : null}
                {leadChoices.map((profile) => <option key={profile.id} value={profile.id}>{profile.label}</option>)}
              </select>
            </label>
            <button className="danger-quiet" onClick={() => {
            if (confirm("Remove this project from agent_ctrl? Its files will not be deleted.")) void run(() => removeProject(project.id));
          }}><FolderX size={14} />Remove from agent_ctrl</button></> : <p>No project selected.</p>}
        </SettingsSection>

        <SettingsSection title="Archived tasks">
          {archivedTasks.map((task) => <div className="archive-row" key={task.id}><span><b>{task.title}</b><small>Archived {new Date(task.archivedAt!).toLocaleDateString()}</small></span><button onClick={() => void run(() => restoreTask(task.id))} title="Restore" aria-label={`Restore ${task.title}`}><RotateCcw size={14} /></button><button onClick={() => {
            if (confirm("Permanently delete this task record? Project files will not be changed.")) void run(() => deleteTask(task.id));
          }} title="Delete record" aria-label={`Delete the record of ${task.title}`}><Trash2 size={14} /></button></div>)}
          {!archivedTasks.length ? <p className="setting-empty">No archived tasks in this project.</p> : null}
        </SettingsSection>

        <SettingsSection title="Backup and feedback">
          <div className="settings-actions">{exportsBlocked ? null : <a href={backupExportUrl}><Download size={14} />Download backup</a>}<label><Upload size={14} />Restore backup<input type="file" accept="application/json,.json" onChange={(event) => {
            const file = event.target.files?.[0];
            if (file && confirm("Restore this backup? Current state will be replaced.")) void run(async () => { setRestored(false); await restoreBackup(file); setRestored(true); });
            event.target.value = "";
          }} /></label><a href={feedbackExportUrl}><Download size={14} />Export feedback bundle</a></div>
          {restored ? <p className="setting-note" role="status">Backup restored. The state it replaced was saved first, in the backups folder inside agent_ctrl's data folder.</p> : null}
          <p className="setting-note">A backup holds everything agent_ctrl has stored: your projects and their folder paths, tasks, conversations, approvals and settings. It does not hold your project files.</p>
          <p className="setting-note">Feedback bundles include app status and action names, never prompts, project files, tokens, or credentials.</p>
        </SettingsSection>

        <SettingsSection title="Audit log">
          <div className="settings-actions"><button onClick={() => void checkAudit()}><ShieldCheck size={14} />Check the audit log</button><a href={auditExportUrl}><Download size={14} />Download audit log</a></div>
          {auditResult ? <p className="setting-note" role="status">{auditResult}</p> : null}
          <p className="setting-note">The audit log records every approval, refusal, stop, plan, handover and settings change, with the time and the signed-in Windows user. Entries are chained, so damage and an entry that is edited or removed on its own are detected. The check is not proof against someone who rewrites the whole file. It stays when a task record is deleted. It can contain task titles and command text.</p>
        </SettingsSection>

        <SettingsSection title="Demo">
          <div className="settings-actions"><button onClick={() => void run(startDemo)}><Play size={14} />Open safe demo</button><button onClick={() => void run(resetDemo)}><RotateCcw size={14} />Reset demo</button></div>
        </SettingsSection>

        <SettingsSection title="About">
          <div className="about-row"><span><b>agent_ctrl {state.appVersion}</b><small>Local agent workspace</small></span><a href="https://github.com/Anthonyslav1/agent_ctrl/releases" target="_blank" rel="noreferrer"><ExternalLink size={14} />Releases</a></div>
          {state.update && updatePage ? <p className="setting-note" role="status"><b>Version {state.update.latestVersion} is available.</b> <a href={updatePage} target="_blank" rel="noreferrer">Open the download page</a></p> : null}
          <label className="setting-toggle"><span><b>Check for new versions</b><small>{updateCheckBlocked ? "Managed by your organization." : "Once a day agent_ctrl asks its release feed for the latest version number. It sends nothing about you or this computer, and it downloads nothing."}</small></span><input type="checkbox" disabled={updateCheckBlocked} checked={state.globalSettings.updateCheckEnabled !== false && !updateCheckBlocked} onChange={(event) => void run(() => updateSettings({ updateCheckEnabled: event.target.checked }))} /></label>
          <p className="setting-note">Updates are installed manually. Running a newer installer keeps your app data and upgrades it in place.</p>
          <p className="setting-note">To remove agent_ctrl, uninstall it like any other app: on Windows, from Settings, Apps, Installed apps. Your project folders are never touched. agent_ctrl's own records stay in its data folder until you delete that folder.</p>
        </SettingsSection>
      </div>
    </section>
  </div>;
}

function CodexAccounts({ state, run }: { state: AppState; run(operation: () => Promise<unknown>): Promise<void> }) {
  const [pending, setPending] = useState<number>();
  const [signingIn, setSigningIn] = useState(false);
  const managed = state.agentProfiles.filter(p => p.codexAccount?.profile);
  const slots = managed.length ? managed.map(p => p.codexAccount!.slot).filter(slot => slot !== 1) : state.globalSettings.codexAccountSlots ?? [];
  const change = async (slot: number, action: "sign_in" | "enable" | "disable") => {
    setPending(slot);
    setSigningIn(action === "sign_in");
    try { await run(() => setCodexAccount(slot, action)); }
    finally { setPending(undefined); setSigningIn(false); }
  };
  const labels = { ready: "Ready", reserve: "At reserve", unknown: "Check both limits", duplicate: "Duplicate sign-in",
    signed_out: "Sign-in required", unavailable: "No response" };
  return <details className="settings-section codex-accounts">
    <summary>Codex accounts <span>{managed.length ? managed.length + " from Codex Extra" : slots.length ? (slots.length + 1) + " enabled" : "Add an account"}</span></summary>
    <p className="setting-note">{managed.length ? "Sign-ins are managed in Codex Extra." : "Codex 1 uses your usual login."} At {HANDOVER_RESERVE}% left on the five-hour or weekly limit, Codex tries the next ready account in order, then wraps to the first. Applies to Codex tasks across projects on this computer.</p>
    {pending && signingIn ? <p role="status">Finish signing in to Codex {pending} in your browser. Use a different account for each slot.</p> : null}
    {[1, 2, 3, 4, 5].map(slot => {
      const enabled = slot === 1 || slots.includes(slot);
      const profile = state.agentProfiles.find(p => p.id === (slot === 1 ? "codex/default" : "codex/account/" + slot));
      if (managed.length && !profile?.codexAccount?.profile) return null;
      const status = profile?.codexAccount?.state;
      const windows = profile ? usageWindows(profile) : [];
      return <div className="account-entry" key={slot} data-status={status}>
        <div className="account-no">{slot}</div>
        <div className="account-detail">
          <b>{profile?.codexAccount?.profile ?? ("Codex " + slot)}</b><small>{status ? labels[status] : slot === 1 ? "Default login" : enabled ? "Checking" : "Off"}</small>
          {enabled && !!windows.length && <div>{windows.map(w =>
            <span key={w.label} className={w.percent <= HANDOVER_RESERVE ? "account-low" : ""}>{w.label.replace(" limit", "")} {w.percent}%</span>)}</div>}
        </div>
        {managed.length ? <small>{slot === 1 ? "Primary" : "Codex " + slot}</small> : slot === 1 ? <small>Primary</small> : enabled ?
          <button disabled={!!pending} aria-label={"Disable Codex " + slot} onClick={() => void change(slot, "disable")}>Disable</button> :
          <div className="account-actions">
            <button aria-label={"Sign in to Codex " + slot} disabled={!!pending} onClick={() => void change(slot, "sign_in")}>Sign in</button>
            <button aria-label={"Use saved login for Codex " + slot} disabled={!!pending} onClick={() => void change(slot, "enable")}>Use saved</button>
          </div>}
      </div>;
    })}
    <p className="setting-note">{managed.length ? `Both balances must be verified and above ${HANDOVER_RESERVE}% to receive a task.` : "Sign in opens Codex in your browser. Use saved reconnects a login previously used in that slot. Disabling an account keeps its local login."} Each new writer needs your approval.</p>
    {[...new Set(managed.map(p => p.codexAccount?.issue).filter(Boolean))].map(issue =>
      <p key={issue} role="status" className="setting-note">{issue}</p>)}
    <button disabled={!!pending} onClick={() => void run(checkProviders)}><RefreshCw size={13}/> Refresh accounts</button>
  </details>;
}

function agentLabel(adapterId: string): string {
  return adapterId === "codex" ? "Codex" : adapterId === "claude" ? "Claude Code" : adapterId === "antigravity" ? "Antigravity" : adapterId === "ollama" ? "Ollama" : adapterId;
}

function SettingsSection({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return <section className="settings-section"><header><h2>{title}</h2>{action}</header>{children}</section>;
}

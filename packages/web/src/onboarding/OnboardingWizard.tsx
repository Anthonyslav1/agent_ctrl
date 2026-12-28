import { useMemo, useRef, useState } from "react";
import { Mark, Waves } from "../WorkspaceTools";
import { ArrowLeft, ArrowRight, Check, FolderOpen, Play, RefreshCw, ShieldCheck } from "lucide-react";
import type { AppState, OnboardingStep, ProviderDiagnostic } from "@acs/shared";
import {
  checkProviders,
  completeSetup,
  runProviderAction,
  runSafeSetupTest,
  startDemo,
  updateProject,
  updateProjectOrchestration,
  updateSettings,
} from "../api";

const steps: OnboardingStep[] = ["welcome", "project", "providers", "team", "finish"];

export function OnboardingWizard({ state, run, openFolder, openPath, folderIssue, issue }: {
  state: AppState;
  run(action: () => Promise<unknown>): Promise<void>;
  openFolder(): Promise<void>;
  openPath(path: string): Promise<void>;
  folderIssue?: string;
  issue?: { message: string; recoveryAction?: string };
}) {
  const current = state.globalSettings.onboarding.currentStep;
  const currentIndex = Math.max(0, steps.indexOf(current));
  const project = state.projects.find((candidate) => candidate.id === state.activeProjectId) ?? state.projects[0];
  const [liveEnabled, setLiveEnabled] = useState(false);
  const [safeResult, setSafeResult] = useState<string>();
  const [manualPath, setManualPath] = useState("");
  const readyProfiles = useMemo(
    () => state.agentProfiles.filter((profile) => profile.enabled &&
      (!profile.codexAccount || profile.codexAccount.state === "ready") && profile.health !== "missing" && profile.authStatus !== "unauthenticated" && (!state.policy?.allowedAgents || state.policy.allowedAgents.includes(profile.adapterId))),
    [state.agentProfiles, state.policy],
  );

  // Remember which way the last step change went, so the page enters from the side it is travelling from.
  const travel = useRef<{ index: number; direction: "forward" | "back" }>({ index: currentIndex, direction: "forward" });
  if (travel.current.index !== currentIndex) {
    travel.current = { index: currentIndex, direction: currentIndex < travel.current.index ? "back" : "forward" };
  }

  const move = (next: OnboardingStep) => run(() => updateSettings({
    onboarding: { status: "in_progress", currentStep: next },
  }));

  return (
    <main className="setup-shell">
      <header className="setup-brand"><Mark />agent_ctrl</header>
      {current === "welcome" && <Waves />}
      <section className="setup-panel" data-direction={travel.current.direction} aria-labelledby="setup-title">
        <div className="setup-progress" aria-label={`Setup step ${currentIndex + 1} of ${steps.length}`}>
          {steps.map((step, index) => <i className={index <= currentIndex ? "active" : ""} key={step} />)}
        </div>
        {issue ? <div className="inline-issue" role="alert"><b>{issue.message}</b>{issue.recoveryAction ? <span>{issue.recoveryAction}</span> : null}</div> : null}

        {current === "welcome" ? (
          <div className="setup-page welcome">
            <span className="setup-icon"><Mark /></span>
            <p className="eyebrow">Runs on this computer</p>
            <h1 id="setup-title">One place for your coding agents</h1>
            <p>Let a lead coordinate your agents, or give each agent its own Git branch. Review edits and follow handovers in one local workspace.</p>
            <div className="setup-actions">
              <button className="primary-button" onClick={() => void move("project")}>Set up agent_ctrl <ArrowRight size={16} /></button>
              <button onClick={() => void run(startDemo)}><Play size={15} />Try a safe demo</button>
            </div>
          </div>
        ) : null}

        {current === "project" ? (
          <div className="setup-page">
            <p className="eyebrow">Step 2</p>
            <h1 id="setup-title">Open a project folder</h1>
            <p>Agents can only work inside folders you add. Choosing a folder never moves or deletes it.</p>
            <span className="setup-field-label">Current folder</span>
            <button className="folder-choice" onClick={() => void openFolder()}>
              <FolderOpen size={22} /><span><b>{project?.name ?? "Choose a folder"}</b><small>{project?.rootPath ?? "Browse this computer"}</small></span>
            </button>
            <form className="setup-manual-path" onSubmit={(event) => { event.preventDefault(); void openPath(manualPath); }}>
              <label htmlFor="setup-folder-path">Or paste a folder path</label>
              <div>
                <input id="setup-folder-path" value={manualPath} onChange={(event) => setManualPath(event.target.value)} placeholder="C:\\Users\\you\\Projects\\my-app" />
                <button type="submit">Open folder</button>
              </div>
              {folderIssue ? <small>{folderIssue}</small> : null}
            </form>
            <SetupNav currentIndex={currentIndex} back={() => move("welcome")} next={() => move("providers")} nextLabel="Continue" />
          </div>
        ) : null}

        {current === "providers" ? (
          <div className="setup-page wide">
            <p className="eyebrow">Step 3</p>
            <div className="setup-heading-row"><div><h1 id="setup-title">Connect your agents</h1><p>You only need one ready agent. Others can be added later.</p></div><button onClick={() => void run(checkProviders)}><RefreshCw size={14} />Check again</button></div>
            <div className="provider-list">
              {state.providerDiagnostics.map((diagnostic) => <ProviderRow key={diagnostic.adapterId} diagnostic={diagnostic} run={run} />)}
            </div>
            <SetupNav currentIndex={currentIndex} back={() => move("project")} next={() => move("team")} nextLabel="Continue" />
          </div>
        ) : null}

        {current === "team" ? (
          <div className="setup-page wide">
            <p className="eyebrow">Step 4</p>
            <h1 id="setup-title">Choose who leads</h1>
            <p>The Lead understands the task, gives smaller jobs to Workers, and checks their results. You can change the Lead later in Settings.</p>
            <fieldset className="lead-options"><legend>Lead</legend>{readyProfiles.map((profile) => (
              <label key={profile.id}><input type="radio" name="lead" checked={project?.primaryAgentProfileId === profile.id} onChange={() => project && void run(() => updateProject(project.id, { primaryAgentProfileId: profile.id }))} /><span><b>{profile.label}</b><small>Plans and reviews the work</small></span></label>
            ))}</fieldset>
            <fieldset className="worker-options"><legend>Workers</legend>{readyProfiles.map((profile) => (
              <label key={profile.id}><input type="checkbox" checked={project?.orchestration.workerProfileIds.includes(profile.id) ?? false} onChange={() => {
                if (!project) return;
                const ids = project.orchestration.workerProfileIds.includes(profile.id)
                  ? project.orchestration.workerProfileIds.filter((id) => id !== profile.id)
                  : [...project.orchestration.workerProfileIds, profile.id];
                void run(() => updateProjectOrchestration(project.id, { workerProfileIds: ids }));
              }} /><span><b>{profile.label}</b><small>Handles focused jobs when useful</small></span></label>
            ))}</fieldset>
            {!readyProfiles.length ? <p className="setup-note">No agent is ready yet. You can finish setup and connect one later from Settings.</p> : null}
            <SetupNav currentIndex={currentIndex} back={() => move("providers")} next={() => move("finish")} nextLabel="Continue" />
          </div>
        ) : null}

        {current === "finish" ? (
          <div className="setup-page">
            <span className="setup-icon"><ShieldCheck size={22} /></span>
            <p className="eyebrow">Final step</p>
            <h1 id="setup-title">You stay in control</h1>
            <p>Reading a project can happen automatically. File edits, commands, internet access, and app control still stop for your approval.</p>
            <button className="safe-test" onClick={() => void run(async () => {
              const result = await runSafeSetupTest();
              setSafeResult(result.ok ? `${result.ready.length} agent${result.ready.length === 1 ? " is" : "s are"} ready.` : "No agent is ready yet. You can connect one later.");
            })}><RefreshCw size={15} />Test connections</button>
            {safeResult ? <p className="safe-result"><Check size={14} />{safeResult}</p> : null}
            <label className="live-consent"><input type="checkbox" disabled={state.policy?.liveExecutionBlocked} checked={liveEnabled && !state.policy?.liveExecutionBlocked} onChange={(event) => setLiveEnabled(event.target.checked)} /><span><b>Let connected agents run tasks</b><small>{state.policy?.liveExecutionBlocked ? "Switched off by your organization. Tasks will run as simulations." : "Leave this off and tasks are only simulated: no agent is contacted and no file changes. Switched on, agent_ctrl still asks before any change or risky action. You can change this later in Settings."}</small></span></label>
            <SetupNav currentIndex={currentIndex} back={() => move("team")} next={() => run(() => completeSetup(liveEnabled && !state.policy?.liveExecutionBlocked))} nextLabel="Open workspace" />
          </div>
        ) : null}
      </section>
    </main>
  );
}

export function ProviderRow({ diagnostic, run }: { diagnostic: ProviderDiagnostic; run(action: () => Promise<unknown>): Promise<void> }) {
  const ready = diagnostic.status === "ready";
  const label = ready ? "Ready" : diagnostic.status === "sign_in_required" ? "Sign in required" : diagnostic.status === "not_installed" ? "Not installed" : diagnostic.status === "app_closed" ? "App is closed" : "Unavailable";
  const actionLabel = diagnostic.primaryAction === "sign_in" ? "Sign in" : diagnostic.primaryAction === "open_app" ? "Open app" : diagnostic.primaryAction === "install" ? "Install" : "Check again";
  const [instructions, setInstructions] = useState<string>();
  return <div className="provider-row"><i className={ready ? "ready" : ""} /><span><b>{diagnostic.label}</b><small>{label}</small>{instructions ? <em>{instructions}</em> : null}<details><summary>Details</summary>{diagnostic.details ?? diagnostic.summary}</details></span>{!ready ? <button onClick={() => void run(async () => { const result = await runProviderAction(diagnostic.adapterId, diagnostic.primaryAction); setInstructions(result.instructions); })}>{actionLabel}</button> : <Check size={17} />}</div>;
}

function SetupNav({ currentIndex, back, next, nextLabel }: { currentIndex: number; back(): void | Promise<void>; next(): void | Promise<void>; nextLabel: string }) {
  return <div className="setup-nav"><button onClick={() => void back()} disabled={currentIndex === 0}><ArrowLeft size={15} />Back</button><button className="primary-button" onClick={() => void next()}>{nextLabel}<ArrowRight size={15} /></button></div>;
}

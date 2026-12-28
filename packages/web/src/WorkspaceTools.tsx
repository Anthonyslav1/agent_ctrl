import { useState } from "react";
import { GitBranch, GitFork, Plus, Workflow, X, ArrowRightLeft } from "lucide-react";
import { HANDOVER_RESERVE, type AgentProfile, type AppState, type Task, type WorktreeAssignment } from "@acs/shared";

export function Mark() {
  return <svg viewBox="0 0 32 32" width="24" height="24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round">
    <path d="M4 21 13 6M10 26 22 6M19 26 28 11" />
  </svg>;
}

export function Waves() {
  return <svg className="waves" viewBox="0 0 1200 400" preserveAspectRatio="none" aria-hidden="true">
    <defs><linearGradient id="wave-ink"><stop stopColor="#9982ff"/><stop offset=".53" stopColor="#526dcb"/><stop offset="1" stopColor="#65dec5"/></linearGradient></defs>
    <g stroke="url(#wave-ink)" fill="none" strokeWidth="1.1">
      {Array.from({length: 43}, (_, i) => <path key={i} opacity={0.11 + 0.24 * Math.sin((i / 43) * Math.PI)}
        d={`M-40 ${80 + i * 6} C270 ${80 - i * 5} 340 ${480 + i * 2} 670 ${200 + i * 4} S1030 ${40 + i * 7} 1250 ${120 + i * 3}`} />)}
    </g>
  </svg>;
}

export function usageWindows(p: AgentProfile) {
  const { provider, source, remainingPercent, window, resetAt } = p.limits;
  if (source === "unavailable" || provider?.groups?.length) return [];
  const result = [provider?.primary, provider?.secondary].flatMap(w => {
    if (!w) return [];
    const minutes = w.windowDurationMins;
    const label = minutes === 300 ? "5-hour limit" : minutes === 10080 ? "Weekly limit" :
      minutes ? minutes + "-minute limit" : w.name === "primary" ? "Primary limit" : "Secondary limit";
    return [{ label, percent: w.remainingPercent, resetAt: w.resetAt }];
  });
  return result.length ? result : remainingPercent === undefined ? [] : [{ label: window ?? "Usage", percent: remainingPercent, resetAt }];
}

export function UsageStrip({ profiles, demo, onOpen }: { profiles: AgentProfile[]; demo: boolean; onOpen(): void }) {
  const [expanded, setExpanded] = useState(false);
  const ordered = profiles.map(p => ({ p, windows: usageWindows(p) })).sort((a,b) => b.windows.length - a.windows.length);
  if (!ordered.length) return null;
  return <section className="usage-strip">
    <button type="button" onClick={onOpen} title="View usage and reset times"><ArrowRightLeft size={14}/> Auto handover <strong>at {HANDOVER_RESERVE}%</strong></button>
    {ordered.slice(0, expanded ? undefined : 2).map(({p, windows}) => <div key={p.id} className="rail-provider">
      <div><b>{p.label}</b><small>{demo ? "Demo" : p.codexAccount && p.codexAccount.state !== "ready" ? p.codexAccount.state === "reserve" ? "At reserve" : p.codexAccount.state.replace("_", " ") : p.limits.latestReadUnanswered ? "Earlier" : p.limits.source === "configured" ? "Manual" : p.health === "ready" ? windows.length ? "Remaining" : p.limits.provider?.groups?.length ? "By model" : p.local ? "Local" : "Not reported" : "Unavailable"}</small></div>
      {windows.map(w => <div key={w.label} className={w.percent <= HANDOVER_RESERVE ? "near-limit" : ""}>
        <span>{w.label.replace(" limit","")}</span><meter min="0" max="100" value={w.percent} aria-label={p.label + " " + w.label}/><b>{w.percent}%</b>
      </div>)}
    </div>)}
    {ordered.length > 2 && <button className="more-agents" onClick={() => setExpanded(!expanded)}>{expanded ? "Show fewer" : ordered.length === 3 ? "+1 more agent" : "+" + (ordered.length - 2) + " more agents"}</button>}
  </section>;
}

export function HandoverLine({ state, task }: { state: AppState; task: Task }) {
  const item = state.handoverRecords.find(h => h.taskId === task.id && h.quota && h.status !== "dismissed");
  if (!item?.quota) return null;
  const target = state.sessions.find(s => s.id === item.continuationSessionId);
  const source = state.agentProfiles.find(p => p.id === item.profileId)?.label ?? item.adapterId;
  return <div className="switch-line" role="status">
    <ArrowRightLeft size={15}/><div><b>{source} · {item.quota.window}{item.quota.remaining === undefined ? " reported" : ` at ${item.quota.remaining}%`}</b>
    <span>{target ? "Handed to " + (item.routeDecision?.selectedLabel ?? target.adapterId) +
      (target.status === "awaiting_approval" ? item.mutating ? " · Review edit access" : " · Review request" : " · " + target.status.replace("_", " ")) :
      item.suggestedAdapterId ? "Checkpoint saved · Ready to continue" : "Checkpoint saved · Waiting for capacity"}</span></div>
  </div>;
}

export function WorkflowChoice({ profiles, rows, change, simulated }: {
  profiles: AgentProfile[]; rows: WorktreeAssignment[]; change(next: WorktreeAssignment[]): void; simulated: boolean;
}) {
  const available = profiles.filter(p => p.enabled && (!p.codexAccount || p.codexAccount.state === "ready") && (simulated || (p.health === "ready" && p.authStatus !== "unauthenticated")));
  const row = (index: number): WorktreeAssignment => ({ profileId: available[index % available.length]?.id ?? "", mode: "read_only", instruction: "" });
  const [saved, setSaved] = useState<WorktreeAssignment[]>([]);
  const update = (i: number, values: Partial<WorktreeAssignment>) => change(rows.map((r, n) => i === n ? { ...r, ...values } : r));
  return <>
    <div className="flow-switch" role="group" aria-label="Task workflow">
      <button aria-pressed={!rows.length} type="button" onClick={() => { if (rows.length) { setSaved(rows); change([]); } }}><Workflow size={16}/>Supervised</button>
      <button aria-pressed={!!rows.length} type="button" disabled={!available.length} onClick={() => { if (!rows.length) change(saved.length ? saved : [row(0), row(1)]); }}><GitFork size={16}/>Parallel worktrees</button>
    </div>
    <div className="flow-explain">{!rows.length ? "Your lead plans the work, delegates steps and reviews the result." :
      simulated ? "Safe mode simulates each assignment. No branches or files will be created." :
      "Each agent starts from the same commit on a new branch. Local edits stay here. You decide what to merge."}</div>
    {rows.length > 0 && <div className="assignment-list">
      {rows.map((r, i) => {
        const profile = available.find(p => p.id === r.profileId);
        return <div className="assignment" key={i}>
          <GitBranch size={14}/>
          <select aria-label={"Agent " + (i+1)} value={r.profileId} onChange={e => update(i, { profileId: e.target.value, mode: "read_only" })}>
            {available.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
          <input value={r.instruction} placeholder={i === 0 ? "e.g. Fix the checkout total" : "e.g. Add regression tests"} aria-label={"Assignment " + (i+1)} onChange={e => update(i, { instruction: e.target.value })}/>
          <select aria-label={"Access " + (i+1)} value={r.mode} onChange={e => update(i, { mode: e.target.value as WorktreeAssignment["mode"] })}>
            <option value="read_only">Read only</option>
            <option disabled={!profile?.capabilities.approvalGatedMutation || profile.executionMode !== "managed"} value="may_modify">Edit with approval</option>
          </select>
          <button className="icon-quiet" disabled={rows.length === 1} aria-label={"Remove assignment " + (i+1)} onClick={() => change(rows.filter((_, n) => n !== i))}><X size={15}/></button>
        </div>;
      })}
      {rows.length < 5 && <button type="button" className="add-lane" onClick={() => change([...rows, row(rows.length)])}><Plus size={14}/>Add worktree</button>}
    </div>}
  </>;
}

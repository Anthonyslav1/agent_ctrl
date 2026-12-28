'use strict';
const labels={awaiting_approval:'Needs approval',running:'In progress',queued:'Queued',completed:'Done',failed:'Failed',planning:'Planning',stopped:'Stopped',cancelled:'Cancelled',paused:'Paused'};
const agents={codex:'Codex',claude:'Claude Code',antigravity:'Antigravity',ollama:'Ollama'};
const escapeText=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function label(code){return labels[code]||String(code||'Unknown').replaceAll('_',' ')}
function agent(id){return agents[id]||id||'Unassigned'}
function key(id){if(typeof id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id))throw Error('Invalid task ID');return id}
function mode(s){return ({safe:'Safe mode',live:'Live',demo:'Demo mode'})[s.mode]||'Unknown mode'}
function describe(detail){const task=detail.task; return {id:key(task.id),title:task.title,status:task.status,prompt:task.prompt,lead:task.delegationPlan?.leadLabel||agent(task.steps?.[0]?.adapterId),steps:task.steps||[],approvals:(detail.pendingApprovals||[]).length}}
async function load(invoke){
  const status=await invoke(['status']);
  const list=await invoke(['tasks','list']);
  if(!Array.isArray(list))throw Error('Expected a task list from Agent Control');
  const items=[];
  for(const row of list.slice(0,8)){
    const item=describe(await invoke(['task','show',key(row.id)]));
    if(item.id!==row.id)throw Error('The task list changed. Refresh to reload.');
    items.push(item)
  }
  for(const row of list.slice(8)){items.push({id:key(row.id),title:row.title,status:row.status,lead:'',steps:[]})}
  return {status,items};
}
function board({status,items},selected,nonce,logo){
 const e=escapeText, focus=items.find(t=>t.id===selected)||items[0], pending=items.filter(t=>t.status==='awaiting_approval').length, done=items.filter(t=>t.status==='completed').length;
 const badge=s=>'<span class="badge '+(s==='completed'?'done':s==='awaiting_approval'?'wait':'')+'"><i></i>'+e(label(s))+'</span>';
 return '<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'nonce-'+nonce+'\'; script-src \'nonce-'+nonce+'\';"><style nonce="'+nonce+'">'+css+'</style></head><body><main><header><b>'+logo+'Agent Control</b><span class="mode">'+e(mode(status))+'</span><button id="sync">Refresh</button></header>'+
 '<section><small>PROJECT</small><h1>'+e(status.activeProject?.name||'No active project')+'</h1><div class="line"><span>'+items.length+' tasks</span><span>'+pending+' awaiting approval</span><span>'+done+' completed</span></div></section>'+
 '<div class="list">'+items.map(t=>'<button class="row" data-id="'+e(t.id)+'" aria-pressed="'+(focus?.id===t.id)+'"><strong>'+e(t.title)+'</strong><span class="agent">'+e(t.lead)+'</span>'+badge(t.status)+'</button>').join('')+'</div>'+
 (focus?'<article><small>TASK DETAILS</small><h2>'+e(focus.title)+'</h2><p>'+e(focus.prompt)+'</p>'+focus.steps.map(s=>'<div class="step"><span>'+e(s.title)+'</span><span class="agent">'+e(agent(s.adapterId))+'</span>'+badge(s.status)+'</div>').join('')+'</article>':'<p>No tasks in this project yet. Create a task in the Agent Control desktop app or CLI, then refresh.</p>')+
 '<footer><span>'+e(({safe:'Simulated tasks · Live agents are off',demo:'Practice workspace · No live agents',live:'Live agents enabled'})[status.mode]||'Agent Control')+'</span><button id="output">CLI output</button></footer></main>'+
 '<script nonce="'+nonce+'">const api=acquireVsCodeApi(); for(const button of document.querySelectorAll("button"))button.onclick=()=>api.postMessage({action:button.id||"select",id:button.dataset.id});</script></body></html>'
}
const css='*{box-sizing:border-box}body{margin:0;padding:0;color:var(--vscode-foreground);font:var(--vscode-font-size)/1.5 var(--vscode-font-family)}main{max-width:950px;margin:0 auto;padding:24px clamp(16px,5vw,52px)}button{cursor:pointer;color:inherit;font:inherit;border:1px solid var(--vscode-widget-border, #8885);background:transparent;border-radius:6px;padding:5px 12px}button:hover{background:var(--vscode-list-hoverBackground)}button:focus-visible{outline:2px solid var(--vscode-focusBorder)}header,header b,footer,.line,.badge{display:flex;align-items:center;gap:12px}header b{font-size:16px;letter-spacing:-.35px}header svg{width:28px;height:28px}header{padding-bottom:18px;border-bottom:1px solid #89898944}header .mode{margin-left:auto;font-size:12px}section{margin:26px 0 18px}small{font-size:10px;font-weight:700;letter-spacing:1.7px}small,.agent,.line,p,footer{color:var(--vscode-descriptionForeground)}h1,h2{margin:2px 0 6px;letter-spacing:-.035em;font-weight:600}h1{font-size:clamp(24px,4.7vw,36px)}h2{font-size:20px}.line{gap:18px;flex-wrap:wrap}.list{display:grid;gap:6px}.row,.step{display:grid;grid-template-columns:minmax(120px,1fr) minmax(96px,.45fr) 136px;gap:12px;align-items:center;text-align:left;overflow-wrap:anywhere}.row{padding:14px 16px}.row[aria-pressed=true]{background:var(--vscode-list-inactiveSelectionBackground);color:var(--vscode-list-inactiveSelectionForeground);box-shadow:inset 3px 0 #ed935f}.row strong{font-size:14px}.badge{gap:7px;font-size:12px}.badge i{display:inline-block;flex:none;width:8px;height:8px;border-radius:50%;background:#999}.badge.wait i{background:#efab58}.badge.done i{background:#3db893}article{margin-top:25px}p{margin:4px 0 14px;white-space:pre-wrap;overflow-wrap:anywhere}.step{padding:10px 16px;border-top:1px solid #89898933}footer{justify-content:space-between;font-size:12px;margin-top:24px}@media(max-width:525px){.row,.step{grid-template-columns:1fr auto;gap:4px}.row strong,.step>span:first-child{grid-column:1/-1}header b{font-size:14px}.line{gap:8px;font-size:12px}.row,.step{padding:10px}main{padding:16px}header{gap:7px}header button{padding:4px 7px}}';
module.exports={key,label,mode,describe,load,board};

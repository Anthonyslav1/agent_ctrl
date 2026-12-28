const test = require('node:test');
const assert = require('node:assert/strict');
const model = require('./model.js');

test('renders task assignments from the CLI and escapes project-controlled text', async () => {
  const state = await model.load(async ([command]) => {
    if (command === 'status') return {mode:'safe',activeProject:{name:'<Moon>'}};
    if (command === 'tasks') return [{id:'task_abc'}];
    return {task:{id:'task_abc',title:'<img onerror=alert(1)>',status:'awaiting_approval',
      prompt:'<script>bad()</script>',delegationPlan:{leadLabel:'Claude Code'},steps:[{title:'Test',adapterId:'codex',status:'queued'}]}};
  });
  const html=model.board(state,'task_abc','testnonce','');
  for(const label of ['Safe mode','&lt;Moon&gt;','Needs approval','Claude Code','Codex']) assert.ok(html.includes(label));
  assert.ok(!html.includes('<img onerror') && !html.includes('<script>bad'));
});
test('refuses arguments that could be parsed as CLI switches', () => {
  assert.throws(()=>model.key('--serve'));
  assert.throws(()=>model.key('bad id'));
  assert.equal(model.key('task_abc123'),'task_abc123');
});
test('handles a fresh service', async () => {
  const state=await model.load(async ([key])=>key==='status'?{mode:'safe'}:[]);
  assert.match(model.board(state,null,'testnonce',''),/No tasks/);
});

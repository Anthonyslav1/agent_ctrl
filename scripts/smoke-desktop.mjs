// Exercise the real packaged binary using a temporary Electron profile.
import { _electron as electron } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
const scratch=mkdtempSync(join(tmpdir(),'agent-control-desktop-'));
const app=await electron.launch({
  executablePath:resolve('packages/desktop/release-win/win-unpacked/agent_ctrl.exe'),
  args:['--user-data-dir='+scratch],cwd:scratch,timeout:60000,
  env:{...process.env,AGENT_CONTROL_PROVIDER_PROBES:'0',AGENT_CONTROL_LIVE_AGENTS:'0'},
});
try {
  const win=await app.firstWindow({timeout:45000});
  const button=win.getByRole('button',{name:/try a safe demo/i});
  await button.waitFor({timeout:30000});
  assert.equal(new URL(win.url()).hostname,'127.0.0.1');
  await button.click();
  await win.getByRole('button',{name:/exit demo/i}).waitFor({timeout:15000});
  console.log('Packaged Windows app displayed onboarding and entered its safe demo.');
} finally { await app.close(); }

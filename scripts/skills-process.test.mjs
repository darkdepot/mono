import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT, resolveNativeBin } from './mono-parity.mjs';

const envInfo = resolveNativeBin({ label: 'skills-process' });

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
};

test('cleanup after parent exit signals the child process group', (t) => {
  if (!envInfo.bin) { t.skip(envInfo.skipReason); return; }
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-skills-proc-')));
  const pidFile = path.join(dir, 'child.pid');
  t.after(() => {
    if (fs.existsSync(pidFile)) {
      const p = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(p) && p > 1) { try { process.kill(p, 'SIGKILL'); } catch {} }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const stub = path.join(dir, 'host.mjs');
  fs.writeFileSync(stub, `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: ['ignore', process.stdout, process.stderr] });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
console.log(JSON.stringify({ type: 'ready', pid: child.pid }));
process.exit(0);
`);
  const reqFile = path.join(dir, 'req.json');
  fs.writeFileSync(reqFile, JSON.stringify({
    host: 'claude', cwd: dir, packRoot: REPO_ROOT, outputDir: path.join(dir, 'out'),
    binary: { command: process.execPath, args: [stub] },
    mcpServers: { monotest: { url: 'https://mcp.linear.app/mcp' } },
    workspaceProof: { tool: 'mcp__monotest__GetCurrentUser', path: ['name'], equals: 'Test Space' },
    timeoutMs: 3000, idleMs: 50,
    scenario: {
      prompt: 'Run', brief: 'Brief', allowedTools: ['*'],
      expectedReplies: [{
        id: 'r1', stage: 'idea', role: 'approval', asksStart: false,
        summary: ['S'], question: 'Q?', reply: 'ok', intent: 'agree',
        outcome: { approval: true, startNext: false }, response: ['Done.'],
      }],
    },
  }));
  const res = spawnSync(envInfo.bin, ['skills', 'run', reqFile], { cwd: dir, encoding: 'utf8', timeout: 15_000 });
  assert.notEqual(res.status, 0);
  const out = JSON.parse(res.stdout);
  assert.equal(out.process.cleanupErrors, undefined);
  const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(childPid) && childPid > 1);
  assert.equal(alive(childPid), false, 'descendant holding inherited pipes must be killed with the group');
});

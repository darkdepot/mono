import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { test } from './test-fixtures/shard.mjs';

const shard = pathToFileURL(path.join(import.meta.dirname, 'test-fixtures/shard.mjs')).href;
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

// A test file that imports shard.mjs and then blocks its main thread, the way
// a large fs.cpSync or execFileSync does, under a stand-in for `node --test`.
function startRunner(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-orphan-guard-'));
  const testFile = path.join(dir, 'blocked.test.mjs');
  fs.writeFileSync(testFile, `import ${JSON.stringify(shard)};
const wait = new Int32Array(new SharedArrayBuffer(4));
setTimeout(() => process.stdout.write('ready\\n'), 50);
setTimeout(() => { for (;;) Atomics.wait(wait, 0, 0, 1000); }, 100);
`);
  const runnerFile = path.join(dir, 'runner.mjs');
  fs.writeFileSync(runnerFile, `import { spawn } from 'node:child_process';
const child = spawn(process.execPath, [${JSON.stringify(testFile)}], { stdio: ['ignore', 'pipe', 'inherit'] });
child.stdout.once('data', () => process.stdout.write(child.pid + '\\n'));
setInterval(() => {}, 1000);
`);
  const runner = spawn(process.execPath, [runnerFile], { stdio: ['ignore', 'pipe', 'inherit'] });
  let child = null;
  t.after(() => {
    for (const pid of [runner.pid, child]) if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { runner, pid: once(runner.stdout, 'data').then(([chunk]) => (child = Number(String(chunk).trim()))) };
}

test('a test process stops within seconds once its runner is SIGKILLed, even with a blocked main thread', async t => {
  const { runner, pid } = startRunner(t);
  const child = await pid;
  assert.ok(Number.isInteger(child) && child > 1);
  await delay(600);
  assert.equal(alive(child), true, 'the guard must not stop a test whose runner is alive');
  runner.kill('SIGKILL');
  await once(runner, 'exit');
  const until = Date.now() + 5_000;
  while (alive(child) && Date.now() < until) await delay(100);
  assert.equal(alive(child), false, 'orphaned test process kept running after its runner died');
});

// The real runner: `sh -c 'node --test blocked.test.mjs'`, then kill only the
// runner, or only the shell around it (what a harness time limit can do).
async function realRunner(t, victim) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-orphan-runner-'));
  const testFile = path.join(dir, 'blocked.test.mjs');
  const pidFile = path.join(dir, 'pids');
  fs.writeFileSync(testFile, `import { test } from ${JSON.stringify(shard)};
import fs from 'node:fs'; test('blocks', async () => {
  fs.writeFileSync(${JSON.stringify(pidFile)}, process.ppid + ' ' + process.pid + '\\n');
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (;;) Atomics.wait(wait, 0, 0, 1000);
});
`);
  // A fresh runner: an inherited NODE_TEST_CONTEXT would make it a test child.
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const shell = spawn('/bin/sh', ['-c', `${JSON.stringify(process.execPath)} --test ${JSON.stringify(testFile)}; :`], { stdio: 'ignore', env });
  let pids = [];
  t.after(() => {
    for (const pid of [shell.pid, ...pids]) if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const until = Date.now() + 20_000;
  // The file appears before its text does: wait for the whole line, not for the file.
  let line = null;
  while (!(line = /^(\d+) (\d+)\n$/.exec(fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : '')) && Date.now() < until) await delay(50);
  assert.ok(line, 'the test file did not report its process numbers');
  pids = line.slice(1).map(Number);
  const [runner, file] = pids;
  await delay(600);
  assert.equal(alive(file), true, 'the guard must not stop a test whose runner is alive');
  process.kill(victim === 'shell' ? shell.pid : runner, 'SIGKILL');
  const end = Date.now() + 8_000;
  while (alive(file) && Date.now() < end) await delay(100);
  assert.equal(alive(file), false, `test file kept running after its ${victim} was killed`);
}

test('a real node --test file process stops once its runner is SIGKILLed', t => realRunner(t, 'runner'));

test('a real node --test file process stops once the shell around its runner is SIGKILLed', { skip: process.platform !== 'darwin' && 'launchd adoption is macOS-only' },
  t => realRunner(t, 'shell'));

// MONO-463: fixture children (detached fake CLIs, collectors) must not outlive their test.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { test } from './test-fixtures/shard.mjs';
import { awaitSweeps, guardScratch, ownerWatchdog, processTableAvailable, reapScratch, scratchProcesses } from './test-fixtures/fixture-processes.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (check()) return true; await sleep(50); }
  return check();
}
const noPs = processTableAvailable() ? false : 'process table unavailable (sandbox); the stub watchdog still applies';
const helper = new URL('./test-fixtures/fixture-processes.mjs', import.meta.url).href;

// An owner process models a test file: it writes a detached long-lived stub the
// way the delivery fixtures do, launches it, reports the stub PID and waits.
function startOwner(scratch, watchdog, janitor = false) {
  const owner = `import fs from 'node:fs';import {spawn} from 'node:child_process';import {ownerWatchdog,guardScratch} from ${JSON.stringify(helper)};
if(${janitor})guardScratch(${JSON.stringify(scratch)});
const stub=${JSON.stringify(path.join(scratch, 'bin/codex'))};fs.mkdirSync(${JSON.stringify(path.join(scratch, 'bin'))},{recursive:true});
const mate=${JSON.stringify(path.join(scratch, 'mate.pid'))};
const body=${watchdog}?ownerWatchdog():"const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('node:fs').writeFileSync("+JSON.stringify(mate)+",String(c.pid));";
fs.writeFileSync(stub,'#!'+process.execPath+'\\n'+body+'\\nsetInterval(()=>{},1000);\\n',{mode:0o700});
const child=spawn(stub,['exec','--json'],{detached:true,stdio:'ignore'});child.unref();
child.once('spawn',()=>console.log(child.pid));setInterval(()=>{},1000);`;
  const process_ = spawn(process.execPath, ['--input-type=module', '-e', owner], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    let out = '';
    process_.stdout.on('data', chunk => { out += chunk; if (out.includes('\n')) resolve({ owner: process_, stub: Number(out.trim()) }); });
    process_.once('exit', code => reject(new Error(`owner exited early: ${code}`)));
  });
}

test('a stub with the owner watchdog exits when its test process is SIGKILLed', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-fixture-watchdog-'));
  try {
    const { owner, stub } = await startOwner(scratch, true);
    assert.ok(alive(stub));
    owner.kill('SIGKILL');
    assert.ok(await until(() => !alive(stub)), 'the stub outlived its killed owner');
    if (!noPs) assert.deepEqual(scratchProcesses(scratch), []);
  } finally { await reapScratch(scratch, { graceMs: 0 }); fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('reapScratch finds and kills only processes of its scratch directory, with their group', { skip: noPs }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-fixture-reap-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-fixture-other-'));
  let bystander;
  try {
    // Without the watchdog the stub survives its killed owner: this is the leak.
    const { owner, stub } = await startOwner(scratch, false);
    owner.kill('SIGKILL');
    await sleep(300);
    assert.ok(alive(stub), 'fixture precondition: an unguarded detached stub survives');
    // The stub's own child shares its group, but its command line does not name the scratch dir.
    const matePid = path.join(scratch, 'mate.pid');
    assert.ok(await until(() => fs.existsSync(matePid) && fs.readFileSync(matePid, 'utf8') !== ''));
    const mate = Number(fs.readFileSync(matePid, 'utf8')); assert.ok(alive(mate));
    // A process of another directory is never touched.
    const elsewhere = path.join(other, 'bystander.js'); fs.writeFileSync(elsewhere, 'setInterval(()=>{},1000);');
    bystander = spawn(process.execPath, [elsewhere], { detached: true, stdio: 'ignore' }); bystander.unref();
    assert.deepEqual(scratchProcesses(scratch).map(row => row.pid), [stub]);
    const leaked = await reapScratch(scratch, { graceMs: 200 });
    assert.deepEqual(leaked.map(row => row.pid), [stub]);
    assert.ok(await until(() => !alive(stub) && !alive(mate)), 'the stub and its group are gone');
    assert.ok(alive(bystander.pid), 'a process of another directory stays alive');
    assert.deepEqual(await reapScratch(scratch, { graceMs: 0 }), [], 'nothing left after reaping');
  } finally {
    if (bystander?.pid) { try { process.kill(bystander.pid, 'SIGKILL'); } catch { /* exited */ } }
    await reapScratch(scratch, { graceMs: 0 });
    fs.rmSync(scratch, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true });
  }
});

test('awaitSweeps waits for a background sweep only, and reapScratch still reports a forgotten process', { skip: noPs }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-fixture-sweep-'));
  const start = name => {
    const file = path.join(scratch, name);
    fs.writeFileSync(file, 'setInterval(()=>{},1000);');
    const child = spawn(process.execPath, [file, '--root', scratch], { detached: true, stdio: 'ignore' });
    child.unref();
    return child;
  };
  try {
    const sweep = start('cleanup-sweep.mjs'), forgotten = start('forgotten.mjs');
    assert.ok(await until(() => scratchProcesses(scratch).length === 2));
    let done = false;
    const waiting = awaitSweeps(scratch).then(() => { done = true; });
    await sleep(300);
    assert.equal(done, false, 'the sweep is still running');
    sweep.kill('SIGKILL');
    await waiting;
    assert.ok(alive(forgotten.pid), 'the wait neither kills nor waits for other processes');
    const stuck = start('cleanup-sweep.mjs');
    assert.ok(await until(() => scratchProcesses(scratch).length === 2));
    await awaitSweeps(scratch, { limitMs: 0 });
    assert.deepEqual((await reapScratch(scratch, { graceMs: 0 })).map(row => row.pid).sort(), [forgotten.pid, stuck.pid].sort());
  } finally { await reapScratch(scratch, { graceMs: 0 }); fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('the scratch janitor reaps an unguarded stub and the directory when its test is SIGKILLed', { skip: noPs }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-fixture-janitor-'));
  try {
    const { owner, stub } = await startOwner(scratch, false, true);
    const matePid = path.join(scratch, 'mate.pid');
    assert.ok(await until(() => fs.existsSync(matePid) && fs.readFileSync(matePid, 'utf8') !== ''));
    const mate = Number(fs.readFileSync(matePid, 'utf8'));
    owner.kill('SIGKILL');
    assert.ok(await until(() => !alive(stub) && !alive(mate) && !fs.existsSync(scratch)), 'the janitor left the stub or the directory');
  } finally { await reapScratch(scratch, { graceMs: 0 }); fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('the scratch janitor exits on its own once the test removes the directory', { skip: noPs }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-fixture-janitor-done-'));
  const janitor = guardScratch(scratch);
  try {
    assert.ok(alive(janitor.pid));
    assert.doesNotMatch(execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(janitor.pid)], { encoding: 'utf8' }), new RegExp(path.basename(scratch)),
      'the janitor command line never names the directory it guards');
    fs.rmSync(scratch, { recursive: true, force: true });
    assert.ok(await until(() => !alive(janitor.pid)), 'the janitor outlived its directory');
  } finally { try { process.kill(janitor.pid, 'SIGKILL'); } catch { /* exited */ } fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('only a distinctive directory inside the temp root may be matched', () => {
  for (const dir of [os.tmpdir(), fs.realpathSync(os.tmpdir()), '/tmp', '/private/tmp', '/', path.join(os.tmpdir(), 'short'), path.join(os.homedir(), 'mono-fixture-elsewhere'), path.join(os.tmpdir(), '..', 'mono-fixture-escape')])
    assert.throws(() => scratchProcesses(dir), /vague scratch path/, dir);
  assert.doesNotThrow(() => scratchProcesses(path.join(os.tmpdir(), 'mono-fixture-inside')));
});

test('ownerWatchdog and guardScratch refuse an owner PID that would address a process group or everything', () => {
  for (const pid of [0, 1, -1, 1.5, '42']) {
    assert.throws(() => ownerWatchdog(pid), /invalid owner pid/);
    assert.throws(() => guardScratch(os.tmpdir() + '/mono-fixture-never', { ownerPid: pid }), /invalid owner pid/);
  }
  assert.match(ownerWatchdog(4242), /process\.kill\(4242,0\)/);
});

test('MONO-1306: reapScratch tolerates EPERM when the process exits, including a real macOS zombie group', { skip: noPs }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-fixture-eperm-ok-'));
  const stopFile = path.join(scratch, 'stop');
  const script = path.join(scratch, 'short.js');
  fs.writeFileSync(script, `const fs=require('node:fs');setInterval(()=>{if(fs.existsSync(${JSON.stringify(stopFile)}))process.exit(0);},25);`);
  const child = spawn(process.execPath, [script], { detached: true, stdio: 'ignore' });
  child.unref();
  try {
    assert.ok(await until(() => scratchProcesses(scratch).some(row => row.pid === child.pid)));
    let killCalls = 0;
    const leaked = await reapScratch(scratch, {
      graceMs: 0,
      killWaitMs: 5000,
      kill: () => {
        killCalls++;
        fs.writeFileSync(stopFile, 'stop');
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      },
    });
    assert.ok(killCalls > 0, 'reapScratch attempted to signal the survivor');
    assert.deepEqual(leaked.map(row => row.pid), [child.pid]);
    assert.deepEqual(scratchProcesses(scratch), []);
  } finally {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* exited */ }
    await reapScratch(scratch, { graceMs: 0 });
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  if (process.platform === 'darwin') {
    const zombieScratch = path.join(os.tmpdir(), 'mono-fixture-zombie-group');
    const parent = spawn('/usr/bin/perl', ['-MPOSIX=setsid', '-e', [
      '$| = 1;',
      'my $pid = fork(); die "fork: $!" unless defined $pid;',
      'if ($pid == 0) { setsid() >= 0 or exit 1; exit 0; }',
      'select(undef, undef, undef, 0.2);',
      'print "$pid\\n";',
      'sleep 5;',
    ].join(' ')], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      const zpid = await new Promise((resolve, reject) => {
        let out = '';
        parent.stdout.on('data', chunk => { out += chunk; if (out.includes('\n')) resolve(Number(out.trim())); });
        parent.once('exit', code => reject(new Error(`zombie parent exited early: ${code}`)));
      });
      // Confirm macOS itself raises EPERM on kill(-zpid, SIGKILL) for an all-zombie process group.
      assert.throws(() => process.kill(-zpid, 'SIGKILL'), { code: 'EPERM' });
      let calls = 0;
      const zombieRow = { pid: zpid, pgid: zpid, command: path.join(zombieScratch, 'zombie') };
      const reaped = await reapScratch(zombieScratch, {
        graceMs: 0,
        killWaitMs: 500,
        list: () => (calls++ === 0 ? [zombieRow] : []),
      });
      assert.deepEqual(reaped, [zombieRow]);
    } finally {
      parent.kill('SIGKILL');
    }
  }
});

test('MONO-1306: reapScratch fails with a clear error when a live process stays visible after EPERM', { skip: noPs }, async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-fixture-eperm-live-'));
  const script = path.join(scratch, 'alive.js');
  fs.writeFileSync(script, 'setInterval(() => {}, 1000);');
  const child = spawn(process.execPath, [script], { detached: true, stdio: 'ignore' });
  child.unref();
  try {
    assert.ok(await until(() => scratchProcesses(scratch).some(row => row.pid === child.pid)));
    await assert.rejects(
      () => reapScratch(scratch, {
        graceMs: 0,
        killWaitMs: 250,
        kill: () => { throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' }); },
      }),
      new RegExp(`could not stop.*EPERM.*${child.pid}`),
    );
    assert.ok(alive(child.pid), 'the live process is still running and was not hidden');
  } finally {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* exited */ }
    await reapScratch(scratch, { graceMs: 0 });
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('MONO-1371: ownerWatchdog works inside inline node -e stubs (even when ignoring SIGTERM)', async () => {
  const ownerCode = `import { spawn } from 'node:child_process';
import { ownerWatchdog } from ${JSON.stringify(helper)};
const child = spawn(process.execPath, ['-e', ownerWatchdog() + " process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 1000);"],
  { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
child.unref();
child.stdout.once('data', () => console.log(child.pid));
setInterval(() => {}, 1000);`;
  const owner = spawn(process.execPath, ['--input-type=module', '-e', ownerCode], { stdio: ['ignore', 'pipe', 'inherit'] });
  let stubPid = null;
  try {
    stubPid = await new Promise((resolve, reject) => {
      let out = '';
      owner.stdout.on('data', chunk => { out += chunk; if (out.includes('\n')) resolve(Number(out.trim())); });
      owner.once('exit', code => reject(new Error(`owner exited early: ${code}`)));
    });
    assert.ok(Number.isInteger(stubPid) && stubPid > 1);
    await sleep(500);
    assert.ok(alive(stubPid), 'inline eval stub must stay alive while its owner is alive');
    owner.kill('SIGKILL');
    assert.ok(await until(() => !alive(stubPid)), 'inline eval stub ignoring SIGTERM must exit once its owner is SIGKILLed');
  } finally {
    try { owner.kill('SIGKILL'); } catch {}
    if (stubPid) try { process.kill(stubPid, 'SIGKILL'); } catch {}
  }
});

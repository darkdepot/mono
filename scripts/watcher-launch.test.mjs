import { registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test, atomicFixtureJson as atomicJson } from './test-fixtures/shard.mjs';
import { guardScratch, ownerWatchdog, reapScratch } from './test-fixtures/fixture-processes.mjs';
import {
  DEFAULT_CHILD_EMERGENCY_MS,
  spawnManagedChild,
  waitForFileState,
  waitForPidExit,
} from './test-fixtures/ready-barrier.mjs';
import { copyPluginFixture } from './plugin-fixture.mjs';
import { fixtureGitEnv } from './fixtures/workbench.mjs';
import { ideaDispatchFixture, ideaProjectId } from './fixtures/idea-dispatch.mjs';
import { verifyIdeaArtifact } from './orchestrator/command-state.mjs';
import { checkIdea, ideaFingerprint } from './idea-gate.mjs';
import { preapplyRollbackBody, attemptLockFile, recordLaunchRefusal, assertNoLivePendingSpawn, pendingSpawnStatus } from './orchestrator/launch.mjs';
import { processInfo } from './runtime.mjs';
import { cleanAttempt } from './cleanup.mjs';
import { monoHome } from './mono-home.mjs';
import { createHash } from 'node:crypto';
process.env.MONO_CODEX_PROBE_BIN ??= new URL('./test-fixtures/fake-codex-linear.mjs', import.meta.url).pathname; // MONO-509 Linear path probe
process.env.MONO_LOGIN_PROBE_BIN ??= new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname; // MONO-516: never the real CLI login

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const pass = r => { assert.equal(r.status, 0, r.stderr + r.stdout); return r.stdout.trim(); };
const pulse = root => atomicJson(path.join(root, 'watcher.json'), {
  pid: process.pid, procStart: 'fixture-start', packVersion: fs.readFileSync(path.join(checkout, 'VERSION'), 'utf8').trim(),
  startedAt: new Date().toISOString(), beatAt: new Date().toISOString(), intervalSec: 30,
});
const stopped = pid => waitForPidExit(pid, { signal: 'SIGTERM', graceMs: 10_000, timeoutMs: DEFAULT_CHILD_EMERGENCY_MS });
function fixture({ mcpServers, mcpChoices } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-watcher-')));
  guardScratch(scratch);
  const catalog = registerFixtureCatalog(scratch);
  const root = path.join(scratch, 'root'), pack = path.join(scratch, 'pack'), repo = path.join(scratch, 'repo');
  const bin = path.join(scratch, 'bin'), snapshot = path.join(scratch, 'snapshot'), issue = 'MONO-999';
  const evidence = path.join(scratch, 'evidence'), config = path.join(repo, '.agents/mono-workflow.config.json');
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const env = { ...clean, ...fixtureGitEnv, PATH: `${bin}:${process.env.PATH}`, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const run = (command, args, cwd = repo) => spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const call = (script, ...args) => run(process.execPath, [path.join(pack, 'scripts', script), ...args]);
  for (const dir of [repo, bin, path.join(root, 'reports')]) fs.mkdirSync(dir, { recursive: true });
  copyPluginFixture(pack);
  put(path.join(bin, 'codex'), `#!/usr/bin/env node\n${ownerWatchdog()}\nif (process.argv[2] === 'debug') process.exit(1);\nconsole.log(JSON.stringify({type:"thread.started",thread_id:"watcher-fixture"}));setInterval(()=>{},1000);\n`);
  fs.chmodSync(path.join(bin, 'codex'), 0o700);
  put(path.join(bin, 'ps'), '#!/bin/sh\necho fixture-start\n'); fs.chmodSync(path.join(bin, 'ps'), 0o700);
  const policy = read(path.join(checkout, '.agents/mono.config.json'));
  policy.orchestration.transport = 'codex-cli';
  policy.models = { ...policy.models, roles: { ...policy.models?.roles, 'worker-default': { engine: 'codex' }, 'worker-complex': { engine: 'codex' } } };
  if (mcpServers) policy.orchestration.codex = { mcpServers };
  policy.ideaGate = { since: '2026-10-17' };
  policy.orchestration.dispatch = { product: 'watcher-fixture', evidenceRoot: evidence, openDecisions: 0, lifecycle_moves: [], verification: { command: 'node', args: ['scripts/verify.mjs'] } };
  atomicJson(config, policy); put(path.join(repo, '.gitignore'), '.worktrees/\n.orchestrator/\n');
  const choices = path.join(repo, '.agents', 'mono-workflow.choices.json');
  if (mcpChoices) atomicJson(choices, { orchestration: { codex: { mcpServers: mcpChoices } } });
  pass(run('git', ['init', '-b', 'main']));
  pass(run('git', ['add', '.'])); pass(run('git', ['commit', '-m', 'base']));
  const origin = path.join(scratch, 'origin.git'); pass(run('git', ['init', '--bare', origin]));
  pass(run('git', ['remote', 'add', 'origin', origin])); pass(run('git', ['push', 'origin', 'main']));
  atomicJson(path.join(root, 'control.json'), { state: 'active' }); atomicJson(path.join(root, 'workers.json'), {});
  put(path.join(snapshot, `issue-${issue}.md`), '# Watcher fixture\n# Что сделать\nWatch.\n# Готовность агента\nAFK\n# Как проверить\nWatch.\n# Ключевые контракты\nNo lost events.\nРиск: risky\n');
  for (const name of ['approval', 'project-brief', 'prd', 'tech-spec']) put(path.join(snapshot, name + '.md'), 'Approved fixture\n');
  ideaDispatchFixture(snapshot, issue);
  const writable = path.join(scratch, 'writable.json'); atomicJson(writable, []);
  const args = ['--issue', issue, '--root', root, '--config', config, '--snapshot', snapshot, '--skills-root', pack, '--worker-writable-roots', writable];
  const dispatch = (...extra) => call('orchestrator/dispatch.mjs', ...args, ...extra);
  const entry = () => read(path.join(root, 'workers.json'))[issue];
  const retire = async () => { const e = entry(); if (e?.pid) await stopped(e.pid); atomicJson(path.join(root, 'workers.json'), {}); };
  const cleanup = async () => { await retire(); await reapScratch(scratch, { graceMs: 0 }); catalog.unregister(); fs.rmSync(scratch, { recursive: true, force: true }); };
  return { scratch, root, pack, repo, evidence, config, choices, snapshot, issue, run, call, dispatch, entry, retire, cleanup, env };
}

test('a saved Workbench prompt cannot repeat a pending or reverted pre-application', async () => {
  const f = fixture();
  try {
    const wt = path.join(f.repo, '.worktrees', f.issue);
    pass(f.run('git', ['worktree', 'add', wt, '-b', `mono/${f.issue.toLowerCase()}`]));
    put(path.join(wt, 'dirty'), 'x');
    assert.match(f.dispatch().stderr, /dirty/);
    fs.unlinkSync(path.join(wt, 'dirty'));
    const file = path.join(f.root, 'dispatch', f.issue + '-a1', 'spawn.json');
    const saved = read(file);
    const workbenchPreapply = 'PREAPPLY ' + f.issue + ' base ' + pass(f.run('git', ['rev-parse', 'HEAD'])) + ' per mandate example';
    atomicJson(file, { ...saved, workbenchAppliedHead: pass(f.run('git', ['rev-parse', 'HEAD'])), workbenchPreapply });
    for (const text of [
      '',
      '- previous ' + workbenchPreapply + '-other',
      `- 2026-12-22T10:00:00Z ${workbenchPreapply}\n- 2026-12-22T10:00:01Z ${preapplyRollbackBody(workbenchPreapply)}\n`,
    ]) {
      put(path.join(f.root, 'ledger.md'), text);
      const refused = f.call('orchestrator/spawn.mjs', '--request', file);
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, /PREAPPLY/);
      assert.deepEqual(read(path.join(f.root, 'workers.json')), {});
    }
    for (const workbenchAppliedHead of ['pending', '1'.repeat(40)]) {
      atomicJson(file, { ...saved, workbenchAppliedHead });
      const result = f.call('orchestrator/spawn.mjs', '--request', file);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /отменена подготовка/);
      assert.deepEqual(read(path.join(f.root, 'workers.json')), {});
      assert.equal(fs.existsSync(path.join(f.root, 'attempts.json')), false);
    }
  } finally { await f.cleanup(); }
});

test('MONO-1084: direct start works without watcher PID/pulse or control.state; explicit owner control.halt still stops launch', async t => {
  const f = fixture();
  try {
    // Remove control.json and watcher.json entirely: direct start succeeds.
    fs.rmSync(path.join(f.root, 'control.json'), { force: true });
    fs.rmSync(path.join(f.root, 'watcher.json'), { force: true });
    fs.rmSync(path.join(f.root, 'workers.json'), { force: true });
    const first = JSON.parse(pass(f.dispatch()));
    const launched = path.join(f.root, 'dispatch', `${f.issue}-a1`);
    assert.equal(Object.hasOwn(read(path.join(launched, 'pins.json')), 'handshake'), false);
    assert.equal(read(path.join(launched, 'pins.json')).hostVerification, true);
    assert.equal(Object.hasOwn(read(path.join(launched, 'pins.json')), 'screenCheck'), false);
    assert.match(fs.readFileSync(path.join(launched, 'dispatch.md'), 'utf8'), /## Проверка на хосте\n\nЗакреплено `hostVerification: true`/);
    await stopped(first.pid);

    // Explicit owner halt still refuses dispatch, spawn and resume.
    const requestFile = path.join(launched, 'spawn.json');
    pass(f.call('orchestrator/spawn.mjs', '--pins', requestFile));
    const resumeFile = path.join(f.scratch, 'resume.md'); put(resumeFile, 'Continue the same issue.');
    const resumeRequest = path.join(f.scratch, 'resume.json'); atomicJson(resumeRequest, { root: f.root, issue: f.issue, resumeFile });
    atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true });
    for (const r of [f.dispatch(), f.call('orchestrator/spawn.mjs', '--request', requestFile), f.call('orchestrator/resume.mjs', '--request', resumeRequest)]) {
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /halt:/);
    }
    assert.equal(read(path.join(f.root, 'attempts.json'))[f.issue], 1);

    // Non-active control.state (idle/draining) and missing/stale/future/dead/reused watcher.json all resume directly.
    for (const [name, setup] of [
      ['missing-watcher-idle', () => { fs.rmSync(path.join(f.root, 'watcher.json'), { force: true }); atomicJson(path.join(f.root, 'control.json'), { state: 'idle', halt: false }); }],
      ['stale-watcher-draining', () => { pulse(f.root); const p = read(path.join(f.root, 'watcher.json')); p.beatAt = new Date(Date.now() - 91_000).toISOString(); atomicJson(path.join(f.root, 'watcher.json'), p); atomicJson(path.join(f.root, 'control.json'), { state: 'draining', halt: false }); }],
      ['dead-watcher-no-control', () => { pulse(f.root); const p = read(path.join(f.root, 'watcher.json')); p.pid = 2147483647; atomicJson(path.join(f.root, 'watcher.json'), p); fs.rmSync(path.join(f.root, 'control.json'), { force: true }); }],
      ['reused-watcher', () => { pulse(f.root); const p = read(path.join(f.root, 'watcher.json')); p.procStart = 'reused'; atomicJson(path.join(f.root, 'watcher.json'), p); }],
    ]) await t.test(`resume-${name}`, async () => {
      setup();
      const resumed = JSON.parse(pass(f.call('orchestrator/resume.mjs', '--request', resumeRequest)));
      assert.equal(read(path.join(f.root, 'attempts.json'))[f.issue], 1);
      await stopped(resumed.pid);
    });
  } finally { await f.cleanup(); }
});

test('watch-phase-regress', async () => {
  const f = fixture(); let watcher;
  try {
    pulse(f.root); pass(f.dispatch()); const entry = f.entry();
    const head = pass(f.run('git', ['rev-parse', 'HEAD'], entry.worktree));
    const report = (phase, sequence, publishedAt) => ({ ...entry, phase, sequence, kind: 'phase', head, publishedAt,
      linear_mutations_pending: [], capsule: { phase, head, open_queue: [], decisions: [], writable_roots: entry.workerWritableRoots } });
    const phaseFile = phase => path.join(f.root, 'reports', `${f.issue}-phase-${phase}.json`);
    atomicJson(phaseFile('ship'), report('ship', 2, new Date(Date.now() - 5000).toISOString()));
    watcher = await spawnManagedChild(
      process.execPath,
      [path.join(f.pack, 'scripts/watch-workers.mjs'), '--root', f.root, '--interval-sec', '1'],
      { env: f.env, stdio: ['ignore', 'pipe', 'pipe'], emergencyTimeoutMs: DEFAULT_CHILD_EMERGENCY_MS, label: 'watch-phase-regress' },
    );
    const waitOutput = matcher => watcher.stdout.waitFor(matcher, {
      timeoutMs: DEFAULT_CHILD_EMERGENCY_MS,
      child: watcher.child,
      getDiagnostics: () => watcher.stderr.output,
    });
    await waitOutput('phase ship sequence 2');
    atomicJson(phaseFile('code'), report('code', 3, new Date().toISOString()));
    await waitOutput('phase code sequence 3');
    atomicJson(phaseFile('preflight'), report('preflight', 7, new Date().toISOString()));
    await waitOutput('phase preflight sequence 7');
    const heartbeatFile = path.join(f.root, 'watcher.json');
    const heartbeat = read(heartbeatFile);
    assert.equal(heartbeat.pid, watcher.pid); assert.equal(heartbeat.procStart, 'fixture-start');
    assert.equal(heartbeat.intervalSec, 1); assert.ok(heartbeat.packVersion); assert.ok(Date.parse(heartbeat.startedAt));
    await waitForFileState(
      heartbeatFile,
      file => read(file).beatAt !== heartbeat.beatAt,
      { timeoutMs: DEFAULT_CHILD_EMERGENCY_MS, child: watcher.child, label: 'watcher.json beatAt advance', getDiagnostics: () => watcher.stderr.output },
    );
    assert.equal(watcher.stdout.output.split('\n').filter(line => line.includes('EVENT:phase ')).length, 3, 'unchanged scans do not repeat phase events');
    const publishedAt = new Date().toISOString();
    atomicJson(phaseFile('code'), report('code', 4, publishedAt));
    atomicJson(phaseFile('preflight'), report('preflight', 8, publishedAt));
    await waitOutput(text => text.includes('phase code sequence 4') && text.includes('phase preflight sequence 8'));
  } finally { if (watcher) await watcher.stop(); await f.cleanup(); }
});

test('watch-phase-regress one-shot scan preserves the live observer pulse', async () => {
  const f = fixture(); let watcher;
  try {
    watcher = await spawnManagedChild(
      process.execPath,
      [path.join(f.pack, 'scripts/watch-workers.mjs'), '--root', f.root, '--interval-sec', '30'],
      { env: f.env, stdio: ['ignore', 'pipe', 'pipe'], emergencyTimeoutMs: DEFAULT_CHILD_EMERGENCY_MS, label: 'watch-phase-oneshot' },
    );
    const file = path.join(f.root, 'watcher.json');
    await waitForFileState(
      file,
      target => read(target).pid === watcher.pid,
      { timeoutMs: DEFAULT_CHILD_EMERGENCY_MS, child: watcher.child, label: 'watcher.json initial pulse', getDiagnostics: () => watcher.stderr.output },
    );
    const before = fs.readFileSync(file);
    assert.equal(read(file).pid, watcher.pid);
    pass(f.call('watch-workers.mjs', '--root', f.root, '--once'));
    assert.deepEqual(fs.readFileSync(file), before, 'one-shot observation must preserve the persistent watcher identity and pulse');
  } finally { if (watcher) await watcher.stop(); await f.cleanup(); }
});

test('explicit owner halt through task-change resume: a refused resume records no task change; missing watcher resumes directly', async () => {
  const f = fixture();
  try {
    pass(f.dispatch()); const entry = f.entry(); await stopped(entry.pid);
    atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true });
    const url = `https://linear.app/fixture/issue/${f.issue}/x#comment-1`;
    const resumeFile = path.join(f.scratch, 'task-change.md'); put(resumeFile, `Изменение задачи: ${url}\n`);
    const request = path.join(f.scratch, 'task-change.json'); atomicJson(request, { root: f.root, issue: f.issue, resumeFile, taskChange: url });
    const changes = path.join(f.root, 'dispatch', `${f.issue}-a1`, 'task-changes.json');
    const r = f.call('orchestrator/resume.mjs', '--request', request);
    assert.notEqual(r.status, 0); assert.match(r.stdout + r.stderr, /halt:/);
    assert.equal(f.entry().pid, entry.pid); assert.equal(f.entry().last_resume, undefined);
    assert.equal(fs.existsSync(changes), false, 'an undelivered task change is not recorded');
    fs.rmSync(path.join(f.root, 'control.json'), { force: true });
    fs.rmSync(path.join(f.root, 'watcher.json'), { force: true });
    pass(f.call('orchestrator/resume.mjs', '--request', request));
    const recordedChanges = read(changes);
    assert.deepEqual(recordedChanges.map(change => change.url), [url]);
    assert.equal(recordedChanges[0].status, undefined);
    assert.equal(recordedChanges[0].pending, undefined);
    assert.equal(read(path.join(f.root, 'attempts.json'))[f.issue], 1, 'clearing halt resumes the same attempt without watcher');
  } finally { await f.cleanup(); }
});

test('review-retry resume: recorded beside the launch pins, dropped when the launch is refused, exclusive with a task change (MONO-483)', async () => {
  const f = fixture();
  try {
    pulse(f.root); pass(f.dispatch()); const entry = f.entry(); await stopped(entry.pid);
    const attempt = path.join(f.root, 'dispatch', `${f.issue}-a1`), retries = path.join(attempt, 'review-retries.json');
    const resumeFile = path.join(f.scratch, 'review-retry.md'); put(resumeFile, 'The network is back; request the same head again.\n');
    const request = path.join(f.scratch, 'review-retry.json'), resume = body => { atomicJson(request, body); return f.call('orchestrator/resume.mjs', '--request', request); };
    const url = `https://linear.app/fixture/issue/${f.issue}/x#comment-1`;
    let r = resume({ root: f.root, issue: f.issue, resumeFile, reviewRetry: true, taskChange: url });
    assert.notEqual(r.status, 0); assert.match(r.stderr, /reviewRetry and taskChange are exclusive/);
    r = resume({ root: f.root, issue: f.issue, resumeFile, reviewRetry: 'yes' });
    assert.notEqual(r.status, 0); assert.match(r.stderr, /reviewRetry must be true/);
    // A refused launch (here: explicit owner halt) delivers nothing and records no retry.
    atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true });
    r = resume({ root: f.root, issue: f.issue, resumeFile, reviewRetry: true });
    assert.notEqual(r.status, 0); assert.match(r.stdout + r.stderr, /halt:/);
    assert.equal(fs.existsSync(retries), false, 'an undelivered retry is not recorded');
    // A spawn that fails after the retry was recorded drops exactly that retry.
    atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: false });
    const launch = path.join(f.pack, 'scripts/orchestrator/launch.mjs'), source = fs.readFileSync(launch, 'utf8'), spawnLine = 'child = spawn(command, args, options);';
    assert.ok(source.includes(spawnLine));
    put(launch, source.replace(spawnLine, `throw new Error('fixture spawn refused'); ${spawnLine}`));
    r = resume({ root: f.root, issue: f.issue, resumeFile, reviewRetry: true });
    assert.notEqual(r.status, 0); assert.match(r.stderr, /fixture spawn refused/);
    assert.deepEqual(read(retries), [], 'a refused spawn drops the retry it recorded');
    put(launch, source);
    pass(resume({ root: f.root, issue: f.issue, resumeFile, reviewRetry: true }));
    assert.deepEqual(read(retries).map(retry => retry.number), [1]);
    assert.ok(!f.entry().workerWritableRoots.some(root => attempt === root || attempt.startsWith(root + path.sep)), 'the retry file is outside every worker grant');
    assert.equal(fs.existsSync(path.join(attempt, 'task-changes.json')), false, 'a review retry is not a task change');
    assert.equal(read(path.join(f.root, 'attempts.json'))[f.issue], 1, 'the same attempt resumes');
  } finally { await f.cleanup(); }
});

// MONO-512: there is no extra round; resume refuses extraRound like any other unknown field. A resume that writes a
// control file still waits for this attempt's round in flight and for every host verification run of the root.
test('resume without an extra round: extraRound refused, control-file writes wait for rounds and host runs (MONO-512)', async () => {
  const f = fixture();
  try {
    pulse(f.root); pass(f.dispatch()); const entry = f.entry(); await stopped(entry.pid);
    const attempt = path.join(f.root, 'dispatch', `${f.issue}-a1`), pinsFile = path.join(attempt, 'pins.json'), pins = read(pinsFile);
    const resumeFile = path.join(f.scratch, 'resume.md'); put(resumeFile, 'Fix the last finding and request the next round.\n');
    const request = path.join(f.scratch, 'resume.json'), resume = body => { atomicJson(request, body); return f.call('orchestrator/resume.mjs', '--request', request); };
    const registryBefore = () => fs.readFileSync(path.join(f.root, 'workers.json'), 'utf8');
    const refused = (body, line) => {
      const before = registryBefore(), r = resume({ root: f.root, issue: f.issue, resumeFile, ...body });
      assert.notEqual(r.status, 0); assert.match(r.stderr, line);
      assert.equal(registryBefore(), before, 'a refusal leaves the registry as it was');
      for (const file of ['task-changes.json', 'review-retries.json', 'extra-round.json']) assert.equal(fs.existsSync(path.join(attempt, file)), false, `a refusal writes no ${file}`);
    };
    const url = `https://linear.app/fixture/issue/${f.issue}/x#comment-1`;
    refused({ extraRound: { reason: 'one more round' } }, /resume takes only root, issue, resumeFile, taskChange and reviewRetry; extraRound/);
    const { admitRound, recordResult, hostRunMarker, evidenceSnapshot } = await import('./review-rounds.mjs');
    const tip = 'c'.repeat(40), admission = admitRound(f.root, f.issue, 1, { root: f.root, head: tip, collect: false, collectionId: `preflight-collect:${tip}:1` });
    refused({ reviewRetry: true }, /review round preflight-collect:c+:1 has no result yet/);
    recordResult(f.root, f.issue, 1, admission, { status: 'done' });
    const marker = hostRunMarker(pins.evidenceRoot, `preflight-collect:${tip}:2`);
    put(marker, JSON.stringify({ collectionId: `preflight-collect:${tip}:2`, group: null, snapshot: evidenceSnapshot(pins.evidenceRoot, pinsFile) }));
    refused({ taskChange: url }, /host verification .* is running or unrecovered/);
    refused({ reviewRetry: true }, /host verification .* is running or unrecovered/);
    fs.rmSync(marker);
  } finally { await f.cleanup(); }
});

test('dispatch creates only active launch pins', async () => {
  const f = fixture();
  try {
    pulse(f.root); const launched = JSON.parse(pass(f.dispatch()));
    const pins = read(launched.pins.file);
    assert.equal(pins.worktree, path.join(f.repo, '.worktrees', f.issue));
    assert.equal(fs.existsSync(path.join(f.evidence, 'datasets')), false);
  } finally { await f.cleanup(); }
});

test('MONO-1275: --branch continues the open PR branch from origin instead of a new mono/<key>', async () => {
  const f = fixture();
  try {
    pulse(f.root);
    const branch = 'owner/mono-999-taken-over';
    pass(f.run('git', ['switch', '-q', '-c', branch]));
    put(path.join(f.repo, 'work.txt'), 'started elsewhere\n');
    pass(f.run('git', ['add', 'work.txt'])); pass(f.run('git', ['commit', '-q', '-m', 'started elsewhere']));
    const head = pass(f.run('git', ['rev-parse', 'HEAD']));
    pass(f.run('git', ['push', '-q', 'origin', branch])); pass(f.run('git', ['switch', '-q', 'main'])); pass(f.run('git', ['branch', '-D', branch]));
    assert.match(f.dispatch('--branch', 'main').stderr, /not a task branch/);
    assert.match(f.dispatch('--branch', 'owner/missing').stderr, /no branch owner\/missing on origin/);
    const launched = JSON.parse(pass(f.dispatch('--branch', branch)));
    const pins = read(launched.pins.file);
    assert.equal(pins.branch, branch);
    assert.equal(pass(f.run('git', ['symbolic-ref', '--short', 'HEAD'], pins.worktree)), branch);
    assert.equal(pass(f.run('git', ['merge-base', '--is-ancestor', head, 'HEAD'], pins.worktree)), '');
    assert.equal(f.run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/mono/${f.issue.toLowerCase()}`]).status, 1);
    await stopped(launched.pid);
  } finally { await f.cleanup(); }
});

test('MONO-1275: a taken-back branch behind origin fast-forwards before the launch', async () => {
  const f = fixture();
  try {
    pulse(f.root);
    const branch = `mono/${f.issue.toLowerCase()}`, other = path.join(f.scratch, 'other');
    pass(f.run('git', ['branch', branch])); pass(f.run('git', ['push', '-q', 'origin', branch]));
    pass(f.run('git', ['clone', '-q', '-b', branch, path.join(f.scratch, 'origin.git'), other]));
    put(path.join(other, 'work.txt'), 'pushed by the other side\n');
    pass(f.run('git', ['add', 'work.txt'], other)); pass(f.run('git', ['commit', '-q', '-m', 'other side'], other)); pass(f.run('git', ['push', '-q'], other));
    const head = pass(f.run('git', ['rev-parse', 'HEAD'], other));
    const launched = JSON.parse(pass(f.dispatch('--branch', branch)));
    assert.equal(pass(f.run('git', ['merge-base', '--is-ancestor', head, 'HEAD'], read(launched.pins.file).worktree)), '');
    await stopped(launched.pid);
  } finally { await f.cleanup(); }
});

test('MONO-1275: taking a branch back never overwrites an ignored file in the open worktree', async () => {
  const f = fixture();
  try {
    pulse(f.root);
    const branch = 'owner/mono-999-taken-over', other = path.join(f.scratch, 'other');
    pass(f.run('git', ['branch', branch])); pass(f.run('git', ['push', '-q', 'origin', branch]));
    const first = JSON.parse(pass(f.dispatch('--branch', branch)));
    await stopped(first.pid);
    const worktree = read(first.pins.file).worktree, kept = path.join(worktree, '.orchestrator', 'options.txt');
    put(kept, 'LOCAL fixture\n');
    const head = pass(f.run('git', ['rev-parse', 'HEAD'], worktree));
    pass(f.run('git', ['clone', '-q', '-b', branch, path.join(f.scratch, 'origin.git'), other]));
    put(path.join(other, '.gitignore'), '.worktrees/\n'); put(path.join(other, '.orchestrator', 'options.txt'), 'REMOTE fixture\n');
    pass(f.run('git', ['add', '.'], other)); pass(f.run('git', ['commit', '-q', '-m', 'other side'], other)); pass(f.run('git', ['push', '-q'], other));
    await f.retire();
    const again = f.dispatch('--branch', branch);
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /dispatch refused:.*cannot fast-forward.*would be overwritten.*\.orchestrator\/options\.txt.*nothing changed, attempt not spent/i);
    assert.equal(fs.readFileSync(kept, 'utf8'), 'LOCAL fixture\n');
    assert.equal(pass(f.run('git', ['rev-parse', 'HEAD'], worktree)), head);
  } finally { await f.cleanup(); }
});

test('explicit owner halt after launch preparation and before resume still stops launch', async t => {
  for (const mode of ['spawn', 'resume']) await t.test(mode, async () => {
    const f = fixture();
    try {
      if (mode !== 'spawn') { pass(f.dispatch()); await stopped(f.entry().pid); }
      const launch = path.join(f.pack, 'scripts/orchestrator/launch.mjs'), source = fs.readFileSync(launch, 'utf8');
      const anchor = mode === 'spawn' ? 'const lifecycleMoves = request.lifecycle_moves ?? [];' : 'let change = null, retry = null;';
      assert.ok(source.includes(anchor));
      put(launch, source.replace(anchor, `fs.writeFileSync(path.join(request.root, 'control.json'), JSON.stringify({ halt: true })); ${anchor}`));
      const resumeFile = path.join(f.scratch, 'race-resume.md'); put(resumeFile, 'Continue.');
      const request = path.join(f.scratch, 'race-resume.json'); atomicJson(request, { root: f.root, issue: f.issue, resumeFile });
      const run = () => mode === 'spawn' ? f.dispatch() : f.call('orchestrator/resume.mjs', '--request', request);
      const refused = run(); assert.notEqual(refused.status, 0); assert.match(refused.stdout + refused.stderr, /halt:/);
      if (mode === 'spawn') {
        assert.deepEqual(read(path.join(f.root, 'workers.json')), {});
        assert.equal(fs.existsSync(path.join(f.root, 'attempts.json')), false);
      } else {
        assert.equal(read(path.join(f.root, 'attempts.json'))[f.issue], 1);
        assert.equal(f.entry().last_resume, undefined);
      }
      put(launch, source); atomicJson(path.join(f.root, 'control.json'), { halt: false }); pass(run());
      assert.equal(read(path.join(f.root, 'attempts.json'))[f.issue], 1);
    } finally { await f.cleanup(); }
  });
});

test('MONO-1084: stale/dead and reused PIDs in workers.json do not block new attempts, while repeated request delivery and live workers do not double-launch', async () => {
  const f = fixture();
  try {
    fs.rmSync(path.join(f.root, 'control.json'), { force: true });
    fs.rmSync(path.join(f.root, 'watcher.json'), { force: true });
    const a1 = JSON.parse(pass(f.dispatch()));
    assert.equal(a1.attempt, 1);
    const spawnA1 = path.join(f.root, 'dispatch', `${f.issue}-a1`, 'spawn.json');

    // While a1 is LIVE, both repeated spawn.json delivery and a second dispatch refuse (no duplicate launch).
    const dupLiveSpawn = f.call('orchestrator/spawn.mjs', '--request', spawnA1);
    assert.notEqual(dupLiveSpawn.status, 0);
    assert.match(dupLiveSpawn.stderr, /live worker is still running/);
    const dupLiveDispatch = f.dispatch();
    assert.notEqual(dupLiveDispatch.status, 0);
    assert.match(dupLiveDispatch.stderr, /live worker is still running/);
    assert.equal(read(path.join(f.root, 'attempts.json'))[f.issue], 1);

    // Stop a1 leaving its dead PID entry in workers.json (not retired).
    await stopped(a1.pid);
    // Repeated delivery of the SAME spawn.json must still refuse (no duplicate launch).
    const dupDeadSpawn = f.call('orchestrator/spawn.mjs', '--request', spawnA1);
    assert.notEqual(dupDeadSpawn.status, 0);
    assert.match(dupDeadSpawn.stderr, /stale dispatch attempt|duplicate dispatch/);
    assert.equal(read(path.join(f.root, 'attempts.json'))[f.issue], 1);

    // A new dispatch succeeds directly as attempt 2 despite the stale dead PID in workers.json.
    const a2 = JSON.parse(pass(f.dispatch()));
    assert.equal(a2.attempt, 2);
    assert.equal(f.entry().attempt, 2);
    await stopped(a2.pid);

    // Reused live PID (different procStart) in workers.json also does not block attempt 3.
    const workers = read(path.join(f.root, 'workers.json'));
    workers[f.issue] = { ...workers[f.issue], pid: process.pid, procStart: 'old-reused-incarnation' };
    atomicJson(path.join(f.root, 'workers.json'), workers);
    const a3 = JSON.parse(pass(f.dispatch()));
    assert.equal(a3.attempt, 3);
    assert.equal(f.entry().attempt, 3);
    await stopped(a3.pid);
  } finally { await f.cleanup(); }
});

test('MONO-1084: per-attempt locking only — no global dispatch.lock/launch.lock, zero network calls under lock, concurrent issues do not block', async () => {
  const f = fixture();
  try {
    fs.rmSync(path.join(f.root, 'control.json'), { force: true });
    fs.rmSync(path.join(f.root, 'watcher.json'), { force: true });
    const attemptLock = path.join(f.root, 'locks', `${f.issue}.lock`);
    const otherIssueLock = path.join(f.root, 'locks', 'MONO-998.lock');
    const globalDispatchLock = path.join(f.root, 'dispatch.lock');
    const globalLaunchLock = path.join(f.root, 'launch.lock');

    // Hold global dispatch.lock, launch.lock, AND another issue's lock externally.
    atomicJson(globalDispatchLock, { pid: process.pid, lockId: 'external-dispatch' });
    atomicJson(globalLaunchLock, { pid: process.pid, lockId: 'external-launch' });
    atomicJson(otherIssueLock, { pid: process.pid, lockId: 'external-other-issue' });

    // Prove fetchMain (git fetch) runs with ZERO attempt locks held and dispatch runs no login probe.
    const seenLogin = path.join(f.scratch, 'login-seen.jsonl');
    const fetchSeen = path.join(f.scratch, 'fetch-seen.txt');
    const realGit = pass(f.run('which', ['git']));
    put(path.join(f.scratch, 'bin', 'git'), `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "fetch" ]; then [ -e ${JSON.stringify(attemptLock)} ] && echo locked >> ${JSON.stringify(fetchSeen)} || echo unlocked >> ${JSON.stringify(fetchSeen)}; break; fi; done\nexec ${JSON.stringify(realGit)} "$@"\n`);
    fs.chmodSync(path.join(f.scratch, 'bin', 'git'), 0o700);
    f.env.MONO_FAKE_LOGIN = JSON.stringify({ codex: true, seenFile: seenLogin, lockFile: attemptLock });

    const launched = JSON.parse(pass(f.dispatch()));
    assert.equal(launched.attempt, 1);
    assert.equal(fs.existsSync(globalDispatchLock), true, 'global dispatch.lock stays untouched');
    assert.equal(fs.existsSync(globalLaunchLock), true, 'global launch.lock stays untouched');
    assert.equal(fs.existsSync(otherIssueLock), true, 'another issue lock stays untouched');
    assert.equal(fs.existsSync(attemptLock), false, 'own attempt lock is released after dispatch');
    assert.equal(fs.existsSync(seenLogin), false, 'MONO-1081: dispatch runs no pre-launch login probe');
    assert.deepEqual(fs.readFileSync(fetchSeen, 'utf8').trim().split('\n'), ['unlocked'], 'git fetch ran outside per-attempt lock');
    await stopped(launched.pid);

    // Holding THIS issue's own attempt lock serializes concurrent writes to the same attempt.
    atomicJson(attemptLock, { pid: process.pid, lockId: 'same-issue-held' });
    const contended = f.dispatch();
    assert.notEqual(contended.status, 0);
    assert.match(contended.stderr, /operation locked/);
    fs.rmSync(attemptLock, { force: true });
  } finally { await f.cleanup(); }
});

test('AC4 dispatch preserves existing evidence archives', async () => {
  const f = fixture();
  try {
    const archive = path.join(f.evidence, 'datasets', `${f.issue}-scope.v9.md`);
    put(archive, '# Historical scope\n');
    const bytes = fs.readFileSync(archive), hash = createHash('sha256').update(bytes).digest('hex');
    put(archive + '.sha256', hash + '\n');
    pulse(f.root); pass(f.dispatch());
    assert.deepEqual(fs.readFileSync(archive), bytes); assert.equal(fs.readFileSync(archive + '.sha256', 'utf8').trim(), hash);
  } finally { await f.cleanup(); }
});

test('MONO-1083 regression(blocker 1): real dispatch accepts short package without mono-idea or Research, and with approved idea without Research', async () => {
  const shortStart = [
    'Старт короткого пакета записан: можно начинать MONO-999.',
    '',
    'Решение владельца: запускаем короткий пакет.',
    '',
    '>>> **Для агента**',
    '```text',
    `mono-package: start project=${ideaProjectId} mode=short issues=T1:MONO-999 by=owner`,
    'approval_status=approved',
    '```',
    '>>>',
  ].join('\n');

  // Case A: short package with NO mono-idea record, NO Research doc, and NO project-brief.md/prd.md/tech-spec.md.
  const f1 = fixture();
  try {
    ideaDispatchFixture(f1.snapshot, f1.issue, i => {
      i.project.createdAt = '2026-12-22T00:00:00Z';
      i.approval.createdAt = '2026-12-22T01:00:00Z';
      i.context.blockedBy = [];
      i.body = shortStart;
      i.records.comments = i.records.comments.filter(c => c.id !== 'idea-1');
    });
    fs.rmSync(path.join(f1.snapshot, 'prd.md'), { force: true });
    fs.rmSync(path.join(f1.snapshot, 'tech-spec.md'), { force: true });
    fs.rmSync(path.join(f1.snapshot, 'project-brief.md'), { force: true });
    pulse(f1.root);
    const launched = JSON.parse(pass(f1.dispatch()));
    const pins = read(launched.pins.file);
    assert.equal(pins.idea.verdict, 'pass');
    assert.equal(pins.idea.projectId, ideaProjectId);
    assert.doesNotThrow(() => verifyIdeaArtifact(pins.idea, f1.issue));
    assert.equal(fs.existsSync(path.join(launched.snapshot, 'research')), false);
  } finally { await f1.cleanup(); }

  // Case B: short package WITH an approved mono-idea record and NO Research doc.
  const f2 = fixture();
  try {
    ideaDispatchFixture(f2.snapshot, f2.issue, i => {
      i.approval.createdAt = '2026-12-22T01:00:00Z';
      i.context.blockedBy = [];
      i.body = shortStart;
    });
    pulse(f2.root);
    const launched = JSON.parse(pass(f2.dispatch()));
    const pins = read(launched.pins.file);
    assert.equal(pins.idea.verdict, 'pass');
    assert.equal(pins.idea.recordId, 'idea-1');
    assert.doesNotThrow(() => verifyIdeaArtifact(pins.idea, f2.issue));
  } finally { await f2.cleanup(); }
});

test('MONO-1083 regression(blocker 2): real dispatch on legacy-migrate accepts both old mono-idea-snapshot format and new short/owner start format', async () => {
  const ideaText = '## Что\n\nКороткий пакет.\n\n## Зачем\n\nБыстрый запуск.\n\n## Образ результата\n\nЗадачи запущены.\n\n## Неизвестные\n\nНет.\n';
  const researchDoc = { id: 'res-legacy-1', url: 'https://linear.app/document/res-legacy-1', title: 'Исследование', projectId: ideaProjectId };
  const researchMd = '```mono-research\n' + JSON.stringify({ project: ideaProjectId, outcome: 'ready', reason: '', interface: false }) + '\n```\n';

  // Case A: OLD format on legacy-migrate (start comment carries mono-idea-snapshot + mono-idea: approved).
  const fOld = fixture();
  try {
    const oldStart = [
      'Старт работ записан.',
      '',
      'Решение владельца: запускаем.',
      '',
      '````mono-idea-snapshot',
      ideaText.trimEnd(),
      '````',
      '',
      '```text',
      `mono-idea: approved project=${ideaProjectId} sha256=${ideaFingerprint(ideaText)}`,
      `mono-package: start project=${ideaProjectId} record=r1 sha256=${'a'.repeat(64)} issues=T1:MONO-999 research=${researchDoc.id} by=owner`,
      'approval_status=approved',
      '```',
    ].join('\n');
    const seeded = ideaDispatchFixture(fOld.snapshot, fOld.issue, i => {
      i.project.createdAt = '2026-10-01T00:00:00Z';
      i.approval.createdAt = '2026-12-22T01:00:00Z';
      i.context.blockedBy = [];
      i.body = oldStart;
      i.records.comments = i.records.comments.filter(c => c.id !== 'idea-1');
    });
    put(path.join(fOld.snapshot, 'research/document.json'), JSON.stringify(researchDoc));
    put(path.join(fOld.snapshot, 'research/document.md'), researchMd);
    assert.equal(checkIdea({ mode: 'fresh', project: seeded.project, records: { complete: true, comments: [] }, since: '2026-10-17' }).code, 'legacy-migrate');
    pulse(fOld.root);
    const launched = JSON.parse(pass(fOld.dispatch()));
    assert.doesNotThrow(() => verifyIdeaArtifact(read(launched.pins.file).idea, fOld.issue));
  } finally { await fOld.cleanup(); }

  // Case B: NEW format on the exact same legacy-migrate project (owner start without mono-idea-snapshot, and short format without Research).
  for (const [label, withResearch, modeToken] of [
    ['new-handoff-owner-start', true, `record=r1 sha256=${'a'.repeat(64)} research=${researchDoc.id}`],
    ['new-short-owner-start', false, 'mode=short'],
  ]) {
    const fNew = fixture();
    try {
      const newStart = [
        'Старт работ записан.',
        '',
        'Решение владельца: запускаем.',
        '',
        '```text',
        `mono-package: start project=${ideaProjectId} ${modeToken} issues=T1:MONO-999 by=owner`,
        'approval_status=approved',
        '```',
      ].join('\n');
      const seeded = ideaDispatchFixture(fNew.snapshot, fNew.issue, i => {
        i.project.createdAt = '2026-10-01T00:00:00Z';
        i.approval.createdAt = '2026-12-22T01:00:00Z';
        i.context.blockedBy = [];
        i.body = newStart;
        i.records.comments = i.records.comments.filter(c => c.id !== 'idea-1');
      });
      if (withResearch) {
        put(path.join(fNew.snapshot, 'research/document.json'), JSON.stringify(researchDoc));
        put(path.join(fNew.snapshot, 'research/document.md'), researchMd);
      }
      assert.equal(checkIdea({ mode: 'fresh', project: seeded.project, records: { complete: true, comments: [] }, since: '2026-10-17' }).code, 'legacy-migrate', label);
      pulse(fNew.root);
      const launched = JSON.parse(pass(fNew.dispatch()));
      assert.doesNotThrow(() => verifyIdeaArtifact(read(launched.pins.file).idea, fNew.issue), label);
    } finally { await fNew.cleanup(); }
  }
});

test('MONO-857: verification defaults from fetched origin/main (never true) and openDecisions counts PRD open questions', async () => {
  const f = fixture();
  try {
    const cfg = read(f.config);
    delete cfg.orchestration.dispatch.openDecisions;
    delete cfg.orchestration.dispatch.verification;
    cfg.orchestration.delivery.releaseVerification = false;
    delete cfg.orchestration.delivery.ciVerification;
    put(f.config, JSON.stringify(cfg));
    pass(f.run('git', ['add', '.agents/mono-workflow.config.json']));
    pass(f.run('git', ['commit', '-qm', 'drop dispatch openDecisions and verification']));
    pass(f.run('git', ['push', '-q', 'origin', 'main']));

    // 1. Local unpushed scripts/verify.mjs is ignored; without config or origin/main check, dispatch refuses (never falls back to true).
    put(path.join(f.repo, 'scripts/verify.mjs'), 'process.exit(0);\n');
    const noCheck = f.dispatch();
    assert.notEqual(noCheck.status, 0);
    assert.match(noCheck.stderr, /Не задана команда проверки/u);
    fs.unlinkSync(path.join(f.repo, 'scripts/verify.mjs'));

    // 2. package.json test script on origin/main selects npm test.
    put(path.join(f.repo, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'node --test' } }));
    pass(f.run('git', ['add', 'package.json']));
    pass(f.run('git', ['commit', '-qm', 'add package.json test script']));
    pass(f.run('git', ['push', '-q', 'origin', 'main']));

    // Invalid explicit --open-decisions still refuses.
    const bad = f.dispatch('--open-decisions', '-1');
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /--open-decisions/u);

    // 3. Standard AFK with PRD open question -> openDecisions=1 -> profile stays full and preserves the open question.
    put(path.join(f.snapshot, `issue-${f.issue}.md`),
      '# Watcher fixture\n# Что сделать\nWatch.\n# Готовность агента\nAFK\n# Покрытие PRD/Spec\nR1, U1\n# Как проверить\nWatch.\n# Ключевые контракты\nNo lost events.\nРиск: standard\n');
    put(path.join(f.snapshot, 'prd.md'),
      '# PRD\n## Кратко\nКратко.\n## Требования\n- R1. Требование.\n## Открытые вопросы\n- Какой формат отчёта нужен? Решает владелец.\n');
    put(path.join(f.snapshot, 'tech-spec.md'),
      '# Tech Spec\n## Кратко\nКратко.\n## Решения\n- U1. Решение.\n');
    const withOpen = JSON.parse(pass(f.dispatch()));
    const openPins = read(withOpen.pins.file);
    assert.equal(openPins.profile, 'full');
    assert.deepEqual(openPins.verification, { command: 'npm', args: ['test'] });
    const openPrompt = fs.readFileSync(withOpen.dispatchFile, 'utf8');
    assert.match(openPrompt, /Какой формат отчёта нужен/u);
    assert.doesNotMatch(openPrompt, /—|Direct start|No approved mockup|No Blocked by predecessor/u);
    await f.retire();

    // 4. Push scripts/verify.mjs to origin/main (takes precedence over package.json) and clear PRD open questions -> profile=short.
    put(path.join(f.repo, 'scripts/verify.mjs'), 'process.exit(0);\n');
    pass(f.run('git', ['add', 'scripts/verify.mjs']));
    pass(f.run('git', ['commit', '-qm', 'add scripts/verify.mjs']));
    pass(f.run('git', ['push', '-q', 'origin', 'main']));
    put(path.join(f.snapshot, 'prd.md'),
      '# PRD\n## Кратко\nКратко.\n## Требования\n- R1. Требование.\n## Открытые вопросы\nНет.\n');
    const noOpen = JSON.parse(pass(f.dispatch()));
    const shortPins = read(noOpen.pins.file);
    assert.equal(shortPins.profile, 'short');
    assert.deepEqual(shortPins.verification, { command: 'node', args: ['scripts/verify.mjs'] });
    await f.retire();

    // 5. Short package without PRD defaults openDecisions=0 (never throws on missing PRD).
    fs.unlinkSync(path.join(f.snapshot, 'prd.md'));
    fs.unlinkSync(path.join(f.snapshot, 'tech-spec.md'));
    fs.unlinkSync(path.join(f.snapshot, 'project-brief.md'));
    ideaDispatchFixture(f.snapshot, f.issue, i => {
      i.context.blockedBy = [];
      i.body = [
        'Старт работ записан.',
        '```text',
        `mono-package: start project=${ideaProjectId} mode=short issues=T1:${f.issue} by=owner`,
        'approval_status=approved',
        '```',
      ].join('\n');
    });
    const shortPkg = JSON.parse(pass(f.dispatch()));
    assert.deepEqual(read(shortPkg.pins.file).verification, { command: 'node', args: ['scripts/verify.mjs'] });
  } finally { await f.cleanup(); }
});

test('MONO-1178: launch sets per-attempt mono-XXXXXX TMPDIR/TMP/TEMP (0700), records tempDir before spawn, and resume reuses or creates fresh', async () => {
  const f = fixture();
  try {
    const tmp = path.join(f.scratch, 'tmp'), capture = path.join(f.scratch, 'env.json'), workersFile = path.join(f.root, 'workers.json');
    fs.mkdirSync(tmp); f.env.TMPDIR = tmp; delete f.env.TMP; delete f.env.TEMP; delete f.env.CLAUDE_CODE_TMPDIR;
    put(path.join(f.scratch, 'bin', 'codex'), `#!/usr/bin/env node\n${ownerWatchdog()}\nif (process.argv[2] === 'debug') process.exit(1);\nconst fs = require('node:fs'), reg = JSON.parse(fs.readFileSync(${JSON.stringify(workersFile)}, 'utf8'));\nfs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ TMPDIR: process.env.TMPDIR ?? null, TMP: process.env.TMP ?? null, TEMP: process.env.TEMP ?? null, CLAUDE_CODE_TMPDIR: process.env.CLAUDE_CODE_TMPDIR ?? null, recordedBeforeSpawn: reg[${JSON.stringify(f.issue)}]?.tempDir ?? null }));\nconsole.log(JSON.stringify({type:"thread.started",thread_id:"watcher-fixture"}));\nsetInterval(()=>{},1000);\n`);
    fs.chmodSync(path.join(f.scratch, 'bin', 'codex'), 0o700);
    const expectTemp = d => {
      assert.equal(path.dirname(d), tmp); assert.match(path.basename(d), /^mono-[A-Za-z0-9]{6}$/u); assert.equal(fs.lstatSync(d).mode & 0o777, 0o700);
      assert.deepEqual(read(capture), { TMPDIR: d, TMP: d, TEMP: d, CLAUDE_CODE_TMPDIR: null, recordedBeforeSpawn: d });
    };
    const resumeFile = path.join(f.scratch, 'resume.md'), resumeReq = path.join(f.scratch, 'resume.json');
    put(resumeFile, 'Continue.\n'); atomicJson(resumeReq, { root: f.root, issue: f.issue, resumeFile });
    const resume = () => pass(f.call('orchestrator/resume.mjs', '--request', resumeReq));

    pulse(f.root); pass(f.dispatch());
    const dir1 = f.entry().tempDir; expectTemp(dir1);
    assert.ok(Buffer.byteLength(path.join('/private/var/folders/xx/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx/T', path.basename(dir1), 'pymp-XXXXXXXX', 'listener-XXXXXXXX')) <= 103);

    await stopped(f.entry().pid); put(path.join(dir1, 'keep.txt'), 'still-here\n'); resume();
    expectTemp(dir1); assert.equal(fs.readFileSync(path.join(dir1, 'keep.txt'), 'utf8'), 'still-here\n');

    await stopped(f.entry().pid); fs.rmSync(dir1, { recursive: true, force: true }); resume();
    const dir2 = f.entry().tempDir; assert.notEqual(dir2, dir1); assert.equal(fs.existsSync(dir1), false); expectTemp(dir2);

    // Symlink replacing recorded folder on resume: leave symlink untouched and create a fresh folder.
    await stopped(f.entry().pid);
    const outside = path.join(f.scratch, 'foreign-target'); fs.rmSync(dir2, { recursive: true, force: true });
    put(path.join(outside, 'foreign.txt'), 'untouched\n'); fs.symlinkSync(outside, dir2); resume();
    const dir3 = f.entry().tempDir; assert.notEqual(dir3, dir2); expectTemp(dir3);
    assert.equal(fs.lstatSync(dir2).isSymbolicLink(), true); assert.equal(fs.readFileSync(path.join(outside, 'foreign.txt'), 'utf8'), 'untouched\n');

    // If mkdtemp fails (non-directory TMPDIR): resume succeeds without variables or tempDir.
    await stopped(f.entry().pid); fs.rmSync(dir3, { recursive: true, force: true });
    const badTmp = path.join(f.scratch, 'not-a-dir'); put(badTmp, 'x\n'); f.env.TMPDIR = badTmp; resume();
    assert.equal(f.entry().tempDir, undefined);
    assert.deepEqual(read(capture), { TMPDIR: badTmp, TMP: null, TEMP: null, CLAUDE_CODE_TMPDIR: null, recordedBeforeSpawn: null });
  } finally { await f.cleanup(); }
});

test('MONO-1178: two roots with same key and attempt do not collide after purge and cancel', async () => {
  const f1 = fixture(), f2 = fixture();
  try {
    const tmp = path.join(f1.scratch, 'shared-tmp'); fs.mkdirSync(tmp);
    for (const f of [f1, f2]) { f.env.TMPDIR = tmp; f.env.MONO_HOUSEKEEP_BACKGROUND = '0'; delete f.env.TMP; delete f.env.TEMP; pulse(f.root); }
    pass(f1.dispatch()); const dir1 = f1.entry().tempDir; assert.ok(dir1 && fs.existsSync(dir1));
    await stopped(f1.entry().pid); fs.rmSync(dir1, { recursive: true, force: true });
    pass(f2.dispatch()); const dir2 = f2.entry().tempDir; put(path.join(dir2, 'live.txt'), 'keep-root2\n'); await stopped(f2.entry().pid);
    pass(spawnSync(process.execPath, [path.join(f1.pack, 'scripts/orchestrator/retire.mjs'), '--root', f1.root, '--issue', f1.issue, '--attempt', '1', '--mode', 'cancel'], { cwd: f1.repo, env: { ...f1.env, PATH: process.env.PATH }, encoding: 'utf8' }));
    await cleanAttempt(f1.root, f1.issue, 1, { busy: { cwds: [], commands: [] } });
    assert.equal(fs.readFileSync(path.join(dir2, 'live.txt'), 'utf8'), 'keep-root2\n'); assert.notEqual(dir2, dir1);
  } finally { await f1.cleanup(); await f2.cleanup(); }
});

test('MONO-1437: issue-only dispatch reads risk_class from marker before body, keeps --risk higher, refuses without risk, and keeps project dispatch unchanged', async () => {
  const f = fixture();
  try {
    const policy = read(f.config);
    policy.issueOnlyLane = { enabled: true, ownerPrincipal: 'owner-fixture' };
    delete policy.orchestration.dispatch.risk;
    atomicJson(f.config, policy);
    pass(f.run('git', ['add', '.']));
    pass(f.run('git', ['commit', '-m', 'enable issue-only lane']));
    pass(f.run('git', ['push', 'origin', 'main']));

    const runLane = async ({ issue, body, markerRisk, extraArgs = [] }) => {
      const snap = path.join(f.scratch, `snap-${issue}`);
      put(path.join(snap, `issue-${issue}.md`), body);
      put(path.join(snap, 'approval.md'), 'Approved issue-only fixture.\n');
      const fingerprint = createHash('sha256').update(body.trimEnd()).digest('hex');
      atomicJson(path.join(snap, 'issue-only.json'), {
        marker: 'fixture marker',
        label: 'issue-only',
        fingerprint,
        config: 'enabled=true; ownerPrincipal=owner-fixture',
        ownerApproval: { id: 'approval-fixture', body: 'approved fixture fingerprint' },
        seam: {
          package_kind: 'issue-only',
          lifecycle_state_entity: 'issue',
          behavioral_oracle: 'fixture oracle',
          risk_class: markerRisk,
          approval_status: 'approved-fresh',
        },
      });
      const commentsFile = path.join(monoHome(), 'decisions', `mono-1437-${issue}.json`);
      atomicJson(commentsFile, {
        comments: [{
          id: 'approval-fixture',
          createdAt: '2026-12-02T10:00:00.000Z',
          author: { id: 'owner-fixture' },
          body: `Одобрено, отпечаток ${fingerprint}.\nВладелец: ответил «да»\nСтарт: сейчас\nOwner principal: owner-fixture`,
        }],
      });
      const writable = path.join(f.scratch, 'writable.json');
      const res = f.call(
        'orchestrator/dispatch.mjs',
        '--issue', issue, '--root', f.root, '--config', f.config,
        '--snapshot', snap, '--skills-root', f.pack,
        '--worker-writable-roots', writable, '--owner-comments', commentsFile,
        ...extraArgs,
      );
      if (res.status === 0) {
        const launched = JSON.parse(res.stdout.trim());
        await stopped(launched.pid);
        return { res, pins: read(launched.pins.file) };
      }
      return { res, pins: null };
    };

    const noRiskBody = title => `# ${title}\n# Что сделать\nСделать правку.\n# Готовность агента\nAFK\n# Как проверить\nЗапустить тесты.\n# Ключевые контракты\nБез регрессий.\n`;

    // 1. Marker tiny and standard start without --risk or body Риск: line.
    const tiny = await runLane({ issue: 'MONO-911', body: noRiskBody('Маленькая правка'), markerRisk: 'tiny' });
    assert.equal(tiny.res.status, 0, tiny.res.stderr);
    assert.equal(tiny.pins.risk, 'tiny');

    const standard = await runLane({ issue: 'MONO-912', body: noRiskBody('Обычная правка'), markerRisk: 'standard' });
    assert.equal(standard.res.status, 0, standard.res.stderr);
    assert.equal(standard.pins.risk, 'standard');

    // 2. Marker beats conflicting body Риск: line.
    const markerBeatsBody = await runLane({
      issue: 'MONO-913',
      body: noRiskBody('Маркер важнее тела') + 'Риск: deep\n',
      markerRisk: 'tiny',
    });
    assert.equal(markerBeatsBody.res.status, 0, markerBeatsBody.res.stderr);
    assert.equal(markerBeatsBody.pins.risk, 'tiny');

    // 3. Explicit --risk beats marker risk_class.
    const flagBeatsMarker = await runLane({
      issue: 'MONO-914',
      body: noRiskBody('Флаг главнее маркера'),
      markerRisk: 'tiny',
      extraArgs: ['--risk', 'standard'],
    });
    assert.equal(flagBeatsMarker.res.status, 0, flagBeatsMarker.res.stderr);
    assert.equal(flagBeatsMarker.pins.risk, 'standard');

    // 4. Missing risk in all sources keeps the exact old refusal.
    const missing = await runLane({ issue: 'MONO-915', body: noRiskBody('Без риска'), markerRisk: null });
    assert.notEqual(missing.res.status, 0);
    assert.match(missing.res.stderr, /approved risk\/critical required/u);

    // 5. Project task without issue-only.json still reads Риск: from body as before.
    const projectRun = JSON.parse(pass(f.dispatch()));
    assert.equal(read(projectRun.pins.file).risk, 'risky');
    await stopped(projectRun.pid);
  } finally { await f.cleanup(); }
});

test('MONO-1468: dispatch reclaims dead attempt lock after kill -9, refuses live holder, and still enforces unresolvedStartup', async () => {
  const f = fixture();
  const lockFile = attemptLockFile(f.root, f.issue);
  const binDir = path.join(f.scratch, 'bin');
  // Use real /bin/ps so withLock/reclaimLock records and verifies real pid, procStart, and processGroup.
  fs.rmSync(path.join(binDir, 'ps'), { force: true });
  const realGit = pass(f.run('which', ['git']));
  const pauseDir = path.join(f.scratch, 'pause-bin');
  const heldMarker = path.join(f.scratch, 'lock-held.json');
  const releaseFlag = path.join(f.scratch, 'release-git');
  fs.mkdirSync(pauseDir, { recursive: true });
  // Shim git: when dispatch already holds the attempt lock, signal and pause until releaseFlag or lock holder death.
  put(path.join(pauseDir, 'git'), `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const lockFile = ${JSON.stringify(lockFile)};
const marker = ${JSON.stringify(heldMarker)};
const release = ${JSON.stringify(releaseFlag)};
if (fs.existsSync(lockFile) && !fs.existsSync(marker)) {
  const holder = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  fs.writeFileSync(marker, JSON.stringify({ holderPid: holder.pid, shimPid: process.pid }));
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (fs.existsSync(release)) break;
    try { process.kill(holder.pid, 0); } catch { process.exit(1); }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
}
const res = spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: 'inherit' });
process.exit(res.status ?? 1);
`);
  fs.chmodSync(path.join(pauseDir, 'git'), 0o700);
  const dispatchArgs = [
    path.join(f.pack, 'scripts/orchestrator/dispatch.mjs'),
    '--issue', f.issue, '--root', f.root, '--config', f.config,
    '--snapshot', f.snapshot, '--skills-root', f.pack,
    '--worker-writable-roots', path.join(f.scratch, 'writable.json'),
  ];
  let firstChild = null, shimPid = null;
  try {
    // 1. Spawn dispatch.mjs in its own process group, wait until it holds attemptLockFile, then verify a second live dispatch fails.
    firstChild = spawn(process.execPath, dispatchArgs, {
      cwd: f.repo,
      env: { ...f.env, PATH: `${pauseDir}:${f.env.PATH}` },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitForFileState(heldMarker, file => fs.existsSync(file) && fs.statSync(file).size > 0, {
      timeoutMs: DEFAULT_CHILD_EMERGENCY_MS, child: firstChild, label: 'first dispatch holds attempt lock',
    });
    const marker = read(heldMarker);
    shimPid = marker.shimPid;
    assert.equal(marker.holderPid, firstChild.pid);
    assert.equal(fs.existsSync(lockFile), true);

    const liveContention = f.dispatch();
    assert.notEqual(liveContention.status, 0);
    assert.match(liveContention.stderr, /operation locked/u);

    // 2. Hard-kill (SIGKILL / kill -9) the first dispatch while it holds the lock, leaving a dead lock file.
    process.kill(firstChild.pid, 'SIGKILL');
    await waitForPidExit(firstChild.pid, { timeoutMs: DEFAULT_CHILD_EMERGENCY_MS });
    await waitForPidExit(shimPid, { timeoutMs: DEFAULT_CHILD_EMERGENCY_MS });
    firstChild = null; shimPid = null;
    assert.equal(fs.existsSync(lockFile), true, 'SIGKILL must leave the stale attempt lock on disk');

    // 3. Reclaiming a dead lock must NEVER bypass unresolvedStartup for an already-started attempt.
    recordLaunchRefusal(f.root, f.issue, 1, new Error('simulated unstopped startup'), { pid: 999999, processGroup: 999999 });
    const blockedByStartup = f.dispatch();
    assert.notEqual(blockedByStartup.status, 0);
    assert.match(blockedByStartup.stderr, /refused Claude startup group is unverified/u);
    fs.rmSync(path.join(f.root, 'launch-refusals', `${f.issue}-a1.json`), { force: true });

    // 4. Put the exact dead lock back (killed dispatch) and retry: now dispatch reclaims the dead lock and succeeds!
    const deadChild = spawn(process.execPath, dispatchArgs, {
      cwd: f.repo,
      env: { ...f.env, PATH: `${pauseDir}:${f.env.PATH}` },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    firstChild = deadChild;
    fs.rmSync(heldMarker, { force: true });
    await waitForFileState(heldMarker, file => fs.existsSync(file) && fs.statSync(file).size > 0, {
      timeoutMs: DEFAULT_CHILD_EMERGENCY_MS, child: deadChild, label: 'second killed dispatch holds attempt lock',
    });
    shimPid = read(heldMarker).shimPid;
    process.kill(deadChild.pid, 'SIGKILL');
    await waitForPidExit(deadChild.pid, { timeoutMs: DEFAULT_CHILD_EMERGENCY_MS });
    await waitForPidExit(shimPid, { timeoutMs: DEFAULT_CHILD_EMERGENCY_MS });
    firstChild = null; shimPid = null;
    assert.equal(fs.existsSync(lockFile), true);

    const retry = JSON.parse(pass(f.dispatch()));
    assert.equal(retry.attempt, 1);

    // 5. Dead lock + live registered worker: lock is reclaimed, live worker check still refuses a duplicate launch.
    atomicJson(lockFile, { pid: 99999999, procStart: 'dead-incarnation', processGroup: 99999999 });
    const dupWhileLive = f.dispatch();
    assert.notEqual(dupWhileLive.status, 0);
    assert.match(dupWhileLive.stderr, /live worker is still running/u);

    // 6. Stop worker, plant a dead lock, verify resume.mjs (launch.mjs) also reclaims it and succeeds.
    await stopped(retry.pid);
    atomicJson(lockFile, { pid: 99999999, procStart: 'dead-incarnation', processGroup: 99999999 });
    const resumeFile = path.join(f.scratch, 'resume-after-dead-lock.md');
    put(resumeFile, 'Continue after reclaimed lock.\n');
    const resumeReq = path.join(f.scratch, 'resume-after-dead-lock.json');
    atomicJson(resumeReq, { root: f.root, issue: f.issue, resumeFile });
    const resumed = JSON.parse(pass(f.call('orchestrator/resume.mjs', '--request', resumeReq)));
    assert.equal(read(path.join(f.root, 'attempts.json'))[f.issue], 1);
    await stopped(resumed.pid);
  } finally {
    if (firstChild?.pid) { try { process.kill(firstChild.pid, 'SIGKILL'); } catch {} }
    if (shimPid) { try { process.kill(shimPid, 'SIGKILL'); } catch {} }
    await f.cleanup();
  }
});

test('MONO-1468: dispatch verifies cross-repo predecessor via gh OUTSIDE attemptLockFile (zero network calls under lock)', async () => {
  const f = fixture();
  const lockFile = attemptLockFile(f.root, f.issue);
  const binDir = path.join(f.scratch, 'bin');
  const ghTrace = path.join(f.scratch, 'gh-trace.json');
  const otherCommit = 'c'.repeat(40);
  put(path.join(binDir, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const traceFile = ${JSON.stringify(ghTrace)};
const entries = fs.existsSync(traceFile) ? JSON.parse(fs.readFileSync(traceFile, 'utf8')) : [];
entries.push({ args, lockHeld: fs.existsSync(${JSON.stringify(lockFile)}) });
fs.writeFileSync(traceFile, JSON.stringify(entries));
if (args.includes('repos/example/other-repo')) {
  console.log(JSON.stringify({ default_branch: 'main' }));
} else if (args.includes(${JSON.stringify(`repos/example/other-repo/compare/${otherCommit}...main?per_page=1`)})) {
  console.log(JSON.stringify({ status: 'identical' }));
} else {
  process.exit(1);
}
`);
  fs.chmodSync(path.join(binDir, 'gh'), 0o700);
  try {
    // Configure predecessor MONO-998 merged in another repository.
    ideaDispatchFixture(f.snapshot, f.issue, input => {
      input.context.blockedBy = ['MONO-998'];
      input.context.packageIssues = ['MONO-998', f.issue];
    });
    atomicJson(path.join(f.snapshot, 'predecessors/MONO-998/merge.json'), {
      issue: 'MONO-998', mergeCommit: otherCommit, head: otherCommit, repo: 'example/other-repo',
    });
    atomicJson(path.join(f.snapshot, 'predecessors/MONO-998/code-report.json'), {
      issue: 'MONO-998', phase: 'code', phase_result: 'implemented-needs-preflight', head: otherCommit,
      criteria: [{ criterion: 'API ready' }],
    });
    const launched = JSON.parse(pass(f.dispatch()));
    await stopped(launched.pid);
    const trace = read(ghTrace);
    assert.equal(trace.length, 2, 'gh should be called once for repo metadata and once for compare');
    assert.equal(trace.every(entry => entry.lockHeld === false), true, 'gh must never run while attemptLockFile is held');
    const copied = read(path.join(launched.snapshot, 'predecessors/MONO-998/merge.json'));
    assert.equal(copied.repo, 'example/other-repo');
  } finally { await f.cleanup(); }
});

test('MONO-1468 R1: pendingSpawn blocks duplicate worker after SIGKILL between beforeSpawn and PID write, clears on normal launch, and fails closed without ps', async () => {
  const f = fixture();
  const lockFile = attemptLockFile(f.root, f.issue);
  const workersFile = path.join(f.root, 'workers.json');
  const binDir = path.join(f.scratch, 'bin');
  fs.rmSync(path.join(binDir, 'ps'), { force: true });
  const realPs = pass(f.run('which', ['ps']));
  const trapDir = path.join(f.scratch, 'trap-ps');
  const brokenPsDir = path.join(f.scratch, 'broken-ps');
  const spawnedMarker = path.join(f.scratch, 'spawned-before-pid.json');
  fs.mkdirSync(trapDir, { recursive: true });
  fs.mkdirSync(brokenPsDir, { recursive: true });
  // Trap ps when launchTransport calls processStart(child.pid) right after spawn() and BEFORE post-spawn workers.json write.
  put(path.join(trapDir, 'ps'), `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const workersFile = ${JSON.stringify(workersFile)};
const lockFile = ${JSON.stringify(lockFile)};
const marker = ${JSON.stringify(spawnedMarker)};
const issue = ${JSON.stringify(f.issue)};
const args = process.argv.slice(2);
const pIdx = args.indexOf('-p');
const targetPid = pIdx >= 0 ? Number(args[pIdx + 1]) : null;
if (targetPid && fs.existsSync(workersFile) && fs.existsSync(lockFile) && !fs.existsSync(marker)) {
  const reg = JSON.parse(fs.readFileSync(workersFile, 'utf8'));
  const holder = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  if (reg[issue] && reg[issue].pid === null && targetPid !== holder.pid) {
    fs.writeFileSync(marker, JSON.stringify({ dispatchPid: holder.pid, workerPid: targetPid, shimPid: process.pid }));
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      try { process.kill(holder.pid, 0); } catch { process.exit(1); }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}
const res = spawnSync(${JSON.stringify(realPs)}, args, { stdio: 'inherit' });
process.exit(res.status ?? 1);
`);
  fs.chmodSync(path.join(trapDir, 'ps'), 0o700);
  put(path.join(brokenPsDir, 'ps'), '#!/bin/sh\nexit 1\n');
  fs.chmodSync(path.join(brokenPsDir, 'ps'), 0o700);
  const dispatchArgs = [
    path.join(f.pack, 'scripts/orchestrator/dispatch.mjs'),
    '--issue', f.issue, '--root', f.root, '--config', f.config,
    '--snapshot', f.snapshot, '--skills-root', f.pack,
    '--worker-writable-roots', path.join(f.scratch, 'writable.json'),
  ];
  const resumeFile = path.join(f.scratch, 'resume-pending.md');
  put(resumeFile, 'Continue after interrupted launch.\n');
  const resumeReq = path.join(f.scratch, 'resume-pending.json');
  atomicJson(resumeReq, { root: f.root, issue: f.issue, resumeFile });
  let dispatchChild = null, shimPid = null, orphanWorkerPid = null;
  try {
    // (b) Parent killed AFTER spawn() and BEFORE PID is written to workers.json, while detached worker stays alive.
    dispatchChild = spawn(process.execPath, dispatchArgs, {
      cwd: f.repo,
      env: { ...f.env, PATH: `${trapDir}:${f.env.PATH}` },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitForFileState(spawnedMarker, file => fs.existsSync(file) && fs.statSync(file).size > 0, {
      timeoutMs: DEFAULT_CHILD_EMERGENCY_MS, child: dispatchChild, label: 'dispatch spawned worker before PID write',
    });
    const info = read(spawnedMarker);
    shimPid = info.shimPid;
    orphanWorkerPid = info.workerPid;
    process.kill(dispatchChild.pid, 'SIGKILL');
    await waitForPidExit(dispatchChild.pid, { timeoutMs: DEFAULT_CHILD_EMERGENCY_MS });
    await waitForPidExit(shimPid, { timeoutMs: DEFAULT_CHILD_EMERGENCY_MS });
    dispatchChild = null; shimPid = null;

    const entryAfterKill = read(workersFile)[f.issue];
    assert.equal(entryAfterKill.pid, null);
    assert.ok(entryAfterKill.pendingSpawn, 'pendingSpawn intent must be recorded before spawn');

    // While the detached worker is alive, resume, dispatch and retire --mode retry must all refuse (no second worker!).
    const resumeWhileLive = f.call('orchestrator/resume.mjs', '--request', resumeReq);
    assert.notEqual(resumeWhileLive.status, 0, 'resume must not start a second worker while unrecorded worker is live');
    assert.match(resumeWhileLive.stderr, /interrupted before the worker PID was recorded/u);

    const dispatchWhileLive = f.dispatch();
    assert.notEqual(dispatchWhileLive.status, 0, 'dispatch must not start a second worker while unrecorded worker is live');
    assert.match(dispatchWhileLive.stderr, /interrupted before the worker PID was recorded/u);

    const retireWhileLive = f.call('orchestrator/retire.mjs', '--root', f.root, '--issue', f.issue, '--attempt', '1', '--mode', 'retry');
    assert.notEqual(retireWhileLive.status, 0, 'retire --mode retry must not drop an active unrecorded worker');
    assert.match(retireWhileLive.stdout + retireWhileLive.stderr, /interrupted before the worker PID was recorded/u);

    // R2-3: stop.mjs when parent died and unrecorded worker is live must refuse with PID, never stamp stopRequested or kill it.
    const stopWhileLive = f.call('orchestrator/stop.mjs', f.issue, '--root', f.root, '--reason', 'stop during orphan', '--json');
    assert.notEqual(stopWhileLive.status, 0, 'stop.mjs must refuse when parent died and unrecorded worker is live');
    assert.match(stopWhileLive.stderr, new RegExp(`PID\\s+${orphanWorkerPid}`));
    assert.equal(read(workersFile)[f.issue].stopRequested, undefined, 'stop.mjs must not stamp stopRequested while worker is live');
    assert.doesNotThrow(() => process.kill(orphanWorkerPid, 0), 'stop.mjs must not kill unrecorded PID');

    // (c) Worker exits -> R2-4: an open log reader (tail) must NOT block recovery; (d) normal resume clears pendingSpawn.
    await stopped(orphanWorkerPid);
    orphanWorkerPid = null;
    const savedPending = read(workersFile);
    const logPath = savedPending[f.issue].log;
    const logReader = spawn(process.execPath, ['-e', `const fs=require('node:fs'); const fd=fs.openSync(${JSON.stringify(logPath)},'r'); console.log('open'); setInterval(()=>{},1000);`], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    await new Promise(resolve => logReader.stdout.once('data', resolve));
    let resumeAfterExit;
    try {
      resumeAfterExit = f.run(process.execPath, [path.join(f.pack, 'scripts/orchestrator/resume.mjs'), '--request', resumeReq], f.repo);
    } finally {
      try { process.kill(logReader.pid, 'SIGKILL'); } catch {}
      await waitForPidExit(logReader.pid, { timeoutMs: DEFAULT_CHILD_EMERGENCY_MS });
    }
    assert.equal(resumeAfterExit.status, 0, resumeAfterExit.stderr + resumeAfterExit.stdout);
    const resumedAfterExit = JSON.parse(resumeAfterExit.stdout.trim());
    assert.equal(Object.hasOwn(read(workersFile)[f.issue], 'pendingSpawn'), false, 'normal resume must clear pendingSpawn');
    assert.equal(read(workersFile)[f.issue].pid, resumedAfterExit.pid);
    await stopped(resumedAfterExit.pid);

    // (a) Parent killed after recording pendingSpawn and BEFORE spawn (no worker spawned):
    // unavailable ps fails closed (never guesses); working ps proves absent and dispatch succeeds; prior bootUuid also recovers.
    atomicJson(workersFile, savedPending);
    const refusedNoPs = spawnSync(process.execPath, dispatchArgs, {
      cwd: f.repo,
      env: { ...f.env, PATH: `${brokenPsDir}:${f.env.PATH}` },
      encoding: 'utf8',
    });
    assert.notEqual(refusedNoPs.status, 0, 'unavailable ps must fail closed on pendingSpawn');
    assert.match(refusedNoPs.stderr, /ps|interrupted before the worker PID was recorded/iu);

    const priorBootPending = {
      ...savedPending,
      [f.issue]: {
        ...savedPending[f.issue],
        pendingSpawn: { ...savedPending[f.issue].pendingSpawn, bootUuid: '00000000-0000-4000-8000-000000000000' },
      },
    };
    atomicJson(workersFile, priorBootPending);
    const recoveredPriorBoot = JSON.parse(pass(f.dispatch()));
    assert.equal(Object.hasOwn(read(workersFile)[f.issue], 'pendingSpawn'), false, 'normal dispatch must clear pendingSpawn');
    assert.equal(read(workersFile)[f.issue].pid, recoveredPriorBoot.pid);
    await stopped(recoveredPriorBoot.pid);

    // Same-boot case (a) with working ps: proves absent and dispatch succeeds.
    atomicJson(workersFile, savedPending);
    const freshAfterNoSpawn = JSON.parse(pass(f.dispatch()));
    assert.equal(Object.hasOwn(read(workersFile)[f.issue], 'pendingSpawn'), false, 'normal dispatch must clear pendingSpawn');
    assert.equal(read(workersFile)[f.issue].pid, freshAfterNoSpawn.pid);
    await stopped(freshAfterNoSpawn.pid);
  } finally {
    if (dispatchChild?.pid) { try { process.kill(dispatchChild.pid, 'SIGKILL'); } catch {} }
    if (shimPid) { try { process.kill(shimPid, 'SIGKILL'); } catch {} }
    if (orphanWorkerPid) { try { await stopped(orphanWorkerPid); } catch {} }
    await f.cleanup();
  }
});

test('MONO-1468 R2: resume without tempDir fails closed, stop during resume keeps old PID so watcher emits EVENT:dead, and error hints match context', async () => {
  const f = fixture();
  const lockFile = attemptLockFile(f.root, f.issue);
  const workersFile = path.join(f.root, 'workers.json');
  const binDir = path.join(f.scratch, 'bin');
  fs.rmSync(path.join(binDir, 'ps'), { force: true });
  const realPs = pass(f.run('which', ['ps']));
  const trapDir = path.join(f.scratch, 'trap-resume-ps');
  const resumeMarker = path.join(f.scratch, 'resume-before-pid.json');
  const resumeRelease = path.join(f.scratch, 'resume-release');
  fs.mkdirSync(trapDir, { recursive: true });
  // Trap resume.mjs right after spawn() (when processStart(newPid) runs) and BEFORE post-spawn workers.json write.
  put(path.join(trapDir, 'ps'), `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const workersFile = ${JSON.stringify(workersFile)};
const lockFile = ${JSON.stringify(lockFile)};
const marker = ${JSON.stringify(resumeMarker)};
const release = ${JSON.stringify(resumeRelease)};
const issue = ${JSON.stringify(f.issue)};
const args = process.argv.slice(2);
const pIdx = args.indexOf('-p');
const targetPid = pIdx >= 0 ? Number(args[pIdx + 1]) : null;
if (targetPid && fs.existsSync(workersFile) && fs.existsSync(lockFile) && !fs.existsSync(marker)) {
  const reg = JSON.parse(fs.readFileSync(workersFile, 'utf8'));
  const holder = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  if (reg[issue]?.pendingSpawn?.kind === 'resume' && targetPid !== holder.pid && targetPid !== reg[issue].pid) {
    fs.writeFileSync(marker, JSON.stringify({ resumePid: holder.pid, workerPid: targetPid }));
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline && !fs.existsSync(release)) {
      try { process.kill(holder.pid, 0); } catch { process.exit(1); }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}
const res = spawnSync(${JSON.stringify(realPs)}, args, { stdio: 'inherit' });
process.exit(res.status ?? 1);
`);
  fs.chmodSync(path.join(trapDir, 'ps'), 0o700);
  const resumeFile = path.join(f.scratch, 'resume-r2.md');
  put(resumeFile, 'Continue R2.\n');
  const resumeReq = path.join(f.scratch, 'resume-r2.json');
  atomicJson(resumeReq, { root: f.root, issue: f.issue, resumeFile });
  let resumeChild = null, newWorkerPid = null;
  try {
    // Launch initial attempt and stop its worker cleanly.
    const first = JSON.parse(pass(f.dispatch()));
    const oldPid = first.pid;
    await stopped(oldPid);

    // 1. R2 defect 1: resume without tempDir (e.g. tempDir unavailable while journal runner hasn't opened log yet) must refuse.
    const regBefore = read(workersFile);
    const noTempEntry = {
      ...regBefore[f.issue],
      pendingSpawn: { attempt: 1, kind: 'resume', startedAt: new Date().toISOString() },
    };
    delete noTempEntry.tempDir;
    atomicJson(workersFile, { ...regBefore, [f.issue]: noTempEntry });
    const resumeNoTemp = f.call('orchestrator/resume.mjs', '--request', resumeReq);
    assert.notEqual(resumeNoTemp.status, 0, 'resume without tempDir in pendingSpawn must refuse instead of launching a duplicate');
    assert.match(resumeNoTemp.stderr, /tempDir/u);
    atomicJson(workersFile, regBefore);

    // 2. R2 defect 2: stop during resume (before new PID is written) must NOT erase old PID or poison new PID with stopRequested.pid=null.
    resumeChild = spawn(process.execPath, [path.join(f.pack, 'scripts/orchestrator/resume.mjs'), '--request', resumeReq], {
      cwd: f.repo,
      env: { ...f.env, PATH: `${trapDir}:${f.env.PATH}` },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitForFileState(resumeMarker, file => fs.existsSync(file) && fs.statSync(file).size > 0, {
      timeoutMs: DEFAULT_CHILD_EMERGENCY_MS, child: resumeChild, label: 'resume spawned new worker before PID write',
    });
    newWorkerPid = read(resumeMarker).workerPid;
    const midEntry = read(workersFile)[f.issue];
    assert.equal(midEntry.pid, oldPid, 'resume must preserve old pid until atomic post-spawn update');
    assert.equal(midEntry.pendingSpawn?.kind, 'resume');

    const stopDuringResume = f.call('orchestrator/stop.mjs', f.issue, '--root', f.root, '--reason', 'stop mid-resume', '--json');
    assert.notEqual(stopDuringResume.status, 0, 'stop.mjs during resume with live new worker must refuse');
    assert.match(stopDuringResume.stderr, new RegExp(`PID\\s+${newWorkerPid}`));
    assert.equal(read(workersFile)[f.issue].stopRequested, undefined, 'stop.mjs must not stamp stopRequested while resume worker is live');

    // Release resume so it finishes writing newWorkerPid and clears pendingSpawn, then kill newWorkerPid -> watcher must emit EVENT:dead!
    const resumeDone = new Promise(resolve => resumeChild.once('close', resolve));
    put(resumeRelease, 'go');
    assert.equal(await resumeDone, 0);
    resumeChild = null;
    const afterResume = read(workersFile)[f.issue];
    assert.equal(afterResume.pid, newWorkerPid);
    assert.equal(Object.hasOwn(afterResume, 'pendingSpawn'), false);
    await stopped(newWorkerPid);
    newWorkerPid = null;

    // Also verify a stale stopRequested bound to oldPid does not hide death of newWorkerPid from watcher.
    const aged = new Date(Date.now() - 400_000);
    fs.utimesSync(afterResume.log, aged, aged);
    atomicJson(workersFile, {
      [f.issue]: {
        ...afterResume,
        stopRequested: { at: new Date().toISOString(), reason: 'old stop', by: 'orchestrator', pid: oldPid },
      },
    });
    const watchOut = pass(f.call('watch-workers.mjs', '--root', f.root, '--once'));
    assert.match(watchOut, new RegExp(`EVENT:dead\\s+${f.issue}\\b`));

    // 3. Verify error wording for unverified process (no advice to kill foreign process) and initial Claude launch (hints dispatch, not resume).
    assert.throws(
      () => assertNoLivePendingSpawn(
        { issue: f.issue, attempt: 1, log: '/tmp/a1.jsonl', pendingSpawn: { attempt: 1, kind: 'spawn', startedAt: new Date().toISOString(), tempDir: '/tmp/mono-123456' } },
        {
          readBootUuid: () => null,
          readProcessTable: () => [{ pid: 424242, ppid: 1, group: 424242, state: 'S', uid: process.getuid?.() ?? 0, procStart: 'now', procStartEpoch: Date.now() }],
          checkTempRoot: () => 'unavailable',
          kill: () => {},
          ownPid: process.pid,
        },
      ),
      error => /связь с этой попыткой не установлена/u.test(error.message) &&
        /424242/.test(error.message) &&
        !/остановите/iu.test(error.message),
    );
    assert.throws(
      () => assertNoLivePendingSpawn(
        { issue: f.issue, attempt: 1, transport: 'claude-cli', log: '/tmp/a1.jsonl', pendingSpawn: { attempt: 1, kind: 'spawn', startedAt: new Date().toISOString() } },
        { readBootUuid: () => null },
      ),
      error => /dispatch/u.test(error.message) && !/\bresume\b/u.test(error.message),
    );
  } finally {
    put(resumeRelease, 'go');
    if (resumeChild?.pid) { try { process.kill(resumeChild.pid, 'SIGKILL'); } catch {} }
    if (newWorkerPid) { try { await stopped(newWorkerPid); } catch {} }
    await f.cleanup();
  }
});

test('MONO-1477: pendingSpawnStatus skips disappeared or zombie bystander processes on re-read and still refuses live unreadable processes or broken ps', async t => {
  const uid = process.getuid?.() ?? 0;
  const now = Date.now();
  const baseEntry = {
    issue: 'MONO-1477',
    attempt: 1,
    log: '/tmp/a1.jsonl',
    pendingSpawn: { attempt: 1, kind: 'spawn', startedAt: new Date(now).toISOString(), tempDir: '/tmp/mono-147700' },
  };
  const bystander = { pid: 424243, ppid: 1, group: 424243, state: 'S', uid, procStart: 'Fri Jan  1 14:00:00 2027', procStartEpoch: now };

  await t.test('bystander disappears between process list and env read (skipped via single re-read)', () => {
    let infoReads = 0;
    let tableReads = 0;
    const status = pendingSpawnStatus(baseEntry, {
      readBootUuid: () => null,
      readProcessTable: () => (++tableReads === 1 ? [bystander] : []),
      readProcessInfo: pid => { infoReads++; assert.equal(pid, bystander.pid); return null; },
      checkTempRoot: () => 'unavailable',
      kill: () => {},
      ownPid: process.pid,
      ownUid: uid,
    });
    assert.deepEqual(status, { pending: true, dead: true, reason: 'verified-absent' });
    assert.equal(infoReads, 1);
  });

  await t.test('bystander becomes zombie after process list (kill(0) succeeds, re-read sees Z+ -> skipped)', () => {
    let infoReads = 0;
    const status = pendingSpawnStatus(baseEntry, {
      readBootUuid: () => null,
      readProcessTable: () => [bystander],
      readProcessInfo: () => { infoReads++; return { ...bystander, state: 'Z+' }; },
      checkTempRoot: () => 'unavailable',
      kill: () => {},
      ownPid: process.pid,
      ownUid: uid,
    });
    assert.deepEqual(status, { pending: true, dead: true, reason: 'verified-absent' });
    assert.equal(infoReads, 1);
  });

  await t.test('bystander exits and PID is reused with different procStart -> skipped', () => {
    const status = pendingSpawnStatus(baseEntry, {
      readBootUuid: () => null,
      readProcessTable: () => [bystander],
      readProcessInfo: () => ({ ...bystander, procStart: 'Fri Jan  1 14:00:05 2027' }),
      checkTempRoot: () => 'unavailable',
      kill: () => {},
      ownPid: process.pid,
      ownUid: uid,
    });
    assert.deepEqual(status, { pending: true, dead: true, reason: 'verified-absent' });
  });

  await t.test('real OS zombie child with live kill(0) is skipped by real processInfo re-read', async () => {
    const helper = spawn('python3', ['-c', `
import os, sys, time
pid = os.fork()
if pid == 0:
    os._exit(0)
time.sleep(0.05)
sys.stdout.write(str(pid) + "\\n")
sys.stdout.flush()
sys.stdin.read()
os.waitpid(pid, 0)
`], { stdio: ['pipe', 'pipe', 'ignore'] });
    try {
      const zombiePid = Number(await new Promise((resolve, reject) => {
        let buf = '';
        helper.stdout.on('data', chunk => {
          buf += chunk.toString('utf8');
          if (buf.includes('\n')) resolve(buf.trim());
        });
        helper.once('error', reject);
        helper.once('exit', code => reject(new Error(`zombie helper exited ${code}`)));
      }));
      assert.ok(Number.isInteger(zombiePid) && zombiePid > 1);
      // Confirm POSIX behavior: kill(zombiePid, 0) succeeds on a real zombie, and processInfo sees its Z state.
      assert.doesNotThrow(() => process.kill(zombiePid, 0));
      const realZombie = processInfo(zombiePid);
      assert.ok(realZombie && /^Z/u.test(realZombie.state), `expected zombie state, got ${JSON.stringify(realZombie)}`);
      const row = { ...realZombie, state: 'S', procStartEpoch: Date.now() };
      const status = pendingSpawnStatus(baseEntry, {
        readBootUuid: () => null,
        readProcessTable: () => [row],
        readProcessInfo: processInfo,
        checkTempRoot: () => 'unavailable',
        ownPid: process.pid,
        ownUid: uid,
      });
      assert.deepEqual(status, { pending: true, dead: true, reason: 'verified-absent' });
    } finally {
      helper.stdin.end();
      await waitForPidExit(helper.pid, { timeoutMs: DEFAULT_CHILD_EMERGENCY_MS }).catch(() => {
        try { process.kill(helper.pid, 'SIGKILL'); } catch {}
      });
    }
  });

  await t.test('live unreadable process still refuses as unverified-process', () => {
    let infoReads = 0;
    const status = pendingSpawnStatus(baseEntry, {
      readBootUuid: () => null,
      readProcessTable: () => [bystander],
      readProcessInfo: () => { infoReads++; return { ...bystander, state: 'S' }; },
      checkTempRoot: () => 'unavailable',
      kill: () => {},
      ownPid: process.pid,
      ownUid: uid,
    });
    assert.deepEqual(status, { pending: true, dead: false, reason: 'unverified-process', pid: bystander.pid });
    assert.equal(infoReads, 1);
  });

  await t.test('unavailable ps during state re-read still fails closed', () => {
    const status = pendingSpawnStatus(baseEntry, {
      readBootUuid: () => null,
      readProcessTable: () => [bystander],
      readProcessInfo: () => { throw new Error('ps failed'); },
      checkTempRoot: () => 'unavailable',
      kill: () => {},
      ownPid: process.pid,
      ownUid: uid,
    });
    assert.equal(status.pending, true);
    assert.equal(status.dead, false);
    assert.equal(status.reason, 'ps-unavailable');
  });
});

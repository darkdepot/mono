import { registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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
import { preapplyRollbackBody } from './orchestrator/launch.mjs';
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
  const policy = read(path.join(checkout, '.agents/mono-workflow.config.json'));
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

test('Codex MCP launch refuses before registering or spending an attempt', async () => {
  const f = fixture();
  const server = (name, type) => ({ name, enabled: true, transport: { type } });
  try {
    pulse(f.root);
    for (const [spec, reason] of [
      [{ listError: 'fixture config refused' }, /codex mcp list failed: fixture config refused/],
      [{ listOutput: 'not json' }, /codex mcp list returned no JSON/],
      [{ listOutput: '{}' }, /codex mcp list did not return a server list/],
      [{ servers: [server('unknown-transport', 'future')] }, /unknown-transport.*unsupported transport.*future/],
      [{ servers: [server('invalid.name', 'stdio')] }, /invalid server name: "invalid\.name"/],
      [{ servers: [server('still-enabled', 'stdio')], ignoreDisable: 'still-enabled' }, /still-enabled.*still enabled/],
    ]) {
      f.env.MONO_FAKE_CODEX_LINEAR = JSON.stringify(spec);
      const result = f.dispatch();
      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stderr, reason);
      const refusal = read(path.join(f.root, 'launch-refusals', `${f.issue}-a1.json`));
      assert.match(refusal.action, reason);
      assert.equal(refusal.attempt_registered, false);
      assert.equal(fs.existsSync(path.join(f.root, 'attempts.json')), false);
      assert.equal(f.entry(), undefined);
    }
  } finally { await f.cleanup(); }
});

test('Codex MCP launch pins BASE, resumes with that list, and backfills legacy attempts', async () => {
  const f = fixture({ mcpServers: { mode: 'replace', allow: ['main-docs'] }, mcpChoices: { allow: ['qa-tools'] } });
  const servers = ['qa-tools', 'paper'].map(name => ({ name, enabled: true, transport: { type: 'stdio' } }));
  const callsFile = path.join(f.scratch, 'mcp-list.jsonl');
  const readCalls = () => fs.readFileSync(callsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const setServers = extra => {
    f.env.MONO_FAKE_CODEX_LINEAR = JSON.stringify({ servers, callsFile, ...extra });
    fs.writeFileSync(callsFile, '');
  };
  const editPolicy = config => {
    const body = read(config);
    body.orchestration.codex.mcpServers.allow = ['paper'];
    atomicJson(config, body);
  };
  try {
    editPolicy(f.config);
    editPolicy(f.choices);
    setServers();
    f.env.CODEX_HOME = 'fixture-codex-home';
    pulse(f.root); pass(f.dispatch());
    const entry = f.entry(), pinned = read(entry.pins.file);
    assert.deepEqual(pinned.tools, [{ name: 'linear', urlDigest: createHash('sha256').update('https://mcp.linear.app/mcp').digest('hex') }, { name: 'qa-tools' }]);
    assert.deepEqual(entry.mcpServers, ['linear', 'qa-tools']);
    assert.deepEqual(entry.disabledMcpServers, ['paper']);
    assert.equal(readCalls().filter(call => call.args.includes('app-server')).length, 1);
    assert.equal(readCalls().length, 4);
    assert.ok(readCalls().every(call => call.cwd === entry.worktree && call.codexHome === f.env.CODEX_HOME));
    await stopped(entry.pid);
    editPolicy(path.join(entry.worktree, '.agents', 'mono-workflow.config.json'));
    editPolicy(path.join(entry.worktree, '.agents', 'mono-workflow.choices.json'));
    const resumeFile = path.join(f.scratch, 'resume.md'); put(resumeFile, 'Continue the same issue.');
    const request = path.join(f.scratch, 'resume.json'); atomicJson(request, { root: f.root, issue: f.issue, resumeFile });
    const resume = () => f.call('orchestrator/resume.mjs', '--request', request);

    setServers({ ignoreDisable: 'paper' });
    const refused = resume();
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /paper.*still enabled/);
    assert.deepEqual(f.entry(), entry, 'refused resume leaves the registered attempt unchanged');

    setServers();
    pass(resume());
    assert.deepEqual(f.entry().mcpServers, ['linear', 'qa-tools']);
    assert.deepEqual(f.entry().disabledMcpServers, ['paper']);
    assert.equal(readCalls().filter(call => call.args.includes('app-server')).length, 1);
    assert.equal(readCalls().length, 3);
    await stopped(f.entry().pid);

    // Simulate the same registry and pins from a pack that did not record MCP access.
    const legacy = f.entry();
    delete pinned.tools;
    atomicJson(entry.pins.file, pinned);
    legacy.pins.digest = createHash('sha256').update(fs.readFileSync(entry.pins.file)).digest('hex');
    delete legacy.mcpServers;
    delete legacy.tools;
    delete legacy.disabledMcpServers;
    atomicJson(path.join(f.root, 'workers.json'), { [f.issue]: legacy });
    setServers();
    pass(resume());
    assert.deepEqual(f.entry().mcpServers, ['linear', 'context7', 'exa', 'figma', 'wonder', 'paper', 'node_repl', 'codex_app']);
    assert.deepEqual(f.entry().disabledMcpServers, ['qa-tools']);
    assert.equal(read(path.join(f.root, 'attempts.json'))[f.issue], 1);
  } finally { await f.cleanup(); }
});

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

test('MONO-1084: direct start works without watcher PID/pulse, control.state, or two-phase ACK; explicit owner control.halt still stops launch', async t => {
  const f = fixture();
  try {
    // Remove control.json and watcher.json entirely: direct start succeeds with handshake=direct and gates=[].
    fs.rmSync(path.join(f.root, 'control.json'), { force: true });
    fs.rmSync(path.join(f.root, 'watcher.json'), { force: true });
    fs.rmSync(path.join(f.root, 'workers.json'), { force: true });
    const first = JSON.parse(pass(f.dispatch()));
    const launched = path.join(f.root, 'dispatch', `${f.issue}-a1`);
    assert.equal(read(path.join(launched, 'pins.json')).handshake, 'direct');
    assert.equal(read(path.join(launched, 'pins.json')).hostVerification, true);
    assert.equal(Object.hasOwn(read(path.join(launched, 'pins.json')), 'screenCheck'), false);
    assert.match(fs.readFileSync(path.join(launched, 'dispatch.md'), 'utf8'), /## Проверка на хосте\n\nPinned `hostVerification: true`/);
    assert.equal(f.entry().gates, undefined);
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

test('explicit owner halt after launch preparation and before resume still stops launch', async t => {
  for (const mode of ['spawn', 'resume']) await t.test(mode, async () => {
    const f = fixture();
    try {
      if (mode !== 'spawn') { pass(f.dispatch()); await stopped(f.entry().pid); }
      const launch = path.join(f.pack, 'scripts/orchestrator/launch.mjs'), source = fs.readFileSync(launch, 'utf8');
      const anchor = mode === 'spawn' ? 'const gates = request.gates ?? [];' : 'let change = null, retry = null;';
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

    // Prove BOTH fetchMain (git fetch) and checkLogins run with ZERO attempt locks held.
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
    const loginRows = fs.readFileSync(seenLogin, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(loginRows.length > 0 && loginRows.every(row => row.locked === false), 'checkLogins ran outside per-attempt lock');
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

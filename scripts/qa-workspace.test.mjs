import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { verificationEnvironment } from './runtime.mjs';
import { cleanQaWorkspace, ensureQaWorkspace, QA_KEEP_MS, recordQaWorkspace, sweepExpiredQaWorkspaces, workspaceRecordFile } from './qa-workspace.mjs';

const QA_CLI = path.join(import.meta.dirname, 'orchestrator/qa.mjs');
const BG_ENV = { ...verificationEnvironment(process.env), MONO_HOST: 'cli', MONO_HOUSEKEEP_BACKGROUND: '1' };
const qaCli = (args, env = BG_ENV) => spawnSync(process.execPath, [QA_CLI, ...args], { encoding: 'utf8', env });
const git = (cwd, ...args) => { const r = spawnSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@e.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const readCleanup = root => { const f = path.join(root, 'cleanup.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []; };

function makeFixture(t, { mode = 'ship', conflict = false, extraCommits = false } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-ws-test-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const stateRoot = path.join(scratch, '.mono'), root = path.join(stateRoot, 'orchestrator', 'demo'), repo = path.join(scratch, 'repo');
  fs.mkdirSync(root, { recursive: true }); fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  const commit = (file, body, msg) => { fs.writeFileSync(path.join(repo, file), body); git(repo, 'add', '.'); git(repo, 'commit', '-m', msg); return git(repo, 'rev-parse', 'HEAD'); };
  const common = commit('file.txt', 'common\n', 'common');
  let base = common, head, newer, side;
  if (conflict) { base = commit('file.txt', 'base-edit\n', 'base'); git(repo, 'checkout', '-b', 'feat', common); head = commit('file.txt', 'head-edit\n', 'head'); }
  else {
    head = commit('file.txt', 'head-edit\n', 'head');
    if (extraCommits) { newer = commit('future.txt', 'after-head\n', 'newer'); git(repo, 'checkout', '-b', 'side', common); side = commit('side.txt', 'side\n', 'side'); }
  }
  const issue = 'TEST-1', dir = path.join(root, 'qa', issue, head), launchId = randomUUID();
  const modeArgs = mode === 'ship' ? ['--base', base, '--mode', 'ship'] : ['--mode', mode];
  const commonArgs = ['--root', root, '--issue', issue, '--head', head];
  return {
    scratch, stateRoot, root, repo, issue, dir, base, head, newer, side, launchId, commonArgs,
    copy: (...extra) => qaCli(['copy', ...commonArgs, ...modeArgs, '--launch-id', launchId, '--source', repo, ...extra]),
  };
}

test('qa.mjs copy works directly without open or launch-id and creates an isolated copy', t => {
  const f = makeFixture(t);
  const res = qaCli(['copy', ...f.commonArgs, '--base', f.base, '--source', f.repo]);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.ok(out.workspace.startsWith(path.join(f.stateRoot, 'qa-copies.noindex', 'TEST-1-')));
  assert.equal(fs.statSync(out.workspace).mode & 0o777, 0o700);
  assert.equal(out.copy, path.join(out.workspace, 'copy'));
  assert.equal(fs.existsSync(out.evidence), true);
  const ev = JSON.parse(fs.readFileSync(out.evidence, 'utf8'));
  assert.deepEqual(ev.remotes, []);
  assert.equal(ev.checkedHead, out.checkedHead);
  assert.equal(ev.history.ok, true);
  assert.equal(git(out.copy, 'remote', '-v'), '');
  // Clean up workspace via cleanQaWorkspace.
  const cleaned = cleanQaWorkspace({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: out.launchId });
  assert.equal(cleaned.action, 'remove');
  assert.equal(fs.existsSync(out.workspace), false);
  assert.equal(fs.existsSync(out.evidence), true);
});

test('qa.mjs copy rejects duplicate name and invalid name, and cleanQaWorkspace removes workspace while keeping evidence', t => {
  const f = makeFixture(t), res = f.copy();
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout), recFile = workspaceRecordFile(f.root, f.issue, f.head, f.launchId);
  assert.deepEqual(JSON.parse(fs.readFileSync(recFile, 'utf8')), { path: out.workspace, issue: f.issue, head: f.head, scope: 'task', launchId: f.launchId });
  assert.equal(f.copy().status, 1);
  assert.equal(f.copy('--name', '../bad').status, 1);
  assert.equal(fs.existsSync(out.copy), true);
  const cleaned = cleanQaWorkspace({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: f.launchId });
  assert.equal(cleaned.action, 'remove');
  assert.equal(fs.existsSync(out.workspace), false);
  assert.equal(fs.existsSync(recFile), false);
  assert.equal(fs.existsSync(out.evidence), true);
  assert.equal(readCleanup(f.root).at(-1).action, 'remove');
  assert.equal(cleanQaWorkspace({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: f.launchId }), null);

  // Absent workspace still removes its stale record cleanly.
  const gone = path.join(f.stateRoot, 'qa-copies.noindex', 'TEST-1-absent');
  fs.mkdirSync(gone, { recursive: true, mode: 0o700 });
  const goneRec = recordQaWorkspace({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: f.launchId, workspace: gone });
  fs.rmSync(gone, { recursive: true, force: true });
  assert.equal(cleanQaWorkspace({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: f.launchId, busy: { cwds: [], commands: [] } }).action, 'remove');
  assert.equal(fs.existsSync(goneRec), false);
});

test('creation error removes unfinished copy without leaving artifacts', t => {
  const f = makeFixture(t, { conflict: true });
  assert.equal(f.copy().status, 1);
  const rec = JSON.parse(fs.readFileSync(workspaceRecordFile(f.root, f.issue, f.head, f.launchId), 'utf8'));
  assert.equal(fs.existsSync(path.join(rec.path, 'copy')), false);
  assert.equal(fs.existsSync(path.join(f.dir, `copy-${f.launchId}-copy.json`)), false);
  assert.equal(f.copy('--name', 'missing', '--version', 'f'.repeat(40)).status, 1);
  assert.equal(fs.existsSync(path.join(rec.path, 'missing')), false);
});

async function killedCopy(f, { git: command, rename, after = false }, ...extra) {
  const bin = fs.mkdtempSync(path.join(f.scratch, 'kill-')), real = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do case "$arg" in ${command ?? 'never'}) "${real}" "$@"; kill -9 0;; esac; done\nexec "${real}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'kill.mjs'), `import fs from 'node:fs';
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      const hit = ${rename ?? '/^$/'}.test(to);
      if (!hit || ${after}) rename(from, to);
      if (hit) process.kill(0, 'SIGKILL');
    };`);
  const child = spawn(process.execPath, ['--import', path.join(bin, 'kill.mjs'), QA_CLI, 'copy', ...f.commonArgs, '--base', f.base, '--mode', 'ship', '--launch-id', f.launchId, '--source', f.repo, ...extra],
    { detached: true, stdio: 'ignore', env: { ...BG_ENV, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  assert.deepEqual(await once(child, 'close'), [null, 'SIGKILL']);
}

for (const [moment, kill] of [
  ['after git init', { git: 'init' }], ['after git fetch', { git: 'fetch' }], ['after git checkout', { git: 'checkout' }],
  ['after git merge', { git: 'merge' }], ['before the copy record', { rename: '/copy-[^/]+-k0\\.json$/' }],
  ['before the copy takes its name', { rename: '/\\/k0$/' }],
]) test(`a copy killed ${moment} is created by the same command`, async t => {
  const f = makeFixture(t);
  await killedCopy(f, kill, '--name', 'k0');
  const res = f.copy('--name', 'k0');
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout), record = JSON.parse(fs.readFileSync(out.evidence, 'utf8'));
  assert.equal(git(out.copy, 'rev-parse', 'HEAD'), out.checkedHead); assert.equal(record.checkedHead, out.checkedHead);
  assert.equal(git(out.copy, 'status', '--porcelain'), ''); assert.equal(fs.readFileSync(path.join(out.copy, 'file.txt'), 'utf8'), 'head-edit\n');
});

test('a repeat keeps a finished copy and a folder Mono did not create', async t => {
  const f = makeFixture(t);
  await killedCopy(f, { rename: '/\\/k0$/', after: true }, '--name', 'k0');
  const { path: workspace } = JSON.parse(fs.readFileSync(workspaceRecordFile(f.root, f.issue, f.head, f.launchId), 'utf8'));
  const evidence = path.join(f.dir, `copy-${f.launchId}-k0.json`), before = fs.readFileSync(evidence, 'utf8');
  fs.mkdirSync(path.join(workspace, 'foreign'));
  for (const name of ['k0', 'foreign']) {
    const note = path.join(workspace, name, 'note.txt'); fs.writeFileSync(note, 'keep-me\n');
    const res = f.copy('--name', name);
    assert.equal(res.status, 1); assert.match(res.stderr, /already exists/);
    assert.equal(fs.readFileSync(note, 'utf8'), 'keep-me\n');
  }
  assert.equal(fs.readFileSync(path.join(workspace, 'k0', 'file.txt'), 'utf8'), 'head-edit\n');
  assert.equal(fs.readFileSync(evidence, 'utf8'), before);
  assert.equal(fs.existsSync(path.join(f.dir, `copy-${f.launchId}-foreign.json`)), false);
});

test('MONO-1252: a pass started before the Mono folder moved keeps its workspace, and cleanup still removes it', t => {
  const f = makeFixture(t);
  const base = fs.realpathSync(fs.mkdtempSync(path.join(f.scratch, 'move-')));
  const oldStateRoot = path.join(base, '.mono-agent-workflow');
  const oldRoot = path.join(oldStateRoot, 'orchestrator', 'demo');
  fs.mkdirSync(oldRoot, { recursive: true });
  const pass = { issue: f.issue, head: f.head, scope: 'task', launchId: f.launchId };
  const workspace = ensureQaWorkspace({ root: oldRoot, ...pass });
  const next = path.join(base, '.mono');
  fs.renameSync(oldStateRoot, next);
  fs.symlinkSync('.mono', oldStateRoot);
  const root = oldRoot.replace(oldStateRoot, next), moved = workspace.replace(oldStateRoot, next);
  assert.equal(ensureQaWorkspace({ root, ...pass }), moved);
  assert.equal(cleanQaWorkspace({ root, ...pass }).action, 'remove');
  assert.equal(fs.existsSync(moved), false);
});

test('second copy with same launch-id reuses workspace and checks out --version cleanly', t => {
  const f = makeFixture(t), first = JSON.parse(f.copy().stdout);
  const buildNote = path.join(first.workspace, 'DerivedData', 'build.marker');
  fs.mkdirSync(path.dirname(buildNote), { recursive: true }); fs.writeFileSync(buildNote, 'keep-me\n');
  const second = JSON.parse(f.copy('--name', 'base', '--version', f.base).stdout);
  assert.equal(second.workspace, first.workspace);
  assert.equal(second.checkedHead, f.base);
  assert.equal(fs.readFileSync(buildNote, 'utf8'), 'keep-me\n');
  assert.equal(fs.existsSync(first.copy), true);
});

test('live process in copy keeps workspace during cleanup; after stop cleanup removes it', async t => {
  const f = makeFixture(t), out = JSON.parse(f.copy().stdout), recFile = workspaceRecordFile(f.root, f.issue, f.head, f.launchId);
  const holder = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000);"], { cwd: out.copy, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { try { holder.kill('SIGKILL'); } catch {} });
  await new Promise((resolve, reject) => { holder.once('error', reject); holder.stdout.once('data', resolve); });
  assert.equal(cleanQaWorkspace({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: f.launchId }).action, 'keep');
  assert.equal(fs.existsSync(out.workspace), true);
  assert.equal(fs.existsSync(recFile), true);
  const stopped = once(holder, 'close'); holder.kill('SIGKILL'); await stopped;
  assert.equal(cleanQaWorkspace({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: f.launchId }).action, 'remove');
  assert.equal(fs.existsSync(out.workspace) || fs.existsSync(recFile), false);
});

test('given-version isolates history to head and rejects --version outside head ancestors', t => {
  const f = makeFixture(t, { mode: 'given-version', extraCommits: true }), mainCopy = JSON.parse(f.copy().stdout);
  assert.equal(mainCopy.checkedHead, f.head);
  assert.deepEqual(git(mainCopy.copy, 'rev-list', '--all', '--reflog').split('\n').sort(), git(mainCopy.copy, 'rev-list', f.head).split('\n').sort());
  assert.notEqual(spawnSync('git', ['-C', mainCopy.copy, 'cat-file', '-e', f.newer]).status, 0);
  assert.equal(JSON.parse(f.copy('--name', 'base', '--version', f.base).stdout).checkedHead, f.base);
  for (const [name, sha] of [['future', f.newer], ['side', f.side]]) {
    assert.equal(f.copy('--name', name, '--version', sha).status, 1);
    assert.equal(fs.existsSync(path.join(mainCopy.workspace, name)), false);
  }
});

test('tampered workspace records delete nothing', t => {
  const f = makeFixture(t), ws = ensureQaWorkspace({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: f.launchId });
  const victim = path.join(f.scratch, 'victim-dir'), link = path.join(path.dirname(ws), 'TEST-1-linked'), other = path.join(path.dirname(ws), 'OTHER-9-abcdef');
  for (const dir of [victim, other]) { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'keep.txt'), 'v'); }
  fs.symlinkSync(victim, link);
  for (const [digit, target, issue] of [['1', f.dir], ['2', link], ['3', victim], ['4', other], ['5', path.dirname(ws)], ['6', f.stateRoot], ['7', ws, 'OTHER-9']]) {
    const id = '11111111-1111-4111-8111-11111111111' + digit, rec = path.join(f.dir, `workspace-${id}.json`);
    fs.writeFileSync(rec, JSON.stringify({ path: target, issue: issue ?? f.issue, head: f.head, scope: 'task', launchId: id }));
    assert.equal(cleanQaWorkspace({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: id, busy: { cwds: [], commands: [] } }).action, 'keep', target);
    assert.equal(fs.existsSync(rec), true);
  }
  for (const file of [f.dir, path.join(victim, 'keep.txt'), path.join(other, 'keep.txt'), ws, link]) assert.equal(fs.existsSync(file), true, file);
  assert.equal(cleanQaWorkspace({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: f.launchId }).action, 'remove');
});

test('MONO-1528: QA workspaces older than 7 days are swept automatically while fresh and busy ones stay', async t => {
  const f = makeFixture(t);
  const oldId = randomUUID(), busyId = randomUUID(), freshId = randomUUID();
  const agePastWeek = (target, rec) => {
    const past = new Date(Date.now() - QA_KEEP_MS - 3600_000);
    fs.utimesSync(target, past, past);
    fs.utimesSync(rec, past, past);
  };

  const oldWs = ensureQaWorkspace({ root: f.root, issue: 'OLD-1', head: f.head, scope: 'task', launchId: oldId });
  const oldRec = workspaceRecordFile(f.root, 'OLD-1', f.head, oldId);
  agePastWeek(oldWs, oldRec);

  const busyWs = ensureQaWorkspace({ root: f.root, issue: 'BUSY-1', head: f.head, scope: 'task', launchId: busyId });
  const busyRec = workspaceRecordFile(f.root, 'BUSY-1', f.head, busyId);
  agePastWeek(busyWs, busyRec);

  const freshWs = ensureQaWorkspace({ root: f.root, issue: 'NEW-1', head: f.head, scope: 'task', launchId: freshId });
  const freshRec = workspaceRecordFile(f.root, 'NEW-1', f.head, freshId);

  const holder = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000);"], { cwd: busyWs, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { try { holder.kill('SIGKILL'); } catch {} });
  await new Promise((resolve, reject) => { holder.once('error', reject); holder.stdout.once('data', resolve); });

  // Creating a new QA copy triggers automatic sweep of expired workspaces.
  const created = f.copy();
  assert.equal(created.status, 0, created.stderr);
  assert.equal(fs.existsSync(oldWs), false, 'workspace older than 7 days must be removed');
  assert.equal(fs.existsSync(oldRec), false, 'expired workspace record must be removed');
  assert.equal(fs.existsSync(freshWs), true, 'fresh workspace must stay');
  assert.equal(fs.existsSync(freshRec), true, 'fresh workspace record must stay');
  assert.equal(fs.existsSync(busyWs), true, 'busy expired workspace must stay');
  assert.equal(fs.existsSync(busyRec), true, 'busy expired workspace record must stay');

  // Once the live process stops, a sweep removes the previously busy expired workspace.
  const stopped = once(holder, 'close'); holder.kill('SIGKILL'); await stopped;
  const rows = sweepExpiredQaWorkspaces({ root: f.root });
  assert.equal(rows.some(r => r.path === busyWs && r.action === 'remove'), true);
  assert.equal(fs.existsSync(busyWs), false);
  assert.equal(fs.existsSync(busyRec), false);
  assert.equal(fs.existsSync(freshWs), true);
});

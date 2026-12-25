import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { verificationEnvironment } from './runtime.mjs';
import { fixtureReport, writeFixtureVideo, writeQaFixtureInputs } from './fixtures/qa-publication.mjs';
import { openQaPass, pausePass, publishPassFile, startPass } from './qa-progress.mjs';
import { formatQaPublication } from './qa-publication.mjs';
import { cleanQaWorkspace, cleanQaWorkspaces, ensureQaWorkspace, recordQaWorkspace, spawnQaWorkspaceCleanup, workspaceRecordFile } from './qa-workspace.mjs';

const QA_CLI = path.join(import.meta.dirname, 'orchestrator/qa.mjs');
const BG_ENV = { ...verificationEnvironment(process.env), MONO_HOST: 'cli', MONO_HOUSEKEEP_BACKGROUND: '1' };
const qaCli = (args, env = BG_ENV) => spawnSync(process.execPath, [QA_CLI, ...args], { encoding: 'utf8', env });
const git = (cwd, ...args) => { const r = spawnSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@e.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const waitFor = async (fn, ms = 15_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await delay(25); } return Boolean(fn()); };
const readCleanup = root => { const f = path.join(root, 'cleanup.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []; };

function makeFixture(t, { mode = 'ship', conflict = false, extraCommits = false } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-ws-test-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const stateRoot = path.join(scratch, '.mono-agent-workflow'), root = path.join(stateRoot, 'orchestrator', 'demo'), repo = path.join(scratch, 'repo');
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
  const f = writeQaFixtureInputs({ root, issue: 'TEST-1', base, head, mode });
  const configFile = path.join(scratch, 'config.json'); fs.writeFileSync(configFile, JSON.stringify(f.config));
  const opened = openQaPass({ ...f, family: 'claude', model: 'fixture-model', effort: 'high', mainVideo: f.mainVideo });
  const commonArgs = ['--root', root, '--issue', f.issue, '--head', head];
  return { ...f, scratch, stateRoot, repo, base, head, newer, side, configFile, opened, commonArgs,
    copy: (...extra) => qaCli(['copy', ...commonArgs, '--launch-id', opened.launch.id, '--source', repo, ...extra]) };
}

test('1 & 8: qa.mjs copy creates workspace, settle removes it while keeping evidence, repeat finds nothing', async t => {
  const f = makeFixture(t), res = f.copy();
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout), recFile = workspaceRecordFile(f.root, f.issue, f.head, f.opened.launch.id);
  assert.ok(out.workspace.startsWith(path.join(f.stateRoot, 'qa-copies.noindex', 'TEST-1-')));
  assert.equal(fs.statSync(out.workspace).mode & 0o777, 0o700);
  assert.equal(out.copy, path.join(out.workspace, 'copy'));
  assert.equal(out.evidence, path.join(f.dir, `copy-${f.opened.launch.id}-copy.json`));
  const ev = JSON.parse(fs.readFileSync(out.evidence, 'utf8'));
  assert.deepEqual(ev.remotes, []); assert.equal(ev.checkedHead, out.checkedHead); assert.equal(ev.history.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(recFile, 'utf8')), { path: out.workspace, issue: f.issue, head: f.head, scope: 'task', launchId: f.opened.launch.id });
  assert.equal(f.copy().status, 1); assert.equal(f.copy('--name', '../bad').status, 1); assert.equal(fs.existsSync(out.copy), true);
  writeFixtureVideo(f.mainVideo);
  publishPassFile({ ...f, part: 'report', bytes: Buffer.from(JSON.stringify(fixtureReport(f, f.opened)) + '\n') });
  const settled = qaCli(['progress', 'settle', ...f.commonArgs, '--config', f.configFile, '--ship-report', f.shipReport]);
  assert.equal(settled.status, 0, settled.stderr); assert.equal(JSON.parse(settled.stdout).action, 'closed');
  assert.equal(await waitFor(() => !fs.existsSync(out.workspace) && !fs.existsSync(recFile) && readCleanup(f.root).length > 0), true);
  assert.equal(fs.existsSync(f.mainVideo), true); assert.equal(fs.existsSync(path.join(f.dir, 'task-report.json')), true); assert.equal(fs.existsSync(out.evidence), true);
  const rows = readCleanup(f.root); assert.equal(rows.at(-1).action, 'remove'); assert.equal(rows.at(-1).path, out.workspace);
  assert.deepEqual(cleanQaWorkspaces({ root: f.root, issue: f.issue, head: f.head, scope: 'task' }), []);
  assert.equal(cleanQaWorkspace({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: f.opened.launch.id }), null);
  assert.equal(spawnQaWorkspaceCleanup({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: f.opened.launch.id, env: BG_ENV }).reason, 'none');
  const evidence = fs.readFileSync(out.evidence, 'utf8'), late = f.copy();
  assert.equal(late.status, 1); assert.match(late.stderr, /already closed/); assert.equal(fs.readFileSync(out.evidence, 'utf8'), evidence);
  assert.equal(readCleanup(f.root).length, rows.length);
  const gone = path.join(f.stateRoot, 'qa-copies.noindex', 'TEST-1-absent'); fs.mkdirSync(gone, { recursive: true, mode: 0o700 });
  const goneRec = recordQaWorkspace({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: f.opened.launch.id, workspace: gone });
  fs.rmSync(gone, { recursive: true, force: true });
  assert.equal(cleanQaWorkspace({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: f.opened.launch.id, busy: { cwds: [], commands: [] } }).action, 'remove');
  assert.equal(fs.existsSync(goneRec), false);
});

test('2: creation error removes unfinished copy without leaving artifacts', t => {
  const f = makeFixture(t, { conflict: true });
  assert.equal(f.copy().status, 1);
  const rec = JSON.parse(fs.readFileSync(workspaceRecordFile(f.root, f.issue, f.head, f.opened.launch.id), 'utf8'));
  assert.equal(fs.existsSync(path.join(rec.path, 'copy')), false); assert.equal(fs.existsSync(path.join(f.dir, `copy-${f.opened.launch.id}-copy.json`)), false);
  assert.equal(f.copy('--name', 'missing', '--version', 'f'.repeat(40)).status, 1); assert.equal(fs.existsSync(path.join(rec.path, 'missing')), false);
});

// Kills the whole process group of `qa.mjs copy` with SIGKILL: from a git in PATH right after its command, or around a rename.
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
  const child = spawn(process.execPath, ['--import', path.join(bin, 'kill.mjs'), QA_CLI, 'copy', ...f.commonArgs, '--launch-id', f.opened.launch.id, '--source', f.repo, ...extra],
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
  const { path: workspace } = JSON.parse(fs.readFileSync(workspaceRecordFile(f.root, f.issue, f.head, f.opened.launch.id), 'utf8'));
  const evidence = path.join(f.dir, `copy-${f.opened.launch.id}-k0.json`), before = fs.readFileSync(evidence, 'utf8');
  fs.mkdirSync(path.join(workspace, 'foreign'));
  for (const name of ['k0', 'foreign']) {
    const note = path.join(workspace, name, 'note.txt'); fs.writeFileSync(note, 'keep-me\n');
    const res = f.copy('--name', name);
    assert.equal(res.status, 1); assert.match(res.stderr, /already exists/);
    assert.equal(fs.readFileSync(note, 'utf8'), 'keep-me\n');
  }
  assert.equal(fs.readFileSync(path.join(workspace, 'k0', 'file.txt'), 'utf8'), 'head-edit\n');
  assert.equal(fs.readFileSync(evidence, 'utf8'), before);
  assert.equal(fs.existsSync(path.join(f.dir, `copy-${f.opened.launch.id}-foreign.json`)), false);
});

test('MONO-1252: a pass started before the Mono folder moved keeps its workspace, and cleanup still removes it', t => {
  const f = makeFixture(t), pass = { issue: f.issue, head: f.head, scope: 'task', launchId: f.opened.launch.id };
  const workspace = ensureQaWorkspace({ root: f.root, ...pass }), next = path.join(f.scratch, '.mono');
  fs.renameSync(f.stateRoot, next); fs.symlinkSync('.mono', f.stateRoot);
  const root = f.root.replace(f.stateRoot, next), moved = workspace.replace(f.stateRoot, next);
  assert.equal(ensureQaWorkspace({ root, ...pass }), moved);
  assert.equal(cleanQaWorkspace({ root, ...pass }).action, 'remove');
  assert.equal(fs.existsSync(moved), false);
});

test('4: pause and resume preserve workspace and contents; second copy reuses same workspace', t => {
  const f = makeFixture(t), first = JSON.parse(f.copy().stdout);
  const buildNote = path.join(first.workspace, 'DerivedData', 'build.marker');
  fs.mkdirSync(path.dirname(buildNote), { recursive: true }); fs.writeFileSync(buildNote, 'keep-me\n');
  pausePass({ ...f, pass: f.opened.progress.pass, reason: 'limit', journal: '' });
  assert.equal(fs.existsSync(buildNote), true); assert.equal(startPass(f).action, 'resume');
  const second = JSON.parse(f.copy('--name', 'base', '--version', f.base).stdout);
  assert.equal(second.workspace, first.workspace); assert.equal(second.checkedHead, f.base);
  assert.equal(fs.readFileSync(buildNote, 'utf8'), 'keep-me\n'); assert.equal(fs.existsSync(first.copy), true);
});

test('5: live process in copy blocks settle cleanup; confirm-publication removes workspace after stop', async t => {
  const f = makeFixture(t), out = JSON.parse(f.copy().stdout), recFile = workspaceRecordFile(f.root, f.issue, f.head, f.opened.launch.id);
  const holder = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000);"], { cwd: out.copy, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { try { holder.kill('SIGKILL'); } catch {} });
  await new Promise((resolve, reject) => { holder.once('error', reject); holder.stdout.once('data', resolve); });
  writeFixtureVideo(f.mainVideo);
  publishPassFile({ ...f, part: 'report', bytes: Buffer.from(JSON.stringify(fixtureReport(f, f.opened)) + '\n') });
  assert.equal(qaCli(['progress', 'settle', ...f.commonArgs, '--config', f.configFile, '--ship-report', f.shipReport]).status, 0);
  assert.equal(await waitFor(() => readCleanup(f.root).some(r => r.path === out.workspace && r.action === 'keep')), true);
  assert.equal(fs.existsSync(out.workspace), true); assert.equal(fs.existsSync(recFile), true);
  const stopped = once(holder, 'close'); holder.kill('SIGKILL'); await stopped;
  const bodyFile = path.join(f.scratch, 'body.md'), dlFile = path.join(f.scratch, 'dl.mp4');
  fs.writeFileSync(bodyFile, formatQaPublication({ ...f, launchId: f.opened.launch.id })); fs.copyFileSync(f.mainVideo, dlFile);
  assert.equal(qaCli(['confirm-publication', ...f.commonArgs, '--launch-id', f.opened.launch.id, '--comment-id', 'c1', '--body-file', bodyFile, '--attachment-id', 'a1', '--downloaded-file', dlFile]).status, 0);
  assert.equal(await waitFor(() => readCleanup(f.root).at(-1).action === 'remove'), true);
  fs.unlinkSync(path.join(f.dir, 'task-progress.json'));
  const late = f.copy('--name', 'late');
  assert.equal(late.status, 1); assert.match(late.stderr, /already closed/);
  assert.equal(fs.existsSync(out.workspace) || fs.existsSync(recFile), false);
});

test('6: given-version isolates history to head and rejects --version outside head ancestors', t => {
  const f = makeFixture(t, { mode: 'given-version', extraCommits: true }), mainCopy = JSON.parse(f.copy().stdout);
  assert.equal(mainCopy.checkedHead, f.head);
  assert.deepEqual(git(mainCopy.copy, 'rev-list', '--all', '--reflog').split('\n').sort(), git(mainCopy.copy, 'rev-list', f.head).split('\n').sort());
  assert.notEqual(spawnSync('git', ['-C', mainCopy.copy, 'cat-file', '-e', f.newer]).status, 0);
  assert.equal(JSON.parse(f.copy('--name', 'base', '--version', f.base).stdout).checkedHead, f.base);
  for (const [name, sha] of [['future', f.newer], ['side', f.side]]) {
    assert.equal(f.copy('--name', name, '--version', sha).status, 1); assert.equal(fs.existsSync(path.join(mainCopy.workspace, name)), false);
  }
});

test('a new launch removes the abandoned workspace, a late cleanup keeps the one of the current launch', t => {
  const f = makeFixture(t), first = JSON.parse(f.copy().stdout), identity = { root: f.root, issue: f.issue, head: f.head, scope: 'task' };
  const next = openQaPass({ ...f, family: 'claude', model: 'fixture-model', effort: 'high', mainVideo: f.mainVideo });
  const second = JSON.parse(qaCli(['copy', ...f.commonArgs, '--launch-id', next.launch.id, '--source', f.repo]).stdout);
  assert.deepEqual(cleanQaWorkspaces(identity).map(row => [row.path, row.action]), [[first.workspace, 'remove']]);
  assert.equal(fs.existsSync(second.copy), true);
  assert.deepEqual(cleanQaWorkspaces(identity), []);
});

test('expectations republished in another mode need a new launch before a copy', t => {
  const f = makeFixture(t, { mode: 'given-version', extraCommits: true });
  publishPassFile({ ...f, part: 'expected', value: { ...f.expected, mode: 'ship', base: f.newer } });
  const res = f.copy();
  assert.equal(res.status, 1); assert.match(res.stderr, /changed their mode/);
  assert.equal(fs.existsSync(workspaceRecordFile(f.root, f.issue, f.head, f.opened.launch.id)), false);
});

test('7: tampered workspace records delete nothing', t => {
  const f = makeFixture(t), ws = ensureQaWorkspace({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: f.opened.launch.id });
  const victim = path.join(f.scratch, 'victim-dir'), link = path.join(path.dirname(ws), 'TEST-1-linked'), other = path.join(path.dirname(ws), 'OTHER-9-abcdef');
  for (const dir of [victim, other]) { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'keep.txt'), 'v'); }
  fs.symlinkSync(victim, link);
  // Every record but the last names its own launch correctly: only the path gives it away.
  for (const [digit, target, issue] of [['1', f.dir], ['2', link], ['3', victim], ['4', other], ['5', path.dirname(ws)], ['6', f.stateRoot], ['7', ws, 'OTHER-9']]) {
    const id = '11111111-1111-4111-8111-11111111111' + digit, rec = path.join(f.dir, `workspace-${id}.json`);
    fs.writeFileSync(rec, JSON.stringify({ path: target, issue: issue ?? f.issue, head: f.head, scope: 'task', launchId: id }));
    assert.equal(cleanQaWorkspace({ root: f.root, issue: f.issue, head: f.head, scope: 'task', launchId: id, busy: { cwds: [], commands: [] } }).action, 'keep', target);
    assert.equal(fs.existsSync(rec), true);
  }
  for (const file of [f.dir, path.join(victim, 'keep.txt'), path.join(other, 'keep.txt'), ws, link]) assert.equal(fs.existsSync(file), true, file);
});

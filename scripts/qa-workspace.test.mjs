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
import * as qaWorkspace from './qa-workspace.mjs';
import { cleanQaWorkspace, ensureQaWorkspace, recordQaWorkspace, workspaceRecordFile } from './qa-workspace.mjs';
import { SESSION_TEMP_MARKER_FILE, readSessionTempMarker, resolveUserTempRoot, sessionTempDir, sweepSessionTempDirs } from './session-temp.mjs';

const SESSION_TEMP_CLI = path.join(import.meta.dirname, 'session-temp.mjs');

const QA_CLI = path.join(import.meta.dirname, 'orchestrator/qa.mjs');
const BG_ENV = { ...verificationEnvironment(process.env), MONO_HOST: 'cli', MONO_HOUSEKEEP_BACKGROUND: '1' };
const qaCli = (args, { env = BG_ENV, cwd } = {}) => spawnSync(process.execPath, [QA_CLI, ...args], { encoding: 'utf8', env, ...(cwd ? { cwd } : {}) });
const git = (cwd, ...args) => { const r = spawnSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@e.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const readCleanup = root => { const f = path.join(root, 'cleanup.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []; };

function makeFixture(t, { mode = 'ship', conflict = false, extraCommits = false } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-ws-test-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const stateRoot = path.join(scratch, '.mono'), root = path.join(stateRoot, 'orchestrator', 'demo'), repo = path.join(scratch, 'repo'), home = path.join(scratch, 'test-home'), sessionTempRoot = path.join(scratch, 'session-temp-root');
  fs.mkdirSync(root, { recursive: true }); fs.mkdirSync(repo, { recursive: true }); fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(sessionTempRoot, { recursive: true });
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
  const env = { ...BG_ENV, HOME: home, MONO_SESSION_TEMP_ROOT: sessionTempRoot };
  return {
    scratch, stateRoot, root, repo, home, env, issue, dir, base, head, newer, side, launchId, commonArgs,
    cli: (args, opts = {}) => qaCli(args, { env, ...opts }),
    copy: (...extra) => qaCli(['copy', ...commonArgs, ...modeArgs, '--launch-id', launchId, '--source', repo, ...extra], { env, cwd: repo }),
  };
}

test('qa.mjs copy creates isolated copy with tmp and home inside workspace, and qa.mjs clean removes stand while keeping evidence', t => {
  const f = makeFixture(t);
  const res = f.cli(['copy', ...f.commonArgs, '--base', f.base, '--source', f.repo]);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.ok(out.workspace.startsWith(path.join(f.stateRoot, 'qa-copies.noindex', 'TEST-1-')));
  assert.equal(fs.statSync(out.workspace).mode & 0o777, 0o700);
  assert.equal(out.copy, path.join(out.workspace, 'copy'));
  assert.equal(out.tmp, path.join(out.workspace, 'tmp'));
  assert.equal(out.home, path.join(out.workspace, 'home'));
  assert.equal(fs.statSync(out.tmp).mode & 0o777, 0o700);
  assert.equal(fs.statSync(out.home).mode & 0o777, 0o700);
  assert.equal(fs.existsSync(out.evidence), true);
  const ev = JSON.parse(fs.readFileSync(out.evidence, 'utf8'));
  assert.deepEqual(ev.remotes, []);
  assert.equal(ev.checkedHead, out.checkedHead);
  assert.equal(ev.history.ok, true);
  assert.equal(git(out.copy, 'remote', '-v'), '');
  // Simulate build artifacts in tmp/home and published report/video in qa/<KEY>/<head>/.
  fs.writeFileSync(path.join(out.tmp, 'build.bin'), 'artifact');
  fs.writeFileSync(path.join(out.home, '.toolrc'), 'isolated');
  const videoFile = path.join(f.dir, 'main.mp4');
  const reportFile = path.join(f.dir, 'report.md');
  fs.writeFileSync(videoFile, 'mp4-bytes');
  fs.writeFileSync(reportFile, 'QA report');
  // Clean up workspace via real CLI qa.mjs clean.
  const cleanedRes = f.cli(['clean', ...f.commonArgs, '--launch-id', out.launchId]);
  assert.equal(cleanedRes.status, 0, cleanedRes.stderr);
  const cleaned = JSON.parse(cleanedRes.stdout);
  assert.equal(cleaned.removed, 1);
  assert.equal(cleaned.kept, 0);
  assert.equal(cleaned.results[0].action, 'remove');
  assert.equal(fs.existsSync(out.workspace), false);
  assert.equal(fs.existsSync(out.evidence), true);
  assert.equal(fs.existsSync(videoFile), true);
  assert.equal(fs.existsSync(reportFile), true);
  // Second clean is idempotent.
  const again = f.cli(['clean', ...f.commonArgs, '--launch-id', out.launchId]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), { issue: f.issue, removed: 0, kept: 0, results: [] });
});

test('qa.mjs copy rejects duplicate, invalid, or reserved names, and records caller checkout', t => {
  const f = makeFixture(t), res = f.copy();
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout), recFile = workspaceRecordFile(f.root, f.issue, f.head, f.launchId);
  const rec = JSON.parse(fs.readFileSync(recFile, 'utf8'));
  const marker = fs.readFileSync(path.join(out.workspace, '.mono-qa-workspace'), 'utf8').trim();
  assert.deepEqual(rec, { path: out.workspace, issue: f.issue, head: f.head, scope: 'task', launchId: f.launchId, marker, checkout: f.repo });
  assert.equal('dev' in rec || 'ino' in rec, false, 'workspace record must not rely on dev/ino');
  assert.equal(git(out.copy, 'status', '--porcelain'), '', 'workspace marker must stay outside git copy');
  assert.equal(f.copy().status, 1);
  assert.equal(f.copy('--name', '../bad').status, 1);
  assert.equal(f.copy('--name', 'tmp').status, 1);
  assert.equal(f.copy('--name', 'home').status, 1);
  assert.equal(fs.existsSync(out.copy), true);
  const cleaned = JSON.parse(f.cli(['clean', ...f.commonArgs, '--launch-id', f.launchId]).stdout);
  assert.equal(cleaned.removed, 1);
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

test('MONO-1534: QA_KEEP_MS and sweepExpiredQaWorkspaces are removed; qa.mjs copy sweeps only stands whose caller checkout vanished', t => {
  assert.equal('QA_KEEP_MS' in qaWorkspace, false);
  assert.equal('sweepExpiredQaWorkspaces' in qaWorkspace, false);
  const f = makeFixture(t);

  // Create a dedicated worktree simulating a tester session with its own checkout.
  const testerWt = path.join(f.scratch, 'tester-worktree');
  git(f.repo, 'worktree', 'add', '--detach', testerWt, f.head);
  const realTesterWt = fs.realpathSync(testerWt);

  // 1. Stand created from tester's own worktree (records testerWt even when --source is f.repo).
  const cancelRes = f.cli(['copy', '--root', f.root, '--issue', 'CANCEL-1', '--head', f.head, '--base', f.base, '--source', f.repo], { cwd: realTesterWt });
  assert.equal(cancelRes.status, 0, cancelRes.stderr);
  const cancelOut = JSON.parse(cancelRes.stdout);
  const cancelRec = workspaceRecordFile(f.root, 'CANCEL-1', f.head, cancelOut.launchId);
  assert.equal(JSON.parse(fs.readFileSync(cancelRec, 'utf8')).checkout, realTesterWt);

  // 2. Stand created from shared orchestrator checkout (f.repo).
  const sharedRes = f.cli(['copy', '--root', f.root, '--issue', 'SHARED-1', '--head', f.head, '--base', f.base, '--source', f.repo], { cwd: f.repo });
  assert.equal(sharedRes.status, 0, sharedRes.stderr);
  const sharedOut = JSON.parse(sharedRes.stdout);
  const sharedRec = workspaceRecordFile(f.root, 'SHARED-1', f.head, sharedOut.launchId);
  assert.equal(JSON.parse(fs.readFileSync(sharedRec, 'utf8')).checkout, f.repo);

  // 3. Legacy stand without checkout field, aged by 30 days (no age-based expiry).
  const legacyId = randomUUID();
  const legacyWs = ensureQaWorkspace({ root: f.root, issue: 'LEGACY-1', head: f.head, scope: 'task', launchId: legacyId });
  const legacyRec = workspaceRecordFile(f.root, 'LEGACY-1', f.head, legacyId);
  const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  fs.utimesSync(legacyWs, monthAgo, monthAgo);
  fs.utimesSync(legacyRec, monthAgo, monthAgo);

  // While testerWt still exists, another qa.mjs copy leaves all three stands untouched.
  const probe1 = f.cli(['copy', '--root', f.root, '--issue', 'OTHER-1', '--head', f.head, '--base', f.base, '--source', f.repo]);
  assert.equal(probe1.status, 0, probe1.stderr);
  assert.equal(fs.existsSync(cancelOut.workspace), true);
  assert.equal(fs.existsSync(sharedOut.workspace), true);
  assert.equal(fs.existsSync(legacyWs), true);

  // Once testerWt disappears (aborted or cancelled session), the next qa.mjs copy sweeps CANCEL-1 only.
  git(f.repo, 'worktree', 'remove', '--force', testerWt);
  assert.equal(fs.existsSync(realTesterWt), false);
  const probe2 = f.cli(['copy', '--root', f.root, '--issue', 'OTHER-2', '--head', f.head, '--base', f.base, '--source', f.repo]);
  assert.equal(probe2.status, 0, probe2.stderr);
  assert.equal(fs.existsSync(cancelOut.workspace), false, 'stand whose caller checkout vanished must be removed');
  assert.equal(fs.existsSync(cancelRec), false, 'record of vanished-checkout stand must be removed');
  assert.equal(fs.existsSync(cancelOut.evidence), true, 'evidence of swept stand must survive');
  assert.equal(fs.existsSync(sharedOut.workspace), true, 'stand from surviving shared checkout must remain');
  assert.equal(fs.existsSync(sharedRec), true);
  assert.equal(fs.existsSync(legacyWs), true, 'legacy stand without checkout must remain untouched by third trigger');
  assert.equal(fs.existsSync(legacyRec), true);

  // Cancelled task in shared checkout is removed directly via qa.mjs clean --root --issue.
  const cancelShared = f.cli(['clean', '--root', f.root, '--issue', 'SHARED-1']);
  assert.equal(cancelShared.status, 0, cancelShared.stderr);
  assert.equal(JSON.parse(cancelShared.stdout).removed, 1);
  assert.equal(fs.existsSync(sharedOut.workspace), false);
  assert.equal(fs.existsSync(sharedRec), false);
  assert.equal(fs.existsSync(legacyWs), true);
});

test('MONO-1534: qa.mjs clean and qa.mjs copy keep busy or unknown-busy stands and retry on next trigger', async t => {
  const f = makeFixture(t);
  const testerWt = path.join(f.scratch, 'busy-wt');
  git(f.repo, 'worktree', 'add', '--detach', testerWt, f.head);
  const created = f.cli(['copy', ...f.commonArgs, '--base', f.base, '--launch-id', f.launchId, '--source', f.repo], { cwd: testerWt });
  assert.equal(created.status, 0, created.stderr);
  const out = JSON.parse(created.stdout);
  const recFile = workspaceRecordFile(f.root, f.issue, f.head, f.launchId);

  // 1. Unknown busy state (ps fails) -> qa.mjs clean keeps workspace and record.
  const badBin = path.join(f.scratch, 'bad-bin');
  fs.mkdirSync(badBin, { recursive: true });
  fs.writeFileSync(path.join(badBin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const badEnv = { ...f.env, PATH: `${badBin}${path.delimiter}${f.env.PATH}` };
  const unknownRes = f.cli(['clean', ...f.commonArgs, '--launch-id', f.launchId], { env: badEnv });
  assert.equal(unknownRes.status, 0, unknownRes.stderr);
  const unknownOut = JSON.parse(unknownRes.stdout);
  assert.equal(unknownOut.removed, 0);
  assert.equal(unknownOut.kept, 1);
  assert.match(unknownOut.results[0].reason, /process list unavailable/);
  assert.equal(fs.existsSync(out.workspace), true);
  assert.equal(fs.existsSync(recFile), true);

  // 2. Live process inside workspace -> vanished checkout + qa.mjs copy keeps it, then removes after exit.
  const holder = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000);"], { cwd: out.copy, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { try { holder.kill('SIGKILL'); } catch {} });
  await new Promise((resolve, reject) => { holder.once('error', reject); holder.stdout.once('data', resolve); });
  git(f.repo, 'worktree', 'remove', '--force', testerWt);

  const blockedClean = f.cli(['clean', ...f.commonArgs, '--launch-id', f.launchId]);
  assert.equal(blockedClean.status, 0, blockedClean.stderr);
  assert.equal(JSON.parse(blockedClean.stdout).kept, 1);
  assert.equal(fs.existsSync(out.workspace), true);

  const blockedCopy = f.cli(['copy', '--root', f.root, '--issue', 'NEXT-1', '--head', f.head, '--base', f.base, '--source', f.repo]);
  assert.equal(blockedCopy.status, 0, blockedCopy.stderr);
  assert.equal(fs.existsSync(out.workspace), true);
  assert.equal(fs.existsSync(recFile), true);

  const stopped = once(holder, 'close');
  holder.kill('SIGKILL');
  await stopped;

  const retryCopy = f.cli(['copy', '--root', f.root, '--issue', 'NEXT-2', '--head', f.head, '--base', f.base, '--source', f.repo]);
  assert.equal(retryCopy.status, 0, retryCopy.stderr);
  assert.equal(fs.existsSync(out.workspace), false, 'next trigger must remove workspace once process exits');
  assert.equal(fs.existsSync(recFile), false);
});

test('MONO-1534: foreign folder at recorded stand path (live record, legacy record without proof, or symlink) is untouched while genuine stand with new inode/dev or legacy proof is removed', t => {
  const f = makeFixture(t);

  // 1. Live Mono record: stand is moved aside and a foreign folder without marker takes the exact same path -> clean MUST NOT delete it.
  const res = f.copy();
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  const recFile = workspaceRecordFile(f.root, f.issue, f.head, f.launchId);
  const movedAside = path.join(f.scratch, 'moved-stand');
  fs.renameSync(out.workspace, movedAside);
  fs.mkdirSync(out.workspace, { recursive: true, mode: 0o700 });
  const sentinel = path.join(out.workspace, 'foreign.txt');
  fs.writeFileSync(sentinel, 'do-not-delete\n');
  const cleanForeign = f.cli(['clean', ...f.commonArgs, '--launch-id', f.launchId]);
  assert.equal(cleanForeign.status, 0, cleanForeign.stderr);
  assert.equal(JSON.parse(cleanForeign.stdout).kept, 1, 'foreign folder at recorded path must be kept');
  assert.equal(JSON.parse(cleanForeign.stdout).removed, 0);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do-not-delete\n');
  assert.equal(fs.existsSync(recFile), true);
  assert.ok(readCleanup(f.root).some(r => r.launchId === f.launchId && r.action === 'keep' && /marker/i.test(r.reason)));

  // 1b. Stand copied elsewhere and restored to the original path (new inode/dev, same marker) -> recognized as ours and removed by clean!
  const copiedId = randomUUID();
  const copiedRes = f.cli(['copy', '--root', f.root, '--issue', 'REBOOT-1', '--head', f.head, '--base', f.base, '--launch-id', copiedId, '--source', f.repo], { cwd: f.repo });
  assert.equal(copiedRes.status, 0, copiedRes.stderr);
  const copiedOut = JSON.parse(copiedRes.stdout);
  const oldIno = fs.lstatSync(copiedOut.workspace, { bigint: true }).ino;
  const cloneDir = path.join(f.scratch, 'restored-stand');
  fs.cpSync(copiedOut.workspace, cloneDir, { recursive: true });
  fs.rmSync(copiedOut.workspace, { recursive: true, force: true });
  fs.renameSync(cloneDir, copiedOut.workspace);
  assert.notEqual(fs.lstatSync(copiedOut.workspace, { bigint: true }).ino, oldIno);
  const cleanRestored = f.cli(['clean', '--root', f.root, '--issue', 'REBOOT-1', '--head', f.head, '--launch-id', copiedId]);
  assert.equal(cleanRestored.status, 0, cleanRestored.stderr);
  assert.equal(JSON.parse(cleanRestored.stdout).removed, 1, 'stand with matching marker must be removed even after inode/dev change');
  assert.equal(fs.existsSync(copiedOut.workspace), false);
  assert.equal(fs.existsSync(copiedOut.evidence), true);

  // 2. Legacy record without marker: foreign folder at recorded path lacks Mono copy proof -> kept and logged.
  const legForeignId = randomUUID();
  const legForeignRes = f.cli(['copy', '--root', f.root, '--issue', 'LEG-1', '--head', f.head, '--base', f.base, '--launch-id', legForeignId, '--source', f.repo], { cwd: f.repo });
  assert.equal(legForeignRes.status, 0, legForeignRes.stderr);
  const legForeignOut = JSON.parse(legForeignRes.stdout);
  const legForeignRec = workspaceRecordFile(f.root, 'LEG-1', f.head, legForeignId);
  const legRaw = JSON.parse(fs.readFileSync(legForeignRec, 'utf8'));
  delete legRaw.marker; delete legRaw.checkout;
  fs.writeFileSync(legForeignRec, JSON.stringify(legRaw));
  fs.renameSync(legForeignOut.workspace, path.join(f.scratch, 'moved-legacy'));
  fs.mkdirSync(legForeignOut.workspace, { recursive: true, mode: 0o700 });
  const legSentinel = path.join(legForeignOut.workspace, 'legacy-foreign.txt');
  fs.writeFileSync(legSentinel, 'keep-legacy-foreign\n');
  const cleanLegForeign = f.cli(['clean', '--root', f.root, '--issue', 'LEG-1', '--head', f.head, '--launch-id', legForeignId]);
  assert.equal(cleanLegForeign.status, 0, cleanLegForeign.stderr);
  assert.equal(JSON.parse(cleanLegForeign.stdout).kept, 1, 'legacy record pointing to foreign folder must keep it');
  assert.equal(fs.readFileSync(legSentinel, 'utf8'), 'keep-legacy-foreign\n');
  assert.ok(readCleanup(f.root).some(r => r.launchId === legForeignId && r.action === 'keep'));

  // 3. Legacy record without marker pointing to a genuine Mono stand (valid copy evidence + git HEAD) -> removed cleanly.
  const legRealId = randomUUID();
  const legRealRes = f.cli(['copy', '--root', f.root, '--issue', 'LEG-2', '--head', f.head, '--base', f.base, '--launch-id', legRealId, '--source', f.repo], { cwd: f.repo });
  assert.equal(legRealRes.status, 0, legRealRes.stderr);
  const legRealOut = JSON.parse(legRealRes.stdout);
  const legRealRec = workspaceRecordFile(f.root, 'LEG-2', f.head, legRealId);
  const legRealRaw = JSON.parse(fs.readFileSync(legRealRec, 'utf8'));
  delete legRealRaw.marker; delete legRealRaw.checkout;
  fs.writeFileSync(legRealRec, JSON.stringify(legRealRaw));
  fs.rmSync(path.join(legRealOut.workspace, '.mono-qa-workspace'), { force: true });
  const cleanLegReal = f.cli(['clean', '--root', f.root, '--issue', 'LEG-2', '--head', f.head, '--launch-id', legRealId]);
  assert.equal(cleanLegReal.status, 0, cleanLegReal.stderr);
  assert.equal(JSON.parse(cleanLegReal.stdout).removed, 1, 'genuine legacy stand must be removed');
  assert.equal(fs.existsSync(legRealOut.workspace), false);
  assert.equal(fs.existsSync(legRealOut.evidence), true);

  // 4. Symlink placed at a recorded stand path pointing to a foreign directory must never be deleted.
  const victim = path.join(f.scratch, 'foreign-target');
  fs.mkdirSync(victim, { recursive: true });
  const victimFile = path.join(victim, 'keep.txt');
  fs.writeFileSync(victimFile, 'safe\n');
  const symId = randomUUID();
  const symWs = ensureQaWorkspace({ root: f.root, issue: 'SYM-1', head: f.head, scope: 'task', launchId: symId });
  fs.rmSync(symWs, { recursive: true, force: true });
  fs.symlinkSync(victim, symWs);
  const symClean = f.cli(['clean', '--root', f.root, '--issue', 'SYM-1', '--head', f.head, '--launch-id', symId]);
  assert.equal(symClean.status, 0, symClean.stderr);
  assert.equal(JSON.parse(symClean.stdout).kept, 1);
  assert.equal(fs.readFileSync(victimFile, 'utf8'), 'safe\n');
});

test('MONO-1534: repeat qa.mjs copy with same launch-id from a new checkout updates checkout and never deletes its own stand', t => {
  const f = makeFixture(t);
  const wt1 = path.join(f.scratch, 'wt1'), wt2 = path.join(f.scratch, 'wt2');
  git(f.repo, 'worktree', 'add', '--detach', wt1, f.head);
  git(f.repo, 'worktree', 'add', '--detach', wt2, f.head);
  const realWt1 = fs.realpathSync(wt1), realWt2 = fs.realpathSync(wt2);

  const first = f.cli(['copy', ...f.commonArgs, '--base', f.base, '--launch-id', f.launchId, '--source', f.repo], { cwd: realWt1 });
  assert.equal(first.status, 0, first.stderr);
  const firstOut = JSON.parse(first.stdout);
  const recFile = workspaceRecordFile(f.root, f.issue, f.head, f.launchId);
  assert.equal(JSON.parse(fs.readFileSync(recFile, 'utf8')).checkout, realWt1);

  // wt1 disappears before the second copy with the same launch-id runs from wt2.
  git(f.repo, 'worktree', 'remove', '--force', wt1);
  const second = f.cli(['copy', ...f.commonArgs, '--base', f.base, '--launch-id', f.launchId, '--name', 'base', '--version', f.base, '--source', f.repo], { cwd: realWt2 });
  assert.equal(second.status, 0, second.stderr);
  const secondOut = JSON.parse(second.stdout);
  assert.equal(secondOut.workspace, firstOut.workspace);
  assert.equal(fs.existsSync(firstOut.workspace), true, 'repeat copy must never delete its own workspace');
  assert.equal(fs.existsSync(firstOut.copy), true, 'first copy inside workspace must survive');
  assert.equal(fs.existsSync(secondOut.copy), true, 'second copy just created must survive');
  assert.equal(JSON.parse(fs.readFileSync(recFile, 'utf8')).checkout, realWt2, 'record checkout must update to current checkout');

  // Even when called from non-git dir after wt2 disappears, repeat copy must not delete its own workspace and clears stale checkout.
  git(f.repo, 'worktree', 'remove', '--force', wt2);
  const third = f.cli(['copy', ...f.commonArgs, '--base', f.base, '--launch-id', f.launchId, '--name', 'extra', '--version', f.base, '--source', f.repo], { cwd: f.scratch });
  assert.equal(third.status, 0, third.stderr);
  assert.equal(fs.existsSync(firstOut.workspace), true);
  assert.equal(fs.existsSync(JSON.parse(third.stdout).copy), true);
  assert.equal(JSON.parse(fs.readFileSync(recFile, 'utf8')).checkout, undefined);
});

test('MONO-1534: repeat qa.mjs copy with same launch-id never adopts a foreign folder at the recorded path (legacy or marker) and creates a new stand', t => {
  const f = makeFixture(t);

  // 1. Legacy record (no marker): stand replaced by foreign folder -> repeat copy creates a new stand and leaves foreign folder untouched even after clean.
  const legId = randomUUID();
  const legFirst = JSON.parse(f.cli(['copy', '--root', f.root, '--issue', 'ADOPT-1', '--head', f.head, '--base', f.base, '--launch-id', legId, '--source', f.repo], { cwd: f.repo }).stdout);
  const legRec = workspaceRecordFile(f.root, 'ADOPT-1', f.head, legId);
  const legData = JSON.parse(fs.readFileSync(legRec, 'utf8'));
  delete legData.marker;
  fs.writeFileSync(legRec, JSON.stringify(legData));
  fs.renameSync(legFirst.workspace, path.join(f.scratch, 'moved-adopt-legacy'));
  fs.mkdirSync(legFirst.workspace, { recursive: true, mode: 0o700 });
  const legForeign = path.join(legFirst.workspace, 'foreign.txt');
  fs.writeFileSync(legForeign, 'keep-legacy-foreign\n');

  const legRepeat = f.cli(['copy', '--root', f.root, '--issue', 'ADOPT-1', '--head', f.head, '--base', f.base, '--launch-id', legId, '--name', 'base', '--version', f.base, '--source', f.repo], { cwd: f.repo });
  assert.equal(legRepeat.status, 0, legRepeat.stderr);
  const legSecond = JSON.parse(legRepeat.stdout);
  assert.notEqual(legSecond.workspace, legFirst.workspace, 'repeat copy must create a new workspace instead of adopting foreign folder');
  assert.deepEqual(fs.readdirSync(legFirst.workspace), ['foreign.txt'], 'foreign folder must not be modified');

  const legClean = f.cli(['clean', '--root', f.root, '--issue', 'ADOPT-1', '--head', f.head, '--launch-id', legId]);
  assert.equal(legClean.status, 0, legClean.stderr);
  assert.equal(fs.existsSync(legSecond.workspace), false);
  assert.equal(fs.readFileSync(legForeign, 'utf8'), 'keep-legacy-foreign\n', 'clean must not delete foreign folder after repeat copy');

  // 2. New record (with marker): stand replaced by foreign folder without marker -> repeat copy also creates a new stand and leaves foreign folder untouched.
  const id2 = randomUUID();
  const first2 = JSON.parse(f.cli(['copy', '--root', f.root, '--issue', 'ADOPT-2', '--head', f.head, '--base', f.base, '--launch-id', id2, '--source', f.repo], { cwd: f.repo }).stdout);
  fs.renameSync(first2.workspace, path.join(f.scratch, 'moved-adopt-new'));
  fs.mkdirSync(first2.workspace, { recursive: true, mode: 0o700 });
  const foreign2 = path.join(first2.workspace, 'foreign2.txt');
  fs.writeFileSync(foreign2, 'keep-new-foreign\n');

  const repeat2 = f.cli(['copy', '--root', f.root, '--issue', 'ADOPT-2', '--head', f.head, '--base', f.base, '--launch-id', id2, '--name', 'base', '--version', f.base, '--source', f.repo], { cwd: f.repo });
  assert.equal(repeat2.status, 0, repeat2.stderr);
  const second2 = JSON.parse(repeat2.stdout);
  assert.notEqual(second2.workspace, first2.workspace, 'repeat copy must create a new workspace on marker mismatch');
  assert.deepEqual(fs.readdirSync(first2.workspace), ['foreign2.txt']);
  assert.equal(f.cli(['clean', '--root', f.root, '--issue', 'ADOPT-2', '--head', f.head, '--launch-id', id2]).status, 0);
  assert.equal(fs.existsSync(second2.workspace), false);
  assert.equal(fs.readFileSync(foreign2, 'utf8'), 'keep-new-foreign\n');
});

test('MONO-1534: qa.mjs copy records caller checkout only for same repo or matching origin, never falling back to --source', t => {
  const f = makeFixture(t);
  const bareOrigin = path.join(f.scratch, 'origin.git');
  git(f.scratch, 'clone', '--bare', f.repo, bareOrigin);
  const sourceClone = path.join(f.scratch, 'source-clone');
  const sameOriginClone = path.join(f.scratch, 'same-origin-clone');
  const otherOriginClone = path.join(f.scratch, 'other-origin-clone');
  git(f.scratch, 'clone', bareOrigin, sourceClone);
  git(f.scratch, 'clone', bareOrigin, sameOriginClone);
  git(f.scratch, 'clone', f.repo, otherOriginClone);
  git(otherOriginClone, 'remote', 'set-url', 'origin', 'https://example.invalid/other/repo.git');

  // 1. Called from non-git directory -> checkout omitted; removing sourceClone does not trigger deletion.
  const nonGitRes = f.cli(['copy', '--root', f.root, '--issue', 'NOGIT-1', '--head', f.head, '--base', f.base, '--source', sourceClone], { cwd: f.scratch });
  assert.equal(nonGitRes.status, 0, nonGitRes.stderr);
  const nonGitOut = JSON.parse(nonGitRes.stdout);
  const nonGitRec = workspaceRecordFile(f.root, 'NOGIT-1', f.head, nonGitOut.launchId);
  assert.equal(JSON.parse(fs.readFileSync(nonGitRec, 'utf8')).checkout, undefined, 'non-git cwd must not record --source');

  // 2. Called from clone with a different origin -> checkout omitted.
  const diffRes = f.cli(['copy', '--root', f.root, '--issue', 'DIFF-1', '--head', f.head, '--base', f.base, '--source', sourceClone], { cwd: otherOriginClone });
  assert.equal(diffRes.status, 0, diffRes.stderr);
  const diffOut = JSON.parse(diffRes.stdout);
  const diffRec = workspaceRecordFile(f.root, 'DIFF-1', f.head, diffOut.launchId);
  assert.equal(JSON.parse(fs.readFileSync(diffRec, 'utf8')).checkout, undefined, 'different-origin clone must not record checkout');

  // 3. Called from a separate clone with the same origin -> records caller clone root, swept when that clone disappears.
  const sameRes = f.cli(['copy', '--root', f.root, '--issue', 'SAME-1', '--head', f.head, '--base', f.base, '--source', sourceClone], { cwd: sameOriginClone });
  assert.equal(sameRes.status, 0, sameRes.stderr);
  const sameOut = JSON.parse(sameRes.stdout);
  const sameRec = workspaceRecordFile(f.root, 'SAME-1', f.head, sameOut.launchId);
  assert.equal(JSON.parse(fs.readFileSync(sameRec, 'utf8')).checkout, fs.realpathSync(sameOriginClone));

  // Remove both sourceClone and sameOriginClone; next copy sweeps SAME-1 only, leaving NOGIT-1 and DIFF-1 untouched.
  fs.rmSync(sourceClone, { recursive: true, force: true });
  fs.rmSync(sameOriginClone, { recursive: true, force: true });
  const trigger = f.cli(['copy', '--root', f.root, '--issue', 'TRIG-1', '--head', f.head, '--base', f.base, '--source', f.repo], { cwd: f.repo });
  assert.equal(trigger.status, 0, trigger.stderr);
  assert.equal(fs.existsSync(sameOut.workspace), false, 'same-origin clone stand must be swept after clone disappears');
  assert.equal(fs.existsSync(nonGitOut.workspace), true, 'non-git stand must survive when --source disappears');
  assert.equal(fs.existsSync(diffOut.workspace), true, 'different-origin stand must survive when --source disappears');
});

test('MONO-1534: qa.mjs clean interrupted by SIGKILL mid-delete or leaving an empty dir succeeds on repeat clean', async t => {
  const f = makeFixture(t);
  const res = f.copy();
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  fs.writeFileSync(path.join(out.tmp, 'leftover.bin'), 'data');

  // Interrupt clean mid-delete via SIGKILL: if rmSync targets workspace as a whole, .mono-qa-workspace can be lost
  // before siblings; with content-first deletion, the marker survives while child entries are removed.
  const hook = path.join(f.scratch, 'kill-mid-clean.mjs');
  fs.writeFileSync(hook, `import fs from 'node:fs';
import path from 'node:path';
const target = ${JSON.stringify(out.workspace)};
const origRm = fs.rmSync;
fs.rmSync = (p, opts) => {
  if (p === target) {
    origRm(path.join(target, '.mono-qa-workspace'), { force: true });
    process.kill(process.pid, 'SIGKILL');
  }
  if (path.dirname(p) === target) {
    origRm(p, opts);
    process.kill(process.pid, 'SIGKILL');
  }
  return origRm(p, opts);
};
`);
  const child = spawn(process.execPath, ['--import', hook, QA_CLI, 'clean', ...f.commonArgs, '--launch-id', f.launchId], {
    stdio: 'ignore', env: f.env,
  });
  assert.deepEqual(await once(child, 'close'), [null, 'SIGKILL']);
  assert.equal(fs.existsSync(out.workspace), true, 'stand must still exist after SIGKILL mid-delete');

  // Repeat clean must recognize the stand and remove it completely.
  const repeat = f.cli(['clean', ...f.commonArgs, '--launch-id', f.launchId]);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(JSON.parse(repeat.stdout).removed, 1, 'repeat clean after SIGKILL mid-delete must remove stand');
  assert.equal(fs.existsSync(out.workspace), false);
  assert.equal(fs.existsSync(workspaceRecordFile(f.root, f.issue, f.head, f.launchId)), false);
  assert.equal(fs.existsSync(out.evidence), true);

  // If interrupted right after unlinking the marker so only an empty directory remains, repeat clean removes it too.
  const emptyId = randomUUID();
  const emptyOut = JSON.parse(f.cli(['copy', '--root', f.root, '--issue', 'EMPTY-1', '--head', f.head, '--base', f.base, '--launch-id', emptyId, '--source', f.repo], { cwd: f.repo }).stdout);
  for (const entry of fs.readdirSync(emptyOut.workspace)) fs.rmSync(path.join(emptyOut.workspace, entry), { recursive: true, force: true });
  assert.deepEqual(fs.readdirSync(emptyOut.workspace), []);
  const cleanEmpty = f.cli(['clean', '--root', f.root, '--issue', 'EMPTY-1', '--head', f.head, '--launch-id', emptyId]);
  assert.equal(cleanEmpty.status, 0, cleanEmpty.stderr);
  assert.equal(JSON.parse(cleanEmpty.stdout).removed, 1, 'empty recorded stand without marker must be removed');
  assert.equal(fs.existsSync(emptyOut.workspace), false);
});

test('MONO-1534: qa.mjs clean hitting ENOTEMPTY on first pass preserves marker and succeeds on second pass', t => {
  const f = makeFixture(t);
  const res = f.copy();
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  fs.writeFileSync(path.join(out.tmp, 'growing.log'), 'bytes');

  const hook = path.join(f.scratch, 'enotempty-clean.mjs');
  fs.writeFileSync(hook, `import fs from 'node:fs';
import path from 'node:path';
const target = ${JSON.stringify(out.workspace)};
const origRm = fs.rmSync;
fs.rmSync = (p, opts) => {
  if (p === target) {
    origRm(path.join(target, '.mono-qa-workspace'), { force: true });
    throw Object.assign(new Error('ENOTEMPTY: directory not empty'), { code: 'ENOTEMPTY' });
  }
  if (path.dirname(p) === target) {
    throw Object.assign(new Error('ENOTEMPTY: directory not empty'), { code: 'ENOTEMPTY' });
  }
  return origRm(p, opts);
};
`);
  const first = spawnSync(process.execPath, ['--import', hook, QA_CLI, 'clean', ...f.commonArgs, '--launch-id', f.launchId], {
    encoding: 'utf8', env: f.env,
  });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).kept, 1);
  assert.equal(JSON.parse(first.stdout).removed, 0);
  assert.equal(fs.existsSync(out.workspace), true);
  assert.ok(readCleanup(f.root).some(r => r.launchId === f.launchId && r.action === 'keep' && /ENOTEMPTY/.test(r.reason)));

  const second = f.cli(['clean', ...f.commonArgs, '--launch-id', f.launchId]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).removed, 1, 'second clean after ENOTEMPTY must remove stand');
  assert.equal(fs.existsSync(out.workspace), false);
  assert.equal(fs.existsSync(workspaceRecordFile(f.root, f.issue, f.head, f.launchId)), false);
  assert.equal(fs.existsSync(out.evidence), true);
});

function makeSessionTempFixture(t) {
  const f = makeFixture(t);
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(f.scratch, 'user-tmp-')));
  const worktreesRoot = path.join(f.home, '.linear', 'local-coding-worker', 'worktrees');
  fs.mkdirSync(worktreesRoot, { recursive: true });
  const makeCopy = (owner, name) => {
    const dir = path.join(worktreesRoot, owner, name);
    fs.mkdirSync(dir, { recursive: true });
    return fs.realpathSync(dir);
  };
  const baseEnv = { ...f.env, HOME: f.home, MONO_SESSION_TEMP_ROOT: tempRoot };
  const tempCli = (cwd, env = baseEnv, extra = []) =>
    spawnSync(process.execPath, [SESSION_TEMP_CLI, ...extra], { cwd, env, encoding: 'utf8' });
  return { ...f, tempRoot, worktreesRoot, makeCopy, baseEnv, tempCli };
}

test('MONO-1536: session-temp.mjs creates 0700 marked folder for Workbench copy, reuses it across subdirs/TMPDIR, and returns unmarked fresh dir outside Workbench', t => {
  const f = makeSessionTempFixture(t);
  const copy = f.makeCopy('darkdepot', 'mono-alpha');
  const sub = path.join(copy, 'packages', 'sub');
  fs.mkdirSync(sub, { recursive: true });

  // 1. Inside Workbench copy -> <tempRoot>/mono/darkdepot-mono-alpha with mode 0700 and marker.
  const r1 = f.tempCli(copy, { ...f.baseEnv, TMPDIR: path.join(f.scratch, 'agent-a-tmp') });
  assert.equal(r1.status, 0, r1.stderr);
  const dir1 = r1.stdout.trim();
  assert.equal(dir1, path.join(f.tempRoot, 'mono', 'darkdepot-mono-alpha'));
  assert.equal(fs.statSync(dir1).mode & 0o777, 0o700);
  const marker = readSessionTempMarker(dir1);
  assert.deepEqual(marker, { version: 1, worktree: copy, gitDir: null });
  const payload = path.join(dir1, 'build.tar');
  fs.writeFileSync(payload, 'big-artifact');

  // 2. Repeat call from nested subdir with a different TMPDIR returns the exact same folder.
  const r2 = f.tempCli(sub, { ...f.baseEnv, TMPDIR: path.join(f.scratch, 'agent-b-tmp') });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r2.stdout.trim(), dir1);
  assert.equal(fs.readFileSync(payload, 'utf8'), 'big-artifact');

  // 3. Outside Workbench (normal repo, worktrees root, owner dir, .removing dir) -> fresh ordinary dir without marker.
  const removingDir = path.join(f.worktreesRoot, 'darkdepot', '.removing', 'old-copy');
  fs.mkdirSync(removingDir, { recursive: true });
  const outsideDirs = [];
  for (const cwd of [f.repo, f.worktreesRoot, path.join(f.worktreesRoot, 'darkdepot'), removingDir]) {
    const out = f.tempCli(cwd);
    assert.equal(out.status, 0, out.stderr);
    const dir = out.stdout.trim();
    assert.equal(path.dirname(dir), f.tempRoot, `outside cwd ${cwd} must not allocate inside mono/`);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.existsSync(path.join(dir, SESSION_TEMP_MARKER_FILE)), false);
    outsideDirs.push(dir);
  }
  assert.equal(new Set(outsideDirs).size, outsideDirs.length, 'each outside call must return a fresh temp folder');

  // 4. Platform temp-root resolution ignores process TMPDIR on macOS and uses os.tmpdir() on Linux.
  const poisonedEnv = { TMPDIR: path.join(f.scratch, 'poisoned-agent-tmpdir') };
  if (process.platform === 'darwin') {
    const darwinDir = resolveUserTempRoot({ env: poisonedEnv, platform: 'darwin' });
    assert.notEqual(darwinDir, poisonedEnv.TMPDIR, 'macOS must use DARWIN_USER_TEMP_DIR, never process TMPDIR');
  }
  const fakeDarwinRoot = fs.realpathSync(fs.mkdtempSync(path.join(f.scratch, 'darwin-user-tmp-')));
  assert.equal(resolveUserTempRoot({ env: poisonedEnv, platform: 'darwin', getUserTempDir: () => fakeDarwinRoot }), fakeDarwinRoot);
  assert.equal(resolveUserTempRoot({ env: {}, platform: 'linux' }), fs.realpathSync(os.tmpdir()));
});

test('MONO-1536: colliding owner-copy name or foreign folder never hands out foreign dir or overwrites its marker', t => {
  const f = makeSessionTempFixture(t);
  const copyA = f.makeCopy('foo', 'bar-baz');
  const copyB = f.makeCopy('foo-bar', 'baz');

  const dirA = f.tempCli(copyA).stdout.trim();
  assert.equal(dirA, path.join(f.tempRoot, 'mono', 'foo-bar-baz'));
  assert.deepEqual(readSessionTempMarker(dirA), { version: 1, worktree: copyA, gitDir: null });

  const dirB = f.tempCli(copyB).stdout.trim();
  assert.notEqual(dirB, dirA, 'second worktree with colliding owner-copy must not receive first worktree folder');
  assert.equal(path.dirname(dirB), path.join(f.tempRoot, 'mono'));
  assert.deepEqual(readSessionTempMarker(dirA), { version: 1, worktree: copyA, gitDir: null }, 'first worktree marker must not be overwritten');
  assert.deepEqual(readSessionTempMarker(dirB), { version: 1, worktree: copyB, gitDir: null });

  // Repeat call for copyB returns the same disambiguated folder even after copyA and dirA disappear.
  fs.rmSync(copyA, { recursive: true, force: true });
  const swept = f.cli(['copy', '--root', f.root, '--issue', 'COL-1', '--head', f.head, '--base', f.base, '--source', f.repo], { env: f.baseEnv, cwd: f.repo });
  assert.equal(swept.status, 0, swept.stderr);
  assert.equal(fs.existsSync(dirA), false);
  assert.equal(fs.existsSync(dirB), true);
  assert.equal(f.tempCli(copyB).stdout.trim(), dirB);

  // Foreign folder without marker at primary path is never adopted or overwritten.
  const copyC = f.makeCopy('org', 'app-1');
  const foreignAtPrimary = path.join(f.tempRoot, 'mono', 'org-app-1');
  fs.mkdirSync(foreignAtPrimary, { recursive: true });
  fs.writeFileSync(path.join(foreignAtPrimary, 'keep.txt'), 'foreign\n');
  const dirC = f.tempCli(copyC).stdout.trim();
  assert.notEqual(dirC, foreignAtPrimary);
  assert.deepEqual(fs.readdirSync(foreignAtPrimary), ['keep.txt']);
  assert.equal(fs.readFileSync(path.join(foreignAtPrimary, 'keep.txt'), 'utf8'), 'foreign\n');
});

test('MONO-1536: qa.mjs copy sweeps vanished copy session temp folder, keeps neighbor intact, and works with Codex-only environment', t => {
  const f = makeSessionTempFixture(t);
  const copyGone = f.makeCopy('darkdepot', 'mono-gone');
  const copyLive = f.makeCopy('darkdepot', 'mono-live');

  // Codex-only env: no Claude vars/profile, no Xcode, custom process TMPDIR.
  const codexEnv = { ...f.baseEnv, CODEX_THREAD_ID: 'codex-only-thread', TMPDIR: path.join(f.scratch, 'codex-tmpdir') };
  delete codexEnv.CLAUDECODE;
  delete codexEnv.CLAUDE_SESSION_ID;
  delete codexEnv.CLAUDE_CODE_SESSION_ID;
  delete codexEnv.CLAUDE_CONFIG_DIR;
  delete codexEnv.DEVELOPER_DIR;

  const dirGone = f.tempCli(copyGone, codexEnv).stdout.trim();
  const dirLive = f.tempCli(copyLive, codexEnv).stdout.trim();
  fs.writeFileSync(path.join(dirGone, 'build.bin'), 'large-build');
  fs.writeFileSync(path.join(dirLive, 'neighbor.bin'), 'keep-me');

  // While both copies exist, qa.mjs copy leaves both temp folders untouched.
  const before = f.cli(['copy', '--root', f.root, '--issue', 'TMP-1', '--head', f.head, '--base', f.base, '--source', f.repo], { env: codexEnv, cwd: f.repo });
  assert.equal(before.status, 0, before.stderr);
  assert.equal(fs.existsSync(dirGone), true);
  assert.equal(fs.existsSync(dirLive), true);

  // Remove only copyGone; next qa.mjs copy deletes dirGone and leaves dirLive intact.
  fs.rmSync(copyGone, { recursive: true, force: true });
  const after = f.cli(['copy', '--root', f.root, '--issue', 'TMP-2', '--head', f.head, '--base', f.base, '--source', f.repo], { env: codexEnv, cwd: f.repo });
  assert.equal(after.status, 0, after.stderr);
  assert.equal(fs.existsSync(dirGone), false, 'vanished copy temp folder must be removed on qa.mjs copy');
  assert.equal(fs.existsSync(dirLive), true, 'neighbor copy temp folder must stay intact');
  assert.equal(fs.readFileSync(path.join(dirLive, 'neighbor.bin'), 'utf8'), 'keep-me');
  assert.ok(readCleanup(f.root).some(r => r.kind === 'session-temp' && r.path === dirGone && r.action === 'remove'));
});

test('MONO-1536: busy process or unknown busy state keeps session temp folder and next qa.mjs copy removes it', async t => {
  const f = makeSessionTempFixture(t);
  f.makeCopy('darkdepot', 'mono-anchor');
  const copy = f.makeCopy('darkdepot', 'mono-busy');
  const tempDir = f.tempCli(copy).stdout.trim();
  const payload = path.join(tempDir, 'active.log');
  fs.writeFileSync(payload, 'running');

  const holder = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000);"], { cwd: tempDir, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { try { holder.kill('SIGKILL'); } catch {} });
  await new Promise((resolve, reject) => { holder.once('error', reject); holder.stdout.once('data', resolve); });

  fs.rmSync(copy, { recursive: true, force: true });

  // 1. Live process inside tempDir -> kept on qa.mjs copy.
  const rBusy = f.cli(['copy', '--root', f.root, '--issue', 'BUSY-1', '--head', f.head, '--base', f.base, '--source', f.repo], { env: f.baseEnv, cwd: f.repo });
  assert.equal(rBusy.status, 0, rBusy.stderr);
  assert.equal(fs.existsSync(tempDir), true, 'busy session temp folder must survive');
  assert.equal(fs.readFileSync(payload, 'utf8'), 'running');
  assert.ok(readCleanup(f.root).some(r => r.kind === 'session-temp' && r.path === tempDir && r.action === 'keep'));

  // Stop holder process.
  const stopped = once(holder, 'close');
  holder.kill('SIGKILL');
  await stopped;

  // 2. Unknown busy state (ps fails) -> still kept on qa.mjs copy.
  const badBin = path.join(f.scratch, 'bad-ps-bin');
  fs.mkdirSync(badBin, { recursive: true });
  fs.writeFileSync(path.join(badBin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const badEnv = { ...f.baseEnv, PATH: `${badBin}${path.delimiter}${f.baseEnv.PATH}` };
  const rUnknown = f.cli(['copy', '--root', f.root, '--issue', 'BUSY-2', '--head', f.head, '--base', f.base, '--source', f.repo], { env: badEnv, cwd: f.repo });
  assert.equal(rUnknown.status, 0, rUnknown.stderr);
  assert.equal(fs.existsSync(tempDir), true, 'unknown busy state must keep session temp folder');
  assert.ok(readCleanup(f.root).some(r => r.kind === 'session-temp' && r.path === tempDir && r.action === 'keep' && /process list unavailable/.test(r.reason)));

  // 3. Normal trigger after process exit -> removed.
  const rFree = f.cli(['copy', '--root', f.root, '--issue', 'BUSY-3', '--head', f.head, '--base', f.base, '--source', f.repo], { env: f.baseEnv, cwd: f.repo });
  assert.equal(rFree.status, 0, rFree.stderr);
  assert.equal(fs.existsSync(tempDir), false, 'next trigger must remove idle session temp folder');
});

test('MONO-1536: foreign folders, symlinks, invalid/nested/out-of-root markers, and absent worktrees root are never deleted', t => {
  const f = makeSessionTempFixture(t);
  const monoDir = path.join(f.tempRoot, 'mono');
  fs.mkdirSync(monoDir, { recursive: true, mode: 0o700 });
  const liveCopy = f.makeCopy('darkdepot', 'mono-live');

  const putMarker = (dir, payload) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, SESSION_TEMP_MARKER_FILE), typeof payload === 'string' ? payload : `${JSON.stringify(payload)}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'safe\n');
  };

  // Unmarked folder directly inside mono/
  const unmarked = path.join(monoDir, 'darkdepot-unmarked');
  fs.mkdirSync(unmarked, { recursive: true });
  fs.writeFileSync(path.join(unmarked, 'keep.txt'), 'safe\n');

  // Corrupt marker
  const corrupt = path.join(monoDir, 'darkdepot-corrupt');
  putMarker(corrupt, '{not-json');

  // Marker pointing outside worktrees root
  const outside = path.join(monoDir, 'darkdepot-outside');
  putMarker(outside, { version: 1, worktree: path.join(f.scratch, 'not-in-worktrees', 'gone'), gitDir: null });

  // Marker pointing to wrong depth (owner dir and subdir of live worktree)
  const ownerDepth = path.join(monoDir, 'darkdepot-owner-only');
  putMarker(ownerDepth, { version: 1, worktree: path.join(f.worktreesRoot, 'absent-owner'), gitDir: null });
  const subDepth = path.join(monoDir, 'darkdepot-sub-depth');
  putMarker(subDepth, { version: 1, worktree: path.join(liveCopy, 'missing-sub'), gitDir: null });

  // Symlink directly inside mono/ pointing to an external dir that even has a valid vanished-worktree marker
  const victim = path.join(f.scratch, 'symlink-victim');
  putMarker(victim, { version: 1, worktree: path.join(f.worktreesRoot, 'darkdepot', 'vanished-target'), gitDir: null });
  const symEntry = path.join(monoDir, 'darkdepot-symlink');
  fs.symlinkSync(victim, symEntry);

  // Nested marked directory (not directly inside mono/)
  const nested = path.join(monoDir, 'outer', 'nested-marked');
  putMarker(nested, { version: 1, worktree: path.join(f.worktreesRoot, 'darkdepot', 'vanished-nested'), gitDir: null });

  // Symlinked marker file inside a real folder
  const symMarkerDir = path.join(monoDir, 'darkdepot-sym-marker');
  fs.mkdirSync(symMarkerDir, { recursive: true, mode: 0o700 });
  const realMarkerFile = path.join(f.scratch, 'ext-marker.json');
  fs.writeFileSync(realMarkerFile, JSON.stringify({ version: 1, worktree: path.join(f.worktreesRoot, 'darkdepot', 'vanished-sym-m'), gitDir: null }));
  fs.symlinkSync(realMarkerFile, path.join(symMarkerDir, SESSION_TEMP_MARKER_FILE));
  fs.writeFileSync(path.join(symMarkerDir, 'keep.txt'), 'safe\n');

  const res = f.cli(['copy', '--root', f.root, '--issue', 'SAFE-1', '--head', f.head, '--base', f.base, '--source', f.repo], { env: f.baseEnv, cwd: f.repo });
  assert.equal(res.status, 0, res.stderr);
  for (const dir of [unmarked, corrupt, outside, ownerDepth, subDepth, victim, nested, symMarkerDir]) {
    assert.equal(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'safe\n', `${dir} must remain untouched`);
  }
  assert.equal(fs.lstatSync(symEntry).isSymbolicLink(), true, 'symlink entry must remain untouched');

  // When worktreesRoot itself is missing, even a genuine marked folder is untouched.
  const validVanished = f.makeCopy('darkdepot', 'mono-root-gone');
  const validDir = f.tempCli(validVanished).stdout.trim();
  fs.writeFileSync(path.join(validDir, 'keep.txt'), 'safe\n');
  fs.rmSync(f.worktreesRoot, { recursive: true, force: true });
  const resMissingRoot = f.cli(['copy', '--root', f.root, '--issue', 'SAFE-2', '--head', f.head, '--base', f.base, '--source', f.repo], { env: f.baseEnv, cwd: f.repo });
  assert.equal(resMissingRoot.status, 0, resMissingRoot.stderr);
  assert.equal(fs.readFileSync(path.join(validDir, 'keep.txt'), 'utf8'), 'safe\n', 'missing worktrees root must prevent all deletions');

  // When mono/ itself is a symlink, qa.mjs copy still succeeds and never follows it.
  const symTempRoot = fs.realpathSync(fs.mkdtempSync(path.join(f.scratch, 'sym-mono-tmp-')));
  fs.mkdirSync(f.worktreesRoot, { recursive: true });
  fs.symlinkSync(victim, path.join(symTempRoot, 'mono'));
  const resSymMono = f.cli(['copy', '--root', f.root, '--issue', 'SAFE-3', '--head', f.head, '--base', f.base, '--source', f.repo], {
    env: { ...f.baseEnv, MONO_SESSION_TEMP_ROOT: symTempRoot }, cwd: f.repo,
  });
  assert.equal(resSymMono.status, 0, resSymMono.stderr);
  assert.equal(fs.readFileSync(path.join(victim, 'keep.txt'), 'utf8'), 'safe\n');

  // Folder owned by another user (different uid) is neither adopted nor deleted.
  f.makeCopy('darkdepot', 'mono-live-uid');
  const otherUidCopy = f.makeCopy('darkdepot', 'mono-other-uid');
  const otherUidDir = f.tempCli(otherUidCopy).stdout.trim();
  fs.writeFileSync(path.join(otherUidDir, 'keep.txt'), 'other-user\n');
  fs.rmSync(otherUidCopy, { recursive: true, force: true });
  const uidHook = path.join(f.scratch, 'other-uid-hook.mjs');
  fs.writeFileSync(uidHook, `import fs from 'node:fs';
const target = ${JSON.stringify(otherUidDir)};
const origLstat = fs.lstatSync;
fs.lstatSync = (p, opts) => {
  const st = origLstat(p, opts);
  if (st && p === target) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: st.uid + 1 });
  return st;
};
`);
  const resOtherUid = spawnSync(process.execPath, ['--import', uidHook, QA_CLI, 'copy', '--root', f.root, '--issue', 'SAFE-4', '--head', f.head, '--base', f.base, '--source', f.repo], {
    encoding: 'utf8', env: f.baseEnv, cwd: f.repo,
  });
  assert.equal(resOtherUid.status, 0, resOtherUid.stderr);
  assert.equal(fs.readFileSync(path.join(otherUidDir, 'keep.txt'), 'utf8'), 'other-user\n', 'folder owned by another uid must remain untouched');
});

test('MONO-1536 R1-B1: worktree reappearing mid-delete keeps new files, reappear right after rename restores folder, and interrupted sweep leftover is cleaned on next pass', t => {
  const f = makeSessionTempFixture(t);
  f.makeCopy('darkdepot', 'mono-anchor');
  const copy = f.makeCopy('darkdepot', 'mono-race');
  const tempDir = f.tempCli(copy).stdout.trim();
  fs.writeFileSync(path.join(tempDir, 'a-old.txt'), 'stale\n');
  fs.mkdirSync(path.join(tempDir, 'b-build'), { recursive: true });
  fs.writeFileSync(path.join(tempDir, 'b-build', 'stale.o'), 'old\n');
  fs.rmSync(copy, { recursive: true, force: true });

  // Part A: worktree reappears while sweep is deleting files inside its temp dir -> new session gets a fresh dir and its file survives.
  const outPathFile = path.join(f.scratch, 'recreated-temp-path.txt');
  const reappearDeleteHook = path.join(f.scratch, 'reappear-during-delete.mjs');
  fs.writeFileSync(reappearDeleteHook, `import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const monoDir = ${JSON.stringify(path.join(f.tempRoot, 'mono'))};
const copy = ${JSON.stringify(copy)};
const cli = ${JSON.stringify(SESSION_TEMP_CLI)};
const outPathFile = ${JSON.stringify(outPathFile)};
let fired = false;
const origRm = fs.rmSync;
fs.rmSync = (p, opts) => {
  if (!fired && typeof p === 'string' && p.startsWith(monoDir + path.sep) && path.basename(p) === 'a-old.txt') {
    fired = true;
    fs.mkdirSync(copy, { recursive: true });
    const res = spawnSync(process.execPath, [cli], { cwd: copy, env: process.env, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(res.stderr);
    const freshDir = res.stdout.trim();
    fs.mkdirSync(path.join(freshDir, 'b-build'), { recursive: true });
    fs.writeFileSync(path.join(freshDir, 'b-build', 'new.o'), 'fresh\\n');
    fs.writeFileSync(outPathFile, freshDir);
  }
  return origRm(p, opts);
};
`);
  const rA = spawnSync(process.execPath, ['--import', reappearDeleteHook, QA_CLI, 'copy', '--root', f.root, '--issue', 'RACE-1', '--head', f.head, '--base', f.base, '--source', f.repo], {
    encoding: 'utf8', env: f.baseEnv, cwd: f.repo,
  });
  assert.equal(rA.status, 0, rA.stderr);
  const freshDir = fs.readFileSync(outPathFile, 'utf8').trim();
  assert.equal(fs.readFileSync(path.join(freshDir, 'b-build', 'new.o'), 'utf8'), 'fresh\n', 'file written by recreated worktree during sweep must survive');
  assert.deepEqual(readSessionTempMarker(freshDir), { version: 1, worktree: copy, gitDir: null }, 'marker of recreated worktree folder must stay intact');

  // Part B: worktree reappears right after atomic rename to sweep name -> sweep restores folder back to original path.
  const copyB = f.makeCopy('darkdepot', 'mono-restore');
  const tempDirB = f.tempCli(copyB).stdout.trim();
  fs.writeFileSync(path.join(tempDirB, 'keep.txt'), 'restored\n');
  fs.rmSync(copyB, { recursive: true, force: true });
  const restoreHook = path.join(f.scratch, 'reappear-after-rename.mjs');
  fs.writeFileSync(restoreHook, `import fs from 'node:fs';
const target = ${JSON.stringify(tempDirB)};
const copy = ${JSON.stringify(copyB)};
let fired = false;
const origRename = fs.renameSync;
fs.renameSync = (from, to) => {
  const res = origRename(from, to);
  if (!fired && from === target) {
    fired = true;
    fs.mkdirSync(copy, { recursive: true });
  }
  return res;
};
`);
  const rB = spawnSync(process.execPath, ['--import', restoreHook, QA_CLI, 'copy', '--root', f.root, '--issue', 'RACE-2', '--head', f.head, '--base', f.base, '--source', f.repo], {
    encoding: 'utf8', env: f.baseEnv, cwd: f.repo,
  });
  assert.equal(rB.status, 0, rB.stderr);
  assert.equal(fs.readFileSync(path.join(tempDirB, 'keep.txt'), 'utf8'), 'restored\n', 'folder must be restored if worktree reappeared right after rename');

  // Part C: leftover interrupted sweep folder (.mono-sweep-*) with intact marker is picked up on next sweep.
  const leftover = path.join(f.tempRoot, 'mono', '.mono-sweep-interrupted-test');
  fs.mkdirSync(leftover, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(leftover, SESSION_TEMP_MARKER_FILE), `${JSON.stringify({ version: 1, worktree: path.join(f.worktreesRoot, 'darkdepot', 'mono-already-gone'), gitDir: null })}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(leftover, 'part.bin'), 'leftover');
  const rC = f.cli(['copy', '--root', f.root, '--issue', 'RACE-3', '--head', f.head, '--base', f.base, '--source', f.repo], { env: f.baseEnv, cwd: f.repo });
  assert.equal(rC.status, 0, rC.stderr);
  assert.equal(fs.existsSync(leftover), false, 'interrupted sweep leftover must be removed on next pass');
});

test('MONO-1536 R1-B2: two concurrent first calls for one worktree allocate a single shared temp folder', async t => {
  const f = makeSessionTempFixture(t);
  const copy = f.makeCopy('darkdepot', 'mono-concurrent');
  const monoDir = path.join(f.tempRoot, 'mono');
  const peerOut = path.join(f.scratch, 'peer-dir.txt');

  // Deterministic race: intercept before atomic publish (or after mkdir on legacy code) so Call B runs concurrently for the same worktree.
  const raceHook = path.join(f.scratch, 'concurrent-create-hook.mjs');
  fs.writeFileSync(raceHook, `import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const monoDir = ${JSON.stringify(monoDir)};
const copy = ${JSON.stringify(copy)};
const cli = ${JSON.stringify(SESSION_TEMP_CLI)};
const peerOut = ${JSON.stringify(peerOut)};
let fired = false;
const runPeer = () => {
  fired = true;
  const peer = spawnSync(process.execPath, [cli], { cwd: copy, env: process.env, encoding: 'utf8' });
  if (peer.status !== 0) throw new Error(peer.stderr);
  fs.writeFileSync(peerOut, peer.stdout.trim());
};
const origMkdir = fs.mkdirSync;
fs.mkdirSync = (p, opts) => {
  const res = origMkdir(p, opts);
  if (!fired && typeof p === 'string' && path.dirname(p) === monoDir) runPeer();
  return res;
};
const origRename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (!fired && typeof from === 'string' && path.dirname(from) === monoDir && path.basename(from).startsWith('.mono-create-')) runPeer();
  return origRename(from, to);
};
`);
  const callA = spawnSync(process.execPath, ['--import', raceHook, SESSION_TEMP_CLI], { cwd: copy, env: f.baseEnv, encoding: 'utf8' });
  assert.equal(callA.status, 0, callA.stderr);
  const dirA = callA.stdout.trim();
  const dirB = fs.readFileSync(peerOut, 'utf8').trim();
  assert.equal(dirA, dirB, 'concurrent first calls must return the exact same folder');
  assert.deepEqual(fs.readdirSync(monoDir), ['darkdepot-mono-concurrent'], 'only one folder may exist for the worktree');

  // Also test real parallel child processes on a fresh worktree.
  const copy2 = f.makeCopy('darkdepot', 'mono-parallel');
  const results = await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SESSION_TEMP_CLI], { cwd: copy2, env: f.baseEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(out.trim()) : reject(new Error(err || `exit ${code}`)));
  })));
  assert.equal(new Set(results).size, 1, `parallel first calls must return one folder, got ${JSON.stringify(results)}`);
  assert.equal(results[0], path.join(monoDir, 'darkdepot-mono-parallel'));
});

test('MONO-1536 R1-B3: empty Workbench worktrees folder (no live copies) deletes nothing', t => {
  const f = makeSessionTempFixture(t);
  const copy = f.makeCopy('darkdepot', 'mono-only');
  const tempDir = f.tempCli(copy).stdout.trim();
  fs.writeFileSync(path.join(tempDir, 'keep.txt'), 'safe\n');

  // Remove the only copy while leaving worktrees/ and darkdepot/.removing/ present.
  fs.rmSync(copy, { recursive: true, force: true });
  fs.mkdirSync(path.join(f.worktreesRoot, 'darkdepot', '.removing'), { recursive: true });

  const res = f.cli(['copy', '--root', f.root, '--issue', 'EMPTYWT-1', '--head', f.head, '--base', f.base, '--source', f.repo], { env: f.baseEnv, cwd: f.repo });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(path.join(tempDir, 'keep.txt'), 'utf8'), 'safe\n', 'nothing may be deleted when worktrees root contains no copies');
});

test('MONO-1536 R1-env: ordinary CLI ignores MONO_SESSION_TEMP_ROOT outside node --test', t => {
  const f = makeSessionTempFixture(t);
  const envNoTest = { ...f.baseEnv, MONO_SESSION_TEMP_ROOT: f.tempRoot };
  delete envNoTest.NODE_TEST_CONTEXT;

  assert.notEqual(resolveUserTempRoot({ env: envNoTest }), f.tempRoot, 'resolveUserTempRoot must ignore MONO_SESSION_TEMP_ROOT without NODE_TEST_CONTEXT');

  const cliRes = spawnSync(process.execPath, [SESSION_TEMP_CLI], { cwd: f.repo, env: envNoTest, encoding: 'utf8' });
  assert.equal(cliRes.status, 0, cliRes.stderr);
  const dir = cliRes.stdout.trim();
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  assert.equal(dir.startsWith(f.tempRoot + path.sep), false, 'ordinary CLI must ignore MONO_SESSION_TEMP_ROOT');
  assert.equal(fs.existsSync(path.join(dir, SESSION_TEMP_MARKER_FILE)), false);
});

test('MONO-1536 R1-perf: sweeping six vanished folders takes only one process snapshot per pass', t => {
  const f = makeSessionTempFixture(t);
  f.makeCopy('darkdepot', 'mono-anchor');
  const dirs = [];
  for (let i = 0; i < 6; i++) {
    const copy = f.makeCopy('darkdepot', `mono-vanished-${i}`);
    const dir = f.tempCli(copy).stdout.trim();
    fs.writeFileSync(path.join(dir, 'data.bin'), `payload-${i}`);
    dirs.push(dir);
    fs.rmSync(copy, { recursive: true, force: true });
  }

  const realPs = spawnSync('which', ['ps'], { encoding: 'utf8' }).stdout.trim();
  const wrapBin = path.join(f.scratch, 'count-ps-bin');
  const countFile = path.join(f.scratch, 'ps-count.log');
  fs.mkdirSync(wrapBin, { recursive: true });
  fs.writeFileSync(path.join(wrapBin, 'ps'), `#!/bin/sh
if [ "$1" = "-ww" ]; then echo 1 >> ${JSON.stringify(countFile)}; fi
exec ${JSON.stringify(realPs)} "$@"
`, { mode: 0o755 });

  const res = f.cli(['copy', '--root', f.root, '--issue', 'PERF-1', '--head', f.head, '--base', f.base, '--source', f.repo], {
    env: { ...f.baseEnv, PATH: `${wrapBin}${path.delimiter}${f.baseEnv.PATH}` }, cwd: f.repo,
  });
  assert.equal(res.status, 0, res.stderr);
  for (const dir of dirs) assert.equal(fs.existsSync(dir), false, `${dir} must be removed`);
  const calls = fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  assert.equal(calls, 1, `expected 1 process snapshot for 6 vanished folders, got ${calls}`);
});

test('MONO-1536: failed session temp cleanup logs to cleanup.jsonl, preserves marker last, and does not affect qa.mjs copy', t => {
  const f = makeSessionTempFixture(t);
  f.makeCopy('darkdepot', 'mono-anchor');
  const copy = f.makeCopy('darkdepot', 'mono-fail');
  const tempDir = f.tempCli(copy).stdout.trim();
  fs.writeFileSync(path.join(tempDir, 'artifact.bin'), 'bytes');
  fs.rmSync(copy, { recursive: true, force: true });

  // Inject ENOTEMPTY on child removal during real qa.mjs copy.
  const monoDir = path.join(f.tempRoot, 'mono');
  const hook = path.join(f.scratch, 'enotempty-session-temp.mjs');
  fs.writeFileSync(hook, `import fs from 'node:fs';
import path from 'node:path';
const monoDir = ${JSON.stringify(monoDir)};
const origRm = fs.rmSync;
fs.rmSync = (p, opts) => {
  if (typeof p === 'string' && p.startsWith(monoDir + path.sep) && path.basename(p) === 'artifact.bin') {
    throw Object.assign(new Error('ENOTEMPTY: directory not empty'), { code: 'ENOTEMPTY' });
  }
  return origRm(p, opts);
};
`);
  const failedRes = spawnSync(process.execPath, ['--import', hook, QA_CLI, 'copy', '--root', f.root, '--issue', 'FAIL-1', '--head', f.head, '--base', f.base, '--source', f.repo], {
    encoding: 'utf8', env: f.baseEnv, cwd: f.repo,
  });
  assert.equal(failedRes.status, 0, failedRes.stderr);
  assert.ok(JSON.parse(failedRes.stdout).workspace, 'qa.mjs copy output must remain unchanged on cleanup failure');
  const stagedEntries = fs.readdirSync(monoDir).filter(name => name.startsWith('.mono-sweep-'));
  assert.equal(stagedEntries.length, 1, 'failed removal must leave staged folder with intact marker');
  const stagedDir = path.join(monoDir, stagedEntries[0]);
  assert.deepEqual(readSessionTempMarker(stagedDir), { version: 1, worktree: copy, gitDir: null }, 'marker must survive failed child removal');
  assert.ok(readCleanup(f.root).some(r => r.kind === 'session-temp' && r.path === tempDir && r.action === 'keep' && /ENOTEMPTY/.test(r.reason)));

  // Next qa.mjs copy without the hook removes it completely.
  const retryRes = f.cli(['copy', '--root', f.root, '--issue', 'FAIL-2', '--head', f.head, '--base', f.base, '--source', f.repo], { env: f.baseEnv, cwd: f.repo });
  assert.equal(retryRes.status, 0, retryRes.stderr);
  assert.equal(fs.existsSync(stagedDir), false, 'retry after ENOTEMPTY must remove staged folder because marker survived');
  assert.equal(fs.existsSync(tempDir), false);

  // Invalid MONO_SESSION_TEMP_ROOT logs error to cleanup.jsonl and does not break qa.mjs copy.
  const badRootRes = f.cli(['copy', '--root', f.root, '--issue', 'FAIL-3', '--head', f.head, '--base', f.base, '--source', f.repo], {
    env: { ...f.baseEnv, MONO_SESSION_TEMP_ROOT: path.join(f.scratch, 'does-not-exist') }, cwd: f.repo,
  });
  assert.equal(badRootRes.status, 0, badRootRes.stderr);
  assert.ok(JSON.parse(badRootRes.stdout).workspace);
  assert.ok(readCleanup(f.root).some(r => r.kind === 'session-temp' && r.action === 'keep' && /^error:/.test(r.reason)));
});

test('MONO-1536 R2: git worktree move keeps session temp folder alive until git worktree remove, unreadable gitdir keeps it, and empty scratch dirs without marker are rmdired', t => {
  const f = makeSessionTempFixture(t);
  f.makeCopy('darkdepot', 'mono-anchor');
  const ownerDir = path.join(f.worktreesRoot, 'darkdepot');
  const oldCopy = path.join(ownerDir, 'mono-movable');
  const movedCopy = path.join(ownerDir, 'mono-moved');
  git(f.repo, 'worktree', 'add', '--detach', oldCopy, f.head);
  const realOldCopy = fs.realpathSync(oldCopy);
  const expectedGitDir = fs.realpathSync(git(realOldCopy, 'rev-parse', '--absolute-git-dir'));

  const alloc = f.tempCli(realOldCopy);
  assert.equal(alloc.status, 0, alloc.stderr);
  const tempDir = alloc.stdout.trim();
  const payload = path.join(tempDir, 'live.bin');
  fs.writeFileSync(payload, 'keep-after-move\n');

  // Move worktree via real `git worktree move`.
  git(f.repo, 'worktree', 'move', oldCopy, movedCopy);
  assert.equal(fs.existsSync(realOldCopy), false);
  assert.equal(fs.existsSync(movedCopy), true);

  // Empty scratch dirs without marker should be removed by rmdir; non-empty scratch dir without marker must stay.
  const monoDir = path.join(f.tempRoot, 'mono');
  const emptyCreate = path.join(monoDir, '.mono-create-empty');
  const emptySweep = path.join(monoDir, '.mono-sweep-empty');
  const nonEmptyCreate = path.join(monoDir, '.mono-create-nonempty');
  fs.mkdirSync(emptyCreate, { mode: 0o700 });
  fs.mkdirSync(emptySweep, { mode: 0o700 });
  fs.mkdirSync(nonEmptyCreate, { mode: 0o700 });
  fs.writeFileSync(path.join(nonEmptyCreate, 'keep.txt'), 'nonempty\n');

  // Another task runs qa.mjs copy: moved worktree's temp folder must survive!
  const afterMove = f.cli(['copy', '--root', f.root, '--issue', 'MOVE-1', '--head', f.head, '--base', f.base, '--source', f.repo], { env: f.baseEnv, cwd: f.repo });
  assert.equal(afterMove.status, 0, afterMove.stderr);
  assert.equal(fs.readFileSync(payload, 'utf8'), 'keep-after-move\n', 'session temp folder of moved worktree must survive sweep');
  assert.deepEqual(readSessionTempMarker(tempDir), { version: 1, worktree: realOldCopy, gitDir: expectedGitDir });
  assert.equal(fs.existsSync(emptyCreate), false, 'empty .mono-create-* without marker must be removed');
  assert.equal(fs.existsSync(emptySweep), false, 'empty .mono-sweep-* without marker must be removed');
  assert.equal(fs.readFileSync(path.join(nonEmptyCreate, 'keep.txt'), 'utf8'), 'nonempty\n', 'non-empty .mono-create-* without marker must stay');

  // Read error on gitdir (other than ENOENT) must also keep the temp folder.
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
    const gitdirFile = path.join(expectedGitDir, 'gitdir');
    t.after(() => { try { fs.chmodSync(gitdirFile, 0o644); } catch {} });
    fs.chmodSync(gitdirFile, 0o000);
    const onEacces = f.cli(['copy', '--root', f.root, '--issue', 'MOVE-2', '--head', f.head, '--base', f.base, '--source', f.repo], { env: f.baseEnv, cwd: f.repo });
    assert.equal(onEacces.status, 0, onEacces.stderr);
    assert.equal(fs.readFileSync(payload, 'utf8'), 'keep-after-move\n', 'unreadable gitdir must keep session temp folder');
    fs.chmodSync(gitdirFile, 0o644);
  }

  // Once the moved worktree is removed via real `git worktree remove`, next qa.mjs copy deletes the temp folder.
  git(f.repo, 'worktree', 'remove', '--force', movedCopy);
  const afterRemove = f.cli(['copy', '--root', f.root, '--issue', 'MOVE-3', '--head', f.head, '--base', f.base, '--source', f.repo], { env: f.baseEnv, cwd: f.repo });
  assert.equal(afterRemove.status, 0, afterRemove.stderr);
  assert.equal(fs.existsSync(tempDir), false, 'session temp folder must be removed after git worktree remove');
});

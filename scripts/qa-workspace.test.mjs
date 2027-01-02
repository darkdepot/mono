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

const QA_CLI = path.join(import.meta.dirname, 'orchestrator/qa.mjs');
const BG_ENV = { ...verificationEnvironment(process.env), MONO_HOST: 'cli', MONO_HOUSEKEEP_BACKGROUND: '1' };
const qaCli = (args, { env = BG_ENV, cwd } = {}) => spawnSync(process.execPath, [QA_CLI, ...args], { encoding: 'utf8', env, ...(cwd ? { cwd } : {}) });
const git = (cwd, ...args) => { const r = spawnSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@e.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const readCleanup = root => { const f = path.join(root, 'cleanup.jsonl'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []; };

function makeFixture(t, { mode = 'ship', conflict = false, extraCommits = false } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-ws-test-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const stateRoot = path.join(scratch, '.mono'), root = path.join(stateRoot, 'orchestrator', 'demo'), repo = path.join(scratch, 'repo'), home = path.join(scratch, 'test-home');
  fs.mkdirSync(root, { recursive: true }); fs.mkdirSync(repo, { recursive: true }); fs.mkdirSync(home, { recursive: true });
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
  const env = { ...BG_ENV, HOME: home };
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

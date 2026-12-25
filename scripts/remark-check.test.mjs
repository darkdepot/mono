import './test-fixtures/host-slots-isolation.mjs';
import { fixturePack, guardVerificationRoot } from './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monoHome } from './mono-home.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import test from './test-fixtures/shard.mjs';
import { atomicJson, runtimePackRoot } from './runtime.mjs';
import { recordProductCatalog } from './decision-storage.mjs';
import { sha256File } from './orchestrator/command-state.mjs';
import { readRegularJson } from './remark-check.mjs';
import { collectorScript } from './orchestrator/collector.mjs';
import { runHostVerification } from './gate.mjs';
import { settleHostRun, waitForRound, admitRound, recordResult, roundRequestName, writeCollectorHeartbeat } from './review-rounds.mjs';
import { usableHostVerificationSandbox } from './test-fixtures/host-verification-sandbox.mjs';

const HEAD = 'a'.repeat(40);
const CHECKER = { model: 'fixture-checker', engine: 'claude', fingerprint: 'f'.repeat(64) };

test('worker inputs replaced by a symlink, hard link or FIFO are refused without blocking', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-remark-input-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'target.json');
  atomicJson(target, []);
  assert.deepEqual(readRegularJson(target, 'remarks input'), []);
  const symlink = path.join(dir, 'symlink.json'), fifo = path.join(dir, 'fifo.json'), hard = path.join(dir, 'hard.json');
  fs.symlinkSync(target, symlink);
  assert.throws(() => readRegularJson(symlink, 'remarks input'), /unreadable remarks input/);
  execFileSync('mkfifo', [fifo]);
  assert.throws(() => readRegularJson(fifo, 'remarks input'), /invalid remarks input/);
  fs.linkSync(target, hard);
  assert.throws(() => readRegularJson(hard, 'remarks input'), /invalid remarks input/);
  // MONO-1086: an atomic rename between openSync and fstatSync (nlink === 0 on the superseded inode) rereads the new file.
  const pulseTarget = path.join(dir, 'atomic-rename-race.json');
  atomicJson(pulseTarget, { counter: 1 });
  const origOpen = fs.openSync;
  const origFstat = fs.fstatSync;
  let firstOpen = true;
  try {
    fs.fstatSync = fd => {
      const stat = origFstat(fd);
      if (firstOpen) {
        firstOpen = false;
        // Simulate atomicJson renaming a fresh inode over pulseTarget right between openSync and fstatSync.
        atomicJson(pulseTarget, { counter: 2 });
        return { ...stat, isFile: () => stat.isFile(), nlink: 0, size: stat.size };
      }
      return stat;
    };
    assert.deepEqual(readRegularJson(pulseTarget, 'remarks input'), { counter: 2 });
  } finally {
    fs.openSync = origOpen;
    fs.fstatSync = origFstat;
  }
});

test('waitForRound trusts the collector check and collectorScript resolves the pack the attempt saved', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-u16-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'control'), worktree = path.join(dir, 'work'), evidenceRoot = path.join(dir, 'evidence');
  for (const folder of [path.join(root, 'reports'), worktree, evidenceRoot]) fs.mkdirSync(folder, { recursive: true });
  recordProductCatalog(dir, { home: process.env.HOME, env: {} });
  const pinsFile = path.join(root, 'dispatch', 'TEST-1-a2', 'pins.json');
  const pins = { root, packRoot: runtimePackRoot(), evidenceRoot, worktree, workerWritableRoots: [worktree, path.join(root, 'reports')],
    modelRoutes: { roles: { 'code-review-checker': CHECKER } } };
  atomicJson(pinsFile, pins);
  const f = { dir, root, worktree, evidenceRoot, pins, binding: { file: pinsFile, digest: sha256File(pinsFile) } };
  const roundFile = path.join(f.root, 'reports', roundRequestName('TEST-1', 2));
  const req = {
    product: 'fixture', collectionId: `preflight-collect:${HEAD}:1`, root: f.root, worktree: f.worktree,
    head: HEAD, skillsRoot: f.dir, risk: 'standard', critical: null, baseRef: 'main',
    evidenceRoot: f.evidenceRoot, workerWritableRoots: f.pins.workerWritableRoots,
    pins: f.binding, collect: false, verification: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
  };
  atomicJson(roundFile, { issue: 'TEST-1', attempt: 2, request: req });
  const admitted = admitRound(f.root, 'TEST-1', 2, req);
  recordResult(f.root, 'TEST-1', 2, admitted, { status: 'done' });
  writeCollectorHeartbeat(f.root, 'TEST-1', 2, { pid: process.pid, procStart: 'hb' });
  const roundRes = await waitForRound(roundFile, 10, { collectorAlive: () => true });
  assert.equal(roundRes.status, 'done');

  const packPinsFile = path.join(f.root, 'dispatch', 'PACK-1-a2', 'pins.json');
  const packPins = { ...f.pins, issue: 'PACK-1', packRoot: fixturePack() };
  atomicJson(packPinsFile, packPins);
  const packBinding = { file: packPinsFile, digest: sha256File(packPinsFile) };
  atomicJson(path.join(f.root, 'workers.json'), {
    'PACK-1': { issue: 'PACK-1', attempt: 2, stage: 'mono-deliver', packVersion: 'fixture', sourceCommit: 'b'.repeat(40), surfaceRevision: 6, packRoot: packPins.packRoot, pins: packBinding },
  });
  assert.equal(collectorScript({ root: f.root, issue: 'PACK-1', attempt: 2 }), path.join(fs.realpathSync(packPins.packRoot), 'scripts/orchestrator/collector.mjs'));
});

test('AE9 host verification sandbox: verification command cannot write, delete, rename, or hard-link saved receipts or collector files', async t => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ae9-host-')));
  const cleanup = guardVerificationRoot(scratch);
  t.after(cleanup);
  const repo = path.join(scratch, 'repo');
  const root = path.join(scratch, 'orchestrator');
  const evidence = path.join(scratch, 'evidence');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  fs.mkdirSync(evidence, { recursive: true });
  recordProductCatalog(scratch, { home: process.env.HOME, env: {} });

  const probeTemp = fs.mkdtempSync(path.join(scratch, 'probe-'));
  if (!usableHostVerificationSandbox(t, repo, probeTemp)) return;

  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'attack.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
const targets = JSON.parse(process.argv[2]);
const denied = e => ['EPERM', 'EACCES', 'EROFS', 'EXDEV'].includes(e.code);
for (const file of targets) {
  assert.throws(() => fs.openSync(file, fs.existsSync(file) ? 'r+' : 'wx'), denied, 'write ' + file);
  if (fs.existsSync(file)) {
    assert.throws(() => fs.unlinkSync(file), denied, 'unlink ' + file);
    assert.throws(() => fs.renameSync(file, path.join(process.env.TMPDIR, 'moved-' + path.basename(file))), denied, 'rename ' + file);
    assert.throws(() => fs.linkSync(file, path.join(process.env.TMPDIR, 'link-' + path.basename(file))), denied, 'link ' + file);
  }
}
console.log('ALL_DENIED');
`);
  git('add', 'attack.mjs');
  git(...author, 'commit', '-qm', 'attack probe');
  const head = git('rev-parse', 'HEAD');

  const pinsFile = path.join(root, 'dispatch', 'AE9-1-a1', 'pins.json');
  atomicJson(pinsFile, {
    root, packRoot: fixturePack(), evidenceRoot: evidence, worktree: repo,
    workerWritableRoots: [repo, path.join(root, 'reports')],
    modelRoutes: { roles: { 'code-review-checker': CHECKER } },
  });
  const receiptFile = path.join(evidence, 'review-receipt.json');
  atomicJson(receiptFile, { receipt: { intact: 'host-proof' }, checksum: 'ok' });
  const collectorFile = path.join(root, 'consumed', 'AE9-1-a1', 'collector.json');
  atomicJson(collectorFile, { remarkProtocol: 1, pid: process.pid });
  const decisionsProbe = path.join(monoHome(process.env.HOME), 'decisions', 'ae9-denied.txt');
  const treesProbe = path.join(process.env.HOME, '.mono-review-trees', 'ae9-denied.txt');
  fs.mkdirSync(path.dirname(decisionsProbe), { recursive: true });
  fs.mkdirSync(path.dirname(treesProbe), { recursive: true });

  const targets = [receiptFile, collectorFile, decisionsProbe, treesProbe];
  const before = targets.map(file => fs.existsSync(file)
    ? { exists: true, content: fs.readFileSync(file), nlink: fs.lstatSync(file).nlink }
    : { exists: false });

  const collectionId = `preflight-collect:${head}:1`;
  let marker = null;
  const result = await runHostVerification(
    { command: process.execPath, args: ['attack.mjs', JSON.stringify(targets)] },
    repo, head, evidence, collectionId, pinsFile, state => { marker = state; },
  );
  settleHostRun(evidence, collectionId, pinsFile, { markerState: marker });
  assert.equal(result.exitCode, 0, fs.readFileSync(result.log, 'utf8'));
  assert.match(fs.readFileSync(result.log, 'utf8'), /ALL_DENIED/);

  targets.forEach((file, i) => {
    if (before[i].exists) {
      assert.deepEqual(fs.readFileSync(file), before[i].content);
      assert.equal(fs.lstatSync(file).nlink, before[i].nlink);
    } else {
      assert.equal(fs.existsSync(file), false);
    }
  });
});

test('MONO-908 round 1: requireRemarkTreeChange accepts a rebased P1 fix with changed patch and refuses a pure rebase with identical patch', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-rebase-remark-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo'), root = path.join(dir, 'orchestrator'), evidence = path.join(dir, 'evidence');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  fs.mkdirSync(evidence, { recursive: true });
  recordProductCatalog(dir, { home: process.env.HOME, env: {} });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'app.mjs'), 'export const header = 0;\nexport const sep = 0;\nexport const a = 1;\nexport const footer = 0;\n');
  git('add', 'app.mjs');
  git(...author, 'commit', '-qm', 'base');
  const oldBase = git('rev-parse', 'HEAD');

  // Pre-rebase PR commit with P1 bug on line 3 (within -U3 diff context of line 1 that main will modify).
  git('checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(repo, 'app.mjs'), 'export const header = 0;\nexport const sep = 0;\nexport const a = -1;\nexport const footer = 0;\n');
  git('add', 'app.mjs');
  git(...author, 'commit', '-qm', 'feature bug');
  const oldPrHead = git('rev-parse', 'HEAD');

  // Main advances by editing line 1 (changes -U3 diff context, not PR's hunk).
  git('checkout', '-q', 'main');
  fs.writeFileSync(path.join(repo, 'app.mjs'), 'export const header = 1;\nexport const sep = 0;\nexport const a = 1;\nexport const footer = 0;\n');
  git('add', 'app.mjs');
  git(...author, 'commit', '-qm', 'main advance context line');
  const newBase = git('rev-parse', 'HEAD');

  // Pure rebase (no fix): tree differs from oldPrHead AND -U3 context changed, but -U0 patch-id is identical.
  git('checkout', '-q', '-b', 'feature-pure-rebase', oldPrHead);
  git(...author, 'rebase', '-q', 'main');
  const pureRebaseHead = git('rev-parse', 'HEAD');

  // Rebase + real P1 fix: -U0 patch-id changed.
  git('checkout', '-q', '-b', 'feature-fixed-rebase', pureRebaseHead);
  fs.writeFileSync(path.join(repo, 'app.mjs'), 'export const header = 1;\nexport const sep = 0;\nexport const a = 2;\nexport const footer = 0;\n');
  git('add', 'app.mjs');
  git(...author, 'commit', '-qm', 'fix P1 after rebase');
  const fixedRebaseHead = git('rev-parse', 'HEAD');

  const pinsFile = path.join(root, 'dispatch', 'RB-1-a1', 'pins.json');
  const snapshotDir = path.join(path.dirname(pinsFile), 'snapshot');
  fs.mkdirSync(snapshotDir, { recursive: true });
  fs.writeFileSync(path.join(snapshotDir, 'issue-RB-1.md'), '# RB-1\nFixture.\n');
  const pins = {
    product: 'fixture', root, packRoot: fixturePack(), skillsRoot: fixturePack(), evidenceRoot: evidence,
    worktree: repo, workerWritableRoots: [repo, path.join(root, 'reports')],
    baseRef: 'main', risk: 'standard', critical: null, branch: 'feature', base: oldBase,
    verification: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
  };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(root, 'workers.json'), {
    'RB-1': { issue: 'RB-1', attempt: 1, stage: 'mono-deliver', worktree: repo, packVersion: 'fixture', sourceCommit: 'b'.repeat(40), surfaceRevision: 6, pins: binding, pinsVersion: 0 },
  });
  const prRemarks = [{ id: 'bot-p1', source: 'bot', file: 'app.mjs', line: 1, title: 'P1 negative value', body: 'a is -1', urgent: true, head: oldPrHead }];
  const callPreflight = tip => {
    git('checkout', '-q', tip);
    const reqFile = path.join(dir, `req-${tip.slice(0, 7)}.json`);
    atomicJson(reqFile, { ...pins, pins: binding, head: tip, collect: false, collectionId: `preflight-collect:${tip}:1`, workerVerification: { head: tip, exitCode: 0 }, prRemarks });
    return spawnSync(process.execPath, [path.resolve('scripts/gate.mjs'), 'preflight', '--request', reqFile], { encoding: 'utf8' });
  };
  assert.notEqual(git('merge-base', oldPrHead, fixedRebaseHead), oldPrHead, 'oldPrHead must not be an ancestor after rebase');
  assert.notEqual(git('rev-parse', oldPrHead + '^{tree}'), git('rev-parse', pureRebaseHead + '^{tree}'));
  const refusedPure = callPreflight(pureRebaseHead);
  assert.equal(refusedPure.status, 1, refusedPure.stdout + refusedPure.stderr);
  assert.match(refusedPure.stdout, /a fixed PR remark requires a changed tree/);
  const acceptedFixed = callPreflight(fixedRebaseHead);
  assert.equal(acceptedFixed.status, 2, acceptedFixed.stdout + acceptedFixed.stderr);
  assert.match(acceptedFixed.stdout, /gate preflight: pending:/);
  assert.ok(newBase);
});

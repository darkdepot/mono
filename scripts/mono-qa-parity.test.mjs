import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { findBlood, REPO_ROOT } from './mono-parity.mjs';
import * as qaGate from './qa-gate.mjs';
import { addRemarks, applyRemarkOutcomes, polishRemarks, readRemarks, remarksFile } from './qa-remarks.mjs';
import { withTaskMutex } from './qa-mutex.mjs';

const FIXTURE_FILE = path.join(REPO_ROOT, 'scripts/test-fixtures/qa-gate-parity.json');
const QA_CLI = path.join(REPO_ROOT, 'scripts/orchestrator/qa.mjs');

let tempBinDir = null;
function resolveExactBin() {
  if (process.env.MONO_BIN) {
    const bin = path.resolve(process.env.MONO_BIN);
    assert.ok(fs.existsSync(bin), `MONO_BIN does not exist: ${bin}`);
    return { bin, skipReason: null };
  }
  const blood = findBlood();
  if (!blood) {
    const requireNative = Boolean(
      (process.env.CI && process.env.CI !== '0' && process.env.CI !== 'false') ||
      process.env.MONO_REQUIRE_NATIVE_PARITY === '1',
    );
    if (requireNative) {
      throw new Error('live native parity cannot be skipped when MONO_REQUIRE_NATIVE_PARITY=1 or in CI: MONO_BIN is unset and blood compiler is unavailable');
    }
    return { bin: null, skipReason: 'MONO_BIN is unset and blood compiler is unavailable; live native QA parity skipped' };
  }
  tempBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-parity-bin-'));
  const built = path.join(tempBinDir, 'mono');
  const buildRes = spawnSync(blood, ['build', 'mono_cli.main', '-o', built], {
    cwd: path.join(REPO_ROOT, 'native'),
    encoding: 'utf8',
  });
  assert.equal(buildRes.status, 0, `blood build mono_cli.main failed:\n${buildRes.stdout}\n${buildRes.stderr}`);
  return { bin: built, skipReason: null };
}

const nativeEnv = resolveExactBin();
after(() => { if (tempBinDir) fs.rmSync(tempBinDir, { recursive: true, force: true }); });

function runMono(args, { env = process.env } = {}) {
  return spawnSync(nativeEnv.bin, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...env, MONO_PACK_ROOT: REPO_ROOT, MONO_HOST: 'cli' },
  });
}

function configForKind(recipeCfg, kind) {
  if (kind === 'recipe') return recipeCfg;
  if (kind === 'beforeMergeFalse') return { ...recipeCfg, qa: { ...recipeCfg.qa, beforeMerge: false } };
  if (kind === 'enabledFalse') return { ...recipeCfg, qa: { ...recipeCfg.qa, enabled: false } };
  if (kind === 'noRecipe') return { projectName: 'No Recipe' };
  if (kind === 'noRecipeEnabled') return { projectName: 'No Recipe', qa: { enabled: true } };
  throw new Error(`unknown configKind ${kind}`);
}

test('shared qa-gate-parity.json fixture matches JS qa-gate and qa-remarks', (t) => {
  const fix = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-js-fix-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const c of fix.parseRisk) {
    if (c.error) assert.throws(() => qaGate.parseRisk(c.value), err => err.message === c.error);
    else assert.equal(qaGate.parseRisk(c.value), c.expected);
  }
  for (const c of fix.stricterRisk) {
    assert.equal(qaGate.stricterRisk(...c.values), c.expected);
  }
  for (const c of fix.testerMode) {
    const cfg = configForKind(fix.recipeConfig, c.configKind);
    assert.equal(qaGate.testerMode(cfg, { root, issue: fix.issue, risk: c.risk, release: c.release }), c.expected, c.name);
  }
  for (const c of fix.deliveryState) {
    const cfg = configForKind(fix.recipeConfig, c.configKind);
    const st = qaGate.qaDeliveryState({ root, config: cfg, issue: fix.issue, head: fix.head, risk: c.risk, qa: c.qa ?? undefined });
    assert.equal(st.state, c.expectedState, c.name);
    assert.equal(st.reason, c.expectedReason, c.name);
    if (c.expectedKind) assert.equal(st.kind, c.expectedKind, c.name);
    if (c.expectedSetup) assert.equal(st.setup, c.expectedSetup, c.name);
  }
  for (const url of fix.badReportUrls) {
    const st = qaGate.qaDeliveryState({
      root, config: fix.recipeConfig, issue: fix.issue, head: fix.head, risk: 'risky',
      qa: { verdict: 'passed', head: fix.head, report: url },
    });
    assert.equal(st.state, 'failed', url);
    assert.match(st.reason, /ссылка на комментарий отчёта QA в Linear/);
  }

  // Legacy reports + corrupt gate.json
  const legacyDir = path.join(root, 'qa', fix.issue, fix.head);
  fs.mkdirSync(legacyDir, { recursive: true });
  const taskRep = path.join(legacyDir, 'task-report.json');
  const writeLegacy = cert => fs.writeFileSync(taskRep, JSON.stringify({ certificate: `mono-qa certificate\n${JSON.stringify(cert)}` }));
  writeLegacy({ scope: 'task', issue: fix.issue, head: fix.head, mode: 'ship', recipeSource: 'config', gateEligible: true, verdict: 'passed' });
  assert.equal(qaGate.qaDeliveryState({ root, config: fix.recipeConfig, issue: fix.issue, head: fix.head, risk: 'risky' }).state, 'waiting');
  const legOk = qaGate.requireQaPassed({ root, config: fix.recipeConfig, issue: fix.issue, head: fix.head, risk: 'risky', allowLegacy: true });
  assert.equal(legOk.state, 'passed');
  assert.equal(legOk.legacy, true);
  // Missing issue field remains compatible
  writeLegacy({ scope: 'task', head: fix.head, mode: 'ship', recipeSource: 'config', gateEligible: true, verdict: 'passed' });
  assert.equal(qaGate.requireQaPassed({ root, config: fix.recipeConfig, issue: fix.issue, head: fix.head, risk: 'risky', allowLegacy: true }).state, 'passed');
  for (const cert of fix.legacyBadCerts) {
    writeLegacy(cert);
    assert.equal(qaGate.qaDeliveryState({ root, config: fix.recipeConfig, issue: fix.issue, head: fix.head, risk: 'risky', allowLegacy: true }).state, 'failed');
  }
  fs.writeFileSync(path.join(legacyDir, 'gate.json'), '{broken-json');
  const corruptSt = qaGate.qaDeliveryState({ root, config: fix.recipeConfig, issue: fix.issue, head: fix.head, risk: 'risky' });
  assert.equal(corruptSt.state, 'failed');
  assert.match(corruptSt.reason, /gate\.json unreadable/);

  // polishRemarks fixture
  const pf = fix.polishRemarksFixture;
  const pfDir = path.join(root, 'qa', pf.issue, pf.head);
  fs.mkdirSync(pfDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'qa', pf.issue, 'remarks.json'), JSON.stringify(pf.ledger));
  fs.writeFileSync(path.join(pfDir, 'gate.json'), JSON.stringify(pf.gate));
  assert.deepEqual(polishRemarks(root, [{ issue: pf.issue, head: pf.head }]).map(r => r.id), pf.expectedIds);
  assert.deepEqual(polishRemarks(root, [{ issue: pf.issue, head: pf.head }], { noiseOnly: true }).map(r => r.id), pf.expectedNoiseIds);

  // closePolish removed from qa-gate.mjs; polish-remarks & close-polish removed from qa.mjs
  assert.equal('closePolish' in qaGate, false, 'closePolish must be removed from qa-gate.mjs');
  for (const cmd of ['polish-remarks', 'close-polish']) {
    const res = spawnSync(process.execPath, [QA_CLI, cmd, '--root', root], { encoding: 'utf8', env: { ...process.env, MONO_HOST: 'cli' } });
    assert.notEqual(res.status, 0, `qa.mjs ${cmd} must be removed`);
  }
});

test('cross-version compatibility, unknown key preservation, and close-polish exit codes 0/1/2', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const fix = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-cross-'));
  const tempHome = path.join(root, 'home');
  fs.mkdirSync(tempHome, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const src = 'SRC-1';
  const polish = 'POL-1';
  const head = fix.head;
  const otherHead = fix.otherHead;
  const ev = path.join(root, 'shot.png');
  fs.writeFileSync(ev, 'png-bytes');

  // 1. Old JS writes remarks.json + unknown top-level key; new Blood polish-remarks reads identically to JS
  addRemarks(root, src, head, [
    { id: 'SC-L1', source: 'screen-check', item: 'L1', kind: 'look', expected: 'a', actual: 'b', evidence: [ev] },
    { id: 'SC-L2', source: 'screen-check', item: 'L2', kind: 'font-1px', expected: '16px', actual: '15px', evidence: [ev] },
  ]);
  const rf = remarksFile(root, src);
  const withExtra = { ...JSON.parse(fs.readFileSync(rf, 'utf8')), unknownTop: { v: 1 } };
  fs.writeFileSync(rf, JSON.stringify(withExtra, null, 2) + '\n');

  const sourcesFile = path.join(root, 'sources.json');
  fs.writeFileSync(sourcesFile, JSON.stringify([{ issue: src, head }]));
  const envBase = { ...process.env, HOME: tempHome };

  const natAll = runMono(['qa', 'polish-remarks', '--root', root, '--sources', sourcesFile], { env: envBase });
  assert.equal(natAll.status, 0, natAll.stderr);
  assert.deepEqual(JSON.parse(natAll.stdout).remarks, polishRemarks(root, [{ issue: src, head }]));

  const natNoise = runMono(['qa', 'polish-remarks', '--root', root, '--sources', sourcesFile, '--noise-only', 'true'], { env: envBase });
  assert.equal(natNoise.status, 0, natNoise.stderr);
  assert.deepEqual(JSON.parse(natNoise.stdout).remarks, polishRemarks(root, [{ issue: src, head }], { noiseOnly: true }));

  // 2. New Blood close-polish closes SC-L1, writes gate.json, preserves unknownTop; old JS reads updated ledger and appends SC-L3
  const cfgPath = path.join(root, 'mono.config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(fix.recipeConfig));
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const writeGh = sha => {
    fs.writeFileSync(path.join(binDir, 'gh'), `#!/bin/sh\necho '{"sha":"${sha}"}'\n`);
    fs.chmodSync(path.join(binDir, 'gh'), 0o755);
  };
  const envWithGh = { ...envBase, PATH: `${binDir}${path.delimiter}${process.env.PATH}` };
  const polishQa = { verdict: 'passed', head, report: `https://linear.app/example/issue/${polish}#comment-1` };

  // Exit 2 on stale main
  writeGh(otherHead);
  const staleRes = runMono(['qa', 'close-polish', '--root', root, '--config', cfgPath, '--repo', 'example/app', '--issue', polish, '--head', head, '--qa', JSON.stringify(polishQa)], { env: envWithGh });
  assert.equal(staleRes.status, 2, staleRes.stderr);
  assert.equal(JSON.parse(staleRes.stdout).state, 'waiting');

  // Exit 2 when gh exits 0 with JSON missing sha (must wait, never close)
  fs.writeFileSync(path.join(binDir, 'gh'), '#!/bin/sh\necho \'{}\'\n');
  fs.chmodSync(path.join(binDir, 'gh'), 0o755);
  const noShaRes = runMono(['qa', 'close-polish', '--root', root, '--config', cfgPath, '--repo', 'example/app', '--issue', polish, '--head', head, '--qa', JSON.stringify(polishQa)], { env: envWithGh });
  assert.equal(noShaRes.status, 2, noShaRes.stderr);
  assert.equal(JSON.parse(noShaRes.stdout).state, 'waiting');
  assert.match(JSON.parse(noShaRes.stdout).reason, /уже на undefined/);

  // Exit 1 with duplicate argument when a flag is repeated
  const dupRes = runMono(['qa', 'polish-remarks', '--root', root, '--root', root, '--sources', sourcesFile], { env: envBase });
  assert.equal(dupRes.status, 1);
  assert.match(dupRes.stderr, /duplicate argument --root/);

  // Exit 2 on missing --qa
  writeGh(head);
  const noQaRes = runMono(['qa', 'close-polish', '--root', root, '--config', cfgPath, '--repo', 'example/app', '--issue', polish, '--head', head], { env: envWithGh });
  assert.equal(noQaRes.status, 2, noQaRes.stderr);
  assert.equal(JSON.parse(noQaRes.stdout).state, 'waiting');

  // Exit 1 on corrupt gate.json (never treated as missing!)
  const gatePath = path.join(root, 'qa', polish, head, 'gate.json');
  fs.mkdirSync(path.dirname(gatePath), { recursive: true });
  fs.writeFileSync(gatePath, '{corrupt');
  const corruptRes = runMono(['qa', 'close-polish', '--root', root, '--config', cfgPath, '--repo', 'example/app', '--issue', polish, '--head', head, '--qa', JSON.stringify(polishQa)], { env: envWithGh });
  assert.equal(corruptRes.status, 1, corruptRes.stderr);
  assert.equal(JSON.parse(corruptRes.stdout).state, 'blocked');
  assert.match(JSON.parse(corruptRes.stdout).reason, /gate\.json unreadable/);
  fs.unlinkSync(gatePath);

  // Exit 0 on valid close-polish
  const okRes = runMono([
    'qa', 'close-polish', '--root', root, '--config', cfgPath, '--repo', 'example/app', '--issue', polish, '--head', head,
    '--qa', JSON.stringify(polishQa), '--remarks', JSON.stringify([{ id: `${src}:SC-L1`, outcome: 'closed', evidence: [ev] }]),
  ], { env: envWithGh });
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.deepEqual(JSON.parse(okRes.stdout).closedRemarks, [`${src}:SC-L1`]);
  assert.deepEqual(JSON.parse(fs.readFileSync(rf, 'utf8')).unknownTop, { v: 1 }, 'unknown top-level key preserved');

  // Old JS reads Blood-written remarks.json & gate.json and appends SC-L3; new Blood sees SC-L2 and SC-L3
  assert.deepEqual(polishRemarks(root, [{ issue: src, head }]).map(r => r.id), [`${src}:SC-L2`]);
  addRemarks(root, src, head, [{ id: 'SC-L3', source: 'qa', item: 'L3', evidence: [ev] }]);
  const afterAppend = runMono(['qa', 'polish-remarks', '--root', root, '--sources', sourcesFile], { env: envBase });
  assert.equal(afterAppend.status, 0, afterAppend.stderr);
  assert.deepEqual(JSON.parse(afterAppend.stdout).remarks.map(r => r.id), [`${src}:SC-L2`, `${src}:SC-L3`]);
});

test('kill -9 of live mono binary holding SQLite task mutex immediately releases lock for Node', async (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const fix = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-kill9-'));
  const tempHome = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(tempHome, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfgPath = path.join(root, 'mono.config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(fix.recipeConfig));
  const readyFile = path.join(root, 'gh-ready');
  const ghPidFile = path.join(root, 'gh-pid');
  // Stub `gh` runs inside mono's `with_task_mutex(root, issue)`! While it sleeps, `mono` holds the SQLite BEGIN IMMEDIATE lock.
  fs.writeFileSync(path.join(binDir, 'gh'), `#!/bin/sh\necho "$$" > "${ghPidFile}"\necho ready > "${readyFile}"\nsleep 30\n`);
  fs.chmodSync(path.join(binDir, 'gh'), 0o755);

  const issue = 'KILL-9';
  const child = spawn(nativeEnv.bin, [
    'qa', 'close-polish', '--root', root, '--config', cfgPath, '--repo', 'example/app',
    '--issue', issue, '--head', fix.head,
    '--qa', JSON.stringify({ verdict: 'passed', head: fix.head, report: `https://linear.app/example/issue/${issue}#comment-1` }),
  ], {
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: tempHome, MONO_PACK_ROOT: REPO_ROOT, MONO_HOST: 'cli', PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
    stdio: 'ignore',
  });

  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(readyFile) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(fs.existsSync(readyFile), true, 'mono did not reach gh stub under task mutex');

  // While mono holds the SQLite mutex, Node MUST fail with QA_MUTEX_BUSY.
  assert.throws(
    () => withTaskMutex(root, issue, () => 'stolen', { busyMs: 120 }),
    err => err.code === 'QA_MUTEX_BUSY',
    'Node must see QA_MUTEX_BUSY while live mono holds SQLite lock',
  );

  // SIGKILL mono (and stop stub gh child) -> OS releases SQLite lock immediately.
  child.kill('SIGKILL');
  await new Promise(r => child.once('exit', r));
  if (fs.existsSync(ghPidFile)) {
    const ghPid = Number(fs.readFileSync(ghPidFile, 'utf8').trim());
    if (Number.isInteger(ghPid) && ghPid > 0) {
      try { process.kill(ghPid, 'SIGKILL'); } catch {}
    }
  }

  // Node acquires immediately without waiting for timeout.
  const acquired = withTaskMutex(root, issue, () => 'ok', { busyMs: 5000 });
  assert.equal(acquired, 'ok');
});

test('concurrent racing writes between mono qa close-polish and Node addRemarks lose zero records', async (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const fix = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-race-'));
  const tempHome = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(tempHome, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const src = 'SRC-9';
  const polish = 'POL-9';
  const head = fix.head;
  const ev = path.join(root, 'shot.png');
  fs.writeFileSync(ev, 'png-bytes');
  addRemarks(root, src, head, [
    { id: 'R0', source: 'qa', item: 'I0', evidence: [ev] },
    { id: 'R1', source: 'qa', item: 'I1', evidence: [ev] },
    { id: 'R2', source: 'qa', item: 'I2', evidence: [ev] },
  ]);

  const cfgPath = path.join(root, 'mono.config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(fix.recipeConfig));
  fs.writeFileSync(path.join(binDir, 'gh'), `#!/bin/sh\necho '{"sha":"${head}"}'\n`);
  fs.chmodSync(path.join(binDir, 'gh'), 0o755);

  const monoProc = spawn(nativeEnv.bin, [
    'qa', 'close-polish', '--root', root, '--config', cfgPath, '--repo', 'example/app',
    '--issue', polish, '--head', head,
    '--qa', JSON.stringify({ verdict: 'passed', head, report: `https://linear.app/example/issue/${polish}#comment-1` }),
    '--remarks', JSON.stringify([
      { id: `${src}:R0`, outcome: 'closed', evidence: [ev] },
      { id: `${src}:R1`, outcome: 'closed', evidence: [ev] },
    ]),
  ], {
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: tempHome, MONO_PACK_ROOT: REPO_ROOT, MONO_HOST: 'cli', PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  monoProc.stdout.on('data', d => { stdout += d; });
  monoProc.stderr.on('data', d => { stderr += d; });
  const monoDone = new Promise(resolve => monoProc.once('exit', code => resolve(code)));

  // Simultaneously hammer the same task ledger from Node.
  for (let i = 0; i < 6; i++) {
    addRemarks(root, src, head, [{ id: `JS-${i}`, source: 'qa', item: `N${i}`, evidence: [ev] }]);
  }

  const exitCode = await monoDone;
  assert.equal(exitCode, 0, `mono qa close-polish failed: ${stderr}`);
  assert.equal(JSON.parse(stdout).state, 'closed');

  const finalRows = readRemarks(root, src);
  assert.equal(finalRows.length, 9, 'all 3 initial + 6 JS remarks must survive concurrent close-polish');
  assert.equal(finalRows.find(r => r.id === 'R0').outcome, 'closed');
  assert.equal(finalRows.find(r => r.id === 'R1').outcome, 'closed');
  assert.equal(finalRows.find(r => r.id === 'R2').outcome, 'open');
  for (let i = 0; i < 6; i++) {
    assert.equal(finalRows.find(r => r.id === `JS-${i}`)?.outcome, 'open', `JS-${i} lost`);
  }
});

test('dual-version parity for host-mutex.db symlinks and corrupted remarks/lists history', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const fix = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-r2-'));
  const tempHome = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  const targetsDir = path.join(root, 'db-targets');
  fs.mkdirSync(tempHome, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(targetsDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const head = fix.head;
  const otherHead = fix.otherHead;
  const cfgPath = path.join(root, 'mono.config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(fix.recipeConfig));
  fs.writeFileSync(path.join(binDir, 'gh'), `#!/bin/sh\necho '{"sha":"${head}"}'\n`);
  fs.chmodSync(path.join(binDir, 'gh'), 0o755);
  const envBase = { ...process.env, HOME: tempHome };
  const envWithGh = { ...envBase, PATH: `${binDir}${path.delimiter}${process.env.PATH}` };

  // 1. host-mutex.db symlinks (absolute/relative, empty file, populated SQLite DB, dangling target): both JS and Blood succeed
  const absEmpty = path.join(targetsDir, 'abs-empty.db');
  const relEmpty = path.join(targetsDir, 'rel-empty.db');
  const seededDb = path.join(targetsDir, 'seeded.db');
  const absDangling = path.join(targetsDir, 'abs-dangling.db');
  const relDangling = path.join(targetsDir, 'rel-dangling.db');
  fs.writeFileSync(absEmpty, '');
  fs.writeFileSync(relEmpty, '');
  // Populate seeded.db with a real Node SQLite mutex first
  fs.mkdirSync(path.join(root, 'qa', 'SEED-1'), { recursive: true });
  fs.symlinkSync(seededDb, path.join(root, 'qa', 'SEED-1', 'host-mutex.db'));
  assert.equal(withTaskMutex(root, 'SEED-1', () => 'ok'), 'ok');
  assert.ok(fs.existsSync(seededDb));

  const symlinkCases = [
    ['SYM-1', absEmpty],
    ['SYM-2', '../../db-targets/rel-empty.db'],
    ['SYM-3', seededDb],
    ['SYM-4', absDangling],
    ['SYM-5', '../../db-targets/rel-dangling.db'],
  ];
  for (const [issue, linkTarget] of symlinkCases) {
    fs.mkdirSync(path.join(root, 'qa', issue), { recursive: true });
    fs.symlinkSync(linkTarget, path.join(root, 'qa', issue, 'host-mutex.db'));
    const qa = { verdict: 'passed', head, report: `https://linear.app/example/issue/${issue}#comment-1` };
    const res = runMono([
      'qa', 'close-polish', '--root', root, '--config', cfgPath, '--repo', 'example/app',
      '--issue', issue, '--head', head, '--qa', JSON.stringify(qa),
    ], { env: envWithGh });
    assert.equal(res.status, 0, `${issue} (${linkTarget}): ${res.stderr}`);
    assert.equal(JSON.parse(res.stdout).state, 'closed', issue);
    assert.equal(withTaskMutex(root, issue, () => 'js-ok'), 'js-ok', `${issue} JS follow-up`);
  }
  assert.ok(fs.existsSync(absDangling));
  assert.ok(fs.existsSync(relDangling));

  // Folder symlink in place of qa/<KEY> is still refused by both JS and Blood
  const realDir = path.join(root, 'real-issue-dir');
  fs.mkdirSync(realDir, { recursive: true });
  fs.symlinkSync(realDir, path.join(root, 'qa', 'DIRSYM-1'));
  assert.throws(() => withTaskMutex(root, 'DIRSYM-1', () => 'no'), /symlink or non-directory/);
  const dirSymRes = runMono([
    'qa', 'close-polish', '--root', root, '--config', cfgPath, '--repo', 'example/app',
    '--issue', 'DIRSYM-1', '--head', head,
    '--qa', JSON.stringify({ verdict: 'passed', head, report: 'https://linear.app/example/issue/DIRSYM-1#comment-1' }),
  ], { env: envWithGh });
  assert.equal(dirSymRes.status, 1);
  assert.match(dirSymRes.stderr, /symlink or non-directory/);

  // 2. Corrupted checks (object and string): both JS and Blood refuse and leave remarks.json unchanged
  const ev = path.join(root, 'ev.png');
  fs.writeFileSync(ev, 'png');
  const badChecksObj = JSON.stringify({
    issue: 'CHK-1',
    remarks: [{ id: 'R1', source: 'qa', head, evidence: [], outcome: 'open', checks: { head: 'old', outcome: 'open', extra: 'history' } }],
  }) + '\n';
  const chk1File = remarksFile(root, 'CHK-1');
  fs.mkdirSync(path.dirname(chk1File), { recursive: true });
  fs.writeFileSync(chk1File, badChecksObj);
  assert.throws(() => applyRemarkOutcomes(root, 'CHK-1', head, [{ id: 'R1', outcome: 'closed', evidence: [ev] }]));
  assert.equal(fs.readFileSync(chk1File, 'utf8'), badChecksObj, 'JS must leave CHK-1 untouched');
  const chk1Res = runMono([
    'qa', 'close-polish', '--root', root, '--config', cfgPath, '--repo', 'example/app',
    '--issue', 'POL-10', '--head', head,
    '--qa', JSON.stringify({ verdict: 'passed', head, report: 'https://linear.app/example/issue/POL-10#comment-1' }),
    '--remarks', JSON.stringify([{ id: 'CHK-1:R1', outcome: 'closed', evidence: [ev] }]),
  ], { env: envWithGh });
  assert.equal(chk1Res.status, 1);
  assert.equal(fs.readFileSync(chk1File, 'utf8'), badChecksObj, 'Blood must leave CHK-1 untouched');

  const badChecksStr = JSON.stringify({
    issue: 'CHK-2',
    remarks: [{ id: 'R1', source: 'qa', head, evidence: [], outcome: 'open', checks: 'bad' }],
  }) + '\n';
  const chk2File = remarksFile(root, 'CHK-2');
  fs.mkdirSync(path.dirname(chk2File), { recursive: true });
  fs.writeFileSync(chk2File, badChecksStr);
  assert.throws(() => applyRemarkOutcomes(root, 'CHK-2', head, [{ id: 'R1', outcome: 'open' }]));
  assert.equal(fs.readFileSync(chk2File, 'utf8'), badChecksStr, 'JS must leave CHK-2 untouched on open');
  const chk2Res = runMono([
    'qa', 'close-polish', '--root', root, '--config', cfgPath, '--repo', 'example/app',
    '--issue', 'POL-11', '--head', head,
    '--qa', JSON.stringify({ verdict: 'passed', head, report: 'https://linear.app/example/issue/POL-11#comment-1' }),
    '--remarks', JSON.stringify([{ id: 'CHK-2:R1', outcome: 'closed', evidence: [ev] }]),
  ], { env: envWithGh });
  assert.equal(chk2Res.status, 1);
  assert.equal(fs.readFileSync(chk2File, 'utf8'), badChecksStr, 'Blood must leave CHK-2 untouched');

  // 3. Corrupted seenOn (object): JS refuses and leaves file untouched (Blood covered in native unit test too)
  const badSeenObj = JSON.stringify({
    issue: 'SEEN-1',
    remarks: [{ id: 'R1', source: 'qa', head, evidence: [], outcome: 'open', seenOn: { head: 'old' } }],
  }) + '\n';
  const seenFile = remarksFile(root, 'SEEN-1');
  fs.mkdirSync(path.dirname(seenFile), { recursive: true });
  fs.writeFileSync(seenFile, badSeenObj);
  assert.throws(() => addRemarks(root, 'SEEN-1', otherHead, [{ id: 'R1', source: 'qa', evidence: [ev] }]));
  assert.equal(fs.readFileSync(seenFile, 'utf8'), badSeenObj, 'JS must leave SEEN-1 untouched');

  // 4. Corrupted lists.polish, lists.standGap, lists.screenNotes (object instead of array): both JS and Blood refuse
  const sourcesFile = path.join(root, 'bad-lists-sources.json');
  fs.writeFileSync(sourcesFile, JSON.stringify([{ issue: 'LIST-1', head }]));
  const gatePath = path.join(root, 'qa', 'LIST-1', head, 'gate.json');
  fs.mkdirSync(path.dirname(gatePath), { recursive: true });
  for (const [field, noiseOnly] of [['polish', false], ['standGap', false], ['screenNotes', true]]) {
    fs.writeFileSync(gatePath, JSON.stringify({ issue: 'LIST-1', head, state: 'passed', lists: { [field]: { item: 'unseen' } } }) + '\n');
    assert.throws(() => polishRemarks(root, [{ issue: 'LIST-1', head }], { noiseOnly }), `JS must fail on object lists.${field}`);
    const args = ['qa', 'polish-remarks', '--root', root, '--sources', sourcesFile, ...(noiseOnly ? ['--noise-only', 'true'] : [])];
    const res = runMono(args, { env: envBase });
    assert.equal(res.status, 1, `Blood must fail on object lists.${field}`);
  }
});

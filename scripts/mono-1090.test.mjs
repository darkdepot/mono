import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { atomicJson, readJson } from './runtime.mjs';
import { installPack } from './pack-install.mjs';
import { checkOperationEntryBan, createOperation, readOperation } from './workbench-operation.mjs';
import { assertDirectLaunchAllowed, checkDirectLaunchAllowed } from './workbench-holders.mjs';
import { evaluateBoundary } from './workbench-boundary.mjs';
import { checkCodexCompatibility, guard } from './orchestrator/launch.mjs';
import { recordLegacyQaPublications, legacyPublicationsAtAdmission } from './qa-setup.mjs';
import { fixtureGitEnv, fixtureProduct, registryPath } from './fixtures/workbench.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOOT_A = 'BOOT-1090-AAAAAAAA-1111-1111-111111111111';
const makeClock = sec => ({ ticks: String(sec * 1000), freq: '1000', bootUuid: BOOT_A });

function makeFixture(t, prefix = 'mono-1090-') {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const products = path.join(home, '.mono-agent-workflow/orchestrator');
  const root = path.join(products, 'mono-agent-workflow');
  const prodB = path.join(products, 'sibling-product');
  const benchRoot = path.join(products, 'mono-bench-stale');
  const productDir = path.join(tmp, 'product-mono');
  const config = path.join(productDir, '.agents/mono-workflow.config.json');
  const claude = path.join(home, '.claude');
  const codex = path.join(home, '.codex');
  const repo = path.join(tmp, 'repo');
  const bin = path.join(tmp, 'bin');
  const releasesDir = path.join(tmp, 'releases');
  for (const d of [home, products, root, prodB, benchRoot, path.dirname(config), claude, codex, repo, bin, releasesDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  atomicJson(config, {
    projectName: 'Mono', linearTeam: 'Mono',
    orchestration: { dispatch: { product: 'mono-agent-workflow' }, delivery: { releaseVerification: false } },
    qa: { beforeMerge: false },
  });
  atomicJson(path.join(root, 'control.json'), { state: 'active' });
  atomicJson(path.join(root, 'workers.json'), {});
  atomicJson(path.join(prodB, 'control.json'), { state: 'active' });
  atomicJson(path.join(prodB, 'workers.json'), {});
  atomicJson(path.join(benchRoot, 'control.json'), { state: 'idle' });
  atomicJson(path.join(benchRoot, 'workers.json'), {});
  fs.mkdirSync(path.join(claude, 'plugins/marketplaces/mono-marketplace'), { recursive: true });
  atomicJson(path.join(claude, 'settings.json'), {
    extraKnownMarketplaces: { 'mono-marketplace': { source: { source: 'github', repo: 'darkdepot/mono' }, autoUpdate: false } },
  });
  atomicJson(path.join(claude, 'plugins/known_marketplaces.json'), {
    'mono-marketplace': { source: { source: 'github', repo: 'darkdepot/mono' }, autoUpdate: false },
  });
  atomicJson(path.join(claude, 'plugins/installed_plugins.json'), { plugins: {} });
  fs.mkdirSync(path.dirname(registryPath(root)), { recursive: true });
  fs.writeFileSync(registryPath(root), JSON.stringify([fixtureProduct(productDir, 'mono-agent-workflow', 0, 'Mono', 'MONO')], null, 2), { mode: 0o600 });

  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env: fixtureGitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test');
  git('remote', 'add', 'origin', 'https://github.com/darkdepot/mono.git');
  for (const d of ['templates', 'agents']) fs.cpSync(path.join(REPO_ROOT, d), path.join(repo, d), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'scripts'), path.join(repo, 'scripts'), {
    recursive: true, verbatimSymlinks: true,
    filter: s => !s.split(path.sep).some(p => ['fixtures', 'test-fixtures'].includes(p)) && !s.endsWith('.test.mjs'),
  });
  fs.mkdirSync(path.join(repo, 'references'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'references/qa-recipes.md'), path.join(repo, 'references/qa-recipes.md'));
  fs.mkdirSync(path.join(repo, 'skills/ship'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'skills/ship/SKILL.md'), '# ship\n');

  const writeTag = version => {
    fs.writeFileSync(path.join(repo, 'VERSION'), `${version}\n`);
    git('add', '.'); git('commit', '-qm', `v${version}`); git('tag', `v${version}`);
    const sha = git('rev-parse', `v${version}^{commit}`);
    const dir = path.join(releasesDir, version);
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('tar', ['-xf', '-', '-C', dir], { input: execFileSync('git', ['-C', repo, 'archive', `v${version}`], { env: fixtureGitEnv, maxBuffer: 32 * 1024 * 1024 }) });
    return { tag: `v${version}`, version, sha, dir };
  };
  const [v11, v12] = ['1.1.0', '1.2.0'].map(writeTag);
  const shaMap = { '1.1.0': v11.sha, '1.2.0': v12.sha };
  const fakeCli = `#!${process.execPath}
const fs = require('fs'), path = require('path');
const releasesDir = ${JSON.stringify(releasesDir)};
const shaMap = ${JSON.stringify(shaMap)};
const args = process.argv.slice(2);
const cdir = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude');
const regFile = path.join(cdir, 'plugins/installed_plugins.json');
const setFile = path.join(cdir, 'settings.json');
const knownFile = path.join(cdir, 'plugins/known_marketplaces.json');
const readJ = f => fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
const writeJ = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2)); };
if (args[0] === '-p') {
  const rows = readJ(regFile).plugins?.['mono@mono-marketplace'] ?? [];
  const p = rows[0]?.installPath ?? '';
  console.log(JSON.stringify({ type: 'system', subtype: 'init', plugins: p ? [{ name: 'mono', source: 'mono@mono-marketplace', path: p }] : [], skills: ['mono:ship'] }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK' }));
  process.exit(0);
}
if (args[0] === 'plugin' && args[1] === 'list') { console.log('{"installed":[],"errors":[]}'); process.exit(0); }
if (args[0] === 'plugin' && args[1] === 'marketplace') process.exit(0);
if (args[0] === 'plugin' && (args[1] === 'install' || args[1] === 'update')) {
  const s = readJ(setFile);
  const ref = s.extraKnownMarketplaces?.['mono-marketplace']?.source?.ref ?? 'v1.1.0';
  const ver = ref.replace(/^v/, '');
  const dest = path.join(cdir, 'plugins/cache/mono-marketplace/mono', ver);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(path.join(releasesDir, ver), dest, { recursive: true, verbatimSymlinks: true });
  const reg = readJ(regFile);
  reg.plugins = { ...(reg.plugins ?? {}), 'mono@mono-marketplace': [{ scope: 'user', installPath: dest, version: ver, gitCommitSha: shaMap[ver] }] };
  writeJ(regFile, reg);
  const k = readJ(knownFile);
  k['mono-marketplace'] = { ...(k['mono-marketplace'] ?? {}), source: { source: 'github', repo: 'darkdepot/mono', ref } };
  writeJ(knownFile, k);
  process.exit(0);
}
process.exit(0);
`;
  const claudeBin = path.join(bin, 'claude');
  fs.writeFileSync(claudeBin, fakeCli, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
  const env = {
    ...process.env, HOME: home, CODEX_HOME: codex, PATH: `${bin}:${process.env.PATH}`,
    MONO_DISABLE_TEMP_AGENT: '1', MONO_CLAUDE_LOGIN_CHECK: 'off',
  };
  return { tmp, home, products, root, prodB, benchRoot, config, claude, codex, repo, v11, v12, env };
}

test('MONO-1090: install runs without global product locks, installer halt, holder waits, U3/U4/U5/U11, watcher restarts, bench deletion, or QA locking while preserving owner halt', async t => {
  const f = makeFixture(t, 'mono-1090-core-');

  // 1. Pre-existing owner halt on control.json MUST stay untouched (and still block orchestrator/launch guard!).
  atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true });

  // 2. Sibling product has active foreign dispatch.lock & launch.lock (and NO --watcher-config!).
  const foreignDispatch = path.join(f.prodB, 'dispatch.lock');
  const foreignLaunch = path.join(f.prodB, 'launch.lock');
  atomicJson(foreignDispatch, { pid: process.pid, lockId: 'foreign-dispatch-live', createdAt: new Date().toISOString() });
  atomicJson(foreignLaunch, { pid: process.pid, lockId: 'foreign-launch-live', createdAt: new Date().toISOString() });

  // 3. Blocked QA state-mutex.db dir to prove first install NEVER touches QA task dirs.
  const blockedQaMutex = path.join(f.root, 'qa/state-mutex.db');
  fs.mkdirSync(blockedQaMutex, { recursive: true });

  // 4. Active live process referencing replaced pack dir + live Codex/ChatGPT process.
  const activePackPath = path.join(f.claude, 'plugins/cache/mono-marketplace/mono/1.1.0');
  let watcherCalls = 0;
  const runInst = (tag, commit, extra = {}) => installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag, commit, home: f.home, env: f.env, codexOutsideWorkbench: true,
    jqBin: '/nonexistent/jq-must-not-be-checked',
    readClock: () => makeClock(100),
    ...extra,
  }, {
    processes: () => [
      { pid: 77771, ppid: 1, group: 77771, uid: process.getuid(), state: 'S', procStart: 'T1', procStartEpoch: 1700000000, command: `node ${activePackPath}/scripts/orchestrator/collector.mjs`, argv: ['node', `${activePackPath}/scripts/orchestrator/collector.mjs`] },
      { pid: 77772, ppid: 1, group: 77772, uid: process.getuid(), state: 'S', procStart: 'T1', procStartEpoch: 1700000000, command: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT', argv: ['/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'] },
    ],
    cwdOf: () => activePackPath,
    restartWatcher: async () => { watcherCalls++; },
    checkLogin: false,
  });

  const r1 = await runInst(f.v11.tag, f.v11.sha);
  assert.equal(r1.code, 0, JSON.stringify(r1));
  assert.equal(r1.outcome, 'installed');

  // Verify every removed gate stayed out of the way:
  assert.equal(watcherCalls, 0, 'installer must NOT restart watchers');
  assert.equal(readJson(foreignDispatch).lockId, 'foreign-dispatch-live', 'sibling dispatch.lock untouched');
  assert.equal(readJson(foreignLaunch).lockId, 'foreign-launch-live', 'sibling launch.lock untouched');
  assert.deepEqual(readJson(path.join(f.root, 'control.json')), { state: 'active', halt: true }, 'owner halt preserved verbatim');
  assert.equal(fs.existsSync(f.benchRoot), true, 'abandoned mono-bench-* root untouched');
  assert.equal(fs.existsSync(blockedQaMutex), true, 'QA state-mutex.db untouched');
  assert.equal(fs.existsSync(path.join(f.root, 'qa/legacy-publications.json')), false, 'no legacy QA snapshot written');
  assert.equal(readJson(path.join(f.claude, 'settings.json')).hooks, undefined, 'no U3 PreToolUse hook injected');
  assert.equal(readOperation(f.root), null, 'operation closed immediately without collecting wait');

  // Verify owner halt STILL blocks orchestrator/launch guard, while stale installer halt does NOT!
  assert.throws(() => guard(f.root, { requireWatcher: false }), /остановлено|halt/i, 'explicit owner halt must still block');
  atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true, operationId: 'op-stale-installer' });
  assert.doesNotThrow(() => guard(f.root, { requireWatcher: false }), 'stale installer-tagged halt must NOT block');

  // Verify removed runtime gates always allow:
  assert.equal(evaluateBoundary({}, '{}').allow, true);
  assert.equal(checkCodexCompatibility({ root: f.root, home: f.home }).allowed, true);
  assert.equal(checkDirectLaunchAllowed({ root: f.root }).allowed, true);
  assert.equal(assertDirectLaunchAllowed({ root: f.root }).allowed, true);
  assert.equal(checkOperationEntryBan(f.root).blocked, false);
  assert.deepEqual(recordLegacyQaPublications([{ root: f.root, config: f.config }]), { written: [], errors: [] });
  assert.equal(legacyPublicationsAtAdmission(f.root, ['MONO-1'], 'config', { tasks: {} }), undefined);

  // Verify upgrade 1.1.0 -> 1.2.0 also succeeds with live holder & leaves old 1.1.0 cache intact!
  const r2 = await runInst(f.v12.tag, f.v12.sha);
  assert.equal(r2.code, 0, JSON.stringify(r2));
  assert.equal(r2.outcome, 'installed');
  assert.equal(fs.existsSync(activePackPath), true, 'prior 1.1.0 copy kept intact for running sessions');

  // Verify integrity check (--commit mismatch) still refuses before replacement!
  const badCommit = await runInst(f.v12.tag, 'f'.repeat(40));
  assert.equal(badCommit.code, 1);
  assert.match(badCommit.reason, /ожидался коммит/);
});

test('MONO-1090: stale unfinished v0.75.1.progress.json never blocks --check-admission or newer install and is superseded cleanly', async t => {
  const f = makeFixture(t, 'mono-1090-stale-journal-');
  const installDir = path.join(f.root, 'landing/install');
  fs.mkdirSync(installDir, { recursive: true });
  const snapFile = path.join(f.root, 'control.json.pre-update-0.75.1');
  atomicJson(snapFile, { state: 'active' });
  atomicJson(path.join(installDir, 'v0.75.1.json'), {
    tag: 'v0.75.1', sha: '1'.repeat(40), version: '0.75.1',
    createdAt: '2026-12-20T00:00:00Z', snapshot: snapFile,
    places: [{ kind: 'claude', place: f.claude, existed: true, previous: null }],
  });
  atomicJson(path.join(installDir, 'v0.75.1.progress.json'), {
    phase: 'install', intents: [], pauseActive: true, pauseControl: { state: 'active' },
  });
  // Seed a legacy installer-tagged halt in control.json AND a leftover phase=collecting operation.
  atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true, operationId: 'op-old-0751' });
  const oldOp = createOperation(f.root, {
    tag: 'v0.75.1', version: '0.75.1', sha: '1'.repeat(40), mode: 'work',
    productsRoot: f.products, profiles: ['.claude'], bootUuid: BOOT_A,
    installer: { pid: process.pid, procStart: 'T1', processGroup: process.pid },
    currentBootUuid: BOOT_A, home: f.home,
  });
  const opFile = path.join(f.root, 'workbench/operation.json');
  atomicJson(opFile, { ...oldOp.operation, phase: 'collecting', collected: false, readyAt: new Date().toISOString(), outcome: 'installed' });

  // 1. --check-admission MUST succeed (never refuse with "unfinished installation v0.75.1")!
  const adm = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v12.tag, commit: f.v12.sha, checkAdmission: true,
    home: f.home, env: f.env, codexOutsideWorkbench: true,
  }, { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false });
  assert.equal(adm.code, 0, JSON.stringify(adm));
  assert.equal(adm.outcome, 'admitted');

  // 2. Real install supersedes v0.75.1.progress.json, auto-closes collecting op, clears legacy installer halt, and installs v1.2.0!
  const inst = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v12.tag, commit: f.v12.sha,
    home: f.home, env: f.env, codexOutsideWorkbench: true, readClock: () => makeClock(100),
  }, { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false });
  assert.equal(inst.code, 0, JSON.stringify(inst));
  assert.equal(inst.outcome, 'installed');
  const oldProg = readJson(path.join(installDir, 'v0.75.1.progress.json'));
  assert.equal(oldProg.outcome, 'superseded');
  assert.equal(oldProg.supersededBy, f.v12.tag);
  assert.equal(oldProg.pauseActive, false);
  assert.notEqual(readJson(path.join(f.root, 'control.json')).halt, true, 'legacy installer-tagged halt cleared');
  assert.equal(readOperation(f.root), null);

  // 3. When owner halt (NO operationId) is set alongside an unfinished old journal, owner halt is preserved!
  atomicJson(path.join(installDir, 'v0.75.2.json'), {
    tag: 'v0.75.2', sha: '2'.repeat(40), version: '0.75.2',
    createdAt: '2026-12-21T00:00:00Z', snapshot: snapFile,
    places: [{ kind: 'claude', place: f.claude, existed: true, previous: null }],
  });
  atomicJson(path.join(installDir, 'v0.75.2.progress.json'), { phase: 'install', intents: [], pauseActive: true, pauseControl: { state: 'active' } });
  atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true });
  const inst2 = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v11.tag, commit: f.v11.sha,
    home: f.home, env: f.env, codexOutsideWorkbench: true, readClock: () => makeClock(200),
  }, { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false });
  assert.equal(inst2.code, 0, JSON.stringify(inst2));
  assert.equal(readJson(path.join(installDir, 'v0.75.2.progress.json')).outcome, 'superseded');
  assert.deepEqual(readJson(path.join(f.root, 'control.json')), { state: 'active', halt: true }, 'owner halt MUST survive superseding old journal');
});

import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import { cloneTree } from './test-fixtures/clone-tree.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { atomicJson, BOUND_PACK_ENV, processStart, readJson } from './runtime.mjs';
import { installPack, removeOldCodexPlugin } from './pack-install.mjs';
import { currentPointerPath, defaultReleasesRoot, readCurrentRelease, resolveOrBindPackRoot } from './pack-releases.mjs';
import { extractReleaseTree } from './pack-tree.mjs';
import { CODEX_ENTRY_VERSION, resolveCodexTaskPack } from './codex-entry.mjs';
import { HOST_ENTRY_VERSION, claudeEntryDir, claudeEntryResolverPath, entryFileDigests, installClaudeStableEntry, resolveHostTaskPack } from './host-entry.mjs';
import { cleanupSelfOneShotLaunchAgent } from './workbench-agent.mjs';
import { verifyWorkbenchRelease } from './workbench-install.mjs';
import { createOperation, readOperation } from './workbench-operation.mjs';
import { checkCodexCompatibility, guard } from './orchestrator/launch.mjs';
import { fixtureGitEnv, fixtureProduct, registryPath } from './fixtures/workbench.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACK_INSTALL_SCRIPT = fileURLToPath(new URL('./pack-install.mjs', import.meta.url));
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
  for (const d of ['templates', 'agents']) cloneTree(path.join(REPO_ROOT, d), path.join(repo, d));
  fs.mkdirSync(path.join(repo, 'skills/qa'), { recursive: true });
  cloneTree(path.join(REPO_ROOT, 'skills/qa/templates'), path.join(repo, 'skills/qa/templates'));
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
    const archive = path.join(tmp, `${version}.tar`);
    extractReleaseTree(repo, `v${version}`, dir, archive, fixtureGitEnv);
    fs.rmSync(archive, { force: true });
    return { tag: `v${version}`, version, sha, dir };
  };
  const [v11, v12] = ['1.1.0', '1.2.0'].map(writeTag);
  const shaMap = { '1.1.0': v11.sha, '1.2.0': v12.sha };
  const cloneTreeUrl = new URL('./test-fixtures/clone-tree.mjs', import.meta.url).href;
  const fakeCli = `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
import { cloneTree } from ${JSON.stringify(cloneTreeUrl)};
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
  cloneTree(path.join(releasesDir, ver), dest);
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
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('ANTIGRAVITY_') && k !== BOUND_PACK_ENV && k !== 'MONO_WORKBENCH_CLIENT' && k !== 'CLAUDE_SESSION_ID' && k !== 'CLAUDE_CODE_SESSION_ID'),
  );
  const env = {
    ...cleanEnv, HOME: home, CODEX_HOME: codex, PATH: `${bin}:${cleanEnv.PATH ?? ''}`,
    MONO_DISABLE_TEMP_AGENT: '1', MONO_CLAUDE_LOGIN_CHECK: 'off',
  };
  return { tmp, home, products, root, prodB, benchRoot, productDir, config, claude, codex, repo, bin, v11, v12, env };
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

  // Astra #1: halt: true ALWAYS wins regardless of any leftover operationId (both start and resume)!
  assert.throws(() => guard(f.root, false), /остановлено|halt/i, 'explicit owner halt must block start');
  assert.throws(() => guard(f.root, true), /остановлено|halt/i, 'explicit owner halt must block resume');
  atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true, operationId: 'op-stale-installer' });
  assert.throws(() => guard(f.root, false), /остановлено|halt/i, 'halt: true with operationId must STILL block start');
  assert.throws(() => guard(f.root, true), /остановлено|halt/i, 'halt: true with operationId must STILL block resume');

  // Verify removed runtime gates always allow:
  assert.equal(checkCodexCompatibility({ root: f.root, home: f.home }).allowed, true);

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
    installer: { pid: process.pid, procStart: processStart(process.pid), processGroup: process.pid },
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
  // Astra #1: installer MUST NEVER clear control.json.halt even when operationId is present!
  assert.deepEqual(readJson(path.join(f.root, 'control.json')), { state: 'active', halt: true, operationId: 'op-old-0751' }, 'halt: true with operationId must remain untouched across install');
  assert.throws(() => guard(f.root, false), /halt:/u);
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

test('MONO-1090 Astra #2: MONO_BOUND_PACK_ROOT pins a continuing session to 1.1.0 across 1.1.0 -> 1.2.0 in workbench-install and workbench', async t => {
  const f = makeFixture(t, 'mono-1090-bound-pack-');
  const instOpts = {
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    home: f.home, env: f.env, codexOutsideWorkbench: true, readClock: () => makeClock(100),
  };
  const overrides = { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false };
  const r1 = await installPack({ ...instOpts, tag: f.v11.tag, commit: f.v11.sha }, overrides);
  assert.equal(r1.code, 0, JSON.stringify(r1));
  const pack11 = fs.realpathSync(r1.workbench.packRoots.claude);

  const r2 = await installPack({ ...instOpts, tag: f.v12.tag, commit: f.v12.sha, readClock: () => makeClock(200) }, overrides);
  assert.equal(r2.code, 0, JSON.stringify(r2));
  const pack12 = fs.realpathSync(r2.workbench.packRoots.claude);
  assert.notEqual(pack11, pack12);

  // Set up minimal Claude session transcript & fake process env for workbench.mjs CLI.
  const sid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const sessDir = path.join(f.claude, 'projects', f.productDir.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, `${sid}.jsonl`), JSON.stringify({ type: 'assistant', sessionId: sid, cwd: f.productDir, message: { stop_reason: 'end_turn' } }) + '\n');
  const wbEnv = {
    ...f.env,
    MONO_WORKBENCH_CLIENT: 'claude',
    CLAUDE_CONFIG_DIR: f.claude,
    CLAUDE_SESSION_ID: sid,
  };

  // 1. With MONO_BOUND_PACK_ROOT=1.1.0, BOTH 1.2.0 and 1.1.0 workbench-install.mjs MUST return 1.1.0!
  const boundFrom12 = spawnSync(process.execPath, [path.join(pack12, 'scripts/workbench-install.mjs')], {
    cwd: f.productDir, env: { ...wbEnv, [BOUND_PACK_ENV]: pack11 }, encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(boundFrom12.status, 0, boundFrom12.stdout + boundFrom12.stderr);
  assert.equal(boundFrom12.stdout.trim(), pack11, '1.2.0 workbench-install.mjs must respect MONO_BOUND_PACK_ROOT=1.1.0');

  const boundFrom11 = spawnSync(process.execPath, [path.join(pack11, 'scripts/workbench-install.mjs')], {
    cwd: f.productDir, env: { ...wbEnv, [BOUND_PACK_ENV]: pack11 }, encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(boundFrom11.status, 0, boundFrom11.stdout + boundFrom11.stderr);
  assert.equal(boundFrom11.stdout.trim(), pack11, '1.1.0 workbench-install.mjs must respect MONO_BOUND_PACK_ROOT=1.1.0');

  // 2. Running commands from the old 1.1.0 pack (workbench.mjs product) MUST succeed without «не совпадает пакет»!
  const wbProduct11 = spawnSync(process.execPath, [path.join(pack11, 'scripts/workbench.mjs'), 'product', '--session', sid], {
    cwd: f.productDir, env: { ...wbEnv, [BOUND_PACK_ENV]: pack11 }, encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(wbProduct11.status, 0, wbProduct11.stdout + wbProduct11.stderr);
  assert.equal(JSON.parse(wbProduct11.stdout).product, 'mono');

  // 3. Unbound session gets 1.2.0 as expected.
  const unbound = spawnSync(process.execPath, [path.join(pack12, 'scripts/workbench-install.mjs')], {
    cwd: f.productDir, env: wbEnv, encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(unbound.status, 0, unbound.stdout + unbound.stderr);
  assert.equal(unbound.stdout.trim(), pack12, 'unbound session must get active 1.2.0');
});

test('MONO-1090 Astra #3: crash between pointer switch and readyAt recovers progress.workbench.active so Workbench entry works', async t => {
  const f = makeFixture(t, 'mono-1090-crash-wb-active-');
  const overrides = { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false };
  const r1 = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v11.tag, commit: f.v11.sha, home: f.home, env: f.env, codexOutsideWorkbench: true, readClock: () => makeClock(100),
  }, overrides);
  assert.equal(r1.code, 0, JSON.stringify(r1));

  // Crash in child right after decision (between pointer switch and readyAt), AND simulate a progress journal
  // where progress.workbench.active was not written before crash.
  const pf12 = path.join(f.root, 'landing/install/v1.2.0.progress.json');
  const crashScript = `
    import fs from 'node:fs';
    import { installPack } from ${JSON.stringify(PACK_INSTALL_SCRIPT)};
    await installPack({
      root: ${JSON.stringify(f.root)}, productsRoot: ${JSON.stringify(f.products)}, repo: ${JSON.stringify(f.repo)},
      config: ${JSON.stringify(f.config)}, tag: ${JSON.stringify(f.v12.tag)}, commit: ${JSON.stringify(f.v12.sha)},
      home: ${JSON.stringify(f.home)}, env: process.env, codexOutsideWorkbench: true,
      readClock: () => ({ ticks: '200000', freq: '1000', bootUuid: ${JSON.stringify(BOOT_A)} }),
      onAfterDecision: () => {
        const p = JSON.parse(fs.readFileSync(${JSON.stringify(pf12)}, 'utf8'));
        if (p.workbench) delete p.workbench.active;
        fs.writeFileSync(${JSON.stringify(pf12)}, JSON.stringify(p, null, 2));
        process.exit(137);
      },
    }, { processes: () => [], cwdOf: () => ${JSON.stringify(f.tmp)}, restartWatcher: async () => {}, checkLogin: false });
  `;
  const crashed = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', crashScript], { env: f.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stderr }));
  });
  assert.equal(crashed.status, 137, crashed.stderr);
  assert.equal(readJson(pf12).workbench?.active, undefined, 'pre-recovery progress journal is missing workbench.active');

  // Recovery completes v1.2.0, restores progress.workbench.active, publishes side-by-side store, and Workbench entry succeeds!
  const recovered = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env, codexOutsideWorkbench: true, readClock: () => makeClock(205),
  }, overrides);
  assert.equal(recovered.code, 0, JSON.stringify(recovered));
  assert.equal(recovered.outcome, 'installed');
  assert.equal(recovered.finalizedWithoutReplacement, true);
  const ready = readJson(path.join(f.root, 'workbench/ready.json'));
  const progAfter = readJson(pf12);
  assert.deepEqual(progAfter.workbench?.active, ready, 'recovery MUST restore progress.workbench.active to match ready.json');
  assert.equal(progAfter.outcome, 'installed');

  // Prove Workbench can actually be entered right after recovery (verifyWorkbenchRelease from the 1.2.0 pack + workbench-install.mjs)!
  const pack12 = fs.realpathSync(ready.packRoots.claude);
  const { verifyWorkbenchRelease: verify12 } = await import(path.join(pack12, 'scripts/workbench-install.mjs'));
  assert.doesNotThrow(() => verify12(
    { home: f.home, root: f.root, config: f.config, env: f.env },
    recovered, f.v12.version, f.v12.sha,
  ));
  const enter = spawnSync(process.execPath, [path.join(pack12, 'scripts/workbench-install.mjs')], {
    cwd: f.productDir, env: { ...f.env, MONO_WORKBENCH_CLIENT: 'claude', CLAUDE_CONFIG_DIR: f.claude }, encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(enter.status, 0, enter.stdout + enter.stderr);
  assert.equal(enter.stdout.trim(), pack12);
});

test('MONO-1090 Install Finding #1: install restarts ONLY watchers running right before it, never starts stopped ones', async t => {
  const f = makeFixture(t, 'mono-1090-watchers-');
  const whisprRoot = path.join(f.products, 'whispr');
  const prodCRoot = path.join(f.products, 'prod-c');
  const whisprDir = path.join(f.tmp, 'product-whispr');
  const prodCDir = path.join(f.tmp, 'product-c');
  const whisprCfg = path.join(whisprDir, '.agents/mono-workflow.config.json');
  const prodCCfg = path.join(prodCDir, '.agents/mono-workflow.config.json');
  for (const d of [whisprRoot, prodCRoot, path.dirname(whisprCfg), path.dirname(prodCCfg)]) fs.mkdirSync(d, { recursive: true });
  atomicJson(whisprCfg, { projectName: 'Whispr', linearTeam: 'Whispr', orchestration: { dispatch: { product: 'whispr' } } });
  atomicJson(prodCCfg, { projectName: 'ProdC', linearTeam: 'ProdC', orchestration: { dispatch: { product: 'prod-c' } } });
  // Whispr has control active + registered in products.json + passed via --watcher-config (reproducing MacBook incident!).
  atomicJson(path.join(whisprRoot, 'control.json'), { state: 'active' });
  atomicJson(path.join(whisprRoot, 'workers.json'), {});
  // ProdC has a dead/stale watcher.json.
  atomicJson(path.join(prodCRoot, 'control.json'), { state: 'active' });
  atomicJson(path.join(prodCRoot, 'workers.json'), {});
  atomicJson(path.join(prodCRoot, 'watcher.json'), { pid: 999991, procStart: 'DEAD-PROC', packVersion: '1.0.0' });
  // Register whispr alongside mono-agent-workflow in products.json.
  const existingProducts = readJson(registryPath(f.root));
  fs.writeFileSync(registryPath(f.root), JSON.stringify([
    ...existingProducts,
    fixtureProduct(whisprDir, 'whispr', 1, 'Whispr', 'WH'),
  ], null, 2), { mode: 0o600 });

  // Case A: ZERO long-running watchers running (including a one-shot `watch-workers.mjs --once`, active whispr,
  // registered products, dead watcher.json, and --watcher-config) -> after install STILL zero watchers started!
  const restartedA = [];
  const resA = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    watcherConfigs: { [whisprRoot]: whisprCfg, [prodCRoot]: prodCCfg },
    tag: f.v11.tag, commit: f.v11.sha, home: f.home, env: f.env, codexOutsideWorkbench: true, readClock: () => makeClock(100),
  }, {
    processes: () => [{
      pid: 55501, ppid: 1, group: 55501, uid: process.getuid(), state: 'S',
      procStart: 'ONCE-WATCHER-1', procStartEpoch: 1700000000,
      command: `node /old/pack/scripts/watch-workers.mjs --once --root ${f.root} --config ${f.config}`,
    }],
    cwdOf: () => f.tmp,
    restartWatcher: async (folder, opts, exp) => { restartedA.push({ root: opts.root, argv: opts.argv, version: exp.version, folder }); },
    checkLogin: false,
  });
  assert.equal(resA.code, 0, JSON.stringify(resA));
  assert.deepEqual(restartedA, [], 'with only a --once watcher and stopped products, install MUST NOT start any watcher');
  assert.deepEqual(resA.watchers, []);

  // Case B: ONE long-running watcher with custom flags (for mono-agent-workflow) alongside a one-shot --once watcher
  // for prodC and stopped whispr -> ONLY mono-agent-workflow is restarted with its EXACT captured argv!
  const liveWatcherPid = 55512;
  const liveWatcherStart = 'LIVE-WATCHER-1';
  atomicJson(path.join(f.root, 'watcher.json'), { pid: liveWatcherPid, procStart: liveWatcherStart, packVersion: '1.1.0' });
  const restartedB = [];
  const resB = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    watcherConfigs: { [whisprRoot]: whisprCfg, [prodCRoot]: prodCCfg },
    tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env, codexOutsideWorkbench: true, readClock: () => makeClock(200),
  }, {
    processes: () => [
      {
        pid: liveWatcherPid, ppid: 1, group: liveWatcherPid, uid: process.getuid(), state: 'S',
        procStart: liveWatcherStart, procStartEpoch: 1700000000,
        command: `node /old/pack/scripts/watch-workers.mjs --root ${f.root} --config ${f.config} --interval-sec 30 --stall-sec 180`,
      },
      {
        pid: 55513, ppid: 1, group: 55513, uid: process.getuid(), state: 'S',
        procStart: 'ONCE-WATCHER-2', procStartEpoch: 1700000000,
        command: `node /old/pack/scripts/watch-workers.mjs --root ${prodCRoot} --config ${prodCCfg} --once`,
      },
    ],
    cwdOf: () => f.tmp,
    restartWatcher: async (folder, opts, exp) => { restartedB.push({ root: opts.root, config: opts.config, argv: opts.argv, version: exp.version, folder }); },
    checkLogin: false,
  });
  assert.equal(resB.code, 0, JSON.stringify(resB));
  // This second install also moves the Mono folder, so the same watcher stops and comes back by the new path (MONO-1254).
  const movedRoot = fs.realpathSync(f.root);
  assert.deepEqual(restartedB.map(row => row.root), [f.root, movedRoot], 'ONLY the 1 long-running watcher must be restarted (never --once): ' + JSON.stringify(restartedB));
  assert.deepEqual(restartedB[1].argv, restartedB[0].argv.map(arg => arg === f.root ? movedRoot : arg));
  assert.equal(restartedB[0].root, f.root);
  assert.equal(restartedB[0].config, f.config);
  assert.deepEqual(restartedB[0].argv, ['--root', f.root, '--config', f.config, '--interval-sec', '30', '--stall-sec', '180'],
    'restarted watcher must preserve the exact argv it had');
  assert.equal(restartedB[0].version, '1.2.0');
  assert.equal(fs.existsSync(path.join(restartedB[0].folder, 'scripts/watch-workers.mjs')), true);
});

test('MONO-1090 Install Finding #2: pack-install publishes to ~/.mono/releases/current.json so #735/#737 bind old tasks to 1.1.0 and new tasks to 1.2.0', async t => {
  const f = makeFixture(t, 'mono-1090-release-store-');
  const overrides = { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false };
  const releasesRoot = defaultReleasesRoot(f.home);

  // 1. Install v1.1.0 -> current.json created and points to v1.1.0!
  const r1 = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v11.tag, commit: f.v11.sha, home: f.home, env: f.env, codexOutsideWorkbench: true, readClock: () => makeClock(100),
  }, overrides);
  assert.equal(r1.code, 0, JSON.stringify(r1));
  assert.equal(r1.releaseStore?.version, '1.1.0');
  assert.equal(fs.lstatSync(f.products).isDirectory() && fs.readlinkSync(path.join(f.home, '.mono')), '.mono-agent-workflow', 'an old machine keeps its folder and opens it as ~/.mono');
  const ptr1 = readCurrentRelease(releasesRoot);
  assert.equal(ptr1.version, '1.1.0');
  assert.equal(ptr1.commit, f.v11.sha);

  // 2. Running tasks in Codex (#735) and Claude (#737) bind to v1.1.0 via current.json!
  const codexTaskA = resolveCodexTaskPack({ home: f.home, codexHome: f.codex, product: 'mono', sessionId: 'sess-a', env: {} });
  const claudeTaskA = resolveHostTaskPack({ host: 'claude', home: f.home, profileDir: f.claude, product: 'mono', sessionId: 'sess-a', env: {} });
  assert.equal(codexTaskA.version, '1.1.0');
  assert.equal(codexTaskA.source, 'current');
  assert.equal(claudeTaskA.version, '1.1.0');
  assert.equal(claudeTaskA.source, 'current');

  // 3. Upgrade to v1.2.0 -> current.json switches to v1.2.0!
  const r2 = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env, codexOutsideWorkbench: true, readClock: () => makeClock(200),
  }, overrides);
  assert.equal(r2.code, 0, JSON.stringify(r2));
  assert.equal(r2.releaseStore?.version, '1.2.0');
  const ptr2 = readCurrentRelease(releasesRoot);
  assert.equal(ptr2.version, '1.2.0');
  assert.equal(ptr2.commit, f.v12.sha);

  // 4. Task A stays pinned on 1.1.0; new task B resolves to 1.2.0 through current.json!
  const codexTaskAAfter = resolveCodexTaskPack({ home: f.home, codexHome: f.codex, product: 'mono', sessionId: 'sess-a', env: {} });
  const codexTaskB = resolveCodexTaskPack({ home: f.home, codexHome: f.codex, product: 'mono', sessionId: 'sess-b', env: {} });
  const claudeTaskAAfter = resolveHostTaskPack({ host: 'claude', home: f.home, profileDir: f.claude, product: 'mono', sessionId: 'sess-a', env: {} });
  const claudeTaskB = resolveHostTaskPack({ host: 'claude', home: f.home, profileDir: f.claude, product: 'mono', sessionId: 'sess-b', env: {} });
  assert.equal(codexTaskAAfter.version, '1.1.0');
  assert.equal(codexTaskAAfter.source, 'session-binding');
  assert.equal(codexTaskB.version, '1.2.0');
  assert.equal(codexTaskB.source, 'current');
  assert.equal(claudeTaskAAfter.version, '1.1.0');
  assert.equal(claudeTaskAAfter.source, 'session-binding');
  assert.equal(claudeTaskB.version, '1.2.0');
  assert.equal(claudeTaskB.source, 'current');
});

test('MONO-1090 Round 2 #1: LaunchAgent cleanup removes ONLY an exact installer-recorded agent for this run and NEVER touches ~/Library/LaunchAgents (KeepAlive, WatchPaths, StartInterval, or RunAtLoad)', t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1090-oneshot-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const agentsDir = path.join(home, 'Library/LaunchAgents');
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(root, { recursive: true });

  // Seed recurring & one-shot agents in ~/Library/LaunchAgents (KeepAlive, WatchPaths, StartInterval, RunAtLoad).
  const keepAlivePlist = path.join(agentsDir, 'local.mono.keepalive.plist');
  fs.writeFileSync(keepAlivePlist, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>local.mono.keepalive</string>
  <key>KeepAlive</key><true/>
  <key>ProgramArguments</key><array><string>${process.execPath}</string><string>/Users/test/mono/scripts/pack-install.mjs</string></array>
</dict></plist>`);

  const watchPathsPlist = path.join(agentsDir, 'local.mono.watchpaths.plist');
  fs.writeFileSync(watchPathsPlist, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>local.mono.watchpaths</string>
  <key>WatchPaths</key><array><string>/tmp/trigger</string></array>
  <key>ProgramArguments</key><array><string>${process.execPath}</string><string>/Users/test/mono/scripts/pack-update.mjs</string></array>
</dict></plist>`);

  const runAtLoadUserPlist = path.join(agentsDir, 'local.mono.install0760.plist');
  fs.writeFileSync(runAtLoadUserPlist, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>local.mono.install0760</string>
  <key>RunAtLoad</key><true/>
  <key>ProgramArguments</key><array><string>${process.execPath}</string><string>${PACK_INSTALL_SCRIPT}</string></array>
</dict></plist>`);

  // 1. NONE of the plists in ~/Library/LaunchAgents may EVER be removed or booted out (no plist heuristics)!
  for (const [label, plist] of [
    ['local.mono.keepalive', keepAlivePlist],
    ['local.mono.watchpaths', watchPathsPlist],
    ['local.mono.install0760', runAtLoadUserPlist],
  ]) {
    const calls = [];
    const res = cleanupSelfOneShotLaunchAgent({
      env: { HOME: home, XPC_SERVICE_NAME: label },
      root,
      uid: 501,
      launchctl: args => { calls.push(args); return { ok: true, status: 0, stdout: '', stderr: '' }; },
    });
    assert.equal(res.cleaned, false, `must NEVER clean unrecorded LaunchAgent ${label}`);
    assert.equal(fs.existsSync(plist), true, `must NEVER delete ${plist}`);
    assert.deepEqual(calls, [], `must NEVER bootout unrecorded LaunchAgent ${label}`);
  }

  // Even an explicit `recorded` pointing into ~/Library/LaunchAgents is refused!
  const refusedCalls = [];
  const refusedLa = cleanupSelfOneShotLaunchAgent({
    env: { HOME: home, XPC_SERVICE_NAME: 'local.mono.keepalive' },
    root,
    recorded: { label: 'local.mono.keepalive', plistPath: keepAlivePlist },
    uid: 501,
    launchctl: args => { refusedCalls.push(args); return { ok: true, status: 0, stdout: '', stderr: '' }; },
  });
  assert.equal(refusedLa.cleaned, false);
  assert.equal(fs.existsSync(keepAlivePlist), true);
  assert.deepEqual(refusedCalls, []);

  // 2. CLI pack-install exit MUST leave every ~/Library/LaunchAgents plist untouched!
  const cliRes = spawnSync(process.execPath, [PACK_INSTALL_SCRIPT, '--tag', 'v0.0.0', '--repo', path.join(tmp, 'missing-repo')], {
    env: { ...process.env, HOME: home, XPC_SERVICE_NAME: 'local.mono.keepalive', MONO_DISABLE_TEMP_AGENT: '1' },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(cliRes.status, 1);
  assert.equal(fs.existsSync(keepAlivePlist), true);
  assert.equal(fs.existsSync(watchPathsPlist), true);
  assert.equal(fs.existsSync(runAtLoadUserPlist), true);

  // 3. ONLY an agent bootstrapped & recorded by the installer in its own request status.json is removed and booted out!
  const requestId = 'upd-7-abcd1234';
  const reqDir = path.join(root, 'workbench/updates/requests', requestId);
  fs.mkdirSync(reqDir, { recursive: true });
  const ownLabel = 'com.darkdepot.mono.update.12345678.upd-7-abcd1234';
  const ownPlist = path.join(reqDir, 'update.plist');
  fs.writeFileSync(ownPlist, '<plist/>');
  atomicJson(path.join(reqDir, 'status.json'), { requestId, label: ownLabel, plistPath: ownPlist, launchMode: 'launchd' });

  // Non-matching XPC_SERVICE_NAME does NOT remove it.
  const mismatchCalls = [];
  const mismatchRes = cleanupSelfOneShotLaunchAgent({
    env: { HOME: home, XPC_SERVICE_NAME: 'local.mono.keepalive' },
    root, requestId, uid: 501,
    launchctl: args => { mismatchCalls.push(args); return { ok: true, status: 0, stdout: '', stderr: '' }; },
  });
  assert.equal(mismatchRes.cleaned, false);
  assert.equal(fs.existsSync(ownPlist), true);
  assert.deepEqual(mismatchCalls, []);

  // Exact matching recorded label + plistPath removes ONLY the installer's own plist and boots out ONLY that label!
  const okCalls = [];
  const okRes = cleanupSelfOneShotLaunchAgent({
    env: { HOME: home, XPC_SERVICE_NAME: ownLabel },
    root, requestId, uid: 501,
    launchctl: args => { okCalls.push(args); return { ok: true, status: 0, stdout: '', stderr: '' }; },
  });
  assert.equal(okRes.cleaned, true, JSON.stringify(okRes));
  assert.equal(okRes.removedPlist, true);
  assert.equal(fs.existsSync(ownPlist), false);
  assert.deepEqual(okCalls, [['bootout', `gui/501/${ownLabel}`]]);
  assert.equal(fs.existsSync(keepAlivePlist), true);
  assert.equal(fs.existsSync(watchPathsPlist), true);
  assert.equal(fs.existsSync(runAtLoadUserPlist), true);
});

test('MONO-1090 Round 2 #3: rollback restores current.json to previous version or removes it when moving to the store for the first time', async t => {
  // Case A: FIRST move to the side-by-side store (v1.1.0 installed without current.json -> v1.2.0 fails after switch):
  // Workbench rolls back to v1.1.0 AND current.json is REMOVED (never left pointing at failed v1.2.0)!
  const f = makeFixture(t, 'mono-1090-rb-first-store-');
  const overrides = { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false };
  const releasesRoot = defaultReleasesRoot(f.home);
  const ptrFile = currentPointerPath(releasesRoot);

  const r1 = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v11.tag, commit: f.v11.sha, home: f.home, env: f.env,
    codexOutsideWorkbench: true, disableReleaseStore: true, readClock: () => makeClock(100),
  }, overrides);
  assert.equal(r1.code, 0, JSON.stringify(r1));
  assert.equal(fs.existsSync(ptrFile), false, 'pre-condition: current.json does not exist before first move to store');

  const r2Fail = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env,
    codexOutsideWorkbench: true, readClock: () => makeClock(200),
    onAfterSwitch: () => {
      assert.equal(readCurrentRelease(releasesRoot)?.version, '1.2.0', 'v1.2.0 was published to current.json before failure');
      throw new Error('simulated post-switch failure on first move to store');
    },
  }, overrides);
  assert.equal(r2Fail.outcome, 'rolled-back', JSON.stringify(r2Fail));
  assert.equal(readJson(path.join(f.root, 'workbench/ready.json')).version, '1.1.0', 'Workbench rolled back to 1.1.0');
  assert.equal(fs.existsSync(ptrFile), false, 'rollback of first move to store MUST remove current.json instead of keeping failed 1.2.0');

  // Case B: Existing current.json at 1.1.0 -> v1.2.0 fails after switch -> current.json restored to 1.1.0!
  const r1Store = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v11.tag, commit: f.v11.sha, home: f.home, env: f.env,
    codexOutsideWorkbench: true, readClock: () => makeClock(300),
  }, overrides);
  assert.equal(r1Store.code, 0, JSON.stringify(r1Store));
  assert.equal(readCurrentRelease(releasesRoot)?.version, '1.1.0');

  const r2StoreFail = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env,
    codexOutsideWorkbench: true, readClock: () => makeClock(400),
    onAfterSwitch: () => { throw new Error('simulated post-switch failure with prior current.json'); },
  }, overrides);
  assert.equal(r2StoreFail.outcome, 'rolled-back', JSON.stringify(r2StoreFail));
  assert.equal(readJson(path.join(f.root, 'workbench/ready.json')).version, '1.1.0');
  assert.equal(readCurrentRelease(releasesRoot)?.version, '1.1.0', 'rollback MUST restore current.json to previous 1.1.0');
});

// The only codex commands on the release-store path remove the old plugin (MONO-1221); these fakes ignore them.
const removals = log => fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).join(' '));
const OLD_PLUGIN_REMOVAL = ['plugin remove mono@mono-marketplace', 'plugin marketplace remove mono-marketplace'];

test('MONO-1090 Round 2 #4: direct update with existing current.json and running ChatGPT/codex app-server only removes the old plugin and installs mono-entry', async t => {
  const f = makeFixture(t, 'mono-1090-direct-store-codex-');
  const oldCacheDir = path.join(f.codex, 'plugins/cache/mono-marketplace/mono/1.1.0');
  fs.mkdirSync(path.dirname(oldCacheDir), { recursive: true });
  cloneTree(f.v11.dir, oldCacheDir);
  atomicJson(path.join(oldCacheDir, '.codex-marketplace-install.json'), { revision: f.v11.sha });
  const origToml = '[marketplaces.mono-marketplace]\nsource_type = "git"\nsource = "https://github.com/darkdepot/mono.git"\nref = "v1.1.0"\n';
  fs.writeFileSync(path.join(f.codex, 'config.toml'), origToml);

  const codexLog = path.join(f.tmp, 'codex-direct-calls.jsonl');
  fs.writeFileSync(path.join(f.bin, 'codex'), `#!${process.execPath}
require('fs').appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(0);
`, { mode: 0o755 });

  const runningCodexProcs = () => [
    { pid: 88811, ppid: 1, group: 88811, uid: process.getuid(), state: 'S', procStart: 'T1', procStartEpoch: 1700000000, command: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT' },
    { pid: 88812, ppid: 990, group: 88812, uid: process.getuid(), state: 'S', procStart: 'T1', procStartEpoch: 1700000000, command: '/Users/owner/.linear/local-coding-worker/agent-packages/d42fe18bff3009fe/release/bin/codex app-server' },
  ];
  const overrides = { processes: runningCodexProcs, cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false };

  // Seed v1.1.0 into store (`current.json` now exists!).
  const r1 = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v11.tag, commit: f.v11.sha, home: f.home, env: f.env, sideBySide: true, readClock: () => makeClock(100),
  }, overrides);
  assert.equal(r1.code, 0, JSON.stringify(r1));
  assert.deepEqual(removals(codexLog), OLD_PLUGIN_REMOVAL);
  assert.equal(readCurrentRelease(defaultReleasesRoot(f.home))?.version, '1.1.0');

  // Remove mono-entry so we prove the direct update (WITHOUT codexOutsideWorkbench / sideBySide flags!) re-installs it!
  fs.rmSync(path.join(f.codex, 'skills/mono-entry'), { recursive: true, force: true });

  // Direct update to v1.2.0 WITHOUT passing codexOutsideWorkbench or sideBySide, while ChatGPT + codex app-server run!
  const rDirect = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env, readClock: () => makeClock(200),
  }, overrides);
  assert.equal(rDirect.code, 0, JSON.stringify(rDirect));
  assert.equal(rDirect.outcome, 'installed');
  assert.equal(rDirect.codexDeferred, false);
  assert.equal(rDirect.codexStatus, 'updated');
  assert.equal(rDirect.codexActualVersion, '1.2.0');
  assert.deepEqual(removals(codexLog), [...OLD_PLUGIN_REMOVAL, ...OLD_PLUGIN_REMOVAL], 'never plugin add');
  assert.equal(fs.existsSync(path.join(f.codex, 'skills/mono-entry/SKILL.md')), true, 'direct update MUST install mono-entry');
  assert.equal(fs.readFileSync(path.join(f.codex, 'config.toml'), 'utf8'), origToml, 'legacy config.toml stays untouched');
  assert.equal(fs.readFileSync(path.join(oldCacheDir, 'VERSION'), 'utf8').trim(), '1.1.0', 'legacy 1.1.0 cache stays untouched');
  assert.equal(readCurrentRelease(defaultReleasesRoot(f.home))?.version, '1.2.0');
});

// An old plugin plus a fake `codex` that removes it like the real CLI and records what Mono served at that moment.
function seedOldCodexPlugin(f) {
  const cache = path.join(f.codex, 'plugins/cache/mono-marketplace/mono/1.1.0'), config = path.join(f.codex, 'config.toml');
  const log = path.join(f.tmp, 'codex-calls.jsonl'), entry = path.join(f.codex, 'skills/mono-entry');
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  cloneTree(f.v11.dir, cache);
  fs.writeFileSync(config, 'model = "owner"\n[marketplaces.mono-marketplace]\nsource_type = "git"\nsource = "https://github.com/darkdepot/mono.git"\nref = "v1.1.0"\n');
  fs.writeFileSync(path.join(f.bin, 'codex'), `#!${process.execPath}
const fs = require('fs'), read = file => JSON.parse(fs.readFileSync(file, 'utf8')), args = process.argv.slice(2).join(' ');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, home: process.env.CODEX_HOME,
  entry: read(${JSON.stringify(path.join(entry, 'entry.json'))}).entryVersion, current: read(${JSON.stringify(currentPointerPath(defaultReleasesRoot(f.home)))}).version }) + '\\n');
if (fs.existsSync(${JSON.stringify(path.join(f.tmp, 'codex-broken'))})) { console.error('Error: codex is broken'); process.exit(1); }
if (args === 'plugin remove mono@mono-marketplace') fs.rmSync(${JSON.stringify(path.dirname(cache))}, { recursive: true, force: true });
if (args === 'plugin marketplace remove mono-marketplace') fs.writeFileSync(${JSON.stringify(config)}, 'model = "owner"\\n');
`, { mode: 0o755 });
  const install = (release, sec, extra = {}) => installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config, tag: release.tag, commit: release.sha,
    home: f.home, env: f.env, readClock: () => makeClock(sec), ...extra,
  }, { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false });
  return { cache, config, entry, install, calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [] };
}

function oldPluginPlace(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1221-remove-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const place = path.join(home, '.codex'), config = path.join(place, 'config.toml'), log = path.join(home, 'calls');
  const pack = path.join(place, 'plugins/cache/mono-marketplace/mono/1.1.0'), folder = path.join(place, '.tmp/marketplaces/mono-marketplace');
  const seed = text => { fs.mkdirSync(pack, { recursive: true }); fs.writeFileSync(path.join(pack, 'VERSION'), '1.1.0\n'); fs.writeFileSync(config, text); };
  fs.mkdirSync(path.join(home, 'bin'));
  fs.writeFileSync(path.join(home, 'bin/codex'), `#!/bin/sh\necho "$*" >> "${log}"\n[ "$2" = marketplace ] && rm -rf "${folder}"\nexit 0\n`, { mode: 0o755 });
  const remove = (codexHome = place) => {
    fs.rmSync(log, { force: true });
    const reason = removeOldCodexPlugin(codexHome, { home, root: path.join(home, 'products/mono'), env: { PATH: `${home}/bin:/usr/bin:/bin` } });
    return { reason, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
  };
  return { home, place, config, pack, folder, seed, remove };
}

test('MONO-1221: a plugin list written as an inline table keeps the old plugin, because Codex breaks the file', t => {
  const { config, seed, remove } = oldPluginPlace(t);
  const inline = '# mine\nplugins = { "xyz@other" = {enabled=true}, "mono@mono-marketplace" = {enabled=true} }\n';
  seed(inline);
  const spared = remove();
  assert.match(spared.reason, /оставлен.*plugins = \{/);
  assert.deepEqual(spared.calls, []);
  assert.equal(fs.readFileSync(config, 'utf8'), inline);
  const escaped = '# mine\nplugins = { "mono\\u0040mono-marketplace" = {enabled=true} }\n';
  seed(escaped);
  assert.match(remove().reason ?? '', /оставлен.*plugins = \{/, 'an escaped name is protected too');
  assert.equal(fs.readFileSync(config, 'utf8'), escaped);
  seed('[features]\nplugins = true\n[plugins."mono@mono-marketplace"]\nenabled = true\n');
  assert.deepEqual(remove(), { reason: null, calls: OLD_PLUGIN_REMOVAL }, 'the plugins feature flag is not a plugin list');
});

test('MONO-1221: an open chat bound through the release store keeps the old plugin', t => {
  const { home, place, pack, seed, remove } = oldPluginPlace(t);
  seed('[plugins."mono@mono-marketplace"]\nenabled = true\n');
  const chat = path.join(place, 'sessions/2026/12/25/rollout-2026-12-25T10-00-00-chat-9.jsonl');
  fs.mkdirSync(path.dirname(chat), { recursive: true });
  fs.writeFileSync(chat, '');
  resolveOrBindPackRoot({ releasesRoot: defaultReleasesRoot(home), host: 'codex', profile: place, product: 'mono', sessionId: 'chat-9', env: {}, legacyFallbackPackRoot: pack });
  const bound = remove();
  assert.match(bound.reason ?? '', /его использует задача chat-9$/);
  assert.deepEqual(bound.calls, []);
});

test('MONO-1230: a started task keeps its pack through another case of CODEX_HOME and through a moved plugin folder', t => {
  const { home, place, pack, seed, remove } = oldPluginPlace(t);
  const upper = path.join(home, '.CODEX'), workers = path.join(home, 'products/mono/workers.json');
  const chat = path.join(place, 'sessions/2026/12/25/rollout-2026-12-25T10-00-00-chat-9.jsonl');
  const bind = { releasesRoot: defaultReleasesRoot(home), host: 'codex', profile: place, product: 'mono', sessionId: 'chat-9', env: {}, legacyFallbackPackRoot: pack };
  const guarded = (label, codexHome) => {
    fs.mkdirSync(path.dirname(chat), { recursive: true });
    fs.writeFileSync(chat, '');
    assert.deepEqual([remove(codexHome)].map(({ reason, calls }) => [/задача chat-9$/.test(reason), calls]), [[true, []]], `${label}: chat`);
    fs.rmSync(chat);
    atomicJson(workers, { 'MONO-7': { issue: 'MONO-7', attempt: 1, packRoot: pack } });
    assert.deepEqual([remove(codexHome)].map(({ reason, calls }) => [/задача MONO-7$/.test(reason), calls]), [[true, []]], `${label}: worker`);
    fs.rmSync(workers);
  };
  seed('[plugins."mono@mono-marketplace"]\nenabled = true\n');
  resolveOrBindPackRoot(bind);
  if (fs.existsSync(upper)) guarded('case', upper);
  const mono = path.dirname(pack), moved = path.join(home, 'moved-mono');
  fs.renameSync(mono, moved);
  fs.symlinkSync(moved, mono);
  guarded('moved', place);
});

test('MONO-1230: a plugin and interrupted copies behind a link to another marketplace are left alone', t => {
  const { place, remove } = oldPluginPlace(t);
  const cache = path.join(place, 'plugins/cache'), foreign = path.join(cache, 'other-marketplace/plugin-install-X5pc8M');
  fs.mkdirSync(foreign, { recursive: true });
  fs.symlinkSync(path.dirname(foreign), path.join(cache, 'mono-marketplace'));
  assert.deepEqual(remove(), { reason: null, calls: [] });
  const plugin = path.join(path.dirname(foreign), 'mono/1.1.0');
  fs.mkdirSync(plugin, { recursive: true });
  assert.deepEqual(remove(), { reason: null, calls: [] }, 'codex would remove the foreign plugin through the link');
  assert.deepEqual([foreign, plugin].map(dir => fs.existsSync(dir)), [true, true]);
});

test('MONO-1221: a marketplace folder left after a half-done removal is retried', t => {
  const { place, config, folder, remove } = oldPluginPlace(t);
  fs.mkdirSync(place, { recursive: true });
  fs.writeFileSync(config, '');
  fs.mkdirSync(folder, { recursive: true });
  assert.deepEqual(remove(), { reason: null, calls: OLD_PLUGIN_REMOVAL }, 'the leftover marketplace folder is retried');
  assert.equal(fs.existsSync(folder), false);
  assert.deepEqual(remove().calls, []);
  const copy = path.join(place, 'plugins/cache/mono-marketplace/plugin-install-P5WWR2');
  const foreign = path.join(place, 'plugins/cache/other-marketplace/plugin-install-X5pc8M');
  for (const dir of [copy, foreign]) fs.mkdirSync(path.join(dir, 'mono/0.75.0'), { recursive: true });
  assert.deepEqual(remove(), { reason: null, calls: [] }, 'an interrupted Codex copy needs no codex command');
  assert.deepEqual([copy, foreign].map(dir => fs.existsSync(dir)), [false, true], 'only the Mono copy is removed');
  for (const other of ['[marketplaces.mono-marketplace-dev]', '[plugins."mono@mono-marketplace-dev"]', '[marketplaces.my-mono-marketplace]', '# [marketplaces.mono-marketplace]', 'model = "x" # mono-marketplace']) {
    fs.writeFileSync(config, `${other}\n`);
    assert.deepEqual(remove(), { reason: null, calls: [] }, other);
  }
  for (const own of ['[marketplaces.mono-marketplace]', '[marketplaces."mono-marketplace"]', '[plugins."mono@mono-marketplace"]', 'marketplaces.mono-marketplace.ref = "v1"', 'marketplaces = { mono-marketplace = { ref = "v1" } }']) {
    fs.writeFileSync(config, `${own}\n`);
    assert.deepEqual(remove(), { reason: null, calls: OLD_PLUGIN_REMOVAL }, own);
  }
});

test('MONO-1221: the first install without current.json or flags gives Codex only mono-entry', async t => {
  const f = makeFixture(t, 'mono-1221-clean-');
  const log = path.join(f.tmp, 'codex-calls');
  fs.writeFileSync(path.join(f.bin, 'codex'), `#!/bin/sh\necho "$@" >> "${log}"\n`, { mode: 0o755 });
  const result = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config, tag: f.v11.tag, commit: f.v11.sha,
    home: f.home, env: f.env, readClock: () => makeClock(100),
  }, { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false });
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.codexStatus, 'updated');
  assert.deepEqual(fs.readdirSync(f.codex), ['skills']);
  assert.deepEqual(fs.readdirSync(path.join(f.codex, 'skills')), ['mono-entry']);
  assert.equal(fs.existsSync(log), false, 'no codex command runs when there is no old plugin');
});

test('MONO-1221: an update refreshes the previous entry and current.json first, then removes the old Codex plugin; a repeat changes nothing', async t => {
  const f = makeFixture(t, 'mono-1221-migrate-'), old = seedOldCodexPlugin(f);
  const files = { 'SKILL.md': '# previous entry\n', 'resolve.mjs': '// previous resolver\n' };
  fs.mkdirSync(old.entry, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(old.entry, name), text);
  atomicJson(path.join(old.entry, 'entry.json'), {
    schema: 1, name: 'mono-entry', source: 'darkdepot/mono', entryVersion: '1.1.0', files: entryFileDigests(files),
    pointerPath: currentPointerPath(defaultReleasesRoot(f.home)), resolverScript: path.join(old.entry, 'resolve.mjs'),
  });
  const result = await old.install(f.v12, 100);
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.equal(result.codexDeferredReason, undefined);
  const served = { home: f.codex, entry: CODEX_ENTRY_VERSION, current: '1.2.0' };
  assert.deepEqual(old.calls(), [
    { args: 'plugin remove mono@mono-marketplace', ...served }, { args: 'plugin marketplace remove mono-marketplace', ...served },
  ]);
  assert.equal(fs.existsSync(old.cache), false);
  assert.equal(fs.readFileSync(old.config, 'utf8'), 'model = "owner"\n');
  const skill = fs.readFileSync(path.join(old.entry, 'SKILL.md'), 'utf8');
  assert.match(skill, /description: .*tech-evaluation.*orchestrator/);
  assert.deepEqual(fs.readdirSync(path.join(f.codex, 'skills')), ['mono-entry'], 'the previous entry is recognized as ours, no backup copy');

  const before = fs.readFileSync(path.join(old.entry, 'entry.json'), 'utf8');
  assert.equal((await old.install(f.v12, 200)).code, 0);
  assert.equal(old.calls().length, 2);
  assert.equal(fs.readFileSync(path.join(old.entry, 'entry.json'), 'utf8'), before);
});

test('MONO-1221: a started task or a broken codex keeps the old plugin until the next update, and the update still succeeds', async t => {
  const f = makeFixture(t, 'mono-1221-live-'), old = seedOldCodexPlugin(f);
  const resolve = sessionId => resolveCodexTaskPack({ home: f.home, codexHome: f.codex, sessionId, env: {} });
  assert.equal(resolve('chat-1').packRoot, old.cache);
  const chat = path.join(f.codex, 'sessions/2026/12/25/rollout-2026-12-25T10-00-00-chat-1.jsonl');
  fs.mkdirSync(path.dirname(chat), { recursive: true });
  fs.writeFileSync(chat, '');
  const kept = async (release, sec, reason, extra) => {
    const result = await old.install(release, sec, extra);
    assert.equal(result.code, 0, JSON.stringify(result));
    assert.equal(result.outcome, 'installed');
    assert.equal(result.codexStatus, 'updated');
    assert.match(result.codexDeferredReason, reason);
    assert.equal(fs.existsSync(old.cache), true);
  };
  await kept(f.v11, 100, /оставлен до следующего обновления: его использует задача chat-1$/);
  assert.deepEqual(old.calls(), []);
  assert.equal(resolve('chat-1').packRoot, old.cache, 'the started task keeps its version');
  assert.notEqual(resolve('chat-2').packRoot, old.cache, 'a new task takes the active release');

  fs.rmSync(chat);
  // Registered after the catalog check: a worker may write to the temporary folder that holds this fixture.
  const onAfterDecision = () => atomicJson(path.join(f.root, 'workers.json'), { 'MONO-7': { issue: 'MONO-7', attempt: 1, packRoot: old.cache } });
  await kept(f.v12, 200, /его использует задача MONO-7$/, { onAfterDecision });
  assert.deepEqual(old.calls(), []);

  atomicJson(path.join(f.root, 'workers.json'), {});
  fs.writeFileSync(path.join(f.tmp, 'codex-broken'), '');
  await kept(f.v12, 300, /не удалён, повтор при следующем обновлении: Error: codex is broken$/);
  fs.rmSync(path.join(f.tmp, 'codex-broken'));
  assert.equal((await old.install(f.v12, 400)).codexDeferredReason, undefined);
  assert.equal(fs.existsSync(old.cache), false);
});

test('MONO-1090 Codex via release store: installs Codex immediately even while ChatGPT and Linear codex app-server run (no deferral, 0 codex CLI calls), keeping deferral only when store is unavailable', async t => {
  const f = makeFixture(t, 'mono-1090-codex-store-');
  // Seed an older 1.1.0 Codex plugin cache to prove it stays 100% untouched for running sessions.
  const oldCacheDir = path.join(f.codex, 'plugins/cache/mono-marketplace/mono/1.1.0');
  fs.mkdirSync(path.dirname(oldCacheDir), { recursive: true });
  cloneTree(f.v11.dir, oldCacheDir);
  atomicJson(path.join(oldCacheDir, '.codex-marketplace-install.json'), { revision: f.v11.sha });
  fs.writeFileSync(path.join(f.codex, 'config.toml'), '[marketplaces.mono-marketplace]\nsource_type = "git"\nsource = "https://github.com/darkdepot/mono.git"\nref = "v1.1.0"\n');

  // Record any codex CLI call — MUST remain 0 on the release-store path!
  const codexLog = path.join(f.tmp, 'codex-calls.jsonl');
  fs.writeFileSync(path.join(f.bin, 'codex'), `#!${process.execPath}
require('fs').appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(0);
`, { mode: 0o755 });

  // Both ChatGPT Desktop AND Linear worker's `codex app-server` are actively running!
  const runningCodexProcs = () => [
    { pid: 88801, ppid: 1, group: 88801, uid: process.getuid(), state: 'S', procStart: 'T1', procStartEpoch: 1700000000, command: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT' },
    { pid: 88802, ppid: 990, group: 88802, uid: process.getuid(), state: 'S', procStart: 'T1', procStartEpoch: 1700000000, command: '/Users/owner/.linear/local-coding-worker/agent-packages/d42fe18bff3009fe/release/bin/codex app-server' },
  ];
  const overrides = { processes: runningCodexProcs, cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false };

  // 1. Store path + running ChatGPT/codex app-server -> Codex installed immediately (NOT deferred)!
  const r1 = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v11.tag, commit: f.v11.sha, home: f.home, env: f.env, codexOutsideWorkbench: true, readClock: () => makeClock(100),
  }, overrides);
  assert.equal(r1.code, 0, JSON.stringify(r1));
  assert.equal(r1.outcome, 'installed');
  assert.equal(r1.codexDeferred, false, 'store path MUST NOT defer Codex even with ChatGPT and codex app-server running');
  assert.equal(r1.codexStatus, 'updated');
  assert.equal(r1.codexActualVersion, '1.1.0');
  const codexPlace1 = r1.places.find(p => p.kind === 'codex');
  assert.equal(codexPlace1?.verified, true);
  assert.equal(codexPlace1?.mode, 'side-by-side');
  assert.equal(codexPlace1?.actual, '1.1.0');
  assert.equal(fs.existsSync(path.join(f.codex, 'skills/mono-entry/SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(f.codex, 'skills/mono-entry/resolve.mjs')), true);
  assert.deepEqual(removals(codexLog), OLD_PLUGIN_REMOVAL);

  // Bind task A on v1.1.0 through mono-entry/codex-entry, then upgrade to v1.2.0 while ChatGPT + codex app-server keep running!
  const taskA = resolveCodexTaskPack({ home: f.home, codexHome: f.codex, product: 'mono', sessionId: 'review-a', env: {} });
  assert.equal(taskA.version, '1.1.0');

  const r2 = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env, codexOutsideWorkbench: true, readClock: () => makeClock(200),
  }, overrides);
  assert.equal(r2.code, 0, JSON.stringify(r2));
  assert.equal(r2.codexDeferred, false);
  assert.equal(r2.codexStatus, 'updated');
  assert.equal(r2.codexActualVersion, '1.2.0');
  assert.deepEqual(removals(codexLog), [...OLD_PLUGIN_REMOVAL, ...OLD_PLUGIN_REMOVAL]);
  assert.equal(fs.readFileSync(path.join(oldCacheDir, 'VERSION'), 'utf8').trim(), '1.1.0', 'legacy 1.1.0 cache stays intact');

  // Verify release-side checkReady / verifyWorkbenchRelease accepts side-by-side Codex with 0 codex CLI calls!
  const pack12 = fs.realpathSync(r2.workbench.packRoots.claude);
  const { verifyWorkbenchRelease: verify12 } = await import(path.join(pack12, 'scripts/workbench-install.mjs'));
  assert.doesNotThrow(() => verify12(
    { home: f.home, root: f.root, config: f.config, env: f.env, required: true },
    r2, f.v12.version, f.v12.sha,
  ));
  assert.equal(removals(codexLog).length, 4, 'verifyWorkbenchRelease must not run codex CLI for side-by-side Codex');

  // Task A stays pinned on 1.1.0; new task B resolves immediately to 1.2.0!
  assert.equal(resolveCodexTaskPack({ home: f.home, codexHome: f.codex, product: 'mono', sessionId: 'review-a', env: {} }).version, '1.1.0');
  assert.equal(resolveCodexTaskPack({ home: f.home, codexHome: f.codex, product: 'mono', sessionId: 'review-b', env: {} }).version, '1.2.0');

  // 2. Legacy plugin-cache path (only when release store is unavailable): deferral still applies while ChatGPT/codex runs!
  const rLegacy = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env,
    codexOutsideWorkbench: true, disableReleaseStore: true, readClock: () => makeClock(300),
  }, overrides);
  assert.equal(rLegacy.code, 0, JSON.stringify(rLegacy));
  assert.equal(rLegacy.codexDeferred, true, 'legacy plugin-cache path without store keeps deferral when ChatGPT/codex runs');
  assert.equal(rLegacy.codexStatus, 'deferred');
});

test('MONO-1133: installPack refreshes only verified Mono-owned mono-entry in selected profiles, honors --profile and --remove-place, and reports profile refresh errors as warnings', async t => {
  const f = makeFixture(t, 'mono-1133-pack-refresh-');
  const overrides = { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false };
  const initProfile = dir => {
    fs.mkdirSync(path.join(dir, 'plugins/marketplaces/mono-marketplace'), { recursive: true });
    atomicJson(path.join(dir, 'settings.json'), {
      extraKnownMarketplaces: { 'mono-marketplace': { source: { source: 'github', repo: 'darkdepot/mono' }, autoUpdate: false } },
    });
    atomicJson(path.join(dir, 'plugins/known_marketplaces.json'), {
      'mono-marketplace': { source: { source: 'github', repo: 'darkdepot/mono' }, autoUpdate: false },
    });
    atomicJson(path.join(dir, 'plugins/installed_plugins.json'), { plugins: {} });
  };
  const customProfile = path.join(f.tmp, 'custom-claude');
  const removedProfile = path.join(f.tmp, 'removed-claude');
  const foreignProfile = path.join(f.home, '.claude-foreign');
  for (const dir of [customProfile, removedProfile, foreignProfile]) initProfile(dir);

  // Initial install remembers removedProfile; then v1.2.0 removes it via --remove-place and adds --profile customProfile.
  const r1 = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v11.tag, commit: f.v11.sha, home: f.home, env: f.env,
    profiles: [removedProfile], sideBySide: true, readClock: () => makeClock(100),
  }, overrides);
  assert.equal(r1.code, 0, JSON.stringify(r1));

  const seedOlderOwn = profileDir => {
    installClaudeStableEntry({ home: f.home, profileDir });
    const metaPath = path.join(claudeEntryDir(profileDir), 'entry.json');
    atomicJson(metaPath, { ...readJson(metaPath), entryVersion: '1.0.0' });
  };
  seedOlderOwn(f.claude);
  seedOlderOwn(customProfile);
  seedOlderOwn(removedProfile);

  // Foreign mono-entry with spoofed entry.json + extra file must stay untouched by installPack.
  const foreignEntry = claudeEntryDir(foreignProfile);
  fs.mkdirSync(foreignEntry, { recursive: true });
  fs.writeFileSync(path.join(foreignEntry, 'SKILL.md'), '# custom user mono-entry\n');
  fs.writeFileSync(path.join(foreignEntry, 'user.txt'), 'do not touch\n');
  atomicJson(path.join(foreignEntry, 'entry.json'), {
    schema: 1, host: 'claude', name: 'mono-entry', source: 'darkdepot/mono', entryVersion: '1.0.0',
    pointerPath: currentPointerPath(f.home), resolverScript: claudeEntryResolverPath(foreignProfile),
    installedAt: '2026-12-22T00:00:00.000Z',
  });

  // Lock f.claude/skills so its entrypoint refresh fails while customProfile still updates and install succeeds.
  const lockedSkills = path.join(f.claude, 'skills');
  fs.chmodSync(lockedSkills, 0o500);
  t.after(() => { try { fs.chmodSync(lockedSkills, 0o700); } catch {} });

  const r2 = await installPack({
    root: f.root, productsRoot: f.products, repo: f.repo, config: f.config,
    tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env,
    profiles: [customProfile], removePlaces: [removedProfile], sideBySide: true, readClock: () => makeClock(200),
  }, overrides);
  fs.chmodSync(lockedSkills, 0o700);

  assert.equal(r2.code, 0, JSON.stringify(r2));
  assert.equal(r2.outcome, 'installed');
  assert.equal(r2.entrypointWarnings?.length, 1, JSON.stringify(r2.entrypointWarnings));
  assert.equal(r2.entrypointWarnings[0].place, f.claude);
  assert.equal(readJson(path.join(claudeEntryDir(customProfile), 'entry.json')).entryVersion, HOST_ENTRY_VERSION);
  assert.equal(readJson(path.join(claudeEntryDir(removedProfile), 'entry.json')).entryVersion, '1.0.0');
  assert.equal(fs.readFileSync(path.join(foreignEntry, 'SKILL.md'), 'utf8'), '# custom user mono-entry\n');
  assert.equal(fs.readFileSync(path.join(foreignEntry, 'user.txt'), 'utf8'), 'do not touch\n');
  assert.equal(fs.readdirSync(path.dirname(foreignEntry)).filter(name => name.startsWith('mono-entry.backup-')).length, 0);
});

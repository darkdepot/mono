import './test-fixtures/decision-home.mjs';
import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installPack, startDetachedInstall } from './pack-install.mjs';
import { fixtureGitEnv, fixtureProduct, registryPath } from './fixtures/workbench.mjs';
import {
  JQ_DEFAULT_BIN,
  U3_REFUSAL_GUIDANCE,
  atomicJson,
  buildU3HookEntry,
  classifySession,
  hasValidAdoption,
  installBoundaryScript,
  isTaggedU3Entry,
  isU12DeliveryBanEntry,
  manifestPath,
  operationPath,
  probeRootFor,
  publicationPath,
  readProbeManifest,
  readPublication,
  readTestRegistry,
  readU4Bundle,
  recordAdoption,
  reserveTestSession,
  resolveSessionPublication,
  retireTestSession,
  testRegistryPath,
  upsertSettingsHook,
} from './workbench-publication.mjs';
import {
  ADAPTER_RELATIVE_FILES,
  checkOperationEntryBan,
  closeOperation,
  computeAdapterHashes,
  createOperation,
  evaluateActiveWindow,
  evaluateAdapterRecovery,
  executeThroughAdapter,
  inspectSessionTurnBoundary,
  markOperationCollected,
  pub0ReservePath,
  publishRollbackPublication,
  readMonotonicClock,
  readOperation,
  recordRollbackIntent,
  resolveCrashRecoveryAction,
  restorePub0Pointer,
  selectTransitioningSessions,
  swapReadyForwardFromPub0,
  unlockDirTree,
  updateOperation,
  verifyAdapterIntegrity,
  verifyHelperReceiptOnce,
  verifyPostSwitchSelection,
  waitForOperationBoundary,
} from './workbench-operation.mjs';
import { evaluateBoundary } from './workbench-boundary.mjs';
import {
  cleanupLabeledProbe,
  prepareLabeledProbe,
  prepareProbeBaseline,
  recordControlledFault,
  recordControlledFaultProvenRead,
  rollbackProbeToBaseline,
  terminateLabeledProbe,
} from './workbench-probe.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOOT_A = '11111111-2222-3333-4444-555555555555';
const BOOT_B = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const FREQ = 1_000_000n; // 1 tick = 1 usec for clean test math

function makeClock(sec, bootUuid = BOOT_A) {
  return { ticks: (BigInt(sec) * FREQ).toString(), freq: FREQ.toString(), bootUuid };
}

function shaFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function writeSessionFile(configDir, pid, record) {
  const file = path.join(configDir, 'sessions', `${pid}.json`);
  atomicJson(file, record);
  return file;
}

function projectKey(cwd) {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9-]/gu, '-');
}

function writeJournal(configDir, cwd, claudeId, rows) {
  const dir = path.join(configDir, 'projects', projectKey(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${claudeId}.jsonl`);
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

function appendJournal(file, rows) {
  fs.appendFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
}

function makeFakeEnv(t, prefix = 'mono-t4-') {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => {
    const probes = path.join(tmp, 'home/.mono-agent-workflow/workbench-probes');
    if (fs.existsSync(probes)) unlockDirTree(probes);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  const bin = path.join(tmp, 'bin');
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const product = path.join(home, 'Mono');
  const claude = path.join(home, '.claude');
  const depot = path.join(home, '.claude-depot');
  const codex = path.join(home, '.codex');
  for (const d of [home, repo, bin, root, path.join(product, '.agents'), claude, depot, codex]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const env = {
    ...cleanEnv,
    ...fixtureGitEnv,
    HOME: home,
    CLAUDE_CONFIG_DIR: '',
    CODEX_HOME: codex,
    PATH: [bin, process.env.PATH].join(path.delimiter),
    PACK_E2E: tmp,
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  for (const name of ['templates', 'agents']) {
    fs.cpSync(path.join(REPO_ROOT, name), path.join(repo, name), { recursive: true });
  }
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'scripts'), path.join(repo, 'scripts'), {
    recursive: true,
    verbatimSymlinks: true,
    filter: src => !src.split(path.sep).some(p => ['fixtures', 'test-fixtures'].includes(p)) && !src.endsWith('.test.mjs'),
  });
  fs.mkdirSync(path.join(repo, 'references'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'references/qa-recipes.md'), path.join(repo, 'references/qa-recipes.md'));
  fs.mkdirSync(path.join(repo, 'skills/ship'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'skills/ship/SKILL.md'), '# Ship\n');

  const releases = {};
  for (const version of ['1.1.0', '1.2.0', '1.3.0']) {
    fs.writeFileSync(path.join(repo, 'VERSION'), `${version}\n`);
    git('add', '.');
    git('commit', '-qm', version);
    git('tag', `v${version}`);
    const folder = path.join(tmp, 'rel-' + version);
    fs.mkdirSync(folder);
    execFileSync('tar', ['-xf', '-', '-C', folder], {
      input: execFileSync('git', ['archive', `v${version}`], { cwd: repo, env, maxBuffer: 32 * 1024 * 1024 }),
    });
    releases[`v${version}`] = { folder, version, sha: git('rev-parse', 'HEAD') };
  }
  atomicJson(path.join(tmp, 'releases.json'), releases);
  atomicJson(path.join(tmp, 'fault.json'), {});
  atomicJson(path.join(root, 'control.json'), { state: 'idle' });
  atomicJson(path.join(root, 'workers.json'), {});
  const config = path.join(product, '.agents/mono-workflow.config.json');
  atomicJson(config, { projectName: 'Mono Agent Workflow', linearTeam: 'Mono', qa: { beforeMerge: false } });
  atomicJson(registryPath(root), [fixtureProduct(product, 'mono-agent-workflow', 0, 'Mono')]);

  const fakeCli = `#!${process.execPath}
const fs=require('fs'),path=require('path');
const tmp=process.env.PACK_E2E,args=process.argv.slice(2),tool=path.basename(process.argv[1]);
const read=p=>JSON.parse(fs.readFileSync(p,'utf8')),write=(p,v)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,JSON.stringify(v))};
const profile=tool==='claude'?process.env.CLAUDE_CONFIG_DIR||path.join(process.env.HOME,'.claude'):process.env.CODEX_HOME;
const releases=read(path.join(tmp,'releases.json')),fault=read(path.join(tmp,'fault.json'));
const installed=()=>{if(tool==='claude')return read(path.join(profile,'plugins/installed_plugins.json')).plugins['mono@mono-marketplace'][0].installPath; const v=/ref = "([^"]+)"/.exec(fs.readFileSync(path.join(profile,'config.toml'),'utf8'))[1];return path.join(profile,'plugins/cache/mono-marketplace/mono',releases[v].version)};
if(args[0]==='-p'&&tool==='claude'){console.log(JSON.stringify({type:'system',subtype:'init',plugins:[{name:'mono',path:installed(),source:'mono@mono-marketplace'}],skills:['mono:ship']}));console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'OK'}));process.exit(0)}
if(args[0]==='exec'){console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({skill:'mono:ship',path:path.join(installed(),'skills/ship/SKILL.md')})}}));process.exit(0)}
if(tool==='claude'){
 if(args[1]==='marketplace'&&args[2]==='add'){const sf=path.join(profile,'settings.json'),prev=fs.existsSync(sf)?read(sf):{};write(sf,{...prev,extraKnownMarketplaces:{...prev.extraKnownMarketplaces,'mono-marketplace':{source:{source:'github',repo:'darkdepot/mono'}}}});write(path.join(profile,'plugins/known_marketplaces.json'),{'mono-marketplace':{source:{source:'github',repo:'darkdepot/mono'}}});process.exit(0)}
 if(args[1]==='list'){console.log('{}');process.exit(0)}
 if(args[1]==='marketplace'){process.exit(0)}
 const a=read(path.join(profile,'settings.json')).extraKnownMarketplaces['mono-marketplace'].source.ref;
 if(fault.failRef===a && (!fault.failProfile || profile.endsWith(fault.failProfile)))process.exit(17);
 const r=releases[a],dest=path.join(profile,'plugins/cache/mono-marketplace/mono',r.version);
 fs.rmSync(dest,{recursive:true,force:true});fs.mkdirSync(path.dirname(dest),{recursive:true});fs.cpSync(r.folder,dest,{recursive:true,verbatimSymlinks:true});
 const old=fs.existsSync(path.join(profile,'plugins/installed_plugins.json'))?read(path.join(profile,'plugins/installed_plugins.json')).plugins:{};
 write(path.join(profile,'plugins/installed_plugins.json'),{version:2,plugins:{...old,'mono@mono-marketplace':[{scope:'user',installPath:dest,version:r.version,gitCommitSha:r.sha}]}});
 process.exit(0);
}
if(args[1]==='marketplace'){if(args[2]==='remove'){if(fs.existsSync(path.join(profile,'config.toml')))fs.unlinkSync(path.join(profile,'config.toml'));process.exit(0)}const ref=args[args.indexOf('--ref')+1];fs.mkdirSync(profile,{recursive:true});fs.writeFileSync(path.join(profile,'config.toml'),'[marketplaces.mono-marketplace]\\nsource_type = "git"\\nsource = "https://github.com/darkdepot/mono.git"\\nref = "'+ref+'"\\n');process.exit(0)}
if(args[1]==='list'){let list=[];if(fs.existsSync(path.join(profile,'config.toml'))){const f=installed();if(fs.existsSync(f))list=[{pluginId:'mono@mono-marketplace',enabled:true,version:fs.readFileSync(path.join(f,'VERSION'),'utf8').trim(),source:{source:'local',path:f}}]}console.log(JSON.stringify({installed:list}));process.exit(0)}
const folder=installed(),v=path.basename(folder),r=releases['v'+v];
fs.rmSync(path.join(profile,'plugins/cache/mono-marketplace/mono'),{recursive:true,force:true});fs.mkdirSync(path.dirname(folder),{recursive:true});fs.cpSync(r.folder,folder,{recursive:true,verbatimSymlinks:true});
write(path.join(folder,'.codex-marketplace-install.json'),{revision:r.sha,ref_name:'v'+v});
console.log(JSON.stringify({plugin:{installPath:folder}}));
`;
  for (const name of ['claude', 'codex']) {
    fs.writeFileSync(path.join(bin, name), fakeCli);
    fs.chmodSync(path.join(bin, name), 0o755);
  }
  for (const dir of [claude, depot]) {
    atomicJson(path.join(dir, 'settings.json'), { customForeignKey: 'keep-me' });
    atomicJson(path.join(dir, 'plugins/installed_plugins.json'), { version: 2, plugins: {} });
  }
  const runInstall = (tag, extra = {}) => installPack(
    { root, repo, tag, config, home, env, profiles: [depot], checkLiveClaudeAlive: false, ...extra },
    { processes: () => [], cwdOf: () => product, restartWatcher: async () => {} },
  );
  return { tmp, home, repo, bin, root, product, config, claude, depot, codex, env, releases, runInstall };
}

test('T4.1: Single machine operation record (linkSync), concurrent refusal in every phase, dead recovery, detached CLI, and crash-recovery decision table', t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-t4-op-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'mono-root');
  fs.mkdirSync(root, { recursive: true });

  // 1. Atomic creation via linkSync and single-writer ID verification.
  const first = createOperation(root, {
    id: 'op-live-1',
    tag: 'v1.2.0',
    version: '1.2.0',
    sha: 'a'.repeat(40),
    profiles: ['claude', 'claude-depot'],
    installer: { pid: process.pid, procStart: 'now', processGroup: process.pid },
    bootUuid: BOOT_A,
    isPidAlive: () => true,
  });
  assert.equal(first.created, true);
  assert.equal(first.operation.phase, 'waiting');
  assert.equal(first.operation.holdU3, false);
  assert.equal(first.operation.locksTaken, false);
  assert.throws(() => updateOperation(root, 'op-wrong-id', op => { op.phase = 'locks'; }), /не совпадает номер операции/);

  // 2. Concurrent second launch fails with open operation ID in EVERY active phase without changing disk.
  for (const phase of ['waiting', 'locks', 'replace', 'pointer', 'rollback', 'collecting']) {
    updateOperation(root, 'op-live-1', op => { op.phase = phase; });
    const beforeBytes = fs.readFileSync(operationPath(root), 'utf8');
    assert.throws(
      () => createOperation(root, {
        id: 'op-second',
        tag: 'v1.3.0',
        version: '1.3.0',
        sha: 'b'.repeat(40),
        isPidAlive: () => true,
      }),
      err => err.code === 'EOPOPEN' && err.operationId === 'op-live-1' && err.message.includes('op-live-1'),
      `concurrent launch must fail in phase ${phase}`,
    );
    assert.equal(fs.readFileSync(operationPath(root), 'utf8'), beforeBytes, `operation.json must stay untouched in phase ${phase}`);
  }

  // 3. Dead waiting operation (never locked or replaced) is closed as not-installed by next launch.
  updateOperation(root, 'op-live-1', op => {
    op.phase = 'waiting';
    op.locksTaken = false;
    op.startedReplacement = false;
    op.rollbackIntent = null;
  });
  const afterDeadWait = createOperation(root, {
    id: 'op-live-2',
    tag: 'v1.3.0',
    version: '1.3.0',
    sha: 'b'.repeat(40),
    isPidAlive: () => false,
  });
  assert.equal(afterDeadWait.created, true);
  assert.equal(afterDeadWait.operation.id, 'op-live-2');

  // 4. Dead rollback-incomplete («возврат не завершён»): next launch continues THAT rollback with same N+1 and does NOT install its own tag!
  recordRollbackIntent(root, 'op-live-2', { reason: 'сбой сверки', publicationNumber: 4, attempt: 1, priorVersion: '1.2.0' });
  updateOperation(root, 'op-live-2', op => { op.outcome = 'rollback-incomplete'; });
  const resumed = createOperation(root, {
    id: 'op-new-tag',
    tag: 'v1.4.0',
    version: '1.4.0',
    sha: 'c'.repeat(40),
    isPidAlive: () => false,
  });
  assert.equal(resumed.created, false);
  assert.equal(resumed.resumedIncompleteRollback, true);
  assert.equal(resumed.operation.id, 'op-live-2');
  assert.equal(resumed.operation.rollbackIntent.publicationNumber, 4);

  // Immutability of rollbackIntent direction & N+1 across repeat calls.
  const again = recordRollbackIntent(root, 'op-live-2', { reason: 'другая причина', publicationNumber: 99, attempt: 2 });
  assert.equal(again.rollbackIntent.publicationNumber, 4);
  assert.equal(again.rollbackIntent.reason, 'сбой сверки');
  assert.equal(again.rollbackIntent.attempt, 2);
  closeOperation(root, 'op-live-2', { outcome: 'rolled-back', collected: true, removeActiveFile: true });

  // 5. Detached launch returns operationId immediately, and pack-install.mjs no longer contains "rerun to recover".
  const packInstallSource = fs.readFileSync(path.join(REPO_ROOT, 'scripts/pack-install.mjs'), 'utf8');
  assert.doesNotMatch(packInstallSource, /rerun to recover/u);
  const detached = startDetachedInstall(['--help'], { root, tag: 'v1.2.0', version: '1.2.0', profiles: ['claude'] });
  assert.equal(detached.code, 0);
  assert.equal(detached.started, true);
  assert.ok(detached.operationId);
  const statusCli = spawnSync(process.execPath, [
    path.join(REPO_ROOT, 'scripts/pack-install.mjs'),
    '--root', root,
    '--operation-status', detached.operationId,
  ], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(statusCli.status, 0, statusCli.stderr);
  assert.equal(JSON.parse(statusCli.stdout).operationId, detached.operationId);
  closeOperation(root, detached.operationId, { outcome: 'not-installed', removeActiveFile: true });

  // 6. Crash recovery decision table («Фаза отката в файле» + «Не сошлось после исхода»).
  assert.equal(resolveCrashRecoveryAction({
    operation: { startedReplacement: false, rollbackIntent: null, outcome: null, readyAt: null },
    placesMatchPreOp: true, pointerMatchesPreOp: true,
  }).action, 'close-not-installed');
  assert.equal(resolveCrashRecoveryAction({
    operation: { startedReplacement: true, rollbackIntent: null, outcome: null, readyAt: null, publicationNumber: 2 },
    placesMatchPreOp: false, pointerMatchesPreOp: true,
  }).action, 'record-rollback-intent-and-rollback');
  const afterIntent = resolveCrashRecoveryAction({
    operation: { rollbackIntent: { publicationNumber: 3 }, outcome: null, readyAt: null },
    progress: { phase: 'install' },
  });
  assert.equal(afterIntent.action, 'rollback');
  assert.equal(afterIntent.publicationNumber, 3);
  assert.equal(afterIntent.syncTagPhase, true);
  const afterOutcomeMatch = resolveCrashRecoveryAction({
    operation: { outcome: 'rolled-back', readyAt: null },
    placesMatchTarget: true, pointerMatchesTarget: true,
  });
  assert.equal(afterOutcomeMatch.action, 'finish-finalization');
  assert.equal(afterOutcomeMatch.needsReplacement, false);
  const afterOutcomeMismatchFwd = resolveCrashRecoveryAction({
    operation: { outcome: 'installed', readyAt: null },
    placesMatchTarget: false, pointerMatchesTarget: true,
  });
  assert.equal(afterOutcomeMismatchFwd.action, 'mismatch-after-outcome');
  assert.equal(afterOutcomeMismatchFwd.restorePauseFirst, true);
  assert.equal(afterOutcomeMismatchFwd.nextAfterPause, 'rollback');
  const afterOutcomeMismatchRb = resolveCrashRecoveryAction({
    operation: { outcome: 'rolled-back', readyAt: null },
    placesMatchTarget: false, pointerMatchesTarget: true,
  });
  assert.equal(afterOutcomeMismatchRb.action, 'mismatch-after-outcome');
  assert.equal(afterOutcomeMismatchRb.nextAfterPause, 'rollback-incomplete');
  const afterReadyAt = resolveCrashRecoveryAction({
    operation: { outcome: 'rolled-back', readyAt: '2026-12-21T00:00:00.000Z' },
    progress: { phase: 'rollback' },
  });
  assert.equal(afterReadyAt.action, 'finish-tag-outcome');
  assert.equal(afterReadyAt.needsReplacement, false);
  assert.equal(afterReadyAt.writeTagOutcome, true);
});

test('T4.2: U5 operation boundary (live busy chat, growing subagent, dead non-holding, 30-min U2 clock report, single helper acceptance) and U3 hold', async t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-t4-u5-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const claude = path.join(home, '.claude');
  const product = path.join(home, 'Mono');
  for (const d of [home, root, claude, product]) fs.mkdirSync(d, { recursive: true });

  // 1. Dead/process-less chat does NOT hold even if its journal has an open tool_use.
  const deadJournal = writeJournal(claude, product, 'dead-orch', [
    { type: 'user', sessionId: 'dead-orch', cwd: product, timestamp: '2026-12-20T10:00:00.000Z', message: { content: 'веди проекты Mono' } },
    { type: 'assistant', sessionId: 'dead-orch', cwd: product, timestamp: '2026-12-20T10:00:01.000Z', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu-dead', name: 'Agent', input: {} }] } },
  ]);
  writeSessionFile(claude, 999901, { sessionId: 'dead-orch', cwd: product, procStart: Date.now() - 60_000, version: '2.1.300' });
  const deadCheck = inspectSessionTurnBoundary({
    configDir: claude, claudeId: 'dead-orch', journalFile: deadJournal, checkAlive: true, isPidAlive: () => false,
  });
  assert.equal(deadCheck.holding, false);
  assert.equal(deadCheck.alive, false);

  // 2. Live busy chat with in-flight Agent/Task holds; 30-min U2 clock report writes holders without switching or killing.
  const busyJournal = writeJournal(claude, product, 'busy-orch', [
    { type: 'user', sessionId: 'busy-orch', cwd: product, timestamp: '2026-12-20T10:00:00.000Z', message: { content: 'веди проекты Mono' } },
    { type: 'assistant', sessionId: 'busy-orch', cwd: product, timestamp: '2026-12-20T10:00:01.000Z', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'order-1', name: 'Agent', input: { prompt: 'work' } }] } },
  ]);
  writeSessionFile(claude, 555001, { sessionId: 'busy-orch', cwd: product, procStart: Date.now() - 60_000, version: '2.1.300' });
  const op = createOperation(root, { id: 'op-u5-1', tag: 'v1.2.0', version: '1.2.0', sha: 'a'.repeat(40), isPidAlive: () => true }).operation;

  // Unreadable clock must NEVER trigger 30-minute report.
  const noClockRes = await waitForOperationBoundary({
    root, opId: op.id,
    sessions: [{ claudeId: 'busy-orch', profile: 'claude', configDir: claude, journalFile: busyJournal }],
    readClock: () => { throw new Error('sysctl unavailable'); },
    pollIntervalMs: 0, maxPolls: 2, isPidAlive: pid => pid === 555001,
  });
  assert.equal(noClockRes.ready, false);
  assert.equal(noClockRes.reported, false);

  // MONO-1061: transient clock glitch at startup/readyAt retries and backfills baseClock once healthy.
  let glitchCalls = 0;
  const retryRead = readMonotonicClock({
    readClock: () => {
      glitchCalls++;
      if (glitchCalls === 1) throw new Error('ETIMEDOUT');
      return makeClock(150);
    },
    retries: 2,
  });
  assert.equal(retryRead.ok, true);
  assert.equal(glitchCalls, 2);
  let waitGlitchCalls = 0;
  const glitchRoot = path.join(tmp, 'glitch-root');
  fs.mkdirSync(path.join(glitchRoot, 'workbench'), { recursive: true });
  const opGlitch = createOperation(glitchRoot, { id: 'op-u5-glitch', tag: 'v1.2.0', version: '1.2.0', sha: 'a'.repeat(40), isPidAlive: () => true }).operation;
  const recoveredWait = await waitForOperationBoundary({
    root: glitchRoot, opId: opGlitch.id,
    sessions: [{ claudeId: 'busy-orch', profile: 'claude', configDir: claude, journalFile: busyJournal }],
    readClock: () => {
      waitGlitchCalls++;
      if (waitGlitchCalls <= 3) throw new Error('ETIMEDOUT');
      return makeClock(waitGlitchCalls === 4 ? 100 : 1901);
    },
    pollIntervalMs: 0, maxPolls: 3, isPidAlive: pid => pid === 555001,
  });
  assert.equal(recoveredWait.reported, true, 'waitForOperationBoundary must backfill baseClock after initial clock failure');
  assert.ok(readOperation(glitchRoot).waitingSinceClock, 'waitingSinceClock must be backfilled once clock recovers');

  // Readable U2 clock reaching 1800s writes holders list & waitingReportAt without force-killing.
  let tickSec = 100;
  let reportPayload = null;
  const waited30m = await waitForOperationBoundary({
    root, opId: op.id,
    sessions: [{ claudeId: 'busy-orch', profile: 'claude', configDir: claude, journalFile: busyJournal }],
    readClock: () => { const c = makeClock(tickSec); tickSec += 1801; return c; },
    pollIntervalMs: 0, maxPolls: 2, isPidAlive: pid => pid === 555001,
    onReport: payload => { reportPayload = payload; },
  });
  assert.equal(waited30m.ready, false);
  assert.equal(waited30m.reported, true);
  assert.equal(reportPayload.holders[0].claudeId, 'busy-orch');
  assert.equal(readOperation(root).holders[0].claudeId, 'busy-orch');
  assert.ok(readOperation(root).waitingReportAt);

  // 3. Growing subagent journal keeps holding until growth stops and turn ends.
  const subDir = path.join(path.dirname(busyJournal), 'busy-orch', 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const subFile = path.join(subDir, 'agent-1.jsonl');
  fs.writeFileSync(subFile, JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'working' }] } }) + '\n');
  appendJournal(busyJournal, [
    { type: 'user', sessionId: 'busy-orch', cwd: product, timestamp: '2026-12-20T10:00:05.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'order-1', content: 'done' }] } },
    { type: 'assistant', sessionId: 'busy-orch', cwd: product, timestamp: '2026-12-20T10:00:06.000Z', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Accepted' }] } },
  ]);
  // Sample 1 sees subagent file -> requires stability sample; sample 2 sees growth -> still holds; sample 3 stable -> boundary reached!
  let pollCount = 0;
  const settled = await waitForOperationBoundary({
    root, opId: op.id,
    sessions: [{ claudeId: 'busy-orch', profile: 'claude', configDir: claude, journalFile: busyJournal }],
    readClock: () => makeClock(2000),
    pollIntervalMs: 1, maxPolls: 5, isPidAlive: pid => pid === 555001,
    sleep: async () => {
      pollCount++;
      if (pollCount === 1) {
        fs.appendFileSync(subFile, JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'more' }] } }) + '\n');
      }
    },
  });
  assert.equal(settled.ready, true);
  assert.equal(settled.polls, 3);

  // 4. Single helper acceptance by order ID + read-only verification on unclear outcome + second-effect refusal.
  const firstAccept = verifyHelperReceiptOnce({ journalFile: busyJournal, claudeId: 'busy-orch', orderId: 'order-1', acceptedOrderIds: [] });
  assert.equal(firstAccept.ok, true);
  assert.equal(firstAccept.accepted, true);
  const dupAccept = verifyHelperReceiptOnce({ journalFile: busyJournal, claudeId: 'busy-orch', orderId: 'order-1', acceptedOrderIds: ['order-1'] });
  assert.equal(dupAccept.ok, false);
  assert.equal(dupAccept.duplicate, true);

  // Unclear helper outcome requires a read-only check before any new action.
  const unclearJournal = writeJournal(claude, product, 'unclear-orch', [
    { type: 'assistant', sessionId: 'unclear-orch', cwd: product, timestamp: '2026-12-20T10:01:00.000Z', message: { content: [{ type: 'tool_use', id: 'order-2', name: 'Task', input: {} }] } },
    { type: 'user', sessionId: 'unclear-orch', cwd: product, timestamp: '2026-12-20T10:01:02.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'order-2', is_error: true, content: 'тайм-аут помощника' }] } },
  ]);
  const beforeRead = verifyHelperReceiptOnce({ journalFile: unclearJournal, claudeId: 'unclear-orch', orderId: 'order-2' });
  assert.equal(beforeRead.ok, false);
  assert.equal(beforeRead.needsReadVerification, true);
  appendJournal(unclearJournal, [
    { type: 'assistant', sessionId: 'unclear-orch', cwd: product, timestamp: '2026-12-20T10:01:03.000Z', message: { content: [{ type: 'tool_use', id: 'chk-1', name: 'mcp__linear__get_issue', input: { id: 'MONO-924' } }] } },
    { type: 'user', sessionId: 'unclear-orch', cwd: product, timestamp: '2026-12-20T10:01:04.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'chk-1', is_error: false, content: '{"id":"MONO-924"}' }] } },
  ]);
  const afterRead = verifyHelperReceiptOnce({ journalFile: unclearJournal, claudeId: 'unclear-orch', orderId: 'order-2' });
  assert.equal(afterRead.ok, true);
  assert.equal(afterRead.readVerified, true);
  // Duplicate write effect after acceptance is rejected.
  appendJournal(unclearJournal, [
    { type: 'assistant', sessionId: 'unclear-orch', cwd: product, timestamp: '2026-12-20T10:01:05.000Z', message: { content: [{ type: 'tool_use', id: 'w-1', name: 'mcp__linear__save_comment', input: { issueId: 'MONO-924', body: 'x' } }] } },
    { type: 'assistant', sessionId: 'unclear-orch', cwd: product, timestamp: '2026-12-20T10:01:06.000Z', message: { content: [{ type: 'tool_use', id: 'w-2', name: 'mcp__linear__save_comment', input: { issueId: 'MONO-924', body: 'x' } }] } },
  ]);
  const dupEffect = verifyHelperReceiptOnce({ journalFile: unclearJournal, claudeId: 'unclear-orch', orderId: 'order-2' });
  assert.equal(dupEffect.ok, false);
  assert.equal(dupEffect.secondEffect, true);

  // 5. U3 hold blocks ALL affected chats (even adopted ones!) with exact refusal guidance.
  const packDir = path.join(tmp, 'pack');
  fs.mkdirSync(packDir, { recursive: true });
  const readyObj = { mode: 'work', version: '1.2.0', packRoot: packDir, packRoots: { claude: packDir } };
  const readyBytes = JSON.stringify(readyObj, null, 2) + '\n';
  atomicJson(path.join(root, 'workbench/ready.json'), readyObj);
  installBoundaryScript(root, path.join(REPO_ROOT, 'scripts'));
  atomicJson(publicationPath(root), {
    schema: 1, root, mode: 'work', number: 1, previousNumber: 0, version: '1.2.0',
    readySha256: crypto.createHash('sha256').update(readyBytes).digest('hex'),
    packRoots: { claude: packDir }, profiles: ['claude'],
    readyAt: '2026-12-20T09:00:00.000Z', ready: true, testIds: [], testPairs: {}, conflictingTestIds: [],
    profilePermissionsVerified: { claude: true },
  });
  updateOperation(root, op.id, draft => { draft.holdU3 = true; draft.locksTaken = true; });
  const holdVerdict = evaluateBoundary({
    root, monoRoot: root, profile: 'claude', configDir: claude, mode: 'work',
    expectedSid: 'busy-orch', home, checkAlive: false,
  }, JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: 'busy-orch', cwd: product,
    transcript_path: busyJournal, tool_name: 'Bash', tool_use_id: 'tu-hold', tool_input: { command: 'ls' },
  }));
  assert.equal(holdVerdict.allow, false);
  assert.match(holdVerdict.reason, /переключение публикации/u);
  assert.match(U3_REFUSAL_GUIDANCE, /Закончи ход, переход продолжится сам, владельцу ничего не пересказывай/u);
});

test('T4.3: U11 pre/post selection (Probe 25 exact boundary, new PID same Claude ID, U27 test-ID exclusion even when registry & manifest are lost, entry ban)', t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-t4-u11-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const claude = path.join(home, '.claude');
  const product = path.join(home, 'Mono');
  for (const d of [home, root, claude, product]) fs.mkdirSync(d, { recursive: true });

  const selectedMs = Date.parse('2026-12-20T12:00:00.000Z');
  const beforeIso = '2026-12-20T11:59:55.000Z';
  const equalIso = '2026-12-20T12:00:00.000Z';
  const afterIso = '2026-12-20T12:00:05.000Z';

  // Work orchestrator known BEFORE selection.
  writeSessionFile(claude, 1001, { sessionId: 'work-orch-1', cwd: product, procStart: Date.parse(beforeIso), version: '2.1.300' });
  writeJournal(claude, product, 'work-orch-1', [
    { type: 'user', sessionId: 'work-orch-1', cwd: product, timestamp: beforeIso, message: { content: 'веди проекты Mono' } },
  ]);

  // 6 acceptance sessions + 1 retired session (MUST stay excluded from work selection & verification!).
  const candRoot = probeRootFor(home, 'cand2');
  fs.mkdirSync(candRoot, { recursive: true });
  const accSessions = [];
  for (let i = 1; i <= 6; i++) {
    const cid = `acc-chat-${i}`;
    const wid = `wb-acc-${i}`;
    reserveTestSession(root, { workbenchId: wid, claudeId: cid, profile: 'claude', purpose: 'acceptance', root: candRoot });
    writeSessionFile(claude, 2000 + i, { sessionId: cid, cwd: product, procStart: Date.parse(beforeIso), version: '2.1.300' });
    writeJournal(claude, product, cid, [
      { type: 'user', sessionId: cid, cwd: product, timestamp: beforeIso, message: { content: 'веди проекты Mono' } },
    ]);
    accSessions.push({ workbenchId: wid, claudeId: cid, profile: 'claude', purpose: 'acceptance' });
  }
  atomicJson(manifestPath(candRoot), {
    schema: 1, label: 'cand2', product: 'mono-agent-workflow', profiles: ['claude'],
    target: { project: 'P-MONO-414', projectId: 'proj-414' }, sessions: accSessions,
  });
  retireTestSession(root, { workbenchId: 'wb-ret-1', claudeId: 'retired-chat-1', profile: 'claude', purpose: 'probe' });
  writeSessionFile(claude, 2099, { sessionId: 'retired-chat-1', cwd: product, procStart: Date.parse(beforeIso), version: '2.1.300' });
  writeJournal(claude, product, 'retired-chat-1', [
    { type: 'user', sessionId: 'retired-chat-1', cwd: product, timestamp: beforeIso, message: { content: 'веди проекты Mono' } },
  ]);

  // Pre-switch selection picks ONLY work-orch-1 and records all test IDs.
  const selection = selectTransitioningSessions({
    home, monoRoot: root, root, mode: 'work', profiles: [{ name: 'claude', dir: claude }],
    checkAlive: false, nowMs: selectedMs,
  });
  assert.deepEqual(selection.sessionIds, ['work-orch-1']);
  for (let i = 1; i <= 6; i++) assert.ok(selection.testIds.includes(`acc-chat-${i}`));
  assert.ok(selection.testIds.includes('retired-chat-1'));

  const workPub = {
    schema: 1, root, mode: 'work', number: 1, version: '1.2.0',
    ready: false, testIds: selection.testIds, testPairs: {}, conflictingTestIds: [],
  };

  // Same Claude ID with a NEW PID is recognized as the SAME selected chat (zero mismatch).
  fs.unlinkSync(path.join(claude, 'sessions/1001.json'));
  writeSessionFile(claude, 7777, { sessionId: 'work-orch-1', cwd: product, procStart: Date.parse(afterIso), version: '2.1.300' });

  // Probe 25 — Chat opened STRICTLY AFTER selectedAt (no role) is EXEMPT.
  writeSessionFile(claude, 3003, { sessionId: 'new-after', cwd: product, procStart: Date.parse(afterIso), version: '2.1.300' });
  writeJournal(claude, product, 'new-after', [
    { type: 'user', sessionId: 'new-after', cwd: product, timestamp: afterIso, message: { content: 'Привет, помоги с вопросом' } },
  ]);

  // Delete BOTH test-registry.json AND candidate manifest (including 1/6 drop) after switch!
  // Publication's testIds MUST keep all 6 acceptance sessions & retired session excluded without mismatch or rollback.
  fs.unlinkSync(testRegistryPath(root));
  fs.unlinkSync(manifestPath(candRoot));

  const cleanVerify = verifyPostSwitchSelection({
    home, monoRoot: root, root, mode: 'work', profiles: [{ name: 'claude', dir: claude }],
    selection, publication: workPub, checkAlive: false,
  });
  assert.equal(cleanVerify.ok, true, JSON.stringify(cleanVerify));
  assert.equal(cleanVerify.matched[0].claudeId, 'work-orch-1');
  assert.equal(cleanVerify.matched[0].pid, 7777);
  assert.ok(cleanVerify.exemptNew.some(x => x.claudeId === 'new-after'));
  assert.ok(cleanVerify.excludedTest.includes('acc-chat-1'));
  assert.ok(cleanVerify.excludedTest.includes('retired-chat-1'));

  // Probe 25 — Chat opened AT EXACT selectedAt (===) with unreadable journal -> enters verification -> MISMATCH!
  writeSessionFile(claude, 3002, { sessionId: 'at-equal', cwd: product, procStart: Date.parse(equalIso), version: '2.1.300' });
  const eqVerify = verifyPostSwitchSelection({
    home, monoRoot: root, root, mode: 'work', profiles: [{ name: 'claude', dir: claude }],
    selection, publication: workPub, checkAlive: false,
  });
  assert.equal(eqVerify.ok, false);
  assert.equal(eqVerify.mismatch, true);
  assert.ok(eqVerify.unexpected.some(u => u.claudeId === 'at-equal'));
  fs.unlinkSync(path.join(claude, 'sessions/3002.json'));

  // Probe 25 — Chat opened STRICTLY BEFORE selectedAt with role (not selected) -> enters verification -> MISMATCH!
  writeSessionFile(claude, 3001, { sessionId: 'opened-before', cwd: product, procStart: Date.parse(beforeIso), version: '2.1.300' });
  writeJournal(claude, product, 'opened-before', [
    { type: 'user', sessionId: 'opened-before', cwd: product, timestamp: beforeIso, message: { content: 'веди проекты Mono' } },
  ]);
  const beforeVerify = verifyPostSwitchSelection({
    home, monoRoot: root, root, mode: 'work', profiles: [{ name: 'claude', dir: claude }],
    selection, publication: workPub, checkAlive: false,
  });
  assert.equal(beforeVerify.ok, false);
  assert.equal(beforeVerify.mismatch, true);
  assert.ok(beforeVerify.unexpected.some(u => u.claudeId === 'opened-before'));

  // U11 entry ban: open during waiting, blocked from first lock until readyAt, open after readyAt.
  const op = createOperation(root, { id: 'op-ban-1', tag: 'v1.2.0', version: '1.2.0', sha: 'a'.repeat(40), isPidAlive: () => true }).operation;
  assert.equal(checkOperationEntryBan(root).blocked, false, 'waiting phase must NOT block role entry');
  updateOperation(root, op.id, d => { d.locksTaken = true; d.phase = 'locks'; });
  assert.equal(checkOperationEntryBan(root).blocked, true, 'first lock before pause MUST block role entry');
  updateOperation(root, op.id, d => { d.outcome = 'installed'; d.phase = 'ready'; });
  assert.equal(checkOperationEntryBan(root).blocked, true, 'after pause release but before readyAt MUST still block role entry');
  updateOperation(root, op.id, d => { d.readyAt = new Date().toISOString(); d.locksTaken = false; });
  assert.equal(checkOperationEntryBan(root).blocked, false, 'after readyAt role entry opens');
});

test('T4.4: Probe 41 (pub 0 RENAME_SWAP intact reserve, missing/tampered fallback, foreign live pointer) and end-to-end work rollback as publication N+1', async t => {
  const f = makeFakeEnv(t, 'mono-t4-e2e-');

  // --- Probe 41: Pub 0 atomic RENAME_SWAP & fallback ---
  const p41Root = path.join(f.tmp, 'pub0-root');
  fs.mkdirSync(path.join(p41Root, 'workbench'), { recursive: true });
  const readyFile = path.join(p41Root, 'workbench/ready.json');
  const origReady = JSON.stringify({ mode: 'work', version: '0.75.1', packRoot: '/old' }, null, 2) + '\n';
  fs.writeFileSync(readyFile, origReady);
  const oldTime = new Date('2026-12-10T00:00:00.000Z');
  fs.utimesSync(readyFile, oldTime, oldTime);
  const origStat = fs.lstatSync(readyFile);
  const nextReady = JSON.stringify({ mode: 'work', version: '1.2.0', packRoot: '/new' }, null, 2) + '\n';

  // Forward RENAME_SWAP preserves original inode & mtime inside reserve with zero gap.
  const reserve = swapReadyForwardFromPub0(p41Root, nextReady);
  assert.equal(fs.readFileSync(readyFile, 'utf8'), nextReady);
  const resStat = fs.lstatSync(pub0ReservePath(p41Root));
  assert.equal(resStat.dev, origStat.dev);
  assert.equal(resStat.ino, origStat.ino);
  assert.equal(Math.trunc(resStat.mtimeMs), Math.trunc(origStat.mtimeMs));

  // Case 41a: Intact reserve -> atomic restore preserves exact dev, ino, and mtimeMs!
  const restoredIntact = restorePub0Pointer(p41Root, reserve);
  assert.equal(restoredIntact.ok, true);
  assert.equal(restoredIntact.mode, 'reserve-swap');
  assert.equal(restoredIntact.preservedInode, true);
  assert.equal(restoredIntact.preservedMtime, true);
  assert.equal(restoredIntact.chatRollbackIncomplete, false);
  const afterIntactStat = fs.lstatSync(readyFile);
  assert.equal(afterIntactStat.ino, origStat.ino);
  assert.equal(Math.trunc(afterIntactStat.mtimeMs), Math.trunc(origStat.mtimeMs));

  // Case 41b: Reserve deleted while live pointer is ours -> fallback writes verified copy, records chatRollbackIncomplete!
  const reserve2 = swapReadyForwardFromPub0(p41Root, nextReady);
  fs.unlinkSync(pub0ReservePath(p41Root));
  const restoredMissing = restorePub0Pointer(p41Root, reserve2);
  assert.equal(restoredMissing.ok, true);
  assert.equal(restoredMissing.mode, 'verified-copy-fallback');
  assert.equal(restoredMissing.chatRollbackIncomplete, true);
  assert.equal(fs.readFileSync(readyFile, 'utf8'), origReady);
  assert.ok(fs.lstatSync(readyFile).mtimeMs > oldTime.getTime(), 'fallback file mtime is newer than old chats (0.75.1 before refusal)');

  // Case 41c: Reserve tampered while live pointer is ours -> fallback writes verified copy!
  fs.utimesSync(readyFile, oldTime, oldTime);
  const reserve3 = swapReadyForwardFromPub0(p41Root, nextReady);
  fs.writeFileSync(pub0ReservePath(p41Root), '{"tampered":true}\n');
  const restoredTampered = restorePub0Pointer(p41Root, reserve3);
  assert.equal(restoredTampered.ok, true);
  assert.equal(restoredTampered.mode, 'verified-copy-fallback');
  assert.equal(restoredTampered.chatRollbackIncomplete, true);
  assert.equal(fs.readFileSync(readyFile, 'utf8'), origReady);

  // Case 41d: Foreign live pointer -> refuses to touch ready.json, returns rollback-incomplete!
  fs.utimesSync(readyFile, oldTime, oldTime);
  const reserve4 = swapReadyForwardFromPub0(p41Root, nextReady);
  const foreignBytes = '{"mode":"work","version":"9.9.9","foreign":true}\n';
  fs.writeFileSync(readyFile, foreignBytes);
  const foreignRes = restorePub0Pointer(p41Root, reserve4);
  assert.equal(foreignRes.ok, false);
  assert.equal(foreignRes.outcome, 'rollback-incomplete');
  assert.equal(foreignRes.foreignLivePointer, true);
  assert.equal(fs.readFileSync(readyFile, 'utf8'), foreignBytes, 'foreign live pointer must never be overwritten');

  // --- End-to-end work install & rollback as publication N+1 across BOTH profiles ---
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));
  // Reserve a test session so we verify testIds carry over into rollback publication N+1.
  reserveTestSession(f.root, { workbenchId: 'wb-keep-1', claudeId: 'cl-keep-1', profile: 'claude', purpose: 'acceptance', root: null });

  const r2 = await f.runInstall('v1.2.0');
  assert.equal(r2.outcome, 'installed', JSON.stringify(r2));
  const pub2 = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pub2.number, 2);
  assert.ok(pub2.testIds.includes('cl-keep-1'));

  // Capture v1.2.0 role file mtimes in both profiles before failing v1.3.0 upgrade.
  const v12ClaudeRole = path.join(f.claude, 'agents', fs.readdirSync(path.join(f.claude, 'agents'))[0]);
  const v12RoleMtimeBefore = fs.lstatSync(v12ClaudeRole).mtimeMs;

  // Fail ONLY the second profile (.claude-depot) on v1.3.0 -> triggers unified rollback of BOTH profiles to v1.2.0 under NEW publication #3!
  atomicJson(path.join(f.tmp, 'fault.json'), { failRef: 'v1.3.0', failProfile: '.claude-depot' });
  const r3 = await f.runInstall('v1.3.0');
  assert.equal(r3.outcome, 'rolled-back', JSON.stringify(r3));
  assert.ok(r3.places.every(p => p.actual === '1.2.0' && p.verified), 'both Claude profiles & Codex restored to 1.2.0');
  const pub3 = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pub3.number, 3, 'rollback must publish new publication N+1');
  assert.equal(pub3.isRollback, true);
  assert.equal(pub3.version, '1.2.0');
  assert.equal(pub3.ready, true);
  assert.ok(pub3.testIds.includes('cl-keep-1'), 'rollback publication N+1 must carry forward testIds');
  assert.equal(fs.lstatSync(v12ClaudeRole).mtimeMs, v12RoleMtimeBefore, 'previous release role file mtime must stay unchanged');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.claude, 'settings.json'), 'utf8')).customForeignKey, 'keep-me');
});

test('T4.5: U6 in-chat adapter recovery (60s active time with sleep/unload rules, incomplete rollback & sha256 tampering, older chat, new PID, revoked right before write)', t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-t4-adapter-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const claude = path.join(home, '.claude');
  const product = path.join(home, 'Mono');
  const packCopy = path.join(tmp, 'pack-copy');
  for (const d of [home, root, claude, product, path.join(packCopy, 'scripts')]) fs.mkdirSync(d, { recursive: true });
  for (const rel of ADAPTER_RELATIVE_FILES) {
    fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(packCopy, rel));
  }
  const adapterHashes = computeAdapterHashes(packCopy);

  const readyObj = { mode: 'work', version: '1.2.0', packRoot: packCopy, packRoots: { claude: packCopy } };
  const readyBytes = JSON.stringify(readyObj, null, 2) + '\n';
  atomicJson(path.join(root, 'workbench/ready.json'), readyObj);
  const workPub = {
    schema: 1, root, mode: 'work', number: 3, previousNumber: 2, isRollback: true, rollbackOf: 2,
    version: '1.2.0', readySha256: crypto.createHash('sha256').update(readyBytes).digest('hex'),
    packRoots: { claude: packCopy }, profiles: ['claude'],
    readyAt: '2026-12-20T12:00:00.000Z', previousReadyAt: '2026-12-20T11:00:00.000Z',
    ready: true, testIds: [], testPairs: {}, conflictingTestIds: [],
    profilePermissionsVerified: { claude: true },
  };
  atomicJson(publicationPath(root), workPub);

  const chatStart = '2026-12-20T11:30:00.000Z';
  const jFile = writeJournal(claude, product, 'work-chat-1', [
    { type: 'user', sessionId: 'work-chat-1', cwd: product, timestamp: chatStart, message: { content: 'веди проекты Mono' } },
  ]);
  writeSessionFile(claude, 4001, { sessionId: 'work-chat-1', cwd: product, procStart: Date.parse(chatStart), version: '2.1.300' });

  const baseOp = {
    schema: 1, id: 'op-rb-1', root, mode: 'work', outcome: 'rolled-back',
    readyAt: workPub.readyAt, readyClock: makeClock(100),
    packRoots: { claude: packCopy }, adapterFiles: adapterHashes, open: true, collected: false,
  };

  // 1. Before 60 s active time -> NOT eligible for adapter yet.
  const before60 = evaluateAdapterRecovery({
    home, monoRoot: root, root, claudeId: 'work-chat-1', profile: 'claude', configDir: claude,
    journalFile: jFile, publication: workPub, operation: baseOp, packRoot: packCopy,
    currentClock: makeClock(150), checkAlive: false,
  });
  assert.equal(before60.eligible, false);

  // 2. Unload WITH collector record before deadline pauses active time (180 - 100 - 40 = 40 s < 60 s -> still U4!).
  const pausedUnload = evaluateActiveWindow({
    baseClock: makeClock(100),
    currentClock: makeClock(180),
    unloadIntervals: [{ recordedByCollector: true, leftBeforeDeadline: true, leftClock: makeClock(120), returnedClock: makeClock(160) }],
    limitSeconds: 60n,
  });
  assert.equal(pausedUnload.expired, false);
  assert.equal(pausedUnload.activeSec, 40);

  // 3. Unload WITHOUT collector record DOES consume active time (180 - 100 = 80 s >= 60 s -> adapter!).
  const unrecordedUnload = evaluateAdapterRecovery({
    home, monoRoot: root, root, claudeId: 'work-chat-1', profile: 'claude', configDir: claude,
    journalFile: jFile, publication: workPub, operation: baseOp, packRoot: packCopy,
    currentClock: makeClock(180),
    unloadIntervals: [{ recordedByCollector: false, leftBeforeDeadline: true, leftClock: makeClock(120), returnedClock: makeClock(160) }],
    checkAlive: false,
  });
  assert.equal(unrecordedUnload.eligible, true);
  assert.equal(unrecordedUnload.trigger, 'rollback-timeout-60s');
  assert.equal(unrecordedUnload.adapterVerified, true);

  // 4. Dead operation WITH readyAt unclosed collection MUST NOT bypass via adapter («Возврат процесса» item 7).
  const deadWithReady = evaluateAdapterRecovery({
    home, monoRoot: root, root, claudeId: 'work-chat-1', profile: 'claude', configDir: claude,
    journalFile: jFile, publication: workPub,
    operation: { ...baseOp, deadWithReadyAt: true, collected: false },
    packRoot: packCopy, currentClock: makeClock(500), checkAlive: false,
  });
  assert.equal(deadWithReady.eligible, false);
  assert.match(deadWithReady.reason, /мёртвой операции с readyAt/u);

  // 5. Chat older than baseline/previous release (e.g. 0.75.0 chat) continues via adapter!
  const oldChat = writeJournal(claude, product, 'old-0750-chat', [
    { type: 'user', sessionId: 'old-0750-chat', cwd: product, timestamp: '2026-12-20T09:00:00.000Z', message: { content: 'веди проекты Mono' } },
  ]);
  writeSessionFile(claude, 4002, { sessionId: 'old-0750-chat', cwd: product, procStart: Date.parse('2026-12-20T09:00:00.000Z'), version: '2.1.300' });
  const olderRec = evaluateAdapterRecovery({
    home, monoRoot: root, root, claudeId: 'old-0750-chat', profile: 'claude', configDir: claude,
    journalFile: oldChat, publication: workPub, operation: baseOp, packRoot: packCopy,
    currentClock: makeClock(110), baselineReadyAtMs: Date.parse('2026-12-20T10:00:00.000Z'), checkAlive: false,
  });
  assert.equal(olderRec.eligible, true);
  assert.equal(olderRec.trigger, 'older-than-previous');

  // 6. Returned from unload (new PID, same Claude ID): re-verifies Claude version (>= 2.1.295) before action!
  writeSessionFile(claude, 4099, { sessionId: 'work-chat-1', cwd: product, procStart: Date.now(), version: '2.1.294' });
  fs.unlinkSync(path.join(claude, 'sessions/4001.json'));
  const lowVerReturn = evaluateAdapterRecovery({
    home, monoRoot: root, root, claudeId: 'work-chat-1', profile: 'claude', configDir: claude,
    journalFile: jFile, publication: workPub, operation: baseOp, packRoot: packCopy,
    recordedPid: 4001, checkAlive: false,
  });
  assert.equal(lowVerReturn.eligible, false);
  assert.match(lowVerReturn.reason, /ниже 2\.1\.295/u);
  writeSessionFile(claude, 4099, { sessionId: 'work-chat-1', cwd: product, procStart: Date.now(), version: '2.1.300' });
  const goodReturn = evaluateAdapterRecovery({
    home, monoRoot: root, root, claudeId: 'work-chat-1', profile: 'claude', configDir: claude,
    journalFile: jFile, publication: workPub, operation: baseOp, packRoot: packCopy,
    recordedPid: 4001, checkAlive: false,
  });
  assert.equal(goodReturn.eligible, true);
  assert.equal(goodReturn.trigger, 'returned-from-unload');
  assert.equal(goodReturn.pidChanged, true);

  // 7. Adapter action execution: revoked right rejected BEFORE write; action failure rejects ONLY that action (no lockout), retry succeeds!
  let writeCalled = 0;
  const revokedRes = executeThroughAdapter({
    recovery: goodReturn,
    toolName: 'mcp__linear__save_issue',
    roleKey: 'handoff',
    revokedRights: ['handoff:save_issue'],
    isWriteAction: true,
    runAction: () => { writeCalled++; return 'should-not-run'; },
  });
  assert.equal(revokedRes.ok, false);
  assert.equal(revokedRes.blockedBeforeWrite, true);
  assert.equal(revokedRes.writeAttempted, false);
  assert.equal(writeCalled, 0);

  const failedAction = executeThroughAdapter({
    recovery: goodReturn,
    toolName: 'mcp__linear__get_project',
    allowedTools: ['mcp__linear__get_project'],
    runAction: () => { throw new Error('временный сбой сети'); },
  });
  assert.equal(failedAction.ok, false);
  assert.equal(failedAction.actionFailed, true);
  assert.equal(failedAction.sessionLocked, false);
  const retryOk = executeThroughAdapter({
    recovery: goodReturn,
    toolName: 'mcp__linear__get_project',
    allowedTools: ['mcp__linear__get_project'],
    runAction: () => ({ id: 'P-MONO-421' }),
  });
  assert.equal(retryOk.ok, true);
  assert.deepEqual(retryOk.value, { id: 'P-MONO-421' });

  // 8. Incomplete rollback («возврат не завершён»): continues via adapter while sha256 intact; tampering closes chat with reason (Н4)!
  const incOp = { ...baseOp, outcome: 'rollback-incomplete', holdU3: true };
  atomicJson(operationPath(root), incOp);
  installBoundaryScript(root, path.join(REPO_ROOT, 'scripts'));
  const incAllowed = evaluateBoundary({
    root, monoRoot: root, profile: 'claude', configDir: claude, mode: 'work',
    expectedSid: 'work-chat-1', home, checkAlive: false, packRoot: packCopy,
  }, JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: 'work-chat-1', cwd: product,
    transcript_path: jFile, tool_name: 'Bash', tool_use_id: 'tu-inc-1', tool_input: { command: 'ls' },
  }));
  assert.equal(incAllowed.allow, true);
  assert.equal(incAllowed.adapterRecovery, true);
  assert.equal(incAllowed.trigger, 'rollback-incomplete');

  // Tamper one adapter file -> verifyAdapterIntegrity fails & boundary closes chat with explicit reason!
  fs.appendFileSync(path.join(packCopy, ADAPTER_RELATIVE_FILES[0]), '\n// tampered\n');
  assert.equal(verifyAdapterIntegrity(packCopy, adapterHashes).ok, false);
  const incTampered = evaluateBoundary({
    root, monoRoot: root, profile: 'claude', configDir: claude, mode: 'work',
    expectedSid: 'work-chat-1', home, checkAlive: false, packRoot: packCopy,
  }, JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: 'work-chat-1', cwd: product,
    transcript_path: jFile, tool_name: 'Bash', tool_use_id: 'tu-inc-2', tool_input: { command: 'ls' },
  }));
  assert.equal(incTampered.allow, false);
  assert.equal(incTampered.adapterCorrupt, true);
  assert.match(incTampered.reason, /sha256/u);
});

test('T4.6: Probe-root baseline isolation, controlled fault U9 vs probe termination, and U25 handover failure without work rollback', async t => {
  const f = makeFakeEnv(t, 'mono-t4-probe-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));
  const workReadyFile = path.join(f.root, 'workbench/ready.json');
  const workPubFile = publicationPath(f.root);
  const claudeSettingsFile = path.join(f.claude, 'settings.json');
  const depotSettingsFile = path.join(f.depot, 'settings.json');

  const workReadyShaBefore = shaFile(workReadyFile);
  const workPubShaBefore = shaFile(workPubFile);
  const workEntryBefore = JSON.stringify(JSON.parse(fs.readFileSync(claudeSettingsFile, 'utf8')).hooks.PreToolUse.find(e => isTaggedU3Entry(e, 'work')));

  // Reserve two probe chats (one per profile) and prepare a read-only baseline copy inside probe root `u9fault`.
  const pRoot = probeRootFor(f.home, 'u9fault');
  reserveTestSession(f.root, { workbenchId: 'wb-p1', claudeId: 'cl-p1', profile: 'claude', purpose: 'probe', root: pRoot });
  reserveTestSession(f.root, { workbenchId: 'wb-p2', claudeId: 'cl-p2', profile: 'claude-depot', purpose: 'probe', root: pRoot });
  const manifest = {
    schema: 1,
    label: 'u9fault',
    product: 'mono-agent-workflow',
    profiles: ['claude', 'claude-depot'],
    target: { project: 'P-MONO-414', projectId: 'proj-414' },
    sessions: [
      { workbenchId: 'wb-p1', claudeId: 'cl-p1', profile: 'claude', purpose: 'probe' },
      { workbenchId: 'wb-p2', claudeId: 'cl-p2', profile: 'claude-depot', purpose: 'probe' },
    ],
  };

  const baseRes = prepareProbeBaseline({
    home: f.home, workRoot: f.root, registry: registryPath(f.root),
    label: 'u9fault', manifest, baselinePackRoot: f.releases['v1.1.0'].folder,
    extraProfiles: [f.depot], env: f.env,
  });
  assert.equal(baseRes.publication.number, 1);
  // Deploy candidate v1.2.0 as publication #2 inside the SAME probe root.
  const candRes = prepareLabeledProbe({
    home: f.home, workRoot: f.root, registry: registryPath(f.root),
    label: 'u9fault', manifest, packRoot: f.releases['v1.2.0'].folder,
    extraProfiles: [f.depot], env: f.env,
  });
  assert.equal(candRes.publication.number, 2);

  // Record controlled U9 fault BEFORE fault damages probe settings entry!
  recordControlledFault(pRoot, { type: 'pack-corrupt', note: 'simulated second-profile fault' });
  // Simulate fault deleting the temporary `probe:u9fault` entry from claude settings.json.
  const damaged = JSON.parse(fs.readFileSync(claudeSettingsFile, 'utf8'));
  damaged.hooks.PreToolUse = damaged.hooks.PreToolUse.filter(e => !isTaggedU3Entry(e, 'probe:u9fault'));
  atomicJson(claudeSettingsFile, damaged);

  // Roll back ONLY probe root to baseline under NEW publication #3!
  const rb = rollbackProbeToBaseline({
    home: f.home, workRoot: f.root, registry: registryPath(f.root),
    label: 'u9fault', reason: 'controlled U9 fault',
    extraProfiles: [f.depot], env: f.env,
  });
  assert.equal(rb.publication.number, 3);
  assert.equal(rb.publication.isRollback, true);
  assert.equal(rb.publication.version, '1.1.0');
  assert.equal(rb.publication.packRoots.claude, baseRes.baseline.baselinePackRoot);
  assert.equal(rb.workTouched, false);
  // Temporary U3 entry MUST be restored before switching back, and addressed sessions MUST NOT be isolated!
  const restoredHooks = JSON.parse(fs.readFileSync(claudeSettingsFile, 'utf8')).hooks.PreToolUse;
  assert.ok(restoredHooks.some(e => isTaggedU3Entry(e, 'probe:u9fault')), 'controlled fault must restore probe U3 entry');
  const regAfterFault = readTestRegistry(f.root);
  assert.equal(regAfterFault.entries.find(e => e.claudeId === 'cl-p1').isolated ?? false, false);
  assert.equal(regAfterFault.entries.find(e => e.claudeId === 'cl-p2').isolated ?? false, false);

  // Cleanup MUST keep temporary U3 entry until proven reading of both sessions!
  const earlyClean = cleanupLabeledProbe({ home: f.home, workRoot: f.root, label: 'u9fault', extraProfiles: [f.depot], env: f.env });
  assert.equal(earlyClean.keptForControlledFault, true);
  assert.deepEqual(earlyClean.pendingProvenReads, ['cl-p1', 'cl-p2']);

  recordControlledFaultProvenRead(pRoot, 'cl-p1');
  recordControlledFaultProvenRead(pRoot, 'cl-p2');
  const finalClean = cleanupLabeledProbe({ home: f.home, workRoot: f.root, label: 'u9fault', extraProfiles: [f.depot], env: f.env });
  assert.equal(finalClean.keptForControlledFault, false);
  assert.equal(finalClean.removedFrom.length, 2);

  // Work installation artifacts MUST be byte-for-byte identical throughout!
  assert.equal(shaFile(workReadyFile), workReadyShaBefore);
  assert.equal(shaFile(workPubFile), workPubShaBefore);
  assert.equal(
    JSON.stringify(JSON.parse(fs.readFileSync(claudeSettingsFile, 'utf8')).hooks.PreToolUse.find(e => isTaggedU3Entry(e, 'work'))),
    workEntryBefore,
  );
  assert.equal(JSON.parse(fs.readFileSync(claudeSettingsFile, 'utf8')).customForeignKey, 'keep-me');
  assert.equal(JSON.parse(fs.readFileSync(depotSettingsFile, 'utf8')).customForeignKey, 'keep-me');

  // --- Probe termination (unrecorded fault / stop) isolates sessions & cleans ONLY its own entry ---
  const termRoot = probeRootFor(f.home, 'termtest');
  reserveTestSession(f.root, { workbenchId: 'wb-t1', claudeId: 'cl-t1', profile: 'claude', purpose: 'acceptance', root: termRoot });
  prepareLabeledProbe({
    home: f.home, workRoot: f.root, registry: registryPath(f.root),
    label: 'termtest',
    manifest: {
      schema: 1, label: 'termtest', product: 'mono-agent-workflow', profiles: ['claude'],
      target: { project: 'P-MONO-414', projectId: 'proj-414' },
      sessions: [{ workbenchId: 'wb-t1', claudeId: 'cl-t1', profile: 'claude', purpose: 'acceptance' }],
    },
    packRoot: f.releases['v1.2.0'].folder, extraProfiles: [f.depot], env: f.env,
  });
  const term = terminateLabeledProbe({ home: f.home, workRoot: f.root, label: 'termtest', reason: 'незаписанный сбой', extraProfiles: [f.depot], env: f.env });
  assert.equal(term.terminated, true);
  assert.deepEqual(term.isolated, ['cl-t1']);
  assert.equal(readTestRegistry(f.root).entries.find(e => e.claudeId === 'cl-t1').isolated, true);
  // U12 delivery ban MUST stay because cl-t1 has no completion receipt yet, while probe:termtest entry is gone & work entry intact!
  const hooksAfterTerm = JSON.parse(fs.readFileSync(claudeSettingsFile, 'utf8')).hooks.PreToolUse;
  assert.ok(!hooksAfterTerm.some(e => isTaggedU3Entry(e, 'probe:termtest')));
  assert.ok(hooksAfterTerm.some(e => isTaggedU3Entry(e, 'work')));
  assert.ok(hooksAfterTerm.some(e => isU12DeliveryBanEntry(e)));

  // --- U25 handover error: broken manifest gives closed refusal without work rollback ---
  const u25Root = probeRootFor(f.home, 'u25bad');
  reserveTestSession(f.root, { workbenchId: 'wb-u25', claudeId: 'cl-u25', profile: 'claude', purpose: 'acceptance', root: u25Root });
  prepareLabeledProbe({
    home: f.home, workRoot: f.root, registry: registryPath(f.root),
    label: 'u25bad',
    manifest: {
      schema: 1, label: 'u25bad', product: 'mono-agent-workflow', profiles: ['claude'],
      target: { project: 'P-MONO-414', projectId: 'proj-414' },
      sessions: [{ workbenchId: 'wb-u25', claudeId: 'cl-u25', profile: 'claude', purpose: 'acceptance' }],
    },
    packRoot: f.releases['v1.2.0'].folder, extraProfiles: [f.depot], env: f.env,
  });
  // Break candidate manifest -> session gets closed refusal (isolated), NO work rollback!
  fs.writeFileSync(manifestPath(u25Root), '{corrupt');
  const workPubNow = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });
  const clsBroken = classifySession({ home: f.home, claudeId: 'cl-u25', profile: 'claude', workPublication: workPubNow });
  assert.equal(clsBroken.membership, 'isolated');
  const resBroken = resolveSessionPublication({ home: f.home, classification: clsBroken, workPublication: workPubNow, requestedMode: 'work' });
  assert.equal(resBroken.ok, false);
  assert.equal(resBroken.isolated, true);
  assert.equal(shaFile(workReadyFile), workReadyShaBefore, 'U25 failure must never trigger work rollback');
  assert.equal(shaFile(workPubFile), workPubShaBefore);
});

test('T4.7: Astra round-1 regressions (#1-#7): pidOverride liveness, chat B arriving during U5 wait, automatic collecting closeout, cross-version rollback adapter, pre-T4 probe baseline, target pack roles version, and detached missing-tag error', async t => {
  const f = makeFakeEnv(t, 'mono-t4-r1-');

  // Install v1.1.0 first so we have a working base.
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));

  // #1: Live chat executing Agent with pidOverride from selectTransitioningSessions MUST be seen as alive & holding!
  const chatAJournal = writeJournal(f.claude, f.product, 'chat-a-live', [
    { type: 'user', sessionId: 'chat-a-live', cwd: f.product, timestamp: '2026-12-20T10:00:00.000Z', message: { content: 'веди проекты Mono' } },
    { type: 'assistant', sessionId: 'chat-a-live', cwd: f.product, timestamp: '2026-12-20T10:00:01.000Z', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu-a1', name: 'Agent', input: { prompt: 'busy' } }] } },
  ]);
  writeSessionFile(f.claude, 61001, { sessionId: 'chat-a-live', cwd: f.product, procStart: Date.now() - 30_000, version: '2.1.300' });
  const selA = selectTransitioningSessions({
    home: f.home, monoRoot: f.root, root: f.root, mode: 'work',
    profiles: [{ name: 'claude', dir: f.claude }],
    checkAlive: true, isPidAlive: pid => pid === 61001 || pid === 61002,
  });
  assert.equal(selA.sessions.length, 1);
  assert.equal(selA.sessions[0].pid, 61001);
  const chkWithPid = inspectSessionTurnBoundary({
    configDir: f.claude, claudeId: 'chat-a-live', journalFile: chatAJournal,
    checkAlive: true, isPidAlive: pid => pid === 61001, pidOverride: selA.sessions[0].pid,
  });
  assert.equal(chkWithPid.alive, true, '#1: pidOverride must not mark live process as dead');
  assert.equal(chkWithPid.holding, true, '#1: live chat running Agent must hold U5');

  // #2: While installer waits for chat A, chat B acquires orchestrator role & starts an Agent call ->
  // re-check under locks catches chat B, releases locks/holdU3, and waits for B to finish before installing!
  let chatBFinishedBeforeInstall = false;
  let chatBCreated = false;
  let chatBJournal = null;
  const livePids = new Set([61001, 61002]);
  const r2Promise = f.runInstall('v1.2.0', {
    checkLiveClaudeAlive: true,
    isPidAlive: pid => livePids.has(pid),
    u5PollIntervalMs: 25,
    onU5Report: null,
  });
  // Let poll 1 run on chat A, then finish chat A AND simultaneously spawn busy chat B!
  await new Promise(resolve => setTimeout(resolve, 60));
  chatBJournal = writeJournal(f.claude, f.product, 'chat-b-late', [
    { type: 'user', sessionId: 'chat-b-late', cwd: f.product, timestamp: new Date().toISOString(), message: { content: 'веди проекты Mono' } },
    { type: 'assistant', sessionId: 'chat-b-late', cwd: f.product, timestamp: new Date().toISOString(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu-b1', name: 'Agent', input: { prompt: 'late-busy' } }] } },
  ]);
  writeSessionFile(f.claude, 61002, { sessionId: 'chat-b-late', cwd: f.product, procStart: Date.now(), version: '2.1.300' });
  chatBCreated = true;
  appendJournal(chatAJournal, [
    { type: 'user', sessionId: 'chat-a-live', cwd: f.product, timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tu-a1', content: 'done' }] } },
    { type: 'assistant', sessionId: 'chat-a-live', cwd: f.product, timestamp: new Date().toISOString(), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done A' }] } },
  ]);
  // Wait 120ms while chat B is still busy -> install MUST NOT finish yet!
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).version, '1.1.0', '#2: install must NOT switch while late chat B is busy');
  // Now finish chat B's turn -> install completes!
  chatBFinishedBeforeInstall = true;
  appendJournal(chatBJournal, [
    { type: 'user', sessionId: 'chat-b-late', cwd: f.product, timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tu-b1', content: 'done B' }] } },
    { type: 'assistant', sessionId: 'chat-b-late', cwd: f.product, timestamp: new Date().toISOString(), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done B' }] } },
  ]);
  const r2 = await r2Promise;
  assert.equal(chatBCreated && chatBFinishedBeforeInstall, true);
  assert.equal(r2.outcome, 'installed', JSON.stringify(r2));

  // #3: Before all open chats adopt, operation stays in `collecting` and blocks next install;
  // once both chat A and chat B complete recordAdoption (NO manual markOperationCollected!),
  // collecting closes automatically and the next install succeeds!
  const blockedWhileCollecting = await f.runInstall('v1.3.0', { checkLiveClaudeAlive: true, isPidAlive: pid => livePids.has(pid) });
  assert.equal(blockedWhileCollecting.outcome, 'stopped');
  assert.match(blockedWhileCollecting.reason, /фаза collecting/u);

  const pub2 = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });
  for (const [cid, jf] of [['chat-a-live', chatAJournal], ['chat-b-late', chatBJournal]]) {
    const u4 = readU4Bundle(f.root, pub2.number, 'claude', cid);
    assert.ok(u4, 'U4 bundle must exist for ' + cid);
    const files = [u4.list.file, ...u4.rules.map(r => r.file), u4.role.file];
    for (let i = 0; i < files.length; i++) {
      const tid = `tu-adopt-${cid}-${i}`;
      appendJournal(jf, [
        { type: 'assistant', sessionId: cid, cwd: f.product, timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: tid, name: 'Read', input: { file_path: files[i] } }] } },
        { type: 'user', sessionId: cid, cwd: f.product, timestamp: new Date().toISOString(), toolUseResult: { file: { filePath: files[i], content: fs.readFileSync(files[i], 'utf8') } }, message: { content: [{ type: 'tool_result', tool_use_id: tid, content: 'ok' }] } },
      ]);
    }
    recordAdoption({ root: f.root, publication: pub2, profile: 'claude', claudeId: cid, journalFile: jf });
    appendJournal(jf, [
      { type: 'assistant', sessionId: cid, cwd: f.product, timestamp: new Date().toISOString(), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '<!-- linear:status:quiet -->' }] } },
    ]);
  }
  assert.equal(readOperation(f.root), null, '#3: completing all adoptions must automatically close collecting operation');

  // #4: Cross-version rollback adapter verification: modify old v1.2.0 pack copy so its adapter file differs from
  // the new installer's staged adapter; rollback pub #3 -> evaluateBoundary after 60s MUST verify staged adapter
  // (NOT old publication.packRoots) and allow intact adapter, then deny when staged adapter is tampered!
  atomicJson(path.join(f.tmp, 'fault.json'), { failRef: 'v1.3.0', failProfile: '.claude-depot' });
  const r3 = await f.runInstall('v1.3.0', {
    checkLiveClaudeAlive: true,
    isPidAlive: pid => livePids.has(pid),
    readClock: () => makeClock(100),
    keepOpenForCollection: true,
  });
  assert.equal(r3.outcome, 'rolled-back', JSON.stringify(r3));
  const opRb = readOperation(f.root);
  assert.ok(opRb?.adapterPackRoot, '#4: operation must record staged adapterPackRoot');
  // Simulate old version's pack having different script bytes than the new release's adapter!
  const oldPackDir = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).packRoots.claude;
  fs.appendFileSync(path.join(oldPackDir, ADAPTER_RELATIVE_FILES[0]), '\n// old-version-diff\n');
  const adapterOkAfterRollback = evaluateBoundary({
    root: f.root, monoRoot: f.root, profile: 'claude', configDir: f.claude, mode: 'work',
    expectedSid: 'chat-a-live', home: f.home, checkAlive: false,
    currentClock: makeClock(200),
  }, JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: 'chat-a-live', cwd: f.product,
    transcript_path: chatAJournal, tool_name: 'Bash', tool_use_id: 'tu-adp-ok', tool_input: { command: 'ls' },
  }));
  assert.equal(adapterOkAfterRollback.allow, true, '#4: intact staged adapter must pass even when rolled-back pack differs: ' + JSON.stringify(adapterOkAfterRollback));
  assert.equal(adapterOkAfterRollback.adapterRecovery, true);
  // Tamper the staged adapter -> must deny with adapterCorrupt!
  fs.appendFileSync(path.join(opRb.adapterPackRoot, ADAPTER_RELATIVE_FILES[0]), '\n// tampered-staged\n');
  const adapterTampered = evaluateBoundary({
    root: f.root, monoRoot: f.root, profile: 'claude', configDir: f.claude, mode: 'work',
    expectedSid: 'chat-a-live', home: f.home, checkAlive: false,
    currentClock: makeClock(200),
  }, JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: 'chat-a-live', cwd: f.product,
    transcript_path: chatAJournal, tool_name: 'Bash', tool_use_id: 'tu-adp-bad', tool_input: { command: 'ls' },
  }));
  assert.equal(adapterTampered.allow, false);
  assert.equal(adapterTampered.adapterCorrupt, true);
  closeOperation(f.root, opRb.id, { outcome: 'rolled-back', collected: true, removeActiveFile: true });

  // #5 & #6: prepareProbeBaseline on an older pre-T4 release (WITHOUT workbench-operation.mjs AND with version 1.1.0)
  // succeeds cleanly AND builds roles/version 1.1.0 from the target baseline pack (NOT running installer's version)!
  const preT4Pack = path.join(f.tmp, 'pre-t4-1.1.0');
  fs.cpSync(f.releases['v1.1.0'].folder, preT4Pack, { recursive: true, verbatimSymlinks: true });
  fs.rmSync(path.join(preT4Pack, 'scripts/workbench-operation.mjs'), { force: true });
  fs.rmSync(path.join(preT4Pack, 'scripts/workbench-holders.mjs'), { force: true });
  // Match real pre-T4 origin/main where workbench.mjs / workbench-install.mjs / agent-launch.mjs do not import T4/T6 modules.
  const preWb = path.join(preT4Pack, 'scripts/workbench.mjs');
  fs.writeFileSync(preWb, fs.readFileSync(preWb, 'utf8')
    .replace(/import \{ checkOperationEntryBan \} from '\.\/workbench-operation\.mjs';\n/u, '')
    .replace(/const opBan = checkOperationEntryBan\(root\);\n\s*need\(!opBan\.blocked[^\n]+\n/u, ''));
  const preWbi = path.join(preT4Pack, 'scripts/workbench-install.mjs');
  fs.writeFileSync(preWbi, fs.readFileSync(preWbi, 'utf8')
    .replace(/import \{[^\n]+workbench-operation\.mjs';\n/u, ''));
  const preAl = path.join(preT4Pack, 'scripts/agent-launch.mjs');
  fs.writeFileSync(preAl, fs.readFileSync(preAl, 'utf8')
    .replace(/import \{ assertDirectLaunchAllowed \} from '\.\/workbench-holders\.mjs';\n/u, '')
    .replace(/\s*assertDirectLaunchAllowed\(\{ packRoot \}\);\n/gu, '\n'));
  const preCr = path.join(preT4Pack, 'scripts/code-review.mjs');
  fs.writeFileSync(preCr, fs.readFileSync(preCr, 'utf8')
    .replace(/import \{ assertDirectLaunchAllowed \} from '\.\/workbench-holders\.mjs';\n/u, '')
    .replace(/\s*assertDirectLaunchAllowed\(\{ packRoot \}\);\n/gu, '\n'));
  const p5Root = probeRootFor(f.home, 'pret4base');
  reserveTestSession(f.root, { workbenchId: 'wb-pret4', claudeId: 'cl-pret4', profile: 'claude', purpose: 'probe', root: p5Root });
  const p5Base = prepareProbeBaseline({
    home: f.home, workRoot: f.root, registry: registryPath(f.root),
    label: 'pret4base',
    manifest: {
      schema: 1, label: 'pret4base', product: 'mono-agent-workflow', profiles: ['claude'],
      target: { project: 'P-MONO-414', projectId: 'proj-414' },
      sessions: [{ workbenchId: 'wb-pret4', claudeId: 'cl-pret4', profile: 'claude', purpose: 'probe' }],
    },
    baselinePackRoot: preT4Pack, extraProfiles: [f.depot], env: f.env,
  });
  assert.equal(p5Base.publication.version, '1.1.0', '#5/#6: baseline publication must use target pack version 1.1.0 even without workbench-operation.mjs');
  const p5Rb = rollbackProbeToBaseline({
    home: f.home, workRoot: f.root, registry: registryPath(f.root),
    label: 'pret4base', reason: 'test version', extraProfiles: [f.depot], env: f.env,
  });
  assert.equal(p5Rb.publication.version, '1.1.0', '#6: probe rollback must build roles & version from baseline pack 1.1.0');

  // r2 #2: After probe rollback from candidate 1.2.0 to baseline 1.1.0 and adoption of pub #N+1 (1.1.0),
  // invoking candidate 1.2.0's workbench-install.mjs (U10 version selection) MUST succeed and return
  // baselinePackRoot (1.1.0) instead of failing with «устаревшая сборка».
  const r2ProbeRoot = probeRootFor(f.home, 'r2probe');
  reserveTestSession(f.root, { workbenchId: 'wb-r2p', claudeId: 'cl-r2p', profile: 'claude', purpose: 'probe', root: r2ProbeRoot });
  const r2Manifest = {
    schema: 1, label: 'r2probe', product: 'mono-agent-workflow', profiles: ['claude'],
    target: { project: 'P-MONO-414', projectId: 'proj-414' },
    sessions: [{ workbenchId: 'wb-r2p', claudeId: 'cl-r2p', profile: 'claude', purpose: 'probe' }],
  };
  const r2Base = prepareProbeBaseline({
    home: f.home, workRoot: f.root, registry: registryPath(f.root),
    label: 'r2probe', manifest: r2Manifest, baselinePackRoot: f.releases['v1.1.0'].folder,
    extraProfiles: [f.depot], env: f.env,
  });
  assert.equal(r2Base.publication.version, '1.1.0');
  const r2Cand = prepareLabeledProbe({
    home: f.home, workRoot: f.root, registry: registryPath(f.root),
    label: 'r2probe', manifest: r2Manifest, packRoot: f.releases['v1.2.0'].folder,
    extraProfiles: [f.depot], env: f.env,
  });
  assert.equal(r2Cand.publication.version, '1.2.0');
  const r2Rb = rollbackProbeToBaseline({
    home: f.home, workRoot: f.root, registry: registryPath(f.root),
    label: 'r2probe', reason: 'r2 rollback verify', extraProfiles: [f.depot], env: f.env,
  });
  assert.equal(r2Rb.publication.version, '1.1.0');
  // Create transitioning probe chat journal & adopt rollback publication N+1 (1.1.0).
  const r2ProbeJournal = writeJournal(f.claude, f.product, 'cl-r2p', [
    { type: 'user', sessionId: 'cl-r2p', cwd: f.product, timestamp: '2026-12-20T09:00:00.000Z', message: { content: 'веди проекты Mono' } },
  ]);
  writeSessionFile(f.claude, 61099, { sessionId: 'cl-r2p', cwd: f.product, procStart: Date.parse('2026-12-20T09:00:00.000Z'), version: '2.1.300' });
  const r2U4 = readU4Bundle(r2ProbeRoot, r2Rb.publication.number, 'claude', 'cl-r2p');
  assert.ok(r2U4, 'U4 bundle must exist for rollback publication');
  const r2Files = [r2U4.list.file, ...r2U4.rules.map(r => r.file), r2U4.role.file];
  for (let i = 0; i < r2Files.length; i++) {
    const tid = `tu-r2p-${i}`;
    appendJournal(r2ProbeJournal, [
      { type: 'assistant', sessionId: 'cl-r2p', cwd: f.product, timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: tid, name: 'Read', input: { file_path: r2Files[i] } }] } },
      { type: 'user', sessionId: 'cl-r2p', cwd: f.product, timestamp: new Date().toISOString(), toolUseResult: { file: { filePath: r2Files[i], content: fs.readFileSync(r2Files[i], 'utf8') } }, message: { content: [{ type: 'tool_result', tool_use_id: tid, content: 'ok' }] } },
    ]);
  }
  recordAdoption({ root: r2ProbeRoot, publication: r2Rb.publication, profile: 'claude', claudeId: 'cl-r2p', journalFile: r2ProbeJournal });
  // Isolate T4.7's version-selection CLI call from the test runner's ambient parent tree
  // (Terminal -> root login, Workbench, launchd, etc.) with an explicit CLI process stub.
  const t47Stub = path.join(f.tmp, 't47-cli-origin-stub.mjs');
  fs.writeFileSync(t47Stub, `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const orig = cp.execFileSync;
cp.execFileSync = function(bin, args, opts) {
  if (bin === '/bin/ps') {
    const pIdx = args.indexOf('-p');
    const pid = pIdx >= 0 ? String(args[pIdx + 1]) : '';
    const outSpec = args[args.indexOf('-o') + 1] ?? '';
    if (outSpec === 'ppid=,comm=' && pid === String(process.ppid)) return '1 /bin/sh\\n';
  }
  return orig.apply(this, arguments);
};
syncBuiltinESMExports();
`);
  const t47NodeOpts = '--import=' + pathToFileURL(t47Stub).href;
  const candCheck = spawnSync(process.execPath, [
    path.join(f.releases['v1.2.0'].folder, 'scripts/workbench-install.mjs'),
  ], {
    cwd: f.product,
    env: { ...f.env, CLAUDE_CONFIG_DIR: f.claude, CLAUDE_SESSION_ID: 'cl-r2p', NODE_OPTIONS: t47NodeOpts },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(candCheck.status, 0, 'r2 #2: candidate 1.2.0 workbench-install.mjs must succeed after rollback & adoption: ' + candCheck.stderr);
  assert.equal(candCheck.stdout.trim(), r2Base.baseline.baselinePackRoot, 'r2 #2: must return baseline 1.1.0 pack root');
  // Without re-exec/version selection (MONO_WB_NO_REEXEC=1), candidate 1.2.0 MUST still refuse!
  const candNoReexec = spawnSync(process.execPath, [
    path.join(f.releases['v1.2.0'].folder, 'scripts/workbench-install.mjs'),
  ], {
    cwd: f.product,
    env: { ...f.env, CLAUDE_CONFIG_DIR: f.claude, CLAUDE_SESSION_ID: 'cl-r2p', MONO_WB_NO_REEXEC: '1', NODE_OPTIONS: t47NodeOpts },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.notEqual(candNoReexec.status, 0, 'r2 #2: cross-version probe check without allowVersionSelection/reexec must refuse');

  // #7: --detach with an unavailable tag settles operation as closed not-installed with reason (never stuck in waiting)!
  const detachRes = spawnSync(process.execPath, [
    path.join(REPO_ROOT, 'scripts/pack-install.mjs'),
    '--detach',
    '--root', f.root,
    '--repo', f.repo,
    '--config', f.config,
    '--tag', 'v9.9.9-missing',
  ], { env: f.env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(detachRes.status, 0, detachRes.stdout + detachRes.stderr);
  const detachJson = JSON.parse(detachRes.stdout);
  assert.equal(detachJson.started, true);
  assert.ok(detachJson.operationId);
  // Wait briefly for the detached child to fail on the missing tag and settle the operation record.
  let finalStatus = null;
  for (let i = 0; i < 150; i++) {
    const st = spawnSync(process.execPath, [
      path.join(REPO_ROOT, 'scripts/pack-install.mjs'),
      '--root', f.root,
      '--operation-status', detachJson.operationId,
    ], { env: f.env, encoding: 'utf8', timeout: 15_000 });
    finalStatus = JSON.parse(st.stdout);
    if (finalStatus.open === false) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(finalStatus.found, true);
  assert.equal(finalStatus.open, false, '#7: failed detached install must close operation instead of staying in waiting');
  assert.equal(finalStatus.outcome, 'not-installed');
  assert.ok(finalStatus.reason && finalStatus.reason.length > 0, '#7: failed detached install must record error reason');
});

test('T4.8: Astra round-2 regression (#1): late chat B with completed main turn and growing subagent log holds under-lock re-check until growth stops', async t => {
  const f = makeFakeEnv(t, 'mono-t4-r2-sub-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));

  // Chat A is initially holding with an in-flight Agent call.
  const chatAJournal = writeJournal(f.claude, f.product, 'chat-a-r2', [
    { type: 'user', sessionId: 'chat-a-r2', cwd: f.product, timestamp: '2026-12-20T10:00:00.000Z', message: { content: 'веди проекты Mono' } },
    { type: 'assistant', sessionId: 'chat-a-r2', cwd: f.product, timestamp: '2026-12-20T10:00:01.000Z', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu-a1', name: 'Agent', input: { prompt: 'busy' } }] } },
  ]);
  writeSessionFile(f.claude, 62001, { sessionId: 'chat-a-r2', cwd: f.product, procStart: Date.now() - 30_000, version: '2.1.300' });

  const livePids = new Set([62001, 62002]);
  const r2Promise = f.runInstall('v1.2.0', {
    checkLiveClaudeAlive: true,
    isPidAlive: pid => livePids.has(pid),
    readClock: () => makeClock(100),
    u5PollIntervalMs: 30,
  });

  // Deterministically wait until installer has actually entered U5 wait on chat A.
  for (let i = 0; i < 400; i++) {
    if (readOperation(f.root)?.waitingSinceClock) break;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.ok(readOperation(f.root)?.waitingSinceClock, 'installer must enter U5 wait on chat A');

  // Late chat B joins during chat A's wait: its MAIN turn is already COMPLETE (end_turn),
  // AND its subagent journal has NO pending tool_use line — only growing text lines!
  const chatBJournal = writeJournal(f.claude, f.product, 'chat-b-r2', [
    { type: 'user', sessionId: 'chat-b-r2', cwd: f.product, timestamp: new Date().toISOString(), message: { content: 'веди проекты Mono' } },
    { type: 'assistant', sessionId: 'chat-b-r2', cwd: f.product, timestamp: new Date().toISOString(), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Готово' }] } },
  ]);
  const subDir = path.join(path.dirname(chatBJournal), 'chat-b-r2', 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const subFile = path.join(subDir, 'agent-b1.jsonl');
  fs.writeFileSync(subFile, JSON.stringify({ type: 'assistant', agentId: 'b1', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'step 0' }] } }) + '\n');
  writeSessionFile(f.claude, 62002, { sessionId: 'chat-b-r2', cwd: f.product, procStart: Date.now(), version: '2.1.300' });

  // Verify direct unit contract: newly appeared subagent file after an empty `{}` prior snapshot MUST hold!
  const newSubChk = inspectSessionTurnBoundary({
    configDir: f.claude, claudeId: 'chat-b-r2', journalFile: chatBJournal,
    checkAlive: true, isPidAlive: pid => livePids.has(pid), pidOverride: 62002,
    previousSubagentStats: {},
  });
  assert.equal(newSubChk.holding, true, 'newly appeared subagent file after empty prior stats must hold');

  // Keep appending lines to chat B's subagent log every 15ms while releasing chat A!
  let subStep = 1;
  const growTimer = setInterval(() => {
    fs.appendFileSync(subFile, JSON.stringify({ type: 'assistant', agentId: 'b1', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: `step ${subStep++}` }] } }) + '\n');
  }, 15);

  appendJournal(chatAJournal, [
    { type: 'user', sessionId: 'chat-a-r2', cwd: f.product, timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tu-a1', content: 'done' }] } },
    { type: 'assistant', sessionId: 'chat-a-r2', cwd: f.product, timestamp: new Date().toISOString(), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done A' }] } },
  ]);

  try {
    // Wait until chat B's subagent log has grown across multiple poll intervals (10+ appends, >= 250ms).
    for (let i = 0; i < 200 && subStep < 12; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(subStep >= 12, 'subagent log must actually have grown across multiple polls');
    const midPub = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });
    assert.equal(midPub.version, '1.1.0', 'r2 #1: must NOT switch to 1.2.0 while late chat B subagent log keeps growing');
  } finally {
    clearInterval(growTimer);
  }

  // Once subagent growth stops, installer must complete switch to 1.2.0 cleanly!
  const r2 = await r2Promise;
  assert.equal(r2.outcome, 'installed', JSON.stringify(r2));
  assert.equal(readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).version, '1.2.0');
});

test('regression(astra-r1 #9): verifyHelperReceiptOnce rejects DescribeEntityTypes/SearchEntities as timeout recovery proof and catches cross-generation save_comment/PostComment duplicate effects', t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-r1-9-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const claude = path.join(tmp, '.claude');
  const product = path.join(tmp, 'product');
  fs.mkdirSync(product, { recursive: true });
  const issueUuid = '00000000-0000-4000-a000-000000000924';
  const commentUuid = '00000000-0000-4000-a000-000000000925';

  const j = writeJournal(claude, product, 'r1-9-orch', [
    { type: 'assistant', sessionId: 'r1-9-orch', cwd: product, timestamp: '2026-12-22T10:01:00.000Z', message: { content: [{ type: 'tool_use', id: 'order-9', name: 'Task', input: {} }] } },
    { type: 'user', sessionId: 'r1-9-orch', cwd: product, timestamp: '2026-12-22T10:01:02.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'order-9', is_error: true, content: 'тайм-аут помощника' }] } },
  ]);

  // DescribeEntityTypes MUST NOT satisfy post-timeout recovery verification.
  appendJournal(j, [
    { type: 'assistant', sessionId: 'r1-9-orch', cwd: product, timestamp: '2026-12-22T10:01:03.000Z', message: { content: [{ type: 'tool_use', id: 'chk-desc', name: 'mcp__linear__DescribeEntityTypes', input: {} }] } },
    { type: 'user', sessionId: 'r1-9-orch', cwd: product, timestamp: '2026-12-22T10:01:04.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'chk-desc', is_error: false, content: '{"types":["Issue"]}' }] } },
  ]);
  const afterDesc = verifyHelperReceiptOnce({ journalFile: j, claudeId: 'r1-9-orch', orderId: 'order-9' });
  assert.equal(afterDesc.ok, false);
  assert.equal(afterDesc.needsReadVerification, true);

  // SearchEntities MUST NOT satisfy post-timeout recovery verification.
  appendJournal(j, [
    { type: 'assistant', sessionId: 'r1-9-orch', cwd: product, timestamp: '2026-12-22T10:01:05.000Z', message: { content: [{ type: 'tool_use', id: 'chk-search', name: 'mcp__linear__SearchEntities', input: { entityType: 'Issue', query: 'MONO-924' } }] } },
    { type: 'user', sessionId: 'r1-9-orch', cwd: product, timestamp: '2026-12-22T10:01:06.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'chk-search', is_error: false, content: JSON.stringify({ entities: [{ id: issueUuid, entityName: 'Issue', identifier: 'MONO-924' }] }) }] } },
  ]);
  const afterSearch = verifyHelperReceiptOnce({ journalFile: j, claudeId: 'r1-9-orch', orderId: 'order-9' });
  assert.equal(afterSearch.ok, false);
  assert.equal(afterSearch.needsReadVerification, true);

  // RetrieveEntities returning a trashed entity MUST NOT satisfy recovery verification.
  appendJournal(j, [
    { type: 'assistant', sessionId: 'r1-9-orch', cwd: product, timestamp: '2026-12-22T10:01:07.000Z', message: { content: [{ type: 'tool_use', id: 'chk-trash', name: 'mcp__linear__RetrieveEntities', input: { entities: [{ type: 'Issue', id: 'MONO-924' }] } }] } },
    { type: 'user', sessionId: 'r1-9-orch', cwd: product, timestamp: '2026-12-22T10:01:08.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'chk-trash', is_error: false, content: JSON.stringify({ entities: [{ id: issueUuid, entityName: 'Issue', identifier: 'MONO-924', trashed: true }] }) }] } },
  ]);
  const afterTrash = verifyHelperReceiptOnce({ journalFile: j, claudeId: 'r1-9-orch', orderId: 'order-9' });
  assert.equal(afterTrash.ok, false);
  assert.equal(afterTrash.needsReadVerification, true);

  // Valid RetrieveEntities targeting Issue MONO-924 satisfies recovery verification.
  appendJournal(j, [
    { type: 'assistant', sessionId: 'r1-9-orch', cwd: product, timestamp: '2026-12-22T10:01:09.000Z', message: { content: [{ type: 'tool_use', id: 'chk-ok', name: 'mcp__linear__RetrieveEntities', input: { entities: [{ type: 'Issue', id: 'MONO-924' }] } }] } },
    { type: 'user', sessionId: 'r1-9-orch', cwd: product, timestamp: '2026-12-22T10:01:10.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'chk-ok', is_error: false, content: JSON.stringify({ entities: [{ id: issueUuid, entityName: 'Issue', identifier: 'MONO-924', trashed: false }] }) }] } },
  ]);
  const afterOk = verifyHelperReceiptOnce({ journalFile: j, claudeId: 'r1-9-orch', orderId: 'order-9' });
  assert.equal(afterOk.ok, true);
  assert.equal(afterOk.readVerified, true);

  // Identical save_comment + PostComment MUST collide on secondEffect: true!
  appendJournal(j, [
    { type: 'assistant', sessionId: 'r1-9-orch', cwd: product, timestamp: '2026-12-22T10:01:11.000Z', message: { content: [{ type: 'tool_use', id: 'w-old', name: 'mcp__linear__save_comment', input: { issueId: 'MONO-924', body: 'same text' } }] } },
    { type: 'assistant', sessionId: 'r1-9-orch', cwd: product, timestamp: '2026-12-22T10:01:12.000Z', message: { content: [{ type: 'tool_use', id: 'w-new', name: 'mcp__linear__PostComment', input: { target: { type: 'Issue', id: 'MONO-924' }, body: 'same text' } }] } },
  ]);
  const dupCrossGen = verifyHelperReceiptOnce({ journalFile: j, claudeId: 'r1-9-orch', orderId: 'order-9' });
  assert.equal(dupCrossGen.ok, false);
  assert.equal(dupCrossGen.secondEffect, true);

  // Identical save_comment(id) + EditComment MUST also collide on secondEffect: true!
  const jEdit = writeJournal(claude, product, 'r1-9-edit', [
    { type: 'assistant', sessionId: 'r1-9-edit', cwd: product, timestamp: '2026-12-22T10:02:00.000Z', message: { content: [{ type: 'tool_use', id: 'order-10', name: 'Task', input: {} }] } },
    { type: 'user', sessionId: 'r1-9-edit', cwd: product, timestamp: '2026-12-22T10:02:01.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'order-10', is_error: false, content: 'done' }] } },
    { type: 'assistant', sessionId: 'r1-9-edit', cwd: product, timestamp: '2026-12-22T10:02:02.000Z', message: { content: [{ type: 'tool_use', id: 'e-old', name: 'mcp__linear__save_comment', input: { id: commentUuid, body: 'edited' } }] } },
    { type: 'assistant', sessionId: 'r1-9-edit', cwd: product, timestamp: '2026-12-22T10:02:03.000Z', message: { content: [{ type: 'tool_use', id: 'e-new', name: 'mcp__linear__EditComment', input: { comment: { id: commentUuid }, body: 'edited' } }] } },
  ]);
  const dupEdit = verifyHelperReceiptOnce({ journalFile: jEdit, claudeId: 'r1-9-edit', orderId: 'order-10' });
  assert.equal(dupEdit.ok, false);
  assert.equal(dupEdit.secondEffect, true);
});

test('regression(astra-r2 #9): timeout recovery rejects RetrieveEntities(Issue A) returning Project B and collides save_document(content) with UpdateDocument(replace)', t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-r2-9-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const claude = path.join(tmp, '.claude');
  const product = path.join(tmp, 'product');
  fs.mkdirSync(product, { recursive: true });
  const issueUuid = '00000000-0000-4000-a000-000000000924';
  const otherIssueUuid = '00000000-0000-4000-a000-000000000999';
  const projUuid = '00000000-0000-4000-a000-000000000428';
  const docUuid = '00000000-0000-4000-a000-000000000500';

  const j = writeJournal(claude, product, 'r2-9-orch', [
    { type: 'assistant', sessionId: 'r2-9-orch', cwd: product, timestamp: '2026-12-22T11:01:00.000Z', message: { content: [{ type: 'tool_use', id: 'order-r2-9', name: 'Task', input: {} }] } },
    { type: 'user', sessionId: 'r2-9-orch', cwd: product, timestamp: '2026-12-22T11:01:02.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'order-r2-9', is_error: true, content: 'тайм-аут помощника' }] } },
  ]);

  // Querying Issue MONO-924 but getting Project P-MDEV-428 back MUST NOT verify recovery!
  appendJournal(j, [
    { type: 'assistant', sessionId: 'r2-9-orch', cwd: product, timestamp: '2026-12-22T11:01:03.000Z', message: { content: [{ type: 'tool_use', id: 'chk-wrong-type', name: 'mcp__linear__RetrieveEntities', input: { entities: [{ type: 'Issue', id: 'MONO-924' }] } }] } },
    { type: 'user', sessionId: 'r2-9-orch', cwd: product, timestamp: '2026-12-22T11:01:04.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'chk-wrong-type', is_error: false, content: JSON.stringify({ entities: [{ id: projUuid, entityName: 'Project', identifier: 'P-MDEV-428', trashed: false }] }) }] } },
  ]);
  const afterWrongType = verifyHelperReceiptOnce({ journalFile: j, claudeId: 'r2-9-orch', orderId: 'order-r2-9' });
  assert.equal(afterWrongType.ok, false);
  assert.equal(afterWrongType.needsReadVerification, true);

  // Querying Issue MONO-924 but getting a DIFFERENT Issue MONO-999 back MUST NOT verify recovery!
  appendJournal(j, [
    { type: 'assistant', sessionId: 'r2-9-orch', cwd: product, timestamp: '2026-12-22T11:01:05.000Z', message: { content: [{ type: 'tool_use', id: 'chk-wrong-id', name: 'mcp__linear__RetrieveEntities', input: { entities: [{ type: 'Issue', id: 'MONO-924' }] } }] } },
    { type: 'user', sessionId: 'r2-9-orch', cwd: product, timestamp: '2026-12-22T11:01:06.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'chk-wrong-id', is_error: false, content: JSON.stringify({ entities: [{ id: otherIssueUuid, entityName: 'Issue', identifier: 'MONO-999', trashed: false }] }) }] } },
  ]);
  const afterWrongId = verifyHelperReceiptOnce({ journalFile: j, claudeId: 'r2-9-orch', orderId: 'order-r2-9' });
  assert.equal(afterWrongId.ok, false);
  assert.equal(afterWrongId.needsReadVerification, true);

  // Matching Issue MONO-924 with valid UUID DOES verify recovery.
  appendJournal(j, [
    { type: 'assistant', sessionId: 'r2-9-orch', cwd: product, timestamp: '2026-12-22T11:01:07.000Z', message: { content: [{ type: 'tool_use', id: 'chk-match', name: 'mcp__linear__RetrieveEntities', input: { entities: [{ type: 'Issue', id: 'MONO-924' }] } }] } },
    { type: 'user', sessionId: 'r2-9-orch', cwd: product, timestamp: '2026-12-22T11:01:08.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'chk-match', is_error: false, content: JSON.stringify({ entities: [{ id: issueUuid, entityName: 'Issue', identifier: 'MONO-924', trashed: false }] }) }] } },
  ]);
  const afterMatch = verifyHelperReceiptOnce({ journalFile: j, claudeId: 'r2-9-orch', orderId: 'order-r2-9' });
  assert.equal(afterMatch.ok, true);
  assert.equal(afterMatch.readVerified, true);

  // save_document({ id, content: 'x' }) + UpdateDocument({ document: { id }, content: [{ type: 'replace', value: 'x' }] }) MUST collide!
  appendJournal(j, [
    { type: 'assistant', sessionId: 'r2-9-orch', cwd: product, timestamp: '2026-12-22T11:01:09.000Z', message: { content: [{ type: 'tool_use', id: 'doc-old', name: 'mcp__linear__save_document', input: { id: docUuid, content: 'x' } }] } },
    { type: 'assistant', sessionId: 'r2-9-orch', cwd: product, timestamp: '2026-12-22T11:01:10.000Z', message: { content: [{ type: 'tool_use', id: 'doc-new', name: 'mcp__linear__UpdateDocument', input: { document: { id: docUuid }, content: [{ type: 'replace', value: 'x' }] } }] } },
  ]);
  const dupDoc = verifyHelperReceiptOnce({ journalFile: j, claudeId: 'r2-9-orch', orderId: 'order-r2-9' });
  assert.equal(dupDoc.ok, false);
  assert.equal(dupDoc.secondEffect, true);
});

test('regression(astra-r3 #9): timeout recovery rejects Team RetrieveEntities (matching main get_team) and distinct UpdateIssue/save_issue priority writes do not collide', t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-r3-9-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const claude = path.join(tmp, '.claude');
  const product = path.join(tmp, 'product');
  fs.mkdirSync(product, { recursive: true });
  const teamUuid = '00000000-0000-4000-a000-000000000010';
  const issueUuid = '00000000-0000-4000-a000-000000000924';
  const stateUuid = '00000000-0000-4000-a000-000000000020';

  // 1. After Task timeout, get_team AND RetrieveEntities(Team/WorkflowState/ProjectUpdate) MUST keep needsReadVerification: true.
  const jTimeout = writeJournal(claude, product, 'r3-9-timeout', [
    { type: 'assistant', sessionId: 'r3-9-timeout', cwd: product, timestamp: '2026-12-22T12:01:00.000Z', message: { content: [{ type: 'tool_use', id: 'order-r3-9a', name: 'Task', input: {} }] } },
    { type: 'user', sessionId: 'r3-9-timeout', cwd: product, timestamp: '2026-12-22T12:01:01.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'order-r3-9a', is_error: true, content: 'тайм-аут помощника' }] } },
    { type: 'assistant', sessionId: 'r3-9-timeout', cwd: product, timestamp: '2026-12-22T12:01:02.000Z', message: { content: [{ type: 'tool_use', id: 'chk-old-team', name: 'mcp__linear__get_team', input: { query: teamUuid } }] } },
    { type: 'user', sessionId: 'r3-9-timeout', cwd: product, timestamp: '2026-12-22T12:01:03.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'chk-old-team', is_error: false, content: JSON.stringify({ id: teamUuid, key: 'Q' }) }] } },
    { type: 'assistant', sessionId: 'r3-9-timeout', cwd: product, timestamp: '2026-12-22T12:01:04.000Z', message: { content: [{ type: 'tool_use', id: 'chk-new-team', name: 'mcp__linear__RetrieveEntities', input: { entities: [{ type: 'Team', id: teamUuid }] } }] } },
    { type: 'user', sessionId: 'r3-9-timeout', cwd: product, timestamp: '2026-12-22T12:01:05.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'chk-new-team', is_error: false, content: JSON.stringify({ entities: [{ id: teamUuid, entityName: 'Team', key: 'Q' }] }) }] } },
    { type: 'assistant', sessionId: 'r3-9-timeout', cwd: product, timestamp: '2026-12-22T12:01:06.000Z', message: { content: [{ type: 'tool_use', id: 'chk-state', name: 'mcp__linear__RetrieveEntities', input: { entities: [{ type: 'WorkflowState', id: stateUuid }] } }] } },
    { type: 'user', sessionId: 'r3-9-timeout', cwd: product, timestamp: '2026-12-22T12:01:07.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'chk-state', is_error: false, content: JSON.stringify({ entities: [{ id: stateUuid, entityName: 'WorkflowState', name: 'Todo' }] }) }] } },
  ]);
  const blocked = verifyHelperReceiptOnce({ journalFile: jTimeout, claudeId: 'r3-9-timeout', orderId: 'order-r3-9a' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.needsReadVerification, true);

  // Control: RetrieveEntities(Issue) with matching target satisfies recovery.
  appendJournal(jTimeout, [
    { type: 'assistant', sessionId: 'r3-9-timeout', cwd: product, timestamp: '2026-12-22T12:01:08.000Z', message: { content: [{ type: 'tool_use', id: 'chk-issue', name: 'mcp__linear__RetrieveEntities', input: { entities: [{ type: 'Issue', id: issueUuid }] } }] } },
    { type: 'user', sessionId: 'r3-9-timeout', cwd: product, timestamp: '2026-12-22T12:01:09.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'chk-issue', is_error: false, content: JSON.stringify({ entities: [{ id: issueUuid, entityName: 'Issue', identifier: 'MONO-924', trashed: false }] }) }] } },
  ]);
  const recovered = verifyHelperReceiptOnce({ journalFile: jTimeout, claudeId: 'r3-9-timeout', orderId: 'order-r3-9a' });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.readVerified, true);

  // 2. After successful Task, sequential save_issue({id,priority:1}) + save_issue({id,priority:2})
  //    AND UpdateIssue({issue:{id},priority:1}) + UpdateIssue({issue:{id},priority:2}) MUST BOTH pass!
  for (const [label, w1, w2] of [
    ['old', { name: 'mcp__linear__save_issue', input: { id: issueUuid, priority: 1 } }, { name: 'mcp__linear__save_issue', input: { id: issueUuid, priority: 2 } }],
    ['new', { name: 'mcp__linear__UpdateIssue', input: { issue: { id: issueUuid }, priority: 1 } }, { name: 'mcp__linear__UpdateIssue', input: { issue: { id: issueUuid }, priority: 2 } }],
  ]) {
    const jDistinct = writeJournal(claude, product, `r3-9-${label}`, [
      { type: 'assistant', sessionId: `r3-9-${label}`, cwd: product, timestamp: '2026-12-22T12:02:00.000Z', message: { content: [{ type: 'tool_use', id: 'order-r3-9b', name: 'Task', input: {} }] } },
      { type: 'user', sessionId: `r3-9-${label}`, cwd: product, timestamp: '2026-12-22T12:02:01.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'order-r3-9b', is_error: false, content: 'done' }] } },
      { type: 'assistant', sessionId: `r3-9-${label}`, cwd: product, timestamp: '2026-12-22T12:02:02.000Z', message: { content: [{ type: 'tool_use', id: 'w1', ...w1 }] } },
      { type: 'assistant', sessionId: `r3-9-${label}`, cwd: product, timestamp: '2026-12-22T12:02:03.000Z', message: { content: [{ type: 'tool_use', id: 'w2', ...w2 }] } },
    ]);
    const res = verifyHelperReceiptOnce({ journalFile: jDistinct, claudeId: `r3-9-${label}`, orderId: 'order-r3-9b' });
    assert.equal(res.ok, true, `${label}: ${JSON.stringify(res)}`);
  }

  // Control: duplicate save_issue({id,priority:1}) + UpdateIssue({issue:{id},priority:1}) STILL collides.
  const jDup = writeJournal(claude, product, 'r3-9-dup', [
    { type: 'assistant', sessionId: 'r3-9-dup', cwd: product, timestamp: '2026-12-22T12:03:00.000Z', message: { content: [{ type: 'tool_use', id: 'order-r3-9c', name: 'Task', input: {} }] } },
    { type: 'user', sessionId: 'r3-9-dup', cwd: product, timestamp: '2026-12-22T12:03:01.000Z', message: { content: [{ type: 'tool_result', tool_use_id: 'order-r3-9c', is_error: false, content: 'done' }] } },
    { type: 'assistant', sessionId: 'r3-9-dup', cwd: product, timestamp: '2026-12-22T12:03:02.000Z', message: { content: [{ type: 'tool_use', id: 'w1', name: 'mcp__linear__save_issue', input: { id: issueUuid, priority: 1 } }] } },
    { type: 'assistant', sessionId: 'r3-9-dup', cwd: product, timestamp: '2026-12-22T12:03:03.000Z', message: { content: [{ type: 'tool_use', id: 'w2', name: 'mcp__linear__UpdateIssue', input: { issue: { id: issueUuid }, priority: 1 } }] } },
  ]);
  const dupRes = verifyHelperReceiptOnce({ journalFile: jDup, claudeId: 'r3-9-dup', orderId: 'order-r3-9c' });
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.secondEffect, true);
});

test('regression(astra-r4 P1.1): save_project({name,addTeams:[T]}) followed by CreateProject({name,teams:[{id:T}]}) counts as secondEffect', t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-r4-p11-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const claude = path.join(tmp, '.claude');
  const product = path.join(tmp, 'product');
  fs.mkdirSync(product, { recursive: true });
  const teamT = '00000000-0000-4000-a000-000000000010';
  const teamF = '00000000-0000-4000-a000-000000000099';

  const runPair = (name, w1, w2) => {
    const j = writeJournal(claude, product, `r4-p11-${name}`, [
      { type: 'assistant', sessionId: `r4-p11-${name}`, cwd: product, timestamp: '2026-12-22T13:00:00.000Z', message: { content: [{ type: 'tool_use', id: `ord-${name}`, name: 'Task', input: {} }] } },
      { type: 'user', sessionId: `r4-p11-${name}`, cwd: product, timestamp: '2026-12-22T13:00:01.000Z', message: { content: [{ type: 'tool_result', tool_use_id: `ord-${name}`, is_error: false, content: 'done' }] } },
      { type: 'assistant', sessionId: `r4-p11-${name}`, cwd: product, timestamp: '2026-12-22T13:00:02.000Z', message: { content: [{ type: 'tool_use', id: 'w1', ...w1 }] } },
      { type: 'assistant', sessionId: `r4-p11-${name}`, cwd: product, timestamp: '2026-12-22T13:00:03.000Z', message: { content: [{ type: 'tool_use', id: 'w2', ...w2 }] } },
    ]);
    return verifyHelperReceiptOnce({ journalFile: j, claudeId: `r4-p11-${name}`, orderId: `ord-${name}` });
  };

  // Control (main parity): duplicate save_project({ name: 'X', addTeams: [T] }) gives secondEffect: true.
  const mainDup = runPair('main-dup',
    { name: 'mcp__linear__save_project', input: { name: 'X', addTeams: [teamT] } },
    { name: 'mcp__linear__save_project', input: { name: 'X', addTeams: [teamT] } },
  );
  assert.equal(mainDup.ok, false);
  assert.equal(mainDup.secondEffect, true);

  // Astra input: save_project({ name: 'X', addTeams: [T] }) followed by CreateProject({ name: 'X', teams: [{ id: T }] }) gives secondEffect: true.
  const crossDup = runPair('cross-dup',
    { name: 'mcp__linear__save_project', input: { name: 'X', addTeams: [teamT] } },
    { name: 'mcp__linear__CreateProject', input: { name: 'X', teams: [{ id: teamT }] } },
  );
  assert.equal(crossDup.ok, false);
  assert.equal(crossDup.secondEffect, true);

  // setTeams followed by CreateProject also collides.
  const setDup = runPair('set-dup',
    { name: 'mcp__linear__save_project', input: { name: 'X', setTeams: [teamT] } },
    { name: 'mcp__linear__CreateProject', input: { name: 'X', teams: [{ id: teamT }] } },
  );
  assert.equal(setDup.ok, false);
  assert.equal(setDup.secondEffect, true);

  // Control: different team does NOT collide.
  const diffTeam = runPair('diff-team',
    { name: 'mcp__linear__save_project', input: { name: 'X', addTeams: [teamT] } },
    { name: 'mcp__linear__CreateProject', input: { name: 'X', teams: [{ id: teamF }] } },
  );
  assert.equal(diffTeam.ok, true);
});

test('MONO-1073: executable resolves root-owned /usr/bin/login when lsof cannot inspect it and Terminal chain does not break workbench-install', async t => {
  const { executable } = await import('./workbench-host.mjs');
  // Root-owned /usr/bin/login on macOS: lsof returns empty/fails for non-root user, ps -o uid= returns 0.
  const rootLoginRun = (bin, args) => {
    if (bin === '/usr/sbin/lsof') throw new Error('EPERM');
    if (bin === '/bin/ps' && args.includes('uid=')) return '  0\n';
    throw new Error(`unexpected ${bin}`);
  };
  assert.equal(executable(4242, 'login', rootLoginRun), '/usr/bin/login');
  // Non-root process spoofed as 'login' must still be rejected when lsof fails.
  const userLoginRun = (bin, args) => {
    if (bin === '/usr/sbin/lsof') throw new Error('EPERM');
    if (bin === '/bin/ps' && args.includes('uid=')) return '501\n';
    throw new Error(`unexpected ${bin}`);
  };
  assert.throws(() => executable(4242, 'login', userLoginRun), /не подтверждён путь процесса Workbench/);
  // Non-login basename (Claude) still requires lsof path confirmation.
  assert.throws(() => executable(4242, 'Claude', rootLoginRun), /не подтверждён путь процесса Workbench/);

  // End-to-end: workbench-install.mjs invoked inside a Terminal -> root-owned login -> zsh process chain
  // where lsof fails on login must succeed cleanly (reproduces T4.7 Terminal login chain failure).
  const f = makeFakeEnv(t, 'mono-1073-term-login-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));
  const stub = path.join(f.tmp, 'terminal-login-stub.mjs');
  fs.writeFileSync(stub, `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const orig = cp.execFileSync;
cp.execFileSync = function(bin, args, opts) {
  if (bin === '/bin/ps') {
    const pIdx = args.indexOf('-p');
    const pid = pIdx >= 0 ? String(args[pIdx + 1]) : '';
    const outSpec = args[args.indexOf('-o') + 1] ?? '';
    if (outSpec === 'ppid=,comm=') {
      if (pid === String(process.ppid)) return '900001 /bin/zsh\\n';
      if (pid === '900001') return '900002 login\\n';
      if (pid === '900002') return '1 /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal\\n';
    }
    if (outSpec === 'uid=' && pid === '900001') return '0\\n';
  }
  if (bin === '/usr/sbin/lsof') {
    throw new Error('lsof denied on root-owned login');
  }
  return orig.apply(this, arguments);
};
syncBuiltinESMExports();
`);
  const installedPack = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).packRoots.claude;
  const res = spawnSync(process.execPath, [
    path.join(installedPack, 'scripts/workbench-install.mjs'),
  ], {
    cwd: f.product,
    env: { ...f.env, CLAUDE_CONFIG_DIR: f.claude, NODE_OPTIONS: '--import=' + pathToFileURL(stub).href },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(res.status, 0, `Terminal -> root login chain must succeed: ${res.stderr}`);
  assert.equal(res.stdout.trim(), installedPack);
});

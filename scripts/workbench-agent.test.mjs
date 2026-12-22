import './test-fixtures/decision-home.mjs';
import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  atomicJson,
  createLockFileAtomically,
  currentBootUuid,
  hasOpenDescriptors,
  processGroupOf,
  processStart,
  readJson,
  reclaimLock,
  transferLock,
  withLock,
  withLockSync,
} from './runtime.mjs';
import { probeLoginStatus } from './login-preflight.mjs';
import { guard } from './orchestrator/launch.mjs';
import { installPack, startDetachedInstall } from './pack-install.mjs';
import {
  checkOperationEntryBan,
  closeOperation,
  computePlaceSnapshotSha256,
  createOperation,
  evaluateProcessReturn,
  isOperationDeadReadOnly,
  isReleasingMonoRecoveryCall,
  nextRollbackPublicationNumber,
  readOperation,
  readOperationById,
  recordRollbackIntent,
  updateOperation,
} from './workbench-operation.mjs';
import {
  AGENT_MAX_BOOTOUT_ATTEMPTS,
  AGENT_MAX_FAILURES,
  AGENT_THROTTLE_INTERVAL_S,
  agentLabelFor,
  agentOpDir,
  agentOutcomePath,
  buildAgentEnv,
  buildAgentPlist,
  cleanupAgent,
  cleanupLeftoverAgents,
  collectPublicationAdoptions,
  evaluatePulseWatchdog,
  killVerifiedProcessGroup,
  reconcileTransferredLockOnChildExit,
  recordAgentFailure,
  recordAgentRunStart,
  registerTemporaryAgent,
  runAgentReadinessChecks,
  runAgentRecoveryStep,
  selectAgentMode,
  stageAgentBundle,
  verifyAgentBundleIntegrity,
  verifyAgentReadyMark,
  writeAgentPulse,
} from './workbench-agent.mjs';
import { evaluateBoundary } from './workbench-boundary.mjs';
import {
  hasValidAdoption,
  installBoundaryScript,
  markPublicationReady,
  operationPath,
  preparePublication,
  prepareU4Bundle,
  readAdoption,
  readPublication,
  readU4Bundle,
} from './workbench-publication.mjs';
import { fixtureGitEnv, fixtureProduct, registryPath } from './fixtures/workbench.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOOT_A = '11111111-2222-3333-4444-555555555555';
const BOOT_B = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const FREQ = 24_000_000n;

function makeClock(sec, bootUuid = BOOT_A) {
  return { ticks: (BigInt(sec) * FREQ).toString(), freq: FREQ.toString(), bootUuid };
}

function projectKey(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

function writeJournal(configDir, cwd, claudeId, lines) {
  const dir = path.join(configDir, 'projects', projectKey(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${claudeId}.jsonl`);
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

function appendJournal(file, lines) {
  fs.appendFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
}

function writeSessionFile(configDir, pid, payload) {
  const dir = path.join(configDir, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${pid}.json`);
  fs.writeFileSync(file, JSON.stringify({ pid, ...payload }) + '\n');
  return file;
}

function makeFakeInstallEnv(t, prefix = 'mono-t5-') {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  const binDir = path.join(tmp, 'bin');
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const product = path.join(home, 'Mono');
  const claude = path.join(home, '.claude');
  const depot = path.join(home, '.claude-depot');
  const codex = path.join(home, '.codex');
  for (const d of [home, repo, binDir, root, path.join(product, '.agents'), claude, depot, codex]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const env = {
    ...cleanEnv,
    ...fixtureGitEnv,
    HOME: home,
    CLAUDE_CONFIG_DIR: '',
    CODEX_HOME: codex,
    PATH: [binDir, process.env.PATH].join(path.delimiter),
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
  for (const version of ['1.1.0', '1.2.0']) {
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
    fs.writeFileSync(path.join(binDir, name), fakeCli, { mode: 0o755 });
  }
  for (const dir of [claude, depot]) {
    atomicJson(path.join(dir, 'settings.json'), { customForeignKey: 'keep-me' });
    atomicJson(path.join(dir, 'plugins/installed_plugins.json'), { version: 2, plugins: {} });
  }
  const runInstall = (tag, extra = {}) => installPack(
    { root, repo, tag, config, home, env, profiles: [depot], checkLiveClaudeAlive: false, readClock: () => makeClock(100), ...extra },
    { processes: () => [], cwdOf: () => product, restartWatcher: async () => {} },
  );
  return { tmp, home, claude, depot, codex, root, product, repo, config, releases, binDir, env, runInstall };
}

test('T5.1: Proven-death lock creation/reclaim (every table row + Probe 24) and login-probe process-group kill', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-t5-locks-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Atomic lock creation via linkSync leaves ZERO empty window & keeps continuous open fd.
  const atomicLock = path.join(dir, 'atomic.lock');
  const created = createLockFileAtomically(atomicLock, { pid: process.pid, lockId: 'id-1' });
  try {
    assert.equal(readJson(atomicLock).lockId, 'id-1');
    // Positive-control lsof sees our held fd as open!
    const openCheck = hasOpenDescriptors(atomicLock);
    assert.equal(openCheck.ok, true, JSON.stringify(openCheck));
    assert.equal(openCheck.open, true, 'active holder fd must be visible to lsof');
  } finally {
    fs.closeSync(created.fd);
    fs.unlinkSync(atomicLock);
  }

  // 2. Probe 24: Empty launch.lock & empty settings.lock — refused while held open, reclaimed when closed, refused on lsof error!
  for (const [name, opts] of [
    ['launch.lock', {}],
    ['settings.json.lock', { settingsLock: true }],
  ]) {
    const lf = path.join(dir, name);
    fs.writeFileSync(lf, '');
    // Live holder keeping fd open -> MUST refuse!
    const liveFd = fs.openSync(lf, 'r+');
    try {
      assert.throws(() => reclaimLock(lf, opts), /operation locked/u, `live open ${name} must be refused`);
    } finally {
      fs.closeSync(liveFd);
    }
    // lsof error = unproven -> MUST refuse!
    assert.throws(
      () => reclaimLock(lf, { ...opts, hasOpenDescriptors: () => ({ ok: false, open: true, error: 'lsof EPERM' }) }),
      /operation locked/u,
      `lsof error on ${name} must fail closed`,
    );
    // Closed empty file -> reclaimed cleanly by real lsof!
    const res = reclaimLock(lf, opts);
    assert.equal(res.reclaimed, true);
    assert.equal(fs.existsSync(lf), false);
  }

  // 3. Settings lock with packInstall: true -> reclaimed via lockTreeDead (NOT lsof), without packInstall -> lsof!
  const setLock = path.join(dir, 'mono.config.lock');
  atomicJson(setLock, { pid: 999991, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999991, packInstall: true, lockId: 'set-1' });
  const setRes = reclaimLock(setLock, {
    settingsLock: true,
    isLockTreeDead: h => h.pid === 999991,
    hasOpenDescriptors: () => { throw new Error('must not call lsof for packInstall settings lock'); },
  });
  assert.equal(setRes.reclaimed, true);
  assert.equal(setRes.reason, 'settings-pack-install-dead');

  atomicJson(setLock, { pid: 999992, lockId: 'set-2' });
  const holdSetFd = fs.openSync(setLock, 'r');
  try {
    assert.throws(() => reclaimLock(setLock, { settingsLock: true }), /operation locked/u);
  } finally {
    fs.closeSync(holdSetFd);
  }
  assert.equal(reclaimLock(setLock, { settingsLock: true }).reclaimed, true);

  // 4. Stale .reclaim marker: PID+start dead recovers, live refuses; empty .reclaim requires NO open fd AND NO live pack-install/task-change/retire!
  const targetLock = path.join(dir, 'dispatch.lock');
  const marker = targetLock + '.reclaim';
  atomicJson(targetLock, { pid: 999993, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999993, lockId: 'd-1' });
  atomicJson(marker, { pid: process.pid, procStart: processStart(process.pid) });
  assert.throws(() => reclaimLock(targetLock, { isLockTreeDead: () => true }), /reclaim/u, 'live .reclaim marker must refuse');

  atomicJson(marker, { pid: 999994, procStart: 'Mon Jan  1 00:00:00 2026' });
  assert.equal(reclaimLock(targetLock, {
    isLockTreeDead: () => true,
    processes: () => [{ pid: process.pid, ppid: 1, group: process.pid, state: 'S', procStart: processStart(process.pid), command: 'node test' }],
  }).reclaimed, true, 'dead PID+start .reclaim marker must recover');

  atomicJson(targetLock, { pid: 999993, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999993, lockId: 'd-2' });
  fs.writeFileSync(marker, '');
  assert.throws(() => reclaimLock(targetLock, {
    isLockTreeDead: () => true,
    processes: () => [{ pid: 88888, ppid: 1, group: 88888, state: 'S', procStart: 'x', command: 'node /repo/scripts/task-change.mjs' }],
  }), /reclaim/u, 'empty .reclaim with live task-change must refuse');
  assert.equal(reclaimLock(targetLock, {
    isLockTreeDead: () => true,
    processes: () => [{ pid: process.pid, ppid: 1, group: process.pid, state: 'S', procStart: processStart(process.pid), command: 'node test' }],
  }).reclaimed, true, 'empty .reclaim with no open fd and no live creator must recover');

  // 5. launch.lock without procStart/processGroup (legacy 0.75.1): ONLY prior boot allowed!
  const legacyLaunch = path.join(dir, 'launch.lock');
  atomicJson(legacyLaunch, { pid: 999995, lockId: 'l-old', bootUuid: BOOT_A, createdAt: new Date().toISOString() });
  assert.throws(() => reclaimLock(legacyLaunch, { currentBootUuid: BOOT_A, currentBootEpochMs: Date.now() - 60_000 }), /prior boot/u);
  assert.equal(reclaimLock(legacyLaunch, { currentBootUuid: BOOT_B }).reclaimed, true);

  // 6. Holder without processGroup (withLockSync legacy shape): operation supplies group OR prior boot; otherwise refuse!
  const noGroup = path.join(dir, 'nogroup.lock');
  atomicJson(noGroup, { pid: 999996, lockId: 'ng-1', bootUuid: BOOT_A, createdAt: new Date().toISOString() });
  assert.throws(() => reclaimLock(noGroup, { currentBootUuid: BOOT_A, currentBootEpochMs: Date.now() - 60_000 }), /processGroup/u);
  assert.equal(reclaimLock(noGroup, {
    currentBootUuid: BOOT_A,
    operation: { installer: { pid: 999996, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999996 } },
    isLockTreeDead: h => h.pid === 999996 && h.processGroup === 999996,
  }).reclaimed, true);

  // 7. Foreign operation-tagged lock refused unless allowDeadOperationReclaim is true.
  const opLock = path.join(dir, 'op-tagged.lock');
  atomicJson(opLock, { pid: 999997, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999997, lockId: 'op-l1', operationId: 'op-A' });
  assert.throws(() => reclaimLock(opLock, { callerOperationId: 'op-B', isLockTreeDead: () => true }), /belongs to operation op-A/u);
  assert.equal(reclaimLock(opLock, { callerOperationId: 'op-B', allowDeadOperationReclaim: true, isLockTreeDead: () => true }).reclaimed, true);

  // 8. probeLoginStatus kills entire process group (child + grandchild) on timeout!
  const probeBin = path.join(dir, 'hang-probe.sh');
  const grandchildPidFile = path.join(dir, 'grandchild.pid');
  fs.writeFileSync(probeBin, `#!/bin/sh
sleep 30 &
echo $! > "${grandchildPidFile}"
wait
`, { mode: 0o755 });
  const status = await probeLoginStatus('claude', { ...process.env, MONO_LOGIN_PROBE_BIN: probeBin }, { timeoutMs: 300 });
  assert.equal(status, null);
  await new Promise(resolve => setTimeout(resolve, 150));
  if (fs.existsSync(grandchildPidFile)) {
    const gcPid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim());
    if (Number.isSafeInteger(gcPid) && gcPid > 0) {
      let alive = true;
      try { process.kill(gcPid, 0); } catch { alive = false; }
      assert.equal(alive, false, 'grandchild inside login probe process group must be killed on timeout');
    }
  }
});

test('T5.2: Probe 20 — Gapless pack-install.lock transfer & all 7 crash cases of «Передача замка»', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-t5-xfer-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockFile = path.join(dir, 'pack-install.lock');

  const myStart = processStart(process.pid);
  const myGroup = processGroupOf(process.pid);

  // Atomic transferLock rejects wrong lockId and atomically swaps holder with zero gap.
  const init = createLockFileAtomically(lockFile, {
    pid: process.pid, procStart: myStart, processGroup: myGroup,
    lockId: 'agent-lock-1', operationId: 'op-20', bootUuid: BOOT_A,
  });
  fs.closeSync(init.fd);
  assert.throws(() => transferLock(lockFile, { expectedLockId: 'wrong-id', targetHolder: { pid: 12345, lockId: 'c1' } }), /lockId mismatch/u);

  const childLockId = 'child-lock-1';
  const returnLockId = 'agent-return-1';
  const transferred = transferLock(lockFile, {
    expectedLockId: 'agent-lock-1',
    targetHolder: { pid: process.pid, procStart: myStart, processGroup: myGroup, lockId: childLockId, operationId: 'op-20', bootUuid: BOOT_A },
  });
  assert.equal(transferred.lockId, childLockId);
  assert.equal(readJson(lockFile).lockId, childLockId);

  // Child adopts lock via withLock({ adoptedLock }) and atomically returns it to live agent on exit!
  let sawAdopted = false;
  await withLock(lockFile, async holder => {
    sawAdopted = holder.lockId === childLockId && holder.operationId === 'op-20';
  }, {
    adoptedLock: {
      lockId: childLockId,
      operationId: 'op-20',
      returnTo: { pid: process.pid, procStart: myStart, processGroup: myGroup, lockId: returnLockId, operationId: 'op-20' },
      isTargetAlive: () => true,
    },
  });
  assert.equal(sawAdopted, true);
  assert.equal(readJson(lockFile).lockId, returnLockId, 'child must gaplessly return lock to live agent');

  // If agent died while child ran -> child releases lock cleanly instead of stranding it.
  transferLock(lockFile, {
    expectedLockId: returnLockId,
    targetHolder: { pid: process.pid, procStart: myStart, processGroup: myGroup, lockId: 'child-lock-2', operationId: 'op-20' },
  });
  await withLock(lockFile, async () => {}, {
    adoptedLock: {
      lockId: 'child-lock-2',
      operationId: 'op-20',
      returnTo: { pid: 999998, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999998, lockId: 'dead-agent-ret' },
      isTargetAlive: () => false,
    },
  });
  assert.equal(fs.existsSync(lockFile), false, 'child must release lock when agent died');

  // All 7 rows of «Передача замка» table via reconcileTransferredLockOnChildExit:
  const agentHolder = { pid: 1001, procStart: 'T1', processGroup: 1001, lockId: 'ag-1', operationId: 'op-20' };
  const childHolder = { pid: 2002, procStart: 'T2', processGroup: 2002, lockId: 'ch-1', operationId: 'op-20' };
  const makeFreshAgent = () => {
    const h = { pid: 3003, procStart: 'T3', processGroup: 3003, lockId: 'ag-new', operationId: 'op-20' };
    atomicJson(lockFile, h);
    return h;
  };

  // Case 3: Child died BEFORE transfer while agent alive -> lockId is still ag-1; agent MUST NOT unlink its lock, kills child group, counts failure!
  atomicJson(lockFile, agentHolder);
  let killedGroup = false;
  const c3 = reconcileTransferredLockOnChildExit({
    installLock: lockFile, opId: 'op-20', agentHolder, childHolder, returnLockId: 'ret-1',
    killChildGroup: () => { killedGroup = true; },
  });
  assert.equal(c3.case, 'child-died-before-transfer');
  assert.equal(c3.lockHeldByAgent, true);
  assert.equal(c3.countFailure, true);
  assert.equal(killedGroup, true);
  assert.equal(readJson(lockFile).lockId, 'ag-1', 'agent must keep its own lock intact');

  // Case 4: Child died AFTER transfer (before reading OR mid-work) -> lockId is ch-1 -> kill group, lockTreeDead, reclaim, re-acquire, verify places, count failure!
  atomicJson(lockFile, childHolder);
  let verifiedPlaces = false;
  const c4 = reconcileTransferredLockOnChildExit({
    installLock: lockFile, opId: 'op-20', agentHolder, childHolder, returnLockId: 'ret-1',
    isLockTreeDead: h => h.pid === 2002,
    reacquireFn: makeFreshAgent,
    verifyPlacesFn: () => { verifiedPlaces = true; return { ok: true }; },
  });
  assert.equal(c4.case, 'child-died-after-transfer');
  assert.equal(c4.lockHeldByAgent, true);
  assert.equal(c4.placesOk, true);
  assert.equal(verifiedPlaces, true);
  assert.equal(c4.countFailure, true);
  assert.equal(readJson(lockFile).lockId, 'ag-new');

  // Case 5a: Child exited after returning lock WITH outcome -> normal completion, no failure!
  atomicJson(lockFile, { ...agentHolder, lockId: 'ret-1' });
  const c5ok = reconcileTransferredLockOnChildExit({
    installLock: lockFile, opId: 'op-20', agentHolder, childHolder, returnLockId: 'ret-1', childOutcome: 'rolled-back',
  });
  assert.equal(c5ok.case, 'child-returned-success');
  assert.equal(c5ok.countFailure, false);

  // Case 5b: Child exited after returning lock WITHOUT outcome -> counts failure!
  const c5no = reconcileTransferredLockOnChildExit({
    installLock: lockFile, opId: 'op-20', agentHolder, childHolder, returnLockId: 'ret-1', childOutcome: null,
  });
  assert.equal(c5no.case, 'child-returned-no-outcome');
  assert.equal(c5no.countFailure, true);

  // Cases 1 & 6: Agent (or both) died BEFORE transfer -> restarted agent reclaims dead prev-agent lock by lockTreeDead!
  atomicJson(lockFile, { pid: 1001, procStart: 'T1', processGroup: 1001, lockId: 'old-ag', operationId: 'op-20' });
  const c1 = reconcileTransferredLockOnChildExit({
    installLock: lockFile, opId: 'op-20',
    agentHolder: { pid: 3003, procStart: 'T3', processGroup: 3003, lockId: 'ag-restarted', operationId: 'op-20' },
    childHolder, returnLockId: 'ret-2',
    isLockTreeDead: h => h.pid === 1001,
    reacquireFn: makeFreshAgent,
  });
  assert.equal(c1.case, 'reclaimed-dead-op-lock');
  assert.equal(c1.lockHeldByAgent, true);

  // Cases 2 & 7: Agent died AFTER transfer (child live or dead) -> restarted agent kills child group, verifies lockTreeDead, reclaims!
  atomicJson(lockFile, childHolder);
  const c2live = reconcileTransferredLockOnChildExit({
    installLock: lockFile, opId: 'op-20',
    agentHolder: { pid: 3003, procStart: 'T3', processGroup: 3003, lockId: 'ag-restarted', operationId: 'op-20' },
    childHolder, returnLockId: 'ret-2',
    isLockTreeDead: () => false,
  });
  assert.equal(c2live.case, 'child-still-live');
  assert.equal(c2live.retryLater, true);
});

test('T5.3: Probes 6, 8, 9 — Agent plist/env hygiene, bundle SHA-256, readiness checks, registration refusal, and 30 s mark window', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-t5-agent-prep-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'mono-agent-workflow');
  const repo = path.join(dir, 'repo');
  const config = path.join(dir, 'config.json');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  atomicJson(config, { project: { product: 'mono-agent-workflow' } });

  // Clean env strips test hooks and provider API keys.
  const cleanEnv = buildAgentEnv({ home: dir, user: 'sasha', logname: 'sasha', tmpdir: dir, binDirs: ['/opt/bin'] });
  assert.deepEqual(Object.keys(cleanEnv).sort(), ['HOME', 'LOGNAME', 'PATH', 'TMPDIR', 'USER']);
  assert.equal(cleanEnv.MONO_LOGIN_PROBE_BIN, undefined);
  assert.equal(cleanEnv.MONO_FAKE_LOGIN, undefined);

  const op = createOperation(root, {
    id: 'op-prep-1', tag: 'v1.2.0', version: '1.2.0', sha: 'a'.repeat(40),
    publicationNumber: 2, bootUuid: BOOT_A,
    installer: { pid: process.pid, procStart: processStart(process.pid), processGroup: processGroupOf(process.pid) },
  }).operation;

  const staged = stageAgentBundle({ root, opId: op.id, sourcePackRoot: REPO_ROOT });
  assert.equal(verifyAgentBundleIntegrity(staged.opDir, staged.bundleSha256).ok, true);

  // Plist has exact launchd invariants & never points to ~/Library/LaunchAgents.
  const label = agentLabelFor(root, 2, op.id);
  assert.match(label, /\.p2\./u);
  const plist = buildAgentPlist({
    label, agentScript: staged.agentScript, root, opId: op.id, pubNumber: 2,
    opDir: staged.opDir, manifestFile: staged.manifestFile, env: cleanEnv, logFile: path.join(root, 'a.log'),
  });
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/u);
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>1<\/integer>/u);
  assert.match(plist, /<key>ProcessType<\/key>\s*<string>Interactive<\/string>/u);
  assert.match(plist, /<key>LegacyTimers<\/key>\s*<true\/>/u);
  assert.doesNotMatch(plist, /AbandonProcessGroup/u);
  assert.doesNotMatch(plist, /MONO_LOGIN_PROBE_BIN|MONO_FAKE_LOGIN|ANTHROPIC_API_KEY/u);

  // Probe 9: Readiness check refuses on failed login (false / api-key / null) and never stores secrets.
  const badLogin = await runAgentReadinessChecks({
    root, opId: op.id, pubNumber: 2, opDir: staged.opDir, bundleSha256: staged.bundleSha256,
    repo, config, profiles: [{ name: 'claude', dir: path.join(dir, '.claude') }], codexHome: path.join(dir, '.codex'),
    readClock: () => makeClock(100),
    loginProbe: async engine => (engine === 'claude' ? 'api-key' : true),
    throttleWaitMs: 20,
  });
  assert.equal(badLogin.ok, false);
  assert.match(badLogin.reason, /api-key/u);

  // Readiness check refuses on unreadable repo/config (TCC ~/Documents simulation).
  const badRepo = await runAgentReadinessChecks({
    root, opId: op.id, pubNumber: 2, opDir: staged.opDir, bundleSha256: staged.bundleSha256,
    repo: path.join(dir, 'missing-repo'), config, profiles: [],
    readClock: () => makeClock(100), throttleWaitMs: 20,
  });
  assert.equal(badRepo.ok, false);
  assert.match(badRepo.reason, /репозиторию/u);

  // Probe 6: Registration refusal (launchctl bootstrap failure) rolls back cleanly and leaves no plist.
  const bootCalls = [];
  const regFail = await registerTemporaryAgent({
    root, opId: op.id, pubNumber: 2, opDir: staged.opDir, manifestFile: staged.manifestFile,
    agentScript: staged.agentScript, bundleSha256: staged.bundleSha256, expectedBootUuid: BOOT_A,
    launchctl: args => { bootCalls.push(args); return { ok: false, status: 5, stderr: 'service disabled in macOS' }; },
  });
  assert.equal(regFail.ok, false);
  assert.match(regFail.reason, /отказ регистрации/u);
  assert.equal(fs.existsSync(path.join(staged.opDir, 'agent.plist')), false);

  // Refuses placement outside opDir (e.g. ~/Library/LaunchAgents).
  const badDir = await registerTemporaryAgent({
    root, opId: op.id, pubNumber: 2, opDir: path.join(dir, 'Library/LaunchAgents'),
    manifestFile: staged.manifestFile, agentScript: staged.agentScript, bundleSha256: staged.bundleSha256,
  });
  assert.equal(badDir.ok, false);

  // Successful readiness mark (> ThrottleInterval) passes verification within 30 s and expires after 30 s!
  let fakeNow = 1_700_000_000_000;
  const regOk = await registerTemporaryAgent({
    root, opId: op.id, pubNumber: 2, opDir: staged.opDir, manifestFile: staged.manifestFile,
    agentScript: staged.agentScript, bundleSha256: staged.bundleSha256, expectedBootUuid: BOOT_A,
    launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
    throttleIntervalMs: 50,
    now: () => fakeNow,
    onBootstrapped: async () => {
      await runAgentReadinessChecks({
        root, opId: op.id, pubNumber: 2, opDir: staged.opDir, bundleSha256: staged.bundleSha256,
        repo, config, profiles: [{ name: 'claude', dir: path.join(dir, '.claude') }], codexHome: path.join(dir, '.codex'),
        readClock: () => makeClock(100),
        loginProbe: async () => true,
        throttleWaitMs: 60,
        sleep: async ms => { fakeNow += ms; },
        now: () => fakeNow,
      });
    },
  });
  assert.equal(regOk.ok, true, JSON.stringify(regOk));
  assert.equal(fs.statSync(regOk.plistPath).mode & 0o777, 0o600);
  assert.equal(verifyAgentReadyMark(staged.opDir, {
    opId: op.id, pubNumber: 2, expectedBundleSha256: staged.bundleSha256, expectedBootUuid: BOOT_A,
    throttleIntervalMs: 50, now: () => fakeNow + 10_000,
  }).ok, true);
  assert.equal(verifyAgentReadyMark(staged.opDir, {
    opId: op.id, pubNumber: 2, expectedBundleSha256: staged.bundleSha256, expectedBootUuid: BOOT_A,
    throttleIntervalMs: 50, now: () => fakeNow + 31_000,
  }).expired, true, 'mark older than 30 s must be rejected before first lock');

  // Probe 9: Tampered bundle file fails integrity check and agent exits 0 leaving operation open with reason!
  fs.appendFileSync(staged.agentScript, '\n// tampered\n');
  assert.equal(verifyAgentBundleIntegrity(staged.opDir, staged.bundleSha256).ok, false);
  const tamperedRun = await runAgentRecoveryStep({
    root, opId: op.id, pubNumber: 2, opDir: staged.opDir, bundleSha256: staged.bundleSha256,
    isLockTreeDead: () => true,
  });
  assert.equal(tamperedRun.mode, 'refused');
  assert.equal(tamperedRun.exitCode, 0);
  assert.equal(readOperation(root).open, true);
  assert.equal(readOperation(root).agentTerminal, true);
});

test('T5.4: Probes 4, 5, 7, 10, 11, 12, 18 — Agent recovery modes, pulse watchdog U2 clock, failure cap, self-cleanup & bootout leftovers', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-t5-agent-run-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'mono-agent-workflow');
  fs.mkdirSync(root, { recursive: true });
  atomicJson(path.join(root, 'control.json'), { state: 'active', halt: true, reason: 'owner-halt' });

  // Probe 4 & 5: Installer dies in pause (before first replacement), owner had halt: true ->
  // Mode `close` preserves owner halt, removes ONLY operation-tagged locks, closes op, and runs self-cleanup!
  const op1 = createOperation(root, {
    id: 'op-close-1', tag: 'v1.2.0', version: '1.2.0', sha: 'a'.repeat(40),
    publicationNumber: 2, bootUuid: BOOT_A,
    installer: { pid: 999901, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999901 },
    previousControl: { [root]: { state: 'active', halt: true, reason: 'owner-halt' } },
  }).operation;
  updateOperation(root, op1.id, d => { d.phase = 'pause'; d.locksTaken = true; d.holdU3 = true; });
  const staged1 = stageAgentBundle({ root, opId: op1.id, sourcePackRoot: REPO_ROOT });
  atomicJson(path.join(root, 'dispatch.lock'), {
    pid: 999901, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999901, lockId: 'd-op1', operationId: op1.id,
  });
  const bootoutCalls = [];
  const res1 = await runAgentRecoveryStep({
    root, opId: op1.id, pubNumber: 2, opDir: staged1.opDir, bundleSha256: staged1.bundleSha256,
    label: agentLabelFor(root, 2, op1.id),
    readClock: () => makeClock(100),
    isLockTreeDead: () => true,
    launchctl: args => { bootoutCalls.push(args); return { ok: true, status: 0, stdout: '', stderr: '' }; },
  });
  assert.equal(res1.mode, 'close');
  assert.equal(res1.outcome, 'not-installed');
  assert.equal(res1.cleaned, true);
  assert.equal(readOperation(root), null, 'closed operation must be archived and removed');
  assert.equal(fs.existsSync(path.join(root, 'dispatch.lock')), false, 'operation dispatch.lock must be reclaimed');
  assert.equal(readJson(path.join(root, 'control.json')).halt, true, 'owner halt must be preserved');
  assert.equal(fs.existsSync(staged1.opDir), false, 'opDir must be deleted on cleanup');
  assert.equal(fs.existsSync(agentOutcomePath(root, op1.id)), true, 'persistent outcome outside opDir must remain');
  assert.equal(bootoutCalls.length, 1);

  // Probe 5 & 7 & 18: Installer hangs (stepDeadline >= 120 s on U2 clock) after replacement started ->
  // kills verified group, records rollbackIntent(N+1), spawns child rollback with MONO_PACK_INSTALL_PARENT + clean env,
  // transfers pack-install.lock gaplessly, and handles active holder -> rollback-incomplete (exit 0, no waiting)!
  atomicJson(path.join(root, 'control.json'), { state: 'active' });
  const op2 = createOperation(root, {
    id: 'op-rb-2', tag: 'v1.2.0', version: '1.2.0', sha: 'b'.repeat(40),
    publicationNumber: 2, bootUuid: BOOT_A,
    installer: { pid: 999902, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999902 },
    previousControl: { [root]: { state: 'active' } },
  }).operation;
  updateOperation(root, op2.id, d => {
    d.phase = 'replace';
    d.locksTaken = true;
    d.startedReplacement = true;
    d.stepDeadline = { startedClock: makeClock(100), limitSeconds: 120 };
  });
  const staged2 = stageAgentBundle({ root, opId: op2.id, sourcePackRoot: REPO_ROOT });
  // Unreadable U2 clock MUST NOT trigger step timeout!
  const noClockRes = await runAgentRecoveryStep({
    root, opId: op2.id, pubNumber: 2, opDir: staged2.opDir, bundleSha256: staged2.bundleSha256,
    readClock: () => { throw new Error('sysctl failed'); },
    isLockTreeDead: () => false,
  });
  assert.equal(noClockRes.mode, 'monitor', 'unreadable U2 clock must never trigger step timeout');

  // At 225 s active time (>= 120 s limit), agent kills hung installer group and runs rollback child!
  let killedInstGroup = null;
  let spawnedEnv = null;
  let transferredLockDuringChild = null;
  const rbRes = await runAgentRecoveryStep({
    root, opId: op2.id, pubNumber: 2, opDir: staged2.opDir, bundleSha256: staged2.bundleSha256,
    readClock: () => makeClock(225),
    isLockTreeDead: () => false,
    killGroupFn: rec => { killedInstGroup = rec.processGroup; return { killed: true }; },
    spawnRollbackChild: async ({ installLock, agentHolder, returnLockId, env, transferToChild }) => {
      spawnedEnv = env;
      const ch = { pid: 77777, procStart: 'T77', processGroup: 77777, lockId: 'ch-rb-1', operationId: op2.id };
      transferToChild(ch);
      transferredLockDuringChild = readJson(installLock);
      transferLock(installLock, { expectedLockId: ch.lockId, targetHolder: { ...agentHolder, lockId: returnLockId } });
      return { outcome: 'rolled-back', childHolder: ch };
    },
  });
  assert.equal(killedInstGroup, 999902);
  assert.equal(spawnedEnv.MONO_PACK_INSTALL_PARENT, String(process.pid));
  assert.equal(spawnedEnv.MONO_LOGIN_PROBE_BIN, undefined);
  assert.equal(transferredLockDuringChild.lockId, 'ch-rb-1');
  assert.equal(rbRes.mode, 'rollback');
  assert.equal(rbRes.outcome, 'rolled-back');
  assert.equal(readOperation(root).rollbackIntent.publicationNumber, 3);
  fs.rmSync(path.join(path.dirname(root), 'pack-install.lock'), { force: true });

  // Probe 10/11: Cleanup MUST refuse while operation is open & !collected!
  const refuseClean = cleanupAgent({
    root, opId: op2.id, opDir: staged2.opDir, label: agentLabelFor(root, 3, op2.id),
    launchctl: () => ({ ok: true, status: 0 }),
  });
  assert.equal(refuseClean.cleaned, false);
  assert.equal(refuseClean.refused, true);

  // Active holder on rollback -> writes rollback-incomplete + agentTerminal: true + exits 0 without waiting!
  const holderRes = await runAgentRecoveryStep({
    root, opId: op2.id, pubNumber: 3, opDir: staged2.opDir, bundleSha256: staged2.bundleSha256,
    readClock: () => makeClock(230),
    isLockTreeDead: () => true,
    spawnRollbackChild: async () => ({ outcome: 'waiting', holderActive: true, reason: 'активный держатель' }),
  });
  assert.equal(holderRes.outcome, 'rollback-incomplete');
  assert.equal(holderRes.exitCode, 0);
  assert.equal(readOperation(root).agentTerminal, true);
  fs.rmSync(path.join(path.dirname(root), 'pack-install.lock'), { force: true });

  // Probe 12: Failed bootout stops after 3 attempts, records leftover, exits 0; next run removes leftover!
  closeOperation(root, op2.id, { outcome: 'rolled-back', collected: true, removeActiveFile: true });
  const failBootCalls = [];
  const label2 = agentLabelFor(root, 3, op2.id);
  const cleanFail = cleanupAgent({
    root, opId: op2.id, opDir: staged2.opDir, label: label2,
    launchctl: args => { failBootCalls.push(args); return { ok: false, status: 1, stderr: 'busy' }; },
  });
  assert.equal(cleanFail.cleaned, false);
  assert.equal(cleanFail.bootoutFailed, true);
  assert.equal(cleanFail.attempts, AGENT_MAX_BOOTOUT_ATTEMPTS);
  assert.equal(cleanFail.exitCode, 0);
  assert.equal(failBootCalls.length, 3);
  assert.equal(fs.existsSync(staged2.opDir), false, 'opDir deleted before bootout attempts');

  const leftoverRes = cleanupLeftoverAgents(root, { launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }) });
  assert.deepEqual(leftoverRes.cleaned, [label2]);
  assert.deepEqual(leftoverRes.remaining, []);

  // Pulse watchdog: 30 s U2 active time triggers kill; sleep doesn't count; unreadable clock NEVER kills!
  const wdDir = path.join(dir, 'wd');
  fs.mkdirSync(wdDir, { recursive: true });
  writeAgentPulse(wdDir, { pid: 55555, procStart: 'T55', readClock: () => makeClock(100) });
  assert.equal(evaluatePulseWatchdog({
    opDir: wdDir, targetPid: 55555, targetProcStart: 'T55', readClock: () => makeClock(129),
  }).action, 'ok');
  assert.equal(evaluatePulseWatchdog({
    opDir: wdDir, targetPid: 55555, targetProcStart: 'T55', readClock: () => { throw new Error('clock err'); },
  }).action, 'wait', 'unreadable U2 clock must never trigger watchdog kill');
  assert.equal(evaluatePulseWatchdog({
    opDir: wdDir, targetPid: 55555, targetProcStart: 'T55', readClock: () => makeClock(130),
  }).action, 'kill');

  // 3 restarts without new step counts 1 failure; 3 failures exhausts agent.
  const fDir = path.join(dir, 'failcount');
  fs.mkdirSync(fDir, { recursive: true });
  assert.equal(recordAgentRunStart(fDir, 'rollback:1').countedFailure, false);
  assert.equal(recordAgentRunStart(fDir, 'rollback:1').countedFailure, false);
  assert.equal(recordAgentRunStart(fDir, 'rollback:1').countedFailure, false);
  assert.equal(recordAgentRunStart(fDir, 'rollback:1').countedFailure, true);
  assert.equal(recordAgentFailure(fDir, { reason: 'err 2' }).exhausted, false);
  assert.equal(recordAgentFailure(fDir, { reason: 'err 3' }).exhausted, true);
  assert.equal(selectAgentMode({ open: true, readyAt: null, outcome: 'installed' }).submode, 'finish-finalization');
});

test('T5.5: «Возврат процесса» — Read-only dead-op recovery (U3, entry ban, guard, owner halt, U6 releasing Mono recovery after readyAt, reboot closeout)', async t => {
  const f = makeFakeInstallEnv(t, 'mono-t5-return-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));

  // Prepare an active work orchestrator session.
  const sid = 'work-ret-1';
  const jFile = writeJournal(f.claude, f.product, sid, [
    { type: 'user', sessionId: sid, cwd: f.product, timestamp: '2026-12-20T10:00:00.000Z', message: { content: 'веди проекты Mono' } },
  ]);
  writeSessionFile(f.claude, 65001, { sessionId: sid, cwd: f.product, procStart: Date.parse('2026-12-20T10:00:00.000Z'), version: '2.1.300' });

  const claudeSnap = computePlaceSnapshotSha256(f.claude, { kind: 'claude' });
  assert.equal(claudeSnap.ok, true);
  const readyRaw = fs.readFileSync(path.join(f.root, 'workbench/ready.json'), 'utf8');
  const pub1 = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });

  // Create an open operation that died BEFORE readyAt, with holdU3 + locksTaken + installer halt on control.json!
  const deadOp = createOperation(f.root, {
    id: 'op-dead-1', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: 2, bootUuid: BOOT_A,
    installer: { pid: 999801, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999801 },
  }).operation;
  updateOperation(f.root, deadOp.id, d => {
    d.locksTaken = true;
    d.holdU3 = true;
    d.phase = 'pause';
    d.preOpPlacesSha256 = { [f.claude]: { kind: 'claude', sha256: claudeSnap.sha256 } };
    d.preOpReadySha256 = pub1.readySha256;
    d.agent = { label: agentLabelFor(f.root, 2, deadOp.id), pid: 999802, procStart: 'Mon Jan  1 00:00:01 2026', processGroup: 999802, bootUuid: BOOT_A };
  });
  atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true, operationId: deadOp.id });

  // 1. While launchd job is STILL registered without terminal exit -> NOT dead!
  const aliveJob = isOperationDeadReadOnly(f.root, {
    currentBootUuid: BOOT_A,
    isLockTreeDead: () => true,
    checkLaunchdJob: () => ({ ok: true, registered: true }),
  });
  assert.equal(aliveJob.dead, false, 'registered launchd job without terminal mark must NOT be considered dead');
  assert.equal(checkOperationEntryBan(f.root, {
    home: f.home, currentBootUuid: BOOT_A, isLockTreeDead: () => true, checkLaunchdJob: () => ({ ok: true, registered: true }),
  }).blocked, true);

  // 2. After logout (launchctl print confirms job absent) OR reboot (bootUuid changed) -> DEAD without readyAt, places match SHA-256!
  const prOpts = {
    home: f.home,
    places: [f.claude],
    currentBootUuid: BOOT_A,
    isLockTreeDead: () => true,
    checkLaunchdJob: () => ({ ok: true, registered: false }),
  };
  const prOk = evaluateProcessReturn(f.root, prOpts);
  assert.equal(prOk.applies, true);
  assert.equal(prOk.dead, true);
  assert.equal(prOk.hasReadyAt, false);
  assert.equal(prOk.allowAction, true);
  assert.equal(prOk.bypassHoldU3, true);
  assert.equal(prOk.bypassOpHalt, true);

  // Entry ban lifted read-only (nothing written to operation.json!).
  const opBytesBefore = fs.readFileSync(operationPath(f.root), 'utf8');
  assert.equal(checkOperationEntryBan(f.root, prOpts).blocked, false);
  // Launch guard bypasses installer-tagged halt read-only!
  assert.doesNotThrow(() => guard(f.root, false, { ...prOpts, monoRoot: f.root }));
  assert.equal(fs.readFileSync(operationPath(f.root), 'utf8'), opBytesBefore, 'Возврат процесса must be strictly read-only');

  // Owner halt (NO operationId) STILL blocks even when operation is dead!
  atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true });
  assert.throws(() => guard(f.root, false, { ...prOpts, monoRoot: f.root }), /halt:/u, 'owner halt without operationId must always remain enforced');
  atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true, operationId: deadOp.id });

  // 3. Mismatched place SHA-256 -> refuses ONLY that action with «место не сверено, нужен Deploy»!
  const tamperedOpts = { ...prOpts, verifyPlace: () => ({ ok: false, reason: 'sha mismatch' }) };
  const prBad = evaluateProcessReturn(f.root, tamperedOpts);
  assert.equal(prBad.allowAction, false);
  assert.equal(prBad.reason, 'место не сверено, нужен Deploy');
  assert.throws(() => guard(f.root, false, { ...tamperedOpts, monoRoot: f.root }), /место не сверено, нужен Deploy/u);
  const u3Bad = evaluateBoundary({
    root: f.root, monoRoot: f.root, profile: 'claude', configDir: f.claude, mode: 'work',
    expectedSid: sid, home: f.home, checkAlive: false, ...tamperedOpts,
  }, JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: sid, cwd: f.product,
    transcript_path: jFile, tool_name: 'Bash', tool_use_id: 'tu-pr-bad', tool_input: { command: 'ls' },
  }));
  assert.equal(u3Bad.allow, false);
  assert.match(u3Bad.reason, /место не сверено, нужен Deploy/u);

  // 4. Dead operation WITH readyAt (!collected) — U6 «Открыто» releasing Mono orchestrator recovery exception!
  updateOperation(f.root, deadOp.id, d => {
    d.holdU3 = false;
    d.phase = 'collecting';
    d.outcome = 'installed';
    d.readyAt = pub1.readyAt;
    d.collected = false;
    d.agentTerminal = true;
  });
  const verifiedPack = pub1.packRoots.claude;
  // Unadopted Mono orchestrator calling arbitrary Bash or chained command -> DENIED!
  const badCmd = evaluateBoundary({
    root: f.root, monoRoot: f.root, profile: 'claude', configDir: f.claude, mode: 'work',
    expectedSid: sid, home: f.home, checkAlive: false,
    currentBootUuid: BOOT_B, isLockTreeDead: () => true,
  }, JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: sid, cwd: f.product,
    transcript_path: jFile, tool_name: 'Bash', tool_use_id: 'tu-rec-1',
    tool_input: { command: `node ${verifiedPack}/scripts/pack-install.mjs && echo pwn` },
  }));
  assert.equal(badCmd.allow, false, 'shell chaining in recovery command must be denied');

  const otherTool = evaluateBoundary({
    root: f.root, monoRoot: f.root, profile: 'claude', configDir: f.claude, mode: 'work',
    expectedSid: sid, home: f.home, checkAlive: false,
    currentBootUuid: BOOT_B, isLockTreeDead: () => true,
  }, JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: sid, cwd: f.product,
    transcript_path: jFile, tool_name: 'Edit', tool_use_id: 'tu-rec-2',
    tool_input: { file_path: path.join(f.product, 'AGENTS.md') },
  }));
  assert.equal(otherTool.allow, false, 'non-recovery tools must stay blocked');

  // Releasing Mono orchestrator invoking exact verified pack-install.mjs or deploy.mjs -> ALLOWED!
  const goodRecovery = evaluateBoundary({
    root: f.root, monoRoot: f.root, profile: 'claude', configDir: f.claude, mode: 'work',
    expectedSid: sid, home: f.home, checkAlive: false,
    currentBootUuid: BOOT_B, isLockTreeDead: () => true,
  }, JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: sid, cwd: f.product,
    transcript_path: jFile, tool_name: 'Bash', tool_use_id: 'tu-rec-3',
    tool_input: { command: `node ${path.join(verifiedPack, 'scripts/pack-install.mjs')} --root ${f.root} --tag v1.2.0` },
  }));
  assert.equal(goodRecovery.allow, true, 'verified Mono recovery command must break U6 deadlock: ' + JSON.stringify(goodRecovery));
  assert.equal(goodRecovery.deadReadyAtRecovery, true);

  // Non-Mono product cwd -> DENIED even with exact pack-install.mjs!
  const foreignCwdRec = isReleasingMonoRecoveryCall({
    mode: 'work', cls: { role: { inScope: true } }, cwd: '/tmp/other-product',
    monoRoot: f.root, publication: pub1, profile: 'claude',
    input: { tool_name: 'Bash', tool_input: { command: `node ${path.join(verifiedPack, 'scripts/deploy.mjs')} outcome` } },
  });
  assert.equal(foreignCwdRec.allow, false, 'non-Mono product orchestrator must not receive recovery exception');

  // 5. Next Deploy after reboot (bootUuid changed) closes prior collecting op and installs new tag cleanly!
  appendJournal(jFile, [
    { type: 'assistant', sessionId: sid, cwd: f.product, timestamp: '2026-12-20T10:00:05.000Z', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Готово' }] } },
  ]);
  atomicJson(path.join(f.root, 'control.json'), { state: 'idle' });
  const afterReboot = await f.runInstall('v1.2.0', { readClock: () => makeClock(50, BOOT_B), u5MaxPolls: 50 });
  assert.equal(afterReboot.outcome, 'installed', JSON.stringify(afterReboot));
  assert.equal(readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).version, '1.2.0');
});

test('T5.6: Probes 26 & 28 — Role entry blocked between first lock and pause (new code); 0.75.1 pre-pause role entry caught under pause, returns to prep, ready.json untouched', async t => {
  const f = makeFakeInstallEnv(t, 'mono-t5-p26-28-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));
  const readyBefore = fs.readFileSync(path.join(f.root, 'workbench/ready.json'), 'utf8');

  let probe26BlockedBeforePause = false;
  let injected0751Chat = false;
  let readyUntouchedAtRetry = false;
  let late0751Journal = null;
  let beforePauseCount = 0;

  const livePids = new Set([66001]);
  const r2Promise = f.runInstall('v1.2.0', {
    checkLiveClaudeAlive: true,
    isPidAlive: pid => livePids.has(pid),
    u5PollIntervalMs: 25,
    u5MaxPolls: 200,
    onBeforePause: async () => {
      beforePauseCount++;
      if (beforePauseCount === 1) {
        // Probe 26: New code MUST block entering orchestrator role right here (after first lock, BEFORE pause)!
        const ban = checkOperationEntryBan(f.root, { home: f.home, currentBootUuid: BOOT_A });
        probe26BlockedBeforePause = ban.blocked === true && ban.reason === 'установка ещё не завершена';

        // Probe 28: Simulate a 0.75.1 chat that ignores operation.json and acquires orchestrator role BEFORE pause,
        // with an active tool call still in flight!
        late0751Journal = writeJournal(f.claude, f.product, 'chat-0751-prepause', [
          { type: 'user', sessionId: 'chat-0751-prepause', cwd: f.product, timestamp: new Date().toISOString(), message: { content: 'веди проекты Mono' } },
          { type: 'assistant', sessionId: 'chat-0751-prepause', cwd: f.product, timestamp: new Date().toISOString(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu-751', name: 'Agent', input: { prompt: 'work' } }] } },
        ]);
        writeSessionFile(f.claude, 66001, { sessionId: 'chat-0751-prepause', cwd: f.product, procStart: Date.now(), version: '2.1.300' });
        injected0751Chat = true;
      }
    },
  });

  // Wait until post-pause re-check catches the 0.75.1 chat and returns operation to `waiting` (locks released, ready.json untouched!).
  for (let i = 0; i < 400; i++) {
    const op = readOperation(f.root);
    if (injected0751Chat && op?.phase === 'waiting' && op.locksTaken === false) {
      readyUntouchedAtRetry = fs.readFileSync(path.join(f.root, 'workbench/ready.json'), 'utf8') === readyBefore;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(probe26BlockedBeforePause, true, 'Probe 26: new code must block role entry between first lock and pause');
  assert.equal(injected0751Chat, true);
  assert.equal(readyUntouchedAtRetry, true, 'Probe 28: ready.json must remain untouched when 0.75.1 pre-pause entry returns op to preparation');
  assert.equal(readJson(path.join(f.root, 'control.json')).halt ?? false, false, 'Probe 28: pause must be restored before waiting');

  // Complete the 0.75.1 chat's turn -> installer retries preparation with updated selection and installs 1.2.0!
  appendJournal(late0751Journal, [
    { type: 'user', sessionId: 'chat-0751-prepause', cwd: f.product, timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tu-751', content: 'done' }] } },
    { type: 'assistant', sessionId: 'chat-0751-prepause', cwd: f.product, timestamp: new Date().toISOString(), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done 0751' }] } },
  ]);

  const r2 = await r2Promise;
  assert.equal(r2.outcome, 'installed', JSON.stringify(r2));
  assert.equal(beforePauseCount, 2, 'Probe 28: operation must have returned to preparation and re-entered pause cleanly');
  const pub2 = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pub2.version, '1.2.0');
  // U3 settings entry must now include the late 0.75.1 chat ID!
  const settingsRaw = fs.readFileSync(path.join(f.claude, 'settings.json'), 'utf8');
  assert.match(settingsRaw, /chat-0751-prepause/u, 'Probe 28: refreshed U3 hook must include newly discovered 0.75.1 chat');
});

test('T5.7: Astra round-1 regressions (#1-#8): default agent context/readiness, watchdog liveness & stepDeadline, productsRoot lock path, collect polling & post-readyAt outcome preservation, rollback pub N+1 > on-disk pub, --detach cross-tag rollback, and archived-op cleanup', async t => {
  const f = makeFakeInstallEnv(t, 'mono-t5-r1-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));
  const pub1 = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pub1.number, 1);

  // #2: Empty profiles without allowEmptyProfiles MUST be rejected by runAgentReadinessChecks;
  // staged agent-context.json is read automatically and cryptographically covered by bundleSha256!
  const opCtx = createOperation(f.root, {
    id: 'op-ctx-2', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    productsRoot: path.dirname(f.root), bootUuid: BOOT_A, home: f.home,
    installer: { pid: 999701, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999701 },
  }).operation;
  assert.equal(opCtx.previousPublicationNumber, 1, '#6: createOperation must capture on-disk publication number 1');
  const stagedNoProfiles = stageAgentBundle({ root: f.root, opId: opCtx.id, sourcePackRoot: REPO_ROOT });
  const emptyProfRes = await runAgentReadinessChecks({
    root: f.root, opId: opCtx.id, pubNumber: 2, opDir: stagedNoProfiles.opDir, bundleSha256: stagedNoProfiles.bundleSha256,
    readClock: () => makeClock(100), throttleWaitMs: 10,
  });
  assert.equal(emptyProfRes.ok, false, '#2: readiness check without profiles must fail closed');

  const stagedWithCtx = stageAgentBundle({
    root: f.root, opId: opCtx.id, sourcePackRoot: REPO_ROOT,
    context: {
      root: f.root, productsRoot: path.dirname(f.root), repo: f.repo, config: f.config,
      profiles: [{ name: 'claude', dir: f.claude }, { name: 'claude-depot', dir: f.depot }],
      codexHome: f.codex, tag: 'v1.2.0', home: f.home,
    },
  });
  // Tampering agent-context.json must fail bundle integrity verification!
  const ctxPath = path.join(stagedWithCtx.opDir, 'agent-context.json');
  const origCtx = fs.readFileSync(ctxPath, 'utf8');
  fs.writeFileSync(ctxPath, origCtx.replace('v1.2.0', 'v9.9.9'));
  assert.equal(verifyAgentBundleIntegrity(stagedWithCtx.opDir, stagedWithCtx.bundleSha256).ok, false, '#2: tampered agent-context.json must fail integrity');
  fs.writeFileSync(ctxPath, origCtx);
  const probedEngines = [];
  const okCtxRes = await runAgentReadinessChecks({
    root: f.root, opId: opCtx.id, pubNumber: 2, opDir: stagedWithCtx.opDir, bundleSha256: stagedWithCtx.bundleSha256,
    readClock: () => makeClock(100), throttleWaitMs: 10,
    loginProbe: async engine => { probedEngines.push(engine); return true; },
  });
  assert.equal(okCtxRes.ok, true, JSON.stringify(okCtxRes));
  assert.deepEqual(probedEngines.sort(), ['claude', 'claude', 'codex'], '#2: readiness must probe both Claude profiles and Codex from agent-context.json');

  // #4: Agent Mode `close` must reclaim pack-install.lock at dirname(root) (productsRoot), NOT root/pack-install.lock!
  const realInstallLock = path.join(path.dirname(f.root), 'pack-install.lock');
  atomicJson(realInstallLock, {
    pid: 999701, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999701,
    lockId: 'real-il-1', operationId: opCtx.id, bootUuid: BOOT_A,
  });
  const closeRes = await runAgentRecoveryStep({
    root: f.root, opId: opCtx.id, pubNumber: 2, opDir: stagedWithCtx.opDir, bundleSha256: stagedWithCtx.bundleSha256,
    label: agentLabelFor(f.root, 2, opCtx.id),
    readClock: () => makeClock(110),
    isLockTreeDead: () => true,
    launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
  });
  assert.equal(closeRes.mode, 'close');
  assert.equal(fs.existsSync(realInstallLock), false, '#4: Mode close must reclaim dirname(root)/pack-install.lock so next Deploy is unblocked');

  // #1 & #3: Real temporaryAgent wiring during installPack writes stepDeadline into operation.json and registers/verifies agent!
  let observedStepDeadline = null;
  let registeredLabel = null;
  let fakeNow = Date.now();
  const r2 = await f.runInstall('v1.2.0', {
    onBeforePause: async () => {
      observedStepDeadline = readOperation(f.root)?.stepDeadline ?? null;
    },
    temporaryAgent: {
      launchctl: args => {
        if (args[0] === 'bootstrap') registeredLabel = true;
        return { ok: true, status: 0, stdout: '', stderr: '' };
      },
      throttleIntervalMs: 10,
      now: () => fakeNow,
      onBootstrapped: async ({ label, opDir }) => {
        registeredLabel = label;
        const manifest = readJson(path.join(opDir, 'bundle-manifest.json'));
        const curOp = readOperation(f.root);
        const res = await runAgentReadinessChecks({
          root: f.root, opId: curOp.id, pubNumber: 2, opDir, bundleSha256: manifest.bundleSha256,
          readClock: () => makeClock(100), throttleWaitMs: 20,
          sleep: async ms => { fakeNow += ms; }, now: () => fakeNow,
          loginProbe: async () => true,
        });
        assert.equal(res.ok, true, JSON.stringify(res));
      },
    },
  });
  assert.equal(r2.outcome, 'installed', JSON.stringify(r2));
  assert.ok(registeredLabel, '#1: temporary agent must register during installPack');
  assert.ok(observedStepDeadline?.startedClock && observedStepDeadline.limitSeconds > 0, '#3: installer must record stepDeadline before timed steps');

  // #8: After successful install with 0 waiting chats (active operation.json archived & removed),
  // agent MUST look up archived operation and run self-cleanup (removing opDir & calling bootout) instead of noop!
  const archivedR2 = readOperationById(f.root, r2.operationId);
  assert.ok(archivedR2 && archivedR2.open === false);
  const bootoutArchived = [];
  const cleanupArchivedRes = await runAgentRecoveryStep({
    root: f.root, opId: r2.operationId, pubNumber: 2,
    opDir: archivedR2.agent.opDir, bundleSha256: archivedR2.agentBundleSha256,
    label: archivedR2.agent.label,
    readClock: () => makeClock(120),
    isLockTreeDead: () => true,
    launchctl: args => { bootoutArchived.push(args); return { ok: true, status: 0, stdout: '', stderr: '' }; },
  });
  assert.equal(cleanupArchivedRes.mode, 'cleanup', '#8: agent must clean up archived completed op instead of returning noop');
  assert.equal(cleanupArchivedRes.cleaned, true);
  assert.equal(fs.existsSync(archivedR2.agent.opDir), false, '#8: opDir must be removed');
  assert.equal(bootoutArchived.length, 1, '#8: launchctl bootout must be called');

  // #3: Real watchdog child process MUST stay alive (NOT exit immediately from unref())!
  const wdDir = path.join(f.tmp, 'wd-live');
  fs.mkdirSync(wdDir, { recursive: true });
  writeAgentPulse(wdDir, { pid: process.pid, procStart: processStart(process.pid), readClock: () => makeClock(100) });
  const wdChild = spawn(process.execPath, [
    path.join(REPO_ROOT, 'scripts/workbench-agent.mjs'),
    '--watchdog', '--op-dir', wdDir,
    '--target-pid', String(process.pid),
    '--target-start', String(processStart(process.pid) ?? ''),
    '--timeout-s', '30',
  ], { stdio: 'ignore' });
  try {
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(wdChild.exitCode, null, '#3: watchdog child must stay alive instead of exiting immediately');
  } finally {
    try { wdChild.kill('SIGTERM'); } catch {}
  }

  // #5: 12 consecutive polling ticks during uncollected `installed` operation MUST NOT overwrite outcome with `rollback-incomplete`;
  // and even 3 real restarts after readyAt MUST preserve `installed` outcome!
  const opCol = createOperation(f.root, {
    id: 'op-collect-5', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: 2, productsRoot: path.dirname(f.root), bootUuid: BOOT_A, home: f.home,
    installer: { pid: 999702, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999702 },
  }).operation;
  updateOperation(f.root, opCol.id, d => {
    d.phase = 'collecting';
    d.outcome = 'installed';
    d.readyAt = new Date().toISOString();
    d.collected = false;
    d.exitKind = 'handedOver';
  });
  const stagedCol = stageAgentBundle({ root: f.root, opId: opCol.id, sourcePackRoot: REPO_ROOT });
  for (let i = 0; i < 12; i++) {
    const tickRes = await runAgentRecoveryStep({
      root: f.root, opId: opCol.id, pubNumber: 2, opDir: stagedCol.opDir, bundleSha256: stagedCol.bundleSha256,
      countRestart: i === 0,
      readClock: () => makeClock(120 + i),
      isLockTreeDead: () => true,
    });
    assert.equal(tickRes.mode, 'collect', `#5: poll ${i} must stay in collect`);
    assert.equal(readOperation(f.root).outcome, 'installed', `#5: poll ${i} must keep outcome=installed`);
  }
  // Even after 3 real restarts (9+ countRestart calls without step change), readyAt outcome stays 'installed'!
  for (let i = 0; i < 12; i++) {
    await runAgentRecoveryStep({
      root: f.root, opId: opCol.id, pubNumber: 2, opDir: stagedCol.opDir, bundleSha256: stagedCol.bundleSha256,
      countRestart: true,
      readClock: () => makeClock(140 + i),
      isLockTreeDead: () => true,
    });
  }
  assert.equal(readOperation(f.root).outcome, 'installed', '#5: post-readyAt exhaustion must NEVER overwrite outcome with rollback-incomplete');
  assert.equal(readOperation(f.root).agentTerminal, true);
  closeOperation(f.root, opCol.id, { outcome: 'installed', collected: true, removeActiveFile: true });

  // #6 & #7: Crash during replacement BEFORE publicationNumber is written (pub #2 is on disk!) ->
  // nextRollbackPublicationNumber MUST assign 3 (> 2, never colliding with on-disk pub!), AND
  // repeat --detach with a DIFFERENT tag (v1.3.0) MUST roll back the prior dead v1.2.0 op instead of returning `unfinished installation`!
  const f7 = makeFakeInstallEnv(t, 'mono-t5-r1-detach-');
  // Add v1.3.0 release into f7 repo
  const git7 = (...args) => execFileSync('git', args, { cwd: f7.repo, env: f7.env, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(f7.repo, 'VERSION'), '1.3.0\n');
  git7('add', '.');
  git7('commit', '-qm', '1.3.0');
  git7('tag', 'v1.3.0');
  const folder13 = path.join(f7.tmp, 'rel-1.3.0');
  fs.mkdirSync(folder13);
  execFileSync('tar', ['-xf', '-', '-C', folder13], {
    input: execFileSync('git', ['archive', 'v1.3.0'], { cwd: f7.repo, env: f7.env, maxBuffer: 32 * 1024 * 1024 }),
  });
  const rels7 = readJson(path.join(f7.tmp, 'releases.json'));
  rels7['v1.3.0'] = { folder: folder13, version: '1.3.0', sha: git7('rev-parse', 'HEAD') };
  atomicJson(path.join(f7.tmp, 'releases.json'), rels7);

  const b1 = await f7.runInstall('v1.1.0');
  assert.equal(b1.outcome, 'installed', JSON.stringify(b1));
  assert.equal(readPublication(f7.root, { home: f7.home, mode: 'work', allowLegacyPub0: false }).number, 1);

  // Simulate dead v1.2.0 mid-replacement BEFORE publishWorkbench (op.publicationNumber is still null, v1.2.0.progress.json unfinished!).
  const mkPins = dir => ['settings.json', 'plugins/known_marketplaces.json'].map(name => {
    const file = path.join(dir, name);
    const doc = fs.existsSync(file) ? readJson(file) : {};
    const isSettings = name === 'settings.json';
    const cont = isSettings ? (doc.extraKnownMarketplaces ?? {}) : doc;
    return { file, exists: fs.existsSync(file), settings: isSettings, hadContainer: isSettings && Object.hasOwn(doc, 'extraKnownMarketplaces'), hadEntry: Object.hasOwn(cont, 'mono-marketplace'), entry: cont['mono-marketplace'] ?? null };
  });
  const basePlaces = [
    { kind: 'claude', place: f7.claude, existed: true, profileRecords: mkPins(f7.claude), previous: { tag: 'v1.1.0', version: '1.1.0', sha: rels7['v1.1.0'].sha, folders: [path.join(f7.claude, 'plugins/cache/mono-marketplace/mono/1.1.0')] } },
    { kind: 'claude', place: f7.depot, existed: true, profileRecords: mkPins(f7.depot), previous: { tag: 'v1.1.0', version: '1.1.0', sha: rels7['v1.1.0'].sha, folders: [path.join(f7.depot, 'plugins/cache/mono-marketplace/mono/1.1.0')] } },
    { kind: 'codex', place: f7.codex, existed: true, previous: { tag: 'v1.1.0', version: '1.1.0', sha: rels7['v1.1.0'].sha, folders: [path.join(f7.codex, 'plugins/cache/mono-marketplace/mono/1.1.0')] } },
  ];
  atomicJson(path.join(f7.root, 'landing/install/v1.2.0.json'), {
    tag: 'v1.2.0', sha: rels7['v1.2.0'].sha, version: '1.2.0', createdAt: new Date().toISOString(),
    snapshot: path.join(f7.root, 'control.json.pre-update-1.2.0'),
    places: basePlaces,
  });
  atomicJson(path.join(f7.root, 'control.json.pre-update-1.2.0'), { state: 'idle' });
  const readyPrevRaw = fs.readFileSync(path.join(f7.root, 'workbench/ready.json'), 'utf8');
  atomicJson(path.join(f7.root, 'landing/install/v1.2.0.progress.json'), {
    phase: 'install', intents: [], pauseActive: true, pauseControl: { state: 'idle' },
    workbench: {
      productRoot: f7.product, rolesOnly: false, codex: f7.codex,
      previous: readyPrevRaw,
      active: JSON.parse(readyPrevRaw),
      created: [],
      places: basePlaces,
    },
  });
  const opDeadMid = createOperation(f7.root, {
    id: 'op-dead-mid-12', tag: 'v1.2.0', version: '1.2.0', sha: rels7['v1.2.0'].sha,
    publicationNumber: null, productsRoot: path.dirname(f7.root), bootUuid: BOOT_A, home: f7.home,
    installer: { pid: 999703, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999703 },
  }).operation;
  updateOperation(f7.root, opDeadMid.id, d => { d.startedReplacement = true; d.locksTaken = true; d.phase = 'replace'; });
  assert.equal(nextRollbackPublicationNumber(f7.root, opDeadMid, { home: f7.home }), 2, '#6: rollback pub number must exceed on-disk pub 1 even when op.publicationNumber is null');

  // Now run startDetachedInstall with a DIFFERENT tag (v1.3.0) -> must resume dead v1.2.0 op with rollbackIntent pub #2,
  // and child installPack invoked with --operation-id + --tag v1.3.0 MUST roll back v1.2.0 instead of failing with `unfinished installation`!
  const noopChild = path.join(f7.tmp, 'noop-child.mjs');
  fs.writeFileSync(noopChild, 'process.exit(0);\n');
  const detJson = startDetachedInstall(
    ['--root', f7.root, '--repo', f7.repo, '--config', f7.config, '--tag', 'v1.3.0', '--profile', f7.depot],
    { root: f7.root, tag: 'v1.3.0', profiles: [f7.depot], env: f7.env, scriptPath: noopChild, readClock: () => makeClock(100) },
  );
  assert.equal(detJson.started, true);
  assert.equal(detJson.operationId, opDeadMid.id, '#7: --detach must resume dead prior operation');
  assert.equal(detJson.resumedIncompleteRollback, true);
  assert.equal(readOperation(f7.root).rollbackIntent.publicationNumber, 2, '#6/#7: resumed rollback intent must use pub #2');
  // Execute the detached child's exact installPack call (--operation-id + --tag v1.3.0) with isolated host processes:
  const rbChildRes = await f7.runInstall('v1.3.0', { operationId: detJson.operationId });
  assert.equal(rbChildRes.outcome, 'rolled-back', '#7: must roll back prior v1.2.0 instead of failing with unfinished installation: ' + JSON.stringify(rbChildRes));
  assert.equal(rbChildRes.finishedPriorOperation, opDeadMid.id);
  const finalSt = readOperationById(f7.root, opDeadMid.id);
  assert.equal(finalSt?.open, false, '#7: detached cross-tag recovery must complete cleanly: ' + JSON.stringify(finalSt));
  assert.equal(finalSt?.outcome, 'rolled-back');
  const pubAfterRb = readPublication(f7.root, { home: f7.home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pubAfterRb.number, 2, '#6/#7: rollback publication must be #2 (> previous #1)');
  assert.equal(pubAfterRb.version, '1.1.0');
});

test('T5.8: Astra r2/r3 regressions (#3 pre-fresh codex inspect + fresh stepDeadline on repeat install, #4 continuous lock ownership on child-still-live & child-died-before-transfer + release on terminal completion)', async t => {
  const f = makeFakeInstallEnv(t, 'mono-t5-r2-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));

  // r2/r3 #3: Repeat install of already-installed v1.1.0 (skips apply(), runs 4 codex plugin list calls before fresh()):
  // EVERY inspect/entries call after pause MUST get its own deadline (300 s for codex, >= 120 s for claude),
  // NEVER inheriting pause's 5 s deadline, and fresh() MUST get 120 s!
  let pausedPassed = false;
  const postPauseInspects = [];
  const freshDeadlines = [];
  const rRepeat = await f.runInstall('v1.1.0', {
    onBeforePause: async () => { pausedPassed = true; },
    onBeforeInspect: ({ phase, place }) => {
      if (pausedPassed) {
        postPauseInspects.push({ phase, kind: place.kind, place: place.place, stepDeadline: readOperation(f.root)?.stepDeadline ?? null });
      }
    },
    onBeforeFresh: ({ place }) => {
      freshDeadlines.push({ place: place.place, stepDeadline: readOperation(f.root)?.stepDeadline ?? null });
    },
  });
  assert.equal(rRepeat.outcome, 'installed', JSON.stringify(rRepeat));
  const codexPostPause = postPauseInspects.filter(item => item.kind === 'codex');
  assert.ok(codexPostPause.length >= 4, `expected >= 4 codex inspect/entries calls after pause, got ${codexPostPause.length}`);
  for (const item of postPauseInspects) {
    assert.ok(item.stepDeadline, 'stepDeadline must be set during inspect/entries');
    assert.notEqual(item.stepDeadline.step, 'pause', 'inspect/entries must NEVER inherit pause stepDeadline');
    if (item.kind === 'codex') {
      assert.equal(item.stepDeadline.limitSeconds, 300, 'codex plugin list must have 300 s stepDeadline, never 5 s');
    } else {
      assert.ok(item.stepDeadline.limitSeconds >= 120, 'claude inspect must have >= 120 s stepDeadline');
    }
  }
  assert.ok(freshDeadlines.length >= 2, 'fresh() must run for verified places on repeat install');
  for (const item of freshDeadlines) {
    assert.ok(item.stepDeadline, 'stepDeadline must be set during fresh()');
    assert.match(item.stepDeadline.step, /^fresh:/u, 'fresh() must NOT inherit pause stepDeadline');
    assert.equal(item.stepDeadline.limitSeconds, 120, 'fresh() must have 120 s stepDeadline, never 5 s');
  }

  // r3 #4a: child-still-live -> agent MUST NEVER unlink the still-live child's pack-install.lock
  // (neither on non-exhausted retry NOR even on exhausted failure 3/3)!
  const realInstallLock = path.join(path.dirname(f.root), 'pack-install.lock');
  const opLiveChild = createOperation(f.root, {
    id: 'op-r3-child-live', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    productsRoot: path.dirname(f.root), bootUuid: BOOT_A, home: f.home,
    installer: { pid: 999610, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999610 },
  }).operation;
  updateOperation(f.root, opLiveChild.id, d => { d.startedReplacement = true; d.locksTaken = true; d.phase = 'replace'; });
  const stagedLive = stageAgentBundle({ root: f.root, opId: opLiveChild.id, sourcePackRoot: REPO_ROOT });
  const liveChildHolder = { pid: 88890, procStart: 'T89', processGroup: 88890, lockId: 'ch-still-live-1', operationId: opLiveChild.id };
  const liveStep1 = await runAgentRecoveryStep({
    root: f.root, opId: opLiveChild.id, pubNumber: 2, opDir: stagedLive.opDir, bundleSha256: stagedLive.bundleSha256,
    label: agentLabelFor(f.root, 2, opLiveChild.id),
    readClock: () => makeClock(180),
    // Installer is dead (999610), live child (88890) is ALIVE!
    isLockTreeDead: holder => holder?.pid !== liveChildHolder.pid,
    launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
    spawnRollbackChild: async ({ transferToChild }) => {
      transferToChild(liveChildHolder);
      return { outcome: 'stopped', reason: 'lost contact while child still live', childHolder: liveChildHolder };
    },
  });
  assert.equal(liveStep1.outcome, 'retry');
  assert.equal(liveStep1.case, 'child-still-live');
  assert.equal(fs.existsSync(realInstallLock), true, 'r3 #4a: live child lock MUST NOT be deleted on retry');
  assert.equal(readJson(realInstallLock).lockId, liveChildHolder.lockId, 'r3 #4a: live child lockId must remain intact');
  // Even if failure count hits 3/3 (exhausted) while child is still live -> MUST STILL NOT delete live child's lock!
  recordAgentFailure(stagedLive.opDir, { kind: 'child-still-live', reason: '2', step: 'rollback' });
  // Simulate pre-existing lock owned by agent only for acquisition, then transferred to live child on attempt 3:
  fs.unlinkSync(realInstallLock);
  const liveStep3 = await runAgentRecoveryStep({
    root: f.root, opId: opLiveChild.id, pubNumber: 2, opDir: stagedLive.opDir, bundleSha256: stagedLive.bundleSha256,
    label: agentLabelFor(f.root, 2, opLiveChild.id),
    countRestart: false,
    readClock: () => makeClock(185),
    isLockTreeDead: holder => holder?.pid !== liveChildHolder.pid,
    launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
    spawnRollbackChild: async ({ transferToChild }) => {
      transferToChild(liveChildHolder);
      return { outcome: 'stopped', reason: 'still live at cap', childHolder: liveChildHolder };
    },
  });
  assert.equal(liveStep3.outcome, 'rollback-incomplete');
  assert.equal(fs.existsSync(realInstallLock), true, 'r3 #4a: live child lock MUST NOT be deleted even when exhausted');
  assert.equal(readJson(realInstallLock).lockId, liveChildHolder.lockId);
  fs.unlinkSync(realInstallLock);
  closeOperation(f.root, opLiveChild.id, { outcome: 'rollback-incomplete', collected: false, removeActiveFile: true });

  // r3 #4b: child-died-before-transfer -> agent MUST keep its own pack-install.lock intact across non-terminal retries
  // (continuous lock ownership, same lockId reused on retry!) and release ONLY on terminal exit 0 (exhausted 3/3)!
  const opBeforeXfer = createOperation(f.root, {
    id: 'op-r3-before-xfer', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    productsRoot: path.dirname(f.root), bootUuid: BOOT_A, home: f.home,
    installer: { pid: 999611, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999611 },
  }).operation;
  updateOperation(f.root, opBeforeXfer.id, d => { d.startedReplacement = true; d.locksTaken = true; d.phase = 'replace'; });
  const stagedBx = stageAgentBundle({ root: f.root, opId: opBeforeXfer.id, sourcePackRoot: REPO_ROOT });
  const observedAgentLockIds = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const bxStep = await runAgentRecoveryStep({
      root: f.root, opId: opBeforeXfer.id, pubNumber: 2, opDir: stagedBx.opDir, bundleSha256: stagedBx.bundleSha256,
      label: agentLabelFor(f.root, 2, opBeforeXfer.id),
      countRestart: false,
      readClock: () => makeClock(190 + attempt),
      isLockTreeDead: () => true,
      launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
      spawnRollbackChild: async ({ agentHolder }) => {
        observedAgentLockIds.push(agentHolder.lockId);
        // Child dies BEFORE transferToChild is called -> lock still belongs to agent!
        return { outcome: 'stopped', reason: 'child died before transfer', childHolder: { pid: 88891, lockId: 'ch-never-xfer', operationId: opBeforeXfer.id } };
      },
    });
    assert.equal(bxStep.outcome, 'retry');
    assert.equal(bxStep.case, 'child-died-before-transfer');
    assert.equal(fs.existsSync(realInstallLock), true, `r3 #4b attempt ${attempt}: agent lock MUST stay intact on retry`);
    assert.equal(readJson(realInstallLock).lockId, observedAgentLockIds[0], `r3 #4b attempt ${attempt}: continuous lock ownership must keep same agent lockId`);
  }
  assert.equal(observedAgentLockIds[1], observedAgentLockIds[0], 'r3 #4b: retry must seamlessly reuse own held lock without gap');
  // Attempt 3 hits cap (3/3) -> terminal exit 0 -> agent releases its OWN lock cleanly!
  const bxStep3 = await runAgentRecoveryStep({
    root: f.root, opId: opBeforeXfer.id, pubNumber: 2, opDir: stagedBx.opDir, bundleSha256: stagedBx.bundleSha256,
    label: agentLabelFor(f.root, 2, opBeforeXfer.id),
    countRestart: false,
    readClock: () => makeClock(195),
    isLockTreeDead: () => true,
    launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
    spawnRollbackChild: async ({ agentHolder }) => {
      observedAgentLockIds.push(agentHolder.lockId);
      return { outcome: 'stopped', reason: 'child died before transfer #3', childHolder: { pid: 88892, lockId: 'ch-never-xfer-3', operationId: opBeforeXfer.id } };
    },
  });
  assert.equal(bxStep3.outcome, 'rollback-incomplete');
  assert.equal(bxStep3.exitCode, 0);
  assert.equal(fs.existsSync(realInstallLock), false, 'r3 #4b: terminal exit 0 (3/3) must release agent own lock');
  closeOperation(f.root, opBeforeXfer.id, { outcome: 'rollback-incomplete', collected: false, removeActiveFile: true });

  // r2 #4: After rollback child succeeds and atomically returns pack-install.lock to the agent,
  // agent MUST release pack-install.lock before exiting so the next Deploy succeeds without `belongs to operation`!
  const opRb = createOperation(f.root, {
    id: 'op-r2-lock-release', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    productsRoot: path.dirname(f.root), bootUuid: BOOT_A, home: f.home,
    installer: { pid: 999601, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999601 },
  }).operation;
  updateOperation(f.root, opRb.id, d => { d.startedReplacement = true; d.locksTaken = true; d.phase = 'replace'; });
  const staged = stageAgentBundle({ root: f.root, opId: opRb.id, sourcePackRoot: REPO_ROOT });

  const rbStep = await runAgentRecoveryStep({
    root: f.root, opId: opRb.id, pubNumber: 2, opDir: staged.opDir, bundleSha256: staged.bundleSha256,
    label: agentLabelFor(f.root, 2, opRb.id),
    readClock: () => makeClock(200),
    isLockTreeDead: () => true,
    launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
    spawnRollbackChild: async ({ installLock, agentHolder, returnLockId, transferToChild }) => {
      const ch = { pid: 88801, procStart: 'T88', processGroup: 88801, lockId: 'ch-r2-1', operationId: opRb.id };
      transferToChild(ch);
      // Child closes op (0 waiting chats) and gaplessly returns pack-install.lock to agent!
      closeOperation(f.root, opRb.id, { outcome: 'rolled-back', collected: true, removeActiveFile: true });
      transferLock(installLock, { expectedLockId: ch.lockId, targetHolder: { ...agentHolder, lockId: returnLockId } });
      return { outcome: 'rolled-back', childHolder: ch };
    },
  });
  assert.equal(rbStep.mode, 'cleanup', 'completed rollback must immediately clean up agent');
  assert.equal(rbStep.cleaned, true);
  assert.equal(fs.existsSync(realInstallLock), false, 'r2 #4: agent MUST release pack-install.lock before exiting');
  // Next Deploy MUST succeed without hitting `belongs to operation`!
  const nextDeploy = await f.runInstall('v1.2.0');
  assert.equal(nextDeploy.outcome, 'installed', 'r2 #4: next Deploy after agent rollback must succeed: ' + JSON.stringify(nextDeploy));

  // r4 #4: Real two-process restart after child-died-before-transfer ->
  // Process 1 exits 1 leaving lock owned by dead PID1; Process 2 (different PID!) takes over
  // pack-install.lock atomically IN PLACE (renameSync under .reclaim, never unlink-then-create)
  // while a competing third process hammers withLock() concurrently — competitor MUST NEVER grab the lock!
  const opTwoPid = createOperation(f.root, {
    id: 'op-r4-two-pid', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    productsRoot: path.dirname(f.root), bootUuid: BOOT_A, home: f.home,
    installer: { pid: 999620, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999620 },
  }).operation;
  updateOperation(f.root, opTwoPid.id, d => { d.startedReplacement = true; d.locksTaken = true; d.phase = 'replace'; });
  const stagedTwo = stageAgentBundle({ root: f.root, opId: opTwoPid.id, sourcePackRoot: REPO_ROOT });
  const agentModuleUrl = new URL('./workbench-agent.mjs', import.meta.url).href;
  const runtimeModuleUrl = new URL('./runtime.mjs', import.meta.url).href;
  const opModuleUrl = new URL('./workbench-operation.mjs', import.meta.url).href;

  const runAgentPidScript = (extraMode) => `
    import { runAgentRecoveryStep, agentLabelFor } from ${JSON.stringify(agentModuleUrl)};
    import { lockTreeDead, transferLock } from ${JSON.stringify(runtimeModuleUrl)};
    import { closeOperation } from ${JSON.stringify(opModuleUrl)};
    const root = ${JSON.stringify(f.root)};
    const opId = ${JSON.stringify(opTwoPid.id)};
    const opDir = ${JSON.stringify(stagedTwo.opDir)};
    const bundleSha256 = ${JSON.stringify(stagedTwo.bundleSha256)};
    const mode = ${JSON.stringify(extraMode)};
    const step = await runAgentRecoveryStep({
      root, opId, pubNumber: 2, opDir, bundleSha256,
      label: agentLabelFor(root, 2, opId),
      readClock: () => ({ ok: true, reading: { ticks: 210n, freq: 1n, bootUuid: ${JSON.stringify(BOOT_A)}, source: 'test' } }),
      isLockTreeDead: holder => holder?.pid === 999620 ? true : lockTreeDead(holder),
      launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
      spawnRollbackChild: async ({ installLock, agentHolder, returnLockId, transferToChild }) => {
        if (mode === 'die-before-transfer') {
          return { outcome: 'stopped', reason: 'child died before transfer in pid1', childHolder: { pid: 999621, lockId: 'ch-pid1-never', operationId: opId } };
        }
        // Process 2 succeeds and returns lock cleanly after atomic takeover!
        const ch = { pid: 999622, procStart: 'T99', processGroup: 999622, lockId: 'ch-pid2-ok', operationId: opId };
        transferToChild(ch);
        closeOperation(root, opId, { outcome: 'rolled-back', collected: true, removeActiveFile: true });
        transferLock(installLock, { expectedLockId: ch.lockId, targetHolder: { ...agentHolder, lockId: returnLockId } });
        return { outcome: 'rolled-back', childHolder: ch };
      },
    });
    process.stdout.write(JSON.stringify({ pid: process.pid, step }) + '\\n');
    process.exit(step.exitCode ?? 0);
  `;

  const spawnDetachedAgent = (mode) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', runAgentPidScript(mode)], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.once('error', reject);
    child.once('close', status => resolve({ status, stdout, stderr }));
  });

  // Process 1 (own process group, like launchd): hits child-died-before-transfer -> exits 1 keeping pack-install.lock on disk with pid1!
  const p1 = await spawnDetachedAgent('die-before-transfer');
  assert.equal(p1.status, 1, 'r4 #4: process 1 must exit 1 on retry: ' + p1.stderr);
  assert.ok(p1.stdout.trim(), 'r4 #4: process 1 must output JSON, stderr: ' + p1.stderr);
  const p1Out = JSON.parse(p1.stdout.trim());
  assert.equal(p1Out.step.case, 'child-died-before-transfer');
  assert.equal(fs.existsSync(realInstallLock), true, 'r4 #4: dead process 1 lock must remain on disk');
  const lockAfterP1 = readJson(realInstallLock);
  assert.equal(lockAfterP1.pid, p1Out.pid, 'r4 #4: lock must hold dead process 1 PID');
  assert.equal(lockAfterP1.operationId, opTwoPid.id);

  // Start Process C (competing withLock racer) BEFORE Process 2 takes over from dead Process 1!
  const stopFlag = path.join(f.tmp, 'stop-racer');
  const racerScript = `
    import fs from 'node:fs';
    import { withLock } from ${JSON.stringify(runtimeModuleUrl)};
    const lockFile = ${JSON.stringify(realInstallLock)};
    const stopFlag = ${JSON.stringify(stopFlag)};
    let attempts = 0, stolen = 0, sawMissing = 0;
    while (!fs.existsSync(stopFlag)) {
      attempts++;
      if (!fs.existsSync(lockFile)) sawMissing++;
      for (const reclaim of [false, true]) {
        try {
          await withLock(lockFile, async () => { stolen++; }, { tries: 1, delayMs: 1, reclaim });
        } catch { /* expected: held or belongs to op */ }
      }
    }
    process.stdout.write(JSON.stringify({ attempts, stolen, sawMissing }) + '\\n');
  `;
  const racer = spawn(process.execPath, ['--input-type=module', '-e', racerScript], { stdio: ['ignore', 'pipe', 'pipe'] });
  let racerStdout = '';
  racer.stdout.on('data', d => { racerStdout += d; });
  await new Promise(resolve => setTimeout(resolve, 40));

  // Process 2 (different PID, own process group!): atomically replaces dead Process 1's lock IN PLACE and stays in retry!
  const p2Res = await spawnDetachedAgent('die-before-transfer');
  await new Promise(resolve => setTimeout(resolve, 40));
  fs.writeFileSync(stopFlag, 'stop');
  await new Promise(resolve => racer.once('close', resolve));

  assert.equal(p2Res.status, 1, 'r4 #4: process 2 retry must exit 1: ' + p2Res.stderr);
  assert.ok(p2Res.stdout.trim(), 'r4 #4: process 2 must output JSON, stderr: ' + p2Res.stderr);
  const p2Out = JSON.parse(p2Res.stdout.trim());
  assert.notEqual(p2Out.pid, p1Out.pid, 'r4 #4: restart must run in a distinct PID');
  assert.equal(p2Out.step.case, 'child-died-before-transfer');
  assert.equal(fs.existsSync(realInstallLock), true, 'r4 #4: lock must remain on disk after process 2');
  const lockAfterP2 = readJson(realInstallLock);
  assert.equal(lockAfterP2.pid, p2Out.pid, 'r4 #4: lock must be atomically taken over by process 2 PID');
  assert.notEqual(lockAfterP2.lockId, lockAfterP1.lockId, 'r4 #4: process 2 must have its own lockId');
  const racerStats = JSON.parse(racerStdout.trim());
  assert.ok(racerStats.attempts > 0, 'r4 #4: competitor must have probed the lock');
  assert.equal(racerStats.sawMissing, 0, 'r4 #4: pack-install.lock must NEVER disappear during restart takeover: ' + JSON.stringify(racerStats));
  assert.equal(racerStats.stolen, 0, 'r4 #4: competing withLock must NEVER grab pack-install.lock during restart takeover: ' + JSON.stringify(racerStats));

  // Process 3 (clean completion): takes over dead Process 2's lock in place, finishes rollback, releases lock cleanly!
  const p3 = await spawnDetachedAgent('succeed');
  assert.equal(p3.status, 0, 'r4 #4: process 3 clean completion must exit 0: ' + p3.stderr);
  assert.equal(fs.existsSync(realInstallLock), false, 'r4 #4: terminal completion must release pack-install.lock');
});

test('MONO-1056: Mode 3 collect auto-adopts verified U4 chains, refuses broken chains, and closes operation.json', async t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1056-agent-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const claude = path.join(home, '.claude');
  const depot = path.join(home, '.claude-depot');
  const cwd = path.join(home, 'Mono');
  for (const dir of [
    path.join(root, 'workbench'),
    path.join(root, 'hooks'),
    path.join(claude, 'sessions'),
    path.join(claude, 'projects'),
    path.join(depot, 'sessions'),
    path.join(depot, 'projects'),
    cwd,
  ]) fs.mkdirSync(dir, { recursive: true });

  const packClaude = path.join(claude, 'plugins/cache/mono-marketplace/mono/0.75.9');
  const packDepot = path.join(depot, 'plugins/cache/mono-marketplace/mono/0.75.9');
  for (const dir of [packClaude, packDepot]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'VERSION'), '0.75.9\n');
  }
  const ready = {
    version: '0.75.9',
    mode: 'work',
    packRoots: { claude: packClaude, 'claude-depot': packDepot },
    connectors: { claude: { linear: 'linear' }, 'claude-depot': { linear: 'linear' } },
  };
  const readyFile = path.join(root, 'workbench/ready.json');
  atomicJson(readyFile, ready);
  const readyBytes = fs.readFileSync(readyFile, 'utf8');
  installBoundaryScript(root, path.join(REPO_ROOT, 'scripts'));

  const readyAt = '2026-12-21T10:00:00.000Z';
  const beforeReadyIso = '2026-12-21T09:58:00.000Z';
  preparePublication({
    root,
    home,
    mode: 'work',
    ready,
    readyBytes,
    packSha256: 'a'.repeat(40),
    monoRoot: root,
    previousPublication: null,
    knownOrchestrators: ['orch-a', 'orch-b', 'orch-sleep', 'orch-broken', 'orch-wrong-order', 'orch-err'],
    selectedAt: '2026-12-21T09:59:30.000Z',
  });
  const pub = markPublicationReady({ root, home, mode: 'work', readyAt });
  const u4A = prepareU4Bundle({ root, publication: pub, profile: 'claude-depot', claudeId: 'orch-a', ruleContents: ['# Правила 0.75.9\nИспользуй новую папку.\n'] });
  const u4B = prepareU4Bundle({ root, publication: pub, profile: 'claude', claudeId: 'orch-b', ruleContents: ['# Правила 0.75.9\nИспользуй новую папку.\n'] });
  const u4Sleep = prepareU4Bundle({ root, publication: pub, profile: 'claude-depot', claudeId: 'orch-sleep', ruleContents: ['# Правила 0.75.9\nИспользуй новую папку.\n'] });
  const u4Broken = prepareU4Bundle({ root, publication: pub, profile: 'claude-depot', claudeId: 'orch-broken', ruleContents: ['# Правила 0.75.9\nИспользуй новую папку.\n'] });
  const u4WrongOrder = prepareU4Bundle({ root, publication: pub, profile: 'claude-depot', claudeId: 'orch-wrong-order', ruleContents: ['# Правила 0.75.9\nИспользуй новую папку.\n'] });
  const u4Err = prepareU4Bundle({ root, publication: pub, profile: 'claude-depot', claudeId: 'orch-err', ruleContents: ['# Правила 0.75.9\nИспользуй новую папку.\n'] });

  const mkOrch = (configDir, pid, sid) => {
    writeSessionFile(configDir, pid, { sessionId: sid, cwd, procStart: Date.parse(beforeReadyIso), version: '2.1.300' });
    return writeJournal(configDir, cwd, sid, [
      { type: 'user', sessionId: sid, cwd, timestamp: beforeReadyIso, message: { content: 'веди проекты Mono' } },
    ]);
  };
  const jA = mkOrch(depot, 70001, 'orch-a');
  const jB = mkOrch(claude, 70002, 'orch-b');
  const jSleep = mkOrch(depot, 70003, 'orch-sleep');
  const jBroken = mkOrch(depot, 70004, 'orch-broken');
  const jWrongOrder = mkOrch(depot, 70005, 'orch-wrong-order');
  const jErr = mkOrch(depot, 70006, 'orch-err');

  const appendRead = (jf, sid, id, file, { isError = false, extraCall = null } = {}) => {
    const content = [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }];
    if (extraCall) content.push(extraCall);
    appendJournal(jf, [
      { type: 'assistant', sessionId: sid, cwd, timestamp: '2026-12-21T10:01:00.000Z', message: { model: 'parent', content } },
      {
        type: 'user',
        sessionId: sid,
        cwd,
        timestamp: '2026-12-21T10:01:01.000Z',
        ...(isError ? {} : { toolUseResult: { file: { filePath: file, content: fs.readFileSync(file, 'utf8') } } }),
        message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: isError ? 'denied' : 'ok' }] },
      },
    ]);
  };
  const callBoundary = (profile, configDir, sid, jf, toolName = 'Bash', toolInput = { command: 'ls' }, id = 'tu-chk') => evaluateBoundary({
    root, monoRoot: root, profile, configDir, mode: 'work', expectedSid: sid, home, checkAlive: false,
  }, JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: sid, cwd, transcript_path: jf,
    tool_name: toolName, tool_use_id: id, tool_input: toolInput,
  }));

  const op = createOperation(root, {
    id: 'op-auto-adopt-1', tag: 'v0.75.9', version: '0.75.9', sha: 'a'.repeat(40),
    publicationNumber: pub.number, productsRoot: path.dirname(root), bootUuid: BOOT_A, home,
    installer: { pid: 999801, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999801 },
  }).operation;
  updateOperation(root, op.id, d => {
    d.phase = 'collecting';
    d.outcome = 'installed';
    d.readyAt = readyAt;
    d.collected = false;
    d.exitKind = 'handedOver';
    d.selected = {
      sessions: [
        { claudeId: 'orch-a', profile: 'claude-depot' },
        { claudeId: 'orch-b', profile: 'claude' },
      ],
      sessionIds: ['orch-a', 'orch-b'],
      mode: 'work',
      root,
    };
  });
  const staged = stageAgentBundle({
    root,
    opId: op.id,
    sourcePackRoot: REPO_ROOT,
    context: {
      root,
      productsRoot: path.dirname(root),
      profiles: [{ name: 'claude', dir: claude }, { name: 'claude-depot', dir: depot }],
      home,
    },
  });
  const bootouts = [];
  const tick = (sec, countRestart = false) => runAgentRecoveryStep({
    root,
    opId: op.id,
    pubNumber: pub.number,
    opDir: staged.opDir,
    bundleSha256: staged.bundleSha256,
    label: agentLabelFor(root, pub.number, op.id),
    countRestart,
    readClock: () => makeClock(sec),
    isLockTreeDead: () => true,
    launchctl: args => { bootouts.push(args); return { ok: true, status: 0, stdout: '', stderr: '' }; },
  });

  // 1. Before reads: stays in collect, no adoptions written, U3 denies with listFile.
  const t0 = await tick(100, true);
  assert.equal(t0.mode, 'collect');
  assert.equal(t0.collected, false);
  assert.equal(readAdoption(root, pub.number, 'orch-a'), null);
  assert.equal(callBoundary('claude-depot', depot, 'orch-a', jA).listFile, u4A.list.file);

  // 2. Broken U4 chains (parallel call, wrong order, error) MUST stay refused.
  appendRead(jBroken, 'orch-broken', 'tu-br-1', u4Broken.list.file, {
    extraCall: { type: 'tool_use', id: 'tu-br-extra', name: 'Bash', input: { command: 'pwd' } },
  });
  appendRead(jWrongOrder, 'orch-wrong-order', 'tu-wo-1', u4WrongOrder.list.file);
  appendRead(jWrongOrder, 'orch-wrong-order', 'tu-wo-2', u4WrongOrder.role.file);
  appendRead(jErr, 'orch-err', 'tu-er-1', u4Err.list.file, { isError: true });

  // 3. orch-a (claude-depot, selected) and orch-sleep (claude-depot, non-selected) complete all 3 reads;
  //    orch-b (claude, selected) completes only 2/3 reads.
  appendRead(jA, 'orch-a', 'tu-a-1', u4A.list.file);
  appendRead(jA, 'orch-a', 'tu-a-2', u4A.rules[0].file);
  appendRead(jA, 'orch-a', 'tu-a-3', u4A.role.file);
  appendRead(jSleep, 'orch-sleep', 'tu-s-1', u4Sleep.list.file);
  appendRead(jSleep, 'orch-sleep', 'tu-s-2', u4Sleep.rules[0].file);
  appendRead(jSleep, 'orch-sleep', 'tu-s-3', u4Sleep.role.file);
  appendRead(jB, 'orch-b', 'tu-b-1', u4B.list.file);
  appendRead(jB, 'orch-b', 'tu-b-2', u4B.rules[0].file);

  const t1 = await tick(105);
  assert.equal(t1.mode, 'collect');
  assert.equal(t1.collected, false, 'operation must stay open while orch-b still has only 2/3 reads');
  assert.equal(hasValidAdoption({ root, publication: pub, profile: 'claude-depot', claudeId: 'orch-a', journalFile: jA }), true);
  assert.equal(readAdoption(root, pub.number, 'orch-a')?.reads?.length, 3);
  assert.equal(callBoundary('claude-depot', depot, 'orch-a', jA).allow, true, 'auto-adopted orch-a must unlock U3');
  assert.equal(hasValidAdoption({ root, publication: pub, profile: 'claude-depot', claudeId: 'orch-sleep', journalFile: jSleep }), true, 'unloaded known orchestrator with clean reads also auto-adopts');
  assert.equal(readAdoption(root, pub.number, 'orch-b'), null, 'incomplete 2/3 chain must NOT adopt');
  for (const [sid, jf] of [['orch-broken', jBroken], ['orch-wrong-order', jWrongOrder], ['orch-err', jErr]]) {
    assert.equal(readAdoption(root, pub.number, sid), null, `broken U4 chain (${sid}) must NOT adopt`);
    const v = callBoundary('claude-depot', depot, sid, jf);
    assert.equal(v.allow, false, `broken U4 chain (${sid}) must stay refused in U3`);
    assert.equal(v.chainFailed, true);
  }
  assert.equal(readOperation(root)?.open, true);

  // 4. orch-b completes 3rd read -> auto-adopts, closes & archives operation.json, cleans up agent!
  appendRead(jB, 'orch-b', 'tu-b-3', u4B.role.file);
  const t2 = await tick(110);
  assert.equal(t2.mode, 'collect');
  assert.equal(t2.collected, true);
  assert.equal(t2.cleaned, true);
  assert.equal(t2.exitCode, 0);
  assert.equal(hasValidAdoption({ root, publication: pub, profile: 'claude', claudeId: 'orch-b', journalFile: jB }), true);
  assert.equal(callBoundary('claude', claude, 'orch-b', jB).allow, true);
  assert.equal(readOperation(root), null, 'active operation.json must be closed and removed once all selected sessions adopt');
  const archived = readOperationById(root, op.id);
  assert.equal(archived?.open, false);
  assert.equal(archived?.phase, 'closed');
  assert.equal(archived?.collected, true);
  assert.equal(fs.existsSync(staged.opDir), false, 'agent opDir must be cleaned up after closeout');
  assert.equal(bootouts.length, 1);

  // 5. Selected session with broken U4 chain keeps operation.json open and never closes!
  const opBroken = createOperation(root, {
    id: 'op-broken-sel', tag: 'v0.75.9', version: '0.75.9', sha: 'a'.repeat(40),
    publicationNumber: pub.number, productsRoot: path.dirname(root), bootUuid: BOOT_A, home,
    installer: { pid: 999802, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999802 },
  }).operation;
  updateOperation(root, opBroken.id, d => {
    d.phase = 'collecting';
    d.outcome = 'installed';
    d.readyAt = readyAt;
    d.collected = false;
    d.exitKind = 'handedOver';
    d.selected = { sessions: [{ claudeId: 'orch-broken', profile: 'claude-depot' }], sessionIds: ['orch-broken'], mode: 'work', root };
  });
  const colBroken = collectPublicationAdoptions({
    root,
    op: readOperation(root),
    home,
    profiles: [{ name: 'claude', dir: claude }, { name: 'claude-depot', dir: depot }],
    readClock: () => makeClock(120),
  });
  assert.equal(colBroken.collected, false);
  assert.equal(colBroken.adopted.length, 0);
  assert.ok(colBroken.failed.some(f => f.claudeId === 'orch-broken'));
  assert.equal(readAdoption(root, pub.number, 'orch-broken'), null);
  assert.equal(readOperation(root)?.open, true);
  closeOperation(root, opBroken.id, { outcome: 'installed', collected: true, removeActiveFile: true });

  // 6. MONO-1061: if readyClock was null due to a clock glitch at readyAt, collect backfills it on recovery.
  const opNullClock = createOperation(root, {
    id: 'op-null-ready-clock', tag: 'v0.75.9', version: '0.75.9', sha: 'a'.repeat(40),
    publicationNumber: pub.number, productsRoot: path.dirname(root), bootUuid: null, home,
    installer: { pid: 999803, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999803 },
  }).operation;
  updateOperation(root, opNullClock.id, d => {
    d.phase = 'collecting';
    d.outcome = 'installed';
    d.readyAt = readyAt;
    d.readyClock = null;
    d.collected = false;
    d.exitKind = 'handedOver';
    d.selected = { sessions: [{ claudeId: 'orch-broken', profile: 'claude-depot' }], sessionIds: ['orch-broken'], mode: 'work', root };
  });
  // First tick: clock still failing -> stays non-crashing, readyClock remains null.
  collectPublicationAdoptions({
    root,
    op: readOperation(root),
    home,
    profiles: [{ name: 'claude', dir: claude }, { name: 'claude-depot', dir: depot }],
    readClock: () => { throw new Error('ETIMEDOUT'); },
  });
  assert.equal(readOperation(root)?.readyClock, null);
  // Second tick: clock recovers -> readyClock and bootUuid are backfilled on operation.json.
  collectPublicationAdoptions({
    root,
    op: readOperation(root),
    home,
    profiles: [{ name: 'claude', dir: claude }, { name: 'claude-depot', dir: depot }],
    readClock: () => makeClock(250),
  });
  const healed = readOperation(root);
  assert.deepEqual(healed?.readyClock, makeClock(250));
  assert.equal(healed?.bootUuid, BOOT_A);
  closeOperation(root, opNullClock.id, { outcome: 'installed', collected: true, removeActiveFile: true });
});

test('MONO-1060: collectPublicationAdoptions skips re-reading unchanged closed-chat journals and re-checks immediately on change', async t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1060-cache-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const claude = path.join(home, '.claude');
  const depot = path.join(home, '.claude-depot');
  const cwd = path.join(home, 'Mono');
  for (const dir of [
    path.join(root, 'workbench'),
    path.join(root, 'hooks'),
    path.join(claude, 'sessions'),
    path.join(claude, 'projects'),
    path.join(depot, 'sessions'),
    path.join(depot, 'projects'),
    cwd,
  ]) fs.mkdirSync(dir, { recursive: true });

  const packClaude = path.join(claude, 'plugins/cache/mono-marketplace/mono/0.75.9');
  const packDepot = path.join(depot, 'plugins/cache/mono-marketplace/mono/0.75.9');
  for (const dir of [packClaude, packDepot]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'VERSION'), '0.75.9\n');
  }
  const ready = {
    version: '0.75.9',
    mode: 'work',
    packRoots: { claude: packClaude, 'claude-depot': packDepot },
    connectors: { claude: { linear: 'linear' }, 'claude-depot': { linear: 'linear' } },
  };
  const readyFile = path.join(root, 'workbench/ready.json');
  atomicJson(readyFile, ready);
  const readyBytes = fs.readFileSync(readyFile, 'utf8');

  const readyAt = '2026-12-21T10:00:00.000Z';
  const beforeReadyIso = '2026-12-21T09:58:00.000Z';
  preparePublication({
    root, home, mode: 'work', ready, readyBytes, packSha256: 'a'.repeat(40),
    monoRoot: root, previousPublication: null,
    knownOrchestrators: ['orch-waiting', 'orch-closed', 'orch-late'],
    selectedAt: '2026-12-21T09:59:30.000Z',
  });
  const pub = markPublicationReady({ root, home, mode: 'work', readyAt });
  const u4Waiting = prepareU4Bundle({ root, publication: pub, profile: 'claude', claudeId: 'orch-waiting', ruleContents: ['# Правила 0.75.9\n'] });
  const u4Closed = prepareU4Bundle({ root, publication: pub, profile: 'claude-depot', claudeId: 'orch-closed', ruleContents: ['# Правила 0.75.9\n'] });
  const u4Late = prepareU4Bundle({ root, publication: pub, profile: 'claude-depot', claudeId: 'orch-late', ruleContents: ['# Правила 0.75.9\n'] });

  // Closed/unloaded orchestrator (no session file, ~1 MiB unchanged journal) + selected waiting chat.
  const filler = 'x'.repeat(4096);
  const bigHistory = Array.from({ length: 256 }, (_, i) => ({
    type: 'assistant', sessionId: 'orch-closed', cwd, timestamp: '2026-12-21T09:59:00.000Z',
    message: { model: 'parent', content: [{ type: 'text', text: `${i}:${filler}` }] },
  }));
  const closedJf = writeJournal(depot, cwd, 'orch-closed', [
    { type: 'user', sessionId: 'orch-closed', cwd, timestamp: beforeReadyIso, message: { content: 'веди проекты Mono' } },
    ...bigHistory,
  ]);
  writeSessionFile(claude, 71001, { sessionId: 'orch-waiting', cwd, procStart: Date.parse(beforeReadyIso), version: '2.1.300' });
  const waitingJf = writeJournal(claude, cwd, 'orch-waiting', [
    { type: 'user', sessionId: 'orch-waiting', cwd, timestamp: beforeReadyIso, message: { content: 'веди проекты Mono' } },
  ]);

  const op = createOperation(root, {
    id: 'op-1060-cache', tag: 'v0.75.9', version: '0.75.9', sha: 'a'.repeat(40),
    publicationNumber: pub.number, productsRoot: path.dirname(root), bootUuid: BOOT_A, home,
    installer: { pid: 999810, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999810 },
  }).operation;
  updateOperation(root, op.id, d => {
    d.phase = 'collecting';
    d.outcome = 'installed';
    d.readyAt = readyAt;
    d.collected = false;
    d.exitKind = 'handedOver';
    d.selected = {
      sessions: [{ claudeId: 'orch-waiting', profile: 'claude' }],
      sessionIds: ['orch-waiting'],
      mode: 'work',
      root,
    };
  });

  const readCounts = new Map();
  const realReadFileSync = fs.readFileSync;
  fs.readFileSync = function countedReadFileSync(file, ...rest) {
    if (typeof file === 'string' && file.endsWith('.jsonl')) {
      readCounts.set(file, (readCounts.get(file) ?? 0) + 1);
    }
    return realReadFileSync.call(this, file, ...rest);
  };
  t.after(() => { fs.readFileSync = realReadFileSync; });

  const cache = new Map();
  const runCollect = sec => collectPublicationAdoptions({
    root,
    op: readOperation(root),
    home,
    profiles: [{ name: 'claude', dir: claude }, { name: 'claude-depot', dir: depot }],
    readClock: () => makeClock(sec),
    journalCache: cache,
  });

  // 5 consecutive polls with unchanged journals: each journal is read only ONCE (on poll 1).
  for (let i = 0; i < 5; i++) {
    const res = runCollect(100 + i);
    assert.equal(res.collected, false);
    assert.equal(res.adopted.length, 0);
  }
  assert.equal(readCounts.get(closedJf), 1, 'closed chat journal must be read once across 5 unchanged polls');
  assert.equal(readCounts.get(waitingJf), 1, 'unchanged waiting chat journal must be read once across 5 polls');

  const appendU4Reads = (jf, sid, u4) => {
    const files = [u4.list.file, u4.rules[0].file, u4.role.file];
    const rows = files.flatMap((file, idx) => ([
      {
        type: 'assistant', sessionId: sid, cwd, timestamp: `2026-12-21T10:02:0${idx}.000Z`,
        message: { model: 'parent', content: [{ type: 'tool_use', id: `tu-${sid}-${idx}`, name: 'Read', input: { file_path: file } }] },
      },
      {
        type: 'user', sessionId: sid, cwd, timestamp: `2026-12-21T10:02:0${idx}.100Z`,
        toolUseResult: { file: { filePath: file, content: realReadFileSync(file, 'utf8') } },
        message: { content: [{ type: 'tool_result', tool_use_id: `tu-${sid}-${idx}`, is_error: false, content: 'ok' }] },
      },
    ]));
    appendJournal(jf, rows);
  };

  // Appending U4 reads to closed chat + creating late chat's journal triggers immediate re-check and adoption.
  appendU4Reads(closedJf, 'orch-closed', u4Closed);
  const lateJf = writeJournal(depot, cwd, 'orch-late', [
    { type: 'user', sessionId: 'orch-late', cwd, timestamp: beforeReadyIso, message: { content: 'веди проекты Mono' } },
  ]);
  appendU4Reads(lateJf, 'orch-late', u4Late);

  const afterChange = runCollect(110);
  assert.equal(afterChange.collected, false);
  // 1 initial poll read + 1 re-check read + 1 independent verification read inside recordAdoption.
  assert.equal(readCounts.get(closedJf), 3, 'modified closed chat journal must be re-read immediately and adopted');
  assert.equal(readCounts.get(lateJf), 2, 'newly appeared journal must be read immediately and adopted');
  assert.equal(readCounts.get(waitingJf), 1, 'still-unchanged waiting chat journal must not be re-read');
  assert.ok(afterChange.adopted.some(a => a.claudeId === 'orch-closed'));
  assert.ok(afterChange.adopted.some(a => a.claudeId === 'orch-late'));

  // Subsequent poll while waiting chat is still unchanged does NOT re-read already-adopted journals either.
  const idleAfterAdopt = runCollect(111);
  assert.equal(idleAfterAdopt.collected, false);
  assert.equal(readCounts.get(closedJf), 3, 'already-adopted unchanged journal must not be re-read on next poll');
  assert.equal(readCounts.get(lateJf), 2, 'already-adopted late journal must not be re-read on next poll');

  // Finishing the waiting selected chat closes collection and clears cache entries for this publication.
  appendU4Reads(waitingJf, 'orch-waiting', u4Waiting);
  const done = runCollect(112);
  assert.equal(done.collected, true);
  assert.equal(cache.size, 0, 'publication cache entries must be pruned once collection closes');
});

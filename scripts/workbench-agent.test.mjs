import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import test from './test-fixtures/shard.mjs';
import { cloneTree } from './test-fixtures/clone-tree.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  atomicJson,
  canonical,
  createLockFileAtomically,
  currentBootUuid,
  hasOpenDescriptors,
  processGroupOf,
  processStart,
  readJson,
  reclaimLock,
  redactSecrets,
  sanitizeUrlCredentials,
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
  sanitizeOperationPackSource,
  updateOperation,
} from './workbench-operation.mjs';
import {
  AGENT_COMMAND_TIMEOUT_S,
  AGENT_LOG_MAX_BYTES,
  AGENT_MAX_BOOTOUT_ATTEMPTS,
  AGENT_MAX_FAILURES,
  AGENT_PULSE_INTERVAL_MS,
  AGENT_PULSE_TIMEOUT_S,
  AGENT_THROTTLE_INTERVAL_S,
  INSTALLER_NO_PROGRESS_TIMEOUT_S,
  INSTALLER_STEP_LIMITS_S,
  INSTALLER_STEP_WARN_TIMEOUT_S,
  KILL_FAIL_WARN_INTERVAL_S,
  agentLabelFor,
  agentLogPath,
  agentOpDir,
  agentOutcomePath,
  appendAgentLog,
  buildAgentEnv,
  buildAgentPlist,
  cleanupAgent,
  cleanupLeftoverAgents,
  collectPublicationAdoptions,
  createRedactedStderrCollector,
  evaluatePulseWatchdog,
  killVerifiedProcessGroup,
  readAgentContext,
  reconcileTransferredLockOnChildExit,
  recordAgentFailure,
  recordAgentRunStart,
  redactAndTruncateText,
  registerTemporaryAgent,
  runAgentReadinessChecks,
  runAgentRecoveryStep,
  selectAgentMode,
  spawnPulseWatchdogChild,
  stageAgentBundle,
  startAgentPulseTimer,
  verifyAgentBundleIntegrity,
  verifyAgentReadyMark,
  writeAgentPulse,
  writeInstallerHeartbeat,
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
    cloneTree(path.join(REPO_ROOT, name), path.join(repo, name));
  }
  fs.mkdirSync(path.join(repo, 'skills/qa'), { recursive: true });
  cloneTree(path.join(REPO_ROOT, 'skills/qa/templates'), path.join(repo, 'skills/qa/templates'));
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

  const cloneTreeUrl = new URL('./test-fixtures/clone-tree.mjs', import.meta.url).href;
  const fakeCli = `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
import { cloneTree } from ${JSON.stringify(cloneTreeUrl)};
const tmp=process.env.PACK_E2E||path.dirname(process.env.HOME),args=process.argv.slice(2),tool=path.basename(process.argv[1]);
const read=p=>JSON.parse(fs.readFileSync(p,'utf8')),write=(p,v)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,JSON.stringify(v))};
const profile=tool==='claude'?process.env.CLAUDE_CONFIG_DIR||path.join(process.env.HOME,'.claude'):(process.env.CODEX_HOME||path.join(process.env.HOME,'.codex'));
const releases=read(path.join(tmp,'releases.json')),fault=read(path.join(tmp,'fault.json'));
const installed=()=>{if(tool==='claude')return read(path.join(profile,'plugins/installed_plugins.json')).plugins['mono@mono-marketplace'][0].installPath; const v=/ref = "([^"]+)"/.exec(fs.readFileSync(path.join(profile,'config.toml'),'utf8'))[1];return path.join(profile,'plugins/cache/mono-marketplace/mono',releases[v].version)};
if(tool==='claude'&&args.includes('auth')&&args.includes('status')){console.log(JSON.stringify({loggedIn:true}));process.exit(0)}
if(tool==='codex'&&args[0]==='login'&&args[1]==='status'){console.log('Logged in');process.exit(0)}
if(args[0]==='-p'&&tool==='claude'){console.log(JSON.stringify({type:'system',subtype:'init',plugins:[{name:'mono',path:installed(),source:'mono@mono-marketplace'}],skills:['mono:ship']}));console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'OK'}));process.exit(0)}
if(args[0]==='exec'){console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({skill:'mono:ship',path:path.join(installed(),'skills/ship/SKILL.md')})}}));process.exit(0)}
if(tool==='claude'){
 if(args[1]==='marketplace'&&args[2]==='add'){const sf=path.join(profile,'settings.json'),prev=fs.existsSync(sf)?read(sf):{};write(sf,{...prev,extraKnownMarketplaces:{...prev.extraKnownMarketplaces,'mono-marketplace':{source:{source:'github',repo:'darkdepot/mono'}}}});write(path.join(profile,'plugins/known_marketplaces.json'),{'mono-marketplace':{source:{source:'github',repo:'darkdepot/mono'}}});process.exit(0)}
 if(args[1]==='list'){console.log('{}');process.exit(0)}
 if(args[1]==='marketplace'){process.exit(0)}
 const a=read(path.join(profile,'settings.json')).extraKnownMarketplaces['mono-marketplace'].source.ref;
 if(fault.failRef===a && (!fault.failProfile || profile.endsWith(fault.failProfile)))process.exit(17);
 const r=releases[a],dest=path.join(profile,'plugins/cache/mono-marketplace/mono',r.version);
 fs.rmSync(dest,{recursive:true,force:true});fs.mkdirSync(path.dirname(dest),{recursive:true});cloneTree(r.folder,dest);
 const old=fs.existsSync(path.join(profile,'plugins/installed_plugins.json'))?read(path.join(profile,'plugins/installed_plugins.json')).plugins:{};
 write(path.join(profile,'plugins/installed_plugins.json'),{version:2,plugins:{...old,'mono@mono-marketplace':[{scope:'user',installPath:dest,version:r.version,gitCommitSha:r.sha}]}});
 process.exit(0);
}
if(args[1]==='marketplace'){if(args[2]==='remove'){if(fs.existsSync(path.join(profile,'config.toml')))fs.unlinkSync(path.join(profile,'config.toml'));process.exit(0)}const ref=args[args.indexOf('--ref')+1];fs.mkdirSync(profile,{recursive:true});fs.writeFileSync(path.join(profile,'config.toml'),'[marketplaces.mono-marketplace]\\nsource_type = "git"\\nsource = "https://github.com/darkdepot/mono.git"\\nref = "'+ref+'"\\n');process.exit(0)}
if(args[1]==='list'){let list=[];if(fs.existsSync(path.join(profile,'config.toml'))){const f=installed();if(fs.existsSync(f))list=[{pluginId:'mono@mono-marketplace',enabled:true,version:fs.readFileSync(path.join(f,'VERSION'),'utf8').trim(),source:{source:'local',path:f}}]}console.log(JSON.stringify({installed:list}));process.exit(0)}
const folder=installed(),v=path.basename(folder),r=releases['v'+v];
fs.rmSync(path.join(profile,'plugins/cache/mono-marketplace/mono'),{recursive:true,force:true});fs.mkdirSync(path.dirname(folder),{recursive:true});cloneTree(r.folder,folder);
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

  // At 225 s active time (> 120 s step limit, < 30 min no-progress stall threshold):
  // live installer is NOT killed — watchdog writes warning to operation log & stderr and keeps monitoring.
  let killedInstGroup = null;
  const stepWarnings = [];
  const slowRes = await runAgentRecoveryStep({
    root, opId: op2.id, pubNumber: 2, opDir: staged2.opDir, bundleSha256: staged2.bundleSha256,
    readClock: () => makeClock(225),
    isLockTreeDead: () => false,
    warnFn: msg => stepWarnings.push(msg),
    killGroupFn: rec => { killedInstGroup = rec.processGroup; return { killed: true }; },
  });
  assert.equal(slowRes.mode, 'monitor', 'slow live installer step must warn, never kill');
  assert.equal(slowRes.stepOverdue, true);
  assert.equal(killedInstGroup, null);
  assert.equal(stepWarnings.length, 1);
  assert.match(fs.readFileSync(agentLogPath(root, op2.id), 'utf8'), /предупреждение: шаг установщика/u);

  // At 1905 s active time (>= 30 min with zero progress), agent kills hung installer group and runs rollback child!
  let spawnedEnv = null;
  let transferredLockDuringChild = null;
  const rbRes = await runAgentRecoveryStep({
    root, opId: op2.id, pubNumber: 2, opDir: staged2.opDir, bundleSha256: staged2.bundleSha256,
    readClock: () => makeClock(1905),
    isLockTreeDead: () => false,
    warnFn: msg => stepWarnings.push(msg),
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

test('T5.5: «Возврат процесса» — Read-only dead-op recovery (owner halt preserved, stale installer halt bypassed, reboot closeout)', async t => {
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
  const pub1 = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });

  // Create an open operation that died BEFORE readyAt, with stale installer halt on control.json.
  const deadOp = createOperation(f.root, {
    id: 'op-dead-1', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: 2, bootUuid: BOOT_A,
    installer: { pid: 999801, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999801 },
  }).operation;
  updateOperation(f.root, deadOp.id, d => {
    d.locksTaken = true;
    d.phase = 'pause';
    d.preOpPlacesSha256 = { [f.claude]: { kind: 'claude', sha256: claudeSnap.sha256 } };
    d.preOpReadySha256 = pub1.readySha256;
    d.agent = { label: agentLabelFor(f.root, 2, deadOp.id), pid: 999802, procStart: 'Mon Jan  1 00:00:01 2026', processGroup: 999802, bootUuid: BOOT_A };
  });
  atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true, operationId: deadOp.id });

  // 1. While launchd job is STILL registered without terminal exit -> NOT dead; MONO-1090 entry ban is always open.
  const aliveJob = isOperationDeadReadOnly(f.root, {
    currentBootUuid: BOOT_A,
    isLockTreeDead: () => true,
    checkLaunchdJob: () => ({ ok: true, registered: true }),
  });
  assert.equal(aliveJob.dead, false, 'registered launchd job without terminal mark must NOT be considered dead');
  assert.equal(checkOperationEntryBan(f.root, {
    home: f.home, currentBootUuid: BOOT_A, isLockTreeDead: () => true, checkLaunchdJob: () => ({ ok: true, registered: true }),
  }).blocked, false);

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

  // Read-only: nothing written to operation.json; halt: true ALWAYS wins regardless of operationId!
  const opBytesBefore = fs.readFileSync(operationPath(f.root), 'utf8');
  assert.equal(checkOperationEntryBan(f.root, prOpts).blocked, false);
  assert.throws(() => guard(f.root, false, { ...prOpts, monoRoot: f.root }), /halt:/u, 'halt: true must always win even when operationId is present');
  assert.equal(fs.readFileSync(operationPath(f.root), 'utf8'), opBytesBefore, 'Возврат процесса must be strictly read-only');

  // Owner halt (NO operationId) also blocks when operation is dead!
  atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true });
  assert.throws(() => guard(f.root, false, { ...prOpts, monoRoot: f.root }), /halt:/u, 'owner halt without operationId must always remain enforced');
  atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true, operationId: deadOp.id });

  // 3. Mismatched place SHA-256 is reported by evaluateProcessReturn, while MONO-1090 U3 hook stays allow-all.
  const tamperedOpts = { ...prOpts, verifyPlace: () => ({ ok: false, reason: 'sha mismatch' }) };
  const prBad = evaluateProcessReturn(f.root, tamperedOpts);
  assert.equal(prBad.allowAction, false);
  assert.equal(prBad.reason, 'место не сверено, нужен Deploy');
  assert.equal(evaluateBoundary({
    root: f.root, monoRoot: f.root, profile: 'claude', configDir: f.claude, mode: 'work',
    expectedSid: sid, home: f.home, checkAlive: false, ...tamperedOpts,
  }, JSON.stringify({
    hook_event_name: 'PreToolUse', session_id: sid, cwd: f.product,
    transcript_path: jFile, tool_name: 'Bash', tool_use_id: 'tu-pr-bad', tool_input: { command: 'ls' },
  })).allow, true);

  // 4. Next Deploy after reboot (bootUuid changed) closes prior collecting op and installs new tag cleanly!
  updateOperation(f.root, deadOp.id, d => {
    d.holdU3 = false;
    d.phase = 'collecting';
    d.outcome = 'installed';
    d.readyAt = pub1.readyAt;
    d.collected = false;
    d.agentTerminal = true;
  });
  appendJournal(jFile, [
    { type: 'assistant', sessionId: sid, cwd: f.product, timestamp: '2026-12-20T10:00:05.000Z', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Готово' }] } },
  ]);
  atomicJson(path.join(f.root, 'control.json'), { state: 'idle' });
  const afterReboot = await f.runInstall('v1.2.0', { readClock: () => makeClock(50, BOOT_B) });
  assert.equal(afterReboot.outcome, 'installed', JSON.stringify(afterReboot));
  assert.equal(readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).version, '1.2.0');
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
    onBeforeInspect: ({ activeOp }) => {
      if (activeOp && !observedStepDeadline) observedStepDeadline = readOperation(f.root)?.stepDeadline ?? null;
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

  // r2/r3 #3: Repeat install of already-installed v1.1.0:
  // EVERY inspect/entries call under activeOp MUST get its own deadline (300 s for codex, >= 120 s for claude),
  // and fresh() MUST get 120 s!
  const postPauseInspects = [];
  const freshDeadlines = [];
  const rRepeat = await f.runInstall('v1.1.0', {
    skipFresh: false,
    codexOutsideWorkbench: false,
    onBeforeInspect: ({ phase, place, activeOp }) => {
      if (activeOp) {
        postPauseInspects.push({ phase, kind: place.kind, place: place.place, stepDeadline: readOperation(f.root)?.stepDeadline ?? null });
      }
    },
    onBeforeFresh: ({ place }) => {
      freshDeadlines.push({ place: place.place, stepDeadline: readOperation(f.root)?.stepDeadline ?? null });
    },
  });
  assert.equal(rRepeat.outcome, 'installed', JSON.stringify(rRepeat));
  const codexPostPause = postPauseInspects.filter(item => item.kind === 'codex');
  assert.ok(codexPostPause.length >= 2, `expected >= 2 codex inspect/entries calls under activeOp, got ${codexPostPause.length}`);
  for (const item of postPauseInspects) {
    assert.ok(item.stepDeadline, 'stepDeadline must be set during inspect/entries');
    assert.notEqual(item.stepDeadline.step, 'pause', 'inspect/entries must NEVER inherit pause stepDeadline');
    if (item.kind === 'codex') {
      assert.equal(item.stepDeadline.limitSeconds, INSTALLER_STEP_LIMITS_S.inspectCodex, 'codex plugin list must use shared minute-scale stepDeadline');
    } else {
      assert.equal(item.stepDeadline.limitSeconds, INSTALLER_STEP_LIMITS_S.inspect, 'claude inspect must use shared minute-scale stepDeadline');
    }
  }
  assert.ok(freshDeadlines.length >= 2, 'fresh() must run for verified places on repeat install');
  for (const item of freshDeadlines) {
    assert.ok(item.stepDeadline, 'stepDeadline must be set during fresh()');
    assert.match(item.stepDeadline.step, /^fresh:/u, 'fresh() must NOT inherit pause stepDeadline');
    assert.equal(item.stepDeadline.limitSeconds, INSTALLER_STEP_LIMITS_S.fresh, 'fresh() must use shared minute-scale stepDeadline');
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

  // 1. Before reads: stays in collect, no adoptions written; MONO-1090 U3 hook allows.
  const t0 = await tick(100, true);
  assert.equal(t0.mode, 'collect');
  assert.equal(t0.collected, false);
  assert.equal(readAdoption(root, pub.number, 'orch-a'), null);
  assert.equal(callBoundary('claude-depot', depot, 'orch-a', jA).allow, true);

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
  for (const [sid] of [['orch-broken', jBroken], ['orch-wrong-order', jWrongOrder], ['orch-err', jErr]]) {
    assert.equal(readAdoption(root, pub.number, sid), null, `broken U4 chain (${sid}) must NOT adopt`);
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

test('MONO-1131: slow pointer step warns without killing live installer, heartbeat/op-update resets 30-min stall window, dead installer recovers immediately via real rollback CLI', async t => {
  // 1. Shared minute-scale step limits and 30-minute awake no-progress threshold.
  assert.equal(INSTALLER_STEP_WARN_TIMEOUT_S, 600);
  assert.equal(AGENT_COMMAND_TIMEOUT_S, 600n);
  assert.equal(INSTALLER_NO_PROGRESS_TIMEOUT_S, 1800n);
  for (const [key, limit] of Object.entries(INSTALLER_STEP_LIMITS_S)) {
    assert.ok(limit >= 600, `step limit ${key} must be at least 10 minutes, got ${limit}`);
  }

  const f = makeFakeInstallEnv(t, 'mono-1131-watchdog-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));
  const pub1 = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pub1.version, '1.1.0');

  // 2. Slow `pointer` step (> 10 s and > 10 min on fake U2 clock):
  //    NEVER kills a live installer; writes deduplicated warning to operation log AND stderr.
  const opSlow = createOperation(f.root, {
    id: 'op-1131-slow-pointer', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: 2, productsRoot: path.dirname(f.root), bootUuid: BOOT_A, home: f.home,
    installer: { pid: 999131, procStart: 'Wed Dec 23 16:00:00 2026', processGroup: 999131 },
  }).operation;
  updateOperation(f.root, opSlow.id, d => {
    d.phase = 'replace';
    d.startedReplacement = true;
    d.locksTaken = true;
    d.stepDeadline = { step: 'pointer', startedClock: makeClock(100), limitSeconds: INSTALLER_STEP_LIMITS_S.pointer };
    d.lastProgressClock = makeClock(100);
  });
  const stagedSlow = stageAgentBundle({ root: f.root, opId: opSlow.id, sourcePackRoot: REPO_ROOT });

  let killCalls = 0;
  const stderrChunks = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    stderrChunks.push(String(chunk));
    return true;
  };
  t.after(() => { process.stderr.write = origStderrWrite; });

  // At 35 s into `pointer` (well past the old 10 s limit): quiet monitor, no warning, no kill.
  const at35s = await runAgentRecoveryStep({
    root: f.root, opId: opSlow.id, pubNumber: 2, opDir: stagedSlow.opDir, bundleSha256: stagedSlow.bundleSha256,
    readClock: () => makeClock(135),
    isLockTreeDead: () => false,
    killGroupFn: () => { killCalls++; return { killed: true }; },
  });
  assert.equal(at35s.mode, 'monitor');
  assert.equal(at35s.stepOverdue, undefined);
  assert.equal(killCalls, 0);
  assert.equal(stderrChunks.length, 0);

  // At 605 s (> 10 min step limit, < 30 min stall limit): STILL NOT killed, warning written to operation log & stderr!
  const at605s = await runAgentRecoveryStep({
    root: f.root, opId: opSlow.id, pubNumber: 2, opDir: stagedSlow.opDir, bundleSha256: stagedSlow.bundleSha256,
    readClock: () => makeClock(705),
    isLockTreeDead: () => false,
    killGroupFn: () => { killCalls++; return { killed: true }; },
  });
  assert.equal(at605s.mode, 'monitor');
  assert.equal(at605s.stepOverdue, true);
  assert.equal(at605s.step, 'pointer');
  assert.equal(killCalls, 0, 'slow pointer step must NEVER kill a live installer');
  const opLogAfterWarn = fs.readFileSync(agentLogPath(f.root, opSlow.id), 'utf8');
  assert.match(opLogAfterWarn, /предупреждение: шаг установщика pointer/u);
  assert.equal(stderrChunks.length, 1, 'warning must be written to stderr');
  assert.match(stderrChunks[0], /предупреждение: шаг установщика pointer/u);

  // Repeat tick on same slow step does not spam duplicate warnings.
  const at620s = await runAgentRecoveryStep({
    root: f.root, opId: opSlow.id, pubNumber: 2, opDir: stagedSlow.opDir, bundleSha256: stagedSlow.bundleSha256,
    readClock: () => makeClock(720),
    isLockTreeDead: () => false,
    killGroupFn: () => { killCalls++; return { killed: true }; },
  });
  assert.equal(at620s.mode, 'monitor');
  assert.equal(at620s.stepOverdue, true);
  assert.equal(killCalls, 0);
  assert.equal(stderrChunks.length, 1, 'warning must be deduplicated across polling ticks');

  // Heartbeat progress at t=1500 resets the 30-min stall window: at t=2500 (40 min after pointer start,
  // but only 1000 s after heartbeat), live installer is STILL not killed.
  writeInstallerHeartbeat(stagedSlow.opDir, {
    opId: opSlow.id,
    pid: 999131,
    procStart: 'Wed Dec 23 16:00:00 2026',
    step: 'pointer',
    readClock: () => makeClock(1500),
  });
  const afterHb = await runAgentRecoveryStep({
    root: f.root, opId: opSlow.id, pubNumber: 2, opDir: stagedSlow.opDir, bundleSha256: stagedSlow.bundleSha256,
    readClock: () => makeClock(2500),
    isLockTreeDead: () => false,
    killGroupFn: () => { killCalls++; return { killed: true }; },
  });
  assert.equal(afterHb.mode, 'monitor', 'heartbeat must keep live installer alive past 30 min from step start');
  assert.equal(killCalls, 0);

  // Operation record update at t=2600 also counts as progress and extends the 30-min stall window to t=4400.
  updateOperation(f.root, opSlow.id, d => {
    d.phase = 'pointer';
    d.lastProgressClock = makeClock(2600);
    d.lastProgressAt = '2026-12-23T16:43:20.000Z';
  });
  const afterOpUpdate = await runAgentRecoveryStep({
    root: f.root, opId: opSlow.id, pubNumber: 2, opDir: stagedSlow.opDir, bundleSha256: stagedSlow.bundleSha256,
    readClock: () => makeClock(3500),
    isLockTreeDead: () => false,
    killGroupFn: () => { killCalls++; return { killed: true }; },
  });
  assert.equal(afterOpUpdate.mode, 'monitor', 'operation record update must reset 30-min no-progress window');
  assert.equal(killCalls, 0);

  // After >= 30 min (1805 s) of awake time with zero progress since t=2600, recovery triggers.
  let stalledRollbackSpawned = false;
  const afterStall = await runAgentRecoveryStep({
    root: f.root, opId: opSlow.id, pubNumber: 2, opDir: stagedSlow.opDir, bundleSha256: stagedSlow.bundleSha256,
    readClock: () => makeClock(4405),
    isLockTreeDead: () => false,
    killGroupFn: () => { killCalls++; return { killed: true }; },
    spawnRollbackChild: async ({ installLock, agentHolder, returnLockId, transferToChild }) => {
      stalledRollbackSpawned = true;
      const ch = { pid: 77791, procStart: 'T91', processGroup: 77791, lockId: 'ch-stall-1', operationId: opSlow.id };
      transferToChild(ch);
      closeOperation(f.root, opSlow.id, { outcome: 'rolled-back', collected: true, removeActiveFile: true });
      transferLock(installLock, { expectedLockId: ch.lockId, targetHolder: { ...agentHolder, lockId: returnLockId } });
      return { outcome: 'rolled-back', code: 0, childHolder: ch };
    },
    launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
  });
  assert.equal(killCalls, 1, '30 min without progress must kill stalled installer group');
  assert.equal(stalledRollbackSpawned, true);
  assert.equal(afterStall.mode, 'cleanup');
  assert.equal(afterStall.outcome, 'rolled-back');
  assert.equal(afterStall.exitCode, 0);
  const archivedSlow = readOperationById(f.root, opSlow.id);
  assert.equal(archivedSlow?.rollbackOrigin?.step, 'pointer', 'stall rollback must preserve original triggering step');
  assert.equal(archivedSlow?.rollbackOrigin?.stepLimitSeconds, INSTALLER_STEP_LIMITS_S.pointer);
  assert.match(archivedSlow?.rollbackOrigin?.reason ?? '', /нет прогресса установщика/u);
  assert.equal(archivedSlow?.rollbackIntent?.originalStep, 'pointer');
  assert.equal(archivedSlow?.rollbackIntent?.originalReason, archivedSlow?.rollbackOrigin?.reason);

  // Restore stderr before running the real rollback child subprocess test.
  process.stderr.write = origStderrWrite;

  // 3. Dead installer STILL recovers immediately (at 5 s, without waiting 30 min) via REAL rollback child CLI,
  //    even when workbench/updates/requests already exists (code-13 trigger) AND progress.phase is still 'install'
  //    with a GitHub remote configured (which would fail forward withPackAdmission under scrubbed buildAgentEnv)!
  fs.mkdirSync(path.join(f.root, 'workbench/updates/requests'), { recursive: true });
  execFileSync('git', ['-C', f.repo, 'remote', 'add', 'origin', 'https://github.com/darkdepot/mono.git'], { env: f.env, stdio: 'ignore' });
  t.after(() => { try { execFileSync('git', ['-C', f.repo, 'remote', 'remove', 'origin'], { env: f.env, stdio: 'ignore' }); } catch {} });
  const mkPins = dir => ['settings.json', 'plugins/known_marketplaces.json'].map(name => {
    const file = path.join(dir, name);
    const doc = fs.existsSync(file) ? readJson(file) : {};
    const isSettings = name === 'settings.json';
    const cont = isSettings ? (doc.extraKnownMarketplaces ?? {}) : doc;
    return {
      file, exists: fs.existsSync(file), settings: isSettings,
      hadContainer: isSettings && Object.hasOwn(doc, 'extraKnownMarketplaces'),
      hadEntry: Object.hasOwn(cont, 'mono-marketplace'),
      entry: cont['mono-marketplace'] ?? null,
    };
  });
  const basePlaces = [
    { kind: 'claude', place: f.claude, existed: true, profileRecords: mkPins(f.claude), previous: { tag: 'v1.1.0', version: '1.1.0', sha: f.releases['v1.1.0'].sha, folders: [path.join(f.claude, 'plugins/cache/mono-marketplace/mono/1.1.0')] } },
    { kind: 'claude', place: f.depot, existed: true, profileRecords: mkPins(f.depot), previous: { tag: 'v1.1.0', version: '1.1.0', sha: f.releases['v1.1.0'].sha, folders: [path.join(f.depot, 'plugins/cache/mono-marketplace/mono/1.1.0')] } },
    { kind: 'codex', place: f.codex, existed: true, previous: { tag: 'v1.1.0', version: '1.1.0', sha: f.releases['v1.1.0'].sha, folders: [path.join(f.codex, 'plugins/cache/mono-marketplace/mono/1.1.0')] } },
  ];
  atomicJson(path.join(f.root, 'landing/install/v1.2.0.json'), {
    tag: 'v1.2.0', sha: f.releases['v1.2.0'].sha, version: '1.2.0', createdAt: new Date().toISOString(),
    snapshot: path.join(f.root, 'control.json.pre-update-1.2.0'),
    places: basePlaces,
  });
  atomicJson(path.join(f.root, 'control.json.pre-update-1.2.0'), { state: 'idle' });
  const readyPrevRaw = fs.readFileSync(path.join(f.root, 'workbench/ready.json'), 'utf8');
  atomicJson(path.join(f.root, 'landing/install/v1.2.0.progress.json'), {
    phase: 'install', intents: [], pauseActive: false,
    workbench: {
      productRoot: f.product, rolesOnly: false, codex: f.codex,
      previous: readyPrevRaw,
      active: JSON.parse(readyPrevRaw),
      created: [],
      places: basePlaces,
    },
  });
  const opDead = createOperation(f.root, {
    id: 'op-1131-dead-real-rb', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: null, productsRoot: path.dirname(f.root), bootUuid: BOOT_A, home: f.home,
    installer: { pid: 999132, procStart: 'Wed Dec 23 16:05:00 2026', processGroup: 999132 },
  }).operation;
  updateOperation(f.root, opDead.id, d => {
    d.phase = 'replace';
    d.startedReplacement = true;
    d.locksTaken = true;
    d.stepDeadline = { step: 'pointer', startedClock: makeClock(100), limitSeconds: INSTALLER_STEP_LIMITS_S.pointer };
  });
  const stagedDead = stageAgentBundle({
    root: f.root,
    opId: opDead.id,
    sourcePackRoot: REPO_ROOT,
    context: {
      root: f.root,
      productsRoot: path.dirname(f.root),
      repo: f.repo,
      config: f.config,
      profiles: [{ name: 'claude', dir: f.claude }, { name: 'claude-depot', dir: f.depot }],
      codexHome: f.codex,
      binDirs: [f.binDir],
      tag: 'v1.2.0',
      home: f.home,
    },
  });

  // Real defaultSpawnRollbackChild (NOT mocked!) must spawn staged pack-install.mjs --mode rollback,
  // exit with code 0 (no exit 13 unsettled top-level await), close the operation, and clean up agent!
  const deadRes = await runAgentRecoveryStep({
    root: f.root,
    opId: opDead.id,
    pubNumber: 2,
    opDir: stagedDead.opDir,
    bundleSha256: stagedDead.bundleSha256,
    label: agentLabelFor(f.root, 2, opDead.id),
    readClock: () => makeClock(105),
    isLockTreeDead: () => true,
    launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
  });
  const deadLog = fs.existsSync(agentLogPath(f.root, opDead.id)) ? fs.readFileSync(agentLogPath(f.root, opDead.id), 'utf8') : '<empty>';
  assert.equal(deadRes.mode, 'cleanup', 'dead installer must recover immediately via real rollback child: ' + JSON.stringify(deadRes) + '\nLOG:\n' + deadLog);
  assert.equal(deadRes.outcome, 'rolled-back', JSON.stringify(deadRes));
  assert.equal(deadRes.exitCode, 0);
  assert.equal(readOperation(f.root), null, 'recovered rollback must archive & remove active operation.json');
  const archivedDead = readOperationById(f.root, opDead.id);
  assert.equal(archivedDead?.open, false);
  assert.equal(archivedDead?.outcome, 'rolled-back');
  assert.equal(archivedDead?.rollbackOrigin?.step, 'pointer', 'rollback child must NOT overwrite original triggering step');
  assert.equal(archivedDead?.rollbackOrigin?.reason, 'гибель установщика во время замены');
  assert.equal(archivedDead?.rollbackOrigin?.stepLimitSeconds, INSTALLER_STEP_LIMITS_S.pointer);
  assert.equal(archivedDead?.rollbackIntent?.originalStep, 'pointer');
  assert.equal(archivedDead?.rollbackIntent?.originalReason, 'гибель установщика во время замены');
  assert.equal(readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).version, '1.1.0');
  assert.equal(fs.existsSync(path.join(path.dirname(f.root), 'pack-install.lock')), false, 'pack-install.lock must be released after rollback cleanup');

  // 4. Failed rollback child logs redacted stderr into agent log (never 0 bytes, never leaks secrets)
  //    AND subsequent recordRollbackIntent / failure updates never overwrite original rollback reason or step!
  const opFailLog = createOperation(f.root, {
    id: 'op-1131-rb-log-origin', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: null, productsRoot: path.dirname(f.root), bootUuid: BOOT_A, home: f.home,
    installer: { pid: 999139, procStart: 'Wed Dec 23 16:06:00 2026', processGroup: 999139 },
  }).operation;
  updateOperation(f.root, opFailLog.id, d => {
    d.phase = 'replace';
    d.startedReplacement = true;
    d.locksTaken = true;
    d.stepDeadline = { step: 'pointer', startedClock: makeClock(100), limitSeconds: INSTALLER_STEP_LIMITS_S.pointer };
  });
  const stagedFailLog = stageAgentBundle({
    root: f.root,
    opId: opFailLog.id,
    sourcePackRoot: REPO_ROOT,
    context: {
      root: f.root,
      productsRoot: path.dirname(f.root),
      repo: path.join(f.tmp, 'missing-repo-1131'),
      config: f.config,
      profiles: [{ name: 'claude', dir: f.claude }, { name: 'claude-depot', dir: f.depot }],
      codexHome: f.codex,
      binDirs: [f.binDir],
      tag: 'v1.2.0',
      home: f.home,
    },
  });
  // Overwrite staged pack-install.mjs with a failing stub that emits secrets on stderr and re-seal manifest.
  const stubInstaller = path.join(stagedFailLog.bundleDir, 'scripts/pack-install.mjs');
  const leakedGh = 'ghp_Mono1131RollbackSecretToken123456';
  const leakedAnthropic = 'sk-ant-Mono1131RollbackKey987654321';
  const stubBody = `process.stderr.write(${JSON.stringify(`mono-1131-rb-child-stderr token=${leakedGh} key=${leakedAnthropic}\n`)});\nprocess.exit(1);\n`;
  fs.writeFileSync(stubInstaller, stubBody, { mode: 0o600 });
  const manifestObj = readJson(stagedFailLog.manifestFile);
  manifestObj.files['scripts/pack-install.mjs'] = crypto.createHash('sha256').update(Buffer.from(stubBody)).digest('hex');
  manifestObj.bundleSha256 = crypto.createHash('sha256').update(canonical({ files: manifestObj.files, contextSha256: manifestObj.contextSha256 })).digest('hex');
  atomicJson(stagedFailLog.manifestFile, manifestObj);

  const failStepRes = await runAgentRecoveryStep({
    root: f.root,
    opId: opFailLog.id,
    pubNumber: 2,
    opDir: stagedFailLog.opDir,
    bundleSha256: manifestObj.bundleSha256,
    label: agentLabelFor(f.root, 2, opFailLog.id),
    readClock: () => makeClock(105),
    isLockTreeDead: () => true,
    launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
  });
  assert.equal(failStepRes.mode, 'rollback');
  assert.equal(failStepRes.outcome, 'retry');
  // Even if a subsequent rollback retry calls recordRollbackIntent with a different reason/step, original origin stays immutable.
  const afterRetryIntent = recordRollbackIntent(f.root, opFailLog.id, {
    reason: 'повторный сбой дочернего отката',
    step: 'inspect:' + f.depot,
    publicationNumber: 99,
    attempt: 2,
  });
  assert.equal(afterRetryIntent.rollbackOrigin?.step, 'pointer');
  assert.equal(afterRetryIntent.rollbackOrigin?.reason, 'гибель установщика во время замены');
  assert.equal(afterRetryIntent.rollbackIntent?.originalStep, 'pointer');
  assert.equal(afterRetryIntent.rollbackIntent?.originalReason, 'гибель установщика во время замены');
  assert.equal(afterRetryIntent.rollbackIntent?.reason, 'гибель установщика во время замены');
  assert.equal(afterRetryIntent.rollbackIntent?.lastFailureReason, 'повторный сбой дочернего отката');
  assert.equal(afterRetryIntent.rollbackIntent?.lastFailureStep, 'inspect:' + f.depot);
  const rbChildLog = fs.readFileSync(agentLogPath(f.root, opFailLog.id), 'utf8');
  assert.match(rbChildLog, /mono-1131-rb-child-stderr/u, 'rollback child stderr must be recorded in operation log');
  assert.match(rbChildLog, /\[REDACTED\]/u, 'secrets in rollback child stderr must be redacted');
  assert.equal(rbChildLog.includes(leakedGh), false, 'GitHub token must never leak into operation log');
  assert.equal(rbChildLog.includes(leakedAnthropic), false, 'Anthropic key must never leak into operation log');
  // Clean up test lock & open op so fixture teardown stays tidy.
  fs.rmSync(path.join(path.dirname(f.root), 'pack-install.lock'), { force: true });
  closeOperation(f.root, opFailLog.id, { outcome: 'rollback-incomplete', exitKind: 'stopped', removeActiveFile: true });
});

test('MONO-1131 Astra r1: pulse timer keeps live agent alive under real watchdog, restart waits on live op.child, killGroupFn failure retries, tempRepo/source reuse, and redact-before-truncate / rolling 2 MiB log', async t => {
  const f = makeFakeInstallEnv(t);
  assert.equal((await f.runInstall('v1.1.0')).outcome, 'installed');
  const BOOT_A = 'boot-1131-astra-r1';
  const makeClock = sec => ({ bootUuid: BOOT_A, freq: '1000', ticks: String(sec * 1000) });

  // 1a. Blocker #1: Pulse timer keeps pulse.json fresh during a rollback longer than the watchdog timeout.
  //     Verify BOTH with a REAL spawnPulseWatchdogChild subprocess AND with fake U2 clock > 30 s (AGENT_PULSE_TIMEOUT_S).
  const opPulse = createOperation(f.root, {
    id: 'op-1131-pulse-wd', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: null, productsRoot: path.dirname(f.root), bootUuid: BOOT_A, home: f.home,
    installer: { pid: 999201, procStart: 'dead-pulse-start', processGroup: 999201 },
  }).operation;
  updateOperation(f.root, opPulse.id, d => {
    d.phase = 'replace';
    d.startedReplacement = true;
    d.locksTaken = true;
  });
  const stagedPulse = stageAgentBundle({ root: f.root, opId: opPulse.id, sourcePackRoot: REPO_ROOT });
  assert.equal(AGENT_PULSE_INTERVAL_MS, 10_000);
  assert.equal(AGENT_PULSE_TIMEOUT_S, 30n);

  // Real watchdog child with 2 s timeout; rollback awaits 2.6 s while pulseIntervalMs=250 refreshes pulse.json.
  writeAgentPulse(stagedPulse.opDir);
  const initialPulseAt = readJson(path.join(stagedPulse.opDir, 'pulse.json')).updatedAt;
  const realWd = spawnPulseWatchdogChild({ opDir: stagedPulse.opDir, timeoutSeconds: 2 });
  t.after(() => { try { realWd.kill('SIGKILL'); } catch {} });
  let pulseRefreshesSeen = 0;
  let lastSeenAt = initialPulseAt;
  const wdRes = await runAgentRecoveryStep({
    root: f.root,
    opId: opPulse.id,
    pubNumber: 2,
    opDir: stagedPulse.opDir,
    bundleSha256: stagedPulse.bundleSha256,
    label: agentLabelFor(f.root, 2, opPulse.id),
    pulseIntervalMs: 250,
    isLockTreeDead: () => true,
    spawnRollbackChild: async ({ installLock, agentHolder, returnLockId, transferToChild }) => {
      const ch = { pid: 77801, procStart: 'T801', processGroup: 77801, lockId: 'ch-wd-1', operationId: opPulse.id };
      transferToChild(ch);
      for (let i = 0; i < 6; i++) {
        await new Promise(resolve => setTimeout(resolve, 450));
        const curAt = readJson(path.join(stagedPulse.opDir, 'pulse.json')).updatedAt;
        if (curAt !== lastSeenAt) { pulseRefreshesSeen += 1; lastSeenAt = curAt; }
      }
      closeOperation(f.root, opPulse.id, { outcome: 'rolled-back', collected: true, removeActiveFile: true });
      transferLock(installLock, { expectedLockId: ch.lockId, targetHolder: { ...agentHolder, lockId: returnLockId } });
      return { outcome: 'rolled-back', code: 0, childHolder: ch };
    },
    launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
  });
  try { realWd.kill('SIGTERM'); } catch {}
  assert.equal(wdRes.mode, 'cleanup');
  assert.equal(wdRes.outcome, 'rolled-back');
  assert.ok(pulseRefreshesSeen >= 3, `expected >= 3 pulse refreshes while awaiting rollback child, saw ${pulseRefreshesSeen}`);

  // Fake U2 clock test across > 30 s (0 -> 10 -> 20 -> 30 -> 45 s) with default AGENT_PULSE_TIMEOUT_S = 30n.
  const fakePulseDir = path.join(f.tmp, 'fake-pulse-dir');
  fs.mkdirSync(fakePulseDir, { recursive: true });
  let fakeSec = 100;
  const fakeReadClock = () => makeClock(fakeSec);
  const stopFakePulse = startAgentPulseTimer(fakePulseDir, { intervalMs: 50, readClock: fakeReadClock });
  try {
    let lastWdClock = null;
    for (const nextSec of [110, 120, 130, 145]) {
      fakeSec = nextSec;
      await new Promise(resolve => setTimeout(resolve, 80));
      const ev = evaluatePulseWatchdog({
        opDir: fakePulseDir,
        targetPid: process.pid,
        targetProcStart: processStart(process.pid),
        readClock: fakeReadClock,
        lastClock: lastWdClock,
        timeoutSeconds: AGENT_PULSE_TIMEOUT_S,
      });
      if (ev.clock) lastWdClock = ev.clock;
      assert.equal(ev.action, 'ok', `pulse watchdog must stay ok at t=${nextSec}s (>30s), got ${JSON.stringify(ev)}`);
    }
  } finally {
    stopFakePulse();
  }

  // 1b. Blocker #1: On agent restart, live `op.child` must be waited on (mode: 'monitor'), NOT start a second rollback!
  const opLiveChild = createOperation(f.root, {
    id: 'op-1131-live-child', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: null, productsRoot: path.dirname(f.root), bootUuid: BOOT_A, home: f.home,
    installer: { pid: 999202, procStart: 'dead-inst', processGroup: 999202 },
  }).operation;
  updateOperation(f.root, opLiveChild.id, d => {
    d.phase = 'rollback';
    d.startedReplacement = true;
    d.rollbackIntent = { reason: 'гибель установщика', publicationNumber: 2, attempt: 1, recordedAt: new Date().toISOString() };
    d.child = { pid: 888202, procStart: 'live-child-start', processGroup: 888202, lockId: 'ch-live-lock', operationId: opLiveChild.id, bootUuid: BOOT_A };
    d.stepDeadline = { step: 'replace:~/.claude', startedClock: makeClock(100), limitSeconds: INSTALLER_STEP_LIMITS_S.replace };
  });
  const stagedLiveChild = stageAgentBundle({ root: f.root, opId: opLiveChild.id, sourcePackRoot: REPO_ROOT });
  let duplicateSpawnCalls = 0;
  const waitChildRes = await runAgentRecoveryStep({
    root: f.root,
    opId: opLiveChild.id,
    pubNumber: 2,
    opDir: stagedLiveChild.opDir,
    bundleSha256: stagedLiveChild.bundleSha256,
    readClock: () => makeClock(120),
    isLockTreeDead: holder => holder.pid !== 888202,
    spawnRollbackChild: async () => { duplicateSpawnCalls += 1; return { outcome: 'stopped' }; },
  });
  assert.equal(waitChildRes.mode, 'monitor');
  assert.equal(waitChildRes.childAlive, true);
  assert.equal(duplicateSpawnCalls, 0, 'restarted agent must wait for live op.child instead of starting a new rollback');
  closeOperation(f.root, opLiveChild.id, { outcome: 'rolled-back', collected: true, removeActiveFile: true });

  // 2. Important #5 + Astra r2 #4: When killGroupFn returns killed: false (without alreadyDead: true), do NOT proceed to recovery;
  //    throttle warning to <= 1/min per (step, reason) and write ONLY to the agent log (NO stderr/warnFn duplicate).
  assert.equal(KILL_FAIL_WARN_INTERVAL_S, 60);
  const opKillFail = createOperation(f.root, {
    id: 'op-1131-kill-fail', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: null, productsRoot: path.dirname(f.root), bootUuid: BOOT_A, home: f.home,
    installer: { pid: 999203, procStart: 'live-stall-inst', processGroup: 999203 },
  }).operation;
  updateOperation(f.root, opKillFail.id, d => {
    d.phase = 'replace';
    d.startedReplacement = true;
    d.stepDeadline = { step: 'pointer', startedClock: makeClock(100), limitSeconds: INSTALLER_STEP_LIMITS_S.pointer };
  });
  const stagedKillFail = stageAgentBundle({ root: f.root, opId: opKillFail.id, sourcePackRoot: REPO_ROOT });
  const killWarnings = [];
  let killFailRollbackSpawns = 0;
  const runKillFailTick = (sec, killReason = 'EPERM') => runAgentRecoveryStep({
    root: f.root,
    opId: opKillFail.id,
    pubNumber: 2,
    opDir: stagedKillFail.opDir,
    bundleSha256: stagedKillFail.bundleSha256,
    readClock: () => makeClock(sec),
    isLockTreeDead: () => false,
    warnFn: msg => killWarnings.push(msg),
    killGroupFn: () => ({ killed: false, reason: killReason }),
    spawnRollbackChild: async () => { killFailRollbackSpawns += 1; return { outcome: 'rolled-back' }; },
  });
  const countKillFailLines = () => (fs.readFileSync(agentLogPath(f.root, opKillFail.id), 'utf8')
    .match(/не удалось завершить зависший процесс/gu) ?? []).length;

  const kfRes = await runKillFailTick(2000, 'EPERM');
  assert.equal(kfRes.mode, 'monitor', 'failed killGroupFn must stay in monitor and retry next tick');
  assert.equal(kfRes.killFailed, true);
  assert.equal(kfRes.warningLogged, true);
  assert.equal(killFailRollbackSpawns, 0, 'must NOT spawn rollback when killGroupFn returned killed: false');
  assert.equal(readOperation(f.root)?.rollbackIntent, null, 'must NOT record rollbackIntent when killGroupFn failed');
  assert.equal(killWarnings.filter(w => /не удалось завершить зависший процесс/u.test(w)).length, 0, 'killed:false warning must NOT duplicate to stderr/warnFn');
  assert.equal(countKillFailLines(), 1);

  // Repeated ticks within 60 s for same step+reason MUST be suppressed (no log spam).
  const kfRes2 = await runKillFailTick(2015, 'EPERM');
  const kfRes3 = await runKillFailTick(2059, 'EPERM');
  assert.equal(kfRes2.killFailed, true);
  assert.equal(kfRes2.warningLogged, false);
  assert.equal(kfRes3.warningLogged, false);
  assert.equal(countKillFailLines(), 1, 'repeated killed:false within 60 s must log at most once');

  // After >= 60 s on U2 clock, next warning for same step+reason IS logged.
  const kfRes4 = await runKillFailTick(2065, 'EPERM');
  assert.equal(kfRes4.warningLogged, true);
  assert.equal(countKillFailLines(), 2, 'killed:false after >= 60 s must log again');

  // Different reason on same step logs immediately (dedup is by step AND reason), then throttles within 60 s.
  const kfRes5 = await runKillFailTick(2070, 'EACCES');
  assert.equal(kfRes5.warningLogged, true);
  assert.equal(countKillFailLines(), 3);
  const kfRes5b = await runKillFailTick(2075, 'EACCES');
  assert.equal(kfRes5b.warningLogged, false);
  assert.equal(countKillFailLines(), 3);

  // Different step stalls after its own 30-min no-progress window, logs on first failure, then throttles within 60 s.
  updateOperation(f.root, opKillFail.id, d => {
    d.stepDeadline = { step: 'replace', startedClock: makeClock(100), limitSeconds: INSTALLER_STEP_LIMITS_S.replace };
  });
  // Observe the operation update (resets progress clock to 2080), then stall 30+ min later at 3900.
  const kfStepProgress = await runKillFailTick(2080, 'EPERM');
  assert.equal(kfStepProgress.mode, 'monitor');
  assert.equal(kfStepProgress.killFailed, undefined);
  const kfRes6 = await runKillFailTick(3900, 'EPERM');
  assert.equal(kfRes6.killFailed, true);
  assert.equal(kfRes6.warningLogged, true);
  assert.equal(countKillFailLines(), 4);
  const kfRes6b = await runKillFailTick(3920, 'EPERM');
  assert.equal(kfRes6b.killFailed, true);
  assert.equal(kfRes6b.warningLogged, false);
  assert.equal(countKillFailLines(), 4);
  assert.equal(killWarnings.filter(w => /не удалось завершить зависший процесс/u.test(w)).length, 0, 'killed:false warning must never be duplicated to stderr');
  closeOperation(f.root, opKillFail.id, { outcome: 'not-installed', exitKind: 'stopped', removeActiveFile: true });

  // 3. Important #3: Emergency rollback reuses already-fetched temporary bare repo (`op.tempRepo`) with ZERO source fetches,
  //    even when `ctx.repo` is null and `packSource` points to a non-existent path!
  const tempBare = path.join(f.tmp, 'mono-pack-repo-1131-bare');
  execFileSync('git', ['clone', '--bare', '-q', f.repo, tempBare], { env: f.env, stdio: 'ignore' });
  const mkPins = dir => ['settings.json', 'plugins/known_marketplaces.json'].map(name => {
    const file = path.join(dir, name);
    const doc = fs.existsSync(file) ? readJson(file) : {};
    const isSettings = name === 'settings.json';
    const cont = isSettings ? (doc.extraKnownMarketplaces ?? {}) : doc;
    return {
      file, exists: fs.existsSync(file), settings: isSettings,
      hadContainer: isSettings && Object.hasOwn(doc, 'extraKnownMarketplaces'),
      hadEntry: Object.hasOwn(cont, 'mono-marketplace'),
      entry: cont['mono-marketplace'] ?? null,
    };
  });
  const basePlaces = [
    { kind: 'claude', place: f.claude, existed: true, profileRecords: mkPins(f.claude), previous: { tag: 'v1.1.0', version: '1.1.0', sha: f.releases['v1.1.0'].sha, folders: [path.join(f.claude, 'plugins/cache/mono-marketplace/mono/1.1.0')] } },
    { kind: 'claude', place: f.depot, existed: true, profileRecords: mkPins(f.depot), previous: { tag: 'v1.1.0', version: '1.1.0', sha: f.releases['v1.1.0'].sha, folders: [path.join(f.depot, 'plugins/cache/mono-marketplace/mono/1.1.0')] } },
    { kind: 'codex', place: f.codex, existed: true, previous: { tag: 'v1.1.0', version: '1.1.0', sha: f.releases['v1.1.0'].sha, folders: [path.join(f.codex, 'plugins/cache/mono-marketplace/mono/1.1.0')] } },
  ];
  atomicJson(path.join(f.root, 'landing/install/v1.2.0.json'), {
    tag: 'v1.2.0', sha: f.releases['v1.2.0'].sha, version: '1.2.0', createdAt: new Date().toISOString(),
    snapshot: path.join(f.root, 'control.json.pre-update-1.2.0'),
    places: basePlaces,
  });
  atomicJson(path.join(f.root, 'control.json.pre-update-1.2.0'), { state: 'idle' });
  const readyPrevRaw = fs.readFileSync(path.join(f.root, 'workbench/ready.json'), 'utf8');
  atomicJson(path.join(f.root, 'landing/install/v1.2.0.progress.json'), {
    phase: 'install', intents: [], pauseActive: false,
    workbench: { productRoot: f.product, rolesOnly: false, codex: f.codex, previous: readyPrevRaw, active: JSON.parse(readyPrevRaw), created: [], places: basePlaces },
  });
  const unreachableSource = path.join(f.tmp, 'unreachable-offline-source');
  const opTempRepo = createOperation(f.root, {
    id: 'op-1131-temp-bare-rb', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: null, productsRoot: path.dirname(f.root), bootUuid: BOOT_A, home: f.home,
    tempRepo: tempBare, packSource: unreachableSource,
    installer: { pid: 999204, procStart: 'dead-temp-repo', processGroup: 999204 },
  }).operation;
  updateOperation(f.root, opTempRepo.id, d => {
    d.phase = 'replace';
    d.startedReplacement = true;
    d.locksTaken = true;
    d.stepDeadline = { step: 'pointer', startedClock: makeClock(100), limitSeconds: INSTALLER_STEP_LIMITS_S.pointer };
  });
  const stagedTempRepo = stageAgentBundle({
    root: f.root,
    opId: opTempRepo.id,
    sourcePackRoot: REPO_ROOT,
    context: {
      root: f.root,
      productsRoot: path.dirname(f.root),
      repo: null,
      tempRepo: tempBare,
      source: unreachableSource,
      config: f.config,
      profiles: [{ name: 'claude', dir: f.claude }, { name: 'claude-depot', dir: f.depot }],
      codexHome: f.codex,
      binDirs: [f.binDir],
      tag: 'v1.2.0',
      home: f.home,
    },
  });
  const tempRepoRes = await runAgentRecoveryStep({
    root: f.root,
    opId: opTempRepo.id,
    pubNumber: 2,
    opDir: stagedTempRepo.opDir,
    bundleSha256: stagedTempRepo.bundleSha256,
    label: agentLabelFor(f.root, 2, opTempRepo.id),
    readClock: () => makeClock(105),
    isLockTreeDead: () => true,
    launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
  });
  const tempRepoLog = fs.existsSync(agentLogPath(f.root, opTempRepo.id)) ? fs.readFileSync(agentLogPath(f.root, opTempRepo.id), 'utf8') : '';
  assert.equal(tempRepoRes.mode, 'cleanup', `rollback must reuse tempRepo without network fetch: ${JSON.stringify(tempRepoRes)}\n${tempRepoLog}`);
  assert.equal(tempRepoRes.outcome, 'rolled-back');

  // 4. Important #6: Redact BEFORE truncate, mask signature query params, and cap operation log (2 MiB rolling shift).
  const secretCrossingBoundary = 'ghp_BoundarySecret1234567890ABCDEFGH';
  const rawCrossing = 'A'.repeat(115) + ' ' + secretCrossingBoundary + ' tail-after-boundary';
  const collector = createRedactedStderrCollector({ maxOutputBytes: 128 });
  collector.push(Buffer.from(rawCrossing, 'utf8'));
  const redactedTrunc = collector.finish();
  assert.match(redactedTrunc, /\[REDACTED\]/u);
  assert.equal(redactedTrunc.includes('ghp_Boundary'), false, 'partial secret prefix across truncation boundary must NEVER leak');
  assert.equal(redactedTrunc.includes('BoundarySecret'), false);

  const sha40 = '0123456789abcdef0123456789abcdef01234567';
  const signedUrl = `https://s3.example.com/obj?X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261223%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Signature=deadbeefcafebabe1234&sig=sigVal99&signature=longSigVal88&token=tokVal77&access_token=accVal66&sha=${sha40}`;
  const maskedUrl = redactSecrets(signedUrl);
  assert.equal(maskedUrl.includes('AKIAIOSFODNN7EXAMPLE'), false);
  assert.equal(maskedUrl.includes('deadbeefcafebabe1234'), false);
  assert.equal(maskedUrl.includes('sigVal99'), false);
  assert.equal(maskedUrl.includes('longSigVal88'), false);
  assert.equal(maskedUrl.includes('tokVal77'), false);
  assert.equal(maskedUrl.includes('accVal66'), false);
  assert.ok(maskedUrl.includes(`sha=${sha40}`), '40-char git SHA must stay intact');

  assert.equal(AGENT_LOG_MAX_BYTES, 2 * 1024 * 1024);
  const rollingLog = path.join(f.tmp, 'rolling-op.log');
  for (let i = 1; i <= 12; i++) {
    appendAgentLog(rollingLog, `entry-${String(i).padStart(2, '0')} ${'x'.repeat(30)}`, { maxBytes: 256 });
  }
  const rollingBytes = fs.statSync(rollingLog).size;
  const rollingText = fs.readFileSync(rollingLog, 'utf8');
  assert.ok(rollingBytes <= 256, `rolling log must stay <= maxBytes (256), got ${rollingBytes}`);
  assert.equal(rollingText.includes('entry-01'), false, 'oldest entries must be trimmed from the start');
  assert.equal(rollingText.includes('entry-12'), true, 'newest entries must be retained');
  assert.equal(redactAndTruncateText(signedUrl, { maxBytes: 1024 }).text.includes('deadbeefcafebabe1234'), false);
});

test('MONO-1131 Astra r2: hung rollback child killed after 30m awake window & lock released, live heartbeat spares child, URL credentials stripped from agent-context and operation', async t => {
  const f = makeFakeInstallEnv(t);
  const BOOT_A = 'boot-1131-astra-r2';
  const makeClock = sec => ({ bootUuid: BOOT_A, freq: '1000', ticks: String(sec * 1000) });
  const productsRoot = path.dirname(f.root);
  const installLock = path.join(productsRoot, 'pack-install.lock');

  // Helper: wait until a predicate returns truthy (bounded timeout).
  const waitUntil = async (fn, timeoutMs = 10_000, stepMs = 30) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const val = fn();
      if (val) return val;
      if (Date.now() >= end) return null;
      await new Promise(resolve => setTimeout(resolve, stepMs));
    }
  };
  const isAlive = pid => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };

  // --- 1a. Hung rollback child without heartbeat or operation update is killed after 30 min awake (fake U2 clock) ---
  // Build a real stub pack whose bundle/scripts/pack-install.mjs hangs indefinitely after signaling startup.
  const hangPack = path.join(f.tmp, 'stub-hung-pack');
  fs.mkdirSync(path.join(hangPack, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(hangPack, 'VERSION'), '1.2.0\n');
  fs.writeFileSync(path.join(hangPack, 'package.json'), '{"name":"stub","type":"module"}\n');
  const hangReadyFile = path.join(f.tmp, 'hung-child-ready.json');
  fs.writeFileSync(path.join(hangPack, 'scripts/pack-install.mjs'), [
    'import fs from "node:fs";',
    `fs.writeFileSync(${JSON.stringify(hangReadyFile)}, JSON.stringify({ pid: process.pid }));`,
    'setInterval(() => {}, 60_000);',
  ].join('\n'));

  const opHung = createOperation(f.root, {
    id: 'op-1131-r2-hung-child', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: null, productsRoot, bootUuid: BOOT_A, home: f.home,
    installer: { pid: 999301, procStart: 'dead-inst-r2', processGroup: 999301 },
  }).operation;
  updateOperation(f.root, opHung.id, d => {
    d.phase = 'replace';
    d.startedReplacement = true;
    d.locksTaken = true;
    d.stepDeadline = { step: 'pointer', startedClock: makeClock(100), limitSeconds: INSTALLER_STEP_LIMITS_S.pointer };
  });
  const stagedHung = stageAgentBundle({
    root: f.root,
    opId: opHung.id,
    sourcePackRoot: hangPack,
    context: { root: f.root, productsRoot, repo: f.repo, config: f.config, tag: 'v1.2.0', home: f.home },
  });

  let fakeSec = 100;
  const fakeReadClock = () => makeClock(fakeSec);
  const killTargets = [];
  const trackedKillGroup = (rec, bUuid) => {
    killTargets.push({ pid: rec?.pid, procStart: rec?.procStart, processGroup: rec?.processGroup });
    return killVerifiedProcessGroup(rec, bUuid);
  };

  let step1Done = false;
  const step1Promise = runAgentRecoveryStep({
    root: f.root,
    opId: opHung.id,
    pubNumber: 2,
    opDir: stagedHung.opDir,
    bundleSha256: stagedHung.bundleSha256,
    label: agentLabelFor(f.root, 2, opHung.id),
    productsRoot,
    readClock: fakeReadClock,
    childMonitorIntervalMs: 30,
    killGroupFn: trackedKillGroup,
    launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
  }).then(r => { step1Done = true; return r; });

  const childInfo1 = await waitUntil(() => (fs.existsSync(hangReadyFile) ? readJson(hangReadyFile) : null));
  assert.ok(childInfo1?.pid > 0, 'hung rollback child must start');
  t.after(() => { try { process.kill(-childInfo1.pid, 'SIGKILL'); } catch {} });

  // Confirm pack-install.lock was transferred to the hung child.
  const lockDuringHang = await waitUntil(() => {
    try {
      const h = readJson(installLock);
      return h?.pid === childInfo1.pid ? h : null;
    } catch { return null; }
  });
  assert.equal(lockDuringHang?.pid, childInfo1.pid, 'pack-install.lock must be held by the rollback child');

  // At 15 min awake (< 30 min window): hung child must NOT be killed yet.
  fakeSec = 1000;
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(step1Done, false, 'hung child must not be killed before 30 min awake window');
  assert.equal(isAlive(childInfo1.pid), true, 'child must still be alive at 15 min');

  // Advance past 30 min awake (>= 1800 s since spawn at 100 s): agent kills child's verified process group!
  fakeSec = 1950;
  const res1 = await step1Promise;
  assert.equal(res1.mode, 'rollback');
  assert.equal(res1.outcome, 'retry');
  assert.equal(res1.case, 'child-died-after-transfer');
  assert.equal(res1.failures, 1);
  assert.equal(isAlive(childInfo1.pid), false, 'hung child process must be terminated after stall window');
  assert.ok(killTargets.some(k => k.pid === childInfo1.pid && Boolean(k.procStart)), 'killGroupFn must receive child pid and verified procStart');
  assert.equal(readJson(installLock).pid, process.pid, 'hung child must no longer hold pack-install.lock');
  assert.match(fs.readFileSync(agentLogPath(f.root, opHung.id), 'utf8'), /нет прогресса дочернего отката/u);

  // On 3rd consecutive failure (exhausted), hung child is killed AND pack-install.lock is completely released!
  fs.rmSync(hangReadyFile, { force: true });
  recordAgentFailure(stagedHung.opDir, { kind: 'child-died-after-transfer', reason: 'second stall', step: 'rollback' });
  fakeSec = 2000;
  const step3Promise = runAgentRecoveryStep({
    root: f.root,
    opId: opHung.id,
    pubNumber: 2,
    opDir: stagedHung.opDir,
    bundleSha256: stagedHung.bundleSha256,
    label: agentLabelFor(f.root, 2, opHung.id),
    productsRoot,
    readClock: fakeReadClock,
    childMonitorIntervalMs: 30,
    killGroupFn: trackedKillGroup,
    launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
  });
  const childInfo3 = await waitUntil(() => (fs.existsSync(hangReadyFile) ? readJson(hangReadyFile) : null));
  assert.ok(childInfo3?.pid > 0, '3rd hung rollback child must start');
  t.after(() => { try { process.kill(-childInfo3.pid, 'SIGKILL'); } catch {} });
  fakeSec = 3850;
  const res3 = await step3Promise;
  assert.equal(res3.mode, 'rollback');
  assert.equal(res3.outcome, 'rollback-incomplete');
  assert.equal(res3.failures, 3);
  assert.equal(res3.exitCode, 0);
  assert.equal(isAlive(childInfo3.pid), false, '3rd hung child must be killed');
  assert.equal(fs.existsSync(installLock), false, 'pack-install.lock must be completely released after hung child exhaustion');
  closeOperation(f.root, opHung.id, { outcome: 'rollback-incomplete', exitKind: 'stopped', removeActiveFile: true });

  // --- 1b. Rollback child with matching heartbeat is NOT killed past 30 min from spawn, and exits cleanly ---
  const hbPack = path.join(f.tmp, 'stub-hb-pack');
  fs.mkdirSync(path.join(hbPack, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(hbPack, 'VERSION'), '1.2.0\n');
  fs.writeFileSync(path.join(hbPack, 'package.json'), '{"name":"stub","type":"module"}\n');
  const hbReadyFile = path.join(f.tmp, 'hb-child-ready.json');
  const hbDoneFlag = path.join(f.tmp, 'hb-child-done.flag');
  const runtimeUrl = new URL('./runtime.mjs', import.meta.url).href;
  const opModUrl = new URL('./workbench-operation.mjs', import.meta.url).href;
  fs.writeFileSync(path.join(hbPack, 'scripts/pack-install.mjs'), [
    'import fs from "node:fs";',
    `import { transferLock } from ${JSON.stringify(runtimeUrl)};`,
    `import { closeOperation } from ${JSON.stringify(opModUrl)};`,
    'const args = process.argv.slice(2);',
    'const val = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };',
    `fs.writeFileSync(${JSON.stringify(hbReadyFile)}, JSON.stringify({ pid: process.pid }));`,
    'const timer = setInterval(() => {',
    `  if (!fs.existsSync(${JSON.stringify(hbDoneFlag)})) return;`,
    '  clearInterval(timer);',
    '  closeOperation(val("--root"), val("--operation-id"), { outcome: "rolled-back", collected: true, removeActiveFile: true });',
    `  transferLock(${JSON.stringify(installLock)}, {`,
    '    expectedLockId: val("--adopted-lock-id"),',
    '    targetHolder: { pid: Number(val("--agent-pid")), procStart: val("--agent-start"), processGroup: Number(val("--agent-group")), lockId: val("--return-lock-id"), operationId: val("--operation-id") },',
    '  });',
    '  process.stdout.write(JSON.stringify({ code: 0, outcome: "rolled-back" }) + "\\n");',
    '  process.exit(0);',
    '}, 25);',
  ].join('\n'));

  const opHb = createOperation(f.root, {
    id: 'op-1131-r2-hb-child', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: null, productsRoot, bootUuid: BOOT_A, home: f.home,
    installer: { pid: 999302, procStart: 'dead-inst-hb', processGroup: 999302 },
  }).operation;
  updateOperation(f.root, opHb.id, d => {
    d.phase = 'replace';
    d.startedReplacement = true;
    d.locksTaken = true;
  });
  const stagedHb = stageAgentBundle({
    root: f.root,
    opId: opHb.id,
    sourcePackRoot: hbPack,
    context: { root: f.root, productsRoot, repo: f.repo, config: f.config, tag: 'v1.2.0', home: f.home },
  });

  fakeSec = 100;
  let hbDone = false;
  const hbPromise = runAgentRecoveryStep({
    root: f.root,
    opId: opHb.id,
    pubNumber: 2,
    opDir: stagedHb.opDir,
    bundleSha256: stagedHb.bundleSha256,
    label: agentLabelFor(f.root, 2, opHb.id),
    productsRoot,
    readClock: fakeReadClock,
    childMonitorIntervalMs: 30,
    launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
  }).then(r => { hbDone = true; return r; });

  const hbChildInfo = await waitUntil(() => (fs.existsSync(hbReadyFile) ? readJson(hbReadyFile) : null));
  assert.ok(hbChildInfo?.pid > 0, 'heartbeat rollback child must start');
  t.after(() => { try { process.kill(-hbChildInfo.pid, 'SIGKILL'); } catch {} });
  const hbChildStart = processStart(hbChildInfo.pid);

  // Advance to t=1000 (15 min) and emit matching child heartbeat so progress clock advances to 1000.
  fakeSec = 1000;
  writeInstallerHeartbeat(stagedHb.opDir, {
    opId: opHb.id,
    pid: hbChildInfo.pid,
    procStart: hbChildStart,
    step: 'rollback',
    readClock: fakeReadClock,
  });
  await new Promise(resolve => setTimeout(resolve, 100));

  // Advance to t=2200 (35 min since spawn, but only 20 min since heartbeat < 30 min window): child MUST stay alive!
  fakeSec = 2200;
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(hbDone, false, 'child with recent heartbeat must NOT be killed at 35 min total / 20 min since heartbeat');
  assert.equal(isAlive(hbChildInfo.pid), true, 'child with recent heartbeat must remain alive');

  // Let child complete cleanly.
  fs.writeFileSync(hbDoneFlag, 'ok');
  const hbRes = await hbPromise;
  assert.equal(hbRes.mode, 'cleanup');
  assert.equal(hbRes.outcome, 'rolled-back');
  assert.equal(fs.existsSync(installLock), false);

  // --- 3. Astra r2 #3: Credentials (userinfo + secret query params) stripped before writing agent-context.json & operation.json ---
  const dirtySource = 'https://alice:SuperSecretPass99@github.com/darkdepot/mono.git?X-Amz-Signature=deadbeef1234&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE&sig=sigVal1&signature=sigVal2&token=tokVal3&access_token=accVal4&ref=main';
  const expectedClean = 'https://github.com/darkdepot/mono.git?ref=main';
  assert.equal(sanitizeUrlCredentials(dirtySource), expectedClean);
  assert.equal(sanitizeOperationPackSource(dirtySource), expectedClean);

  const opSan = createOperation(f.root, {
    id: 'op-1131-r2-sanitize', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: null, productsRoot, bootUuid: BOOT_A, home: f.home,
    packSource: dirtySource,
    installer: { pid: process.pid, procStart: processStart(process.pid), processGroup: processGroupOf(process.pid) ?? process.pid },
  }).operation;
  assert.equal(opSan.packSource, expectedClean, 'createOperation must strip credentials from packSource');
  const updatedSan = updateOperation(f.root, opSan.id, d => { d.packSource = dirtySource; });
  assert.equal(updatedSan.packSource, expectedClean, 'updateOperation must strip credentials from packSource');

  const stagedSan = stageAgentBundle({
    root: f.root,
    opId: opSan.id,
    sourcePackRoot: REPO_ROOT,
    context: { root: f.root, productsRoot, source: dirtySource, tag: 'v1.2.0', home: f.home },
  });
  const ctxOnDisk = readAgentContext(stagedSan.opDir);
  assert.equal(ctxOnDisk.source, expectedClean, 'stageAgentBundle must strip credentials before writing agent-context.json');
  const rawCtx = fs.readFileSync(path.join(stagedSan.opDir, 'agent-context.json'), 'utf8');
  for (const secret of ['SuperSecretPass99', 'deadbeef1234', 'AKIAIOSFODNN7EXAMPLE', 'sigVal1', 'sigVal2', 'tokVal3', 'accVal4']) {
    assert.equal(rawCtx.includes(secret), false, `agent-context.json must not contain ${secret}`);
  }
  closeOperation(f.root, opSan.id, { outcome: 'not-installed', exitKind: 'stopped', removeActiveFile: true });
  const archivedSanRaw = fs.readFileSync(path.join(f.root, 'workbench/operations', `${opSan.id}.json`), 'utf8');
  for (const secret of ['SuperSecretPass99', 'deadbeef1234', 'AKIAIOSFODNN7EXAMPLE', 'sigVal1', 'sigVal2', 'tokVal3', 'accVal4']) {
    assert.equal(archivedSanRaw.includes(secret), false, `archived operation must not contain ${secret}`);
  }
});

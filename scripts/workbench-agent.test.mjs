import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import test from './test-fixtures/shard.mjs';
import { cloneTree } from './test-fixtures/clone-tree.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  atomicJson,
  createLockFileAtomically,
  hasOpenDescriptors,
  processGroupOf,
  processStart,
  readJson,
  reclaimLock,
  redactSecrets,
  sanitizeUrlCredentials,
  withLock,
} from './runtime.mjs';
import { probeLoginStatus } from './login-preflight.mjs';
import { guard } from './orchestrator/launch.mjs';
import { installPack, startDetachedInstall } from './pack-install.mjs';
import { extractReleaseTree } from './pack-tree.mjs';
import {
  closeOperation,
  createOperation,
  nextRollbackPublicationNumber,
  readOperation,
  readOperationById,
  sanitizeOperationPackSource,
  updateOperation,
} from './workbench-operation.mjs';
import {
  AGENT_LOG_MAX_BYTES,
  AGENT_MAX_BOOTOUT_ATTEMPTS,
  appendAgentLog,
  bootoutLaunchdLabel,
  buildAgentEnv,
  cleanupLeftoverAgents,
  createRedactedStderrCollector,
  redactAndTruncateText,
  renderLaunchdPlist,
} from './workbench-agent.mjs';
import {
  operationPath,
  readPublication,
} from './workbench-publication.mjs';
import { fixtureGitEnv, fixtureProduct, registryPath } from './fixtures/workbench.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOOT_A = '11111111-2222-3333-4444-555555555555';
const BOOT_B = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const FREQ = 24_000_000n;

function makeClock(sec, bootUuid = BOOT_A) {
  return { ticks: (BigInt(sec) * FREQ).toString(), freq: FREQ.toString(), bootUuid };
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
  const depot = path.join(home, '.claude-second');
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
    const archive = path.join(tmp, `${version}.tar`);
    extractReleaseTree(repo, `v${version}`, folder, archive, env);
    fs.rmSync(archive, { force: true });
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
    const liveFd = fs.openSync(lf, 'r+');
    try {
      assert.throws(() => reclaimLock(lf, opts), /operation locked/u, `live open ${name} must be refused`);
    } finally {
      fs.closeSync(liveFd);
    }
    assert.throws(
      () => reclaimLock(lf, { ...opts, hasOpenDescriptors: () => ({ ok: false, open: true, error: 'lsof EPERM' }) }),
      /operation locked/u,
      `lsof error on ${name} must fail closed`,
    );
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

  // A lock that 0.86.0 handed to its installer child (transferredFrom) is an ordinary lock of a dead process.
  const handedLock = path.join(dir, 'pack-install.lock');
  const handed = { pid: 999998, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999998, lockId: 'child-1', operationId: 'op-A', bootUuid: BOOT_A, transferredFrom: 'agent-1' };
  atomicJson(handedLock, handed);
  await assert.rejects(withLock(handedLock, () => {}, { reclaim: true, operationId: 'op-B' }), /belongs to operation op-A/u);
  assert.deepEqual(readJson(handedLock), handed);
  await withLock(handedLock, holder => assert.equal(readJson(handedLock).lockId, holder.lockId), { reclaim: true, operationId: 'op-A' });
  assert.equal(fs.existsSync(handedLock), false);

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

test('Launchd plist/env hygiene, bootout leftovers, and redacted rolling operation logs', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-launchd-helpers-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'mono-agent-workflow');
  fs.mkdirSync(root, { recursive: true });

  // Clean env strips test hooks and provider API keys.
  const cleanEnv = buildAgentEnv({ home: dir, user: 'owner', logname: 'owner', tmpdir: dir, binDirs: ['/opt/bin'] });
  assert.deepEqual(Object.keys(cleanEnv).sort(), ['HOME', 'LOGNAME', 'PATH', 'TMPDIR', 'USER']);
  assert.equal(cleanEnv.MONO_LOGIN_PROBE_BIN, undefined);
  assert.equal(cleanEnv.MONO_FAKE_LOGIN, undefined);

  const plist = renderLaunchdPlist({
    label: 'com.darkdepot.mono.update.deadbeef.upd-1',
    args: [process.execPath, path.join(REPO_ROOT, 'scripts/pack-update.mjs'), 'run', '--root', root, '--request-id', 'upd-1'],
    env: { ...cleanEnv, ANTHROPIC_API_KEY: 'sk-ant-secret', MONO_LOGIN_PROBE_BIN: '/bad' },
    logFile: path.join(root, 'update.log'),
    workingDir: root,
    keepAlive: true,
    runAtLoad: false,
  });
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/u);
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>1<\/integer>/u);
  assert.match(plist, /<key>ProcessType<\/key>\s*<string>Interactive<\/string>/u);
  assert.match(plist, /<key>LegacyTimers<\/key>\s*<true\/>/u);
  assert.doesNotMatch(plist, /AbandonProcessGroup/u);
  assert.doesNotMatch(plist, /MONO_LOGIN_PROBE_BIN|MONO_FAKE_LOGIN|ANTHROPIC_API_KEY|sk-ant-secret/u);

  // Failed bootout stops after 3 attempts, records leftover; next cleanup removes leftover.
  const failBootCalls = [];
  const label = 'com.darkdepot.mono.update.deadbeef.upd-1';
  const bootRes = bootoutLaunchdLabel(root, {
    label,
    opId: 'upd-1',
    launchctl: args => { failBootCalls.push(args); return { ok: false, status: 1, stderr: 'busy' }; },
  });
  assert.equal(bootRes.cleaned, false);
  assert.equal(bootRes.bootoutFailed, true);
  assert.equal(bootRes.attempts, AGENT_MAX_BOOTOUT_ATTEMPTS);
  assert.equal(failBootCalls.length, 3);

  const leftoverRes = cleanupLeftoverAgents(root, { launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }) });
  assert.deepEqual(leftoverRes.cleaned, [label]);
  assert.deepEqual(leftoverRes.remaining, []);

  // Redact BEFORE truncate, mask signed URL query params, and cap rolling log (2 MiB).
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
  for (const leak of ['AKIAIOSFODNN7EXAMPLE', 'deadbeefcafebabe1234', 'sigVal99', 'longSigVal88', 'tokVal77', 'accVal66']) {
    assert.equal(maskedUrl.includes(leak), false);
  }
  assert.ok(maskedUrl.includes(`sha=${sha40}`), '40-char git SHA must stay intact');

  assert.equal(AGENT_LOG_MAX_BYTES, 2 * 1024 * 1024);
  const rollingLog = path.join(dir, 'rolling-op.log');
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

test('Owner halt enforcement, reboot closeout, detached cross-tag rollback recovery, and URL credential stripping', async t => {
  const f = makeFakeInstallEnv(t, 'mono-t5-return-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));
  const pub1 = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });

  // 1. Owner halt stays enforced regardless of operationId, and reboot closeout installs cleanly.
  const deadOp = createOperation(f.root, {
    id: 'op-dead-1', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: 2, bootUuid: BOOT_A,
    installer: { pid: 999801, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999801 },
  }).operation;
  atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true, operationId: deadOp.id });
  const opBytesBefore = fs.readFileSync(operationPath(f.root), 'utf8');
  assert.throws(() => guard(f.root, false, { home: f.home, monoRoot: f.root }), /halt:/u);
  assert.equal(fs.readFileSync(operationPath(f.root), 'utf8'), opBytesBefore);
  atomicJson(path.join(f.root, 'control.json'), { state: 'active', halt: true });
  assert.throws(() => guard(f.root, false, { home: f.home, monoRoot: f.root }), /halt:/u);

  updateOperation(f.root, deadOp.id, d => {
    d.phase = 'collecting';
    d.outcome = 'installed';
    d.readyAt = pub1.readyAt;
    d.collected = false;
  });
  atomicJson(path.join(f.root, 'control.json'), { state: 'idle' });
  const afterReboot = await f.runInstall('v1.2.0', { readClock: () => makeClock(50, BOOT_B) });
  assert.equal(afterReboot.outcome, 'installed', JSON.stringify(afterReboot));
  assert.equal(readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).version, '1.2.0');

  // 2. URL credentials (userinfo + secret query params) stripped before writing operation.json and archive.
  const dirtySource = 'https://alice:SuperSecretPass99@github.com/darkdepot/mono.git?X-Amz-Signature=deadbeef1234&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE&sig=sigVal1&signature=sigVal2&token=tokVal3&access_token=accVal4&ref=main';
  const expectedClean = 'https://github.com/darkdepot/mono.git?ref=main';
  assert.equal(sanitizeUrlCredentials(dirtySource), expectedClean);
  assert.equal(sanitizeOperationPackSource(dirtySource), expectedClean);
  const opSan = createOperation(f.root, {
    id: 'op-1131-r2-sanitize', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: null, productsRoot: path.dirname(f.root), bootUuid: BOOT_A, home: f.home,
    packSource: dirtySource,
    installer: { pid: process.pid, procStart: processStart(process.pid), processGroup: processGroupOf(process.pid) ?? process.pid },
  }).operation;
  assert.equal(opSan.packSource, expectedClean);
  assert.equal(updateOperation(f.root, opSan.id, d => { d.packSource = dirtySource; }).packSource, expectedClean);
  closeOperation(f.root, opSan.id, { outcome: 'not-installed', exitKind: 'stopped', removeActiveFile: true });
  const archivedSanRaw = fs.readFileSync(path.join(f.root, 'workbench/operations', `${opSan.id}.json`), 'utf8');
  for (const secret of ['SuperSecretPass99', 'deadbeef1234', 'AKIAIOSFODNN7EXAMPLE', 'sigVal1', 'sigVal2', 'tokVal3', 'accVal4']) {
    assert.equal(archivedSanRaw.includes(secret), false);
  }

  // 3. Detached cross-tag rollback recovery of dead prior operation (pub N+1 > on-disk pub).
  const f7 = makeFakeInstallEnv(t, 'mono-t5-r1-detach-');
  const git7 = (...args) => execFileSync('git', args, { cwd: f7.repo, env: f7.env, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(f7.repo, 'VERSION'), '1.3.0\n');
  git7('add', '.');
  git7('commit', '-qm', '1.3.0');
  git7('tag', 'v1.3.0');
  const folder13 = path.join(f7.tmp, 'rel-1.3.0');
  fs.mkdirSync(folder13);
  const archive13 = path.join(f7.tmp, '1.3.0.tar');
  extractReleaseTree(f7.repo, 'v1.3.0', folder13, archive13, f7.env);
  fs.rmSync(archive13, { force: true });
  const rels7 = readJson(path.join(f7.tmp, 'releases.json'));
  rels7['v1.3.0'] = { folder: folder13, version: '1.3.0', sha: git7('rev-parse', 'HEAD') };
  atomicJson(path.join(f7.tmp, 'releases.json'), rels7);

  const b1 = await f7.runInstall('v1.1.0');
  assert.equal(b1.outcome, 'installed', JSON.stringify(b1));
  assert.equal(readPublication(f7.root, { home: f7.home, mode: 'work', allowLegacyPub0: false }).number, 1);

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
  assert.equal(nextRollbackPublicationNumber(f7.root, opDeadMid, { home: f7.home }), 2);

  const noopChild = path.join(f7.tmp, 'noop-child.mjs');
  fs.writeFileSync(noopChild, 'process.exit(0);\n');
  const detJson = startDetachedInstall(
    ['--root', f7.root, '--repo', f7.repo, '--config', f7.config, '--tag', 'v1.3.0', '--profile', f7.depot],
    { root: f7.root, tag: 'v1.3.0', profiles: [f7.depot], env: f7.env, scriptPath: noopChild, readClock: () => makeClock(100) },
  );
  assert.equal(detJson.started, true);
  assert.equal(detJson.operationId, opDeadMid.id);
  assert.equal(detJson.resumedIncompleteRollback, true);
  assert.equal(readOperation(f7.root).rollbackIntent.publicationNumber, 2);
  const rbChildRes = await f7.runInstall('v1.3.0', { operationId: detJson.operationId });
  assert.equal(rbChildRes.outcome, 'rolled-back', JSON.stringify(rbChildRes));
  assert.equal(rbChildRes.finishedPriorOperation, opDeadMid.id);
  const finalSt = readOperationById(f7.root, opDeadMid.id);
  assert.equal(finalSt?.open, false);
  assert.equal(finalSt?.outcome, 'rolled-back');
  const pubAfterRb = readPublication(f7.root, { home: f7.home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pubAfterRb.number, 2);
  assert.equal(pubAfterRb.version, '1.1.0');
});

test('MONO-1121: dead operation releases pack-install.lock across all three crash points while keeping a live lock intact', async t => {
  const f = makeFakeInstallEnv(t, 'mono-1121-lock-reclaim-');
  const PACK_INSTALL_URL = new URL('./pack-install.mjs', import.meta.url).href;
  const installLock = path.join(path.dirname(f.root), 'pack-install.lock');

  // Add v1.3.0 to the fake release repo alongside v1.1.0 and v1.2.0.
  const git = (...args) => execFileSync('git', ['-C', f.repo, ...args], { env: f.env, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(f.repo, 'VERSION'), '1.3.0\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'v1.3.0');
  git('tag', 'v1.3.0');
  const sha13 = git('rev-parse', 'HEAD');
  const dir13 = path.join(f.tmp, 'releases/1.3.0');
  fs.mkdirSync(dir13, { recursive: true });
  const archive13 = path.join(f.tmp, '1.3.0.tar');
  extractReleaseTree(f.repo, 'v1.3.0', dir13, archive13, f.env);
  fs.rmSync(archive13, { force: true });
  const rels = readJson(path.join(f.tmp, 'releases.json'));
  rels['v1.3.0'] = { tag: 'v1.3.0', version: '1.3.0', sha: sha13, folder: dir13 };
  atomicJson(path.join(f.tmp, 'releases.json'), rels);

  const r11 = await f.runInstall('v1.1.0');
  assert.equal(r11.outcome, 'installed', JSON.stringify(r11));
  assert.equal(fs.existsSync(installLock), false);

  const spawnCrashingInstall = (tag, hookCode) => new Promise((resolve, reject) => {
    const script = `
      import { installPack } from ${JSON.stringify(PACK_INSTALL_URL)};
      await installPack({
        root: ${JSON.stringify(f.root)},
        repo: ${JSON.stringify(f.repo)},
        tag: ${JSON.stringify(tag)},
        config: ${JSON.stringify(f.config)},
        home: ${JSON.stringify(f.home)},
        env: process.env,
        profiles: [${JSON.stringify(f.depot)}],
        checkLiveClaudeAlive: false,
        readClock: () => ({ ticks: '2400000000', freq: '24000000', bootUuid: ${JSON.stringify(BOOT_A)} }),
        ${hookCode}
      }, { processes: () => [], cwdOf: () => ${JSON.stringify(f.product)}, restartWatcher: async () => {} });
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: f.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stderr }));
  });

  // Crash point 1: before first replacement (onBeforeInspect) -> next install reclaims dead op lock and installs cleanly.
  const crash1 = await spawnCrashingInstall('v1.2.0', 'onBeforeInspect: () => process.exit(137),');
  assert.equal(crash1.status, 137, crash1.stderr);
  assert.equal(fs.existsSync(installLock), true, 'crash 1 must leave pack-install.lock on disk');
  const lock1 = readJson(installLock);
  assert.ok(lock1.operationId, 'crash 1 lock must carry operationId');
  const after1 = await f.runInstall('v1.2.0');
  assert.equal(after1.outcome, 'installed', `crash 1 recovery failed: ${JSON.stringify(after1)}`);
  assert.equal(fs.existsSync(installLock), false, 'crash 1 lock must be released');

  // Crash point 2: after readyAt (onAfterBanStep write-readyAt) -> resumedPostReadyAt releases lock and unblocks next install.
  const crash2 = await spawnCrashingInstall('v1.3.0', 'onAfterBanStep: ({ step }) => { if (step === "write-readyAt") process.exit(137); },');
  assert.equal(crash2.status, 137, crash2.stderr);
  assert.equal(fs.existsSync(installLock), true, 'crash 2 must leave pack-install.lock on disk');
  const lock2 = readJson(installLock);
  assert.ok(lock2.operationId, 'crash 2 lock must carry operationId');
  const after2 = await f.runInstall('v1.3.0');
  assert.equal(after2.outcome, 'installed', `crash 2 recovery failed: ${JSON.stringify(after2)}`);
  assert.equal(after2.finalizedWithoutReplacement, true);
  assert.equal(fs.existsSync(installLock), false, 'crash 2 recovery must release pack-install.lock');

  // Crash point 3a: between final progress write (write-progress-outcome) and lock release.
  const crash3a = await spawnCrashingInstall('v1.2.0', 'onAfterBanStep: ({ step }) => { if (step === "write-progress-outcome") process.exit(137); },');
  assert.equal(crash3a.status, 137, crash3a.stderr);
  assert.equal(fs.existsSync(installLock), true, 'crash 3a must leave pack-install.lock on disk');
  const after3a = await f.runInstall('v1.3.0');
  assert.equal(after3a.outcome, 'installed', `crash 3a recovery failed: ${JSON.stringify(after3a)}`);
  assert.equal(fs.existsSync(installLock), false, 'crash 3a lock must be released');
  assert.equal(readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).version, '1.3.0');

  // Crash point 3b: after closeOperation removed operation.json, before finally released pack-install.lock.
  const closedOp = readOperationById(f.root, after3a.operationId);
  assert.equal(closedOp?.open, false);
  atomicJson(installLock, {
    pid: 999791, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999791,
    lockId: 'dead-closed-lock-3b', operationId: closedOp.id, bootUuid: BOOT_A,
  });
  const after3b = await f.runInstall('v1.2.0');
  assert.equal(after3b.outcome, 'installed', `crash 3b recovery failed: ${JSON.stringify(after3b)}`);
  assert.equal(fs.existsSync(installLock), false, 'crash 3b lock must be released');

  // Live lock protection: a real live process holding pack-install.lock MUST NEVER be evicted even if its operation is closed.
  const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true, stdio: 'ignore',
  });
  t.after(() => { try { process.kill(-liveChild.pid, 'SIGKILL'); } catch {} });
  const liveStart = processStart(liveChild.pid);
  const liveGroup = processGroupOf(liveChild.pid) ?? liveChild.pid;
  const closedOp2 = readOperationById(f.root, after3b.operationId);
  const liveLockRecord = {
    pid: liveChild.pid, procStart: liveStart, processGroup: liveGroup,
    lockId: 'live-holder-must-stay', operationId: closedOp2.id, bootUuid: BOOT_A,
  };
  atomicJson(installLock, liveLockRecord);
  const blockedByLive = await f.runInstall('v1.3.0');
  assert.equal(blockedByLive.code, 1, `live lock must block install: ${JSON.stringify(blockedByLive)}`);
  assert.equal(blockedByLive.outcome, 'stopped');
  assert.match(blockedByLive.reason ?? '', /operation locked/i);
  assert.equal(fs.existsSync(installLock), true, 'live lock file must remain on disk');
  assert.equal(readJson(installLock).lockId, liveLockRecord.lockId, 'live lock holder must be untouched');

  // Live lock + open collecting operation: createOperation must keep BOTH operation.json and pack-install.lock intact.
  const liveCollectOp = createOperation(f.root, {
    id: 'op-live-collecting', tag: 'v1.2.0', version: '1.2.0', sha: rels['v1.2.0'].sha,
    productsRoot: path.dirname(f.root), bootUuid: BOOT_A, home: f.home,
    installer: { pid: liveChild.pid, procStart: liveStart, processGroup: liveGroup },
  }).operation;
  updateOperation(f.root, liveCollectOp.id, d => {
    d.phase = 'collecting';
    d.outcome = 'installed';
    d.readyAt = new Date().toISOString();
  });
  atomicJson(installLock, { ...liveLockRecord, lockId: 'live-collecting-lock', operationId: liveCollectOp.id });
  const blockedByLiveCollect = await f.runInstall('v1.3.0');
  assert.equal(blockedByLiveCollect.code, 1, JSON.stringify(blockedByLiveCollect));
  assert.equal(blockedByLiveCollect.errorCode, 'EOPOPEN');
  assert.equal(readOperation(f.root)?.id, liveCollectOp.id, 'live collecting operation.json must stay open');
  assert.equal(readJson(installLock).lockId, 'live-collecting-lock', 'live collecting lock must stay untouched');
});

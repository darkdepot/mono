import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import test from './test-fixtures/shard.mjs';
import { cloneTree } from './test-fixtures/clone-tree.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installPack, startDetachedInstall } from './pack-install.mjs';
import { extractReleaseTree } from './pack-tree.mjs';
import { processStart } from './runtime.mjs';
import { fixtureGitEnv, fixtureProduct, registryPath } from './fixtures/workbench.mjs';
import {
  atomicJson,
  operationPath,
  readPublication,
} from './workbench-publication.mjs';
import {
  closeOperation,
  computePlaceSnapshotSha256,
  createOperation,
  isOperationProcessDead,
  pub0ReservePath,
  recordRollbackIntent,
  restorePub0Pointer,
  swapReadyForwardFromPub0,
  updateOperation,
} from './workbench-operation.mjs';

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
  const depot = path.join(home, '.claude-second');
  const codex = path.join(home, '.codex');
  for (const d of [home, repo, bin, root, path.join(product, '.agents'), claude, depot, codex]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !k.startsWith('GIT_') && !k.startsWith('ANTIGRAVITY_') && k !== 'MONO_HOST' && k !== 'MONO_WORKBENCH_CLIENT'));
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
  for (const version of ['1.1.0', '1.2.0', '1.3.0']) {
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
    profiles: ['claude', 'claude-second'],
    installer: { pid: process.pid, procStart: 'now', processGroup: process.pid },
    bootUuid: BOOT_A,
    isPidAlive: () => true,
  });
  assert.equal(first.created, true);
  assert.equal(first.operation.phase, 'waiting');
  assert.equal(first.operation.holdU3, false);
  assert.equal(first.operation.locksTaken, false);
  assert.throws(() => updateOperation(root, 'op-wrong-id', op => { op.phase = 'locks'; }), /не совпадает номер операции/);

  // 2. Concurrent second launch fails with open operation ID in EVERY active phase without changing disk;
  //    MONO-1090 auto-closes leftover `collecting` operations so the next update proceeds.
  for (const phase of ['waiting', 'locks', 'replace', 'pointer', 'rollback']) {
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

  // 3b. MONO-1131 Astra r1 #4: isOperationProcessDead verifies procStart (reused PID != live) for installer, agent, and child.
  const reusedPidOp = {
    id: 'op-reused-pid',
    bootUuid: BOOT_A,
    installer: { pid: process.pid, procStart: 'Mon Jan  1 00:00:00 2024', processGroup: process.pid },
    agent: null,
    child: null,
    exitKind: null,
  };
  assert.equal(isOperationProcessDead(reusedPidOp, { currentBootUuid: BOOT_A }), true, 'live PID with mismatched procStart must be treated as dead');
  const realSelfStart = processStart(process.pid);
  assert.equal(
    isOperationProcessDead({ ...reusedPidOp, installer: { pid: process.pid, procStart: realSelfStart, processGroup: process.pid } }, { currentBootUuid: BOOT_A }),
    false,
    'live PID with matching procStart must be treated as alive',
  );
  assert.equal(
    isOperationProcessDead({
      ...reusedPidOp,
      exitKind: 'stopped',
      child: { pid: process.pid, procStart: realSelfStart, processGroup: process.pid },
    }, { currentBootUuid: BOOT_A }),
    false,
    'live op.child with matching procStart keeps operation alive even after installer stopped',
  );
  assert.equal(
    isOperationProcessDead({
      ...reusedPidOp,
      exitKind: 'stopped',
      child: { pid: process.pid, procStart: 'Mon Jan  1 00:00:00 2024', processGroup: process.pid },
    }, { currentBootUuid: BOOT_A }),
    true,
    'op.child with reused PID (mismatched procStart) must be treated as dead',
  );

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

  const r2 = await f.runInstall('v1.2.0');
  assert.equal(r2.outcome, 'installed', JSON.stringify(r2));
  const pub2 = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pub2.number, 2);

  // Pre-seed a legacy role file in ~/.claude/agents; shared-role installs must neither create new files nor touch existing ones.
  fs.mkdirSync(path.join(f.claude, 'agents'), { recursive: true });
  const v12ClaudeRole = path.join(f.claude, 'agents', 'mono-legacy-wb-aaaaaaaaaaaaaaaaaaaa-handoff.md');
  fs.writeFileSync(v12ClaudeRole, '# pre-existing legacy role\n');
  const v12RoleMtimeBefore = fs.lstatSync(v12ClaudeRole).mtimeMs;
  assert.deepEqual(fs.readdirSync(path.join(f.claude, 'agents')), ['mono-legacy-wb-aaaaaaaaaaaaaaaaaaaa-handoff.md']);

  // Fail ONLY the second profile (.claude-second) on v1.3.0 -> triggers unified rollback of BOTH profiles to v1.2.0 under NEW publication #3!
  atomicJson(path.join(f.tmp, 'fault.json'), { failRef: 'v1.3.0', failProfile: '.claude-second' });
  const r3 = await f.runInstall('v1.3.0');
  assert.equal(r3.outcome, 'rolled-back', JSON.stringify(r3));
  assert.ok(r3.places.every(p => p.actual === '1.2.0' && p.verified), 'both Claude profiles & Codex restored to 1.2.0');
  const pub3 = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pub3.number, 3, 'rollback must publish new publication N+1');
  assert.equal(pub3.isRollback, true);
  assert.equal(pub3.version, '1.2.0');
  assert.equal(pub3.ready, true);
  assert.equal(fs.lstatSync(v12ClaudeRole).mtimeMs, v12RoleMtimeBefore, 'previous release role file mtime must stay unchanged');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.claude, 'settings.json'), 'utf8')).customForeignKey, 'keep-me');
});

test('T4.7: Astra round-1 regression (#7): detached missing-tag error', async t => {
  const f = makeFakeEnv(t, 'mono-t4-r1-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));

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

test('MONO-1073: Terminal -> root login chain does not break workbench-install when lsof is unavailable', async t => {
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

test('MONO-1314: computePlaceSnapshotSha256 ignores Claude root .in_use dir and .orphaned_at file while catching real changes and nested names', t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1314-snap-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const place = path.join(tmp, '.claude');
  const plugin = path.join(place, 'plugins/cache/mono-marketplace/mono/1.0.0');
  fs.mkdirSync(path.join(plugin, 'skills/ship'), { recursive: true });
  fs.writeFileSync(path.join(plugin, 'VERSION'), '1.0.0\n');
  fs.writeFileSync(path.join(plugin, 'skills/ship/SKILL.md'), '# ship\n');
  atomicJson(path.join(place, 'plugins/known_marketplaces.json'), { 'mono-marketplace': { source: { source: 'github', repo: 'darkdepot/mono' } } });
  atomicJson(path.join(place, 'plugins/installed_plugins.json'), {
    version: 2,
    plugins: { 'mono@mono-marketplace': [{ scope: 'user', installPath: plugin, version: '1.0.0', gitCommitSha: 'a'.repeat(40) }] },
  });

  const snap = () => computePlaceSnapshotSha256(place, { kind: 'claude' });
  const base = snap();
  assert.equal(base.ok, true, base.reason);

  // Root .in_use directory and .orphaned_at regular file do not change the digest.
  fs.mkdirSync(path.join(plugin, '.in_use'), { recursive: true });
  fs.writeFileSync(path.join(plugin, '.in_use/12345'), 'pid');
  assert.equal(snap().sha256, base.sha256, '.in_use/<pid> in plugin root must be ignored');
  fs.writeFileSync(path.join(plugin, '.orphaned_at'), '1700000000000');
  assert.equal(snap().sha256, base.sha256, '.orphaned_at file in plugin root must be ignored');
  fs.rmSync(path.join(plugin, '.in_use'), { recursive: true, force: true });
  fs.rmSync(path.join(plugin, '.orphaned_at'), { force: true });
  assert.equal(snap().sha256, base.sha256);

  // Real file modification, addition, and deletion are still caught.
  fs.writeFileSync(path.join(plugin, 'VERSION'), '1.0.1\n');
  assert.notEqual(snap().sha256, base.sha256, 'modifying a real file must change sha256');
  fs.writeFileSync(path.join(plugin, 'VERSION'), '1.0.0\n');
  fs.writeFileSync(path.join(plugin, 'extra.txt'), 'extra');
  assert.notEqual(snap().sha256, base.sha256, 'adding a real file must change sha256');
  fs.rmSync(path.join(plugin, 'extra.txt'));
  fs.rmSync(path.join(plugin, 'skills/ship/SKILL.md'));
  assert.notEqual(snap().sha256, base.sha256, 'deleting a real file must change sha256');
  fs.writeFileSync(path.join(plugin, 'skills/ship/SKILL.md'), '# ship\n');
  assert.equal(snap().sha256, base.sha256);

  // Same names nested deeper than plugin root are still caught.
  fs.mkdirSync(path.join(plugin, 'skills/.in_use'), { recursive: true });
  fs.writeFileSync(path.join(plugin, 'skills/.in_use/12345'), 'pid');
  assert.notEqual(snap().sha256, base.sha256, 'nested .in_use must not be ignored');
  fs.rmSync(path.join(plugin, 'skills/.in_use'), { recursive: true, force: true });
  fs.writeFileSync(path.join(plugin, 'skills/.orphaned_at'), '1');
  assert.notEqual(snap().sha256, base.sha256, 'nested .orphaned_at must not be ignored');
  fs.rmSync(path.join(plugin, 'skills/.orphaned_at'));

  // Wrong entry types at root (file .in_use, dir .orphaned_at, symlinks) are still caught.
  fs.writeFileSync(path.join(plugin, '.in_use'), 'not-a-dir');
  assert.notEqual(snap().sha256, base.sha256, 'regular file .in_use at root must not be ignored');
  fs.rmSync(path.join(plugin, '.in_use'));
  fs.mkdirSync(path.join(plugin, '.orphaned_at'), { recursive: true });
  fs.writeFileSync(path.join(plugin, '.orphaned_at/x'), 'not-a-file');
  assert.notEqual(snap().sha256, base.sha256, 'directory .orphaned_at at root must not be ignored');
  fs.rmSync(path.join(plugin, '.orphaned_at'), { recursive: true, force: true });
  fs.symlinkSync('VERSION', path.join(plugin, '.orphaned_at'));
  assert.notEqual(snap().sha256, base.sha256, 'symlink .orphaned_at at root must not be ignored');
});

test('MONO-1403: rollback completes when linearTeam was renamed in product settings', async t => {
  const f = makeFakeEnv(t, 'mono-1403-rollback-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));
  const current = JSON.parse(fs.readFileSync(f.config, 'utf8'));
  atomicJson(f.config, { ...current, linearTeam: 'Renamed Team' });
  atomicJson(path.join(f.tmp, 'fault.json'), { failRef: 'v1.2.0', failProfile: '.claude-second' });
  const r2 = await f.runInstall('v1.2.0');
  assert.equal(r2.outcome, 'rolled-back', JSON.stringify(r2));
  const restored = JSON.parse(fs.readFileSync(path.join(f.root, 'workbench/ready.json'), 'utf8'));
  assert.equal(restored.version, '1.1.0');
});

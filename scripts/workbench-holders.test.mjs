import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  atomicJson,
  createLockFileAtomically,
  currentBootUuid,
  lockTreeDead,
  processGroupOf,
  processStart,
  readJson,
  withLock,
} from './runtime.mjs';
import { installPack } from './pack-install.mjs';
import {
  checkOperationEntryBan,
  closeOperation,
  createOperation,
  readOperation,
  readOperationById,
  recordRollbackIntent,
  updateOperation,
} from './workbench-operation.mjs';
import {
  claudeReadyDigest,
  operationPath,
  readPublication,
  readRegularFile,
} from './workbench-publication.mjs';
import {
  agentLabelFor,
  runAgentRecoveryStep,
  stageAgentBundle,
} from './workbench-agent.mjs';
import {
  assertDirectLaunchAllowed,
  assertSameGeneration,
  checkDirectLaunchAllowed,
  computeExpectedPlacesSha,
  findPackDirectoryHolders,
  findReviewRoundHolders,
  finishPostDecisionFinalization,
  hasInFlightReviewRound,
  inspectAttemptReviewRound,
  isAttemptClosed,
  isRecordedProcessLive,
  processReferencesFolders,
  recordOperationDecision,
  releaseBansInOrder,
  restoreReleasedBansOnMismatch,
  sanitizeHolder,
  verifyBeforeDecision,
} from './workbench-holders.mjs';
import { checkOwnerQaSession, prepareAgentLaunch, runCodexQa, runCodexQaPublication } from './agent-launch.mjs';
import { main as codeReviewMain, runReviewRound } from './code-review.mjs';
import { runReviewEvaluation } from './code-review-eval.mjs';
import { publishGptQa } from './qa-gpt-launch.mjs';
import { fixtureGitEnv, fixtureProduct, registryPath } from './fixtures/workbench.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const BOOT_A = '11111111-1111-4111-8111-111111111111';
const BOOT_B = '22222222-2222-4222-8222-222222222222';
const FREQ = 24_000_000n;
const makeClock = (sec, bootUuid = BOOT_A) => ({ ticks: (BigInt(sec) * FREQ).toString(), freq: FREQ.toString(), bootUuid });

function makeFakeInstallEnv(t, prefix = 'mono-t6-') {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const claude = path.join(home, '.claude');
  const depot = path.join(home, '.claude-depot');
  const codex = path.join(home, '.codex');
  const products = path.join(home, '.mono-agent-workflow/orchestrator');
  const root = path.join(products, 'mono-agent-workflow');
  const prodB = path.join(products, 'product-b');
  const product = path.join(home, 'Mono');
  const productB = path.join(home, 'ProductB');
  const repo = path.join(tmp, 'mono-repo');
  const binDir = path.join(tmp, 'bin');
  const config = path.join(product, '.agents/mono-workflow.config.json');
  const configB = path.join(productB, '.agents/mono-workflow.config.json');
  for (const dir of [claude, depot, codex, root, prodB, path.join(product, '.agents'), path.join(productB, '.agents'), repo, binDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  atomicJson(path.join(root, 'control.json'), { state: 'idle' });
  atomicJson(path.join(root, 'workers.json'), {});
  atomicJson(path.join(prodB, 'control.json'), { state: 'idle' });
  atomicJson(path.join(prodB, 'workers.json'), {});
  atomicJson(config, {
    projectName: 'Mono Agent Workflow',
    linearTeam: 'Mono',
    qa: { beforeMerge: false },
    models: {
      roles: {
        'worker-default': { model: 'sonnet', effort: 'high' },
        'code-review': { model: 'test-model', effort: 'high' },
        'code-review-checker': { model: 'sonnet', effort: 'high' },
      },
    },
  });
  atomicJson(configB, { projectName: 'Product B', linearTeam: 'ProdB', qa: { beforeMerge: false } });
  atomicJson(registryPath(root), [
    fixtureProduct(product, 'mono-agent-workflow', 0, 'Mono'),
    fixtureProduct(productB, 'product-b', 1, 'ProdB'),
  ]);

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
  for (const ver of ['1.1.0', '1.2.0']) {
    fs.writeFileSync(path.join(repo, 'VERSION'), `${ver}\n`);
    git('add', '.');
    git('commit', '-qm', ver);
    git('tag', `v${ver}`);
    const folder = path.join(tmp, 'rel-' + ver);
    fs.mkdirSync(folder);
    execFileSync('tar', ['-xf', '-', '-C', folder], {
      input: execFileSync('git', ['archive', `v${ver}`], { cwd: repo, env, maxBuffer: 32 * 1024 * 1024 }),
    });
    releases[`v${ver}`] = { folder, version: ver, sha: git('rev-parse', 'HEAD') };
  }
  atomicJson(path.join(tmp, 'releases.json'), releases);
  atomicJson(path.join(tmp, 'fault.json'), {});

  const fakeCli = `#!${process.execPath}
const fs=require('fs'),path=require('path');
const tmp=process.env.PACK_E2E,args=process.argv.slice(2),tool=path.basename(process.argv[1]);
const read=p=>JSON.parse(fs.readFileSync(p,'utf8')),write=(p,v)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,JSON.stringify(v))};
const profile=tool==='claude'?process.env.CLAUDE_CONFIG_DIR||path.join(process.env.HOME,'.claude'):process.env.CODEX_HOME;
const releases=read(path.join(tmp,'releases.json')),fault=read(path.join(tmp,'fault.json'));
const installed=()=>{if(tool==='claude')return read(path.join(profile,'plugins/installed_plugins.json')).plugins['mono@mono-marketplace'][0].installPath; const v=/ref = "([^"]+)"/.exec(fs.readFileSync(path.join(profile,'config.toml'),'utf8'))[1];return path.join(profile,'plugins/cache/mono-marketplace/mono',releases[v].version)};
if(args[0]==='-p'&&tool==='claude'){
  if(fault.freshFailAt&&fault.freshFailAt===profile){process.stderr.write('simulated fresh failure\\n');process.exit(1)}
  console.log(JSON.stringify({type:'system',subtype:'init',plugins:[{name:'mono',path:installed(),source:'mono@mono-marketplace'}],skills:['mono:ship']}));
  console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'OK'}));
  process.exit(0);
}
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

  let hostProcesses = () => [];
  let hostCwdOf = () => product;

  const setFault = obj => atomicJson(path.join(tmp, 'fault.json'), obj ?? {});

  const runInstall = (tag, extra = {}, hostOverrides = {}) => installPack({
    root,
    productsRoot: products,
    repo,
    config,
    tag,
    home,
    env,
    profiles: [depot],
    checkLiveClaudeAlive: false,
    temporaryAgent: false,
    readClock: () => makeClock(100),
    ...extra,
  }, {
    processes: () => hostProcesses(),
    cwdOf: pid => hostCwdOf(pid),
    restartWatcher: async () => {},
    ...hostOverrides,
  });

  return {
    tmp, home, claude, depot, codex, products, root, prodB, product, repo, config, releases, binDir, env,
    setFault,
    setHostProcesses: fn => { hostProcesses = fn; },
    setHostCwdOf: fn => { hostCwdOf = fn; },
    runInstall,
  };
}

test('T6.1: Probes 30, 31, 32 — Crash on both sides of every finalization step (forward & rollback), second product locked until release, role entry blocked in both profiles until readyAt', async t => {
  const f = makeFakeInstallEnv(t, 'mono-t6-p30-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));

  // Verify exact ban-release order & second-product lock + role-entry blocking at EVERY step of forward v1.2.0!
  const stepOrder = [];
  const observations = {};
  const r2 = await f.runInstall('v1.2.0', {
    onAfterDecision: async ({ op }) => {
      // Right after decision: outcome is recorded, NOT readyAt; Mono halt AND all product locks STILL stand!
      assert.equal(op.outcome, 'installed');
      assert.equal(op.readyAt, null);
      assert.equal(readJson(path.join(f.root, 'control.json')).halt, true, 'Mono halt must stand at decision');
      assert.equal(fs.existsSync(path.join(f.prodB, 'launch.lock')), true, 'Probe 31: prodB launch.lock must stand at decision');
      assert.equal(fs.existsSync(path.join(f.prodB, 'dispatch.lock')), true, 'Probe 31: prodB dispatch.lock must stand at decision');
      // Probe 31: second product start & resume refused by its locks!
      await assert.rejects(() => withLock(path.join(f.prodB, 'dispatch.lock'), async () => {}), /operation locked/u);
      await assert.rejects(() => withLock(path.join(f.prodB, 'launch.lock'), async () => {}), /operation locked/u);
      // Probe 32: role entry blocked before readyAt!
      assert.equal(checkOperationEntryBan(f.root, { home: f.home, currentBootUuid: BOOT_A }).blocked, true);
    },
    onBeforeBanStep: async ({ step }) => {
      stepOrder.push(step);
      if (step === 'release-mono-halt') {
        // Product locks MUST still stand when Mono halt is released!
        assert.equal(fs.existsSync(path.join(f.prodB, 'launch.lock')), true);
        assert.equal(fs.existsSync(path.join(f.prodB, 'dispatch.lock')), true);
      }
      if (step === 'write-readyAt') {
        // Before readyAt: all product locks released (second product can work!), but role entry STILL blocked!
        assert.equal(fs.existsSync(path.join(f.prodB, 'launch.lock')), false);
        assert.equal(fs.existsSync(path.join(f.prodB, 'dispatch.lock')), false);
        assert.equal(checkOperationEntryBan(f.root, { home: f.home, currentBootUuid: BOOT_A }).blocked, true);
        // Progress outcome MUST still be empty before readyAt (0.75.1 role-entry guard)!
        const prog = readJson(path.join(f.root, 'landing/install/v1.2.0.progress.json'));
        assert.equal(prog.outcome, undefined, 'Probe 32: progress.outcome must stay empty until after readyAt');
      }
    },
    onAfterBanStep: async ({ step }) => {
      if (step === 'release-lock:product-b/dispatch.lock') {
        // Second product can now acquire BOTH dispatch.lock and launch.lock and read verified v1.2.0!
        await withLock(path.join(f.prodB, 'dispatch.lock'), async () => {
          await withLock(path.join(f.prodB, 'launch.lock'), async () => {
            observations.prodBReadyVersion = readJson(path.join(f.root, 'workbench/ready.json')).version;
          });
        });
      }
      if (step === 'write-readyAt') {
        observations.entryAfterReadyAt = checkOperationEntryBan(f.root, { home: f.home, currentBootUuid: BOOT_A });
      }
    },
  });
  assert.equal(r2.outcome, 'installed', JSON.stringify(r2));
  assert.equal(observations.prodBReadyVersion, '1.2.0', 'Probe 31: second product reads verified places equal to decision');
  assert.equal(observations.entryAfterReadyAt.blocked, false, 'Probe 32: role entry opens immediately after readyAt');
  // Verify exact order: release-mono-halt FIRST, then per product launch.lock BEFORE dispatch.lock, then write-readyAt, then write-progress-outcome!
  assert.equal(stepOrder[0], 'release-mono-halt');
  const prodBLaunchIdx = stepOrder.indexOf('release-lock:product-b/launch.lock');
  const prodBDispatchIdx = stepOrder.indexOf('release-lock:product-b/dispatch.lock');
  const monoLaunchIdx = stepOrder.indexOf('release-lock:mono-agent-workflow/launch.lock');
  const monoDispatchIdx = stepOrder.indexOf('release-lock:mono-agent-workflow/dispatch.lock');
  const readyIdx = stepOrder.indexOf('write-readyAt');
  const outcomeIdx = stepOrder.indexOf('write-progress-outcome');
  assert.ok(prodBLaunchIdx > 0 && prodBLaunchIdx < prodBDispatchIdx, 'product-b launch.lock before dispatch.lock: ' + JSON.stringify(stepOrder));
  assert.ok(monoLaunchIdx > 0 && monoLaunchIdx < monoDispatchIdx, 'mono launch.lock before dispatch.lock: ' + JSON.stringify(stepOrder));
  assert.ok(Math.max(prodBDispatchIdx, monoDispatchIdx) < readyIdx && readyIdx < outcomeIdx, 'readyAt after last lock, outcome after readyAt: ' + JSON.stringify(stepOrder));

  // Probe 30: Crash AFTER decision at EVERY intermediate step (before first release, after Mono halt,
  // after prodB launch.lock, after all locks before readyAt) -> Agent finishes remaining steps ONLY
  // with ZERO replacement commands and ZERO repeat Deploy!
  const crashPoints = [
    { label: 'before-first-release', released: { monoControl: false, locks: {} } },
    { label: 'after-mono-halt', released: { monoControl: true, locks: {} } },
    { label: 'after-partial-locks', released: { monoControl: true, locks: { [path.join(f.prodB, 'launch.lock')]: true } } },
    { label: 'between-last-lock-and-readyAt', released: {
      monoControl: true,
      locks: {
        [path.join(f.prodB, 'launch.lock')]: true,
        [path.join(f.prodB, 'dispatch.lock')]: true,
        [path.join(f.root, 'launch.lock')]: true,
        [path.join(f.root, 'dispatch.lock')]: true,
      },
    } },
  ];
  const placesSnap = computeExpectedPlacesSha([
    { kind: 'claude', place: f.claude },
    { kind: 'claude', place: f.depot },
    { kind: 'codex', place: f.codex },
  ]);
  assert.equal(placesSnap.ok, true);
  const readySha = claudeReadyDigest(readRegularFile(path.join(f.root, 'workbench/ready.json')));

  for (const [idx, cp] of crashPoints.entries()) {
    const opId = `op-crash-${idx}`;
    const op = createOperation(f.root, {
      id: opId, tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
      publicationNumber: 2, productsRoot: f.products, bootUuid: BOOT_A, home: f.home,
      installer: { pid: 999100 + idx, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999100 + idx },
      previousControl: { [f.root]: { state: 'idle' } },
    }).operation;
    // Prepare publication.json with ready: false & progress.json with no outcome (exact pre-readyAt crash state).
    const pubFile = path.join(f.root, 'workbench/publication.json');
    const pubObj = readJson(pubFile);
    atomicJson(pubFile, { ...pubObj, ready: false, readyAt: null });
    const progFile = path.join(f.root, 'landing/install/v1.2.0.progress.json');
    const progObj = readJson(progFile);
    delete progObj.outcome;
    progObj.operationId = opId;
    progObj.pauseActive = !cp.released.monoControl;
    atomicJson(progFile, progObj);
    // Stand remaining locks as dead installer's locks (Probe 31: dead holder STILL blocks second product!).
    const lockSpecs = [
      { file: path.join(f.prodB, 'launch.lock'), kind: 'launch.lock', product: 'product-b', lockId: `pb-l-${idx}` },
      { file: path.join(f.prodB, 'dispatch.lock'), kind: 'dispatch.lock', product: 'product-b', lockId: `pb-d-${idx}` },
      { file: path.join(f.root, 'launch.lock'), kind: 'launch.lock', product: 'mono-agent-workflow', lockId: `mn-l-${idx}` },
      { file: path.join(f.root, 'dispatch.lock'), kind: 'dispatch.lock', product: 'mono-agent-workflow', lockId: `mn-d-${idx}` },
    ];
    for (const ls of lockSpecs) {
      if (cp.released.locks[ls.file]) { fs.rmSync(ls.file, { force: true }); continue; }
      atomicJson(ls.file, {
        pid: 999100 + idx, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999100 + idx,
        lockId: ls.lockId, operationId: opId, bootUuid: BOOT_A,
      });
    }
    atomicJson(path.join(f.root, 'control.json'), cp.released.monoControl ? { state: 'idle' } : { state: 'idle', halt: true, operationId: opId });
    updateOperation(f.root, opId, d => {
      d.outcome = 'installed';
      d.phase = 'ready';
      d.holdU3 = true;
      d.locksTaken = true;
      d.launchesClosed = true;
      d.releasedBans = cp.released;
      d.decision = {
        outcome: 'installed', operationId: opId, publicationNumber: 2, attempt: 0,
        verifiedPlacesSha256: placesSnap.placesSha256, verifiedReadySha256: readySha,
        publicationSha256: null, progressSha256: null,
        bans: { monoControl: { file: path.join(f.root, 'control.json'), operationId: opId }, locks: lockSpecs },
      };
    });

    // Dead standing locks MUST block prodB withLock!
    if (!cp.released.locks[path.join(f.prodB, 'dispatch.lock')]) {
      await assert.rejects(() => withLock(path.join(f.prodB, 'dispatch.lock'), async () => {}), /operation locked/u,
        `${cp.label}: dead standing lock must block second product`);
    }

    const staged = stageAgentBundle({
      root: f.root, opId, sourcePackRoot: REPO_ROOT,
      context: { root: f.root, productsRoot: f.products, home: f.home, profiles: [{ name: 'claude', dir: f.claude }] },
    });
    const res = await runAgentRecoveryStep({
      root: f.root, opId, pubNumber: 2, opDir: staged.opDir, bundleSha256: staged.bundleSha256,
      label: agentLabelFor(f.root, 2, opId),
      readClock: () => makeClock(200 + idx),
      isLockTreeDead: () => true,
      launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
    });
    assert.equal(res.mode, 'collect', `${cp.label}: agent must finish finalization cleanly: ` + JSON.stringify(res));
    assert.equal(res.collected, true, `${cp.label}: op with 0 waiting chats closes cleanly`);
    assert.equal(readJson(path.join(f.root, 'control.json')).halt ?? false, false, `${cp.label}: halt released`);
    for (const ls of lockSpecs) {
      assert.equal(fs.existsSync(ls.file), false, `${cp.label}: ${ls.file} released`);
    }
    assert.equal(readJson(pubFile).ready, true, `${cp.label}: readyAt finalized`);
    assert.equal(readJson(progFile).outcome, 'installed', `${cp.label}: progress.outcome written after readyAt`);
  }
});

test('T6.2: Probes 33, 34, 35, 36 — Lost/foreign lock, generation change, pre/post-decision tamper (standing bans preserved, released bans restored first, pause-restore-failed), and owner control.json preservation', async t => {
  const f = makeFakeInstallEnv(t, 'mono-t6-p34-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));

  // Probe 34a: Lock removed before decision -> final check detects lost lock, rechecks holders, re-acquires, restarts & succeeds!
  let removedOnce = false;
  let finalPasses = 0;
  const r34a = await f.runInstall('v1.2.0', {
    onBeforeFinalCheck: async ({ locks, pass }) => {
      finalPasses = pass + 1;
      if (!removedOnce) {
        removedOnce = true;
        const pbLaunch = locks.find(l => l.product === 'product-b' && l.kind === 'launch.lock');
        fs.unlinkSync(pbLaunch.file);
      }
    },
  });
  assert.equal(r34a.outcome, 'installed', JSON.stringify(r34a));
  assert.ok(finalPasses >= 2, 'Probe 34a: lost lock must force re-lock and restart final verification');

  // Probe 34b: Foreign product grabs lock IMMEDIATELY AFTER our release -> releaseBansInOrder does NOT touch it and succeeds!
  const r34b = await f.runInstall('v1.2.0', {
    onAfterBanStep: async ({ step, file }) => {
      if (step === 'release-lock:product-b/launch.lock') {
        atomicJson(file, { pid: 77777, procStart: 'T77', processGroup: 77777, lockId: 'foreign-pb-lock', createdAt: new Date().toISOString() });
      }
    },
  });
  assert.equal(r34b.outcome, 'installed', JSON.stringify(r34b));
  assert.equal(readJson(path.join(f.prodB, 'launch.lock')).lockId, 'foreign-pb-lock', 'Probe 34b: foreign lock acquired after release must never be touched');
  fs.unlinkSync(path.join(f.prodB, 'launch.lock'));

  // Probe 35: Stale writer wakes up after generation change (different opId / pubNumber / attempt / installLockId) ->
  // releases NOTHING and writes NOTHING!
  const genOp = createOperation(f.root, {
    id: 'op-gen-current', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: 5, productsRoot: f.products, bootUuid: BOOT_A, home: f.home,
    installer: { pid: process.pid, procStart: processStart(process.pid), processGroup: processGroupOf(process.pid) },
  }).operation;
  const realInstallLock = path.join(f.products, 'pack-install.lock');
  atomicJson(realInstallLock, { pid: process.pid, lockId: 'current-install-lock', operationId: genOp.id });
  atomicJson(path.join(f.root, 'control.json'), { state: 'idle', halt: true, operationId: genOp.id });
  const pbLock = path.join(f.prodB, 'launch.lock');
  atomicJson(pbLock, { pid: process.pid, lockId: 'keep-pb-lock', operationId: genOp.id });

  // Stale opId / stale pubNumber / stale attempt / stale installLockId ALL refuse without touching control.json or pbLock!
  for (const staleArgs of [
    { opId: 'op-gen-old', expectedPubNumber: 5, expectedAttempt: 0, expectedInstallLockId: 'current-install-lock' },
    { opId: genOp.id, expectedPubNumber: 4, expectedAttempt: 0, expectedInstallLockId: 'current-install-lock' },
    { opId: genOp.id, expectedPubNumber: 5, expectedAttempt: 1, expectedInstallLockId: 'current-install-lock' },
    { opId: genOp.id, expectedPubNumber: 5, expectedAttempt: 0, expectedInstallLockId: 'old-install-lock' },
  ]) {
    const staleRel = await releaseBansInOrder({
      root: f.root,
      ...staleArgs,
      installLock: realInstallLock,
      controlFile: path.join(f.root, 'control.json'),
      savedControl: { state: 'idle' },
      locksToRelease: [{ file: pbLock, kind: 'launch.lock', product: 'product-b', lockId: 'keep-pb-lock' }],
    });
    assert.equal(staleRel.ok, false);
    assert.equal(staleRel.generationChanged, true, 'Probe 35: stale generation must abort');
  }
  assert.equal(readJson(path.join(f.root, 'control.json')).halt, true, 'Probe 35: stale writer must not release halt');
  assert.equal(readJson(pbLock).lockId, 'keep-pb-lock', 'Probe 35: stale writer must not release product lock');

  // Owner-edited control.json during op -> releaseBansInOrder MUST NOT clobber it!
  atomicJson(path.join(f.root, 'control.json'), { state: 'draining', halt: true, ownerNote: 'do-not-overwrite' });
  const modRel = await releaseBansInOrder({
    root: f.root,
    opId: genOp.id,
    expectedPubNumber: 5,
    expectedAttempt: 0,
    installLock: realInstallLock,
    expectedInstallLockId: 'current-install-lock',
    controlFile: path.join(f.root, 'control.json'),
    savedControl: { state: 'idle' },
    expectedPausedControl: { state: 'idle', halt: true, operationId: genOp.id },
    locksToRelease: [{ file: pbLock, kind: 'launch.lock', product: 'product-b', lockId: 'keep-pb-lock' }],
  });
  assert.equal(modRel.ok, false);
  assert.equal(modRel.controlModified, true);
  assert.equal(readJson(path.join(f.root, 'control.json')).ownerNote, 'do-not-overwrite', 'owner edit to control.json must never be clobbered');
  fs.unlinkSync(realInstallLock);
  fs.unlinkSync(pbLock);
  atomicJson(path.join(f.root, 'control.json'), { state: 'idle' });
  closeOperation(f.root, genOp.id, { outcome: 'not-installed', collected: false, removeActiveFile: true });

  // Probe 36a: Place tampered BEFORE decision (forward) -> no outcome written, bans stay standing, triggers rollback cleanly!
  let tamperedOnce = false;
  const r36a = await f.runInstall('v1.1.0', {
    verifyFinalPlace: (dir, spec) => {
      if (!tamperedOnce && dir === f.claude) {
        tamperedOnce = true;
        return { ok: false, sha256: '0'.repeat(64), reason: 'simulated pre-decision tamper' };
      }
      return { ok: true, sha256: spec.sha256 };
    },
  });
  assert.equal(r36a.outcome, 'rolled-back', 'Probe 36a: pre-decision mismatch forward must trigger rollback: ' + JSON.stringify(r36a));

  // Probe 36b: Mismatch AFTER partial ban releases -> standing bans NOT released, released bans restored FIRST;
  // when a live foreign holder occupies a released lock -> «паузу вернуть не удалось»!
  const opP36 = createOperation(f.root, {
    id: 'op-p36-partial', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: 6, productsRoot: f.products, bootUuid: BOOT_A, home: f.home,
    installer: { pid: 999200, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999200 },
    previousControl: { [f.root]: { state: 'idle' } },
  }).operation;
  // Mono halt & prodB launch.lock were released; prodB dispatch.lock & mono locks STILL stand!
  atomicJson(path.join(f.root, 'control.json'), { state: 'idle' });
  const pbLaunch = path.join(f.prodB, 'launch.lock');
  const pbDispatch = path.join(f.prodB, 'dispatch.lock');
  atomicJson(pbDispatch, { pid: 999200, procStart: 'Mon Jan  1 00:00:00 2026', processGroup: 999200, lockId: 'stand-d', operationId: opP36.id });
  const partialLocks = [
    { file: pbLaunch, kind: 'launch.lock', product: 'product-b', lockId: 'rel-l' },
    { file: pbDispatch, kind: 'dispatch.lock', product: 'product-b', lockId: 'stand-d' },
  ];
  updateOperation(f.root, opP36.id, d => {
    d.outcome = 'installed';
    d.phase = 'ready';
    d.releasedBans = { monoControl: true, locks: { [pbLaunch]: true } };
    d.decision = {
      outcome: 'installed', operationId: opP36.id, publicationNumber: 6, attempt: 0,
      verifiedPlacesSha256: { [f.claude]: { kind: 'claude', sha256: 'f'.repeat(64) } }, // guaranteed mismatch!
      verifiedReadySha256: null,
      bans: { monoControl: { file: path.join(f.root, 'control.json'), operationId: opP36.id }, locks: partialLocks },
    };
  });
  // Case 1: released lock is free -> MUST restore released launch.lock & Mono halt FIRST, keep standing dispatch.lock!
  const finRestoreOk = await finishPostDecisionFinalization({
    root: f.root, opId: opP36.id, home: f.home, isLockTreeDead: () => true,
    checkHolders: () => [],
  });
  assert.equal(finRestoreOk.ok, false);
  assert.equal(finRestoreOk.mismatch, true);
  assert.equal(finRestoreOk.bansRestored, true, 'Probe 36b: released bans must be restored first on post-decision mismatch');
  assert.equal(readJson(path.join(f.root, 'control.json')).halt, true, 'Probe 36b: Mono halt restored');
  assert.equal(fs.existsSync(pbLaunch), true, 'Probe 36b: released prodB launch.lock restored');
  assert.equal(fs.existsSync(pbDispatch), true, 'Probe 36b: standing prodB dispatch.lock kept');
  assert.equal(readOperation(f.root).bansRestored, true);

  // Case 2: released lock is now held by a LIVE foreign process -> «паузу вернуть не удалось»!
  fs.unlinkSync(pbLaunch);
  atomicJson(pbLaunch, { pid: process.pid, procStart: processStart(process.pid), processGroup: processGroupOf(process.pid), lockId: 'live-foreign' });
  atomicJson(path.join(f.root, 'control.json'), { state: 'idle' });
  updateOperation(f.root, opP36.id, d => { d.releasedBans = { monoControl: true, locks: { [pbLaunch]: true } }; });
  const finRestoreFail = await finishPostDecisionFinalization({
    root: f.root, opId: opP36.id, home: f.home,
    isLockTreeDead: holder => holder?.pid !== process.pid,
  });
  assert.equal(finRestoreFail.ok, false);
  assert.equal(finRestoreFail.pauseRestoreFailed, true);
  assert.match(finRestoreFail.reason, /паузу вернуть не удалось/u, 'Probe 36b: live holder blocking ban restore must return pause-restore-failed');
  assert.equal(readJson(pbLaunch).lockId, 'live-foreign', 'live foreign lock must never be deleted');
  fs.unlinkSync(pbLaunch);
  fs.unlinkSync(pbDispatch);
  atomicJson(path.join(f.root, 'control.json'), { state: 'idle' });
  closeOperation(f.root, opP36.id, { outcome: 'pause-restore-failed', collected: false, removeActiveFile: true });
});

test('T6.3: Probes 37, 37а, 37б, 37д, 37е — M3 review rounds without live worker, M2 pack-dir paths (relative, symlink, -e, --mcp-config), strict PID+start exemptions & descendant/group model anti-hiding', async t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-t6-m23-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const productsRoot = path.join(tmp, 'orchestrator');
  const monoRoot = path.join(productsRoot, 'mono-agent-workflow');
  const prodB = path.join(productsRoot, 'product-b');
  const replacedPack = path.join(tmp, 'cache/mono/1.1.0');
  const otherPack = path.join(tmp, 'other-copy/mono/1.1.0');
  const linkToPack = path.join(tmp, 'symlink-to-pack');
  for (const d of [monoRoot, prodB, path.join(replacedPack, 'scripts'), path.join(otherPack, 'scripts')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.symlinkSync(replacedPack, linkToPack);

  // --- Probe 37а (M3): Worker is DEAD/ABSENT, review round still running ---
  const attDir = path.join(prodB, 'consumed/PRODB-1-a1');
  const dispDir = path.join(prodB, 'dispatch/PRODB-1-a1');
  const otherAttDir = path.join(prodB, 'consumed/PRODB-2-a1');
  const otherDispDir = path.join(prodB, 'dispatch/PRODB-2-a1');
  fs.mkdirSync(path.join(attDir, 'collections'), { recursive: true });
  fs.mkdirSync(dispDir, { recursive: true });
  fs.mkdirSync(path.join(otherAttDir, 'collections'), { recursive: true });
  fs.mkdirSync(otherDispDir, { recursive: true });
  atomicJson(path.join(prodB, 'workers.json'), {}); // worker already exited/removed!
  atomicJson(path.join(dispDir, 'pins.json'), { packRoot: replacedPack });
  atomicJson(path.join(otherDispDir, 'pins.json'), { packRoot: otherPack });

  // Unrelated packRoot attempt with active round -> MUST NOT hold!
  atomicJson(path.join(otherAttDir, 'collection-running.json'), {
    owner: { pid: 55001, procStart: 'T55', processGroup: 55001 },
    gate: { pid: 55002, procStart: 'T55', processGroup: 55002 },
  });
  const liveSet = new Set([55001, 55002]);
  const deadCheck = id => !liveSet.has(id?.pid);
  assert.equal(
    findReviewRoundHolders({ productsRoot, replacedFolders: [replacedPack], isLockTreeDead: deadCheck }).length,
    0,
    '37а: active round pinned to a different packRoot must NOT hold',
  );

  // Case 1: owner + gate live in collection-running.json
  liveSet.add(61001); liveSet.add(61002);
  atomicJson(path.join(attDir, 'collection-running.json'), {
    owner: { pid: 61001, procStart: 'T61', processGroup: 61001 },
    gate: { pid: 61002, procStart: 'T61', processGroup: 61002 },
  });
  let m3 = findReviewRoundHolders({ productsRoot, replacedFolders: [replacedPack], isLockTreeDead: deadCheck });
  assert.equal(m3.length, 2, '37а: owner + gate live must both be detected');
  assert.equal(hasInFlightReviewRound(prodB, 'PRODB-1-a1', { isLockTreeDead: deadCheck }), true);

  // Case 2: owner: null, ONLY gate live in collection-running.json
  atomicJson(path.join(attDir, 'collection-running.json'), {
    owner: null,
    gate: { pid: 61002, procStart: 'T61', processGroup: 61002 },
  });
  m3 = findReviewRoundHolders({ productsRoot, replacedFolders: [replacedPack], isLockTreeDead: deadCheck });
  assert.equal(m3.length, 1);
  assert.equal(m3[0].pid, 61002);
  assert.equal(m3[0].program, 'gate');

  // Case 3: collection-running.json gone, ONLY reviewer live in collections/*.json (claude & codex separately!)
  fs.unlinkSync(path.join(attDir, 'collection-running.json'));
  liveSet.delete(61001); liveSet.delete(61002);
  liveSet.add(61003); liveSet.add(61004);
  atomicJson(path.join(attDir, 'collections/col-1.json'), {
    collectionId: 'col-1',
    gate: { pid: 61002, procStart: 'T61', processGroup: 61002 },
    reviewers: [
      { pid: 61003, procStart: 'T63', group: 61003, engine: 'claude' },
      { pid: 61004, procStart: 'T64', group: 61004, engine: 'codex' },
    ],
  });
  m3 = findReviewRoundHolders({ productsRoot, replacedFolders: [replacedPack], isLockTreeDead: deadCheck });
  assert.equal(m3.length, 2, '37а: surviving claude and codex reviewers must both hold even after gate & worker died');
  assert.deepEqual(m3.map(h => h.program).sort(), ['claude', 'codex']);
  // Clear M3 active round for exemption tests below:
  liveSet.delete(61003); liveSet.delete(61004);

  // --- Probe 37б (M2): Direct launch path detection ---
  const m2Rows = [
    // 1. Absolute path
    { pid: 70001, ppid: 1, group: 70001, procStart: 'T1', state: 'S', argv: ['node', path.join(replacedPack, 'scripts/gate.mjs'), '--secret-token=TOPSECRET'] },
    // 2. Relative path from cwd
    { pid: 70002, ppid: 1, group: 70002, procStart: 'T2', state: 'S', argv: ['node', './scripts/gate.mjs'] },
    // 3. Symlink to pack folder
    { pid: 70003, ppid: 1, group: 70003, procStart: 'T3', state: 'S', argv: ['node', path.join(linkToPack, 'scripts/gate.mjs')] },
    // 4. Inside -e inline code
    { pid: 70004, ppid: 1, group: 70004, procStart: 'T4', state: 'S', argv: ['node', '-e', `import('${replacedPack}/scripts/code-review.mjs')`] },
    // 5. Inside --mcp-config JSON
    { pid: 70005, ppid: 1, group: 70005, procStart: 'T5', state: 'S', argv: ['claude', '--mcp-config', JSON.stringify({ mcpServers: { s: { args: [path.join(linkToPack, 'scripts/scout-code-tools.mjs')] } } })] },
    // 6. Unrelated pack copy -> MUST NOT become a holder!
    { pid: 70006, ppid: 1, group: 70006, procStart: 'T6', state: 'S', argv: ['node', path.join(otherPack, 'scripts/gate.mjs')] },
    // 7. Probe 37е: surviving claude whose direct launcher died and has NO pack path in argv/cwd -> NOT seen by M2
    { pid: 70007, ppid: 1, group: 70007, procStart: 'T7', state: 'S', argv: ['claude', '-p', '--model', 'sonnet'] },
  ];
  const cwdMap = {
    70001: tmp,
    70002: replacedPack,
    70003: tmp,
    70004: tmp,
    70005: tmp,
    70006: otherPack,
    70007: tmp,
  };
  const m2 = findPackDirectoryHolders({
    replacedFolders: [replacedPack],
    productsRoot,
    monoRoot,
    processes: () => m2Rows,
    cwdOf: pid => cwdMap[pid],
    isLockTreeDead: deadCheck,
  });
  assert.deepEqual(m2.map(h => h.pid).sort((a, b) => a - b), [70001, 70002, 70003, 70004, 70005],
    '37б: full, relative, symlink, -e, and --mcp-config must all match; unrelated copy & 37е must not');
  // Verify sanitized output NEVER leaks full command line / secrets!
  assert.equal(JSON.stringify(m2).includes('TOPSECRET'), false, 'holder list must NEVER contain raw command line');
  assert.equal(Object.hasOwn(m2[0], 'argv'), false);

  // --- Probe 37д: All 4 strict PID+start exemptions + descendant/group model anti-hiding ---
  const opDir = path.join(monoRoot, 'workbench/op/op-37d');
  fs.mkdirSync(opDir, { recursive: true });
  const installLock = path.join(productsRoot, 'pack-install.lock');
  atomicJson(installLock, { pid: 80001, procStart: 'TI', processGroup: 80001, lockId: 'inst-lock-1', operationId: 'op-37d' });
  atomicJson(path.join(opDir, 'ready-mark.json'), { opId: 'op-37d', pid: 80002, procStart: 'TA' });
  atomicJson(path.join(prodB, 'watcher.json'), { pid: 80003, procStart: 'TW' });
  atomicJson(path.join(attDir, 'collector.json'), { pid: 80004, procStart: 'TC', packRoot: replacedPack });
  const fakeOp = {
    id: 'op-37d',
    installer: { pid: 80001, procStart: 'TI', processGroup: 80001 },
    agent: { pid: 80002, procStart: 'TA', opDir },
  };
  const idleExRows = [
    { pid: 80001, ppid: 1, group: 80001, procStart: 'TI', state: 'S', argv: ['node', path.join(replacedPack, 'scripts/pack-install.mjs')] },
    { pid: 80002, ppid: 1, group: 80002, procStart: 'TA', state: 'S', argv: ['node', path.join(replacedPack, 'scripts/workbench-agent.mjs')] },
    { pid: 80003, ppid: 1, group: 80003, procStart: 'TW', state: 'S', argv: ['node', path.join(replacedPack, 'scripts/orchestrator/watch-workers.mjs')] },
    { pid: 80004, ppid: 1, group: 80004, procStart: 'TC', state: 'S', argv: ['node', path.join(replacedPack, 'scripts/orchestrator/collector.mjs')] },
  ];
  // Idle without models -> ZERO holders!
  assert.deepEqual(
    findPackDirectoryHolders({
      replacedFolders: [replacedPack], productsRoot, monoRoot, op: fakeOp, installLock,
      processes: () => idleExRows, cwdOf: () => tmp, isLockTreeDead: deadCheck,
    }),
    [],
    '37д: all 4 exempted processes without models must not block',
  );

  // EACH exempted process with a live claude/codex descendant OR group peer (NO pack path in its argv!) -> MUST be caught!
  for (const [idx, exPid] of [80001, 80002, 80003, 80004].entries()) {
    const byChild = findPackDirectoryHolders({
      replacedFolders: [replacedPack], productsRoot, monoRoot, op: fakeOp, installLock,
      processes: () => [
        ...idleExRows,
        { pid: 81000 + idx, ppid: exPid, group: 81000 + idx, procStart: 'TM', state: 'S', argv: ['claude', '-p'] },
      ],
      cwdOf: () => tmp, isLockTreeDead: deadCheck,
    });
    assert.ok(byChild.some(h => h.pid === 81000 + idx && h.program === 'claude'),
      `37д: claude descendant of exempted PID ${exPid} must be caught even without pack path`);

    const byGroup = findPackDirectoryHolders({
      replacedFolders: [replacedPack], productsRoot, monoRoot, op: fakeOp, installLock,
      processes: () => [
        ...idleExRows,
        { pid: 82000 + idx, ppid: 1, group: exPid, procStart: 'TG', state: 'S', argv: ['codex', 'exec'] },
      ],
      cwdOf: () => tmp, isLockTreeDead: deadCheck,
    });
    assert.ok(byGroup.some(h => h.pid === 82000 + idx && h.program === 'codex'),
      `37д: codex in process group of exempted PID ${exPid} must be caught even without pack path`);
  }

  // Foreign process with same script name (`watch-workers.mjs` or `collector.mjs`) or mismatched procStart -> NOT exempted!
  const impostors = findPackDirectoryHolders({
    replacedFolders: [replacedPack], productsRoot, monoRoot, op: fakeOp, installLock,
    processes: () => [
      // Same PID 80003 as watcher.json, DIFFERENT procStart (PID reused!)
      { pid: 80003, ppid: 1, group: 80003, procStart: 'REUSED', state: 'S', argv: ['node', path.join(replacedPack, 'scripts/orchestrator/watch-workers.mjs')] },
      // Different PID running collector.mjs
      { pid: 89999, ppid: 1, group: 89999, procStart: 'TF', state: 'S', argv: ['node', path.join(replacedPack, 'scripts/orchestrator/collector.mjs')] },
    ],
    cwdOf: () => tmp, isLockTreeDead: deadCheck,
  });
  assert.deepEqual(impostors.map(h => h.pid).sort((a, b) => a - b), [80003, 89999],
    '37д: reused PID with wrong procStart and foreign process with same script name must NOT be exempted');

  // Collector whose attempt starts an active review round IMMEDIATELY loses exemption!
  liveSet.add(61003);
  const activeCol = findPackDirectoryHolders({
    replacedFolders: [replacedPack], productsRoot, monoRoot, op: fakeOp, installLock,
    processes: () => [idleExRows[3]],
    cwdOf: () => tmp, isLockTreeDead: deadCheck,
  });
  assert.equal(activeCol.length, 1);
  assert.equal(activeCol[0].pid, 80004, '37д: collector loses exemption immediately when M3 round is active');
});

test('T6.4: Probe 37в — Holder on final verification (forward waits with «ждёт держателя», agent does NOT roll back, completes after departure; rollback stops with rollback-incomplete keeping bans)', async t => {
  const f = makeFakeInstallEnv(t, 'mono-t6-p37v-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));

  // Forward: holder (live Codex opened after last replacement!) appears RIGHT BEFORE final verification!
  let holderPresent = false;
  let observedWaitingOp = null;
  let agentDecisionDuringWait = null;
  const rFwd = await f.runInstall('v1.2.0', {
    holderWaitPollMs: 25,
    holderWaitMaxPolls: 40,
    onBeforeFinalCheck: async ({ pass }) => {
      if (pass === 0) {
        holderPresent = true;
        f.setHostProcesses(() => [{ pid: 94001, ppid: 1, group: 94001, procStart: 'TCODEX', command: 'codex', state: 'S' }]);
      }
    },
    onWaitingForHolder: async ({ poll }) => {
      if (poll === 0) {
        observedWaitingOp = readOperation(f.root);
        // Verify temporary agent does NOT consider waitingForHolder an expired step (even if clock jumped +9999 s)!
        const staged = stageAgentBundle({ root: f.root, opId: observedWaitingOp.id, sourcePackRoot: REPO_ROOT });
        agentDecisionDuringWait = await runAgentRecoveryStep({
          root: f.root,
          opId: observedWaitingOp.id,
          pubNumber: observedWaitingOp.publicationNumber ?? 2,
          opDir: staged.opDir,
          bundleSha256: staged.bundleSha256,
          readClock: () => makeClock(9999),
          isLockTreeDead: () => false, // installer is alive and waiting!
        });
      }
      if (poll === 2) {
        holderPresent = false;
        f.setHostProcesses(() => []);
      }
    },
  });
  assert.equal(rFwd.outcome, 'installed', '37в forward: must finish without repeat Deploy after holder leaves: ' + JSON.stringify(rFwd));
  assert.equal(observedWaitingOp.waitingForHolder, true);
  assert.equal(observedWaitingOp.holderWaitReason, 'ждёт держателя');
  assert.equal(observedWaitingOp.outcome, null, '37в forward: no outcome while holder present');
  assert.equal(observedWaitingOp.rollbackIntent, null, '37в forward: no rollbackIntent when holder appears on final check');
  assert.equal(observedWaitingOp.stepDeadline, null, '37в forward: stepDeadline cleared while waiting for holder');
  assert.ok(observedWaitingOp.holders.some(h => h.pid === 94001), '37в forward: holder named in list');
  assert.equal(agentDecisionDuringWait.mode, 'monitor', '37в forward: agent must stay in monitor and NOT start rollback while waiting for holder');

  // Rollback: holder appears RIGHT BEFORE rollback final verification -> rollback-incomplete, bans stay standing!
  // Currently at v1.2.0: attempt downgrade to v1.1.0 failing on .claude-depot so rollback to v1.2.0 hits final check!
  f.setFault({ failRef: 'v1.1.0', failProfile: '.claude-depot' });
  const rRb = await f.runInstall('v1.1.0', {
    onBeforeFinalCheck: async ({ outcome }) => {
      if (outcome === 'rolled-back') {
        f.setHostProcesses(() => [{ pid: 94002, ppid: 1, group: 94002, procStart: 'TCODEX2', command: 'codex', state: 'S' }]);
      }
    },
  });
  f.setFault({});
  assert.equal(rRb.outcome, 'rollback-incomplete', '37в rollback: holder on final check must yield rollback-incomplete: ' + JSON.stringify(rRb));
  assert.match(rRb.reason, /возврат не завершён/u);
  assert.equal(readJson(path.join(f.root, 'control.json')).halt, true, '37в rollback: Mono halt must stay standing');
  assert.equal(fs.existsSync(path.join(f.prodB, 'launch.lock')), true, '37в rollback: prodB launch.lock must stay standing');
  assert.equal(fs.existsSync(path.join(f.prodB, 'dispatch.lock')), true, '37в rollback: prodB dispatch.lock must stay standing');
  // Cleanup standing test locks:
  f.setHostProcesses(() => []);
  for (const lf of [
    path.join(f.prodB, 'launch.lock'), path.join(f.prodB, 'dispatch.lock'),
    path.join(f.root, 'launch.lock'), path.join(f.root, 'dispatch.lock'),
  ]) fs.rmSync(lf, { force: true });
  atomicJson(path.join(f.root, 'control.json'), { state: 'idle' });
});

test('T6.5: Probes 37г & 38 — M1 direct launcher refusal across all 5 non-sandbox launchers, U5 wait open, dead-op process return, and ship-pr.mjs sandbox open', async t => {
  const f = makeFakeInstallEnv(t, 'mono-t6-m1-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));
  const installedPack = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).packRoots.claude;
  const prevStateEnv = process.env.MONO_WORKBENCH_STATE_ROOT;
  process.env.MONO_WORKBENCH_STATE_ROOT = f.root;
  t.after(() => {
    if (prevStateEnv === undefined) delete process.env.MONO_WORKBENCH_STATE_ROOT;
    else process.env.MONO_WORKBENCH_STATE_ROOT = prevStateEnv;
  });

  // 1. No operation -> allowed.
  assert.equal(checkDirectLaunchAllowed({ packRoot: REPO_ROOT, root: f.root, home: f.home }).allowed, true);

  // 2. Open operation in U5 wait (`launchesClosed: false`) -> STILL allowed!
  const realBoot = currentBootUuid() ?? BOOT_A;
  const op = createOperation(f.root, {
    id: 'op-m1-test', tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha,
    publicationNumber: 2, productsRoot: f.products, bootUuid: realBoot, home: f.home,
    installer: { pid: process.pid, procStart: processStart(process.pid), processGroup: processGroupOf(process.pid) },
  }).operation;
  assert.equal(checkDirectLaunchAllowed({ packRoot: REPO_ROOT, root: f.root, home: f.home }).allowed, true,
    'M1: during U5 waiting before locks, launchesClosed is unset so launches stay allowed');

  // 3. `launchesClosed: true` with REPO_ROOT in replacedPackRoots -> ALL 5 non-sandbox launchers refuse with «установка ещё не завершена»!
  updateOperation(f.root, op.id, d => {
    d.launchesClosed = true;
    d.replacedPackRoots = [REPO_ROOT, installedPack];
  });

  // 3a. Foreign packRoot outside operation's places -> STILL allowed!
  assert.equal(checkDirectLaunchAllowed({ packRoot: '/tmp/unrelated-pack-copy', root: f.root, home: f.home }).allowed, true,
    'M1: unrelated packRoot outside operation places must stay allowed');

  // 3b. agent-launch.mjs: prepareAgentLaunch (covers check, scout, second-voice, stage-probe, qa launch-claude, qa launch-gpt start),
  // checkOwnerQaSession (covers qa open & check-owner), runCodexQa (second check right before codex), runCodexQaPublication!
  await assert.rejects(() => prepareAgentLaunch({ role: 'scout', kind: 'code', host: 'claude-code', file: f.config }), /установка ещё не завершена/u);
  assert.throws(() => checkOwnerQaSession({ file: f.config, family: 'claude', model: 'sonnet', effort: 'high' }), /установка ещё не завершена/u);
  assert.throws(() => runCodexQa({ role: 'qa', model: 'test-model', effort: 'high' }, { env: {}, catalogFile: '/tmp/x', output: f.tmp, temp: f.tmp, log: '/tmp/l', prompt: 'x', timeout: 1000 }), /установка ещё не завершена/u);
  await assert.rejects(() => runCodexQaPublication({ dir: f.tmp, launch: { model: 'test-model', effort: 'high' } }, f.tmp, 3), /установка ещё не завершена/u);

  // 3c. qa-gpt-launch.mjs: publishGptQa refuses with «установка ещё не завершена»!
  const pubGptRes = await publishGptQa({ root: f.root, issue: 'MONO-1', head: 'a'.repeat(40), scope: 'task', launchId: 'l1' });
  assert.match(pubGptRes.reason, /установка ещё не завершена/u, 'M1: publishGptQa must refuse when launchesClosed');

  // 3d. qa.mjs CLI (`launch-claude`, `open`, `check-owner`, `launch-gpt`, `publish-gpt`) refuses!
  const qaCliEnv = { ...process.env, HOME: f.home, MONO_WORKBENCH_STATE_ROOT: f.root };
  for (const args of [
    ['open', '--root', f.root, '--issue', 'MONO-1', '--head', 'a'.repeat(40), '--config', f.config, '--family', 'claude', '--model', 'sonnet', '--effort', 'high', '--video-omission-reason', 'test'],
    ['launch-claude', '--root', f.root, '--issue', 'MONO-1', '--head', 'a'.repeat(40), '--config', f.config, '--definition', '/tmp/a.md', '--name', 'qa', '--session-started', new Date().toISOString(), '--video-omission-reason', 'test'],
  ]) {
    const cli = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts/orchestrator/qa.mjs'), ...args], { env: qaCliEnv, encoding: 'utf8' });
    assert.notEqual(cli.status, 0);
    assert.match(cli.stderr, /установка ещё не завершена/u, `M1: qa.mjs ${args[0]} must refuse: ${cli.stderr}`);
  }

  // 3e. code-review.mjs: `--request` CLI (`main`) refuses, while direct `runReviewRound` (collector/gate path) does NOT check M1!
  const reqFile = path.join(f.tmp, 'cr-req.json');
  atomicJson(reqFile, { worktree: f.tmp, head: 'a'.repeat(40), base: 'b'.repeat(40), contract: 'test' });
  await assert.rejects(() => codeReviewMain(['--request', reqFile]), /установка ещё не завершена/u,
    'M1: code-review.mjs --request must refuse when launchesClosed');
  // Verify collector-path runReviewRound is NOT blocked by M1 (returns not-reviewed from git/contract check, never M1 refusal!).
  const rr = await runReviewRound({ worktree: f.tmp, head: 'bad', base: 'bad', contract: '', config: {}, packRoot: REPO_ROOT });
  assert.equal(rr.outcome, 'not-reviewed');
  assert.equal(JSON.stringify(rr).includes('установка ещё не завершена'), false,
    'M1: collector-driven runReviewRound must NOT be interrupted by M1');

  // 3f. code-review-eval.mjs: runReviewEvaluation refuses!
  await assert.rejects(
    () => runReviewEvaluation({ dataset: {}, bundle: '/tmp/b', runId: 'r1', packRoot: REPO_ROOT }),
    /установка ещё не завершена/u,
    'M1: code-review-eval.mjs must refuse when launchesClosed',
  );

  // 4. After decision (`outcome: 'installed'`, `bansRestored: false`) -> launches allowed again!
  updateOperation(f.root, op.id, d => { d.outcome = 'installed'; d.bansRestored = false; });
  assert.equal(checkDirectLaunchAllowed({ packRoot: REPO_ROOT, root: f.root, home: f.home }).allowed, true);

  // 5. After post-outcome mismatch with restored bans (`bansRestored: true`) -> refuses again!
  updateOperation(f.root, op.id, d => { d.bansRestored = true; });
  assert.equal(checkDirectLaunchAllowed({ packRoot: REPO_ROOT, root: f.root, home: f.home }).allowed, false);

  // 5b. Dead operation from a prior boot (Возврат процесса without readyAt, places matching active pub) -> allowed read-only!
  const prAllowed = checkDirectLaunchAllowed({
    packRoot: REPO_ROOT, root: f.root, home: f.home,
    currentBootUuid: BOOT_B, isLockTreeDead: () => true, verifyPlace: () => ({ ok: true, sha256: 'ok' }),
  });
  assert.equal(prAllowed.allowed, true, 'M1 must honor dead-op process return before readyAt: ' + JSON.stringify(prAllowed));
  assert.equal(prAllowed.processReturn, true);

  // 6. Unreadable / corrupt operation.json -> fails closed!
  fs.writeFileSync(operationPath(f.root), '{corrupt');
  assert.equal(checkDirectLaunchAllowed({ packRoot: REPO_ROOT, root: f.root, home: f.home }).allowed, false);

  // 7. Probe 38: ship-pr.mjs (worker sandbox) MUST NOT import workbench-holders / M1!
  const shipSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ship-pr.mjs'), 'utf8');
  assert.equal(shipSrc.includes('workbench-holders'), false, 'Probe 38: ship-pr.mjs check stays open in worker sandbox');
});

test('T6.6: Probes 22 & 23 — Retained profile and revoked-login recovery under T6 final verification & ordered ban release', async t => {
  const f = makeFakeInstallEnv(t, 'mono-t6-p22-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));
  // Trigger clean rollback after place installation fails on second profile -> retained profile & prior places verified under T6 final verification!
  f.setFault({ failRef: 'v1.2.0', failProfile: '.claude-depot' });
  const r2 = await f.runInstall('v1.2.0');
  f.setFault({});
  assert.equal(r2.outcome, 'rolled-back', JSON.stringify(r2));
  const pubAfter = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pubAfter.version, '1.1.0');
  assert.equal(pubAfter.ready, true);
  assert.equal(readJson(path.join(f.root, 'control.json')).halt ?? false, false);
  assert.equal(fs.existsSync(path.join(f.prodB, 'launch.lock')), false);
  assert.equal(fs.existsSync(path.join(f.prodB, 'dispatch.lock')), false);
});

test('T6.7: Astra round-1 regressions (#1-#4): real relative-path Node holder, mid-replacement holder keeps bans, non-detached CLI wrapper exemption, and foreign plugin server isolation', async t => {
  const f = makeFakeInstallEnv(t, 'mono-t6-r1-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));
  const claude110 = path.join(f.claude, 'plugins/cache/mono-marketplace/mono/1.1.0');
  const depot110 = path.join(f.depot, 'plugins/cache/mono-marketplace/mono/1.1.0');
  assert.equal(fs.existsSync(claude110), true);

  // #1: Real Node process launched inside the replaced pack with a relative path (`./rel-holder.mjs`),
  // checked by installPack with NO processes/cwdOf overrides (real processTable + real OS cwdOf).
  const relScript = path.join(claude110, 'rel-holder.mjs');
  fs.writeFileSync(relScript, 'setInterval(() => {}, 60000);\n');
  const relProc = spawn(process.execPath, ['./rel-holder.mjs'], { cwd: claude110, stdio: 'ignore' });
  t.after(() => { try { relProc.kill('SIGKILL'); } catch {} });
  await new Promise(resolve => setTimeout(resolve, 150));

  const r1Blocked = await installPack({
    root: f.root,
    productsRoot: f.products,
    repo: f.repo,
    config: f.config,
    tag: 'v1.2.0',
    home: f.home,
    env: f.env,
    profiles: [f.depot],
    checkLiveClaudeAlive: false,
    temporaryAgent: false,
    readClock: () => makeClock(100),
  }, {
    restartWatcher: async () => {},
  });
  assert.equal(r1Blocked.outcome, 'waiting', 'Blocker #1: relative-path Node inside replaced pack must block install: ' + JSON.stringify(r1Blocked));
  assert.ok(
    r1Blocked.holders.some(h => h.pid === relProc.pid && h.source === 'pack-dir:process'),
    'Blocker #1: holder list must identify the relative-path Node PID via pack-dir:process: ' + JSON.stringify(r1Blocked.holders),
  );
  assert.equal(fs.existsSync(claude110), true, 'Blocker #1: replaced folder must remain intact while holder is live');
  relProc.kill('SIGKILL');
  await new Promise(resolve => relProc.once('close', resolve));
  fs.unlinkSync(relScript);

  // #4: A live Node server of ANOTHER plugin under ~/.claude/plugins/cache/other-plugin/ must NOT hold Mono!
  const foreignPluginDir = path.join(f.claude, 'plugins/cache/other-plugin');
  fs.mkdirSync(foreignPluginDir, { recursive: true });
  const foreignScript = path.join(foreignPluginDir, 'server.mjs');
  fs.writeFileSync(foreignScript, 'setInterval(() => {}, 60000);\n');
  const foreignProc = spawn(process.execPath, [foreignScript], { cwd: foreignPluginDir, stdio: 'ignore' });
  t.after(() => { try { foreignProc.kill('SIGKILL'); } catch {} });
  await new Promise(resolve => setTimeout(resolve, 150));
  const foreignStart = processStart(foreignProc.pid);
  f.setHostProcesses(() => [{
    pid: foreignProc.pid,
    ppid: process.pid,
    group: processGroupOf(foreignProc.pid) ?? foreignProc.pid,
    uid: process.getuid(),
    state: 'S',
    procStart: foreignStart,
    command: `${process.execPath} ${foreignScript}`,
    argv: [process.execPath, foreignScript],
  }]);
  f.setHostCwdOf(() => foreignPluginDir);
  const r4Installed = await f.runInstall('v1.2.0');
  assert.equal(r4Installed.outcome, 'installed', 'Blocker #4: unrelated plugin server in ~/.claude/plugins/cache must not block Mono: ' + JSON.stringify(r4Installed));
  foreignProc.kill('SIGKILL');
  await new Promise(resolve => foreignProc.once('close', resolve));
  f.setHostProcesses(() => []);
  f.setHostCwdOf(() => f.product);

  // Prepare clean v1.1.0 baseline again for #2 (mid-replacement holder keeps bans).
  const rBack = await f.runInstall('v1.1.0');
  assert.equal(rBack.outcome, 'installed', JSON.stringify(rBack));
  assert.equal(fs.existsSync(path.join(f.claude, 'plugins/cache/mono-marketplace/mono/1.2.0')), true);
  // Remove leftover 1.2.0 folder so we can detect the exact moment profile 1 finishes installing 1.2.0.
  fs.rmSync(path.join(f.claude, 'plugins/cache/mono-marketplace/mono/1.2.0'), { recursive: true, force: true });

  // #2: Holder appears AFTER profile 1 is replaced (1.2.0) and BEFORE profile 2 (still 1.1.0).
  // Installer MUST keep Mono halt AND both locks of prodB standing and record rollback-incomplete!
  let holdAfterFirstProfile = true;
  f.setHostProcesses(() => {
    const firstDone = fs.existsSync(path.join(f.claude, 'plugins/cache/mono-marketplace/mono/1.2.0'));
    if (holdAfterFirstProfile && firstDone) {
      return [{
        pid: 88221,
        ppid: 1,
        group: 88221,
        uid: process.getuid(),
        state: 'S',
        procStart: 'Mon Jan 01 00:00:00 2026',
        command: `node ${path.join(depot110, 'scripts/worker.mjs')}`,
        argv: ['node', path.join(depot110, 'scripts/worker.mjs')],
      }];
    }
    return [];
  });
  f.setHostCwdOf(() => f.product);
  const r2Mid = await f.runInstall('v1.2.0');
  assert.equal(r2Mid.outcome, 'rollback-incomplete', 'Blocker #2: holder after first profile replacement must record rollback-incomplete, not waiting: ' + JSON.stringify(r2Mid));
  assert.equal(readJson(path.join(f.root, 'control.json')).halt, true, 'Blocker #2: Mono halt must stay active while places are mixed');
  assert.equal(fs.existsSync(path.join(f.prodB, 'launch.lock')), true, 'Blocker #2: second product launch.lock must stay standing');
  assert.equal(fs.existsSync(path.join(f.prodB, 'dispatch.lock')), true, 'Blocker #2: second product dispatch.lock must stay standing');
  await assert.rejects(
    () => withLock(path.join(f.prodB, 'launch.lock'), () => {}),
    /operation locked/u,
    'Blocker #2: second product must be blocked from starting while places are mixed',
  );
  const opMid = readOperation(f.root);
  assert.equal(opMid?.outcome, 'rollback-incomplete');
  assert.ok(opMid?.rollbackIntent, 'Blocker #2: rollbackIntent must be recorded when holder appears mid-replacement');
  assert.equal(readJson(path.join(f.root, 'landing/install/v1.2.0.progress.json')).phase, 'rollback');

  // Once the holder departs, repeat install finishes the rollback cleanly and releases all bans.
  holdAfterFirstProfile = false;
  const r2Finished = await f.runInstall('v1.2.0');
  assert.equal(r2Finished.outcome, 'rolled-back', 'Blocker #2: repeat install must finish rollback once holder leaves: ' + JSON.stringify(r2Finished));
  assert.equal(readJson(path.join(f.root, 'control.json')).halt ?? false, false);
  assert.equal(fs.existsSync(path.join(f.prodB, 'launch.lock')), false);
  assert.equal(fs.existsSync(path.join(f.prodB, 'dispatch.lock')), false);

  // #2 (Astra round-2 edge case): Live Claude process with UNAVAILABLE cwd appears AFTER profile 1 is replaced
  // (1.2.0) and BEFORE profile 2 (still 1.1.0). Unknown cwd is a holder (MONO-993) and MUST NOT throw `waiting`
  // and release Mono halt or second product's launch.lock/dispatch.lock under mixed versions!
  fs.rmSync(path.join(f.claude, 'plugins/cache/mono-marketplace/mono/1.2.0'), { recursive: true, force: true });
  let unknownCwdActive = true;
  f.setHostProcesses(() => {
    const firstDone = fs.existsSync(path.join(f.claude, 'plugins/cache/mono-marketplace/mono/1.2.0'));
    if (unknownCwdActive && firstDone) {
      return [{
        pid: 88222,
        ppid: 1,
        group: 88222,
        uid: process.getuid(),
        state: 'S',
        procStart: 'Mon Jan 01 00:00:00 2026',
        command: 'claude',
        argv: ['claude'],
      }];
    }
    return [];
  });
  f.setHostCwdOf(pid => {
    if (pid === 88222) throw new Error('EPERM: process cwd unavailable');
    return f.product;
  });
  const r2UnknownCwd = await f.runInstall('v1.2.0');
  assert.equal(r2UnknownCwd.outcome, 'rollback-incomplete', 'Blocker #2 r2: Claude with unreadable cwd after first replacement must record rollback-incomplete, not waiting: ' + JSON.stringify(r2UnknownCwd));
  assert.equal(readJson(path.join(f.root, 'control.json')).halt, true, 'Blocker #2 r2: Mono halt must stay active');
  assert.equal(fs.existsSync(path.join(f.prodB, 'launch.lock')), true, 'Blocker #2 r2: second product launch.lock must stay standing');
  assert.equal(fs.existsSync(path.join(f.prodB, 'dispatch.lock')), true, 'Blocker #2 r2: second product dispatch.lock must stay standing');
  await assert.rejects(
    () => withLock(path.join(f.prodB, 'launch.lock'), () => {}),
    /operation locked/u,
    'Blocker #2 r2: second product must remain blocked while places are mixed',
  );
  const opMid2 = readOperation(f.root);
  assert.equal(opMid2?.outcome, 'rollback-incomplete');
  assert.ok(opMid2?.rollbackIntent);
  unknownCwdActive = false;
  f.setHostProcesses(() => []);
  f.setHostCwdOf(() => f.product);
  const r2UnknownFinished = await f.runInstall('v1.2.0');
  assert.equal(r2UnknownFinished.outcome, 'rolled-back', 'Blocker #2 r2: repeat install must finish rollback once unknown-cwd holder departs: ' + JSON.stringify(r2UnknownFinished));
  assert.equal(readJson(path.join(f.root, 'control.json')).halt ?? false, false);
  assert.equal(fs.existsSync(path.join(f.prodB, 'launch.lock')), false);
  assert.equal(fs.existsSync(path.join(f.prodB, 'dispatch.lock')), false);

  // #3: Non-detached CLI run `node "$PACK/scripts/pack-install.mjs"` (isolated() spawns child with
  // MONO_PACK_INSTALL_PARENT + MONO_PACK_INSTALL_PARENT_START) must NOT flag its own parent wrapper as a holder!
  const packCopy = path.join(f.claude, 'plugins/cache/mono-marketplace/mono/1.1.0');
  const copiedScripts = path.join(packCopy, 'scripts');
  fs.cpSync(path.join(REPO_ROOT, 'scripts'), copiedScripts, { recursive: true, filter: src => !src.endsWith('.test.mjs') });
  const cliPackScript = path.join(copiedScripts, 'pack-install.mjs');
  const cliRun = spawnSync(process.execPath, [
    cliPackScript,
    '--root', f.root,
    '--products-root', f.products,
    '--repo', f.repo,
    '--config', f.config,
    '--tag', 'v1.2.0',
    '--profile', f.depot,
    '--check-admission',
  ], {
    env: { ...f.env, MONO_DISABLE_TEMP_AGENT: '1' },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(cliRun.status, 0, 'Blocker #3: non-detached CLI pack-install from replaced pack must not flag its own parent wrapper: ' + cliRun.stdout + cliRun.stderr);
  const cliParsed = JSON.parse(cliRun.stdout.trim());
  assert.equal(cliParsed.outcome, 'admitted', JSON.stringify(cliParsed));
  assert.equal(
    (cliParsed.holders ?? []).some(h => h.source === 'pack-dir:process'),
    false,
    'Blocker #3: parent wrapper pack-install.mjs must be exempted, never reported as pack-dir:process: ' + JSON.stringify(cliParsed.holders),
  );

  // Also verify Blocker #3 under an active operation (`if (op)` branch of collectExemptions, both preLock and locked):
  // simulate isolated() child process whose kernel ppid matches op.installerParent running pack-install.mjs from $PACK.
  const opCheckScript = `
    import fs from 'node:fs';
    import { createLockFileAtomically, processGroupOf, processStart } from ${JSON.stringify(path.join(REPO_ROOT, 'scripts/runtime.mjs'))};
    import { findPackDirectoryHolders } from ${JSON.stringify(path.join(REPO_ROOT, 'scripts/workbench-holders.mjs'))};
    const packDir = process.env.TEST_PACK_DIR;
    const productsDir = process.env.TEST_PRODUCTS_DIR;
    const rootDir = process.env.TEST_ROOT_DIR;
    const installLock = productsDir + '/pack-install.lock';
    const selfStart = processStart(process.pid);
    const parentStart = processStart(process.ppid);
    const op = {
      id: 'op-cli-parent-test',
      installer: { pid: process.pid, procStart: selfStart, processGroup: processGroupOf(process.pid) ?? process.pid },
      installerParent: { pid: process.ppid, procStart: parentStart },
    };
    const fakeRows = [
      { pid: process.pid, ppid: process.ppid, group: process.pid, uid: process.getuid(), state: 'S', procStart: selfStart, command: process.execPath + ' ' + packDir + '/scripts/pack-install.mjs --tag v1.2.0', argv: [process.execPath, packDir + '/scripts/pack-install.mjs', '--tag', 'v1.2.0'] },
      { pid: process.ppid, ppid: 1, group: process.ppid, uid: process.getuid(), state: 'S', procStart: parentStart, command: process.execPath + ' ' + packDir + '/scripts/pack-install.mjs --tag v1.2.0', argv: [process.execPath, packDir + '/scripts/pack-install.mjs', '--tag', 'v1.2.0'] },
    ];
    const preHolders = findPackDirectoryHolders({ replacedFolders: [packDir], productsRoot: productsDir, monoRoot: rootDir, op, installLock, preLock: true, processes: () => fakeRows, cwdOf: () => packDir });
    const lock = createLockFileAtomically(installLock, { pid: process.pid, procStart: selfStart, processGroup: process.pid, lockId: 'lock-parent-test', operationId: op.id, createdAt: new Date().toISOString() });
    try { fs.closeSync(lock.fd); } catch {}
    const lockedHolders = findPackDirectoryHolders({ replacedFolders: [packDir], productsRoot: productsDir, monoRoot: rootDir, op, installLock, expectedInstallLockId: 'lock-parent-test', preLock: false, processes: () => fakeRows, cwdOf: () => packDir });
    try { fs.unlinkSync(installLock); } catch {}
    console.log(JSON.stringify({ preHolders, lockedHolders }));
  `;
  const opParentCheck = spawnSync(process.execPath, ['--input-type=module', '-e', opCheckScript], {
    env: {
      ...f.env,
      TEST_PACK_DIR: packCopy,
      TEST_PRODUCTS_DIR: f.products,
      TEST_ROOT_DIR: f.root,
      MONO_PACK_INSTALL_PARENT: String(process.pid),
      MONO_PACK_INSTALL_PARENT_START: String(processStart(process.pid) ?? ''),
    },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(opParentCheck.status, 0, 'Blocker #3 op-branch check failed: ' + opParentCheck.stdout + opParentCheck.stderr);
  const opParentParsed = JSON.parse(opParentCheck.stdout.trim());
  assert.deepEqual(opParentParsed.preHolders, [], 'Blocker #3: preLock scan with activeOp must exempt verified parent pack-install.mjs');
  assert.deepEqual(opParentParsed.lockedHolders, [], 'Blocker #3: locked scan with activeOp must exempt verified parent pack-install.mjs');

  // Negative check for #3: a DIFFERENT unrelated process running pack-install.mjs from $PACK IS still a holder!
  const fakePeerHolders = findPackDirectoryHolders({
    replacedFolders: [packCopy],
    productsRoot: f.products,
    monoRoot: f.root,
    op: null,
    processes: () => [{
      pid: 99441,
      ppid: 1,
      group: 99441,
      uid: process.getuid(),
      state: 'S',
      procStart: 'Mon Jan 01 00:00:00 2026',
      command: `${process.execPath} ${cliPackScript} --tag v1.2.0`,
      argv: [process.execPath, cliPackScript, '--tag', 'v1.2.0'],
    }],
    cwdOf: () => f.product,
  });
  assert.equal(fakePeerHolders.some(h => h.pid === 99441 && h.source === 'pack-dir:process'), true,
    'Blocker #3 negative: unrelated PID running pack-install.mjs from $PACK must still be detected as a holder');
});

test('MONO-1074: retired/closed attempts are never review holders and reused PIDs/PGIDs never false-positive', async t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1074-unit-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const productsRoot = path.join(tmp, 'orchestrator');
  const prod = path.join(productsRoot, 'mono-agent-workflow');
  const replacedPack = path.join(tmp, 'cache/mono/0.75.8');
  fs.mkdirSync(path.join(prod, 'consumed'), { recursive: true });
  fs.mkdirSync(path.join(replacedPack, 'scripts'), { recursive: true });
  atomicJson(path.join(prod, 'workers.json'), {});
  atomicJson(path.join(prod, 'attempts.json'), { 'MONO-100': 2 });

  const seedAttempt = (attemptName, files = {}) => {
    const attDir = path.join(prod, 'consumed', attemptName);
    const dispDir = path.join(prod, 'dispatch', attemptName);
    fs.mkdirSync(path.join(attDir, 'collections'), { recursive: true });
    fs.mkdirSync(dispDir, { recursive: true });
    atomicJson(path.join(dispDir, 'pins.json'), { packRoot: replacedPack });
    for (const [rel, val] of Object.entries(files)) {
      const target = path.join(attDir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (typeof val === 'string') fs.writeFileSync(target, val);
      else atomicJson(target, val);
    }
    return attDir;
  };

  // Live unrelated apps reusing old reviewer/gate PIDs and process groups (with child helpers!).
  const unrelatedRows = [
    { pid: 41001, ppid: 1, group: 41001, state: 'S', procStart: 'Tue Dec 22 09:00:00 2026', procStartEpoch: Date.UTC(2026, 11, 22, 1, 0, 0), command: '/Applications/Notion Calendar.app/Contents/MacOS/Notion Calendar' },
    { pid: 41002, ppid: 41001, group: 41001, state: 'S', procStart: 'Tue Dec 22 09:00:01 2026', procStartEpoch: Date.UTC(2026, 11, 22, 1, 0, 1), command: '/Applications/Notion Calendar.app/Contents/Frameworks/Helper' },
    { pid: 41010, ppid: 1, group: 41010, state: 'S', procStart: 'Tue Dec 22 09:05:00 2026', procStartEpoch: Date.UTC(2026, 11, 22, 1, 5, 0), command: '/Applications/1Password.app/Contents/MacOS/1Password' },
    { pid: 41011, ppid: 41010, group: 41010, state: 'S', procStart: 'Tue Dec 22 09:05:01 2026', procStartEpoch: Date.UTC(2026, 11, 22, 1, 5, 1), command: '/Applications/1Password.app/Contents/Frameworks/Helper' },
    { pid: 41020, ppid: 1, group: 41020, state: 'S', procStart: 'Tue Dec 22 09:10:00 2026', procStartEpoch: Date.UTC(2026, 11, 22, 1, 10, 0), command: '/opt/homebrew/bin/uv tool run foo' },
    // Leaderless PGID reuse: 41030 already exited, unrelated helper 41031 still sits in group 41030.
    { pid: 41031, ppid: 1, group: 41030, state: 'S', procStart: 'Tue Dec 22 09:15:00 2026', procStartEpoch: Date.UTC(2026, 11, 22, 1, 15, 0), command: '/usr/local/bin/xcodebuildmcp' },
    // A genuinely live process for testing that retired attempts still ignore even matching PID+start.
    { pid: 41099, ppid: 1, group: 41099, state: 'S', procStart: 'Tue Dec 22 09:20:00 2026', procStartEpoch: Date.UTC(2026, 11, 22, 1, 20, 0), command: 'node /pack/scripts/code-review.mjs' },
  ];

  // 1. Retired attempt (retired.json) — even with matching live PID or corrupt collection JSON, NEVER a holder.
  seedAttempt('MONO-101-a1', {
    'retired.json': { issue: 'MONO-101', attempt: 1, mode: 'closeout', retiredAt: '2026-12-20T00:00:00Z' },
    'collection-running.json': { owner: { pid: 41099, procStart: 'Tue Dec 22 09:20:00 2026', processGroup: 41099 } },
    'collections/preflight-collect-aaa-1.json': {
      collectionId: 'preflight-collect-aaa:1',
      gate: { pid: 41001, procStart: 'Mon Dec 15 10:00:00 2026', processGroup: 41001 },
      reviewers: [{ pid: 41099, procStart: 'Tue Dec 22 09:20:00 2026', group: 41099, engine: 'claude' }],
    },
    'collections/corrupt.json': '{not-json',
  });

  // 2. Archive directory (retired/) without retired.json -> closed.
  const archDir = seedAttempt('MONO-102-a1', {
    'collections/round.json': { reviewers: [{ pid: 41099, procStart: 'Tue Dec 22 09:20:00 2026', group: 41099 }] },
  });
  fs.mkdirSync(path.join(archDir, 'retired'), { recursive: true });

  // 3. Completed retire-plan.json -> closed.
  seedAttempt('MONO-103-a1', {
    'retire-plan.json': { issue: 'MONO-103', attempt: 1, completedAt: '2026-12-20T01:00:00Z' },
    'collections/round.json': { reviewers: [{ pid: 41099, procStart: 'Tue Dec 22 09:20:00 2026', group: 41099 }] },
  });

  // 4. Superseded attempt (attempts.json has MONO-100: 2) -> closed.
  seedAttempt('MONO-100-a1', {
    'collections/round.json': { reviewers: [{ pid: 41099, procStart: 'Tue Dec 22 09:20:00 2026', group: 41099 }] },
  });

  // 5. Landed attempt (recorded in landing/installed/*.json) -> closed.
  atomicJson(path.join(prod, 'landing/installed/abc123.json'), { records: [{ issue: 'MONO-104', attempt: 1 }] });
  seedAttempt('MONO-104-a1', {
    'collections/round.json': { reviewers: [{ pid: 41099, procStart: 'Tue Dec 22 09:20:00 2026', group: 41099 }] },
  });

  // 6. Unregistered consumed attempt whose rounds are all terminal and collection-running.json is absent -> closed.
  seedAttempt('MONO-105-a1', {
    'rounds/1-admit.json': { ordinal: 1, collectionId: 'preflight-collect-105:1' },
    'rounds/1-result.json': { ordinal: 1, status: 'done' },
    'collections/round.json': { reviewers: [{ pid: 41099, procStart: 'Tue Dec 22 09:20:00 2026', group: 41099 }] },
  });

  for (const name of ['MONO-101-a1', 'MONO-102-a1', 'MONO-103-a1', 'MONO-100-a1', 'MONO-104-a1', 'MONO-105-a1']) {
    assert.equal(isAttemptClosed(prod, name), true, `${name} must be classified as closed`);
    assert.deepEqual(
      inspectAttemptReviewRound(prod, name, { readProcessTable: () => unrelatedRows }),
      [],
      `${name} must produce zero holders`,
    );
  }

  // 7. Unretired attempt whose recorded gate and reviewer PIDs/PGIDs were reused by unrelated apps -> ZERO holders!
  seedAttempt('MONO-200-a1', {
    'collections/preflight-collect-200-1.json': {
      collectionId: 'preflight-collect-200:1',
      gate: { pid: 41001, procStart: 'Mon Dec 15 10:00:00 2026', processGroup: 41001 },
      reviewers: [
        // Reused PID + helper in same PGID (no stoppedAt)
        { pid: 41010, procStart: 'Mon Dec 15 10:00:05 2026', procStartEpoch: Date.UTC(2026, 11, 15, 2, 0, 5), group: 41010, engine: 'claude' },
        // Reused PID with stoppedAt
        { pid: 41020, procStart: 'Mon Dec 15 10:00:06 2026', group: 41020, engine: 'codex', stoppedAt: '2026-12-15T02:05:00Z' },
        // Dead leader PID with unrelated survivor in same PGID
        { pid: 41030, procStart: 'Mon Dec 15 10:00:07 2026', group: 41030, engine: 'claude' },
        // Legacy record missing both procStart and command -> not a holder
        { pid: 41001, group: 41001, engine: 'claude' },
        // Legacy record missing procStart with non-matching command -> not a holder
        { pid: 41010, group: 41010, command: 'node /pack/scripts/code-review.mjs', engine: 'claude' },
      ],
    },
  });
  assert.equal(isAttemptClosed(prod, 'MONO-200-a1'), false);
  assert.deepEqual(
    findReviewRoundHolders({
      productsRoot,
      replacedFolders: [replacedPack],
      readProcessTable: () => unrelatedRows,
    }),
    [],
    'MONO-1074: retired attempts and reused PIDs/PGIDs must produce zero review holders',
  );

  // 8. Genuine liveness positive & negative checks in isRecordedProcessLive + findReviewRoundHolders:
  assert.equal(isRecordedProcessLive({ pid: 41099, procStart: 'Tue Dec 22 09:20:00 2026' }, unrelatedRows), true);
  assert.equal(isRecordedProcessLive({ pid: 41099, procStart: 'Tue Dec  22  09:20:00 2026' }, unrelatedRows), true, 'whitespace-normalized start matches');
  assert.equal(isRecordedProcessLive({ pid: 41099, procStart: 'DIFFERENT TZ TEXT', procStartEpoch: Date.UTC(2026, 11, 22, 1, 20, 0) }, unrelatedRows), true, 'epoch matches across TZ change');
  assert.equal(isRecordedProcessLive({ pid: 41099, command: 'node /pack/scripts/code-review.mjs' }, unrelatedRows), true, 'command fallback matches when start absent');
  assert.equal(isRecordedProcessLive({ pid: 41099, procStart: 'Mon Dec 15 10:00:00 2026', command: 'node /pack/scripts/code-review.mjs' }, unrelatedRows), false, 'mismatched start rejects even when command matches');
  assert.equal(isRecordedProcessLive({ pid: 41099, procStart: 'Tue Dec 22 09:20:00 2026' }, [{ ...unrelatedRows.at(-1), state: 'Z+' }]), false, 'zombie is not live');

  // Unretired attempt with a genuinely live reviewer (matching PID + procStart) IS still detected!
  seedAttempt('MONO-201-a1', {
    'collections/live-round.json': {
      collectionId: 'live-round',
      reviewers: [{ pid: 41099, procStart: 'Tue Dec 22 09:20:00 2026', group: 41099, engine: 'claude' }],
    },
  });
  const liveFound = findReviewRoundHolders({
    productsRoot,
    replacedFolders: [replacedPack],
    readProcessTable: () => unrelatedRows,
  });
  assert.equal(liveFound.length, 1);
  assert.equal(liveFound[0].pid, 41099);
  assert.equal(liveFound[0].attempt, 'MONO-201-a1');
  fs.rmSync(path.join(prod, 'consumed/MONO-201-a1'), { recursive: true, force: true });

  // 9. lockTreeDead directly recognizes leader PID+PGID reuse as dead, while preserving live & orphan-child semantics.
  assert.equal(
    lockTreeDead(
      { pid: 41001, procStart: 'Mon Dec 15 10:00:00 2026', processGroup: 41001 },
      { processes: unrelatedRows },
    ),
    true,
    'lockTreeDead: reused leader PID (different procStart) proves original group dead even with new helper in same PGID',
  );
  assert.equal(
    lockTreeDead(
      { pid: 41099, procStart: 'Tue Dec 22 09:20:00 2026', processGroup: 41099 },
      { processes: unrelatedRows },
    ),
    false,
    'lockTreeDead: live matching leader is not dead',
  );
  assert.equal(
    lockTreeDead(
      { pid: 41030, procStart: 'Tue Dec 22 09:14:59 2026', processGroup: 41030 },
      { processes: unrelatedRows },
    ),
    false,
    'lockTreeDead: absent leader with surviving child in same PGID stays alive',
  );

  // 10. Real OS process test (no process-table mock): reused PID vs exact match vs retired.json!
  const realChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-realChild.pid, 'SIGKILL'); } catch {} });
  const realStart = processStart(realChild.pid);
  assert.ok(realStart, 'expected real OS procStart for spawned child');
  const realAttDir = seedAttempt('MONO-202-a1', {
    'collections/real-reused.json': {
      collectionId: 'real-reused',
      gate: { pid: realChild.pid, procStart: 'Mon Jan  1 00:00:00 2020', processGroup: realChild.pid },
      reviewers: [{ pid: realChild.pid, procStart: 'Mon Jan  1 00:00:00 2020', group: realChild.pid, engine: 'claude' }],
    },
  });
  assert.deepEqual(
    findReviewRoundHolders({ productsRoot, replacedFolders: [replacedPack] }),
    [],
    'real OS scan: live PID with mismatched procStart must NOT be a holder',
  );
  atomicJson(path.join(realAttDir, 'collections/real-reused.json'), {
    collectionId: 'real-reused',
    reviewers: [{ pid: realChild.pid, procStart: realStart, group: realChild.pid, engine: 'claude' }],
  });
  const realLive = findReviewRoundHolders({ productsRoot, replacedFolders: [replacedPack] });
  assert.equal(realLive.length, 1, 'real OS scan: live PID with matching procStart on unretired attempt IS a holder');
  assert.equal(realLive[0].pid, realChild.pid);
  atomicJson(path.join(realAttDir, 'retired.json'), { issue: 'MONO-202', attempt: 1, mode: 'closeout', retiredAt: new Date().toISOString() });
  assert.deepEqual(
    findReviewRoundHolders({ productsRoot, replacedFolders: [replacedPack] }),
    [],
    'real OS scan: retired attempt is NEVER a holder even if recorded PID+start is live',
  );
  try { process.kill(-realChild.pid, 'SIGKILL'); } catch {}
});

test('MONO-1074: pack-install completes without waiting when old retired/consumed collections have reused PIDs in place', async t => {
  const f = makeFakeInstallEnv(t, 'mono-1074-e2e-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));
  const installed110 = path.join(f.claude, 'plugins/cache/mono-marketplace/mono/1.1.0');

  // Seed retired and unretired historical attempts under prodB/consumed/ with collections/ left in place,
  // pinned to the replaced 1.1.0 pack folder, whose recorded gate/reviewer PIDs are reused by unrelated apps.
  const retiredAtt = path.join(f.prodB, 'consumed/PRODB-990-a1');
  const retiredDisp = path.join(f.prodB, 'dispatch/PRODB-990-a1');
  fs.mkdirSync(path.join(retiredAtt, 'collections'), { recursive: true });
  fs.mkdirSync(retiredDisp, { recursive: true });
  atomicJson(path.join(retiredDisp, 'pins.json'), { packRoot: installed110 });
  atomicJson(path.join(retiredAtt, 'retired.json'), { issue: 'PRODB-990', attempt: 1, mode: 'closeout', retiredAt: '2026-12-20T00:00:00Z' });
  atomicJson(path.join(retiredAtt, 'collections/preflight-collect-old-1.json'), {
    collectionId: 'preflight-collect-old:1',
    gate: { pid: 52001, procStart: 'Mon Dec 15 10:00:00 2026', processGroup: 52001 },
    reviewers: [
      { pid: 52010, procStart: 'Mon Dec 15 10:00:05 2026', group: 52010, engine: 'claude' },
      { pid: 52020, procStart: 'Mon Dec 15 10:00:06 2026', group: 52020, engine: 'codex' },
    ],
  });
  atomicJson(path.join(retiredAtt, 'collections/remarks.json'), {
    reviewers: [{ pid: 52030, procStart: 'Mon Dec 15 11:00:00 2026', group: 52030, engine: 'claude' }],
  });

  const staleUnretiredAtt = path.join(f.prodB, 'consumed/PRODB-991-a1');
  const staleUnretiredDisp = path.join(f.prodB, 'dispatch/PRODB-991-a1');
  fs.mkdirSync(path.join(staleUnretiredAtt, 'collections'), { recursive: true });
  fs.mkdirSync(staleUnretiredDisp, { recursive: true });
  atomicJson(path.join(staleUnretiredDisp, 'pins.json'), { packRoot: installed110 });
  atomicJson(path.join(staleUnretiredAtt, 'collections/preflight-collect-old-2.json'), {
    collectionId: 'preflight-collect-old:2',
    gate: { pid: 52001, procStart: 'Mon Dec 15 12:00:00 2026', processGroup: 52001 },
    reviewers: [
      { pid: 52010, procStart: 'Mon Dec 15 12:00:05 2026', group: 52010, engine: 'claude' },
      { pid: 52030, procStart: 'Mon Dec 15 12:00:06 2026', group: 52030, engine: 'codex' },
    ],
  });

  // Unrelated programs occupying those exact PIDs and process groups with newer start times.
  f.setHostProcesses(() => [
    { pid: 52001, ppid: 1, group: 52001, uid: process.getuid(), state: 'S', procStart: 'Tue Dec 22 08:00:00 2026', command: '/Applications/Notion Calendar.app/Contents/MacOS/Notion Calendar', argv: ['/Applications/Notion Calendar.app/Contents/MacOS/Notion Calendar'] },
    { pid: 52002, ppid: 52001, group: 52001, uid: process.getuid(), state: 'S', procStart: 'Tue Dec 22 08:00:01 2026', command: '/Applications/Notion Calendar.app/Contents/Frameworks/Helper', argv: ['/Applications/Notion Calendar.app/Contents/Frameworks/Helper'] },
    { pid: 52010, ppid: 1, group: 52010, uid: process.getuid(), state: 'S', procStart: 'Tue Dec 22 08:05:00 2026', command: '/Applications/1Password.app/Contents/MacOS/1Password', argv: ['/Applications/1Password.app/Contents/MacOS/1Password'] },
    { pid: 52011, ppid: 52010, group: 52010, uid: process.getuid(), state: 'S', procStart: 'Tue Dec 22 08:05:01 2026', command: '/Applications/1Password.app/Contents/Frameworks/Helper', argv: ['/Applications/1Password.app/Contents/Frameworks/Helper'] },
    { pid: 52020, ppid: 1, group: 52020, uid: process.getuid(), state: 'S', procStart: 'Tue Dec 22 08:10:00 2026', command: '/opt/homebrew/bin/uv', argv: ['/opt/homebrew/bin/uv', 'run', 'server'] },
    { pid: 52031, ppid: 1, group: 52030, uid: process.getuid(), state: 'S', procStart: 'Tue Dec 22 08:15:00 2026', command: '/usr/local/bin/xcodebuildmcp', argv: ['/usr/local/bin/xcodebuildmcp'] },
  ]);

  const r2 = await f.runInstall('v1.2.0');
  assert.equal(r2.outcome, 'installed', 'MONO-1074: install must proceed without waiting on reused PIDs or retired collections: ' + JSON.stringify(r2));
  assert.equal(fs.existsSync(path.join(retiredAtt, 'collections/preflight-collect-old-1.json')), true, 'old collections stay untouched in place');
  assert.equal(fs.existsSync(path.join(staleUnretiredAtt, 'collections/preflight-collect-old-2.json')), true, 'stale collections stay untouched in place');

  // Also verify preLockFolders narrowing: an unretired active review pinned to an OLDER untouched version (1.0.0)
  // does NOT block installing 1.2.0 -> 1.1.0, while a live workerless review pinned to the replaced version (1.2.0) DOES!
  const untouched100 = path.join(f.claude, 'plugins/cache/mono-marketplace/mono/1.0.0');
  const installed120 = path.join(f.claude, 'plugins/cache/mono-marketplace/mono/1.2.0');
  fs.mkdirSync(untouched100, { recursive: true });
  const oldVerAtt = path.join(f.prodB, 'consumed/PRODB-992-a1');
  const oldVerDisp = path.join(f.prodB, 'dispatch/PRODB-992-a1');
  fs.mkdirSync(path.join(oldVerAtt, 'collections'), { recursive: true });
  fs.mkdirSync(oldVerDisp, { recursive: true });
  atomicJson(path.join(oldVerDisp, 'pins.json'), { packRoot: untouched100 });
  atomicJson(path.join(oldVerAtt, 'collections/round-old-ver.json'), {
    collectionId: 'round-old-ver',
    reviewers: [{ pid: 53001, procStart: 'Tue Dec 22 09:30:00 2026', group: 53001, engine: 'claude' }],
  });
  f.setHostProcesses(() => [
    { pid: 53001, ppid: 1, group: 53001, uid: process.getuid(), state: 'S', procStart: 'Tue Dec 22 09:30:00 2026', command: 'node /other/reviewer.mjs', argv: ['node', '/other/reviewer.mjs'] },
  ]);
  // Downgrade 1.2.0 -> 1.1.0: untouched 1.0.0 is NOT in preLockFolders or folders, so install succeeds!
  const r3 = await f.runInstall('v1.1.0');
  assert.equal(r3.outcome, 'installed', 'MONO-1074: untouched older Claude cache version must not be in preLockFolders: ' + JSON.stringify(r3));

  // Now pin an unretired attempt (no worker in workers.json) to the currently installed 1.1.0 with a genuinely live reviewer -> MUST wait!
  atomicJson(path.join(oldVerDisp, 'pins.json'), { packRoot: installed110 });
  const r4 = await f.runInstall('v1.2.0');
  assert.equal(r4.outcome, 'waiting', 'MONO-1074: genuinely live workerless review on replaced pack must still hold: ' + JSON.stringify(r4));
  assert.ok(r4.holders.some(h => h.pid === 53001 && h.attempt === 'PRODB-992-a1'));
  // Ensure 1.2.0 directory is untouched while waiting:
  assert.equal(fs.existsSync(installed120), true);
});

test('MONO-1074: reproduces anonymized 7 (0.75.8) + 13 (0.75.9) historical archive cases without deleting collections', async t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1074-cases-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const productsRoot = path.join(tmp, 'orchestrator');
  const prod = path.join(productsRoot, 'mono-agent-workflow');
  const replacedPack = path.join(tmp, 'cache/mono/0.75.8');
  const olderPack = path.join(tmp, 'cache/mono/0.50.0');
  fs.mkdirSync(path.join(prod, 'consumed'), { recursive: true });
  fs.mkdirSync(replacedPack, { recursive: true });
  fs.mkdirSync(olderPack, { recursive: true });
  atomicJson(path.join(prod, 'workers.json'), {});

  const rows = [];
  const oldStart = 'Sun Dec  6 10:00:00 2026';
  const oldEpoch = Date.UTC(2026, 11, 6, 2, 0, 0);
  const newStart = 'Tue Dec 22 06:43:00 2026';
  const newEpoch = Date.UTC(2026, 11, 22, 6, 43, 0);

  // 7 cases from 21.12 (0.75.8): all 7 retired with retired.json + completed retire-plan.json, reused PIDs/PGIDs.
  for (let i = 1; i <= 7; i++) {
    const attemptName = `MONO-${800 + i}-a1`;
    const attDir = path.join(prod, 'consumed', attemptName);
    const dispDir = path.join(prod, 'dispatch', attemptName);
    fs.mkdirSync(path.join(attDir, 'collections'), { recursive: true });
    fs.mkdirSync(dispDir, { recursive: true });
    const pgid = 38000 + i * 10;
    atomicJson(path.join(dispDir, 'pins.json'), { packRoot: replacedPack });
    atomicJson(path.join(attDir, 'retired.json'), { issue: `MONO-${800 + i}`, attempt: 1, mode: 'closeout', retiredAt: '2026-12-20T00:00:00Z' });
    atomicJson(path.join(attDir, 'retire-plan.json'), { issue: `MONO-${800 + i}`, attempt: 1, completedAt: '2026-12-20T00:00:01Z' });
    atomicJson(path.join(attDir, 'collections/preflight-collect-1.json'), {
      collectionId: 'preflight-collect-1',
      reviewers: [{ pid: pgid, procStart: oldStart, procStartEpoch: oldEpoch, group: pgid, engine: 'claude' }],
    });
    rows.push(
      { pid: pgid, ppid: 1, group: pgid, state: 'S', procStart: newStart, procStartEpoch: newEpoch, command: '/Applications/1Password.app/Contents/MacOS/1Password' },
      { pid: pgid + 1, ppid: pgid, group: pgid, state: 'S', procStart: newStart, procStartEpoch: newEpoch + 1000, command: '/Applications/1Password.app/Contents/Frameworks/Helper' },
    );
  }

  // 13 cases across 11 attempts from 22.12 (0.75.9): 12 reviewer + 1 gate.
  // 10 retired attempts + 1 old manual-close attempt without retired.json (like MONO-291).
  // 12 records have foreign processes reusing the PGID (incl. XcodeBuildMCP + child node on PGID 39158);
  // 1 record has empty PGID (46707).
  for (let i = 1; i <= 10; i++) {
    const attemptName = `MONO-${900 + i}-a1`;
    const attDir = path.join(prod, 'consumed', attemptName);
    const dispDir = path.join(prod, 'dispatch', attemptName);
    fs.mkdirSync(path.join(attDir, 'collections'), { recursive: true });
    fs.mkdirSync(dispDir, { recursive: true });
    const pgid = i === 1 ? 39158 : i === 10 ? 46707 : 39200 + i * 10;
    atomicJson(path.join(dispDir, 'pins.json'), { packRoot: replacedPack });
    atomicJson(path.join(attDir, 'retired.json'), { issue: `MONO-${900 + i}`, attempt: 1, mode: 'closeout', retiredAt: '2026-12-21T00:00:00Z' });
    atomicJson(path.join(attDir, 'retire-plan.json'), { issue: `MONO-${900 + i}`, attempt: 1, completedAt: '2026-12-21T00:00:01Z' });
    const col = {
      collectionId: `preflight-collect-9-${i}`,
      ...(i === 1 ? { gate: { pid: pgid + 2, procStart: oldStart, procStartEpoch: oldEpoch, processGroup: pgid + 2 } } : {}),
      reviewers: [
        { pid: pgid, procStart: oldStart, procStartEpoch: oldEpoch, group: pgid, engine: 'claude' },
        ...(i === 2 ? [{ pid: pgid + 4, procStart: oldStart, procStartEpoch: oldEpoch, group: pgid + 4, engine: 'codex' }] : []),
      ],
    };
    atomicJson(path.join(attDir, 'collections/preflight-collect-1.json'), col);
    if (pgid !== 46707) {
      rows.push(
        { pid: pgid, ppid: 1, group: pgid, state: 'S', procStart: newStart, procStartEpoch: newEpoch, command: i === 1 ? '/usr/local/bin/xcodebuildmcp' : '/opt/homebrew/bin/uv' },
        { pid: pgid + 1, ppid: pgid, group: pgid, state: 'S', procStart: newStart, procStartEpoch: newEpoch + 1000, command: 'node /unrelated/child.mjs' },
      );
      if (i === 1) {
        rows.push({ pid: pgid + 3, ppid: 1, group: pgid + 2, state: 'S', procStart: newStart, procStartEpoch: newEpoch, command: '/Applications/Notion Calendar.app/Contents/MacOS/Notion Calendar' });
      }
      if (i === 2) {
        rows.push({ pid: pgid + 5, ppid: 1, group: pgid + 4, state: 'S', procStart: newStart, procStartEpoch: newEpoch, command: '/Applications/Notion Calendar.app/Contents/Frameworks/Helper' });
      }
    }
  }

  // 11th attempt: old attempt closed manually WITHOUT retired.json (like MONO-291),
  // with NO collection-running.json and a foreign process reusing its PGID (plus unknown/leaderless group).
  const manualAtt = path.join(prod, 'consumed/MONO-291-a1');
  const manualDisp = path.join(prod, 'dispatch/MONO-291-a1');
  fs.mkdirSync(path.join(manualAtt, 'collections'), { recursive: true });
  fs.mkdirSync(manualDisp, { recursive: true });
  atomicJson(path.join(manualDisp, 'pins.json'), { packRoot: replacedPack }); // worst case: even same packRoot!
  atomicJson(path.join(manualAtt, 'collections/preflight-collect-291.json'), {
    collectionId: 'preflight-collect-291',
    reviewers: [{ pid: 39990, procStart: 'Tue Nov 10 10:00:00 2026', procStartEpoch: Date.UTC(2026, 10, 10, 2, 0, 0), group: 39990, engine: 'claude' }],
  });
  rows.push({ pid: 39991, ppid: 1, group: 39990, state: 'S', procStart: newStart, procStartEpoch: newEpoch, command: 'node /unrelated/xcodebuildmcp-child.mjs' });

  // All 7 + 13 historical cases must yield ZERO holders without deleting any consumed/collections directory.
  assert.deepEqual(
    findReviewRoundHolders({
      productsRoot,
      replacedFolders: [replacedPack],
      readProcessTable: () => rows,
    }),
    [],
    'all 7 + 13 anonymized cases (including manual-close without retired.json and reused PGIDs) must yield zero holders',
  );

  // Also test lockTreeDead epoch-based foreign group member rejection (leaderless group started after stoppedEpoch or before leader).
  assert.equal(
    lockTreeDead(
      { pid: 39990, procStart: 'Tue Nov 10 10:00:00 2026', procStartEpoch: Date.UTC(2026, 10, 10, 2, 0, 0), stoppedEpoch: Date.UTC(2026, 10, 10, 2, 5, 0), processGroup: 39990 },
      { processes: rows },
    ),
    true,
    'lockTreeDead: leaderless PGID member started after stoppedEpoch is proven foreign',
  );

  // And verify a genuinely live workerless review round (no worker in workers.json, unretired, matching PID+start) IS still caught!
  const liveAtt = path.join(prod, 'consumed/MONO-999-a1');
  const liveDisp = path.join(prod, 'dispatch/MONO-999-a1');
  fs.mkdirSync(path.join(liveAtt, 'collections'), { recursive: true });
  fs.mkdirSync(liveDisp, { recursive: true });
  atomicJson(path.join(liveDisp, 'pins.json'), { packRoot: replacedPack });
  atomicJson(path.join(liveAtt, 'collections/preflight-collect-live.json'), {
    collectionId: 'preflight-collect-live',
    reviewers: [{ pid: 49999, procStart: newStart, procStartEpoch: newEpoch, group: 49999, engine: 'claude' }],
  });
  const liveRows = [...rows, { pid: 49999, ppid: 1, group: 49999, state: 'S', procStart: newStart, procStartEpoch: newEpoch, command: 'claude -p' }];
  const found = findReviewRoundHolders({
    productsRoot,
    replacedFolders: [replacedPack],
    readProcessTable: () => liveRows,
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].pid, 49999);
  assert.equal(found[0].attempt, 'MONO-999-a1');
  assert.equal(fs.existsSync(path.join(manualAtt, 'collections/preflight-collect-291.json')), true, 'historical collections left untouched');
});

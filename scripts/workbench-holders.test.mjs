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

import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from './test-fixtures/shard.mjs';
import { fileURLToPath } from 'node:url';
import {
  atomicJson,
  currentBootUuid,
  processGroupOf,
  processStart,
  readJson,
  withLock,
} from './runtime.mjs';
import { installPack } from './pack-install.mjs';
import { runDeploy } from './deploy.mjs';
import { startDeployCli } from './test-fixtures/cli-worker.mjs';
import { pinLegacyQaFixtureReports } from './test-fixtures/qa-publication.mjs';
import {
  archiveClosedOperation,
  checkOperationEntryBan,
  closeOperation,
  createOperation,
  inspectSessionTurnBoundary,
  readOperation,
  readOperationById,
  recordRollbackIntent,
  updateOperation,
} from './workbench-operation.mjs';
import {
  hasValidAdoption,
  operationPath,
  readPublication,
  recordAdoption,
} from './workbench-publication.mjs';
import { verifyWorkbenchRelease } from './workbench-install.mjs';
import { checkCodexCompatibility } from './orchestrator/launch.mjs';
import { fixtureGitEnv, fixtureProduct, registryPath } from './fixtures/workbench.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const BOOT_A = 'BOOT-T7-AAAAAAAA-1111-1111-1111-111111111111';
const FREQ = 1000n;
const makeClock = (sec, bootUuid = BOOT_A) => ({
  ticks: (BigInt(sec) * FREQ).toString(),
  freq: FREQ.toString(),
  bootUuid,
});

const H = 'a'.repeat(40);
const M = 'b'.repeat(40);
const OLD = 'e'.repeat(40);
const T = Date.parse('2026-12-21T10:00:00Z');
const cert = (head, issue = 'MONO-994') =>
  `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: https://github.com/test/product/pull/1`;

let deployCli;
before(async () => { deployCli = await startDeployCli(); });
after(async () => { await deployCli?.close(); });

function makeDeployPackFixture(t, { root: explicitRoot = null, home = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-t7-deploy-'));
  const root = explicitRoot ?? dir;
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(dir, 'fake.json');
  const config = path.join(dir, 'config.json');
  deployCli.register(file);
  const initial = {
    clock: T,
    head: H,
    merge: M,
    merged: false,
    files: [{ filename: 'scripts/pack-install.mjs', patch: '+ok' }],
    comments: [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${H}`, created_at: new Date(T - 1000).toISOString() }],
    reviewComments: [],
    reviews: [],
    checks: [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { commit: { oid: H } } }],
    threads: [],
    main: M,
    comparisons: {},
    commitConfigs: { [M]: {}, [OLD]: {} },
    calls: [],
    tags: { 'v1.2.0': M, 'v1.1.0': OLD },
  };
  fs.writeFileSync(file, JSON.stringify(initial));
  fs.writeFileSync(config, JSON.stringify({
    projectName: 'Проба',
    deploy: { targets: [{ kind: 'pack' }] },
    qa: { mode: 'terminal', install: [], start: 'true', ready: { command: 'true', identity: 'copy' }, data: { source: 'synthetic', description: 'fixture' }, forbiddenActions: ['no real writes'], beforeMerge: false },
  }));
  fs.writeFileSync(path.join(dir, 'gh'), deployCli.script);
  fs.chmodSync(path.join(dir, 'gh'), 0o755);
  const prevPath = process.env.PATH;
  const prevFixture = process.env.MONO_DEPLOY_FIXTURE;
  const prevHome = process.env.HOME;
  process.env.PATH = dir + path.delimiter + prevPath;
  process.env.MONO_DEPLOY_FIXTURE = file;
  if (home) process.env.HOME = home;
  t.after(() => {
    process.env.PATH = prevPath;
    if (prevFixture === undefined) delete process.env.MONO_DEPLOY_FIXTURE;
    else process.env.MONO_DEPLOY_FIXTURE = prevFixture;
    if (home) {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const mutate = fn => { const s = read(); fn(s); fs.writeFileSync(file, JSON.stringify(s)); };
  const request = { root, worktree: dir, config, repo: 'test/product', issue: 'MONO-994', head: H, certificate: cert(H) };
  const runFile = () => path.join(root, 'landing/deploy', `${request.head}.json`);
  const savedRun = () => JSON.parse(fs.readFileSync(runFile(), 'utf8'));
  const call = (command, extra = {}) => {
    if (['merge', 'outcome'].includes(command)) pinLegacyQaFixtureReports(root);
    return runDeploy(command, { ...request, target: 0, ...extra }, { now: () => read().clock, sleep: async () => {} });
  };
  return { dir, root, config, request, read, mutate, call, savedRun };
}

function makeFakeWorkbenchEnv(t, prefix = 'mono-t7-wb-') {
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
  const repo = path.join(tmp, 'repo');
  const binDir = path.join(tmp, 'bin');
  const cacheReleases = path.join(tmp, 'releases');
  for (const dir of [claude, depot, codex, root, prodB, product, productB, repo, binDir, cacheReleases]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const config = path.join(product, '.agents/mono-workflow.config.json');
  const configB = path.join(productB, '.agents/mono-workflow.config.json');
  atomicJson(config, {
    projectName: 'Mono Agent Workflow',
    linearTeam: 'Mono',
    qa: { beforeMerge: false },
  });
  atomicJson(configB, {
    projectName: 'Product B',
    linearTeam: 'ProdB',
    qa: { beforeMerge: false },
  });
  atomicJson(path.join(root, 'control.json'), { state: 'idle' });
  atomicJson(path.join(root, 'workers.json'), {});
  atomicJson(path.join(prodB, 'control.json'), { state: 'idle' });
  atomicJson(path.join(prodB, 'workers.json'), {});
  atomicJson(registryPath(root), [
    fixtureProduct(product, 'mono-agent-workflow', 0, 'Mono'),
    fixtureProduct(productB, 'product-b', 1, 'ProdB'),
  ]);

  const gitEnv = {
    ...fixtureGitEnv,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: gitEnv });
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
  const addTag = version => {
    fs.writeFileSync(path.join(repo, 'VERSION'), version + '\n');
    execFileSync('git', ['-C', repo, 'add', '.'], { env: gitEnv });
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'release ' + version], { env: gitEnv });
    execFileSync('git', ['-C', repo, 'tag', 'v' + version], { env: gitEnv });
    const sha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { env: gitEnv, encoding: 'utf8' }).trim();
    const folder = path.join(cacheReleases, version);
    fs.mkdirSync(folder, { recursive: true });
    execFileSync('tar', ['-xf', '-', '-C', folder], {
      input: execFileSync('git', ['archive', 'v' + version], { cwd: repo, env: gitEnv, maxBuffer: 32 * 1024 * 1024 }),
    });
    releases['v' + version] = { tag: 'v' + version, version, sha, folder };
  };
  addTag('1.1.0');
  addTag('1.2.0');
  addTag('1.3.0');
  atomicJson(path.join(tmp, 'releases.json'), releases);
  atomicJson(path.join(tmp, 'fault.json'), {});
  const callsLog = path.join(tmp, 'calls.jsonl');

  const env = {
    ...process.env,
    HOME: home,
    CODEX_HOME: codex,
    PATH: binDir + path.delimiter + process.env.PATH,
    FAKE_RELEASES: path.join(tmp, 'releases.json'),
    FAKE_FAULT: path.join(tmp, 'fault.json'),
    FAKE_CALLS: callsLog,
    MONO_DISABLE_TEMP_AGENT: '1',
  };
  const fakeCli = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const tool=path.basename(process.argv[1]),args=process.argv.slice(2);
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const write=(f,v)=>{fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,JSON.stringify(v,null,2)+'\\n')};
const releases=read(process.env.FAKE_RELEASES);
const fault=fs.existsSync(process.env.FAKE_FAULT)?read(process.env.FAKE_FAULT):{};
const profile=tool==='claude'?(process.env.CLAUDE_CONFIG_DIR||path.join(process.env.HOME,'.claude')):process.env.CODEX_HOME;
fs.appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ tool, args, profile }) + '\\n');
const installed=()=>{if(tool==='claude')return read(path.join(profile,'plugins/installed_plugins.json')).plugins['mono@mono-marketplace'][0].installPath; const v=/ref = "([^"]+)"/.exec(fs.readFileSync(path.join(profile,'config.toml'),'utf8'))[1];return path.join(profile,'plugins/cache/mono-marketplace/mono',releases[v].version)};
if(tool==='claude' && args.includes('auth') && args.includes('status')){
  const outLoggedIn = !(fault.claudeLoggedOut === true || (typeof fault.claudeLoggedOut === 'string' && profile.endsWith(fault.claudeLoggedOut)));
  console.log(JSON.stringify({ loggedIn: outLoggedIn, authMethod: outLoggedIn ? 'claude.ai' : 'none' }));
  process.exit(outLoggedIn ? 0 : 1);
}
if(tool==='codex' && args[0]==='login' && args[1]==='status'){
  if(fault.codexLoggedOut){console.log('Not logged in');process.exit(1)}
  console.log('Logged in using ChatGPT');process.exit(0);
}
if(args[0]==='-p'&&tool==='claude'){
  if(fault.freshFailAt && (fault.freshFailAt===profile || profile.endsWith(fault.freshFailAt))){process.stderr.write('simulated fresh failure\\n');process.exit(1)}
  console.log(JSON.stringify({type:'system',subtype:'init',plugins:[{name:'mono',path:installed(),source:'mono@mono-marketplace'}],skills:['mono:ship']}));
  console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'OK'}));
  process.exit(0);
}
if(args[0]==='exec'){
  if(fault.freshFailAt==='codex'){process.stderr.write('simulated codex fresh failure\\n');process.exit(1)}
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({skill:'mono:ship',path:path.join(installed(),'skills/ship/SKILL.md')})}}));
  process.exit(0);
}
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
if(args[1]==='marketplace'){if(args[2]==='remove'){if(fs.existsSync(path.join(profile,'config.toml')))fs.unlinkSync(path.join(profile,'config.toml'));if(fault.codexWipeOnRemove){fs.rmSync(path.join(profile,'plugins/cache/mono-marketplace/mono'),{recursive:true,force:true})}process.exit(0)}const ref=args[args.indexOf('--ref')+1];if(fault.codexMarketplaceAddFail===true || fault.codexMarketplaceAddFail===ref){process.stderr.write('simulated codex marketplace add failure for '+ref+'\\n');process.exit(1)}fs.mkdirSync(profile,{recursive:true});fs.writeFileSync(path.join(profile,'config.toml'),'[marketplaces.mono-marketplace]\\nsource_type = "git"\\nsource = "https://github.com/darkdepot/mono.git"\\nref = "'+ref+'"\\n');process.exit(0)}
if(args[1]==='list'){if(fault.codexListFail){process.stderr.write('simulated codex list error\\n');process.exit(1)}let list=[];if(fs.existsSync(path.join(profile,'config.toml'))){const f=installed();if(fs.existsSync(f))list=[{pluginId:'mono@mono-marketplace',enabled:true,version:fs.readFileSync(path.join(f,'VERSION'),'utf8').trim(),source:{source:'local',path:f}}]}console.log(JSON.stringify({installed:list}));process.exit(0)}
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
  const watcherCalls = [];
  let customRestartWatcher = async (folder, opts, desired) => {
    watcherCalls.push({ folder, root: opts.root, version: desired.version });
  };

  const setFault = obj => atomicJson(path.join(tmp, 'fault.json'), obj ?? {});
  const readCalls = () => fs.existsSync(callsLog)
    ? fs.readFileSync(callsLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    : [];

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
    restartWatcher: (folder, opts, desired) => customRestartWatcher(folder, opts, desired),
    ...hostOverrides,
  });

  return {
    tmp, home, claude, depot, codex, products, root, prodB, product, repo, config, releases, binDir, env, watcherCalls,
    setFault,
    readCalls,
    setHostProcesses: fn => { hostProcesses = fn; },
    setHostCwdOf: fn => { hostCwdOf = fn; },
    setRestartWatcher: fn => { customRestartWatcher = fn; },
    runInstall,
  };
}

test('T7.1: Complete Deploy operation-state table — waiting, collecting, closed collected, closed rollback (even if packResult says installed), stopped/missing, and legacy no-opId', async t => {
  const f = makeDeployPackFixture(t);
  await f.call('merge');
  const boot = currentBootUuid() ?? BOOT_A;
  const basePlaces = [{ place: '/tmp/fake-profile', kind: 'claude', verified: true, expected: '1.2.0', actual: '1.2.0' }];

  // 1. Open operation BEFORE readyAt (prep, waiting, rollback-incomplete, decided without readyAt, pause-restore-failed) -> { state: 'waiting', outcome: null, open: true }, run stays open!
  for (const [label, patch] of [
    ['waiting', { phase: 'waiting', outcome: null, readyAt: null }],
    ['rollback-incomplete', { phase: 'rollback', outcome: 'rollback-incomplete', readyAt: null, reason: 'возврат не завершён' }],
    ['decided-no-readyAt', { phase: 'ready', outcome: 'installed', readyAt: null }],
    ['pause-restore-failed', { phase: 'ready', outcome: 'pause-restore-failed', readyAt: null, reason: 'паузу вернуть не удалось' }],
  ]) {
    const opId = `op-pre-ready-${label}`;
    atomicJson(operationPath(f.root), {
      schema: 1,
      id: opId,
      tag: 'v1.2.0',
      version: '1.2.0',
      open: true,
      collected: false,
      bootUuid: boot,
      ...patch,
    });
    const r = await f.call('outcome', {
      packResult: { outcome: 'installed', operationId: opId, places: basePlaces },
    });
    assert.equal(r.state, 'waiting', `${label}: Deploy must return waiting before readyAt: ${JSON.stringify(r)}`);
    assert.equal(r.outcome, null);
    assert.equal(r.open, true);
    assert.equal(f.savedRun().closedAt, undefined, `${label}: Deploy run must stay open`);
    assert.equal(r.projectUpdateAllowed, undefined);
    fs.unlinkSync(operationPath(f.root));
  }

  // 2. Open operation AFTER readyAt (collecting) -> { state: 'collecting', outcome: null, open: true }, run stays open!
  const opCollect = 'op-collecting-1';
  atomicJson(operationPath(f.root), {
    schema: 1,
    id: opCollect,
    tag: 'v1.2.0',
    version: '1.2.0',
    open: true,
    phase: 'collecting',
    outcome: 'installed',
    readyAt: new Date(T).toISOString(),
    collected: false,
    bootUuid: boot,
  });
  const rCollect = await f.call('outcome', {
    packResult: { outcome: 'installed', operationId: opCollect, places: basePlaces },
  });
  assert.equal(rCollect.state, 'collecting', JSON.stringify(rCollect));
  assert.equal(rCollect.outcome, null);
  assert.equal(rCollect.open, true);
  assert.equal(f.savedRun().closedAt, undefined, 'collecting must never close release');
  fs.unlinkSync(operationPath(f.root));

  // 3. Missing operation record for given operationId -> { state: 'stopped', outcome: null, open: true }!
  const rMissing = await f.call('outcome', {
    packResult: { outcome: 'installed', operationId: 'op-does-not-exist', places: basePlaces },
  });
  assert.equal(rMissing.state, 'stopped', JSON.stringify(rMissing));
  assert.equal(rMissing.outcome, null);
  assert.equal(rMissing.open, true);
  assert.equal(f.savedRun().closedAt, undefined);

  // 4. Closed operation with outcome 'not-installed' -> { state: 'stopped', outcome: null, open: true }!
  const opNotInst = 'op-closed-not-installed';
  archiveClosedOperation(f.root, {
    schema: 1,
    id: opNotInst,
    tag: 'v1.2.0',
    open: false,
    phase: 'closed',
    outcome: 'not-installed',
    collected: false,
    reason: 'отменено до замен',
  });
  const rNotInst = await f.call('outcome', {
    packResult: { outcome: 'installed', operationId: opNotInst, places: basePlaces },
  });
  assert.equal(rNotInst.state, 'stopped', JSON.stringify(rNotInst));
  assert.equal(rNotInst.outcome, null);
  assert.equal(rNotInst.open, true);
  assert.equal(f.savedRun().closedAt, undefined);

  // 5. Closed operation with outcome 'rolled-back' EVEN WHEN packResult says 'installed' -> closes with «откатили»!
  const opRb = 'op-closed-rolled-back';
  archiveClosedOperation(f.root, {
    schema: 1,
    id: opRb,
    tag: 'v1.2.0',
    open: false,
    phase: 'closed',
    outcome: 'rolled-back',
    collected: true,
    readyAt: new Date(T).toISOString(),
  });
  const rRb = await f.call('outcome', {
    packResult: { outcome: 'installed', operationId: opRb, places: basePlaces },
  });
  assert.equal(rRb.state, 'closed', JSON.stringify(rRb));
  assert.equal(rRb.outcome, 'откатили');
  assert.ok(f.savedRun().closedAt, 'closed rollback must close Deploy run');

  // 6. Fresh Deploy run: closed operation with collected: true & outcome: 'installed' -> closes with «выкатили и проверили»!
  const f2 = makeDeployPackFixture(t);
  await f2.call('merge');
  const opOk = 'op-closed-collected-ok';
  archiveClosedOperation(f2.root, {
    schema: 1,
    id: opOk,
    tag: 'v1.2.0',
    open: false,
    phase: 'closed',
    outcome: 'installed',
    collected: true,
    readyAt: new Date(T).toISOString(),
  });
  const rOk = await f2.call('outcome', {
    packResult: { outcome: 'installed', operationId: opOk, places: basePlaces },
  });
  assert.equal(rOk.state, 'closed', JSON.stringify(rOk));
  assert.equal(rOk.outcome, 'выкатили и проверили');
  assert.equal(rOk.projectUpdateAllowed, true);
  assert.ok(f2.savedRun().closedAt);
});

test('T7.2: Live Codex Stand Rows 1-7 (non-П4) — holder rollback-incomplete, by-places recognition, no second replacement of returned profile, mixed place pause preservation across all 4 sites, and check-admission', async t => {
  const f = makeFakeWorkbenchEnv(t, 'mono-t7-stand-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));

  // Stand Row 7: --check-admission with live Codex -> admitted, 0 replacements.
  const callsBefore7 = f.readCalls().length;
  f.setHostProcesses(() => [{ pid: 9001, command: 'codex', state: 'S', procStart: 's1' }]);
  const r7 = await f.runInstall('v1.2.0', { checkAdmission: true });
  assert.equal(r7.outcome, 'admitted', JSON.stringify(r7));
  assert.equal(f.readCalls().slice(callsBefore7).filter(c => ['update', 'install', 'add'].includes(c.args[1])).length, 0);
  f.setHostProcesses(() => []);

  // Stand Row 1: Pointer switched, verification (watcher) fails, live Codex appears -> rollback-incomplete,
  // 0 replacement commands after Codex appears, progress outcome & readyAt empty, halt & product locks kept!
  let codexLive = false;
  f.setHostProcesses(() => codexLive ? [{ pid: 9002, command: 'codex', state: 'S', procStart: 's2' }] : []);
  let callsAtCodexAppear = 0;
  f.setRestartWatcher(async (folder, opts, desired) => {
    if (desired.version === '1.2.0') {
      codexLive = true;
      callsAtCodexAppear = f.readCalls().length;
      throw new Error('watcher boom after switch');
    }
  });
  const row1 = await f.runInstall('v1.2.0');
  assert.equal(row1.outcome, 'rollback-incomplete', 'Row 1: ' + JSON.stringify(row1));
  assert.equal(
    f.readCalls().slice(callsAtCodexAppear).filter(c => ['update', 'install', 'add'].includes(c.args[1])).length,
    0,
    'Row 1: zero replacement commands after Codex appears',
  );
  const op1 = readOperation(f.root);
  assert.equal(op1.outcome, 'rollback-incomplete');
  assert.equal(op1.readyAt, null);
  assert.equal(readJson(path.join(f.root, 'landing/install/v1.2.0.progress.json')).outcome, undefined);
  assert.equal(readJson(path.join(f.root, 'control.json')).halt, true, 'Row 1: Mono halt must stay active');
  assert.equal(fs.existsSync(path.join(f.prodB, 'launch.lock')), true, 'Row 1: prodB launch.lock must stay standing');
  assert.equal(fs.existsSync(path.join(f.prodB, 'dispatch.lock')), true, 'Row 1: prodB dispatch.lock must stay standing');
  const rbPubNum = op1.rollbackIntent.publicationNumber;
  const rbAttempt = op1.rollbackIntent.attempt;

  // Stand Row 2: Old pointer on disk + still-new places on disk; installer launched TWICE while Codex is live ->
  // recognizes state by places (`still-new`), keeps same N+1 & attempt, 0 replacement commands, halt stays active!
  const priorReadyBytes = fs.readFileSync(path.join(f.root, 'workbench/ready.json'), 'utf8');
  const prog120 = readJson(path.join(f.root, 'landing/install/v1.2.0.progress.json'));
  fs.writeFileSync(path.join(f.root, 'workbench/ready.json'), prog120.workbench.previous);
  f.setRestartWatcher(async () => {});
  for (let repeat = 0; repeat < 2; repeat++) {
    const beforeCalls = f.readCalls().length;
    const row2 = await f.runInstall('v1.2.0');
    assert.equal(row2.outcome, 'rollback-incomplete', `Row 2 repeat ${repeat}: ` + JSON.stringify(row2));
    assert.equal(
      f.readCalls().slice(beforeCalls).filter(c => ['update', 'install', 'add'].includes(c.args[1])).length,
      0,
      `Row 2 repeat ${repeat}: zero replacement commands while Codex live`,
    );
    const op2 = readOperation(f.root);
    assert.equal(op2.rollbackIntent.publicationNumber, rbPubNum, 'Row 2: publication number N+1 must stay unchanged');
    assert.equal(op2.rollbackIntent.attempt, rbAttempt, 'Row 2: rollback attempt must stay unchanged');
    assert.ok(op2.placeStates?.some(s => s.state === 'still-new'), 'Row 2: places recognized as still-new on disk: ' + JSON.stringify(op2.placeStates));
    assert.equal(readJson(path.join(f.root, 'control.json')).halt, true, 'Row 2: repeat never clears halt');
  }

  // Stand Row 5 + Site 1 check: corrupt one cache file -> mixed state; launching ANOTHER tag (v1.3.0) while
  // rollback is incomplete MUST NOT clear halt or product locks!
  const claudeCache120 = path.join(f.claude, 'plugins/cache/mono-marketplace/mono/1.2.0/VERSION');
  const savedVerBytes = fs.readFileSync(claudeCache120, 'utf8');
  fs.writeFileSync(claudeCache120, 'corrupt-mixed\n');
  const row5 = await f.runInstall('v1.3.0');
  assert.equal(row5.outcome, 'rollback-incomplete', 'Row 5: launching another tag resumes incomplete rollback and stays blocked while Codex live: ' + JSON.stringify(row5));
  assert.ok(row5.placeStates?.some(s => s.place === f.claude && s.state === 'mixed'), 'Row 5: corrupted place classified as mixed: ' + JSON.stringify(row5.placeStates));
  assert.equal(readJson(path.join(f.root, 'control.json')).halt, true, 'Row 5: halt stays active on different-tag launch');
  fs.writeFileSync(claudeCache120, savedVerBytes);
  fs.writeFileSync(path.join(f.root, 'workbench/ready.json'), priorReadyBytes);

  // Stand Row 3 + Row 4: Codex departs -> rollback completes cleanly, every place returned ONCE, fresh sessions run,
  // pointer restored, bans released!
  codexLive = false;
  const beforeRow3 = f.readCalls().length;
  const row3 = await f.runInstall('v1.2.0');
  assert.equal(row3.outcome, 'rolled-back', 'Row 3: ' + JSON.stringify(row3));
  assert.ok(row3.places.every(p => p.actual === '1.1.0' && p.verified));
  assert.equal(readJson(path.join(f.root, 'control.json')).halt ?? false, false);
  assert.equal(fs.existsSync(path.join(f.prodB, 'launch.lock')), false);
  assert.equal(fs.existsSync(path.join(f.prodB, 'dispatch.lock')), false);
  const row3Updates = f.readCalls().slice(beforeRow3).filter(c => c.tool === 'claude' && c.args[1] === 'update');
  assert.equal(row3Updates.filter(c => c.profile === f.claude).length, 1, 'Row 3: profile 1 replaced once');
  assert.equal(row3Updates.filter(c => c.profile === f.depot).length, 1, 'Row 3: profile 2 replaced once');

  // Stand Row 4: Holder appears AFTER profile 1 is already returned during rollback ->
  // `placeStates` names profile 1 as `returned` and profile 2 as `still-new`; on resume profile 1 gets 0 second updates!
  f.setRestartWatcher(async (folder, opts, desired) => {
    if (desired.version === '1.2.0') throw new Error('trigger rollback for row 4');
  });
  let triggerRow4Holder = true;
  f.setHostProcesses(() => {
    const p1Reg = readJson(path.join(f.claude, 'plugins/installed_plugins.json')).plugins['mono@mono-marketplace']?.[0];
    const p2Reg = readJson(path.join(f.depot, 'plugins/installed_plugins.json')).plugins['mono@mono-marketplace']?.[0];
    // Trigger Codex holder right after profile 1 returned to 1.1.0 while profile 2 is still 1.2.0!
    if (triggerRow4Holder && p1Reg?.version === '1.1.0' && p2Reg?.version === '1.2.0') {
      return [{ pid: 9004, command: 'codex', state: 'S', procStart: 's4' }];
    }
    return [];
  });
  const row4 = await f.runInstall('v1.2.0');
  assert.equal(row4.outcome, 'rollback-incomplete', 'Row 4: ' + JSON.stringify(row4));
  assert.ok(row4.placeStates?.some(s => s.place === f.claude && s.state === 'returned'), 'Row 4: profile 1 must be named returned: ' + JSON.stringify(row4.placeStates));
  assert.ok(row4.placeStates?.some(s => s.place === f.depot && s.state === 'still-new'), 'Row 4: profile 2 must be named still-new: ' + JSON.stringify(row4.placeStates));
  assert.equal(readJson(path.join(f.root, 'control.json')).halt, true);

  triggerRow4Holder = false;
  f.setRestartWatcher(async () => {});
  const beforeRow4Resume = f.readCalls().length;
  const row4Done = await f.runInstall('v1.2.0');
  assert.equal(row4Done.outcome, 'rolled-back', 'Row 4 resume: ' + JSON.stringify(row4Done));
  const row4ResumeUpdates = f.readCalls().slice(beforeRow4Resume).filter(c => c.tool === 'claude' && c.args[1] === 'update');
  assert.equal(row4ResumeUpdates.filter(c => c.profile === f.claude).length, 0, 'Row 4: already-returned profile 1 must NOT be replaced a second time');
  assert.equal(row4ResumeUpdates.filter(c => c.profile === f.depot).length, 1, 'Row 4: profile 2 replaced once');

  // Stand Row 6: Verify rollback publication N+1 invalidates prior publication adoption.
  const pubAfterRb = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pubAfterRb.version, '1.1.0');
  assert.equal(pubAfterRb.ready, true);
  assert.equal(
    hasValidAdoption({ root: f.root, publication: pubAfterRb, profile: 'claude', claudeId: '11111111-1111-4111-8111-111111111111' }),
    false,
    'Row 6: prior adoption is not valid for rollback publication N+1',
  );
});

test('T7.3: Stand Row 8 (revoked login with mixed place) & Stand Row 9 (retained profile mandatory fresh session on rollback)', async t => {
  // --- Stand Row 8: Revoked login with mixed place ---
  const f = makeFakeWorkbenchEnv(t, 'mono-t7-login-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));

  // Create mixed state by failing rollback mid-way (watcher boom + login revoked).
  let loginActive = false;
  let freshCalls = 0;
  f.setRestartWatcher(async (folder, opts, desired) => {
    if (desired.version === '1.2.0') throw new Error('trigger rollback with revoked login');
  });
  const rNoLogin1 = await f.runInstall('v1.2.0', {
    checkLogin: ({ place }) => loginActive ? { ok: true } : { ok: false, reason: 'нужен вход для ' + place.place },
    onBeforeFresh: () => { freshCalls++; },
  });
  assert.equal(rNoLogin1.outcome, 'rollback-incomplete', 'Row 8 pass 1: ' + JSON.stringify(rNoLogin1));
  assert.match(rNoLogin1.reason, /нужен вход/u);
  assert.equal(freshCalls, 0, 'Row 8 pass 1: zero fresh calls when login revoked (places reconciled first, then login checked)');
  assert.ok(rNoLogin1.placeStates?.every(s => s.state === 'returned'), 'Row 8 pass 1: all mixed places reconciled on disk without needing login: ' + JSON.stringify(rNoLogin1.placeStates));
  assert.equal(readJson(path.join(f.root, 'control.json')).halt, true, 'Row 8 pass 1: pause stays standing');
  assert.equal(fs.existsSync(path.join(f.prodB, 'launch.lock')), true);

  // Pass 2: STILL without login -> 0 replacement commands, 0 fresh calls, pause stays standing!
  const beforePass2 = f.readCalls().length;
  f.setRestartWatcher(async () => {});
  const rNoLogin2 = await f.runInstall('v1.2.0', {
    checkLogin: ({ place }) => loginActive ? { ok: true } : { ok: false, reason: 'нужен вход для ' + place.place },
    onBeforeFresh: () => { freshCalls++; },
  });
  assert.equal(rNoLogin2.outcome, 'rollback-incomplete', 'Row 8 pass 2: ' + JSON.stringify(rNoLogin2));
  assert.match(rNoLogin2.reason, /нужен вход/u);
  assert.equal(f.readCalls().slice(beforePass2).filter(c => ['update', 'install', 'add'].includes(c.args[1])).length, 0, 'Row 8 pass 2: replacement must NOT repeat');
  assert.equal(freshCalls, 0, 'Row 8 pass 2: zero fresh calls without login');
  assert.equal(readJson(path.join(f.root, 'control.json')).halt, true);

  // Pass 3: Login returns -> 0 replacement commands, fresh runs on ALL places, rollback completes & bans released!
  loginActive = true;
  const beforePass3 = f.readCalls().length;
  const rLoginOk = await f.runInstall('v1.2.0', {
    checkLogin: () => ({ ok: true }),
    onBeforeFresh: () => { freshCalls++; },
  });
  assert.equal(rLoginOk.outcome, 'rolled-back', 'Row 8 pass 3: ' + JSON.stringify(rLoginOk));
  assert.equal(f.readCalls().slice(beforePass3).filter(c => ['update', 'install', 'add'].includes(c.args[1])).length, 0, 'Row 8 pass 3: replacement must NOT repeat after login returns');
  assert.equal(freshCalls, 3, 'Row 8 pass 3: fresh session runs in all 3 places once login returns');
  assert.equal(readJson(path.join(f.root, 'control.json')).halt ?? false, false);
  assert.equal(fs.existsSync(path.join(f.prodB, 'launch.lock')), false);

  // --- Stand Row 9: Retained profile (only in prior ready.json) MUST pass fresh session on rollback ---
  const f9 = makeFakeWorkbenchEnv(t, 'mono-t7-retained-');
  const extraProfile = path.join(f9.home, '.claude-extra');
  fs.mkdirSync(extraProfile, { recursive: true });
  atomicJson(path.join(extraProfile, 'settings.json'), {});
  atomicJson(path.join(extraProfile, 'plugins/installed_plugins.json'), { version: 2, plugins: {} });

  // Install v1.1.0 with 3 Claude profiles (.claude, .claude-depot, .claude-extra).
  const r9Init = await f9.runInstall('v1.1.0', { profiles: [f9.depot, extraProfile] });
  assert.equal(r9Init.outcome, 'installed', JSON.stringify(r9Init));

  // Start v1.2.0 with extraProfile, fail mid-way, then resume removing extraProfile (making it `retained`),
  // and fail fresh session ONLY in extraProfile!
  f9.setRestartWatcher(async (folder, opts, desired) => {
    if (desired.version === '1.2.0') throw new Error('trigger rollback with retained');
  });
  // Fail fresh on extraProfile during rollback -> rollback-incomplete, pause & locks stay standing!
  const retainedFreshSeen = [];
  f9.setFault({ freshFailAt: '.claude-extra' });
  // Trigger initial rollback with extraProfile retained via progress.workbench.retained!
  // Simulate partial interrupted v1.2.0 then resume with --remove-place extraProfile so retireWorkbenchPlaces marks it retained.
  f9.setHostProcesses(() => []);
  const r9Fail = await f9.runInstall('v1.2.0', {
    profiles: [f9.depot, extraProfile],
    onBeforeFresh: ({ place, retained }) => { if (retained) retainedFreshSeen.push(place.place); },
  });
  // On first attempt with extraProfile still active, extraProfile fresh failure stops rollback with rollback-incomplete in operation.json & standing bans!
  assert.equal(r9Fail.code, 1, 'Row 9 prep: ' + JSON.stringify(r9Fail));
  assert.equal(readOperation(f9.root)?.outcome, 'rollback-incomplete', 'Row 9 prep: operation.json must record rollback-incomplete');
  assert.equal(readJson(path.join(f9.root, 'control.json')).halt, true, 'Row 9 prep: pause stays standing');

  // Now resume with --remove-place extraProfile -> retireWorkbenchPlaces moves extraProfile to `retained`,
  // while freshFailAt STILL fails fresh session on extraProfile!
  const r9RetainedFail = await f9.runInstall('v1.2.0', {
    profiles: [f9.depot],
    removePlaces: [extraProfile],
    onBeforeFresh: ({ place, retained }) => { if (retained) retainedFreshSeen.push(place.place); },
  });
  assert.equal(r9RetainedFail.outcome, 'rollback-incomplete', 'Row 9: failing fresh session in retained profile must yield rollback-incomplete: ' + JSON.stringify(r9RetainedFail));
  assert.match(r9RetainedFail.reason, /сохранённого профиля/u);
  assert.ok(retainedFreshSeen.includes(extraProfile), 'Row 9: fresh session MUST be attempted on retained profile');
  assert.equal(readJson(path.join(f9.root, 'control.json')).halt, true, 'Row 9: halt must stay standing when retained fresh fails');
  assert.equal(fs.existsSync(path.join(f9.prodB, 'launch.lock')), true);

  // Fix retained profile and re-run -> fresh session passes on retained profile -> rollback finishes & bans released!
  f9.setFault({});
  f9.setRestartWatcher(async () => {});
  const r9Done = await f9.runInstall('v1.2.0', {
    profiles: [f9.depot],
    removePlaces: [extraProfile],
  });
  assert.equal(r9Done.outcome, 'rolled-back', 'Row 9 recovery: ' + JSON.stringify(r9Done));
  assert.equal(readJson(path.join(f9.root, 'control.json')).halt ?? false, false);
  assert.equal(fs.existsSync(path.join(f9.prodB, 'launch.lock')), false);
});

test('T7.4: Live Codex П4 = «да» (Probe 42) — live Codex never blocks forward/rollback, watcherPackRoot from Claude Mono tree, verifyWorkbenchRelease passes, П5 incompatibility blocks Codex worker until upgraded', async t => {
  const f = makeFakeWorkbenchEnv(t, 'mono-t7-p4-');
  // Initial baseline v1.1.0 with Codex installed on 1.1.0.
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));
  const codexCache110 = path.join(f.codex, 'plugins/cache/mono-marketplace/mono/1.1.0/VERSION');
  assert.equal(fs.readFileSync(codexCache110, 'utf8').trim(), '1.1.0');

  // Keep Codex LIVE the entire time!
  let codexLive = true;
  f.setHostProcesses(() => codexLive ? [{ pid: 9100, command: 'codex', state: 'S', procStart: 's-codex' }] : []);

  // 1. Forward upgrade to v1.2.0 with П4 = «да» & П5 (`codexIncompatibleWithPrior: true`):
  // Workbench finishes cleanly, Codex folder untouched at 1.1.0, «Codex отложен», watcher uses Claude Mono tree!
  f.watcherCalls.length = 0;
  const r2 = await f.runInstall('v1.2.0', {
    codexOutsideWorkbench: true,
    codexIncompatibleWithPrior: true,
  });
  assert.equal(r2.outcome, 'installed', 'П4 forward with live Codex must succeed: ' + JSON.stringify(r2));
  assert.equal(r2.codexDeferred, true);
  assert.equal(r2.codexDeferredReason, 'Codex отложен');
  assert.equal(fs.readFileSync(codexCache110, 'utf8').trim(), '1.1.0', 'П4: Codex 1.1.0 folder untouched');
  assert.equal(fs.existsSync(path.join(f.codex, 'plugins/cache/mono-marketplace/mono/1.2.0')), false, 'П4: Codex 1.2.0 must NOT be installed while Codex is live');
  assert.ok(f.watcherCalls.length > 0 && f.watcherCalls.every(w => !w.folder.startsWith(f.codex)),
    'П4: watchers must launch from explicit verified Claude Mono tree, never Codex clone: ' + JSON.stringify(f.watcherCalls));
  const op2 = readOperationById(f.root, r2.operationId);
  assert.equal(op2.codexOutsideWorkbench, true);
  assert.equal(op2.codexDeferred, true);
  assert.equal(op2.codexDeferredReason, 'Codex отложен');
  assert.ok(op2.watcherPackRoot && !op2.watcherPackRoot.startsWith(f.codex));

  // verifyWorkbenchRelease (executed from the installed 1.2.0 pack) MUST pass with deferred Codex under П4!
  const relCheckScript = `
    import { verifyWorkbenchRelease } from ${JSON.stringify(path.join(r2.workbench.packRoots.claude, 'scripts/workbench-install.mjs'))};
    verifyWorkbenchRelease(
      { home: ${JSON.stringify(f.home)}, root: ${JSON.stringify(f.root)}, config: ${JSON.stringify(f.config)}, required: true },
      ${JSON.stringify(r2)},
      '1.2.0',
      ${JSON.stringify(f.releases['v1.2.0'].sha)},
    );
    console.log('OK');
  `;
  const relCheck = spawnSync(process.execPath, ['--input-type=module', '-e', relCheckScript], {
    env: { ...f.env, HOME: f.home, CODEX_HOME: f.codex },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(relCheck.status, 0, 'П4: verifyWorkbenchRelease must accept deferred Codex: ' + relCheck.stdout + relCheck.stderr);

  // П5 incompatibility gate: Codex worker launch is REFUSED while publication marks incompatibility and Codex is deferred!
  assert.throws(
    () => checkCodexCompatibility({ root: f.prodB, monoRoot: f.root, home: f.home, transport: 'codex-cli', packVersion: '1.1.0' }),
    /Codex отложен.*несовместимы/u,
    'П5: incompatible deferred Codex worker launch must be refused',
  );
  // Claude workers are unaffected by П5!
  assert.equal(
    checkCodexCompatibility({ root: f.prodB, monoRoot: f.root, home: f.home, transport: 'claude-cli', packVersion: '1.2.0' }).allowed,
    true,
  );

  // 2. Probe 42 rollback with live Codex under П4 = «да»: Workbench rolls back to 1.2.0 cleanly without touching Codex!
  f.setRestartWatcher(async (folder, opts, desired) => {
    if (desired.version === '1.3.0') throw new Error('trigger П4 rollback');
  });
  const r3Rb = await f.runInstall('v1.3.0', { codexOutsideWorkbench: true });
  assert.equal(r3Rb.outcome, 'rolled-back', 'П4 rollback with live Codex must succeed: ' + JSON.stringify(r3Rb));
  assert.equal(r3Rb.codexDeferred, true);
  assert.equal(fs.readFileSync(codexCache110, 'utf8').trim(), '1.1.0', 'П4 rollback: Codex remains untouched at 1.1.0');
  f.setRestartWatcher(async () => {});

  // 3. Codex closes -> next Deploy of v1.2.0 upgrades Codex after collection closes, clears codexDeferred, and lifts П5 block!
  codexLive = false;
  const r2CodexUp = await f.runInstall('v1.2.0', {
    codexOutsideWorkbench: true,
    codexIncompatibleWithPrior: true,
  });
  assert.equal(r2CodexUp.outcome, 'installed', 'П4 follow-up after Codex closes: ' + JSON.stringify(r2CodexUp));
  assert.equal(r2CodexUp.codexDeferred, false);
  assert.equal(r2CodexUp.codexStatus, 'updated');
  assert.equal(fs.existsSync(path.join(f.codex, 'plugins/cache/mono-marketplace/mono/1.2.0')), true, 'Codex upgraded once zero Codex processes run');
  assert.equal(
    checkCodexCompatibility({ root: f.prodB, monoRoot: f.root, home: f.home, transport: 'codex-cli', packVersion: '1.2.0' }).allowed,
    true,
    'П5: Codex worker launch allowed once Codex upgraded to 1.2.0',
  );
});

test('T7.5: Probes 19, 21, 27, 29 — Crash resume rows (intent-without-phase, post-decision 0 replacements, post-readyAt missing outcome), U5 non-polling turn boundary, and post-unhalt pre-readyAt role entry block', async t => {
  const f = makeFakeWorkbenchEnv(t, 'mono-t7-p19-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));

  // --- Probe 19 row 2: crash between recordRollbackIntent and writing progress.phase = 'rollback' ---
  // Run v1.2.0 and simulate crash right after decision (row 4) first, AND test row 2 separately!
  let crashBetweenDecisionAndReadyAt = true;
  const rCrashDec = await f.runInstall('v1.2.0', {
    onBeforeBanStep: async ({ step }) => {
      if (crashBetweenDecisionAndReadyAt && step === 'write-readyAt') {
        throw new Error('simulated crash between ban release and readyAt');
      }
    },
  });
  assert.equal(rCrashDec.outcome, 'stopped', JSON.stringify(rCrashDec));
  const opAfterCrash = readOperation(f.root);
  assert.equal(opAfterCrash.outcome, 'installed', 'Probe 19 row 4: decision recorded');
  assert.equal(opAfterCrash.readyAt, null, 'Probe 19 row 4: readyAt still empty');

  // Probe 27 & Probe 29: AFTER pause was cleared and BEFORE readyAt, BOTH new-code entry gate AND 0.75.1 progress.outcome are closed!
  assert.equal(readJson(path.join(f.root, 'control.json')).halt ?? false, false, 'Probe 27/29: pause already released');
  assert.equal(checkOperationEntryBan(f.root).blocked, true, 'Probe 27: new code refuses role entry after unhalt and before readyAt');
  assert.equal(readJson(path.join(f.root, 'landing/install/v1.2.0.progress.json')).outcome, undefined, 'Probe 29: progress.outcome empty so 0.75.1 refuses role entry before readyAt');

  // Mark dead installer PID so next Deploy resumes post-decision finalization with ZERO replacement commands!
  updateOperation(f.root, opAfterCrash.id, d => {
    d.installer = { pid: 999998, procStart: 'dead-start', processGroup: 999998 };
    d.exitKind = 'stopped';
  });
  crashBetweenDecisionAndReadyAt = false;
  const callsBeforePostDec = f.readCalls().length;
  const rResumedPostDec = await f.runInstall('v1.2.0');
  assert.equal(rResumedPostDec.outcome, 'installed', 'Probe 19 row 4 resume: ' + JSON.stringify(rResumedPostDec));
  assert.equal(rResumedPostDec.finalizedWithoutReplacement, true);
  assert.equal(rResumedPostDec.places.length, 3, 'Blocker #3 row 4: resumed post-decision MUST return verified places');
  assert.equal(
    f.readCalls().slice(callsBeforePostDec).filter(c => ['update', 'install', 'add', '-p', 'exec'].includes(c.args[1] ?? c.args[0])).length,
    0,
    'Probe 19 row 4: zero replacement or fresh commands when resuming after decision',
  );
  assert.equal(checkOperationEntryBan(f.root).blocked, false, 'Probe 27: role entry open after readyAt');
  const prog120AfterRow4 = readJson(path.join(f.root, 'landing/install/v1.2.0.progress.json'));
  assert.equal(prog120AfterRow4.outcome, 'installed', 'Probe 29: progress.outcome written after readyAt');
  assert.equal(prog120AfterRow4.places?.length, 3, 'Blocker #3 row 4: progress.places written on post-decision resume');
  execFileSync(process.execPath, [
    '-e',
    `import { verifyWorkbenchRelease } from ${JSON.stringify(path.join(f.releases['v1.2.0'].folder, 'scripts/workbench-install.mjs'))};
     verifyWorkbenchRelease(${JSON.stringify({ home: f.home, root: f.root, config: f.config, required: true })}, ${JSON.stringify(rResumedPostDec)}, '1.2.0', ${JSON.stringify(f.releases['v1.2.0'].sha)});`,
  ], { env: f.env, stdio: 'pipe' });

  // --- Probe 19 row 5: crash between readyAt and writing progress.outcome -> finishes with 0 replacements! ---
  let crashBeforeOutcome = true;
  const rCrashOut = await f.runInstall('v1.3.0', {
    keepOpenForCollection: true,
    onBeforeBanStep: async ({ step }) => {
      if (crashBeforeOutcome && step === 'write-progress-outcome') {
        throw new Error('simulated crash between readyAt and progress.outcome');
      }
    },
  });
  assert.equal(rCrashOut.outcome, 'stopped', JSON.stringify(rCrashOut));
  const opRow5 = readOperation(f.root);
  assert.ok(opRow5.readyAt, 'Probe 19 row 5: readyAt is written');
  assert.equal(readJson(path.join(f.root, 'landing/install/v1.3.0.progress.json')).outcome, undefined, 'Probe 19 row 5: progress.outcome still empty');
  updateOperation(f.root, opRow5.id, d => {
    d.installer = { pid: 999997, procStart: 'dead-start', processGroup: 999997 };
    d.exitKind = 'stopped';
  });
  crashBeforeOutcome = false;
  const callsBeforeRow5 = f.readCalls().length;
  const rResumedRow5 = await f.runInstall('v1.3.0');
  assert.equal(rResumedRow5.outcome, 'installed', 'Probe 19 row 5 resume: ' + JSON.stringify(rResumedRow5));
  assert.equal(rResumedRow5.finalizedWithoutReplacement, true);
  assert.equal(rResumedRow5.places.length, 3, 'Blocker #3 row 5: resumed post-readyAt MUST return verified places');
  assert.equal(f.readCalls().slice(callsBeforeRow5).length, 0, 'Probe 19 row 5: zero CLI calls on post-readyAt outcome write');
  const prog130AfterRow5 = readJson(path.join(f.root, 'landing/install/v1.3.0.progress.json'));
  assert.equal(prog130AfterRow5.outcome, 'installed');
  assert.equal(prog130AfterRow5.places?.length, 3, 'Blocker #3 row 5: progress.places written on post-readyAt resume');
  closeOperation(f.root, opRow5.id, { outcome: 'installed', collected: true, exitKind: 'handedOver', removeActiveFile: true });
  execFileSync(process.execPath, [
    '-e',
    `import { verifyWorkbenchRelease } from ${JSON.stringify(path.join(f.releases['v1.3.0'].folder, 'scripts/workbench-install.mjs'))};
     verifyWorkbenchRelease(${JSON.stringify({ home: f.home, root: f.root, config: f.config, required: true })}, ${JSON.stringify(rResumedRow5)}, '1.3.0', ${JSON.stringify(f.releases['v1.3.0'].sha)});`,
  ], { env: f.env, stdio: 'pipe' });

  // --- Probe 19 row 2: rollbackIntent written in operation.json while progress.phase is still 'install' ---
  const opRow2 = createOperation(f.root, {
    id: 'op-row2-intent',
    tag: 'v1.3.0',
    version: '1.3.0',
    sha: f.releases['v1.3.0'].sha,
    productsRoot: f.products,
    bootUuid: currentBootUuid() ?? BOOT_A,
    installer: { pid: 999996, procStart: 'dead-start', processGroup: 999996 },
    home: f.home,
  }).operation;
  recordRollbackIntent(f.root, opRow2.id, { reason: 'crash before phase write', publicationNumber: 9, attempt: 1 });
  updateOperation(f.root, opRow2.id, d => { d.exitKind = 'stopped'; });
  const prog130Path = path.join(f.root, 'landing/install/v1.3.0.progress.json');
  const prog130Obj = readJson(prog130Path);
  prog130Obj.phase = 'install';
  delete prog130Obj.outcome;
  atomicJson(prog130Path, prog130Obj);
  const rRow2 = await f.runInstall('v1.3.0');
  assert.equal(rRow2.outcome, 'rolled-back', 'Probe 19 row 2: must honor rollbackIntent even when progress.phase was still install: ' + JSON.stringify(rRow2));
  assert.equal(readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).number, 9, 'Probe 19 row 2: publication number N+1 preserved');

  // --- Probe 21: U5 turn boundary — ended turn allows install immediately; active polling tool_use holds U5! ---
  const sessionsDir = path.join(f.claude, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  atomicJson(path.join(sessionsDir, '5001.json'), { pid: 5001, sessionId: '22222222-2222-4222-8222-222222222222', cwd: f.tmp });
  atomicJson(path.join(sessionsDir, '5002.json'), { pid: 5002, sessionId: '33333333-3333-4333-8333-333333333333', cwd: f.tmp });
  const jDone = path.join(f.tmp, 'u5-done.jsonl');
  fs.writeFileSync(jDone, [
    JSON.stringify({ type: 'user', sessionId: '22222222-2222-4222-8222-222222222222', message: { role: 'user', content: 'deploy' } }),
    JSON.stringify({ type: 'assistant', sessionId: '22222222-2222-4222-8222-222222222222', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Started install.' }] } }),
  ].join('\n') + '\n');
  const jPolling = path.join(f.tmp, 'u5-polling.jsonl');
  fs.writeFileSync(jPolling, [
    JSON.stringify({ type: 'user', sessionId: '33333333-3333-4333-8333-333333333333', message: { role: 'user', content: 'deploy' } }),
    JSON.stringify({ type: 'assistant', sessionId: '33333333-3333-4333-8333-333333333333', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu-poll-1', name: 'Bash', input: { command: 'node scripts/deploy.mjs outcome' } }] } }),
  ].join('\n') + '\n');
  const doneCheck = inspectSessionTurnBoundary({ configDir: f.claude, claudeId: '22222222-2222-4222-8222-222222222222', journalFile: jDone, checkAlive: false });
  assert.equal(doneCheck.alive, true);
  assert.equal(doneCheck.holding, false, 'Probe 21: orchestrator that ended its turn without polling must not hold U5');
  const pollCheck = inspectSessionTurnBoundary({ configDir: f.claude, claudeId: '33333333-3333-4333-8333-333333333333', journalFile: jPolling, checkAlive: false });
  assert.equal(pollCheck.alive, true);
  assert.equal(pollCheck.holding, true, 'Probe 21 negative: chat actively polling outcome holds U5');
});

test('T7.6a: Astra round-1/2 regression (#1) — Codex restore/broken on post-collection add fail and list fail', async t => {
  // --- Blocker #1: Post-collection Codex marketplace add failure after remove ---
  const f1 = makeFakeWorkbenchEnv(t, 'mono-t7-b1-');
  assert.equal((await f1.runInstall('v1.1.0')).outcome, 'installed');
  // Case 1a: marketplace add fails for v1.2.0 ONLY -> installer restores v1.1.0 registration and honestly defers Codex!
  f1.setFault({ codexMarketplaceAddFail: 'v1.2.0' });
  const r1a = await f1.runInstall('v1.2.0', { codexOutsideWorkbench: true });
  assert.equal(r1a.outcome, 'installed', 'Blocker #1a: restored prior Codex allows clean deferred install: ' + JSON.stringify(r1a));
  assert.equal(r1a.codexDeferred, true);
  assert.equal(r1a.codexStatus, 'deferred');
  assert.match(fs.readFileSync(path.join(f1.codex, 'config.toml'), 'utf8'), /ref = "v1\.1\.0"/, 'Blocker #1a: prior Codex v1.1.0 registration MUST be restored on disk');

  // Case 1b: marketplace remove wipes cache AND add fails for all refs -> restoration fails -> NOT installed / NOT «Codex отложен», Deploy returns stopped!
  f1.setFault({ codexMarketplaceAddFail: true, codexWipeOnRemove: true });
  const r1b = await f1.runInstall('v1.3.0', { codexOutsideWorkbench: true });
  assert.equal(r1b.outcome, 'stopped', 'Blocker #1b: lost Codex registration MUST NOT return installed: ' + JSON.stringify(r1b));
  assert.equal(r1b.codexStatus, 'broken');
  assert.equal(r1b.codexRestoreFailed, true);
  assert.notEqual(r1b.codexDeferredReason, 'Codex отложен');
  const op1b = readOperationById(f1.root, r1b.operationId);
  assert.equal(op1b?.codexStatus, 'broken');

  // Case 1c (round-2 #1): `plugin list` fails BEFORE remove + add fails -> MUST still restore config.toml and NEVER falsely claim installed/deferred when unverified!
  const f1c = makeFakeWorkbenchEnv(t, 'mono-t7-b1c-');
  assert.equal((await f1c.runInstall('v1.1.0')).outcome, 'installed');
  f1c.setFault({ codexListFail: true, codexMarketplaceAddFail: 'v1.2.0' });
  const r1c = await f1c.runInstall('v1.2.0', { codexOutsideWorkbench: true });
  assert.equal(r1c.outcome, 'stopped', 'Round-2 #1: failed list + failed add must NOT return installed: ' + JSON.stringify(r1c));
  assert.equal(r1c.codexStatus, 'broken');
  assert.match(fs.readFileSync(path.join(f1c.codex, 'config.toml'), 'utf8'), /ref = "v1\.1\.0"/, 'Round-2 #1: prior config.toml registration MUST be restored even when initial list failed');
});

test('T7.6b: Astra round-1/2 regression (#2) — Deploy accepts --detach, --operation-status, broken Codex, and not-installed', async t => {
  // --- Blocker #2: Deploy accepts --detach (`outcome: 'started'`) and --operation-status (no `places`, or `not-installed`) ---
  const d2 = makeDeployPackFixture(t);
  await d2.call('merge');
  const boot = currentBootUuid() ?? BOOT_A;
  const op2Id = 'op-b2-detach';
  const op2Places = [{ place: '/tmp/fake-p', kind: 'claude', verified: true, expected: '1.2.0', actual: '1.2.0' }];
  atomicJson(operationPath(d2.root), {
    schema: 1, id: op2Id, tag: 'v1.2.0', version: '1.2.0', open: true, phase: 'waiting',
    outcome: null, readyAt: null, collected: false, bootUuid: boot,
  });
  const d2Started = await d2.call('outcome', {
    packResult: { code: 0, started: true, outcome: 'started', operationId: op2Id, pid: 12345 },
  });
  assert.equal(d2Started.state, 'waiting', 'Blocker #2: Deploy must accept --detach outcome started: ' + JSON.stringify(d2Started));
  assert.equal(d2Started.open, true);
  // Also accept --operation-status with outcome: null while open!
  const d2StatusOpen = await d2.call('outcome', {
    packResult: { code: 0, found: true, operationId: op2Id, open: true, phase: 'waiting', outcome: null },
  });
  assert.equal(d2StatusOpen.state, 'waiting', 'Blocker #2: Deploy must accept --operation-status with outcome null');
  // Archive closed op WITH op.places and verify Deploy closes release even when packResult omits places!
  fs.unlinkSync(operationPath(d2.root));
  archiveClosedOperation(d2.root, {
    schema: 1, id: op2Id, tag: 'v1.2.0', version: '1.2.0', open: false, phase: 'closed',
    outcome: 'installed', readyAt: new Date(T).toISOString(), collected: true, bootUuid: boot,
    places: op2Places,
  });
  const d2Done = await d2.call('outcome', {
    packResult: { code: 0, found: true, operationId: op2Id, open: false, phase: 'closed', outcome: 'installed', collected: true },
  });
  assert.equal(d2Done.state, 'closed', 'Blocker #2: Deploy must hydrate places from archived operation when --operation-status omits places: ' + JSON.stringify(d2Done));
  assert.equal(d2Done.outcome, 'выкатили и проверили');

  // Also verify Deploy rejects broken Codex operation (Blocker #1b) as stopped!
  const d1b = makeDeployPackFixture(t);
  await d1b.call('merge');
  archiveClosedOperation(d1b.root, {
    schema: 1, id: 'op-b1-broken', tag: 'v1.2.0', version: '1.2.0', open: false, phase: 'closed',
    outcome: 'installed', readyAt: new Date(T).toISOString(), collected: true, bootUuid: boot,
    codexOutsideWorkbench: true, codexDeferred: true, codexStatus: 'broken',
    codexDeferredReason: 'обновление Codex не завершено, прежняя регистрация не восстановлена',
    places: op2Places,
  });
  const d1bOut = await d1b.call('outcome', {
    packResult: { outcome: 'installed', operationId: 'op-b1-broken', places: op2Places },
  });
  assert.equal(d1bOut.state, 'stopped', 'Blocker #1b: Deploy must reject codexStatus broken');
  assert.equal(d1bOut.open, true);

  // Round-2 #2: Deploy accepts --operation-status with outcome: 'not-installed' -> returns stopped (not invalid pack install result)!
  const d2ni = makeDeployPackFixture(t);
  await d2ni.call('merge');
  archiveClosedOperation(d2ni.root, {
    schema: 1, id: 'op-b2-not-installed', tag: 'v1.2.0', version: '1.2.0', open: false, phase: 'closed',
    outcome: 'not-installed', readyAt: null, collected: false, bootUuid: boot, reason: 'остановлено до замен',
  });
  const d2niOut = await d2ni.call('outcome', {
    packResult: { code: 0, found: true, operationId: 'op-b2-not-installed', open: false, phase: 'closed', outcome: 'not-installed', collected: false },
  });
  assert.equal(d2niOut.state, 'stopped', 'Round-2 #2: Deploy must accept not-installed from --operation-status and return stopped: ' + JSON.stringify(d2niOut));
  assert.equal(d2niOut.open, true);
});

test('T7.6c: Astra round-1 regression (#4) — П4 inherited on --operation-id rollback without repeating flag', async t => {
  // --- Blocker #4: Agent/caller resuming П4 rollback via --operation-id WITHOUT repeating flag ---
  const f4 = makeFakeWorkbenchEnv(t, 'mono-t7-b4-');
  assert.equal((await f4.runInstall('v1.1.0')).outcome, 'installed');
  // Keep Codex LIVE and fail v1.2.0 with П4 + revoked login during rollback so op remains open in rollback-incomplete!
  f4.setHostProcesses(() => [{ pid: 9400, command: 'codex', state: 'S', procStart: 's-codex-4' }]);
  let f4Login = false;
  f4.setRestartWatcher(async (folder, opts, desired) => {
    if (desired.version === '1.2.0') throw new Error('trigger П4 rollback');
  });
  const r4Inc = await f4.runInstall('v1.2.0', {
    codexOutsideWorkbench: true,
    checkLogin: () => f4Login ? { ok: true } : { ok: false, reason: 'нужен вход' },
  });
  assert.equal(r4Inc.outcome, 'rollback-incomplete', 'Blocker #4 prep: ' + JSON.stringify(r4Inc));
  assert.equal(readOperation(f4.root)?.codexOutsideWorkbench, true);
  // Resume via --operation-id WITHOUT codexOutsideWorkbench flag while Codex is STILL live!
  f4Login = true;
  f4.setRestartWatcher(async () => {});
  const r4Resume = await f4.runInstall('v1.2.0', {
    operationId: r4Inc.operationId,
    mode: 'rollback',
    // intentionally omit codexOutsideWorkbench!
    checkLogin: () => ({ ok: true }),
  });
  assert.equal(r4Resume.outcome, 'rolled-back', 'Blocker #4: --operation-id rollback must inherit П4 without re-adding Codex: ' + JSON.stringify(r4Resume));
});

test('T7.6d: Astra round-1/2 regression (#5) — П5 incompatibility preserved/cleared accurately across rollback', async t => {
  // --- Blocker #5: Rollback 1.3 -> 1.2 preserves 1.2's П5 incompatibility against deferred Codex 1.1 ---
  const f5 = makeFakeWorkbenchEnv(t, 'mono-t7-b5-');
  assert.equal((await f5.runInstall('v1.1.0')).outcome, 'installed');
  f5.setHostProcesses(() => [{ pid: 9500, command: 'codex', state: 'S', procStart: 's-codex-5' }]);
  // Step 1: 1.1 -> 1.2 with П4 + П5 incompatible (Codex stays at 1.1.0).
  const r5_12 = await f5.runInstall('v1.2.0', { codexOutsideWorkbench: true, codexIncompatibleWithPrior: true });
  assert.equal(r5_12.outcome, 'installed', JSON.stringify(r5_12));
  assert.throws(
    () => checkCodexCompatibility({ root: f5.prodB, monoRoot: f5.root, home: f5.home, transport: 'codex-cli', packVersion: '1.1.0' }),
    err => err.code === 'ECODEXINCOMPAT',
    'Blocker #5 before 1.3: Codex 1.1 blocked on 1.2',
  );
  // Step 2: 1.2 -> 1.3 with П4 (compatible with 1.2, so codexIncompatibleWithPrior=false), fails after switch -> rolls back to 1.2!
  f5.setRestartWatcher(async (folder, opts, desired) => {
    if (desired.version === '1.3.0') throw new Error('fail 1.3 after switch');
  });
  const r5_13rb = await f5.runInstall('v1.3.0', { codexOutsideWorkbench: true, codexIncompatibleWithPrior: false });
  assert.equal(r5_13rb.outcome, 'rolled-back', 'Blocker #5 rollback 1.3->1.2: ' + JSON.stringify(r5_13rb));
  const pubAfter5 = readPublication(f5.root, { home: f5.home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pubAfter5.version, '1.2.0');
  assert.equal(pubAfter5.codexIncompatibleWithPrior, true, 'Blocker #5: rollback to 1.2 MUST keep codexIncompatibleWithPrior=true');
  assert.equal(pubAfter5.codexDeferred, true, 'Blocker #5: rollback to 1.2 MUST keep codexDeferred=true');
  assert.throws(
    () => checkCodexCompatibility({ root: f5.prodB, monoRoot: f5.root, home: f5.home, transport: 'codex-cli', packVersion: '1.1.0' }),
    err => err.code === 'ECODEXINCOMPAT',
    'Blocker #5 after rollback to 1.2: Codex 1.1 MUST STILL be blocked!',
  );

  // Round-2 #5 reverse scenario: 1.1 -> 1.2 (COMPATIBLE, Codex stays 1.1) -> 1.3 (INCOMPATIBLE, fails -> rolls back to 1.2):
  // rollback publication 1.2 must NOT inherit 1.3's ban, so Codex 1.1 stays ALLOWED!
  const f5r = makeFakeWorkbenchEnv(t, 'mono-t7-b5r-');
  assert.equal((await f5r.runInstall('v1.1.0')).outcome, 'installed');
  f5r.setHostProcesses(() => [{ pid: 9501, command: 'codex', state: 'S', procStart: 's-codex-5r' }]);
  const r5r_12 = await f5r.runInstall('v1.2.0', { codexOutsideWorkbench: true, codexIncompatibleWithPrior: false });
  assert.equal(r5r_12.outcome, 'installed', JSON.stringify(r5r_12));
  assert.equal(checkCodexCompatibility({ root: f5r.prodB, monoRoot: f5r.root, home: f5r.home, transport: 'codex-cli', packVersion: '1.1.0' }).allowed, true);
  f5r.setRestartWatcher(async (folder, opts, desired) => {
    if (desired.version === '1.3.0') throw new Error('fail incompatible 1.3 after switch');
  });
  const r5r_13rb = await f5r.runInstall('v1.3.0', { codexOutsideWorkbench: true, codexIncompatibleWithPrior: true });
  assert.equal(r5r_13rb.outcome, 'rolled-back', 'Round-2 #5 reverse rollback: ' + JSON.stringify(r5r_13rb));
  const pubAfter5r = readPublication(f5r.root, { home: f5r.home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pubAfter5r.version, '1.2.0');
  assert.notEqual(pubAfter5r.codexIncompatibleWithPrior, true, 'Round-2 #5: rollback from incompatible 1.3 to compatible 1.2 must NOT inherit 1.3 ban');
  assert.equal(
    checkCodexCompatibility({ root: f5r.prodB, monoRoot: f5r.root, home: f5r.home, transport: 'codex-cli', packVersion: '1.1.0' }).allowed,
    true,
    'Round-2 #5: Codex 1.1 must be ALLOWED after rollback to compatible 1.2!',
  );
});

test('T7.6e: Astra round-1/2 regression (#6) — default CLI checkLogin runs automatically without options.checkLogin', async t => {
  // --- Blocker #6: Default CLI checkLogin runs automatically without options.checkLogin ---
  const f6 = makeFakeWorkbenchEnv(t, 'mono-t7-b6-');
  assert.equal((await f6.runInstall('v1.1.0')).outcome, 'installed');
  f6.setFault({ claudeLoggedOut: true });
  const cliEnv = { ...f6.env };
  delete cliEnv.NODE_TEST_CONTEXT;
  delete cliEnv.MONO_CLAUDE_LOGIN_CHECK;
  // Run installer with cleaned env and NO checkLogin passed -> exercises defaultCheckLogin!
  const callsBeforeB6 = f6.readCalls().length;
  f6.setRestartWatcher(async (folder, opts, desired) => {
    if (desired.version === '1.2.0') throw new Error('trigger rollback');
  });
  const r6 = await f6.runInstall('v1.2.0', { env: cliEnv });
  assert.equal(r6.outcome, 'rollback-incomplete', 'Blocker #6: defaultCheckLogin stops rollback with rollback-incomplete when CLI auth status reports loggedIn=false: ' + JSON.stringify(r6));
  assert.match(r6.reason, /нужен вход/u);
  const b6Calls = f6.readCalls().slice(callsBeforeB6);
  assert.ok(b6Calls.some(c => c.tool === 'claude' && c.args.includes('auth') && c.args.includes('status')), 'Blocker #6: real claude auth status --json must be called');
  assert.equal(b6Calls.filter(c => c.args[0] === '-p' || c.args[0] === 'exec').length, 0, 'Blocker #6: zero fresh sessions may run when defaultCheckLogin detects revoked login');

  // Round-2 #6: Re-installing the SAME version with П4 when Codex login is revoked must check login BEFORE codex exec!
  const f6c = makeFakeWorkbenchEnv(t, 'mono-t7-b6c-');
  assert.equal((await f6c.runInstall('v1.1.0')).outcome, 'installed');
  f6c.setFault({ codexLoggedOut: true });
  const cliEnv6c = { ...f6c.env };
  delete cliEnv6c.NODE_TEST_CONTEXT;
  delete cliEnv6c.MONO_CLAUDE_LOGIN_CHECK;
  const callsBefore6c = f6c.readCalls().length;
  const r6c = await f6c.runInstall('v1.1.0', { codexOutsideWorkbench: true, env: cliEnv6c });
  assert.equal(r6c.outcome, 'installed', 'Round-2 #6: Workbench installs while Codex stays deferred on revoked Codex login: ' + JSON.stringify(r6c));
  assert.equal(r6c.codexDeferred, true);
  const b6cCalls = f6c.readCalls().slice(callsBefore6c);
  assert.ok(b6cCalls.some(c => c.tool === 'codex' && c.args[0] === 'login' && c.args[1] === 'status'), 'Round-2 #6: codex login status MUST run even on same-version П4 re-install');
  assert.equal(b6cCalls.filter(c => c.tool === 'codex' && c.args[0] === 'exec').length, 0, 'Round-2 #6: zero codex exec fresh calls when Codex login is revoked');
});

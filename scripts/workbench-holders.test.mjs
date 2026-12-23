import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import { cloneTree } from './test-fixtures/clone-tree.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from './test-fixtures/shard.mjs';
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

  // Astra round-1 regression: after a merge is written to landing/pending-install.json while the attempt
  // remains in workers.json, its idle collector.mjs MUST keep its M2 exemption and NOT block install!
  const pendingAtt = path.join(f.prodB, 'consumed/PRODB-993-a1');
  const pendingDisp = path.join(f.prodB, 'dispatch/PRODB-993-a1');
  fs.mkdirSync(pendingAtt, { recursive: true });
  fs.mkdirSync(pendingDisp, { recursive: true });
  atomicJson(path.join(pendingDisp, 'pins.json'), { packRoot: installed110 });
  atomicJson(path.join(f.prodB, 'workers.json'), {
    'PRODB-993': { issue: 'PRODB-993', attempt: 1, stage: 'mono-deliver', pid: 999999, procStart: 'Mon Dec 15 09:00:00 2026', packRoot: installed110 },
  });
  atomicJson(path.join(f.prodB, 'landing/pending-install.json'), [{ issue: 'PRODB-993', attempt: 1, mergeSha: 'a'.repeat(40), mergedAt: '2026-12-22T08:00:00Z' }]);
  const idleCollectorScript = path.join(installed110, 'scripts/orchestrator/collector.mjs');
  atomicJson(path.join(pendingAtt, 'collector.json'), {
    pid: 52090,
    procStart: 'Tue Dec 22 08:20:00 2026',
    packRoot: installed110,
  });

  // Unrelated programs occupying old PIDs/PGIDs + the live idle collector for PRODB-993-a1.
  f.setHostProcesses(() => [
    { pid: 52001, ppid: 1, group: 52001, uid: process.getuid(), state: 'S', procStart: 'Tue Dec 22 08:00:00 2026', command: '/Applications/Notion Calendar.app/Contents/MacOS/Notion Calendar', argv: ['/Applications/Notion Calendar.app/Contents/MacOS/Notion Calendar'] },
    { pid: 52002, ppid: 52001, group: 52001, uid: process.getuid(), state: 'S', procStart: 'Tue Dec 22 08:00:01 2026', command: '/Applications/Notion Calendar.app/Contents/Frameworks/Helper', argv: ['/Applications/Notion Calendar.app/Contents/Frameworks/Helper'] },
    { pid: 52010, ppid: 1, group: 52010, uid: process.getuid(), state: 'S', procStart: 'Tue Dec 22 08:05:00 2026', command: '/Applications/1Password.app/Contents/MacOS/1Password', argv: ['/Applications/1Password.app/Contents/MacOS/1Password'] },
    { pid: 52011, ppid: 52010, group: 52010, uid: process.getuid(), state: 'S', procStart: 'Tue Dec 22 08:05:01 2026', command: '/Applications/1Password.app/Contents/Frameworks/Helper', argv: ['/Applications/1Password.app/Contents/Frameworks/Helper'] },
    { pid: 52020, ppid: 1, group: 52020, uid: process.getuid(), state: 'S', procStart: 'Tue Dec 22 08:10:00 2026', command: '/opt/homebrew/bin/uv', argv: ['/opt/homebrew/bin/uv', 'run', 'server'] },
    { pid: 52031, ppid: 1, group: 52030, uid: process.getuid(), state: 'S', procStart: 'Tue Dec 22 08:15:00 2026', command: '/usr/local/bin/xcodebuildmcp', argv: ['/usr/local/bin/xcodebuildmcp'] },
    { pid: 52090, ppid: 1, group: 52090, uid: process.getuid(), state: 'S', procStart: 'Tue Dec 22 08:20:00 2026', command: `${process.execPath} ${idleCollectorScript} start --root ${f.prodB}`, argv: [process.execPath, idleCollectorScript, 'start', '--root', f.prodB] },
  ]);

  const r2 = await f.runInstall('v1.2.0');
  assert.equal(r2.outcome, 'installed', 'MONO-1074: install must proceed without waiting on reused PIDs, retired collections, or pending-install idle collector: ' + JSON.stringify(r2));
  assert.equal(fs.existsSync(path.join(retiredAtt, 'collections/preflight-collect-old-1.json')), true, 'old collections stay untouched in place');
  assert.equal(fs.existsSync(path.join(staleUnretiredAtt, 'collections/preflight-collect-old-2.json')), true, 'stale collections stay untouched in place');
  atomicJson(path.join(f.prodB, 'workers.json'), {});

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

  // Under MONO-1090, even a live workerless review on the prior pack never blocks installing 1.2.0.
  atomicJson(path.join(oldVerDisp, 'pins.json'), { packRoot: installed110 });
  const r4 = await f.runInstall('v1.2.0');
  assert.equal(r4.outcome, 'installed', 'MONO-1090: live review on prior pack must not hold install: ' + JSON.stringify(r4));
  assert.equal(fs.existsSync(installed120), true);
});

test('MONO-1074: reproduces anonymized 7 (0.75.8) + 13 (0.75.9) historical archive cases without deleting collections', async t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1074-cases-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const productsRoot = path.join(tmp, 'orchestrator');
  const prod = path.join(productsRoot, 'mono-agent-workflow');
  const replacedPack = path.join(tmp, 'cache/mono/0.75.8');
  fs.mkdirSync(path.join(prod, 'consumed'), { recursive: true });
  fs.mkdirSync(replacedPack, { recursive: true });
  atomicJson(path.join(prod, 'workers.json'), {});

  const rows = [];
  const oldStart = 'Sun Dec  6 10:00:00 2026';
  const oldEpoch = Date.UTC(2026, 11, 6, 2, 0, 0);
  const newStart = 'Tue Dec 22 06:43:00 2026';
  const newEpoch = Date.UTC(2026, 11, 22, 6, 43, 0);
  const makeRec = (pid, extra = {}) => ({ pid, procStart: oldStart, procStartEpoch: oldEpoch, group: pid, engine: 'claude', ...extra });
  const pushForeignGroup = (pgid, cmd, childCmd = null) => {
    rows.push({ pid: pgid, ppid: 1, group: pgid, state: 'S', procStart: newStart, procStartEpoch: newEpoch, command: cmd });
    if (childCmd) rows.push({ pid: pgid + 1, ppid: pgid, group: pgid, state: 'S', procStart: newStart, procStartEpoch: newEpoch + 1000, command: childCmd });
  };
  const seedHistory = (issue, col, { retiredAt = null } = {}) => {
    const attemptName = `${issue}-a1`;
    const attDir = path.join(prod, 'consumed', attemptName);
    const dispDir = path.join(prod, 'dispatch', attemptName);
    fs.mkdirSync(path.join(attDir, 'collections'), { recursive: true });
    fs.mkdirSync(dispDir, { recursive: true });
    atomicJson(path.join(dispDir, 'pins.json'), { packRoot: replacedPack });
    if (retiredAt) {
      atomicJson(path.join(attDir, 'retired.json'), { issue, attempt: 1, mode: 'closeout', retiredAt });
      atomicJson(path.join(attDir, 'retire-plan.json'), { issue, attempt: 1, completedAt: retiredAt });
    }
    atomicJson(path.join(attDir, 'collections/preflight-collect-1.json'), col);
    return attDir;
  };

  // 7 cases from 21.12 (0.75.8): retired attempts with reused PIDs/PGIDs.
  for (let i = 1; i <= 7; i++) {
    const pgid = 38000 + i * 10;
    seedHistory(`MONO-${800 + i}`, { collectionId: `c8-${i}`, reviewers: [makeRec(pgid)] }, { retiredAt: '2026-12-20T00:00:00Z' });
    pushForeignGroup(pgid, '/Applications/1Password.app/Contents/MacOS/1Password', '/Applications/1Password.app/Contents/Frameworks/Helper');
  }

  // 13 cases across 11 attempts from 22.12 (0.75.9): 10 retired attempts (incl. PGID 39158 with XcodeBuildMCP + child node,
  // gate + extra reviewer, and empty PGID 46707) + 1 manual-close attempt without retired.json (like MONO-291).
  for (let i = 1; i <= 10; i++) {
    const pgid = i === 1 ? 39158 : i === 10 ? 46707 : 39200 + i * 10;
    seedHistory(`MONO-${900 + i}`, {
      collectionId: `c9-${i}`,
      ...(i === 1 ? { gate: { pid: pgid + 2, procStart: oldStart, procStartEpoch: oldEpoch, processGroup: pgid + 2 } } : {}),
      reviewers: [makeRec(pgid), ...(i === 2 ? [makeRec(pgid + 4, { engine: 'codex' })] : [])],
    }, { retiredAt: '2026-12-21T00:00:00Z' });
    if (pgid !== 46707) pushForeignGroup(pgid, i === 1 ? '/usr/local/bin/xcodebuildmcp' : '/opt/homebrew/bin/uv', 'node /unrelated/child.mjs');
    if (i === 1) rows.push({ pid: pgid + 3, ppid: 1, group: pgid + 2, state: 'S', procStart: newStart, procStartEpoch: newEpoch, command: '/Applications/Notion Calendar.app/Contents/MacOS/Notion Calendar' });
    if (i === 2) rows.push({ pid: pgid + 5, ppid: 1, group: pgid + 4, state: 'S', procStart: newStart, procStartEpoch: newEpoch, command: '/Applications/Notion Calendar.app/Contents/Frameworks/Helper' });
  }
  const manualAtt = seedHistory('MONO-291', {
    collectionId: 'preflight-collect-291',
    reviewers: [makeRec(39990, { procStart: 'Tue Nov 10 10:00:00 2026', procStartEpoch: Date.UTC(2026, 10, 10, 2, 0, 0) })],
  });
  rows.push({ pid: 39991, ppid: 1, group: 39990, state: 'S', procStart: newStart, procStartEpoch: newEpoch, command: 'node /unrelated/xcodebuildmcp-child.mjs' });

  // All 7 + 13 historical cases yield ZERO holders without deleting any collections directory.
  assert.deepEqual(
    findReviewRoundHolders({ productsRoot, replacedFolders: [replacedPack], readProcessTable: () => rows }),
    [],
    'all 7 + 13 anonymized cases (including manual-close without retired.json and reused PGIDs) must yield zero holders',
  );
  assert.equal(
    lockTreeDead(
      { pid: 39990, procStart: 'Tue Nov 10 10:00:00 2026', procStartEpoch: Date.UTC(2026, 10, 10, 2, 0, 0), stoppedEpoch: Date.UTC(2026, 10, 10, 2, 5, 0), processGroup: 39990 },
      { processes: rows },
    ),
    true,
    'lockTreeDead: leaderless PGID member started after stoppedEpoch is proven foreign',
  );
  assert.equal(fs.existsSync(path.join(manualAtt, 'collections/preflight-collect-1.json')), true, 'historical collections left untouched');
});

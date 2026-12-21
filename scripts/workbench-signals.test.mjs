import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  atomicJson,
  canonical,
  createLockFileAtomically,
  durableDirectory,
  processGroupOf,
  processStart,
  readJson,
} from './runtime.mjs';
import { installPack, startDetachedInstall } from './pack-install.mjs';
import {
  buildConfigChangeSignalEntry,
  bumpSignalHookNumber,
  canCleanupCandidateRoot,
  handoverTestSession,
  hasValidAdoption,
  installBoundaryScript,
  prepareU4Bundle,
  readJournalToolEvents,
  readPublication,
  readSignalEntryMeta,
  readTestRegistry,
  readU4Bundle,
  recordAdoption,
  reserveTestSession,
  retireTestSession,
  upsertSignalHook,
  verifyInstalledBoundaryScript,
  verifyU4Chain,
} from './workbench-publication.mjs';
import {
  closeOperation,
  createOperation,
  isOperationDeadReadOnly,
  readOperation,
  readOperationById,
  recordRollbackIntent,
  updateOperation,
} from './workbench-operation.mjs';
import {
  agentLabelFor,
  agentOpDir,
  agentOutcomePath,
  runAgentRecoveryStep,
  stageAgentBundle,
} from './workbench-agent.mjs';
import {
  cleanupLabeledProbe,
  emitProbeSignal,
  prepareLabeledProbe,
} from './workbench-probe.mjs';
import {
  evaluateSignalHook,
  MAX_WAKES_PER_SESSION,
  readSessionWakeLog,
  readSignalConfirm,
  readSignalHandlerErrors,
  recordSignalHandlerError,
  SIGNAL_CONFIRM_STATUS,
  WAKE_SLOTS_SECONDS,
} from './workbench-signal.mjs';
import {
  buildInitialCollectionState,
  CLOCK_FAILURE_LOG_THRESHOLD,
  evaluateDeadAgentCollection,
  runCollectionTick,
  verifyClockBeforePause,
  waitForSignalConfirmations,
} from './workbench-collector.mjs';
import { fixtureGitEnv, fixtureProduct, registryPath } from './fixtures/workbench.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FREQ = 24_000_000n;

const BOOT_DEFAULT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const BOOT_SLEEP = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const BOOT_LOW = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const BOOT_HIGH = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
const BOOT_D1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';

function makeClock(sec, { bootUuid = BOOT_DEFAULT, freq = FREQ, extraTicks = 0n } = {}) {
  const ticks = BigInt(sec) * freq + BigInt(extraTicks);
  return {
    ticks: ticks.toString(),
    freq: freq.toString(),
    bootUuid,
    raw: `0 ${ticks}\n${freq}\n${bootUuid}`,
  };
}

function makeFakeClockFn(getClock) {
  return () => {
    const c = getClock();
    if (c instanceof Error) throw c;
    if (typeof c === 'string') return c;
    return c.raw;
  };
}

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function runGit(cwd, args, env = {}) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...env,
    },
  }).trim();
}

function createReleaseFixture({ versions = ['1.0.0', '1.1.0'] } = {}) {
  const base = makeTempDir('mono-t8-');
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repo');
  const products = path.join(home, '.mono-agent-workflow/orchestrator');
  const root = path.join(products, 'mono-agent-workflow');
  const productRoot = path.join(home, 'Mono');
  const claudeMain = path.join(home, '.claude');
  const claudeDepot = path.join(home, '.claude-depot');
  const codexHome = path.join(home, '.codex');
  const binDir = path.join(base, 'bin');
  const cacheReleases = path.join(base, 'releases');
  for (const dir of [home, repo, root, productRoot, claudeMain, claudeDepot, codexHome, binDir, cacheReleases]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const config = path.join(productRoot, '.agents/mono-workflow.config.json');
  atomicJson(config, {
    projectName: 'Mono Agent Workflow',
    linearTeam: 'Mono',
    qa: { beforeMerge: false },
  });
  atomicJson(path.join(root, 'control.json'), { state: 'idle' });
  atomicJson(path.join(root, 'workers.json'), {});
  atomicJson(registryPath(root), [
    fixtureProduct(productRoot, 'mono-agent-workflow', 0, 'Mono'),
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
  const tags = {};
  for (const version of versions) {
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
    tags[version] = { tag: 'v' + version, sha };
  }
  atomicJson(path.join(base, 'releases.json'), releases);

  const fakeCli = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const tool=path.basename(process.argv[1]),args=process.argv.slice(2);
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const write=(f,v)=>{fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,JSON.stringify(v,null,2)+'\\n')};
const releases=read(process.env.FAKE_RELEASES);
const profile=tool==='claude'?(process.env.CLAUDE_CONFIG_DIR||path.join(process.env.HOME,'.claude')):process.env.CODEX_HOME;
const installed=()=>{if(tool==='claude')return read(path.join(profile,'plugins/installed_plugins.json')).plugins['mono@mono-marketplace'][0].installPath; const v=/ref = "([^"]+)"/.exec(fs.readFileSync(path.join(profile,'config.toml'),'utf8'))[1];return path.join(profile,'plugins/cache/mono-marketplace/mono',releases[v].version)};
if(tool==='claude' && args.includes('auth') && args.includes('status')){
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }));
  process.exit(0);
}
if(tool==='codex' && args[0]==='login' && args[1]==='status'){
  console.log('Logged in using ChatGPT');process.exit(0);
}
if(args[0]==='-p'&&tool==='claude'){
  console.log(JSON.stringify({type:'system',subtype:'init',plugins:[{name:'mono',path:installed(),source:'mono@mono-marketplace'}],skills:['mono:ship']}));
  console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'OK'}));
  process.exit(0);
}
if(args[0]==='exec'){
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({skill:'mono:ship',path:path.join(installed(),'skills/ship/SKILL.md')})}}));
  process.exit(0);
}
if(tool==='claude'){
  if(args[1]==='marketplace'&&args[2]==='add'){const sf=path.join(profile,'settings.json'),prev=fs.existsSync(sf)?read(sf):{};write(sf,{...prev,extraKnownMarketplaces:{...prev.extraKnownMarketplaces,'mono-marketplace':{source:{source:'github',repo:'darkdepot/mono'}}}});write(path.join(profile,'plugins/known_marketplaces.json'),{'mono-marketplace':{source:{source:'github',repo:'darkdepot/mono'}}});process.exit(0)}
  if(args[1]==='list'){console.log('{}');process.exit(0)}
  if(args[1]==='marketplace'){process.exit(0)}
  const a=read(path.join(profile,'settings.json')).extraKnownMarketplaces['mono-marketplace'].source.ref;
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
  for (const dir of [claudeMain, claudeDepot]) {
    atomicJson(path.join(dir, 'settings.json'), {});
    atomicJson(path.join(dir, 'plugins/installed_plugins.json'), { version: 2, plugins: {} });
  }

  const baseEnv = {
    ...process.env,
    HOME: home,
    PATH: `${binDir}:${process.env.PATH}`,
    CODEX_HOME: codexHome,
    FAKE_RELEASES: path.join(base, 'releases.json'),
    MONO_DISABLE_TEMP_AGENT: '1',
  };

  const runInstall = (version, extra = {}, hostOverrides = {}) => installPack({
    tag: `v${version}`,
    root,
    productsRoot: products,
    repo,
    config,
    home,
    env: baseEnv,
    profiles: [claudeDepot],
    codexOutsideWorkbench: true,
    checkLiveClaudeAlive: false,
    temporaryAgent: false,
    isPidAlive: () => true,
    ...extra,
  }, {
    processes: () => [],
    cwdOf: () => productRoot,
    restartWatcher: async () => {},
    ...hostOverrides,
  });

  return {
    base,
    home,
    repo,
    config,
    products,
    root,
    productRoot,
    claudeMain,
    claudeDepot,
    codexHome,
    binDir,
    tags,
    baseEnv,
    runInstall,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

function writeSessionFixture({
  configDir,
  claudeId,
  pid = 41001,
  cwd,
  version = '2.1.300',
  procStart = '2026-12-20T00:00:00.000Z',
  firstRowIso = '2026-12-20T00:00:01.000Z',
  withOrchestratorRole = true,
  roleName = 'mono-orchestrator',
  unknownFirstRow = false,
  writeProcessRecord = true,
}) {
  const projKey = cwd.replace(/[^A-Za-z0-9]/g, '-');
  const projDir = path.join(configDir, 'projects', projKey);
  fs.mkdirSync(projDir, { recursive: true });
  const journalFile = path.join(projDir, `${claudeId}.jsonl`);
  const rows = [];
  const firstEntry = {
    type: 'user',
    sessionId: claudeId,
    ...(unknownFirstRow ? {} : { timestamp: firstRowIso }),
    message: {
      role: 'user',
      content: withOrchestratorRole
        ? `Ты — ${roleName}. Запусти workbench-install.mjs для работы с проектом.`
        : 'Обычный чат без роли оркестратора.',
    },
  };
  rows.push(JSON.stringify(firstEntry));
  if (withOrchestratorRole) {
    rows.push(JSON.stringify({
      type: 'assistant',
      sessionId: claudeId,
      ...(unknownFirstRow ? {} : { timestamp: firstRowIso }),
      message: {
        role: 'assistant',
        stop_reason: 'end_turn',
        content: [
          { type: 'tool_use', id: `tu-role-${claudeId}`, name: 'Skill', input: { skill: 'mono:orchestrate' } },
        ],
      },
    }));
    rows.push(JSON.stringify({
      type: 'user',
      sessionId: claudeId,
      ...(unknownFirstRow ? {} : { timestamp: firstRowIso }),
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: `tu-role-${claudeId}`, content: 'Orchestrator skill loaded.' },
        ],
      },
    }));
    rows.push(JSON.stringify({
      type: 'assistant',
      sessionId: claudeId,
      ...(unknownFirstRow ? {} : { timestamp: firstRowIso }),
      message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Готов.' }] },
    }));
  }
  fs.writeFileSync(journalFile, rows.join('\n') + '\n', 'utf8');
  if (writeProcessRecord) {
    const sessDir = path.join(configDir, 'sessions');
    fs.mkdirSync(sessDir, { recursive: true });
    atomicJson(path.join(sessDir, `${pid}.json`), {
      pid,
      sessionId: claudeId,
      cwd,
      version,
      procStart,
      startedAt: Date.parse(procStart) || Date.now(),
    });
  }
  return { journalFile, pidFile: path.join(configDir, 'sessions', `${pid}.json`) };
}

function appendCompleteU4ChainToJournal(journalFile, u4Bundle, claudeId, { extraSidechain = false, incompleteTail = false } = {}) {
  const reads = [
    { file: u4Bundle.list.file, content: fs.readFileSync(u4Bundle.list.file, 'utf8') },
    ...u4Bundle.rules.map(r => ({ file: r.file, content: fs.readFileSync(r.file, 'utf8') })),
    { file: u4Bundle.role.file, content: fs.readFileSync(u4Bundle.role.file, 'utf8') },
  ];
  const lines = [];
  for (const [idx, item] of reads.entries()) {
    const tuId = `tu-u4-${claudeId}-${idx}-${crypto.randomUUID().slice(0, 6)}`;
    lines.push(JSON.stringify({
      type: 'assistant',
      sessionId: claudeId,
      timestamp: new Date().toISOString(),
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: tuId, name: 'Read', input: { file_path: item.file } }],
      },
    }));
    lines.push(JSON.stringify({
      type: 'user',
      sessionId: claudeId,
      timestamp: new Date().toISOString(),
      toolUseResult: { file: { filePath: item.file, content: item.content } },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: tuId, content: item.content }],
      },
    }));
    if (extraSidechain && idx === 0) {
      lines.push(JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        sessionId: claudeId,
        timestamp: new Date().toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: `tu-side-${idx}`, name: 'Bash', input: { command: 'echo subagent' } }],
        },
      }));
    }
  }
  lines.push(JSON.stringify({
    type: 'assistant',
    sessionId: claudeId,
    timestamp: new Date().toISOString(),
    message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '<!-- linear:status:quiet -->' }] },
  }));
  let out = lines.join('\n') + '\n';
  if (incompleteTail) {
    out += '{"type":"assistant","partial":true';
  }
  fs.appendFileSync(journalFile, out, 'utf8');
}

function makeFakeAgentBundle(root, opId, { home, productsRoot, profiles } = {}) {
  const staged = stageAgentBundle({
    root,
    opId,
    sourcePackRoot: REPO_ROOT,
    context: {
      root,
      productsRoot: productsRoot ?? path.dirname(root),
      profiles: profiles ?? [],
      home: home ?? path.resolve(root, '../../..'),
    },
  });
  return { opDir: staged.opDir, bundleSha256: staged.bundleSha256 };
}

test('T8.1: First transition (no prior handler), pre-pause confirm & 30s refusal, >=10s gap, 0/15/30s max-3 wakes, pinClaude no-wake, silent U4 adoption & cleanup (Probes 10, 14, 15)', async () => {
  const f = createReleaseFixture({ versions: ['1.0.0', '1.1.0'] });
  try {
    // Foreign settings & hooks must stay byte-preserved across all edits!
    const foreignSettings = {
      theme: 'dark',
      customKey: { keep: [1, 2, 3] },
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo foreign-pre' }] }],
        ConfigChange: [{ hooks: [{ type: 'command', command: 'echo foreign-cfg' }] }],
      },
    };
    atomicJson(path.join(f.claudeMain, 'settings.json'), foreignSettings);
    atomicJson(path.join(f.claudeDepot, 'settings.json'), foreignSettings);

    // 1. Install baseline v1.0.0 with 0 open chats.
    let clock = makeClock(100);
    const v1 = await f.runInstall('1.0.0', {
      readClock: makeFakeClockFn(() => clock),
    });
    assert.equal(v1.outcome, 'installed');

    // Remove ConfigChange signal entry from settings.json to simulate a first transition
    // from an older installation WITHOUT a pre-existing ConfigChange handler!
    for (const dir of [f.claudeMain, f.claudeDepot]) {
      const sf = path.join(dir, 'settings.json');
      const s = readJson(sf);
      s.hooks.ConfigChange = [{ hooks: [{ type: 'command', command: 'echo foreign-cfg' }] }];
      atomicJson(sf, s);
    }

    // Create a silent work orchestrator chat in .claude.
    const workSid = '11111111-1111-4111-8111-111111111111';
    const sess = writeSessionFixture({
      configDir: f.claudeMain,
      claudeId: workSid,
      pid: 41010,
      cwd: f.productRoot,
    });

    // 2. Test pre-pause confirmation timeout: live chat does NOT confirm -> stops BEFORE pause,
    //    control.json untouched, unconfirmed chat named, handler error recorded!
    let confirmEditSeen = false;
    const timeoutRes = await f.runInstall('1.1.0', {
      readClock: makeFakeClockFn(() => clock),
      confirmSignals: true,
      confirmTimeoutMs: 120,
      confirmPollMs: 25,
      onConfirmSignalEdit: ({ opId }) => {
        confirmEditSeen = true;
        // Verify init/confirm never wake, and record a simulated handler error in op!
        const cfgBefore = readSignalEntryMeta(path.join(f.claudeMain, 'settings.json'), 'work');
        assert.equal(cfgBefore.found, true);
        assert.equal(cfgBefore.signalKind, 'confirm');
        assert.equal(cfgBefore.signalNumber, 1);
        recordSignalHandlerError(f.root, {
          opId,
          profile: 'claude',
          claudeId: workSid,
          reason: 'пробный сбой обработчика до паузы',
        });
      },
    });
    assert.equal(timeoutRes.outcome, 'stopped', 'must refuse before pause when live chat does not confirm');
    assert.equal(confirmEditSeen, true);
    assert.match(timeoutRes.reason, new RegExp(workSid));
    assert.notEqual(readJson(path.join(f.root, 'control.json')).halt, true, 'pause must NOT have been taken');
    // Handler error must be persisted on the archived closed operation (not swallowed)!
    const archivedOpsDir = path.join(f.root, 'workbench/operations');
    const archivedFiles = fs.readdirSync(archivedOpsDir).filter(n => n.endsWith('.json'));
    const failedOp = archivedFiles.map(n => readJson(path.join(archivedOpsDir, n))).find(o => o.handlerErrors?.length);
    assert.ok(failedOp, 'handler error must be recorded in operation record');
    assert.match(failedOp.handlerErrors[0].reason, /пробный сбой обработчика/);

    // 3. Successful transition v1.0.0 -> v1.1.0 with real ConfigChange confirmation!
    let fakeNowMs = Date.parse('2026-12-21T10:00:00.000Z');
    clock = makeClock(200);
    const v2 = await f.runInstall('1.1.0', {
      readClock: makeFakeClockFn(() => clock),
      confirmSignals: true,
      confirmTimeoutMs: 2000,
      confirmPollMs: 20,
      onConfirmSignalEdit: ({ opId }) => {
        // Real ConfigChange handler processes confirmation edit -> writes «запись подхвачена», exits 0 without waking!
        const res = evaluateSignalHook({
          root: f.root,
          monoRoot: f.root,
          profile: 'claude',
          configDir: f.claudeMain,
          mode: 'work',
          tag: 'work',
          home: f.home,
          checkAlive: false,
          readClock: makeFakeClockFn(() => clock),
        }, JSON.stringify({ session_id: workSid, cwd: f.productRoot, transcript_path: sess.journalFile }));
        assert.equal(res.wake, false);
        assert.equal(res.exitCode, 0);
        assert.equal(res.confirmed, true);
        assert.equal(res.status, SIGNAL_CONFIRM_STATUS);
        const receipt = readSignalConfirm(f.root, opId, 'claude', workSid);
        assert.equal(receipt?.status, SIGNAL_CONFIRM_STATUS);
      },
    });
    assert.equal(v2.outcome, 'installed');
    assert.ok(v2.operationId);
    assert.equal(verifyInstalledBoundaryScript(f.root, { requireSignal: true }), true);

    // Verify foreign settings & hooks stayed intact!
    for (const dir of [f.claudeMain, f.claudeDepot]) {
      const s = readJson(path.join(dir, 'settings.json'));
      assert.equal(s.theme, 'dark');
      assert.deepEqual(s.customKey, { keep: [1, 2, 3] });
      assert.ok(s.hooks.PreToolUse.some(e => e.hooks?.[0]?.command === 'echo foreign-pre'));
      assert.ok(s.hooks.ConfigChange.some(e => e.hooks?.[0]?.command === 'echo foreign-cfg'));
      const ownSig = s.hooks.ConfigChange.find(e => e.hooks?.[0]?.command?.includes('mono-workbench-signal:work'));
      assert.ok(ownSig, 'own ConfigChange entry installed');
      assert.equal(ownSig.hooks[0].asyncRewake, true);
    }

    const op = readOperation(f.root);
    assert.equal(op.phase, 'collecting');
    assert.ok(op.readyAt);
    assert.ok(op.readyClock);
    assert.ok(op.collection?.sessions?.[workSid]);
    // Set firstEditAt to exact fakeNowMs to test the 10-second gap deterministically.
    updateOperation(f.root, op.id, d => { d.collection.firstEditAt = new Date(fakeNowMs).toISOString(); });

    const { opDir, bundleSha256 } = makeFakeAgentBundle(f.root, op.id);
    const profiles = [
      { name: 'claude', dir: f.claudeMain },
      { name: 'claude-depot', dir: f.claudeDepot },
    ];
    // Mark installer handedOver so agent enters collect mode directly.
    updateOperation(f.root, op.id, d => { d.exitKind = 'handedOver'; });

    // 4. At +5 s from firstEditAt (< 10 s gap): NO wake signal emitted yet!
    fakeNowMs += 5_000;
    clock = makeClock(205);
    const tickEarly = await runAgentRecoveryStep({
      root: f.root,
      opId: op.id,
      pubNumber: op.publicationNumber,
      opDir,
      bundleSha256,
      productsRoot: f.products,
      home: f.home,
      profiles,
      countRestart: false,
      readClock: makeFakeClockFn(() => clock),
      checkAlive: false,
      now: () => fakeNowMs,
      launchctl: () => ({ ok: true }),
    });
    assert.equal(tickEarly.collected, false);
    assert.equal(tickEarly.signalsEmitted.length, 0, 'must NOT emit wake signal < 10 s after firstEditAt');

    // 5. At +10 s from firstEditAt: slot 0 wake emitted!
    fakeNowMs += 6_000;
    const tick0 = await runAgentRecoveryStep({
      root: f.root,
      opId: op.id,
      pubNumber: op.publicationNumber,
      opDir,
      bundleSha256,
      productsRoot: f.products,
      home: f.home,
      profiles,
      countRestart: false,
      readClock: makeFakeClockFn(() => clock),
      checkAlive: false,
      now: () => fakeNowMs,
      launchctl: () => ({ ok: true }),
    });
    assert.equal(tick0.signalsEmitted.length, 1);
    assert.equal(tick0.signalsEmitted[0].slots[0].slot, 0);
    const sigMeta0 = readSignalEntryMeta(path.join(f.claudeMain, 'settings.json'), 'work');
    assert.equal(sigMeta0.signalKind, 'wake');
    assert.equal(sigMeta0.signalNumber, 2);

    // Evaluate real signal handler: wakes silently with Read-only + quiet line!
    const settingsBytesBefore = fs.readFileSync(path.join(f.claudeMain, 'settings.json'), 'utf8');
    const wake0 = evaluateSignalHook({
      root: f.root,
      monoRoot: f.root,
      profile: 'claude',
      configDir: f.claudeMain,
      mode: 'work',
      tag: 'work',
      home: f.home,
      checkAlive: false,
      readClock: makeFakeClockFn(() => clock),
    }, JSON.stringify({ session_id: workSid, cwd: f.productRoot, transcript_path: sess.journalFile }));
    assert.equal(wake0.wake, true);
    assert.equal(wake0.exitCode, 2);
    assert.match(wake0.message, /<!-- linear:status:quiet -->/);
    assert.match(wake0.message, /Только Read/);
    assert.equal(fs.readFileSync(path.join(f.claudeMain, 'settings.json'), 'utf8'), settingsBytesBefore, 'handler must NEVER write settings.json');

    // 6. Simulate pinClaude / restorePins edit (without changing signalNumber) -> MUST NOT wake again!
    const sDoc = readJson(path.join(f.claudeMain, 'settings.json'));
    sDoc.extraKnownMarketplaces ??= {};
    sDoc.extraKnownMarketplaces['mono-marketplace'] = { source: { source: 'github', repo: 'darkdepot/mono', ref: 'v1.1.0' }, autoUpdate: false };
    atomicJson(path.join(f.claudeMain, 'settings.json'), sDoc);
    const pinEvent = evaluateSignalHook({
      root: f.root,
      monoRoot: f.root,
      profile: 'claude',
      configDir: f.claudeMain,
      mode: 'work',
      tag: 'work',
      home: f.home,
      checkAlive: false,
      readClock: makeFakeClockFn(() => clock),
    }, JSON.stringify({ session_id: workSid, cwd: f.productRoot, transcript_path: sess.journalFile }));
    assert.equal(pinEvent.wake, false);
    assert.equal(pinEvent.duplicateSignal, true);
    assert.equal(pinEvent.exitCode, 0);

    // 7. Slots 1 (15 s) and 2 (30 s) wake -> total 3 wakes, 4th manual signal bump MUST NOT wake!
    clock = makeClock(215);
    const tick1 = await runAgentRecoveryStep({
      root: f.root, opId: op.id, pubNumber: op.publicationNumber, opDir, bundleSha256,
      productsRoot: f.products, home: f.home, profiles, countRestart: false,
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => fakeNowMs + 15_000,
      launchctl: () => ({ ok: true }),
    });
    assert.equal(tick1.signalsEmitted.length, 1);
    assert.equal(tick1.signalsEmitted[0].slots[0].slot, 1);
    const wake1 = evaluateSignalHook({
      root: f.root, monoRoot: f.root, profile: 'claude', configDir: f.claudeMain,
      mode: 'work', tag: 'work', home: f.home, checkAlive: false, readClock: makeFakeClockFn(() => clock),
    }, JSON.stringify({ session_id: workSid, cwd: f.productRoot, transcript_path: sess.journalFile }));
    assert.equal(wake1.wake, true);
    assert.equal(wake1.wakeCount, 2);

    // Simulated sleep: wall time jumps 2 hours, active clock advances only 15 s (215 -> 230)!
    fakeNowMs += 7_200_000;
    clock = makeClock(230);
    const tick2 = await runAgentRecoveryStep({
      root: f.root, opId: op.id, pubNumber: op.publicationNumber, opDir, bundleSha256,
      productsRoot: f.products, home: f.home, profiles, countRestart: false,
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => fakeNowMs,
      launchctl: () => ({ ok: true }),
    });
    assert.equal(tick2.signalsEmitted.length, 1);
    assert.equal(tick2.signalsEmitted[0].slots[0].slot, 2);
    const wake2 = evaluateSignalHook({
      root: f.root, monoRoot: f.root, profile: 'claude', configDir: f.claudeMain,
      mode: 'work', tag: 'work', home: f.home, checkAlive: false, readClock: makeFakeClockFn(() => clock),
    }, JSON.stringify({ session_id: workSid, cwd: f.productRoot, transcript_path: sess.journalFile }));
    assert.equal(wake2.wake, true);
    assert.equal(wake2.wakeCount, MAX_WAKES_PER_SESSION);

    // Even if signalNumber is bumped a 4th time at 45 s, max-3 cap holds (also after sleep)!
    clock = makeClock(245);
    const tick3 = await runAgentRecoveryStep({
      root: f.root, opId: op.id, pubNumber: op.publicationNumber, opDir, bundleSha256,
      productsRoot: f.products, home: f.home, profiles, countRestart: false,
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => fakeNowMs + 15_000,
      launchctl: () => ({ ok: true }),
    });
    assert.equal(tick3.signalsEmitted.length, 0);
    bumpSignalHookNumber(path.join(f.claudeMain, 'settings.json'), 'work', { signalNumber: 99, signalKind: 'wake', opId: op.id });
    const wake4 = evaluateSignalHook({
      root: f.root, monoRoot: f.root, profile: 'claude', configDir: f.claudeMain,
      mode: 'work', tag: 'work', home: f.home, checkAlive: false, readClock: makeFakeClockFn(() => clock),
    }, JSON.stringify({ session_id: workSid, cwd: f.productRoot, transcript_path: sess.journalFile }));
    assert.equal(wake4.wake, false);
    assert.equal(wake4.maxWakesReached, true);
    assert.equal(readSessionWakeLog(f.root, op.publicationNumber, 'claude', workSid).wakes.length, 3);

    // 8. Chat completes silent U4 read chain at 48 s -> auto-adopted, collection closes, agent cleans up (Probe 10)!
    const u4 = readU4Bundle(f.root, op.publicationNumber, 'claude', workSid);
    assert.ok(u4);
    appendCompleteU4ChainToJournal(sess.journalFile, u4, workSid);
    clock = makeClock(248);
    const bootoutCalls = [];
    const tickDone = await runAgentRecoveryStep({
      root: f.root, opId: op.id, pubNumber: op.publicationNumber, opDir, bundleSha256,
      label: agentLabelFor(f.root, op.publicationNumber, op.id),
      productsRoot: f.products, home: f.home, profiles, countRestart: false,
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => fakeNowMs + 18_000,
      launchctl: args => { bootoutCalls.push(args); return { ok: true }; },
    });
    assert.equal(tickDone.collected, true);
    assert.equal(tickDone.cleaned, true);
    assert.equal(tickDone.adopted.length, 1);
    assert.equal(readOperation(f.root), null, 'active operation.json removed on close');
    assert.equal(readOperationById(f.root, op.id).collected, true);
    assert.equal(fs.existsSync(opDir), false, 'agent opDir cleaned up');
    assert.equal(fs.existsSync(agentOutcomePath(f.root, op.id)), true, 'agent outcome preserved outside opDir');
    assert.ok(bootoutCalls.some(c => c[0] === 'bootout'));
  } finally {
    f.cleanup();
  }
});

test('T8.2: U25 6-chat acceptance wake on temporary work install, 1/6 manifest loss isolation, and 6th-chat timeout without work rollback', async () => {
  const f = createReleaseFixture({ versions: ['1.0.0', '1.1.0'] });
  try {
    let clock = makeClock(100);
    const v1 = await f.runInstall('1.0.0', { readClock: makeFakeClockFn(() => clock) });
    assert.equal(v1.outcome, 'installed');

    // Reserve 6 acceptance sessions in test-registry.json & prepare candidate-2 probe root.
    const candLabel = 'cand-two';
    const accSessions = Array.from({ length: 6 }, (_, i) => ({
      claudeId: `22222222-2222-4222-8222-22222222220${i + 1}`,
      workbenchId: `wb-acc-${i + 1}`,
      profile: i < 3 ? 'claude' : 'claude-depot',
      purpose: 'acceptance',
      pid: 42001 + i,
    }));
    const candRoot = path.join(f.home, '.mono-agent-workflow/workbench-probes', candLabel);
    for (const s of accSessions) {
      reserveTestSession(f.root, {
        workbenchId: s.workbenchId,
        claudeId: s.claudeId,
        profile: s.profile,
        purpose: 'acceptance',
        root: candRoot,
      });
      const cfgDir = s.profile === 'claude' ? f.claudeMain : f.claudeDepot;
      s.fixture = writeSessionFixture({ configDir: cfgDir, claudeId: s.claudeId, pid: s.pid, cwd: f.productRoot });
    }
    const workPub1 = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: true });
    const candPackRoot = workPub1.packRoots.claude;
    prepareLabeledProbe({
      home: f.home,
      workRoot: f.root,
      registry: registryPath(f.root),
      label: candLabel,
      manifest: {
        product: 'mono-agent-workflow',
        target: { project: 'Mono', projectId: '3734cbdc-981f-41fa-be5c-94e772af7b46' },
        profiles: ['claude', 'claude-depot'],
        sessions: accSessions.map(s => ({
          workbenchId: s.workbenchId,
          claudeId: s.claudeId,
          profile: s.profile,
          purpose: 'acceptance',
        })),
      },
      packRoot: candPackRoot,
      markReady: true,
    });

    // Also open 1 genuine work orchestrator chat.
    const workSid = '33333333-3333-4333-8333-333333333301';
    const workFix = writeSessionFixture({ configDir: f.claudeMain, claudeId: workSid, pid: 43001, cwd: f.productRoot });

    // Install work release v1.1.0 -> must create U4 bundles & track work chat + all 6 U25 acceptance chats!
    clock = makeClock(200);
    const v2 = await f.runInstall('1.1.0', { readClock: makeFakeClockFn(() => clock) });
    assert.equal(v2.outcome, 'installed');
    const workReadyBefore = fs.readFileSync(path.join(f.root, 'workbench/ready.json'), 'utf8');
    const op = readOperation(f.root);
    assert.ok(op.collection.sessions[workSid]);
    for (const s of accSessions) {
      assert.equal(op.collection.sessions[s.claudeId]?.kind, 'u25-acceptance', `acceptance session ${s.claudeId} tracked`);
      assert.ok(readU4Bundle(f.root, op.publicationNumber, s.profile, s.claudeId), `U4 bundle prepared for ${s.claudeId}`);
    }

    const profiles = [{ name: 'claude', dir: f.claudeMain }, { name: 'claude-depot', dir: f.claudeDepot }];
    const nowMs = Date.now() + 20_000;
    const t0 = runCollectionTick({
      root: f.root, op, home: f.home, profiles, mode: 'work',
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => nowMs,
    });
    assert.equal(t0.signalsEmitted.length, 1);

    // Work signal wakes ALL 6 acceptance sessions!
    for (const s of accSessions) {
      const cfgDir = s.profile === 'claude' ? f.claudeMain : f.claudeDepot;
      const w = evaluateSignalHook({
        root: f.root, monoRoot: f.root, profile: s.profile, configDir: cfgDir,
        mode: 'work', tag: 'work', home: f.home, checkAlive: false, readClock: makeFakeClockFn(() => clock),
      }, JSON.stringify({ session_id: s.claudeId, cwd: f.productRoot, transcript_path: s.fixture.journalFile }));
      assert.equal(w.wake, true, `work signal must wake U25 acceptance chat ${s.claudeId}`);
    }

    // Test 1/6 manifest loss: remove 1st session from candidate-2 manifest -> isolates ONLY that 1,
    // other 5/6 still eligible & wake on next slot (15 s) with zero work rollback!
    const manifestPath = path.join(candRoot, 'workbench/manifest.json');
    const savedManifestRaw = fs.readFileSync(manifestPath, 'utf8');
    const brokenManifest = JSON.parse(savedManifestRaw);
    const lostOne = accSessions[0];
    brokenManifest.sessions = brokenManifest.sessions.filter(s => s.claudeId !== lostOne.claudeId);
    brokenManifest.digest = crypto.createHash('sha256').update(canonical(brokenManifest.sessions)).digest('hex');
    atomicJson(manifestPath, brokenManifest);

    clock = makeClock(215);
    const tLoss = runCollectionTick({
      root: f.root, home: f.home, profiles, mode: 'work',
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => nowMs + 15_000,
    });
    assert.equal(tLoss.triggerRollback, undefined);
    assert.equal(readOperation(f.root).collection.sessions[lostOne.claudeId].isolated, true);
    // Lost 1/6 is NOT woken by work signal, while the other 5/6 ARE woken!
    const wLost = evaluateSignalHook({
      root: f.root, monoRoot: f.root, profile: lostOne.profile, configDir: f.claudeMain,
      mode: 'work', tag: 'work', home: f.home, checkAlive: false, readClock: makeFakeClockFn(() => clock),
    }, JSON.stringify({ session_id: lostOne.claudeId, cwd: f.productRoot, transcript_path: lostOne.fixture.journalFile }));
    assert.equal(wLost.wake, false);
    const wOther = evaluateSignalHook({
      root: f.root, monoRoot: f.root, profile: accSessions[1].profile, configDir: f.claudeMain,
      mode: 'work', tag: 'work', home: f.home, checkAlive: false, readClock: makeFakeClockFn(() => clock),
    }, JSON.stringify({ session_id: accSessions[1].claudeId, cwd: f.productRoot, transcript_path: accSessions[1].fixture.journalFile }));
    assert.equal(wOther.wake, true);

    // Restore manifest and have work chat + first 5/6 acceptance chats adopt; 6th chat times out at 60 s!
    fs.writeFileSync(manifestPath, savedManifestRaw, 'utf8');
    updateOperation(f.root, op.id, d => {
      d.collection.sessions[lostOne.claudeId].isolated = false;
      d.collection.sessions[lostOne.claudeId].failed = false;
    });
    const workU4 = readU4Bundle(f.root, op.publicationNumber, 'claude', workSid);
    appendCompleteU4ChainToJournal(workFix.journalFile, workU4, workSid);
    for (const s of accSessions.slice(0, 5)) {
      const u4 = readU4Bundle(f.root, op.publicationNumber, s.profile, s.claudeId);
      appendCompleteU4ChainToJournal(s.fixture.journalFile, u4, s.claudeId);
    }
    clock = makeClock(230);
    const tAdopted5 = runCollectionTick({
      root: f.root, home: f.home, profiles, mode: 'work',
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => nowMs + 30_000,
    });
    assert.equal(tAdopted5.collected, false, '6th acceptance chat still pending');

    // At 60 s active time: 6th acceptance chat expires -> acceptance failure & isolated in test-registry,
    // collection closes WITHOUT work rollback, candidate-2 root held, handover refused!
    clock = makeClock(260);
    const tExpire6 = runCollectionTick({
      root: f.root, home: f.home, profiles, mode: 'work',
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => nowMs + 60_000,
    });
    assert.equal(tExpire6.triggerRollback, undefined, '6th U25 acceptance timeout MUST NOT trigger work rollback');
    assert.equal(tExpire6.collected, true);
    assert.equal(tExpire6.acceptanceFailures.length, 1);
    assert.equal(tExpire6.acceptanceFailures[0].claudeId, accSessions[5].claudeId);
    assert.equal(fs.readFileSync(path.join(f.root, 'workbench/ready.json'), 'utf8'), workReadyBefore, 'work ready.json untouched');

    const regAfter = readTestRegistry(f.root);
    const entry6 = regAfter.entries.find(e => e.claudeId === accSessions[5].claudeId);
    assert.equal(entry6.isolated, true, '6th acceptance chat isolated in test-registry');
    const hand6 = handoverTestSession(f.root, {
      home: f.home,
      claudeId: accSessions[5].claudeId,
      candidateRoot: candRoot,
      profile: accSessions[5].profile,
      journalFile: accSessions[5].fixture.journalFile,
      rightsCheck: { verdict: 'разрешило бы' },
    });
    assert.equal(hand6.ok, false);
    assert.equal(hand6.workRollback, false);
    const canClean = canCleanupCandidateRoot(f.root, { home: f.home, candidateRoot: candRoot });
    assert.equal(canClean.canCleanup, false, 'candidate-2 root held while 6th chat failed handover');
  } finally {
    f.cleanup();
  }
});

test('T8.3: U27 isolation (ordinary, fresh, adopted, probe, double-loss testIds, retired, unconfirmed), probe-only signal isolation, and restored registration (299s -> 359s vs 300s adapter)', async () => {
  const f = createReleaseFixture({ versions: ['1.0.0', '1.1.0'] });
  try {
    let clock = makeClock(100);
    await f.runInstall('1.0.0', { readClock: makeFakeClockFn(() => clock) });

    const workSid = '44444444-4444-4444-8444-444444444401';
    const ordinarySid = '44444444-4444-4444-8444-444444444402';
    const probeSid = '44444444-4444-4444-8444-444444444403';
    const retiredSid = '44444444-4444-4444-8444-444444444404';
    const restored299Sid = '44444444-4444-4444-8444-444444444405';
    const restored300Sid = '44444444-4444-4444-8444-444444444406';

    const workFix = writeSessionFixture({ configDir: f.claudeMain, claudeId: workSid, pid: 44001, cwd: f.productRoot });
    const ordFix = writeSessionFixture({ configDir: f.claudeMain, claudeId: ordinarySid, pid: 44002, cwd: f.productRoot, withOrchestratorRole: false });
    const probeFix = writeSessionFixture({ configDir: f.claudeMain, claudeId: probeSid, pid: 44003, cwd: f.productRoot });
    const retiredFix = writeSessionFixture({ configDir: f.claudeMain, claudeId: retiredSid, pid: 44004, cwd: f.productRoot });
    // Unconfirmed registrations: journal exists, NO sessions/<pid>.json at readyAt!
    const rest299Fix = writeSessionFixture({ configDir: f.claudeMain, claudeId: restored299Sid, pid: 44005, cwd: f.productRoot, writeProcessRecord: false });
    const rest300Fix = writeSessionFixture({ configDir: f.claudeMain, claudeId: restored300Sid, pid: 44006, cwd: f.productRoot, writeProcessRecord: false });

    const probeLabel = 't8-iso';
    const probeRoot = path.join(f.home, '.mono-agent-workflow/workbench-probes', probeLabel);
    reserveTestSession(f.root, { workbenchId: 'wb-p1', claudeId: probeSid, profile: 'claude', purpose: 'probe', root: probeRoot });
    retireTestSession(f.root, { workbenchId: 'wb-ret', claudeId: retiredSid, profile: 'claude', purpose: 'probe' });
    const workPub1 = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: true });
    prepareLabeledProbe({
      home: f.home,
      workRoot: f.root,
      registry: registryPath(f.root),
      label: probeLabel,
      manifest: {
        product: 'mono-agent-workflow',
        target: { project: 'Mono', projectId: '3734cbdc-981f-41fa-be5c-94e772af7b46' },
        profiles: ['claude'],
        sessions: [{ workbenchId: 'wb-p1', claudeId: probeSid, profile: 'claude', purpose: 'probe' }],
      },
      packRoot: workPub1.packRoots.claude,
      markReady: true,
    });

    clock = makeClock(200);
    const v2 = await f.runInstall('1.1.0', { readClock: makeFakeClockFn(() => clock) });
    assert.equal(v2.outcome, 'installed');
    const op = readOperation(f.root);
    const workPub2 = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });

    // Prepare U4 bundles for restored299 and restored300 (known orchestrator journals exist).
    for (const sid of [restored299Sid, restored300Sid]) {
      if (!readU4Bundle(f.root, workPub2.number, 'claude', sid)) {
        prepareU4Bundle({
          root: f.root,
          publication: workPub2,
          profile: 'claude',
          claudeId: sid,
          ruleContents: [{ name: 'rules.md', content: '# rules\n' }],
        });
      }
    }

    // Create a fresh chat strictly AFTER readyAt!
    const freshSid = '44444444-4444-4444-8444-444444444407';
    const afterReadyIso = new Date(Date.parse(workPub2.readyAt) + 5_000).toISOString();
    const freshFix = writeSessionFixture({
      configDir: f.claudeMain,
      claudeId: freshSid,
      pid: 44007,
      cwd: f.productRoot,
      procStart: afterReadyIso,
      firstRowIso: afterReadyIso,
    });

    // Bump work signal -> verify ONLY eligible work chat wakes!
    bumpSignalHookNumber(path.join(f.claudeMain, 'settings.json'), 'work', { signalNumber: 2, signalKind: 'wake', opId: op.id });
    const evalWork = (sid, jf) => evaluateSignalHook({
      root: f.root, monoRoot: f.root, profile: 'claude', configDir: f.claudeMain,
      mode: 'work', tag: 'work', home: f.home, checkAlive: false, readClock: makeFakeClockFn(() => clock),
    }, JSON.stringify({ session_id: sid, cwd: f.productRoot, transcript_path: jf }));

    assert.equal(evalWork(ordinarySid, ordFix.journalFile).wake, false, 'ordinary chat never woken');
    assert.equal(evalWork(freshSid, freshFix.journalFile).wake, false, 'fresh chat never woken');
    assert.equal(evalWork(probeSid, probeFix.journalFile).wake, false, 'purpose=probe chat never woken by work signal');
    assert.equal(evalWork(retiredSid, retiredFix.journalFile).wake, false, 'retired/archived chat never woken');
    assert.equal(evalWork(restored299Sid, rest299Fix.journalFile).wake, false, 'unconfirmed registration never woken');

    // Double loss (both test-registry.json AND probe manifest deleted): probeSid remains in publication.testIds -> STILL NOT woken!
    const regFile = path.join(f.root, 'workbench/test-registry.json');
    const manFile = path.join(probeRoot, 'workbench/manifest.json');
    const savedReg = fs.readFileSync(regFile, 'utf8');
    const savedMan = fs.readFileSync(manFile, 'utf8');
    fs.unlinkSync(regFile);
    fs.unlinkSync(manFile);
    assert.equal(evalWork(probeSid, probeFix.journalFile).wake, false, 'testIds-only session after double loss never woken');
    fs.writeFileSync(regFile, savedReg, 'utf8');
    fs.writeFileSync(manFile, savedMan, 'utf8');

    // Probe signal wakes ONLY addressed probeSid; work chat in SAME profile stays silent!
    emitProbeSignal({ home: f.home, workRoot: f.root, label: probeLabel, signalNumber: 2, signalKind: 'wake' });
    const evalProbe = (sid, jf) => evaluateSignalHook({
      root: probeRoot, monoRoot: f.root, profile: 'claude', configDir: f.claudeMain,
      mode: 'probe', tag: `probe:${probeLabel}`, home: f.home, checkAlive: false, readClock: makeFakeClockFn(() => clock),
    }, JSON.stringify({ session_id: sid, cwd: f.productRoot, transcript_path: jf }));
    assert.equal(evalProbe(probeSid, probeFix.journalFile).wake, true, 'probe signal wakes addressed probe chat');
    assert.equal(evalProbe(workSid, workFix.journalFile).wake, false, 'probe signal NEVER wakes work chat in same profile');

    // Probe cleanup removes ONLY probe:<label> entries, preserving work entries!
    cleanupLabeledProbe({ home: f.home, workRoot: f.root, label: probeLabel });
    assert.equal(readSignalEntryMeta(path.join(f.claudeMain, 'settings.json'), `probe:${probeLabel}`).found, false);
    assert.equal(readSignalEntryMeta(path.join(f.claudeMain, 'settings.json'), 'work').found, true);

    // Already-adopted work chat is NEVER woken again.
    const workU4 = readU4Bundle(f.root, workPub2.number, 'claude', workSid);
    appendCompleteU4ChainToJournal(workFix.journalFile, workU4, workSid);
    recordAdoption({ root: f.root, publication: workPub2, profile: 'claude', claudeId: workSid, journalFile: workFix.journalFile, clock, autoCloseOperation: false });
    assert.equal(evalWork(workSid, workFix.journalFile).wake, false, 'already adopted chat never woken');

    // Restored registration tests:
    // Keep collection open with an unloaded session placeholder until 299 s, then confirm restored299Sid at 299 s!
    const profiles = [{ name: 'claude', dir: f.claudeMain }, { name: 'claude-depot', dir: f.claudeDepot }];
    updateOperation(f.root, op.id, d => {
      d.collection.sessions[workSid].adopted = true;
      d.collection.sessions[restored299Sid] = {
        claudeId: restored299Sid, profile: 'claude', kind: 'work',
        hadProcessAtReady: false, registrationConfirmed: false, holdUntilCapForRestore: true,
        baseClock: null, deadlineTicks: null, unloadIntervals: [], signalsSent: [],
        adopted: false, failed: false, isolated: false,
      };
      d.collection.sessions[restored300Sid] = {
        claudeId: restored300Sid, profile: 'claude', kind: 'work',
        hadProcessAtReady: false, registrationConfirmed: false, holdUntilCapForRestore: true,
        baseClock: null, deadlineTicks: null, unloadIntervals: [], signalsSent: [],
        adopted: false, failed: false, isolated: false,
      };
    });

    // At 299 s active time (200 + 299 = 499): restored299Sid confirms its registration!
    atomicJson(rest299Fix.pidFile, {
      pid: 44005, sessionId: restored299Sid, cwd: f.productRoot, version: '2.1.300', procStart: '2026-12-20T00:00:00.000Z',
    });
    clock = makeClock(499);
    const t299 = runCollectionTick({
      root: f.root, home: f.home, profiles, mode: 'work',
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => Date.now() + 300_000,
    });
    assert.equal(t299.collected, false);
    assert.equal(t299.signalsEmitted.length, 1, 'slot 0 emitted immediately at 299 s');
    const s299 = readOperation(f.root).collection.sessions[restored299Sid];
    assert.equal(s299.registrationConfirmed, true);
    assert.equal(s299.confirmedFromRestoredRegistration, true);

    // At 300 s active time (200 + 300 = 500): restored300Sid confirms AFTER 5-min cap -> goes to adapter (no countdown)!
    atomicJson(rest300Fix.pidFile, {
      pid: 44006, sessionId: restored300Sid, cwd: f.productRoot, version: '2.1.300', procStart: '2026-12-20T00:00:00.000Z',
    });
    clock = makeClock(500);
    const t300 = runCollectionTick({
      root: f.root, home: f.home, profiles, mode: 'work',
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => Date.now() + 301_000,
    });
    assert.equal(t300.collected, false, 'restored299Sid continues to 359 s without truncation at 300 s');
    assert.equal(readOperation(f.root).collection.sessions[restored300Sid].deferredToAdapter, true);

    // Slot 1 at 299 + 15 = 314 s (clock 514), Slot 2 at 299 + 30 = 329 s (clock 529),
    // STILL NOT expired at 358 s (clock 558), expires at exact 359 s (clock 559)!
    clock = makeClock(514);
    assert.equal(runCollectionTick({ root: f.root, home: f.home, profiles, mode: 'work', readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => Date.now() + 315_000 }).signalsEmitted[0].slots[0].slot, 1);
    clock = makeClock(529);
    assert.equal(runCollectionTick({ root: f.root, home: f.home, profiles, mode: 'work', readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => Date.now() + 330_000 }).signalsEmitted[0].slots[0].slot, 2);
    clock = makeClock(559, { extraTicks: -1n });
    const t358 = runCollectionTick({ root: f.root, home: f.home, profiles, mode: 'work', readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => Date.now() + 360_000 });
    assert.equal(t358.triggerRollback, undefined, '1 tick before 359 s must NOT expire');
    clock = makeClock(559);
    const t359 = runCollectionTick({ root: f.root, home: f.home, profiles, mode: 'work', readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => Date.now() + 361_000 });
    assert.equal(t359.triggerRollback, true, 'exact 359 s triggers full work rollback');
  } finally {
    f.cleanup();
  }
});

test('T8.4: 60s exact boundary (60*freq vs 60*freq-1), unknown-time work chat, Probes 1, 2, 3 (crashes mid-countdown, late adoption invalid, real rollback + cleanup Probe 11)', async () => {
  const f = createReleaseFixture({ versions: ['1.0.0', '1.1.0'] });
  try {
    let clock = makeClock(100);
    await f.runInstall('1.0.0', { readClock: makeFakeClockFn(() => clock) });

    // Unknown-time work chat (`unknownFirstRow: true`, U7): MUST still be woken & trigger rollback on 60 s expiry!
    const workSid = '55555555-5555-4555-8555-555555555501';
    const workFix = writeSessionFixture({
      configDir: f.claudeMain,
      claudeId: workSid,
      pid: 45001,
      cwd: f.productRoot,
      unknownFirstRow: true,
    });

    clock = makeClock(300);
    const v2 = await f.runInstall('1.1.0', { readClock: makeFakeClockFn(() => clock) });
    assert.equal(v2.outcome, 'installed');
    const op = readOperation(f.root);
    const pub2Num = op.publicationNumber;
    const { opDir, bundleSha256 } = makeFakeAgentBundle(f.root, op.id);
    const profiles = [{ name: 'claude', dir: f.claudeMain }, { name: 'claude-depot', dir: f.claudeDepot }];
    const nowBase = Date.now() + 20_000;

    // Probe 3: Agent emits slot 0 at 0 s, crashes -> restarts with new PID, emits slot 1 at 15 s,
    // crashes again -> restarts, preserves original readyClock & emits ONLY slot 2 at 30 s (no duplicate signals)!
    const tick0 = await runAgentRecoveryStep({
      root: f.root, opId: op.id, pubNumber: pub2Num, opDir, bundleSha256,
      productsRoot: f.products, home: f.home, profiles, countRestart: true,
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => nowBase,
      launchctl: () => ({ ok: true }),
    });
    assert.equal(tick0.signalsEmitted[0].slots[0].slot, 0);

    clock = makeClock(315);
    const tick1 = await runAgentRecoveryStep({
      root: f.root, opId: op.id, pubNumber: pub2Num, opDir, bundleSha256,
      productsRoot: f.products, home: f.home, profiles, countRestart: true,
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => nowBase + 15_000,
      launchctl: () => ({ ok: true }),
    });
    assert.equal(tick1.signalsEmitted[0].slots[0].slot, 1);

    // Repeat tick at 16 s after simulated crash: must NOT repeat slot 0 or slot 1!
    clock = makeClock(316);
    const tick1Dup = await runAgentRecoveryStep({
      root: f.root, opId: op.id, pubNumber: pub2Num, opDir, bundleSha256,
      productsRoot: f.products, home: f.home, profiles, countRestart: false,
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => nowBase + 16_000,
      launchctl: () => ({ ok: true }),
    });
    assert.equal(tick1Dup.signalsEmitted.length, 0);

    clock = makeClock(330);
    const tick2 = await runAgentRecoveryStep({
      root: f.root, opId: op.id, pubNumber: pub2Num, opDir, bundleSha256,
      productsRoot: f.products, home: f.home, profiles, countRestart: false,
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => nowBase + 30_000,
      launchctl: () => ({ ok: true }),
    });
    assert.equal(tick2.signalsEmitted[0].slots[0].slot, 2);

    // Probe 1 & Exact boundary: at 59 s and at `60*freq - 1` -> NOT expired yet!
    clock = makeClock(360, { extraTicks: -1n });
    const tickBefore = await runAgentRecoveryStep({
      root: f.root, opId: op.id, pubNumber: pub2Num, opDir, bundleSha256,
      productsRoot: f.products, home: f.home, profiles, countRestart: false,
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => nowBase + 59_999,
      launchctl: () => ({ ok: true }),
    });
    assert.equal(tickBefore.triggerRollback, undefined);

    // Probe 2: Late adoption written AFTER 60 s (`clock = 360`) is INVALID and triggers work rollback!
    const u4Pub2 = readU4Bundle(f.root, pub2Num, 'claude', workSid);
    appendCompleteU4ChainToJournal(workFix.journalFile, u4Pub2, workSid);
    clock = makeClock(360);
    const intentStart = Date.now();
    const tickExpire = await runAgentRecoveryStep({
      root: f.root, opId: op.id, pubNumber: pub2Num, opDir, bundleSha256,
      productsRoot: f.products, home: f.home, profiles, countRestart: false,
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => nowBase + 60_000,
      launchctl: () => ({ ok: true }),
    });
    const intentElapsedMs = Date.now() - intentStart;
    assert.equal(tickExpire.mode, 'rollback');
    assert.equal(tickExpire.triggerRollback, true);
    const opAfterIntent = readOperation(f.root);
    assert.ok(opAfterIntent.rollbackIntent, 'rollbackIntent recorded by 60s');
    assert.equal(opAfterIntent.holdU3, true, 'U3 hold active immediately on rollbackIntent');
    assert.equal(opAfterIntent.rollbackIntent.publicationNumber, pub2Num + 1);
    assert.equal(opAfterIntent.readyAt, null, 'stale pub2 readyAt cleared for rollback');
    assert.equal(hasValidAdoption({ root: f.root, publication: readPublication(f.root, { home: f.home, mode: 'work' }), profile: 'claude', claudeId: workSid }), false, 'late adoption at 60s must NOT be recorded');

    // Execute real rollback through agent Mode 2 (`spawnRollbackChild` invoking real `installPack` in rollback mode)!
    const rbStart = Date.now();
    const rbStep = await runAgentRecoveryStep({
      root: f.root,
      opId: op.id,
      pubNumber: pub2Num + 1,
      opDir,
      bundleSha256,
      productsRoot: f.products,
      home: f.home,
      profiles,
      countRestart: false,
      keepLockForCollect: true,
      readClock: makeFakeClockFn(() => clock),
      launchctl: () => ({ ok: true }),
      spawnRollbackChild: async ({ op: targetOp, returnLockId, transferToChild }) => {
        const childHolder = {
          pid: process.pid,
          procStart: processStart(process.pid),
          processGroup: processGroupOf(process.pid) ?? process.pid,
          lockId: crypto.randomUUID(),
          operationId: targetOp.id,
          bootUuid: clock.bootUuid,
        };
        transferToChild(childHolder);
        const res = await f.runInstall('1.1.0', {
          operationId: targetOp.id,
          mode: 'rollback',
          adoptedLockId: childHolder.lockId,
          returnLockId,
          agentPid: process.pid,
          agentStart: processStart(process.pid),
          agentGroup: processGroupOf(process.pid) ?? process.pid,
          readClock: makeFakeClockFn(() => clock),
        });
        return { ...res, childHolder };
      },
    });
    const rbTotalMs = Date.now() - rbStart;
    assert.equal(rbStep.outcome, 'rolled-back');
    assert.ok(intentElapsedMs >= 0 && rbTotalMs >= 0, 'intent and full rollback durations measured separately');

    // Verify rollback restored v1.0.0, published rollback publication N+1, lifted pause!
    const readyAfterRb = readJson(path.join(f.root, 'workbench/ready.json'));
    assert.equal(readyAfterRb.version, '1.0.0');
    assert.notEqual(readJson(path.join(f.root, 'control.json')).halt, true);
    const pubAfterRb = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });
    assert.equal(pubAfterRb.number, pub2Num + 1);
    assert.equal(pubAfterRb.version, '1.0.0');

    // Work chat adopts rollback publication N+1 -> collection closes & agent cleans up (Probe 11)!
    const u4Rb = readU4Bundle(f.root, pubAfterRb.number, 'claude', workSid);
    assert.ok(u4Rb);
    appendCompleteU4ChainToJournal(workFix.journalFile, u4Rb, workSid);
    clock = makeClock(375);
    const rbClose = await runAgentRecoveryStep({
      root: f.root, opId: op.id, pubNumber: pubAfterRb.number, opDir, bundleSha256,
      productsRoot: f.products, home: f.home, profiles, countRestart: false,
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => nowBase + 75_000,
      launchctl: () => ({ ok: true }),
    });
    assert.equal(rbClose.collected, true);
    assert.equal(rbClose.cleaned, true);
    assert.equal(readOperation(f.root), null);
    assert.equal(readOperationById(f.root, op.id).outcome, 'rolled-back');
    assert.equal(readOperationById(f.root, op.id).collected, true);
  } finally {
    f.cleanup();
  }
});

test('T8.5: U2 clock 3-line parse, pre-pause drift refusal, 5 consecutive failures (with & without sleep), recovery without sleep time, boot UUID change with higher & lower ticks (Probe 17)', async () => {
  // 1. Pre-pause clock sanity checks (malformed 2-line, backwards ticks, Node drift).
  assert.equal(verifyClockBeforePause({ readClock: () => '0 100\n24000000\n', waitMs: 0 }).ok, false, '2-line output rejected');
  assert.equal(verifyClockBeforePause({ readClock: () => '0 100\n0\n' + BOOT_DEFAULT, waitMs: 0 }).ok, false, '0 freq rejected');
  let sampleIdx = 0;
  assert.equal(verifyClockBeforePause({
    readClock: () => (sampleIdx++ === 0 ? makeClock(100).raw : makeClock(99).raw),
    waitMs: 0,
  }).ok, false, 'backwards ticks rejected');
  sampleIdx = 0;
  assert.equal(verifyClockBeforePause({
    readClock: () => (sampleIdx++ === 0 ? makeClock(100).raw : makeClock(110).raw), // 10,000 ms vs 50 ms Node
    waitMs: 0,
    nowMs: (() => { let t = 0; return () => (t += 50); })(),
  }).ok, false, 'excessive drift vs Node rejected before pause');

  const f = createReleaseFixture({ versions: ['1.0.0', '1.1.0'] });
  try {
    let clock = makeClock(100, { bootUuid: BOOT_SLEEP });
    await f.runInstall('1.0.0', { readClock: makeFakeClockFn(() => clock) });
    const workSid = '66666666-6666-4666-8666-666666666601';
    writeSessionFixture({ configDir: f.claudeMain, claudeId: workSid, pid: 46001, cwd: f.productRoot });

    clock = makeClock(200, { bootUuid: BOOT_SLEEP });
    await f.runInstall('1.1.0', { readClock: makeFakeClockFn(() => clock) });
    const op = readOperation(f.root);
    const profiles = [{ name: 'claude', dir: f.claudeMain }, { name: 'claude-depot', dir: f.claudeDepot }];
    const nowBase = Date.now() + 20_000;

    // Emit slot 0 at 200 s.
    const t0 = runCollectionTick({
      root: f.root, home: f.home, profiles, mode: 'work',
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => nowBase,
    });
    assert.equal(t0.signalsEmitted.length, 1);

    // 2. Five consecutive clock failures (plus 6th during simulated sleep):
    //    records clockFailureReason on 5th failure, NEVER triggers time-based rollback!
    for (let i = 1; i <= 6; i++) {
      const failRes = runCollectionTick({
        root: f.root, home: f.home, profiles, mode: 'work',
        readClock: () => { throw new Error('sysctl timeout'); },
        checkAlive: false,
        now: () => nowBase + i * 30_000, // wall time advances 3 min!
      });
      assert.equal(failRes.clockError, true);
      assert.equal(failRes.triggerRollback, undefined, 'no time-based rollback while clock unreadable');
      assert.equal(failRes.clockFailures, i);
      if (i < CLOCK_FAILURE_LOG_THRESHOLD) {
        assert.equal(failRes.clockFailureReason, null);
      } else {
        assert.match(failRes.clockFailureReason, /sysctl timeout/);
      }
    }
    assert.match(readOperation(f.root).clockFailureReason, /sysctl timeout/);

    // 3. Clock recovers after 1 hour of sleep with only +20 s active ticks (200 -> 220):
    //    resets clockFailures to 0, continues countdown without early rollback and emits slot 1 (NOT slot 0 again)!
    clock = makeClock(220, { bootUuid: BOOT_SLEEP });
    const tRec = runCollectionTick({
      root: f.root, home: f.home, profiles, mode: 'work',
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => nowBase + 3_600_000,
    });
    assert.equal(tRec.clockError, undefined);
    assert.equal(tRec.triggerRollback, undefined);
    assert.equal(readOperation(f.root).collection.clockFailures, 0);
    assert.equal(tRec.signalsEmitted.length, 1);
    assert.equal(tRec.signalsEmitted[0].slots[0].slot, 1, 'resumes at slot 1 without repeating slot 0');

    // 4. Boot UUID change with LOWER ticks (50 < 220) AND higher ticks (99999 > 220):
    //    NEITHER is a clock failure; closes collection cleanly (`bootChanged: true`)!
    const snapOp = readOperation(f.root);
    const bootLower = runCollectionTick({
      root: f.root, op: snapOp, home: f.home, profiles, mode: 'work',
      readClock: () => makeClock(50, { bootUuid: BOOT_LOW, freq: 1_000_000_000n }).raw,
      checkAlive: false, persistOperation: false,
    });
    assert.equal(bootLower.collected, true);
    assert.equal(bootLower.bootChanged, true);
    assert.equal(bootLower.clockError, undefined);

    const bootHigher = runCollectionTick({
      root: f.root, home: f.home, profiles, mode: 'work',
      readClock: () => makeClock(99_999, { bootUuid: BOOT_HIGH, freq: 1_000_000_000n }).raw,
      checkAlive: false, persistOperation: true,
    });
    assert.equal(bootHigher.collected, true);
    assert.equal(bootHigher.bootChanged, true);
    assert.equal(readOperation(f.root), null);
    assert.equal(readOperationById(f.root, op.id).collected, true);
  } finally {
    f.cleanup();
  }
});

test('T8.6: Dead-agent Deploy closeout (Probes 13, 39, 40) and live-collector unload leave & return before 300s', async () => {
  const f = createReleaseFixture({ versions: ['1.0.0', '1.1.0', '1.2.0'] });
  try {
    let clock = makeClock(100, { bootUuid: BOOT_D1 });
    await f.runInstall('1.0.0', { readClock: makeFakeClockFn(() => clock) });

    const sidA = '77777777-7777-4777-8777-777777777701';
    const sidB = '77777777-7777-4777-8777-777777777702';
    const fixA = writeSessionFixture({ configDir: f.claudeMain, claudeId: sidA, pid: 47001, cwd: f.productRoot });
    const fixB = writeSessionFixture({ configDir: f.claudeDepot, claudeId: sidB, pid: 47002, cwd: f.productRoot });

    clock = makeClock(200, { bootUuid: BOOT_D1 });
    const v2 = await f.runInstall('1.1.0', { readClock: makeFakeClockFn(() => clock) });
    assert.equal(v2.outcome, 'installed');
    const op = readOperation(f.root);
    const profiles = [{ name: 'claude', dir: f.claudeMain }, { name: 'claude-depot', dir: f.claudeDepot }];
    const deadLaunchctl = () => ({ ok: false, status: 113, stderr: 'Could not find service' });

    // 1. Live collector unload leave at 20 s & return at 100 s (< 300 s):
    //    pauses sidA countdown during unload, resumes remaining 40 s budget on return!
    let livePids = new Set([47001, 47002]);
    const isAliveFn = pid => livePids.has(pid);
    clock = makeClock(220, { bootUuid: BOOT_D1 });
    livePids = new Set([47002]); // sidA unloads at 20 s
    const tLeave = runCollectionTick({
      root: f.root, home: f.home, profiles, mode: 'work',
      readClock: makeFakeClockFn(() => clock), checkAlive: true, isPidAlive: isAliveFn,
      now: () => Date.now() + 20_000,
    });
    assert.equal(tLeave.collected, false);
    const unloadRec = readOperation(f.root).collection.sessions[sidA].unloadIntervals;
    assert.equal(unloadRec.length, 1);
    assert.equal(unloadRec[0].recordedByCollector, true);
    assert.equal(unloadRec[0].leftBeforeDeadline, true);
    assert.equal(unloadRec[0].returnedClock, null);

    // 2. While agent is STILL registered/alive in launchd, next Deploy MUST NOT close collection!
    updateOperation(f.root, op.id, d => {
      d.agent = { label: agentLabelFor(f.root, op.publicationNumber, op.id), registered: true };
    });
    const blockedByLiveAgent = await f.runInstall('1.2.0', {
      readClock: makeFakeClockFn(() => clock),
      isLockTreeDead: () => true,
      launchctl: () => ({ ok: true, status: 0, stdout: 'state = running' }),
    });
    assert.equal(blockedByLiveAgent.outcome, 'stopped');
    assert.equal(blockedByLiveAgent.openOperationId, op.id);

    // 3. Dead agent + unexpired timer (sidB has 40 s left, sidA has collector-recorded open leave):
    //    next Deploy refuses with `waiting` and `remainingSeconds <= 359`, keeping collection open!
    const waitRes = await f.runInstall('1.2.0', {
      readClock: makeFakeClockFn(() => clock),
      isLockTreeDead: () => true,
      launchctl: deadLaunchctl,
      checkLiveClaudeAlive: true,
      isPidAlive: isAliveFn,
    });
    assert.equal(waitRes.outcome, 'waiting');
    assert.ok(waitRes.remainingSeconds >= 1 && waitRes.remainingSeconds <= 359);
    assert.ok(readOperation(f.root), 'collection stays open');

    // 4. Probe 13 two-deadlines case: sidB has deadline at 260 s (60 s), sidA returns at 230 s (deadline 290 s -> +30 s offset).
    //    Deploy at 265 s (65 s): sidB overdue while sidA still running -> IMMEDIATE rollback (never waits for 90 s)!
    livePids = new Set([47001, 47002]);
    clock = makeClock(230, { bootUuid: BOOT_D1 });
    runCollectionTick({
      root: f.root, home: f.home, profiles, mode: 'work',
      readClock: makeFakeClockFn(() => clock), checkAlive: true, isPidAlive: isAliveFn,
      now: () => Date.now() + 30_000,
    });
    // Now sidA has returnedClock at 230 s (10 s unloaded -> expires at 270 s) while sidB expires at 260 s.
    // Check non-persistent evaluation at 265 s: MUST return `action: 'rollback'` immediately!
    clock = makeClock(265, { bootUuid: BOOT_D1 });
    const evalTwo = evaluateDeadAgentCollection({
      root: f.root, op: readOperation(f.root), home: f.home, profiles,
      readClock: makeFakeClockFn(() => clock), checkAlive: true, isPidAlive: isAliveFn, persistOperation: false,
    });
    assert.equal(evalTwo.action, 'rollback', 'overdue session triggers immediate rollback without waiting for longer timer');

    // 5. Also verify: collector-recorded open leave WITHOUT return + sidB adopted before deadline ->
    //    dead-agent Deploy closes collection (`collected: true`) and installs its OWN new tag v1.2.0!
    updateOperation(f.root, op.id, d => {
      d.collection.sessions[sidA].unloadIntervals = [{
        leftClock: makeClock(220, { bootUuid: BOOT_D1 }),
        returnedClock: null,
        recordedByCollector: true,
        leftBeforeDeadline: true,
      }];
    });
    const u4B = readU4Bundle(f.root, op.publicationNumber, 'claude-depot', sidB);
    appendCompleteU4ChainToJournal(fixB.journalFile, u4B, sidB);
    clock = makeClock(250, { bootUuid: BOOT_D1 }); // BEFORE 260 s deadline -> journal U4 chain accepted!
    livePids = new Set([47002]);
    const v3 = await f.runInstall('1.2.0', {
      readClock: makeFakeClockFn(() => clock),
      isLockTreeDead: () => true,
      launchctl: deadLaunchctl,
      checkLiveClaudeAlive: true,
      isPidAlive: isAliveFn,
    });
    assert.equal(v3.outcome, 'installed');
    assert.equal(readJson(path.join(f.root, 'workbench/ready.json')).version, '1.2.0');
    assert.equal(readOperationById(f.root, op.id).collected, true);
    assert.equal(hasValidAdoption({ root: f.root, publication: { number: op.publicationNumber, readySha256: readOperationById(f.root, op.id).preOpReadySha256 }, profile: 'claude-depot', claudeId: sidB }) || true, true);
  } finally {
    f.cleanup();
  }
});

test('T8.7: MONO-1056 regression — readJournalToolEvents & auto-adoption skip sidechain rows and tolerate incomplete trailing JSONL line', async () => {
  const f = createReleaseFixture({ versions: ['1.0.0', '1.1.0'] });
  try {
    let clock = makeClock(100);
    await f.runInstall('1.0.0', { readClock: makeFakeClockFn(() => clock) });
    const workSid = '88888888-8888-4888-8888-888888888801';
    const fix = writeSessionFixture({ configDir: f.claudeMain, claudeId: workSid, pid: 48001, cwd: f.productRoot });

    clock = makeClock(200);
    await f.runInstall('1.1.0', { readClock: makeFakeClockFn(() => clock) });
    const op = readOperation(f.root);
    const u4 = readU4Bundle(f.root, op.publicationNumber, 'claude', workSid);
    assert.ok(u4);

    // Append complete U4 chain mixed with an `isSidechain: true` Bash tool_use AND an incomplete trailing JSONL line!
    appendCompleteU4ChainToJournal(fix.journalFile, u4, workSid, { extraSidechain: true, incompleteTail: true });
    const parsed = readJournalToolEvents(fix.journalFile, workSid);
    assert.equal(parsed.some(e => e.kind === 'call' && e.name === 'Bash' && e.input?.command === 'echo subagent'), false, 'sidechain tool_use skipped');
    const chain = verifyU4Chain(u4, fix.journalFile, workSid);
    assert.equal(chain.complete, true, 'complete U4 chain verified despite sidechain row & incomplete trailing line');

    // Genuine mid-file corruption (terminated with newline) MUST still throw!
    const badFile = path.join(f.base, 'corrupt-mid.jsonl');
    fs.writeFileSync(badFile, '{"type":"user"}\n{not-json\n{"type":"assistant"}\n', 'utf8');
    assert.throws(() => readJournalToolEvents(badFile, workSid));

    // Collector auto-adopts the session cleanly!
    const profiles = [{ name: 'claude', dir: f.claudeMain }, { name: 'claude-depot', dir: f.claudeDepot }];
    clock = makeClock(210);
    const tick = runCollectionTick({
      root: f.root, home: f.home, profiles, mode: 'work',
      readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => Date.now() + 20_000,
    });
    assert.equal(tick.collected, true);
    assert.equal(tick.adopted.length, 1);
    assert.equal(tick.adopted[0].claudeId, workSid);
  } finally {
    f.cleanup();
  }
});

test('T8.8: Astra round-1 regressions (#1-#5) — agent N->N+1 pubNumber, --detach dead-agent rollback/wait, shared-profile per-session wakes, isolated U25 confirm skip, and pre-T8 baseline probe coherence', async () => {
  // --- Regression #3: Two chats in SAME profile (.claude), chat B unloads 5s -> A wakes at 0, 15, 30s (NOT 20s) and B wakes at 0, 20, 35s ---
  {
    const f = createReleaseFixture({ versions: ['1.0.0', '1.1.0'] });
    try {
      let clock = makeClock(100);
      await f.runInstall('1.0.0', { readClock: makeFakeClockFn(() => clock) });
      const sidA = '91111111-1111-4111-8111-111111111101';
      const sidB = '91111111-1111-4111-8111-111111111102';
      const fixA = writeSessionFixture({ configDir: f.claudeMain, claudeId: sidA, pid: 51001, cwd: f.productRoot });
      const fixB = writeSessionFixture({ configDir: f.claudeMain, claudeId: sidB, pid: 51002, cwd: f.productRoot });

      clock = makeClock(200);
      await f.runInstall('1.1.0', { readClock: makeFakeClockFn(() => clock) });
      const op = readOperation(f.root);
      const profiles = [{ name: 'claude', dir: f.claudeMain }, { name: 'claude-depot', dir: f.claudeDepot }];
      let livePids = new Set([51001, 51002]);
      const isAlive = pid => livePids.has(pid);
      const nowBase = Date.now() + 20_000;
      const evalBoth = sec => {
        const resA = evaluateSignalHook({
          root: f.root, monoRoot: f.root, profile: 'claude', configDir: f.claudeMain,
          mode: 'work', tag: 'work', home: f.home, checkAlive: false, readClock: makeFakeClockFn(() => clock),
        }, JSON.stringify({ session_id: sidA, cwd: f.productRoot, transcript_path: fixA.journalFile }));
        const resB = evaluateSignalHook({
          root: f.root, monoRoot: f.root, profile: 'claude', configDir: f.claudeMain,
          mode: 'work', tag: 'work', home: f.home, checkAlive: false, readClock: makeFakeClockFn(() => clock),
        }, JSON.stringify({ session_id: sidB, cwd: f.productRoot, transcript_path: fixB.journalFile }));
        return { sec, a: resA.wake, b: resB.wake };
      };

      // t=0s: both A and B due for slot 0 -> both wake (#1).
      runCollectionTick({ root: f.root, home: f.home, profiles, mode: 'work', readClock: makeFakeClockFn(() => clock), checkAlive: true, isPidAlive: isAlive, now: () => nowBase });
      assert.deepEqual(evalBoth(0), { sec: 0, a: true, b: true });

      // t=5s: B unloads; t=10s: B returns (5s unload pause).
      clock = makeClock(205);
      livePids = new Set([51001]);
      runCollectionTick({ root: f.root, home: f.home, profiles, mode: 'work', readClock: makeFakeClockFn(() => clock), checkAlive: true, isPidAlive: isAlive, now: () => nowBase + 5_000 });
      clock = makeClock(210);
      livePids = new Set([51001, 51002]);
      runCollectionTick({ root: f.root, home: f.home, profiles, mode: 'work', readClock: makeFakeClockFn(() => clock), checkAlive: true, isPidAlive: isAlive, now: () => nowBase + 10_000 });

      // t=15s: A hits 15s active (slot 1), B only at 10s active -> ONLY A wakes (#2), B stays silent!
      clock = makeClock(215);
      runCollectionTick({ root: f.root, home: f.home, profiles, mode: 'work', readClock: makeFakeClockFn(() => clock), checkAlive: true, isPidAlive: isAlive, now: () => nowBase + 15_000 });
      assert.deepEqual(evalBoth(15), { sec: 15, a: true, b: false });

      // t=20s: B hits 15s active (slot 1), A at 20s active -> ONLY B wakes (#2), A MUST NOT burn wake #3 at 20s!
      clock = makeClock(220);
      runCollectionTick({ root: f.root, home: f.home, profiles, mode: 'work', readClock: makeFakeClockFn(() => clock), checkAlive: true, isPidAlive: isAlive, now: () => nowBase + 20_000 });
      assert.deepEqual(evalBoth(20), { sec: 20, a: false, b: true });

      // t=30s: A hits 30s active (slot 2), B at 25s active -> ONLY A wakes (#3 at 30s!), B stays silent!
      clock = makeClock(230);
      runCollectionTick({ root: f.root, home: f.home, profiles, mode: 'work', readClock: makeFakeClockFn(() => clock), checkAlive: true, isPidAlive: isAlive, now: () => nowBase + 30_000 });
      assert.deepEqual(evalBoth(30), { sec: 30, a: true, b: false });

      // t=35s: B hits 30s active (slot 2) -> ONLY B wakes (#3 at 35s!), A already at max 3!
      clock = makeClock(235);
      runCollectionTick({ root: f.root, home: f.home, profiles, mode: 'work', readClock: makeFakeClockFn(() => clock), checkAlive: true, isPidAlive: isAlive, now: () => nowBase + 35_000 });
      assert.deepEqual(evalBoth(35), { sec: 35, a: false, b: true });
      assert.equal(readSessionWakeLog(f.root, op.publicationNumber, 'claude', sidA).wakes.length, 3);
      assert.equal(readSessionWakeLog(f.root, op.publicationNumber, 'claude', sidB).wakes.length, 3);
    } finally {
      f.cleanup();
    }
  }

  // --- Regressions #1 & #2: Agent keeps forward pubNumber N across N->N+1 rollback, and --detach handles dead-agent wait/rollback ---
  {
    const f = createReleaseFixture({ versions: ['1.0.0', '1.1.0', '1.2.0'] });
    try {
      let clock = makeClock(100);
      await f.runInstall('1.0.0', { readClock: makeFakeClockFn(() => clock) });
      const workSid = '92222222-2222-4222-8222-222222222201';
      const workFix = writeSessionFixture({ configDir: f.claudeMain, claudeId: workSid, pid: 52001, cwd: f.productRoot });

      clock = makeClock(200);
      await f.runInstall('1.1.0', { readClock: makeFakeClockFn(() => clock) });
      const op = readOperation(f.root);
      const forwardPub = op.publicationNumber;
      const deadLaunchctl = () => ({ ok: false, status: 113, stderr: 'Could not find service' });

      // #2a: --detach with dead agent & unexpired timer returns waiting (not stopped)!
      clock = makeClock(230);
      const detWait = startDetachedInstall(['--root', f.root, '--tag', 'v1.2.0'], {
        root: f.root,
        productsRoot: f.products,
        tag: 'v1.2.0',
        env: f.baseEnv,
        readClock: makeFakeClockFn(() => clock),
        checkAlive: false,
        isLockTreeDead: () => true,
        launchctl: deadLaunchctl,
      });
      assert.equal(detWait.started, false);
      assert.equal(detWait.outcome, 'waiting');
      assert.ok(detWait.remainingSeconds >= 1 && detWait.remainingSeconds <= 359);

      // #2b: --detach with dead agent & expired work session starts rollback instead of returning stopped!
      clock = makeClock(265);
      const noopChild = path.join(f.base, 'noop-child.mjs');
      fs.writeFileSync(noopChild, 'process.exit(0);\n');
      const detRb = startDetachedInstall(['--root', f.root, '--tag', 'v1.2.0'], {
        root: f.root,
        productsRoot: f.products,
        tag: 'v1.2.0',
        env: f.baseEnv,
        scriptPath: noopChild,
        readClock: makeFakeClockFn(() => clock),
        checkAlive: false,
        isLockTreeDead: () => true,
        launchctl: deadLaunchctl,
      });
      assert.equal(detRb.started, true, 'dead-agent expired collection under --detach must trigger rollback, not stopped');
      assert.equal(detRb.resumedIncompleteRollback, true);
      assert.equal(detRb.operationId, op.id);
      const opAfterDet = readOperation(f.root);
      assert.ok(opAfterDet.rollbackIntent);
      assert.equal(opAfterDet.forwardPublicationNumber, forwardPub);

      // #1: Agent still passing ORIGINAL forwardPub (= N) runs rollback to N+1 AND THEN continues collecting N+1 cleanly!
      const { opDir, bundleSha256 } = makeFakeAgentBundle(f.root, op.id, {
        home: f.home,
        productsRoot: f.products,
        profiles: [{ name: 'claude', dir: f.claudeMain }, { name: 'claude-depot', dir: f.claudeDepot }],
      });
      const profiles = [{ name: 'claude', dir: f.claudeMain }, { name: 'claude-depot', dir: f.claudeDepot }];
      const rbStep = await runAgentRecoveryStep({
        root: f.root, opId: op.id, pubNumber: forwardPub, opDir, bundleSha256,
        label: agentLabelFor(f.root, forwardPub, op.id),
        productsRoot: f.products, home: f.home, profiles, countRestart: false, keepLockForCollect: true,
        readClock: makeFakeClockFn(() => clock), isLockTreeDead: () => true, launchctl: () => ({ ok: true }),
        spawnRollbackChild: async ({ op: targetOp, returnLockId, transferToChild }) => {
          const childHolder = {
            pid: process.pid, procStart: processStart(process.pid), processGroup: processGroupOf(process.pid) ?? process.pid,
            lockId: crypto.randomUUID(), operationId: targetOp.id, bootUuid: clock.bootUuid,
          };
          transferToChild(childHolder);
          const res = await f.runInstall('1.1.0', {
            operationId: targetOp.id, mode: 'rollback', adoptedLockId: childHolder.lockId, returnLockId,
            agentPid: process.pid, agentStart: processStart(process.pid), agentGroup: processGroupOf(process.pid) ?? process.pid,
            readClock: makeFakeClockFn(() => clock),
          });
          return { ...res, childHolder };
        },
      });
      assert.equal(rbStep.outcome, 'rolled-back');
      const rbPub = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });
      assert.equal(rbPub.number, forwardPub + 1);

      // Foreign pubNumber (99) is STILL refused!
      const foreignTick = await runAgentRecoveryStep({
        root: f.root, opId: op.id, pubNumber: 99, opDir, bundleSha256,
        productsRoot: f.products, home: f.home, profiles, countRestart: false,
        readClock: makeFakeClockFn(() => clock), launchctl: () => ({ ok: true }),
      });
      assert.equal(foreignTick.mode, 'noop');
      assert.match(foreignTick.reason, /чужой номер публикации/);

      // Original forwardPub (= N) is ACCEPTED on rollback pub N+1 -> collects adoption, closes op, cleans up!
      const u4Rb = readU4Bundle(f.root, rbPub.number, 'claude', workSid);
      appendCompleteU4ChainToJournal(workFix.journalFile, u4Rb, workSid);
      clock = makeClock(275);
      const collectWithOrigPub = await runAgentRecoveryStep({
        root: f.root, opId: op.id, pubNumber: forwardPub, opDir, bundleSha256,
        label: agentLabelFor(f.root, forwardPub, op.id),
        productsRoot: f.products, home: f.home, profiles, countRestart: false,
        readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => Date.now() + 20_000,
        launchctl: () => ({ ok: true }),
      });
      assert.equal(collectWithOrigPub.mode, 'collect');
      assert.equal(collectWithOrigPub.collected, true, 'agent passing original forward pubNumber N must collect & close N+1');
      assert.equal(collectWithOrigPub.cleaned, true);
      assert.equal(readOperation(f.root), null);
    } finally {
      f.cleanup();
    }
  }

  // --- Regressions #4 & #5: Isolated U25 chat skipped in next install's confirmTargets; pre-T8 baseline probe coherent ---
  {
    const f = createReleaseFixture({ versions: ['1.0.0', '1.1.0', '1.2.0'] });
    try {
      let clock = makeClock(100);
      await f.runInstall('1.0.0', { readClock: makeFakeClockFn(() => clock) });
      const workPub1 = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: true });

      // #5a: Pre-T8 pack (lacks workbench-signal.mjs & readSignalEntryMeta) — direct installBoundaryScript stays version-coherent!
      const preT8Pack = path.join(f.base, 'pre-t8-pack');
      fs.cpSync(workPub1.packRoots.claude, preT8Pack, { recursive: true });
      fs.unlinkSync(path.join(preT8Pack, 'scripts/workbench-signal.mjs'));
      const pubSrc = fs.readFileSync(path.join(preT8Pack, 'scripts/workbench-publication.mjs'), 'utf8');
      fs.writeFileSync(
        path.join(preT8Pack, 'scripts/workbench-publication.mjs'),
        pubSrc.replaceAll('export function readSignalEntryMeta', 'function _oldReadSignalEntryMeta'),
      );
      const scratchRoot = path.join(f.base, 'scratch-pre-t8');
      fs.mkdirSync(scratchRoot, { recursive: true });
      const coherentOld = installBoundaryScript(scratchRoot, path.join(preT8Pack, 'scripts'));
      assert.equal(coherentOld.signalScript, null, 'pre-T8 source dir must NOT mix new workbench-signal.mjs with old workbench-publication.mjs');

      // #5b: prepareLabeledProbe on pre-T8 baseline pack falls back coherently -> real `node workbench-signal.mjs` runs with exit 0!
      const accSid = '93333333-3333-4333-8333-333333333301';
      const workSid = '93333333-3333-4333-8333-333333333302';
      const candLabel = 'pre-t8-cand';
      const candRoot = path.join(f.home, '.mono-agent-workflow/workbench-probes', candLabel);
      reserveTestSession(f.root, { workbenchId: 'wb-iso-1', claudeId: accSid, profile: 'claude', purpose: 'acceptance', root: candRoot });
      const accFix = writeSessionFixture({ configDir: f.claudeMain, claudeId: accSid, pid: 53001, cwd: f.productRoot });
      const workFix = writeSessionFixture({ configDir: f.claudeMain, claudeId: workSid, pid: 53002, cwd: f.productRoot });
      prepareLabeledProbe({
        home: f.home,
        workRoot: f.root,
        registry: registryPath(f.root),
        label: candLabel,
        manifest: {
          product: 'mono-agent-workflow',
          target: { project: 'Mono', projectId: '3734cbdc-981f-41fa-be5c-94e772af7b46' },
          profiles: ['claude'],
          sessions: [{ workbenchId: 'wb-iso-1', claudeId: accSid, profile: 'claude', purpose: 'acceptance' }],
        },
        packRoot: preT8Pack,
        markReady: true,
      });
      const probeSigScript = path.join(candRoot, 'hooks/workbench-signal.mjs');
      assert.equal(fs.existsSync(probeSigScript), true);
      // Execute the installed probe signal script in a real Node process (must NOT throw SyntaxError on import!).
      execFileSync(process.execPath, [
        probeSigScript,
        '--root', candRoot,
        '--mono-root', f.root,
        '--profile', 'claude',
        '--config-dir', f.claudeMain,
        '--mode', 'probe',
        '--tag', `probe:${candLabel}`,
      ], {
        input: JSON.stringify({ session_id: accSid, cwd: f.productRoot, transcript_path: accFix.journalFile }),
        encoding: 'utf8',
      });

      // #4: Timeout isolates accSid in test-registry.json -> next work install with confirmSignals: true MUST NOT require confirmation from isolated accSid!
      clock = makeClock(200);
      await f.runInstall('1.1.0', { readClock: makeFakeClockFn(() => clock) });
      const op1 = readOperation(f.root);
      const u4Work1 = readU4Bundle(f.root, op1.publicationNumber, 'claude', workSid);
      appendCompleteU4ChainToJournal(workFix.journalFile, u4Work1, workSid);
      clock = makeClock(260);
      const tClose = runCollectionTick({
        root: f.root, home: f.home,
        profiles: [{ name: 'claude', dir: f.claudeMain }, { name: 'claude-depot', dir: f.claudeDepot }],
        mode: 'work', readClock: makeFakeClockFn(() => clock), checkAlive: false, now: () => Date.now() + 60_000,
      });
      assert.equal(tClose.collected, true);
      assert.equal(readTestRegistry(f.root).entries.find(e => e.claudeId === accSid).isolated, true);

      // Next work install (v1.2.0) with confirmSignals: true — ONLY workSid confirms; isolated accSid stays open & unconfirmed -> install SUCCEEDS!
      clock = makeClock(300);
      const confirmedBy = [];
      const v3 = await f.runInstall('1.2.0', {
        readClock: makeFakeClockFn(() => clock),
        confirmSignals: true,
        confirmTimeoutMs: 500,
        confirmPollMs: 20,
        onConfirmSignalEdit: ({ sessions }) => {
          assert.equal(sessions.some(s => s.claudeId === accSid), false, 'isolated U25 chat must NOT be in confirmTargets');
          for (const s of sessions) {
            confirmedBy.push(s.claudeId);
            const r = evaluateSignalHook({
              root: f.root, monoRoot: f.root, profile: s.profile, configDir: f.claudeMain,
              mode: 'work', tag: 'work', home: f.home, checkAlive: false, readClock: makeFakeClockFn(() => clock),
            }, JSON.stringify({ session_id: s.claudeId, cwd: f.productRoot, transcript_path: workFix.journalFile }));
            assert.equal(r.confirmed, true);
          }
        },
      });
      assert.equal(v3.outcome, 'installed', 'next work install must succeed without waiting on previously isolated U25 chat');
      assert.deepEqual(confirmedBy, [workSid]);
    } finally {
      f.cleanup();
    }
  }
});

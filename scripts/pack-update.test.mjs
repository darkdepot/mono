import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import { cloneTree } from './test-fixtures/clone-tree.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { atomicJson, currentBootUuid, processStart, readJson } from './runtime.mjs';
import { fixtureGitEnv, fixtureProduct, registryPath } from './fixtures/workbench.mjs';
import {
  buildUpdateEnv,
  buildUpdatePlist,
  drainPendingBackgroundUpdates,
  enqueueBackgroundUpdate,
  formatUpdateSummary,
  inspectCodexLocalState,
  isChatGptOrCodexProcess,
  normalizeUpdateRequest,
  readBackgroundUpdateStatus,
  runBackgroundUpdate,
  updateActivePath,
  updateLabelFor,
  updateLogPath,
  updatePlistPath,
  updateRequestPath,
  updateStatusPath,
} from './pack-update.mjs';
import { installPack } from './pack-install.mjs';
import { packDefaults } from './settings.mjs';
import { defaultReleasesRoot, publishSideBySideRelease, readCurrentRelease } from './pack-releases.mjs';
import { extractReleaseTree } from './pack-tree.mjs';
import { agentLeftoversPath } from './workbench-agent.mjs';
import { createOperation, readOperation, updateOperation } from './workbench-operation.mjs';
import { readPublication } from './workbench-publication.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PACK_UPDATE_SCRIPT = fileURLToPath(new URL('./pack-update.mjs', import.meta.url));
const PACK_INSTALL_SCRIPT = fileURLToPath(new URL('./pack-install.mjs', import.meta.url));
const BOOT_A = 'BOOT-UPD-AAAAAAAA-1111-1111-1111-111111111111';
const makeClock = (sec, bootUuid = BOOT_A) => ({ ticks: (BigInt(sec) * 1000n).toString(), freq: '1000', bootUuid });

function makeWorkspace(t, prefix = 'mono-pack-update-') {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const [claude, codex, root, product, repo, binDir, releasesDir] = [
    path.join(home, '.claude'), path.join(home, '.codex'),
    path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow'),
    path.join(home, 'Mono'), path.join(tmp, 'repo'), path.join(tmp, 'bin'), path.join(tmp, 'releases'),
  ];
  for (const d of [claude, codex, root, product, repo, binDir, releasesDir]) fs.mkdirSync(d, { recursive: true });
  const config = path.join(product, '.agents/mono-workflow.config.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  atomicJson(config, { projectName: 'Mono', linearTeam: 'Mono', orchestration: { dispatch: { product: 'mono-agent-workflow' }, delivery: { releaseVerification: false } }, qa: { beforeMerge: false } });
  atomicJson(path.join(root, 'control.json'), { state: 'idle' });
  atomicJson(path.join(root, 'workers.json'), {});
  atomicJson(path.join(root, 'qa/legacy-publications.json'), { version: 1, passes: {} });
  fs.mkdirSync(path.join(claude, 'plugins/marketplaces/mono-marketplace'), { recursive: true });
  atomicJson(path.join(claude, 'settings.json'), { extraKnownMarketplaces: { 'mono-marketplace': { source: { source: 'github', repo: 'darkdepot/mono' }, autoUpdate: false } } });
  atomicJson(path.join(claude, 'plugins/known_marketplaces.json'), { 'mono-marketplace': { source: { source: 'github', repo: 'darkdepot/mono' }, autoUpdate: false } });
  atomicJson(path.join(claude, 'plugins/installed_plugins.json'), { plugins: {} });
  fs.mkdirSync(path.dirname(registryPath(root)), { recursive: true });
  fs.writeFileSync(registryPath(root), JSON.stringify([fixtureProduct(product, 'mono-agent-workflow', 0, 'Mono', 'MONO')], null, 2), { mode: 0o600 });

  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env: fixtureGitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test');
  git('remote', 'add', 'origin', 'https://github.com/darkdepot/mono.git');
  for (const d of ['templates', 'agents']) cloneTree(path.join(REPO_ROOT, d), path.join(repo, d));
  fs.mkdirSync(path.join(repo, 'skills/qa'), { recursive: true });
  cloneTree(path.join(REPO_ROOT, 'skills/qa/templates'), path.join(repo, 'skills/qa/templates'));
  fs.cpSync(path.join(REPO_ROOT, 'scripts'), path.join(repo, 'scripts'), {
    recursive: true, verbatimSymlinks: true,
    filter: s => !s.split(path.sep).some(p => ['fixtures', 'test-fixtures'].includes(p)) && !s.endsWith('.test.mjs'),
  });
  fs.mkdirSync(path.join(repo, 'references'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'references/qa-recipes.md'), path.join(repo, 'references/qa-recipes.md'));
  fs.mkdirSync(path.join(repo, 'skills/ship'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'skills/ship/SKILL.md'), '# ship\n');

  const writeTag = version => {
    fs.writeFileSync(path.join(repo, 'VERSION'), `${version}\n`);
    git('add', '.'); git('commit', '-qm', `v${version}`); git('tag', `v${version}`);
    const sha = git('rev-parse', `v${version}^{commit}`);
    const dir = path.join(releasesDir, version);
    fs.mkdirSync(dir, { recursive: true });
    const archive = path.join(tmp, `${version}.tar`);
    extractReleaseTree(repo, `v${version}`, dir, archive, fixtureGitEnv);
    fs.rmSync(archive, { force: true });
    return { tag: `v${version}`, version, sha, dir };
  };
  const [v11, v12, v13] = ['1.1.0', '1.2.0', '1.3.0'].map(writeTag);
  const shaMap = { '1.1.0': v11.sha, '1.2.0': v12.sha, '1.3.0': v13.sha };

  // Seed Codex cache at v1.1.0 so deferral checks verify the old cache stays intact.
  const codexCache11 = path.join(codex, 'plugins/cache/mono-marketplace/mono/1.1.0');
  fs.mkdirSync(path.dirname(codexCache11), { recursive: true });
  cloneTree(v11.dir, codexCache11);
  atomicJson(path.join(codexCache11, '.codex-marketplace-install.json'), { revision: v11.sha });
  fs.writeFileSync(path.join(codex, 'config.toml'), '[marketplaces.mono-marketplace]\nsource_type = "git"\nsource = "https://github.com/darkdepot/mono.git"\nref = "v1.1.0"\n');

  const cloneTreeUrl = new URL('./test-fixtures/clone-tree.mjs', import.meta.url).href;
  const cliLog = path.join(tmp, 'cli-calls.jsonl');
  const writeBin = (name, body) => fs.writeFileSync(path.join(binDir, name), body, { mode: 0o755 });
  writeBin('claude', `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
import { cloneTree } from ${JSON.stringify(cloneTreeUrl)};
const a=process.argv.slice(2),cfg=process.env.CLAUDE_CONFIG_DIR||path.join(process.env.HOME,'.claude');
fs.appendFileSync(${JSON.stringify(cliLog)},JSON.stringify({tool:'claude',args:a})+'\\n');
const r=f=>fs.existsSync(f)?JSON.parse(fs.readFileSync(f,'utf8')):{};
if(a.includes('auth'))process.exit((console.log('{"loggedIn":true}'),0));
if(a[0]==='plugin'&&a[1]==='list')process.exit((console.log('{"installed":[],"errors":[]}'),0));
if(a[0]==='plugin'&&a[1]==='marketplace')process.exit(0);
if(a[0]==='plugin'&&(a[1]==='install'||a[1]==='update')){
  const ver=(r(path.join(cfg,'settings.json'))?.extraKnownMarketplaces?.['mono-marketplace']?.source?.ref||'v1.1.0').replace(/^v/,'');
  const dst=path.join(cfg,'plugins/cache/mono-marketplace/mono',ver);
  fs.rmSync(dst,{recursive:true,force:true});fs.mkdirSync(path.dirname(dst),{recursive:true});
  cloneTree(path.join(${JSON.stringify(releasesDir)},ver),dst);
  const reg=r(path.join(cfg,'plugins/installed_plugins.json'));reg.plugins=reg.plugins||{};
  reg.plugins['mono@mono-marketplace']=[{version:ver,gitCommitSha:${JSON.stringify(shaMap)}[ver],installPath:dst,scope:'user'}];
  fs.writeFileSync(path.join(cfg,'plugins/installed_plugins.json'),JSON.stringify(reg,null,2));process.exit(0);
}
if(a[0]==='-p'){
  const row=(r(path.join(cfg,'plugins/installed_plugins.json')).plugins?.['mono@mono-marketplace']||[])[0];
  console.log(JSON.stringify({type:'system',subtype:'init',plugins:row?[{name:'mono',source:'mono@mono-marketplace',path:row.installPath}]:[],skills:['mono:ship']}));
  console.log(JSON.stringify({type:'result',is_error:false,result:'OK'}));process.exit(0);
}
`);
  writeBin('codex', `#!${process.execPath}
const fs=require('fs'),a=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cliLog)},JSON.stringify({tool:'codex',args:a})+'\\n');
process.exit(0);
`);
  writeBin('jq', `#!${process.execPath}
const d=JSON.parse(require('fs').readFileSync(0,'utf8'));
if(typeof d?.session_id==='string'&&d.session_id){process.stdout.write(d.session_id+'\\n');process.exit(0);}process.exit(1);
`);
  writeBin('gh', '#!/bin/sh\necho "[]"\n');

  const env = {
    HOME: home, USER: process.env.USER || 'testuser', LOGNAME: process.env.LOGNAME || process.env.USER || 'testuser',
    TMPDIR: tmp, PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin:/bin:/usr/sbin:/sbin`,
    MONO_CLAUDE_LOGIN_CHECK: 'off',
  };
  const readCliCalls = () => (fs.existsSync(cliLog) ? fs.readFileSync(cliLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  const clearCliCalls = () => { if (fs.existsSync(cliLog)) fs.unlinkSync(cliLog); };
  return { tmp, home, claude, codex, codexCache11, root, config, repo, binDir, env, v11, v12, v13, readCliCalls, clearCliCalls, jqBin: path.join(binDir, 'jq') };
}

test('MONO-1088: launchd plist, env hygiene, no stale queued overwrite after kickstart, coalescing and resume', t => {
  const f = makeWorkspace(t, 'mono-1088-plist-');
  const launchCalls = [];
  let reqIdSeen = null;
  const mockLaunchctl = args => {
    launchCalls.push(args);
    // Simulate publisher starting immediately on kickstart and writing `preparing` to status.json!
    if (args[0] === 'kickstart' && reqIdSeen) {
      const sf = updateStatusPath(f.root, reqIdSeen);
      atomicJson(sf, { ...readJson(sf), state: 'preparing', publisher: { pid: 999001, procStart: 'LIVE', processGroup: 999001, bootUuid: BOOT_A } });
    }
    return { ok: true, status: 0, stdout: '', stderr: '' };
  };
  const polluted = { ...f.env, ANTHROPIC_API_KEY: 'sk-secret', OPENAI_API_KEY: 'sk-oai', GH_TOKEN: 'gho-sec', CLAUDE_CONFIG_DIR: f.claude, CODEX_HOME: f.codex, CLAUDE_SESSION_ID: 's1', CLAUDE_CODE_SESSION_ID: 's2' };

  const enq = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: polluted }, {
    platform: 'darwin', uid: 501, bootUuid: BOOT_A,
    launchctl: args => {
      if (args[0] === 'bootstrap') reqIdSeen = path.basename(path.dirname(args[2]));
      return mockLaunchctl(args);
    },
  });
  assert.equal(enq.code, 0);
  assert.equal(enq.started, true);
  assert.equal(enq.launchMode, 'launchd');
  // Parent MUST NOT overwrite the publisher's `preparing` status back to stale `queued` after kickstart!
  assert.equal(readJson(updateStatusPath(f.root, enq.requestId)).state, 'preparing');

  // Plist: 0600 inside request dir, never LaunchAgents, KeepAlive.SuccessfulExit=false, RunAtLoad=false, no secrets, no -k.
  const plist = updatePlistPath(f.root, enq.requestId);
  assert.equal(plist.includes('Library/LaunchAgents'), false);
  assert.equal(fs.statSync(plist).mode & 0o777, 0o600);
  const xml = fs.readFileSync(plist, 'utf8');
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<false\/>/);
  assert.match(xml, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.doesNotMatch(xml, /sk-secret|sk-oai|gho-sec|CLAUDE_CONFIG_DIR|CODEX_HOME|CLAUDE_SESSION_ID|CLAUDE_CODE_SESSION_ID|osascript|Terminal/);
  assert.deepEqual(launchCalls, [['bootstrap', 'gui/501', plist], ['kickstart', `gui/501/${enq.label}`]]);
  assert.deepEqual(Object.keys(buildUpdateEnv({ home: f.home, env: polluted })).sort(), ['HOME', 'LOGNAME', 'PATH', 'TMPDIR', 'USER']);

  // Duplicate while live coalesces without extra launchctl; duplicate after publisher death continues SAME requestId.
  const rLive = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env }, {
    platform: 'darwin', uid: 501, bootUuid: BOOT_A, launchctl: mockLaunchctl, isLockTreeDead: () => false,
  });
  assert.equal(rLive.started, false); assert.equal(rLive.requestId, enq.requestId); assert.equal(launchCalls.length, 2);

  const rDead = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env }, {
    platform: 'darwin', uid: 501, bootUuid: BOOT_A, isLockTreeDead: () => true,
    launchctl: args => { launchCalls.push(args); return args[0] === 'bootstrap' ? { ok: false, status: 37, stderr: 'Service already loaded' } : { ok: true, status: 0, stdout: '', stderr: '' }; },
  });
  assert.equal(rDead.started, true); assert.equal(rDead.continued, true); assert.equal(rDead.requestId, enq.requestId);
  assert.throws(() => buildUpdatePlist({ label: 'x', nodeBin: 'rel/node', updateScript: PACK_UPDATE_SCRIPT, root: f.root, requestId: 'upd-1', workingDir: f.tmp, logFile: path.join(f.tmp, 'a.log') }), /абсолютным/);
});

test('MONO-1088: crash after pointer switch and before readyAt recovers cleanly (1.1.0 -> 1.2.0)', async t => {
  const f = makeWorkspace(t, 'mono-1088-recover-');
  const chatGptProcs = () => [{ pid: 44444, ppid: 1, group: 44444, uid: process.getuid(), state: 'S', procStart: 'T1', procStartEpoch: 1700000000, command: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT' }];
  const commonOverrides = {
    uid: 501, launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }), readClock: () => makeClock(100),
    installInputExtra: { jqBin: f.jqBin },
    installOverrides: { processes: chatGptProcs, cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false },
  };
  // 1. Verify runBackgroundUpdate sets skipCollection: true so open sessions never block next update.
  let seenInput = null;
  const rProbe = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v11.tag, home: f.home, env: f.env }, { launchMode: 'none' });
  await runBackgroundUpdate({ root: f.root, requestId: rProbe.requestId, home: f.home, env: f.env }, {
    installPack: async input => { seenInput = input; return { code: 0, outcome: 'stopped', reason: 'probe' }; },
  });
  assert.equal(seenInput.skipCollection, true);

  // 2. Install v1.1.0 cleanly first.
  const r11 = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v11.tag, commit: f.v11.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  const run11 = await runBackgroundUpdate({ root: f.root, requestId: r11.requestId, home: f.home, env: f.env }, commonOverrides);
  assert.equal(run11.code, 0, JSON.stringify(run11));
  assert.equal(readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).version, '1.1.0');

  // 3. Reproduce crash AFTER pointer switch / decision and BEFORE readyAt in a child process (finally never runs!).
  const r12 = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  const crashScript = `
    import { runBackgroundUpdate } from ${JSON.stringify(PACK_UPDATE_SCRIPT)};
    await runBackgroundUpdate(
      { root: ${JSON.stringify(f.root)}, requestId: ${JSON.stringify(r12.requestId)}, home: ${JSON.stringify(f.home)}, env: process.env },
      {
        readClock: () => ({ ticks: '200000', freq: '1000', bootUuid: ${JSON.stringify(BOOT_A)} }),
        installInputExtra: { jqBin: ${JSON.stringify(f.jqBin)}, onAfterDecision: () => process.exit(137) },
        installOverrides: { processes: () => [{ pid: 44444, ppid: 1, group: 44444, uid: process.getuid(), state: 'S', procStart: 'T1', procStartEpoch: 1700000000, command: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT' }], cwdOf: () => ${JSON.stringify(f.tmp)}, restartWatcher: async () => {}, checkLogin: false },
      }
    );
  `;
  const crashed = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', crashScript], { env: f.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stderr }));
  });
  assert.equal(crashed.status, 137, crashed.stderr);

  // Confirm post-crash state: op open without readyAt, while MONO-1090 leaves control.json unhalted!
  assert.notEqual(readJson(path.join(f.root, 'control.json')).halt, true);
  assert.equal(readOperation(f.root)?.readyAt, null);

  // 4. Recovery restart of the same update request finishes finalization: working v1.2.0, control untouched, entry open!
  const recovered = await runBackgroundUpdate({ root: f.root, requestId: r12.requestId, home: f.home, env: f.env }, {
    ...commonOverrides, readClock: () => makeClock(202),
  });
  assert.equal(recovered.code, 0, JSON.stringify(recovered));
  assert.equal(recovered.state, 'active');
  assert.equal(recovered.installResult.finalizedWithoutReplacement, true);
  const pubAfter = readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false });
  assert.equal(pubAfter.version, '1.2.0');
  assert.ok(pubAfter.readyAt);
  assert.notEqual(readJson(path.join(f.root, 'control.json')).halt, true);
  assert.equal(readOperation(f.root), null);
});

test('MONO-1221: a background update serves the Codex home chosen by CODEX_HOME and says why the old plugin stayed', async t => {
  const f = makeWorkspace(t, 'mono-1221-home-'), chosen = path.join(f.home, '.codex-other');
  fs.mkdirSync(chosen);
  fs.copyFileSync(path.join(f.codex, 'config.toml'), path.join(chosen, 'config.toml'));
  fs.writeFileSync(path.join(f.binDir, 'codex'), '#!/bin/sh\necho "Error: codex is broken" >&2\nexit 1\n', { mode: 0o755 });
  const { requestId } = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: { ...f.env, CODEX_HOME: chosen } }, { launchMode: 'none' });
  // launchd starts the update with a clean environment.
  const run = await runBackgroundUpdate({ root: f.root, requestId, home: f.home, env: f.env }, {
    readClock: () => makeClock(100), installInputExtra: { jqBin: f.jqBin },
    installOverrides: { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false },
  });
  assert.equal(run.state, 'active', JSON.stringify(run));
  assert.equal(fs.existsSync(path.join(chosen, 'skills/mono-entry/SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(f.codex, 'skills')), false, 'the default profile is not touched');
  assert.match(run.summary, /^Mono обновлён до 1\.2\.0 \(старый плагин Mono в Codex не удалён.*codex is broken\)\. Папка Mono переедет в ~\/\.mono при следующем обновлении: прежняя версия/);
});

test('MONO-1088: open session never blocks next update (no EOPOPEN), ChatGPT defers Codex with 0 CLI calls, no new locks/sleeps', async t => {
  const f = makeWorkspace(t, 'mono-1088-chatgpt-');
  const launchCalls = [];
  const mockLaunchctl = args => { launchCalls.push(args); return { ok: true, status: 0, stdout: '', stderr: '' }; };
  assert.equal(isChatGptOrCodexProcess('/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'), true);
  assert.equal(isChatGptOrCodexProcess('/usr/bin/node server.js'), false);

  // Seed an open idle Claude session so legacy ack collection would have left phase=collecting and triggered EOPOPEN!
  const sessDir = path.join(f.claude, 'projects/-Users-test-Mono');
  fs.mkdirSync(sessDir, { recursive: true });
  const sid = '11111111-2222-4333-8444-555555555555';
  fs.writeFileSync(path.join(sessDir, `${sid}.jsonl`), JSON.stringify({ type: 'assistant', sessionId: sid, message: { stop_reason: 'end_turn' } }) + '\n');
  const chatGptProcs = () => [
    { pid: 44444, ppid: 1, group: 44444, uid: process.getuid(), state: 'S', procStart: 'T1', procStartEpoch: 1700000000, command: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT' },
    { pid: 44445, ppid: 1, group: 44445, uid: process.getuid(), state: 'S', procStart: 'T1', procStartEpoch: 1700000000, command: '/Users/test/.linear/local-coding-worker/agent-packages/d42fe18bff3009fe/release/bin/codex app-server' },
  ];

  const enq12 = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env }, { platform: 'darwin', uid: 501, launchctl: mockLaunchctl });
  f.clearCliCalls();
  const run12 = await runBackgroundUpdate({ root: f.root, requestId: enq12.requestId, home: f.home, env: f.env }, {
    uid: 501, launchctl: mockLaunchctl, readClock: () => makeClock(100),
    installInputExtra: { jqBin: f.jqBin, u5Sessions: [{ claudeId: sid, profile: '.claude', configDir: f.claude, journalFile: path.join(sessDir, `${sid}.jsonl`), pid: process.pid }] },
    installOverrides: { processes: chatGptProcs, cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false },
  });
  assert.equal(run12.code, 0, JSON.stringify(run12));
  assert.equal(run12.state, 'active', 'must finish active without waiting on acks');
  assert.equal(readOperation(f.root), null, 'operation must be closed so next update never hits EOPOPEN');
  // MONO-1090: With side-by-side release store, Codex installs immediately via current.json + mono-entry
  // even while ChatGPT and Linear codex app-server are running, with 0 codex CLI calls and intact legacy cache!
  assert.equal(run12.status.codexDeferred, false);
  assert.equal(run12.status.codexStatus, 'updated');
  assert.equal(run12.status.codexActualVersion, '1.2.0');
  assert.equal(run12.status.codexCacheIntact, true);
  assert.match(run12.summary, /^Mono обновлён до 1\.2\.0\. Папка Mono переедет/);
  assert.equal(fs.existsSync(path.join(f.codex, 'skills/mono-entry/SKILL.md')), true, 'stable mono-entry installed');
  assert.deepEqual(f.readCliCalls().filter(c => c.tool === 'codex').map(c => c.args.slice(0, 3).join(' ')),
    ['plugin remove mono@mono-marketplace', 'plugin marketplace remove'], 'only the old plugin removal (MONO-1221)');
  assert.equal(inspectCodexLocalState(f.codex).activeVersion, '1.1.0', 'legacy plugin cache stays untouched for running sessions');
  assert.equal(fs.existsSync(updatePlistPath(f.root, enq12.requestId)), false);
  assert.ok(launchCalls.some(a => a[0] === 'bootout' && a[1] === `gui/501/${enq12.label}`));

  // Legacy fallback (only when release store is unavailable): still defers cleanly while ChatGPT runs.
  const enqLegacy = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v13.tag, commit: f.v13.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  const runLegacy = await runBackgroundUpdate({ root: f.root, requestId: enqLegacy.requestId, home: f.home, env: f.env }, {
    readClock: () => makeClock(140),
    installInputExtra: { jqBin: f.jqBin, disableReleaseStore: true },
    installOverrides: { processes: chatGptProcs, cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false },
  });
  assert.equal(runLegacy.code, 0, JSON.stringify(runLegacy));
  assert.equal(runLegacy.status.codexDeferred, true);
  assert.match(runLegacy.summary, /Mono обновлён до 1\.3\.0.*Codex отложен.*1\.1\.0/);

  // Next update (v1.3.0 with release store) proceeds immediately without EOPOPEN!
  const enq13 = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  const run13 = await runBackgroundUpdate({ root: f.root, requestId: enq13.requestId, home: f.home, env: f.env }, {
    readClock: () => makeClock(150), installInputExtra: { jqBin: f.jqBin },
    installOverrides: { processes: chatGptProcs, cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false },
  });
  assert.equal(run13.code, 0, JSON.stringify(run13));
  assert.equal(run13.state, 'active');
  assert.equal(run13.status.codexDeferred, false);
  assert.equal(readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).version, '1.2.0');

  // A second request MUST NEVER close another request's still-running operation between readyAt and progress.outcome!
  const liveOp = createOperation(f.root, {
    tag: f.v12.tag, version: f.v12.version, sha: f.v12.sha, bootUuid: BOOT_A, home: f.home,
    installer: { pid: process.pid, procStart: null, processGroup: process.pid },
  }).operation;
  updateOperation(f.root, liveOp.id, op => { op.phase = 'collecting'; op.outcome = 'installed'; op.readyAt = new Date().toISOString(); });
  const enqConcurrent = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v11.tag, home: f.home, env: f.env }, { launchMode: 'none' });
  let concurrentInstallCalls = 0;
  const concRes = await runBackgroundUpdate({ root: f.root, requestId: enqConcurrent.requestId, home: f.home, env: f.env }, {
    bootUuid: BOOT_A, isPidAlive: () => true,
    installPack: async () => { concurrentInstallCalls++; return { code: 0, outcome: 'installed', places: [] }; },
  });
  assert.equal(concRes.alreadyRunning, true);
  assert.equal(concRes.openOperationId, liveOp.id);
  assert.equal(concurrentInstallCalls, 0);
  assert.equal(readOperation(f.root)?.id, liveOp.id, 'must leave live operation open so its owner writes progress.outcome');
  assert.equal(readOperation(f.root)?.open, true);

  // Verify no 20 s sleeps, Terminal/osascript, or new publisher/queue locks exist in pack-update.mjs.
  const src = fs.readFileSync(PACK_UPDATE_SCRIPT, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(src, /sleep\s+20|20_000|osascript|Terminal\.app|publisher\.lock|queue\.lock|PUBLISHER_POLL_MS|PUBLISHER_WAIT_TIMEOUT_MS/);
});

test('MONO-1088: --commit validated for --source and --repo, monotonic sequence, leftovers and CLI end-to-end', async t => {
  const f = makeWorkspace(t, 'mono-1088-cli-');
  const rOld = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v11.tag, home: f.home, env: f.env }, { launchMode: 'none' });
  const rNew = enqueueBackgroundUpdate({ root: f.root, source: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env }, { platform: 'darwin', uid: 501, launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }) });

  // Matching --commit with --source succeeds; failed bootout records leftover without failing update.
  const bootoutCalls = [];
  const okRun = await runBackgroundUpdate({ root: f.root, requestId: rNew.requestId, home: f.home, env: f.env }, {
    uid: 501,
    launchctl: args => { bootoutCalls.push(args); return { ok: false, status: 5, stderr: 'I/O error' }; },
    installPack: async input => ({ code: 0, outcome: 'installed', sha: input.commit, places: [{ kind: 'claude', place: f.claude, expected: '1.2.0', actual: '1.2.0', verified: true, folders: [] }] }),
  });
  assert.equal(okRun.state, 'active');
  assert.equal(bootoutCalls.length, 3);
  assert.ok(readJson(agentLeftoversPath(f.root)).some(x => x.label === rNew.label));

  // Older request cannot overwrite newer active.json -> superseded.
  const stale = await runBackgroundUpdate({ root: f.root, requestId: rOld.requestId, home: f.home, env: f.env }, {
    installPack: async () => { throw new Error('must not run'); },
  });
  assert.equal(stale.state, 'superseded');
  assert.equal(readJson(updateActivePath(f.root)).requestId, rNew.requestId);

  // Mismatched --commit with --source MUST fail before publish and keep previous active.json intact!
  const rBadSrc = enqueueBackgroundUpdate({ root: f.root, source: f.repo, config: f.config, tag: f.v12.tag, commit: 'f'.repeat(40), home: f.home, env: f.env }, { launchMode: 'none' });
  const badSrcRun = await runBackgroundUpdate({ root: f.root, requestId: rBadSrc.requestId, home: f.home, env: f.env }, {
    readClock: () => makeClock(100), installInputExtra: { jqBin: f.jqBin },
    installOverrides: { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false },
  });
  assert.equal(badSrcRun.ok, false);
  assert.equal(badSrcRun.state, 'failed');
  assert.match(badSrcRun.reason, /ожидался коммит/);
  assert.equal(readJson(updateActivePath(f.root)).requestId, rNew.requestId);

  // CLI enqueue --detached + status + --help + input validation.
  const cliEnq = spawnSync(process.execPath, [PACK_UPDATE_SCRIPT, 'enqueue', '--detached', '--root', f.root, '--source', f.repo, '--config', f.config, '--tag', f.v11.tag, '--commit', 'e'.repeat(40)], { env: f.env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(cliEnq.status, 0, cliEnq.stdout + cliEnq.stderr);
  const { requestId } = JSON.parse(cliEnq.stdout);
  let st = null;
  for (let i = 0; i < 60; i++) {
    st = JSON.parse(spawnSync(process.execPath, [PACK_UPDATE_SCRIPT, 'status', '--root', f.root, '--request-id', requestId], { env: f.env, encoding: 'utf8', timeout: 10_000 }).stdout);
    if (st.found && !['queued', 'preparing'].includes(st.state)) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(st.state, 'failed');
  assert.match(st.status.reason, /ожидался коммит/);
  assert.equal(fs.existsSync(updateLogPath(f.root, requestId)), true);
  assert.equal(readBackgroundUpdateStatus(f.root, rNew.requestId).state, 'active');
  assert.match(spawnSync(process.execPath, [PACK_INSTALL_SCRIPT, '--help'], { encoding: 'utf8' }).stdout, /--background.*--commit|--commit.*--background/);
  assert.throws(() => normalizeUpdateRequest({ tag: 'bad', root: f.root }, { home: f.home }), /тег/);
  assert.throws(() => normalizeUpdateRequest({ tag: 'v1.0.0', commit: 'short', root: f.root }, { home: f.home }), /SHA/);
  assert.equal(formatUpdateSummary({ state: 'active', version: '0.76.0', codexDeferred: false }), 'Mono обновлён до 0.76.0');
  assert.equal(formatUpdateSummary({ state: 'active', version: '0.76.0', codexDeferred: false, codexDeferredReason: 'старый плагин оставлен' }), 'Mono обновлён до 0.76.0 (старый плагин оставлен)');
  assert.ok(updateLabelFor(f.root, 'upd-1').startsWith('com.darkdepot.mono.update.'));
});

test('MONO-1090: newer request B arriving while live operation A runs stays queued (no bootout) and installs automatically once A finishes', async t => {
  const f = makeWorkspace(t, 'mono-1090-drain-');
  const launchCalls = [];
  const mockLaunchctl = args => { launchCalls.push(args); return { ok: true, status: 0, stdout: '', stderr: '' }; };

  // Part 1: Request B (v1.2.0) arrives while live operation A (v1.1.0) is in progress.
  // B gets state='waiting' without being booted out, and once A finishes, B is installed automatically!
  const reqA = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v11.tag, commit: f.v11.sha, home: f.home, env: f.env }, { platform: 'darwin', uid: 501, launchctl: mockLaunchctl });
  let releaseA;
  let aStarted;
  const aStartedPromise = new Promise(resolve => { aStarted = resolve; });
  const aGate = new Promise(resolve => { releaseA = resolve; });
  const installedTags = [];

  const runAPromise = runBackgroundUpdate({ root: f.root, requestId: reqA.requestId, home: f.home, env: f.env }, {
    uid: 501,
    launchctl: mockLaunchctl,
    readClock: () => makeClock(100),
    installPack: async input => {
      installedTags.push(input.tag);
      if (input.tag === f.v11.tag) {
        // Simulate live active operation belonging to A (own PID is alive!).
        createOperation(f.root, {
          tag: f.v11.tag, version: '1.1.0', sha: f.v11.sha, mode: 'work',
          productsRoot: path.dirname(f.root), profiles: ['.claude'], bootUuid: BOOT_A,
          installer: { pid: process.pid, procStart: processStart(process.pid), processGroup: process.pid },
          currentBootUuid: BOOT_A, home: f.home,
        });
        aStarted();
        await aGate;
        // Close A's operation cleanly before returning installed.
        const op = readOperation(f.root);
        if (op) {
          fs.unlinkSync(path.join(f.root, 'workbench/operation.json'));
        }
        return { code: 0, outcome: 'installed', sha: f.v11.sha, places: [{ kind: 'claude', place: f.claude, expected: '1.1.0', actual: '1.1.0', verified: true, folders: [] }] };
      }
      return { code: 0, outcome: 'installed', sha: input.commit ?? f.v12.sha, places: [{ kind: 'claude', place: f.claude, expected: input.tag.slice(1), actual: input.tag.slice(1), verified: true, folders: [] }] };
    },
  });

  await aStartedPromise;
  // Enqueue B while A is live and run B's publisher concurrently: B must NOT close A and must NOT bootout itself!
  const reqB = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env }, { platform: 'darwin', uid: 501, launchctl: mockLaunchctl });
  launchCalls.length = 0;
  const runBWhileA = await runBackgroundUpdate({ root: f.root, requestId: reqB.requestId, home: f.home, env: f.env }, {
    uid: 501,
    launchctl: mockLaunchctl,
    readClock: () => makeClock(101),
    installPack: async () => { throw new Error('B must wait for live A, not run concurrently'); },
  });
  assert.equal(runBWhileA.state, 'waiting');
  assert.equal(launchCalls.some(c => c[0] === 'bootout' && String(c[1]).endsWith(reqB.label)), false, 'waiting request B must NEVER be booted out');
  assert.ok(readOperation(f.root), 'B must NOT close live operation A');

  // Now release A: A finishes v1.1.0 and AUTOMATICALLY drains & installs B (v1.2.0) with zero owner action!
  releaseA();
  const resA = await runAPromise;
  assert.equal(resA.code, 0, JSON.stringify(resA));
  assert.deepEqual(installedTags, [f.v11.tag, f.v12.tag], 'A finishes and automatically installs queued waiting request B');
  assert.equal(readBackgroundUpdateStatus(f.root, reqA.requestId).state, 'active');
  assert.equal(readBackgroundUpdateStatus(f.root, reqB.requestId).state, 'active');
  assert.equal(readJson(updateActivePath(f.root)).requestId, reqB.requestId);
  assert.equal(readJson(updateActivePath(f.root)).version, '1.2.0');

  // Part 2: When both B2 (v1.2.0) and newer C (v1.3.0) queue up during a live operation (v1.1.0),
  // B2 is superseded and C is installed automatically when the live operation finishes.
  const f2 = makeWorkspace(t, 'mono-1090-drain2-');
  const reqD = enqueueBackgroundUpdate({ root: f2.root, repo: f2.repo, config: f2.config, tag: f2.v11.tag, commit: f2.v11.sha, home: f2.home, env: f2.env }, { launchMode: 'none' });
  const drainedTags = [];
  let releaseD, dStarted;
  const dStartedPromise = new Promise(resolve => { dStarted = resolve; });
  const dGate = new Promise(resolve => { releaseD = resolve; });
  const runDPromise = runBackgroundUpdate({ root: f2.root, requestId: reqD.requestId, home: f2.home, env: f2.env }, {
    readClock: () => makeClock(200),
    installPack: async input => {
      drainedTags.push(input.tag);
      if (drainedTags.length === 1) {
        dStarted();
        await dGate;
      }
      return { code: 0, outcome: 'installed', sha: input.commit ?? f2.v13.sha, places: [{ kind: 'claude', place: f2.claude, expected: input.tag.slice(1), actual: input.tag.slice(1), verified: true, folders: [] }] };
    },
  });
  await dStartedPromise;
  const reqMid = enqueueBackgroundUpdate({ root: f2.root, repo: f2.repo, config: f2.config, tag: f2.v12.tag, commit: f2.v12.sha, home: f2.home, env: f2.env }, { launchMode: 'none' });
  const reqNewest = enqueueBackgroundUpdate({ root: f2.root, repo: f2.repo, config: f2.config, tag: f2.v13.tag, commit: f2.v13.sha, home: f2.home, env: f2.env }, { launchMode: 'none' });
  assert.notEqual(reqMid.requestId, reqD.requestId);
  assert.notEqual(reqNewest.requestId, reqMid.requestId);
  releaseD();
  await runDPromise;
  assert.deepEqual(drainedTags, [f2.v11.tag, f2.v13.tag]);
  assert.equal(readBackgroundUpdateStatus(f2.root, reqMid.requestId).state, 'superseded');
  assert.equal(readBackgroundUpdateStatus(f2.root, reqNewest.requestId).state, 'active');
  assert.equal(readJson(updateActivePath(f2.root)).requestId, reqNewest.requestId);
  assert.equal(readJson(updateActivePath(f2.root)).version, '1.3.0');
});

test('MONO-1090 Astra #4: direct installPack drains detached waiting request B, and resubmitting a waiting request runs it', async t => {
  // Part A: Request B (--detached) arrives during a DIRECT installPack of v1.1.0, hits state='waiting' and exits;
  // when direct installPack A finishes, it automatically drains the queue and installs B (v1.2.0)!
  const f = makeWorkspace(t, 'mono-1090-direct-drain-');
  const chatGptProcs = () => [{ pid: 44444, ppid: 1, group: 44444, uid: process.getuid(), state: 'S', procStart: 'T1', procStartEpoch: 1700000000, command: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT' }];
  let reqB = null;
  let bWaitRes = null;

  const directRes = await installPack({
    root: f.root, productsRoot: path.dirname(f.root), repo: f.repo, config: f.config,
    tag: f.v11.tag, commit: f.v11.sha, home: f.home, env: f.env, codexOutsideWorkbench: true,
    jqBin: f.jqBin, readClock: () => makeClock(100),
    onAfterSwitch: async () => {
      // While direct install A holds a live open operation, enqueue B with --detached and run B's publisher:
      // B sees A's live operation, enters `waiting`, and exits without bootout.
      reqB = enqueueBackgroundUpdate({
        root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha,
        home: f.home, env: f.env, detached: true,
      }, { launchMode: 'none' });
      bWaitRes = await runBackgroundUpdate({ root: f.root, requestId: reqB.requestId, home: f.home, env: f.env }, {
        readClock: () => makeClock(101),
        installOverrides: { processes: chatGptProcs, cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false },
      });
    },
    _drainOverrides: {
      readClock: () => makeClock(102),
      installInputExtra: { jqBin: f.jqBin },
      installOverrides: { processes: chatGptProcs, cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false },
    },
  }, { processes: chatGptProcs, cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false });

  assert.equal(directRes.code, 0, JSON.stringify(directRes));
  assert.equal(directRes.outcome, 'installed');
  assert.ok(reqB, 'B was enqueued during direct install A');
  assert.equal(bWaitRes.state, 'waiting', 'B entered waiting while direct install A held live operation');
  assert.ok(Array.isArray(directRes.drainedUpdates) && directRes.drainedUpdates.some(d => d.requestId === reqB.requestId && d.state === 'active'),
    'direct install A must automatically drain waiting request B: ' + JSON.stringify(directRes.drainedUpdates));
  assert.equal(readBackgroundUpdateStatus(f.root, reqB.requestId).state, 'active');
  assert.equal(readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).version, '1.2.0');
  assert.equal(readCurrentRelease(defaultReleasesRoot(f.home)).version, '1.2.0');

  // Part B: Resubmitting a `waiting` request whose detached publisher already exited MUST transition it to `queued` and launch it!
  const f2 = makeWorkspace(t, 'mono-1090-resubmit-wait-');
  const liveOp = createOperation(f2.root, {
    tag: f2.v11.tag, version: '1.1.0', sha: f2.v11.sha, bootUuid: BOOT_A, home: f2.home,
    installer: { pid: process.pid, procStart: null, processGroup: process.pid },
  }).operation;
  const firstB = enqueueBackgroundUpdate({
    root: f2.root, repo: f2.repo, config: f2.config, tag: f2.v12.tag, commit: f2.v12.sha,
    home: f2.home, env: f2.env, detached: true,
  }, { launchMode: 'none' });
  const waitB = await runBackgroundUpdate({ root: f2.root, requestId: firstB.requestId, home: f2.home, env: f2.env }, {
    bootUuid: BOOT_A, isPidAlive: () => true,
  });
  assert.equal(waitB.state, 'waiting');
  // Simulate the detached publisher exiting (dead PID in status.json) and operation A closing.
  const stPath = updateStatusPath(f2.root, firstB.requestId);
  atomicJson(stPath, { ...readJson(stPath), publisher: { pid: 999998, procStart: 'DEAD', processGroup: 999998, bootUuid: BOOT_A } });
  fs.unlinkSync(path.join(f2.root, 'workbench/operation.json'));
  assert.ok(liveOp.id);

  let relaunched = false;
  const resub = enqueueBackgroundUpdate({
    root: f2.root, repo: f2.repo, config: f2.config, tag: f2.v12.tag, commit: f2.v12.sha,
    home: f2.home, env: f2.env, detached: true,
  }, {
    launchMode: 'none',
    bootUuid: BOOT_A,
    isLockTreeDead: () => true,
  });
  assert.equal(resub.requestId, firstB.requestId);
  assert.equal(resub.started, true, 'resubmitting a waiting request with dead detached publisher MUST start it');
  assert.equal(resub.continued, true);
  assert.equal(readJson(stPath).state, 'queued');
  const ranResub = await runBackgroundUpdate({ root: f2.root, requestId: resub.requestId, home: f2.home, env: f2.env }, {
    installPack: async () => { relaunched = true; return { code: 0, outcome: 'installed', sha: f2.v12.sha, places: [] }; },
  });
  assert.equal(relaunched, true);
  assert.equal(ranResub.state, 'active');
});

test('MONO-1090 Astra #5: concurrent enqueueBackgroundUpdate allocates unique monotonic sequences under pointer lock and never supersedes newer B', async t => {
  const f = makeWorkspace(t, 'mono-1090-seq-lock-');
  const workerCode = tag => `
    import { enqueueBackgroundUpdate } from ${JSON.stringify(PACK_UPDATE_SCRIPT)};
    const res = enqueueBackgroundUpdate(
      { root: ${JSON.stringify(f.root)}, repo: ${JSON.stringify(f.repo)}, config: ${JSON.stringify(f.config)}, tag: ${JSON.stringify(tag)}, home: ${JSON.stringify(f.home)}, env: process.env },
      { launchMode: 'none', onBeforeIndexWrite: () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40); } }
    );
    console.log(JSON.stringify(res));
  `;
  const runChild = tag => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode(tag)], {
      env: f.env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) reject(new Error(`child exit ${code}: ${stderr}`));
      else resolve(JSON.parse(stdout.trim()));
    });
  });

  // Launch 3 concurrent enqueues simultaneously (with artificial 40 ms hold inside the locked critical section):
  // pointer lock MUST serialize them so all 3 receive strictly distinct sequences [1, 2, 3]!
  const results = await Promise.all([runChild(f.v11.tag), runChild(f.v12.tag), runChild(f.v13.tag)]);
  const seqs = results.map(r => r.sequence).sort((a, b) => a - b);
  assert.deepEqual(seqs, [1, 2, 3], 'concurrent enqueues must allocate strictly unique monotonic sequences: ' + JSON.stringify(results));

  // Running the oldest (seq=1) finishes and drains the newest (seq=3) rather than falsely marking seq=3 superseded!
  const first = results.find(r => r.sequence === 1);
  const newest = results.find(r => r.sequence === 3);
  const installed = [];
  const resFirst = await runBackgroundUpdate({ root: f.root, requestId: first.requestId, home: f.home, env: f.env }, {
    installPack: async input => {
      installed.push(input.tag);
      return { code: 0, outcome: 'installed', sha: input.commit ?? f.v13.sha, places: [] };
    },
  });
  assert.equal(resFirst.code, 0);
  assert.deepEqual(installed, [first.tag, newest.tag]);
  assert.equal(readBackgroundUpdateStatus(f.root, newest.requestId).state, 'active', 'newer concurrent request must NEVER be marked superseded');
  assert.equal(readJson(updateActivePath(f.root)).requestId, newest.requestId);
});

test('MONO-1090 Astra #6: EOPOPEN race during installPack puts B into waiting (never failed) and drains cleanly when A finishes', async t => {
  // Case 1: B passes initial readOperation check (no op yet), A opens its live op right before B calls installPack,
  // B receives EOPOPEN -> B enters state='waiting' (NEVER 'failed', NEVER booted out), and A's drain installs B!
  const f = makeWorkspace(t, 'mono-1090-eopopen-');
  const launchCalls = [];
  const mockLaunchctl = args => { launchCalls.push(args); return { ok: true, status: 0, stdout: '', stderr: '' }; };

  const reqA = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v11.tag, commit: f.v11.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  const reqB = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env }, { platform: 'darwin', uid: 501, launchctl: mockLaunchctl });
  launchCalls.length = 0;

  let opA = null;
  const resB = await runBackgroundUpdate({ root: f.root, requestId: reqB.requestId, home: f.home, env: f.env }, {
    uid: 501,
    launchctl: mockLaunchctl,
    bootUuid: BOOT_A,
    isPidAlive: () => true,
    installPack: async () => {
      // Deterministic TOCTOU injection: A opens operation AFTER B checked readOperation and BEFORE B's createOperation!
      opA = createOperation(f.root, {
        tag: f.v11.tag, version: '1.1.0', sha: f.v11.sha, bootUuid: BOOT_A, home: f.home,
        installer: { pid: process.pid, procStart: null, processGroup: process.pid },
      }).operation;
      return { code: 1, outcome: 'stopped', errorCode: 'EOPOPEN', openOperationId: opA.id, reason: `уже открыта операция ${opA.id}` };
    },
  });
  assert.equal(resB.code, 0, JSON.stringify(resB));
  assert.equal(resB.state, 'waiting', 'EOPOPEN must transition B to waiting, NEVER failed');
  assert.equal(resB.alreadyRunning, true);
  assert.equal(readBackgroundUpdateStatus(f.root, reqB.requestId).state, 'waiting');
  assert.equal(readJson(updateStatusPath(f.root, reqB.requestId)).finishedAt, null);
  assert.equal(launchCalls.some(a => a[0] === 'bootout' && String(a[1]).endsWith(reqB.label)), false, 'B must NOT bootout on EOPOPEN waiting');

  // Now A finishes and closes its operation -> drain installs waiting request B cleanly!
  fs.unlinkSync(path.join(f.root, 'workbench/operation.json'));
  const drained = await drainPendingBackgroundUpdates(f.root, {
    home: f.home, env: f.env, finishedRequest: readJson(updateRequestPath(f.root, reqA.requestId)),
    uid: 501, launchctl: mockLaunchctl,
    installPack: async input => ({ code: 0, outcome: 'installed', sha: input.commit ?? f.v12.sha, places: [] }),
  });
  assert.equal(drained.length, 1);
  assert.equal(drained[0].requestId, reqB.requestId);
  assert.equal(drained[0].state, 'active');
  assert.equal(readBackgroundUpdateStatus(f.root, reqB.requestId).state, 'active');

  // Case 2 (Dekker immediate retry): B gets EOPOPEN, and by the time B writes `waiting` and re-reads operation.json,
  // A has ALREADY closed its operation -> B retries immediately without stranding!
  const f2 = makeWorkspace(t, 'mono-1090-eopopen-dekker-');
  const reqC = enqueueBackgroundUpdate({ root: f2.root, repo: f2.repo, config: f2.config, tag: f2.v12.tag, commit: f2.v12.sha, home: f2.home, env: f2.env }, { launchMode: 'none' });
  let attempts = 0;
  const resC = await runBackgroundUpdate({ root: f2.root, requestId: reqC.requestId, home: f2.home, env: f2.env }, {
    installPack: async () => {
      attempts++;
      if (attempts === 1) {
        return { code: 1, outcome: 'stopped', errorCode: 'EOPOPEN', openOperationId: 'op-just-closed', reason: 'уже открыта операция op-just-closed' };
      }
      return { code: 0, outcome: 'installed', sha: f2.v12.sha, places: [] };
    },
  });
  assert.equal(attempts, 2, 'Dekker re-read must detect closed op and retry immediately');
  assert.equal(resC.code, 0);
  assert.equal(resC.state, 'active');
});

test('MONO-1121: post-decision crash on v1.2.0 followed by v1.3.0 finishes v1.2.0, installs v1.3.0, and never marks a mismatched tag active', async t => {
  const f = makeWorkspace(t, 'mono-1121-post-decision-next-');
  const commonOverrides = {
    uid: 501,
    launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }),
    readClock: () => makeClock(100),
    installInputExtra: { jqBin: f.jqBin },
    installOverrides: { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false },
  };

  // 1. Start from clean v1.1.0.
  const r11 = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v11.tag, commit: f.v11.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  const run11 = await runBackgroundUpdate({ root: f.root, requestId: r11.requestId, home: f.home, env: f.env }, commonOverrides);
  assert.equal(run11.code, 0, JSON.stringify(run11));
  assert.equal(readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).version, '1.1.0');

  // 2. Crash v1.2.0 right after decision `installed` and BEFORE readyAt.
  const r12 = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  const crashScript = `
    import { runBackgroundUpdate } from ${JSON.stringify(PACK_UPDATE_SCRIPT)};
    await runBackgroundUpdate(
      { root: ${JSON.stringify(f.root)}, requestId: ${JSON.stringify(r12.requestId)}, home: ${JSON.stringify(f.home)}, env: process.env },
      {
        readClock: () => ({ ticks: '200000', freq: '1000', bootUuid: ${JSON.stringify(BOOT_A)} }),
        installInputExtra: { jqBin: ${JSON.stringify(f.jqBin)}, onAfterDecision: () => process.exit(137) },
        installOverrides: { processes: () => [], cwdOf: () => ${JSON.stringify(f.tmp)}, restartWatcher: async () => {}, checkLogin: false },
      }
    );
  `;
  const crashed = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', crashScript], { env: f.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stderr }));
  });
  assert.equal(crashed.status, 137, crashed.stderr);
  assert.equal(readOperation(f.root)?.tag, 'v1.2.0');
  assert.equal(readOperation(f.root)?.outcome, 'installed');
  assert.equal(readOperation(f.root)?.readyAt, null);

  // 3. Request v1.3.0: must finish v1.2.0 AND continue to install v1.3.0 so active reflects actual v1.3.0!
  const r13 = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v13.tag, commit: f.v13.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  const run13 = await runBackgroundUpdate({ root: f.root, requestId: r13.requestId, home: f.home, env: f.env }, {
    ...commonOverrides,
    readClock: () => makeClock(205),
  });
  assert.equal(run13.code, 0, JSON.stringify(run13));
  assert.equal(run13.state, 'active');
  assert.equal(readPublication(f.root, { home: f.home, mode: 'work', allowLegacyPub0: false }).version, '1.3.0', 'must actually install requested v1.3.0, not stop at v1.2.0');
  assert.equal(readJson(path.join(f.root, 'workbench/ready.json')).version, '1.3.0');
  assert.equal(readJson(updateActivePath(f.root)).version, '1.3.0');
  assert.equal(readOperation(f.root), null);
  assert.equal(fs.existsSync(path.join(path.dirname(f.root), 'pack-install.lock')), false);

  // 4. Direct pack-update guard: if installPack reports installed for a different tag/version, NEVER write active for the requested tag.
  const f2 = makeWorkspace(t, 'mono-1121-mismatch-guard-');
  const reqMismatch = enqueueBackgroundUpdate({ root: f2.root, repo: f2.repo, config: f2.config, tag: f2.v13.tag, commit: f2.v13.sha, home: f2.home, env: f2.env }, { launchMode: 'none' });
  const resMismatch = await runBackgroundUpdate({ root: f2.root, requestId: reqMismatch.requestId, home: f2.home, env: f2.env }, {
    installPack: async () => ({
      code: 0, outcome: 'installed', tag: f2.v12.tag, version: '1.2.0', sha: f2.v12.sha,
      places: [{ kind: 'claude', place: f2.claude, expected: '1.2.0', actual: '1.2.0', verified: true, folders: [] }],
    }),
  });
  assert.equal(resMismatch.code, 1, `mismatched installed version must fail, not mark active: ${JSON.stringify(resMismatch)}`);
  assert.equal(resMismatch.state, 'failed');
  assert.equal(fs.existsSync(updateActivePath(f2.root)), false, 'active.json must NOT be written for unapplied tag');
  const retryEnq = enqueueBackgroundUpdate({ root: f2.root, repo: f2.repo, config: f2.config, tag: f2.v13.tag, commit: f2.v13.sha, home: f2.home, env: f2.env }, { launchMode: 'none' });
  assert.equal(retryEnq.alreadyActive ?? false, false, 'repeat enqueue must not claim alreadyActive after mismatch failure');
  assert.notEqual(retryEnq.requestId, reqMismatch.requestId, 'repeat enqueue must create a new request after failed mismatch');
});

test('MONO-1170 #1/#2: install warns on non-native Claude route without blocking, settings edit keeps bundle valid, old ready.json upgrades, and launch refuses only that role', async t => {
  const f = makeWorkspace(t, 'mono-1170-wb-');
  const productDir = path.dirname(path.dirname(f.config));
  const choicesFile = path.join(productDir, '.agents/mono-workflow.choices.json');
  const installOpts = {
    root: f.root, repo: f.repo, config: f.config, tag: f.v11.tag, commit: f.v11.sha,
    home: f.home, env: f.env, jqBin: f.jqBin, codexOutsideWorkbench: true, skipCollection: true,
  };
  const overrides = { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false };

  const customHandoff = { engine: 'claude', provider: { id: 'other', endpoint: 'https://example.invalid/v1', credentialEnv: 'TEST_API_KEY' } };
  const claudeIdea = packDefaults(REPO_ROOT).models.roles['stage-idea'].claude;
  // Non-native Claude route (custom provider) on stage-handoff and scout must NOT break installation.
  atomicJson(choicesFile, {
    models: {
      roles: {
        'stage-handoff': customHandoff,
        scout: { engine: 'claude', provider: { id: 'other', endpoint: 'https://example.invalid/v1', credentialEnv: 'TEST_API_KEY' } },
      },
    },
  });
  const first = await installPack(installOpts, overrides);
  assert.equal(first.code, 0, JSON.stringify(first));
  assert.equal(first.outcome, 'installed');
  assert.ok(Array.isArray(first.workbenchWarnings) && first.workbenchWarnings.length === 2, JSON.stringify(first.workbenchWarnings));
  assert.deepEqual(first.workbenchWarnings.map(w => ({ product: w.product, role: w.role })), [
    { product: 'mono', role: 'stage-handoff' },
    { product: 'mono', role: 'scout' },
  ]);
  for (const w of first.workbenchWarnings) assert.match(w.reason, /requires a native/);

  // Editing product settings/choices after install must NOT trigger «устаревшая сборка».
  atomicJson(choicesFile, {
    design: { tool: 'figma' },
    models: {
      roles: {
        'stage-handoff': customHandoff,
        scout: { engine: 'claude', provider: { id: 'other', endpoint: 'https://example.invalid/v1', credentialEnv: 'TEST_API_KEY' } },
        'stage-idea': { model: claudeIdea.model, effort: 'high' },
      },
    },
  });
  const installedPack = first.workbench.packRoots.claude;
  const wbEnv = { ...f.env, CLAUDE_CONFIG_DIR: f.claude, CLAUDE_SESSION_ID: '11111111-1111-4111-8111-111111111111' };
  const ideaBefore = spawnSync(process.execPath, [
    path.join(installedPack, 'scripts/workbench.mjs'), 'before', '--role', 'idea', '--session', wbEnv.CLAUDE_SESSION_ID,
  ], { cwd: productDir, env: wbEnv, encoding: 'utf8' });
  assert.equal(ideaBefore.status, 0, `idea must succeed after settings edit: ${ideaBefore.stderr}\n${ideaBefore.stdout}`);
  // MONO-819: the personal profile changes the role without a reinstall, even one refused by the product's settings.
  const profileEnv = { ...wbEnv, MONO_MODEL_PROFILES_FILE: path.join(f.tmp, 'model-profiles.json') };
  atomicJson(profileEnv.MONO_MODEL_PROFILES_FILE, { active: 'p', previous: null, profiles: { p: { roles: {
    'stage-idea': { effort: 'low' }, 'stage-handoff': { engine: 'claude', model: claudeIdea.model, provider: { id: 'anthropic', endpoint: null, credentialEnv: null } } } } } });
  for (const [role, effort] of [['idea', 'low'], ['handoff', 'high']]) {
    const run = spawnSync(process.execPath, [path.join(installedPack, 'scripts/workbench.mjs'), 'before', '--role', role, '--session', wbEnv.CLAUDE_SESSION_ID],
      { cwd: productDir, env: profileEnv, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual([JSON.parse(run.stdout).model, JSON.parse(run.stdout).effort], [claudeIdea.model, effort]);
  }
  const handoffBefore = spawnSync(process.execPath, [
    path.join(installedPack, 'scripts/workbench.mjs'), 'before', '--role', 'handoff', '--session', wbEnv.CLAUDE_SESSION_ID,
  ], { cwd: productDir, env: wbEnv, encoding: 'utf8' });
  assert.equal(handoffBefore.status, 1, `handoff must refuse: ${handoffBefore.stdout}`);
  assert.match(handoffBefore.stderr, /stage-handoff.*native/);

  const scoutCheck = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { checkLaunch } from ${JSON.stringify(new URL(path.join(installedPack, 'scripts/workbench.mjs'), 'file://').href)};
    checkLaunch({ role: 'scout', kind: 'code', name: 'mono:code-scout', file: ${JSON.stringify(f.config)}, session: ${JSON.stringify(wbEnv.CLAUDE_SESSION_ID)} }, { engine: 'claude', model: 'sonnet', effort: 'medium' });
  `], { cwd: productDir, env: wbEnv, encoding: 'utf8' });
  assert.equal(scoutCheck.status, 1, `custom-provider scout must refuse at launch: ${scoutCheck.stdout}`);
  assert.match(scoutCheck.stderr, /scout.*native route/);

  // Normal upgrade from an existing ready.json (even when prior ready.json held a different legacy fingerprint) passes cleanly.
  const upgrade = await installPack({ ...installOpts, tag: f.v12.tag, commit: f.v12.sha }, overrides);
  assert.equal(upgrade.code, 0, JSON.stringify(upgrade));
  assert.equal(upgrade.outcome, 'installed');
  assert.equal(upgrade.workbench.version, '1.2.0');
});

test('MONO-1170 #3: pack-install --background and pack-update enqueue refuse unsupported flags before creating queue files while allowing defaults', t => {
  const f = makeWorkspace(t, 'mono-1170-bg-flags-');
  const updatesDir = path.join(f.root, 'workbench/updates');
  const unsupportedCases = [
    { flag: '--check-admission', args: ['--check-admission'], input: { checkAdmission: true } },
    { flag: '--antigravity-only', args: ['--antigravity-only'], input: { antigravityOnly: true } },
    { flag: '--mode', args: ['--mode', 'rollback'], input: { mode: 'rollback' } },
    { flag: '--skip-fresh', args: ['--skip-fresh'], input: { skipFresh: true } },
    { flag: '--no-skip-fresh', args: ['--no-skip-fresh'], input: { skipFresh: false } },
    { flag: '--side-by-side', args: ['--side-by-side'], input: { sideBySide: true } },
    { flag: '--detach', args: ['--detach'], input: { detach: true } },
    { flag: '--operation-id', args: ['--operation-id', 'op-1'], input: { operationId: 'op-1' } },
    { flag: '--operation-status', args: ['--operation-status', 'op-1'], input: { operationStatus: 'op-1' } },
    { flag: '--request-id', args: ['--request-id', 'upd-1-abcd1234'], input: { requestId: 'upd-1-abcd1234' } },
  ];

  for (const c of unsupportedCases) {
    assert.throws(
      () => enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, home: f.home, env: f.env, ...c.input }, { launchMode: 'none' }),
      err => err.message.includes(c.flag) && /--background/.test(err.message),
      `enqueueBackgroundUpdate must refuse ${c.flag}`,
    );

    const viaInstall = spawnSync(process.execPath, [
      PACK_INSTALL_SCRIPT, '--background', '--root', f.root, '--repo', f.repo, '--config', f.config, '--tag', f.v12.tag, ...c.args,
    ], { env: f.env, encoding: 'utf8', timeout: 15_000 });
    assert.equal(viaInstall.status, 1, `pack-install --background ${c.flag} must fail: ${viaInstall.stdout} ${viaInstall.stderr}`);
    const outInstall = JSON.parse(viaInstall.stdout.trim());
    assert.ok(outInstall.reason.includes(c.flag) && /--background/.test(outInstall.reason), `bad reason for pack-install ${c.flag}: ${outInstall.reason}`);

    const viaUpdate = spawnSync(process.execPath, [
      PACK_UPDATE_SCRIPT, 'enqueue', '--root', f.root, '--repo', f.repo, '--config', f.config, '--tag', f.v12.tag, ...c.args,
    ], { env: f.env, encoding: 'utf8', timeout: 15_000 });
    assert.equal(viaUpdate.status, 1, `pack-update enqueue ${c.flag} must fail: ${viaUpdate.stdout} ${viaUpdate.stderr}`);
    const outUpdate = JSON.parse(viaUpdate.stdout.trim());
    assert.ok(outUpdate.reason.includes(c.flag) && /--background/.test(outUpdate.reason), `bad reason for pack-update ${c.flag}: ${outUpdate.reason}`);
  }
  assert.equal(fs.existsSync(updatesDir), false, 'refused requests must NOT create workbench/updates');

  // Ordinary --background --tag and default-behavior --codex-outside-workbench still work.
  const okDefault = enqueueBackgroundUpdate(
    { root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, home: f.home, env: f.env, background: true, codexOutsideWorkbench: true },
    { launchMode: 'none' },
  );
  assert.equal(okDefault.code, 0, JSON.stringify(okDefault));
  assert.equal(okDefault.started, true);
});

// A minimal `agy` CLI plus one live session that keeps the plugin busy until it is ended.
function addBusyAgy(f) {
  const pluginDir = path.join(f.home, '.gemini/config/plugins/mono');
  fs.writeFileSync(path.join(f.binDir, 'agy'), `#!${process.execPath}
const fs=require('fs'),path=require('path'),a=process.argv.slice(2),dest=${JSON.stringify(pluginDir)};
if(a[0]==='plugin'&&a[1]==='list'){const m=path.join(dest,'plugin.json');console.log(JSON.stringify(fs.existsSync(m)?[{name:'mono',enabled:true,version:JSON.parse(fs.readFileSync(m,'utf8')).version,path:dest}]:[]));}
if(a[0]==='plugin'&&a[1]==='install'){if(fs.existsSync(dest+'.broken')){console.error('agy install refused');process.exit(1);}fs.rmSync(dest,{recursive:true,force:true});fs.cpSync(a[2],dest,{recursive:true});fs.writeFileSync(path.join(dest,'plugin.json'),JSON.stringify({name:'mono',version:fs.readFileSync(path.join(dest,'VERSION'),'utf8').trim(),description:'Mono',skills:['./skills']}));}
`, { mode: 0o755 });
  const session = { pid: 55555, ppid: 1, group: 55555, uid: process.getuid(), state: 'S', procStart: 'T1', procStartEpoch: 1700000000, command: 'agy -p task' };
  const rows = [session];
  let clock = 100;
  const enqueue = (release, extra = {}) => enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: release.tag, commit: release.sha, home: f.home, env: f.env, antigravity: true }, { launchMode: 'none', ...extra });
  const run = (requestId, extra = {}) => runBackgroundUpdate({ root: f.root, requestId, home: f.home, env: f.env }, {
    readClock: () => makeClock(clock += 50), hostRetryMs: 20, installInputExtra: { jqBin: f.jqBin },
    installOverrides: { processes: () => rows, cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false }, ...extra,
  });
  const status = requestId => readJson(updateStatusPath(f.root, requestId));
  const held = async requestId => {
    while (!(status(requestId).state === 'waiting' && status(requestId).deferredHost)) await new Promise(resolve => setTimeout(resolve, 10));
    return status(requestId);
  };
  const agyVersion = () => (fs.existsSync(path.join(pluginDir, 'VERSION')) ? fs.readFileSync(path.join(pluginDir, 'VERSION'), 'utf8').trim() : null);
  return { enqueue, run, status, held, agyVersion, busy: () => rows.push(session),
    breakInstall: on => (on ? fs.writeFileSync(`${pluginDir}.broken`, '') : fs.rmSync(`${pluginDir}.broken`)), free: () => rows.splice(0) };
}

test('MONO-1123: an update stays waiting while Antigravity is busy, then updates only it and becomes active', async t => {
  const f = makeWorkspace(t, 'mono-1123-busy-');
  const agy = addBusyAgy(f);
  agy.free();
  const first = await agy.run(agy.enqueue(f.v11).requestId);
  assert.equal(first.state, 'active', JSON.stringify(first));
  assert.equal(agy.agyVersion(), '1.1.0');

  agy.busy();
  const launched = [], launchctl = args => { launched.push(args.join(' ')); return { ok: true, status: 0, stdout: '', stderr: '' }; };
  const { requestId, label } = agy.enqueue(f.v12, { platform: 'darwin', launchMode: 'launchd', uid: 501, launchctl });
  const plist = updatePlistPath(f.root, requestId);
  assert.ok(fs.existsSync(plist));
  const running = agy.run(requestId, { uid: 501, launchctl });
  const waiting = await agy.held(requestId);
  assert.match(waiting.reason, /Antigravity занят живой работой, остаётся на 1\.1\.0/);
  assert.equal(waiting.finishedAt, null);
  assert.equal(readCurrentRelease(defaultReleasesRoot(f.home)).version, '1.2.0', 'other hosts already use the new version');
  assert.equal(agy.agyVersion(), '1.1.0');
  assert.equal(agy.enqueue(f.v12, { bootUuid: BOOT_A }).requestId, requestId, 'repeating the request joins the waiting one');
  assert.equal(agy.status(requestId).plistPath, plist, 'the job is still recorded by the path it was started with');

  f.clearCliCalls();
  agy.free();
  const done = await running;
  assert.equal(done.state, 'active', JSON.stringify(done));
  assert.equal(done.summary, 'Mono обновлён до 1.2.0. Папка Mono теперь ~/.mono, старый путь тоже работает');
  // MONO-1254: the folder moved under the running update, which started by the old path and still finished everything.
  assert.equal(fs.readlinkSync(path.join(f.home, '.mono-agent-workflow')), '.mono');
  assert.equal(fs.realpathSync(f.root), path.join(f.home, '.mono/orchestrator/mono'));
  assert.equal(fs.existsSync(plist), false);
  assert.ok(launched.includes(`bootout gui/501/${label}`), launched.join('; '));
  assert.equal(readBackgroundUpdateStatus(f.root).summary, done.summary);
  assert.equal(agy.agyVersion(), '1.2.0');
  assert.equal(done.status.hosts.antigravity.verified, true);
  assert.equal(readJson(updateActivePath(f.root)).hosts.antigravity.version, '1.2.0');
  assert.deepEqual(f.readCliCalls(), [], 'Claude and Codex are not installed again');
  // Power lost before the last link was made: the next request restores it and still knows the finished update.
  fs.rmSync(path.join(f.home, '.mono/orchestrator/mono-agent-workflow'));
  assert.equal(agy.enqueue(f.v12).requestId, requestId);
  assert.equal(fs.realpathSync(f.root), path.join(f.home, '.mono/orchestrator/mono'));
});

test('MONO-1123: a newer version replaces a waiting Antigravity update, and a dead waiting process is resumed', async t => {
  const f = makeWorkspace(t, 'mono-1123-replace-');
  const agy = addBusyAgy(f);
  const older = agy.enqueue(f.v11).requestId;
  const olderRun = agy.run(older);
  await agy.held(older);
  const newer = agy.enqueue(f.v12).requestId;
  const newerRun = agy.run(newer);
  assert.equal((await olderRun).state, 'superseded');
  await agy.held(newer);
  agy.free();
  assert.equal((await newerRun).state, 'active');
  assert.equal(agy.agyVersion(), '1.2.0');

  // The waiting process dies (reboot): the next direct installer hands the request back to its own job.
  agy.busy();
  const { requestId } = agy.enqueue(f.v13);
  const handedOver = await agy.run(requestId, { waitForHosts: false });
  assert.equal(handedOver.state, 'waiting', JSON.stringify(handedOver));
  assert.equal(agy.status(requestId).publisher, null);
  agy.free();
  f.clearCliCalls();
  const [drained] = await drainPendingBackgroundUpdates(f.root, {
    home: f.home, env: f.env, hostRetryMs: 20, installInputExtra: { jqBin: f.jqBin },
    installOverrides: { processes: () => [], cwdOf: () => f.tmp, checkLogin: false },
  });
  assert.deepEqual([drained.requestId, drained.state], [requestId, 'active']);
  assert.equal(agy.agyVersion(), '1.3.0');
  assert.deepEqual(f.readCliCalls(), []);
});

test('MONO-1123: a version published right before the delayed Antigravity write wins over it', async t => {
  const f = makeWorkspace(t, 'mono-1123-race-');
  const agy = addBusyAgy(f);
  const releasesRoot = defaultReleasesRoot(f.home);
  const { requestId } = agy.enqueue(f.v11);
  assert.equal((await agy.run(requestId, { waitForHosts: false })).state, 'waiting');
  let checks = 0;
  const processes = () => {
    // The first call is the cheap busy check; the next one is the last step before the plugin is written.
    if (++checks === 2) publishSideBySideRelease({ repo: f.repo, tag: f.v12.tag, commit: f.v12.sha, releasesRoot, env: f.env });
    return [];
  };
  const result = await agy.run(requestId, { installOverrides: { processes, cwdOf: () => f.tmp, checkLogin: false } });
  assert.ok(checks >= 2);
  assert.equal(result.state, 'superseded', JSON.stringify(result));
  assert.equal(readCurrentRelease(releasesRoot).version, '1.2.0');
  assert.equal(agy.agyVersion(), null, 'the older plugin is not written');
});

test('MONO-1123: a failed Antigravity step is not a success, and the same command repeats only it', async t => {
  const f = makeWorkspace(t, 'mono-1123-fail-');
  const agy = addBusyAgy(f);
  agy.free();
  assert.equal((await agy.run(agy.enqueue(f.v11).requestId)).state, 'active');
  agy.busy();
  const { requestId } = agy.enqueue(f.v12);
  const running = agy.run(requestId);
  const waiting = await agy.held(requestId);
  assert.notEqual(waiting.outcome, 'installed');
  agy.breakInstall(true);
  agy.free();
  const failed = await running;
  assert.deepEqual([failed.ok, failed.code, failed.state], [false, 1, 'failed'], JSON.stringify(failed));
  assert.notEqual(failed.status.outcome, 'installed');
  assert.match(failed.summary, /Antigravity не обновлён, остаётся на 1\.1\.0: .+/);

  const again = agy.enqueue(f.v12);
  assert.deepEqual([again.requestId, again.started, again.alreadyActive], [requestId, true, false]);
  agy.breakInstall(false);
  f.clearCliCalls();
  const done = await agy.run(requestId);
  assert.deepEqual([done.ok, done.state, done.status.outcome], [true, 'active', 'installed'], JSON.stringify(done));
  assert.equal(agy.agyVersion(), '1.2.0');
  assert.deepEqual(f.readCliCalls(), [], 'Claude and Codex are not installed again');
  assert.equal(agy.enqueue(f.v12).alreadyActive, true);

  // The same holds when Antigravity fails at once, without any waiting.
  agy.breakInstall(true);
  const direct = await agy.run(agy.enqueue(f.v13).requestId);
  assert.deepEqual([direct.ok, direct.state], [false, 'failed'], JSON.stringify(direct));
  assert.match(direct.reason, /Antigravity не обновлён, остаётся на 1\.2\.0/);
});

test('MONO-1195: a delivered update removes only its own copy and only after a confirmed install', async t => {
  const f = makeWorkspace(t, 'mono-1195-copy-'), agy = addBusyAgy(f);
  t.after(() => agy.free()); // a failed assertion must not leave the waiting update running
  const copies = path.join(f.home, '.mono-agent-workflow/release-copies');
  const list = () => fs.readdirSync(copies).sort();
  for (const dir of ['other', f.v12.sha]) fs.mkdirSync(path.join(copies, dir), { recursive: true });
  fs.mkdirSync(path.join(f.home, '.gemini/config/plugins'), { recursive: true });
  const deliver = (name, { env = {}, ...extra } = {}, overrides = {}) => {
    const copy = path.join(copies, name);
    cloneTree(f.repo, copy);
    return enqueueBackgroundUpdate({ root: f.root, repo: copy, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, antigravity: true,
      env: { ...f.env, MONO_UPDATE_OWN_COPY: copy, ...env }, ...extra }, { launchMode: 'none', ...overrides });
  };
  const kept = ['other', f.v12.sha].sort(), withFirst = [...kept, 'first'].sort();
  const { requestId } = deliver('first'), running = agy.run(requestId);
  await agy.held(requestId);
  assert.deepEqual(list(), withFirst, 'a waiting update keeps its copy');
  assert.equal(deliver('repeat').requestId, requestId);
  assert.deepEqual(list(), withFirst, 'a repeated delivery joins the waiting update and leaves nothing extra');
  agy.breakInstall(true); agy.free();
  assert.equal((await running).state, 'failed');
  assert.deepEqual(list(), withFirst, 'a failed update keeps its copy');

  let plist = '';
  const launchctl = args => { if (args[0] === 'bootstrap') plist = fs.readFileSync(args[2], 'utf8'); return { ok: true, status: 0, stdout: '', stderr: '' }; };
  const retried = deliver('retry', {}, { launchMode: 'launchd', launchctl });
  assert.deepEqual([retried.requestId, retried.started], [requestId, true]);
  assert.ok(plist.includes(path.join(copies, 'first/scripts/pack-update.mjs')), 'the retry runs from the copy that stays');
  agy.breakInstall(false);
  let atBootout = null;
  const done = await agy.run(requestId, { launchctl: args => { if (args[0] === 'bootout') atBootout ??= list(); return launchctl(args); } });
  assert.equal(done.state, 'active', JSON.stringify(done));
  assert.deepEqual(atBootout, kept, 'removed before launchd may stop the process');
  assert.deepEqual(list(), kept);
  const release = readCurrentRelease(defaultReleasesRoot(f.home)); // verifies the folder that started tasks use
  assert.equal(release.commit, f.v12.sha);
  assert.equal(readBackgroundUpdateStatus(f.root, requestId).state, 'active');
  assert.equal(deliver('resent').alreadyActive, true);
  assert.deepEqual(list(), kept);

  // Another request for the same release has its own copy; a copy nobody claimed is never removed.
  const next = deliver('next', { breaking: true }), manual = deliver('manual', { env: { MONO_UPDATE_OWN_COPY: '' } });
  assert.equal((await agy.run(next.requestId)).state, 'active');
  assert.equal(agy.status(manual.requestId).state, 'active', JSON.stringify(agy.status(manual.requestId)));
  assert.deepEqual(list(), [...kept, 'manual'].sort());
  // A checkout outside release-copies does not become removable even when it is named as one.
  const outside = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v13.tag, home: f.home, env: { ...f.env, MONO_UPDATE_OWN_COPY: f.repo } }, { launchMode: 'none' });
  assert.equal(readJson(updateRequestPath(f.root, outside.requestId)).ownCopy, undefined);

  // An interrupted update keeps its copy; if someone deleted it, a new delivery starts over from the new one.
  const cut = deliver('cut', { issue: 'MONO-7' });
  atomicJson(updateStatusPath(f.root, cut.requestId), { ...agy.status(cut.requestId), state: 'preparing', publisher: null });
  assert.equal(deliver('cut-again', { issue: 'MONO-7' }).requestId, cut.requestId);
  assert.ok(list().includes('cut') && !list().includes('cut-again'));
  fs.rmSync(path.join(copies, 'cut'), { recursive: true });
  const fresh = deliver('cut-new', { issue: 'MONO-7' });
  assert.notEqual(fresh.requestId, cut.requestId);
  assert.ok(list().includes('cut-new'));
});

test('MONO-1123: a background job that cannot start is reported instead of waiting forever', async t => {
  const f = makeWorkspace(t, 'mono-1123-launch-');
  const agy = addBusyAgy(f);
  const okLaunch = () => ({ ok: true, status: 0, stdout: '', stderr: '' });
  const { requestId } = agy.enqueue(f.v12, { launchMode: 'launchd', launchctl: okLaunch });
  const result = await agy.run(requestId, {
    waitForHosts: false,
    launchctl: args => (args[0] === 'bootstrap' ? { ok: false, status: 5, stdout: '', stderr: 'bootstrap refused' } : okLaunch()),
  });
  assert.deepEqual([result.ok, result.code, result.state], [false, 1, 'failed'], JSON.stringify(result));
  assert.match(result.reason, /bootstrap refused/);
  agy.free();
  const again = agy.enqueue(f.v12);
  assert.deepEqual([again.requestId, again.started], [requestId, true]);
  assert.equal((await agy.run(requestId)).state, 'active');
  assert.equal(agy.agyVersion(), '1.2.0');
});

test('MONO-1170 Astra #1: crash after installed decision and before readyAt preserves workbenchWarnings across recovery in result, status.json and update.log', async t => {
  const f = makeWorkspace(t, 'mono-1170-recover-warn-');
  const productDir = path.dirname(path.dirname(f.config));
  const choicesFile = path.join(productDir, '.agents/mono-workflow.choices.json');
  const customHandoff = { engine: 'claude', provider: { id: 'other', endpoint: 'https://example.invalid/v1', credentialEnv: 'TEST_API_KEY' } };
  const commonOverrides = {
    uid: 501, launchctl: () => ({ ok: true, status: 0, stdout: '', stderr: '' }), readClock: () => makeClock(100),
    installInputExtra: { jqBin: f.jqBin },
    installOverrides: { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false },
  };

  // 1. Install v1.1.0 cleanly first.
  const r11 = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v11.tag, commit: f.v11.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  const run11 = await runBackgroundUpdate({ root: f.root, requestId: r11.requestId, home: f.home, env: f.env }, commonOverrides);
  assert.equal(run11.code, 0, JSON.stringify(run11));

  // 2. Configure non-native Claude route (custom provider) for stage-handoff and crash v1.2.0 update after decision, before readyAt.
  atomicJson(choicesFile, { models: { roles: { 'stage-handoff': customHandoff } } });
  const r12 = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  const crashScript = `
    import { runBackgroundUpdate } from ${JSON.stringify(PACK_UPDATE_SCRIPT)};
    await runBackgroundUpdate(
      { root: ${JSON.stringify(f.root)}, requestId: ${JSON.stringify(r12.requestId)}, home: ${JSON.stringify(f.home)}, env: process.env },
      {
        readClock: () => ({ ticks: '200000', freq: '1000', bootUuid: ${JSON.stringify(BOOT_A)} }),
        installInputExtra: { jqBin: ${JSON.stringify(f.jqBin)}, onAfterDecision: () => process.exit(137) },
        installOverrides: { processes: () => [], cwdOf: () => ${JSON.stringify(f.tmp)}, restartWatcher: async () => {}, checkLogin: false },
      }
    );
  `;
  const crashed = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', crashScript], { env: f.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stderr }));
  });
  assert.equal(crashed.status, 137, crashed.stderr);
  assert.equal(readOperation(f.root)?.outcome, 'installed');
  assert.equal(readOperation(f.root)?.readyAt, null);

  // 3. Recovery run of the SAME requestId must preserve workbenchWarnings in installResult, status.json and update.log.
  const recovered = await runBackgroundUpdate({ root: f.root, requestId: r12.requestId, home: f.home, env: f.env }, {
    ...commonOverrides, readClock: () => makeClock(205),
  });
  assert.equal(recovered.code, 0, JSON.stringify(recovered));
  assert.equal(recovered.state, 'active');
  assert.equal(recovered.installResult.finalizedWithoutReplacement, true);
  assert.equal(recovered.installResult.workbenchWarnings?.length, 1, JSON.stringify(recovered.installResult));
  assert.equal(recovered.installResult.workbenchWarnings[0].product, 'mono');
  assert.equal(recovered.installResult.workbenchWarnings[0].role, 'stage-handoff');
  assert.match(recovered.installResult.workbenchWarnings[0].reason, /requires a native/);
  const savedStatus = readJson(updateStatusPath(f.root, r12.requestId));
  assert.deepEqual(savedStatus.workbenchWarnings, recovered.installResult.workbenchWarnings);
  const logText = fs.readFileSync(updateLogPath(f.root, r12.requestId), 'utf8');
  assert.match(logText, /warning \[mono\/stage-handoff\]:.*native/);
});

test('MONO-1190: recovery after a crash reports Codex as deferred with the reason when its entrypoint cannot be written', async t => {
  const f = makeWorkspace(t, 'mono-1190-recover-codex-');
  const request = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  const crashScript = `
    import { runBackgroundUpdate } from ${JSON.stringify(PACK_UPDATE_SCRIPT)};
    await runBackgroundUpdate(
      { root: ${JSON.stringify(f.root)}, requestId: ${JSON.stringify(request.requestId)}, home: ${JSON.stringify(f.home)}, env: process.env },
      {
        readClock: () => ({ ticks: '200000', freq: '1000', bootUuid: ${JSON.stringify(BOOT_A)} }),
        installInputExtra: { jqBin: ${JSON.stringify(f.jqBin)}, onAfterDecision: () => process.exit(137) },
        installOverrides: { processes: () => [], cwdOf: () => ${JSON.stringify(f.tmp)}, restartWatcher: async () => {}, checkLogin: false },
      }
    );
  `;
  const crashed = spawnSync(process.execPath, ['--input-type=module', '-e', crashScript], { env: f.env, encoding: 'utf8', detached: true });
  assert.equal(crashed.status, 137, crashed.stderr);
  assert.equal(readOperation(f.root)?.readyAt, null);

  const codexSkills = path.join(f.codex, 'skills');
  fs.mkdirSync(codexSkills, { recursive: true });
  fs.chmodSync(codexSkills, 0o555);
  const recovered = await runBackgroundUpdate({ root: f.root, requestId: request.requestId, home: f.home, env: f.env }, {
    readClock: () => makeClock(205), installInputExtra: { jqBin: f.jqBin },
    installOverrides: { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false },
  });
  assert.equal(recovered.state, 'active', JSON.stringify(recovered));
  assert.equal(recovered.installResult.finalizedWithoutReplacement, true);
  assert.equal(fs.existsSync(path.join(codexSkills, 'mono-entry/SKILL.md')), false);
  assert.equal(recovered.status.codexDeferred, true);
  assert.equal(recovered.status.codexStatus, 'deferred');
  assert.match(recovered.status.codexDeferredReason, /EACCES|permission/i);
  assert.equal(recovered.status.codexActualVersion, '1.1.0');
  assert.match(recovered.summary, /Codex отложен, остаётся на 1\.1\.0/);
  const journal = readJson(path.join(f.root, 'landing/install', `${f.v12.tag}.progress.json`));
  assert.equal(journal.workbench.codexDeferred, true);
  assert.equal(journal.workbench.codexDeferredReason, recovered.status.codexDeferredReason);
});

test('MONO-1314: installPack accepts retired product saved under ~/.mono-agent-workflow after move to ~/.mono and rejects foreign symlink', async t => {
  const f = makeWorkspace(t, 'mono-1314-paths-');
  // Move home from ~/.mono-agent-workflow to ~/.mono with compat links, matching a moved second Mac.
  const oldHomeDir = path.join(f.home, '.mono-agent-workflow');
  const newHomeDir = path.join(f.home, '.mono');
  fs.renameSync(oldHomeDir, newHomeDir);
  fs.symlinkSync('.mono', oldHomeDir);
  fs.renameSync(path.join(newHomeDir, 'orchestrator/mono-agent-workflow'), path.join(newHomeDir, 'orchestrator/mono'));
  fs.symlinkSync('mono', path.join(newHomeDir, 'orchestrator/mono-agent-workflow'));
  const movedRoot = path.join(newHomeDir, 'orchestrator/mono');

  // Create retired product repo under ~/.mono/e2e/repos/demo-old, recorded in owners.json by old ~/.mono-agent-workflow path.
  const oldProductRepo = path.join(oldHomeDir, 'e2e/repos/demo-old');
  const newProductRepo = path.join(newHomeDir, 'e2e/repos/demo-old');
  fs.mkdirSync(path.join(newProductRepo, '.agents'), { recursive: true });
  atomicJson(path.join(newProductRepo, '.agents/mono.config.json'), { projectName: 'demo-old', linearTeam: 'Demo' });
  const retiredOwner = fixtureProduct(newProductRepo, 'demo-old', 7, 'Demo', 'DM');
  retiredOwner.productRoot = oldProductRepo;
  const retiredState = path.join(newHomeDir, 'orchestrator/demo-old');
  fs.mkdirSync(retiredState, { recursive: true });
  atomicJson(path.join(retiredState, 'workers.json'), {});
  atomicJson(path.join(retiredState, 'control.json'), { state: 'idle' });
  atomicJson(path.join(movedRoot, 'workbench/owners.json'), [retiredOwner]);

  const installOpts = {
    root: movedRoot, repo: f.repo, config: f.config, tag: f.v11.tag, commit: f.v11.sha,
    home: f.home, env: f.env, jqBin: f.jqBin, codexOutsideWorkbench: true, skipCollection: true,
  };
  const overrides = { processes: () => [], cwdOf: () => f.tmp, restartWatcher: async () => {}, checkLogin: false };

  const ok = await installPack(installOpts, overrides);
  assert.equal(ok.code, 0, `old ~/.mono-agent-workflow owner path must pass after move: ${JSON.stringify(ok)}`);
  assert.equal(ok.outcome, 'installed');

  // Foreign symlink passed as watcherConfig for that product must still be refused.
  const foreignLink = path.join(f.home, 'foreign-demo-old');
  fs.symlinkSync(newProductRepo, foreignLink);
  const bad = await installPack({
    ...installOpts,
    tag: f.v12.tag,
    commit: f.v12.sha,
    watcherConfigs: { [retiredState]: path.join(foreignLink, '.agents/mono.config.json') },
  }, overrides);
  assert.equal(bad.code, 1);
  assert.match(bad.reason, /watcher config does not match/);
});

test('MONO-1314: status reports latest failed/rolled-back request after prior success, and repeat enqueue starts a new attempt', async t => {
  const f = makeWorkspace(t, 'mono-1314-status-');
  const okReq = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v11.tag, commit: f.v11.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  const okRun = await runBackgroundUpdate({ root: f.root, requestId: okReq.requestId, home: f.home, env: f.env }, {
    installPack: async () => ({ code: 0, outcome: 'installed', sha: f.v11.sha, places: [{ kind: 'claude', place: f.claude, expected: '1.1.0', actual: '1.1.0', verified: true, folders: [] }] }),
  });
  assert.equal(okRun.state, 'active');

  // Next version fails after prior active install.
  const failReq = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  const failRun = await runBackgroundUpdate({ root: f.root, requestId: failReq.requestId, home: f.home, env: f.env }, {
    installPack: async () => ({ code: 1, outcome: 'rolled-back', reason: 'не сошёлся sha256 места ' + f.claude, places: [] }),
  });
  assert.equal(failRun.state, 'rolled-back');

  // Status without --request-id must report the latest failed/rolled-back request and reason, not the old active v1.1.0.
  const latest = readBackgroundUpdateStatus(f.root);
  assert.equal(latest.found, true);
  assert.equal(latest.requestId, failReq.requestId);
  assert.equal(latest.state, 'rolled-back');
  assert.match(latest.reason ?? latest.status?.reason ?? '', /не сошёлся sha256/);
  assert.match(latest.summary, /1\.2\.0.*откатилось.*не сошёлся sha256/);

  // Re-enqueueing the same version after rollback starts a brand new attempt and succeeds.
  const retry = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  assert.equal(retry.started, true);
  assert.equal(retry.alreadyActive, false);
  assert.notEqual(retry.requestId, failReq.requestId);
  const retryRun = await runBackgroundUpdate({ root: f.root, requestId: retry.requestId, home: f.home, env: f.env }, {
    installPack: async () => ({ code: 0, outcome: 'installed', sha: f.v12.sha, places: [{ kind: 'claude', place: f.claude, expected: '1.2.0', actual: '1.2.0', verified: true, folders: [] }] }),
  });
  assert.equal(retryRun.state, 'active');
  assert.equal(readBackgroundUpdateStatus(f.root).requestId, retry.requestId);
  assert.equal(readBackgroundUpdateStatus(f.root).state, 'active');
});

test('MONO-1328: status detects dead preparing publisher by full process identity, advises retry, and repeat enqueue finishes', async t => {
  const f = makeWorkspace(t, 'mono-1328-dead-preparing-');
  const enq = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  const statusFile = updateStatusPath(f.root, enq.requestId);
  const boot = currentBootUuid();

  // Spawn a real detached process group, record it as the preparing publisher, then kill the group with SIGKILL.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
  const childStart = processStart(child.pid);
  assert.ok(childStart, 'detached child must have a readable procStart');
  const savedPreparing = {
    ...readJson(statusFile),
    state: 'preparing',
    startedAt: new Date().toISOString(),
    publisher: { pid: child.pid, procStart: childStart, processGroup: child.pid, bootUuid: boot, mode: 'detached', label: enq.label },
  };
  atomicJson(statusFile, savedPreparing);

  // While the process is alive with matching identity, status stays `preparing`.
  const live = readBackgroundUpdateStatus(f.root, enq.requestId);
  assert.equal(live.code, 0);
  assert.equal(live.state, 'preparing');
  assert.equal(live.summary, 'Обновление Mono до 1.2.0: preparing');

  // Kill the detached process group with SIGKILL and wait for exit.
  const exited = new Promise(resolve => child.once('exit', resolve));
  process.kill(-child.pid, 'SIGKILL');
  await exited;

  // Status must report interrupted, advise repeating the same command, and leave status.json untouched for retry.
  const dead = readBackgroundUpdateStatus(f.root, enq.requestId);
  assert.equal(dead.code, 0);
  assert.equal(dead.found, true);
  assert.equal(dead.state, 'interrupted');
  assert.match(dead.reason, /не работает.*повторите ту же команду/i);
  assert.match(dead.summary, /Обновление Mono до 1\.2\.0 прервано:.*повторите ту же команду/i);
  assert.equal(dead.status.state, 'interrupted');
  assert.equal(readJson(statusFile).state, 'preparing', 'status check stays read-only');

  // CLI `pack-update.mjs status` reports the same interrupted state.
  const cliStatus = spawnSync(process.execPath, [PACK_UPDATE_SCRIPT, 'status', '--root', f.root, '--request-id', enq.requestId], { env: f.env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(cliStatus.status, 0, cliStatus.stderr);
  const parsedCli = JSON.parse(cliStatus.stdout);
  assert.equal(parsedCli.state, 'interrupted');
  assert.match(parsedCli.summary, /прервано.*повторите ту же команду/i);

  // Identity checks: PID reuse (live PID with different procStart) -> interrupted; reboot (different bootUuid) -> interrupted;
  // incomplete record (PID only, no procStart/processGroup) -> stays preparing (never judge by PID alone).
  atomicJson(statusFile, {
    ...savedPreparing,
    publisher: { pid: process.pid, procStart: 'Mon Jan  1 00:00:00 2020', processGroup: process.pid, bootUuid: boot, mode: 'detached', label: enq.label },
  });
  assert.equal(readBackgroundUpdateStatus(f.root, enq.requestId).state, 'interrupted', 'PID reuse with different procStart must be detected as interrupted');

  atomicJson(statusFile, {
    ...savedPreparing,
    publisher: { pid: process.pid, procStart: processStart(process.pid), processGroup: process.pid, bootUuid: '00000000-0000-0000-0000-000000000000', mode: 'detached', label: enq.label },
  });
  assert.equal(readBackgroundUpdateStatus(f.root, enq.requestId).state, 'interrupted', 'different bootUuid must be detected as interrupted');

  atomicJson(statusFile, {
    ...savedPreparing,
    publisher: { pid: 999999 },
  });
  assert.equal(readBackgroundUpdateStatus(f.root, enq.requestId).state, 'preparing', 'must not judge liveness by pid alone without procStart/processGroup');

  // Restore dead detached record and verify repeating the same enqueue continues the request and completes it.
  atomicJson(statusFile, savedPreparing);
  const retry = enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: f.v12.tag, commit: f.v12.sha, home: f.home, env: f.env }, { launchMode: 'none' });
  assert.equal(retry.code, 0);
  assert.equal(retry.requestId, enq.requestId);
  assert.equal(retry.continued, true);
  assert.equal(retry.started, true);
  const done = await runBackgroundUpdate({ root: f.root, requestId: retry.requestId, home: f.home, env: f.env }, {
    installPack: async () => ({ code: 0, outcome: 'installed', sha: f.v12.sha, places: [{ kind: 'claude', place: f.claude, expected: '1.2.0', actual: '1.2.0', verified: true, folders: [] }] }),
  });
  assert.equal(done.code, 0, JSON.stringify(done));
  assert.equal(done.state, 'active');
  assert.equal(readBackgroundUpdateStatus(f.root, enq.requestId).state, 'active');
});

test('MONO-1374: inspectCodexLocalState selects highest semver across 3-digit versions without ref', t => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-codex-semver-'));
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }));
  const cacheRoot = path.join(codexHome, 'plugins/cache/mono-marketplace/mono');
  for (const version of ['0.98.1', '0.99.0', '0.100.0', '0.100.0-rc.1']) {
    const dir = path.join(cacheRoot, version);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'VERSION'), `${version}\n`);
  }

  const withoutRef = inspectCodexLocalState(codexHome);
  assert.equal(withoutRef.ref, null);
  assert.deepEqual(withoutRef.cachedVersions, ['0.98.1', '0.99.0', '0.100.0-rc.1', '0.100.0']);
  assert.equal(withoutRef.activeVersion, '0.100.0');

  // Explicit config ref still pins activeVersion when present in cache.
  fs.writeFileSync(
    path.join(codexHome, 'config.toml'),
    '[marketplaces.mono-marketplace]\nsource_type = "git"\nsource = "https://github.com/darkdepot/mono.git"\nref = "v0.99.0"\n',
  );
  const withRef = inspectCodexLocalState(codexHome);
  assert.equal(withRef.ref, 'v0.99.0');
  assert.equal(withRef.activeVersion, '0.99.0');
});

test('MONO-1520-R2-queue: enqueueBackgroundUpdate refuses target <0.114.0 immediately when only one agent is present', t => {
  const f = makeWorkspace(t, 'mono-pack-update-old-one-agent-');
  fs.rmSync(path.join(f.binDir, 'claude'), { force: true });
  const codexBin = path.join(f.binDir, 'codex');
  fs.writeFileSync(codexBin, '#!/bin/sh\necho codex-cli\n', { mode: 0o755 });
  const envCodexOnly = { ...f.env, PATH: `${f.binDir}:/usr/bin:/bin` };
  const requestsDir = path.join(f.root, 'workbench/updates/requests');

  assert.throws(
    () => enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: 'v0.113.1', home: f.home, env: envCodexOnly }, { launchMode: 'none' }),
    /эта версия работает только с Claude и Codex вместе/u,
  );
  assert.equal(fs.existsSync(requestsDir), false, 'refused enqueue must not create update queue directory');

  // Claude-only without recorded Codex place is also refused immediately.
  fs.rmSync(codexBin, { force: true });
  fs.rmSync(f.codex, { recursive: true, force: true });
  fs.writeFileSync(path.join(f.binDir, 'claude'), '#!/bin/sh\necho claude\n', { mode: 0o755 });
  assert.throws(
    () => enqueueBackgroundUpdate({ root: f.root, repo: f.repo, config: f.config, tag: 'v0.113.1', home: f.home, env: envCodexOnly }, { launchMode: 'none' }),
    /эта версия работает только с Claude и Codex вместе/u,
  );
  assert.equal(fs.existsSync(requestsDir), false);
});

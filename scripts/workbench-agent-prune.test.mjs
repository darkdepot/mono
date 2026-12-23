import './test-fixtures/decision-home.mjs';
import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { cloneTree } from './test-fixtures/clone-tree.mjs';
import { atomicJson, tryDescriptorLock } from './runtime.mjs';
import { fixtureGitEnv, fixtureProduct, registryPath } from './fixtures/workbench.mjs';
import { installPack } from './pack-install.mjs';
import { agentFilesLedgerPath, KEEP_RECENT_ROLE_SETS, pruneWorkbenchAgentFiles } from './workbench-install.mjs';
import { rolePrefix } from './workbench-roles.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_NOW_MS = Date.parse('2026-12-01T00:00:00.000Z');
const atOffset = (ms = 0) => new Date(BASE_NOW_MS + ms).toISOString();

function setMtime(file, ms) {
  const date = new Date(ms);
  fs.utimesSync(file, date, date);
}

function fakeMonoRoleBytes(name, extra = '') {
  return [
    '---',
    `name: ${name}`,
    'description: Ведёт один этап Mono по заданию оркестратора.',
    'model: sonnet',
    'effort: medium',
    '---',
    '',
    'В Workbench используй только встроенное подключение mcp__linear__.',
    extra,
    '',
  ].join('\n');
}

function makeEnv(t, prefix = 'mono-wb-prune-') {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}.noindex-`)));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  const bin = path.join(tmp, 'bin');
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const product = path.join(home, 'Mono');
  const claude = path.join(home, '.claude');
  const depot = path.join(home, '.claude-depot');
  const codex = path.join(home, '.codex');
  for (const dir of [home, repo, bin, root, path.join(product, '.agents'), claude, depot, codex]) {
    fs.mkdirSync(dir, { recursive: true });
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
  for (const version of ['1.1.0', '1.2.0', '1.3.0', '1.4.0']) {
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
  atomicJson(path.join(root, 'control.json'), { state: 'idle' });
  atomicJson(path.join(root, 'workers.json'), {});
  const config = path.join(product, '.agents/mono-workflow.config.json');
  atomicJson(config, { projectName: 'Mono Agent Workflow', linearTeam: 'Mono', qa: { beforeMerge: false } });
  const mainBinding = fixtureProduct(product, 'mono-agent-workflow', 0, 'Mono');
  atomicJson(registryPath(root), [mainBinding]);

  const cloneTreeUrl = new URL('./test-fixtures/clone-tree.mjs', import.meta.url).href;
  const fakeCli = `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
import { cloneTree } from ${JSON.stringify(cloneTreeUrl)};
const tmp=process.env.PACK_E2E,args=process.argv.slice(2),tool=path.basename(process.argv[1]);
const read=p=>JSON.parse(fs.readFileSync(p,'utf8')),write=(p,v)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,JSON.stringify(v))};
const profile=tool==='claude'?process.env.CLAUDE_CONFIG_DIR||path.join(process.env.HOME,'.claude'):process.env.CODEX_HOME;
const releases=read(path.join(tmp,'releases.json'));
const installed=()=>{if(tool==='claude')return read(path.join(profile,'plugins/installed_plugins.json')).plugins['mono@mono-marketplace'][0].installPath; const v=/ref = "([^"]+)"/.exec(fs.readFileSync(path.join(profile,'config.toml'),'utf8'))[1];return path.join(profile,'plugins/cache/mono-marketplace/mono',releases[v].version)};
if(args[0]==='-p'&&tool==='claude'){console.log(JSON.stringify({type:'system',subtype:'init',plugins:[{name:'mono',path:installed(),source:'mono@mono-marketplace'}],skills:['mono:ship']}));console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'OK'}));process.exit(0)}
if(args[0]==='exec'){console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({skill:'mono:ship',path:path.join(installed(),'skills/ship/SKILL.md')})}}));process.exit(0)}
if(tool==='claude'){
 if(args[1]==='marketplace'&&args[2]==='add'){const sf=path.join(profile,'settings.json'),prev=fs.existsSync(sf)?read(sf):{};write(sf,{...prev,extraKnownMarketplaces:{...prev.extraKnownMarketplaces,'mono-marketplace':{source:{source:'github',repo:'darkdepot/mono'}}}});write(path.join(profile,'plugins/known_marketplaces.json'),{'mono-marketplace':{source:{source:'github',repo:'darkdepot/mono'}}});process.exit(0)}
 if(args[1]==='list'){console.log('{}');process.exit(0)}
 if(args[1]==='marketplace'){process.exit(0)}
 const a=read(path.join(profile,'settings.json')).extraKnownMarketplaces['mono-marketplace'].source.ref;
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
  const runInstall = (tag, extra = {}, hostOverrides = {}) => installPack(
    { root, repo, tag, config, home, env, profiles: [depot], checkLiveClaudeAlive: false, ...extra },
    { processes: () => [], cwdOf: () => product, restartWatcher: async () => {}, ...hostOverrides },
  );
  const ready = () => JSON.parse(fs.readFileSync(path.join(root, 'workbench/ready.json'), 'utf8'));
  const ledger = () => JSON.parse(fs.readFileSync(agentFilesLedgerPath(root), 'utf8'));
  return { tmp, home, repo, root, product, config, mainBinding, claude, depot, codex, env, releases, runInstall, ready, ledger };
}

test('keeps 3 most recent role sets per product, archives 3rd previous immediately, and leaves foreign files untouched', async t => {
  assert.equal(KEEP_RECENT_ROLE_SETS, 3);
  const f = makeEnv(t, 'mono-prune-keep3-');

  // Release 1..3: all 3 sets stay on disk (current + 2 previous).
  assert.equal((await f.runInstall('v1.1.0', { now: atOffset(0) })).outcome, 'installed');
  const fp11Claude = f.ready().products[0].profiles.claude.slice(0, 20);
  const fp11Depot = f.ready().products[0].profiles['claude-depot'].slice(0, 20);

  const trialName = 'mono--trial-wb-11111111111111111111-handoff';
  const legacyMonoName = 'mono-mono-wb-22222222222222222222-handoff';
  const legacyMonoBytes = fakeMonoRoleBytes(legacyMonoName, 'legacy-mono');
  fs.writeFileSync(path.join(f.claude, 'agents', `${legacyMonoName}.md`), legacyMonoBytes);
  fs.writeFileSync(path.join(f.claude, 'agents', `${trialName}.md`), fakeMonoRoleBytes(trialName));
  fs.writeFileSync(path.join(f.claude, 'agents', 'my-helper.md'), '# personal\n');
  fs.writeFileSync(path.join(f.claude, 'agents', 'mono-callcatch-handoff.md'), '# non-wb mono\n');
  fs.writeFileSync(path.join(f.depot, 'agents', 'mono-mono-qa.md'), '# non-wb depot\n');

  const r2 = await f.runInstall('v1.2.0', { now: atOffset(60_000) });
  assert.equal(r2.outcome, 'installed', JSON.stringify(r2));
  const fp12Claude = f.ready().products[0].profiles.claude.slice(0, 20);
  // Retired legacy single-product 'mono' archives right away while v1.1.0 + v1.2.0 stay.
  assert.equal(r2.agentFilesPruned?.archivedCount, 1);
  assert.equal(fs.readFileSync(path.join(r2.agentFilesPruned.archiveDir, 'claude', `${legacyMonoName}.md`), 'utf8'), legacyMonoBytes);

  const r3 = await f.runInstall('v1.3.0', { now: atOffset(120_000) });
  assert.equal(r3.outcome, 'installed', JSON.stringify(r3));
  const fp13Claude = f.ready().products[0].profiles.claude.slice(0, 20);
  assert.equal(r3.agentFilesPruned, undefined, '3 sets (v1.1.0, v1.2.0, v1.3.0) stay');
  assert.equal(fs.readdirSync(path.join(f.claude, 'agents')).filter(n => n.includes(`-wb-${fp11Claude}-`)).length, 9);
  assert.equal(fs.readdirSync(path.join(f.claude, 'agents')).filter(n => n.includes(`-wb-${fp12Claude}-`)).length, 9);
  assert.equal(fs.readdirSync(path.join(f.claude, 'agents')).filter(n => n.includes(`-wb-${fp13Claude}-`)).length, 9);

  // Release 4: v1.1.0 (3rd previous) archives immediately; v1.4.0, v1.3.0, v1.2.0 stay!
  const r4 = await f.runInstall('v1.4.0', { now: atOffset(180_000) });
  assert.equal(r4.outcome, 'installed', JSON.stringify(r4));
  const fp14Claude = f.ready().products[0].profiles.claude.slice(0, 20);
  const fp14Depot = f.ready().products[0].profiles['claude-depot'].slice(0, 20);
  assert.equal(r4.agentFilesPruned?.archivedCount, 18);

  const claudeFiles = fs.readdirSync(path.join(f.claude, 'agents'));
  const depotFiles = fs.readdirSync(path.join(f.depot, 'agents'));
  assert.equal(claudeFiles.filter(n => n.includes(`-wb-${fp14Claude}-`)).length, 9);
  assert.equal(claudeFiles.filter(n => n.includes(`-wb-${fp13Claude}-`)).length, 9);
  assert.equal(claudeFiles.filter(n => n.includes(`-wb-${fp12Claude}-`)).length, 9);
  assert.equal(claudeFiles.filter(n => n.includes(`-wb-${fp11Claude}-`)).length, 0);
  assert.ok(claudeFiles.includes(`${trialName}.md`), 'transition trial role untouched');
  assert.ok(claudeFiles.includes('my-helper.md'), 'personal file untouched');
  assert.ok(claudeFiles.includes('mono-callcatch-handoff.md'), 'non-wb mono file untouched');
  assert.equal(depotFiles.filter(n => n.includes(`-wb-${fp14Depot}-`)).length, 9);
  assert.equal(depotFiles.filter(n => n.includes(`-wb-${fp11Depot}-`)).length, 0);
  assert.ok(depotFiles.includes('mono-mono-qa.md'), 'non-wb depot file untouched');

  // Install result reports Mono role file counts per profile (no token estimates or warnings).
  assert.equal(r4.agentRoleWarnings, undefined);
  const claudeRoleSummary = r4.agentRoles.find(p => p.profile === 'claude');
  const depotRoleSummary = r4.agentRoles.find(p => p.profile === 'claude-depot');
  assert.equal(claudeRoleSummary.monoRoleFiles, 29);
  assert.equal(claudeRoleSummary.estimatedListTokens, undefined);
  assert.equal(depotRoleSummary.monoRoleFiles, 28);

  // Same-tag repeat archives nothing and keeps active inodes identical.
  const v14InodesBefore = claudeFiles.filter(n => n.includes(`-wb-${fp14Claude}-`)).sort()
    .map(n => fs.statSync(path.join(f.claude, 'agents', n)).ino);
  const rRepeat = await f.runInstall('v1.4.0', { now: atOffset(240_000) });
  assert.equal(rRepeat.outcome, 'installed', JSON.stringify(rRepeat));
  assert.equal(rRepeat.agentFilesPruned, undefined);
  const v14InodesAfter = fs.readdirSync(path.join(f.claude, 'agents')).filter(n => n.includes(`-wb-${fp14Claude}-`)).sort()
    .map(n => fs.statSync(path.join(f.claude, 'agents', n)).ino);
  assert.deepEqual(v14InodesAfter, v14InodesBefore);
});

test('per-file SHA ledger survives same-tag reinstall and archival so user edits stay untouched even with valid frontmatter', async t => {
  const f = makeEnv(t, 'mono-prune-sha-ledger-');
  assert.equal((await f.runInstall('v1.1.0', { now: atOffset(0) })).outcome, 'installed');
  const fp11 = f.ready().products[0].profiles.claude.slice(0, 20);
  const editedFile = path.join(f.claude, 'agents', `mono-mono-agent-workflow-wb-${fp11}-handoff.md`);
  const archivedThenEditedName = `mono-mono-agent-workflow-wb-${fp11}-qa.md`;
  const archivedThenEditedFile = path.join(f.claude, 'agents', archivedThenEditedName);

  // Reinstall the SAME tag v1.1.0 -> progress.workbench.created resets to [], yet workbench/agent-files.json keeps SHA!
  assert.equal((await f.runInstall('v1.1.0', { now: atOffset(60_000) })).outcome, 'installed');
  const progress11 = JSON.parse(fs.readFileSync(path.join(f.root, 'landing/install/v1.1.0.progress.json'), 'utf8'));
  assert.deepEqual(progress11.workbench.created, [], 'same-tag reinstall resets progress.workbench.created');
  const recordedQaSha = f.ledger().files[archivedThenEditedFile];
  assert.match(f.ledger().files[editedFile] ?? '', /^[a-f\d]{64}$/, 'durable ledger retains SHA across reinstall');
  assert.match(recordedQaSha ?? '', /^[a-f\d]{64}$/);

  // User edits one v1.1.0 file while keeping valid YAML frontmatter.
  fs.appendFileSync(editedFile, '\n# custom user edit with valid frontmatter\n');
  const editedBytes = fs.readFileSync(editedFile, 'utf8');

  // Seed one old untracked legacy file.
  const legacyHash = '44444444444444444444';
  const legacyName = `mono-mono-agent-workflow-wb-${legacyHash}-qa`;
  const legacyFile = path.join(f.claude, 'agents', `${legacyName}.md`);
  fs.writeFileSync(legacyFile, fakeMonoRoleBytes(legacyName, 'legacy-no-record'));
  setMtime(legacyFile, BASE_NOW_MS - 30 * DAY_MS);

  // Install v1.2.0, v1.3.0, v1.4.0 -> v1.1.0 (17 unedited) and legacyFile (1) archive; edited file stays!
  assert.equal((await f.runInstall('v1.2.0', { now: atOffset(120_000) })).outcome, 'installed');
  assert.equal((await f.runInstall('v1.3.0', { now: atOffset(180_000) })).outcome, 'installed');
  const r4 = await f.runInstall('v1.4.0', { now: atOffset(240_000) });
  assert.equal(r4.outcome, 'installed', JSON.stringify(r4));
  assert.equal(r4.agentFilesPruned?.archivedCount, 17);
  assert.equal(fs.existsSync(legacyFile), false, 'legacy untracked file archived once 3 newer sets exist');
  assert.equal(fs.existsSync(editedFile), true, 'user-edited file with valid frontmatter stays untouched');
  assert.equal(fs.readFileSync(editedFile, 'utf8'), editedBytes);
  assert.equal(fs.existsSync(archivedThenEditedFile), false);

  // SHA ledger MUST still keep recorded SHA-256 even AFTER the set was archived!
  assert.equal(f.ledger().files[archivedThenEditedFile], recordedQaSha,
    'recorded SHA must not be dropped when a role file is archived');

  // Even if the archived file is copied back to agents/ and edited by the user (preserving valid frontmatter),
  // pruning MUST still recognize the mismatch against ledger.files and refuse to move it!
  const archivedQaCopy = path.join(r4.agentFilesPruned.archiveDir, 'claude', archivedThenEditedName);
  fs.copyFileSync(archivedQaCopy, archivedThenEditedFile);
  fs.appendFileSync(archivedThenEditedFile, '\n# user edit after manual restore from archive\n');
  const restoredEditedBytes = fs.readFileSync(archivedThenEditedFile, 'utf8');

  const direct = pruneWorkbenchAgentFiles({
    location: { home: f.home, root: f.root },
    ready: f.ready(),
    previousReady: null,
    now: atOffset(300_000),
  });
  assert.equal(fs.existsSync(archivedThenEditedFile), true, 'edited file with surviving ledger SHA must stay untouched');
  assert.equal(fs.readFileSync(archivedThenEditedFile, 'utf8'), restoredEditedBytes);
  assert.ok(direct.skippedUnowned.includes(editedFile));
  assert.ok(direct.skippedUnowned.includes(archivedThenEditedFile));
});

test('non-blocking probe lock skips prune when probe is busy and re-reads probe hashes inside lock right before moving', t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-prune-probe-lock.noindex-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const claudeDir = path.join(home, '.claude');
  const agents = path.join(claudeDir, 'agents');
  const busyProbeDir = path.join(home, '.mono-agent-workflow/workbench-probes/live-probe');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(agents, { recursive: true });
  fs.mkdirSync(busyProbeDir, { recursive: true });

  const fpCur = 'a'.repeat(64);
  const fpOld = '1'.repeat(64);
  const fpRacedProbe = 'b'.repeat(64);
  const ready = {
    mode: 'work',
    version: '1.3.0',
    packRoots: { claude: '/pack' },
    products: [{ binding: { product: 'demo' }, profiles: { claude: fpCur } }],
  };
  const writeOldRole = fp => {
    const name = rolePrefix('demo', fp) + 'handoff';
    const file = path.join(agents, `${name}.md`);
    fs.writeFileSync(file, fakeMonoRoleBytes(name, fp));
    return file;
  };
  const oldFile = writeOldRole(fpOld);
  const racedProbeFile = writeOldRole(fpRacedProbe);

  // Part 1: Hold exclusive probe descriptor lock (exact lock taken by workbench-probe.mjs:103).
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  const lockFd = fs.openSync(busyProbeDir, 'r');
  try {
    assert.equal(tryDescriptorLock(lockFd, { exclusive: true }), true);
    const busyRes = pruneWorkbenchAgentFiles({
      location: { home, root },
      ready,
      previousReady: null,
      now: atOffset(0),
      keepRecent: 1,
    });
    assert.equal(busyRes.skippedBusyProbe, true, 'prune must skip when probe lock is held');
    assert.equal(busyRes.archivedCount, 0);
    assert.equal(fs.existsSync(oldFile), true, 'stale file untouched while probe lock is busy');
    assert.equal(logs.length, 1, 'skipping on busy probe lock emits one log line');
    assert.match(logs[0], /блокировка корня проб/);
  } finally {
    fs.closeSync(lockFd);
  }

  // Part 2: Probe publishes a new ready.json between agents/ scan and move ->
  // re-reading probe hashes inside the lock right before moving MUST protect racedProbeFile!
  const origReaddir = fs.readdirSync;
  let injectedNewProbe = false;
  t.mock.method(fs, 'readdirSync', (target, opts) => {
    const result = origReaddir(target, opts);
    if (target === agents && !injectedNewProbe) {
      injectedNewProbe = true;
      const newProbeDir = path.join(home, '.mono-agent-workflow/workbench-probes/just-published');
      atomicJson(path.join(newProbeDir, 'workbench/ready.json'), {
        mode: 'probe',
        version: '1.3.0',
        products: [{ binding: { product: 'demo' }, profiles: { claude: fpRacedProbe } }],
      });
    }
    return result;
  });

  const unlockedRes = pruneWorkbenchAgentFiles({
    location: { home, root },
    ready,
    previousReady: null,
    now: atOffset(0),
    keepRecent: 1,
  });
  assert.equal(injectedNewProbe, true);
  assert.equal(unlockedRes.skippedBusyProbe, false);
  assert.equal(unlockedRes.archivedCount, 1, 'only oldFile archived; racedProbeFile saved by re-read inside lock');
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(racedProbeFile), true, 'hash written to probe ready.json before move must be kept');
});

test('EXDEV leaves role file untouched in place without copy+unlink and counts it as skipped', t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-prune-exdev.noindex-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const claudeDir = path.join(home, '.claude');
  const agents = path.join(claudeDir, 'agents');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(agents, { recursive: true });

  const fpCur = 'a'.repeat(64);
  const fpOld1 = '1'.repeat(64);
  const fpOld2 = '2'.repeat(64);
  const ready = {
    mode: 'work',
    version: '1.3.0',
    packRoots: { claude: '/pack' },
    products: [{ binding: { product: 'demo' }, profiles: { claude: fpCur } }],
  };
  const makeRole = fp => {
    const name = rolePrefix('demo', fp) + 'handoff';
    const file = path.join(agents, `${name}.md`);
    const bytes = fakeMonoRoleBytes(name, fp);
    fs.writeFileSync(file, bytes);
    return { name: `${name}.md`, file, bytes };
  };
  const old1 = makeRole(fpOld1);
  const old2 = makeRole(fpOld2);
  const old2Ino = fs.lstatSync(old2.file).ino;

  const origRename = fs.renameSync;
  const origUnlink = fs.unlinkSync;
  const unlinkedPaths = [];
  t.mock.method(fs, 'renameSync', (src, dst) => {
    if (src === old2.file) {
      throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
    }
    return origRename(src, dst);
  });
  t.mock.method(fs, 'unlinkSync', target => {
    unlinkedPaths.push(target);
    return origUnlink(target);
  });

  const res = pruneWorkbenchAgentFiles({
    location: { home, root },
    ready,
    previousReady: null,
    now: atOffset(0),
    keepRecent: 1,
  });

  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.equal(res.archivedCount, 1);
  assert.deepEqual(res.skippedExdev, [old2.file]);
  assert.equal(fs.existsSync(old1.file), false);
  assert.equal(fs.existsSync(old2.file), true, 'EXDEV file must stay in place');
  assert.equal(fs.readFileSync(old2.file, 'utf8'), old2.bytes);
  assert.equal(fs.lstatSync(old2.file).ino, old2Ino);
  assert.ok(!unlinkedPaths.includes(old2.file), 'EXDEV path must never unlink source file');
  const archiveProfileDir = path.join(res.archiveDir, 'claude');
  assert.deepEqual(fs.readdirSync(archiveProfileDir), [old1.name], 'no copied file or .tmp left for EXDEV file');
});

test('rollback stays safe both before and after verifyWorkbench pruning and clears supersededAt for restored version', async t => {
  const f = makeEnv(t, 'mono-prune-rollback-');
  assert.equal((await f.runInstall('v1.1.0', { now: atOffset(0) })).outcome, 'installed');
  const fp11Claude = f.ready().products[0].profiles.claude.slice(0, 20);
  assert.equal((await f.runInstall('v1.2.0', { now: atOffset(60_000) })).outcome, 'installed');
  assert.equal((await f.runInstall('v1.3.0', { now: atOffset(120_000) })).outcome, 'installed');
  const fp13Claude = f.ready().products[0].profiles.claude.slice(0, 20);
  const v13Prefix = `mono-mono-agent-workflow-wb-${fp13Claude}-`;
  const v13RoleFile = path.join(f.claude, 'agents', `${v13Prefix}handoff.md`);
  const v13StatBefore = fs.lstatSync(v13RoleFile);

  // Case 1: failure in onAfterSwitch -> rollback keeps v1.3.0 intact with same mtime/ino.
  const rb1 = await f.runInstall('v1.4.0', {
    now: atOffset(180_000),
    onAfterSwitch: ({ expected }) => {
      if (expected.version === '1.4.0') throw new Error('stop after switch');
    },
  });
  assert.equal(rb1.outcome, 'rolled-back', JSON.stringify(rb1));
  assert.equal(f.ready().version, '1.3.0');
  assert.equal(fs.lstatSync(v13RoleFile).ino, v13StatBefore.ino);
  assert.equal(fs.lstatSync(v13RoleFile).mtimeMs, v13StatBefore.mtimeMs);
  assert.equal(fs.readdirSync(path.join(f.claude, 'agents')).filter(n => n.includes(`-wb-${fp11Claude}-`)).length, 9);

  // Case 2: failure in onBeforeFinalCheck AFTER verifyWorkbench archived 3rd-previous v1.1.0 ->
  // rollback to v1.3.0 succeeds cleanly with same inodes because previous is always kept!
  let trippedFinal = false;
  const rb2 = await f.runInstall('v1.4.0', {
    now: atOffset(240_000),
    onBeforeFinalCheck: ({ outcome }) => {
      if (outcome === 'installed' && !trippedFinal) {
        trippedFinal = true;
        throw new Error('fail final check after verifyWorkbench');
      }
    },
  });
  assert.equal(trippedFinal, true);
  assert.equal(rb2.outcome, 'rolled-back', JSON.stringify(rb2));
  assert.equal(f.ready().version, '1.3.0');
  assert.equal(fs.lstatSync(v13RoleFile).ino, v13StatBefore.ino);
  assert.equal(fs.lstatSync(v13RoleFile).mtimeMs, v13StatBefore.mtimeMs);
  assert.equal(fs.readdirSync(path.join(f.claude, 'agents')).filter(n => n.includes(`-wb-${fp11Claude}-`)).length, 0);
  assert.equal(Object.hasOwn(f.ledger().supersededAt, v13Prefix), false);
});

test('mono-e2e test products are not published by normal install and their leftover role files archive immediately', async t => {
  const f = makeEnv(t, 'mono-prune-e2e-strip-');
  const e2eCheckout = path.join(f.home, 'mono-e2e-1');
  fs.mkdirSync(path.join(e2eCheckout, '.agents'), { recursive: true });
  atomicJson(path.join(e2eCheckout, '.agents/mono-workflow.config.json'), {
    projectName: 'mono-e2e-1',
    linearTeam: 'Cloud House',
    qa: { beforeMerge: false },
  });
  const e2eBinding = fixtureProduct(e2eCheckout, 'mono-e2e-1', 1, 'Cloud House', 'E2E');
  atomicJson(registryPath(f.root), [f.mainBinding, e2eBinding]);

  // Seed leftover mono-e2e-1 role files in both profiles.
  const e2eRoleName = 'mono-mono-e2e-1-wb-aaaaaaaaaaaaaaaaaaaa-handoff';
  fs.mkdirSync(path.join(f.claude, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(f.depot, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(f.claude, 'agents', `${e2eRoleName}.md`), fakeMonoRoleBytes(e2eRoleName));
  fs.writeFileSync(path.join(f.depot, 'agents', `${e2eRoleName}.md`), fakeMonoRoleBytes(e2eRoleName));

  const r = await f.runInstall('v1.1.0', { now: atOffset(0) });
  assert.equal(r.outcome, 'installed', JSON.stringify(r));
  assert.deepEqual(r.removedTestProducts, ['mono-e2e-1']);
  assert.deepEqual(JSON.parse(fs.readFileSync(registryPath(f.root), 'utf8')).map(row => row.product), ['mono-agent-workflow']);
  assert.deepEqual(f.ready().products.map(p => p.binding.product), ['mono-agent-workflow']);
  assert.equal(fs.readdirSync(path.join(f.claude, 'agents')).filter(n => n.startsWith('mono-mono-e2e-1-wb-')).length, 0);
  assert.equal(fs.readdirSync(path.join(f.depot, 'agents')).filter(n => n.startsWith('mono-mono-e2e-1-wb-')).length, 0);
  assert.equal(r.agentFilesPruned?.archivedCount, 2);
});

test('archives legacy unhashed mono-*.md files older than 7 days with matching name and Mono template description, leaving QA, recent, custom or mismatched files untouched', async t => {
  const f = makeEnv(t, 'mono-prune-legacy-unhashed-');
  const legacyWrite = (dir, stem, name, desc, mtimeMs = BASE_NOW_MS - 8 * DAY_MS) => {
    const file = path.join(dir, 'agents', `${stem}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${desc}\n---\n\nbody\n`);
    setMtime(file, mtimeMs);
    return file;
  };
  const archivedTargets = [
    legacyWrite(f.claude, 'mono-callcatch-handoff', 'mono-callcatch-handoff',
      'Ведёт один этап Mono по заданию оркестратора CallCatch и возвращает подтверждённую запись и выбранный переход.'),
    legacyWrite(f.claude, 'mono-whatsapp-mcp-design', 'mono-whatsapp-mcp-design',
      'Ведёт один этап Mono по заданию оркестратора WhatsApp MCP и возвращает подтверждённую запись и выбранный переход.'),
    legacyWrite(f.claude, 'mono-mono-code-scout', 'mono-mono-code-scout',
      'Ищет в коде, истории git и PR на GitHub по заданию этапа Mono и возвращает короткий итог со ссылками. Только чтение.'),
    legacyWrite(f.claude, 'mono-mono-linear-scout', 'mono-mono-linear-scout',
      'Ищет в Linear по заданию этапа Mono и возвращает короткий итог со ссылками. Только чтение.'),
    legacyWrite(f.claude, 'mono-mono-web-scout', 'mono-mono-web-scout',
      'Ищет в интернете по заданию этапа Mono и возвращает короткий итог со ссылками, датами и цитатами. Только чтение.'),
    legacyWrite(f.claude, 'mono-mono-builder', 'mono-mono-builder',
      'Строитель Discovery Mono: читает PRD целиком и называет вопросы, где пришлось бы гадать. Только чтение.'),
  ];
  const keptForeign = [
    legacyWrite(f.depot, 'mono-zeni-qa', 'mono-zeni-qa',
      'Проверяет готовую задачу или проект по mono:qa и публикует сохранённый итог в Linear.'),
    legacyWrite(f.claude, 'mono-fresh-handoff', 'mono-fresh-handoff',
      'Ведёт один этап Mono по заданию оркестратора и возвращает подтверждённую запись и выбранный переход.', BASE_NOW_MS - 2 * DAY_MS),
    legacyWrite(f.claude, 'mono-custom-helper', 'mono-custom-helper', 'Мой личный помощник вне Mono.'),
    legacyWrite(f.claude, 'mono-mismatched-name', 'mono-other-name',
      'Ищет в Linear по заданию этапа Mono и возвращает короткий итог со ссылками. Только чтение.'),
    (() => {
      const file = path.join(f.depot, 'agents', 'mono-plain-note.md');
      fs.writeFileSync(file, '# personal note without frontmatter\n');
      setMtime(file, BASE_NOW_MS - 10 * DAY_MS);
      return file;
    })(),
  ];

  const r = await f.runInstall('v1.1.0', { now: atOffset(0) });
  assert.equal(r.outcome, 'installed', JSON.stringify(r));
  assert.equal(r.agentFilesPruned?.archivedCount, archivedTargets.length);
  for (const file of archivedTargets) {
    assert.equal(fs.existsSync(file), false, `legacy Mono role must be archived: ${path.basename(file)}`);
  }
  for (const file of keptForeign) {
    assert.equal(fs.existsSync(file), true, `QA, recent, non-Mono or mismatched file must stay untouched: ${path.basename(file)}`);
  }
  assert.ok(fs.existsSync(path.join(r.agentFilesPruned.archiveDir, 'claude', 'mono-callcatch-handoff.md')));
});

test('safety boundaries, shared agents dir, archive collisions, 30-day archive expiry, and .tmp cleanup on write error', t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-prune-edge.noindex-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const claudeDir = path.join(home, '.claude');
  const workDir = path.join(home, '.claude-work');
  const sharedAgents = path.join(claudeDir, 'agents');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(sharedAgents, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.symlinkSync(sharedAgents, path.join(workDir, 'agents'));

  const fpClaudeCur = 'a'.repeat(64);
  const fpWorkCur = 'b'.repeat(64);
  const fpClaudeOld = '1'.repeat(64);
  const fpOld3 = '6'.repeat(64);
  const curReady = {
    mode: 'work',
    version: '1.3.0',
    packRoots: { claude: '/pack', 'claude-work': '/pack' },
    products: [{ binding: { product: 'demo' }, profiles: { claude: fpClaudeCur, 'claude-work': fpWorkCur } }],
  };
  const writeRole = (fp, role = 'handoff') => {
    const name = rolePrefix('demo', fp) + role;
    const file = path.join(sharedAgents, `${name}.md`);
    const bytes = fakeMonoRoleBytes(name, fp);
    fs.writeFileSync(file, bytes);
    return { name: `${name}.md`, file, bytes };
  };
  const keepClaude = writeRole(fpClaudeCur);
  const keepWork = writeRole(fpWorkCur);
  const oldClaude = writeRole(fpClaudeOld);

  // Unowned, nested, symlink, hardlink, and unknown-product files must never be moved.
  const unownedFile = path.join(sharedAgents, `${rolePrefix('demo', '2'.repeat(64))}qa.md`);
  fs.writeFileSync(unownedFile, 'user bytes without frontmatter');

  const nestedDir = path.join(sharedAgents, 'nested');
  fs.mkdirSync(nestedDir);
  const nestedFile = path.join(nestedDir, `${rolePrefix('demo', '2'.repeat(64))}idea.md`);
  fs.writeFileSync(nestedFile, fakeMonoRoleBytes(path.basename(nestedFile, '.md')));

  const unknownName = `${rolePrefix('mystery', '3'.repeat(64))}handoff.md`;
  const unknownFile = path.join(sharedAgents, unknownName);
  fs.writeFileSync(unknownFile, fakeMonoRoleBytes(unknownName.slice(0, -3)));

  const symlinkTarget = path.join(tmp, 'outside-target.md');
  const symlinkName = `${rolePrefix('demo', '4'.repeat(64))}qa.md`;
  fs.writeFileSync(symlinkTarget, fakeMonoRoleBytes(symlinkName.slice(0, -3)));
  const symlinkFile = path.join(sharedAgents, symlinkName);
  fs.symlinkSync(symlinkTarget, symlinkFile);

  const hardlinkPartner = path.join(tmp, 'hardlink-partner.md');
  const hardlinkName = `${rolePrefix('demo', '5'.repeat(64))}issue.md`;
  fs.writeFileSync(hardlinkPartner, fakeMonoRoleBytes(hardlinkName.slice(0, -3)));
  const hardlinkFile = path.join(sharedAgents, hardlinkName);
  fs.linkSync(hardlinkPartner, hardlinkFile);

  // Archive collision + 30-day archive expiry fixtures for run at 2026-12-23 (no live session -> immediate!).
  const fixedDate = '2026-12-23T05:00:00.000Z';
  const archiveBase = path.join(home, '.mono-agent-workflow/archive/agent-files');
  const archiveToday = path.join(archiveBase, '2026-12-23/claude');
  const archiveExpired = path.join(archiveBase, '2026-11-01/claude');
  const archiveBoundary = path.join(archiveBase, '2026-11-23/claude');
  const archiveRecent = path.join(archiveBase, '2026-12-10/claude');
  const archiveNonDate = path.join(archiveBase, 'custom-notes');
  for (const dir of [archiveToday, archiveExpired, archiveBoundary, archiveRecent, archiveNonDate]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const collidingPath = path.join(archiveToday, oldClaude.name);
  fs.writeFileSync(collidingPath, 'earlier-archive-copy');
  fs.writeFileSync(path.join(archiveExpired, 'expired.md'), 'old');
  fs.writeFileSync(path.join(archiveBoundary, 'boundary.md'), 'boundary');
  fs.writeFileSync(path.join(archiveRecent, 'recent.md'), 'recent');
  fs.writeFileSync(path.join(archiveNonDate, 'note.txt'), 'keep');

  const res = pruneWorkbenchAgentFiles({
    location: { home, root },
    ready: curReady,
    previousReady: null,
    now: fixedDate,
    keepRecent: 1,
  });

  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.equal(res.archivedCount, 1);
  assert.deepEqual(res.expiredArchiveDirs, ['2026-11-01']);
  assert.equal(fs.existsSync(path.join(archiveBase, '2026-11-01')), false, '>30d archive dir must be removed');
  assert.equal(fs.existsSync(archiveBoundary), true, 'day within 30 full days must stay');
  assert.equal(fs.existsSync(archiveRecent), true, 'recent archive dir must stay');
  assert.equal(fs.existsSync(archiveNonDate), true, 'non-date dir must stay untouched');
  assert.equal(fs.existsSync(keepClaude.file), true);
  assert.equal(fs.existsSync(keepWork.file), true);
  assert.equal(fs.existsSync(oldClaude.file), false);
  assert.equal(fs.readFileSync(collidingPath, 'utf8'), 'earlier-archive-copy', 'existing archive copy never overwritten');
  assert.notEqual(res.archived[0].to, collidingPath);
  assert.equal(fs.readFileSync(res.archived[0].to, 'utf8'), oldClaude.bytes);
  assert.equal(fs.existsSync(unownedFile), true);
  assert.equal(fs.existsSync(nestedFile), true);
  assert.equal(fs.existsSync(unknownFile), true);
  assert.equal(fs.lstatSync(symlinkFile).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(hardlinkFile).nlink, 2);
  assert.ok(res.skippedUnowned.includes(hardlinkFile));
  assert.ok(res.skippedUnowned.includes(unownedFile));
  assert.deepEqual(res.skippedUnknownProducts, ['mystery']);

  // Verify .tmp cleanup on both write error and rename error while persisting workbench/agent-files.json.
  const wbDir = path.join(root, 'workbench');
  const ledgerFile = agentFilesLedgerPath(root);
  fs.unlinkSync(ledgerFile);
  const origWriteFile = fs.writeFileSync;
  let injectedWriteFailure = false;
  const writeMock = t.mock.method(fs, 'writeFileSync', (target, data, opts) => {
    if (typeof target === 'number') {
      injectedWriteFailure = true;
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    }
    return origWriteFile(target, data, opts);
  });
  const errRes = pruneWorkbenchAgentFiles({
    location: { home, root },
    ready: curReady,
    previousReady: null,
    now: fixedDate,
    keepRecent: 1,
  });
  writeMock.mock.restore();
  assert.equal(injectedWriteFailure, true);
  assert.ok(errRes.errors.some(msg => msg.includes('ENOSPC')), 'write failure recorded in errors');
  assert.equal(fs.existsSync(ledgerFile), false);
  assert.deepEqual(fs.readdirSync(wbDir).filter(n => n.endsWith('.tmp')), [], 'no leftover .tmp files after write error');

  const origRename = fs.renameSync;
  let injectedRenameFailure = false;
  const renameMock = t.mock.method(fs, 'renameSync', (src, dst) => {
    if (dst === ledgerFile) {
      injectedRenameFailure = true;
      throw Object.assign(new Error('EACCES: rename refused'), { code: 'EACCES' });
    }
    return origRename(src, dst);
  });
  const renameErrRes = pruneWorkbenchAgentFiles({
    location: { home, root },
    ready: curReady,
    previousReady: null,
    now: fixedDate,
    keepRecent: 1,
  });
  renameMock.mock.restore();
  assert.equal(injectedRenameFailure, true);
  assert.ok(renameErrRes.errors.some(msg => msg.includes('EACCES')), 'rename failure recorded in errors');
  assert.equal(fs.existsSync(ledgerFile), false);
  assert.deepEqual(fs.readdirSync(wbDir).filter(n => n.endsWith('.tmp')), [], 'no leftover .tmp files after rename error');

  // Symlinked archive directory must refuse without moving source files or throwing.
  const old3 = writeRole(fpOld3);
  const outsideArchive = path.join(tmp, 'outside-archive');
  fs.mkdirSync(outsideArchive, { recursive: true });
  const archiveParent = path.join(home, '.mono-agent-workflow/archive');
  fs.rmSync(archiveParent, { recursive: true, force: true });
  fs.symlinkSync(outsideArchive, archiveParent);

  const symRes = pruneWorkbenchAgentFiles({
    location: { home, root },
    ready: curReady,
    previousReady: null,
    now: fixedDate,
    keepRecent: 1,
  });
  assert.equal(symRes.archivedCount, 0);
  assert.ok(symRes.errors.length > 0, 'symlinked archive dir must report an error');
  assert.equal(fs.existsSync(old3.file), true, 'source file untouched when archive dir is a symlink');
  assert.deepEqual(fs.readdirSync(outsideArchive), []);
});

test('performance fixture: pruning ~3,000 stale Mono role files completes within a few seconds', t => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-prune-perf.noindex-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const claudeDir = path.join(home, '.claude');
  const agents = path.join(claudeDir, 'agents');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(agents, { recursive: true });

  const fpActive = 'f'.repeat(64);
  const ready = {
    mode: 'work',
    version: '1.3.0',
    packRoots: { claude: '/pack' },
    products: [{ binding: { product: 'mono-agent-workflow' }, profiles: { claude: fpActive } }],
  };
  const roleNames = Array.from({ length: 36 }, (_, i) => `role-${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`);

  // Active set (36 files kept).
  for (const role of roleNames) {
    const name = rolePrefix('mono-agent-workflow', fpActive) + role;
    fs.writeFileSync(path.join(agents, `${name}.md`), fakeMonoRoleBytes(name));
  }

  // 84 stale hashes x 36 roles: keeps active + 2 newest previous (3 sets), archives 82 older sets immediately.
  const staleHashes = 84;
  const expectedArchived = (staleHashes - (KEEP_RECENT_ROLE_SETS - 1)) * roleNames.length;
  for (let h = 0; h < staleHashes; h += 1) {
    const fp = h.toString(16).padStart(20, '0') + '0'.repeat(44);
    for (const role of roleNames) {
      const name = rolePrefix('mono-agent-workflow', fp) + role;
      fs.writeFileSync(path.join(agents, `${name}.md`), fakeMonoRoleBytes(name));
    }
  }

  const started = performance.now();
  const res = pruneWorkbenchAgentFiles({
    location: { home, root },
    ready,
    previousReady: null,
    now: atOffset(0),
  });
  const elapsedMs = Math.round(performance.now() - started);
  t.diagnostic(`pruned ${res.archivedCount} files in ${elapsedMs} ms`);

  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.equal(res.archivedCount, expectedArchived);
  assert.equal(fs.readdirSync(agents).length, KEEP_RECENT_ROLE_SETS * roleNames.length);
  assert.equal(fs.readdirSync(path.join(res.archiveDir, 'claude')).length, expectedArchived);
  assert.ok(elapsedMs < 10_000, `expected pruning ${expectedArchived} files in a few seconds, took ${elapsedMs} ms`);
});

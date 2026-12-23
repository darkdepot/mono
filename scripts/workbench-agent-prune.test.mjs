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
import { agentFilesLedgerPath, LEGACY_ROLE_GRACE_MS, pruneWorkbenchAgentFiles, SUPERSEDED_ROLE_GRACE_MS } from './workbench-install.mjs';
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
  for (const version of ['1.1.0', '1.2.0', '1.3.0']) {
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

test('legacy 1-day clock starts at first prune run (ignoring old mtime) while tracked superseded sets wait 3 days', async t => {
  assert.equal(SUPERSEDED_ROLE_GRACE_MS, 3 * DAY_MS);
  assert.equal(LEGACY_ROLE_GRACE_MS, 1 * DAY_MS);
  const f = makeEnv(t, 'mono-prune-legacy-clock-');
  const r1 = await f.runInstall('v1.1.0', { now: atOffset(0) });
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));
  const ready11 = f.ready();
  const fp11Claude = ready11.products[0].profiles.claude.slice(0, 20);
  const fp11Depot = ready11.products[0].profiles['claude-depot'].slice(0, 20);

  // Seed legacy backlog with very old mtime (60 days ago) and no supersededAt record + personal/non-wb files.
  const staleHash = '11111111111111111111';
  const legacyMonoHash = '22222222222222222222';
  const staleClaudeName = `mono-mono-agent-workflow-wb-${staleHash}-handoff`;
  const staleDepotName = `mono-mono-agent-workflow-wb-${staleHash}-qa`;
  const legacyClaudeName = `mono-mono-wb-${legacyMonoHash}-handoff`;
  const trialName = `mono--trial-wb-${staleHash}-handoff`;

  const staleClaudeBytes = fakeMonoRoleBytes(staleClaudeName, 'stale-claude-marker');
  const staleDepotBytes = fakeMonoRoleBytes(staleDepotName, 'stale-depot-marker');
  const legacyClaudeBytes = fakeMonoRoleBytes(legacyClaudeName, 'legacy-mono-marker');

  const staleClaudeFile = path.join(f.claude, 'agents', `${staleClaudeName}.md`);
  const legacyClaudeFile = path.join(f.claude, 'agents', `${legacyClaudeName}.md`);
  const staleDepotFile = path.join(f.depot, 'agents', `${staleDepotName}.md`);

  fs.writeFileSync(staleClaudeFile, staleClaudeBytes);
  fs.writeFileSync(legacyClaudeFile, legacyClaudeBytes);
  fs.writeFileSync(path.join(f.claude, 'agents', `${trialName}.md`), fakeMonoRoleBytes(trialName));
  fs.writeFileSync(path.join(f.claude, 'agents', 'my-helper.md'), '# personal\n');
  fs.writeFileSync(path.join(f.claude, 'agents', 'mono-callcatch-handoff.md'), '# non-wb mono file\n');
  fs.writeFileSync(staleDepotFile, staleDepotBytes);
  fs.writeFileSync(path.join(f.depot, 'agents', 'mono-mono-qa.md'), '# non-wb depot file\n');

  setMtime(staleClaudeFile, BASE_NOW_MS - 60 * DAY_MS);
  setMtime(legacyClaudeFile, BASE_NOW_MS - 60 * DAY_MS);
  setMtime(staleDepotFile, BASE_NOW_MS - 60 * DAY_MS);

  // First prune run at T0: NOTHING archived regardless of 60-day-old mtime; 1-day legacy clock and 3-day superseded clock start at T0!
  const r2 = await f.runInstall('v1.2.0', { now: atOffset(0) });
  assert.equal(r2.outcome, 'installed', JSON.stringify(r2));
  const ready12 = f.ready();
  const fp12Claude = ready12.products[0].profiles.claude.slice(0, 20);
  const fp12Depot = ready12.products[0].profiles['claude-depot'].slice(0, 20);
  assert.notEqual(fp12Claude, fp11Claude);
  assert.notEqual(fp12Depot, fp11Depot);
  assert.equal(r2.agentFilesPruned, undefined, 'first prune run must archive nothing for legacy sets');
  assert.equal(fs.existsSync(staleClaudeFile), true);
  assert.equal(fs.existsSync(legacyClaudeFile), true);
  assert.equal(fs.existsSync(staleDepotFile), true);

  const ledgerAfterT0 = f.ledger();
  assert.equal(ledgerAfterT0.legacyAt[`mono-mono-agent-workflow-wb-${staleHash}-`], atOffset(0));
  assert.equal(ledgerAfterT0.legacyAt[`mono-mono-wb-${legacyMonoHash}-`], atOffset(0));
  assert.equal(ledgerAfterT0.supersededAt[`mono-mono-agent-workflow-wb-${fp11Claude}-`], atOffset(0));

  // At 23h (<1 day): STILL nothing archived.
  const r23h = await f.runInstall('v1.2.0', { now: atOffset(23 * 3600_000) });
  assert.equal(r23h.outcome, 'installed', JSON.stringify(r23h));
  assert.equal(r23h.agentFilesPruned, undefined, '23h must still defer legacy sets');
  assert.equal(fs.existsSync(staleClaudeFile), true);
  assert.equal(fs.existsSync(legacyClaudeFile), true);
  assert.equal(fs.existsSync(staleDepotFile), true);

  // At 1 day + 1 min: legacy backlog (3) archives cleanly, while tracked v1.1.0 waits for its 3-day grace!
  const r3Legacy = await f.runInstall('v1.3.0', { now: atOffset(1 * DAY_MS + 60_000) });
  assert.equal(r3Legacy.outcome, 'installed', JSON.stringify(r3Legacy));
  const ready13 = f.ready();
  const fp13Claude = ready13.products[0].profiles.claude.slice(0, 20);
  const fp13Depot = ready13.products[0].profiles['claude-depot'].slice(0, 20);
  assert.equal(r3Legacy.agentFilesPruned?.archivedCount, 3);
  assert.equal(r3Legacy.agentFilesPruned?.deferredGraceCount, 72);
  assert.ok(r3Legacy.agentFilesPruned.archiveDir.startsWith(path.join(f.home, '.mono-agent-workflow/archive/agent-files/2026-12-02')));
  assert.equal(fs.readFileSync(path.join(r3Legacy.agentFilesPruned.archiveDir, 'claude', `${staleClaudeName}.md`), 'utf8'), staleClaudeBytes);
  assert.equal(fs.readFileSync(path.join(r3Legacy.agentFilesPruned.archiveDir, 'claude', `${legacyClaudeName}.md`), 'utf8'), legacyClaudeBytes);
  assert.equal(fs.readFileSync(path.join(r3Legacy.agentFilesPruned.archiveDir, 'claude-depot', `${staleDepotName}.md`), 'utf8'), staleDepotBytes);
  assert.equal(fs.readdirSync(path.join(f.claude, 'agents')).filter(n => n.includes(`-wb-${fp11Claude}-`)).length, 36);

  // Day 3 + 1 min: tracked v1.1.0 (72 files) archives cleanly; v1.2.0 (superseded at day 1) + v1.3.0 stay.
  const r3After3 = await f.runInstall('v1.3.0', { now: atOffset(3 * DAY_MS + 60_000) });
  assert.equal(r3After3.outcome, 'installed', JSON.stringify(r3After3));
  assert.equal(r3After3.agentFilesPruned?.archivedCount, 72);
  assert.equal(r3After3.agentFilesPruned?.deferredGraceCount, 72);

  const claudeFiles = fs.readdirSync(path.join(f.claude, 'agents'));
  const depotFiles = fs.readdirSync(path.join(f.depot, 'agents'));
  assert.equal(claudeFiles.filter(n => n.includes(`-wb-${fp13Claude}-`)).length, 36);
  assert.equal(claudeFiles.filter(n => n.includes(`-wb-${fp12Claude}-`)).length, 36);
  assert.equal(claudeFiles.filter(n => n.includes(`-wb-${fp11Claude}-`)).length, 0);
  assert.ok(!claudeFiles.includes(`${staleClaudeName}.md`));
  assert.ok(!claudeFiles.includes(`${legacyClaudeName}.md`));
  assert.ok(claudeFiles.includes(`${trialName}.md`), 'transition trial role untouched');
  assert.ok(claudeFiles.includes('my-helper.md'), 'personal file untouched');
  assert.ok(claudeFiles.includes('mono-callcatch-handoff.md'), 'non-wb mono file untouched');
  assert.ok(!depotFiles.includes(`${staleDepotName}.md`));
  assert.ok(depotFiles.includes('mono-mono-qa.md'), 'non-wb depot file untouched');
  assert.equal(depotFiles.filter(n => n.includes(`-wb-${fp13Depot}-`)).length, 36);
  assert.equal(depotFiles.filter(n => n.includes(`-wb-${fp12Depot}-`)).length, 36);
  assert.equal(depotFiles.filter(n => n.includes(`-wb-${fp11Depot}-`)).length, 0);

  // Day 5 (4 days after v1.2.0 was superseded on day 1): v1.2.0 archives cleanly while v1.3.0 inodes stay identical.
  const v13InodesBefore = claudeFiles
    .filter(n => n.includes(`-wb-${fp13Claude}-`))
    .sort()
    .map(n => fs.statSync(path.join(f.claude, 'agents', n)).ino);
  const r4 = await f.runInstall('v1.3.0', { now: atOffset(5 * DAY_MS) });
  assert.equal(r4.outcome, 'installed', JSON.stringify(r4));
  assert.equal(r4.agentFilesPruned?.archivedCount, 72);
  const claudeFilesAfter5 = fs.readdirSync(path.join(f.claude, 'agents'));
  assert.equal(claudeFilesAfter5.filter(n => n.includes(`-wb-${fp13Claude}-`)).length, 36);
  assert.equal(claudeFilesAfter5.filter(n => n.includes(`-wb-${fp12Claude}-`)).length, 0);
  const v13InodesAfter = claudeFilesAfter5
    .filter(n => n.includes(`-wb-${fp13Claude}-`))
    .sort()
    .map(n => fs.statSync(path.join(f.claude, 'agents', n)).ino);
  assert.deepEqual(v13InodesAfter, v13InodesBefore);

  // Next repeat archives nothing.
  const r5 = await f.runInstall('v1.3.0', { now: atOffset(5 * DAY_MS + 60_000) });
  assert.equal(r5.outcome, 'installed', JSON.stringify(r5));
  assert.equal(r5.agentFilesPruned, undefined);
});

test('3-day supersededAt grace protects live sessions across A -> B -> C and A -> B -> B reinstalls', async t => {
  // Sequence 1: A -> B -> C within 3 days (even with old file mtime on A).
  const f1 = makeEnv(t, 'mono-prune-grace-abc-');
  assert.equal((await f1.runInstall('v1.1.0', { now: atOffset(0) })).outcome, 'installed');
  const readyA = f1.ready();
  const fpAClaude = readyA.products[0].profiles.claude.slice(0, 20);
  const fpADepot = readyA.products[0].profiles['claude-depot'].slice(0, 20);
  const prefixAClaude = `mono-mono-agent-workflow-wb-${fpAClaude}-`;

  for (const dir of [path.join(f1.claude, 'agents'), path.join(f1.depot, 'agents')]) {
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.md')) setMtime(path.join(dir, name), BASE_NOW_MS - 30 * DAY_MS);
    }
  }

  assert.equal((await f1.runInstall('v1.2.0', { now: atOffset(0) })).outcome, 'installed');
  const fpBClaude = f1.ready().products[0].profiles.claude.slice(0, 20);
  assert.equal(f1.ledger().supersededAt[prefixAClaude], atOffset(0));

  // B -> C on day 2: A is no longer previous, but still within 3-day grace -> stays on disk.
  const rC2 = await f1.runInstall('v1.3.0', { now: atOffset(2 * DAY_MS) });
  assert.equal(rC2.outcome, 'installed', JSON.stringify(rC2));
  assert.equal(rC2.agentFilesPruned, undefined);
  assert.equal(fs.readdirSync(path.join(f1.claude, 'agents')).filter(n => n.includes(`-wb-${fpAClaude}-`)).length, 36);
  assert.equal(fs.readdirSync(path.join(f1.depot, 'agents')).filter(n => n.includes(`-wb-${fpADepot}-`)).length, 36);
  assert.equal(fs.readdirSync(path.join(f1.claude, 'agents')).filter(n => n.includes(`-wb-${fpBClaude}-`)).length, 36);

  // Day 3 + 1 min: A archives cleanly; B (superseded on day 2) stays.
  const rC3 = await f1.runInstall('v1.3.0', { now: atOffset(3 * DAY_MS + 60_000) });
  assert.equal(rC3.outcome, 'installed', JSON.stringify(rC3));
  assert.equal(rC3.agentFilesPruned?.archivedCount, 72);
  assert.equal(rC3.agentFilesPruned?.deferredGraceCount, 72);
  assert.equal(fs.readdirSync(path.join(f1.claude, 'agents')).filter(n => n.includes(`-wb-${fpAClaude}-`)).length, 0);
  assert.equal(fs.readdirSync(path.join(f1.depot, 'agents')).filter(n => n.includes(`-wb-${fpADepot}-`)).length, 0);
  assert.equal(fs.readdirSync(path.join(f1.claude, 'agents')).filter(n => n.includes(`-wb-${fpBClaude}-`)).length, 36);

  // Sequence 2: A -> B -> B (same-tag reinstall of B within 3 days).
  const f2 = makeEnv(t, 'mono-prune-grace-abb-');
  assert.equal((await f2.runInstall('v1.1.0', { now: atOffset(0) })).outcome, 'installed');
  const fp2AClaude = f2.ready().products[0].profiles.claude.slice(0, 20);
  const fp2ADepot = f2.ready().products[0].profiles['claude-depot'].slice(0, 20);
  assert.equal((await f2.runInstall('v1.2.0', { now: atOffset(3600_000) })).outcome, 'installed');

  const rBB2 = await f2.runInstall('v1.2.0', { now: atOffset(2 * DAY_MS) });
  assert.equal(rBB2.outcome, 'installed', JSON.stringify(rBB2));
  assert.equal(rBB2.agentFilesPruned, undefined);
  assert.equal(fs.readdirSync(path.join(f2.claude, 'agents')).filter(n => n.includes(`-wb-${fp2AClaude}-`)).length, 36);
  assert.equal(fs.readdirSync(path.join(f2.depot, 'agents')).filter(n => n.includes(`-wb-${fp2ADepot}-`)).length, 36);

  const rBB4 = await f2.runInstall('v1.2.0', { now: atOffset(4 * DAY_MS) });
  assert.equal(rBB4.outcome, 'installed', JSON.stringify(rBB4));
  assert.equal(rBB4.agentFilesPruned?.archivedCount, 72);
  assert.equal(fs.readdirSync(path.join(f2.claude, 'agents')).filter(n => n.includes(`-wb-${fp2AClaude}-`)).length, 0);
});

test('per-file SHA ledger survives same-tag reinstall and archival so user edits stay untouched even with valid frontmatter', async t => {
  const f = makeEnv(t, 'mono-prune-sha-ledger-');
  assert.equal((await f.runInstall('v1.1.0', { now: atOffset(0) })).outcome, 'installed');
  const fp11 = f.ready().products[0].profiles.claude.slice(0, 20);
  const editedFile = path.join(f.claude, 'agents', `mono-mono-agent-workflow-wb-${fp11}-handoff.md`);
  const archivedThenEditedName = `mono-mono-agent-workflow-wb-${fp11}-qa.md`;
  const archivedThenEditedFile = path.join(f.claude, 'agents', archivedThenEditedName);

  // Reinstall the SAME tag v1.1.0 -> progress.workbench.created resets to [], yet workbench/agent-files.json keeps SHA!
  assert.equal((await f.runInstall('v1.1.0', { now: atOffset(3600_000) })).outcome, 'installed');
  const progress11 = JSON.parse(fs.readFileSync(path.join(f.root, 'landing/install/v1.1.0.progress.json'), 'utf8'));
  assert.deepEqual(progress11.workbench.created, [], 'same-tag reinstall resets progress.workbench.created');
  const recordedQaSha = f.ledger().files[archivedThenEditedFile];
  assert.match(f.ledger().files[editedFile] ?? '', /^[a-f\d]{64}$/, 'durable ledger retains SHA across reinstall');
  assert.match(recordedQaSha ?? '', /^[a-f\d]{64}$/);

  // User edits one v1.1.0 file while keeping valid YAML frontmatter.
  fs.appendFileSync(editedFile, '\n# custom user edit with valid frontmatter\n');
  const editedBytes = fs.readFileSync(editedFile, 'utf8');

  // Seed one legacy file (no recorded SHA) to verify reversible frontmatter match after 1-day legacy grace.
  const legacyHash = '44444444444444444444';
  const legacyName = `mono-mono-agent-workflow-wb-${legacyHash}-qa`;
  const legacyFile = path.join(f.claude, 'agents', `${legacyName}.md`);
  fs.writeFileSync(legacyFile, fakeMonoRoleBytes(legacyName, 'legacy-no-record'));

  // Upgrade v1.1.0 -> v1.2.0 at T0 + 2h: starts 3-day clock for v1.1.0 and 1-day clock for legacyFile (archives nothing).
  const r2 = await f.runInstall('v1.2.0', { now: atOffset(2 * 3600_000) });
  assert.equal(r2.outcome, 'installed', JSON.stringify(r2));
  assert.equal(r2.agentFilesPruned, undefined);
  assert.equal(fs.existsSync(legacyFile), true);

  // Upgrade v1.2.0 -> v1.3.0 on day 4: unedited v1.1.0 (71) + legacyFile (1) archive; edited file stays!
  const r3 = await f.runInstall('v1.3.0', { now: atOffset(4 * DAY_MS) });
  assert.equal(r3.outcome, 'installed', JSON.stringify(r3));
  assert.equal(r3.agentFilesPruned?.archivedCount, 72);
  assert.equal(fs.existsSync(legacyFile), false, 'legacy untracked file archives reversibly after 1d');
  assert.equal(fs.existsSync(editedFile), true, 'user-edited file with valid frontmatter stays untouched');
  assert.equal(fs.readFileSync(editedFile, 'utf8'), editedBytes);
  assert.equal(fs.existsSync(archivedThenEditedFile), false);

  // SHA ledger MUST still keep recorded SHA-256 even AFTER the set was archived!
  assert.equal(f.ledger().files[archivedThenEditedFile], recordedQaSha,
    'recorded SHA must not be dropped when a role file is archived');

  // Even if the archived file is copied back to agents/ and edited by the user (preserving valid frontmatter),
  // pruning past grace MUST still recognize the mismatch against ledger.files and refuse to move it!
  const archivedQaCopy = path.join(r3.agentFilesPruned.archiveDir, 'claude', archivedThenEditedName);
  fs.copyFileSync(archivedQaCopy, archivedThenEditedFile);
  fs.appendFileSync(archivedThenEditedFile, '\n# user edit after manual restore from archive\n');
  const restoredEditedBytes = fs.readFileSync(archivedThenEditedFile, 'utf8');

  // Prune past grace checks SHA right away against surviving ledger.files.
  const direct = pruneWorkbenchAgentFiles({
    location: { home: f.home, root: f.root },
    ready: f.ready(),
    previousReady: null,
    now: atOffset(8 * DAY_MS),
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

  // First run at T0 records supersededAt (nothing archived yet).
  const seedRes = pruneWorkbenchAgentFiles({
    location: { home, root },
    ready,
    previousReady: null,
    now: atOffset(0),
  });
  assert.equal(seedRes.archivedCount, 0);
  assert.equal(seedRes.deferredGraceCount, 2);

  // Part 1: On day 2 (>1d legacy grace), hold exclusive probe descriptor lock (exact lock taken by workbench-probe.mjs:103).
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  const lockFd = fs.openSync(busyProbeDir, 'r');
  try {
    assert.equal(tryDescriptorLock(lockFd, { exclusive: true }), true);
    const busyRes = pruneWorkbenchAgentFiles({
      location: { home, root },
      ready,
      previousReady: null,
      now: atOffset(2 * DAY_MS),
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
    now: atOffset(2 * DAY_MS),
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

  // Run 1 at T0 starts the 1-day legacy clock.
  assert.equal(pruneWorkbenchAgentFiles({ location: { home, root }, ready, previousReady: null, now: atOffset(0) }).archivedCount, 0);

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
    now: atOffset(2 * DAY_MS),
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

  assert.equal((await f.runInstall('v1.2.0', { now: atOffset(0) })).outcome, 'installed');
  const fp12Claude = f.ready().products[0].profiles.claude.slice(0, 20);
  const v12Prefix = `mono-mono-agent-workflow-wb-${fp12Claude}-`;
  const v12RoleFile = path.join(f.claude, 'agents', `${v12Prefix}handoff.md`);
  const v12StatBefore = fs.lstatSync(v12RoleFile);

  // Case 1: failure in onAfterSwitch (before verifyWorkbench) -> rollback keeps v1.2.0 intact with same mtime/ino.
  const rb1 = await f.runInstall('v1.3.0', {
    now: atOffset(4 * DAY_MS),
    onAfterSwitch: ({ expected }) => {
      if (expected.version === '1.3.0') throw new Error('stop after switch');
    },
  });
  assert.equal(rb1.outcome, 'rolled-back', JSON.stringify(rb1));
  assert.equal(f.ready().version, '1.2.0');
  assert.equal(fs.lstatSync(v12RoleFile).ino, v12StatBefore.ino);
  assert.equal(fs.lstatSync(v12RoleFile).mtimeMs, v12StatBefore.mtimeMs);
  assert.equal(fs.readdirSync(path.join(f.claude, 'agents')).filter(n => n.includes(`-wb-${fp11Claude}-`)).length, 36);

  // Case 2: failure AFTER verifyWorkbench archived >3d v1.1.0 -> rollback to v1.2.0 succeeds and clears supersededAt.
  let trippedFinal = false;
  const rb2 = await f.runInstall('v1.3.0', {
    now: atOffset(4 * DAY_MS),
    onBeforeFinalCheck: ({ outcome }) => {
      if (outcome === 'installed' && !trippedFinal) {
        trippedFinal = true;
        throw new Error('fail final check after verifyWorkbench');
      }
    },
  });
  assert.equal(trippedFinal, true);
  assert.equal(rb2.outcome, 'rolled-back', JSON.stringify(rb2));
  assert.equal(f.ready().version, '1.2.0');
  assert.equal(fs.lstatSync(v12RoleFile).ino, v12StatBefore.ino);
  assert.equal(fs.lstatSync(v12RoleFile).mtimeMs, v12StatBefore.mtimeMs);
  assert.equal(
    fs.readdirSync(path.join(f.claude, 'agents')).filter(n => n.includes(`-wb-${fp11Claude}-`)).length,
    0,
    'v1.1.0 was safely archived while v1.2.0 rollback target stayed intact',
  );
  assert.equal(Object.hasOwn(f.ledger().supersededAt, v12Prefix), false, 'rollback must clear supersededAt for restored version');
});

test('products removed from workbench/products.json have their leftover role sets archived after 3-day grace', async t => {
  const f = makeEnv(t, 'mono-prune-retired-');
  const e2eCheckout = path.join(f.home, 'mono-e2e-1');
  fs.mkdirSync(path.join(e2eCheckout, '.agents'), { recursive: true });
  atomicJson(path.join(e2eCheckout, '.agents/mono-workflow.config.json'), {
    projectName: 'mono-e2e-1',
    linearTeam: 'Cloud House',
    qa: { beforeMerge: false },
  });
  const e2eBinding = fixtureProduct(e2eCheckout, 'mono-e2e-1', 1, 'Cloud House', 'E2E');
  atomicJson(registryPath(f.root), [f.mainBinding, e2eBinding]);

  assert.equal((await f.runInstall('v1.1.0', { now: atOffset(0) })).outcome, 'installed');
  const fpE2e11 = f.ready().products.find(p => p.binding.product === 'mono-e2e-1').profiles.claude.slice(0, 20);
  assert.equal((await f.runInstall('v1.2.0', { now: atOffset(3600_000) })).outcome, 'installed');
  const fpE2e12 = f.ready().products.find(p => p.binding.product === 'mono-e2e-1').profiles.claude.slice(0, 20);

  // Remove mono-e2e-1 from workbench/products.json and upgrade on day 4: older v1.1.0 archives, v1.2.0 stays for rollback.
  atomicJson(registryPath(f.root), [f.mainBinding]);
  const r3 = await f.runInstall('v1.3.0', { now: atOffset(4 * DAY_MS) });
  assert.equal(r3.outcome, 'installed', JSON.stringify(r3));
  const filesAfterRemoval = fs.readdirSync(path.join(f.claude, 'agents'));
  assert.equal(filesAfterRemoval.filter(n => n.startsWith(`mono-mono-e2e-1-wb-${fpE2e11}-`)).length, 0);
  assert.equal(filesAfterRemoval.filter(n => n.startsWith(`mono-mono-e2e-1-wb-${fpE2e12}-`)).length, 36);

  // Day 8 (4 days after v1.3.0 superseded v1.2.0): retired product's last role set archives cleanly.
  const r4 = await f.runInstall('v1.3.0', { now: atOffset(8 * DAY_MS) });
  assert.equal(r4.outcome, 'installed', JSON.stringify(r4));
  const filesAfterNext = fs.readdirSync(path.join(f.claude, 'agents'));
  assert.equal(filesAfterNext.filter(n => n.startsWith('mono-mono-e2e-1-wb-')).length, 0);
  assert.ok(fs.existsSync(path.join(r4.agentFilesPruned.archiveDir, 'claude', `mono-mono-e2e-1-wb-${fpE2e12}-handoff.md`)));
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

  // Run 1 at 2026-12-21 starts the 1-day legacy clock (archives nothing).
  const firstRun = pruneWorkbenchAgentFiles({
    location: { home, root },
    ready: curReady,
    previousReady: null,
    now: '2026-12-21T05:00:00.000Z',
  });
  assert.equal(firstRun.archivedCount, 0);
  assert.equal(firstRun.deferredGraceCount, 2);

  // Archive collision + 30-day archive expiry fixtures for run 2 at 2026-12-23 (+2d > 1d legacy grace).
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
  });
  renameMock.mock.restore();
  assert.equal(injectedRenameFailure, true);
  assert.ok(renameErrRes.errors.some(msg => msg.includes('EACCES')), 'rename failure recorded in errors');
  assert.equal(fs.existsSync(ledgerFile), false);
  assert.deepEqual(fs.readdirSync(wbDir).filter(n => n.endsWith('.tmp')), [], 'no leftover .tmp files after rename error');

  // Symlinked archive directory must refuse without moving source files or throwing.
  const old3 = writeRole(fpOld3);
  assert.equal(pruneWorkbenchAgentFiles({
    location: { home, root },
    ready: curReady,
    previousReady: null,
    now: '2026-12-01T05:00:00.000Z',
  }).archivedCount, 0);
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

  // 84 stale hashes x 36 roles = 3,024 stale files.
  const staleHashes = 84;
  const expectedArchived = staleHashes * roleNames.length;
  for (let h = 0; h < staleHashes; h += 1) {
    const fp = h.toString(16).padStart(20, '0') + '0'.repeat(44);
    for (const role of roleNames) {
      const name = rolePrefix('mono-agent-workflow', fp) + role;
      fs.writeFileSync(path.join(agents, `${name}.md`), fakeMonoRoleBytes(name));
    }
  }

  // Run 1 at T0 records legacyAt for all 84 legacy hashes (0 archived).
  const firstRes = pruneWorkbenchAgentFiles({
    location: { home, root },
    ready,
    previousReady: null,
    now: atOffset(0),
  });
  assert.equal(firstRes.archivedCount, 0);
  assert.equal(firstRes.deferredGraceCount, expectedArchived);

  // Run 2 at T0 + 2 days (>1d legacy grace) archives all 3,024 files in a few seconds.
  const started = performance.now();
  const res = pruneWorkbenchAgentFiles({
    location: { home, root },
    ready,
    previousReady: null,
    now: atOffset(2 * DAY_MS),
  });
  const elapsedMs = Math.round(performance.now() - started);
  t.diagnostic(`pruned ${res.archivedCount} files in ${elapsedMs} ms`);

  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.equal(res.archivedCount, expectedArchived);
  assert.equal(fs.readdirSync(agents).length, roleNames.length);
  assert.equal(fs.readdirSync(path.join(res.archiveDir, 'claude')).length, expectedArchived);
  assert.ok(elapsedMs < 10_000, `expected pruning ${expectedArchived} files in a few seconds, took ${elapsedMs} ms`);
});

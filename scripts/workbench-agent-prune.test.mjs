import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cloneTree } from './test-fixtures/clone-tree.mjs';
import { atomicJson } from './runtime.mjs';
import { fixtureGitEnv, fixtureProduct, registryPath } from './fixtures/workbench.mjs';
import { installPack } from './pack-install.mjs';
import { pruneWorkbenchAgentFiles } from './workbench-install.mjs';
import { rolePrefix } from './workbench-roles.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
  return { tmp, home, repo, root, product, config, mainBinding, claude, depot, codex, env, releases, runInstall, ready };
}

test('publishWorkbench archives superseded backlog and legacy mono roles on normal pack-install while keeping current and previous hashes', async t => {
  const f = makeEnv(t, 'mono-prune-backlog-');
  const r1 = await f.runInstall('v1.1.0');
  assert.equal(r1.outcome, 'installed', JSON.stringify(r1));
  const ready11 = f.ready();
  const fp11Claude = ready11.products[0].profiles.claude.slice(0, 20);
  const fp11Depot = ready11.products[0].profiles['claude-depot'].slice(0, 20);

  // Seed pre-existing backlog (older Mono hashes + legacy pre-0.74 'mono' bundle) and non-wb personal files.
  const staleHash = '11111111111111111111';
  const legacyMonoHash = '22222222222222222222';
  const staleClaudeName = `mono-mono-agent-workflow-wb-${staleHash}-handoff`;
  const staleDepotName = `mono-mono-agent-workflow-wb-${staleHash}-qa`;
  const legacyClaudeName = `mono-mono-wb-${legacyMonoHash}-handoff`;
  const trialName = `mono--trial-wb-${staleHash}-handoff`;

  const staleClaudeBytes = fakeMonoRoleBytes(staleClaudeName, 'stale-claude-marker');
  const staleDepotBytes = fakeMonoRoleBytes(staleDepotName, 'stale-depot-marker');
  const legacyClaudeBytes = fakeMonoRoleBytes(legacyClaudeName, 'legacy-mono-marker');

  fs.writeFileSync(path.join(f.claude, 'agents', `${staleClaudeName}.md`), staleClaudeBytes);
  fs.writeFileSync(path.join(f.claude, 'agents', `${legacyClaudeName}.md`), legacyClaudeBytes);
  fs.writeFileSync(path.join(f.claude, 'agents', `${trialName}.md`), fakeMonoRoleBytes(trialName));
  fs.writeFileSync(path.join(f.claude, 'agents', 'my-helper.md'), '# personal\n');
  fs.writeFileSync(path.join(f.claude, 'agents', 'mono-callcatch-handoff.md'), '# non-wb mono file\n');
  fs.writeFileSync(path.join(f.depot, 'agents', `${staleDepotName}.md`), staleDepotBytes);
  fs.writeFileSync(path.join(f.depot, 'agents', 'mono-mono-qa.md'), '# non-wb depot file\n');

  // Upgrade v1.1.0 -> v1.2.0: keeps v1.2.0 (current) + v1.1.0 (previous/rollback), archives stale backlog + legacy mono.
  const r2 = await f.runInstall('v1.2.0');
  assert.equal(r2.outcome, 'installed', JSON.stringify(r2));
  const ready12 = f.ready();
  const fp12Claude = ready12.products[0].profiles.claude.slice(0, 20);
  const fp12Depot = ready12.products[0].profiles['claude-depot'].slice(0, 20);
  assert.notEqual(fp12Claude, fp11Claude);
  assert.notEqual(fp12Depot, fp11Depot);

  assert.equal(r2.agentFilesPruned?.archivedCount, 3);
  assert.ok(r2.agentFilesPruned.archiveDir.startsWith(path.join(f.home, '.mono-agent-workflow/archive/agent-files/')));

  const claudeFilesAfter12 = fs.readdirSync(path.join(f.claude, 'agents'));
  const depotFilesAfter12 = fs.readdirSync(path.join(f.depot, 'agents'));
  assert.equal(claudeFilesAfter12.filter(n => n.includes(`-wb-${fp12Claude}-`)).length, 36);
  assert.equal(claudeFilesAfter12.filter(n => n.includes(`-wb-${fp11Claude}-`)).length, 36);
  assert.ok(!claudeFilesAfter12.includes(`${staleClaudeName}.md`), 'stale active-product hash must be moved out');
  assert.ok(!claudeFilesAfter12.includes(`${legacyClaudeName}.md`), 'legacy mono hash must be moved out');
  assert.ok(claudeFilesAfter12.includes(`${trialName}.md`), 'transition trial role must stay untouched');
  assert.ok(claudeFilesAfter12.includes('my-helper.md'), 'personal file must stay untouched');
  assert.ok(claudeFilesAfter12.includes('mono-callcatch-handoff.md'), 'non-wb mono file must stay untouched');
  assert.ok(!depotFilesAfter12.includes(`${staleDepotName}.md`), 'stale depot hash must be moved out');
  assert.ok(depotFilesAfter12.includes('mono-mono-qa.md'), 'non-wb depot file must stay untouched');

  // Verify archived files are intact (moved, not deleted) under per-profile subdirectories.
  const archivedClaude = path.join(r2.agentFilesPruned.archiveDir, 'claude', `${staleClaudeName}.md`);
  const archivedLegacy = path.join(r2.agentFilesPruned.archiveDir, 'claude', `${legacyClaudeName}.md`);
  const archivedDepot = path.join(r2.agentFilesPruned.archiveDir, 'claude-depot', `${staleDepotName}.md`);
  assert.equal(fs.readFileSync(archivedClaude, 'utf8'), staleClaudeBytes);
  assert.equal(fs.readFileSync(archivedLegacy, 'utf8'), legacyClaudeBytes);
  assert.equal(fs.readFileSync(archivedDepot, 'utf8'), staleDepotBytes);

  // Upgrade v1.2.0 -> v1.3.0: v1.1.0 is no longer current or previous, so all 72 v1.1.0 files move to archive.
  const r3 = await f.runInstall('v1.3.0');
  assert.equal(r3.outcome, 'installed', JSON.stringify(r3));
  const ready13 = f.ready();
  const fp13Claude = ready13.products[0].profiles.claude.slice(0, 20);
  const fp13Depot = ready13.products[0].profiles['claude-depot'].slice(0, 20);
  assert.equal(r3.agentFilesPruned?.archivedCount, 72);

  const claudeFilesAfter13 = fs.readdirSync(path.join(f.claude, 'agents'));
  const depotFilesAfter13 = fs.readdirSync(path.join(f.depot, 'agents'));
  assert.equal(claudeFilesAfter13.filter(n => n.includes(`-wb-${fp13Claude}-`)).length, 36);
  assert.equal(claudeFilesAfter13.filter(n => n.includes(`-wb-${fp12Claude}-`)).length, 36);
  assert.equal(claudeFilesAfter13.filter(n => n.includes(`-wb-${fp11Claude}-`)).length, 0);
  assert.equal(depotFilesAfter13.filter(n => n.includes(`-wb-${fp13Depot}-`)).length, 36);
  assert.equal(depotFilesAfter13.filter(n => n.includes(`-wb-${fp12Depot}-`)).length, 36);
  assert.equal(depotFilesAfter13.filter(n => n.includes(`-wb-${fp11Depot}-`)).length, 0);

  // Same-tag repeat of v1.3.0: previous === current, so v1.2.0 archives too and v1.3.0 inodes stay identical.
  const v13InodesBefore = claudeFilesAfter13
    .filter(n => n.includes(`-wb-${fp13Claude}-`))
    .sort()
    .map(n => fs.statSync(path.join(f.claude, 'agents', n)).ino);
  const r4 = await f.runInstall('v1.3.0');
  assert.equal(r4.outcome, 'installed', JSON.stringify(r4));
  assert.equal(r4.agentFilesPruned?.archivedCount, 72);
  const claudeFilesAfterRepeat = fs.readdirSync(path.join(f.claude, 'agents'));
  assert.equal(claudeFilesAfterRepeat.filter(n => n.includes(`-wb-${fp13Claude}-`)).length, 36);
  assert.equal(claudeFilesAfterRepeat.filter(n => n.includes(`-wb-${fp12Claude}-`)).length, 0);
  const v13InodesAfter = claudeFilesAfterRepeat
    .filter(n => n.includes(`-wb-${fp13Claude}-`))
    .sort()
    .map(n => fs.statSync(path.join(f.claude, 'agents', n)).ino);
  assert.deepEqual(v13InodesAfter, v13InodesBefore);

  // Second repeat archives nothing and leaves agentFilesPruned unset.
  const r5 = await f.runInstall('v1.3.0');
  assert.equal(r5.outcome, 'installed', JSON.stringify(r5));
  assert.equal(r5.agentFilesPruned, undefined);
});

test('rollback stays safe both before and after verifyWorkbench pruning (previous hash kept intact)', async t => {
  const f = makeEnv(t, 'mono-prune-rollback-');
  assert.equal((await f.runInstall('v1.1.0')).outcome, 'installed');
  const ready11 = f.ready();
  const fp11Claude = ready11.products[0].profiles.claude.slice(0, 20);

  assert.equal((await f.runInstall('v1.2.0')).outcome, 'installed');
  const ready12 = f.ready();
  const fp12Claude = ready12.products[0].profiles.claude.slice(0, 20);
  const v12RoleFile = path.join(f.claude, 'agents', `mono-mono-agent-workflow-wb-${fp12Claude}-handoff.md`);
  const v12StatBefore = fs.lstatSync(v12RoleFile);

  // Case 1: failure in onAfterSwitch (before verifyWorkbench) -> rollback keeps v1.2.0 intact with same mtime/ino.
  const rb1 = await f.runInstall('v1.3.0', {
    onAfterSwitch: ({ expected }) => {
      if (expected.version === '1.3.0') throw new Error('stop after switch');
    },
  });
  assert.equal(rb1.outcome, 'rolled-back', JSON.stringify(rb1));
  assert.equal(f.ready().version, '1.2.0');
  assert.equal(fs.lstatSync(v12RoleFile).ino, v12StatBefore.ino);
  assert.equal(fs.lstatSync(v12RoleFile).mtimeMs, v12StatBefore.mtimeMs);
  // v1.1.0 was NOT pruned on failed attempt either because verifyWorkbench never ran.
  assert.equal(
    fs.readdirSync(path.join(f.claude, 'agents')).filter(n => n.includes(`-wb-${fp11Claude}-`)).length,
    36,
  );

  // Case 2: failure AFTER verifyWorkbench pruned v1.1.0 (injected via onBeforeFinalCheck) ->
  // rollback to v1.2.0 STILL succeeds because v1.2.0 (previous) was preserved during pruning.
  let trippedFinal = false;
  const rb2 = await f.runInstall('v1.3.0', {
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
});

test('products removed from workbench/products.json have their leftover role sets archived cleanly', async t => {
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

  assert.equal((await f.runInstall('v1.1.0')).outcome, 'installed');
  const fpE2e11 = f.ready().products.find(p => p.binding.product === 'mono-e2e-1').profiles.claude.slice(0, 20);
  assert.equal((await f.runInstall('v1.2.0')).outcome, 'installed');
  const fpE2e12 = f.ready().products.find(p => p.binding.product === 'mono-e2e-1').profiles.claude.slice(0, 20);

  // Remove mono-e2e-1 from workbench/products.json (it remains reserved in workbench/owners.json).
  atomicJson(registryPath(f.root), [f.mainBinding]);
  const r3 = await f.runInstall('v1.3.0');
  assert.equal(r3.outcome, 'installed', JSON.stringify(r3));
  const filesAfterRemoval = fs.readdirSync(path.join(f.claude, 'agents'));
  assert.equal(filesAfterRemoval.filter(n => n.startsWith(`mono-mono-e2e-1-wb-${fpE2e11}-`)).length, 0,
    'older hash of removed product archived immediately');
  assert.equal(filesAfterRemoval.filter(n => n.startsWith(`mono-mono-e2e-1-wb-${fpE2e12}-`)).length, 36,
    'immediately previous hash kept once for v1.3.0 rollback safety');

  // Repeat install of v1.3.0 (or next release): mono-e2e-1 is no longer in previous either -> 0 files left.
  const r4 = await f.runInstall('v1.3.0');
  assert.equal(r4.outcome, 'installed', JSON.stringify(r4));
  const filesAfterNext = fs.readdirSync(path.join(f.claude, 'agents'));
  assert.equal(filesAfterNext.filter(n => n.startsWith('mono-mono-e2e-1-wb-')).length, 0,
    'all leftover role files of retired catalog product must be archived');
  const archivedE2e = path.join(r4.agentFilesPruned.archiveDir, 'claude', `mono-mono-e2e-1-wb-${fpE2e12}-handoff.md`);
  assert.ok(fs.existsSync(archivedE2e), 'retired product role file preserved in archive');
});

test('ownership and safety boundaries: never touch personal, edited, symlinked, hardlinked, live-probe, or unknown-product files', async t => {
  const f = makeEnv(t, 'mono-prune-safety-');
  assert.equal((await f.runInstall('v1.1.0')).outcome, 'installed');
  const fp11 = f.ready().products[0].profiles.claude.slice(0, 20);

  // User edits one Mono-published v1.1.0 file recorded in v1.1.0.progress.json.
  const editedFile = path.join(f.claude, 'agents', `mono-mono-agent-workflow-wb-${fp11}-qa.md`);
  fs.appendFileSync(editedFile, '\n# owner custom note\n');
  const editedBytes = fs.readFileSync(editedFile, 'utf8');

  assert.equal((await f.runInstall('v1.2.0')).outcome, 'installed');

  const agents = path.join(f.claude, 'agents');
  const fakeHash = 'aaaaaaaaaaaaaaaaaaaa';
  const unownedName = `mono-mono-agent-workflow-wb-${fakeHash}-handoff.md`;
  const unownedFile = path.join(agents, unownedName);
  fs.writeFileSync(unownedFile, 'user bytes without frontmatter');

  const subdir = path.join(agents, 'nested');
  fs.mkdirSync(subdir);
  const nestedFile = path.join(subdir, `mono-mono-agent-workflow-wb-${fakeHash}-idea.md`);
  fs.writeFileSync(nestedFile, fakeMonoRoleBytes(`mono-mono-agent-workflow-wb-${fakeHash}-idea`));

  // Unknown product never registered in products.json / owners.json / install journals.
  const unknownHash = 'bbbbbbbbbbbbbbbbbbbb';
  const unknownName = `mono-mystery-wb-${unknownHash}-handoff.md`;
  const unknownFile = path.join(agents, unknownName);
  fs.writeFileSync(unknownFile, fakeMonoRoleBytes(unknownName.slice(0, -3)));

  // Active live probe root referencing a probe hash in the same agents folder.
  const probeHashFull = 'c'.repeat(64);
  const probePrefix = rolePrefix('mono-agent-workflow', probeHashFull);
  const probeRoleName = `${probePrefix}handoff.md`;
  const probeRoleFile = path.join(agents, probeRoleName);
  fs.writeFileSync(probeRoleFile, fakeMonoRoleBytes(probeRoleName.slice(0, -3)));
  const probeRoot = path.join(f.home, '.mono-agent-workflow/workbench-probes/live-test');
  atomicJson(path.join(probeRoot, 'workbench/ready.json'), {
    mode: 'probe',
    version: '1.2.0',
    products: [{ binding: { product: 'mono-agent-workflow' }, profiles: { claude: probeHashFull } }],
  });

  // Upgrade to v1.3.0 so v1.1.0 becomes eligible for pruning.
  const r3 = await f.runInstall('v1.3.0');
  assert.equal(r3.outcome, 'installed', JSON.stringify(r3));

  // Unedited v1.1.0 files were archived (35 in claude + 36 in depot = 71), edited v1.1.0 qa file stayed!
  assert.equal(r3.agentFilesPruned?.archivedCount, 71);
  assert.deepEqual(r3.agentFilesPruned?.skippedUnknownProducts, ['mystery']);
  assert.equal(fs.readFileSync(editedFile, 'utf8'), editedBytes, 'user-edited Mono file must stay untouched');
  assert.equal(fs.readFileSync(unownedFile, 'utf8'), 'user bytes without frontmatter', 'non-Mono content must stay untouched');
  assert.ok(fs.existsSync(nestedFile), 'nested directory file must stay untouched');
  assert.ok(fs.existsSync(unknownFile), 'unknown product file must stay untouched');
  assert.ok(fs.existsSync(probeRoleFile), 'active live probe role file must stay untouched');

  // Direct pruneWorkbenchAgentFiles call also refuses symlinks and hardlinks without touching them.
  const symlinkName = `mono-mono-agent-workflow-wb-${fakeHash}-qa.md`;
  const symlinkTarget = path.join(f.tmp, 'outside-target.md');
  fs.writeFileSync(symlinkTarget, fakeMonoRoleBytes(symlinkName.slice(0, -3)));
  const symlinkFile = path.join(agents, symlinkName);
  fs.symlinkSync(symlinkTarget, symlinkFile);

  const hardlinkName = `mono-mono-agent-workflow-wb-${fakeHash}-issue.md`;
  const hardlinkPartner = path.join(f.tmp, 'hardlink-partner.md');
  fs.writeFileSync(hardlinkPartner, fakeMonoRoleBytes(hardlinkName.slice(0, -3)));
  const hardlinkFile = path.join(agents, hardlinkName);
  fs.linkSync(hardlinkPartner, hardlinkFile);

  const direct = pruneWorkbenchAgentFiles({
    location: { home: f.home, root: f.root },
    ready: f.ready(),
    previousReady: null,
  });
  assert.equal(direct.archivedCount, 72, 'only v1.2.0 unedited files are archived on direct prune without previousReady');
  assert.equal(fs.lstatSync(symlinkFile).isSymbolicLink(), true, 'symlink must stay untouched');
  assert.equal(fs.lstatSync(hardlinkFile).nlink, 2, 'hardlink must stay untouched');
  assert.ok(direct.skippedUnowned.includes(hardlinkFile), 'hardlink reported as unowned');
  assert.ok(direct.skippedUnowned.includes(editedFile), 'user-edited file reported as unowned');
  assert.ok(direct.skippedUnowned.includes(unownedFile), 'non-Mono file reported as unowned');
  assert.deepEqual(direct.skippedUnknownProducts, ['mystery']);
});

test('shared symlinked agents dir, archive collisions, EXDEV fallback, and symlinked archive protection', t => {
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
  const fpWorkOld = '2'.repeat(64);
  const curReady = {
    mode: 'work',
    version: '1.3.0',
    packRoots: { claude: '/pack', 'claude-work': '/pack' },
    products: [{ binding: { product: 'demo' }, profiles: { claude: fpClaudeCur, 'claude-work': fpWorkCur } }],
  };
  const writeRole = (fp, role = 'handoff') => {
    const name = rolePrefix('demo', fp) + role;
    const file = path.join(sharedAgents, name + '.md');
    const bytes = fakeMonoRoleBytes(name, fp);
    fs.writeFileSync(file, bytes);
    return { name: name + '.md', file, bytes };
  };
  const keepClaude = writeRole(fpClaudeCur);
  const keepWork = writeRole(fpWorkCur);
  const oldClaude = writeRole(fpClaudeOld);
  const oldWork = writeRole(fpWorkOld);

  // Pre-seed a colliding filename in today's archive dir so we prove existing archives are never overwritten.
  const fixedDate = '2026-12-23T05:00:00.000Z';
  const archiveClaudeDir = path.join(home, '.mono-agent-workflow/archive/agent-files/2026-12-23/claude');
  fs.mkdirSync(archiveClaudeDir, { recursive: true });
  const collidingPath = path.join(archiveClaudeDir, oldClaude.name);
  fs.writeFileSync(collidingPath, 'earlier-archive-copy');

  // Simulate EXDEV on renameSync for oldWork to exercise verified copy+unlink fallback.
  const origRename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src, dst) => {
    if (src === oldWork.file) {
      throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
    }
    return origRename(src, dst);
  });

  const res = pruneWorkbenchAgentFiles({
    location: { home, root },
    ready: curReady,
    previousReady: null,
    now: fixedDate,
  });

  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.equal(res.archivedCount, 2);
  assert.ok(fs.existsSync(keepClaude.file), 'claude current file kept in shared dir');
  assert.ok(fs.existsSync(keepWork.file), 'claude-work current file kept in shared dir');
  assert.ok(!fs.existsSync(oldClaude.file), 'old claude file moved out');
  assert.ok(!fs.existsSync(oldWork.file), 'old claude-work file moved out via EXDEV fallback');
  assert.equal(fs.readFileSync(collidingPath, 'utf8'), 'earlier-archive-copy', 'existing archived file must not be overwritten');
  const archivedClaudeEntry = res.archived.find(item => item.from === oldClaude.file);
  assert.notEqual(archivedClaudeEntry.to, collidingPath);
  assert.equal(fs.readFileSync(archivedClaudeEntry.to, 'utf8'), oldClaude.bytes);
  const archivedWorkEntry = res.archived.find(item => item.from === oldWork.file);
  assert.equal(fs.readFileSync(archivedWorkEntry.to, 'utf8'), oldWork.bytes);

  // Symlinked archive directory must refuse without moving source files or throwing.
  const fpOld3 = '3'.repeat(64);
  const old3 = writeRole(fpOld3);
  const outsideArchive = path.join(tmp, 'outside-archive');
  fs.mkdirSync(outsideArchive, { recursive: true });
  const archiveBase = path.join(home, '.mono-agent-workflow/archive');
  fs.rmSync(archiveBase, { recursive: true, force: true });
  fs.symlinkSync(outsideArchive, archiveBase);

  const symRes = pruneWorkbenchAgentFiles({
    location: { home, root },
    ready: curReady,
    previousReady: null,
    now: fixedDate,
  });
  assert.equal(symRes.archivedCount, 0);
  assert.ok(symRes.errors.length > 0, 'symlinked archive dir must report an error');
  assert.ok(fs.existsSync(old3.file), 'source file must remain untouched when archive dir is a symlink');
  assert.deepEqual(fs.readdirSync(outsideArchive), []);
});

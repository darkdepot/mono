import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  atomicJson,
  createGrantIndex,
  darwinPathSpellings,
  isSameOrAncestorPath,
  pathsOverlap,
  resolvedLocation,
  samePhysicalPath,
  validateEvidenceGrants,
} from './runtime.mjs';
import {
  commentsPath,
  decisionRoots,
  decisionScratch,
  evidenceStorage,
  implicitWorkerGrants,
  localGrantStamp,
  outsideUserTemp,
  productCatalogsFile,
  protectedInput,
  protectedLocation,
  readProductCatalogs,
  recordProductCatalog,
  validateVerificationGrants,
  verificationMount,
  verificationTemp,
  workerGrants,
} from './decision-storage.mjs';
import { verifyPackTree } from './verify-pack-state.mjs';
import { installAntigravity, installPack } from './pack-install.mjs';
import { fixtureGitEnv } from './fixtures/workbench.mjs';

function makeScratch(t, prefix = 'mono-ds-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

test('dual-path equivalence: /System/Volumes/Data, ancestors, and real macOS inode equality', t => {
  assert.equal(resolvedLocation('/Users/Shared'), process.platform === 'darwin' ? '/Users/Shared' : '/Users/Shared');
  assert.ok(darwinPathSpellings('/Users/Shared', 'darwin').includes('/System/Volumes/Data/Users/Shared'));
  assert.ok(darwinPathSpellings('/System/Volumes/Data/Users/Shared', 'darwin').includes('/Users/Shared'));

  assert.equal(samePhysicalPath('/Users/Shared', '/System/Volumes/Data/Users/Shared', 'darwin'), true);
  assert.equal(samePhysicalPath('/Users/Shared/missing/sub', '/System/Volumes/Data/Users/Shared/MISSING/sub', 'darwin'), true);
  assert.equal(samePhysicalPath('/Users/Shared/a', '/Users/Shared/b', 'darwin'), false);

  for (const ancestor of ['/System', '/System/Volumes', '/System/Volumes/Data', '/System/Volumes/Data/Users', '/System/Volumes/Data/Users/Shared', '/Users/Shared', '/Users', '/']) {
    assert.equal(isSameOrAncestorPath(ancestor, '/Users/Shared', 'darwin'), true, `expected ${ancestor} to cover /Users/Shared`);
    assert.equal(pathsOverlap(ancestor, '/Users/Shared', 'darwin'), true, `expected ${ancestor} to overlap /Users/Shared`);
  }
  assert.equal(isSameOrAncestorPath('/Users/Shared/project', '/Users/Shared', 'darwin'), false);
  assert.equal(isSameOrAncestorPath('/System/Volumes/Data/Users/Shared/project', '/Users/Shared', 'darwin'), false);

  // Evidence overlap rejects /System, /System/Volumes, /System/Volumes/Data and dual spellings.
  const dir = makeScratch(t);
  const ev = path.join(dir, 'evidence');
  fs.mkdirSync(ev);
  for (const grant of ['/System', '/System/Volumes', '/System/Volumes/Data', '/System/Volumes/Data' + ev]) {
    assert.throws(
      () => validateEvidenceGrants(ev, [grant], 'evidenceRoot', { platform: 'darwin' }),
      /no overlapping grants/,
      `expected overlap refusal for ${grant}`,
    );
  }
  assert.doesNotThrow(() => validateEvidenceGrants(ev, [path.join(dir, 'sibling')], 'evidenceRoot', { platform: 'darwin' }));

  // On real macOS, verify resolvedLocation stays distinct while inode comparison equates /Users/Shared and /System/Volumes/Data/Users/Shared.
  if (process.platform === 'darwin' && fs.existsSync('/System/Volumes/Data/Users/Shared')) {
    assert.equal(resolvedLocation('/Users/Shared'), '/Users/Shared');
    assert.equal(resolvedLocation('/System/Volumes/Data/Users/Shared'), '/System/Volumes/Data/Users/Shared');
    assert.equal(samePhysicalPath('/Users/Shared', '/System/Volumes/Data/Users/Shared'), true);
    assert.equal(samePhysicalPath('/System', '/System/Volumes/Data/System'), false);
  }
});

test('validateVerificationGrants refuses /Users/Shared ancestors, /System/Volumes/Data spellings, .mvXXXXXX mounts, and dangling symlinks while allowing siblings', t => {
  const dir = makeScratch(t);
  for (const bad of [
    '/',
    '/Users',
    '/Users/Shared',
    '/USERS/SHARED',
    '/System',
    '/System/Volumes',
    '/System/Volumes/Data',
    '/System/Volumes/Data/Users',
    '/System/Volumes/Data/Users/Shared',
    '/Users/Shared/.mvAb12Cd',
    '/Users/Shared/.mvAb12Cd/sub',
    '/System/Volumes/Data/Users/Shared/.mvAb12Cd',
    '/System/Volumes/Data/Users/Shared/.mvAb12Cd/sub',
  ]) {
    assert.throws(
      () => validateVerificationGrants([bad], { platform: 'darwin' }),
      /overlaps private host verification volumes/,
      `expected refusal for ${bad}`,
    );
  }

  assert.equal(verificationMount('/System/Volumes/Data/Users/Shared/.mvAb12Cd/sub', 'darwin'), '/Users/Shared/.mvAb12Cd');
  assert.equal(verificationMount('/Users/Shared/project', 'darwin'), null);
  assert.equal(verificationTemp('/System/Volumes/Data/Users/Shared/.mtAb12Cd/sub', 'darwin'), '/Users/Shared/.mtAb12Cd');
  assert.equal(verificationTemp('/Users/Shared/project', 'darwin'), null);

  assert.doesNotThrow(() => validateVerificationGrants(['/Users/Shared/project', '/System/Volumes/Data/Users/Shared/project'], { platform: 'darwin' }));

  const dangling = path.join(dir, 'dangling-mv');
  fs.symlinkSync('/Users/Shared/.mvAb12Cd', dangling);
  assert.throws(
    () => validateVerificationGrants([dangling], { platform: 'darwin' }),
    /dangling link/,
  );
  assert.throws(
    () => validateVerificationGrants([path.join(dangling, 'child')], { platform: 'darwin' }),
    /dangling link/,
  );

  // protectedLocation also refuses DARWIN_USER_TEMP_DIR in both plain and /System/Volumes/Data spellings, plus dangling symlink ancestors.
  for (const tempPath of [
    '/private/var/folders/ab/cdef1234/T/mono-test',
    '/System/Volumes/Data/private/var/folders/ab/cdef1234/T/mono-test',
  ]) {
    assert.throws(() => outsideUserTemp(tempPath, 'evidenceRoot', { platform: 'darwin' }), /outside DARWIN_USER_TEMP_DIR/);
  }
  assert.throws(() => protectedLocation(path.join(dangling, 'child'), 'evidenceRoot', [], { platform: 'darwin' }), /without symlinks/);
});

test('S9 #2: missing, symlinked, hard-linked, or grant-overlapping product-catalogs.json is refused', t => {
  const dir = makeScratch(t);
  const home = path.join(dir, 'home');
  const catalogA = path.join(dir, 'catalog-a');
  const rootA = path.join(catalogA, 'prod-a');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(rootA, { recursive: true });

  // Missing catalog file refuses fail-closed.
  assert.throws(
    () => workerGrants(rootA, { home }),
    /product catalog file missing/,
  );

  // Create valid catalog file, then test symlink, hard link, and grant overlap.
  const catFile = productCatalogsFile(home);
  recordProductCatalog(catalogA, { home, env: {} });
  assert.deepEqual(readProductCatalogs([], { home }).catalogs, [
    path.join(home, '.mono', 'orchestrator'),
    catalogA,
  ]);
  assert.equal(fs.lstatSync(catFile).mode & 0o777, 0o600);

  // Hard link (nlink === 2) refused.
  const extraLink = path.join(dir, 'hardlink-catalogs.json');
  fs.linkSync(catFile, extraLink);
  assert.throws(() => workerGrants(rootA, { home }), /single-link regular file/);
  fs.unlinkSync(extraLink);

  // Symlink catalog file refused.
  const realCopy = path.join(dir, 'real-catalogs.json');
  fs.renameSync(catFile, realCopy);
  fs.symlinkSync(realCopy, catFile);
  assert.throws(() => workerGrants(rootA, { home }), /without symlinks/);
  fs.unlinkSync(catFile);
  fs.renameSync(realCopy, catFile);

  // Catalog file overlapping worker grant refused (including /System/Volumes/Data spelling).
  assert.throws(
    () => workerGrants(rootA, { home, proposed: [path.join(home, '.mono')], platform: 'darwin' }),
    /product catalogs must be outside/,
  );
  assert.throws(
    () => workerGrants(rootA, { home, proposed: ['/System/Volumes/Data' + path.join(home, '.mono')], platform: 'darwin' }),
    /product catalogs must be outside/,
  );
  // Direct grant on a catalog root itself is also refused.
  assert.throws(
    () => workerGrants(rootA, { home, proposed: [catalogA] }),
    /product catalog overlaps worker write grant/,
  );
});

test('MONO-1236: the product catalog lives in the state root, and without the variable in the home folder', t => {
  const dir = makeScratch(t);
  const home = path.join(dir, 'home'), state = path.join(dir, 'state'), catalog = path.join(state, 'orchestrator');
  const product = path.join(catalog, 'prod-a');
  fs.mkdirSync(product, { recursive: true });
  fs.mkdirSync(home);
  const env = { MONO_WORKFLOW_STATE_ROOT: state };
  recordProductCatalog(catalog, { home, env });
  assert.equal(fs.existsSync(path.join(state, 'product-catalogs.json')), true);
  assert.equal(fs.existsSync(path.join(home, '.mono')), false);
  assert.doesNotThrow(() => workerGrants(product, { home, env }));
  assert.throws(() => workerGrants(product, { home, env: {} }), /product catalog file missing/);
  const stamp = localGrantStamp(product, { home, env });
  recordProductCatalog(path.join(dir, 'other'), { home, env });
  assert.notEqual(localGrantStamp(product, { home, env }), stamp, 'the launch notices a changed catalog');
  assert.equal(productCatalogsFile(home, {}), path.join(home, '.mono', 'product-catalogs.json'));
});

test('S9 #3: unregistered --root, --delivery-root, and --products-root are rejected immediately', t => {
  const dir = makeScratch(t);
  const home = path.join(dir, 'home');
  const catalogA = path.join(dir, 'catalog-a');
  const catalogOther = path.join(dir, 'catalog-unregistered');
  fs.mkdirSync(path.join(catalogA, 'prod-a'), { recursive: true });
  fs.mkdirSync(path.join(catalogOther, 'prod-x'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  recordProductCatalog(catalogA, { home, env: {} });

  assert.throws(
    () => workerGrants(path.join(catalogOther, 'prod-x'), { home }),
    /--root is not in product catalog list/,
  );
  assert.throws(
    () => workerGrants(path.join(catalogA, 'prod-a'), { deliveryRoot: path.join(catalogOther, 'prod-x'), home }),
    /--delivery-root is not in product catalog list/,
  );
  assert.throws(
    () => workerGrants(undefined, { productsRoot: catalogOther, home }),
    /--products-root is not in product catalog list/,
  );
  assert.doesNotThrow(() => workerGrants(path.join(catalogA, 'prod-a'), { productsRoot: catalogA, home }));
});

test('S9 #1: workerGrants reads live attempts across peer catalogs without touching pins and skips retired pins', t => {
  const dir = makeScratch(t);
  const home = path.join(dir, 'home');
  const catalogA = path.join(dir, 'catalog-a');
  const catalogB = path.join(dir, 'catalog-b');
  const prodA = path.join(catalogA, 'prod-a');
  const prodB = path.join(catalogB, 'prod-b');
  const wtB = path.join(dir, 'wt-b');
  const evA = path.join(dir, 'ev-a');
  const evB = path.join(dir, 'ev-b');
  for (const d of [home, prodA, prodB, wtB, evA, evB]) fs.mkdirSync(d, { recursive: true });

  recordProductCatalog(catalogA, { home, env: {} });
  recordProductCatalog(catalogB, { home, env: {} });

  // Active worker in peer catalog B grants write to decisions storage: seen even without --root (agent-launch) or from catalog A (gate/code-review/remark-check).
  const decisionsDir = path.join(home, '.mono', 'decisions');
  atomicJson(path.join(prodB, 'workers.json'), {
    'B-1': {
      issue: 'B-1',
      attempt: 1,
      transport: 'codex-cli',
      worktree: wtB,
      evidenceRoot: evB,
      workerWritableRoots: [wtB, decisionsDir],
    },
  });
  const grantsFromA = workerGrants(prodA, { home });
  const grantsNoRoot = workerGrants(undefined, { home });
  assert.ok(grantsFromA.includes(decisionsDir));
  assert.ok(grantsNoRoot.includes(decisionsDir));
  assert.throws(() => decisionRoots(grantsFromA, { home }), /no overlapping grants/);
  assert.throws(() => decisionRoots(grantsNoRoot, { home }), /no overlapping grants/);

  // Live attempt in workers.json whose dispatch/B-2-a1/pins.json carries /Users/Shared grant.
  // Also plant a retired dispatch/RETIRED-9-a1/pins.json absent from workers.json: must be skipped.
  const retiredIgnored = path.join(prodB, 'dispatch', 'RETIRED-9-a1', 'pins.json');
  atomicJson(retiredIgnored, {
    worktree: wtB,
    evidenceRoot: evB,
    workerWritableRoots: [wtB, '/Users/Shared'],
    modelRoutes: { workerTransport: 'codex-cli' },
  });
  atomicJson(path.join(prodB, 'workers.json'), {
    'B-2': { issue: 'B-2', attempt: 1 },
  });
  const livePinsFile = path.join(prodB, 'dispatch', 'B-2-a1', 'pins.json');
  atomicJson(livePinsFile, {
    worktree: wtB,
    evidenceRoot: evB,
    workerWritableRoots: [wtB, '/Users/Shared'],
    modelRoutes: { workerTransport: 'codex-cli' },
  });
  const pinsBefore = fs.readFileSync(livePinsFile);

  // Refused ALWAYS (even with proposed: []) across both catalog A and no-root calls, naming prod-b/B-2-a1, leaving file byte-for-byte untouched.
  assert.throws(
    () => workerGrants(prodA, { home, platform: 'darwin' }),
    /overlaps private host verification volumes.*attempt prod-b\/B-2-a1/,
  );
  assert.throws(
    () => workerGrants(undefined, { home, platform: 'darwin' }),
    /overlaps private host verification volumes.*attempt prod-b\/B-2-a1/,
  );
  assert.deepEqual(fs.readFileSync(livePinsFile), pinsBefore);

  // Replace live pins with a non-/Users/Shared grant pointing to evA; refused even when proposed is empty, while retired RETIRED-9-a1 stays ignored.
  atomicJson(livePinsFile, {
    worktree: wtB,
    evidenceRoot: evB,
    workerWritableRoots: [wtB, evA],
    modelRoutes: { workerTransport: 'codex-cli' },
  });
  const grantsWithLive = workerGrants(prodA, { home, platform: 'darwin' });
  assert.ok(grantsWithLive.includes(evA));
  assert.throws(() => evidenceStorage(evA, grantsWithLive, 'codex-cli', { home, platform: 'darwin' }), /no overlapping grants/);
});

test('S9 #4: agy-cli implicit grants cover ~/.gemini, ANTIGRAVITY_CLI_HOME, and darwin /private/tmp', t => {
  const dir = makeScratch(t);
  const home = path.join(dir, 'home');
  const agyCustom = path.join(dir, 'agy-home');
  const catalogA = path.join(dir, 'catalog-a');
  const prodA = path.join(catalogA, 'prod-a');
  const wtA = path.join(dir, 'wt-a');
  for (const d of [home, agyCustom, prodA, wtA]) fs.mkdirSync(d, { recursive: true });
  recordProductCatalog(catalogA, { home, env: {} });

  const env = { ANTIGRAVITY_CLI_HOME: agyCustom };
  assert.deepEqual(implicitWorkerGrants('claude-cli', { home, env, platform: 'darwin' }), []);
  assert.deepEqual(implicitWorkerGrants('codex-cli', { home, env, platform: 'darwin' }), ['/private/tmp']);
  assert.deepEqual(implicitWorkerGrants('agy-cli', { home, env, platform: 'darwin' }), [
    '/private/tmp',
    path.join(home, '.gemini'),
    agyCustom,
  ]);
  assert.deepEqual(implicitWorkerGrants('agy-cli', { home, env, platform: 'linux' }), [
    path.join(home, '.gemini'),
    agyCustom,
  ]);

  // Live agy-cli attempt in workers.json + pins.json contributes ~/.gemini and ANTIGRAVITY_CLI_HOME to workerGrants.
  atomicJson(path.join(prodA, 'workers.json'), {
    'AGY-1': { issue: 'AGY-1', attempt: 1 },
  });
  atomicJson(path.join(prodA, 'dispatch', 'AGY-1-a1', 'pins.json'), {
    worktree: wtA,
    workerWritableRoots: [wtA],
    modelRoutes: { workerTransport: 'agy-cli' },
  });
  const grants = workerGrants(prodA, { home, env, platform: 'darwin' });
  assert.ok(grants.includes(path.join(home, '.gemini')));
  assert.ok(grants.includes(agyCustom));
  assert.ok(grants.includes('/private/tmp'));

  // Evidence inside ~/.gemini or ANTIGRAVITY_CLI_HOME is refused.
  assert.throws(
    () => evidenceStorage(path.join(home, '.gemini', 'ev'), [], 'agy-cli', { home, env, platform: 'darwin' }),
    /no overlapping grants/,
  );
  assert.throws(
    () => evidenceStorage(path.join(agyCustom, 'ev'), [], 'agy-cli', { home, env, platform: 'darwin' }),
    /no overlapping grants/,
  );

  // Poisoned ANTIGRAVITY_CLI_HOME pointing at /Users/Shared is refused on proposed agy-cli launch.
  assert.throws(
    () => workerGrants(prodA, { home, env: { ANTIGRAVITY_CLI_HOME: '/Users/Shared' }, proposed: [wtA], transport: 'agy-cli', platform: 'darwin' }),
    /overlaps private host verification volumes/,
  );

  // Scratch + commentsPath work cleanly in isolated decisions directory.
  const scratch = decisionScratch('mono-owner-', grants, { home, platform: 'darwin' });
  const commentsFile = path.join(scratch, 'comments.json');
  fs.writeFileSync(commentsFile, '[]\n');
  assert.equal(commentsPath(commentsFile, '--owner-comments', grants, { ownerCopy: true, home, platform: 'darwin' }), commentsFile);
  assert.throws(() => commentsPath(commentsFile, '--owner-comments', grants, { ownerCopy: false, home, platform: 'darwin' }), /unexpected path/);
  assert.equal(protectedInput(commentsFile, 'comments', grants, false, { platform: 'darwin' }), commentsFile);
});

test('pack-install records product catalogs on install, preserves across rollback, and skips on --check-admission', async t => {
  const tmp = makeScratch(t, 'mono-pack-cat-');
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  const products = path.join(tmp, 'custom-products');
  const root = path.join(products, 'mono');
  const bin = path.join(tmp, 'bin');
  const customState = path.join(tmp, 'custom-state');
  for (const d of [home, repo, root, bin, customState]) fs.mkdirSync(d, { recursive: true });

  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const env = {
    ...clean,
    ...fixtureGitEnv,
    HOME: home,
    MONO_WORKFLOW_STATE_ROOT: customState,
    CLAUDE_CONFIG_DIR: '',
    CODEX_HOME: path.join(home, '.codex'),
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    PACK_FIXTURE: tmp,
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  fs.mkdirSync(path.join(repo, 'skills/ship'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'skills/ship/SKILL.md'), '# Ship\n');
  const releases = {};
  for (const version of ['1.0.0', '1.1.0']) {
    fs.writeFileSync(path.join(repo, 'VERSION'), `${version}\n`);
    git('add', '.'); git('commit', '-qm', version); git('tag', `v${version}`);
    const folder = path.join(tmp, version); fs.mkdirSync(folder);
    const tar = path.join(tmp, `${version}.tar`);
    fs.writeFileSync(tar, execFileSync('git', ['archive', `v${version}`], { cwd: repo, env, maxBuffer: 16 * 1024 * 1024 }));
    execFileSync('tar', ['-xf', tar, '-C', folder]);
    releases[`v${version}`] = { folder, version, sha: git('rev-parse', 'HEAD') };
  }
  atomicJson(path.join(tmp, 'releases.json'), releases);
  atomicJson(path.join(tmp, 'fault.json'), {});
  atomicJson(path.join(root, 'control.json'), { state: 'idle' });
  atomicJson(path.join(root, 'workers.json'), {});
  const config = path.join(tmp, 'product.json');
  atomicJson(config, {});

  const fake = `#!${process.execPath}
const fs=require('fs'),path=require('path');
const tmp=process.env.PACK_FIXTURE,args=process.argv.slice(2),tool=path.basename(process.argv[1]);
const read=p=>JSON.parse(fs.readFileSync(p,'utf8')),write=(p,v)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,JSON.stringify(v))};
const profile=tool==='claude'?process.env.CLAUDE_CONFIG_DIR||path.join(process.env.HOME,'.claude'):process.env.CODEX_HOME;
const releases=read(path.join(tmp,'releases.json')),fault=read(path.join(tmp,'fault.json'));
const installed=()=>{if(tool==='claude')return read(path.join(profile,'plugins/installed_plugins.json')).plugins['mono@mono-marketplace'][0].installPath;const v=/ref = "([^"]+)"/.exec(fs.readFileSync(path.join(profile,'config.toml'),'utf8'))[1];return path.join(profile,'plugins/cache/mono-marketplace/mono',releases[v].version)};
if(args[0]==='-p'&&tool==='claude'){const folder=fault.skill&&installed().endsWith('1.1.0')?'wrong':installed();console.log(JSON.stringify({type:'system',subtype:'init',plugins:[{name:'mono',path:folder,source:'mono@mono-marketplace'}],skills:['mono:ship']}));console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'OK'}));process.exit(0)}
if(args[0]==='exec'){const text=JSON.stringify({skill:'mono:ship',path:fault.skill&&installed().endsWith('1.1.0')?'wrong':path.join(installed(),'skills/ship/SKILL.md')});console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));process.exit(0)}
if(args[0]!=='plugin')process.exit(11);
if(tool==='claude'){
 if(args[1]==='marketplace'&&args[2]==='add'){write(path.join(profile,'settings.json'),{extraKnownMarketplaces:{'mono-marketplace':{source:{source:'github',repo:'darkdepot/mono'}}}});write(path.join(profile,'plugins/known_marketplaces.json'),{'mono-marketplace':{source:{source:'github',repo:'darkdepot/mono'}}});process.exit(0)}
 if(args[1]==='list'){console.log('{}');process.exit(0)}
 if(args[1]==='marketplace')process.exit(0);
 const ref=read(path.join(profile,'settings.json')).extraKnownMarketplaces['mono-marketplace'].source.ref,rel=releases[ref];
 const dest=path.join(profile,'plugins/cache/mono-marketplace/mono',rel.version);
 fs.rmSync(dest,{recursive:true,force:true});fs.cpSync(rel.folder,dest,{recursive:true,verbatimSymlinks:true});
 write(path.join(profile,'plugins/installed_plugins.json'),{version:2,plugins:{'mono@mono-marketplace':[{scope:'user',installPath:dest,version:rel.version,gitCommitSha:rel.sha}]}});process.exit(0);
}
if(args[1]==='marketplace'&&args[2]==='remove'){if(!fs.existsSync(path.join(profile,'config.toml'))){console.error('Error: marketplace \`mono-marketplace\` is not configured or installed');process.exit(1)}fs.unlinkSync(path.join(profile,'config.toml'));process.exit(0)}
if(args[1]==='marketplace'&&args[2]==='add'){const ref=args[args.indexOf('--ref')+1];fs.mkdirSync(profile,{recursive:true});fs.writeFileSync(path.join(profile,'config.toml'),'[marketplaces.mono-marketplace]\\nsource_type = "git"\\nsource = "https://github.com/darkdepot/mono.git"\\nref = "'+ref+'"\\n');process.exit(0)}
if(args[1]==='list'){const m=fs.existsSync(path.join(profile,'config.toml'))&&/ref = "([^"]+)"/.exec(fs.readFileSync(path.join(profile,'config.toml'),'utf8'));const rel=m&&releases[m[1]];const dest=rel&&path.join(profile,'plugins/cache/mono-marketplace/mono',rel.version);let list=dest&&fs.existsSync(dest)?[{pluginId:'mono@mono-marketplace',version:rel.version,enabled:true,source:{source:'local',path:dest}}]:[];const mktIdx=args.indexOf('--marketplace');if(mktIdx!==-1)list=list.filter(r=>r.pluginId.endsWith('@'+args[mktIdx+1]));console.log(JSON.stringify({installed:list}));process.exit(0)}
if(args[1]==='add'){const ref=/ref = "([^"]+)"/.exec(fs.readFileSync(path.join(profile,'config.toml'),'utf8'))[1],rel=releases[ref];const dest=path.join(profile,'plugins/cache/mono-marketplace/mono',rel.version);fs.rmSync(dest,{recursive:true,force:true});fs.cpSync(rel.folder,dest,{recursive:true,verbatimSymlinks:true});write(path.join(dest,'.codex-marketplace-install.json'),{revision:rel.sha,ref_name:ref});console.log(JSON.stringify({plugin:{installPath:dest}}));process.exit(0)}
process.exit(12);`;
  for (const tool of ['claude', 'codex']) {
    const file = path.join(bin, tool);
    fs.writeFileSync(file, fake);
    fs.chmodSync(file, 0o755);
  }
  const host = { processes: () => [], cwdOf: () => tmp, restartWatcher: async () => {} };
  const baseOptions = { root, repo, config, home, env, productsRoot: products, tag: 'v1.0.0' };
  const catFile = productCatalogsFile(home, env);
  assert.equal(catFile, path.join(customState, 'product-catalogs.json'));

  // --check-admission does NOT create product-catalogs.json.
  const admitted = await installPack({ ...baseOptions, checkAdmission: true }, host);
  assert.equal(admitted.outcome, 'admitted', admitted.reason);
  assert.equal(fs.existsSync(catFile), false);

  // First real install creates product-catalogs.json with default state, home, and install catalogs.
  const installed = await installPack(baseOptions, host);
  assert.equal(installed.outcome, 'installed', installed.reason);
  assert.equal(fs.existsSync(catFile), true);
  assert.deepEqual(readProductCatalogs([], { home, env }).catalogs, [
    path.join(customState, 'orchestrator'),
    path.join(home, '.mono', 'orchestrator'),
    products,
  ]);

  // Rollback on v1.1.0 fresh-session failure preserves product-catalogs.json intact.
  atomicJson(path.join(tmp, 'fault.json'), { skill: true });
  const rolledBack = await installPack({ ...baseOptions, tag: 'v1.1.0', skipFresh: false }, host);
  assert.equal(rolledBack.outcome, 'rolled-back', rolledBack.reason);
  assert.deepEqual(readProductCatalogs([], { home, env }).catalogs, [
    path.join(customState, 'orchestrator'),
    path.join(home, '.mono', 'orchestrator'),
    products,
  ]);

  // Round-1 regression #2: live attempt granting write to ~/.mono refuses install before writing product-catalogs.json.
  const homePoison = path.join(tmp, 'home-poison');
  const productsPoison = path.join(tmp, 'products-poison');
  const rootPoison = path.join(productsPoison, 'mono');
  fs.mkdirSync(homePoison, { recursive: true });
  fs.mkdirSync(rootPoison, { recursive: true });
  atomicJson(path.join(rootPoison, 'control.json'), { state: 'idle' });
  atomicJson(path.join(rootPoison, 'workers.json'), {
    'POISON-1': { issue: 'POISON-1', attempt: 1 },
  });
  atomicJson(path.join(rootPoison, 'dispatch', 'POISON-1-a1', 'pins.json'), {
    worktree: path.join(tmp, 'wt-poison'),
    workerWritableRoots: [path.join(homePoison, '.mono')],
  });
  const poisonRes = await installPack({
    ...baseOptions,
    home: homePoison,
    env: { ...env, HOME: homePoison, CODEX_HOME: path.join(homePoison, '.codex'), MONO_WORKFLOW_STATE_ROOT: '' },
    productsRoot: productsPoison,
    root: rootPoison,
    tag: 'v1.0.0',
  }, host);
  assert.equal(poisonRes.outcome, 'stopped');
  assert.match(poisonRes.reason, /product catalogs must be outside/);
  assert.equal(fs.existsSync(productCatalogsFile(homePoison)), false);

  // Round-1 regressions #3 and #4: installAntigravity rejects foreign --products-root and skips catalog write on --check-admission.
  const agyHome = path.join(tmp, 'agy-home');
  const agyProducts = path.join(tmp, 'agy-products');
  const agyForeign = path.join(tmp, 'agy-foreign');
  const agyRoot = path.join(agyProducts, 'mono');
  for (const d of [agyHome, agyRoot, agyForeign]) fs.mkdirSync(d, { recursive: true });
  const agyBin = path.join(bin, 'agy');
  fs.writeFileSync(agyBin, `#!${process.execPath}
const fs=require('fs'),path=require('path'),args=process.argv.slice(2);
const home=process.env.HOME,pluginDir=path.join(home,'.gemini/config/plugins/mono');
if(args[0]==='login'&&args[1]==='--status'){console.log('signed in');process.exit(0)}
if(args[0]==='plugin'&&args[1]==='list'){
  const list=fs.existsSync(pluginDir)?[{name:'mono',version:fs.readFileSync(path.join(pluginDir,'VERSION'),'utf8').trim(),enabled:true,path:pluginDir}]:[];
  console.log(JSON.stringify(list));process.exit(0);
}
if(args[0]==='plugin'&&args[1]==='install'){
  fs.rmSync(pluginDir,{recursive:true,force:true});fs.mkdirSync(path.dirname(pluginDir),{recursive:true});
  fs.cpSync(args[2],pluginDir,{recursive:true,verbatimSymlinks:true});process.exit(0);
}
if(args[0]==='-p'){console.log(JSON.stringify({status:'SUCCESS',structured_output:{skill:'ship',path:path.join(pluginDir,'skills/ship/SKILL.md')}}));process.exit(0)}
process.exit(15);`);
  fs.chmodSync(agyBin, 0o755);
  const agyEnvOpts = { ...env, HOME: agyHome, MONO_WORKFLOW_STATE_ROOT: '' };

  const foreignRes = await installAntigravity({ root: agyRoot, repo, tag: 'v1.0.0', home: agyHome, env: agyEnvOpts, productsRoot: agyForeign }, host);
  assert.equal(foreignRes.outcome, 'stopped');
  assert.match(foreignRes.reason, /--root must be a product under --products-root/);
  assert.equal(fs.existsSync(productCatalogsFile(agyHome)), false);

  const admitRes = await installAntigravity({ root: agyRoot, repo, tag: 'v1.0.0', home: agyHome, env: agyEnvOpts, checkAdmission: true }, host);
  assert.equal(admitRes.outcome, 'admitted', admitRes.reason);
  assert.equal(fs.existsSync(productCatalogsFile(agyHome)), false);

  const agyInstall = await installAntigravity({ root: agyRoot, repo, tag: 'v1.0.0', home: agyHome, env: agyEnvOpts, productsRoot: agyProducts }, host);
  assert.equal(agyInstall.outcome, 'installed', agyInstall.reason);
  assert.deepEqual(readProductCatalogs([], { home: agyHome }).catalogs, [
    path.join(agyHome, '.mono', 'orchestrator'),
    agyProducts,
  ]);
});

test('verify-pack-state verify-tree validates release contents for plain/claude/codex/agy/git and refuses tampering', t => {
  const tmp = makeScratch(t, 'mono-vtree-');
  const repo = path.join(tmp, 'repo');
  const pack = path.join(tmp, 'pack');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(pack, { recursive: true });
  const env = {
    ...process.env,
    ...fixtureGitEnv,
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'VERSION'), '1.2.3\n');
  fs.writeFileSync(path.join(repo, 'scripts/run.mjs'), 'console.log("ok");\n');
  fs.chmodSync(path.join(repo, 'scripts/run.mjs'), 0o755);
  fs.symlinkSync('VERSION', path.join(repo, 'version-link'));
  git('add', '.'); git('commit', '-qm', 'v1.2.3'); git('tag', 'v1.2.3');
  const sha = git('rev-parse', 'HEAD');

  const tar = path.join(tmp, 'v1.2.3.tar');
  fs.writeFileSync(tar, execFileSync('git', ['archive', 'v1.2.3'], { cwd: repo, env, maxBuffer: 16 * 1024 * 1024 }));
  execFileSync('tar', ['-xf', tar, '-C', pack]);

  const verified = verifyPackTree({ packRoot: pack, repo, tag: 'v1.2.3', env });
  assert.equal(verified.tag, 'v1.2.3');
  assert.equal(verified.version, '1.2.3');
  assert.equal(verified.sha, sha);

  // CLI smoke check.
  const cli = spawnSync(process.execPath, [
    path.resolve('scripts/verify-pack-state.mjs'),
    'verify-tree', '--pack-root', pack, '--repo', repo, '--tag', 'v1.2.3',
  ], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, new RegExp(`pack-state: tree verified \\(v1\\.2\\.3 ${sha}\\)`));

  // Allowed installer metadata per kind passes only for its own kind.
  const agyMeta = path.join(pack, '.mono-agy-install.json');
  fs.writeFileSync(agyMeta, '{}\n');
  assert.throws(() => verifyPackTree({ packRoot: pack, repo, tag: 'v1.2.3', kind: 'plain', env }), /type\/mode or extra object/);
  assert.doesNotThrow(() => verifyPackTree({ packRoot: pack, repo, tag: 'v1.2.3', kind: 'agy', env }));
  fs.unlinkSync(agyMeta);

  // Modified content refused.
  fs.writeFileSync(path.join(pack, 'scripts/run.mjs'), 'console.log("tampered");\n');
  assert.throws(() => verifyPackTree({ packRoot: pack, repo, tag: 'v1.2.3', env }), /content differs/);
  fs.writeFileSync(path.join(pack, 'scripts/run.mjs'), 'console.log("ok");\n');

  // Modified symlink target refused.
  fs.unlinkSync(path.join(pack, 'version-link'));
  fs.symlinkSync('OTHER', path.join(pack, 'version-link'));
  assert.throws(() => verifyPackTree({ packRoot: pack, repo, tag: 'v1.2.3', env }), /content differs/);
  fs.unlinkSync(path.join(pack, 'version-link'));
  fs.symlinkSync('VERSION', path.join(pack, 'version-link'));

  // Missing file refused.
  fs.unlinkSync(path.join(pack, 'VERSION'));
  assert.throws(() => verifyPackTree({ packRoot: pack, repo, tag: 'v1.2.3', env }), /VERSION: missing/);
  fs.writeFileSync(path.join(pack, 'VERSION'), '1.2.3\n');

  // Symlinked pack root refused.
  const linkPack = path.join(tmp, 'pack-link');
  fs.symlinkSync(pack, linkPack);
  assert.throws(() => verifyPackTree({ packRoot: linkPack, repo, tag: 'v1.2.3', env }), /must be a real directory/);

  // Invalid kind refused.
  assert.throws(() => verifyPackTree({ packRoot: pack, repo, tag: 'v1.2.3', kind: 'bogus', env }), /invalid --kind/);

  // Round-1 regression #1: --repo pointing to an empty subdirectory of the git repo must be refused (never verify an empty pack).
  const emptySub = path.join(repo, 'empty-sub');
  const emptyPack = path.join(tmp, 'empty-pack');
  fs.mkdirSync(emptySub);
  fs.mkdirSync(emptyPack);
  assert.throws(
    () => verifyPackTree({ packRoot: emptyPack, repo: emptySub, tag: 'v1.2.3', env }),
    /must be the repository root/,
  );
  assert.throws(
    () => verifyPackTree({ packRoot: pack, repo: path.join(repo, 'scripts'), tag: 'v1.2.3', env }),
    /must be the repository root/,
  );
});

test('createGrantIndex and validateEvidenceGrants match pairwise pathsOverlap and isSameOrAncestorPath across edge cases', t => {
  const dir = makeScratch(t, 'mono-idx-');
  const existingDir = path.join(dir, 'existing');
  const existingSub = path.join(existingDir, 'sub');
  const existingFile = path.join(existingSub, 'file.txt');
  const siblingDir = path.join(dir, 'existing-sibling');
  const hardlinkTarget = path.join(siblingDir, 'hardlink.txt');
  const symlinkToSub = path.join(siblingDir, 'sym-sub');
  const danglingLink = path.join(siblingDir, 'dangling');
  fs.mkdirSync(existingSub, { recursive: true });
  fs.mkdirSync(siblingDir, { recursive: true });
  fs.writeFileSync(existingFile, 'hello\n');
  fs.linkSync(existingFile, hardlinkTarget);
  fs.symlinkSync(existingSub, symlinkToSub);
  fs.symlinkSync(path.join(dir, 'nowhere', 'leaf'), danglingLink);

  const missingA = path.join(existingDir, 'missing-a');
  const missingAB = path.join(missingA, 'b');
  const missingAC = path.join(missingA, 'c');
  const missingUpper = path.join(existingDir, 'MISSING-A', 'B');
  const nfcPath = path.join(existingDir, 'caf\u00e9', 'leaf');
  const nfdPath = path.join(existingDir, 'cafe\u0301', 'leaf');

  const candidates = [
    dir,
    existingDir,
    existingSub,
    existingFile,
    siblingDir,
    hardlinkTarget,
    symlinkToSub,
    path.join(symlinkToSub, 'file.txt'),
    danglingLink,
    path.join(danglingLink, 'nested'),
    missingA,
    missingAB,
    missingAC,
    missingUpper,
    nfcPath,
    nfdPath,
    '/Users/Shared',
    '/System/Volumes/Data/Users/Shared',
    '/System/Volumes/Data/Users/Shared/project',
    '/System',
    '/System/Volumes/Data',
  ];

  const grantSets = [
    [],
    [existingSub],
    [existingFile],
    [hardlinkTarget],
    [missingA],
    [missingAB],
    [danglingLink],
    [nfcPath],
    ['/Users/Shared'],
    ['/System/Volumes/Data'],
    ['/'],
    [existingSub, missingAB, hardlinkTarget, danglingLink, '/Users/Shared/other'],
  ];

  for (const platform of ['darwin', 'linux']) {
    for (const grants of grantSets) {
      const index = createGrantIndex(grants, { platform });
      for (const target of candidates) {
        const expectedAncestor = grants.some(g => isSameOrAncestorPath(g, target, platform));
        const expectedOverlap = grants.some(g => pathsOverlap(target, g, platform));
        assert.equal(
          index.hasAncestorGrant(target),
          expectedAncestor,
          `hasAncestorGrant mismatch platform=${platform} target=${target} grants=${JSON.stringify(grants)}`,
        );
        assert.equal(
          index.hasOverlap(target),
          expectedOverlap,
          `hasOverlap mismatch platform=${platform} target=${target} grants=${JSON.stringify(grants)}`,
        );
        if (expectedOverlap) {
          assert.throws(() => validateEvidenceGrants(target, grants, 'testTarget', { platform }), /no overlapping grants/);
          assert.throws(() => index.validateTarget(target, 'testTarget'), /no overlapping grants/);
        } else {
          assert.equal(validateEvidenceGrants(target, grants, 'testTarget', { platform }), resolvedLocation(target));
          assert.equal(index.validateTarget(target, 'testTarget'), resolvedLocation(target));
        }
      }
    }
  }

  // Non-absolute grant error order matches original validateEvidenceGrants (rejects invalid grant before overlap).
  assert.throws(
    () => validateEvidenceGrants(existingFile, [existingDir, 'relative/grant'], 'testTarget'),
    /absolute evidence\/root\/worktree paths required/,
  );
  assert.throws(
    () => createGrantIndex([existingDir, 'relative/grant']),
    /absolute evidence\/root\/worktree paths required/,
  );
});

test('MONO-1127: workerGrants skips grants from 2000 retired pins.json while protecting existing evidenceRoot and enforcing all verdicts on live attempts', t => {
  const dir = makeScratch(t, 'mono-2k-');
  const home = path.join(dir, 'home');
  const catalog = path.join(dir, 'catalog');
  const products = ['prod-a', 'prod-b', 'prod-c'].map(name => path.join(catalog, name));
  const evDirs = ['prod-a', 'prod-b', 'prod-c'].map(name => path.join(dir, 'evidence', name));
  const wtRoot = path.join(dir, 'worktrees');
  const gitCommon = path.join(dir, 'repo.git');
  const agyHome = path.join(dir, 'agy-home');
  for (const d of [home, wtRoot, gitCommon, agyHome, ...products, ...evDirs]) fs.mkdirSync(d, { recursive: true });
  for (const prod of products) {
    fs.mkdirSync(path.join(prod, 'dispatch'), { recursive: true });
    atomicJson(path.join(prod, 'workers.json'), {});
  }

  const totalRetired = 2000;
  const transports = ['codex-cli', 'claude-cli', 'agy-cli'];
  for (let i = 1; i <= totalRetired; i++) {
    const pIdx = i % products.length;
    const prod = products[pIdx];
    const ev = evDirs[pIdx];
    const wt = path.join(wtRoot, `HIST-${i}`);
    const wtGit = path.join(gitCommon, 'worktrees', `HIST-${i}`);
    const attemptDir = path.join(prod, 'dispatch', `HIST-${i}-a1`);
    fs.mkdirSync(attemptDir, { recursive: true });
    fs.writeFileSync(path.join(attemptDir, 'pins.json'), JSON.stringify({
      worktree: wt,
      evidenceRoot: ev,
      workerWritableRoots: [path.join(prod, 'reports'), wt, wtGit, gitCommon],
      modelRoutes: { workerTransport: transports[i % transports.length] },
    }));
  }

  // Register 3 live attempts (one per product, covering codex-cli, claude-cli, agy-cli).
  const livePinsFiles = [];
  const liveWorktrees = [];
  for (let i = 0; i < products.length; i++) {
    const prod = products[i];
    const ev = evDirs[i];
    const issue = `LIVE-${i + 1}`;
    const wt = path.join(wtRoot, issue);
    const wtGit = path.join(gitCommon, 'worktrees', issue);
    const pinsFile = path.join(prod, 'dispatch', `${issue}-a1`, 'pins.json');
    fs.mkdirSync(path.dirname(pinsFile), { recursive: true });
    fs.writeFileSync(pinsFile, JSON.stringify({
      worktree: wt,
      evidenceRoot: ev,
      workerWritableRoots: [path.join(prod, 'reports'), wt, wtGit, gitCommon],
      modelRoutes: { workerTransport: transports[i] },
    }));
    atomicJson(path.join(prod, 'workers.json'), {
      [issue]: {
        issue,
        attempt: 1,
        transport: transports[i],
        worktree: wt,
        evidenceRoot: ev,
        workerWritableRoots: [path.join(prod, 'reports'), wt, wtGit, gitCommon],
        pins: { file: pinsFile, digest: 'fixture' },
      },
    });
    livePinsFiles.push(pinsFile);
    liveWorktrees.push(wt);
  }

  const env = { ANTIGRAVITY_CLI_HOME: agyHome };
  const isRetiredPins = file => typeof file === 'string' && /\/HIST-\d+-a1\/pins\.json$/.test(file);
  const isRetiredPath = file => typeof file === 'string' && /\/HIST-\d+(?:-a1)?(?:\/|$)/.test(file);
  const origRead = fs.readFileSync;
  let retiredReads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (isRetiredPins(file)) retiredReads++;
    return origRead.call(fs, file, ...rest);
  });
  let retiredPathChecks = 0;
  for (const method of ['lstatSync', 'statSync', 'realpathSync']) {
    const orig = fs[method];
    t.mock.method(fs, method, (file, ...rest) => {
      if (isRetiredPath(file)) retiredPathChecks++;
      return orig.call(fs, file, ...rest);
    });
  }

  const recorded = recordProductCatalog(catalog, { home, env, platform: 'darwin' });
  assert.ok(recorded.catalogs.includes(catalog));
  assert.equal(retiredReads, 0, 'recordProductCatalog must not read retired dispatch/*/pins.json');
  assert.equal(retiredPathChecks, 0, 'recordProductCatalog must not stat or resolve retired dispatch or worktree paths');

  const grants = workerGrants(products[0], { home, env, platform: 'darwin' });
  assert.equal(retiredReads, totalRetired, 'workerGrants must read each retired pins.json at most once (for evidenceRoot only)');
  assert.equal(retiredPathChecks, 0, 'workerGrants must not validate retired pins.json or retired worktree paths');

  // Live grants and implicit grants are preserved; retired worktrees are not included.
  const grantSet = new Set(grants);
  for (const wt of liveWorktrees) assert.ok(grantSet.has(wt), `missing live worktree grant ${wt}`);
  assert.deepEqual([...grantSet].filter(isRetiredPath), [], 'retired worktrees must not bloat grant set');
  for (const prod of products) assert.ok(grantSet.has(path.join(prod, 'reports')));
  assert.ok(grantSet.has(gitCommon));
  assert.ok(grantSet.has('/private/tmp'));
  assert.ok(grantSet.has(path.join(home, '.gemini')));
  assert.ok(grantSet.has(agyHome));

  decisionRoots(grants, { home, platform: 'darwin' });
  evidenceStorage(evDirs[0], grants, 'codex-cli', { home, env, platform: 'darwin' });

  // Poison 1: live attempt in prod-b grants /Users/Shared -> refusal naming attempt.
  const pinLiveB = livePinsFiles[1];
  const origLiveB = fs.readFileSync(pinLiveB, 'utf8');
  const parsedLiveB = JSON.parse(origLiveB);
  fs.writeFileSync(pinLiveB, JSON.stringify({ ...parsedLiveB, workerWritableRoots: [...parsedLiveB.workerWritableRoots, '/Users/Shared'] }));
  assert.throws(
    () => workerGrants(products[0], { home, env, platform: 'darwin' }),
    /overlaps private host verification volumes.*attempt prod-b\/LIVE-2-a1/,
  );
  fs.writeFileSync(pinLiveB, origLiveB);

  // Poison 2: live attempt grants another product's dispatch directory -> refusal.
  const pinLiveC = livePinsFiles[2];
  const origLiveC = fs.readFileSync(pinLiveC, 'utf8');
  const parsedLiveC = JSON.parse(origLiveC);
  fs.writeFileSync(pinLiveC, JSON.stringify({ ...parsedLiveC, workerWritableRoots: [...parsedLiveC.workerWritableRoots, path.join(products[0], 'dispatch')] }));
  assert.throws(
    () => workerGrants(products[0], { home, env, platform: 'darwin' }),
    /dispatch directory must be outside/,
  );
  fs.writeFileSync(pinLiveC, origLiveC);

  // Poison 3: live attempt grants another product's evidenceRoot -> refusal.
  fs.writeFileSync(pinLiveC, JSON.stringify({ ...parsedLiveC, workerWritableRoots: [...parsedLiveC.workerWritableRoots, evDirs[0]] }));
  assert.throws(
    () => workerGrants(products[0], { home, env, platform: 'darwin' }),
    /evidenceRoot must be outside/,
  );
  fs.writeFileSync(pinLiveC, origLiveC);

  // Poison 4: proposed grant overlapping catalog or product-catalogs.json (including /System/Volumes/Data spelling).
  assert.throws(
    () => workerGrants(products[0], { home, env, platform: 'darwin', proposed: [catalog] }),
    /product catalog overlaps worker write grant/,
  );
  assert.throws(
    () => workerGrants(products[0], { home, env, platform: 'darwin', proposed: ['/System/Volumes/Data' + path.join(home, '.mono')] }),
    /product catalogs must be outside/,
  );

  // Clean again once poisons are restored.
  assert.equal(workerGrants(products[0], { home, env, platform: 'darwin' }).length, grants.length);
});

test('MONO-1127: retired attempt after retire --mode retry still protects existing evidenceRoot across products', t => {
  const dir = makeScratch(t, 'mono-retire-ev-');
  const home = path.join(dir, 'home');
  const catalogA = path.join(dir, 'catalog-a');
  const catalogB = path.join(dir, 'catalog-b');
  const prodA = path.join(catalogA, 'prod-a');
  const prodB = path.join(catalogB, 'prod-b');
  const evParent = path.join(dir, 'evidence-parent');
  const evA = path.join(evParent, 'prod-a');
  const wtA = path.join(dir, 'wt-a');
  for (const d of [home, prodA, prodB, path.join(prodA, 'reports'), path.join(evA, 'history'), wtA]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(path.join(evA, 'history', 'receipt.json'), '{"ok":true}\n');
  recordProductCatalog(catalogA, { home, env: {} });
  recordProductCatalog(catalogB, { home, env: {} });

  const pinsFile = path.join(prodA, 'dispatch', 'A-1-a1', 'pins.json');
  atomicJson(pinsFile, {
    worktree: wtA,
    evidenceRoot: evA,
    workerWritableRoots: [path.join(prodA, 'reports'), wtA],
    modelRoutes: { workerTransport: 'codex-cli' },
  });
  atomicJson(path.join(prodA, 'workers.json'), {
    'A-1': {
      issue: 'A-1',
      attempt: 1,
      stage: 'mono-deliver',
      transport: 'codex-cli',
      worktree: wtA,
      evidenceRoot: evA,
      workerWritableRoots: [path.join(prodA, 'reports'), wtA],
      pins: { file: pinsFile, digest: 'fixture' },
    },
  });

  const retired = spawnSync(
    process.execPath,
    [path.resolve('scripts/orchestrator/retire.mjs'), '--root', prodA, '--issue', 'A-1', '--attempt', '1', '--mode', 'retry'],
    { encoding: 'utf8', env: { ...process.env, HOME: home, MONO_HOST: 'cli', MONO_HOUSEKEEP_BACKGROUND: '0' }, timeout: 15000 },
  );
  assert.equal(retired.status, 0, retired.stdout + retired.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(prodA, 'workers.json'), 'utf8'))['A-1'], undefined);
  assert.equal(fs.existsSync(pinsFile), true);

  // Even after removing the retired worktree, another product cannot get write access to evA's parent.
  fs.rmSync(wtA, { recursive: true, force: true });
  assert.throws(
    () => workerGrants(prodB, { home, env: {}, proposed: [evParent], transport: 'codex-cli', platform: 'darwin' }),
    /evidenceRoot must be outside/,
  );
  // Retired attempt's grants stay excluded from active grants.
  assert.equal(workerGrants(prodB, { home, env: {}, platform: 'darwin' }).includes(wtA), false);

  // Once evidenceRoot itself is removed from disk, nothing remains to protect.
  fs.rmSync(evA, { recursive: true, force: true });
  assert.doesNotThrow(
    () => workerGrants(prodB, { home, env: {}, proposed: [evParent], transport: 'codex-cli', platform: 'darwin' }),
  );
});

test('MONO-1127: unregistered pins.json before workers.json registration still protects existing evidenceRoot', t => {
  const dir = makeScratch(t, 'mono-prereg-ev-');
  const home = path.join(dir, 'home');
  const catalogA = path.join(dir, 'catalog-a');
  const catalogB = path.join(dir, 'catalog-b');
  const prodA = path.join(catalogA, 'prod-a');
  const prodB = path.join(catalogB, 'prod-b');
  const evParent = path.join(dir, 'evidence-parent');
  const evPre = path.join(evParent, 'prod-a-pre');
  const wtPre = path.join(dir, 'wt-pre');
  for (const d of [home, prodA, prodB, path.join(prodA, 'dispatch'), evPre, wtPre]) {
    fs.mkdirSync(d, { recursive: true });
  }
  recordProductCatalog(catalogA, { home, env: {} });
  recordProductCatalog(catalogB, { home, env: {} });

  const stampBefore = localGrantStamp(prodA, { home });
  // Simulate the dispatch -> register window: pins.json and evidenceRoot exist, workers.json does not.
  atomicJson(path.join(prodA, 'dispatch', 'PRE-1-a1', 'pins.json'), {
    worktree: wtPre,
    evidenceRoot: evPre,
    workerWritableRoots: [path.join(prodA, 'reports'), wtPre],
    modelRoutes: { workerTransport: 'codex-cli' },
  });
  assert.equal(fs.existsSync(path.join(prodA, 'workers.json')), false);

  assert.throws(
    () => workerGrants(prodB, { home, env: {}, proposed: [evParent], transport: 'codex-cli', platform: 'darwin' }),
    /evidenceRoot must be outside/,
  );
  // Creating a pre-registration attempt dir under dispatch/ also invalidates localGrantStamp.
  assert.notEqual(localGrantStamp(prodA, { home }), stampBefore);
  // Unregistered pins still do not leak their worktree into active grants.
  assert.equal(workerGrants(prodB, { home, env: {}, platform: 'darwin' }).includes(wtPre), false);
});

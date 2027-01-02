import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monoHomeSource } from './mono-home.mjs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { atomicJson, digest, readJson, verificationEnvironment } from './runtime.mjs';
import { bindingFilePath, bindingKey, normalizeHostName, resolveOrBindPackRoot } from './pack-releases.mjs';
import { AGY_INSTALL_METADATA, agyTreeDigest } from './pack-catalog.mjs';
import { readReleaseTree, verifyTree } from './pack-tree.mjs';
import { parsePackCliArgs, refreshInstalledEntrypoints, shouldSkipFreshCalls } from './pack-install.mjs';
import {
  AGY_CONVERSATION_ENV,
  BOUND_PACK_ENV,
  CLAUDE_SESSION_ENV,
  HOST_ENTRY_VERSION,
  agyEntryDir,
  agyEntryResolverPath,
  agyLegacyPluginDir,
  claudeEntryDir,
  claudeEntryResolverPath,
  currentPointerPath,
  discoverClaudeProfiles,
  entryFileDigests,
  inspectClaudeProfileScopes,
  installAgyStableEntry,
  installClaudeStableEntry,
  isAgyProcess,
  releasesRootDir,
  resolveHostSkill,
  resolveHostTaskPack,
  verifySideBySideHosts,
} from './host-entry.mjs';

const HOST_ENTRY_CLI = fileURLToPath(new URL('./host-entry.mjs', import.meta.url));
const HOST_ENTRY_CORE = fileURLToPath(new URL('./host-entry-core.mjs', import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(HOST_ENTRY_CLI), '..');

function makeIsolatedHostFixture(t, prefix = 'mono-host-entry-') {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const claudeMain = path.join(home, '.claude');
  const claudeDepot = path.join(home, '.claude-second');
  const projectA = path.join(home, 'Projects/AppA');
  const projectB = path.join(home, 'Projects/AppB');
  for (const d of [home, claudeMain, claudeDepot, projectA, projectB]) fs.mkdirSync(d, { recursive: true });

  const makeRelease = (version, commit) => {
    const dir = path.join(home, '.mono/releases', commit);
    fs.mkdirSync(path.join(dir, 'skills/ship'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'VERSION'), `${version}\n`);
    fs.writeFileSync(path.join(dir, 'skills/ship/SKILL.md'), `# ship v${version}\n`);
    return { version, commit, packRoot: dir };
  };
  const r11 = makeRelease('1.1.0', '1'.repeat(40));
  const r12 = makeRelease('1.2.0', '2'.repeat(40));

  const seedClaude = (profileDir, withProjectScope) => {
    const cache11 = path.join(profileDir, 'plugins/cache/mono-marketplace/mono/1.1.0');
    fs.mkdirSync(path.join(cache11, 'skills/ship'), { recursive: true });
    fs.writeFileSync(path.join(cache11, 'VERSION'), '1.1.0\n');
    fs.writeFileSync(path.join(cache11, 'skills/ship/SKILL.md'), '# legacy claude v1.1.0\n');
    const settings = { extraKnownMarketplaces: { 'mono-marketplace': { source: { source: 'github', repo: 'darkdepot/mono', ref: 'v1.1.0' }, autoUpdate: false } } };
    atomicJson(path.join(profileDir, 'settings.json'), settings);
    atomicJson(path.join(profileDir, 'plugins/known_marketplaces.json'), { 'mono-marketplace': settings.extraKnownMarketplaces['mono-marketplace'] });
    const entries = [{ version: '1.1.0', gitCommitSha: r11.commit, installPath: cache11, scope: 'user' }];
    if (withProjectScope) {
      entries.push({ version: '1.1.0', gitCommitSha: r11.commit, installPath: cache11, scope: 'project', projectPath: projectA });
    }
    atomicJson(path.join(profileDir, 'plugins/installed_plugins.json'), { plugins: { 'mono@mono-marketplace': entries } });
    return cache11;
  };
  const mainCache = seedClaude(claudeMain, true);
  const depotCache = seedClaude(claudeDepot, true);

  const agyLegacy = agyLegacyPluginDir(home);
  fs.mkdirSync(path.join(agyLegacy, 'skills/ship'), { recursive: true });
  fs.writeFileSync(path.join(agyLegacy, 'VERSION'), '1.1.0\n');
  fs.writeFileSync(path.join(agyLegacy, 'skills/ship/SKILL.md'), '# legacy agy v1.1.0\n');
  const legacyDigest = agyTreeDigest(agyLegacy);
  atomicJson(path.join(agyLegacy, AGY_INSTALL_METADATA), {
    source: 'darkdepot/mono', tag: 'v1.1.0', version: '1.1.0', revision: r11.commit, digest: legacyDigest,
  });

  const switchPointer = (rel, operationSequence) => {
    atomicJson(currentPointerPath(home), {
      schema: 1, operationSequence, version: rel.version, tag: `v${rel.version}`,
      commit: rel.commit, packRoot: rel.packRoot, updatedAt: new Date().toISOString(),
    });
  };
  return { tmp, home, claudeMain, claudeDepot, projectA, projectB, mainCache, depotCache, agyLegacy, r11, r12, switchPointer };
}

test('MONO-1089 PR3: both Claude profiles preserve user & project scopes, generate resolver from shared core, and resolve side-by-side without plugin overwrite or fresh calls', t => {
  const f = makeIsolatedHostFixture(t, 'mono-claude-entry-');
  f.switchPointer(f.r11, 1);

  const discovered = discoverClaudeProfiles(f.home, [], {});
  assert.deepEqual(discovered, [f.claudeMain, f.claudeDepot].sort());

  const beforeMainReg = fs.readFileSync(path.join(f.claudeMain, 'plugins/installed_plugins.json'), 'utf8');
  const beforeDepotReg = fs.readFileSync(path.join(f.claudeDepot, 'plugins/installed_plugins.json'), 'utf8');
  const coreSource = fs.readFileSync(HOST_ENTRY_CORE, 'utf8').trimEnd()
    .replace("import { monoHome } from './mono-home.mjs';", monoHomeSource);

  for (const profileDir of discovered) {
    const inst = installClaudeStableEntry({ home: f.home, profileDir });
    assert.equal(inst.outcome, 'installed');
    assert.equal(inst.entryVersion, HOST_ENTRY_VERSION);
    assert.equal(inst.resolverScript, claudeEntryResolverPath(profileDir));
    assert.equal(inst.scopes.userScopes.length, 1);
    assert.equal(inst.scopes.projectScopes.length, 1);
    assert.equal(installClaudeStableEntry({ home: f.home, profileDir }).outcome, 'unchanged');

    // Cheap (a): Installed SKILL.md / entry.json embed NO worktree path, and resolve.mjs is generated verbatim from host-entry-core.mjs!
    const skillMd = fs.readFileSync(path.join(claudeEntryDir(profileDir), 'SKILL.md'), 'utf8');
    const meta = readJson(path.join(claudeEntryDir(profileDir), 'entry.json'));
    const generatedResolver = fs.readFileSync(claudeEntryResolverPath(profileDir), 'utf8');
    assert.equal(skillMd.includes(REPO_ROOT), false);
    assert.equal(meta.resolverScript.includes(REPO_ROOT), false);
    assert.doesNotMatch(generatedResolver, /from '\.\.?\//, 'an installed resolver has no neighbours to import');
    assert.equal(generatedResolver.includes(coreSource), true, 'resolve.mjs must be generated from shared host-entry-core.mjs');
  }

  // Deleting resolve.mjs causes verify to report not installed and install to repair it automatically.
  fs.rmSync(claudeEntryResolverPath(f.claudeMain));
  assert.equal(verifySideBySideHosts({ home: f.home, includeAgy: false, env: {} }).ok, false);
  assert.equal(installClaudeStableEntry({ home: f.home, env: { CLAUDE_CONFIG_DIR: f.claudeMain } }).outcome, 'updated');
  assert.equal(verifySideBySideHosts({ home: f.home, includeAgy: false, env: {} }).ok, true);

  assert.equal(fs.readFileSync(path.join(f.claudeMain, 'plugins/installed_plugins.json'), 'utf8'), beforeMainReg);
  assert.equal(fs.readFileSync(path.join(f.claudeDepot, 'plugins/installed_plugins.json'), 'utf8'), beforeDepotReg);
  assert.equal(inspectClaudeProfileScopes(f.claudeMain).projectScopes[0].projectPath, f.projectA);

  // Start tasks in BOTH profiles on v1.1.0 + child with MONO_BOUND_PACK_ROOT + CLAUDE_SESSION_ID fallback.
  const mainRun1 = resolveHostSkill({ host: 'claude', home: f.home, profile: f.claudeMain, product: 'Mono', sessionId: 'main-s1', skill: 'ship' });
  const depotRun1 = resolveHostSkill({ host: 'claude', home: f.home, profile: f.claudeDepot, product: 'Mono', env: { [CLAUDE_SESSION_ENV]: 'depot-env-s1' }, skill: 'ship' });
  const child1 = resolveHostSkill({ host: 'claude', home: f.home, profile: f.claudeDepot, product: 'Mono', sessionId: 'depot-child-1', env: { [BOUND_PACK_ENV]: f.r11.packRoot }, skill: 'ship' });
  assert.equal(mainRun1.version, '1.1.0');
  assert.equal(depotRun1.version, '1.1.0');
  assert.equal(child1.version, '1.1.0');

  f.switchPointer(f.r12, 2);

  assert.equal(resolveHostSkill({ host: 'claude', home: f.home, profile: f.claudeMain, product: 'Mono', sessionId: 'main-s1', skill: 'ship' }).version, '1.1.0');
  assert.equal(resolveHostSkill({ host: 'claude', home: f.home, profile: f.claudeDepot, product: 'Mono', env: { [CLAUDE_SESSION_ENV]: 'depot-env-s1' }, skill: 'ship' }).version, '1.1.0');
  assert.equal(resolveHostSkill({ host: 'claude', home: f.home, profile: f.claudeDepot, product: 'Mono', sessionId: 'depot-child-1', env: {}, skill: 'ship' }).version, '1.1.0');
  assert.equal(resolveHostSkill({ host: 'claude', home: f.home, profile: f.claudeMain, product: 'Mono', sessionId: 'main-s2', skill: 'ship' }).version, '1.2.0');
  assert.equal(resolveHostSkill({ host: 'claude', home: f.home, profile: f.claudeDepot, product: 'Mono', sessionId: 'depot-s2', skill: 'ship' }).version, '1.2.0');

  const runStandalone = args => JSON.parse(spawnSync(process.execPath, [claudeEntryResolverPath(f.claudeMain), ...args], {
    env: { ...process.env, HOME: f.home }, encoding: 'utf8',
  }).stdout);
  assert.equal(runStandalone(['resolve', '--home', f.home, '--profile', f.claudeMain, '--product', 'Mono', '--session-id', 'main-s1', '--skill', 'ship']).version, '1.1.0');
  assert.equal(runStandalone(['resolve', '--home', f.home, '--profile', f.claudeMain, '--product', 'Mono', '--session-id', 'main-s3', '--skill', 'ship']).version, '1.2.0');
});

test('MONO-1089 PR3: Antigravity uses simulated adapter (refuses real agy under temp HOME), preserves previous tag, and skips model fresh calls', t => {
  const f = makeIsolatedHostFixture(t, 'mono-agy-entry-');
  f.switchPointer(f.r11, 1);

  assert.equal(isAgyProcess('/usr/local/bin/agy -p test'), true);
  assert.equal(isAgyProcess('/Applications/Antigravity.app/Contents/MacOS/Antigravity'), true);
  assert.equal(isAgyProcess('/usr/bin/node worker.mjs'), false);

  assert.throws(
    () => installAgyStableEntry({ home: f.home, updateEntrypoint: true, processes: () => [] }),
    /запрещено запускать настоящий agy с временным HOME/,
  );

  const adapterCalls = [];
  const simulator = ({ action, entryDir, files, previousTag }) => {
    adapterCalls.push({ action, entryDir, previousTag });
    fs.mkdirSync(entryDir, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(entryDir, rel);
      if (typeof content === 'string') fs.writeFileSync(full, content, { mode: rel.endsWith('.mjs') ? 0o755 : 0o644 });
      else atomicJson(full, content);
    }
    return { ok: true };
  };

  const inst = installAgyStableEntry({ home: f.home, agyAdapter: simulator });
  assert.equal(inst.outcome, 'installed');
  assert.equal(inst.previousTag, 'v1.1.0');
  assert.equal(inst.resolverScript, agyEntryResolverPath(f.home));
  assert.equal(adapterCalls.length, 1);
  assert.equal(fs.readFileSync(path.join(f.agyLegacy, 'VERSION'), 'utf8').trim(), '1.1.0');

  const agyRun1 = resolveHostSkill({ host: 'agy', home: f.home, product: 'Mono', sessionId: 'agy-s1', skill: 'ship' });
  assert.equal(agyRun1.version, '1.1.0');
  f.switchPointer(f.r12, 2);
  assert.equal(installAgyStableEntry({ home: f.home, agyAdapter: simulator }).outcome, 'unchanged');
  assert.equal(adapterCalls.length, 1, 'normal release update must not rewrite Antigravity plugin');

  assert.equal(resolveHostSkill({ host: 'agy', home: f.home, product: 'Mono', sessionId: 'agy-s1', skill: 'ship' }).version, '1.1.0');
  assert.equal(resolveHostSkill({ host: 'agy', home: f.home, product: 'Mono', sessionId: 'agy-s2', skill: 'ship' }).version, '1.2.0');

  const agyLiveProcs = () => [{ pid: 88888, state: 'S', command: '/Applications/Antigravity.app/Contents/MacOS/Antigravity' }];
  assert.equal(installAgyStableEntry({ home: f.home, updateEntrypoint: true, processes: agyLiveProcs, agyAdapter: simulator }).outcome, 'deferred');
  assert.equal(adapterCalls.length, 1);

  const updated = installAgyStableEntry({ home: f.home, updateEntrypoint: true, processes: () => [], agyAdapter: simulator });
  assert.equal(updated.outcome, 'updated');
  assert.equal(updated.previousTag, 'v1.1.0');
  assert.equal(adapterCalls.length, 2);
  assert.equal(readJson(path.join(agyEntryDir(f.home), 'entry.json')).previousTag, 'v1.1.0');

  for (const profileDir of [f.claudeMain, f.claudeDepot]) installClaudeStableEntry({ home: f.home, profileDir });
  const verified = verifySideBySideHosts({ home: f.home, env: {} });
  assert.equal(verified.ok, true);
  assert.equal(verified.claude.length, 2);
  assert.equal(verified.agy.entryInstalled, true);
  assert.equal(verified.pluginRewritesPerformed, 0);
  assert.equal(verified.freshModelCallsPerformed, 0);
});

test('Blocker 1 regression: Antigravity without --session-id pins conversation via ANTIGRAVITY_CONVERSATION_ID across pointer switch (API + standalone resolve.mjs)', t => {
  const f = makeIsolatedHostFixture(t, 'mono-agy-b1-');
  f.switchPointer(f.r11, 1);
  installAgyStableEntry({ home: f.home });
  const standalone = agyEntryResolverPath(f.home);

  // API without sessionId falls back to ANTIGRAVITY_CONVERSATION_ID.
  const firstApi = resolveHostSkill({
    host: 'agy', home: f.home, product: 'Mono', skill: 'ship',
    env: { [AGY_CONVERSATION_ENV]: 'agy-conv-api-1' },
  });
  assert.equal(firstApi.version, '1.1.0');
  assert.equal(firstApi.sessionId, 'agy-conv-api-1');

  // Installed standalone resolve.mjs without --session-id (and even without --host) also falls back to ANTIGRAVITY_CONVERSATION_ID!
  const runStandalone = (convId, hostFlag = null) => JSON.parse(spawnSync(process.execPath, [
    standalone, 'resolve', '--home', f.home, ...(hostFlag ? ['--host', hostFlag] : []), '--product', 'Mono', '--skill', 'ship',
  ], { env: { ...process.env, HOME: f.home, [AGY_CONVERSATION_ENV]: convId }, encoding: 'utf8' }).stdout);

  const firstCli = runStandalone('agy-conv-cli-1');
  assert.equal(firstCli.code, 0);
  assert.equal(firstCli.version, '1.1.0');
  assert.equal(firstCli.sessionId, 'agy-conv-cli-1');

  // Switch active pointer to 1.2.0!
  f.switchPointer(f.r12, 2);

  // Same conversations WITHOUT --session-id MUST stay pinned on 1.1.0!
  const secondApi = resolveHostSkill({
    host: 'agy', home: f.home, product: 'Mono', skill: 'ship',
    env: { [AGY_CONVERSATION_ENV]: 'agy-conv-api-1' },
  });
  assert.equal(secondApi.version, '1.1.0');
  assert.equal(secondApi.source, 'session-binding');

  const secondCli = runStandalone('agy-conv-cli-1');
  assert.equal(secondCli.code, 0);
  assert.equal(secondCli.version, '1.1.0');
  assert.equal(secondCli.source, 'session-binding');

  // New conversation ID receives 1.2.0.
  const newCli = runStandalone('agy-conv-cli-2');
  assert.equal(newCli.code, 0);
  assert.equal(newCli.version, '1.2.0');
});

test('Blocker 2 regression: without current.json, Claude legacy fallback prefers project-scoped install matching cwd (including nested subdirs)', t => {
  const f = makeIsolatedHostFixture(t, 'mono-host-b2-');
  // Seed a 1.2.0 legacy plugin cache for projectB while user-level & projectA remain on 1.1.0!
  const cache12 = path.join(f.claudeMain, 'plugins/cache/mono-marketplace/mono/1.2.0');
  fs.mkdirSync(path.join(cache12, 'skills/ship'), { recursive: true });
  fs.writeFileSync(path.join(cache12, 'VERSION'), '1.2.0\n');
  fs.writeFileSync(path.join(cache12, 'skills/ship/SKILL.md'), '# legacy claude projectB v1.2.0\n');
  atomicJson(path.join(f.claudeMain, 'plugins/installed_plugins.json'), {
    plugins: {
      'mono@mono-marketplace': [
        { version: '1.1.0', gitCommitSha: f.r11.commit, installPath: f.mainCache, scope: 'user' },
        { version: '1.1.0', gitCommitSha: f.r11.commit, installPath: f.mainCache, scope: 'project', projectPath: f.projectA },
        { version: '1.2.0', gitCommitSha: f.r12.commit, installPath: cache12, scope: 'project', projectPath: f.projectB },
      ],
    },
  });
  const nestedSubdir = path.join(f.projectB, 'packages/ui/src');
  const unrelatedDir = path.join(f.home, 'OtherWorkspace');
  fs.mkdirSync(nestedSubdir, { recursive: true });
  fs.mkdirSync(unrelatedDir, { recursive: true });

  // Install stable entry and run WITHOUT current.json and WITHOUT --project-path!
  installClaudeStableEntry({ home: f.home, profileDir: f.claudeMain });
  const standalone = claudeEntryResolverPath(f.claudeMain);

  // API with cwd inside projectB picks projectB's 1.2.0 (NOT user 1.1.0 or projectA 1.1.0)!
  const apiInB = resolveHostSkill({ host: 'claude', home: f.home, profile: f.claudeMain, cwd: nestedSubdir, skill: 'ship', env: {} });
  assert.equal(apiInB.source, 'legacy-plugin');
  assert.equal(apiInB.scope, 'project');
  assert.equal(apiInB.version, '1.2.0');
  assert.equal(apiInB.packRoot, cache12);

  // Installed standalone resolve.mjs invoked with process cwd inside projectB/packages/ui/src picks 1.2.0!
  const cliInB = JSON.parse(spawnSync(process.execPath, [
    standalone, 'resolve', '--home', f.home, '--host', 'claude', '--profile', f.claudeMain, '--skill', 'ship',
  ], { cwd: nestedSubdir, env: { ...process.env, HOME: f.home }, encoding: 'utf8' }).stdout);
  assert.equal(cliInB.code, 0);
  assert.equal(cliInB.scope, 'project');
  assert.equal(cliInB.version, '1.2.0');
  assert.equal(cliInB.packRoot, cache12);

  // Installed standalone resolve.mjs invoked in projectA picks projectA's 1.1.0.
  const cliInA = JSON.parse(spawnSync(process.execPath, [
    standalone, 'resolve', '--home', f.home, '--host', 'claude', '--profile', f.claudeMain, '--skill', 'ship',
  ], { cwd: f.projectA, env: { ...process.env, HOME: f.home }, encoding: 'utf8' }).stdout);
  assert.equal(cliInA.scope, 'project');
  assert.equal(cliInA.version, '1.1.0');

  // Unrelated cwd falls back cleanly to user-level 1.1.0.
  const cliOther = JSON.parse(spawnSync(process.execPath, [
    standalone, 'resolve', '--home', f.home, '--host', 'claude', '--profile', f.claudeMain, '--skill', 'ship',
  ], { cwd: unrelatedDir, env: { ...process.env, HOME: f.home }, encoding: 'utf8' }).stdout);
  assert.equal(cliOther.scope, 'user');
  assert.equal(cliOther.version, '1.1.0');
});

test('Blocker 3 regression: shared host normalization matches #728 claude-code/antigravity bindings with claude/agy across API and standalone resolve.mjs', t => {
  const f = makeIsolatedHostFixture(t, 'mono-host-b3-');
  f.switchPointer(f.r11, 1);

  // Shared mapping produces identical keys in #728 bindingKey for aliases!
  assert.equal(normalizeHostName('claude'), 'claude-code');
  assert.equal(normalizeHostName('claude-code'), 'claude-code');
  assert.equal(normalizeHostName('agy'), 'antigravity');
  assert.equal(normalizeHostName('antigravity'), 'antigravity');
  assert.equal(
    bindingKey({ host: 'claude', profile: f.claudeMain, product: 'Mono', sessionId: 's1' }).hash,
    bindingKey({ host: 'claude-code', profile: f.claudeMain, product: 'Mono', sessionId: 's1' }).hash,
  );
  assert.equal(
    bindingKey({ host: 'agy', profile: path.join(f.home, '.gemini/config'), product: 'Mono', sessionId: 's2' }).hash,
    bindingKey({ host: 'antigravity', profile: path.join(f.home, '.gemini/config'), product: 'Mono', sessionId: 's2' }).hash,
  );

  // Create real #728 bindings using `claude-code` and `antigravity` at 1.1.0!
  const claude728 = resolveOrBindPackRoot({
    releasesRoot: releasesRootDir(f.home),
    host: 'claude-code', profile: f.claudeMain, product: 'Mono', sessionId: 'task-728-claude',
    legacyFallbackPackRoot: f.r11.packRoot,
  });
  const agy728 = resolveOrBindPackRoot({
    releasesRoot: releasesRootDir(f.home),
    host: 'antigravity', profile: path.join(f.home, '.gemini/config'), product: 'Mono', sessionId: 'task-728-agy',
    legacyFallbackPackRoot: f.r11.packRoot,
  });
  assert.equal(claude728.ok, true);
  assert.equal(agy728.ok, true);
  assert.equal(fs.existsSync(bindingFilePath(releasesRootDir(f.home), { host: 'claude', profile: f.claudeMain, product: 'Mono', sessionId: 'task-728-claude' })), true);
  assert.equal(fs.existsSync(bindingFilePath(releasesRootDir(f.home), { host: 'agy', profile: path.join(f.home, '.gemini/config'), product: 'Mono', sessionId: 'task-728-agy' })), true);

  // Switch current.json to 1.2.0!
  f.switchPointer(f.r12, 2);

  // Both API and installed standalone resolve.mjs MUST stay pinned on 1.1.0 when resolving under `claude` / `agy`!
  const cPinned = resolveHostSkill({ host: 'claude', home: f.home, profile: f.claudeMain, product: 'Mono', sessionId: 'task-728-claude', skill: 'ship', env: {} });
  assert.equal(cPinned.version, '1.1.0');
  assert.equal(cPinned.packRoot, f.r11.packRoot);
  assert.equal(cPinned.source, 'session-binding');

  const aPinned = resolveHostSkill({ host: 'agy', home: f.home, product: 'Mono', sessionId: 'task-728-agy', skill: 'ship', env: {} });
  assert.equal(aPinned.version, '1.1.0');
  assert.equal(aPinned.packRoot, f.r11.packRoot);
  assert.equal(aPinned.source, 'session-binding');

  installClaudeStableEntry({ home: f.home, profileDir: f.claudeMain });
  installAgyStableEntry({ home: f.home });
  const cCli = JSON.parse(spawnSync(process.execPath, [
    claudeEntryResolverPath(f.claudeMain), 'resolve', '--home', f.home, '--host', 'claude', '--profile', f.claudeMain, '--product', 'Mono', '--session-id', 'task-728-claude', '--skill', 'ship',
  ], { env: { ...process.env, HOME: f.home }, encoding: 'utf8' }).stdout);
  assert.equal(cCli.version, '1.1.0');
  assert.equal(cCli.packRoot, f.r11.packRoot);

  const aCli = JSON.parse(spawnSync(process.execPath, [
    agyEntryResolverPath(f.home), 'resolve', '--home', f.home, '--host', 'agy', '--product', 'Mono', '--session-id', 'task-728-agy', '--skill', 'ship',
  ], { env: { ...process.env, HOME: f.home }, encoding: 'utf8' }).stdout);
  assert.equal(aCli.version, '1.1.0');
  assert.equal(aCli.packRoot, f.r11.packRoot);
});

test('Round 2 regressions: legacy symlinked claude-code binding and legacy claude/agy bindings stay pinned at 1.1.0 across pack-releases and installed resolve.mjs', t => {
  const f = makeIsolatedHostFixture(t, 'mono-host-r2-');
  f.switchPointer(f.r11, 1);
  installClaudeStableEntry({ home: f.home, profileDir: f.claudeMain });
  installAgyStableEntry({ home: f.home });
  const bindingsDir = path.join(releasesRootDir(f.home), 'bindings');
  fs.mkdirSync(bindingsDir, { recursive: true });
  const writeLegacyBinding = (key, releaseObj) => {
    const file = path.join(bindingsDir, `${digest(key)}.json`);
    atomicJson(file, {
      schema: 1,
      key,
      host: key.host,
      profile: key.profile,
      product: key.product,
      sessionId: key.sessionId,
      packRoot: releaseObj.packRoot,
      version: releaseObj.version,
      tag: `v${releaseObj.version}`,
      commit: releaseObj.commit,
      source: 'current',
      legacy: false,
      boundAt: new Date().toISOString(),
    });
    return file;
  };

  // Regression 1: pre-existing `claude-code` binding written via a symlinked profile path (not canonicalized).
  const symlinkProfile = path.join(f.tmp, 'legacy-symlink-profile');
  fs.symlinkSync(f.claudeMain, symlinkProfile);
  writeLegacyBinding({ host: 'claude-code', profile: symlinkProfile, product: 'Mono', sessionId: 'old-sym-task' }, f.r11);

  // Regression 2: pre-existing bindings written under short aliases `claude` and `agy` (and symlinked agy home if /tmp exists).
  const agyProf = path.join(f.home, '.gemini/config');
  writeLegacyBinding({ host: 'claude', profile: f.claudeMain, product: 'Mono', sessionId: 'old-claude-task' }, f.r11);
  writeLegacyBinding({ host: 'agy', profile: agyProf, product: 'Mono', sessionId: 'old-agy-task' }, f.r11);

  // Switch active pointer to 1.2.0!
  f.switchPointer(f.r12, 2);

  // Regression 1 check: both resolveHostSkill, installed standalone resolve.mjs, and pack-releases stay on 1.1.0!
  const symApi = resolveHostSkill({ host: 'claude', home: f.home, profile: symlinkProfile, product: 'Mono', sessionId: 'old-sym-task', skill: 'ship', env: {} });
  assert.equal(symApi.version, '1.1.0');
  assert.equal(symApi.packRoot, f.r11.packRoot);
  const symCli = JSON.parse(spawnSync(process.execPath, [
    claudeEntryResolverPath(f.claudeMain), 'resolve', '--home', f.home, '--host', 'claude', '--profile', symlinkProfile, '--product', 'Mono', '--session-id', 'old-sym-task', '--skill', 'ship',
  ], { env: { ...process.env, HOME: f.home }, encoding: 'utf8' }).stdout);
  assert.equal(symCli.code, 0);
  assert.equal(symCli.version, '1.1.0');
  assert.equal(symCli.packRoot, f.r11.packRoot);
  // Even after canonical lookup, the mirrored canonical key also stays on 1.1.0!
  const symCanon = resolveOrBindPackRoot({
    releasesRoot: releasesRootDir(f.home), host: 'claude-code', profile: f.claudeMain, product: 'Mono', sessionId: 'old-sym-task',
  });
  assert.equal(symCanon.version, '1.1.0');
  assert.equal(symCanon.packRoot, f.r11.packRoot);

  // Regression 2 check: call pack-releases resolveOrBindPackRoot FIRST (must NOT create a 1.2.0 canonical key!),
  // then verify both resolveOrBindPackRoot and installed standalone resolve.mjs stay on 1.1.0!
  const oldClaude728 = resolveOrBindPackRoot({
    releasesRoot: releasesRootDir(f.home), host: 'claude', profile: f.claudeMain, product: 'Mono', sessionId: 'old-claude-task',
  });
  assert.equal(oldClaude728.ok, true);
  assert.equal(oldClaude728.source, 'binding');
  assert.equal(oldClaude728.version, '1.1.0');
  assert.equal(oldClaude728.packRoot, f.r11.packRoot);

  const oldAgy728 = resolveOrBindPackRoot({
    releasesRoot: releasesRootDir(f.home), host: 'agy', profile: agyProf, product: 'Mono', sessionId: 'old-agy-task',
  });
  assert.equal(oldAgy728.ok, true);
  assert.equal(oldAgy728.source, 'binding');
  assert.equal(oldAgy728.version, '1.1.0');
  assert.equal(oldAgy728.packRoot, f.r11.packRoot);

  const oldClaudeCli = JSON.parse(spawnSync(process.execPath, [
    claudeEntryResolverPath(f.claudeMain), 'resolve', '--home', f.home, '--host', 'claude', '--profile', f.claudeMain, '--product', 'Mono', '--session-id', 'old-claude-task', '--skill', 'ship',
  ], { env: { ...process.env, HOME: f.home }, encoding: 'utf8' }).stdout);
  assert.equal(oldClaudeCli.code, 0);
  assert.equal(oldClaudeCli.version, '1.1.0');
  assert.equal(oldClaudeCli.packRoot, f.r11.packRoot);

  const oldAgyCli = JSON.parse(spawnSync(process.execPath, [
    agyEntryResolverPath(f.home), 'resolve', '--home', f.home, '--host', 'agy', '--product', 'Mono', '--session-id', 'old-agy-task', '--skill', 'ship',
  ], { env: { ...process.env, HOME: f.home }, encoding: 'utf8' }).stdout);
  assert.equal(oldAgyCli.code, 0);
  assert.equal(oldAgyCli.version, '1.1.0');
  assert.equal(oldAgyCli.packRoot, f.r11.packRoot);
});

test('MONO-1089 PR3: unknown user entry dirs backed up safely, concurrent consistency, symlink canonicalization, explicit skipFresh mode, and .orphaned_at tolerance', async t => {
  const f = makeIsolatedHostFixture(t, 'mono-host-hardening-');
  f.switchPointer(f.r11, 1);

  // 1. Unknown user skills/mono-entry dir is preserved as timestamped backup, never deleted.
  const userClaudeDir = claudeEntryDir(f.claudeMain);
  fs.mkdirSync(userClaudeDir, { recursive: true });
  fs.writeFileSync(path.join(userClaudeDir, 'SKILL.md'), '# custom claude user skill\n');
  const inst = installClaudeStableEntry({ home: f.home, profileDir: f.claudeMain });
  assert.equal(inst.outcome, 'installed');
  assert.ok(inst.backupDir);
  assert.match(path.basename(inst.backupDir), /^mono-entry\.backup-/);
  assert.equal(fs.readFileSync(path.join(inst.backupDir, 'SKILL.md'), 'utf8'), '# custom claude user skill\n');

  // 2. Multi-process concurrent inherited race always returns one winning first-writer binding.
  const runAsync = (args, extraEnv) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOST_ENTRY_CLI, ...args], {
      env: { ...process.env, HOME: f.home, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${code}: ${out} ${err}`)));
  });

  const race = await Promise.all([
    runAsync(['resolve', '--home', f.home, '--host', 'claude', '--profile', f.claudeMain, '--product', 'Mono', '--session-id', 'race-inh'], { [BOUND_PACK_ENV]: f.r11.packRoot }),
    runAsync(['resolve', '--home', f.home, '--host', 'claude', '--profile', f.claudeMain, '--product', 'Mono', '--session-id', 'race-inh'], { [BOUND_PACK_ENV]: f.r12.packRoot }),
    runAsync(['resolve', '--home', f.home, '--host', 'claude', '--profile', f.claudeMain, '--product', 'Mono', '--session-id', 'race-inh'], { [BOUND_PACK_ENV]: f.r11.packRoot }),
    runAsync(['resolve', '--home', f.home, '--host', 'claude', '--profile', f.claudeMain, '--product', 'Mono', '--session-id', 'race-inh'], { [BOUND_PACK_ENV]: f.r12.packRoot }),
  ]);
  assert.equal(new Set(race.map(r => r.version)).size, 1);
  assert.equal(new Set(race.map(r => r.packRoot)).size, 1);

  // 3. Symlinked profile path (/tmp vs /private/tmp) canonicalizes consistently across API and installed resolve.mjs!
  const symlinkProfile = path.join(f.tmp, 'claude-symlink-profile');
  fs.symlinkSync(f.claudeMain, symlinkProfile);
  assert.equal(resolveHostSkill({ host: 'claude', home: f.home, profile: symlinkProfile, product: 'Mono', sessionId: 'sym-s1', skill: 'ship', env: {} }).version, '1.1.0');
  const standalone = claudeEntryResolverPath(f.claudeMain);
  const runStandalone = (prof, sid) => JSON.parse(spawnSync(process.execPath, [
    standalone, 'resolve', '--home', f.home, '--host', 'claude', '--profile', prof, '--product', 'Mono', '--session-id', sid, '--skill', 'ship',
  ], { env: { ...process.env, HOME: f.home }, encoding: 'utf8' }).stdout);
  assert.equal(runStandalone(symlinkProfile, 'sym-cli-1').version, '1.1.0');
  f.switchPointer(f.r12, 2);
  assert.equal(resolveHostSkill({ host: 'claude', home: f.home, profile: f.claudeMain, product: 'Mono', sessionId: 'sym-s1', skill: 'ship', env: {} }).version, '1.1.0');
  assert.equal(resolveHostSkill({ host: 'claude', home: f.home, profile: symlinkProfile, product: 'Mono', sessionId: 'sym-s1', skill: 'ship', env: {} }).version, '1.1.0');
  assert.equal(runStandalone(f.claudeMain, 'sym-cli-1').version, '1.1.0');
  assert.equal(runStandalone(symlinkProfile, 'sym-cli-1').version, '1.1.0');

  // 4. Cheap (b): pack-install explicit skipFresh / side-by-side mode skips model fresh calls WITHOUT relying on MONO_SKIP_FRESH=1!
  assert.equal(shouldSkipFreshCalls({ home: f.home, env: {} }), true, 'active current.json automatically skips model fresh calls');
  assert.equal(shouldSkipFreshCalls({ home: f.home, skipFresh: false, env: {} }), false, 'explicit skipFresh:false overrides');
  assert.equal(shouldSkipFreshCalls({ home: path.join(f.tmp, 'no-pointer-home'), skipFresh: true, env: {} }), true);
  assert.equal(shouldSkipFreshCalls({ home: path.join(f.tmp, 'no-pointer-home'), sideBySide: true, env: {} }), true);
  assert.equal(shouldSkipFreshCalls({ home: path.join(f.tmp, 'no-pointer-home'), env: {} }), false);
  assert.equal(parsePackCliArgs(['--skip-fresh']).skipFresh, true);
  assert.equal(parsePackCliArgs(['--no-skip-fresh']).skipFresh, false);
  assert.equal(parsePackCliArgs(['--side-by-side']).sideBySide, true);

  // 5. Claude `.orphaned_at` host metadata file is tolerated by verifyTree(..., 'claude')!
  const repo = path.join(f.tmp, 'tree-repo');
  const copy = path.join(f.tmp, 'tree-copy');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(copy, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@e.invalid'); git('config', 'user.name', 'T');
  fs.writeFileSync(path.join(repo, 'VERSION'), '1.1.0\n');
  git('add', '.'); git('commit', '-qm', 'v1.1.0'); git('tag', 'v1.1.0');
  fs.writeFileSync(path.join(copy, 'VERSION'), '1.1.0\n');
  fs.writeFileSync(path.join(copy, '.orphaned_at'), '2026-12-22T00:00:00Z\n');
  verifyTree(copy, readReleaseTree(repo, 'v1.1.0'), 'claude');

  // 6. CLI install (Claude only) + resolve + verify end-to-end.
  const runCli = args => JSON.parse(spawnSync(process.execPath, [HOST_ENTRY_CLI, ...args], { env: { ...process.env, HOME: f.home }, encoding: 'utf8' }).stdout);
  const installed = runCli(['install', '--home', f.home, '--host', 'claude']);
  assert.equal(installed.ok, true);
  assert.equal(installed.claude.length, 2);
  const resolved = runCli(['resolve', '--home', f.home, '--host', 'claude', '--profile', f.claudeDepot, '--session-id', 'cli-s1', '--skill', 'ship']);
  assert.equal(resolved.version, '1.2.0');
  const checked = runCli(['verify', '--home', f.home, '--no-agy']);
  assert.equal(checked.ok, true);
  assert.equal(checked.freshModelCallsPerformed, 0);
});

test('MONO-1133: Claude and Antigravity entrypoints resolve renamed skills bidirectionally across 0.81.0 and new packs and refresh verified Mono-owned resolvers', t => {
  const f = makeIsolatedHostFixture(t, 'mono-host-1133-');
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

  const pack081 = path.join(f.tmp, 'pack-0.81.0');
  write(path.join(pack081, 'VERSION'), '0.81.0\n');
  for (const s of ['deliver', 'implement', 'orchestrate', 'check', 'code-review', 'preflight', 'review', 'ship']) {
    write(path.join(pack081, `skills/${s}/SKILL.md`), `# ${s} 0.81.0\n`);
  }
  const packNew = path.join(f.tmp, 'pack-0.82.0');
  write(path.join(packNew, 'VERSION'), '0.82.0\n');
  for (const s of ['delivery', 'implementation', 'orchestrator', 'review', 'ship']) {
    write(path.join(packNew, `skills/${s}/SKILL.md`), `# ${s} 0.82.0\n`);
  }

  // Verified Mono-owned older Claude and Antigravity entrypoints refresh cleanly to 1.1.0 without backup or invoking agy CLI.
  installClaudeStableEntry({ home: f.home, profileDir: f.claudeMain });
  installAgyStableEntry({ home: f.home });
  for (const dir of [claudeEntryDir(f.claudeMain), agyEntryDir(f.home)]) {
    const meta = readJson(path.join(dir, 'entry.json'));
    assert.ok(meta.files?.['SKILL.md']?.startsWith('sha256:'));
    assert.ok(meta.files?.['resolve.mjs']?.startsWith('sha256:'));
    atomicJson(path.join(dir, 'entry.json'), { ...meta, entryVersion: '1.0.0' });
  }
  const claudeUp = installClaudeStableEntry({ home: f.home, profileDir: f.claudeMain });
  assert.equal(claudeUp.outcome, 'updated');
  assert.equal(claudeUp.backupDir, undefined);
  assert.equal(claudeUp.entryVersion, HOST_ENTRY_VERSION);
  const agyUp = installAgyStableEntry({ home: f.home });
  assert.equal(agyUp.outcome, 'updated');
  assert.equal(agyUp.backupDir, undefined);
  assert.equal(agyUp.entryVersion, HOST_ENTRY_VERSION);

  const runStandalone = (resolver, host, packRoot, skill, extraArgs = []) => {
    const out = spawnSync(process.execPath, [
      resolver, 'resolve', '--home', f.home, '--host', host, '--no-bind', '--skill', skill, ...extraArgs,
    ], { env: { ...process.env, HOME: f.home, ...(packRoot ? { [BOUND_PACK_ENV]: packRoot } : {}) }, encoding: 'utf8' });
    assert.equal(out.status, 0, `${host} ${skill}: ${out.stderr} ${out.stdout}`);
    return JSON.parse(out.stdout);
  };

  for (const [host, resolver, extraArgs] of [
    ['claude', claudeEntryResolverPath(f.claudeMain), ['--profile', f.claudeMain]],
    ['agy', agyEntryResolverPath(f.home), []],
  ]) {
    for (const [requested, expectedDir] of [['delivery', 'deliver'], ['implementation', 'implement'], ['orchestrator', 'orchestrate']]) {
      const expectedPath = path.join(pack081, 'skills', expectedDir, 'SKILL.md');
      const api = resolveHostSkill({ host, home: f.home, profile: host === 'claude' ? f.claudeMain : null, bind: false, skill: requested, env: { [BOUND_PACK_ENV]: pack081 } });
      assert.equal(api.skillPath, expectedPath);
      const cli = runStandalone(resolver, host, pack081, requested, extraArgs);
      assert.equal(cli.skillPath, expectedPath);
    }
    for (const [requested, expectedDir] of [
      ['deliver', 'delivery'], ['implement', 'implementation'], ['orchestrate', 'orchestrator'],
      ['check', 'review'], ['code-review', 'review'], ['preflight', 'delivery'],
    ]) {
      const expectedPath = path.join(packNew, 'skills', expectedDir, 'SKILL.md');
      const api = resolveHostSkill({ host, home: f.home, profile: host === 'claude' ? f.claudeMain : null, bind: false, skill: requested, env: { [BOUND_PACK_ENV]: packNew } });
      assert.equal(api.skillPath, expectedPath);
      const cli = runStandalone(resolver, host, packNew, requested, extraArgs);
      assert.equal(cli.skillPath, expectedPath);
    }
  }

  // Antigravity without current.json (legacy plugins/mono) resolves renamed skills after upgrade.
  fs.rmSync(currentPointerPath(f.home), { force: true });
  fs.rmSync(f.agyLegacy, { recursive: true, force: true });
  fs.cpSync(pack081, f.agyLegacy, { recursive: true });
  assert.equal(
    resolveHostSkill({ host: 'agy', home: f.home, bind: false, skill: 'delivery', env: {} }).skillPath,
    path.join(f.agyLegacy, 'skills/deliver/SKILL.md')
  );
  fs.rmSync(f.agyLegacy, { recursive: true, force: true });
  fs.cpSync(packNew, f.agyLegacy, { recursive: true });
  assert.equal(
    resolveHostSkill({ host: 'agy', home: f.home, bind: false, skill: 'deliver', env: {} }).skillPath,
    path.join(f.agyLegacy, 'skills/delivery/SKILL.md')
  );
  assert.equal(
    resolveHostSkill({ host: 'agy', home: f.home, bind: false, skill: 'preflight', env: {} }).skillPath,
    path.join(f.agyLegacy, 'skills/delivery/SKILL.md')
  );

  // MONO-1508: unified pack without skills/implementation or skills/ship routes old names to delivery.
  const packUnified = path.join(f.tmp, 'pack-unified');
  write(path.join(packUnified, 'VERSION'), '0.113.0\n');
  write(path.join(packUnified, 'skills/delivery/SKILL.md'), '# delivery unified\n');
  for (const legacy of ['implementation', 'implement', 'ship']) {
    const api = resolveHostSkill({ host: 'claude', home: f.home, profile: f.claudeMain, bind: false, skill: legacy, env: { [BOUND_PACK_ENV]: packUnified } });
    assert.equal(api.skillPath, path.join(packUnified, 'skills/delivery/SKILL.md'), legacy);
  }
});

test('MONO-1133: refreshInstalledEntrypoints leaves foreign mono-entry untouched, respects selected/excluded profiles, and isolates errors as warnings', t => {
  const f = makeIsolatedHostFixture(t, 'mono-refresh-guard-');
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const customProfile = path.join(f.tmp, 'custom-claude-profile');
  const removedProfile = path.join(f.home, '.claude-removed');
  const foreignProfile = path.join(f.home, '.claude-foreign');
  for (const dir of [customProfile, removedProfile, foreignProfile]) fs.mkdirSync(dir, { recursive: true });

  const seedOlderOwn = profileDir => {
    installClaudeStableEntry({ home: f.home, profileDir });
    const metaPath = path.join(claudeEntryDir(profileDir), 'entry.json');
    atomicJson(metaPath, { ...readJson(metaPath), entryVersion: '1.0.0' });
  };
  seedOlderOwn(f.claudeMain);
  seedOlderOwn(f.claudeDepot);
  seedOlderOwn(customProfile);
  seedOlderOwn(removedProfile);

  // Foreign mono-entry with spoofed entry.json + custom SKILL.md + extra user file must NOT be touched at all.
  const foreignEntry = claudeEntryDir(foreignProfile);
  write(path.join(foreignEntry, 'SKILL.md'), '# foreign user mono-entry\n');
  write(path.join(foreignEntry, 'notes.txt'), 'keep me\n');
  atomicJson(path.join(foreignEntry, 'entry.json'), {
    schema: 1, host: 'claude', name: 'mono-entry', source: 'darkdepot/mono', entryVersion: '1.0.0',
    pointerPath: currentPointerPath(f.home), resolverScript: claudeEntryResolverPath(foreignProfile),
    installedAt: '2026-12-22T00:00:00.000Z',
  });

  // Make first profile's skills/ dir read-only so its refresh fails while the second & custom profiles still update.
  const lockedSkills = path.join(f.claudeMain, 'skills');
  fs.chmodSync(lockedSkills, 0o500);
  t.after(() => { try { fs.chmodSync(lockedSkills, 0o700); } catch {} });

  const res = refreshInstalledEntrypoints({
    home: f.home,
    claudeProfiles: [f.claudeMain, f.claudeDepot, customProfile, removedProfile, foreignProfile],
    excludePlaces: [removedProfile],
  });
  fs.chmodSync(lockedSkills, 0o700);

  assert.equal(res.warnings.length, 1, `expected 1 warning for locked profile, got ${JSON.stringify(res.warnings)}`);
  assert.equal(res.warnings[0].place, f.claudeMain);
  assert.equal(readJson(path.join(claudeEntryDir(f.claudeDepot), 'entry.json')).entryVersion, HOST_ENTRY_VERSION);
  assert.equal(readJson(path.join(claudeEntryDir(customProfile), 'entry.json')).entryVersion, HOST_ENTRY_VERSION);
  assert.equal(readJson(path.join(claudeEntryDir(removedProfile), 'entry.json')).entryVersion, '1.0.0', '--remove-place profile must stay untouched');

  // Foreign mono-entry stayed completely untouched (no rewrite, no backup created).
  assert.equal(fs.readFileSync(path.join(foreignEntry, 'SKILL.md'), 'utf8'), '# foreign user mono-entry\n');
  assert.equal(fs.readFileSync(path.join(foreignEntry, 'notes.txt'), 'utf8'), 'keep me\n');
  assert.equal(fs.readdirSync(path.dirname(foreignEntry)).filter(name => name.startsWith('mono-entry.backup-')).length, 0);

  // Explicit install over that foreign mono-entry preserves it in a timestamped backup and never deletes user files.
  const explicit = installClaudeStableEntry({ home: f.home, profileDir: foreignProfile });
  assert.equal(explicit.outcome, 'installed');
  assert.ok(explicit.backupDir);
  assert.equal(fs.readFileSync(path.join(explicit.backupDir, 'notes.txt'), 'utf8'), 'keep me\n');
});

test('MONO-1170 #4: Claude entrypoint reads CLAUDE_CODE_SESSION_ID after CLAUDE_SESSION_ID, documents both, and runtime strips CLAUDE_CODE_SESSION_ID', t => {
  const f = makeIsolatedHostFixture(t, 'mono-1170-session-env-');
  installClaudeStableEntry({ home: f.home, profileDir: f.claudeMain });
  const skillMd = fs.readFileSync(path.join(claudeEntryDir(f.claudeMain), 'SKILL.md'), 'utf8');
  assert.match(skillMd, /CLAUDE_SESSION_ID/);
  assert.match(skillMd, /CLAUDE_CODE_SESSION_ID/);

  // 1. CLAUDE_CODE_SESSION_ID binds session on v1.1.0 and stays pinned after current.json moves to v1.2.0.
  const first = resolveHostSkill({
    host: 'claude', home: f.home, profile: f.claudeMain, product: 'Mono', skill: 'ship',
    env: { CLAUDE_CODE_SESSION_ID: 'cc-sess-1' },
  });
  assert.equal(first.version, '1.1.0');
  assert.ok(first.bindingFile);
  assert.equal(first.sessionId, 'cc-sess-1');

  // Standalone resolver also honors CLAUDE_CODE_SESSION_ID and prefers CLAUDE_SESSION_ID when both are set.
  const resolver = claudeEntryResolverPath(f.claudeMain);
  const cleanBase = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CLAUDE_') && k !== BOUND_PACK_ENV));
  const bothRes = JSON.parse(spawnSync(process.execPath, [
    resolver, 'resolve', '--home', f.home, '--profile', f.claudeMain, '--product', 'Mono', '--skill', 'ship',
  ], { env: { ...cleanBase, HOME: f.home, CLAUDE_SESSION_ID: 'legacy-wins', CLAUDE_CODE_SESSION_ID: 'new-fallback' }, encoding: 'utf8' }).stdout);
  assert.equal(bothRes.sessionId, 'legacy-wins');

  // Switch active release to v1.2.0: cc-sess-1 must remain pinned on v1.1.0 via standalone resolver.
  atomicJson(currentPointerPath(f.home), { schema: 1, version: '1.2.0', tag: 'v1.2.0', commit: f.r12.commit, packRoot: f.r12.dir });
  const pinnedRes = JSON.parse(spawnSync(process.execPath, [
    resolver, 'resolve', '--home', f.home, '--profile', f.claudeMain, '--product', 'Mono', '--skill', 'ship',
  ], { env: { ...cleanBase, HOME: f.home, CLAUDE_CODE_SESSION_ID: 'cc-sess-1' }, encoding: 'utf8' }).stdout);
  assert.equal(pinnedRes.version, '1.1.0');
  assert.equal(pinnedRes.sessionId, 'cc-sess-1');

  // 2. verificationEnvironment strips both CLAUDE_SESSION_ID and CLAUDE_CODE_SESSION_ID.
  const scrubbed = verificationEnvironment({
    PATH: '/usr/bin', CLAUDE_SESSION_ID: 'old-id', CLAUDE_CODE_SESSION_ID: 'new-id',
  });
  assert.equal('CLAUDE_SESSION_ID' in scrubbed, false);
  assert.equal('CLAUDE_CODE_SESSION_ID' in scrubbed, false);
});

test('MONO-1332: verificationEnvironment strips TMUX, TERM_PROGRAM, and SSH_TTY', () => {
  const scrubbed = verificationEnvironment({
    PATH: '/usr/bin',
    HOME: '/tmp/mono-home',
    TMUX: '1',
    TERM_PROGRAM: 'ghostty',
    SSH_TTY: '/dev/ttys999',
  });
  assert.equal('TMUX' in scrubbed, false);
  assert.equal('TERM_PROGRAM' in scrubbed, false);
  assert.equal('SSH_TTY' in scrubbed, false);
  assert.equal(scrubbed.PATH, '/usr/bin');
  assert.equal(scrubbed.HOME, '/tmp/mono-home');
});

test('MONO-1508: bumping HOST_ENTRY_VERSION refreshes 1.3.0 Claude/Antigravity entrypoints so legacy ship/implementation resolve to delivery', t => {
  const f = makeIsolatedHostFixture(t, 'mono-1508-host-upgrade-');
  assert.notEqual(HOST_ENTRY_VERSION, '1.3.0');

  // Install current pack layout (only delivery, no ship/implementation directories) as v1.3.0 active release.
  const r13Dir = path.join(f.home, '.mono/releases/v1.3.0');
  fs.mkdirSync(path.join(r13Dir, 'skills/delivery'), { recursive: true });
  fs.writeFileSync(path.join(r13Dir, 'VERSION'), '1.3.0\n');
  fs.writeFileSync(path.join(r13Dir, 'skills/delivery/SKILL.md'), '# delivery\n');
  atomicJson(currentPointerPath(f.home), { schema: 1, version: '1.3.0', tag: 'v1.3.0', commit: '3'.repeat(40), packRoot: r13Dir });

  // Simulate previous v0.112.0 (HOST_ENTRY_VERSION 1.3.0) installed entrypoints whose resolve.mjs predates ship/implementation -> delivery aliases.
  const claudeDir = claudeEntryDir(f.claudeMain);
  const agyDir = agyEntryDir(f.home);
  const oldResolver = '#!/usr/bin/env node\nconsole.log(JSON.stringify({ code: 1, ok: false, reason: "skill not found in pack" })); process.exitCode = 1;\n';
  for (const [entryDir, host, extra] of [
    [claudeDir, 'claude', {}],
    [agyDir, 'agy', { 'plugin.json': { name: 'mono-entry', version: '1.3.0', description: 'Stable Mono entrypoint for Antigravity', skills: ['./'] } }],
  ]) {
    fs.mkdirSync(entryDir, { recursive: true });
    const files = {
      'SKILL.md': '# old 1.3.0 entry\n',
      'resolve.mjs': oldResolver,
      ...extra,
    };
    for (const [rel, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(entryDir, rel), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`, { mode: rel.endsWith('.mjs') ? 0o755 : 0o644 });
    }
    atomicJson(path.join(entryDir, 'entry.json'), {
      schema: 1,
      entryVersion: '1.3.0',
      host,
      source: 'darkdepot/mono',
      pointerPath: currentPointerPath(f.home),
      resolverScript: path.join(entryDir, 'resolve.mjs'),
      files: entryFileDigests(files),
    });
  }

  // Upgrading via normal install (without force updateEntrypoint) refreshes both entrypoints because HOST_ENTRY_VERSION bumped.
  const claudeUp = installClaudeStableEntry({ home: f.home, profileDir: f.claudeMain });
  const agyUp = installAgyStableEntry({ home: f.home });
  assert.equal(claudeUp.outcome, 'installed');
  assert.equal(claudeUp.entryVersion, HOST_ENTRY_VERSION);
  assert.equal(agyUp.outcome, 'installed');
  assert.equal(agyUp.entryVersion, HOST_ENTRY_VERSION);

  // Refreshed standalone resolvers map legacy ship/implementation/implement to skills/delivery/SKILL.md.
  const cleanEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CLAUDE_') && k !== 'ANTIGRAVITY_CONVERSATION_ID' && k !== BOUND_PACK_ENV)),
    HOME: f.home,
  };
  for (const legacySkill of ['ship', 'implementation', 'implement']) {
    const claudeRes = JSON.parse(spawnSync(process.execPath, [
      claudeEntryResolverPath(f.claudeMain), 'resolve', '--home', f.home, '--profile', f.claudeMain, '--product', 'Mono', '--skill', legacySkill,
    ], { env: cleanEnv, encoding: 'utf8' }).stdout);
    assert.equal(claudeRes.ok, true, `claude ${legacySkill} failed: ${JSON.stringify(claudeRes)}`);
    assert.equal(claudeRes.skillPath, path.join(r13Dir, 'skills/delivery/SKILL.md'));

    const agyRes = JSON.parse(spawnSync(process.execPath, [
      agyEntryResolverPath(f.home), 'resolve', '--home', f.home, '--product', 'Mono', '--skill', legacySkill,
    ], { env: cleanEnv, encoding: 'utf8' }).stdout);
    assert.equal(agyRes.ok, true, `agy ${legacySkill} failed: ${JSON.stringify(agyRes)}`);
    assert.equal(agyRes.skillPath, path.join(r13Dir, 'skills/delivery/SKILL.md'));
  }
});

test('MONO-1345: verificationEnvironment isolates personal model profiles from env and default home path without affecting live launches', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1345-profiles-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const activeData = {
    active: 'personal',
    previous: null,
    profiles: { personal: { roles: { qa: { engine: 'codex', model: 'gpt-fixture', effort: 'low' } } } },
  };
  const envProfile = path.join(dir, 'env-profiles.json');
  const fakeHome = path.join(dir, 'home');
  const homeProfile = path.join(fakeHome, '.mono', 'model-profiles.json');
  const fakeState = path.join(dir, 'state');
  const stateProfile = path.join(fakeState, 'model-profiles.json');
  for (const file of [envProfile, homeProfile, stateProfile]) atomicJson(file, activeData, { durable: false });

  const profilesUrl = new URL('./model-profiles.mjs', import.meta.url).href;
  const probeActive = env => {
    const res = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { activeProfile, profilesFile } from ${JSON.stringify(profilesUrl)}; console.log(JSON.stringify({ file: profilesFile(), active: activeProfile() }));`,
    ], { env, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };

  // Path 1: caller passes MONO_MODEL_PROFILES_FILE pointing to an active profile.
  const fromEnv = verificationEnvironment({
    PATH: process.env.PATH,
    HOME: fakeHome,
    MONO_MODEL_PROFILES_FILE: envProfile,
  });
  assert.ok(fromEnv.MONO_MODEL_PROFILES_FILE);
  assert.notEqual(fromEnv.MONO_MODEL_PROFILES_FILE, envProfile);
  assert.equal(fs.existsSync(fromEnv.MONO_MODEL_PROFILES_FILE), false);
  const envProbe = probeActive(fromEnv);
  assert.deepEqual(envProbe.active, { name: null, roles: {}, problem: null });

  // Path 2: MONO_MODEL_PROFILES_FILE is unset, active profile sits in default ~/.mono/model-profiles.json (and state root).
  const fromHome = verificationEnvironment({
    PATH: process.env.PATH,
    HOME: fakeHome,
    MONO_WORKFLOW_STATE_ROOT: fakeState,
  });
  assert.ok(fromHome.MONO_MODEL_PROFILES_FILE);
  assert.equal(fs.existsSync(fromHome.MONO_MODEL_PROFILES_FILE), false);
  const homeProbe = probeActive(fromHome);
  assert.deepEqual(homeProbe.active, { name: null, roles: {}, problem: null });

  // Live (non-verification) launches still read personal profiles from both env var and default home path.
  const liveFromEnv = probeActive({ PATH: process.env.PATH, HOME: fakeHome, MONO_MODEL_PROFILES_FILE: envProfile });
  assert.equal(liveFromEnv.file, envProfile);
  assert.equal(liveFromEnv.active.name, 'personal');
  assert.equal(liveFromEnv.active.roles.qa.model, 'gpt-fixture');

  const liveFromHome = probeActive({ PATH: process.env.PATH, HOME: fakeHome });
  assert.equal(liveFromHome.file, homeProfile);
  assert.equal(liveFromHome.active.name, 'personal');
  assert.equal(liveFromHome.active.roles.qa.model, 'gpt-fixture');
});

test('MONO-1519: host-entry install and verify keep Antigravity opt-in (--agy, --host agy, existing entry) and --no-agy always wins', t => {
  const makeCleanHome = prefix => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const home = path.join(tmp, 'home');
    const claudeDir = path.join(home, '.claude');
    const relDir = path.join(home, '.mono/releases', '1'.repeat(40));
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(path.join(relDir, 'skills/delivery'), { recursive: true });
    fs.writeFileSync(path.join(relDir, 'VERSION'), '1.0.0\n');
    fs.writeFileSync(path.join(relDir, 'skills/delivery/SKILL.md'), '# delivery\n');
    atomicJson(path.join(claudeDir, 'settings.json'), {});
    atomicJson(currentPointerPath(home), {
      schema: 1, operationSequence: 1, version: '1.0.0', tag: 'v1.0.0',
      commit: '1'.repeat(40), packRoot: relDir, updatedAt: new Date().toISOString(),
    });
    return { tmp, home, claudeDir };
  };
  const runCli = (home, args) => {
    const out = spawnSync(process.execPath, [HOST_ENTRY_CLI, ...args], {
      env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: '' },
      encoding: 'utf8',
    });
    return { status: out.status, json: JSON.parse(out.stdout), stderr: out.stderr };
  };

  // 1. Clean HOME without Antigravity: install creates no ~/.gemini, verify passes without error.
  const clean = makeCleanHome('mono-1519-clean-');
  const cleanInstall = runCli(clean.home, ['install', '--home', clean.home]);
  assert.equal(cleanInstall.status, 0);
  assert.equal(cleanInstall.json.ok, true);
  assert.equal(cleanInstall.json.claude.length, 1);
  assert.equal('agy' in cleanInstall.json, false);
  assert.equal(fs.existsSync(path.join(clean.home, '.gemini')), false, 'clean install must not create ~/.gemini');

  const cleanVerify = runCli(clean.home, ['verify', '--home', clean.home]);
  assert.equal(cleanVerify.status, 0);
  assert.equal(cleanVerify.json.ok, true);
  assert.equal('agy' in cleanVerify.json, false);

  // verify --agy and verify --host agy fail when Antigravity entrypoint is absent.
  assert.equal(runCli(clean.home, ['verify', '--home', clean.home, '--agy']).status, 1);
  assert.equal(runCli(clean.home, ['verify', '--home', clean.home, '--host', 'agy']).status, 1);

  // --no-agy wins over --agy and --host agy on both install and verify.
  const noAgyOverFlag = runCli(clean.home, ['install', '--home', clean.home, '--agy', '--no-agy']);
  assert.equal(noAgyOverFlag.status, 0);
  assert.equal('agy' in noAgyOverFlag.json, false);
  assert.equal(fs.existsSync(path.join(clean.home, '.gemini')), false);

  const noAgyOverHost = runCli(clean.home, ['install', '--home', clean.home, '--host', 'agy', '--no-agy']);
  assert.equal(noAgyOverHost.status, 0);
  assert.equal(fs.existsSync(path.join(clean.home, '.gemini')), false);

  assert.equal(runCli(clean.home, ['verify', '--home', clean.home, '--agy', '--no-agy']).status, 0);
  assert.equal(runCli(clean.home, ['verify', '--home', clean.home, '--host', 'agy', '--no-agy']).status, 0);

  // 2. Explicit --agy installs Antigravity entrypoint, and once installed both install and verify without flags include it.
  const withAgy = makeCleanHome('mono-1519-agy-');
  const agyInstall = runCli(withAgy.home, ['install', '--home', withAgy.home, '--agy']);
  assert.equal(agyInstall.status, 0);
  assert.equal(agyInstall.json.ok, true);
  assert.equal(agyInstall.json.agy?.outcome, 'installed');
  assert.equal(fs.existsSync(agyEntryResolverPath(withAgy.home)), true);

  // Default verify (no flags) now sees and verifies the installed Antigravity entrypoint.
  const verifyAuto = runCli(withAgy.home, ['verify', '--home', withAgy.home]);
  assert.equal(verifyAuto.status, 0);
  assert.equal(verifyAuto.json.ok, true);
  assert.equal(verifyAuto.json.agy?.entryInstalled, true);

  // Deleting resolve.mjs breaks default verify (no flags), --no-agy still passes, and default install (no flags) repairs it.
  fs.rmSync(agyEntryResolverPath(withAgy.home));
  const brokenVerify = runCli(withAgy.home, ['verify', '--home', withAgy.home]);
  assert.equal(brokenVerify.status, 1);
  assert.equal(brokenVerify.json.agy?.entryInstalled, false);
  assert.equal(runCli(withAgy.home, ['verify', '--home', withAgy.home, '--no-agy']).status, 0);

  const repairedInstall = runCli(withAgy.home, ['install', '--home', withAgy.home]);
  assert.equal(repairedInstall.status, 0);
  assert.equal(repairedInstall.json.agy?.outcome, 'updated');
  assert.equal(runCli(withAgy.home, ['verify', '--home', withAgy.home]).status, 0);

  // 3. Explicit --host agy installs only Antigravity entrypoint.
  const hostAgy = makeCleanHome('mono-1519-host-agy-');
  const hostAgyInstall = runCli(hostAgy.home, ['install', '--home', hostAgy.home, '--host', 'agy']);
  assert.equal(hostAgyInstall.status, 0);
  assert.equal(hostAgyInstall.json.host, 'agy');
  assert.equal(hostAgyInstall.json.outcome, 'installed');
  assert.equal(fs.existsSync(agyEntryResolverPath(hostAgy.home)), true);
});

test('MONO-1519 R1 #1: install --host claude --agy installs both Claude and Antigravity and matches verify, while --no-agy wins', t => {
  const makeCleanHome = prefix => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const home = path.join(tmp, 'home');
    const claudeDir = path.join(home, '.claude');
    const relDir = path.join(home, '.mono/releases', '1'.repeat(40));
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(path.join(relDir, 'skills/delivery'), { recursive: true });
    fs.writeFileSync(path.join(relDir, 'VERSION'), '1.0.0\n');
    fs.writeFileSync(path.join(relDir, 'skills/delivery/SKILL.md'), '# delivery\n');
    atomicJson(path.join(claudeDir, 'settings.json'), {});
    atomicJson(currentPointerPath(home), {
      schema: 1, operationSequence: 1, version: '1.0.0', tag: 'v1.0.0',
      commit: '1'.repeat(40), packRoot: relDir, updatedAt: new Date().toISOString(),
    });
    return { tmp, home };
  };
  const runCli = (home, args) => {
    const out = spawnSync(process.execPath, [HOST_ENTRY_CLI, ...args], {
      env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: '' },
      encoding: 'utf8',
    });
    return { status: out.status, json: JSON.parse(out.stdout), stderr: out.stderr };
  };

  const both = makeCleanHome('mono-1519-r1-claude-agy-');
  const inst = runCli(both.home, ['install', '--home', both.home, '--host', 'claude', '--agy']);
  assert.equal(inst.status, 0);
  assert.equal(inst.json.ok, true);
  assert.equal(inst.json.claude.length, 1);
  assert.equal(inst.json.agy?.outcome, 'installed');
  assert.equal(fs.existsSync(agyEntryResolverPath(both.home)), true);

  const ver = runCli(both.home, ['verify', '--home', both.home, '--host', 'claude', '--agy']);
  assert.equal(ver.status, 0);
  assert.equal(ver.json.ok, true);
  assert.equal(ver.json.agy?.entryInstalled, true);

  const suppressed = makeCleanHome('mono-1519-r1-claude-no-agy-');
  const instNoAgy = runCli(suppressed.home, ['install', '--home', suppressed.home, '--host', 'claude', '--agy', '--no-agy']);
  assert.equal(instNoAgy.status, 0);
  assert.equal(instNoAgy.json.claude.length, 1);
  assert.equal('agy' in instNoAgy.json, false);
  assert.equal(fs.existsSync(path.join(suppressed.home, '.gemini')), false);
  assert.equal(runCli(suppressed.home, ['verify', '--home', suppressed.home, '--host', 'claude', '--agy', '--no-agy']).status, 0);
});

test('MONO-1519 R1 #2: mono-entry distinguishes absent, foreign, and own/corrupted states across verify and install', t => {
  const makeCleanHome = prefix => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const home = path.join(tmp, 'home');
    const claudeDir = path.join(home, '.claude');
    const relDir = path.join(home, '.mono/releases', '1'.repeat(40));
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(path.join(relDir, 'skills/delivery'), { recursive: true });
    fs.writeFileSync(path.join(relDir, 'VERSION'), '1.0.0\n');
    fs.writeFileSync(path.join(relDir, 'skills/delivery/SKILL.md'), '# delivery\n');
    atomicJson(path.join(claudeDir, 'settings.json'), {});
    atomicJson(currentPointerPath(home), {
      schema: 1, operationSequence: 1, version: '1.0.0', tag: 'v1.0.0',
      commit: '1'.repeat(40), packRoot: relDir, updatedAt: new Date().toISOString(),
    });
    return { tmp, home };
  };
  const runCli = (home, args) => {
    const out = spawnSync(process.execPath, [HOST_ENTRY_CLI, ...args], {
      env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: '' },
      encoding: 'utf8',
    });
    return { status: out.status, json: JSON.parse(out.stdout), stderr: out.stderr };
  };

  // 1. Corrupted entry.json ('{'): verify without flags fails (exit 1), install without flags backs up & reinstalls (0.113.0 behavior).
  const corrupted = makeCleanHome('mono-1519-r1-corrupted-');
  assert.equal(runCli(corrupted.home, ['install', '--home', corrupted.home, '--agy']).status, 0);
  const entryDir = agyEntryDir(corrupted.home);
  fs.writeFileSync(path.join(entryDir, 'entry.json'), '{');

  const verifyCorrupted = runCli(corrupted.home, ['verify', '--home', corrupted.home]);
  assert.equal(verifyCorrupted.status, 1, 'corrupted entry.json must fail verify without flags');
  assert.equal(verifyCorrupted.json.ok, false);
  assert.equal(verifyCorrupted.json.agy?.entryInstalled, false);
  assert.equal(runCli(corrupted.home, ['verify', '--home', corrupted.home, '--no-agy']).status, 0);

  const installCorrupted = runCli(corrupted.home, ['install', '--home', corrupted.home]);
  assert.equal(installCorrupted.status, 0);
  assert.equal(installCorrupted.json.agy?.outcome, 'installed');
  assert.ok(installCorrupted.json.agy?.backupDir, 'corrupted dir preserved as backup like 0.113.0');
  assert.equal(fs.readFileSync(path.join(installCorrupted.json.agy.backupDir, 'entry.json'), 'utf8'), '{');
  assert.equal(runCli(corrupted.home, ['verify', '--home', corrupted.home]).status, 0);

  // Incomplete metadata ({}) and missing entry.json beside Mono's plugin.json are also treated as corrupted.
  fs.writeFileSync(path.join(entryDir, 'entry.json'), '{}\n');
  assert.equal(runCli(corrupted.home, ['verify', '--home', corrupted.home]).status, 1);
  fs.rmSync(path.join(entryDir, 'entry.json'));
  assert.equal(runCli(corrupted.home, ['verify', '--home', corrupted.home]).status, 1);

  // 2. Foreign entry.json: verify skips without error, install skips without modifying or backing up.
  const foreignEntry = makeCleanHome('mono-1519-r1-foreign-entry-');
  const foreignEntryDir = agyEntryDir(foreignEntry.home);
  fs.mkdirSync(foreignEntryDir, { recursive: true });
  fs.writeFileSync(path.join(foreignEntryDir, 'entry.json'), JSON.stringify({ source: 'other/plugin', name: 'mono-entry', host: 'agy' }));
  fs.writeFileSync(path.join(foreignEntryDir, 'custom.txt'), 'keep\n');

  const instForeign1 = runCli(foreignEntry.home, ['install', '--home', foreignEntry.home]);
  assert.equal(instForeign1.status, 0);
  assert.equal('agy' in instForeign1.json, false);
  assert.equal(fs.readFileSync(path.join(foreignEntryDir, 'custom.txt'), 'utf8'), 'keep\n');
  assert.equal(fs.readdirSync(path.dirname(foreignEntryDir)).filter(n => n.startsWith('mono-entry.backup-')).length, 0);
  const verForeign1 = runCli(foreignEntry.home, ['verify', '--home', foreignEntry.home]);
  assert.equal(verForeign1.status, 0);
  assert.equal('agy' in verForeign1.json, false);

  // 3. Foreign plugin.json without entry.json: verify skips without error, install skips without touching.
  const foreignPlugin = makeCleanHome('mono-1519-r1-foreign-plugin-');
  const foreignPluginDir = agyEntryDir(foreignPlugin.home);
  fs.mkdirSync(foreignPluginDir, { recursive: true });
  fs.writeFileSync(path.join(foreignPluginDir, 'plugin.json'), JSON.stringify({ name: 'other-plugin', version: '1.0.0', description: 'Third-party plugin' }));

  const instForeign2 = runCli(foreignPlugin.home, ['install', '--home', foreignPlugin.home]);
  assert.equal(instForeign2.status, 0);
  assert.equal('agy' in instForeign2.json, false);
  assert.equal(fs.existsSync(path.join(foreignPluginDir, 'entry.json')), false);
  const verForeign2 = runCli(foreignPlugin.home, ['verify', '--home', foreignPlugin.home]);
  assert.equal(verForeign2.status, 0);
  assert.equal('agy' in verForeign2.json, false);
});

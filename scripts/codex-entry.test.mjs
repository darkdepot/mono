import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { atomicJson, readJson } from './runtime.mjs';
import { bindingFilePath, bindingKey, resolveOrBindPackRoot } from './pack-releases.mjs';
import { envWithoutPackRoot, resolveNativeBin } from './mono-parity.mjs';
import { releaseNotes } from './release-notes.mjs';
import { publishPackRelease } from './pack-release.mjs';
import {
  BOUND_PACK_ENV,
  CODEX_ENTRY_VERSION,
  CODEX_THREAD_ENV,
  codexEntryDir,
  codexEntryResolverPath,
  currentPointerPath,
  inspectCodexEntry,
  inspectLegacyCodexCache,
  installCodexStableEntry,
  isChatGptOrCodexProcess,
  isVerifiedCodexEntryDir,
  releasesRootDir,
  resolveCodexSkill,
  resolveCodexTaskPack,
} from './codex-entry.mjs';

const CODEX_ENTRY_SCRIPT = fileURLToPath(new URL('./codex-entry.mjs', import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(CODEX_ENTRY_SCRIPT), '..');

function makeIsolatedCodexHome(t, prefix = 'mono-codex-entry-') {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const codexHome = path.join(tmp, 'codex-profile');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });

  const makeReleaseDir = (version, commit) => {
    const dir = path.join(home, '.mono/releases', commit);
    fs.mkdirSync(path.join(dir, 'skills/ship'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'VERSION'), `${version}\n`);
    fs.writeFileSync(path.join(dir, 'skills/ship/SKILL.md'), `# ship v${version}\n`);
    return { version, commit, packRoot: dir };
  };
  const r11 = makeReleaseDir('1.1.0', 'a'.repeat(40));
  const r12 = makeReleaseDir('1.2.0', 'b'.repeat(40));

  // Seed legacy Codex plugin cache at v1.1.0 + config.toml to prove normal updates never mutate or delete it.
  const legacyCache11 = path.join(codexHome, 'plugins/cache/mono-marketplace/mono/1.1.0');
  fs.mkdirSync(path.join(legacyCache11, 'skills/ship'), { recursive: true });
  fs.writeFileSync(path.join(legacyCache11, 'VERSION'), '1.1.0\n');
  fs.writeFileSync(path.join(legacyCache11, 'skills/ship/SKILL.md'), '# legacy ship v1.1.0\n');
  const configToml = '[marketplaces.mono-marketplace]\nsource_type = "git"\nsource = "https://github.com/darkdepot/mono.git"\nref = "v1.1.0"\n';
  fs.writeFileSync(path.join(codexHome, 'config.toml'), configToml);

  const switchPointer = (rel, operationSequence) => {
    atomicJson(currentPointerPath(home), {
      schema: 1,
      operationSequence,
      version: rel.version,
      tag: `v${rel.version}`,
      commit: rel.commit,
      packRoot: rel.packRoot,
      updatedAt: new Date().toISOString(),
    });
  };
  return { tmp, home, codexHome, r11, r12, legacyCache11, configToml, makeReleaseDir, switchPointer };
}

test('MONO-1089 PR2: plugin manifest version is decoupled from bundle VERSION in validate-plugin, releaseNotes and pack-release', t => {
  const nativeEnv = resolveNativeBin({ label: 'codex-entry' });
  const checkPlugin = (dir) => {
    if (!nativeEnv.bin) return null;
    const res = spawnSync(nativeEnv.bin, ['validate-plugin', '--root', dir], { env: envWithoutPackRoot(), encoding: 'utf8' });
    return res.status === 0 ? [] : res.stderr.trim().split('\n').filter(Boolean);
  };
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-decouple-ver-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const stateRoot = path.join(tmp, 'state');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('remote', 'add', 'origin', 'https://github.com/darkdepot/mono.git');

  fs.mkdirSync(path.join(repo, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.codex-plugin'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'skills/ship'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'VERSION'), '0.76.0\n');
  fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), '## [0.76.0]\n\n- Decoupled release.\n');
  fs.writeFileSync(path.join(repo, 'skills/ship/SKILL.md'), '# ship\n');
  atomicJson(path.join(repo, '.agents/mono-workflow.config.json'), { orchestration: { delivery: { releaseVerification: false } } });
  for (const dir of ['.claude-plugin', '.codex-plugin']) {
    atomicJson(path.join(repo, dir, 'plugin.json'), { name: 'mono', version: '1.0.0', skills: './skills/' });
  }
  if (nativeEnv.bin) assert.deepEqual(checkPlugin(repo), [], 'validate-plugin must accept plugin entrypoint version != bundle VERSION');

  git('add', '.');
  git('commit', '-qm', 'v0.76.0');
  git('tag', 'v0.76.0');
  assert.match(releaseNotes(repo, 'v0.76.0'), /Decoupled release/);

  const pub = publishPackRelease({
    root: stateRoot, repo, tag: 'v0.76.0', push: false,
    gh: () => '[]',
  });
  assert.equal(pub.ok, true);

  atomicJson(path.join(repo, '.codex-plugin/plugin.json'), { name: 'mono', version: 'bad', skills: './skills/' });
  if (nativeEnv.bin) assert.match(checkPlugin(repo).join('\n'), /version must be valid semver/);
});

test('MONO-1089 PR2: independent CODEX_HOME serves CLI, Desktop/ChatGPT and Linear side-by-side with self-contained resolver and same-CODEX_HOME deferral', t => {
  const f = makeIsolatedCodexHome(t);
  f.switchPointer(f.r11, 1);

  // Cheap (d): Before install, inspectCodexEntry must NOT claim usesPointer=true even when current.json is valid.
  const before = inspectCodexEntry({ home: f.home, env: { CODEX_HOME: f.codexHome }, processes: () => [] });
  assert.equal(before.codexHome, f.codexHome);
  assert.equal(before.entryInstalled, false);
  assert.equal(before.surfaces.cli.usesPointer, false);
  assert.equal(before.surfaces.desktop.usesPointer, false);
  assert.equal(before.surfaces.linear.usesPointer, false);

  // Cheap (a) + (b): install honors env.CODEX_HOME and writes a self-contained resolve.mjs inside the entry dir (no worktree path).
  const inst = installCodexStableEntry({ home: f.home, env: { CODEX_HOME: f.codexHome }, processes: () => [] });
  assert.equal(inst.outcome, 'installed');
  assert.equal(inst.entryVersion, CODEX_ENTRY_VERSION);
  assert.equal(inst.resolverScript, codexEntryResolverPath(f.codexHome));
  assert.equal(inst.legacyCacheIntact, true);
  assert.equal(fs.readFileSync(path.join(f.codexHome, 'config.toml'), 'utf8'), f.configToml);
  assert.equal(fs.readFileSync(path.join(f.legacyCache11, 'VERSION'), 'utf8').trim(), '1.1.0');

  const skillMd = fs.readFileSync(path.join(codexEntryDir(f.codexHome), 'SKILL.md'), 'utf8');
  const entryMeta = readJson(path.join(codexEntryDir(f.codexHome), 'entry.json'));
  assert.equal(skillMd.includes(REPO_ROOT), false, 'SKILL.md must not embed temporary worktree path');
  assert.equal(entryMeta.resolverScript.includes(REPO_ROOT), false, 'entry.json must not embed temporary worktree path');
  assert.equal(fs.existsSync(codexEntryResolverPath(f.codexHome)), true);

  // Re-running without --update-entrypoint is a no-op when resolver target exists.
  assert.equal(installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] }).outcome, 'unchanged');

  // Cheap (b): If resolver target goes missing, inspect reports not installed and install repairs it automatically.
  fs.rmSync(codexEntryResolverPath(f.codexHome));
  const brokenInspect = inspectCodexEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] });
  assert.equal(brokenInspect.entryInstalled, false);
  assert.equal(brokenInspect.surfaces.cli.usesPointer, false);
  const repaired = installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] });
  assert.equal(repaired.outcome, 'updated');
  assert.equal(fs.existsSync(codexEntryResolverPath(f.codexHome)), true);

  // 2. Start running tasks across all 3 Codex surfaces on v1.1.0.
  const cliRunning = resolveCodexSkill({ home: f.home, codexHome: f.codexHome, surface: 'cli', sessionId: 'cli-task-1', product: 'Mono', skill: 'ship' });
  const deskRunning = resolveCodexSkill({ home: f.home, codexHome: f.codexHome, surface: 'desktop', sessionId: 'desk-task-1', product: 'Mono', skill: 'ship' });
  const linearEnv11 = { [BOUND_PACK_ENV]: f.r11.packRoot };
  const linRunning = resolveCodexSkill({ home: f.home, codexHome: f.codexHome, surface: 'linear', sessionId: 'lin-task-1', env: linearEnv11, skill: 'ship' });
  assert.equal(cliRunning.version, '1.1.0');
  assert.equal(deskRunning.version, '1.1.0');
  assert.equal(linRunning.version, '1.1.0');

  // 3. Switch active release pointer to v1.2.0 while ChatGPT runs; running tasks stay on 1.1.0, new tasks take 1.2.0.
  f.switchPointer(f.r12, 2);
  const cliStill11 = resolveCodexSkill({ home: f.home, codexHome: f.codexHome, surface: 'cli', sessionId: 'cli-task-1', product: 'Mono', skill: 'ship' });
  const deskStill11 = resolveCodexSkill({ home: f.home, codexHome: f.codexHome, surface: 'desktop', sessionId: 'desk-task-1', product: 'Mono', skill: 'ship' });
  const linStill11 = resolveCodexSkill({ home: f.home, codexHome: f.codexHome, surface: 'linear', sessionId: 'lin-task-1', env: {}, skill: 'ship' });
  assert.equal(cliStill11.version, '1.1.0');
  assert.equal(deskStill11.version, '1.1.0');
  assert.equal(linStill11.version, '1.1.0');

  const cliNew = resolveCodexSkill({ home: f.home, codexHome: f.codexHome, surface: 'cli', sessionId: 'cli-task-2', product: 'Mono', skill: 'ship' });
  const deskNew = resolveCodexSkill({ home: f.home, codexHome: f.codexHome, surface: 'desktop', sessionId: 'desk-task-2', product: 'Mono', skill: 'ship' });
  const linNew = resolveCodexSkill({ home: f.home, codexHome: f.codexHome, surface: 'linear', sessionId: 'lin-task-2', env: {}, skill: 'ship' });
  assert.equal(cliNew.version, '1.2.0');
  assert.equal(deskNew.version, '1.2.0');
  assert.equal(linNew.version, '1.2.0');
  assert.equal(fs.readFileSync(path.join(f.codexHome, 'config.toml'), 'utf8'), f.configToml);

  // Cheap (c): --update-entrypoint defers ONLY when Codex/ChatGPT of the SAME CODEX_HOME is running.
  const defaultChatGptProcs = () => [{ pid: 77777, state: 'S', command: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT' }];
  const otherProfileCodexProcs = () => [{ pid: 77778, state: 'S', command: 'codex exec', env: { CODEX_HOME: path.join(f.tmp, 'other-codex') } }];
  const sameProfileCodexProcs = () => [{ pid: 77779, state: 'S', command: 'codex exec', env: { CODEX_HOME: f.codexHome } }];
  assert.equal(isChatGptOrCodexProcess(defaultChatGptProcs()[0].command), true);

  // Unrelated default ChatGPT.app or another CODEX_HOME must NOT defer updating isolated f.codexHome.
  assert.equal(installCodexStableEntry({ home: f.home, codexHome: f.codexHome, updateEntrypoint: true, processes: defaultChatGptProcs }).outcome, 'updated');
  assert.equal(installCodexStableEntry({ home: f.home, codexHome: f.codexHome, updateEntrypoint: true, processes: otherProfileCodexProcs }).outcome, 'updated');
  // Same CODEX_HOME running DOES defer.
  assert.equal(installCodexStableEntry({ home: f.home, codexHome: f.codexHome, updateEntrypoint: true, processes: sameProfileCodexProcs }).outcome, 'deferred');
  // Default ~/.codex under f.home DOES defer when ChatGPT.app runs on default home.
  assert.equal(installCodexStableEntry({ home: f.home, env: {}, updateEntrypoint: true, processes: defaultChatGptProcs }).outcome, 'deferred');

  // inspectCodexEntry reports installed + usesPointer=true + same-profile running state.
  const info = inspectCodexEntry({ home: f.home, env: { CODEX_HOME: f.codexHome }, processes: sameProfileCodexProcs });
  assert.equal(info.entryInstalled, true);
  assert.equal(info.activeRelease.version, '1.2.0');
  assert.equal(info.chatGptRunning, true);
  assert.equal(info.surfaces.cli.usesPointer, true);
  assert.equal(info.surfaces.desktop.usesPointer, true);
  assert.equal(info.surfaces.linear.usesPointer, true);
});

test('Blocker 1 regression: install over unknown user skills/mono-entry moves it to a timestamped backup and never deletes user contents', t => {
  const f = makeIsolatedCodexHome(t, 'mono-codex-b1-');
  const userDir = codexEntryDir(f.codexHome);
  fs.mkdirSync(path.join(userDir, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(userDir, 'SKILL.md'), '# my custom user skill\n');
  fs.writeFileSync(path.join(userDir, 'notes/keep.txt'), 'precious user data\n');

  const inst = installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] });
  assert.equal(inst.outcome, 'installed');
  assert.ok(inst.backupDir, 'must return timestamped backupDir for unknown existing dir');
  assert.match(path.basename(inst.backupDir), /^mono-entry\.backup-/);
  assert.equal(fs.readFileSync(path.join(inst.backupDir, 'SKILL.md'), 'utf8'), '# my custom user skill\n');
  assert.equal(fs.readFileSync(path.join(inst.backupDir, 'notes/keep.txt'), 'utf8'), 'precious user data\n');
  assert.equal(readJson(path.join(userDir, 'entry.json')).source, 'darkdepot/mono');

  // Subsequent update of our OWN marked install replaces cleanly without creating another backup.
  const upd = installCodexStableEntry({ home: f.home, codexHome: f.codexHome, updateEntrypoint: true, processes: () => [] });
  assert.equal(upd.outcome, 'updated');
  assert.equal(upd.backupDir, undefined);
  assert.equal(fs.existsSync(inst.backupDir), true, 'original user backup remains preserved');
});

test('Blocker 2 regression: launch without --session-id pins session via CODEX_THREAD_ID across pointer switch (API + standalone resolve.mjs)', t => {
  const f = makeIsolatedCodexHome(t, 'mono-codex-b2-');
  f.switchPointer(f.r11, 1);
  installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] });
  const standalone = codexEntryResolverPath(f.codexHome);

  // API without sessionId falls back to CODEX_THREAD_ID.
  const first = resolveCodexSkill({
    home: f.home, codexHome: f.codexHome, surface: 'cli', product: 'Mono', skill: 'ship',
    env: { [CODEX_THREAD_ENV]: 'thread-api-1' },
  });
  assert.equal(first.version, '1.1.0');
  assert.equal(first.sessionId, 'thread-api-1');

  // Installed standalone resolve.mjs without --session-id also falls back to CODEX_THREAD_ID.
  const runStandalone = (args, extraEnv = {}) => JSON.parse(spawnSync(process.execPath, [standalone, ...args], {
    env: { ...process.env, HOME: f.home, CODEX_HOME: f.codexHome, ...extraEnv },
    encoding: 'utf8',
  }).stdout);

  const cliFirst = runStandalone(['resolve', '--home', f.home, '--surface', 'cli', '--product', 'Mono', '--skill', 'ship'], { [CODEX_THREAD_ENV]: 'thread-cli-1' });
  assert.equal(cliFirst.code, 0);
  assert.equal(cliFirst.version, '1.1.0');
  assert.equal(cliFirst.sessionId, 'thread-cli-1');

  // Switch pointer to 1.2.0.
  f.switchPointer(f.r12, 2);

  // Both threads WITHOUT --session-id stay pinned on 1.1.0!
  const second = resolveCodexSkill({
    home: f.home, codexHome: f.codexHome, surface: 'cli', product: 'Mono', skill: 'ship',
    env: { [CODEX_THREAD_ENV]: 'thread-api-1' },
  });
  assert.equal(second.version, '1.1.0');
  assert.equal(second.source, 'session-binding');

  const cliSecond = runStandalone(['resolve', '--home', f.home, '--surface', 'cli', '--product', 'Mono', '--skill', 'ship'], { [CODEX_THREAD_ENV]: 'thread-cli-1' });
  assert.equal(cliSecond.code, 0);
  assert.equal(cliSecond.version, '1.1.0');
  assert.equal(cliSecond.source, 'session-binding');

  // A new CODEX_THREAD_ID picks up 1.2.0.
  const cliNewThread = runStandalone(['resolve', '--home', f.home, '--surface', 'cli', '--product', 'Mono', '--skill', 'ship'], { [CODEX_THREAD_ENV]: 'thread-cli-2' });
  assert.equal(cliNewThread.code, 0);
  assert.equal(cliNewThread.version, '1.2.0');
});

test('Blocker 3 regression: inherited and legacy-cache branches always return the first writer winning binding under concurrent start', async t => {
  const f = makeIsolatedCodexHome(t, 'mono-codex-b3-');
  const legacyCache12 = path.join(f.codexHome, 'plugins/cache/mono-marketplace/mono/1.2.0');
  fs.mkdirSync(path.join(legacyCache12, 'skills/ship'), { recursive: true });
  fs.writeFileSync(path.join(legacyCache12, 'VERSION'), '1.2.0\n');
  fs.writeFileSync(path.join(legacyCache12, 'skills/ship/SKILL.md'), '# legacy ship v1.2.0\n');

  // 1. Inherited branch when a prior binding already exists -> returns winning binding (1.1.0), NOT newer env (1.2.0).
  f.switchPointer(f.r11, 1);
  const win1 = resolveCodexTaskPack({ home: f.home, codexHome: f.codexHome, sessionId: 'race-inherited-pre', product: 'Mono', env: { [BOUND_PACK_ENV]: f.r11.packRoot } });
  const lose1 = resolveCodexTaskPack({ home: f.home, codexHome: f.codexHome, sessionId: 'race-inherited-pre', product: 'Mono', env: { [BOUND_PACK_ENV]: f.r12.packRoot } });
  assert.equal(win1.version, '1.1.0');
  assert.equal(lose1.version, '1.1.0');
  assert.equal(lose1.packRoot, win1.packRoot);

  // 2. Real multi-process concurrent start race on inherited branch (one process passes r11, another passes r12 simultaneously).
  const runAsync = (args, extraEnv) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CODEX_ENTRY_SCRIPT, ...args], {
      env: { ...process.env, HOME: f.home, CODEX_HOME: f.codexHome, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${code}: ${out} ${err}`)));
  });

  const inheritedRace = await Promise.all([
    runAsync(['resolve', '--home', f.home, '--codex-home', f.codexHome, '--session-id', 'race-inh-mp', '--product', 'Mono'], { [BOUND_PACK_ENV]: f.r11.packRoot }),
    runAsync(['resolve', '--home', f.home, '--codex-home', f.codexHome, '--session-id', 'race-inh-mp', '--product', 'Mono'], { [BOUND_PACK_ENV]: f.r12.packRoot }),
    runAsync(['resolve', '--home', f.home, '--codex-home', f.codexHome, '--session-id', 'race-inh-mp', '--product', 'Mono'], { [BOUND_PACK_ENV]: f.r11.packRoot }),
    runAsync(['resolve', '--home', f.home, '--codex-home', f.codexHome, '--session-id', 'race-inh-mp', '--product', 'Mono'], { [BOUND_PACK_ENV]: f.r12.packRoot }),
  ]);
  const inhVersions = new Set(inheritedRace.map(r => r.version));
  const inhRoots = new Set(inheritedRace.map(r => r.packRoot));
  assert.equal(inhVersions.size, 1, `all concurrent inherited callers must see one winning version, got ${[...inhVersions]}`);
  assert.equal(inhRoots.size, 1);

  // 3. Real multi-process concurrent start race on legacy-cache branch (without current.json, competing codex homes/env).
  fs.rmSync(currentPointerPath(f.home));
  const altLegacyCodex = path.join(f.tmp, 'codex-legacy-b');
  const altCache12 = path.join(altLegacyCodex, 'plugins/cache/mono-marketplace/mono/1.2.0');
  fs.mkdirSync(path.join(altCache12, 'skills/ship'), { recursive: true });
  fs.writeFileSync(path.join(altCache12, 'VERSION'), '1.2.0\n');
  fs.writeFileSync(path.join(altCache12, 'skills/ship/SKILL.md'), '# legacy ship v1.2.0\n');

  const legacyRace = await Promise.all([
    runAsync(['resolve', '--home', f.home, '--codex-home', f.codexHome, '--profile', 'shared-prof', '--session-id', 'race-leg-mp', '--product', 'Mono'], {}),
    runAsync(['resolve', '--home', f.home, '--codex-home', altLegacyCodex, '--profile', 'shared-prof', '--session-id', 'race-leg-mp', '--product', 'Mono'], {}),
    runAsync(['resolve', '--home', f.home, '--codex-home', f.codexHome, '--profile', 'shared-prof', '--session-id', 'race-leg-mp', '--product', 'Mono'], {}),
    runAsync(['resolve', '--home', f.home, '--codex-home', altLegacyCodex, '--profile', 'shared-prof', '--session-id', 'race-leg-mp', '--product', 'Mono'], {}),
  ]);
  const legVersions = new Set(legacyRace.map(r => r.version));
  const legRoots = new Set(legacyRace.map(r => r.packRoot));
  assert.equal(legVersions.size, 1, `all concurrent legacy callers must see one winning version, got ${[...legVersions]}`);
  assert.equal(legRoots.size, 1);
});

test('Blocker 4 regression: binding key matches #728 shared format exactly so existing #728 binding stays pinned on 1.1.0', t => {
  const f = makeIsolatedCodexHome(t, 'mono-codex-b4-');
  // Create a real #728 binding via pack-releases.mjs resolveOrBindPackRoot at 1.1.0!
  f.switchPointer(f.r11, 1);
  const keyObj = { host: 'codex', profile: f.codexHome, product: 'Mono', sessionId: 'task-728' };
  const bound728 = resolveOrBindPackRoot({ releasesRoot: releasesRootDir(f.home), ...keyObj, legacyFallbackPackRoot: f.r11.packRoot });
  assert.equal(bound728.ok, true);
  assert.equal(bound728.version, '1.1.0');
  assert.equal(fs.existsSync(bindingFilePath(releasesRootDir(f.home), keyObj)), true);
  assert.equal(path.basename(bindingFilePath(releasesRootDir(f.home), keyObj)), `${bindingKey(keyObj).hash}.json`);

  // Active pointer moves to 1.2.0.
  f.switchPointer(f.r12, 2);

  // codex-entry.mjs (any surface) AND installed standalone resolve.mjs MUST resolve pinned 1.1.0, NOT 1.2.0!
  for (const surface of ['cli', 'desktop', 'linear']) {
    const res = resolveCodexSkill({
      home: f.home, codexHome: f.codexHome, surface, product: 'Mono', sessionId: 'task-728', skill: 'ship', env: {},
    });
    assert.equal(res.version, '1.1.0', `surface=${surface} must stay pinned on #728 binding 1.1.0`);
    assert.equal(res.packRoot, f.r11.packRoot);
    assert.equal(res.source, 'session-binding');
  }

  installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] });
  const standaloneOut = JSON.parse(spawnSync(process.execPath, [
    codexEntryResolverPath(f.codexHome), 'resolve', '--home', f.home, '--codex-home', f.codexHome,
    '--surface', 'desktop', '--product', 'Mono', '--session-id', 'task-728', '--skill', 'ship',
  ], { env: { ...process.env, HOME: f.home }, encoding: 'utf8' }).stdout);
  assert.equal(standaloneOut.code, 0);
  assert.equal(standaloneOut.version, '1.1.0');
  assert.equal(standaloneOut.packRoot, f.r11.packRoot);
});

test('Blocker 5 regression: legacy cache without current.json strips inline TOML comments and sorts semver (1.10.0 beats 1.9.0)', t => {
  const f = makeIsolatedCodexHome(t, 'mono-codex-b5-');
  const cacheRoot = path.join(f.codexHome, 'plugins/cache/mono-marketplace/mono');
  fs.rmSync(cacheRoot, { recursive: true, force: true });
  for (const ver of ['1.9.0', '1.10.0', '1.10.0-rc.1']) {
    const dir = path.join(cacheRoot, ver);
    fs.mkdirSync(path.join(dir, 'skills/ship'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'VERSION'), `${ver}\n`);
    fs.writeFileSync(path.join(dir, 'skills/ship/SKILL.md'), `# legacy ship v${ver}\n`);
  }

  // Case A: config.toml has inline comment `ref = "v1.10.0" # pinned`.
  fs.writeFileSync(path.join(f.codexHome, 'config.toml'), [
    '[marketplaces.mono-marketplace] # mono',
    'source_type = "git" # git source',
    'source = "https://github.com/darkdepot/mono.git" # official',
    'ref = "v1.10.0" # pinned',
    '',
  ].join('\n'));
  const inspectedA = inspectLegacyCodexCache(f.codexHome);
  assert.equal(inspectedA.ref, 'v1.10.0');
  assert.equal(inspectedA.active.version, '1.10.0');
  assert.deepEqual(inspectedA.versions.map(v => v.version), ['1.9.0', '1.10.0-rc.1', '1.10.0']);
  const resA = resolveCodexTaskPack({ home: f.home, codexHome: f.codexHome, env: {} });
  assert.equal(resA.source, 'legacy-cache');
  assert.equal(resA.version, '1.10.0');

  // Case B: config.toml has no ref at all -> semver sort still selects 1.10.0 over 1.9.0 (NOT lexicographic 1.9.0).
  fs.rmSync(path.join(f.codexHome, 'config.toml'));
  const inspectedB = inspectLegacyCodexCache(f.codexHome);
  assert.equal(inspectedB.ref, null);
  assert.equal(inspectedB.active.version, '1.10.0');

  // Standalone resolver also picks 1.10.0 with inline TOML comment!
  fs.writeFileSync(path.join(f.codexHome, 'config.toml'), [
    '[marketplaces.mono-marketplace]',
    'source_type = "git"',
    'source = "https://github.com/darkdepot/mono.git"',
    'ref = "v1.10.0" # pinned',
    '',
  ].join('\n'));
  installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] });
  const standaloneOut = JSON.parse(spawnSync(process.execPath, [
    codexEntryResolverPath(f.codexHome), 'resolve', '--home', f.home, '--codex-home', f.codexHome, '--surface', 'cli', '--skill', 'ship',
  ], { env: { ...process.env, HOME: f.home }, encoding: 'utf8' }).stdout);
  assert.equal(standaloneOut.code, 0);
  assert.equal(standaloneOut.version, '1.10.0');

  // Broken current.json still fails closed instead of silently mixing versions.
  atomicJson(currentPointerPath(f.home), { schema: 1, version: '9.9.9', packRoot: path.join(f.tmp, 'missing-release') });
  assert.throws(() => resolveCodexTaskPack({ home: f.home, codexHome: f.codexHome, env: {} }), /отсутствует/);

  // CLI install & inspect honor CODEX_HOME without passing --codex-home.
  f.switchPointer(f.r12, 1);
  const runCli = args => JSON.parse(spawnSync(process.execPath, [CODEX_ENTRY_SCRIPT, ...args], {
    env: { ...process.env, HOME: f.home, CODEX_HOME: f.codexHome }, encoding: 'utf8',
  }).stdout);
  assert.equal(runCli(['install', '--home', f.home]).outcome, 'unchanged');
  const inspected = runCli(['inspect', '--home', f.home]);
  assert.equal(inspected.codexHome, f.codexHome);
  assert.equal(inspected.entryInstalled, true);
  assert.equal(inspected.activeRelease.version, '1.2.0');
});

test('Round 2 regression: symlinked CODEX_HOME (/tmp vs /private/tmp) canonicalizes consistently in resolveCodexTaskPack and installed resolve.mjs', t => {
  const f = makeIsolatedCodexHome(t, 'mono-codex-r2-');
  f.switchPointer(f.r11, 1);
  installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] });
  const standalone = codexEntryResolverPath(f.codexHome);

  // Create a symlink alias (works on both Linux CI and macOS) AND also exercise real /tmp vs /private/tmp on macOS!
  const symlinkAlias = path.join(f.tmp, 'codex-symlink-alias');
  fs.symlinkSync(f.codexHome, symlinkAlias);
  const pairs = [[symlinkAlias, f.codexHome]];
  if (fs.existsSync('/tmp') && fs.realpathSync('/tmp') !== '/tmp') {
    // A profile that does not exist yet: the test only names /tmp, its files stay in TMPDIR.
    const rawCodex = `/tmp/${path.basename(f.tmp)}/codex-profile`;
    const realCodex = path.join(fs.realpathSync('/tmp'), path.relative('/tmp', rawCodex));
    assert.notEqual(rawCodex, realCodex, 'expected /tmp and /private/tmp paths to differ on macOS');
    pairs.push([rawCodex, realCodex]);
  }

  for (let i = 0; i < pairs.length; i++) {
    const [aliasPath, realPath] = pairs[i];
    f.switchPointer(f.r11, 10 + i * 2);

    // 1. API: bind via symlink (/tmp) path at 1.1.0 -> switch pointer to 1.2.0 -> resolve via canonical (/private/tmp) & symlink -> stays 1.1.0!
    const apiSid = `r2-api-${i}`;
    const b1 = resolveCodexSkill({ home: f.home, codexHome: aliasPath, surface: 'cli', product: 'Mono', sessionId: apiSid, skill: 'ship', env: {} });
    assert.equal(b1.version, '1.1.0');
    assert.equal(b1.codexHome, realPath);

    // 2. Installed resolve.mjs: bind via symlink (/tmp) path at 1.1.0!
    const cliSid = `r2-cli-${i}`;
    const runStandalone = (codexPath, sid) => JSON.parse(spawnSync(process.execPath, [
      standalone, 'resolve', '--home', f.home, '--codex-home', codexPath, '--surface', 'cli', '--product', 'Mono', '--session-id', sid, '--skill', 'ship',
    ], { env: { ...process.env, HOME: f.home }, encoding: 'utf8' }).stdout);
    const c1 = runStandalone(aliasPath, cliSid);
    assert.equal(c1.code, 0);
    assert.equal(c1.version, '1.1.0');
    assert.equal(c1.codexHome, realPath);

    // 3. Also test non-existent profile dir under symlinked ancestor!
    const missingAlias = path.join(aliasPath, 'nested-missing-codex');
    const missingReal = path.join(realPath, 'nested-missing-codex');
    const mSid = `r2-missing-${i}`;
    assert.equal(resolveCodexSkill({ home: f.home, codexHome: missingAlias, surface: 'cli', product: 'Mono', sessionId: mSid, skill: 'ship', env: {} }).version, '1.1.0');

    // Switch pointer to 1.2.0!
    f.switchPointer(f.r12, 11 + i * 2);

    // Every canonical & symlink resolution MUST stay pinned on 1.1.0 (never 1.1.0 -> 1.2.0 -> 1.1.0)!
    const b2 = resolveCodexSkill({ home: f.home, codexHome: realPath, surface: 'cli', product: 'Mono', sessionId: apiSid, skill: 'ship', env: {} });
    const b3 = resolveCodexSkill({ home: f.home, codexHome: aliasPath, surface: 'cli', product: 'Mono', sessionId: apiSid, skill: 'ship', env: {} });
    assert.equal(b2.version, '1.1.0');
    assert.equal(b2.packRoot, f.r11.packRoot);
    assert.equal(b3.version, '1.1.0');
    assert.equal(b3.packRoot, f.r11.packRoot);

    const c2 = runStandalone(realPath, cliSid);
    const c3 = runStandalone(aliasPath, cliSid);
    assert.equal(c2.code, 0);
    assert.equal(c2.version, '1.1.0');
    assert.equal(c2.packRoot, f.r11.packRoot);
    assert.equal(c3.code, 0);
    assert.equal(c3.version, '1.1.0');
    assert.equal(c3.packRoot, f.r11.packRoot);

    const m2 = resolveCodexSkill({ home: f.home, codexHome: missingReal, surface: 'cli', product: 'Mono', sessionId: mSid, skill: 'ship', env: {} });
    assert.equal(m2.version, '1.1.0');
    assert.equal(m2.packRoot, f.r11.packRoot);
  }
});

test('MONO-1221: without a release the restore command can be pasted into a shell', t => {
  const f = makeIsolatedCodexHome(t, 'mono-codex-1221-');
  assert.throws(() => resolveCodexTaskPack({ home: f.home, codexHome: path.join(f.tmp, 'empty'), env: {} }), error => {
    const command = error.message.slice(error.message.indexOf('node scripts/'));
    const parsed = spawnSync('bash', ['-n', '-c', command], { encoding: 'utf8' });
    assert.equal(parsed.status, 0, `${command}: ${parsed.stderr}`);
    return true;
  });
});

test('MONO-1133: Codex entrypoint resolves renamed skills bidirectionally across 0.81.0 and new packs and refreshes only verified Mono-owned resolvers', t => {
  const f = makeIsolatedCodexHome(t, 'mono-codex-1133-');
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

  // Foreign mono-entry even WITH a spoofed entry.json must be treated as unknown (backed up, never deleted).
  const entryDir = codexEntryDir(f.codexHome);
  const standalone = codexEntryResolverPath(f.codexHome);
  write(path.join(entryDir, 'SKILL.md'), '# foreign user skill\n');
  write(standalone, '#!/usr/bin/env node\nconsole.log("foreign");\n');
  fs.chmodSync(standalone, 0o755);
  atomicJson(path.join(entryDir, 'entry.json'), {
    schema: 1, name: 'mono-entry', source: 'darkdepot/mono', entryVersion: '1.0.0',
    pointerPath: currentPointerPath(f.home), resolverScript: standalone, installedAt: '2026-12-22T00:00:00.000Z',
  });
  const overForeign = installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] });
  assert.equal(overForeign.outcome, 'installed');
  assert.ok(overForeign.backupDir, 'foreign mono-entry with spoofed entry.json must be backed up, not deleted');
  assert.equal(fs.readFileSync(path.join(overForeign.backupDir, 'SKILL.md'), 'utf8'), '# foreign user skill\n');

  // Verified Mono-owned older entry (matching recorded file digests) refreshes cleanly without backup.
  const meta = readJson(path.join(entryDir, 'entry.json'));
  assert.ok(meta.files?.['SKILL.md']?.startsWith('sha256:'));
  assert.ok(meta.files?.['resolve.mjs']?.startsWith('sha256:'));
  atomicJson(path.join(entryDir, 'entry.json'), { ...meta, entryVersion: '1.0.0' });
  const refreshed = installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] });
  assert.equal(refreshed.outcome, 'updated');
  assert.equal(refreshed.backupDir, undefined);
  assert.equal(refreshed.entryVersion, CODEX_ENTRY_VERSION);
  assert.equal(installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] }).outcome, 'unchanged');

  // MONO-1221: a 1.0.0 entry has no digests; it is recognized by its original text, not by today's description.
  const oldDir = path.join(f.tmp, 'entry-1.0.0');
  write(path.join(oldDir, 'SKILL.md'), fs.readFileSync(path.join(entryDir, 'SKILL.md'), 'utf8').replaceAll(CODEX_ENTRY_VERSION, '1.0.0')
    .replace(/^description: .*$/m, 'description: Stable Mono entrypoint for Codex and ChatGPT; resolves active release from current.json or task binding without restarting the app.'));
  const { files, ...oldMeta } = readJson(path.join(entryDir, 'entry.json'));
  atomicJson(path.join(oldDir, 'entry.json'), { ...oldMeta, entryVersion: '1.0.0' });
  assert.equal(isVerifiedCodexEntryDir(oldDir, { allowMissingResolver: true }), true);

  const runStandalone = (packRoot, skill) => {
    const out = spawnSync(process.execPath, [
      standalone, 'resolve', '--home', f.home, '--codex-home', f.codexHome, '--no-bind', '--skill', skill,
    ], { env: { ...process.env, HOME: f.home, [BOUND_PACK_ENV]: packRoot }, encoding: 'utf8' });
    assert.equal(out.status, 0, `${skill} on ${packRoot}: ${out.stderr} ${out.stdout}`);
    return JSON.parse(out.stdout);
  };

  // 1. Pinned 0.81.0 pack resolves new skill names (`delivery`, `implementation`, `orchestrator`).
  for (const [requested, expectedDir] of [['delivery', 'deliver'], ['implementation', 'implement'], ['orchestrator', 'orchestrate']]) {
    const expectedPath = path.join(pack081, 'skills', expectedDir, 'SKILL.md');
    const api = resolveCodexSkill({ home: f.home, codexHome: f.codexHome, bind: false, skill: requested, env: { [BOUND_PACK_ENV]: pack081 } });
    assert.equal(api.skillPath, expectedPath);
    const cli = runStandalone(pack081, requested);
    assert.equal(cli.skillPath, expectedPath);
  }

  // 2. New pack resolves old skill names (`deliver`, `implement`, `orchestrate`, `check`, `code-review`, `preflight`).
  for (const [requested, expectedDir] of [
    ['deliver', 'delivery'], ['implement', 'implementation'], ['orchestrate', 'orchestrator'],
    ['check', 'review'], ['code-review', 'review'], ['preflight', 'delivery'],
  ]) {
    const expectedPath = path.join(packNew, 'skills', expectedDir, 'SKILL.md');
    const api = resolveCodexSkill({ home: f.home, codexHome: f.codexHome, bind: false, skill: requested, env: { [BOUND_PACK_ENV]: packNew } });
    assert.equal(api.skillPath, expectedPath);
    const cli = runStandalone(packNew, requested);
    assert.equal(cli.skillPath, expectedPath);
  }
});

test('MONO-1295: Codex entrypoint refreshes pointerPath when ~/.mono moves without legacy ~/.mono-agent-workflow link', t => {
  const f = makeIsolatedCodexHome(t, 'mono-codex-1295-');
  // Start on a legacy ~/.mono-agent-workflow layout (as in 0.93.1 before move).
  const legacyMono = path.join(f.home, '.mono-agent-workflow');
  const nextMono = path.join(f.home, '.mono');
  fs.renameSync(nextMono, legacyMono);
  const legacyPackRoot = path.join(legacyMono, 'releases', f.r11.commit);
  atomicJson(path.join(legacyMono, 'releases/current.json'), {
    schema: 1, sequence: 1, version: f.r11.version, tag: f.r11.tag, commit: f.r11.commit, packRoot: legacyPackRoot,
  });

  const first = installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] });
  assert.equal(first.outcome, 'installed');
  assert.equal(first.pointerPath, path.join(legacyMono, 'releases/current.json'));

  // Move folder onto an external volume with ONLY ~/.mono symlink (no ~/.mono-agent-workflow link)
  // and publish current.json pointing to the release inside the moved folder.
  const externalData = path.join(f.tmp, 'external-disk/MonoData');
  fs.mkdirSync(path.dirname(externalData), { recursive: true });
  fs.renameSync(legacyMono, externalData);
  fs.symlinkSync(externalData, nextMono);
  atomicJson(path.join(externalData, 'releases/current.json'), {
    schema: 1, sequence: 2, version: f.r11.version, tag: f.r11.tag, commit: f.r11.commit,
    packRoot: path.join(externalData, 'releases', f.r11.commit),
  });
  assert.equal(fs.existsSync(path.join(legacyMono, 'releases/current.json')), false);

  const refreshed = installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] });
  const expectedPointer = path.join(externalData, 'releases/current.json');
  assert.equal(refreshed.outcome, 'updated');
  assert.equal(refreshed.pointerPath, expectedPointer);
  assert.equal(fs.existsSync(refreshed.pointerPath), true);

  const entryMeta = readJson(path.join(codexEntryDir(f.codexHome), 'entry.json'));
  const skillMd = fs.readFileSync(path.join(codexEntryDir(f.codexHome), 'SKILL.md'), 'utf8');
  assert.equal(entryMeta.pointerPath, expectedPointer);
  assert.equal(skillMd.includes(expectedPointer), true);
  assert.equal(skillMd.includes('.mono-agent-workflow/releases/current.json'), false);

  // Repeat install with no further path change stays unchanged.
  assert.equal(installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] }).outcome, 'unchanged');

  // Standalone resolver continues resolving the active release through ~/.mono.
  const out = spawnSync(process.execPath, [
    codexEntryResolverPath(f.codexHome), 'resolve', '--home', f.home, '--codex-home', f.codexHome, '--no-bind',
  ], { env: { ...process.env, HOME: f.home }, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr + out.stdout);
  assert.equal(JSON.parse(out.stdout).version, f.r11.version);
});

test('MONO-1487: installing Codex entry over previous 1.3.0 refreshes SKILL.md description and drops removed initiative skill', t => {
  const f = makeIsolatedCodexHome(t, 'mono-codex-1487-');
  const entryDir = codexEntryDir(f.codexHome);
  const resolver = codexEntryResolverPath(f.codexHome);
  const pointer = currentPointerPath(f.home);
  const oldSkill = [
    '---',
    'name: mono-entry',
    'description: "Mono for Codex and ChatGPT: opens the active release for idea, research, discovery, design, tech-evaluation, handoff, issue, initiative, implementation, delivery, review, ship, qa, deploy and orchestrator."',
    '---',
    '',
    '# Mono Stable Entrypoint',
    '',
    'Source: `darkdepot/mono`. Entrypoint version: `1.3.0` (independent of bundle `VERSION`).',
    '',
  ].join('\n');
  const oldResolver = '#!/usr/bin/env node\n';
  fs.mkdirSync(entryDir, { recursive: true });
  fs.writeFileSync(path.join(entryDir, 'SKILL.md'), oldSkill);
  fs.writeFileSync(resolver, oldResolver);
  const sha = text => `sha256:${createHash('sha256').update(text).digest('hex')}`;
  atomicJson(path.join(entryDir, 'entry.json'), {
    schema: 1,
    name: 'mono-entry',
    source: 'darkdepot/mono',
    entryVersion: '1.3.0',
    pointerPath: pointer,
    resolverScript: resolver,
    files: { 'SKILL.md': sha(oldSkill), 'resolve.mjs': sha(oldResolver) },
    installedAt: '2027-01-01T00:00:00.000Z',
  });

  const updated = installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] });
  assert.equal(updated.outcome, 'updated');
  assert.equal(updated.entryVersion, CODEX_ENTRY_VERSION);
  assert.notEqual(CODEX_ENTRY_VERSION, '1.3.0');
  const nextSkill = fs.readFileSync(path.join(entryDir, 'SKILL.md'), 'utf8');
  const descLine = nextSkill.match(/^description:.*$/m)?.[0] ?? '';
  assert.equal(descLine.includes('initiative'), false, `removed skill must not remain in description: ${descLine}`);
  assert.equal(descLine.includes('issue'), false, `removed issue skill must not remain in description: ${descLine}`);
  assert.equal(descLine.includes('idea'), true);
});

test('MONO-1491: installing Codex entry over previous 1.3.1 refreshes SKILL.md description and drops removed issue skill', t => {
  const f = makeIsolatedCodexHome(t, 'mono-codex-1491-');
  const entryDir = codexEntryDir(f.codexHome);
  const resolver = codexEntryResolverPath(f.codexHome);
  const pointer = currentPointerPath(f.home);
  const oldSkill = [
    '---',
    'name: mono-entry',
    'description: "Mono for Codex and ChatGPT: opens the active release for idea, research, discovery, design, tech-evaluation, handoff, issue, implementation, delivery, review, ship, qa, deploy and orchestrator."',
    '---',
    '',
    '# Mono Stable Entrypoint',
    '',
    'Source: `darkdepot/mono`. Entrypoint version: `1.3.1` (independent of bundle `VERSION`).',
    '',
  ].join('\n');
  const oldResolver = '#!/usr/bin/env node\n';
  fs.mkdirSync(entryDir, { recursive: true });
  fs.writeFileSync(path.join(entryDir, 'SKILL.md'), oldSkill);
  fs.writeFileSync(resolver, oldResolver);
  const sha = text => `sha256:${createHash('sha256').update(text).digest('hex')}`;
  atomicJson(path.join(entryDir, 'entry.json'), {
    schema: 1,
    name: 'mono-entry',
    source: 'darkdepot/mono',
    entryVersion: '1.3.1',
    pointerPath: pointer,
    resolverScript: resolver,
    files: { 'SKILL.md': sha(oldSkill), 'resolve.mjs': sha(oldResolver) },
    installedAt: '2027-01-01T00:00:00.000Z',
  });

  const updated = installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] });
  assert.equal(updated.outcome, 'updated');
  assert.equal(updated.entryVersion, CODEX_ENTRY_VERSION);
  assert.notEqual(CODEX_ENTRY_VERSION, '1.3.1');
  const nextSkill = fs.readFileSync(path.join(entryDir, 'SKILL.md'), 'utf8');
  const descLine = nextSkill.match(/^description:.*$/m)?.[0] ?? '';
  assert.equal(descLine.includes('issue'), false, `removed skill must not remain in description: ${descLine}`);
  assert.equal(descLine.includes('idea'), true);
});

test('MONO-1508: installing Codex entry over 1.3.2 drops retired implementation/ship skills and routes aliases to delivery', t => {
  const f = makeIsolatedCodexHome(t, 'mono-codex-1508-');
  const entryDir = codexEntryDir(f.codexHome);
  const resolver = codexEntryResolverPath(f.codexHome);
  const pointer = currentPointerPath(f.home);
  const oldSkill = [
    '---',
    'name: mono-entry',
    'description: "Mono for Codex and ChatGPT: opens the active release for idea, research, discovery, design, tech-evaluation, handoff, implementation, delivery, review, ship, qa, deploy and orchestrator."',
    '---',
    '',
    '# Mono Stable Entrypoint',
    '',
    'Source: `darkdepot/mono`. Entrypoint version: `1.3.2` (independent of bundle `VERSION`).',
    '',
  ].join('\n');
  const oldResolver = '#!/usr/bin/env node\n';
  fs.mkdirSync(entryDir, { recursive: true });
  fs.writeFileSync(path.join(entryDir, 'SKILL.md'), oldSkill);
  fs.writeFileSync(resolver, oldResolver);
  const sha = text => `sha256:${createHash('sha256').update(text).digest('hex')}`;
  atomicJson(path.join(entryDir, 'entry.json'), {
    schema: 1,
    name: 'mono-entry',
    source: 'darkdepot/mono',
    entryVersion: '1.3.2',
    pointerPath: pointer,
    resolverScript: resolver,
    files: { 'SKILL.md': sha(oldSkill), 'resolve.mjs': sha(oldResolver) },
    installedAt: '2027-01-02T00:00:00.000Z',
  });

  const updated = installCodexStableEntry({ home: f.home, codexHome: f.codexHome, processes: () => [] });
  assert.equal(updated.outcome, 'updated');
  assert.equal(updated.entryVersion, CODEX_ENTRY_VERSION);
  const nextSkill = fs.readFileSync(path.join(entryDir, 'SKILL.md'), 'utf8');
  const descLine = nextSkill.match(/^description:.*$/m)?.[0] ?? '';
  assert.equal(/\b(implementation|ship)\b/.test(descLine), false, `retired skills must not remain in description: ${descLine}`);
  assert.equal(descLine.includes('delivery'), true);

  const unifiedPack = path.join(f.tmp, 'unified-pack');
  fs.mkdirSync(path.join(unifiedPack, 'skills/delivery'), { recursive: true });
  fs.writeFileSync(path.join(unifiedPack, 'VERSION'), '0.113.0\n');
  fs.writeFileSync(path.join(unifiedPack, 'skills/delivery/SKILL.md'), '# delivery\n');
  for (const legacy of ['implementation', 'implement', 'ship']) {
    const out = JSON.parse(spawnSync(process.execPath, [
      resolver, 'resolve', '--home', f.home, '--codex-home', f.codexHome, '--surface', 'cli', '--no-bind', '--skill', legacy,
    ], { env: { ...process.env, HOME: f.home, [BOUND_PACK_ENV]: unifiedPack }, encoding: 'utf8' }).stdout);
    assert.equal(out.code, 0, legacy);
    assert.equal(out.skillPath, path.join(unifiedPack, 'skills/delivery/SKILL.md'), legacy);
  }
});

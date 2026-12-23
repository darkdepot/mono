// Called under pack-install's machine, dispatch and launch locks. The journal
// belongs to the current run, including when the tag already has a baseline.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { atomicJson, boundPackRoot, canonical, durableDirectory, isMain, readJson, syncDir, tryDescriptorLock, withLock } from './runtime.mjs';
import { RELEASE_MANIFEST_FILE, verifyReleaseDir } from './pack-releases.mjs';
import { AGY_INSTALL_METADATA, agyTreeDigest, codexProof, codexRef, codexEntries, readAgyMetadata, verifyClaudeMarketplace } from './pack-catalog.mjs';
import { verifyTree } from './pack-tree.mjs';
import { CONFIG_FILE, CHOICES_FILE, choicesBeside, productId } from './settings.mjs';
import { definitionParts } from './agent-launch.mjs';
import { buildWorkbenchRoles, checkWorkbenchRole, rolePrefix } from './workbench-roles.mjs';
import { currentAntigravitySession, currentSession, probeRoot, processBudget, workbenchClient } from './workbench-host.mjs';
import { registrations, selectProduct, checkProduct, checkTeamTargets } from './workbench-products.mjs';
import { agentsDir, ANTIGRAVITY_PROFILE, antigravityPackDir, antigravityProfile, configuredProfiles, customProfileName, detectConnectors, discoverProfiles, NOT_INSTALLED, profileDir, profileName, PROFILES_FILE, readyProfiles, resolveProfileName, sessionDirectory, sessionProfile } from './workbench-profiles.mjs';
import { atomicJson as atomicPubJson, claudeReadyDigest, classifySession, defaultTransitionRules, locateSessionJournal, markPublicationReady, monoStateRoot, preparePublication, prepareU4Bundle, probesBaseDir, publicationPath, readProbeManifest, readPublication, readRegularFile, readSessionProcessRecord, resolveSessionPublication } from './workbench-publication.mjs';
import { publishRollbackPublication, restorePub0Pointer, swapReadyForwardFromPub0 } from './workbench-operation.mjs';

const firstPack = (ready, home = '/') => ready?.packRoots?.[readyProfiles(ready, home)[0]?.name];
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const sha = data => createHash('sha256').update(data).digest('hex');
const text = value => value == null ? null : JSON.stringify(value, null, 2) + '\n';
function requireState(ok, reason) {
  if (!ok) throw new Error('Workbench: ' + reason + '. Проверьте файлы и повторите полную установку.');
}

function withoutAntigravity(ready) {
  if (!ready?.packRoots || !Object.hasOwn(ready.packRoots, ANTIGRAVITY_PROFILE)) return ready;
  const { [ANTIGRAVITY_PROFILE]: _, ...packRoots } = ready.packRoots;
  return { ...ready, packRoots };
}

function checkAntigravityPointer(ready, home) {
  if (!ready?.packRoots || !Object.hasOwn(ready.packRoots, ANTIGRAVITY_PROFILE)) return;
  requireState(ready.packRoots[ANTIGRAVITY_PROFILE] === antigravityPackDir(fs.realpathSync(home)),
    'неверный путь пакета Antigravity в ready.json');
}

function releaseSupportsAntigravity(dir, expected) {
  if (!dir || !expected?.tree?.has('scripts/workbench-install.mjs') || !expected.tree.has('scripts/workbench-profiles.mjs')) return false;
  const profiles = contents(path.join(dir, 'scripts/workbench-profiles.mjs'));
  const installer = contents(path.join(dir, 'scripts/workbench-install.mjs'));
  return Boolean(profiles && /\bexport\s+const\s+ANTIGRAVITY_PROFILE\s*=\s*['"]antigravity['"]/u.test(profiles) &&
    installer?.includes('ANTIGRAVITY_PROFILE'));
}

// realpath alone misses dangling symlinks. Check each existing component
// before descending, including on recovery and on an otherwise empty HOME.
function directory(dir) {
  if (path.dirname(dir) !== dir) directory(path.dirname(dir));
  const info = stat(dir);
  requireState(!info || info.isDirectory() && fs.realpathSync(dir) === dir, 'неверная папка ' + dir);
}

function contents(file) {
  directory(path.dirname(file));
  const info = stat(file);
  if (!info) return null;
  requireState(info.isFile() && info.nlink === 1 && fs.realpathSync(file) === file, 'не обычный файл ' + file);
  return fs.readFileSync(file, 'utf8');
}

function checkWorkbenchProfiles(ready, home, sha, places, selected, active) {
  for (const { name: profile, dir } of readyProfiles(ready, home)) {
    verifyClaudeMarketplace(JSON.parse(contents(path.join(dir, 'settings.json'))),
      JSON.parse(contents(path.join(dir, 'plugins/known_marketplaces.json'))), 'v' + ready.version, true);
    const registry = JSON.parse(contents(path.join(dir, 'plugins/installed_plugins.json')));
    const entries = registry.plugins?.['mono@mono-marketplace'] ?? [];
    const users = entries.filter(row => !row.projectPath);
    const local = ready.productRoot ? entries.filter(row => row.projectPath === ready.productRoot) : [];
    for (const { binding } of selected ?? ready.products ?? []) for (const cwd of new Set([...binding.checkouts.map(c => c.dir), ...(active ? [active] : [])])) {
      const scoped = entries.filter(row => row.projectPath === cwd);
      requireState(scoped.length <= 1 && scoped.every(row => row.scope === 'project' && row.version === ready.version &&
        row.gitCommitSha === sha && fs.realpathSync(row.installPath) === ready.packRoots[profile]),
        'другая версия плагина ' + profile + ' для ' + binding.product);
    }
    const project = places.find(p => p.place === dir)?.workbenchProject;
    const checkInstaller = Boolean(ready.productRoot) && (!selected || selected.some(p => p.binding.productRoot === ready.productRoot));
    requireState(users.length === 1 && (!checkInstaller || local.length === (project ? 1 : 0)) &&
      [...users, ...(checkInstaller ? local : [])].every(row => row.version === ready.version && row.gitCommitSha === sha &&
        fs.realpathSync(row.installPath) === ready.packRoots[profile]), 'другая версия плагина ' + profile);
  }
}

// The agents folder is resolved once per installation. A link retargeted
// meanwhile stops it before any byte check and before publication.
function agentIdentity(dir) {
  const info = stat(dir);
  return info ? [info.dev, info.ino] : null;
}

export function pinAgents(profile, options) {
  profile.agents = agentsDir(profile.dir, options);
  directory(profile.agents);
  profile.identity = agentIdentity(profile.agents);
}

function sameAgents({ configDir, agents, pinned, home, allowedOwners }) {
  const identity = pinned?.identity;
  if (identity) requireState(canonical(agentIdentity(agents)) === canonical(identity), 'изменилась папка агентов ' + configDir);
  requireState(agentsDir(configDir, { home, allowedOwners }) === agents, 'изменилась папка агентов ' + configDir);
  return agents;
}

function verifyWorkbenchBundle(ctx, snapshots = new Map()) {
  const { bundle, configDir, cwd, home, allowedOwners } = ctx;
  const agents = sameAgents(ctx);
  const ownerHome = home ? fs.realpathSync(home) : path.dirname(configDir);
  requireState(contents(bundle.hook.path) === bundle.hook.bytes, 'не совпадает защита ' + bundle.profile);
  const names = Object.values(bundle.roles).map(role => role.name);
  for (const name of names) {
    const file = path.join(agents, name + '.md');
    const source = contents(file);
    requireState(source !== null, 'нет определения ' + file);
    checkWorkbenchRole(bundle, name, source);
  }
  // Look for shadows before publication. The launch guard checks priority
  // again from the actual session directory, including Workbench worktrees.
  const dirs = new Set([agents, '/Library/Application Support/ClaudeCode/agents']);
  for (const copy of [cwd, ...(bundle.binding?.checkouts ?? []).map(item => item.dir)]) {
    for (let dir = copy; ; dir = path.dirname(dir)) {
      dirs.add(dir === ownerHome ? agentsDir(path.join(dir, '.claude'), { home: ownerHome, allowedOwners }) : path.join(dir, '.claude/agents'));
      if (dir === ownerHome || dir === path.dirname(dir)) break;
    }
  }
  for (const dir of dirs) {
    if (!stat(dir)) continue;
    if (!snapshots.has(dir)) snapshots.set(dir, definitionHeaders(dir));
    for (const { entry, file, header } of snapshots.get(dir)) {
      if (entry.parentPath === agents && names.includes(entry.name.slice(0, -3))) continue;
      requireState(!names.some(name => entry.name === name + '.md' || header.includes(name)), 'конфликт имени или приоритета ' + file);
    }
  }
}

// Shared profiles scan the physical directory once per verification, never
// across actions. Each bundle still verifies every expected byte and shadow.
function definitionHeaders(dir) {
  const headers = [];
  directory(dir);
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    requireState(!entry.isSymbolicLink(), 'ссылка в папке определений ' + file);
    if (entry.isDirectory() || !entry.name.endsWith('.md')) continue;
    const header = contents(file).split(/\r?\n---\s*(?:\r?\n|$)/u, 1)[0]
      .replace(/\\[ \t]*\r?\n[ \t]*/gu, '')
      .replace(/\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|U([\da-fA-F]{8}))/gu,
        (match, x, u, wide) => String.fromCharCode(parseInt(x ?? u ?? wide, 16)));
    headers.push({ entry, file, header });
  }
  return headers;
}

function verifyBundles(bundles) {
  const snapshots = new Map();
  for (const ctx of bundles) verifyWorkbenchBundle(ctx, snapshots);
}

export function workbenchLocation({ home, root, config = null, profiles: extra = [], removePlaces = [], env = {} }, installedReady) {
  const state = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  let productRoot = null;
  if (config) {
    const raw = readJson(config);
    if (productId(raw) !== 'mono-agent-workflow') {
      requireState(path.resolve(root) !== state && (!stat(root) || fs.realpathSync(root) !== state),
        'изменён продукт в настройках Mono');
      return null;
    }
    productRoot = fs.realpathSync(path.dirname(path.dirname(config)));
    contents(config);
    contents(path.join(productRoot, CHOICES_FILE));
    requireState(root === state && config === path.join(productRoot, CONFIG_FILE),
      'нужны постоянная папка Mono и настройки продукта');
  } else {
    requireState(root === state, 'нужна постоянная папка состояния Workbench');
  }
  // Every Claude profile of this machine with a plugin registry, plus the
  // installer's own, machine-listed (workbench/profiles.json) and --profile ones.
  directory(path.join(root, 'landing/install'));
  directory(path.join(root, 'workbench'));
  directory(path.join(root, 'hooks'));
  const listed = installedReady ? [] : configuredProfiles(path.join(root, PROFILES_FILE));
  const profiles = installedReady ? readyProfiles(installedReady, home) :
    discoverProfiles(home, [...listed, ...extra, ...(env.CLAUDE_CONFIG_DIR ? [env.CLAUDE_CONFIG_DIR] : [])], removePlaces);
  requireState(profiles.length, 'нет ни одного профиля Claude в ' + home);
  const allowedOwners = profiles.map(p => p.dir);
  for (const profile of profiles) {
    pinAgents(profile, { home, allowedOwners });
    checkClaudePaths(profile.dir);
  }
  return { home, root, productRoot, profiles, dirs: profiles.map(p => p.dir), file: path.join(root, 'workbench/ready.json') };
}

function checkClaudePaths(dir) {
  directory(path.join(dir, 'plugins/marketplaces/mono-marketplace'));
  for (const entry of ['settings.json', 'plugins/known_marketplaces.json', 'plugins/installed_plugins.json'])
    contents(path.join(dir, entry));
}

export function checkInstallPaths(location, expected, places = []) {
  // Legacy releases can only verify their original pair (<=0.74.0) or
  // ~/.claude* with a permanent Mono copy (0.75.x). Refuse before any write.
  if (expected.tree.has('scripts/workbench-install.mjs')) {
    if (!expected.tree.has('scripts/workbench-profiles.mjs')) {
      requireState(Boolean(location.productRoot), 'для прежнего выпуска нужна постоянная копия Mono и --config');
      const legacy = ['claude', 'claude-depot'].map(name => profileDir(location.home, name));
      const unknown = [...location.dirs, ...places.filter(p => p.kind === 'claude').map(p => p.place)]
        .find(dir => !legacy.includes(dir));
      requireState(!unknown, 'неизвестный профиль ' + unknown);
      for (const dir of legacy) directory(path.join(dir, 'agents'));
      requireState(legacy.every(dir => location.dirs.includes(dir)), 'для прежнего выпуска нужны оба прежних профиля');
    } else if (!expected.workbenchCustomProfiles) {
      requireState(Boolean(location.productRoot), 'для прежнего выпуска нужна постоянная копия Mono и --config');
      const realHome = fs.realpathSync(location.home);
      const custom = [...location.dirs, ...places.filter(p => p.kind === 'claude').map(p => p.place)]
        .find(dir => profileName(realHome, dir) === null);
      requireState(!custom, 'прежний выпуск не поддерживает профиль вне ~/.claude*: ' + custom);
    }
  }
  for (const { kind, place: dir } of places) {
    if (kind === 'codex') contents(path.join(dir, 'config.toml'));
    else checkClaudePaths(dir);
    const cache = path.join(dir, 'plugins/cache/mono-marketplace/mono');
    directory(path.join(cache, expected.version));
    if (stat(cache)) for (const name of fs.readdirSync(cache))
      requireState(!stat(path.join(cache, name))?.isSymbolicLink(), 'ссылка в кэше ' + dir);
  }
  const install = path.join(location.root, 'landing/install');
  if (stat(install)) for (const name of fs.readdirSync(install))
    requireState(!stat(path.join(install, name))?.isSymbolicLink(), 'ссылка в журнале установки ' + name);
}

export function beginWorkbench(location, places) {
  const { file, root, productRoot } = location;
  const previous = contents(file);
  let retained = [];
  if (previous !== null) {
    const prior = JSON.parse(previous);
    const priorRoot = prior?.productRoot ?? null;
    requireState(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(prior?.version) &&
      (priorRoot === null || typeof priorRoot === 'string' && path.isAbsolute(priorRoot)) &&
      (!priorRoot || !productRoot || priorRoot === productRoot),
      'неизвестный указатель ' + file);
    checkAntigravityPointer(prior, location.home);
    const progress = readJson(path.join(root, 'landing/install', 'v' + prior.version + '.progress.json'));
    requireState(text(withoutAntigravity(progress.workbench?.active)) === text(withoutAntigravity(prior)),
      'указатель изменён ' + file);
    // Excluded profiles are never modified. Recheck their original places
    // only if a rollback must restore a pointer that still names them.
    const priorDirs = readyProfiles(prior, location.home).map(p => p.dir);
    retained = (progress.places ?? []).filter(p => p.kind === 'claude' && priorDirs.includes(p.place) &&
      !places.some(now => now.place === p.place)).map(({ kind, place, workbench, workbenchProject }) =>
      ({ kind, place, workbench, ...(workbenchProject ? { workbenchProject } : {}) }));
  }
  const agents = location.profiles.map(({ name, dir, agents: target, identity }) => ({ name, dir, agents: target, identity }));
  const initialAgents = agents.map(({ name, dir, agents: target, identity }) => ({ name, dir, agents: target, identity }));
  return { previous, productRoot, places, retained, agents, initialAgents, created: [] };
}

function switchReady(location, from, to) {
  const { file } = location;
  const current = contents(file);
  if (current === to) return;
  requireState(current === from, 'изменён указатель ' + file);
  if (to === null) {
    fs.unlinkSync(file);
    syncDir(path.dirname(file));
  } else atomicJson(file, JSON.parse(to));
  requireState(contents(file) === to, 'не удалось сверить ' + file);
}

// Keep retired ids reserved too. Removing a row and adding it on a later
// install must never transfer a product's QA history, workers or pauses.
function stateOwners(location, entries, prior) {
  const owners = new Map(prior?.owners ?? []);
  for (const binding of [...(prior?.products ?? []).map(row => row.binding), ...entries]) {
    const { product, repository, workspace, teamId, productRoot } = binding;
    if (location.productRoot !== null) {
      requireState((product === 'mono-agent-workflow') === (productRoot === location.productRoot),
        'нельзя сменить владельца состояния установщика');
    }
    const identity = { repository, workspace, teamId };
    requireState(!owners.has(product) || canonical(owners.get(product)) === canonical(identity),
      'у состояния ' + product + ' другой владелец');
    owners.set(product, identity);
  }
  return [...owners];
}

// The legacy pointer cannot carry reservations. Keep only the durable
// identity and watcher root here, never a second source of launch authority.
function reservations(location, previous, entries) {
  if (location.productRoot === null) {
    requireState(!entries.some(row => row.product === 'mono-agent-workflow'),
      'для продукта mono-agent-workflow передайте его --config');
  }
  const file = path.join(location.root, 'workbench/owners.json');
  const saved = JSON.parse(contents(file) ?? '[]');
  const all = [...saved, ...(previous?.products ?? []).map(row => row.binding), ...entries];
  stateOwners(location, all, previous);
  const roots = new Map(), products = new Map();
  for (const { product, productRoot, repository, workspace, teamId, anchor, teamName } of all) {
    requireState(!products.has(productRoot) || products.get(productRoot) === product,
      'постоянный корень занят другим продуктом ' + productRoot);
    products.set(productRoot, product);
    requireState(!roots.has(product) || roots.get(product).productRoot === productRoot,
      'изменён постоянный корень ' + product);
    roots.set(product, { product, productRoot, repository, workspace, teamId, anchor, teamName });
  }
  for (const { product, checkouts } of entries) {
    for (const { dir } of checkouts) requireState(!products.has(dir) || products.get(dir) === product,
      'копия занимает постоянный корень другого продукта ' + dir);
  }
  const owners = [...roots.values()];
  checkTeamTargets(entries, owners);
  return { file, owners };
}

export function installBindings(location, multi, previous = contents(location.file)) {
  const entries = multi ? registrations(path.join(location.root, 'workbench/products.json')) : [];
  return reservations(location, JSON.parse(previous), entries).owners;
}

// The release cache passed tag/tree verification. Use its renderer, including
// its defaults and templates, even on a downgrade from a newer installer.
function build(location, places, version, expected, restoring, previous, initialEntries = null) {
  const { root, home } = location;
  const realHome = fs.realpathSync(home);
  const ownerRoot = restoring ? (restoring.productRoot ?? null) : location.productRoot;
  const packRoots = {}, bundles = [], connectors = {}, profileDirs = {};
  const multi = expected.tree.has('scripts/workbench-products.mjs');
  // Releases with workbench-profiles.mjs accept any ~/.claude* profile and read
  // connector names; releases with WORKBENCH_PROFILES_V2 also store profileDirs.
  const named = expected.tree.has('scripts/workbench-profiles.mjs');
  const customSupported = Boolean(expected.workbenchCustomProfiles);
  const profiles = restoring ? readyProfiles(restoring, home) : location.profiles;
  const allowedOwners = profiles.map(p => p.dir);
  // Use the saved registrations during rollback. A newly added, unavailable
  // product must not prevent recovery of the previous set.
  const entries = multi ? (restoring
    ? restoring.products.map(row => row.binding)
    : initialEntries ?? registrations(path.join(root, 'workbench/products.json'))) : [null];
  const products = entries.map(binding => ({ binding, profiles: {} }));
  for (const { name: profile, dir } of profiles) {
    const pinned = location.profiles.find(p => p.dir === dir);
    const agents = pinned?.agents ?? agentsDir(dir, { home, allowedOwners });
    if (!named) directory(path.join(dir, 'agents'));
    const place = places.find(p => p.kind === 'claude' && p.place === dir);
    requireState(place?.verified && place.actual === version && place.folders.length === 1, 'не подтверждён ' + dir);
    const pack = fs.realpathSync(place.folders[0]);
    packRoots[profile] = pack;
    if (customSupported && profileName(realHome, dir) === null) profileDirs[profile] = dir;
    if (named) connectors[profile] = restoring?.connectors?.[profile] ?? detectConnectors(home, dir);
    const hookRoot = path.join(root, 'hooks');
    for (const row of products) {
      const { binding } = row;
      const cwd = binding?.productRoot ?? ownerRoot;
      const args = ['--product', cwd, '--profile', profile, '--hooks', hookRoot];
      if (binding) args.push('--binding', JSON.stringify(binding));
      if (named) args.push('--connectors', JSON.stringify(connectors[profile]));
      const bundle = JSON.parse(execFileSync(process.execPath, [path.join(pack, 'scripts/workbench-roles.mjs'), ...args],
        { encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024 }));
      requireState(bundle?.profile === profile && bundle.version === version && bundle.productRoot === cwd &&
        bundle.mode === 'work' && bundle.hook.path === path.join(hookRoot, bundle.fingerprint, 'stage-helper-hook.mjs') &&
        (!binding || canonical(bundle.binding) === canonical(binding)), 'не совпадает сборка ' + profile);
      row.profiles[profile] = bundle.fingerprint;
      bundles.push({ bundle, configDir: dir, cwd, agents, pinned, home, allowedOwners });
    }
  }
  const hasCustomDirs = Object.keys(profileDirs).length > 0;
  const readyBase = { packRoots, ...(hasCustomDirs ? { profileDirs } : {}) };
  const primaryPack = firstPack(readyBase, home);
  if (named && restoring?.packRoots && Object.hasOwn(restoring.packRoots, ANTIGRAVITY_PROFILE) &&
      releaseSupportsAntigravity(primaryPack, expected)) {
    checkAntigravityPointer(restoring, home);
    packRoots[ANTIGRAVITY_PROFILE] = restoring.packRoots[ANTIGRAVITY_PROFILE];
  }
  const identity = multi ? { products, owners: stateOwners(location, entries, restoring ?? previous) } : { profiles: products[0].profiles };
  return { bundles, ready: { productRoot: ownerRoot, packRoot: firstPack(readyBase, home), packRoots,
    ...(hasCustomDirs ? { profileDirs } : {}), mode: 'work', version, ...identity,
    ...(named ? { connectors } : {}) } };
}

function materializeBatch(items, journal, persist) {
  const missing = [];
  for (const item of items) {
    item.check?.();
    const current = contents(item.file);
    if (current !== null) {
      requireState(current === item.bytes, 'изменён файл ' + item.file);
      continue;
    }
    missing.push(item);
  }
  if (!missing.length) return;
  const pending = [];
  const dirs = new Set();
  try {
    for (const { file, bytes, check } of missing) {
      const dir = path.dirname(file);
      durableDirectory(dir);
      // Publish only complete bytes and never replace a concurrent creator.
      // Record the inodes before linking so a crash on either side of link is recoverable.
      const temp = file + '.' + randomUUID() + '.tmp';
      const fd = fs.openSync(temp, 'wx', 0o600);
      let recorded = false;
      try {
        const { dev, ino } = fs.fstatSync(fd);
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
        pending.push({ file, temp, sha256: sha(bytes), dev, ino, check });
        recorded = true;
        dirs.add(dir);
      } finally {
        fs.closeSync(fd);
        if (!recorded) { try { fs.unlinkSync(temp); } catch {} }
      }
    }
    for (const { file, temp, sha256, dev, ino } of pending) journal.created.push({ file, temp, sha256, dev, ino });
    persist();
    for (const record of pending) {
      record.check?.();
      fs.linkSync(record.temp, record.file);
    }
  } finally {
    try {
      for (const record of pending) removeOwned(record, record.temp, false);
    } finally {
      for (const dir of dirs) syncDir(dir);
    }
  }
}

function removeOwned(record, file, sync = true) {
  directory(path.dirname(file));
  const info = stat(file);
  if (!info?.isFile() || info.dev !== record.dev || info.ino !== record.ino ||
      sha(fs.readFileSync(file)) !== record.sha256) return false;
  fs.unlinkSync(file);
  if (sync) syncDir(path.dirname(file));
  return true;
}

function validSavedAgents(home, dir, identity, requireIdentity = false, allowedOwners = []) {
  if (typeof dir !== 'string' || path.basename(dir) !== 'agents') return false;
  const owner = path.dirname(dir);
  const realHome = fs.realpathSync(home);
  const allowed = profileName(realHome, owner) !== null || allowedOwners.includes(owner);
  if (path.join(owner, 'agents') !== dir || !allowed || !stat(owner)?.isDirectory() || fs.realpathSync(owner) !== owner) return false;
  const info = stat(dir);
  if (!info?.isDirectory() || fs.realpathSync(dir) !== dir) return false;
  if (!requireIdentity) return true;
  if (!Array.isArray(identity) || identity.length !== 2) return false;
  return canonical([info.dev, info.ino]) === canonical(identity);
}

function savedAgents(location, journal, profile, targetProfiles, allowedOwners) {
  const expectedDir = targetProfiles.find(p => p.name === profile)?.dir ?? profileDir(location.home, profile);
  if (journal.agents !== undefined) {
    requireState(Array.isArray(journal.agents), 'неизвестный файл в записи установки');
    const rows = journal.agents.filter(p => p?.name === profile);
    if (rows.length !== 1) return null;
    const [row] = rows;
    if (row.dir !== undefined && row.dir !== expectedDir) return null;
    return validSavedAgents(location.home, row.agents, row.identity, journal.target?.mode === 'probe', allowedOwners) ? row.agents : null;
  }
  return location.profiles?.find(p => p.name === profile)?.agents ?? agentsDir(expectedDir, { home: location.home, allowedOwners });
}

// Recovery must never turn a saved absolute path into permission to
// remove an unrelated file, even when its content happens to match.
function creations(location, journal) {
  requireState(journal.agents === undefined || Array.isArray(journal.agents),
    'неизвестный файл в записи установки');
  const targetProfiles = journal.target?.packRoots ? readyProfiles(journal.target, location.home) : [];
  const allowedOwners = [...new Set([...targetProfiles.map(p => p.dir), ...(location.dirs ?? [])])];
  for (const { file, temp } of journal.created) {
    const targets = journal.target?.products ?? [journal.target];
    const owned = targets.some(row => Object.entries(row?.profiles ?? {}).some(([profile, id]) => {
      if (!/^[a-f\d]{64}$/.test(id)) return false;
      const prefix = rolePrefix(row.binding?.product ?? 'mono', id);
      if (file === path.join(location.root, 'hooks', id, 'stage-helper-hook.mjs')) return true;
      if (!path.basename(file).startsWith(prefix) || !/^[a-z-]+\.md$/.test(path.basename(file).slice(prefix.length))) return false;
      const agents = savedAgents(location, journal, profile, targetProfiles, allowedOwners);
      return Boolean(agents) && path.dirname(file) === agents;
    }));
    requireState(owned && temp.startsWith(file + '.') && /^[a-f\d-]{36}\.tmp$/.test(temp.slice(file.length + 1)),
      'неизвестный файл в записи установки');
  }
  return journal.created;
}

function writeBundles(bundles, journal, persist) {
  for (const ctx of bundles) {
    const { bundle, pinned } = ctx;
    // Pin a missing directory just before this profile's first write. A
    // conflict in an earlier profile must leave later directories untouched.
    if (pinned && !pinned.identity) {
      const agents = sameAgents(ctx);
      durableDirectory(agents);
      directory(agents);
      pinned.identity = agentIdentity(agents);
      persist();
    }
    const check = () => sameAgents(ctx);
    const agents = check();
    materializeBatch([
      { file: bundle.hook.path, bytes: bundle.hook.bytes },
      ...Object.values(bundle.roles).map(role => ({ file: path.join(agents, role.name + '.md'), bytes: role.bytes, check })),
    ], journal, persist);
  }
}

// Apply the installer's file, ownership and rollback checks to a separate
// probe pointer. No access to the work installation or account files.
export function publishProbe(location, bundles, target, options = {}) {
  const file = path.join(location.root, 'workbench/probe.json');
  const prior = contents(file);
  const labeled = Boolean(options?.label);
  if (!target) {
    if (prior === null) {
      requireState(contents(location.file) === null, 'нет журнала пробы');
      return;
    }
    const journal = JSON.parse(prior);
    requireState(journal.target.mode === 'probe' &&
      (labeled ? journal.label === options.label : journal.target.packRoot === path.resolve(import.meta.dirname, '..')) &&
      journal.previous === null, 'изменён журнал пробы');
    restoreWorkbench(location, journal);
    for (const prev of journal.previousJournals ?? []) {
      const prevRows = creations(location, prev);
      const dirs = new Set();
      try {
        for (const row of prevRows) {
          if (removeOwned(row, row.temp, false)) dirs.add(path.dirname(row.temp));
          if (removeOwned(row, row.file, false)) dirs.add(path.dirname(row.file));
        }
      } finally {
        for (const dir of dirs) syncDir(dir);
      }
    }
    const pubFile = publicationPath(location.root);
    if (stat(pubFile)) {
      fs.unlinkSync(pubFile);
      syncDir(path.dirname(pubFile));
    }
    fs.unlinkSync(file);
    syncDir(path.dirname(file));
    return;
  }
  if (target.revokedRights?.length) {
    requireState(target.mode === 'probe', 'рабочий корень не принимает отзыв прав кандидата');
  }
  const previousReady = contents(location.file);
  if (!labeled) {
    requireState(prior === null && previousReady === null, 'сначала завершите прежнюю пробу командой cleanup');
  }
  const previousPublication = labeled
    ? readPublication(location.root, { home: location.home, mode: 'probe', allowLegacyPub0: false })
    : null;
  const previousJournals = [];
  if (labeled && prior !== null) {
    const prevJournal = JSON.parse(prior);
    requireState(prevJournal.target?.mode === 'probe' && prevJournal.label === options.label, 'изменён журнал пробы');
    if (Array.isArray(prevJournal.previousJournals)) previousJournals.push(...prevJournal.previousJournals);
    previousJournals.push({ target: prevJournal.target, agents: prevJournal.agents, created: prevJournal.created ?? [] });
  }
  const agents = location.profiles ?? [...new Map(bundles.map(ctx => [
    ctx.bundle.profile,
    ctx.pinned ?? { name: ctx.bundle.profile, dir: ctx.configDir, agents: ctx.agents, identity: agentIdentity(ctx.agents) },
  ])).values()];
  const journal = {
    target,
    previous: null,
    agents,
    created: [],
    ...(labeled ? { label: options.label, ...(previousJournals.length ? { previousJournals } : {}) } : {}),
  };
  const persist = () => atomicJson(file, journal);
  persist();
  writeBundles(bundles, journal, persist);
  verifyBundles(bundles);
  for (const ctx of bundles) sameAgents(ctx);
  const nextBytes = text(target);
  switchReady(location, previousReady, nextBytes);
  if (labeled) {
    const manifestInfo = readProbeManifest(location.root, { expectedLabel: options.label });
    requireState(Boolean(manifestInfo), 'нет манифеста корня проб');
    return preparePublication({
      root: location.root,
      home: location.home,
      mode: 'probe',
      probeLabel: options.label,
      ready: target,
      readyBytes: nextBytes,
      manifestSha256: manifestInfo.sha256,
      monoRoot: options.monoRoot ?? monoStateRoot(location.home),
      previousPublication,
      knownOrchestrators: options.knownOrchestrators ?? [],
    });
  }
}

function checkCaches(ready, expected, capture, home = '/') {
  const stamps = Object.create(null);
  for (const { name } of readyProfiles(ready, home)) {
    const folder = ready.packRoots[name];
    if (capture) stamps[folder] = Object.create(null);
    verifyTree(folder, expected, 'claude', undefined, { capture: stamps[folder] });
  }
  return { tree: [...expected.tree], algorithm: expected.algorithm, stamps };
}

function verifyAntigravityPack(home, ready, sha, expected, before = Infinity) {
  const profile = antigravityProfile(ready, home);
  const dir = ready.packRoots[profile];
  directory(dir);
  const metaFile = path.join(dir, AGY_INSTALL_METADATA);
  const info = stat(metaFile);
  requireState(info?.isFile() && info.nlink === 1 && fs.realpathSync(metaFile) === metaFile,
    'нет метаданных установки Antigravity ' + metaFile);
  requireState(info.mtimeMs < before, 'метаданные Antigravity обновлены после старта сессии');
  const meta = readAgyMetadata(dir);
  requireState(meta.ok, 'неверные метаданные Antigravity: ' + meta.reason);
  requireState(meta.data.version === ready.version && meta.data.tag === 'v' + ready.version && meta.data.revision === sha,
    'версия или коммит Antigravity не совпадают с ' + ready.version);
  requireState(contents(path.join(dir, 'VERSION'))?.trim() === ready.version,
    'устаревшая версия Antigravity в ' + dir);
  verifyTree(dir, expected, 'agy');
  requireState(agyTreeDigest(dir) === meta.data.digest,
    'изменены файлы установленного пакета Antigravity в ' + dir);
  return dir;
}

export async function registerAntigravityPackRoot({ root, home, expected, pluginDir }) {
  const readyFile = path.join(root, 'workbench/ready.json');
  if (!stat(readyFile)) return null;
  const realHome = fs.realpathSync(home);
  const expectedDir = antigravityPackDir(realHome);
  const realPlugin = fs.realpathSync(pluginDir);
  requireState(realPlugin === expectedDir && stat(realPlugin)?.isDirectory(),
    'неверный путь пакета Antigravity ' + pluginDir);
  if (!releaseSupportsAntigravity(realPlugin, expected)) return null;
  const expectedRoot = path.join(realHome, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  requireState(fs.realpathSync(root) === expectedRoot, 'неверная папка состояния Workbench');
  const lockFile = path.join(path.dirname(root), 'pack-install.lock');
  return await withLock(lockFile, () => {
    const before = contents(readyFile);
    if (before === null) return null;
    const ready = JSON.parse(before);
    if (ready?.mode !== 'work' || ready.version !== expected.version) return null;
    requireState(ready.packRoots && typeof ready.packRoots === 'object' && !Array.isArray(ready.packRoots),
      'неверный указатель ' + readyFile);
    checkAntigravityPointer(ready, realHome);
    const base = path.join(root, 'landing/install', 'v' + ready.version);
    const record = readJson(base + '.json');
    const progress = readJson(base + '.progress.json');
    requireState(record.version === expected.version && record.sha === expected.sha &&
      progress.outcome === 'installed' && !progress.pauseActive &&
      text(withoutAntigravity(progress.workbench?.active)) === text(withoutAntigravity(ready)),
      'не совпадают комплект и запись установки');
    const updated = { ...ready, packRoots: { ...ready.packRoots, [ANTIGRAVITY_PROFILE]: realPlugin } };
    const next = text(updated);
    if (next === before) return ready;
    atomicJson(readyFile, updated);
    requireState(contents(readyFile) === next, 'не удалось сверить ' + readyFile);
    // publication.json hashes ready.json without the optional antigravity packRoot,
    // so registering Antigravity never invalidates Claude U4 bundles or adoptions.
    return updated;
  }, { reclaim: true });
}

const WB_ROLE_FILE_RE = /^mono-([a-z0-9][a-z0-9-]*)-wb-([a-f0-9]{20})-([a-z-]+)\.md$/u;
const LEGACY_MONO_ROLE_RE = /^mono-[A-Za-z0-9][A-Za-z0-9._-]*\.md$/u;
const LEGACY_MONO_DESCRIPTIONS = [
  /^Ведёт один этап Mono по заданию оркестратора(?:\s+[^.\n]+)? и возвращает подтверждённую запись и выбранный переход\.$/u,
  /^Ищет в коде, истории git и PR на GitHub по заданию этапа Mono и возвращает короткий итог со ссылками\. Только чтение\.$/u,
  /^Ищет в Linear по заданию этапа Mono и возвращает короткий итог со ссылками\. Только чтение\.$/u,
  /^Ищет в интернете по заданию этапа Mono и возвращает короткий итог со ссылками, датами и цитатами\. Только чтение\.$/u,
  /^(?:Строитель Discovery Mono: читает PRD целиком и называет вопросы, где пришлось бы гадать\. Только чтение|Проверяет переданный текст PRD для Discovery только на чтение)\.$/u,
  /^Готовит самостоятельную задачу без проекта по mono:issue и записывает подтверждённые решения в Linear\.$/u,
];
const LEGACY_ROLE_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const ARCHIVE_DATE_DIR_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const TEST_E2E_PRODUCT_RE = /^mono-e2e-\d+$/u;
const AGENT_FILES_LEDGER_SCHEMA = 1;
export const KEEP_RECENT_ROLE_SETS = 3;
export const ARCHIVE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const agentFilesLedgerPath = root => path.join(root, 'workbench/agent-files.json');
export const isTestE2eProduct = name => typeof name === 'string' && TEST_E2E_PRODUCT_RE.test(name);

export function stripTestE2eProducts(root) {
  const file = path.join(root, 'workbench/products.json');
  const raw = readRegularFile(file);
  if (raw === null) return [];
  let source;
  try { source = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(source)) return [];
  const removed = source.filter(row => isTestE2eProduct(row?.product)).map(row => row.product);
  const kept = source.filter(row => !isTestE2eProduct(row?.product));
  if (!removed.length || !kept.length) return [];
  writeJsonAtomicClean(file, kept);
  return removed;
}

export function countWorkbenchAgentFiles(location, ready) {
  if (!location?.home || !ready) return [];
  const realHome = fs.realpathSync(location.home);
  const profiles = Array.isArray(location.profiles) && location.profiles.length
    ? location.profiles
    : (() => {
      const resolved = readyProfiles(ready, realHome);
      const owners = resolved.map(p => p.dir);
      return resolved.map(p => ({ ...p, agents: agentsDir(p.dir, { home: realHome, allowedOwners: owners }) }));
    })();
  const allowedOwners = profiles.map(p => p.dir);
  const rows = [];
  for (const profile of profiles) {
    let agents;
    try { agents = profile.agents ?? agentsDir(profile.dir, { home: realHome, allowedOwners }); }
    catch { continue; }
    let monoRoleFiles = 0;
    if (stat(agents)?.isDirectory()) {
      for (const entry of fs.readdirSync(agents, { withFileTypes: true })) {
        if (entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith('.md') && entry.name.startsWith('mono-')) {
          monoRoleFiles += 1;
        }
      }
    }
    rows.push({ profile: profile.name, agentsDir: agents, monoRoleFiles });
  }
  return rows;
}

function writeJsonAtomicClean(file, value) {
  directory(path.dirname(file));
  durableDirectory(path.dirname(file));
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  let moved = false;
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
    moved = true;
    syncDir(path.dirname(file));
  } finally {
    if (!moved) { try { fs.unlinkSync(temp); } catch {} }
  }
}

function readAgentFilesLedger(root) {
  const file = agentFilesLedgerPath(root);
  const empty = { schema: AGENT_FILES_LEDGER_SCHEMA, files: Object.create(null), supersededAt: Object.create(null) };
  try {
    const raw = readRegularFile(file);
    if (raw === null) return empty;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    const files = Object.create(null);
    if (parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)) {
      for (const [key, val] of Object.entries(parsed.files)) {
        if (typeof key === 'string' && typeof val === 'string' && /^[a-f\d]{64}$/.test(val)) files[key] = val;
      }
    }
    const supersededAt = Object.create(null);
    if (parsed.supersededAt && typeof parsed.supersededAt === 'object' && !Array.isArray(parsed.supersededAt)) {
      for (const [key, val] of Object.entries(parsed.supersededAt)) {
        if (typeof key === 'string' && typeof val === 'string' && Number.isFinite(Date.parse(val))) supersededAt[key] = val;
      }
    }
    return { schema: AGENT_FILES_LEDGER_SCHEMA, files, supersededAt };
  } catch {
    return empty;
  }
}

function parseWorkbenchRoleFilename(filename) {
  if (typeof filename !== 'string' || filename.length === 0 || filename.length > 255) return null;
  const match = WB_ROLE_FILE_RE.exec(filename);
  if (!match) return null;
  const [, product, hash20, roleId] = match;
  return {
    product,
    hash20,
    roleId,
    baseName: filename.slice(0, -3),
    prefix: `mono-${product}-wb-${hash20}-`,
  };
}

function readRoleFrontmatter(rawBytes) {
  try { return definitionParts(new TextDecoder('utf-8', { fatal: true }).decode(rawBytes)).fields; }
  catch { return null; }
}

function isLegacyMonoRoleFile(rawBytes, expectedName) {
  const fields = readRoleFrontmatter(rawBytes);
  return Boolean(fields && fields.get('name') === expectedName &&
    LEGACY_MONO_DESCRIPTIONS.some(re => re.test(fields.get('description') ?? '')));
}

function addReadyRolePrefixes(targetSet, pointer, { excludeTestE2e = false } = {}) {
  if (!pointer || typeof pointer !== 'object') return;
  if (Array.isArray(pointer.products)) {
    for (const row of pointer.products) {
      const product = row?.binding?.product;
      if (typeof product !== 'string' || !product || (excludeTestE2e && isTestE2eProduct(product))) continue;
      for (const id of Object.values(row?.profiles ?? {})) {
        if (typeof id === 'string' && /^[a-f\d]{64}$/.test(id)) targetSet.add(rolePrefix(product, id));
      }
    }
  } else if (pointer.profiles && typeof pointer.profiles === 'object') {
    for (const id of Object.values(pointer.profiles)) {
      if (typeof id === 'string' && /^[a-f\d]{64}$/.test(id)) targetSet.add(rolePrefix('mono', id));
    }
  }
}

function collectInstallJournalHistory(root) {
  const fileHashes = new Map();
  const knownProducts = new Set();
  const addPointerProducts = pointer => {
    if (!pointer || typeof pointer !== 'object') return;
    if (Array.isArray(pointer.products)) {
      for (const row of pointer.products) {
        if (typeof row?.binding?.product === 'string' && row.binding.product) {
          knownProducts.add(row.binding.product);
        }
      }
    } else if (pointer.profiles && typeof pointer.profiles === 'object') {
      knownProducts.add('mono');
    }
    if (Array.isArray(pointer.owners)) {
      for (const entry of pointer.owners) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[0]) {
          knownProducts.add(entry[0]);
        }
      }
    }
  };
  const installDir = path.join(root, 'landing/install');
  const dirInfo = stat(installDir);
  if (dirInfo?.isDirectory() && !dirInfo.isSymbolicLink() && fs.realpathSync(installDir) === installDir) {
    for (const name of fs.readdirSync(installDir)) {
      if (!name.endsWith('.progress.json')) continue;
      const file = path.join(installDir, name);
      try {
        const raw = readRegularFile(file);
        if (raw === null) continue;
        const progress = JSON.parse(raw);
        const wb = progress?.workbench;
        if (!wb || typeof wb !== 'object') continue;
        addPointerProducts(wb.active);
        addPointerProducts(wb.target);
        if (typeof wb.previous === 'string') {
          try { addPointerProducts(JSON.parse(wb.previous)); } catch {}
        }
        for (const row of wb.created ?? []) {
          if (typeof row?.file !== 'string' || typeof row?.sha256 !== 'string') continue;
          let set = fileHashes.get(row.file);
          if (!set) {
            set = new Set();
            fileHashes.set(row.file, set);
          }
          set.add(row.sha256);
          const parsed = parseWorkbenchRoleFilename(path.basename(row.file));
          if (parsed) knownProducts.add(parsed.product);
        }
      } catch { /* ignore unreadable historical progress files */ }
    }
  }
  return { fileHashes, knownProducts };
}

function collectKnownProducts({ root, ready, previousReady, history, ledger }) {
  const knownProducts = new Set(history.knownProducts);
  for (const file of Object.keys(ledger?.files ?? {})) {
    const parsed = parseWorkbenchRoleFilename(path.basename(file));
    if (parsed) knownProducts.add(parsed.product);
  }
  const addFromReady = (pointer, isActive) => {
    if (!pointer || typeof pointer !== 'object') return;
    if (Array.isArray(pointer.products)) {
      for (const row of pointer.products) {
        const product = row?.binding?.product;
        if (typeof product === 'string' && product) knownProducts.add(product);
      }
      // In multi-product mode, legacy pre-0.74 single-product 'mono' bundles are known retired sets.
      if (isActive) knownProducts.add('mono');
    } else if (pointer.profiles && typeof pointer.profiles === 'object') {
      knownProducts.add('mono');
    }
    if (Array.isArray(pointer.owners)) {
      for (const entry of pointer.owners) {
        if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[0]) {
          knownProducts.add(entry[0]);
        }
      }
    }
  };
  addFromReady(ready, true);
  addFromReady(previousReady, false);
  const ownersFile = path.join(root, 'workbench/owners.json');
  try {
    const ownersRaw = readRegularFile(ownersFile);
    if (ownersRaw !== null) {
      const owners = JSON.parse(ownersRaw);
      if (Array.isArray(owners)) {
        for (const row of owners) {
          if (typeof row?.product === 'string' && row.product) knownProducts.add(row.product);
        }
      }
    }
  } catch { /* ignore unreadable owners.json */ }
  return knownProducts;
}

function isMonoOwnedRoleFile(file, baseName, rawBytes, recordedHashes, ledgerFiles) {
  const actualSha = sha(rawBytes);
  const ledgerSha = ledgerFiles && Object.hasOwn(ledgerFiles, file) ? ledgerFiles[file] : null;
  const journalSet = recordedHashes?.get(file);
  if (ledgerSha || (journalSet && journalSet.size > 0)) {
    // Recorded in workbench/agent-files.json or install progress journal: require exact SHA-256 match
    // so any user-edited file stays untouched.
    return actualSha === ledgerSha || Boolean(journalSet?.has(actualSha));
  }
  // Legacy pre-ledger file with no recorded hash: accept valid Mono Workbench frontmatter
  // because moving into the archive is reversible within the 30-day retention window.
  const fields = readRoleFrontmatter(rawBytes);
  return Boolean(fields && fields.get('name') === baseName &&
    fields.get('description') && fields.get('model') && fields.get('effort'));
}

function archiveSubdirName(realHome, agents) {
  const owner = path.dirname(agents);
  return profileName(realHome, owner) ?? customProfileName(owner);
}

function uniqueArchiveDest(destDir, name) {
  let candidate = path.join(destDir, name);
  if (!stat(candidate)) return candidate;
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (;;) {
    candidate = path.join(destDir, `${stem}.${randomUUID().slice(0, 8)}${ext}`);
    if (!stat(candidate)) return candidate;
  }
}

function archiveRoleFile(src, destDir, name) {
  const dest = uniqueArchiveDest(destDir, name);
  try {
    fs.renameSync(src, dest);
    return { moved: true, skippedExdev: false, dest };
  } catch (error) {
    // Never copy+unlink on EXDEV: a newer edit could race between read and unlink.
    if (error?.code === 'EXDEV') {
      return { moved: false, skippedExdev: true, dest: null };
    }
    throw error;
  }
}

function listProbeSubdirs(probesDir) {
  const info = stat(probesDir);
  if (!info?.isDirectory() || info.isSymbolicLink()) return [];
  try {
    if (fs.realpathSync(probesDir) !== probesDir) return [];
    return fs.readdirSync(probesDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
      .map(entry => path.join(probesDir, entry.name))
      .sort();
  } catch {
    return [];
  }
}

function lockProbeDirsNonBlocking(probesDir, held = { fds: [], lockedDirs: new Set() }) {
  const dirs = listProbeSubdirs(probesDir);
  for (const dir of dirs) {
    if (held.lockedDirs.has(dir)) continue;
    let fd;
    try {
      fd = fs.openSync(dir, 'r');
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      return { ok: false, busy: true, reason: error?.message ?? String(error) };
    }
    let locked = false;
    try {
      locked = tryDescriptorLock(fd, { exclusive: false, label: 'workbench probe lock' });
    } catch (error) {
      try { fs.closeSync(fd); } catch {}
      return { ok: false, busy: true, reason: error?.message ?? String(error) };
    }
    if (!locked) {
      try { fs.closeSync(fd); } catch {}
      return { ok: false, busy: true, busyDir: dir };
    }
    held.fds.push(fd);
    held.lockedDirs.add(dir);
  }
  return { ok: true, busy: false, held };
}

function releaseProbeLocks(held) {
  for (const fd of held?.fds ?? []) {
    try { fs.closeSync(fd); } catch {}
  }
  if (held?.fds) held.fds.length = 0;
  if (held?.lockedDirs) held.lockedDirs.clear();
}

function readProbePrefixesFromDirs(dirs, targetSet) {
  for (const dir of dirs) {
    try {
      const probeReadyRaw = readRegularFile(path.join(dir, 'workbench/ready.json'));
      if (probeReadyRaw !== null) addReadyRolePrefixes(targetSet, JSON.parse(probeReadyRaw));
    } catch { /* ignore unreadable probe ready */ }
    try {
      const probeJournalRaw = readRegularFile(path.join(dir, 'workbench/probe.json'));
      if (probeJournalRaw !== null) {
        const probeJournal = JSON.parse(probeJournalRaw);
        addReadyRolePrefixes(targetSet, probeJournal?.target);
        for (const prev of probeJournal?.previousJournals ?? []) {
          addReadyRolePrefixes(targetSet, prev?.target);
        }
      }
    } catch { /* ignore unreadable probe journal */ }
  }
}

function pruneOldArchiveDirs(archiveBaseDir, nowMs, retentionMs) {
  const removed = [];
  if (!Number.isFinite(retentionMs) || retentionMs < 0) return removed;
  const info = stat(archiveBaseDir);
  if (!info?.isDirectory() || info.isSymbolicLink()) return removed;
  try {
    if (fs.realpathSync(archiveBaseDir) !== archiveBaseDir) return removed;
    for (const entry of fs.readdirSync(archiveBaseDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!ARCHIVE_DATE_DIR_RE.test(entry.name)) continue;
      const dayMs = Date.parse(`${entry.name}T00:00:00.000Z`);
      if (!Number.isFinite(dayMs) || new Date(dayMs).toISOString().slice(0, 10) !== entry.name) continue;
      const dayEndMs = dayMs + 24 * 60 * 60 * 1000;
      if (nowMs - dayEndMs < retentionMs) continue;
      const dir = path.join(archiveBaseDir, entry.name);
      const subInfo = stat(dir);
      if (!subInfo?.isDirectory() || subInfo.isSymbolicLink() || fs.realpathSync(dir) !== dir) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(entry.name);
    }
    if (removed.length > 0) {
      try { syncDir(archiveBaseDir); } catch {}
    }
  } catch { /* best-effort archive expiry */ }
  return removed.sort();
}

// Keep the 3 most recent Mono-owned Workbench role sets per active product in each
// profile (current + 2 previous) plus active probe hashes, immediately archiving
// older sets and retired/test mono-e2e-* sets into ~/.mono-agent-workflow/archive/agent-files/.
export function pruneWorkbenchAgentFiles({
  location,
  ready,
  previousReady = null,
  publishedFiles = null,
  retiredProducts = [],
  now = new Date(),
  keepRecent = KEEP_RECENT_ROLE_SETS,
  archiveRetentionMs = ARCHIVE_RETENTION_MS,
}) {
  if (!location?.home || !location?.root || !ready) {
    return {
      archiveDir: null,
      archivedCount: 0,
      archived: [],
      keptPrefixes: [],
      skippedUnknownProducts: [],
      skippedUnowned: [],
      skippedExdev: [],
      skippedBusyProbe: false,
      expiredArchiveDirs: [],
      errors: [],
    };
  }
  const realHome = fs.realpathSync(location.home);
  const realRoot = stat(location.root)?.isDirectory() ? fs.realpathSync(location.root) : path.resolve(location.root);
  const date = now instanceof Date ? now : (typeof now === 'string' || typeof now === 'number' ? new Date(now) : new Date());
  const nowMs = Number.isNaN(date.getTime()) ? Date.now() : date.getTime();
  const nowIso = new Date(nowMs).toISOString();
  const dateStamp = nowIso.slice(0, 10);
  const keepSets = Number.isInteger(keepRecent) && keepRecent >= 1 ? keepRecent : KEEP_RECENT_ROLE_SETS;
  const retentionMs = Number.isFinite(archiveRetentionMs) && archiveRetentionMs >= 0 ? archiveRetentionMs : ARCHIVE_RETENTION_MS;
  const archiveBaseDir = path.join(realHome, '.mono-agent-workflow/archive/agent-files');
  const archiveRoot = path.join(archiveBaseDir, dateStamp);

  const activePrefixes = new Set();
  addReadyRolePrefixes(activePrefixes, ready);
  const previousPrefixes = new Set();
  addReadyRolePrefixes(previousPrefixes, previousReady, { excludeTestE2e: true });
  const keepPrefixes = new Set([...activePrefixes, ...previousPrefixes]);

  const history = collectInstallJournalHistory(realRoot);
  const ledger = readAgentFilesLedger(realRoot);
  const ledgerFile = agentFilesLedgerPath(realRoot);
  let ledgerDirty = !stat(ledgerFile);
  const errors = [];

  if (publishedFiles) {
    const entries = publishedFiles instanceof Map ? publishedFiles.entries() : Object.entries(publishedFiles);
    for (const [file, fileSha] of entries) {
      if (typeof file === 'string' && typeof fileSha === 'string' && /^[a-f\d]{64}$/.test(fileSha) && ledger.files[file] !== fileSha) {
        ledger.files[file] = fileSha;
        ledgerDirty = true;
      }
    }
  }
  for (const [file, set] of history.fileHashes.entries()) {
    if (set.size === 1 && !Object.hasOwn(ledger.files, file)) {
      const [onlySha] = set;
      if (/^[a-f\d]{64}$/.test(onlySha)) {
        ledger.files[file] = onlySha;
        ledgerDirty = true;
      }
    }
  }
  for (const prefix of activePrefixes) {
    if (Object.hasOwn(ledger.supersededAt, prefix)) {
      delete ledger.supersededAt[prefix];
      ledgerDirty = true;
    }
  }
  for (const prefix of previousPrefixes) {
    if (!activePrefixes.has(prefix) && !Object.hasOwn(ledger.supersededAt, prefix)) {
      ledger.supersededAt[prefix] = nowIso;
      ledgerDirty = true;
    }
  }

  const persistLedger = () => {
    if (!ledgerDirty) return;
    try {
      writeJsonAtomicClean(ledgerFile, { schema: AGENT_FILES_LEDGER_SCHEMA, files: ledger.files, supersededAt: ledger.supersededAt });
      ledgerDirty = false;
    } catch (error) {
      errors.push(`${ledgerFile}: ${error?.message ?? String(error)}`);
    }
  };
  persistLedger();

  const probesDir = probesBaseDir(realHome);
  const probeLocks = { fds: [], lockedDirs: new Set() };
  const initialLock = lockProbeDirsNonBlocking(probesDir, probeLocks);
  if (!initialLock.ok) {
    releaseProbeLocks(probeLocks);
    console.error('Workbench: очистка файлов ролей пропущена (активна блокировка корня проб)');
    return {
      archiveDir: null,
      archivedCount: 0,
      archived: [],
      keptPrefixes: [...keepPrefixes].sort(),
      skippedUnknownProducts: [],
      skippedUnowned: [],
      skippedExdev: [],
      skippedBusyProbe: true,
      expiredArchiveDirs: [],
      errors,
    };
  }

  const archived = [];
  const skippedUnknownProducts = new Set();
  const skippedUnowned = [];
  const skippedExdev = [];
  let skippedBusyProbe = false;
  let expiredArchiveDirs = [];

  try {
    readProbePrefixesFromDirs(probeLocks.lockedDirs, keepPrefixes);
    const knownProducts = collectKnownProducts({ root: realRoot, ready, previousReady, history, ledger });
    for (const product of retiredProducts ?? []) {
      if (typeof product === 'string' && product) knownProducts.add(product);
    }
    let profiles;
    if (Array.isArray(location.profiles) && location.profiles.length) {
      profiles = location.profiles;
    } else {
      const resolved = readyProfiles(ready, realHome);
      const owners = resolved.map(p => p.dir);
      profiles = resolved.map(p => ({ ...p, agents: agentsDir(p.dir, { home: realHome, allowedOwners: owners }) }));
    }
    const allowedOwners = profiles.map(p => p.dir);

    const seenDirs = new Set();
    const survivingPrefixes = new Set(keepPrefixes);

    for (const profile of profiles) {
      let agents;
      try {
        agents = sameAgents({
          configDir: profile.dir,
          agents: profile.agents ?? agentsDir(profile.dir, { home: realHome, allowedOwners }),
          pinned: profile,
          home: realHome,
          allowedOwners,
        });
        if (!stat(agents)?.isDirectory()) continue;
        directory(agents);
      } catch (error) {
        errors.push(error?.message ?? String(error));
        continue;
      }
      if (seenDirs.has(agents)) continue;
      seenDirs.add(agents);

      const activeByProduct = new Map();
      const prevByProduct = new Map();
      const candidatesByProduct = new Map();
      const legacyCandidates = [];
      for (const entry of fs.readdirSync(agents, { withFileTypes: true })) {
        if (entry.isDirectory() || entry.isSymbolicLink() || !entry.isFile()) continue;
        const parsed = parseWorkbenchRoleFilename(entry.name);
        if (!parsed) {
          if (!entry.name.includes('-wb-') && LEGACY_MONO_ROLE_RE.test(entry.name)) {
            const file = path.join(agents, entry.name);
            const info = stat(file);
            if (info?.isFile() && !info.isSymbolicLink() && info.nlink === 1 && nowMs - info.mtimeMs >= LEGACY_ROLE_MIN_AGE_MS) {
              legacyCandidates.push({ file, name: entry.name, legacy: true, baseName: entry.name.slice(0, -3) });
            }
          }
          continue;
        }
        if (keepPrefixes.has(parsed.prefix)) {
          survivingPrefixes.add(parsed.prefix);
          if (activePrefixes.has(parsed.prefix)) {
            if (!activeByProduct.has(parsed.product)) activeByProduct.set(parsed.product, new Set());
            activeByProduct.get(parsed.product).add(parsed.prefix);
          } else if (previousPrefixes.has(parsed.prefix)) {
            if (!prevByProduct.has(parsed.product)) prevByProduct.set(parsed.product, new Set());
            prevByProduct.get(parsed.product).add(parsed.prefix);
          }
          continue;
        }
        if (!knownProducts.has(parsed.product) && !isTestE2eProduct(parsed.product)) {
          skippedUnknownProducts.add(parsed.product);
          continue;
        }
        const file = path.join(agents, entry.name);
        const info = stat(file);
        if (!info) continue;
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) {
          skippedUnowned.push(file);
          survivingPrefixes.add(parsed.prefix);
          continue;
        }
        let byPrefix = candidatesByProduct.get(parsed.product);
        if (!byPrefix) {
          byPrefix = new Map();
          candidatesByProduct.set(parsed.product, byPrefix);
        }
        let bucket = byPrefix.get(parsed.prefix);
        if (!bucket) {
          bucket = { prefix: parsed.prefix, items: [], maxMtimeMs: 0 };
          byPrefix.set(parsed.prefix, bucket);
        }
        bucket.items.push({ file, name: entry.name, parsed });
        if (info.mtimeMs > bucket.maxMtimeMs) bucket.maxMtimeMs = info.mtimeMs;
      }

      const eligible = [];
      for (const [product, byPrefix] of candidatesByProduct.entries()) {
        const activeCount = activeByProduct.get(product)?.size ?? 0;
        const prevCount = prevByProduct.get(product)?.size ?? 0;
        const extraSlots = isTestE2eProduct(product) || activeCount === 0
          ? 0
          : Math.max(0, activeCount * keepSets - activeCount - prevCount);
        const ordered = [...byPrefix.values()].sort((a, b) => {
          const aSup = Object.hasOwn(ledger.supersededAt, a.prefix) ? Date.parse(ledger.supersededAt[a.prefix]) : -1;
          const bSup = Object.hasOwn(ledger.supersededAt, b.prefix) ? Date.parse(ledger.supersededAt[b.prefix]) : -1;
          return (bSup - aSup) || (b.maxMtimeMs - a.maxMtimeMs) || (b.prefix < a.prefix ? -1 : b.prefix > a.prefix ? 1 : 0);
        });
        for (const bucket of ordered.slice(0, extraSlots)) {
          keepPrefixes.add(bucket.prefix);
          survivingPrefixes.add(bucket.prefix);
        }
        for (const bucket of ordered.slice(extraSlots)) {
          for (const item of bucket.items) eligible.push(item);
        }
      }

      eligible.push(...legacyCandidates);
      if (eligible.length === 0) continue;

      const recheckLock = lockProbeDirsNonBlocking(probesDir, probeLocks);
      if (!recheckLock.ok) {
        skippedBusyProbe = true;
        console.error('Workbench: очистка файлов ролей пропущена (активна блокировка корня проб)');
        break;
      }
      readProbePrefixesFromDirs(probeLocks.lockedDirs, keepPrefixes);

      const destDir = path.join(archiveRoot, archiveSubdirName(realHome, agents));
      let destReady = false;
      let movedHere = 0;

      for (const { file, name, parsed, legacy, baseName } of eligible) {
        if (!legacy && keepPrefixes.has(parsed.prefix)) {
          survivingPrefixes.add(parsed.prefix);
          continue;
        }
        let rawBytes;
        try { rawBytes = fs.readFileSync(file); }
        catch (error) {
          if (error?.code === 'ENOENT') continue;
          errors.push(`${file}: ${error?.message ?? String(error)}`);
          if (!legacy) survivingPrefixes.add(parsed.prefix);
          continue;
        }
        if (legacy) {
          if (!isLegacyMonoRoleFile(rawBytes, baseName)) continue;
        } else if (!isMonoOwnedRoleFile(file, parsed.baseName, rawBytes, history.fileHashes, ledger.files)) {
          skippedUnowned.push(file);
          survivingPrefixes.add(parsed.prefix);
          continue;
        }
        if (!destReady) {
          try {
            directory(destDir);
            durableDirectory(destDir);
            destReady = true;
          } catch (error) {
            errors.push(`${file}: ${error?.message ?? String(error)}`);
            for (const item of eligible) if (!item.legacy) survivingPrefixes.add(item.parsed.prefix);
            break;
          }
        }
        try {
          const res = archiveRoleFile(file, destDir, name);
          if (res.moved) {
            archived.push({ from: file, to: res.dest, product: legacy ? 'legacy' : parsed.product, hash: legacy ? null : parsed.hash20 });
            movedHere += 1;
          } else if (res.skippedExdev) {
            skippedExdev.push(file);
            if (!legacy) survivingPrefixes.add(parsed.prefix);
          }
        } catch (error) {
          if (error?.code === 'ENOENT') continue;
          errors.push(`${file}: ${error?.message ?? String(error)}`);
          if (!legacy) survivingPrefixes.add(parsed.prefix);
        }
      }
      if (movedHere > 0) {
        try { syncDir(destDir); } catch {}
        try { syncDir(agents); } catch {}
      }
    }

    if (!skippedBusyProbe && errors.length === 0) {
      for (const prefix of Object.keys(ledger.supersededAt)) {
        if (!survivingPrefixes.has(prefix)) {
          delete ledger.supersededAt[prefix];
          ledgerDirty = true;
        }
      }
      expiredArchiveDirs = pruneOldArchiveDirs(archiveBaseDir, nowMs, retentionMs);
    } else if (!skippedBusyProbe) {
      expiredArchiveDirs = pruneOldArchiveDirs(archiveBaseDir, nowMs, retentionMs);
    }
    persistLedger();
  } finally {
    releaseProbeLocks(probeLocks);
  }

  return {
    archiveDir: archived.length > 0 ? archiveRoot : null,
    archivedCount: archived.length,
    archived,
    keptPrefixes: [...keepPrefixes].sort(),
    skippedUnknownProducts: [...skippedUnknownProducts].sort(),
    skippedUnowned: skippedUnowned.sort(),
    skippedExdev: skippedExdev.sort(),
    skippedBusyProbe,
    expiredArchiveDirs,
    errors,
  };
}

export function publishWorkbench(location, journal, persist, places, expected, pubOptions = {}) {
  requireState(!(pubOptions?.revokedRights?.length), 'рабочий корень не принимает отзыв прав кандидата');
  const readSettings = () => {
    const entries = expected.tree.has('scripts/workbench-products.mjs')
      ? registrations(path.join(location.root, 'workbench/products.json')) : [];
    const profileList = contents(path.join(location.root, PROFILES_FILE));
    const roots = [...new Set([...(location.productRoot ? [location.productRoot] : []), ...entries.map(row => row.productRoot)])];
    return {
      entries,
      snapshot: canonical([entries, profileList, ...roots.map(dir => {
        const config = path.join(dir, CONFIG_FILE);
        return [readJson(config), choicesBeside(config)];
      })]),
    };
  };
  const { entries: initialEntries, snapshot: initial } = readSettings();
  const settings = () => readSettings().snapshot;
  const supported = expected.tree.has('scripts/workbench-install.mjs');
  journal.agents = location.profiles;
  const { bundles, ready } = supported ? build(location, places, expected.version, expected, null, JSON.parse(journal.previous), initialEntries) : { bundles: [], ready: null };
  if (Object.hasOwn(journal, 'target')) {
    requireState(canonical(journal.target) === canonical(ready), 'при продолжении изменилась сборка');
    for (const row of creations(location, journal)) removeOwned(row, row.temp);
  } else {
    journal.target = ready;
    persist();
  }
  writeBundles(bundles, journal, persist);
  const verify = (capture = false) => {
    requireState(settings() === initial, 'во время установки изменились настройки');
    if (ready) {
      if (ready.connectors) for (const { name, dir } of location.profiles)
        requireState(canonical(detectConnectors(location.home, dir)) === canonical(ready.connectors[name]),
          'во время установки изменились подключения ' + name);
      checkWorkbenchProfiles(ready, location.home, expected.sha, places);
      const release = checkCaches(ready, expected, capture, location.home);
      if (capture) journal.release = release;
    }
    verifyBundles(bundles);
  };
  verify();
  // Reserve before making a set visible, also on downgrade to a tag
  // without Workbench. Rollback never transfers an id to a new owner.
  const { file, owners } = reservations(location, JSON.parse(journal.previous),
    (ready?.products ?? []).map(row => row.binding));
  if (owners.length && contents(file) !== text(owners)) atomicJson(file, owners);
  if (owners.length) requireState(contents(file) === text(owners), 'не сохранены владельцы состояния');
  for (const ctx of bundles) sameAgents(ctx);
  const nextBytes = text(ready);
  const pubFile = publicationPath(location.root);
  const currentReadyRaw = contents(location.file);
  const alreadySwitched = nextBytes !== null && currentReadyRaw === nextBytes;
  if (!Object.hasOwn(journal, 'previousPublicationRaw')) {
    journal.previousPublicationRaw = readRegularFile(pubFile);
    persist();
  }
  const previousPublication = ready && expected.tree.has('scripts/workbench-publication.mjs')
    ? (journal.previousPublicationRaw !== null
      ? (() => {
        const parsed = JSON.parse(journal.previousPublicationRaw);
        const expectedPrev = alreadySwitched ? journal.previous : undefined;
        // If resuming after switchReady, verify against the saved pre-switch ready.json bytes.
        if (parsed.ready && expectedPrev !== undefined && (expectedPrev === null || claudeReadyDigest(expectedPrev) !== parsed.readySha256)) {
          throw new Error('указатель ready.json не совпадает с записью публикации');
        }
        return alreadySwitched ? parsed : readPublication(location.root, { home: location.home, mode: 'work', allowLegacyPub0: true, expectedReadyBytes: expectedPrev });
      })()
      : (alreadySwitched ? null : readPublication(location.root, { home: location.home, mode: 'work', allowLegacyPub0: true })))
    : null;
  if (previousPublication?.legacyPub0 && nextBytes !== null && !alreadySwitched) {
    // U6 pub 0 forward switch: atomic RENAME_SWAP preserves original ready.json inode & mtime as reserve.
    const reserve = swapReadyForwardFromPub0(location.root, nextBytes);
    journal.pub0Reserve = reserve;
    persist();
  } else {
    switchReady(location, journal.previous, nextBytes);
  }
  if (!ready && stat(pubFile)) {
    fs.unlinkSync(pubFile);
    syncDir(path.dirname(pubFile));
  }
  if (ready && expected.tree.has('scripts/workbench-publication.mjs')) {
    const pub = preparePublication({
      root: location.root,
      home: location.home,
      mode: 'work',
      ready,
      readyBytes: nextBytes,
      packSha256: expected.sha,
      monoRoot: location.root,
      previousPublication,
      knownOrchestrators: pubOptions.knownOrchestrators ?? [],
      selectedAt: pubOptions.selectedAt ?? null,
      codexIncompatibleWithPrior: Boolean(pubOptions.codexIncompatibleWithPrior),
      codexDeferred: Boolean(pubOptions.codexDeferred),
    });
    journal.publicationNumber = pub.number;
    persist();
  }
  return () => {
    verify(true);
    requireState(contents(location.file) === nextBytes, 'не совпадает указатель');
    journal.active = ready;
    persist();
    if (ready) {
      let previousReady = null;
      if (typeof journal.previous === 'string' && journal.previous.trim()) {
        try { previousReady = JSON.parse(journal.previous); } catch { previousReady = null; }
      }
      const publishedFiles = new Map();
      for (const ctx of bundles) {
        for (const role of Object.values(ctx.bundle.roles)) {
          publishedFiles.set(path.join(ctx.agents, role.name + '.md'), role.sha256 ?? sha(role.bytes));
        }
      }
      try {
        const pruned = pruneWorkbenchAgentFiles({
          location,
          ready,
          previousReady,
          publishedFiles,
          retiredProducts: pubOptions.retiredProducts,
          now: pubOptions.now,
          ...(pubOptions.archiveRetentionMs !== undefined ? { archiveRetentionMs: pubOptions.archiveRetentionMs } : {}),
        });
        pubOptions.onPrune?.(pruned);
      } catch (error) {
        pubOptions.onPrune?.({
          archiveDir: null,
          archivedCount: 0,
          archived: [],
          keptPrefixes: [],
          skippedUnknownProducts: [],
          skippedUnowned: [],
          skippedExdev: [],
          skippedBusyProbe: false,
          expiredArchiveDirs: [],
          errors: [error?.message ?? String(error)],
        });
      }
    }
    return ready;
  };
}

export { defaultTransitionRules };

export function finalizeWorkbenchPublication({
  root,
  home,
  mode = 'work',
  readyAt = new Date().toISOString(),
  sessionIds = [],
  ruleContentsFor = null,
}) {
  const pub = markPublicationReady({ root, home, mode, readyAt });
  const bundles = [];
  for (const profile of pub.profiles) {
    for (const claudeId of sessionIds) {
      const rules = ruleContentsFor ? ruleContentsFor(pub, profile, claudeId) : defaultTransitionRules(pub, profile);
      bundles.push(prepareU4Bundle({ root, publication: pub, profile, claudeId, ruleContents: rules }));
    }
  }
  return { publication: pub, u4Bundles: bundles };
}

export function restoreWorkbench(location, journal, rollbackOptions = {}) {
  const rows = creations(location, journal);
  const pubFile = publicationPath(location.root);
  const returningToPub0 = Boolean(journal.pub0Reserve && journal.previous !== null && journal.previousPublicationRaw === null);
  if (returningToPub0) {
    const restored = restorePub0Pointer(location.root, journal.pub0Reserve);
    journal.pub0Restore = restored;
    requireState(restored.ok, restored.reason ?? 'возврат не завершён');
  } else {
    switchReady(location, text(journal.target), journal.previous);
  }
  const priorReadyObj = journal.previous ? JSON.parse(journal.previous) : null;
  if (rollbackOptions.publishRollbackPub && priorReadyObj) {
    // U6: Rollback is a NEW publication N+1 carrying forward testIds & invalidating prior adoptions.
    const currentPub = (() => {
      try { return readPublication(location.root, { home: location.home, mode: 'work', allowLegacyPub0: true }); }
      catch {
        if (journal.previousPublicationRaw) {
          try { return JSON.parse(journal.previousPublicationRaw); } catch { return null; }
        }
        return null;
      }
    })();
    const restoredPriorPub = (() => {
      if (journal.previousPublicationRaw) {
        try { return JSON.parse(journal.previousPublicationRaw); }
        catch { return null; }
      }
      return currentPub?.version === priorReadyObj.version ? currentPub : null;
    })();
    // T7 (П5): When rolling back to a prior publication that itself carried an unresolved
    // Codex incompatibility (e.g. 1.1 Codex deferred -> 1.2 incompat -> 1.3 failed -> rollback to 1.2),
    // preserve its codexIncompatibleWithPrior / codexDeferred / codexMinCompatibleVersion!
    const preservePriorCodexIncompat = Boolean(
      restoredPriorPub?.codexIncompatibleWithPrior === true && restoredPriorPub?.codexDeferred === true,
    );
    const preservePriorCodexDeferred = Boolean(restoredPriorPub?.codexDeferred === true);
    const rb = publishRollbackPublication({
      root: location.root,
      home: location.home,
      mode: 'work',
      ready: priorReadyObj,
      readyBytes: journal.previous,
      packSha256: rollbackOptions.packSha256 ?? null,
      monoRoot: location.root,
      previousPublication: currentPub,
      forcedNumber: rollbackOptions.forcedNumber ?? null,
      knownOrchestrators: rollbackOptions.knownOrchestrators ?? [],
      rollbackOf: rollbackOptions.rollbackOf ?? currentPub?.number ?? null,
      codexIncompatibleWithPrior: preservePriorCodexIncompat,
      codexDeferred: preservePriorCodexDeferred,
    });
    journal.rollbackPublicationNumber = rb.publication.number;
  } else if (Object.hasOwn(journal, 'previousPublicationRaw')) {
    if (journal.previousPublicationRaw === null) {
      if (stat(pubFile)) {
        fs.unlinkSync(pubFile);
        syncDir(path.dirname(pubFile));
      }
    } else {
      atomicPubJson(pubFile, JSON.parse(journal.previousPublicationRaw));
    }
  }
  const dirs = new Set();
  try {
    for (const row of rows) {
      if (removeOwned(row, row.temp, false)) dirs.add(path.dirname(row.temp));
      if (removeOwned(row, row.file, false)) dirs.add(path.dirname(row.file));
    }
  } finally {
    for (const dir of dirs) syncDir(dir);
  }
  if (priorReadyObj && location?.root) {
    try {
      const realRoot = stat(location.root)?.isDirectory() ? fs.realpathSync(location.root) : path.resolve(location.root);
      const ledgerFile = agentFilesLedgerPath(realRoot);
      if (stat(ledgerFile)?.isFile()) {
        const ledger = readAgentFilesLedger(realRoot);
        const restoredPrefixes = new Set();
        addReadyRolePrefixes(restoredPrefixes, priorReadyObj);
        let dirty = false;
        for (const prefix of restoredPrefixes) {
          if (Object.hasOwn(ledger.supersededAt, prefix)) {
            delete ledger.supersededAt[prefix];
            dirty = true;
          }
        }
        if (dirty) {
          writeJsonAtomicClean(ledgerFile, {
            schema: AGENT_FILES_LEDGER_SCHEMA,
            files: ledger.files,
            supersededAt: ledger.supersededAt,
          });
        }
      }
    } catch { /* best-effort ledger refresh on rollback */ }
  }
  journal.active = priorReadyObj;
}

export function retireWorkbenchPlaces(location, journal, isRemoved, persist) {
  const droppedPlaces = (journal.places ?? []).filter(row => isRemoved(row.place));
  const droppedAgents = (journal.agents ?? []).filter(row => isRemoved(row.dir));
  if (!droppedPlaces.length && !droppedAgents.length) return false;
  requireState(!droppedPlaces.some(row => row.kind === 'codex'), 'нельзя исключить обязательный профиль или Codex');
  const realHome = fs.realpathSync(location.home);
  const droppedDirs = new Set([...droppedPlaces.map(row => row.place), ...droppedAgents.map(row => row.dir)]);
  const droppedNames = new Set(droppedAgents.map(row => row.name));
  for (const dir of droppedDirs) {
    const name = resolveProfileName(realHome, dir, { allowCustom: true });
    if (name) droppedNames.add(name);
  }
  if (Object.hasOwn(journal, 'target')) {
    const oldTarget = journal.target;
    const targetProfiles = oldTarget?.packRoots ? readyProfiles(oldTarget, location.home) : [];
    const allowedOwners = [...new Set([...targetProfiles.map(p => p.dir), ...(location.dirs ?? []), ...droppedDirs])];
    const targets = oldTarget?.products ?? (oldTarget ? [oldTarget] : []);
    const removals = [];
    for (const row of journal.created ?? []) {
      requireState(row.temp.startsWith(row.file + '.') && /^[a-f\d-]{36}\.tmp$/.test(row.temp.slice(row.file.length + 1)),
        'неизвестный файл в записи установки');
      let matched = null;
      for (const targetRow of targets) {
        for (const [profile, id] of Object.entries(targetRow?.profiles ?? {})) {
          if (!/^[a-f\d]{64}$/.test(id)) continue;
          if (row.file === path.join(location.root, 'hooks', id, 'stage-helper-hook.mjs')) {
            matched = { kind: 'hook', profile };
            break;
          }
          const prefix = rolePrefix(targetRow.binding?.product ?? 'mono', id);
          const base = path.basename(row.file);
          if (base.startsWith(prefix) && /^[a-z-]+\.md$/.test(base.slice(prefix.length))) {
            matched = { kind: 'role', profile };
            break;
          }
        }
        if (matched) break;
      }
      requireState(Boolean(matched), 'неизвестный файл в записи установки');
      if (matched.kind === 'hook') {
        removals.push(row);
      } else {
        const savedRow = (journal.agents ?? []).find(a => a?.name === matched.profile);
        const expectedProfileDir = targetProfiles.find(p => p.name === matched.profile)?.dir ?? profileDir(location.home, matched.profile);
        const expectedDir = savedRow?.agents ?? path.join(expectedProfileDir, 'agents');
        if (droppedNames.has(matched.profile) && !stat(path.dirname(row.file))) {
          requireState(
            path.dirname(row.file) === expectedDir &&
            path.basename(expectedDir) === 'agents' &&
            path.join(path.dirname(expectedDir), 'agents') === expectedDir &&
            droppedDirs.has(path.dirname(expectedDir)) &&
            Boolean(resolveProfileName(realHome, path.dirname(expectedDir), { allowCustom: true })),
            'неизвестный файл в записи установки',
          );
        } else {
          const agents = savedAgents(location, journal, matched.profile, targetProfiles, allowedOwners);
          requireState(Boolean(agents) && path.dirname(row.file) === agents, 'неизвестный файл в записи установки');
          removals.push(row);
        }
      }
    }
    const currentReady = contents(location.file);
    requireState(currentReady === journal.previous || currentReady === text(oldTarget), 'изменён указатель ' + location.file);
    if (currentReady === text(oldTarget)) {
      switchReady(location, text(oldTarget), journal.previous);
    }
    for (const row of removals) {
      removeOwned(row, row.temp);
      removeOwned(row, row.file);
    }
    journal.created = [];
    delete journal.target;
    delete journal.release;
  }
  const prior = journal.previous ? JSON.parse(journal.previous) : null;
  const priorDirs = prior ? readyProfiles(prior, location.home).map(p => p.dir) : [];
  journal.retained ??= [];
  for (const row of droppedPlaces) {
    if (row.kind !== 'claude' || !priorDirs.includes(row.place)) continue;
    if (!journal.retained.some(item => item.place === row.place)) {
      journal.retained.push({ kind: 'claude', place: row.place, workbench: true,
        ...(row.workbenchProject ? { workbenchProject: row.workbenchProject } : {}) });
    }
  }
  journal.places = (journal.places ?? []).filter(row => !isRemoved(row.place));
  if (Array.isArray(journal.agents)) journal.agents = journal.agents.filter(row => !isRemoved(row.dir));
  if (Array.isArray(journal.initialAgents)) journal.initialAgents = journal.initialAgents.filter(row => !isRemoved(row.dir));
  if (journal.rollbackPins) {
    for (const key of Object.keys(journal.rollbackPins)) {
      if (isRemoved(key)) delete journal.rollbackPins[key];
    }
    if (!Object.keys(journal.rollbackPins).length) delete journal.rollbackPins;
  }
  persist();
  return true;
}

// An old pointer is usable only if both caches and all definitions still
// match it. This includes failed repairs of the very same version.
export function verifyRestoredWorkbench(location, journal, places, target, progressFile) {
  const ready = journal.active;
  if (!ready) return;
  const expected = target('v' + ready.version);
  // T7 (П4 = «да»): when Codex is outside the Workbench update/rollback set, do not require Codex on ready.version.
  if (!journal.codexOutsideWorkbench) {
    const codex = places.find(p => p.kind === 'codex' && p.place === journal.codex);
    requireState(codex?.verified && codex.actual === ready.version && codex.folders.length === 1,
      `${journal.codex}: не восстановлена единственная копия Codex, ожидалась ${ready.version}, найдена ${codex?.actual || 'неизвестная версия'}`);
  }
  checkWorkbenchProfiles(ready, location.home, expected.sha, places);
  const release = checkCaches(ready, expected, true, location.home);
  const rebuilt = build(location, places, ready.version, expected, ready);
  requireState(text(rebuilt.ready) === contents(location.file) && text(ready) === text(rebuilt.ready), 'комплект не восстановлен');
  for (const { binding } of ready.products ?? []) {
    for (const copy of binding.checkouts) checkProduct(binding, copy.dir, 'work');
  }
  verifyBundles(rebuilt.bundles);
  journal.release = release;
  // checkReady always reads the active version's journal. A cross-tag
  // rollback recreated its files, so refresh only that version's stamps.
  const active = path.join(location.root, 'landing/install', 'v' + ready.version + '.progress.json');
  if (ready.products && progressFile && active !== progressFile) {
    const progress = JSON.parse(contents(active));
    const saved = progress.workbench;
    requireState(text(withoutAntigravity(saved?.active)) === text(withoutAntigravity(ready)) && saved.release?.algorithm === release.algorithm &&
      canonical(saved.release.tree) === canonical(release.tree), 'изменён журнал восстановленной версии');
    saved.release.stamps = release.stamps;
    atomicJson(active, progress);
    requireState(canonical(readJson(active)) === canonical(progress), 'не подтверждён журнал восстановленной версии');
  }
}

// Run from the verified release. The host's marketplace check alone does
// not prove that the installer ever reached the common pointer.
export function verifyWorkbenchRelease(options, installed, version, sha) {
  const location = workbenchLocation(options, installed?.workbench);
  requireState(!options.required || location, 'продукт выпуска изменился');
  if (location) checkReady(location, { installed, version, sha });
}

function checkReady(location, release, cwd, { antigravity = false, before: sessionBefore = Infinity, allowVersionSelection = false } = {}) {
  const { file, home, root, productRoot } = location;
  const before = contents(file);
  if (before === null) throw new Error(NOT_INSTALLED);
  const ready = JSON.parse(before);
  requireState(ready?.mode === 'work' && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(ready.version) &&
    !(ready.revokedRights?.length) &&
    (ready.productRoot ?? null) === (productRoot ?? null) && ready.packRoot === firstPack(ready, home), 'не подтверждена полная установка');
  checkAntigravityPointer(ready, home);
  const pub = readPublication(root, { home, mode: 'work', allowLegacyPub0: true });
  requireState(Boolean(pub && pub.ready && pub.readySha256 === claudeReadyDigest(before)), 'публикация рабочего корня ещё не готова или повреждена');
  const dirs = readyProfiles(ready, home).map(p => p.dir);
  const base = path.join(root, 'landing/install', 'v' + ready.version);
  const { sha: expectedSha, version } = readJson(base + '.json');
  const progress = readJson(base + '.progress.json');
  requireState(ready.version === version && text(withoutAntigravity(progress.workbench?.active)) === text(withoutAntigravity(ready)),
    'не совпадают комплект и запись установки');
  const currentPack = path.resolve(import.meta.dirname, '..');
  let delegatedTarget = null;
  const codexOutside = Boolean(progress.workbench?.codexOutsideWorkbench);
  const codexDeferred = Boolean(codexOutside && progress.workbench?.codexDeferred);
  if (release) {
    const { installed } = release;
    const sites = rows => canonical(rows
      .filter(row => !(codexOutside && row.kind === 'codex'))
      .map(({ kind, place }) => canonical([kind, place])).sort());
    requireState(sites(progress.places) === sites(progress.workbench.places), 'изменился состав мест установки');
    checkAntigravityPointer(installed.workbench, home);
    const comparePlaces = rows => codexOutside ? rows.filter(row => row.kind !== 'codex') : rows;
    requireState(expectedSha === release.sha && version === release.version && progress.outcome === 'installed' &&
      canonical(comparePlaces(progress.places)) === canonical(comparePlaces(installed.places)) && installed.workbench &&
      canonical(withoutAntigravity(ready)) === canonical(withoutAntigravity(installed.workbench)),
      'не совпадают выпуск, отчёт и установленный комплект');
  } else if (!Object.values(ready.packRoots).includes(currentPack)) {
    requireState(allowVersionSelection && !process.env.MONO_WB_NO_REEXEC,
      'проверка запущена из другой версии плагина');
    delegatedTarget = ready.packRoots;
  }
  if (antigravity) {
    const selected = selectProduct(ready, cwd);
    const released = progress.workbench.release;
    const expected = { tree: new Map(released.tree), algorithm: released.algorithm };
    verifyAntigravityPack(home, ready, expectedSha, expected, sessionBefore);
    requireState(contents(file) === before, 'сменился комплект');
    return { ready, selected, publication: pub };
  }
  for (const { name: profile, dir } of readyProfiles(ready, home)) {
    const place = progress.places.find(p => p.kind === 'claude' && p.place === dir);
    requireState(place?.verified && place.folders.length === 1 && fs.realpathSync(place.folders[0]) === ready.packRoots[profile],
      'не подтверждён профиль ' + profile);
  }
  if (!codexOutside || !codexDeferred) {
    const codex = progress.places.find(p => p.kind === 'codex' && p.place === progress.workbench.codex);
    requireState(codex?.verified && codex.actual === version && codex.folders.length === 1,
      `нет подтверждения Codex в ${progress.workbench.codex}, ожидалась версия ${version}, найдена ${codex?.actual ?? 'неизвестна'}`);
    if (codex.mode === 'side-by-side') {
      const storeCheck = verifyReleaseDir(codex.folders[0], { expectedCommit: expectedSha, fullHash: Boolean(release) });
      requireState(storeCheck.ok, `не подтверждён side-by-side выпуск Codex в ${codex.folders[0]}: ${storeCheck.reason}`);
      if (codex.entryDir) {
        requireState(Boolean(stat(path.join(codex.entryDir, 'SKILL.md'))?.isFile()), `отсутствует точка входа Codex в ${codex.entryDir}`);
      }
    } else if (release) {
      const active = path.resolve(process.env.CODEX_HOME || path.join(home, '.codex'));
      requireState(codex.place === active,
        `другая активная установка Codex в ${active}, ожидалась версия ${version} в ${codex.place}, найденная версия неизвестна`);
      // A remembered home can still contain the old cache after it switches source.
      for (const place of progress.places.filter(p => p.kind === 'codex')) {
        if (place.mode === 'side-by-side') continue;
        let found = 'неизвестна';
        try {
          const entries = codexEntries(place, process.env, { marketplace: 'mono-marketplace' }).filter(row => row.pluginId === 'mono@mono-marketplace');
          found = entries.map(row => row.version).join(', ') || found;
          if (entries.some(row => row.enabled === false || row.version !== version) ||
              canonical(entries.map(row => row.source?.path).sort()) !== canonical([...place.folders].sort()) ||
              codexRef(place) !== 'v' + version)
            throw new Error('не совпадают версия, папка или источник');
        } catch (error) {
          requireState(false, `не подтверждена регистрация Codex в ${place.place}, ожидалась версия ${version}, найдена ${found}. ${error.message}`);
        }
      }
    }
  }
  const selected = release ? undefined : [selectProduct(ready, cwd)];
  checkWorkbenchProfiles(ready, home, expectedSha, progress.places, selected, cwd);
  const released = progress.workbench.release;
  const expected = { tree: new Map(released.tree), algorithm: released.algorithm };
  for (const place of progress.places) {
    if (codexOutside && codexDeferred && place.kind === 'codex') continue;
    if (!release && !dirs.includes(place.place)) continue;
    requireState(place.verified && place.actual === version && place.folders.length > 0, 'изменился состав установки');
    if (place.kind === 'codex' && place.mode === 'side-by-side') {
      for (const folder of place.folders) {
        const storeCheck = verifyReleaseDir(folder, { expectedCommit: expectedSha, fullHash: Boolean(release) });
        requireState(storeCheck.ok, `Codex в ${place.place}, ожидалась версия ${version}, найдена ${place.actual}. ${storeCheck.reason}`);
      }
      continue;
    }
    for (const folder of place.folders) {
      try {
        directory(folder);
        // Release acceptance ignores cached proof and hashes all files once more.
        verifyTree(folder, expected, place.kind, undefined,
          { verified: !release && released.stamps?.[folder] });
        if (place.kind === 'codex' && codexProof(folder, process.env, progress.wave).gitCommitSha !== expectedSha)
          throw new Error('не подтверждён коммит Codex');
      } catch (error) {
        if (place.kind !== 'codex') throw error;
        requireState(false, `Codex в ${place.place}, ожидалась версия ${version}, найдена ${place.actual}. ${error.message}`);
      }
    }
  }
  let bundles;
  if (release) {
    const entries = registrations(path.join(root, 'workbench/products.json'));
    requireState(canonical(entries) === canonical(ready.products.map(p => p.binding)), 'изменилась регистрация');
    for (const product of ready.products) checkBundles(location, ready, product);
  } else if (delegatedTarget) {
    // Active publication's tree passed cryptographic verification above; delegate
    // bundle & adoption checks to the verified target pack's own reader.
    const activeProfile = sessionProfile(ready, home, sessionDirectory(home));
    const verifiedPack = delegatedTarget[activeProfile];
    requireState(Boolean(verifiedPack), 'не найден проверенный пакет профиля ' + activeProfile);
    const out = execFileSync(process.execPath, [path.join(verifiedPack, 'scripts/workbench-install.mjs')], {
      cwd,
      env: { ...process.env, MONO_WB_NO_REEXEC: '1' },
      encoding: 'utf8',
      timeout: 30000,
    }).trim();
    requireState(out === verifiedPack, 'подтверждённый путь активной публикации не совпал');
    return { ready, bundles: null, publication: pub };
  } else bundles = checkBundles(location, ready, selected[0], cwd);
  requireState(contents(file) === before, 'сменился комплект');
  return { ready, bundles, publication: pub };
}

function readVerifiedBoundPack(explicitBound = null, env = process.env) {
  const candidate = explicitBound ?? boundPackRoot(env);
  if (!candidate) return null;
  const info = stat(candidate);
  requireState(Boolean(info?.isDirectory() && !info.isSymbolicLink()), 'неверный привязанный пакет ' + candidate);
  const realDir = fs.realpathSync(candidate);
  const verFile = path.join(realDir, 'VERSION');
  const verRaw = contents(verFile);
  requireState(Boolean(verRaw && verRaw.trim()), 'отсутствует VERSION в привязанном пакете ' + realDir);
  if (stat(path.join(realDir, RELEASE_MANIFEST_FILE))) {
    const check = verifyReleaseDir(realDir, { fullHash: false });
    requireState(check.ok, 'повреждён привязанный пакет: ' + check.reason);
  }
  return { packRoot: realDir, version: verRaw.trim() };
}

// Called by the session reader on every work path, including completion.
// The pointer, journal and caches are shared. Settings and roles are local.
export function verifyWorkPair(cwd, expected, profile, before = Infinity, options = {}) {
  const home = fs.realpathSync(os.homedir());
  const defaultWorkRoot = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const activeProbeRoot = options.probeRoot ?? probeRoot;
  if (expected?.mode === 'probe') {
    const file = path.join(activeProbeRoot, 'workbench/ready.json');
    const bundles = checkBundles({ home, root: activeProbeRoot }, expected, selectProduct(expected, cwd), cwd);
    requireState(canonical(JSON.parse(contents(file))) === canonical(expected), 'сменилась проба');
    return bundles[profile];
  }
  // U10 + U27: When invoked as CLI version selector for a known Claude session,
  // resolve the session's root (work or probe) and verify adoption if transitioning.
  let root = defaultWorkRoot;
  let sessionMode = 'work';
  let claudeSid = options.sessionId ?? (process.env.CLAUDE_SESSION_ID || null);
  let sessionCls = null;
  let sessionRegMs = NaN;
  let sessionJournalFile = null;
  if (!expected && !profile && options.allowVersionSelection) {
    try {
      const budget = processBudget();
      if (workbenchClient('оркестратор', budget) === 'claude') {
        const configDir = sessionDirectory(home);
        const live = currentSession(configDir, cwd, budget, undefined, claudeSid ?? undefined);
        if (typeof live === 'string' && live) {
          if (claudeSid && claudeSid !== live) throw new Error('другая сессия Workbench');
          claudeSid = live;
        }
      }
    } catch (error) {
      const msg = error?.message ?? '';
      const absent = msg === 'не подтверждён процесс Linear Coding Worker' ||
        msg === 'нет регистрации сессии процесса Claude';
      if (!absent) throw error;
    }
  }
  if (!expected && !profile && claudeSid) {
    const configDir = sessionDirectory(home);
    const workPub = readPublication(defaultWorkRoot, { home, mode: 'work', allowLegacyPub0: true });
    const proc = readSessionProcessRecord(configDir, claudeSid, { checkAlive: false });
    sessionJournalFile = locateSessionJournal(configDir, claudeSid, cwd);
    sessionRegMs = proc.record?.procStart ? (typeof proc.record.procStart === 'number'
      ? (proc.record.procStart > 1e12 ? proc.record.procStart : proc.record.procStart * 1000)
      : Date.parse(String(proc.record.procStart).endsWith('Z') ? proc.record.procStart : proc.record.procStart + ' UTC')) : NaN;
    sessionCls = classifySession({
      home,
      claudeId: claudeSid,
      authentic: proc.found ? !proc.error && Boolean(proc.record) : true,
      authReason: proc.error,
      journalFile: sessionJournalFile,
      regMs: sessionRegMs,
      workPublication: workPub,
    });
    if (sessionCls.membership === 'isolated') throw new Error(sessionCls.isolatedReason);
    if (sessionCls.membership === 'probe') {
      const resolved = resolveSessionPublication({
        home,
        classification: sessionCls,
        workPublication: workPub,
        requestedMode: sessionCls.purpose === 'acceptance' && workPub?.ready && !workPub.legacyPub0 ? 'work' : 'probe',
      });
      if (!resolved.ok) throw new Error(resolved.reason);
      root = resolved.root;
      sessionMode = resolved.publication.mode;
    }
  }
  const file = path.join(root, 'workbench/ready.json');
  if (sessionMode === 'probe') {
    const saved = contents(file);
    if (saved === null) throw new Error(NOT_INSTALLED);
    const pointer = JSON.parse(saved);
    const pub = readPublication(root, { home, mode: 'probe', allowLegacyPub0: false });
    requireState(Boolean(pub && pub.ready && pub.readySha256 === claudeReadyDigest(saved)), 'публикация корня проб ещё не готова или повреждена');
    const selected = sessionProfile(pointer, home, sessionDirectory(home));
    const targetPack = pointer.packRoots?.[selected];
    requireState(Boolean(targetPack) && targetPack === pub.packRoots?.[selected], 'не найден проверенный пакет профиля ' + selected);
    requireState(Boolean(stat(targetPack)?.isDirectory()), 'отсутствует папка пакета ' + targetPack);
    const currentPack = fs.realpathSync(path.resolve(import.meta.dirname, '..'));
    const crossVersion = fs.realpathSync(path.resolve(targetPack)) !== currentPack;
    if (crossVersion) {
      requireState(Boolean(options.allowVersionSelection) && !process.env.MONO_WB_NO_REEXEC,
        'проверка запущена из другой версии плагина');
    }
    checkBundles({ home, root }, pointer, selectProduct(pointer, cwd), cwd, { allowTargetPackRoles: crossVersion });
    return pointer.packRoots[selected];
  }
  const saved = expected ? undefined : contents(file);
  if (saved === null) throw new Error(NOT_INSTALLED);
  const pointer = expected ?? JSON.parse(saved);
  // MONO-1090 / side-by-side: respect MONO_BOUND_PACK_ROOT for continuing sessions even after
  // ready.json moves to a newer version (never redirect a bound session to the newer pack root).
  const bound = readVerifiedBoundPack(options.boundPack ?? null, process.env);
  if (bound) {
    requireState(pointer?.mode === 'work', 'не подтверждена рабочая установка');
    const selectedProduct = selectProduct(pointer, cwd);
    if (!expected && !profile) {
      return bound.packRoot;
    }
    const currentPack = fs.realpathSync(path.resolve(import.meta.dirname, '..'));
    requireState(bound.packRoot === currentPack, 'не совпадает привязанный пакет');
    if (profile === ANTIGRAVITY_PROFILE) {
      return {
        product: selectedProduct.binding.product,
        productRoot: selectedProduct.binding.productRoot,
        binding: selectedProduct.binding,
        mode: pointer.mode,
        profile: ANTIGRAVITY_PROFILE,
        version: bound.version,
      };
    }
    const connectors = pointer.connectors?.[profile] ?? {};
    return buildWorkbenchRoles({
      productRoot: selectedProduct.binding.productRoot,
      binding: selectedProduct.binding,
      profile,
      mode: pointer.mode,
      hookRoot: path.join(root, 'hooks'),
      connectors,
      revokedRights: [],
    });
  }
  const { productRoot = null } = pointer;
  let selected = profile;
  if (!selected) {
    const budget = processBudget();
    if (workbenchClient('оркестратор', budget) === ANTIGRAVITY_PROFILE) {
      currentAntigravitySession(cwd, budget);
      selected = antigravityProfile(pointer, home);
    } else {
      selected = sessionProfile(pointer, home, sessionDirectory(home));
    }
  }
  const isAgy = selected === ANTIGRAVITY_PROFILE;
  const allowVersionSelection = Boolean(options.allowVersionSelection);
  const { ready, bundles, selected: product, publication } = checkReady(
    { home, root, file, productRoot }, null, cwd, { antigravity: isAgy, before, allowVersionSelection }
  );
  requireState(!expected || canonical(ready) === canonical(expected), 'сменился комплект');
  // MONO-1090: No U4 adoption refusal or MIN_CLAUDE_VERSION gate during version selection;
  // isolated probe sessions still stay separated.
  if (allowVersionSelection && !isAgy && claudeSid && publication && !publication.legacyPub0) {
    const configDir = sessionDirectory(home);
    const proc = readSessionProcessRecord(configDir, claudeSid, { checkAlive: false });
    const journalFile = locateSessionJournal(configDir, claudeSid, cwd);
    const regMs = proc.record?.procStart ? (typeof proc.record.procStart === 'number'
      ? (proc.record.procStart > 1e12 ? proc.record.procStart : proc.record.procStart * 1000)
      : Date.parse(String(proc.record.procStart).endsWith('Z') ? proc.record.procStart : proc.record.procStart + ' UTC')) : NaN;
    const cls = classifySession({ home, claudeId: claudeSid, profile: selected, journalFile, regMs, workPublication: publication });
    if (cls.membership === 'isolated') throw new Error(cls.isolatedReason);
  }
  if (isAgy && profile) {
    return { product: product.binding.product, productRoot: product.binding.productRoot,
      binding: product.binding, mode: ready.mode, profile: ANTIGRAVITY_PROFILE, version: ready.version };
  }
  if (profile) return bundles[profile];
  return ready.packRoots[selected];
}

function checkBundles({ home, root }, ready, { binding, profiles: ids }, cwd = binding.productRoot, { allowTargetPackRoles = false } = {}) {
  const bundles = {}, snapshots = new Map();
  const profiles = readyProfiles(ready, home);
  const allowedOwners = profiles.map(p => p.dir);
  const currentPack = fs.realpathSync(path.resolve(import.meta.dirname, '..'));
  for (const { name: profile, dir } of profiles) {
    const connectors = ready.connectors?.[profile];
    requireState(connectors, 'нет подключений профиля ' + profile);
    const revokedRights = ready.mode === 'probe' ? (ready.revokedRights ?? []) : [];
    const targetPack = ready.packRoots?.[profile];
    let bundle = null;
    if (allowTargetPackRoles && targetPack) {
      requireState(Boolean(stat(targetPack)?.isDirectory()), 'отсутствует папка пакета ' + targetPack);
      const realTarget = fs.realpathSync(path.resolve(targetPack));
      if (realTarget !== currentPack) {
        const rolesScript = path.join(realTarget, 'scripts/workbench-roles.mjs');
        requireState(Boolean(stat(rolesScript)?.isFile()), 'отсутствует сборщик ролей в ' + realTarget);
        const args = [
          rolesScript,
          '--product', binding.productRoot,
          '--profile', profile,
          '--mode', ready.mode,
          '--hooks', path.join(root, 'hooks'),
          '--binding', JSON.stringify(binding),
          '--connectors', JSON.stringify(connectors),
        ];
        if (revokedRights.length) args.push('--revoked-rights', JSON.stringify(revokedRights));
        bundle = JSON.parse(execFileSync(process.execPath, args, {
          encoding: 'utf8',
          timeout: 30_000,
          maxBuffer: 4 * 1024 * 1024,
        }));
      }
    }
    if (!bundle) {
      bundle = buildWorkbenchRoles({ productRoot: binding.productRoot, binding, profile, mode: ready.mode,
        hookRoot: path.join(root, 'hooks'), connectors, revokedRights });
    }
    requireState(bundle.version === ready.version && bundle.fingerprint === ids[profile],
      'устаревшая сборка ' + binding.product + ' ' + profile);
    verifyWorkbenchBundle({ bundle, configDir: dir, cwd, agents: agentsDir(dir, { home, allowedOwners }), home, allowedOwners }, snapshots);
    bundles[profile] = bundle;
  }
  return bundles;
}

if (isMain(import.meta.url)) {
  try {
    console.log(verifyWorkPair(fs.realpathSync('.'), undefined, undefined, Infinity, { allowVersionSelection: true }));
  } catch (error) {
    console.error(error.message?.startsWith('Workbench, ') ? error.message
      : 'Workbench, оркестратор: ' + error.message + (error.message?.endsWith('.') ? '' : '.') + ' Сверьте установку и примите актуальную публикацию.');
    process.exitCode = 1;
  }
}

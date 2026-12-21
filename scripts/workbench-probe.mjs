// Run outside chats with the real HOME. Only generated definitions share
// the profiles. Readiness, hooks, publication records and recovery belong to
// each isolated probe root (never touching the work installation or foreign entries).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { durableDirectory, isMain, tryDescriptorLock } from './runtime.mjs';
import { home as defaultHome, hostKind, root as defaultWorkRoot, probeRoot as defaultLegacyProbeRoot } from './workbench-host.mjs';
import { registrations } from './workbench-products.mjs';
import { buildWorkbenchRoles, normalizeRevokedRights } from './workbench-roles.mjs';
import { defaultTransitionRules, finalizeWorkbenchPublication, pinAgents, publishProbe } from './workbench-install.mjs';
import { configuredProfiles, detectConnectors, discoverProfiles, profileName, PROFILES_FILE } from './workbench-profiles.mjs';
import {
  JQ_DEFAULT_BIN,
  buildU3HookEntry,
  canCleanupCandidateRoot,
  handoverTestSession,
  installBoundaryScript,
  monoStateRoot,
  probeRootFor,
  readProbeManifest,
  readPublication,
  recordAdoption,
  removeSettingsHook,
  removeU12DeliveryBanHook,
  reserveTestSession,
  retargetTestSession,
  retireTestSession,
  upsertSettingsHook,
  upsertU12DeliveryBanHook,
  validProbeLabel,
  verifyJq,
  writeProbeManifest,
} from './workbench-publication.mjs';

export function prepareLabeledProbe({
  home = defaultHome,
  workRoot = monoStateRoot(home),
  registry,
  label,
  manifest,
  revokedRights = null,
  extraProfiles = [],
  packRoot = path.resolve(import.meta.dirname, '..'),
  markReady = true,
  jqBin = JQ_DEFAULT_BIN,
  nodeBin = process.execPath,
  env = process.env,
}) {
  if (!validProbeLabel(label)) throw new Error('Неверная метка корня проб: ' + label);
  verifyJq(jqBin);
  const revoked = normalizeRevokedRights(revokedRights ?? manifest?.revokedRights ?? []);
  const realHome = fs.realpathSync(path.resolve(home));
  const root = probeRootFor(realHome, label);
  const location = { home: realHome, root, file: path.join(root, 'workbench/ready.json') };
  for (let dir = root; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const info = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (info && (!info.isDirectory() || fs.realpathSync(dir) !== dir)) throw new Error('Неверная папка пробы ' + dir);
  }
  durableDirectory(root);
  const fd = fs.openSync(root, 'r');
  try {
    if (!tryDescriptorLock(fd, { exclusive: true })) throw new Error('Проба уже обновляется');
    const normalizedManifest = {
      ...manifest,
      schema: 1,
      label,
      packRoot,
      ...(revoked.length ? { revokedRights: revoked } : {}),
    };
    const savedManifest = writeProbeManifest(root, normalizedManifest);

    const listed = configuredProfiles(path.join(workRoot, PROFILES_FILE));
    const discovered = discoverProfiles(realHome, [...listed, ...extraProfiles, ...(env.CLAUDE_CONFIG_DIR ? [env.CLAUDE_CONFIG_DIR] : [])]);
    const profiles = discovered.filter(p => savedManifest.manifest.profiles.includes(p.name));
    if (profiles.length !== savedManifest.manifest.profiles.length) {
      throw new Error('В профилях машины отсутствуют профили из манифеста корня проб');
    }
    const allowedOwners = profiles.map(p => p.dir);
    // Isolate candidate boundary script inside the probe root so working hooks stay untouched.
    const { script: boundaryScript } = installBoundaryScript(root, path.join(packRoot, 'scripts'));
    const tag = 'probe:' + label;

    // Order per U27 + U12: registry & manifest -> temporary U3 entry + U12 delivery ban -> publication -> readiness.
    for (const prof of profiles) {
      const addressed = savedManifest.manifest.sessions
        .filter(s => s.profile === prof.name)
        .map(s => s.claudeId);
      const entry = buildU3HookEntry({
        tag,
        sessionIds: addressed,
        root,
        monoRoot: workRoot,
        profile: prof.name,
        configDir: prof.dir,
        mode: 'probe',
        boundaryScript,
        nodeBin,
        jqBin,
      });
      const sf = path.join(prof.dir, 'settings.json');
      upsertSettingsHook(sf, tag, entry);
      if (addressed.length) {
        upsertU12DeliveryBanHook(sf, addressed, { jqBin });
      }
    }

    const products = registrations(registry, 'probe').map(binding => ({ binding, profiles: {} }));
    const bundles = [], connectors = {}, packRoots = {}, profileDirs = {};
    for (const profile of profiles) {
      const { name, dir } = profile;
      pinAgents(profile, { home: realHome, allowedOwners });
      connectors[name] = detectConnectors(realHome, dir);
      packRoots[name] = packRoot;
      if (profileName(realHome, dir) === null) profileDirs[name] = dir;
    }
    for (const entry of products) {
      const { binding } = entry;
      for (const pinned of profiles) {
        const { name: profile, dir, agents } = pinned;
        const bundle = buildWorkbenchRoles({
          productRoot: binding.productRoot,
          binding,
          profile,
          mode: 'probe',
          hookRoot: path.join(root, 'hooks'),
          connectors: connectors[profile],
          revokedRights: revoked,
        });
        bundles.push({ bundle, configDir: dir, cwd: binding.productRoot, agents, pinned, home: realHome, allowedOwners });
        entry.profiles[profile] = bundle.fingerprint;
      }
    }
    const hasCustomDirs = Object.keys(profileDirs).length > 0;
    const target = {
      mode: 'probe',
      label,
      products,
      packRoot,
      packRoots,
      ...(hasCustomDirs ? { profileDirs } : {}),
      ...(revoked.length ? { revokedRights: revoked } : {}),
      connectors,
      version: bundles[0].bundle.version,
    };
    const preparedPub = publishProbe(location, bundles, target, {
      label,
      monoRoot: workRoot,
      knownOrchestrators: savedManifest.manifest.sessions.map(s => s.claudeId),
    });
    let readyResult = null;
    if (markReady) {
      readyResult = finalizeWorkbenchPublication({
        root,
        home: realHome,
        mode: 'probe',
        sessionIds: savedManifest.manifest.sessions.map(s => s.claudeId),
        ruleContentsFor: (pub, prof) => defaultTransitionRules(pub, prof),
      });
    }
    return {
      root,
      readyFile: location.file,
      manifest: savedManifest.manifest,
      publication: readyResult?.publication ?? preparedPub,
      u4Bundles: readyResult?.u4Bundles ?? [],
    };
  } finally {
    fs.closeSync(fd);
  }
}

// Independent out-of-process cleanup for a labeled probe root (repeat-safe).
// Removes ONLY the temporary U3 entry matching `probe:<label>` from settings.json;
// preserves foreign settings, work entry, test registry, and optionally the probe root.
export function cleanupLabeledProbe({
  home = defaultHome,
  workRoot = monoStateRoot(home),
  label,
  extraProfiles = [],
  keepRoot = false,
  env = process.env,
}) {
  if (!validProbeLabel(label)) throw new Error('Неверная метка корня проб: ' + label);
  const realHome = fs.realpathSync(path.resolve(home));
  const root = probeRootFor(realHome, label);
  const tag = 'probe:' + label;
  const listed = configuredProfiles(path.join(workRoot, PROFILES_FILE));
  const profiles = discoverProfiles(realHome, [...listed, ...extraProfiles, ...(env.CLAUDE_CONFIG_DIR ? [env.CLAUDE_CONFIG_DIR] : [])]);
  const removedFrom = [];
  const deliveryBanStatus = [];
  for (const prof of profiles) {
    const sf = path.join(prof.dir, 'settings.json');
    if (removeSettingsHook(sf, tag, { removeEmptyFile: false })) {
      removedFrom.push(sf);
    }
    // U12 delivery ban is removed ONLY when ALL listed IDs have completion receipts.
    deliveryBanStatus.push({ settingsFile: sf, ...removeU12DeliveryBanHook(sf, workRoot, { removeEmptyFile: false }) });
  }
  if (!keepRoot && fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    const location = { home: realHome, root, file: path.join(root, 'workbench/ready.json') };
    const fd = fs.openSync(root, 'r');
    try {
      if (!tryDescriptorLock(fd, { exclusive: true })) throw new Error('Проба уже обновляется');
      if (fs.lstatSync(path.join(root, 'workbench/probe.json'), { throwIfNoEntry: false })) {
        publishProbe(location, null, null, { label });
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  return { label, root, removedFrom, deliveryBanStatus, keptRoot: keepRoot };
}

// U25 candidate-2 cleanup: allowed ONLY after ALL acceptance sessions have handedOver === true
// and none are pending/isolated/dropped. Never wakes any chat; never removes U12 delivery ban
// while any listed ID lacks a completion receipt.
export function cleanupCandidateAfterHandover({
  home = defaultHome,
  workRoot = monoStateRoot(home),
  label,
  expectedSessionIds = null,
  extraProfiles = [],
  env = process.env,
}) {
  if (!validProbeLabel(label)) throw new Error('Неверная метка корня проб: ' + label);
  const realHome = fs.realpathSync(path.resolve(home));
  const candidateRoot = probeRootFor(realHome, label);
  const check = canCleanupCandidateRoot(workRoot, { home: realHome, candidateRoot, expectedSessionIds });
  if (!check.canCleanup) {
    return { cleaned: false, keptRoot: true, ...check };
  }
  const cleaned = cleanupLabeledProbe({ home: realHome, workRoot, label, extraProfiles, keepRoot: false, env });
  return { cleaned: true, ...cleaned, ...check };
}

function usageError() {
  throw new Error('workbench-probe.mjs prepare <registry> [--label LABEL --manifest FILE] [--profile DIR] [--no-ready] | mark-ready --label LABEL | adopt (--label LABEL | --work) --profile PROFILE --session SID --journal FILE | reserve ... | retarget ... | retire ... | cleanup [--label LABEL] [--keep-root]');
}

function manage(action, ...rest) {
  if (hostKind('probe') === 'workbench') throw new Error('Подготовьте пробу вне чата Workbench.');
  const home = defaultHome;
  const workRoot = defaultWorkRoot;

  if (action === 'reserve') {
    const opts = {};
    for (let i = 0; i < rest.length; i += 2) {
      if (!rest[i]?.startsWith('--') || rest[i + 1] === undefined) usageError();
      opts[rest[i].slice(2)] = rest[i + 1];
    }
    const res = reserveTestSession(workRoot, {
      workbenchId: opts['workbench-id'],
      claudeId: opts['claude-id'],
      profile: opts.profile,
      purpose: opts.purpose ?? 'probe',
      root: opts.root ?? null,
    });
    console.log(JSON.stringify(res));
    return;
  }

  if (action === 'retarget') {
    const opts = {};
    for (let i = 0; i < rest.length; i += 2) {
      if (!rest[i]?.startsWith('--') || rest[i + 1] === undefined) usageError();
      opts[rest[i].slice(2)] = rest[i + 1];
    }
    const res = retargetTestSession(workRoot, {
      claudeId: opts['claude-id'],
      fromRoot: opts['from-root'] ?? null,
      toRoot: opts['to-root'],
      home,
    });
    console.log(JSON.stringify(res));
    return;
  }

  if (action === 'retire') {
    const opts = {};
    for (let i = 0; i < rest.length; i += 2) {
      if (!rest[i]?.startsWith('--') || rest[i + 1] === undefined) usageError();
      opts[rest[i].slice(2)] = rest[i + 1];
    }
    const res = retireTestSession(workRoot, {
      workbenchId: opts['workbench-id'],
      claudeId: opts['claude-id'],
      profile: opts.profile ?? 'claude',
      purpose: opts.purpose ?? 'probe',
    });
    console.log(JSON.stringify(res));
    return;
  }

  if (action === 'handover') {
    const opts = {};
    for (let i = 0; i < rest.length; i += 2) {
      if (!rest[i]?.startsWith('--') || rest[i + 1] === undefined) usageError();
      opts[rest[i].slice(2)] = rest[i + 1];
    }
    const rightsCheck = opts['rights-file']
      ? JSON.parse(fs.readFileSync(opts['rights-file'], 'utf8'))
      : opts['rights-json'] ? JSON.parse(opts['rights-json']) : null;
    const candidateRoot = opts['candidate-root'] ?? (opts.label ? probeRootFor(home, opts.label) : null);
    const res = handoverTestSession(workRoot, {
      home,
      claudeId: opts['claude-id'],
      candidateRoot,
      profile: opts.profile ?? null,
      journalFile: opts.journal ?? null,
      rightsCheck,
      deliveryAttempts: opts['delivery-attempts'] !== undefined ? Number(opts['delivery-attempts']) : 0,
      newProjectRecords: opts['new-records'] !== undefined ? Number(opts['new-records']) : 0,
      activeElapsedMs: opts['elapsed-ms'] !== undefined ? Number(opts['elapsed-ms']) : undefined,
    });
    console.log(JSON.stringify(res));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (action === 'cleanup-delivery-ban') {
    const extraProfiles = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--profile' && rest[i + 1]) extraProfiles.push(rest[++i]);
      else usageError();
    }
    const realHome = fs.realpathSync(path.resolve(home));
    const listed = configuredProfiles(path.join(workRoot, PROFILES_FILE));
    const profiles = discoverProfiles(realHome, [...listed, ...extraProfiles, ...(process.env.CLAUDE_CONFIG_DIR ? [process.env.CLAUDE_CONFIG_DIR] : [])]);
    const results = profiles.map(prof => {
      const sf = path.join(prof.dir, 'settings.json');
      return { settingsFile: sf, ...removeU12DeliveryBanHook(sf, workRoot, { removeEmptyFile: false }) };
    });
    console.log(JSON.stringify(results));
    return;
  }

  if (action === 'mark-ready') {
    let label = null;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--label' && rest[i + 1]) label = rest[++i];
      else usageError();
    }
    if (!label) usageError();
    const root = probeRootFor(home, label);
    const saved = readProbeManifest(root, { expectedLabel: label });
    if (!saved) throw new Error('Отсутствует манифест корня проб: ' + label);
    const res = finalizeWorkbenchPublication({
      root,
      home,
      mode: 'probe',
      sessionIds: saved.manifest.sessions.map(s => s.claudeId),
    });
    console.log(JSON.stringify(res.publication));
    return;
  }

  if (action === 'adopt') {
    let label = null, work = false, profile = null, session = null, journal = null;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--label' && rest[i + 1]) label = rest[++i];
      else if (rest[i] === '--work') work = true;
      else if (rest[i] === '--profile' && rest[i + 1]) profile = rest[++i];
      else if (rest[i] === '--session' && rest[i + 1]) session = rest[++i];
      else if (rest[i] === '--journal' && rest[i + 1]) journal = rest[++i];
      else usageError();
    }
    if ((Boolean(label) === work) || !profile || !session || !journal) usageError();
    const targetRoot = work ? workRoot : probeRootFor(home, label);
    const mode = work ? 'work' : 'probe';
    const pub = readPublication(targetRoot, { home, mode, allowLegacyPub0: false });
    if (!pub) throw new Error('Нет записи публикации для принятия');
    const rec = recordAdoption({ root: targetRoot, publication: pub, profile, claudeId: session, journalFile: journal });
    console.log(JSON.stringify(rec));
    return;
  }

  let registry = null, label = null, manifestFile = null, noReady = false, keepRoot = false;
  const extraProfiles = [];
  if (action === 'prepare') {
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--profile' && rest[i + 1] && !rest[i + 1].startsWith('--')) extraProfiles.push(rest[++i]);
      else if (rest[i] === '--label' && rest[i + 1] && !rest[i + 1].startsWith('--')) label = rest[++i];
      else if (rest[i] === '--manifest' && rest[i + 1] && !rest[i + 1].startsWith('--')) manifestFile = rest[++i];
      else if (rest[i] === '--no-ready') noReady = true;
      else if (!registry && !rest[i].startsWith('--')) registry = rest[i];
      else usageError();
    }
    if (!registry || Boolean(label) !== Boolean(manifestFile)) usageError();
    if (label) {
      const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      const out = prepareLabeledProbe({ home, workRoot, registry, label, manifest, extraProfiles, markReady: !noReady });
      console.log(out.readyFile);
      return;
    }
  } else if (action === 'cleanup') {
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--label' && rest[i + 1] && !rest[i + 1].startsWith('--')) label = rest[++i];
      else if (rest[i] === '--profile' && rest[i + 1] && !rest[i + 1].startsWith('--')) extraProfiles.push(rest[++i]);
      else if (rest[i] === '--keep-root') keepRoot = true;
      else usageError();
    }
    if (label) {
      const out = cleanupLabeledProbe({ home, workRoot, label, extraProfiles, keepRoot });
      console.log(JSON.stringify(out));
      return;
    }
  } else {
    usageError();
  }

  // Legacy single-root probe path (kept for existing pre-T2 probe workflows).
  const root = defaultLegacyProbeRoot;
  const location = { home, root, file: path.join(root, 'workbench/ready.json') };
  for (let dir = root; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const info = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (info && (!info.isDirectory() || fs.realpathSync(dir) !== dir)) throw new Error('Неверная папка пробы ' + dir);
  }
  durableDirectory(root);
  const fd = fs.openSync(root, 'r');
  try {
    if (!tryDescriptorLock(fd, { exclusive: true })) throw new Error('Проба уже обновляется');
    if (action === 'cleanup') return publishProbe(location);
    const listed = configuredProfiles(path.join(workRoot, PROFILES_FILE));
    const profiles = discoverProfiles(home, [...listed, ...extraProfiles, ...(process.env.CLAUDE_CONFIG_DIR ? [process.env.CLAUDE_CONFIG_DIR] : [])]);
    const allowedOwners = profiles.map(p => p.dir);
    const products = registrations(registry, 'probe').map(binding => ({ binding, profiles: {} }));
    const bundles = [], connectors = {}, packRoots = {}, profileDirs = {};
    const packRoot = path.resolve(import.meta.dirname, '..');
    const realHome = fs.realpathSync(home);
    for (const profile of profiles) {
      const { name, dir } = profile;
      pinAgents(profile, { home, allowedOwners });
      connectors[name] = detectConnectors(home, dir);
      packRoots[name] = packRoot;
      if (profileName(realHome, dir) === null) profileDirs[name] = dir;
    }
    for (const entry of products) {
      const { binding } = entry;
      for (const pinned of profiles) {
        const { name: profile, dir, agents } = pinned;
        const bundle = buildWorkbenchRoles({ productRoot: binding.productRoot, binding, profile, mode: 'probe',
          hookRoot: path.join(root, 'hooks'), connectors: connectors[profile] });
        bundles.push({ bundle, configDir: dir, cwd: binding.productRoot, agents, pinned, home, allowedOwners });
        entry.profiles[profile] = bundle.fingerprint;
      }
    }
    const hasCustomDirs = Object.keys(profileDirs).length > 0;
    publishProbe(location, bundles, { mode: 'probe', products, packRoot, packRoots,
      ...(hasCustomDirs ? { profileDirs } : {}), connectors, version: bundles[0].bundle.version });
    console.log(location.file);
  } finally { fs.closeSync(fd); }
}

if (isMain(import.meta.url)) manage(...process.argv.slice(2));

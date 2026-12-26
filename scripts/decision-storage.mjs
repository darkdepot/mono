import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  atomicJson,
  canonical,
  createGrantIndex,
  createPathCache,
  ensureNoIndexMarker,
  findMonoStateRoot,
  mkdtempNoIndex,
  readJson,
  resolvedLocation,
  stateRoot,
  validateEvidenceGrants,
  withLockSync,
} from './runtime.mjs';
import { currentName, isMonoHomeName, monoHome } from './mono-home.mjs';

export const mountParent = '/Users/Shared';
export const mountName = /^\.mv[A-Za-z0-9]{6}$/;
export const tempName = /^\.mt[A-Za-z0-9]{6}$/;
export const PRODUCT_CATALOGS_FILENAME = 'product-catalogs.json';

const DARWIN_USER_TEMP_RE = /^\/private\/var\/folders\/[^/]+\/[^/]+\/T(?:\/|$)/i;
const ATTEMPT_DIR_RE = /^[A-Za-z0-9_-]+-a[1-9]\d*$/;
const isPlainObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const systemAlias = (link, target) => {
  try { return fs.lstatSync(link).isSymbolicLink() && fs.realpathSync(link) === target; }
  catch { return false; }
};
const SYSTEM_TMP_ALIAS = systemAlias('/tmp', '/private/tmp');
const SYSTEM_VAR_ALIAS = systemAlias('/var', '/private/var');

function statToken(file) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.dev}:${stat.ino}:${stat.mode}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : 'missing';
}

// Directories only track identity (dev:ino:mode) so creating lock files, reports,
// spawn.json, git commits or evidence receipts does not invalidate the stamp,
// while symlink/directory swaps and all file content/link edits still do.
function pathIdentityToken(file) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return 'missing';
  return stat.isDirectory()
    ? `d:${stat.dev}:${stat.ino}:${stat.mode}`
    : `${stat.dev}:${stat.ino}:${stat.mode}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function livePinsFile(root, key, entry) {
  if (typeof entry?.pins?.file === 'string' && path.isAbsolute(entry.pins.file)) return entry.pins.file;
  if (Number.isInteger(entry?.attempt) && entry.attempt > 0) {
    const name = `${entry.issue ?? key}-a${entry.attempt}`;
    if (ATTEMPT_DIR_RE.test(name)) return path.join(root, 'dispatch', name, 'pins.json');
  }
  return null;
}

export function localGrantStamp(root, { home = os.homedir(), env = process.env, extraFiles = [] } = {}) {
  const registry = path.join(root, 'workers.json');
  const parts = [
    `cat:${statToken(productCatalogsFile(home, env))}`,
    `parent:${pathIdentityToken(path.dirname(root))}`,
    `root:${pathIdentityToken(root)}`,
    `reg:${statToken(registry)}`,
  ];
  for (const extra of extraFiles) {
    if (typeof extra === 'string' && path.isAbsolute(extra)) parts.push(`extra:${extra}:${pathIdentityToken(extra)}`);
  }
  const dispatch = path.join(root, 'dispatch');
  parts.push(`disp:${statToken(dispatch)}`);
  try {
    const workers = readJson(registry);
    if (isPlainObject(workers)) {
      for (const key of Object.keys(workers).sort()) {
        const file = livePinsFile(root, key, workers[key]);
        if (!file) continue;
        parts.push(`${key}:${pathIdentityToken(path.dirname(file))}:${statToken(file)}`);
      }
    }
  } catch { /* reg stat token already reflects changes; workerGrants validates unreadable registries */ }
  return parts.join('|');
}

function sharedEntry(file, pattern, platform, cache = createPathCache(platform)) {
  if (!path.isAbsolute(file ?? '')) return null;
  const resolved = cache.resolve(file);
  for (const spelling of cache.spellings(resolved)) {
    const prefix = mountParent + '/';
    if (!spelling.toLowerCase().startsWith(prefix.toLowerCase())) continue;
    const name = spelling.slice(prefix.length).split('/')[0];
    if (pattern.test(name.toLowerCase())) return spelling.slice(0, prefix.length + name.length);
  }
  if (platform === 'darwin') {
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) break;
      const name = path.basename(current);
      if (pattern.test(name.toLowerCase()) && cache.samePhysicalPath(parent, mountParent)) {
        return current;
      }
      current = parent;
    }
  }
  return null;
}

export function verificationMount(file, platform = process.platform) {
  return sharedEntry(file, mountName, platform);
}

export function verificationTemp(file, platform = process.platform) {
  return platform === 'darwin' ? sharedEntry(file, tempName, platform) : null;
}

// Reserve the whole family before a random mount exists. A sibling is safe,
// but a grant on any ancestor (including /System/Volumes/Data spellings) would
// allow replacement of the mount point.
export function validateVerificationGrants(grants, { platform = process.platform, cache } = {}) {
  if (platform !== 'darwin') return;
  const pathCache = cache ?? createPathCache(platform);
  for (const grant of new Set(grants)) {
    if (typeof grant !== 'string' || !path.isAbsolute(grant))
      throw new Error('absolute worker write grant required: ' + grant);
    const absolute = path.resolve(grant);
    const resolved = pathCache.resolve(grant);
    const locations = resolved === absolute ? [absolute] : [absolute, resolved];
    for (const location of locations) {
      if (pathCache.isSameOrAncestorPath(location, mountParent) || sharedEntry(location, mountName, platform, pathCache))
        throw new Error('worker write grant overlaps private host verification volumes: ' + grant);
    }
    // resolvedLocation keeps missing components verbatim. A dangling alias
    // among them could start resolving as soon as a volume is created.
    for (let dir = absolute; !pathCache.exists(dir); dir = path.dirname(dir)) {
      if (pathCache.lstat(dir)?.isSymbolicLink())
        throw new Error('cannot exclude private host verification volumes through dangling link: ' + dir);
      if (dir === path.dirname(dir)) break;
    }
  }
}

export function implicitWorkerGrants(transport, { home = os.homedir(), env = process.env, platform = process.platform, cache } = {}) {
  if (transport === 'claude-cli') return [];
  const resolve = cache ? cache.resolve : resolvedLocation;
  const grants = [];
  if (platform === 'darwin') grants.push('/private/tmp');
  if (transport === 'agy-cli') {
    if (typeof home === 'string' && path.isAbsolute(home)) grants.push(path.join(resolve(home), '.gemini'));
    if (typeof env?.ANTIGRAVITY_CLI_HOME === 'string' && path.isAbsolute(env.ANTIGRAVITY_CLI_HOME)) {
      grants.push(resolve(env.ANTIGRAVITY_CLI_HOME));
    }
  }
  return grants;
}

function recordTransport(record) {
  if (typeof record?.transport === 'string') return record.transport;
  if (typeof record?.workerTransport === 'string') return record.workerTransport;
  if (typeof record?.modelRoutes?.workerTransport === 'string') return record.modelRoutes.workerTransport;
  const roles = record?.modelRoutes?.roles;
  if (isPlainObject(roles)) {
    for (const role of ['worker-default', 'worker-complex', 'worker-claude']) {
      if (roles[role]?.engine === 'antigravity') return 'agy-cli';
    }
  }
  return null;
}

function stringGrants(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string' || !path.isAbsolute(entry) || entry.includes('\0')))
    throw new Error('invalid write grants in ' + label);
  return value;
}

export function productCatalogsFile(home = os.homedir(), env = process.env) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || home.includes('\0'))
    throw new Error('absolute home directory required');
  return path.join(stateRoot(env, home), PRODUCT_CATALOGS_FILENAME);
}

// An installed pack registers its product catalogs; a host without them (a cloud thread) has no Mono workers or install state.
export const packInstalled = (home = os.homedir(), env = process.env) => fs.existsSync(productCatalogsFile(home, env));

export function outsideUserTemp(file, label, { platform = process.platform, cache } = {}) {
  const pathCache = cache ?? createPathCache(platform);
  const real = pathCache.resolve(file);
  if (platform === 'darwin' && pathCache.spellings(real).some(spelling => DARWIN_USER_TEMP_RE.test(spelling)))
    throw new Error(label + ' must be outside DARWIN_USER_TEMP_DIR: ' + file);
  return real;
}

// A real target alone is insufficient: a writable ancestor could redirect
// the next open. Allow only the two system aliases of the Darwin temp paths.
export function protectedLocation(file, label, grants, { platform = process.platform, cache, grantIndex } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0'))
    throw new Error(label + ' requires an absolute path');
  const pathCache = cache ?? grantIndex?.cache ?? createPathCache(platform);
  const raw = path.resolve(file);
  const absolute = path.resolve(currentName(file));
  if (absolute !== raw && (grantIndex || grants.length > 0)) {
    const parts = raw.split(path.sep);
    let index = grantIndex;
    for (let idx = 1; idx < parts.length; idx++) {
      if (!isMonoHomeName(parts[idx])) continue;
      const linkParent = parts.slice(0, idx).join(path.sep) || path.sep;
      index ??= createGrantIndex(grants, { platform, cache: pathCache });
      if (index.hasAncestorGrant(linkParent))
        throw new Error(label + ' must have a real path without symlinks: ' + file);
    }
  }
  const name = SYSTEM_TMP_ALIAS && /^\/tmp(?=\/|$)/.test(absolute) ? '/private' + absolute
    : SYSTEM_VAR_ALIAS && /^\/var(?=\/|$)/.test(absolute) ? '/private' + absolute
    : absolute;
  const real = validateEvidenceGrants(outsideUserTemp(absolute, label, { platform, cache: pathCache }), grants, label, { platform, cache: pathCache, grantIndex });
  if (name !== real || pathCache.lstat(absolute)?.isSymbolicLink())
    throw new Error(label + ' must have a real path without symlinks: ' + file);
  for (let dir = absolute; !pathCache.exists(dir); dir = path.dirname(dir)) {
    if (pathCache.lstat(dir)?.isSymbolicLink())
      throw new Error(label + ' must have a real path without symlinks: ' + file);
    if (dir === path.dirname(dir)) break;
  }
  return real;
}

export function evidenceStorage(root, grants, transport, options = {}) {
  const platform = options.platform ?? process.platform;
  const cache = options.cache ?? createPathCache(platform);
  const effectiveGrants = [...grants, ...implicitWorkerGrants(transport, { ...options, cache })];
  const grantIndex = createGrantIndex(effectiveGrants, { platform, cache });
  const checkOpts = { ...options, platform, cache, grantIndex };
  const real = protectedLocation(root, 'evidenceRoot', effectiveGrants, checkOpts);
  for (const child of ['history', 'verification', 'review-groups', 'remark-checks'])
    protectedLocation(path.join(real, child), 'evidenceRoot/' + child, effectiveGrants, checkOpts);
  return real;
}

export function protectedInput(file, label, grants, directory = false, options = {}) {
  const platform = options.platform ?? process.platform;
  const cache = options.cache ?? options.grantIndex?.cache ?? createPathCache(platform);
  const grantIndex = options.grantIndex ?? (directory && grants.length > 0 ? createGrantIndex(grants, { platform, cache }) : undefined);
  const checkOpts = { ...options, platform, cache, grantIndex };
  const real = protectedLocation(file, label, grants, checkOpts);
  const stat = cache.lstat(real) ?? fs.lstatSync(real);
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)
    throw new Error(label + ' requires a real directory or single-link regular file');
  if (directory) for (const item of fs.readdirSync(real, { withFileTypes: true }))
    protectedInput(path.join(real, item.name), label, grants, item.isDirectory(), checkOpts);
  return real;
}

export function readProductCatalogs(grants = [], { home = os.homedir(), env = process.env, platform = process.platform, cache, grantIndex } = {}) {
  const pathCache = cache ?? grantIndex?.cache ?? createPathCache(platform);
  const file = productCatalogsFile(home, env);
  if (!pathCache.lstat(file))
    throw new Error(`product catalog file missing: ${file}; run pack-install.mjs to create it`);
  const index = grantIndex ?? (grants.length > 0 ? createGrantIndex(grants, { platform, cache: pathCache }) : null);
  const realFile = protectedInput(file, 'product catalogs', grants, false, { platform, cache: pathCache, grantIndex: index ?? undefined });
  const doc = readJson(realFile);
  if (!isPlainObject(doc) || doc.version !== 1 || !Array.isArray(doc.catalogs) || doc.catalogs.length === 0)
    throw new Error('invalid product catalog file: ' + file);
  const catalogs = [];
  for (const entry of doc.catalogs) {
    if (typeof entry !== 'string' || !path.isAbsolute(entry) || entry.includes('\0'))
      throw new Error('invalid product catalog entry in ' + file);
    const realCatalog = protectedLocation(entry, 'product catalog', [], { platform, cache: pathCache });
    if (index?.hasAncestorGrant(realCatalog))
      throw new Error('product catalog overlaps worker write grant: ' + entry);
    if (!catalogs.some(prior => pathCache.samePhysicalPath(prior, realCatalog))) catalogs.push(realCatalog);
  }
  return { version: 1, catalogs };
}

function collectCatalogGrants(catalogs, extraRoots, { home = os.homedir(), env = process.env, platform = process.platform, cache, collectAllEvidence = true } = {}) {
  const pathCache = cache ?? createPathCache(platform);
  const roots = new Set(extraRoots);
  for (const parent of catalogs) {
    let entries;
    try { entries = fs.readdirSync(parent, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      const dir = path.join(parent, entry.name);
      // A linked registry must fail the real-path check, but a link to
      // an unrelated file is not a product directory.
      if (entry.isDirectory() || (entry.isSymbolicLink() && fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()))
        roots.add(currentName(dir));
    }
  }

  const grants = [], registries = [], dispatchDirs = [], pinsFiles = [], livePinsSet = new Set(), evidence = new Set(), attemptRecords = [];
  const grantOpts = { home, env, platform, cache: pathCache };
  const implicitByTransport = new Map();
  const cachedImplicit = transport => {
    if (!implicitByTransport.has(transport)) implicitByTransport.set(transport, implicitWorkerGrants(transport, grantOpts));
    return implicitByTransport.get(transport);
  };

  for (const dir of roots) {
    const product = path.basename(dir);
    const reports = path.join(dir, 'reports');
    const registry = path.join(dir, 'workers.json');
    if (pathCache.lstat(registry)) {
      const workers = readJson(protectedInput(registry, 'worker registry', [], false, { platform, cache: pathCache }));
      registries.push(registry);
      if (!isPlainObject(workers)) throw new Error('invalid registry: ' + registry);
      grants.push(reports);
      for (const [key, entry] of Object.entries(workers)) {
        if (!isPlainObject(entry)) throw new Error('invalid registry entry: ' + registry);
        if (entry.pins?.file !== undefined && (typeof entry.pins.file !== 'string' || !path.isAbsolute(entry.pins.file)))
          throw new Error('invalid pins file in ' + registry);
        const explicit = [
          ...stringGrants(entry.workerWritableRoots, registry),
          ...stringGrants(entry.writable_roots, registry),
        ];
        if (entry.worktree !== undefined && (typeof entry.worktree !== 'string' || !path.isAbsolute(entry.worktree)))
          throw new Error('invalid worktree in ' + registry);
        if (entry.evidenceRoot !== undefined && entry.evidenceRoot !== null) {
          if (typeof entry.evidenceRoot !== 'string' || !path.isAbsolute(entry.evidenceRoot))
            throw new Error('invalid evidenceRoot in ' + registry);
          evidence.add(entry.evidenceRoot);
        }
        const implicit = cachedImplicit(recordTransport(entry));
        const attemptGrants = [reports, ...explicit, ...(entry.worktree ? [entry.worktree] : []), ...implicit].map(currentName);
        const attemptLabel = `${product}/${entry.issue ?? key}${entry.attempt ? `-a${entry.attempt}` : ''}`;
        attemptRecords.push({ label: attemptLabel, grants: attemptGrants });
        grants.push(...attemptGrants);

        const pinsFile = livePinsFile(dir, key, entry);
        if (pinsFile && pathCache.lstat(pinsFile)) {
          const realPins = protectedInput(pinsFile, 'saved pins', [], false, { platform, cache: pathCache });
          const pins = readJson(realPins);
          if (!isPlainObject(pins)) throw new Error('invalid saved pins: ' + pinsFile);
          pinsFiles.push(pinsFile);
          livePinsSet.add(realPins);
          const pinsExplicit = [
            ...stringGrants(pins.workerWritableRoots, pinsFile),
            ...stringGrants(pins.writable_roots, pinsFile),
          ];
          if (pins.worktree !== undefined && (typeof pins.worktree !== 'string' || !path.isAbsolute(pins.worktree)))
            throw new Error('invalid worktree in ' + pinsFile);
          if (pins.evidenceRoot !== undefined && pins.evidenceRoot !== null) {
            if (typeof pins.evidenceRoot !== 'string' || !path.isAbsolute(pins.evidenceRoot))
              throw new Error('invalid evidenceRoot in ' + pinsFile);
            evidence.add(pins.evidenceRoot);
          }
          const pinsImplicit = cachedImplicit(recordTransport(pins));
          const pinsGrants = [reports, ...pinsExplicit, ...(pins.worktree ? [pins.worktree] : []), ...pinsImplicit].map(currentName);
          attemptRecords.push({ label: attemptLabel, grants: pinsGrants });
          grants.push(...pinsGrants);
        }
      }
    }

    const dispatch = path.join(dir, 'dispatch');
    const dispatchStat = pathCache.lstat(dispatch);
    if (dispatchStat) {
      const realDispatch = protectedLocation(dispatch, 'dispatch directory', [], { platform, cache: pathCache });
      if (!dispatchStat.isDirectory()) throw new Error('dispatch directory must be a directory: ' + dispatch);
      dispatchDirs.push(dispatch);
      if (collectAllEvidence) {
        for (const item of fs.readdirSync(realDispatch, { withFileTypes: true })) {
          if (!ATTEMPT_DIR_RE.test(item.name) || (!item.isDirectory() && !item.isSymbolicLink())) continue;
          const file = path.join(realDispatch, item.name, 'pins.json');
          if (livePinsSet.has(file)) continue;
          let ev;
          try { ev = readJson(file)?.evidenceRoot; } catch { continue; }
          if (typeof ev === 'string' && path.isAbsolute(ev) && !ev.includes('\0') && !evidence.has(ev) && pathCache.exists(ev)) {
            evidence.add(ev);
          }
        }
      }
    }
  }
  return { grants, registries, dispatchDirs, pinsFiles, evidence, attemptRecords };
}

export function recordProductCatalog(productsRoot, { home = os.homedir(), env = process.env, extra = [], platform = process.platform } = {}) {
  if (typeof productsRoot !== 'string' || !path.isAbsolute(productsRoot) || productsRoot.includes('\0'))
    throw new Error('absolute products root required');
  if (typeof home !== 'string' || !path.isAbsolute(home) || home.includes('\0'))
    throw new Error('absolute home directory required');
  const file = productCatalogsFile(home, env);
  protectedLocation(file, 'product catalogs', [], { platform });
  const homeCatalog = path.join(monoHome(path.resolve(home)), 'orchestrator');
  const candidates = [
    ...(env?.MONO_WORKFLOW_STATE_ROOT ? [path.join(path.resolve(env.MONO_WORKFLOW_STATE_ROOT), 'orchestrator')] : []),
    homeCatalog,
    path.resolve(productsRoot),
    ...extra.map(dir => {
      if (typeof dir !== 'string' || !path.isAbsolute(dir) || dir.includes('\0'))
        throw new Error('absolute product catalog required');
      return path.resolve(dir);
    }),
  ].map(dir => protectedLocation(dir, 'product catalog', [], { platform }));
  const lock = file + '.lock';
  protectedLocation(lock, 'product catalogs lock', [], { platform });
  return withLockSync(lock, () => {
    const cache = createPathCache(platform);
    const existing = cache.lstat(file)
      ? readProductCatalogs([], { home, env, platform, cache }).catalogs
      : [];
    const catalogs = [...existing];
    for (const dir of candidates) {
      if (!catalogs.some(prior => cache.samePhysicalPath(prior, dir))) catalogs.push(dir);
    }
    const collected = collectCatalogGrants(catalogs, [], { home, env, platform, cache, collectAllEvidence: false });
    const grants = [...new Set(collected.grants)];
    const grantIndex = createGrantIndex(grants, { platform, cache });
    grantIndex.validateTarget(file, 'product catalogs');
    grantIndex.validateTarget(lock, 'product catalogs lock');
    for (const catalog of catalogs) {
      if (grantIndex.hasAncestorGrant(catalog))
        throw new Error('product catalog overlaps worker write grant: ' + catalog);
    }
    for (const registry of collected.registries) grantIndex.validateTarget(registry, 'worker registry');
    for (const dispatch of collected.dispatchDirs) grantIndex.validateTarget(dispatch, 'dispatch directory');
    for (const pinsFile of collected.pinsFiles) grantIndex.validateTarget(pinsFile, 'saved pins');
    // Catalogs saved earlier keep the spelling they were written with.
    const saved = cache.lstat(file) ? readJson(file).catalogs : [], next = { version: 1, catalogs };
    atomicJson(file, { version: 1, catalogs: [...saved, ...catalogs.slice(existing.length)] });
    // Fresh cache on read-back because atomicJson replaced file's inode on disk.
    const reread = readProductCatalogs(grants, { home, env, platform });
    if (canonical(reread) !== canonical(next)) throw new Error('product catalogs read-back differs');
    return reread;
  });
}

// Called on the host. Collects write grants from active workers.json entries
// and their live pins.json across every product catalog registered by pack-install,
// while protecting existing evidenceRoot directories from other dispatch/*/pins.json.
export function workerGrants(root, { productsRoot, deliveryRoot, proposed = [], transport, home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const cache = createPathCache(platform);
  const grantOpts = { home, env, platform, cache };
  const proposedImplicit = proposed.length ? implicitWorkerGrants(transport, grantOpts) : [];
  const proposedAll = [...proposed, ...proposedImplicit];
  validateVerificationGrants(proposedAll, { platform, cache });
  const catalogFile = productCatalogsFile(home, env);
  const { catalogs } = readProductCatalogs([], { home, env, platform, cache });
  const inCatalogs = dir => catalogs.some(catalog => cache.samePhysicalPath(dir, catalog));
  const extraRoots = [];

  if (productsRoot !== undefined) {
    if (typeof productsRoot !== 'string' || !path.isAbsolute(productsRoot) ||
        (root !== undefined && (!path.isAbsolute(root) || !cache.samePhysicalPath(path.dirname(path.resolve(root)), productsRoot))))
      throw new Error('--root must be a product under absolute --products-root');
    const realProducts = protectedLocation(productsRoot, '--products-root', [], { platform, cache });
    if (!inCatalogs(realProducts))
      throw new Error('--products-root is not in product catalog list: ' + productsRoot);
    if (!fs.statSync(realProducts).isDirectory()) throw new Error('--products-root requires a directory');
  }

  for (const [label, dir] of [['--root', root], ['--delivery-root', deliveryRoot]]) {
    if (dir === undefined) continue;
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('absolute product root required');
    const realDir = protectedLocation(dir, 'product root', [], { platform, cache });
    if (!inCatalogs(path.dirname(realDir)))
      throw new Error(`${label} is not in product catalog list: ${dir}`);
    extraRoots.push(realDir);
  }

  const { grants, registries, dispatchDirs, pinsFiles, evidence, attemptRecords } =
    collectCatalogGrants(catalogs, extraRoots, grantOpts);

  const verifiedGrants = new Set(proposedAll);
  for (const attempt of attemptRecords) {
    const unseen = attempt.grants.filter(grant => !verifiedGrants.has(grant));
    if (unseen.length === 0) continue;
    try {
      validateVerificationGrants(unseen, { platform, cache });
    } catch (cause) {
      throw new Error(`${cause.message} (attempt ${attempt.label})`, { cause });
    }
    for (const grant of unseen) verifiedGrants.add(grant);
  }

  const unique = [...new Set(grants)];
  const combined = [...new Set([...unique, ...proposedAll])];
  const grantIndex = createGrantIndex(combined, { platform, cache });

  grantIndex.validateTarget(catalogFile, 'product catalogs');
  for (const catalog of catalogs) {
    if (grantIndex.hasAncestorGrant(catalog))
      throw new Error('product catalog overlaps worker write grant: ' + catalog);
  }
  for (const registry of registries) grantIndex.validateTarget(registry, 'worker registry');
  for (const dispatch of dispatchDirs) grantIndex.validateTarget(dispatch, 'dispatch directory');
  for (const file of pinsFiles) grantIndex.validateTarget(file, 'saved pins');
  for (const dir of evidence) grantIndex.validateTarget(dir, 'evidenceRoot');
  return unique;
}

// Separate from reports (worker writable) and from evidence (host snapshots).
// Claude must read the export, but its deny list covers the service directory.
export function decisionRoots(grants = [], { home = os.homedir(), platform = process.platform, cache, grantIndex } = {}) {
  const pathCache = cache ?? grantIndex?.cache ?? createPathCache(platform);
  const resolvedHome = pathCache.resolve(home);
  const service = path.join(monoHome(resolvedHome), 'decisions');
  const trees = path.join(resolvedHome, '.mono-review-trees');
  const index = grantIndex ?? (grants.length > 0 ? createGrantIndex(grants, { platform, cache: pathCache }) : undefined);
  for (const root of [service, trees]) {
    const real = validateEvidenceGrants(outsideUserTemp(root, 'Mono decision storage', { platform, cache: pathCache }), grants, 'Mono decision storage', { platform, cache: pathCache, grantIndex: index });
    if (real !== root)
      throw new Error(`Mono decision storage must be a real directory outside the user temporary directory: ${root}`);
  }
  return { service, trees };
}

export function decisionScratch(prefix, grants = [], options = {}) {
  const { service, trees } = decisionRoots(grants, options);
  const parent = prefix === 'mono-review-tree-' ? trees : service;
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (fs.realpathSync(parent) !== parent) throw new Error(`Mono decision directory changed: ${parent}`);
  const stateRoot = findMonoStateRoot(parent);
  if (stateRoot) ensureNoIndexMarker(stateRoot);
  if (prefix === 'mono-review-tree-') {
    ensureNoIndexMarker(parent);
    return mkdtempNoIndex(parent, prefix);
  }
  return fs.mkdtempSync(path.join(parent, prefix));
}

// Require a fresh, direct, single-link file. The same boundary applies to the
// standalone resolver, initial Workbench identity read and saved spawn retry.
export function commentsPath(file, flag, grants = [], { ownerCopy = false, home = os.homedir(), platform = process.platform } = {}) {
  file = currentName(file);
  const hint = `${flag}: save a fresh RetrieveEntities comments JSON directly in ${path.join(monoHome(home), 'decisions')} outside worker and verification writes`;
  try {
    const { service } = decisionRoots(grants, { home, platform });
    const parent = path.dirname(file);
    const internal = ownerCopy && path.dirname(parent) === service && /^mono-owner-[\w-]+$/.test(path.basename(parent));
    if (!path.isAbsolute(file) || (!internal && parent !== service) || fs.realpathSync(file) !== file)
      throw new Error('unexpected path');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('expected a regular file without links');
    return file;
  } catch (cause) { throw new Error(`${hint} (${cause.message})`, { cause }); }
}

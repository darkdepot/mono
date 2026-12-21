import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  atomicJson,
  canonical,
  darwinPathSpellings,
  isSameOrAncestorPath,
  readJson,
  resolvedLocation,
  samePhysicalPath,
  validateEvidenceGrants,
  withLockSync,
} from './runtime.mjs';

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

function sharedEntry(file, pattern, platform) {
  if (!path.isAbsolute(file ?? '')) return null;
  const resolved = resolvedLocation(file);
  for (const spelling of darwinPathSpellings(resolved, platform)) {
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
      if (pattern.test(name.toLowerCase()) && samePhysicalPath(parent, mountParent, platform)) {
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
export function validateVerificationGrants(grants, { platform = process.platform } = {}) {
  if (platform !== 'darwin') return;
  for (const grant of new Set(grants)) {
    if (typeof grant !== 'string' || !path.isAbsolute(grant))
      throw new Error('absolute worker write grant required: ' + grant);
    for (const location of [path.resolve(grant), resolvedLocation(grant)]) {
      if (isSameOrAncestorPath(location, mountParent, platform) || verificationMount(location, platform) || verificationTemp(location, platform))
        throw new Error('worker write grant overlaps private host verification volumes: ' + grant);
    }
    // resolvedLocation keeps missing components verbatim. A dangling alias
    // among them could start resolving as soon as a volume is created.
    for (let dir = path.resolve(grant); !fs.existsSync(dir); dir = path.dirname(dir)) {
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('cannot exclude private host verification volumes through dangling link: ' + dir);
      if (dir === path.dirname(dir)) break;
    }
  }
}

export function implicitWorkerGrants(transport, { home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  if (transport === 'claude-cli') return [];
  const grants = [];
  if (platform === 'darwin') grants.push('/private/tmp');
  if (transport === 'agy-cli') {
    if (typeof home === 'string' && path.isAbsolute(home)) grants.push(path.join(resolvedLocation(home), '.gemini'));
    if (typeof env?.ANTIGRAVITY_CLI_HOME === 'string' && path.isAbsolute(env.ANTIGRAVITY_CLI_HOME)) {
      grants.push(resolvedLocation(env.ANTIGRAVITY_CLI_HOME));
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

export function productCatalogsFile(home = os.homedir()) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || home.includes('\0'))
    throw new Error('absolute home directory required');
  return path.join(path.resolve(home), '.mono-agent-workflow', PRODUCT_CATALOGS_FILENAME);
}

export function outsideUserTemp(file, label, { platform = process.platform } = {}) {
  const real = resolvedLocation(file);
  if (platform === 'darwin' && darwinPathSpellings(real, platform).some(spelling => DARWIN_USER_TEMP_RE.test(spelling)))
    throw new Error(label + ' must be outside DARWIN_USER_TEMP_DIR: ' + file);
  return real;
}

// A real target alone is insufficient: a writable ancestor could redirect
// the next open. Allow only the two system aliases of the Darwin temp paths.
export function protectedLocation(file, label, grants, { platform = process.platform } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0'))
    throw new Error(label + ' requires an absolute path');
  const absolute = path.resolve(file);
  const name = SYSTEM_TMP_ALIAS && /^\/tmp(?=\/|$)/.test(absolute) ? '/private' + absolute
    : SYSTEM_VAR_ALIAS && /^\/var(?=\/|$)/.test(absolute) ? '/private' + absolute
    : absolute;
  const real = validateEvidenceGrants(outsideUserTemp(file, label, { platform }), grants, label, { platform });
  if (name !== real || fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error(label + ' must have a real path without symlinks: ' + file);
  for (let dir = absolute; !fs.existsSync(dir); dir = path.dirname(dir)) {
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(label + ' must have a real path without symlinks: ' + file);
    if (dir === path.dirname(dir)) break;
  }
  return real;
}

export function evidenceStorage(root, grants, transport, options = {}) {
  const effectiveGrants = [...grants, ...implicitWorkerGrants(transport, options)];
  const real = protectedLocation(root, 'evidenceRoot', effectiveGrants, options);
  for (const child of ['history', 'verification', 'review-groups', 'remark-checks'])
    protectedLocation(path.join(real, child), 'evidenceRoot/' + child, effectiveGrants, options);
  return real;
}

export function protectedInput(file, label, grants, directory = false, options = {}) {
  const real = protectedLocation(file, label, grants, options);
  const stat = fs.lstatSync(file);
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
    throw new Error(label + ' requires a real directory or single-link regular file');
  if (directory) for (const item of fs.readdirSync(file, { withFileTypes: true }))
    protectedInput(path.join(file, item.name), label, grants, item.isDirectory(), options);
  return real;
}

export function readProductCatalogs(grants = [], { home = os.homedir(), platform = process.platform } = {}) {
  const file = productCatalogsFile(home);
  if (!fs.lstatSync(file, { throwIfNoEntry: false }))
    throw new Error(`product catalog file missing: ${file}; run pack-install.mjs to create it`);
  const realFile = protectedInput(file, 'product catalogs', grants, false, { platform });
  const doc = readJson(realFile);
  if (!isPlainObject(doc) || doc.version !== 1 || !Array.isArray(doc.catalogs) || doc.catalogs.length === 0)
    throw new Error('invalid product catalog file: ' + file);
  const catalogs = [];
  for (const entry of doc.catalogs) {
    if (typeof entry !== 'string' || !path.isAbsolute(entry) || entry.includes('\0'))
      throw new Error('invalid product catalog entry in ' + file);
    const realCatalog = protectedLocation(entry, 'product catalog', [], { platform });
    if (grants.some(grant => isSameOrAncestorPath(grant, realCatalog, platform)))
      throw new Error('product catalog overlaps worker write grant: ' + entry);
    if (!catalogs.some(prior => samePhysicalPath(prior, realCatalog, platform))) catalogs.push(realCatalog);
  }
  return { version: 1, catalogs };
}

function collectCatalogGrants(catalogs, extraRoots, { home = os.homedir(), env = process.env, platform = process.platform } = {}) {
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
        roots.add(dir);
    }
  }

  const grants = [], registries = [], dispatchDirs = [], pinsFiles = [], evidence = new Set(), attemptRecords = [];
  const grantOpts = { home, env, platform };

  for (const dir of roots) {
    const product = path.basename(dir);
    const reports = path.join(dir, 'reports');
    const registry = path.join(dir, 'workers.json');
    if (fs.lstatSync(registry, { throwIfNoEntry: false })) {
      const workers = readJson(protectedInput(registry, 'worker registry', [], false, { platform }));
      registries.push(registry);
      if (!isPlainObject(workers)) throw new Error('invalid registry: ' + registry);
      grants.push(reports);
      for (const [key, entry] of Object.entries(workers)) {
        if (!isPlainObject(entry)) throw new Error('invalid registry entry: ' + registry);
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
        const implicit = implicitWorkerGrants(recordTransport(entry), grantOpts);
        const attemptGrants = [reports, ...explicit, ...(entry.worktree ? [entry.worktree] : []), ...implicit];
        const attemptLabel = `${product}/${entry.issue ?? key}${entry.attempt ? `-a${entry.attempt}` : ''}`;
        attemptRecords.push({ label: attemptLabel, grants: attemptGrants });
        grants.push(...attemptGrants);
      }
    }

    const dispatch = path.join(dir, 'dispatch');
    const dispatchStat = fs.lstatSync(dispatch, { throwIfNoEntry: false });
    if (dispatchStat) {
      protectedLocation(dispatch, 'dispatch directory', [], { platform });
      if (!dispatchStat.isDirectory()) throw new Error('dispatch directory must be a directory: ' + dispatch);
      dispatchDirs.push(dispatch);
      for (const name of fs.readdirSync(dispatch).sort()) {
        if (!ATTEMPT_DIR_RE.test(name)) continue;
        const file = path.join(dispatch, name, 'pins.json');
        if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
        const pins = readJson(protectedInput(file, 'saved pins', [], false, { platform }));
        if (!isPlainObject(pins)) throw new Error('invalid saved pins: ' + file);
        pinsFiles.push(file);
        const explicit = [
          ...stringGrants(pins.workerWritableRoots, file),
          ...stringGrants(pins.writable_roots, file),
        ];
        if (pins.worktree !== undefined && (typeof pins.worktree !== 'string' || !path.isAbsolute(pins.worktree)))
          throw new Error('invalid worktree in ' + file);
        if (pins.evidenceRoot !== undefined && pins.evidenceRoot !== null) {
          if (typeof pins.evidenceRoot !== 'string' || !path.isAbsolute(pins.evidenceRoot))
            throw new Error('invalid evidenceRoot in ' + file);
          evidence.add(pins.evidenceRoot);
        }
        const implicit = implicitWorkerGrants(recordTransport(pins), grantOpts);
        const attemptGrants = [reports, ...explicit, ...(pins.worktree ? [pins.worktree] : []), ...implicit];
        attemptRecords.push({ label: `${product}/${name}`, grants: attemptGrants });
        grants.push(...attemptGrants);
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
  const file = productCatalogsFile(home);
  protectedLocation(file, 'product catalogs', [], { platform });
  const homeCatalog = path.join(path.resolve(home), '.mono-agent-workflow', 'orchestrator');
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
    const existing = fs.lstatSync(file, { throwIfNoEntry: false })
      ? readProductCatalogs([], { home, platform }).catalogs
      : [];
    const catalogs = [...existing];
    for (const dir of candidates) {
      if (!catalogs.some(prior => samePhysicalPath(prior, dir, platform))) catalogs.push(dir);
    }
    const collected = collectCatalogGrants(catalogs, [], { home, env, platform });
    const grants = [...new Set(collected.grants)];
    validateEvidenceGrants(file, grants, 'product catalogs', { platform });
    validateEvidenceGrants(lock, grants, 'product catalogs lock', { platform });
    for (const catalog of catalogs) {
      if (grants.some(grant => isSameOrAncestorPath(grant, catalog, platform)))
        throw new Error('product catalog overlaps worker write grant: ' + catalog);
    }
    for (const registry of collected.registries) validateEvidenceGrants(registry, grants, 'worker registry', { platform });
    for (const dispatch of collected.dispatchDirs) validateEvidenceGrants(dispatch, grants, 'dispatch directory', { platform });
    for (const pinsFile of collected.pinsFiles) validateEvidenceGrants(pinsFile, grants, 'saved pins', { platform });
    const next = { version: 1, catalogs };
    atomicJson(file, next);
    const reread = readProductCatalogs(grants, { home, platform });
    if (canonical(reread) !== canonical(next)) throw new Error('product catalogs read-back differs');
    return reread;
  });
}

// Called on the host. Reads every product catalog registered by pack-install,
// including both active workers.json and saved/retired dispatch/*/pins.json.
export function workerGrants(root, { productsRoot, deliveryRoot, proposed = [], transport, home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const grantOpts = { home, env, platform };
  const proposedImplicit = proposed.length ? implicitWorkerGrants(transport, grantOpts) : [];
  validateVerificationGrants([...proposed, ...proposedImplicit], { platform });
  const catalogFile = productCatalogsFile(home);
  const { catalogs } = readProductCatalogs([], { home, platform });
  const inCatalogs = dir => catalogs.some(catalog => samePhysicalPath(dir, catalog, platform));
  const extraRoots = [];

  if (productsRoot !== undefined) {
    if (typeof productsRoot !== 'string' || !path.isAbsolute(productsRoot) ||
        (root !== undefined && (!path.isAbsolute(root) || !samePhysicalPath(path.dirname(path.resolve(root)), productsRoot, platform))))
      throw new Error('--root must be a product under absolute --products-root');
    const realProducts = protectedLocation(productsRoot, '--products-root', [], { platform });
    if (!inCatalogs(realProducts))
      throw new Error('--products-root is not in product catalog list: ' + productsRoot);
    if (!fs.statSync(realProducts).isDirectory()) throw new Error('--products-root requires a directory');
  }

  for (const [label, dir] of [['--root', root], ['--delivery-root', deliveryRoot]]) {
    if (dir === undefined) continue;
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('absolute product root required');
    const realDir = protectedLocation(dir, 'product root', [], { platform });
    if (!inCatalogs(path.dirname(realDir)))
      throw new Error(`${label} is not in product catalog list: ${dir}`);
    extraRoots.push(realDir);
  }

  const { grants, registries, dispatchDirs, pinsFiles, evidence, attemptRecords } =
    collectCatalogGrants(catalogs, extraRoots, grantOpts);

  for (const attempt of attemptRecords) {
    try {
      validateVerificationGrants(attempt.grants, { platform });
    } catch (cause) {
      throw new Error(`${cause.message} (attempt ${attempt.label})`, { cause });
    }
  }

  const unique = [...new Set(grants)];
  const combined = [...new Set([...unique, ...proposed, ...proposedImplicit])];

  validateEvidenceGrants(catalogFile, combined, 'product catalogs', { platform });
  for (const catalog of catalogs) {
    if (combined.some(grant => isSameOrAncestorPath(grant, catalog, platform)))
      throw new Error('product catalog overlaps worker write grant: ' + catalog);
  }
  for (const registry of registries) validateEvidenceGrants(registry, combined, 'worker registry', { platform });
  for (const dispatch of dispatchDirs) validateEvidenceGrants(dispatch, combined, 'dispatch directory', { platform });
  for (const file of pinsFiles) validateEvidenceGrants(file, combined, 'saved pins', { platform });
  for (const dir of evidence) validateEvidenceGrants(dir, combined, 'evidenceRoot', { platform });
  return unique;
}

// Separate from reports (worker writable) and from evidence (host snapshots).
// Claude must read the export, but its deny list covers the service directory.
export function decisionRoots(grants = [], { home = os.homedir(), platform = process.platform } = {}) {
  const resolvedHome = resolvedLocation(home);
  const service = path.join(resolvedHome, '.mono-agent-workflow', 'decisions');
  const trees = path.join(resolvedHome, '.mono-review-trees');
  for (const root of [service, trees]) {
    const real = validateEvidenceGrants(outsideUserTemp(root, 'Mono decision storage', { platform }), grants, 'Mono decision storage', { platform });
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
  return fs.mkdtempSync(path.join(parent, prefix));
}

// Require a fresh, direct, single-link file. The same boundary applies to the
// standalone resolver, initial Workbench identity read and saved spawn retry.
export function commentsPath(file, flag, grants = [], { ownerCopy = false, home = os.homedir(), platform = process.platform } = {}) {
  const hint = `${flag}: save a fresh list_comments JSON directly in ~/.mono-agent-workflow/decisions outside worker and verification writes`;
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

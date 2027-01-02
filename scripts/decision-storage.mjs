// Minimal product-catalogs compatibility shim retained for live pack-install / Workbench test callers until MONO-1520/MONO-1527 land.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicJson, canonical, readJson, resolvedLocation, samePhysicalPath, stateRoot, withLockSync } from './runtime.mjs';
import { currentName, monoHome } from './mono-home.mjs';

export const PRODUCT_CATALOGS_FILENAME = 'product-catalogs.json';

const isPlainObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const systemAlias = (link, target) => {
  try { return fs.lstatSync(link).isSymbolicLink() && fs.realpathSync(link) === target; }
  catch { return false; }
};
const SYSTEM_TMP_ALIAS = systemAlias('/tmp', '/private/tmp');
const SYSTEM_VAR_ALIAS = systemAlias('/var', '/private/var');

function realNoSymlinkPath(file, label) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0'))
    throw new Error(label + ' requires an absolute path');
  const absolute = path.resolve(currentName(file));
  const name = SYSTEM_TMP_ALIAS && /^\/tmp(?=\/|$)/.test(absolute) ? '/private' + absolute
    : SYSTEM_VAR_ALIAS && /^\/var(?=\/|$)/.test(absolute) ? '/private' + absolute
    : absolute;
  const real = resolvedLocation(absolute);
  if (name !== real || fs.lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error(label + ' must have a real path without symlinks: ' + file);
  for (let dir = absolute; !fs.existsSync(dir); dir = path.dirname(dir)) {
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(label + ' must have a real path without symlinks: ' + file);
    if (dir === path.dirname(dir)) break;
  }
  return real;
}

export function productCatalogsFile(home = os.homedir(), env = process.env) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || home.includes('\0'))
    throw new Error('absolute home directory required');
  return path.join(stateRoot(env, home), PRODUCT_CATALOGS_FILENAME);
}

export function readProductCatalogs(_grants = [], { home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const file = productCatalogsFile(home, env);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) throw new Error(`product catalog file missing: ${file}; run pack-install.mjs to create it`);
  const realFile = realNoSymlinkPath(file, 'product catalogs');
  const realStat = fs.lstatSync(realFile);
  if (!realStat.isFile()) throw new Error('product catalogs requires a real directory or single-link regular file');
  const doc = readJson(realFile);
  if (!isPlainObject(doc) || doc.version !== 1 || !Array.isArray(doc.catalogs) || doc.catalogs.length === 0)
    throw new Error('invalid product catalog file: ' + file);
  const catalogs = [];
  for (const entry of doc.catalogs) {
    if (typeof entry !== 'string' || !path.isAbsolute(entry) || entry.includes('\0'))
      throw new Error('invalid product catalog entry in ' + file);
    const realCatalog = realNoSymlinkPath(entry, 'product catalog');
    if (!catalogs.some(prior => samePhysicalPath(prior, realCatalog, platform))) catalogs.push(realCatalog);
  }
  return { version: 1, catalogs };
}

export function recordProductCatalog(productsRoot, { home = os.homedir(), env = process.env, extra = [], platform = process.platform } = {}) {
  if (typeof productsRoot !== 'string' || !path.isAbsolute(productsRoot) || productsRoot.includes('\0'))
    throw new Error('absolute products root required');
  if (typeof home !== 'string' || !path.isAbsolute(home) || home.includes('\0'))
    throw new Error('absolute home directory required');
  const file = productCatalogsFile(home, env);
  realNoSymlinkPath(file, 'product catalogs');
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
  ].map(dir => realNoSymlinkPath(dir, 'product catalog'));
  const lock = file + '.lock';
  realNoSymlinkPath(lock, 'product catalogs lock');
  return withLockSync(lock, () => {
    const hasFile = Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));
    const existing = hasFile ? readProductCatalogs([], { home, env, platform }).catalogs : [];
    const catalogs = [...existing];
    for (const dir of candidates) {
      if (!catalogs.some(prior => samePhysicalPath(prior, dir, platform))) catalogs.push(dir);
    }
    for (const parent of catalogs) {
      let entries;
      try { entries = fs.readdirSync(parent, { withFileTypes: true }); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const registry = path.join(parent, entry.name, 'workers.json');
        if (fs.lstatSync(registry, { throwIfNoEntry: false })) realNoSymlinkPath(registry, 'worker registry');
      }
    }
    const saved = hasFile ? readJson(file).catalogs : [];
    const next = { version: 1, catalogs };
    atomicJson(file, { version: 1, catalogs: [...saved, ...catalogs.slice(existing.length)] });
    const reread = readProductCatalogs([], { home, env, platform });
    if (canonical(reread) !== canonical(next)) throw new Error('product catalogs read-back differs');
    return reread;
  });
}

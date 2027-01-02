import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monoHome } from '../mono-home.mjs';
import { atomicJson, canonical, samePhysicalPath, withLockSync } from '../runtime.mjs';
import { productCatalogsFile, readProductCatalogs, recordProductCatalog } from '../decision-storage.mjs';

function fixtureRoot() {
  if (process.platform !== 'darwin') {
    return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-v-')));
  }
  const parent = path.resolve(import.meta.dirname, '../../.worktrees');
  fs.mkdirSync(parent, { recursive: true });
  // Spotlight never indexes a folder named *.noindex or anything inside it, so
  // the HOME, TMPDIR and fixture churn of a test run cost it no indexing work.
  const unique = fs.mkdtempSync(path.join(parent, 'v'));
  const root = unique + '.noindex';
  fs.renameSync(unique, root);
  return root;
}
const root = fixtureRoot();
process.on('exit', () => {
  fs.rmSync(root, { recursive: true, force: true });
});

const catalogRefCounts = new Map();
export function registerFixtureCatalog(productsRoot, { t, home = process.env.HOME, env = {} } = {}) {
  const realProducts = path.resolve(productsRoot);
  const res = recordProductCatalog(realProducts, { home, env });
  const key = `${path.resolve(home)}\0${realProducts}`;
  catalogRefCounts.set(key, (catalogRefCounts.get(key) ?? 0) + 1);
  let released = false;
  const unregister = () => {
    if (released) return;
    released = true;
    const next = (catalogRefCounts.get(key) ?? 1) - 1;
    if (next > 0) {
      catalogRefCounts.set(key, next);
      return;
    }
    catalogRefCounts.delete(key);
    try {
      const file = productCatalogsFile(home);
      if (!fs.existsSync(file)) return;
      withLockSync(file + '.lock', () => {
        const current = readProductCatalogs([], { home }).catalogs;
        const kept = current.filter(entry => !samePhysicalPath(entry, realProducts));
        if (kept.length > 0 && canonical(kept) !== canonical(current)) {
          atomicJson(file, { version: 1, catalogs: kept });
        }
      });
    } catch { /* test may have removed or modified its own home */ }
  };
  if (t) t.after(unregister);
  return { ...res, unregister };
}

const origHome = process.env.HOME;
if (origHome) {
  if (!process.env.XDG_CACHE_HOME) process.env.XDG_CACHE_HOME = path.join(origHome, '.cache');
  const bloodDir = path.join(origHome, '.blood', 'bin');
  if (fs.existsSync(path.join(bloodDir, 'blood')) && !(process.env.PATH ?? '').split(path.delimiter).includes(bloodDir)) {
    process.env.PATH = `${process.env.PATH ? process.env.PATH + path.delimiter : ''}${bloodDir}`;
  }
}
process.env.HOME = path.join(root, 'home');
fs.mkdirSync(process.env.HOME);
delete process.env.MONO_WORKFLOW_STATE_ROOT; // the state of a test lives in its own home
process.env.TMPDIR = path.join(root, 'tmp');
fs.mkdirSync(process.env.TMPDIR);
recordProductCatalog(path.join(monoHome(process.env.HOME), 'orchestrator'), { home: process.env.HOME, env: {} });

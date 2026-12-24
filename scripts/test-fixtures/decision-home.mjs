import fs from 'node:fs';
import path from 'node:path';
import { copyPluginFixture } from '../plugin-fixture.mjs';
import { createHostVerificationTemp, releaseWarmVerificationVolumes } from '../host-verification-sandbox.mjs';
import { atomicJson, canonical, readJson, samePhysicalPath, withLockSync } from '../runtime.mjs';
import { productCatalogsFile, readProductCatalogs, recordProductCatalog, verificationMount, verificationTemp } from '../decision-storage.mjs';

// Fake collectors need writable service storage even under an outer verification.
// Keep their evidence, home and registry outside Darwin's shared user temp.
// The default macOS /tmp is also writable by Codex. In a real outer
// verification prefer its private temp root. Else use the ignored fixture area.
let createdParent = null;
function fixtureRoot() {
  const inherited = fs.realpathSync(process.env.TMPDIR || '/tmp');
  if (process.platform !== 'darwin' || verificationMount(inherited) || verificationTemp(inherited))
    return createHostVerificationTemp();
  const parent = path.resolve(import.meta.dirname, '../../.worktrees');
  if (fs.mkdirSync(parent, { recursive: true })) createdParent = parent;
  // Spotlight never indexes a folder named *.noindex or anything inside it, so
  // the HOME, TMPDIR and fixture churn of a test run cost it no indexing work.
  const unique = fs.mkdtempSync(path.join(parent, 'v'));
  const root = unique + '.noindex';
  fs.renameSync(unique, root);
  return root;
}
const root = fixtureRoot();
// Keep the pack a sibling of test worktrees, including in a restricted shell
// where the fixture area itself lives under the checkout.
export function fixturePack() {
  const copy = path.join(root, 'pack');
  if (!fs.existsSync(copy)) copyPluginFixture(copy);
  return copy;
}
// A gate-owned mount can be a sibling of its staging tree. Neither the
// per-test cleanup nor process exit may recursively remove an unreleased disk.
const pending = new Set();
process.on('exit', () => {
  if (pending.size) return;
  fs.rmSync(root, { recursive: true, force: true });
  // Not recursive: real task copies and other test runs may live here by now.
  if (createdParent) try { fs.rmdirSync(createdParent); } catch {}
});
export function guardVerificationRoot(directory) {
  pending.add(directory);
  return () => {
    const evidence = path.join(directory, 'evidence', 'verification');
    releaseWarmVerificationVolumes(path.join(directory, 'evidence'));
    if (fs.existsSync(evidence) && fs.readdirSync(evidence).some(name => /\.(mount|sparseimage)$/.test(name)))
      throw new Error('volume cleanup incomplete: ' + evidence);
    fs.rmSync(directory, { recursive: true, force: true });
    pending.delete(directory);
  };
}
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
process.env.HOME = path.join(root, 'home');
fs.mkdirSync(process.env.HOME);
process.env.TMPDIR = path.join(root, 'tmp');
fs.mkdirSync(process.env.TMPDIR);
recordProductCatalog(path.join(process.env.HOME, '.mono-agent-workflow', 'orchestrator'), { home: process.env.HOME, env: {} });

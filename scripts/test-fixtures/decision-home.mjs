import fs from 'node:fs';
import path from 'node:path';
import { copyPluginFixture } from '../plugin-fixture.mjs';
import { createHostVerificationTemp } from '../host-verification-sandbox.mjs';
import { recordProductCatalog, verificationMount } from '../decision-storage.mjs';

// Fake collectors need writable service storage even under an outer verification.
// Keep their evidence, home and registry outside Darwin's shared user temp.
// The default macOS /tmp is also writable by Codex. In a real outer
// verification prefer its private disk. Else use the ignored fixture area.
function fixtureRoot() {
  if (process.platform !== 'darwin' || verificationMount(fs.realpathSync(process.env.TMPDIR || '/tmp')))
    return createHostVerificationTemp();
  const parent = path.resolve(import.meta.dirname, '../../.worktrees');
  fs.mkdirSync(parent, { recursive: true });
  return fs.mkdtempSync(path.join(parent, 'v'));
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
  if (!pending.size) fs.rmSync(root, { recursive: true, force: true });
});
export function guardVerificationRoot(directory) {
  pending.add(directory);
  return () => {
    const evidence = path.join(directory, 'evidence', 'verification');
    if (fs.existsSync(evidence) && fs.readdirSync(evidence).some(name => /\.(mount|sparseimage)$/.test(name)))
      throw new Error('volume cleanup incomplete: ' + evidence);
    fs.rmSync(directory, { recursive: true, force: true });
    pending.delete(directory);
  };
}
export function registerFixtureCatalog(productsRoot, { home = process.env.HOME, env = process.env } = {}) {
  return recordProductCatalog(productsRoot, { home, env });
}
process.env.HOME = path.join(root, 'home');
fs.mkdirSync(process.env.HOME);
process.env.TMPDIR = path.join(root, 'tmp');
fs.mkdirSync(process.env.TMPDIR);
recordProductCatalog(path.join(process.env.HOME, '.mono-agent-workflow', 'orchestrator'), { home: process.env.HOME, env: {} });

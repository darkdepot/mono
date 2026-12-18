import fs from 'node:fs';
import path from 'node:path';
import { createHostVerificationTemp } from '../host-verification-sandbox.mjs';

// Fake collectors need writable service storage even under an outer verification.
// Keep their evidence, home and registry outside Darwin's shared user temp.
const root = createHostVerificationTemp();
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
process.env.HOME = path.join(root, 'home');
fs.mkdirSync(process.env.HOME);
process.env.TMPDIR = path.join(root, 'tmp');
fs.mkdirSync(process.env.TMPDIR);

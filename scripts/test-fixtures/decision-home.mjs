import fs from 'node:fs';
import path from 'node:path';
import { createHostVerificationTemp } from '../host-verification-sandbox.mjs';

// Fake collectors need writable service storage even under an outer verification.
// Keep their evidence, home and registry outside Darwin's shared user temp.
const root = createHostVerificationTemp();
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
process.env.HOME = path.join(root, 'home');
fs.mkdirSync(process.env.HOME);
process.env.TMPDIR = path.join(root, 'tmp');
fs.mkdirSync(process.env.TMPDIR);

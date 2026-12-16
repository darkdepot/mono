import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolvedLocation, validateEvidenceGrants } from './runtime.mjs';

// Separate from reports (worker writable) and from evidence (host snapshots).
// Claude must read the export, but its deny list covers the service directory.
export function decisionRoots(grants = []) {
  const home = resolvedLocation(os.homedir());
  const service = path.join(home, '.mono-agent-workflow', 'decisions');
  const trees = path.join(home, '.mono-review-trees');
  for (const root of [service, trees]) {
    const real = validateEvidenceGrants(root, grants, 'Mono decision storage');
    if (real !== root || /^\/private\/var\/folders\/[^/]+\/[^/]+\/T(?:\/|$)/i.test(real))
      throw new Error(`Mono decision storage must be a real directory outside the user temporary directory: ${root}`);
  }
  return { service, trees };
}

export function decisionScratch(prefix, grants = []) {
  const { service, trees } = decisionRoots(grants);
  const parent = prefix === 'mono-review-tree-' ? trees : service;
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (fs.realpathSync(parent) !== parent) throw new Error(`Mono decision directory changed: ${parent}`);
  return fs.mkdtempSync(path.join(parent, prefix));
}

// Require a fresh, direct, single-link file. The same boundary applies to the
// standalone resolver, initial Workbench identity read and saved spawn retry.
export function commentsPath(file, flag, grants = []) {
  const hint = `${flag}: save a fresh list_comments JSON directly in ~/.mono-agent-workflow/decisions outside worker and verification writes`;
  try {
    const { service } = decisionRoots(grants);
    if (!path.isAbsolute(file) || path.dirname(file) !== service || fs.realpathSync(file) !== file)
      throw new Error('unexpected path');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('expected a regular file without links');
    return file;
  } catch (cause) { throw new Error(`${hint} (${cause.message})`, { cause }); }
}

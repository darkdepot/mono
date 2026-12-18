import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJson, stateRoot, resolvedLocation, validateEvidenceGrants } from './runtime.mjs';

export const mountParent = '/Users/Shared';
export const mountName = /^\.mv[A-Za-z0-9]{6}$/;
export function verificationMount(file) {
  const prefix = mountParent + '/';
  if (!file.toLowerCase().startsWith(prefix.toLowerCase())) return null;
  const name = file.slice(prefix.length).split('/')[0];
  return mountName.test(name.toLowerCase()) ? file.slice(0, prefix.length + name.length) : null;
}

// Reserve the whole family before a random mount exists. A sibling is safe,
// but a grant on any ancestor would allow replacement of the mount point.
export function validateVerificationGrants(grants) {
  if (process.platform !== 'darwin') return;
  for (const grant of new Set(grants)) {
    for (const location of [path.resolve(grant), resolvedLocation(grant)]) {
      const key = location.normalize('NFD').toLowerCase();
      if ((mountParent.toLowerCase() + '/').startsWith(path.join(key, '/')) || verificationMount(key))
        throw new Error('worker write grant overlaps private host verification volumes: ' + grant);
    }
    // resolvedLocation keeps missing components verbatim. A dangling alias
    // among them could start resolving as soon as a volume is created.
    for (let dir = grant; !fs.existsSync(dir); dir = path.dirname(dir)) {
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('cannot exclude private host verification volumes through dangling link: ' + dir);
    }
  }
}

// Called on the host. A product can use a non-default root. Include the other
// registered products too, since the second voice shares the user's storage.
export function workerGrants(root, { productsRoot, deliveryRoot, proposed = [], transport } = {}) {
  validateVerificationGrants(proposed);
  // pack-install requires --root to be a direct child of --products-root.
  // The latter is therefore recoverable from saved 0.75.0 pins as well.
  const roots = new Set([root, deliveryRoot].filter(dir => dir !== undefined));
  const parents = new Set([path.join(stateRoot(), 'orchestrator'),
    path.join(os.homedir(), '.mono-agent-workflow/orchestrator')]);
  for (const dir of roots) {
    if (!path.isAbsolute(dir)) throw new Error('absolute product root required');
    parents.add(path.dirname(protectedLocation(dir, 'product root', [])));
  }
  if (productsRoot !== undefined) {
    if (!path.isAbsolute(productsRoot) || (root && path.dirname(path.resolve(root)) !== path.resolve(productsRoot)))
      throw new Error('--root must be a product under absolute --products-root');
    parents.add(protectedLocation(productsRoot, '--products-root', []));
    if (!fs.statSync(productsRoot).isDirectory()) throw new Error('--products-root requires a directory');
  }
  for (const parent of parents) {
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
  const grants = [], registries = [], evidence = new Set();
  // workspace-write includes /tmp even when it is absent from the explicit
  // grants. Do not add it to pins or pass a new grant to the transport.
  const implicit = process.platform === 'darwin' ? ['/private/tmp'] : [];
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  for (const dir of roots) {
    const registry = path.join(dir, 'workers.json');
    if (!fs.lstatSync(registry, { throwIfNoEntry: false })) continue;
    const workers = readJson(protectedInput(registry, 'worker registry', []));
    registries.push(registry);
    if (!record(workers)) throw new Error('invalid registry: ' + registry);
    grants.push(path.join(dir, 'reports'));
    for (const entry of Object.values(workers)) {
      if (!record(entry) || !Array.isArray(entry.workerWritableRoots ?? []) || !Array.isArray(entry.writable_roots ?? []))
        throw new Error('invalid registry entry: ' + registry);
      grants.push(...(entry.workerWritableRoots ?? []), ...(entry.writable_roots ?? []));
      if (entry.transport !== 'claude-cli') grants.push(...implicit);
      if (entry.worktree) grants.push(entry.worktree);
      if (entry.evidenceRoot) evidence.add(entry.evidenceRoot);
    }
  }
  const unique = [...new Set(grants)];
  const combined = [...unique, ...proposed, ...(proposed.length && transport !== "claude-cli" ? implicit : [])];
  for (const registry of registries) validateEvidenceGrants(registry, combined, 'worker registry');
  // Only host-side dispatch and launch admit new grants. A retired worker
  // may no longer appear in workers.json, while its receipt is still used.
  if (proposed.length) for (const dir of roots) {
    const dispatch = path.join(dir, 'dispatch');
    if (!fs.lstatSync(dispatch, { throwIfNoEntry: false })) continue;
    for (const name of fs.readdirSync(protectedLocation(dispatch, 'dispatch directory', combined))) {
      if (!/^[A-Za-z0-9_-]+-a[1-9]\d*$/.test(name)) continue;
      const file = path.join(dispatch, name, 'pins.json');
      if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
      const pins = readJson(protectedInput(file, 'saved pins', combined));
      if (pins.evidenceRoot) evidence.add(pins.evidenceRoot);
    }
  }
  for (const dir of evidence) validateEvidenceGrants(dir, combined, 'evidenceRoot');
  return unique;
}

export function outsideUserTemp(file, label) {
  const real = resolvedLocation(file);
  if (process.platform === 'darwin' && /^\/private\/var\/folders\/[^/]+\/[^/]+\/T(?:\/|$)/i.test(real))
    throw new Error(label + ' must be outside DARWIN_USER_TEMP_DIR: ' + file);
  return real;
}

// A real target alone is insufficient: a writable ancestor could redirect
// the next open. Allow only the two system aliases of the Darwin temp paths.
export function protectedLocation(file, label, grants) {
  const absolute = path.resolve(file);
  const name = process.platform === 'darwin' ? absolute.replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1') : absolute;
  const real = validateEvidenceGrants(outsideUserTemp(file, label), grants, label);
  if (name !== real || fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error(label + ' must have a real path without symlinks: ' + file);
  return real;
}

export function evidenceStorage(root, grants, transport) {
  if (process.platform === 'darwin' && transport !== 'claude-cli') grants = [...grants, '/private/tmp'];
  const real = protectedLocation(root, 'evidenceRoot', grants);
  for (const child of ['history', 'verification', 'review-groups', 'remark-checks'])
    protectedLocation(path.join(real, child), 'evidenceRoot/' + child, grants);
  return real;
}

export function protectedInput(file, label, grants, directory = false) {
  const real = protectedLocation(file, label, grants);
  const stat = fs.lstatSync(file);
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
    throw new Error(label + ' requires a real directory or single-link regular file');
  if (directory) for (const item of fs.readdirSync(file, { withFileTypes: true }))
    protectedInput(path.join(file, item.name), label, grants, item.isDirectory());
  return real;
}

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
export function commentsPath(file, flag, grants = [], { ownerCopy = false } = {}) {
  const hint = `${flag}: save a fresh list_comments JSON directly in ~/.mono-agent-workflow/decisions outside worker and verification writes`;
  try {
    const { service } = decisionRoots(grants);
    const parent = path.dirname(file);
    const internal = ownerCopy && path.dirname(parent) === service && /^mono-owner-[\w-]+$/.test(path.basename(parent));
    if (!path.isAbsolute(file) || (!internal && parent !== service) || fs.realpathSync(file) !== file)
      throw new Error('unexpected path');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('expected a regular file without links');
    return file;
  } catch (cause) { throw new Error(`${hint} (${cause.message})`, { cause }); }
}

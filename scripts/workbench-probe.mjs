// Run outside chats with the real HOME. Only generated definitions share
// the profiles. Readiness, hooks and recovery belong to this candidate.
import fs from 'node:fs';
import path from 'node:path';
import { durableDirectory, isMain, tryDescriptorLock } from './runtime.mjs';
import { home, hostKind, probeRoot as root } from './workbench-host.mjs';
import { registrations } from './workbench-products.mjs';
import { buildWorkbenchRoles } from './workbench-roles.mjs';
import { publishProbe } from './workbench-install.mjs';
import { agentsDir, detectConnectors, discoverProfiles } from './workbench-profiles.mjs';

function manage(action, registry) {
  if (hostKind() === 'workbench') throw new Error('Подготовьте пробу вне чата Workbench.');
  if (!['prepare', 'cleanup'].includes(action) || (action === 'prepare') !== !!registry)
    throw new Error('workbench-probe.mjs prepare <registry> | cleanup');
  const profiles = discoverProfiles(home, process.env.CLAUDE_CONFIG_DIR ? [process.env.CLAUDE_CONFIG_DIR] : []);
  const location = { home, dirs: profiles.map(p => p.dir), root, file: path.join(root, 'workbench/ready.json') };
  for (let dir = root; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const info = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (info && (!info.isDirectory() || fs.realpathSync(dir) !== dir)) throw new Error('Неверная папка пробы ' + dir);
  }
  durableDirectory(root);
  const fd = fs.openSync(root, 'r');
  try {
    if (!tryDescriptorLock(fd, { exclusive: true })) throw new Error('Проба уже обновляется');
    if (action === 'cleanup') return publishProbe(location);
    const products = registrations(registry, 'probe').map(binding => ({ binding, profiles: {} }));
    const bundles = [], connectors = {}, packRoots = {};
    const packRoot = path.resolve(import.meta.dirname, '..');
    for (const profile of profiles) {
      const { name, dir } = profile;
      profile.agents = agentsDir(dir);
      connectors[name] = detectConnectors(home, dir);
      packRoots[name] = packRoot;
    }
    for (const entry of products) {
      const { binding } = entry;
      for (const { name: profile, dir, agents } of profiles) {
        const bundle = buildWorkbenchRoles({ productRoot: binding.productRoot, binding, profile, mode: 'probe',
          hookRoot: path.join(root, 'hooks'), connectors: connectors[profile] });
        bundles.push({ bundle, configDir: dir, cwd: binding.productRoot, agents });
        entry.profiles[profile] = bundle.fingerprint;
      }
    }
    publishProbe(location, bundles, { mode: 'probe', products, packRoot, packRoots, connectors, version: bundles[0].bundle.version });
    console.log(location.file);
  } finally { fs.closeSync(fd); }
}

if (isMain(import.meta.url)) manage(...process.argv.slice(2));

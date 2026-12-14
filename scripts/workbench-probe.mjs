// Run outside chats with the real HOME. Only generated definitions share
// the profiles. Readiness, hooks and recovery belong to this candidate.
import fs from 'node:fs';
import path from 'node:path';
import { durableDirectory, isMain, tryDescriptorLock } from './runtime.mjs';
import { home, hostKind, probeRoot as root } from './workbench-host.mjs';
import { registrations } from './workbench-products.mjs';
import { buildWorkbenchRoles } from './workbench-roles.mjs';
import { publishProbe } from './workbench-install.mjs';

function manage(action, registry) {
  if (hostKind() === 'workbench') throw new Error('Подготовьте пробу вне чата Workbench.');
  if (!['prepare', 'cleanup'].includes(action) || (action === 'prepare') !== !!registry)
    throw new Error('workbench-probe.mjs prepare <registry> | cleanup');
  const profiles = ['claude', 'claude-depot'];
  const dirs = profiles.map(profile => path.join(home, '.' + profile));
  const location = { dirs, root, file: path.join(root, 'workbench/ready.json') };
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
    const bundles = [];
    for (const entry of products) {
      const { binding } = entry;
      for (const [index, profile] of profiles.entries()) {
        const bundle = buildWorkbenchRoles({ productRoot: binding.productRoot, binding, profile, mode: 'probe',
          hookRoot: path.join(root, 'hooks') });
        bundles.push({ bundle, configDir: dirs[index], cwd: binding.productRoot });
        entry.profiles[profile] = bundle.fingerprint;
      }
    }
    const packRoot = path.resolve(import.meta.dirname, '..');
    publishProbe(location, bundles, { mode: 'probe', products, packRoot, version: bundles[0].bundle.version });
    console.log(location.file);
  } finally { fs.closeSync(fd); }
}

if (isMain(import.meta.url)) manage(...process.argv.slice(2));

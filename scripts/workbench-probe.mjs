// Run outside chats with the real HOME. Only generated definitions share
// the profiles. Readiness, hooks and recovery belong to this candidate.
import fs from 'node:fs';
import path from 'node:path';
import { durableDirectory, isMain, tryDescriptorLock } from './runtime.mjs';
import { home, hostKind, root as workRoot, probeRoot as root } from './workbench-host.mjs';
import { registrations } from './workbench-products.mjs';
import { buildWorkbenchRoles } from './workbench-roles.mjs';
import { pinAgents, publishProbe } from './workbench-install.mjs';
import { configuredProfiles, detectConnectors, discoverProfiles, profileName, PROFILES_FILE } from './workbench-profiles.mjs';

function manage(action, ...rest) {
  if (hostKind('probe') === 'workbench') throw new Error('Подготовьте пробу вне чата Workbench.');
  let registry = null;
  const extraProfiles = [];
  if (action === 'prepare') {
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--profile') {
        if (!rest[i + 1] || rest[i + 1].startsWith('--')) throw new Error('workbench-probe.mjs prepare <registry> [--profile DIR] | cleanup');
        extraProfiles.push(rest[++i]);
      } else if (!registry && !rest[i].startsWith('--')) {
        registry = rest[i];
      } else {
        throw new Error('workbench-probe.mjs prepare <registry> [--profile DIR] | cleanup');
      }
    }
  } else if (action !== 'cleanup' || rest.length) {
    throw new Error('workbench-probe.mjs prepare <registry> [--profile DIR] | cleanup');
  }
  if ((action === 'prepare') !== !!registry)
    throw new Error('workbench-probe.mjs prepare <registry> [--profile DIR] | cleanup');
  const location = { home, root, file: path.join(root, 'workbench/ready.json') };
  for (let dir = root; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const info = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (info && (!info.isDirectory() || fs.realpathSync(dir) !== dir)) throw new Error('Неверная папка пробы ' + dir);
  }
  durableDirectory(root);
  const fd = fs.openSync(root, 'r');
  try {
    if (!tryDescriptorLock(fd, { exclusive: true })) throw new Error('Проба уже обновляется');
    if (action === 'cleanup') return publishProbe(location);
    const listed = configuredProfiles(path.join(workRoot, PROFILES_FILE));
    const profiles = discoverProfiles(home, [...listed, ...extraProfiles, ...(process.env.CLAUDE_CONFIG_DIR ? [process.env.CLAUDE_CONFIG_DIR] : [])]);
    const allowedOwners = profiles.map(p => p.dir);
    const products = registrations(registry, 'probe').map(binding => ({ binding, profiles: {} }));
    const bundles = [], connectors = {}, packRoots = {}, profileDirs = {};
    const packRoot = path.resolve(import.meta.dirname, '..');
    const realHome = fs.realpathSync(home);
    for (const profile of profiles) {
      const { name, dir } = profile;
      pinAgents(profile, { home, allowedOwners });
      connectors[name] = detectConnectors(home, dir);
      packRoots[name] = packRoot;
      if (profileName(realHome, dir) === null) profileDirs[name] = dir;
    }
    for (const entry of products) {
      const { binding } = entry;
      for (const pinned of profiles) {
        const { name: profile, dir, agents } = pinned;
        const bundle = buildWorkbenchRoles({ productRoot: binding.productRoot, binding, profile, mode: 'probe',
          hookRoot: path.join(root, 'hooks'), connectors: connectors[profile] });
        bundles.push({ bundle, configDir: dir, cwd: binding.productRoot, agents, pinned, home, allowedOwners });
        entry.profiles[profile] = bundle.fingerprint;
      }
    }
    const hasCustomDirs = Object.keys(profileDirs).length > 0;
    publishProbe(location, bundles, { mode: 'probe', products, packRoot, packRoots,
      ...(hasCustomDirs ? { profileDirs } : {}), connectors, version: bundles[0].bundle.version });
    console.log(location.file);
  } finally { fs.closeSync(fd); }
}

if (isMain(import.meta.url)) manage(...process.argv.slice(2));

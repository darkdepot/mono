// Called under pack-install's machine, dispatch and launch locks. The journal
// belongs to the current run, including when the tag already has a baseline.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { atomicJson, canonical, durableDirectory, readJson, syncDir } from './runtime.mjs';
import { CONFIG_FILE, choicesBeside, productId } from './settings.mjs';
import { checkWorkbenchProfiles, closedInstall, verifyWorkbenchBundle, verifyWorkbenchReady } from './workbench.mjs';

const profiles = ['claude', 'claude-depot'];
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const sha = data => createHash('sha256').update(data).digest('hex');
const text = value => value == null ? null : JSON.stringify(value, null, 2) + '\n';
function requireState(ok, reason) {
  if (!ok) throw new Error('Workbench: ' + reason + '. Проверьте файлы и повторите полную установку.');
}

// realpath alone misses dangling symlinks. Check each existing component
// before descending, including on recovery and on an otherwise empty HOME.
function directory(dir) {
  if (path.dirname(dir) !== dir) directory(path.dirname(dir));
  const info = stat(dir);
  requireState(!info || info.isDirectory() && fs.realpathSync(dir) === dir, 'неверная папка ' + dir);
}

function contents(file) {
  directory(path.dirname(file));
  const info = stat(file);
  if (!info) return null;
  requireState(info.isFile() && info.nlink === 1 && fs.realpathSync(file) === file, 'не обычный файл ' + file);
  return fs.readFileSync(file, 'utf8');
}

export function workbenchLocation({ home, root, config }) {
  const raw = readJson(config);
  if (productId(raw) !== 'mono-agent-workflow') return null;
  const productRoot = fs.realpathSync(path.dirname(path.dirname(config)));
  const state = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  requireState(root === state && config === path.join(productRoot, CONFIG_FILE) && raw.linearTeam === 'Mono',
    'нужны постоянная папка Mono и настройки продукта');
  const dirs = profiles.map(profile => path.join(home, '.' + profile));
  for (const dir of [root, ...dirs]) directory(dir);
  return { home, root, productRoot, dirs, file: path.join(root, 'workbench/ready.json') };
}

export function beginWorkbench(location, places) {
  const { file, root, productRoot } = location;
  const previous = contents(file);
  if (previous !== null) {
    const prior = JSON.parse(previous);
    requireState(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(prior?.version) && prior.productRoot === productRoot,
      'неизвестный указатель ' + file);
    const progress = readJson(path.join(root, 'landing/install', 'v' + prior.version + '.progress.json'));
    requireState(text(progress.workbench?.active) === previous, 'указатель изменён ' + file);
  }
  return { previous, productRoot, places, created: [] };
}

function switchReady(location, from, to) {
  const { file } = location;
  const current = contents(file);
  if (current === to) return;
  requireState(current === from, 'изменён указатель ' + file);
  if (to === null) {
    fs.unlinkSync(file);
    syncDir(path.dirname(file));
  } else atomicJson(file, JSON.parse(to));
  requireState(contents(file) === to, 'не удалось сверить ' + file);
}

// The release cache passed tag/tree verification. Use its renderer, including
// its defaults and templates, even on a downgrade from a newer installer.
function build(location, places, version) {
  const { dirs, productRoot, root } = location;
  const packRoots = {}, fingerprints = {}, bundles = [];
  for (const [index, profile] of profiles.entries()) {
    const dir = dirs[index];
    const place = places.find(p => p.kind === 'claude' && p.place === dir);
    requireState(place?.verified && place.actual === version && place.folders.length === 1, 'не подтверждён ' + dir);
    const pack = fs.realpathSync(place.folders[0]);
    const hookRoot = path.join(root, 'hooks');
    const bundle = JSON.parse(execFileSync(process.execPath, [path.join(pack, 'scripts/workbench-roles.mjs'),
      '--product', productRoot, '--profile', profile, '--hooks', hookRoot], { encoding: 'utf8', timeout: 30000 }));
    requireState(bundle?.profile === profile && bundle.version === version && bundle.productRoot === productRoot &&
      bundle.mode === 'work' && bundle.hook.path === path.join(hookRoot, bundle.fingerprint, 'stage-helper-hook.mjs'),
      'не совпадает сборка ' + profile);
    packRoots[profile] = pack;
    fingerprints[profile] = bundle.fingerprint;
    bundles.push({ bundle, configDir: dir, cwd: productRoot });
  }
  return { bundles, ready: { productRoot, packRoot: packRoots.claude, packRoots, mode: 'work', version, profiles: fingerprints } };
}

function materialize(file, bytes, journal, persist) {
  const current = contents(file);
  if (current !== null) {
    requireState(current === bytes, 'изменён файл ' + file);
    return;
  }
  const dir = path.dirname(file);
  durableDirectory(dir);
  // Publish only complete bytes and never replace a concurrent creator.
  // Record the inode first so a crash on either side of link is recoverable.
  const temp = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  const { dev, ino } = fs.fstatSync(fd);
  const record = { file, temp, sha256: sha(bytes), dev, ino };
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    journal.created.push(record);
    persist();
    fs.linkSync(temp, file);
    syncDir(dir);
  } finally {
    fs.closeSync(fd);
    removeOwned(record, temp);
  }
}

function removeOwned(record, file) {
  directory(path.dirname(file));
  const info = stat(file);
  if (!info?.isFile() || info.dev !== record.dev || info.ino !== record.ino ||
      sha(fs.readFileSync(file)) !== record.sha256) return;
  fs.unlinkSync(file);
  syncDir(path.dirname(file));
}

// Recovery must never turn a saved absolute path into permission to
// remove an unrelated file, even when its content happens to match.
function creations(location, journal) {
  for (const { file, temp } of journal.created) {
    const owned = profiles.some((profile, i) => {
      const id = journal.target?.profiles?.[profile];
      if (!/^[a-f\d]{64}$/.test(id)) return false;
      const prefix = 'mono-mono-wb-' + id.slice(0, 20) + '-';
      return file === path.join(location.root, 'hooks', id, 'stage-helper-hook.mjs') ||
        path.dirname(file) === path.join(location.dirs[i], 'agents') && path.basename(file).startsWith(prefix) &&
        /^[a-z-]+\.md$/.test(path.basename(file).slice(prefix.length));
    });
    requireState(owned && temp.startsWith(file + '.') && /^[a-f\d-]{36}\.tmp$/.test(temp.slice(file.length + 1)),
      'неизвестный файл в записи установки');
  }
  return journal.created;
}

export function publishWorkbench(location, journal, persist, places, expected) {
  const config = path.join(location.productRoot, CONFIG_FILE);
  const settings = () => canonical([readJson(config), choicesBeside(config)]);
  const initial = settings();
  const supported = expected.tree.has('scripts/workbench-install.mjs');
  const { bundles, ready } = supported ? build(location, places, expected.version) : { bundles: [], ready: null };
  if (Object.hasOwn(journal, 'target')) {
    requireState(canonical(journal.target) === canonical(ready), 'при продолжении изменилась сборка');
    for (const row of creations(location, journal)) removeOwned(row, row.temp);
  } else {
    journal.target = ready;
    persist();
  }
  for (const { bundle, configDir } of bundles) {
    materialize(bundle.hook.path, bundle.hook.bytes, journal, persist);
    for (const role of Object.values(bundle.roles)) {
      materialize(path.join(configDir, 'agents', role.name + '.md'), role.bytes, journal, persist);
    }
  }
  const verify = () => {
    requireState(settings() === initial, 'во время установки изменились настройки');
    if (ready) checkWorkbenchProfiles(ready, location.home, expected.sha);
    for (const ctx of bundles) verifyWorkbenchBundle(ctx);
  };
  verify();
  switchReady(location, journal.previous, text(ready));
  return () => {
    verify();
    requireState(contents(location.file) === text(ready), 'не совпадает указатель');
    journal.active = ready;
    return ready;
  };
}

export function restoreWorkbench(location, journal) {
  switchReady(location, text(journal.target), journal.previous);
  for (const row of creations(location, journal)) {
    removeOwned(row, row.temp);
    removeOwned(row, row.file);
  }
  journal.active = JSON.parse(journal.previous);
}

// Run from the verified release. The host's marketplace check alone does
// not prove that the installer ever reached the common pointer.
export function verifyWorkbenchRelease(options, installed, version, sha) {
  const location = workbenchLocation(options);
  if (!location) return;
  const { file, home, root, productRoot, dirs } = location;
  const before = contents(file);
  requireState(before && installed.workbench?.mode === 'work', 'не подтверждена полная установка');
  closedInstall(root);
  const base = path.join(root, 'landing/install', 'v' + version);
  const record = readJson(base + '.json');
  const progress = readJson(base + '.progress.json');
  const ready = JSON.parse(before);
  requireState(record.sha === sha && progress.outcome === 'installed' && !progress.pauseActive &&
    canonical(progress.places) === canonical(installed.places) && text(progress.workbench?.active) === before &&
    canonical(ready) === canonical(installed.workbench) && ready.productRoot === productRoot && ready.version === version &&
    ready.packRoot === ready.packRoots?.claude, 'не совпадают выпуск, отчёт и установленный комплект');
  for (const [index, profile] of profiles.entries()) {
    const place = progress.places.find(p => p.kind === 'claude' && p.place === dirs[index]);
    requireState(place?.verified && place.folders.length === 1 && fs.realpathSync(place.folders[0]) === ready.packRoots[profile],
      'не подтверждён профиль ' + profile);
  }
  verifyWorkbenchReady({ ready, state: root, home, cwd: productRoot });
  closedInstall(root);
  requireState(contents(file) === before, 'сменился комплект');
}

// Called under pack-install's machine, dispatch and launch locks. The journal
// belongs to the current run, including when the tag already has a baseline.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { atomicJson, canonical, durableDirectory, isMain, readJson, syncDir } from './runtime.mjs';
import { codexRef, codexEntries } from './pack-catalog.mjs';
import { verifyTree } from './pack-tree.mjs';
import { CONFIG_FILE, CHOICES_FILE, choicesBeside, productId } from './settings.mjs';
import { buildWorkbenchRoles, checkWorkbenchRole } from './workbench-roles.mjs';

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

function closedInstall(state) {
  const dir = path.join(state, 'landing/install');
  directory(dir);
  for (const name of fs.readdirSync(dir).filter(file => file.endsWith('.progress.json'))) {
    const progress = JSON.parse(contents(path.join(dir, name)));
    requireState(['installed', 'rolled-back'].includes(progress.outcome) && !progress.pauseActive,
      'установка ещё не завершена');
  }
}

function checkWorkbenchProfiles(ready, home, sha, places) {
  for (const profile of profiles) {
    const dir = path.join(home, '.' + profile);
    const registry = readJson(path.join(dir, 'plugins/installed_plugins.json'));
    const entries = registry.plugins?.['mono@mono-marketplace'] ?? [];
    const users = entries.filter(row => !row.projectPath);
    const local = entries.filter(row => row.projectPath === ready.productRoot);
    const project = places.find(p => p.place === dir)?.workbenchProject;
    requireState(users.length === 1 && local.length === (project ? 1 : 0) &&
      [...users, ...local].every(row => row.version === ready.version && row.gitCommitSha === sha &&
        fs.realpathSync(row.installPath) === ready.packRoots[profile]), 'другая версия плагина ' + profile);
  }
}

function verifyWorkbenchBundle({ bundle, configDir, cwd }) {
  const agents = path.join(configDir, 'agents');
  requireState(contents(bundle.hook.path) === bundle.hook.bytes, 'не совпадает защита ' + bundle.profile);
  const names = Object.values(bundle.roles).map(role => role.name);
  for (const name of names) {
    const file = path.join(agents, name + '.md');
    const source = contents(file);
    requireState(source !== null, 'нет определения ' + file);
    checkWorkbenchRole(bundle, name, source);
  }
  // Look for shadows before publication. The launch guard checks priority
  // again from the actual session directory, including Workbench worktrees.
  const dirs = new Set([agents, '/Library/Application Support/ClaudeCode/agents']);
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    dirs.add(path.join(dir, '.claude/agents'));
    if (dir === path.dirname(configDir) || dir === path.dirname(dir)) break;
  }
  for (const dir of dirs) {
    if (!stat(dir)) continue;
    directory(dir);
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath, entry.name);
      requireState(!entry.isSymbolicLink(), 'ссылка в папке определений ' + file);
      if (entry.isDirectory() || !entry.name.endsWith('.md')) continue;
      if (entry.parentPath === agents && names.includes(entry.name.slice(0, -3))) continue;
      const header = contents(file).split(/\r?\n---\s*(?:\r?\n|$)/u, 1)[0]
        .replace(/\\[ \t]*\r?\n[ \t]*/gu, '')
        .replace(/\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|U([\da-fA-F]{8}))/gu,
          (match, x, u, wide) => String.fromCharCode(parseInt(x ?? u ?? wide, 16)));
      requireState(!names.some(name => entry.name === name + '.md' || header.includes(name)), 'конфликт имени ' + file);
    }
  }
}

export function workbenchLocation({ home, root, config }) {
  const raw = readJson(config);
  const state = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  if (productId(raw) !== 'mono-agent-workflow') {
    requireState(path.resolve(root) !== state && (!stat(root) || fs.realpathSync(root) !== state),
      'изменён продукт в настройках Mono');
    return null;
  }
  const productRoot = fs.realpathSync(path.dirname(path.dirname(config)));
  contents(config);
  contents(path.join(productRoot, CHOICES_FILE));
  requireState(root === state && config === path.join(productRoot, CONFIG_FILE) && raw.linearTeam === 'Mono',
    'нужны постоянная папка Mono и настройки продукта');
  const dirs = profiles.map(profile => path.join(home, '.' + profile));
  directory(path.join(root, 'landing/install'));
  directory(path.join(root, 'workbench'));
  directory(path.join(root, 'hooks'));
  for (const dir of dirs) {
    directory(path.join(dir, 'agents'));
    checkClaudePaths(dir);
  }
  return { home, root, productRoot, dirs, file: path.join(root, 'workbench/ready.json') };
}

function checkClaudePaths(dir) {
  directory(path.join(dir, 'plugins/marketplaces/mono-marketplace'));
  for (const entry of ['settings.json', 'plugins/known_marketplaces.json', 'plugins/installed_plugins.json'])
    contents(path.join(dir, entry));
}

export function checkInstallPaths(location, expected, places = []) {
  for (const { kind, place: dir } of places) {
    if (kind === 'codex') contents(path.join(dir, 'config.toml'));
    else checkClaudePaths(dir);
    const cache = path.join(dir, 'plugins/cache/mono-marketplace/mono');
    directory(path.join(cache, expected.version));
    if (stat(cache)) for (const name of fs.readdirSync(cache))
      requireState(!stat(path.join(cache, name))?.isSymbolicLink(), 'ссылка в кэше ' + dir);
  }
  const install = path.join(location.root, 'landing/install');
  if (stat(install)) for (const name of fs.readdirSync(install))
    requireState(!stat(path.join(install, name))?.isSymbolicLink(), 'ссылка в журнале установки ' + name);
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
    if (ready) {
      checkWorkbenchProfiles(ready, location.home, expected.sha, places);
      for (const folder of Object.values(ready.packRoots)) verifyTree(folder, expected, 'claude');
    }
    for (const ctx of bundles) verifyWorkbenchBundle(ctx);
  };
  verify();
  switchReady(location, journal.previous, text(ready));
  return () => {
    verify();
    requireState(contents(location.file) === text(ready), 'не совпадает указатель');
    journal.active = ready;
    if (ready) journal.release = { tree: [...expected.tree], algorithm: expected.algorithm };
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

// An old pointer is usable only if both caches and all definitions still
// match it. This includes failed repairs of the very same version.
export function verifyRestoredWorkbench(location, journal, places, target) {
  const ready = journal.active;
  if (!ready) return;
  const expected = target('v' + ready.version);
  const codex = places.find(p => p.kind === 'codex' && p.place === journal.codex);
  requireState(codex?.verified && codex.actual === ready.version, 'не восстановлена версия Codex');
  checkWorkbenchProfiles(ready, location.home, expected.sha, places);
  for (const folder of Object.values(ready.packRoots)) verifyTree(folder, expected, 'claude');
  const rebuilt = build(location, places, ready.version);
  requireState(text(rebuilt.ready) === contents(location.file) && text(ready) === text(rebuilt.ready), 'комплект не восстановлен');
  for (const ctx of rebuilt.bundles) verifyWorkbenchBundle(ctx);
  journal.release = { tree: [...expected.tree], algorithm: expected.algorithm };
}

// Run from the verified release. The host's marketplace check alone does
// not prove that the installer ever reached the common pointer.
export function verifyWorkbenchRelease(options, installed, version, sha) {
  const location = workbenchLocation(options);
  requireState(!options.required || location, 'продукт выпуска изменился');
  if (location) checkReady(location, { installed, version, sha });
}

function checkReady(location, release) {
  const { file, home, root, productRoot, dirs } = location;
  closedInstall(root);
  const before = contents(file);
  const ready = JSON.parse(before);
  requireState(ready?.mode === 'work' && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(ready.version) &&
    ready.productRoot === productRoot && ready.packRoot === ready.packRoots?.claude, 'не подтверждена полная установка');
  const base = path.join(root, 'landing/install', 'v' + ready.version);
  const { sha, version } = readJson(base + '.json');
  const progress = readJson(base + '.progress.json');
  requireState(ready.version === version && text(progress.workbench?.active) === before,
    'не совпадают комплект и запись установки');
  if (release) {
    const { installed } = release;
    const sites = rows => canonical(rows.map(({ kind, place }) => canonical([kind, place])).sort());
    requireState(sites(progress.places) === sites(progress.workbench.places), 'изменился состав мест установки');
    requireState(sha === release.sha && version === release.version && progress.outcome === 'installed' &&
      canonical(progress.places) === canonical(installed.places) && installed.workbench &&
      canonical(ready) === canonical(installed.workbench), 'не совпадают выпуск, отчёт и установленный комплект');
  } else {
    requireState(Object.values(ready.packRoots).includes(path.resolve(import.meta.dirname, '..')),
      'проверка запущена из другой версии плагина');
  }
  for (const [index, profile] of profiles.entries()) {
    const place = progress.places.find(p => p.kind === 'claude' && p.place === dirs[index]);
    requireState(place?.verified && place.folders.length === 1 && fs.realpathSync(place.folders[0]) === ready.packRoots[profile],
      'не подтверждён профиль ' + profile);
  }
  const codex = progress.places.find(p => p.kind === 'codex' && p.place === progress.workbench.codex);
  requireState(codex?.verified && codex.actual === version && codex.folders.length === 1, 'нет подтверждения Codex');
  if (release) {
    requireState(codex.place === path.resolve(process.env.CODEX_HOME || path.join(home, '.codex')) &&
      codexRef(codex) === 'v' + version, 'другая активная установка Codex');
    const entries = codexEntries(codex, process.env).filter(row => row.pluginId === 'mono@mono-marketplace');
    requireState(entries.length === 1 && entries[0].enabled !== false && entries[0].version === version &&
      entries[0].source?.path === codex.folders[0], 'не подтверждена регистрация Codex');
  }
  checkWorkbenchProfiles(ready, home, sha, progress.places);
  const released = progress.workbench.release;
  const expected = { tree: new Map(released.tree), algorithm: released.algorithm };
  for (const place of progress.places) {
    if (!release && !dirs.includes(place.place)) continue;
    requireState(place.verified && place.actual === version && place.folders.length > 0, 'изменился состав установки');
    for (const folder of place.folders) {
      directory(folder);
      verifyTree(folder, expected, place.kind);
      if (place.kind === 'codex')
        requireState(JSON.parse(contents(path.join(folder, '.codex-marketplace-install.json')))?.revision === sha,
          'изменилась версия Codex');
    }
  }
  checkBundles(location, ready);
  closedInstall(root);
  requireState(contents(file) === before, 'сменился комплект');
  return ready.packRoot;
}

// Run inside every work-mode PreToolUse, before the ordinary session
// and permission checks. Only local files are read here.
export function verifyWorkPair(file) {
  const home = fs.realpathSync(os.homedir());
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  requireState(file === path.join(root, 'workbench/ready.json'), 'другой корень установки');
  const before = contents(file);
  const ready = JSON.parse(before);
  requireState(ready.mode === 'work' && ready.packRoot === path.resolve(import.meta.dirname, '..'), 'другой пакет');
  const productRoot = ready.productRoot;
  const dirs = profiles.map(profile => path.join(home, '.' + profile));
  checkBundles({ productRoot, dirs, root }, ready);
  requireState(contents(file) === before, 'сменился комплект');
}

function checkBundles({ productRoot, dirs, root }, ready) {
  const { version } = ready;
  for (const [index, profile] of profiles.entries()) {
    const bundle = buildWorkbenchRoles({ productRoot, profile, hookRoot: path.join(root, 'hooks') });
    requireState(bundle?.version === version && bundle.fingerprint === ready.profiles[profile],
      'устаревшая сборка ' + profile);
    verifyWorkbenchBundle({ bundle, configDir: dirs[index], cwd: productRoot });
  }
}

// Both profiles run the same verified T2 module. Resolve it without
// changing a Claude session, its config directory or its permissions.
if (isMain(import.meta.url)) {
  try {
    const home = fs.realpathSync(os.homedir());
    const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
    const ready = JSON.parse(contents(path.join(root, 'workbench/ready.json')));
    requireState(path.isAbsolute(ready?.productRoot ?? ''), 'не указан продукт Mono');
    const location = workbenchLocation({ root, home, config: path.join(ready.productRoot, CONFIG_FILE) });
    requireState(location, 'чужой продукт');
    console.log(checkReady(location));
  } catch (error) {
    console.error('Workbench, оркестратор: ' + error.message + ' Сверьте установку и откройте новый чат.');
    process.exitCode = 1;
  }
}

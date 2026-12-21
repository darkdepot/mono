// Claude profiles of this machine for Workbench. Standard profiles are
// ~/.claude and ~/.claude-<name>; arbitrary directories can also be connected
// explicitly via --profile or workbench/profiles.json. The installer stores
// the chosen list in ready.json (packRoots keys plus profileDirs for paths
// outside ~/.claude*) and the connector names read from each profile's settings.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AGY_PLUGIN_NAME, agyPlaceDir } from './pack-catalog.mjs';

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
export const ANTIGRAVITY_PROFILE = 'antigravity';
export const WORKBENCH_PROFILES_V2 = true;
export const PROFILES_FILE = 'workbench/profiles.json';
export const antigravityPackDir = home => path.join(agyPlaceDir(home), 'plugins', AGY_PLUGIN_NAME);
export const NOT_INSTALLED = 'Mono для Workbench на этой машине не установлен. Выполните полную установку Mono по references/install.md и откройте новый чат';

export function profileDir(home, name) {
  if (!validProfile(name)) throw new Error('Workbench: неверное имя профиля');
  return path.join(home, '.' + name);
}

// Resolve aliases of HOME or parent folders without accepting a symlink as the
// profile directory itself. Membership in ready.json is checked by sessionProfile.
export function sessionDirectory(home, config = process.env.CLAUDE_CONFIG_DIR) {
  const realHome = fs.realpathSync(home);
  const dir = path.resolve(config || path.join(realHome, '.claude'));
  if (!stat(dir)?.isDirectory()) throw new Error('Профиль Claude должен быть настоящей папкой, не ссылкой');
  const real = fs.realpathSync(dir);
  if (real === realHome || path.dirname(real) === real)
    throw new Error('Профиль Claude не может совпадать с домашней или корневой папкой');
  return real;
}

export const validProfile = name => typeof name === 'string' && /^claude(?:-[^/\0\r\n]+)?$/u.test(name);
const profileFolder = name => name.startsWith('.') && validProfile(name.slice(1));
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

// Deterministic collision-free name for a profile outside ~/.claude*.
// Depends only on the canonical path so adding or removing other profiles
// never renames existing ones or churns their fingerprints.
export function customProfileName(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || /[\0\r\n]/u.test(dir) || path.dirname(dir) === dir)
    throw new Error('Workbench: нужен абсолютный путь папки профиля');
  const base = path.basename(dir).replace(/^\.+/u, '').toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-').replace(/-+/gu, '-').replace(/^-|-$/gu, '').slice(0, 24) || 'custom';
  const hash = createHash('sha256').update(dir).digest('hex').slice(0, 12);
  return `claude-dir-${base}-${hash}`;
}

// A standard profile is ~/.claude or ~/.claude-<name> directly in HOME. It may
// not exist yet (the installer creates it), but an existing one must be a real
// directory, never a link to another place.
export function profileName(home, dir) {
  const base = path.basename(dir);
  if (path.dirname(dir) !== home || !profileFolder(base)) return null;
  const info = stat(dir);
  if (info && (!info.isDirectory() || fs.realpathSync(dir) !== dir)) return null;
  return base.slice(1);
}

// Resolve a standard ~/.claude* name, or a custom directory name when explicitly
// requested. Existing targets must be real directories, never symlinks.
export function resolveProfileName(home, dir, { allowCustom = false } = {}) {
  const realHome = fs.realpathSync(home);
  const standard = profileName(realHome, dir);
  if (standard) return standard;
  if (!allowCustom) return null;
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || /[\0\r\n]/u.test(dir) || path.resolve(dir) !== dir) return null;
  if (dir === realHome || path.dirname(dir) === dir) return null;
  if (dir === agyPlaceDir(realHome)) return null;
  const info = stat(dir);
  if (info) {
    if (!info.isDirectory() || fs.realpathSync(dir) !== dir) return null;
  } else if (profilePath(dir) !== dir) {
    return null;
  }
  return customProfileName(dir);
}

// Canonicalize existing ancestors only. A symlink at the leaf is still checked
// as a profile in its own right, never followed to another profile.
export function profilePath(value) {
  const dir = path.resolve(value);
  const parts = [path.basename(dir)];
  let cur = path.dirname(dir);
  while (!fs.existsSync(cur) && path.dirname(cur) !== cur) {
    parts.push(path.basename(cur));
    cur = path.dirname(cur);
  }
  const base = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
  return path.join(base, ...parts.reverse());
}

// Optional machine-level list of explicit Claude profile directories.
export function configuredProfiles(file) {
  const info = stat(file);
  if (!info) return [];
  if (!info.isFile() || info.nlink !== 1 || fs.realpathSync(file) !== file)
    throw new Error('Workbench: нужен обычный файл списка профилей, не ссылка: ' + file);
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error('Workbench: не читается список профилей ' + file); }
  if (!Array.isArray(data) || data.some(entry => typeof entry !== 'string' || !path.isAbsolute(entry) || /[\0\r\n]/u.test(entry)))
    throw new Error('Workbench: неверный список профилей в ' + file + ' (нужен массив абсолютных путей)');
  return data;
}

// ~/.claude, every ~/.claude-* with a plugin registry, plus explicitly
// requested directories anywhere on disk. Sorted by name so default comes first.
export function discoverProfiles(home, extra = [], exclude = []) {
  const realHome = fs.realpathSync(home);
  const found = fs.readdirSync(realHome).filter(name => profileFolder(name)).map(name => path.join(realHome, name))
    .filter(dir => fs.existsSync(path.join(dir, 'plugins/installed_plugins.json')));
  const skip = new Set(exclude.map(profilePath));
  const dirs = [...new Set([path.join(realHome, '.claude'), ...found, ...extra.map(profilePath)])]
    .filter(dir => !skip.has(dir));
  const profiles = [];
  const seen = new Map();
  for (const dir of dirs) {
    const name = resolveProfileName(realHome, dir, { allowCustom: true });
    if (!name) throw new Error('Workbench: профиль ' + dir + ' должен быть настоящей папкой, не ссылкой');
    if (seen.has(name)) throw new Error('Workbench: совпало имя профиля ' + name + ' для ' + seen.get(name) + ' и ' + dir);
    seen.set(name, dir);
    profiles.push({ name, dir });
  }
  return profiles.sort(byName);
}

export function readyProfiles(ready, home) {
  const realHome = home === '/' ? '/' : fs.realpathSync(home);
  const dirs = ready?.profileDirs;
  if (dirs !== undefined && (!dirs || typeof dirs !== 'object' || Array.isArray(dirs))) {
    throw new Error('Workbench: неверная карта папок профилей в ready.json');
  }
  const names = Object.keys(ready?.packRoots ?? {}).filter(name => name !== ANTIGRAVITY_PROFILE);
  if (dirs) {
    for (const key of Object.keys(dirs)) {
      if (!names.includes(key)) throw new Error('Workbench: лишний профиль в profileDirs: ' + key);
    }
  }
  const seenDirs = new Set();
  const profiles = names.map(name => {
    let dir;
    if (dirs && Object.hasOwn(dirs, name)) {
      dir = dirs[name];
      if (typeof dir !== 'string' || !path.isAbsolute(dir) || /[\0\r\n]/u.test(dir) ||
          path.resolve(dir) !== dir || path.dirname(dir) === dir ||
          (realHome !== '/' && (dir === realHome || dir === agyPlaceDir(realHome) ||
            (path.dirname(dir) === realHome && profileFolder(path.basename(dir))))) ||
          !validProfile(name) || customProfileName(dir) !== name) {
        throw new Error('Workbench: неверный путь профиля ' + name);
      }
    } else {
      dir = profileDir(realHome, name);
    }
    if (seenDirs.has(dir)) throw new Error('Workbench: повторяющаяся папка профиля ' + dir);
    seenDirs.add(dir);
    return { name, dir };
  });
  return profiles.sort(byName);
}

export function antigravityProfile(ready, home) {
  const dir = antigravityPackDir(fs.realpathSync(home));
  const info = stat(dir);
  if (!info?.isDirectory() || fs.realpathSync(dir) !== dir)
    throw new Error('нет установленного пакета Antigravity в ' + dir);
  if (!Object.hasOwn(ready?.packRoots ?? {}, ANTIGRAVITY_PROFILE))
    throw new Error('профиль Antigravity (' + dir + ') не подготовлен для Workbench. Выполните установку Mono с --antigravity');
  if (ready.packRoots[ANTIGRAVITY_PROFILE] !== dir)
    throw new Error('пакет Antigravity в ready.json не совпадает с ' + dir);
  return ANTIGRAVITY_PROFILE;
}

// A session belongs to the profile whose directory is its CLAUDE_CONFIG_DIR.
export function sessionProfile(ready, home, configDir) {
  const realHome = fs.realpathSync(home);
  const info = stat(configDir);
  if (!info?.isDirectory() || fs.realpathSync(configDir) !== configDir)
    throw new Error('профиль ' + configDir + ' должен быть настоящей папкой, не ссылкой');
  const match = readyProfiles(ready, realHome).find(profile => profile.dir === configDir);
  if (!match) {
    throw new Error('профиль ' + configDir + ' не подготовлен для Workbench. Выполните полную установку Mono с --profile ' +
      configDir + ' или добавьте его в workbench/profiles.json');
  }
  return match.name;
}

// A profile may link its agents folder to the real agents folder of another
// Claude profile (either ~/.claude* in HOME or another prepared Workbench
// profile). Return the physical folder of the definitions.
export function agentsDir(configDir, { home, allowedOwners = [] } = {}) {
  const dir = path.join(configDir, 'agents');
  const info = stat(dir);
  if (!info?.isSymbolicLink()) return dir;
  let real;
  try { real = fs.realpathSync(dir); }
  catch { throw new Error('Workbench: папка агентов ' + dir + ' может ссылаться только на папку agents другого профиля Claude'); }
  const owner = path.dirname(real);
  const realHome = home ? fs.realpathSync(home) : path.dirname(configDir);
  const allowed = profileName(realHome, owner) !== null || allowedOwners.includes(owner);
  if (path.basename(real) !== 'agents' || owner === configDir || !allowed ||
      !stat(owner)?.isDirectory() || fs.realpathSync(owner) !== owner ||
      stat(real)?.isSymbolicLink() || !stat(real)?.isDirectory())
    throw new Error('Workbench: папка агентов ' + dir + ' может ссылаться только на папку agents другого профиля Claude');
  return real;
}

// Connector server names as Claude Code builds tool names: mcp__<name>__<op>.
const toolName = name => name.replace(/[^\w-]/gu, '_');
const connectorTitles = { paper: 'Paper', figma: 'Figma', wonder: 'Wonder', exa: 'Exa' };
export const DEFAULT_CONNECTORS = Object.freeze(Object.fromEntries(Object.entries(connectorTitles)
  .map(([key, title]) => [key, toolName('claude.ai ' + title)])));

function settingsFile(home, configDir) {
  const realHome = fs.realpathSync(home);
  return configDir === profileDir(realHome, 'claude') ? path.join(realHome, '.claude.json') : path.join(configDir, '.claude.json');
}

function readJson(file, fallbackValue) {
  const info = stat(file);
  if (!info) return fallbackValue;
  if (!info.isFile()) throw new Error('Workbench: нужен обычный файл настроек, не ссылка: ' + file);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) ?? fallbackValue; }
  catch { throw new Error('Workbench: не читается ' + file + '. Закройте Claude в этом профиле на время установки и повторите'); }
}

// MCP servers of enabled user plugins appear as mcp__plugin_<plugin>_<server>__.
function pluginServers(configDir) {
  const enabled = readJson(path.join(configDir, 'settings.json'), {}).enabledPlugins ?? {};
  const registry = readJson(path.join(configDir, 'plugins/installed_plugins.json'), {}).plugins ?? {};
  const servers = [];
  for (const [id, on] of Object.entries(enabled)) {
    if (on !== true) continue;
    const row = (registry[id] ?? []).find(entry => entry.scope === 'user' && entry.installPath);
    if (!row || !stat(row.installPath)?.isDirectory()) continue;
    const manifest = readJson(path.join(row.installPath, '.claude-plugin/plugin.json'), {});
    const config = manifest.mcpServers ?? '.mcp.json';
    const plugin = id.split('@')[0];
    for (const source of Array.isArray(config) ? config : [config]) {
      const settings = typeof source === 'string' ? readJson(path.join(row.installPath, source), {}) : source;
      for (const name of Object.keys(settings?.mcpServers ?? settings ?? {}))
        servers.push({ name, tool: toolName('plugin_' + plugin + '_' + name) });
    }
  }
  return servers;
}

// Prefer a server the profile defines itself, then one from an enabled
// plugin, then a connected claude.ai connector, then the usual claude.ai name.
export function detectConnectors(home, configDir) {
  const settings = readJson(settingsFile(home, configDir), {});
  const local = Object.keys(settings.mcpServers ?? {});
  const plugins = pluginServers(configDir);
  const cloud = Array.isArray(settings.claudeAiMcpEverConnected) ? settings.claudeAiMcpEverConnected : [];
  const result = {};
  // Two servers of one kind leave the choice to the owner, not to us.
  const single = (rows, key) => {
    if (rows.length > 1) throw new Error('Workbench: в профиле ' + configDir + ' несколько серверов для ' + key + ': ' +
      rows.join(', ') + '. Оставьте один и повторите установку');
    return rows[0];
  };
  for (const [key, title] of Object.entries(connectorTitles)) {
    const own = single(local.filter(name => name.toLowerCase() === key), key);
    const bundled = single(plugins.filter(server => server.name.toLowerCase() === key).map(server => server.tool), key);
    if (own) result[key] = toolName(own);
    else if (bundled) result[key] = bundled;
    else {
      const connected = cloud.find(name => typeof name === 'string' && name.toLowerCase() === 'claude.ai ' + title.toLowerCase());
      result[key] = connected ? toolName(connected) : DEFAULT_CONNECTORS[key];
    }
  }
  return result;
}

// Claude profiles of this machine for Workbench. A profile is a ~/.claude*
// directory; its name is the directory name without the leading dot. The
// installer stores the chosen list in ready.json (packRoots keys) and the
// connector names it read from each profile's own settings.
import fs from 'node:fs';
import path from 'node:path';
import { AGY_PLUGIN_NAME, agyPlaceDir } from './pack-catalog.mjs';

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
export const ANTIGRAVITY_PROFILE = 'antigravity';
export const antigravityPackDir = home => path.join(agyPlaceDir(home), 'plugins', AGY_PLUGIN_NAME);
export const NOT_INSTALLED = 'Mono для Workbench на этой машине не установлен. Выполните полную установку Mono по references/install.md и откройте новый чат';

export function profileDir(home, name) {
  if (!validProfile(name)) throw new Error('Workbench: неверное имя профиля');
  return path.join(home, '.' + name);
}

// Resolve aliases of HOME without accepting a symlink as the profile itself.
export function sessionDirectory(home, config = process.env.CLAUDE_CONFIG_DIR) {
  const dir = path.resolve(config || path.join(home, '.claude'));
  if (!stat(dir)?.isDirectory()) throw new Error('Профиль Claude должен быть настоящей папкой ~/.claude или ~/.claude-<имя>');
  const real = fs.realpathSync(dir);
  if (!profileName(fs.realpathSync(home), real)) throw new Error('Профиль Claude должен быть в ~/.claude или ~/.claude-<имя>');
  return real;
}

export const validProfile = name => typeof name === 'string' && /^claude(?:-[^/\0\r\n]+)?$/u.test(name);
const profileFolder = name => name.startsWith('.') && validProfile(name.slice(1));
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

// A profile is ~/.claude or ~/.claude-<name> directly in HOME. It may not
// exist yet (the installer creates it), but an existing one must be a real
// directory, never a link to another place.
export function profileName(home, dir) {
  const base = path.basename(dir);
  if (path.dirname(dir) !== home || !profileFolder(base)) return null;
  const info = stat(dir);
  if (info && (!info.isDirectory() || fs.realpathSync(dir) !== dir)) return null;
  return base.slice(1);
}

// Canonicalize the parent only. A symlink at the leaf is still checked
// as a profile in its own right, never followed to another profile.
export function profilePath(value) {
  const dir = path.resolve(value), parent = path.dirname(dir);
  return fs.existsSync(parent) ? path.join(fs.realpathSync(parent), path.basename(dir)) : dir;
}

// ~/.claude, every ~/.claude-* with a plugin registry, plus explicitly
// requested ones. Sorted by name so the default profile comes first.
export function discoverProfiles(home, extra = [], exclude = []) {
  const found = fs.readdirSync(home).filter(name => profileFolder(name)).map(name => path.join(home, name))
    .filter(dir => fs.existsSync(path.join(dir, 'plugins/installed_plugins.json')));
  const skip = new Set(exclude.map(profilePath));
  const dirs = [...new Set([path.join(home, '.claude'), ...found, ...extra.map(profilePath)])]
    .filter(dir => !skip.has(dir));
  const profiles = [];
  for (const dir of dirs) {
    const name = profileName(home, dir);
    if (!name) throw new Error('Workbench: профиль ' + dir + ' должен быть папкой ~/.claude или ~/.claude-<имя>, не ссылкой');
    profiles.push({ name, dir });
  }
  return profiles.sort(byName);
}

export const readyProfiles = (ready, home) => Object.keys(ready?.packRoots ?? {})
  .filter(name => name !== ANTIGRAVITY_PROFILE)
  .map(name => ({ name, dir: profileDir(home, name) })).sort(byName);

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
  const name = profileName(home, configDir);
  if (!name || !stat(configDir)) throw new Error('профиль ' + configDir + ' должен быть папкой ~/.claude или ~/.claude-<имя>, не ссылкой');
  if (!Object.hasOwn(ready.packRoots ?? {}, name)) throw new Error('профиль ' + configDir + ' не подготовлен для Workbench. Выполните полную установку Mono, чтобы она нашла этот профиль, и откройте новый чат');
  return name;
}

// A profile may link its agents folder to the real agents folder of another
// profile in the same HOME. Return the physical folder of the definitions.
export function agentsDir(configDir) {
  const dir = path.join(configDir, 'agents');
  const info = stat(dir);
  if (!info?.isSymbolicLink()) return dir;
  const real = fs.realpathSync(dir);
  const owner = path.dirname(real), home = path.dirname(configDir);
  if (path.basename(real) !== 'agents' || owner === configDir || !profileName(home, owner) ||
      !stat(owner) || stat(real)?.isSymbolicLink() || !stat(real)?.isDirectory())
    throw new Error('Workbench: папка агентов ' + dir + ' может ссылаться только на папку agents другого профиля Claude');
  return real;
}

// Connector server names as Claude Code builds tool names: mcp__<name>__<op>.
const toolName = name => name.replace(/[^\w-]/gu, '_');
const connectorTitles = { paper: 'Paper', figma: 'Figma', wonder: 'Wonder', exa: 'Exa' };
export const DEFAULT_CONNECTORS = Object.freeze(Object.fromEntries(Object.entries(connectorTitles)
  .map(([key, title]) => [key, toolName('claude.ai ' + title)])));

function settingsFile(home, configDir) {
  return configDir === profileDir(home, 'claude') ? path.join(home, '.claude.json') : path.join(configDir, '.claude.json');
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

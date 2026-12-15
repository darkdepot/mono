// Claude profiles of this machine for Workbench. A profile is a ~/.claude*
// directory; its name is the directory name without the leading dot. The
// installer stores the chosen list in ready.json (packRoots keys) and the
// connector names it read from each profile's own settings.
import fs from 'node:fs';
import path from 'node:path';

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
export const NOT_INSTALLED = 'Mono для Workbench на этой машине не установлен. Выполните полную установку Mono по references/install.md и откройте новый чат';

export const profileDir = (home, name) => path.join(home, '.' + name);

// Accept only a real directory directly in HOME named .claude or .claude-*.
export function profileName(home, dir) {
  const base = path.basename(dir);
  if (path.dirname(dir) !== home || !/^\.claude(?:-[\w.-]+)?$/u.test(base)) return null;
  const info = stat(dir);
  if (!info?.isDirectory() || fs.realpathSync(dir) !== dir) return null;
  return base.slice(1);
}

// Profiles that carry a plugin registry, plus explicitly requested ones.
// Sorted so the default profile (claude) always comes first.
export function discoverProfiles(home, extra = [], exclude = []) {
  const found = fs.readdirSync(home).map(name => path.join(home, name))
    .filter(dir => profileName(home, dir) && stat(path.join(dir, 'plugins/installed_plugins.json')));
  const skip = new Set(exclude.map(dir => path.resolve(dir)));
  const dirs = [...new Set([...found, ...extra.map(dir => path.resolve(dir))])].filter(dir => !skip.has(dir));
  const profiles = [];
  for (const dir of dirs) {
    const name = profileName(home, dir);
    if (!name) throw new Error('Workbench: профиль ' + dir + ' должен быть папкой ~/.claude или ~/.claude-<имя> без ссылки');
    profiles.push({ name, dir });
  }
  return profiles.sort((a, b) => a.name.localeCompare(b.name));
}

export const readyProfiles = (ready, home) => Object.keys(ready?.packRoots ?? {}).sort()
  .map(name => ({ name, dir: profileDir(home, name) }));

// A session belongs to the profile whose directory is its CLAUDE_CONFIG_DIR.
export function sessionProfile(ready, home, configDir) {
  const match = readyProfiles(ready, home).find(p => p.dir === configDir);
  if (!match) throw new Error('профиль ' + configDir + ' не подготовлен для Workbench. Выполните полную установку Mono, чтобы она нашла этот профиль, и откройте новый чат');
  return match.name;
}

// Shared agents folders (a profile linking agents to another profile) are
// allowed. Return the physical folder where definitions live.
export function agentsDir(configDir) {
  const dir = path.join(configDir, 'agents');
  const info = stat(dir);
  if (!info?.isSymbolicLink()) return dir;
  const real = fs.realpathSync(dir);
  if (!stat(real)?.isDirectory()) throw new Error('Workbench: папка агентов ' + dir + ' ссылается не на папку');
  return real;
}

// Connector server names as Claude Code builds tool names: mcp__<name>__<op>.
const toolName = name => name.replace(/[^\w-]/gu, '_');
const connectorTitles = { paper: 'Paper', figma: 'Figma', wonder: 'Wonder', exa: 'Exa' };
const fallback = { paper: 'paper', figma: 'claude_ai_Figma', wonder: 'claude_ai_Wonder', exa: 'claude_ai_Exa' };

function settingsFile(home, configDir) {
  return configDir === profileDir(home, 'claude') ? path.join(home, '.claude.json') : path.join(configDir, '.claude.json');
}

// Prefer a server the profile defines itself, then a connected claude.ai
// connector, then the usual claude.ai name. Unknown settings keep defaults.
export function detectConnectors(home, configDir) {
  let settings = {};
  const file = settingsFile(home, configDir);
  if (stat(file)?.isFile()) {
    try { settings = JSON.parse(fs.readFileSync(file, 'utf8')) ?? {}; }
    catch { throw new Error('Workbench: не читается ' + file + '. Закройте Claude в этом профиле на время установки и повторите'); }
  }
  const local = Object.keys(settings.mcpServers ?? {});
  const cloud = new Set(Array.isArray(settings.claudeAiMcpEverConnected) ? settings.claudeAiMcpEverConnected : []);
  const result = {};
  for (const [key, title] of Object.entries(connectorTitles)) {
    const own = local.find(name => name.toLowerCase() === key);
    if (own) result[key] = toolName(own);
    else if (cloud.has('claude.ai ' + title)) result[key] = toolName('claude.ai ' + title);
    else result[key] = fallback[key];
  }
  return result;
}

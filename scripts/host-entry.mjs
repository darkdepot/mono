#!/usr/bin/env node
// Stable Claude Code (all profiles, user & project scopes) and Antigravity entrypoints
// for side-by-side Mono releases (MONO-1089 PR 3).
// Normal Mono updates switch ~/.mono/releases/current.json and verify locally
// with zero plugin overwrites and zero model `fresh` calls (`claude -p`, `agy -p`).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  atomicJson,
  durableDirectory,
  isMain,
  processTable,
  resolvedLocation,
  syncDir,
} from './runtime.mjs';
import { agyPlaceDir, agyTreeDigest, readAgyMetadata } from './pack-catalog.mjs';
import {
  AGY_CONVERSATION_ENV,
  BOUND_PACK_ENV,
  CLAUDE_CODE_SESSION_ENV,
  CLAUDE_SESSION_ENV,
  DEFAULT_BINDING_PRODUCT,
  HOST_ALIASES,
  HOST_ENTRY_SCHEMA,
  SKILL_NAME_ALIASES,
  agyLegacyPluginDir,
  bindingsRootDir,
  canonicalProfile,
  currentPointerPath,
  inspectClaudeProfileScopes,
  normalizeHostName,
  readCurrentReleasePointer,
  releasesRootDir,
  resolveClaudeProfileDir,
  resolveHostSkill,
  resolveHostTaskPack,
  resolvePackSkillPath,
} from './host-entry-core.mjs';
import { monoHomeSource } from './mono-home.mjs';

export {
  AGY_CONVERSATION_ENV,
  BOUND_PACK_ENV,
  CLAUDE_CODE_SESSION_ENV,
  CLAUDE_SESSION_ENV,
  DEFAULT_BINDING_PRODUCT,
  HOST_ALIASES,
  HOST_ENTRY_SCHEMA,
  SKILL_NAME_ALIASES,
  agyLegacyPluginDir,
  bindingsRootDir,
  currentPointerPath,
  inspectClaudeProfileScopes,
  normalizeHostName,
  readCurrentReleasePointer,
  releasesRootDir,
  resolveHostSkill,
  resolveHostTaskPack,
  resolvePackSkillPath,
};

export const HOST_ENTRY_VERSION = '1.3.1';
export const HOST_ENTRY_NAME = 'mono-entry';
export const HOST_ENTRY_SOURCE = 'darkdepot/mono';
export const LEGACY_ENTRY_RESOLVER_SHA256 = Object.freeze({
  codex: 'sha256:82a4442b6b31ac488b277d59fb8b3b42358ee94ccf3006611e483f959fa8c196',
  claude: 'sha256:91083c670590bb1d4a8ada08171605c33acf822cc28b5913647868d0dfdc75af',
  agy: 'sha256:ac3fcfe5e7b3f014f659e1d3e04b4b79d304b86544c5bdb0b3e7bd0ea5b6dd6f',
});

const CORE_MODULE_URL = new URL('./host-entry-core.mjs', import.meta.url);
const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const realOrResolved = dir => (stat(dir)?.isDirectory() ? fs.realpathSync(dir) : path.resolve(dir));
const sha256Text = value => `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
const serializedEntryContent = content => (typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);

export function entryFileDigests(files) {
  return Object.fromEntries(
    Object.entries(files).filter(([rel]) => rel !== 'entry.json').map(([rel, content]) => [rel, sha256Text(serializedEntryContent(content))])
  );
}

export function verifyOwnEntryDir(entryDir, meta, legacyExpected, { requireFiles = [], allowMissingResolver = false } = {}) {
  const dirStat = stat(entryDir);
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink() || !meta || typeof meta !== 'object') return false;
  let expectedFiles = null;
  if (meta.files && typeof meta.files === 'object' && !Array.isArray(meta.files)) {
    expectedFiles = meta.files;
  } else if (meta.entryVersion === '1.0.0' && typeof meta.resolverScript === 'string' && typeof meta.pointerPath === 'string') {
    expectedFiles = legacyExpected(meta);
  }
  if (!expectedFiles || !['SKILL.md', ...requireFiles].every(rel => Object.hasOwn(expectedFiles, rel))) return false;
  const allowed = new Set(['entry.json', ...Object.keys(expectedFiles)]);
  let entries;
  try { entries = fs.readdirSync(entryDir, { withFileTypes: true }); } catch { return false; }
  if (entries.some(e => !allowed.has(e.name) || e.isSymbolicLink() || !e.isFile())) return false;
  return Object.entries(expectedFiles).every(([rel, digest]) => {
    if (typeof digest !== 'string' || !SHA256_RE.test(digest)) return false;
    const full = path.join(entryDir, rel);
    const info = stat(full);
    if (!info) return allowMissingResolver && rel === 'resolve.mjs';
    return !info.isSymbolicLink() && info.isFile() && sha256Text(fs.readFileSync(full)) === digest;
  });
}

export const claudeEntryDir = profileDir => path.join(path.resolve(profileDir), 'skills/mono-entry');
export const claudeEntryResolverPath = profileDir => path.join(claudeEntryDir(profileDir), 'resolve.mjs');
export const agyEntryDir = home => path.join(agyPlaceDir(resolvedLocation(path.resolve(home))), 'plugins/mono-entry');
export const agyEntryResolverPath = home => path.join(agyEntryDir(home), 'resolve.mjs');

function readRegularJson(file) {
  const info = stat(file);
  if (!info || !info.isFile() || info.isSymbolicLink()) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function isOwnEntryMeta(meta, host = null) {
  if (!meta || typeof meta !== 'object') return false;
  if (meta.schema !== HOST_ENTRY_SCHEMA || meta.source !== HOST_ENTRY_SOURCE || meta.name !== HOST_ENTRY_NAME) return false;
  if (!host) return true;
  try { return normalizeHostName(meta.host) === normalizeHostName(host); } catch { return false; }
}

function entryTargetOk(entryDir, meta, host = null) {
  if (!isOwnEntryMeta(meta, host)) return false;
  if (!stat(path.join(entryDir, 'SKILL.md'))?.isFile()) return false;
  if (typeof meta.resolverScript !== 'string' || !path.isAbsolute(meta.resolverScript)) return false;
  return Boolean(stat(meta.resolverScript)?.isFile());
}

export function isAgyProcess(command) {
  const text = String(command ?? '');
  if (!text) return false;
  return /(?:^|[\s/])agy(?:\s|$)/.test(text) || /(?:^|\/)Antigravity\.app(?:\/|$)/.test(text);
}

export function discoverClaudeProfiles(home = os.homedir(), extraProfiles = [], env = process.env) {
  const resolvedHome = resolvedLocation(path.resolve(home));
  const dirs = new Set();
  if (stat(resolvedHome)?.isDirectory()) {
    for (const entry of fs.readdirSync(resolvedHome, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || !entry.name.startsWith('.claude')) continue;
      const dir = path.join(resolvedHome, entry.name);
      if (stat(path.join(dir, 'plugins/installed_plugins.json'))?.isFile() || stat(path.join(dir, 'settings.json'))?.isFile()) {
        dirs.add(realOrResolved(dir));
      }
    }
  }
  if (typeof env?.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()) {
    const envDir = realOrResolved(env.CLAUDE_CONFIG_DIR.trim());
    if (stat(envDir)?.isDirectory()) dirs.add(envDir);
  }
  for (const extra of extraProfiles) {
    if (typeof extra === 'string' && extra.trim()) dirs.add(realOrResolved(extra));
  }
  return [...dirs].sort();
}

// Generate the standalone <entryDir>/resolve.mjs directly from the shared host-entry-core.mjs
// module (zero duplicated resolver code, zero drift, zero worktree references).
export function renderStandaloneHostResolver(defaultHost) {
  const coreSource = fs.readFileSync(CORE_MODULE_URL, 'utf8')
    .replace("import { monoHome } from './mono-home.mjs';", () => monoHomeSource);
  return [
    '#!/usr/bin/env node',
    `// Generated from scripts/host-entry-core.mjs for ${defaultHost} stable entrypoint.`,
    coreSource.trimEnd(),
    '',
    'try {',
    `  runHostResolveCli(process.argv.slice(2), ${JSON.stringify(defaultHost)});`,
    '} catch (err) {',
    '  console.log(JSON.stringify({ code: 1, ok: false, reason: err.message }));',
    '  process.exitCode = 1;',
    '}',
    '',
  ].join('\n');
}

function renderEntrySkill({ host, resolverScript, pointerFile, entryVersion = HOST_ENTRY_VERSION }) {
  const canonicalHost = normalizeHostName(host);
  const sessionNote = canonicalHost === 'claude-code'
    ? (entryVersion === '1.0.0'
      ? '; falls back to `CLAUDE_SESSION_ID` when `--session-id` is omitted, and prefers the project-scoped install matching `cwd` when `current.json` is absent'
      : '; falls back to `CLAUDE_SESSION_ID` or `CLAUDE_CODE_SESSION_ID` when `--session-id` is omitted, and prefers the project-scoped install matching `cwd` when `current.json` is absent')
    : '; falls back to `ANTIGRAVITY_CONVERSATION_ID` when `--session-id` is omitted';
  return [
    '---',
    'name: mono-entry',
    `description: Stable Mono entrypoint for ${host}; resolves active release from current.json or task binding without overwriting plugins.`,
    '---',
    '',
    `# Mono Stable Entrypoint (${host})`,
    '',
    `Source: \`${HOST_ENTRY_SOURCE}\`. Entrypoint version: \`${entryVersion}\` (independent of bundle \`VERSION\`).`,
    '',
    '1. If `MONO_BOUND_PACK_ROOT` is set, stay on that bound pack root for the entire task.',
    `2. Otherwise resolve the active release via \`node "${resolverScript}" resolve --host ${host} [--session-id <id>] [--skill <name>]\` (reads \`${pointerFile}\`${sessionNote}).`,
    '3. Keep the resolved absolute `packRoot` for all subagents, helpers, and resumed turns of this task.',
    '',
  ].join('\n');
}

export function isVerifiedHostEntryDir(entryDir, host, { allowMissingResolver = false } = {}) {
  const meta = readRegularJson(path.join(entryDir, 'entry.json'));
  if (!isOwnEntryMeta(meta, host)) return false;
  const shortHost = normalizeHostName(host) === 'claude-code' ? 'claude' : 'agy';
  return verifyOwnEntryDir(entryDir, meta, m => ({
    'SKILL.md': sha256Text(renderEntrySkill({ host: shortHost, resolverScript: m.resolverScript, pointerFile: m.pointerPath, entryVersion: '1.0.0' })),
    ...(shortHost === 'agy' ? { 'plugin.json': sha256Text(serializedEntryContent({ name: HOST_ENTRY_NAME, version: '1.0.0', description: 'Stable Mono entrypoint for Antigravity', skills: ['./'] })) } : {}),
    ...(path.resolve(m.resolverScript) === path.resolve(path.join(entryDir, 'resolve.mjs')) || stat(path.join(entryDir, 'resolve.mjs'))
      ? { 'resolve.mjs': LEGACY_ENTRY_RESOLVER_SHA256[shortHost] } : {}),
  }), { requireFiles: shortHost === 'agy' ? ['plugin.json'] : [], allowMissingResolver });
}

export function atomicInstallEntryDir(entryDir, files, { ownExisting }) {
  durableDirectory(path.dirname(entryDir));
  const staging = path.join(path.dirname(entryDir), `.mono-entry-stage-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  let backupDir = null;
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(staging, rel);
      durableDirectory(path.dirname(full));
      if (typeof content === 'string') {
        const mode = rel.endsWith('.mjs') ? 0o755 : 0o644;
        fs.writeFileSync(full, content, { mode });
      } else {
        atomicJson(full, content);
      }
    }
    if (stat(entryDir)) {
      const stamp = new Date().toISOString().replace(/[-:.]/g, '');
      const movedAside = ownExisting
        ? `${entryDir}.prev-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
        : `${entryDir}.backup-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
      fs.renameSync(entryDir, movedAside);
      try {
        fs.renameSync(staging, entryDir);
        if (ownExisting) {
          fs.rmSync(movedAside, { recursive: true, force: true });
        } else {
          // Unknown user directory: preserve at timestamped backup path, never delete!
          backupDir = movedAside;
        }
      } catch (err) {
        if (!stat(entryDir) && stat(movedAside)) fs.renameSync(movedAside, entryDir);
        throw err;
      }
    } else {
      fs.renameSync(staging, entryDir);
    }
    syncDir(path.dirname(entryDir));
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  return { backupDir };
}

// Connect a Claude profile (~/.claude, ~/.claude-second, or custom) without touching
// settings.json, known_marketplaces.json, installed_plugins.json, or any user/project scope cache!
export function installClaudeStableEntry({
  home = os.homedir(),
  profileDir = null,
  env = process.env,
  updateEntrypoint = false,
  resolverScript = null,
} = {}) {
  const resolvedHome = resolvedLocation(path.resolve(home));
  const dir = canonicalProfile(resolveClaudeProfileDir({ home, profileDir, env }));
  const scopesBefore = inspectClaudeProfileScopes(dir);
  const entryDir = claudeEntryDir(dir);
  const existingStat = stat(entryDir);
  const existing = existingStat?.isDirectory() ? readRegularJson(path.join(entryDir, 'entry.json')) : null;
  const ownExisting = isVerifiedHostEntryDir(entryDir, 'claude', { allowMissingResolver: true });

  if (!updateEntrypoint && ownExisting && existing.entryVersion === HOST_ENTRY_VERSION && entryTargetOk(entryDir, existing, 'claude')) {
    return {
      code: 0, ok: true, host: 'claude', profileDir: dir, outcome: 'unchanged',
      entryDir, entryVersion: existing.entryVersion, resolverScript: existing.resolverScript, scopes: scopesBefore,
    };
  }
  const pointerPath = currentPointerPath(resolvedHome);
  const installedResolver = resolverScript ? path.resolve(resolverScript) : claudeEntryResolverPath(dir);
  const writtenFiles = {
    ...(!resolverScript ? { 'resolve.mjs': renderStandaloneHostResolver('claude') } : {}),
    'SKILL.md': renderEntrySkill({ host: 'claude', resolverScript: installedResolver, pointerFile: pointerPath }),
  };
  const meta = {
    schema: HOST_ENTRY_SCHEMA, host: 'claude', name: HOST_ENTRY_NAME, source: HOST_ENTRY_SOURCE,
    entryVersion: HOST_ENTRY_VERSION, pointerPath, resolverScript: installedResolver,
    files: entryFileDigests(writtenFiles),
    installedAt: new Date().toISOString(),
  };
  const files = { ...writtenFiles, 'entry.json': meta };
  const { backupDir } = atomicInstallEntryDir(entryDir, files, { ownExisting });
  return {
    code: 0, ok: true, host: 'claude', profileDir: dir, outcome: ownExisting ? 'updated' : 'installed',
    entryDir, entryVersion: HOST_ENTRY_VERSION, pointerPath, resolverScript: meta.resolverScript,
    ...(backupDir ? { backupDir } : {}),
    scopes: inspectClaudeProfileScopes(dir),
  };
}

// Connect Antigravity (~/.gemini/config/plugins/mono-entry) without overwriting live plugin dirs
// and NEVER invoking real `agy` under a temporary HOME.
export function installAgyStableEntry({
  home = os.homedir(),
  updateEntrypoint = false,
  resolverScript = null,
  processes = processTable,
  agyAdapter = null,
} = {}) {
  const resolvedHome = resolvedLocation(path.resolve(home));
  const entryDir = agyEntryDir(resolvedHome);
  const legacyDir = agyLegacyPluginDir(resolvedHome);
  const legacyMeta = stat(legacyDir)?.isDirectory() ? readAgyMetadata(legacyDir) : { ok: false };
  const existingStat = stat(entryDir);
  const existing = existingStat?.isDirectory() ? readRegularJson(path.join(entryDir, 'entry.json')) : null;
  const ownExisting = isVerifiedHostEntryDir(entryDir, 'agy', { allowMissingResolver: true });

  if (!updateEntrypoint && ownExisting && existing.entryVersion === HOST_ENTRY_VERSION && entryTargetOk(entryDir, existing, 'agy')) {
    return {
      code: 0, ok: true, host: 'agy', outcome: 'unchanged', entryDir, entryVersion: existing.entryVersion,
      resolverScript: existing.resolverScript,
      previousTag: existing.previousTag ?? (legacyMeta.ok ? legacyMeta.data.tag : null),
    };
  }

  // Never overwrite an in-use Antigravity entrypoint while agy / Antigravity.app is running!
  if (updateEntrypoint) {
    let running = false;
    try {
      const rows = processes();
      running = Array.isArray(rows) && rows.some(r => r && !r.state?.startsWith('Z') && isAgyProcess(r.command));
    } catch { running = true; }
    if (running) {
      return {
        code: 0, ok: true, host: 'agy', outcome: 'deferred', entryDir, entryVersion: ownExisting ? existing.entryVersion : null,
        previousTag: (ownExisting ? existing.previousTag : null) ?? (legacyMeta.ok ? legacyMeta.data.tag : null),
        reason: 'Antigravity запущен; обновление точки входа отложено без перезаписи используемого каталога',
      };
    }
    // Hard policy: NEVER run real `agy` CLI with a temporary HOME! Automated tests must inject `agyAdapter`.
    const realUserHome = resolvedLocation(path.resolve(os.homedir()));
    if (!agyAdapter && resolvedHome !== realUserHome) {
      throw new Error('запрещено запускать настоящий agy с временным HOME; передайте имитатор agyAdapter в тестах');
    }
  }

  const pointerPath = currentPointerPath(resolvedHome);
  const previousTag = (ownExisting ? existing.previousTag : null) ?? (legacyMeta.ok ? legacyMeta.data.tag : null);
  const installedResolver = resolverScript ? path.resolve(resolverScript) : agyEntryResolverPath(resolvedHome);
  const writtenFiles = {
    ...(!resolverScript ? { 'resolve.mjs': renderStandaloneHostResolver('agy') } : {}),
    'SKILL.md': renderEntrySkill({ host: 'agy', resolverScript: installedResolver, pointerFile: pointerPath }),
    'plugin.json': { name: HOST_ENTRY_NAME, version: HOST_ENTRY_VERSION, description: 'Stable Mono entrypoint for Antigravity', skills: ['./'] },
  };
  const meta = {
    schema: HOST_ENTRY_SCHEMA, host: 'agy', name: HOST_ENTRY_NAME, source: HOST_ENTRY_SOURCE,
    entryVersion: HOST_ENTRY_VERSION, pointerPath, resolverScript: installedResolver,
    files: entryFileDigests(writtenFiles),
    previousTag, installedAt: new Date().toISOString(),
  };
  const files = { ...writtenFiles, 'entry.json': meta };
  let backupDir = null;
  if (typeof agyAdapter === 'function') {
    if (stat(entryDir) && !ownExisting) {
      const stamp = new Date().toISOString().replace(/[-:.]/g, '');
      backupDir = `${entryDir}.backup-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
      fs.renameSync(entryDir, backupDir);
    }
    const adapterRes = agyAdapter({ action: ownExisting ? 'update' : 'install', entryDir, meta, files, previousTag });
    if (adapterRes?.ok === false) {
      if (backupDir && !stat(entryDir) && stat(backupDir)) fs.renameSync(backupDir, entryDir);
      throw new Error(adapterRes.reason ?? 'ошибка адаптера agy');
    }
  } else {
    ({ backupDir } = atomicInstallEntryDir(entryDir, files, { ownExisting }));
  }
  const entryDigest = stat(entryDir)?.isDirectory() ? agyTreeDigest(entryDir) : null;
  return {
    code: 0, ok: true, host: 'agy', outcome: ownExisting ? 'updated' : 'installed',
    entryDir, entryVersion: HOST_ENTRY_VERSION, pointerPath, resolverScript: meta.resolverScript,
    previousTag, digest: entryDigest,
    ...(backupDir ? { backupDir } : {}),
  };
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmptyString = value => typeof value === 'string' && value.trim().length > 0;
const isAgyHostValue = value => {
  if (!nonEmptyString(value)) return false;
  try { return normalizeHostName(value) === 'antigravity'; } catch { return false; }
};

// Classify ~/.gemini/config/plugins/mono-entry into absent, foreign (readable non-Mono metadata),
// own (valid Mono metadata), or corrupted (unreadable/incomplete metadata or non-directory).
export function agyEntryState(home = os.homedir()) {
  const resolvedHome = resolvedLocation(path.resolve(home));
  const entryDir = agyEntryDir(resolvedHome);
  const dirStat = stat(entryDir);
  if (!dirStat) return 'absent';
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return 'corrupted';

  const entryFile = path.join(entryDir, 'entry.json');
  if (stat(entryFile)) {
    const meta = readRegularJson(entryFile);
    if (!isPlainObject(meta)) return 'corrupted';
    if (isOwnEntryMeta(meta, 'agy')) return 'own';
    const hasForeignSource = nonEmptyString(meta.source) && meta.source !== HOST_ENTRY_SOURCE;
    const hasForeignName = nonEmptyString(meta.name) && meta.name !== HOST_ENTRY_NAME;
    const hasForeignHost = nonEmptyString(meta.host) && !isAgyHostValue(meta.host);
    if (hasForeignSource || (meta.source !== HOST_ENTRY_SOURCE && (hasForeignName || hasForeignHost))) {
      return 'foreign';
    }
    return 'corrupted';
  }

  const pluginFile = path.join(entryDir, 'plugin.json');
  if (stat(pluginFile)) {
    const plugin = readRegularJson(pluginFile);
    if (!isPlainObject(plugin)) return 'corrupted';
    const looksOwn = plugin.name === HOST_ENTRY_NAME &&
      plugin.description === 'Stable Mono entrypoint for Antigravity';
    if (looksOwn) return 'corrupted';
    if (nonEmptyString(plugin.name) || nonEmptyString(plugin.source)) return 'foreign';
  }
  return 'corrupted';
}

export function hasAgyEntryInstalled(home = os.homedir()) {
  return agyEntryState(home) === 'own';
}

function agyEntryPresentForMono(home = os.homedir()) {
  const state = agyEntryState(home);
  return state === 'own' || state === 'corrupted';
}

export function shouldIncludeAgy({ home = os.homedir(), agy = false, noAgy = false, host = null } = {}) {
  if (noAgy) return false;
  const targetHost = host ? normalizeHostName(host) : null;
  if (targetHost === 'claude-code') return Boolean(agy);
  return Boolean(agy || targetHost === 'antigravity' || agyEntryPresentForMono(home));
}

// Local verification for normal side-by-side updates: zero plugin rewrites, zero model `fresh` calls.
export function verifySideBySideHosts({ home = os.homedir(), profiles = [], includeAgy = undefined, env = process.env } = {}) {
  const resolvedHome = resolvedLocation(path.resolve(home));
  const pointer = readCurrentReleasePointer(resolvedHome);
  if (!pointer.found || !pointer.valid) {
    return { code: 1, ok: false, reason: pointer.reason ?? 'указатель current.json отсутствует', pointer: null, claude: [], agy: null };
  }
  const checkAgy = includeAgy ?? agyEntryPresentForMono(resolvedHome);
  const claudeDirs = discoverClaudeProfiles(resolvedHome, profiles, env);
  const claude = claudeDirs.map(dir => {
    const entryDir = claudeEntryDir(dir);
    const meta = readRegularJson(path.join(entryDir, 'entry.json'));
    const entryOk = entryTargetOk(entryDir, meta, 'claude');
    return {
      profileDir: dir,
      entryInstalled: entryOk,
      entryVersion: entryOk ? meta.entryVersion : null,
      resolverScript: entryOk ? meta.resolverScript : null,
      activeVersion: pointer.pointer.version,
      packRoot: pointer.pointer.packRoot,
      scopes: inspectClaudeProfileScopes(dir),
      freshModelCallRequired: false,
    };
  });
  let agy = null;
  if (checkAgy) {
    const entryDir = agyEntryDir(resolvedHome);
    const meta = readRegularJson(path.join(entryDir, 'entry.json'));
    const entryOk = entryTargetOk(entryDir, meta, 'agy');
    agy = {
      entryDir,
      entryInstalled: entryOk,
      entryVersion: entryOk ? meta.entryVersion : null,
      resolverScript: entryOk ? meta.resolverScript : null,
      previousTag: entryOk ? (meta.previousTag ?? null) : null,
      activeVersion: pointer.pointer.version,
      packRoot: pointer.pointer.packRoot,
      freshModelCallRequired: false,
    };
  }
  const allReady = claude.every(p => p.entryInstalled) && (!checkAgy || Boolean(agy?.entryInstalled));
  return {
    code: allReady ? 0 : 1,
    ok: allReady,
    pointer: pointer.pointer,
    claude,
    ...(agy ? { agy } : {}),
    pluginRewritesPerformed: 0,
    freshModelCallsPerformed: 0,
  };
}

if (isMain(import.meta.url)) {
  try {
    const [cmd, ...rest] = process.argv.slice(2);
    if (!cmd || cmd === '--help' || cmd === '-h' || rest.includes('--help') || rest.includes('-h')) {
      console.log('host-entry.mjs <install|resolve|verify> [--home DIR] [--host claude|claude-code|agy|antigravity] [--profile DIR] [--product NAME] [--session-id ID] [--project-path DIR] [--cwd DIR] [--skill NAME] [--update-entrypoint] [--agy] [--no-agy] [--no-bind]');
    } else {
      const { values: o } = parseArgs({
        args: rest, strict: true,
        options: {
          home: { type: 'string' }, host: { type: 'string' }, profile: { type: 'string', multiple: true },
          product: { type: 'string' }, 'session-id': { type: 'string' }, 'project-path': { type: 'string' },
          cwd: { type: 'string' }, skill: { type: 'string' }, 'update-entrypoint': { type: 'boolean', default: false },
          agy: { type: 'boolean', default: false }, 'no-agy': { type: 'boolean', default: false }, 'no-bind': { type: 'boolean', default: false },
        },
      });
      const home = o.home ?? os.homedir();
      let res;
      if (cmd === 'install') {
        const targetHost = o.host ? normalizeHostName(o.host) : null;
        const includeAgy = shouldIncludeAgy({ home, agy: o.agy, noAgy: o['no-agy'], host: o.host });
        if (targetHost === 'antigravity') {
          res = includeAgy
            ? installAgyStableEntry({ home, updateEntrypoint: o['update-entrypoint'] })
            : { code: 0, ok: true };
        } else {
          const profiles = discoverClaudeProfiles(home, o.profile ?? []);
          res = {
            code: 0, ok: true,
            claude: profiles.map(profileDir => installClaudeStableEntry({ home, profileDir, updateEntrypoint: o['update-entrypoint'] })),
            ...(includeAgy ? { agy: installAgyStableEntry({ home, updateEntrypoint: o['update-entrypoint'] }) } : {}),
          };
        }
      } else if (cmd === 'resolve') {
        const input = {
          host: o.host ?? 'claude', home, profile: o.profile?.[0] ?? null, product: o.product ?? null,
          sessionId: o['session-id'] ?? null, projectPath: o['project-path'] ?? null, cwd: o.cwd ?? process.cwd(),
          ...(o['no-bind'] ? { bind: false } : {}),
        };
        res = o.skill ? resolveHostSkill({ ...input, skill: o.skill }) : resolveHostTaskPack(input);
      } else if (cmd === 'verify') {
        const includeAgy = shouldIncludeAgy({ home, agy: o.agy, noAgy: o['no-agy'], host: o.host });
        res = verifySideBySideHosts({ home, profiles: o.profile ?? [], includeAgy });
      } else {
        throw new Error(`unknown command: ${cmd}`);
      }
      console.log(JSON.stringify({ code: 0, ...res }));
      if (res?.code) process.exitCode = res.code;
    }
  } catch (err) {
    console.log(JSON.stringify({ code: 1, ok: false, reason: err.message }));
    process.exitCode = 1;
  }
}

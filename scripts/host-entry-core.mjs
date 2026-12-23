// Shared zero-external-dependency core for Claude Code and Antigravity stable entrypoints.
// Imported directly by scripts/host-entry.mjs and scripts/pack-releases.mjs, and bundled verbatim
// into each installed <entryDir>/resolve.mjs so standalone resolvers can never drift.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

export const HOST_ENTRY_SCHEMA = 1;
export const BOUND_PACK_ENV = 'MONO_BOUND_PACK_ROOT';
export const CLAUDE_SESSION_ENV = 'CLAUDE_SESSION_ID';
export const AGY_CONVERSATION_ENV = 'ANTIGRAVITY_CONVERSATION_ID';
export const DEFAULT_BINDING_PRODUCT = 'default';

export const HOST_ALIASES = Object.freeze({
  claude: 'claude-code',
  'claude-code': 'claude-code',
  agy: 'antigravity',
  antigravity: 'antigravity',
  codex: 'codex',
});

const LEGACY_SHORT_HOST = Object.freeze({
  'claude-code': 'claude',
  antigravity: 'agy',
});

export const SKILL_NAME_ALIASES = Object.freeze({
  deliver: ['delivery'],
  delivery: ['deliver'],
  implement: ['implementation'],
  implementation: ['implement'],
  orchestrate: ['orchestrator'],
  orchestrator: ['orchestrate'],
  check: ['review'],
  'code-review': ['review'],
  preflight: ['delivery', 'deliver'],
});

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const isSafeRel = rel => typeof rel === 'string' && rel.length > 0 && !path.isAbsolute(rel) && !rel.split(/[\\/]/).includes('..');

export function resolvePackSkillPath(packRoot, skill) {
  if (!isSafeRel(skill) || /[\\/]/.test(skill)) throw new Error(`неверное имя навыка: ${skill}`);
  const rootDir = path.resolve(packRoot);
  const direct = path.join(rootDir, 'skills', skill, 'SKILL.md');
  if (stat(direct)?.isFile()) return { skillPath: direct, resolvedSkill: skill };
  for (const alias of SKILL_NAME_ALIASES[skill] ?? []) {
    const candidate = path.join(rootDir, 'skills', alias, 'SKILL.md');
    if (stat(candidate)?.isFile()) return { skillPath: candidate, resolvedSkill: alias };
  }
  return { skillPath: null, resolvedSkill: null };
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function rebindMissingSkillPathsInText(text, packRoot) {
  if (typeof text !== 'string' || !text || typeof packRoot !== 'string' || !packRoot.trim()) {
    return { text: String(text ?? ''), rebound: [] };
  }
  const normalizedPack = path.resolve(packRoot);
  const prefixes = new Set([normalizedPack]);
  try {
    if (stat(normalizedPack)?.isDirectory()) prefixes.add(fs.realpathSync(normalizedPack));
  } catch { /* ignore */ }
  const ordered = [...prefixes].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(${ordered.map(escapeRegExp).join('|')})/skills/([^/\\\\\\s\`'"<>)]+)/SKILL\\.md`, 'g');
  const rebound = [];
  const seen = new Set();
  const updated = text.replace(pattern, (full, prefix, skill) => {
    if (stat(full)?.isFile()) return full;
    let resolved;
    try { resolved = resolvePackSkillPath(normalizedPack, skill); } catch { return full; }
    if (!resolved.skillPath || !resolved.resolvedSkill) return full;
    const replacement = `${prefix}/skills/${resolved.resolvedSkill}/SKILL.md`;
    const key = `${full}\0${replacement}`;
    if (!seen.has(key)) {
      seen.add(key);
      rebound.push({ from: full, to: replacement, skill, resolvedSkill: resolved.resolvedSkill });
    }
    return replacement;
  });
  return { text: updated, rebound };
}

export function normalizeHostName(host) {
  if (typeof host !== 'string' || !host.trim() || /[\0\r\n]/u.test(host)) {
    throw new Error('для привязки версии требуется поле host');
  }
  const clean = host.trim();
  return HOST_ALIASES[clean.toLowerCase()] ?? clean;
}

function assertSupportedEntryHost(host) {
  let canonicalHost;
  try { canonicalHost = normalizeHostName(host); } catch { canonicalHost = null; }
  if (!['claude-code', 'antigravity'].includes(canonicalHost)) {
    throw new Error(`неизвестный хост: ${host}`);
  }
  return canonicalHost;
}

export function resolvedLocation(file) {
  if (!path.isAbsolute(file ?? '')) throw new Error('absolute path required');
  if (fs.existsSync(file)) return fs.realpathSync(file);
  const parent = path.dirname(file);
  return parent === file ? file : path.join(resolvedLocation(parent), path.basename(file));
}

export function canonicalProfile(value) {
  const text = String(value ?? '').trim();
  if (!text) return text;
  return path.isAbsolute(text) ? resolvedLocation(path.resolve(text)) : text;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const digestValue = value => crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');

export function sharedBindingKey({ host, profile, product, sessionId }) {
  const fields = { host, profile, product, sessionId };
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/u.test(value)) {
      throw new Error(`для привязки версии требуется поле ${name}`);
    }
  }
  const normalized = {
    host: normalizeHostName(host),
    profile: canonicalProfile(profile),
    product: product.trim(),
    sessionId: sessionId.trim(),
  };
  return { normalized, hash: digestValue(normalized) };
}

export function sharedBindingFilePath(releasesRoot, keyObj) {
  return path.join(resolvedLocation(path.resolve(releasesRoot)), 'bindings', `${sharedBindingKey(keyObj).hash}.json`);
}

function readRegularJson(file) {
  const info = stat(file);
  if (!info || !info.isFile() || info.isSymbolicLink()) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function readVersionFile(packRoot) {
  const file = path.join(packRoot, 'VERSION');
  if (!stat(file)?.isFile()) return null;
  const text = fs.readFileSync(file, 'utf8').trim();
  return text || null;
}

function durableDirectory(dir) {
  if (fs.existsSync(dir)) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function syncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* best effort on platforms without dir fsync */ }
}

export const releasesRootDir = (home = os.homedir()) => path.join(resolvedLocation(path.resolve(home)), '.mono-agent-workflow/releases');
export const currentPointerPath = (home = os.homedir()) => path.join(releasesRootDir(home), 'current.json');
export const bindingsRootDir = (home = os.homedir()) => path.join(releasesRootDir(home), 'bindings');
export const agyConfigDir = (home = os.homedir()) => path.resolve(path.join(resolvedLocation(path.resolve(home)), '.gemini/config'));
export const agyLegacyPluginDir = (home = os.homedir()) => path.join(agyConfigDir(home), 'plugins/mono');

export function resolveClaudeProfileDir({ home = os.homedir(), profileDir = null, env = process.env } = {}) {
  const envDir = typeof env?.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim() ? env.CLAUDE_CONFIG_DIR.trim() : null;
  if (profileDir) return path.resolve(profileDir);
  if (envDir) return path.resolve(envDir);
  return path.join(path.resolve(home), '.claude');
}

export function effectiveSessionId(host, sessionId, env = process.env) {
  if (typeof sessionId === 'string' && sessionId.trim()) return sessionId.trim();
  const canonicalHost = assertSupportedEntryHost(host);
  if (canonicalHost === 'claude-code' && typeof env?.[CLAUDE_SESSION_ENV] === 'string' && env[CLAUDE_SESSION_ENV].trim()) {
    return env[CLAUDE_SESSION_ENV].trim();
  }
  if (canonicalHost === 'antigravity' && typeof env?.[AGY_CONVERSATION_ENV] === 'string' && env[AGY_CONVERSATION_ENV].trim()) {
    return env[AGY_CONVERSATION_ENV].trim();
  }
  return null;
}

function effectiveProduct(product) {
  return typeof product === 'string' && product.trim() ? product.trim() : DEFAULT_BINDING_PRODUCT;
}

// Read-only inspection of user and project scopes in a Claude profile (never mutates installed_plugins.json).
export function inspectClaudeProfileScopes(profileDir) {
  const dir = canonicalProfile(path.resolve(profileDir));
  const reg = readRegularJson(path.join(dir, 'plugins/installed_plugins.json'));
  const rows = Array.isArray(reg?.plugins?.['mono@mono-marketplace']) ? reg.plugins['mono@mono-marketplace'] : [];
  const userScopes = rows.filter(r => !r?.projectPath).map(r => ({
    scope: r.scope ?? 'user', version: r.version ?? null, gitCommitSha: r.gitCommitSha ?? null, installPath: r.installPath ?? null,
  }));
  const projectScopes = rows.filter(r => Boolean(r?.projectPath)).map(r => ({
    scope: r.scope ?? 'project', projectPath: r.projectPath, version: r.version ?? null, gitCommitSha: r.gitCommitSha ?? null, installPath: r.installPath ?? null,
  }));
  return { profileDir: dir, userScopes, projectScopes, totalScopes: rows.length };
}

export function readCurrentReleasePointer(home = os.homedir()) {
  const file = currentPointerPath(home);
  if (!stat(file)) return { found: false, valid: false, pointer: null, reason: null };
  const pointer = readRegularJson(file);
  if (!pointer || typeof pointer.packRoot !== 'string' || !path.isAbsolute(pointer.packRoot)) {
    return { found: true, valid: false, pointer: null, reason: 'повреждён current.json или отсутствует packRoot' };
  }
  const packRoot = path.resolve(pointer.packRoot);
  if (!stat(packRoot)?.isDirectory()) return { found: true, valid: false, pointer, reason: `каталог активного релиза отсутствует: ${packRoot}` };
  const actualVersion = readVersionFile(packRoot);
  if (!actualVersion || (pointer.version && actualVersion !== pointer.version)) {
    return { found: true, valid: false, pointer, reason: `VERSION в ${packRoot} (${actualVersion}) не совпадает с указателем (${pointer.version})` };
  }
  return { found: true, valid: true, pointer: { ...pointer, packRoot, version: actualVersion }, reason: null };
}

export function hostLookupAliases(host) {
  const canonical = normalizeHostName(host);
  const raw = String(host).trim();
  const out = [canonical];
  const legacyShort = LEGACY_SHORT_HOST[canonical];
  if (legacyShort && !out.includes(legacyShort)) out.push(legacyShort);
  if (raw && !out.includes(raw)) out.push(raw);
  return out;
}

export function profileLookupVariants(profile, rawProfile = null) {
  const out = [];
  const add = value => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  for (const input of [profile, rawProfile]) {
    if (typeof input !== 'string' || !input.trim()) continue;
    const trimmed = input.trim();
    const canon = canonicalProfile(trimmed);
    add(canon);
    if (path.isAbsolute(trimmed)) {
      const abs = path.resolve(trimmed);
      add(abs);
      try {
        const parentReal = resolvedLocation(path.dirname(abs));
        add(path.join(parentReal, path.basename(abs)));
      } catch { /* ignore */ }
    }
    add(trimmed);
    if (canon.startsWith('/private/')) {
      const unprefixed = canon.slice('/private'.length);
      if (unprefixed === '/tmp' || unprefixed.startsWith('/tmp/') || unprefixed === '/var' || unprefixed.startsWith('/var/')) {
        try {
          if (resolvedLocation(unprefixed) === canon) add(unprefixed);
        } catch { /* ignore */ }
      }
    }
  }
  return out;
}

export function bindingLookupCandidates(releasesRoot, { host, profile, rawProfile = null, product, sessionId }) {
  const prod = effectiveProduct(product);
  const canonical = sharedBindingKey({ host, profile, product: prod, sessionId });
  const bindingsDir = path.join(resolvedLocation(path.resolve(releasesRoot)), 'bindings');
  const candidates = [];
  const seen = new Set();
  const push = keyObj => {
    const file = path.join(bindingsDir, `${digestValue(keyObj)}.json`);
    if (!seen.has(file)) {
      seen.add(file);
      candidates.push({ key: keyObj, file, isCanonical: candidates.length === 0 });
    }
  };
  push(canonical.normalized);
  const hosts = hostLookupAliases(host);
  const profiles = profileLookupVariants(profile, rawProfile);
  const sid = sessionId.trim();
  for (const h of hosts) {
    for (const p of profiles) {
      push({ host: h, profile: p, product: prod, sessionId: sid });
    }
  }
  return candidates;
}

export function findExistingBinding(releasesRoot, keyObj) {
  const candidates = bindingLookupCandidates(releasesRoot, keyObj);
  for (const candidate of candidates) {
    const record = readRegularJson(candidate.file);
    if (record && path.isAbsolute(record.packRoot ?? '')) {
      return {
        file: candidate.file,
        key: candidate.key,
        canonicalFile: candidates[0].file,
        canonicalKey: candidates[0].key,
        isCanonical: candidate.isCanonical,
        record,
      };
    }
  }
  return null;
}

function bindingCandidates(home, { host, profile, rawProfile = null, product, sessionId }) {
  assertSupportedEntryHost(host);
  return bindingLookupCandidates(releasesRootDir(home), { host, profile, rawProfile, product, sessionId });
}

function readExistingBinding(home, { host, profile, rawProfile = null, product, sessionId }) {
  assertSupportedEntryHost(host);
  return findExistingBinding(releasesRootDir(home), { host, profile, rawProfile, product, sessionId });
}

function bindFirstWriter(home, { host, profile, product, sessionId, packRoot, version, commit = null, source = 'current', legacy = false, scope = null }) {
  const { key, file } = bindingCandidates(home, { host, profile: canonicalProfile(profile), product, sessionId })[0];
  durableDirectory(path.dirname(file));
  const payload = {
    schema: HOST_ENTRY_SCHEMA,
    key,
    host: key.host,
    profile: key.profile,
    product: key.product,
    sessionId: key.sessionId,
    packRoot: path.resolve(packRoot),
    version,
    tag: `v${version}`,
    commit,
    source,
    legacy: Boolean(legacy),
    ...(scope ? { scope } : {}),
    boundAt: new Date().toISOString(),
  };
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  try {
    fs.linkSync(tmp, file);
    syncDir(path.dirname(file));
    return { created: true, file, record: readRegularJson(file) ?? payload };
  } catch (err) {
    if (err.code === 'EEXIST') {
      const existing = readRegularJson(file);
      if (!existing) throw new Error(`существующая привязка не читается: ${file}`);
      return { created: false, file, record: existing };
    }
    throw err;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function resultFromBinding(bound, { defaultSource, host, profile, inherited, sessionId }) {
  const rec = bound.record;
  if (!rec || typeof rec.packRoot !== 'string' || !path.isAbsolute(rec.packRoot) || !stat(rec.packRoot)?.isDirectory()) {
    throw new Error(`каталог привязанной версии задачи недоступен: ${rec?.packRoot ?? '?'}`);
  }
  const version = readVersionFile(rec.packRoot) ?? rec.version;
  if (!version) throw new Error(`в привязанном каталоге Mono отсутствует VERSION: ${rec.packRoot}`);
  return {
    ok: true,
    host,
    canonicalHost: assertSupportedEntryHost(host),
    profile,
    packRoot: rec.packRoot,
    version,
    commit: rec.commit ?? null,
    ...(rec.scope ? { scope: rec.scope } : {}),
    source: bound.created ? defaultSource : 'session-binding',
    inherited: bound.created ? inherited : true,
    sessionId,
    bindingFile: bound.file,
  };
}

function matchClaudeProjectScope(projectScopes, lookupPath) {
  if (!lookupPath || !projectScopes.length) return null;
  const target = canonicalProfile(path.resolve(lookupPath));
  const matches = [];
  for (const row of projectScopes) {
    if (!row?.projectPath || !path.isAbsolute(row.projectPath)) continue;
    const projRoot = canonicalProfile(path.resolve(row.projectPath));
    if (target === projRoot || target.startsWith(projRoot + path.sep)) {
      matches.push({ row, length: projRoot.length });
    }
  }
  if (!matches.length) return null;
  matches.sort((a, b) => b.length - a.length);
  return matches[0].row;
}

export function resolveHostTaskPack({
  host,
  home = os.homedir(),
  profile = null,
  product = null,
  sessionId = null,
  projectPath = null,
  cwd = process.cwd(),
  env = process.env,
  bind = true,
} = {}) {
  const canonicalHost = assertSupportedEntryHost(host);
  const resolvedHome = resolvedLocation(path.resolve(home));
  const rawProfile = profile
    ? (path.isAbsolute(profile) ? path.resolve(profile) : profile.trim())
    : (canonicalHost === 'claude-code' ? resolveClaudeProfileDir({ home, profileDir: null, env }) : path.join(path.resolve(home), '.gemini/config'));
  const resolvedProfile = canonicalProfile(rawProfile);
  const resolvedSessionId = effectiveSessionId(canonicalHost, sessionId, env);

  const mirrorLegacyBinding = existing => {
    if (!bind || !existing || existing.isCanonical) return existing;
    try {
      const rec = existing.record;
      const ver = readVersionFile(rec.packRoot) ?? rec.version;
      if (ver) {
        bindFirstWriter(resolvedHome, {
          host: canonicalHost, profile: resolvedProfile, product, sessionId: resolvedSessionId,
          packRoot: rec.packRoot, version: ver, commit: rec.commit ?? null,
          source: rec.source ?? 'session-binding', legacy: Boolean(rec.legacy), scope: rec.scope ?? null,
        });
      }
    } catch { /* best-effort canonical mirror; existing binding still governs */ }
    return existing;
  };

  // 1. Inherited task binding via MONO_BOUND_PACK_ROOT (persisted when sessionId is present; always returns winning first-writer binding).
  const envBound = typeof env?.[BOUND_PACK_ENV] === 'string' && env[BOUND_PACK_ENV].trim() ? path.resolve(env[BOUND_PACK_ENV].trim()) : null;
  if (envBound) {
    if (!stat(envBound)?.isDirectory()) throw new Error(`привязанный каталог Mono отсутствует: ${envBound}`);
    const version = readVersionFile(envBound);
    if (!version) throw new Error(`в привязанном каталоге Mono отсутствует VERSION: ${envBound}`);
    if (bind && resolvedSessionId) {
      const existing = readExistingBinding(resolvedHome, { host, profile: resolvedProfile, rawProfile, product, sessionId: resolvedSessionId });
      if (existing) {
        mirrorLegacyBinding(existing);
        return resultFromBinding({ created: false, ...existing }, {
          defaultSource: 'env-binding', host, profile: resolvedProfile, inherited: true, sessionId: resolvedSessionId,
        });
      }
      const bound = bindFirstWriter(resolvedHome, {
        host: canonicalHost, profile: resolvedProfile, product, sessionId: resolvedSessionId,
        packRoot: envBound, version, source: 'env-binding',
      });
      return resultFromBinding(bound, {
        defaultSource: 'env-binding', host, profile: resolvedProfile, inherited: true, sessionId: resolvedSessionId,
      });
    }
    return {
      ok: true, host, canonicalHost, profile: resolvedProfile, packRoot: envBound, version, commit: null,
      source: 'env-binding', inherited: true, sessionId: resolvedSessionId,
    };
  }

  // 2. Existing persisted session binding (canonical or any legacy host-alias/profile-path variant)
  //    keeps running tasks pinned across current.json updates & rollbacks.
  if (resolvedSessionId) {
    const existing = readExistingBinding(resolvedHome, { host, profile: resolvedProfile, rawProfile, product, sessionId: resolvedSessionId });
    if (existing) {
      mirrorLegacyBinding(existing);
      return resultFromBinding({ created: false, ...existing }, {
        defaultSource: 'session-binding', host, profile: resolvedProfile, inherited: true, sessionId: resolvedSessionId,
      });
    }
  }

  // 3. Active side-by-side pointer (~/.mono-agent-workflow/releases/current.json) for new tasks.
  const current = readCurrentReleasePointer(resolvedHome);
  if (current.found) {
    if (!current.valid) throw new Error(current.reason);
    const { packRoot, version, commit = null } = current.pointer;
    if (bind && resolvedSessionId) {
      const bound = bindFirstWriter(resolvedHome, {
        host: canonicalHost, profile: resolvedProfile, product, sessionId: resolvedSessionId,
        packRoot, version, commit, source: 'current', legacy: false,
      });
      return resultFromBinding(bound, {
        defaultSource: 'current', host, profile: resolvedProfile, inherited: false, sessionId: resolvedSessionId,
      });
    }
    return {
      ok: true, host, canonicalHost, profile: resolvedProfile, packRoot, version, commit,
      source: 'current', inherited: false, sessionId: resolvedSessionId,
    };
  }

  // 4. Legacy fallback when current.json is absent:
  //    Claude prefers the project-scoped install matching projectPath or cwd (deepest match), then user scope.
  if (canonicalHost === 'claude-code') {
    const scopes = inspectClaudeProfileScopes(resolvedProfile);
    const validInstall = r => Boolean(r?.installPath && stat(r.installPath)?.isDirectory());
    const validProjectScopes = scopes.projectScopes.filter(validInstall);
    const validUserScopes = scopes.userScopes.filter(validInstall);
    const lookupDir = projectPath || cwd || null;
    const matchProj = matchClaudeProjectScope(validProjectScopes, lookupDir);
    const chosen = matchProj ?? validUserScopes[0] ?? validProjectScopes[0] ?? null;
    if (chosen) {
      const version = readVersionFile(chosen.installPath) ?? chosen.version;
      if (bind && resolvedSessionId) {
        const bound = bindFirstWriter(resolvedHome, {
          host: canonicalHost, profile: resolvedProfile, product, sessionId: resolvedSessionId,
          packRoot: chosen.installPath, version, commit: chosen.gitCommitSha ?? null,
          source: 'legacy-plugin', legacy: true, scope: chosen.scope,
        });
        return resultFromBinding(bound, {
          defaultSource: 'legacy-plugin', host, profile: resolvedProfile, inherited: false, sessionId: resolvedSessionId,
        });
      }
      return {
        ok: true, host, canonicalHost, profile: resolvedProfile, packRoot: chosen.installPath, version,
        commit: chosen.gitCommitSha ?? null, scope: chosen.scope, source: 'legacy-plugin',
        inherited: false, sessionId: resolvedSessionId,
      };
    }
  } else {
    const legacyDir = agyLegacyPluginDir(resolvedHome);
    if (stat(legacyDir)?.isDirectory()) {
      const version = readVersionFile(legacyDir);
      if (version) {
        if (bind && resolvedSessionId) {
          const bound = bindFirstWriter(resolvedHome, {
            host: canonicalHost, profile: resolvedProfile, product, sessionId: resolvedSessionId,
            packRoot: legacyDir, version, source: 'legacy-plugin', legacy: true,
          });
          return resultFromBinding(bound, {
            defaultSource: 'legacy-plugin', host, profile: resolvedProfile, inherited: false, sessionId: resolvedSessionId,
          });
        }
        return {
          ok: true, host, canonicalHost, profile: resolvedProfile, packRoot: legacyDir, version, commit: null,
          source: 'legacy-plugin', inherited: false, sessionId: resolvedSessionId,
        };
      }
    }
  }
  throw new Error(`активный релиз Mono для ${host} не найден`);
}

export function resolveHostSkill({ skill, ...rest } = {}) {
  if (!isSafeRel(skill) || /[\\/]/.test(skill)) throw new Error(`неверное имя навыка: ${skill}`);
  const resolved = resolveHostTaskPack(rest);
  const { skillPath, resolvedSkill } = resolvePackSkillPath(resolved.packRoot, skill);
  if (!skillPath) throw new Error(`навык mono:${skill} отсутствует в ${resolved.packRoot}`);
  return { ...resolved, skill, skillPath, ...(resolvedSkill !== skill ? { resolvedSkill } : {}) };
}

export function runHostResolveCli(argv = process.argv.slice(2), defaultHost = 'claude') {
  const rest = argv[0] === 'resolve' ? argv.slice(1) : argv;
  const { values: o } = parseArgs({
    args: rest,
    strict: true,
    options: {
      home: { type: 'string' }, host: { type: 'string' }, profile: { type: 'string' },
      product: { type: 'string' }, 'session-id': { type: 'string' }, 'project-path': { type: 'string' },
      cwd: { type: 'string' }, skill: { type: 'string' }, 'no-bind': { type: 'boolean', default: false },
    },
  });
  const input = {
    host: o.host ?? defaultHost,
    home: o.home ?? os.homedir(),
    profile: o.profile ?? null,
    product: o.product ?? null,
    sessionId: o['session-id'] ?? null,
    projectPath: o['project-path'] ?? null,
    cwd: o.cwd ?? process.cwd(),
    ...(o['no-bind'] ? { bind: false } : {}),
  };
  const res = o.skill ? resolveHostSkill({ ...input, skill: o.skill }) : resolveHostTaskPack(input);
  console.log(JSON.stringify({ code: 0, ...res }));
  return res;
}

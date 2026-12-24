#!/usr/bin/env node
// Stable Codex & ChatGPT entrypoint for side-by-side Mono releases (MONO-1089 PR 2).
// Decouples Mono bundle releases (switched via ~/.mono-agent-workflow/releases/current.json)
// from Codex plugin/marketplace cache mutations so ChatGPT never needs a restart and running
// tasks stay readable on their bound release while new tasks read the active pointer.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  BOUND_PACK_ENV,
  atomicJson,
  durableDirectory,
  isMain,
  processTable,
  readJson,
  resolvedLocation,
  syncDir,
} from './runtime.mjs';
import { bindingFilePath, bindingKey } from './pack-releases.mjs';
import { SKILL_NAME_ALIASES, resolvePackSkillPath } from './host-entry-core.mjs';
import {
  LEGACY_ENTRY_RESOLVER_SHA256,
  atomicInstallEntryDir,
  entryFileDigests,
  verifyOwnEntryDir,
} from './host-entry.mjs';
import { codexRef, isChatGptOrCodexProcess } from './pack-catalog.mjs';
import { compareSemver } from './pack-release.mjs';

export { BOUND_PACK_ENV, SKILL_NAME_ALIASES, isChatGptOrCodexProcess, resolvePackSkillPath };

export const CODEX_ENTRY_SCHEMA = 1;
export const CODEX_ENTRY_VERSION = '1.2.0';
export const CODEX_ENTRY_NAME = 'mono-entry';
export const CODEX_ENTRY_SOURCE = 'darkdepot/mono';
export const CODEX_SURFACES = Object.freeze(['cli', 'desktop', 'linear']);
export const CODEX_THREAD_ENV = 'CODEX_THREAD_ID';
export const DEFAULT_BINDING_PRODUCT = 'default';
const LEGACY_ENTRY_DESCRIPTION = 'Stable Mono entrypoint for Codex and ChatGPT; resolves active release from current.json or task binding without restarting the app.';
const ENTRY_DESCRIPTION = '"Mono for Codex and ChatGPT: opens the active release for idea, research, discovery, design, tech-evaluation, handoff, issue, initiative, implementation, delivery, review, ship, qa, deploy and orchestrator."';
const NO_RELEASE_REASON = 'активный релиз Mono не найден: нет ~/.mono-agent-workflow/releases/current.json. Установите Mono заново из копии репозитория: node scripts/pack-releases.mjs publish --repo "$PWD" --tag "v$(cat VERSION)"';

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const realOrResolved = dir => (stat(dir)?.isDirectory() ? fs.realpathSync(dir) : path.resolve(dir));
const isSafeRel = rel => typeof rel === 'string' && rel.length > 0 && !path.isAbsolute(rel) && !rel.split(/[\\/]/).includes('..');

export const releasesRootDir = (home = os.homedir()) => path.join(resolvedLocation(path.resolve(home)), '.mono-agent-workflow/releases');
export const currentPointerPath = (home = os.homedir()) => path.join(releasesRootDir(home), 'current.json');
export const bindingsRootDir = (home = os.homedir()) => path.join(releasesRootDir(home), 'bindings');
export const codexEntryDir = codexHome => path.join(path.resolve(codexHome), 'skills/mono-entry');
export const codexEntryMetaPath = codexHome => path.join(codexEntryDir(codexHome), 'entry.json');
export const codexEntryResolverPath = codexHome => path.join(codexEntryDir(codexHome), 'resolve.mjs');

function resolveCodexHomeDir({ home, codexHome, env }) {
  const envCodex = typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim() ? env.CODEX_HOME.trim() : null;
  if (codexHome) return resolvedLocation(path.resolve(codexHome));
  if (envCodex) return resolvedLocation(path.resolve(envCodex));
  return resolvedLocation(path.join(path.resolve(home), '.codex'));
}

function rawCodexHomeDir({ home, codexHome, env }) {
  const envCodex = typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim() ? env.CODEX_HOME.trim() : null;
  if (codexHome) return path.resolve(codexHome);
  if (envCodex) return path.resolve(envCodex);
  return path.join(path.resolve(home), '.codex');
}

function canonicalProfile(value) {
  const text = String(value ?? '').trim();
  if (!text) return text;
  return path.isAbsolute(text) ? resolvedLocation(path.resolve(text)) : text;
}

function effectiveSessionId(sessionId, env) {
  if (typeof sessionId === 'string' && sessionId.trim()) return sessionId.trim();
  if (typeof env?.[CODEX_THREAD_ENV] === 'string' && env[CODEX_THREAD_ENV].trim()) return env[CODEX_THREAD_ENV].trim();
  return null;
}

function effectiveProduct(product) {
  return typeof product === 'string' && product.trim() ? product.trim() : DEFAULT_BINDING_PRODUCT;
}

function readVersionFile(packRoot) {
  const verFile = path.join(packRoot, 'VERSION');
  if (!stat(verFile)?.isFile()) return null;
  const text = fs.readFileSync(verFile, 'utf8').trim();
  return text || null;
}

function toSemverTag(value) {
  const text = String(value ?? '').trim();
  return text.startsWith('v') ? text : `v${text}`;
}

function compareVersionsSemver(left, right) {
  const cmp = compareSemver(toSemverTag(left), toSemverTag(right));
  if (cmp !== null) return cmp;
  const leftValid = compareSemver(toSemverTag(left), toSemverTag(left)) !== null;
  const rightValid = compareSemver(toSemverTag(right), toSemverTag(right)) !== null;
  if (leftValid !== rightValid) return leftValid ? 1 : -1;
  return String(left).localeCompare(String(right));
}

function isOwnEntryMeta(meta) {
  return Boolean(
    meta &&
    typeof meta === 'object' &&
    meta.schema === CODEX_ENTRY_SCHEMA &&
    meta.source === CODEX_ENTRY_SOURCE &&
    meta.name === CODEX_ENTRY_NAME
  );
}

function readEntryMeta(entryDir) {
  const metaFile = path.join(entryDir, 'entry.json');
  const info = stat(metaFile);
  if (!info?.isFile()) return null;
  try { return readJson(metaFile); } catch { return null; }
}

function parseCodexHomeFromCommand(command) {
  const text = String(command ?? '');
  const eqEnv = /(?:^|\s)CODEX_HOME=(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(text);
  if (eqEnv) return eqEnv[1] || eqEnv[2] || eqEnv[3];
  const flag = /(?:^|\s)--codex-home(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(text);
  if (flag) return flag[1] || flag[2] || flag[3];
  return null;
}

function readOsProcessEnv(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'linux') {
      const vars = {};
      for (const entry of fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
        const idx = entry.indexOf('=');
        if (idx > 0) vars[entry.slice(0, idx)] = entry.slice(idx + 1);
      }
      return vars;
    }
    if (process.platform === 'darwin') {
      const out = execFileSync('ps', ['eww', '-p', String(pid), '-o', 'command='], {
        encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const vars = {};
      for (const key of ['CODEX_HOME', 'HOME']) {
        const m = new RegExp(`(?:^|\\s)${key}=(.*?)(?=\\s+[A-Za-z_][A-Za-z0-9_]*=|\\s*$)`).exec(out);
        if (m && m[1]) vars[key] = m[1];
      }
      return Object.keys(vars).length ? vars : null;
    }
  } catch { /* process exited or unreadable */ }
  return null;
}

function isCodexHomeRunning({ resolvedHome, resolvedCodex, processes = processTable, readProcessEnv = null }) {
  const targetReal = realOrResolved(resolvedCodex);
  const usingRealTable = processes === processTable;
  const envReader = readProcessEnv ?? (usingRealTable ? readOsProcessEnv : null);
  const fallbackHome = usingRealTable ? os.homedir() : resolvedHome;
  const rows = processes();
  if (!Array.isArray(rows)) return false;
  for (const row of rows) {
    if (!row || row.state?.startsWith('Z') || !isChatGptOrCodexProcess(row.command)) continue;
    let procCodex = null;
    if (typeof row.codexHome === 'string' && row.codexHome.trim()) {
      procCodex = row.codexHome.trim();
    } else if (typeof row.env?.CODEX_HOME === 'string' && row.env.CODEX_HOME.trim()) {
      procCodex = row.env.CODEX_HOME.trim();
    } else if (typeof row.env?.HOME === 'string' && row.env.HOME.trim()) {
      procCodex = path.join(row.env.HOME.trim(), '.codex');
    } else {
      procCodex = parseCodexHomeFromCommand(row.command);
    }
    if (!procCodex && envReader) {
      const envVars = envReader(row.pid);
      if (envVars?.CODEX_HOME) procCodex = envVars.CODEX_HOME;
      else if (envVars?.HOME) procCodex = path.join(envVars.HOME, '.codex');
    }
    if (!procCodex) procCodex = path.join(fallbackHome, '.codex');
    if (realOrResolved(procCodex) === targetReal) return true;
  }
  return false;
}

export function readCurrentReleasePointer(home = os.homedir()) {
  const file = currentPointerPath(home);
  const info = stat(file);
  if (!info) return { found: false, valid: false, pointer: null, reason: null };
  if (!info.isFile()) return { found: true, valid: false, pointer: null, reason: 'current.json не является обычным файлом' };
  let pointer;
  try { pointer = readJson(file); }
  catch (err) { return { found: true, valid: false, pointer: null, reason: `повреждён current.json: ${err.message}` }; }
  if (!pointer || typeof pointer.packRoot !== 'string' || !path.isAbsolute(pointer.packRoot)) {
    return { found: true, valid: false, pointer: null, reason: 'current.json не содержит абсолютный packRoot' };
  }
  const packRoot = path.resolve(pointer.packRoot);
  if (!stat(packRoot)?.isDirectory()) {
    return { found: true, valid: false, pointer, reason: `каталог активного релиза отсутствует: ${packRoot}` };
  }
  const actualVersion = readVersionFile(packRoot);
  if (!actualVersion || (pointer.version && actualVersion !== pointer.version)) {
    return { found: true, valid: false, pointer, reason: `VERSION в ${packRoot} (${actualVersion}) не совпадает с указателем (${pointer.version})` };
  }
  return { found: true, valid: true, pointer: { ...pointer, packRoot, version: actualVersion }, reason: null };
}

export function inspectLegacyCodexCache(codexHome) {
  const place = path.resolve(codexHome);
  let ref = null;
  try { ref = codexRef({ place }); } catch { ref = null; }
  const cacheRoot = path.join(place, 'plugins/cache/mono-marketplace/mono');
  const versions = [];
  if (stat(cacheRoot)?.isDirectory()) {
    for (const entry of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(cacheRoot, entry.name);
      const version = readVersionFile(dir) ?? entry.name;
      versions.push({ version, packRoot: dir });
    }
    versions.sort((a, b) => compareVersionsSemver(a.version, b.version));
  }
  const refVer = typeof ref === 'string' && ref.startsWith('v') ? ref.slice(1) : ref;
  const active = (refVer && versions.find(v => v.version === refVer)) ?? versions.at(-1) ?? null;
  return { place, ref, versions, active };
}

function bindingCandidates(home, { profile, rawProfile = null, product, sessionId }) {
  const releasesRoot = releasesRootDir(home);
  const prod = effectiveProduct(product);
  const canon = canonicalProfile(profile);
  const profiles = [canon];
  const raw = typeof rawProfile === 'string' && rawProfile.trim() ? rawProfile.trim() : null;
  if (raw && raw !== canon) profiles.push(raw);
  return profiles.map(p => {
    const keyObj = { host: 'codex', profile: p, product: prod, sessionId };
    return {
      key: bindingKey(keyObj).normalized,
      file: bindingFilePath(releasesRoot, keyObj),
    };
  });
}

function readExistingBinding(home, { profile, rawProfile = null, product, sessionId }) {
  for (const candidate of bindingCandidates(home, { profile, rawProfile, product, sessionId })) {
    if (stat(candidate.file)?.isFile()) {
      return { file: candidate.file, record: readJson(candidate.file) };
    }
  }
  return null;
}

function bindFirstWriter(home, { surface, profile, product, sessionId, packRoot, version, commit = null, source = 'current', legacy = false }) {
  const { key, file } = bindingCandidates(home, { profile: canonicalProfile(profile), product, sessionId })[0];
  durableDirectory(path.dirname(file));
  const payload = {
    schema: CODEX_ENTRY_SCHEMA,
    key,
    host: 'codex',
    surface,
    profile: key.profile,
    product: key.product,
    sessionId: key.sessionId,
    packRoot: path.resolve(packRoot),
    version,
    tag: `v${version}`,
    commit,
    source,
    legacy: Boolean(legacy),
    boundAt: new Date().toISOString(),
  };
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  try {
    fs.linkSync(tmp, file);
    syncDir(path.dirname(file));
    return { created: true, file, record: payload };
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    return { created: false, file, record: readJson(file) };
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function resultFromBinding(bound, { defaultSource, surface, inherited, codexHome, sessionId }) {
  const rec = bound.record;
  if (!rec || typeof rec.packRoot !== 'string' || !path.isAbsolute(rec.packRoot) || !stat(rec.packRoot)?.isDirectory()) {
    throw new Error(`каталог привязанной версии задачи недоступен: ${rec?.packRoot ?? '?'}`);
  }
  const version = readVersionFile(rec.packRoot) ?? rec.version;
  if (!version) throw new Error(`в привязанном каталоге Mono отсутствует VERSION: ${rec.packRoot}`);
  return {
    ok: true,
    packRoot: rec.packRoot,
    version,
    commit: rec.commit ?? null,
    source: bound.created ? defaultSource : 'session-binding',
    surface,
    inherited: bound.created ? inherited : true,
    codexHome,
    sessionId,
    bindingFile: bound.file,
  };
}

// The release a parent task passed on through MONO_BOUND_PACK_ROOT; null when the variable is not set.
export function inheritedPack(env = process.env) {
  const value = env?.[BOUND_PACK_ENV];
  if (typeof value !== 'string' || !value.trim()) return null;
  const packRoot = path.resolve(value.trim());
  if (!stat(packRoot)?.isDirectory()) throw new Error(`привязанный каталог Mono отсутствует: ${packRoot}`);
  const version = readVersionFile(packRoot);
  if (!version) throw new Error(`в привязанном каталоге Mono отсутствует VERSION: ${packRoot}`);
  return { packRoot, version };
}

export function resolveCodexTaskPack({
  home = os.homedir(),
  codexHome = null,
  profile = null,
  surface = 'cli',
  sessionId = null,
  product = null,
  env = process.env,
  bind = true,
} = {}) {
  if (!CODEX_SURFACES.includes(surface)) throw new Error(`неизвестная поверхность Codex: ${surface}`);
  const resolvedHome = resolvedLocation(path.resolve(home));
  const rawCodex = rawCodexHomeDir({ home, codexHome, env });
  const resolvedCodex = resolvedLocation(rawCodex);
  const rawBindingProfile = typeof profile === 'string' && profile.trim() ? profile.trim() : rawCodex;
  const bindingProfile = canonicalProfile(rawBindingProfile);
  const resolvedSessionId = effectiveSessionId(sessionId, env);

  // 1. Inherited task binding via MONO_BOUND_PACK_ROOT (Linear workers, subagents, resumed helpers).
  // Persist the inherited binding when a session/thread id is present, and always return the first writer's winning binding.
  const envBound = inheritedPack(env);
  if (envBound) {
    const { packRoot, version } = envBound;
    if (bind && resolvedSessionId) {
      const existing = readExistingBinding(resolvedHome, { profile: bindingProfile, rawProfile: rawBindingProfile, product, sessionId: resolvedSessionId });
      if (existing) {
        return resultFromBinding({ created: false, ...existing }, {
          defaultSource: 'env-binding', surface, inherited: true, codexHome: resolvedCodex, sessionId: resolvedSessionId,
        });
      }
      const bound = bindFirstWriter(resolvedHome, {
        surface, profile: bindingProfile, product, sessionId: resolvedSessionId,
        packRoot, version, source: 'env-binding',
      });
      return resultFromBinding(bound, {
        defaultSource: 'env-binding', surface, inherited: true, codexHome: resolvedCodex, sessionId: resolvedSessionId,
      });
    }
    return {
      ok: true, packRoot, version, commit: null, source: 'env-binding',
      surface, inherited: true, codexHome: resolvedCodex, sessionId: resolvedSessionId,
    };
  }

  // 2. Existing persisted session binding keeps running tasks pinned across current.json switches/rollbacks.
  if (resolvedSessionId) {
    const existing = readExistingBinding(resolvedHome, { profile: bindingProfile, rawProfile: rawBindingProfile, product, sessionId: resolvedSessionId });
    if (existing) {
      return resultFromBinding({ created: false, ...existing }, {
        defaultSource: 'session-binding', surface, inherited: true, codexHome: resolvedCodex, sessionId: resolvedSessionId,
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
        surface, profile: bindingProfile, product, sessionId: resolvedSessionId,
        packRoot, version, commit, source: 'current', legacy: false,
      });
      return resultFromBinding(bound, {
        defaultSource: 'current', surface, inherited: false, codexHome: resolvedCodex, sessionId: resolvedSessionId,
      });
    }
    return {
      ok: true, packRoot, version, commit, source: 'current',
      surface, inherited: false, codexHome: resolvedCodex, sessionId: resolvedSessionId,
    };
  }

  // 4. Legacy fallback when side-by-side store is not initialized yet: read existing Codex cache without modifying it.
  const legacy = inspectLegacyCodexCache(resolvedCodex);
  if (legacy.active) {
    const { packRoot, version } = legacy.active;
    if (bind && resolvedSessionId) {
      const bound = bindFirstWriter(resolvedHome, {
        surface, profile: bindingProfile, product, sessionId: resolvedSessionId,
        packRoot, version, commit: null, source: 'legacy-cache', legacy: true,
      });
      return resultFromBinding(bound, {
        defaultSource: 'legacy-cache', surface, inherited: false, codexHome: resolvedCodex, sessionId: resolvedSessionId,
      });
    }
    return {
      ok: true, packRoot, version, commit: null, source: 'legacy-cache',
      surface, inherited: false, codexHome: resolvedCodex, sessionId: resolvedSessionId,
    };
  }
  throw new Error(NO_RELEASE_REASON);
}

export function resolveCodexSkill({ skill, ...rest } = {}) {
  if (!isSafeRel(skill) || /[\\/]/.test(skill)) throw new Error(`неверное имя навыка: ${skill}`);
  const resolved = resolveCodexTaskPack(rest);
  const { skillPath, resolvedSkill } = resolvePackSkillPath(resolved.packRoot, skill);
  if (!skillPath) throw new Error(`навык mono:${skill} отсутствует в ${resolved.packRoot}`);
  return { ...resolved, skill, skillPath, ...(resolvedSkill !== skill ? { resolvedSkill } : {}) };
}

// Self-contained standalone resolver copied into <codexHome>/skills/mono-entry/resolve.mjs so installed
// skills NEVER depend on a temporary worktree or checkout path.
function renderStandaloneResolverScript() {
  return `#!/usr/bin/env node
// Self-contained Mono Codex entrypoint resolver (installed inside skills/mono-entry/resolve.mjs).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const SCHEMA = ${CODEX_ENTRY_SCHEMA};
const SURFACES = new Set(${JSON.stringify(CODEX_SURFACES)});
const BOUND_ENV = ${JSON.stringify(BOUND_PACK_ENV)};
const THREAD_ENV = ${JSON.stringify(CODEX_THREAD_ENV)};
const DEFAULT_PRODUCT = ${JSON.stringify(DEFAULT_BINDING_PRODUCT)};
const SKILL_ALIASES = ${JSON.stringify(SKILL_NAME_ALIASES)};
const TAG_RE = /^v(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?$/;

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const realOrResolved = dir => (stat(dir)?.isDirectory() ? fs.realpathSync(dir) : path.resolve(dir));
const isSafeRel = rel => typeof rel === 'string' && rel.length > 0 && !path.isAbsolute(rel) && !rel.split(/[\\\\/]/).includes('..');

function resolvedLocation(file) {
  if (fs.existsSync(file)) return fs.realpathSync(file);
  const parent = path.dirname(file);
  return parent === file ? file : path.join(resolvedLocation(parent), path.basename(file));
}
function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
const digest = v => crypto.createHash('sha256').update(canonical(v)).digest('hex');

function readVersion(dir) {
  const f = path.join(dir, 'VERSION');
  if (!stat(f)?.isFile()) return null;
  return fs.readFileSync(f, 'utf8').trim() || null;
}
function comparePre(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  const la = a.split('.'), lb = b.split('.');
  for (let i = 0; i < Math.max(la.length, lb.length); i++) {
    if (la[i] === undefined) return -1;
    if (lb[i] === undefined) return 1;
    const na = /^\\d+$/.test(la[i]), nb = /^\\d+$/.test(lb[i]);
    if (na && nb) { const d = BigInt(la[i]) - BigInt(lb[i]); if (d !== 0n) return d < 0n ? -1 : 1; }
    else if (na !== nb) return na ? -1 : 1;
    else if (la[i] !== lb[i]) return la[i] < lb[i] ? -1 : 1;
  }
  return 0;
}
function compareVer(a, b) {
  const ta = String(a).startsWith('v') ? String(a) : 'v' + a;
  const tb = String(b).startsWith('v') ? String(b) : 'v' + b;
  const ma = TAG_RE.exec(ta), mb = TAG_RE.exec(tb);
  if (ma && mb) {
    for (let i = 1; i <= 3; i++) {
      const d = BigInt(ma[i]) - BigInt(mb[i]);
      if (d !== 0n) return d < 0n ? -1 : 1;
    }
    return comparePre(ma[4], mb[4]);
  }
  if (Boolean(ma) !== Boolean(mb)) return ma ? 1 : -1;
  return String(a).localeCompare(String(b));
}
function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q === '"') { if (c === '\\\\') { i++; continue; } if (c === '"') q = null; }
    else if (q === "'") { if (c === "'") q = null; }
    else if (c === '"' || c === "'") q = c;
    else if (c === '#') return line.slice(0, i);
  }
  return line;
}
function readLegacyRef(codexHome) {
  const cfg = path.join(codexHome, 'config.toml');
  if (!stat(cfg)?.isFile()) return null;
  const sec = [...fs.readFileSync(cfg, 'utf8').matchAll(/(?:^|\\n)[ \\t]*\\[[ \\t]*marketplaces[ \\t]*\\.[ \\t]*(?:mono-marketplace|"mono-marketplace"|'mono-marketplace')[ \\t]*\\][ \\t]*(?:#[^\\n]*)?\\r?\\n([\\s\\S]*?)(?=\\n[ \\t]*\\[|$)/g)];
  if (sec.length !== 1) return null;
  const kv = new Map();
  for (const raw of sec[0][1].split(/\\r?\\n/)) {
    const line = stripComment(raw).trim();
    const m = /^([A-Za-z0-9_-]+)\\s*=\\s*(.+)$/.exec(line);
    if (!m) continue;
    const v = m[2].trim();
    const parsed = v.startsWith('"') && v.endsWith('"') ? (() => { try { return JSON.parse(v); } catch { return null; } })()
      : (v.startsWith("'") && v.endsWith("'") && !v.slice(1, -1).includes("'") ? v.slice(1, -1) : null);
    if (!kv.has(m[1])) kv.set(m[1], []);
    kv.get(m[1]).push(parsed);
  }
  const refs = kv.get('ref') ?? [];
  if (refs.length !== 1 || typeof refs[0] !== 'string') return null;
  if ((kv.get('source_type') ?? []).join(',') !== 'git' || (kv.get('source') ?? []).join(',') !== 'https://github.com/darkdepot/mono.git') return null;
  return refs[0];
}
function canonicalProfile(value) {
  const text = String(value ?? '').trim();
  if (!text) return text;
  return path.isAbsolute(text) ? resolvedLocation(path.resolve(text)) : text;
}
function bindingFiles(releasesRoot, { profile, rawProfile = null, product, sessionId }) {
  const prod = (typeof product === 'string' && product.trim()) ? product.trim() : DEFAULT_PRODUCT;
  const canon = canonicalProfile(profile);
  const list = [canon];
  const raw = typeof rawProfile === 'string' && rawProfile.trim() ? rawProfile.trim() : null;
  if (raw && raw !== canon) list.push(raw);
  return list.map(p => {
    const key = { host: 'codex', profile: p.trim(), product: prod, sessionId: sessionId.trim() };
    return { key, file: path.join(releasesRoot, 'bindings', digest(key) + '.json') };
  });
}
function bindOnce(releasesRoot, { surface, profile, product, sessionId, packRoot, version, commit, source, legacy }) {
  const { key, file } = bindingFiles(releasesRoot, { profile: canonicalProfile(profile), product, sessionId })[0];
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const payload = {
    schema: SCHEMA, key, host: 'codex', surface, profile: key.profile, product: key.product,
    sessionId: key.sessionId, packRoot: path.resolve(packRoot), version, tag: 'v' + version,
    commit: commit ?? null, source, legacy: Boolean(legacy), boundAt: new Date().toISOString(),
  };
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\\n', { mode: 0o600 });
  try { fs.linkSync(tmp, file); return { created: true, file, record: payload }; }
  catch (err) { if (err.code !== 'EEXIST') throw err; return { created: false, file, record: readJson(file) }; }
  finally { try { fs.unlinkSync(tmp); } catch {} }
}
function fromBound(bound, { defaultSource, surface, inherited, codexHome, sessionId }) {
  const rec = bound.record;
  if (!rec || !path.isAbsolute(rec.packRoot ?? '') || !stat(rec.packRoot)?.isDirectory()) {
    throw new Error('каталог привязанной версии задачи недоступен: ' + (rec?.packRoot ?? '?'));
  }
  const version = readVersion(rec.packRoot) ?? rec.version;
  return {
    code: 0, ok: true, packRoot: rec.packRoot, version, commit: rec.commit ?? null,
    source: bound.created ? defaultSource : 'session-binding', surface,
    inherited: bound.created ? inherited : true, codexHome, sessionId, bindingFile: bound.file,
  };
}
function main() {
  const args = process.argv.slice(2);
  const rest = args[0] === 'resolve' ? args.slice(1) : args;
  const { values: o } = parseArgs({
    args: rest,
    strict: true,
    options: {
      home: { type: 'string' }, 'codex-home': { type: 'string' }, profile: { type: 'string' },
      surface: { type: 'string' }, 'session-id': { type: 'string' }, product: { type: 'string' },
      skill: { type: 'string' }, 'no-bind': { type: 'boolean' },
    },
  });
  const surface = o.surface ?? 'cli';
  if (!SURFACES.has(surface)) throw new Error('неизвестная поверхность Codex: ' + surface);
  const home = o.home ?? os.homedir();
  const resolvedHome = resolvedLocation(path.resolve(home));
  const releasesRoot = path.join(resolvedHome, '.mono-agent-workflow/releases');
  const envCodex = typeof process.env.CODEX_HOME === 'string' && process.env.CODEX_HOME.trim() ? process.env.CODEX_HOME.trim() : null;
  const rawCodex = path.resolve(o['codex-home'] ?? envCodex ?? path.join(path.resolve(home), '.codex'));
  const codexHome = resolvedLocation(rawCodex);
  const rawProfile = o.profile?.trim() || rawCodex;
  const profile = canonicalProfile(rawProfile);
  const sessionId = (o['session-id']?.trim()) || (process.env[THREAD_ENV]?.trim()) || null;
  const product = o.product ?? null;
  const bind = !o['no-bind'];

  const finish = res => {
    if (o.skill) {
      if (!isSafeRel(o.skill) || /[\\\\/]/.test(o.skill)) throw new Error('неверное имя навыка: ' + o.skill);
      let skillPath = path.join(res.packRoot, 'skills', o.skill, 'SKILL.md');
      let resolvedSkill = o.skill;
      if (!stat(skillPath)?.isFile()) {
        skillPath = null;
        for (const alias of SKILL_ALIASES[o.skill] ?? []) {
          const candidate = path.join(res.packRoot, 'skills', alias, 'SKILL.md');
          if (stat(candidate)?.isFile()) { skillPath = candidate; resolvedSkill = alias; break; }
        }
      }
      if (!skillPath) throw new Error('навык mono:' + o.skill + ' отсутствует в ' + res.packRoot);
      res = { ...res, skill: o.skill, skillPath, ...(resolvedSkill !== o.skill ? { resolvedSkill } : {}) };
    }
    console.log(JSON.stringify(res));
  };

  const findExisting = () => {
    if (!sessionId) return null;
    for (const c of bindingFiles(releasesRoot, { profile, rawProfile, product, sessionId })) {
      if (stat(c.file)?.isFile()) return { created: false, file: c.file, record: readJson(c.file) };
    }
    return null;
  };

  const envBound = process.env[BOUND_ENV]?.trim() ? path.resolve(process.env[BOUND_ENV].trim()) : null;
  if (envBound) {
    if (!stat(envBound)?.isDirectory()) throw new Error('привязанный каталог Mono отсутствует: ' + envBound);
    const version = readVersion(envBound);
    if (!version) throw new Error('в привязанном каталоге Mono отсутствует VERSION: ' + envBound);
    if (bind && sessionId) {
      const existing = findExisting();
      if (existing) return finish(fromBound(existing, { defaultSource: 'env-binding', surface, inherited: true, codexHome, sessionId }));
      const bound = bindOnce(releasesRoot, { surface, profile, product, sessionId, packRoot: envBound, version, commit: null, source: 'env-binding', legacy: false });
      return finish(fromBound(bound, { defaultSource: 'env-binding', surface, inherited: true, codexHome, sessionId }));
    }
    return finish({ code: 0, ok: true, packRoot: envBound, version, commit: null, source: 'env-binding', surface, inherited: true, codexHome, sessionId });
  }

  const existing = findExisting();
  if (existing) return finish(fromBound(existing, { defaultSource: 'session-binding', surface, inherited: true, codexHome, sessionId }));

  const ptrFile = path.join(releasesRoot, 'current.json');
  const ptrStat = stat(ptrFile);
  if (ptrStat) {
    if (!ptrStat.isFile()) throw new Error('current.json не является обычным файлом');
    const ptr = readJson(ptrFile);
    if (!ptr || typeof ptr.packRoot !== 'string' || !path.isAbsolute(ptr.packRoot)) throw new Error('current.json не содержит абсолютный packRoot');
    const packRoot = path.resolve(ptr.packRoot);
    if (!stat(packRoot)?.isDirectory()) throw new Error('каталог активного релиза отсутствует: ' + packRoot);
    const version = readVersion(packRoot);
    if (!version || (ptr.version && version !== ptr.version)) throw new Error('VERSION в ' + packRoot + ' не совпадает с указателем');
    if (bind && sessionId) {
      const bound = bindOnce(releasesRoot, { surface, profile, product, sessionId, packRoot, version, commit: ptr.commit ?? null, source: 'current', legacy: false });
      return finish(fromBound(bound, { defaultSource: 'current', surface, inherited: false, codexHome, sessionId }));
    }
    return finish({ code: 0, ok: true, packRoot, version, commit: ptr.commit ?? null, source: 'current', surface, inherited: false, codexHome, sessionId });
  }

  const cacheRoot = path.join(codexHome, 'plugins/cache/mono-marketplace/mono');
  const versions = [];
  if (stat(cacheRoot)?.isDirectory()) {
    for (const e of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const dir = path.join(cacheRoot, e.name);
      versions.push({ version: readVersion(dir) ?? e.name, packRoot: dir });
    }
    versions.sort((a, b) => compareVer(a.version, b.version));
  }
  const ref = readLegacyRef(codexHome);
  const refVer = typeof ref === 'string' && ref.startsWith('v') ? ref.slice(1) : ref;
  const active = (refVer && versions.find(v => v.version === refVer)) ?? versions.at(-1) ?? null;
  if (!active) throw new Error(${JSON.stringify(NO_RELEASE_REASON)});
  if (bind && sessionId) {
    const bound = bindOnce(releasesRoot, { surface, profile, product, sessionId, packRoot: active.packRoot, version: active.version, commit: null, source: 'legacy-cache', legacy: true });
    return finish(fromBound(bound, { defaultSource: 'legacy-cache', surface, inherited: false, codexHome, sessionId }));
  }
  return finish({ code: 0, ok: true, packRoot: active.packRoot, version: active.version, commit: null, source: 'legacy-cache', surface, inherited: false, codexHome, sessionId });
}
try { main(); }
catch (err) { console.log(JSON.stringify({ code: 1, ok: false, reason: err.message })); process.exitCode = 1; }
`;
}

function renderEntrySkillMd({ resolverScript, pointerFile, entryVersion = CODEX_ENTRY_VERSION, description = ENTRY_DESCRIPTION }) {
  return [
    '---',
    'name: mono-entry',
    `description: ${description}`,
    '---',
    '',
    '# Mono Stable Entrypoint',
    '',
    `Source: \`${CODEX_ENTRY_SOURCE}\`. Entrypoint version: \`${entryVersion}\` (independent of bundle \`VERSION\`).`,
    '',
    '1. If `MONO_BOUND_PACK_ROOT` is set, stay on that bound pack root for the entire task.',
    `2. Otherwise resolve the active release via \`node "${resolverScript}" resolve --surface <cli|desktop|linear> [--session-id <id>] [--skill <name>]\` (reads \`${pointerFile}\`; falls back to \`CODEX_THREAD_ID\` when \`--session-id\` is omitted).`,
    '3. Keep the resolved absolute `packRoot` for all subagents, helpers, and resumed turns of this task.',
    '',
  ].join('\n');
}

export function isVerifiedCodexEntryDir(entryDir, { allowMissingResolver = false } = {}) {
  const meta = readEntryMeta(entryDir);
  if (!isOwnEntryMeta(meta)) return false;
  return verifyOwnEntryDir(entryDir, meta, m => ({
    'SKILL.md': `sha256:${crypto.createHash('sha256').update(renderEntrySkillMd({ resolverScript: m.resolverScript, pointerFile: m.pointerPath, entryVersion: '1.0.0', description: LEGACY_ENTRY_DESCRIPTION })).digest('hex')}`,
    ...(path.resolve(m.resolverScript) === path.resolve(path.join(entryDir, 'resolve.mjs')) || stat(path.join(entryDir, 'resolve.mjs'))
      ? { 'resolve.mjs': LEGACY_ENTRY_RESOLVER_SHA256.codex } : {}),
  }), { allowMissingResolver });
}

function entryTargetOk(entryDir, meta) {
  if (!isOwnEntryMeta(meta)) return false;
  if (!stat(path.join(entryDir, 'SKILL.md'))?.isFile()) return false;
  if (typeof meta.resolverScript !== 'string' || !path.isAbsolute(meta.resolverScript)) return false;
  return Boolean(stat(meta.resolverScript)?.isFile());
}

export function installCodexStableEntry({
  home = os.homedir(),
  codexHome = null,
  env = process.env,
  updateEntrypoint = false,
  resolverScript = null,
  processes = processTable,
  readProcessEnv = null,
} = {}) {
  const resolvedHome = resolvedLocation(path.resolve(home));
  const resolvedCodex = resolveCodexHomeDir({ home, codexHome, env });
  const entryDir = codexEntryDir(resolvedCodex);
  const existingEntryStat = stat(entryDir);
  const existingMeta = existingEntryStat?.isDirectory() ? readEntryMeta(entryDir) : null;
  const ownExisting = isVerifiedCodexEntryDir(entryDir, { allowMissingResolver: true });
  const legacy = inspectLegacyCodexCache(resolvedCodex);

  // Explicit entrypoint update defers cleanly ONLY when ChatGPT/Codex using THIS CODEX_HOME is running; never kills/restarts owner apps.
  if (updateEntrypoint) {
    let running = false;
    try {
      running = isCodexHomeRunning({ resolvedHome, resolvedCodex, processes, readProcessEnv });
    } catch { running = true; }
    if (running) {
      return {
        code: 0, ok: true, outcome: 'deferred', entryDir, entryVersion: ownExisting ? existingMeta.entryVersion : null,
        legacyCacheIntact: legacy.versions.length > 0,
        reason: 'ChatGPT/Codex этого CODEX_HOME запущен; обновление точки входа отложено без перезапуска приложения',
      };
    }
  }

  // Already installed, owned by Mono, up-to-date, and target resolver exists: normal updates never rewrite the entrypoint or Codex cache.
  if (!updateEntrypoint && ownExisting && existingMeta.entryVersion === CODEX_ENTRY_VERSION && entryTargetOk(entryDir, existingMeta)) {
    return {
      code: 0, ok: true, outcome: 'unchanged', entryDir, entryVersion: existingMeta.entryVersion,
      resolverScript: existingMeta.resolverScript,
      legacyCacheIntact: legacy.versions.length > 0,
    };
  }

  // Stage into sibling temp dir and swap atomically; NEVER touch <codexHome>/plugins/cache or config.toml!
  // Copy a self-contained resolver into the entry dir by default so installed skills never depend on a worktree path.
  const pointerPath = currentPointerPath(resolvedHome);
  const installedResolver = resolverScript ? path.resolve(resolverScript) : codexEntryResolverPath(resolvedCodex);
  const writtenFiles = {
    ...(!resolverScript ? { 'resolve.mjs': renderStandaloneResolverScript() } : {}),
    'SKILL.md': renderEntrySkillMd({ resolverScript: installedResolver, pointerFile: pointerPath }),
  };
  const meta = {
    schema: CODEX_ENTRY_SCHEMA,
    name: CODEX_ENTRY_NAME,
    source: CODEX_ENTRY_SOURCE,
    entryVersion: CODEX_ENTRY_VERSION,
    pointerPath,
    resolverScript: installedResolver,
    files: entryFileDigests(writtenFiles),
    installedAt: new Date().toISOString(),
  };
  const { backupDir } = atomicInstallEntryDir(entryDir, { ...writtenFiles, 'entry.json': meta }, { ownExisting });

  return {
    code: 0, ok: true, outcome: ownExisting ? 'updated' : 'installed', entryDir, entryVersion: CODEX_ENTRY_VERSION,
    pointerPath: meta.pointerPath, resolverScript: meta.resolverScript,
    ...(backupDir ? { backupDir } : {}),
    legacyCacheIntact: legacy.versions.length > 0,
  };
}

export function inspectCodexEntry({
  home = os.homedir(),
  codexHome = null,
  env = process.env,
  processes = processTable,
  readProcessEnv = null,
} = {}) {
  const resolvedHome = resolvedLocation(path.resolve(home));
  const resolvedCodex = resolveCodexHomeDir({ home, codexHome, env });
  const entryDir = codexEntryDir(resolvedCodex);
  const pointer = readCurrentReleasePointer(resolvedHome);
  const legacy = inspectLegacyCodexCache(resolvedCodex);
  const entry = stat(entryDir)?.isDirectory() ? readEntryMeta(entryDir) : null;
  const entryInstalled = entryTargetOk(entryDir, entry);
  let chatGptRunning = false;
  try {
    chatGptRunning = isCodexHomeRunning({ resolvedHome, resolvedCodex, processes, readProcessEnv });
  } catch { chatGptRunning = false; }

  const usesPointer = entryInstalled && pointer.valid;
  return {
    code: 0,
    codexHome: resolvedCodex,
    entryInstalled,
    entryVersion: entryInstalled ? entry.entryVersion : null,
    resolverScript: entryInstalled ? entry.resolverScript : null,
    activeRelease: pointer.valid ? { version: pointer.pointer.version, commit: pointer.pointer.commit ?? null, packRoot: pointer.pointer.packRoot } : null,
    pointerError: pointer.found && !pointer.valid ? pointer.reason : null,
    legacyCache: legacy,
    chatGptRunning,
    surfaces: {
      cli: { usesPointer, needsRestart: false },
      desktop: {
        usesPointer,
        needsRestart: false,
        note: !entryInstalled
          ? 'стабильная точка входа не установлена; выполните codex-entry.mjs install'
          : chatGptRunning
            ? 'ChatGPT запущен: новые задачи через стабильный вход читают current.json; перезагрузка старого имени плагина в открытом приложении не гарантирована'
            : 'новые задачи читают current.json без правки кеша плагина',
      },
      linear: { usesPointer, inheritsBoundPackEnv: BOUND_PACK_ENV, needsRestart: false },
    },
  };
}

if (isMain(import.meta.url)) {
  try {
    const [cmd, ...rest] = process.argv.slice(2);
    if (!cmd || cmd === '--help' || cmd === '-h' || rest.includes('--help') || rest.includes('-h')) {
      console.log('codex-entry.mjs <install|resolve|inspect> [--home DIR] [--codex-home DIR] [--profile ID] [--surface cli|desktop|linear] [--session-id ID] [--product NAME] [--skill NAME] [--update-entrypoint] [--no-bind]');
    } else {
      const { values: o } = parseArgs({
        args: rest,
        strict: true,
        options: {
          home: { type: 'string' }, 'codex-home': { type: 'string' }, profile: { type: 'string' },
          surface: { type: 'string' }, 'session-id': { type: 'string' }, product: { type: 'string' },
          skill: { type: 'string' }, 'update-entrypoint': { type: 'boolean' }, 'no-bind': { type: 'boolean' },
        },
      });
      const opts = {
        ...(o.home ? { home: o.home } : {}),
        ...(o['codex-home'] ? { codexHome: o['codex-home'] } : {}),
        ...(o.profile ? { profile: o.profile } : {}),
        ...(o.surface ? { surface: o.surface } : {}),
        ...(o['session-id'] ? { sessionId: o['session-id'] } : {}),
        ...(o.product ? { product: o.product } : {}),
        ...(o.skill ? { skill: o.skill } : {}),
        ...(o['update-entrypoint'] ? { updateEntrypoint: true } : {}),
        ...(o['no-bind'] ? { bind: false } : {}),
      };
      const res = cmd === 'install'
        ? installCodexStableEntry(opts)
        : cmd === 'inspect'
          ? inspectCodexEntry(opts)
          : cmd === 'resolve'
            ? (opts.skill ? resolveCodexSkill(opts) : resolveCodexTaskPack(opts))
            : (() => { throw new Error(`unknown command: ${cmd}`); })();
      console.log(JSON.stringify({ code: 0, ...res }));
    }
  } catch (err) {
    console.log(JSON.stringify({ code: 1, ok: false, reason: err.message }));
    process.exitCode = 1;
  }
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { requireWorkingGit, withWorkingGitPath } from './os-tools.mjs';

export const AGY_PLUGIN_NAME = 'mono';
export const AGY_INSTALL_METADATA = '.mono-agy-install.json';
export const AGY_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
export const agyPlaceDir = home => path.resolve(path.join(home, '.gemini/config'));

export function agyHomeFor(place, home) {
  const dir = typeof place === 'string' ? place : place?.place;
  if (dir && path.basename(dir) === 'config' && path.basename(path.dirname(dir)) === '.gemini')
    return path.dirname(path.dirname(dir));
  return home ?? os.homedir();
}

export function agyEnv(place, env, home) {
  return { ...env, HOME: agyHomeFor(place, home) };
}

export function findExecutable(name, env = process.env, extraDirs = []) {
  const dirs = [...String(env?.PATH ?? '').split(path.delimiter), ...extraDirs].filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* not executable */ }
  }
  return null;
}

export function findAgyBinary(env = process.env, home = env?.HOME ?? os.homedir()) {
  return findExecutable('agy', env, home ? [path.join(home, '.local/bin')] : []);
}

export function detectInstalledAgents(env = process.env, home = env?.HOME ?? os.homedir()) {
  return {
    claude: Boolean(findExecutable('claude', env)),
    codex: Boolean(findExecutable('codex', env)),
    agy: Boolean(findAgyBinary(env, home)),
  };
}

export const run = (command, args, options = {}) => {
  const env = withWorkingGitPath(options.env ?? process.env, { cwd: options.cwd ?? process.cwd() });
  return execFileSync(command, args, {
    encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...options, env,
  });
};

export function releaseGit(repo, env) {
  const gitEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(gitEnv, { GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null', GIT_NO_LAZY_FETCH: '1' });
  const gitBin = requireWorkingGit(gitEnv);
  return (...args) => run(gitBin, ['-C', repo, '-c', 'core.fsmonitor=false', '-c', 'advice.graftFileDeprecated=false', ...args], { env: gitEnv }).trim();
}

// Only null proves a missing revision. A read failure leaves it unknown.
export function codexProof(folder) {
  const unreadable = { gitCommitSha: null, revision: undefined, lastUpdated: null };
  const missing = { ...unreadable, revision: null };
  if (!path.isAbsolute(folder ?? '')) return unreadable;
  try {
    const file = path.join(folder, '.codex-marketplace-install.json');
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (info) {
      if (!info.isFile()) return unreadable;
      const revision = JSON.parse(fs.readFileSync(file, 'utf8'))?.revision ?? null;
      return { gitCommitSha: info.nlink === 1 ? revision : null, revision, lastUpdated: info.mtime.toISOString() };
    }
  } catch (error) {
    return error instanceof SyntaxError ? missing : unreadable;
  }
  return missing;
}

// Accept the literal table emitted by the CLI; refuse ambiguous/unsupported TOML
// rather than interpreting another profile's setting or editing config ourselves.
function codexMarketplace(place) {
  const file = path.join(place.place, 'config.toml');
  if (!fs.existsSync(file)) return null;
  const sections = [...fs.readFileSync(file, 'utf8').matchAll(/(?:^|\n)[ \t]*\[[ \t]*marketplaces[ \t]*\.[ \t]*(?:mono-marketplace|"mono-marketplace"|'mono-marketplace')[ \t]*\][ \t]*(?:#[^\n]*)?\r?\n([\s\S]*?)(?=\n[ \t]*\[|$)/g)];
  if (!sections.length) return null;
  if (sections.length !== 1) throw new Error('ambiguous Codex marketplace table');
  return sections[0][1];
}
function stripTomlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}
function parseTomlStringLiteral(raw) {
  const value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try { return JSON.parse(value); } catch { return null; }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2 && !value.slice(1, -1).includes("'")) {
    return value.slice(1, -1);
  }
  return null;
}
function parseTomlKvStrings(sectionBody) {
  const entries = new Map();
  for (const rawLine of sectionBody.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!match) continue;
    const [, key, rawVal] = match;
    const parsed = parseTomlStringLiteral(rawVal);
    if (!entries.has(key)) entries.set(key, []);
    entries.get(key).push(parsed);
  }
  return entries;
}
export function codexRef(place) {
  const source = codexMarketplace(place);
  if (source === null) return null;
  const kv = parseTomlKvStrings(source);
  const refs = kv.get('ref') ?? [];
  if (refs.length !== 1 || typeof refs[0] !== 'string' || !refs[0]) throw new Error('Codex marketplace requires a literal ref');
  for (const [key, wanted] of [['source_type', 'git'], ['source', 'https://github.com/darkdepot/mono.git']]) {
    const values = kv.get(key) ?? [];
    if (values.length !== 1 || values[0] !== wanted) throw new Error('Codex marketplace source differs');
  }
  return refs[0];
}
export const CODEX_LIST_TIMEOUT_MS = 300_000;
export function isTimeoutError(error) {
  return error?.code === 'ETIMEDOUT' || (!error?.code && error?.signal === 'SIGTERM');
}
function isUnsupportedMarketplaceFlag(error) {
  const stderr = String(error?.stderr ?? error?.message ?? '');
  return (error?.status === 1 || error?.status === 2) &&
    /(?:unexpected|unknown|unrecognized)\s+(?:argument|option|flag)\s+['"`]?--marketplace\b/i.test(stderr);
}
export function hasCodexMarketplace(place, name) {
  const root = typeof place === 'string' ? place : place?.place;
  if (!root || !name) return false;
  for (const rel of [`plugins/cache/${name}`, `plugins/marketplaces/${name}`, `.tmp/marketplaces/${name}`]) {
    if (fs.existsSync(path.join(root, rel))) return true;
  }
  try {
    return fs.readFileSync(path.join(root, 'config.toml'), 'utf8').includes(name);
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}
export function codexEntriesWithMeta(place, env, { marketplace = null, timeoutMs = CODEX_LIST_TIMEOUT_MS, retries = 1 } = {}) {
  const runList = args => {
    const options = { env: { ...env, CODEX_HOME: place.place }, timeout: timeoutMs };
    let attempts = 0;
    for (;;) {
      try { return run('codex', args, options); }
      catch (error) {
        if (!isTimeoutError(error) || attempts >= retries) throw error;
        attempts++;
      }
    }
  };
  const scopedArgs = marketplace ? ['plugin', 'list', '--marketplace', marketplace, '--json'] : ['plugin', 'list', '--json'];
  let output;
  let scoped = Boolean(marketplace);
  try { output = runList(scopedArgs); }
  catch (error) {
    if (!marketplace || !isUnsupportedMarketplaceFlag(error)) throw error;
    scoped = false;
    output = runList(['plugin', 'list', '--json']);
  }
  const entries = JSON.parse(output).installed;
  if (!Array.isArray(entries)) throw new Error('Codex installed list unavailable');
  return { entries, scoped };
}
export function codexEntries(place, env, options = {}) {
  return codexEntriesWithMeta(place, env, options).entries;
}

export function agyTreeDigest(folder) {
  const hash = crypto.createHash('sha256');
  function walk(dir, prefix = '') {
    const names = fs.readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      if (!prefix && name === AGY_INSTALL_METADATA) continue;
      const rel = prefix + name;
      const abs = path.join(dir, name);
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) {
        hash.update(`link\0${rel}\0${fs.readlinkSync(abs)}\0`);
      } else if (stat.isDirectory()) {
        hash.update(`dir\0${rel}\0`);
        walk(abs, `${rel}/`);
      } else if (stat.isFile()) {
        const mode = Number(stat.mode) & 0o100 ? '100755' : '100644';
        const bytes = fs.readFileSync(abs);
        hash.update(`file\0${rel}\0${mode}\0${bytes.length}\0`).update(bytes).update('\0');
      } else {
        throw new Error(`unsupported file type in Antigravity plugin: ${rel}`);
      }
    }
  }
  walk(folder);
  return `sha256:${hash.digest('hex')}`;
}

export function readAgyMetadata(folder) {
  if (!path.isAbsolute(folder ?? '')) return { ok: false, reason: 'Antigravity plugin path is not absolute' };
  const file = path.join(folder, AGY_INSTALL_METADATA);
  let info;
  try { info = fs.lstatSync(file, { throwIfNoEntry: false }); }
  catch (error) { return { ok: false, reason: `cannot inspect ${AGY_INSTALL_METADATA}: ${error.message}` }; }
  if (!info) return { ok: false, reason: `missing ${AGY_INSTALL_METADATA}` };
  if (!info.isFile() || info.nlink !== 1) return { ok: false, reason: `invalid ${AGY_INSTALL_METADATA} (must be a regular unshared file)` };
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { return { ok: false, reason: `unreadable ${AGY_INSTALL_METADATA}: ${error.message}` }; }
  if (data?.source !== 'darkdepot/mono') return { ok: false, reason: 'Antigravity metadata source differs' };
  if (typeof data?.tag !== 'string' || !/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(data.tag))
    return { ok: false, reason: 'Antigravity metadata missing valid release tag' };
  if (typeof data?.version !== 'string' || data.tag !== `v${data.version}`)
    return { ok: false, reason: 'Antigravity metadata tag and version differ' };
  if (typeof data?.revision !== 'string' || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(data.revision))
    return { ok: false, reason: 'Antigravity metadata missing valid commit revision' };
  if (typeof data?.digest !== 'string' || !AGY_DIGEST_RE.test(data.digest))
    return { ok: false, reason: 'Antigravity metadata missing valid tree digest' };
  return { ok: true, data, lastUpdated: info.mtime.toISOString() };
}

export function agyProof(folder) {
  const unreadable = { gitCommitSha: null, revision: undefined, tag: null, source: null, digest: null, lastUpdated: null };
  const missing = { ...unreadable, revision: null };
  if (!path.isAbsolute(folder ?? '')) return unreadable;
  try {
    const file = path.join(folder, AGY_INSTALL_METADATA);
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (info) {
      if (!info.isFile()) return unreadable;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const revision = typeof data?.revision === 'string' ? data.revision : null;
      const tag = typeof data?.tag === 'string' ? data.tag : null;
      const source = typeof data?.source === 'string' ? data.source : null;
      const digest = typeof data?.digest === 'string' ? data.digest : null;
      return { gitCommitSha: info.nlink === 1 ? revision : null, revision, tag, source, digest, lastUpdated: info.mtime.toISOString() };
    }
  } catch (error) {
    return error instanceof SyntaxError ? missing : unreadable;
  }
  return missing;
}

export function agyEntries(place, env, home, bin) {
  const resolvedHome = agyHomeFor(place, home);
  const command = bin || findAgyBinary(env, resolvedHome);
  if (!command) throw Object.assign(
    new Error(`Antigravity CLI (agy) not found for ${place.place}; install agy or omit --antigravity`),
    { code: 'ENOENT' },
  );
  const list = () => run(command, ['plugin', 'list', '--json'], { env: agyEnv(place, env, resolvedHome) });
  let output;
  try { output = list(); }
  catch (error) {
    if (error.code !== 'ETIMEDOUT' && (error.code || error.signal !== 'SIGTERM')) throw error;
    output = list();
  }
  const entries = JSON.parse(output);
  if (!Array.isArray(entries)) throw new Error('Antigravity installed list unavailable');
  return entries;
}

export function stageRelease(repo, sha, env) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-agy-stage-'));
  const archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-agy-tar-'));
  const archive = path.join(archiveDir, 'release.tar');
  try {
    const gitEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_')));
    Object.assign(gitEnv, { GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null', GIT_NO_LAZY_FETCH: '1' });
    execFileSync(requireWorkingGit(gitEnv), ['-C', repo, '-c', 'core.fsmonitor=false', '-c', 'advice.graftFileDeprecated=false', 'archive', '--output', archive, sha], {
      env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'],
    });
    execFileSync('tar', ['-xf', archive, '-C', stage], {
      env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return stage;
  } catch (error) {
    fs.rmSync(stage, { recursive: true, force: true });
    throw error;
  } finally {
    fs.rmSync(archiveDir, { recursive: true, force: true });
  }
}

export function verifyClaudeMarketplace(settings, known, tag, workbench) {
  const marketplace = 'mono-marketplace';
  const refs = [settings.extraKnownMarketplaces?.[marketplace]?.source?.ref, known[marketplace]?.source?.ref];
  // Plugin Updates also supports removing both refs. The exact GitHub
  // source, disabled auto-update, commit and complete tree still apply.
  if (!refs.every(ref => ref === tag) && !(workbench && refs.every(ref => ref === undefined)))
    throw new Error('Claude profile refs differ');
  for (const source of [settings.extraKnownMarketplaces[marketplace].source, known[marketplace].source])
    if (source.source !== 'github' || source.repo !== 'darkdepot/mono') throw new Error('Claude marketplace source differs');
  if (settings.extraKnownMarketplaces[marketplace].autoUpdate === true || known[marketplace].autoUpdate === true) throw new Error('Claude automatic updates are enabled');
}

export function isChatGptOrCodexProcess(command) {
  const text = String(command ?? '');
  if (!text) return false;
  return /(?:^|[\s/])codex(?:\.(?:js|mjs))?(?:\s|$)/.test(text) ||
    /(?:^|\/)ChatGPT\.app(?:\/|$)/.test(text) ||
    /(?:^|[\s/])ChatGPT(?:\s|$)/.test(text);
}

const SEMVER_TAG_PATTERN = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function compareSemver(leftTag, rightTag) {
  const left = SEMVER_TAG_PATTERN.exec(leftTag ?? ''), right = SEMVER_TAG_PATTERN.exec(rightTag ?? '');
  if (!left || !right) return null;
  for (let i = 1; i <= 3; i++) {
    const a = BigInt(left[i]), b = BigInt(right[i]);
    if (a !== b) return a < b ? -1 : 1;
  }
  if (!left[4] && !right[4]) return 0;
  if (!left[4] || !right[4]) return left[4] ? -1 : 1;
  const a = left[4].split('.'), b = right[4].split('.');
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const numA = /^\d+$/.test(a[i]), numB = /^\d+$/.test(b[i]);
    if (numA && numB) {
      const va = BigInt(a[i]), vb = BigInt(b[i]);
      if (va !== vb) return va < vb ? -1 : 1;
    } else if (numA !== numB) return numA ? -1 : 1;
    else if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

function compareCachedVersion(left, right) {
  const toTag = value => {
    const text = String(value ?? '').trim();
    return text.startsWith('v') ? text : `v${text}`;
  };
  const cmp = compareSemver(toTag(left), toTag(right));
  if (cmp !== null) return cmp;
  const leftValid = compareSemver(toTag(left), toTag(left)) !== null;
  const rightValid = compareSemver(toTag(right), toTag(right)) !== null;
  if (leftValid !== rightValid) return leftValid ? 1 : -1;
  return String(left).localeCompare(String(right));
}

// Read-only local inspection of Codex config ref and version cache without invoking `codex plugin list`.
export function inspectCodexLocalState(codexHome) {
  const place = path.resolve(codexHome);
  let ref = null;
  try { ref = codexRef({ place }); } catch { ref = null; }
  const cacheRoot = path.join(place, 'plugins/cache/mono-marketplace/mono');
  const cached = [];
  try {
    const info = fs.lstatSync(cacheRoot, { throwIfNoEntry: false });
    if (info?.isDirectory()) {
      for (const entry of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(cacheRoot, entry.name);
        let version = entry.name;
        const verFile = path.join(dir, 'VERSION');
        try {
          if (fs.lstatSync(verFile, { throwIfNoEntry: false })?.isFile()) {
            const text = fs.readFileSync(verFile, 'utf8').trim();
            if (text) version = text;
          }
        } catch { /* fallback to directory name */ }
        cached.push({ version, dir });
      }
      cached.sort((a, b) => compareCachedVersion(a.version, b.version) || a.dir.localeCompare(b.dir));
    }
  } catch { /* cache directory absent or unreadable */ }
  const cachedVersions = cached.map(item => item.version);
  const cachePaths = cached.map(item => item.dir);
  const refVersion = typeof ref === 'string' && ref.startsWith('v') ? ref.slice(1) : null;
  const activeVersion = (refVersion && cachedVersions.includes(refVersion))
    ? refVersion
    : (cachedVersions.length === 1 ? cachedVersions[0] : (refVersion ?? cachedVersions.at(-1) ?? null));
  return {
    place,
    ref,
    cachedVersions,
    activeVersion,
    cachePaths,
    cacheIntact: cachePaths.length > 0 && cachePaths.every(dir => fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()),
  };
}

#!/usr/bin/env node
// Side-by-side Mono release store, lockless atomic current.json pointer,
// reversible version switching, and per-task/session version binding (MONO-1089 PR 1).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  BOUND_PACK_ENV,
  SURFACE_REVISION,
  atomicJson,
  boundPackRoot,
  currentBootUuid,
  digest,
  durableDirectory,
  isMain,
  resolvedLocation,
  syncDir,
} from './runtime.mjs';
import { extractReleaseTree, readReleaseTree, verifyManifestFiles, verifyTree } from './pack-tree.mjs';
import { currentName, monoHome } from './mono-home.mjs';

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

export function normalizeHostName(host) {
  if (typeof host !== 'string' || !host.trim() || /[\0\r\n]/u.test(host)) {
    throw new Error('для привязки версии требуется поле host');
  }
  const clean = host.trim();
  return HOST_ALIASES[clean.toLowerCase()] ?? clean;
}

function canonicalProfile(value) {
  const text = String(value ?? '').trim();
  if (!text) return text;
  return path.isAbsolute(text) ? resolvedLocation(path.resolve(text)) : text;
}

function hostLookupAliases(host) {
  const canonicalHost = normalizeHostName(host);
  const raw = String(host).trim();
  const out = [canonicalHost];
  const legacyShort = LEGACY_SHORT_HOST[canonicalHost];
  if (legacyShort && !out.includes(legacyShort)) out.push(legacyShort);
  if (raw && !out.includes(raw)) out.push(raw);
  return out;
}

function profileLookupVariants(profile, rawProfile = null) {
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

export function findExistingBinding(releasesRoot, { host, profile, rawProfile = null, product, sessionId }) {
  const prod = typeof product === 'string' && product.trim() ? product.trim() : 'default';
  const fields = { host, profile, product: prod, sessionId };
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/u.test(value)) {
      throw new Error(`для привязки версии требуется поле ${name}`);
    }
  }
  const canonicalKey = {
    host: normalizeHostName(host),
    profile: canonicalProfile(profile),
    product: prod,
    sessionId: sessionId.trim(),
  };
  const bindingsDir = path.join(resolvedLocation(path.resolve(releasesRoot)), BINDINGS_DIR_NAME);
  const candidates = [];
  const seen = new Set();
  const push = keyObj => {
    const file = path.join(bindingsDir, `${digest(keyObj)}.json`);
    if (!seen.has(file)) {
      seen.add(file);
      candidates.push({ key: keyObj, file, isCanonical: candidates.length === 0 });
    }
  };
  push(canonicalKey);
  const sid = sessionId.trim();
  for (const h of hostLookupAliases(host)) {
    for (const p of profileLookupVariants(profile, rawProfile)) {
      push({ host: h, profile: p, product: prod, sessionId: sid });
    }
  }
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

export const RELEASE_STORE_SCHEMA = 1;
export const RELEASE_MANIFEST_FILE = 'release-manifest.json';
export const CURRENT_POINTER_FILE = 'current.json';
export const RELEASE_SEQUENCE_FILE = 'sequence.json';
export const POINTER_LOCK_DIR = 'pointer.lock';
export const BINDINGS_DIR_NAME = 'bindings';

const POINTER_LOCK_TIMEOUT_MS = 60_000;
const POINTER_LOCK_POLL_MS = 5;
const POINTER_EMPTY_STALE_MS = 1_000;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code === 'EPERM'; }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// One short exclusive mkdir lock ONLY around sequence allocation + pointer read + compare + atomic rename.
// Never held during staging or file hashing. Takes over stale locks from dead PIDs safely via a guarded reclaim dir;
// waits with generous timeout when a live holder is inside the microsecond critical section.
export function withPointerLock(releasesRoot, fn, {
  timeoutMs = POINTER_LOCK_TIMEOUT_MS,
  pidAlive = isPidAlive,
  bootUuid = currentBootUuid(),
} = {}) {
  const rootDir = realOrResolved(releasesRoot);
  durableDirectory(rootDir);
  const lockDir = path.join(rootDir, POINTER_LOCK_DIR);
  const holderFile = path.join(lockDir, 'holder.json');
  const reclaimDir = path.join(rootDir, `.${POINTER_LOCK_DIR}.reclaim`);
  const token = `${process.pid}:${crypto.randomUUID()}`;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      fs.writeFileSync(holderFile, JSON.stringify({ pid: process.pid, bootUuid, token, createdAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const existing = readRegularJson(holderFile);
      const dirStat = lstat(lockDir);
      const stale = existing
        ? ((existing.bootUuid && bootUuid && existing.bootUuid !== bootUuid) || !pidAlive(existing.pid))
        : Boolean(dirStat && Date.now() - dirStat.mtimeMs > POINTER_EMPTY_STALE_MS);
      if (stale) {
        try {
          fs.mkdirSync(reclaimDir, { mode: 0o700 });
          try {
            const recheck = readRegularJson(holderFile);
            const stillStale = recheck
              ? (recheck.token === existing?.token && ((recheck.bootUuid && bootUuid && recheck.bootUuid !== bootUuid) || !pidAlive(recheck.pid)))
              : Boolean(!existing && lstat(lockDir) && Date.now() - lstat(lockDir).mtimeMs > POINTER_EMPTY_STALE_MS);
            if (stillStale) fs.rmSync(lockDir, { recursive: true, force: true });
          } finally {
            try { fs.rmSync(reclaimDir, { recursive: true, force: true }); } catch { /* ignore */ }
          }
          continue;
        } catch (rErr) {
          if (rErr.code === 'EEXIST') {
            const rStat = lstat(reclaimDir);
            if (rStat && Date.now() - rStat.mtimeMs > POINTER_EMPTY_STALE_MS) {
              try { fs.rmSync(reclaimDir, { recursive: true, force: true }); } catch { /* ignore */ }
            }
          }
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(`превышено время ожидания блокировки указателя ${lockDir} (владелец pid=${existing?.pid ?? '?'})`);
      }
      sleepSync(POINTER_LOCK_POLL_MS);
    }
  }
  try {
    return fn();
  } finally {
    try {
      const cur = readRegularJson(holderFile);
      if (!cur || cur.token === token) fs.rmSync(lockDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}

const TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const COMMIT_RE = /^[a-f0-9]{40}$/i;
const TREE_RE = /^[a-f0-9]{40,64}$/i;

const lstat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const realOrResolved = dir => (lstat(dir)?.isDirectory() ? fs.realpathSync(dir) : currentName(path.resolve(dir)));

export const defaultReleasesRoot = (home = os.homedir()) => path.join(monoHome(resolvedLocation(path.resolve(home))), 'releases');
export const releaseDirFor = (releasesRoot, commit) => {
  if (typeof commit !== 'string' || !COMMIT_RE.test(commit)) throw new Error(`неверный commit SHA: ${commit}`);
  return path.join(realOrResolved(releasesRoot), commit.toLowerCase());
};
export const currentPointerPath = releasesRoot => path.join(realOrResolved(releasesRoot), CURRENT_POINTER_FILE);
export const sequenceFilePath = releasesRoot => path.join(realOrResolved(releasesRoot), RELEASE_SEQUENCE_FILE);
export const bindingsDirPath = releasesRoot => path.join(realOrResolved(releasesRoot), BINDINGS_DIR_NAME);

function isSafeRelativePath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\') || path.posix.isAbsolute(rel)) return false;
  return rel.split('/').every(part => part && part !== '.' && part !== '..');
}

// Regular non-symlink file check (intentionally allows nlink >= 1 so concurrent readers
// never misread a valid linkSync'd binding file while the writer removes its temp hardlink).
function readRegularJson(file) {
  const info = lstat(file);
  if (!info || !info.isFile() || info.isSymbolicLink()) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

function writeAtomicJson(file, payload, mode = 0o600) {
  durableDirectory(path.dirname(file));
  atomicJson(file, payload);
  try { fs.chmodSync(file, mode); } catch { /* best effort */ }
  return readRegularJson(file) ?? payload;
}

// First-writer-wins atomic creation via linkSync; never returns a losing record on EEXIST.
function createOnceJson(file, payload, { mode = 0o600 } = {}) {
  const dir = path.dirname(file);
  durableDirectory(dir);
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', mode);
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  try {
    fs.linkSync(temp, file);
    syncDir(dir);
    return { created: true, record: readRegularJson(file) ?? payload };
  } catch (error) {
    if (error.code === 'EEXIST') {
      const existing = readRegularJson(file);
      if (!existing) throw new Error(`существующая привязка не читается: ${file}`);
      return { created: false, record: existing };
    }
    throw error;
  } finally {
    try { fs.unlinkSync(temp); } catch { /* ignore */ }
  }
}

export function computeManifestDigest(m) {
  return digest({
    schema: m.schema, tag: m.tag, version: m.version, commit: m.commit, tree: m.tree,
    algorithm: m.algorithm, surfaceRevision: m.surfaceRevision, entryPaths: m.entryPaths, files: m.files,
  });
}

function compactPointerEntry(entry) {
  if (!entry) return null;
  return {
    sequence: entry.sequence, tag: entry.tag, version: entry.version, commit: entry.commit, tree: entry.tree,
    surfaceRevision: entry.surfaceRevision ?? SURFACE_REVISION, packRoot: entry.packRoot,
    manifestFile: entry.manifestFile ?? RELEASE_MANIFEST_FILE, manifestSha256: entry.manifestSha256,
  };
}

export function verifyReleaseDir(releaseDir, { expectedCommit = null, expectedManifestSha256 = null, fullHash = false } = {}) {
  const resolved = path.resolve(releaseDir ?? '');
  const dirInfo = lstat(resolved);
  if (!dirInfo || !dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return { ok: false, reason: `отсутствует каталог выпуска: ${resolved}` };
  const realDir = fs.realpathSync(resolved);
  const manifest = readRegularJson(path.join(realDir, RELEASE_MANIFEST_FILE));
  if (!manifest || manifest.schema !== RELEASE_STORE_SCHEMA) return { ok: false, reason: `отсутствует или повреждён ${RELEASE_MANIFEST_FILE} в ${realDir}` };
  if (!TAG_RE.test(manifest.tag ?? '') || manifest.tag !== `v${manifest.version}`) return { ok: false, reason: `неверный tag/version в манифесте ${realDir}` };
  if (!COMMIT_RE.test(manifest.commit ?? '') || !TREE_RE.test(manifest.tree ?? '')) return { ok: false, reason: `неверный commit/tree в манифесте ${realDir}` };
  if (expectedCommit && manifest.commit.toLowerCase() !== expectedCommit.toLowerCase()) return { ok: false, reason: `commit манифеста (${manifest.commit}) не совпадает с ${expectedCommit}` };
  if (!manifest.entryPaths || typeof manifest.entryPaths !== 'object' || Array.isArray(manifest.entryPaths)) return { ok: false, reason: `отсутствуют entryPaths в манифесте ${realDir}` };
  for (const [k, rel] of Object.entries(manifest.entryPaths)) {
    if (!isSafeRelativePath(rel)) return { ok: false, reason: `неотносительный путь entryPaths.${k}: ${rel}` };
  }
  if (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) return { ok: false, reason: `отсутствует карта files в манифесте ${realDir}` };
  for (const rel of Object.keys(manifest.files)) {
    if (!isSafeRelativePath(rel)) return { ok: false, reason: `неотносительный путь в files: ${rel}` };
  }
  if (manifest.manifestSha256 !== computeManifestDigest(manifest)) return { ok: false, reason: `не совпадает отпечаток манифеста в ${realDir}` };
  if (expectedManifestSha256 && manifest.manifestSha256 !== expectedManifestSha256) return { ok: false, reason: 'отпечаток манифеста отличается от указателя' };
  const verFile = path.join(realDir, manifest.entryPaths.versionFile ?? 'VERSION');
  const verInfo = lstat(verFile);
  if (!verInfo || !verInfo.isFile() || verInfo.isSymbolicLink()) return { ok: false, reason: `отсутствует VERSION в ${realDir}` };
  const diskVersion = fs.readFileSync(verFile, 'utf8').trim();
  if (diskVersion !== manifest.version) return { ok: false, reason: `VERSION (${diskVersion}) не совпадает с манифестом (${manifest.version})` };
  if (fullHash) {
    const check = verifyManifestFiles(realDir, manifest.files, manifest.algorithm || 'sha1');
    if (!check.ok) return check;
  }
  return { ok: true, releaseDir: realDir, manifest };
}

// A killed publish cannot clean up after itself; the pid in the name tells its leftovers from live work.
function dropDeadStaging(rootDir) {
  for (const name of fs.readdirSync(rootDir)) {
    const pid = /^\.(?:staging-[0-9a-f]{12}-(\d+)-[0-9a-f]{8}|archive-[0-9a-f]{12}-(\d+)-[0-9a-f]{8}\.tar)$/.exec(name)?.slice(1).find(Boolean);
    if (pid && !isPidAlive(Number(pid))) try { fs.rmSync(path.join(rootDir, name), { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export function stageReleaseVersion({ repo, tag, commit = null, releasesRoot = defaultReleasesRoot(), env = process.env, now = () => new Date().toISOString(), beforeRename = null } = {}) {
  if (!path.isAbsolute(repo ?? '')) throw new Error('нужен абсолютный путь --repo');
  if (!TAG_RE.test(tag ?? '')) throw new Error('нужен тег выпуска формата v<VERSION>');
  const rootDir = realOrResolved(releasesRoot);
  durableDirectory(rootDir);
  dropDeadStaging(rootDir);

  const expected = readReleaseTree(repo, tag, env);
  if (commit && expected.sha.toLowerCase() !== commit.toLowerCase()) throw new Error(`тег ${tag} указывает на ${expected.sha}, ожидался ${commit}`);
  if (!TREE_RE.test(expected.treeSha)) throw new Error(`неверный tree SHA для ${tag}: ${expected.treeSha}`);

  const targetDir = path.join(rootDir, expected.sha.toLowerCase());
  if (lstat(targetDir)) {
    const check = verifyReleaseDir(targetDir, { expectedCommit: expected.sha, fullHash: true });
    if (!check.ok) throw new Error(`существующий каталог ${targetDir} повреждён: ${check.reason}`);
    return { alreadyStaged: true, releaseDir: check.releaseDir, manifest: check.manifest };
  }

  const suffix = `${expected.sha.slice(0, 12)}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const stagingDir = path.join(rootDir, `.staging-${suffix}`);
  const archiveFile = path.join(rootDir, `.archive-${suffix}.tar`);
  fs.mkdirSync(stagingDir, { mode: 0o700 });
  try {
    extractReleaseTree(repo, expected.sha, stagingDir, archiveFile, env);
    fs.rmSync(archiveFile, { force: true });
    verifyTree(stagingDir, expected, 'release');

    const files = {};
    for (const [rel, meta] of [...expected.tree.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (meta.mode === '040000') continue;
      if (!isSafeRelativePath(rel)) throw new Error(`небезопасный относительный путь: ${rel}`);
      files[rel] = { mode: meta.mode, hash: meta.hash };
    }
    const manifestCore = {
      schema: RELEASE_STORE_SCHEMA, tag: expected.tag, version: expected.version,
      commit: expected.sha.toLowerCase(), tree: expected.treeSha.toLowerCase(),
      algorithm: expected.algorithm, surfaceRevision: SURFACE_REVISION,
      entryPaths: { skills: 'skills', references: 'references', templates: 'templates', scripts: 'scripts', agents: 'agents', versionFile: 'VERSION' },
      files,
    };
    const manifest = { ...manifestCore, manifestSha256: computeManifestDigest(manifestCore), publishedAt: now() };
    writeAtomicJson(path.join(stagingDir, RELEASE_MANIFEST_FILE), manifest, 0o644);
    syncDir(stagingDir);

    if (typeof beforeRename === 'function') beforeRename({ stagingDir, targetDir, manifest });
    try {
      fs.renameSync(stagingDir, targetDir);
      syncDir(rootDir);
    } catch (error) {
      if (['EEXIST', 'ENOTEMPTY'].includes(error.code) && lstat(targetDir)?.isDirectory()) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        const check = verifyReleaseDir(targetDir, { expectedCommit: expected.sha, fullHash: true });
        if (!check.ok) throw new Error(`конкурентный каталог ${targetDir} повреждён: ${check.reason}`);
        return { alreadyStaged: true, releaseDir: check.releaseDir, manifest: check.manifest };
      }
      throw error;
    }

    const verified = verifyReleaseDir(targetDir, { expectedCommit: expected.sha, expectedManifestSha256: manifest.manifestSha256, fullHash: false });
    if (!verified.ok) throw new Error(`ошибка подтверждения опубликованного каталога: ${verified.reason}`);
    return { alreadyStaged: false, releaseDir: verified.releaseDir, manifest: verified.manifest };
  } catch (error) {
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw error;
  } finally {
    try { fs.rmSync(archiveFile, { force: true }); } catch { /* ignore */ }
  }
}

function allocateSequenceLocked(rootDir, now) {
  const seqFile = sequenceFilePath(rootDir);
  const seqRec = readRegularJson(seqFile);
  const curRec = readRegularJson(currentPointerPath(rootDir));
  const base = Math.max(
    Number.isInteger(seqRec?.lastSequence) ? seqRec.lastSequence : 0,
    Number.isInteger(curRec?.sequence) ? curRec.sequence : 0,
  );
  const sequence = base + 1;
  writeAtomicJson(seqFile, { schema: RELEASE_STORE_SCHEMA, lastSequence: sequence, updatedAt: now() });
  return sequence;
}

// Monotonic sequence allocation under the short exclusive pointer lock (never hands out duplicate numbers).
export function allocateReleaseSequence(releasesRoot = defaultReleasesRoot(), { now = () => new Date().toISOString(), lockOptions = {} } = {}) {
  const rootDir = realOrResolved(releasesRoot);
  return withPointerLock(rootDir, () => allocateSequenceLocked(rootDir, now), lockOptions);
}

export function readCurrentRelease(releasesRoot = defaultReleasesRoot(), { verify = true } = {}) {
  const rootDir = realOrResolved(releasesRoot);
  const file = currentPointerPath(rootDir);
  const pointer = readRegularJson(file);
  if (!pointer) return null;
  if (pointer.schema !== RELEASE_STORE_SCHEMA || !COMMIT_RE.test(pointer.commit ?? '') || !path.isAbsolute(pointer.packRoot ?? '')) {
    throw new Error(`повреждён указатель ${file}`);
  }
  if (verify) {
    const check = verifyReleaseDir(pointer.packRoot, { expectedCommit: pointer.commit, expectedManifestSha256: pointer.manifestSha256, fullHash: false });
    if (!check.ok) throw new Error(`указатель ${file} ссылается на неисправный выпуск: ${check.reason}`);
  }
  return pointer;
}

// Exclusive-lock atomic pointer switch (number allocation + pointer read + compare + atomic rename under ONE short lock).
// - Verifies files OUTSIDE the lock so the lock is held only for microseconds.
// - "superseded" ONLY when a strictly newer sequence number is already active (`existingSeq > opSeq`) OR
//   when a CAS check (`expectedSequence` / `expectedCommit`, used by rollback) sees the pointer moved.
// - Never refuses a newer activate just because an older op finished while it was verifying!
export function activateRelease({
  releasesRoot = defaultReleasesRoot(),
  commit,
  operationSequence = null,
  expectedSequence = null,
  expectedCommit = null,
  now = () => new Date().toISOString(),
  fullHash = true,
  beforeSwitch = null,
  onLockAcquired = null,
  lockOptions = {},
} = {}) {
  const rootDir = realOrResolved(releasesRoot);
  durableDirectory(rootDir);
  const curFile = currentPointerPath(rootDir);
  const seqFile = sequenceFilePath(rootDir);

  // Reserve a unique sequence under the lock BEFORE verifying files if caller did not pre-allocate one.
  const opSeq = Number.isInteger(operationSequence)
    ? operationSequence
    : allocateReleaseSequence(rootDir, { now, lockOptions });

  const targetDir = releaseDirFor(rootDir, commit);
  const verified = verifyReleaseDir(targetDir, { expectedCommit: commit, fullHash });
  if (!verified.ok) throw new Error(`нельзя активировать выпуск ${commit}: ${verified.reason}`);
  const { manifest } = verified;

  if (typeof beforeSwitch === 'function') beforeSwitch({ opSeq, manifest });

  return withPointerLock(rootDir, () => {
    if (typeof onLockAcquired === 'function') onLockAcquired({ opSeq, manifest });
    const existing = readRegularJson(curFile);
    const existingSeq = Number.isInteger(existing?.sequence) ? existing.sequence : 0;
    const casMismatch = (Number.isInteger(expectedSequence) && existingSeq !== expectedSequence) ||
      (expectedCommit && existing?.commit?.toLowerCase() !== expectedCommit.toLowerCase());
    if (existingSeq > opSeq || casMismatch) {
      return { ok: true, superseded: true, current: existing, previous: existing?.previous ?? null };
    }

    // The sweep removes old versions under this lock, so a target verified before it may be gone by now.
    if (!verifyReleaseDir(targetDir, { expectedCommit: commit }).ok) throw new Error(`нельзя активировать выпуск ${commit}: каталог исчез во время проверки, подготовьте его заново`);
    const seqRec = readRegularJson(seqFile);
    const lastKnown = Number.isInteger(seqRec?.lastSequence) ? seqRec.lastSequence : 0;
    if (opSeq > lastKnown) {
      writeAtomicJson(seqFile, { schema: RELEASE_STORE_SCHEMA, lastSequence: opSeq, updatedAt: now() });
    }

    const previous = existing && existing.commit !== manifest.commit ? compactPointerEntry(existing) : (existing?.previous ?? null);
    const nextPointer = {
      schema: RELEASE_STORE_SCHEMA, sequence: opSeq, tag: manifest.tag, version: manifest.version,
      commit: manifest.commit, tree: manifest.tree, surfaceRevision: manifest.surfaceRevision,
      packRoot: verified.releaseDir, manifestFile: RELEASE_MANIFEST_FILE, manifestSha256: manifest.manifestSha256,
      updatedAt: now(), previous,
    };
    const written = writeAtomicJson(curFile, nextPointer, 0o600);
    return { ok: true, superseded: false, current: written, previous: existing };
  }, lockOptions);
}

export function publishSideBySideRelease({
  repo, tag, commit = null, releasesRoot = defaultReleasesRoot(),
  operationSequence = null, env = process.env, now = () => new Date().toISOString(), beforeRename = null, beforeSwitch = null, lockOptions = {},
} = {}) {
  const seq = Number.isInteger(operationSequence) ? operationSequence : allocateReleaseSequence(releasesRoot, { now, lockOptions });
  const staged = stageReleaseVersion({ repo, tag, commit, releasesRoot, env, now, beforeRename });
  const activated = activateRelease({ releasesRoot, commit: staged.manifest.commit, operationSequence: seq, now, fullHash: false, beforeSwitch, lockOptions });
  return { ...activated, alreadyStaged: staged.alreadyStaged, releaseDir: staged.releaseDir, manifest: staged.manifest, operationSequence: seq };
}

// Reversible version selection: CAS against the base pointer it read (both sequence & commit),
// allocating its sequence under the same short lock so it can NEVER overwrite a newer publish.
export function rollbackRelease({
  releasesRoot = defaultReleasesRoot(),
  targetCommit = null,
  operationSequence = null,
  now = () => new Date().toISOString(),
  beforeSwitch = null,
  onLockAcquired = null,
  lockOptions = {},
} = {}) {
  const rootDir = realOrResolved(releasesRoot);
  const { current, target, seq } = withPointerLock(rootDir, () => {
    const cur = readCurrentRelease(rootDir, { verify: false });
    if (!cur) throw new Error('откат невозможен: указатель current.json отсутствует');
    const tgt = targetCommit ?? cur.previous?.commit ?? null;
    if (!tgt) throw new Error('откат невозможен: в current.json нет предыдущей версии и не задан --commit');
    const allocated = Number.isInteger(operationSequence) ? operationSequence : allocateSequenceLocked(rootDir, now);
    return { current: cur, target: tgt, seq: allocated };
  }, lockOptions);
  return activateRelease({
    releasesRoot: rootDir,
    commit: target,
    operationSequence: seq,
    expectedSequence: current.sequence,
    expectedCommit: current.commit,
    now,
    fullHash: true,
    beforeSwitch,
    onLockAcquired,
    lockOptions,
  });
}

// CAS removal of current.json when rolling back the very first move to the side-by-side store
// (i.e. current.json did not exist before the failed install). Never removes a newer publish.
export function removeReleasePointer({
  releasesRoot = defaultReleasesRoot(),
  expectedCommit,
  expectedSequence = null,
  lockOptions = {},
} = {}) {
  const rootDir = realOrResolved(releasesRoot);
  const curFile = currentPointerPath(rootDir);
  if (!lstat(curFile)) return { ok: true, removed: false, current: null };
  return withPointerLock(rootDir, () => {
    const existing = readRegularJson(curFile);
    if (!existing) return { ok: true, removed: false, current: null };
    const commitMatches = !expectedCommit || existing.commit?.toLowerCase() === String(expectedCommit).toLowerCase();
    const seqMatches = !Number.isInteger(expectedSequence) || existing.sequence === expectedSequence;
    if (!commitMatches || !seqMatches) {
      return { ok: true, removed: false, superseded: true, current: existing };
    }
    fs.unlinkSync(curFile);
    syncDir(rootDir);
    return { ok: true, removed: true, current: null };
  }, lockOptions);
}

export function listStagedReleases(releasesRoot = defaultReleasesRoot()) {
  const rootDir = realOrResolved(releasesRoot);
  if (!lstat(rootDir)?.isDirectory()) return [];
  const rows = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !COMMIT_RE.test(entry.name)) continue;
    const check = verifyReleaseDir(path.join(rootDir, entry.name), { expectedCommit: entry.name, fullHash: false });
    if (check.ok) {
      rows.push({
        commit: check.manifest.commit, tag: check.manifest.tag, version: check.manifest.version,
        tree: check.manifest.tree, packRoot: check.releaseDir, publishedAt: check.manifest.publishedAt,
      });
    }
  }
  return rows;
}

// --- Task / Session Version Binding & Child Inheritance ---

export function bindingKey({ host, profile, product, sessionId }) {
  const fields = { host, profile, product, sessionId };
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/u.test(value)) throw new Error(`для привязки версии требуется поле ${name}`);
  }
  const normalized = { host: normalizeHostName(host), profile: canonicalProfile(profile), product: product.trim(), sessionId: sessionId.trim() };
  return { normalized, hash: digest(normalized) };
}

export const bindingFilePath = (releasesRoot, keyObj) => path.join(bindingsDirPath(releasesRoot), `${bindingKey(keyObj).hash}.json`);
export const readSessionBinding = (releasesRoot, keyObj) => findExistingBinding(releasesRoot, keyObj)?.record ?? null;

export function inheritPackEnv(packRoot, baseEnv = process.env) {
  if (!path.isAbsolute(packRoot ?? '')) throw new Error('нужен абсолютный packRoot для наследования');
  return { ...baseEnv, [BOUND_PACK_ENV]: realOrResolved(packRoot) };
}

function readPackMeta(dir) {
  const realDir = realOrResolved(dir);
  if (lstat(path.join(realDir, RELEASE_MANIFEST_FILE))) {
    const check = verifyReleaseDir(realDir, { fullHash: false });
    if (!check.ok) throw new Error(`привязанный выпуск повреждён (${realDir}): ${check.reason}`);
    return { packRoot: check.releaseDir, version: check.manifest.version, tag: check.manifest.tag, commit: check.manifest.commit, manifestSha256: check.manifest.manifestSha256 };
  }
  const verFile = path.join(realDir, 'VERSION');
  if (!lstat(verFile)?.isFile()) throw new Error(`отсутствует VERSION в каталоге пакета ${realDir}`);
  const version = fs.readFileSync(verFile, 'utf8').trim();
  return { packRoot: realDir, version, tag: `v${version}`, commit: null, manifestSha256: null };
}

function persistBinding(file, key, meta, { source, sequence = null, legacy = false, now }) {
  const record = {
    schema: RELEASE_STORE_SCHEMA, key, packRoot: meta.packRoot, version: meta.version, tag: meta.tag,
    commit: meta.commit ?? null, manifestSha256: meta.manifestSha256 ?? null, sequence, legacy, boundAt: now(),
  };
  const saved = createOnceJson(file, record);
  const finalRec = saved.record;
  const finalMeta = readPackMeta(finalRec.packRoot);
  return {
    ok: true,
    source: saved.created ? source : 'binding',
    ...finalMeta,
    sequence: finalRec.sequence ?? null,
    legacy: Boolean(finalRec.legacy),
    binding: finalRec,
  };
}

export function resolveOrBindPackRoot({
  releasesRoot = defaultReleasesRoot(),
  host, profile, product, sessionId,
  parentPackRoot = null, env = process.env, legacyFallbackPackRoot = null,
  now = () => new Date().toISOString(),
} = {}) {
  const rootDir = realOrResolved(releasesRoot);
  const hasFullKey = [host, profile, product, sessionId].every(v => typeof v === 'string' && v.trim() && !/[\0\r\n]/u.test(v));

  const returnExistingBinding = existing => {
    const rec = existing.record;
    const meta = readPackMeta(rec.packRoot);
    if (!existing.isCanonical) {
      try {
        createOnceJson(existing.canonicalFile, {
          schema: RELEASE_STORE_SCHEMA,
          key: existing.canonicalKey,
          packRoot: meta.packRoot,
          version: meta.version,
          tag: meta.tag,
          commit: meta.commit ?? rec.commit ?? null,
          manifestSha256: meta.manifestSha256 ?? rec.manifestSha256 ?? null,
          sequence: rec.sequence ?? null,
          legacy: Boolean(rec.legacy),
          boundAt: rec.boundAt ?? now(),
        });
      } catch { /* best-effort canonical mirror pointing to the same packRoot */ }
    }
    return { ok: true, source: 'binding', ...meta, sequence: rec.sequence ?? null, legacy: Boolean(rec.legacy), binding: rec };
  };

  // 1. Child / helper / reviewer / watcher / resume inherits parent packRoot AND persists its own binding
  //    so a later resume without parentPackRoot / MONO_BOUND_PACK_ROOT stays pinned on the same version!
  const inherited = parentPackRoot || boundPackRoot(env);
  if (inherited) {
    const meta = readPackMeta(inherited);
    if (hasFullKey) {
      const existing = findExistingBinding(rootDir, { host, profile, product, sessionId });
      if (existing) return returnExistingBinding(existing);
      const { normalized, hash } = bindingKey({ host, profile, product, sessionId });
      const file = path.join(bindingsDirPath(rootDir), `${hash}.json`);
      return persistBinding(file, normalized, meta, { source: 'inherited', legacy: !meta.commit, now });
    }
    return { ok: true, source: 'inherited', ...meta };
  }

  const { normalized, hash } = bindingKey({ host, profile, product, sessionId });
  const file = path.join(bindingsDirPath(rootDir), `${hash}.json`);

  // 2. Existing session/task binding (canonical OR any legacy host-alias / profile-path variant)
  //    stays pinned for the life of the task/session.
  const existing = findExistingBinding(rootDir, { host, profile, product, sessionId });
  if (existing) {
    return returnExistingBinding(existing);
  }

  // 3. Pre-existing unbound legacy task with an explicitly confirmed prior pack path.
  if (legacyFallbackPackRoot) {
    return persistBinding(file, normalized, readPackMeta(legacyFallbackPackRoot), { source: 'legacy', legacy: true, now });
  }

  // 4. New independent task/session: read current.json once and persist binding atomically.
  const current = readCurrentRelease(rootDir, { verify: true });
  if (!current) {
    return { ok: false, uninitialized: true, reason: `указатель ${currentPointerPath(rootDir)} ещё не создан; используйте прежний формат установки` };
  }
  return persistBinding(file, normalized, current, { source: 'current', sequence: current.sequence, legacy: false, now });
}

if (isMain(import.meta.url)) {
  try {
    const [command, ...rest] = process.argv.slice(2);
    if (!command || command === '--help' || command === '-h' || rest.includes('--help') || rest.includes('-h')) {
      console.log('pack-releases.mjs <stage|activate|publish|rollback|current|resolve|list> [--releases-root DIR] [--repo DIR] [--tag v<VERSION>] [--commit SHA] [--sequence N] [--host H --profile P --product PR --session ID] [--parent-pack-root DIR] [--legacy-pack-root DIR]');
    } else {
      const { values: o } = parseArgs({
        args: rest,
        strict: true,
        options: {
          'releases-root': { type: 'string' }, repo: { type: 'string' }, tag: { type: 'string' },
          commit: { type: 'string' }, sequence: { type: 'string' }, host: { type: 'string' },
          profile: { type: 'string' }, product: { type: 'string' }, session: { type: 'string' },
          'parent-pack-root': { type: 'string' }, 'legacy-pack-root': { type: 'string' },
        },
      });
      const releasesRoot = o['releases-root'] ? path.resolve(o['releases-root']) : defaultReleasesRoot();
      const seq = o.sequence ? Number(o.sequence) : null;
      const out = command === 'stage' ? stageReleaseVersion({ repo: o.repo, tag: o.tag, commit: o.commit ?? null, releasesRoot })
        : command === 'activate' ? activateRelease({ releasesRoot, commit: o.commit, operationSequence: seq })
          : command === 'publish' ? publishSideBySideRelease({ repo: o.repo, tag: o.tag, commit: o.commit ?? null, releasesRoot, operationSequence: seq })
            : command === 'rollback' ? rollbackRelease({ releasesRoot, targetCommit: o.commit ?? null, operationSequence: seq })
              : command === 'current' ? (() => { const cur = readCurrentRelease(releasesRoot, { verify: true }); if (!cur) process.exitCode = 1; return cur ? { ok: true, current: cur } : { ok: false, uninitialized: true, current: null }; })()
                : command === 'resolve' ? (() => { const r = resolveOrBindPackRoot({ releasesRoot, host: o.host, profile: o.profile, product: o.product, sessionId: o.session, parentPackRoot: o['parent-pack-root'] ?? null, legacyFallbackPackRoot: o['legacy-pack-root'] ?? null }); if (!r.ok) process.exitCode = 1; return r; })()
                  : command === 'list' ? { ok: true, releases: listStagedReleases(releasesRoot) }
                    : (() => { throw new Error(`неизвестная команда: ${command}`); })();
      console.log(JSON.stringify(out));
    }
  } catch (error) {
    console.log(JSON.stringify({ ok: false, reason: error.message }));
    process.exitCode = 1;
  }
}

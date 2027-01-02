import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isOwnedCanonicalDir } from './runtime.mjs';
import { appendCleanupLog, checkBusy, hasEntry, isPathAbsent, measureTree, oneLine, readBusySnapshot, removeMarkedDir, safeLstat, safeRealpath } from './cleanup.mjs';

export const SESSION_TEMP_MARKER_FILE = '.mono-session-temp';
export const SESSION_TEMP_ROOT_ENV = 'MONO_SESSION_TEMP_ROOT';
const CREATE_PREFIX = '.mono-create-';
const SWEEP_PREFIX = '.mono-sweep-';

const need = (ok, message) => { if (!ok) throw new Error(message); };
const isValidSegment = name =>
  typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' &&
  !name.startsWith('.') && !name.includes('/') && !name.includes('\\') && !name.includes('\0');

function readDarwinUserTempDir() {
  for (const bin of ['/usr/bin/getconf', 'getconf']) {
    try {
      const out = execFileSync(bin, ['DARWIN_USER_TEMP_DIR'], {
        encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (out) return out;
    } catch (error) {
      if (bin === '/usr/bin/getconf' && error?.code === 'ENOENT') continue;
      throw error;
    }
  }
  throw new Error('session-temp: getconf DARWIN_USER_TEMP_DIR returned empty path');
}

export function resolveUserTempRoot({ tempRoot, env = process.env, platform = process.platform, getUserTempDir } = {}) {
  let raw = tempRoot;
  if (raw === undefined) {
    const testOverride = env?.NODE_TEST_CONTEXT && typeof env?.[SESSION_TEMP_ROOT_ENV] === 'string' ? env[SESSION_TEMP_ROOT_ENV].trim() : '';
    if (testOverride) raw = testOverride;
    else if (getUserTempDir) raw = getUserTempDir();
    else if (platform === 'darwin') raw = readDarwinUserTempDir();
    else raw = os.tmpdir();
  }
  need(typeof raw === 'string' && path.isAbsolute(raw), 'session-temp: absolute user temp directory required');
  need(Boolean(fs.statSync(raw, { throwIfNoEntry: false })?.isDirectory()), `session-temp: user temp directory does not exist: ${raw}`);
  return fs.realpathSync(raw);
}

export function resolveWorktreesRoot(home = os.homedir()) {
  const realHome = typeof home === 'string' && home ? safeRealpath(home) : null;
  if (!realHome) return null;
  const real = safeRealpath(path.join(realHome, '.linear', 'local-coding-worker', 'worktrees'));
  return real && isOwnedCanonicalDir(real) ? real : null;
}

function hasAnyWorktree(worktreesRoot) {
  let owners;
  try { owners = fs.readdirSync(worktreesRoot); } catch { return false; }
  for (const owner of owners) {
    if (!isValidSegment(owner)) continue;
    const ownerDir = path.join(worktreesRoot, owner);
    const ownerSt = safeLstat(ownerDir);
    if (!ownerSt || ownerSt.isSymbolicLink() || !ownerSt.isDirectory()) continue;
    let copies;
    try { copies = fs.readdirSync(ownerDir); } catch { continue; }
    for (const copy of copies) {
      if (!isValidSegment(copy)) continue;
      const copySt = safeLstat(path.join(ownerDir, copy));
      if (copySt && !copySt.isSymbolicLink() && copySt.isDirectory()) return true;
    }
  }
  return false;
}

function parseWorktreePath(worktreePath, worktreesRoot) {
  if (typeof worktreePath !== 'string' || !path.isAbsolute(worktreePath) || worktreePath.includes('\0') || path.resolve(worktreePath) !== worktreePath) return null;
  const rel = path.relative(worktreesRoot, worktreePath);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts.length !== 2 || !isValidSegment(parts[0]) || !isValidSegment(parts[1])) return null;
  if (path.join(worktreesRoot, parts[0], parts[1]) !== worktreePath) return null;
  const ownerSt = safeLstat(path.join(worktreesRoot, parts[0]));
  if (ownerSt && (ownerSt.isSymbolicLink() || !ownerSt.isDirectory())) return null;
  return { owner: parts[0], copyName: parts[1], copyPath: worktreePath };
}

function isMovedWorktreePresent(gitDir) {
  if (gitDir === null) return false;
  const gitdirFile = path.join(gitDir, 'gitdir');
  let st;
  try { st = fs.lstatSync(gitdirFile, { throwIfNoEntry: false }); }
  catch (error) { return !(error?.code === 'ENOENT' || error?.code === 'ENOTDIR'); }
  if (!st) return false;
  if (st.isSymbolicLink() || !st.isFile()) return true;
  let raw;
  try { raw = fs.readFileSync(gitdirFile, 'utf8').trim(); }
  catch (error) { return !(error?.code === 'ENOENT' || error?.code === 'ENOTDIR'); }
  if (!raw || raw.includes('\0')) return true;
  const target = path.isAbsolute(raw) ? raw : path.resolve(gitDir, raw);
  return !isPathAbsent(target);
}

export function readSessionTempMarker(dir) {
  const markerFile = path.join(dir, SESSION_TEMP_MARKER_FILE);
  const st = safeLstat(markerFile);
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
  let data;
  try { data = JSON.parse(fs.readFileSync(markerFile, 'utf8')); } catch { return null; }
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.version !== 1 || !Object.hasOwn(data, 'gitDir')) return null;
  const validAbs = value => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0') && path.resolve(value) === value;
  if (!validAbs(data.worktree) || (data.gitDir !== null && !validAbs(data.gitDir))) return null;
  return { version: 1, worktree: data.worktree, gitDir: data.gitDir };
}

export function sweepSessionTempDirs({ root, home, tempRoot, env = process.env, platform = process.platform, getUserTempDir, busy } = {}) {
  const rows = [];
  const log = ({ target = null, worktree = null, action, reason, files = 0, bytes = 0 }) => {
    const row = appendCleanupLog(root, {
      at: new Date().toISOString(), kind: 'session-temp', issue: null, attempt: null, launchId: null,
      path: target, ...(worktree ? { worktree } : {}), action, reason, files, bytes,
    });
    rows.push(row);
    return row;
  };
  try {
    const baseTemp = resolveUserTempRoot({ tempRoot, env, platform, getUserTempDir });
    const monoDir = path.join(baseTemp, 'mono');
    if (!hasEntry(monoDir)) return rows;
    if (!isOwnedCanonicalDir(monoDir)) {
      log({ target: monoDir, action: 'keep', reason: 'session temp container is not an owned canonical directory' });
      return rows;
    }
    const worktreesRoot = resolveWorktreesRoot(home ?? env?.HOME ?? os.homedir());
    if (!worktreesRoot || !hasAnyWorktree(worktreesRoot)) return rows;

    const entries = fs.readdirSync(monoDir).sort();
    const checkCandidate = target => {
      if (path.dirname(target) !== monoDir || !isOwnedCanonicalDir(target)) return null;
      const marker = readSessionTempMarker(target);
      if (!marker) return null;
      const parsed = parseWorktreePath(marker.worktree, worktreesRoot);
      if (!parsed || !isOwnedCanonicalDir(worktreesRoot) || !hasAnyWorktree(worktreesRoot)) return null;
      return isPathAbsent(parsed.copyPath) && !isMovedWorktreePresent(marker.gitDir) ? parsed : null;
    };

    let busySnapshot;
    const getBusy = () => (busy !== undefined ? busy : (busySnapshot === undefined ? (busySnapshot = readBusySnapshot()) : busySnapshot));
    const stagedList = [];

    for (const entry of entries) {
      const target = path.join(monoDir, entry);
      try {
        if ((entry.startsWith(SWEEP_PREFIX) || entry.startsWith(CREATE_PREFIX)) && isOwnedCanonicalDir(target) && !hasEntry(path.join(target, SESSION_TEMP_MARKER_FILE))) {
          try { fs.rmdirSync(target); } catch {}
          continue;
        }
        const candidate = checkCandidate(target);
        if (!candidate) continue;
        const busyCheck = checkBusy(target, getBusy(), 'session temp');
        if (!busyCheck.ok) {
          log({ target, worktree: candidate.copyPath, action: 'keep', reason: busyCheck.reason });
          continue;
        }
        if (!isOwnedCanonicalDir(monoDir)) {
          log({ target, worktree: candidate.copyPath, action: 'keep', reason: 'session temp container changed before remove' });
          continue;
        }
        let staged = target;
        if (!entry.startsWith(SWEEP_PREFIX)) {
          const rechecked = checkCandidate(target);
          if (!rechecked || rechecked.copyPath !== candidate.copyPath) {
            log({ target, worktree: candidate.copyPath, action: 'keep', reason: 'session temp state changed before remove' });
            continue;
          }
          staged = path.join(monoDir, `${SWEEP_PREFIX}${randomUUID()}`);
          try { fs.renameSync(target, staged); }
          catch (error) {
            if (error?.code === 'ENOENT') continue;
            log({ target, worktree: candidate.copyPath, action: 'keep', reason: `rename failed: ${oneLine(error)}` });
            continue;
          }
          const afterRename = checkCandidate(staged);
          if (!afterRename || afterRename.copyPath !== candidate.copyPath) {
            if (!hasEntry(target)) { try { fs.renameSync(staged, target); } catch {} }
            log({ target, worktree: candidate.copyPath, action: 'keep', reason: 'session temp worktree reappeared before remove' });
            continue;
          }
        }
        stagedList.push({ target, staged, worktree: candidate.copyPath });
      } catch (error) {
        log({ target, action: 'keep', reason: `error: ${oneLine(error)}` });
      }
    }

    for (const { target, staged, worktree } of stagedList) {
      try {
        const stats = measureTree(staged);
        try { removeMarkedDir(staged, SESSION_TEMP_MARKER_FILE); }
        catch (error) {
          log({ target, worktree, action: 'keep', reason: `remove failed: ${oneLine(error)}` });
          continue;
        }
        if (hasEntry(staged)) {
          log({ target, worktree, action: 'keep', reason: 'session temp still exists after remove' });
          continue;
        }
        log({ target, worktree, action: 'remove', reason: 'session temp', ...stats });
      } catch (error) {
        log({ target, worktree, action: 'keep', reason: `error: ${oneLine(error)}` });
      }
    }
    return rows;
  } catch (error) {
    log({ action: 'keep', reason: `error: ${oneLine(error)}` });
    return rows;
  }
}

#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { allowedFlags, commandFlags, isMain, isOwnedCanonicalDir } from './runtime.mjs';
import { checkBusy, measureTree, readBusySnapshot } from './cleanup.mjs';

export const SESSION_TEMP_MARKER_FILE = '.mono-session-temp';
export const SESSION_TEMP_ROOT_ENV = 'MONO_SESSION_TEMP_ROOT';

const need = (ok, message) => { if (!ok) throw new Error(message); };
const oneLine = error => String(error?.message ?? error).replace(/\s+/g, ' ').trim();
const safeLstat = target => { try { return fs.lstatSync(target, { throwIfNoEntry: false }); } catch { return null; } };
const safeRealpath = target => { try { return fs.realpathSync(target); } catch { return null; } };
const hasEntry = target => {
  try { return fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined; }
  catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
    throw error;
  }
};
const isPathAbsent = target => {
  if (typeof target !== 'string' || !path.isAbsolute(target)) return false;
  try { return fs.lstatSync(target, { throwIfNoEntry: false }) === undefined; }
  catch (error) { return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'; }
};
const isValidSegment = name =>
  typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' &&
  !name.startsWith('.') && !name.includes('/') && !name.includes('\\') && !name.includes('\0');

const appendCleanupLog = (root, row) => {
  if (typeof root === 'string' && path.isAbsolute(root) && safeLstat(root)?.isDirectory()) {
    try { fs.appendFileSync(path.join(root, 'cleanup.jsonl'), `${JSON.stringify(row)}\n`, { mode: 0o600 }); } catch {}
  }
  return row;
};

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
    const override = env?.[SESSION_TEMP_ROOT_ENV];
    if (typeof override === 'string' && override.trim()) {
      raw = override.trim();
    } else if (getUserTempDir) {
      raw = getUserTempDir();
    } else if (platform === 'darwin') {
      raw = readDarwinUserTempDir();
    } else {
      raw = os.tmpdir();
    }
  }
  need(typeof raw === 'string' && path.isAbsolute(raw), 'session-temp: absolute user temp directory required');
  const st = fs.statSync(raw, { throwIfNoEntry: false });
  need(Boolean(st?.isDirectory()), `session-temp: user temp directory does not exist: ${raw}`);
  return fs.realpathSync(raw);
}

export function resolveWorktreesRoot(home = os.homedir()) {
  if (typeof home !== 'string' || !home) return null;
  const realHome = safeRealpath(home);
  if (!realHome) return null;
  const raw = path.join(realHome, '.linear', 'local-coding-worker', 'worktrees');
  const real = safeRealpath(raw);
  if (!real || !isOwnedCanonicalDir(real)) return null;
  return real;
}

function parseWorktreePath(worktreePath, worktreesRoot) {
  if (typeof worktreePath !== 'string' || !path.isAbsolute(worktreePath) || worktreePath.includes('\0')) return null;
  if (path.resolve(worktreePath) !== worktreePath) return null;
  const rel = path.relative(worktreesRoot, worktreePath);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts.length !== 2) return null;
  const [owner, copyName] = parts;
  if (!isValidSegment(owner) || !isValidSegment(copyName)) return null;
  if (path.join(worktreesRoot, owner, copyName) !== worktreePath) return null;
  const ownerDir = path.join(worktreesRoot, owner);
  const ownerSt = safeLstat(ownerDir);
  if (ownerSt && (ownerSt.isSymbolicLink() || !ownerSt.isDirectory())) return null;
  return { owner, copyName, copyPath: worktreePath };
}

function resolveWorkbenchWorktree(cwd, home) {
  const worktreesRoot = resolveWorktreesRoot(home);
  if (!worktreesRoot) return null;
  const realCwd = safeRealpath(cwd);
  if (!realCwd) return null;
  const rel = path.relative(worktreesRoot, realCwd);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts.length < 2) return null;
  const [owner, copyName] = parts;
  const copyPath = path.join(worktreesRoot, owner, copyName);
  const parsed = parseWorktreePath(copyPath, worktreesRoot);
  if (!parsed || !isOwnedCanonicalDir(copyPath)) return null;
  return { ...parsed, worktreesRoot };
}

export function readSessionTempMarker(dir) {
  const markerFile = path.join(dir, SESSION_TEMP_MARKER_FILE);
  const st = safeLstat(markerFile);
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
  let data;
  try { data = JSON.parse(fs.readFileSync(markerFile, 'utf8')); } catch { return null; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.version !== 1) return null;
  if (typeof data.worktree !== 'string' || !path.isAbsolute(data.worktree) || data.worktree.includes('\0')) return null;
  if (path.resolve(data.worktree) !== data.worktree) return null;
  return { version: 1, worktree: data.worktree };
}

function writeSessionTempMarker(dir, worktree) {
  const markerFile = path.join(dir, SESSION_TEMP_MARKER_FILE);
  const st = safeLstat(markerFile);
  need(!st || (!st.isSymbolicLink() && st.isFile()), 'session-temp: marker path is not a regular file');
  const tmp = `${markerFile}.${process.pid}.${randomUUID()}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, worktree })}\n`, { mode: 0o600, flag: 'wx' });
  try {
    fs.renameSync(tmp, markerFile);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

export function sessionTempDir({ cwd = process.cwd(), home, tempRoot, env = process.env, platform = process.platform, getUserTempDir } = {}) {
  const baseTemp = resolveUserTempRoot({ tempRoot, env, platform, getUserTempDir });
  const effectiveHome = home ?? env?.HOME ?? os.homedir();
  const wb = resolveWorkbenchWorktree(cwd, effectiveHome);
  if (!wb) {
    const dir = fs.mkdtempSync(path.join(baseTemp, 'mono-tmp-'));
    fs.chmodSync(dir, 0o700);
    return fs.realpathSync(dir);
  }
  const monoDir = path.join(baseTemp, 'mono');
  if (!hasEntry(monoDir)) {
    try { fs.mkdirSync(monoDir, { mode: 0o700 }); }
    catch (error) { if (error?.code !== 'EEXIST') throw error; }
  }
  need(isOwnedCanonicalDir(monoDir), `session-temp: container is not an owned canonical directory: ${monoDir}`);
  fs.chmodSync(monoDir, 0o700);

  const primary = `${wb.owner}-${wb.copyName}`;
  const suffix = createHash('sha256').update(wb.copyPath).digest('hex').slice(0, 8);
  const candidates = [primary, `${primary}-${suffix}`];

  for (const name of candidates) {
    const target = path.join(monoDir, name);
    if (!isOwnedCanonicalDir(target)) continue;
    if (readSessionTempMarker(target)?.worktree === wb.copyPath) {
      fs.chmodSync(target, 0o700);
      return target;
    }
  }

  for (const name of candidates) {
    const target = path.join(monoDir, name);
    if (hasEntry(target)) continue;
    try {
      fs.mkdirSync(target, { mode: 0o700 });
    } catch (error) {
      if (error?.code === 'EEXIST') {
        if (isOwnedCanonicalDir(target) && readSessionTempMarker(target)?.worktree === wb.copyPath) {
          fs.chmodSync(target, 0o700);
          return target;
        }
        continue;
      }
      throw error;
    }
    try {
      fs.chmodSync(target, 0o700);
      writeSessionTempMarker(target, wb.copyPath);
      return fs.realpathSync(target);
    } catch (error) {
      try { fs.rmSync(target, { recursive: true, force: true }); } catch {}
      throw error;
    }
  }
  throw new Error(`session-temp: cannot allocate temp directory for ${wb.copyPath}; existing entries conflict`);
}

function removeMarkedDir(target) {
  for (const entry of fs.readdirSync(target)) {
    if (entry === SESSION_TEMP_MARKER_FILE) continue;
    fs.rmSync(path.join(target, entry), { recursive: true, force: true });
  }
  const markerFile = path.join(target, SESSION_TEMP_MARKER_FILE);
  if (hasEntry(markerFile)) fs.unlinkSync(markerFile);
  fs.rmdirSync(target);
}

export function sweepSessionTempDirs({ root, home, tempRoot, env = process.env, platform = process.platform, getUserTempDir, busy } = {}) {
  const rows = [];
  const log = ({ target = null, worktree = null, action, reason, files = 0, bytes = 0 }) => {
    const row = appendCleanupLog(root, {
      at: new Date().toISOString(),
      kind: 'session-temp',
      issue: null,
      attempt: null,
      launchId: null,
      path: target,
      ...(worktree ? { worktree } : {}),
      action,
      reason,
      files,
      bytes,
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
    const effectiveHome = home ?? env?.HOME ?? os.homedir();
    const worktreesRoot = resolveWorktreesRoot(effectiveHome);
    if (!worktreesRoot) return rows;

    const entries = fs.readdirSync(monoDir).sort();
    const checkCandidate = target => {
      if (path.dirname(target) !== monoDir || !isOwnedCanonicalDir(target)) return null;
      const marker = readSessionTempMarker(target);
      if (!marker) return null;
      const parsed = parseWorktreePath(marker.worktree, worktreesRoot);
      if (!parsed) return null;
      if (!isOwnedCanonicalDir(worktreesRoot)) return null;
      if (!isPathAbsent(parsed.copyPath)) return null;
      return parsed;
    };

    for (const entry of entries) {
      const target = path.join(monoDir, entry);
      try {
        const candidate = checkCandidate(target);
        if (!candidate) continue;
        const stats = measureTree(target);
        const busyCheck = checkBusy(target, busy === undefined ? readBusySnapshot() : busy, 'session temp');
        if (!busyCheck.ok) {
          log({ target, worktree: candidate.copyPath, action: 'keep', reason: busyCheck.reason });
          continue;
        }
        if (!isOwnedCanonicalDir(monoDir)) {
          log({ target, worktree: candidate.copyPath, action: 'keep', reason: 'session temp container changed before remove' });
          continue;
        }
        const rechecked = checkCandidate(target);
        if (!rechecked || rechecked.copyPath !== candidate.copyPath) {
          log({ target, worktree: candidate.copyPath, action: 'keep', reason: 'session temp state changed before remove' });
          continue;
        }
        try {
          removeMarkedDir(target);
        } catch (error) {
          log({ target, worktree: candidate.copyPath, action: 'keep', reason: `remove failed: ${oneLine(error)}` });
          continue;
        }
        if (hasEntry(target)) {
          log({ target, worktree: candidate.copyPath, action: 'keep', reason: 'session temp still exists after remove' });
          continue;
        }
        log({ target, worktree: candidate.copyPath, action: 'remove', reason: 'session temp', ...stats });
      } catch (error) {
        log({ target, action: 'keep', reason: `error: ${oneLine(error)}` });
      }
    }
    return rows;
  } catch (error) {
    log({ action: 'keep', reason: `error: ${oneLine(error)}` });
    return rows;
  }
}

if (isMain(import.meta.url)) {
  try {
    const args = commandFlags(process.argv.slice(2));
    allowedFlags(args, ['cwd']);
    if (args.help) {
      console.log('Usage: session-temp.mjs [--cwd <dir>]');
    } else {
      console.log(sessionTempDir({ cwd: args.cwd ? path.resolve(args.cwd) : process.cwd() }));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

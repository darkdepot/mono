#!/usr/bin/env node
// Temporary macOS user-domain (gui/<uid>) launchd operation agent (T5 / MONO-992).
// Lives ONLY for the duration of an update/rollback (from first lock until `collected`,
// closed operation, or `rollback-incomplete`). Never uses ~/Library/LaunchAgents, sudo,
// or login autostart. Accepts NO new tag and NEVER calls a model directly — only spawns
// the copied verified installer in its own process group with gapless pack-install.lock handoff.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { spawn, spawnSync } from 'node:child_process';
import {
  atomicJson,
  canonical,
  createLockFileAtomically,
  currentBootUuid,
  durableDirectory,
  isMain,
  lockTreeDead,
  processGroupOf,
  processStart,
  processTable,
  readJson,
  reclaimLock,
  redactSecrets,
  sanitizeUrlCredentials,
  syncDir,
  transferLock,
  verifyOwnedLock,
  withLock,
} from './runtime.mjs';
import { probeLoginStatus } from './login-preflight.mjs';
import {
  closeOperation,
  evaluateActiveWindow,
  isOperationDeadReadOnly,
  nextRollbackPublicationNumber,
  preserveRollbackOrigin,
  readMonotonicClock,
  readOperation,
  readOperationById,
  recordRollbackIntent,
  resolveCrashRecoveryAction,
  updateOperation,
} from './workbench-operation.mjs';
import {
  hasValidAdoption,
  locateSessionJournal,
  operationPath,
  readPublication,
  readRegularFile,
  readU4Bundle,
  recordAdoption,
  validId,
  verifyU4Chain,
} from './workbench-publication.mjs';
import { profileDir, readyProfiles, validProfile } from './workbench-profiles.mjs';
import { finishPostDecisionFinalization } from './workbench-holders.mjs';

export const AGENT_THROTTLE_INTERVAL_S = 1;
export const AGENT_READY_TIMEOUT_MS = 60_000;
export const AGENT_FIRST_LOCK_WINDOW_MS = 30_000;
export const AGENT_PULSE_TIMEOUT_S = 30n;
export const AGENT_PULSE_INTERVAL_MS = 10_000;
export const AGENT_LOG_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB rolling operation log cap
export const KILL_FAIL_WARN_INTERVAL_S = 60; // throttle repeated killGroupFn failures to <= 1/min per step+reason
export const CHILD_STALL_POLL_INTERVAL_MS = 5_000;
export const INSTALLER_STEP_WARN_TIMEOUT_S = 600; // 10 minutes soft step threshold (warning only)
export const INSTALLER_NO_PROGRESS_TIMEOUT_S = 1800n; // 30 minutes active (awake) time on U2 clock without progress
export const INSTALLER_HEARTBEAT_INTERVAL_MS = 15_000;
export const AGENT_COMMAND_TIMEOUT_S = BigInt(INSTALLER_STEP_WARN_TIMEOUT_S);
export const INSTALLER_STEP_LIMITS_S = Object.freeze({
  locks: INSTALLER_STEP_WARN_TIMEOUT_S,
  inspect: INSTALLER_STEP_WARN_TIMEOUT_S,
  inspectCodex: INSTALLER_STEP_WARN_TIMEOUT_S,
  inspectLocalCopies: INSTALLER_STEP_WARN_TIMEOUT_S,
  replace: INSTALLER_STEP_WARN_TIMEOUT_S,
  fresh: INSTALLER_STEP_WARN_TIMEOUT_S,
  pointer: INSTALLER_STEP_WARN_TIMEOUT_S,
  profileVerify: INSTALLER_STEP_WARN_TIMEOUT_S,
  verifyDrain: INSTALLER_STEP_WARN_TIMEOUT_S,
  closeDrain: INSTALLER_STEP_WARN_TIMEOUT_S,
  finalVerify: INSTALLER_STEP_WARN_TIMEOUT_S,
  readiness: INSTALLER_STEP_WARN_TIMEOUT_S,
});
export const AGENT_MAX_FAILURES = 3;
export const AGENT_MAX_RESTARTS_WITHOUT_STEP = 3;
export const AGENT_MAX_BOOTOUT_ATTEMPTS = 3;
export const AGENT_MODES = Object.freeze(['close', 'rollback', 'collect']);

const FORBIDDEN_ENV_KEYS = new Set([
  'MONO_LOGIN_PROBE_BIN',
  'MONO_FAKE_LOGIN',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'LINEAR_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
]);

const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

export function agentLabelFor(root, publicationNumber, opId) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const rootDigest = sha(realRoot).slice(0, 8);
  const pubNum = Number.isInteger(publicationNumber) && publicationNumber >= 0 ? publicationNumber : 0;
  const opShort = String(opId ?? 'op').replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 24) || 'op';
  return `com.darkdepot.mono.op.${rootDigest}.p${pubNum}.${opShort}`;
}

export function agentOpDir(root, opId) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  if (typeof opId !== 'string' || !/^[\w.-]+$/u.test(opId)) throw new Error('неверный номер операции: ' + opId);
  return path.join(realRoot, 'workbench/op', opId);
}

export function agentOutcomePath(root, opId) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  if (typeof opId !== 'string' || !/^[\w.-]+$/u.test(opId)) throw new Error('неверный номер операции: ' + opId);
  return path.join(realRoot, 'workbench/agent-outcomes', `${opId}.json`);
}

export function agentLogPath(root, opId) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  if (typeof opId !== 'string' || !/^[\w.-]+$/u.test(opId)) throw new Error('неверный номер операции: ' + opId);
  return path.join(realRoot, 'workbench/agent-logs', `${opId}.log`);
}

export function agentLeftoversPath(root) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  return path.join(realRoot, 'workbench/agent-leftovers.json');
}

function sliceUtf8Head(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

// Always redact BEFORE truncating so secrets crossing the truncation boundary can never leak a partial prefix.
export function redactAndTruncateText(rawText, { env = null, maxBytes = 256 * 1024 } = {}) {
  let safe = redactSecrets(String(rawText ?? ''), process.env);
  if (env && env !== process.env) safe = redactSecrets(safe, env);
  const { text, truncated } = sliceUtf8Head(safe, maxBytes);
  return { text: truncated ? `${text}\n...[stderr truncated]` : text, truncated };
}

// Bounded stderr collector that retains enough raw context to redact BEFORE truncating.
export function createRedactedStderrCollector({ env = null, maxOutputBytes = 256 * 1024, maxRawBytes = 4 * 1024 * 1024 } = {}) {
  const chunks = [];
  let rawBytes = 0;
  let compactedPrefix = null;
  let rawTruncated = false;
  const effectiveRawCap = Math.max(maxRawBytes, maxOutputBytes * 2);
  return {
    push(chunk) {
      if (compactedPrefix !== null) {
        rawTruncated = true;
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      chunks.push(buf);
      rawBytes += buf.length;
      if (rawBytes >= effectiveRawCap) {
        const fullRaw = Buffer.concat(chunks).toString('utf8');
        chunks.length = 0;
        compactedPrefix = redactAndTruncateText(fullRaw, { env, maxBytes: maxOutputBytes }).text;
        rawTruncated = true;
      }
    },
    finish() {
      if (compactedPrefix !== null) {
        return compactedPrefix.endsWith('...[stderr truncated]')
          ? compactedPrefix
          : `${compactedPrefix}\n...[stderr truncated]`;
      }
      if (!chunks.length) return '';
      const fullRaw = Buffer.concat(chunks).toString('utf8');
      const { text, truncated } = redactAndTruncateText(fullRaw, { env, maxBytes: maxOutputBytes });
      if (rawTruncated && !truncated) return `${text}\n...[stderr truncated]`;
      return text;
    },
  };
}

function trimLogFileFromStart(logFile, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return;
  const info = stat(logFile);
  if (!info?.isFile() || info.size <= maxBytes) return;
  const readLen = Math.min(info.size, maxBytes);
  const startOffset = info.size - readLen;
  const tail = Buffer.allocUnsafe(readLen);
  const fd = fs.openSync(logFile, 'r');
  try {
    let filled = 0;
    while (filled < readLen) {
      const n = fs.readSync(fd, tail, filled, readLen - filled, startOffset + filled);
      if (n <= 0) break;
      filled += n;
    }
    let start = 0;
    while (start < filled && (tail[start] & 0xc0) === 0x80) start += 1;
    const nl = tail.indexOf(0x0a, start);
    const sliced = nl >= 0 && nl + 1 < filled ? tail.subarray(nl + 1, filled) : tail.subarray(start, filled);
    const tmp = `${logFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, sliced, { mode: 0o600 });
    fs.renameSync(tmp, logFile);
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

export function appendAgentLog(logFile, message, { env = null, maxBytes = AGENT_LOG_MAX_BYTES } = {}) {
  try {
    let safe = redactSecrets(String(message ?? ''), process.env);
    if (env && env !== process.env) safe = redactSecrets(safe, env);
    if (!safe.trim()) return;
    durableDirectory(path.dirname(logFile));
    fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${safe}\n`, { mode: 0o600 });
    trimLogFileFromStart(logFile, maxBytes);
  } catch { /* logging must not crash agent */ }
}

function logCollectOnce(logFile, loggedKeys, key, message) {
  if (!logFile) return;
  if (loggedKeys) {
    if (loggedKeys.has(key)) return;
    loggedKeys.add(key);
  }
  appendAgentLog(logFile, message);
}

function resolveCollectProfileDirs(realRoot, home, profiles, publication) {
  const dirs = new Map();
  if (Array.isArray(profiles)) {
    for (const entry of profiles) {
      if (entry && typeof entry.name === 'string' && typeof entry.dir === 'string' && entry.dir) {
        dirs.set(entry.name, entry.dir);
      }
    }
  }
  try {
    const readyRaw = readRegularFile(path.join(realRoot, 'workbench/ready.json'));
    if (readyRaw !== null) {
      for (const entry of readyProfiles(JSON.parse(readyRaw), home)) {
        if (!dirs.has(entry.name)) dirs.set(entry.name, entry.dir);
      }
    }
  } catch { /* fallback to standard profile dirs below */ }
  const realHome = (() => { try { return fs.realpathSync(path.resolve(home)); } catch { return path.resolve(home); } })();
  for (const name of publication.profiles ?? []) {
    if (!dirs.has(name) && validProfile(name)) {
      try { dirs.set(name, profileDir(realHome, name)); } catch { /* ignore */ }
    }
  }
  return dirs;
}

const defaultCollectJournalCache = new Map();

function collectJournalSignature(journalFile, u4) {
  const info = fs.lstatSync(journalFile, { throwIfNoEntry: false, bigint: true });
  if (!info?.isFile()) return null;
  const manifestKey = `${u4?.list?.sha256 ?? ''}:${u4?.role?.sha256 ?? ''}:${Array.isArray(u4?.rules) ? u4.rules.map(r => r?.sha256 ?? '').join(',') : ''}`;
  return `${journalFile}\0${info.dev}\0${info.ino}\0${info.size}\0${info.mtimeNs}\0${info.ctimeNs}\0${manifestKey}`;
}

function cachedVerifyU4Chain(cache, cacheKey, u4, journalFile, claudeId) {
  const sig = cache ? collectJournalSignature(journalFile, u4) : null;
  const cached = sig ? cache.get(cacheKey) : null;
  if (cached && cached.sig === sig) return cached.chain;
  const chain = verifyU4Chain(u4, journalFile, claudeId);
  if (cache) {
    if (sig && !(chain.failed && /^отсутствует файл U4:/u.test(chain.reason ?? ''))) {
      cache.set(cacheKey, { sig, chain });
    } else {
      cache.delete(cacheKey);
    }
  }
  return chain;
}

// Verify completed U4 read chains during Mode 3 (`collect`) and record verified adoptions
// through the same `verifyU4Chain` + `recordAdoption` path as `workbench-probe.mjs adopt --work`.
// Broken or incomplete chains stay refused; operation.json closes only once every selected
// session holds a verified adoption record.
export function collectPublicationAdoptions({
  root,
  op = null,
  home = os.homedir(),
  profiles = [],
  readClock = null,
  logFile = null,
  loggedKeys = null,
  journalCache = defaultCollectJournalCache,
}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const currentOp = op ?? (() => { try { return readOperation(realRoot); } catch { return null; } })();
  if (!currentOp || currentOp.open !== true || currentOp.collected === true || !currentOp.readyAt) {
    return { collected: !currentOp || currentOp.open === false || currentOp.collected === true, adopted: [], failed: [], pending: [] };
  }
  let publication = null;
  try {
    publication = readPublication(realRoot, { home, mode: 'work', allowLegacyPub0: false });
  } catch {
    return { collected: false, adopted: [], failed: [], pending: [] };
  }
  if (!publication?.ready || !publication.readyAt || publication.number < 1) {
    return { collected: false, adopted: [], failed: [], pending: [] };
  }
  const pubMatches = (currentOp.publicationNumber === null && !currentOp.rollbackIntent?.publicationNumber) ||
    currentOp.publicationNumber === publication.number ||
    currentOp.rollbackIntent?.publicationNumber === publication.number;
  if (currentOp.readyAt !== publication.readyAt || !pubMatches) {
    return { collected: false, adopted: [], failed: [], pending: [] };
  }
  // MONO-1061: if a transient clock glitch left readyClock null at readyAt,
  // backfill it once the monotonic clock recovers so timed collection/adapter windows never hang.
  if (currentOp.readyClock == null) {
    const backfill = readMonotonicClock({ readClock });
    if (backfill.ok) {
      try {
        updateOperation(realRoot, currentOp.id, draft => {
          if (draft.readyClock == null) draft.readyClock = backfill.reading;
          if (!draft.bootUuid && backfill.reading?.bootUuid) draft.bootUuid = backfill.reading.bootUuid;
        });
        currentOp.readyClock = backfill.reading;
      } catch { /* retry on next tick */ }
    }
  }

  const profileDirs = resolveCollectProfileDirs(realRoot, home, profiles, publication);
  const candidates = [];
  const seen = new Set();
  const addCandidate = (profile, claudeId, selected) => {
    if (!profile || !validId(claudeId)) return;
    const key = `${profile}:${claudeId}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ profile, claudeId, selected });
  };

  if (Array.isArray(currentOp.selected?.sessions) && currentOp.selected.sessions.length) {
    for (const s of currentOp.selected.sessions) {
      if (s?.profile && s?.claudeId) addCandidate(s.profile, s.claudeId, true);
    }
  } else if (Array.isArray(currentOp.selected?.sessionIds) && currentOp.selected.sessionIds.length) {
    for (const sid of currentOp.selected.sessionIds) {
      for (const prof of publication.profiles ?? []) addCandidate(prof, sid, true);
    }
  }
  // Also scan prepared U4 bundles for unloaded known orchestrators that wake up during collection.
  for (const prof of publication.profiles ?? []) {
    if (!validProfile(prof)) continue;
    const profDir = path.join(realRoot, 'workbench/publications', String(publication.number), prof);
    if (!stat(profDir)?.isDirectory()) continue;
    for (const entry of fs.readdirSync(profDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !validId(entry.name)) continue;
      if (stat(path.join(profDir, entry.name, 'manifest.json'))?.isFile()) {
        addCandidate(prof, entry.name, false);
      }
    }
  }

  const adopted = [];
  const failed = [];
  const pending = [];
  const cachePrefix = `${realRoot}\0${publication.number}\0`;
  const activeCacheKeys = new Set();
  const journalFor = (profile, claudeId) => {
    const dir = profileDirs.get(profile);
    return dir ? locateSessionJournal(dir, claudeId) : null;
  };
  const hasCachedValidAdoption = (profile, claudeId, journalFile) => {
    if (!hasValidAdoption({ root: realRoot, publication, profile, claudeId })) return false;
    if (!journalFile) return true;
    let u4 = null;
    try { u4 = readU4Bundle(realRoot, publication.number, profile, claudeId); }
    catch { return false; }
    if (!u4) return false;
    const cacheKey = `${cachePrefix}${profile}\0${claudeId}`;
    activeCacheKeys.add(cacheKey);
    return cachedVerifyU4Chain(journalCache, cacheKey, u4, journalFile, claudeId).complete === true;
  };
  for (const cand of candidates) {
    const { profile, claudeId, selected } = cand;
    const configDir = profileDirs.get(profile);
    if (!configDir) {
      if (hasValidAdoption({ root: realRoot, publication, profile, claudeId })) continue;
      if (selected) pending.push({ profile, claudeId, reason: 'не найдена папка профиля' });
      continue;
    }
    const journalFile = locateSessionJournal(configDir, claudeId);
    if (!journalFile) {
      if (hasValidAdoption({ root: realRoot, publication, profile, claudeId })) continue;
      if (selected) pending.push({ profile, claudeId, reason: 'отсутствует журнал главного чата' });
      continue;
    }
    if (hasCachedValidAdoption(profile, claudeId, journalFile)) continue;
    let u4 = null;
    try {
      u4 = readU4Bundle(realRoot, publication.number, profile, claudeId);
    } catch (error) {
      failed.push({ profile, claudeId, reason: error.message });
      logCollectOnce(logFile, loggedKeys, `u4-err:${profile}:${claudeId}:${error.message}`, `collect U4 error ${profile}/${claudeId}: ${error.message}`);
      continue;
    }
    if (!u4) {
      if (selected) {
        const reason = 'нет подготовленного списка U4 для этой сессии и публикации';
        failed.push({ profile, claudeId, reason });
        logCollectOnce(logFile, loggedKeys, `u4-missing:${profile}:${claudeId}`, `collect missing U4 ${profile}/${claudeId}`);
      }
      continue;
    }
    const cacheKey = `${cachePrefix}${profile}\0${claudeId}`;
    activeCacheKeys.add(cacheKey);
    const chain = cachedVerifyU4Chain(journalCache, cacheKey, u4, journalFile, claudeId);
    if (chain.complete) {
      const clk = readMonotonicClock({ readClock });
      try {
        recordAdoption({
          root: realRoot,
          publication,
          profile,
          claudeId,
          journalFile,
          clock: clk.ok ? clk.reading : null,
        });
        adopted.push({ profile, claudeId });
        if (logFile) appendAgentLog(logFile, `adopted ${profile}/${claudeId} for publication ${publication.number}`);
      } catch (error) {
        failed.push({ profile, claudeId, reason: error.message });
        logCollectOnce(logFile, loggedKeys, `adopt-err:${profile}:${claudeId}:${error.message}`, `collect adopt error ${profile}/${claudeId}: ${error.message}`);
      }
    } else if (chain.failed) {
      failed.push({ profile, claudeId, reason: chain.reason });
      logCollectOnce(logFile, loggedKeys, `u4-fail:${profile}:${claudeId}:${chain.reason}`, `collect U4 refused ${profile}/${claudeId}: ${chain.reason}`);
    } else {
      pending.push({ profile, claudeId, next: chain.next, nextIndex: chain.nextIndex });
    }
  }

  let latest = (() => { try { return readOperation(realRoot); } catch { return null; } })();
  if (latest && latest.id === currentOp.id && latest.open === true && latest.phase === 'collecting' &&
      !latest.collected && latest.readyAt === publication.readyAt) {
    const selectedSessions = Array.isArray(latest.selected?.sessions) && latest.selected.sessions.length
      ? latest.selected.sessions
      : null;
    const selectedIds = !selectedSessions && Array.isArray(latest.selected?.sessionIds) && latest.selected.sessionIds.length
      ? latest.selected.sessionIds
      : null;
    const allAdopted = selectedSessions
      ? selectedSessions.every(s => hasCachedValidAdoption(s.profile, s.claudeId, journalFor(s.profile, s.claudeId)))
      : selectedIds
        ? selectedIds.every(id => (publication.profiles ?? []).some(prof => hasCachedValidAdoption(prof, id, journalFor(prof, id))))
        : false;
    if (allAdopted) {
      closeOperation(realRoot, latest.id, {
        outcome: latest.outcome,
        exitKind: latest.exitKind ?? 'handedOver',
        collected: true,
        removeActiveFile: true,
      });
      latest = (() => { try { return readOperation(realRoot); } catch { return null; } })();
    }
  }
  const done = !latest || latest.open === false || latest.collected === true;
  if (journalCache) {
    for (const key of journalCache.keys()) {
      if (key.startsWith(cachePrefix) && (done || !activeCacheKeys.has(key))) {
        journalCache.delete(key);
      }
    }
  }
  return {
    collected: done,
    adopted,
    failed,
    pending,
  };
}

// Build strict minimal launchd environment: ONLY HOME, USER, LOGNAME, TMPDIR and PATH
// assembled from verified Node, Claude and Codex binary directories. No test hooks or API keys.
export function buildAgentEnv({
  home = os.homedir(),
  user = process.env.USER || os.userInfo().username,
  logname = process.env.LOGNAME || process.env.USER || os.userInfo().username,
  tmpdir = os.tmpdir(),
  binDirs = [],
  basePath = '/usr/bin:/bin:/usr/sbin:/sbin',
} = {}) {
  const dirs = [];
  for (const dir of [...binDirs, path.dirname(process.execPath), ...String(basePath).split(':')]) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    const resolved = path.resolve(dir);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  }
  const env = {
    HOME: path.resolve(home),
    USER: String(user),
    LOGNAME: String(logname),
    TMPDIR: path.resolve(tmpdir),
    PATH: dirs.join(':'),
  };
  for (const forbidden of FORBIDDEN_ENV_KEYS) delete env[forbidden];
  return env;
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function renderLaunchdPlist({
  label,
  args,
  env = buildAgentEnv(),
  logFile,
  workingDir = null,
  keepAlive = true,
  runAtLoad = true,
  throttleInterval = AGENT_THROTTLE_INTERVAL_S,
}) {
  const cleanEnv = {};
  for (const [k, v] of Object.entries(env ?? buildAgentEnv())) {
    if (FORBIDDEN_ENV_KEYS.has(k)) continue;
    if (!['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'PATH'].includes(k)) continue;
    cleanEnv[k] = String(v);
  }
  const argsXml = args.map(a => `    <string>${escapeXml(a)}</string>`).join('\n');
  const envXml = Object.entries(cleanEnv)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`)
    .join('\n');
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argsXml,
    '  </array>',
  ];
  if (workingDir) {
    lines.push('  <key>WorkingDirectory</key>', `  <string>${escapeXml(workingDir)}</string>`);
  }
  if (keepAlive) {
    lines.push(
      '  <key>KeepAlive</key>',
      '  <dict>',
      '    <key>SuccessfulExit</key>',
      '    <false/>',
      '  </dict>',
      '  <key>ThrottleInterval</key>',
      `  <integer>${throttleInterval}</integer>`,
    );
  }
  lines.push(
    '  <key>ProcessType</key>',
    '  <string>Interactive</string>',
    '  <key>LegacyTimers</key>',
    '  <true/>',
    '  <key>RunAtLoad</key>',
    `  <${runAtLoad ? 'true' : 'false'}/>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    envXml,
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(logFile)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(logFile)}</string>`,
    '</dict>',
    '</plist>',
    '',
  );
  return lines.join('\n');
}

// Build Apple launchd XML plist stored ONLY in opDir (mode 0o600, NEVER ~/Library/LaunchAgents).
// KeepAlive.SuccessfulExit=false, ThrottleInterval=1, ProcessType=Interactive, LegacyTimers=true,
// RunAtLoad=true, NO AbandonProcessGroup.
export function buildAgentPlist({
  label,
  nodeBin = process.execPath,
  agentScript,
  root,
  opId,
  pubNumber,
  opDir,
  manifestFile,
  env,
  logFile,
}) {
  return renderLaunchdPlist({
    label,
    args: [nodeBin, agentScript, '--root', root, '--op-id', opId, '--pub', String(pubNumber), '--op-dir', opDir, '--manifest', manifestFile],
    env,
    logFile,
    keepAlive: true,
    runAtLoad: true,
    throttleInterval: AGENT_THROTTLE_INTERVAL_S,
  });
}

function copyDirClean(src, dest, relBase, filesAcc) {
  durableDirectory(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name.endsWith('.test.mjs')) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirClean(s, d, relBase, filesAcc);
    } else if (entry.isFile()) {
      const bytes = fs.readFileSync(s);
      fs.writeFileSync(d, bytes, { mode: 0o600 });
      filesAcc[path.relative(relBase, d)] = sha(bytes);
    }
  }
}

// Copy verified release agent + rollback installer code into persistent <opDir>/bundle/
// along with signed agent-context.json (repo, config, profiles, codexHome, productsRoot)
// so readiness checks and rollback child always verify real environment access and logins.
export function stageAgentBundle({ root, opId, sourcePackRoot, context = null }) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const realPack = fs.realpathSync(path.resolve(sourcePackRoot));
  const opDir = agentOpDir(realRoot, opId);
  const bundleDir = path.join(opDir, 'bundle');
  durableDirectory(opDir);
  if (stat(bundleDir)) fs.rmSync(bundleDir, { recursive: true, force: true });
  durableDirectory(bundleDir);

  const files = {};
  const scriptsSrc = path.join(realPack, 'scripts');
  if (!stat(scriptsSrc)?.isDirectory()) throw new Error('отсутствует scripts/ в проверенном пакете ' + realPack);
  copyDirClean(scriptsSrc, path.join(bundleDir, 'scripts'), bundleDir, files);
  for (const top of ['VERSION', 'package.json']) {
    const srcFile = path.join(realPack, top);
    if (stat(srcFile)?.isFile()) {
      const bytes = fs.readFileSync(srcFile);
      const destFile = path.join(bundleDir, top);
      fs.writeFileSync(destFile, bytes, { mode: 0o600 });
      files[top] = sha(bytes);
    }
  }
  const normalizedContext = {
    schema: 1,
    root: realRoot,
    productsRoot: context?.productsRoot ? path.resolve(context.productsRoot) : path.dirname(realRoot),
    repo: context?.repo ? path.resolve(context.repo) : null,
    ...(context?.tempRepo ? { tempRepo: path.resolve(context.tempRepo) } : {}),
    ...(context?.source ? { source: sanitizeUrlCredentials(String(context.source)) } : {}),
    config: context?.config ? path.resolve(context.config) : null,
    profiles: Array.isArray(context?.profiles)
      ? context.profiles.map(p => (typeof p === 'string' ? { name: path.basename(p), dir: path.resolve(p) } : { name: p.name, dir: path.resolve(p.dir) }))
      : [],
    codexHome: context?.codexHome ? path.resolve(context.codexHome) : null,
    binDirs: Array.isArray(context?.binDirs) ? context.binDirs.map(d => path.resolve(d)) : [],
    tag: context?.tag ?? null,
    home: context?.home ? path.resolve(context.home) : os.homedir(),
  };
  const contextFile = path.join(opDir, 'agent-context.json');
  atomicJson(contextFile, normalizedContext);
  const contextSha256 = sha(fs.readFileSync(contextFile));
  syncDir(bundleDir);
  const manifest = {
    schema: 1,
    opId,
    sourcePackRoot: realPack,
    files,
    contextSha256,
    createdAt: new Date().toISOString(),
  };
  const bundleSha256 = sha(canonical({ files, contextSha256 }));
  manifest.bundleSha256 = bundleSha256;
  const manifestFile = path.join(opDir, 'bundle-manifest.json');
  atomicJson(manifestFile, manifest);
  const verified = verifyAgentBundleIntegrity(opDir, bundleSha256);
  if (!verified.ok) throw new Error('не подтверждена целостность копии агента: ' + verified.reason);
  return {
    opDir,
    bundleDir,
    manifestFile,
    contextFile,
    context: normalizedContext,
    agentScript: path.join(bundleDir, 'scripts/workbench-agent.mjs'),
    installerScript: path.join(bundleDir, 'scripts/pack-install.mjs'),
    bundleSha256,
    files,
  };
}

export function readAgentContext(opDir) {
  const raw = readRegularFile(path.join(opDir, 'agent-context.json'));
  if (raw === null) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function listRegularFilesRecursive(dir, base = dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      acc.push({ rel: path.relative(base, full), symlink: true });
    } else if (entry.isDirectory()) {
      listRegularFilesRecursive(full, base, acc);
    } else if (entry.isFile()) {
      acc.push({ rel: path.relative(base, full), full, symlink: false });
    }
  }
  return acc;
}

export function verifyAgentBundleIntegrity(opDir, expectedBundleSha256) {
  try {
    const manifestFile = path.join(opDir, 'bundle-manifest.json');
    const raw = readRegularFile(manifestFile);
    if (raw === null) return { ok: false, reason: 'отсутствует bundle-manifest.json' };
    const manifest = JSON.parse(raw);
    if (!manifest || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
      return { ok: false, reason: 'повреждён bundle-manifest.json' };
    }
    const contextRaw = readRegularFile(path.join(opDir, 'agent-context.json'));
    if (manifest.contextSha256) {
      if (contextRaw === null || sha(contextRaw) !== manifest.contextSha256) {
        return { ok: false, reason: 'не совпадает sha256 контекста агента' };
      }
    }
    const recomputedManifestSha = manifest.contextSha256
      ? sha(canonical({ files: manifest.files, contextSha256: manifest.contextSha256 }))
      : sha(canonical(manifest.files));
    if (expectedBundleSha256 && (manifest.bundleSha256 !== expectedBundleSha256 || recomputedManifestSha !== expectedBundleSha256)) {
      return { ok: false, reason: 'не совпадает sha256 программы агента' };
    }
    const bundleDir = path.join(opDir, 'bundle');
    if (!stat(bundleDir)?.isDirectory()) return { ok: false, reason: 'отсутствует папка bundle' };
    const actualList = listRegularFilesRecursive(bundleDir);
    if (actualList.some(item => item.symlink)) {
      return { ok: false, reason: 'обнаружена символическая ссылка в папке bundle' };
    }
    const actualRels = new Set(actualList.map(i => i.rel));
    const expectedRels = Object.keys(manifest.files);
    if (actualRels.size !== expectedRels.length) {
      return { ok: false, reason: 'изменился состав файлов в папке bundle' };
    }
    for (const rel of expectedRels) {
      const full = path.join(bundleDir, rel);
      const info = stat(full);
      if (!info || !info.isFile() || info.isSymbolicLink()) {
        return { ok: false, reason: 'отсутствует файл bundle: ' + rel };
      }
      const actualSha = sha(fs.readFileSync(full));
      if (actualSha !== manifest.files[rel]) {
        return { ok: false, reason: 'не совпадает sha256 файла ' + rel };
      }
    }
    return { ok: true, bundleSha256: recomputedManifestSha, manifest };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

// Default launchctl runner (macOS gui/<uid>). Injectable in tests.
export function defaultLaunchctl(args, { timeoutMs = 10_000 } = {}) {
  if (process.platform !== 'darwin') {
    return { ok: false, status: 1, stdout: '', stderr: 'launchctl доступен только на macOS' };
  }
  const res = spawnSync('/bin/launchctl', args, {
    encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.error?.message || (res.stderr ?? ''),
  };
}

// Pre-first-lock readiness checks inside agent environment:
// 1) U2 monotonic clock, 2) bundle SHA-256, 3) stale locks, 4) opDir write,
// 5) repo & Mono config readability (Documents/TCC), 6) read-only probeLoginStatus
// (no refresh, no model call) for every Claude profile & Codex requiring strict `true`,
// 7) wait > ThrottleInterval (1 s) before writing ready-mark.json.
export async function runAgentReadinessChecks({
  root,
  opId,
  pubNumber,
  opDir,
  bundleSha256,
  repo = undefined,
  config = undefined,
  profiles = undefined,
  codexHome = undefined,
  productsRoot = undefined,
  allowEmptyProfiles = false,
  env = process.env,
  readClock = null,
  checkStaleLocks = null,
  loginProbe = probeLoginStatus,
  throttleWaitMs = AGENT_THROTTLE_INTERVAL_S * 1000 + 50,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = Date.now,
}) {
  const startedMs = now();
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const op = readOperation(realRoot);
  if (!op || op.id !== opId || op.root !== realRoot) {
    return { ok: false, reason: 'чужой корень или номер операции' };
  }
  if (Number.isInteger(pubNumber) && op.publicationNumber !== null && op.publicationNumber !== pubNumber) {
    return { ok: false, reason: 'чужой номер публикации' };
  }
  const integrity = verifyAgentBundleIntegrity(opDir, bundleSha256);
  if (!integrity.ok) {
    return { ok: false, reason: integrity.reason };
  }
  const ctx = readAgentContext(opDir) ?? {};
  const effectiveRepo = repo !== undefined ? repo : (ctx.repo ?? null);
  const effectiveConfig = config !== undefined ? config : (ctx.config ?? null);
  const effectiveProfiles = profiles !== undefined ? profiles : (ctx.profiles ?? []);
  const effectiveCodexHome = codexHome !== undefined ? codexHome : (ctx.codexHome ?? null);
  const effectiveProductsRoot = productsRoot !== undefined ? productsRoot : (ctx.productsRoot ?? op.productsRoot ?? path.dirname(realRoot));

  const clock = readMonotonicClock({ readClock });
  if (!clock.ok) {
    return { ok: false, reason: 'не читаются часы U2: ' + clock.reason };
  }
  if (typeof checkStaleLocks === 'function') {
    const lockRes = checkStaleLocks();
    if (!lockRes || lockRes.ok !== true) {
      return { ok: false, reason: lockRes?.reason ?? 'обнаружен неснятый старый замок' };
    }
  } else {
    // Check pack-install.lock at productsRoot (dirname(root)) for live/unproven foreign holders.
    const installLock = path.join(effectiveProductsRoot, 'pack-install.lock');
    if (stat(installLock)) {
      try {
        const held = readJson(installLock);
        if (held?.operationId !== opId && !lockTreeDead(held)) {
          return { ok: false, reason: 'обнаружен живой или неснятый pack-install.lock' };
        }
      } catch {
        return { ok: false, reason: 'не читается pack-install.lock' };
      }
    }
  }
  // Verify opDir write access.
  try {
    const probeFile = path.join(opDir, `.write-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    fs.writeFileSync(probeFile, 'ok\n', { mode: 0o600 });
    fs.unlinkSync(probeFile);
  } catch (error) {
    return { ok: false, reason: 'нет записи в папку операции: ' + error.message };
  }
  // Verify repository and Mono config readability (catches ~/Documents TCC denials under launchd).
  if (effectiveRepo) {
    try {
      if (!stat(effectiveRepo)?.isDirectory()) throw new Error('папка репозитория недоступна');
      fs.readdirSync(effectiveRepo);
    } catch (error) {
      return { ok: false, reason: 'нет доступа к репозиторию из среды агента: ' + error.message };
    }
  }
  if (effectiveConfig) {
    try {
      const raw = readRegularFile(effectiveConfig, { allowMultiLink: true });
      if (raw === null) throw new Error('файл настроек Mono не читается');
      JSON.parse(raw);
    } catch (error) {
      return { ok: false, reason: 'нет доступа к настройкам Mono из среды агента: ' + error.message };
    }
  }
  // Require at least one profile (or Codex) to be checked unless explicitly relaxed by a narrow test.
  if (!allowEmptyProfiles && effectiveProfiles.length === 0 && !effectiveCodexHome) {
    return { ok: false, reason: 'не переданы профили Claude/Codex для проверки входа агентом' };
  }
  // Read-only login checks in parallel for every Claude profile and Codex; strict `=== true` required.
  const targets = [];
  const defaultClaude = path.join(env.HOME || ctx.home || os.homedir(), '.claude');
  for (const prof of effectiveProfiles) {
    const dir = typeof prof === 'string' ? prof : prof.dir;
    const name = typeof prof === 'string' ? path.basename(prof) : (prof.name ?? path.basename(dir));
    const profEnv = { ...env };
    if (path.resolve(dir) === path.resolve(defaultClaude)) delete profEnv.CLAUDE_CONFIG_DIR;
    else profEnv.CLAUDE_CONFIG_DIR = dir;
    targets.push({ key: `claude:${name}`, engine: 'claude', env: profEnv });
  }
  if (effectiveCodexHome) {
    targets.push({ key: 'codex', engine: 'codex', env: { ...env, CODEX_HOME: effectiveCodexHome } });
  }
  const logins = {};
  const loginErrors = [];
  await Promise.all(targets.map(async t => {
    let status = null;
    try { status = await loginProbe(t.engine, t.env); }
    catch { status = null; }
    // Store ONLY safe boolean/enum verdict (never account details or secrets).
    const safeStatus = status === true ? true : (status === false || status === 'api-key' || status === 'missing' ? status : 'unknown');
    logins[t.key] = safeStatus;
    if (safeStatus !== true) {
      loginErrors.push(`${t.key}=${safeStatus}`);
    }
  }));
  if (loginErrors.length > 0) {
    return { ok: false, logins, reason: 'не подтверждён вход: ' + loginErrors.join(', ') };
  }

  // Must run longer than ThrottleInterval (1 s) before writing ready-mark.json
  // so launchd does not throttle the first crash restart.
  const elapsed = now() - startedMs;
  if (elapsed < throttleWaitMs) {
    await sleep(throttleWaitMs - elapsed);
  }
  const uptimeMs = now() - startedMs;
  const mark = {
    schema: 1,
    opId,
    publicationNumber: pubNumber,
    agentSha256: bundleSha256,
    pid: process.pid,
    procStart: processStart(process.pid),
    processGroup: processGroupOf(process.pid),
    bootUuid: clock.reading.bootUuid,
    logins,
    uptimeMs,
    createdAt: new Date(now()).toISOString(),
  };
  const markFile = path.join(opDir, 'ready-mark.json');
  atomicJson(markFile, mark);
  return { ok: true, mark, markFile };
}

export function verifyAgentReadyMark(opDir, {
  opId,
  pubNumber,
  expectedBundleSha256,
  expectedBootUuid = null,
  maxAgeMs = AGENT_FIRST_LOCK_WINDOW_MS,
  throttleIntervalMs = AGENT_THROTTLE_INTERVAL_S * 1000,
  now = Date.now,
} = {}) {
  const markFile = path.join(opDir, 'ready-mark.json');
  const raw = readRegularFile(markFile);
  if (raw === null) return { ok: false, missing: true, reason: 'отметка агента ещё не записана' };
  let mark;
  try { mark = JSON.parse(raw); }
  catch { return { ok: false, reason: 'повреждена отметка агента' }; }
  if (!mark || mark.schema !== 1) return { ok: false, reason: 'неверная схема отметки агента' };
  if (mark.opId !== opId) return { ok: false, reason: 'не совпадает номер операции в отметке агента' };
  if (Number.isInteger(pubNumber) && mark.publicationNumber !== pubNumber) {
    return { ok: false, reason: 'не совпадает номер публикации в отметке агента' };
  }
  if (expectedBundleSha256 && mark.agentSha256 !== expectedBundleSha256) {
    return { ok: false, reason: 'не совпадает sha256 программы в отметке агента' };
  }
  if (expectedBootUuid && mark.bootUuid !== expectedBootUuid) {
    return { ok: false, reason: 'не совпадает загрузка Mac в отметке агента' };
  }
  if (!Number.isInteger(mark.pid) || mark.pid <= 0 || !mark.procStart || !Number.isInteger(mark.processGroup) || mark.processGroup <= 0) {
    return { ok: false, reason: 'неполные данные процесса в отметке агента' };
  }
  if (typeof mark.uptimeMs !== 'number' || mark.uptimeMs <= throttleIntervalMs) {
    return { ok: false, reason: 'агент записал отметку раньше интервала перезапуска' };
  }
  const logins = mark.logins && typeof mark.logins === 'object' ? mark.logins : null;
  if (!logins || Object.values(logins).some(v => v !== true)) {
    return { ok: false, reason: 'не все входы подтверждены в отметке агента' };
  }
  const createdMs = Date.parse(mark.createdAt);
  if (!Number.isFinite(createdMs) || now() - createdMs > maxAgeMs) {
    return { ok: false, expired: true, reason: 'просрочена отметка агента (> 30 с до первого замка)' };
  }
  return { ok: true, mark };
}

// Register temporary launchd agent in gui/<uid> using plist in opDir (NEVER ~/Library/LaunchAgents),
// wait up to 60 s for valid ready-mark.json, and roll back registration cleanly on any failure.
export async function registerTemporaryAgent({
  root,
  opId,
  pubNumber,
  opDir,
  manifestFile,
  agentScript,
  bundleSha256,
  env = null,
  nodeBin = process.execPath,
  uid = process.getuid?.() ?? 0,
  launchctl = defaultLaunchctl,
  waitTimeoutMs = AGENT_READY_TIMEOUT_MS,
  throttleIntervalMs = AGENT_THROTTLE_INTERVAL_S * 1000,
  pollIntervalMs = 100,
  expectedBootUuid = null,
  now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  onBootstrapped = null,
}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const expectedOpDir = agentOpDir(realRoot, opId);
  const resolvedOpDir = path.resolve(opDir);
  if (resolvedOpDir !== expectedOpDir) {
    return { ok: false, reason: 'папка задания агента должна лежать в папке операции' };
  }
  if (resolvedOpDir.includes(`${path.sep}Library${path.sep}LaunchAgents`)) {
    return { ok: false, reason: 'запрещено размещать задание агента в ~/Library/LaunchAgents' };
  }
  const label = agentLabelFor(realRoot, pubNumber, opId);
  const logFile = agentLogPath(realRoot, opId);
  durableDirectory(path.dirname(logFile));
  const plistPath = path.join(resolvedOpDir, 'agent.plist');
  const plistXml = buildAgentPlist({
    label,
    nodeBin,
    agentScript,
    root: realRoot,
    opId,
    pubNumber,
    opDir: resolvedOpDir,
    manifestFile,
    env: env ?? buildAgentEnv(),
    logFile,
  });
  fs.writeFileSync(plistPath, plistXml, { mode: 0o600 });
  syncDir(resolvedOpDir);

  const rollbackReg = reason => {
    try { launchctl(['bootout', `gui/${uid}/${label}`]); } catch { /* best-effort */ }
    try { if (stat(plistPath)) fs.unlinkSync(plistPath); } catch { /* ignore */ }
    return { ok: false, label, plistPath, reason };
  };

  const boot = launchctl(['bootstrap', `gui/${uid}`, plistPath]);
  if (!boot?.ok) {
    return rollbackReg('отказ регистрации временного агента: ' + (boot?.stderr || `exit ${boot?.status}`));
  }
  if (typeof onBootstrapped === 'function') {
    await onBootstrapped({ label, plistPath, opDir: resolvedOpDir });
  }

  const deadline = now() + waitTimeoutMs;
  let lastReason = 'нет отметки агента за 60 с';
  while (now() <= deadline) {
    const check = verifyAgentReadyMark(resolvedOpDir, {
      opId,
      pubNumber,
      expectedBundleSha256: bundleSha256,
      expectedBootUuid,
      maxAgeMs: waitTimeoutMs,
      throttleIntervalMs,
      now,
    });
    if (check.ok) {
      return { ok: true, label, plistPath, mark: check.mark, logFile };
    }
    if (!check.missing) lastReason = check.reason;
    if (now() >= deadline) break;
    await sleep(pollIntervalMs);
  }
  return rollbackReg(lastReason);
}

// --- Pulse Watchdog (30 s active time on U2 clock, sleep-invariant, no false kill on unreadable clock) ---

export function writeAgentPulse(opDir, { pid = process.pid, procStart = processStart(process.pid), readClock = null } = {}) {
  const clock = readMonotonicClock({ readClock });
  const payload = {
    schema: 1,
    pid,
    procStart,
    clock: clock.ok ? clock.reading : null,
    updatedAt: new Date().toISOString(),
  };
  atomicJson(path.join(opDir, 'pulse.json'), payload);
  return payload;
}

// Keep pulse.json fresh while awaiting long-running recovery work (e.g. rollback child > 30 s)
// so the pulse watchdog never kills a live agent. Timer is unref'd so it never blocks exit.
export function startAgentPulseTimer(opDir, {
  intervalMs = AGENT_PULSE_INTERVAL_MS,
  pid = process.pid,
  procStart = processStart(process.pid),
  readClock = null,
} = {}) {
  if (!opDir || !stat(opDir)?.isDirectory()) return () => {};
  const beat = () => {
    try {
      if (stat(opDir)?.isDirectory()) {
        writeAgentPulse(opDir, { pid, procStart, readClock });
      }
    } catch { /* pulse refresh must not crash agent */ }
  };
  beat();
  const timer = setInterval(beat, Math.max(50, Number(intervalMs) || AGENT_PULSE_INTERVAL_MS));
  timer.unref?.();
  return () => clearInterval(timer);
}

export function installerHeartbeatPath(opDir) {
  return path.join(opDir, 'installer-heartbeat.json');
}

export function writeInstallerHeartbeat(opDir, {
  opId = null,
  pid = process.pid,
  procStart = processStart(process.pid),
  step = null,
  readClock = null,
} = {}) {
  if (!opDir) return null;
  const clock = readMonotonicClock({ readClock });
  const payload = {
    schema: 1,
    opId,
    pid,
    procStart,
    step,
    clock: clock.ok ? clock.reading : null,
    updatedAt: new Date().toISOString(),
  };
  atomicJson(installerHeartbeatPath(opDir), payload, { durable: false });
  return payload;
}

export function readInstallerHeartbeat(opDir) {
  if (!opDir) return null;
  const raw = readRegularFile(installerHeartbeatPath(opDir));
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.schema !== 1) return null;
    return parsed;
  } catch {
    return null;
  }
}

function latestClockMatchingBoot(clocks, bootUuid, expectedFreq = null) {
  let best = null;
  let bestTicks = null;
  for (const c of clocks) {
    if (!c || typeof c !== 'object' || !c.ticks || !c.freq || !c.bootUuid) continue;
    if (bootUuid && c.bootUuid !== bootUuid) continue;
    if (expectedFreq !== null && String(c.freq) !== String(expectedFreq)) continue;
    let ticks;
    try { ticks = BigInt(c.ticks); } catch { continue; }
    if (bestTicks === null || ticks > bestTicks) {
      best = c;
      bestTicks = ticks;
    }
  }
  return best;
}

function readMonitorState(opDir) {
  if (!opDir) return null;
  const raw = readRegularFile(path.join(opDir, 'monitor-state.json'));
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && parsed.schema === 1 ? parsed : null;
  } catch {
    return null;
  }
}

function writeMonitorState(opDir, state) {
  if (!opDir || !stat(opDir)?.isDirectory()) return;
  try {
    atomicJson(path.join(opDir, 'monitor-state.json'), { schema: 1, ...state }, { durable: false });
  } catch { /* best effort */ }
}

function readMatchingHeartbeat(opDir, opId, proc) {
  const rawHb = readInstallerHeartbeat(opDir);
  if (!rawHb) return null;
  if (rawHb.opId && rawHb.opId !== opId) return null;
  if (proc?.pid && rawHb.pid !== proc.pid) return null;
  if (proc?.procStart && rawHb.procStart && rawHb.procStart !== proc.procStart) return null;
  return rawHb;
}

function heartbeatFingerprint(hb) {
  return hb ? `${hb.updatedAt ?? ''}|${hb.clock?.ticks ?? ''}|${hb.step ?? ''}` : null;
}

function shouldEmitKillFailWarning(warnMap, dedupKey, clock) {
  const prev = warnMap?.[dedupKey];
  if (!prev) return true;
  if (clock?.ok && prev.clock) {
    const ev = evaluateActiveWindow({
      baseClock: prev.clock,
      lastClock: prev.clock,
      currentClock: clock.reading,
      limitSeconds: BigInt(KILL_FAIL_WARN_INTERVAL_S),
    });
    if (ev.status === 'ok') return ev.expired;
  }
  if (Number.isFinite(prev.atMs)) {
    return Date.now() - prev.atMs >= KILL_FAIL_WARN_INTERVAL_S * 1000;
  }
  return true;
}

function pruneKillFailMap(warnMap) {
  const entries = Object.entries(warnMap ?? {});
  if (entries.length <= 64) return warnMap ?? {};
  return Object.fromEntries(entries.slice(-64));
}

function operationProgressFingerprint(op) {
  return JSON.stringify({
    updatedAt: op.updatedAt ?? null,
    phase: op.phase ?? null,
    startedReplacement: Boolean(op.startedReplacement),
    publicationNumber: op.publicationNumber ?? null,
    outcome: op.outcome ?? null,
    step: op.stepDeadline?.step ?? null,
    stepTicks: op.stepDeadline?.startedClock?.ticks ?? null,
    lastProgressTicks: op.lastProgressClock?.ticks ?? null,
    lastProgressAt: op.lastProgressAt ?? null,
  });
}

export function evaluatePulseWatchdog({
  opDir,
  targetPid,
  targetProcStart,
  readClock = null,
  lastClock = null,
  timeoutSeconds = AGENT_PULSE_TIMEOUT_S,
}) {
  const raw = readRegularFile(path.join(opDir, 'pulse.json'));
  if (raw === null) return { action: 'wait', reason: 'пульс ещё не записан', clock: lastClock };
  let pulse;
  try { pulse = JSON.parse(raw); }
  catch { return { action: 'wait', reason: 'повреждён pulse.json', clock: lastClock }; }
  if (pulse.pid !== targetPid || (targetProcStart && pulse.procStart !== targetProcStart)) {
    return { action: 'exit', reason: 'сменился целевой процесс агента', clock: lastClock };
  }
  if (!pulse.clock) {
    return { action: 'wait', clockUnreadable: true, reason: 'в пульсе нет показания часов U2', clock: lastClock };
  }
  const cur = readMonotonicClock({ readClock });
  if (!cur.ok) {
    // T5 contract: unreadable U2 clock NEVER triggers timeout kill!
    return { action: 'wait', clockUnreadable: true, reason: 'часы U2 не читаются', clock: lastClock };
  }
  const ev = evaluateActiveWindow({
    baseClock: pulse.clock,
    lastClock: lastClock ?? pulse.clock,
    currentClock: cur.reading,
    limitSeconds: timeoutSeconds,
  });
  if (ev.status !== 'ok') {
    return { action: 'wait', reason: ev.reason ?? ev.status, clock: cur.reading };
  }
  if (ev.expired) {
    return { action: 'kill', reason: `нет пульса агента >= ${timeoutSeconds} с активного времени`, clock: cur.reading, activeSec: ev.activeSec };
  }
  return { action: 'ok', clock: cur.reading, activeSec: ev.activeSec };
}

// --- Safe Verified Process Group Termination ---

export function killVerifiedProcessGroup(record, bootUuid, {
  killFn = (pid, sig) => process.kill(pid, sig),
  processes = null,
  signal = 'SIGKILL',
} = {}) {
  if (!record || !Number.isInteger(record.pid) || record.pid <= 0 ||
      !record.procStart || !Number.isInteger(record.processGroup) || record.processGroup <= 0) {
    return { killed: false, reason: 'неполная запись группы процессов' };
  }
  if (record.bootUuid && bootUuid && record.bootUuid !== bootUuid) {
    return { killed: false, reason: 'другая загрузка Mac; группу не трогаю' };
  }
  const rows = (processes ? processes() : processTable({ commands: false, epochs: false }))
    .filter(r => !String(r.state ?? '').startsWith('Z'));
  const leaderAlive = rows.some(r => r.pid === record.pid && r.procStart === record.procStart);
  const members = rows.filter(r => r.group === record.processGroup);
  if (!leaderAlive && members.length === 0) {
    return { killed: false, alreadyDead: true };
  }
  // Never kill our own process group!
  if (record.processGroup === processGroupOf(process.pid)) {
    return { killed: false, reason: 'отказ завершать собственную группу процессов' };
  }
  // Only signal the group if leader matches procStart OR leader already exited and descendants remain in recorded group.
  const foreignLeader = rows.some(r => r.pid === record.pid && r.procStart !== record.procStart);
  if (foreignLeader) {
    return { killed: false, reason: 'PID переиспользован другим процессом' };
  }
  try {
    killFn(-record.processGroup, signal);
    return { killed: true, processGroup: record.processGroup };
  } catch (error) {
    if (error.code === 'ESRCH') return { killed: false, alreadyDead: true };
    return { killed: false, reason: error.message };
  }
}

// --- Failure & Restart Journal (max 3 failures; 3 restarts without new step = 1 failure) ---

export function recordAgentRunStart(opDir, currentStep) {
  const file = path.join(opDir, 'failures.json');
  let state = { schema: 1, runs: 0, failures: 0, restartsWithoutStep: 0, lastStep: null, history: [] };
  const raw = readRegularFile(file);
  if (raw !== null) {
    try { state = { ...state, ...JSON.parse(raw) }; } catch { /* reset on corrupt */ }
  }
  state.runs += 1;
  let countedFailure = false;
  if (state.lastStep !== null && state.lastStep === currentStep) {
    state.restartsWithoutStep += 1;
    if (state.restartsWithoutStep >= AGENT_MAX_RESTARTS_WITHOUT_STEP) {
      state.failures += 1;
      state.restartsWithoutStep = 0;
      countedFailure = true;
      state.history.push({ at: new Date().toISOString(), kind: 'restarts-without-step', step: currentStep });
    }
  } else {
    state.lastStep = currentStep;
    state.restartsWithoutStep = 0;
  }
  atomicJson(file, state);
  return { state, countedFailure, exhausted: state.failures >= AGENT_MAX_FAILURES };
}

export function recordAgentFailure(opDir, { kind = 'command-error', reason = '', step = null } = {}) {
  const file = path.join(opDir, 'failures.json');
  let state = { schema: 1, runs: 0, failures: 0, restartsWithoutStep: 0, lastStep: step, history: [] };
  const raw = readRegularFile(file);
  if (raw !== null) {
    try { state = { ...state, ...JSON.parse(raw) }; } catch { /* ignore */ }
  }
  state.failures += 1;
  state.restartsWithoutStep = 0;
  if (step !== null) state.lastStep = step;
  state.history.push({ at: new Date().toISOString(), kind, reason, step });
  atomicJson(file, state);
  return { state, exhausted: state.failures >= AGENT_MAX_FAILURES };
}

// --- Gapless Lock Transfer Reconciliation (ALL 7 rows of T5 «Передача замка») ---

export function reconcileTransferredLockOnChildExit({
  installLock,
  opId,
  agentHolder,
  childHolder,
  returnLockId,
  childOutcome = null,
  killChildGroup = () => ({ killed: false, alreadyDead: true }),
  isLockTreeDead = lockTreeDead,
  reclaimFn = reclaimLock,
  reacquireFn = null,
  takeoverFn = null,
  verifyPlacesFn = () => ({ ok: true }),
  reclaimOptions = {},
}) {
  // Always re-read holder right from disk — never decide from memory!
  const exists = Boolean(stat(installLock));
  const holder = exists ? (() => { try { return readJson(installLock); } catch { return null; } })() : null;

  // Case 5: Child returned lock to live agent (`returnLockId`).
  if (holder && holder.lockId === returnLockId && holder.pid === agentHolder.pid) {
    if (childOutcome === 'rolled-back' || childOutcome === 'installed') {
      return { case: 'child-returned-success', lockHeldByAgent: true, holder, countFailure: false };
    }
    return { case: 'child-returned-no-outcome', lockHeldByAgent: true, holder, countFailure: true };
  }

  // Case 3: Child died BEFORE transfer while agent stayed alive -> holder is STILL agentHolder!
  // Do NOT unlink agent's own lock; kill child group, count failure, retry same attempt.
  if (holder && holder.lockId === agentHolder.lockId && holder.pid === agentHolder.pid) {
    killChildGroup();
    return { case: 'child-died-before-transfer', lockHeldByAgent: true, holder, countFailure: true };
  }

  // Case 4 (or Case 2/7 after restart): Holder is childHolder (child died AFTER transfer or agent restarted).
  if (holder && holder.lockId === childHolder.lockId) {
    killChildGroup();
    if (!isLockTreeDead(holder)) {
      return { case: 'child-still-live', lockHeldByAgent: false, holder, countFailure: true, retryLater: true };
    }
    let newHolder = null;
    if (typeof takeoverFn === 'function') {
      // Gapless atomic in-place takeover under .reclaim (never unlink-then-create).
      newHolder = takeoverFn();
    } else {
      reclaimFn(installLock, { ...reclaimOptions, callerOperationId: opId, isLockTreeDead });
      newHolder = typeof reacquireFn === 'function' ? reacquireFn() : null;
    }
    const places = verifyPlacesFn();
    return {
      case: 'child-died-after-transfer',
      lockHeldByAgent: Boolean(newHolder),
      holder: newHolder,
      placesOk: Boolean(places?.ok),
      countFailure: true,
    };
  }

  // Case 1 or 6 (agent restarted after dying before transfer; lock still held by dead previous agent).
  if (holder && holder.operationId === opId) {
    killChildGroup();
    if (!isLockTreeDead(holder)) {
      return { case: 'prev-agent-live', lockHeldByAgent: false, holder, countFailure: false, retryLater: true };
    }
    let newHolder = null;
    if (typeof takeoverFn === 'function') {
      newHolder = takeoverFn();
    } else {
      reclaimFn(installLock, { ...reclaimOptions, callerOperationId: opId, isLockTreeDead });
      newHolder = typeof reacquireFn === 'function' ? reacquireFn() : null;
    }
    return { case: 'reclaimed-dead-op-lock', lockHeldByAgent: Boolean(newHolder), holder: newHolder, countFailure: false };
  }

  // Lock already gone (e.g. child exited after agent died and released it cleanly).
  if (!exists) {
    const newHolder = typeof reacquireFn === 'function' ? reacquireFn() : null;
    const places = verifyPlacesFn();
    return {
      case: 'lock-absent-reacquired',
      lockHeldByAgent: Boolean(newHolder),
      holder: newHolder,
      placesOk: Boolean(places?.ok),
      countFailure: childOutcome !== 'rolled-back',
    };
  }

  return { case: 'foreign-lock', lockHeldByAgent: false, holder, countFailure: true, refuse: true };
}

function releaseAgentLockIfOwned(installLock, opId, allowedLockIds = null) {
  if (!installLock || !stat(installLock)) return false;
  try {
    const held = readJson(installLock);
    if (!held || held.operationId !== opId) return false;
    if (held.pid !== process.pid) return false;
    if (Array.isArray(allowedLockIds) && !allowedLockIds.includes(held.lockId)) return false;
    fs.unlinkSync(installLock);
    syncDir(path.dirname(installLock));
    return true;
  } catch { return false; }
}

// --- Self-Cleanup (ONLY after `collected` or closed operation; bootout LAST, max 3 attempts) ---

export function cleanupAgent({
  root,
  opId,
  opDir = agentOpDir(root, opId),
  productsRoot = null,
  label,
  uid = process.getuid?.() ?? 0,
  expectedControl = null,
  launchctl = defaultLaunchctl,
  maxBootoutAttempts = AGENT_MAX_BOOTOUT_ATTEMPTS,
  outcomeSummary = null,
}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const outcomeFile = agentOutcomePath(realRoot, opId);
  const existingOutcome = (() => {
    const raw = readRegularFile(outcomeFile);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  })();

  // Refuse cleanup if operation is still open and not collected (and no prior completed outcome exists).
  const activeOp = (() => { try { return readOperation(realRoot); } catch { return null; } })();
  if (!existingOutcome && activeOp && activeOp.id === opId && activeOp.open === true && !activeOp.collected) {
    return {
      cleaned: false,
      refused: true,
      reason: 'уборка запрещена: операция открыта и сбор не завершён',
      exitCode: 0,
    };
  }

  // Verify control.json matches pre-op (preserving owner halt) before removing agent artifacts.
  const controlFile = path.join(realRoot, 'control.json');
  if (expectedControl && stat(controlFile)) {
    try {
      const currentControl = readJson(controlFile);
      if (currentControl.operationId === opId) {
        return {
          cleaned: false,
          refused: true,
          reason: 'control.json всё ещё содержит паузу этой операции',
          exitCode: 0,
        };
      }
      if (expectedControl.halt === true && currentControl.halt !== true) {
        return {
          cleaned: false,
          refused: true,
          reason: 'не сохранён прежний halt владельца в control.json',
          exitCode: 0,
        };
      }
    } catch (error) {
      return { cleaned: false, refused: true, reason: 'не читается control.json: ' + error.message, exitCode: 0 };
    }
  }

  // Step 1: Write outcome OUTSIDE opDir FIRST so a restart during cleanup sees it and only finishes bootout.
  const outcomeRecord = existingOutcome ?? {
    schema: 1,
    opId,
    label,
    outcome: outcomeSummary?.outcome ?? activeOp?.outcome ?? 'closed',
    collected: Boolean(outcomeSummary?.collected ?? activeOp?.collected ?? false),
    reason: outcomeSummary?.reason ?? activeOp?.reason ?? null,
    finishedAt: new Date().toISOString(),
  };
  durableDirectory(path.dirname(outcomeFile));
  atomicJson(outcomeFile, outcomeRecord);

  // Step 1b: Release agent's own pack-install.lock if still held by this process for this operation.
  const ctxForLock = readAgentContext(opDir) ?? {};
  const lockProductsRoot = productsRoot ?? activeOp?.productsRoot ?? ctxForLock.productsRoot ?? path.dirname(realRoot);
  releaseAgentLockIfOwned(path.join(lockProductsRoot, 'pack-install.lock'), opId);

  // Step 2: Delete plist and opDir.
  const plistPath = path.join(opDir, 'agent.plist');
  try { if (stat(plistPath)) fs.unlinkSync(plistPath); } catch { /* ignore */ }
  try { if (stat(opDir)) fs.rmSync(opDir, { recursive: true, force: true }); } catch { /* ignore */ }

  // Step 3 (LAST): launchctl bootout gui/<uid>/<label> — max 3 attempts, never infinite loop.
  const boot = bootoutLaunchdLabel(realRoot, { label, opId, uid, launchctl, maxAttempts: maxBootoutAttempts });
  if (boot.bootoutFailed) {
    atomicJson(outcomeFile, {
      ...outcomeRecord,
      bootoutFailed: true,
      bootoutAttempts: boot.attempts,
      bootoutError: boot.reason,
    });
    return {
      cleaned: false,
      bootoutFailed: true,
      attempts: boot.attempts,
      reason: boot.reason,
      outcomeFile,
      exitCode: 0,
    };
  }

  return {
    cleaned: true,
    bootoutFailed: false,
    attempts: boot.attempts,
    outcomeFile,
    exitCode: 0,
  };
}

export function bootoutLaunchdLabel(root, {
  label,
  opId = null,
  uid = process.getuid?.() ?? 0,
  launchctl = defaultLaunchctl,
  maxAttempts = AGENT_MAX_BOOTOUT_ATTEMPTS,
} = {}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  if (!label) return { cleaned: true, bootoutFailed: false, attempts: 0 };
  let bootoutOk = false;
  let attempts = 0;
  let lastError = null;
  for (let i = 1; i <= maxAttempts; i++) {
    attempts = i;
    const res = launchctl(['bootout', `gui/${uid}/${label}`]);
    const notFound = /Could not find service|No such process/i.test(`${res?.stdout ?? ''}\n${res?.stderr ?? ''}`);
    if (res?.ok || notFound) { bootoutOk = true; break; }
    lastError = res?.stderr || `launchctl bootout exit ${res?.status}`;
  }
  if (!bootoutOk) {
    const leftoversFile = agentLeftoversPath(realRoot);
    let leftovers = [];
    const rawLeft = readRegularFile(leftoversFile);
    if (rawLeft) {
      try { const parsed = JSON.parse(rawLeft); if (Array.isArray(parsed)) leftovers = parsed; } catch { /* ignore */ }
    }
    if (!leftovers.some(item => item.label === label)) {
      leftovers.push({ label, opId, uid, recordedAt: new Date().toISOString(), reason: lastError });
      atomicJson(leftoversFile, leftovers);
    }
    return { cleaned: false, bootoutFailed: true, attempts, reason: lastError };
  }
  return { cleaned: true, bootoutFailed: false, attempts };
}

// Clean any leftover agent registrations from prior failed bootout before next installer prep.
export function cleanupLeftoverAgents(root, { uid = process.getuid?.() ?? 0, launchctl = defaultLaunchctl } = {}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const leftoversFile = agentLeftoversPath(realRoot);
  const raw = readRegularFile(leftoversFile);
  if (raw === null) return { cleaned: [], remaining: [] };
  let items;
  try { items = JSON.parse(raw); } catch { return { cleaned: [], remaining: [] }; }
  if (!Array.isArray(items) || items.length === 0) return { cleaned: [], remaining: [] };
  const cleaned = [];
  const remaining = [];
  for (const item of items) {
    const res = launchctl(['bootout', `gui/${item.uid ?? uid}/${item.label}`]);
    const notFound = /Could not find service|No such process/i.test(`${res?.stdout ?? ''}\n${res?.stderr ?? ''}`);
    if (res?.ok || notFound) cleaned.push(item.label);
    else remaining.push(item);
  }
  if (remaining.length === 0) {
    try { fs.unlinkSync(leftoversFile); syncDir(path.dirname(leftoversFile)); } catch { /* ignore */ }
  } else {
    atomicJson(leftoversFile, remaining);
  }
  return { cleaned, remaining };
}

function isInsideUserLaunchAgents(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const normalized = path.resolve(filePath);
  return normalized.includes(`${path.sep}Library${path.sep}LaunchAgents${path.sep}`) ||
    normalized.endsWith(`${path.sep}Library${path.sep}LaunchAgents`);
}

function readRecordedInstallerAgent({ root = null, requestId = null, operationId = null, recorded = null } = {}) {
  if (recorded && typeof recorded === 'object' && recorded.label && recorded.plistPath) {
    return { label: String(recorded.label).trim(), plistPath: path.resolve(String(recorded.plistPath).trim()) };
  }
  if (!root) return null;
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  if (requestId) {
    const reqDir = path.join(realRoot, 'workbench/updates/requests', requestId);
    const stFile = path.join(reqDir, 'status.json');
    if (stat(stFile)?.isFile()) {
      try {
        const st = readJson(stFile);
        if (st?.label && st?.plistPath && path.resolve(st.plistPath).startsWith(path.resolve(reqDir) + path.sep)) {
          return { label: String(st.label).trim(), plistPath: path.resolve(st.plistPath) };
        }
      } catch { /* ignore unreadable status */ }
    }
  }
  if (operationId) {
    const op = (() => {
      try { return readOperationById(realRoot, operationId) ?? readOperation(realRoot); }
      catch { return null; }
    })();
    if (op?.id === operationId && op.agent?.label && op.agent?.plistPath) {
      const wbDir = path.resolve(path.join(realRoot, 'workbench'));
      const resolvedPlist = path.resolve(op.agent.plistPath);
      if (resolvedPlist.startsWith(wbDir + path.sep)) {
        return { label: String(op.agent.label).trim(), plistPath: resolvedPlist };
      }
    }
  }
  return null;
}

// Boot out and remove ONLY an agent that Mono's installer itself bootstrapped and recorded
// for this run (exact recorded label + plistPath). Never uses plist heuristics and never
// touches anything in ~/Library/LaunchAgents.
export function cleanupSelfOneShotLaunchAgent({
  env = process.env,
  root = null,
  requestId = null,
  operationId = null,
  label = null,
  recorded = null,
  uid = process.getuid?.() ?? 0,
  launchctl = defaultLaunchctl,
  maxAttempts = AGENT_MAX_BOOTOUT_ATTEMPTS,
} = {}) {
  const target = readRecordedInstallerAgent({ root, requestId, operationId, recorded });
  if (!target || !target.label || !target.plistPath) {
    return { cleaned: false, skipped: true, reason: 'no installer-recorded launchd agent for this run' };
  }
  if (isInsideUserLaunchAgents(target.plistPath)) {
    return { cleaned: false, skipped: true, label: target.label, plistPath: target.plistPath, reason: 'refusing to touch ~/Library/LaunchAgents' };
  }
  const runningLabel = (label ?? env?.MONO_INSTALL_LAUNCHD_LABEL ?? env?.XPC_SERVICE_NAME ?? '').trim();
  if (runningLabel && runningLabel !== '0' && runningLabel !== target.label) {
    return { cleaned: false, skipped: true, label: target.label, plistPath: target.plistPath, reason: 'current launchd label does not match recorded agent' };
  }
  let removedPlist = false;
  if (stat(target.plistPath)?.isFile()) {
    try {
      fs.unlinkSync(target.plistPath);
      syncDir(path.dirname(target.plistPath));
      removedPlist = true;
    } catch { /* best effort */ }
  }
  let bootout;
  if (root) {
    bootout = bootoutLaunchdLabel(root, { label: target.label, opId: requestId ?? operationId ?? target.label, uid, launchctl, maxAttempts });
  } else {
    let ok = false;
    let attempts = 0;
    let lastError = null;
    for (let i = 1; i <= maxAttempts; i++) {
      attempts = i;
      const res = launchctl(['bootout', `gui/${uid}/${target.label}`]);
      const notFound = /Could not find service|No such process/i.test(`${res?.stdout ?? ''}\n${res?.stderr ?? ''}`);
      if (res?.ok || notFound) { ok = true; break; }
      lastError = res?.stderr || `launchctl bootout exit ${res?.status}`;
    }
    bootout = { cleaned: ok, bootoutFailed: !ok, attempts, ...(lastError ? { reason: lastError } : {}) };
  }
  return { cleaned: removedPlist || bootout.cleaned, removedPlist, label: target.label, plistPath: target.plistPath, bootout };
}

// --- Core Agent Mode Dispatcher (`close`, `rollback`, `collect`; never accepts a new tag) ---

export function selectAgentMode(op) {
  if (!op) return { mode: 'noop', reason: 'операция отсутствует' };
  if (op.open === false || op.collected === true) return { mode: 'cleanup', reason: 'операция закрыта или собрана' };
  if (op.outcome === 'rollback-incomplete') return { mode: 'terminal', reason: op.reason ?? 'возврат не завершён' };
  if (op.readyAt) return { mode: 'collect', submode: 'collect-adoptions' };
  if (op.outcome === 'installed' || op.outcome === 'rolled-back') return { mode: 'collect', submode: 'finish-finalization' };
  if (op.rollbackIntent || op.startedReplacement) return { mode: 'rollback' };
  return { mode: 'close' };
}

// Execute one recovery step for the agent according to the T5 «Фазы» table.
// Strictly uses only modes `close`, `rollback`, `collect`; never takes a new tag and never calls a model directly.
export async function runAgentRecoveryStep({
  root,
  opId,
  pubNumber,
  opDir = agentOpDir(root, opId),
  bundleSha256,
  label = null,
  uid = process.getuid?.() ?? 0,
  productsRoot = null,
  productRoots = [],
  home = null,
  profiles = null,
  loggedCollectKeys = null,
  journalCache = defaultCollectJournalCache,
  countRestart = true,
  keepLockForCollect = false,
  noProgressTimeoutSeconds = INSTALLER_NO_PROGRESS_TIMEOUT_S,
  pulseIntervalMs = null,
  childMonitorIntervalMs = null,
  warnFn = null,
  readClock = null,
  launchctl = defaultLaunchctl,
  isLockTreeDead = lockTreeDead,
  killGroupFn = killVerifiedProcessGroup,
  spawnRollbackChild = null,
  finishFinalizationFn = null,
  verifyMismatchRestoreFn = null,
  collectTickFn = null,
  reclaimOptions = {},
}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const logFile = agentLogPath(realRoot, opId);

  // If persistent outcome already exists outside opDir, finish leftover cleanup only.
  if (stat(agentOutcomePath(realRoot, opId))) {
    const clean = cleanupAgent({ root: realRoot, opId, opDir, label, uid, launchctl });
    return { mode: 'cleanup', ...clean, exitCode: 0 };
  }

  // Verify bundle SHA-256 on every start BEFORE touching anything.
  const integrity = verifyAgentBundleIntegrity(opDir, bundleSha256);
  if (!integrity.ok) {
    appendAgentLog(logFile, `integrity mismatch: ${integrity.reason}`);
    try {
      const op = readOperation(realRoot);
      if (op && op.id === opId && op.open) {
        updateOperation(realRoot, opId, draft => {
          draft.reason = integrity.reason;
          draft.agentTerminal = true;
          draft.agentExitReason = integrity.reason;
        });
      }
    } catch { /* keep operation open */ }
    return { mode: 'refused', reason: integrity.reason, exitCode: 0 };
  }

  const activeOp = (() => { try { return readOperation(realRoot); } catch { return null; } })();
  // Blocker #8 fix: if active operation.json was archived/removed (e.g. clean install with 0 waiting chats),
  // look up workbench/operations/<opId>.json and run self-cleanup instead of exiting via noop!
  if (!activeOp || activeOp.id !== opId) {
    const archived = readOperationById(realRoot, opId);
    if (archived && archived.id === opId && archived.root === realRoot && (archived.open === false || archived.collected === true)) {
      const expectedControl = archived.previousControl?.[realRoot] ?? null;
      const clean = cleanupAgent({
        root: realRoot,
        opId,
        opDir,
        label: label ?? archived.agent?.label ?? agentLabelFor(realRoot, pubNumber, opId),
        uid,
        expectedControl,
        launchctl,
        outcomeSummary: { outcome: archived.outcome, collected: archived.collected },
      });
      return { mode: 'cleanup', ...clean, exitCode: 0 };
    }
    appendAgentLog(logFile, `foreign or absent operation ${opId}; exiting without changes`);
    return { mode: 'noop', reason: 'чужой корень или номер операции', exitCode: 0 };
  }
  const op = activeOp;
  if (op.root !== realRoot) {
    appendAgentLog(logFile, `foreign root for operation ${opId}; exiting without changes`);
    return { mode: 'noop', reason: 'чужой корень или номер операции', exitCode: 0 };
  }
  if (Number.isInteger(pubNumber) && op.publicationNumber !== null &&
      op.publicationNumber !== pubNumber && op.rollbackIntent?.publicationNumber !== pubNumber) {
    appendAgentLog(logFile, `foreign publication ${pubNumber}; exiting without changes`);
    return { mode: 'noop', reason: 'чужой номер публикации', exitCode: 0 };
  }

  const clock = readMonotonicClock({ readClock });
  const bootUuid = clock.ok ? clock.reading.bootUuid : currentBootUuid();
  const emitWarning = typeof warnFn === 'function'
    ? warnFn
    : msg => process.stderr.write(`${msg}\n`);

  // Check if an already-spawned rollback child (`op.child`) or the original installer (`op.installer`)
  // is still alive. On agent restart, a live rollback child must be waited on rather than starting a
  // second rollback. A slow step writes a warning and NEVER kills a live process; recovery triggers
  // ONLY when the active process is dead or has zero progress (operation update or heartbeat) for
  // the full active-time stall window (default 30 min on U2 clock).
  const childRecorded = Boolean(op.child && Number.isInteger(op.child.pid) && op.child.pid > 0);
  const childAlive = childRecorded &&
    (!op.child.bootUuid || !bootUuid || op.child.bootUuid === bootUuid) &&
    !isLockTreeDead(op.child);
  const installerDead = !op.installer ||
    ['handedOver', 'stopped', 'waiting'].includes(op.exitKind) ||
    isLockTreeDead(op.installer);

  const monitoredProc = childAlive ? op.child : (!installerDead ? op.installer : null);
  const monitoringChild = Boolean(childAlive);
  let installerStalled = false;
  let stallElapsedSec = null;
  let monitorSnapshot = null;
  if (monitoredProc) {
    if (op.waitingForHolder === true || !clock.ok) {
      return {
        mode: 'monitor',
        ...(monitoringChild ? { childAlive: true } : {}),
        reason: monitoringChild ? 'дочерний откат ещё работает' : 'установщик ещё работает',
        exitCode: 0,
      };
    }
    const rawPrevState = readMonitorState(opDir);
    const sameMonitoredProc = Boolean(
      rawPrevState && (
        rawPrevState.monitoredPid === undefined ||
        (rawPrevState.monitoredPid === monitoredProc.pid &&
          (rawPrevState.monitoredProcStart ?? null) === (monitoredProc.procStart ?? null))
      ),
    );
    const prevState = sameMonitoredProc ? rawPrevState : null;
    const hb = readMatchingHeartbeat(opDir, opId, monitoredProc);
    const opFp = operationProgressFingerprint(op);
    const hbFp = heartbeatFingerprint(hb);
    const sawProgress = Boolean(
      prevState && (
        prevState.lastOpFingerprint !== opFp ||
        (hbFp && prevState.lastHeartbeatFingerprint !== hbFp)
      ),
    );
    const diskClock = latestClockMatchingBoot(
      monitoringChild && !sameMonitoredProc
        ? [hb?.clock]
        : [op.lastProgressClock, op.stepDeadline?.startedClock, hb?.clock],
      bootUuid,
      clock.reading.freq,
    );
    const prevClock = latestClockMatchingBoot(
      [prevState?.lastProgressClock],
      bootUuid,
      clock.reading.freq,
    );
    const diskAdvanced = Boolean(
      diskClock && (!prevClock || BigInt(diskClock.ticks) > BigInt(prevClock.ticks)),
    );
    const progressClock = !prevState
      ? (diskClock ?? clock.reading)
      : diskAdvanced
        ? diskClock
        : sawProgress
          ? clock.reading
          : (latestClockMatchingBoot([prevClock, diskClock], bootUuid, clock.reading.freq) ?? clock.reading);

    const warnedSteps = Array.isArray(prevState?.warnedSteps) ? [...prevState.warnedSteps] : [];
    const killFailWarned = (prevState?.killFailWarned && typeof prevState.killFailWarned === 'object')
      ? { ...prevState.killFailWarned }
      : {};
    let stepOverdue = false;
    let stepWarning = null;
    let stepElapsedSec = null;
    let stepLimitNumber = null;
    if (op.stepDeadline?.startedClock) {
      const limitS = BigInt(op.stepDeadline.limitSeconds ?? INSTALLER_STEP_WARN_TIMEOUT_S);
      stepLimitNumber = Number(limitS);
      const ev = evaluateActiveWindow({
        baseClock: op.stepDeadline.startedClock,
        lastClock: op.stepDeadline.startedClock,
        currentClock: clock.reading,
        limitSeconds: limitS,
      });
      if (ev.status === 'ok' && ev.expired) {
        stepOverdue = true;
        stepElapsedSec = ev.activeSec;
        const stepName = op.stepDeadline.step ?? 'unknown';
        const warnKey = `${stepName}:${op.stepDeadline.startedClock.bootUuid}:${op.stepDeadline.startedClock.ticks}:${limitS}`;
        stepWarning = `предупреждение: шаг установщика ${stepName} выполняется ${Math.floor(ev.activeSec)} с (порог ${limitS} с); процесс жив, продолжаем ждать`;
        if (!warnedSteps.includes(warnKey)) {
          warnedSteps.push(warnKey);
          appendAgentLog(logFile, stepWarning);
          emitWarning(stepWarning);
        }
      }
    }

    if (progressClock) {
      const stallLimitS = BigInt(noProgressTimeoutSeconds);
      const stallEv = evaluateActiveWindow({
        baseClock: progressClock,
        lastClock: progressClock,
        currentClock: clock.reading,
        limitSeconds: stallLimitS,
      });
      if (stallEv.status === 'ok' && stallEv.expired) {
        installerStalled = true;
        stallElapsedSec = stallEv.activeSec;
      }
    }

    monitorSnapshot = {
      monitoredPid: monitoredProc.pid,
      monitoredProcStart: monitoredProc.procStart ?? null,
      lastOpFingerprint: opFp,
      lastHeartbeatFingerprint: hbFp,
      lastProgressClock: progressClock,
      warnedSteps: warnedSteps.slice(-64),
      killFailWarned: pruneKillFailMap(killFailWarned),
      updatedAt: new Date().toISOString(),
    };
    writeMonitorState(opDir, monitorSnapshot);

    if (!installerStalled) {
      return {
        mode: 'monitor',
        ...(monitoringChild ? { childAlive: true } : {}),
        reason: monitoringChild ? 'дочерний откат ещё работает' : 'установщик ещё работает',
        ...(stepOverdue ? {
          stepOverdue: true,
          warning: stepWarning,
          step: op.stepDeadline?.step ?? null,
          elapsedSeconds: stepElapsedSec,
          limitSeconds: stepLimitNumber,
        } : {}),
        exitCode: 0,
      };
    }
  }

  // Active process stalled -> kill verified process group first.
  // If killGroupFn returns killed: false (without alreadyDead: true), do NOT proceed to recovery:
  // log warning at most once per minute per (step, reason) ONLY to the agent log (no stderr duplicate)
  // and retry on the next tick.
  if (monitoredProc && installerStalled) {
    const killRes = killGroupFn({ ...monitoredProc, bootUuid: monitoredProc.bootUuid ?? op.bootUuid }, bootUuid);
    if (!killRes || (killRes.killed === false && !killRes.alreadyDead)) {
      const stepName = op.stepDeadline?.step ?? op.phase ?? 'unknown';
      const killReason = killRes?.reason ?? 'не удалось завершить группу процессов';
      const warnMsg = `предупреждение: не удалось завершить зависший процесс на шаге ${stepName} (${killReason}); восстановление отложено до следующего тика`;
      const dedupKey = `${stepName}:${killReason}`;
      const prevMap = monitorSnapshot?.killFailWarned ?? {};
      let warningLogged = false;
      if (shouldEmitKillFailWarning(prevMap, dedupKey, clock)) {
        appendAgentLog(logFile, warnMsg);
        warningLogged = true;
        if (monitorSnapshot) {
          monitorSnapshot.killFailWarned = pruneKillFailMap({
            ...prevMap,
            [dedupKey]: { clock: clock.ok ? clock.reading : null, atMs: Date.now() },
          });
          monitorSnapshot.updatedAt = new Date().toISOString();
          writeMonitorState(opDir, monitorSnapshot);
        }
      }
      return {
        mode: 'monitor',
        ...(monitoringChild ? { childAlive: true } : {}),
        killFailed: true,
        warningLogged,
        warning: warnMsg,
        reason: warnMsg,
        exitCode: 0,
      };
    }
    const stallMsg = `нет прогресса ${monitoringChild ? 'дочернего отката' : 'установщика'} ${Math.floor(stallElapsedSec)} с активного времени (порог ${noProgressTimeoutSeconds} с); запускаем восстановление`;
    appendAgentLog(logFile, stallMsg);
  }

  const chosen = selectAgentMode(op);
  if (chosen.mode === 'cleanup') {
    const expectedControl = op.previousControl?.[realRoot] ?? null;
    const clean = cleanupAgent({ root: realRoot, opId, opDir, label: label ?? op.agent?.label, uid, expectedControl, launchctl });
    return { mode: 'cleanup', ...clean, exitCode: 0 };
  }
  if (chosen.mode === 'terminal') {
    return { mode: 'terminal', outcome: op.outcome, reason: chosen.reason, exitCode: 0 };
  }

  // Blocker #5 fix: count ONLY actual process restarts (never normal polling ticks inside the same process,
  // and never overwrite a ready publication's outcome after readyAt!).
  if (countRestart) {
    const runCounter = recordAgentRunStart(opDir, `${chosen.mode}:${op.phase}:${op.rollbackIntent?.attempt ?? 0}`);
    if (runCounter.exhausted) {
      if (op.readyAt) {
        updateOperation(realRoot, opId, draft => {
          draft.reason = 'сбор остановлен: превышен предел неудач агента (3)';
          draft.failures = runCounter.state.failures;
          draft.agentTerminal = true;
          draft.agentExitReason = draft.reason;
        });
        return { mode: 'terminal', outcome: op.outcome, reason: 'превышен предел неудач агента (3) после готовности', exitCode: 0 };
      }
      updateOperation(realRoot, opId, draft => {
        draft.outcome = 'rollback-incomplete';
        draft.reason = 'возврат не завершён: превышен предел неудач агента (3)';
        draft.failures = runCounter.state.failures;
        draft.agentTerminal = true;
        draft.agentExitReason = draft.reason;
      });
      return { mode: 'terminal', outcome: 'rollback-incomplete', reason: 'превышен предел неудач агента (3)', exitCode: 0 };
    }
  }

  // Blocker #4 fix: pack-install.lock lives in productsRoot (dirname(root)), matching pack-install.mjs!
  const ctx = readAgentContext(opDir) ?? {};
  const resolvedProductsRoot = productsRoot ?? op.productsRoot ?? ctx.productsRoot ?? path.dirname(realRoot);
  const resolvedHome = home ?? ctx.home ?? op.home ?? os.homedir();
  const resolvedProfiles = Array.isArray(profiles) ? profiles : (Array.isArray(ctx.profiles) ? ctx.profiles : []);
  const installLock = path.join(resolvedProductsRoot, 'pack-install.lock');

  // Shared gapless atomic pack-install.lock helper for Mode 2 (rollback) and Mode 3 (finish-finalization).
  let agentLockFd = null;
  const closeAgentLockFd = () => {
    if (agentLockFd !== null) {
      try { fs.closeSync(agentLockFd); } catch {}
      agentLockFd = null;
    }
  };
  const acquireAgentLock = (opForLock = op) => {
    closeAgentLockFd();
    const myStart = processStart(process.pid);
    const holder = {
      pid: process.pid,
      procStart: myStart,
      processGroup: processGroupOf(process.pid),
      lockId: crypto.randomUUID(),
      operationId: opId,
      bootUuid,
      createdAt: new Date().toISOString(),
    };
    if (stat(installLock)) {
      const existing = (() => { try { return readJson(installLock); } catch { return null; } })();
      if (
        existing &&
        existing.operationId === opId &&
        existing.pid === process.pid &&
        existing.lockId &&
        (!existing.procStart || !myStart || existing.procStart === myStart)
      ) {
        try { agentLockFd = fs.openSync(installLock, 'r'); } catch { /* ignore */ }
        return existing;
      }
      // Gapless atomic in-place takeover under .reclaim: NEVER unlink-then-create!
      let taken;
      for (let tries = 0; ; tries++) {
        try {
          taken = reclaimLock(installLock, {
            ...reclaimOptions,
            callerOperationId: opId,
            operation: opForLock,
            isLockTreeDead,
            replaceWith: holder,
          });
          break;
        } catch (error) {
          if (!error.message.includes('.reclaim') || tries >= 25) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
      if (taken?.replaced) {
        agentLockFd = taken.fd;
        return taken.holder;
      }
    }
    const created = createLockFileAtomically(installLock, holder);
    agentLockFd = created.fd;
    return created.holder;
  };

  // --- Mode 1: CLOSE (installer died before first replacement) ---
  if (chosen.mode === 'close') {
    const lockFiles = [...new Set([
      installLock,
      ...productRoots.flatMap(dir => [path.join(dir, 'dispatch.lock'), path.join(dir, 'launch.lock')]),
      path.join(realRoot, 'dispatch.lock'),
      path.join(realRoot, 'launch.lock'),
    ])];
    // Restore control.json ONLY for roots whose halt carries our operationId (preserving owner halt).
    for (const [dir, prevControl] of Object.entries(op.previousControl ?? {})) {
      const cf = path.join(dir, 'control.json');
      if (!stat(cf)) continue;
      try {
        const cur = readJson(cf);
        if (cur?.operationId === opId) {
          atomicJson(cf, prevControl);
        }
      } catch { /* leave unreadable control untouched */ }
    }
    // Remove ONLY locks carrying our operationId via proven-death reclaimLock.
    for (const lf of lockFiles) {
      if (!stat(lf)) continue;
      try {
        const held = readJson(lf);
        if (held?.operationId === opId) {
          reclaimLock(lf, { ...reclaimOptions, callerOperationId: opId, operation: op, isLockTreeDead });
        }
      } catch { /* never remove foreign or live lock */ }
    }
    closeOperation(realRoot, opId, {
      outcome: 'not-installed',
      exitKind: 'stopped',
      reason: installerStalled ? 'нет прогресса установщика до начала замен' : 'установщик погиб до начала замен',
      removeActiveFile: true,
    });
    const expectedControl = op.previousControl?.[realRoot] ?? null;
    const clean = cleanupAgent({
      root: realRoot,
      opId,
      opDir,
      label: label ?? op.agent?.label,
      uid,
      expectedControl,
      launchctl,
      outcomeSummary: { outcome: 'not-installed', collected: false },
    });
    return { mode: 'close', outcome: 'not-installed', ...clean, exitCode: 0 };
  }

  // --- Mode 2: ROLLBACK (after replacement started, no outcome recorded yet) ---
  if (chosen.mode === 'rollback') {
    const targetPubNum = op.rollbackIntent?.publicationNumber ?? nextRollbackPublicationNumber(realRoot, op);
    const triggerStep = op.stepDeadline?.step ?? op.phase ?? null;
    const triggerLimit = op.stepDeadline?.limitSeconds ?? null;
    let currentOp;
    if (op.rollbackIntent) {
      currentOp = op.rollbackOrigin
        ? op
        : updateOperation(realRoot, opId, draft => {
          preserveRollbackOrigin(draft, {
            step: triggerStep,
            stepLimitSeconds: triggerLimit,
            stepElapsedSeconds: stallElapsedSec !== null ? Math.floor(stallElapsedSec) : null,
          });
        });
    } else {
      currentOp = recordRollbackIntent(realRoot, opId, {
        reason: installerStalled
          ? `нет прогресса установщика во время замены (${Math.floor(stallElapsedSec ?? 0)} с на шаге ${triggerStep ?? 'unknown'})`
          : 'гибель установщика во время замены',
        step: triggerStep,
        stepLimitSeconds: triggerLimit,
        stepElapsedSeconds: stallElapsedSec !== null ? Math.floor(stallElapsedSec) : null,
        publicationNumber: targetPubNum,
        attempt: 1,
      });
    }

    const acquireRollbackLock = () => acquireAgentLock(currentOp);

    const defaultSpawnRollbackChild = async ({ op: targetOp, agentHolder: ah, returnLockId: retId, installerScript, env: childEnv, transferToChild }) => {
      const childLockId = crypto.randomUUID();
      const rawEffectiveSource = targetOp.packSource ?? ctx.source ?? null;
      const effectiveSource = rawEffectiveSource ? sanitizeUrlCredentials(rawEffectiveSource) : null;
      const tempRepoPath = targetOp.tempRepo ?? ctx.tempRepo ?? null;
      let repoArgs = [];
      if (ctx.repo && stat(ctx.repo)?.isDirectory()) {
        repoArgs = ['--repo', ctx.repo];
      } else if (tempRepoPath && stat(tempRepoPath)?.isDirectory()) {
        repoArgs = ['--repo', tempRepoPath, ...(effectiveSource ? ['--source', effectiveSource] : [])];
      } else if (effectiveSource) {
        repoArgs = ['--source', effectiveSource];
      }
      const childArgs = [
        installerScript,
        '--root', realRoot,
        '--products-root', resolvedProductsRoot,
        ...repoArgs,
        ...(ctx.config ? ['--config', ctx.config] : []),
        ...(ctx.codexHome ? ['--codex-home', ctx.codexHome] : []),
        '--operation-id', opId,
        '--adopted-lock-id', childLockId,
        '--agent-pid', String(ah.pid),
        '--agent-start', String(ah.procStart ?? ''),
        '--agent-group', String(ah.processGroup ?? ah.pid),
        '--return-lock-id', retId,
        '--mode', 'rollback',
        ...(targetOp.tag ? ['--tag', targetOp.tag] : []),
      ];
      const child = spawn(process.execPath, childArgs, {
        detached: true,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      const stderrCollector = createRedactedStderrCollector({ env: childEnv, maxOutputBytes: 256 * 1024 });
      child.stdout?.on('data', d => { stdout += d; });
      child.stderr?.on('data', chunk => { stderrCollector.push(chunk); });
      const childHolder = {
        pid: child.pid,
        procStart: processStart(child.pid),
        processGroup: child.pid,
        lockId: childLockId,
        operationId: opId,
        bootUuid,
      };
      try {
        updateOperation(realRoot, opId, draft => { draft.child = childHolder; });
      } catch { /* ignore if op already updated */ }
      transferToChild(childHolder);

      // Apply the same 30-min awake U2 no-progress check to the running rollback child while awaiting close/error.
      // Progress = child heartbeat (installer-heartbeat.json matching child PID/procStart) or operation.json update.
      // Hung child -> kill its verified process group (with procStart check) so lock recovery runs cleanly.
      const childSpawnClockSample = readMonotonicClock({ readClock });
      let lastChildProgressClock = childSpawnClockSample.ok ? childSpawnClockSample.reading : null;
      const initialOpSnap = (() => { try { return readOperation(realRoot); } catch { return targetOp; } })();
      let lastChildOpFp = initialOpSnap ? operationProgressFingerprint(initialOpSnap) : null;
      let lastChildHbFp = heartbeatFingerprint(readMatchingHeartbeat(opDir, opId, childHolder));
      let childHasOpUpdate = false;
      const childWarnedSteps = [];
      const childKillFailWarned = {};
      let childStalledReason = null;
      let settled = false;

      const checkChildStall = () => {
        if (settled || childStalledReason) return;
        const curClock = readMonotonicClock({ readClock });
        if (!curClock.ok) return;
        const curOp = (() => { try { return readOperation(realRoot); } catch { return null; } })();
        if (!curOp || curOp.id !== opId || curOp.open === false) return;
        if (curOp.waitingForHolder === true) return;

        const curBootUuid = curClock.reading.bootUuid;
        const hb = readMatchingHeartbeat(opDir, opId, childHolder);
        const opFp = operationProgressFingerprint(curOp);
        const hbFp = heartbeatFingerprint(hb);
        const sawOpProgress = lastChildOpFp !== null && opFp !== lastChildOpFp;
        const sawHbProgress = Boolean(hbFp && hbFp !== lastChildHbFp);
        const sawProgress = sawOpProgress || sawHbProgress;
        if (sawOpProgress) childHasOpUpdate = true;
        lastChildOpFp = opFp;
        if (hbFp) lastChildHbFp = hbFp;

        const candidateClocks = [
          hb?.clock,
          ...(childHasOpUpdate ? [curOp.lastProgressClock, curOp.stepDeadline?.startedClock] : []),
        ];
        const diskClock = latestClockMatchingBoot(candidateClocks, curBootUuid, curClock.reading.freq);
        const prevClock = latestClockMatchingBoot([lastChildProgressClock], curBootUuid, curClock.reading.freq);
        const diskAdvanced = Boolean(diskClock && (!prevClock || BigInt(diskClock.ticks) > BigInt(prevClock.ticks)));
        lastChildProgressClock = !prevClock
          ? (diskClock ?? curClock.reading)
          : diskAdvanced
            ? diskClock
            : sawProgress
              ? curClock.reading
              : prevClock;

        if (childHasOpUpdate && curOp.stepDeadline?.startedClock) {
          const limitS = BigInt(curOp.stepDeadline.limitSeconds ?? INSTALLER_STEP_WARN_TIMEOUT_S);
          const ev = evaluateActiveWindow({
            baseClock: curOp.stepDeadline.startedClock,
            lastClock: curOp.stepDeadline.startedClock,
            currentClock: curClock.reading,
            limitSeconds: limitS,
          });
          if (ev.status === 'ok' && ev.expired) {
            const stepName = curOp.stepDeadline.step ?? 'unknown';
            const warnKey = `${stepName}:${curOp.stepDeadline.startedClock.bootUuid}:${curOp.stepDeadline.startedClock.ticks}:${limitS}`;
            if (!childWarnedSteps.includes(warnKey)) {
              childWarnedSteps.push(warnKey);
              appendAgentLog(logFile, `предупреждение: шаг дочернего отката ${stepName} выполняется ${Math.floor(ev.activeSec)} с (порог ${limitS} с); процесс жив, продолжаем ждать`);
            }
          }
        }

        if (!lastChildProgressClock) return;
        const stallEv = evaluateActiveWindow({
          baseClock: lastChildProgressClock,
          lastClock: lastChildProgressClock,
          currentClock: curClock.reading,
          limitSeconds: BigInt(noProgressTimeoutSeconds),
        });
        if (stallEv.status !== 'ok' || !stallEv.expired) return;

        const killRes = killGroupFn({ ...childHolder, bootUuid: childHolder.bootUuid ?? curBootUuid }, curBootUuid);
        if (!killRes || (killRes.killed === false && !killRes.alreadyDead)) {
          const stepName = curOp.stepDeadline?.step ?? curOp.phase ?? 'rollback';
          const killReason = killRes?.reason ?? 'не удалось завершить группу процессов';
          const dedupKey = `${stepName}:${killReason}`;
          if (shouldEmitKillFailWarning(childKillFailWarned, dedupKey, curClock)) {
            childKillFailWarned[dedupKey] = { clock: curClock.reading, atMs: Date.now() };
            appendAgentLog(logFile, `предупреждение: не удалось завершить зависший дочерний откат на шаге ${stepName} (${killReason}); повторим на следующем тике`);
          }
          return;
        }
        childStalledReason = `нет прогресса дочернего отката ${Math.floor(stallEv.activeSec)} с активного времени (порог ${noProgressTimeoutSeconds} с)`;
        appendAgentLog(logFile, `${childStalledReason}; группа процесса завершена`);
      };

      return await new Promise(resolve => {
        const pollMs = Math.max(25, Number(childMonitorIntervalMs) || CHILD_STALL_POLL_INTERVAL_MS);
        const stallTimer = setInterval(checkChildStall, pollMs);
        stallTimer.unref?.();
        const finish = value => {
          if (settled) return;
          settled = true;
          clearInterval(stallTimer);
          resolve(value);
        };
        child.once('error', err => {
          appendAgentLog(logFile, `rollback child spawn error: ${err.message}`, { env: childEnv });
          finish({ outcome: 'stopped', reason: err.message, childHolder });
        });
        child.once('close', (code, signal) => {
          const safeStderr = stderrCollector.finish().trim();
          if (safeStderr) {
            appendAgentLog(logFile, `rollback child (pid ${child.pid ?? 'unknown'}, exit ${signal ?? code}) stderr:\n${safeStderr}`, { env: childEnv });
          }
          if (childStalledReason) {
            finish({ outcome: 'stopped', exitCode: code, signal, stalled: true, reason: childStalledReason, childHolder });
            return;
          }
          try {
            const parsed = JSON.parse(stdout.trim());
            if (parsed?.outcome !== 'rolled-back' || code !== 0) {
              appendAgentLog(logFile, `rollback child (pid ${child.pid ?? 'unknown'}, exit ${signal ?? code}) outcome=${parsed?.outcome ?? 'none'} reason=${parsed?.reason ?? ''}`, { env: childEnv });
            }
            finish({ ...parsed, exitCode: code, childHolder });
          } catch {
            const fallbackReason = safeStderr || `child exit ${signal ?? code}`;
            appendAgentLog(logFile, `rollback child (pid ${child.pid ?? 'unknown'}, exit ${signal ?? code}) exited without JSON result`, { env: childEnv });
            finish({ outcome: code === 0 ? 'rolled-back' : 'stopped', exitCode: code, reason: fallbackReason, childHolder });
          }
        });
      });
    };

    const agentHolder = acquireRollbackLock();
    const returnLockId = crypto.randomUUID();
    const shouldPulseDuringRollback = Boolean(
      opDir && stat(opDir)?.isDirectory() && (pulseIntervalMs !== null || stat(path.join(opDir, 'pulse.json'))),
    );
    const stopRollbackPulse = shouldPulseDuringRollback
      ? startAgentPulseTimer(opDir, { intervalMs: pulseIntervalMs ?? AGENT_PULSE_INTERVAL_MS, readClock })
      : () => {};
    try {
      let childRes;
      try {
        const runner = typeof spawnRollbackChild === 'function' ? spawnRollbackChild : defaultSpawnRollbackChild;
        const effectiveBinDirs = Array.isArray(ctx.binDirs) && ctx.binDirs.length
          ? ctx.binDirs
          : (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
        childRes = await runner({
          op: currentOp,
          installLock,
          agentHolder,
          returnLockId,
          installerScript: path.join(opDir, 'bundle/scripts/pack-install.mjs'),
          env: {
            ...buildAgentEnv({ home: resolvedHome, binDirs: effectiveBinDirs }),
            MONO_PACK_INSTALL_PARENT: String(process.pid),
          },
          transferToChild: childHolder => transferLock(installLock, { expectedLockId: agentHolder.lockId, targetHolder: childHolder }),
        });
      } catch (error) {
        const fail = recordAgentFailure(opDir, { kind: 'rollback-error', reason: error.message, step: 'rollback' });
        if (fail.exhausted) {
          releaseAgentLockIfOwned(installLock, opId, [agentHolder.lockId, returnLockId]);
          updateOperation(realRoot, opId, draft => {
            draft.outcome = 'rollback-incomplete';
            draft.reason = 'возврат не завершён: ' + error.message;
            draft.failures = fail.state.failures;
            draft.agentTerminal = true;
            draft.agentExitReason = draft.reason;
          });
          return { mode: 'rollback', outcome: 'rollback-incomplete', reason: error.message, exitCode: 0 };
        }
        // Keep agent's own lock continuously intact across non-terminal retry (never create a lockless gap!).
        return { mode: 'rollback', outcome: 'retry', failures: fail.state.failures, reason: error.message, exitCode: 1 };
      } finally {
        stopRollbackPulse();
      }

      // Active holder on rollback -> NOT a failure, agent does NOT wait: releases its own pack-install.lock,
      // writes rollback-incomplete and exits 0 (keeping pause & product locks on disk).
      if (childRes?.outcome === 'waiting' || childRes?.holderActive) {
        releaseAgentLockIfOwned(installLock, opId, [agentHolder.lockId, returnLockId]);
        const reason = childRes.reason ?? 'возврат не завершён: активный держатель';
        updateOperation(realRoot, opId, draft => {
          draft.outcome = 'rollback-incomplete';
          draft.reason = reason;
          draft.agentTerminal = true;
          draft.agentExitReason = reason;
        });
        return { mode: 'rollback', outcome: 'rollback-incomplete', holderActive: true, reason, exitCode: 0 };
      }

      const reconciled = reconcileTransferredLockOnChildExit({
        installLock,
        opId,
        agentHolder,
        childHolder: childRes?.childHolder ?? { lockId: '__none__' },
        returnLockId,
        childOutcome: childRes?.outcome ?? null,
        killChildGroup: () => childRes?.childHolder && killGroupFn({ ...childRes.childHolder, bootUuid }, bootUuid),
        isLockTreeDead,
        reacquireFn: acquireRollbackLock,
        takeoverFn: acquireRollbackLock,
        reclaimOptions,
      });

      // ONLY include lockIds actually owned by THIS live agent process (NEVER a live child's lockId!).
      const agentOwnedLockIds = [
        agentHolder.lockId,
        returnLockId,
        ...(reconciled.lockHeldByAgent && reconciled.holder?.pid === process.pid ? [reconciled.holder.lockId] : []),
      ].filter(Boolean);

      if (reconciled.countFailure) {
        const fail = recordAgentFailure(opDir, { kind: reconciled.case, reason: childRes?.reason ?? reconciled.case, step: 'rollback' });
        appendAgentLog(logFile, `rollback attempt ${fail.state.failures}/${AGENT_MAX_FAILURES} failed (${reconciled.case}): ${childRes?.reason ?? ''}`);
        if (fail.exhausted) {
          // Terminal exit 0: release ONLY if THIS agent holds the lock (never touch a live child's or foreign lock!).
          if (reconciled.lockHeldByAgent) {
            releaseAgentLockIfOwned(installLock, opId, agentOwnedLockIds);
          }
          updateOperation(realRoot, opId, draft => {
            preserveRollbackOrigin(draft);
            draft.outcome = 'rollback-incomplete';
            draft.reason = 'возврат не завершён: 3 неудачи подряд';
            draft.failures = fail.state.failures;
            draft.agentTerminal = true;
            draft.agentExitReason = draft.reason;
          });
          return { mode: 'rollback', outcome: 'rollback-incomplete', case: reconciled.case, failures: fail.state.failures, exitCode: 0 };
        }
        // Non-terminal retry: NEVER unlink the lock!
        // - child-still-live: child still holds it;
        // - child-died-before-transfer / child-died-after-transfer / child-returned-no-outcome: agent keeps continuous ownership!
        return { mode: 'rollback', outcome: 'retry', case: reconciled.case, failures: fail.state.failures, exitCode: 1 };
      }

      if (reconciled.retryLater) {
        return { mode: 'rollback', outcome: 'retry', case: reconciled.case, retryLater: true, exitCode: 1 };
      }

      // Blocker #4 (r2): never exit holding pack-install.lock after child returns it on terminal completion!
      // If rollback already closed/collected the operation (e.g. 0 waiting chats), release lock and clean up now.
      const afterRbActive = (() => { try { return readOperation(realRoot); } catch { return null; } })();
      const afterRbClosed = !afterRbActive || afterRbActive.id !== opId || afterRbActive.open === false || afterRbActive.collected === true;
      if (afterRbClosed) {
        if (reconciled.lockHeldByAgent) releaseAgentLockIfOwned(installLock, opId, agentOwnedLockIds);
        const archivedAfter = readOperationById(realRoot, opId);
        const expectedControl = (archivedAfter ?? op).previousControl?.[realRoot] ?? null;
        const clean = cleanupAgent({
          root: realRoot,
          opId,
          opDir,
          productsRoot: resolvedProductsRoot,
          label: label ?? op.agent?.label ?? agentLabelFor(realRoot, targetPubNum, opId),
          uid,
          expectedControl,
          launchctl,
          outcomeSummary: { outcome: childRes?.outcome ?? 'rolled-back', collected: Boolean(archivedAfter?.collected ?? true) },
        });
        return { mode: 'cleanup', outcome: childRes?.outcome ?? 'rolled-back', case: reconciled.case, ...clean, exitCode: 0 };
      }
      // Operation stays open in `collecting`: keep lock ONLY when daemon loop stays alive in `collect` mode.
      if (keepLockForCollect) {
        return { mode: 'collect', collected: false, outcome: childRes?.outcome ?? 'rolled-back', case: reconciled.case, exitCode: 0 };
      }
      if (reconciled.lockHeldByAgent) releaseAgentLockIfOwned(installLock, opId, agentOwnedLockIds);
      return { mode: 'rollback', outcome: childRes?.outcome ?? 'rolled-back', case: reconciled.case, exitCode: 0 };
    } finally {
      closeAgentLockFd();
    }
  }

  // --- Mode 3: COLLECT (finish interrupted finalization after outcome, then collect adoptions) ---
  if (chosen.mode === 'collect') {
    if (chosen.submode === 'finish-finalization') {
      let fin;
      let finHolder = null;
      try {
        if (typeof finishFinalizationFn === 'function') {
          fin = await finishFinalizationFn({ op, root: realRoot });
        } else {
          finHolder = acquireAgentLock(op);
          fin = await finishPostDecisionFinalization({
            root: realRoot,
            opId,
            home: ctx.home ?? os.homedir(),
            installLock,
            expectedInstallLockId: finHolder.lockId,
            isLockTreeDead,
            readClock,
            reclaimOptions,
          });
        }
      } finally {
        closeAgentLockFd();
      }
      if (fin?.generationChanged) {
        return { mode: 'noop', generationChanged: true, reason: fin.reason, exitCode: 0 };
      }
      if (fin?.controlModified) {
        if (finHolder) releaseAgentLockIfOwned(installLock, opId, [finHolder.lockId]);
        updateOperation(realRoot, opId, draft => {
          draft.reason = fin.reason;
          draft.agentTerminal = true;
          draft.agentExitReason = fin.reason;
        });
        return { mode: 'collect', outcome: op.outcome, controlModified: true, reason: fin.reason, exitCode: 0 };
      }
      if (fin?.pauseRestoreFailed) {
        if (finHolder) releaseAgentLockIfOwned(installLock, opId, [finHolder.lockId]);
        updateOperation(realRoot, opId, draft => {
          draft.outcome = 'pause-restore-failed';
          draft.reason = fin.reason ?? 'паузу вернуть не удалось';
          draft.agentTerminal = true;
          draft.agentExitReason = draft.reason;
        });
        return { mode: 'collect', outcome: 'pause-restore-failed', reason: fin.reason, exitCode: 0 };
      }
      if (fin?.mismatch) {
        // Restore any released bans first (T5/T6 «Сбой после решения»).
        if (typeof verifyMismatchRestoreFn === 'function') {
          const restored = await verifyMismatchRestoreFn({ op, root: realRoot });
          if (!restored?.ok) {
            if (finHolder) releaseAgentLockIfOwned(installLock, opId, [finHolder.lockId]);
            updateOperation(realRoot, opId, draft => {
              draft.outcome = 'pause-restore-failed';
              draft.reason = 'паузу вернуть не удалось: ' + (restored?.reason ?? '');
              draft.agentTerminal = true;
              draft.agentExitReason = draft.reason;
            });
            return { mode: 'collect', outcome: 'pause-restore-failed', exitCode: 0 };
          }
        }
        if (op.outcome === 'installed') {
          if (Array.isArray(fin.holders) && fin.holders.length > 0) {
            if (finHolder) releaseAgentLockIfOwned(installLock, opId, [finHolder.lockId]);
            updateOperation(realRoot, opId, draft => {
              draft.outcome = 'rollback-incomplete';
              draft.reason = 'возврат не завершён: держатель после восстановления запретов';
              draft.holders = fin.holders;
              draft.agentTerminal = true;
              draft.agentExitReason = draft.reason;
            });
            return { mode: 'collect', outcome: 'rollback-incomplete', holders: fin.holders, exitCode: 0 };
          }
          recordRollbackIntent(realRoot, opId, {
            reason: fin.reason ?? 'не сошлось после записи исхода',
            step: op.stepDeadline?.step ?? op.phase ?? 'final-verify',
            stepLimitSeconds: op.stepDeadline?.limitSeconds ?? null,
            publicationNumber: nextRollbackPublicationNumber(realRoot, op),
          });
          // Keep finHolder continuously intact across retry (zero gap!).
          return { mode: 'rollback', outcome: 'retry', reason: fin.reason ?? 'не сошлось после записи исхода', exitCode: 1 };
        }
        if (finHolder) releaseAgentLockIfOwned(installLock, opId, [finHolder.lockId]);
        updateOperation(realRoot, opId, draft => {
          draft.outcome = 'rollback-incomplete';
          draft.reason = 'возврат не завершён: не сошлось после записи исхода';
          draft.agentTerminal = true;
          draft.agentExitReason = draft.reason;
        });
        return { mode: 'collect', outcome: 'rollback-incomplete', exitCode: 0 };
      }
      if (finHolder && !keepLockForCollect) {
        releaseAgentLockIfOwned(installLock, opId, [finHolder.lockId]);
      }
      // If 0 waiting chats after finishing finalization, close and clean up right away!
      const afterFin = (() => { try { return readOperation(realRoot); } catch { return null; } })();
      if (afterFin && afterFin.id === opId && afterFin.readyAt && !(afterFin.selected?.sessionIds?.length)) {
        closeOperation(realRoot, opId, {
          outcome: afterFin.outcome,
          exitKind: 'handedOver',
          collected: true,
          removeActiveFile: true,
        });
      }
    }
    if (typeof collectTickFn === 'function') {
      const tick = await collectTickFn({ op: readOperation(realRoot), root: realRoot });
      if (tick?.collected) {
        const latest = readOperation(realRoot);
        const expectedControl = op.previousControl?.[realRoot] ?? null;
        const clean = cleanupAgent({
          root: realRoot,
          opId,
          opDir,
          label: label ?? op.agent?.label,
          uid,
          expectedControl,
          launchctl,
          outcomeSummary: { outcome: latest?.outcome ?? op.outcome, collected: true },
        });
        return { mode: 'collect', collected: true, ...clean, exitCode: 0 };
      }
      return { mode: 'collect', collected: false, tick, exitCode: 0 };
    }
    const currentOp = (() => { try { return readOperation(realRoot); } catch { return null; } })();
    const collectRes = currentOp
      ? collectPublicationAdoptions({
        root: realRoot,
        op: currentOp,
        home: resolvedHome,
        profiles: resolvedProfiles,
        readClock,
        logFile,
        loggedKeys: loggedCollectKeys,
        journalCache,
      })
      : { collected: true, adopted: [], failed: [], pending: [] };
    const latest = (() => { try { return readOperation(realRoot); } catch { return null; } })();
    if (!latest || latest.open === false || latest.collected === true) {
      const expectedControl = op.previousControl?.[realRoot] ?? null;
      const clean = cleanupAgent({
        root: realRoot,
        opId,
        opDir,
        label: label ?? op.agent?.label,
        uid,
        expectedControl,
        launchctl,
        outcomeSummary: { outcome: latest?.outcome ?? op.outcome, collected: true },
      });
      return {
        mode: 'collect',
        collected: true,
        adopted: collectRes.adopted,
        failed: collectRes.failed,
        pending: collectRes.pending,
        ...clean,
        exitCode: 0,
      };
    }
    return {
      mode: 'collect',
      collected: false,
      adopted: collectRes.adopted,
      failed: collectRes.failed,
      pending: collectRes.pending,
      exitCode: 0,
    };
  }

  return { mode: 'noop', exitCode: 0 };
}

// Spawn pulse watchdog child inside same launchd job (not a separate service).
export function spawnPulseWatchdogChild({ opDir, targetPid = process.pid, targetProcStart = processStart(process.pid), timeoutSeconds = Number(AGENT_PULSE_TIMEOUT_S) }) {
  const child = spawn(process.execPath, [
    new URL(import.meta.url).pathname,
    '--watchdog',
    '--op-dir', opDir,
    '--target-pid', String(targetPid),
    '--target-start', String(targetProcStart ?? ''),
    '--timeout-s', String(timeoutSeconds),
  ], {
    stdio: 'ignore',
    detached: false,
  });
  return child;
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      watchdog: { type: 'boolean', default: false },
      root: { type: 'string' },
      'op-id': { type: 'string' },
      pub: { type: 'string' },
      'op-dir': { type: 'string' },
      manifest: { type: 'string' },
      'target-pid': { type: 'string' },
      'target-start': { type: 'string' },
      'timeout-s': { type: 'string' },
    },
  });

  if (values.watchdog) {
    const targetPid = Number(values['target-pid']);
    const targetProcStart = values['target-start'] || null;
    const timeoutSeconds = BigInt(Number(values['timeout-s'] || Number(AGENT_PULSE_TIMEOUT_S)));
    let lastClock = null;
    const loop = setInterval(() => {
      const res = evaluatePulseWatchdog({
        opDir: values['op-dir'],
        targetPid,
        targetProcStart,
        lastClock,
        timeoutSeconds,
      });
      if (res.clock) lastClock = res.clock;
      if (res.action === 'exit') {
        clearInterval(loop);
        process.exit(0);
      }
      if (res.action === 'kill') {
        clearInterval(loop);
        try {
          if (!targetProcStart || processStart(targetPid) === targetProcStart) {
            process.kill(targetPid, 'SIGKILL');
          }
        } catch { /* target already gone */ }
        process.exit(0);
      }
    }, 1000);
    // Keep watchdog interval ref'd so the watchdog child stays alive until target exits or hangs!
  } else {
    // Normal launchd agent entry point.
    (async () => {
      const root = values.root;
      const opId = values['op-id'];
      const pubNumber = Number(values.pub ?? 0);
      const opDir = values['op-dir'];
      const manifestRaw = values.manifest ? readRegularFile(values.manifest) : null;
      const bundleSha256 = manifestRaw ? JSON.parse(manifestRaw).bundleSha256 : null;
      if (!root || !opId || !opDir || !bundleSha256) process.exit(0);
      const ctx = readAgentContext(opDir) ?? {};
      if (stat(agentOutcomePath(root, opId))) {
        cleanupAgent({ root, opId, opDir, label: agentLabelFor(root, pubNumber, opId) });
        process.exit(0);
      }
      if (!stat(path.join(opDir, 'ready-mark.json'))) {
        const ready = await runAgentReadinessChecks({
          root,
          opId,
          pubNumber,
          opDir,
          bundleSha256,
          repo: ctx.repo ?? null,
          config: ctx.config ?? null,
          profiles: ctx.profiles ?? [],
          codexHome: ctx.codexHome ?? null,
          productsRoot: ctx.productsRoot ?? path.dirname(root),
        });
        if (!ready.ok) process.exit(0);
      }
      writeAgentPulse(opDir);
      const stopPulseTimer = startAgentPulseTimer(opDir, { intervalMs: AGENT_PULSE_INTERVAL_MS });
      let watchdog = spawnPulseWatchdogChild({ opDir });
      const ensureWatchdog = () => {
        if (!watchdog || watchdog.exitCode !== null || watchdog.signalCode !== null) {
          watchdog = spawnPulseWatchdogChild({ opDir });
        }
      };
      let firstTick = true;
      let terminalExit = false;
      const loggedCollectKeys = new Set();
      const collectJournalCache = new Map();
      const resolvedProductsRoot = ctx.productsRoot ?? path.dirname(root);
      const daemonInstallLock = path.join(resolvedProductsRoot, 'pack-install.lock');
      try {
        for (;;) {
          writeAgentPulse(opDir);
          ensureWatchdog();
          const step = await runAgentRecoveryStep({
            root,
            opId,
            pubNumber,
            opDir,
            bundleSha256,
            label: agentLabelFor(root, pubNumber, opId),
            productsRoot: resolvedProductsRoot,
            home: ctx.home ?? os.homedir(),
            profiles: ctx.profiles ?? [],
            loggedCollectKeys,
            journalCache: collectJournalCache,
            countRestart: firstTick,
            keepLockForCollect: true,
          });
          firstTick = false;
          if (step.mode === 'monitor' || (step.mode === 'collect' && !step.collected && step.outcome !== 'rollback-incomplete' && step.outcome !== 'pause-restore-failed')) {
            await new Promise(resolve => setTimeout(resolve, 500));
            continue;
          }
          stopPulseTimer();
          try { watchdog?.kill('SIGTERM'); } catch { /* ignore */ }
          const exitCode = step.exitCode ?? 0;
          if (exitCode === 0) {
            terminalExit = true;
            releaseAgentLockIfOwned(daemonInstallLock, opId);
          }
          process.exit(exitCode);
        }
      } finally {
        stopPulseTimer();
        try { watchdog?.kill('SIGTERM'); } catch { /* ignore */ }
        // Only release lock on terminal exit 0; on crash/retry exit 1, keep dead agent's lock on disk
        // so launchd's restarted agent reclaims it via lockTreeDead with zero lockless gap!
        if (terminalExit) releaseAgentLockIfOwned(daemonInstallLock, opId);
      }
    })().catch(() => process.exit(1));
  }
}

// Operation record, U6 pub-0 atomic RENAME_SWAP / verified-copy fallback,
// rollback as publication N+1, and read-only dead-operation checks.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { evaluateClock, LIMIT_SECONDS, parseClock, sha } from './workbench-transition-proof.mjs';
import {
  atomicJson,
  canonical,
  claudeReadyDigest,
  defaultTransitionRules,
  durableDir,
  markPublicationReady,
  monoStateRoot,
  operationPath,
  preparePublication,
  prepareU4Bundle,
  publicationPath,
  readPublication,
  readRegularFile,
  syncDir,
  validId,
} from './workbench-publication.mjs';

export const OPERATION_SCHEMA = 1;
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}


// --- U2 Monotonic clock (single sysctl call, boot UUID checked first) ---

const SYSCTL_CLOCK_TIMEOUT_MS = 15_000;

function readMonotonicClockOnce(readClock) {
  if (typeof readClock === 'function') {
    try {
      const val = readClock();
      if (typeof val === 'string') return { ok: true, reading: parseClock(val) };
      if (val && typeof val === 'object' && val.ticks && val.freq && val.bootUuid) {
        return { ok: true, reading: val };
      }
      return { ok: false, reading: null, reason: 'неверный формат показания часов' };
    } catch (error) {
      return { ok: false, reading: null, reason: error.message };
    }
  }
  if (process.platform !== 'darwin') {
    return { ok: false, reading: null, reason: 'часы sysctl доступны только на macOS' };
  }
  const res = spawnSync('/usr/sbin/sysctl', [
    '-n',
    'kern.monotonicclock_usecs',
    'hw.tbfrequency',
    'kern.bootsessionuuid',
  ], { encoding: 'utf8', timeout: SYSCTL_CLOCK_TIMEOUT_MS });
  if (res.error || res.status !== 0) {
    return { ok: false, reading: null, reason: res.error?.message || res.stderr?.trim() || 'ошибка sysctl' };
  }
  try {
    return { ok: true, reading: parseClock(res.stdout) };
  } catch (error) {
    return { ok: false, reading: null, reason: error.message };
  }
}

export function readMonotonicClock({ readClock = null, retries = 0 } = {}) {
  const attempts = Number.isInteger(retries) && retries > 0 ? retries + 1 : 1;
  let last = { ok: false, reading: null, reason: 'ошибка sysctl' };
  for (let i = 0; i < attempts; i++) {
    last = readMonotonicClockOnce(readClock);
    if (last.ok) return last;
  }
  return last;
}

// Compute active elapsed ticks strictly on U2 clock.
// Sleep never consumes active time (monotonicclock_usecs pauses in sleep).
// Unload intervals pause active time ONLY when recorded by a live collector BEFORE
// the deadline (recordedByCollector === true && leftBeforeDeadline === true);
// without that collector record, unload consumes active time.
export function evaluateActiveWindow({
  baseClock,
  lastClock = null,
  currentClock,
  unloadIntervals = [],
  limitSeconds = LIMIT_SECONDS,
}) {
  const raw = evaluateClock(baseClock, lastClock ?? baseClock, currentClock, limitSeconds);
  if (raw.status !== 'ok') {
    return { ...raw, activeTicks: null, activeSec: null, expired: false };
  }
  const baseFreq = BigInt(baseClock.freq);
  const baseTicks = BigInt(baseClock.ticks);
  const curTicks = BigInt(currentClock.ticks);
  let pausedTicks = 0n;
  for (const interval of unloadIntervals) {
    if (!interval || interval.recordedByCollector !== true || interval.leftBeforeDeadline !== true) continue;
    if (!interval.leftClock || interval.leftClock.bootUuid !== baseClock.bootUuid) continue;
    if (BigInt(interval.leftClock.freq) !== baseFreq) continue;
    const leftTicks = BigInt(interval.leftClock.ticks);
    if (leftTicks < baseTicks || leftTicks > curTicks) continue;
    let endTicks = curTicks;
    if (interval.returnedClock) {
      if (interval.returnedClock.bootUuid !== baseClock.bootUuid || BigInt(interval.returnedClock.freq) !== baseFreq) continue;
      const retTicks = BigInt(interval.returnedClock.ticks);
      if (retTicks < leftTicks) continue;
      endTicks = retTicks < curTicks ? retTicks : curTicks;
    }
    pausedTicks += (endTicks - leftTicks);
  }
  const totalDelta = BigInt(raw.deltaTicks);
  const activeTicks = totalDelta > pausedTicks ? totalDelta - pausedTicks : 0n;
  const limitTicks = BigInt(limitSeconds) * baseFreq;
  return {
    status: 'ok',
    deltaTicks: totalDelta.toString(),
    pausedTicks: pausedTicks.toString(),
    activeTicks: activeTicks.toString(),
    limitTicks: limitTicks.toString(),
    activeSec: Number(activeTicks) / Number(baseFreq),
    expired: activeTicks >= limitTicks,
  };
}

// --- Single Machine Operation Record (linkSync atomic create, single writer) ---

export function readOperation(root) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const file = operationPath(realRoot);
  const raw = readRegularFile(file);
  if (raw === null) return null;
  let op;
  try { op = JSON.parse(raw); }
  catch { throw new Error('повреждена запись операции: ' + file); }
  if (!op || typeof op !== 'object' || op.schema !== OPERATION_SCHEMA || typeof op.id !== 'string' || !op.id.trim()) {
    throw new Error('неверная структура записи операции: ' + file);
  }
  return op;
}

function readLocalProcessStart(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const res = spawnSync('ps', ['-p', String(pid), '-o', 'stat=,lstart='], {
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.error || res.status !== 0) return null;
    const line = String(res.stdout ?? '').trim();
    if (!line) return null;
    const m = /^(\S+)\s+(.+)$/.exec(line);
    if (!m) return null;
    if (m[1].startsWith('Z')) return false;
    return m[2].trim() || null;
  } catch {
    return null;
  }
}

function isProcessRecordAlive(record, { isPidAlive, readProcessStart }) {
  if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 0) return false;
  if (!isPidAlive(record.pid)) return false;
  const shouldCheckStart = typeof readProcessStart === 'function' || isPidAlive === pidAlive;
  if (!shouldCheckStart) return true;
  const expectedStart = typeof record.procStart === 'string' && record.procStart.trim()
    ? record.procStart.trim()
    : null;
  if (!expectedStart) return true;
  const actual = typeof readProcessStart === 'function'
    ? readProcessStart(record.pid)
    : readLocalProcessStart(record.pid);
  if (actual === false) return false;
  if (typeof actual === 'string' && actual.trim()) {
    return actual.trim() === expectedStart;
  }
  return Boolean(isPidAlive(record.pid));
}

export function isOperationProcessDead(op, { isPidAlive = pidAlive, readProcessStart = null, currentBootUuid = null } = {}) {
  if (!op) return true;
  if (currentBootUuid && op.bootUuid && currentBootUuid !== op.bootUuid) return true;
  const alive = rec => isProcessRecordAlive(rec, { isPidAlive, readProcessStart });
  if (alive(op.agent)) return false;
  if (alive(op.child)) return false;
  // Installer explicitly recorded clean exit ('waiting' or 'stopped') before returning:
  // no live installer process remains even if an in-process caller stays alive.
  if (op.exitKind === 'waiting' || op.exitKind === 'stopped') return true;
  return !alive(op.installer);
}

function createOperationAtomic(root, op) {
  const file = operationPath(root);
  const dir = path.dirname(file);
  durableDir(dir);
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(op, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(temp, file);
    syncDir(dir);
  } finally {
    try { fs.unlinkSync(temp); } catch { /* already removed */ }
  }
  const check = readOperation(root);
  if (!check || canonical(check) !== canonical(op)) {
    throw new Error('не удалось подтвердить создание записи операции');
  }
  return check;
}

export function classifyRollbackPlaceState({ priorVerified = false, expectedVerified = false, sameVersion = false } = {}) {
  if (priorVerified) return 'returned';
  if (!sameVersion && expectedVerified) return 'still-new';
  return 'mixed';
}

export function archiveClosedOperation(root, op) {
  const historyDir = path.join(root, 'workbench/operations');
  durableDir(historyDir);
  const archiveFile = path.join(historyDir, `${op.id}.json`);
  const safeOp = typeof op?.packSource === 'string'
    ? { ...op, packSource: sanitizeOperationPackSource(op.packSource) }
    : op;
  atomicJson(archiveFile, safeOp);
  return archiveFile;
}

export function readOperationById(root, opId) {
  if (typeof opId !== 'string' || !/^[\w.-]+$/u.test(opId)) return null;
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  try {
    const active = readOperation(realRoot);
    if (active?.id === opId) return active;
  } catch { /* fall through to archive check */ }
  const archiveFile = path.join(realRoot, 'workbench/operations', `${opId}.json`);
  const raw = readRegularFile(archiveFile);
  if (raw === null) return null;
  try { return JSON.parse(raw); }
  catch { return null; }
}

// Create a new machine operation record via linkSync.
// Rejects concurrent runs with the open operation ID without mutating anything.
// If an open dead operation is `rollback-incomplete` («возврат не завершён»),
// returns { resumedIncompleteRollback: true, operation } so the next launch
// continues that rollback with the same N+1 and does NOT install its own tag.
// If a dead operation died during U5 `waiting` before any replacement or lock,
// closes it cleanly as `not-installed` and creates the new operation.
export function nextRollbackPublicationNumber(root, op = null, { home = os.homedir() } = {}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  let onDiskNum = 0;
  try {
    const pub = readPublication(realRoot, { home, mode: 'work', allowLegacyPub0: true });
    if (pub && Number.isInteger(pub.number) && pub.number >= 0) onDiskNum = pub.number;
  } catch { /* ignore unreadable publication */ }
  const opPubNum = Number.isInteger(op?.publicationNumber) ? op.publicationNumber : 0;
  const prevPubNum = Number.isInteger(op?.previousPublicationNumber) ? op.previousPublicationNumber : 0;
  const intentPubNum = Number.isInteger(op?.rollbackIntent?.publicationNumber) ? op.rollbackIntent.publicationNumber : 0;
  return Math.max(onDiskNum, opPubNum, prevPubNum, intentPubNum) + 1;
}

const OP_SECRET_QUERY_RE = /^(?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|sig|signature|token|access_token)$/i;
const OP_SECRET_KEY_RE = /(?:api[_-]?key|token|secret|passw(?:or)?d|authorization|credential|session)/i;
const OP_TOKEN_PATTERNS = [
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED]'],
  [/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g, '[REDACTED]'],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, '[REDACTED]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED]'],
  [/\blin_api_[A-Za-z0-9_-]{16,}/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.?[A-Za-z0-9_-]*/g, '[REDACTED]'],
];

// Self-contained URL credential stripper for operation.json (no runtime.mjs import so hooks/ stays standalone).
export function sanitizeOperationPackSource(rawSource) {
  if (typeof rawSource !== 'string') return null;
  const trimmed = rawSource.trim();
  if (!trimmed) return null;
  let cleaned = trimmed;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'ssh:') {
        parsed.password = '';
        if (parsed.username && parsed.username !== 'git') parsed.username = '';
      } else {
        parsed.username = '';
        parsed.password = '';
      }
      for (const [key, value] of [...parsed.searchParams.entries()]) {
        const valueLooksSecret = OP_TOKEN_PATTERNS.some(([pattern]) => {
          pattern.lastIndex = 0;
          return pattern.test(value);
        });
        if (OP_SECRET_QUERY_RE.test(key) || OP_SECRET_KEY_RE.test(key) || valueLooksSecret) {
          parsed.searchParams.delete(key);
        }
      }
      cleaned = parsed.toString();
    } catch {
      cleaned = trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*@/i, '$1');
    }
  }
  for (const [pattern, replacement] of OP_TOKEN_PATTERNS) {
    cleaned = cleaned.replace(pattern, replacement);
  }
  return cleaned;
}

export function createOperation(root, {
  id = `op-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
  tag,
  version,
  sha: releaseSha,
  mode = 'work',
  productsRoot = null,
  publicationNumber = null,
  previousPublicationNumber = null,
  profiles = [],
  installer = null,
  installerParent = null,
  bootUuid = null,
  previousControl = {},
  packRoots = {},
  adapterFiles = null,
  isPidAlive = pidAlive,
  readProcessStart = null,
  currentBootUuid = null,
  home = os.homedir(),
  tempRepo = null,
  packSource = null,
} = {}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const resolvedProductsRoot = productsRoot
    ? (stat(productsRoot)?.isDirectory() ? fs.realpathSync(productsRoot) : path.resolve(productsRoot))
    : path.dirname(realRoot);
  let resolvedPrevPubNum = previousPublicationNumber;
  if (resolvedPrevPubNum === null) {
    try {
      const curPub = readPublication(realRoot, { home, mode, allowLegacyPub0: true });
      if (curPub && Number.isInteger(curPub.number) && curPub.number >= 0) resolvedPrevPubNum = curPub.number;
    } catch { /* no prior publication */ }
  }
  const now = new Date().toISOString();
  const payload = {
    schema: OPERATION_SCHEMA,
    id,
    tag: tag ?? null,
    version: version ?? null,
    sha: releaseSha ?? null,
    root: realRoot,
    productsRoot: resolvedProductsRoot,
    mode,
    publicationNumber,
    previousPublicationNumber: resolvedPrevPubNum,
    profiles: [...profiles],
    phase: 'waiting',
    holdU3: false,
    locksTaken: false,
    startedReplacement: false,
    rollbackIntent: null,
    rollbackOrigin: null,
    exitKind: null,
    outcome: null,
    readyAt: null,
    readyClock: null,
    collected: false,
    selected: null,
    holders: [],
    waitingSinceClock: null,
    waitingReportAt: null,
    bootUuid,
    tempRepo: tempRepo ? path.resolve(tempRepo) : null,
    packSource: packSource ? sanitizeOperationPackSource(packSource) : null,
    installer: installer ?? { pid: process.pid, procStart: null, processGroup: process.pid },
    installerParent: installerParent ?? null,
    agent: null,
    agentTerminal: false,
    agentExitReason: null,
    agentBundleSha256: null,
    launchesClosed: false,
    failures: 0,
    stepDeadline: null,
    previousControl,
    packRoots,
    preOpPlacesSha256: null,
    preOpReadySha256: null,
    pub0Reserve: null,
    adapterFiles,
    open: true,
    reason: null,
    createdAt: now,
    updatedAt: now,
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const created = createOperationAtomic(realRoot, payload);
      return { created: true, resumedIncompleteRollback: false, operation: created };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = readOperation(realRoot);
      if (!existing) continue;
      if (existing.open === false) {
        archiveClosedOperation(realRoot, existing);
        fs.unlinkSync(operationPath(realRoot));
        syncDir(path.dirname(operationPath(realRoot)));
        continue;
      }
      const dead = isOperationProcessDead(existing, { isPidAlive, readProcessStart, currentBootUuid });
      // T7 (Probe 19, «Фаза отката в файле» row 4): dead operation WITH a recorded decision
      // (`installed` or `rolled-back`) and WITHOUT `readyAt` must finish finalization with 0 replacements,
      // never force a rollback or start a fresh installation!
      if (dead && !existing.readyAt && (existing.outcome === 'installed' || existing.outcome === 'rolled-back')) {
        const resumedOp = updateOperation(realRoot, existing.id, draft => {
          draft.installer = payload.installer;
          draft.installerParent = payload.installerParent ?? null;
          draft.exitKind = null;
        });
        return {
          created: false,
          resumedIncompleteRollback: false,
          resumedPostDecision: true,
          resumedDeadOperation: true,
          resumedSameTag: existing.tag === payload.tag,
          operation: resumedOp,
        };
      }
      // T7 (Probe 19, «Фаза отката в файле» row 5): dead operation WITH `readyAt` whose tag progress
      // still has no `outcome` written yet -> finish writing `progress.outcome` with 0 replacements.
      if (dead && existing.readyAt && (existing.outcome === 'installed' || existing.outcome === 'rolled-back')) {
        const tagProgFile = existing.tag ? path.join(realRoot, 'landing/install', `${existing.tag}.progress.json`) : null;
        const tagProg = (() => {
          if (!tagProgFile) return null;
          try {
            const raw = readRegularFile(tagProgFile);
            return raw === null ? null : JSON.parse(raw);
          } catch { return null; }
        })();
        if (tagProg && !tagProg.outcome) {
          const resumedOp = updateOperation(realRoot, existing.id, draft => {
            draft.installer = payload.installer;
            draft.installerParent = payload.installerParent ?? null;
          });
          return {
            created: false,
            resumedIncompleteRollback: false,
            resumedPostReadyAt: true,
            resumedDeadOperation: true,
            resumedSameTag: existing.tag === payload.tag,
            operation: resumedOp,
          };
        }
      }
      const forceRollback = dead && (
        existing.outcome === 'rollback-incomplete' ||
        Boolean(existing.rollbackIntent) ||
        (!existing.readyAt && existing.startedReplacement && payload.tag && existing.tag && existing.tag !== payload.tag)
      );
      if (forceRollback) {
        const rbPubNum = existing.rollbackIntent?.publicationNumber ?? nextRollbackPublicationNumber(realRoot, existing, { home });
        const resumedOp = updateOperation(realRoot, existing.id, draft => {
          draft.installer = payload.installer;
          draft.installerParent = payload.installerParent ?? null;
          draft.exitKind = null;
          if (!draft.rollbackIntent) {
            const initialReason = draft.reason ?? 'возврат после гибели операции';
            const initialStep = draft.stepDeadline?.step ?? draft.phase ?? null;
            const recordedAt = new Date().toISOString();
            draft.rollbackIntent = {
              reason: initialReason,
              originalReason: initialReason,
              originalStep: initialStep,
              ...(draft.stepDeadline?.limitSeconds !== undefined ? { originalStepLimitSeconds: draft.stepDeadline.limitSeconds } : {}),
              publicationNumber: rbPubNum,
              attempt: 1,
              recordedAt,
            };
          }
          preserveRollbackOrigin(draft);
          draft.phase = 'rollback';
        });
        return {
          created: false,
          resumedIncompleteRollback: true,
          resumedDeadOperation: true,
          resumedSameTag: existing.tag === payload.tag,
          operation: resumedOp,
        };
      }
      // MONO-1090: Adoption collection is removed — any legacy open operation left in
      // `collecting` (readyAt already written) is archived and closed immediately so the
      // next update proceeds without EOPOPEN.
      if (existing.phase === 'collecting' && !existing.collected) {
        const closed = {
          ...existing,
          phase: 'closed',
          open: false,
          collected: true,
          holdU3: false,
          locksTaken: false,
          launchesClosed: false,
          reason: existing.reason ?? 'сбор закрыт (принятие U4 удалено)',
          updatedAt: new Date().toISOString(),
        };
        archiveClosedOperation(realRoot, closed);
        fs.unlinkSync(operationPath(realRoot));
        syncDir(path.dirname(operationPath(realRoot)));
        continue;
      }
      if (dead && !existing.startedReplacement && !existing.rollbackIntent) {
        const closed = {
          ...existing,
          phase: 'closed',
          open: false,
          outcome: 'not-installed',
          exitKind: existing.exitKind ?? 'stopped',
          reason: existing.reason ?? 'установщик завершился до начала замен',
          updatedAt: new Date().toISOString(),
        };
        archiveClosedOperation(realRoot, closed);
        fs.unlinkSync(operationPath(realRoot));
        syncDir(path.dirname(operationPath(realRoot)));
        continue;
      }
      // Dead/interrupted operation of the SAME tag (e.g. SIGKILL mid-replace or stopped on rollback):
      // resume it cleanly under the same operation ID without losing rollback intent or phase.
      if (dead && payload.tag && existing.tag === payload.tag) {
        const resumedOp = updateOperation(realRoot, existing.id, draft => {
          draft.installer = payload.installer;
          draft.installerParent = payload.installerParent ?? null;
          draft.exitKind = null;
        });
        return {
          created: false,
          resumedIncompleteRollback: Boolean(resumedOp.rollbackIntent && resumedOp.outcome === 'rollback-incomplete'),
          resumedSameTag: true,
          operation: resumedOp,
        };
      }
      const err = new Error(`открыта операция ${existing.id} (фаза ${existing.phase}${existing.outcome ? ', исход ' + existing.outcome : ''})`);
      err.code = 'EOPOPEN';
      err.operationId = existing.id;
      err.operation = existing;
      throw err;
    }
  }
  throw new Error('не удалось создать запись операции');
}

// Single-writer mutation: checks operation ID (and optional lock verifier) before writing
// and verifies read-back after atomic replace.
export function updateOperation(root, opId, mutator, { verifyWriter = null } = {}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  if (typeof verifyWriter === 'function') verifyWriter();
  const current = readOperation(realRoot);
  if (!current) throw new Error('отсутствует запись операции ' + opId);
  if (current.id !== opId) {
    throw new Error(`не совпадает номер операции: ожидался ${opId}, записан ${current.id}`);
  }
  const draft = structuredClone(current);
  const returned = mutator(draft);
  const next = returned && typeof returned === 'object' ? returned : draft;
  next.schema = OPERATION_SCHEMA;
  next.id = opId;
  if (typeof next.packSource === 'string') {
    next.packSource = sanitizeOperationPackSource(next.packSource);
  }
  next.updatedAt = new Date().toISOString();
  const file = operationPath(realRoot);
  atomicJson(file, next);
  const readBack = readOperation(realRoot);
  if (!readBack || canonical(readBack) !== canonical(next)) {
    throw new Error('не подтверждено обратное чтение записи операции ' + opId);
  }
  return readBack;
}

export function closeOperation(root, opId, { outcome, exitKind = null, reason = null, collected = undefined, removeActiveFile = false } = {}, options = {}) {
  const updated = updateOperation(root, opId, op => {
    op.open = false;
    op.phase = 'closed';
    op.holdU3 = false;
    op.locksTaken = false;
    if (outcome !== undefined) op.outcome = outcome;
    if (exitKind !== null) op.exitKind = exitKind;
    if (reason !== null) op.reason = reason;
    if (collected !== undefined) op.collected = Boolean(collected);
  }, options);
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  archiveClosedOperation(realRoot, updated);
  if (removeActiveFile) {
    const file = operationPath(realRoot);
    if (stat(file)) {
      fs.unlinkSync(file);
      syncDir(path.dirname(file));
    }
  }
  return updated;
}

export function preserveRollbackOrigin(op, {
  reason = null,
  step = null,
  stepLimitSeconds = null,
  stepElapsedSeconds = null,
} = {}) {
  if (!op || typeof op !== 'object') return null;
  const fallbackStep = step ?? op.stepDeadline?.step ?? op.phase ?? null;
  const fallbackLimit = stepLimitSeconds ?? op.stepDeadline?.limitSeconds ?? null;
  if (op.rollbackIntent && typeof op.rollbackIntent === 'object') {
    if (op.rollbackIntent.originalReason === undefined) {
      op.rollbackIntent.originalReason = op.rollbackIntent.reason ?? reason ?? op.reason ?? 'сбой установки';
    }
    if (op.rollbackIntent.originalStep === undefined) {
      op.rollbackIntent.originalStep = op.rollbackOrigin?.step ?? fallbackStep;
    }
    if (op.rollbackIntent.originalStepLimitSeconds === undefined && fallbackLimit !== null) {
      op.rollbackIntent.originalStepLimitSeconds = fallbackLimit;
    }
    if (op.rollbackIntent.originalStepElapsedSeconds === undefined && stepElapsedSeconds !== null) {
      op.rollbackIntent.originalStepElapsedSeconds = stepElapsedSeconds;
    }
  }
  if (!op.rollbackOrigin) {
    const originReason = op.rollbackIntent?.originalReason ?? op.rollbackIntent?.reason ?? reason ?? op.reason ?? 'сбой установки';
    const originStep = op.rollbackIntent?.originalStep ?? fallbackStep;
    const originLimit = op.rollbackIntent?.originalStepLimitSeconds ?? fallbackLimit;
    const originElapsed = op.rollbackIntent?.originalStepElapsedSeconds ?? stepElapsedSeconds;
    op.rollbackOrigin = {
      reason: originReason,
      step: originStep,
      ...(originLimit !== null && originLimit !== undefined ? { stepLimitSeconds: originLimit } : {}),
      ...(originElapsed !== null && originElapsed !== undefined ? { stepElapsedSeconds: originElapsed } : {}),
      recordedAt: op.rollbackIntent?.recordedAt ?? new Date().toISOString(),
    };
  }
  return op.rollbackOrigin;
}

// Record rollback intent under pack-install.lock BEFORE touching pause, places or pointer.
// Once rollbackIntent is recorded, direction, original trigger reason/step, and N+1 publication number are immutable across crashes.
export function recordRollbackIntent(root, opId, {
  reason,
  publicationNumber,
  attempt = 1,
  step = null,
  stepLimitSeconds = null,
  stepElapsedSeconds = null,
  priorVersion = null,
  priorSha = null,
  priorPackRoots = null,
  priorReadySha256 = null,
}, options = {}) {
  return updateOperation(root, opId, op => {
    const initialStep = step ?? op.stepDeadline?.step ?? op.phase ?? null;
    const initialStepLimit = stepLimitSeconds ?? op.stepDeadline?.limitSeconds ?? null;
    if (!op.rollbackIntent) {
      const initialReason = reason ?? 'сбой установки';
      op.rollbackIntent = {
        reason: initialReason,
        originalReason: initialReason,
        originalStep: initialStep,
        ...(initialStepLimit !== null && initialStepLimit !== undefined ? { originalStepLimitSeconds: initialStepLimit } : {}),
        ...(stepElapsedSeconds !== null && stepElapsedSeconds !== undefined ? { originalStepElapsedSeconds: stepElapsedSeconds } : {}),
        publicationNumber,
        attempt,
        priorVersion,
        priorSha,
        priorPackRoots,
        priorReadySha256,
        recordedAt: new Date().toISOString(),
      };
    } else {
      preserveRollbackOrigin(op, {
        reason,
        step: initialStep,
        stepLimitSeconds: initialStepLimit,
        stepElapsedSeconds,
      });
      if (attempt > (op.rollbackIntent.attempt ?? 1)) {
        op.rollbackIntent.attempt = attempt;
      }
      if (reason && reason !== (op.rollbackIntent.originalReason ?? op.rollbackIntent.reason)) {
        op.rollbackIntent.lastFailureReason = reason;
        if (initialStep !== null) op.rollbackIntent.lastFailureStep = initialStep;
      }
    }
    preserveRollbackOrigin(op, {
      reason,
      step: initialStep,
      stepLimitSeconds: initialStepLimit,
      stepElapsedSeconds,
    });
    op.holdU3 = true;
    op.phase = 'rollback';
    op.reason = op.rollbackIntent.reason;
  }, options);
}

// Crash recovery decision table («Фаза отката в файле» + «Не сошлось после исхода»).
export function resolveCrashRecoveryAction({
  operation,
  progress = null,
  placesMatchPreOp = false,
  pointerMatchesPreOp = false,
  placesMatchTarget = false,
  pointerMatchesTarget = false,
}) {
  if (!operation) {
    if (progress?.phase === 'rollback' && progress?.outcome !== 'rolled-back') {
      return { action: 'rollback', needsReplacement: true, syncTagPhase: false, publicationNumber: null };
    }
    return { action: 'fresh-install', needsReplacement: true };
  }
  if (operation.readyAt) {
    return {
      action: 'finish-tag-outcome',
      needsReplacement: false,
      outcome: operation.outcome,
      writeTagOutcome: !progress?.outcome,
    };
  }
  if (operation.outcome === 'installed' || operation.outcome === 'rolled-back') {
    if (placesMatchTarget && pointerMatchesTarget) {
      return {
        action: 'finish-finalization',
        needsReplacement: false,
        outcome: operation.outcome,
      };
    }
    return {
      action: 'mismatch-after-outcome',
      needsReplacement: false,
      restorePauseFirst: true,
      nextAfterPause: operation.outcome === 'installed' ? 'rollback' : 'rollback-incomplete',
    };
  }
  if (operation.rollbackIntent) {
    return {
      action: 'rollback',
      needsReplacement: true,
      publicationNumber: operation.rollbackIntent.publicationNumber,
      syncTagPhase: Boolean(progress && progress.phase !== 'rollback'),
    };
  }
  if (progress?.phase === 'rollback' && progress?.outcome !== 'rolled-back') {
    return {
      action: 'rollback',
      needsReplacement: true,
      publicationNumber: (operation.publicationNumber ?? 0) + 1,
      syncTagPhase: false,
    };
  }
  if (!operation.startedReplacement && placesMatchPreOp && pointerMatchesPreOp) {
    return { action: 'close-not-installed', needsReplacement: false };
  }
  return {
    action: 'record-rollback-intent-and-rollback',
    needsReplacement: true,
    publicationNumber: (operation.publicationNumber ?? 0) + 1,
  };
}

// U11 new entry gate: blocks entering orchestrator role from first lock until readyAt,
// closing both windows where legacy closedInstall(.progress.json) stayed open.
// MONO-1090: Unfinished update journals and open operations never lock Workbench role entry;
// running sessions stay on their bound release while updates publish side-by-side.

// --- U6 Pub 0 Atomic RENAME_SWAP & Verified Byte-Copy Fallback (Probe 41) ---

export function pub0ReservePath(root) {
  return path.join(root, 'workbench/ready.pub0.reserve.json');
}

// Atomically exchange two files in the same directory with ZERO gap and preserved dev/ino/mtime.
// macOS: renamex_np(..., RENAME_SWAP = 0x2). Linux: renameat2(AT_FDCWD, a, AT_FDCWD, b, RENAME_EXCHANGE = 2).
export function atomicSwapFiles(fileA, fileB) {
  const realDirA = fs.realpathSync(path.dirname(fileA));
  const realDirB = fs.realpathSync(path.dirname(fileB));
  if (realDirA !== realDirB) {
    throw new Error('атомарный обмен файлов возможен только в одном каталоге');
  }
  const pyCode = process.platform === 'darwin'
    ? [
      'import ctypes, sys',
      'libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)',
      'rc = libc.renamex_np(sys.argv[1].encode(), sys.argv[2].encode(), 0x00000002)',
      'if rc != 0: sys.exit(ctypes.get_errno() or 1)',
    ].join('\n')
    : [
      'import ctypes, sys',
      'libc = ctypes.CDLL("libc.so.6", use_errno=True)',
      'AT_FDCWD = -100',
      'RENAME_EXCHANGE = 2',
      'rc = libc.renameat2(AT_FDCWD, sys.argv[1].encode(), AT_FDCWD, sys.argv[2].encode(), RENAME_EXCHANGE)',
      'if rc != 0: sys.exit(ctypes.get_errno() or 1)',
    ].join('\n');
  const pythonBin = process.platform === 'darwin' ? '/usr/bin/python3' : 'python3';
  const res = spawnSync(pythonBin, ['-c', pyCode, fileA, fileB], { encoding: 'utf8', timeout: 5000 });
  if (res.error || res.status !== 0) {
    throw new Error(`ошибка атомарного обмена файлов (RENAME_SWAP): ${res.error?.message || res.stderr?.trim() || 'code ' + res.status}`);
  }
  syncDir(realDirA);
}

// Switch ready.json forward from publication 0 using RENAME_SWAP so there is zero gap
// without ready.json and the original file (dev, ino, mtimeMs) is preserved as the reserve.
export function swapReadyForwardFromPub0(root, newReadyBytes) {
  const realRoot = fs.realpathSync(path.resolve(root));
  const readyFile = path.join(realRoot, 'workbench/ready.json');
  const reserveFile = pub0ReservePath(realRoot);
  const info = stat(readyFile);
  if (!info || !info.isFile() || info.nlink !== 1 || fs.realpathSync(readyFile) !== readyFile) {
    throw new Error('нет исходного обычного файла ready.json публикации 0');
  }
  const origBuf = fs.readFileSync(readyFile);
  const origSha = sha(origBuf);
  const origMeta = {
    file: reserveFile,
    sha256: origSha,
    dev: info.dev,
    ino: info.ino,
    mtimeMs: info.mtimeMs,
    size: info.size,
    bytesBase64: origBuf.toString('base64'),
  };

  // Write the new ready.json contents into the reserve slot first (fsynced), then swap atomically.
  const temp = `${reserveFile}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, newReadyBytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, reserveFile);
  syncDir(path.dirname(reserveFile));

  atomicSwapFiles(readyFile, reserveFile);

  // Verify post-swap invariants: live ready.json has new bytes, reserve holds exact original inode & mtime.
  const liveRaw = readRegularFile(readyFile);
  const liveSha = liveRaw !== null ? sha(liveRaw) : null;
  if (liveRaw !== newReadyBytes) {
    throw new Error('после обмена RENAME_SWAP не совпал живой указатель ready.json');
  }
  const resInfo = stat(reserveFile);
  if (!resInfo || resInfo.dev !== origMeta.dev || resInfo.ino !== origMeta.ino ||
      Math.abs(resInfo.mtimeMs - origMeta.mtimeMs) > 0.001 || sha(fs.readFileSync(reserveFile)) !== origSha) {
    throw new Error('после обмена RENAME_SWAP не совпал резерв публикации 0');
  }
  return { ...origMeta, liveAfterSwapSha256: liveSha };
}

// Restore publication 0 ready.json on rollback (Probe 41):
// 1) If live ready.json does NOT match this operation's written pointer -> foreign live pointer -> DO NOT touch, return rollback-incomplete.
// 2) If reserve matches bytes, dev, ino, and mtimeMs -> atomic rename back (preserving original inode & mtime!).
// 3) If reserve is missing or tampered -> write verified copy from operation's pub0Reserve.bytesBase64 atomically
//    and report chatRollbackIncomplete: true (R8 remainder; launch bans not held; 0.75.1 old-chat mtime refusal recorded).
export function restorePub0Pointer(root, pub0Reserve) {
  const realRoot = fs.realpathSync(path.resolve(root));
  const readyFile = path.join(realRoot, 'workbench/ready.json');
  if (!pub0Reserve || typeof pub0Reserve.sha256 !== 'string' || typeof pub0Reserve.bytesBase64 !== 'string') {
    return {
      ok: false,
      outcome: 'rollback-incomplete',
      foreignLivePointer: false,
      reason: 'отсутствуют метаданные резерва публикации 0',
    };
  }
  let liveRaw = null;
  try { liveRaw = readRegularFile(readyFile); }
  catch (error) {
    return {
      ok: false,
      outcome: 'rollback-incomplete',
      foreignLivePointer: true,
      reason: 'живой указатель не обычный файл: ' + error.message,
    };
  }
  const liveSha = liveRaw !== null ? sha(liveRaw) : null;
  // Already restored to exact original pub 0 bytes?
  if (liveSha === pub0Reserve.sha256) {
    const info = stat(readyFile);
    const sameFile = Boolean(info && info.dev === pub0Reserve.dev && info.ino === pub0Reserve.ino &&
      Math.abs(info.mtimeMs - pub0Reserve.mtimeMs) <= 0.001);
    return {
      ok: true,
      mode: sameFile ? 'already-restored-reserve' : 'already-restored-copy',
      chatRollbackIncomplete: !sameFile,
      preservedInode: sameFile,
      preservedMtime: sameFile,
      reason: sameFile ? null : 'возврат для чатов не завершён',
    };
  }
  if (liveSha !== pub0Reserve.liveAfterSwapSha256) {
    return {
      ok: false,
      outcome: 'rollback-incomplete',
      foreignLivePointer: true,
      reason: 'живой указатель чужой — возврат не завершён',
    };
  }

  // Check reserve integrity: bytes, dev, ino, mtimeMs.
  const reserveFile = pub0Reserve.file ?? pub0ReservePath(realRoot);
  const resInfo = stat(reserveFile);
  let reserveIntact = false;
  if (resInfo && resInfo.isFile() && resInfo.nlink === 1 && fs.realpathSync(reserveFile) === reserveFile) {
    const resBuf = fs.readFileSync(reserveFile);
    reserveIntact = sha(resBuf) === pub0Reserve.sha256 &&
      resInfo.dev === pub0Reserve.dev &&
      resInfo.ino === pub0Reserve.ino &&
      Math.abs(resInfo.mtimeMs - pub0Reserve.mtimeMs) <= 0.001;
  }

  if (reserveIntact) {
    fs.renameSync(reserveFile, readyFile);
    syncDir(path.dirname(readyFile));
    const after = stat(readyFile);
    if (!after || after.dev !== pub0Reserve.dev || after.ino !== pub0Reserve.ino ||
        Math.abs(after.mtimeMs - pub0Reserve.mtimeMs) > 0.001 || sha(fs.readFileSync(readyFile)) !== pub0Reserve.sha256) {
      return {
        ok: false,
        outcome: 'rollback-incomplete',
        foreignLivePointer: false,
        reason: 'после возврата резерва не совпал указатель публикации 0',
      };
    }
    return {
      ok: true,
      mode: 'reserve-swap',
      chatRollbackIncomplete: false,
      preservedInode: true,
      preservedMtime: true,
      reason: null,
    };
  }

  // Reserve missing or tampered, while live pointer IS ours: restore from installer's verified copy.
  const copyBuf = Buffer.from(pub0Reserve.bytesBase64, 'base64');
  if (sha(copyBuf) !== pub0Reserve.sha256) {
    return {
      ok: false,
      outcome: 'rollback-incomplete',
      foreignLivePointer: false,
      reason: 'повреждена проверенная копия байтов публикации 0 в операции',
    };
  }
  const temp = `${readyFile}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, copyBuf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, readyFile);
  syncDir(path.dirname(readyFile));
  if (sha(fs.readFileSync(readyFile)) !== pub0Reserve.sha256) {
    return {
      ok: false,
      outcome: 'rollback-incomplete',
      foreignLivePointer: false,
      reason: 'не подтверждена запись копии указателя публикации 0',
    };
  }
  return {
    ok: true,
    mode: 'verified-copy-fallback',
    chatRollbackIncomplete: true,
    preservedInode: false,
    preservedMtime: false,
    reason: 'возврат для чатов не завершён (резерв публикации 0 пропал или подменён; указатель восстановлен из копии установщика)',
  };
}

// --- U6 Rollback Publication N+1 (carries forward testIds, invalidates prior adoptions) ---

export function publishRollbackPublication({
  root,
  home = os.homedir(),
  mode = 'work',
  probeLabel = null,
  ready,
  readyBytes,
  packSha256 = null,
  manifestSha256 = null,
  monoRoot = null,
  previousPublication = null,
  forcedNumber = null,
  knownOrchestrators = [],
  rollbackOf = null,
  readyAt = null,
  sessionIds = [],
  ruleContentsFor = null,
  codexIncompatibleWithPrior = false,
  codexDeferred = false,
}) {
  const realRoot = fs.realpathSync(path.resolve(root));
  const realHome = fs.realpathSync(path.resolve(home));
  const resolvedMonoRoot = monoRoot ? fs.realpathSync(path.resolve(monoRoot)) : monoStateRoot(realHome);
  const currentPub = previousPublication ?? readPublication(realRoot, { home: realHome, mode, allowLegacyPub0: true });
  const priorNum = currentPub?.number ?? 0;
  const nextNumber = forcedNumber !== null ? forcedNumber : priorNum + 1;

  // Prepare publication carrying forward testIds/testPairs/conflictingTestIds from prior publication + registry + receipts.
  const basePub = preparePublication({
    root: realRoot,
    home: realHome,
    mode,
    probeLabel,
    ready,
    readyBytes,
    packSha256,
    manifestSha256,
    monoRoot: resolvedMonoRoot,
    previousPublication: currentPub
      ? { ...currentPub, number: nextNumber - 1 }
      : { number: nextNumber - 1, testIds: [], testPairs: {}, conflictingTestIds: [] },
    knownOrchestrators,
    codexIncompatibleWithPrior,
    codexDeferred,
    inheritCodexIncompat: false,
  });

  // Mark rollback provenance explicitly without mutating readySha256 or prior files.
  const enriched = {
    ...basePub,
    number: nextNumber,
    previousNumber: priorNum,
    isRollback: true,
    rollbackOf: rollbackOf ?? priorNum,
  };
  atomicJson(publicationPath(realRoot), enriched);
  const verified = readPublication(realRoot, { home: realHome, mode, allowLegacyPub0: false });
  if (!verified || verified.number !== nextNumber || verified.isRollback !== true) {
    throw new Error('не подтверждена запись публикации отката ' + nextNumber);
  }

  if (readyAt !== null) {
    const finalized = markPublicationReady({ root: realRoot, home: realHome, mode, readyAt });
    const u4Bundles = [];
    for (const profile of finalized.profiles) {
      for (const claudeId of sessionIds) {
        const rules = ruleContentsFor ? ruleContentsFor(finalized, profile, claudeId) : defaultTransitionRules(finalized, profile);
        u4Bundles.push(prepareU4Bundle({ root: realRoot, publication: finalized, profile, claudeId, ruleContents: rules }));
      }
    }
    return { publication: finalized, u4Bundles };
  }
  return { publication: verified, u4Bundles: [] };
}


const BOOT_UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

export function currentBootUuidReadOnly({ readClock = null } = {}) {
  if (typeof readClock === 'function') {
    const sample = readMonotonicClock({ readClock });
    return sample.ok ? sample.reading.bootUuid : null;
  }
  try {
    if (process.platform === 'darwin') {
      const res = spawnSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
        encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const out = res.stdout?.trim() ?? '';
      return res.status === 0 && BOOT_UUID_RE.test(out) ? out : null;
    }
    if (process.platform === 'linux') {
      const out = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return BOOT_UUID_RE.test(out) ? out : null;
    }
  } catch { /* fail closed */ }
  return null;
}

// Read-only lockTreeDead check self-contained in workbench-operation.mjs so hooks/ needs no runtime.mjs.
export function isProcessTreeDeadReadOnly(holder, { processes = null } = {}) {
  if (!holder || !Number.isInteger(holder.pid) || holder.pid <= 0 ||
      typeof holder.procStart !== 'string' || !holder.procStart.trim() ||
      !Number.isInteger(holder.processGroup) || holder.processGroup <= 0) {
    return false;
  }
  let rows = processes;
  if (!rows) {
    const res = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,uid=,lstart='], {
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.error || res.status !== 0) return false;
    rows = [];
    for (const line of (res.stdout ?? '').split('\n')) {
      if (!line.trim()) continue;
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(-?\d+)\s+(.+)$/.exec(line);
      if (!m) return false;
      rows.push({ pid: Number(m[1]), ppid: Number(m[2]), group: Number(m[3]), state: m[4], uid: Number(m[5]), procStart: m[6].trim() });
    }
  }
  const active = rows.filter(r => !String(r.state ?? '').startsWith('Z'));
  return !active.some(r =>
    (r.pid === holder.pid && r.procStart === holder.procStart) ||
    (r.group === holder.processGroup && r.pid !== holder.pid));
}

// Read-only `launchctl print gui/<uid>/<label>`: returns { ok, registered }.
// Only explicit non-existence ("Could not find service") proves absence; errors fail closed (ok: false).
export function checkLaunchdJobReadOnly(label, { uid = process.getuid?.() ?? 0 } = {}) {
  if (typeof label !== 'string' || !/^[\w.-]+$/u.test(label)) {
    return { ok: false, registered: true, reason: 'неверное имя задания агента' };
  }
  if (process.platform !== 'darwin') {
    return { ok: false, registered: true, reason: 'launchctl доступен только на macOS' };
  }
  const target = `gui/${uid}/${label}`;
  const res = spawnSync('/bin/launchctl', ['print', target], {
    encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) return { ok: false, registered: true, reason: res.error.message };
  if (res.status === 0) return { ok: true, registered: true };
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  if (/Could not find service|service not found/i.test(combined) || res.status === 113) {
    return { ok: true, registered: false };
  }
  return { ok: false, registered: true, reason: combined.trim() || `launchctl exit ${res.status}` };
}

// Read-only dead-operation predicate per T5 «Возврат процесса»:
// - Unreadable/corrupt operation.json => NOT dead (fail closed).
// - Boot UUID changed => dead.
// - Same boot => installer & agent trees dead by lockTreeDead AND
//   (no agent registered OR agent wrote terminal exit OR launchctl print confirms job absent).
// - Registered launchd job without terminal exit => NOT dead (launchd will restart it).
export function isOperationDeadReadOnly(root, {
  currentBootUuid = undefined,
  readClock = null,
  isLockTreeDead = null,
  checkLaunchdJob = null,
  processes = null,
  uid = process.getuid?.() ?? 0,
} = {}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const file = operationPath(realRoot);
  if (!stat(file)) return { exists: false, dead: false, hasReadyAt: false, operation: null };
  let op;
  try { op = readOperation(realRoot); }
  catch (error) {
    return { exists: true, dead: false, unreadable: true, hasReadyAt: false, reason: error.message, operation: null };
  }
  if (!op) return { exists: false, dead: false, hasReadyAt: false, operation: null };
  if (op.open === false) {
    return { exists: true, dead: false, closed: true, hasReadyAt: Boolean(op.readyAt), operation: op };
  }

  const curBoot = currentBootUuid !== undefined ? currentBootUuid : currentBootUuidReadOnly({ readClock });
  if (op.bootUuid && curBoot && op.bootUuid !== curBoot) {
    return {
      exists: true,
      dead: true,
      bootChanged: true,
      hasReadyAt: Boolean(op.readyAt),
      reason: 'загрузка Mac изменилась',
      operation: op,
    };
  }

  const treeDead = holder => typeof isLockTreeDead === 'function'
    ? Boolean(isLockTreeDead(holder))
    : isProcessTreeDeadReadOnly(holder, { processes });

  const installerCleanExited = op.exitKind === 'handedOver' || op.exitKind === 'stopped' || op.exitKind === 'waiting';
  const installerDead = !op.installer || (installerCleanExited
    ? (!op.installer.procStart || !op.installer.processGroup || treeDead(op.installer))
    : treeDead(op.installer));
  if (!installerDead) {
    return {
      exists: true,
      dead: false,
      bootChanged: false,
      hasReadyAt: Boolean(op.readyAt),
      reason: 'процесс установщика или его группа живы',
      operation: op,
    };
  }

  if (!op.agent) {
    return {
      exists: true,
      dead: true,
      bootChanged: false,
      hasReadyAt: Boolean(op.readyAt),
      reason: 'установщик погиб до регистрации агента',
      operation: op,
    };
  }

  const agentTreeDead = treeDead(op.agent);
  if (!agentTreeDead) {
    return {
      exists: true,
      dead: false,
      bootChanged: false,
      hasReadyAt: Boolean(op.readyAt),
      reason: 'процесс агента или его группа живы',
      operation: op,
    };
  }

  const terminal = op.agentTerminal === true ||
    op.outcome === 'rollback-incomplete' ||
    (Number.isInteger(op.failures) && op.failures >= 3);
  if (terminal) {
    return {
      exists: true,
      dead: true,
      bootChanged: false,
      hasReadyAt: Boolean(op.readyAt),
      reason: op.agentExitReason ?? op.reason ?? 'агент записал конечный выход',
      operation: op,
    };
  }

  const checkJob = typeof checkLaunchdJob === 'function'
    ? checkLaunchdJob
    : (label => checkLaunchdJobReadOnly(label, { uid }));
  const job = op.agent.label ? checkJob(op.agent.label) : { ok: false, registered: true };
  if (job?.ok === true && job.registered === false) {
    return {
      exists: true,
      dead: true,
      bootChanged: false,
      hasReadyAt: Boolean(op.readyAt),
      reason: 'задания агента нет в gui/<uid>',
      operation: op,
    };
  }

  return {
    exists: true,
    dead: false,
    bootChanged: false,
    hasReadyAt: Boolean(op.readyAt),
    reason: 'задание агента ещё зарегистрировано в launchd',
    operation: op,
  };
}

function hashDirectoryTree(dir, base = dir, acc = {}) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full);
    if (entry.isSymbolicLink()) {
      acc[rel] = 'symlink:' + fs.readlinkSync(full);
    } else if (entry.isDirectory()) {
      hashDirectoryTree(full, base, acc);
    } else if (entry.isFile()) {
      acc[rel] = sha(fs.readFileSync(full));
    }
  }
  return acc;
}

// Compute a deterministic read-only SHA-256 snapshot of a Claude or Codex place.
export function computePlaceSnapshotSha256(placeDir, { kind = 'claude', workbenchProject = null } = {}) {
  try {
    const realPlace = fs.realpathSync(path.resolve(placeDir));
    const files = {};
    if (kind === 'claude') {
      const regFile = path.join(realPlace, 'plugins/installed_plugins.json');
      const mktFile = path.join(realPlace, 'plugins/known_marketplaces.json');
      const regRaw = readRegularFile(regFile);
      const mktRaw = readRegularFile(mktFile);
      if (regRaw === null) return { ok: false, sha256: null, reason: 'отсутствует installed_plugins.json' };
      files['plugins/installed_plugins.json'] = sha(regRaw);
      if (mktRaw !== null) files['plugins/known_marketplaces.json'] = sha(mktRaw);
      const reg = JSON.parse(regRaw);
      const entries = (reg.plugins?.['mono@mono-marketplace'] ?? []).filter(Boolean);
      // Only hash trees owned by Mono (user scope or registered Workbench project scope);
      // foreign projectPath entries remain integrity-checked via installed_plugins.json bytes above.
      const ownedEntries = entries.filter(e => !e.projectPath || (workbenchProject && e.projectPath === workbenchProject));
      const installPaths = [...new Set(ownedEntries.map(e => e.installPath).filter(p => typeof p === 'string' && path.isAbsolute(p)))].sort();
      for (const ip of installPaths) {
        if (!stat(ip)?.isDirectory()) return { ok: false, sha256: null, reason: 'отсутствует папка плагина ' + ip };
        files['tree:' + ip] = sha(canonical(hashDirectoryTree(ip)));
      }
    } else {
      const cacheDir = path.join(realPlace, 'plugins/cache/mono-marketplace/mono');
      if (!stat(cacheDir)?.isDirectory()) return { ok: false, sha256: null, reason: 'отсутствует кэш Codex ' + cacheDir };
      files['codex:cache'] = sha(canonical(hashDirectoryTree(cacheDir)));
    }
    return { ok: true, sha256: sha(canonical(files)), place: realPlace, kind };
  } catch (error) {
    return { ok: false, sha256: null, reason: error.message };
  }
}


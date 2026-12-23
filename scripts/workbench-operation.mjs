// Operation record, U5 operation boundary, U11 pre/post-switch selection,
// U6 pub-0 atomic RENAME_SWAP / verified-copy fallback, rollback as publication N+1,
// probe-root baseline & controlled-fault handling, and U6 in-chat adapter recovery.
// Zero imports from plugin-cache runtime modules so the out-of-pack U3 boundary
// script can live beside this file under <root>/hooks/.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  LINEAR_PREFIX,
  entityTypeOf,
  isAnyUuid,
  isLinearReadTool,
  stripLinearPrefix,
  linearEffectKey,
  unwrapMcpPayload,
} from './linear-tools.mjs';
import { evaluateClock, LIMIT_SECONDS, parseClock, sha } from './workbench-transition-proof.mjs';
import {
  atomicJson,
  buildU3HookEntry,
  canonical,
  checkRegistryBeforeSelection,
  classifyFreshness,
  classifySession,
  claudeReadyDigest,
  collectTestIds,
  defaultTransitionRules,
  durableDir,
  hasValidAdoption,
  inspectJournalIdentity,
  installBoundaryScript,
  isSupportedClaudeVersion,
  JQ_DEFAULT_BIN,
  listRetiredReceipts,
  locateSessionJournal,
  markPublicationReady,
  MIN_CLAUDE_VERSION,
  monoStateRoot,
  operationPath,
  preparePublication,
  prepareU4Bundle,
  publicationPath,
  readJournalToolEvents,
  readProbeManifest,
  readPublication,
  readRegularFile,
  readSessionProcessRecord,
  syncDir,
  testRegistryPath,
  upsertSettingsHook,
  validId,
  validProbeLabel,
} from './workbench-publication.mjs';

export const OPERATION_SCHEMA = 1;
export const U5_WAIT_REPORT_SECONDS = 1800n; // 30 minutes active time on U2 clock
export const U6_ADAPTER_ROLLBACK_SECONDS = LIMIT_SECONDS; // 60 s active time
export const U2_COLLECTION_CAP_SECONDS = 300n; // 5 minutes active time

export const ADAPTER_RELATIVE_FILES = Object.freeze([
  'scripts/linear-tools.mjs',
  'scripts/workbench-operation.mjs',
  'scripts/workbench-publication.mjs',
  'scripts/workbench-log.mjs',
  'scripts/workbench-roles.mjs',
]);

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function parseStampMs(stamp) {
  if (typeof stamp === 'number' && Number.isFinite(stamp)) return stamp > 1e12 ? stamp : stamp * 1000;
  if (typeof stamp === 'string') {
    const parsed = Date.parse(stamp.endsWith('Z') ? stamp : stamp + ' UTC');
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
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

export function markOperationCollected(root, opId, options = {}) {
  const op = readOperation(root);
  if (!op || op.id !== opId) throw new Error('операция для закрытия сбора не найдена: ' + opId);
  if (!op.readyAt) throw new Error('нельзя отметить «собран» до записи readyAt');
  return closeOperation(root, opId, {
    outcome: op.outcome,
    exitKind: op.exitKind ?? 'handedOver',
    collected: true,
    removeActiveFile: true,
  }, options);
}

// Freeze original rollback trigger reason and step separately from mutable `reason` / `stepDeadline`,
// so rollback retries and child steps never erase what originally triggered rollback.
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
export function checkOperationEntryBan() {
  return { blocked: false, reason: null, operation: null };
}

// --- U5 Operation Boundary & Single Helper Acceptance ---

function readJournalLinesRaw(journalFile) {
  const raw = readRegularFile(journalFile, { allowMultiLink: true });
  if (raw === null) return null;
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    rows.push(JSON.parse(line));
  }
  return rows;
}

function collectSubagentStats(journalFile, claudeId) {
  if (!journalFile || !validId(claudeId)) return {};
  const dir = path.join(path.dirname(journalFile), claudeId, 'subagents');
  const info = stat(dir);
  if (!info || !info.isDirectory()) return {};
  const stats = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    const file = path.join(dir, entry.name);
    const st = stat(file);
    if (!st) continue;
    stats[file] = { size: st.size, mtimeMs: st.mtimeMs };
  }
  return stats;
}

function pendingCallsInRows(rows) {
  const calls = new Map();
  for (const row of rows) {
    const content = row.message?.content;
    if (!Array.isArray(content)) continue;
    if (row.type === 'assistant') {
      if (row.message?.model === '<synthetic>') continue;
      for (const part of content) {
        if (part?.type === 'tool_use' && part.id) {
          calls.set(part.id, { id: part.id, name: part.name, input: part.input ?? {} });
        }
      }
    } else if (row.type === 'user') {
      for (const part of content) {
        if (part?.type === 'tool_result' && part.tool_use_id) {
          calls.delete(part.tool_use_id);
        }
      }
    }
  }
  return [...calls.values()];
}

function isTurnComplete(rows) {
  if (!rows.length) return true;
  if (pendingCallsInRows(rows).length > 0) return false;
  let lastTurnSignal = null;
  for (const row of rows) {
    if (row.agentId !== undefined && row.agentId !== null) continue;
    if (row.type === 'system' && row.subtype === 'stop_hook_summary') {
      lastTurnSignal = 'complete';
      continue;
    }
    if (row.type === 'user') {
      const content = row.message?.content;
      const isToolResult = Array.isArray(content) && content.every(p => p?.type === 'tool_result');
      if (isToolResult) {
        lastTurnSignal = 'waiting_assistant';
      } else {
        lastTurnSignal = 'waiting_assistant';
      }
    } else if (row.type === 'assistant') {
      if (row.message?.model === '<synthetic>') continue;
      const stopReason = row.message?.stop_reason;
      const content = Array.isArray(row.message?.content) ? row.message.content : [];
      const hasToolUse = content.some(p => p?.type === 'tool_use');
      if (hasToolUse || stopReason === 'tool_use') {
        lastTurnSignal = 'tool_use';
      } else if (stopReason === 'end_turn' || stopReason === 'stop_sequence' || stopReason === 'max_tokens') {
        lastTurnSignal = 'complete';
      } else if (content.some(p => p?.type === 'text' && typeof p.text === 'string' && p.text.trim().length > 0)) {
        // Text reply without pending tool_use (e.g. quiet line).
        lastTurnSignal = stopReason === null ? 'in_progress' : 'complete';
      }
    }
  }
  return lastTurnSignal === null || lastTurnSignal === 'complete';
}

// Inspect whether a single chat session is currently holding the U5 operation boundary.
// A session without a live process NEVER holds.
export function inspectSessionTurnBoundary({
  configDir,
  claudeId,
  journalFile = null,
  checkAlive = true,
  isPidAlive = pidAlive,
  previousSubagentStats = null,
  pidOverride = null,
}) {
  let proc = readSessionProcessRecord(configDir, claudeId, { pid: pidOverride, checkAlive: false });
  if (pidOverride !== null && (!proc.found || (proc.record?.sessionId && proc.record.sessionId !== claudeId))) {
    // PID may have been recycled or replaced on return from unload; re-scan by Claude ID.
    proc = readSessionProcessRecord(configDir, claudeId, { checkAlive: false });
  }
  const livePid = proc.found ? (proc.pid ?? pidOverride ?? null) : null;
  const alive = checkAlive ? (livePid !== null && Boolean(isPidAlive(livePid))) : Boolean(proc.found);
  if (!alive) {
    return {
      claudeId,
      holding: false,
      alive: false,
      pid: livePid,
      reason: 'нет живого процесса',
      pendingCalls: [],
      subagentStats: {},
    };
  }
  const jFile = journalFile ?? locateSessionJournal(configDir, claudeId, proc.record?.cwd ?? null);
  if (!jFile) {
    return {
      claudeId,
      holding: true,
      alive: true,
      pid: livePid,
      reason: 'журнал активной сессии недоступен',
      pendingCalls: [],
      subagentStats: {},
    };
  }
  let rows;
  try { rows = readJournalLinesRaw(jFile); }
  catch (error) {
    return {
      claudeId,
      holding: true,
      alive: true,
      pid: livePid,
      reason: 'не читается журнал активной сессии: ' + error.message,
      pendingCalls: [],
      subagentStats: {},
    };
  }
  if (!rows) {
    return {
      claudeId,
      holding: true,
      alive: true,
      pid: livePid,
      reason: 'отсутствует журнал активной сессии',
      pendingCalls: [],
      subagentStats: {},
    };
  }

  const mainRows = rows.filter(r => r.agentId === undefined || r.agentId === null);
  const pending = pendingCallsInRows(mainRows);
  const subStats = collectSubagentStats(jFile, claudeId);

  if (pending.length > 0) {
    return {
      claudeId,
      holding: true,
      alive: true,
      pid: livePid,
      reason: 'есть незавершённый вызов без результата: ' + pending.map(c => c.name).join(', '),
      pendingCalls: pending,
      subagentStats: subStats,
    };
  }

  // Check every subagent journal for growth, newly appeared files, or pending calls.
  for (const [subFile, cur] of Object.entries(subStats)) {
    const prev = previousSubagentStats?.[subFile];
    if (prev && (cur.size !== prev.size || cur.mtimeMs !== prev.mtimeMs)) {
      return {
        claudeId,
        holding: true,
        alive: true,
        pid: livePid,
        reason: 'журнал помощника продолжает расти: ' + path.basename(subFile),
        pendingCalls: [],
        subagentStats: subStats,
      };
    }
    if (previousSubagentStats !== null && !prev) {
      return {
        claudeId,
        holding: true,
        alive: true,
        pid: livePid,
        reason: 'появился новый журнал помощника: ' + path.basename(subFile),
        pendingCalls: [],
        subagentStats: subStats,
      };
    }
    try {
      const subRows = readJournalLinesRaw(subFile) ?? [];
      const subPending = pendingCallsInRows(subRows);
      if (subPending.length > 0) {
        return {
          claudeId,
          holding: true,
          alive: true,
          pid: livePid,
          reason: 'у помощника есть незавершённый вызов: ' + subPending.map(c => c.name).join(', '),
          pendingCalls: subPending,
          subagentStats: subStats,
        };
      }
    } catch {
      return {
        claudeId,
        holding: true,
        alive: true,
        pid: livePid,
        reason: 'не читается журнал помощника: ' + path.basename(subFile),
        pendingCalls: [],
        subagentStats: subStats,
      };
    }
  }

  if (!isTurnComplete(mainRows)) {
    return {
      claudeId,
      holding: true,
      alive: true,
      pid: livePid,
      reason: 'ход чата не завершён',
      pendingCalls: [],
      subagentStats: subStats,
    };
  }

  // Require a second observation when subagent files exist to prove they stopped growing.
  if (Object.keys(subStats).length > 0 && previousSubagentStats === null) {
    return {
      claudeId,
      holding: true,
      alive: true,
      pid: livePid,
      reason: 'проверка остановки роста журналов помощников',
      pendingCalls: [],
      subagentStats: subStats,
      needsStabilitySample: true,
    };
  }

  return {
    claudeId,
    holding: false,
    alive: true,
    pid: livePid,
    reason: null,
    pendingCalls: [],
    subagentStats: subStats,
  };
}

// Targeted read-only tools that can actually reconcile state after an unclear
// helper outcome. Schema introspection (DescribeEntityTypes) and broad search
// (SearchEntities) NEVER prove reconciliation.
const RECOVERY_READ_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  ...[
    'RetrieveEntities', 'ListIssues', 'ListDocuments', 'ListProjects',
  ].map(name => LINEAR_PREFIX + name),
]);

const RECOVERY_RETRIEVE_TYPES = new Set([
  'Project', 'Issue', 'Document',
]);

function isVerifiedRecoveryRead(ev, r) {
  if (!ev || ev.type !== 'tool_use' || !RECOVERY_READ_TOOLS.has(ev.name)) return false;
  if (!r || r.is_error) return false;
  const input = ev.input && typeof ev.input === 'object' && !Array.isArray(ev.input) ? ev.input : {};
  if (!ev.name.startsWith(LINEAR_PREFIX)) {
    return Boolean(
      (typeof input.file_path === 'string' && input.file_path.trim()) ||
      (typeof input.path === 'string' && input.path.trim()) ||
      (typeof input.pattern === 'string' && input.pattern.trim())
    );
  }
  const op = ev.name.slice(LINEAR_PREFIX.length);
  const nonemptyStr = v => typeof v === 'string' && v.trim().length > 0;
  let validTarget = false;
  if (op === 'RetrieveEntities') {
    validTarget = Array.isArray(input.entities) && input.entities.length >= 1 &&
      input.entities.every(item => item && typeof item === 'object' &&
        RECOVERY_RETRIEVE_TYPES.has(item.type) && nonemptyStr(item.id));
  } else if (op === 'ListIssues' || op === 'ListProjects') {
    validTarget = Boolean(input.view && typeof input.view === 'object' && nonemptyStr(input.view.type));
  } else if (op === 'ListDocuments') {
    validTarget = Boolean(
      (input.parent && typeof input.parent === 'object' && nonemptyStr(input.parent.type) && nonemptyStr(input.parent.id)) ||
      input.workspace === true || input.personal === true
    );
  } else {
    validTarget = true;
  }
  if (!validTarget) return false;
  const matchesRecoveryId = (reqId, ent) => {
    if (!ent || typeof ent !== 'object') return false;
    const candidates = [ent.id, ent.uuid, ent.identifier, ent.key, ent.slug, ent.url].filter(nonemptyStr);
    if (candidates.includes(reqId)) return true;
    if (typeof reqId === 'string' && /^https:\/\/linear\.app\//.test(reqId)) {
      const bareUrl = reqId.split(/[?#]/, 1)[0].replace(/\/+$/, '');
      if (typeof ent.url === 'string' && ent.url.split(/[?#]/, 1)[0].replace(/\/+$/, '') === bareUrl) return true;
      const segs = bareUrl.split('/');
      return candidates.some(c => segs.includes(c));
    }
    return false;
  };
  const payload = unwrapMcpPayload(r.content);
  if (payload && typeof payload === 'object') {
    if (payload.error || payload.isError || payload.is_error || payload.errors?.length || payload.success === false) {
      return false;
    }
    if (op === 'RetrieveEntities') {
      if (!Array.isArray(payload.entities) || payload.entities.length === 0) return false;
      const validEntities = payload.entities.filter(e => {
        if (!e || typeof e !== 'object' || e.trashed === true || !isAnyUuid(e.id)) return false;
        const actualType = entityTypeOf(e);
        if (!actualType || !RECOVERY_RETRIEVE_TYPES.has(actualType)) return false;
        return input.entities.some(req => req.type === actualType && matchesRecoveryId(req.id, e));
      });
      if (validEntities.length !== payload.entities.length) return false;
    }
  }
  return true;
}

// U5: Verify a helper order's result is accepted AT MOST ONCE by order ID (tool_use_id),
// with zero duplicate side effects; an uncertain outcome requires a read-only check before
// any new mutating action.
export function verifyHelperReceiptOnce({
  journalFile,
  claudeId,
  orderId,
  acceptedOrderIds = [],
  effectKeys = [],
}) {
  if (!validId(orderId)) {
    return { ok: false, reason: 'неверный ID поручения помощника' };
  }
  const acceptedSet = new Set(acceptedOrderIds);
  if (acceptedSet.has(orderId)) {
    return { ok: false, duplicate: true, orderId, reason: 'итог поручения уже принят по ID ' + orderId };
  }
  const events = readJournalToolEvents(journalFile, claudeId);
  const callIdx = events.findIndex(e => e.type === 'tool_use' && e.id === orderId && ['Agent', 'Task'].includes(e.name));
  if (callIdx < 0) {
    return { ok: false, notFound: true, orderId, reason: 'не найден вызов поручения ' + orderId };
  }
  const resIdx = events.findIndex((e, i) => i > callIdx && e.type === 'tool_result' && e.tool_use_id === orderId);
  if (resIdx < 0) {
    return {
      ok: false,
      uncertain: true,
      needsReadVerification: true,
      orderId,
      reason: 'нет результата поручения ' + orderId + ' — требуется сверка чтением до нового действия',
    };
  }
  const res = events[resIdx];
  const after = events.slice(resIdx + 1);
  // Check for uncertain outcome (tool_result error or truncated/interrupted marker).
  const body = typeof res.content === 'string'
    ? res.content
    : (Array.isArray(res.content) ? res.content.map(p => p?.text ?? '').join('\n') : '');
  const outcomeUnclear = Boolean(res.is_error || /прерван|timeout|тайм-аут|unknown|неясн/iu.test(body));
  const readVerified = after.some((ev, i) => {
    if (ev.type !== 'tool_use' || !RECOVERY_READ_TOOLS.has(ev.name)) return false;
    const r = after.slice(i + 1).find(x => x.type === 'tool_result' && x.tool_use_id === ev.id);
    return isVerifiedRecoveryRead(ev, r);
  });
  if (outcomeUnclear && !readVerified) {
    return {
      ok: false,
      uncertain: true,
      needsReadVerification: true,
      orderId,
      reason: 'неясный исход поручения ' + orderId + ' — требуется сверка чтением до нового действия',
    };
  }
  // Detect duplicate side-effect writes after the helper returned (normalized across old/new Linear sets).
  const seenWrites = new Set(effectKeys);
  const recordedEffects = [];
  for (const ev of after) {
    if (ev.type !== 'tool_use') continue;
    if (RECOVERY_READ_TOOLS.has(ev.name) || ev.name === 'ToolSearch' ||
        (ev.name.startsWith(LINEAR_PREFIX) && isLinearReadTool(ev.name))) continue;
    const key = linearEffectKey(ev.name, ev.input ?? {}) ?? `${ev.name}:${canonical(ev.input ?? {})}`;
    if (seenWrites.has(key)) {
      return {
        ok: false,
        secondEffect: true,
        orderId,
        effectKey: key,
        reason: 'обнаружен повторный эффект после поручения ' + orderId,
      };
    }
    seenWrites.add(key);
    recordedEffects.push(key);
  }
  return {
    ok: true,
    accepted: true,
    orderId,
    readVerified,
    outcomeUnclear,
    recordedEffects,
  };
}

// Wait for U5 operation boundary across all target sessions.
// Forward mode runs BEFORE locks/pause/holdU3 and touches nothing on disk except
// operation.json's waitingSinceClock & 30-min holders report.
// Never force-kills any call and never imposes a hard timeout.
export async function waitForOperationBoundary({
  root = null,
  opId = null,
  sessions = [],
  readClock = null,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  pollIntervalMs = 100,
  reportAfterSeconds = U5_WAIT_REPORT_SECONDS,
  maxPolls = Infinity,
  isPidAlive = pidAlive,
  onReport = null,
  checkAlive = true,
}) {
  const initialClock = readMonotonicClock({ readClock, retries: 2 });
  let baseClock = initialClock.ok ? initialClock.reading : null;
  let lastClock = baseClock;
  if (root && opId && baseClock) {
    try {
      updateOperation(root, opId, op => {
        if (!op.waitingSinceClock) op.waitingSinceClock = baseClock;
      });
    } catch { /* operation may not exist in standalone unit check */ }
  }
  const prevSubStats = new Map();
  let reported = false;
  let polls = 0;

  while (polls < maxPolls) {
    polls++;
    const holders = [];
    for (const s of sessions) {
      const check = inspectSessionTurnBoundary({
        configDir: s.configDir,
        claudeId: s.claudeId,
        journalFile: s.journalFile ?? null,
        checkAlive,
        isPidAlive,
        previousSubagentStats: prevSubStats.has(s.claudeId) ? prevSubStats.get(s.claudeId) : null,
        pidOverride: s.pid ?? null,
      });
      prevSubStats.set(s.claudeId, check.subagentStats);
      if (check.holding) {
        holders.push({
          claudeId: s.claudeId,
          profile: s.profile ?? null,
          pid: check.pid,
          reason: check.reason,
          pendingCalls: check.pendingCalls.map(c => ({ id: c.id, name: c.name })),
        });
      }
    }
    if (holders.length === 0) {
      if (root && opId) {
        try {
          updateOperation(root, opId, op => { op.holders = []; });
        } catch { /* ignore if absent */ }
      }
      return {
        ready: true,
        reported,
        holders: [],
        polls,
        subagentStatsBySession: Object.fromEntries(prevSubStats),
      };
    }

    // Check 30-minute active-time report strictly on U2 clock (never if clock unreadable).
    // Backfill baseClock on the first healthy reading if the initial clock call glitched.
    if (!reported) {
      const sample = readMonotonicClock({ readClock });
      if (sample.ok) {
        if (!baseClock) {
          baseClock = sample.reading;
          lastClock = baseClock;
          if (root && opId) {
            try {
              updateOperation(root, opId, op => {
                if (!op.waitingSinceClock) op.waitingSinceClock = baseClock;
              });
            } catch { /* operation may not exist in standalone unit check */ }
          }
        } else {
          const elapsed = evaluateActiveWindow({
            baseClock,
            lastClock,
            currentClock: sample.reading,
            limitSeconds: reportAfterSeconds,
          });
          if (elapsed.status === 'ok') {
            lastClock = sample.reading;
            if (elapsed.expired) {
              reported = true;
              const reportedAt = new Date().toISOString();
              if (root && opId) {
                try {
                  updateOperation(root, opId, op => {
                    op.holders = holders;
                    op.waitingReportAt = reportedAt;
                  });
                } catch { /* ignore if absent */ }
              }
              if (typeof onReport === 'function') await onReport({ holders, reportedAt, elapsed });
            }
          }
        }
      }
    }

    if (polls >= maxPolls) {
      return { ready: false, reported, holders, polls };
    }
    if (pollIntervalMs > 0) await sleep(pollIntervalMs);
  }
  return { ready: false, reported, holders: [], polls };
}

// --- U11 Pre-Switch Selection & Post-Switch Verification (Probe 25) ---

export function discoverProfileSessions(profiles, { checkAlive = true, isPidAlive = pidAlive } = {}) {
  const discovered = new Map();
  for (const prof of profiles) {
    const sessDir = path.join(prof.dir, 'sessions');
    if (stat(sessDir)?.isDirectory()) {
      for (const entry of fs.readdirSync(sessDir, { withFileTypes: true })) {
        if (!entry.isFile() || !/^\d+\.json$/u.test(entry.name)) continue;
        const pid = Number(entry.name.slice(0, -5));
        const alive = checkAlive ? Boolean(isPidAlive(pid)) : true;
        if (!alive) continue;
        const file = path.join(sessDir, entry.name);
        let record = null;
        let error = null;
        try { record = JSON.parse(readRegularFile(file, { allowMultiLink: true })); }
        catch (err) { error = err.message; }
        const claudeId = record?.sessionId;
        if (!validId(claudeId)) {
          discovered.set(`invalid:${prof.name}:${pid}`, {
            profile: prof.name,
            configDir: prof.dir,
            claudeId: null,
            pid,
            alive: true,
            authentic: false,
            authReason: error ?? 'отсутствует sessionId в регистрации процесса',
            record: null,
            regMs: NaN,
            journalFile: null,
          });
          continue;
        }
        const regMs = parseStampMs(record.procStart);
        const journalFile = locateSessionJournal(prof.dir, claudeId, record.cwd ?? null);
        const prev = discovered.get(claudeId);
        // Prefer most recent live registration for the same Claude ID (new PID = same chat).
        if (!prev || (Number.isFinite(regMs) && (!Number.isFinite(prev.regMs) || regMs > prev.regMs))) {
          discovered.set(claudeId, {
            profile: prof.name,
            configDir: prof.dir,
            claudeId,
            pid,
            alive: true,
            authentic: !error && Boolean(record),
            authReason: error,
            record,
            regMs,
            journalFile,
          });
        }
      }
    }
  }
  return [...discovered.values()];
}

export function selectTransitioningSessions({
  home = os.homedir(),
  monoRoot = null,
  root = null,
  mode = 'work',
  profiles = [],
  workPublication = undefined,
  checkAlive = true,
  isPidAlive = pidAlive,
  readClock = null,
  nowMs = Date.now(),
}) {
  const realHome = fs.realpathSync(path.resolve(home));
  const resolvedMonoRoot = monoRoot ? fs.realpathSync(path.resolve(monoRoot)) : monoStateRoot(realHome);
  const targetRoot = root ? fs.realpathSync(path.resolve(root)) : resolvedMonoRoot;

  if (mode === 'work') {
    checkRegistryBeforeSelection(resolvedMonoRoot, realHome);
  }
  const selectedAt = new Date(nowMs).toISOString();
  const clockSample = readMonotonicClock({ readClock });
  const selectedClock = clockSample.ok ? clockSample.reading : null;

  const workPub = workPublication !== undefined
    ? workPublication
    : (() => {
      try { return readPublication(resolvedMonoRoot, { home: realHome, mode: 'work', allowLegacyPub0: true }); }
      catch { return null; }
    })();

  const testInfo = collectTestIds({ monoRoot: resolvedMonoRoot, priorPublication: workPub });
  const rawSessions = discoverProfileSessions(profiles, { checkAlive, isPidAlive });
  const sessions = [];
  const unverifiedRegistrations = [];

  for (const item of rawSessions) {
    if (!item.claudeId || !item.authentic) {
      unverifiedRegistrations.push({
        claudeId: item.claudeId,
        profile: item.profile,
        pid: item.pid,
        reason: item.authReason ?? 'не совпала регистрация процесса Claude',
      });
      continue;
    }
    const cls = classifySession({
      home: realHome,
      claudeId: item.claudeId,
      profile: item.profile,
      authentic: item.authentic,
      authReason: item.authReason,
      journalFile: item.journalFile,
      regMs: item.regMs,
      workPublication: workPub,
      selectedAt,
    });
    if (!cls.authentic) {
      unverifiedRegistrations.push({
        claudeId: item.claudeId,
        profile: item.profile,
        pid: item.pid,
        reason: cls.authReason,
      });
      continue;
    }
    if (cls.membership === 'isolated' || cls.retired) continue;
    if (mode === 'work') {
      // U27: Test sessions (probe, acceptance, handed-over, retired) NEVER enter work selection!
      if (cls.inTestSources || cls.membership !== 'work') continue;
    } else {
      if (cls.membership !== 'probe' || cls.root !== targetRoot) continue;
    }
    if (!cls.role.inScope) continue;
    sessions.push({
      claudeId: item.claudeId,
      profile: item.profile,
      configDir: item.configDir,
      pid: item.pid,
      journalFile: item.journalFile,
      firstRowMs: Number.isFinite(cls.firstRowMs) ? cls.firstRowMs : null,
      regMs: Number.isFinite(item.regMs) ? item.regMs : null,
      hasRole: cls.role.inScope,
    });
  }

  sessions.sort((a, b) => a.claudeId.localeCompare(b.claudeId));
  return {
    selectedAt,
    selectedAtMs: nowMs,
    selectedClock,
    mode,
    root: targetRoot,
    sessions,
    sessionIds: sessions.map(s => s.claudeId),
    testIds: testInfo.testIds,
    unverifiedRegistrations,
  };
}

// Post-switch U11 selection verification (Probe 25 exact boundary):
// Exempt ONLY when firstRowMs > selectedAtMs AND regMs > selectedAtMs AND !hasOrchestratorRole.
// Equal, earlier, or unknown timestamp -> real mismatch -> rollback!
// Test sessions (using publication.testIds even if registry/manifests were lost!), retired IDs,
// and mismatched registrations are EXCLUDED and NEVER cause a mismatch or work rollback.
export function verifyPostSwitchSelection({
  home = os.homedir(),
  monoRoot = null,
  root = null,
  mode = 'work',
  profiles = [],
  selection,
  publication,
  checkAlive = true,
  isPidAlive = pidAlive,
}) {
  if (!selection || typeof selection.selectedAtMs !== 'number' || !Number.isFinite(selection.selectedAtMs)) {
    return { ok: false, mismatch: true, reason: 'отсутствует время предварительного выбора U11', unexpected: [] };
  }
  const realHome = fs.realpathSync(path.resolve(home));
  const resolvedMonoRoot = monoRoot ? fs.realpathSync(path.resolve(monoRoot)) : monoStateRoot(realHome);
  const targetRoot = root ? fs.realpathSync(path.resolve(root)) : resolvedMonoRoot;

  const pubTestIds = new Set(publication?.testIds ?? []);
  const retiredIds = new Set(listRetiredReceipts(resolvedMonoRoot).map(r => r.claudeId));
  const selectedIds = new Set(selection.sessionIds ?? []);
  const rawSessions = discoverProfileSessions(profiles, { checkAlive, isPidAlive });

  const unexpected = [];
  const matched = [];
  const exemptNew = [];
  const excludedTest = [];
  const unverified = [];

  for (const item of rawSessions) {
    if (!item.claudeId || !item.authentic) {
      unverified.push({ claudeId: item.claudeId, pid: item.pid, reason: item.authReason });
      continue;
    }
    if (retiredIds.has(item.claudeId)) {
      excludedTest.push(item.claudeId);
      continue;
    }
    if (mode === 'work' && pubTestIds.has(item.claudeId)) {
      // Publication's testIds set protects work verification even if registry/manifests disappeared.
      excludedTest.push(item.claudeId);
      continue;
    }
    const cls = classifySession({
      home: realHome,
      claudeId: item.claudeId,
      profile: item.profile,
      authentic: item.authentic,
      authReason: item.authReason,
      journalFile: item.journalFile,
      regMs: item.regMs,
      workPublication: mode === 'work' ? publication : undefined,
      selectedAt: selection.selectedAt,
    });
    if (!cls.authentic) {
      unverified.push({ claudeId: item.claudeId, pid: item.pid, reason: cls.authReason });
      continue;
    }
    if (cls.membership === 'isolated' || cls.retired) {
      excludedTest.push(item.claudeId);
      continue;
    }
    if (mode === 'work') {
      if (cls.inTestSources || cls.membership !== 'work') {
        excludedTest.push(item.claudeId);
        continue;
      }
    } else {
      if (cls.membership !== 'probe' || cls.root !== targetRoot) {
        excludedTest.push(item.claudeId);
        continue;
      }
    }

    const firstRowMs = cls.firstRowMs;
    const regMs = item.regMs;
    const hasRole = Boolean(cls.role.inScope);

    // Known selected session (even if PID changed — Claude ID identifies the chat).
    if (selectedIds.has(item.claudeId)) {
      matched.push({ claudeId: item.claudeId, pid: item.pid, profile: item.profile });
      continue;
    }

    // Not in pre-switch selection: check Probe 25 strict exemption.
    // Ordinary non-orchestrator chat strictly after selectedAt (both firstRowMs and regMs strictly > selectedAtMs): exempt.
    const strictlyAfter = Number.isFinite(firstRowMs) && firstRowMs > selection.selectedAtMs &&
      Number.isFinite(regMs) && regMs > selection.selectedAtMs;
    if (strictlyAfter && !hasRole) {
      exemptNew.push({ claudeId: item.claudeId, pid: item.pid, firstRowMs, regMs });
      continue;
    }

    // If a session is NOT an orchestrator (ordinary chat opened before selection with readable journal):
    // U8 keeps non-orchestrator chats out of scope.
    if (!hasRole && cls.journalReadable === true) {
      continue;
    }

    // Otherwise: either hasRole (entered role before/during/after selection without being selected),
    // OR unreadable/unknown time on a work session -> real U11 mismatch!
    unexpected.push({
      claudeId: item.claudeId,
      profile: item.profile,
      pid: item.pid,
      firstRowMs: Number.isFinite(firstRowMs) ? firstRowMs : null,
      regMs: Number.isFinite(regMs) ? regMs : null,
      hasRole,
      reason: hasRole
        ? 'чат с ролью оркестратора не вошёл в предварительный выбор U11'
        : 'время начала или регистрации чата равно, раньше или неизвестно относительно выбора U11',
    });
  }

  if (unexpected.length > 0) {
    return {
      ok: false,
      mismatch: true,
      reason: 'расхождение предварительного выбора U11: ' + unexpected.map(u => u.claudeId).join(', '),
      unexpected,
      matched,
      exemptNew,
      excludedTest,
      unverified,
    };
  }
  return {
    ok: true,
    mismatch: false,
    reason: null,
    unexpected: [],
    matched,
    exemptNew,
    excludedTest,
    unverified,
  };
}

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

// --- U6 In-Chat Adapter Integrity & Recovery ---

export function computeAdapterHashes(packRoot, files = ADAPTER_RELATIVE_FILES) {
  const realPack = fs.realpathSync(path.resolve(packRoot));
  const hashes = {};
  for (const rel of files) {
    const full = path.join(realPack, rel);
    const raw = readRegularFile(full, { allowMultiLink: true });
    if (raw === null) throw new Error('отсутствует файл адаптера: ' + rel);
    hashes[rel] = sha(raw);
  }
  return hashes;
}

// Stage an immutable copy of the new release's adapter files inside <root>/workbench/adapter/<opId>/
// so after rollback (when plugin caches revert to the previous version) the new release's
// verified adapter files remain intact and match operation.adapterFiles sha256!
export function stageAdapterCopy(root, opId, sourcePackRoot, files = ADAPTER_RELATIVE_FILES) {
  const realRoot = fs.realpathSync(path.resolve(root));
  const realSrc = fs.realpathSync(path.resolve(sourcePackRoot));
  const destRoot = path.join(realRoot, 'workbench/adapter', opId);
  const hashes = {};
  for (const rel of files) {
    const src = path.join(realSrc, rel);
    const raw = readRegularFile(src, { allowMultiLink: true });
    if (raw === null) throw new Error('отсутствует файл адаптера: ' + rel);
    const dest = path.join(destRoot, rel);
    durableDir(path.dirname(dest));
    const temp = `${dest}.${crypto.randomUUID()}.tmp`;
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.writeFileSync(fd, raw); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, dest);
    syncDir(path.dirname(dest));
    hashes[rel] = sha(raw);
  }
  return { adapterPackRoot: destRoot, adapterFiles: hashes };
}

export function verifyAdapterIntegrity(packRoot, expectedHashes) {
  if (!expectedHashes || typeof expectedHashes !== 'object' || !Object.keys(expectedHashes).length) {
    return { ok: false, reason: 'в операции не записаны sha256 файлов адаптера' };
  }
  let realPack;
  try { realPack = fs.realpathSync(path.resolve(packRoot)); }
  catch { return { ok: false, reason: 'отсутствует каталог пакета адаптера' }; }
  for (const [rel, expected] of Object.entries(expectedHashes)) {
    const full = path.join(realPack, rel);
    let raw;
    try { raw = readRegularFile(full, { allowMultiLink: true }); }
    catch (error) { return { ok: false, reason: `повреждён файл адаптера ${rel}: ${error.message}` }; }
    if (raw === null) return { ok: false, reason: 'отсутствует файл адаптера ' + rel };
    if (sha(raw) !== expected) {
      return { ok: false, reason: 'не совпал sha256 файла адаптера ' + rel };
    }
  }
  return { ok: true, reason: null };
}

// Evaluate whether an affected chat exits U3 hold / adoption wait and continues
// in the same conversation via the previous-rules adapter from the new release.
export function evaluateAdapterRecovery({
  home = os.homedir(),
  monoRoot = null,
  root = null,
  claudeId,
  profile,
  configDir,
  journalFile = null,
  publication = null,
  operation = null,
  packRoot = null,
  currentClock = null,
  unloadIntervals = [],
  recordedPid = null,
  registrationConfirmedClock = null,
  baselineReadyAtMs = NaN,
  checkAlive = true,
  isPidAlive = pidAlive,
}) {
  const realHome = fs.realpathSync(path.resolve(home));
  const resolvedMonoRoot = monoRoot ? fs.realpathSync(path.resolve(monoRoot)) : monoStateRoot(realHome);
  const targetRoot = root ? fs.realpathSync(path.resolve(root)) : resolvedMonoRoot;

  // Step 1: Verify process registration, liveness & Claude version (>= 2.1.295).
  // A process-less chat has no version; on return with new PID we re-verify version & rights.
  const proc = readSessionProcessRecord(configDir, claudeId, { checkAlive: false });
  const livePid = proc.found && proc.pid ? proc.pid : null;
  const alive = checkAlive ? (livePid !== null && Boolean(isPidAlive(livePid))) : Boolean(proc.found);
  if (!proc.found || proc.error || !proc.record || !alive) {
    return {
      eligible: false,
      allow: false,
      reason: proc.error ?? 'не подтверждена регистрация активного процесса Claude',
    };
  }
  if (!isSupportedClaudeVersion(proc.record.version, MIN_CLAUDE_VERSION)) {
    return {
      eligible: false,
      allow: false,
      reason: `версия процесса Claude (${proc.record.version ?? 'неизвестна'}) ниже ${MIN_CLAUDE_VERSION}`,
    };
  }
  const regMs = parseStampMs(proc.record.procStart);
  const jFile = journalFile ?? locateSessionJournal(configDir, claudeId, proc.record.cwd ?? null);

  // Step 2: Recompute U27 classification automatically before adapter decision.
  let workPub = null;
  try { workPub = readPublication(resolvedMonoRoot, { home: realHome, mode: 'work', allowLegacyPub0: true }); }
  catch { workPub = null; }
  const cls = classifySession({
    home: realHome,
    claudeId,
    profile,
    authentic: true,
    journalFile: jFile,
    regMs,
    workPublication: workPub,
  });
  if (cls.membership === 'isolated') {
    return { eligible: false, allow: false, isolated: true, reason: cls.isolatedReason, classification: cls };
  }
  if (!cls.role.inScope) {
    return { eligible: false, allow: true, outOfScope: true, classification: cls };
  }

  // Step 3: Dead operation WITH readyAt unclosed collection exception («Возврат процесса» item 7):
  // stays held by U3 until U4 adoption, never bypasses via adapter.
  if (operation?.deadWithReadyAt === true && !operation?.collected) {
    return {
      eligible: false,
      allow: false,
      reason: 'незакрытый сбор мёртвой операции с readyAt — чат остаётся на принятии по U4',
      classification: cls,
    };
  }

  // Already adopted current publication -> ordinary path, no adapter needed.
  if (publication && !publication.legacyPub0 && hasValidAdoption({ root: targetRoot, publication, profile, claudeId, journalFile: jFile })) {
    return { eligible: false, allow: true, adopted: true, classification: cls };
  }

  // Step 4: Determine adapter eligibility trigger.
  let trigger = null;

  // (a) Waiting during incomplete rollback («возврат не завершён»).
  if (operation?.outcome === 'rollback-incomplete') {
    trigger = 'rollback-incomplete';
  }

  // (b) Did not adopt rollback within 60 s active time on U2 clock.
  if (!trigger && publication?.isRollback === true && operation?.readyClock && currentClock) {
    const win = evaluateActiveWindow({
      baseClock: operation.readyClock,
      lastClock: operation.lastClock ?? operation.readyClock,
      currentClock,
      unloadIntervals,
      limitSeconds: U6_ADAPTER_ROLLBACK_SECONDS,
    });
    if (win.status === 'ok' && win.expired) {
      trigger = 'rollback-timeout-60s';
    }
  }

  // (c) Older than previous / baseline release (including 0.75.0 chat on probe baseline in T9).
  if (!trigger && Number.isFinite(cls.firstRowMs)) {
    const prevThreshold = Number.isFinite(baselineReadyAtMs)
      ? baselineReadyAtMs
      : (publication?.previousReadyAt ? Date.parse(publication.previousReadyAt) : NaN);
    if (Number.isFinite(prevThreshold) && cls.firstRowMs < prevThreshold) {
      trigger = 'older-than-previous';
    }
  }

  // (d) Returned from unload (new PID for the same Claude ID).
  if (!trigger && recordedPid !== null && livePid !== null && recordedPid !== livePid) {
    trigger = 'returned-from-unload';
  }

  // (e) Registration confirmed after the 5-minute collection cap (U2).
  if (!trigger && registrationConfirmedClock && operation?.readyClock) {
    const sinceReady = evaluateActiveWindow({
      baseClock: operation.readyClock,
      lastClock: operation.readyClock,
      currentClock: registrationConfirmedClock,
      limitSeconds: U2_COLLECTION_CAP_SECONDS,
    });
    if (sinceReady.status === 'ok' && sinceReady.expired) {
      trigger = 'post-collection-cap';
    }
  }

  if (!trigger) {
    return {
      eligible: false,
      allow: false,
      reason: 'условия продолжения через адаптер не наступили — требуется принятие публикации',
      classification: cls,
    };
  }

  // Step 5: Verify adapter files match recorded sha256 (mismatch -> closed with reason, Н4!).
  // Prefer the new release's staged adapter copy (operation.adapterPackRoot), because after
  // rollback publication.packRoots points to the OLD release while adapterFiles hashes the NEW one!
  const effectivePack = packRoot ?? operation?.adapterPackRoot ?? publication?.packRoots?.[profile] ?? operation?.packRoots?.[profile] ?? null;
  if (operation?.adapterFiles) {
    if (!effectivePack) {
      return { eligible: false, allow: false, adapterCorrupt: true, reason: 'не определён каталог адаптера', classification: cls };
    }
    const integrity = verifyAdapterIntegrity(effectivePack, operation.adapterFiles);
    if (!integrity.ok) {
      return { eligible: false, allow: false, adapterCorrupt: true, reason: integrity.reason, classification: cls };
    }
  }

  return {
    eligible: true,
    allow: true,
    trigger,
    pid: livePid,
    pidChanged: recordedPid !== null && livePid !== null && recordedPid !== livePid,
    claudeVersion: proc.record.version,
    allowTestRoleOnly: cls.allowTestRoleOnly,
    adapterVerified: true,
    packRoot: effectivePack,
    classification: cls,
  };
}

// Execute a single action through the verified adapter.
// Checks authenticity + rights BEFORE real action; rejects revoked rights BEFORE write;
// a single action failure rejects ONLY that action (no lockout, next retry goes via adapter again).
export function executeThroughAdapter({
  recovery,
  toolName,
  allowedTools = null,
  revokedRights = [],
  roleKey = null,
  isWriteAction = false,
  runAction,
}) {
  if (!recovery?.eligible || !recovery.adapterVerified) {
    return {
      ok: false,
      blockedBeforeWrite: true,
      writeAttempted: false,
      sessionLocked: false,
      reason: recovery?.reason ?? 'адаптер не подтверждён',
    };
  }
  // Never allow test sessions (U27 / U12) to perform real Linear writes via adapter.
  if (recovery.allowTestRoleOnly && isWriteAction) {
    return {
      ok: false,
      blockedBeforeWrite: true,
      writeAttempted: false,
      sessionLocked: false,
      reason: 'тестовой сессии запрещена запись в Linear через адаптер (U12/U27)',
    };
  }
  // Reject any explicitly revoked right BEFORE executing the action.
  const bareTool = stripLinearPrefix(toolName);
  const revokedMatches = revokedRights.some(r =>
    r === toolName ||
    r.replace(/^mcp__linear__/u, '') === bareTool ||
    (roleKey && r === roleKey + ':' + bareTool),
  );
  if (revokedMatches) {
    return {
      ok: false,
      blockedBeforeWrite: true,
      writeAttempted: false,
      sessionLocked: false,
      reason: `отозванное право отклонено адаптером до записи: ${toolName}`,
    };
  }
  if (Array.isArray(allowedTools) && !allowedTools.includes(toolName)) {
    return {
      ok: false,
      blockedBeforeWrite: true,
      writeAttempted: false,
      sessionLocked: false,
      reason: `право на ${toolName} не выдано текущей роли`,
    };
  }
  try {
    const value = runAction();
    return {
      ok: true,
      writeAttempted: isWriteAction,
      sessionLocked: false,
      value,
    };
  } catch (error) {
    // Reject ONLY this action; no session lockout, retry goes through adapter again.
    return {
      ok: false,
      actionFailed: true,
      writeAttempted: isWriteAction,
      sessionLocked: false,
      reason: error.message,
    };
  }
}

// --- Probe-Root Baseline Copy, Controlled Failure (U9) & Termination (T4 item 5) ---

export const controlledFaultPath = probeRoot => path.join(probeRoot, 'workbench/controlled-fault.json');
export const probeBaselinePath = probeRoot => path.join(probeRoot, 'workbench/baseline.json');

function copyTreeReadOnly(src, dest) {
  fs.mkdirSync(dest, { recursive: true, mode: 0o755 });
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(s), d);
    } else if (entry.isDirectory()) {
      copyTreeReadOnly(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
      fs.chmodSync(d, 0o444);
    }
  }
}

function lockDirReadOnly(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) lockDirReadOnly(full);
  }
  fs.chmodSync(dir, 0o555);
}

export function unlockDirTree(dir) {
  if (!stat(dir)) return;
  fs.chmodSync(dir, 0o755);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) unlockDirTree(full);
    else if (entry.isFile()) fs.chmodSync(full, 0o644);
  }
}

export function createReadOnlyBaselineCopy(probeRoot, sourcePackRoot) {
  const realProbe = fs.realpathSync(path.resolve(probeRoot));
  const realSrc = fs.realpathSync(path.resolve(sourcePackRoot));
  const baselineDir = path.join(realProbe, 'baseline');
  if (stat(baselineDir)) {
    unlockDirTree(baselineDir);
    fs.rmSync(baselineDir, { recursive: true, force: true });
  }
  copyTreeReadOnly(realSrc, baselineDir);
  lockDirReadOnly(baselineDir);
  return baselineDir;
}

export function recordControlledFault(probeRoot, { type, operationId = null, note = null }) {
  const allowed = ['install-interrupt', 'pack-corrupt', 'installer-death'];
  if (!allowed.includes(type)) {
    throw new Error('неизвестный тип контролируемого сбоя U9: ' + type);
  }
  const realProbe = fs.realpathSync(path.resolve(probeRoot));
  const record = {
    schema: 1,
    type,
    operationId,
    note,
    recordedAt: new Date().toISOString(),
    provenReads: [],
  };
  atomicJson(controlledFaultPath(realProbe), record);
  return record;
}

export function readControlledFault(probeRoot) {
  const realProbe = stat(probeRoot)?.isDirectory() ? fs.realpathSync(probeRoot) : path.resolve(probeRoot);
  const raw = readRegularFile(controlledFaultPath(realProbe));
  if (raw === null) return null;
  try { return JSON.parse(raw); }
  catch { return null; }
}

export function recordControlledFaultProvenRead(probeRoot, claudeId) {
  if (!validId(claudeId)) throw new Error('неверный Claude ID для подтверждения чтения после сбоя');
  const current = readControlledFault(probeRoot);
  if (!current) throw new Error('нет записи контролируемого сбоя в корне проб');
  const next = {
    ...current,
    provenReads: [...new Set([...(current.provenReads ?? []), claudeId])].sort(),
  };
  atomicJson(controlledFaultPath(probeRoot), next);
  return next;
}

export function canRemoveControlledFaultEntry(probeRoot, expectedSessionIds = []) {
  const fault = readControlledFault(probeRoot);
  if (!fault) return true;
  const proven = new Set(fault.provenReads ?? []);
  return expectedSessionIds.length > 0 && expectedSessionIds.every(id => proven.has(id));
}

// Restore temporary U3 hook entry for a probe root if a controlled fault damaged or removed it,
// WITHOUT touching foreign settings or work root entries.
export function ensureProbeBoundaryEntryRestored({
  probeRoot,
  workRoot,
  label,
  profiles,
  manifest,
  sourceScriptsDir = import.meta.dirname,
  nodeBin = process.execPath,
  jqBin = JQ_DEFAULT_BIN,
}) {
  if (!validProbeLabel(label)) throw new Error('неверная метка корня проб: ' + label);
  const effectiveScriptsDir = fs.existsSync(path.join(sourceScriptsDir, 'workbench-operation.mjs'))
    ? sourceScriptsDir
    : import.meta.dirname;
  const { script: boundaryScript } = installBoundaryScript(probeRoot, effectiveScriptsDir);
  const tag = 'probe:' + label;
  const restored = [];
  for (const prof of profiles) {
    const addressed = (manifest.sessions ?? [])
      .filter(s => s.profile === prof.name)
      .map(s => s.claudeId);
    const entry = buildU3HookEntry({
      tag,
      sessionIds: addressed,
      root: probeRoot,
      monoRoot: workRoot,
      profile: prof.name,
      configDir: prof.dir,
      mode: 'probe',
      boundaryScript,
      nodeBin,
      jqBin,
    });
    const sf = path.join(prof.dir, 'settings.json');
    upsertSettingsHook(sf, tag, entry);
    restored.push(sf);
  }
  return { boundaryScript, restored };
}

// Terminate a probe (orchestrator stop, observer death, unrecorded failure, or unproven reading):
// isolates all addressed sessions in test-registry.json WITHOUT touching work root or work chats.
export function isolateProbeSessionsInRegistry(workRoot, sessionIds, reason) {
  const realWork = fs.realpathSync(path.resolve(workRoot));
  const file = testRegistryPath(realWork);
  const raw = readRegularFile(file);
  if (raw === null) return { updated: false, isolated: [] };
  const data = JSON.parse(raw);
  const targetSet = new Set(sessionIds.filter(validId));
  const now = new Date().toISOString();
  const isolated = [];
  const nextEntries = data.entries.map(entry => {
    if (!targetSet.has(entry.claudeId) || entry.retired) return entry;
    isolated.push(entry.claudeId);
    return { ...entry, isolated: true, isolationReason: reason, updatedAt: now };
  });
  const sorted = [...nextEntries].sort((a, b) => a.claudeId.localeCompare(b.claudeId));
  const payload = {
    schema: data.schema,
    entries: sorted,
    digest: crypto.createHash('sha256').update(canonical(sorted)).digest('hex'),
  };
  atomicJson(file, payload);
  return { updated: true, isolated };
}

// --- «Возврат процесса» (T5 read-only dead-operation recovery & U6 releasing Mono exception) ---

const BOOT_UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const SHELL_META_RE = /[;&|`$<>()\\\r\n]/u;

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

export function resolveActivePublicationForDeadOp(root, op, { home = os.homedir() } = {}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  let onDiskPub = null;
  try {
    onDiskPub = readPublication(realRoot, { home, mode: 'work', allowLegacyPub0: true });
    if (onDiskPub && onDiskPub.ready === false) {
      return null;
    }
  } catch { return null; }
  if (op?.rollbackIntent?.priorReadySha256 || op?.rollbackIntent?.priorVersion) {
    return {
      source: 'rollback-target',
      version: op.rollbackIntent.priorVersion ?? null,
      sha: op.rollbackIntent.priorSha ?? null,
      packRoots: op.rollbackIntent.priorPackRoots ?? op.packRoots ?? {},
      readySha256: op.rollbackIntent.priorReadySha256 ?? op.preOpReadySha256 ?? null,
    };
  }
  if (onDiskPub && onDiskPub.ready) {
    return {
      source: onDiskPub.legacyPub0 ? 'pub0' : `pub-${onDiskPub.number}`,
      version: onDiskPub.version,
      packRoots: onDiskPub.packRoots ?? op?.packRoots ?? {},
      readySha256: onDiskPub.readySha256 ?? op?.preOpReadySha256 ?? null,
      publication: onDiskPub,
    };
  }
  if (op?.preOpReadySha256) {
    return {
      source: 'pre-op',
      version: null,
      packRoots: op.packRoots ?? {},
      readySha256: op.preOpReadySha256,
    };
  }
  return null;
}

export function verifyPlacesAgainstActivePublication(root, op, {
  home = os.homedir(),
  places = null,
  verifyPlace = null,
} = {}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const activePub = resolveActivePublicationForDeadOp(realRoot, op, { home });
  if (!activePub) {
    return { ok: false, reason: 'место не сверено, нужен Deploy', mismatches: ['отсутствует действующая публикация'], activePublication: null };
  }
  // Verify ready.json against active publication if a readySha256 expectation exists.
  const expectedReadySha = op?.preOpReadySha256 ?? activePub.readySha256 ?? null;
  if (expectedReadySha) {
    const readyRaw = readRegularFile(path.join(realRoot, 'workbench/ready.json'));
    if (readyRaw === null || claudeReadyDigest(readyRaw) !== expectedReadySha) {
      return {
        ok: false,
        reason: 'место не сверено, нужен Deploy',
        mismatches: ['ready.json не совпадает с действующей публикацией'],
        activePublication: activePub,
      };
    }
  }
  const recordedPlaces = op?.preOpPlacesSha256 && typeof op.preOpPlacesSha256 === 'object'
    ? op.preOpPlacesSha256
    : null;
  const targetPlaces = Array.isArray(places) && places.length
    ? places
    : (recordedPlaces ? Object.keys(recordedPlaces) : []);
  if (targetPlaces.length === 0) {
    if (op?.startedReplacement) {
      return {
        ok: false,
        reason: 'место не сверено, нужен Deploy',
        mismatches: ['отсутствуют sha256 мест до начала замен'],
        activePublication: activePub,
      };
    }
    return { ok: true, reason: null, mismatches: [], activePublication: activePub };
  }
  const mismatches = [];
  for (const placeDir of targetPlaces) {
    const rec = recordedPlaces?.[placeDir] ?? recordedPlaces?.[path.resolve(placeDir)] ?? null;
    if (typeof verifyPlace === 'function') {
      const v = verifyPlace(placeDir, rec, activePub);
      if (!v || v.ok !== true) mismatches.push(v?.reason ?? placeDir);
      continue;
    }
    if (!rec || typeof rec.sha256 !== 'string') {
      mismatches.push(`нет эталонного sha256 для ${placeDir}`);
      continue;
    }
    const snap = computePlaceSnapshotSha256(placeDir, { kind: rec.kind ?? 'claude' });
    if (!snap.ok || snap.sha256 !== rec.sha256) {
      mismatches.push(snap.ok ? `изменился sha256 места ${placeDir}` : `${placeDir}: ${snap.reason}`);
    }
  }
  if (mismatches.length > 0) {
    return { ok: false, reason: 'место не сверено, нужен Deploy', mismatches, activePublication: activePub };
  }
  return { ok: true, reason: null, mismatches: [], activePublication: activePub };
}

// Unified read-only «Возврат процесса» decision for U3, role entry, U10, launch guard, M1, and Deploy.
// Never writes to disk and never invokes a model.
export function evaluateProcessReturn(root, options = {}) {
  const status = isOperationDeadReadOnly(root, options);
  if (!status.exists) {
    return { applies: false, dead: false, hasReadyAt: false, allowAction: true, operation: null };
  }
  if (status.unreadable) {
    return { applies: false, dead: false, unreadable: true, hasReadyAt: false, allowAction: false, reason: status.reason, operation: null };
  }
  if (options.expectedOperationId && status.operation?.id !== options.expectedOperationId) {
    return { applies: false, dead: false, hasReadyAt: status.hasReadyAt, allowAction: false, reason: 'номер операции не совпадает', operation: status.operation };
  }
  if (!status.dead) {
    return { applies: false, dead: false, hasReadyAt: status.hasReadyAt, allowAction: false, reason: status.reason, operation: status.operation };
  }
  const op = status.operation;
  if (!status.hasReadyAt) {
    const check = verifyPlacesAgainstActivePublication(root, op, options);
    if (check.ok) {
      return {
        applies: true,
        dead: true,
        bootChanged: Boolean(status.bootChanged),
        hasReadyAt: false,
        allowAction: true,
        bypassHoldU3: true,
        bypassEntryBan: true,
        bypassOpHalt: true,
        bypassM1: true,
        allowLockReclaim: true,
        activePublication: check.activePublication,
        reason: null,
        operation: op,
      };
    }
    return {
      applies: true,
      dead: true,
      bootChanged: Boolean(status.bootChanged),
      hasReadyAt: false,
      allowAction: false,
      bypassHoldU3: false,
      bypassEntryBan: false,
      bypassOpHalt: false,
      bypassM1: false,
      allowLockReclaim: false,
      mismatches: check.mismatches,
      reason: 'место не сверено, нужен Deploy',
      operation: op,
    };
  }
  // Dead operation WITH readyAt: release is active; next Deploy completes collection/rollback.
  return {
    applies: true,
    dead: true,
    bootChanged: Boolean(status.bootChanged),
    hasReadyAt: true,
    releaseActive: true,
    awaitingNextDeploy: !op.collected,
    allowAction: false,
    reason: 'операция мертва после готовности; сбор закончит следующий Deploy',
    operation: op,
  };
}

// Narrow U3 recovery exception resolving the U6 «Открыто» deadlock for the releasing Mono orchestrator:
// ONLY when an operation is proven dead WITH readyAt (not yet collected), ONLY for Mono's own
// releasing orchestrator in work mode, and ONLY for a direct non-chained `node` invocation of
// `scripts/pack-install.mjs` or `scripts/deploy.mjs` inside the verified ready publication's pack.
export function isReleasingMonoRecoveryCall({
  mode,
  cls,
  cwd,
  monoRoot,
  publication,
  profile,
  input,
}) {
  if (mode !== 'work' || !cls?.role?.inScope) {
    return { allow: false, reason: 'не рабочий оркестратор' };
  }
  if (input?.tool_name !== 'Bash') {
    return { allow: false, reason: 'разрешён только запуск восстановления Deploy или установщика' };
  }
  const cmd = input?.tool_input?.command;
  if (typeof cmd !== 'string' || !cmd.trim() || SHELL_META_RE.test(cmd)) {
    return { allow: false, reason: 'недопустимая команда восстановления' };
  }
  const verifiedPack = publication?.packRoots?.[profile];
  if (typeof verifiedPack !== 'string' || !path.isAbsolute(verifiedPack)) {
    return { allow: false, reason: 'нет проверенного пакета публикации' };
  }
  let realPack;
  try { realPack = fs.realpathSync(verifiedPack); }
  catch { return { allow: false, reason: 'недоступен пакет публикации' }; }
  let ready = null;
  try {
    const raw = readRegularFile(path.join(monoRoot, 'workbench/ready.json'));
    if (!raw || (publication?.readySha256 && claudeReadyDigest(raw) !== publication.readySha256)) {
      return { allow: false, reason: 'ready.json не совпадает с проверенной публикацией' };
    }
    ready = JSON.parse(raw);
  } catch { return { allow: false, reason: 'не читается ready.json' }; }
  const monoProduct = (ready?.products ?? []).find(p => p?.binding?.product === 'mono-agent-workflow');
  const allowedRoots = [
    ...(monoProduct?.binding?.productRoot ? [monoProduct.binding.productRoot] : []),
    ...((monoProduct?.binding?.checkouts ?? []).map(c => c.dir)),
  ].filter(Boolean).map(d => { try { return fs.realpathSync(d); } catch { return path.resolve(d); } });
  let realCwd = null;
  try { realCwd = cwd ? fs.realpathSync(cwd) : null; }
  catch { realCwd = cwd ? path.resolve(cwd) : null; }
  if (!realCwd || !allowedRoots.some(r => realCwd === r || realCwd.startsWith(r + path.sep))) {
    return { allow: false, reason: 'исключение восстановления доступно только выпускающему оркестратору Mono' };
  }
  const tokens = [];
  const tokenRe = /'([^']*)'|"([^"]*)"|(\S+)/gu;
  let m;
  while ((m = tokenRe.exec(cmd.trim())) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  if (tokens.length < 2 || (tokens[0] !== 'node' && !(path.isAbsolute(tokens[0]) && path.basename(tokens[0]) === 'node'))) {
    return { allow: false, reason: 'команда восстановления должна запускаться напрямую через node' };
  }
  let scriptPath;
  try { scriptPath = fs.realpathSync(path.resolve(realCwd, tokens[1])); }
  catch { return { allow: false, reason: 'скрипт восстановления не найден' }; }
  const allowedScripts = [
    path.join(realPack, 'scripts/pack-install.mjs'),
    path.join(realPack, 'scripts/deploy.mjs'),
  ].map(s => { try { return fs.realpathSync(s); } catch { return s; } });
  if (!allowedScripts.includes(scriptPath)) {
    return { allow: false, reason: 'разрешён только проверенный pack-install.mjs или deploy.mjs активной публикации' };
  }
  return { allow: true, script: scriptPath, packRoot: realPack };
}

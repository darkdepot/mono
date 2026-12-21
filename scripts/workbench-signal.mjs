#!/usr/bin/env node
// Permanent out-of-pack ConfigChange (`asyncRewake`) signal handler (T8 / MONO-925).
// Lives beside workbench-boundary.mjs under <root>/hooks/ with ZERO plugin-cache imports.
// Never edits settings.json, transcripts or adoption records.
// Wakes ONLY eligible transitioning orchestrators (and U25 acceptance chats for work signal,
// or explicitly addressed sessions for probe signal) after readyAt, max 3 wakes per (session, pub).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { LIMIT_SECONDS } from './workbench-transition-proof.mjs';
import {
  atomicJson,
  classifyFreshness,
  classifySession,
  durableDir,
  hasValidAdoption,
  isSupportedClaudeVersion,
  locateSessionJournal,
  MIN_CLAUDE_VERSION,
  operationPath,
  readPublication,
  readRegularFile,
  readSessionProcessRecord,
  readSignalEntryMeta,
  readU4Bundle,
  resolveSessionPublication,
  validId,
  verifyInstalledBoundaryScript,
} from './workbench-publication.mjs';
import {
  evaluateActiveWindow,
  readMonotonicClock,
} from './workbench-operation.mjs';

export const WAKE_SLOTS_SECONDS = Object.freeze([0, 15, 30]);
export const MAX_WAKES_PER_SESSION = 3;
export const SIGNAL_CONFIRM_STATUS = 'запись подхвачена';
export const SIGNAL_HANDLER_TIMEOUT_MS = 8000;

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

export function signalsBaseDir(root) {
  return path.join(root, 'workbench/signals');
}

export function signalConfirmPath(root, opId, profile, claudeId) {
  return path.join(signalsBaseDir(root), 'confirm', `${opId}__${profile}__${claudeId}.json`);
}

export function writeSignalConfirm(root, { opId, profile, claudeId, signalNumber }) {
  if (!opId || !profile || !validId(claudeId)) return null;
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const file = signalConfirmPath(realRoot, opId, profile, claudeId);
  const payload = {
    schema: 1,
    opId,
    profile,
    claudeId,
    signalNumber,
    status: SIGNAL_CONFIRM_STATUS,
    at: new Date().toISOString(),
  };
  atomicJson(file, payload);
  return payload;
}

export function readSignalConfirm(root, opId, profile, claudeId) {
  if (!opId || !profile || !validId(claudeId)) return null;
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const raw = readRegularFile(signalConfirmPath(realRoot, opId, profile, claudeId));
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed?.opId === opId && parsed?.claudeId === claudeId && parsed?.status === SIGNAL_CONFIRM_STATUS ? parsed : null;
  } catch { return null; }
}

export function signalErrorsDir(root, opId) {
  return path.join(signalsBaseDir(root), 'errors', opId || 'global');
}

export function recordSignalHandlerError(root, { opId = null, profile = null, claudeId = null, reason }) {
  try {
    const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
    const dir = signalErrorsDir(realRoot, opId);
    durableDir(dir);
    const file = path.join(dir, `${Date.now()}-${crypto.randomUUID().slice(0, 8)}.json`);
    const entry = {
      schema: 1,
      opId,
      profile,
      claudeId,
      reason: String(reason ?? 'неизвестная ошибка обработчика сигнала'),
      at: new Date().toISOString(),
    };
    atomicJson(file, entry);
    return entry;
  } catch {
    return null;
  }
}

export function readSignalHandlerErrors(root, opId = null) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const dir = signalErrorsDir(realRoot, opId);
  if (!stat(dir)?.isDirectory()) return [];
  const rows = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = readRegularFile(path.join(dir, name));
      if (raw !== null) rows.push(JSON.parse(raw));
    } catch { /* ignore unreadable error entry */ }
  }
  return rows;
}

export function sessionWakeLogPath(root, pubNumber, profile, claudeId) {
  return path.join(signalsBaseDir(root), `pub-${pubNumber}`, profile, `${claudeId}.json`);
}

export function readSessionWakeLog(root, pubNumber, profile, claudeId) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const file = sessionWakeLogPath(realRoot, pubNumber, profile, claudeId);
  const raw = readRegularFile(file);
  if (raw === null) {
    return { schema: 1, pubNumber, profile, claudeId, lastSignalNumber: -1, wakes: [] };
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.wakes)) return parsed;
  } catch { /* fallback to empty log */ }
  return { schema: 1, pubNumber, profile, claudeId, lastSignalNumber: -1, wakes: [] };
}

export function appendSessionWakeLog(root, pubNumber, profile, claudeId, { signalNumber, slot, clock = null }) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const file = sessionWakeLogPath(realRoot, pubNumber, profile, claudeId);
  const cur = readSessionWakeLog(realRoot, pubNumber, profile, claudeId);
  if (cur.lastSignalNumber >= signalNumber) {
    return { recorded: false, duplicateSignal: true, log: cur };
  }
  if (cur.wakes.length >= MAX_WAKES_PER_SESSION) {
    return { recorded: false, maxWakesReached: true, log: cur };
  }
  const next = {
    schema: 1,
    pubNumber,
    profile,
    claudeId,
    lastSignalNumber: signalNumber,
    wakes: [
      ...cur.wakes,
      {
        slot: slot ?? cur.wakes.length,
        signalNumber,
        at: new Date().toISOString(),
        ...(clock ? { clock } : {}),
      },
    ],
  };
  atomicJson(file, next);
  return { recorded: true, duplicateSignal: false, maxWakesReached: false, log: next };
}

export function buildSilentWakeMessage(listFile, pubNumber) {
  return (
    `Публикация Workbench ${pubNumber} готова. ` +
    `Прочитай целиком одним вызовом Read (без offset и limit) список правил: ${listFile} ` +
    `и по порядку каждый файл правил и запись роли из последнего правила. ` +
    `Только Read, без Bash и без записей. ` +
    `Весь ход молчи, владельцу не пиши ни строки о версии, переходе или побудке; ` +
    `после чтения закончи ход только строкой <!-- linear:status:quiet -->.`
  );
}

function parseProcStart(stamp) {
  if (typeof stamp === 'number' && Number.isFinite(stamp)) return stamp > 1e12 ? stamp : stamp * 1000;
  if (typeof stamp === 'string') {
    const parsed = Date.parse(stamp.endsWith('Z') ? stamp : stamp + ' UTC');
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

function readActiveOpSafe(root) {
  const raw = readRegularFile(operationPath(root));
  if (raw === null) return null;
  try { return JSON.parse(raw); }
  catch { return null; }
}

// Evaluate one ConfigChange hook invocation purely from on-disk state (NOT from event details).
// Never edits settings.json. Returns { wake, exitCode, confirmed?, message?, listFile?, reason? }.
export function evaluateSignalHook(args, rawInput) {
  const {
    root,
    monoRoot,
    profile,
    configDir,
    settingsFile = path.join(configDir, 'settings.json'),
    mode = 'work',
    tag = mode === 'work' ? 'work' : null,
    expectedSid = null,
    home = os.homedir(),
    checkAlive = true,
    requireBoundaryIntegrity = true,
    readClock = null,
  } = args;

  let input;
  try { input = JSON.parse(rawInput); }
  catch { return { wake: false, exitCode: 0, reason: 'неверный JSON входа ConfigChange' }; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { wake: false, exitCode: 0, reason: 'пустой вход ConfigChange' };
  }
  const sid = input.session_id;
  if (!validId(sid) || (expectedSid && sid !== expectedSid)) {
    return { wake: false, exitCode: 0, reason: 'не подтверждён session_id' };
  }

  const resolvedMonoRoot = monoRoot ?? root;
  const resolvedRoot = root ?? resolvedMonoRoot;
  const effectiveTag = tag ?? (mode === 'work' ? 'work' : null);
  const integrityRoot = mode === 'probe' && resolvedRoot ? resolvedRoot : resolvedMonoRoot;
  if (requireBoundaryIntegrity && integrityRoot && !verifyInstalledBoundaryScript(integrityRoot, { requireSignal: true })) {
    const op = readActiveOpSafe(resolvedRoot);
    recordSignalHandlerError(resolvedRoot, { opId: op?.id ?? null, profile, claudeId: sid, reason: 'повреждён обработчик сигнала ConfigChange' });
    return { wake: false, exitCode: 0, reason: 'повреждён обработчик сигнала ConfigChange' };
  }

  // ConfigChange does not tell us who edited or what the signal number is:
  // always read our own tagged ConfigChange entry directly from settings.json.
  const meta = readSignalEntryMeta(settingsFile, effectiveTag);
  if (!meta.found) {
    return { wake: false, exitCode: 0, reason: meta.error ?? 'нет собственной записи сигнала в settings.json' };
  }
  if (meta.signalKind === 'init') {
    return { wake: false, exitCode: 0, reason: 'начальная установка обработчика до готовности' };
  }
  if (!Number.isInteger(meta.signalNumber) || meta.signalNumber <= 0) {
    return { wake: false, exitCode: 0, reason: 'нулевой или неверный номер сигнала' };
  }

  // Probe isolation: probe entry wakes/confirms ONLY explicitly addressed sessions in its own tag.
  if (mode === 'probe' && !meta.sessionIds.includes(sid)) {
    return { wake: false, exitCode: 0, reason: 'сессия не адресована временной записью пробы' };
  }

  // Process registration & Claude version check.
  const proc = readSessionProcessRecord(configDir, sid, { checkAlive });
  let authentic = true;
  let authReason = null;
  let regMs = NaN;
  if (!proc.found || proc.error || !proc.record) {
    authentic = false;
    authReason = proc.error ?? 'не совпала регистрация процесса Claude';
  } else {
    if (!isSupportedClaudeVersion(proc.record.version, MIN_CLAUDE_VERSION)) {
      return { wake: false, exitCode: 0, reason: 'версия процесса Claude ниже минимальной' };
    }
    if (input.cwd && proc.record.cwd && path.resolve(input.cwd) !== path.resolve(proc.record.cwd)) {
      authentic = false;
      authReason = 'рабочая папка регистрации не совпадает с сессией';
    }
    regMs = parseProcStart(proc.record.procStart);
  }

  const journalFile = (typeof input.transcript_path === 'string' && stat(input.transcript_path)?.isFile())
    ? fs.realpathSync(input.transcript_path)
    : locateSessionJournal(configDir, sid, input.cwd ?? proc.record?.cwd ?? null);

  let workPublication;
  try {
    workPublication = readPublication(resolvedMonoRoot, { home, mode: 'work', allowLegacyPub0: true });
  } catch (error) {
    const op = readActiveOpSafe(resolvedRoot);
    recordSignalHandlerError(resolvedRoot, { opId: op?.id ?? null, profile, claudeId: sid, reason: error.message });
    return { wake: false, exitCode: 0, reason: 'ошибка чтения публикации: ' + error.message };
  }

  // Fresh T2 three-axis classification BEFORE every confirmation or wake (U27).
  const cls = classifySession({
    home,
    claudeId: sid,
    profile,
    authentic,
    authReason,
    journalFile,
    regMs,
    knownOrchestrator: false,
    workPublication,
  });

  // Never wake or emit output for unauthenticated, isolated, or out-of-scope chats
  // (ordinary chats, CLI, Codex, workers, retired/completed/archived IDs).
  if (!cls.authentic || cls.membership === 'isolated' || !cls.role.inScope) {
    return { wake: false, exitCode: 0, reason: cls.authReason ?? cls.isolatedReason ?? 'чат вне охвата оркестраторов U8' };
  }

  // Pre-pause confirmation edit (`signalKind === 'confirm'`): record pickup receipt and exit 0 WITHOUT waking!
  if (meta.signalKind === 'confirm') {
    const activeOp = readActiveOpSafe(resolvedRoot);
    const confirmOpId = meta.opId ?? activeOp?.id ?? null;
    if (!confirmOpId) {
      return { wake: false, exitCode: 0, reason: 'нет номера операции для подтверждения' };
    }
    // Confirm only sessions in scope of this root (work + U25 acceptance for work; addressed probe chats for probe).
    const eligibleConfirm = mode === 'probe'
      ? (cls.membership === 'probe' && cls.root && fs.realpathSync(cls.root) === fs.realpathSync(resolvedRoot))
      : (cls.membership === 'work' || (cls.membership === 'probe' && cls.purpose === 'acceptance' && !cls.handedOver && !cls.retired));
    if (!eligibleConfirm) {
      return { wake: false, exitCode: 0, reason: 'сессия не участвует в подтверждении этого корня' };
    }
    const receipt = writeSignalConfirm(resolvedRoot, {
      opId: confirmOpId,
      profile,
      claudeId: sid,
      signalNumber: meta.signalNumber,
    });
    return {
      wake: false,
      confirmed: true,
      status: SIGNAL_CONFIRM_STATUS,
      receipt,
      exitCode: 0,
    };
  }

  // --- Wake mode (`signalKind === 'wake'`) ---
  // Determine eligibility strictly per U27 / U25.
  if (mode === 'work') {
    const isWorkChat = cls.membership === 'work';
    const isU25Acceptance = cls.membership === 'probe' && cls.purpose === 'acceptance' && !cls.handedOver && !cls.retired;
    if (!isWorkChat && !isU25Acceptance) {
      return { wake: false, exitCode: 0, reason: 'тестовая сессия не будится рабочим сигналом' };
    }
  } else {
    if (cls.membership !== 'probe' || !cls.root || fs.realpathSync(cls.root) !== fs.realpathSync(resolvedRoot)) {
      return { wake: false, exitCode: 0, reason: 'сессия принадлежит другому корню' };
    }
  }

  const resolved = resolveSessionPublication({
    home,
    classification: cls,
    workPublication,
    requestedMode: mode === 'work' ? 'work' : 'probe',
  });
  if (!resolved.ok) {
    return { wake: false, exitCode: 0, reason: resolved.reason };
  }
  const { root: targetRoot, publication } = resolved;

  // Must have readyAt in publication (and active work operation must also have readyAt and NOT be holding U3).
  if (!publication?.ready || !publication.readyAt || publication.legacyPub0 || publication.number < 1) {
    return { wake: false, exitCode: 0, reason: 'публикация ещё не готова' };
  }
  const activeOp = readActiveOpSafe(targetRoot);
  if (activeOp && activeOp.open === true) {
    if (!activeOp.readyAt || activeOp.holdU3 === true) {
      return { wake: false, exitCode: 0, reason: 'операция ещё не записала readyAt или держит U3' };
    }
    if (activeOp.collected === true) {
      return { wake: false, exitCode: 0, reason: 'сбор операции уже закрыт' };
    }
  } else if (mode === 'work' && !activeOp) {
    // Work signal only wakes during an open collecting operation (never stale edits after collection closed).
    return { wake: false, exitCode: 0, reason: 'нет открытой операции сбора' };
  }

  // Fresh chats are NEVER woken (U7).
  const targetFreshness = classifyFreshness({
    firstRowMs: cls.firstRowMs,
    regMs,
    readyAtMs: Date.parse(publication.readyAt),
  }).freshness;
  if (targetFreshness === 'fresh') {
    return { wake: false, exitCode: 0, reason: 'свежий чат не будится' };
  }

  // Already adopted chats are NEVER woken.
  if (hasValidAdoption({ root: targetRoot, publication, profile, claudeId: sid, journalFile })) {
    return { wake: false, exitCode: 0, reason: 'публикация уже принята' };
  }

  // Check active-time deadline on U2 clock if collection state tracks this session.
  const sessTrack = activeOp?.collection?.sessions?.[sid] ?? null;
  if (sessTrack?.failed || sessTrack?.isolated) {
    return { wake: false, exitCode: 0, reason: 'сессия уже отмечена как проваленная или изолированная' };
  }
  const currentClk = readMonotonicClock({ readClock });
  let activeWin = null;
  if (sessTrack?.baseClock && currentClk.ok) {
    activeWin = evaluateActiveWindow({
      baseClock: sessTrack.baseClock,
      lastClock: activeOp.collection?.lastClock ?? sessTrack.baseClock,
      currentClock: currentClk.reading,
      unloadIntervals: sessTrack.unloadIntervals ?? [],
      limitSeconds: BigInt(activeOp.collection?.limitSeconds ?? Number(LIMIT_SECONDS)),
    });
    if (activeWin.status === 'boot-changed' || (activeWin.status === 'ok' && activeWin.expired)) {
      return { wake: false, exitCode: 0, expired: true, reason: 'срок перехода по часам U2 истёк или сменилась загрузка Mac' };
    }
  }

  // Per-session targeting in shared profiles: if the collector recorded explicit target sessions
  // for this signalNumber, NEVER wake other sessions in the same profile (prevents burning their
  // 3-wake budget early when another chat in the same profile unloaded and shifted its slots!).
  const recordedSignals = activeOp?.collection?.signalsSent;
  if (Array.isArray(recordedSignals)) {
    const sigRec = recordedSignals.find(item => item && item.signalNumber === meta.signalNumber);
    if (sigRec && Array.isArray(sigRec.slots) && sigRec.slots.length > 0 &&
        !sigRec.slots.some(s => s && s.claudeId === sid)) {
      return { wake: false, exitCode: 0, reason: 'сигнал адресован другим сессиям этого профиля' };
    }
  }

  // Also enforce each session's own U2 active-time slot threshold (0, 15, 30 s) before consuming a wake!
  const curWakeLog = readSessionWakeLog(targetRoot, publication.number, profile, sid);
  if (curWakeLog.wakes.length >= MAX_WAKES_PER_SESSION) {
    return {
      wake: false,
      exitCode: 0,
      duplicateSignal: false,
      maxWakesReached: true,
      reason: 'достигнут предел трёх побудок',
    };
  }
  if (activeWin?.status === 'ok' && sessTrack?.baseClock) {
    const nextSlotSec = WAKE_SLOTS_SECONDS[curWakeLog.wakes.length] ?? WAKE_SLOTS_SECONDS[WAKE_SLOTS_SECONDS.length - 1];
    const slotThresholdTicks = BigInt(nextSlotSec) * BigInt(sessTrack.baseClock.freq);
    if (BigInt(activeWin.activeTicks) < slotThresholdTicks) {
      return { wake: false, exitCode: 0, reason: 'срок следующей побудки для этой сессии ещё не наступил' };
    }
  }

  // Check U4 bundle exists & matches publication before waking.
  let u4 = null;
  try { u4 = readU4Bundle(targetRoot, publication.number, profile, sid); }
  catch (error) {
    recordSignalHandlerError(targetRoot, { opId: activeOp?.id ?? null, profile, claudeId: sid, reason: error.message });
    return { wake: false, exitCode: 0, reason: error.message };
  }
  if (!u4 || u4.readySha256 !== publication.readySha256) {
    recordSignalHandlerError(targetRoot, {
      opId: activeOp?.id ?? null,
      profile,
      claudeId: sid,
      reason: `отсутствует или не совпадает список U4 публикации ${publication.number}`,
    });
    return { wake: false, exitCode: 0, reason: 'отсутствует или не совпадает список U4' };
  }

  // Enforce max 3 wakes per (session, publicationNumber) and dedupe repeated signal numbers!
  const wakeAppend = appendSessionWakeLog(targetRoot, publication.number, profile, sid, {
    signalNumber: meta.signalNumber,
    slot: null,
    clock: currentClk.ok ? currentClk.reading : null,
  });
  if (!wakeAppend.recorded) {
    return {
      wake: false,
      exitCode: 0,
      duplicateSignal: wakeAppend.duplicateSignal,
      maxWakesReached: wakeAppend.maxWakesReached,
      reason: wakeAppend.duplicateSignal ? 'сигнал уже обработан' : 'достигнут предел трёх побудок',
    };
  }

  return {
    wake: true,
    exitCode: 2,
    publicationNumber: publication.number,
    signalNumber: meta.signalNumber,
    wakeCount: wakeAppend.log.wakes.length,
    listFile: u4.list.file,
    message: buildSilentWakeMessage(u4.list.file, publication.number),
  };
}

if (import.meta.url === `file://${process.argv[1]}` || (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)))) {
  const timer = setTimeout(() => {
    process.exit(0);
  }, SIGNAL_HANDLER_TIMEOUT_MS);
  timer.unref();
  let parsedArgs = null;
  try {
    const { values } = parseArgs({
      options: {
        root: { type: 'string' },
        'mono-root': { type: 'string' },
        profile: { type: 'string' },
        'config-dir': { type: 'string' },
        'settings-file': { type: 'string' },
        mode: { type: 'string', default: 'work' },
        tag: { type: 'string', default: 'work' },
        'expected-sid': { type: 'string' },
      },
    });
    parsedArgs = values;
    const raw = fs.readFileSync(0, 'utf8');
    const verdict = evaluateSignalHook({
      root: values.root,
      monoRoot: values['mono-root'] ?? values.root,
      profile: values.profile,
      configDir: values['config-dir'],
      settingsFile: values['settings-file'],
      mode: values.mode,
      tag: values.tag,
      expectedSid: values['expected-sid'],
    }, raw);
    clearTimeout(timer);
    if (verdict.wake && verdict.message) {
      console.error(verdict.message);
      process.exit(2);
    }
    process.exit(0);
  } catch (error) {
    clearTimeout(timer);
    if (parsedArgs?.root || parsedArgs?.['mono-root']) {
      const targetRoot = parsedArgs.root ?? parsedArgs['mono-root'];
      const op = readActiveOpSafe(targetRoot);
      recordSignalHandlerError(targetRoot, {
        opId: op?.id ?? null,
        profile: parsedArgs.profile ?? null,
        claudeId: parsedArgs['expected-sid'] ?? null,
        reason: error?.message ?? 'сбой обработчика сигнала',
      });
    }
    process.exit(0);
  }
}

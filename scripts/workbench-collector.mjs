// U2 Monotonic Clock verification, pre-pause confirmation wait, active-time collection
// loop (0/15/30 s signals, 60 s adoption window, 5 min cap up to 359 s, unload leave/return,
// restored registration, U25 acceptance failure isolation), and dead-agent Deploy closeout.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateClock, LIMIT_SECONDS } from './workbench-transition-proof.mjs';
import {
  bumpSignalHookNumber,
  classifyFreshness,
  classifySession,
  hasValidAdoption,
  listLiveProbeRoots,
  locateSessionJournal,
  readProbeManifest,
  readPublication,
  readRegularFile,
  readSessionProcessRecord,
  readTestRegistry,
  readU4Bundle,
  recordAdoption,
  resolveSessionPublication,
  validId,
  verifyU4Chain,
} from './workbench-publication.mjs';
import {
  closeOperation,
  evaluateActiveWindow,
  isolateProbeSessionsInRegistry,
  nextRollbackPublicationNumber,
  pidAlive,
  readMonotonicClock,
  readOperation,
  recordRollbackIntent,
  U2_COLLECTION_CAP_SECONDS,
  updateOperation,
} from './workbench-operation.mjs';
import {
  MAX_WAKES_PER_SESSION,
  readSignalConfirm,
  readSignalHandlerErrors,
  WAKE_SLOTS_SECONDS,
} from './workbench-signal.mjs';
import { profileDir, readyProfiles, validProfile } from './workbench-profiles.mjs';

export const CLOCK_FAILURE_LOG_THRESHOLD = 5;
export const MIN_FIRST_EDIT_TO_SIGNAL_MS = 10_000;
export const CONFIRM_TIMEOUT_MS = 30_000;
export const MAX_REMAINING_SECONDS = 359;

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

function parseStampMs(stamp) {
  if (typeof stamp === 'number' && Number.isFinite(stamp)) return stamp > 1e12 ? stamp : stamp * 1000;
  if (typeof stamp === 'string') {
    const parsed = Date.parse(stamp.endsWith('Z') ? stamp : stamp + ' UTC');
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

// U2 pre-pause clock sanity check: verifies sysctl 3-line reading advances consistently
// with Node's monotonic performance.now() before any pause or file replacement begins.
export function verifyClockBeforePause({
  readClock = null,
  waitMs = 60,
  nowMs = () => performance.now(),
  maxDriftRatio = 4,
} = {}) {
  const c0Res = readMonotonicClock({ readClock });
  if (!c0Res.ok) {
    return { ok: false, reason: 'сбой чтения часов U2 до паузы: ' + c0Res.reason };
  }
  const c0 = c0Res.reading;
  const n0 = nowMs();
  if (waitMs > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  }
  const c1Res = readMonotonicClock({ readClock });
  if (!c1Res.ok) {
    return { ok: false, reason: 'повторное чтение часов U2 до паузы не удалось: ' + c1Res.reason };
  }
  const c1 = c1Res.reading;
  const n1 = nowMs();
  if (c1.bootUuid !== c0.bootUuid) {
    return { ok: false, reason: 'сменилась загрузка Mac во время проверки часов до паузы' };
  }
  if (c1.freq !== c0.freq) {
    return { ok: false, reason: 'изменилась частота часов U2 до паузы' };
  }
  const deltaTicks = BigInt(c1.ticks) - BigInt(c0.ticks);
  if (deltaTicks <= 0n) {
    return { ok: false, reason: 'часы U2 не идут или пошли назад до паузы' };
  }
  const sysctlMs = (Number(deltaTicks) / Number(c0.freq)) * 1000;
  const nodeMs = Math.max(1, n1 - n0);
  const maxAllowed = Math.max(300, nodeMs * maxDriftRatio);
  if (Math.abs(sysctlMs - nodeMs) > maxAllowed) {
    return {
      ok: false,
      reason: `ход часов U2 (${sysctlMs.toFixed(1)} мс) расходится с часами Node (${nodeMs.toFixed(1)} мс)`,
    };
  }
  return { ok: true, reading: c1, sysctlMs, nodeMs };
}

function resolveProfileDirsMap(realRoot, home, profiles, publication) {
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
  } catch { /* fallback below */ }
  const realHome = stat(home)?.isDirectory() ? fs.realpathSync(path.resolve(home)) : path.resolve(home);
  for (const name of publication?.profiles ?? []) {
    if (!dirs.has(name) && validProfile(name)) {
      try { dirs.set(name, profileDir(realHome, name)); } catch { /* ignore */ }
    }
  }
  return dirs;
}

// U25: Discover all candidate-2 acceptance sessions that are still linked to an intact
// probe manifest and not yet handed over or retired.
export function discoverU25AcceptanceSessions({ home = os.homedir(), monoRoot }) {
  const realHome = stat(home)?.isDirectory() ? fs.realpathSync(path.resolve(home)) : path.resolve(home);
  const reg = readTestRegistry(monoRoot);
  if (reg.status !== 'ok') return [];
  const results = [];
  const seen = new Set();
  for (const probe of listLiveProbeRoots(realHome)) {
    let manifestInfo;
    try { manifestInfo = readProbeManifest(probe.root, { expectedLabel: probe.label }); }
    catch { continue; }
    if (!manifestInfo?.manifest?.sessions) continue;
    for (const row of manifestInfo.manifest.sessions) {
      if (row.purpose !== 'acceptance' || !validId(row.claudeId) || seen.has(row.claudeId)) continue;
      const regEntry = reg.entries.find(e => e.claudeId === row.claudeId);
      if (!regEntry || regEntry.purpose !== 'acceptance' || regEntry.handedOver || regEntry.retired || regEntry.isolated) continue;
      if (regEntry.workbenchId !== row.workbenchId) continue;
      seen.add(row.claudeId);
      results.push({
        claudeId: row.claudeId,
        workbenchId: row.workbenchId,
        profile: row.profile,
        candidateRoot: probe.root,
        candidateLabel: probe.label,
      });
    }
  }
  return results;
}

// Inspect process presence of one session from sessions/<pid>.json.
// Per T8 item 4: if process check fails/throws, conservatively treat as `hadProcess = true`.
function inspectProcessPresence(configDir, claudeId, { checkAlive = true, isPidAlive = pidAlive } = {}) {
  try {
    const proc = readSessionProcessRecord(configDir, claudeId, { checkAlive, isPidAlive });
    if (proc.error) {
      return { present: true, confirmed: false, pid: proc.pid ?? null, procStart: null, cwd: null, error: proc.error };
    }
    if (!proc.found) {
      return { present: false, confirmed: false, pid: null, procStart: null, cwd: null, error: null };
    }
    const alive = checkAlive ? Boolean(proc.pid && isPidAlive(proc.pid)) : true;
    return {
      present: alive,
      confirmed: alive,
      pid: proc.pid ?? null,
      procStart: proc.record?.procStart ?? null,
      cwd: proc.record?.cwd ?? null,
      error: null,
    };
  } catch (error) {
    return { present: true, confirmed: false, pid: null, procStart: null, cwd: null, error: error.message };
  }
}

// Scan sessions/<pid>.json in a profile for any live orchestrators (including unconfirmed registrations).
function scanProfileSessionRecords(configDir, { checkAlive = true, isPidAlive = pidAlive } = {}) {
  const dir = path.join(configDir, 'sessions');
  if (!stat(dir)?.isDirectory()) return [];
  const rows = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^\d+\.json$/u.test(entry.name)) continue;
    const pid = Number(entry.name.slice(0, -5));
    if (checkAlive && !isPidAlive(pid)) continue;
    try {
      const rec = JSON.parse(readRegularFile(path.join(dir, entry.name), { allowMultiLink: true }));
      if (validId(rec?.sessionId)) {
        rows.push({ pid, claudeId: rec.sessionId, record: rec });
      }
    } catch { /* unreadable session record */ }
  }
  return rows;
}

// Pre-pause confirmation wait (T8 item 2): bumps ConfigChange signalNumber with kind='confirm'
// (NOT a wake signal), waits up to confirmTimeoutMs (30s) for every live affected chat to
// write «запись подхвачена». If any chat does not confirm, records handler errors and returns ok: false
// BEFORE pause is taken!
export async function waitForSignalConfirmations({
  root,
  opId,
  profiles = [],
  sessions = [],
  tag = 'work',
  signalNumber = 1,
  confirmTimeoutMs = CONFIRM_TIMEOUT_MS,
  confirmPollMs = 100,
  onConfirmEdit = null,
}) {
  if (!Array.isArray(sessions) || sessions.length === 0) {
    return { ok: true, confirmed: [], missing: [], handlerErrors: [] };
  }
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const affectedProfiles = [...new Set(sessions.map(s => s.profile))].filter(Boolean);
  const editedProfiles = [];
  for (const prof of profiles) {
    if (affectedProfiles.length && !affectedProfiles.includes(prof.name)) continue;
    const sf = path.join(prof.dir, 'settings.json');
    if (!stat(sf)) continue;
    bumpSignalHookNumber(sf, tag, { signalNumber, signalKind: 'confirm', opId });
    editedProfiles.push({ profile: prof.name, settingsFile: sf });
  }
  if (typeof onConfirmEdit === 'function') {
    await onConfirmEdit({ root: realRoot, opId, signalNumber, editedProfiles, sessions });
  }
  const deadline = Date.now() + confirmTimeoutMs;
  for (;;) {
    const missing = [];
    const confirmed = [];
    for (const s of sessions) {
      const rec = readSignalConfirm(realRoot, opId, s.profile, s.claudeId);
      if (rec && rec.signalNumber >= signalNumber) confirmed.push(s);
      else missing.push(s);
    }
    if (missing.length === 0) {
      const handlerErrors = readSignalHandlerErrors(realRoot, opId);
      return { ok: true, confirmed, missing: [], handlerErrors };
    }
    if (Date.now() >= deadline) {
      const handlerErrors = readSignalHandlerErrors(realRoot, opId);
      const names = missing.map(s => `${s.profile}/${s.claudeId}`).join(', ');
      return {
        ok: false,
        confirmed,
        missing,
        handlerErrors,
        reason: `живой чат не подтвердил подхват записи ConfigChange за ${Math.round(confirmTimeoutMs / 1000)} с: ${names}`,
      };
    }
    await new Promise(resolve => setTimeout(resolve, confirmPollMs));
  }
}

// Build initial readiness collection state written in ONE atomic updateOperation alongside readyAt.
export function buildInitialCollectionState({
  root,
  home = os.homedir(),
  mode = 'work',
  profiles = [],
  publication = null,
  selectedSessions = [],
  readyClock = null,
  firstEditAt = null,
  checkAlive = true,
  isPidAlive = pidAlive,
}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const realHome = stat(home)?.isDirectory() ? fs.realpathSync(path.resolve(home)) : path.resolve(home);
  const pub = publication ?? (() => {
    try { return readPublication(realRoot, { home: realHome, mode, allowLegacyPub0: false }); }
    catch { return null; }
  })();
  const profileDirs = resolveProfileDirsMap(realRoot, realHome, profiles, pub);
  const sessionsMap = {};
  const freq = readyClock ? BigInt(readyClock.freq) : null;
  const baseTicks = readyClock ? BigInt(readyClock.ticks) : null;
  const initialDeadlineTicks = (freq && baseTicks !== null)
    ? (baseTicks + LIMIT_SECONDS * freq).toString()
    : null;

  const addTracked = ({ claudeId, profile, kind, candidateRoot = null, unconfirmedReg = false }) => {
    if (!validId(claudeId) || !profile) return;
    if (sessionsMap[claudeId]) return;
    const configDir = profileDirs.get(profile) ?? null;
    const pres = configDir
      ? inspectProcessPresence(configDir, claudeId, { checkAlive, isPidAlive })
      : { present: true, confirmed: false, pid: null, procStart: null, cwd: null, error: 'нет папки профиля' };
    // Per T8 item 4:
    // - Mismatched registration (`unconfirmedReg === true`) -> NOT in active countdown until confirmed.
    // - Process check failure (`pres.error !== null`) -> conservatively treat as `hadProcessAtReady = true` and start U2.
    const hadProcess = unconfirmedReg ? false : Boolean(pres.present || pres.error);
    const regConfirmed = unconfirmedReg ? false : Boolean(pres.confirmed || pres.error);
    const startsNow = Boolean(readyClock && hadProcess && regConfirmed);
    sessionsMap[claudeId] = {
      claudeId,
      profile,
      kind, // 'work' | 'u25-acceptance' | 'probe'
      ...(candidateRoot ? { candidateRoot } : {}),
      hadProcessAtReady: hadProcess,
      pidAtReady: pres.pid,
      procStartAtReady: pres.procStart,
      registrationConfirmed: regConfirmed,
      baseClock: startsNow ? readyClock : null,
      deadlineTicks: startsNow ? initialDeadlineTicks : null,
      unloadIntervals: [],
      signalsSent: [],
      adopted: false,
      adoptedAt: null,
      adoptedClock: null,
      failed: false,
      failReason: null,
      isolated: false,
    };
  };

  // 1. Add all explicitly selected transitioning sessions.
  for (const s of selectedSessions ?? []) {
    if (!s?.claudeId || !s?.profile) continue;
    addTracked({
      claudeId: s.claudeId,
      profile: s.profile,
      kind: mode === 'probe' ? 'probe' : (s.kind ?? 'work'),
      candidateRoot: s.candidateRoot ?? null,
      unconfirmedReg: Boolean(s.unconfirmedReg),
    });
  }

  // 2. In work mode, also add any eligible U25 candidate-2 acceptance chats so work signal wakes them!
  if (mode === 'work' && pub && !pub.legacyPub0 && pub.number >= 1) {
    for (const acc of discoverU25AcceptanceSessions({ home: realHome, monoRoot: realRoot })) {
      const configDir = profileDirs.get(acc.profile);
      if (!configDir) continue;
      const pres = inspectProcessPresence(configDir, acc.claudeId, { checkAlive, isPidAlive });
      const jf = locateSessionJournal(configDir, acc.claudeId, pres.cwd);
      const cls = classifySession({
        home: realHome,
        claudeId: acc.claudeId,
        profile: acc.profile,
        authentic: pres.confirmed,
        journalFile: jf,
        regMs: parseStampMs(pres.procStart),
        workPublication: pub,
      });
      if (!cls.role.inScope || cls.membership !== 'probe' || cls.purpose !== 'acceptance' || cls.handedOver || cls.retired) {
        continue;
      }
      const res = resolveSessionPublication({ home: realHome, classification: cls, workPublication: pub, requestedMode: 'work' });
      if (!res.ok) continue;
      addTracked({
        claudeId: acc.claudeId,
        profile: acc.profile,
        kind: 'u25-acceptance',
        candidateRoot: acc.candidateRoot,
        unconfirmedReg: !pres.confirmed,
      });
    }
  }

  return {
    schema: 1,
    mode,
    startedClock: readyClock,
    lastClock: readyClock,
    bootUuid: readyClock?.bootUuid ?? null,
    firstEditAt: firstEditAt ?? null,
    capSeconds: Number(U2_COLLECTION_CAP_SECONDS),
    limitSeconds: Number(LIMIT_SECONDS),
    clockFailures: 0,
    clockFailureReason: null,
    nextSignalNumber: 2, // 0 = init, 1 = pre-pause confirm, 2+ = wake signals
    signalsSent: [],
    acceptanceFailures: [],
    unadoptedIds: Object.keys(sessionsMap).sort(),
    sessions: sessionsMap,
  };
}

function defaultEmitSignal({ profiles, tag = 'work', signalNumber, opId }) {
  const edited = [];
  for (const prof of profiles) {
    const sf = path.join(prof.dir, 'settings.json');
    if (!stat(sf)) continue;
    try {
      bumpSignalHookNumber(sf, tag, { signalNumber, signalKind: 'wake', opId });
      edited.push({ profile: prof.name, settingsFile: sf, signalNumber });
    } catch { /* profile may not carry signal hook */ }
  }
  return edited;
}

// Re-classify one tracked session fresh with T2 classifySession (U27).
function reclassifyTrackedSession({
  home,
  root,
  monoRoot,
  mode,
  publication,
  configDir,
  profile,
  claudeId,
  checkAlive,
  isPidAlive,
}) {
  const pres = configDir
    ? inspectProcessPresence(configDir, claudeId, { checkAlive, isPidAlive })
    : { present: false, confirmed: false, pid: null, procStart: null, cwd: null, error: null };
  const journalFile = configDir ? locateSessionJournal(configDir, claudeId, pres.cwd) : null;
  const cls = classifySession({
    home,
    claudeId,
    profile,
    authentic: pres.confirmed,
    authReason: pres.error ?? (!pres.confirmed ? 'не совпала регистрация процесса Claude' : null),
    journalFile,
    regMs: parseStampMs(pres.procStart),
    knownOrchestrator: false,
    workPublication: mode === 'work' ? publication : null,
  });

  if (mode === 'probe') {
    const okProbe = cls.role.inScope && cls.membership === 'probe' && cls.root && fs.realpathSync(cls.root) === fs.realpathSync(root);
    return { eligible: okProbe, kind: 'probe', pres, journalFile, cls };
  }

  if (!cls.role.inScope || cls.membership === 'isolated') {
    return { eligible: false, isolated: cls.membership === 'isolated', kind: null, pres, journalFile, cls };
  }
  if (cls.membership === 'work') {
    return { eligible: true, kind: 'work', pres, journalFile, cls };
  }
  if (cls.membership === 'probe' && cls.purpose === 'acceptance' && !cls.handedOver && !cls.retired) {
    // Re-verify candidate manifest link on every tick (handles 1/6 loss!).
    const res = resolveSessionPublication({
      home,
      classification: { ...cls, authentic: true }, // verify manifest & work pub link independently of transient PID unload
      workPublication: publication,
      requestedMode: 'work',
    });
    if (res.ok) {
      return { eligible: true, kind: 'u25-acceptance', candidateRoot: res.candidateRoot, pres, journalFile, cls };
    }
    return { eligible: false, isolated: true, kind: 'u25-acceptance', reason: res.reason, pres, journalFile, cls };
  }
  // Other test sessions (purpose='probe', publication.testIds-only after double loss, retired, archived):
  // NEVER included in work signals or work collection!
  return { eligible: false, isolated: false, kind: null, pres, journalFile, cls };
}

// Compute active elapsed ticks since readyClock (for 5-min cap and global signal slots).
function activeTicksSince(baseClock, lastClock, currentClock, unloadIntervals = [], limitSeconds = LIMIT_SECONDS) {
  return evaluateActiveWindow({ baseClock, lastClock, currentClock, unloadIntervals, limitSeconds });
}

// Single collector tick for live agent (T8 items 1-5) — handles:
// - U2 clock validation, 5-consecutive-failure recording (no time-based rollback while unreadable), boot-UUID change closeout
// - Fresh T2 re-classification (U27/U25) & restored-registration confirmation (< 300s gets full 0/15/30s + 60s up to 359s; >= 300s adapter)
// - Automatic verifyU4Chain + recordAdoption before deadline (including MONO-1056 bundle scanning)
// - Collector-recorded unload leave (< deadline) & return (< 300s)
// - Signal emission at 0, 15, 30 s (>= 10 s after firstEditAt), max 3 per (session, pub), persisted across restarts & sleep
// - Immediate 60 s rollback trigger on work session failure (including unknown-time work session)
// - U25 acceptance failure isolation WITHOUT work rollback
// - Closeout when all holding sessions adopted or 5-min cap passed with no active countdowns
export function runCollectionTick({
  root,
  op = null,
  home = os.homedir(),
  profiles = [],
  mode = 'work',
  tag = mode === 'work' ? 'work' : null,
  readClock = null,
  checkAlive = true,
  isPidAlive = pidAlive,
  emitSignal = null,
  now = Date.now,
  minFirstEditGapMs = MIN_FIRST_EDIT_TO_SIGNAL_MS,
  persistOperation = true,
}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const realHome = stat(home)?.isDirectory() ? fs.realpathSync(path.resolve(home)) : path.resolve(home);
  const currentOp = op ?? (() => { try { return readOperation(realRoot); } catch { return null; } })();
  if (!currentOp || currentOp.open !== true || currentOp.collected === true || !currentOp.readyAt) {
    return { collected: !currentOp || currentOp.open === false || currentOp.collected === true, adopted: [], failed: [], pending: [], signalsEmitted: [] };
  }
  let publication = null;
  try {
    publication = readPublication(realRoot, { home: realHome, mode, allowLegacyPub0: false });
  } catch {
    return { collected: false, adopted: [], failed: [], pending: [], signalsEmitted: [] };
  }
  if (!publication?.ready || !publication.readyAt || publication.number < 1) {
    return { collected: false, adopted: [], failed: [], pending: [], signalsEmitted: [] };
  }
  const pubMatches = (currentOp.publicationNumber === null && !currentOp.rollbackIntent?.publicationNumber) ||
    currentOp.publicationNumber === publication.number ||
    currentOp.rollbackIntent?.publicationNumber === publication.number;
  if (currentOp.readyAt !== publication.readyAt || !pubMatches) {
    return { collected: false, adopted: [], failed: [], pending: [], signalsEmitted: [] };
  }

  const profileDirs = resolveProfileDirsMap(realRoot, realHome, profiles, publication);
  const profileEntries = [...profileDirs.entries()].map(([name, dir]) => ({ name, dir }));

  // Ensure collection state exists even on operations created before T8 initialized op.collection.
  let col = currentOp.collection
    ? structuredClone(currentOp.collection)
    : buildInitialCollectionState({
      root: realRoot,
      home: realHome,
      mode,
      profiles: profileEntries,
      publication,
      selectedSessions: currentOp.selected?.sessions ?? (currentOp.selected?.sessionIds ?? []).map(id => ({ claudeId: id, profile: publication.profiles[0] })),
      readyClock: currentOp.readyClock ?? null,
      firstEditAt: currentOp.firstEditAt ?? null,
      checkAlive,
      isPidAlive,
    });

  // Record any handler errors written since last tick into operation.
  const handlerErrors = readSignalHandlerErrors(realRoot, currentOp.id);

  // Step A: Read and validate U2 monotonic clock.
  const clkRes = readMonotonicClock({ readClock });
  const recordClockFailure = reason => {
    col.clockFailures = (col.clockFailures ?? 0) + 1;
    if (col.clockFailures >= CLOCK_FAILURE_LOG_THRESHOLD) {
      col.clockFailureReason = reason;
    }
    if (persistOperation) {
      updateOperation(realRoot, currentOp.id, draft => {
        draft.collection = col;
        draft.clockFailures = col.clockFailures;
        if (col.clockFailures >= CLOCK_FAILURE_LOG_THRESHOLD) draft.clockFailureReason = reason;
        if (handlerErrors.length) draft.handlerErrors = handlerErrors;
      });
    }
    return {
      collected: false,
      clockError: true,
      clockFailures: col.clockFailures,
      clockFailureReason: col.clockFailureReason,
      adopted: [],
      failed: [],
      pending: [],
      signalsEmitted: [],
    };
  };

  if (!clkRes.ok) {
    // Still collect any completed U4 chains? No time-based rollback while clock is unreadable!
    return recordClockFailure(clkRes.reason);
  }
  const currentClock = clkRes.reading;
  const baseStartedClock = col.startedClock ?? currentOp.readyClock ?? currentClock;
  const prevLastClock = col.lastClock ?? baseStartedClock;

  // Check boot UUID FIRST (before freq or ticks — T8 item 4!).
  if (baseStartedClock.bootUuid && currentClock.bootUuid !== baseStartedClock.bootUuid) {
    const unadopted = Object.values(col.sessions)
      .filter(s => !s.adopted && !hasValidAdoption({ root: realRoot, publication, profile: s.profile, claudeId: s.claudeId }))
      .map(s => s.claudeId)
      .sort();
    col.unadoptedIds = unadopted;
    col.bootChanged = true;
    if (persistOperation) {
      updateOperation(realRoot, currentOp.id, draft => {
        draft.collection = col;
        if (handlerErrors.length) draft.handlerErrors = handlerErrors;
      });
      closeOperation(realRoot, currentOp.id, {
        outcome: currentOp.outcome,
        exitKind: currentOp.exitKind ?? 'handedOver',
        collected: true,
        reason: 'сбор закрыт по смене загрузки Mac',
        removeActiveFile: true,
      });
    }
    return { collected: true, bootChanged: true, unadoptedIds: unadopted, adopted: [], failed: [], pending: [], signalsEmitted: [] };
  }

  // Same bootUuid: verify freq unchanged and ticks non-decreasing!
  const clockEval = evaluateClock(baseStartedClock, prevLastClock, currentClock, Number(U2_COLLECTION_CAP_SECONDS));
  if (clockEval.status === 'invalid') {
    return recordClockFailure(clockEval.reason);
  }
  // Valid reading resets consecutive failure counter!
  col.clockFailures = 0;
  col.startedClock = baseStartedClock;
  col.lastClock = currentClock;
  const freq = BigInt(baseStartedClock.freq);
  const capTicks = BigInt(col.capSeconds ?? Number(U2_COLLECTION_CAP_SECONDS)) * freq;
  const elapsedFromReadyTicks = BigInt(clockEval.deltaTicks);
  const withinCap = elapsedFromReadyTicks < capTicks;

  // Step B: Fresh T2 re-classification & discovery of newly-confirmed registrations.
  // Also scan prepared U4 bundles (for unloaded orchestrators or late registration matches).
  const bundleCandidates = new Map();
  for (const prof of publication.profiles ?? []) {
    if (!validProfile(prof)) continue;
    const profDir = path.join(realRoot, 'workbench/publications', String(publication.number), prof);
    if (!stat(profDir)?.isDirectory()) continue;
    for (const entry of fs.readdirSync(profDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !validId(entry.name)) continue;
      if (stat(path.join(profDir, entry.name, 'manifest.json'))?.isFile()) {
        bundleCandidates.set(entry.name, prof);
      }
    }
  }
  // Also discover live sessions with matching registrations that may have been unconfirmed at readyAt.
  for (const [profName, dir] of profileDirs.entries()) {
    for (const row of scanProfileSessionRecords(dir, { checkAlive, isPidAlive })) {
      if (!col.sessions[row.claudeId] && bundleCandidates.has(row.claudeId)) {
        const re = reclassifyTrackedSession({
          home: realHome, root: realRoot, monoRoot: realRoot, mode, publication,
          configDir: dir, profile: profName, claudeId: row.claudeId, checkAlive, isPidAlive,
        });
        if (re.eligible) {
          const freshness = classifyFreshness({
            firstRowMs: re.cls.firstRowMs,
            regMs: parseStampMs(re.pres.procStart),
            readyAtMs: Date.parse(publication.readyAt),
          }).freshness;
          if (freshness !== 'fresh') {
            col.sessions[row.claudeId] = {
              claudeId: row.claudeId,
              profile: profName,
              kind: re.kind,
              ...(re.candidateRoot ? { candidateRoot: re.candidateRoot } : {}),
              hadProcessAtReady: false,
              pidAtReady: null,
              procStartAtReady: null,
              registrationConfirmed: false,
              baseClock: null,
              deadlineTicks: null,
              unloadIntervals: [],
              signalsSent: [],
              adopted: false,
              adoptedAt: null,
              adoptedClock: null,
              failed: false,
              failReason: null,
              isolated: false,
            };
          }
        }
      }
    }
  }

  const adopted = [];
  const failed = [];
  const pending = [];
  const expiredWorkSessions = [];
  const expiredProbeSessions = [];

  for (const sid of Object.keys(col.sessions).sort()) {
    const sess = col.sessions[sid];
    const configDir = profileDirs.get(sess.profile);
    const re = reclassifyTrackedSession({
      home: realHome,
      root: realRoot,
      monoRoot: realRoot,
      mode,
      publication,
      configDir,
      profile: sess.profile,
      claudeId: sid,
      checkAlive,
      isPidAlive,
    });

    // If T2 re-classification says this session is no longer eligible (e.g. test session after
    // double loss of registry + manifest, retired/archived ID, or 1/6 candidate manifest broken):
    // drop from work signals & never let it trigger work rollback!
    if (!re.eligible) {
      if (sess.kind === 'u25-acceptance' && re.isolated) {
        sess.isolated = true;
        sess.failed = true;
        sess.failReason = re.reason ?? 'нарушена связь манифеста кандидата';
      } else {
        delete col.sessions[sid];
      }
      continue;
    }

    // Fresh chats do not participate.
    const freshness = classifyFreshness({
      firstRowMs: re.cls.firstRowMs,
      regMs: parseStampMs(re.pres.procStart),
      readyAtMs: Date.parse(publication.readyAt),
    }).freshness;
    if (freshness === 'fresh') {
      delete col.sessions[sid];
      continue;
    }

    // Restored registration check: if registration was NOT confirmed earlier and is NOW confirmed:
    // - before 5-min cap (< 300s, including 299s -> runs to 359s without truncation): starts FULL U2 (0/15/30s + 60s)!
    // - after 5-min cap (>= 300s): no new countdown, goes to adapter U6!
    if (!sess.registrationConfirmed && re.pres.confirmed) {
      if (withinCap) {
        sess.registrationConfirmed = true;
        sess.hadProcessAtReady = true; // now actively tracked in collection
        sess.baseClock = currentClock;
        sess.deadlineTicks = (BigInt(currentClock.ticks) + BigInt(col.limitSeconds ?? Number(LIMIT_SECONDS)) * freq).toString();
        sess.signalsSent = [];
        sess.confirmedFromRestoredRegistration = true;
      } else {
        sess.deferredToAdapter = true;
        continue;
      }
    }

    // Step C: Check already-recorded adoption OR verify U4 chain BEFORE checking expiry.
    if (sess.adopted || hasValidAdoption({ root: realRoot, publication, profile: sess.profile, claudeId: sid, journalFile: re.journalFile })) {
      sess.adopted = true;
      continue;
    }

    const activeWin = sess.baseClock
      ? activeTicksSince(sess.baseClock, prevLastClock, currentClock, sess.unloadIntervals, BigInt(col.limitSeconds ?? Number(LIMIT_SECONDS)))
      : null;

    if (re.journalFile) {
      let u4 = null;
      try { u4 = readU4Bundle(realRoot, publication.number, sess.profile, sid); }
      catch (err) { failed.push({ profile: sess.profile, claudeId: sid, reason: err.message }); }
      if (u4) {
        const chain = verifyU4Chain(u4, re.journalFile, sid);
        if (chain.complete) {
          // Late adoption after 60 s active-time deadline does NOT count (Probe 2)!
          if (!activeWin || (activeWin.status === 'ok' && !activeWin.expired)) {
            try {
              recordAdoption({
                root: realRoot,
                publication,
                profile: sess.profile,
                claudeId: sid,
                journalFile: re.journalFile,
                clock: currentClock,
                autoCloseOperation: false,
              });
              sess.adopted = true;
              sess.adoptedAt = new Date().toISOString();
              sess.adoptedClock = currentClock;
              adopted.push({ profile: sess.profile, claudeId: sid });
              continue;
            } catch (err) {
              failed.push({ profile: sess.profile, claudeId: sid, reason: err.message });
            }
          }
        } else if (chain.failed) {
          failed.push({ profile: sess.profile, claudeId: sid, reason: chain.reason });
        }
      }
    }

    // Step D: Track collector-recorded unload leave & return (U7).
    if (sess.baseClock && !sess.failed) {
      const openUnload = (sess.unloadIntervals ?? []).find(iv => iv && iv.recordedByCollector && !iv.returnedClock);
      const preWin = activeTicksSince(sess.baseClock, prevLastClock, currentClock, sess.unloadIntervals, BigInt(col.limitSeconds ?? Number(LIMIT_SECONDS)));
      if (!openUnload && !re.pres.present && preWin.status === 'ok' && !preWin.expired) {
        // Process left before deadline while collector is alive -> record leave, pause countdown!
        sess.unloadIntervals.push({
          leftClock: currentClock,
          returnedClock: null,
          recordedByCollector: true,
          leftBeforeDeadline: true,
        });
      } else if (openUnload && re.pres.present) {
        if (withinCap) {
          // Returned before 300 s -> record return, resume remaining budget within same 3 wakes!
          openUnload.returnedClock = currentClock;
        } else {
          // Returned after 300 s -> does not hold collection; handled by U3/adapter.
          sess.returnedAfterCap = true;
        }
      }
    }

    // Recompute active window after unload state update.
    const postWin = sess.baseClock
      ? activeTicksSince(sess.baseClock, prevLastClock, currentClock, sess.unloadIntervals, BigInt(col.limitSeconds ?? Number(LIMIT_SECONDS)))
      : null;
    const isCurrentlyUnloaded = Boolean((sess.unloadIntervals ?? []).some(iv => iv && iv.recordedByCollector && !iv.returnedClock));

    // Step F (check expiry before emitting signals for expired sessions):
    if (postWin?.status === 'ok' && postWin.expired && !isCurrentlyUnloaded && !sess.failed) {
      if (sess.kind === 'u25-acceptance') {
        sess.failed = true;
        sess.isolated = true;
        sess.failReason = 'срыв приёмки: нет принятия за 60 с активного времени';
        if (persistOperation) {
          try { isolateProbeSessionsInRegistry(realRoot, [sid], sess.failReason); } catch { /* registry may be unreadable */ }
        }
        col.acceptanceFailures.push({
          claudeId: sid,
          profile: sess.profile,
          candidateRoot: sess.candidateRoot ?? null,
          reason: sess.failReason,
          at: new Date().toISOString(),
          clock: currentClock,
        });
        failed.push({ profile: sess.profile, claudeId: sid, kind: 'u25-acceptance', reason: sess.failReason });
      } else if (sess.kind === 'probe') {
        sess.failed = true;
        sess.failReason = 'провал перехода в корне проб за 60 с активного времени';
        expiredProbeSessions.push(sess);
        failed.push({ profile: sess.profile, claudeId: sid, kind: 'probe', reason: sess.failReason });
      } else {
        sess.failed = true;
        sess.failReason = 'провал перехода рабочей сессии за 60 с активного времени';
        expiredWorkSessions.push(sess);
        failed.push({ profile: sess.profile, claudeId: sid, kind: 'work', reason: sess.failReason });
      }
      continue;
    }

    if (!sess.adopted && !sess.failed && sess.baseClock && !isCurrentlyUnloaded) {
      pending.push({
        profile: sess.profile,
        claudeId: sid,
        kind: sess.kind,
        activeSec: postWin?.activeSec ?? 0,
      });
    }
  }

  // Also scan any extra U4 bundles (e.g. unloaded orchestrators not in col.sessions) for MONO-1056 auto-adoption.
  for (const [sid, prof] of bundleCandidates.entries()) {
    if (col.sessions[sid]) continue;
    const dir = profileDirs.get(prof);
    if (!dir) continue;
    const jf = locateSessionJournal(dir, sid);
    if (!jf || hasValidAdoption({ root: realRoot, publication, profile: prof, claudeId: sid, journalFile: jf })) continue;
    let u4 = null;
    try { u4 = readU4Bundle(realRoot, publication.number, prof, sid); } catch { u4 = null; }
    if (!u4) continue;
    const chain = verifyU4Chain(u4, jf, sid);
    if (chain.complete) {
      try {
        recordAdoption({ root: realRoot, publication, profile: prof, claudeId: sid, journalFile: jf, clock: currentClock, autoCloseOperation: false });
        adopted.push({ profile: prof, claudeId: sid });
      } catch { /* ignore */ }
    }
  }

  // Immediate work rollback on ANY expired genuine work session on a forward installation
  // (never roll back an already-rolled-back N+1 publication — unadopted sessions go to U3/adapter).
  if (expiredWorkSessions.length > 0 && currentOp.outcome !== 'rolled-back') {
    const names = expiredWorkSessions.map(s => `${s.profile}/${s.claudeId}`).join(', ');
    const rbReason = `провал перехода U2 (60 с активного времени): ${names}`;
    col.unadoptedIds = Object.values(col.sessions).filter(s => !s.adopted).map(s => s.claudeId).sort();
    if (persistOperation) {
      updateOperation(realRoot, currentOp.id, draft => {
        draft.collection = col;
        if (handlerErrors.length) draft.handlerErrors = handlerErrors;
      });
      const nextRbPub = nextRollbackPublicationNumber(realRoot, currentOp, { home: realHome });
      recordRollbackIntent(realRoot, currentOp.id, {
        reason: rbReason,
        publicationNumber: nextRbPub,
        attempt: (currentOp.rollbackIntent?.attempt ?? 0) + 1,
      });
    }
    return {
      collected: false,
      triggerRollback: true,
      rollbackReason: rbReason,
      expiredSessions: expiredWorkSessions,
      acceptanceFailures: col.acceptanceFailures,
      adopted,
      failed,
      pending,
      signalsEmitted: [],
    };
  }

  // Probe-root expiry triggers rollback/close ONLY for its own probe root!
  if (expiredProbeSessions.length > 0) {
    col.unadoptedIds = Object.values(col.sessions).filter(s => !s.adopted).map(s => s.claudeId).sort();
    if (persistOperation) {
      updateOperation(realRoot, currentOp.id, draft => { draft.collection = col; });
    }
    return {
      collected: false,
      triggerProbeRollback: true,
      expiredSessions: expiredProbeSessions,
      adopted,
      failed,
      pending,
      signalsEmitted: [],
    };
  }

  // Step E: Emit wake signals at 0, 15, 30 s active time (>= 10 s after firstEditAt), max 3 wakes total!
  const signalsEmitted = [];
  const firstEditMs = col.firstEditAt ? Date.parse(col.firstEditAt) : NaN;
  const gapElapsed = !Number.isFinite(firstEditMs) || (now() - firstEditMs) >= minFirstEditGapMs;
  if (gapElapsed) {
    const dueProfiles = new Set();
    const dueSlots = [];
    for (const sess of Object.values(col.sessions)) {
      if (sess.adopted || sess.failed || !sess.baseClock || !sess.registrationConfirmed) continue;
      const isUnloaded = Boolean((sess.unloadIntervals ?? []).some(iv => iv && iv.recordedByCollector && !iv.returnedClock));
      if (isUnloaded) continue;
      if ((sess.signalsSent?.length ?? 0) >= MAX_WAKES_PER_SESSION) continue;
      const win = activeTicksSince(sess.baseClock, prevLastClock, currentClock, sess.unloadIntervals, BigInt(col.limitSeconds ?? Number(LIMIT_SECONDS)));
      if (win.status !== 'ok' || win.expired) continue;
      const activeTicks = BigInt(win.activeTicks);
      // Find the next unsent slot whose active threshold (0, 15, or 30 s) has been reached.
      const nextSlot = sess.signalsSent.length;
      if (nextSlot < WAKE_SLOTS_SECONDS.length) {
        const thresholdTicks = BigInt(WAKE_SLOTS_SECONDS[nextSlot]) * freq;
        if (activeTicks >= thresholdTicks) {
          dueProfiles.add(sess.profile);
          dueSlots.push({ sess, slot: nextSlot });
        }
      }
    }
    if (dueSlots.length > 0) {
      const sigNum = col.nextSignalNumber ?? 2;
      col.nextSignalNumber = sigNum + 1;
      const targetProfiles = profileEntries.filter(p => dueProfiles.has(p.name));
      const signalRecord = {
        signalNumber: sigNum,
        slots: dueSlots.map(d => ({ claudeId: d.sess.claudeId, profile: d.sess.profile, slot: d.slot })),
        at: new Date(now()).toISOString(),
        clock: currentClock,
        edited: [],
      };
      col.signalsSent.push(signalRecord);
      for (const { sess, slot } of dueSlots) {
        sess.signalsSent.push(slot);
      }
      // Persist signal target list BEFORE editing settings.json so concurrent ConfigChange
      // invocations immediately know which session(s) in a shared profile this signal targets!
      if (persistOperation) {
        updateOperation(realRoot, currentOp.id, draft => {
          draft.collection = col;
          if (handlerErrors.length) draft.handlerErrors = handlerErrors;
        });
      }
      const emitter = typeof emitSignal === 'function' ? emitSignal : defaultEmitSignal;
      const emitted = emitter({
        root: realRoot,
        profiles: targetProfiles,
        tag: tag ?? (mode === 'work' ? 'work' : 'probe'),
        signalNumber: sigNum,
        opId: currentOp.id,
        dueSessions: dueSlots.map(d => ({ claudeId: d.sess.claudeId, profile: d.sess.profile, slot: d.slot })),
      });
      signalRecord.edited = emitted ?? [];
      signalsEmitted.push(signalRecord);
    }
  }

  // Step G: Determine whether collection can close.
  const holdingSessions = Object.values(col.sessions).filter(sess => {
    if (sess.adopted || sess.failed || sess.isolated || sess.deferredToAdapter || sess.returnedAfterCap) return false;
    const isUnloaded = Boolean((sess.unloadIntervals ?? []).some(iv => iv && iv.recordedByCollector && !iv.returnedClock));
    if (isUnloaded) return withinCap;
    if (!sess.registrationConfirmed) return Boolean(sess.holdUntilCapForRestore && withinCap);
    if (!sess.hadProcessAtReady && !sess.confirmedFromRestoredRegistration) return false;
    return true;
  });

  const unadoptedIds = Object.values(col.sessions).filter(s => !s.adopted).map(s => s.claudeId).sort();
  col.unadoptedIds = unadoptedIds;

  if (holdingSessions.length === 0) {
    if (persistOperation) {
      updateOperation(realRoot, currentOp.id, draft => {
        draft.collection = col;
        if (handlerErrors.length) draft.handlerErrors = handlerErrors;
      });
      closeOperation(realRoot, currentOp.id, {
        outcome: currentOp.outcome,
        exitKind: currentOp.exitKind ?? 'handedOver',
        collected: true,
        removeActiveFile: true,
      });
    }
    return {
      collected: true,
      unadoptedIds,
      acceptanceFailures: col.acceptanceFailures,
      adopted,
      failed,
      pending: [],
      signalsEmitted,
    };
  }

  if (persistOperation) {
    updateOperation(realRoot, currentOp.id, draft => {
      draft.collection = col;
      if (handlerErrors.length) draft.handlerErrors = handlerErrors;
    });
  }
  return {
    collected: false,
    unadoptedIds,
    acceptanceFailures: col.acceptanceFailures,
    adopted,
    failed,
    pending,
    signalsEmitted,
  };
}

// Dead-agent collection closeout in next Deploy (T8 item 4 & Probe 13).
// Exact decision order:
// 1) Recorded adoption stands; journal U4 chain accepted ONLY if observed complete BEFORE deadline on own U2 clock.
// 2) Boot UUID changed -> prior countdown ended -> collected: true.
// 3) Same boot UUID -> check every unadopted session:
//    - Does not hold: adopted, hadProcessAtReady=false, or collector-recorded unload leave (< deadline) with NO recorded return.
//    - Any other unadopted work session overdue (>= 60 s active time) -> IMMEDIATE rollback (never waits for longer timers!).
//    - Overdue U25 acceptance session -> record acceptance failure & closed refusal WITHOUT work rollback.
//    - No overdue work session & any holding session timer still running -> refuse with remainingSeconds <= 359.
//    - Else -> collected: true (keeping only unadopted IDs).
export function evaluateDeadAgentCollection({
  root,
  op,
  home = os.homedir(),
  profiles = [],
  readClock = null,
  checkAlive = true,
  isPidAlive = pidAlive,
  persistOperation = true,
}) {
  const realRoot = stat(root)?.isDirectory() ? fs.realpathSync(root) : path.resolve(root);
  const realHome = stat(home)?.isDirectory() ? fs.realpathSync(path.resolve(home)) : path.resolve(home);
  if (!op || op.open !== true || op.collected === true) {
    return { action: 'collected', reason: 'операция уже закрыта', unadoptedIds: [] };
  }
  const clkRes = readMonotonicClock({ readClock });
  if (!clkRes.ok) {
    return { action: 'clock-error', reason: 'не удалось прочитать часы U2 для закрытия сбора: ' + clkRes.reason };
  }
  const currentClock = clkRes.reading;
  const col = op.collection ? structuredClone(op.collection) : null;
  const baseStartedClock = col?.startedClock ?? op.readyClock ?? null;
  const expectedBootUuid = baseStartedClock?.bootUuid ?? op.bootUuid ?? null;

  // Boot UUID changed -> prior countdown finished -> close as collected!
  if (expectedBootUuid && currentClock.bootUuid !== expectedBootUuid) {
    const unadoptedIds = col
      ? Object.values(col.sessions ?? {}).filter(s => !s.adopted).map(s => s.claudeId).sort()
      : (op.selected?.sessionIds ?? []);
    if (persistOperation) {
      if (col) {
        col.unadoptedIds = unadoptedIds;
        col.bootChanged = true;
        updateOperation(realRoot, op.id, draft => { draft.collection = col; });
      }
      closeOperation(realRoot, op.id, {
        outcome: op.outcome,
        exitKind: op.exitKind ?? 'handedOver',
        collected: true,
        reason: 'сбор закрыт по смене загрузки Mac',
        removeActiveFile: true,
      });
    }
    return { action: 'collected', bootChanged: true, unadoptedIds, reason: 'сбор закрыт по смене загрузки Mac' };
  }

  let publication = null;
  try { publication = readPublication(realRoot, { home: realHome, mode: 'work', allowLegacyPub0: false }); }
  catch { publication = null; }
  if (!publication?.ready || !publication.readyAt) {
    return { action: 'clock-error', reason: 'недоступна готовая запись публикации для закрытия сбора' };
  }

  const profileDirs = resolveProfileDirsMap(realRoot, realHome, profiles, publication);
  const lastClock = col?.lastClock ?? baseStartedClock ?? currentClock;
  if (baseStartedClock) {
    const chk = evaluateClock(baseStartedClock, lastClock, currentClock, Number(U2_COLLECTION_CAP_SECONDS));
    if (chk.status === 'invalid') {
      return { action: 'clock-error', reason: 'недостоверное показание часов U2: ' + chk.reason };
    }
  }
  const freq = baseStartedClock ? BigInt(baseStartedClock.freq) : BigInt(currentClock.freq);
  const limitSeconds = BigInt(col?.limitSeconds ?? Number(LIMIT_SECONDS));

  // Build normalized session list (either from op.collection.sessions or op.selected).
  const sessionsObj = col?.sessions ?? {};
  if (!Object.keys(sessionsObj).length && Array.isArray(op.selected?.sessions)) {
    for (const s of op.selected.sessions) {
      if (!validId(s?.claudeId) || !s?.profile) continue;
      sessionsObj[s.claudeId] = {
        claudeId: s.claudeId,
        profile: s.profile,
        kind: s.kind ?? 'work',
        hadProcessAtReady: true,
        registrationConfirmed: true,
        baseClock: baseStartedClock,
        unloadIntervals: [],
        adopted: false,
        failed: false,
      };
    }
  }

  const overdueWork = [];
  const acceptanceFailures = [...(col?.acceptanceFailures ?? [])];
  const running = [];

  for (const sess of Object.values(sessionsObj)) {
    const configDir = profileDirs.get(sess.profile);
    const journalFile = configDir ? locateSessionJournal(configDir, sess.claudeId) : null;

    // 1. Recorded adoption always stands.
    if (sess.adopted || hasValidAdoption({ root: realRoot, publication, profile: sess.profile, claudeId: sess.claudeId, journalFile })) {
      sess.adopted = true;
      continue;
    }

    // 2. Sessions with no process at readyAt or unconfirmed registration do NOT hold collection.
    if (sess.registrationConfirmed === false && !sess.confirmedFromRestoredRegistration) {
      continue;
    }
    if (sess.hadProcessAtReady === false && !sess.confirmedFromRestoredRegistration) {
      continue;
    }

    // 3. Sessions whose leave was recorded by a live collector BEFORE deadline AND have NO recorded return do NOT hold!
    const hasOpenCollectorLeave = Boolean((sess.unloadIntervals ?? []).some(iv =>
      iv && iv.recordedByCollector === true && iv.leftBeforeDeadline === true && !iv.returnedClock,
    ));
    if (hasOpenCollectorLeave) {
      continue;
    }

    // 4. Evaluate active window on our OWN U2 clock (journal timestamps NEVER prove deadline!).
    const base = sess.baseClock ?? baseStartedClock;
    if (!base) {
      return { action: 'clock-error', reason: 'в записи операции отсутствует исходный отсчёт часов U2' };
    }
    const win = evaluateActiveWindow({
      baseClock: base,
      lastClock: base,
      currentClock,
      unloadIntervals: sess.unloadIntervals ?? [],
      limitSeconds,
    });
    if (win.status === 'invalid') {
      return { action: 'clock-error', reason: 'неверный отсчёт часов для сессии ' + sess.claudeId + ': ' + win.reason };
    }

    // 5. Accept U4 chain from journal ONLY if THIS run observes it complete BEFORE deadline on its own U2 clock!
    if (!win.expired && journalFile) {
      let u4 = null;
      try { u4 = readU4Bundle(realRoot, publication.number, sess.profile, sess.claudeId); } catch { u4 = null; }
      if (u4) {
        const chain = verifyU4Chain(u4, journalFile, sess.claudeId);
        if (chain.complete) {
          recordAdoption({
            root: realRoot,
            publication,
            profile: sess.profile,
            claudeId: sess.claudeId,
            journalFile,
            clock: currentClock,
            autoCloseOperation: false,
          });
          sess.adopted = true;
          sess.adoptedClock = currentClock;
          continue;
        }
      }
    }

    // 6. Overdue check! Without collector-recorded leave, current process absence does NOT excuse timeout.
    if (win.expired) {
      if (sess.kind === 'u25-acceptance') {
        sess.failed = true;
        sess.isolated = true;
        sess.failReason = 'срыв приёмки: нет принятия за 60 с активного времени';
        if (persistOperation) {
          try { isolateProbeSessionsInRegistry(realRoot, [sess.claudeId], sess.failReason); } catch { /* registry may be unreadable */ }
        }
        acceptanceFailures.push({
          claudeId: sess.claudeId,
          profile: sess.profile,
          candidateRoot: sess.candidateRoot ?? null,
          reason: sess.failReason,
          at: new Date().toISOString(),
          clock: currentClock,
        });
      } else {
        sess.failed = true;
        sess.failReason = 'провал перехода рабочей сессии за 60 с активного времени';
        if (op.outcome !== 'rolled-back') overdueWork.push(sess);
      }
      continue;
    }

    // 7. Timer still running -> calculate remaining seconds (capped at <= 359 s from readyAt).
    const remainingTicks = BigInt(win.limitTicks) - BigInt(win.activeTicks);
    const remSec = Math.max(1, Math.ceil(Number(remainingTicks) / Number(freq)));
    running.push({ claudeId: sess.claudeId, profile: sess.profile, remainingSeconds: Math.min(MAX_REMAINING_SECONDS, remSec) });
  }

  // Overdue work session triggers IMMEDIATE work rollback (never delayed by longer running timers!).
  if (overdueWork.length > 0) {
    const names = overdueWork.map(s => `${s.profile}/${s.claudeId}`).join(', ');
    const rbReason = `провал перехода U2 при закрытии сбора без агента: ${names}`;
    if (persistOperation) {
      const nextCol = col ? { ...col, sessions: sessionsObj, acceptanceFailures } : null;
      if (nextCol) {
        nextCol.unadoptedIds = Object.values(sessionsObj).filter(s => !s.adopted).map(s => s.claudeId).sort();
        updateOperation(realRoot, op.id, draft => { draft.collection = nextCol; });
      }
      const nextRbPub = nextRollbackPublicationNumber(realRoot, op, { home: realHome });
      recordRollbackIntent(realRoot, op.id, {
        reason: rbReason,
        publicationNumber: nextRbPub,
        attempt: (op.rollbackIntent?.attempt ?? 0) + 1,
      });
    }
    return {
      action: 'rollback',
      reason: rbReason,
      expiredSessions: overdueWork,
      acceptanceFailures,
    };
  }

  // No overdue work session, but at least one holding session still has time left -> refuse with remaining time <= 359 s.
  if (running.length > 0) {
    const maxRem = Math.min(MAX_REMAINING_SECONDS, Math.max(...running.map(r => r.remainingSeconds)));
    return {
      action: 'wait',
      remainingSeconds: maxRem,
      pendingSessions: running,
      acceptanceFailures,
      reason: `сбор ещё идёт, осталось не больше ${maxRem} с активного времени`,
    };
  }

  // Otherwise -> close collection as `collected: true`, keeping only unadopted IDs!
  const unadoptedIds = Object.values(sessionsObj).filter(s => !s.adopted).map(s => s.claudeId).sort();
  if (persistOperation) {
    if (col) {
      col.sessions = sessionsObj;
      col.acceptanceFailures = acceptanceFailures;
      col.unadoptedIds = unadoptedIds;
      updateOperation(realRoot, op.id, draft => { draft.collection = col; });
    }
    closeOperation(realRoot, op.id, {
      outcome: op.outcome,
      exitKind: op.exitKind ?? 'handedOver',
      collected: true,
      removeActiveFile: true,
    });
  }
  return {
    action: 'collected',
    unadoptedIds,
    acceptanceFailures,
    reason: 'сбор принятий завершён',
  };
}

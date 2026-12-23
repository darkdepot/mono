// T6 (MONO-993): Final verification under locks, atomic decision, ordered ban release
// and post-outcome crash/mismatch recovery (temporary until workbench-operation removal).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  atomicJson,
  canonical,
  createLockFileAtomically,
  currentBootUuid,
  lockTreeDead,
  processGroupOf,
  processStart,
  readJson,
  reclaimLock,
  syncDir,
} from './runtime.mjs';
import {
  computePlaceSnapshotSha256,
  readMonotonicClock,
  readOperation,
  updateOperation,
} from './workbench-operation.mjs';
import {
  claudeReadyDigest,
  publicationPath,
  readRegularFile,
} from './workbench-publication.mjs';
import { finalizeWorkbenchPublication } from './workbench-install.mjs';

const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

export function sanitizeHolder(holder) {
  // Never persist or expose raw argv / full command lines (may contain foreign secrets/data).
  return {
    pid: Number.isInteger(holder?.pid) ? holder.pid : null,
    procStart: typeof holder?.procStart === 'string' && holder.procStart.trim() ? holder.procStart : null,
    program: typeof holder?.program === 'string' && holder.program.trim() ? holder.program : 'unknown',
    product: holder?.product ?? null,
    source: typeof holder?.source === 'string' && holder.source.trim() ? holder.source : 'unknown',
    state: holder?.state === 'unknown' ? 'unknown' : 'live',
    ...(holder?.attempt ? { attempt: holder.attempt } : {}),
    ...(holder?.reason ? { reason: holder.reason } : {}),
  };
}

export function computeExpectedPlacesSha(places = []) {
  const map = {};
  for (const place of places) {
    const workbenchProject = place.workbenchProject ?? null;
    const snap = computePlaceSnapshotSha256(place.place, { kind: place.kind, workbenchProject });
    if (!snap.ok) return { ok: false, place: place.place, reason: snap.reason };
    map[place.place] = {
      kind: place.kind,
      sha256: snap.sha256,
      ...(workbenchProject ? { workbenchProject } : {}),
    };
  }
  return { ok: true, placesSha256: map };
}

export function assertSameGeneration({
  root,
  opId,
  expectedPubNumber = null,
  expectedAttempt = 0,
  installLock = null,
  expectedInstallLockId = null,
}) {
  const op = (() => { try { return readOperation(root); } catch { return null; } })();
  if (!op || op.id !== opId) {
    return { ok: false, reason: 'смена поколения: номер операции изменился или операция закрыта' };
  }
  const activePub = op.rollbackIntent?.publicationNumber ?? op.publicationNumber ?? null;
  if (expectedPubNumber !== null && activePub !== expectedPubNumber) {
    return { ok: false, reason: `смена поколения: номер публикации ${activePub} != ${expectedPubNumber}` };
  }
  const activeAttempt = op.rollbackIntent?.attempt ?? 0;
  if (expectedAttempt !== null && activeAttempt !== expectedAttempt) {
    return { ok: false, reason: `смена поколения: номер попытки ${activeAttempt} != ${expectedAttempt}` };
  }
  if (installLock && expectedInstallLockId) {
    let held = null;
    try { held = stat(installLock) ? readJson(installLock) : null; } catch { held = null; }
    if (!held || held.lockId !== expectedInstallLockId || held.operationId !== opId) {
      return { ok: false, reason: 'смена поколения: чужой или пропавший pack-install.lock' };
    }
  }
  return { ok: true, op };
}

// Step 1: Final verification directly before decision (NO model calls).
// Strict order: files & records FIRST, locks verified by lockId, holders LAST.
export function verifyBeforeDecision({
  root,
  opId,
  home = os.homedir(),
  expectedPubNumber = null,
  expectedAttempt = 0,
  expectedPlacesSha256 = null,
  expectedReadySha256 = null,
  hasPublication = true,
  progressFile = null,
  expectedProgressPhase = null,
  controlFile = path.join(root, 'control.json'),
  expectedControl = null,
  expectedLocks = [], // [{ file, kind, product, lockId }]
  releasedBans = null, // { monoControl?: boolean, locks?: Record<file, boolean> } — skip already-released bans on post-decision resume
  installLock = null,
  expectedInstallLockId = null,
  checkHolders = null, // () => Array<holder>
  verifyPlace = null,
}) {
  const gen = assertSameGeneration({ root, opId, expectedPubNumber, expectedAttempt, installLock, expectedInstallLockId });
  if (!gen.ok) return { ok: false, generationChanged: true, reason: gen.reason };
  const op = gen.op;

  // 1a. Verify SHA-256 of every place.
  const verifiedPlacesSha256 = {};
  if (expectedPlacesSha256 && typeof expectedPlacesSha256 === 'object') {
    for (const [placeDir, spec] of Object.entries(expectedPlacesSha256)) {
      const snap = typeof verifyPlace === 'function'
        ? verifyPlace(placeDir, spec)
        : computePlaceSnapshotSha256(placeDir, { kind: spec.kind ?? 'claude', workbenchProject: spec.workbenchProject ?? null });
      if (!snap?.ok || snap.sha256 !== spec.sha256) {
        return {
          ok: false,
          mismatch: true,
          mismatchTarget: 'place',
          reason: `не сошёлся sha256 места ${placeDir}`,
        };
      }
      verifiedPlacesSha256[placeDir] = {
        kind: spec.kind ?? 'claude',
        sha256: snap.sha256,
        ...(spec.workbenchProject ? { workbenchProject: spec.workbenchProject } : {}),
      };
    }
  }

  // 1b. Verify ready.json pointer digest (using claudeReadyDigest so it matches publication.readySha256 and Antigravity-enriched pointers).
  const readyFile = path.join(root, 'workbench/ready.json');
  let verifiedReadySha256 = null;
  if (expectedReadySha256 !== null) {
    const actualReadyRaw = readRegularFile(readyFile);
    const actualReadySha = actualReadyRaw !== null
      ? (() => { try { return claudeReadyDigest(actualReadyRaw); } catch { return sha(actualReadyRaw); } })()
      : null;
    if (!actualReadySha || actualReadySha !== expectedReadySha256) {
      return {
        ok: false,
        mismatch: true,
        mismatchTarget: 'ready',
        reason: 'не сошёлся указатель workbench/ready.json',
      };
    }
    verifiedReadySha256 = actualReadySha;
  }

  // 1c. Verify publication record, publication number, and publication journal.
  let publicationSha256 = null;
  if (hasPublication) {
    const pubFile = publicationPath(root);
    const pubRaw = readRegularFile(pubFile);
    if (pubRaw === null) {
      return { ok: false, mismatch: true, mismatchTarget: 'publication', reason: 'отсутствует запись публикации' };
    }
    let pubObj;
    try { pubObj = JSON.parse(pubRaw); }
    catch {
      return { ok: false, mismatch: true, mismatchTarget: 'publication', reason: 'не читается запись публикации' };
    }
    if (expectedPubNumber !== null && pubObj.number !== expectedPubNumber) {
      return {
        ok: false,
        mismatch: true,
        mismatchTarget: 'publication',
        reason: `номер публикации ${pubObj.number} != ${expectedPubNumber}`,
      };
    }
    if (verifiedReadySha256 && pubObj.readySha256 && pubObj.readySha256 !== verifiedReadySha256) {
      return {
        ok: false,
        mismatch: true,
        mismatchTarget: 'publication',
        reason: 'отпечаток ready.json в публикации не совпадает с указателем',
      };
    }
    const pubHistoryDir = path.join(root, 'workbench/publications', String(pubObj.number));
    if (stat(pubHistoryDir) && !stat(pubHistoryDir).isDirectory()) {
      return {
        ok: false,
        mismatch: true,
        mismatchTarget: 'publication-journal',
        reason: `повреждён каталог журнала публикации ${pubObj.number}`,
      };
    }
    publicationSha256 = sha(pubRaw);
  }

  // 1d. Verify tag progress journal.
  let progressSha256 = null;
  if (progressFile) {
    const progRaw = readRegularFile(progressFile);
    if (progRaw === null) {
      return { ok: false, mismatch: true, mismatchTarget: 'progress', reason: 'отсутствует журнал тега' };
    }
    let progObj;
    try { progObj = JSON.parse(progRaw); }
    catch {
      return { ok: false, mismatch: true, mismatchTarget: 'progress', reason: 'не читается журнал тега' };
    }
    if (expectedProgressPhase && progObj.phase !== expectedProgressPhase) {
      return {
        ok: false,
        mismatch: true,
        mismatchTarget: 'progress',
        reason: `фаза журнала тега ${progObj.phase} != ${expectedProgressPhase}`,
      };
    }
    progressSha256 = sha(progRaw);
  }

  // 1e. Verify Mono halt ONLY when the caller explicitly set an installer halt on control.json.
  // MONO-1090: installers do not set halt on control.json; owner halt is left untouched.
  if (controlFile && expectedControl && !releasedBans?.monoControl) {
    const ctrlRaw = readRegularFile(controlFile);
    if (ctrlRaw === null) {
      return { ok: false, mismatch: true, mismatchTarget: 'control', reason: 'отсутствует control.json Mono' };
    }
    let ctrl;
    try { ctrl = JSON.parse(ctrlRaw); }
    catch {
      return { ok: false, mismatch: true, mismatchTarget: 'control', reason: 'не читается control.json Mono' };
    }
    if (expectedControl.halt === true && ctrl.halt !== true) {
      return { ok: false, mismatch: true, mismatchTarget: 'control', reason: 'снят halt в control.json Mono до исхода' };
    }
    if (canonical(ctrl) !== canonical(expectedControl)) {
      return { ok: false, mismatch: true, mismatchTarget: 'control', reason: 'control.json Mono изменился до исхода' };
    }
  }

  // 1f. Verify every standing product lock by exact lockId (lost/foreign lock -> recheck holders & re-lock).
  const lostLocks = [];
  for (const item of expectedLocks) {
    if (releasedBans?.locks?.[item.file]) continue;
    let held = null;
    try { held = stat(item.file) ? readJson(item.file) : null; } catch { held = null; }
    if (!held || held.lockId !== item.lockId || held.operationId !== opId) {
      lostLocks.push({ ...item, actual: held });
    }
  }
  if (lostLocks.length > 0) {
    return {
      ok: false,
      lostLocks,
      reason: `пропал или сменился замок запуска: ${lostLocks.map(l => path.basename(path.dirname(l.file)) + '/' + path.basename(l.file)).join(', ')}`,
    };
  }

  // 1g. Holders LAST (right before recording outcome).
  if (typeof checkHolders === 'function') {
    const rawHolders = checkHolders() ?? [];
    const activeHolders = rawHolders.filter(h => h && h.state !== 'dead').map(sanitizeHolder);
    if (activeHolders.length > 0) {
      return {
        ok: false,
        holderBlocked: true,
        holders: activeHolders,
        reason: 'обнаружен держатель на последней сверке',
      };
    }
  }

  return {
    ok: true,
    op,
    verifiedPlacesSha256,
    verifiedReadySha256,
    publicationSha256,
    progressSha256,
  };
}

// Step 2: Atomic decision recorded directly in operation.json (read-back verified).
// This is NOT readyAt: role entry stays closed and holdU3 stays active.
export function recordOperationDecision({
  root,
  opId,
  outcome, // 'installed' | 'rolled-back'
  publicationNumber = null,
  attempt = 0,
  verifiedPlacesSha256 = {},
  verifiedReadySha256 = null,
  publicationSha256 = null,
  progressSha256 = null,
  places = null,
  bans = { monoControl: null, locks: [] },
  installLock = null,
  expectedInstallLockId = null,
}) {
  if (!['installed', 'rolled-back'].includes(outcome)) {
    throw new Error('решение допускает только outcome installed или rolled-back');
  }
  const gen = assertSameGeneration({
    root, opId, expectedPubNumber: publicationNumber, expectedAttempt: attempt, installLock, expectedInstallLockId,
  });
  if (!gen.ok) throw Object.assign(new Error(gen.reason), { generationChanged: true });

  const decision = {
    outcome,
    operationId: opId,
    publicationNumber,
    attempt,
    verifiedPlacesSha256,
    verifiedReadySha256,
    publicationSha256,
    progressSha256,
    bans: {
      monoControl: bans?.monoControl ?? null,
      locks: Array.isArray(bans?.locks) ? bans.locks.map(l => ({
        file: l.file,
        kind: l.kind ?? path.basename(l.file),
        product: l.product ?? path.basename(path.dirname(l.file)),
        lockId: l.lockId,
      })) : [],
    },
    recordedAt: new Date().toISOString(),
  };

  const updated = updateOperation(root, opId, op => {
    op.outcome = outcome;
    op.phase = 'ready';
    op.waitingForHolder = false;
    op.holderWaitReason = null;
    op.holders = [];
    op.bansRestored = false;
    op.decision = decision;
    if (Array.isArray(places) && places.length) op.places = places;
    op.releasedBans = op.releasedBans ?? { monoControl: false, locks: {} };
  });

  // Strict read-back verification.
  const readBack = readOperation(root);
  if (!readBack || readBack.id !== opId || readBack.outcome !== outcome || canonical(readBack.decision) !== canonical(decision)) {
    throw new Error('не подтверждено обратное чтение решения в записи операции');
  }
  return updated;
}

// Step 3: Ordered ban release with generation verification before EVERY step:
// 1) Mono halt FIRST (under standing product locks; never clobbers owner-edited control.json)
// 2) Per product: launch.lock FIRST, then dispatch.lock (ignores foreign locks already taken after release)
async function releaseBansInOrder({
  root,
  opId,
  expectedPubNumber = null,
  expectedAttempt = 0,
  installLock = null,
  expectedInstallLockId = null,
  controlFile = path.join(root, 'control.json'),
  savedControl = null,
  expectedPausedControl = null,
  locksToRelease = [], // [{ file, kind, product, lockId }]
  onBeforeStep = null,
  onAfterStep = null,
}) {
  const checkGen = () => assertSameGeneration({
    root, opId, expectedPubNumber, expectedAttempt, installLock, expectedInstallLockId,
  });

  const released = { monoControl: false, locks: {} };
  const curOp = (() => { try { return readOperation(root); } catch { return null; } })();
  if (curOp?.releasedBans) {
    released.monoControl = Boolean(curOp.releasedBans.monoControl);
    released.locks = { ...(curOp.releasedBans.locks ?? {}) };
  }

  // 1. Release Mono halt FIRST (while product locks are still held!).
  if (controlFile && savedControl !== null && !released.monoControl) {
    const gen = checkGen();
    if (!gen.ok) return { ok: false, generationChanged: true, reason: gen.reason, released };
    if (typeof onBeforeStep === 'function') await onBeforeStep({ step: 'release-mono-halt', file: controlFile });
    const curRaw = readRegularFile(controlFile);
    if (curRaw === null) {
      return { ok: false, controlModified: true, reason: 'control.json отсутствует перед снятием паузы', released };
    }
    let cur;
    try { cur = JSON.parse(curRaw); }
    catch {
      return { ok: false, controlModified: true, reason: 'control.json не читается перед снятием паузы', released };
    }
    const alreadySaved = canonical(cur) === canonical(savedControl);
    const matchesPaused = expectedPausedControl
      ? canonical(cur) === canonical(expectedPausedControl)
      : (cur.operationId === opId || (savedControl.halt === true && cur.halt === true && !cur.operationId));

    if (!alreadySaved && !matchesPaused) {
      // Never clobber owner-modified control.json!
      return {
        ok: false,
        controlModified: true,
        reason: 'control.json изменён вне установщика, не затираем',
        released,
      };
    }
    if (!alreadySaved && cur.operationId === opId) {
      atomicJson(controlFile, savedControl);
      const readBack = readJson(controlFile);
      if (canonical(readBack) !== canonical(savedControl)) {
        return { ok: false, reason: 'не подтверждено обратное чтение снятия паузы control.json', released };
      }
    }
    released.monoControl = true;
    updateOperation(root, opId, op => {
      op.releasedBans = op.releasedBans ?? { monoControl: false, locks: {} };
      op.releasedBans.monoControl = true;
    });
    if (typeof onAfterStep === 'function') await onAfterStep({ step: 'release-mono-halt', file: controlFile });
  }

  // 2. Release product locks ONE BY ONE: for each product, launch.lock FIRST, then dispatch.lock.
  const byProduct = new Map();
  for (const item of locksToRelease) {
    const prod = item.product ?? path.basename(path.dirname(item.file));
    const list = byProduct.get(prod) ?? [];
    list.push(item);
    byProduct.set(prod, list);
  }
  const orderedLocks = [];
  for (const prod of [...byProduct.keys()].sort()) {
    const items = byProduct.get(prod);
    const launch = items.filter(i => (i.kind ?? path.basename(i.file)) === 'launch.lock');
    const dispatch = items.filter(i => (i.kind ?? path.basename(i.file)) === 'dispatch.lock');
    const other = items.filter(i => !['launch.lock', 'dispatch.lock'].includes(i.kind ?? path.basename(i.file)));
    orderedLocks.push(...launch, ...dispatch, ...other);
  }

  for (const item of orderedLocks) {
    if (released.locks[item.file]) continue;
    const gen = checkGen();
    if (!gen.ok) return { ok: false, generationChanged: true, reason: gen.reason, released };
    const stepName = `release-lock:${item.product ?? path.basename(path.dirname(item.file))}/${item.kind ?? path.basename(item.file)}`;
    if (typeof onBeforeStep === 'function') await onBeforeStep({ step: stepName, file: item.file, item });

    if (stat(item.file)) {
      let held = null;
      try { held = readJson(item.file); } catch { held = null; }
      if (held && held.lockId === item.lockId && held.operationId === opId) {
        fs.unlinkSync(item.file);
        syncDir(path.dirname(item.file));
        // Read-back checks ONLY that our own lockId is no longer there (a foreign product may immediately acquire it!).
        if (stat(item.file)) {
          let afterHeld = null;
          try { afterHeld = readJson(item.file); } catch { afterHeld = null; }
          if (afterHeld?.lockId === item.lockId) {
            return { ok: false, reason: `не подтверждено снятие замка ${item.file}`, released };
          }
        }
      }
      // If held.lockId !== item.lockId: another product legitimately acquired the lock after release -> do NOT touch or wait!
    }
    released.locks[item.file] = true;
    updateOperation(root, opId, op => {
      op.releasedBans = op.releasedBans ?? { monoControl: false, locks: {} };
      op.releasedBans.locks = op.releasedBans.locks ?? {};
      op.releasedBans.locks[item.file] = true;
    });
    if (typeof onAfterStep === 'function') await onAfterStep({ step: stepName, file: item.file, item });
  }

  return { ok: true, released };
}

// Post-outcome mismatch recovery: if ANY ban was already released before a mismatch was detected,
// keep all standing bans untouched and RESTORE every released ban FIRST!
// If a live holder occupies a released lock -> fail with «паузу вернуть не удалось».
function restoreReleasedBansOnMismatch({
  root,
  opId,
  controlFile = path.join(root, 'control.json'),
  savedControl = null,
  locks = [], // [{ file, kind, product, lockId }]
  releasedBans = { monoControl: false, locks: {} },
  bootUuid = currentBootUuid(),
  isLockTreeDead = lockTreeDead,
  reclaimOptions = {},
}) {
  // Immediately mark bansRestored + launchesClosed in operation.json so M1 blocks new direct launches.
  updateOperation(root, opId, op => {
    op.bansRestored = true;
    op.launchesClosed = true;
  });

  const restoredLocks = [];
  const updatedLockSpecs = locks.map(l => ({ ...l }));

  // Re-acquire released locks in canonical order (dispatch.lock before launch.lock per product).
  const byProduct = new Map();
  for (const item of updatedLockSpecs) {
    const prod = item.product ?? path.basename(path.dirname(item.file));
    const list = byProduct.get(prod) ?? [];
    list.push(item);
    byProduct.set(prod, list);
  }
  const toRestore = [];
  for (const prod of [...byProduct.keys()].sort()) {
    const items = byProduct.get(prod);
    const dispatch = items.filter(i => (i.kind ?? path.basename(i.file)) === 'dispatch.lock');
    const launch = items.filter(i => (i.kind ?? path.basename(i.file)) === 'launch.lock');
    const other = items.filter(i => !['dispatch.lock', 'launch.lock'].includes(i.kind ?? path.basename(i.file)));
    toRestore.push(...dispatch, ...launch, ...other);
  }

  for (const item of toRestore) {
    if (!releasedBans?.locks?.[item.file]) continue;
    const newHolder = {
      pid: process.pid,
      procStart: processStart(process.pid),
      processGroup: processGroupOf(process.pid),
      lockId: crypto.randomUUID(),
      operationId: opId,
      bootUuid,
      createdAt: new Date().toISOString(),
    };
    try {
      if (stat(item.file)) {
        const taken = reclaimLock(item.file, {
          ...reclaimOptions,
          callerOperationId: opId,
          isLockTreeDead,
          replaceWith: newHolder,
        });
        if (taken?.fd !== undefined) { try { fs.closeSync(taken.fd); } catch {} }
        if (!taken?.replaced) {
          const created = createLockFileAtomically(item.file, newHolder);
          try { fs.closeSync(created.fd); } catch {}
        }
      } else {
        const created = createLockFileAtomically(item.file, newHolder);
        try { fs.closeSync(created.fd); } catch {}
      }
      item.lockId = newHolder.lockId;
      restoredLocks.push(item.file);
    } catch (error) {
      return {
        ok: false,
        reason: `паузу вернуть не удалось: не удалось вернуть замок ${item.file}: ${error.message}`,
        restoredLocks,
      };
    }
  }

  // Restore Mono halt if it had been released.
  if (releasedBans?.monoControl && controlFile) {
    const curRaw = readRegularFile(controlFile);
    if (curRaw === null) {
      return { ok: false, reason: 'паузу вернуть не удалось: отсутствует control.json Mono', restoredLocks };
    }
    let cur;
    try { cur = JSON.parse(curRaw); }
    catch {
      return { ok: false, reason: 'паузу вернуть не удалось: не читается control.json Mono', restoredLocks };
    }
    if (savedControl && canonical(cur) !== canonical(savedControl) && cur.halt !== true) {
      return { ok: false, reason: 'паузу вернуть не удалось: control.json Mono изменён владельцем', restoredLocks };
    }
    if (cur.halt !== true) {
      const paused = { ...cur, halt: true, operationId: opId };
      atomicJson(controlFile, paused);
      if (readJson(controlFile)?.halt !== true) {
        return { ok: false, reason: 'паузу вернуть не удалось: не подтверждён halt в control.json', restoredLocks };
      }
    }
  }

  updateOperation(root, opId, op => {
    op.bansRestored = true;
    op.launchesClosed = true;
    if (op.decision?.bans) {
      op.decision.bans.locks = updatedLockSpecs;
    }
    op.releasedBans = { monoControl: false, locks: {} };
  });

  return { ok: true, restoredLocks, locks: updatedLockSpecs };
}

// Crash recovery after decision (used by temporary agent Mode 3 `finish-finalization`
// and resumed installer when op.outcome is 'installed'|'rolled-back' and !op.readyAt).
export async function finishPostDecisionFinalization({
  root,
  opId,
  home = os.homedir(),
  installLock = null,
  expectedInstallLockId = null,
  progressFile = null,
  checkHolders = null,
  verifyPlace = null,
  isLockTreeDead = lockTreeDead,
  readClock = null,
  sessionIds = [],
  onBeforeStep = null,
  onAfterStep = null,
  reclaimOptions = {},
}) {
  const op = (() => { try { return readOperation(root); } catch { return null; } })();
  if (!op || op.id !== opId) {
    return { ok: false, generationChanged: true, reason: 'смена поколения: операция не найдена' };
  }
  const decision = op.decision ?? null;
  const expectedPubNumber = decision?.publicationNumber ?? op.rollbackIntent?.publicationNumber ?? op.publicationNumber ?? null;
  const expectedAttempt = decision?.attempt ?? op.rollbackIntent?.attempt ?? 0;

  const gen = assertSameGeneration({
    root, opId, expectedPubNumber, expectedAttempt, installLock, expectedInstallLockId,
  });
  if (!gen.ok) return { ok: false, generationChanged: true, reason: gen.reason };

  const bootUuid = (() => {
    const clk = readMonotonicClock({ readClock });
    return clk.ok ? clk.reading.bootUuid : currentBootUuid();
  })();

  const releasedBans = op.releasedBans ?? { monoControl: false, locks: {} };
  const decisionLocks = Array.isArray(decision?.bans?.locks) ? decision.bans.locks.map(l => ({ ...l })) : [];

  // Take over any remaining standing (unreleased) dead own product locks atomically IN PLACE
  // under .reclaim so there is zero lockless gap! Never touch already-released locks!
  for (const item of decisionLocks) {
    if (releasedBans.locks?.[item.file]) continue;
    if (!stat(item.file)) continue;
    let held = null;
    try { held = readJson(item.file); } catch { held = null; }
    if (!held || held.operationId !== opId) continue;
    if (held.pid === process.pid && held.lockId === item.lockId) continue;
    const newHolder = {
      pid: process.pid,
      procStart: processStart(process.pid),
      processGroup: processGroupOf(process.pid),
      lockId: crypto.randomUUID(),
      operationId: opId,
      bootUuid,
      createdAt: new Date().toISOString(),
    };
    const taken = reclaimLock(item.file, {
      ...reclaimOptions,
      callerOperationId: opId,
      operation: op,
      isLockTreeDead,
      replaceWith: newHolder,
    });
    if (taken?.fd !== undefined) { try { fs.closeSync(taken.fd); } catch {} }
    if (taken?.replaced) {
      item.lockId = newHolder.lockId;
    }
  }
  if (decision?.bans) {
    updateOperation(root, opId, draft => {
      if (draft.decision?.bans) draft.decision.bans.locks = decisionLocks;
    });
  }

  const savedControl = op.previousControl?.[root] ?? null;
  const controlFile = path.join(root, 'control.json');
  const installerSetHalt = decision?.bans?.monoControl?.setByInstaller === true;
  const anyBanReleased = (installerSetHalt && Boolean(releasedBans.monoControl)) || Object.values(releasedBans.locks ?? {}).some(Boolean);

  // Re-verify files & records (and any legacy standing bans) against recorded decision!
  // Note: MONO-1090 installers set no halt or product locks; only legacy pre-MONO-1090 operations carry them.
  const expectedProgressFile = progressFile ?? (op.tag ? path.join(root, 'landing/install', `${op.tag}.progress.json`) : null);
  const verifyRes = verifyBeforeDecision({
    root,
    opId,
    home,
    expectedPubNumber,
    expectedAttempt,
    expectedPlacesSha256: decision?.verifiedPlacesSha256 ?? null,
    expectedReadySha256: decision?.verifiedReadySha256 ?? null,
    hasPublication: Boolean(decision?.publicationSha256 || stat(publicationPath(root))),
    progressFile: expectedProgressFile,
    controlFile: installerSetHalt && savedControl ? controlFile : null,
    expectedControl: installerSetHalt && savedControl ? { ...savedControl, halt: true, operationId: opId } : null,
    expectedLocks: decisionLocks,
    releasedBans,
    installLock,
    expectedInstallLockId,
    checkHolders: null,
    verifyPlace,
  });

  if (verifyRes.generationChanged) {
    return { ok: false, generationChanged: true, reason: verifyRes.reason };
  }

  if (!verifyRes.ok) {
    // Mismatch or lost standing ban after decision!
    if (anyBanReleased) {
      // MUST keep standing bans and restore released bans FIRST before rollback / rollback-incomplete!
      const restored = restoreReleasedBansOnMismatch({
        root,
        opId,
        controlFile,
        savedControl,
        locks: decisionLocks,
        releasedBans,
        bootUuid,
        isLockTreeDead,
        reclaimOptions,
      });
      if (!restored.ok) {
        return { ok: false, mismatch: true, pauseRestoreFailed: true, reason: restored.reason };
      }
      // After bans are restored, check any newly appeared workers/processes as holders!
      const postRestoreHolders = typeof checkHolders === 'function'
        ? (checkHolders() ?? []).filter(h => h && h.state !== 'dead').map(sanitizeHolder)
        : [];
      return {
        ok: false,
        mismatch: true,
        bansRestored: true,
        holders: postRestoreHolders,
        reason: verifyRes.reason,
      };
    }
    return {
      ok: false,
      mismatch: true,
      allBansStanding: true,
      reason: verifyRes.reason,
    };
  }

  // Release ONLY legacy standing bans if present (MONO-1090 operations have neither halt nor product locks).
  if (installerSetHalt || decisionLocks.length > 0) {
    const relRes = await releaseBansInOrder({
      root,
      opId,
      expectedPubNumber,
      expectedAttempt,
      installLock,
      expectedInstallLockId,
      controlFile: installerSetHalt ? controlFile : null,
      savedControl: installerSetHalt ? savedControl : null,
      locksToRelease: decisionLocks,
      onBeforeStep,
      onAfterStep,
    });
    if (!relRes.ok) {
      return { ...relRes, ok: false };
    }
  }

  // Clear pauseActive on progress journal before markPublicationReady (still keeping outcome empty until after readyAt!).
  if (expectedProgressFile && stat(expectedProgressFile)) {
    const progPre = readJson(expectedProgressFile);
    if (progPre.pauseActive) {
      progPre.pauseActive = false;
      atomicJson(expectedProgressFile, progPre);
    }
  }

  // Final generation check before readyAt.
  const genBeforeReady = assertSameGeneration({
    root, opId, expectedPubNumber, expectedAttempt, installLock, expectedInstallLockId,
  });
  if (!genBeforeReady.ok) return { ok: false, generationChanged: true, reason: genBeforeReady.reason };
  if (typeof onBeforeStep === 'function') await onBeforeStep({ step: 'write-readyAt' });

  let readyAtIso = new Date().toISOString();
  let publication = null;
  if (stat(publicationPath(root))) {
    const finalized = finalizeWorkbenchPublication({
      root,
      home,
      mode: 'work',
      sessionIds: sessionIds.length ? sessionIds : (op.selected?.sessionIds ?? []),
    });
    publication = finalized.publication;
    readyAtIso = publication.readyAt;
  }
  const readyClk = readMonotonicClock({ readClock, retries: 2 });
  updateOperation(root, opId, draft => {
    draft.readyAt = readyAtIso;
    draft.readyClock = readyClk.ok ? readyClk.reading : null;
    if (readyClk.ok && readyClk.reading?.bootUuid && !draft.bootUuid) draft.bootUuid = readyClk.reading.bootUuid;
    if (publication?.number !== undefined) draft.publicationNumber = publication.number;
    draft.holdU3 = false;
    draft.locksTaken = false;
    draft.launchesClosed = false;
    draft.bansRestored = false;
    draft.stepDeadline = null;
    draft.phase = 'collecting';
    draft.exitKind = 'handedOver';
  });
  if (typeof onAfterStep === 'function') await onAfterStep({ step: 'write-readyAt' });

  // Write progress.outcome AFTER readyAt (essential for 0.75.1 role-entry gate!).
  if (expectedProgressFile && stat(expectedProgressFile)) {
    const genBeforeOutcome = assertSameGeneration({
      root, opId, expectedPubNumber, expectedAttempt, installLock, expectedInstallLockId,
    });
    if (!genBeforeOutcome.ok) return { ok: false, generationChanged: true, reason: genBeforeOutcome.reason };
    if (typeof onBeforeStep === 'function') await onBeforeStep({ step: 'write-progress-outcome' });
    const prog = readJson(expectedProgressFile);
    prog.pauseActive = false;
    prog.outcome = op.outcome;
    if (Array.isArray(op.places) && op.places.length && (!Array.isArray(prog.places) || !prog.places.length)) {
      prog.places = op.places;
    }
    const readyFile = path.join(root, 'workbench/ready.json');
    if (prog.workbench && !prog.workbench.active && stat(readyFile)) {
      try {
        prog.workbench.active = readJson(readyFile);
        delete prog.workbench.target;
      } catch { /* preserve progress if ready unreadable */ }
    }
    atomicJson(expectedProgressFile, prog);
    const progBack = readJson(expectedProgressFile);
    if (progBack.outcome !== op.outcome || (prog.workbench?.active && !progBack.workbench?.active)) {
      return { ok: false, reason: 'не подтверждено обратное чтение outcome журнала тега' };
    }
    if (typeof onAfterStep === 'function') await onAfterStep({ step: 'write-progress-outcome' });
  }

  const finalPlaces = Array.isArray(op.places) && op.places.length
    ? op.places
    : (expectedProgressFile && stat(expectedProgressFile) ? (readJson(expectedProgressFile).places ?? []) : []);
  return { ok: true, readyAt: readyAtIso, publication, outcome: op.outcome, places: finalPlaces };
}

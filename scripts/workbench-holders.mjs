// Final integrity verification, atomic operation decision, and post-decision
// crash finalization for pack-install.mjs (MONO-1090: no global product bans/locks).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  atomicJson,
  canonical,
  readJson,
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
  expectedPubNumber = null,
  expectedAttempt = 0,
  expectedPlacesSha256 = null,
  expectedReadySha256 = null,
  hasPublication = true,
  progressFile = null,
  expectedProgressPhase = null,
  installLock = null,
  expectedInstallLockId = null,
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

// Crash recovery after decision when a resumed installer sees
// op.outcome in ('installed', 'rolled-back') and !op.readyAt.
export async function finishPostDecisionFinalization({
  root,
  opId,
  home = os.homedir(),
  installLock = null,
  expectedInstallLockId = null,
  progressFile = null,
  verifyPlace = null,
  readClock = null,
  sessionIds = [],
  onBeforeStep = null,
  onAfterStep = null,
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

  // Re-verify files & records against recorded decision.
  const expectedProgressFile = progressFile ?? (op.tag ? path.join(root, 'landing/install', `${op.tag}.progress.json`) : null);
  const verifyRes = verifyBeforeDecision({
    root,
    opId,
    expectedPubNumber,
    expectedAttempt,
    expectedPlacesSha256: decision?.verifiedPlacesSha256 ?? null,
    expectedReadySha256: decision?.verifiedReadySha256 ?? null,
    hasPublication: Boolean(decision?.publicationSha256 || stat(publicationPath(root))),
    progressFile: expectedProgressFile,
    installLock,
    expectedInstallLockId,
    verifyPlace,
  });

  if (verifyRes.generationChanged) {
    return { ok: false, generationChanged: true, reason: verifyRes.reason };
  }

  if (!verifyRes.ok) {
    return {
      ok: false,
      mismatch: true,
      allBansStanding: true,
      reason: verifyRes.reason,
    };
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

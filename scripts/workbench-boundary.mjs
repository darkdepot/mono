#!/usr/bin/env node
// Permanent out-of-pack U3 PreToolUse boundary handler.
// Lives outside plugin cache folders under <monoRoot>/hooks/.
// Never edits settings, transcripts or adoption records. Fails closed on error.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  BOUNDARY_DECISION_TIMEOUT_MS,
  MIN_CLAUDE_VERSION,
  U3_REFUSAL_GUIDANCE,
  classifyFreshness,
  classifySession,
  explainMissingAdoption,
  hasValidAdoption,
  isNextAllowedU4Call,
  isSupportedClaudeVersion,
  locateSessionJournal,
  operationPath,
  readPublication,
  readRegularFile,
  readSessionProcessRecord,
  readU4Bundle,
  resolveSessionPublication,
  validId,
  verifyInstalledBoundaryScript,
} from './workbench-publication.mjs';
import {
  evaluateAdapterRecovery,
  evaluateProcessReturn,
  isReleasingMonoRecoveryCall,
  readMonotonicClock,
} from './workbench-operation.mjs';

function deny(reason, listFile = null, guidance = U3_REFUSAL_GUIDANCE) {
  const prefix = 'Workbench, U3: ' + reason + '.';
  const body = listFile
    ? `${prefix} Прочитай список правил: ${listFile}. ${guidance}`
    : `${prefix} ${guidance}`;
  console.error(body);
  process.exit(2);
}

function readActiveOperationHold(root, processReturnOptions = {}) {
  const file = operationPath(root);
  let raw;
  try { raw = readRegularFile(file); }
  catch { return { held: true, reason: 'не читается запись операции', operation: null, processReturn: null }; }
  if (raw === null) return { held: false, reason: null, operation: null, processReturn: null };
  let op;
  try { op = JSON.parse(raw); }
  catch { return { held: true, reason: 'повреждена запись операции', operation: null, processReturn: null }; }
  const pr = evaluateProcessReturn(root, processReturnOptions);
  if (op?.holdU3 === true) {
    if (pr.applies && pr.dead && !pr.hasReadyAt) {
      if (pr.bypassHoldU3 && pr.allowAction) {
        return { held: false, reason: null, operation: op, processReturn: pr };
      }
      return { held: true, reason: pr.reason ?? 'место не сверено, нужен Deploy', operation: op, processReturn: pr };
    }
    return { held: true, reason: 'идёт переключение публикации', operation: op, processReturn: pr };
  }
  return { held: false, reason: null, operation: op, processReturn: pr };
}

function parseProcStart(stamp) {
  if (typeof stamp === 'number' && Number.isFinite(stamp)) return stamp > 1e12 ? stamp : stamp * 1000;
  if (typeof stamp === 'string') {
    const parsed = Date.parse(stamp.endsWith('Z') ? stamp : stamp + ' UTC');
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

export function evaluateBoundary() {
  // MONO-1090: U3/U4/U5/U11 adoption and holdU3 boundary gates are removed.
  // Any leftover PreToolUse hook from an older install allows calls through without blocking sessions.
  return { allow: true, reason: null };
}

function _legacyEvaluateBoundaryUnused(args, rawInput) {
  const {
    root,
    monoRoot,
    profile,
    configDir,
    mode = 'work',
    expectedSid,
    home = os.homedir(),
    checkAlive = true,
    requireBoundaryIntegrity = true,
  } = args;

  let input;
  try { input = JSON.parse(rawInput); }
  catch { return { allow: false, reason: 'неверный JSON входа PreToolUse' }; }

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { allow: false, reason: 'пустой вход PreToolUse' };
  }
  if (input.hook_event_name && input.hook_event_name !== 'PreToolUse') {
    return { allow: false, reason: 'неожиданное событие хука' };
  }
  const sid = input.session_id;
  if (!validId(sid) || (expectedSid && sid !== expectedSid)) {
    return { allow: false, reason: 'не подтверждён session_id вызова' };
  }
  const integrityRoot = mode === 'probe' && root ? root : monoRoot;
  if (requireBoundaryIntegrity && integrityRoot && !verifyInstalledBoundaryScript(integrityRoot)) {
    return { allow: false, reason: 'повреждён обработчик границы U3' };
  }

  // Check process registration & Claude version (>= 2.1.295) before any action.
  const proc = readSessionProcessRecord(configDir, sid, { checkAlive });
  let authentic = true;
  let authReason = null;
  let regMs = NaN;
  if (!proc.found) {
    authentic = false;
    authReason = 'не совпала или отсутствует регистрация процесса Claude';
  } else if (proc.error || !proc.record) {
    authentic = false;
    authReason = proc.error ?? 'не читается регистрация процесса Claude';
  } else {
    if (!isSupportedClaudeVersion(proc.record.version, MIN_CLAUDE_VERSION)) {
      return {
        allow: false,
        reason: `версия процесса Claude (${proc.record.version ?? 'неизвестна'}) ниже ${MIN_CLAUDE_VERSION}`,
      };
    }
    if (input.cwd && proc.record.cwd && path.resolve(input.cwd) !== path.resolve(proc.record.cwd)) {
      authentic = false;
      authReason = 'рабочая папка регистрации не совпадает с сессией';
    }
    regMs = parseProcStart(proc.record.procStart);
  }

  const journalFile = (typeof input.transcript_path === 'string' && fs.lstatSync(input.transcript_path, { throwIfNoEntry: false })?.isFile())
    ? fs.realpathSync(input.transcript_path)
    : locateSessionJournal(configDir, sid, input.cwd ?? proc.record?.cwd ?? null);

  let workPublication;
  try {
    workPublication = readPublication(monoRoot, { home, mode: 'work', allowLegacyPub0: true });
  } catch (error) {
    return { allow: false, reason: 'повреждена запись публикации: ' + error.message };
  }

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

  if (!cls.authentic) {
    return { allow: false, reason: cls.authReason };
  }
  if (cls.membership === 'isolated') {
    return { allow: false, isolated: true, reason: cls.isolatedReason };
  }
  if (!cls.role.inScope) {
    // Ordinary Workbench chat, CLI or worker without orchestrator role: out of U8 scope.
    return { allow: true, outOfScope: true };
  }

  const resolved = resolveSessionPublication({
    home,
    classification: cls,
    workPublication,
    requestedMode: mode === 'work' && cls.membership === 'probe' && cls.purpose === 'acceptance' && workPublication?.ready && !workPublication.legacyPub0
      ? 'work'
      : mode === 'probe' ? 'probe' : 'work',
  });
  if (!resolved.ok) {
    return { allow: false, isolated: resolved.isolated, reason: resolved.reason };
  }
  if (mode === 'probe' && root && fs.realpathSync(root) !== fs.realpathSync(resolved.root)) {
    return { allow: false, isolated: true, reason: 'сессия принадлежит другому корню проб' };
  }

  const { root: targetRoot, publication } = resolved;
  const prOptions = {
    home,
    places: args.places ?? (configDir ? [configDir] : null),
    currentBootUuid: args.currentBootUuid,
    readClock: args.readClock,
    isLockTreeDead: args.isLockTreeDead,
    checkLaunchdJob: args.checkLaunchdJob,
    processes: args.processes,
    verifyPlace: args.verifyPlace,
  };
  const opHold = readActiveOperationHold(targetRoot, prOptions);
  const activeOp = opHold.operation;
  const processReturn = opHold.processReturn;

  // U6 adapter recovery check helper (used on incomplete rollback, rollback >60s timeout,
  // older-than-previous chat, or returned-from-unload chat; verifies adapter sha256 first).
  const tryAdapter = () => {
    const clock = args.currentClock
      ?? (activeOp?.readyClock ? (readMonotonicClock({ readClock: args.readClock }).reading ?? null) : null);
    return evaluateAdapterRecovery({
      home,
      monoRoot,
      root: targetRoot,
      claudeId: sid,
      profile,
      configDir,
      journalFile,
      publication,
      operation: activeOp,
      packRoot: args.packRoot ?? activeOp?.adapterPackRoot ?? publication?.packRoots?.[profile] ?? activeOp?.packRoots?.[profile] ?? null,
      currentClock: clock,
      unloadIntervals: args.unloadIntervals ?? [],
      recordedPid: args.recordedPid ?? null,
      registrationConfirmedClock: args.registrationConfirmedClock ?? null,
      baselineReadyAtMs: args.baselineReadyAtMs ?? NaN,
      checkAlive,
      isPidAlive: args.isPidAlive,
    });
  };

  if (opHold.held) {
    // Incomplete rollback («возврат не завершён»): affected chats continue via verified adapter (Н4).
    if (activeOp?.outcome === 'rollback-incomplete') {
      const adapter = tryAdapter();
      if (adapter.eligible && adapter.allow) {
        return { allow: true, adapterRecovery: true, trigger: adapter.trigger };
      }
      if (adapter.adapterCorrupt) {
        return { allow: false, adapterCorrupt: true, reason: adapter.reason };
      }
    }
    return { allow: false, reason: opHold.reason };
  }
  if (!publication.ready || !publication.readyAt) {
    // Incomplete rollback without holdU3 still allows continuation ONLY through verified adapter.
    if (activeOp?.outcome === 'rollback-incomplete') {
      const adapter = tryAdapter();
      if (adapter.eligible && adapter.allow) {
        return { allow: true, adapterRecovery: true, trigger: adapter.trigger };
      }
      if (adapter.adapterCorrupt) {
        return { allow: false, adapterCorrupt: true, reason: adapter.reason };
      }
    }
    // Before readiness there is no U4 rules list; Read grants no adoption.
    return { allow: false, reason: 'публикация ещё не готова' };
  }

  // Legacy publication 0 has no U4 adoption gate.
  if (publication.legacyPub0 || publication.number === 0) {
    return { allow: true, legacyPub0: true };
  }

  // Always evaluate freshness against the resolved target publication's readyAt
  // (including U25 acceptance sessions moving from candidate 2 to work release).
  const targetFreshness = classifyFreshness({
    firstRowMs: cls.firstRowMs,
    regMs,
    readyAtMs: Date.parse(publication.readyAt),
  }).freshness;
  if (targetFreshness === 'fresh') {
    return { allow: true, fresh: true };
  }

  // Transitioning orchestrator: check installer-written adoption record first.
  if (hasValidAdoption({ root: targetRoot, publication, profile, claudeId: sid, journalFile })) {
    return { allow: true, adopted: true };
  }

  // Not yet adopted: allow ONLY the exact next read-only U4 Read call,
  // narrow U6 releasing Mono orchestrator recovery when operation died WITH readyAt,
  // or verified U6 adapter recovery.
  let u4 = null;
  try { u4 = readU4Bundle(targetRoot, publication.number, profile, sid); }
  catch (error) { return { allow: false, reason: error.message }; }
  if (u4 && journalFile && isNextAllowedU4Call(u4, journalFile, sid, input)) {
    return { allow: true, u4Read: true };
  }
  if (processReturn?.applies && processReturn.dead && processReturn.hasReadyAt && !activeOp?.collected) {
    const recovery = isReleasingMonoRecoveryCall({
      mode,
      cls,
      cwd: input.cwd ?? proc.record?.cwd ?? null,
      monoRoot,
      publication,
      profile,
      input,
    });
    if (recovery.allow) {
      return { allow: true, deadReadyAtRecovery: true, script: recovery.script };
    }
  }
  const adapter = tryAdapter();
  if (adapter.eligible && adapter.allow) {
    return { allow: true, adapterRecovery: true, trigger: adapter.trigger };
  }
  if (adapter.adapterCorrupt) {
    return { allow: false, adapterCorrupt: true, reason: adapter.reason };
  }
  const diag = explainMissingAdoption({
    root: targetRoot,
    publication,
    profile,
    claudeId: sid,
    journalFile,
    activeOperation: activeOp,
    u4,
  });
  return {
    allow: false,
    reason: diag.reason,
    ...(diag.listFile ? { listFile: diag.listFile } : {}),
    ...(diag.guidance && diag.guidance !== U3_REFUSAL_GUIDANCE ? { guidance: diag.guidance } : {}),
    ...(diag.noU4Bundle ? { noU4Bundle: true } : {}),
    ...(diag.chainFailed ? { chainFailed: true } : {}),
    ...(diag.awaitingRecord ? { awaitingRecord: true } : {}),
    ...(diag.collectionClosed ? { collectionClosed: true } : {}),
  };
}

if (import.meta.url === `file://${process.argv[1]}` || (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url)))) {
  const timer = setTimeout(() => {
    deny('истёк срок решения границы U3');
  }, BOUNDARY_DECISION_TIMEOUT_MS);
  timer.unref();
  try {
    const { values } = parseArgs({
      options: {
        root: { type: 'string' },
        'mono-root': { type: 'string' },
        profile: { type: 'string' },
        'config-dir': { type: 'string' },
        mode: { type: 'string', default: 'work' },
        'expected-sid': { type: 'string' },
      },
    });
    const raw = fs.readFileSync(0, 'utf8');
    const verdict = evaluateBoundary({
      root: values.root,
      monoRoot: values['mono-root'],
      profile: values.profile,
      configDir: values['config-dir'],
      mode: values.mode,
      expectedSid: values['expected-sid'],
      home: os.homedir(),
    }, raw);
    clearTimeout(timer);
    if (verdict.allow) process.exit(0);
    deny(verdict.reason ?? 'действие запрещено границей U3', verdict.listFile ?? null, verdict.guidance ?? U3_REFUSAL_GUIDANCE);
  } catch (error) {
    clearTimeout(timer);
    deny(error?.message || 'ошибка обработчика границы U3');
  }
}

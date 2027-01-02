#!/usr/bin/env node
// Background Mono pack update runner via macOS user-domain launchd (gui/<uid>) (MONO-1088).
// Structured requests only (no shell commands, chat env or secrets); reuses pack-install.mjs
// serialization/recovery and workbench-agent.mjs launchd helpers; defers Codex while ChatGPT runs.
import { machineStatuses, OWN_COPY_ENV, releaseCopiesDir, updateMachines } from './pack-machines.mjs';
import * as releases from './pack-releases.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  atomicJson,
  canonical,
  currentBootUuid,
  durableDirectory,
  isMain,
  lockTreeDead,
  processGroupOf,
  processStart,
  processStartEpoch,
  resolvedLocation,
  syncDir,
  withWorkingGitPath,
} from './runtime.mjs';
import { inspectCodexLocalState, isChatGptOrCodexProcess } from './pack-catalog.mjs';
import { antigravityBusy, assertOldVersionAgents, installAntigravity, installPack, parsePackCliArgs } from './pack-install.mjs';
import { readCurrentRelease, withPointerLock } from './pack-releases.mjs';
import {
  AGENT_MAX_BOOTOUT_ATTEMPTS,
  AGENT_THROTTLE_INTERVAL_S,
  bootoutLaunchdLabel,
  buildAgentEnv,
  cleanupLeftoverAgents,
  cleanupSelfOneShotLaunchAgent,
  defaultLaunchctl,
  renderLaunchdPlist,
} from './workbench-agent.mjs';
import { closeOperation, isOperationProcessDead, readMonotonicClock, readOperation, readOperationById } from './workbench-operation.mjs';
import { readRegularFile } from './workbench-publication.mjs';
import { currentName, formerNames, installerFolder, restoreOldNames } from './mono-home.mjs';

export const UPDATE_REQUEST_SCHEMA = 1;
const HOST_RETRY_MS = 30_000;
const INTERRUPTED_REASON = 'процесс обновления уже не работает; повторите ту же команду';

const TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const COMMIT_RE = /^[a-f0-9]{40}$/i;
const ISSUE_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const REQUEST_ID_RE = /^[\w.-]+$/;
const GITHUB_REMOTE_RE = /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)/;
const KNOWN_BIN_NAMES = ['node', 'git', 'gh', 'claude', 'codex', 'agy', 'jq'];

const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const realOrResolved = dir => (stat(dir)?.isDirectory() ? fs.realpathSync(dir) : currentName(path.resolve(dir)));
const defaultStateRoot = home => installerFolder(resolvedLocation(path.resolve(home)));

const assertClean = (value, field) => {
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/u.test(value)) throw new Error(`неверное поле ${field}`);
  return value.trim();
};
const assertAbs = (value, field) => {
  const clean = assertClean(value, field);
  if (!path.isAbsolute(clean)) throw new Error(`поле ${field} должно быть абсолютным путём`);
  return path.resolve(clean);
};
const optAbs = (value, field) => (value == null || value === '' ? null : assertAbs(value, field));

export const updatesRootDir = root => path.join(realOrResolved(root), 'workbench/updates');
export const updateRequestDir = (root, requestId) => {
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) throw new Error('неверный идентификатор запроса обновления: ' + requestId);
  return path.join(updatesRootDir(root), 'requests', requestId);
};
export const updateRequestPath = (root, id) => path.join(updateRequestDir(root, id), 'request.json');
export const updateStatusPath = (root, id) => path.join(updateRequestDir(root, id), 'status.json');
export const updatePlistPath = (root, id) => path.join(updateRequestDir(root, id), 'update.plist');
export const updateLogPath = (root, id) => path.join(updateRequestDir(root, id), 'update.log');
export const updateActivePath = root => path.join(updatesRootDir(root), 'active.json');
const updateIndexPath = root => path.join(updatesRootDir(root), 'index.json');

export const updateLabelFor = (root, requestId) => {
  const digest = sha(realOrResolved(root)).slice(0, 8);
  const short = String(requestId ?? 'upd').replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 24) || 'upd';
  return `com.darkdepot.mono.update.${digest}.${short}`;
};

function readRegularJson(file) {
  const raw = readRegularFile(file);
  if (raw === null) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

function writePrivateJson(file, payload) {
  durableDirectory(path.dirname(file));
  atomicJson(file, payload);
  try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  return payload;
}

function appendLog(logFile, message) {
  try {
    durableDirectory(path.dirname(logFile));
    fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${message}\n`, { mode: 0o600 });
  } catch { /* logging must not break publisher */ }
}

export function buildUpdateEnv({ home = os.homedir(), env = process.env, nodeBin = process.execPath, binDirs = [], basePath = '/usr/bin:/bin:/usr/sbin:/sbin' } = {}) {
  const resolvedHome = path.resolve(home);
  const effectiveEnv = withWorkingGitPath(env);
  const found = [];
  for (const dir of String(effectiveEnv?.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    try { if (KNOWN_BIN_NAMES.some(bin => fs.existsSync(path.join(dir, bin)))) found.push(dir); } catch { /* ignore */ }
  }
  const localBin = path.join(resolvedHome, '.local/bin');
  if (stat(localBin)?.isDirectory()) found.push(localBin);
  return buildAgentEnv({
    home: resolvedHome,
    user: env?.USER || process.env.USER || os.userInfo().username,
    logname: env?.LOGNAME || env?.USER || process.env.LOGNAME || process.env.USER || os.userInfo().username,
    tmpdir: env?.TMPDIR || os.tmpdir(),
    binDirs: [...binDirs, ...found, path.dirname(path.resolve(nodeBin))],
    basePath,
  });
}

export function buildUpdatePlist({ label, nodeBin = process.execPath, updateScript = fileURLToPath(import.meta.url), root, requestId, workingDir, env, logFile }) {
  if (!REQUEST_ID_RE.test(requestId ?? '')) throw new Error('неверный requestId для plist');
  return renderLaunchdPlist({
    label,
    args: [assertAbs(nodeBin, 'nodeBin'), assertAbs(updateScript, 'updateScript'), 'run', '--root', assertAbs(root, 'root'), '--request-id', requestId],
    env: env ?? buildUpdateEnv(),
    logFile: assertAbs(logFile, 'logFile'),
    workingDir: assertAbs(workingDir, 'workingDir'),
    keepAlive: true,
    runAtLoad: false,
    throttleInterval: AGENT_THROTTLE_INTERVAL_S,
  });
}

const UNSUPPORTED_BACKGROUND_BOOL_FLAGS = [
  ['checkAdmission', '--check-admission'],
  ['antigravityOnly', '--antigravity-only'],
  ['sideBySide', '--side-by-side'],
  ['detach', '--detach'],
];
const UNSUPPORTED_BACKGROUND_VALUE_FLAGS = [
  ['mode', '--mode'],
  ['operationId', '--operation-id'],
  ['operationStatus', '--operation-status'],
  ['requestId', '--request-id'],
];

export function unsupportedBackgroundFlags(input = {}) {
  const bad = [];
  for (const [key, flag] of UNSUPPORTED_BACKGROUND_BOOL_FLAGS) {
    if (input?.[key]) bad.push(flag);
  }
  if (input?.skipFresh === true) bad.push('--skip-fresh');
  else if (input?.skipFresh === false) bad.push('--no-skip-fresh');
  for (const [key, flag] of UNSUPPORTED_BACKGROUND_VALUE_FLAGS) {
    if (input?.[key] != null && input[key] !== '') bad.push(flag);
  }
  return bad;
}

export function normalizeUpdateRequest(input = {}, { home = os.homedir() } = {}) {
  const unsupported = unsupportedBackgroundFlags(input);
  if (unsupported.length) {
    const label = unsupported.length === 1 ? 'флаг' : 'флаги';
    throw new Error(`фоновый режим не поддерживает ${label} ${unsupported.join(', ')}; запустите pack-install.mjs напрямую без --background`);
  }
  const resolvedHome = resolvedLocation(path.resolve(input.home ?? home));
  const tag = assertClean(input.tag, 'tag');
  if (!TAG_RE.test(tag)) throw new Error('нужен тег выпуска формата v<VERSION>');
  const commit = input.commit == null || input.commit === '' ? null : assertClean(input.commit, 'commit').toLowerCase();
  if (commit && !COMMIT_RE.test(commit)) throw new Error('неверный SHA коммита (нужны 40 hex-символов)');
  let source = null;
  if (input.source != null && input.source !== '') {
    const clean = assertClean(input.source, 'source');
    if (!GITHUB_REMOTE_RE.test(clean) && !path.isAbsolute(clean)) throw new Error('неверный --source: ожидается URL GitHub или абсолютный путь');
    source = path.isAbsolute(clean) ? path.resolve(clean) : clean;
  }
  const issue = input.issue == null || input.issue === '' ? null : assertClean(input.issue, 'issue');
  if (issue && !ISSUE_RE.test(issue)) throw new Error('неверный ключ задачи выпуска');
  const realRoot = realOrResolved(input.root ? assertAbs(input.root, 'root') : defaultStateRoot(resolvedHome));
  const watcherConfigs = {};
  if (input.watcherConfigs && typeof input.watcherConfigs === 'object' && !Array.isArray(input.watcherConfigs)) {
    for (const [k, v] of Object.entries(input.watcherConfigs).sort(([a], [b]) => a.localeCompare(b))) {
      watcherConfigs[assertAbs(k, 'watcherConfig root')] = assertAbs(v, 'watcherConfig file');
    }
  }
  const normalized = {
    schema: UPDATE_REQUEST_SCHEMA,
    tag,
    version: tag.slice(1),
    commit,
    repo: optAbs(input.repo, 'repo'),
    source,
    root: realRoot,
    productsRoot: input.productsRoot ? realOrResolved(assertAbs(input.productsRoot, 'productsRoot')) : path.dirname(realRoot),
    config: optAbs(input.config, 'config'),
    issue,
    shipCertificate: optAbs(input.shipCertificate, 'shipCertificate'),
    profiles: Array.isArray(input.profiles) ? [...new Set(input.profiles.map(p => assertAbs(p, 'profile')))].sort() : [],
    removePlaces: Array.isArray(input.removePlaces) ? [...new Set(input.removePlaces.map(p => assertAbs(p, 'removePlace')))].sort() : [],
    watcherConfigs,
    codexHome: optAbs(input.codexHome, 'codexHome'),
    antigravity: Boolean(input.antigravity),
    codexIncompatibleWithPrior: Boolean(input.codexIncompatibleWithPrior),
    breaking: Boolean(input.breaking),
    wave: Boolean(input.wave),
    ...(input.ownCopy ? { ownCopy: true } : {}),
  };
  // Every delivery brings a new copy, so its path does not tell one request from another.
  // The Mono folder may move while a request waits, so the key is taken over the names it had before.
  return { ...normalized, key: sha(canonical(formerNames(input.ownCopy ? { ...normalized, repo: null } : normalized))) };
}

function isPublisherLive(publisher, { isLockTreeDead = lockTreeDead, bootUuid = currentBootUuid() } = {}) {
  if (!publisher || !Number.isInteger(publisher.pid) || publisher.pid <= 0) return false;
  if (publisher.bootUuid && bootUuid && publisher.bootUuid !== bootUuid) return false;
  try { return !isLockTreeDead(publisher); } catch { return true; }
}

function launchUpdatePublisher({
  root, requestId, requestDir, label, home, env,
  nodeBin = process.execPath, updateScript = fileURLToPath(import.meta.url),
  effectiveMode, uid = process.getuid?.() ?? 0, launchctl = defaultLaunchctl, continuing = false,
}) {
  const logFile = updateLogPath(root, requestId);
  durableDirectory(requestDir);
  if (effectiveMode === 'none') return { ok: true, mode: 'none', label: null, plistPath: null, logFile, pid: null };
  const cleanEnv = buildUpdateEnv({ home, env, nodeBin });
  if (effectiveMode === 'launchd') {
    const resolvedReqDir = path.resolve(requestDir);
    if (resolvedReqDir.includes(`${path.sep}Library${path.sep}LaunchAgents`)) {
      return { ok: false, mode: 'launchd', reason: 'запрещено размещать задание обновления в ~/Library/LaunchAgents' };
    }
    try { cleanupLeftoverAgents(root, { uid, launchctl }); } catch { /* best effort */ }
    const plistPath = updatePlistPath(root, requestId);
    fs.writeFileSync(plistPath, buildUpdatePlist({ label, nodeBin, updateScript, root, requestId, workingDir: resolvedReqDir, env: cleanEnv, logFile }), { mode: 0o600 });
    syncDir(resolvedReqDir);
    const boot = launchctl(['bootstrap', `gui/${uid}`, plistPath]);
    const alreadyLoaded = continuing && /already loaded|already exists|service already/i.test(`${boot?.stdout ?? ''}\n${boot?.stderr ?? ''}`);
    if (!boot?.ok && !alreadyLoaded) {
      try { if (stat(plistPath)) fs.unlinkSync(plistPath); } catch { /* ignore */ }
      return { ok: false, mode: 'launchd', label, plistPath, logFile, reason: 'отказ регистрации фонового задания launchd: ' + (boot?.stderr || `exit ${boot?.status}`) };
    }
    const kick = launchctl(['kickstart', `gui/${uid}/${label}`]); // without `-k`
    if (!kick?.ok) {
      if (!alreadyLoaded) {
        try { launchctl(['bootout', `gui/${uid}/${label}`]); } catch { /* ignore */ }
        try { if (stat(plistPath)) fs.unlinkSync(plistPath); } catch { /* ignore */ }
      }
      return { ok: false, mode: 'launchd', label, plistPath, logFile, reason: 'отказ запуска фонового задания launchd: ' + (kick?.stderr || `exit ${kick?.status}`) };
    }
    return { ok: true, mode: 'launchd', label, plistPath, logFile, pid: null };
  }
  const logFd = fs.openSync(logFile, 'a', 0o600);
  try {
    const child = spawn(path.resolve(nodeBin), [path.resolve(updateScript), 'run', '--root', root, '--request-id', requestId], {
      detached: true, cwd: requestDir, env: cleanEnv, stdio: ['ignore', logFd, logFd],
    });
    child.on('error', () => {});
    child.unref();
    return { ok: true, mode: 'detached', label: null, plistPath: null, logFile, pid: child.pid ?? null };
  } finally {
    try { fs.closeSync(logFd); } catch { /* ignore */ }
  }
}

export function enqueueBackgroundUpdate(input = {}, overrides = {}) {
  const home = resolvedLocation(path.resolve(input.home ?? overrides.home ?? os.homedir()));
  restoreOldNames(home);
  const env = input.env ?? overrides.env ?? process.env;
  const now = overrides.now ?? (() => new Date().toISOString());
  const isLockTreeDead = overrides.isLockTreeDead ?? lockTreeDead;
  const bootUuid = overrides.bootUuid ?? currentBootUuid();
  const effectiveMode = overrides.launchMode ?? (input.detached ? 'detached' : ((overrides.platform ?? process.platform) === 'darwin' ? 'launchd' : 'detached'));

  // Only a checkout that the sending machine made for this very call in `release-copies` belongs to the request.
  const ownCopy = Boolean(input.repo) && env[OWN_COPY_ENV] === input.repo && resolvedLocation(path.dirname(input.repo)) === releaseCopiesDir(home);
  // The background run has a clean environment, so the request keeps the Codex home chosen here.
  const envCodexHome = env.CODEX_HOME ? resolvedLocation(path.resolve(env.CODEX_HOME)) : null;
  const codexHome = input.codexHome ?? (envCodexHome === resolvedLocation(path.join(home, '.codex')) ? null : envCodexHome);
  const normalized = normalizeUpdateRequest({ ...input, codexHome, ownCopy }, { home });
  assertOldVersionAgents({
    version: normalized.version, root: normalized.root, home, env, removePlaces: normalized.removePlaces,
  });
  const root = normalized.root;
  const copyOf = id => readRegularJson(updateRequestPath(root, id))?.repo;
  durableDirectory(path.join(updatesRootDir(root), 'requests'));
  const indexFile = updateIndexPath(root);
  const reply = (reqId, seq, st, extra) => ({
    requestId: reqId, sequence: seq, tag: normalized.tag, version: normalized.version, state: st.state,
    label: st.label ?? updateLabelFor(root, reqId), statusFile: updateStatusPath(root, reqId), logFile: updateLogPath(root, reqId), ...extra,
  });

  // Allocate sequence and persist request/status/index under the same short exclusive lock as #728
  // so concurrent enqueues never get duplicate sequence numbers. Keep publisher launch outside the lock.
  const locked = withPointerLock(updatesRootDir(root), () => {
    const index = readRegularJson(indexFile) ?? { schema: 1, lastSequence: 0, byKey: {} };
    index.byKey ??= {};
    const existing = index.byKey[normalized.key] ? readRegularJson(updateStatusPath(root, index.byKey[normalized.key])) : null;
    const active = readRegularJson(updateActivePath(root));

    if (existing && existing.key === normalized.key) {
      const isStale = Number.isInteger(active?.sequence) && Number.isInteger(existing.sequence) && active.sequence > existing.sequence;
      const unfinishedHost = !isStale && existing.state === 'failed' && existing.deferredHost;
      const canContinue = !isStale && (!ownCopy || stat(copyOf(existing.requestId) ?? '')); // its copy may have been deleted by hand
      if (canContinue && (unfinishedHost || ['queued', 'preparing', 'waiting'].includes(existing.state))) {
        if (!unfinishedHost && isPublisherLive(existing.publisher, { isLockTreeDead, bootUuid })) {
          return {
            early: reply(existing.requestId, existing.sequence, existing, {
              code: 0, started: false, continued: true, deduplicated: true, alreadyActive: false, status: existing,
            }),
          };
        }
        const reqId = existing.requestId;
        const seq = existing.sequence;
        const st = writePrivateJson(updateStatusPath(root, reqId), {
          ...existing,
          state: 'queued',
          launchMode: effectiveMode,
          plistPath: effectiveMode === 'launchd' ? updatePlistPath(root, reqId) : null,
          launchError: null,
          reason: null,
          updatedAt: now(),
        });
        return { action: 'continue-existing', requestId: reqId, sequence: seq, status: st };
      }
      if (existing.state === 'active' && active?.requestId === existing.requestId) {
        return {
          early: reply(existing.requestId, existing.sequence, existing, {
            code: 0, started: false, continued: true, deduplicated: true, alreadyActive: true, status: existing,
          }),
        };
      }
    }
    const seq = (Number.isInteger(index.lastSequence) ? index.lastSequence : 0) + 1;
    const reqId = `upd-${seq}-${crypto.randomBytes(4).toString('hex')}`;
    const createdAt = now();
    durableDirectory(updateRequestDir(root, reqId));
    writePrivateJson(updateRequestPath(root, reqId), { ...normalized, requestId: reqId, sequence: seq, createdAt });
    // Persist launchMode & label BEFORE launch so parent never overwrites publisher's status after kickstart.
    const st = writePrivateJson(updateStatusPath(root, reqId), {
      schema: UPDATE_REQUEST_SCHEMA, requestId: reqId, key: normalized.key, sequence: seq,
      tag: normalized.tag, version: normalized.version, commit: normalized.commit,
      state: 'queued', outcome: null, operationId: null, publisher: null, launchMode: effectiveMode,
      label: updateLabelFor(root, reqId),
      plistPath: effectiveMode === 'launchd' ? updatePlistPath(root, reqId) : null,
      codexDeferred: null, codexStatus: null, codexDeferredReason: null, codexActualVersion: null, codexCacheIntact: null,
      hosts: null, releaseStore: null, reason: null, launchError: null, createdAt, startedAt: null, finishedAt: null, updatedAt: createdAt,
    });
    if (typeof overrides.onBeforeIndexWrite === 'function') {
      overrides.onBeforeIndexWrite({ requestId: reqId, sequence: seq, indexFile });
    }
    writePrivateJson(indexFile, { ...index, lastSequence: seq, byKey: { ...index.byKey, [normalized.key]: reqId }, updatedAt: createdAt });
    return { action: 'created', requestId: reqId, sequence: seq, status: st };
  }, overrides.lockOptions);

  // A repeated delivery joins the existing request, which keeps its own copy: the one just made is not needed.
  const requestCopy = ownCopy ? copyOf((locked.early ?? locked).requestId) : null;
  if (ownCopy && requestCopy !== normalized.repo) removeCopy(normalized.repo, updateLogPath(root, (locked.early ?? locked).requestId));
  if (locked.early) return locked.early;
  const { action, requestId, sequence, status } = locked;

  const label = status.label ?? updateLabelFor(root, requestId);
  const launched = launchUpdatePublisher({
    root, requestId, requestDir: updateRequestDir(root, requestId), label, home, env,
    nodeBin: overrides.nodeBin ?? process.execPath, updateScript: overrides.updateScript ?? (ownCopy ? path.join(requestCopy, 'scripts/pack-update.mjs') : fileURLToPath(import.meta.url)),
    effectiveMode, uid: overrides.uid ?? process.getuid?.() ?? 0, launchctl: overrides.launchctl ?? defaultLaunchctl,
    continuing: action === 'continue-existing',
  });
  if (!launched.ok) {
    const latest = readRegularJson(updateStatusPath(root, requestId));
    if (!latest || latest.state === 'queued') writePrivateJson(updateStatusPath(root, requestId), { ...(latest ?? status), launchError: launched.reason, updatedAt: now() });
    return reply(requestId, sequence, status, { code: 1, started: false, queued: true, continued: action === 'continue-existing', deduplicated: action === 'continue-existing', launchMode: launched.mode, label: launched.label ?? label, reason: launched.reason });
  }
  return reply(requestId, sequence, status, { code: 0, started: true, continued: action === 'continue-existing', deduplicated: action === 'continue-existing', alreadyActive: false, launchMode: launched.mode, label: launched.label ?? label, plistPath: launched.plistPath ?? null, pid: launched.pid ?? null });
}

const antigravitySummary = (agy, expectedVersion) => ({
  place: agy.place ?? null, status: agy.outcome ?? null, version: agy.actual ?? null,
  expected: agy.expected ?? expectedVersion, verified: Boolean(agy.verified), reason: agy.reason ?? null,
});
const antigravityDone = agy => !agy || agy.status === 'skipped' || (agy.status === 'installed' && agy.verified);
const antigravityFailure = agy => `Antigravity не обновлён${antigravityStays(agy)}: ${agy.reason ?? agy.status}; остальное обновлено, та же команда повторит этот шаг`;
const heldReason = agy => `Antigravity занят живой работой${antigravityStays(agy)}; обновится сам, когда она закончится`;
const antigravityStays = agy => (agy?.version ? `, остаётся на ${agy.version}` : '');

function buildHostsSummary(installResult, { codexHome, beforeCodex, expectedVersion }) {
  const places = Array.isArray(installResult?.places) ? installResult.places : [];
  const claude = places.filter(p => p.kind === 'claude').map(p => ({
    place: p.place, version: p.actual ?? null, expected: p.expected ?? expectedVersion, verified: Boolean(p.verified), folders: p.folders ?? [],
  }));
  const codexPlace = places.find(p => p.kind === 'codex');
  let codex = null;
  if (installResult?.codexDeferred === true) {
    const after = inspectCodexLocalState(codexHome);
    const cacheIntact = beforeCodex.cachePaths.length > 0 ? beforeCodex.cachePaths.every(dir => stat(dir)?.isDirectory()) : after.cacheIntact;
    codex = {
      place: after.place, status: installResult.codexStatus ?? 'deferred',
      version: installResult.codexActualVersion ?? after.activeVersion, expected: expectedVersion,
      cacheIntact, reason: installResult.codexDeferredReason ?? 'Codex отложен',
    };
  } else if (codexPlace) {
    const cacheIntact = beforeCodex.cachePaths.length > 0 ? beforeCodex.cachePaths.every(dir => stat(dir)?.isDirectory()) : true;
    codex = {
      place: codexPlace.place, status: installResult.codexStatus ?? (codexPlace.verified ? 'updated' : 'stopped'),
      version: codexPlace.actual ?? null, expected: codexPlace.expected ?? expectedVersion,
      verified: Boolean(codexPlace.verified),
      ...(codexPlace.mode ? { mode: codexPlace.mode } : {}),
      ...(codexPlace.entryDir ? { entryDir: codexPlace.entryDir } : {}),
      cacheIntact, reason: codexPlace.error ?? null,
    };
  }
  const antigravity = installResult?.antigravity ? antigravitySummary(installResult.antigravity, expectedVersion) : null;
  return { claude, codex, ...(antigravity ? { antigravity } : {}) };
}

export function formatUpdateSummary(status) {
  if (!status) return 'обновление не найдено';
  const ver = status.version ?? status.tag ?? '?';
  if (status.state === 'active') {
    const notes = [];
    if (status.codexDeferred === true) {
      const codexVer = status.codexActualVersion ?? status.hosts?.codex?.version;
      notes.push(`Codex отложен${codexVer ? `, остаётся на ${codexVer}` : ''}`);
    } else if (status.codexDeferredReason) notes.push(status.codexDeferredReason);
    return `Mono обновлён до ${ver}${notes.length ? ` (${notes.join('; ')})` : ''}${status.monoHomeNote ? `. ${status.monoHomeNote}` : ''}`;
  }
  const reason = status.reason ?? status.launchError;
  if (status.state === 'rolled-back') return `Обновление Mono до ${ver} откатилось${reason ? `: ${reason}` : ''}`;
  if (status.state === 'interrupted') return `Обновление Mono до ${ver} прервано${reason ? `: ${reason}` : ''}`;
  return `Обновление Mono до ${ver}: ${status.state}${reason ? ` (${reason})` : ''}`;
}

function cleanupRequestLaunchd(realRoot, { requestId, label, plistPath = null, launchMode, uid, launchctl, maxBootoutAttempts }) {
  const expectedPlist = currentName(path.resolve(updatePlistPath(realRoot, requestId)));
  const recordedPlist = plistPath ? currentName(path.resolve(plistPath)) : expectedPlist;
  if (recordedPlist !== expectedPlist || recordedPlist.includes(`${path.sep}Library${path.sep}LaunchAgents`)) return;
  if (launchMode === 'launchd' || stat(expectedPlist)) {
    try { if (stat(expectedPlist)) fs.unlinkSync(expectedPlist); } catch { /* ignore */ }
    try {
      bootoutLaunchdLabel(realRoot, {
        label, opId: requestId, uid, launchctl, maxAttempts: maxBootoutAttempts,
      });
    } catch { /* best effort */ }
  }
}

const removeCopy = (copy, logFile) => {
  try { fs.rmSync(copy, { recursive: true, force: true }); }
  catch (error) { appendLog(logFile, `release copy left in place: ${error.message}`); }
};

// Pick the newest queued/waiting update request strictly newer than both finishedRequest and active.json,
// marking any strictly older pending requests `superseded` so newer versions are never silently lost.
function popNewestPendingUpdate(realRoot, finishedRequest, { now, uid, launchctl, maxBootoutAttempts, lockOptions }) {
  const reqsDir = path.join(updatesRootDir(realRoot), 'requests');
  if (!stat(reqsDir)?.isDirectory()) return null;
  const finishedId = finishedRequest?.requestId ?? null;
  const finishedSeq = Number.isInteger(finishedRequest?.sequence) ? finishedRequest.sequence : 0;
  const { nextId, toCleanup } = withPointerLock(updatesRootDir(realRoot), () => {
    const activeRec = readRegularJson(updateActivePath(realRoot));
    const activeSeq = Number.isInteger(activeRec?.sequence) ? activeRec.sequence : 0;
    const pending = [];
    for (const entry of fs.readdirSync(reqsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === finishedId) continue;
      const stFile = path.join(reqsDir, entry.name, 'status.json');
      const st = readRegularJson(stFile);
      if (!st || !['waiting', 'queued'].includes(st.state) || !Number.isInteger(st.sequence)) continue;
      if (st.deferredHost && isPublisherLive(st.publisher)) continue; // still retrying its busy host, checks for replacement itself
      pending.push({ requestId: entry.name, statusFile: stFile, status: st });
    }
    if (!pending.length) return { nextId: null, toCleanup: [] };
    pending.sort((a, b) => a.status.sequence - b.status.sequence);
    const newest = pending.at(-1);
    const minSeq = Math.max(activeSeq, finishedSeq);
    // A request whose waiting process died is already active and only has a busy host left to update.
    const isFresh = ({ status: st }) => st.sequence > minSeq || (Boolean(st.deferredHost) && st.sequence === minSeq);
    const supersededCleanup = [];
    for (const item of pending) {
      const isSuperseded = item !== newest || !isFresh(item);
      if (!isSuperseded) continue;
      const ts = now();
      const supersededBy = item !== newest ? newest.requestId : (finishedId ?? activeRec?.requestId ?? 'active');
      const supersededSeq = item !== newest ? newest.status.sequence : minSeq;
      writePrivateJson(item.statusFile, {
        ...item.status,
        state: 'superseded',
        reason: `устарел: замещён более новым запросом ${supersededBy} (seq ${supersededSeq})`,
        finishedAt: ts,
        updatedAt: ts,
      });
      supersededCleanup.push({
        requestId: item.requestId,
        label: item.status.label ?? updateLabelFor(realRoot, item.requestId),
        plistPath: item.status.plistPath ?? null,
        launchMode: item.status.launchMode,
      });
    }
    return { nextId: isFresh(newest) ? newest.requestId : null, toCleanup: supersededCleanup };
  }, lockOptions);

  for (const item of toCleanup) {
    cleanupRequestLaunchd(realRoot, { ...item, uid, launchctl, maxBootoutAttempts });
  }
  return nextId;
}

// Drain queued/waiting update requests after ANY install finishes (direct pack-install or background publisher).
export async function drainPendingBackgroundUpdates(root, {
  home = os.homedir(),
  env = process.env,
  finishedRequest = null,
  logFile = null,
  ...overrides
} = {}) {
  const realRoot = realOrResolved(root);
  const reqsDir = path.join(updatesRootDir(realRoot), 'requests');
  if (!stat(reqsDir)?.isDirectory()) return [];
  const now = overrides.now ?? (() => new Date().toISOString());
  const launchdOpts = {
    uid: overrides.uid ?? process.getuid?.() ?? 0,
    launchctl: overrides.launchctl ?? defaultLaunchctl,
    maxBootoutAttempts: overrides.maxBootoutAttempts ?? AGENT_MAX_BOOTOUT_ATTEMPTS,
    lockOptions: overrides.lockOptions,
  };
  const drainedRequests = [];
  let prevReq = finishedRequest;
  for (;;) {
    const nextId = popNewestPendingUpdate(realRoot, prevReq, { now, ...launchdOpts });
    if (!nextId) break;
    if (logFile) appendLog(logFile, `draining queued update request ${nextId}`);
    const nextRes = await runBackgroundUpdate({ root: realRoot, requestId: nextId, home, env }, { ...overrides, _draining: true });
    drainedRequests.push({ requestId: nextId, state: nextRes.state, code: nextRes.code, ...(nextRes.reason ? { reason: nextRes.reason } : {}) });
    const nextReq = readRegularJson(updateRequestPath(realRoot, nextId));
    if (!nextReq || nextRes.alreadyRunning) break;
    prevReq = nextReq;
  }
  return drainedRequests;
}

function isOpenOpConflictResult(res) {
  return Boolean(
    res && (
      res.errorCode === 'EOPOPEN' ||
      (res.openOperationId && res.outcome === 'stopped') ||
      (res.outcome === 'stopped' && /уже открыта операция/u.test(res.reason ?? ''))
    ),
  );
}

function isOpenOpConflictError(error) {
  return Boolean(error && (error.code === 'EOPOPEN' || /уже открыта операция/u.test(error.message ?? '')));
}

// Everything except a busy Antigravity is installed. Wait for its live work to end and update only it,
// unless a newer request, another version or a rollback has replaced this one meanwhile.
async function finishHeldAntigravity({ realRoot, request, installInput, home, statusFile, logFile, now }, overrides) {
  const save = patch => writePrivateJson(statusFile, { ...readRegularJson(statusFile), ...patch, updatedAt: now() });
  const superseded = () => {
    const current = readRegularJson(statusFile);
    if (current?.state === 'superseded') return current;
    const active = readRegularJson(updateActivePath(realRoot));
    const store = current?.releaseStore;
    if (!(active?.sequence > request.sequence) &&
        (!store || readCurrentRelease(store.releasesRoot, { verify: false })?.commit === store.commit)) return null;
    return save({ state: 'superseded', deferredHost: null, reason: 'устарел: уже выбрана другая версия Mono', finishedAt: now() });
  };
  const hostOverrides = overrides.installOverrides ?? {};
  for (;;) {
    const replaced = superseded();
    if (replaced) return replaced;
    if (!antigravityBusy(home, hostOverrides)) {
      const { releaseStore } = readRegularJson(statusFile);
      const agy = await installAntigravity({ ...installInput, releaseStore, disableReleaseStore: !releaseStore, onlyIfSelected: true }, hostOverrides);
      const replacedMeanwhile = superseded();
      if (replacedMeanwhile) return replacedMeanwhile;
      if (agy.outcome !== 'waiting') {
        const antigravity = antigravitySummary(agy, request.version);
        const ok = antigravityDone(antigravity);
        const done = save({
          ...(ok ? { state: 'active', outcome: 'installed', deferredHost: null, reason: null }
            : { state: 'failed', outcome: 'stopped', reason: antigravityFailure(antigravity) }),
          finishedAt: now(), hosts: { ...readRegularJson(statusFile).hosts, antigravity },
        });
        writePrivateJson(updateActivePath(realRoot), { ...readRegularJson(updateActivePath(realRoot)), state: done.state, hosts: done.hosts, updatedAt: now() });
        appendLog(logFile, `${done.state}: ${formatUpdateSummary(done)}`);
        return done;
      }
    }
    await new Promise(resolve => setTimeout(resolve, overrides.hostRetryMs ?? HOST_RETRY_MS));
  }
}

export async function runBackgroundUpdate({ root, requestId, home = os.homedir(), env = process.env }, overrides = {}) {
  restoreOldNames(home);
  const realRoot = realOrResolved(root);
  const statusFile = updateStatusPath(realRoot, requestId);
  const logFile = updateLogPath(realRoot, requestId);
  const request = readRegularJson(updateRequestPath(realRoot, requestId));
  if (!request || request.schema !== UPDATE_REQUEST_SCHEMA || request.requestId !== requestId) {
    return { code: 1, ok: false, state: 'failed', reason: 'запрос обновления не найден или повреждён: ' + requestId };
  }
  const now = overrides.now ?? (() => new Date().toISOString());
  const clock = readMonotonicClock({ readClock: overrides.readClock });
  const bootUuid = overrides.bootUuid ?? (clock.ok ? clock.reading.bootUuid : currentBootUuid());
  let status = readRegularJson(statusFile) ?? {
    schema: UPDATE_REQUEST_SCHEMA, requestId, key: request.key, sequence: request.sequence,
    tag: request.tag, version: request.version, commit: request.commit, state: 'queued', createdAt: request.createdAt,
  };
  let shouldBootout = false;
  let shouldDrainPending = false;
  const label = status.label ?? updateLabelFor(realRoot, requestId);
  const launchdOpts = {
    uid: overrides.uid ?? process.getuid?.() ?? 0,
    launchctl: overrides.launchctl ?? defaultLaunchctl,
    maxBootoutAttempts: overrides.maxBootoutAttempts ?? AGENT_MAX_BOOTOUT_ATTEMPTS,
  };

  // Dekker wait-and-recheck: write `waiting` (never `failed`, never bootout), then re-read operation.json.
  // If the competing operation is still live, return waiting so its completion (or launchd) drains us;
  // if it already closed/died before our write, caller retries immediately so nothing is stranded.
  const enterWaitingAndRecheck = (openOpId, reasonText) => {
    status = writePrivateJson(statusFile, {
      ...status,
      state: 'waiting',
      operationId: openOpId ?? status.operationId ?? null,
      reason: reasonText,
      finishedAt: null,
      updatedAt: now(),
    });
    appendLog(logFile, `waiting: ${status.reason}`);
    let recheckOp = null;
    try { recheckOp = readOperation(realRoot); } catch { recheckOp = null; }
    const stillLive = Boolean(
      recheckOp?.open === true &&
      !isOperationProcessDead(recheckOp, { isPidAlive: overrides.isPidAlive, currentBootUuid: bootUuid }),
    );
    if (stillLive) {
      shouldBootout = false;
      shouldDrainPending = false;
      return {
        waiting: true,
        result: {
          code: 0, ok: true, alreadyRunning: true, openOperationId: recheckOp.id,
          requestId, state: 'waiting', reason: status.reason, status, summary: formatUpdateSummary(status),
        },
      };
    }
    return { waiting: false, recheckOp };
  };

  let primaryResult;
  let holdHost = null;
  try {
    try {
      if (status.state === 'active' || status.state === 'superseded') {
        shouldBootout = true;
        return { code: 0, ok: true, requestId, state: status.state, status, summary: formatUpdateSummary(status) };
      }
      if (status.deferredHost && status.publisher?.pid !== process.pid && isPublisherLive(status.publisher, { bootUuid })) {
        return { code: 0, ok: false, alreadyRunning: true, requestId, state: 'waiting', reason: status.reason, status, summary: formatUpdateSummary(status) };
      }
      const currentActive = readRegularJson(updateActivePath(realRoot));
      if (currentActive && Number.isInteger(currentActive.sequence) && currentActive.sequence > request.sequence) {
        status = writePrivateJson(statusFile, {
          ...status, state: 'superseded',
          reason: `устарел: уже активен более новый запрос ${currentActive.requestId} (seq ${currentActive.sequence})`,
          finishedAt: now(), updatedAt: now(),
        });
        shouldBootout = true;
        return { code: 0, ok: true, superseded: true, requestId, state: 'superseded', status };
      }

      const resolvedHome = resolvedLocation(path.resolve(home));
      const codexHome = request.codexHome ?? path.resolve(env.CODEX_HOME || path.join(resolvedHome, '.codex'));
      const beforeCodex = inspectCodexLocalState(codexHome);
      const installEnv = { ...env };
      if (request.codexHome) installEnv.CODEX_HOME = request.codexHome;

      // Set skipCollection: true so open sessions never block the next update with EOPOPEN.
      const installOverrides = overrides.installOverrides ?? {};
      const extra = overrides.installInputExtra ?? {};
      const installInput = {
        root: request.root, productsRoot: request.productsRoot, tag: request.tag,
        ...(request.commit ? { commit: request.commit } : {}),
        ...(request.repo ? { repo: request.repo } : {}),
        ...(request.source ? { source: request.source } : {}),
        ...(request.config ? { config: request.config } : {}),
        ...(request.issue ? { issue: request.issue } : {}),
        ...(request.shipCertificate ? { shipCertificate: request.shipCertificate } : {}),
        profiles: request.profiles, removePlaces: request.removePlaces, watcherConfigs: request.watcherConfigs,
        antigravity: request.antigravity,
        codexIncompatibleWithPrior: request.codexIncompatibleWithPrior, breaking: request.breaking, wave: request.wave,
        home: resolvedHome, env: installEnv, skipCollection: true, _fromPackUpdate: true,
        ...extra,
      };
      const publisher = { pid: process.pid, procStart: processStart(process.pid), procStartEpoch: processStartEpoch(process.pid), processGroup: processGroupOf(process.pid), bootUuid, mode: status.launchMode ?? 'inline', label };
      const resultOf = state => ({ code: state === 'failed' ? 1 : state === 'waiting' ? 2 : 0, ok: state !== 'failed' && state !== 'waiting' });
      const waitForAntigravity = async () => {
        if (overrides.waitForHosts === false) {
          // A direct installer drained this request: hand the wait to the request's own background job.
          status = writePrivateJson(statusFile, { ...status, publisher: null, updatedAt: now() });
          const launched = launchUpdatePublisher({
            root: realRoot, requestId, requestDir: updateRequestDir(realRoot, requestId), label, home, env,
            effectiveMode: status.launchMode ?? 'none', uid: launchdOpts.uid, launchctl: launchdOpts.launchctl, continuing: true,
          });
          if (!launched.ok) {
            status = writePrivateJson(statusFile, {
              ...status, state: 'failed', outcome: 'stopped', launchError: launched.reason,
              reason: antigravityFailure({ ...status.hosts?.antigravity, reason: launched.reason }), finishedAt: now(), updatedAt: now(),
            });
            appendLog(logFile, `failed: ${status.reason}`);
          }
        } else {
          status = await finishHeldAntigravity({ realRoot, request, installInput, home: resolvedHome, statusFile, logFile, now }, overrides);
        }
        shouldBootout = status.state !== 'waiting';
        return { ...resultOf(status.state), requestId, state: status.state, reason: status.reason, status, summary: formatUpdateSummary(status) };
      };
      if (status.deferredHost) {
        status = writePrivateJson(statusFile, { ...status, state: 'waiting', reason: heldReason(status.hosts?.antigravity), publisher, updatedAt: now() });
        return await waitForAntigravity();
      }

      let installResult = null;
      const maxOpRetries = 4;
      for (let attempt = 0; attempt < maxOpRetries; attempt++) {
        // Never close someone else's still-running operation (including between readyAt and writing progress.outcome).
        let priorOp = null;
        try { priorOp = readOperation(realRoot); } catch { priorOp = null; }
        if (priorOp?.open === true) {
          const priorDead = isOperationProcessDead(priorOp, { isPidAlive: overrides.isPidAlive, currentBootUuid: bootUuid });
          if (!priorDead) {
            const waitOutcome = enterWaitingAndRecheck(priorOp.id, `ожидает завершения операции обновления ${priorOp.id}`);
            if (waitOutcome.waiting) return waitOutcome.result;
            priorOp = waitOutcome.recheckOp;
          }
          if (priorOp?.open === true && priorOp.phase === 'collecting' && priorOp.readyAt && !priorOp.collected) {
            const tagProg = priorOp.tag ? readRegularJson(path.join(realRoot, 'landing/install', `${priorOp.tag}.progress.json`)) : null;
            if (!tagProg || tagProg.outcome) {
              try {
                closeOperation(realRoot, priorOp.id, { outcome: priorOp.outcome ?? 'installed', exitKind: 'handedOver', collected: true, removeActiveFile: true });
              } catch { /* ignore */ }
            }
          }
        }

        status = writePrivateJson(statusFile, {
          ...status, state: 'preparing',
          publisher,
          startedAt: status.startedAt ?? now(), updatedAt: now(),
        });
        appendLog(logFile, `preparing ${request.tag} (seq=${request.sequence})`);

        let attemptRes = null;
        let openConflict = null;
        try {
          attemptRes = await (overrides.installPack ?? installPack)(installInput, installOverrides);
          if (isOpenOpConflictResult(attemptRes)) {
            openConflict = { openOperationId: attemptRes.openOperationId ?? null, reason: attemptRes.reason ?? 'уже открыта операция обновления' };
          }
        } catch (err) {
          if (isOpenOpConflictError(err)) {
            openConflict = { openOperationId: err.operationId ?? null, reason: err.message };
          } else {
            throw err;
          }
        }

        if (openConflict) {
          const waitOutcome = enterWaitingAndRecheck(openConflict.openOperationId, `ожидает завершения операции обновления${openConflict.openOperationId ? ' ' + openConflict.openOperationId : ''}`);
          if (waitOutcome.waiting || attempt === maxOpRetries - 1) {
            shouldBootout = false;
            shouldDrainPending = false;
            return waitOutcome.waiting ? waitOutcome.result : {
              code: 0, ok: true, alreadyRunning: true, openOperationId: openConflict.openOperationId,
              requestId, state: 'waiting', reason: status.reason, status, summary: formatUpdateSummary(status),
            };
          }
          continue;
        }

        installResult = attemptRes;
        break;
      }

      const hosts = buildHostsSummary(installResult, { codexHome, beforeCodex, expectedVersion: request.version });
      const opId = installResult?.operationId ?? status.operationId ?? null;
      const verifiedCommit = installResult?.sha ?? request.commit ?? null;
      const releaseStore = installResult?.releaseStore ?? null;

      const installedMatchesRequest = installResult?.outcome === 'installed' && (() => {
        if (installResult.tag && installResult.tag !== request.tag) return false;
        if (installResult.version && installResult.version !== request.version) return false;
        if (request.commit && installResult.sha && installResult.sha.toLowerCase() !== String(request.commit).toLowerCase()) return false;
        const verifiedPlaces = Array.isArray(installResult.places) ? installResult.places : [];
        if (verifiedPlaces.some(p => p.kind !== 'codex' && p.actual && p.actual !== request.version)) return false;
        if (installResult.workbench?.version && installResult.workbench.version !== request.version) return false;
        if (releaseStore?.version && releaseStore.version !== request.version) return false;
        return true;
      })();

      if (installedMatchesRequest) {
        const opRecord = opId ? readOperationById(realRoot, opId) : null;
        if (opRecord?.open === true && opRecord.readyAt) {
          try { closeOperation(realRoot, opId, { outcome: 'installed', exitKind: 'handedOver', collected: true, removeActiveFile: true }); } catch { /* ignore */ }
        }
        const doneAt = now();
        const held = hosts.antigravity?.status === 'waiting';
        const state = held ? 'waiting' : antigravityDone(hosts.antigravity) ? 'active' : 'failed';
        status = writePrivateJson(statusFile, {
          ...status, state, deferredHost: state === 'active' ? null : 'antigravity', outcome: { active: 'installed', waiting: 'waiting', failed: 'stopped' }[state], commit: verifiedCommit, operationId: opId,
          codexDeferred: installResult.codexDeferred ?? null, codexStatus: installResult.codexStatus ?? null,
          codexDeferredReason: installResult.codexDeferredReason ?? null, codexActualVersion: hosts.codex?.version ?? null,
          codexCacheIntact: hosts.codex?.cacheIntact ?? null, hosts, releaseStore,
          ...(installResult.workbenchWarnings?.length ? { workbenchWarnings: installResult.workbenchWarnings } : {}),
          monoHomeNote: installResult.monoHome?.note ?? null,
          reason: held ? heldReason(hosts.antigravity) : state === 'failed' ? antigravityFailure(hosts.antigravity) : null, finishedAt: held ? null : doneAt, updatedAt: doneAt,
        });
        for (const w of installResult.workbenchWarnings ?? []) {
          appendLog(logFile, `warning [${w.product}/${w.role}]: ${w.reason}`);
        }
        const latestActive = readRegularJson(updateActivePath(realRoot));
        if (!latestActive || !Number.isInteger(latestActive.sequence) || request.sequence >= latestActive.sequence) {
          writePrivateJson(updateActivePath(realRoot), {
            schema: UPDATE_REQUEST_SCHEMA, sequence: request.sequence, requestId, key: request.key,
            tag: request.tag, version: request.version, commit: verifiedCommit, state: status.state, operationId: opId,
            codexDeferred: status.codexDeferred, codexStatus: status.codexStatus, codexActualVersion: status.codexActualVersion,
            hosts, releaseStore, updatedAt: now(),
          });
        }
        appendLog(logFile, `${status.state}: ${formatUpdateSummary(status)}`);
        shouldBootout = !held;
        shouldDrainPending = true;
        if (held) holdHost = waitForAntigravity;
        primaryResult = { ...resultOf(state), requestId, state, ...(status.reason ? { reason: status.reason } : {}), status, installResult, summary: formatUpdateSummary(status) };
      } else {
        const mismatchedVersion = installResult?.outcome === 'installed' && !installedMatchesRequest;
        const mappedState = mismatchedVersion ? 'failed' : installResult?.outcome === 'waiting' ? 'waiting' : installResult?.outcome === 'rolled-back' ? 'rolled-back' : 'failed';
        const failReason = mismatchedVersion
          ? `установлена версия ${installResult.version ?? installResult.tag ?? 'другая'}, ожидалась ${request.version}`
          : (installResult?.reason ?? `установка завершилась со статусом ${installResult?.outcome ?? 'stopped'}`);
        status = writePrivateJson(statusFile, {
          ...status, state: mappedState, outcome: mismatchedVersion ? 'stopped' : (installResult?.outcome ?? 'stopped'), operationId: opId,
          codexDeferred: installResult?.codexDeferred ?? null, codexStatus: installResult?.codexStatus ?? null,
          codexDeferredReason: installResult?.codexDeferredReason ?? null, codexActualVersion: hosts.codex?.version ?? null,
          codexCacheIntact: hosts.codex?.cacheIntact ?? null, hosts, releaseStore, holders: installResult?.holders ?? [],
          reason: failReason,
          finishedAt: mappedState === 'waiting' ? null : now(), updatedAt: now(),
        });
        appendLog(logFile, `${mappedState}: ${status.reason}`);
        shouldBootout = mappedState !== 'waiting';
        shouldDrainPending = mappedState !== 'waiting';
        primaryResult = { code: mismatchedVersion ? 1 : (installResult?.code ?? 1), ok: false, requestId, state: mappedState, reason: status.reason, status, installResult, summary: formatUpdateSummary(status) };
      }
    } catch (error) {
      status = { ...status, state: 'failed', outcome: 'stopped', reason: error.message, finishedAt: now(), updatedAt: now() };
      try { writePrivateJson(statusFile, status); } catch { /* best effort */ }
      appendLog(logFile, `failed: ${error.message}`);
      shouldBootout = true;
      shouldDrainPending = true;
      primaryResult = { code: 1, ok: false, requestId, state: 'failed', status, reason: error.message, summary: formatUpdateSummary(status) };
    }

    // Automatically drain any newer request queued/waiting while this operation ran (no owner action required)
    // BEFORE booting out our own launchd job (bootout may SIGTERM this process immediately!).
    if (shouldDrainPending && overrides._draining !== true) {
      const drainedRequests = await drainPendingBackgroundUpdates(realRoot, {
        home, env, finishedRequest: request, logFile, ...overrides,
      });
      if (drainedRequests.length) primaryResult.drainedRequests = drainedRequests;
    }
    if (holdHost) primaryResult = { ...primaryResult, ...await holdHost() };
    return primaryResult;
  } finally {
    // Last use of the copy; before bootout, which may stop this process.
    const saved = request.ownCopy ? readRegularJson(statusFile) : null;
    if (saved?.state === 'active' && saved.releaseStore) removeCopy(request.repo, logFile);
    if (shouldBootout) {
      cleanupRequestLaunchd(realRoot, { requestId, label, plistPath: status.plistPath ?? null, launchMode: status.launchMode, ...launchdOpts });
    }
  }
}

function latestRequestId(realRoot) {
  const reqsDir = path.join(updatesRootDir(realRoot), 'requests');
  let best = null;
  if (stat(reqsDir)?.isDirectory()) {
    for (const entry of fs.readdirSync(reqsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const st = readRegularJson(path.join(reqsDir, entry.name, 'status.json'));
      const seq = Number.isInteger(st?.sequence)
        ? st.sequence
        : readRegularJson(path.join(reqsDir, entry.name, 'request.json'))?.sequence;
      if (st && Number.isInteger(seq) && (!best || seq > best.seq)) best = { id: entry.name, seq };
    }
  }
  return best?.id ?? readRegularJson(updateActivePath(realRoot))?.requestId ?? null;
}

export function readBackgroundUpdateStatus(root, requestId = null, overrides = {}) {
  const realRoot = realOrResolved(root);
  const targetId = requestId ?? latestRequestId(realRoot);
  if (!targetId) return { code: 1, found: false, state: null, reason: 'активных запросов обновления не найдено' };
  const status = readRegularJson(updateStatusPath(realRoot, targetId));
  if (!status) return { code: 1, found: false, requestId: targetId, state: null, reason: 'запрос обновления не найден: ' + targetId };
  const interrupted = status.state === 'preparing' && !isPublisherLive(status.publisher, {
    isLockTreeDead: overrides.isLockTreeDead ?? lockTreeDead,
    bootUuid: overrides.bootUuid ?? currentBootUuid(),
  });
  const effectiveStatus = interrupted ? { ...status, state: 'interrupted', reason: INTERRUPTED_REASON } : status;
  const reason = effectiveStatus.reason ?? effectiveStatus.launchError ?? null;
  return {
    code: 0, found: true, requestId: effectiveStatus.requestId, state: effectiveStatus.state,
    ...(reason ? { reason } : {}), summary: formatUpdateSummary(effectiveStatus), status: effectiveStatus,
  };
}

const updateMachinesPath = (root, id) => path.join(updateRequestDir(root, id), 'machines.json');

// The release step: update this machine in the background and send the release to the user's other machines.
export async function enqueueUpdateEverywhere(input = {}, overrides = {}) {
  const local = enqueueBackgroundUpdate(input, overrides);
  const home = resolvedLocation(path.resolve(input.home ?? overrides.home ?? os.homedir()));
  const request = readRegularJson(updateRequestPath(input.root, local.requestId));
  const machines = await updateMachines(request, { home, env: input.env ?? process.env });
  if (!machines.length) return local;
  writePrivateJson(updateMachinesPath(input.root, local.requestId), machines);
  return { ...local, code: machines.every(row => row.ok) ? local.code : 1, machines };
}

// `selected` is the version this machine uses now: a request stays `active` after a rollback, the pointer does not.
export async function readUpdateStatusEverywhere(root, requestId = null, { home = os.homedir(), env = process.env, isLockTreeDead, bootUuid } = {}) {
  const realHome = resolvedLocation(path.resolve(home));
  let selected = null;
  try {
    const current = releases.readCurrentRelease(releases.defaultReleasesRoot(realHome), { verify: false });
    if (current) selected = { tag: current.tag, commit: current.commit };
  } catch { /* a damaged pointer confirms no version */ }
  const local = { ...readBackgroundUpdateStatus(root, requestId, { isLockTreeDead, bootUuid }), selected };
  const sent = local.found ? readRegularJson(updateMachinesPath(root, local.requestId)) : null;
  if (!sent) return local;
  const machines = await machineStatuses(sent, { home: realHome, env });
  const { tag } = local.status;
  const commit = local.status.commit ?? sent.find(row => row.commit)?.commit; // unknown here until this machine is installed
  const isSelected = row => Boolean(commit) && row.selected?.tag === tag && row.selected.commit === commit;
  const summaryOf = row => (row.state !== 'active' || isSelected(row) ? row.summary : `сейчас выбрана ${row.selected?.tag ?? 'неизвестная версия'}, а не ${tag}`);
  return {
    ...local, machines,
    installedEverywhere: [local, ...machines].every(row => row.state === 'active' && isSelected(row)),
    summary: [summaryOf(local), ...machines.map(row => `${row.machine ?? 'другие машины'}: ${summaryOf(row)}`)].join('; '),
  };
}

export { isChatGptOrCodexProcess, inspectCodexLocalState };

async function runPackUpdateCli() {
  let resolvedRoot = null;
  let resolvedRequestId = null;
  let shouldCleanOneShot = false;
  try {
    const [command, ...rest] = process.argv.slice(2);
    if (!command || command === '--help' || command === '-h' || rest.includes('--help') || rest.includes('-h')) {
      console.log('pack-update.mjs <enqueue|run|status> [--root STATE] [--tag v<VERSION>] [--commit SHA] [--repo DIR | --source URL_OR_DIR] [--config FILE] [--issue KEY] [--ship-certificate FILE] [--profile DIR] [--remove-place DIR] [--watcher-config ROOT=FILE] [--codex-home DIR] [--antigravity] [--detached] [--request-id ID]');
    } else {
      const options = parsePackCliArgs(rest);
      const root = options.root ? path.resolve(options.root) : defaultStateRoot(os.homedir());
      resolvedRoot = root;
      resolvedRequestId = options.requestId ?? null;
      const res = command === 'enqueue'
        ? await enqueueUpdateEverywhere({ ...options, root })
        : command === 'run'
          ? (options.requestId ? await runBackgroundUpdate({ root, requestId: options.requestId }) : (() => { throw new Error('run требует --request-id'); })())
          : command === 'status'
            ? await readUpdateStatusEverywhere(root, options.requestId ?? null)
            : (() => { throw new Error(`неизвестная команда: ${command}`); })();
      if (!resolvedRequestId && res?.requestId) resolvedRequestId = res.requestId;
      shouldCleanOneShot = command === 'run' && res?.state !== 'waiting';
      console.log(JSON.stringify(res));
      process.exitCode = res.code;
    }
  } catch (error) {
    shouldCleanOneShot = Boolean(resolvedRequestId);
    console.log(JSON.stringify({ code: 1, ok: false, state: 'failed', reason: error.message }));
    process.exitCode = 1;
  } finally {
    if (shouldCleanOneShot && resolvedRoot && resolvedRequestId) {
      try { cleanupSelfOneShotLaunchAgent({ env: process.env, root: resolvedRoot, requestId: resolvedRequestId }); } catch { /* best effort */ }
    }
  }
}

if (isMain(import.meta.url)) {
  Promise.resolve().then(() => runPackUpdateCli()).catch(error => {
    console.log(JSON.stringify({ code: 1, ok: false, state: 'failed', reason: error?.message ?? String(error) }));
    process.exitCode = 1;
  });
}

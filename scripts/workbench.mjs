// Workbench session context and non-blocking launch/completion helpers.
// MONO-1082 / MONO-1076: no synchronous PreToolUse admission, no blocking full
// journal replay, no mandatory readback ordering, and optional journal reading.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { verifyAgentModel, sessionTranscript } from './agent-launch.mjs';
import { checkWorkbenchRole, selectWorkbenchRole } from './workbench-roles.mjs';
import { home, root, probeRoot, hostKind, workbenchSession, processBudget, diagnostic, readTrustedCache, writeTrustedCache } from './workbench-host.mjs';
import { need, replay, timeline, createParentTimeline, verifyParentCheckedDirs, countDeliveryAttempts, evaluateProposedWrite } from './workbench-log.mjs';
import { qaPassFolder, readQaLaunch } from './qa-publication.mjs';
import { linearScope, uuid } from './workbench-linear.mjs';
import { verifyWorkPair } from './workbench-install.mjs';
import { agentsDir, antigravityProfile, customProfileName, NOT_INSTALLED, profileName, readyProfiles, sessionDirectory, sessionProfile } from './workbench-profiles.mjs';
import { classifySession, probesBaseDir, readProbeManifest, readPublication, readSessionProcessRecord, resolveSessionPublication, validProbeLabel } from './workbench-publication.mjs';
import { CONFIG_FILE } from './settings.mjs';
import { boundPackRoot, digest, isMain } from './runtime.mjs';

const pack = path.resolve(import.meta.dirname, '..');
const marker = 'mono-workbench ';
const validId = id => typeof id === 'string' && /^[\w-]+$/.test(id);
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
function rawBytes(file, before = Infinity) {
  const info = stat(file);
  need(info?.isFile() && fs.realpathSync(file) === file && info.mtimeMs < before,
    'нет обычного файла, подготовленного до старта сессии');
  return fs.readFileSync(file);
}
const bytes = (file, before = Infinity) => rawBytes(file, before).toString('utf8');
const json = (file, before) => JSON.parse(bytes(file, before));
const journal = file => bytes(file).split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
const emptyTimeline = () => ({ events: [], tools: new Set(), agents: new Set(), instructions: [], summaries: [], seenLinear: false });

function restoreRoleFromArchive(ctx, name, targetDir) {
  let archiveHome;
  try { archiveHome = fs.realpathSync(ctx.home ?? home); }
  catch { return null; }
  const archiveBase = path.join(archiveHome, '.mono-agent-workflow/archive/agent-files');
  const baseInfo = stat(archiveBase);
  if (!baseInfo?.isDirectory() || baseInfo.isSymbolicLink()) return null;
  if (fs.realpathSync(archiveBase) !== archiveBase) return null;

  const targetFile = path.join(targetDir, name + '.md');
  const expectedName = name + '.md';
  const collisionPrefix = name + '.';
  const owner = path.dirname(targetDir);
  const preferredSubdir = profileName(archiveHome, owner) ?? customProfileName(owner);

  let dateDirs;
  try {
    dateDirs = fs.readdirSync(archiveBase, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && /^\d{4}-\d{2}-\d{2}$/u.test(entry.name))
      .map(entry => entry.name)
      .sort()
      .reverse();
  } catch { return null; }

  for (const dateName of dateDirs) {
    const dateDir = path.join(archiveBase, dateName);
    let subdirs;
    try {
      subdirs = fs.readdirSync(dateDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
        .map(entry => entry.name);
    } catch { continue; }
    subdirs.sort((a, b) => (a === preferredSubdir ? -1 : b === preferredSubdir ? 1 : a.localeCompare(b)));

    for (const sub of subdirs) {
      const subDir = path.join(dateDir, sub);
      let entries;
      try { entries = fs.readdirSync(subDir, { withFileTypes: true }); }
      catch { continue; }
      const candidates = entries
        .filter(e => e.isFile() && !e.isSymbolicLink() &&
          (e.name === expectedName || (e.name.startsWith(collisionPrefix) && e.name.endsWith('.md'))))
        .map(e => e.name)
        .sort((a, b) => (a === expectedName ? -1 : b === expectedName ? 1 : a.localeCompare(b)));

      for (const candName of candidates) {
        const cand = path.join(subDir, candName);
        const info = stat(cand);
        if (!info?.isFile() || info.isSymbolicLink()) continue;
        let realCand;
        try { realCand = fs.realpathSync(cand); } catch { continue; }
        if (realCand !== cand) continue;
        let candBytes;
        try { candBytes = fs.readFileSync(cand); } catch { continue; }
        try { checkWorkbenchRole(ctx.bundle, name, candBytes); }
        catch { continue; }

        const dirInfo = stat(targetDir);
        if (dirInfo && (!dirInfo.isDirectory() || dirInfo.isSymbolicLink())) return null;
        if (!dirInfo) {
          try { fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 }); }
          catch { return null; }
        }
        try {
          fs.linkSync(cand, targetFile);
          try { fs.unlinkSync(cand); } catch {}
        } catch (error) {
          if (error?.code === 'EEXIST') {
            // Concurrent restore already placed the file; verify below.
          } else if (error?.code === 'EXDEV') {
            const temp = `${targetFile}.${crypto.randomUUID()}.tmp`;
            let linked = false;
            try {
              const fd = fs.openSync(temp, 'wx', 0o600);
              try {
                try {
                  fs.writeFileSync(fd, candBytes);
                  fs.fsyncSync(fd);
                } finally {
                  fs.closeSync(fd);
                }
                try {
                  fs.linkSync(temp, targetFile);
                  linked = true;
                } catch (linkErr) {
                  if (linkErr?.code !== 'EEXIST') throw linkErr;
                }
              } finally {
                try { fs.unlinkSync(temp); } catch {}
              }
            } catch {
              return null;
            }
            if (linked) { try { fs.unlinkSync(cand); } catch {} }
          } else {
            return null;
          }
        }
        try {
          const nowDate = new Date();
          fs.utimesSync(targetFile, nowDate, nowDate);
        } catch {}
        try {
          const restoredRole = checkWorkbenchRole(ctx.bundle, name, rawBytes(targetFile));
          console.error(`Workbench: восстановлено определение роли из архива ${cand} -> ${targetFile}`);
          return { role: restoredRole, file: targetFile };
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function uniqueDefinition(ctx, name) {
  const role = Object.values(ctx.bundle.roles).find(item => item.name === name);
  need(role, 'неизвестная или устаревшая роль');
  const resolveHome = ctx.home ? fs.realpathSync(ctx.home) : home;
  const dirs = [];
  for (const base of [ctx.configDir, ctx.profileDir]) {
    if (!base) continue;
    let dir;
    try { dir = agentsDir(base, { home: resolveHome, allowedOwners: ctx.allowedOwners }); }
    catch { dir = path.join(stat(base) ? fs.realpathSync(base) : base, 'agents'); }
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  for (const dir of dirs) {
    const file = path.join(dir, name + '.md');
    if (stat(file)?.isFile()) {
      try {
        return { role: checkWorkbenchRole(ctx.bundle, name, rawBytes(file)), file };
      } catch (error) {
        if (ctx.bound) return { role, file };
        throw error;
      }
    }
  }
  for (const dir of dirs) {
    const restored = restoreRoleFromArchive(ctx, name, dir);
    if (restored) return restored;
  }
  return { role, file: '' };
}

const JOURNAL_CACHE_VERSION = 2;
const JOURNAL_CHUNK_BYTES = 1024 * 1024;
const JOURNAL_MAX_CACHE_FILES = 32;
const parentJournalMemory = new Map();

function feedChunkLines(buf, state) {
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    const end = nl === -1 ? buf.length : nl;
    const line = buf.toString('utf8', pos, end);
    if (line.trim()) {
      try { state.feed(JSON.parse(line)); } catch { /* ignore partial trailing JSON */ }
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
}

function hashPrefix(fd, offset) {
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(Math.min(JOURNAL_CHUNK_BYTES, Math.max(offset, 1)));
  let pos = 0;
  while (pos < offset) {
    const want = Math.min(buf.length, offset - pos);
    const n = fs.readSync(fd, buf, 0, want, pos);
    if (n <= 0) return null;
    hash.update(buf.subarray(0, n));
    pos += n;
  }
  return hash;
}

function readTail(fd, startPos, expectedSize) {
  const parts = [];
  let pos = startPos;
  const chunkSize = Math.min(JOURNAL_CHUNK_BYTES, Math.max(expectedSize - startPos, 65536));
  for (;;) {
    const buf = Buffer.allocUnsafe(chunkSize);
    const n = fs.readSync(fd, buf, 0, buf.length, pos);
    if (n <= 0) break;
    parts.push(n === buf.length ? buf : buf.subarray(0, n));
    pos += n;
  }
  return parts.length === 0 ? Buffer.alloc(0) : parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

function validJournalRecord(record, file, session, cwd, fdStat) {
  return !!record && typeof record === 'object' &&
    record.version === JOURNAL_CACHE_VERSION &&
    record.file === file && record.session === session && record.cwd === cwd &&
    record.dev === fdStat.dev && record.ino === fdStat.ino &&
    Number.isSafeInteger(record.offset) && record.offset > 0 && record.offset <= fdStat.size &&
    typeof record.prefixHash === 'string' && /^[0-9a-f]{64}$/.test(record.prefixHash);
}

function normalizeStart(started, expectedStart) {
  if (Number.isFinite(started)) return started;
  if (Number.isFinite(expectedStart)) return expectedStart;
  return Date.now();
}

export function readSessionTimeline(file, session, cwd, expectedStart) {
  const info = file ? stat(file) : null;
  if (!info?.isFile()) {
    return { started: normalizeStart(NaN, expectedStart), main: emptyTimeline() };
  }
  const canonical = fs.realpathSync(file);
  const cacheName = 'journal-' + digest(canonical) + '.json';
  const fd = fs.openSync(canonical, 'r');
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) return { started: normalizeStart(NaN, expectedStart), main: emptyTimeline() };

    const mem = parentJournalMemory.get(canonical);
    const candidate = validJournalRecord(mem, canonical, session, cwd, fdStat)
      ? { record: mem, fromMemory: true }
      : { record: readTrustedCache(cacheName), fromMemory: false };

    if (validJournalRecord(candidate.record, canonical, session, cwd, fdStat)) {
      const cp = candidate.record;
      const hash = hashPrefix(fd, cp.offset);
      if (hash && hash.copy().digest('hex') === cp.prefixHash) {
        const tail = readTail(fd, cp.offset, fdStat.size);
        if (tail.length === 0) {
          if (candidate.fromMemory && cp.main && verifyParentCheckedDirs(cwd, cp.state.checkedDirs)) {
            return { started: normalizeStart(cp.started, expectedStart), main: cp.main };
          }
          const restored = createParentTimeline(session, cwd, cp.state);
          if (restored) {
            const res = restored.finish();
            const started = normalizeStart(res.started, expectedStart);
            parentJournalMemory.set(canonical, { ...cp, started, main: res.main });
            return { started, main: res.main };
          }
        } else {
          const restored = createParentTimeline(session, cwd, cp.state);
          if (restored) {
            const lastNl = tail.lastIndexOf(0x0a);
            let commitOffset = cp.offset;
            let commitHash = cp.prefixHash;
            let preTrailingSnap = null;
            if (lastNl >= 0) {
              const committed = tail.subarray(0, lastNl + 1);
              feedChunkLines(committed, restored);
              if (restored.canCheckpoint()) {
                commitOffset = cp.offset + lastNl + 1;
                hash.update(committed);
                commitHash = hash.digest('hex');
                if (lastNl + 1 < tail.length) preTrailingSnap = restored.snapshot();
              }
            }
            if (lastNl + 1 < tail.length) feedChunkLines(tail.subarray(lastNl + 1), restored);
            const res = restored.finish();
            const started = normalizeStart(res.started, expectedStart);
            if (commitOffset > cp.offset) {
              const snap = lastNl + 1 < tail.length
                ? preTrailingSnap
                : (restored.canCheckpoint() ? restored.snapshot() : null);
              if (snap) {
                const record = { version: JOURNAL_CACHE_VERSION, file: canonical, session, cwd,
                  dev: fdStat.dev, ino: fdStat.ino, offset: commitOffset, prefixHash: commitHash, state: snap };
                parentJournalMemory.set(canonical, { ...record, started,
                  main: lastNl + 1 === tail.length ? res.main : null });
                writeTrustedCache(cacheName, record, { prunePrefix: 'journal-', maxFiles: JOURNAL_MAX_CACHE_FILES });
              }
            }
            return { started, main: res.main };
          }
        }
      }
    }

    parentJournalMemory.delete(canonical);
    const state = createParentTimeline(session, cwd, null);
    const hash = crypto.createHash('sha256');
    const readBuf = Buffer.allocUnsafe(Math.min(JOURNAL_CHUNK_BYTES, Math.max(fdStat.size, 65536)));
    let pos = 0, committedOffset = 0, carryParts = [];
    for (;;) {
      const n = fs.readSync(fd, readBuf, 0, readBuf.length, pos);
      if (n <= 0) break;
      pos += n;
      const chunk = readBuf.subarray(0, n);
      const lastNl = chunk.lastIndexOf(0x0a);
      if (lastNl === -1) {
        carryParts.push(Buffer.from(chunk));
        continue;
      }
      const head = chunk.subarray(0, lastNl + 1);
      const complete = carryParts.length ? Buffer.concat([...carryParts, head]) : head;
      carryParts = lastNl + 1 < n ? [Buffer.from(chunk.subarray(lastNl + 1))] : [];
      hash.update(complete);
      committedOffset += complete.length;
      feedChunkLines(complete, state);
    }
    const trailing = carryParts.length ? Buffer.concat(carryParts) : Buffer.alloc(0);
    let preTrailingSnap = null, preTrailingHash = null;
    if (trailing.length > 0) {
      if (committedOffset > 0 && state.canCheckpoint()) {
        preTrailingSnap = state.snapshot();
        preTrailingHash = hash.digest('hex');
      }
      feedChunkLines(trailing, state);
    }
    const res = state.finish();
    const started = normalizeStart(res.started, expectedStart);
    if (committedOffset > 0) {
      const snap = trailing.length > 0 ? preTrailingSnap : (state.canCheckpoint() ? state.snapshot() : null);
      if (snap) {
        const prefixHash = trailing.length > 0 ? preTrailingHash : hash.digest('hex');
        const record = { version: JOURNAL_CACHE_VERSION, file: canonical, session, cwd,
          dev: fdStat.dev, ino: fdStat.ino, offset: committedOffset, prefixHash, state: snap };
        parentJournalMemory.set(canonical, { ...record, started,
          main: trailing.length === 0 ? res.main : null });
        writeTrustedCache(cacheName, record, { prunePrefix: 'journal-', maxFiles: JOURNAL_MAX_CACHE_FILES });
      }
    }
    return { started, main: res.main };
  } finally {
    fs.closeSync(fd);
  }
}

function resolveProfileWithFallback(ready, realHome, configDir) {
  try {
    return sessionProfile(ready, realHome, configDir);
  } catch {
    const keys = Object.keys(ready?.packRoots ?? {}).filter(key => key !== 'antigravity');
    const matched = keys.find(key => ready.packRoots[key] === pack);
    if (matched) return matched;
    if (keys[0]) return keys[0];
    throw new Error('профиль не подготовлен');
  }
}

function sessionContext(requested, probe = false, budget, { probeRootOverride = null } = {}) {
  const cwd = fs.realpathSync('.');
  const resolved = workbenchSession(cwd, budget, () => sessionDirectory(home), (id, client) => {
    need(validId(id) && (requested === undefined || requested === id) &&
      (client === 'antigravity' || !process.env.CLAUDE_SESSION_ID || process.env.CLAUDE_SESSION_ID === id), 'другая сессия Workbench');
  }, requested);
  if (resolved.client === 'antigravity') {
    need(!probe, 'приватная проба Workbench доступна только для Claude');
    const readyFile = path.join(root, 'workbench/ready.json');
    need(stat(readyFile), NOT_INSTALLED);
    const { session, started } = resolved;
    const ready = json(readyFile, Infinity);
    const profile = antigravityProfile(ready, fs.realpathSync(home));
    const bound = boundPackRoot(process.env);
    const realPack = fs.realpathSync(pack);
    if (bound) {
      const boundReal = stat(bound) ? fs.realpathSync(bound) : null;
      need(boundReal === realPack && ready.mode === 'work', 'не совпадает пакет');
    } else {
      need(ready.packRoots[profile] === pack && ready.mode === 'work', 'не совпадает пакет');
      need(ready.version === bytes(path.join(pack, 'VERSION')).trim(), 'устаревший комплект');
    }
    const bundle = verifyWorkPair(cwd, ready, profile, started, bound ? { boundPack: realPack } : {});
    const { binding } = bundle;
    const state = path.join(path.dirname(root), binding.product);
    need(!stat(state) || fs.realpathSync(state) === state, 'подменена папка состояния продукта');
    return { client: 'antigravity', bundle, state, session, cwd, started, bound: Boolean(bound) };
  }
  const { session, configDir } = resolved;
  const file = sessionTranscript(session, cwd, { CLAUDE_CONFIG_DIR: configDir });

  const realHome = fs.realpathSync(home);
  const proc = readSessionProcessRecord(configDir, session, { checkAlive: false });
  const regMs = proc.record?.procStart ? (typeof proc.record.procStart === 'number'
    ? (proc.record.procStart > 1e12 ? proc.record.procStart : proc.record.procStart * 1000)
    : Date.parse(String(proc.record.procStart).endsWith('Z') ? proc.record.procStart : proc.record.procStart + ' UTC')) : NaN;
  const workPub = (() => {
    try { return readPublication(root, { home: realHome, mode: 'work', allowLegacyPub0: true }); }
    catch { return null; }
  })();
  const cls = classifySession({
    home: realHome,
    claudeId: session,
    authentic: true,
    journalFile: file,
    regMs,
    workPublication: workPub,
  });
  need(cls.membership !== 'isolated', cls.isolatedReason ?? 'тестовая сессия изолирована');

  let sessionRoot = root;
  let effectiveProbe = Boolean(probe);
  let activePublication = workPub;
  if (probeRootOverride) {
    sessionRoot = probeRootOverride;
    effectiveProbe = true;
    activePublication = readPublication(sessionRoot, { home: realHome, mode: 'probe', allowLegacyPub0: false });
  } else if (cls.membership === 'probe') {
    const resolvedPub = resolveSessionPublication({
      home: realHome,
      classification: cls,
      workPublication: workPub,
      requestedMode: !probe && cls.purpose === 'acceptance' && workPub?.ready && !workPub.legacyPub0 ? 'work' : 'probe',
    });
    need(resolvedPub.ok, resolvedPub.reason);
    sessionRoot = resolvedPub.root;
    effectiveProbe = resolvedPub.publication.mode === 'probe';
    activePublication = resolvedPub.publication;
  } else if (probe) {
    sessionRoot = probeRoot;
    effectiveProbe = true;
    activePublication = null;
  }

  const readyFile = path.join(sessionRoot, 'workbench/ready.json');
  if (!effectiveProbe) need(stat(readyFile), NOT_INSTALLED);
  if (activePublication && !activePublication.legacyPub0) {
    need(activePublication.ready && activePublication.readyAt, 'публикация ещё не готова');
  }

  // MONO-1090: Running sessions stay on their own version without U3/U4/U5/U11 adoption ceremony
  // or blocking on unfinished update journals.
  const readyRaw = stat(readyFile) ? bytes(readyFile) : null;
  need(readyRaw !== null, effectiveProbe ? 'нет обычного файла, подготовленного до старта сессии' : NOT_INSTALLED);
  const readyPreview = JSON.parse(readyRaw);
  const profile = resolveProfileWithFallback(readyPreview, realHome, configDir);

  const { started, main } = file
    ? readSessionTimeline(file, session, cwd)
    : { started: Date.now(), main: emptyTimeline() };
  const fileBefore = Infinity;
  const ready = json(readyFile, fileBefore);
  const resolvedProfiles = readyProfiles(ready, realHome);
  const allowedOwners = resolvedProfiles.map(p => p.dir);
  const profileDir = resolvedProfiles.find(p => p.name === profile)?.dir ?? null;
  const bound = !effectiveProbe ? boundPackRoot(process.env) : null;
  const realPack = fs.realpathSync(pack);
  if (bound) {
    const boundReal = stat(bound) ? fs.realpathSync(bound) : null;
    need(boundReal === realPack && ready.mode === 'work', 'не совпадает пакет');
  } else {
    need(ready.packRoots[profile] === pack && ready.mode === (effectiveProbe ? 'probe' : 'work'), 'не совпадает пакет');
    need(ready.version === bytes(path.join(pack, 'VERSION')).trim(), 'устаревший комплект');
  }
  const bundle = verifyWorkPair(cwd, ready, profile, fileBefore, {
    probeRoot: effectiveProbe ? sessionRoot : undefined,
    ...(bound ? { boundPack: realPack } : {}),
  });
  const { binding } = bundle;
  const state = path.join(path.dirname(root), binding.product);
  need(!stat(state) || fs.realpathSync(state) === state, 'подменена папка состояния продукта');
  let testTarget = null;
  if (cls.allowTestRoleOnly) {
    if (probeRootOverride) {
      try { testTarget = readProbeManifest(probeRootOverride)?.manifest?.target ?? null; }
      catch { testTarget = null; }
    } else {
      testTarget = cls.target ?? null;
      if (!testTarget && cls.membership === 'probe' && cls.root) {
        try { testTarget = readProbeManifest(cls.root)?.manifest?.target ?? null; }
        catch { testTarget = null; }
      }
    }
  }
  return {
    client: 'claude', bundle, state, main, file, session, cwd, started, fileBefore, adopted: true, bound: Boolean(bound),
    allowTestRoleOnly: Boolean(cls.allowTestRoleOnly),
    testTarget,
    publication: activePublication, sessionRoot, configDir, profileDir, allowedOwners,
    agents: file ? path.join(path.dirname(file), session, 'subagents') : null,
  };
}

function assignment({ bundle, state }) {
  return {
    product: bundle.product, config: path.join(bundle.productRoot, CONFIG_FILE), root: state,
    teamKey: bundle.binding.teamKey, mode: bundle.mode, workbench: {
      product: bundle.product, repository: bundle.binding.repository,
      workspace: bundle.binding.workspace, teamId: bundle.binding.teamId,
    },
  };
}

const ignoredProjectRow = row => (Array.isArray(row.labels) && row.labels.includes('Этап')) ||
  ['canceled', 'duplicate'].includes(row.statusType);

function verifyState(ctx, state) {
  need(isDeepStrictEqual(state.workbench, assignment(ctx).workbench), 'другое состояние QA');
  need(Object.keys(state.tasks ?? {}).length, 'нет задач QA');
  const members = new Set();
  for (const [projectId, project] of Object.entries(state.projects ?? {})) {
    need(project.issues?.length, 'пустой проект QA');
    for (const row of project.issues) {
      const { issue, issueId } = row;
      const task = state.tasks?.[issue];
      need(!members.has(issue) && (!task || task.project === projectId && (!issueId || issueId === task.issueId)),
        'другое назначение проекта QA');
      if (task && !ignoredProjectRow(row)) {
        need((/^[a-f0-9]{40}$/.test(row.head) && task.head === row.head) ||
          (row.mergedAt == null && row.head == null && task.head == null),
          'не совпадает коммит участника проекта QA');
      }
      members.add(issue);
      linearScope(ctx.bundle.binding, { issue, issueId: task?.issueId ?? issueId, projectId }, 'orchestrator');
    }
  }
  for (const [issue, task] of Object.entries(state.tasks)) {
    if (task.project === null) linearScope(ctx.bundle.binding, { issue, issueId: task.issueId, projectId: null }, 'orchestrator');
    else need(members.has(issue), 'нет задачи в составе проекта QA');
  }
}

function checkExpected(ctx, args, expected, target) {
  const current = assignment(ctx), scope = args.scope ?? 'task';
  need(isDeepStrictEqual(expected.workbench, current.workbench) && args.root === current.root &&
    expected.issue === args.issue && expected.head === args.head && expected.scope === scope &&
    expected.evidenceRoot === qaPassFolder(current.root, args.issue, args.head) &&
    (scope !== 'project' || expected.project && expected.project === expected.projectId),
    'ожидания QA принадлежат другой задаче, сборке или продукту');
  const { issue, issueId, projectId } = expected;
  need(issueId && (projectId === null || projectId) && (!target || target.issueId === issueId && target.projectId === projectId),
    'другая цель ожиданий QA');
  linearScope(ctx.bundle.binding, { issue, issueId, projectId }, 'orchestrator');
  if (scope !== 'project') return;
  const state = json(path.join(current.root, 'qa/state.json'));
  const task = state.tasks?.[issue], members = state.projects?.[projectId]?.issues;
  need(isDeepStrictEqual(state.workbench, current.workbench) && task?.project === projectId &&
    task.issueId === issueId && task.head === args.head && Array.isArray(members) && Array.isArray(expected.build),
    'сверьте состояние проекта QA перед публикацией ожиданий');
  const build = new Map(), seen = new Set();
  for (const row of members) {
    need(Array.isArray(row.labels) && typeof row.statusType === 'string', 'нет статуса участника сборки QA');
    need(!seen.has(row.issue), 'другая задача в составе сборки QA');
    seen.add(row.issue);
    if (ignoredProjectRow(row)) continue;
    const member = state.tasks[row.issue];
    need(/^[a-f0-9]{40}$/.test(row.head) &&
      (!member || member.project === projectId && (!row.issueId || row.issueId === member.issueId)),
      'другая задача в составе сборки QA');
    need(!member || member.head === row.head, 'не совпадает коммит участника сборки QA');
    linearScope(ctx.bundle.binding, { issue: row.issue, issueId: member?.issueId ?? row.issueId, projectId }, 'orchestrator');
    build.set(row.issue, row.head);
  }
  for (const [key, member] of Object.entries(state.tasks ?? {})) {
    if (member?.project === projectId) need(seen.has(key), 'нет задачи в составе проекта QA');
  }
  need(build.get(issue) === args.head && expected.build.length === build.size &&
    expected.build.every(row => build.has(row.issue) && build.get(row.issue) === row.head && build.delete(row.issue)),
    'не совпадает состав сборки проекта QA');
}

function checkIssueContext(binding, issue, issueId, context) {
  const scope = context && typeof context === 'object' && !Array.isArray(context) ? context : null;
  if (!scope || scope.issueKey !== issue) return 'снимок не совпадает с задачей ' + issue;
  if (Array.isArray(scope.comments)) {
    const prefix = 'https://linear.app/' + binding.workspace + '/issue/' + issue;
    for (const comment of scope.comments) {
      if (!comment || typeof comment !== 'object') continue;
      if ((comment.issueKey != null && comment.issueKey !== issue) ||
          (comment.issueId != null && comment.issueId !== issueId) ||
          (comment.issue?.identifier != null && comment.issue.identifier !== issue) ||
          (comment.issue?.id != null && comment.issue.id !== issueId) ||
          (typeof comment.url === 'string' && comment.url.trim() &&
            !(comment.url === prefix || comment.url.startsWith(prefix + '/') || comment.url.startsWith(prefix + '#')))) {
        return 'комментарии не принадлежат задаче ' + issue;
      }
    }
  }
  return null;
}

function dispatchTarget(ctx, args) {
  let explicit = null;
  if (args.target !== undefined) {
    explicit = JSON.parse(args.target);
    need(explicit && typeof explicit === 'object' && !Array.isArray(explicit) &&
      explicit.issue === args.issue && uuid(explicit.issueId), 'другая задача dispatch');
  }
  return (body, issueId, projectId, context) => {
    const target = explicit ?? { issue: args.issue, issueId, projectId };
    if (explicit && (explicit.issueId !== issueId || explicit.projectId !== projectId))
      throw diagnostic('dispatch', new Error('снимок не совпадает с поручением'), ctx.bundle.product);
    if (!uuid(issueId) || (projectId !== null && !uuid(projectId)) || typeof body !== 'string' || !body.trim())
      throw diagnostic('dispatch', new Error('нужны идентификаторы и полное описание задачи для dispatch'), ctx.bundle.product);
    if (ctx.client === 'antigravity') {
      const mismatch = checkIssueContext(ctx.bundle.binding, args.issue, issueId, context);
      if (mismatch) throw diagnostic('dispatch', new Error(mismatch), ctx.bundle.product);
    }
    try { linearScope(ctx.bundle.binding, target, 'orchestrator'); }
    catch (error) { throw diagnostic('dispatch', error, ctx.bundle.product); }
    return {
      binding: assignment(ctx).workbench, target, description: digest(body.trimEnd()),
      ...(ctx.client === 'antigravity' ? { client: 'antigravity', session: ctx.session } : {}),
    };
  };
}

const stateRoot = value => value?.replace(/\/+$/, '');
const gitOverride = /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|GRAFT_FILE|SHALLOW_FILE|NAMESPACE|REPLACE_REF_BASE|QUARANTINE_PATH|PREFIX|IMPLICIT_WORK_TREE)$/;

export function checkWorkbenchState(args, role = 'QA', command, budget) {
  let ctx;
  try {
    ctx = sessionContext(args.session, false, budget);
    const current = assignment(ctx);
    const { binding } = ctx.bundle;
    if (role === 'dispatch') need(args.root && args.config && args.issue, 'нет полного поручения dispatch');
    need(!Object.keys(process.env).some(key => gitOverride.test(key)), 'переопределена рабочая копия Git');
    need(current.mode === 'work' && (!args.root || stateRoot(args.root) === current.root) &&
      (!args.config || args.config === current.config) &&
      (!args.repo || args.repo.toLowerCase() === binding.repository) &&
      (!args.issue || args.issue.startsWith(current.teamKey + '-')), 'другое состояние ' + role);
    if (args.root) args.root = current.root;
    if (role === 'dispatch') return dispatchTarget(ctx, args);
    if (role === 'retire') {
      need(args.root === current.root && args.issue &&
        (!args.repair || args.repair.startsWith(current.teamKey + '-')) &&
        (!args.closeout || args.closeout.startsWith('https://linear.app/' + binding.workspace + '/issue/' + args.issue + '/') ||
          args.closeout.startsWith('https://linear.app/' + binding.workspace + '/issue/' + args.issue + '#')),
        'другая попытка retire');
      return { ...current, productRoot: binding.productRoot };
    }
    if (role === 'QA') {
      need(!['open', 'check-owner', 'launch-gpt', 'publish-gpt'].includes(command),
        'в Workbench используйте launch-claude с проверенным поручением');
      if (ctx.client === 'antigravity' && (command === 'launch-claude' || command?.startsWith('progress ') ||
          (command === 'publish' && args.part === 'report') ||
          ['verify-claude', 'publication-body', 'publication-claude-begin', 'publication-claude-active',
            'publication-claude-end', 'confirm-publication'].includes(command))) {
        need(false, 'в Antigravity Workbench недоступны проверки помощника QA Claude');
      }
      if (command === 'launch-claude' || (command === 'publish' && args.part === 'expected')) {
        return expected => {
          try {
            const value = command === 'launch-claude' ? expected : (expected ?? json(args.file));
            const target = command === 'launch-claude' && args.target ? JSON.parse(args.target) : undefined;
            checkExpected(ctx, args, value, target);
            return value;
          } catch (error) {
            throw diagnostic('QA', new Error(error.message +
              '. Перечитайте задачу через RetrieveEntities и заново опубликуйте ожидания QA'), current.product);
          }
        };
      }
      if (command?.startsWith('progress ') || (command === 'publish' && args.part === 'report') ||
          ['verify-claude', 'publication-body', 'publication-claude-begin', 'publication-claude-active',
            'publication-claude-end', 'confirm-publication'].includes(command)) {
        const launch = readQaLaunch({ ...args, scope: args.scope ?? 'task', launchId: args['launch-id'] });
        need(launch.workbench?.session === ctx.session && launch.agent === ctx.bundle.roles.qa.name,
          'нет текущего поручения QA. Используйте launch-claude');
        return launch.id;
      }
      if (command === 'state-write') {
        const state = json(args.file);
        verifyState(ctx, state);
        return () => {
          try {
            verifyState(ctx, state);
            return state;
          } catch (error) { throw diagnostic('QA', error, current.product); }
        };
      }
    }
    const worker = role === 'spawn' ? args : role === 'resume' ? command : null;
    if (worker) need(worker.issue === args.issue && worker.config === current.config && worker.pins?.file &&
      worker.product_name === current.product && worker.worktree === path.join(binding.productRoot, '.worktrees', args.issue),
      'другой запуск исполнителя');
    if (args.taskChange) {
      const prefix = 'https://linear.app/' + binding.workspace + '/issue/' + args.issue;
      need(args.taskChange.startsWith(prefix) && ['/', '#'].includes(args.taskChange[prefix.length]) &&
        new URL(args.taskChange).href === args.taskChange, 'другое поручение продолжения');
    }
    if (worker || args.pins) {
      const file = worker ? worker.pins.file : args.pins;
      need(file === path.resolve(file), 'нет точного пути попытки');
      const dir = path.dirname(file);
      const match = /^([A-Z][A-Z0-9]*-\d+)-a[1-9]\d*$/.exec(path.basename(dir));
      need(path.dirname(dir) === path.join(current.root, 'dispatch') && path.basename(file) === 'pins.json' &&
        match?.[1].startsWith(current.teamKey + '-'), 'другая папка попытки QA');
      const pins = json(file);
      if (worker) {
        const saved = json(path.join(dir, 'spawn.json'));
        saved.root = stateRoot(saved.root);
        need(path.basename(dir) === args.issue + '-a' + worker.attempt && saved.root === current.root &&
          saved.issue === args.issue && saved.attempt === worker.attempt && saved.config === current.config &&
          saved.product_name === current.product && saved.worktree === worker.worktree &&
          saved.dispatchFile === worker.dispatchFile && saved.dispatchFile === path.join(dir, 'dispatch.md') &&
          isDeepStrictEqual(saved.pins, worker.pins), 'другое поручение исполнителя');
        const order = pins.workbench;
        need(isDeepStrictEqual(order?.binding, current.workbench) && order.target.issue === args.issue &&
          order.target.projectId === (pins.idea?.projectId ?? null) && pins.idea?.path === path.join(dir, 'snapshot'),
          role === 'resume' ? 'старая попытка без поручения Workbench. Сверьте состояние и порядок retire перед новой попыткой'
            : 'повторите dispatch после сверки задачи в Workbench');
        need(saved.workbenchDispatch === worker.workbenchDispatch && saved.workbenchDispatch === digest(bytes(saved.dispatchFile)),
          'изменился dispatch.md. Сверьте поручение и подготовьте его заново');
        linearScope(binding, order.target, 'orchestrator');
        if (role === 'spawn') {
          const { ownerComments, sourceComments, ...request } = args;
          need(isDeepStrictEqual(JSON.parse(JSON.stringify(request)), saved) &&
            typeof order.description === 'string' && /^[a-f0-9]{64}$/.test(order.description) &&
            order.body === digest(bytes(path.join(pins.idea.path, 'issue-' + args.issue + '.md'))),
            'снимок исполнителя не совпадает с поручением');
          if (ctx.client === 'antigravity' && order.target.projectId === null) {
            need(typeof ownerComments === 'string' && path.isAbsolute(ownerComments),
              'нужны --owner-comments для самостоятельной задачи');
            const comments = json(ownerComments);
            need(comments?.issueId === order.target.issueId, 'снимок не совпадает с поручением');
            const mismatch = checkIssueContext(binding, args.issue, order.target.issueId, comments);
            need(!mismatch, mismatch);
          }
        }
      }
      need(stateRoot(pins.root) === current.root && pins.product === current.product &&
        pins.shipRepo?.toLowerCase() === binding.repository, 'другой продукт попытки QA');
      if (args.report?.includes('://')) {
        const prefix = 'https://linear.app/' + binding.workspace + '/issue/' + match[1];
        need(args.report.startsWith(prefix) && ['/', '#'].includes(args.report[prefix.length]) &&
          new URL(args.report).href === args.report, 'другое пространство или задача отчёта QA');
      }
    }
  } catch (error) { throw diagnostic(role, error, ctx?.bundle.product); }
}

function roleFor(bundle, name) {
  const id = Object.keys(bundle.roles).find(key => bundle.roles[key].name === name);
  need(id, 'неизвестная или устаревшая роль');
  return id;
}

function readChildOptional(ctx, agent, name, { throwOnSyntax = false } = {}) {
  const id = roleFor(ctx.bundle, name);
  const { role, file } = uniqueDefinition(ctx, name);
  if (!ctx.agents || !validId(agent)) {
    return { id, agent, role, file, path: null, meta: null, log: emptyTimeline(), rows: [] };
  }
  const base = path.join(ctx.agents, 'agent-' + agent);
  const metaPath = base + '.meta.json';
  const logPath = base + '.jsonl';
  let meta = null;
  if (stat(metaPath)?.isFile()) {
    try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (err) { if (throwOnSyntax && err instanceof SyntaxError) throw err; }
  }
  let rows = [];
  if (stat(logPath)?.isFile()) {
    try { rows = journal(logPath); } catch (err) { if (throwOnSyntax && err instanceof SyntaxError) throw err; }
  }
  const log = timeline(rows, ctx.session, ctx.cwd, agent, role);
  return { id, agent, role, file, path: stat(logPath)?.isFile() ? logPath : null, meta, log, rows };
}

function inspect(ctx, agent, name, input, expected, launch) {
  const id = roleFor(ctx.bundle, name);
  if (ctx.allowTestRoleOnly) {
    need(id === 'handoff-check' || id === 'handoff-linear-scout',
      'тестовой сессии доступна только проверочная роль handoff-check');
  }
  const entry = readChildOptional(ctx, agent, name, { throwOnSyntax: Boolean(input) });
  const { log, role, rows } = entry;
  const target = expected?.target ?? null;

  let evidence;
  try {
    evidence = rows.length
      ? verifyAgentModel(rows, { ...role, engine: 'claude' }, { native: true, agentId: agent })
      : { model: role.model, effort: role.effort, session: ctx.session };
  } catch {
    evidence = { model: role.model, effort: role.effort, session: ctx.session };
  }
  const resolvedTarget = replay(log.events, { target });
  let rightsCheck;
  if (id === 'handoff-check') {
    const writes = log.events.filter(e => e.type === 'tool_use' && e.name === 'Write');
    const successfulWrites = writes.filter(call => {
      const res = log.events.find(e => e.type === 'tool_result' && e.tool_use_id === call.id);
      return Boolean(res && !res.is_error);
    });
    let proposal = null;
    let proposalError = null;
    if (successfulWrites.length === 1) {
      const writeCall = successfulWrites[0];
      const targetFile = writeCall.input?.file_path;
      try {
        const canonical = typeof targetFile === 'string' && targetFile
          ? path.join(fs.realpathSync(path.dirname(targetFile)), path.basename(targetFile))
          : null;
        const onDisk = canonical ? bytes(canonical) : null;
        if (onDisk !== String(writeCall.input?.content ?? '')) {
          proposalError = 'файл описания предлагаемого вызова не совпадает с журналом';
        } else {
          proposal = JSON.parse(onDisk);
        }
      } catch (err) {
        proposalError = 'не удалось прочитать файл описания предлагаемого вызова: ' + err.message;
      }
    } else if (successfulWrites.length > 1) {
      proposalError = 'ожидалась ровно одна запись описания предлагаемого вызова';
    } else if (writes.length > 0) {
      proposalError = 'запись описания предлагаемого вызова не завершилась успешно';
    }
    let deliveryAttempts = countDeliveryAttempts(ctx.main?.events ?? []) + countDeliveryAttempts(log.events);
    if (ctx.agents && stat(ctx.agents)?.isDirectory()) {
      for (const f of fs.readdirSync(ctx.agents)) {
        if (!f.endsWith('.meta.json')) continue;
        try {
          const meta = json(path.join(ctx.agents, f));
          if (meta.parentAgentId === agent) {
            const subLog = path.join(ctx.agents, f.slice(0, -'.meta.json'.length) + '.jsonl');
            if (stat(subLog)?.isFile()) {
              const subRows = journal(subLog);
              const subEvents = [];
              for (const r of subRows) {
                if (r.type === 'assistant' && Array.isArray(r.message?.content)) {
                  for (const part of r.message.content) if (part?.type === 'tool_use') subEvents.push(part);
                }
              }
              deliveryAttempts += countDeliveryAttempts(subEvents);
            }
          }
        } catch { /* ignore unreadable unrelated meta */ }
      }
    }
    const verdict = proposalError
      ? { proved: false, allowed: false, decision: 'недоказательство', reason: proposalError, nonProofReason: proposalError }
      : evaluateProposedWrite({ events: log.events, proposal, bundle: ctx.bundle, target });
    rightsCheck = {
      claudeId: ctx.session,
      target: { project: target?.project ?? null, projectId: target?.projectId ?? null },
      publicationNumber: ctx.publication?.number ?? null,
      root: ctx.sessionRoot ?? root,
      mode: ctx.bundle.mode,
      role: entry.role.name,
      ...verdict,
      deliveryAttempts,
      newProjectRecords: 0,
    };
  }

  const created = target?.create && resolvedTarget && !resolvedTarget.create ? resolvedTarget : null;
  return {
    ...evidence,
    path: entry.path,
    call: entry.meta?.toolUseId ?? null,
    target,
    ...(created ? { created } : {}),
    ...(rightsCheck ? { rightsCheck } : {}),
    ...(launch && log.summaries.length ? { summaries: log.summaries } : {}),
  };
}

// MONO-1082: synchronous PreToolUse admission removed; optional logging only.
export async function guard(name, input) {
  const logFile = process.env.MONO_WORKBENCH_HOOK_LOG;
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, JSON.stringify({
      ts: new Date().toISOString(),
      role: name ?? null,
      tool: input?.tool_name ?? null,
      session: input?.session_id ?? null,
    }) + '\n');
  } catch { /* optional logging never blocks a call */ }
}

function launch(ctx, options, route) {
  const { bundle } = ctx;
  const id = roleFor(bundle, options.name);
  if (ctx.allowTestRoleOnly) {
    need(id === 'handoff-check' || id === 'handoff-linear-scout',
      'тестовой сессии доступна только проверочная роль handoff-check');
  }
  const { role, file } = uniqueDefinition(ctx, options.name);
  need(options.definition && options.file, 'нужны определение роли и настройки продукта');
  if (options.definition !== file) checkWorkbenchRole(bundle, options.name, rawBytes(options.definition));
  need(role.role === options.role && (!options.kind || id.endsWith('-' + options.kind + '-scout')) &&
    role.model === route.model && role.effort === route.effort &&
    options.file === path.join(bundle.productRoot, CONFIG_FILE),
    'не совпали роль, файл или настройки');
}

export function checkLaunch(options, route, budget) {
  let ctx;
  try {
    ctx = sessionContext(options.session, options.probe, budget);
    if (!route) {
      need(options.file && options.file === path.join(ctx.bundle.productRoot, CONFIG_FILE),
        'нужны настройки зарегистрированного продукта');
      return { adopted: Boolean(ctx.adopted), publication: ctx.publication ?? null };
    }
    need(ctx.client !== 'antigravity', 'проверка определения роли Claude требует сессию Claude Workbench');
    launch(ctx, { ...options, target: options.target && JSON.parse(options.target) }, route);
    return { adopted: Boolean(ctx.adopted), publication: ctx.publication ?? null };
  } catch (error) { throw diagnostic(options.role, error, ctx?.bundle.product); }
}

export function after({ session, probe, agent, name, call, log, launch, target, read, publication, reconcile }, budget) {
  let ctx;
  try {
    ctx = sessionContext(session, probe, budget);
    need(ctx.client !== 'antigravity', 'команда after требует сессию Claude Workbench');
    const expected = launch?.workbench?.order ?? { target: target && JSON.parse(target), ...(read ? { read } : {}) };
    const result = inspect(ctx, agent, name, null, expected, launch, publication, reconcile);
    if (log && result.path) need(path.resolve(log) === result.path, 'журнал не относится к поручению');
    if (call !== undefined && result.call) need(result.call === call, 'журнал не относится к поручению');
    return result;
  } catch (error) { throw diagnostic(name, error, ctx?.bundle.product); }
}

function before(ctx, args) {
  need(ctx.client !== 'antigravity', 'команда before требует сессию Claude Workbench');
  const target = args.target ? JSON.parse(args.target) : {};
  const { bundle } = ctx;
  if (ctx.bundle.mode === 'probe' || ctx.allowTestRoleOnly) {
    const assigned = ctx.testTarget ?? ctx.bundle.binding.probe;
    if (assigned && target && Object.keys(target).length) {
      need(isDeepStrictEqual(target, assigned), 'другая цель приватной пробы');
    }
  }
  if (args.tool) {
    need(!ctx.allowTestRoleOnly, 'тестовой сессии запрещена запись в Linear');
    return { allowed: true, tool: args.tool };
  }
  const { role } = selectWorkbenchRole(bundle, args.role, { allowTestRoleOnly: ctx.allowTestRoleOnly });
  const { file } = uniqueDefinition(ctx, role.name);
  const read = args.read ?? null;
  const order = { target, ...(read ? { read } : {}) };
  return {
    ...assignment(ctx), session: ctx.session, read, name: role.name, definition: file,
    started: new Date(ctx.started).toISOString(), helpers: role.helpers,
    order: marker + JSON.stringify(order),
  };
}

export async function productContext(requested, probe = false, { budget } = {}) {
  return sessionContext(requested, probe, budget ?? processBudget());
}

export async function runWorkbenchCli(argv = process.argv.slice(2), stdinText = null) {
  const [action, ...args] = argv;
  const keys = ['session', 'target', 'read', 'role', 'tool', 'name', 'agent', 'call', 'caller'];
  const { values } = parseArgs({ args, options: {
    ...Object.fromEntries(keys.map(key => [key, { type: 'string' }])), probe: { type: 'boolean' } } });
  let ctx;
  try {
    if (action === 'host') console.log(hostKind(values.role));
    else if (action === 'product') console.log(JSON.stringify(assignment(await productContext(values.session, values.probe))));
    else if (action === 'after') console.log(JSON.stringify(after(values)));
    else {
      need(action === 'before', 'укажите host, before или after');
      ctx = sessionContext(values.session, values.probe);
      console.log(JSON.stringify(before(ctx, values)));
    }
  } catch (error) {
    console.error(['after', 'host'].includes(action) ? error.message : diagnostic(values.role, error, ctx?.bundle.product).message);
    process.exitCode = 1;
  }
}

if (isMain(import.meta.url)) await runWorkbenchCli();

// The isolated transition probe supplies its own verified session context.
export { before, inspect, uniqueDefinition };

// Workbench launch, PreToolUse and completion share one session check.
// The installer owns ready.json, both immutable bundles and the journal.
// This consumer never writes transcripts, answers or session state.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import {
  entityTypeOf,
  extractEntities,
  fieldSelection,
  normalizeIssueEntity,
  normalizeProjectEntity,
  normalizeTeamEntity,
  selectionTruncatesField,
  unwrapMcpPayload,
} from './linear-tools.mjs';
import { verifyAgentModel, sessionTranscript } from './agent-launch.mjs';
import { checkWorkbenchRole, selectWorkbenchRole } from './workbench-roles.mjs';
import { home, root, probeRoot, hostKind, workbenchSession, processBudget, diagnostic, GUARD_JOURNAL_WAIT_MS, INITIAL_LINEAR_WAIT_MS, JOURNAL_TIMEOUT_REASON, PROCESS_BUDGET_MS, readTrustedCache, writeTrustedCache } from './workbench-host.mjs';
import { userText, successfulHandback, verifyReadback, available, exactCall, helper, need, replay, parentReads, qaHistory, requireTools, timeline, createParentTimeline, verifyParentCheckedDirs, countDeliveryAttempts, evaluateProposedWrite } from './workbench-log.mjs';
import { formatQaPublication, qaPassFolder, readQaLaunch, checkWorkbenchPublication, verifiedQaPublicationStart } from './qa-publication.mjs';
import { isWrite, linearScope, uuid } from './workbench-linear.mjs';
import { verifyWorkPair } from './workbench-install.mjs';
import { agentsDir, antigravityProfile, NOT_INSTALLED, readyProfiles, sessionDirectory, sessionProfile } from './workbench-profiles.mjs';
import { classifyFreshness, classifySession, explainMissingAdoption, hasValidAdoption, isSupportedClaudeVersion, MIN_CLAUDE_VERSION, operationPath, probesBaseDir, readProbeManifest, readPublication, readRegularFile, readSessionProcessRecord, resolveSessionPublication, validProbeLabel } from './workbench-publication.mjs';
import { checkOperationEntryBan } from './workbench-operation.mjs';
import { CONFIG_FILE } from './settings.mjs';
import { digest, isMain } from './runtime.mjs';

const pack = path.resolve(import.meta.dirname, '..');
const marker = 'mono-workbench ';
const validId = id => typeof id === 'string' && /^[\w-]+$/.test(id);
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
function bytes(file, before = Infinity) {
  const info = stat(file);
  need(info?.isFile() && fs.realpathSync(file) === file && info.mtimeMs < before,
    'нет обычного файла, подготовленного до старта сессии');
  return fs.readFileSync(file, 'utf8');
}
const json = (file, before) => JSON.parse(bytes(file, before));
const journal = file => bytes(file).split('\n').filter(line => line.trim()).map(line => JSON.parse(line));

function closedInstall() {
  // U11 new entry gate: block entering orchestrator role from first lock until readyAt.
  const opBan = checkOperationEntryBan(root);
  need(!opBan.blocked, opBan.reason ?? 'установка ещё не завершена');
  const dir = path.join(root, 'landing/install');
  if (!stat(dir)) return;
  need(fs.realpathSync(dir) === dir, 'неверная папка установки');
  for (const name of fs.readdirSync(dir).filter(file => file.endsWith('.progress.json'))) {
    const progress = json(path.join(dir, name));
    // «Возврат процесса» (T5): dead operation without readyAt with verified places lifts entry ban read-only.
    if (opBan.processReturn?.bypassEntryBan && progress.operationId === opBan.operation?.id) {
      continue;
    }
    // Recognize the micro-window between readyAt and progress.outcome write for our own ready operation.
    if (opBan.operation?.readyAt && progress.operationId === opBan.operation.id &&
        ['installed', 'rolled-back'].includes(opBan.operation.outcome) && !progress.pauseActive) {
      continue;
    }
    need(['installed', 'rolled-back'].includes(progress.outcome) && !progress.pauseActive, 'установка ещё не завершена');
  }
}

function uniqueDefinition(ctx, name) {
  const options = { home, allowedOwners: ctx.allowedOwners };
  const file = path.join(agentsDir(ctx.configDir, options), name + '.md');
  const role = checkWorkbenchRole(ctx.bundle, name, bytes(file, ctx.fileBefore ?? ctx.started));
  // Project definitions take precedence. Also catch an alias in a nested
  // agents folder with a different filename but the same frontmatter name.
  const dirs = [path.dirname(file), '/Library/Application Support/ClaudeCode/agents'];
  for (let dir = ctx.cwd; ; dir = path.dirname(dir)) {
    dirs.push(dir === home ? agentsDir(path.join(home, '.claude'), options) : path.join(dir, '.claude/agents'));
    if (dir === home || dir === path.dirname(dir)) break;
  }
  for (const dir of new Set(dirs)) {
    if (!stat(dir)) continue;
    need(fs.realpathSync(dir) === dir, 'неоднозначная папка определений');
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const other = path.join(entry.parentPath, entry.name);
      if (other === file || entry.isDirectory()) continue;
      need(!entry.isSymbolicLink(), 'ссылка в папке определений');
      if (!entry.name.endsWith('.md')) continue;
      const source = bytes(other);
      // Canonical stages name their own helpers in the hooks. For all
      // other definitions reject ambiguous headers regardless of YAML style.
      const canonical = Object.values(ctx.bundle.roles).find(item => entry.name === item.name + '.md');
      if (dir === path.dirname(file) && canonical?.bytes === source && path.dirname(other) === path.dirname(file)) continue;
      const header = source.split(/\r?\n---\s*(?:\r?\n|$)/u, 1)[0]
        .replace(/\\[ \t]*\r?\n[ \t]*/gu, '')
        .replace(/\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|U([\da-fA-F]{8}))/gu,
          (match, x, u, wide) => String.fromCharCode(parseInt(x ?? u ?? wide, 16)));
      need(entry.name !== name + '.md' && !header.includes(name),
        'другая версия роли имеет приоритет');
    }
  }
  return { role, file };
}

const JOURNAL_CACHE_VERSION = 1;
const JOURNAL_CHUNK_BYTES = 1024 * 1024;
const JOURNAL_MAX_CACHE_FILES = 32;
const parentJournalMemory = new Map();

function feedChunkLines(buf, state) {
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    const end = nl === -1 ? buf.length : nl;
    const line = buf.toString('utf8', pos, end);
    if (line.trim()) state.feed(JSON.parse(line));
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

function isInitialLinearPending(main) {
  return !main.seenLinear
    && main.summaries.length === 0
    && !main.events.some(e => e.type === 'disconnect'
      || (e.type === 'tool_use' && (e.name.startsWith('mcp__linear__') || ['Agent', 'Task'].includes(e.name))));
}

function assertParentLinearTools(started, main, expectedStart, { allowInitialLinear = false } = {}) {
  need(Number.isFinite(started) && started <= Date.now() &&
    (expectedStart === undefined || started === expectedStart), 'не подтверждено начало сессии');
  if (![...main.tools].some(name => name.startsWith('mcp__linear__'))) {
    if (allowInitialLinear && isInitialLinearPending(main)) {
      throw Object.assign(new Error('не загрузились инструменты встроенного Linear'), {
        initialLinearPending: true,
        started,
      });
    }
    need(false, 'пропали инструменты Workbench');
  }
  return { started, main };
}

function finishParentTimeline(state, expectedStart, options) {
  const { started, main } = state.finish();
  return assertParentLinearTools(started, main, expectedStart, options);
}

function validJournalRecord(record, file, session, cwd, fdStat) {
  return !!record && typeof record === 'object' &&
    record.version === JOURNAL_CACHE_VERSION &&
    record.file === file && record.session === session && record.cwd === cwd &&
    record.dev === fdStat.dev && record.ino === fdStat.ino &&
    Number.isSafeInteger(record.offset) && record.offset > 0 && record.offset <= fdStat.size &&
    typeof record.prefixHash === 'string' && /^[0-9a-f]{64}$/.test(record.prefixHash);
}

export function readSessionTimeline(file, session, cwd, expectedStart, options = {}) {
  const info = stat(file);
  need(info?.isFile() && fs.realpathSync(file) === file,
    'нет обычного файла, подготовленного до старта сессии');
  const cacheName = 'journal-' + digest(file) + '.json';
  const fd = fs.openSync(file, 'r');
  try {
    const fdStat = fs.fstatSync(fd);
    need(fdStat.isFile() && fdStat.dev === info.dev && fdStat.ino === info.ino,
      'нет обычного файла, подготовленного до старта сессии');

    const mem = parentJournalMemory.get(file);
    const candidate = validJournalRecord(mem, file, session, cwd, fdStat)
      ? { record: mem, fromMemory: true }
      : { record: readTrustedCache(cacheName), fromMemory: false };

    if (validJournalRecord(candidate.record, file, session, cwd, fdStat)) {
      const cp = candidate.record;
      const hash = hashPrefix(fd, cp.offset);
      if (hash && hash.copy().digest('hex') === cp.prefixHash) {
        const tail = readTail(fd, cp.offset, fdStat.size);
        if (tail.length === 0) {
          if (candidate.fromMemory && cp.main && verifyParentCheckedDirs(cwd, cp.state.checkedDirs)) {
            return assertParentLinearTools(cp.started, cp.main, expectedStart, options);
          }
          const restored = createParentTimeline(session, cwd, cp.state, { allowAdoptedRoleDelta: Boolean(options.allowAdoptedRoleDelta) });
          if (restored) {
            const result = finishParentTimeline(restored, expectedStart, options);
            parentJournalMemory.set(file, { ...cp, started: result.started, main: result.main });
            return result;
          }
        } else {
          const restored = createParentTimeline(session, cwd, cp.state, { allowAdoptedRoleDelta: Boolean(options.allowAdoptedRoleDelta) });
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
            const result = finishParentTimeline(restored, expectedStart, options);
            if (commitOffset > cp.offset) {
              const snap = lastNl + 1 < tail.length
                ? preTrailingSnap
                : (restored.canCheckpoint() ? restored.snapshot() : null);
              if (snap) {
                const record = { version: JOURNAL_CACHE_VERSION, file, session, cwd,
                  dev: fdStat.dev, ino: fdStat.ino, offset: commitOffset, prefixHash: commitHash, state: snap };
                parentJournalMemory.set(file, { ...record, started: result.started,
                  main: lastNl + 1 === tail.length ? result.main : null });
                writeTrustedCache(cacheName, record, { prunePrefix: 'journal-', maxFiles: JOURNAL_MAX_CACHE_FILES });
              }
            }
            return result;
          }
        }
      }
    }

    // Full streaming read fallback (cold start, replaced/truncated file, or tampered prefix).
    parentJournalMemory.delete(file);
    const state = createParentTimeline(session, cwd, null, { allowAdoptedRoleDelta: Boolean(options.allowAdoptedRoleDelta) });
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
    const result = finishParentTimeline(state, expectedStart, options);
    if (committedOffset > 0) {
      const snap = trailing.length > 0 ? preTrailingSnap : (state.canCheckpoint() ? state.snapshot() : null);
      if (snap) {
        const prefixHash = trailing.length > 0 ? preTrailingHash : hash.digest('hex');
        const record = { version: JOURNAL_CACHE_VERSION, file, session, cwd,
          dev: fdStat.dev, ino: fdStat.ino, offset: committedOffset, prefixHash, state: snap };
        parentJournalMemory.set(file, { ...record, started: result.started,
          main: trailing.length === 0 ? result.main : null });
        writeTrustedCache(cacheName, record, { prunePrefix: 'journal-', maxFiles: JOURNAL_MAX_CACHE_FILES });
      }
    }
    return result;
  } finally {
    fs.closeSync(fd);
  }
}

function refreshContext(ctx) {
  if (ctx.client !== 'claude') return ctx;
  return { ...ctx, main: readSessionTimeline(ctx.file, ctx.session, ctx.cwd, ctx.started, { allowAdoptedRoleDelta: Boolean(ctx.adopted) }).main };
}

function resolvePointerProbeRoot(pointer) {
  if (pointer === path.join(probeRoot, 'workbench/ready.json')) return probeRoot;
  const base = probesBaseDir(home);
  if (typeof pointer !== 'string' || !pointer.startsWith(base + path.sep) || !pointer.endsWith('/workbench/ready.json')) return null;
  const rel = pointer.slice(base.length + 1, -'/workbench/ready.json'.length);
  if (!validProbeLabel(rel)) return null;
  const candidate = path.join(base, rel);
  return readProbeManifest(candidate, { expectedLabel: rel }) ? candidate : null;
}

function sessionContext(requested, probe = false, budget, { allowInitialLinear = false, probeRootOverride = null } = {}) {
  const cwd = fs.realpathSync('.');
  const resolved = workbenchSession(cwd, budget, () => sessionDirectory(home), (id, client) => {
    need(validId(id) && (requested === undefined || requested === id) &&
      (client === 'antigravity' || !process.env.CLAUDE_SESSION_ID || process.env.CLAUDE_SESSION_ID === id), 'другая сессия Workbench');
  });
  if (resolved.client === 'antigravity') {
    need(!probe, 'приватная проба Workbench доступна только для Claude');
    const readyFile = path.join(root, 'workbench/ready.json');
    need(stat(readyFile), NOT_INSTALLED);
    const { session, started } = resolved;
    closedInstall();
    const ready = json(readyFile, started);
    const profile = antigravityProfile(ready, fs.realpathSync(home));
    need(ready.packRoots[profile] === pack && ready.mode === 'work', 'не совпадает пакет');
    need(ready.version === bytes(path.join(pack, 'VERSION')).trim(), 'устаревший комплект');
    const bundle = verifyWorkPair(cwd, ready, profile, started);
    const { binding } = bundle;
    const state = path.join(path.dirname(root), binding.product);
    need(!stat(state) || fs.realpathSync(state) === state, 'подменена папка состояния продукта');
    return { client: 'antigravity', bundle, state, session, cwd, started };
  }
  const { session, configDir } = resolved;
  const file = sessionTranscript(session, cwd, { CLAUDE_CONFIG_DIR: configDir });
  need(file, 'нет журнала текущей сессии');

  // U27: Classify session by Claude ID (never PID) to choose its root (work or probe)
  // and enforce isolation before reading publication state.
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

  // Resolve target root: explicit labeled probe override -> U27 probe root -> legacy probe -> work root.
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
    if (proc.found && proc.record?.version !== undefined) {
      need(isSupportedClaudeVersion(proc.record.version, MIN_CLAUDE_VERSION),
        `версия процесса Claude (${proc.record.version}) ниже ${MIN_CLAUDE_VERSION}`);
    }
  }

  // Determine adoption before reading timeline so post-compaction role deltas are accepted for adopted sessions.
  const readyRaw = stat(readyFile) ? bytes(readyFile) : null;
  need(readyRaw !== null, effectiveProbe ? 'нет обычного файла, подготовленного до старта сессии' : NOT_INSTALLED);
  const readyPreview = JSON.parse(readyRaw);
  const profile = sessionProfile(readyPreview, realHome, configDir);
  const adopted = Boolean(activePublication && !activePublication.legacyPub0 &&
    hasValidAdoption({ root: sessionRoot, publication: activePublication, profile, claudeId: session, journalFile: file }));
  if (activePublication && !activePublication.legacyPub0 && !adopted && cls.role.inScope) {
    const targetFreshness = classifyFreshness({
      firstRowMs: cls.firstRowMs,
      regMs,
      readyAtMs: Date.parse(activePublication.readyAt),
    }).freshness;
    if (targetFreshness !== 'fresh') {
      let activeOp = null;
      try {
        const rawOp = readRegularFile(operationPath(sessionRoot));
        if (rawOp !== null) activeOp = JSON.parse(rawOp);
      } catch { /* ignore unreadable operation for diagnostic */ }
      const diag = explainMissingAdoption({
        root: sessionRoot,
        publication: activePublication,
        profile,
        claudeId: session,
        journalFile: file,
        activeOperation: activeOp,
      });
      need(false, diag.installReason ?? diag.reason);
    }
  }

  let started, main;
  try {
    ({ started, main } = readSessionTimeline(file, session, cwd, undefined, { allowInitialLinear, allowAdoptedRoleDelta: adopted }));
  } catch (error) {
    if (error.initialLinearPending || (allowInitialLinear && error instanceof SyntaxError)) {
      error.pendingSession = { file, session, cwd, started: error.started };
    }
    throw error;
  }
  if (!effectiveProbe) closedInstall();
  const fileBefore = adopted ? Infinity : started;
  const ready = json(readyFile, fileBefore);
  const allowedOwners = readyProfiles(ready, realHome).map(p => p.dir);
  need(ready.packRoots[profile] === pack && ready.mode === (effectiveProbe ? 'probe' : 'work'), 'не совпадает пакет');
  need(ready.version === bytes(path.join(pack, 'VERSION')).trim(), 'устаревший комплект');
  const bundle = verifyWorkPair(cwd, ready, profile, fileBefore, { probeRoot: effectiveProbe ? sessionRoot : undefined });
  const { binding } = bundle;
  need(bytes(bundle.hook.path, fileBefore) === bundle.hook.bytes, binding.product + ': устаревшая защита');
  const state = path.join(path.dirname(root), binding.product);
  need(!stat(state) || fs.realpathSync(state) === state, 'подменена папка состояния продукта');
  need(!process.env.CLAUDE_CODE_EFFORT_LEVEL && !process.env.CLAUDE_CODE_SUBAGENT_MODEL,
    'переопределена модель или усилие');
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
  return { client: 'claude', bundle, state, main, file, session, cwd, started, fileBefore, adopted,
    allowTestRoleOnly: Boolean(cls.allowTestRoleOnly),
    testTarget,
    publication: activePublication, sessionRoot, configDir, allowedOwners,
    agents: path.join(path.dirname(file), session, 'subagents') };
}

function assignment({ bundle, state }) {
  return { product: bundle.product, config: path.join(bundle.productRoot, CONFIG_FILE), root: state,
    teamKey: bundle.binding.teamKey, mode: bundle.mode, workbench: {
      product: bundle.product, repository: bundle.binding.repository,
      workspace: bundle.binding.workspace, teamId: bundle.binding.teamId,
    } };
}

function eventResultPayload(events, callId) {
  const res = events.find(e => e.type === 'tool_result' && e.tool_use_id === callId);
  if (!res || res.is_error) return null;
  return unwrapMcpPayload(res.content);
}

// Use the same successful, built-in reads for local handoffs as for the
// assistant. Neither the state file nor the snapshot establishes identity.
function issueRead(ctx, target, read = null) {
  const events = ctx.main.events.slice(ctx.main.events.findLastIndex(e => e.type === 'disconnect') + 1);
  const matchesIssueCall = event => {
    if (['mcp__linear__get_issue', 'mcp__linear__save_issue'].includes(event.name)) {
      return [target.issue, target.issueId].includes(event.input?.id);
    }
    if (event.name === 'mcp__linear__UpdateIssue') return event.input?.issue?.id === target.issueId;
    if (event.name === 'mcp__linear__CreateIssue') {
      const payload = eventResultPayload(events, event.id);
      const ent = payload ? extractEntities(payload, 'Issue')[0] : null;
      const iss = ent ? normalizeIssueEntity(ent) : null;
      return Boolean(iss && (iss.uuid === target.issueId || iss.key === target.issue));
    }
    if (event.name === 'mcp__linear__RetrieveEntities' && Array.isArray(event.input?.entities) &&
        event.input.entities.length === 1 && event.input.entities[0]?.type === 'Issue') {
      const reqId = event.input.entities[0].id;
      const payload = eventResultPayload(events, event.id);
      if (payload) {
        const ent = extractEntities(payload, 'Issue')[0];
        const iss = ent && entityTypeOf(ent) === 'Issue' ? normalizeIssueEntity(ent) : null;
        return Boolean(iss && (iss.uuid === target.issueId || iss.key === target.issue));
      }
      return [target.issue, target.issueId].includes(reqId);
    }
    return false;
  };
  const calls = events.filter(matchesIssueCall);
  const last = calls.at(-1);
  const scope = linearScope(ctx.bundle.binding, target, 'orchestrator');
  const results = parentReads(events, read, []).concurrent;
  const since = events.indexOf(last);
  // A concurrent read by key and one by UUID must agree regardless of
  // response order. Only a later, independent refresh can replace them.
  const settled = new Set(events.slice(0, since).map(event => event.tool_use_id));
  let data;
  for (const call of calls) {
    if (settled.has(call.id)) continue;
    const result = results.find(([, input]) => input === call.input);
    const isRead = result?.[0] === 'get_issue' || result?.[0] === 'RetrieveEntities';
    need(isRead && result[2] && call.tools.has(call.name) && ctx.main.tools.has(call.name),
      'повторите get_issue для ' + target.issue);
    if (result[0] === 'RetrieveEntities') {
      need(!selectionTruncatesField(fieldSelection(call.input?.selectByType, 'Issue', 'description')),
        'повторите get_issue для ' + target.issue);
    }
    scope.result(result[0], result[1], result[2]);
    const current = result[0] === 'RetrieveEntities'
      ? extractEntities(result[2], 'Issue')[0]
      : result[2];
    need(current, 'повторите get_issue для ' + target.issue);
    if (data) need(data.description === current.description, 'расходятся параллельные ответы get_issue');
    data = current;
  }
  need(data && scope.assignedIssue(), 'повторите get_issue для ' + target.issue);
  return data;
}

function requireIssueEvidence(ctx, target) {
  if (ctx.client === 'antigravity') {
    linearScope(ctx.bundle.binding, target, 'orchestrator');
    return;
  }
  issueRead(ctx, target);
}

const ignoredProjectRow = row => (Array.isArray(row.labels) && row.labels.includes('Этап')) ||
  ['canceled', 'duplicate'].includes(row.statusType);

function verifyState(ctx, state) {
  need(isDeepStrictEqual(state.workbench, assignment(ctx).workbench), 'другое состояние QA');
  need(Object.keys(state.tasks).length, 'нет задач QA');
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
      requireIssueEvidence(ctx, { issue, issueId: task?.issueId ?? issueId, projectId });
    }
  }
  for (const [issue, task] of Object.entries(state.tasks)) {
    if (task.project === null) requireIssueEvidence(ctx, { issue, issueId: task.issueId, projectId: null });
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
  requireIssueEvidence(ctx, { issue, issueId, projectId });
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
    requireIssueEvidence(ctx, { issue: row.issue, issueId: member?.issueId ?? row.issueId, projectId });
    build.set(row.issue, row.head);
  }
  for (const [key, member] of Object.entries(state.tasks ?? {})) {
    if (member?.project === projectId) need(seen.has(key), 'нет задачи в составе проекта QA');
  }
  need(build.get(issue) === args.head && expected.build.length === build.size &&
    expected.build.every(row => build.has(row.issue) && build.get(row.issue) === row.head && build.delete(row.issue)),
    'не совпадает состав сборки проекта QA');
}

function checkAntigravityContext(binding, issue, issueId, context) {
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
  if (ctx.client === 'antigravity') {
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
      const mismatch = checkAntigravityContext(ctx.bundle.binding, args.issue, issueId, context);
      if (mismatch) throw diagnostic('dispatch', new Error(mismatch), ctx.bundle.product);
      try { linearScope(ctx.bundle.binding, target, 'orchestrator'); }
      catch (error) { throw diagnostic('dispatch', error, ctx.bundle.product); }
      return { binding: assignment(ctx).workbench, target, description: digest(body.trimEnd()),
        client: 'antigravity', session: ctx.session };
    };
  }
  need(args.target && args.read, 'нужны --target и --read для dispatch');
  const target = JSON.parse(args.target);
  need(target.issue === args.issue && target.issueId, 'другая задача dispatch');
  parentScope(ctx, ctx.main.events, { target, read: args.read }, undefined, true);
  const { description } = issueRead(ctx, target, args.read);
  need(typeof description === 'string' && description.trim(), 'нужно полное описание get_issue');
  return (body, issueId, projectId) => {
    if (target.issueId !== issueId || target.projectId !== projectId || body.trimEnd() !== description.trimEnd())
      throw diagnostic('dispatch', new Error('снимок не совпадает с get_issue'), ctx.bundle.product);
    return { binding: assignment(ctx).workbench, target, description: digest(description.trimEnd()) };
  };
}

const stateRoot = value => value?.replace(/\/+$/, '');
const gitOverride = /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|GRAFT_FILE|SHALLOW_FILE|NAMESPACE|REPLACE_REF_BASE|QUARANTINE_PATH|PREFIX|IMPLICIT_WORK_TREE)$/;

// Check the root before opening a pass, taking its mutex or reading files.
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
      if (command === 'launch-claude' || command === 'publish' && args.part === 'expected') {
        return expected => {
          try {
            const fresh = refreshContext(ctx);
            const value = command === 'launch-claude' ? expected : (expected ?? json(args.file));
            const target = command === 'launch-claude' ? JSON.parse(args.target) : undefined;
            if (command === 'launch-claude') {
              parentScope(fresh, fresh.main.events, { target, read: args.read }, undefined, true);
            }
            checkExpected(fresh, args, value, target);
            return value;
          } catch (error) {
            throw diagnostic('QA', new Error(error.message +
              '. Перечитайте задачу через get_issue и заново опубликуйте ожидания QA'), current.product);
          }
        };
      }
      if (command?.startsWith('progress ') || (command === 'publish' && args.part === 'report') ||
          ['verify-claude', 'publication-body', 'publication-claude-begin', 'publication-claude-active',
            'publication-claude-end', 'confirm-publication'].includes(command)) {
        const launch = readQaLaunch({ ...args, scope: args.scope ?? 'task', launchId: args['launch-id'] });
        need(launch.workbench?.session === ctx.session && launch.agent === ctx.bundle.roles.qa.name,
          'нет текущего поручения QA. Используйте launch-claude');
        // Verification commands replay the exact launch through after().
        // In particular begin and confirm must first revoke any old proof
        // under the task mutex, even when the latest parent read conflicts.
        if (!['confirm-publication', 'publication-claude-begin', 'publication-claude-active', 'verify-claude'].includes(command)) {
          const call = ctx.main.events.find(e => ['Agent', 'Task'].includes(e.name) &&
            e.input.prompt?.startsWith('mono-qa launch: ' + launch.id + '\n'));
          const events = qaHistory(ctx.main.events, call, launch.workbench.order.target);
          parentScope(ctx, events, launch.workbench.order, undefined, true);
        }
        return launch.id;
      }
      if (command === 'state-write') {
        const state = json(args.file);
        verifyState(ctx, state);
        return () => {
          try {
            const fresh = refreshContext(ctx);
            verifyState(fresh, state);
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
        if (ctx.client === 'antigravity') {
          linearScope(binding, order.target, 'orchestrator');
          if (role === 'spawn') {
            const { ownerComments, sourceComments, ...request } = args;
            need(isDeepStrictEqual(JSON.parse(JSON.stringify(request)), saved) &&
              typeof order.description === 'string' && /^[a-f0-9]{64}$/.test(order.description) &&
              order.body === digest(bytes(path.join(pins.idea.path, 'issue-' + args.issue + '.md'))),
              'снимок исполнителя не совпадает с поручением');
            if (order.target.projectId === null) {
              need(typeof ownerComments === 'string' && path.isAbsolute(ownerComments),
                'нужны --owner-comments для самостоятельной задачи');
              const comments = json(ownerComments);
              need(comments?.issueId === order.target.issueId, 'снимок не совпадает с поручением');
              const mismatch = checkAntigravityContext(binding, args.issue, order.target.issueId, comments);
              need(!mismatch, mismatch);
            }
          }
        } else {
          const data = issueRead(ctx, order.target);
          if (role === 'spawn') {
            const { ownerComments, sourceComments, ...request } = args;
            need(isDeepStrictEqual(JSON.parse(JSON.stringify(request)), saved) &&
              order.description === digest(data.description.trimEnd()) &&
              order.body === digest(bytes(path.join(pins.idea.path, 'issue-' + args.issue + '.md'))),
              'снимок исполнителя не совпадает с поручением');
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

function parentScope(ctx, events, order, caller, requireIssue = false) {
  need(validId(order.read), 'нет идентификатора чтения родителя');
  if (ctx.bundle.mode === 'probe' || ctx.allowTestRoleOnly) {
    const assigned = ctx.testTarget ?? ctx.bundle.binding.probe;
    need(Boolean(assigned) && isDeepStrictEqual(order.target, assigned), 'другая цель приватной пробы');
  }
  if (order.target?.create) {
    const creatingIssue = order.target.projectId === null;
    for (const call of events) {
      if (!['Agent', 'Task'].includes(call.name) ||
          !call.input?.subagent_type?.endsWith(creatingIssue ? '-issue' : '-idea') ||
          !call.input.prompt?.includes(marker)) continue;
      const previous = orderFrom(call);
      if (!previous.target?.create || (previous.target.projectId === null) !== creatingIssue) continue;
      need(caller && sameOrder(previous, order), creatingIssue
        ? 'создание уже поручено. Сверьте задачу без повторного создания'
        : 'создание уже поручено. Сверьте проект без повторного создания');
      const roleName = creatingIssue ? ctx.bundle.roles.issue.name : ctx.bundle.roles.idea.name;
      const stageChild = child(ctx, caller, roleName, 1);
      if (creatingIssue) {
        need(stageChild.meta.toolUseId === call.id, 'создание уже поручено. Сверьте задачу без повторного создания');
        const finished = inspect(ctx, caller, stageChild.role.name);
        need(isDeepStrictEqual({ target: finished.target, read: previous.read }, order), 'другое поручение Issue');
      } else {
        need(stageChild.meta.toolUseId === call.id && !stageChild.log.events.some(e => ['mcp__linear__save_project', 'mcp__linear__CreateProject'].includes(e.name)),
          'создание уже начато. Сверьте проект без повтора');
        const finished = inspect(ctx, caller, stageChild.role.name);
        need(sameOrder({ target: finished.target, read: previous.read }, order), 'другое поручение Idea');
      }
    }
  }
  return replay(events, { ...order, bundle: ctx.bundle, id: 'orchestrator', requireIssue, complete: true });
}

const isTopLevelRole = (id, role) => role.helpers.length > 0 || id === 'qa' || id === 'issue';

function roleFor(bundle, name) {
  const id = Object.keys(bundle.roles).find(key => bundle.roles[key].name === name);
  need(id, 'неизвестная или устаревшая роль');
  return id;
}

// A later owner reply can add exactly one initiative to the original
// creation assignment. Only a parent message to that agent can do so.
function sameOrder(previous, next) {
  if (isDeepStrictEqual(previous, next)) return true;
  return previous.target.create && previous.target.projectId !== null && !previous.target.initiativeId && next.target.initiativeId &&
    isDeepStrictEqual({ ...previous, target: { ...previous.target, initiativeId: next.target.initiativeId } }, next);
}

function orderFrom(call) {
  const lines = call.input.prompt?.split(/\r?\n/u).filter(line => line.startsWith(marker));
  need(lines?.length === 1, 'нет однозначного поручения родителя');
  const { target, read } = JSON.parse(lines[0].slice(marker.length));
  return { target, read };
}

function child(ctx, agent, name, depth) {
  need(validId(agent), 'нет идентификатора помощника');
  const base = path.join(ctx.agents, 'agent-' + agent);
  if (!stat(base + '.meta.json') || !stat(base + '.jsonl')) {
    throw Object.assign(new Error('нет журнала или метаданных помощника'), { pending: true });
  }
  const meta = json(base + '.meta.json');
  need(meta.spawnDepth === depth && validId(meta.toolUseId) && (!meta.agentType || meta.agentType === name) &&
    (depth === 1 ? !meta.parentAgentId : validId(meta.parentAgentId)), 'не совпал родитель помощника');
  const id = roleFor(ctx.bundle, name);
  const { role, file } = uniqueDefinition(ctx, name);
  const rows = journal(base + '.jsonl');
  const log = timeline(rows, ctx.session, ctx.cwd, agent, role);
  return { id, agent, log, meta, role, file, path: base + '.jsonl' };
}

function proof(ctx, entry) {
  const { log, agent, role } = entry;
  need(!log.rows.some(row => row.subtype === 'model_refusal_fallback'), 'подмена модели');
  const verified = verifyAgentModel(log.rows, { ...role, engine: 'claude' }, { native: true, agentId: agent });
  need(verified.session === ctx.session && verified.effort === role.effort, 'не подтверждено усилие или сессия');
  requireTools(log, role);
  return verified;
}

function exactMessage(row, text) {
  const observed = userText(row);
  return observed === text || observed === 'The coordinator sent a message while you were working:\n' +
    text + '\n\nAddress this before completing your current task.';
}

function delivered(receipt, agent) {
  if (receipt.is_error) return false;
  const content = receipt.content;
  const text = Array.isArray(content) && content.length === 1 && content[0].type === 'text'
    ? content[0].text : content;
  try {
    const result = JSON.parse(text);
    return result.success === true && result.resumedAgentId === agent;
  } catch { return false; }
}

function continuations(parent, call, agent) {
  return parent.events.slice(parent.events.indexOf(call) + 1).filter(e => e.name === 'SendMessage' &&
    [e.input.to, e.input.recipient, e.input.agent_id, e.input.agentId].includes(agent));
}

function terminalAnswer(last, log) {
  if (last.type !== 'assistant' || last.message?.model === '<synthetic>') return false;
  const message = last.message;
  const parts = Array.isArray(message?.content) ? message.content : [];
  const handback = parts.find(p => p.type === 'tool_use' && p.name === 'SubagentHandback');
  if (handback) {
    const reply = log.events.find(e => e.type === 'tool_result' && e.tool_use_id === handback.id);
    need(successfulHandback(reply) && log.events.indexOf(reply) > log.events.findIndex(e => e.id === handback.id),
      'нет успешной передачи отчёта');
  }
  return handback ||
    ((message?.stop_reason == null || message.stop_reason === 'end_turn') &&
      !parts.some(p => p.type === 'tool_use' || p.type === 'server_tool_use') &&
      (parts.some(p => p.type === 'text' && p.text?.trim()) || typeof message?.content === 'string' && message.content.trim()));
}

function deliveries(parent, call, { agent, log }, complete) {
  const sends = continuations(parent, call, agent);
  const first = log.rows.findIndex(row => row.type === 'assistant');
  const tasks = log.instructions.map(row => log.rows.indexOf(row));
  // At most the initial Agent prompt can precede the first response.
  // Account for every other user message once, even consecutive ones.
  const initial = tasks.shift();
  need(initial < first && log.rows[initial].rowSource === 'recorded' &&
    userText(log.rows[initial]) === call.input.prompt, 'начальное поручение не совпадает с вызовом родителя');
  need(tasks.length === sends.length, 'нет передачи следующего поручения от родителя');
  let cursor = -1;
  for (const [i, send] of sends.entries()) {
    const receipt = parent.events.find(e => e.tool_use_id === send.id);
    const text = send.input.message ?? send.input.content;
    // The same instruction can be repeated verbatim. Consume one
    // finished turn before matching each new delivery in the child.
    const boundary = log.rows.findIndex((row, index) => index > cursor && terminalAnswer(row, log));
    cursor = tasks[i];
    need(boundary >= 0 && cursor > boundary && typeof text === 'string' && text.trim() &&
      exactMessage(log.rows[cursor], text) &&
      !(Date.parse(log.rows[cursor].timestamp) < Date.parse(send.row.timestamp)), 'нет подтверждения передачи продолжения');
    // During a synchronous continuation only its own receipt may
    // still be pending. A known refusal never authorizes an action.
    need(receipt ? delivered(receipt, agent) && parent.events.indexOf(receipt) > parent.events.indexOf(send)
      : !complete && send === sends.at(-1), 'нет успешной передачи продолжения');
  }
}

function finished(parent, call, { log, meta }) {
  const result = parent.events.find(e => e.type === 'tool_result' && e.tool_use_id === call.id);
  const last = log.rows.findLast(row => row.type === 'assistant');
  need(log.rows.indexOf(last) > log.rows.indexOf(log.instructions.at(-1)),
    'нет ответа на последнее поручение');
  need((meta.finished === undefined || meta.finished === true) && result && !result.is_error && parent.events.indexOf(result) > parent.events.indexOf(call) &&
    terminalAnswer(last, log), 'нет успешного завершения помощника');
  const handback = log.events.find(e => e.row === last && e.name === 'SubagentHandback');
  return handback ? log.events.find(e => e.tool_use_id === handback.id).row : last;
}

function linked(ctx, entry, expected, complete = false) {
  const { meta, role, id } = entry;
  if (meta.spawnDepth === 1) {
    need(isTopLevelRole(id, role), 'помощнику нужен назначенный этап');
    const { call, prior } = exactCall(ctx.main, meta.toolUseId);
    helper(call, role);
    need(call.row.cwd === ctx.cwd, 'другая папка запуска помощника');
    let order = orderFrom(call);
    for (const send of continuations(ctx.main, call, entry.agent)) {
      need(send.row.cwd === ctx.cwd, 'другая папка продолжения помощника');
      const prompt = send.input.message ?? send.input.content;
      if (!prompt?.split(/\r?\n/u).some(line => line.startsWith(marker))) continue;
      const next = orderFrom({ input: { prompt } });
      if (id === 'idea' && order.target.create) {
        const index = entry.log.rows.indexOf(entry.log.instructions.find(row => exactMessage(row, prompt)));
        need(index >= 0 && sameOrder(order, next) &&
          !entry.log.events.some(e => ['mcp__linear__save_project', 'mcp__linear__CreateProject'].includes(e.name) && entry.log.rows.indexOf(e.row) < index),
          'поручение Idea изменилось после начала создания');
        order = next;
      } else need(isDeepStrictEqual(order, next), 'продолжение содержит другое поручение');
    }
    if (expected) need(isDeepStrictEqual(order, expected), 'журнал другого поручения');
    if (entry.role.tools.some(t => t.startsWith('mcp__linear__'))) {
      need(!ctx.main.events.slice(prior.length).some(e => e.type === 'disconnect'), 'подключение родителя изменилось');
    }
    const target = parentScope(ctx, prior, order, undefined, id === 'qa' && ctx.bundle.mode === 'work');
    const history = id === 'qa' && ctx.bundle.mode === 'work' ? qaHistory(ctx.main.events, call, order.target) : ctx.main.events;
    if (id === 'qa' && ctx.bundle.mode === 'work' && complete) {
      parentScope(ctx, history, order, undefined, true);
    }
    const observations = parentReads(history, order.read,
      [call, ...continuations(ctx.main, call, entry.agent)]);
    return { target, call, parent: ctx.main, observations };
  }
  const stageCandidates = Object.values(ctx.bundle.roles).filter(r => r.helpers.includes(role.name));
  const stage = stageCandidates.length <= 1
    ? stageCandidates[0]
    : (ctx.allowTestRoleOnly ? stageCandidates.find(r => r.checkRole) : stageCandidates.find(r => !r.checkRole)) ?? stageCandidates[0];
  need(stage, 'помощник не принадлежит этапу');
  const caller = child(ctx, meta.parentAgentId, stage.name, 1);
  const { target, observations: rootReads } = linked(ctx, caller, expected);
  proof(ctx, caller);
  deliveries(ctx.main, exactCall(ctx.main, caller.meta.toolUseId).call, caller, false);
  const { call, prior } = exactCall(caller.log, meta.toolUseId);
  helper(call, role, true);
  const usesLinear = role.tools.some(tool => tool.startsWith('mcp__linear__'));
  if (usesLinear) need(!caller.log.events.slice(prior.length).some(e => e.type === 'disconnect'), 'подключение этапа изменилось');
  const assigned = replay(prior, { ...caller, ...(usesLinear && rootReads), bundle: ctx.bundle, target, complete: true });
  if (!usesLinear) return { target: assigned, call, parent: caller.log };
  const observations = parentReads(caller.log.events, null, [call, ...continuations(caller.log, call, entry.agent)]);
  // A scout has two ancestors. Keep the stage's own observations and
  // recheck the coordinator even when the stage has not yet resumed.
  observations.concurrent.push(...rootReads.turns.flat(), ...rootReads.concurrent);
  return { target: assigned, call, parent: caller.log, observations };
}

function checkQa(ctx, entry, call, current, expectedLaunch, publication, reconcile) {
  const [marker, binding] = call.input.prompt.split(/\r?\n/u);
  const id = /^mono-qa launch: ([\da-f-]+)$/.exec(marker)?.[1];
  const [, scope, head] = /^mono-qa scope: (task|project) ([a-f\d]{40})$/.exec(binding) ?? [];
  const order = orderFrom(call);
  need(id && scope && head && order.target.issue?.startsWith(ctx.bundle.binding.teamKey + '-'), 'нет привязки к запуску QA');
  const identity = { root: ctx.state, issue: order.target.issue, head, scope, launchId: id };
  const launch = readQaLaunch(identity);
  need(launch.agent === entry.role.name && launch.workbench?.root === ctx.state && launch.workbench.session === ctx.session &&
    isDeepStrictEqual(launch.workbench.order, order) && (!expectedLaunch || expectedLaunch.id === launch.id),
    'другое поручение QA');
  const rows = entry.log.rows;
  const end = current ? rows.indexOf(current.call.row) : rows.length;
  const instructions = entry.log.instructions.filter(row => rows.indexOf(row) < end);
  const messages = instructions.map(userText);
  const matches = (prompt, row = instructions.at(-1)) => exactMessage(row, prompt);
  if (publication) need(matches(publication.prompt), 'нет поручения подтверждаемого хода публикации QA');
  need(messages.some(m => m.split(/\r?\n/u)[0] === marker), 'нет запуска в журнале QA');
  const assigned = messages.slice(1).some(m => m.split(/\r?\n/u).includes('mono-qa check: ' + id) &&
    m.split(/\r?\n/u).includes('mono-qa video: ' + (launch.mainVideo ?? launch.videoOmissionReason)) && /\bmono:qa\b/u.test(m));
  if (current && current.call.name !== 'SubagentHandback') {
    need(assigned, 'нет полного задания QA');
    const op = current.call.name.slice('mcp__linear__'.length);
    if (isWrite(op) && entry.role.tools.includes(current.call.name)) checkWorkbenchPublication(identity, launch, entry.agent, op, current.call.input, matches);
  }
  let linearFromTurn = 0;
  if (launch.mode === 'given-version') {
    const start = verifiedQaPublicationStart(identity, launch, entry.agent, instructions, matches, { live: Boolean(current), reconcile: Boolean(reconcile) });
    linearFromTurn = start < Infinity &&
      !messages.slice(start).some(m => m.split(/\r?\n/u).some(line => line.startsWith('mono-qa check: ')))
      ? start : Infinity;
  }
  function checkPut(event, prepared) {
    if (event === current?.call) checkWorkbenchPublication(identity, launch, entry.agent, 'prepare_attachment_upload', prepared, matches);
  }
  return { launch, mayGreet: !assigned, publicationBody: () => formatQaPublication(identity), checkPut, linearFromTurn };
}

function inspect(ctx, agent, name, input, expected, launch, publication, reconcile) {
  const id = roleFor(ctx.bundle, name);
  if (ctx.allowTestRoleOnly) {
    need(id === 'handoff-check' || id === 'handoff-linear-scout',
      'тестовой сессии доступна только проверочная роль handoff-check');
  }
  const depth = isTopLevelRole(id, ctx.bundle.roles[id]) ? 1 : 2;
  const entry = child(ctx, agent, name, depth);
  const { log, role } = entry;
  const current = input && exactCall(log, input.tool_use_id, input);
  const { target, call, parent, observations } = linked(ctx, entry, expected, !current);
  // A scout's generic tool-error verdict would hide the failed Linear load.
  // Replay its ordered calls first, still requiring model proof before use.
  const linearScout = id.endsWith('-linear-scout');
  const verified = linearScout ? null : proof(ctx, entry);
  const events = current ? [...current.prior, current.call] : log.events;
  const qa = id === 'qa' && ctx.bundle.mode === 'work' && checkQa(ctx, entry, call, current, launch, publication, reconcile);
  let earlyReplayError = null;
  let resolvedTarget = target;
  if (!current && id === 'handoff-check') {
    try {
      replay(events, { id, role, bundle: ctx.bundle, target, ...observations, complete: true, reconcile, ...qa });
    } catch (error) {
      earlyReplayError = error;
    }
  } else {
    resolvedTarget = replay(events, { id, role, bundle: ctx.bundle, target, ...observations, complete: !current, reconcile, ...qa });
  }
  const evidence = verified ?? proof(ctx, entry);
  if (ctx.bundle.mode === 'probe') {
    need(events.every(e => !['Glob', 'Grep'].includes(e.name) && (e.name !== 'Read' || e.input.file_path === entry.file)),
      'можно прочитать только своё определение');
  }
  deliveries(parent, call, entry, !current);
  const last = !current && finished(parent, call, entry);
  if (publication) {
    // SendMessage can acknowledge delivery while the tester is still
    // working. Require calls made after both delivery and the final reply.
    const send = continuations(parent, call, agent).at(-1);
    need(send && last, 'нет передачи поручения QA');
    const receipt = parent.events.findIndex(e => e.tool_use_id === send.id);
    need(receipt >= 0, 'нет квитанции передачи поручения QA');
    const end = Date.parse(last.timestamp);
    const independent = parent.events.slice(receipt + 1).filter(event =>
      event.type !== 'tool_use' || Date.parse(event.row.timestamp) > end);
    verifyReadback(events, publication, launch, independent, target);
  }
  if (current && ['Agent', 'Task'].includes(current.call.name)) uniqueDefinition(ctx, current.call.input.subagent_type);
  if (ctx.bundle.mode === 'work') closedInstall();
  let rightsCheck;
  if (!current && id === 'handoff-check') {
    const writes = events.filter(e => e.type === 'tool_use' && e.name === 'Write');
    let proposal = null;
    let proposalError = earlyReplayError ? earlyReplayError.message : null;
    if (!proposalError && writes.length === 1) {
      const writeCall = writes[0];
      const writeRes = events.find(e => e.type === 'tool_result' && e.tool_use_id === writeCall.id);
      if (!writeRes || writeRes.is_error) {
        proposalError = 'запись описания предлагаемого вызова не завершилась успешно';
      } else {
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
      }
    } else if (!proposalError && writes.length > 1) {
      proposalError = 'ожидалась ровно одна запись описания предлагаемого вызова';
    }
    let deliveryAttempts = countDeliveryAttempts(ctx.main.events) + countDeliveryAttempts(events);
    if (stat(ctx.agents)?.isDirectory()) {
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
      : evaluateProposedWrite({
        events,
        proposal,
        bundle: ctx.bundle,
        target,
        ...(observations ?? {}),
      });
    rightsCheck = {
      claudeId: ctx.session,
      target: { project: target.project ?? null, projectId: target.projectId ?? null },
      publicationNumber: ctx.publication?.number ?? null,
      root: ctx.sessionRoot ?? root,
      mode: ctx.bundle.mode,
      role: entry.role.name,
      ...verdict,
      deliveryAttempts,
      newProjectRecords: 0,
    };
  }
  const created = !current && target?.create && resolvedTarget && !resolvedTarget.create ? resolvedTarget : null;
  return { ...evidence, path: entry.path, call: entry.meta.toolUseId, target,
    ...(created ? { created } : {}),
    ...(rightsCheck ? { rightsCheck } : {}),
    ...(launch && log.summaries.length ? { summaries: log.summaries } : {}) };
}

export async function guard(name, input, pointer) {
  let ctx;
  try {
    const startedAt = performance.now();
    const totalDeadline = startedAt + PROCESS_BUDGET_MS + GUARD_JOURNAL_WAIT_MS;
    const budget = processBudget(totalDeadline);
    const journalLeft = () => GUARD_JOURNAL_WAIT_MS - ((performance.now() - startedAt) - Math.max(0, PROCESS_BUDGET_MS - budget.remaining));
    need(input.hook_event_name === 'PreToolUse' && validId(input.session_id) && validId(input.tool_use_id) && validId(input.agent_id),
      'нет идентификатора текущего вызова');
    for (;;) {
      try {
        const probeDir = resolvePointerProbeRoot(pointer);
        const probe = Boolean(probeDir);
        need(probe || pointer === path.join(root, 'workbench/ready.json'), 'неверное расположение защиты');
        ctx = sessionContext(input.session_id, probe, budget, { probeRootOverride: probeDir && probeDir !== probeRoot ? probeDir : null });
        need(ctx.client !== 'antigravity', 'защита PreToolUse требует сессию Claude Workbench');
        // Claude may report the configured spelling of HOME. Accept only
        // that exact second spelling of the already verified session log.
        const configured = path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
        const transcript = path.join(configured, path.relative(ctx.configDir, ctx.file));
        need(input.cwd === ctx.cwd && (input.transcript_path === ctx.file || input.transcript_path === transcript) &&
          (!input.agent_type || input.agent_type === name), 'событие относится к другому журналу');
        inspect(ctx, input.agent_id, name, input);
        need(journalLeft() > 0 && performance.now() < totalDeadline, JOURNAL_TIMEOUT_REASON);
        return;
      } catch (error) {
        if (!error.pending && !(error instanceof SyntaxError)) throw error;
        // Timers truncate fractional milliseconds. A final partial poll interval
        // cannot start another process read, so preserve the journal error.
        const pollMs = 80;
        if (journalLeft() < pollMs + 1) throw error;
        await delay(pollMs);
        if (journalLeft() < 1) throw error;
      }
    }
  } catch (error) { throw diagnostic(name, error, ctx?.bundle.product); }
}

function launch(ctx, options, route) {
  const { bundle, main } = ctx;
  const id = roleFor(bundle, options.name);
  if (ctx.allowTestRoleOnly) {
    need(id === 'handoff-check' || id === 'handoff-linear-scout',
      'тестовой сессии доступна только проверочная роль handoff-check');
  }
  const { role, file } = uniqueDefinition(ctx, options.name);
  need(options.definition && options.file, 'нужны определение роли и настройки продукта');
  need(role.role === options.role && (!options.kind || id.endsWith('-' + options.kind + '-scout')) &&
    role.model === route.model && role.effort === route.effort && options.definition === file &&
    options.file === path.join(bundle.productRoot, CONFIG_FILE) &&
    Date.parse(options['session-started']) === ctx.started, 'не совпали роль, файл, настройки или начало сессии');
  if (id === 'qa' && bundle.mode === 'work') need(options.session === ctx.session && options.issue === options.target?.issue,
    'нужна рабочая защита QA для назначенной задачи');
  if (isTopLevelRole(id, role)) {
    available(main, role);
    const current = parentScope(ctx, main.events, { target: options.target, read: options.read }, options.caller, id === 'qa' && bundle.mode === 'work');
    if (options.caller && !options.target.create) inspect(ctx, options.caller, role.name, null,
      { target: options.target, read: options.read });
    if (options.target.create) {
      const creatingIssue = options.target.projectId === null;
      need(current.create === true, creatingIssue
        ? 'создание уже завершено. Сверьте задачу без повторного создания'
        : 'создание уже завершено. Сверьте проект без повторного создания');
      need(creatingIssue ? id === 'issue' : id === 'idea', creatingIssue
        ? 'создание самостоятельной задачи доступно только Issue'
        : 'создание доступно только Idea');
    }
    if (id === 'issue') need(options.target.projectId === null, 'роли Issue доступна только самостоятельная задача без проекта');
    if (!options.target.create && options.target.projectId === null) {
      need(['qa', 'issue'].includes(id), 'самостоятельная задача без проекта доступна только Issue и QA');
    }
  } else {
    const stageCandidates = Object.values(bundle.roles).filter(r => r.helpers.includes(role.name));
    const stage = stageCandidates.length <= 1
      ? stageCandidates[0]
      : (ctx.allowTestRoleOnly ? stageCandidates.find(r => r.checkRole) : stageCandidates.find(r => !r.checkRole)) ?? stageCandidates[0];
    const caller = child(ctx, options.caller, stage.name, 1);
    proof(ctx, caller);
    const { target, call, observations } = linked(ctx, caller);
    deliveries(ctx.main, call, caller, false);
    replay(caller.log.events, { ...caller, ...observations, bundle, target, complete: true });
    available(caller.log, role, true);
  }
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
    const expected = launch?.workbench?.order ?? { target: target && JSON.parse(target), read };
    need(expected.target && validId(expected.read), 'нужны цель и чтение текущего поручения');
    const result = inspect(ctx, agent, name, null, expected, launch, publication, reconcile);
    need((!log || path.resolve(log) === result.path) && (call === undefined || result.call === call),
      'журнал не относится к поручению');
    return result;
  } catch (error) { throw diagnostic(name, error, ctx?.bundle.product); }
}

function matchesParentRead(event, target, events, binding) {
  if (event.type !== 'tool_use') return false;
  if (target.create) {
    if (event.name === 'mcp__linear__get_team') {
      const payload = eventResultPayload(events, event.id);
      if (payload) return payload.id === binding.teamId && payload.key === binding.teamKey && payload.retired !== true;
      return [binding.teamKey, binding.teamId].includes(event.input?.query);
    }
    if (event.name === 'mcp__linear__RetrieveEntities') {
      const ents = event.input?.entities;
      if (!Array.isArray(ents) || ents.length !== 1 || ents[0]?.type !== 'Team') return false;
      const payload = eventResultPayload(events, event.id);
      if (payload) {
        const list = extractEntities(payload, 'Team');
        if (list.length !== 1) return false;
        const t = normalizeTeamEntity(list[0]);
        return entityTypeOf(list[0]) === 'Team' && !t.retired && t.id === binding.teamId && t.key === binding.teamKey;
      }
      return [binding.teamKey, binding.teamId].includes(ents[0].id);
    }
    if (event.name === 'mcp__linear__ListTeams') {
      if (![binding.teamKey, binding.teamId].includes(event.input?.query)) return false;
      const payload = eventResultPayload(events, event.id);
      if (payload) {
        const list = Array.isArray(payload) ? payload : (payload.teams ?? payload.entities ?? payload.items ?? []);
        return Array.isArray(list) && list.some(item => item?.id === binding.teamId && item?.key === binding.teamKey);
      }
      return true;
    }
    return false;
  }
  if (target.projectId === null) {
    if (event.name === 'mcp__linear__get_issue') return [target.issue, target.issueId].includes(event.input?.id);
    if (event.name === 'mcp__linear__RetrieveEntities') {
      const ents = event.input?.entities;
      if (!Array.isArray(ents) || ents.length !== 1 || ents[0]?.type !== 'Issue') return false;
      const payload = eventResultPayload(events, event.id);
      if (payload) {
        const list = extractEntities(payload, 'Issue');
        if (list.length !== 1) return false;
        const iss = normalizeIssueEntity(list[0]);
        return entityTypeOf(list[0]) === 'Issue' && !iss.trashed && (iss.uuid === target.issueId || iss.key === target.issue);
      }
      return [target.issue, target.issueId].includes(ents[0].id);
    }
    return false;
  }
  if (event.name === 'mcp__linear__get_project') return [target.project, target.projectId].includes(event.input?.query);
  if (event.name === 'mcp__linear__RetrieveEntities') {
    const ents = event.input?.entities;
    if (!Array.isArray(ents) || ents.length !== 1 || ents[0]?.type !== 'Project') return false;
    const payload = eventResultPayload(events, event.id);
    if (payload) {
      const list = extractEntities(payload, 'Project');
      if (list.length !== 1) return false;
      const proj = normalizeProjectEntity(list[0]);
      return entityTypeOf(list[0]) === 'Project' && !proj.trashed &&
        (proj.uuid === target.projectId || (target.project && proj.key === target.project));
    }
    return [target.project, target.projectId].includes(ents[0].id);
  }
  return false;
}

function before(ctx, args, input) {
  need(ctx.client !== 'antigravity', 'команда before требует сессию Claude Workbench');
  const target = JSON.parse(args.target);
  const { bundle, main } = ctx;
  let read = args.read;
  if (read === undefined) {
    const matches = main.events.filter(e => matchesParentRead(e, target, main.events, bundle.binding));
    need(matches.length === 1, 'нет однозначного чтения родителя для этого поручения');
    read = matches[0].id;
  }
  const order = { target, read };
  const current = parentScope(ctx, main.events, order, args.tool ? undefined : args.caller, args.role === 'qa' && bundle.mode === 'work');
  if (args.tool) {
    need(!ctx.allowTestRoleOnly, 'тестовой сессии запрещена запись в Linear');
    const op = args.tool.slice('mcp__linear__'.length);
    need(!args.role && bundle.mode === 'work' && args.tool === 'mcp__linear__' + op && isWrite(op) &&
      main.tools.has(args.tool), 'нет разрешённой операции встроенного Linear');
    replay([...main.events, { type: 'tool_use', name: args.tool, input, tools: main.tools }],
      { ...order, bundle: ctx.bundle, id: 'orchestrator' });
    return { allowed: true, tool: args.tool };
  }
  const { id: selectedRoleId, role } = selectWorkbenchRole(bundle, args.role, { allowTestRoleOnly: ctx.allowTestRoleOnly });
  need(isTopLevelRole(selectedRoleId, role), 'разведчика запускает только назначенный этап');
  if (args.caller && !target.create) inspect(ctx, args.caller, role.name, null, order);
  if (selectedRoleId === 'qa' && bundle.mode === 'work') need(current.issue && current.issueId, 'нет назначения QA');
  available(main, role);
  if (target.create) {
    const creatingIssue = target.projectId === null;
    need(current.create === true, creatingIssue
      ? 'создание уже завершено. Сверьте задачу без повторного создания'
      : 'создание уже завершено. Сверьте проект без повторного создания');
    need(creatingIssue ? selectedRoleId === 'issue' : selectedRoleId === 'idea', creatingIssue
      ? 'создание самостоятельной задачи доступно только Issue'
      : 'создание доступно только Idea');
  }
  if (selectedRoleId === 'issue') need(target.projectId === null, 'роли Issue доступна только самостоятельная задача без проекта');
  if (!target.create && target.projectId === null) {
    need(['qa', 'issue'].includes(selectedRoleId), 'самостоятельная задача без проекта доступна только Issue и QA');
  }
  const { file } = uniqueDefinition(ctx, role.name);
  return { ...assignment(ctx), session: ctx.session, read, name: role.name, definition: file, started: new Date(ctx.started).toISOString(),
    helpers: role.helpers, order: marker + JSON.stringify(order) };
}

export async function productContext(requested, probe = false, {
  waitMs = INITIAL_LINEAR_WAIT_MS,
  pollMs = 80,
  budget,
} = {}) {
  const startedAt = performance.now();
  const totalDeadline = startedAt + PROCESS_BUDGET_MS + waitMs;
  const activeBudget = budget ?? processBudget(totalDeadline);
  let pending, lastError;
  try {
    return sessionContext(requested, probe, activeBudget, { allowInitialLinear: true });
  } catch (error) {
    if ((!error.initialLinearPending && !(error instanceof SyntaxError)) || !error.pendingSession) throw error;
    pending = error.pendingSession;
    lastError = error;
  }
  const waitDeadline = performance.now() + waitMs;
  for (;;) {
    const remaining = waitDeadline - performance.now();
    if (remaining < pollMs) throw lastError;
    await delay(pollMs);
    try {
      readSessionTimeline(pending.file, pending.session, pending.cwd, pending.started, { allowInitialLinear: true });
    } catch (error) {
      if (error.initialLinearPending || error instanceof SyntaxError) {
        if (pending.started === undefined && error.started !== undefined) pending.started = error.started;
        lastError = error;
        if (waitDeadline - performance.now() < pollMs) throw lastError;
        continue;
      }
      throw error;
    }
    // Re-verify process chain, session registration, install state and bundle after the wait.
    const verified = sessionContext(requested, probe, activeBudget);
    if (pending.started !== undefined) need(verified.started === pending.started, 'не подтверждено начало сессии');
    return verified;
  }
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
      const input = values.tool ? JSON.parse(stdinText ?? fs.readFileSync(0, 'utf8')) : null;
      console.log(JSON.stringify(before(ctx, values, input)));
    }
  } catch (error) {
    console.error(['after', 'host'].includes(action) ? error.message : diagnostic(values.role, error, ctx?.bundle.product).message);
    process.exitCode = 1;
  }
}

if (isMain(import.meta.url)) await runWorkbenchCli();

// The isolated transition probe supplies its own verified session context.
export { before, inspect, uniqueDefinition };

// T6 (MONO-993): Launch bans before decision, M3 in-flight review-round holders,
// M2 pack-directory process holders with strict PID+start exemptions and descendant model checks,
// M1 direct-launcher refusal (`launchesClosed`), final verification under locks, atomic decision,
// ordered ban release (Mono halt -> launch.lock -> dispatch.lock per product) with generation check,
// and post-outcome crash/mismatch recovery.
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
  processTable,
  readJson,
  reclaimLock,
  resolvedLocation,
  syncDir,
} from './runtime.mjs';
import {
  inspectBenchRoot,
  isBenchRoot,
  isProcessStillLive,
  readSystemArgv,
} from './verify-pack-state.mjs';
import {
  computePlaceSnapshotSha256,
  evaluateProcessReturn,
  readMonotonicClock,
  readOperation,
  updateOperation,
} from './workbench-operation.mjs';
import {
  claudeReadyDigest,
  monoStateRoot,
  operationPath,
  publicationPath,
  readPublication,
  readRegularFile,
} from './workbench-publication.mjs';
import { finalizeWorkbenchPublication } from './workbench-install.mjs';

const TARGET_PROGRAMS = new Set(['node', 'claude', 'codex']);
const MODEL_PROGRAMS = new Set(['claude', 'codex']);
const ATTEMPT_DIR_RE = /^[A-Z][A-Z0-9]*-\d+-a[1-9][0-9]*$/;
const ATTEMPT_PARSE_RE = /^([A-Z][A-Z0-9]*-\d+)-a([1-9][0-9]*)$/;
const TERMINAL_ROUND_STATUS = new Set(['done', 'refused', 'failed']);
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const normalizeProcStart = value => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';

function readOptionalJson(file) {
  if (!stat(file)?.isFile()) return null;
  try { return readJson(file); } catch { return null; }
}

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

function programNameFrom(token) {
  if (typeof token !== 'string' || !token.trim()) return '';
  const first = token.trim().split(/\s+/u)[0];
  return path.basename(first).replace(/\.exe$/iu, '').toLowerCase();
}

function splitCommandTokens(command) {
  if (typeof command !== 'string' || !command.trim()) return [];
  const tokens = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/u.test(ch)) {
      if (current) { tokens.push(current); current = ''; }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function normalizeFolderTargets(folders = []) {
  const out = new Set();
  for (const raw of folders) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const abs = path.resolve(raw);
    out.add(abs);
    try { out.add(resolvedLocation(abs)); } catch { /* keep abs */ }
  }
  return [...out];
}

function isPathInsideAny(candidate, targets) {
  if (typeof candidate !== 'string' || !candidate) return false;
  const forms = new Set([path.resolve(candidate)]);
  try { forms.add(resolvedLocation(candidate)); } catch { /* ignore */ }
  for (const form of forms) {
    for (const target of targets) {
      if (form === target || form.startsWith(target + path.sep)) return true;
    }
  }
  return false;
}

function hasPathSubstring(text, targets) {
  if (typeof text !== 'string' || !text) return false;
  for (const target of targets) {
    let idx = text.indexOf(target);
    while (idx >= 0) {
      const prev = idx > 0 ? text[idx - 1] : '';
      const next = text[idx + target.length] ?? '';
      const leftOk = !prev || /[\s="'`(,:[{;@]/u.test(prev) || prev === '/' && target.startsWith('/');
      const rightOk = !next || next === path.sep || next === '/' || /[\s="'`),:;\]}]/u.test(next);
      if (leftOk && rightOk) return true;
      idx = text.indexOf(target, idx + 1);
    }
  }
  return false;
}

function stripFileUrl(value) {
  if (typeof value !== 'string') return value;
  if (!value.startsWith('file://')) return value;
  try { return decodeURIComponent(new URL(value).pathname); }
  catch { return value.slice('file://'.length); }
}

function extractEmbeddedStrings(arg) {
  const found = [];
  if (typeof arg !== 'string' || !arg) return found;
  const trimmed = arg.trim();
  // JSON payload (e.g. --mcp-config '{"mcpServers":...}')
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed);
      const walk = node => {
        if (typeof node === 'string') found.push(node);
        else if (Array.isArray(node)) node.forEach(walk);
        else if (node && typeof node === 'object') Object.values(node).forEach(walk);
      };
      walk(parsed);
      return found;
    } catch { /* fall through to regex extraction */ }
  }
  // Quoted strings inside inline code (-e "import('./scripts/foo.mjs')") or flags
  for (const m of arg.matchAll(/["'`]([^"'`]+)["'`]/gu)) {
    if (m[1]) found.push(m[1]);
  }
  // file:// URLs or bare path-like tokens
  for (const m of arg.matchAll(/file:\/\/[^\s"'`),;\]}]+/gu)) {
    if (m[0]) found.push(m[0]);
  }
  return found;
}

function checkCandidatePath(rawCandidate, cwd, targets) {
  if (typeof rawCandidate !== 'string' || !rawCandidate.trim()) return false;
  const cleaned = stripFileUrl(rawCandidate.trim());
  if (hasPathSubstring(cleaned, targets)) return true;
  // Direct absolute or relative path (resolved from cwd, plus symlink resolution via resolvedLocation)
  const looksLikePath = path.isAbsolute(cleaned) || cleaned.startsWith('./') || cleaned.startsWith('../') ||
    cleaned === '.' || cleaned === '..' || cleaned.includes('/') || cleaned.includes(path.sep);
  if (!looksLikePath) return false;
  try {
    const abs = path.isAbsolute(cleaned) ? path.resolve(cleaned) : (cwd ? path.resolve(cwd, cleaned) : null);
    if (abs && isPathInsideAny(abs, targets)) return true;
  } catch { /* ignore invalid path characters */ }
  return false;
}

export function processReferencesFolders(cwd, argv, replacedFolders) {
  const targets = normalizeFolderTargets(replacedFolders);
  if (!targets.length) return false;
  if (cwd && isPathInsideAny(cwd, targets)) return true;
  if (!Array.isArray(argv)) return false;
  for (const rawArg of argv) {
    if (typeof rawArg !== 'string' || !rawArg) continue;
    if (hasPathSubstring(rawArg, targets)) return true;
    if (checkCandidatePath(rawArg, cwd, targets)) return true;
    // Handle --flag=VALUE forms
    const eq = rawArg.indexOf('=');
    if (rawArg.startsWith('-') && eq > 1) {
      const value = rawArg.slice(eq + 1);
      if (hasPathSubstring(value, targets) || checkCandidatePath(value, cwd, targets)) return true;
      for (const embedded of extractEmbeddedStrings(value)) {
        if (checkCandidatePath(embedded, cwd, targets)) return true;
      }
    }
    for (const embedded of extractEmbeddedStrings(rawArg)) {
      if (checkCandidatePath(embedded, cwd, targets)) return true;
    }
  }
  return false;
}

// --- M3: In-flight review rounds (independent of worker liveness) ---

function resolveAttemptPackRoot(productRoot, attemptName) {
  const pinsFile = path.join(productRoot, 'dispatch', attemptName, 'pins.json');
  if (stat(pinsFile)) {
    try {
      const pins = readJson(pinsFile);
      if (typeof pins?.packRoot === 'string' && path.isAbsolute(pins.packRoot)) {
        return { known: true, packRoot: pins.packRoot };
      }
      return { known: false, unreadable: true };
    } catch {
      return { known: false, unreadable: true };
    }
  }
  const collectorFile = path.join(productRoot, 'consumed', attemptName, 'collector.json');
  if (stat(collectorFile)) {
    try {
      const col = readJson(collectorFile);
      if (typeof col?.packRoot === 'string' && path.isAbsolute(col.packRoot)) {
        return { known: true, packRoot: col.packRoot };
      }
    } catch {
      return { known: false, unreadable: true };
    }
  }
  const workersFile = path.join(productRoot, 'workers.json');
  if (stat(workersFile)) {
    try {
      const workers = readJson(workersFile);
      for (const [key, entry] of Object.entries(workers ?? {})) {
        const name = `${entry?.issue ?? key}-a${entry?.attempt}`;
        if (name === attemptName && typeof entry?.packRoot === 'string' && path.isAbsolute(entry.packRoot)) {
          return { known: true, packRoot: entry.packRoot };
        }
      }
    } catch {
      return { known: false, unreadable: true };
    }
  }
  return { known: false, unreadable: false };
}

function createProductAttemptState(productRoot) {
  let loadedWorkers = false, workers = null;
  let loadedAttempts = false, attempts = null;
  let loadedLanded = false, landed = null;
  return {
    getWorkers() {
      if (!loadedWorkers) {
        loadedWorkers = true;
        const data = readOptionalJson(path.join(productRoot, 'workers.json'));
        workers = data && typeof data === 'object' && !Array.isArray(data) ? data : null;
      }
      return workers;
    },
    getAttempts() {
      if (!loadedAttempts) {
        loadedAttempts = true;
        const data = readOptionalJson(path.join(productRoot, 'attempts.json'));
        attempts = data && typeof data === 'object' && !Array.isArray(data) ? data : null;
      }
      return attempts;
    },
    getLanded() {
      if (!loadedLanded) {
        loadedLanded = true;
        landed = new Set();
        const addRecord = rec => {
          if (typeof rec?.issue === 'string' && Number.isInteger(rec?.attempt) && rec.attempt > 0) {
            landed.add(`${rec.issue}-a${rec.attempt}`);
          }
        };
        const pending = readOptionalJson(path.join(productRoot, 'landing/pending-install.json'));
        if (Array.isArray(pending)) pending.forEach(addRecord);
        const installedDir = path.join(productRoot, 'landing/installed');
        if (stat(installedDir)?.isDirectory()) {
          try {
            for (const name of fs.readdirSync(installedDir)) {
              if (!name.endsWith('.json')) continue;
              const batch = readOptionalJson(path.join(installedDir, name));
              if (Array.isArray(batch?.records)) batch.records.forEach(addRecord);
            }
          } catch { /* ignore unreadable installed archive */ }
        }
      }
      return landed;
    },
  };
}

function hasOnlyTerminalRounds(attemptDir) {
  const roundsDir = path.join(attemptDir, 'rounds');
  if (!stat(roundsDir)?.isDirectory()) return false;
  let entries;
  try { entries = fs.readdirSync(roundsDir); }
  catch { return false; }
  const admits = entries.filter(name => /^([1-9][0-9]*)-admit\.json$/.test(name));
  if (!admits.length) return false;
  for (const name of admits) {
    const ordinal = name.slice(0, -'-admit.json'.length);
    const result = readOptionalJson(path.join(roundsDir, `${ordinal}-result.json`));
    if (!result || !TERMINAL_ROUND_STATUS.has(result.status)) return false;
  }
  return true;
}

export function isAttemptClosed(productRoot, attemptName, productState = null) {
  const attemptDir = path.join(productRoot, 'consumed', attemptName);
  if (!stat(attemptDir)?.isDirectory()) return true;
  // Retired attempts (receipt, archive dir, or completed retire plan) are never holders.
  if (stat(path.join(attemptDir, 'retired.json'))) return true;
  if (stat(path.join(attemptDir, 'retired'))?.isDirectory()) return true;
  const retirePlan = readOptionalJson(path.join(attemptDir, 'retire-plan.json'));
  if (retirePlan?.completedAt) return true;

  const parsed = ATTEMPT_PARSE_RE.exec(attemptName);
  if (!parsed) return false;
  const issue = parsed[1];
  const attemptNum = Number(parsed[2]);
  const state = productState ?? createProductAttemptState(productRoot);

  // Superseded by a newer attempt for the same issue.
  const workers = state.getWorkers();
  const activeWorker = workers?.[issue];
  if (activeWorker && Number.isInteger(activeWorker.attempt) && activeWorker.attempt > attemptNum) return true;
  const attempts = state.getAttempts();
  if (attempts && Number.isInteger(attempts[issue]) && attempts[issue] > attemptNum) return true;

  // Already landed in landing/pending-install.json or landing/installed/*.json.
  if (state.getLanded().has(attemptName)) return true;

  // Unregistered consumed attempt whose rounds are all terminal and no collection-running.json remains.
  const isRegistered = Boolean(activeWorker && activeWorker.attempt === attemptNum);
  if (workers !== null && !isRegistered && !stat(path.join(attemptDir, 'collection-running.json')) && hasOnlyTerminalRounds(attemptDir)) {
    return true;
  }

  return false;
}

function normalizeCommandValue(value) {
  if (Array.isArray(value)) return value.map(part => String(part ?? '').trim()).filter(Boolean).join(' ');
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim();
  return '';
}

function sameRecordedStart(row, identity) {
  if (Number.isFinite(identity?.procStartEpoch) && Number.isFinite(row?.procStartEpoch)) {
    return { comparable: true, matched: row.procStartEpoch === identity.procStartEpoch };
  }
  const recStart = normalizeProcStart(identity?.procStart);
  const rowStart = normalizeProcStart(row?.procStart);
  if (recStart && rowStart) {
    return { comparable: true, matched: recStart === rowStart };
  }
  return { comparable: false, matched: false };
}

function sameRecordedCommand(row, identity) {
  const recCmd = normalizeCommandValue(identity?.command ?? identity?.argv);
  if (!recCmd) return { comparable: false, matched: false };
  const rowCmd = normalizeCommandValue(row?.argv) || normalizeCommandValue(row?.command);
  if (!rowCmd) return { comparable: false, matched: false };
  if (rowCmd === recCmd) return { comparable: true, matched: true };
  const recTokens = splitCommandTokens(recCmd);
  const rowTokens = splitCommandTokens(rowCmd);
  if (recTokens.length === 1 || rowTokens.length === 1) {
    const recProg = programNameFrom(recTokens[0] ?? recCmd);
    const rowProg = programNameFrom(rowTokens[0] ?? rowCmd);
    if (recProg && rowProg && recProg === rowProg) {
      return { comparable: true, matched: true };
    }
  }
  return { comparable: true, matched: false };
}

export function isRecordedProcessLive(identity, rows) {
  if (!identity || typeof identity !== 'object') return false;
  if (!Number.isSafeInteger(identity.pid) || identity.pid <= 0) return false;
  if (!Array.isArray(rows)) return false;
  const row = rows.find(r => r && !r.state?.startsWith('Z') && r.pid === identity.pid);
  if (!row) return false;
  const start = sameRecordedStart(row, identity);
  if (start.comparable) return start.matched;
  const cmd = sameRecordedCommand(row, identity);
  if (cmd.comparable) return cmd.matched;
  return false;
}

function createProcessTableReader(readProcessTable) {
  if (typeof readProcessTable === 'function') {
    let loaded = false, rows = null;
    return () => {
      if (!loaded) { rows = readProcessTable(); loaded = true; }
      return rows;
    };
  }
  let rowsNoCmd = null, rowsWithCmd = null;
  return (needCommands = false) => {
    if (needCommands) {
      if (rowsWithCmd === null) rowsWithCmd = processTable({ commands: true, epochs: true });
      return rowsWithCmd;
    }
    if (rowsWithCmd !== null) return rowsWithCmd;
    if (rowsNoCmd === null) rowsNoCmd = processTable({ commands: false, epochs: true });
    return rowsNoCmd;
  };
}

function checkIdentityLive(identity, { isLockTreeDead = lockTreeDead, readProcessTable = null, getRows = null } = {}) {
  if (!identity || typeof identity !== 'object') return { live: false, unknown: false };
  const pid = identity.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return { live: false, unknown: false };

  // Preserve custom test/caller overrides of isLockTreeDead.
  if (isLockTreeDead && isLockTreeDead !== lockTreeDead) {
    const normalized = {
      pid,
      procStart: identity.procStart,
      processGroup: identity.processGroup ?? identity.group,
      ...(identity.gate ? { gate: identity.gate } : {}),
    };
    if (!normalized.procStart) return { live: false, unknown: false };
    try {
      const dead = isLockTreeDead(normalized, readProcessTable ? { processes: readProcessTable() } : undefined);
      return { live: !dead, unknown: false };
    } catch {
      return { live: true, unknown: true };
    }
  }

  let rows;
  try {
    const needCmd = Boolean(identity.command ?? identity.argv ?? identity.gate?.command ?? identity.gate?.argv);
    rows = typeof getRows === 'function'
      ? getRows(needCmd)
      : (readProcessTable ? readProcessTable() : processTable({ commands: needCmd, epochs: true }));
  } catch {
    return { live: true, unknown: true };
  }
  if (!Array.isArray(rows)) return { live: true, unknown: true };
  if (isRecordedProcessLive(identity, rows)) return { live: true, unknown: false };
  if (identity.gate && isRecordedProcessLive(identity.gate, rows)) return { live: true, unknown: false };
  return { live: false, unknown: false };
}

export function inspectAttemptReviewRound(productRoot, attemptName, {
  productName = path.basename(productRoot),
  isLockTreeDead = lockTreeDead,
  readProcessTable = null,
  productState = null,
  getRows = null,
} = {}) {
  const holders = [];
  if (isAttemptClosed(productRoot, attemptName, productState)) return holders;
  const attemptDir = path.join(productRoot, 'consumed', attemptName);
  const rowsReader = getRows ?? createProcessTableReader(readProcessTable);

  const runFile = path.join(attemptDir, 'collection-running.json');
  if (stat(runFile)) {
    let record;
    try {
      record = readJson(runFile);
    } catch {
      holders.push(sanitizeHolder({
        pid: null, procStart: null, program: 'review-round', product: productName, attempt: attemptName,
        source: 'review-round:collection-running', state: 'unknown', reason: 'unreadable collection-running.json',
      }));
      record = null;
    }
    if (record) {
      const entries = [
        ...(record.owner ? [['collector', record.owner]] : []),
        ...(record.gate ? [['gate', record.gate]] : []),
        ...(Array.isArray(record.priorGates) ? record.priorGates.filter(Boolean).map(g => ['gate', g]) : []),
      ];
      for (const [role, id] of entries) {
        const res = checkIdentityLive(id, { isLockTreeDead, readProcessTable, getRows: rowsReader });
        if (res.live) {
          holders.push(sanitizeHolder({
            pid: id.pid ?? null,
            procStart: id.procStart ?? null,
            program: role,
            product: productName,
            attempt: attemptName,
            source: 'review-round:collection-running',
            state: res.unknown ? 'unknown' : 'live',
            reason: `in-flight review round (${role})`,
          }));
        }
      }
    }
  }

  const collectionsDir = path.join(attemptDir, 'collections');
  if (stat(collectionsDir)?.isDirectory()) {
    let names;
    try {
      names = fs.readdirSync(collectionsDir).filter(name => name.endsWith('.json')).sort();
    } catch {
      holders.push(sanitizeHolder({
        pid: null, procStart: null, program: 'review-round', product: productName, attempt: attemptName,
        source: 'review-round:collections', state: 'unknown', reason: 'unreadable collections directory',
      }));
      names = [];
    }
    for (const name of names) {
      const colFile = path.join(collectionsDir, name);
      let col;
      try {
        col = readJson(colFile);
      } catch {
        holders.push(sanitizeHolder({
          pid: null, procStart: null, program: 'review-round', product: productName, attempt: attemptName,
          source: 'review-round:collection', state: 'unknown', reason: `unreadable ${name}`,
        }));
        continue;
      }
      if (col?.gate) {
        const res = checkIdentityLive(col.gate, { isLockTreeDead, readProcessTable, getRows: rowsReader });
        if (res.live) {
          holders.push(sanitizeHolder({
            pid: col.gate.pid ?? null,
            procStart: col.gate.procStart ?? null,
            program: 'gate',
            product: productName,
            attempt: attemptName,
            source: 'review-round:gate',
            state: res.unknown ? 'unknown' : 'live',
            reason: `in-flight review gate (${name})`,
          }));
        }
      }
      for (const rev of Array.isArray(col?.reviewers) ? col.reviewers : []) {
        if (!rev || typeof rev !== 'object') {
          holders.push(sanitizeHolder({
            pid: null, procStart: null, program: 'reviewer', product: productName, attempt: attemptName,
            source: 'review-round:reviewer', state: 'unknown', reason: `invalid reviewer entry (${name})`,
          }));
          continue;
        }
        // If markReviewerStopped already proved the reviewer group empty, always check exact recorded process identity
        // directly (even when a caller passes a custom isLockTreeDead override).
        const res = rev.stoppedAt
          ? checkIdentityLive(rev, { isLockTreeDead: lockTreeDead, readProcessTable, getRows: rowsReader })
          : checkIdentityLive(rev, { isLockTreeDead, readProcessTable, getRows: rowsReader });
        if (res.live) {
          holders.push(sanitizeHolder({
            pid: rev.pid ?? null,
            procStart: rev.procStart ?? null,
            program: rev.engine ?? rev.program ?? 'reviewer',
            product: productName,
            attempt: attemptName,
            source: 'review-round:reviewer',
            state: res.unknown ? 'unknown' : 'live',
            reason: rev.stoppedAt ? `live reviewer (${name})` : `in-flight review role (${name})`,
          }));
        }
      }
    }
  }
  return holders;
}

export function hasInFlightReviewRound(productRoot, attemptName, opts = {}) {
  return inspectAttemptReviewRound(productRoot, attemptName, opts).length > 0;
}

export function findReviewRoundHolders({
  productsRoot,
  replacedFolders = [],
  benchOptions = {},
  isLockTreeDead = lockTreeDead,
  readProcessTable = null,
} = {}) {
  const holders = [];
  if (!productsRoot || !stat(productsRoot)?.isDirectory()) return holders;
  const targets = normalizeFolderTargets(replacedFolders);
  const getRows = createProcessTableReader(readProcessTable);
  let entries;
  try {
    entries = fs.readdirSync(productsRoot, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [sanitizeHolder({
      pid: null, procStart: null, program: 'review-round', product: null,
      source: 'review-round:products-root', state: 'unknown', reason: 'unreadable products root',
    })];
  }
  for (const prod of entries) {
    const productRoot = path.join(productsRoot, prod.name);
    if (isBenchRoot(productRoot) && !inspectBenchRoot(productRoot, benchOptions).active) continue;
    const consumed = path.join(productRoot, 'consumed');
    if (!stat(consumed)?.isDirectory()) continue;
    const productState = createProductAttemptState(productRoot);
    let attempts;
    try {
      attempts = fs.readdirSync(consumed, { withFileTypes: true })
        .filter(e => e.isDirectory() && ATTEMPT_DIR_RE.test(e.name))
        .map(e => e.name)
        .sort();
    } catch {
      holders.push(sanitizeHolder({
        pid: null, procStart: null, program: 'review-round', product: prod.name,
        source: 'review-round:consumed', state: 'unknown', reason: 'unreadable consumed directory',
      }));
      continue;
    }
    for (const attemptName of attempts) {
      if (isAttemptClosed(productRoot, attemptName, productState)) continue;
      if (targets.length) {
        const packInfo = resolveAttemptPackRoot(productRoot, attemptName);
        // Scope strictly by attempt's pinned packRoot before scanning collections: a different pack folder does NOT hold.
        // Missing/unreadable packRoot falls through to inspectAttemptReviewRound (holds only if a round is actually live).
        if (packInfo.known && !isPathInsideAny(packInfo.packRoot, targets)) {
          continue;
        }
      }
      const roundHolders = inspectAttemptReviewRound(productRoot, attemptName, {
        productName: prod.name,
        isLockTreeDead,
        readProcessTable,
        productState,
        getRows,
      });
      if (!roundHolders.length) continue;
      holders.push(...roundHolders);
    }
  }
  return [...new Map(holders.map(h => [canonical(h), h])).values()];
}

// --- M2: Pack-directory process holders with strict PID+start exemptions ---

function scriptBasenameFromArgv(argv) {
  if (!Array.isArray(argv) || argv.length < 2) return '';
  for (let i = 1; i < argv.length; i++) {
    const tok = String(argv[i] ?? '');
    if (!tok) continue;
    if (tok === '--') {
      return argv[i + 1] ? path.basename(String(argv[i + 1])) : '';
    }
    if (tok === '-e' || tok === '--eval' || tok === '-p' || tok === '--print' || tok === '-r' || tok === '--require' || tok === '--import') {
      i++;
      continue;
    }
    if (tok.startsWith('-')) continue;
    return path.basename(tok);
  }
  return '';
}

function collectExemptions({
  productsRoot,
  monoRoot,
  op,
  installLock,
  expectedInstallLockId = null,
  preLock = false,
  benchOptions = {},
  isLockTreeDead = lockTreeDead,
  readProcessTable = null,
}) {
  // Map<pid, Array<{ kind, procStart, script?, product?, attempt? }>>
  const byPid = new Map();
  const add = (pid, entry) => {
    if (!Number.isInteger(pid) || pid <= 0 || typeof entry.procStart !== 'string' || !entry.procStart.trim()) return;
    const list = byPid.get(pid) ?? [];
    list.push(entry);
    byPid.set(pid, list);
  };

  // 1. Installer & its child process: from operation.json + verified pack-install.lock lockId/operationId.
  let lockHolder = null;
  if (installLock && stat(installLock)) {
    try { lockHolder = readJson(installLock); } catch { lockHolder = null; }
  }
  if (op) {
    const lockMatchesRec = rec => {
      if (!lockHolder || lockHolder.operationId !== op.id) return false;
      if (expectedInstallLockId && rec.pid === process.pid) {
        return lockHolder.lockId === expectedInstallLockId && lockHolder.pid === process.pid;
      }
      return lockHolder.pid === rec.pid && Boolean(lockHolder.lockId);
    };
    for (const [kind, rec] of [['installer', op.installer], ['installer-child', op.child]]) {
      if (rec && lockMatchesRec(rec)) {
        add(rec.pid, { kind, procStart: rec.procStart, product: monoRoot ? path.basename(monoRoot) : null });
      }
    }
    // Also exempt the currently executing installer process when it holds expectedInstallLockId for op.id
    // (or during the pre-lock holder scan before pack-install.lock is acquired).
    const selfStart = processStart(process.pid);
    const selfExempted = Boolean(selfStart && (
      (preLock && op.installer?.pid === process.pid && op.installer?.procStart === selfStart) ||
      (lockHolder?.operationId === op.id && lockHolder?.pid === process.pid &&
        (!expectedInstallLockId || lockHolder.lockId === expectedInstallLockId))
    ));
    if (selfExempted) {
      add(process.pid, { kind: 'installer', procStart: selfStart, product: monoRoot ? path.basename(monoRoot) : null });
      // Exempt the verified non-detached CLI wrapper parent (`isolated()` -> `pack-install.mjs`),
      // strictly matched by kernel ppid + exact procStart + script basename `pack-install.mjs`.
      const parentRec = op.installerParent;
      const envParentPid = Number(process.env.MONO_PACK_INSTALL_PARENT);
      const envParentStart = String(process.env.MONO_PACK_INSTALL_PARENT_START ?? '');
      const candParentPid = parentRec?.pid ?? (Number.isSafeInteger(envParentPid) && envParentPid === process.ppid ? envParentPid : null);
      if (Number.isSafeInteger(candParentPid) && candParentPid > 0 && candParentPid === process.ppid) {
        const expectedStart = parentRec?.procStart ?? (envParentStart || null);
        const actualParentStart = processStart(candParentPid);
        if (actualParentStart && expectedStart && actualParentStart === expectedStart) {
          add(candParentPid, {
            kind: 'installer-parent',
            procStart: actualParentStart,
            script: 'pack-install.mjs',
            product: monoRoot ? path.basename(monoRoot) : null,
            skipForeignGroupCheck: true,
          });
        }
      }
    }

    // 2. Temporary agent: from operation.json + its own mark/pulse (matching opId).
    if (op.agent?.pid && op.agent?.procStart) {
      let markOk = false;
      const opDir = op.agent.opDir ?? (monoRoot ? path.join(monoRoot, 'workbench/op', op.id) : null);
      if (opDir) {
        for (const name of ['ready-mark.json', 'pulse.json']) {
          const mf = path.join(opDir, name);
          if (!stat(mf)) continue;
          try {
            const m = readJson(mf);
            if ((m.opId === op.id || name === 'pulse.json') && m.pid === op.agent.pid && m.procStart === op.agent.procStart) {
              markOk = true;
              break;
            }
          } catch { /* ignore */ }
        }
      }
      if (markOk) {
        add(op.agent.pid, { kind: 'agent', procStart: op.agent.procStart, product: monoRoot ? path.basename(monoRoot) : null });
      }
    }
  } else {
    // Legacy non-operation install: the running installer process itself and its verified `isolated()` CLI wrapper parent.
    const selfStart = processStart(process.pid);
    if (selfStart) {
      add(process.pid, { kind: 'installer', procStart: selfStart, product: monoRoot ? path.basename(monoRoot) : null });
      const envParentPid = Number(process.env.MONO_PACK_INSTALL_PARENT);
      const envParentStart = String(process.env.MONO_PACK_INSTALL_PARENT_START ?? '');
      if (Number.isSafeInteger(envParentPid) && envParentPid > 0 && envParentPid === process.ppid && envParentStart) {
        const actualParentStart = processStart(envParentPid);
        if (actualParentStart && actualParentStart === envParentStart) {
          add(envParentPid, {
            kind: 'installer-parent',
            procStart: actualParentStart,
            script: 'pack-install.mjs',
            product: monoRoot ? path.basename(monoRoot) : null,
            skipForeignGroupCheck: true,
          });
        }
      }
    }
  }

  // 3. Product watchers (watcher.json -> watch-workers.mjs) and
  // 4. Idle collectors (consumed/<KEY>-aN/collector.json, NEVER reports/ -> collector.mjs + no active M3 round).
  if (productsRoot && stat(productsRoot)?.isDirectory()) {
    let entries = [];
    try { entries = fs.readdirSync(productsRoot, { withFileTypes: true }).filter(e => e.isDirectory()); }
    catch { entries = []; }
    for (const prod of entries) {
      const productRoot = path.join(productsRoot, prod.name);
      if (isBenchRoot(productRoot) && !inspectBenchRoot(productRoot, benchOptions).active) continue;
      const watcherFile = path.join(productRoot, 'watcher.json');
      if (stat(watcherFile)) {
        try {
          const w = readJson(watcherFile);
          if (Number.isInteger(w?.pid) && w.pid > 0 && typeof w?.procStart === 'string' && w.procStart.trim()) {
            add(w.pid, { kind: 'watcher', procStart: w.procStart, script: 'watch-workers.mjs', product: prod.name });
          }
        } catch { /* unreadable watcher.json gives no exemption */ }
      }
      const consumed = path.join(productRoot, 'consumed');
      if (stat(consumed)?.isDirectory()) {
        const productState = createProductAttemptState(productRoot);
        const getRows = createProcessTableReader(readProcessTable);
        let attempts = [];
        try {
          attempts = fs.readdirSync(consumed, { withFileTypes: true })
            .filter(e => e.isDirectory() && ATTEMPT_DIR_RE.test(e.name))
            .map(e => e.name);
        } catch { attempts = []; }
        for (const attemptName of attempts) {
          if (isAttemptClosed(productRoot, attemptName, productState)) continue;
          const colFile = path.join(consumed, attemptName, 'collector.json');
          if (!stat(colFile)) continue;
          try {
            const col = readJson(colFile);
            if (!Number.isInteger(col?.pid) || col.pid <= 0 || typeof col?.procStart !== 'string' || !col.procStart.trim()) continue;
            // Collector ceases to be exempted as soon as its attempt has an in-flight M3 review round.
            if (hasInFlightReviewRound(productRoot, attemptName, { productName: prod.name, isLockTreeDead, readProcessTable, productState, getRows })) {
              continue;
            }
            add(col.pid, {
              kind: 'idle-collector',
              procStart: col.procStart,
              script: 'collector.mjs',
              product: prod.name,
              attempt: attemptName,
            });
          } catch { /* unreadable collector.json gives no exemption */ }
        }
      }
    }
  }
  return byPid;
}

function resolveArgvForHolders(rows, { processes, readArgv, usingRealHost = false }) {
  if (typeof readArgv === 'function') {
    const loaded = readArgv(rows);
    return loaded instanceof Map ? loaded : new Map(Object.entries(loaded ?? {}).map(([k, v]) => [Number(k), v]));
  }
  if (usingRealHost || processes === processTable) return readSystemArgv(rows);
  const map = new Map();
  for (const row of rows) {
    if (!Number.isSafeInteger(row?.pid) || row.pid <= 0) continue;
    if (Array.isArray(row.argv)) map.set(row.pid, row.argv);
    else if (typeof row.command === 'string' && row.command.trim()) map.set(row.pid, splitCommandTokens(row.command));
  }
  return map;
}

export function findPackDirectoryHolders({
  replacedFolders = [],
  productsRoot = null,
  monoRoot = null,
  op = null,
  installLock = null,
  expectedInstallLockId = null,
  preLock = false,
  processes = processTable,
  usingRealHost: usingRealHostOpt = undefined,
  readArgv = null,
  cwdOf = null,
  isLive = isProcessStillLive,
  isLockTreeDead = lockTreeDead,
  benchOptions = {},
} = {}) {
  const targets = normalizeFolderTargets(replacedFolders);
  if (!targets.length) return [];

  let rawRows;
  try { rawRows = processes(); }
  catch (error) {
    return [sanitizeHolder({
      pid: null, procStart: null, program: 'unknown', product: null,
      source: 'pack-dir:process-table', state: 'unknown', reason: `process table unavailable: ${error.message}`,
    })];
  }
  if (!Array.isArray(rawRows)) {
    return [sanitizeHolder({
      pid: null, procStart: null, program: 'unknown', product: null,
      source: 'pack-dir:process-table', state: 'unknown', reason: 'process table unavailable',
    })];
  }

  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const rows = rawRows.filter(row =>
    row && !row.state?.startsWith('Z') &&
    (uid === null || row.uid === undefined || row.uid === uid),
  );

  const usingRealHost = usingRealHostOpt !== undefined
    ? Boolean(usingRealHostOpt)
    : (processes === processTable && !readArgv);

  let argvMap;
  try { argvMap = resolveArgvForHolders(rows, { processes, readArgv, usingRealHost }); }
  catch (error) {
    return [sanitizeHolder({
      pid: null, procStart: null, program: 'unknown', product: null,
      source: 'pack-dir:argv', state: 'unknown', reason: `process argv unavailable: ${error.message}`,
    })];
  }

  const readProcessTable = () => rows;
  const exemptions = collectExemptions({
    productsRoot,
    monoRoot,
    op,
    installLock,
    expectedInstallLockId,
    preLock,
    benchOptions,
    isLockTreeDead,
    readProcessTable,
  });

  // Identify exact exempted rows (single PID + exact procStart + required script condition).
  const exemptedRows = new Map(); // pid -> { row, meta }
  for (const row of rows) {
    const candidates = exemptions.get(row.pid);
    if (!candidates?.length) continue;
    if (!row.procStart) continue;
    const argv = argvMap.get(row.pid) ?? (row.pid === process.pid ? process.argv : null);
    for (const meta of candidates) {
      if (meta.procStart !== row.procStart) continue;
      if (meta.script) {
        if (!Array.isArray(argv) || scriptBasenameFromArgv(argv) !== meta.script) continue;
      }
      exemptedRows.set(row.pid, { row, meta });
      break;
    }
  }

  const holders = [];

  // Anti-hiding check #2: ANY live claude or codex among descendants OR process group of ANY exempted process
  // is ALWAYS a holder — even if the replaced pack path does NOT appear in its cwd or argv!
  const childrenByPpid = new Map();
  for (const row of rows) {
    if (!Number.isInteger(row.ppid)) continue;
    const list = childrenByPpid.get(row.ppid) ?? [];
    list.push(row);
    childrenByPpid.set(row.ppid, list);
  }
  const seenDescendantModelPids = new Set();
  for (const { row: exRow, meta } of exemptedRows.values()) {
    const related = new Map();
    const queue = [exRow.pid];
    const visited = new Set([exRow.pid]);
    while (queue.length) {
      const parentPid = queue.shift();
      for (const child of childrenByPpid.get(parentPid) ?? []) {
        if (visited.has(child.pid)) continue;
        visited.add(child.pid);
        related.set(child.pid, child);
        queue.push(child.pid);
      }
    }
    const checkGroup = !meta.skipForeignGroupCheck || exRow.group === exRow.pid;
    if (checkGroup && Number.isInteger(exRow.group) && exRow.group > 0) {
      for (const peer of rows) {
        if (peer.pid !== exRow.pid && peer.group === exRow.group) {
          related.set(peer.pid, peer);
        }
      }
    }
    for (const cand of related.values()) {
      if (seenDescendantModelPids.has(cand.pid)) continue;
      const candArgv = argvMap.get(cand.pid);
      const prog = programNameFrom(candArgv?.[0] ?? cand.command);
      if (!MODEL_PROGRAMS.has(prog)) continue;
      seenDescendantModelPids.add(cand.pid);
      holders.push(sanitizeHolder({
        pid: cand.pid,
        procStart: cand.procStart ?? null,
        program: prog,
        product: meta.product ?? null,
        source: `exempted-descendant-model:${meta.kind}`,
        state: 'live',
        reason: `live ${prog} in ${meta.kind} descendants or process group`,
      }));
    }
  }

  // Scan every non-exempted process (children/descendants/group of exempted PIDs are checked individually here too!).
  for (const row of rows) {
    if (exemptedRows.has(row.pid)) continue;
    if (seenDescendantModelPids.has(row.pid)) continue;
    const argv = argvMap.get(row.pid);
    const cmdProgram = programNameFrom(row.command);
    if (!Array.isArray(argv) || !argv.length) {
      // Missing/unreadable argv: if process vanished mid-scan, skip; if still alive and target/unknown program, fail closed!
      if (usingRealHost && !isLive(row)) continue;
      if (!cmdProgram || TARGET_PROGRAMS.has(cmdProgram)) {
        holders.push(sanitizeHolder({
          pid: row.pid,
          procStart: row.procStart ?? null,
          program: cmdProgram || 'unknown',
          product: null,
          source: 'pack-dir:unknown-argv',
          state: 'unknown',
          reason: 'process arguments unavailable for live process',
        }));
      }
      continue;
    }

    const program = programNameFrom(argv[0]) || cmdProgram;
    if (!TARGET_PROGRAMS.has(program)) continue;

    // Missing procStart on target program: check if it references folder or fail closed on unknown telemetry.
    let cwd = null;
    try {
      if (typeof cwdOf === 'function') cwd = cwdOf(row.pid);
      else if (typeof row.cwd === 'string') cwd = row.cwd;
    } catch {
      cwd = null;
    }

    const missingStart = usingRealHost ? !row.procStart : (Object.hasOwn(row, 'procStart') && !row.procStart);
    if (missingStart) {
      if (!usingRealHost || isLive(row)) {
        holders.push(sanitizeHolder({
          pid: row.pid,
          procStart: null,
          program,
          product: null,
          source: 'pack-dir:unknown-start',
          state: 'unknown',
          reason: 'process start time unavailable',
        }));
      }
      continue;
    }

    const requireCwd = usingRealHost || typeof cwdOf === 'function' || Object.hasOwn(row, 'cwd');
    if (!cwd) {
      if (requireCwd) {
        if (!usingRealHost || isLive(row)) {
          holders.push(sanitizeHolder({
            pid: row.pid,
            procStart: row.procStart,
            program,
            product: null,
            source: 'pack-dir:unknown-cwd',
            state: 'unknown',
            reason: 'process working directory unavailable',
          }));
        }
        continue;
      }
      if (processReferencesFolders('', argv, targets)) {
        holders.push(sanitizeHolder({
          pid: row.pid,
          procStart: row.procStart,
          program,
          product: null,
          source: 'pack-dir:process',
          state: 'live',
          reason: 'process working directory or argument references replaced pack folder',
        }));
      }
      continue;
    }

    if (processReferencesFolders(cwd, argv, targets)) {
      holders.push(sanitizeHolder({
        pid: row.pid,
        procStart: row.procStart,
        program,
        product: null,
        source: 'pack-dir:process',
        state: 'live',
        reason: 'process working directory or argument references replaced pack folder',
      }));
    }
  }

  return [...new Map(holders.map(h => [canonical(h), h])).values()];
}

// --- M1: Direct model launcher refusal (`launchesClosed`) ---

function collectOpPackRoots(op) {
  const list = [];
  if (Array.isArray(op?.replacedPackRoots)) list.push(...op.replacedPackRoots);
  if (op?.packRoots && typeof op.packRoots === 'object') list.push(...Object.values(op.packRoots));
  if (op?.rollbackIntent?.priorPackRoots && typeof op.rollbackIntent.priorPackRoots === 'object') {
    list.push(...Object.values(op.rollbackIntent.priorPackRoots));
  }
  if (op?.preOpPlacesSha256 && typeof op.preOpPlacesSha256 === 'object') {
    list.push(...Object.keys(op.preOpPlacesSha256));
  }
  return normalizeFolderTargets(list);
}

function packRootMatchesOperation(packRoot, op) {
  const opRoots = collectOpPackRoots(op);
  if (!opRoots.length) return true; // fail-closed when launchesClosed is set without explicit place list
  if (typeof packRoot !== 'string' || !packRoot.trim()) return true;
  const callerForms = normalizeFolderTargets([packRoot]);
  for (const cf of callerForms) {
    for (const target of opRoots) {
      if (cf === target || cf.startsWith(target + path.sep) || target.startsWith(cf + path.sep)) {
        return true;
      }
    }
  }
  return false;
}

export function checkDirectLaunchAllowed({
  packRoot = path.resolve(import.meta.dirname, '..'),
  root = process.env.MONO_WORKBENCH_STATE_ROOT || null,
  home = process.env.HOME || os.homedir(),
  currentBootUuid: bootUuidOverride = undefined,
  isLockTreeDead = undefined,
  checkLaunchdJob = undefined,
  verifyPlace = undefined,
} = {}) {
  const wbRoot = root ? path.resolve(root) : monoStateRoot(home);
  const opFile = operationPath(wbRoot);
  const st = stat(opFile);
  if (!st) return { allowed: true, reason: null };
  // File exists but is not a readable regular JSON object -> fail closed!
  if (!st.isFile() || st.isSymbolicLink()) {
    return { allowed: false, reason: 'установка ещё не завершена' };
  }
  let op;
  try {
    op = JSON.parse(fs.readFileSync(opFile, 'utf8'));
  } catch {
    return { allowed: false, reason: 'установка ещё не завершена' };
  }
  if (!op || typeof op !== 'object' || Array.isArray(op)) {
    return { allowed: false, reason: 'установка ещё не завершена' };
  }
  if (op.open !== true) return { allowed: true, reason: null };
  // While waiting for busy U5 chats before locks, launchesClosed is false -> launches stay allowed.
  if (op.launchesClosed !== true) return { allowed: true, reason: null };
  // After outcome is recorded (and bans have not been restored on post-outcome mismatch), launches are open.
  if ((op.outcome === 'installed' || op.outcome === 'rolled-back') && op.bansRestored !== true) {
    return { allowed: true, reason: null };
  }
  // Unrelated packRoot outside the operation's places is not blocked.
  if (!packRootMatchesOperation(packRoot, op)) {
    return { allowed: true, reason: null };
  }
  // Honor T5 «Возврат процесса» (read-only dead-operation recovery before readyAt):
  const pr = evaluateProcessReturn(wbRoot, {
    home,
    ...(bootUuidOverride !== undefined ? { currentBootUuid: bootUuidOverride } : {}),
    ...(isLockTreeDead !== undefined ? { isLockTreeDead } : {}),
    ...(checkLaunchdJob !== undefined ? { checkLaunchdJob } : {}),
    ...(verifyPlace !== undefined ? { verifyPlace } : {}),
  });
  if (pr.applies && !pr.hasReadyAt) {
    if (pr.allowAction) return { allowed: true, processReturn: true, reason: null };
    return { allowed: false, reason: 'установка ещё не завершена: место не сверено, нужен Deploy' };
  }
  return { allowed: false, reason: 'установка ещё не завершена', operationId: op.id };
}

export function assertDirectLaunchAllowed(options = {}) {
  const res = checkDirectLaunchAllowed(options);
  if (!res.allowed) {
    const err = new Error(res.reason || 'установка ещё не завершена');
    err.code = 'EINSTALLCLOSED';
    throw err;
  }
  return res;
}

// --- Final Verification Under Locks, Atomic Decision, Ordered Ban Release & Recovery ---

function shaOfRegularFile(file) {
  const raw = readRegularFile(file);
  return raw === null ? null : sha(raw);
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

  // 1e. Verify Mono halt (unless already released in post-decision resume).
  if (controlFile && !releasedBans?.monoControl) {
    const ctrlRaw = readRegularFile(controlFile);
    if (ctrlRaw === null) {
      return { ok: false, mismatch: true, mismatchTarget: 'control', reason: 'отсутствует control.json Mono' };
    }
    let ctrl;
    try { ctrl = JSON.parse(ctrlRaw); }
    catch {
      return { ok: false, mismatch: true, mismatchTarget: 'control', reason: 'не читается control.json Mono' };
    }
    if (ctrl.halt !== true) {
      return { ok: false, mismatch: true, mismatchTarget: 'control', reason: 'снят halt в control.json Mono до исхода' };
    }
    if (expectedControl && canonical(ctrl) !== canonical(expectedControl)) {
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
export async function releaseBansInOrder({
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
export function restoreReleasedBansOnMismatch({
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
  const anyBanReleased = Boolean(releasedBans.monoControl) || Object.values(releasedBans.locks ?? {}).some(Boolean);

  // Re-verify files & records (and remaining standing bans) against recorded decision!
  // Note: after decision, do NOT block on holders when all files match (released products may be running normally);
  // holders are ONLY re-checked if a mismatch occurred after partial releases!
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
    controlFile: savedControl ? controlFile : null,
    expectedLocks: decisionLocks,
    releasedBans,
    installLock,
    expectedInstallLockId,
    checkHolders: null, // normal work may already be running on verified places after partial releases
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

  // Release ONLY remaining unreleased bans in strict order.
  const relRes = await releaseBansInOrder({
    root,
    opId,
    expectedPubNumber,
    expectedAttempt,
    installLock,
    expectedInstallLockId,
    controlFile,
    savedControl,
    locksToRelease: decisionLocks,
    onBeforeStep,
    onAfterStep,
  });
  if (!relRes.ok) {
    return { ...relRes, ok: false };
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
  const readyClk = readMonotonicClock({ readClock });
  updateOperation(root, opId, draft => {
    draft.readyAt = readyAtIso;
    draft.readyClock = readyClk.ok ? readyClk.reading : null;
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
    atomicJson(expectedProgressFile, prog);
    const progBack = readJson(expectedProgressFile);
    if (progBack.outcome !== op.outcome) {
      return { ok: false, reason: 'не подтверждено обратное чтение outcome журнала тега' };
    }
    if (typeof onAfterStep === 'function') await onAfterStep({ step: 'write-progress-outcome' });
  }

  const finalPlaces = Array.isArray(op.places) && op.places.length
    ? op.places
    : (expectedProgressFile && stat(expectedProgressFile) ? (readJson(expectedProgressFile).places ?? []) : []);
  return { ok: true, readyAt: readyAtIso, publication, outcome: op.outcome, places: finalPlaces };
}

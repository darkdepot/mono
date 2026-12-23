#!/usr/bin/env node
// MONO-848: orchestrator waits with generous awake-clock deadlines, append-only sequenced events.jsonl,
// report-end completion markers for in-session agents, wrapped command waits (run), and bounded until.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { atomicJson, isMain, readJson, syncDir, withLockSync } from "../runtime.mjs";
import { packDefaults } from "../settings.mjs";
import { awakeWindow, createAwakeDeadlineChecker, powerEvents } from "../qa-sleep.mjs";
import { commandFlags, allowedFlags } from "./command-state.mjs";

export const REPORT_END_MARKER = "<!-- mono:report-end -->";
export const KNOWN_WAIT_KINDS = Object.freeze(["helper", "agent", "ci", "qa", "live-run", "other"]);

const SIGNAL_NUMBERS = Object.freeze({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15, SIGKILL: 9 });

const FALLBACK_WAITS = Object.freeze({
  helperSec: 2100,
  agentSec: 3600,
  ciSec: 3600,
  qaSec: 5400,
  liveRunSec: 3600,
  defaultSec: 3600,
  untilMaxSec: 300,
});

const KIND_DEFAULT_KEY = Object.freeze({
  helper: "helperSec",
  agent: "agentSec",
  ci: "ciSec",
  qa: "qaSec",
  "live-run": "liveRunSec",
  other: "defaultSec",
});

export class WaitError extends Error {}

export function waitDefaults(packRoot) {
  try {
    const raw = packDefaults(packRoot)?.waits;
    if (raw && typeof raw === "object") return { ...FALLBACK_WAITS, ...raw };
  } catch {}
  return { ...FALLBACK_WAITS };
}

export function defaultWaitTimeoutSec(kind, packRoot) {
  const defaults = waitDefaults(packRoot);
  const key = KIND_DEFAULT_KEY[kind] ?? "defaultSec";
  const value = defaults[key] ?? defaults.defaultSec;
  return Number.isFinite(value) && value > 0 ? value : FALLBACK_WAITS.defaultSec;
}

export const waitsFile = root => path.join(root, "waits.json");
export const waitsLockFile = root => path.join(root, "waits.lock");
export const eventsFile = root => path.join(root, "events.jsonl");
export const eventsLockFile = root => path.join(root, "events.lock");

function requireRoot(root) {
  if (!path.isAbsolute(root ?? "")) throw new WaitError("absolute --root required");
}

function withWaitLock(file, action, options = {}) {
  return withLockSync(file, action, { reclaimDead: true, waitMs: 30_000, ...options });
}

function requireKind(kind) {
  if (typeof kind !== "string" || !kind.trim() || /[\s\r\n]/.test(kind)) {
    throw new WaitError("non-empty wait kind without whitespace required");
  }
}

function requireId(id) {
  if (typeof id !== "string" || !id.trim() || /[\s\r\n]/.test(id)) {
    throw new WaitError("non-empty wait id without whitespace required");
  }
}

function parsePositiveSec(value, label) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) throw new WaitError(`${label} must be a positive number`);
  return Math.ceil(num);
}

export function reportHasEndMarker(reportPath) {
  if (typeof reportPath !== "string" || !reportPath) return false;
  try {
    const stat = fs.statSync(reportPath);
    if (!stat.isFile()) return false;
    const content = fs.readFileSync(reportPath, "utf8");
    const lines = content.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    return lines.length > 0 && lines.at(-1) === REPORT_END_MARKER;
  } catch {
    return false;
  }
}

export function readWaits(root) {
  const file = waitsFile(root);
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = readJson(file);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed.waits && typeof parsed.waits === "object" && !Array.isArray(parsed.waits)
        ? parsed.waits
        : {};
    }
  } catch {}
  return {};
}

function writeWaitsUnlocked(root, waits) {
  atomicJson(waitsFile(root), { schemaVersion: 1, waits });
}

function parseEventLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let parsed = null;
  try { parsed = JSON.parse(trimmed); }
  catch {
    // Recover if a prior crash left a torn prefix glued before a valid JSON event object.
    const idx = trimmed.lastIndexOf('{"seq":');
    if (idx > 0) {
      try { parsed = JSON.parse(trimmed.slice(idx)); } catch { parsed = null; }
    }
  }
  if (!parsed || typeof parsed !== "object" || !Number.isSafeInteger(parsed.seq)) return null;
  return parsed;
}

export function readEvents(root, { since = 0 } = {}) {
  const file = eventsFile(root);
  const sinceSeq = Number.isSafeInteger(since) && since >= 0 ? since : 0;
  if (!fs.existsSync(file)) return { lastSeq: 0, events: [] };
  const events = [];
  let lastSeq = 0;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const parsed = parseEventLine(line);
    if (!parsed) continue;
    if (parsed.seq > lastSeq) lastSeq = parsed.seq;
    if (parsed.seq > sinceSeq) events.push(parsed);
  }
  return { lastSeq, events };
}

function readLastEventSeq(root) {
  const file = eventsFile(root);
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return 0;
    const windowBytes = Math.min(stat.size, 64 * 1024);
    const buf = Buffer.alloc(windowBytes);
    const bytesRead = fs.readSync(fd, buf, 0, windowBytes, stat.size - windowBytes);
    const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const parsed = parseEventLine(lines[i]);
      if (parsed) return parsed.seq;
    }
    if (windowBytes === stat.size) return 0;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return readEvents(root, { since: 0 }).lastSeq;
}

const EVENTS_HASH_WINDOW_BYTES = 4096;

function hashFileSlice(fd, offset, length) {
  if (length <= 0) return null;
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = fs.readSync(fd, buf, got, length - got, offset + got);
    if (!n) return null;
    got += n;
  }
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function createIncrementalEventsReader(root, sinceSeq) {
  const file = eventsFile(root);
  const emptyCursor = () => ({
    dev: null,
    ino: null,
    birthtimeNs: null,
    mtimeNs: null,
    offset: 0,
    lastSeq: 0,
    prefixLen: 0,
    prefixHash: null,
    tailOffset: 0,
    tailLen: 0,
    tailHash: null,
  });
  let cursor = emptyCursor();
  return () => {
    let fd;
    try {
      fd = fs.openSync(file, "r");
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile()) return { lastSeq: cursor.lastSeq, events: [] };
      const size = Number(stat.size);
      let sameFile = cursor.dev === stat.dev &&
        cursor.ino === stat.ino &&
        cursor.birthtimeNs === stat.birthtimeNs &&
        size >= cursor.offset;
      if (sameFile && size === cursor.offset && stat.mtimeNs !== cursor.mtimeNs) {
        sameFile = false;
      }
      if (sameFile && cursor.offset > 0) {
        const prefixOk = cursor.prefixLen === 0 ||
          hashFileSlice(fd, 0, cursor.prefixLen) === cursor.prefixHash;
        const tailOk = cursor.tailLen === 0 ||
          hashFileSlice(fd, cursor.tailOffset, cursor.tailLen) === cursor.tailHash;
        if (!prefixOk || !tailOk) sameFile = false;
      }
      if (sameFile && size === cursor.offset) {
        return { lastSeq: cursor.lastSeq, events: [] };
      }
      if (!sameFile) {
        cursor = {
          ...emptyCursor(),
          dev: stat.dev,
          ino: stat.ino,
          birthtimeNs: stat.birthtimeNs,
          mtimeNs: stat.mtimeNs,
        };
      }
      const length = size - cursor.offset;
      const buf = Buffer.alloc(length);
      let received = 0;
      while (received < length) {
        const count = fs.readSync(fd, buf, received, length - received, cursor.offset + received);
        if (!count) break;
        received += count;
      }
      const chunk = buf.subarray(0, received);
      const lastNewline = chunk.lastIndexOf(0x0a);
      const completeBytes = lastNewline >= 0 ? lastNewline + 1 : 0;
      const events = [];
      let lastSeq = cursor.lastSeq;
      if (completeBytes > 0) {
        for (const line of chunk.subarray(0, completeBytes).toString("utf8").split("\n")) {
          const parsed = parseEventLine(line);
          if (!parsed) continue;
          if (parsed.seq > lastSeq) lastSeq = parsed.seq;
          if (parsed.seq > sinceSeq) events.push(parsed);
        }
        cursor.offset += completeBytes;
        cursor.lastSeq = lastSeq;
        cursor.mtimeNs = stat.mtimeNs;
        cursor.prefixLen = Math.min(cursor.offset, EVENTS_HASH_WINDOW_BYTES);
        cursor.prefixHash = hashFileSlice(fd, 0, cursor.prefixLen);
        cursor.tailLen = cursor.offset > cursor.prefixLen ? Math.min(cursor.offset, EVENTS_HASH_WINDOW_BYTES) : 0;
        cursor.tailOffset = cursor.tailLen > 0 ? cursor.offset - cursor.tailLen : 0;
        cursor.tailHash = cursor.tailLen > 0 ? hashFileSlice(fd, cursor.tailOffset, cursor.tailLen) : null;
      }
      if (received > completeBytes) {
        const trailing = parseEventLine(chunk.subarray(completeBytes, received).toString("utf8"));
        if (trailing) {
          if (trailing.seq > lastSeq) lastSeq = trailing.seq;
          if (trailing.seq > sinceSeq) events.push(trailing);
        }
      }
      return { lastSeq, events };
    } catch (error) {
      if (error?.code === "ENOENT") {
        cursor = emptyCursor();
        return { lastSeq: 0, events: [] };
      }
      return readEvents(root, { since: sinceSeq });
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  };
}

function needsLeadingNewline(file) {
  let fd;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0) return false;
    fd = fs.openSync(file, "r");
    const lastByte = Buffer.alloc(1);
    const bytesRead = fs.readSync(fd, lastByte, 0, 1, stat.size - 1);
    return bytesRead === 1 && lastByte[0] !== 0x0a;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function appendEvents(root, entries, { nonBlocking = false } = {}) {
  requireRoot(root);
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const lockOpts = nonBlocking ? { waitMs: 0 } : {};
  return withWaitLock(eventsLockFile(root), () => {
    const file = eventsFile(root);
    let lastSeq = readLastEventSeq(root);
    const records = entries.map(({ event, target = "-", detail = "", nowMs = Date.now() }) => {
      lastSeq += 1;
      const at = new Date(nowMs).toISOString();
      const line = `${at} EVENT:${event} ${target} ${detail}`.trimEnd();
      return { seq: lastSeq, at, event, target, detail, line };
    });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const prefix = needsLeadingNewline(file) ? "\n" : "";
    const fd = fs.openSync(file, "a", 0o600);
    try {
      fs.writeSync(fd, prefix + records.map(record => JSON.stringify(record)).join("\n") + "\n");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try { syncDir(path.dirname(file)); } catch {}
    return records;
  }, lockOpts);
}

export function appendEvent(root, entry) {
  return appendEvents(root, [entry])[0];
}

// Advisory watcher pulse check (AGENTS.md: no new refusal gate; warn only).
export function watcherPulseWarning(root, nowMs = Date.now()) {
  const file = path.join(root, "watcher.json");
  if (!fs.existsSync(file)) {
    return `advisory: watcher pulse missing (${file}); start watch-workers.mjs so deadlines wake automatically`;
  }
  try {
    const pulse = readJson(file);
    const beatMs = Date.parse(pulse?.beatAt);
    const maxAgeSec = Math.max((Number(pulse?.intervalSec) || 15) * 3, 90);
    if (!Number.isFinite(beatMs) || nowMs - beatMs > maxAgeSec * 1000) {
      return `advisory: watcher pulse is stale (${pulse?.beatAt ?? "unknown"}); check watch-workers.mjs`;
    }
    if (Number.isInteger(pulse?.pid) && pulse.pid > 0) {
      try { process.kill(pulse.pid, 0); }
      catch (error) {
        if (error.code !== "EPERM") {
          return `advisory: watcher pid ${pulse.pid} is not running; restart watch-workers.mjs`;
        }
      }
    }
  } catch {
    return `advisory: watcher pulse unreadable (${file}); check watch-workers.mjs`;
  }
  return null;
}

export function agentReportInstruction(reportPath) {
  return `Запиши отчёт в ${reportPath} и заверши файл строкой ${REPORT_END_MARKER}`;
}

export function openWait({
  root,
  kind,
  id,
  timeoutSec = null,
  reportPath = null,
  note = null,
  nowMs = Date.now(),
  packRoot,
} = {}) {
  requireRoot(root);
  requireKind(kind);
  requireId(id);
  const resolvedTimeout = timeoutSec !== null && timeoutSec !== undefined
    ? parsePositiveSec(timeoutSec, "--timeout-sec")
    : defaultWaitTimeoutSec(kind, packRoot);
  if (reportPath !== null && reportPath !== undefined && (typeof reportPath !== "string" || !reportPath.trim())) {
    throw new WaitError("--report must be a non-empty file path");
  }
  const resolvedReport = reportPath ? path.resolve(reportPath) : null;
  const warning = watcherPulseWarning(root, nowMs);
  const wait = withWaitLock(waitsLockFile(root), () => {
    const waits = readWaits(root);
    const prevGeneration = Number.isSafeInteger(waits[id]?.generation) && waits[id].generation > 0
      ? waits[id].generation
      : (Object.hasOwn(waits, id) ? 1 : 0);
    const next = {
      id,
      kind,
      generation: prevGeneration + 1,
      openedAt: new Date(nowMs).toISOString(),
      timeoutSec: resolvedTimeout,
      reportPath: resolvedReport,
      note: typeof note === "string" && note.trim() ? note.trim() : null,
      status: "open",
      closedAt: null,
      closeReason: null,
      deadlineEmittedAt: null,
    };
    waits[id] = next;
    writeWaitsUnlocked(root, waits);
    return next;
  });
  const agentInstruction = resolvedReport ? agentReportInstruction(resolvedReport) : null;
  return { wait, warning, agentInstruction };
}

export function closeWait({ root, id, reason = "closed", nowMs = Date.now() } = {}) {
  requireRoot(root);
  requireId(id);
  return withWaitLock(waitsLockFile(root), () => {
    const waits = readWaits(root);
    if (!Object.hasOwn(waits, id)) throw new WaitError(`wait "${id}" not found in waits.json`);
    const updated = {
      ...waits[id],
      status: "closed",
      closedAt: new Date(nowMs).toISOString(),
      closeReason: typeof reason === "string" && reason.trim() ? reason.trim() : "closed",
    };
    waits[id] = updated;
    writeWaitsUnlocked(root, waits);
    return updated;
  });
}

export function extendWait({ root, id, addSec = null, timeoutSec = null, nowMs = Date.now() } = {}) {
  requireRoot(root);
  requireId(id);
  if (addSec === null && timeoutSec === null) {
    throw new WaitError("extend requires --add-sec <N> or --timeout-sec <N>");
  }
  return withWaitLock(waitsLockFile(root), () => {
    const waits = readWaits(root);
    if (!Object.hasOwn(waits, id)) throw new WaitError(`wait "${id}" not found in waits.json`);
    const current = waits[id];
    if (current.status !== "open") throw new WaitError(`wait "${id}" is already closed`);
    const nextTimeout = timeoutSec !== null
      ? parsePositiveSec(timeoutSec, "--timeout-sec")
      : current.timeoutSec + parsePositiveSec(addSec, "--add-sec");
    const nextGeneration = (Number.isSafeInteger(current.generation) && current.generation > 0 ? current.generation : 1) + 1;
    const updated = {
      ...current,
      generation: nextGeneration,
      timeoutSec: nextTimeout,
      extendedAt: new Date(nowMs).toISOString(),
      deadlineEmittedAt: null,
    };
    waits[id] = updated;
    writeWaitsUnlocked(root, waits);
    return updated;
  });
}

export function openWaitsSummary(root) {
  const waits = readWaits(root);
  return Object.values(waits)
    .filter(item => item?.status === "open")
    .map(({ id, kind, openedAt, timeoutSec, reportPath, deadlineEmittedAt, note }) => ({
      id, kind, openedAt, timeoutSec, reportPath, deadlineEmittedAt, note,
    }));
}

export function eventsSummary({ root, since = 0 } = {}) {
  requireRoot(root);
  const { lastSeq, events } = readEvents(root, { since });
  return { since, lastSeq, events, openWaits: openWaitsSummary(root) };
}

export async function untilEvent({
  root,
  since = 0,
  timeoutSec = null,
  pollMs = 200,
  now = Date.now,
  power = powerEvents,
  packRoot,
} = {}) {
  requireRoot(root);
  const defaults = waitDefaults(packRoot);
  const defaultSec = defaults.untilMaxSec ?? FALLBACK_WAITS.untilMaxSec;
  const boundedSec = timeoutSec !== null && timeoutSec !== undefined
    ? parsePositiveSec(timeoutSec, "--timeout-sec")
    : defaultSec;
  const startMs = now();
  const limitMs = boundedSec * 1000;
  const sinceSeq = Number.isSafeInteger(since) && since >= 0 ? since : 0;
  const readNewEvents = createIncrementalEventsReader(root, sinceSeq);
  const deadline = createAwakeDeadlineChecker({ limitMs, power });
  while (true) {
    const { lastSeq, events } = readNewEvents();
    if (events.length > 0) {
      return { reason: "event", since, lastSeq, events, openWaits: openWaitsSummary(root) };
    }
    const currentMs = now();
    const check = deadline.check(startMs, currentMs);
    if (check.reached) {
      return { reason: "deadline", since, lastSeq, events: [], openWaits: openWaitsSummary(root), elapsed: check.awake.text };
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, 1000)));
  }
}

export async function runWait({
  root,
  kind,
  id,
  timeoutSec = null,
  note = null,
  command,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  stdio = "inherit",
  killGraceMs = 3000,
  packRoot,
} = {}) {
  requireRoot(root);
  requireKind(kind);
  requireId(id);
  if (typeof command !== "string" || !command.trim()) throw new WaitError("command after -- is required");
  const { wait, warning } = openWait({ root, kind, id, timeoutSec, note, packRoot });
  const outcome = await new Promise(resolve => {
    const detached = process.platform !== "win32";
    const child = spawn(command, args, { cwd, env, stdio, detached });
    const pgid = detached ? child.pid : null;
    let settled = false;
    let childExited = false;
    let childOutcome = null;
    let forwardedSignal = null;
    let escalatedSigkill = false;
    let killTimer = null;
    let pollTimer = null;
    let hardCapTimer = null;

    const groupAlive = () => {
      if (!pgid) return false;
      try { process.kill(-pgid, 0); return true; }
      catch (error) { return error?.code !== "ESRCH"; }
    };

    const signalGroup = sig => {
      if (!child.pid) return;
      if (pgid) {
        try { process.kill(-pgid, sig); return; }
        catch (error) { if (error?.code === "ESRCH") return; }
      }
      try { child.kill(sig); } catch {}
    };

    const cleanup = () => {
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (hardCapTimer) { clearTimeout(hardCapTimer); hardCapTimer = null; }
      for (const [sig, fn] of handlers) process.off(sig, fn);
    };

    const finish = (code, signal, error = null) => {
      if (settled) return;
      settled = true;
      cleanup();
      const effectiveSignal = signal ?? (escalatedSigkill ? "SIGKILL" : forwardedSignal) ?? null;
      const fallbackCode = effectiveSignal ? 128 + (SIGNAL_NUMBERS[effectiveSignal] ?? 15) : 0;
      resolve({
        exitCode: code ?? fallbackCode,
        signal: effectiveSignal,
        error: error ? error.message : null,
      });
    };

    const maybeFinish = () => {
      if (settled || !childExited) return;
      if (forwardedSignal && groupAlive()) return;
      finish(childOutcome?.code ?? null, childOutcome?.signal ?? null, childOutcome?.error ?? null);
    };

    const ensureGroupPoll = () => {
      if (pollTimer || settled || !pgid) return;
      pollTimer = setInterval(() => {
        if (escalatedSigkill && groupAlive()) signalGroup("SIGKILL");
        maybeFinish();
      }, 50);
    };

    const handlers = ["SIGTERM", "SIGINT", "SIGHUP"].map(sig => {
      const fn = () => {
        if (!forwardedSignal) forwardedSignal = sig;
        signalGroup(escalatedSigkill ? "SIGKILL" : sig);
        ensureGroupPoll();
        if (!killTimer && !escalatedSigkill) {
          killTimer = setTimeout(() => {
            killTimer = null;
            if (settled) return;
            if (!childExited || groupAlive()) {
              escalatedSigkill = true;
              signalGroup("SIGKILL");
              ensureGroupPoll();
              // Safety cap so uninterruptible D-state processes cannot block closeWait forever.
              hardCapTimer = setTimeout(() => {
                hardCapTimer = null;
                finish(childOutcome?.code ?? null, childOutcome?.signal ?? "SIGKILL", childOutcome?.error ?? null);
              }, 5000);
            } else {
              maybeFinish();
            }
          }, killGraceMs);
        }
      };
      process.on(sig, fn);
      return [sig, fn];
    });

    child.once("error", error => {
      childExited = true;
      childOutcome = { code: 127, signal: null, error };
      finish(127, null, error);
    });
    child.once("exit", (code, signal) => {
      childExited = true;
      childOutcome = { code, signal, error: null };
      if (forwardedSignal && groupAlive()) {
        ensureGroupPoll();
        return;
      }
      maybeFinish();
    });
  });
  const detail = `${kind} ${id} exit=${outcome.exitCode}${outcome.signal ? ` signal=${outcome.signal}` : ""}${outcome.error ? ` error=${outcome.error}` : ""}`;
  try {
    closeWait({ root, id, reason: `exit=${outcome.exitCode}${outcome.signal ? ` signal=${outcome.signal}` : ""}` });
  } catch {}
  const event = appendEvent(root, { event: "wait-done", target: id, detail });
  return { wait, warning, ...outcome, event };
}

// Called by watch-workers.mjs on every scan. Closes completed report waits and emits one EVENT:deadline
// per open wait whose awake elapsed time reaches timeoutSec. Never kills any waited work.
export function scanWaits(root, nowMs = Date.now(), { power = powerEvents, emit = null } = {}) {
  const file = waitsFile(root);
  if (!fs.existsSync(file)) return [];
  let cachedPower = undefined;
  const getPower = sinceMs => {
    if (cachedPower === undefined) {
      cachedPower = power === powerEvents ? powerEvents({ sinceMs }) : power(sinceMs);
    }
    return cachedPower;
  };
  // Fast lock-free pre-check: avoid taking waits.lock (process spawns + fsync) on every scan
  // when there are no open waits or none currently needs closing/deadline emission.
  const snapshot = readWaits(root);
  let needsUpdate = false;
  for (const wait of Object.values(snapshot)) {
    if (!wait || wait.status !== "open") continue;
    if (wait.reportPath && reportHasEndMarker(wait.reportPath)) {
      needsUpdate = true;
      break;
    }
    if (wait.deadlineEmittedAt) continue;
    const openedMs = Date.parse(wait.openedAt);
    const limitMs = Number(wait.timeoutSec) * 1000;
    if (!Number.isFinite(openedMs) || !Number.isFinite(limitMs) || limitMs <= 0) continue;
    if (nowMs - openedMs < limitMs) continue;
    if (awakeWindow(openedMs, nowMs, getPower(openedMs)).ms >= limitMs) {
      needsUpdate = true;
      break;
    }
  }
  if (!needsUpdate) return [];

  const emitted = [];
  withWaitLock(waitsLockFile(root), () => {
    const waits = readWaits(root);
    let dirty = false;
    for (const wait of Object.values(waits)) {
      if (!wait || wait.status !== "open") continue;
      const generation = Number.isSafeInteger(wait.generation) && wait.generation > 0 ? wait.generation : 1;
      if (wait.reportPath && reportHasEndMarker(wait.reportPath)) {
        wait.status = "closed";
        wait.closedAt = new Date(nowMs).toISOString();
        wait.closeReason = "report-complete";
        dirty = true;
        const detail = `${wait.kind} ${wait.id} report=${wait.reportPath}`;
        emitted.push({ event: "wait-done", target: wait.id, detail, generation });
        continue;
      }
      if (wait.deadlineEmittedAt) continue;
      const openedMs = Date.parse(wait.openedAt);
      const limitMs = Number(wait.timeoutSec) * 1000;
      if (!Number.isFinite(openedMs) || !Number.isFinite(limitMs) || limitMs <= 0) continue;
      if (nowMs - openedMs < limitMs) continue;
      const awake = awakeWindow(openedMs, nowMs, getPower(openedMs));
      if (awake.ms < limitMs) continue;
      wait.deadlineEmittedAt = new Date(nowMs).toISOString();
      dirty = true;
      const detail = `${wait.kind} ${wait.id} timeout=${wait.timeoutSec}s${wait.reportPath ? ` report-missing-end=${wait.reportPath}` : ""}; ${awake.text}`;
      emitted.push({ event: "deadline", target: wait.id, detail, generation });
    }
    if (dirty) writeWaitsUnlocked(root, waits);
  }, { waitMs: 5_000 });

  for (const item of emitted) {
    if (typeof emit === "function") emit(item.event, item.target, item.detail, item.generation);
    else appendEvent(root, { event: item.event, target: item.target, detail: item.detail, nowMs });
  }
  return emitted;
}

const USAGE = [
  "Usage: node scripts/orchestrator/wait.mjs <subcommand> [options]",
  "",
  "Subcommands:",
  "  open <kind> <id> --root DIR [--timeout-sec N] [--report FILE] [--note TEXT] [--json]",
  "  close <id> --root DIR [--reason TEXT] [--json]",
  "  extend <id> --root DIR (--add-sec N | --timeout-sec N) [--json]",
  "  run <kind> <id> --root DIR [--timeout-sec N] [--note TEXT] -- <command> [args...]",
  "  events --root DIR [--since SEQ] [--json]",
  "  until --root DIR [--since SEQ] [--timeout-sec N] [--json]",
  "",
  `Default-configured wait kinds: ${KNOWN_WAIT_KINDS.join(", ")} (any non-whitespace kind string is accepted with defaultSec).`,
  `Agent report end marker: ${REPORT_END_MARKER}`,
].join("\n");

function splitPositionals(tokens, maxPositionals) {
  const positionals = [];
  const rest = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith("--") && positionals.length < maxPositionals && (i === 0 || !tokens[i - 1].startsWith("--"))) {
      positionals.push(token);
      continue;
    }
    rest.push(token);
  }
  return { positionals, rest };
}

export async function runCli(argv = process.argv.slice(2)) {
  if (!argv.length || argv[0] === "--help" || argv[0] === "-h") {
    console.log(USAGE);
    return 0;
  }
  const sub = argv[0];
  const tail = argv.slice(1);
  if (sub === "open") {
    const { positionals, rest } = splitPositionals(tail, 2);
    const flags = commandFlags(rest, ["json", "help"]);
    allowedFlags(flags, ["root", "kind", "id", "timeout-sec", "report", "note", "json", "help"]);
    if (flags.help) { console.log(USAGE); return 0; }
    const kind = flags.kind ?? positionals[0];
    const id = flags.id ?? positionals[1];
    const result = openWait({
      root: flags.root,
      kind,
      id,
      timeoutSec: flags["timeout-sec"] ?? null,
      reportPath: flags.report ?? null,
      note: flags.note ?? null,
    });
    if (result.warning) console.error(`wait: ${result.warning}`);
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`wait open: ${result.wait.kind} ${result.wait.id} timeout=${result.wait.timeoutSec}s`);
      if (result.agentInstruction) console.log(result.agentInstruction);
    }
    return 0;
  }
  if (sub === "close") {
    const { positionals, rest } = splitPositionals(tail, 1);
    const flags = commandFlags(rest, ["json", "help"]);
    allowedFlags(flags, ["root", "id", "reason", "json", "help"]);
    if (flags.help) { console.log(USAGE); return 0; }
    const wait = closeWait({ root: flags.root, id: flags.id ?? positionals[0], reason: flags.reason ?? "closed" });
    if (flags.json) console.log(JSON.stringify(wait, null, 2));
    else console.log(`wait closed: ${wait.kind} ${wait.id} (${wait.closeReason})`);
    return 0;
  }
  if (sub === "extend") {
    const { positionals, rest } = splitPositionals(tail, 1);
    const flags = commandFlags(rest, ["json", "help"]);
    allowedFlags(flags, ["root", "id", "add-sec", "timeout-sec", "json", "help"]);
    if (flags.help) { console.log(USAGE); return 0; }
    const wait = extendWait({
      root: flags.root,
      id: flags.id ?? positionals[0],
      addSec: flags["add-sec"] ?? null,
      timeoutSec: flags["timeout-sec"] ?? null,
    });
    if (flags.json) console.log(JSON.stringify(wait, null, 2));
    else console.log(`wait extended: ${wait.kind} ${wait.id} timeout=${wait.timeoutSec}s`);
    return 0;
  }
  if (sub === "run") {
    const sep = tail.indexOf("--");
    const optTokens = sep >= 0 ? tail.slice(0, sep) : tail;
    const cmdTokens = sep >= 0 ? tail.slice(sep + 1) : [];
    const { positionals, rest } = splitPositionals(optTokens, 2);
    const flags = commandFlags(rest, ["json", "help"]);
    allowedFlags(flags, ["root", "kind", "id", "timeout-sec", "note", "json", "help"]);
    if (flags.help) { console.log(USAGE); return 0; }
    const result = await runWait({
      root: flags.root,
      kind: flags.kind ?? positionals[0],
      id: flags.id ?? positionals[1],
      timeoutSec: flags["timeout-sec"] ?? null,
      note: flags.note ?? null,
      command: cmdTokens[0],
      args: cmdTokens.slice(1),
    });
    if (result.warning) console.error(`wait: ${result.warning}`);
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else console.log(result.event.line);
    return result.exitCode;
  }
  if (sub === "events") {
    const flags = commandFlags(tail, ["json", "help"]);
    allowedFlags(flags, ["root", "since", "json", "help"]);
    if (flags.help) { console.log(USAGE); return 0; }
    const since = flags.since !== undefined ? Number.parseInt(flags.since, 10) : 0;
    if (!Number.isSafeInteger(since) || since < 0) throw new WaitError("--since must be a non-negative integer");
    const result = eventsSummary({ root: flags.root, since });
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const item of result.events) console.log(`[${item.seq}] ${item.line}`);
      console.log(`last_seq=${result.lastSeq} open_waits=${result.openWaits.length}`);
    }
    return 0;
  }
  if (sub === "until") {
    const flags = commandFlags(tail, ["json", "help"]);
    allowedFlags(flags, ["root", "since", "timeout-sec", "json", "help"]);
    if (flags.help) { console.log(USAGE); return 0; }
    const since = flags.since !== undefined ? Number.parseInt(flags.since, 10) : 0;
    if (!Number.isSafeInteger(since) || since < 0) throw new WaitError("--since must be a non-negative integer");
    const result = await untilEvent({
      root: flags.root,
      since,
      timeoutSec: flags["timeout-sec"] ?? null,
    });
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const item of result.events) console.log(`[${item.seq}] ${item.line}`);
      console.log(`until=${result.reason} last_seq=${result.lastSeq} open_waits=${result.openWaits.length}`);
    }
    return 0;
  }
  throw new WaitError(`unknown subcommand "${sub}"`);
}

if (isMain(import.meta.url)) {
  try {
    process.exitCode = await runCli();
  } catch (error) {
    console.error(`wait: ${error.message}`);
    process.exitCode = error instanceof WaitError ? 2 : 1;
  }
}

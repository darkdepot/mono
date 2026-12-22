#!/usr/bin/env node
// MONO-848: orchestrator waits with generous awake-clock deadlines, append-only sequenced events.jsonl,
// report-end completion markers for in-session agents, wrapped command waits (run), and bounded until.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { atomicJson, isMain, readJson, syncDir, withLockSync } from "../runtime.mjs";
import { packDefaults } from "../settings.mjs";
import { awakeWindow, powerEvents } from "../qa-sleep.mjs";
import { commandFlags, allowedFlags } from "./command-state.mjs";

export const REPORT_END_MARKER = "<!-- mono:report-end -->";
export const WAIT_KINDS = Object.freeze(["helper", "agent", "ci", "qa", "live-run", "other"]);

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

function requireKind(kind) {
  if (!WAIT_KINDS.includes(kind)) {
    throw new WaitError(`unknown wait kind "${kind ?? ""}"; expected one of: ${WAIT_KINDS.join(", ")}`);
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

export function readEvents(root, { since = 0 } = {}) {
  const file = eventsFile(root);
  const sinceSeq = Number.isSafeInteger(since) && since >= 0 ? since : 0;
  if (!fs.existsSync(file)) return { lastSeq: 0, events: [] };
  const events = [];
  let lastSeq = 0;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    if (!parsed || typeof parsed !== "object" || !Number.isSafeInteger(parsed.seq)) continue;
    if (parsed.seq > lastSeq) lastSeq = parsed.seq;
    if (parsed.seq > sinceSeq) events.push(parsed);
  }
  return { lastSeq, events };
}

export function appendEvent(root, { event, target = "-", detail = "", nowMs = Date.now() }) {
  requireRoot(root);
  return withLockSync(eventsLockFile(root), () => {
    const file = eventsFile(root);
    const { lastSeq } = readEvents(root, { since: 0 });
    const seq = lastSeq + 1;
    const at = new Date(nowMs).toISOString();
    const line = `${at} EVENT:${event} ${target} ${detail}`.trimEnd();
    const record = { seq, at, event, target, detail, line };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(file, "a", 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(record) + "\n");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try { syncDir(path.dirname(file)); } catch {}
    return record;
  }, { tries: 50, delayMs: 20 });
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
  const wait = {
    id,
    kind,
    openedAt: new Date(nowMs).toISOString(),
    timeoutSec: resolvedTimeout,
    reportPath: resolvedReport,
    note: typeof note === "string" && note.trim() ? note.trim() : null,
    status: "open",
    closedAt: null,
    closeReason: null,
    deadlineEmittedAt: null,
  };
  withLockSync(waitsLockFile(root), () => {
    const waits = readWaits(root);
    waits[id] = wait;
    writeWaitsUnlocked(root, waits);
  }, { tries: 50, delayMs: 20 });
  const agentInstruction = resolvedReport ? agentReportInstruction(resolvedReport) : null;
  return { wait, warning, agentInstruction };
}

export function closeWait({ root, id, reason = "closed", nowMs = Date.now() } = {}) {
  requireRoot(root);
  requireId(id);
  return withLockSync(waitsLockFile(root), () => {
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
  }, { tries: 50, delayMs: 20 });
}

export function extendWait({ root, id, addSec = null, timeoutSec = null, nowMs = Date.now() } = {}) {
  requireRoot(root);
  requireId(id);
  if (addSec === null && timeoutSec === null) {
    throw new WaitError("extend requires --add-sec <N> or --timeout-sec <N>");
  }
  return withLockSync(waitsLockFile(root), () => {
    const waits = readWaits(root);
    if (!Object.hasOwn(waits, id)) throw new WaitError(`wait "${id}" not found in waits.json`);
    const current = waits[id];
    if (current.status !== "open") throw new WaitError(`wait "${id}" is already closed`);
    const nextTimeout = timeoutSec !== null
      ? parsePositiveSec(timeoutSec, "--timeout-sec")
      : current.timeoutSec + parsePositiveSec(addSec, "--add-sec");
    const updated = {
      ...current,
      timeoutSec: nextTimeout,
      extendedAt: new Date(nowMs).toISOString(),
      deadlineEmittedAt: null,
    };
    waits[id] = updated;
    writeWaitsUnlocked(root, waits);
    return updated;
  }, { tries: 50, delayMs: 20 });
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
  const maxSec = defaults.untilMaxSec ?? FALLBACK_WAITS.untilMaxSec;
  const boundedSec = timeoutSec !== null && timeoutSec !== undefined
    ? Math.min(parsePositiveSec(timeoutSec, "--timeout-sec"), maxSec)
    : maxSec;
  const startMs = now();
  while (true) {
    const { lastSeq, events } = readEvents(root, { since });
    if (events.length > 0) {
      return { reason: "event", since, lastSeq, events, openWaits: openWaitsSummary(root) };
    }
    const currentMs = now();
    if (currentMs - startMs >= boundedSec * 1000) {
      const awake = awakeWindow(startMs, currentMs, power());
      if (awake.ms >= boundedSec * 1000) {
        return { reason: "deadline", since, lastSeq, events: [], openWaits: openWaitsSummary(root), elapsed: awake.text };
      }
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
  packRoot,
} = {}) {
  requireRoot(root);
  requireKind(kind);
  requireId(id);
  if (typeof command !== "string" || !command.trim()) throw new WaitError("command after -- is required");
  const { wait, warning } = openWait({ root, kind, id, timeoutSec, note, packRoot });
  const outcome = await new Promise(resolve => {
    const child = spawn(command, args, { cwd, env, stdio });
    let settled = false;
    const finish = (code, signal, error = null) => {
      if (settled) return;
      settled = true;
      resolve({ exitCode: code, signal: signal ?? null, error: error ? error.message : null });
    };
    child.once("error", error => finish(127, null, error));
    child.once("exit", (code, signal) => finish(code ?? (signal ? 128 : 0), signal));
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
  const emitted = [];
  let cachedPower = undefined;
  const getPower = () => {
    if (cachedPower === undefined) cachedPower = power();
    return cachedPower;
  };
  withLockSync(waitsLockFile(root), () => {
    const waits = readWaits(root);
    let dirty = false;
    for (const wait of Object.values(waits)) {
      if (!wait || wait.status !== "open") continue;
      if (wait.reportPath && reportHasEndMarker(wait.reportPath)) {
        wait.status = "closed";
        wait.closedAt = new Date(nowMs).toISOString();
        wait.closeReason = "report-complete";
        dirty = true;
        const detail = `${wait.kind} ${wait.id} report=${wait.reportPath}`;
        emitted.push({ event: "wait-done", target: wait.id, detail });
        continue;
      }
      if (wait.deadlineEmittedAt) continue;
      const openedMs = Date.parse(wait.openedAt);
      const limitMs = Number(wait.timeoutSec) * 1000;
      if (!Number.isFinite(openedMs) || !Number.isFinite(limitMs) || limitMs <= 0) continue;
      if (nowMs - openedMs < limitMs) continue;
      const awake = awakeWindow(openedMs, nowMs, getPower());
      if (awake.ms < limitMs) continue;
      wait.deadlineEmittedAt = new Date(nowMs).toISOString();
      dirty = true;
      const detail = `${wait.kind} ${wait.id} timeout=${wait.timeoutSec}s${wait.reportPath ? ` report-missing-end=${wait.reportPath}` : ""}; ${awake.text}`;
      emitted.push({ event: "deadline", target: wait.id, detail });
    }
    if (dirty) writeWaitsUnlocked(root, waits);
  }, { tries: 5, delayMs: 20 });

  for (const item of emitted) {
    if (typeof emit === "function") emit(item.event, item.target, item.detail);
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
  `Wait kinds: ${WAIT_KINDS.join(", ")}.`,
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

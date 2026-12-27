#!/usr/bin/env node
import { powerEvents, awakeWindow, sleepEpisodes, batteryStatus, detectClockJump, kernelSleepTimestamps, createPowerEventCache, SLEEP_JUMP_THRESHOLD_MS } from './qa-sleep.mjs';

// External heartbeat for `mono:orchestrator` (skills/orchestrator/references/delivery.md,
// "## Heartbeat"). Watches one orchestrator mailbox root and prints one
// stable line per worker liveness event to stdout:
//
//   <ISO time> EVENT:<deadline|wait-done|wake|late-remark|linear-sync|dead|long-command|warning|spawn-fail|failed|completed-without-report|report|phase|phase-rejected|screen-check|live-run|parked|green|halt|idle> <ISSUE-KEY|-> <detail>
//
// Checks per scan (log checks apply only to Issues present in workers.json,
// the active registry; logs of retired Issues are history and are skipped
// silently):
//   (a) age of the last event of each logs/<ISSUE-KEY>-<stage>[-aN].jsonl
//       (file mtime) against --stall-sec -> stall;
//   (b) workers.json entries without a live log file -> dead;
//   (c) a non-empty log with no valid JSON events -> spawn-fail,
//       immediately, without waiting for any age threshold; a non-JSON
//       first line followed by valid events is contamination and warns once;
//   (d) a log that stopped growing with no writer process evidence
//       (registry pid gone, or silent for 2x the stall threshold) -> dead.
//       MONO-504: its detail ends with cause=capacity|rate-limit|usage-limit|network|other from the log's last CLI event.
// Stall and dead (both branches) are suppressed when the same correlated
// report snapshot used for delivery shows the stage completed: issue, stage,
// A5 identity, registry log, and freshness all match. The report is at least
// as fresh as the log's last event, or within one stall threshold behind it
// (the CLI appends its final shutdown events to the log just after the worker
// writes the report), and never older than the log file's creation time (a
// prior attempt's report proves nothing about a retry's writer).
//
// Parked and green events: the newest correlated stage report or phase capsule
// of the registered attempt that stopped (parked, blocked, needs-decision,
// needs-owner, needs-human, failed) or finished ship green prints
// EVENT:parked / EVENT:green with reason, next and phase, and repeats every
// --repeat-sec until a resume, a new attempt or deregistration.
//
// Report events apply to managed CLI workers with a
// correlated A5 identity and use file mtime+size as the in-process version
// key. Idle follows the A5 retirement contract: registry entries remain
// active until deploy closeout removes them; control active/draining never
// retires a remaining entry.
//
// Reads worker state without changing it; writes only its own watcher.json pulse.
// Events go to stdout and diagnostics to stderr.

import fs from "node:fs";
import path from "node:path";
import { currentName, monoHome, samePath } from "./mono-home.mjs";
import process from "node:process";
import { validatePhase, correlatedDeliveryReport, PARKED_REASONS } from "./delivery-state.mjs";
import { readLedger, admissionFor, collectorAlive, roundRequestName, screenCheckRequestFile, LIVE_RUN_WAIT, liveRunRequestHeads, readLiveRun } from "./review-rounds.mjs";
import { DEATH_EXITS, recordWorkerDeath, switchCommands } from "./orchestrator/worker-deaths.mjs";
import { appendEvent, appendEvents, readEvents, readWaits, scanWaits } from "./orchestrator/wait.mjs";
import { confirmedShip, effectivePins } from "./orchestrator/command-state.mjs";
import {
  DEFAULT_LATE_REMARK_INTERVAL_SEC,
  MAX_LATE_REMARK_EMITS_PER_TICK,
  ensureLateRemarksStarted,
  isLateRemarkRepoDue,
  markLateRemarksEmitted,
  pendingRemarksToEmit,
  readLateRemarksJournal,
  recordGreenShip,
  reposFromJournal,
  resolveConfigGithubRepo,
  scanLateRemarks,
} from "./late-pr-remarks.mjs";
import { issuePasses, progressStop } from "./gate.mjs";
import { atomicJson, deliveryConfig, processStart, processStartEpoch, IDENTITY_FIELDS, identity, packLayout, runtimePackRoot, USAGE_LIMIT, workerDeath } from "./runtime.mjs";
import { isStopRequested, sameStart } from "./orchestrator/stop.mjs";

import { visibleState, workerTransport } from "./worker-transport.mjs";
import {
  DEFAULT_NOTIFY_INTERVAL_SEC,
  DEFAULT_RECONCILE_INTERVAL_SEC,
  DEFAULT_REMIND_INTERVAL_SEC,
  enqueueReconcile,
  isNotifyDue,
  isReconcileDue,
  isRemindDue,
  readLinearSyncState,
  readOutbox,
  writeLinearSyncState,
} from "./linear-sync.mjs";

const DEFAULT_STALL_SEC = 120;
const MIN_STALL_SEC = 90;
const DEFAULT_HANG_SEC = 3600;
const DEFAULT_REPEAT_SEC = 300;
const DEFAULT_INTERVAL_SEC = 15;
const DEFAULT_IDLE_SEC = 300;
const LOG_READ_BYTES = 4096;
const RUNNING_COMMAND_LIMIT_MS = 60 * 60 * 1000;
// A busy or faulty worker can append forever while startup is incomplete.
// Bound synchronous work per watcher pass; the cursor below resumes on the
// next pass so a later thread.started event remains discoverable.
const LOG_SCAN_MAX_BYTES = 256 * 1024;
const LOG_PENDING_MAX_CHARS = 64 * 1024;
const DETAIL_SNIPPET_LENGTH = 80;
// Allowance for coarse filesystem timestamp granularity when deciding whether
// a report is dated in the future. Seconds-resolution filesystems exist; this is
// not a tolerance for worker-chosen future dates.
const FS_TIMESTAMP_SLACK_MS = 1_000;

// <ISSUE-KEY>-<stage>.jsonl or <ISSUE-KEY>-<stage>-a<attempt>.jsonl,
// where <stage> itself may contain hyphens (e.g. mono-implement).
const LOG_NAME_PATTERN = /^([A-Za-z][A-Za-z0-9]*-\d+)-(.+?)(?:-a(\d+))?\.jsonl$/;

function usage(exitCode = 2) {
  console.error("Usage: node scripts/watch-workers.mjs --root <orchestrator-root> [options]");
  console.error("");
  console.error("Watch an orchestrator mailbox root (logs/, reports/, workers.json) and");
  console.error("print one line per worker liveness event to stdout:");
  console.error("  <ISO time> EVENT:<deadline|wait-done|wake|late-remark|linear-sync|dead|long-command|warning|spawn-fail|failed|completed-without-report|report|phase|phase-rejected|screen-check|live-run|parked|green|halt|idle> <ISSUE-KEY|-> <detail>");
  console.error("");
  console.error("Options:");
  console.error("  --root <dir>        Orchestrator root, e.g. ~/.mono/orchestrator/<product> (required)");
  console.error(`  --stall-sec <n>     Stall threshold (config stallSec, otherwise ${DEFAULT_STALL_SEC}; minimum ${MIN_STALL_SEC})`);
  console.error(`  --hang-sec <n>      Awake no-progress hang threshold (config hangSec, otherwise ${DEFAULT_HANG_SEC})`);
  console.error("  --config <file>     Product delivery config");
  console.error("  --repo <owner/repo> GitHub repo to monitor for late merged-PR bot remarks (repeatable)");
  console.error(`  --late-remark-interval-sec <n> Awake interval for late merged-PR bot remark checks (default ${DEFAULT_LATE_REMARK_INTERVAL_SEC})`);
  console.error(`  --linear-sync-interval-sec <n> Awake interval for batched EVENT:linear-sync notifications (default ${DEFAULT_NOTIFY_INTERVAL_SEC})`);
  console.error(`  --linear-sync-remind-sec <n> Awake reminder interval while outbox is non-empty (default ${DEFAULT_REMIND_INTERVAL_SEC})`);
  console.error(`  --reconcile-interval-sec <n> Awake interval to enqueue daily Linear reconcile (default ${DEFAULT_RECONCILE_INTERVAL_SEC})`);
  console.error("  --repeat-sec <n>    Repeat an unchanged active event every <n>s (omitted: emit once per state)");
  console.error(`  --interval-sec <n>  Scan interval in seconds (default ${DEFAULT_INTERVAL_SEC})`);
  console.error(`  --idle-sec <n>      Emit idle after no active workers for this long (default ${DEFAULT_IDLE_SEC})`);
  console.error("  --once              Run a single scan and exit");
  console.error("  --help, -h          Show this help and exit");
  process.exit(exitCode);
}

function expandHome(value) {
  if (value === "~" || value.startsWith("~/")) {
    const home = process.env.HOME;
    if (!home) return value;
    return currentName(path.join(home, value.slice(1)));
  }
  return currentName(value);
}

function parsePositiveInt(flag, value) {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== String(value).trim()) {
    console.error(`${flag} requires a positive integer, got: ${value}`);
    usage();
  }
  return parsed;
}

function parseArgs(argv) {
  const args = {
    root: null,
    stallSec: null,
    hangSec: null,
    configHangSec: DEFAULT_HANG_SEC,
    config: null,
    repos: [],
    lateRemarkIntervalSec: DEFAULT_LATE_REMARK_INTERVAL_SEC,
    linearSyncIntervalSec: DEFAULT_NOTIFY_INTERVAL_SEC,
    linearSyncRemindSec: DEFAULT_REMIND_INTERVAL_SEC,
    reconcileIntervalSec: DEFAULT_RECONCILE_INTERVAL_SEC,
    repeatSec: DEFAULT_REPEAT_SEC,
    repeatExplicit: false,
    intervalSec: DEFAULT_INTERVAL_SEC,
    idleSec: DEFAULT_IDLE_SEC,
    once: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--root") {
      args.root = argv[(index += 1)];
    } else if (arg === "--stall-sec") {
      args.stallSec = parsePositiveInt(arg, argv[(index += 1)]);
    } else if (arg === "--hang-sec") {
      args.hangSec = parsePositiveInt(arg, argv[(index += 1)]);
    } else if (arg === "--config") {
      args.config = argv[(index += 1)];
      if (!args.config || args.config.startsWith("--")) usage();
    } else if (arg === "--repo") {
      const repo = argv[(index += 1)];
      if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
        console.error(`--repo requires OWNER/REPO, got: ${repo}`);
        usage();
      }
      args.repos.push(repo);
    } else if (arg === "--late-remark-interval-sec") {
      args.lateRemarkIntervalSec = parsePositiveInt(arg, argv[(index += 1)]);
    } else if (arg === "--linear-sync-interval-sec") {
      args.linearSyncIntervalSec = parsePositiveInt(arg, argv[(index += 1)]);
    } else if (arg === "--linear-sync-remind-sec") {
      args.linearSyncRemindSec = parsePositiveInt(arg, argv[(index += 1)]);
    } else if (arg === "--reconcile-interval-sec") {
      args.reconcileIntervalSec = parsePositiveInt(arg, argv[(index += 1)]);
    } else if (arg === "--repeat-sec") {
      args.repeatSec = parsePositiveInt(arg, argv[(index += 1)]);
      args.repeatExplicit = true;
    } else if (arg === "--interval-sec") {
      args.intervalSec = parsePositiveInt(arg, argv[(index += 1)]);
    } else if (arg === "--idle-sec") {
      args.idleSec = parsePositiveInt(arg, argv[(index += 1)]);
    } else if (arg === "--once") {
      args.once = true;
    } else if (arg === "--help" || arg === "-h") {
      usage(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      usage();
    }
  }
  if (!args.root) {
    console.error("--root is required (pass the orchestrator root explicitly).");
    usage();
  }
  try {
    const config = deliveryConfig(args.config ? path.resolve(expandHome(args.config)) : undefined);
    args.stallSec ??= config.stallSec;
    args.configHangSec = config.hangSec ?? DEFAULT_HANG_SEC;
  } catch (error) { console.error(`watch-workers: ${error.message}`); process.exit(2); }
  if (args.stallSec < MIN_STALL_SEC) {
    console.error(`--stall-sec must be at least ${MIN_STALL_SEC} (got ${args.stallSec}); lower values misread normal turn gaps as stalls.`);
    process.exit(2);
  }
  args.root = path.resolve(expandHome(args.root));
  return args;
}

const args = parseArgs(process.argv.slice(2));
const startedAt = new Date().toISOString();
const procStart = processStart(process.pid);
const packVersion = packLayout(runtimePackRoot()).identity().packVersion;

function assertRealRoot(dir) {
  const info = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!info) {
    try { monoHome(); } catch (error) { console.error(error.message); process.exit(2); }
    console.error(`Orchestrator root is not a directory: ${dir}`);
    process.exit(2);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    console.error(`Orchestrator root must be a real directory without symlinks: ${dir}`);
    process.exit(2);
  }
  let mono = null;
  try { mono = monoHome(); } catch {}
  let checkedInsideMono = false;
  if (mono) {
    const resolvedMono = path.resolve(mono);
    const prefixes = [resolvedMono];
    try { const realMono = fs.realpathSync(resolvedMono); if (realMono !== resolvedMono) prefixes.push(realMono); } catch {}
    for (const prefix of prefixes) {
      if (!dir.startsWith(prefix + path.sep)) continue;
      checkedInsideMono = true;
      let cursor = prefix;
      for (const part of dir.slice(prefix.length + 1).split(path.sep)) {
        cursor = path.join(cursor, part);
        const step = fs.lstatSync(cursor, { throwIfNoEntry: false });
        if (!step || step.isSymbolicLink() || !step.isDirectory()) {
          console.error(`Orchestrator root must be a real directory without symlinks: ${dir}`);
          process.exit(2);
        }
      }
      break;
    }
  }
  if (!checkedInsideMono && path.basename(path.dirname(dir)) === "orchestrator") {
    const parentInfo = fs.lstatSync(path.dirname(dir), { throwIfNoEntry: false });
    if (parentInfo?.isSymbolicLink()) {
      console.error(`Orchestrator root must be a real directory without symlinks: ${dir}`);
      process.exit(2);
    }
  }
}

assertRealRoot(args.root);

const hangLimitMs = (args.hangSec ?? args.configHangSec ?? DEFAULT_HANG_SEC) * 1000;
const commandLimitMs = args.hangSec !== null
  ? args.hangSec * 1000
  : (args.configHangSec && args.configHangSec !== DEFAULT_HANG_SEC ? args.configHangSec * 1000 : RUNNING_COMMAND_LIMIT_MS);
const NON_REPEATING_EVENTS = new Set(["dead", "long-command", "failed", "spawn-fail", "completed-without-report", "wake", "late-remark", "linear-sync"]);
const configuredGithubRepo = args.config ? resolveConfigGithubRepo(args.config) : null;
const configuredRepos = [...args.repos, ...(configuredGithubRepo ? [configuredGithubRepo] : [])];
const emittedLateRemarks = new Set();
const emittedLinearSyncIds = new Set();
let lateRemarkScanInFlight = false;
let lastLinearSyncEmitMs = 0;
const emittedAt = new Map();
const wakeReportedFailed = new Set();
try {
  for (const record of readEvents(args.root, { since: 0 }).events) {
    if (record?.event !== "wake" || typeof record.detail !== "string") continue;
    const match = /\binterval=(\S+)\.\.(\S+)/.exec(record.detail);
    if (!match) continue;
    const sleepAt = Date.parse(match[1]);
    const wakeAt = Date.parse(match[2]);
    if (Number.isFinite(sleepAt) && Number.isFinite(wakeAt)) {
      emittedAt.set(`wake:${sleepAt}:${wakeAt}`, Date.parse(record.at) || 0);
    }
  }
} catch {}
const emittedReportVersions = new Map();
const emittedRejectedPhaseVersions = new Map();
const logInspectionStates = new Map();
const commandObservations = new Map();
const progressObservations = new Map();
const progressStopCache = new Map();
const warnedOnce = new Set();
let lastEventAtMs = null;
let oneShotNeedsRescan = false;
let immediateScanScheduled = false;
const KERNEL_SLEEP_PROBE_INTERVAL_MS = 60_000;
const monoNowMs = () => Number(process.hrtime.bigint() / 1_000_000n);
const watcherStartWallMs = Date.now();
const watcherStartMonoMs = monoNowMs();
let prevScanWallMs = watcherStartWallMs;
let prevScanMonoMs = watcherStartMonoMs;
const powerCache = createPowerEventCache();
if (!args.once && !process.env.MONO_POWER_LOG_FILE) {
  powerCache.setKernelStamp(kernelSleepTimestamps());
}
let lastKernelProbeAtMs = watcherStartWallMs;

function warnOnce(message) {
  if (warnedOnce.has(message)) return;
  warnedOnce.add(message);
  console.error(`watch-workers: ${message}`);
}

function emitEvent(event, issueKey, detail, dedupKey, nowMs, repeatSec = args.repeatSec) {
  const last = emittedAt.get(dedupKey);
  const singleShot = NON_REPEATING_EVENTS.has(event) || repeatSec === Infinity || (!args.repeatExplicit && repeatSec === args.repeatSec);
  if (last !== undefined && (singleShot || nowMs - last < repeatSec * 1000)) return;
  emittedAt.set(dedupKey, nowMs);
  lastEventAtMs = nowMs;
  console.log(`${new Date(nowMs).toISOString()} EVENT:${event} ${issueKey} ${detail}`);
  try { appendEvent(args.root, { event, target: issueKey, detail, nowMs }); } catch {}
}

function truncateForDetail(text) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > DETAIL_SNIPPET_LENGTH ? `${flat.slice(0, DETAIL_SNIPPET_LENGTH)}...` : flat;
}

function parseJsonEventLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isJsonEventLine(line) {
  return parseJsonEventLine(line) !== null;
}

function hasNonEmptyOutput(value) {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) {
    return value.some(item => hasNonEmptyOutput(
      item && typeof item === "object" ? (item.text ?? item.content ?? item.output) : item
    ));
  }
  return false;
}

function isToolProgressHeartbeat(event) {
  if (event?.type !== "tool_progress") return false;
  return !["text", "output", "stdout", "stderr", "content", "delta"].some(key => hasNonEmptyOutput(event[key]));
}

function hasGrowingOutput(state, key, value) {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  const prev = state.commandOutputLengths.get(key) ?? 0;
  if (value.length <= prev) return false;
  state.commandOutputLengths.set(key, value.length);
  return true;
}

function isNonProgressEvent(event) {
  if (!event || typeof event !== "object") return true;
  const type = event.type;
  if (type === "error" || type === "turn.failed" || type === "reconnect" || type === "retry" || type === "heartbeat") return true;
  if (type === "mono.launch" || type === "mono.worker-instance") return true;
  if (type === "system" && event.subtype !== "init") return true;
  if (isToolProgressHeartbeat(event)) return true;
  if (event.reconnecting === true || event.retry === true) return true;
  return false;
}

function eventTimestampMs(event) {
  for (const key of ["timestamp", "ts", "at", "time"]) {
    const val = event?.[key];
    if (typeof val === "number" && Number.isFinite(val)) return val > 1e12 ? val : val * 1000;
    if (typeof val === "string") {
      const parsed = Date.parse(val);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function observeTurnOutcome(state, event, transportName) {
  if (!event || typeof event !== "object") return;
  if (transportName === "claude-cli") {
    if (event.type === "mono.worker-instance" || (event.type === "system" && event.subtype === "init") ||
        event.type === "assistant" || event.type === "user" || event.type === "tool_progress") {
      state.turnOutcome = "open";
    } else if (event.type === "result") {
      const failed = event.is_error === true || ["error_during_execution", "error_max_budget_usd"].includes(event.subtype);
      state.turnOutcome = failed ? "failed" : "completed";
    }
  } else if (transportName === "agy-cli") {
    if (event.event === "init" || event.event === "step_update") {
      state.turnOutcome = "open";
    } else if (event.event === "result") {
      state.turnOutcome = event.result?.status === "SUCCESS" ? "completed" : "failed";
    }
  } else {
    if (event.type === "thread.started" || event.type === "turn.started" ||
        event.type === "item.started" || event.type === "item.updated" || event.type === "item.completed" ||
        event.type === "error") {
      state.turnOutcome = "open";
    } else if (event.type === "turn.completed") {
      state.turnOutcome = "completed";
    } else if (event.type === "turn.failed") {
      state.turnOutcome = "failed";
    }
  }
}

function inspectLog(filePath, transport) {
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, "r");
  } catch {
    return {
      firstLine: null,
      hasJsonEvent: false,
      hasThreadStarted: false,
      hasCompleteLine: false,
      hasTrailingPartial: false,
      turnOutcome: null,
      progressCount: 0,
      hasNonProgressTail: false,
      lastProgressEventMs: null,
      commandOutputCount: 0,
    };
  }
  try {
    const stat = fs.fstatSync(descriptor);
    let state = logInspectionStates.get(filePath);
    if (
      state === undefined ||
      state.dev !== stat.dev ||
      state.ino !== stat.ino ||
      stat.size < state.offset
    ) {
      state = {
        dev: stat.dev,
        ino: stat.ino,
        offset: 0,
        lineStart: 0,
        pending: "",
        pendingOverflow: false,
        firstLine: null,
        completeLineCount: 0,
        hasJsonEvent: false,
        hasThreadStarted: false,
        commands: new Set(),
        commandEpoch: 0,
        commandOutputCounts: new Map(),
        commandOutputLengths: new Map(),
        sessionId: null,
        turnOutcome: null,
        progressCount: 0,
        hasNonProgressTail: false,
        lastProgressEventMs: null,
      };
      logInspectionStates.set(filePath, state);
    }

    const buffer = Buffer.alloc(LOG_READ_BYTES);
    let remaining = Math.min(
      LOG_SCAN_MAX_BYTES,
      Math.max(0, stat.size - state.offset)
    );
    while (remaining > 0) {
      const requested = Math.min(LOG_READ_BYTES, remaining);
      const chunkStart = state.offset;
      const bytesRead = fs.readSync(descriptor, buffer, 0, requested, state.offset);
      if (bytesRead === 0) break;
      state.offset += bytesRead;
      remaining -= bytesRead;
      let consumed = 0;
      while (consumed < bytesRead) {
        const newline = buffer.subarray(0, bytesRead).indexOf(10, consumed);
        const end = newline < 0 ? bytesRead : newline;
        if (!state.pendingOverflow) {
          state.pending += buffer.toString("utf8", consumed, end);
          if (state.pending.length > LOG_PENDING_MAX_CHARS) {
            if (state.firstLine === null) state.firstLine = state.pending.slice(0, DETAIL_SNIPPET_LENGTH);
            state.pending = state.pending.slice(0, LOG_PENDING_MAX_CHARS);
            state.pendingOverflow = true;
          }
        }
        if (newline < 0) break;
        let line = state.pending;
        if (state.pendingOverflow && state.hasThreadStarted) {
          // Keep only the prefix/offset while a record is unfinished. Once it
          // ends, native JSON parsing still sees IDs after arbitrarily long output.
          const record = Buffer.alloc(chunkStart + newline - state.lineStart);
          const count = fs.readSync(descriptor, record, 0, record.length, state.lineStart);
          line = record.toString("utf8", 0, count);
        }
        state.completeLineCount += 1;
        if (state.firstLine === null) state.firstLine = line.slice(0, LOG_PENDING_MAX_CHARS);
        const event = !state.pendingOverflow || state.hasThreadStarted ? parseJsonEventLine(line) : null;
        if (event !== null) {
          state.hasJsonEvent = true;
          observeTurnOutcome(state, event, transport.transport);
          if (!isNonProgressEvent(event)) {
            state.progressCount += 1;
            state.hasNonProgressTail = false;
            const ts = eventTimestampMs(event);
            if (ts !== null) state.lastProgressEventMs = ts;
          } else if (event.type !== "mono.launch" && event.type !== "mono.worker-instance") {
            state.hasNonProgressTail = true;
          }
        }
        if (event !== null && transport.startIdentity(event) !== null) {
          state.hasThreadStarted = true;
        }
        if (transport.transport === "codex-cli") {
          if (event?.type === "thread.started") {
            state.commands.clear();
            state.commandOutputCounts.clear();
            state.commandOutputLengths.clear();
            state.commandEpoch += 1;
          }
          if (event?.type === "item.started" && event.item?.type === "command_execution" &&
              state.hasThreadStarted && typeof event.item.id === "string" && event.item.id) {
            state.commands.add(event.item.id);
          }
          if (event?.type === "item.updated" && event.item?.type === "command_execution" &&
              typeof event.item.id === "string" && state.commands.has(event.item.id)) {
            const grew = hasGrowingOutput(state, event.item.id, event.item.aggregated_output) ||
              ["delta", "text", "output", "stdout", "stderr", "content"].some(k => hasNonEmptyOutput(event.item[k]));
            if (grew) state.commandOutputCounts.set(event.item.id, (state.commandOutputCounts.get(event.item.id) ?? 0) + 1);
          }
          if (event?.type === "item.completed") {
            state.commands.delete(event.item?.id);
            state.commandOutputCounts.delete(event.item?.id);
            state.commandOutputLengths.delete(event.item?.id);
          }
        } else if (transport.transport === "claude-cli") {
          if (event?.type === "mono.worker-instance") {
            state.sessionId = event.thread_id ?? null;
            state.commands.clear();
            state.commandOutputCounts.clear();
            state.commandOutputLengths.clear();
          } else if (!event?.session_id || !state.sessionId || event.session_id === state.sessionId) {
            if (event?.type === "result" || (event?.type === "system" && event.subtype === "init")) {
              if (event.type === "system" && event.session_id && !state.sessionId) state.sessionId = event.session_id;
              state.commands.clear();
              state.commandOutputCounts.clear();
              state.commandOutputLengths.clear();
            } else if (event?.type === "system" && event.subtype === "permission_denied") {
              if (event.tool_use_id) {
                state.commands.delete(event.tool_use_id);
                state.commandOutputCounts.delete(event.tool_use_id);
              } else {
                state.commands.clear();
                state.commandOutputCounts.clear();
              }
            } else if (event?.type === "tool_progress" && !isToolProgressHeartbeat(event)) {
              const id = typeof event.tool_use_id === "string" && event.tool_use_id ? event.tool_use_id : "*";
              state.commandOutputCounts.set(id, (state.commandOutputCounts.get(id) ?? 0) + 1);
            }
            for (const item of event?.message?.content ?? []) {
              if (item.type === "tool_result") {
                state.commands.delete(item.tool_use_id);
                state.commandOutputCounts.delete(item.tool_use_id);
              }
              if (event?.type === "assistant" && (!state.sessionId || event.session_id === state.sessionId) &&
                  item.type === "tool_use" && item.name === "Bash" && typeof item.id === "string" && item.id) {
                state.commands.add(item.id);
              }
            }
          }
        } else if (transport.transport === "agy-cli") {
          if (event?.event === "init") {
            state.sessionId = typeof event.conversation_id === "string" ? event.conversation_id : null;
            state.commands.clear();
            state.commandOutputCounts.clear();
            state.commandOutputLengths.clear();
          } else if (event?.event === "result" && (!state.sessionId || event.result?.conversation_id === state.sessionId)) {
            state.commands.clear();
            state.commandOutputCounts.clear();
            state.commandOutputLengths.clear();
          } else if (event?.event === "step_update") {
            const update = event.step_update;
            if ((!state.sessionId || update?.conversation_id === state.sessionId) && update?.step_type === "tool") {
              const id = String(update.step_index ?? "");
              if (id && update.state === "ACTIVE" && update.tool_name === "run_command") {
                state.commands.add(id);
                const grew = hasGrowingOutput(state, id, update.tool_info?.output) || hasNonEmptyOutput(update.text_delta);
                if (grew) state.commandOutputCounts.set(id, (state.commandOutputCounts.get(id) ?? 0) + 1);
              } else if (id && update.state !== "ACTIVE") {
                state.commands.delete(id);
                state.commandOutputCounts.delete(id);
                state.commandOutputLengths.delete(id);
              }
            }
          }
        }
        state.pending = "";
        state.pendingOverflow = false;
        state.lineStart = chunkStart + newline + 1;
        consumed = newline + 1;
      }
    }

    let trailingEvent = null;
    if (!state.pendingOverflow && state.pending.length > 0) {
      trailingEvent = parseJsonEventLine(state.pending);
      if (trailingEvent !== null) {
        state.hasJsonEvent = true;
      }
      if (trailingEvent !== null && transport.startIdentity(trailingEvent) !== null) {
        state.hasThreadStarted = true;
      }
    }
    const hasIncompleteTrailing = state.pendingOverflow || (state.pending.trim().length > 0 && trailingEvent === null);
    let effectiveTurnOutcome = state.turnOutcome;
    if (hasIncompleteTrailing) {
      effectiveTurnOutcome = "open";
    } else if (trailingEvent !== null) {
      const probe = { turnOutcome: state.turnOutcome };
      observeTurnOutcome(probe, trailingEvent, transport.transport);
      effectiveTurnOutcome = probe.turnOutcome;
    }

    const activeCommandId = state.commands.size ? state.commands.values().next().value : null;
    const commandOutputCount = activeCommandId !== null
      ? (state.commandOutputCounts.get(activeCommandId) ?? 0) + (state.commandOutputCounts.get("*") ?? 0)
      : 0;

    return {
      firstLine:
        state.firstLine ??
        (!state.pendingOverflow && state.pending.length > 0 ? state.pending : null),
      hasJsonEvent: state.hasJsonEvent,
      hasThreadStarted: state.hasThreadStarted,
      hasCompleteLine: state.completeLineCount > 0,
      hasTrailingPartial: state.pendingOverflow || state.pending.length > 0,
      caughtUp: state.offset >= stat.size,
      commandRun: transport.transport === "codex-cli" && state.offset >= stat.size && activeCommandId !== null
        ? `${state.commandEpoch}:${activeCommandId}` : null,
      commandOutputCount,
      scanComplete:
        state.hasThreadStarted || state.offset >= stat.size,
      turnOutcome: state.offset >= stat.size ? effectiveTurnOutcome : null,
      progressCount: state.progressCount,
      hasNonProgressTail: state.hasNonProgressTail,
      lastProgressEventMs: state.lastProgressEventMs,
    };
  } finally {
    fs.closeSync(descriptor);
  }
}

function loadRegistry(registryPath) {
  if (!fs.existsSync(registryPath)) {
    return { entries: {}, mtimeMs: null, valid: false };
  }
  try {
    const stat = fs.statSync(registryPath);
    const parsed = JSON.parse(fs.readFileSync(registryPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { entries: parsed, mtimeMs: stat.mtimeMs, valid: true };
    }
    warnOnce(`workers.json is not an object map: ${registryPath}`);
  } catch {
    warnOnce(`workers.json could not be parsed: ${registryPath}`);
  }
  return { entries: {}, mtimeMs: null, valid: false };
}

function loadControlSnapshot(controlPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(controlPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const state = ["active", "draining", "idle"].includes(parsed.state) ? parsed.state : null;
      if (state === null) warnOnce(`control.json state is not active, draining, or idle: ${controlPath}`);
      return { state, halt: parsed.halt === true, valid: true };
    }
    warnOnce(`control.json is not an object: ${controlPath}`);
  } catch {
    warnOnce(`control.json could not be parsed: ${controlPath}`);
  }
  return { state: null, halt: false, valid: false };
}

// "alive" / "dead" when the registry records a writer pid (verified by start time when recorded), "unknown" otherwise.
function writerPidState(registryEntry) {
  const visible = visibleState(registryEntry);
  if (visible) return visible === "live" ? "alive" : "dead";
  const pid = registryEntry && Number.isInteger(registryEntry.pid) ? registryEntry.pid : null;
  if (!pid || pid <= 0) return "unknown";
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (error) {
    alive = error.code === "EPERM";
  }
  if (!alive) return "dead";
  if (Number.isFinite(registryEntry.procStartEpoch)) {
    const actualEpoch = processStartEpoch(pid);
    if (Number.isFinite(actualEpoch) && actualEpoch !== registryEntry.procStartEpoch) return "dead";
  } else if (typeof registryEntry.procStart === "string" && registryEntry.procStart.trim()) {
    const actualStart = processStart(pid);
    if (actualStart && !sameStart(actualStart, registryEntry.procStart)) return "dead";
    if (!actualStart) {
      try { process.kill(pid, 0); } catch (error) { if (error.code !== "EPERM") return "dead"; }
    }
  }
  return "alive";
}

function collectLatestLogs(logsDir, registry = null) {
  let names = [];
  try {
    names = fs.readdirSync(logsDir);
  } catch {
    warnOnce(`logs directory not found yet: ${logsDir}`);
    return new Map();
  }

  const latestByIssue = new Map();
  for (const name of names) {
    const match = name.match(LOG_NAME_PATTERN);
    if (!match) continue;
    if (registry && !Object.prototype.hasOwnProperty.call(registry, match[1])) continue;
    const filePath = path.join(logsDir, name);
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const log = { issue: match[1], stage: match[2], attempt: match[3] ? Number(match[3]) : null, name, filePath, stat };
    const current = latestByIssue.get(log.issue);
    if (!current || stat.mtimeMs > current.stat.mtimeMs) latestByIssue.set(log.issue, log);
  }
  return latestByIssue;
}

// A report proves something about THIS log's writer only when it is at
// least as new as the log file's creation (a prior attempt's file proves
// nothing about a retry) and no more than one stall threshold behind the
// log's last event (the CLI appends its shutdown tail just after the worker
// writes the file).
function isFreshForLog(stat, log) {
  return (
    stat.mtimeMs >= log.stat.birthtimeMs &&
    stat.mtimeMs >= log.stat.mtimeMs - args.stallSec * 1000
  );
}

function hasPackIdentity(value) { return identity(value); }

// Only a managed CLI worker whose registry entry names this exact log, this
// stage, and a full A5 identity can produce a `report`.
function isCorrelatedDeliveryLog(log, registryEntry) {
  // Desktop and fallback transports deliberately have no JSONL correlation
  // surface. Their deliveries remain under the orchestrator's polling
  // contract.
  if (!workerTransport(registryEntry?.transport)?.correlatesReports) return false;
  if (registryEntry.stage !== log.stage) return false;
  const registryLogPath =
    typeof registryEntry.log === "string" ? path.resolve(expandHome(registryEntry.log)) : null;
  return registryLogPath === log.filePath && hasPackIdentity(registryEntry);
}

// The log of the attempt the REGISTRY names, never whichever log happens to
// carry the newest mtime. collectLatestLogs selects by mtime, so a superseded
// attempt that is still appending outranks the current one; its path then fails
// correlation and the current attempt would lose its report and liveness checks.
function registryGateAckLog(issueKey, registryEntry) {
  if (!workerTransport(registryEntry?.transport)?.correlatesReports) return null;
  if (!["mono-implement", "mono-deliver"].includes(registryEntry.stage)) return null;
  if (!hasPackIdentity(registryEntry)) return null;
  const filePath =
    typeof registryEntry.log === "string" ? path.resolve(expandHome(registryEntry.log)) : null;
  if (filePath === null) return null;
  const match = path.basename(filePath).match(LOG_NAME_PATTERN);
  if (!match || match[1] !== issueKey || match[2] !== registryEntry.stage) return null;
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  return {
    issue: match[1],
    stage: match[2],
    attempt: match[3] ? Number(match[3]) : null,
    name: path.basename(filePath),
    filePath,
    stat,
  };
}

// The stage report for this log, when one exists that is fresh and fully
// correlated.
function correlatedReport(log, reportsDir, registryEntry) {
  if (!isCorrelatedDeliveryLog(log, registryEntry)) return null;

  const reportPath = path.join(reportsDir, `${log.issue}-${log.stage}.json`);
  let reportStat;
  let report;
  try {
    reportStat = fs.statSync(reportPath);
    report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  } catch {
    return null;
  }
  if (!reportStat.isFile()) return null;

  // This is intentionally the exact v2 freshness predicate. Requiring the
  // report to be as new as the log would create false negatives when Codex
  // appends shutdown-tail events after the worker writes its report.
  if (!isFreshForLog(reportStat, log)) return null;

  if (report?.issue !== log.issue || report?.stage !== log.stage || !hasPackIdentity(report)) return null;
  for (const field of IDENTITY_FIELDS) {
    if (report[field] !== registryEntry[field]) return null;
  }
  if (report.stage === "mono-deliver" && (report.attempt !== log.attempt ||
      !correlatedDeliveryReport(report, reportStat, registryEntry, log.stat, args.stallSec))) return null;
  return { reportPath, stat: reportStat, report };
}

function checkReport(log, report, nowMs) {
  if (report === null) return;
  const { reportPath, stat: reportStat } = report;

  const version = `${reportStat.mtimeMs}:${reportStat.size}`;
  if (emittedReportVersions.get(reportPath) === version) return;
  emittedReportVersions.set(reportPath, version);
  emitEvent(
    "report",
    log.issue,
    `report ${path.basename(reportPath)} is fresh and identity-matched (version ${version})`,
    `report:${reportPath}:${version}`,
    nowMs
  );
}

function emitDeath(event, issue, detail, entry, log, nowMs) {
  let recorded;
  try { if (entry) recorded = recordWorkerDeath(args.root, entry, nowMs); }
  catch (error) {
    emitEvent("warning", issue, `death journal: ${error.message}`, `death-journal:${issue}`, nowMs);
    return;
  }
  const { cause, resetsAt } = recorded ?? workerDeath(log, undefined, undefined, nowMs) ?? { cause: "other" };
  const reset = cause !== USAGE_LIMIT ? "" : resetsAt ? ` resets ${new Date(resetsAt).toISOString()}` : " reset time unknown";
  const key = `${event}:${entry?.log ?? log}:${recorded?.instance ?? "legacy"}`;
  if (recorded && recorded.retryAt === null) {
    const commands = switchCommands(args.root, entry, cause, resetsAt);
    emitEvent("parked", issue, `reason=needs-decision cause=${cause}${reset || " repeated without progress"}; ${commands ? `continue on another model: ${commands}; or ` : ""}${DEATH_EXITS}`, key, nowMs);
    return;
  }
  const next = recorded ? `; resume.mjs on the same attempt at ${new Date(recorded.retryAt).toISOString()}` : "";
  emitEvent(event, issue, `${detail} cause=${cause}${reset}${next}`, key, nowMs);
}

function emitLiveRun(entry, waiting, nowMs) {
  if (!entry.pins || effectivePins(entry).liveRun !== true) return;
  const heads = new Set(liveRunRequestHeads(entry.pins));
  if (waiting?.reason === LIVE_RUN_WAIT && waiting.until >= nowMs && waiting.issue === entry.issue &&
      samePath(waiting.pins?.file, entry.pins.file) && waiting.pins?.digest === entry.pins.digest &&
      /^[a-f0-9]{40}$/u.test(waiting.head ?? "")) heads.add(waiting.head);
  for (const head of heads) if (!readLiveRun(head, entry.pins))
    emitEvent("live-run", entry.issue, `live run needed: ${entry.issue} head ${head} attempt ${entry.attempt}`, `live-run:${entry.issue}:${entry.attempt}:${head}`, nowMs);
}

function statSignature(target) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false, bigint: true });
  return stat ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : "missing";
}

function progressStopSignature(root, issue, attempt) {
  const parts = [];
  const evidenceRoots = new Set();
  for (let a = 1; a <= attempt; a += 1) {
    const pinsFile = path.join(root, "dispatch", `${issue}-a${a}`, "pins.json");
    const sig = statSignature(pinsFile);
    parts.push(`p${a}:${sig}`);
    if (sig !== "missing") {
      try {
        const ev = JSON.parse(fs.readFileSync(pinsFile, "utf8")).evidenceRoot;
        if (typeof ev === "string" && path.isAbsolute(ev)) evidenceRoots.add(ev);
      } catch {}
    }
    parts.push(`r${a}:${statSignature(path.join(root, "consumed", `${issue}-a${a}`, "rounds"))}`);
  }
  for (const ev of [...evidenceRoots].sort()) {
    parts.push(`h:${ev}:${statSignature(path.join(ev, "history"))}`);
  }
  const qaDir = path.join(root, "qa", issue);
  const qaSig = statSignature(qaDir);
  parts.push(`qa:${qaSig}`);
  if (qaSig !== "missing") {
    try {
      for (const head of fs.readdirSync(qaDir).sort()) {
        parts.push(`q:${head}:${statSignature(path.join(qaDir, head, "task-report.json"))}`);
      }
    } catch {}
  }
  return parts.join("|");
}

function cachedProgressStop(root, issue, attempt) {
  const key = `${issue}:${attempt}`;
  const signature = progressStopSignature(root, issue, attempt);
  const cached = progressStopCache.get(key);
  if (cached && cached.signature === signature) return cached.stop;
  const stop = progressStop(issuePasses(root, issue, attempt));
  progressStopCache.set(key, { signature, stop });
  return stop;
}

function emitDeliveryWarnings(entry, nowMs) {
  if (entry?.stage !== "mono-deliver") return;
  const file = path.join(args.root, "reports", `${entry.issue}-ship-wait-a${entry.attempt}.json`);
  let state;
  try {
    state = JSON.parse(fs.readFileSync(file, "utf8"));
    if (state?.until >= nowMs && (state.reason !== LIVE_RUN_WAIT || state.limitExceeded === true) && writerPidState(entry) === "alive")
      emitEvent("warning", entry.issue, `evidenceLimitSec exceeded; waiting for Ship evidence${state.timing ? `; ${state.timing}` : ""}`, `ship-warning:${entry.issue}:${entry.attempt}`, nowMs);
  } catch {}
  try { emitLiveRun(entry, state, nowMs); } catch (error) { warnOnce(`live-run ${entry.issue}: ${error.message}`); }
  if (entry.pins) {
    const stop = cachedProgressStop(args.root, entry.issue, entry.attempt);
    if (stop) emitEvent("warning", entry.issue, `progressStop: ${stop}`, `progress-warning:${entry.issue}:${entry.attempt}`, nowMs);
  }
}

function isDecisionWaitPhase(latestPhase, log, entry) {
  if (!latestPhase) return false;
  if (log.stat.mtimeMs > latestPhase.stat.mtimeMs + args.stallSec * 1000) return false;
  const publishedMs = Date.parse(latestPhase.report?.publishedAt);
  const anchorMs = Number.isFinite(publishedMs) ? Math.max(publishedMs, latestPhase.stat.mtimeMs) : latestPhase.stat.mtimeMs;
  if (Date.parse(entry?.last_activity_at) > anchorMs) return false;
  const { status, phase_result: result, reason } = latestPhase.report ?? {};
  const phase = latestPhase.report?.phase ?? latestPhase.report?.capsule?.phase;
  if (STOP_STATES.has(result) || (STOP_STATES.has(status) && (reason || !TRANSITION_RESULTS.has(result)))) return true;
  if ((status === "green" || result === "green") && (phase ?? "ship") === "ship") return true;
  return false;
}

// `log` here is the ATTEMPT log: the scan passes the registry-named attempt when
// there is one and the mtime-selected log otherwise, so a superseded attempt that
// keeps writing cannot hide the silence of the current one.
function checkLog(log, report, registry, nowMs, phasePending = false, latestPhase = null, getPower = powerEvents, collecting = false) {
  const registryEntry = registry[log.issue];
  // A visible session writes no journal here: its silence says nothing, its reports and phases are checked elsewhere.
  if (isStopRequested(registryEntry) || visibleState(registryEntry)) {
    commandObservations.delete(log.filePath);
    progressObservations.delete(log.filePath);
    return;
  }
  const transport = workerTransport(registryEntry?.transport) ?? workerTransport("codex-cli");
  const inspection = inspectLog(log.filePath, transport);
  const { firstLine, hasJsonEvent } = inspection;
  const activityMs = transport.activityTime(log.stat);
  const wallAgeMs = Math.max(0, nowMs - activityMs);
  const awakeAgeMs = wallAgeMs >= args.stallSec * 1000 ? awakeWindow(activityMs, nowMs, getPower(activityMs)).ms : wallAgeMs;
  const ageSec = Math.round(awakeAgeMs / 1000);
  const pidState = writerPidState(registryEntry);
  const decisionWait = isDecisionWaitPhase(latestPhase, log, registryEntry);
  const commandRun = transport.runningCommandState?.(registryEntry) ?? inspection.commandRun;
  let command = commandObservations.get(log.filePath);
  const commandInspectionPending = transport.transport === "codex-cli" && inspection.caughtUp === false;
  if ((!commandRun && !commandInspectionPending) || pidState !== "alive") {
    commandObservations.delete(log.filePath);
    command = null;
  } else if (commandRun && (!command || command.run !== commandRun || command.pid !== registryEntry.pid || command.procStart !== registryEntry.procStart)) {
    command = {
      run: commandRun,
      pid: registryEntry.pid,
      procStart: registryEntry.procStart,
      since: nowMs,
      outputCount: inspection.caughtUp !== false ? inspection.commandOutputCount : null,
    };
    commandObservations.set(log.filePath, command);
  } else if (command && inspection.caughtUp !== false) {
    if (command.outputCount === null || inspection.commandOutputCount < command.outputCount) {
      command.outputCount = inspection.commandOutputCount;
    } else if (inspection.commandOutputCount > command.outputCount) {
      command.outputCount = inspection.commandOutputCount;
      command.since = nowMs;
      command.expiredEmitted = false;
    }
  }
  let progressObs = progressObservations.get(log.filePath);
  if (pidState !== "alive") {
    progressObservations.delete(log.filePath);
    progressObs = null;
  } else if (inspection.caughtUp !== false) {
    if (!progressObs || progressObs.pid !== registryEntry.pid || progressObs.procStart !== (registryEntry.procStart ?? null)) {
      const initialSince = inspection.hasNonProgressTail
        ? (Number.isFinite(inspection.lastProgressEventMs) && inspection.lastProgressEventMs <= nowMs ? inspection.lastProgressEventMs : nowMs)
        : Math.min(nowMs, log.stat.mtimeMs);
      progressObs = { count: inspection.progressCount, pid: registryEntry.pid, procStart: registryEntry.procStart ?? null, since: initialSince, hungHandled: false };
      progressObservations.set(log.filePath, progressObs);
    } else if (inspection.progressCount > progressObs.count) {
      progressObs.count = inspection.progressCount;
      progressObs.since = nowMs;
      progressObs.hungHandled = false;
    }
  }

  if ((transport.transport === "codex-cli" || transport.transport === "agy-cli") && registryEntry?.thread_id === null &&
      pidState === "dead" && inspection.scanComplete && !inspection.hasThreadStarted &&
      isCorrelatedDeliveryLog(log, registryEntry)) {
    emitDeath("spawn-fail", log.issue, "writer exited before thread.started (" + log.name + ")", registryEntry, log.filePath, nowMs);
    return;
  }

  if (inspection.scanComplete && firstLine !== null && !hasJsonEvent) {
    // A non-empty log with no JSON events means the spawn command failed
    // before Codex started a thread; report it immediately.
    emitEvent(
      "spawn-fail",
      log.issue,
      `log has no JSON events; first line: "${truncateForDetail(firstLine)}" (${log.name})`,
      `spawn-fail:${log.name}`,
      nowMs
    );
    return;
  }
  if (firstLine !== null && !isJsonEventLine(firstLine)) {
    warnOnce(
      `non-JSON contamination before valid JSON events in ${log.name}: "${truncateForDetail(firstLine)}"`
    );
  }

  const reportStat = report?.stat ?? null;
  const hasFreshReport = reportStat !== null && isFreshForLog(reportStat, log);
  const turn = transport.turnState?.(registryEntry);
  if (turn && !report && !decisionWait) {
    const event = turn.status === "failed" ? "failed" : "completed-without-report";
    const detail = `${turn.status} turn without an attempt-correlated terminal report; resume the same session for a report`;
    if (event === "failed") emitDeath(event, log.issue, detail, registryEntry, log.filePath, nowMs);
    // The worker may end its turn while the collector works on its round: the result will wake it.
    else if (!collecting) emitEvent(event, log.issue, detail, `${event}:${log.name}:${registryEntry?.pid ?? ""}:${registryEntry?.procStart ?? ""}`, nowMs, Infinity);
    return;
  }
  const hasResumeOffsetAtEnd = Number.isFinite(registryEntry?.logOffset) && log.stat.size <= registryEntry.logOffset;
  const completedCurrentTurn = inspection.turnOutcome === "completed" && !hasResumeOffsetAtEnd;
  if (!turn && pidState === "dead" && completedCurrentTurn &&
      !hasFreshReport && !decisionWait) {
    const detail = `completed turn without an attempt-correlated terminal report (${log.name}); resume the same session for a report`;
    emitEvent(
      "completed-without-report",
      log.issue,
      detail,
      `completed-without-report:${log.name}:${registryEntry?.pid ?? ""}:${registryEntry?.procStart ?? ""}`,
      nowMs,
      Infinity
    );
    return;
  }
  // MONO-847 (U2): live process with no real progress for 60 awake minutes (reconnect/retry
  // errors do not reset progress) emits one advisory EVENT:long-command for inspection without
  // sending any signal. Never kill live work on a timer.
  if (pidState === "alive" && progressObs && !command && !commandInspectionPending &&
      !phasePending && !decisionWait && !hasFreshReport &&
      inspection.turnOutcome !== "completed" && !progressObs.hungHandled &&
      nowMs - progressObs.since >= hangLimitMs) {
    const awake = awakeWindow(progressObs.since, nowMs, getPower(progressObs.since));
    if (awake.ms >= hangLimitMs) {
      progressObs.hungHandled = true;
      emitEvent(
        "long-command",
        log.issue,
        `log ${log.name} no progress for ${awake.text} (live pid ${registryEntry.pid}); inspect progress`,
        `long-command:no-progress:${log.name}:${registryEntry.pid}:${registryEntry.procStart ?? ""}:${progressObs.count}`,
        nowMs,
        Infinity
      );
      return;
    }
  }
  const ordinaryCommand = !phasePending && !hasFreshReport && !decisionWait ? command : null;
  if (ordinaryCommand && inspection.caughtUp === false && pidState === "alive") {
    oneShotNeedsRescan = true;
    return;
  }
  if (ordinaryCommand && nowMs - ordinaryCommand.since >= commandLimitMs &&
      awakeWindow(ordinaryCommand.since, nowMs, getPower(ordinaryCommand.since)).ms >= commandLimitMs) {
    if (!ordinaryCommand.expiredEmitted) {
      ordinaryCommand.expiredEmitted = true;
      const runKey = typeof ordinaryCommand.run === "string" ? `:${ordinaryCommand.run}` : "";
      emitEvent(
        "long-command",
        log.issue,
        `log ${log.name} last event ${ageSec}s ago (stall threshold ${args.stallSec}s); идёт команда дольше 60 минут`,
        `long-command:${log.name}:${ordinaryCommand.pid}:${ordinaryCommand.procStart ?? ""}${runKey}:${ordinaryCommand.outputCount ?? 0}`,
        nowMs,
        Infinity
      );
    }
    return;
  }
  if (ageSec < args.stallSec) {
    emittedAt.delete(`deadline:${log.name}`);
    emittedAt.delete(`stall:${log.name}`);
    return;
  }
  if (hasFreshReport || decisionWait) return;

  // Catch-up may defer only ordinary classification, never a protocol deadline.
  // A large completion record must not leave a stale start in the command set.
  if (!phasePending &&
      inspection.caughtUp === false && pidState === "alive") {
    oneShotNeedsRescan = true;
    return;
  }
  if (ordinaryCommand) return;

  if (pidState === "dead" || (pidState !== "alive" && ageSec >= args.stallSec * 2)) {
    // MONO-847 (U1): a cleanly finished turn is not a crash; emit EVENT:dead only without
    // a completed turn (abrupt exit, truncated turn, host reboot / reused PID, or failed turn).
    if (completedCurrentTurn) return;
    if (wakeReportedFailed.has(`${log.issue}:${registryEntry?.pid ?? ""}:${registryEntry?.procStart ?? ""}`)) return;
    const detail = pidState === "dead"
      ? `log ${log.name} silent for ${ageSec}s and writer pid ${registryEntry.pid} is gone`
      : `log ${log.name} silent for ${ageSec}s (over 2x stall threshold ${args.stallSec}s) with no writer evidence`;
    emitDeath("dead", log.issue, detail, registryEntry, log.filePath, nowMs);
  } else {
    emitEvent(
      "deadline",
      log.issue,
      `log ${log.name} last event ${ageSec}s ago (stall threshold ${args.stallSec}s)`,
      `deadline:${log.name}`,
      nowMs
    );
  }
}

function checkRegistry(registry, nowMs) {
  for (const [issueKey, entry] of Object.entries(registry)) {
    if (isStopRequested(entry) || visibleState(entry)) continue;
    // Log-based liveness applies to managed CLI workers: desktop and
    // fallback transports have no JSONL log by design and are monitored
    // through their own runtime signals.
    if (entry?.transport && !workerTransport(entry.transport)?.logLiveness) continue;
    const logPath = entry && typeof entry.log === "string" ? path.resolve(expandHome(entry.log)) : null;
    let hasReadableLog = false;
    if (logPath !== null) {
      try {
        hasReadableLog = fs.statSync(logPath).isFile();
        if (hasReadableLog) fs.accessSync(logPath, fs.constants.R_OK);
      } catch {
        hasReadableLog = false;
      }
    }
    if (!hasReadableLog) {
      const pidState = writerPidState(entry);
      if (wakeReportedFailed.has(`${issueKey}:${entry?.pid ?? ""}:${entry?.procStart ?? ""}`)) continue;
      if (pidState !== "alive") {
        emitDeath("dead", issueKey, "registry entry has no readable attempt log", entry, logPath, nowMs);
        continue;
      }
      emitEvent(
        "dead",
        issueKey,
        `workers.json entry (stage ${entry?.stage ?? "unknown"}) has no live log file`,
        `dead:registry:${issueKey}`,
        nowMs
      );
    }
  }
}

function formatSleepDuration(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return s > 0 ? `${h}h${m}m${s}s` : `${h}h${m}m`;
  if (m > 0) return s > 0 ? `${m}m${s}s` : `${m}m`;
  return `${s}s`;
}

function workerCrashedAcrossSleep(issueKey, entry, latestLogs, reportsDir, nowMs) {
  if (isStopRequested(entry)) return false;
  if (entry?.transport && !workerTransport(entry.transport)?.logLiveness) return false;
  const pidState = writerPidState(entry);
  if (pidState !== "dead") return false;
  const log = registryGateAckLog(issueKey, entry) ?? latestLogs.get(issueKey) ?? null;
  if (!log) return true;
  const report = correlatedReport(log, reportsDir, entry);
  if (report !== null && isFreshForLog(report.stat, log)) return false;
  const transport = workerTransport(entry?.transport) ?? workerTransport("codex-cli");
  const turn = transport.turnState?.(entry);
  if (turn && turn.status !== "failed") return false;
  const inspection = inspectLog(log.filePath, transport);
  const hasResumeOffsetAtEnd = Number.isFinite(entry?.logOffset) && log.stat.size <= entry.logOffset;
  if (inspection.turnOutcome === "completed" && !hasResumeOffsetAtEnd) return false;
  if (entry?.stage === "mono-deliver" && isCorrelatedDeliveryLog(log, entry) &&
      readPhaseReports(issueKey, entry, reportsDir, nowMs).phases.some(phase => isDecisionWaitPhase(phase, log, entry))) return false;
  return true;
}

// MONO-849 (U6): after host wake with work in flight (registered workers or open waits),
// emit one EVENT:wake summarizing sleep interval, reason, battery/charging state, and crashed
// workers without counting sleep toward deadlines/attempts or restarting anything.
function checkWake(registry, latestLogs, reportsDir, nowMs, getPower) {
  const registryEntries = Object.entries(registry);
  let openWaits = [];
  try {
    openWaits = Object.values(readWaits(args.root)).filter(item => item?.status === "open");
  } catch {}
  if (registryEntries.length === 0 && openWaits.length === 0) return;
  let earliestWorkMs = Infinity;
  for (const [issueKey, entry] of registryEntries) {
    for (const candidate of [Date.parse(entry?.spawned_at), Date.parse(entry?.last_activity_at)]) {
      if (Number.isFinite(candidate) && candidate < earliestWorkMs) earliestWorkMs = candidate;
    }
    const log = registryGateAckLog(issueKey, entry) ?? latestLogs.get(issueKey);
    if (log?.stat) {
      for (const candidate of [log.stat.birthtimeMs, log.stat.mtimeMs]) {
        if (Number.isFinite(candidate) && candidate > 0 && candidate < earliestWorkMs) earliestWorkMs = candidate;
      }
    }
  }
  for (const wait of openWaits) {
    const openedMs = Date.parse(wait.openedAt);
    if (Number.isFinite(openedMs) && openedMs < earliestWorkMs) earliestWorkMs = openedMs;
  }
  if (!Number.isFinite(earliestWorkMs)) earliestWorkMs = Date.parse(startedAt);
  const events = getPower(earliestWorkMs);
  if (!Array.isArray(events) || events.length === 0) return;
  const episodes = sleepEpisodes(events, earliestWorkMs, nowMs);
  if (episodes.length === 0) return;
  const unseen = episodes.filter(ep => !emittedAt.has(`wake:${ep.sleepAt}:${ep.wakeAt}`));
  if (unseen.length === 0) return;
  const failed = [];
  for (const [issueKey, entry] of registryEntries) {
    if (workerCrashedAcrossSleep(issueKey, entry, latestLogs, reportsDir, nowMs)) {
      failed.push(issueKey);
      wakeReportedFailed.add(`${issueKey}:${entry?.pid ?? ""}:${entry?.procStart ?? ""}`);
    }
  }
  const batt = batteryStatus();
  const battPart = batt ? batt.text : "unavailable";
  const failedPart = failed.length > 0 ? failed.join(",") : "none";
  for (const ep of unseen) {
    const sleepIso = new Date(ep.sleepAt).toISOString();
    const wakeIso = new Date(ep.wakeAt).toISOString();
    const darkPart = ep.darkWakes > 0 ? `, darkWake=${ep.darkWakes}` : "";
    const reasonPart = ep.reason ?? "unknown";
    const detail = `interval=${sleepIso}..${wakeIso} (${formatSleepDuration(ep.durationMs)}${darkPart}) reason=${reasonPart} battery=${battPart} failed=${failedPart}`;
    emitEvent("wake", "-", detail, `wake:${ep.sleepAt}:${ep.wakeAt}`, nowMs, Infinity);
  }
}

function emitPendingLateRemarks(journal, nowMs) {
  const pending = pendingRemarksToEmit(journal);
  const batch = [];
  const needStamp = [];
  for (const remark of pending) {
    const versionKey = `${remark.repo.toLowerCase()}:${remark.id}:${remark.version}`;
    if (emittedLateRemarks.has(versionKey)) {
      needStamp.push(remark);
      continue;
    }
    if (batch.length >= MAX_LATE_REMARK_EMITS_PER_TICK) continue;
    const parts = [String(remark.pr), remark.id, `version=${remark.version}`, `author=${remark.author}`, `updatedAt=${remark.updatedAt}`];
    if (remark.urgent) parts.push("urgent=true");
    if (remark.url) parts.push(`url=${remark.url}`);
    const detail = parts.join(" ");
    batch.push({ remark, versionKey, entry: { event: "late-remark", target: remark.repo, detail, nowMs } });
  }
  if (batch.length > 0) {
    try {
      appendEvents(args.root, batch.map(item => item.entry), { nonBlocking: true });
    } catch (error) {
      if (error?.code === "ELOCKED") {
        if (needStamp.length > 0) {
          try { markLateRemarksEmitted(args.root, needStamp, { nowMs }); } catch {}
        }
        return;
      }
    }
    for (const item of batch) {
      emittedLateRemarks.add(item.versionKey);
      emittedAt.set(`late-remark:${item.versionKey}`, nowMs);
      lastEventAtMs = nowMs;
      console.log(`${new Date(nowMs).toISOString()} EVENT:late-remark ${item.remark.repo} ${item.entry.detail}`);
      needStamp.push(item.remark);
    }
  }
  if (needStamp.length > 0) {
    try { markLateRemarksEmitted(args.root, needStamp, { nowMs }); } catch {}
  }
}

function emitCombinedLateRemarkFailure(summary, nowMs) {
  const errKey = "late-remark-error";
  if (!emittedAt.has(errKey)) console.error(`watch-workers: late-remarks: ${summary}`);
  emitEvent("warning", "-", `late-remark check failed: ${truncateForDetail(summary)}; will retry`, errKey, nowMs, Infinity);
}

// MONO-854: In persistent mode, read late-remarks.json once per tick, record
// firstStartedAt before any gh call, emit only pending remarks missing emittedAt
// (capped per tick and appended to events.jsonl in one write), and crawl merged PRs
// (14-day window) asynchronously on the 10-awake-minute cadence.
function checkLateRemarks(nowMs, getPower) {
  if (args.once) return;
  let journal = readLateRemarksJournal(args.root);
  emitPendingLateRemarks(journal, nowMs);

  const repos = reposFromJournal(journal, configuredRepos);
  if (repos.length === 0) return;
  if (!journal.firstStartedAt) {
    const started = ensureLateRemarksStarted(args.root, { nowMs, journal });
    if (!started.locked) return;
    journal = started.journal;
  }

  if (lateRemarkScanInFlight) return;
  const dueRepos = repos.filter(repo => isLateRemarkRepoDue(journal.repos[repo], nowMs, args.lateRemarkIntervalSec, getPower));
  if (dueRepos.length === 0) return;

  lateRemarkScanInFlight = true;
  scanLateRemarks({
    root: args.root,
    repos: dueRepos,
    journal,
    nowMs,
    intervalSec: args.lateRemarkIntervalSec,
    power: getPower,
  }).then(result => {
    if (result.busy) return;
    if (result.journal) emitPendingLateRemarks(result.journal, Date.now());
    if (result.errors.length > 0) {
      const reposFailed = [...new Set(result.errors.map(e => e.repo))].join(",");
      emitCombinedLateRemarkFailure(`${reposFailed}: ${result.errors[0].error || "gh unavailable"}`, Date.now());
    } else if (result.scanned.length > 0) {
      emittedAt.delete("late-remark-error");
    }
  }).catch(error => {
    emitCombinedLateRemarkFailure(error?.message ?? String(error), Date.now());
  }).finally(() => {
    lateRemarkScanInFlight = false;
  });
}

// MONO-1118: Daily Linear reconcile enqueue (24 awake hours) + batched EVENT:linear-sync
// (immediate / max once per 10 awake minutes for new records, then hourly awake reminder while non-empty).
function checkLinearSync(nowMs, getPower) {
  if (args.once) return;
  let state = readLinearSyncState(args.root);
  let stateDirty = false;
  if (!state.lastReconcileAt && !state.reconcileAnchorAt) {
    state = { ...state, reconcileAnchorAt: new Date(nowMs).toISOString() };
    stateDirty = true;
  } else if (isReconcileDue(state, nowMs, args.reconcileIntervalSec, getPower)) {
    const queued = enqueueReconcile({ root: args.root, repos: configuredRepos, nowMs });
    if (queued?.ok) {
      state = { ...state, lastReconcileAt: new Date(nowMs).toISOString() };
      stateDirty = true;
    }
  }
  if (stateDirty) writeLinearSyncState(args.root, state);

  const { pending } = readOutbox(args.root, { strict: false, warn: (msg) => warnOnce(`linear-sync: ${msg}`) });
  if (pending.length === 0) {
    emittedLinearSyncIds.clear();
    if (state.emittedIds.length > 0) writeLinearSyncState(args.root, { ...state, emittedIds: [] });
    return;
  }
  const shown = new Set([...emittedLinearSyncIds, ...(state.emittedIds ?? [])]);
  const hasNew = pending.some(rec => !shown.has(rec.id));

  const effectiveState = lastLinearSyncEmitMs > (Date.parse(state.lastEmittedAt ?? "") || 0)
    ? { ...state, lastEmittedAt: new Date(lastLinearSyncEmitMs).toISOString() }
    : state;
  const due = hasNew
    ? isNotifyDue(effectiveState, nowMs, args.linearSyncIntervalSec, getPower)
    : isRemindDue(effectiveState, nowMs, args.linearSyncRemindSec, getPower);
  if (!due) return;

  const entry = { event: "linear-sync", target: String(pending.length), detail: "pending", nowMs };
  let records;
  try {
    records = appendEvents(args.root, [entry], { nonBlocking: true });
  } catch (error) {
    if (error?.code === "ELOCKED") return;
    throw error;
  }
  const line = records?.[0]?.line ?? `${new Date(nowMs).toISOString()} EVENT:linear-sync ${pending.length} pending`;
  console.log(line);
  lastEventAtMs = nowMs;
  lastLinearSyncEmitMs = nowMs;
  emittedLinearSyncIds.clear();
  for (const rec of pending) emittedLinearSyncIds.add(rec.id);
  writeLinearSyncState(args.root, {
    ...state,
    lastEmittedAt: new Date(nowMs).toISOString(),
    emittedIds: pending.map(r => r.id),
  });
}

function checkIdle(registrySnapshot, controlState, nowMs, getPower = powerEvents) {
  if (!registrySnapshot.valid) return;
  if (Object.keys(registrySnapshot.entries).length !== 0) {
    emittedAt.delete("idle:root");
    return;
  }
  const idleSinceMs = Math.max(registrySnapshot.mtimeMs ?? 0, lastEventAtMs ?? 0);
  const wallIdleMs = Math.max(0, nowMs - idleSinceMs);
  if (wallIdleMs < args.idleSec * 1000) return;
  const awakeIdleMs = awakeWindow(idleSinceMs, nowMs, getPower(idleSinceMs)).ms;
  if (awakeIdleMs < args.idleSec * 1000) return;
  emitEvent(
    "idle",
    "-",
    `registry has no active workers for ${Math.round(awakeIdleMs / 1000)}s (idle threshold ${args.idleSec}s; control ${controlState ?? "unknown"})`,
    "idle:root",
    nowMs
  );
}

function readPhaseReports(issueKey, entry, reportsDir, nowMs, { emitRejections = false } = {}) {
  const dirs = [reportsDir, ...(typeof entry.worktree === "string" ? [path.join(entry.worktree, ".orchestrator")] : [])];
  const phases = [];
  for (const name of ["mono-deliver", "phase-code", "phase-preflight", "phase-ship"]) {
    const present = dirs.map(dir => path.join(dir, `${issueKey}-${name}.json`)).filter(fs.existsSync);
    if (!present.length) continue;
    const isPhaseFile = file => { try { return JSON.parse(fs.readFileSync(file, "utf8"))?.kind === "phase"; } catch { return false; } };
    if (present.length > 1) { if (name !== "mono-deliver" || present.some(isPhaseFile)) return { conflict: true, phases }; continue; }
    try {
      const file = present[0], stat = fs.statSync(file);
      if (stat.size > 4 * 1024 * 1024 || stat.mtimeMs > nowMs + FS_TIMESTAMP_SLACK_MS) continue;
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (name === "mono-deliver" && raw?.kind !== "phase") continue;
      const report = validatePhase(raw);
      const mismatches = ["issue", "attempt", ...IDENTITY_FIELDS].filter(key => report[key] !== entry[key]);
      if (mismatches.length) {
        const version = `${stat.mtimeMs}:${stat.size}:${mismatches.join(",")}`;
        if (emitRejections && emittedRejectedPhaseVersions.get(file) !== version) {
          emittedRejectedPhaseVersions.set(file, version);
          emitEvent("phase-rejected", issueKey, `phase report ${path.basename(file)} rejected for attempt ${entry.attempt}: identity mismatch (${mismatches.join(", ")})`, `phase-rejected:${file}:${version}`, nowMs);
        }
        continue;
      }
      const publishedAtMs = Date.parse(report.publishedAt);
      if (emitRejections && (!Number.isFinite(publishedAtMs) || publishedAtMs > nowMs + FS_TIMESTAMP_SLACK_MS)) continue;
      phases.push({ file, stat, report, publishedAtMs });
    } catch {}
  }
  return { conflict: false, phases };
}

function checkPhase(log, entry, nowMs) {
  if (entry?.stage !== "mono-deliver" || !isCorrelatedDeliveryLog(log, entry)) return false;
  const roots = [args.root, path.join(entry.worktree, ".orchestrator")];
  const { conflict, phases } = readPhaseReports(log.issue, entry, path.join(roots[0], "reports"), nowMs, { emitRejections: true });
  if (conflict) { warnOnce(`phase report in both locations for ${log.issue}`); return false; }
  for (const { file, stat, report } of phases) {
    const version = `${stat.mtimeMs}:${stat.size}`;
    const key = `phase:${file}`;
    if (emittedReportVersions.get(key) !== version) {
      if (report.phase === "ship" && report.status === "green") {
        try {
          const { report: confirmed } = confirmedShip(args.root, entry);
          const grants = entry.pins ? effectivePins(entry).workerWritableRoots : undefined;
          recordGreenShip({ root: args.root, worktree: entry.worktree, grants }, confirmed);
        } catch (error) {
          warnOnce(`green Ship publication unconfirmed for ${entry.issue}: ${error.message}`);
          return { awaitingGreenShip: true };
        }
      }
      emittedReportVersions.set(key, version);
      emitEvent("phase", log.issue, `phase ${report.phase} sequence ${report.sequence}: ${file}`, `phase:${file}:${version}`, nowMs);
    }
  }
  phases.sort((a, b) => b.publishedAtMs - a.publishedAtMs || b.report.sequence - a.report.sequence);
  // MONO-481: a round held for the host's screen check needs the orchestrator; the collector notes it in the
  // host-owned ledger until a result for that head exists. Repeats every --repeat-sec while the note stands.
  try {
    const note = JSON.parse(fs.readFileSync(screenCheckRequestFile(args.root, log.issue, entry.attempt), "utf8"));
    if (/^[a-f0-9]{40}$/.test(note.head ?? "") && note.issue === log.issue && note.attempt === entry.attempt) {
      // MONO-521: a check by items with unfinished items asks for its continuation, not a new check.
      let unfinished = null;
      try {
        const result = JSON.parse(fs.readFileSync(path.join(path.dirname(screenCheckRequestFile(args.root, log.issue, entry.attempt)), "screen-check", `${note.head}.json`), "utf8"));
        if (result.head === note.head && result.outcome === "continue" && Array.isArray(result.unfinished)) unfinished = result.unfinished.length;
      } catch {}
      emitEvent("screen-check", log.issue, `screen check needed: ${log.issue} head ${note.head} attempt ${entry.attempt}` +
        (unfinished === null ? "" : ` (continuation: ${unfinished} items without a result)`), `screen-check:${log.issue}:${entry.attempt}:${note.head}`, nowMs);
    }
  } catch {}
  // A review round in flight: the worker's round request has no result yet. It waits only
  // while the collector of this attempt lives; a stopped collector is a stall to report.
  const roundFile = [path.join(roots[0], "reports", roundRequestName(log.issue, entry.attempt)),
    path.join(roots[1], roundRequestName(log.issue, entry.attempt))].find(file => fs.existsSync(file));
  const latest = phases[0] ?? null;
  if (!roundFile) return phases.length ? { waiting: false, pending: false, latest } : false;
  try {
    const round = JSON.parse(fs.readFileSync(roundFile, "utf8"));
    if (admissionFor(readLedger(args.root, log.issue, entry.attempt), round.request?.collectionId)?.result) return { waiting: false, pending: false, latest };
  } catch { return { waiting: false, pending: false, latest }; }
  const transport = workerTransport(entry.transport);
  const collecting = collectorAlive(args.root, log.issue, entry.attempt);
  const waiting = collecting && (!transport?.waitingPhase ||
    (writerPidState(entry) === "alive" && processStart(entry.pid) === entry.procStart && transport.waitingPhase(entry, roundFile) !== null));
  return { waiting, collecting, pending: true, latest };
}

// A worker that stopped (parked, blocked, needs a decision, failed) or finished
// green needs the orchestrator now, not when it next opens a report. The newest
// correlated stage report or phase capsule of this attempt decides; the event
// repeats every --repeat-sec while that state stands and the Issue stays
// registered. Log growth past the shutdown tail or a registry launch time
// after the publication means a resume; a new attempt or deregistration drops
// the old state by correlation, so the reminder stops on any reaction.
const STOP_STATES = new Set(["parked", "failed", "needs-owner", ...PARKED_REASONS]);
// Older reports pair status parked with a transition result and no reason; that is a hand-off, not a stop.
const TRANSITION_RESULTS = new Set(["implemented-needs-preflight", "ready", "in-progress"]);

function stopDetail(value) {
  return typeof value === "string" && value.trim() ? value.trim().replace(/\s+/g, "_").slice(0, DETAIL_SNIPPET_LENGTH) : "-";
}

function checkStop(log, entry, report, latestPhase, nowMs) {
  const candidates = [];
  if (latestPhase) candidates.push({ file: latestPhase.file, stat: latestPhase.stat, report: latestPhase.report });
  // The snapshot correlatedReport already checked: no second read that a replacement could split.
  if (report !== null) candidates.push({ file: report.reportPath, stat: report.stat, report: report.report });
  const at = candidate => { const ms = Date.parse(candidate.report?.publishedAt); return Number.isFinite(ms) ? ms : candidate.stat.mtimeMs; };
  candidates.sort((a, b) => at(b) - at(a));
  const source = candidates[0];
  if (!source || log.stat.mtimeMs > source.stat.mtimeMs + args.stallSec * 1000) return;
  // A resume after the publication registers a new launch time: the worker runs again.
  if (Date.parse(entry?.last_activity_at) > Math.max(at(source), source.stat.mtimeMs)) return;
  const { status, phase_result: result, reason, next, sequence, attempt } = source.report ?? {};
  const phase = source.report?.phase ?? source.report?.capsule?.phase;
  let event = null;
  if (STOP_STATES.has(result) || (STOP_STATES.has(status) && (reason || !TRANSITION_RESULTS.has(result)))) event = "parked";
  else if ((status === "green" || result === "green") && (phase ?? "ship") === "ship") event = "green";
  if (event === null) return;
  const why = reason ?? (STOP_STATES.has(result) ? result : status);
  const where = `phase=${stopDetail(phase ?? log.stage)}`, then = `next=${stopDetail(next)}`;
  const detail = `${event === "parked" ? `reason=${stopDetail(why)} ${then} ${where}` : `${where} ${then}`}` +
    ` sequence=${sequence ?? "-"} attempt=${attempt ?? log.attempt ?? "-"} report=${path.basename(source.file)}`;
  emitEvent(event, log.issue, detail, `${event}:${source.file}:${source.stat.mtimeMs}:${source.stat.size}`, nowMs);
}

function scan() {
  assertRealRoot(args.root);
  oneShotNeedsRescan = false;
  const nowMs = Date.now();
  const nowMono = monoNowMs();
  let sleepSuspected = !args.once && detectClockJump({
    prevWallMs: prevScanWallMs,
    prevMonoMs: prevScanMonoMs,
    nowWallMs: nowMs,
    nowMonoMs: nowMono,
    thresholdMs: SLEEP_JUMP_THRESHOLD_MS,
    maxExpectedWallDeltaMs: args.intervalSec * 1000 + SLEEP_JUMP_THRESHOLD_MS,
  });
  prevScanWallMs = nowMs;
  prevScanMonoMs = nowMono;
  if (!args.once && !sleepSuspected && !process.env.MONO_POWER_LOG_FILE &&
      nowMs - lastKernelProbeAtMs >= KERNEL_SLEEP_PROBE_INTERVAL_MS) {
    lastKernelProbeAtMs = nowMs;
    const stamp = kernelSleepTimestamps();
    const prevStamp = powerCache.getKernelStamp();
    if (stamp !== null && prevStamp !== undefined &&
        (prevStamp === null || stamp.sleepMs !== prevStamp.sleepMs || stamp.wakeMs !== prevStamp.wakeMs)) {
      sleepSuspected = true;
    }
    if (stamp !== null) powerCache.setKernelStamp(stamp);
  }
  if (sleepSuspected) {
    powerCache.invalidate();
    if (!process.env.MONO_POWER_LOG_FILE) {
      powerCache.setKernelStamp(kernelSleepTimestamps() ?? powerCache.getKernelStamp());
      lastKernelProbeAtMs = nowMs;
    }
  }
  let scanPower = undefined;
  const getPower = (sinceMs = null) => {
    if (scanPower !== undefined) return scanPower;
    if (process.env.MONO_POWER_LOG_FILE) {
      scanPower = powerEvents();
      return scanPower;
    }
    const events = powerCache.get({ sinceMs, nowMs, monoMs: nowMono, sleepSuspected });
    // Only memoize a full journal read across the scan; a sinceMs-specific empty kernel shortcut
    // must not shadow an older sinceMs asked later in the same tick.
    if (sinceMs === null || events === null || events.length > 0) scanPower = events;
    return events;
  };
  if (!args.once) atomicJson(path.join(args.root, "watcher.json"), { pid: process.pid, procStart, packVersion, startedAt,
    beatAt: new Date(nowMs).toISOString(), intervalSec: args.intervalSec }, { durable: false });
  const registrySnapshot = loadRegistry(path.join(args.root, "workers.json"));
  const registry = registrySnapshot.entries;
  const control = loadControlSnapshot(path.join(args.root, "control.json"));
  const controlState = control.state;
  if (control.halt) {
    emitEvent("halt", "-", "new spawns and resumes disabled; running workers untouched", "halt", nowMs);
  } else if (control.valid) {
    emittedAt.delete("halt");
  }
  const latestLogs = collectLatestLogs(path.join(args.root, "logs"), registry);
  const reportsDir = path.join(args.root, "reports");
  try { checkWake(registry, latestLogs, reportsDir, nowMs, getPower); } catch (error) { warnOnce(`wake check: ${error.message}`); }
  const currentLogPaths = new Set();
  const activeProgressKeys = new Set();
  for (const [issueKey, entry] of Object.entries(registry)) {
    if (Number.isInteger(entry?.attempt)) activeProgressKeys.add(`${issueKey}:${entry.attempt}`);
    if (typeof entry?.log === "string") {
      currentLogPaths.add(path.resolve(expandHome(entry.log)));
    }
    const selectedLog = latestLogs.get(issueKey);
    if (selectedLog !== undefined) currentLogPaths.add(selectedLog.filePath);
  }
  for (const filePath of logInspectionStates.keys()) {
    if (!currentLogPaths.has(filePath)) {
      logInspectionStates.delete(filePath);
      progressObservations.delete(filePath);
      commandObservations.delete(filePath);
    }
  }
  for (const key of progressStopCache.keys()) {
    if (!activeProgressKeys.has(key)) progressStopCache.delete(key);
  }
  for (const log of latestLogs.values()) {
    // The watcher observes the active registry, not the directory's history:
    // only Issues present in workers.json are live workers. Logs whose
    // ISSUE-KEY has no registry entry belong to retired Issues and are
    // skipped silently instead of flooding EVENT:dead on every scan.
    if (!Object.prototype.hasOwnProperty.call(registry, log.issue)) continue;
    const registryEntry = registry[log.issue];
    // Reports and liveness are evaluated in ONE attempt context: the log the
    // registry names. Without one the selected log is used.
    const attemptLog = registryGateAckLog(log.issue, registryEntry) ?? log;
    const report = correlatedReport(attemptLog, reportsDir, registryEntry);
    emitDeliveryWarnings(registryEntry, nowMs);
    const waitingOnPhase = checkPhase(attemptLog, registryEntry, nowMs);
    // Both report and green events can start landing. A blocked history write
    // leaves the phase unannounced so the next scan retries its publishedAt.
    if (!waitingOnPhase?.awaitingGreenShip || report?.report.status !== "green") checkReport(log, report, nowMs);
    if (!waitingOnPhase?.awaitingGreenShip) checkStop(attemptLog, registryEntry, report, waitingOnPhase?.latest ?? null, nowMs);
    if (!waitingOnPhase?.waiting) checkLog(attemptLog, report, registry, nowMs, waitingOnPhase?.pending, waitingOnPhase?.latest ?? null, getPower, waitingOnPhase?.collecting);
  }
  checkRegistry(registry, nowMs);
  try {
    scanWaits(args.root, nowMs, {
      power: getPower,
      emit: (event, target, detail, generation = 1) => emitEvent(event, target, detail, `wait:${event}:${target}:g${generation}`, nowMs, Infinity),
    });
  } catch (error) { warnOnce(`waits scan: ${error.message}`); }
  checkIdle(registrySnapshot, controlState, nowMs, getPower);
  try { checkLateRemarks(nowMs, getPower); } catch (error) { warnOnce(`late-remarks check: ${error.message}`); }
  try { checkLinearSync(nowMs, getPower); } catch (error) { warnOnce(`linear-sync check: ${error.message}`); }
  if (!args.once && oneShotNeedsRescan && !immediateScanScheduled) {
    immediateScanScheduled = true;
    setImmediate(() => { immediateScanScheduled = false; scan(); });
  }
}

console.error(
  `watch-workers: root=${args.root} stall-sec=${args.stallSec} repeat-sec=${args.repeatSec} interval-sec=${args.intervalSec} idle-sec=${args.idleSec}${args.once ? " once" : ""}`
);

do {
  scan();
} while (args.once && oneShotNeedsRescan);
if (!args.once) {
  setInterval(scan, args.intervalSec * 1000);
}

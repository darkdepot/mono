// MONO-521 (U6): did the host sleep during a QA pass? Sleep is a transient failure, never a verdict.
// Primary source: the power log of `pmset -g log`. Each event line is
//   YYYY-MM-DD HH:MM:SS +ZZZZ <Type padded to a column>\t<details>
// in local time with its UTC offset. Only the types Sleep, Wake and DarkWake count; «Wake Requests», «WakeDetails»,
// «Assertions» and the summary lines are other types. A Sleep line inside the pass is sleep, whatever its reason
// ('Clamshell Sleep', 'Maintenance Sleep', 'Idle Sleep', also «Entering DarkWake state due to 'Clamshell Sleep'»):
// the machine left full wake.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { elapsed } from "./timing.mjs";

const SLEEP_JUMP_THRESHOLD_MS = 5_000;
export const KERNEL_SLEEP_MARGIN_MS = 60_000;
const OPEN_SLEEP_REFRESH_MS = 15_000;
const FAILED_POWER_REFRESH_MS = 30_000;
const KERNEL_CHECK_COOLDOWN_MS = 1_000;
const LINE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2}) (.*)$/;
const TYPES = ["Sleep", "Wake", "DarkWake", "Start"];

const monotonicMs = () => Number(process.hrtime.bigint() / 1_000_000n);
const MODULE_START_WALL_MS = Date.now();
const MODULE_START_MONO_MS = monotonicMs();
let livePowerCache = null;
let lastObservedWallMs = MODULE_START_WALL_MS;
let lastObservedMonoMs = MODULE_START_MONO_MS;

export function parseKernelTimevalList(text) {
  const matches = [...String(text ?? "").matchAll(/sec\s*=\s*(\d+)(?:\s*,\s*usec\s*=\s*(\d+))?/g)];
  if (matches.length < 2) return null;
  const toMs = match => Number(match[1]) * 1000 + Math.floor(Number(match[2] ?? 0) / 1000);
  const sleepMs = toMs(matches[0]);
  const wakeMs = toMs(matches[1]);
  return Number.isFinite(sleepMs) && Number.isFinite(wakeMs) ? { sleepMs, wakeMs } : null;
}

// On macOS, process.hrtime.bigint() / CLOCK_MONOTONIC_RAW advances during sleep,
// so sysctl kern.sleeptime + kern.waketime (~2.5 ms) is the authoritative cheap probe
// for whether any kernel sleep/wake occurred since a given timestamp.
export function kernelSleepTimestamps(run = null) {
  if (process.platform !== "darwin") return null;
  const exec = run ?? spawnSync;
  const result = exec("sysctl", ["-n", "kern.sleeptime", "kern.waketime"], { encoding: "utf8", timeout: 5_000 });
  if (result?.status !== 0 || result.error || typeof result.stdout !== "string") return null;
  return parseKernelTimevalList(result.stdout);
}

export function hasOpenSleep(events, to = Infinity) {
  if (!Array.isArray(events) || events.length === 0) return false;
  const end = to === Infinity ? Infinity : time(to);
  let asleep = false;
  for (const event of events) {
    if (event.at > end) break;
    if (event.type === "Sleep") asleep = true;
    else if (event.type === "Wake" || event.type === "Start") asleep = false;
  }
  return asleep;
}

export function detectClockJump({
  prevWallMs,
  prevMonoMs,
  nowWallMs = Date.now(),
  nowMonoMs = monotonicMs(),
  thresholdMs = SLEEP_JUMP_THRESHOLD_MS,
  maxExpectedWallDeltaMs = null,
} = {}) {
  if (!Number.isFinite(prevWallMs) || !Number.isFinite(prevMonoMs)) return false;
  const wallDelta = nowWallMs - prevWallMs;
  const monoDelta = nowMonoMs - prevMonoMs;
  if (Math.abs(wallDelta - monoDelta) > thresholdMs) return true;
  if (Number.isFinite(maxExpectedWallDeltaMs) && wallDelta > maxExpectedWallDeltaMs) return true;
  return false;
}

export function resetPowerEventsCache() {
  livePowerCache = null;
  lastObservedWallMs = Date.now();
  lastObservedMonoMs = monotonicMs();
}

// [{at (ms UTC), type, reason, line}] for Sleep, Wake and DarkWake lines, in log order.
export function parsePmsetLog(text) {
  const events = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const match = LINE.exec(line);
    if (!match) continue;
    const tab = match[10].indexOf("\t");
    if (tab < 0) continue;
    const type = match[10].slice(0, tab).trim();
    if (!TYPES.includes(type)) continue;
    const [, y, mo, d, h, mi, s, sign, oh, om] = match;
    const offset = (sign === "-" ? -1 : 1) * (Number(oh) * 60 + Number(om)) * 60 * 1000;
    const at = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) - offset;
    const details = match[10].slice(tab + 1).trim();
    events.push({ at, type, reason: /due to '([^']+)'/.exec(details)?.[1] ?? null, line });
  }
  return events;
}

// The live journal; null when it cannot be read (not macOS, no pmset, a failed or truncated call): «no journal»,
// never «no sleep».
export function readPmsetLog(run = null) {
  if (run === null && process.env.MONO_POWER_LOG_FILE) {
    try {
      const text = fs.readFileSync(process.env.MONO_POWER_LOG_FILE, "utf8");
      return text.length > 0 ? text : null;
    } catch {
      return null;
    }
  }
  if (process.platform !== "darwin") return null;
  const exec = run ?? spawnSync;
  const result = exec("pmset", ["-g", "log"], { encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 });
  return result?.status === 0 && !result.error && typeof result.stdout === "string" && result.stdout.length > 0 ? result.stdout : null;
}

const time = value => typeof value === "number" ? value : Date.parse(value);

// The first Sleep event in [from, to]; null when the journal shows none.
export function sleepInJournal(events, from, to) {
  const start = time(from), end = time(to);
  return events.find(event => event.type === "Sleep" && event.at >= start && event.at <= end) ?? null;
}

export function sleepDuration(events, from, to) {
  const start = time(from), end = time(to);
  let asleep = null, slept = 0;
  const overlap = wake => Math.max(0, Math.min(end, wake) - Math.max(start, asleep));
  for (const event of events) {
    if (event.at > end) break;
    if (event.type === "Sleep") asleep ??= event.at;
    // A maintenance DarkWake does not restore full wake; Wake or a post-reboot Start does.
    if ((event.type === "Wake" || event.type === "Start") && asleep !== null) {
      slept += overlap(event.at);
      asleep = null;
    }
  }
  return slept + (asleep === null ? 0 : overlap(end));
}

export function powerEvents(options = {}) {
  const {
    force = false,
    sinceMs = null,
    nowMs = Date.now(),
    monoMs = monotonicMs(),
    kernelStamp,
    readLog,
  } = options ?? {};
  if (!readLog && process.env.MONO_POWER_LOG_FILE) {
    const log = readPmsetLog();
    return log === null ? null : parsePmsetLog(log);
  }
  const jumpedSinceLast = detectClockJump({
    prevWallMs: lastObservedWallMs,
    prevMonoMs: lastObservedMonoMs,
    nowWallMs: nowMs,
    nowMonoMs: monoMs,
  });
  const jumpedSinceAnchor = livePowerCache
    ? detectClockJump({
      prevWallMs: livePowerCache.wallMs,
      prevMonoMs: livePowerCache.monoMs,
      nowWallMs: nowMs,
      nowMonoMs: monoMs,
    })
    : detectClockJump({
      prevWallMs: MODULE_START_WALL_MS,
      prevMonoMs: MODULE_START_MONO_MS,
      nowWallMs: nowMs,
      nowMonoMs: monoMs,
    });
  const jumped = jumpedSinceLast || jumpedSinceAnchor;
  lastObservedWallMs = nowMs;
  lastObservedMonoMs = monoMs;

  if (!force && !jumped && livePowerCache !== null) {
    if (livePowerCache.events !== null && !livePowerCache.openSleep &&
        Math.abs(nowMs - livePowerCache.checkedAtWallMs) < KERNEL_CHECK_COOLDOWN_MS) {
      return livePowerCache.events;
    }
    if (livePowerCache.events === null &&
        Math.abs(nowMs - livePowerCache.fetchedAtWallMs) < FAILED_POWER_REFRESH_MS) {
      return null;
    }
  }

  const stamp = kernelStamp !== undefined
    ? kernelStamp()
    : (process.platform === "darwin" ? kernelSleepTimestamps() : null);

  if (!force && !jumped) {
    if (stamp !== null) {
      if (livePowerCache !== null) {
        const sameKernel = livePowerCache.kernelStamp !== null &&
          stamp.sleepMs === livePowerCache.kernelStamp.sleepMs &&
          stamp.wakeMs === livePowerCache.kernelStamp.wakeMs;
        if (sameKernel) {
          livePowerCache.checkedAtWallMs = nowMs;
          if (livePowerCache.events !== null && !livePowerCache.openSleep) return livePowerCache.events;
          if (livePowerCache.events !== null && livePowerCache.openSleep &&
              Math.abs(nowMs - livePowerCache.fetchedAtWallMs) < OPEN_SLEEP_REFRESH_MS) {
            return livePowerCache.events;
          }
        }
      } else if (
        Number.isFinite(sinceMs) &&
        stamp.wakeMs >= stamp.sleepMs &&
        stamp.sleepMs <= sinceMs - KERNEL_SLEEP_MARGIN_MS &&
        stamp.wakeMs <= sinceMs - KERNEL_SLEEP_MARGIN_MS
      ) {
        return [];
      }
    } else if (livePowerCache !== null) {
      const ageMs = Math.abs(nowMs - livePowerCache.fetchedAtWallMs);
      if (livePowerCache.events !== null && !livePowerCache.openSleep) return livePowerCache.events;
      if (livePowerCache.events !== null && livePowerCache.openSleep && ageMs < OPEN_SLEEP_REFRESH_MS) {
        return livePowerCache.events;
      }
    }
  }

  const log = readLog
    ? readLog()
    : readPmsetLog((command, args, opts) => spawnSync(command, args, { ...opts, timeout: 10_000 }));
  const events = log === null ? null : parsePmsetLog(log);
  livePowerCache = {
    events,
    wallMs: nowMs,
    monoMs,
    fetchedAtWallMs: nowMs,
    checkedAtWallMs: nowMs,
    kernelStamp: stamp,
    openSleep: hasOpenSleep(events, nowMs),
  };
  return events;
}

export function awakeWindow(from, to, events) {
  const ms = Math.max(0, to - from - (events ? sleepDuration(events, from, to) : 0));
  return { ms, text: elapsed(from, to, ms) + (events === null ? " (сон не учтён: журнал питания недоступен)" : "") };
}

// {sleep: true, source: "pmset", at, reason} | {sleep: false, source: "pmset"}.
export function detectSleep({ journal, from, to }) {
  const event = sleepInJournal(parsePmsetLog(journal), from, to);
  return event ? { sleep: true, source: "pmset", at: new Date(event.at).toISOString(), reason: event.reason } : { sleep: false, source: "pmset" };
}

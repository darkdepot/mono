// MONO-521 (U6): did the host sleep during a QA pass? Sleep is a transient failure, never a verdict.
// Primary source: the power log of `pmset -g log`. Each event line is
//   YYYY-MM-DD HH:MM:SS +ZZZZ <Type padded to a column>\t<details>
// in local time with its UTC offset. Only the types Sleep, Wake and DarkWake count; «Wake Requests», «WakeDetails»,
// «Assertions» and the summary lines are other types. A Sleep line inside the pass is sleep, whatever its reason
// ('Clamshell Sleep', 'Maintenance Sleep', 'Idle Sleep', also «Entering DarkWake state due to 'Clamshell Sleep'»):
// the machine left full wake. Without a readable journal the fallback is a gap of more than 10 minutes between
// adjacent steps after which the stand does not answer; a long step that succeeded is not sleep.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { elapsed } from "./timing.mjs";

export const SLEEP_GAP_MS = 10 * 60 * 1000;
const LINE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2}) (.*)$/;
const TYPES = ["Sleep", "Wake", "DarkWake", "Start"];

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

export function powerEvents() {
  if (process.env.MONO_POWER_LOG_FILE) {
    const log = readPmsetLog();
    return log === null ? null : parsePmsetLog(log);
  }
  const log = readPmsetLog((command, args, options) => spawnSync(command, args, { ...options, timeout: 10_000 }));
  return log === null ? null : parsePmsetLog(log);
}

export function awakeWindow(from, to, events) {
  const ms = Math.max(0, to - from - (events ? sleepDuration(events, from, to) : 0));
  return { ms, text: elapsed(from, to, ms) + (events === null ? " (сон не учтён: журнал питания недоступен)" : "") };
}

// Completed sleep episodes [{ sleepAt, wakeAt, durationMs, reason, darkWakes, wakeType }]
// whose wake falls in [from, to]. DarkWake stays inside the open sleep episode; Wake or
// post-reboot Start closes it.
export function sleepEpisodes(events, from = -Infinity, to = Infinity) {
  if (!Array.isArray(events) || events.length === 0) return [];
  const start = from === -Infinity ? -Infinity : time(from);
  const end = to === Infinity ? Infinity : time(to);
  const episodes = [];
  let open = null;
  for (const event of events) {
    if (event.type === "Sleep") {
      if (open === null) {
        open = { sleepAt: event.at, reason: event.reason ?? null, darkWakes: 0 };
      } else if (!open.reason && event.reason) {
        open.reason = event.reason;
      }
    } else if (event.type === "DarkWake" && open !== null) {
      open.darkWakes += 1;
    } else if ((event.type === "Wake" || event.type === "Start") && open !== null) {
      const wakeAt = event.at;
      if (wakeAt >= start && wakeAt <= end) {
        episodes.push({
          sleepAt: open.sleepAt,
          wakeAt,
          durationMs: Math.max(0, wakeAt - open.sleepAt),
          reason: open.reason,
          darkWakes: open.darkWakes,
          wakeType: event.type,
        });
      }
      open = null;
    }
  }
  return episodes;
}

// Parse `pmset -g batt` into { source, percent, state, onAc, charging, text } or null.
export function parsePmsetBatt(text) {
  const raw = String(text ?? "");
  const source = /Now drawing from '([^']+)'/.exec(raw)?.[1] ?? null;
  const battLine = raw.split(/\r?\n/).find(line => /InternalBattery/i.test(line)) ?? null;
  if (!source && !battLine) return null;
  const percentMatch = battLine ? /(\d{1,3})%/.exec(battLine) : null;
  const percent = percentMatch ? Number(percentMatch[1]) : null;
  let state = null;
  if (battLine) {
    const parts = battLine.split(";").map(p => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      const second = parts[1].replace(/\s+present:\s*(?:true|false).*$/i, "").trim();
      const third = parts[2] && !/remaining|no estimate|\(no estimate\)/i.test(parts[2])
        ? parts[2].replace(/\s+present:\s*(?:true|false).*$/i, "").trim()
        : null;
      state = third ? `${second}; ${third}` : second;
    }
  }
  const onAc = source === "AC Power";
  const charging = state !== null
    ? /^(charging|charged|finishing charge)\b/i.test(state)
    : onAc;
  const detailParts = [];
  if (percent !== null) detailParts.push(`${percent}%`);
  if (source) detailParts.push(source);
  if (state) detailParts.push(state);
  return {
    source,
    percent,
    state,
    onAc,
    charging,
    text: detailParts.join(", ") || "unknown",
  };
}

export function readPmsetBatt(run = spawnSync) {
  if (run === spawnSync && process.env.MONO_BATTERY_FILE) {
    try {
      const text = fs.readFileSync(process.env.MONO_BATTERY_FILE, "utf8");
      return text.length > 0 ? text : null;
    } catch {
      return null;
    }
  }
  if (process.platform !== "darwin") return null;
  const result = run("pmset", ["-g", "batt"], { encoding: "utf8", timeout: 10_000 });
  return result?.status === 0 && !result.error && typeof result.stdout === "string" && result.stdout.length > 0 ? result.stdout : null;
}

export function batteryStatus(run = spawnSync) {
  const text = readPmsetBatt(run);
  return text === null ? null : parsePmsetBatt(text);
}

// Fallback without a journal: adjacent steps more than 10 minutes apart where the step after the gap found the
// stand not answering. Steps: [{at, stand: "ok" | "failed"}] in order.
export function sleepByGap(steps, gapMs = SLEEP_GAP_MS) {
  for (let n = 1; n < steps.length; n++) {
    const gap = time(steps[n].at) - time(steps[n - 1].at);
    if (gap > gapMs && steps[n].stand === "failed") return { from: steps[n - 1].at, to: steps[n].at, gapMs: gap };
  }
  return null;
}

// {sleep: true, source: "pmset", at, reason} | {sleep: true, source: "gap", ...} | {sleep: false, source}.
export function detectSleep({ journal, steps = [], from, to }) {
  if (typeof journal === "string") {
    const event = sleepInJournal(parsePmsetLog(journal), from, to);
    return event ? { sleep: true, source: "pmset", at: new Date(event.at).toISOString(), reason: event.reason } : { sleep: false, source: "pmset" };
  }
  const gap = sleepByGap(steps);
  return gap ? { sleep: true, source: "gap", ...gap } : { sleep: false, source: "gap" };
}

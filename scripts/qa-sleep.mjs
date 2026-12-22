// MONO-521 (U6): did the host sleep during a QA pass? Sleep is a transient failure, never a verdict.
// Primary source: the power log of `pmset -g log`. Each event line is
//   YYYY-MM-DD HH:MM:SS +ZZZZ <Type padded to a column>\t<details>
// in local time with its UTC offset. Only the types Sleep, Wake and DarkWake count; «Wake Requests», «WakeDetails»,
// «Assertions» and the summary lines are other types. A Sleep line inside the pass is sleep, whatever its reason
// ('Clamshell Sleep', 'Maintenance Sleep', 'Idle Sleep', also «Entering DarkWake state due to 'Clamshell Sleep'»):
// the machine left full wake. Without a readable journal the fallback is a gap of more than 10 minutes between
// adjacent steps after which the stand does not answer; a long step that succeeded is not sleep.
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
export function readPmsetLog(run = spawnSync) {
  if (process.platform !== "darwin") return null;
  const result = run("pmset", ["-g", "log"], { encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 });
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
  const log = readPmsetLog((command, args, options) => spawnSync(command, args, { ...options, timeout: 10_000 }));
  return log === null ? null : parsePmsetLog(log);
}

export function awakeWindow(from, to, events) {
  const ms = Math.max(0, to - from - (events ? sleepDuration(events, from, to) : 0));
  return { ms, text: elapsed(from, to, ms) + (events === null ? " (сон не учтён: журнал питания недоступен)" : "") };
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

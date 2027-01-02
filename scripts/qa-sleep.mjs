// MONO-521 (U6): did the host sleep during a QA pass? Sleep is a transient failure, never a verdict.
// Primary source: the power log of `pmset -g log`. Each event line is
//   YYYY-MM-DD HH:MM:SS +ZZZZ <Type padded to a column>\t<details>
// in local time with its UTC offset. Only the types Sleep, Wake and DarkWake count; «Wake Requests», «WakeDetails»,
// «Assertions» and the summary lines are other types. A Sleep line inside the pass is sleep, whatever its reason
// ('Clamshell Sleep', 'Maintenance Sleep', 'Idle Sleep', also «Entering DarkWake state due to 'Clamshell Sleep'»):
// the machine left full wake.
import fs from "node:fs";
import { spawnSync } from "node:child_process";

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

// {sleep: true, source: "pmset", at, reason} | {sleep: false, source: "pmset"}.
export function detectSleep({ journal, from, to }) {
  const event = sleepInJournal(parsePmsetLog(journal), from, to);
  return event ? { sleep: true, source: "pmset", at: new Date(event.at).toISOString(), reason: event.reason } : { sleep: false, source: "pmset" };
}

#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { attemptState } from "./orchestrator/command-state.mjs";
import { readReleaseTree, verifyTree } from "./pack-tree.mjs";
import { requireCompatiblePack, packLayout, isMain, resolvedLocation, processTable, processStart, withLock } from "./runtime.mjs";
const CONTROL_STATES = new Set(["active", "draining", "idle"]);
const PACK_TREE_KINDS = new Set(["plain", "git", "claude", "codex", "agy"]);
export const BENCH_ROOT_PREFIX = "mono-bench-";
const WATCHER_VALUE_FLAGS = new Set(["--root", "--config", "--stall-sec", "--hang-sec", "--repeat-sec", "--interval-sec", "--idle-sec"]);
const WATCHER_BOOL_FLAGS = new Set(["--once", "--help", "-h"]);

export function isBenchRoot(dir) {
  return typeof dir === "string" && path.basename(dir).startsWith(BENCH_ROOT_PREFIX);
}

const darwinArgvProbe = String.raw`
import ctypes, json, sys
def decode(raw):
    if len(raw) < 4:
        return None
    argc = int.from_bytes(raw[:4], sys.byteorder, signed=True)
    if argc < 0 or argc > len(raw):
        return None
    end = raw.find(b"\0", 4)
    if end < 0:
        return None
    pos = 4 + ((end + 1 - 4 + 7) // 8) * 8
    if pos > len(raw) or any(raw[end + 1:pos]):
        return None
    argv = []
    for _ in range(argc):
        end = raw.find(b"\0", pos)
        if end < 0:
            return None
        argv.append(raw[pos:end].decode("utf8", errors="replace"))
        pos = end + 1
    return argv
libc = ctypes.CDLL(None, use_errno=True)
argmax = ctypes.c_int()
size_t = ctypes.c_size_t(ctypes.sizeof(argmax))
if libc.sysctl((ctypes.c_int * 2)(1, 8), 2, ctypes.byref(argmax), ctypes.byref(size_t), None, 0) != 0 or argmax.value <= 4:
    raise SystemExit(1)
out = {}
for pid in json.load(sys.stdin):
    mib = (ctypes.c_int * 3)(1, 49, pid)
    sz = ctypes.c_size_t(min(argmax.value, 1024 * 1024))
    raw = ctypes.create_string_buffer(sz.value)
    if libc.sysctl(mib, 3, raw, ctypes.byref(sz), None, 0) == 0:
        argv = decode(raw.raw[:sz.value])
        if argv is not None:
            out[str(pid)] = argv
print(json.dumps(out))
`;

export function readSystemArgv(rows) {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const targetRows = rows.filter(row =>
    Number.isSafeInteger(row?.pid) && row.pid > 0 && row.pid !== process.pid &&
    !row.state?.startsWith("Z") && (uid === null || row.uid === undefined || row.uid === uid),
  );
  const result = new Map();
  if (!targetRows.length) return result;
  if (process.platform === "darwin") {
    const raw = execFileSync("python3", ["-I", "-S", "-c", darwinArgvProbe], {
      input: JSON.stringify(targetRows.map(row => row.pid)),
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const decoded = JSON.parse(raw);
    for (const [pid, argv] of Object.entries(decoded)) {
      if (Array.isArray(argv)) result.set(Number(pid), argv);
    }
    return result;
  }
  if (process.platform === "linux") {
    for (const row of targetRows) {
      try {
        const raw = fs.readFileSync(`/proc/${row.pid}/cmdline`, "utf8");
        const parts = raw.split("\0");
        if (parts.length && parts.at(-1) === "") parts.pop();
        if (parts.length) result.set(row.pid, parts);
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "ESRCH") continue;
        throw error;
      }
    }
    return result;
  }
  throw new Error(`unsupported platform for process argv read: ${process.platform}`);
}

const normalizeStart = value => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
const LSTART_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}$/u;
const provenDifferentStart = (recorded, current) => {
  const a = normalizeStart(recorded), b = normalizeStart(current);
  return LSTART_RE.test(a) && LSTART_RE.test(b) && a !== b;
};

export function isProcessStillLive(row, {
  platform = process.platform,
  readFileSync = fs.readFileSync,
  execFile = execFileSync,
  kill = (pid, sig) => process.kill(pid, sig),
  readStart = processStart,
} = {}) {
  const pid = row?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  if (platform === "linux") {
    let statText;
    try { statText = readFileSync(`/proc/${pid}/stat`, "utf8"); }
    catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ESRCH") return false;
      return true;
    }
    const close = statText.lastIndexOf(")");
    const state = close >= 0 ? statText.slice(close + 1).trimStart()[0] : "";
    if (!state) return true;
    if (state === "Z" || state === "X" || state === "x") return false;
    if (row.procStart) {
      const currentStart = readStart(pid);
      if (!currentStart) {
        try { kill(pid, 0); return true; }
        catch (error) { return error?.code !== "ESRCH"; }
      }
      if (provenDifferentStart(row.procStart, currentStart)) return false;
    }
    return true;
  }
  try {
    const out = execFile("ps", ["-p", String(pid), "-o", "stat=,lstart="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (!out) {
      try { kill(pid, 0); return true; }
      catch (killError) { return killError?.code !== "ESRCH"; }
    }
    const match = /^(\S+)\s+(.+)$/u.exec(out);
    if (!match) return true;
    if (match[1].startsWith("Z")) return false;
    if (row.procStart && provenDifferentStart(row.procStart, match[2])) return false;
    return true;
  } catch (error) {
    // ps exits with status 1 and empty stderr when the PID no longer exists; confirm via kill(pid, 0).
    if (error?.status === 1 && !String(error.stderr ?? "").trim()) {
      try { kill(pid, 0); return true; }
      catch (killError) { return killError?.code !== "ESRCH"; }
    }
    return true;
  }
}

function splitCommand(command) {
  if (typeof command !== "string" || !command.trim()) return [];
  const tokens = [];
  let current = "", quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) { tokens.push(current); current = ""; }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function resolveArgvMap(rows, { processes, readArgv }) {
  if (readArgv) {
    const loaded = readArgv(rows);
    return loaded instanceof Map ? loaded : new Map(Object.entries(loaded).map(([k, v]) => [Number(k), v]));
  }
  if (processes === processTable) return readSystemArgv(rows);
  const map = new Map();
  for (const row of rows) {
    if (!Number.isSafeInteger(row?.pid) || row.pid <= 0 || row.pid === process.pid) continue;
    if (Array.isArray(row.argv)) map.set(row.pid, row.argv);
    else if (typeof row.command === "string" && row.command.trim()) map.set(row.pid, splitCommand(row.command));
  }
  return map;
}

function argReferencesPath(arg, targetPath) {
  if (typeof arg !== "string" || !arg || !targetPath) return false;
  const escaped = targetPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s="'(,])${escaped}(?:$|[\\s/"':),])`).test(arg);
}

export function isBenchWatcherArgv(argv, targets) {
  if (!Array.isArray(argv) || argv.length < 4) return false;
  if (!/^node(?:\.exe)?$/i.test(path.basename(String(argv[0] ?? "")))) return false;
  const script = String(argv[1] ?? "");
  if (!script || script.startsWith("-") || path.basename(script) !== "watch-workers.mjs") return false;
  let rootValue = null;
  for (let i = 2; i < argv.length; i++) {
    const token = String(argv[i] ?? "");
    if (WATCHER_BOOL_FLAGS.has(token)) continue;
    const eq = token.indexOf("=");
    if (eq > 0 && WATCHER_VALUE_FLAGS.has(token.slice(0, eq))) {
      const flag = token.slice(0, eq), value = token.slice(eq + 1);
      if (!value) return false;
      if (flag === "--root") {
        if (rootValue !== null) return false;
        rootValue = value;
      }
      continue;
    }
    if (WATCHER_VALUE_FLAGS.has(token)) {
      const value = argv[++i];
      if (typeof value !== "string" || !value) return false;
      if (token === "--root") {
        if (rootValue !== null) return false;
        rootValue = value;
      }
      continue;
    }
    return false;
  }
  if (!rootValue) return false;
  const resolvedRoot = path.resolve(rootValue);
  let realRoot = resolvedRoot;
  try { realRoot = fs.realpathSync(resolvedRoot); } catch {}
  return targets.includes(resolvedRoot) || targets.includes(realRoot);
}

function identityLive(record, rows) {
  if (!record || typeof record !== "object") return false;
  if (!Number.isSafeInteger(record.pid) || record.pid <= 0) return true;
  const pidRow = rows.find(row => row.pid === record.pid);
  if (pidRow && (!record.procStart || normalizeStart(pidRow.procStart) === normalizeStart(record.procStart))) return true;
  const reused = Boolean(pidRow && record.procStart && pidRow.procStart && normalizeStart(pidRow.procStart) !== normalizeStart(record.procStart));
  if (!reused && rows.some(row => row.ppid === record.pid)) return true;
  if (!(reused && record.processGroup === record.pid) &&
      Number.isSafeInteger(record.processGroup) && record.processGroup > 0 &&
      rows.some(row => row.group === record.processGroup && row.pid !== record.pid)) return true;
  if (record.gate && identityLive(record.gate, rows)) return true;
  if (Array.isArray(record.priorGates) && record.priorGates.some(item => identityLive(item, rows))) return true;
  return false;
}

// MONO-717: benchmark roots (`mono-bench-*`) count as active only when backed by a live
// non-watcher process, live worker/collector/gate/lock identity, or unreadable/corrupt state (fail-closed).
export function inspectBenchRoot(benchDir, { processes = processTable, readArgv = null, ignoreLocks = null, isLive = isProcessStillLive } = {}) {
  const stat = fs.lstatSync(benchDir, { throwIfNoEntry: false });
  if (!stat) return { active: false, reason: "absent", watchers: [] };
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { active: true, reason: "non-directory", watchers: [] };
  let rawRows;
  try { rawRows = processes(); }
  catch (error) { return { active: true, reason: `process table unavailable: ${error.message}`, watchers: [] }; }
  if (!Array.isArray(rawRows)) return { active: true, reason: "process table unavailable", watchers: [] };
  const rows = rawRows.filter(row => !row.state?.startsWith("Z"));
  const resolved = path.resolve(benchDir);
  let real = resolved;
  try { real = fs.realpathSync(resolved); } catch {}
  const targets = [...new Set([resolved, real])];
  const worktrees = [];

  const controlFile = path.join(resolved, "control.json");
  const controlStat = fs.lstatSync(controlFile, { throwIfNoEntry: false });
  if (!controlStat || controlStat.isSymbolicLink() || !controlStat.isFile()) {
    return { active: true, reason: controlStat ? "invalid control.json" : "missing control.json", watchers: [] };
  }
  let control;
  try { control = JSON.parse(fs.readFileSync(controlFile, "utf8")); }
  catch { return { active: true, reason: "unreadable control.json", watchers: [] }; }
  if (!control || typeof control !== "object" || Array.isArray(control) || !CONTROL_STATES.has(control.state) ||
      (control.halt !== undefined && typeof control.halt !== "boolean")) {
    return { active: true, reason: "invalid control.json", watchers: [] };
  }

  const workersFile = path.join(resolved, "workers.json");
  const workersStat = fs.lstatSync(workersFile, { throwIfNoEntry: false });
  if (!workersStat || workersStat.isSymbolicLink() || !workersStat.isFile()) {
    return { active: true, reason: workersStat ? "invalid workers.json" : "missing workers.json", watchers: [] };
  }
  let workers;
  try { workers = JSON.parse(fs.readFileSync(workersFile, "utf8")); }
  catch { return { active: true, reason: "unreadable workers.json", watchers: [] }; }
  if (!workers || typeof workers !== "object" || Array.isArray(workers)) {
    return { active: true, reason: "invalid workers.json", watchers: [] };
  }
  for (const [key, entry] of Object.entries(workers)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { active: true, reason: `invalid worker entry ${key}`, watchers: [] };
    }
    if (typeof entry.worktree === "string" && path.isAbsolute(entry.worktree)) worktrees.push(path.resolve(entry.worktree));
    if (identityLive(entry, rows)) return { active: true, reason: `live worker ${key}`, watchers: [] };
  }

  for (const name of ["dispatch.lock", "launch.lock", "deploy.lock"]) {
    const lockFile = path.join(resolved, name);
    if (!fs.existsSync(lockFile)) continue;
    try {
      const holder = JSON.parse(fs.readFileSync(lockFile, "utf8"));
      if (ignoreLocks?.has(lockFile) && holder?.pid === process.pid) continue;
      if (identityLive(holder, rows)) return { active: true, reason: `live lock ${name}`, watchers: [] };
    } catch {
      return { active: true, reason: `unreadable lock ${name}`, watchers: [] };
    }
  }

  const consumed = path.join(resolved, "consumed");
  if (fs.existsSync(consumed)) {
    try {
      for (const entry of fs.readdirSync(consumed, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (fs.existsSync(path.join(consumed, entry.name, "retired.json"))) continue;
        for (const name of ["collector.json", "collector.lock", "collection-running.json"]) {
          const file = path.join(consumed, entry.name, name);
          if (!fs.existsSync(file)) continue;
          const record = JSON.parse(fs.readFileSync(file, "utf8"));
          const identities = name === "collection-running.json"
            ? [record?.owner, record?.gate, ...(Array.isArray(record?.priorGates) ? record.priorGates : [])].filter(Boolean)
            : [record];
          if (identities.some(id => identityLive(id, rows))) {
            return { active: true, reason: `live ${entry.name}/${name}`, watchers: [] };
          }
        }
      }
    } catch {
      return { active: true, reason: "unreadable consumed state", watchers: [] };
    }
  }

  const dispatchDir = path.join(resolved, "dispatch");
  if (fs.existsSync(dispatchDir)) {
    try {
      for (const entry of fs.readdirSync(dispatchDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const pinsFile = path.join(dispatchDir, entry.name, "pins.json");
        if (!fs.existsSync(pinsFile)) continue;
        const pins = JSON.parse(fs.readFileSync(pinsFile, "utf8"));
        const verDir = typeof pins?.evidenceRoot === "string" && path.isAbsolute(pins.evidenceRoot)
          ? path.join(pins.evidenceRoot, "verification")
          : null;
        if (!verDir || !fs.existsSync(verDir)) continue;
        for (const file of fs.readdirSync(verDir)) {
          if (!file.endsWith(".running")) continue;
          const marker = JSON.parse(fs.readFileSync(path.join(verDir, file), "utf8"));
          if (Number.isSafeInteger(marker?.group) && marker.group > 0) {
            const members = rows.filter(row => row.group === marker.group);
            const leader = members.find(row => row.pid === marker.group);
            const live = members.length > 0 && !(marker.procStart && leader && leader.procStart !== marker.procStart);
            if (live) return { active: true, reason: `live host verification ${file}`, watchers: [] };
          } else {
            return { active: true, reason: `unreadable host verification ${file}`, watchers: [] };
          }
        }
      }
    } catch {
      return { active: true, reason: "unreadable dispatch state", watchers: [] };
    }
  }

  let argvMap;
  try { argvMap = resolveArgvMap(rows, { processes, readArgv }); }
  catch (error) { return { active: true, reason: `process arguments unavailable: ${error.message}`, watchers: [] }; }

  const usingRealArgv = readArgv === readSystemArgv || (!readArgv && processes === processTable);
  const retryMissingArgv = usingRealArgv || isLive !== isProcessStillLive;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const watchers = [];
  const classifyArgv = (row, argv) => {
    if (isBenchWatcherArgv(argv, targets)) {
      watchers.push({ pid: row.pid, procStart: row.procStart ?? null });
      return null;
    }
    if (argv.some(arg =>
      targets.some(target => argReferencesPath(arg, target)) ||
      worktrees.some(wt => argReferencesPath(arg, wt)),
    )) {
      return { active: true, reason: `live process ${row.pid}`, watchers: [] };
    }
    return null;
  };
  for (const row of rows) {
    if (row.pid === process.pid) continue;
    const argv = argvMap.get(row.pid);
    if (Array.isArray(argv) && argv.length) {
      const hit = classifyArgv(row, argv);
      if (hit) return hit;
    } else if (uid === null || row.uid === undefined || row.uid === uid) {
      // On real OS, a short-lived process can exit/turn zombie OR be mid-fork/execve
      // between ps and the bulk argv read; confirm liveness and retry argv once if still live.
      if (retryMissingArgv) {
        if (!isLive(row)) continue;
        let retried = null;
        try { retried = resolveArgvMap([row], { processes, readArgv }).get(row.pid); }
        catch { retried = null; }
        if (Array.isArray(retried) && retried.length) {
          const hit = classifyArgv(row, retried);
          if (hit) return hit;
          continue;
        }
        if (!isLive(row)) continue;
        return { active: true, reason: `process argv unavailable for live pid ${row.pid}`, watchers: [] };
      }
      if (targets.some(target => argReferencesPath(row.command, target)) ||
          worktrees.some(wt => argReferencesPath(row.command, wt))) {
        return { active: true, reason: `live process ${row.pid}`, watchers: [] };
      }
    }
  }
  return { active: false, reason: null, watchers };
}

export async function cleanupAbandonedBenchRoot(benchDir, {
  processes = processTable,
  readArgv = null,
  kill = (pid, sig) => process.kill(pid, sig),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  stopTimeoutMs = 15_000,
  killTimeoutMs = 15_000,
  isLive = isProcessStillLive,
} = {}) {
  if (!isBenchRoot(benchDir)) throw new Error(`not a mono-bench root: ${benchDir}`);
  const stat = fs.lstatSync(benchDir, { throwIfNoEntry: false });
  if (!stat) return { cleaned: false, active: false, reason: "absent", stoppedWatchers: [] };
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { cleaned: false, active: true, reason: "non-directory", stoppedWatchers: [] };

  const initial = inspectBenchRoot(benchDir, { processes, readArgv, isLive });
  if (initial.active) return { cleaned: false, active: true, reason: initial.reason, stoppedWatchers: [] };
  if (initial.reason === "absent") return { cleaned: false, active: false, reason: "absent", stoppedWatchers: [] };

  const resolved = path.resolve(benchDir);
  let real = resolved;
  try { real = fs.realpathSync(resolved); } catch {}
  const targets = [...new Set([resolved, real])];
  const dispatchLock = path.join(resolved, "dispatch.lock");
  const launchLock = path.join(resolved, "launch.lock");
  const ignoreLocks = new Set([dispatchLock, launchLock]);
  const usingRealArgv = readArgv === readSystemArgv || (!readArgv && processes === processTable);
  const verifyTransientArgv = usingRealArgv || isLive !== isProcessStillLive;

  // Acquire the bench's own dispatch.lock and launch.lock (in canonical order) so no concurrent
  // dispatch/launch can start between the final liveness verification and atomic removal.
  try {
    return await withLock(dispatchLock, () => withLock(launchLock, async () => {
      const lockedCheck = inspectBenchRoot(resolved, { processes, readArgv, ignoreLocks, isLive });
      if (lockedCheck.active) return { cleaned: false, active: true, reason: lockedCheck.reason, stoppedWatchers: [] };
      if (lockedCheck.reason === "absent") return { cleaned: false, active: false, reason: "absent", stoppedWatchers: [] };

      const watcherState = watcher => {
        let rawRows;
        try { rawRows = processes(); }
        catch { return "unknown"; }
        if (!Array.isArray(rawRows)) return "unknown";
        const rows = rawRows.filter(row => !row.state?.startsWith("Z"));
        const match = rows.find(row => row.pid === watcher.pid);
        if (!match) return "dead";
        if (watcher.procStart && match.procStart && match.procStart !== watcher.procStart) return "dead";
        if (watcher.procStart && !match.procStart) return "unknown";
        let argvMap;
        try { argvMap = resolveArgvMap([match], { processes, readArgv }); }
        catch {
          if (verifyTransientArgv && !isLive(match)) return "dead";
          return verifyTransientArgv ? "transient-argv" : "unknown";
        }
        const argv = argvMap.get(match.pid);
        if (!Array.isArray(argv) || !argv.length) {
          // On real OS, a watcher exiting after SIGTERM can vanish or enter kernel
          // teardown between ps and argv read; confirm liveness before failing closed.
          if (verifyTransientArgv && !isLive(match)) return "dead";
          return verifyTransientArgv ? "transient-argv" : "unknown";
        }
        return isBenchWatcherArgv(argv, targets) ? "alive" : "dead";
      };

      const stoppedWatchers = [];
      let check = lockedCheck;
      for (let pass = 0; pass < 3 && check.watchers.length > 0; pass++) {
        for (const watcher of check.watchers) {
          for (const sig of ["SIGTERM", "SIGKILL"]) {
            let state = watcherState(watcher);
            if (state === "transient-argv") {
              const settleDeadline = Date.now() + (sig === "SIGTERM" ? stopTimeoutMs : killTimeoutMs);
              while (state === "transient-argv" && Date.now() < settleDeadline) {
                await sleep(50);
                state = watcherState(watcher);
              }
            }
            if (state === "dead") break;
            if (state !== "alive") {
              return { cleaned: false, active: true, reason: `watcher ${watcher.pid} identity unavailable`, stoppedWatchers };
            }
            try { kill(watcher.pid, sig); }
            catch (error) {
              if (error.code === "ESRCH") break;
              return { cleaned: false, active: true, reason: `cannot stop watcher ${watcher.pid}: ${error.message}`, stoppedWatchers };
            }
            const deadline = Date.now() + (sig === "SIGTERM" ? stopTimeoutMs : killTimeoutMs);
            while (Date.now() < deadline) {
              const after = watcherState(watcher);
              if (after === "dead") break;
              if (after === "unknown") {
                return { cleaned: false, active: true, reason: `watcher ${watcher.pid} identity unavailable after ${sig}`, stoppedWatchers };
              }
              await sleep(50);
            }
          }
          if (watcherState(watcher) !== "dead") {
            return { cleaned: false, active: true, reason: `bench watcher ${watcher.pid} did not stop`, stoppedWatchers };
          }
          stoppedWatchers.push(watcher.pid);
        }
        check = inspectBenchRoot(resolved, { processes, readArgv, ignoreLocks, isLive });
        if (check.active) return { cleaned: false, active: true, reason: check.reason, stoppedWatchers };
        if (check.reason === "absent") return { cleaned: false, active: false, reason: "absent", stoppedWatchers };
      }

      // Final re-check under both locks right before atomic rename + delete: both active processes and watchers must be empty.
      const finalCheck = inspectBenchRoot(resolved, { processes, readArgv, ignoreLocks, isLive });
      if (finalCheck.active) return { cleaned: false, active: true, reason: finalCheck.reason, stoppedWatchers };
      if (finalCheck.watchers.length > 0) {
        return { cleaned: false, active: true, reason: `bench watcher restarted during cleanup (${finalCheck.watchers.map(w => w.pid).join(", ")})`, stoppedWatchers };
      }
      const staging = path.join(path.dirname(resolved), `.${path.basename(resolved)}.removing-${process.pid}-${crypto.randomUUID().slice(0, 8)}`);
      fs.renameSync(resolved, staging);
      fs.rmSync(staging, { recursive: true, force: true });
      return { cleaned: true, active: false, reason: null, stoppedWatchers };
    }, { reclaim: true }), { reclaim: true });
  } catch (error) {
    return { cleaned: false, active: true, reason: `bench root locked: ${error.message}`, stoppedWatchers: [] };
  }
}

function fail(message) {
  throw new Error(`pack-state: ${message}`);
}

function readJson(filePath, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    fail(`cannot read ${label} at ${filePath}: ${error.message}`);
  }
}

function validateIdentity(identity, label) {
  if (!identity || typeof identity !== "object" || Array.isArray(identity)) {
    fail(`${label} must be a JSON object`);
  }
  if (typeof identity.packVersion !== "string" || identity.packVersion.length === 0) {
    fail(`${label}.packVersion must be a non-empty string`);
  }
  if (identity.sourceCommit !== undefined && (typeof identity.sourceCommit !== "string" || !/^[0-9a-f]{40}$/.test(identity.sourceCommit))) {
    fail(`${label}.sourceCommit must be a lowercase 40-hex commit SHA`);
  }
  if (!Number.isInteger(identity.surfaceRevision) || identity.surfaceRevision < 1) {
    fail(`${label}.surfaceRevision must be a positive integer`);
  }
  return identity;
}

function parseOptions(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined) {
      fail(`invalid arguments near ${key || "end of command"}`);
    }
    options[key.slice(2)] = value;
  }
  return options;
}

export function verifyIdentity(installed, expected) {
  validateIdentity(installed, "installed identity");
  validateIdentity(expected, "dispatch identity");
  try { requireCompatiblePack(installed, expected); }
  catch (error) { fail(error.message); }
}

export function verifyQuiescence(control, workers) {
  if (!control || typeof control !== "object" || Array.isArray(control)) {
    fail("control.json must be a JSON object");
  }
  if (!CONTROL_STATES.has(control.state)) {
    fail("control.state must be one of active, draining, idle");
  }
  if (!workers || typeof workers !== "object" || Array.isArray(workers)) {
    fail("workers.json must be an object map");
  }

  const blockers = [];
  if (control.state !== "idle") {
    blockers.push(`control.state=${control.state} (requires idle)`);
  }
  const workerKeys = Object.keys(workers);
  if (workerKeys.length > 0) {
    blockers.push(
      `workers.json has ${workerKeys.length} active worker${workerKeys.length === 1 ? "" : "s"}: ${workerKeys.join(", ")}`
    );
  }
  if (blockers.length > 0) fail(`not quiescent: ${blockers.join("; ")}`);
}

export function updateBlockers(folder, productsRoot = path.join(os.homedir(), '.mono-agent-workflow/orchestrator'), options = {}) {
  const replaced = resolvedLocation(folder), blockers = [], unknown = [];
  if (!fs.existsSync(productsRoot)) return { blockers, unknown };
  for (const product of fs.readdirSync(productsRoot, { withFileTypes: true }).filter(entry => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const root = path.join(productsRoot, product.name), registry = path.join(root, 'workers.json');
    if (isBenchRoot(root) && !inspectBenchRoot(root, options).active) continue;
    if (!fs.existsSync(registry)) continue;
    const workers = readJson(registry, 'workers.json');
    if (!workers || typeof workers !== 'object' || Array.isArray(workers)) fail(`invalid registry: ${registry}`);
    for (const [key, entry] of Object.entries(workers)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(`invalid registry entry: ${product.name}/${key}`);
      const sources = ['packRoot'].filter(field => Object.hasOwn(entry, field));
      if (!sources.length) {
        unknown.push({ product: product.name, key });
        continue;
      }
      if (sources.some(field => typeof entry[field] !== 'string' || !path.isAbsolute(entry[field])))
        fail(`packRoot unavailable: ${product.name}/${key}`);
      const issueKey = entry.issue ?? key;
      if (issueKey && Number.isInteger(entry.attempt) &&
          fs.existsSync(path.join(root, 'consumed', `${issueKey}-a${entry.attempt}`, 'retired.json'))) continue;
      const packRoot = entry.packRoot;
      const saved = resolvedLocation(packRoot);
      if ((saved === replaced || saved.startsWith(replaced + path.sep)) && attemptState(root, entry).state !== 'landed')
        blockers.push({ product: product.name, issue: issueKey, attempt: entry.attempt, packRoot: saved });
    }
  }
  return { blockers, unknown };
}

export function verifyPackTree({ packRoot, repo, tag, kind = "plain", env = process.env } = {}) {
  if (typeof packRoot !== "string" || !packRoot.trim()) fail("verify-tree requires --pack-root");
  if (typeof repo !== "string" || !repo.trim()) fail("verify-tree requires --repo");
  if (typeof tag !== "string" || !tag.trim()) fail("verify-tree requires --tag");
  if (!PACK_TREE_KINDS.has(kind)) fail(`invalid --kind ${kind}; expected one of ${[...PACK_TREE_KINDS].join(", ")}`);
  const folder = path.resolve(packRoot);
  const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (!stat) fail(`pack folder missing: ${folder}`);
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`pack folder must be a real directory: ${folder}`);
  const repoDir = path.resolve(repo);
  let expected;
  try { expected = readReleaseTree(repoDir, tag, env); }
  catch (error) { fail(error.message); }
  try { verifyTree(folder, expected, kind); }
  catch (error) { fail(error.message); }
  return { packRoot: folder, tag: expected.tag, version: expected.version, sha: expected.sha, kind, files: expected.tree.size };
}

function run(argv) {
  const command = argv[0];
  const options = parseOptions(argv.slice(1));
  if (command === 'version') {
    const value = packLayout(options['pack-root'] ? path.resolve(options['pack-root']) : undefined).identity();
    validateIdentity(value, 'installed identity'); console.log(value.packVersion); return;
  }
  if (command === 'verify-tree') {
    const verified = verifyPackTree({
      packRoot: options['pack-root'],
      repo: options.repo,
      tag: options.tag,
      kind: options.kind ?? 'plain',
    });
    console.log(`pack-state: tree verified (${verified.tag} ${verified.sha})`);
    return;
  }
  if (command === 'before-update') {
    if (!options.folder) fail('before-update requires --folder');
    const { blockers, unknown } = updateBlockers(path.resolve(options.folder), options['products-root'] ? path.resolve(options['products-root']) : undefined);
    if (unknown.length) console.log(`pack-state: unknown entries: ${unknown.map(item => `${item.product}/${item.key}`).join('; ')}`);
    if (blockers.length) fail(`update blocked: ${blockers.map(item => `${item.product}/${item.issue} attempt ${item.attempt}: ${item.packRoot}`).join('; ')}`);
    console.log('pack-state: update allowed'); return;
  }
  if (command === "identity") {
    if (!options["pack-root"]) fail("identity requires --pack-root");
    const installed = packLayout(path.resolve(options["pack-root"])).identity();
    const expected = {
      packVersion: options["pack-version"],
      ...(options["source-commit"] ? { sourceCommit: options["source-commit"] } : {}),
      surfaceRevision: Number(options["surface-revision"]),
    };
    verifyIdentity(installed, expected);
    console.log("pack-state: identity verified");
    return;
  }
  if (command === "quiescence") {
    if (!options.root) fail("quiescence requires --root");
    const root = path.resolve(options.root);
    const control = readJson(path.join(root, "control.json"), "control.json");
    const workers = readJson(path.join(root, "workers.json"), "workers.json");
    verifyQuiescence(control, workers);
    console.log("pack-state: quiescent");
    return;
  }
  fail("usage: verify-pack-state.mjs <identity|version|before-update|quiescence|verify-tree> [options]");
}

if (isMain(import.meta.url)) try {
  run(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

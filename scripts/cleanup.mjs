// Process-usage and tree-size helpers shared by QA workspace cleanup.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const oneLine = error => String(error?.message ?? error).replace(/\s+/g, " ").trim();
export const safeLstat = target => { try { return fs.lstatSync(target, { throwIfNoEntry: false }); } catch { return null; } };
export const safeRealpath = target => { try { return fs.realpathSync(target); } catch { return null; } };
export const hasEntry = target => {
  try { return fs.lstatSync(target, { throwIfNoEntry: false }) !== undefined; }
  catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
    throw error;
  }
};
export const isPathAbsent = target => {
  if (typeof target !== "string" || !path.isAbsolute(target)) return false;
  try { return fs.lstatSync(target, { throwIfNoEntry: false }) === undefined; }
  catch (error) { return error?.code === "ENOENT" || error?.code === "ENOTDIR"; }
};
export const appendCleanupLog = (root, row) => {
  if (typeof root === "string" && path.isAbsolute(root) && safeLstat(root)?.isDirectory()) {
    try { fs.appendFileSync(path.join(root, "cleanup.jsonl"), `${JSON.stringify(row)}\n`, { mode: 0o600 }); } catch {}
  }
  return row;
};
export function removeMarkedDir(target, markerName) {
  for (const entry of fs.readdirSync(target)) {
    if (entry === markerName) continue;
    fs.rmSync(path.join(target, entry), { recursive: true, force: true });
  }
  const markerFile = path.join(target, markerName);
  if (hasEntry(markerFile)) fs.unlinkSync(markerFile);
  fs.rmdirSync(target);
}
const statBytes = st => (Number.isFinite(st.blocks) ? st.blocks * 512 : (st.size || 0));
const procEnv = () => ({ ...process.env, LC_ALL: "en_US.UTF-8" });

export function parseLsofCwds(stdout, selfPid = process.pid) {
  const paths = new Set();
  let pid = null, fd = null, seenSelf = false;
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    if (line[0] === "p") { const n = Number.parseInt(line.slice(1), 10); pid = Number.isSafeInteger(n) ? n : null; fd = null; }
    else if (line[0] === "f") fd = line.slice(1);
    else if (line[0] === "n" && pid !== null && line[1] === "/") {
      if (pid === selfPid) { if (fd === "cwd") seenSelf = true; } else paths.add(line.slice(1));
    }
  }
  return seenSelf ? [...paths] : null;
}

export function parsePsCommands(stdout, selfPid = process.pid) {
  const commands = [];
  let seenSelf = false;
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    if (Number.parseInt(m[1], 10) === selfPid) { seenSelf = true; continue; }
    if (!m[2].startsWith("Z") && m[3].trim()) commands.push(m[3].trim());
  }
  return seenSelf ? commands : null;
}

export function acceptLsofResult(res, selfPid = process.pid) {
  if (!res || res.error || res.status !== 0) return null;
  return parseLsofCwds(res.stdout, selfPid);
}

function readProcessPaths(timeoutMs = 60_000) {
  if (timeoutMs <= 0) return null;
  if (process.platform === "linux") {
    try {
      const paths = new Set();
      let seenSelf = false;
      for (const entry of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number.parseInt(entry, 10);
        try { const cwd = fs.readlinkSync(`/proc/${entry}/cwd`); if (cwd.startsWith("/")) { if (pid === process.pid) seenSelf = true; else paths.add(cwd); } } catch {}
        if (pid === process.pid) continue;
        try {
          for (const fd of fs.readdirSync(`/proc/${entry}/fd`)) {
            try { const link = fs.readlinkSync(`/proc/${entry}/fd/${fd}`); if (link.startsWith("/")) paths.add(link); } catch {}
          }
        } catch {}
      }
      return seenSelf ? [...paths] : null;
    } catch { return null; }
  }
  const opts = { cwd: "/", encoding: "utf8", env: procEnv(), stdio: ["ignore", "pipe", "pipe"], timeout: Math.min(60_000, timeoutMs), maxBuffer: 128 * 1024 * 1024 };
  // -nP: without it lsof looks up a host name for every network connection, which takes seconds.
  let res = spawnSync("lsof", ["-nP", "-w", "-Fpfn"], opts);
  if (res.error?.code === "ENOENT" && process.platform === "darwin") res = spawnSync("/usr/sbin/lsof", ["-nP", "-w", "-Fpfn"], opts);
  return acceptLsofResult(res, process.pid);
}

function readProcessCommands(timeoutMs = 30_000) {
  if (timeoutMs <= 0) return null;
  const res = spawnSync("ps", ["-ww", "-axo", "pid=,stat=,command="], {
    cwd: "/", encoding: "utf8", env: procEnv(), stdio: ["ignore", "pipe", "pipe"], timeout: Math.min(30_000, timeoutMs), maxBuffer: 64 * 1024 * 1024,
  });
  return res.error || res.status !== 0 || typeof res.stdout !== "string" ? null : parsePsCommands(res.stdout, process.pid);
}

export function readBusySnapshot({ timeoutMs } = {}) {
  const hasLimit = Number.isFinite(timeoutMs);
  const deadline = hasLimit ? Date.now() + timeoutMs : Infinity;
  const left = cap => (hasLimit ? Math.min(cap, deadline - Date.now()) : cap);
  const cwds = readProcessPaths(left(60_000));
  const commands = cwds === null ? null : readProcessCommands(left(30_000));
  return cwds === null || commands === null ? null : { cwds, commands };
}

const DATA_PREFIX = "/System/Volumes/Data";
const stripData = p => (process.platform === "darwin" && p.startsWith(`${DATA_PREFIX}/`) ? p.slice(DATA_PREFIX.length) : p);
const normPath = p => (process.platform === "darwin" ? stripData(p).toLowerCase() : p);
const isSameOrInside = (parent, candidate) => { const p = normPath(parent), c = normPath(candidate); return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep); };

function targetVariants(realPath) {
  const base = stripData(realPath), set = new Set([realPath, base]);
  if (process.platform === "darwin") {
    if (base.startsWith("/") && base !== "/") set.add(DATA_PREFIX + base);
    for (const prefix of ["/private/tmp/", "/private/var/"]) {
      const alias = base.startsWith(prefix) ? base.slice("/private".length) : null;
      if (alias && safeRealpath(alias) === realPath) set.add(alias);
    }
  }
  return [...set];
}

export function checkBusy(realWorktree, busy, label = "worktree") {
  if (!busy || !Array.isArray(busy.cwds) || !Array.isArray(busy.commands)) return { ok: false, reason: "process list unavailable" };
  const target = safeRealpath(realWorktree) ?? realWorktree;
  for (const raw of busy.cwds) {
    if (typeof raw !== "string" || !raw.startsWith("/")) continue;
    if (isSameOrInside(target, raw)) return { ok: false, reason: `process has cwd or open file inside ${label}` };
    const resolved = safeRealpath(raw);
    if (resolved && isSameOrInside(target, resolved)) return { ok: false, reason: `process has cwd or open file inside ${label}` };
  }
  const needles = targetVariants(target).map(v => (process.platform === "darwin" ? v.toLowerCase() : v));
  for (const rawCmd of busy.commands) {
    const cmd = Array.isArray(rawCmd) ? rawCmd.join(" ") : rawCmd;
    if (typeof cmd !== "string" || !cmd) continue;
    const hay = process.platform === "darwin" ? cmd.toLowerCase() : cmd;
    for (const needle of needles) {
      for (let pos = 0, idx; (idx = hay.indexOf(needle, pos)) !== -1; pos = idx + 1) {
        const before = idx === 0 ? "" : hay[idx - 1], after = idx + needle.length >= hay.length ? "" : hay[idx + needle.length];
        if ((!before || /[\s=:'"(,;`]/.test(before) || (before === "/" && hay.slice(0, idx).endsWith("://"))) &&
            (!after || after === "/" || /[\s:'"),;`]/.test(after))) return { ok: false, reason: `process command line references ${label}` };
      }
    }
  }
  return { ok: true };
}

export function measureTree(rootPath) {
  let files = 0, bytes = 0;
  const seen = new Set(), stack = [rootPath];
  while (stack.length) {
    const cur = stack.pop(), st = safeLstat(cur);
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      files += 1;
      if (st.nlink > 1) { const k = `${st.dev}:${st.ino}`; if (seen.has(k)) continue; seen.add(k); }
      bytes += statBytes(st);
    } else { try { for (const name of fs.readdirSync(cur)) stack.push(path.join(cur, name)); } catch {} }
  }
  return { files, bytes };
}

#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isMain, isOwnedCanonicalDir, requireWorkingGit, TEMP_DIR_RE, withLock, withWorkingGitPath } from "./runtime.mjs";
import { currentName } from "./mono-home.mjs";
import { attemptLockFile, retireFiles } from "./legacy-workers.mjs";

function dropCodexSession(entry) {
  if (entry?.engine !== "codex" || entry.codexHome || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(entry.sessionId ?? "")) return;
  try {
    const child = spawn("codex", ["delete", "--force", entry.sessionId], { cwd: os.tmpdir(), env: withWorkingGitPath(process.env, { cwd: os.tmpdir() }), detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {}
}
export const dropCodexSessions = saved => Object.values(saved?.roles ?? {}).forEach(dropCodexSession);
export const reviewSessionsDirectory = evidenceRoot => path.join(evidenceRoot, "review-sessions");

const SWEEP_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "cleanup-sweep.mjs");
const KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/u;
const HEX40_RE = /^[0-9a-f]{40}$/u;
const TRASH_SUFFIX = ".mono-trash.noindex";
const TRIM_SUFFIX = ".mono-trim.noindex";
const WORKTREE_REMOVE_TIMEOUT_MS = 30 * 60 * 1000;
const GIT_FLAGS = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
const KNOWN_DIRS = new Set([
  "node_modules", ".next", ".next-stand", ".pnpm-store", ".expo", ".turbo", ".build",
  "DerivedData", "Pods", ".gradle", ".dart_tool", ".parcel-cache", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv",
]);
// Python tools put a .gitignore inside these folders, so git names their files one by one as well as the folder.
const SELF_IGNORED_DIRS = new Set([".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv"]);

// The worker's own drafts in the root of its copy. They leave only with the whole copy, a trim does not touch them.
const DRAFTS_DIR = ".orchestrator";

// Nothing but folders at any depth; a folder that cannot be read counts as holding something.
const isEmptyDir = target => { try { return fs.readdirSync(target, { withFileTypes: true }).every(entry => entry.isDirectory() && isEmptyDir(path.join(target, entry.name))); } catch { return false; } };
// Only what an interrupted verification or its tests leave (scripts/test-fixtures/decision-home.mjs), by exact name.
const VERIFICATION_DIR = ".worktrees";
const isVerificationRest = target => { try { return fs.readdirSync(target, { withFileTypes: true }).every(entry => entry.isDirectory() && /^v[A-Za-z0-9]{6}\.noindex$/u.test(entry.name)); } catch { return false; } };
const isKnownFile = base => base === "next-env.d.ts" || base === ".DS_Store" || base.endsWith(".tsbuildinfo");
const oneLine = error => String(error?.message ?? error).replace(/\s+/g, " ").trim();
const safeLstat = target => { try { return fs.lstatSync(target, { throwIfNoEntry: false }); } catch { return null; } };
const safeRealpath = target => { try { return fs.realpathSync(target); } catch { return null; } };
const isCanonicalDir = target => { const st = safeLstat(target); return Boolean(st && !st.isSymbolicLink() && st.isDirectory() && safeRealpath(target) === target); };
const statBytes = st => (Number.isFinite(st.blocks) ? st.blocks * 512 : (st.size || 0));
const keepVerdict = reason => ({ action: "keep", reason, trim: [] });

export function removeReviewSessions(target) {
  const result = { removed: 0, failed: [] };
  const { evidenceRoot, pinsFile } = target ?? {};
  if (typeof evidenceRoot !== "string" || !path.isAbsolute(evidenceRoot)) return result;
  if (typeof pinsFile !== "string" || !path.isAbsolute(pinsFile)) return result;
  const rootDir = reviewSessionsDirectory(evidenceRoot);
  let rootStat;
  try { rootStat = fs.lstatSync(rootDir, { throwIfNoEntry: false }); }
  catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes(error?.code)) result.failed.push(`${rootDir}: ${oneLine(error)}`);
    return result;
  }
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return result;
  let names;
  try { names = fs.readdirSync(rootDir).sort(); }
  catch (error) {
    if (error?.code !== "ENOENT") result.failed.push(`${rootDir}: ${oneLine(error)}`);
    return result;
  }
  for (const name of names) {
    const dir = path.join(rootDir, name);
    const dirStat = safeLstat(dir);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    const sessionsFile = path.join(dir, "sessions.json");
    const fileStat = safeLstat(sessionsFile);
    if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
    let data;
    try { data = JSON.parse(fs.readFileSync(sessionsFile, "utf8")); }
    catch { continue; }
    if (currentName(data?.pinsFile) !== currentName(pinsFile)) continue;
    try {
      dropCodexSessions(data);
      fs.rmSync(dir, { recursive: true, force: true });
      result.removed += 1;
    } catch (error) {
      result.failed.push(`${name}: ${oneLine(error)}`);
    }
  }
  return result;
}

const gitEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), GIT_TERMINAL_PROMPT: "0" });
const procEnv = () => ({ ...process.env, LC_ALL: "en_US.UTF-8" });
export const runGit = (cwd, args, timeout = 60_000, input = "", env = {}) => {
  const mergedEnv = { ...gitEnv(), ...env };
  return spawnSync(requireWorkingGit(mergedEnv), [...GIT_FLAGS, "-C", cwd, ...args], {
    encoding: "utf8", env: mergedEnv, input, timeout, maxBuffer: 64 * 1024 * 1024,
  });
};
export function listWorktrees(cwd) {
  const res = runGit(cwd, ["worktree", "list", "--porcelain"]);
  if (res.error || res.status !== 0) return null;
  const entries = res.stdout.split(/\r?\n\r?\n/).map(b => b.split(/\r?\n/).filter(Boolean)).filter(ls => ls[0]?.startsWith("worktree ")).map(ls => ({
    path: ls[0].slice(9),
    locked: ls.some(l => l === "locked" || l.startsWith("locked ")),
    prunable: ls.some(l => l === "prunable" || l.startsWith("prunable ")),
  }));
  return entries.length ? entries : null;
}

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
function readProcessPaths() {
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
  const opts = { cwd: "/", encoding: "utf8", env: procEnv(), stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, maxBuffer: 128 * 1024 * 1024 };
  // -nP: without it lsof looks up a host name for every network connection, which takes seconds.
  let res = spawnSync("lsof", ["-nP", "-w", "-Fpfn"], opts);
  if (res.error?.code === "ENOENT" && process.platform === "darwin") res = spawnSync("/usr/sbin/lsof", ["-nP", "-w", "-Fpfn"], opts);
  return res.error || (res.status !== 0 && !(res.stdout ?? "").includes("\nn/")) ? null : parseLsofCwds(res.stdout, process.pid);
}
function readProcessCommands() {
  const res = spawnSync("ps", ["-ww", "-axo", "pid=,stat=,command="], {
    cwd: "/", encoding: "utf8", env: procEnv(), stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
  });
  return res.error || res.status !== 0 || typeof res.stdout !== "string" ? null : parsePsCommands(res.stdout, process.pid);
}
export function readBusySnapshot() {
  const cwds = readProcessPaths(), commands = cwds === null ? null : readProcessCommands();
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
  const smallList = busy.cwds.length <= 64;
  for (const raw of busy.cwds) {
    if (typeof raw !== "string" || !raw.startsWith("/")) continue;
    if (isSameOrInside(realWorktree, raw)) return { ok: false, reason: `process has cwd or open file inside ${label}` };
    if (smallList || raw.startsWith("/tmp/") || raw.startsWith("/var/")) {
      const resolved = safeRealpath(raw);
      if (resolved && isSameOrInside(realWorktree, resolved)) return { ok: false, reason: `process has cwd or open file inside ${label}` };
    }
  }
  const needles = targetVariants(realWorktree).map(v => (process.platform === "darwin" ? v.toLowerCase() : v));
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

const hasNestedWorktree = (wt, entries, includeSelf = false) => entries.some(e => {
  const p = safeRealpath(e.path) ?? path.resolve(e.path);
  return (includeSelf || normPath(p) !== normPath(wt)) && isSameOrInside(wt, p);
});
function isBuildCheckoutsClean(buildDir) {
  const dir = path.join(buildDir, "checkouts"), st = safeLstat(dir);
  if (!st) return true;
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  let names;
  try { names = fs.readdirSync(dir); } catch { return false; }
  // SwiftPM checkouts borrow objects from .build/repositories by absolute path, which breaks once the folder is moved aside.
  let repos = [];
  try { repos = fs.readdirSync(path.join(buildDir, "repositories")).map(name => path.join(buildDir, "repositories", name, "objects")); } catch {}
  const env = repos.length ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: repos.join(path.delimiter) } : {};
  for (const name of names) {
    const child = path.join(dir, name), cst = safeLstat(child);
    if (!cst) return false;
    if (cst.isSymbolicLink() || !cst.isDirectory() || !safeLstat(path.join(child, ".git"))) continue;
    const res = runGit(child, ["status", "--porcelain", "--untracked-files=all"], undefined, undefined, env);
    if (res.error || res.status !== 0 || res.stdout.length > 0) return false;
  }
  return true;
}

export function checkTreeClean(worktree, mergedHead) {
  const headRes = runGit(worktree, ["rev-parse", "--verify", "HEAD"]);
  if (headRes.error || headRes.status !== 0) return { ok: false, reason: "git rev-parse HEAD failed" };
  if (headRes.stdout.trim() !== mergedHead) return { ok: false, reason: "HEAD differs from mergedHead" };
  const statusRes = runGit(worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]);
  if (statusRes.error || statusRes.status !== 0) return { ok: false, reason: "git status failed" };
  // A folder git cannot read is only a warning here, but it can hide files nobody has checked.
  if (statusRes.stderr) return { ok: false, reason: `git status warned: ${oneLine(statusRes.stderr)}` };
  if (statusRes.stdout.length > 0) return { ok: false, reason: "worktree has uncommitted or untracked changes" };
  const lsRes = runGit(worktree, ["ls-files", "-v", "-z"]);
  if (lsRes.error || lsRes.status !== 0) return { ok: false, reason: "git ls-files -v failed" };
  for (const entry of lsRes.stdout.split("\0")) {
    if (!entry) continue;
    const tag = entry[0];
    if (tag === "S" || (tag >= "a" && tag <= "z")) return { ok: false, reason: "skip-worktree or assume-unchanged files present" };
    if (tag !== "H") return { ok: false, reason: `unexpected tracked file state (${tag})` };
  }
  return { ok: true };
}
function selfIgnoredCache(worktree, rel) {
  const parts = rel.split("/"), at = parts.findIndex(part => SELF_IGNORED_DIRS.has(part));
  if (at === -1) return null;
  const dir = parts.slice(0, at + 1).join("/"), tracked = runGit(worktree, ["ls-files", "-z", "--", dir]);
  return tracked.error || tracked.status !== 0 || tracked.stdout ? null : dir;
}
export function classifyIgnored(worktree) {
  const res = runGit(worktree, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  if (res.error || res.status !== 0) return { ok: false, reason: "git ls-files --ignored failed" };
  const knownDirs = [], unknown = [];
  for (const raw of res.stdout.split("\0")) {
    if (!raw) continue;
    const isDir = raw.endsWith("/"), rel = raw.replace(/\/+$/u, ""), base = path.posix.basename(rel);
    if (!rel || knownDirs.some(dir => rel.startsWith(`${dir}/`))) continue;
    const cache = selfIgnoredCache(worktree, rel);
    if (cache) { if (!knownDirs.includes(cache)) knownDirs.push(cache); continue; }
    const full = path.join(worktree, rel), st = safeLstat(full);
    if (!st) { unknown.push(rel); continue; }
    if (st.isSymbolicLink()) { if (KNOWN_DIRS.has(base)) knownDirs.push(rel); continue; }
    if (base === ".env") { unknown.push(rel); continue; }
    if (KNOWN_DIRS.has(base) && (isDir || st.isDirectory())) {
      if (base === ".build" && !isBuildCheckoutsClean(full)) unknown.push(rel); else knownDirs.push(rel);
      continue;
    }
    if (!isDir && isKnownFile(base) && !st.isDirectory()) continue;
    if (st.isDirectory() && (rel === DRAFTS_DIR || isEmptyDir(full) || (rel === VERIFICATION_DIR && isVerificationRest(full)))) continue;
    unknown.push(rel);
  }
  return { ok: true, knownDirs, unknown };
}

function registeredReason(worktree, entries) {
  const linked = entries.slice(1).find(e => safeRealpath(e.path) === worktree);
  if (!linked) return "not a linked worktree";
  if (linked.locked) return "worktree is locked";
  if (linked.prunable) return "worktree is prunable";
  return hasNestedWorktree(worktree, entries) ? "contains another registered worktree" : null;
}

export function worktreeVerdict({ worktree, mergedHead, busy } = {}) {
  try {
    if (typeof worktree !== "string" || !path.isAbsolute(worktree) || !isCanonicalDir(worktree)) return keepVerdict("not a real canonical directory");
    const entries = listWorktrees(worktree);
    if (!entries) return keepVerdict("git worktree list failed");
    if (safeRealpath(entries[0].path) === worktree) return keepVerdict("main worktree");
    const registered = registeredReason(worktree, entries);
    if (registered) return keepVerdict(registered);
    if (typeof mergedHead !== "string" || !HEX40_RE.test(mergedHead)) return keepVerdict("invalid mergedHead");
    const clean = checkTreeClean(worktree, mergedHead);
    if (!clean.ok) return keepVerdict(clean.reason);
    const busyCheck = checkBusy(worktree, busy);
    if (!busyCheck.ok) return keepVerdict(busyCheck.reason);
    const ignored = classifyIgnored(worktree);
    if (!ignored.ok) return keepVerdict(ignored.reason);
    if (!ignored.unknown.length) return { action: "remove", reason: "clean merged worktree", trim: [] };
    const sample = ignored.unknown.slice(0, 4).join(", ") + (ignored.unknown.length > 4 ? ` (+${ignored.unknown.length - 4} more)` : "");
    return ignored.knownDirs.length ? { action: "trim", reason: `unknown ignored: ${sample}`, trim: ignored.knownDirs } : keepVerdict(`unknown ignored: ${sample}`);
  } catch (error) { return keepVerdict(`error: ${oneLine(error)}`); }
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

export function readPlainJson(file) {
  let st;
  try { st = fs.lstatSync(file, { throwIfNoEntry: false }); } catch { return { status: "error" }; }
  if (!st) return { status: "missing" };
  if (st.isSymbolicLink() || !st.isFile()) return { status: "error" };
  try { return { status: "ok", data: JSON.parse(fs.readFileSync(file, "utf8")) }; } catch { return { status: "error" }; }
}
function checkWorkersAbsent(root, issue, attempt = null, tempDir = null) {
  const res = readPlainJson(path.join(root, "workers.json"));
  if (res.status === "missing") return { ok: true };
  if (res.status !== "ok" || !res.data || typeof res.data !== "object" || Array.isArray(res.data)) return { ok: false, reason: "workers.json unreadable" };
  if (tempDir !== null) {
    const target = normPath(safeRealpath(tempDir) ?? path.resolve(tempDir));
    if (Object.values(res.data).some(cur => typeof cur?.tempDir === "string" && path.isAbsolute(cur.tempDir) &&
        normPath(safeRealpath(cur.tempDir) ?? path.resolve(cur.tempDir)) === target)) {
      return { ok: false, reason: "tempDir is registered in workers.json" };
    }
  }
  if (!Object.hasOwn(res.data, issue)) return { ok: true };
  if (attempt !== null) {
    const cur = res.data[issue];
    if (cur && typeof cur === "object" && !Array.isArray(cur) && Number.isSafeInteger(cur.attempt) && cur.attempt > attempt) return { ok: true };
    return { ok: false, reason: "attempt is registered in workers.json" };
  }
  return { ok: false, reason: "issue is registered in workers.json" };
}
// A dead holder (killed removal, power loss) gives its lock up; a live one or one that cannot be proven dead keeps it.
async function tryWithAttemptLock(root, issue, fn) {
  let acquired = false;
  try { await withLock(attemptLockFile(root, issue), async () => { acquired = true; await fn(); }, { reclaim: true }); return true; }
  catch (error) { if (!acquired) return false; throw error; }
}
export function safeTrimTarget(worktree, rel) {
  const parts = rel.split("/");
  if (!parts.length || parts.some(p => !p || p === "." || p === "..") || !KNOWN_DIRS.has(parts.at(-1))) return null;
  let cur = worktree;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = path.join(cur, parts[i]);
    const st = safeLstat(cur);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  }
  const target = path.join(cur, parts.at(-1));
  return target.startsWith(worktree + path.sep) ? target : null;
}

export function deleteKnownFolder(target, baseName) {
  const st = safeLstat(target);
  if (!st) return { deleted: false, skipped: false, files: 0, bytes: 0 };
  if (st.isSymbolicLink()) {
    try { fs.unlinkSync(target); return { deleted: true, skipped: false, files: 1, bytes: statBytes(st) }; }
    catch { return { deleted: false, skipped: true, files: 0, bytes: 0 }; }
  }
  if (!st.isDirectory() || safeRealpath(target) !== target || (baseName === ".build" && !isBuildCheckoutsClean(target))) return { deleted: false, skipped: true, files: 0, bytes: 0 };
  const stats = measureTree(target);
  try { fs.rmSync(target, { recursive: true, force: true }); return { deleted: true, skipped: false, ...stats }; }
  catch { return { deleted: false, skipped: true, files: 0, bytes: 0 }; }
}
function drainTrimDir(trimDir) {
  let files = 0, bytes = 0, names;
  const skipped = [];
  try { names = fs.readdirSync(trimDir).sort(); } catch { return { files: 0, bytes: 0, skipped: [trimDir] }; }
  for (const name of names) {
    const child = path.join(trimDir, name), res = deleteKnownFolder(child, name.replace(/^\d+-/u, ""));
    if (res.deleted) { files += res.files; bytes += res.bytes; } else if (res.skipped) skipped.push(child);
  }
  if (!skipped.length) { try { fs.rmdirSync(trimDir); } catch { skipped.push(trimDir); } }
  return { files, bytes, skipped };
}
function cleanLeftoverTrimDir(trimDir, busy, dryRun) {
  if (!isCanonicalDir(trimDir)) return { cleaned: false };
  const busyCheck = checkBusy(trimDir, busy);
  if (!busyCheck.ok) return { cleaned: false, reason: busyCheck.reason };
  if (dryRun) return { cleaned: false, dryRunReady: true };
  const { files, bytes, skipped } = drainTrimDir(trimDir);
  return { cleaned: files > 0 || bytes > 0 || !skipped.length, files, bytes, skipped, reason: skipped.length ? `leftover trim skipped dirty: ${skipped.join(", ")}` : "leftover trim folder" };
}
function isOnlyTrackedDeletions(worktree, mergedHead) {
  const headRes = runGit(worktree, ["rev-parse", "--verify", "HEAD"]);
  if (headRes.error || headRes.status !== 0 || headRes.stdout.trim() !== mergedHead) return false;
  const lsRes = runGit(worktree, ["ls-files", "-v", "-z"]);
  if (lsRes.error || lsRes.status !== 0 || lsRes.stdout.split("\0").some(e => e && e[0] !== "H")) return false;
  const stRes = runGit(worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]);
  if (stRes.error || stRes.status !== 0 || !stRes.stdout.length) return false;
  const entries = stRes.stdout.split("\0").filter(Boolean);
  return entries.length > 0 && entries.every(e => e.startsWith(" D "));
}

// Says whether the copy is whole afterwards. Without .git here, git would answer for the main checkout instead.
function restoreDeletedFiles(trash, mergedHead) {
  if (!safeLstat(path.join(trash, ".git"))) return false;
  if (isOnlyTrackedDeletions(trash, mergedHead)) runGit(trash, ["checkout-index", "-a"]);
  return checkTreeClean(trash, mergedHead).ok;
}

// Reports retirement left in the drafts (another attempt's, or of no clear owner) or never saw outlive the copy.
function saveLeftReports({ root, issue, trash, mergedHead }) {
  const drafts = path.join(trash, DRAFTS_DIR);
  if (!safeLstat(drafts)?.isDirectory()) return;
  for (const name of fs.readdirSync(drafts).filter(name => name.startsWith(`${issue}-`)))
    fs.cpSync(path.join(drafts, name), path.join(root, "cleanup-left", issue, mergedHead, name), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
}

async function finishTrashRemoval({ root, issue, worktree, trash, mainWorktree, mergedHead, reason, canMoveBack, removeTimeoutMs = WORKTREE_REMOVE_TIMEOUT_MS }) {
  const out = (action, msg, extra = {}) => ({ action, reason: msg, path: canMoveBack ? worktree : trash, files: 0, bytes: 0, trim: [], ...extra });
  const abort = async (msg, extra = {}, started = false) => {
    if (canMoveBack) await tryWithAttemptLock(root, issue, () => {
      if (safeLstat(worktree) || (started && !restoreDeletedFiles(trash, mergedHead))) return;
      runGit(mainWorktree, ["worktree", "move", trash, worktree]);
    });
    return out("keep", msg, { path: safeLstat(trash) ? trash : worktree, ...extra });
  };
  const entries = listWorktrees(trash);
  if (!entries || registeredReason(trash, entries)) return abort("worktree changed during move");
  const postClean = checkTreeClean(trash, mergedHead), postIgnored = postClean.ok ? classifyIgnored(trash) : { ok: false };
  if (!postClean.ok || !postIgnored.ok || postIgnored.unknown.length) return abort("worktree changed during move");
  let files = 0, bytes = 0;
  for (const rel of postIgnored.knownDirs) {
    const target = safeTrimTarget(trash, rel);
    const res = target ? deleteKnownFolder(target, path.posix.basename(rel)) : null;
    if (res?.deleted) { files += res.files; bytes += res.bytes; }
  }
  const afterClean = checkTreeClean(trash, mergedHead), afterIgnored = afterClean.ok ? classifyIgnored(trash) : { ok: false };
  if (!afterClean.ok || !afterIgnored.ok || afterIgnored.unknown.length) {
    return abort(!afterClean.ok ? afterClean.reason : "unknown ignored files appeared before remove", { files, bytes });
  }
  try { saveLeftReports({ root, issue, trash, mergedHead }); }
  catch (error) { return abort(`reports not saved: ${oneLine(error)}`, { files, bytes }); }
  const rest = measureTree(trash);
  const mark = checkedMark(root, issue);
  fs.mkdirSync(path.dirname(mark), { recursive: true });
  fs.writeFileSync(mark, "");
  const rm = runGit(mainWorktree, ["-c", "status.showUntrackedFiles=all", "worktree", "remove", trash], removeTimeoutMs);
  // 128 is git refusing before it deletes anything; any other failure may have left the copy half deleted.
  if (rm.error || rm.status !== 0) return abort(`git worktree remove refused: ${oneLine(rm.stderr || rm.error || rm.status)}`, { files, bytes }, rm.status !== 128);
  fs.rmSync(mark, { force: true });
  return out("remove", reason, { files: files + rest.files, bytes: bytes + rest.bytes });
}

// Written once the whole copy has passed the checks: only then is a folder without .git the rest of our own removal.
const checkedMark = (root, issue) => path.join(root, "cleanup-checked", issue);
async function removeTrashRest({ root, issue, trash, busy, dryRun }) {
  const out = (action, reason, extra = {}) => ({ action, reason, path: trash, files: 0, bytes: 0, trim: [], ...extra });
  if (!safeLstat(checkedMark(root, issue))) return out("keep", "trash without .git was not checked by this version");
  let row = out("remove", "rest of an interrupted removal");
  if (dryRun) return row;
  const locked = await tryWithAttemptLock(root, issue, () => {
    const workers = checkWorkersAbsent(root, issue), free = workers.ok ? checkBusy(trash, busy === undefined ? readBusySnapshot() : busy) : workers;
    if (!free.ok) { row = out("keep", free.reason); return; }
    const stats = measureTree(trash);
    fs.rmSync(trash, { recursive: true, force: true });
    fs.rmSync(checkedMark(root, issue), { force: true });
    // git still lists the deleted copy and holds its branch; this drops that one record.
    runGit(path.dirname(trash), ["worktree", "remove", trash]);
    row = out("remove", row.reason, stats);
  });
  return locked ? row : out("keep", "attempt lock held");
}

async function performTrim({ root, issue, targetWorktree, trimDir, mergedHead, verdict, busy }) {
  const out = (action, reason, extra = {}) => ({ action, reason, path: targetWorktree, files: 0, bytes: 0, trim: [], ...extra });
  if (safeLstat(trimDir)) return out("keep", "trim staging path already exists");
  let abortReason = null, files = 0, bytes = 0, movedDirs = 0;
  const trimmed = [];
  const locked = await tryWithAttemptLock(root, issue, () => {
    const workers = checkWorkersAbsent(root, issue);
    if (!workers.ok) { abortReason = workers.reason; return; }
    if (!isCanonicalDir(targetWorktree)) { abortReason = "worktree changed before trim"; return; }
    const clean = checkTreeClean(targetWorktree, mergedHead);
    if (!clean.ok) { abortReason = clean.reason; return; }
    const ignored = classifyIgnored(targetWorktree);
    if (!ignored.ok) { abortReason = ignored.reason; return; }
    const freshBusy = checkBusy(targetWorktree, busy === undefined ? readBusySnapshot() : busy);
    if (!freshBusy.ok) { abortReason = freshBusy.reason; return; }
    const allowed = new Set(ignored.knownDirs);
    for (const rel of verdict.trim) {
      if (!allowed.has(rel)) continue;
      const target = safeTrimTarget(targetWorktree, rel), st = target ? safeLstat(target) : null;
      if (!st) continue;
      try {
        if (st.isSymbolicLink()) { files += 1; bytes += statBytes(st); fs.unlinkSync(target); trimmed.push(rel); }
        else if (st.isDirectory() && safeRealpath(target) === target) {
          if (!movedDirs) fs.mkdirSync(trimDir, { recursive: true });
          fs.renameSync(target, path.join(trimDir, `${movedDirs}-${path.basename(rel)}`));
          movedDirs += 1; trimmed.push(rel);
        }
      } catch {}
    }
  });
  if (!locked) return out("keep", "attempt lock held");
  if (abortReason) return out("keep", abortReason);
  const drained = movedDirs > 0 ? drainTrimDir(trimDir) : { files: 0, bytes: 0, skipped: [] };
  files += drained.files; bytes += drained.bytes;
  if (!files && !bytes && drained.skipped.length) return out("keep", `skipped dirty: ${drained.skipped.join(", ")}`);
  const note = drained.skipped.length ? `; skipped dirty: ${drained.skipped.join(", ")}` : "";
  return trimmed.length ? out("trim", `${verdict.reason}${note}`, { files, bytes, trim: trimmed }) : out("keep", "nothing trimmed");
}

// `snapshot` only saves the first look at a whole copy; leftovers and the check right before deletion read a fresh list.
export async function removeWorktree({ root, issue, worktree, mergedHead, busy, snapshot: shared, dryRun = false, removeTimeoutMs } = {}) {
  const out = (action, reason, extra = {}) => ({ action, reason, path: worktree ?? null, files: 0, bytes: 0, trim: [], ...extra });
  try {
    if (typeof worktree !== "string" || !path.isAbsolute(worktree)) return out("keep", "invalid worktree path");
    const trash = `${worktree}${TRASH_SUFFIX}`, trimDir = `${worktree}${TRIM_SUFFIX}`;
    const snapshot = busy !== undefined ? busy : (shared && (dryRun || (safeLstat(worktree) && !safeLstat(trimDir))) ? shared : readBusySnapshot());
    const leftoverTrim = safeLstat(trimDir) ? cleanLeftoverTrimDir(trimDir, snapshot, dryRun) : { cleaned: false };
    const wtStat = safeLstat(worktree), trashStat = safeLstat(trash);

    if (!wtStat && !trashStat) {
      if (leftoverTrim.cleaned) return { action: "trim", reason: leftoverTrim.reason, path: trimDir, files: leftoverTrim.files, bytes: leftoverTrim.bytes, trim: [] };
      if (leftoverTrim.dryRunReady) return { action: "trim", reason: "leftover trim folder", path: trimDir, files: 0, bytes: 0, trim: [] };
      return out("keep", leftoverTrim.reason ?? "worktree absent");
    }
    if (!wtStat && trashStat) {
      if (typeof root !== "string" || !path.isAbsolute(root) || !KEY_RE.test(issue ?? "")) return out("keep", "invalid root or issue", { path: trash });
      if (!isCanonicalDir(trash)) return out("keep", "trash is not a real canonical directory", { path: trash });
      if (!safeLstat(path.join(trash, ".git"))) return removeTrashRest({ root, issue, trash, busy, dryRun });
      const busyTrash = checkBusy(trash, snapshot);
      if (!busyTrash.ok) return out("keep", busyTrash.reason, { path: trash });
      const entries = listWorktrees(trash), mainWorktree = entries ? safeRealpath(entries[0].path) : null;
      if (!mainWorktree) return out("keep", "git worktree list failed", { path: trash });
      const registered = registeredReason(trash, entries);
      if (registered) return out("keep", registered, { path: trash });
      if (!dryRun) {
        let abortReason = null;
        const locked = await tryWithAttemptLock(root, issue, () => {
          const w = checkWorkersAbsent(root, issue);
          if (!w.ok) { abortReason = w.reason; return; }
          restoreDeletedFiles(trash, mergedHead);
        });
        if (!locked) return out("keep", "attempt lock held", { path: trash });
        if (abortReason) return out("keep", abortReason, { path: trash });
      }
      const verdict = worktreeVerdict({ worktree: trash, mergedHead, busy: snapshot });
      if (verdict.action === "keep" || dryRun) return out(verdict.action, verdict.reason, { path: trash, trim: verdict.trim });
      if (verdict.action === "trim") return performTrim({ root, issue, targetWorktree: trash, trimDir, mergedHead, verdict, busy });
      let abortReason = null;
      const locked = await tryWithAttemptLock(root, issue, () => {
        const w = checkWorkersAbsent(root, issue);
        if (!w.ok) { abortReason = w.reason; return; }
        const c = checkTreeClean(trash, mergedHead);
        if (!c.ok) abortReason = c.reason;
      });
      if (!locked) return out("keep", "attempt lock held", { path: trash });
      if (abortReason) return out("keep", abortReason, { path: trash });
      return finishTrashRemoval({ root, issue, worktree, trash, mainWorktree, mergedHead, reason: "leftover trash worktree", canMoveBack: false, removeTimeoutMs });
    }

    const verdict = worktreeVerdict({ worktree, mergedHead, busy: snapshot });
    if (verdict.action === "keep") {
      if (leftoverTrim.cleaned) return { action: "trim", reason: leftoverTrim.reason, path: trimDir, files: leftoverTrim.files, bytes: leftoverTrim.bytes, trim: [] };
      return out("keep", leftoverTrim.skipped?.length ? leftoverTrim.reason : verdict.reason);
    }
    if (dryRun) return out(verdict.action, verdict.reason, { trim: verdict.trim });
    if (typeof root !== "string" || !path.isAbsolute(root) || !KEY_RE.test(issue ?? "")) return out("keep", "invalid root or issue");
    if (verdict.action === "trim") return performTrim({ root, issue, targetWorktree: worktree, trimDir, mergedHead, verdict, busy });

    const entries = listWorktrees(worktree), mainWorktree = entries ? safeRealpath(entries[0].path) : null;
    if (!mainWorktree) return out("keep", "git worktree list failed");
    if (safeLstat(trash)) return out("keep", "trash path already exists");
    let abortReason = null, moved = false;
    const locked = await tryWithAttemptLock(root, issue, () => {
      const workers = checkWorkersAbsent(root, issue);
      if (!workers.ok) { abortReason = workers.reason; return; }
      if (!isCanonicalDir(worktree)) { abortReason = "worktree changed before action"; return; }
      const clean = checkTreeClean(worktree, mergedHead);
      if (!clean.ok) { abortReason = clean.reason; return; }
      const ignored = classifyIgnored(worktree);
      if (!ignored.ok || ignored.unknown.length) { abortReason = ignored.ok ? "unknown ignored files appeared" : ignored.reason; return; }
      const freshBusy = checkBusy(worktree, busy === undefined ? readBusySnapshot() : busy);
      if (!freshBusy.ok) { abortReason = freshBusy.reason; return; }
      const mv = runGit(mainWorktree, ["worktree", "move", worktree, trash]);
      if (mv.error || mv.status !== 0) { abortReason = `git worktree move failed: ${oneLine(mv.stderr || mv.error || mv.status)}`; return; }
      moved = true;
    });
    if (!locked) return out("keep", "attempt lock held");
    if (abortReason || !moved) return out("keep", abortReason ?? "aborted before move");
    return finishTrashRemoval({ root, issue, worktree, trash, mainWorktree, mergedHead, reason: verdict.reason, canMoveBack: true, removeTimeoutMs });
  } catch (error) { return out("keep", `error: ${oneLine(error)}`); }
}

function repoWorktreesFor(worktree) {
  if (typeof worktree !== "string" || !path.isAbsolute(worktree)) return null;
  const st = safeLstat(worktree);
  if (st) return !st.isSymbolicLink() && st.isDirectory() && safeLstat(path.join(worktree, ".git")) ? listWorktrees(worktree) : null;
  const resolved = path.resolve(worktree);
  if (path.basename(path.dirname(resolved)) !== ".worktrees") return null;
  const mainRepo = path.dirname(path.dirname(resolved));
  const mainSt = safeLstat(mainRepo);
  return mainSt && !mainSt.isSymbolicLink() && mainSt.isDirectory() && safeLstat(path.join(mainRepo, ".git")) ? listWorktrees(mainRepo) : null;
}

export function removeTempDir({ root, issue, attempt, entry, busy, dryRun = false }) {
  const tempDir = entry.tempDir;
  const out = (action, reason, extra = {}) => ({ action, reason, path: typeof tempDir === "string" ? tempDir : null, files: 0, bytes: 0, ...extra });
  try {
    if (typeof tempDir !== "string" || !path.isAbsolute(tempDir)) return out("keep", "invalid tempDir path");
    if (!TEMP_DIR_RE.test(path.basename(tempDir))) return out("keep", "tempDir basename does not match mono-XXXXXX");
    const workers = checkWorkersAbsent(root, issue, attempt, tempDir);
    if (!workers.ok) return out("keep", workers.reason);
    if (!safeLstat(tempDir)) return out("keep", "tempDir absent");
    if (!isOwnedCanonicalDir(tempDir)) return out("keep", "not a real canonical directory of current user");
    const busyCheck = checkBusy(tempDir, busy === undefined ? readBusySnapshot() : busy, "tempDir");
    if (!busyCheck.ok) return out("keep", busyCheck.reason);
    const entries = repoWorktreesFor(entry.worktree);
    if (!entries) return out("keep", "git worktree list failed");
    if (hasNestedWorktree(tempDir, entries, true)) return out("keep", "contains a registered worktree");
    if (dryRun) return out("remove", "attempt temp folder");
    const stats = measureTree(tempDir);
    if (!isOwnedCanonicalDir(tempDir)) return out("keep", "tempDir changed before remove");
    try { fs.rmSync(tempDir, { recursive: true, force: true }); }
    catch (error) { return out("keep", `remove failed: ${oneLine(error)}`); }
    return out("remove", "attempt temp folder", stats);
  } catch (error) { return out("keep", `error: ${oneLine(error)}`); }
}

export async function cleanAttempt(root, issue, attempt, { dryRun = false, busy } = {}) {
  const record = ({ path: targetPath = null, action, reason, files = 0, bytes = 0, trim = [] }, write = true) => {
    const row = { at: new Date().toISOString(), issue: issue ?? null, attempt: attempt ?? null, path: targetPath, action, reason, files, bytes };
    if (write && !dryRun && typeof root === "string" && path.isAbsolute(root) && safeLstat(root)?.isDirectory()) {
      try { fs.appendFileSync(path.join(root, "cleanup.jsonl"), `${JSON.stringify(row)}\n`, { mode: 0o600 }); } catch {}
    }
    return { ...row, trim };
  };
  try {
    if (typeof root !== "string" || !path.isAbsolute(root) || !KEY_RE.test(issue ?? "") || !Number.isSafeInteger(attempt) || attempt < 1) return record({ action: "keep", reason: "invalid arguments" });
    const files = retireFiles(root, issue, attempt), receipt = readPlainJson(files.receipt).data;
    if (!receipt || receipt.issue !== issue || receipt.attempt !== attempt) return record({ action: "keep", reason: "missing or mismatched retired.json" });
    const entry = readPlainJson(path.join(files.archive, "entry.json")).data;
    if (!entry || entry.issue !== issue || entry.attempt !== attempt) return record({ action: "keep", reason: "missing or mismatched retired/entry.json" });

    let tempRow = null;
    if (entry.tempDir !== undefined && entry.tempDir !== null) {
      tempRow = record(removeTempDir({ root, issue, attempt, entry, busy, dryRun }));
    }

    if (receipt.mode !== "closeout") {
      return tempRow ?? record({ action: "keep", reason: `mode is ${receipt.mode ?? "missing"}, not closeout` }, false);
    }
    const withTemp = wtRow => (tempRow ? { ...wtRow, temp: tempRow } : wtRow);
    if (!receipt.deployRun?.merge) return withTemp(record({ action: "keep", reason: "receipt has no deployRun.merge" }));
    const mergedHead = receipt.deployRun.head;
    if (typeof mergedHead !== "string" || !HEX40_RE.test(mergedHead)) return withTemp(record({ action: "keep", reason: "invalid deployRun.head" }));
    const worktree = entry.worktree;
    if (typeof worktree !== "string" || !path.isAbsolute(worktree)) return withTemp(record({ action: "keep", reason: "entry has no absolute worktree" }));
    const workers = checkWorkersAbsent(root, issue);
    if (!workers.ok) return withTemp(record({ path: worktree, action: "keep", reason: workers.reason }));

    const trash = `${worktree}${TRASH_SUFFIX}`, trimDir = `${worktree}${TRIM_SUFFIX}`;
    const probe = safeLstat(worktree) ? worktree : (safeLstat(trash) ? trash : (safeLstat(trimDir) ? trimDir : null));
    if (!probe) return withTemp(record({ path: worktree, action: "keep", reason: "worktree absent" }));
    if (!isCanonicalDir(probe)) return withTemp(record({ path: probe, action: "keep", reason: "not a real canonical directory" }));
    const wtList = listWorktrees(probe === trimDir ? path.dirname(path.dirname(trimDir)) : probe), mainWorktree = wtList ? safeRealpath(wtList[0].path) : null;
    if (!mainWorktree) return withTemp(record({ path: probe, action: "keep", reason: "git worktree list failed" }));
    if (worktree !== path.join(mainWorktree, ".worktrees", issue)) return withTemp(record({ path: worktree, action: "keep", reason: "worktree path is not <main>/.worktrees/<ISSUE>" }));
    return withTemp(record(await removeWorktree({ root, issue, worktree, mergedHead, busy, dryRun })));
  } catch (error) { return record({ action: "keep", reason: `error: ${oneLine(error)}` }); }
}

// Cleans the named attempt, if any, and then sweeps what earlier runs left behind.
export function spawnWorktreeCleanup({ root, issue, attempt, env = process.env, spawnFn = spawn, scriptPath = SWEEP_PATH } = {}) {
  if (env?.MONO_HOUSEKEEP_BACKGROUND === "0") return { spawned: false, reason: "disabled" };
  try {
    const named = issue !== undefined || attempt !== undefined;
    if (typeof root !== "string" || !path.isAbsolute(root) || (named && (!KEY_RE.test(issue ?? "") || !Number.isSafeInteger(attempt) || attempt < 1))) return { spawned: false, reason: "invalid-args" };
    const logFile = path.join(root, "cleanup.log"), logFd = fs.openSync(logFile, "a", 0o600);
    try {
      const child = spawnFn(process.execPath, [scriptPath, "--root", root, ...(named ? ["--issue", issue, "--attempt", String(attempt)] : [])], { detached: true, stdio: ["ignore", logFd, logFd], env });
      if (child && typeof child.on === "function") child.on("error", () => {});
      try { child?.unref?.(); } catch {}
      return { spawned: true, pid: child?.pid ?? null, logFile };
    } finally { try { fs.closeSync(logFd); } catch {} }
  } catch (error) { return { spawned: false, reason: error?.code || oneLine(error) }; }
}

if (isMain(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    if (argv.includes("--help")) console.log("Usage: cleanup.mjs --root DIR --issue KEY --attempt N [--dry-run]");
    else {
      const args = { root: null, issue: null, attempt: null, dryRun: false };
      for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === "--dry-run") args.dryRun = true;
        else if (["--root", "--issue", "--attempt"].includes(argv[i]) && i + 1 < argv.length) args[argv[i].slice(2)] = argv[++i];
        else throw new Error(`invalid argument ${argv[i]}`);
      }
      const attempt = Number(args.attempt);
      if (!path.isAbsolute(args.root ?? "") || !KEY_RE.test(args.issue ?? "") || !Number.isSafeInteger(attempt) || attempt < 1) throw new Error("absolute --root, --issue KEY and positive --attempt N required");
      if (!args.dryRun) { try { os.setPriority(0, 19); } catch {} }
      console.log(JSON.stringify(await cleanAttempt(args.root, args.issue, attempt, { dryRun: args.dryRun })));
    }
  } catch (error) { console.error(`cleanup: ${oneLine(error)}`); process.exitCode = 1; }
}

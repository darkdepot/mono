#!/usr/bin/env node
// Non-blocking housekeeping for Mono local runtime state (~/.mono-agent-workflow).
// Conservative rules:
// - Never touches releases/, control.json.pre-update-*, private/, models/, research/,
//   backups/, archive/, small evidence (json/md/reports/ledgers), or kept media.
// - Universal liveness & age floor across EVERY directory category (including verify-wt):
//   skip if ANY file/dir inside (full depth) was modified in the last 7 days, if any running
//   process has its cwd inside it (one `lsof -a -d cwd -Fn` scan per run), if any live PID/argv
//   or active workers.json/current.json state references it, or if any git repo at any depth
//   (skipping node_modules/.git) has uncommitted changes.
// - Matches retired/closed attempts by BOTH issue and attempt number (retiring a1 never covers a2).
// - Removes verify-wt worktrees only when HEAD is an ancestor of origin/main, status (--ignored)
//   has nothing outside node_modules/build dirs, and full-depth age >= 7d, via `git worktree remove`
//   only (never `git worktree prune`).
// - Uses one non-blocking lock (housekeep.lock with pid + process start time + 6h max age),
//   cleans leftover .trash.noindex/<old-run> dirs on startup under the lock, re-checks state and
//   symlink-free resolved parent under realpath(stateRoot) right before each target, and atomically
//   renames into .trash.noindex/<run-id>/ before deleting the trash.
// - Drops .metadata_never_index in Mono's state root, unlinks only the monotest auth.json
//   symlink (never its target), and reports paths only of plain files with token/PEM patterns.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  NOINDEX_MARKER,
  atomicJson,
  ensureNoIndexMarker,
  isMain,
  processStart,
  processStartEpoch,
  processTable,
  readJson,
} from "./runtime.mjs";
import { readSystemArgv } from "./verify-pack-state.mjs";
import { awakeWindow } from "./qa-sleep.mjs";

export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_MIN_AGE_MS = SEVEN_DAYS_MS;
export const DEFAULT_LOCK_MAX_AGE_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_WATCHER_HOUSEKEEP_AWAKE_MS = 24 * 60 * 60 * 1000;

const SELF_PATH = fileURLToPath(import.meta.url);
const ISSUE_KEY_RE = /\b([A-Z][A-Z0-9]{0,11}-\d+)\b/g;
const COMPACT_KEY_RE = /(?:^|[-_./])([a-zA-Z]{1,6})(\d{2,6})(?=$|[-_./])/g;
const ISSUE_ATTEMPT_RE = /(?:^|[^A-Za-z0-9])([A-Z][A-Z0-9]{0,11}-\d+)[-_./]?(?:a|attempt[-_]?)(\d+)(?=$|[^0-9])/gi;
const CODEX_HOME_NAME_RE = /^codex(?:[-_].*)?home(?:[-_.].*)?$/i;
const QA_COPY_NAME_RE = /^(?:qcopy|copy)(?:[-_.\d].*)?$/i;
const LEDGER_RETIRED_RE = /^- \S+ RETIRED (\{.+\})$/u;
const TRASH_DIR_NAME = ".trash.noindex";
const LOCK_FILE_NAME = "housekeep.lock";

// Directories Mono must never clean or scan for removal.
export const PROTECTED_TOP_DIRS = new Set([
  "private",
  "models",
  "research",
  "backups",
  "archive",
  "design",
  "settings",
  "sim-seats",
  "host-slots",
  "workbench-cache",
  "decisions",
  "releases",
  "linear-sync",
  TRASH_DIR_NAME,
]);

const REGENERABLE_BUILD_DIRS = new Set([
  "node_modules",
  ".next",
  ".next-stand",
  ".build",
  ".turbo",
  "DerivedData",
  "spm-cache",
  "meetkit-build",
  ".gradle",
  ".dart_tool",
  ".expo",
  "Pods",
  ".parcel-cache",
  ".webpack",
  "__pycache__",
  ".pytest_cache",
]);

const VERIFY_WT_ALLOWED_IGNORED_DIRS = new Set([
  ...REGENERABLE_BUILD_DIRS,
  "dist",
  "build",
  ".cache",
  "coverage",
  ".swiftpm",
]);

const QA_EVIDENCE_MARKERS = new Set([
  "gate.json",
  "mono-qa-certificate.txt",
  "task-report.json",
  "project-report.json",
  "task-expected.json",
  "project-expected.json",
  "task-launch.json",
  "project-launch.json",
  "task-publication.json",
  "project-publication.json",
  "report.md",
  "expected.md",
]);

const CODEX_HOME_STRUCTURAL_MARKERS = [
  "plugins",
  "models_cache.json",
  "installation_id",
  "state_5.sqlite",
  ".sandbox_migration",
];

const VIDEO_EXTS = new Set([".mp4", ".webm", ".mov", ".m4v", ".mkv", ".avi"]);
const SCREENSHOT_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".heic"]);
const HOSTCHECK_DIR_PREFIX = "hostcheck";
const HOSTCHECK_ROOT_FILE_EXTS = new Set([".log", ".sh", ".txt"]);
const TEXT_SECRET_EXTS = new Set([
  ".json", ".jsonl", ".md", ".txt", ".log", ".sh", ".toml", ".yaml", ".yml", ".env", ".pem", ".key", ".conf", ".cfg",
]);

// Strict secret detectors: only test presence, never capture or print matched text.
const SECRET_PATTERNS = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/,
  /\bsk-(?:proj-|svcacct-|live-)[A-Za-z0-9_-]{20,}\b/,
  /\blin_api_[A-Za-z0-9]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

const SECRET_MARKERS = [
  Buffer.from("PRIVATE KEY-----"),
  Buffer.from("ghp_"),
  Buffer.from("gho_"),
  Buffer.from("ghu_"),
  Buffer.from("ghs_"),
  Buffer.from("ghr_"),
  Buffer.from("github_pat_"),
  Buffer.from("sk-ant-"),
  Buffer.from("sk-proj-"),
  Buffer.from("sk-svcacct-"),
  Buffer.from("sk-live-"),
  Buffer.from("lin_api_"),
  Buffer.from("xox"),
  Buffer.from("AKIA"),
];

const GIT_SAFE = ["--no-replace-objects", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
const MAX_SECRET_SCAN_BYTES = 64 * 1024 * 1024;
const SECRET_CHUNK_BYTES = 256 * 1024;
const SECRET_OVERLAP_BYTES = 256;

function safeLstat(target) {
  try { return fs.lstatSync(target, { throwIfNoEntry: false }) ?? null; }
  catch { return null; }
}

function safeReaddir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return []; }
}

function safeReadJson(file) {
  const st = safeLstat(file);
  if (!st?.isFile() || st.isSymbolicLink()) return null;
  try { return readJson(file); }
  catch { return null; }
}

function safeRealpath(target) {
  try { return fs.realpathSync(target); }
  catch { return path.resolve(target); }
}

function normalizePathVariants(target) {
  const variants = new Set();
  for (const raw of [path.resolve(target), safeRealpath(target)]) {
    variants.add(raw);
    if (process.platform === "darwin") {
      if (raw.startsWith("/System/Volumes/Data/")) variants.add(raw.slice("/System/Volumes/Data".length));
      else if (raw.startsWith("/")) variants.add("/System/Volumes/Data" + raw);
    }
  }
  return [...variants];
}

// Verifies component-by-component from realpath(rootDir) down to parent (and leaf) that:
// - no path component is a symlink (unless allowTargetSymlink for the leaf),
// - realpath(parent) stays strictly inside realpath(rootDir),
// - returns the resolved safePath built from realParent + baseName.
export function verifySafeTargetPath(rootDir, targetPath, { allowTargetSymlink = false } = {}) {
  try {
    const rootStat = safeLstat(rootDir);
    if (!rootStat?.isDirectory()) return { ok: false, reason: "invalid-root" };
    const realRoot = fs.realpathSync(rootDir);
    const resolvedRoot = path.resolve(rootDir);
    const resolvedTarget = path.resolve(targetPath);

    let rel;
    if (resolvedTarget.startsWith(realRoot + path.sep)) {
      rel = path.relative(realRoot, resolvedTarget);
    } else if (resolvedTarget.startsWith(resolvedRoot + path.sep)) {
      rel = path.relative(resolvedRoot, resolvedTarget);
    } else {
      return { ok: false, reason: "outside-root" };
    }
    if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
      return { ok: false, reason: "outside-root" };
    }

    const parts = rel.split(path.sep);
    let cur = realRoot;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const part = parts[i];
      if (!part || part === "." || part === "..") return { ok: false, reason: "bad-segment" };
      cur = path.join(cur, part);
      const st = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, reason: "symlink-or-non-dir-ancestor" };
      }
    }

    const realParent = fs.realpathSync(cur);
    if (realParent !== cur || (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep))) {
      return { ok: false, reason: "parent-escaped-root" };
    }

    const baseName = parts[parts.length - 1];
    if (!baseName || baseName === "." || baseName === "..") return { ok: false, reason: "bad-leaf" };
    const safePath = path.join(realParent, baseName);
    const leafStat = fs.lstatSync(safePath, { throwIfNoEntry: false });
    if (!leafStat) return { ok: false, reason: "missing" };
    if (allowTargetSymlink) {
      if (!leafStat.isSymbolicLink()) return { ok: false, reason: "expected-symlink" };
    } else if (leafStat.isSymbolicLink()) {
      return { ok: false, reason: "unexpected-symlink" };
    }

    return { ok: true, realRoot, realParent, baseName, safePath, leafStat };
  } catch (error) {
    return { ok: false, reason: error.code || error.message };
  }
}

export function resolveStateRootFromOrchestrator(orchestratorRoot) {
  if (typeof orchestratorRoot !== "string" || !orchestratorRoot) return { stateRoot: null, product: null };
  const resolved = path.resolve(orchestratorRoot);
  const parent = path.dirname(resolved);
  if (path.basename(parent) === "orchestrator") {
    return { stateRoot: path.dirname(parent), product: path.basename(resolved) };
  }
  return { stateRoot: null, product: null };
}

function attemptKey(issue, attempt) {
  if (typeof issue !== "string" || !issue.trim()) return null;
  if (!Number.isSafeInteger(attempt) || attempt <= 0) return null;
  return `${issue.trim().toUpperCase()}#a${attempt}`;
}

export function extractIssueAttempts(text) {
  const attempts = new Set();
  if (typeof text !== "string" || !text) return attempts;
  for (const match of text.matchAll(ISSUE_ATTEMPT_RE)) {
    const issue = match[1].toUpperCase();
    const attempt = Number.parseInt(match[2], 10);
    const key = attemptKey(issue, attempt);
    if (key) attempts.add(key);
    if (issue.startsWith("P-")) {
      const rest = issue.slice(2);
      if (/^[A-Z][A-Z0-9]*-\d+$/.test(rest)) {
        const stripped = attemptKey(rest, attempt);
        if (stripped) attempts.add(stripped);
      }
    }
  }
  return attempts;
}

function extractIssueKeys(text) {
  const keys = new Set();
  if (typeof text !== "string" || !text) return keys;
  const upper = text.toUpperCase();
  for (const match of upper.matchAll(ISSUE_KEY_RE)) {
    const key = match[1];
    keys.add(key);
    if (key.startsWith("P-")) {
      const rest = key.slice(2);
      if (/^[A-Z][A-Z0-9]*-\d+$/.test(rest)) keys.add(rest);
    }
  }
  for (const match of text.matchAll(COMPACT_KEY_RE)) {
    const prefix = match[1].toUpperCase();
    const num = match[2];
    if (prefix === "PR" || prefix === "MAIN" || prefix === "HCT" || prefix === "RUN" || prefix === "PASS" || prefix === "COPY") continue;
    keys.add(`${prefix}-${num}`);
  }
  return keys;
}

function matchesIssueFilter(name, issueFilter) {
  if (!issueFilter) return true;
  const target = issueFilter.toUpperCase();
  if (name.toUpperCase().includes(target)) return true;
  return extractIssueKeys(name).has(target);
}

function classifyMediaFile(name) {
  const lower = name.toLowerCase();
  const ext = path.extname(lower);
  if (VIDEO_EXTS.has(ext)) return "video";
  if (lower === "trace.zip" || (ext === ".zip" && lower.includes("trace"))) return "trace";
  if (SCREENSHOT_EXTS.has(ext)) return "screenshot";
  return null;
}

function emptyMediaSummary() {
  return {
    files: 0,
    bytes: 0,
    physicalBytes: 0,
    byKind: {
      video: { files: 0, bytes: 0, physicalBytes: 0 },
      trace: { files: 0, bytes: 0, physicalBytes: 0 },
      screenshot: { files: 0, bytes: 0, physicalBytes: 0 },
    },
  };
}

function addMediaFile(summary, kind, bytes, physicalBytes) {
  summary.files += 1;
  summary.bytes += bytes;
  summary.physicalBytes += physicalBytes;
  const bucket = summary.byKind[kind];
  bucket.files += 1;
  bucket.bytes += bytes;
  bucket.physicalBytes += physicalBytes;
}

// Universal full-depth age & size walk (zero depth cap):
// - Returns { olderThan: false } immediately on the first entry (dirPath itself or ANY
//   descendant file/dir/symlink at ANY depth) modified within minAgeMs of nowMs, or if
//   any readdir/lstat fails (fail closed).
// - When measureSizes is true, simultaneously measures { files, dirs, bytes, physicalBytes }
//   so dry-run never walks the tree twice.
function inspectTreeAgeAndSize(dirPath, { nowMs, minAgeMs, measureSizes = false }) {
  const rootStat = safeLstat(dirPath);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { olderThan: false, files: 0, dirs: 0, bytes: 0, physicalBytes: 0 };
  }
  if (nowMs - rootStat.mtimeMs < minAgeMs) {
    return { olderThan: false, files: 0, dirs: 0, bytes: 0, physicalBytes: 0 };
  }
  let files = 0;
  let dirs = 1;
  let bytes = 0;
  let physicalBytes = 0;
  const seenMultiLinkInodes = measureSizes ? new Set() : null;
  const stack = [dirPath];

  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return { olderThan: false, files: 0, dirs: 0, bytes: 0, physicalBytes: 0 };
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const st = safeLstat(full);
      if (!st) {
        return { olderThan: false, files: 0, dirs: 0, bytes: 0, physicalBytes: 0 };
      }
      if (nowMs - st.mtimeMs < minAgeMs) {
        return { olderThan: false, files: 0, dirs: 0, bytes: 0, physicalBytes: 0 };
      }
      if (st.isSymbolicLink()) {
        files += 1;
        continue;
      }
      if (st.isDirectory()) {
        dirs += 1;
        stack.push(full);
        continue;
      }
      files += 1;
      if (measureSizes) {
        if (st.nlink > 1) {
          const key = `${st.dev}:${st.ino}`;
          if (seenMultiLinkInodes.has(key)) continue;
          seenMultiLinkInodes.add(key);
        }
        bytes += st.size || 0;
        physicalBytes += Number.isFinite(st.blocks) ? st.blocks * 512 : (st.size || 0);
      }
    }
  }
  return { olderThan: true, files, dirs, bytes, physicalBytes };
}

function defaultGitExec(cwd, args) {
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const cmdArgs = cwd ? [...GIT_SAFE, "-C", cwd, ...args] : [...GIT_SAFE, ...args];
  return spawnSync("git", cmdArgs, {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

function readGitDirCommonDir(dir, gitExec) {
  const res = gitExec(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (res?.status !== 0 || !res.stdout) return null;
  const out = res.stdout.trim();
  return out ? path.resolve(dir, out) : null;
}

// Searches for git repos at ANY depth (no depth cap; stops descending only into node_modules and .git).
// Fails closed if any directory cannot be read or any `git status` fails or reports changes.
function hasUncommittedGitChanges(dirPath, gitExec) {
  const gitDirs = [];
  const stack = [dirPath];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (safeLstat(path.join(dir, ".git"))) {
      gitDirs.push(dir);
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      stack.push(path.join(dir, entry.name));
    }
  }
  for (const repoDir of gitDirs) {
    const status = gitExec(repoDir, ["status", "--porcelain", "--untracked-files=normal"]);
    if (status?.status !== 0) return true;
    if ((status.stdout ?? "").trim().length > 0) return true;
  }
  return false;
}

function isVerifyWorktreeRemovable(wtDir, gitExec) {
  const dotGit = safeLstat(path.join(wtDir, ".git"));
  if (!dotGit?.isFile() || dotGit.isSymbolicLink()) return { ok: false, reason: "not a linked git worktree" };

  // Require origin/main to exist and HEAD to be a strict ancestor of origin/main.
  const hasOriginMain = gitExec(wtDir, ["rev-parse", "--verify", "--quiet", "origin/main^{commit}"]);
  if (hasOriginMain?.status !== 0) return { ok: false, reason: "origin/main unavailable" };

  const anc = gitExec(wtDir, ["merge-base", "--is-ancestor", "HEAD", "origin/main"]);
  if (anc?.status !== 0) return { ok: false, reason: "HEAD is not an ancestor of origin/main" };

  // Check status including ignored files: allow ONLY ignored regenerable node_modules/build dirs.
  const status = gitExec(wtDir, ["status", "--porcelain", "--ignored=matching", "--untracked-files=all", "-z"]);
  if (status?.status !== 0) return { ok: false, reason: "unreadable git status" };

  const tokens = (status.stdout ?? "").split("\0").filter(Boolean);
  for (const token of tokens) {
    if (!token.startsWith("!! ")) {
      return { ok: false, reason: "uncommitted or untracked files present" };
    }
    const rel = token.slice(3).replace(/\/+$/, "");
    const parts = rel.split("/").filter(Boolean);
    const allowed = parts.length > 0 && parts.some(part => VERIFY_WT_ALLOWED_IGNORED_DIRS.has(part));
    if (!allowed) {
      return { ok: false, reason: "non-build ignored file present" };
    }
  }

  const commonDir = readGitDirCommonDir(wtDir, gitExec);
  if (!commonDir || !safeLstat(commonDir)?.isDirectory()) {
    return { ok: false, reason: "git common dir unavailable" };
  }
  return { ok: true, commonDir };
}

// Parses stdout of `lsof -a -d cwd -Fn` into unique cwd paths of processes other than selfPid.
export function parseLsofCwdOutput(stdout, selfPid = process.pid) {
  const cwds = new Set();
  if (typeof stdout !== "string" || !stdout) return [];
  let currentPid = null;
  let inCwd = true;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    const tag = line[0];
    if (tag === "p") {
      const pid = Number.parseInt(line.slice(1), 10);
      currentPid = Number.isSafeInteger(pid) ? pid : null;
      inCwd = true;
    } else if (tag === "f") {
      inCwd = line === "fcwd";
    } else if (tag === "n") {
      if (inCwd && currentPid !== selfPid) {
        const dir = line.slice(1);
        if (dir.startsWith("/")) cwds.add(dir);
      }
    }
  }
  return [...cwds];
}

// One `lsof -a -d cwd -Fn` call per run, parsed once (with /proc fallback on Linux if lsof is absent).
function readSystemProcessCwds() {
  const runLsof = cmd => spawnSync(cmd, ["-w", "-a", "-d", "cwd", "-Fn"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
    maxBuffer: 32 * 1024 * 1024,
  });

  let res = runLsof("lsof");
  if (res.error?.code === "ENOENT" && process.platform === "darwin") {
    res = runLsof("/usr/sbin/lsof");
  }
  if (!res.error && (res.status === 0 || (res.stdout ?? "").includes("\nn/"))) {
    return { available: true, cwds: parseLsofCwdOutput(res.stdout, process.pid) };
  }
  if (res.error?.code === "ENOENT" && process.platform === "linux") {
    try {
      const cwds = new Set();
      for (const entry of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number.parseInt(entry, 10);
        if (pid === process.pid) continue;
        try {
          const link = fs.readlinkSync(`/proc/${entry}/cwd`);
          if (link.startsWith("/")) cwds.add(link);
        } catch {}
      }
      return { available: true, cwds: [...cwds] };
    } catch (error) {
      return { available: false, cwds: [], error: error.message };
    }
  }
  return {
    available: false,
    cwds: [],
    error: res.error?.message || (res.stderr || `lsof exited ${res.status}`).trim(),
  };
}

function readProcessCwdsSnapshot(readProcessCwds) {
  if (readProcessCwds) {
    try {
      const raw = readProcessCwds();
      if (raw && typeof raw === "object" && !Array.isArray(raw) && !(raw instanceof Set) && "available" in raw) {
        const list = Array.isArray(raw.cwds) ? raw.cwds : (raw.cwds instanceof Set ? [...raw.cwds] : []);
        return { available: Boolean(raw.available), cwds: list.filter(p => typeof p === "string" && p), error: raw.error };
      }
      const list = raw instanceof Set ? [...raw] : (Array.isArray(raw) ? raw : []);
      return { available: true, cwds: list.filter(p => typeof p === "string" && p) };
    } catch (error) {
      return { available: false, cwds: [], error: error.message };
    }
  }
  return readSystemProcessCwds();
}

function readLiveProcessSnapshot({ readProcesses, readArgv }) {
  try {
    const rawRows = readProcesses ? readProcesses() : processTable({ commands: false, epochs: false });
    const liveRows = (Array.isArray(rawRows) ? rawRows : []).filter(
      row => row && Number.isSafeInteger(row.pid) && row.pid > 0 && row.pid !== process.pid && !String(row.state ?? "").startsWith("Z"),
    );
    const livePids = new Set(liveRows.map(r => r.pid));
    const liveGroups = new Set(liveRows.map(r => r.group).filter(g => Number.isSafeInteger(g) && g > 0));
    const rowCwds = liveRows.map(r => r.cwd).filter(c => typeof c === "string" && c.startsWith("/"));
    let argvMap = new Map();
    try {
      if (readArgv) {
        const res = readArgv(liveRows);
        argvMap = res instanceof Map ? res : new Map(Object.entries(res ?? {}).map(([k, v]) => [Number(k), v]));
      } else if (!readProcesses) {
        argvMap = readSystemArgv(liveRows);
      } else {
        for (const row of liveRows) {
          if (Array.isArray(row.argv)) argvMap.set(row.pid, row.argv);
          else if (typeof row.command === "string" && row.command.trim()) argvMap.set(row.pid, row.command.trim().split(/\s+/));
        }
      }
    } catch {
      for (const row of liveRows) {
        if (Array.isArray(row.argv)) argvMap.set(row.pid, row.argv);
        else if (typeof row.command === "string" && row.command.trim()) argvMap.set(row.pid, row.command.trim().split(/\s+/));
      }
    }
    const argvTokens = [];
    for (const argv of argvMap.values()) {
      if (Array.isArray(argv)) {
        for (const token of argv) {
          if (typeof token === "string" && token.length > 0) argvTokens.push(token);
        }
      }
    }
    return { available: true, livePids, liveGroups, argvTokens, rowCwds };
  } catch (error) {
    return { available: false, livePids: new Set(), liveGroups: new Set(), argvTokens: [], rowCwds: [], error: error.message };
  }
}

function createPathGuard(activePaths, argvTokens, cwd, processCwds = []) {
  const exactActive = new Set();
  for (const p of activePaths) {
    for (const v of normalizePathVariants(p)) exactActive.add(v);
  }
  const cwdVariants = cwd ? normalizePathVariants(cwd) : [];
  const procCwdVariants = new Set();
  for (const p of processCwds) {
    for (const v of normalizePathVariants(p)) procCwdVariants.add(v);
  }

  function matchesArgvPath(variant) {
    const prefix = variant + path.sep;
    for (const token of argvTokens) {
      if (token === variant || token.startsWith(prefix)) return true;
      const idx = token.indexOf(variant);
      if (idx >= 0) {
        const before = idx === 0 ? "" : token[idx - 1];
        const after = idx + variant.length >= token.length ? "" : token[idx + variant.length];
        const beforeOk = !before || before === "=" || before === ":" || before === "'" || before === "\"" || before === " ";
        const afterOk = !after || after === path.sep || after === ":" || after === "'" || after === "\"" || after === " ";
        if (beforeOk && afterOk) return true;
      }
    }
    return false;
  }

  return function isProtected(targetPath, { checkCwd = false } = {}) {
    const variants = normalizePathVariants(targetPath);
    for (const variant of variants) {
      if (exactActive.has(variant)) return true;
      const prefix = variant + path.sep;
      for (const act of exactActive) {
        if (act.startsWith(prefix)) return true;
      }
      if (procCwdVariants.has(variant)) return true;
      for (const pcwd of procCwdVariants) {
        if (pcwd.startsWith(prefix)) return true;
      }
      if (checkCwd) {
        for (const c of cwdVariants) {
          if (c === variant || c.startsWith(prefix)) return true;
        }
      }
      if (matchesArgvPath(variant)) return true;
    }
    return false;
  };
}

function readRetiredLedgerAttempts(orchRoot, retiredAttempts) {
  const ledgerFile = path.join(orchRoot, "ledger.md");
  const st = safeLstat(ledgerFile);
  if (!st?.isFile() || st.isSymbolicLink() || st.size === 0 || st.size > 64 * 1024 * 1024) return;
  try {
    const text = fs.readFileSync(ledgerFile, "utf8");
    for (const line of text.split("\n")) {
      const m = LEDGER_RETIRED_RE.exec(line);
      if (!m) continue;
      try {
        const parsed = JSON.parse(m[1]);
        const key = attemptKey(parsed?.issue, parsed?.attempt);
        if (key) retiredAttempts.add(key);
      } catch {}
    }
  } catch {}
}

function collectActiveState({ stateRoot, orchestratorRoots, proc, nowMs, includeLedger = true }) {
  const activeIssues = new Set();
  const activePaths = new Set();
  const retiredAttempts = new Set();

  if (stateRoot) {
    const current = safeReadJson(path.join(stateRoot, "releases", "current.json"));
    if (current) {
      if (typeof current.packRoot === "string" && current.packRoot) activePaths.add(current.packRoot);
      if (typeof current.previous?.packRoot === "string" && current.previous.packRoot) activePaths.add(current.previous.packRoot);
    }
  }

  for (const orchRoot of orchestratorRoots) {
    // 1. workers.json: every registered issue is active (unretired).
    const workers = safeReadJson(path.join(orchRoot, "workers.json"));
    if (workers && typeof workers === "object" && !Array.isArray(workers)) {
      for (const [key, entry] of Object.entries(workers)) {
        activeIssues.add(key.toUpperCase());
        if (typeof entry?.issue === "string" && entry.issue) activeIssues.add(entry.issue.toUpperCase());
        if (typeof entry?.worktree === "string" && entry.worktree) activePaths.add(entry.worktree);
        if (typeof entry?.pins?.file === "string" && entry.pins.file) activePaths.add(entry.pins.file);
        if (typeof entry?.packRoot === "string" && entry.packRoot) activePaths.add(entry.packRoot);
      }
    }

    // 2. consumed/<KEY>-aN/: retired receipts (by issue + attempt) + live collector/gate/reviewer PIDs.
    const consumedDir = path.join(orchRoot, "consumed");
    for (const entry of safeReaddir(consumedDir)) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const m = /^([A-Z][A-Z0-9]*-\d+)-a(\d+)$/.exec(entry.name);
      if (!m) continue;
      const issueKey = m[1].toUpperCase();
      const attemptNum = Number.parseInt(m[2], 10);
      const attemptDir = path.join(consumedDir, entry.name);
      const retiredPath = path.join(attemptDir, "retired.json");
      if (safeLstat(retiredPath)?.isFile()) {
        const receipt = safeReadJson(retiredPath);
        const key = attemptKey(receipt?.issue ?? issueKey, receipt?.attempt ?? attemptNum);
        if (key) retiredAttempts.add(key);
      }
      const collector = safeReadJson(path.join(attemptDir, "collector.json"));
      if (collector && (proc.livePids.has(collector.pid) || proc.liveGroups.has(collector.processGroup))) {
        activeIssues.add(issueKey);
      }
      for (const cFile of safeReaddir(path.join(attemptDir, "collections"))) {
        if (!cFile.name.endsWith(".json")) continue;
        const started = safeReadJson(path.join(attemptDir, "collections", cFile.name));
        if (!started) continue;
        if (started.gate && (proc.livePids.has(started.gate.pid) || proc.liveGroups.has(started.gate.processGroup))) {
          activeIssues.add(issueKey);
        }
        for (const rev of started.reviewers ?? []) {
          if (proc.livePids.has(rev?.pid) || proc.liveGroups.has(rev?.group)) {
            activeIssues.add(issueKey);
          }
        }
      }
    }

    // 3. ledger.md RETIRED entries (issue + attempt).
    if (includeLedger) {
      readRetiredLedgerAttempts(orchRoot, retiredAttempts);
    }

    // 4. reports/*-collector-a*.lock with live PID/group.
    const reportsDir = path.join(orchRoot, "reports");
    for (const entry of safeReaddir(reportsDir)) {
      const m = /^([A-Z][A-Z0-9]*-\d+)-collector-a\d+\.lock$/.exec(entry.name);
      if (!m) continue;
      const lock = safeReadJson(path.join(reportsDir, entry.name));
      if (lock && (proc.livePids.has(lock.pid) || proc.liveGroups.has(lock.processGroup))) {
        activeIssues.add(m[1].toUpperCase());
      }
    }

    // 5. landing/deploy/*.json: unclosed deploy runs protect, closed deploy runs mark retired (issue + attempt).
    const deployDir = path.join(orchRoot, "landing", "deploy");
    for (const entry of safeReaddir(deployDir)) {
      if (!entry.name.endsWith(".json")) continue;
      const run = safeReadJson(path.join(deployDir, entry.name));
      if (!run) continue;
      if (run.closedAt) {
        const key = attemptKey(run.issue, run.attempt);
        if (key) retiredAttempts.add(key);
      }
      if (!run.closedAt && !(run.supersededBy && !run.merge)) {
        if (typeof run.issue === "string" && run.issue) activeIssues.add(run.issue.toUpperCase());
        if (typeof run.issue === "string" && typeof run.head === "string") {
          activePaths.add(path.join(orchRoot, "qa", run.issue, run.head));
        }
      }
    }

    // 6. waits.json: open waits.
    const waits = safeReadJson(path.join(orchRoot, "waits.json"));
    if (waits && typeof waits === "object") {
      for (const wait of Object.values(waits)) {
        if (wait?.status !== "open") continue;
        for (const field of [wait.issue, wait.target]) {
          for (const key of extractIssueKeys(String(field ?? ""))) activeIssues.add(key);
        }
      }
    }

    // 7. qa/<KEY>/<head>/ open progress, fresh launch without report, or live *.pid.
    const qaDir = path.join(orchRoot, "qa");
    for (const issueEntry of safeReaddir(qaDir)) {
      if (!issueEntry.isDirectory() || issueEntry.isSymbolicLink()) continue;
      const issuePath = path.join(qaDir, issueEntry.name);
      const issueKeys = extractIssueKeys(issueEntry.name);
      for (const headEntry of safeReaddir(issuePath)) {
        if (!headEntry.isDirectory() || headEntry.isSymbolicLink()) continue;
        const headPath = path.join(issuePath, headEntry.name);
        const headItems = safeReaddir(headPath);
        const names = new Set(headItems.map(e => e.name));
        for (const item of headItems) {
          if (!item.isFile()) continue;
          if (item.name.endsWith("-progress.json")) {
            const prog = safeReadJson(path.join(headPath, item.name));
            if (prog && prog.status !== "closed" && !prog.closedAt && !prog.settledAt) {
              activePaths.add(headPath);
              for (const k of issueKeys) activeIssues.add(k);
            }
          } else if (item.name.endsWith("-launch.json")) {
            const scope = item.name.slice(0, -"-launch.json".length);
            if (!names.has(`${scope}-report.json`)) {
              const st = safeLstat(path.join(headPath, item.name));
              if (st && nowMs - st.mtimeMs < 6 * 60 * 60 * 1000) {
                activePaths.add(headPath);
                for (const k of issueKeys) activeIssues.add(k);
              }
            }
          } else if (item.name.endsWith(".pid")) {
            try {
              const pid = Number(fs.readFileSync(path.join(headPath, item.name), "utf8").trim());
              if (Number.isSafeInteger(pid) && proc.livePids.has(pid)) {
                activePaths.add(headPath);
                for (const k of issueKeys) activeIssues.add(k);
              }
            } catch {}
          }
        }
      }
    }
  }

  // 8. evidence/<prod>/*.running host check markers.
  if (stateRoot) {
    const evidenceDir = path.join(stateRoot, "evidence");
    for (const prodEntry of safeReaddir(evidenceDir)) {
      if (!prodEntry.isDirectory() || prodEntry.isSymbolicLink()) continue;
      const prodEvDir = path.join(evidenceDir, prodEntry.name);
      for (const item of safeReaddir(prodEvDir)) {
        if (!item.name.endsWith(".running")) continue;
        const marker = safeReadJson(path.join(prodEvDir, item.name));
        if (!marker) continue;
        if (proc.liveGroups.has(marker.group) || proc.livePids.has(marker.pid)) {
          if (typeof marker.pinsFile === "string") {
            activePaths.add(marker.pinsFile);
            for (const k of extractIssueKeys(marker.pinsFile)) activeIssues.add(k);
          }
        }
      }
    }
  }

  return { activeIssues, activePaths, retiredAttempts };
}

function isAnyKeyActive(keys, activeIssues, rawName = "") {
  for (const key of keys) {
    if (activeIssues.has(key)) return true;
  }
  if (rawName) {
    const upper = rawName.toUpperCase();
    for (const key of activeIssues) {
      if (
        upper === key ||
        upper.startsWith(key + "-") ||
        upper.startsWith(key + "_") ||
        upper.includes("-" + key + "-") ||
        upper.includes("_" + key + "_")
      ) {
        return true;
      }
    }
  }
  return false;
}

function isAttemptRetired(attempts, retiredAttempts) {
  if (!attempts || attempts.size === 0) return false;
  for (const key of attempts) {
    if (!retiredAttempts.has(key)) return false;
  }
  return true;
}

function hasQaEvidenceMarker(entries) {
  for (const entry of entries) {
    if (QA_EVIDENCE_MARKERS.has(entry.name)) return true;
  }
  return false;
}

function isStructuralCodexHome(entries) {
  const names = new Set(entries.map(e => e.name));
  if (!names.has("config.toml")) return false;
  if (hasQaEvidenceMarker(entries)) return false;
  return CODEX_HOME_STRUCTURAL_MARKERS.some(marker => names.has(marker));
}

function isRepoCopyDirectory(dirName, entries, { allowNameOnly = false } = {}) {
  if (hasQaEvidenceMarker(entries)) return false;
  const names = new Set(entries.map(e => e.name));
  if (names.has(".git")) return true;
  if (
    allowNameOnly &&
    QA_COPY_NAME_RE.test(dirName) &&
    (names.has("package.json") || names.has("node_modules") || names.has("AGENTS.md") || names.has("Package.swift"))
  ) {
    return true;
  }
  return false;
}

function isEmptyDirTree(dirPath, isProtected) {
  if (isProtected(dirPath)) return { empty: false, dirs: 0 };
  const stack = [dirPath];
  let dirs = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return { empty: false, dirs: 0 };
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (isProtected(full)) return { empty: false, dirs: 0 };
      if (entry.isSymbolicLink() || !entry.isDirectory()) return { empty: false, dirs: 0 };
      dirs += 1;
      stack.push(full);
    }
  }
  return { empty: true, dirs };
}

function fileContainsSecret(filePath) {
  const st = safeLstat(filePath);
  if (!st || !st.isFile() || st.isSymbolicLink() || st.size === 0) return false;
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const limit = Math.min(st.size, MAX_SECRET_SCAN_BYTES);
    const buf = Buffer.alloc(Math.min(SECRET_CHUNK_BYTES, limit) + SECRET_OVERLAP_BYTES);
    let offset = 0;
    let carryLen = 0;
    while (offset < limit) {
      const toRead = Math.min(SECRET_CHUNK_BYTES, limit - offset);
      const n = fs.readSync(fd, buf, carryLen, toRead, offset);
      if (n <= 0) break;
      const slice = buf.subarray(0, carryLen + n);
      let maybeMatch = false;
      for (const marker of SECRET_MARKERS) {
        if (slice.indexOf(marker) !== -1) { maybeMatch = true; break; }
      }
      if (maybeMatch) {
        const haystack = slice.toString("utf8");
        for (const pattern of SECRET_PATTERNS) {
          if (pattern.test(haystack)) return true;
        }
      }
      carryLen = Math.min(SECRET_OVERLAP_BYTES, slice.length);
      if (carryLen > 0) slice.copy(buf, 0, slice.length - carryLen, slice.length);
      offset += n;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function scanPlainSecretFiles({ stateRoot, orchestratorRoots, productFilter }) {
  const found = new Set();
  const scanDir = (rootDir, { skipDirNames = new Set(), skipDirPrefixes = [] } = {}) => {
    const rootStat = safeLstat(rootDir);
    if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) return;
    const stack = [rootDir];
    while (stack.length > 0) {
      const current = stack.pop();
      for (const entry of safeReaddir(current)) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (
            skipDirNames.has(entry.name) ||
            skipDirPrefixes.some(prefix => entry.name.startsWith(prefix)) ||
            entry.name === ".git" ||
            entry.name === "node_modules" ||
            CODEX_HOME_NAME_RE.test(entry.name)
          ) {
            continue;
          }
          stack.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!TEXT_SECRET_EXTS.has(ext)) continue;
        if (fileContainsSecret(full)) found.add(full);
      }
    }
  };

  for (const orchRoot of orchestratorRoots) {
    for (const sub of ["confirmations", "logs", "reports", "consumed", "dispatch"]) {
      scanDir(path.join(orchRoot, sub), {
        skipDirNames: new Set(["qa", "qa-copies", "qa-copies.noindex", "qa-work", "qa-work.noindex", "builds"]),
        skipDirPrefixes: [HOSTCHECK_DIR_PREFIX],
      });
    }
  }

  if (stateRoot) {
    const evidenceDir = path.join(stateRoot, "evidence");
    for (const prodEntry of safeReaddir(evidenceDir)) {
      if (!prodEntry.isDirectory() || prodEntry.isSymbolicLink()) continue;
      if (productFilter && prodEntry.name !== productFilter) continue;
      scanDir(path.join(evidenceDir, prodEntry.name), {
        skipDirNames: new Set(["qa", "review-sessions", "worktrees"]),
      });
    }
    if (!productFilter) {
      scanDir(path.join(stateRoot, "decisions"));
    }
  }

  return [...found].sort();
}

function isPidLive(pid, readProcesses = null) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (readProcesses) {
    try {
      return readProcesses().some(r => r?.pid === pid && !String(r.state ?? "").startsWith("Z"));
    } catch {
      return false;
    }
  }
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code === "EPERM"; }
}

function readProcessStartIdentity(pid, { readProcesses = null, readProcessStart = null } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { procStart: null, procStartEpoch: null };
  if (readProcessStart) {
    try {
      const raw = readProcessStart(pid);
      if (raw && typeof raw === "object") {
        return {
          procStart: typeof raw.procStart === "string" && raw.procStart.trim() ? raw.procStart.trim() : null,
          procStartEpoch: Number.isFinite(raw.procStartEpoch) ? raw.procStartEpoch : null,
        };
      }
      return { procStart: typeof raw === "string" && raw.trim() ? raw.trim() : null, procStartEpoch: null };
    } catch {
      return { procStart: null, procStartEpoch: null };
    }
  }
  if (readProcesses) {
    try {
      const row = readProcesses().find(r => r?.pid === pid && !String(r.state ?? "").startsWith("Z"));
      return {
        procStart: typeof row?.procStart === "string" && row.procStart.trim() ? row.procStart.trim() : null,
        procStartEpoch: Number.isFinite(row?.procStartEpoch) ? row.procStartEpoch : null,
      };
    } catch {
      return { procStart: null, procStartEpoch: null };
    }
  }
  return {
    procStart: processStart(pid),
    procStartEpoch: processStartEpoch(pid),
  };
}

// Reclaims a lock (returns false) when:
// - lock age >= lockMaxAgeMs (default 6h),
// - PID is dead, or
// - PID was reused (current process start time differs from recorded start time).
function isLockHolderLive(holder, lockStat, {
  nowMs = Date.now(),
  lockMaxAgeMs = DEFAULT_LOCK_MAX_AGE_MS,
  readProcesses = null,
  readProcessStart = null,
} = {}) {
  const startedMs = Number.isFinite(holder?.startedAtMs)
    ? holder.startedAtMs
    : (typeof holder?.startedAt === "string" && Number.isFinite(Date.parse(holder.startedAt))
      ? Date.parse(holder.startedAt)
      : (Number.isFinite(lockStat?.mtimeMs) ? lockStat.mtimeMs : NaN));
  if (Number.isFinite(startedMs) && nowMs - startedMs >= lockMaxAgeMs) {
    return false;
  }
  const holderPid = Number.isSafeInteger(holder?.pid) && holder.pid > 0 ? holder.pid : null;
  if (holderPid === null) return false;
  if (!isPidLive(holderPid, readProcesses)) return false;

  const hasRecordedStart = typeof holder?.procStart === "string" && holder.procStart.trim().length > 0;
  const hasRecordedEpoch = Number.isFinite(holder?.procStartEpoch);
  if (hasRecordedStart || hasRecordedEpoch) {
    const liveId = readProcessStartIdentity(holderPid, { readProcesses, readProcessStart });
    if (hasRecordedStart) {
      if (!liveId.procStart || liveId.procStart !== holder.procStart.trim()) return false;
    }
    if (hasRecordedEpoch) {
      if (!Number.isFinite(liveId.procStartEpoch) || Math.abs(liveId.procStartEpoch - holder.procStartEpoch) > 2000) {
        return false;
      }
    }
  }
  return true;
}

// Single-run non-blocking lock storing pid + process start time; reclaims when start time differs or age >= 6h.
function acquireNonBlockingLock(lockDir, {
  readProcesses = null,
  readProcessStart = null,
  nowMs = Date.now(),
  lockMaxAgeMs = DEFAULT_LOCK_MAX_AGE_MS,
} = {}) {
  const lockFile = path.join(lockDir, LOCK_FILE_NAME);
  const token = `${process.pid}:${crypto.randomUUID()}`;
  const selfStart = readProcessStartIdentity(process.pid, { readProcessStart });
  const payload = JSON.stringify({
    pid: process.pid,
    procStart: selfStart.procStart,
    procStartEpoch: selfStart.procStartEpoch,
    token,
    startedAt: new Date(nowMs).toISOString(),
    startedAtMs: nowMs,
  }) + "\n";

  const tryCreate = () => {
    const fd = fs.openSync(lockFile, "wx", 0o600);
    try {
      fs.writeFileSync(fd, payload, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return {
      acquired: true,
      lockFile,
      release() {
        try {
          const cur = safeReadJson(lockFile);
          if (cur?.token === token) fs.unlinkSync(lockFile);
        } catch {}
      },
    };
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return tryCreate();
    } catch (error) {
      if (error.code !== "EEXIST") return { acquired: false, reason: error.code || error.message };
      const st = safeLstat(lockFile);
      if (st?.isSymbolicLink()) {
        return { acquired: false, reason: "unsafe-lock", lockHolderPid: null };
      }
      const holder = safeReadJson(lockFile);
      const holderPid = Number.isSafeInteger(holder?.pid) ? holder.pid : null;
      if (holder && isLockHolderLive(holder, st, { nowMs, lockMaxAgeMs, readProcesses, readProcessStart })) {
        return { acquired: false, reason: "locked", lockHolderPid: holderPid };
      }
      const staleUnreadable = !holder && Boolean(st && nowMs - st.mtimeMs > 10_000);
      if (attempt === 0 && (holder || staleUnreadable)) {
        try { fs.unlinkSync(lockFile); } catch {}
        continue;
      }
      return { acquired: false, reason: "locked", lockHolderPid: holderPid };
    }
  }
  return { acquired: false, reason: "locked", lockHolderPid: null };
}

// Deletes all leftover `.trash.noindex/<old-run>` entries from previous crashed runs while holding housekeep.lock.
function sweepLeftoverTrash(rootAnchor, errors) {
  let swept = 0;
  try {
    const realRoot = fs.realpathSync(rootAnchor);
    const trashBase = path.join(realRoot, TRASH_DIR_NAME);
    const st = safeLstat(trashBase);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return 0;
    for (const entry of safeReaddir(trashBase)) {
      const child = path.join(trashBase, entry.name);
      try {
        const cst = safeLstat(child);
        if (!cst) continue;
        if (cst.isSymbolicLink()) fs.unlinkSync(child);
        else fs.rmSync(child, { recursive: true, force: true });
        swept += 1;
      } catch (error) {
        errors.push({ path: child, message: `trash cleanup failed: ${error.message}` });
      }
    }
    try {
      if (safeReaddir(trashBase).length === 0) fs.rmdirSync(trashBase);
    } catch {}
  } catch (error) {
    errors.push({ path: rootAnchor, message: `trash sweep failed: ${error.message}` });
  }
  return swept;
}

function emptyResult({ dryRun, stateRoot, productFilter, issueFilter, skippedLocked = false, lockHolderPid = null }) {
  return {
    dryRun,
    skippedLocked,
    lockHolderPid,
    sweptTrashEntries: 0,
    stateRoot,
    productFilter,
    issueFilter,
    spotlightMarker: null,
    totals: { entries: 0, files: 0, dirs: 0, bytes: 0, physicalBytes: 0 },
    byCategory: {},
    items: [],
    media: emptyMediaSummary(),
    secretPlainFiles: [],
    skippedActiveCount: 0,
    warnings: [],
    errors: [],
  };
}

export function housekeep(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const background = Boolean(options.background);
  const retireAttempt = Boolean(options.retireAttempt);
  const measureSizes = options.measureSizes ?? (dryRun || !background);
  const scanSecrets = options.scanSecrets ?? (!background && !retireAttempt && !options.issue);
  const minAgeMs = Number.isFinite(options.minAgeMs) && options.minAgeMs >= 0
    ? options.minAgeMs : DEFAULT_MIN_AGE_MS;
  const lockMaxAgeMs = Number.isFinite(options.lockMaxAgeMs) && options.lockMaxAgeMs > 0
    ? options.lockMaxAgeMs : DEFAULT_LOCK_MAX_AGE_MS;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const gitExec = options.gitExec ?? defaultGitExec;
  const issueFilter = typeof options.issue === "string" && options.issue.trim() ? options.issue.trim().toUpperCase() : null;
  const attemptFilter = Number.isSafeInteger(options.attempt) && options.attempt > 0 ? options.attempt : null;
  const beforeDeleteTarget = typeof options.beforeDeleteTarget === "function" ? options.beforeDeleteTarget : null;
  const onStagedToTrash = typeof options.onStagedToTrash === "function" ? options.onStagedToTrash : null;

  let stateRoot = options.stateRoot ? path.resolve(options.stateRoot) : null;
  let productFilter = typeof options.product === "string" && options.product.trim() ? options.product.trim() : null;
  const explicitOrchestratorRoots = [];

  if (options.orchestratorRoot) {
    const orch = path.resolve(options.orchestratorRoot);
    explicitOrchestratorRoots.push(orch);
    if (!stateRoot) {
      const derived = resolveStateRootFromOrchestrator(orch);
      if (derived.stateRoot) {
        stateRoot = derived.stateRoot;
        productFilter ??= derived.product;
      }
    }
  } else if (!stateRoot) {
    stateRoot = path.resolve(process.env.MONO_WORKFLOW_STATE_ROOT || path.join(os.homedir(), ".mono-agent-workflow"));
  }

  const lockAnchor = stateRoot ?? explicitOrchestratorRoots[0] ?? null;
  let lock = null;
  if (!dryRun && lockAnchor && safeLstat(lockAnchor)?.isDirectory()) {
    lock = acquireNonBlockingLock(lockAnchor, {
      readProcesses: options.readProcesses,
      readProcessStart: options.readProcessStart,
      nowMs,
      lockMaxAgeMs,
    });
    if (!lock.acquired) {
      return emptyResult({
        dryRun,
        stateRoot,
        productFilter,
        issueFilter,
        skippedLocked: true,
        lockHolderPid: lock.lockHolderPid ?? null,
      });
    }
  }

  try {
    const warnings = [];
    const errors = [];
    const candidates = [];
    const skippedActive = [];
    const media = emptyMediaSummary();

    // Clean any leftover `.trash.noindex/<old-run>` directories from previous crashed runs while holding the lock.
    const sweptTrashEntries = (!dryRun && lockAnchor && safeLstat(lockAnchor)?.isDirectory())
      ? sweepLeftoverTrash(lockAnchor, errors)
      : 0;

    // Discover all orchestrator roots for active protection.
    const discoverOrchestratorRoots = () => {
      const roots = [];
      const seen = new Set();
      const add = dir => {
        const resolved = path.resolve(dir);
        if (seen.has(resolved)) return;
        const st = safeLstat(resolved);
        if (!st?.isDirectory() || st.isSymbolicLink()) return;
        seen.add(resolved);
        roots.push(resolved);
      };
      for (const dir of explicitOrchestratorRoots) add(dir);
      if (stateRoot) {
        const orchBase = path.join(stateRoot, "orchestrator");
        for (const entry of safeReaddir(orchBase)) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          if (PROTECTED_TOP_DIRS.has(entry.name)) continue;
          add(path.join(orchBase, entry.name));
        }
      }
      return roots;
    };
    const allOrchestratorRoots = discoverOrchestratorRoots();

    const targetOrchestratorRoots = productFilter && stateRoot
      ? allOrchestratorRoots.filter(dir => path.basename(dir) === productFilter || explicitOrchestratorRoots.includes(dir))
      : allOrchestratorRoots;

    // One process-table read + ONE `lsof -a -d cwd -Fn` scan per run (parsed once).
    const proc = readLiveProcessSnapshot({ readProcesses: options.readProcesses, readArgv: options.readArgv });
    if (!proc.available) {
      warnings.push(`process table unavailable (${proc.error ?? "unknown"}); skipping PID-sensitive removals`);
    }
    const cwdSnap = readProcessCwdsSnapshot(options.readProcessCwds);
    if (!cwdSnap.available) {
      warnings.push(`process cwd scan unavailable (${cwdSnap.error ?? "unknown"}); skipping cwd-sensitive removals`);
    }
    const livenessAvailable = proc.available && cwdSnap.available;
    const runProcessCwds = [...new Set([...cwdSnap.cwds, ...proc.rowCwds])];

    const active = collectActiveState({
      stateRoot,
      orchestratorRoots: allOrchestratorRoots,
      proc,
      nowMs,
      includeLedger: !retireAttempt,
    });
    const isProtected = createPathGuard(active.activePaths, proc.argvTokens, cwd, runProcessCwds);

    // Spotlight marker status (never written during --dry-run).
    let spotlightMarker = null;
    if (stateRoot && safeLstat(stateRoot)?.isDirectory()) {
      const markerPath = path.join(stateRoot, NOINDEX_MARKER);
      const exists = Boolean(safeLstat(markerPath)?.isFile());
      if (exists) {
        spotlightMarker = { path: markerPath, exists: true, action: "present" };
      } else if (dryRun) {
        spotlightMarker = { path: markerPath, exists: false, action: "would-create" };
      } else {
        const created = ensureNoIndexMarker(stateRoot);
        spotlightMarker = { path: markerPath, exists: created, action: created ? "created" : "failed" };
      }
    }

    const recordCandidate = ({
      category,
      targetPath,
      kind,
      rootAnchor,
      reason,
      issueKeys = null,
      rawName = "",
      commonDir = null,
      presetCounts = null,
    }) => {
      const verified = verifySafeTargetPath(rootAnchor, targetPath, { allowTargetSymlink: kind === "symlink" });
      if (!verified.ok) {
        warnings.push(`skipped unsafe candidate (${verified.reason}): ${targetPath}`);
        return;
      }

      let files = 0;
      let dirs = 0;
      let bytes = 0;
      let physicalBytes = 0;
      if (presetCounts) {
        ({ files, dirs, bytes, physicalBytes } = presetCounts);
      } else if (kind === "symlink") {
        files = 1;
      } else if (kind === "file") {
        files = 1;
        bytes = verified.leafStat.size || 0;
        physicalBytes = Number.isFinite(verified.leafStat.blocks) ? verified.leafStat.blocks * 512 : bytes;
      } else if (kind === "dir") {
        const tree = inspectTreeAgeAndSize(verified.safePath, { nowMs, minAgeMs, measureSizes });
        if (!tree.olderThan) {
          skippedActive.push({ path: verified.safePath, reason: "modified within 7 days" });
          return;
        }
        ({ files, dirs, bytes, physicalBytes } = tree);
      }
      candidates.push({
        category,
        path: verified.safePath,
        rootAnchor,
        kind,
        files,
        dirs,
        bytes,
        physicalBytes,
        reason,
        issueKeys: issueKeys ? [...issueKeys] : [...extractIssueKeys(rawName || path.basename(verified.safePath))],
        rawName: rawName || path.basename(verified.safePath),
        commonDir,
      });
    };

    // Universal evaluation helper for directory targets (other than verify-wt and empty-probes):
    // Checks active state/cwd, full-depth dirty git repos (skipping node_modules/.git),
    // and full-depth 7-day mtime floor (+ size tally in one walk).
    const evaluateDirCandidate = ({
      category,
      targetPath,
      rootAnchor,
      reason,
      issueKeys,
      rawName,
      checkDirtyGit = category !== "codex-home-copies" && category !== "build-caches",
    }) => {
      const rootStat = safeLstat(targetPath);
      if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
      if (nowMs - rootStat.mtimeMs < minAgeMs) {
        skippedActive.push({ path: targetPath, reason: "modified within 7 days" });
        return false;
      }
      if (checkDirtyGit && hasUncommittedGitChanges(targetPath, gitExec)) {
        skippedActive.push({ path: targetPath, reason: "git repo has uncommitted changes" });
        return false;
      }
      const tree = inspectTreeAgeAndSize(targetPath, { nowMs, minAgeMs, measureSizes });
      if (!tree.olderThan) {
        skippedActive.push({ path: targetPath, reason: "nested file modified within 7 days" });
        return false;
      }
      recordCandidate({
        category,
        targetPath,
        kind: "dir",
        rootAnchor,
        reason,
        issueKeys,
        rawName,
        presetCounts: tree,
      });
      return true;
    };

    // Helper: dedicated qa-copies* or qa-work* container directory.
    // Universal 7-day full-depth mtime + cwd + full-depth dirty-git checks; retired matched by (issue, attempt).
    const scanCopyContainer = (containerDir, rootAnchor, { exactAttemptKey = null } = {}) => {
      const st = safeLstat(containerDir);
      if (!st?.isDirectory() || st.isSymbolicLink() || !livenessAvailable) return;
      for (const entry of safeReaddir(containerDir)) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        if (!matchesIssueFilter(entry.name, issueFilter)) continue;
        const attempts = extractIssueAttempts(entry.name);
        if (exactAttemptKey && !attempts.has(exactAttemptKey)) continue;
        const full = path.join(containerDir, entry.name);
        const keys = extractIssueKeys(entry.name);
        if (isAnyKeyActive(keys, active.activeIssues, entry.name) || isProtected(full, { checkCwd: true })) {
          skippedActive.push({ path: full, reason: "active issue, live process, or process cwd" });
          continue;
        }
        const retired = isAttemptRetired(attempts, active.retiredAttempts) ||
          Boolean(exactAttemptKey && attempts.has(exactAttemptKey));
        evaluateDirCandidate({
          category: "qa-copies",
          targetPath: full,
          rootAnchor,
          reason: retired ? "retired attempt QA copy (>7d)" : "stale unreferenced QA copy (>7d)",
          issueKeys: keys,
          rawName: entry.name,
        });
      }
    };

    // Helper: scan a qa/ directory (orchestrator/<prod>/qa or evidence/<prod>/qa):
    // keeps small evidence & media; removes ONLY regenerable copies/codex-home/builds obeying the universal 7-day rule.
    const scanQaRoot = (qaRoot, rootAnchor) => {
      const qaStat = safeLstat(qaRoot);
      if (!qaStat?.isDirectory() || qaStat.isSymbolicLink()) return;

      for (const itemEntry of safeReaddir(qaRoot)) {
        if (itemEntry.isSymbolicLink() || !itemEntry.isDirectory()) continue;
        const itemPath = path.join(qaRoot, itemEntry.name);
        const itemKeys = extractIssueKeys(itemEntry.name);
        const itemActive = isAnyKeyActive(itemKeys, active.activeIssues, itemEntry.name) || isProtected(itemPath, { checkCwd: true });
        const filterMatches = matchesIssueFilter(itemEntry.name, issueFilter);

        const stack = [{ dir: itemPath, depth: 1, canRemove: !itemActive && filterMatches && livenessAvailable }];
        while (stack.length > 0) {
          const { dir, depth, canRemove } = stack.pop();
          const entries = safeReaddir(dir);
          for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              const subProtected = !canRemove || isProtected(full, { checkCwd: true });
              if (!subProtected) {
                if (CODEX_HOME_NAME_RE.test(entry.name)) {
                  evaluateDirCandidate({
                    category: "codex-home-copies",
                    targetPath: full,
                    rootAnchor,
                    reason: "codex-home copy (>7d) inside QA dir",
                    issueKeys: itemKeys,
                    rawName: itemEntry.name,
                  });
                  continue;
                }
                if (REGENERABLE_BUILD_DIRS.has(entry.name)) {
                  evaluateDirCandidate({
                    category: "build-caches",
                    targetPath: full,
                    rootAnchor,
                    reason: `regenerable ${entry.name} (>7d) inside QA dir`,
                    issueKeys: itemKeys,
                    rawName: itemEntry.name,
                  });
                  continue;
                }
                const subEntries = safeReaddir(full);
                if (depth >= 2 && isStructuralCodexHome(subEntries)) {
                  evaluateDirCandidate({
                    category: "codex-home-copies",
                    targetPath: full,
                    rootAnchor,
                    reason: "embedded codex-home copy (>7d) inside QA dir",
                    issueKeys: itemKeys,
                    rawName: itemEntry.name,
                  });
                  continue;
                }
                if (isRepoCopyDirectory(entry.name, subEntries, { allowNameOnly: true })) {
                  evaluateDirCandidate({
                    category: "qa-repo-copies",
                    targetPath: full,
                    rootAnchor,
                    reason: "git repo copy (>7d) inside QA dir",
                    issueKeys: itemKeys,
                    rawName: itemEntry.name,
                  });
                  continue;
                }
              }
              stack.push({ dir: full, depth: depth + 1, canRemove: !subProtected });
              continue;
            }

            // Regular file: keep all small evidence and keep all media; tally kept media when measuring.
            if (measureSizes && entry.isFile()) {
              const mediaKind = classifyMediaFile(entry.name);
              if (mediaKind) {
                const st = safeLstat(full);
                if (st) {
                  const sz = st.size || 0;
                  const phys = Number.isFinite(st.blocks) ? st.blocks * 512 : sz;
                  addMediaFile(media, mediaKind, sz, phys);
                }
              }
            }
          }
        }
        if (itemActive && filterMatches) {
          skippedActive.push({ path: itemPath, reason: "active issue, live process, or process cwd" });
        }
      }
    };

    // Helper: cheap cleanup for a single just-retired (issue, attempt) ONLY (used by retire.mjs; NO full tree walk).
    // Strictly requires BOTH issueFilter AND attemptFilter so retiring a1 NEVER touches a2/a10/unnumbered copies.
    const scanRetiredAttemptOnly = () => {
      const targetKey = attemptKey(issueFilter, attemptFilter);
      if (!targetKey || !livenessAvailable) return;
      if (stateRoot) {
        for (const name of ["qa-copies", "qa-copies.noindex", "qa-work", "qa-work.noindex"]) {
          scanCopyContainer(path.join(stateRoot, name), stateRoot, { exactAttemptKey: targetKey });
        }
      }
      for (const orchRoot of targetOrchestratorRoots) {
        const anchor = stateRoot ?? orchRoot;
        for (const name of ["qa-copies", "qa-copies.noindex", "qa-work", "qa-work.noindex"]) {
          scanCopyContainer(path.join(orchRoot, name), anchor, { exactAttemptKey: targetKey });
        }
        // Only check paths inside orchestrator/<prod>/qa/<ISSUE>/ that explicitly carry this exact (issue, attempt).
        const qaBase = path.join(orchRoot, "qa");
        const issueQaDir = path.join(qaBase, issueFilter);
        if (safeLstat(issueQaDir)?.isDirectory() && !isProtected(issueQaDir, { checkCwd: true }) && !active.activeIssues.has(issueFilter)) {
          const inspectAttemptQaDir = (dirPath, depth) => {
            for (const entry of safeReaddir(dirPath)) {
              if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
              const full = path.join(dirPath, entry.name);
              if (isProtected(full, { checkCwd: true })) continue;
              const relFromQa = path.relative(qaBase, full);
              const matchesExactAttempt = extractIssueAttempts(relFromQa).has(targetKey);
              if (matchesExactAttempt) {
                if (CODEX_HOME_NAME_RE.test(entry.name)) {
                  evaluateDirCandidate({
                    category: "codex-home-copies",
                    targetPath: full,
                    rootAnchor: anchor,
                    reason: "retired attempt codex-home (>7d)",
                    issueKeys: new Set([issueFilter]),
                    rawName: relFromQa,
                  });
                  continue;
                }
                if (REGENERABLE_BUILD_DIRS.has(entry.name)) {
                  evaluateDirCandidate({
                    category: "build-caches",
                    targetPath: full,
                    rootAnchor: anchor,
                    reason: `retired attempt regenerable ${entry.name} (>7d)`,
                    issueKeys: new Set([issueFilter]),
                    rawName: relFromQa,
                  });
                  continue;
                }
                const subEntries = safeReaddir(full);
                if (isRepoCopyDirectory(entry.name, subEntries, { allowNameOnly: true })) {
                  evaluateDirCandidate({
                    category: "qa-repo-copies",
                    targetPath: full,
                    rootAnchor: anchor,
                    reason: "retired attempt QA repo copy (>7d)",
                    issueKeys: new Set([issueFilter]),
                    rawName: relFromQa,
                  });
                  continue;
                }
              }
              if (depth < 3 && entry.name !== ".git" && entry.name !== "node_modules") {
                inspectAttemptQaDir(full, depth + 1);
              }
            }
          };
          inspectAttemptQaDir(issueQaDir, 1);
        }
      }
      // Check matching review-session codex-home ONLY for this exact (issue, attempt) and >7d full depth.
      if (stateRoot && productFilter) {
        const sessionsRoot = path.join(stateRoot, "evidence", productFilter, "review-sessions");
        for (const scopeEntry of safeReaddir(sessionsRoot)) {
          if (scopeEntry.isSymbolicLink() || !scopeEntry.isDirectory()) continue;
          const scopeDir = path.join(sessionsRoot, scopeEntry.name);
          const data = safeReadJson(path.join(scopeDir, "sessions.json"));
          const pins = String(data?.pinsFile ?? "");
          if (!extractIssueAttempts(pins).has(targetKey)) continue;
          for (const child of safeReaddir(scopeDir)) {
            if (child.isSymbolicLink() || !child.isDirectory() || !CODEX_HOME_NAME_RE.test(child.name)) continue;
            const full = path.join(scopeDir, child.name);
            if (isProtected(full, { checkCwd: true })) continue;
            evaluateDirCandidate({
              category: "codex-home-copies",
              targetPath: full,
              rootAnchor: stateRoot,
              reason: "retired attempt review-session codex-home (>7d)",
              issueKeys: new Set([issueFilter]),
              rawName: scopeEntry.name,
            });
          }
        }
      }
    };

    // Helper: orchestrator/<prod>/hostcheck*/ duplicates and stale root *.log/*.sh/*.txt files
    // (obeying universal 7-day full-depth + cwd + dirty-git rules).
    const scanHostcheckDir = (hostcheckDir, rootAnchor) => {
      const st = safeLstat(hostcheckDir);
      if (!st?.isDirectory() || st.isSymbolicLink() || !livenessAvailable) return;
      for (const entry of safeReaddir(hostcheckDir)) {
        if (entry.isSymbolicLink()) continue;
        if (!matchesIssueFilter(entry.name, issueFilter)) continue;
        const full = path.join(hostcheckDir, entry.name);
        const keys = extractIssueKeys(entry.name);
        if (entry.isFile()) {
          if (!HOSTCHECK_ROOT_FILE_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
          if (isAnyKeyActive(keys, active.activeIssues, entry.name) || isProtected(full, { checkCwd: true })) {
            skippedActive.push({ path: full, reason: "active issue, live process, or process cwd" });
            continue;
          }
          const fileStat = safeLstat(full);
          if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
          if (nowMs - fileStat.mtimeMs < minAgeMs) {
            skippedActive.push({ path: full, reason: "modified within 7 days" });
            continue;
          }
          recordCandidate({
            category: "hostcheck-copies",
            targetPath: full,
            kind: "file",
            rootAnchor,
            reason: "stale hostcheck root file (>7d)",
            issueKeys: keys,
            rawName: entry.name,
          });
          continue;
        }
        if (!entry.isDirectory()) continue;
        if (isAnyKeyActive(keys, active.activeIssues, entry.name) || isProtected(full, { checkCwd: true })) {
          skippedActive.push({ path: full, reason: "active issue, live process, or process cwd" });
          continue;
        }
        const subEntries = safeReaddir(full);
        const hasEvidenceFiles = subEntries.some(e => e.isFile() && /\.(?:json|md|done|log|sha|py)$/i.test(e.name));
        if (/^hct\./.test(entry.name) && !hasEvidenceFiles) {
          evaluateDirCandidate({
            category: "hostcheck-copies",
            targetPath: full,
            rootAnchor,
            reason: "duplicate hostcheck temp build/checkout dir (>7d)",
            issueKeys: keys,
            rawName: entry.name,
          });
          continue;
        }
        if (isRepoCopyDirectory(entry.name, subEntries)) {
          evaluateDirCandidate({
            category: "hostcheck-copies",
            targetPath: full,
            rootAnchor,
            reason: "duplicate hostcheck repo copy (>7d)",
            issueKeys: keys,
            rawName: entry.name,
          });
          continue;
        }
        // Otherwise keep logs/results and only prune regenerable build/codex-home subdirs (>7d) inside.
        for (const sub of subEntries) {
          if (sub.isSymbolicLink() || !sub.isDirectory()) continue;
          const subFull = path.join(full, sub.name);
          if (isProtected(subFull, { checkCwd: true })) continue;
          if (CODEX_HOME_NAME_RE.test(sub.name)) {
            evaluateDirCandidate({
              category: "codex-home-copies",
              targetPath: subFull,
              rootAnchor,
              reason: "codex-home (>7d) inside hostcheck",
              issueKeys: keys,
              rawName: entry.name,
            });
          } else if (REGENERABLE_BUILD_DIRS.has(sub.name)) {
            evaluateDirCandidate({
              category: "hostcheck-copies",
              targetPath: subFull,
              rootAnchor,
              reason: `regenerable ${sub.name} (>7d) inside hostcheck`,
              issueKeys: keys,
              rawName: entry.name,
            });
          }
        }
      }
    };

    // Helper: verify-wt* — remove ONLY when HEAD is strict ancestor of origin/main,
    // git status --porcelain --ignored shows nothing outside node_modules/build dirs,
    // no live process/cwd is inside it, AND every file inside (full depth) is older than 7 days.
    const scanVerifyWorktrees = (wtContainer, rootAnchor) => {
      const st = safeLstat(wtContainer);
      if (!st?.isDirectory() || st.isSymbolicLink() || !livenessAvailable) return;
      for (const entry of safeReaddir(wtContainer)) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        if (!matchesIssueFilter(entry.name, issueFilter)) continue;
        const full = path.join(wtContainer, entry.name);
        const keys = extractIssueKeys(entry.name);
        if (isAnyKeyActive(keys, active.activeIssues, entry.name) || isProtected(full, { checkCwd: true })) {
          skippedActive.push({ path: full, reason: "active verify worktree or process cwd" });
          continue;
        }
        const check = isVerifyWorktreeRemovable(full, gitExec);
        if (!check.ok) {
          skippedActive.push({ path: full, reason: check.reason });
          continue;
        }
        const tree = inspectTreeAgeAndSize(full, { nowMs, minAgeMs, measureSizes });
        if (!tree.olderThan) {
          skippedActive.push({ path: full, reason: "verify worktree modified within 7 days" });
          continue;
        }
        recordCandidate({
          category: "verify-worktrees",
          targetPath: full,
          kind: "dir",
          rootAnchor,
          reason: "merged verify worktree (>7d, HEAD ancestor of origin/main)",
          issueKeys: keys,
          rawName: entry.name,
          commonDir: check.commonDir,
          presetCounts: tree,
        });
      }
    };

    // Helper: empty probe dirs under workbench-probes* (universal 7-day full-depth rule + cwd check).
    const scanEmptyProbes = (probesRoot, rootAnchor) => {
      const st = safeLstat(probesRoot);
      if (!st?.isDirectory() || st.isSymbolicLink() || !livenessAvailable) return;
      for (const entry of safeReaddir(probesRoot)) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const full = path.join(probesRoot, entry.name);
        if (isProtected(full, { checkCwd: true })) {
          skippedActive.push({ path: full, reason: "active probe or process cwd" });
          continue;
        }
        const check = isEmptyDirTree(full, isProtected);
        if (!check.empty) continue;
        const tree = inspectTreeAgeAndSize(full, { nowMs, minAgeMs, measureSizes: false });
        if (!tree.olderThan) {
          skippedActive.push({ path: full, reason: "empty probe modified within 7 days" });
          continue;
        }
        recordCandidate({
          category: "empty-probe-dirs",
          targetPath: full,
          kind: "dir",
          rootAnchor,
          reason: "empty workbench probe directory (>7d)",
          presetCounts: { files: 0, dirs: 1 + check.dirs, bytes: 0, physicalBytes: 0 },
        });
      }
    };

    // Helper: stale codex-home copies in evidence/<prod>/review-sessions/ — universal 7-day full-depth + cwd rules.
    const scanReviewSessions = (sessionsRoot, rootAnchor) => {
      const st = safeLstat(sessionsRoot);
      if (!st?.isDirectory() || st.isSymbolicLink() || !livenessAvailable) return;
      for (const scopeEntry of safeReaddir(sessionsRoot)) {
        if (scopeEntry.isSymbolicLink() || !scopeEntry.isDirectory()) continue;
        const scopeDir = path.join(sessionsRoot, scopeEntry.name);
        if (isProtected(scopeDir, { checkCwd: true })) continue;
        const sessFile = path.join(scopeDir, "sessions.json");
        const data = safeReadJson(sessFile);
        const keys = extractIssueKeys(String(data?.pinsFile ?? ""));
        if (issueFilter && !keys.has(issueFilter)) continue;
        if (isAnyKeyActive(keys, active.activeIssues)) {
          skippedActive.push({ path: scopeDir, reason: "active review session" });
          continue;
        }
        for (const child of safeReaddir(scopeDir)) {
          if (child.isSymbolicLink() || !child.isDirectory()) continue;
          if (!CODEX_HOME_NAME_RE.test(child.name)) continue;
          const full = path.join(scopeDir, child.name);
          if (isProtected(full, { checkCwd: true })) {
            skippedActive.push({ path: full, reason: "live process or cwd references review codex-home" });
            continue;
          }
          evaluateDirCandidate({
            category: "codex-home-copies",
            targetPath: full,
            rootAnchor,
            reason: "codex-home copy (>7d) inside review-sessions",
            issueKeys: keys,
            rawName: scopeEntry.name,
          });
        }
      }
    };

    // ---- Execute discovery ----
    if (retireAttempt) {
      scanRetiredAttemptOnly();
    } else {
      if (stateRoot && safeLstat(stateRoot)?.isDirectory()) {
        // Secrets hygiene: remove ONLY the symlink monotest/codex-home/auth.json (never its target).
        if (!issueFilter) {
          const authLink = path.join(stateRoot, "monotest", "codex-home", "auth.json");
          const linkStat = safeLstat(authLink);
          if (linkStat?.isSymbolicLink()) {
            recordCandidate({
              category: "secret-symlink",
              targetPath: authLink,
              kind: "symlink",
              rootAnchor: stateRoot,
              reason: "live credential symlink inside monotest/codex-home (removes symlink only, never target)",
            });
          }
        }

        if (!productFilter || issueFilter) {
          for (const name of ["qa-copies", "qa-copies.noindex", "qa-work", "qa-work.noindex"]) {
            scanCopyContainer(path.join(stateRoot, name), stateRoot);
          }
        }

        if (!productFilter) {
          for (const name of ["verify-wt", "verify-wt.noindex"]) {
            scanVerifyWorktrees(path.join(stateRoot, name), stateRoot);
          }
          if (!issueFilter) {
            for (const name of ["workbench-probes", "workbench-probes.noindex"]) {
              scanEmptyProbes(path.join(stateRoot, name), stateRoot);
            }
          }
        }

        const evidenceBase = path.join(stateRoot, "evidence");
        for (const prodEntry of safeReaddir(evidenceBase)) {
          if (prodEntry.isSymbolicLink() || !prodEntry.isDirectory()) continue;
          if (productFilter && prodEntry.name !== productFilter) continue;
          const prodEvidence = path.join(evidenceBase, prodEntry.name);
          scanQaRoot(path.join(prodEvidence, "qa"), stateRoot);
          scanReviewSessions(path.join(prodEvidence, "review-sessions"), stateRoot);
        }
      }

      for (const orchRoot of targetOrchestratorRoots) {
        const anchor = stateRoot ?? orchRoot;
        for (const name of ["qa-copies", "qa-copies.noindex", "qa-work", "qa-work.noindex"]) {
          scanCopyContainer(path.join(orchRoot, name), anchor);
        }
        scanQaRoot(path.join(orchRoot, "qa"), anchor);
        for (const entry of safeReaddir(orchRoot)) {
          if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
          if (!entry.name.startsWith(HOSTCHECK_DIR_PREFIX)) continue;
          scanHostcheckDir(path.join(orchRoot, entry.name), anchor);
        }

        // Regenerable .app build outputs in orchestrator/<prod>/builds/.
        const buildsDir = path.join(orchRoot, "builds");
        if (safeLstat(buildsDir)?.isDirectory() && livenessAvailable) {
          for (const entry of safeReaddir(buildsDir)) {
            if (entry.isSymbolicLink() || !entry.isDirectory() || !entry.name.endsWith(".app")) continue;
            if (!matchesIssueFilter(entry.name, issueFilter)) continue;
            const full = path.join(buildsDir, entry.name);
            const keys = extractIssueKeys(entry.name);
            if (isAnyKeyActive(keys, active.activeIssues, entry.name) || isProtected(full, { checkCwd: true })) {
              skippedActive.push({ path: full, reason: "active build output or process cwd" });
              continue;
            }
            evaluateDirCandidate({
              category: "build-caches",
              targetPath: full,
              rootAnchor: anchor,
              reason: "regenerable .app build output (>7d)",
              issueKeys: keys,
              rawName: entry.name,
            });
          }
        }
      }
    }

    // ---- Apply removals when not dry-run ----
    // Before EACH target: re-read workers.json / current.json / live PIDs, verify symlink-free
    // resolved parent under realpath(rootAnchor), verify universal full-depth 7-day age & dirty-git
    // cleanliness, then atomically rename into .trash.noindex/<run-id>/ (same volume) and delete the
    // trash (verify-wt uses `git worktree remove` only; secret-symlink unlinks only the symlink).
    const removed = [];
    const createdTrashDirs = new Set();
    const runId = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;

    if (!dryRun && candidates.length > 0) {
      let seq = 0;
      for (const item of candidates) {
        try {
          if (beforeDeleteTarget) beforeDeleteTarget(item);

          // 1. Fresh symlink-free path check anchored to realpath(rootAnchor).
          const verified = verifySafeTargetPath(item.rootAnchor, item.path, { allowTargetSymlink: item.kind === "symlink" });
          if (!verified.ok) {
            if (verified.reason !== "missing") {
              skippedActive.push({ path: item.path, reason: `recheck unsafe path: ${verified.reason}` });
            }
            continue;
          }

          // 2. Fresh per-target state re-check (workers.json / current.json / live PIDs + run process cwds).
          const freshProc = readLiveProcessSnapshot({ readProcesses: options.readProcesses, readArgv: options.readArgv });
          if (!freshProc.available || !cwdSnap.available) {
            skippedActive.push({ path: verified.safePath, reason: "recheck liveness unavailable" });
            continue;
          }
          const freshNowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
          const freshActive = collectActiveState({
            stateRoot,
            orchestratorRoots: discoverOrchestratorRoots(),
            proc: freshProc,
            nowMs: freshNowMs,
            includeLedger: false,
          });
          const freshCwds = [...new Set([...runProcessCwds, ...freshProc.rowCwds])];
          const freshGuard = createPathGuard(freshActive.activePaths, freshProc.argvTokens, cwd, freshCwds);
          const itemKeys = new Set(item.issueKeys ?? []);
          if (item.category === "codex-home-copies") {
            const siblingSessions = safeReadJson(path.join(path.dirname(verified.safePath), "sessions.json"));
            for (const key of extractIssueKeys(String(siblingSessions?.pinsFile ?? ""))) itemKeys.add(key);
          }

          if (item.category !== "secret-symlink") {
            if (isAnyKeyActive(itemKeys, freshActive.activeIssues, item.rawName) || freshGuard(verified.safePath, { checkCwd: true })) {
              skippedActive.push({ path: verified.safePath, reason: "became active on pre-delete recheck" });
              continue;
            }
          }

          // Universal full-depth 7-day age re-check for EVERY directory and file target.
          if (item.kind === "dir") {
            if (!inspectTreeAgeAndSize(verified.safePath, { nowMs: freshNowMs, minAgeMs, measureSizes: false }).olderThan) {
              skippedActive.push({ path: verified.safePath, reason: "modified within 7d on pre-delete recheck" });
              continue;
            }
          } else if (item.kind === "file") {
            if (!verified.leafStat.isFile() || freshNowMs - verified.leafStat.mtimeMs < minAgeMs) {
              skippedActive.push({ path: verified.safePath, reason: "modified within 7d on pre-delete recheck" });
              continue;
            }
          }

          // Category-specific cleanliness re-checks right before mutation.
          if (item.category === "empty-probe-dirs") {
            if (!isEmptyDirTree(verified.safePath, freshGuard).empty) {
              skippedActive.push({ path: verified.safePath, reason: "probe dir became non-empty on recheck" });
              continue;
            }
          } else if (item.category === "verify-worktrees") {
            const wtCheck = isVerifyWorktreeRemovable(verified.safePath, gitExec);
            if (!wtCheck.ok) {
              skippedActive.push({ path: verified.safePath, reason: `verify-wt recheck: ${wtCheck.reason}` });
              continue;
            }
            // Remove ONLY this worktree via `git worktree remove` (never `git worktree prune`).
            const rmRes = gitExec(null, ["--git-dir", wtCheck.commonDir, "worktree", "remove", verified.safePath]);
            if (rmRes?.status !== 0) {
              errors.push({ path: verified.safePath, message: (rmRes?.stderr || "git worktree remove failed").trim() });
              continue;
            }
            removed.push({ ...item, path: verified.safePath });
            continue;
          } else if (item.kind === "dir" && item.category !== "codex-home-copies" && item.category !== "build-caches") {
            if (hasUncommittedGitChanges(verified.safePath, gitExec)) {
              skippedActive.push({ path: verified.safePath, reason: "git repo became dirty on recheck" });
              continue;
            }
          }

          // 3. Secret symlink: unlink ONLY the link (never follow or touch its target).
          if (item.kind === "symlink") {
            fs.unlinkSync(verified.safePath);
            removed.push({ ...item, path: verified.safePath });
            continue;
          }

          // 4. Atomic rename into <realRoot>/.trash.noindex/<run-id>/ (same volume), then delete trash.
          const trashBase = path.join(verified.realRoot, TRASH_DIR_NAME);
          const trashBaseStatBefore = safeLstat(trashBase);
          if (trashBaseStatBefore && (trashBaseStatBefore.isSymbolicLink() || !trashBaseStatBefore.isDirectory())) {
            errors.push({ path: verified.safePath, message: `unsafe trash dir: ${trashBase}` });
            continue;
          }
          fs.mkdirSync(trashBase, { recursive: true, mode: 0o700 });
          const trashBaseStat = safeLstat(trashBase);
          if (!trashBaseStat || trashBaseStat.isSymbolicLink() || !trashBaseStat.isDirectory()) {
            errors.push({ path: verified.safePath, message: `unsafe trash dir: ${trashBase}` });
            continue;
          }
          const trashRunDir = path.join(trashBase, runId);
          fs.mkdirSync(trashRunDir, { recursive: true, mode: 0o700 });
          const trashRunStat = safeLstat(trashRunDir);
          if (!trashRunStat || trashRunStat.isSymbolicLink() || !trashRunStat.isDirectory()) {
            errors.push({ path: verified.safePath, message: `unsafe trash run dir: ${trashRunDir}` });
            continue;
          }
          createdTrashDirs.add(trashRunDir);

          seq += 1;
          const staged = path.join(trashRunDir, `${seq}-${verified.baseName}`);
          fs.renameSync(verified.safePath, staged);
          if (onStagedToTrash) onStagedToTrash({ item, safeTarget: verified.safePath, staged });
          fs.rmSync(staged, { recursive: true, force: true });
          removed.push({ ...item, path: verified.safePath });
        } catch (error) {
          errors.push({ path: item.path, message: error.message });
        }
      }

      // Clean up empty per-run trash directories.
      for (const trashRunDir of createdTrashDirs) {
        try { fs.rmSync(trashRunDir, { recursive: true, force: true }); } catch {}
        try {
          const parentTrash = path.dirname(trashRunDir);
          if (safeReaddir(parentTrash).length === 0) fs.rmdirSync(parentTrash);
        } catch {}
      }
    }

    // Plain-file secrets report (paths ONLY, never print values).
    const secretPlainFiles = scanSecrets
      ? scanPlainSecretFiles({ stateRoot, orchestratorRoots: targetOrchestratorRoots, productFilter })
      : [];

    const effectiveItems = dryRun ? candidates : removed;
    const byCategory = {};
    const totals = { entries: 0, files: 0, dirs: 0, bytes: 0, physicalBytes: 0 };
    for (const item of effectiveItems) {
      totals.entries += 1;
      totals.files += item.files;
      totals.dirs += item.dirs;
      totals.bytes += item.bytes;
      totals.physicalBytes += item.physicalBytes;
      if (!byCategory[item.category]) {
        byCategory[item.category] = { entries: 0, files: 0, dirs: 0, bytes: 0, physicalBytes: 0 };
      }
      const bucket = byCategory[item.category];
      bucket.entries += 1;
      bucket.files += item.files;
      bucket.dirs += item.dirs;
      bucket.bytes += item.bytes;
      bucket.physicalBytes += item.physicalBytes;
    }

    return {
      dryRun,
      skippedLocked: false,
      lockHolderPid: null,
      sweptTrashEntries,
      stateRoot,
      productFilter,
      issueFilter,
      spotlightMarker,
      totals,
      byCategory,
      items: effectiveItems,
      media,
      secretPlainFiles,
      skippedActiveCount: skippedActive.length,
      warnings,
      errors,
    };
  } finally {
    if (lock) lock.release();
  }
}

function formatGb(bytes) {
  return `${(bytes / 1e9).toFixed(2)} GB`;
}

export function formatHousekeepReport(result) {
  if (result.skippedLocked) {
    return `Mono housekeep [SKIPPED: lock held by pid=${result.lockHolderPid ?? "unknown"}]`;
  }
  const mode = result.dryRun ? "DRY-RUN (no files deleted)" : "CLEANED";
  const lines = [
    `Mono housekeep [${mode}]`,
    `State root: ${result.stateRoot ?? "(standalone orchestrator root)"}`,
  ];
  if (result.productFilter) lines.push(`Product filter: ${result.productFilter}`);
  if (result.issueFilter) lines.push(`Issue filter: ${result.issueFilter}`);
  if (result.spotlightMarker) {
    lines.push(`Spotlight marker (${NOINDEX_MARKER}): ${result.spotlightMarker.action} (${result.spotlightMarker.path})`);
  }
  lines.push("");
  lines.push(
    `${result.dryRun ? "Would remove" : "Removed"} total: ` +
    `${result.totals.entries} targets, ${result.totals.files} files, ${result.totals.dirs} dirs, ` +
    `${formatGb(result.totals.bytes)} logical (${formatGb(result.totals.physicalBytes)} physical)`,
  );
  const categories = Object.entries(result.byCategory).sort((a, b) => b[1].bytes - a[1].bytes || a[0].localeCompare(b[0]));
  for (const [cat, stats] of categories) {
    lines.push(
      `  - ${cat}: ${stats.entries} targets, ${stats.files} files, ${stats.dirs} dirs, ` +
      `${formatGb(stats.bytes)} logical (${formatGb(stats.physicalBytes)} physical)`,
    );
  }
  if (result.items.length > 0 && result.items.length <= 40) {
    lines.push("");
    lines.push(result.dryRun ? "Targets:" : "Removed targets:");
    for (const item of result.items) {
      lines.push(`  [${item.category}] ${item.path} (${item.files} files, ${formatGb(item.bytes)})`);
    }
  } else if (result.items.length > 40) {
    const top = [...result.items].sort((a, b) => b.bytes - a.bytes || b.files - a.files).slice(0, 20);
    lines.push("");
    lines.push(`Top ${top.length} targets by size (of ${result.items.length}):`);
    for (const item of top) {
      lines.push(`  [${item.category}] ${item.path} (${item.files} files, ${formatGb(item.bytes)})`);
    }
  }
  lines.push("");
  lines.push(
    `Kept media (not deleted): ${result.media.files} files, ` +
    `${formatGb(result.media.bytes)} logical (${formatGb(result.media.physicalBytes)} physical)`,
  );
  lines.push(`  - video: ${result.media.byKind.video.files} files (${formatGb(result.media.byKind.video.bytes)})`);
  lines.push(`  - trace: ${result.media.byKind.trace.files} files (${formatGb(result.media.byKind.trace.bytes)})`);
  lines.push(`  - screenshot: ${result.media.byKind.screenshot.files} files (${formatGb(result.media.byKind.screenshot.bytes)})`);
  lines.push(`Skipped active/protected targets: ${result.skippedActiveCount}`);
  if (result.secretPlainFiles.length > 0) {
    lines.push("");
    lines.push(`Plain files with token/PEM patterns (paths only, ${result.secretPlainFiles.length}):`);
    for (const file of result.secretPlainFiles) {
      lines.push(`  - ${file}`);
    }
  }
  if (result.warnings.length > 0) {
    lines.push("");
    lines.push(`Warnings (${result.warnings.length}):`);
    for (const warning of result.warnings) lines.push(`  - ${warning}`);
  }
  if (result.errors.length > 0) {
    lines.push("");
    lines.push(`Non-fatal errors (${result.errors.length}):`);
    for (const err of result.errors) lines.push(`  - ${err.path}: ${err.message}`);
  }
  return lines.join("\n");
}

function appendLogBestEffort(logFile, line) {
  try {
    fs.appendFileSync(logFile, line, { encoding: "utf8", mode: 0o600 });
  } catch {}
}

function hasCleanableStandaloneAttemptContent(root, issue, attempt) {
  const targetKey = attemptKey(issue, attempt);
  if (!targetKey) return false;
  for (const name of ["qa-copies", "qa-copies.noindex", "qa-work", "qa-work.noindex"]) {
    const dir = path.join(root, name);
    if (safeReaddir(dir).some(e => extractIssueAttempts(e.name).has(targetKey))) return true;
  }
  const issueQa = path.join(root, "qa", issue);
  if (safeLstat(issueQa)?.isDirectory()) {
    for (const entry of safeReaddir(issueQa)) {
      if (extractIssueAttempts(`${issue}/${entry.name}`).has(targetKey)) return true;
    }
  }
  return false;
}

export function spawnHousekeepBackground({
  orchestratorRoot = null,
  stateRoot = null,
  product = null,
  issue = null,
  attempt = null,
  retireAttempt = false,
  reason = "auto",
  scriptPath = SELF_PATH,
  spawnFn = spawn,
  env = process.env,
} = {}) {
  if (env?.MONO_HOUSEKEEP_BACKGROUND === "0") {
    return { spawned: false, reason: "disabled" };
  }
  let logFile = null;
  try {
    let resolvedState = stateRoot ? path.resolve(stateRoot) : null;
    let resolvedProduct = product;
    const resolvedOrch = orchestratorRoot ? path.resolve(orchestratorRoot) : null;
    if (!resolvedState && resolvedOrch) {
      const derived = resolveStateRootFromOrchestrator(resolvedOrch);
      if (derived.stateRoot) {
        resolvedState = derived.stateRoot;
        resolvedProduct ??= derived.product;
      } else if (reason === "retire" && !hasCleanableStandaloneAttemptContent(resolvedOrch, issue, attempt)) {
        return { spawned: false, reason: "standalone-nothing-to-clean" };
      }
    }
    const logBase = resolvedState ?? resolvedOrch;
    if (!logBase || !safeLstat(logBase)?.isDirectory()) {
      return { spawned: false, reason: "missing-root" };
    }
    const cliArgs = [scriptPath, "--background"];
    if (retireAttempt || reason === "retire") cliArgs.push("--retire-attempt");
    if (resolvedState) cliArgs.push("--state-root", resolvedState);
    if (resolvedOrch && !resolvedState) cliArgs.push("--orchestrator-root", resolvedOrch);
    if (resolvedProduct) cliArgs.push("--product", resolvedProduct);
    if (issue) cliArgs.push("--issue", issue);
    if (Number.isSafeInteger(attempt) && attempt > 0) cliArgs.push("--attempt", String(attempt));

    logFile = path.join(logBase, "housekeep.log");
    const logFd = fs.openSync(logFile, "a", 0o600);
    try {
      const child = spawnFn(process.execPath, cliArgs, {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env: { ...env, MONO_HOUSEKEEP_REASON: reason },
      });
      // Always attach an error listener so async spawn failures (EAGAIN/EMFILE/ENOENT) only log and never crash caller.
      if (child && typeof child.on === "function") {
        child.on("error", err => {
          const code = err?.code || err?.message || "unknown";
          appendLogBestEffort(logFile, `${new Date().toISOString()} housekeep(${reason}) spawn-error=${code}\n`);
        });
      }
      try { child?.unref?.(); } catch {}
      return { spawned: true, pid: child?.pid ?? null, logFile };
    } finally {
      try { fs.closeSync(logFd); } catch {}
    }
  } catch (err) {
    const code = err?.code || err?.message || "spawn-error";
    if (logFile) {
      appendLogBestEffort(logFile, `${new Date().toISOString()} housekeep(${reason}) spawn-error=${code}\n`);
    }
    return { spawned: false, reason: code };
  }
}

export function watcherHousekeepIntervalMs(env = process.env) {
  const raw = Number(env?.MONO_HOUSEKEEP_AWAKE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_WATCHER_HOUSEKEEP_AWAKE_MS;
}

// Runs full walk at most once per watcher day (24h awake time, excluding Mac sleep via awakeWindow).
// Non-blocking: only spawns a nice-19 background pass that logs to housekeep.log.
export function maybeTriggerWatcherHousekeep({
  root,
  nowMs = Date.now(),
  startedAtMs = nowMs,
  getPower = () => null,
  intervalMs = watcherHousekeepIntervalMs(),
  lockMaxAgeMs = DEFAULT_LOCK_MAX_AGE_MS,
  spawnBg = spawnHousekeepBackground,
  readProcesses = null,
  readProcessStart = null,
} = {}) {
  try {
    const resolvedOrch = path.resolve(root);
    const derived = resolveStateRootFromOrchestrator(resolvedOrch);
    const stateBase = derived.stateRoot ?? resolvedOrch;
    if (!safeLstat(stateBase)?.isDirectory()) return { triggered: false, reason: "missing-root" };
    const stateFile = path.join(stateBase, "housekeep-state.json");
    const state = safeReadJson(stateFile);
    const anchorMs = Number.isFinite(state?.lastRunMs)
      ? state.lastRunMs
      : (Number.isFinite(state?.anchorMs) ? state.anchorMs : startedAtMs);

    if (!state) {
      try {
        atomicJson(stateFile, { anchorMs, lastRunMs: null, lastRunAt: null, pid: null, procStart: null, procStartEpoch: null });
      } catch {}
    }

    const wallElapsedMs = Math.max(0, nowMs - anchorMs);
    if (wallElapsedMs < intervalMs) {
      return { triggered: false, reason: "wall-window", wallElapsedMs };
    }
    const awake = awakeWindow(anchorMs, nowMs, getPower());
    if (awake.ms < intervalMs) {
      return { triggered: false, reason: "awake-window", awakeMs: awake.ms };
    }
    if (state?.pid && isLockHolderLive(
      { pid: state.pid, procStart: state.procStart, procStartEpoch: state.procStartEpoch, startedAtMs: state.lastRunMs },
      null,
      { nowMs, lockMaxAgeMs, readProcesses, readProcessStart },
    )) {
      return { triggered: false, reason: "already-running", pid: state.pid };
    }
    const lockFile = path.join(stateBase, LOCK_FILE_NAME);
    const lockStat = safeLstat(lockFile);
    const existingLock = safeReadJson(lockFile);
    if (existingLock && isLockHolderLive(existingLock, lockStat, { nowMs, lockMaxAgeMs, readProcesses, readProcessStart })) {
      return { triggered: false, reason: "locked", pid: existingLock.pid };
    }

    const launched = spawnBg({
      orchestratorRoot: derived.stateRoot ? null : resolvedOrch,
      stateRoot: derived.stateRoot ?? null,
      retireAttempt: false,
      reason: "watcher-daily",
    });
    if (launched?.spawned) {
      const childStart = launched.pid
        ? readProcessStartIdentity(launched.pid, { readProcesses, readProcessStart })
        : { procStart: null, procStartEpoch: null };
      try {
        atomicJson(stateFile, {
          anchorMs,
          lastRunMs: nowMs,
          lastRunAt: new Date(nowMs).toISOString(),
          pid: launched.pid ?? null,
          procStart: childStart.procStart,
          procStartEpoch: childStart.procStartEpoch,
        });
      } catch {}
      return { triggered: true, pid: launched.pid ?? null, logFile: launched.logFile ?? null, awakeMs: awake.ms };
    }
    return { triggered: false, reason: launched?.reason ?? "spawn-skipped", awakeMs: awake.ms };
  } catch {
    return { triggered: false, reason: "error" };
  }
}

function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    json: false,
    background: false,
    retireAttempt: false,
    scanSecrets: undefined,
    stateRoot: null,
    orchestratorRoot: null,
    product: null,
    issue: null,
    attempt: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--background") opts.background = true;
    else if (arg === "--retire-attempt") opts.retireAttempt = true;
    else if (arg === "--no-secrets-scan") opts.scanSecrets = false;
    else if (arg === "--secrets-scan") opts.scanSecrets = true;
    else if (arg === "--state-root") opts.stateRoot = argv[(i += 1)];
    else if (arg === "--orchestrator-root") opts.orchestratorRoot = argv[(i += 1)];
    else if (arg === "--product") opts.product = argv[(i += 1)];
    else if (arg === "--issue") opts.issue = argv[(i += 1)];
    else if (arg === "--attempt") opts.attempt = Number.parseInt(argv[(i += 1)] ?? "", 10);
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

const USAGE = [
  "Usage: node scripts/housekeep.mjs [options]",
  "",
  "Options:",
  "  --dry-run                  Print what would be removed (with sizes) and kept media totals; no writes",
  "  --json                     Print structured JSON output",
  "  --state-root <dir>         Mono state root (default ~/.mono-agent-workflow)",
  "  --orchestrator-root <dir>  Specific orchestrator root",
  "  --product <slug>           Limit cleanup to one product",
  "  --issue <KEY>              Limit cleanup to one issue",
  "  --attempt <N>              Attempt number (used with --retire-attempt)",
  "  --retire-attempt           Lightweight cleanup for one retired (issue, attempt) only (no tree walk)",
  "  --background               Nice-19 background pass (logs one summary line, never blocks)",
  "  --no-secrets-scan          Skip plain-file token/PEM path scan",
  "  --help, -h                 Show this help",
].join("\n");

if (isMain(import.meta.url)) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(USAGE);
      process.exit(0);
    }
    if (opts.background) {
      try { os.setPriority(19); } catch {}
    }
    const result = housekeep(opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (opts.background) {
      const stamp = new Date().toISOString();
      const reason = process.env.MONO_HOUSEKEEP_REASON || "background";
      if (result.skippedLocked) {
        console.log(`${stamp} housekeep(${reason}) skipped=locked holderPid=${result.lockHolderPid ?? "unknown"}`);
      } else {
        console.log(
          `${stamp} housekeep(${reason}) state=${result.stateRoot ?? "standalone"}` +
          `${result.productFilter ? ` product=${result.productFilter}` : ""}` +
          `${result.issueFilter ? ` issue=${result.issueFilter}` : ""}` +
          ` removed=${result.totals.entries} sweptTrash=${result.sweptTrashEntries} skippedActive=${result.skippedActiveCount}` +
          ` errors=${result.errors.length}` +
          `${result.spotlightMarker ? ` noindex=${result.spotlightMarker.action}` : ""}`,
        );
      }
    } else {
      console.log(formatHousekeepReport(result));
    }
  } catch (error) {
    console.error(`housekeep: ${error.message}`);
    process.exitCode = process.argv.includes("--background") ? 0 : 2;
  }
}

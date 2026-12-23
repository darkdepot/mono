#!/usr/bin/env node
// Non-blocking housekeeping for Mono local runtime state (~/.mono-agent-workflow).
// Removes only regenerable data of retired/merged/closed attempts (checking workers.json,
// attempt state, and live PIDs so nothing in flight is touched), drops .metadata_never_index
// in Mono's state root, unlinks the live monotest auth.json symlink without touching its
// target, keeps all small evidence and media (listing media totals separately in --dry-run),
// and reports paths only of plain files containing token/PEM patterns.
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
  processTable,
  readJson,
} from "./runtime.mjs";
import { readSystemArgv } from "./verify-pack-state.mjs";
import { awakeWindow } from "./qa-sleep.mjs";

export const DEFAULT_KEEP_PRE_UPDATE = 3;
export const DEFAULT_KEEP_RELEASES = 3;
export const DEFAULT_MIN_AGE_MS = 60 * 60 * 1000;
export const DEFAULT_WATCHER_HOUSEKEEP_AWAKE_MS = 24 * 60 * 60 * 1000;

const SELF_PATH = fileURLToPath(import.meta.url);
const ISSUE_KEY_RE = /\b([A-Z][A-Z0-9]{0,11}-\d+)\b/g;
const COMPACT_KEY_RE = /(?:^|[-_./])([a-zA-Z]{1,6})(\d{2,6})(?=$|[-_./])/g;
const SHA40_RE = /^[a-f0-9]{40}$/i;
const PR_DIR_RE = /^pr[-_]?(\d+)(?:[^0-9]|$)/i;
const PRE_UPDATE_RE = /^control\.json\.pre-update-(.+)$/;
const CODEX_HOME_NAME_RE = /^codex(?:[-_].*)?home(?:[-_.].*)?$/i;
const QA_COPY_NAME_RE = /^(?:qcopy|copy)(?:[-_.\d].*)?$/i;
const STAGING_RELEASE_RE = /^\.(?:staging|archive)-[a-f0-9]+-(\d+)-/i;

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
]);

const PROTECTED_PRODUCT_DIRS = new Set([
  "private",
  "models",
  "research",
  "backups",
  "archive",
  "design",
  "reports",
  "consumed",
  "dispatch",
  "logs",
  "confirmations",
  "landing",
  "workbench",
  "hooks",
  "locks",
  "snapshots",
  "discovery",
  "handoff",
  "issue-bodies",
  "notes",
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

const GIT_SAFE = ["--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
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

function isInsideDirectory(rootDir, candidate) {
  const realRoot = safeRealpath(rootDir);
  const resolvedCandidate = path.resolve(candidate);
  const resolvedRoot = path.resolve(rootDir);
  const withinResolved = resolvedCandidate.startsWith(resolvedRoot + path.sep);
  const withinReal = resolvedCandidate.startsWith(realRoot + path.sep) ||
    safeRealpath(path.dirname(candidate)).startsWith(realRoot + path.sep) ||
    safeRealpath(path.dirname(candidate)) === realRoot;
  return withinResolved || withinReal;
}

function hasSymlinkAncestorWithin(rootDir, candidate) {
  const resolvedRoot = path.resolve(rootDir);
  let cur = path.dirname(path.resolve(candidate));
  while (cur !== resolvedRoot && cur !== path.dirname(cur)) {
    const st = safeLstat(cur);
    if (st?.isSymbolicLink()) return true;
    cur = path.dirname(cur);
  }
  return false;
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

function extractIssueKeys(text) {
  const keys = new Set();
  if (typeof text !== "string" || !text) return keys;
  const upper = text.toUpperCase();
  for (const match of upper.matchAll(ISSUE_KEY_RE)) {
    const key = match[1];
    keys.add(key);
    // Project-prefixed names like P-ZENI-356 also relate to ZENI-356.
    if (key.startsWith("P-")) {
      const rest = key.slice(2);
      if (/^[A-Z][A-Z0-9]*-\d+$/.test(rest)) keys.add(rest);
    }
  }
  // Compact hostcheck names like w267 or mono358 map to W-267 / MONO-358.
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
  const keys = extractIssueKeys(name);
  return keys.has(target);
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

function measureTree(rootDir) {
  let files = 0;
  let dirs = 0;
  let bytes = 0;
  let physicalBytes = 0;
  const seenMultiLinkInodes = new Set();
  const stack = [rootDir];

  while (stack.length > 0) {
    const current = stack.pop();
    const entries = safeReaddir(current);
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        files += 1;
        continue;
      }
      if (entry.isDirectory()) {
        dirs += 1;
        stack.push(full);
        continue;
      }
      const st = safeLstat(full);
      if (!st) continue;
      if (st.isDirectory()) {
        dirs += 1;
        stack.push(full);
        continue;
      }
      files += 1;
      if (st.isSymbolicLink()) continue;
      if (st.nlink > 1) {
        const key = `${st.dev}:${st.ino}`;
        if (seenMultiLinkInodes.has(key)) continue;
        seenMultiLinkInodes.add(key);
      }
      bytes += st.size || 0;
      physicalBytes += Number.isFinite(st.blocks) ? st.blocks * 512 : (st.size || 0);
    }
  }
  return { files, dirs, bytes, physicalBytes };
}

function parseSemver(text) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(String(text ?? "").trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? ""];
}

function compareSemverDesc(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return String(b).localeCompare(String(a));
  if (!pa) return 1;
  if (!pb) return -1;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pb[i] - pa[i];
  }
  if (!pa[3] && pb[3]) return -1;
  if (pa[3] && !pb[3]) return 1;
  return pb[3].localeCompare(pa[3]);
}

function defaultGitExec(cwd, args) {
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "",
  };
  return spawnSync("git", [...GIT_SAFE, "-C", cwd, ...args], {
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

function readLiveProcessSnapshot({ readProcesses, readArgv }) {
  try {
    const rawRows = readProcesses ? readProcesses() : processTable({ commands: false, epochs: false });
    const liveRows = (Array.isArray(rawRows) ? rawRows : []).filter(
      row => row && Number.isSafeInteger(row.pid) && row.pid > 0 && row.pid !== process.pid && !String(row.state ?? "").startsWith("Z"),
    );
    const livePids = new Set(liveRows.map(r => r.pid));
    const liveGroups = new Set(liveRows.map(r => r.group).filter(g => Number.isSafeInteger(g) && g > 0));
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
      // Fallback: keep command strings if present on rows.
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
    return { available: true, livePids, liveGroups, argvTokens };
  } catch (error) {
    return { available: false, livePids: new Set(), liveGroups: new Set(), argvTokens: [], error: error.message };
  }
}

function createPathGuard(activePaths, argvTokens, cwd) {
  const exactActive = new Set();
  for (const p of activePaths) {
    for (const v of normalizePathVariants(p)) exactActive.add(v);
  }
  const cwdVariants = cwd ? normalizePathVariants(cwd) : [];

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

function extractReleaseCommitFromPath(value) {
  if (typeof value !== "string" || !value) return null;
  const m = /(?:^|[/\\])releases[/\\]([a-f0-9]{40})(?:[/\\]|$)/i.exec(value);
  return m ? m[1].toLowerCase() : null;
}

function collectActiveState({ stateRoot, orchestratorRoots, proc, nowMs }) {
  const activeIssues = new Set();
  const activePaths = new Set();
  const activeReleaseCommits = new Set();
  const activeSnapshots = new Set();
  const retiredIssues = new Set();

  const notePackRoot = value => {
    if (typeof value !== "string" || !value) return;
    activePaths.add(value);
    const commit = extractReleaseCommitFromPath(value);
    if (commit) activeReleaseCommits.add(commit);
  };

  for (const token of proc.argvTokens) {
    const commit = extractReleaseCommitFromPath(token);
    if (commit) activeReleaseCommits.add(commit);
  }

  // Inspect releases/current.json and bindings/
  if (stateRoot) {
    const releasesRoot = path.join(stateRoot, "releases");
    const current = safeReadJson(path.join(releasesRoot, "current.json"));
    if (current) {
      if (SHA40_RE.test(current.commit ?? "")) activeReleaseCommits.add(current.commit.toLowerCase());
      if (SHA40_RE.test(current.previous?.commit ?? "")) activeReleaseCommits.add(current.previous.commit.toLowerCase());
      notePackRoot(current.packRoot);
      notePackRoot(current.previous?.packRoot);
    }
    const bindingsDir = path.join(releasesRoot, "bindings");
    for (const entry of safeReaddir(bindingsDir)) {
      if (!entry.name.endsWith(".json")) continue;
      const full = path.join(bindingsDir, entry.name);
      const binding = safeReadJson(full);
      if (!binding) continue;
      const commit = SHA40_RE.test(binding.commit ?? "") ? binding.commit.toLowerCase() : extractReleaseCommitFromPath(binding.packRoot);
      if (!commit) continue;
      const pid = binding.pid;
      const hasPid = Number.isSafeInteger(pid) && pid > 0;
      const pidLive = hasPid && proc.livePids.has(pid);
      const st = safeLstat(full);
      const updatedMs = Date.parse(binding.updatedAt ?? binding.createdAt ?? "") || st?.mtimeMs || 0;
      const recent = nowMs - updatedMs < 24 * 60 * 60 * 1000;
      if (pidLive || (!hasPid && recent)) {
        activeReleaseCommits.add(commit);
      }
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
        notePackRoot(entry?.packRoot);
      }
    }

    // 2. consumed/<KEY>-aN/: retired receipts + live collector/gate/reviewer PIDs.
    const consumedDir = path.join(orchRoot, "consumed");
    for (const entry of safeReaddir(consumedDir)) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const m = /^([A-Z][A-Z0-9]*-\d+)-a\d+$/.exec(entry.name);
      if (!m) continue;
      const issueKey = m[1].toUpperCase();
      const attemptDir = path.join(consumedDir, entry.name);
      if (safeLstat(path.join(attemptDir, "retired.json"))?.isFile()) {
        retiredIssues.add(issueKey);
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

    // 3. reports/*-collector-a*.lock with live PID/group.
    const reportsDir = path.join(orchRoot, "reports");
    for (const entry of safeReaddir(reportsDir)) {
      const m = /^([A-Z][A-Z0-9]*-\d+)-collector-a\d+\.lock$/.exec(entry.name);
      if (!m) continue;
      const lock = safeReadJson(path.join(reportsDir, entry.name));
      if (lock && (proc.livePids.has(lock.pid) || proc.liveGroups.has(lock.processGroup))) {
        activeIssues.add(m[1].toUpperCase());
      }
    }

    // 4. landing/deploy/*.json: unclosed deploy runs.
    const deployDir = path.join(orchRoot, "landing", "deploy");
    for (const entry of safeReaddir(deployDir)) {
      if (!entry.name.endsWith(".json")) continue;
      const run = safeReadJson(path.join(deployDir, entry.name));
      if (!run) continue;
      if (run.closedAt && run.issue) retiredIssues.add(String(run.issue).toUpperCase());
      if (!run.closedAt && !(run.supersededBy && !run.merge)) {
        if (typeof run.issue === "string" && run.issue) activeIssues.add(run.issue.toUpperCase());
        if (typeof run.issue === "string" && typeof run.head === "string") {
          activePaths.add(path.join(orchRoot, "qa", run.issue, run.head));
        }
      }
    }

    // 5. waits.json: open waits.
    const waits = safeReadJson(path.join(orchRoot, "waits.json"));
    if (waits && typeof waits === "object") {
      for (const wait of Object.values(waits)) {
        if (wait?.status !== "open") continue;
        for (const field of [wait.issue, wait.target]) {
          for (const key of extractIssueKeys(String(field ?? ""))) activeIssues.add(key);
        }
      }
    }

    // 6. qa/<KEY>/<head>/ open progress, fresh launch without report, or live *.pid.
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

    // 7. workbench/ready.json & operation.json & active landing/install snapshots.
    const ready = safeReadJson(path.join(orchRoot, "workbench", "ready.json"));
    if (ready) {
      notePackRoot(ready.packRoot);
      if (ready.packRoots && typeof ready.packRoots === "object") {
        for (const value of Object.values(ready.packRoots)) notePackRoot(value);
      }
    }
    const operation = safeReadJson(path.join(orchRoot, "workbench", "operation.json"));
    if (operation && !operation.outcome && !operation.completedAt) {
      notePackRoot(operation.packRoot);
      notePackRoot(operation.targetPackRoot);
      if (typeof operation.snapshot === "string") activeSnapshots.add(path.resolve(operation.snapshot));
    }
    const installDir = path.join(orchRoot, "landing", "install");
    for (const entry of safeReaddir(installDir)) {
      if (!entry.name.endsWith(".progress.json")) continue;
      const prog = safeReadJson(path.join(installDir, entry.name));
      if (prog && !prog.outcome) {
        const baselineName = entry.name.replace(/\.progress\.json$/, ".json");
        const baseline = safeReadJson(path.join(installDir, baselineName));
        if (typeof baseline?.snapshot === "string") activeSnapshots.add(path.resolve(baseline.snapshot));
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

  return { activeIssues, activePaths, activeReleaseCommits, activeSnapshots, retiredIssues };
}

function isAnyKeyActive(keys, activeIssues, rawName = "") {
  for (const key of keys) {
    if (activeIssues.has(key)) return true;
  }
  if (rawName) {
    const upper = rawName.toUpperCase();
    for (const key of activeIssues) {
      if (upper === key || upper.startsWith(key + "-") || upper.startsWith(key + "_") || upper.includes("-" + key + "-") || upper.includes("_" + key + "_")) {
        return true;
      }
    }
  }
  return false;
}

function isAnyKeyRetired(keys, retiredIssues) {
  for (const key of keys) {
    if (retiredIssues.has(key)) return true;
  }
  return false;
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
  if (allowNameOnly && QA_COPY_NAME_RE.test(dirName) && (names.has("package.json") || names.has("node_modules") || names.has("AGENTS.md") || names.has("Package.swift"))) {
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
    const entries = safeReaddir(current);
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

function extractGitWorktreeCommonDir(dirPath) {
  const dotGit = path.join(dirPath, ".git");
  const st = safeLstat(dotGit);
  if (!st?.isFile() || st.isSymbolicLink()) return null;
  try {
    const line = fs.readFileSync(dotGit, "utf8").trim();
    if (!line.startsWith("gitdir: ")) return null;
    const adminDir = path.resolve(dirPath, line.slice(8).trim());
    const commondirFile = path.join(adminDir, "commondir");
    const cst = safeLstat(commondirFile);
    if (!cst?.isFile()) return null;
    const rel = fs.readFileSync(commondirFile, "utf8").trim();
    return rel ? path.resolve(adminDir, rel) : null;
  } catch {
    return null;
  }
}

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
  const scanDir = (rootDir, { skipDirNames = new Set() } = {}) => {
    const rootStat = safeLstat(rootDir);
    if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) return;
    const stack = [rootDir];
    while (stack.length > 0) {
      const current = stack.pop();
      for (const entry of safeReaddir(current)) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (skipDirNames.has(entry.name) || entry.name === ".git" || entry.name === "node_modules" || CODEX_HOME_NAME_RE.test(entry.name)) {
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
        skipDirNames: new Set(["qa", "qa-copies", "qa-copies.noindex", "qa-work", "qa-work.noindex", "hostcheck", "builds"]),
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

export function housekeep(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const background = Boolean(options.background);
  const measureSizes = options.measureSizes ?? (dryRun || !background);
  const scanSecrets = options.scanSecrets ?? (!background && !options.issue);
  const keepPreUpdate = Number.isInteger(options.keepPreUpdate) && options.keepPreUpdate >= 0
    ? options.keepPreUpdate : DEFAULT_KEEP_PRE_UPDATE;
  const keepReleases = Number.isInteger(options.keepReleases) && options.keepReleases >= 0
    ? options.keepReleases : DEFAULT_KEEP_RELEASES;
  const minAgeMs = Number.isFinite(options.minAgeMs) && options.minAgeMs >= 0
    ? options.minAgeMs : DEFAULT_MIN_AGE_MS;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const gitExec = options.gitExec ?? defaultGitExec;
  const issueFilter = typeof options.issue === "string" && options.issue.trim() ? options.issue.trim().toUpperCase() : null;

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

  const warnings = [];
  const errors = [];
  const candidates = [];
  const skippedActive = [];
  const media = emptyMediaSummary();
  const gitPruneCommonDirs = new Set();

  // Discover all orchestrator roots for active protection (always check ALL products so cross-product
  // active issues/releases are protected even when filtering cleanup to one product).
  const allOrchestratorRoots = [];
  const seenOrch = new Set();
  const addOrch = dir => {
    const resolved = path.resolve(dir);
    if (seenOrch.has(resolved)) return;
    const st = safeLstat(resolved);
    if (!st?.isDirectory() || st.isSymbolicLink()) return;
    seenOrch.add(resolved);
    allOrchestratorRoots.push(resolved);
  };
  for (const dir of explicitOrchestratorRoots) addOrch(dir);
  if (stateRoot) {
    const orchBase = path.join(stateRoot, "orchestrator");
    for (const entry of safeReaddir(orchBase)) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (PROTECTED_TOP_DIRS.has(entry.name)) continue;
      addOrch(path.join(orchBase, entry.name));
    }
  }

  const targetOrchestratorRoots = productFilter && stateRoot
    ? allOrchestratorRoots.filter(dir => path.basename(dir) === productFilter || explicitOrchestratorRoots.includes(dir))
    : allOrchestratorRoots;

  const proc = readLiveProcessSnapshot({ readProcesses: options.readProcesses, readArgv: options.readArgv });
  if (!proc.available) {
    warnings.push(`process table unavailable (${proc.error ?? "unknown"}); skipping PID-sensitive removals`);
  }

  const active = collectActiveState({ stateRoot, orchestratorRoots: allOrchestratorRoots, proc, nowMs });
  const isProtected = createPathGuard(active.activePaths, proc.argvTokens, cwd);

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

  const recordCandidate = ({ category, targetPath, kind, rootAnchor, reason, commonDir = null, presetCounts = null }) => {
    if (!isInsideDirectory(rootAnchor, targetPath)) {
      warnings.push(`skipped out-of-root candidate: ${targetPath}`);
      return;
    }
    if (hasSymlinkAncestorWithin(rootAnchor, targetPath)) {
      warnings.push(`skipped candidate behind symlink: ${targetPath}`);
      return;
    }
    if (commonDir) gitPruneCommonDirs.add(commonDir);

    let files = 0;
    let dirs = 0;
    let bytes = 0;
    let physicalBytes = 0;
    if (presetCounts) {
      ({ files, dirs, bytes, physicalBytes } = presetCounts);
    } else if (kind === "symlink") {
      files = 1;
    } else if (kind === "file") {
      const st = safeLstat(targetPath);
      files = 1;
      bytes = st?.size || 0;
      physicalBytes = st && Number.isFinite(st.blocks) ? st.blocks * 512 : bytes;
    } else if (kind === "dir") {
      dirs = 1;
      if (measureSizes) {
        const stats = measureTree(targetPath);
        files = stats.files;
        dirs += stats.dirs;
        bytes = stats.bytes;
        physicalBytes = stats.physicalBytes;
      }
    }
    candidates.push({ category, path: targetPath, kind, files, dirs, bytes, physicalBytes, reason });
  };

  // Helper to scan a dedicated qa-copies* or qa-work* container directory.
  const scanCopyContainer = (containerDir, rootAnchor) => {
    const st = safeLstat(containerDir);
    if (!st?.isDirectory() || st.isSymbolicLink()) return;
    for (const entry of safeReaddir(containerDir)) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (!matchesIssueFilter(entry.name, issueFilter)) continue;
      const full = path.join(containerDir, entry.name);
      const keys = extractIssueKeys(entry.name);
      if (isAnyKeyActive(keys, active.activeIssues, entry.name) || isProtected(full, { checkCwd: true })) {
        skippedActive.push({ path: full, reason: "active issue or live process" });
        continue;
      }
      if (!proc.available) continue;
      const entryStat = safeLstat(full);
      const isRetired = isAnyKeyRetired(keys, active.retiredIssues);
      if (!isRetired && entryStat && nowMs - entryStat.mtimeMs < minAgeMs) {
        skippedActive.push({ path: full, reason: "recent copy within grace window" });
        continue;
      }
      const commonDir = extractGitWorktreeCommonDir(full);
      recordCandidate({
        category: "qa-copies",
        targetPath: full,
        kind: "dir",
        rootAnchor,
        reason: isRetired ? "retired attempt QA copy" : "stale QA repo copy",
        commonDir,
      });
    }
  };

  // Helper to scan a qa/ directory (orchestrator/<prod>/qa or evidence/<prod>/qa):
  // keeps small evidence & media, removes ONLY regenerable copies/codex-home/node_modules/builds.
  const scanQaRoot = (qaRoot, rootAnchor) => {
    const qaStat = safeLstat(qaRoot);
    if (!qaStat?.isDirectory() || qaStat.isSymbolicLink()) return;

    for (const itemEntry of safeReaddir(qaRoot)) {
      if (itemEntry.isSymbolicLink() || !itemEntry.isDirectory()) continue;
      const itemPath = path.join(qaRoot, itemEntry.name);
      const itemKeys = extractIssueKeys(itemEntry.name);
      const itemActive = isAnyKeyActive(itemKeys, active.activeIssues, itemEntry.name) || isProtected(itemPath, { checkCwd: true });
      const filterMatches = matchesIssueFilter(itemEntry.name, issueFilter);

      // Even for active items, count kept media during dry-run/measurement without removing anything.
      const stack = [{ dir: itemPath, depth: 1, canRemove: !itemActive && filterMatches && proc.available }];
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
                recordCandidate({
                  category: "codex-home-copies",
                  targetPath: full,
                  kind: "dir",
                  rootAnchor,
                  reason: "codex-home copy inside retired QA dir",
                });
                continue;
              }
              if (REGENERABLE_BUILD_DIRS.has(entry.name)) {
                recordCandidate({
                  category: "build-caches",
                  targetPath: full,
                  kind: "dir",
                  rootAnchor,
                  reason: `regenerable ${entry.name} inside retired QA dir`,
                });
                continue;
              }
              const subEntries = safeReaddir(full);
              if (depth >= 2 && isStructuralCodexHome(subEntries)) {
                recordCandidate({
                  category: "codex-home-copies",
                  targetPath: full,
                  kind: "dir",
                  rootAnchor,
                  reason: "embedded codex-home copy inside retired QA dir",
                });
                continue;
              }
              if (isRepoCopyDirectory(entry.name, subEntries, { allowNameOnly: true })) {
                const commonDir = extractGitWorktreeCommonDir(full);
                recordCandidate({
                  category: "qa-repo-copies",
                  targetPath: full,
                  kind: "dir",
                  rootAnchor,
                  reason: "git repo copy inside retired QA dir",
                  commonDir,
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
        skippedActive.push({ path: itemPath, reason: "active issue or live process" });
      }
    }
  };

  // Helper to scan orchestrator/<prod>/hostcheck/ (e.g. whispr/hostcheck/ duplicates).
  const scanHostcheckDir = (hostcheckDir, rootAnchor) => {
    const st = safeLstat(hostcheckDir);
    if (!st?.isDirectory() || st.isSymbolicLink() || !proc.available) return;
    for (const entry of safeReaddir(hostcheckDir)) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (!matchesIssueFilter(entry.name, issueFilter)) continue;
      const full = path.join(hostcheckDir, entry.name);
      const keys = extractIssueKeys(entry.name);
      if (isAnyKeyActive(keys, active.activeIssues, entry.name) || isProtected(full, { checkCwd: true })) {
        skippedActive.push({ path: full, reason: "active issue or live process" });
        continue;
      }
      const entryStat = safeLstat(full);
      const isRetired = isAnyKeyRetired(keys, active.retiredIssues);
      const subEntries = safeReaddir(full);

      // hct.* temp hostcheck scratch dirs with no evidence files at root.
      const hasEvidenceFiles = subEntries.some(e => e.isFile() && /\.(?:json|md|done|log|sha|py)$/i.test(e.name));
      if (/^hct\./.test(entry.name) && !hasEvidenceFiles) {
        if (!isRetired && entryStat && nowMs - entryStat.mtimeMs < minAgeMs) {
          skippedActive.push({ path: full, reason: "recent hostcheck temp dir" });
          continue;
        }
        recordCandidate({
          category: "hostcheck-copies",
          targetPath: full,
          kind: "dir",
          rootAnchor,
          reason: "duplicate hostcheck temp build/checkout dir",
        });
        continue;
      }

      // Direct repo checkout/worktree inside hostcheck/ (e.g. hc-w258-*, release-*).
      if (isRepoCopyDirectory(entry.name, subEntries)) {
        if (!isRetired && entryStat && nowMs - entryStat.mtimeMs < minAgeMs) {
          skippedActive.push({ path: full, reason: "recent hostcheck checkout" });
          continue;
        }
        const commonDir = extractGitWorktreeCommonDir(full);
        recordCandidate({
          category: "hostcheck-copies",
          targetPath: full,
          kind: "dir",
          rootAnchor,
          reason: "duplicate hostcheck repo copy",
          commonDir,
        });
        continue;
      }

      // Otherwise keep logs/results (like archive-w265-*) and only prune regenerable build/cache subdirs inside.
      for (const sub of subEntries) {
        if (sub.isSymbolicLink() || !sub.isDirectory()) continue;
        const subFull = path.join(full, sub.name);
        if (isProtected(subFull, { checkCwd: true })) continue;
        if (REGENERABLE_BUILD_DIRS.has(sub.name) || CODEX_HOME_NAME_RE.test(sub.name)) {
          recordCandidate({
            category: "hostcheck-copies",
            targetPath: subFull,
            kind: "dir",
            rootAnchor,
            reason: `regenerable ${sub.name} inside hostcheck`,
          });
        }
      }
    }
  };

  // Helper to scan merged verify-wt* worktrees.
  const scanVerifyWorktrees = (wtContainer, rootAnchor) => {
    const st = safeLstat(wtContainer);
    if (!st?.isDirectory() || st.isSymbolicLink() || !proc.available) return;
    const mergedPrCache = new Map();
    const mainRefCache = new Map();

    const mainRefFor = wtDir => {
      const common = readGitDirCommonDir(wtDir, gitExec) ?? wtDir;
      if (mainRefCache.has(common)) return { common, ref: mainRefCache.get(common) };
      let ref = null;
      for (const candidate of ["origin/main", "main"]) {
        const check = gitExec(wtDir, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]);
        if (check?.status === 0) { ref = candidate; break; }
      }
      mainRefCache.set(common, ref);
      return { common, ref };
    };

    const mergedPrNumbers = (wtDir, common, mainRef) => {
      const cacheKey = `${common}:${mainRef}`;
      if (mergedPrCache.has(cacheKey)) return mergedPrCache.get(cacheKey);
      const set = new Set();
      const log = gitExec(wtDir, ["log", "-n", "1000", mainRef, "--format=%s"]);
      if (log?.status === 0 && log.stdout) {
        for (const match of log.stdout.matchAll(/\(#(\d+)\)/g)) set.add(match[1]);
      }
      mergedPrCache.set(cacheKey, set);
      return set;
    };

    for (const entry of safeReaddir(wtContainer)) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (!matchesIssueFilter(entry.name, issueFilter)) continue;
      const full = path.join(wtContainer, entry.name);
      const keys = extractIssueKeys(entry.name);
      if (isAnyKeyActive(keys, active.activeIssues, entry.name) || isProtected(full, { checkCwd: true })) {
        skippedActive.push({ path: full, reason: "active verify worktree" });
        continue;
      }
      if (!safeLstat(path.join(full, ".git"))) continue;
      const status = gitExec(full, ["status", "--porcelain", "--untracked-files=normal"]);
      if (status?.status !== 0 || (status.stdout ?? "").trim().length > 0) {
        skippedActive.push({ path: full, reason: "dirty or unreadable verify worktree" });
        continue;
      }
      const { common, ref: mainRef } = mainRefFor(full);
      if (!mainRef) continue;

      let merged = false;
      const anc = gitExec(full, ["merge-base", "--is-ancestor", "HEAD", mainRef]);
      if (anc?.status === 0) {
        merged = true;
      } else {
        const prMatch = PR_DIR_RE.exec(entry.name);
        if (prMatch && mergedPrNumbers(full, common, mainRef).has(prMatch[1])) {
          merged = true;
        }
      }
      if (!merged) {
        skippedActive.push({ path: full, reason: "unmerged verify worktree" });
        continue;
      }
      const commonDir = extractGitWorktreeCommonDir(full) ?? (common !== full ? common : null);
      recordCandidate({
        category: "verify-worktrees",
        targetPath: full,
        kind: "dir",
        rootAnchor,
        reason: `merged verify worktree (${mainRef})`,
        commonDir,
      });
    }
  };

  // Helper to scan empty probe dirs under workbench-probes*.
  const scanEmptyProbes = (probesRoot, rootAnchor) => {
    const st = safeLstat(probesRoot);
    if (!st?.isDirectory() || st.isSymbolicLink() || !proc.available) return;
    const probeGraceMs = Math.min(minAgeMs, 5 * 60 * 1000);
    for (const entry of safeReaddir(probesRoot)) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const full = path.join(probesRoot, entry.name);
      const entryStat = safeLstat(full);
      if (entryStat && nowMs - entryStat.mtimeMs < probeGraceMs) continue;
      const check = isEmptyDirTree(full, isProtected);
      if (!check.empty) continue;
      recordCandidate({
        category: "empty-probe-dirs",
        targetPath: full,
        kind: "dir",
        rootAnchor,
        reason: "empty workbench probe directory",
        presetCounts: { files: 0, dirs: 1 + check.dirs, bytes: 0, physicalBytes: 0 },
      });
    }
  };

  // Helper to prune old control.json.pre-update-* beyond the last N.
  const scanPreUpdateBackups = (orchRoot, rootAnchor) => {
    const items = [];
    for (const entry of safeReaddir(orchRoot)) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const m = PRE_UPDATE_RE.exec(entry.name);
      if (!m) continue;
      const full = path.join(orchRoot, entry.name);
      if (active.activeSnapshots.has(path.resolve(full))) continue;
      const st = safeLstat(full);
      if (!st) continue;
      items.push({ full, name: entry.name, version: m[1], mtimeMs: st.mtimeMs });
    }
    items.sort((a, b) => (b.mtimeMs - a.mtimeMs) || compareSemverDesc(a.version, b.version) || b.name.localeCompare(a.name));
    for (const item of items.slice(keepPreUpdate)) {
      recordCandidate({
        category: "control-pre-update",
        targetPath: item.full,
        kind: "file",
        rootAnchor,
        reason: `old control.json.pre-update backup beyond last ${keepPreUpdate}`,
      });
    }
  };

  // Helper to prune old releases/<40hex> beyond the last N, keeping current/previous/active.
  const scanOldReleases = (releasesRoot, rootAnchor) => {
    const st = safeLstat(releasesRoot);
    if (!st?.isDirectory() || st.isSymbolicLink() || !proc.available) return;
    const commits = [];
    for (const entry of safeReaddir(releasesRoot)) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(releasesRoot, entry.name);
      if (entry.isDirectory() && SHA40_RE.test(entry.name)) {
        const manifest = safeReadJson(path.join(full, "release-manifest.json"));
        const entryStat = safeLstat(full);
        const publishedMs = Date.parse(manifest?.publishedAt ?? "") || entryStat?.mtimeMs || 0;
        commits.push({ commit: entry.name.toLowerCase(), full, publishedMs });
      } else {
        const sm = STAGING_RELEASE_RE.exec(entry.name);
        if (sm) {
          const pid = Number(sm[1]);
          const entryStat = safeLstat(full);
          if (!proc.livePids.has(pid) && (!entryStat || nowMs - entryStat.mtimeMs >= minAgeMs)) {
            recordCandidate({
              category: "old-releases",
              targetPath: full,
              kind: entry.isDirectory() ? "dir" : "file",
              rootAnchor,
              reason: "abandoned release staging artifact (dead PID)",
            });
          }
        }
      }
    }
    commits.sort((a, b) => (b.publishedMs - a.publishedMs) || b.commit.localeCompare(a.commit));
    for (const item of commits.slice(keepReleases)) {
      if (active.activeReleaseCommits.has(item.commit) || isProtected(item.full, { checkCwd: true })) {
        skippedActive.push({ path: item.full, reason: "pinned or active release" });
        continue;
      }
      recordCandidate({
        category: "old-releases",
        targetPath: item.full,
        kind: "dir",
        rootAnchor,
        reason: `old release copy beyond last ${keepReleases}`,
      });
    }
  };

  // Helper to prune stale codex-home copies in evidence/<prod>/review-sessions/.
  const scanReviewSessions = (sessionsRoot, rootAnchor) => {
    const st = safeLstat(sessionsRoot);
    if (!st?.isDirectory() || st.isSymbolicLink() || !proc.available) return;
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
      const sessStat = safeLstat(sessFile) ?? safeLstat(scopeDir);
      const isRetired = isAnyKeyRetired(keys, active.retiredIssues);
      if (!isRetired && sessStat && nowMs - sessStat.mtimeMs < minAgeMs) {
        skippedActive.push({ path: scopeDir, reason: "recent review session" });
        continue;
      }
      for (const child of safeReaddir(scopeDir)) {
        if (child.isSymbolicLink() || !child.isDirectory()) continue;
        if (!CODEX_HOME_NAME_RE.test(child.name)) continue;
        const full = path.join(scopeDir, child.name);
        if (isProtected(full, { checkCwd: true })) continue;
        recordCandidate({
          category: "codex-home-copies",
          targetPath: full,
          kind: "dir",
          rootAnchor,
          reason: "codex-home copy inside retired review-session",
        });
      }
    }
  };

  // ---- Execute discovery across all configured roots ----

  // 1. State-root-level targets.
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

    // Top-level qa-copies* and qa-work*
    if (!productFilter || issueFilter) {
      for (const name of ["qa-copies", "qa-copies.noindex", "qa-work", "qa-work.noindex"]) {
        scanCopyContainer(path.join(stateRoot, name), stateRoot);
      }
    }

    // Top-level verify-wt* and workbench-probes* and releases/
    if (!productFilter) {
      for (const name of ["verify-wt", "verify-wt.noindex"]) {
        scanVerifyWorktrees(path.join(stateRoot, name), stateRoot);
      }
      if (!issueFilter) {
        for (const name of ["workbench-probes", "workbench-probes.noindex"]) {
          scanEmptyProbes(path.join(stateRoot, name), stateRoot);
        }
        scanOldReleases(path.join(stateRoot, "releases"), stateRoot);
      }
    }

    // Per-product evidence/<prod>/qa and evidence/<prod>/review-sessions
    const evidenceBase = path.join(stateRoot, "evidence");
    for (const prodEntry of safeReaddir(evidenceBase)) {
      if (prodEntry.isSymbolicLink() || !prodEntry.isDirectory()) continue;
      if (productFilter && prodEntry.name !== productFilter) continue;
      const prodEvidence = path.join(evidenceBase, prodEntry.name);
      scanQaRoot(path.join(prodEvidence, "qa"), stateRoot);
      scanReviewSessions(path.join(prodEvidence, "review-sessions"), stateRoot);
    }
  }

  // 2. Per-product orchestrator/<prod>/ targets.
  for (const orchRoot of targetOrchestratorRoots) {
    const anchor = stateRoot ?? orchRoot;
    for (const name of ["qa-copies", "qa-copies.noindex", "qa-work", "qa-work.noindex"]) {
      scanCopyContainer(path.join(orchRoot, name), anchor);
    }
    scanQaRoot(path.join(orchRoot, "qa"), anchor);
    scanHostcheckDir(path.join(orchRoot, "hostcheck"), anchor);

    // Regenerable .app build outputs in orchestrator/<prod>/builds/.
    const buildsDir = path.join(orchRoot, "builds");
    if (safeLstat(buildsDir)?.isDirectory() && proc.available) {
      for (const entry of safeReaddir(buildsDir)) {
        if (entry.isSymbolicLink() || !entry.isDirectory() || !entry.name.endsWith(".app")) continue;
        if (!matchesIssueFilter(entry.name, issueFilter)) continue;
        const full = path.join(buildsDir, entry.name);
        const keys = extractIssueKeys(entry.name);
        if (isAnyKeyActive(keys, active.activeIssues, entry.name) || isProtected(full, { checkCwd: true })) {
          skippedActive.push({ path: full, reason: "active build output" });
          continue;
        }
        const entryStat = safeLstat(full);
        if (!isAnyKeyRetired(keys, active.retiredIssues) && entryStat && nowMs - entryStat.mtimeMs < minAgeMs) {
          skippedActive.push({ path: full, reason: "recent build output" });
          continue;
        }
        recordCandidate({
          category: "build-caches",
          targetPath: full,
          kind: "dir",
          rootAnchor: anchor,
          reason: "regenerable .app build output",
        });
      }
    }

    if (!issueFilter) {
      scanPreUpdateBackups(orchRoot, anchor);
    }
  }

  // 3. Apply removals when not dry-run (non-blocking: errors are collected, never fatal).
  const removed = [];
  if (!dryRun) {
    for (const item of candidates) {
      try {
        if (item.kind === "symlink") {
          const currentStat = safeLstat(item.path);
          if (currentStat?.isSymbolicLink()) {
            fs.unlinkSync(item.path);
            removed.push(item);
          }
        } else if (item.kind === "file") {
          const currentStat = safeLstat(item.path);
          if (currentStat?.isFile() && !currentStat.isSymbolicLink()) {
            fs.unlinkSync(item.path);
            removed.push(item);
          }
        } else if (item.kind === "dir") {
          const currentStat = safeLstat(item.path);
          if (currentStat?.isDirectory() && !currentStat.isSymbolicLink()) {
            fs.rmSync(item.path, { recursive: true, force: true });
            removed.push(item);
          }
        }
      } catch (error) {
        errors.push({ path: item.path, message: error.message });
      }
    }
    // Prune dead git worktree administrative links non-blockingly.
    for (const commonDir of gitPruneCommonDirs) {
      try {
        if (safeLstat(commonDir)?.isDirectory()) {
          gitExec(commonDir, ["worktree", "prune"]);
        }
      } catch {}
    }
  }

  // 4. Plain-file secrets report (paths ONLY, never print values).
  const secretPlainFiles = scanSecrets
    ? scanPlainSecretFiles({ stateRoot, orchestratorRoots: targetOrchestratorRoots, productFilter })
    : [];

  // 5. Aggregate totals by category.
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
}

function formatGb(bytes) {
  return `${(bytes / 1e9).toFixed(2)} GB`;
}

export function formatHousekeepReport(result) {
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
  lines.push(
    `  - video: ${result.media.byKind.video.files} files (${formatGb(result.media.byKind.video.bytes)})`,
  );
  lines.push(
    `  - trace: ${result.media.byKind.trace.files} files (${formatGb(result.media.byKind.trace.bytes)})`,
  );
  lines.push(
    `  - screenshot: ${result.media.byKind.screenshot.files} files (${formatGb(result.media.byKind.screenshot.bytes)})`,
  );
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

function hasCleanableStandaloneContent(root) {
  for (const name of ["qa", "qa-copies", "qa-copies.noindex", "qa-work", "qa-work.noindex", "hostcheck", "builds"]) {
    if (safeLstat(path.join(root, name))?.isDirectory()) return true;
  }
  let preCount = 0;
  for (const entry of safeReaddir(root)) {
    if (PRE_UPDATE_RE.test(entry.name)) {
      preCount += 1;
      if (preCount > DEFAULT_KEEP_PRE_UPDATE) return true;
    }
  }
  return false;
}

export function spawnHousekeepBackground({
  orchestratorRoot = null,
  stateRoot = null,
  product = null,
  issue = null,
  reason = "auto",
  scriptPath = SELF_PATH,
} = {}) {
  try {
    let resolvedState = stateRoot ? path.resolve(stateRoot) : null;
    let resolvedProduct = product;
    const resolvedOrch = orchestratorRoot ? path.resolve(orchestratorRoot) : null;
    if (!resolvedState && resolvedOrch) {
      const derived = resolveStateRootFromOrchestrator(resolvedOrch);
      if (derived.stateRoot) {
        resolvedState = derived.stateRoot;
        resolvedProduct ??= derived.product;
      } else if (reason === "retire" && !hasCleanableStandaloneContent(resolvedOrch)) {
        return { spawned: false, reason: "standalone-nothing-to-clean" };
      }
    }
    const logBase = resolvedState ?? resolvedOrch;
    if (!logBase || !safeLstat(logBase)?.isDirectory()) {
      return { spawned: false, reason: "missing-root" };
    }
    const cliArgs = [scriptPath, "--background"];
    if (resolvedState) cliArgs.push("--state-root", resolvedState);
    if (resolvedOrch && !resolvedState) cliArgs.push("--orchestrator-root", resolvedOrch);
    if (resolvedProduct) cliArgs.push("--product", resolvedProduct);
    if (issue) cliArgs.push("--issue", issue);

    const logFile = path.join(logBase, "housekeep.log");
    const logFd = fs.openSync(logFile, "a", 0o600);
    try {
      const child = spawn(process.execPath, cliArgs, {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env: { ...process.env, MONO_HOUSEKEEP_REASON: reason },
      });
      child.unref();
      return { spawned: true, pid: child.pid ?? null, logFile };
    } finally {
      fs.closeSync(logFd);
    }
  } catch {
    return { spawned: false, reason: "spawn-error" };
  }
}

export function watcherHousekeepIntervalMs(env = process.env) {
  const raw = Number(env?.MONO_HOUSEKEEP_AWAKE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_WATCHER_HOUSEKEEP_AWAKE_MS;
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

// Runs at most once per watcher day (24h awake time, excluding Mac sleep via awakeWindow).
// Non-blocking: only spawns a background pass that logs to housekeep.log.
export function maybeTriggerWatcherHousekeep({
  root,
  nowMs = Date.now(),
  startedAtMs = nowMs,
  getPower = () => null,
  intervalMs = watcherHousekeepIntervalMs(),
  spawnBg = spawnHousekeepBackground,
  readProcesses = null,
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
        atomicJson(stateFile, { anchorMs, lastRunMs: null, lastRunAt: null, pid: null });
      } catch {}
    }

    // Fast wall-clock short-circuit before reading pmset power log.
    const wallElapsedMs = Math.max(0, nowMs - anchorMs);
    if (wallElapsedMs < intervalMs) {
      return { triggered: false, reason: "wall-window", wallElapsedMs };
    }
    const awake = awakeWindow(anchorMs, nowMs, getPower());
    if (awake.ms < intervalMs) {
      return { triggered: false, reason: "awake-window", awakeMs: awake.ms };
    }
    if (Number.isSafeInteger(state?.pid) && isPidLive(state.pid, readProcesses)) {
      return { triggered: false, reason: "already-running", pid: state.pid };
    }

    const launched = spawnBg({
      orchestratorRoot: derived.stateRoot ? null : resolvedOrch,
      stateRoot: derived.stateRoot ?? null,
      reason: "watcher-daily",
    });
    if (launched?.spawned) {
      try {
        atomicJson(stateFile, {
          anchorMs,
          lastRunMs: nowMs,
          lastRunAt: new Date(nowMs).toISOString(),
          pid: launched.pid ?? null,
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
    scanSecrets: undefined,
    stateRoot: null,
    orchestratorRoot: null,
    product: null,
    issue: null,
    keepPreUpdate: DEFAULT_KEEP_PRE_UPDATE,
    keepReleases: DEFAULT_KEEP_RELEASES,
    minAgeMs: DEFAULT_MIN_AGE_MS,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--background") opts.background = true;
    else if (arg === "--no-secrets-scan") opts.scanSecrets = false;
    else if (arg === "--secrets-scan") opts.scanSecrets = true;
    else if (arg === "--state-root") opts.stateRoot = argv[(i += 1)];
    else if (arg === "--orchestrator-root") opts.orchestratorRoot = argv[(i += 1)];
    else if (arg === "--product") opts.product = argv[(i += 1)];
    else if (arg === "--issue") opts.issue = argv[(i += 1)];
    else if (arg === "--keep-pre-update") opts.keepPreUpdate = Number.parseInt(argv[(i += 1)] ?? "", 10);
    else if (arg === "--keep-releases") opts.keepReleases = Number.parseInt(argv[(i += 1)] ?? "", 10);
    else if (arg === "--min-age-sec") opts.minAgeMs = Number.parseInt(argv[(i += 1)] ?? "", 10) * 1000;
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
  "  --background               Low-priority background pass (logs one summary line, never blocks)",
  "  --no-secrets-scan          Skip plain-file token/PEM path scan",
  "  --keep-pre-update <n>      Number of control.json.pre-update-* backups to keep (default 3)",
  "  --keep-releases <n>        Number of releases/<commit> copies to keep (default 3)",
  "  --min-age-sec <n>          Grace period in seconds for unkeyed copies (default 3600)",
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
      console.log(
        `${stamp} housekeep(${reason}) state=${result.stateRoot ?? "standalone"}` +
        `${result.productFilter ? ` product=${result.productFilter}` : ""}` +
        `${result.issueFilter ? ` issue=${result.issueFilter}` : ""}` +
        ` removed=${result.totals.entries} skippedActive=${result.skippedActiveCount}` +
        ` errors=${result.errors.length}` +
        `${result.spotlightMarker ? ` noindex=${result.spotlightMarker.action}` : ""}`,
      );
    } else {
      console.log(formatHousekeepReport(result));
    }
  } catch (error) {
    console.error(`housekeep: ${error.message}`);
    // Non-blocking in background mode; exit 2 only on explicit CLI usage errors.
    process.exitCode = process.argv.includes("--background") ? 0 : 2;
  }
}

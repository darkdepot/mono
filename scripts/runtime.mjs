import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { packDefaults, hasPackDefaults, readBaseConfig, resolveAliases, modelChoiceRole, overlayChoices, CHOICES_FILE, TRANSPORT_ENGINES, shipBotChecks as settingsShipBotChecks, deliveryConfig as settingsDeliveryConfig } from "./settings.mjs";
import { withProfile } from "./model-profiles.mjs";
import { resolvePackSkillPath } from "./host-entry-core.mjs";
import { currentName, isMonoHomeName, monoHome } from "./mono-home.mjs";

// Command arguments may spell the Mono folder through its own link (~/.mono or the old name). Every script reads them
// after this module, so the checks below that require link-free paths see the real folder.
for (let i = 2; i < process.argv.length; i++) {
  const [, flag, value] = /^(--[\w-]+=)?(\/.*)$/s.exec(process.argv[i]) ?? [];
  if (value) process.argv[i] = (flag ?? '') + currentName(value);
}

export const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
export const SURFACE_REVISION = 6;
// Collection receipts: the review round on the head; the worker runs the verification (exitCode null).
export const REVIEW_PRODUCER = "gate-review-v3";
export const BOUND_PACK_ENV = "MONO_BOUND_PACK_ROOT";
export function boundPackRoot(env = process.env) {
  const value = env?.[BOUND_PACK_ENV];
  if (typeof value !== 'string' || !path.isAbsolute(value)) return null;
  try {
    const info = fs.lstatSync(value, { throwIfNoEntry: false });
    return info?.isDirectory() ? fs.realpathSync(value) : null;
  } catch {
    return null;
  }
}
// The same variable for a Codex chat: null only when it is not set, a release that is gone is named.
export function inheritedPack(env = process.env) {
  const value = env?.[BOUND_PACK_ENV];
  if (typeof value !== 'string' || !value.trim()) return null;
  const packRoot = path.resolve(value.trim()), file = path.join(packRoot, 'VERSION');
  if (!fs.lstatSync(packRoot, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`привязанный каталог Mono отсутствует: ${packRoot}`);
  const version = fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(file, 'utf8').trim();
  if (!version) throw new Error(`в привязанном каталоге Mono отсутствует VERSION: ${packRoot}`);
  return { packRoot, version };
}
export function runtimePackRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}
export function packLayout(root = runtimePackRoot()) {
  if (!path.isAbsolute(root ?? '')) throw new Error('absolute packRoot required');
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory())
    throw new Error(`pack folder missing: ${root}; start a new attempt`);
  root = fs.realpathSync(root);
  return {
    root,
    identity() {
      return { packVersion: fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim(), surfaceRevision: SURFACE_REVISION };
    },
    skill: name => resolvePackSkillPath(root, name).skillPath ?? path.join(root, `skills/${name}`, 'SKILL.md'),
    template: name => path.join(root, 'templates', name),
    file: name => path.join(root, name),
    policyDirectory: path.join(root, 'references'),
    script: name => path.join(root, 'scripts', name),
  };
}
// MONO-518: the task's own release fragment (<fragmentDir>/<KEY>.md) is always inside the task's scope;
// other fragments and the rest of the directory are not. Null without a landing fragment dir or an issue key.
export function ownFragment(landing, issue) {
  const dir = landing?.changelog?.fragmentDir;
  return dir && /^[A-Z][A-Z0-9]*-[1-9][0-9]*$/.test(issue ?? "") ? `${dir.replace(/\/$/, "")}/${issue}.md` : null;
}
export function validateLanding(config) {
  if (config.landing === undefined) return null;
  const require = (condition, message) => { if (!condition) throw new Error(`landing: ${message}`); };
  const object = (value, keys, label) => {
    require(value && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
    require(Object.keys(value).every(key => keys.includes(key)), `${label} contains unknown keys`);
  };
  const relative = (value, label, directory = false) => {
    require(typeof value === "string" && value.trim() && !value.includes("\\") && !value.includes("\0") &&
      !path.posix.isAbsolute(value) && !/^[A-Za-z]:/.test(value), `${label} must be a repository-relative path`);
    const parts = (directory ? value.replace(/\/$/, "") : value).split("/");
    require(parts.every(part => part && part !== "." && part !== ".."), `${label} has invalid path segments`);
  };
  const landing = config.landing;
  object(landing, ["serialPaths", "changelog", "validation", "install"], "landing");
  if (landing.serialPaths !== undefined) {
    require(Array.isArray(landing.serialPaths), "serialPaths must be an array");
    for (const entry of landing.serialPaths) relative(entry, "serialPaths entry", true);
    require(new Set(landing.serialPaths).size === landing.serialPaths.length, "serialPaths contains duplicates");
  }
  if (landing.changelog !== undefined) {
    object(landing.changelog, ["fragmentDir", "target", "heading"], "changelog");
    relative(landing.changelog.fragmentDir, "changelog.fragmentDir", true);
    relative(landing.changelog.target, "changelog.target");
    require(typeof landing.changelog.heading === "string" && landing.changelog.heading.trim() &&
      !/[\r\n]/.test(landing.changelog.heading), "changelog.heading must be a non-empty line");
  }
  if (landing.validation !== undefined) {
    object(landing.validation, ["check", "timeoutSec"], "validation");
    require(typeof landing.validation.check === "string" && landing.validation.check.trim(), "validation.check must be non-empty");
    require(Number.isInteger(landing.validation.timeoutSec) && landing.validation.timeoutSec > 0, "validation.timeoutSec must be a positive integer");
  }
  if (landing.install !== undefined) require(["per-merge", "wave-drain"].includes(landing.install), "install must be per-merge or wave-drain");
  return landing;
}

export function changedPaths(worktree, base, head) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", GIT_NO_LAZY_FETCH: "1" });
  return execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "advice.graftFileDeprecated=false", "diff", "--no-renames", "--name-only", "-z", base, head, "--"],
    { cwd: worktree, env, encoding: "utf8" }).split("\0").filter(Boolean);
}
export function resolvedLocation(file) {
  if (!path.isAbsolute(file ?? "")) throw new Error("absolute evidence/root/worktree paths required");
  if (fs.existsSync(file)) return fs.realpathSync(file);
  return path.join(resolvedLocation(path.dirname(file)), path.basename(file));
}
const DARWIN_DATA_VOLUME = "/System/Volumes/Data";
const normalizePathKey = (value, platform = process.platform) =>
  platform === "darwin" ? value.normalize("NFD").toLowerCase() : value;
const DARWIN_DATA_KEY = normalizePathKey(DARWIN_DATA_VOLUME, "darwin");
function darwinSpellingsOfResolved(resolved, platform = process.platform) {
  if (platform !== "darwin") return [resolved];
  const spellings = new Set([resolved]);
  const key = normalizePathKey(resolved, platform);
  if (key.startsWith(DARWIN_DATA_KEY + "/")) {
    spellings.add(resolved.slice(DARWIN_DATA_VOLUME.length));
  } else if (resolved !== "/" && key !== DARWIN_DATA_KEY) {
    spellings.add(DARWIN_DATA_VOLUME + resolved);
  }
  return [...spellings];
}
export function darwinPathSpellings(file, platform = process.platform) {
  return darwinSpellingsOfResolved(resolvedLocation(file), platform);
}
function pathAncestorsAndSelf(value) {
  const result = [];
  let current = value;
  while (true) {
    result.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return result;
}
function tailIsPrefix(prefix, target) {
  return prefix.length <= target.length && prefix.every((part, index) => target[index] === part);
}
export function createPathCache(platform = process.platform) {
  const resolvedCache = new Map();
  const lstatCache = new Map();
  const existsCache = new Map();
  const anchorCache = new Map();
  const ancestorInodesCache = new Map();

  const resolve = file => {
    if (!path.isAbsolute(file ?? "")) throw new Error("absolute evidence/root/worktree paths required");
    if (resolvedCache.has(file)) return resolvedCache.get(file);
    let result;
    let stat;
    let statFailed = false;
    try { stat = lstat(file); } catch { statFailed = true; }
    if (!statFailed && stat === null) {
      const parent = path.dirname(file);
      result = parent === file ? file : path.join(resolve(parent), path.basename(file));
    } else {
      try {
        result = fs.realpathSync(file);
      } catch (error) {
        if (!["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG"].includes(error?.code) && fs.existsSync(file)) throw error;
        const parent = path.dirname(file);
        result = parent === file ? file : path.join(resolve(parent), path.basename(file));
      }
    }
    resolvedCache.set(file, result);
    return result;
  };
  const lstat = file => {
    if (lstatCache.has(file)) return lstatCache.get(file);
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }) ?? null;
    lstatCache.set(file, stat);
    return stat;
  };
  const exists = file => {
    if (existsCache.has(file)) return existsCache.get(file);
    const stat = lstat(file);
    const value = stat === null ? false : !stat.isSymbolicLink() ? true : fs.existsSync(file);
    existsCache.set(file, value);
    return value;
  };
  const anchor = targetPath => {
    const resolved = resolve(targetPath);
    if (anchorCache.has(resolved)) return anchorCache.get(resolved);
    const tail = [];
    let current = resolved;
    let result;
    while (true) {
      const stat = lstat(current);
      if (stat) {
        result = {
          resolved,
          anchor: current,
          dev: stat.dev,
          ino: stat.ino,
          inodeKey: `${stat.dev}:${stat.ino}`,
          tail: tail.reverse().map(part => normalizePathKey(part, platform)),
        };
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        result = {
          resolved,
          anchor: current,
          dev: null,
          ino: null,
          inodeKey: null,
          tail: tail.reverse().map(part => normalizePathKey(part, platform)),
        };
        break;
      }
      tail.push(path.basename(current));
      current = parent;
    }
    anchorCache.set(resolved, result);
    return result;
  };
  const ancestorInodeKeys = current => {
    if (ancestorInodesCache.has(current)) return ancestorInodesCache.get(current);
    const parent = path.dirname(current);
    const parentKeys = parent === current ? [] : ancestorInodeKeys(parent);
    const stat = lstat(current);
    const keys = stat ? [`${stat.dev}:${stat.ino}`, ...parentKeys] : parentKeys;
    ancestorInodesCache.set(current, keys);
    return keys;
  };
  const spellings = targetPath => darwinSpellingsOfResolved(resolve(targetPath), platform);
  const samePhysical = (left, right) => {
    const a = anchor(left);
    const b = anchor(right);
    if (a.dev !== null && b.dev !== null) {
      if (a.dev === b.dev && a.ino === b.ino) {
        if (a.tail.length === b.tail.length && a.tail.every((part, index) => b.tail[index] === part)) return true;
      } else if (a.tail.length === 0 && b.tail.length === 0) {
        return false;
      }
    }
    const aKeys = new Set(darwinSpellingsOfResolved(a.resolved, platform).map(value => normalizePathKey(value, platform)));
    return darwinSpellingsOfResolved(b.resolved, platform).some(value => aKeys.has(normalizePathKey(value, platform)));
  };
  const sameOrAncestorInode = (ancestorPath, targetPath) => {
    const a = anchor(ancestorPath);
    const t = anchor(targetPath);
    if (a.inodeKey === null || t.inodeKey === null) return false;
    if (a.tail.length > 0) {
      return a.inodeKey === t.inodeKey && tailIsPrefix(a.tail, t.tail);
    }
    return ancestorInodeKeys(t.anchor).includes(a.inodeKey);
  };
  const isSameOrAncestor = (ancestorPath, targetPath) => {
    if (sameOrAncestorInode(ancestorPath, targetPath)) return true;
    const prefix = value => value.endsWith(path.sep) ? value : value + path.sep;
    const aList = spellings(ancestorPath).map(value => normalizePathKey(value, platform));
    const tList = spellings(targetPath).map(value => normalizePathKey(value, platform));
    return aList.some(a => tList.some(t => t === a || t.startsWith(prefix(a))));
  };
  const overlap = (left, right) => isSameOrAncestor(left, right) || isSameOrAncestor(right, left);

  return {
    platform,
    resolve,
    lstat,
    exists,
    anchor,
    ancestorInodeKeys,
    spellings,
    samePhysicalPath: samePhysical,
    isSameOrAncestorPath: isSameOrAncestor,
    pathsOverlap: overlap,
  };
}
function trieInsert(rootNode, tail) {
  let node = rootNode;
  for (const part of tail) {
    let next = node.children.get(part);
    if (!next) {
      next = { terminal: false, children: new Map() };
      node.children.set(part, next);
    }
    node = next;
  }
  node.terminal = true;
}
function trieHasPrefix(rootNode, tail) {
  let node = rootNode;
  for (const part of tail) {
    node = node.children.get(part);
    if (!node) return false;
    if (node.terminal) return true;
  }
  return false;
}
function trieHasExtension(rootNode, tail) {
  let node = rootNode;
  for (const part of tail) {
    node = node.children.get(part);
    if (!node) return false;
  }
  return true;
}
export function createGrantIndex(roots, { platform = process.platform, cache } = {}) {
  const pathCache = cache ?? createPathCache(platform);
  const resolvedRoots = [...new Set(roots.map(pathCache.resolve))];
  const grantExactKeys = new Set();
  const grantAncestorOrSelfKeys = new Set();
  const existingGrantInodes = new Set();
  const grantAnchorAncestorInodes = new Set();
  const missingGrantTrieByAnchor = new Map();

  for (const resolved of resolvedRoots) {
    for (const spelling of darwinSpellingsOfResolved(resolved, platform)) {
      const key = normalizePathKey(spelling, platform);
      grantExactKeys.add(key);
      for (const ancestor of pathAncestorsAndSelf(key)) grantAncestorOrSelfKeys.add(ancestor);
    }
    const g = pathCache.anchor(resolved);
    if (g.inodeKey === null) continue;
    for (const ancestorInode of pathCache.ancestorInodeKeys(g.anchor)) {
      grantAnchorAncestorInodes.add(ancestorInode);
    }
    if (g.tail.length === 0) {
      existingGrantInodes.add(g.inodeKey);
    } else {
      let trie = missingGrantTrieByAnchor.get(g.inodeKey);
      if (!trie) {
        trie = { terminal: false, children: new Map() };
        missingGrantTrieByAnchor.set(g.inodeKey, trie);
      }
      trieInsert(trie, g.tail);
    }
  }

  const hasAncestorGrant = target => {
    const resolved = pathCache.resolve(target);
    if (resolvedRoots.length === 0) return false;
    for (const spelling of darwinSpellingsOfResolved(resolved, platform)) {
      const key = normalizePathKey(spelling, platform);
      for (const ancestor of pathAncestorsAndSelf(key)) {
        if (grantExactKeys.has(ancestor)) return true;
      }
    }
    const t = pathCache.anchor(resolved);
    if (t.inodeKey === null) return false;
    for (const ancestorInode of pathCache.ancestorInodeKeys(t.anchor)) {
      if (existingGrantInodes.has(ancestorInode)) return true;
    }
    if (t.tail.length > 0) {
      const trie = missingGrantTrieByAnchor.get(t.inodeKey);
      if (trie && trieHasPrefix(trie, t.tail)) return true;
    }
    return false;
  };

  const hasOverlap = target => {
    const resolved = pathCache.resolve(target);
    if (resolvedRoots.length === 0) return false;
    for (const spelling of darwinSpellingsOfResolved(resolved, platform)) {
      const key = normalizePathKey(spelling, platform);
      if (grantAncestorOrSelfKeys.has(key)) return true;
      for (const ancestor of pathAncestorsAndSelf(key)) {
        if (grantExactKeys.has(ancestor)) return true;
      }
    }
    const t = pathCache.anchor(resolved);
    if (t.inodeKey === null) return false;
    for (const ancestorInode of pathCache.ancestorInodeKeys(t.anchor)) {
      if (existingGrantInodes.has(ancestorInode)) return true;
    }
    if (t.tail.length === 0) {
      return grantAnchorAncestorInodes.has(t.inodeKey);
    }
    const trie = missingGrantTrieByAnchor.get(t.inodeKey);
    if (!trie) return false;
    return trieHasPrefix(trie, t.tail) || trieHasExtension(trie, t.tail);
  };

  const validateTarget = (target, label = "evidenceRoot") => {
    const resolved = pathCache.resolve(target);
    if (hasOverlap(resolved))
      throw new Error(`${label} must be outside worktree, orchestrator root and worker-writable roots (no overlapping grants)`);
    return resolved;
  };

  return { platform, cache: pathCache, hasAncestorGrant, hasOverlap, validateTarget };
}
export function samePhysicalPath(left, right, platform = process.platform) {
  return createPathCache(platform).samePhysicalPath(left, right);
}
export function isSameOrAncestorPath(ancestor, target, platform = process.platform) {
  return createPathCache(platform).isSameOrAncestorPath(ancestor, target);
}
export function pathsOverlap(left, right, platform = process.platform) {
  return createPathCache(platform).pathsOverlap(left, right);
}
export function validateEvidenceGrants(evidencePath, roots, label = "evidenceRoot", { platform = process.platform, cache, grantIndex } = {}) {
  if (grantIndex) return grantIndex.validateTarget(evidencePath, label);
  const pathCache = cache ?? createPathCache(platform);
  if (roots.length === 0) return pathCache.resolve(evidencePath);
  return createGrantIndex(roots, { platform, cache: pathCache }).validateTarget(evidencePath, label);
}
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
export const digest = (value) => crypto.createHash("sha256").update(canonical(value)).digest("hex");
function processCommandEnvironment() {
  const env = { ...process.env, LC_CTYPE: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" };
  delete env.LC_ALL;
  return env;
}
let cachedSelfProcessGroup = null; // { path, value }
let cachedSelfProcStart = null; // { path, tz, value }
let cachedSelfProcStartEpoch = null; // { path, value }
let cachedBootUuid = null;
let cachedBootEpochMs = null;

export function processGroupOf(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const pathEnv = process.env.PATH ?? "";
  if (pid === process.pid && cachedSelfProcessGroup !== null && cachedSelfProcessGroup.path === pathEnv) {
    return cachedSelfProcessGroup.value;
  }
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "pgid="], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    if (/^\d+$/.test(out)) {
      const group = Number(out);
      if (pid === process.pid) cachedSelfProcessGroup = { path: pathEnv, value: group };
      return group;
    }
  } catch {}
  try {
    const group = processTable({ commands: false, epochs: false }).find(row => row.pid === pid)?.group ?? null;
    if (pid === process.pid && group !== null) cachedSelfProcessGroup = { path: pathEnv, value: group };
    return group;
  } catch { return null; }
}
export function processStart(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const pathEnv = process.env.PATH ?? "";
  const tz = process.env.TZ ?? "";
  if (pid === process.pid && cachedSelfProcStart !== null && cachedSelfProcStart.path === pathEnv && cachedSelfProcStart.tz === tz) {
    return cachedSelfProcStart.value;
  }
  try {
    const value = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim() || null;
    if (pid === process.pid && value !== null) cachedSelfProcStart = { path: pathEnv, tz, value };
    return value;
  } catch { return null; }
}
function startEpoch(value) {
  const match = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(value.trim());
  if (!match) return null;
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(match[1]);
  return Date.UTC(Number(match[6]), month, Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5]));
}
function utcProcessEnvironment() {
  return { ...processCommandEnvironment(), LC_TIME: "C", TZ: "UTC" };
}
export function readStartEpoch(pid, run) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return startEpoch(run("ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8", env: utcProcessEnvironment(), stdio: ["ignore", "pipe", "pipe"]
  }));
}
export function processStartEpoch(pid) {
  const pathEnv = process.env.PATH ?? "";
  if (pid === process.pid && cachedSelfProcStartEpoch !== null && cachedSelfProcStartEpoch.path === pathEnv) {
    return cachedSelfProcStartEpoch.value;
  }
  try {
    const epoch = readStartEpoch(pid, execFileSync);
    if (pid === process.pid && Number.isFinite(epoch)) cachedSelfProcStartEpoch = { path: pathEnv, value: epoch };
    return epoch;
  } catch { return null; }
}
// Internal single-PID probe (`ps -p <pid>`). Returns `{ fallback: true }` when ps returns
// a non-6-column test-stub format so callers (e.g. lockTreeDead) can fall back cleanly to
// command-less processTable() without mixing stub rows with kernel PGID signals.
function probeSingleProcess(pid, { epoch = false } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { fallback: false, info: null };
  // Pass separate -o flags so both macOS BSD ps and Linux procps-ng suppress headers and emit all
  // six columns cleanly (procps-ng treats commas after `=` inside a single -o as custom header text).
  const result = spawnSync("ps", [
    "-p", String(pid),
    "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "stat=", "-o", "uid=", "-o", "lstart=",
  ], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  const line = String(result.stdout ?? "").split("\n").map(part => part.trim()).find(Boolean);
  if (!line) {
    const stderr = String(result.stderr ?? "").trim();
    if ((result.status === 0 || result.status === 1) && !stderr) return { fallback: false, info: null };
    if (/process id (?:too large|out of range)|(?:illegal|invalid) process id/i.test(stderr)) return { fallback: false, info: null };
    throw new Error(stderr || `ps -p ${pid} exited ${result.status}`);
  }
  const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(-?\d+)\s+(.+)$/.exec(line);
  if (!match) return { fallback: true, info: null };
  const rowPid = Number(match[1]);
  return {
    fallback: false,
    info: {
      pid: rowPid,
      ppid: Number(match[2]),
      group: Number(match[3]),
      state: match[4],
      uid: Number(match[5]),
      procStart: match[6].trim(),
      procStartEpoch: epoch ? processStartEpoch(rowPid) : null,
      command: "",
    },
  };
}
// Lightweight single-PID probe (`ps -p <pid>`) avoiding full processTable() and python3 sysctl scans.
// Returns null when the PID does not exist; falls back to command-less processTable() if ps returns
// a non-6-column test-stub format; throws when ps itself is unavailable.
export function processInfo(pid, { epoch = false } = {}) {
  const probe = probeSingleProcess(pid, { epoch });
  if (probe.fallback) {
    return processTable({ commands: false, epochs: epoch }).find(row => row.pid === pid) ?? null;
  }
  return probe.info;
}
export const NOINDEX_MARKER = ".metadata_never_index";
export function findMonoStateRoot(targetPath) {
  if (typeof targetPath !== "string" || !targetPath) return null;
  let active = null;
  try { active = monoHome(); } catch { /* ignore unavailable home */ }
  let current = path.resolve(currentName(targetPath));
  while (true) {
    if (isMonoHomeName(path.basename(current)) || (active && current === active)) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}
// Non-blocking: drops an empty .metadata_never_index file in Mono's own state folder so
// macOS Spotlight skips it without running mdutil or changing any macOS setting.
export function ensureNoIndexMarker(dir) {
  if (typeof dir !== "string" || !dir) return false;
  try {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return false;
    const marker = path.join(dir, NOINDEX_MARKER);
    const existing = fs.lstatSync(marker, { throwIfNoEntry: false });
    if (existing) return existing.isFile();
    const fd = fs.openSync(marker, "wx", 0o644);
    fs.closeSync(fd);
    return true;
  } catch {
    return false;
  }
}
// Like #764 test fixtures: Spotlight skips any folder named *.noindex and everything inside it.
export function mkdtempNoIndex(parent, prefix) {
  const unique = fs.mkdtempSync(path.join(parent, prefix));
  const noindex = `${unique}.noindex`;
  try {
    fs.renameSync(unique, noindex);
    return noindex;
  } catch {
    return unique;
  }
}
export function durableDirectory(dir) {
  if (fs.existsSync(dir)) {
    const stateRoot = findMonoStateRoot(dir);
    if (stateRoot) ensureNoIndexMarker(stateRoot);
    return;
  }
  const parent = path.dirname(dir);
  durableDirectory(parent);
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
  syncDir(parent);
  if (isMonoHomeName(path.basename(dir))) ensureNoIndexMarker(dir);
}
export function syncDir(dir) {
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
export function atomicJson(file, value, { durable = true } = {}) {
  if (durable) durableDirectory(path.dirname(file));
  else fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + "\n");
    if (durable) fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
  if (durable) syncDir(path.dirname(file));
}
function readDarwinCommands(pids) {
  const input = JSON.stringify({ pids });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = JSON.parse(execFileSync("python3", ["-I", "-S", "-c", darwinProcessProbe], {
        input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"]
      }));
      if (!Array.isArray(result) || (pids.includes(process.pid) && result.length === 0) ||
        result.some(row => !Array.isArray(row) || row.length !== 2 ||
          !pids.includes(row[0]) || typeof row[1] !== "string")) throw new Error("invalid process commands");
      return new Map(result);
    } catch {}
  }
  // Never fall back to Darwin ps command=/comm=/ucomm=: command=/comm= drop the
  // kernel executable path on custom argv[0] and leak envp on empty argv[0],
  // while ucomm= follows symlinks and drops paths. Fail closed instead.
  return new Map();
}
// A dedicated process group preserves descendants after their parent exits.
export function processTable({ commands = true, epochs = true } = {}) {
  // Preserve the existing caller-locale start identity, including legacy
  // records. Isolate the probe so group observers never see their own child.
  // Read commands separately so date parsing cannot consume argv.
  const output = execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,uid=,lstart="], { detached: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  let commandMap = new Map();
  if (commands) {
    if (process.platform === "darwin") {
      const pids = output.trim().split("\n").filter(Boolean).map(line => Number(line.trim().split(/\s+/)[0]));
      commandMap = readDarwinCommands(pids);
    } else {
      const commandOutput = execFileSync("ps", ["-ww", "-axo", "pid=,command="],
        { encoding: "utf8", env: processCommandEnvironment(), stdio: ["ignore", "pipe", "pipe"] });
      commandMap = new Map(commandOutput.split("\n").filter(line => line.trim()).map(line => {
        const match = /^\s*(\d+)(?:\s+(.*))?$/.exec(line);
        if (!match) throw new Error("process commands unavailable");
        return [Number(match[1]), match[2] ?? ""];
      }));
    }
  }
  let epochMap = new Map();
  if (epochs) {
    const utcOutput = execFileSync("ps", ["-axo", "pid=,lstart="],
      { encoding: "utf8", env: utcProcessEnvironment(), stdio: ["ignore", "pipe", "pipe"] });
    epochMap = new Map(utcOutput.split("\n").filter(line => line.trim()).map(line => {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!match) throw new Error("process start identities unavailable");
      return [Number(match[1]), startEpoch(match[2])];
    }));
  }
  return output.trim().split("\n").filter(Boolean).map(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(-?\d+)\s+(.+)$/.exec(line);
    if (!match) throw new Error("process tree unavailable");
    return { pid: Number(match[1]), ppid: Number(match[2]), group: Number(match[3]), state: match[4], procStart: match[6].trim(),
      procStartEpoch: epochMap.get(Number(match[1])) ?? null, command: commandMap.get(Number(match[1])) ?? "", uid: Number(match[5]) };
  });
}
// Darwin ps can consume environment entries when initial arguments are empty.
// Decode the kernel buffer once, retaining argv/environment boundaries.
const darwinProcessProbe = String.raw`
import ctypes, json, posixpath, sys
def decode(raw):
    if len(raw) < 4:
        return None
    argc = int.from_bytes(raw[:4], sys.byteorder, signed=True)
    if argc < 0 or argc > len(raw):
        return None
    end = raw.find(b"\0", 4)
    if end < 0:
        return None
    executable = raw[4:end]
    # Darwin's path area is pointer-aligned; modern macOS processes are 64-bit.
    # Skipping all NULs would consume empty argv entries and expose environment.
    pos = 4 + ((end + 1 - 4 + 7) // 8) * 8
    if pos > len(raw) or any(raw[end + 1:pos]):
        return None
    argv = []
    for _ in range(argc):
        end = raw.find(b"\0", pos)
        if end < 0:
            return None
        argv.append(raw[pos:end])
        pos = end + 1
    entries = [entry for entry in raw[pos:].split(b"\0") if entry]
    return executable, argv, entries
def read(pid, libc, raw, buf_size):
    mib = (ctypes.c_int * 3)(1, 49, pid)
    size = ctypes.c_size_t(buf_size)
    if libc.sysctl(mib, 3, raw, ctypes.byref(size), None, 0) != 0:
        return None
    return decode(ctypes.string_at(raw, size.value))
try:
    request = json.load(sys.stdin)
    libc = ctypes.CDLL(None, use_errno=True)
    argmax = ctypes.c_int()
    max_size = ctypes.c_size_t(ctypes.sizeof(argmax))
    max_mib = (ctypes.c_int * 2)(1, 8)
    if libc.sysctl(max_mib, 2, ctypes.byref(argmax), ctypes.byref(max_size), None, 0) != 0 or argmax.value <= 4:
        raise ValueError("unavailable")
    buf_size = min(argmax.value, 1024 * 1024)
    raw = ctypes.create_string_buffer(buf_size)
    if "pids" in request:
        commands = []
        for pid in request["pids"]:
            parts = read(pid, libc, raw, buf_size)
            if parts is not None:
                commands.append([pid, parts[0].decode("utf8", errors="replace")])
        print(json.dumps(commands))
    else:
        parts = read(request["pid"], libc, raw, buf_size)
        if parts is None:
            print("unavailable")
        elif "references" in request:
            references = [path.encode("utf8") for path in request["references"]]
            matched = False
            for argument in parts[1]:
                for reference in references:
                    start = 0
                    while True:
                        index = argument.find(reference, start)
                        if index < 0:
                            break
                        end = index + len(reference)
                        if end == len(argument) or argument[end] == 47 or argument[end] not in b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-":
                            matched = True
                            break
                        start = end
            print("matched" if matched else "absent")
        elif "envRoots" in request:
            roots = [posixpath.normpath(path.encode("utf8")).rstrip(b"/") for path in request["envRoots"]]
            keys = (b"TMPDIR=", b"TMP=", b"TEMP=", b"CLAUDE_CODE_TMPDIR=")
            matched = False
            for entry in parts[2]:
                for key in keys:
                    if entry.startswith(key):
                        raw = entry[len(key):]
                        if raw.startswith(b"/"):
                            value = posixpath.normpath(raw).rstrip(b"/")
                            if any(value == root or value.startswith(root + b"/") for root in roots):
                                matched = True
                                break
                if matched:
                    break
            print("matched" if matched else "absent")
except Exception:
    print("unavailable")
`;
export function matchesAttemptReference(command, references) {
  return references.filter(Boolean).some(reference => {
    let start = 0, index;
    while ((index = command.indexOf(reference, start)) !== -1) {
      const next = command[index + reference.length];
      if (next === undefined || next === "/" || !/[A-Za-z0-9._-]/.test(next)) return true;
      start = index + reference.length;
    }
    return false;
  });
}
// Keep argument/environment bytes private. Callers receive a path-match verdict.
export function readProcessAttemptReference(row, references) {
  if (!Number.isSafeInteger(row?.pid) || row.pid <= 0 || !row.procStart) return "unavailable";
  references = references.filter(value => typeof value === "string" && path.isAbsolute(value));
  const sameStart = () => processStart(row.pid)?.replace(/\s+/g, " ") === row.procStart.replace(/\s+/g, " ");
  try {
    if (!sameStart()) return "unavailable";
    let verdict;
    if (process.platform === "linux") {
      const command = fs.readFileSync(`/proc/${row.pid}/cmdline`, "utf8");
      verdict = command.split("\0").some(argument => matchesAttemptReference(argument, references)) ? "matched" : "absent";
    } else if (process.platform === "darwin") {
      verdict = execFileSync("python3", ["-I", "-S", "-c", darwinProcessProbe], {
        input: JSON.stringify({ pid: row.pid, references }), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"]
      }).trim();
    } else return "unavailable";
    return ["matched", "absent", "unavailable"].includes(verdict) && sameStart() ? verdict : "unavailable";
  } catch { return "unavailable"; }
}
// Keep environment bytes private. Callers receive only a verdict proving that the process's kernel
// temp-directory environment (TMPDIR/TMP/TEMP/CLAUDE_CODE_TMPDIR) points inside one of `references`.
// Never inspects argv so unrelated commands inspecting files under a temp dir (e.g. `tail -f`) never match.
export function readProcessTempRootMarker(row, references) {
  if (!Number.isSafeInteger(row?.pid) || row.pid <= 0 || !row.procStart) return "unavailable";
  references = [...new Set(references.filter(value => typeof value === "string" && path.isAbsolute(value))
    .map(value => path.posix.normalize(value).replace(/\/+$/u, "")).filter(Boolean))];
  if (!references.length) return "absent";
  const sameStart = () => processStart(row.pid)?.replace(/\s+/g, " ") === row.procStart.replace(/\s+/g, " ");
  try {
    if (!sameStart()) return "unavailable";
    let verdict;
    if (process.platform === "linux") {
      const keys = ["TMPDIR=", "TMP=", "TEMP=", "CLAUDE_CODE_TMPDIR="];
      const variables = fs.readFileSync(`/proc/${row.pid}/environ`, "utf8").split("\0");
      const matched = variables.some(entry => {
        const key = keys.find(prefix => entry.startsWith(prefix));
        if (!key) return false;
        const raw = entry.slice(key.length);
        if (!raw.startsWith("/")) return false;
        const value = path.posix.normalize(raw).replace(/\/+$/u, "");
        return references.some(root => value === root || value.startsWith(`${root}/`));
      });
      verdict = matched ? "matched" : "absent";
    } else if (process.platform === "darwin") {
      verdict = execFileSync("python3", ["-I", "-S", "-c", darwinProcessProbe], {
        input: JSON.stringify({ pid: row.pid, envRoots: references }), encoding: "utf8", stdio: ["pipe", "pipe", "pipe"]
      }).trim();
    } else return "unavailable";
    return ["matched", "absent", "unavailable"].includes(verdict) && sameStart() ? verdict : "unavailable";
  } catch { return "unavailable"; }
}
const BOOT_UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const RECLAIM_CREATOR_RE = /(?:^|[\s/])(?:pack-install|task-change|retire)(?:\.mjs)?(?:\s|$)/u;

export function currentBootUuid() {
  if (cachedBootUuid !== null) return cachedBootUuid;
  try {
    if (process.platform === "darwin") {
      const out = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
        encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      if (BOOT_UUID_RE.test(out)) { cachedBootUuid = out; return out; }
      return null;
    }
    if (process.platform === "linux") {
      const out = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (BOOT_UUID_RE.test(out)) { cachedBootUuid = out; return out; }
      return null;
    }
  } catch {}
  return null;
}

export function currentBootEpochMs() {
  if (cachedBootEpochMs !== null) return cachedBootEpochMs;
  try {
    if (process.platform === "darwin") {
      const out = execFileSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], {
        encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "pipe"],
      });
      const m = /sec\s*=\s*(\d+)/u.exec(out);
      if (m) { cachedBootEpochMs = Number(m[1]) * 1000; return cachedBootEpochMs; }
    }
    if (process.platform === "linux") {
      const stat = fs.readFileSync("/proc/stat", "utf8");
      const m = /^btime\s+(\d+)/m.exec(stat);
      if (m) { cachedBootEpochMs = Number(m[1]) * 1000; return cachedBootEpochMs; }
    }
  } catch {}
  return null;
}

// Positive-control lsof probe: opens its own read descriptor on `file` and requires lsof
// to report that exact (pid, fd). Any error or missing self-control returns { ok: false }
// so callers fail closed ("lsof error means unproven").
export function hasOpenDescriptors(file, { lsofBin = process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof", timeoutMs = 15000 } = {}) {
  let fd;
  try { fd = fs.openSync(file, "r"); }
  catch (error) {
    if (error.code === "ENOENT") return { ok: true, open: false, missing: true, pids: [] };
    return { ok: false, open: true, error: error.message, pids: [] };
  }
  try {
    const scan = spawnSync(lsofBin, ["-nP", "-Fpf", "--", file], {
      encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"],
    });
    const descriptors = [];
    let curPid = null;
    for (const line of (scan.stdout ?? "").split("\n")) {
      if (line.startsWith("p")) curPid = Number(line.slice(1));
      else if (line.startsWith("f") && curPid !== null) descriptors.push({ pid: curPid, fd: line.slice(1) });
    }
    const sawSelf = descriptors.some(d => d.pid === process.pid && d.fd === String(fd));
    if (scan.error || scan.status !== 0 || !sawSelf) {
      return {
        ok: false,
        open: true,
        error: scan.error?.message || scan.stderr?.trim() || "lsof did not confirm own read descriptor",
        pids: [],
      };
    }
    const others = descriptors.filter(d => !(d.pid === process.pid && d.fd === String(fd)));
    return { ok: true, open: others.length > 0, pids: [...new Set(others.map(d => d.pid))] };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

// Atomic lock creation with zero empty-file window AND continuous open descriptor:
// writes full JSON into a unique temp file, fsyncs, hard-links to `file`, and unlinks temp
// while keeping `fd` open on the linked inode until the caller closes it.
export function createLockFileAtomically(file, payload) {
  durableDirectory(path.dirname(file));
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx+", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(payload));
    fs.fsyncSync(fd);
    fs.linkSync(temp, file);
    fs.unlinkSync(temp);
    syncDir(path.dirname(file));
    return { fd, holder: payload };
  } catch (error) {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
}

const normalizeHostname = value => typeof value === "string" && value.trim() ? value.trim() : null;
const safeHostname = () => { try { return normalizeHostname(os.hostname()); } catch { return null; } };
const lockedError = message => { const error = new Error(message); error.code = "ELOCKED"; return error; };
function describeLockHolder(holder) {
  if (!holder || typeof holder !== "object" || Array.isArray(holder)) return "unknown holder";
  const parts = [];
  if (Number.isInteger(holder.pid) && holder.pid > 0) parts.push(`pid ${holder.pid}`);
  const host = normalizeHostname(holder.hostname);
  if (host) parts.push(`host ${host}`);
  if (typeof holder.createdAt === "string" && holder.createdAt.trim()) parts.push(`since ${holder.createdAt.trim()}`);
  return parts.length ? parts.join(", ") : "unknown holder";
}
const normalizeLockProcStart = value => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
const sameLockProcStart = (row, record) => {
  if (Number.isFinite(record?.procStartEpoch) && Number.isFinite(row?.procStartEpoch)) {
    return row.procStartEpoch === record.procStartEpoch;
  }
  const a = normalizeLockProcStart(row?.procStart), b = normalizeLockProcStart(record?.procStart);
  return Boolean(a && b && a === b);
};

function checkLockHolderDead(holder, options = {}) {
  const localHost = normalizeHostname(options.hostname !== undefined ? options.hostname : safeHostname());
  const holderHost = normalizeHostname(holder.hostname);
  const localBoot = options.currentBootUuid !== undefined ? options.currentBootUuid : currentBootUuid();
  const holderBoot = typeof holder.bootUuid === "string" && BOOT_UUID_RE.test(holder.bootUuid) ? holder.bootUuid : null;
  const validLocalBoot = typeof localBoot === "string" && BOOT_UUID_RE.test(localBoot) ? localBoot : null;
  const who = describeLockHolder(holder);

  if (holderHost) {
    if (!localHost || holderHost !== localHost) {
      return {
        dead: false,
        detail: `held by ${who} on another machine (local host: ${localHost ?? "unknown"}); check process ${holder.pid ?? "unknown"} on ${holderHost} before removing the lock`,
      };
    }
    if (holderBoot && validLocalBoot && holderBoot !== validLocalBoot) {
      return { dead: true, reason: "holder-prior-boot" };
    }
  } else if (!(holderBoot && validLocalBoot && holderBoot === validLocalBoot)) {
    return {
      dead: false,
      detail: `held by ${who}; cannot confirm lock belongs to this machine (${localHost ?? "unknown"}); check whether the holder is still running before removing the lock`,
    };
  }

  if (!Number.isInteger(holder.pid) || holder.pid <= 0) {
    return {
      dead: false,
      detail: `invalid lock record (${who}); check running processes before removing the lock`,
    };
  }

  const killFn = options.kill ?? ((pid, sig) => process.kill(pid, sig));
  try {
    killFn(holder.pid, 0);
  } catch (error) {
    if (error?.code === "ESRCH") return { dead: true, reason: "holder-pid-absent" };
    if (error?.code === "EPERM") {
      return {
        dead: false,
        detail: `held by ${who}; no permission (EPERM) to verify process state; check process ${holder.pid} with sufficient permissions before removing the lock`,
      };
    }
    return {
      dead: false,
      detail: `held by ${who}; could not verify process (${error?.code || error?.message || "unknown error"}); check process ${holder.pid} before removing the lock`,
    };
  }

  const wantEpoch = Number.isFinite(holder.procStartEpoch);
  const hasProcStart = typeof holder.procStart === "string" && holder.procStart.trim().length > 0;
  if (!wantEpoch && !hasProcStart) {
    return {
      dead: false,
      detail: `live holder (${who}); lock lacks process start time, check process ${holder.pid} before removing the lock`,
    };
  }

  let info;
  try {
    info = typeof options.readProcessInfo === "function"
      ? options.readProcessInfo(holder.pid, { epoch: wantEpoch })
      : processInfo(holder.pid, { epoch: wantEpoch });
  } catch (error) {
    return {
      dead: false,
      detail: `held by ${who}; could not read process state (${error?.message || "ps failed"}); check process ${holder.pid} before removing the lock`,
    };
  }

  if (!info) {
    try {
      killFn(holder.pid, 0);
      return {
        dead: false,
        detail: `held by ${who}; process exists but start time could not be read; check process ${holder.pid} before removing the lock`,
      };
    } catch (error) {
      if (error?.code === "ESRCH") return { dead: true, reason: "holder-pid-absent" };
      return {
        dead: false,
        detail: `held by ${who}; could not confirm process exit (${error?.code || error?.message || "unknown error"}); check process ${holder.pid} before removing the lock`,
      };
    }
  }

  if (typeof info.state === "string" && info.state.startsWith("Z")) {
    return { dead: true, reason: "holder-zombie" };
  }

  if (wantEpoch) {
    if (!Number.isFinite(info.procStartEpoch)) {
      return {
        dead: false,
        detail: `held by ${who}; could not read process start time; check process ${holder.pid} before removing the lock`,
      };
    }
    if (info.procStartEpoch !== holder.procStartEpoch) {
      return { dead: true, reason: "holder-pid-reused" };
    }
    return {
      dead: false,
      detail: `live holder (${who}); retry after completion or check process ${holder.pid} before removing the lock`,
    };
  }

  const actualStart = normalizeLockProcStart(info.procStart);
  const recordedStart = normalizeLockProcStart(holder.procStart);
  if (!/\d{2}:\d{2}:\d{2}\s+\d{4}$/u.test(actualStart)) {
    return {
      dead: false,
      detail: `held by ${who}; could not read process start time; check process ${holder.pid} before removing the lock`,
    };
  }
  if (actualStart !== recordedStart) {
    return { dead: true, reason: "holder-pid-reused" };
  }
  return {
    dead: false,
    detail: `live holder (${who}); retry after completion or check process ${holder.pid} before removing the lock`,
  };
}

export function lockTreeDead(holder, { processes = null } = {}) {
  let rows = processes ? processes.filter(row => !row.state.startsWith("Z")) : null;
  const ensureRows = () => {
    if (rows === null) rows = processTable({ commands: false, epochs: false }).filter(row => !row.state.startsWith("Z"));
    return rows;
  };
  const dead = record => {
    if (!Number.isInteger(record?.pid) || record.pid <= 0 || !record.procStart ||
        !Number.isInteger(record.processGroup) || record.processGroup <= 0) return false;
    if (rows === null) {
      // Fast single-PID / PGID path when caller did not supply a pre-read table.
      const probe = probeSingleProcess(record.pid);
      if (!probe.fallback) {
        const info = probe.info;
        if (info && !info.state.startsWith("Z")) {
          if (sameLockProcStart(info, record)) return false;
          if (Number.isFinite(record.procStartEpoch)) {
            const epoch = processStartEpoch(record.pid);
            if (Number.isFinite(epoch) && epoch === record.procStartEpoch) return false;
          }
          if (record.processGroup === record.pid) {
            // Live process reused the group-leader PID with a different start time: original group emptied.
            return !record.gate || dead(record.gate);
          }
        } else if (!info && record.processGroup > 1) {
          try { process.kill(-record.processGroup, 0); }
          catch (error) {
            if (error.code === "ESRCH") return !record.gate || dead(record.gate);
          }
        }
      }
    }
    const table = ensureRows();
    const leaderRow = table.find(row => row.pid === record.pid);
    if (leaderRow && sameLockProcStart(leaderRow, record)) return false;
    // If record led its own process group (pid === processGroup) and a live process now occupies
    // that PID with a different start time, the kernel could only reuse the PID once the original
    // group emptied; any current members of that PGID belong to the new process.
    const leaderReused = Boolean(leaderRow && record.processGroup === record.pid &&
      (Number.isFinite(record.procStartEpoch) && Number.isFinite(leaderRow.procStartEpoch)
        ? leaderRow.procStartEpoch !== record.procStartEpoch
        : Boolean(normalizeLockProcStart(leaderRow.procStart) &&
            normalizeLockProcStart(leaderRow.procStart) !== normalizeLockProcStart(record.procStart))));
    const startSecond = Number.isFinite(record.procStartEpoch) ? Math.floor(record.procStartEpoch / 1000) * 1000 : null;
    const stoppedSecond = Number.isFinite(record.stoppedEpoch) ? Math.floor(record.stoppedEpoch / 1000) * 1000 : null;
    const possibleGroupMember = row => {
      if (row.group !== record.processGroup || row.pid === record.pid) return false;
      if (Number.isFinite(row.procStartEpoch)) {
        if (startSecond !== null && row.procStartEpoch < startSecond) return false;
        if (stoppedSecond !== null && row.procStartEpoch > stoppedSecond) return false;
      }
      return true;
    };
    if (!leaderReused && table.some(possibleGroupMember)) return false;
    return !record.gate || dead(record.gate);
  };
  return Boolean(dead(holder));
}

function holderCreatedBeforeCurrentBoot(holder, { bootUuid = null, bootEpochMs = null } = {}) {
  if (!holder || typeof holder !== "object") return false;
  if (typeof holder.bootUuid === "string" && BOOT_UUID_RE.test(holder.bootUuid) && bootUuid && BOOT_UUID_RE.test(bootUuid)) {
    return holder.bootUuid !== bootUuid;
  }
  if (typeof holder.createdAt === "string" && Number.isFinite(bootEpochMs)) {
    const createdMs = Date.parse(holder.createdAt);
    if (Number.isFinite(createdMs) && createdMs < bootEpochMs) return true;
  }
  return false;
}

function enrichHolderFromOperation(holder, operation) {
  if (!holder || !operation || typeof operation !== "object") return null;
  const candidates = [operation.installer, operation.agent, operation.child].filter(Boolean);
  for (const cand of candidates) {
    if (cand.pid !== holder.pid) continue;
    if (holder.procStart && cand.procStart && cand.procStart !== holder.procStart) continue;
    if (!Number.isInteger(cand.processGroup) || cand.processGroup <= 0 || !cand.procStart) continue;
    return { ...holder, procStart: holder.procStart ?? cand.procStart, processGroup: cand.processGroup };
  }
  return null;
}

function recoverStaleReclaimMarker(marker, options = {}) {
  const st1 = fs.lstatSync(marker, { throwIfNoEntry: false });
  if (!st1) return true;
  if (!st1.isFile() || st1.isSymbolicLink()) return false;
  let raw1;
  try { raw1 = fs.readFileSync(marker, "utf8"); } catch { return false; }

  const getProcesses = () => options.processes ? options.processes() : processTable({ commands: true, epochs: false });
  const checkOpen = options.hasOpenDescriptors ?? (f => hasOpenDescriptors(f));

  if (raw1.trim() === "") {
    // Empty .reclaim marker: reclaim ONLY when nobody holds it open AND no live
    // process capable of creating .reclaim (pack-install, task-change, retire) is running.
    const openCheck = checkOpen(marker);
    if (!openCheck.ok || openCheck.open) return false;
    let procs;
    try { procs = getProcesses(); } catch { return false; }
    const liveCreator = procs.some(row =>
      !row.state?.startsWith("Z") && row.pid !== process.pid && RECLAIM_CREATOR_RE.test(row.command ?? ""));
    if (liveCreator) return false;
    const st2 = fs.lstatSync(marker, { throwIfNoEntry: false });
    if (!st2 || st2.dev !== st1.dev || st2.ino !== st1.ino) return false;
    let raw2;
    try { raw2 = fs.readFileSync(marker, "utf8"); } catch { return false; }
    if (raw2 !== raw1) return false;
    fs.unlinkSync(marker);
    syncDir(path.dirname(marker));
    return true;
  }

  let rec;
  try { rec = JSON.parse(raw1); } catch { return false; }
  const localHost = normalizeHostname(options.hostname !== undefined ? options.hostname : safeHostname());
  const recHost = normalizeHostname(rec?.hostname);
  if (recHost && (!localHost || recHost !== localHost)) return false;
  if (!Number.isInteger(rec?.pid) || rec.pid <= 0 || typeof rec.procStart !== "string" || !rec.procStart.trim()) {
    return false;
  }
  let procs;
  try { procs = options.processes ? options.processes() : processTable({ commands: false, epochs: false }); }
  catch { return false; }
  const alive = procs.some(row => !row.state?.startsWith("Z") && row.pid === rec.pid && sameLockProcStart(row, rec));
  if (alive) return false;
  const st2 = fs.lstatSync(marker, { throwIfNoEntry: false });
  if (!st2 || st2.dev !== st1.dev || st2.ino !== st1.ino) return false;
  let raw2;
  try { raw2 = fs.readFileSync(marker, "utf8"); } catch { return false; }
  if (raw2 !== raw1) return false;
  fs.unlinkSync(marker);
  syncDir(path.dirname(marker));
  return true;
}

export function reclaimLock(file, options = {}) {
  const marker = file + ".reclaim";
  durableDirectory(path.dirname(file));
  const localHost = normalizeHostname(options.hostname !== undefined ? options.hostname : safeHostname());
  const bootUuid = options.currentBootUuid !== undefined ? options.currentBootUuid : currentBootUuid();
  const bootEpochMs = options.currentBootEpochMs !== undefined ? options.currentBootEpochMs : currentBootEpochMs();
  const markerPayload = {
    pid: process.pid,
    ...(localHost ? { hostname: localHost } : {}),
    procStart: processStart(process.pid),
    procStartEpoch: processStartEpoch(process.pid),
    processGroup: processGroupOf(process.pid),
    bootUuid,
    createdAt: new Date().toISOString(),
  };

  let markerFd;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      ({ fd: markerFd } = createLockFileAtomically(marker, markerPayload));
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (attempt === 0 && recoverStaleReclaimMarker(marker, { ...options, hostname: localHost })) continue;
      let markerWho = null;
      try { markerWho = describeLockHolder(readJson(marker)); } catch {}
      throw lockedError(`operation locked: ${marker}${markerWho ? `; held by ${markerWho}; another recovery is in progress, retry after completion` : ""}`);
    }
  }
  try {
    const st1 = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st1) return { reclaimed: false, missing: true };
    if (!st1.isFile() || st1.isSymbolicLink()) {
      throw lockedError(`operation locked: ${file}; lock path is not a regular file`);
    }
    let raw1;
    try { raw1 = fs.readFileSync(file, "utf8"); }
    catch (error) {
      if (error.code === "ENOENT") return { reclaimed: false, missing: true };
      throw lockedError(`operation locked: ${file}; cannot read lock file (${error.code || error.message}); check file permissions and holder process before removing the lock`);
    }
    const checkOpen = options.hasOpenDescriptors ?? (f => hasOpenDescriptors(f));
    const checkTreeDead = holder => options.isLockTreeDead
      ? Boolean(options.isLockTreeDead(holder))
      : lockTreeDead(holder, options.processes ? { processes: options.processes() } : undefined);
    const finishReclaim = () => {
      const st2 = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!st2 || st2.dev !== st1.dev || st2.ino !== st1.ino) {
        throw lockedError(`operation locked: ${file}; lock inode changed during reclaim`);
      }
      let raw2;
      try { raw2 = fs.readFileSync(file, "utf8"); }
      catch (error) {
        throw lockedError(`operation locked: ${file}; cannot re-read lock file (${error.code || error.message})`);
      }
      if (raw2 !== raw1) {
        throw lockedError(`operation locked: ${file}; lock content changed during reclaim`);
      }
      // Gapless atomic in-place takeover under .reclaim: write + fsync + renameSync (never unlink-then-create).
      if (options.replaceWith && typeof options.replaceWith === "object") {
        const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
        const fd = fs.openSync(temp, "wx+", 0o600);
        try {
          fs.writeFileSync(fd, JSON.stringify(options.replaceWith));
          fs.fsyncSync(fd);
          fs.renameSync(temp, file);
          syncDir(path.dirname(file));
          return { replaced: true, fd, holder: options.replaceWith };
        } catch (error) {
          try { fs.closeSync(fd); } catch {}
          try { fs.unlinkSync(temp); } catch {}
          throw error;
        }
      }
      fs.unlinkSync(file);
      syncDir(path.dirname(file));
      return null;
    };

    // Row 2: Empty lock file (including from crashed withLock / withLockSync / launch.lock / settings lock).
    if (raw1.trim() === "") {
      if (options.holderProcessOnly) {
        throw lockedError(`operation locked: ${file}; empty lock record, cannot confirm holder; check running processes before removing the lock`);
      }
      const openRes = checkOpen(file);
      if (!openRes.ok || openRes.open) {
        throw lockedError(`operation locked: ${file}; empty lock file still open or descriptor check unproven`);
      }
      return { reclaimed: true, reason: "empty-no-descriptors", ...(finishReclaim() ?? {}) };
    }

    let holder;
    try { holder = JSON.parse(raw1); }
    catch { throw lockedError(`operation locked: ${file}; corrupt lock record; check running processes before removing the lock`); }
    if (!holder || typeof holder !== "object" || Array.isArray(holder)) {
      throw lockedError(`operation locked: ${file}; invalid lock record; check running processes before removing the lock`);
    }

    // Operation-tagged lock protection: foreign callers cannot reclaim unless proven-dead
    // operation recovery explicitly authorizes it (Возврат процесса item 4).
    const callerOpId = options.callerOperationId ?? null;
    if (holder.operationId && callerOpId !== holder.operationId && !options.allowDeadOperationReclaim) {
      throw lockedError(`operation locked: ${file}; belongs to operation ${holder.operationId}`);
    }

    const holderHost = normalizeHostname(holder.hostname);
    if (holderHost && (!localHost || holderHost !== localHost)) {
      throw lockedError(`operation locked: ${file}; held by ${describeLockHolder(holder)} on another machine (local host: ${localHost ?? "unknown"}); check process ${holder.pid ?? "unknown"} on ${holderHost} before removing the lock`);
    }

    if (options.holderProcessOnly) {
      if (holder.retire === true) {
        throw lockedError(`operation locked: ${file}; held by retire (${describeLockHolder(holder)}); wait for retire to finish or re-run retire`);
      }
      const verdict = checkLockHolderDead(holder, { ...options, hostname: localHost, currentBootUuid: bootUuid });
      if (!verdict.dead) throw lockedError(`operation locked: ${file}; ${verdict.detail}`);
      return { reclaimed: true, reason: verdict.reason, ...(finishReclaim() ?? {}) };
    }

    const isSettingsLock = Boolean(options.settingsLock);
    const isLaunchLock = options.isLaunchLock !== undefined
      ? Boolean(options.isLaunchLock)
      : path.basename(file) === "launch.lock";
    const hasFullIdentity = Number.isInteger(holder.pid) && holder.pid > 0 &&
      typeof holder.procStart === "string" && holder.procStart.trim().length > 0 &&
      Number.isInteger(holder.processGroup) && holder.processGroup > 0;

    // Row 7: Settings lock with packInstall: true -> lockTreeDead (atomicJson replaces inode, so lsof does not apply).
    if (isSettingsLock && holder.packInstall === true) {
      if (!hasFullIdentity || !checkTreeDead(holder)) {
        throw new Error(`operation locked: ${file}; holder or descendants live/unverified`);
      }
      return { reclaimed: true, reason: "settings-pack-install-dead", ...(finishReclaim() ?? {}) };
    }

    // Row 8: Settings lock WITHOUT packInstall (crash between withLockSync and atomicJson, or regular settings writer).
    if (isSettingsLock && holder.packInstall !== true) {
      const openRes = checkOpen(file);
      if (!openRes.ok || openRes.open) {
        throw new Error(`operation locked: ${file}; settings lock still held open or unproven`);
      }
      return { reclaimed: true, reason: "settings-no-descriptors", ...(finishReclaim() ?? {}) };
    }

    // Row 1: Full holder record (pid, procStart, processGroup) -> lockTreeDead.
    if (hasFullIdentity) {
      if (!checkTreeDead(holder)) {
        throw new Error(`operation locked: ${file}; holder or descendants live/unverified`);
      }
      return { reclaimed: true, reason: "lock-tree-dead", ...(finishReclaim() ?? {}) };
    }

    // Row 9: launch.lock without procStart/processGroup (e.g. legacy 0.75.1 deploy.mjs:460):
    // child `gh` may outlive holder -> reclaim ONLY if created before current Mac boot.
    if (isLaunchLock) {
      if (!holderCreatedBeforeCurrentBoot(holder, { bootUuid, bootEpochMs })) {
        throw new Error(`operation locked: ${file}; launch.lock lacks start/group and is not from a prior boot`);
      }
      return { reclaimed: true, reason: "launch-lock-prior-boot", ...(finishReclaim() ?? {}) };
    }

    // Rows 5 & 6: Holder without processGroup (including withLockSync { pid, lockId } without start/group):
    // reclaim ONLY if operation supplies matching group (+ start) and lockTreeDead is true,
    // OR lock was created before current Mac boot.
    const enriched = enrichHolderFromOperation(holder, options.operation ?? null);
    if (enriched && checkTreeDead(enriched)) {
      return { reclaimed: true, reason: "operation-group-dead", ...(finishReclaim() ?? {}) };
    }
    if (holderCreatedBeforeCurrentBoot(holder, { bootUuid, bootEpochMs })) {
      return { reclaimed: true, reason: "prior-boot", ...(finishReclaim() ?? {}) };
    }
    throw new Error(`operation locked: ${file}; holder lacks processGroup and is not proven dead`);
  } finally {
    try { fs.closeSync(markerFd); } catch {}
    try { fs.unlinkSync(marker); syncDir(path.dirname(file)); } catch {}
  }
}

function processState(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "state="], {
      encoding: "utf8", env: utcProcessEnvironment(), stdio: ["ignore", "pipe", "pipe"],
    }).trim() || null;
  } catch { return null; }
}

export function isSyncLockHolderDead(holder, {
  kill = process.kill,
  readEpoch = processStartEpoch,
  readStart = processStart,
  readState = processState,
  readBootUuid = currentBootUuid,
  readBootEpochMs = currentBootEpochMs,
} = {}) {
  if (!holder || typeof holder !== "object" || Array.isArray(holder)) return true;
  if (typeof holder.bootUuid === "string" && BOOT_UUID_RE.test(holder.bootUuid)) {
    const currentBoot = readBootUuid();
    if (typeof currentBoot === "string" && BOOT_UUID_RE.test(currentBoot) && holder.bootUuid !== currentBoot) return true;
  } else if (typeof holder.createdAt === "string") {
    const createdMs = Date.parse(holder.createdAt);
    const bootMs = readBootEpochMs();
    if (Number.isFinite(createdMs) && Number.isFinite(bootMs) && createdMs < bootMs) return true;
  }
  if (!Number.isInteger(holder.pid) || holder.pid <= 0) return true;
  try { kill(holder.pid, 0); }
  catch (error) { if (error.code !== "EPERM") return true; }
  const state = readState(holder.pid);
  if (typeof state === "string" && /^Z/u.test(state)) return true;
  if (Number.isFinite(holder.procStartEpoch)) {
    const currentEpoch = readEpoch(holder.pid);
    if (Number.isFinite(currentEpoch)) return currentEpoch !== holder.procStartEpoch;
    try { kill(holder.pid, 0); return false; }
    catch (error) { return error.code !== "EPERM"; }
  }
  if (typeof holder.procStart === "string" && holder.procStart.trim()) {
    const currentStart = readStart(holder.pid);
    if (currentStart && normalizeLockProcStart(currentStart) !== normalizeLockProcStart(holder.procStart)) return true;
  }
  return false;
}

function readLockRecord(file) {
  let stat, raw;
  try {
    stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return { missing: false, invalid: true, stat, raw: null, holder: null };
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { missing: true };
    throw error;
  }
  try { return { missing: false, invalid: false, stat, raw, holder: JSON.parse(raw) }; }
  catch { return { missing: false, invalid: true, stat, raw, holder: null }; }
}

function tryReclaimDeadSyncLock(file, myHolder, lockChecks = {}) {
  const initial = readLockRecord(file);
  if (initial.missing) return true;
  if (!initial.invalid && !isSyncLockHolderDead(initial.holder, lockChecks)) return false;

  const reclaimFile = `${file}.reclaim`;
  const reclaimHolder = { ...myHolder, lockId: crypto.randomUUID(), createdAt: new Date().toISOString() };
  let rfd;
  try {
    ({ fd: rfd } = createLockFileAtomically(reclaimFile, reclaimHolder));
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const marker = readLockRecord(reclaimFile);
    if (!marker.missing && (marker.invalid || isSyncLockHolderDead(marker.holder, lockChecks))) {
      const verify = readLockRecord(reclaimFile);
      if (!verify.missing && verify.stat.dev === marker.stat.dev && verify.stat.ino === marker.stat.ino && verify.raw === marker.raw) {
        try { fs.unlinkSync(reclaimFile); syncDir(path.dirname(reclaimFile)); }
        catch (e) { if (e.code !== "ENOENT") throw e; }
      }
    }
    return false;
  }
  try {
    const current = readLockRecord(file);
    if (current.missing) return true;
    if (!current.invalid && !isSyncLockHolderDead(current.holder, lockChecks)) return false;
    try { fs.unlinkSync(file); syncDir(path.dirname(file)); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    return true;
  } finally {
    try { fs.closeSync(rfd); } catch {}
    try { if (readJson(reclaimFile).lockId === reclaimHolder.lockId) { fs.unlinkSync(reclaimFile); syncDir(path.dirname(reclaimFile)); } } catch {}
  }
}

// A short synchronous critical section on a lock file of the same shape as withLock, retried with a bounded backoff
// while another holder has it (MONO-483: every read-modify-write of review-retries.json). Throws ELOCKED after the bound.
// When reclaimDead is true (e.g. workers.lock), dead holders (prior boot, dead/zombie/reused PID, corrupt file) are
// reclaimed atomically via a .reclaim guard while live holders are awaited up to waitMs.
export function withLockSync(file, action, {
  tries = 50,
  delayMs = 100,
  reclaimDead = false,
  waitMs = 30_000,
  pollMs = 25,
  maxPollMs = 250,
  lockChecks = undefined,
  onWait = undefined,
  operationId = null,
  bootUuid = undefined,
} = {}) {
  durableDirectory(path.dirname(file));
  const holder = {
    pid: process.pid,
    procStart: processStart(process.pid),
    procStartEpoch: processStartEpoch(process.pid),
    processGroup: processGroupOf(process.pid),
    lockId: crypto.randomUUID(),
    bootUuid: bootUuid !== undefined ? bootUuid : currentBootUuid(),
    ...(operationId ? { operationId } : {}),
    createdAt: new Date().toISOString(),
  };
  const deadline = reclaimDead ? Date.now() + waitMs : 0;
  // Write and fsync the temp lock file once before the retry loop so contended retries
  // only attempt atomic hard-link without creating/fsyncing a new temp file per retry.
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, "wx+", 0o600);
  let linked = false;
  let waitStep = 0;
  try {
    fs.writeFileSync(fd, JSON.stringify(holder));
    fs.fsyncSync(fd);
    for (let attempt = 1; ; attempt++) {
      try {
        fs.linkSync(temp, file);
        linked = true;
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (reclaimDead) {
          if (tryReclaimDeadSyncLock(file, holder, lockChecks)) continue;
          if (Date.now() >= deadline) {
            const locked = new Error(`operation locked: ${file}; retry after the holder completes`);
            locked.code = "ELOCKED";
            throw locked;
          }
          waitStep += 1;
          if (typeof onWait === "function" && onWait({ file, attempt: waitStep, holder }) === true) continue;
          const remaining = Math.max(1, deadline - Date.now());
          const stepDelay = Math.min(pollMs * waitStep, maxPollMs, remaining);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stepDelay);
          continue;
        }
        if (attempt >= tries) { const locked = new Error(`operation locked: ${file}; retry after the holder completes`); locked.code = "ELOCKED"; throw locked; }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(delayMs * attempt, 1000));
      }
    }
  } finally {
    try { fs.unlinkSync(temp); } catch {}
    if (!linked) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  syncDir(path.dirname(file));
  try {
    return action(holder);
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { if (readJson(file).lockId === holder.lockId) { fs.unlinkSync(file); syncDir(path.dirname(file)); } } catch {}
  }
}

const descriptorFlock = `import fcntl, sys
try:
    fcntl.flock(3, getattr(fcntl, sys.argv[1]) | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(75)`;

// An inherited descriptor names the same open file description. The lock is
// released when its last copy closes, including on process exit.
export function tryDescriptorLock(fd, { exclusive = false, label = "file lock" } = {}) {
  const linux = process.platform === "linux";
  const command = linux ? "flock" : "python3";
  const args = linux ? [exclusive ? "-x" : "-s", "-n", "-E", "75", "3"]
    : ["-I", "-S", "-c", descriptorFlock, exclusive ? "LOCK_EX" : "LOCK_SH"];
  const lock = spawnSync(command, args, {
    stdio: ["ignore", "ignore", "pipe", fd], encoding: "utf8", timeout: 5000,
  });
  if (lock.status === 75) return false;
  if (lock.status !== 0) throw new Error(`${label} requires ${linux ? "util-linux flock" : "python3 with fcntl"}: ${lock.error?.message ?? (lock.stderr.trim() || lock.signal)}`);
  return true;
}

export async function withLock(file, action, { reclaim = false, reclaimOptions = null, operationId = null, bootUuid = undefined, hostname = undefined } = {}) {
  durableDirectory(path.dirname(file));
  const localHost = normalizeHostname(hostname !== undefined ? hostname : safeHostname());
  const processGroup = processGroupOf(process.pid);
  const holder = {
    pid: process.pid,
    ...(localHost ? { hostname: localHost } : {}),
    procStart: processStart(process.pid),
    procStartEpoch: processStartEpoch(process.pid),
    processGroup,
    lockId: crypto.randomUUID(),
    bootUuid: bootUuid !== undefined ? bootUuid : currentBootUuid(),
    ...(operationId ? { operationId } : {}),
    createdAt: new Date().toISOString(),
  };
  const effectiveReclaimOptions = {
    ...(reclaimOptions ?? (operationId ? { callerOperationId: operationId } : {})),
    ...(reclaimOptions?.hostname === undefined && localHost ? { hostname: localHost } : {}),
    ...(reclaimOptions?.currentBootUuid === undefined && bootUuid !== undefined ? { currentBootUuid: bootUuid } : {}),
  };
  let fd = null;
  for (let attempt = 0; attempt < 2 && fd === null; attempt++) {
    if (reclaim && fs.existsSync(file)) {
      // Gapless atomic in-place takeover under .reclaim when replacing a dead lock (T6 «Гибель»):
      // zero window where the lock file disappears from disk!
      const taken = reclaimLock(file, {
        ...effectiveReclaimOptions,
        replaceWith: holder,
      });
      if (taken?.replaced) {
        fd = taken.fd;
        break;
      }
    }
    if (fs.existsSync(file + ".reclaim")) {
      if (!(reclaim && recoverStaleReclaimMarker(file + ".reclaim", effectiveReclaimOptions))) {
        let markerWho = null;
        try { markerWho = describeLockHolder(readJson(file + ".reclaim")); } catch {}
        throw lockedError(`operation locked: ${file}.reclaim${markerWho ? `; held by ${markerWho}; another recovery is in progress, retry after completion` : ""}`);
      }
    }
    try { ({ fd } = createLockFileAtomically(file, holder)); break; }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (reclaim && attempt === 0) continue;
      let heldPid, live = false;
      try {
        heldPid = readJson(file).pid;
        if (Number.isInteger(heldPid) && heldPid > 0) {
          try { process.kill(heldPid, 0); live = true; } catch (cause) { live = cause.code === "EPERM"; }
        }
      } catch {}
      throw lockedError(`operation locked: ${file}; ${live ? `live holder ${heldPid}, retry after completion; do not remove its lock` : "holder not confirmed live; establish process state and reconcile before any lock removal"}`);
    }
  }
  try {
    return await action(holder);
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { if (fs.existsSync(file) && readJson(file).lockId === holder.lockId) { fs.unlinkSync(file); syncDir(path.dirname(file)); } } catch {}
  }
}
export function flags(args) {
  const result = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (!key.startsWith("--") || Object.hasOwn(result, key.slice(2))) throw new Error(`invalid argument ${key}`);
    if (key === "--help") { result.help = true; continue; }
    if (!args[i + 1] || args[i + 1].startsWith("--")) throw new Error(`missing value ${key}`);
    result[key.slice(2)] = args[++i];
  }
  return result;
}
export function identity(value) {
  return typeof value?.packVersion === "string" && value.packVersion.length > 0 &&
    (value.sourceCommit === undefined || (typeof value.sourceCommit === 'string' && /^[a-f0-9]{40}$/.test(value.sourceCommit))) && Number.isInteger(value.surfaceRevision) && value.surfaceRevision > 0;
}
export const IDENTITY_FIELDS = Object.freeze(["packVersion", "sourceCommit", "surfaceRevision"]);
export function requireCompatiblePack(installed, expected) {
  if (installed.surfaceRevision !== expected.surfaceRevision)
    throw new Error(`surfaceRevision expected ${expected.surfaceRevision} but installed ${installed.surfaceRevision}; start a new attempt`);
}
// MONO-483: a narrow list of network failure signs in a CLI's error text (unresolved host, reset or dropped connection).
export const NETWORK_SIGNS = /could not resolve host|failed to lookup address|getaddrinfo|ENOTFOUND|EAI_AGAIN|nodename nor servname|name or service not known|temporary failure in name resolution|dns error|ECONNRESET|connection reset|ECONNABORTED|connection aborted|ECONNREFUSED|connection refused|ENETUNREACH|network is unreachable|EHOSTUNREACH|socket hang up|stream disconnected|error sending request|connection closed before/i;
// MONO-504: the environmental causes of a model CLI failure: an overloaded model, a rate limit, the network. They are read
// only from an error message or an error event, never from the model's own output.
// MONO-1245: `usage-limit` is a spent subscription limit (it lasts until its reset); `rate-limit` is a short 429.
export const USAGE_LIMIT = "usage-limit";
export const INFRA_CAUSES = Object.freeze(["capacity", "rate-limit", USAGE_LIMIT, "network"]);
// 529 and 429 count only as an HTTP status or the provider's own error type or message, never as a bare number in prose;
// a tool's own limit (search, files) is not the model's.
const httpStatus = code => new RegExp(`(?:\\bstatus(?: code)?[:=]?\\s*|"status"\\s*:\\s*|\\bHTTP(?:/[\\d.]+)?\\s+)${code}\\b`, "i");
const CAPACITY = [httpStatus(529), /\bmodel is (?:currently )?at capacity\b|\boverloaded_error\b|\b529 overloaded\b/i,
  /\bMODEL_CAPACITY_EXHAUSTED\b|\bservers are (?:overloaded|experiencing high traffic)\b|\bmodel API is currently overloaded\b/i];
const RATE_LIMIT = [httpStatus(429), /\brate_limit_error\b|\b429 too many requests\b|\brate limit reached for \S+ in organization\b|\bRESOURCE_EXHAUSTED\b/i];
const USAGE_SPENT = /\byou['’]ve hit your (?!rate )(?:[\w-]+ ){0,3}limit\b|\bclaude ai usage limit reached\b|\b(?:individual|third-party|model) quota reached\b|\byour workspace is out of credits\b|\byou hit your spend cap\b/i;
// MONO-548 (U5): the installed CLI did not run the pinned model (Claude Code does not know it, or the provider has no such
// model). An environmental cause too, but not an outage: resuming repeats it. The attempt after it does not count; the
// owner updates the CLI or pins an earlier model. `[claude-code:unrecognized_model]` is Claude Code's own stderr line.
export const MODEL_CAUSE = "model";
const MODEL_UNAVAILABLE = [/\[claude-code:unrecognized_model\]/, /\bissue with the selected model\b/i, /\bmodel\b[^\n]{0,80}\bdoes not exist or you do not have access\b/i];
export function infraCause(message) {
  const text = String(message ?? "");
  if (CAPACITY.some(sign => sign.test(text))) return "capacity";
  if (USAGE_SPENT.test(text)) return USAGE_LIMIT;
  if (RATE_LIMIT.some(sign => sign.test(text))) return "rate-limit";
  if (MODEL_UNAVAILABLE.some(sign => sign.test(text))) return MODEL_CAUSE;
  return NETWORK_SIGNS.test(text) ? "network" : null;
}
// A failure with the time its limit resets (epoch ms): Claude names an absolute time, Antigravity one counted from the
// failure, Codex the local time of this machine.
const failureOf = (cause, resetsAt = null) => cause ? { cause, resetsAt } : null;
function messageFailure(message, at) {
  const cause = infraCause(message);
  return failureOf(cause, cause === USAGE_LIMIT ? resetIn(message, at) ?? resetOn(message, at) : null);
}
function resetIn(message, at) {
  const left = /\bresets in ((?:\d+[dhms]\s*)+)/i.exec(message)?.[1];
  const seconds = { d: 86_400, h: 3600, m: 60, s: 1 };
  return left ? at + [...left.matchAll(/(\d+)([dhms])/gi)].reduce((sum, [, count, unit]) => sum + count * seconds[unit.toLowerCase()], 0) * 1000 : null;
}
// Codex: "try again at 3:42 PM" for today, "try again at Dec 27th, 2026 3:42 PM" for another day. It cuts the seconds,
// so the limit is surely open a minute later.
function resetOn(message, at) {
  const [, month, date, year, time] = /\btry again at (?:([a-z]{3}) (\d{1,2})[a-z]{2}, (\d{4}) )?(\d{1,2}:\d{2} [ap]m)\b/i.exec(message) ?? [];
  return time ? Date.parse(`${month ? `${month} ${date}, ${year}` : new Date(at).toDateString()} ${time}`) + 60_000 || null : null;
}
const statusCause = status => status === 529 ? "capacity" : status === 429 ? "rate-limit" : status === 404 ? MODEL_CAUSE : null;
const typeCause = type => type === "overloaded_error" ? "capacity" : type === "rate_limit_error" ? "rate-limit" : type === "not_found_error" ? MODEL_CAUSE : null;
// A CLI's stderr: the same provider-only rules, line by line; a line about a tool's failure is the tool's, not the model's.
const stderrFailure = (stderr, at) => messageFailure(String(stderr ?? "").split("\n").filter(line => !/\btool\b/i.test(line)).join("\n"), at);
export const stderrInfraCause = stderr => stderrFailure(stderr)?.cause ?? null;
// A Codex exec --json stream that failed its turn: a top-level error, a failed turn, or an error item
// that is not a warning. Codex reports startup notices (unstable features, marketplace refresh) as
// error items with severity "warning"; they do not fail the turn.
export function codexTurnFailed(events) {
  return events.some(event => event?.type === "error" || event?.type === "turn.failed" ||
    (event?.item?.type === "error" && event.item.severity !== "warning"));
}
// The failure a CLI's JSONL event stream (Codex exec --json, Claude stream-json) ended on: only its last CLI event counts
// (an error, a failed turn, a retry or an error result) after the latest worker instance; anything later means it was not the end.
export const streamFailureCause = stdout => streamFailure(stdout)?.cause ?? null;
export const cliFailure = (stdout, stderr, at = Date.now()) => streamFailure(stdout, at) ?? stderrFailure(stderr, at);
// Claude Code writes its idle state after the result of every run, a failed one too.
const isIdleNotice = event => event?.type === "system" && event.subtype === "session_state_changed";
// Claude's latest word on the subscription limit in this run: the rejected window, or null. Other statuses come in ordinary work.
function rejectedLimit(lines, end) {
  for (let i = end; i >= 0; i--) {
    let event; try { event = JSON.parse(lines[i]); } catch { continue; }
    if (event?.type === "mono.worker-instance") return null;
    if (event?.type === "rate_limit_event") return event.rate_limit_info?.status === "rejected" ? event.rate_limit_info : null;
  }
  return null;
}
function streamFailure(stdout, at) {
  const lines = String(stdout ?? "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    // A malformed tail is not a known failure.
    let event; try { event = JSON.parse(lines[i]); } catch { return null; }
    if (!event || typeof event !== "object") return null;
    if (isIdleNotice(event)) continue;
    if (event.type === "turn.failed") return messageFailure(event.error?.message, at);
    if (event.type === "error") return messageFailure(event.message, at);
    if (event.type === "system" && event.subtype === "api_retry") return failureOf(statusCause(event.error_status));
    // A Claude result counts only by its provider status or error type, never by its text; the text only tells a spent
    // limit from a short 429. A run cut before its result ends on the refusal itself.
    const cut = event.type === "rate_limit_event" || (event.type === "assistant" && event.message?.model === "<synthetic>");
    if (event.type === "result" || cut) {
      const cause = event.is_error === true ? statusCause(event.api_error_status) ?? typeCause(event.error?.type) : null;
      if (cause !== "rate-limit" && !cut) return failureOf(cause);
      const limit = rejectedLimit(lines, i);
      if (limit) return failureOf(USAGE_LIMIT, Number.isFinite(limit.resetsAt) ? limit.resetsAt * 1000 : null);
      return failureOf(cause && USAGE_SPENT.test(String(event.result ?? "")) ? USAGE_LIMIT : cause);
    }
    if (event.event === "result") {
      if (event.result?.status !== "ERROR") return null;
      return /\binvalid model selection\b/i.test(String(event.result?.error ?? "")) ? failureOf(MODEL_CAUSE) : messageFailure(event.result?.error, at);
    }
    // Any other event (more work, or a pack line such as a resumed worker instance) means the failure was not the end.
    return null;
  }
  return null;
}
function logTail(file, bytes, offset) {
  const size = fs.statSync(file).size;
  if (size <= offset) return "";
  const start = Math.max(offset, size - bytes), buffer = Buffer.alloc(size - start);
  const fd = fs.openSync(file, "r");
  try { fs.readSync(fd, buffer, 0, buffer.length, start); } finally { fs.closeSync(fd); }
  const text = buffer.toString("utf8");
  return start > offset ? text.slice(text.indexOf("\n") + 1) : text;
}
// Why a worker died, from the last 64 KB of its attempt log: capacity | rate-limit | usage-limit | network | model | other; null when
// unreadable. `model`: the run ended on an error result and Claude Code's stderr beside the log named the model unknown.
export const workerDeathCause = (logFile, bytes, offsets) => workerDeath(logFile, bytes, offsets)?.cause ?? null;
// The same with `resetsAt`: when a spent limit resets (epoch ms), null when the refusal names no such time.
export function workerDeath(logFile, bytes = 64 * 1024, { logOffset = 0, stderrOffset = 0 } = {}, at = Date.now()) {
  let text, failedAt;
  // The refusal counts its reset from the failure, and the log may be read a day later.
  try { text = logTail(logFile, bytes, logOffset); failedAt = Math.min(at, fs.statSync(logFile).mtimeMs); } catch { return null; }
  const found = streamFailure(text, Math.floor(failedAt));
  if (found) return found;
  try {
    const event = text.split("\n").filter(line => line.trim()).map(line => { try { return JSON.parse(line); } catch { return null; } }).findLast(item => !isIdleNotice(item));
    if (logFile.endsWith(".jsonl") && event?.type === "result" && event.is_error === true &&
        MODEL_UNAVAILABLE[0].test(logTail(logFile.replace(/\.jsonl$/, ".stderr.log"), bytes, stderrOffset))) return failureOf(MODEL_CAUSE);
  } catch {}
  return failureOf("other");
}
// The orchestrator state root of this host: MONO_WORKFLOW_STATE_ROOT, otherwise the Mono folder of the home.
export function stateRoot(env = process.env, home = os.homedir()) {
  return path.resolve(currentName(env.MONO_WORKFLOW_STATE_ROOT) || monoHome(home));
}
// Verification gets its own workspace and temp. Drop live orchestration paths
// and attempt identity at both the gate and the pack's verification runner.
export const NO_GIT_AUTO_MAINTENANCE_ARGS = ["-c", "maintenance.auto=false", "-c", "gc.auto=0"];

export function disableGitAutoMaintenance(env = {}) {
  const next = { ...env };
  const raw = Number(next.GIT_CONFIG_COUNT);
  let count = Number.isInteger(raw) && raw > 0 ? raw : 0;
  const lastValue = target => {
    let found;
    for (let i = 0; i < count; i += 1) if (next[`GIT_CONFIG_KEY_${i}`] === target) found = next[`GIT_CONFIG_VALUE_${i}`];
    return found;
  };
  for (const [key, value] of [["maintenance.auto", "false"], ["gc.auto", "0"]]) {
    if (lastValue(key) === value) continue;
    next[`GIT_CONFIG_KEY_${count}`] = key;
    next[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  next.GIT_CONFIG_COUNT = String(count);
  return next;
}

export function verificationEnvironment(env = process.env) {
  const isolated = { ...env };
  for (const key of [
    "MONO_REVIEW_PROCESSES_FILE",
    "MONO_HOST_SLOTS_WAIT_FILE",
    "MONO_HOST_SLOTS_DIR",
    "MONO_WORKFLOW_STATE_ROOT",
    "MONO_SIM_SEATS_DIR",
    "MONO_ORCHESTRATOR_ROOT",
    "MONO_WORKER_JOURNAL_IDENTITY",
    "MONO_ATTEMPT",
    "MONO_HOST",
    "MONO_WORKBENCH_CLIENT",
    "ANTIGRAVITY_AGENT",
    "ANTIGRAVITY_CONVERSATION_ID",
    "CLAUDE_SESSION_ID",
    "CLAUDE_CODE_SESSION_ID",
    "CODEX_THREAD_ID",
    "TMUX",
    "TERM_PROGRAM",
    "SSH_TTY",
  ]) delete isolated[key];
  // Point away from both an inherited MONO_MODEL_PROFILES_FILE and ~/.mono/model-profiles.json (MONO-1345).
  isolated.MONO_MODEL_PROFILES_FILE = "/nonexistent/mono-model-profiles.json";
  return isolated;
}
export const isMain = (url) => process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(url));
export function positive(value, fallback, name) {
  value = value ?? fallback;
  if (!Number.isFinite(value) || value <= 0) throw new Error(`invalid ${name}`);
  return value;
}
// MONO-545 (U1): settings come through the one reader (scripts/settings.mjs) over the pack's defaults file; these
// names and signatures stay for their callers, and their output is unchanged.
export function shipBotChecks(config = {}) { return settingsShipBotChecks(config); }
export { shipBotMode } from "./settings.mjs";
export function deliveryConfig(source) { return settingsDeliveryConfig(source); }

export const RISK_KEYS = ['tiny', 'standard', 'deep', 'risky', 'riskyCritical'];
const NATIVE_PROVIDERS = { claude: 'anthropic', codex: 'openai', antigravity: 'google', kimi: 'moonshot', pi: 'openai' };
const EFFORTS = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'], codex: ['low', 'medium', 'high', 'xhigh', 'max'],
  antigravity: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  kimi: ['on', 'off'], pi: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
};
const need = (condition, message) => { if (!condition) throw new Error(`models: ${redactError(message)}`); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function fields(value, allowed, label) {
  need(object(value), `${label} must be an object`);
  const extra = Object.keys(value).filter(key => !allowed.includes(key));
  if (!extra.length) return;
  const names = extra.join(', ');
  if (label === 'roles') need(false, extra.length === 1 ? `unknown role ${names}` : `unknown roles: ${names}`);
  need(false, `${label} has unsupported fields: ${names}`);
}
function token(value, label) {
  need(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/:\[\]-]{0,199}$/.test(value) && !/^sk[-_]/i.test(value), `${label} must be a non-secret identifier`);
}
// Older attempt packs may have only the policy table. Read its routes as that pack did.
function policyTableModels(directory) {
  const policy = fs.readFileSync(path.join(directory, 'model-policy.md'), 'utf8');
  const table = policy.split(/^## Roles\s*$/m)[1]?.split(/^## /m)[0];
  need(table, 'policy role table unavailable');
  const roles = {};
  for (const row of table.split('\n').filter(line => line.startsWith('| `'))) {
    const [role, model, effort] = row.split('|').slice(1, 4).map(cell => cell.trim().replaceAll('`', ''));
    const hosts = /^claude-code: ([^;\s]+); codex: ([^;\s]+)$/.exec(model);
    if (hosts) {
      const efforts = role === 'scout' ? /^claude-code: (medium); codex: (high)$/.exec(effort) : [null, effort, effort];
      need(efforts, 'policy scout requires claude-code medium and codex high efforts');
      roles[role] = { claude: { model: hosts[1], effort: efforts[1] }, gpt: { model: hosts[2], effort: efforts[2] } };
    } else {
      const family = model.startsWith('gpt-') ? 'gpt' : 'claude';
      const entry = role === 'autoreview' ? { model, effortByRisk: Object.fromEntries(effort.split(';').map(part => part.split(':').map(word => word.trim()))) }
        : { model, effort: role === 'orchestrator' ? null : effort };
      roles[role] = { [family]: entry };
    }
  }
  return { families: { gpt: 'codex', claude: 'claude' }, hostFamilies: { 'claude-code': 'claude', codex: 'gpt' }, roles };
}
function modelPolicy(skillsRoot) {
  const layout = packLayout(skillsRoot);
  return hasPackDefaults(layout.root) ? packDefaults(layout.root).models : policyTableModels(layout.policyDirectory);
}
function defaultRoutes(models, host) {
  need(Object.hasOwn(models.hostFamilies, host), 'unsupported idea-helper host');
  const hostFamily = models.hostFamilies[host], defaults = {};
  for (const [role, spec] of Object.entries(models.roles)) {
    const families = Object.keys(models.families).filter(family => Object.hasOwn(spec, family));
    // Before defaultFamily, the only roles with two pack models followed the host.
    const selection = spec.hostFamily ?? (spec.defaultFamily === undefined && families.length === 2 ? 'same' : null);
    const family = selection === 'same' ? hostFamily
      : selection === 'other' ? families.find(name => name !== hostFamily)
        : spec.defaultFamily ?? families[0];
    const entry = spec[family], engine = models.families[family];
    need(object(entry) && EFFORTS[engine] && typeof entry.model === 'string' && entry.model, `policy role unavailable: ${role}`);
    const provider = { id: NATIVE_PROVIDERS[engine], endpoint: null };
    if (role === 'autoreview') {
      // Keep the old reviewer route and its serialized field order for old launch pins.
      const effortByRisk = entry.effortByRisk;
      need(object(effortByRisk) && Object.keys(effortByRisk).length === RISK_KEYS.length &&
        RISK_KEYS.every(risk => EFFORTS[engine].includes(effortByRisk[risk])), 'policy autoreview route invalid');
      defaults[role] = { engine, model: entry.model, provider, credentialEnv: null,
        effortByRisk: Object.fromEntries(RISK_KEYS.map(risk => [risk, effortByRisk[risk]])) };
    } else {
      need(role === 'orchestrator' ? entry.effort === null : EFFORTS[engine].includes(entry.effort), `policy effort unavailable: ${role}`);
      defaults[role] = { engine, model: entry.model, effort: entry.effort, provider, credentialEnv: null };
    }
  }
  return defaults;
}
export function roleDefaults(skillsRoot, host = 'codex') {
  return defaultRoutes(modelPolicy(skillsRoot), host);
}
export function providerFor(value, engine, role) {
  fields(value, ['id', 'endpoint', 'credentialEnv'], `${role}.provider`);
  token(value.id, `${role}.provider.id`);
  need(Object.hasOwn(value, 'endpoint') && Object.hasOwn(value, 'credentialEnv'), `${role}.provider requires endpoint and credentialEnv (null for native auth)`);
  if (value.endpoint !== null) {
    let url; try { url = new URL(value.endpoint); } catch {}
    need(typeof value.endpoint === 'string' && url?.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash,
      `${role}.provider.endpoint must be a credential-free HTTPS URL`);
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch {}
    need(pathname !== undefined && pathname.split('/').every(segment => !/^sk[-_]/i.test(segment)),
      `${role}.provider.endpoint must not contain credential-shaped path segments`);
  }
  need(value.credentialEnv === null || (typeof value.credentialEnv === 'string' && /^[A-Z][A-Z0-9_]*$/.test(value.credentialEnv)), `${role}.provider.credentialEnv must be a variable name`);
  if (engine === 'pi') {
    need(['openai', 'xai', 'google', 'minimax'].includes(value.id), `${role}: unsupported pi provider`);
    need(value.id === 'openai' || value.endpoint === null, `${role}: pi provider endpoint override unsupported`);
  }
  const native = NATIVE_PROVIDERS[engine];
  if (value.id !== native || value.endpoint !== null) need(value.credentialEnv !== null, `${role}: external provider requires credentialEnv`);
  if (['claude', 'codex', 'antigravity', 'kimi'].includes(engine) && value.id !== native) need(value.endpoint !== null, `${role}: external provider requires endpoint`);
  return { provider: { id: value.id, endpoint: value.endpoint }, credentialEnv: value.credentialEnv };
}
function checkCredentialFields(value, location = '') {
  if (!value || typeof value !== 'object') return;
  for (const [key, entry] of Object.entries(value)) {
    const at = location ? location + '.' + key : key;
    if (/api.?key|token|secret|password|credential|authorization/i.test(key)) {
      const declared = key === 'credentialEnv' && /^(?:models\.roles\.[^.]+\.provider|models\.pairingAccepted\.\d+\.(?:producer|reviewer(?:\.checker)?))$/.test(location);
      need(declared && (entry === null || (typeof entry === 'string' && /^[A-Z][A-Z0-9_]*$/.test(entry))), 'credential values/fields forbidden at ' + at);
    }
    checkCredentialFields(entry, at);
  }
}
// MONO-548 (U3): gpt-latest / claude-latest resolve against the pack that resolves the routes (the attempt's pack for
// its pins), so a launch, its pin check and its review agree; a pack without the defaults file knows no alias.
export const MODEL_ALIASES = ['gpt-latest', 'claude-latest'];
function withAliases(config, skillsRoot) {
  const roles = config?.models?.roles;
  if (!object(roles) || !Object.values(roles).some(route => MODEL_ALIASES.includes(route?.model))) return config;
  const root = packLayout(skillsRoot ?? runtimePackRoot()).root;
  need(hasPackDefaults(root), 'a model alias needs a pack with scripts/settings-defaults.json; name the model or update the pack');
  return resolveAliases(config, root).config;
}
function modelState(config, skillsRoot, host = 'codex') {
  need(object(config), 'config must be an object');
  const models = modelPolicy(skillsRoot);
  const defaults = defaultRoutes(models, host), roles = structuredClone(defaults);
  if (config.models === undefined) return { defaults, roles, records: [] };
  checkCredentialFields(config.models, 'models');
  config = withAliases(config, skillsRoot);
  fields(config.models, ['roles', 'pairingAccepted'], 'models');
  fields(config.models.roles, Object.keys(models.roles), 'roles');
  const overrides = config.models.roles;
  for (const [role, override] of Object.entries(overrides)) {
    need(role !== 'orchestrator' && (role !== 'second-voice-alt' || models.roles[role].legacyFor), `role ${role} cannot be overridden`);
    fields(override, ['engine', 'transport', 'model', 'effort', 'effortByRisk', 'provider'], role);
    need(Object.values(override).every(value => value !== null), `${role}: null override field`);
    need(!(Object.hasOwn(override, 'engine') && Object.hasOwn(override, 'transport')), `${role}: choose engine or transport`);
  }
  for (const [role, spec] of Object.entries(models.roles)) {
    const override = overrides[role] ?? {};
    // A named Second Voice without an engine was historically a GPT override on either host,
    // except when the host already defaults to Claude and the override names a Claude model or native provider.
    const defaultEngine = defaults[role].engine;
    const isClaudeModel = name => typeof name === 'string' && (
      /^claude-/u.test(name) ||
      Object.hasOwn(models.claudeModels ?? {}, name) ||
      spec.claude?.model === name ||
      (models.legacyNames?.[role]?.claude ?? []).includes(name)
    );
    const keepsClaude = defaultEngine === models.families.claude && (
      override.model !== undefined
        ? isClaudeModel(override.model)
        : override.provider?.id === NATIVE_PROVIDERS[defaultEngine]
    );
    const implicitEngine = spec.hostFamily === 'other' && (override.model !== undefined || override.provider !== undefined) && !keepsClaude
      ? models.families[spec.defaultFamily]
      // A review role named by model alone keeps that model's engine when the pack default changes family (MONO-1207).
      // Other roles keep the default engine: they already run this way, and their pins and transport depend on it.
      // Only an Antigravity chat defaults to its engine; `sonnet` or a GPT there means the same program as in Claude.
      : ((REVIEW_ROUND_ROLES.includes(role) || defaultEngine === 'antigravity') && reviewEngine(override.model, models.claudeModels)) || defaultEngine;
    const engine = override.transport === undefined ? override.engine ?? implicitEngine : TRANSPORT_ENGINES[override.transport];
    const family = Object.keys(models.families).find(name => models.families[name] === engine);
    const pack = spec[family];
    // Before family defaults were introduced, review roles accepted an explicit model of the other family.
    const legacyEngines = spec.defaultFamily !== undefined ? [] : role === 'autoreview' ? ['kimi', 'pi', 'codex']
      : ['code-review', 'code-review-checker'].includes(role) ? Object.values(models.families) : [];
    const gptEngineHint = override.transport === undefined && typeof override.engine === 'string' &&
      override.engine.toLowerCase() === 'gpt' && (spec.gpt || (spec.extraEngines ?? legacyEngines).includes('codex'))
      ? ' (для моделей GPT вместо "gpt" укажите engine: "codex")' : '';
    need(pack || (spec.extraEngines ?? legacyEngines).includes(engine), `${role}: unsupported engine/transport${gptEngineHint}`);
    if (!Object.hasOwn(overrides, role) && family !== 'claude') continue;
    const modelRole = modelChoiceRole(models, overrides, role, engine);
    if (!Object.hasOwn(overrides, role) && modelRole === role) continue;
    need((spec.defaultFamily !== undefined && pack) || engine === defaults[role].engine || typeof override.model === 'string',
      `${role}: changing engine requires model`);
    const model = overrides[modelRole]?.model ?? pack?.model ?? defaults[role].model;
    token(model, `${role}.model`);
    const route = { engine, model };
    if (role === 'autoreview') {
      need(override.effort === undefined, `${role}: use effortByRisk`);
      const efforts = override.effortByRisk ?? (engine === defaults[role].engine ? defaults[role].effortByRisk : null);
      fields(efforts, RISK_KEYS, `${role}.effortByRisk`);
      need(RISK_KEYS.every(risk => EFFORTS[engine].includes(efforts[risk])), `${role}: unsupported effort or missing risk escalation`);
      route.effortByRisk = { ...efforts };
    } else {
      need(override.effortByRisk === undefined, `${role}: effortByRisk is reviewer-only`);
      // Antigravity sells Claude without xhigh, so a Claude model there never inherits the role's Gemini effort.
      const inherited = engine === 'antigravity' && /^claude-/u.test(model) ? 'high' : pack?.effort ?? defaults[role].effort;
      route.effort = override.effort ?? inherited;
      need(EFFORTS[engine].includes(route.effort), `${role}: unsupported effort`);
    }
    const native = NATIVE_PROVIDERS[engine];
    Object.assign(route, providerFor(override.provider ?? { id: native, endpoint: null, credentialEnv: null }, engine, role));
    if (engine === 'pi') {
      need(!route.model.includes('/') || route.model.startsWith(route.provider.id + '/'), `${role}: pi model/provider mismatch`);
      if (!route.model.includes('/')) route.model = route.provider.id + '/' + route.model;
    }
    if (role === 'second-voice') need(route.provider.id === native && route.provider.endpoint === null,
      `${role}: requires a native ${engine} route`);
    roles[role] = route;
  }
  const records = config.models.pairingAccepted ?? [];
  need(Array.isArray(records), 'pairingAccepted must be an array');
  return { defaults, roles, records };
}
function pairFor(role, roles, reviewerRole = 'autoreview') {
  return { producer: { role, ...roles[role] }, reviewer: { ...(reviewerRole === 'code-review' ? { role: reviewerRole, checker: roles['code-review-checker'] } : {}), ...roles[reviewerRole] }, riskClasses: [...RISK_KEYS] };
}
function changedPairs(state, reviewerRole = 'autoreview') {
  return ['worker-default', 'worker-complex', 'worker-claude'].filter(role =>
    canonical(pairFor(role, state.roles, reviewerRole)) !== canonical(pairFor(role, state.defaults, reviewerRole))).map(role => pairFor(role, state.roles, reviewerRole));
}
export function requiredPairings(config, { packRoot, skillsRoot, host, reviewerRole = 'autoreview' } = {}) {
  need(['autoreview', 'code-review'].includes(reviewerRole), 'unsupported reviewer pairing role');
  return changedPairs(modelState(config, packRoot ?? skillsRoot, host), reviewerRole);
}
// Pairing records do not change the native-subscription requirement.
export const engineFamily = engine => ({ codex: 'gpt', claude: 'claude', antigravity: 'antigravity' })[engine] ?? null;
// Claude Code's own short model names.
export const SHORT_CLAUDE_MODEL = /^(opus|sonnet|haiku|fable)$/u;
// The engine a model name belongs to; null for a name of no known family.
function reviewEngine(model, claudeModels = {}) {
  if (/^gpt-/.test(model)) return 'codex';
  if (/^gemini-/.test(model)) return 'antigravity';
  return /^claude-/.test(model) || SHORT_CLAUDE_MODEL.test(model) || Object.hasOwn(claudeModels, model) ? 'claude' : null;
}
// A model's own family whatever engine runs it: Claude inside Antigravity is still Claude.
const modelEngine = (route, packRoot) => reviewEngine(route.model, modelPolicy(packRoot).claudeModels) ?? route.engine;
export const modelFamily = (route, packRoot = runtimePackRoot()) => route ? engineFamily(modelEngine(route, packRoot)) : null;
export const modelProvider = (route, packRoot = runtimePackRoot()) => NATIVE_PROVIDERS[modelEngine(route, packRoot)];
export function reviewFamilies(roles, packRoot) {
  const { claudeModels } = modelPolicy(packRoot);
  for (const role of REVIEW_ROUND_ROLES) {
    const { engine, model, provider, credentialEnv } = roles[role];
    // Antigravity runs models of several families and names an unknown one itself.
    const expected = engine === 'antigravity' ? engine : reviewEngine(model, claudeModels);
    need(expected, `${role}: model ${model} on engine ${engine} is of no known review family; name a gpt-… model, a claude-… model, a Claude alias or a gemini-… model`);
    need(engine === expected, `${role}: model ${model} does not run on engine ${engine}; set engine to ${expected}, or name a model for ${engine}`);
    need(provider.id === NATIVE_PROVIDERS[engine] && provider.endpoint === null && credentialEnv === null,
      `${role}: model ${model} on engine ${engine} requires the native subscription; remove provider`);
  }
}
export function validateModels(config, { packRoot, skillsRoot, host, reviewerRole = 'autoreview' } = {}) {
  need(['autoreview', 'code-review'].includes(reviewerRole), 'unsupported reviewer pairing role');
  const state = modelState(config, packRoot ?? skillsRoot, host);
  if (reviewerRole === 'code-review') reviewFamilies(state.roles, packRoot ?? skillsRoot);
  return state.roles;
}
// The fingerprint binds the route to the product's main file (`configDigest`, U9), not to the choices overlay.
export function resolveRole(role, config = {}, { configDigest, ...options } = {}) {
  // The hostless Second Voice resolver is the original launch-pin entry point.
  const host = options.host ?? (role === 'second-voice' ? 'claude-code' : 'codex');
  const roles = validateModels(config, { ...options, host, ...(['code-review', 'code-review-checker'].includes(role) ? { reviewerRole: 'code-review' } : {}) });
  need(Object.hasOwn(roles, role), `unknown role ${role}`);
  const route = roles[role];
  return { ...route, fingerprint: digest({ route, configDigest: configDigest ?? digest(config) }) };
}
export const WORKER_ROLES = ['worker-default', 'worker-complex', 'worker-claude'];

export function explicitWorkerRoute(role, config, packRoot) {
  const override = config.models?.roles?.[role];
  if (!['model', 'engine', 'transport'].some(field => override?.[field] !== undefined)) return null;
  const roles = { [role]: override };
  const legacyModel = config.models.roles['worker-claude']?.model;
  if (role === 'worker-default' && override.model === undefined && legacyModel !== undefined)
    roles['worker-claude'] = { model: legacyModel };
  return resolveRole(role, { models: { roles } }, { packRoot });
}

export function workerTransportName(config, role, { packRoot, transport = config.orchestration?.transport } = {}) {
  if (transport != null) return transport;
  const policyRole = role === 'worker-complex' ? role : 'worker-default';
  const engine = explicitWorkerRoute(policyRole, config, packRoot)?.engine;
  return engine === 'claude' ? 'claude-cli' : engine === 'antigravity' ? 'agy-cli' : 'codex-cli';
}

export function workerTransportConflict(config, role, { packRoot, transport = config.orchestration?.transport } = {}) {
  if (!['codex-cli', 'claude-cli', 'agy-cli'].includes(transport)) return null;
  const policyRole = role === 'worker-complex' ? role : 'worker-default';
  const selected = explicitWorkerRoute(policyRole, config, packRoot);
  if (!selected || selected.engine === TRANSPORT_ENGINES[transport]) return null;
  return `${policyRole} (${selected.model}): выбранная семья противоречит orchestration.transport=${transport}`;
}

export function resolveWorkerRole(role, config, transport, { packRoot, skillsRoot, configDigest = digest(config), pinnedRoute } = {}) {
  const options = { packRoot, skillsRoot, configDigest };
  const policyRole = role === 'worker-claude' ? 'worker-default' : role;
  const engine = TRANSPORT_ENGINES[transport];
  const selected = resolveRole(policyRole, config, options);
  if (selected.engine === engine) return selected;

  // Claude's ordinary worker inherits the legacy Claude settings when the canonical role has no Claude model.
  const roles = role === 'worker-claude' ? config.models?.roles : { [role]: { engine } };
  const fallback = resolveRole(role, { models: { roles: roles ?? {} } }, options);
  const effort = config.models?.roles?.[policyRole]?.effort;
  // Preserve the preexisting route for historical pins and leave conflict reporting to the caller.
  if (effort === undefined || pinnedRoute?.fingerprint === fallback.fingerprint ||
      explicitWorkerRoute(policyRole, config, packRoot ?? skillsRoot)) return fallback;
  return resolveRole(role, { models: { roles: { ...roles, [role]: { ...roles?.[role], effort } } } }, options);
}
export function baseModelConfig(worktree, base) {
  return readBaseConfig(worktree, base);
}
// MONO-548 (U9): the model settings of an attempt: the main file and the choices file at the same commit, the choices
// laid over before any role resolves; `configDigest` stays the main file's. Launch, the pin check and the review use it.
// Pins built this way say so (`modelRoutes.choices: true`); pins without it were built from the main file alone and keep
// that rule (`choices: false`) until their attempt ends.
// MONO-822: `personalRoles` are the personal profile's entries the attempt started with, laid over last; the live profile
// file is never read here.
export function attemptModelConfig(worktree, base, { choices = true, personalRoles = {}, packRoot } = {}) {
  const raw = readBaseConfig(worktree, base);
  const merged = choices ? overlayChoices(raw, readBaseConfig(worktree, base, CHOICES_FILE, null)) : raw;
  return { raw, configDigest: digest(raw), ...layPersonalRoles({ raw, merged }, personalRoles, packRoot && packLayout(packRoot).root) };
}
// `transport` is the product's pinned one, or null when the profile names the worker's family (`personalWorker`).
export function layPersonalRoles({ raw, merged }, personalRoles, packRoot) {
  const pinned = raw.orchestration?.transport ?? null, sources = {};
  let config = merged, personalWorker = false;
  for (const role of Object.keys(personalRoles)) {
    if (role === 'qa') continue; // Recorded for the attempt's QA pass only.
    ({ config, sources: sources[role] } = withProfile(config, role, { packRoot, active: { roles: personalRoles }, transport: pinned }));
    if (WORKER_ROLES.includes(role) && sources[role].engine) personalWorker = true;
  }
  return { config, sources, transport: personalWorker ? null : pinned, personalWorker };
}
// Launch pins bind the worker and the review round roles; a launch prepared by an older pack pinned the
// legacy reviewer instead (legacyReviewer), and both shapes stay valid until that attempt ends.
export const REVIEW_ROUND_ROLES = ['code-review', 'code-review-checker'];
export const wholeConfigRole = role => WORKER_ROLES.includes(role) || REVIEW_ROUND_ROLES.includes(role);
export function resolveModelRoutes(worktree, base, role, { legacyReviewer = false, choices = true, workerTransport, personalRoles, ...options } = {}) {
  const { config, configDigest } = attemptModelConfig(worktree, base, { choices, personalRoles, packRoot: options.packRoot ?? options.skillsRoot });
  need(['worker-default', 'worker-complex', 'worker-claude', 'second-voice'].includes(role), 'unsupported launch role');
  const pinned = [...new Set([role, ...(legacyReviewer ? ['autoreview'] : REVIEW_ROUND_ROLES)])];
  const routeOptions = { ...options, configDigest };
  return { base, configDigest, ...(choices ? { choices: true } : {}), ...(workerTransport ? { workerTransport } : {}), ...(personalRoles ? { personalRoles } : {}),
    roles: Object.fromEntries(pinned.map(name => [name, workerTransport && name === role
      ? resolveWorkerRole(name, config, workerTransport, routeOptions) : resolveRole(name, config, routeOptions)])) };
}

const EXPLICIT_SECRET_ENV = new Set([
  'GH_TOKEN', 'GITHUB_TOKEN',
  'OPENAI_API_KEY', 'CODEX_API_KEY',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
  'LINEAR_API_KEY', 'KIMI_API_KEY', 'GEMINI_API_KEY', 'XAI_API_KEY', 'MINIMAX_API_KEY',
  'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
  'NPM_TOKEN', 'NODE_AUTH_TOKEN',
]);
const SECRET_ENV_PATTERN = /(?:^|_)(?:API_KEY|ACCESS_KEY|SECRET_ACCESS_KEY|AUTH_TOKEN|ACCESS_TOKEN|API_TOKEN|SESSION_TOKEN|OAUTH_TOKEN|REFRESH_TOKEN|TOKEN|PAT|CREDENTIALS|SECRET)$/u;

function collectEnvSecrets(env = process.env, route = null) {
  const source = env ?? process.env;
  const explicit = new Set(EXPLICIT_SECRET_ENV);
  if (typeof route?.credentialEnv === 'string' && route.credentialEnv) explicit.add(route.credentialEnv);
  if (typeof route?.provider?.credentialEnv === 'string' && route.provider.credentialEnv) explicit.add(route.provider.credentialEnv);
  const secrets = [];
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== 'string' || !value) continue;
    if (explicit.has(key)) {
      if (value.length >= 4) secrets.push(value);
    } else if (SECRET_ENV_PATTERN.test(key) && value.length >= 6 && !/^(?:true|false|null|none|undefined|\d+)$/i.test(value)) {
      secrets.push(value);
    }
  }
  const codexHome = source?.CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8'));
    for (const candidate of [auth?.OPENAI_API_KEY, auth?.tokens?.access_token, auth?.tokens?.refresh_token, auth?.tokens?.id_token]) {
      if (typeof candidate === 'string' && candidate.length >= 4) secrets.push(candidate);
    }
  } catch {}
  return secrets;
}

export function redactEnvSecrets(text, env = process.env, route = null) {
  let out = String(text ?? '');
  if (!out) return out;
  const forms = [...new Set(collectEnvSecrets(env, route).flatMap(secret => [
    secret,
    JSON.stringify(secret).slice(1, -1),
    Buffer.from(secret).toString('base64'),
    encodeURIComponent(secret),
  ]))].filter(value => value.length >= 4).sort((a, b) => b.length - a.length);
  for (const value of forms) out = out.split(value).join('[REDACTED]');
  return out;
}

export const SECRET_QUERY_PARAM_RE = /^(?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|sig|signature|token|access_token)$/i;

// Shapes only a secret has: safe on prose.
export const SECRET_FORMATS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED]'],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*@/gi, '$1[REDACTED]@'],
  [/([?&](?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|sig|signature|token|access_token)=)[^&#\s"'<>)]+/gi, '$1[REDACTED]'],
  [/\b((?:set-)?cookie\s*[:=]\s*)([^\r\n)]*)/gi, (_, prefix, rest) => prefix + rest.replace(/=\s*("[^"]*"|[^;\s)]*)/g, '=[REDACTED]')],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED]'],
  [/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g, '[REDACTED]'],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, '[REDACTED]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED]'],
  [/\blin_api_[A-Za-z0-9_-]{16,}/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.?[A-Za-z0-9_-]*/g, '[REDACTED]'],
];
// Logs also lose whatever follows a secret-like name, at the price of ordinary words.
const LOG_SECRET_PATTERNS = [...SECRET_FORMATS,
  [/\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/\b((?:[A-Za-z_-]*(?:api[_-]?key|token|secret|passw(?:or)?d|authorization|credential|session)[A-Za-z_-]*)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s;,&)]+)/gi, '$1[REDACTED]'],
];

// Mask both live environment/auth secrets and well-known token shapes before writing findings or logs.
export function redactSecrets(text, env = process.env, route = null, patterns = LOG_SECRET_PATTERNS) {
  let out = redactEnvSecrets(text, env, route);
  if (!out) return out;
  for (const [pattern, replacement] of patterns) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

const ERROR_SECRET_FORMATS = [
  ...SECRET_FORMATS,
  [/\bsk[-_][A-Za-z0-9_-]{4,}/gi, '[REDACTED]'],
  [/\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
];
export function redactError(text) {
  return redactSecrets(text, process.env, null, ERROR_SECRET_FORMATS);
}

// Strip embedded credentials (userinfo and secret query parameters) from URLs before persisting to state files.
export function sanitizeUrlCredentials(rawUrl, env = process.env) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let cleaned = trimmed;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'ssh:') {
        parsed.password = '';
        if (parsed.username && parsed.username !== 'git') parsed.username = '';
      } else {
        parsed.username = '';
        parsed.password = '';
      }
      for (const [key, value] of [...parsed.searchParams.entries()]) {
        if (SECRET_QUERY_PARAM_RE.test(key) || redactSecrets(`?${key}=${value}`, env) !== `?${key}=${value}`) {
          parsed.searchParams.delete(key);
        }
      }
      cleaned = parsed.toString();
    } catch {
      cleaned = trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*@/i, '$1');
    }
  }
  return redactSecrets(cleaned, env);
}

// Fail-closed PR docs-only allowlist shared by scripts/verify.mjs and scripts/gate.mjs.
// Only paths that no non-doc test suite reads from the repository root are allowed here.
export const DOCS_ONLY_PATH = /^(?:docs\/(?:.+\.md|sources\.lock\.json)|plans\/.+\.md|changelog\.d\/[^/]+\.md)$/;
export function isDocsOnlyDiff(files) {
  return Array.isArray(files) && files.length > 0 && files.every((file) => typeof file === "string" && DOCS_ONLY_PATH.test(file));
}

if (isMain(import.meta.url)) {
  try {
    const args = flags(process.argv.slice(2));
    if (args.help) console.log('Usage: runtime.mjs --role <launch-role> --worktree <repo> --base <commit> [--skills-root <root>] (print modelRoutes; no launch)');
    else console.log(JSON.stringify(resolveModelRoutes(args.worktree, args.base, args.role, { skillsRoot: args['skills-root'] }), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

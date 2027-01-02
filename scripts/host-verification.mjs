// Host release verification runner, process-group cleanup, and host-run marker lifecycle.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  atomicJson,
  canonical,
  processStart,
  processStartEpoch,
  processTable,
  readJson,
  readProcessTempRootMarker,
  requireWorkingGit,
  resolvedLocation,
  verificationEnvironment,
  withLockSync,
} from "./runtime.mjs";
import { monoHome, samePath } from "./mono-home.mjs";
import {
  decisionRoots,
  productCatalogsFile,
  protectedLocation,
  recordProductCatalog,
  verificationMount,
  verificationTemp,
  workerGrants,
} from "./decision-storage.mjs";
import {
  acquireWarmVerificationSlot,
  cleanWarmTempDir,
  createHostVerificationTemp,
  ensureWarmVerificationVolume,
  hostVerificationSandbox,
  isBootProbeCached,
  prepareWarmVerificationCheckout,
  probeHostVerificationSandboxOnce,
  recordBootProbeSuccess,
  releaseVerificationVolume,
  releaseWarmCheckoutClaim,
  sandboxProbeCacheFile,
} from "./host-verification-sandbox.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const requireThat = (truth, reason) => { if (!truth) throw new Error(reason); };

const GIT_ROUTING = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX",
];
const safeGitArgs = ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", "-c", "advice.graftFileDeprecated=false"];
function safeGitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_GRAFT_FILE: "/dev/null", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0",
  });
  return env;
}
function rejectExecutableFilters(cwd, env = safeGitEnv()) {
  const result = spawnSync(requireWorkingGit(env, { cwd }), [...safeGitArgs, "config", "--null", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"], { cwd, env, encoding: "utf8" });
  requireThat([0, 1].includes(result.status), "cannot inspect repository Git filter configuration");
  requireThat(!result.stdout.split("\0").some(item => item.slice(item.indexOf("\n") + 1).trim()),
    "repository Git filters require a trusted isolation policy before privileged verification reads");
}
function git(cwd, ...args) {
  const env = safeGitEnv();
  rejectExecutableFilters(cwd, env);
  return execFileSync(requireWorkingGit(env, { cwd }), [...safeGitArgs, ...args], { cwd, env, encoding: "utf8" }).trim();
}

export function directoryEntries(directory) {
  try { return fs.readdirSync(directory); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}

export class HostRunBusy extends Error {
  constructor(message) { super(message); this.code = "EHOSTRUN"; }
}

export const hostRunMarker = (evidenceRoot, collectionId) =>
  path.join(evidenceRoot, "verification", `${collectionId.replace(/[^A-Za-z0-9.-]+/g, "-")}.running`);

export const hostRunCheckout = (evidenceRoot, collectionId) =>
  hostRunMarker(evidenceRoot, collectionId).replace(/\.running$/, ".checkout");

export function removeHostCheckout(evidenceRoot, collectionId) {
  releaseWarmCheckoutClaim(evidenceRoot, collectionId);
  const checkout = hostRunCheckout(evidenceRoot, collectionId);
  releaseVerificationVolume(checkout);
  fs.rmSync(checkout, { recursive: true, force: true });
}

function readRunRecord(file) {
  try {
    const record = readJson(file);
    if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error(`invalid record: ${file}`);
    return record;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

const hostRunRoot = pinsFile => path.dirname(path.dirname(path.dirname(pinsFile)));

function evidenceRoots(root) {
  const roots = new Set();
  const dispatch = path.join(root, "dispatch");
  for (const name of directoryEntries(dispatch)) {
    const pinsFile = path.join(dispatch, name, "pins.json");
    try {
      const stat = fs.lstatSync(pinsFile, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      const record = readRunRecord(pinsFile);
      if (typeof record?.evidenceRoot === "string" && path.isAbsolute(record.evidenceRoot)) {
        roots.add(record.evidenceRoot);
      }
    } catch {}
  }
  const releaseVerification = path.join(root, "landing", "release-verification");
  if (fs.existsSync(path.join(releaseVerification, "verification"))) roots.add(releaseVerification);
  return roots;
}

export function hostRunsInProgress(root) {
  const markers = [];
  try {
    for (const evidenceRoot of evidenceRoots(root)) {
      const directory = path.join(evidenceRoot, "verification");
      for (const name of directoryEntries(directory).filter(entry => entry.endsWith(".running")).sort()) {
        markers.push(path.join(directory, name));
      }
    }
  } catch (error) {
    throw new HostRunBusy(`host verification markers unavailable; wait for evidence access to be restored: ${error.message}`);
  }
  return markers;
}

const sameStart = (a, b) => typeof a === "string" && typeof b === "string" && a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
const sameLeader = (leader, procStart, procStartEpoch) => Number.isFinite(procStartEpoch) && Number.isFinite(leader.procStartEpoch)
  ? leader.procStartEpoch === procStartEpoch : sameStart(leader.procStart, procStart);

export function hostGroupState(rows, group, { procStart = null, procStartEpoch = null, leaderExited = false, leaderConfirmed = false, stoppedEpoch = null } = {}) {
  if (!Number.isSafeInteger(group) || group <= 1) return "unconfirmed";
  const live = rows.filter(row => !row.state.startsWith("Z"));
  const members = live.filter(row => row.group === group);
  if (!members.length) return "stopped";
  const leader = live.find(row => row.pid === group);
  if (leader) {
    if (leaderExited) return "stopped";
    if (!procStart && !Number.isFinite(procStartEpoch)) return "unconfirmed";
    if (!sameLeader(leader, procStart, procStartEpoch)) return "stopped";
    return leader.group === group ? "live" : "unconfirmed";
  }
  if (!procStart && !Number.isFinite(procStartEpoch) && !leaderExited && !leaderConfirmed) return "unconfirmed";
  const startSecond = Number.isFinite(procStartEpoch) ? Math.floor(procStartEpoch / 1000) * 1000 : null;
  const stoppedSecond = Number.isFinite(stoppedEpoch) ? Math.floor(stoppedEpoch / 1000) * 1000 : null;
  const confirmed = [];
  let hasUnknownEpoch = false;
  for (const row of members) {
    if (!Number.isFinite(row.procStartEpoch)) { hasUnknownEpoch = true; continue; }
    if ((startSecond !== null && row.procStartEpoch < startSecond) || (stoppedSecond !== null && row.procStartEpoch > stoppedSecond)) continue;
    confirmed.push(row);
  }
  if (!confirmed.length && !hasUnknownEpoch) return "stopped";
  return confirmed.length && (leaderExited || leaderConfirmed) ? "live" : "unconfirmed";
}

export async function stopHostGroup(group, procStart = null, {
  procStartEpoch = null,
  leaderExited = false,
  leaderConfirmed: initialConfirmed = false,
  stoppedEpoch = null,
  readProcessTable = processTable,
  signal = (target, sig) => process.kill(target, sig),
  waitMs = 100,
} = {}) {
  const effectiveReadTable = readProcessTable === processTable
    ? () => processTable({ commands: false })
    : readProcessTable;
  let leaderConfirmed = initialConfirmed;
  let unconfirmedRetries = 0;
  for (let attempt = 0; attempt < 40; attempt++) {
    let rows;
    try { rows = effectiveReadTable(); }
    catch (error) { return `verification descendants unverified: ${error.message}`; }
    const disposition = hostGroupState(rows, group, { procStart, procStartEpoch, leaderExited, leaderConfirmed, stoppedEpoch });
    if (disposition === "stopped") return null;
    if (disposition !== "live") {
      const transientUnknown = (leaderExited || leaderConfirmed) && unconfirmedRetries < 5 &&
        rows.some(row => row.group === group && !row.state.startsWith("Z") && !Number.isFinite(row.procStartEpoch));
      if (transientUnknown) {
        unconfirmedRetries++;
        await new Promise(resolve => setTimeout(resolve, waitMs));
        continue;
      }
      return "verification group identity not confirmed";
    }
    unconfirmedRetries = 0;
    if (!leaderExited && rows.some(row => row.group === group && row.pid === group && !row.state.startsWith("Z"))) leaderConfirmed = true;
    try { signal(-group, "SIGKILL"); } catch (error) { if (!["ESRCH", "EPERM"].includes(error?.code)) return `verification group not stopped: ${error.message}`; }
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }
  return "verification descendants still live after SIGKILL";
}

export async function reapHostTempProcesses(tempRoot, {
  startedAt = null,
  readProcessTable = processTable,
  checkTempRoot = readProcessTempRootMarker,
  signal = (target, sig) => process.kill(target, sig),
  ownPid = process.pid,
  ownUid = process.getuid?.() ?? null,
  waitMs = 50,
  maxWaitMs = 1000,
} = {}) {
  const mount = typeof tempRoot === "string" && path.isAbsolute(tempRoot) ? verificationMount(tempRoot) : null;
  const sharedTemp = typeof tempRoot === "string" && path.isAbsolute(tempRoot) ? verificationTemp(tempRoot) : null;
  const volumeTemp = (mount !== null && (tempRoot === path.join(mount, "t") || path.dirname(tempRoot) === path.join(mount, "t"))) ||
    (sharedTemp !== null && (tempRoot === sharedTemp || path.dirname(tempRoot) === sharedTemp));
  if (typeof tempRoot !== "string" || !path.isAbsolute(tempRoot) || (!volumeTemp && path.basename(tempRoot).length < 7)) return [];
  const baseNames = new Set([path.resolve(tempRoot)]);
  try { baseNames.add(fs.realpathSync(tempRoot)); } catch {}
  for (const name of [...baseNames]) {
    if (name.startsWith("/private/")) baseNames.add(name.slice("/private".length));
    else if (name.startsWith("/var/") || name.startsWith("/tmp/")) baseNames.add("/private" + name);
    if (name.startsWith("/System/Volumes/Data/")) baseNames.add(name.slice("/System/Volumes/Data".length));
    else if (volumeTemp && name.startsWith("/Users/")) baseNames.add("/System/Volumes/Data" + name);
  }
  const references = [...baseNames].map(name => name.replace(/\/+$/u, "")).filter(Boolean);
  let effectiveStart = Number.isFinite(startedAt) ? startedAt : null;
  if (effectiveStart === null && readProcessTable === processTable) {
    try {
      const stat = fs.statSync(tempRoot);
      const created = Math.min(stat.birthtimeMs || Infinity, stat.ctimeMs || Infinity, stat.mtimeMs || Infinity);
      if (Number.isFinite(created)) effectiveStart = created;
    } catch {}
  }
  const startSecond = effectiveStart !== null ? Math.floor(effectiveStart / 1000) * 1000 - 1000 : null;
  const find = () => {
    let rows;
    try { rows = readProcessTable(); } catch { return null; }
    const byPid = new Map(rows.map(row => [row.pid, row]));
    const ancestors = new Set([ownPid]);
    for (let cursor = byPid.get(ownPid); cursor && cursor.ppid > 1 && !ancestors.has(cursor.ppid); cursor = byPid.get(cursor.ppid)) {
      ancestors.add(cursor.ppid);
    }
    const ancestorGroups = new Set([...ancestors].map(pid => byPid.get(pid)?.group).filter(Boolean));
    const matches = rows.filter(row => {
      if (row.state.startsWith("Z") || !Number.isSafeInteger(row.pid) || row.pid <= 1 || ancestors.has(row.pid)) return false;
      if (ownUid !== null && Number.isInteger(row.uid) && row.uid !== ownUid) return false;
      if (startSecond !== null && Number.isFinite(row.procStartEpoch) && row.procStartEpoch < startSecond) return false;
      return checkTempRoot(row, references) === "matched";
    });
    return { matches, ancestorGroups };
  };
  const found = find();
  if (!found || !found.matches.length) return [];
  for (const row of found.matches) {
    const target = row.group === row.pid && !found.ancestorGroups.has(row.group) ? -row.pid : row.pid;
    try { signal(target, "SIGKILL"); } catch (error) { if (!["ESRCH", "EPERM"].includes(error?.code)) throw error; }
  }
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const remaining = find();
    if (!remaining || !remaining.matches.length) break;
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }
  return found.matches;
}

function snapshotEvidenceDir(baseRoot, dir) {
  const entries = {};
  if (!fs.existsSync(dir)) return entries;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    const rel = path.relative(baseRoot, file);
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile()) {
        const content = fs.readFileSync(file);
        entries[rel] = { hash: crypto.createHash("sha256").update(content).digest("hex"), content: content.toString("base64") };
      } else {
        entries[rel] = { nonFile: true };
      }
    } catch {}
  }
  return entries;
}

function captureEvidenceSnapshot(evidenceRoot) {
  return {
    ...snapshotEvidenceDir(evidenceRoot, evidenceRoot),
    ...snapshotEvidenceDir(evidenceRoot, path.join(evidenceRoot, "history")),
  };
}

function reconcileEvidenceSnapshot(evidenceRoot, snapshot = {}) {
  const touched = [];
  const quarantineDir = path.join(evidenceRoot, "quarantine");
  const quarantine = (file) => {
    try {
      fs.mkdirSync(quarantineDir, { recursive: true });
      fs.renameSync(file, path.join(quarantineDir, `${Date.now()}-${path.basename(file)}`));
    } catch {
      try { fs.rmSync(file, { force: true }); } catch {}
    }
  };
  for (const [rel, before] of Object.entries(snapshot)) {
    const file = path.isAbsolute(rel) ? rel : path.join(evidenceRoot, rel);
    let stat = null;
    try { stat = fs.lstatSync(file); } catch {}
    if (!stat) {
      touched.push(`missing ${path.basename(file)}`);
      if (before.content !== undefined) {
        try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.from(before.content, "base64")); } catch {}
      }
      continue;
    }
    if (!stat.isFile()) {
      if (!before.nonFile) {
        touched.push(`replaced ${path.basename(file)}`);
        quarantine(file);
        if (before.content !== undefined) {
          try { fs.writeFileSync(file, Buffer.from(before.content, "base64")); } catch {}
        }
      }
      continue;
    }
    const content = fs.readFileSync(file);
    const hash = crypto.createHash("sha256").update(content).digest("hex");
    if (hash !== before.hash) {
      touched.push(`modified ${path.basename(file)}`);
      if (before.content !== undefined) {
        try { fs.writeFileSync(file, Buffer.from(before.content, "base64")); } catch {}
      }
    }
  }
  for (const dir of [evidenceRoot, path.join(evidenceRoot, "history")]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      const rel = path.relative(evidenceRoot, file);
      if (Object.hasOwn(snapshot, rel) || Object.hasOwn(snapshot, file)) continue;
      touched.push(`unexpected ${name}`);
      quarantine(file);
    }
  }
  return touched.length ? `evidence changed during host verification: ${touched.join("; ")}` : null;
}

export const HOST_RUN_LEGACY_MAX_AGE_MS = 3600_000;
const releaseVerifyTree = id => /^release-verify:([a-f0-9]{40}):/.exec(id ?? "")?.[1] ?? null;

function ownerProcessLive(state, rows, { allowOwnPid = false } = {}) {
  if (!Number.isSafeInteger(state?.ownerPid) || state.ownerPid <= 1) return false;
  if (allowOwnPid && state.ownerPid === process.pid) return false;
  const owner = rows.find(row => row.pid === state.ownerPid && !row.state.startsWith("Z"));
  if (!owner) return false;
  if (state.ownerProcStart || Number.isFinite(state.ownerProcStartEpoch)) {
    return sameLeader(owner, state.ownerProcStart ?? null, state.ownerProcStartEpoch ?? null);
  }
  return true;
}

function hostRunMarkerState(state, rows, { allowOwnPid = false, now = Date.now() } = {}) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return "unconfirmed";
  if (ownerProcessLive(state, rows, { allowOwnPid })) return "live";
  if (state.group !== null && state.group !== undefined) {
    return hostGroupState(rows, state.group, {
      procStart: state.procStart ?? null,
      procStartEpoch: state.procStartEpoch ?? null,
    });
  }
  if (Number.isSafeInteger(state.ownerPid) && state.ownerPid > 1) {
    return "stopped";
  }
  // Legacy marker without ownerPid stays live until max run age, then can be cleaned.
  if (state.ownerPid === undefined) {
    const started = Date.parse(state.startedAt ?? "");
    if (!Number.isFinite(started)) return "unconfirmed";
    return now - started < HOST_RUN_LEGACY_MAX_AGE_MS ? "live" : "stopped";
  }
  return "unconfirmed";
}

function trySettleDeadHostRunsSync(openMarkers, { ownTree = null, now = Date.now() } = {}) {
  let rows;
  try { rows = processTable({ commands: false }); }
  catch { return openMarkers; }
  const stillOpen = [];
  for (const marker of openMarkers) {
    let state;
    try { state = readRunRecord(marker); }
    catch { stillOpen.push(marker); continue; }
    if (!state) continue;
    if (typeof state.collectionId !== "string" || !state.collectionId || hostRunMarkerState(state, rows, { now }) !== "stopped") {
      stillOpen.push(marker);
      continue;
    }
    const markerTree = releaseVerifyTree(state.collectionId);
    // Never delete or reconcile markers/checkouts belonging to another release tree.
    if (ownTree && markerTree && markerTree !== ownTree) continue;
    const evidenceRoot = resolvedLocation(path.dirname(path.dirname(marker)));
    if (state.evidenceSnapshot) reconcileEvidenceSnapshot(evidenceRoot, state.evidenceSnapshot);
    removeHostCheckout(evidenceRoot, state.collectionId);
    fs.rmSync(marker, { force: true });
  }
  return stillOpen;
}

export function openHostRun(evidenceRoot, collectionId, pinsFile, options) {
  const marker = hostRunMarker(evidenceRoot, collectionId);
  const root = hostRunRoot(pinsFile);
  return withLockSync(path.join(root, "launch.lock"), () => {
    const open = trySettleDeadHostRunsSync(hostRunsInProgress(root), { ownTree: releaseVerifyTree(collectionId) });
    if (open.length) {
      throw new HostRunBusy(`host verification ${path.basename(open[0], ".running")} is running or unrecovered in this orchestrator root; repeat after it ends`);
    }
    const snapshotRoot = resolvedLocation(evidenceRoot);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    const ownerPid = process.pid;
    const ownerProcStart = processStart(ownerPid);
    const ownerProcStartEpoch = processStartEpoch(ownerPid);
    const state = {
      collectionId,
      pinsFile,
      ownerPid,
      ...(ownerProcStart ? { ownerProcStart } : {}),
      ...(Number.isFinite(ownerProcStartEpoch) ? { ownerProcStartEpoch } : {}),
      group: null,
      startedAt: new Date().toISOString(),
      headDirectories: [snapshotRoot],
      historyDirectories: [path.join(snapshotRoot, "history")],
      evidenceSnapshot: captureEvidenceSnapshot(snapshotRoot),
    };
    atomicJson(marker, state);
    options?.onOpen?.(state);
    return marker;
  }, options);
}

export async function recoverHostRun(evidenceRoot, collectionId, pinsFile, { afterStop, markerState } = {}) {
  const state = markerState ?? readRunRecord(hostRunMarker(evidenceRoot, collectionId));
  if (!state || state.collectionId !== collectionId || !samePath(state.pinsFile ?? pinsFile, pinsFile)) return null;
  evidenceRoot = fs.realpathSync(evidenceRoot);
  const marker = hostRunMarker(evidenceRoot, collectionId);
  let rows = null;
  try { rows = processTable({ commands: false }); } catch {}
  if (rows && ownerProcessLive(state, rows, { allowOwnPid: true })) {
    throw new HostRunBusy(`host verification ${collectionId} is owned by a live process`);
  }
  if (state.group !== null) {
    const failure = Number.isInteger(state.group) && state.group > 0 && state.procStart
      ? await stopHostGroup(state.group, state.procStart, { procStartEpoch: state.procStartEpoch ?? null })
      : "verification group without a start identity";
    if (failure) throw new Error(`host verification group of ${collectionId} not confirmed stopped: ${failure}`);
  } else {
    const disposition = rows ? hostRunMarkerState(state, rows, { allowOwnPid: true }) : "unconfirmed";
    if (disposition !== "stopped") {
      throw new HostRunBusy(`host verification ${collectionId} is still starting or owner status unconfirmed`);
    }
  }
  afterStop?.();
  const root = hostRunRoot(pinsFile);
  const settle = () => {
    const touched = state.evidenceSnapshot ? reconcileEvidenceSnapshot(evidenceRoot, state.evidenceSnapshot) : null;
    removeHostCheckout(evidenceRoot, collectionId);
    fs.rmSync(marker, { force: true });
    return touched ?? "host run interrupted";
  };
  if (markerState) return withLockSync(path.join(root, "launch.lock"), settle);
  return withLockSync(path.join(root, "launch.lock"), () => {
    const current = readRunRecord(marker);
    return current && canonical(current) === canonical(state) ? settle() : null;
  });
}

export function settleHostRun(evidenceRoot, collectionId, pinsFile, { keepMarker = false, markerState } = {}) {
  const root = hostRunRoot(pinsFile);
  const marker = hostRunMarker(evidenceRoot, collectionId);
  return withLockSync(path.join(root, "launch.lock"), () => {
    let current = null, markerError = null, inaccessible = false;
    try {
      const stat = fs.lstatSync(marker, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) markerError = `not a regular file: ${marker}`;
      else if (stat) current = readRunRecord(marker);
      if (!current) markerError ??= `missing ${marker}`;
      else if (markerState && canonical(current) !== canonical(markerState)) markerError = `changed ${marker}`;
    } catch (error) {
      markerError = error.message;
      inaccessible = true;
    }
    const state = markerState ?? current;
    if (!state) return inaccessible ? { touched: `evidence changed during host verification: marker unavailable: ${markerError}` } : { gone: true };
    if (state.collectionId !== collectionId || !samePath(state.pinsFile, pinsFile)) return null;
    const snapshotRoot = resolvedLocation(evidenceRoot);
    const touched = state.evidenceSnapshot ? reconcileEvidenceSnapshot(snapshotRoot, state.evidenceSnapshot) : null;
    if (!keepMarker) removeHostCheckout(evidenceRoot, collectionId);
    const pending = keepMarker || inaccessible;
    try {
      if (!pending) fs.rmSync(marker, { force: true });
      else if (markerError) atomicJson(marker, state);
    } catch (error) {
      markerError = [markerError, error.message].filter(Boolean).join("; ");
      return { touched: `evidence changed during host verification: marker unavailable: ${markerError}`, pending: true };
    }
    if (markerError) return { touched: touched ? `${touched}; marker unavailable: ${markerError}` : `evidence changed during host verification: marker unavailable: ${markerError}`, pending };
    return { touched, pending };
  }) ?? { gone: true };
}

const SANDBOX_TEST = "macOS sandbox permits";
const MAC_PATTERNS = ["cleanup after parent exit"];
export const MAC_TESTS = [
  "--test", "--test-reporter=tap", "--test-concurrency=2",
  `--test-name-pattern=^(${MAC_PATTERNS.join("|")})`,
  "scripts/skills-process.test.mjs",
];
export const RELEASE_MAC_PATTERNS = [
  "AE8 teardown owned volume", "AE8 teardown gate volume", "MONO-1102: warm macOS APFS volume",
  "a real node --test file process stops once the shell",
];
export const RELEASE_MAC_RUNS = [
  ["--test", "--test-reporter=tap", "--test-concurrency=2",
    "scripts/host-verification-sandbox.test.mjs", "scripts/orphan-guard.test.mjs", "scripts/os-tools.test.mjs"],
  ["--test", "--test-reporter=tap", "--test-name-pattern=^MONO-1518:", "scripts/pack-machines.test.mjs"],
];
export const LINUX_ONLY_TESTS = ["Linux bwrap allows the checkout and private temp, and denies a neighboring write"];

export const declaredTests = source => source.split(/^(?=(?:[^\n]*\))?[ \t]*test\()/m).flatMap(block => {
  const match = /^(?:[^\n]*?\))?[ \t]*test\((?:(["'`])((?:\\.|(?!\1).)*)\1( \+)?)?/.exec(block);
  if (!match) return [];
  const [title, ...rest] = match[2]?.split("${") ?? [null];
  return [{ title: title?.replace(/\\(.)/g, "$1") ?? null, dynamic: Boolean(match[3] || rest.length), block }];
});

export function missingMacTest(passed, readSource, release) {
  const has = ({ title, dynamic }) => passed.some(name => dynamic ? name.startsWith(title) : name === title);
  for (const title of release ? [...MAC_PATTERNS, ...RELEASE_MAC_PATTERNS] : MAC_PATTERNS) if (!has({ title, dynamic: true })) return title;
  for (const run of release ? [MAC_TESTS, ...RELEASE_MAC_RUNS] : [MAC_TESTS]) {
    const selected = new RegExp(run.find(arg => arg.startsWith("--test-name-pattern="))?.split("=")[1] ?? "");
    for (const file of run.filter(arg => arg.endsWith(".test.mjs"))) for (const item of declaredTests(readSource(file)))
      if (item.title && selected.test(item.title) && !LINUX_ONLY_TESTS.includes(item.title) && !has(item)) return item.title;
  }
  return null;
}

const tapTests = tap => [...tap.matchAll(/^( *)(not ok|ok) \d+ - (.+?)( # (?:SKIP|TODO)\b.*)?$/gmi)].map(([, indent, status, name, directive]) =>
  ({ name: name.replace(/\\([\\#])/g, "$1"), nested: indent !== "", ok: status === "ok" && !directive, skipped: /SKIP/i.test(directive ?? "") }));
const passedTests = tap => tapTests(tap).filter(item => item.ok && !item.nested).map(item => item.name);

export function requireMacTests(tap, readSource, release) {
  const bad = tapTests(tap).find(item => !item.ok && !(item.skipped && LINUX_ONLY_TESTS.includes(item.name)));
  requireThat(!bad, `macOS test ${bad?.skipped ? "skipped" : "failed"}: ${bad?.name}`);
  const missing = missingMacTest(passedTests(tap), readSource, release);
  requireThat(missing === null, `no passing macOS test for ${missing}`);
}

const failureLines = text => text.split("\n").filter(line => /^\s*(FAIL\b|not ok\b|✖)|AssertionError|Error:/.test(line)).join("\n");

function openVerificationLog(marker) {
  const base = marker.replace(/\.running$/, "");
  for (let n = 1; ; n++) {
    const log = n === 1 ? `${base}.log` : `${base}-${n}.log`;
    try { return { log, fd: fs.openSync(log, "wx", 0o644) }; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
}

export async function runHostVerification(verification, repo, head, evidenceRoot, collectionId, pinsFile, onMarker) {
  const { command, args, ci, macOnly = !!ci, mono, darwinUserTemp, releaseMac, unsandboxed } = verification;
  const marker = hostRunMarker(evidenceRoot, collectionId);
  let checkout = null;
  let warmSlot = null;
  let warmMount = null;
  let keepWarmClaim = false;
  let opened;
  try {
    openHostRun(evidenceRoot, collectionId, pinsFile, { onOpen: state => { opened = state; onMarker?.(state); } });
  } catch (error) {
    if (error.code === "EHOSTRUN") return { command, args, host: true, head, exitCode: null, busy: error.message };
    throw error;
  }
  const { log, fd } = openVerificationLog(marker);
  const startedAt = Date.now();
  let tempRoot;
  const wrapper = `(async()=>{let token="";for await(const chunk of process.stdin)token+=chunk;if(token!=="go\\n")process.exit(1);
let status=0;for(const {launch:[command,...args],env} of JSON.parse(process.argv[1])){
const r=require("node:child_process").spawnSync(command,args,{stdio:["ignore","inherit","inherit"],env:{...process.env,...env}});
if(r.error)console.error(r.error.message);status||=r.status??(r.signal?128:1);}process.exit(status);})()`;
  try {
    let sandbox, env;
    let preparing = "clean checkout of the head";
    const probeCacheFile = sandboxProbeCacheFile(process.env);
    try {
      removeHostCheckout(evidenceRoot, collectionId);
      const objects = path.resolve(repo, git(repo, "rev-parse", "--git-common-dir"), "objects");
      const pins = pinsFile && fs.lstatSync(pinsFile, { throwIfNoEntry: false }) ? readJson(pinsFile) : null;
      if (!fs.lstatSync(productCatalogsFile(), { throwIfNoEntry: false })) {
        const bootstrapCatalog = pins?.root
          ? path.dirname(protectedLocation(pins.root, "product root", []))
          : path.join(monoHome(), "orchestrator");
        recordProductCatalog(bootstrapCatalog);
      }
      const grants = [...(pins?.workerWritableRoots ?? []), ...workerGrants(pins?.root)];
      const allowDarwinUserTemp = process.platform === "darwin" && (darwinUserTemp === true || pins?.hostVerificationDarwinUserTemp === true);
      env = verificationEnvironment();
      for (const key of GIT_ROUTING) delete env[key];
      const gitEnv = safeGitEnv();
      warmSlot = acquireWarmVerificationSlot(evidenceRoot, objects, allowDarwinUserTemp ? "apfs" : "dir", { collectionId, marker, pinsFile });
      if (allowDarwinUserTemp) {
        preparing = "isolated macOS checkout and private temporary directory";
        decisionRoots(grants);
        const protectedRoots = [
          repo, git(repo, "rev-parse", "--absolute-git-dir"), path.dirname(objects),
          ...opened.headDirectories, ...opened.historyDirectories, evidenceRoot, pinsFile,
          pins?.root, pins?.root && path.join(pins.root, "workers.json"),
          pins?.packRoot, pins?.skillsRoot, path.resolve(scriptDir, ".."),
        ].filter(Boolean);
        ({ checkout, tempRoot, mount: warmMount } = ensureWarmVerificationVolume(warmSlot.slotDir, grants));
        Object.assign(env, { TMPDIR: tempRoot, TMP: tempRoot, TEMP: tempRoot });
        preparing = "host verification sandbox";
        sandbox = hostVerificationSandbox(checkout, tempRoot, process.platform, protectedRoots, { darwinUserTemp: true });
        probeHostVerificationSandboxOnce(sandbox, {
          cwd: checkout, env, checkout, tempRoot, profileKind: "darwin-user-temp", cacheFile: probeCacheFile,
        });
        preparing = "clean checkout of the head";
        prepareWarmVerificationCheckout(checkout, objects, head, { gitArgs: safeGitArgs, gitEnv });
      } else {
        checkout = path.join(warmSlot.slotDir, "checkout");
        prepareWarmVerificationCheckout(checkout, objects, head, { gitArgs: safeGitArgs, gitEnv });
        preparing = "private host verification temporary directory";
        tempRoot = createHostVerificationTemp();
        Object.assign(env, { TMPDIR: tempRoot, TMP: tempRoot, TEMP: tempRoot });
        preparing = "host verification sandbox";
        decisionRoots(grants);
        protectedLocation(tempRoot, "private host verification temporary directory", grants);
        sandbox = hostVerificationSandbox(checkout, tempRoot);
        probeHostVerificationSandboxOnce(sandbox, {
          cwd: checkout, env, checkout, tempRoot,
          profileKind: process.platform === "darwin" ? "darwin-tight" : `${process.platform}-sandbox`,
          cacheFile: probeCacheFile,
        });
      }
      if (macOnly || releaseMac || (mono && process.platform === "darwin")) {
        delete env.MONO_TEST_SHARD;
        delete env.MONO_TEST_SHARD_REPORT;
        delete env.NODE_TEST_CONTEXT;
      }
      if (mono && process.platform === "darwin") {
        const sandboxSelfHash = crypto.createHash("sha256")
          .update(fs.readFileSync(path.join(scriptDir, "host-verification-sandbox.mjs")))
          .update(fs.readFileSync(path.join(scriptDir, "host-verification-sandbox.test.mjs")))
          .digest("hex");
        const skipSelfTest = process.env.MONO_REQUIRE_HOST_SANDBOX !== "1" &&
          isBootProbeCached("darwin-mono-sandbox-test", sandboxSelfHash, { cacheFile: probeCacheFile });
        if (!skipSelfTest) {
          preparing = "installed macOS sandbox test";
          const testEnv = { ...env, MONO_REQUIRE_HOST_SANDBOX: "1" };
          await new Promise((resolve, reject) => {
            const probe = spawn(process.execPath, ["--test", "--test-reporter=tap", `--test-name-pattern=^${SANDBOX_TEST}`, path.join(scriptDir, "host-verification-sandbox.test.mjs")],
              { cwd: scriptDir, env: testEnv, stdio: ["ignore", fd, fd], timeout: 180_000 });
            probe.once("error", reject);
            probe.once("close", (code, signal) => code === 0 ? resolve() : reject(new Error(signal ? `signal ${signal}` : `exit ${code}`)));
          });
          requireThat(passedTests(fs.readFileSync(log, "utf8")).some(name => name.startsWith(SANDBOX_TEST)), `no passing macOS test for ${SANDBOX_TEST}`);
          recordBootProbeSuccess("darwin-mono-sandbox-test", sandboxSelfHash, { cacheFile: probeCacheFile });
        }
      }
    } catch (cause) {
      const error = `${preparing} failed: ${cause.message}`;
      fs.writeSync(fd, error + "\n");
      if (!cause?.volumeCleanupFailed) removeHostCheckout(evidenceRoot, collectionId);
      return { command, args, host: true, head, exitCode: 1, error, durationMs: Date.now() - startedAt, log, tail: error };
    }
    let group = null, procStart = null, procStartEpoch = null, exited = false, registered = null;
    const { exitCode, error } = await new Promise(resolve => {
      const confined = [sandbox.command, ...sandbox.args];
      const hostTemp = Object.fromEntries(["TMPDIR", "TMP", "TEMP"].map(key => [key, os.tmpdir()]));
      const launches = macOnly ? [] : [unsandboxed ? { launch: [command, ...args], env: hostTemp } : { launch: [...confined, command, ...args] }];
      if (macOnly || releaseMac) launches.push({ launch: [...confined, command, ...MAC_TESTS] });
      if (releaseMac) for (const run of RELEASE_MAC_RUNS) launches.push({
        launch: [command, ...run],
        env: { ...hostTemp, MONO_CLAUDE_LOGIN_CHECK: "off" },
      });
      const child = spawn(process.execPath, ["--input-type=commonjs", "-e", wrapper, JSON.stringify(launches)],
        { cwd: checkout, detached: true, stdio: ["pipe", fd, fd], env });
      child.stdin.on("error", () => {});
      child.once("error", cause => resolve({ exitCode: null, error: cause.message }));
      child.once("exit", (code, signal) => { exited = true; resolve({ exitCode: code ?? (signal ? 128 : null), error: signal ? `signal ${signal}` : null }); });
      try {
        group = child.pid;
        procStart = processStart(group);
        procStartEpoch = processStartEpoch(group);
        if (!procStart) throw new Error("verification group incarnation unavailable");
        const state = { ...opened, group, procStart, ...(Number.isFinite(procStartEpoch) ? { procStartEpoch } : {}) };
        atomicJson(marker, state);
        onMarker?.(state);
        registered = true;
        child.stdin.end("go\n");
      } catch (cause) { child.stdin.destroy(); registered = cause.message; }
    });
    fs.closeSync(fd);
    const descendants = group ? await stopHostGroup(group, procStart, { procStartEpoch, leaderExited: exited }) : null;
    keepWarmClaim = Boolean(descendants);
    let text, logError;
    try { text = fs.readFileSync(log, "utf8"); }
    catch (cause) { text = logError = `host verification log unavailable: ${cause.message}`; }
    if ((macOnly || releaseMac) && exitCode === 0 && !logError) {
      try { requireMacTests(text, file => git(repo, "show", `${head}:${file}`), releaseMac); }
      catch (cause) { logError = cause.message; text += "\n" + logError; }
    }
    return {
      command, args, host: true, head,
      ...(macOnly ? { hostArgs: MAC_TESTS } : {}),
      ...(releaseMac ? { tests: passedTests(text) } : {}),
      ...(ci ? { ci } : {}),
      exitCode: registered === true && !logError ? exitCode ?? 1 : 1,
      ...((logError ?? error) ? { error: logError ?? error } : {}),
      ...(registered !== true ? { error: `verification group registration failed: ${registered}` } : {}),
      ...(descendants ? { descendants } : {}),
      durationMs: Date.now() - startedAt,
      log,
      tail: (failureLines(text) || text).slice(-4000),
    };
  } finally {
    try { fs.closeSync(fd); } catch {}
    if (tempRoot) await reapHostTempProcesses(tempRoot, { startedAt }).catch(() => {});
    if (warmMount) {
      if (!keepWarmClaim) {
        try { cleanWarmTempDir(warmMount); } catch {}
      }
    } else if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
    warmSlot?.release(keepWarmClaim);
  }
}

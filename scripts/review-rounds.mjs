// Review rounds: the worker writes a round request file into its mailbox; the
// collector, started at attempt launch, admits it into a host-owned ledger and
// records one terminal result bound to that request (collectionId and digest).
import { releaseVerificationVolume, releaseWarmCheckoutClaim } from "./host-verification-sandbox.mjs";
import { verificationMount, verificationTemp } from "./decision-storage.mjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { atomicJson, baseModelConfig, canonical, digest, readJson, lockTreeDead, syncDir, processInfo, processStart, processTable, readProcessTempRootMarker, resolvedLocation, shipBotChecks, tryDescriptorLock, withLockSync, REVIEW_PRODUCER } from "./runtime.mjs";
import { currentName, samePath, sameRecord } from "./mono-home.mjs";
import { configFile, deliveryConfig, greptileModeAtBase, readBaseConfig } from "./settings.mjs";
import { awakeWindow, powerEvents } from "./qa-sleep.mjs";
import { acceptedScreenRemarks, addRemarks, screenRoundStatus } from "./qa-remarks.mjs";
import { compareScreens, readScreenDesign, screenCaptureDigest, screenHoldingDetails, screenRemarkIssues, selectedScreenFiles } from "./qa-screen.mjs";
import { withTaskMutexes } from "./qa-mutex.mjs";
import { sameIssueNumber } from "./workbench-linear.mjs";

export const TERMINAL = ["done", "refused", "failed"];
export const roundRequestName = (issue, attempt) => `${issue}-round-a${attempt}.json`;
export const roundsDirectory = (root, issue, attempt) => path.join(root, "consumed", `${issue}-a${attempt}`, "rounds");
export const collectorLock = (root, issue, attempt) => path.join(root, "reports", `${issue}-collector-a${attempt}.lock`);
export const requestDigest = request => digest({ ...request, collect: false });
export function receiptMatchesCollection(receipt, collectionId, pins) {
  return !!receipt && receipt.collectionId === collectionId && sameRecord(receipt.pins, pins);
}
export function directoryEntries(directory) {
  try { return fs.readdirSync(directory); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}
// Per-file stat cache for immutable evidence/history receipts (avoids re-reading and
// re-parsing tens of MB of JSON every tick while still checking nlink/stat on every call).
const receiptHistoryCache = new Map();
const MAX_HISTORY_ROOT_CACHES = 32;
const HISTORY_FLOOR_SLACK_NS = 60_000n * 1_000_000n;

// Lower bound for history receipt timestamps belonging to one or more attempt pins.json files.
// Uses min(birthtime, mtime) minus 60s skew; returns null (full scan) if any pins file is absent.
export function pinsHistoryFloorNs(pinsFile) {
  const files = Array.isArray(pinsFile) ? pinsFile : [pinsFile];
  if (!files.length) return null;
  let minFloor = null;
  for (const file of files) {
    if (typeof file !== "string" || !file) return null;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
    if (!stat?.isFile()) return null;
    const birth = stat.birthtimeNs > 0n && stat.birthtimeNs < stat.mtimeNs ? stat.birthtimeNs : stat.mtimeNs;
    const floor = birth > HISTORY_FLOOR_SLACK_NS ? birth - HISTORY_FLOOR_SLACK_NS : 0n;
    if (minFloor === null || floor < minFloor) minFloor = floor;
  }
  return minFloor;
}

function getHistoryCache(historyDir) {
  let cache = receiptHistoryCache.get(historyDir);
  if (!cache) {
    cache = new Map();
    receiptHistoryCache.set(historyDir, cache);
    while (receiptHistoryCache.size > MAX_HISTORY_ROOT_CACHES) {
      receiptHistoryCache.delete(receiptHistoryCache.keys().next().value);
    }
  }
  return cache;
}

function scanHistoryEntries(evidenceRoot, { rejectHardLinks = true, sinceNs = null } = {}) {
  const history = path.join(evidenceRoot, "history");
  const names = directoryEntries(history).filter(name => name.endsWith(".json"));
  const cache = getHistoryCache(history);
  const seen = new Set();
  const entries = [];
  for (const name of names) {
    const file = path.join(history, name);
    seen.add(file);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
    if (!stat?.isFile()) {
      cache.delete(file);
      continue;
    }
    if (stat.nlink !== 1n) {
      cache.delete(file);
      if (rejectHardLinks) throw new Error("linked review history receipt: " + file);
      continue;
    }
    const cached = cache.get(file);
    if (cached &&
        cached.dev === stat.dev &&
        cached.ino === stat.ino &&
        cached.mode === stat.mode &&
        cached.size === stat.size &&
        cached.mtimeNs === stat.mtimeNs &&
        cached.ctimeNs === stat.ctimeNs) {
      if (cached.receipt) entries.push({ file, receipt: cached.receipt });
      continue;
    }
    if (sinceNs !== null) {
      // POSIX updates ctime on every creation, write, link or utimes call, so backdating mtime cannot hide a receipt.
      const latestNs = stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs;
      if (latestNs < sinceNs) continue;
    }
    try {
      const receipt = readJson(file)?.receipt ?? null;
      cache.set(file, {
        dev: stat.dev, ino: stat.ino, mode: stat.mode, size: stat.size,
        mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, receipt,
      });
      if (receipt) entries.push({ file, receipt });
    } catch (error) {
      cache.delete(file);
      if (accessDenied(error)) throw error;
    }
  }
  for (const key of cache.keys()) {
    if (!seen.has(key)) cache.delete(key);
  }
  return entries;
}

export function receiptHistoryEntries(evidenceRoot, { sinceNs = null, rejectHardLinks = true } = {}) {
  return scanHistoryEntries(evidenceRoot, { rejectHardLinks, sinceNs });
}
export function collectionReceiptFiles(evidenceRoot, collectionId, pins) {
  const sinceNs = pinsHistoryFloorNs(pins?.file);
  return receiptHistoryEntries(evidenceRoot, { sinceNs }).filter(({ receipt }) => receiptMatchesCollection(receipt, collectionId, pins))
    .map(({ file }) => file);
}
// Host verification (pinned hostVerification): the marker exists while the collection's host run may still
// write; a receipt for that collection is untrusted until the gate removes it after its evidence check.
// The marker holds the run's process group and the evidence snapshot taken before it started, so the
// gate (normal end) and collector recovery (gate died mid-run) settle the same way.
export const hostRunMarker = (evidenceRoot, collectionId) =>
  path.join(evidenceRoot, "verification", `${collectionId.replace(/[^A-Za-z0-9.-]+/g, "-")}.running`);
function readRunRecord(file) {
  try {
    const record = readJson(file);
    if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error(`invalid record: ${file}`);
    return record;
  }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}
export function ownsHostRun(evidenceRoot, collectionId, pinsFile) {
  const state = readRunRecord(hostRunMarker(evidenceRoot, collectionId));
  return !!state && state.collectionId === collectionId && samePath(state.pinsFile, pinsFile);
}
export function receiptHasOpenHostRun(evidenceRoot, receipt) {
  const marker = hostRunMarker(evidenceRoot, receipt?.collectionId ?? "");
  try {
    const state = readRunRecord(marker);
    return !!state && (!state.pinsFile || (state.collectionId === receipt?.collectionId && samePath(state.pinsFile, receipt?.pins?.file)));
  } catch { return true; }
}
// The clean checkout of the request's committed head that the host run executes in (a repository of its own, never
// the worker's working copy). Derived like the marker, so recovery never removes a path read from a file.
export const hostRunCheckout = (evidenceRoot, collectionId) => hostRunMarker(evidenceRoot, collectionId).replace(/\.running$/, ".checkout");
export function removeHostCheckout(evidenceRoot, collectionId) {
  releaseWarmCheckoutClaim(evidenceRoot, collectionId);
  const checkout = hostRunCheckout(evidenceRoot, collectionId);
  releaseVerificationVolume(checkout);
  fs.rmSync(checkout, { recursive: true, force: true });
}
export function quarantineEvidence(evidenceRoot, file) {
  const target = path.join(evidenceRoot, "quarantine", `${Date.now()}-${path.basename(file)}`);
  fs.mkdirSync(path.dirname(target), { recursive: true }); fs.renameSync(file, target);
}
const attemptOf = (receiptPins, pinsFile) => typeof receiptPins === "string" && path.dirname(currentName(receiptPins)) === path.dirname(currentName(pinsFile));
// MONO-502: the review gate reads history receipts of earlier attempts of the same issue (their record carries over),
// so in history any receipt of the issue is judged and kept like this attempt's own.
const issueOf = file => /^([A-Z][A-Z0-9]*-[1-9][0-9]*)-a[1-9][0-9]*$/.exec(path.basename(path.dirname(file)))?.[1];
const issueOfAttempt = (receiptPins, pinsFile) => typeof receiptPins === "string" && path.dirname(path.dirname(currentName(receiptPins))) === path.dirname(path.dirname(currentName(pinsFile))) &&
  !!issueOf(pinsFile) && issueOf(receiptPins) === issueOf(pinsFile);
// Sandboxed runs protect this attempt and the issue history it consumes.
// Legacy root-wide snapshots retain their original settlement semantics.
// MONO-483: the attempt's host-owned control files beside the launch pins (task-changes.json, review-retries.json)
// are judged too: the run has host rights, and a planted task change or review retry would steer the review gate.
const CONTROL_FILES = ["task-changes.json", "task-changes-editorial.json", "review-retries.json",
  "voided-rounds.json", "late-pr-replies.json", "worker-deaths.json", "green-ship.json"];
const HEAD_RECEIPT_FILE = /^[a-f0-9]{40}\.json$/i;
const isForeignHead = record => record?.foreignHead === true || record?.foreignHistoryHashes !== undefined;
// The filename reserves this host-owned record even if a run supplies invalid JSON or another binding.
const GREPTILE_EVIDENCE_FILE = /^(?:[a-f0-9]{40}\.greptile-|greptile-(?:calls|observations)-)[a-f0-9]{64}\.json$/;
const accessDenied = error => error.code === "EACCES" || error.code === "EPERM";
// The caller supplies only readable history from this head file's evidence root.
// Snapshot ownership is deliberately ignored: covered history is protected regardless of its pins.
export function foreignHeadSources(file, error, pinsFile, history) {
  if (!accessDenied(error) || !HEAD_RECEIPT_FILE.test(path.basename(file))) return [];
  const head = path.basename(file).slice(0, -5).toLowerCase();
  const matching = history.filter(({ receipt }) => typeof receipt?.head === "string" && receipt.head.toLowerCase() === head);
  if (matching.some(({ receipt }) => attemptOf(receipt.pins?.file, pinsFile))) return [];
  return matching.filter(({ receipt }) => typeof receipt.pins?.file === "string" && path.isAbsolute(receipt.pins.file));
}
// Control files whose entries a refused startup may void during the run: each is restored under its own lock.
const VOIDABLE = { "review-retries.json": "review-retries.lock" };
export const TASK_CHANGES_LOCK = "task-changes.lock";
const LINEAR_TASK_CHANGE_URL = /^https:\/\/linear\.app\/\S+$/u;
const PENDING_TASK_CHANGE_KEYS = ["attempt", "logOffset", "pid", "procStart", "thread_id"];

export function isValidPendingTaskChangeMeta(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  if (Object.keys(meta).sort().join(",") !== PENDING_TASK_CHANGE_KEYS.join(",")) return false;
  return Number.isSafeInteger(meta.attempt) && meta.attempt > 0 &&
    Number.isSafeInteger(meta.pid) && meta.pid > 0 &&
    Number.isSafeInteger(meta.logOffset) && meta.logOffset >= 0 &&
    (meta.thread_id === null || (typeof meta.thread_id === "string" && meta.thread_id.trim() !== "")) &&
    (meta.procStart === null || (typeof meta.procStart === "string" && meta.procStart.trim() !== ""));
}

export function isConfirmedTaskChange(change, number) {
  return Boolean(change) && typeof change === "object" && !Array.isArray(change) &&
    change.number === number &&
    LINEAR_TASK_CHANGE_URL.test(change.url ?? "") &&
    typeof change.text === "string" && change.text.trim() !== "" &&
    change.status === undefined && change.pending === undefined;
}

export function isPendingTaskChange(change, number) {
  return Boolean(change) && typeof change === "object" && !Array.isArray(change) &&
    Object.keys(change).sort().join(",") === "number,pending,recordedAt,status,text,url" &&
    change.number === number &&
    LINEAR_TASK_CHANGE_URL.test(change.url ?? "") &&
    typeof change.text === "string" && change.text.trim() !== "" &&
    typeof change.recordedAt === "string" && !Number.isNaN(Date.parse(change.recordedAt)) &&
    change.status === "pending" &&
    isValidPendingTaskChangeMeta(change.pending);
}

export function confirmedTaskChangeOf(change) {
  const { status: _status, pending: _pending, ...confirmed } = change;
  return confirmed;
}

export function pendingTaskChangeKey(change) {
  return digest({
    number: change.number,
    url: change.url,
    text: change.text,
    recordedAt: change.recordedAt,
    pending: change.pending,
  });
}

export function taskChangeResolutionsFile(pinsDirectory) {
  const attemptDir = path.basename(pinsDirectory);
  const dispatchDir = path.dirname(pinsDirectory);
  if (path.basename(dispatchDir) !== "dispatch" || !/^[A-Z][A-Z0-9]*-[1-9][0-9]*-a[1-9][0-9]*$/u.test(attemptDir)) return null;
  return path.join(path.dirname(dispatchDir), "consumed", attemptDir, "task-change-resolutions.json");
}

export function readTaskChangeResolutions(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return {};
  if (!stat.isFile()) throw new Error(`invalid task-change-resolutions.json: ${file}`);
  const data = readJson(file);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`invalid task-change-resolutions.json: ${file}`);
  return data;
}
// MONO-482 review: the run's host rights reach every attempt of the root, so the control files of every attempt
// directory under dispatch/ are judged (a later attempt's directory created during the run too), not only its own.
const attemptDirectories = (pinsFile, reader) => {
  const own = path.dirname(pinsFile);
  const dispatch = path.basename(path.dirname(own)) === "dispatch" ? path.dirname(own) : path.join(hostRunRoot(pinsFile), "dispatch");
  const stat = reader.stat(dispatch);
  if (stat && !stat.isDirectory()) { reader.invalidDirectory(dispatch); return []; }
  if (!stat) return [];
  const dirs = reader.names(dispatch).map(name => path.join(dispatch, name));
  return [...new Set([own, ...dirs])].sort();
};
const controlLabel = (file, pinsFile) => path.dirname(file) === path.dirname(pinsFile) ? path.basename(file) : `${path.basename(path.dirname(file))}/${path.basename(file)}`;

function evidenceReader({ onError, onRepair, onDirectory, known = new Map(), classifyUnreadableHeads = false } = {}) {
  const knownChildren = new Map();
  for (const [file, record] of known) {
    const paths = record.control ? [file, path.dirname(file)] : [file];
    for (const candidate of paths) {
      const directory = path.dirname(candidate);
      if (!knownChildren.has(directory)) knownChildren.set(directory, new Set());
      knownChildren.get(directory).add(path.basename(candidate));
    }
  }
  const failed = (file, error) => {
    if (!onError) throw error;
    onError(file, error);
  };
  return {
    classifyUnreadableHeads,
    knownForeignHead(file) { return isForeignHead(known.get(file)); },
    invalidDirectory(file) { failed(file, new Error(`invalid evidence directory: ${file}`)); },
    stat(file, covered = true) {
      let stat;
      try { stat = fs.lstatSync(file, { throwIfNoEntry: false }); }
      catch (error) { failed(file, error); return null; }
      if (covered && stat?.isDirectory()) onDirectory?.(file, stat);
      if (onRepair && (covered || known.get(file)?.ours) && stat && stat.uid === process.getuid?.()) {
        // A hard-linked file may also name an inode outside the snapshot.
        const currentMode = stat.mode & 0o7777;
        if (stat.isFile() && (currentMode & 0o400)) return stat;
        const mode = stat.isDirectory() ? 0o700 : stat.isFile() && stat.nlink === 1 ? 0o600 : 0;
        if ((currentMode & mode) !== mode) {
          try {
            fs.chmodSync(file, currentMode | mode);
            // A directory we could already read and traverse only needed temporary write access.
            onRepair(file, stat.isDirectory() && (currentMode & 0o500) === 0o500 ? currentMode : undefined);
          }
          catch (error) { failed(file, error); }
        }
      }
      return stat;
    },
    names(directory) {
      try { return fs.readdirSync(directory); }
      catch (error) {
        failed(directory, error);
        // The folder remains unresolved. Its known entries can still be checked by name.
        return [...(knownChildren.get(directory) ?? [])];
      }
    },
    bytes(file, skipReadError) {
      try { return fs.readFileSync(file); }
      catch (error) {
        if (!(isForeignHead(known.get(file)) && accessDenied(error)) && !skipReadError?.(error)) failed(file, error);
        return null;
      }
    },
  };
}

export function evidenceSnapshot(evidenceRoot, pinsFile, historyDirectories = null, reader = evidenceReader(), headDirectories = [evidenceRoot], scopedHead = null) {
  const files = [];
  for (const directory of scopedHead ? [path.dirname(pinsFile)] : attemptDirectories(pinsFile, reader)) {
    const stat = reader.stat(directory);
    if (!stat) continue;
    if (!stat.isDirectory()) {
      if (directory === path.dirname(pinsFile) || issueOf(path.join(directory, "pins.json"))) {
        files.push([directory, { hash: "irregular", ours: true, attemptDirectory: true }]);
      }
      continue;
    }
    for (const name of CONTROL_FILES) {
      const file = path.join(directory, name), stat = reader.stat(file);
      if (!stat) continue;
      const bytes = stat.isFile() ? reader.bytes(file) : null;
      files.push([file, { ...snapshotBytes(stat, bytes, true), ours: true, history: false, control: true }]);
    }
  }
  if (reader.stat(evidenceRoot)?.isDirectory()) files.push(...reviewGroupsSnapshot(evidenceRoot, pinsFile, reader, scopedHead));
  const historyReceipts = new Map();
  const historyLocations = new Set(historyDirectories ?? [path.join(evidenceRoot, "history")]);
  for (const directory of new Set([...historyLocations, ...headDirectories])) {
    if (historyLocations.has(directory)) {
      const parent = path.dirname(directory), parentStat = reader.stat(parent);
      if (parentStat && !parentStat.isDirectory()) reader.invalidDirectory(parent);
      if (!parentStat?.isDirectory()) continue;
    }
    const stat = reader.stat(directory);
    if (!stat) continue;
    const history = historyLocations.has(directory), coveredHistory = history && historyDirectories !== null;
    if (!stat.isDirectory()) { reader.invalidDirectory(directory); continue; }
    const peerRoot = !history && directory !== evidenceRoot;
    const indexHistory = reader.classifyUnreadableHeads && history;
    const receipts = indexHistory ? [] : historyReceipts.get(path.join(directory, "history")) ?? [];
    for (const name of reader.names(directory)) {
      const head = !history && HEAD_RECEIPT_FILE.test(name);
      const decision = !history && GREPTILE_EVIDENCE_FILE.test(name);
      if (peerRoot ? !head && !decision : !name.endsWith(".json")) continue;
      if (scopedHead && !history && name !== `${scopedHead}.json` &&
          !(decision && (name.startsWith(scopedHead) || name.startsWith("greptile-calls-")))) continue;
      const file = path.join(directory, name);
      const entry = reader.stat(file, decision || (coveredHistory && !scopedHead));
      if (!entry || (!entry.isFile() && !decision && !coveredHistory && !reader.knownForeignHead(file))) continue;
      let foreignHistoryHashes;
      const classify = reader.classifyUnreadableHeads && head ? error => {
        const sources = foreignHeadSources(file, error, pinsFile, receipts);
        if (!sources.length) return false;
        foreignHistoryHashes = [...new Set(sources.map(source => source.hash))];
        return true;
      } : undefined;
      const bytes = entry.isFile() ? reader.bytes(file, classify) : null;
      const releaseRecord = !history && directory === evidenceRoot && resolvedLocation(path.dirname(pinsFile)) === resolvedLocation(evidenceRoot) && /^[a-f0-9]{40,64}\.json$/i.test(name);
      let ours = decision || releaseRecord || (coveredHistory && !scopedHead);
      let receipt;
      if (bytes && (!ours || indexHistory)) {
        try { receipt = JSON.parse(bytes)?.receipt; } catch {}
      }
      const binding = receipt?.pins?.file;
      if (!ours && receipt) ours = attemptOf(binding, pinsFile) || (history && issueOfAttempt(binding, pinsFile));
      const snapshot = snapshotBytes(entry, bytes, ours);
      if (indexHistory && receipt) receipts.push({ receipt, hash: snapshot.hash });
      if (scopedHead && history && !ours) continue;
      const foreignHead = head && !ours && typeof binding === "string" && path.isAbsolute(binding);
      if (peerRoot && !ours && !foreignHead && !foreignHistoryHashes && !reader.knownForeignHead(file)) continue;
      files.push([file, { ...snapshot, ours, history, ...(decision ? { decision } : {}),
        ...(foreignHead ? { foreignHead } : {}),
        ...(foreignHistoryHashes ? { foreignHistoryHashes } : {}) }]);
    }
    if (indexHistory) historyReceipts.set(directory, receipts);
  }
  return files;
}

function snapshotBytes(stat, bytes, keepBytes) {
  if (!bytes) return { hash: stat.isFile() ? "unreadable" : "irregular" };
  return { hash: crypto.createHash("sha256").update(bytes).digest("hex"),
    ...(keepBytes ? { bytes: bytes.toString("base64"), mode: stat.mode & 0o7777 } : {}) };
}

function restoreFileMode(file, mode) {
  if (mode === undefined) return; // Legacy marks did not record permissions.
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw new Error(`invalid evidence file: ${file}`);
  if ((stat.mode & 0o7777) === mode) return;
  if (stat.nlink !== 1) throw new Error(`linked evidence file: ${file}`);
  fs.chmodSync(file, mode);
}
// The snapshot of review-retries.json goes back under its own lock, but a void the current file
// carries for the same entry is kept: a void only narrows what an entry may do (a refused startup may void it during the host run).
function restoreVoidable(file, bytes) {
  withLockSync(path.join(path.dirname(file), VOIDABLE[path.basename(file)]), () => {
    const old = JSON.parse(Buffer.from(bytes, "base64").toString("utf8"));
    let current = [];
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      try { current = readJson(file); }
      catch (error) { if (!(error instanceof SyntaxError) && error.code !== "ENOENT") throw error; }
    }
    const voided = new Map((Array.isArray(current) ? current : []).filter(item => typeof item?.void === "string").map(item => [`${item.number}@${item.recordedAt}`, item.void]));
    const restored = Array.isArray(old) ? old.map(item => voided.has(`${item?.number}@${item?.recordedAt}`) && item.void === undefined ? { ...item, void: voided.get(`${item.number}@${item.recordedAt}`) } : item) : old;
    fs.rmSync(file, { recursive: true, force: true });
    // Byte for byte when no void had to be kept.
    if (canonical(restored) === canonical(old)) fs.writeFileSync(file, Buffer.from(bytes, "base64"), { flag: "wx" }); else atomicJson(file, restored);
  });
}
function pendingResolution(root, file, pending, issue) {
  const key = pendingTaskChangeKey(pending);
  const resolutionsFile = taskChangeResolutionsFile(path.dirname(file));
  if (resolutionsFile) {
    const outcome = readTaskChangeResolutions(resolutionsFile)[key];
    if (outcome === "confirmed" || outcome === "refused") return outcome;
  }
  try {
    const registry = readJson(path.join(root, "workers.json"));
    const entry = registry && typeof registry === "object" && !Array.isArray(registry) ? registry[issue] : null;
    const meta = pending.pending;
    if (entry && entry.attempt === meta.attempt && entry.pid === meta.pid &&
        (!meta.procStart || !entry.procStart || entry.procStart === meta.procStart)) {
      if (entry.startup?.status === "ready" && entry.startup.pid === meta.pid && entry.startup.logOffset === meta.logOffset &&
          (!meta.thread_id || entry.thread_id === meta.thread_id)) return "confirmed";
      if (entry.startup?.status === "refused" && entry.startup.pid === meta.pid && entry.startup.logOffset === meta.logOffset) return "refused";
    }
  } catch {}
  return "starting";
}
function pendingRestoreTarget(status, confirmedPrefix, expectedConfirmed, oldBytes) {
  if (status === "confirmed") return { kind: "json", value: expectedConfirmed };
  if (status === "refused") return confirmedPrefix.length ? { kind: "json", value: confirmedPrefix } : { kind: "remove" };
  return { kind: "bytes", bytes: oldBytes };
}
function parsePendingTaskChangeSnapshot(file, oldBytes) {
  let oldList;
  try { oldList = JSON.parse(Buffer.from(oldBytes, "base64").toString("utf8")); }
  catch { return null; }
  if (!Array.isArray(oldList) || !oldList.length) return null;
  const pending = oldList.at(-1);
  if (!isPendingTaskChange(pending, oldList.length)) return null;
  const confirmedPrefix = oldList.slice(0, -1);
  if (confirmedPrefix.some((item, index) => !isConfirmedTaskChange(item, index + 1))) return null;
  const named = /^([A-Z][A-Z0-9]*-[1-9][0-9]*)-a([1-9][0-9]*)$/u.exec(path.basename(path.dirname(file)));
  if (!named || pending.pending.attempt !== Number(named[2])) return null;
  return {
    issue: named[1],
    pending,
    confirmedPrefix,
    expectedConfirmed: [...confirmedPrefix, confirmedTaskChangeOf(pending)],
    oldBytes,
  };
}
function restorePendingTaskChangesUnlocked(file, target, oldMode) {
  fs.rmSync(file, { recursive: true, force: true });
  const parent = path.dirname(file);
  if (target.kind === "remove") {
    if (fs.existsSync(parent)) syncDir(parent);
    return;
  }
  if (target.kind === "json") atomicJson(file, target.value);
  else {
    fs.mkdirSync(parent, { recursive: true });
    fs.writeFileSync(file, Buffer.from(target.bytes, "base64"), { flag: "wx" });
  }
  restoreFileMode(file, oldMode);
}
// An agy-cli resume records a pending task-changes.json entry under launch.lock before releasing the lock
// across confirmStartup. A host verification snapshot taken in that window already holds the pending entry;
// settlement reads both task-changes.json and its host-owned resolution ledger under task-changes.lock and
// accepts only the exact state matching the authoritative startup status (starting, confirmed, or refused).
function checkAndRestorePendingTaskChange(file, old, parsed, root, failures, repaired) {
  if (failures.has(file)) return { allowed: false };
  const parent = path.dirname(file);
  const parentStat = fs.lstatSync(parent, { throwIfNoEntry: false });
  if (!parentStat || !parentStat.isDirectory()) {
    try {
      if (parentStat && !parentStat.isDirectory()) throw new Error(`invalid evidence directory: ${parent}`);
      const status = pendingResolution(root, file, parsed.pending, parsed.issue);
      const target = pendingRestoreTarget(status, parsed.confirmedPrefix, parsed.expectedConfirmed, parsed.oldBytes);
      restorePendingTaskChangesUnlocked(file, target, old.mode);
      return { allowed: false };
    } catch {
      return { allowed: false, restoreError: true };
    }
  }
  try {
    return withLockSync(path.join(parent, TASK_CHANGES_LOCK), () => {
      const status = pendingResolution(root, file, parsed.pending, parsed.issue);
      const target = pendingRestoreTarget(status, parsed.confirmedPrefix, parsed.expectedConfirmed, parsed.oldBytes);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      let allowed = false;
      if (!repaired.has(file)) {
        if (!stat) {
          allowed = status === "refused" && parsed.confirmedPrefix.length === 0;
        } else if (stat.isFile()) {
          const bytes = fs.readFileSync(file);
          if (status === "starting") {
            allowed = crypto.createHash("sha256").update(bytes).digest("hex") === old.hash;
          } else {
            let nowList = null;
            try { nowList = JSON.parse(bytes.toString("utf8")); } catch {}
            if (Array.isArray(nowList)) {
              if (status === "confirmed") allowed = canonical(nowList) === canonical(parsed.expectedConfirmed);
              else if (status === "refused") allowed = canonical(nowList) === canonical(parsed.confirmedPrefix);
            }
          }
        }
      }
      if (allowed) {
        if (old.mode !== undefined && stat?.isFile() && (stat.mode & 0o7777) !== old.mode) {
          restoreFileMode(file, old.mode);
        }
      } else {
        restorePendingTaskChangesUnlocked(file, target, old.mode);
      }
      return { allowed };
    });
  } catch {
    return { allowed: false, restoreError: true };
  }
}
// Restore earlier evidence and quarantine additions within the scope recorded by the marker.
export function evidenceTouched(snapshot, evidenceRoot, pinsFile, historyDirectories = null) {
  return reconcileEvidence(snapshot, evidenceRoot, pinsFile, { historyDirectories }).touched;
}

function reconcileEvidence(snapshot, evidenceRoot, pinsFile, { historyDirectories, headDirectories, scopedHead }, afterRestore) {
  if (historyDirectories) evidenceRoot = resolvedLocation(evidenceRoot);
  // The marker may be older than the move of the Mono folder: the same files must not look replaced.
  [evidenceRoot, pinsFile] = [evidenceRoot, pinsFile].map(currentName);
  [historyDirectories, headDirectories] = [historyDirectories, headDirectories].map(list => list?.map(currentName));
  const touched = [];
  const before = new Map(), directoryModes = new Map();
  for (const [saved, record] of snapshot) {
    const file = currentName(saved);
    if (record.hash === "directory") directoryModes.set(file, record.mode);
    else before.set(file, record);
  }
  const failures = new Set(), repaired = new Set(), directoryModesToRestore = new Map();
  const reader = evidenceReader({
    known: before,
    onError: file => failures.add(file),
    onDirectory(file, stat) {
      const original = directoryModes.get(file);
      if (original !== undefined && original !== (stat.mode & 0o7777) && !directoryModesToRestore.has(file)) directoryModesToRestore.set(file, original);
    },
    onRepair(file, mode) {
      if (mode === undefined || directoryModesToRestore.has(file)) repaired.add(file);
      else directoryModesToRestore.set(file, mode);
    },
  });
  const restore = (file, action) => {
    try { action(); failures.delete(file); } catch { failures.add(file); }
  };
  const verification = path.join(evidenceRoot, "verification");
  if (directoryModes.has(verification) && reader.stat(evidenceRoot)?.isDirectory()) {
    const stat = reader.stat(verification);
    if (stat && !stat.isDirectory()) reader.invalidDirectory(verification);
  }
  // Repair the parent before visiting a history folder, including when one pinned root is another root's history.
  const histories = [...(historyDirectories ?? [])].sort((left, right) => left.length - right.length);
  for (const directory of histories) {
    if (!reader.stat(path.dirname(directory))?.isDirectory()) continue;
    const stat = reader.stat(directory);
    if (stat && !stat.isDirectory()) {
      touched.push(path.relative(evidenceRoot, directory));
      restore(directory, () => quarantine(path.dirname(directory), directory));
    }
  }
  const after = new Map(evidenceSnapshot(evidenceRoot, pinsFile, historyDirectories ?? null, reader, headDirectories, scopedHead));
  const quarantineRecord = (file, record) => {
    const directory = path.dirname(file);
    const root = record.history && historyDirectories ? path.dirname(directory)
      : !record.history && !record.control && HEAD_RECEIPT_FILE.test(path.basename(file)) ? directory : evidenceRoot;
    quarantine(root, file);
  };
  function quarantine(root, file) {
    const rootStat = reader.stat(root), directory = path.join(root, "quarantine");
    if (rootStat && !rootStat.isDirectory()) throw new Error(`quarantine root unavailable: ${root}`);
    const stat = reader.stat(directory);
    if ((stat && !stat.isDirectory()) || failures.has(directory)) throw new Error(`quarantine unavailable: ${directory}`);
    quarantineEvidence(root, file);
  }
  // MONO-494 review: saved review groups of every attempt are discarded on any change, never put back: a missing cache
  // only costs a rerun, a planted one would pass unreviewed work. This attempt's (or an irregular entry) is touched evidence.
  const label = file => path.relative(evidenceRoot, file);
  const remove = file => fs.rmSync(file, { recursive: true, force: true });
  // Move only the irregular entry before recovering controls. Its target may hold unrelated data.
  for (const [file, now] of after) {
    if (!now.attemptDirectory) continue;
    touched.push(label(file));
    restore(file, () => quarantine(evidenceRoot, file));
  }
  for (const [file, old] of before) {
    if (!old.cache) continue;
    const now = after.get(file);
    if (now?.hash === old.hash && old.hash !== "irregular") continue;
    restore(file, () => remove(file));
    if (old.ours || now?.ours || old.hash === "irregular" || now?.hash === "irregular" || !now) touched.push(label(file));
  }
  for (const [file, now] of after) {
    if (!now.cache || before.has(file)) continue;
    restore(file, () => remove(file));
    if (now.ours || now.hash === "irregular") touched.push(label(file));
  }
  for (const [file, old] of before) {
    if (old.cache || old.attemptDirectory) continue;
    const now = after.get(file);
    // A head skipped at opening has no saved bytes. Compare against the history
    // fingerprints captured at opening, never against history read during settlement.
    if (old.foreignHistoryHashes) {
      if ((now?.hash === "unreadable" && !failures.has(file)) || old.foreignHistoryHashes.includes(now?.hash)) continue;
      touched.push(label(file));
      if (now) restore(file, () => quarantineRecord(file, old));
      continue;
    }
    const pendingTaskChange = old.control && path.basename(file) === "task-changes.json" && old.ours && old.bytes !== undefined
      ? parsePendingTaskChangeSnapshot(file, old.bytes)
      : null;
    if (pendingTaskChange) {
      const checked = checkAndRestorePendingTaskChange(file, old, pendingTaskChange, hostRunRoot(pinsFile), failures, repaired);
      if (checked.allowed) continue;
      touched.push(controlLabel(file, pinsFile));
      if (checked.restoreError) failures.add(file);
      continue;
    }
    if (now?.hash === old.hash) {
      if (now.mode !== old.mode || repaired.has(file)) restore(file, () => restoreFileMode(file, old.mode));
      continue;
    }
    const ownHead = old.ours && !old.history && !old.control && !old.decision && old.bytes !== undefined;
    if (!ownHead && (isForeignHead(old) || isForeignHead(now))) {
      touched.push(label(file));
      if (now) restore(file, () => quarantineRecord(file, isForeignHead(old) ? old : now));
      continue;
    }
    const unreadableOwnReceipt = old.ours && now?.hash === "unreadable";
    if (!(old.history || old.control || old.decision || ownHead || now?.ours || unreadableOwnReceipt)) continue;
    touched.push(old.control ? controlLabel(file, pinsFile) : path.relative(evidenceRoot, file));
    const voidable = old.control && VOIDABLE[path.basename(file)];
    if (voidable && failures.has(file)) continue; // Leave the marker open until any current voids can be preserved.
    restore(file, () => {
      const parent = path.dirname(file), stat = fs.lstatSync(parent, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw new Error(`invalid evidence directory: ${parent}`);
      if (old.ours && old.bytes !== undefined) {
        if (voidable) restoreVoidable(file, old.bytes);
        else {
          if (!stat && old.history && historyDirectories) {
            const firstCreated = fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
            if (firstCreated) {
              // Keep the new folders writable until all receipts have been restored.
              for (let directory = parent; ; directory = path.dirname(directory)) {
                const mode = directoryModes.get(directory);
                if (mode !== undefined) directoryModesToRestore.set(directory, mode);
                if (directory === firstCreated) break;
              }
            }
          }
          const entry = ownHead ? fs.lstatSync(file, { throwIfNoEntry: false }) : null;
          if (entry && !entry.isFile()) quarantineRecord(file, old);
          else remove(file);
          fs.writeFileSync(file, Buffer.from(old.bytes, "base64"), { flag: "wx" });
        }
        restoreFileMode(file, old.mode);
      } else if (old.control || old.decision) remove(file);
      else if (now?.ours) quarantineRecord(file, now);
    });
  }
  for (const [file, now] of after) {
    if (now.cache || now.attemptDirectory || before.has(file) || (!now.ours && !isForeignHead(now))) continue;
    // A control file created during the run is moved aside into the evidence quarantine.
    touched.push(now.control ? controlLabel(file, pinsFile) : path.relative(evidenceRoot, file));
    restore(file, () => {
      if (now.control && now.bytes === undefined) remove(file); else quarantineRecord(file, now);
    });
  }
  for (const file of repaired) {
    if (before.get(file)?.mode !== undefined) continue;
    if ((before.has(file) || after.has(file)) && !(before.get(file)?.ours || after.get(file)?.ours)) continue;
    touched.push(label(file));
  }
  try {
    if (!failures.size) afterRestore?.(restore);
  } finally {
    // Restore children first so restoring a parent cannot block access to them.
    for (const [directory, mode] of [...directoryModesToRestore].sort(([left], [right]) => right.length - left.length)) {
      try {
        if (!fs.lstatSync(directory).isDirectory()) throw new Error(`invalid evidence directory: ${directory}`);
        fs.chmodSync(directory, mode);
        if ((fs.lstatSync(directory).mode & 0o7777) !== mode) throw new Error(`directory mode not restored: ${directory}`);
      } catch { failures.add(directory); }
    }
  }
  for (const file of failures) touched.push(`${label(file)} (unavailable)`);
  return { touched: touched.length ? `evidence changed during host verification: ${[...new Set(touched)].join(", ")}` : null,
    incomplete: failures.size > 0 };
}
// MONO-482 review: the marker and its snapshot are written under the root's launch.lock, the lock every resume that
// writes a control file holds from its check to its write; such a resume refuses while any host run of the root is
// running or unrecovered, so a legitimate grant, retry or task change is never taken for a planted one.
// Both reservations and markers conflict on issue history and the mutable
// head shortcut. Unknown or older markers still own the entire root.
const collectionHead = id => /^preflight-collect:([a-f0-9]{40}):[1-9][0-9]*$/.exec(id)?.[1] ?? null;
function conflictsWith(pinsFile, head, otherPins, otherHead) {
  return !head || !otherHead || head === otherHead || !issueOf(pinsFile) ||
    !otherPins || !issueOf(otherPins) || issueOf(pinsFile) === issueOf(otherPins);
}
export class HostRunBusy extends Error { constructor(message) { super(message); this.code = "EHOSTRUN"; } }

// Share the host-run launch boundary with read-only workers. The child locks the inherited open file description;
// closing the parent's descriptor releases it even if a GitHub command fails. Keep launch.lock for host writes.
export function withHostRunLock(root, action, { exclusive = false } = {}) {
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    if (!tryDescriptorLock(fd, { exclusive, label: "on-demand Greptile" }))
      throw new HostRunBusy(exclusive
      ? "host verification launch waits for Ship's Greptile decision; request this head again after it ends"
      : "Greptile decision waits for host verification to settle");
    return action();
  } finally { fs.closeSync(fd); }
}

// Cache dispatch/<KEY>-aN/pins.json discovery and parsed metadata by directory and file stat
// so dispatchEvidenceRoots() and hostVerificationInRoot() do not re-read hundreds of historical
// pins.json files (or contend on launch.lock) on every call.
const dispatchPinsCache = new Map();
const MAX_DISPATCH_ROOT_CACHES = 32;
const workersJsonCache = new Map();

function fileStatKey(stat) {
  return stat ? `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : null;
}

function readCachedPinMeta(cache, pinsFile) {
  const stat = fs.lstatSync(pinsFile, { throwIfNoEntry: false, bigint: true });
  if (!stat?.isFile()) {
    cache.delete(pinsFile);
    return null;
  }
  const key = fileStatKey(stat);
  const cached = cache.get(pinsFile);
  if (cached && cached.key === key) return cached;
  const record = readRunRecord(pinsFile);
  const entry = {
    key,
    evidenceRoot: typeof record?.evidenceRoot === "string" && path.isAbsolute(record.evidenceRoot) ? record.evidenceRoot : null,
    hostVerification: record?.hostVerification === true,
    record,
  };
  cache.set(pinsFile, entry);
  return entry;
}

function cachedDispatchState(root) {
  const dispatch = path.join(root, "dispatch");
  let state = dispatchPinsCache.get(dispatch);
  if (!state) {
    state = { dirKey: null, pinPaths: [], existingPinPaths: [], files: new Map() };
    dispatchPinsCache.set(dispatch, state);
    while (dispatchPinsCache.size > MAX_DISPATCH_ROOT_CACHES) {
      dispatchPinsCache.delete(dispatchPinsCache.keys().next().value);
    }
  }
  const dirStat = fs.lstatSync(dispatch, { throwIfNoEntry: false, bigint: true });
  const dirKey = dirStat?.isDirectory() ? fileStatKey(dirStat) : null;
  if (dirKey !== state.dirKey) {
    state.dirKey = dirKey;
    state.pinPaths = dirKey
      ? directoryEntries(dispatch).map(name => path.join(dispatch, name, "pins.json")).filter(issueOf)
      : [];
    const present = new Set(state.pinPaths);
    for (const key of state.files.keys()) {
      if (!present.has(key)) state.files.delete(key);
    }
  }
  return state;
}

function dispatchPinPaths(root) {
  return cachedDispatchState(root).pinPaths;
}

export function dispatchEvidenceRoots(root) {
  const state = cachedDispatchState(root);
  const roots = new Set();
  for (const pinsFile of state.pinPaths) {
    const meta = readCachedPinMeta(state.files, pinsFile);
    if (meta?.evidenceRoot) roots.add(meta.evidenceRoot);
  }
  return roots;
}

function evidenceRoots(root) {
  const roots = dispatchEvidenceRoots(root);
  const releaseVerification = path.join(root, "landing", "release-verification");
  if (fs.existsSync(path.join(releaseVerification, "verification"))) roots.add(releaseVerification);
  return roots;
}

export class RoundWaiting extends Error {}
const collectionRunFile = pinsFile => path.join(hostRunRoot(pinsFile), "consumed", path.basename(path.dirname(pinsFile)), "collection-running.json");
function collectionGates(run) {
  return [run?.gate, ...(Array.isArray(run?.priorGates) ? run.priorGates : [])].filter(Boolean);
}
function collectionIsRunning(run) {
  try {
    return [run.owner, ...collectionGates(run)].some(identity => identity && !lockTreeDead(identity));
  } catch { return true; }
}
function runningCollection(root, conflicts) {
  const consumed = path.join(root, "consumed");
  return directoryEntries(consumed)
    .filter(name => /^[A-Z][A-Z0-9]*-\d+-a[1-9][0-9]*$/.test(name))
    .map(name => readRunRecord(path.join(consumed, name, "collection-running.json")))
    .find(run => run && conflicts(run) && collectionIsRunning(run));
}

// The collector reserves the attempt from its first history read through receipt reconciliation.
// A released gate can hold the reservation after its collector exits. The direct gate entry point
// reserves on its own, or joins the collector that registered its process before release.
export function beginCollection(pins, collectionId, hostVerification, { gate = false } = {}) {
  const pinsFile = pins.file, root = hostRunRoot(pinsFile), file = collectionRunFile(pinsFile);
  const procStart = processStart(process.pid);
  if (!procStart) throw new Error("collection process incarnation unavailable");
  const scopedHead = collectionHead(collectionId);
  return withLockSync(path.join(root, "launch.lock"), () => {
    const previous = readRunRecord(file);
    if (gate && collectionGates(previous).some(g => g.pid === process.pid && g.procStart === procStart) &&
        previous.collectionId === collectionId && sameRecord(previous.pins, pins)) return null;
    // MONO-659: after GateAlive (owner: null) or a crashed collector (owner dead), the same
    // attempt/collectionId can reclaim its own reservation to recover or stop the surviving gate,
    // keeping previous.gate, priorGates and hostVerification active so peers stay blocked until all settle.
    const ownerDead = record => {
      if (record?.owner === null) return true;
      try { return lockTreeDead(record?.owner); } catch { return false; }
    };
    const reclaimOwn = !gate && Boolean(previous) && samePath(previous.pins?.file, pinsFile) &&
      previous.collectionId === collectionId && sameRecord(previous.pins, pins) &&
      ownerDead(previous);
    const effectiveHost = Boolean(hostVerification || (reclaimOwn && previous.hostVerification));
    const run = {
      pins,
      collectionId,
      scopedHead,
      hostVerification: effectiveHost,
      owner: { pid: process.pid, procStart, processGroup: process.pid },
      gate: reclaimOwn ? (previous.gate ?? null) : null,
      ...(reclaimOwn && Array.isArray(previous.priorGates) && previous.priorGates.length
        ? { priorGates: previous.priorGates }
        : {}),
    };
    if (previous && collectionIsRunning(previous) && !reclaimOwn) {
      throw new RoundWaiting(`collection ${previous.collectionId} waiting for ${path.basename(path.dirname(previous.pins.file))} to finish`);
    }
    atomicJson(file, run);
    const gateDead = identity => { try { return lockTreeDead(identity); } catch { return false; } };
    return {
      registerGate(identity) {
        if (run.gate && canonical(run.gate) !== canonical(identity) && !gateDead(run.gate)) {
          const prior = Array.isArray(run.priorGates) ? run.priorGates : [];
          if (!prior.some(existing => canonical(existing) === canonical(run.gate))) {
            run.priorGates = [...prior, run.gate];
          }
        }
        run.gate = identity;
        atomicJson(file, run);
      },
      end(keepGate) {
        const live = [];
        for (const identity of collectionGates(run)) {
          if ((keepGate && identity === run.gate) || !gateDead(identity)) {
            if (!live.some(existing => canonical(existing) === canonical(identity))) live.push(identity);
          }
        }
        if (live.length) {
          const { priorGates: _dropped, ...baseRun } = run;
          atomicJson(file, {
            ...baseRun,
            owner: null,
            gate: live[0],
            ...(live.length > 1 ? { priorGates: live.slice(1) } : {}),
          });
        } else {
          fs.rmSync(file, { force: true });
        }
      },
    };
  });
}

export const needsGreptileDecision = pins => greptileModeAtBase(pins.shipBotMode,
  () => readBaseConfig(pins.worktree, pins.base, ".greptile/config.json")) === "on-demand";

export function needsGreptileCalls(pins) {
  if (!pins) return false;
  const mode = greptileModeAtBase(pins.shipBotMode, () => readBaseConfig(pins.worktree, pins.base, ".greptile/config.json"));
  if (mode === "on-demand" || mode === "own") return true;
  if (mode === "none") return false;
  if (Array.isArray(pins.shipBotChecks)) return pins.shipBotChecks.includes("Greptile Review");
  if (!pins.base || !pins.worktree) return true;
  return shipBotChecks(baseModelConfig(pins.worktree, pins.base)).includes("Greptile Review");
}

function hostRunNeedsShipLock(root) {
  try {
    const state = cachedDispatchState(root);
    return state.pinPaths.some(file => {
      const meta = readCachedPinMeta(state.files, file);
      if (!meta?.record) return false;
      if (meta.needsGreptile === undefined) meta.needsGreptile = needsGreptileCalls(meta.record);
      return meta.needsGreptile;
    });
  } catch { return true; }
}

export function openHostRun(evidenceRoot, collectionId, pinsFile, options) {
  const marker = hostRunMarker(evidenceRoot, collectionId), root = hostRunRoot(pinsFile);
  const openMarker = () => {
    settleRetiredHostRunsSync(root);
    const scopedHead = options?.sandboxed ? collectionHead(collectionId) : null;
    const open = hostRunsInProgress(root).filter(file => {
      const state = readRunRecord(file);
      return conflictsWith(pinsFile, scopedHead, state?.pinsFile, state?.scopedHead);
    });
    if (open.length) throw new HostRunBusy(`host verification ${path.basename(open[0], ".running")} is running or unrecovered in this orchestrator root; ` +
      "nothing ran and no round is spent, request this head again after it ends");
    const collecting = runningCollection(root, run => !samePath(run.pins.file, pinsFile) &&
      conflictsWith(pinsFile, scopedHead, run.pins.file, run.scopedHead));
    if (collecting) throw new HostRunBusy(`collection ${collecting.collectionId} is running for another attempt; ` +
      "nothing ran and no round is spent, request this head again after it ends");
    const snapshotRoot = resolvedLocation(evidenceRoot);
    const coveredRoots = scopedHead ? [snapshotRoot] : new Set([snapshotRoot, ...Array.from(evidenceRoots(root), resolvedLocation)]);
    const historyDirectories = Array.from(coveredRoots, directory => path.join(directory, "history"));
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    const startedAt = new Date().toISOString();
    // Record modes alongside file snapshots so settlement can distinguish an existing read-only directory from lost access.
    const directories = new Map();
    const reader = evidenceReader({
      classifyUnreadableHeads: true,
      onDirectory(file, stat) {
        if (stat.uid === process.getuid?.()) directories.set(file, { hash: "directory", mode: stat.mode & 0o7777 });
      },
    });
    reader.stat(path.join(snapshotRoot, "verification"));
    const headDirectories = [...coveredRoots];
    const snapshot = evidenceSnapshot(snapshotRoot, pinsFile, historyDirectories, reader, headDirectories, scopedHead);
    for (const [file] of snapshot) directories.delete(file);
    const state = { collectionId, pinsFile, scopedHead, group: null, startedAt, historyDirectories, headDirectories,
      snapshot: snapshot.concat([...directories]) };
    atomicJson(marker, state);
    options?.onOpen?.(state);
    return marker;
  };
  // Pre-warm dispatch pin cache outside launch.lock so no cold historical pin scan happens under lock.
  try { dispatchEvidenceRoots(root); } catch {}
  // The launch lock keeps an undispatched reader from starting before an unguarded marker becomes visible.
  return withLockSync(path.join(root, "launch.lock"), () => hostRunNeedsShipLock(root)
    ? withHostRunLock(root, openMarker, { exclusive: true }) : openMarker(), options);
}
function retiredHostRun(root, registry, pinsFile) {
  const named = typeof pinsFile === "string" && /^([A-Z][A-Z0-9]*-\d+)-a([1-9][0-9]*)$/u.exec(path.basename(path.dirname(pinsFile)));
  return named && hostRunRoot(currentName(pinsFile)) === currentName(root) && registry[named[1]]?.attempt !== Number(named[2]);
}
// A marker is recovered by its attempt's collector (recoverHostRun once its gate is dead). An attempt no longer in the
// registry has no collector left: the next opening settles its marker here, under launch.lock. Only a marker that names
// its pins file and whose run never registered a group, or whose group has ended, is settled; anything else stays busy.
export function settleRetiredHostRunsSync(root) {
  let registry = {};
  try { registry = readJson(path.join(root, "workers.json")); } catch { return; }
  for (const marker of hostRunsInProgress(root)) {
    let state; try { state = readJson(marker); } catch { continue; }
    if (!retiredHostRun(root, registry, state.pinsFile)) continue;
    if (state.group !== null) {
      let disposition = "unconfirmed";
      try {
        disposition = hostGroupState(processTable({ commands: false }), state.group, { procStart: state.procStart ?? null, procStartEpoch: state.procStartEpoch ?? null });
      } catch { continue; }
      if (disposition !== "stopped") continue;
    }
    const evidenceRoot = path.dirname(path.dirname(marker));
    const checkout = hostRunCheckout(evidenceRoot, state.collectionId);
    const settled = reconcileEvidence(state.snapshot ?? [], evidenceRoot, state.pinsFile, state,
      restore => restore(checkout, () => removeHostCheckout(evidenceRoot, state.collectionId)));
    if (!settled.incomplete) fs.rmSync(marker, { force: true });
  }
}
// The host-run markers of every attempt of the root (each attempt's pinned evidence root).
export function hostRunsInProgress(root) {
  const markers = [];
  try {
    for (const evidenceRoot of evidenceRoots(root)) {
      const directory = path.join(evidenceRoot, "verification");
      for (const name of directoryEntries(directory).filter(name => name.endsWith(".running")).sort()) markers.push(path.join(directory, name));
    }
  } catch (error) {
    throw new HostRunBusy(`host verification markers unavailable; wait for evidence access to be restored: ${error.message}`);
  }
  return markers;
}
const sameStart = (a, b) => typeof a === "string" && typeof b === "string" && a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
const sameLeader = (leader, procStart, procStartEpoch) => Number.isFinite(procStartEpoch) && Number.isFinite(leader.procStartEpoch)
  ? leader.procStartEpoch === procStartEpoch : sameStart(leader.procStart, procStart);

// Classifies a recorded process group against live process rows without sending a signal:
// - "stopped": no live member, a live process reusing `group` as its PID (another start identity or after our
//   leader exited), or every leaderless member is proven foreign by start epoch (predates our leader or
//   postdates a confirmed empty-group observation `stoppedEpoch`).
// - "live": our confirmed leader is alive in `group`, or at least one leaderless member has a finite in-window
//   start epoch after a witnessed exit or earlier leader confirmation in this stop loop (including grandchildren
//   spawned by surviving descendants after the leader exited).
// - "unconfirmed": live members remain without a verified leader identity or confirmed in-window start epoch.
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

// Kills a verified group until telemetry shows no live member of ours; never signals a reused, proven-foreign,
// or unconfirmed group. Returns null on stop/reuse, or an error string otherwise.
export async function stopHostGroup(group, procStart = null, {
  procStartEpoch = null,
  leaderExited = false,
  leaderConfirmed: initialConfirmed = false,
  stoppedEpoch = null,
  readProcessTable = processTable,
  ...rest
} = {}) {
  const effectiveReadTable = readProcessTable === processTable
    ? () => processTable({ commands: false })
    : readProcessTable;
  return stopHostGroupImpl(group, procStart, {
    procStartEpoch,
    leaderExited,
    leaderConfirmed: initialConfirmed,
    stoppedEpoch,
    readProcessTable: effectiveReadTable,
    ...rest,
  });
}
async function stopHostGroupImpl(group, procStart = null, {
  procStartEpoch = null,
  leaderExited = false,
  leaderConfirmed: initialConfirmed = false,
  stoppedEpoch = null,
  readProcessTable = () => processTable({ commands: false }),
  signal = (target, sig) => process.kill(target, sig),
  waitMs = 100,
} = {}) {
  let leaderConfirmed = initialConfirmed;
  let unconfirmedRetries = 0;
  for (let attempt = 0; attempt < 40; attempt++) {
    let rows;
    try { rows = readProcessTable === processTable ? processTable({ commands: false }) : readProcessTable(); }
    catch (error) { return `verification descendants unverified: ${error.message}`; }
    const disposition = hostGroupState(rows, group, { procStart, procStartEpoch, leaderExited, leaderConfirmed, stoppedEpoch });
    if (disposition === "stopped") return null;
    if (disposition !== "live") {
      // A member that died between the two `ps` calls in processTable() temporarily lacks procStartEpoch; re-poll without signalling.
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

// Cleans up detached child processes spawned inside a private host-verification temp directory
// (e.g. hanging test stubs that created their own process group). Matches ONLY by the process's kernel
// temp-directory environment (TMPDIR/TMP/TEMP/CLAUDE_CODE_TMPDIR inside tempRoot), never by argv, so an
// independent user process inspecting files under tempRoot (e.g. `tail -f`) is never signalled. Never touches
// ownPid, its ancestors, their process groups, other users' processes, or processes started before the run.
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
// Collector recovery after a gate that died during its host run: stop the group (or refuse while it may live),
// remove the head checkout, settle the evidence against the stored snapshot, quarantine anything left for this
// collection, drop the marker.
export async function recoverHostRun(evidenceRoot, collectionId, pinsFile, { afterStop, binding, markerState } = {}) {
  const state = markerState ?? readRunRecord(hostRunMarker(evidenceRoot, collectionId));
  if (!state || state.collectionId !== collectionId || !samePath(state.pinsFile ?? pinsFile, pinsFile)) return null;
  // The gate snapshots the resolved evidence root: a request path through a symlink must compare the same files.
  evidenceRoot = fs.realpathSync(evidenceRoot);
  const marker = hostRunMarker(evidenceRoot, collectionId);
  // A marker without a group was written before the run was released: nothing ran.
  if (state.group !== null) {
    // The gate registers a group only with its start identity; without one no group is ever signalled.
    const failure = Number.isInteger(state.group) && state.group > 0 && state.procStart
      ? await stopHostGroup(state.group, state.procStart, { procStartEpoch: state.procStartEpoch ?? null })
      : "verification group without a start identity";
    if (failure) throw new Error(`host verification group of ${collectionId} not confirmed stopped: ${failure}`);
  }
  afterStop?.();
  // Cold recovery rechecks the marker under launch.lock so it cannot reapply a snapshot
  // after another process has already restored it.
  const settle = () => {
    const snapshot = state.snapshot ?? [];
    const foreignHeads = new Set(snapshot.filter(([, record]) => isForeignHead(record)).map(([file]) => currentName(file)));
    const { touched, incomplete } = reconcileEvidence(snapshot, evidenceRoot, pinsFile, state, () => {
      removeHostCheckout(evidenceRoot, collectionId);
      for (const directory of [evidenceRoot, path.join(evidenceRoot, "history")])
        for (const name of directoryEntries(directory).filter(name => name.endsWith(".json"))) {
          const file = path.join(directory, name);
          let receipt;
          try { if (fs.lstatSync(file).isFile()) receipt = readJson(file).receipt; }
          catch (error) {
            if (error.code === "ENOENT" || error instanceof SyntaxError ||
                (foreignHeads.has(file) && ["EACCES", "EPERM"].includes(error.code))) continue;
            throw error;
          }
          if (binding ? receiptMatchesCollection(receipt, collectionId, binding) :
            receipt?.collectionId === collectionId && samePath(receipt.pins?.file, pinsFile)) quarantineEvidence(evidenceRoot, file);
        }
    });
    if (incomplete) {
      if (markerState) atomicJson(marker, state);
      throw new Error(touched);
    }
    fs.rmSync(marker, { force: true });
    return touched ?? "host run interrupted";
  };
  const root = hostRunRoot(pinsFile);
  // The owning collector has waited for this gate to die and still holds its collection
  // reservation. A checkpoint received directly from that gate survives marker changes.
  if (markerState) return withLockSync(path.join(root, "launch.lock"), settle);
  return settleUnderLock(root, marker, current => canonical(current) === canonical(state) ? settle() : null);
}
const hostRunRoot = pinsFile => path.dirname(path.dirname(path.dirname(pinsFile)));
// Cold recovery rechecks that it still owns the marker after stopping the group.
function settleUnderLock(root, marker, action) {
  return withLockSync(path.join(root, "launch.lock"), () => {
    const current = readRunRecord(marker);
    return current ? action(current) : null;
  });
}
// The live gate has the original snapshot. The disk marker is only an integrity check;
// a changed or missing marker cannot authorize skipping settlement or replace the snapshot.
export function settleHostRun(evidenceRoot, collectionId, pinsFile, { keepMarker = false, reread, markerState } = {}) {
  const root = hostRunRoot(pinsFile), marker = hostRunMarker(evidenceRoot, collectionId);
  const unavailable = message => ({ touched: `evidence changed during host verification: marker unavailable: ${message}` });
  if (reread && !markerState) return { ...unavailable("missing live snapshot"), pending: true };
  return withLockSync(path.join(root, "launch.lock"), () => {
    let current, markerError, inaccessible = false;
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
    if (!state) return inaccessible ? unavailable(markerError) : { gone: true };
    if (state.collectionId !== collectionId || !samePath(state.pinsFile, pinsFile)) return null;
    const checkout = hostRunCheckout(evidenceRoot, collectionId);
    const retain = keepMarker || inaccessible;
    const { touched, incomplete } = reconcileEvidence(state.snapshot ?? [], evidenceRoot, pinsFile, state,
      restore => { if (!keepMarker) restore(checkout, () => removeHostCheckout(evidenceRoot, collectionId)); });
    const read = incomplete || markerError ? undefined : reread?.();
    let pending = retain || incomplete;
    try {
      if (!pending) fs.rmSync(marker, { force: true });
      else if (markerError) atomicJson(marker, state);
    } catch (error) {
      pending = true;
      markerError = [markerError, error.message].filter(Boolean).join("; ");
    }
    if (markerError) return { ...(touched ? { touched: `${touched}; marker unavailable: ${markerError}` } : unavailable(markerError)), pending };
    return { touched, read, pending };
  }) ?? { gone: true };
}

// MONO-481 pinned screenCheck: before the attempt's first spent review round the host compares the screens of
// exactly the requested committed head with the approved mockups (mono:qa given-version) and writes the result
// into the attempt's host-owned ledger, consumed/KEY-aN/screen-check/<head>.json: outside every worker grant and
// outside the evidence root a host verification run is judged on. Only the host writes it (`qa.mjs screen-check`).
export const SCREEN_OUTCOMES = ["passed", "mismatches"];
// The ledger directory resolved under the real orchestrator root; a symlink anywhere below it is refused.
function attemptLedgerDir(pinsFile, ledger, create = false, label = ledger) {
  const attemptDir = path.basename(path.dirname(pinsFile));
  if (!/^[A-Z][A-Z0-9]*-\d+-a[1-9][0-9]*$/.test(attemptDir) || path.basename(path.dirname(path.dirname(pinsFile))) !== "dispatch")
    throw new Error(`${label}: pins must be the registered <root>/dispatch/KEY-aN/pins.json`);
  let dir = fs.realpathSync(path.dirname(path.dirname(path.dirname(pinsFile))));
  for (const part of ["consumed", attemptDir, ledger]) {
    dir = path.join(dir, part);
    let stat = null; try { stat = fs.lstatSync(dir); } catch {}
    if (!stat) {
      if (!create) return null;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      stat = fs.lstatSync(dir);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${label}: symlink or non-directory in the result path: ${dir}`);
  }
  return dir;
}
const screenCheckDir = (pinsFile, create) => attemptLedgerDir(pinsFile, "screen-check", create, "screen check");
export const screenCheckFile = (pinsFile, head, create = false) => { const dir = screenCheckDir(pinsFile, create); return dir && path.join(dir, `${head}.json`); };
// The approved mockup lives in the attempt's dispatch snapshot (design.json and design/*.png beside the pins), not in
// the commit: its digest binds a result to the images it was checked against.
export function screenDesignDigest(pinsFile) {
  const snapshot = path.join(path.dirname(pinsFile), "snapshot"), hash = crypto.createHash("sha256");
  const manifest = path.join(snapshot, "design.json"), images = path.join(snapshot, "design");
  hash.update(fs.existsSync(manifest) ? fs.readFileSync(manifest) : "no design.json").update("\0");
  for (const name of fs.existsSync(images) ? fs.readdirSync(images).sort() : [])
    hash.update(name).update("\0").update(fs.readFileSync(path.join(images, name))).update("\0");
  return hash.digest("hex");
}
const attemptNumber = pinsFile => Number(/-a([1-9][0-9]*)$/.exec(path.basename(path.dirname(pinsFile)))?.[1] ?? NaN);
// The result is bound to the attempt (its launch pins file and digest, attempt number) and to the approved design
// digest: it counts for that attempt and those images only.
function pinsBinding(head, pins) {
  if (!/^[a-f0-9]{40}$/.test(head ?? "")) throw new Error("screen check: head must be a full commit SHA");
  if (!path.isAbsolute(pins?.file ?? "") || !/^[a-f0-9]{64}$/.test(pins?.digest ?? "")) throw new Error("screen check: launch pins binding {file, digest} required");
}
const oneLine = report => { if (typeof report !== "string" || !report.trim() || /[\r\n]/.test(report)) throw new Error("screen check: report must name the check report on one line"); };
function noSymlink(file) {
  try { if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`screen check: symlink in the result path: ${file}`); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}
export function writeScreenCheck(head, outcome, report, pins) {
  pinsBinding(head, pins);
  if (!SCREEN_OUTCOMES.includes(outcome)) throw new Error(`screen check: outcome must be ${SCREEN_OUTCOMES.join(" or ")}`);
  oneLine(report);
  // MONO-521 (U5): an attempt whose host saved a list of screen items for any head is checked by --findings only.
  if (attemptItemized(pins.file)) throw new Error("screen check: this attempt has a saved list of screen items; record the check with --findings");
  if (approvedScreenDesign(pins)) throw new Error("screen check: approved design requires --findings with a screen comparison");
  const file = screenCheckFile(pins.file, head, true);
  noSymlink(file);
  atomicJson(file, { head, outcome, report, pins: { file: pins.file, digest: pins.digest }, attempt: attemptNumber(pins.file),
    design: screenDesignDigest(pins.file), recordedAt: new Date().toISOString() });
  return file;
}

// MONO-521 (U1, U2, U5): the screen check by items, for attempts whose expectations carry `kind`. Before the first
// check of a head the host saves the list (the task's artboards x drawn modes x items, plus look fixes the task names
// outright as `task` items) beside the result, bound to the head, the attempt and the mockup digest. Each check gives
// every item one outcome:
//   passed; holds (an action, value, state, named fix or approved look differs); blocked (the screen sits behind a broken
//   transition, holds at once); remark (a legacy look differs, goes to qa/<KEY>/remarks.json); transient (the
//   stand failed: unfinished); stand-gap (a look or state the recipe cannot reach: does not hold).
// Any holds or blocked: mismatches. Otherwise any unfinished item (transient, or no outcome at all, a whole drawn
// mode included): continue, and the round keeps waiting. Only a list with every item finished is passed.
export const SCREEN_ITEM_OUTCOMES = ["passed", "holds", "blocked", "remark", "transient", "stand-gap"];
const FINAL = ["passed", "holds", "blocked", "remark", "stand-gap"];
const CARRIED = ["passed", "remark", "stand-gap"];
const SCREEN_KINDS = ["look", "action", "value", "state"];
const itemsFile = (pinsFile, head, create = false) => { const dir = screenCheckDir(pinsFile, create); return dir && path.join(dir, `${head}.items.json`); };
const nonEmpty = value => typeof value === "string" && value.trim().length > 0;
const itemIdentity = item => digest({ id: item.id, source: item.source, kind: item.kind ?? null, artboard: item.artboard, mode: item.mode, expectation: item.expectation,
  ...(item.image !== undefined ? { image: item.image } : {}) });
const screenItemsDigest = (items, files) => digest(files === undefined ? items : { items, files });
function readRegular(file) {
  const stat = file ? fs.lstatSync(file, { throwIfNoEntry: false }) : null;
  return stat?.isFile() && !stat.isSymbolicLink() ? readJson(file) : null;
}
const readScreenCheckFile = (head, pinsFile) => { try { return readRegular(screenCheckFile(pinsFile, head)); } catch { return null; } };
// Once any head of the attempt has a saved list, every head of it is checked by items (an unreadable entry counts too).
function attemptItemized(pinsFile) {
  const dir = screenCheckDir(pinsFile);
  // A list set aside after a mockup refresh still marks the attempt as checked by items.
  return !!dir && fs.readdirSync(dir).some(name => /^(?:stale-[0-9TZ-]+-)?[a-f0-9]{40}\.items\.json$/.test(name));
}
// The outcome follows from the item results against the list; a stored outcome that does not is no result.
function screenVerdict(list, results, comparison) {
  const byId = new Map(results.map(result => [result.id, result]));
  const unfinished = list.items.filter(item => !FINAL.includes(byId.get(item.id)?.outcome)).map(item => item.id);
  const holding = list.items.filter(item => {
    const result = byId.get(item.id);
    if (result?.outcome !== "holds") return result?.outcome === "blocked";
    // An accepted comparison can resolve the item on this head without changing its recorded observation.
    return item.kind !== "look" || !comparison?.accepted.some(row =>
      (item.image ?? (list.files.length === 1 ? list.files[0] : undefined)) === row.image
      && row.sources.some(source => source.description === result.actual));
  }).map(item => item.id);
  const blocked = holding.length > 0 || comparison?.holding.length > 0;
  return { outcome: blocked ? "mismatches" : unfinished.length || comparison === null ? "continue" : "passed", unfinished, holding };
}

function approvedScreenDesign(pins) {
  const manifest = path.join(path.dirname(pins.file), "snapshot", "design.json");
  const saved = readRegular(manifest);
  return saved?.recordId ? readScreenDesign(manifest, issueOf(pins.file)) : null;
}
const screenRoot = pins => path.dirname(path.dirname(path.dirname(pins.file)));
function assessScreens(pins, design, input, head, list, results, accepted) {
  const root = screenRoot(pins), issue = issueOf(pins.file);
  const files = selectedScreenFiles(design, list.files, { explicit: true });
  const gaps = new Set(results.filter(row => row.outcome === "stand-gap" && row.carriedFrom === undefined && nonEmpty(row.reason)
    && row.evidence?.length > 0 && row.evidence.every(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile())).map(row => row.id));
  return compareScreens(design, input, { head, files, standGaps: list.items.filter(row => ["look", "state"].includes(row.kind) && gaps.has(row.id)),
    accepted, evidenceRoot: path.join(root, "qa", issue, head) });
}

function validScreenItems(items) {
  if (!Array.isArray(items) || !items.length) throw new Error("screen check: the list needs items");
  const ids = new Set();
  for (const item of items) {
    if (!item || typeof item !== "object" || !nonEmpty(item.id) || ids.has(item.id)) throw new Error("screen check: each item needs a unique id");
    ids.add(item.id);
    if (!nonEmpty(item.artboard) || !nonEmpty(item.mode) || !nonEmpty(item.expectation)) throw new Error(`screen check: item ${item.id} needs artboard, mode and expectation`);
    // A mockup item carries its kind; a look fix named in «Готово, когда» is a task item without kind and holds.
    if (item.source === "design") { if (!SCREEN_KINDS.includes(item.kind)) throw new Error(`screen check: design item ${item.id} needs kind look, action, value or state`); }
    else if (item.source !== "task" || item.kind !== undefined) throw new Error(`screen check: item ${item.id} must be a design item with kind or a task item without kind`);
  }
  return items.map(({ id, source, kind, artboard, mode, expectation, image }) => ({
    id, source, ...(kind ? { kind } : {}), artboard, mode, expectation, ...(image !== undefined ? { image } : {}),
  }));
}

// Saved before the first check of the head; once the head has a result its list is fixed. The list of a later head
// names the head it follows (the latest saved list of the attempt) and keeps, with the same identity, every item left
// held, blocked or unfinished there (all of them when that head was never checked) and every drawn mode of its list:
// a shorter or rewritten list cannot drop what still holds. `recheck` names the items the fix touched: they never
// carry over and need an outcome on this head.
export function writeScreenItems(head, items, pins, { recheck = [], files } = {}) {
  pinsBinding(head, pins);
  const list = validScreenItems(items);
  const design = approvedScreenDesign(pins);
  if (design) {
    files = selectedScreenFiles(design, files, { explicit: true });
    if (list.some(item => item.image !== undefined && !files.includes(item.image)))
      throw new Error("screen check: item image must name a selected PNG");
  } else if (files !== undefined) throw new Error("screen check: selected files need an approved design");
  // MONO-529 (finding 9): a result that no longer counts for this attempt and mockup (the approved snapshot was
  // refreshed on the same head, or the pins changed) leaves the head without a usable list: it is set aside under a
  // name no reader matches, the list is saved anew and the check runs again. A result that still counts fixes the list.
  const stale = readScreenCheckFile(head, pins.file);
  if (stale && readScreenCheck(head, pins)) throw new Error("screen check: this head already has a result; its list is fixed");
  const ids = new Map(list.map(item => [item.id, item]));
  if (!Array.isArray(recheck) || !recheck.every(id => ids.has(id))) throw new Error("screen check: recheck must name items of the list");
  const prior = latestList(head, pins);
  if (prior) {
    if (files && prior.list.files?.some(file => !files.includes(file)))
      throw new Error("screen check: the list drops selected PNGs from the previous head");
    const pairs = new Set(list.map(item => `${item.artboard} ${item.mode}`)), before = new Map(prior.list.items.map(item => [item.id, item]));
    const open = prior.result ? [...prior.result.holding, ...prior.result.unfinished] : prior.list.items.map(item => item.id);
    const dropped = open.filter(id => !ids.has(id) || itemIdentity(ids.get(id)) !== itemIdentity(before.get(id)));
    if (dropped.length) throw new Error(`screen check: the list drops or rewrites items left open on head ${prior.list.head}: ${dropped.join(", ")}`);
    const modes = [...new Set(prior.list.items.map(item => `${item.artboard} ${item.mode}`))].filter(pair => !pairs.has(pair));
    if (modes.length) throw new Error(`screen check: the list drops drawn modes of head ${prior.list.head}: ${modes.join(", ")}`);
  }
  // The new list keeps every item the attempt's latest result left held, blocked or unfinished, read raw (any head,
  // a result set aside after a mockup refresh included, whatever mockup it was checked against): a refreshed mockup may
  // reword them, never drop them, on this head, on a second save before any finding, or on the next head.
  const latest = latestRawResult(pins);
  if (latest && latest.open.length) {
    const dropped = latest.open.filter(id => !ids.has(id));
    if (dropped.length) throw new Error(`screen check: the list drops items left open on head ${latest.head} (checked before): ${dropped.join(", ")}`);
    // Only the wording may change: an open item keeps its source, kind, artboard and mode, so a held action can never
    // come back as a look that only gives a remark.
    const marks = item => JSON.stringify([item?.source ?? null, item?.kind ?? null, item?.artboard ?? null, item?.mode ?? null]);
    const changed = latest.open.filter(id => latest.items.has(id) && marks(latest.items.get(id)) !== marks(ids.get(id)));
    if (changed.length) throw new Error(`screen check: the list changes the source, kind, artboard or mode of items left open on head ${latest.head}: ${changed.join(", ")}`);
  }
  // Every check passed: only now the stale pair is set aside.
  if (stale) setAsideStale(pins.file, head);
  const file = itemsFile(pins.file, head, true);
  noSymlink(file);
  atomicJson(file, { head, attempt: attemptNumber(pins.file), pins: { file: pins.file, digest: pins.digest }, design: screenDesignDigest(pins.file),
    items: list, ...(files ? { files } : {}), digest: screenItemsDigest(list, files),
    recheck: [...new Set(recheck)], previousHead: prior?.list.head ?? null, savedAt: new Date().toISOString() });
  return file;
}
// The latest result of this attempt by recordedAt among `<head>.json` and set-aside `stale-*-<head>.json` files, with its
// open items (held, blocked, unfinished; every item of its list when the result does not say).
function latestRawResult(pins) {
  const dir = screenCheckDir(pins.file);
  if (!dir) return null;
  const rows = fs.readdirSync(dir).map(name => /^(?:stale-[0-9TZ-]+-)?([a-f0-9]{40})\.json$/.exec(name) && name).filter(Boolean).map(name => {
    let result = null; try { result = readRegular(path.join(dir, name)); } catch {}
    return result && samePath(result.pins?.file, pins.file) && result.attempt === attemptNumber(pins.file) && Array.isArray(result.results) ? { name, result } : null;
  }).filter(Boolean).sort((a, b) => Date.parse(b.result.recordedAt) - Date.parse(a.result.recordedAt));
  if (!rows.length) return null;
  const { name, result } = rows[0];
  let listed = []; try { const list = readRegular(path.join(dir, name.replace(/\.json$/, ".items.json"))); if (Array.isArray(list?.items)) listed = list.items; } catch {}
  // The marks of every item as that result knew it: its saved list, then the results themselves.
  const items = new Map([...listed, ...result.results].filter(item => item && typeof item.id === "string").map(item => [item.id, item]));
  const open = Array.isArray(result.holding) && Array.isArray(result.unfinished) ? [...result.holding, ...result.unfinished] : listed.map(item => item?.id);
  return { head: result.head, open, items };
}
// The stale result is renamed first, then the list: a crash in between leaves a list without a result, which a new
// screen-items replaces as before (nothing with a result is ever overwritten in place).
function setAsideStale(pinsFile, head) {
  const dir = screenCheckDir(pinsFile), stamp = new Date().toISOString().replace(/[:.]/g, "-");
  for (const name of [`${head}.json`, `${head}.items.json`]) {
    const file = path.join(dir, name), stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`screen check: symlink or non-file in the result path: ${file}`);
    fs.renameSync(file, path.join(dir, `stale-${stamp}-${name}`));
  }
}
// The saved list of this head for this attempt and mockup; anything else counts as no list.
export function readScreenItems(head, binding) {
  try {
    const list = readRegular(itemsFile(binding.file, head));
    return list?.head === head && samePath(list.pins?.file, binding.file) && list.pins?.digest === binding.digest && list.attempt === attemptNumber(binding.file)
      && list.design === screenDesignDigest(binding.file) && Array.isArray(list.items) && list.digest === screenItemsDigest(list.items, list.files) ? list : null;
  } catch { return null; }
}

function validFindings(findings, byId, design) {
  const entries = Array.isArray(findings) ? findings : findings?.items;
  if (!Array.isArray(entries)) throw new Error("screen check: findings need an items list");
  const seen = new Set();
  for (const entry of entries) {
    const item = byId.get(entry?.id);
    if (!item) throw new Error(`screen check: finding ${entry?.id} is not on the saved list`);
    if (seen.has(entry.id)) throw new Error(`screen check: finding ${entry.id} is given twice`);
    seen.add(entry.id);
    if (!SCREEN_ITEM_OUTCOMES.includes(entry.outcome)) throw new Error(`screen check: finding ${entry.id} needs outcome ${SCREEN_ITEM_OUTCOMES.join(", ")}`);
    if (entry.outcome === "remark" && item.kind !== "look") throw new Error(`screen check: ${entry.id} is not a look item; a difference there holds`);
    if (design && entry.outcome === "remark")
      throw new Error("screen check: put look findings in the screen comparison with visible or a named noise kind");
    if (!design && entry.outcome === "holds" && item.kind === "look") throw new Error(`screen check: look item ${entry.id} never holds; it is a remark`);
    if (entry.outcome === "stand-gap" && !["look", "state"].includes(item.kind)) throw new Error(`screen check: stand-gap only on a look or state item (${entry.id})`);
    const evidence = entry.evidence ?? [];
    if (!Array.isArray(evidence) || !evidence.every(file => nonEmpty(file) && path.isAbsolute(file) && fs.statSync(file, { throwIfNoEntry: false })?.isFile()))
      throw new Error(`screen check: finding ${entry.id} evidence must be existing absolute files`);
    if (["passed", "holds", "remark", "stand-gap"].includes(entry.outcome) && !evidence.length) throw new Error(`screen check: ${entry.outcome} ${entry.id} needs evidence`);
    if (["holds", "remark"].includes(entry.outcome) && !nonEmpty(entry.actual)) throw new Error(`screen check: ${entry.outcome} ${entry.id} needs what was seen (actual)`);
    if (["blocked", "transient", "stand-gap"].includes(entry.outcome) && !nonEmpty(entry.reason)) throw new Error(`screen check: ${entry.outcome} ${entry.id} needs a reason`);
  }
  return entries;
}

// A valid result by items of another head of this attempt, with its list (readScreenCheck's checks).
function itemResult(head, pins) {
  const result = readScreenCheck(head, pins), list = result && readScreenItems(head, pins);
  return result && list && Array.isArray(result.results) ? { result, list } : null;
}
// The latest saved list of another head of the attempt, with its result when that head was checked; read when a
// later head's list is saved. Carry-over follows that link only.
function latestList(head, pins) {
  const dir = screenCheckDir(pins.file);
  if (!dir) return null;
  const latest = fs.readdirSync(dir).map(name => /^([a-f0-9]{40})\.items\.json$/.exec(name)?.[1]).filter(other => other && other !== head)
    .map(other => readScreenItems(other, pins)).filter(Boolean).sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt))[0];
  return latest ? { list: latest, result: itemResult(latest.head, pins)?.result ?? null } : null;
}

// Records one check of the head by items. The same head merges: items with a result keep it, only items without one
// (transient or not given) may be checked. The next head of the attempt carries passed, remark and stand-gap items of
// the same identity unless checked again; held, blocked and unfinished ones need an outcome there. Remarks go to
// qa/<KEY>/remarks.json with their evidence beside the build.
export function writeScreenFindings(head, findings, report, pins, { now = new Date().toISOString() } = {}) {
  pinsBinding(head, pins);
  oneLine(report);
  const design = approvedScreenDesign(pins);
  if (design) return withTaskMutexes(screenRoot(pins), screenRemarkIssues(design), () => writeFindings(head, findings, report, pins, now, design));
  return writeFindings(head, findings, report, pins, now, null);
}

function writeFindings(head, findings, report, pins, now, design) {
  const list = readScreenItems(head, pins);
  if (!list) throw new Error("screen check: no saved list of screen items for this head, attempt and mockup; save it with screen-items, or use --outcome");
  const byId = new Map(list.items.map(item => [item.id, item]));
  const entries = validFindings(findings, byId, design);
  const file = screenCheckFile(pins.file, head, true);
  noSymlink(file);
  const same = readScreenCheckFile(head, pins.file);
  if (same && (!Array.isArray(same.results) || same.items !== list.digest)) throw new Error("screen check: this head already has a result of another list");
  const results = new Map((same?.results ?? []).map(result => [result.id, result]));
  for (const entry of entries) if (FINAL.includes(results.get(entry.id)?.outcome))
    throw new Error(`screen check: ${entry.id} already has a result on this head; a check of the same head covers only items without one`);
  // A previous head that was never checked (or whose result is gone) carries nothing: every item needs an outcome.
  const prior = !same && list.previousHead ? itemResult(list.previousHead, pins)?.result : null;
  for (const old of prior?.results ?? []) {
    const item = byId.get(old.id);
    if (item && !(list.recheck ?? []).includes(old.id) && CARRIED.includes(old.outcome) && (!design || old.outcome !== "stand-gap") && old.identity === itemIdentity(item))
      results.set(old.id, { ...old, carriedFrom: old.carriedFrom ?? prior.head });
  }
  const fresh = [];
  for (const entry of entries) {
    const item = byId.get(entry.id);
    const result = { id: item.id, source: item.source, ...(item.kind ? { kind: item.kind } : {}), artboard: item.artboard, mode: item.mode,
      expectation: item.expectation, identity: itemIdentity(item), outcome: entry.outcome, ...(entry.actual ? { actual: entry.actual } : {}),
      ...(entry.reason ? { reason: entry.reason } : {}), evidence: entry.evidence ?? [], head, checkedAt: now };
    results.set(item.id, result); fresh.push(result);
  }
  const ordered = list.items.map(item => results.get(item.id)).filter(Boolean);
  if (!design && findings.comparison !== undefined) throw new Error("screen check: comparison has no approved design");
  if (same?.comparison && findings.comparison && canonical(same.comparison) !== canonical(findings.comparison))
    throw new Error("screen check: the comparison is already recorded on this head");
  const comparisonInput = same?.comparison ?? findings.comparison;
  const issue = issueOf(pins.file), root = screenRoot(pins);
  const accepted = design && comparisonInput ? screenRemarkIssues(design).flatMap(key => acceptedScreenRemarks(root, key).map(row => key !== issue ? { ...row, issue: key } : row)) : [];
  const comparison = design ? comparisonInput ? assessScreens(pins, design, comparisonInput, head, list, ordered, accepted) : null : undefined;
  const captureDigest = comparison ? screenCaptureDigest(comparison) : null;
  if (same?.comparison && same.captureDigest !== captureDigest) throw new Error("screen check: the recorded screen evidence changed");
  const { outcome, unfinished, holding } = screenVerdict(list, ordered, comparison);
  // A drawn mode of an artboard with no finished item at all is named, so the report says what was not looked at.
  const missingModes = [...new Set(list.items.map(item => `${item.artboard} ${item.mode}`))]
    .filter(pair => !ordered.some(result => `${result.artboard} ${result.mode}` === pair && FINAL.includes(result.outcome)));
  // The collector's note names the request this check answers: task, attempt, head and collection stay its identity.
  let request = null;
  try {
    const note = readJson(path.join(path.dirname(path.dirname(file)), "screen-check-request.json"));
    if (note?.head === head) request = { collectionId: note.collectionId ?? null, requestedAt: note.requestedAt ?? null };
  } catch {}
  // Remarks reach the ledger before the result is visible: a crash in between leaves the check to repeat, never a
  // released round with a remark lost (the ledger keeps ids, so the repeat adds nothing twice).
  const decisions = comparison ? screenRoundStatus(root, issue, head, comparison, { record: true, accepted }) : [];
  const added = addRemarks(root, issue, head, fresh.filter(result => result.outcome === "remark").map(result => ({ id: `SC-${result.id}`,
    source: "screen-check", item: result.id, artboard: result.artboard, mode: result.mode, kind: result.kind, expected: result.expectation,
    actual: result.actual, evidence: result.evidence })), now);
  atomicJson(file, { head, outcome, report, pins: { file: pins.file, digest: pins.digest }, attempt: attemptNumber(pins.file),
    design: screenDesignDigest(pins.file), items: list.digest, results: ordered, unfinished, holding, missingModes,
    ...(comparisonInput ? { comparison: comparisonInput, captureDigest } : {}),
    request: same?.request ?? request, checks: [...(same?.checks ?? []), { recordedAt: now, report, findings: entries.length }], recordedAt: now });
  return { file, outcome, unfinished, holding, missingModes, remarks: added,
    ...(comparison ? {
      screenComparison: comparison,
      screenDecisions: decisions,
      ...(comparison.unmatchedAccepted?.length ? { unmatchedAccepted: comparison.unmatchedAccepted } : {}),
    } : {}) };
}
// The collector's note that a round waits for the host's screen check, in the host-owned ledger (outside worker
// grants); the watcher reports it as EVENT:screen-check until the collector removes it.
export const screenCheckRequestFile = (root, issue, attempt) => path.join(root, "consumed", `${issue}-a${attempt}`, "screen-check-request.json");
// The collector writes the note once per head and collection; a repeat for the same pair keeps its request time.
// The simulator seat queue (sim-seats.mjs) reads its collectionId and head.
export function writeScreenCheckRequest(root, issue, attempt, { head, collectionId, pins, now = new Date().toISOString() }) {
  const note = screenCheckRequestFile(root, issue, attempt);
  const prior = fs.existsSync(note) ? readJson(note) : null;
  if (prior?.head !== head || prior?.collectionId !== collectionId)
    atomicJson(note, { issue, attempt, head, collectionId, pins, requestedAt: now });
  return note;
}

export const LIVE_RUN_WAIT = "живой прогон";
const LIVE_RUN_OUTCOMES = ["passed", "failed"];
const liveRunSha = /^[a-f0-9]{40}$/u;
const liveRunReport = /^https:\/\/linear\.app\/[^/\s]+\/issue\/([^/#\s]+)(?:\/[^/#\s]+)?#comment-[\w-]+$/u;

function liveRunFile(binding, head, ledger, create = false) {
  if (!liveRunSha.test(head ?? "")) throw new Error("live-run: head must be a full commit SHA");
  if (path.basename(binding.file) !== "pins.json") throw new Error("live-run: expected dispatch pins.json");
  const dir = attemptLedgerDir(binding.file, ledger, create);
  return dir && path.join(dir, `${head}.json`);
}

export function readLiveRun(head, binding) {
  try {
    const result = readRegular(liveRunFile(binding, head, "live-run"));
    return result?.head === head && sameRecord(result.pins, binding) && Number.isFinite(Date.parse(result.recordedAt)) &&
      LIVE_RUN_OUTCOMES.includes(result.outcome) && sameIssueNumber(liveRunReport.exec(result.report)?.[1], issueOf(binding.file)) &&
      (result.outcome !== "failed" || nonEmpty(result.reason)) ? result : null;
  } catch { return null; }
}

// The collector requests a run independently of the round. A result may arrive as the note is being written.
export function writeLiveRunRequest(head, binding, collectionId) {
  if (readLiveRun(head, binding)) return;
  const file = liveRunFile(binding, head, "live-run-request", true);
  if (!readRegular(file)) atomicJson(file, { head, pins: binding, collectionId, requestedAt: new Date().toISOString() });
  if (readLiveRun(head, binding)) fs.rmSync(file, { force: true });
}

export function liveRunRequestHeads(binding) {
  const dir = attemptLedgerDir(binding.file, "live-run-request");
  if (!dir) return [];
  return directoryEntries(dir).flatMap(name => {
    const head = /^([a-f0-9]{40})\.json$/u.exec(name)?.[1];
    if (!head) return [];
    const note = readRegular(path.join(dir, name));
    return note?.head === head && sameRecord(note.pins, binding) ? [head] : [];
  });
}

export function writeLiveRun({ head, outcome, report, reason, replace }, binding) {
  if (!LIVE_RUN_OUTCOMES.includes(outcome)) throw new Error("live-run: outcome must be passed or failed");
  const issue = issueOf(binding.file);
  if (!sameIssueNumber(liveRunReport.exec(report)?.[1], issue))
    throw new Error("live-run: report must link to the Linear issue comment for this attempt");
  if ((outcome === "failed" || replace) && !nonEmpty(reason)) throw new Error("live-run: --reason required for failed or --replace");
  const file = liveRunFile(binding, head, "live-run", true);
  return withLockSync(`${file}.lock`, () => {
    const prior = readRegular(file);
    if (Boolean(prior) !== Boolean(replace)) throw new Error(prior ?
      "live-run: result already recorded; use --replace with a reason" : "live-run: no result on this head to replace");
    const { history = [], ...previous } = prior ?? {};
    atomicJson(file, { head, outcome, report, reason: reason?.trim() ?? null, pins: binding, recordedAt: new Date().toISOString(),
      history: prior ? [...history, previous] : [] });
    const note = liveRunFile(binding, head, "live-run-request");
    if (note) fs.rmSync(note, { force: true });
    return file;
  });
}
export function validVerificationCommand(verification) {
  return Boolean(verification && typeof verification === "object" && !Array.isArray(verification) &&
    typeof verification.command === "string" && verification.command.trim() &&
    Array.isArray(verification.args) && verification.args.every(arg => typeof arg === "string"));
}

export function verificationCommandMatches(verification, expected) {
  return validVerificationCommand(verification) && validVerificationCommand(expected) &&
    canonical({ command: verification.command, args: verification.args }) === canonical({ command: expected.command, args: expected.args });
}

function ciFallbackFile(binding, head, create = false) {
  if (!liveRunSha.test(head ?? "")) throw new Error("ci-fallback: head must be a full commit SHA");
  if (!path.isAbsolute(binding?.file ?? "") || !/^[a-f0-9]{64}$/.test(binding?.digest ?? ""))
    throw new Error("ci-fallback: launch pins binding {file, digest} required");
  const dir = attemptLedgerDir(binding.file, "ci-fallback", create, "ci-fallback");
  return dir && path.join(dir, `${head}.json`);
}

// MONO-884 (U10): host-owned record authorizing workerVerification fallback on one exact head of a
// CI-pinned attempt without hostVerification. Written outside worker grants under consumed/KEY-aN/ci-fallback/.
export function writeCiFallback(head, reason, binding) {
  if (!nonEmpty(reason)) throw new Error("ci-fallback: non-empty reason required");
  const file = ciFallbackFile(binding, head, true);
  noSymlink(file);
  const existing = readRegular(file);
  if (existing && existing.head === head && sameRecord(existing.pins, binding) &&
      nonEmpty(existing.reason) && Number.isFinite(Date.parse(existing.recordedAt))) {
    return file;
  }
  atomicJson(file, {
    head,
    pins: { file: binding.file, digest: binding.digest },
    reason: reason.trim(),
    recordedAt: new Date().toISOString(),
  });
  return file;
}

export function readCiFallback(head, binding) {
  try {
    if (!binding?.file || !binding?.digest) return null;
    const result = readRegular(ciFallbackFile(binding, head));
    return result?.head === head && sameRecord(result.pins, binding) &&
      nonEmpty(result.reason) && Number.isFinite(Date.parse(result.recordedAt))
      ? result
      : null;
  } catch { return null; }
}

function ciVerifiedFile(binding, head, create = false) {
  if (!liveRunSha.test(head ?? "")) throw new Error("ci-verified: head must be a full commit SHA");
  if (!path.isAbsolute(binding?.file ?? "") || !/^[a-f0-9]{64}$/.test(binding?.digest ?? ""))
    throw new Error("ci-verified: launch pins binding {file, digest} required");
  const dir = attemptLedgerDir(binding.file, "ci-verified", create, "ci-verified");
  return dir && path.join(dir, `${head}.json`);
}

// MONO-885 (U7/U8): host-owned record carrying the collector's confirmed green CI proof for one head
// into gate.mjs without altering the admitted round request digest.
export function writeCiVerified(head, { check, runId, scope }, binding) {
  if (!nonEmpty(check)) throw new Error("ci-verified: non-empty check name required");
  if (!Number.isSafeInteger(runId) || runId <= 0) throw new Error("ci-verified: positive integer runId required");
  const file = ciVerifiedFile(binding, head, true);
  noSymlink(file);
  atomicJson(file, {
    head,
    check: check.trim(),
    runId,
    ...(scope ? { scope } : {}),
    pins: { file: binding.file, digest: binding.digest },
    recordedAt: new Date().toISOString(),
  });
  return file;
}

export function readCiVerified(head, check, binding) {
  try {
    if (!nonEmpty(check) || !binding?.file || !binding?.digest) return null;
    const result = readRegular(ciVerifiedFile(binding, head));
    return result?.head === head && result.check === check &&
      Number.isSafeInteger(result.runId) && result.runId > 0 &&
      sameRecord(result.pins, binding) &&
      Number.isFinite(Date.parse(result.recordedAt))
      ? result
      : null;
  } catch { return null; }
}

export function clearCiVerified(head, binding) {
  try {
    const file = ciVerifiedFile(binding, head, false);
    if (file) fs.rmSync(file, { force: true });
  } catch { /* ignore absent ledger */ }
}

const ATTEMPT_DIR_RE = /^([A-Z][A-Z0-9]*-[1-9][0-9]*)-a([1-9][0-9]*)$/;
const EVIDENCE_URL_RE = /^https:\/\/\S+$/;

export const voidedRoundsFile = pinsDirectory => path.join(currentName(pinsDirectory), "voided-rounds.json");
export const voidedRoundsLock = pinsDirectory => path.join(currentName(pinsDirectory), "voided-rounds.lock");

function validVoidedRound(entry) {
  return Boolean(entry) && typeof entry === "object" && !Array.isArray(entry) &&
    Number.isSafeInteger(entry.round) && entry.round >= 1 &&
    typeof entry.reason === "string" && entry.reason.trim() !== "" &&
    typeof entry.evidence === "string" && EVIDENCE_URL_RE.test(entry.evidence) &&
    typeof entry.recordedAt === "string" && Number.isFinite(Date.parse(entry.recordedAt)) &&
    (entry.runId === undefined || (typeof entry.runId === "string" && entry.runId.trim() !== "")) &&
    (entry.issue === undefined || /^[A-Z][A-Z0-9]*-[1-9][0-9]*$/.test(entry.issue)) &&
    (entry.attempt === undefined || (Number.isSafeInteger(entry.attempt) && entry.attempt >= 1)) &&
    (entry.head === undefined || /^[a-f0-9]{40}$/i.test(entry.head));
}

export function readVoidedRounds(pinsDirectory) {
  if (typeof pinsDirectory !== "string" || !pinsDirectory) return [];
  const file = voidedRoundsFile(pinsDirectory);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`invalid voided-rounds.json: ${file}`);
  const list = readJson(file);
  if (!Array.isArray(list) || !list.every(validVoidedRound)) throw new Error(`invalid voided-rounds.json: ${file}`);
  return list;
}

export function isVoidedRound(receipt, voided) {
  if (!receipt || !Array.isArray(voided) || !voided.length) return false;
  return voided.some(entry => entry && typeof entry === "object" && (
    typeof entry.runId === "string" && entry.runId
      ? receipt.runId === entry.runId
      : receipt.review?.round === entry.round && (!entry.recordedAt || String(receipt.recordedAt ?? "") <= String(entry.recordedAt))
  ));
}

export function earlierAttemptPinsFiles(pinsFile) {
  const own = ATTEMPT_DIR_RE.exec(path.basename(path.dirname(currentName(pinsFile ?? ""))));
  if (!own || Number(own[2]) <= 1) return [];
  const dispatchDir = path.dirname(path.dirname(currentName(pinsFile))), earlier = [];
  for (let attempt = 1; attempt < Number(own[2]); attempt++) {
    const candidate = path.join(dispatchDir, `${own[1]}-a${attempt}`, "pins.json");
    try { if (fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) earlier.push(candidate); }
    catch (error) { if (["EACCES", "EPERM"].includes(error.code)) throw error; }
  }
  return earlier;
}

// Records that a specific spent review round was lost to a proven Mono bug.
// Stored beside pins.json (outside every worker grant, protected by evidenceSnapshot).
export function recordVoidedRound({ root, issue, attempt, round, reason, evidence, now = new Date().toISOString() }) {
  if (!path.isAbsolute(root ?? "")) throw new Error("--root must be an absolute directory path");
  if (!/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/.test(issue ?? "")) throw new Error("--issue must be a valid Linear issue key");
  const attemptNum = Number(attempt), roundNum = Number(round);
  if (!Number.isSafeInteger(attemptNum) || attemptNum < 1) throw new Error("--attempt must be a positive integer");
  if (!Number.isSafeInteger(roundNum) || roundNum < 1) throw new Error("--round must be a positive integer");
  const cleanReason = typeof reason === "string" ? reason.trim() : "";
  const cleanEvidence = typeof evidence === "string" ? evidence.trim() : "";
  if (!cleanReason) throw new Error("--reason must be non-empty");
  if (!EVIDENCE_URL_RE.test(cleanEvidence)) throw new Error("--evidence must be a valid https:// URL");
  const pinsDir = path.join(currentName(root), "dispatch", `${issue}-a${attemptNum}`);
  const pinsFile = path.join(pinsDir, "pins.json");
  if (!fs.lstatSync(pinsFile, { throwIfNoEntry: false })?.isFile()) throw new Error(`attempt pins not found: ${pinsFile}`);
  const pins = readJson(pinsFile);
  if (typeof pins?.evidenceRoot !== "string" || !path.isAbsolute(pins.evidenceRoot)) throw new Error(`invalid evidenceRoot in ${pinsFile}`);
  const evidenceRoot = currentName(pins.evidenceRoot);
  return withLockSync(voidedRoundsLock(pinsDir), () => {
    const existing = readVoidedRounds(pinsDir), file = voidedRoundsFile(pinsDir);
    const spent = scanHistoryEntries(evidenceRoot, { rejectHardLinks: false, sinceNs: pinsHistoryFloorNs(pinsFile) })
      .map(({ receipt }) => receipt)
      .filter(r => r?.producer === REVIEW_PRODUCER && attemptOf(r.pins?.file, pinsFile) && r.review?.spent === true)
      .sort((a, b) => String(a.recordedAt).localeCompare(String(b.recordedAt)));
    const target = spent.find(r => r.review?.round === roundNum && !isVoidedRound(r, existing));
    if (!target) {
      const priorVoid = existing.find(e => e.round === roundNum);
      if (priorVoid) {
        if (priorVoid.reason === cleanReason && priorVoid.evidence === cleanEvidence)
          return { ok: true, alreadyVoided: true, file, entry: priorVoid, voidedCount: existing.length };
        throw new Error(`round ${roundNum} of ${issue} attempt ${attemptNum} is already voided (runId ${priorVoid.runId ?? "unknown"})`);
      }
      const available = [...new Set(spent.filter(r => !isVoidedRound(r, existing)).map(r => r.review?.round).filter(Number.isInteger))];
      throw new Error(`no spent review round ${roundNum} for ${issue} attempt ${attemptNum}${available.length ? ` (available rounds: ${available.join(", ")})` : " (no spent rounds recorded)"}`);
    }
    const entry = {
      issue, attempt: attemptNum, round: roundNum,
      ...(typeof target.runId === "string" && target.runId ? { runId: target.runId } : {}),
      ...(typeof target.head === "string" && /^[a-f0-9]{40}$/i.test(target.head) ? { head: target.head } : {}),
      reason: cleanReason, evidence: cleanEvidence, recordedAt: now,
    };
    const next = [...existing, entry];
    atomicJson(file, next);
    return { ok: true, file, entry, voidedCount: next.length };
  });
}

// Completed (spent) review rounds of this attempt in the receipt history; unreadable files are not rounds.
export function spentRounds(evidenceRoot, pinsFile) {
  const voided = readVoidedRounds(path.dirname(currentName(pinsFile)));
  return scanHistoryEntries(evidenceRoot, { rejectHardLinks: false, sinceNs: pinsHistoryFloorNs(pinsFile) }).filter(({ receipt }) =>
    receipt?.producer === REVIEW_PRODUCER && attemptOf(receipt.pins?.file, pinsFile) && receipt.review?.spent === true &&
    !isVoidedRound(receipt, voided),
  ).length;
}

function readGitRef(cwd, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" });
  return execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// Non-voided spent review rounds across this attempt and earlier attempts of the same issue on the same branch ancestry.
export function issueSpentRounds({ evidenceRoot, pinsFile, worktree, branch, base, head = null, risk, critical = null }) {
  if (!evidenceRoot || !pinsFile) return 0;
  const ownFile = currentName(pinsFile), earlierPins = earlierAttemptPinsFiles(ownFile);
  if (!earlierPins.length) return spentRounds(evidenceRoot, ownFile);
  const own = ATTEMPT_DIR_RE.exec(path.basename(path.dirname(ownFile))), dispatchDir = path.dirname(path.dirname(ownFile));
  const entries = scanHistoryEntries(evidenceRoot, { rejectHardLinks: false, sinceNs: pinsHistoryFloorNs([ownFile, ...earlierPins]) });
  const voidedCache = new Map();
  const voidedFor = file => {
    const dir = path.dirname(currentName(file));
    if (!voidedCache.has(dir)) {
      try { voidedCache.set(dir, readVoidedRounds(dir)); } catch { voidedCache.set(dir, []); }
    }
    return voidedCache.get(dir);
  };
  let ownCount = 0;
  const earlierCandidates = [];
  for (const { receipt } of entries) {
    if (receipt?.producer !== REVIEW_PRODUCER || receipt.review?.spent !== true || typeof receipt.pins?.file !== "string") continue;
    const file = currentName(receipt.pins.file);
    if (attemptOf(file, ownFile)) { if (!isVoidedRound(receipt, voidedFor(ownFile))) ownCount++; continue; }
    const key = own && ATTEMPT_DIR_RE.exec(path.basename(path.dirname(file)));
    if (!key || path.dirname(path.dirname(file)) !== dispatchDir || key[1] !== own[1] || Number(key[2]) >= Number(own[2])) continue;
    if (receipt.risk !== risk || (receipt.critical ?? null) !== (critical ?? null) || receiptHasOpenHostRun(evidenceRoot, receipt)) continue;
    if (!isVoidedRound(receipt, voidedFor(file))) earlierCandidates.push({ receipt, file });
  }
  if (!earlierCandidates.length || !worktree || !branch) return ownCount;
  let liveHead = head, effectiveBase = base;
  try {
    if (!liveHead) liveHead = readGitRef(worktree, "rev-parse", "HEAD");
    if (liveHead && base) { try { effectiveBase = readGitRef(worktree, "merge-base", liveHead, base); } catch {} }
  } catch { return ownCount; }
  if (!liveHead || !effectiveBase) return ownCount;
  const pinsCache = new Map();
  const sameBranch = file => {
    if (!pinsCache.has(file)) {
      try {
        const stat = fs.lstatSync(file);
        const read = stat.isFile() && stat.nlink === 1 ? readJson(file) : null;
        pinsCache.set(file, Boolean(read && samePath(read.worktree, worktree) && read.branch === branch));
      } catch { pinsCache.set(file, false); }
    }
    return pinsCache.get(file);
  };
  const ancestor = (a, b) => {
    if (!a || !b) return false;
    if (a === b) return true;
    try { return readGitRef(worktree, "merge-base", a, b) === a; } catch { return false; }
  };
  return ownCount + earlierCandidates.filter(({ receipt, file }) =>
    sameBranch(file) && ancestor(receipt.base, effectiveBase) && ancestor(receipt.head, liveHead)).length;
}
// What holds the attempt's first round: null when it may run, otherwise {state: waiting|mismatches, reason}.
// A result that is not a regular file, is unreadable, names another head, another attempt or other launch pins, or
// was checked against other approved images counts as no result. Read fresh at every decision, never cached.
export function readScreenCheck(head, binding) {
  try {
    const result = readRegular(screenCheckFile(binding.file, head));
    if (!(result?.head === head && typeof binding?.file === "string" && samePath(result.pins?.file, binding.file) && result.pins?.digest === binding.digest
      && result.attempt === attemptNumber(binding.file) && result.design === screenDesignDigest(binding.file))) return null;
    // MONO-521: with a saved list only a result by items for that very list counts; without one only the old form.
    // Once the attempt is checked by items, a head without its own valid list has no result.
    const list = readScreenItems(head, binding);
    if (list) {
      if (!Array.isArray(result.results) || result.items !== list.digest) return null;
      const ids = new Set(list.items.map(item => item.id));
      if (!result.results.every(entry => ids.has(entry?.id) && SCREEN_ITEM_OUTCOMES.includes(entry.outcome))) return null;
      const design = approvedScreenDesign(binding);
      const root = screenRoot(binding), issue = issueOf(binding.file);
      const accepted = design && result.comparison ? screenRemarkIssues(design).flatMap(key => acceptedScreenRemarks(root, key).map(row => key !== issue ? { ...row, issue: key } : row)) : [];
      const comparison = design ? result.comparison ? assessScreens(binding, design, result.comparison, head, list, result.results, accepted) : null : undefined;
      if (comparison && result.captureDigest !== screenCaptureDigest(comparison)) return null;
      const verdict = screenVerdict(list, result.results, comparison);
      if (design) return { ...result, ...verdict, screenComparison: comparison,
        screenDecisions: comparison ? screenRoundStatus(root, issue, head, comparison, { accepted }) : [] };
      return verdict.outcome === result.outcome ? { ...result, ...verdict } : null;
    }
    return !attemptItemized(binding.file) && !approvedScreenDesign(binding) && result.results === undefined && SCREEN_OUTCOMES.includes(result.outcome) ? result : null;
  } catch { return null; }
}
const NO_RESULT = "screen check on the host has no result for this head yet; no round spent, request this head again after a few minutes";
export function screenCheckHold({ pins, binding, spent, head }) {
  if (pins?.screenCheck !== true || spent > 0) return null;
  const result = readScreenCheck(head, binding);
  if (!result) return { state: "waiting", reason: NO_RESULT };
  // MONO-521 (U5): unfinished items without holding ones: the round waits for the continuation on this head.
  if (result.outcome === "continue")
    return { state: "waiting", continuation: true, reason: `screen check on the host needs a continuation on this head (${(result.unfinished ?? []).length} items ` +
      "without a result); no round spent, request this head again after a few minutes" };
  if (result.outcome === "mismatches") {
    const capped = result.screenDecisions?.length > 0;
    const report = String(result.report ?? "").replace(/\s+/g, " ").slice(0, 500);
    const next = capped
      ? `two screen refinement rounds spent for ${result.screenDecisions.map(row => row.screen).join(", ")}; await the orchestrator's outcome; no review round spent`
      : "fix them from the task change and request the new head; no round spent";
    return { state: "mismatches", reason: `${capped ? "needs-decision: " : ""}screen check on the host found mismatches with the mockup on this head (report ${report}${holdingSummary(result)}); ${next}` };
  }
  return result.outcome === "passed" ? null : { state: "waiting", reason: NO_RESULT };
}
function holdingSummary(result) {
  const rows = [...(result.holding ?? []), ...screenHoldingDetails(result.screenComparison?.holding ?? [])];
  const unmatched = (result.screenComparison?.unmatchedAccepted ?? []).slice(0, 10)
    .map(row => `${row.screen}/${row.point}`);
  return (rows.length ? `; holding: ${rows.slice(0, 20).join(", ")}` : "")
    + (unmatched.length ? `; unmatched accepted: ${unmatched.join(", ")}` : "");
}

export function validRoundRequest(round) {
  const request = round?.request;
  if (!/^[A-Z][A-Z0-9]*-\d+$/.test(round?.issue ?? "") || !Number.isInteger(round.attempt) || round.attempt < 1 ||
      !request || typeof request !== "object" || request.collect !== false || !/^[a-f0-9]{40}$/.test(request.head ?? "") ||
      !new RegExp(`^preflight-collect:${request.head}:[1-9][0-9]*$`).test(request.collectionId ?? "") || !path.isAbsolute(request.root ?? ""))
    throw new Error("invalid round request: {issue, attempt, request: gate publishRequest with collect:false}");
  return round;
}

// The ledger is append-only: ordinals 1..n, each admission followed by at most one result.
export function readLedger(root, issue, attempt) {
  const directory = roundsDirectory(root, issue, attempt);
  const names = fs.existsSync(directory) ? fs.readdirSync(directory) : [];
  const admissions = names.filter(name => /^[1-9][0-9]*\.json$/.test(name)).map(name => readJson(path.join(directory, name)))
    .sort((a, b) => a.ordinal - b.ordinal);
  admissions.forEach((admission, index) => {
    if (admission.ordinal !== index + 1) throw new Error("round ledger ordinals are not contiguous");
  });
  return admissions.map(admission => {
    const file = path.join(directory, `${admission.ordinal}.result.json`);
    const result = fs.existsSync(file) ? readJson(file) : null;
    if (result && (result.ordinal !== admission.ordinal || result.collectionId !== admission.collectionId ||
        result.requestDigest !== admission.requestDigest || !TERMINAL.includes(result.status))) throw new Error(`round ${admission.ordinal} result does not match its admission`);
    return { admission, result };
  });
}
// A completed collection can still have a failing gate. Preserve ledger order across heads.
export const cleanRounds = ledger => ledger.filter(({ admission, result }) =>
  !admission.refusal && result?.status === "done" && (result.cleanReceipt || result.gate?.startsWith("gate preflight: pass:")));

export const inFlight = ledger => ledger.filter(item => !item.result);
export function admissionFor(ledger, collectionId) {
  return ledger.find(item => item.admission.collectionId === collectionId) ?? null;
}

// A new collectionId is admitted only after every earlier round has a terminal result;
// the same collectionId with another request is never admitted again.
export function admitRound(root, issue, attempt, request, extra = {}) {
  const ledger = readLedger(root, issue, attempt), hash = requestDigest(request);
  const prior = admissionFor(ledger, request.collectionId);
  if (prior) {
    if (prior.admission.requestDigest !== hash) throw new Error(`collectionId ${request.collectionId} already admitted for another request; use a new collectionId`);
    return prior.admission;
  }
  const open = inFlight(ledger);
  if (open.length) throw new Error(`round ${open[0].admission.ordinal} (${open[0].admission.collectionId}) has no result yet`);
  const admission = { ordinal: ledger.length + 1, collectionId: request.collectionId, requestDigest: hash,
    request: { ...request, collect: false }, admittedAt: new Date().toISOString(), ...extra };
  const file = path.join(roundsDirectory(root, issue, attempt), `${admission.ordinal}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Publish the complete admission exclusively: a crash never leaves an empty ledger entry.
  const temporary = `${file}.${process.pid}.tmp`, fd = fs.openSync(temporary, "w", 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(admission, null, 2) + "\n"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.linkSync(temporary, file); } finally { fs.unlinkSync(temporary); }
  syncDir(path.dirname(file));
  return admission;
}
export function recordResult(root, issue, attempt, admission, outcome) {
  if (!TERMINAL.includes(outcome.status)) throw new Error("round result status must be done, refused or failed");
  const file = path.join(roundsDirectory(root, issue, attempt), `${admission.ordinal}.result.json`);
  if (fs.existsSync(file)) return readJson(file);
  const result = { ordinal: admission.ordinal, collectionId: admission.collectionId, requestDigest: admission.requestDigest,
    ...outcome, recordedAt: new Date().toISOString() };
  atomicJson(file, result);
  return result;
}

export const COLLECTOR_HEARTBEAT_MS = 10_000;
export const COLLECTOR_DEAD_GRACE_MS = 60_000;
export const collectorHeartbeatFile = (root, issue, attempt) =>
  path.join(root, "consumed", `${issue}-a${attempt}`, "collector-heartbeat.json");

export function writeCollectorHeartbeat(root, issue, attempt, { pid = process.pid, procStart = null, now = new Date().toISOString() } = {}) {
  const record = { issue, attempt, pid, procStart, beatAt: now };
  atomicJson(collectorHeartbeatFile(root, issue, attempt), record, { durable: false });
  return record;
}

export function readCollectorHeartbeat(root, issue, attempt) {
  const file = collectorHeartbeatFile(root, issue, attempt);
  try {
    const record = readJson(file);
    if (!record || typeof record !== "object" || Array.isArray(record)) return null;
    const beatMs = Date.parse(record.beatAt);
    if (!Number.isFinite(beatMs)) return null;
    return { ...record, beatMs };
  } catch { return null; }
}

function readOptionalJson(file) {
  if (typeof file !== "string" || !file) return null;
  try {
    const value = readJson(file);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

// MONO-888: derive wait-round timeout from product evidenceLimitSec + pinned ciVerification.waitSec (when present).
export function waitRoundTimeoutSec(request) {
  const pins = readOptionalJson(request?.pins?.file);
  const worktree = pins?.worktree ?? request?.worktree ?? null;
  const packRoot = pins?.packRoot ?? request?.packRoot ?? undefined;
  let configSource = null;
  if (worktree && typeof pins?.base === "string" && pins.base) {
    try { configSource = readBaseConfig(worktree, pins.base); } catch { configSource = null; }
  }
  if (!configSource && worktree) {
    configSource = readOptionalJson(configFile(worktree));
  }
  let evidenceLimitSec;
  try {
    evidenceLimitSec = deliveryConfig(configSource ?? {}, packRoot).evidenceLimitSec;
  } catch {
    const rawLimit = configSource?.orchestration?.delivery?.evidenceLimitSec;
    if (typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit > 0) evidenceLimitSec = rawLimit;
    else {
      try { evidenceLimitSec = deliveryConfig({}, packRoot).evidenceLimitSec; }
      catch { evidenceLimitSec = 7200; }
    }
  }
  const rawWaitSec = pins?.ciVerification?.waitSec;
  const waitSec = typeof rawWaitSec === "number" && Number.isFinite(rawWaitSec) && rawWaitSec > 0 ? rawWaitSec : 0;
  return { evidenceLimitSec, waitSec, totalSec: evidenceLimitSec + waitSec };
}

export function collectorAlive(root, issue, attempt) {
  const file = collectorLock(root, issue, attempt);
  try { return fs.existsSync(file) && !lockTreeDead(readJson(file)); } catch { return true; } // Unknown telemetry is not death.
}

// Check only whether the collector process itself (matching pid and procStart, non-zombie)
// is still alive; neither detached gate children nor surviving children in its process group
// (e.g. a lingering gh subprocess) can refresh the heartbeat or publish round results.
function collectorProcessState(root, issue, attempt) {
  const file = collectorLock(root, issue, attempt);
  try {
    if (!fs.existsSync(file)) return "dead";
    const holder = readJson(file);
    if (!holder || typeof holder !== "object" || Array.isArray(holder)) return "unknown";
    if (!Number.isInteger(holder.pid) || holder.pid <= 0 || typeof holder.procStart !== "string" || !holder.procStart) return "unknown";
    const info = processInfo(holder.pid);
    if (!info || info.state.startsWith("Z")) return "dead";
    return sameStart(info.procStart, holder.procStart) ? "alive" : "dead";
  } catch { return "unknown"; }
}

function hasOpenSleep(events, to) {
  if (!Array.isArray(events)) return false;
  let asleep = false;
  for (const event of events) {
    if (event.at > to) break;
    if (event.type === "Sleep") asleep = true;
    else if (event.type === "Wake") asleep = false;
  }
  return asleep;
}

const ENV_RETRY_DELAY_MINUTES = [5, 15, 60];
export function environmentRetryDeadline(count, lastFailedAt, nowMs = Date.now()) {
  if (!Number.isInteger(count) || count < 2) return null;
  const lastMs = typeof lastFailedAt === "number" ? lastFailedAt : Date.parse(lastFailedAt ?? "");
  if (!Number.isFinite(lastMs) || !Number.isFinite(nowMs) || lastMs > nowMs) return null;
  const delayMin = ENV_RETRY_DELAY_MINUTES[Math.min(count - 2, ENV_RETRY_DELAY_MINUTES.length - 1)];
  return lastMs + delayMin * 60_000;
}

const readOptionalArray = file => {
  try { const value = readJson(file); return Array.isArray(value) ? value : []; }
  catch { return []; }
};

const collectionSeq = id => Number(/:([1-9][0-9]*)$/.exec(id ?? "")?.[1] ?? Number.NaN);
const compareReceipts = (a, b) => {
  const ta = Date.parse(a.recordedAt ?? ""), tb = Date.parse(b.recordedAt ?? "");
  if (Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb || String(a.recordedAt).localeCompare(String(b.recordedAt));
  const sa = collectionSeq(a.collectionId), sb = collectionSeq(b.collectionId);
  if (Number.isFinite(sa) && Number.isFinite(sb) && sa !== sb) return sa - sb;
  return String(a.recordedAt).localeCompare(String(b.recordedAt));
};

const attemptPinsDir = pinsFile => (typeof pinsFile === "string" && pinsFile ? path.dirname(currentName(pinsFile)) : null);

// Single cooldown source for collector and wait-round: counts the trailing all-environment
// not-reviewed streak for this head/contract (after any reviewRetry) and returns its retry
// deadline in ms, or null when no cooldown applies (or when the latest timestamp is missing/corrupted/future).
export function environmentRetryAt(request, { nowMs = Date.now(), pinsFile = request?.pins?.file, evidenceRoot = request?.evidenceRoot } = {}) {
  const pinsDir = attemptPinsDir(pinsFile);
  if (!pinsDir || typeof evidenceRoot !== "string" || !evidenceRoot ||
      !/^[a-f0-9]{40}$/.test(request?.head ?? "")) return null;
  const resolvedPins = currentName(pinsFile);
  const issue = issueOf(resolvedPins);
  if (!issue) return null;
  const pins = readOptionalJson(resolvedPins);
  const snapshotDir = pins?.fullSnapshot?.directory ?? path.join(pinsDir, "snapshot");
  let contract;
  try { contract = fs.readFileSync(path.join(snapshotDir, `issue-${issue}.md`), "utf8"); } catch { return null; }
  for (const change of readOptionalArray(path.join(pinsDir, "task-changes.json"))) {
    if (change && change.status !== "pending") contract += `\n\n## Изменение задачи ${change.number} (${change.url})\n${change.text}`;
  }
  const contractDigest = digest(contract);
  let voided = [];
  try { voided = readVoidedRounds(pinsDir); } catch {}
  let entries;
  try { entries = receiptHistoryEntries(evidenceRoot, { sinceNs: pinsHistoryFloorNs(resolvedPins) }); } catch { return null; }
  const onHead = entries.flatMap(({ receipt }) =>
    receipt?.producer === REVIEW_PRODUCER &&
    receipt.head === request.head &&
    typeof receipt.pins?.file === "string" && currentName(receipt.pins.file) === resolvedPins &&
    receipt.review && receipt.review.outcome !== "refused" &&
    receipt.review.contractDigest === contractDigest &&
    !isVoidedRound(receipt, voided) ? [receipt] : []
  ).sort(compareReceipts);
  let start = onHead.length;
  while (start > 0 && onHead[start - 1].review.outcome === "not-reviewed") start--;
  let streak = onHead.slice(start);
  if (streak.length < 2) return null;
  const nowIso = new Date(nowMs).toISOString();
  const retries = readOptionalArray(path.join(pinsDir, "review-retries.json"))
    .filter(retry => typeof retry?.recordedAt === "string" && retry.recordedAt <= nowIso && retry.void === undefined);
  for (let index = streak.length - 1; index >= 0; index--) {
    const afterMs = Date.parse(streak[index].recordedAt ?? "");
    const nextMs = index + 1 < streak.length ? Date.parse(streak[index + 1].recordedAt ?? "") : Infinity;
    if (Number.isFinite(afterMs) && retries.some(retry => {
      const retryMs = Date.parse(retry.recordedAt);
      return Number.isFinite(retryMs) && retryMs > afterMs && (!Number.isFinite(nextMs) || retryMs < nextMs);
    })) {
      streak = streak.slice(index + 1);
      break;
    }
  }
  if (streak.length < 2 || !streak.every(receipt => receipt.review.cause === "environment")) return null;
  return environmentRetryDeadline(streak.length, streak.at(-1).recordedAt, nowMs);
}

function preAdmissionBudgetStartMs(request, startMs, nowMs) {
  let floorMs = Math.max(startMs, environmentRetryAt(request, { nowMs }) ?? startMs);
  const pinsDir = attemptPinsDir(request?.pins?.file);
  if (!pinsDir) return floorMs;
  const lastRetry = readOptionalArray(path.join(pinsDir, "review-retries.json"))
    .filter(retry => retry && retry.void === undefined).at(-1);
  const lastChange = readOptionalArray(path.join(pinsDir, "task-changes.json"))
    .filter(change => change && change.status !== "pending").at(-1);
  for (const entry of [lastRetry, lastChange]) {
    const ms = typeof entry?.recordedAt === "string" ? Date.parse(entry.recordedAt) : Number.NaN;
    if (Number.isFinite(ms) && ms <= nowMs && ms > floorMs) floorMs = ms;
  }
  return floorMs;
}

// Worker side: wait until the collector records the result of exactly this request.
// The collector starts with the attempt just after the worker and refreshes
// consumed/<KEY>-a<N>/collector-heartbeat.json; waitForRound exits non-zero with reason
// if the collector is dead >60s awake after its last heartbeat (or request start before
// first heartbeat) or if awake wait time reaches evidenceLimitSec + ciVerification.waitSec.
export const COLLECTOR_START_GRACE_MS = COLLECTOR_DEAD_GRACE_MS;
export async function waitForRound(roundFile, pollMs = 2000, options = {}) {
  const round = validRoundRequest(readJson(roundFile)), request = round.request, hash = requestDigest(request);
  if (path.basename(roundFile) !== roundRequestName(round.issue, round.attempt)) throw new Error("round request file name must be KEY-round-aN.json");
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const journal = options.journal ?? powerEvents;
  const deadGraceMs = options.deadGraceMs ?? COLLECTOR_DEAD_GRACE_MS;
  const timeout = waitRoundTimeoutSec(request);
  const limitMs = timeout.totalSec * 1000;
  let lastObservedAliveMs = null;
  let cachedEvents;
  let hasCachedEvents = false;
  let fetchedTick = -1;
  let tick = 0;

  const exceededAwake = (from, to, thresholdMs, strictGt) => {
    const wall = to - from;
    if (strictGt ? wall <= thresholdMs : wall < thresholdMs) return null;
    if (hasCachedEvents && !hasOpenSleep(cachedEvents, to)) {
      const prev = awakeWindow(from, to, cachedEvents);
      if (strictGt ? prev.ms <= thresholdMs : prev.ms < thresholdMs) return null;
    }
    if (fetchedTick !== tick) {
      cachedEvents = journal();
      hasCachedEvents = true;
      fetchedTick = tick;
    }
    const fresh = awakeWindow(from, to, cachedEvents);
    return (strictGt ? fresh.ms > thresholdMs : fresh.ms >= thresholdMs) ? fresh : null;
  };

  while (true) {
    tick += 1;
    const found = admissionFor(readLedger(request.root, round.issue, round.attempt), request.collectionId);
    if (found && found.admission.requestDigest !== hash) throw new Error(`collectionId ${request.collectionId} already admitted for another request; use a new collectionId`);
    const currentRound = readOptionalJson(roundFile);
    if (currentRound !== null && canonical(currentRound) !== canonical(round)) throw new Error("round request changed while waiting");
    if (found?.result && currentRound !== null) return found.result;
    const nowMs = now();
    const startMs = fs.statSync(roundFile).mtimeMs;
    const admittedMs = found ? Date.parse(found.admission.admittedAt ?? "") : Number.NaN;
    const waitStartMs = Number.isFinite(admittedMs)
      ? Math.max(startMs, admittedMs)
      : preAdmissionBudgetStartMs(request, startMs, nowMs);
    const waitAwake = exceededAwake(waitStartMs, nowMs, limitMs, false);
    if (waitAwake) {
      throw new Error(`timed-out: wait-round exceeded ${timeout.totalSec}s (evidenceLimitSec ${timeout.evidenceLimitSec}s + waitSec ${timeout.waitSec}s); ${waitAwake.text}`);
    }
    const state = options.collectorAlive
      ? (options.collectorAlive(request.root, round.issue, round.attempt) ? "alive" : "dead")
      : collectorProcessState(request.root, round.issue, round.attempt);
    if (state === "alive") {
      lastObservedAliveMs = nowMs;
    } else {
      const heartbeat = readCollectorHeartbeat(request.root, round.issue, round.attempt);
      if (state === "dead" || heartbeat) {
        const lastLiveMs = heartbeat ? heartbeat.beatMs : Math.max(startMs, lastObservedAliveMs ?? 0);
        const deadAwake = exceededAwake(lastLiveMs, nowMs, deadGraceMs, true);
        if (deadAwake) {
          const graceSec = Math.round(deadGraceMs / 1000);
          const since = heartbeat ? `after last heartbeat (${heartbeat.beatAt})` : "for this attempt";
          throw new Error(`blocked: collector not running ${since} (>${graceSec}s); ${deadAwake.text}; background collector was removed, run the task in a direct visible session`);
        }
      }
    }
    await sleep(pollMs);
  }
}

// MONO-494: answers of review groups that finished in a collection whose round did not finish (another group failed
// twice). One file per head in the host's evidence root, outside every worker grant, bound to the head, the base, the
// task contract and the attempt's launch pins. The next collection on the same binding reuses them, so only missing
// groups run again; any other binding starts empty, and opening it drops this attempt's files for other heads. The
// round is spent only when every group of every pass is covered; the gate then clears the file.
export const reviewGroupsDirectory = evidenceRoot => path.join(evidenceRoot, "review-groups");
const lstat = file => { try { return fs.lstatSync(file); } catch { return null; } };
// Every attempt's saved groups (MONO-482 style, like the control files of every attempt): the directory and each file
// must be regular, never a symlink; an irregular entry is recorded so a host run that swaps one in is caught.
function reviewGroupsSnapshot(evidenceRoot, pinsFile, reader, scopedHead) {
  const directory = reviewGroupsDirectory(evidenceRoot), stat = reader.stat(directory);
  if (!stat) return [];
  if (!stat.isDirectory() || stat.isSymbolicLink()) return [[directory, { hash: "irregular", ours: true, cache: true }]];
  return reader.names(directory).filter(name => !scopedHead || name === `${scopedHead}.json`).map(name => {
    const file = path.join(directory, name), entry = reader.stat(file);
    if (!entry?.isFile()) return [file, { hash: "irregular", ours: true, cache: true }];
    const bytes = reader.bytes(file);
    if (!bytes) return [file, { hash: "unreadable", ours: true, cache: true }];
    let ours = false; try { ours = attemptOf(JSON.parse(bytes).pinsFile, pinsFile); } catch {}
    return [file, { hash: crypto.createHash("sha256").update(bytes).digest("hex"), ours, cache: true }];
  });
}
// MONO-494 review: host verification runs worker code with host rights, which could plant saved answers anywhere the
// host can write. Instead of guarding the cache against it, reuse is off whenever host verification is in play: this
// attempt's pins or any attempt of the orchestrator root (every registry entry's pins file and every dispatch pins
// file). Read lock-free using atomic snapshots and stat-cached pins metadata; anything unreadable counts as on.
export function hostVerificationInRoot(root, pins = null) {
  if (pins?.hostVerification === true) return true;
  if (!root) return false;
  try {
    const state = cachedDispatchState(root);
    const checked = new Set();
    for (const file of state.pinPaths) {
      checked.add(file);
      if (readCachedPinMeta(state.files, file)?.hostVerification === true) return true;
    }
    const registryPath = path.join(root, "workers.json");
    const regStat = fs.lstatSync(registryPath, { throwIfNoEntry: false, bigint: true });
    let regRecord = null;
    if (regStat?.isFile()) {
      const regKey = fileStatKey(regStat);
      const cachedReg = workersJsonCache.get(registryPath);
      if (cachedReg && cachedReg.key === regKey) {
        regRecord = cachedReg.record;
      } else {
        regRecord = readRunRecord(registryPath);
        workersJsonCache.set(registryPath, { key: regKey, record: regRecord });
        while (workersJsonCache.size > MAX_DISPATCH_ROOT_CACHES) {
          workersJsonCache.delete(workersJsonCache.keys().next().value);
        }
      }
    }
    for (const entry of Object.values(regRecord ?? {})) {
      const file = entry?.pins?.file;
      if (typeof file !== "string" || checked.has(file)) continue;
      checked.add(file);
      if (readCachedPinMeta(state.files, file)?.hostVerification === true) return true;
    }
    const maxPinEntries = Math.max(2048, state.pinPaths.length * 2);
    while (state.files.size > maxPinEntries) {
      state.files.delete(state.files.keys().next().value);
    }
    return false;
  } catch { return true; }
}
export function reviewGroupStore(evidenceRoot, { head, base, contractDigest, pinsFile = null }, { root = null, pins = null } = {}) {
  if (!/^[a-f0-9]{40}$/.test(head ?? "") || !/^[a-f0-9]{40}$/.test(base ?? "") || typeof contractDigest !== "string") throw new Error("review group store needs head, base and contract digest");
  const directory = reviewGroupsDirectory(evidenceRoot), file = path.join(directory, `${head}.json`);
  const binding = { head, base, contractDigest, pinsFile };
  const stat = lstat(directory);
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) fs.rmSync(directory, { recursive: true, force: true });
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(directory).filter(name => name !== `${head}.json`)) {
    const other = path.join(directory, name);
    try { if (!lstat(other)?.isFile() || (readJson(other).pinsFile ?? null) === pinsFile) fs.rmSync(other, { recursive: true, force: true }); } catch { fs.rmSync(other, { recursive: true, force: true }); }
  }
  const own = lstat(file);
  if (own && !own.isFile()) fs.rmSync(file, { recursive: true, force: true });
  // Checked at opening and again right before every read and write: an attempt with host verification dispatched later
  // never makes an earlier saved file trusted.
  const reuse = () => !hostVerificationInRoot(root, pins);
  let saved = {};
  try {
    const value = own?.isFile() && reuse() ? readJson(file) : null;
    if (value && canonical({ head: value.head, base: value.base, contractDigest: value.contractDigest, pinsFile: value.pinsFile ?? null }) === canonical(binding) &&
        value.entries && typeof value.entries === "object" && !Array.isArray(value.entries)) saved = value.entries;
  } catch { saved = {}; }
  const entries = { ...saved };
  return {
    get: key => Object.hasOwn(entries, key) && reuse() ? entries[key] : undefined,
    put: (key, entry) => { if (!reuse()) return; entries[key] = entry; atomicJson(file, { ...binding, entries }); },
    clear: () => fs.rmSync(file, { force: true }),
    size: () => Object.keys(entries).length,
    file,
  };
}

// MONO-1101: host-owned reviewer session store across rounds for the same attempt/base/contract.
// Lets round 2+ resume the reviewer CLI session with a delta-only prompt instead of rebuilding full context.
// Disabled whenever host verification runs untrusted worker code on the host; cleared on clean/recheck.
// Codex keeps every conversation in the user's own history, so Mono deletes the ones it started. Detached: the command
// takes seconds and a failure only leaves one small transcript behind.
export function dropCodexSession(entry) {
  if (entry?.engine !== "codex" || entry.codexHome || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(entry.sessionId ?? "")) return;
  try {
    const child = spawn("codex", ["delete", "--force", entry.sessionId], { cwd: os.tmpdir(), detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {}
}
export const dropCodexSessions = saved => Object.values(saved?.roles ?? {}).forEach(dropCodexSession);
export const reviewSessionsDirectory = evidenceRoot => path.join(evidenceRoot, "review-sessions");
export function reviewSessionStore(evidenceRoot, { pinsFile = null, base, contractDigest }, { hostVerification = false } = {}) {
  if (!/^[a-f0-9]{40}$/.test(base ?? "") || typeof contractDigest !== "string") {
    throw new Error("review session store needs base and contract digest");
  }
  const disabled = {
    enabled: false,
    directory: null,
    file: null,
    get: () => null,
    put: () => {},
    delete: () => {},
    clear: () => {},
  };
  if (hostVerification) return disabled;
  const scopeKey = digest({ pinsFile: pinsFile ?? null, base, contractDigest });
  const rootDir = reviewSessionsDirectory(evidenceRoot);
  const directory = path.join(rootDir, scopeKey);
  const file = path.join(directory, "sessions.json");
  const binding = { pinsFile: pinsFile ?? null, base, contractDigest };
  const ensureDir = () => {
    const rootStat = lstat(rootDir);
    if (rootStat && (!rootStat.isDirectory() || rootStat.isSymbolicLink())) fs.rmSync(rootDir, { recursive: true, force: true });
    fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    const dirStat = lstat(directory);
    if (dirStat && (!dirStat.isDirectory() || dirStat.isSymbolicLink())) fs.rmSync(directory, { recursive: true, force: true });
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  };
  const readState = () => {
    try {
      const st = lstat(file);
      if (!st?.isFile()) return {};
      const data = readJson(file);
      if (data && canonical({ pinsFile: data.pinsFile ?? null, base: data.base, contractDigest: data.contractDigest }) === canonical(binding) &&
          data.roles && typeof data.roles === "object" && !Array.isArray(data.roles)) {
        return { ...data.roles };
      }
    } catch {}
    return {};
  };
  const writeState = roles => {
    ensureDir();
    atomicJson(file, { ...binding, roles });
  };
  return {
    enabled: true,
    directory,
    file,
    get(role) {
      const roles = readState();
      const entry = roles[role];
      return entry && typeof entry === "object" && typeof entry.sessionId === "string" && entry.sessionId.trim() ? entry : null;
    },
    put(role, entry) {
      if (!role || !entry || typeof entry.sessionId !== "string" || !entry.sessionId.trim()) return;
      const roles = readState();
      if (roles[role]?.sessionId !== entry.sessionId) dropCodexSession(roles[role]);
      roles[role] = { ...entry, updatedAt: new Date().toISOString() };
      writeState(roles);
    },
    delete(role) {
      const roles = readState();
      if (!Object.hasOwn(roles, role)) return;
      dropCodexSession(roles[role]);
      delete roles[role];
      writeState(roles);
    },
    clear() {
      dropCodexSessions({ roles: readState() });
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

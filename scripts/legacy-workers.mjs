// Read-only helpers for inspecting legacy worker registry entries and death records left on disk.
import fs from "node:fs";
import path from "node:path";
import { currentBootUuid, processStart, processStartEpoch, readJson } from "./runtime.mjs";

const BOOT_UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

export function readRegistrySafe(root) {
  const file = path.join(root, "workers.json");
  return fs.existsSync(file) ? readJson(file) : {};
}

export function sameStart(a, b) {
  return typeof a === "string" && typeof b === "string" &&
    a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
}

export function isStopRequested(entry) {
  const mark = entry?.stopRequested;
  if (
    !mark ||
    typeof mark !== "object" ||
    Array.isArray(mark) ||
    typeof mark.at !== "string" ||
    !mark.at.trim()
  ) {
    return false;
  }
  if (mark.pid != null && entry?.pid != null && mark.pid !== entry.pid) return false;
  if (mark.bootUuid != null && entry?.bootUuid != null && mark.bootUuid !== entry.bootUuid) return false;
  if (
    Number.isFinite(mark.procStartEpoch) &&
    Number.isFinite(entry?.procStartEpoch) &&
    Math.abs(mark.procStartEpoch - entry.procStartEpoch) > 1
  ) {
    return false;
  }
  if (mark.procStart != null && entry?.procStart != null && !sameStart(mark.procStart, entry.procStart)) {
    return false;
  }
  return true;
}

export function visibleState(entry) {
  if (entry?.visible !== true) return null;
  return isStopRequested(entry) ? "stopped" : "live";
}

export function isLiveRegisteredWorker(entry, {
  kill = process.kill,
  readEpoch = processStartEpoch,
  readStart = processStart,
  readBootUuid = currentBootUuid,
} = {}) {
  const visible = visibleState(entry);
  if (visible) return visible === "live";
  if (!entry || !Number.isInteger(entry.pid) || entry.pid <= 0) return false;
  if (typeof entry.bootUuid === "string" && BOOT_UUID_RE.test(entry.bootUuid)) {
    const currentBoot = readBootUuid();
    if (typeof currentBoot === "string" && BOOT_UUID_RE.test(currentBoot) && entry.bootUuid !== currentBoot) return false;
  }
  try { kill(entry.pid, 0); }
  catch (error) { if (error.code !== "EPERM") return false; }
  if (Number.isFinite(entry.procStartEpoch)) {
    const currentEpoch = readEpoch(entry.pid);
    if (Number.isFinite(currentEpoch)) return currentEpoch === entry.procStartEpoch;
    try { kill(entry.pid, 0); return true; }
    catch (error) { return error.code === "EPERM"; }
  }
  if (entry.procStart) {
    const currentStart = readStart(entry.pid);
    if (currentStart && currentStart !== entry.procStart) return false;
  }
  return true;
}

export function readLegacyWorkerDeaths(root, issue, attempt) {
  const file = path.join(root, "dispatch", `${issue}-a${attempt}`, "worker-deaths.json");
  return fs.existsSync(file) ? readJson(file) : [];
}

// Legacy Codex config.toml parse failure before thread.started (read-only).
export function configParseDeath(log) {
  try {
    const stderr = fs.readFileSync(log.replace(/\.jsonl$/, ".stderr.log"), "utf8");
    if (!/Error loading config\.toml/.test(stderr)) return false;
    return !fs.readFileSync(log, "utf8").split("\n").some(line => {
      try { return JSON.parse(line).type === "thread.started"; } catch { return false; }
    });
  } catch { return false; }
}

#!/usr/bin/env node
// MONO-847: intentional stop of a registered worker. Writes stopRequested {at, reason, by}
// to workers.json, reads it back to confirm durability, and only then signals the worker's
// detached process group (verified by pid + start time). Refuses without a registry entry.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { atomicJson, isMain, processGroupOf, processTable, readJson, withLock } from "../runtime.mjs";
import { commandFlags, allowedFlags } from "./command-state.mjs";
import { updateRegistryFiles } from "./launch.mjs";
import { groupState, probeGroupState } from "./retire.mjs";

const KEY = /^[A-Z][A-Z0-9]*-\d+$/u;

export class StopError extends Error {}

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

function stopWaits(options = {}) {
  const envMs = Number(process.env.MONO_STOP_WAIT_MS);
  const fallback = Number.isFinite(envMs) && envMs >= 0 ? { graceMs: envMs, killMs: envMs } : { graceMs: 3000, killMs: 5000 };
  return {
    graceMs: options.graceMs ?? fallback.graceMs,
    killMs: options.killMs ?? fallback.killMs,
  };
}

const waitUntil = async (done, ms) => {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return true;
};

// Write stopRequested {at, reason, by} atomically and read workers.json back before returning.
export function stampStopRequested(root, issue, {
  reason,
  by = "orchestrator",
  at = new Date().toISOString(),
  expectedAttempt = null,
  reuseExisting = false,
} = {}) {
  if (!path.isAbsolute(root ?? "")) throw new StopError("absolute --root required");
  if (!KEY.test(issue ?? "")) throw new StopError("valid Issue key required");
  if (typeof reason !== "string" || !reason.trim()) throw new StopError("non-empty --reason required");
  if (typeof by !== "string" || !by.trim()) throw new StopError("non-empty --by required");
  const registryFile = path.join(root, "workers.json");
  return updateRegistryFiles(root, () => {
    if (!fs.existsSync(registryFile)) {
      throw new StopError(`${issue} is not in workers.json (${registryFile} missing); no signal sent`);
    }
    const registry = readJson(registryFile);
    if (!registry || typeof registry !== "object" || Array.isArray(registry) || !Object.hasOwn(registry, issue)) {
      throw new StopError(`${issue} is not in workers.json; no signal sent`);
    }
    const current = registry[issue];
    if (expectedAttempt !== null && current?.attempt !== expectedAttempt) {
      throw new StopError(`${issue} attempt mismatch (expected a${expectedAttempt}, found a${current?.attempt ?? "none"}); no signal sent`);
    }
    if (reuseExisting && isStopRequested(current)) {
      return { entry: current, stopRequested: current.stopRequested };
    }
    const stopRequested = {
      at,
      reason: reason.trim(),
      by: by.trim(),
      ...(current?.pid !== undefined ? { pid: current.pid } : {}),
      ...(current?.procStart !== undefined ? { procStart: current.procStart } : {}),
      ...(current?.procStartEpoch !== undefined ? { procStartEpoch: current.procStartEpoch } : {}),
      ...(current?.bootUuid !== undefined ? { bootUuid: current.bootUuid } : {}),
    };
    registry[issue] = { ...current, stopRequested };
    atomicJson(registryFile, registry);

    // Read back from disk and verify exact marker before caller sends any signal.
    const verifiedRegistry = readJson(registryFile);
    const verifiedEntry = verifiedRegistry?.[issue];
    const saved = verifiedEntry?.stopRequested;
    if (
      !saved ||
      saved.at !== stopRequested.at ||
      saved.reason !== stopRequested.reason ||
      saved.by !== stopRequested.by ||
      saved.pid !== stopRequested.pid ||
      saved.procStart !== stopRequested.procStart
    ) {
      throw new StopError(`stopRequested read-back failed for ${issue}; no signal sent`);
    }
    return { entry: verifiedEntry, stopRequested: saved };
  });
}

export async function stopWorkerGroup(entry, {
  readProcessTable = processTable,
  kill = process.kill,
  selfPid = process.pid,
  selfGroup = processGroupOf(process.pid),
  graceMs,
  killMs,
} = {}) {
  const pid = entry?.pid;
  const group = entry?.processGroup ?? pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { stopped: true, alreadyStopped: true, signalled: false };
  }
  if (!Number.isSafeInteger(group) || group <= 0) {
    throw new StopError(`worker ${pid}: process group unavailable`);
  }
  if (pid === selfPid || group === selfGroup) {
    throw new StopError(`refusing to signal own process group ${group}`);
  }
  const record = {
    pid,
    group,
    procStart: entry.procStart ?? null,
    procStartEpoch: entry.procStartEpoch ?? null,
    bootUuid: entry.bootUuid ?? null,
  };
  const useLightProbe = readProcessTable === processTable;
  const checkState = () => {
    try { return useLightProbe ? probeGroupState(record) : groupState(record, readProcessTable()); }
    catch (error) { throw new StopError(`process table unavailable: ${error.message}`); }
  };
  const initial = checkState();
  if (initial === "stopped") return { stopped: true, alreadyStopped: true, signalled: false };
  if (initial !== "live") {
    throw new StopError(`worker ${pid} (group ${group}): identity not confirmed; no signal sent`);
  }
  const { graceMs: gMs, killMs: kMs } = stopWaits({ graceMs, killMs });
  let signalled = false;
  for (const [index, signal] of ["SIGTERM", "SIGKILL"].entries()) {
    const state = checkState();
    if (state === "stopped") return { stopped: true, alreadyStopped: false, signalled };
    if (state !== "live") {
      throw new StopError(`worker ${pid} (group ${group}): identity not confirmed before ${signal}`);
    }
    try {
      kill(-group, signal);
      signalled = true;
    } catch (error) {
      if (!["ESRCH", "EPERM"].includes(error.code)) throw error;
    }
    if (await waitUntil(() => checkState() === "stopped", index ? kMs : gMs)) {
      return { stopped: true, alreadyStopped: false, signalled };
    }
  }
  if (checkState() === "stopped") {
    return { stopped: true, alreadyStopped: false, signalled };
  }
  throw new StopError(`worker ${pid} (group ${group}) did not stop within the wait`);
}

export async function stopWorker({
  root,
  issue,
  reason,
  by = "orchestrator",
  at = new Date().toISOString(),
  readProcessTable = processTable,
  kill = process.kill,
  graceMs,
  killMs,
} = {}) {
  if (!path.isAbsolute(root ?? "")) throw new StopError("absolute --root required");
  if (!KEY.test(issue ?? "")) throw new StopError("valid Issue key required");
  if (typeof reason !== "string" || !reason.trim()) throw new StopError("non-empty --reason required");
  const lockFile = path.join(root, "launch.lock");
  return withLock(lockFile, async () => {
    const { entry, stopRequested } = stampStopRequested(root, issue, { reason, by, at });
    const outcome = await stopWorkerGroup(entry, { readProcessTable, kill, graceMs, killMs });
    return {
      issue,
      attempt: entry.attempt ?? null,
      pid: entry.pid ?? null,
      processGroup: entry.processGroup ?? entry.pid ?? null,
      stopRequested,
      ...outcome,
    };
  });
}

export function parseStopArgs(argv) {
  let positionalIssue = null;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--") && positionalIssue === null && (i === 0 || !argv[i - 1].startsWith("--"))) {
      positionalIssue = token;
      continue;
    }
    rest.push(token);
  }
  const flags = commandFlags(rest, ["json", "help"]);
  allowedFlags(flags, ["root", "issue", "reason", "by", "json", "help"]);
  if (flags.help) return { help: true };
  const issue = flags.issue ?? positionalIssue;
  if (!KEY.test(issue ?? "")) throw new Error("Issue key required (positional <ISSUE> or --issue <ISSUE>)");
  if (!path.isAbsolute(flags.root ?? "")) throw new Error("absolute --root required");
  if (typeof flags.reason !== "string" || !flags.reason.trim()) throw new Error("non-empty --reason required");
  return {
    root: flags.root,
    issue,
    reason: flags.reason.trim(),
    by: typeof flags.by === "string" && flags.by.trim() ? flags.by.trim() : "orchestrator",
    json: Boolean(flags.json),
  };
}

const USAGE =
  "Usage: stop.mjs <ISSUE> --root DIR --reason TEXT [--by WHO] [--json]\n" +
  "Stamps stopRequested {at, reason, by} in workers.json, reads it back, and stops the worker's process group.\n" +
  "Refuses without sending any signal when <ISSUE> is not registered in workers.json.";

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  try {
    const options = parseStopArgs(argv);
    if (options.help) {
      console.log(USAGE);
    } else {
      const result = await stopWorker(options);
      if (options.json) console.log(JSON.stringify(result, null, 2));
      else {
        const state = result.alreadyStopped ? "already stopped" : "stopped";
        console.log(`stop: ${result.issue} ${state} (reason: ${result.stopRequested.reason}, by: ${result.stopRequested.by})`);
      }
    }
  } catch (error) {
    console.error(`stop: ${error.message}`);
    process.exitCode = error instanceof StopError ? 2 : 1;
  }
}

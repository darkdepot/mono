#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import os from "node:os";
import { attemptState } from "./orchestrator/command-state.mjs";
import { requireCompatiblePack, packLayout, isMain, resolvedLocation, processTable } from "./runtime.mjs";
const CONTROL_STATES = new Set(["active", "draining", "idle"]);
export const BENCH_ROOT_PREFIX = "mono-bench-";

export function isBenchRoot(dir) {
  return typeof dir === "string" && path.basename(dir).startsWith(BENCH_ROOT_PREFIX);
}

function commandReferencesPath(command, targetPath) {
  if (typeof command !== "string" || !command || !targetPath) return false;
  const escaped = targetPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s="'])${escaped}(?:$|[\\s/"':])`).test(command);
}

function isBenchWatcherCommand(command, targets) {
  if (typeof command !== "string" || !/(?:^|[\s/"'])watch-workers\.mjs(?:$|[\s"'])/.test(command)) return false;
  const match = /(?:^|\s)--root(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(command);
  if (!match) return false;
  const rootArg = path.resolve(match[1] ?? match[2] ?? match[3]);
  let realRootArg = rootArg;
  try { realRootArg = fs.realpathSync(rootArg); } catch {}
  return targets.includes(rootArg) || targets.includes(realRootArg);
}

function identityLive(record, rows) {
  if (!record || typeof record !== "object") return false;
  if (!Number.isSafeInteger(record.pid) || record.pid <= 0) return true;
  if (rows.some(row => row.pid === record.pid && (!record.procStart || row.procStart === record.procStart))) return true;
  const reused = Boolean(record.procStart && rows.some(row => row.pid === record.pid && row.procStart && row.procStart !== record.procStart));
  if (!reused && rows.some(row => row.ppid === record.pid)) return true;
  if (Number.isSafeInteger(record.processGroup) && record.processGroup > 0 &&
      rows.some(row => row.group === record.processGroup && row.pid !== record.pid)) return true;
  if (record.gate && identityLive(record.gate, rows)) return true;
  if (Array.isArray(record.priorGates) && record.priorGates.some(item => identityLive(item, rows))) return true;
  return false;
}

// MONO-717: benchmark roots (`mono-bench-*`) count as active only when backed by a live
// non-watcher process, live worker/collector/gate/lock identity, or unreadable state (fail-closed).
export function inspectBenchRoot(benchDir, { processes = processTable } = {}) {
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

  const workersFile = path.join(resolved, "workers.json");
  if (fs.existsSync(workersFile)) {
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
  }

  for (const name of ["dispatch.lock", "launch.lock", "deploy.lock"]) {
    const lockFile = path.join(resolved, name);
    if (!fs.existsSync(lockFile)) continue;
    try {
      const holder = JSON.parse(fs.readFileSync(lockFile, "utf8"));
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

  const watchers = [];
  for (const row of rows) {
    if (row.pid === process.pid) continue;
    if (isBenchWatcherCommand(row.command, targets)) {
      watchers.push({ pid: row.pid, procStart: row.procStart ?? null });
      continue;
    }
    if (targets.some(target => commandReferencesPath(row.command, target)) ||
        worktrees.some(wt => commandReferencesPath(row.command, wt))) {
      return { active: true, reason: `live process ${row.pid}`, watchers: [] };
    }
  }
  return { active: false, reason: null, watchers };
}

export async function cleanupAbandonedBenchRoot(benchDir, {
  processes = processTable,
  kill = (pid, sig) => process.kill(pid, sig),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  stopTimeoutMs = 5_000,
} = {}) {
  if (!isBenchRoot(benchDir)) throw new Error(`not a mono-bench root: ${benchDir}`);
  const initial = inspectBenchRoot(benchDir, { processes });
  if (initial.active) return { cleaned: false, active: true, reason: initial.reason, stoppedWatchers: [] };
  if (initial.reason === "absent") return { cleaned: false, active: false, reason: "absent", stoppedWatchers: [] };

  const resolved = path.resolve(benchDir);
  let real = resolved;
  try { real = fs.realpathSync(resolved); } catch {}
  const targets = [...new Set([resolved, real])];
  const watcherAlive = watcher => {
    try {
      const rows = processes().filter(row => !row.state?.startsWith("Z"));
      return rows.some(row => row.pid === watcher.pid &&
        (!watcher.procStart || row.procStart === watcher.procStart) &&
        isBenchWatcherCommand(row.command, targets));
    } catch { return true; }
  };
  const stoppedWatchers = [];
  for (const watcher of initial.watchers) {
    for (const sig of ["SIGTERM", "SIGKILL"]) {
      if (!watcherAlive(watcher)) break;
      try { kill(watcher.pid, sig); }
      catch (error) { if (error.code !== "ESRCH") return { cleaned: false, active: true, reason: `cannot stop watcher ${watcher.pid}: ${error.message}`, stoppedWatchers }; }
      const deadline = Date.now() + (sig === "SIGTERM" ? stopTimeoutMs : 2_000);
      while (watcherAlive(watcher) && Date.now() < deadline) await sleep(50);
    }
    if (watcherAlive(watcher)) {
      return { cleaned: false, active: true, reason: `bench watcher ${watcher.pid} did not stop`, stoppedWatchers };
    }
    stoppedWatchers.push(watcher.pid);
  }

  // Re-verify before deleting in case a new benchmark started while stopping watchers.
  const finalCheck = inspectBenchRoot(benchDir, { processes });
  if (finalCheck.active) return { cleaned: false, active: true, reason: finalCheck.reason, stoppedWatchers };
  fs.rmSync(benchDir, { recursive: true, force: true });
  return { cleaned: true, active: false, reason: null, stoppedWatchers };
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
      const packRoot = entry.packRoot;
      const saved = resolvedLocation(packRoot);
      if ((saved === replaced || saved.startsWith(replaced + path.sep)) && attemptState(root, entry).state !== 'landed')
        blockers.push({ product: product.name, issue: entry.issue ?? key, attempt: entry.attempt, packRoot: saved });
    }
  }
  return { blockers, unknown };
}

function run(argv) {
  const command = argv[0];
  const options = parseOptions(argv.slice(1));
  if (command === 'version') {
    const value = packLayout(options['pack-root'] ? path.resolve(options['pack-root']) : undefined).identity();
    validateIdentity(value, 'installed identity'); console.log(value.packVersion); return;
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
  fail("usage: verify-pack-state.mjs <identity|version|before-update|quiescence> [options]");
}

if (isMain(import.meta.url)) try {
  run(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

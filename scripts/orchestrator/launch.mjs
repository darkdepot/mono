import { RESUME_RECONCILIATION, strandedByMove, workerDeaths, workerInstance } from "./worker-deaths.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { atomicJson, readJson, identity, requireCompatiblePack, syncDir, withLock, withLockSync, deliveryConfig, canonical, resolvedLocation, isSameOrAncestorPath, pathsOverlap, validateEvidenceGrants, digest, resolveModelRoutes, attemptModelConfig, workerTransportName, modelFamily, MODEL_CAUSE, workerDeathCause, processStart, processStartEpoch, currentBootUuid, packLayout, runtimePackRoot, hasOpenDescriptors, processTable, readProcessTempRootMarker } from "../runtime.mjs";
import { resolvePackSkillPath } from "../host-entry-core.mjs";
import { decisionRoots, evidenceStorage, implicitWorkerGrants, localGrantStamp, validateVerificationGrants, workerGrants } from "../decision-storage.mjs";
import { startGate, issuePasses, progressStop } from "../gate.mjs";
import crypto from "node:crypto";
import os from "node:os";
import { selectWorkerAttempt, spawnAgentParams, visibleState, workerTransport } from "../worker-transport.mjs";
import { effectivePins, attemptState, validateTaskChange, recordTaskChange, dropTaskChange, recordPendingTaskChange, confirmPendingTaskChange, dropPendingTaskChange, recordReviewRetry, dropReviewRetry, voidReviewRetry, attemptCapState, attemptLimitWarning, uncountedReason, uncountedAttempts, uncountedFile, retireState, verifyIssueOnlyOwner } from "./command-state.mjs";
import { ensureCollector } from "./collector.mjs";
import { hostRunsInProgress, settleRetiredHostRunsSync, inFlight, readLedger, issueSpentRounds } from "../review-rounds.mjs";
import { isMcpServerName, orchestrationTools } from "../settings.mjs";
import { validateWorktreeDelivery } from "./preapply.mjs";
import { deliveryTiming } from "./command-state.mjs";
import { RECHECK_ROUND, roundLimit, workerTiming } from "../timing.mjs";
import { enqueueIssueStarted } from "../linear-sync.mjs";
import { modelMismatch } from "../login-preflight.mjs";
import { attemptPersonalRoles } from "../model-profiles.mjs";

function deliverySkillNote(record, packRoot, dispatchText) {
  let saved = typeof record?.delivery_skill === "string" ? record.delivery_skill.trim() : "";
  if (!saved && typeof dispatchText === "string") {
    const section = dispatchText.split(/^## Среда запуска\r?\n/mu)[1]?.split(/^## /mu)[0] ?? "";
    saved = section.match(/^- Транспорт:[^\r\n|]+\|\s*Скилл доставки:\s*(.+?)(?:\s+\(|\r?$)/mu)?.[1]?.trim() ?? "";
  }
  if (!saved || !path.isAbsolute(saved) || fs.existsSync(saved)) return null;
  const root = resolvedLocation(path.resolve(packRoot));
  const rel = path.relative(root, resolvedLocation(path.resolve(saved)));
  const parts = !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.split(path.sep) : null;
  if (!parts || parts.length !== 3 || parts[0] !== "skills" || parts[2] !== "SKILL.md") return null;
  const { skillPath } = resolvePackSkillPath(path.resolve(packRoot), parts[1]);
  return skillPath ? `Скилл доставки теперь здесь: ${skillPath}` : null;
}

function releasePin(request) {
  if (!request.pins) return false;
  const bytes = fs.readFileSync(request.pins.file);
  if (crypto.createHash("sha256").update(bytes).digest("hex") !== request.pins.digest) throw new Error("dispatch pins digest mismatch");
  const release = JSON.parse(bytes).release;
  if (release !== undefined && typeof release !== "boolean") throw new Error("release pin must be boolean");
  return release ?? false;
}

// MONO-1090: Removed П5 Codex incompatibility block — tasks bind their own release side-by-side.
export function checkCodexCompatibility() {
  return { allowed: true };
}

const BOOT_UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
export const attemptLockFile = (root, issue) => path.join(root, "locks", `${issue}.lock`);
const isLockedError = error => error?.code === "ELOCKED" || /^operation locked:/u.test(error?.message ?? "");
export const TEMP_DIR_RE = /^mono-[A-Za-z0-9]{6}$/u;
export function isOwnedCanonicalDir(target) {
  if (typeof target !== "string" || !path.isAbsolute(target)) return false;
  let st;
  try { st = fs.lstatSync(target, { throwIfNoEntry: false }); } catch { return false; }
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
  try { return fs.realpathSync(target) === target; } catch { return false; }
}
function prepareAttemptTempDir(entry) {
  const existing = entry?.tempDir;
  if (typeof existing === "string" && TEMP_DIR_RE.test(path.basename(existing)) && isOwnedCanonicalDir(existing)) {
    return { tempDir: existing, created: false };
  }
  let dir = null;
  try {
    dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "mono-"));
    if (TEMP_DIR_RE.test(path.basename(dir)) && isOwnedCanonicalDir(dir)) return { tempDir: dir, created: true };
    fs.rmdirSync(dir);
  } catch {
    if (dir) { try { fs.rmdirSync(dir); } catch {} }
  }
  return { tempDir: null, created: false };
}
export const workersLockFile = root => path.join(root, "workers.lock");
export function readRegistrySafe(root) {
  const file = path.join(root, "workers.json");
  return fs.existsSync(file) ? readJson(file) : {};
}
export function updateRegistryFiles(root, action, options = {}) {
  return withLockSync(workersLockFile(root), action, { reclaimDead: true, waitMs: 30_000, ...options });
}
export function preapplyRollbackBody(preapplyLine) {
  return preapplyLine.startsWith("PREAPPLY ")
    ? `PREAPPLY_ROLLBACK ${preapplyLine.slice("PREAPPLY ".length)}`
    : `PREAPPLY_ROLLBACK ${preapplyLine}`;
}
export function appendLedgerLine(ledgerFile, payload) {
  const stamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const fd = fs.openSync(ledgerFile, "a");
  try { fs.writeSync(fd, Buffer.from(`- ${stamp} ${payload}\n`, "utf8")); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}
export function hasActivePreapplyLedger(ledgerFile, preapplyLine) {
  if (!preapplyLine || !fs.existsSync(ledgerFile)) return false;
  const rollbackLine = preapplyRollbackBody(preapplyLine);
  let active = false;
  for (const line of fs.readFileSync(ledgerFile, "utf8").split("\n")) {
    const match = /^-\s+\S+\s+(.+)$/u.exec(line.trim());
    if (!match) continue;
    if (match[1] === preapplyLine) active = true;
    else if (match[1] === rollbackLine || match[1] === `PREAPPLY_ROLLBACK ${preapplyLine}`) active = false;
  }
  return active;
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

function tempDirReferences(tempDir) {
  if (typeof tempDir !== "string" || !path.isAbsolute(tempDir)) return [];
  const names = new Set([path.resolve(tempDir)]);
  try { names.add(fs.realpathSync(tempDir)); } catch {}
  for (const name of [...names]) {
    if (name.startsWith("/private/")) names.add(name.slice("/private".length));
    else if (name.startsWith("/var/") || name.startsWith("/tmp/")) names.add("/private" + name);
    if (name.startsWith("/System/Volumes/Data/")) names.add(name.slice("/System/Volumes/Data".length));
  }
  return [...names].map(name => name.replace(/\/+$/u, "")).filter(Boolean);
}

export function pendingSpawnStatus(entry, {
  readBootUuid = currentBootUuid,
  readProcessTable = () => processTable({ commands: false, epochs: true }),
  checkOpenDescriptors = hasOpenDescriptors,
  checkTempRoot = readProcessTempRootMarker,
  kill = process.kill,
  ownPid = process.pid,
  ownUid = process.getuid?.() ?? null,
} = {}) {
  const pending = entry?.pendingSpawn;
  if (!pending || typeof pending !== "object" || Array.isArray(pending)) return { pending: false, dead: true };
  if (typeof pending.bootUuid === "string" && BOOT_UUID_RE.test(pending.bootUuid)) {
    const currentBoot = readBootUuid();
    if (typeof currentBoot === "string" && BOOT_UUID_RE.test(currentBoot) && pending.bootUuid !== currentBoot) {
      return { pending: true, dead: true, reason: "prior-boot" };
    }
  }
  const logFile = typeof pending.log === "string" && path.isAbsolute(pending.log)
    ? pending.log
    : (typeof entry.log === "string" && path.isAbsolute(entry.log) ? entry.log : null);
  const tempRefs = tempDirReferences(pending.tempDir ?? entry.tempDir);
  if (!logFile && !tempRefs.length) return { pending: true, dead: false, reason: "missing-probe-identity" };

  let rows;
  try { rows = readProcessTable(); }
  catch (error) { return { pending: true, dead: false, reason: "ps-unavailable", detail: error?.message ?? String(error), log: logFile }; }
  if (!Array.isArray(rows)) return { pending: true, dead: false, reason: "ps-unavailable", log: logFile };

  if (logFile) {
    const openRes = checkOpenDescriptors(logFile);
    if (!openRes?.ok) return { pending: true, dead: false, reason: "lsof-unavailable", log: logFile, detail: openRes?.error };
    if (openRes.open) return { pending: true, dead: false, reason: "log-open", log: logFile, pids: openRes.pids ?? [] };
  }

  if (tempRefs.length) {
    const byPid = new Map(rows.map(row => [row.pid, row]));
    const ancestors = new Set([ownPid]);
    for (let cursor = byPid.get(ownPid); cursor && cursor.ppid > 1 && !ancestors.has(cursor.ppid); cursor = byPid.get(cursor.ppid)) {
      ancestors.add(cursor.ppid);
    }
    const startedMs = Date.parse(pending.startedAt ?? "");
    const startThreshold = Number.isFinite(startedMs) ? Math.floor(startedMs / 1000) * 1000 - 2000 : null;
    for (const row of rows) {
      if (row.state?.startsWith("Z") || !Number.isSafeInteger(row.pid) || row.pid <= 1 || ancestors.has(row.pid)) continue;
      if (ownUid !== null && Number.isInteger(row.uid) && row.uid !== ownUid) continue;
      if (startThreshold !== null && Number.isFinite(row.procStartEpoch) && row.procStartEpoch < startThreshold) continue;
      const verdict = checkTempRoot(row, tempRefs);
      if (verdict === "matched") return { pending: true, dead: false, reason: "live-process", pid: row.pid, log: logFile };
      if (verdict === "unavailable") {
        let stillAlive = false;
        try { kill(row.pid, 0); stillAlive = true; }
        catch (error) { stillAlive = error?.code === "EPERM"; }
        if (stillAlive) return { pending: true, dead: false, reason: "unverified-process", pid: row.pid, log: logFile };
      }
    }
  }
  return { pending: true, dead: true, reason: "verified-absent" };
}

export function assertNoLivePendingSpawn(entry, options = {}) {
  const status = pendingSpawnStatus(entry, options);
  if (!status.pending || status.dead) return status;
  const attempt = entry?.pendingSpawn?.attempt ?? entry?.attempt ?? "?";
  const log = status.log ?? entry?.pendingSpawn?.log ?? entry?.log ?? "the attempt log";
  const prefix = `previous launch of ${entry?.issue ?? "issue"} a${attempt} was interrupted before the worker PID was recorded`;
  const hint = "wait for it to exit or stop that process, then retry dispatch, resume or retire";
  if (status.reason === "log-open") {
    const pids = status.pids?.length ? ` (PID ${status.pids.join(", ")})` : "";
    throw new Error(`${prefix}; live process${pids} still holds ${log} open — inspect the process and ${log}, ${hint}`);
  }
  if (status.reason === "live-process") {
    throw new Error(`${prefix}; live worker process PID ${status.pid} is still running — inspect PID ${status.pid} and ${log}, ${hint}`);
  }
  if (status.reason === "ps-unavailable") {
    throw new Error(`${prefix}; process table (ps) is unavailable (${status.detail ?? "error"}), so a live worker cannot be ruled out — restore ps, inspect ${log}, and ${hint}`);
  }
  if (status.reason === "lsof-unavailable") {
    throw new Error(`${prefix}; open-file check (lsof) failed for ${log} (${status.detail ?? "error"}), so a live worker cannot be ruled out — inspect running processes and ${log}, ${hint}`);
  }
  if (status.reason === "unverified-process") {
    throw new Error(`${prefix}; process PID ${status.pid} could not be verified — inspect PID ${status.pid} and ${log}, ${hint}`);
  }
  throw new Error(`${prefix}; pending launch record lacks log/tempDir identity to prove no worker is running — inspect running processes and ${log}, ${hint}`);
}

export function guard(root, resume = false, options = {}) {
  const controlFile = path.join(root, "control.json");
  if (!fs.existsSync(controlFile)) return;
  const control = readJson(controlFile);
  if (control.halt !== undefined && typeof control.halt !== "boolean") throw new Error("control.halt must be boolean");
  // halt: true always wins, regardless of any leftover operationId from an older installer.
  if (control.halt === true) {
    throw new Error("halt: new spawns and resumes are disabled; running workers are untouched");
  }
}
export async function checkWorkerRequest(request, role, budget) {
  if (!path.isAbsolute(request.root ?? "") || !/^[A-Z][A-Z0-9]*-\d+$/.test(request.issue)) throw new Error("root/issue required");
  const { hostKind, processBudget } = await import('../workbench-host.mjs');
  budget ??= processBudget();
  if (hostKind(role, budget) === 'workbench') {
    const { checkWorkbenchState } = await import('../workbench.mjs');
    checkWorkbenchState(request, role, undefined, budget);
    if (role === 'resume') return entry => checkWorkbenchState(request, role, entry, budget);
  }
}
function deliveryLaunch(request) {
  const profile = request.profile ?? "full";
  if (!["short", "full"].includes(profile)) throw new Error("invalid profile");
  if (profile === "short" && (!["tiny", "standard"].includes(request.risk) || request.critical !== null ||
      request.afk !== true || request.openDecisions !== 0)) throw new Error("short requires tiny/standard, critical null, afk true and openDecisions 0");
  const pins = request.pins ?? null;
  if (pins !== null && (!path.isAbsolute(pins.file ?? "") || !/^[a-f0-9]{64}$/.test(pins.digest ?? "") ||
      crypto.createHash("sha256").update(fs.readFileSync(pins.file)).digest("hex") !== pins.digest)) throw new Error("dispatch pins digest mismatch");
  if (pins === null && profile === "short") throw new Error("dispatch pins required for short");
  return { profile, pins };
}
// Recorded routes carry their own personal roles; only a new attempt names them beside the request.
const personalRoles = request => (request.modelRoutes ?? request).personalRoles;
// A request without recorded routes is a new attempt: it reads the live profile here, as dispatch does.
export const withLiveProfile = request => request.modelRoutes ? request : { ...request, personalRoles: attemptPersonalRoles(request.role) };
function selectedTransport(request, allowPinnedConflict = false) {
  const choices = request.modelRoutes ? request.modelRoutes.choices === true : true;
  const { config, transport, personalWorker } = attemptModelConfig(request.worktree, request.base, { choices, personalRoles: personalRoles(request), packRoot: request.packRoot });
  const attempt = selectWorkerAttempt(config, request.role, { packRoot: request.packRoot, allowPinnedConflict, transport, personalWorker });
  // The request may still name the product's own transport, which yields to the profile's family.
  const yields = () => {
    const product = attemptModelConfig(request.worktree, request.base, { choices, packRoot: request.packRoot });
    return request.transport === workerTransportName(product.config, request.role, { packRoot: request.packRoot, transport: product.transport });
  };
  if (request.transport !== undefined && request.transport !== attempt.transport.transport && !(personalWorker && yields()))
    throw new Error('request transport conflicts with immutable BASE config');
  return attempt;
}
export function resolveWorkerPins(request) {
  // Read-only validation of an existing attempt must reproduce its recorded route.
  return workerPins(request, selectedTransport(request, Boolean(request.modelRoutes)), request.modelRoutes?.roles);
}
function workerPins(request, { transport, role }, pinnedRoles) {
  // A dispatch prepared before the review roles were pinned keeps its legacy reviewer pin.
  const legacyReviewer = Object.hasOwn(request.modelRoutes?.roles ?? {}, 'autoreview');
  // A dispatch prepared before the choices file joined the pins keeps the main-file rule it was prepared with.
  const choices = request.modelRoutes ? request.modelRoutes.choices === true : true;
  const workerTransport = request.modelRoutes ? request.modelRoutes.workerTransport : transport.transport;
  if (workerTransport !== undefined && workerTransport !== transport.transport) throw new Error('dispatch model route transport mismatch');
  const modelRoutes = resolveModelRoutes(request.worktree, request.base, role, {
    packRoot: request.packRoot, legacyReviewer, choices, workerTransport, personalRoles: personalRoles(request), pinnedRoute: pinnedRoles?.[role],
  });
  const route = modelRoutes.roles[role];
  if (!request.modelRoutes) for (const [name, chosen] of Object.entries(modelRoutes.roles)) {
    const policyRole = name === 'worker-claude' ? 'worker-default' : name;
    const mismatch = Object.hasOwn(personalRoles(request) ?? {}, policyRole) && modelMismatch(policyRole, chosen);
    if (mismatch) throw new Error(mismatch);
  }
  if (transport.transport === 'codex-cli' && route.engine !== 'codex')
    throw new Error(`${role} (${route.model}): codex-cli requires a Codex route`);
  if (request.modelRoutes && canonical(request.modelRoutes) !== canonical(modelRoutes)) throw new Error('dispatch model route fingerprint mismatch');
  return modelRoutes;
}

export function workerEnvironment(route, source = process.env) {
  return workerTransport("codex-cli").environment(route, source);
}

function appendLog(file, event) {
  const fd = fs.openSync(file, "a", 0o600);
  try { fs.writeSync(fd, JSON.stringify(event) + "\n"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  syncDir(path.dirname(file));
}
function gitGrants(worktree) {
  return [["--absolute-git-dir"], ["--path-format=absolute", "--git-common-dir"]].map(args => {
    const directory = worktreeGit(worktree, args);
    if (!path.isAbsolute(directory)) throw new Error("Git directory must be absolute");
    return fs.realpathSync(directory);
  });
}
// Before login probes, locks or preparation. workerGrants checks the complete
// effective set again under the launch lock, including newly created Git dirs.
export function checkWorkerVolumes(entry, root) {
  if (process.platform !== 'darwin') return;
  const grants = [
    entry.worktree,
    path.join(root, 'reports'),
    entry.writable_roots,
    entry.workerWritableRoots,
    implicitWorkerGrants(entry.transport),
  ].flat();
  validateVerificationGrants(grants.filter(value => typeof value === 'string' && path.isAbsolute(value)));
  if (entry.worktree && fs.existsSync(path.join(entry.worktree, '.git')))
    validateVerificationGrants(gitGrants(entry.worktree));
}
function effectiveGrants(entry, root, extraWritable = [], pins = entry.workerWritableRoots) {
  if (!Array.isArray(extraWritable) || !Array.isArray(pins)) throw new Error("complete dispatch workerWritableRoots required");
  const gitDirs = gitGrants(entry.worktree);
  const normalize = values => [...new Set(values.map(resolvedLocation))].sort();
  const roots = normalize([entry.worktree, path.join(root, "reports"), ...gitDirs, ...entry.writable_roots, ...extraWritable]);
  evidenceStorage(entry.evidenceRoot, roots, entry.transport);
  decisionRoots(roots);
  const controlRoot = resolvedLocation(root), mailbox = resolvedLocation(path.join(root, "reports"));
  for (const grant of roots) {
    if (pathsOverlap(grant, controlRoot) && !isSameOrAncestorPath(mailbox, grant))
      throw new Error("only reports may be worker-writable within orchestrator root");
  }
  workerGrants(root, { proposed: roots, transport: entry.transport });
  const packRoot = entry.packRoot;
  const skills = entry.skillsRoot;
  validateEvidenceGrants(packRoot, roots, packRoot !== skills ? "packRoot" : "installed skillsRoot");
  validateEvidenceGrants(skills, roots, "installed skillsRoot");
  if (canonical(roots) !== canonical(normalize(pins))) throw new Error("effective write grants differ from dispatch workerWritableRoots");
  if (entry.transport === "claude-cli" &&
      canonical(roots) !== canonical(normalize(entry.pins ? effectivePins(entry).workerWritableRoots : entry.workerWritableRoots)))
    throw new Error("effective write grants differ from immutable attempt pins");
  workerTransport(entry.transport)?.validateGrants?.(roots);
  return roots;
}
function worktreeGit(worktree, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" });
  try {
    return execFileSync("git", ["rev-parse", ...args], { cwd: worktree, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    throw new Error(`Cannot read worktree Git ${args.join(" ")}: ${error.message}`);
  }
}
async function launchTransport(root, entry, prompt, resume, lifecycle = {}) {
  if (entry.visible) {
    // The same registration, no process: the orchestrator delivers the text through Workbench.
    entry.last_activity_at = new Date().toISOString();
    try { lifecycle.beforeSpawn?.(); }
    catch (error) { lifecycle.onRefusal?.(); throw error; }
    return { message: prompt };
  }
  const registryPath = path.join(root, "workers.json");
  const readRegistry = () => readRegistrySafe(root);
  const roots = lifecycle.validatedRoots ?? effectiveGrants(entry, root);
  const transport = workerTransport(entry.transport) ?? workerTransport("codex-cli");
  const invocationOptions = { reportsDir: path.join(root, "reports"), roots, prompt, resume };
  const env = transport.environment(entry.modelRoutes?.roles[entry.model_policy.role], process.env);
  const invocation = transport.invocation(entry, invocationOptions);
  guard(root, resume);
  const logOffset = fs.statSync(entry.log).size;
  const stderrLog = entry.log.replace(/\.jsonl$/, ".stderr.log");
  const stderrOffset = fs.statSync(stderrLog, { throwIfNoEntry: false })?.size ?? 0;
  const piped = invocation.stdin !== undefined;
  const stdout = piped ? null : fs.openSync(entry.log, "a"), stderr = piped ? null : fs.openSync(stderrLog, "a", 0o600);
  let child, spawned = false, tempDir = null, createdTempDir = false;
  try {
    const command = piped ? process.execPath : invocation.command;
    const args = piped ? [path.join(entry.packRoot, transport.journalRunner), entry.log,
      stderrLog, invocation.command, ...invocation.args] : invocation.args;
    guard(root, resume);
    ({ tempDir, created: createdTempDir } = prepareAttemptTempDir(entry));
    if (tempDir) entry.tempDir = tempDir;
    else delete entry.tempDir;
    const preSpawnBootUuid = currentBootUuid();
    entry.pendingSpawn = {
      attempt: entry.attempt,
      kind: resume ? "resume" : "spawn",
      startedAt: new Date().toISOString(),
      ...(preSpawnBootUuid ? { bootUuid: preSpawnBootUuid } : {}),
      ...(tempDir ? { tempDir } : {}),
      ...(entry.log ? { log: entry.log } : {}),
    };
    if (resume) {
      entry.pid = null;
      delete entry.procStart;
      delete entry.procStartEpoch;
    }
    const options = { cwd: entry.worktree, detached: true,
      stdio: piped ? ["pipe", "ignore", "ignore"] : ["ignore", stdout, stderr],
      env: { ...env,
        ...(tempDir ? { TMPDIR: tempDir, TMP: tempDir, TEMP: tempDir } : {}),
        ...(entry.packRoot ? { MONO_BOUND_PACK_ROOT: entry.packRoot } : {}),
        ...(piped ? { MONO_WORKER_JOURNAL_IDENTITY: JSON.stringify({ issue: entry.issue, attempt: entry.attempt, thread_id: entry.thread_id }) } : {}) } };
    lifecycle.beforeSpawn?.({ spawned: false });
    guard(root, resume);
    child = spawn(command, args, options);
    await new Promise((resolve, reject) => { child.once("spawn", () => { spawned = true; resolve(); }); child.once("error", reject); });
    if (piped) {
      child.stdin.on("error", error => { if (error.code !== "EPIPE") child.kill("SIGTERM"); });
      child.stdin.end(invocation.stdin);
    }
  } catch (error) {
    if (!spawned) {
      if (createdTempDir && tempDir) { try { fs.rmdirSync(tempDir); } catch {} }
      lifecycle.onRefusal?.();
    }
    throw error;
  } finally { if (stdout !== null) fs.closeSync(stdout); if (stderr !== null) fs.closeSync(stderr); }
  child.unref();
  const procStart = processStart(child.pid);
  const procStartEpoch = processStartEpoch(child.pid);
  const bootUuid = currentBootUuid();
  let haltedAfterSpawn = null;
  const pendingResume = updateRegistryFiles(root, () => {
    try { guard(root, resume); }
    catch (error) { haltedAfterSpawn = error.message; }
    const registry = readRegistry();
    registry[entry.issue].pid = child.pid; registry[entry.issue].last_activity_at = new Date().toISOString();
    if (transport.assertStopped) registry[entry.issue].processGroup = child.pid;
    registry[entry.issue].procStart = procStart;
    registry[entry.issue].procStartEpoch = procStartEpoch;
    if (bootUuid) registry[entry.issue].bootUuid = bootUuid;
    delete registry[entry.issue].pendingSpawn;
    Object.assign(registry[entry.issue], { logOffset, stderrOffset });
    const pending = resume && entry.thread_id
      ? { pid: child.pid, thread_id: entry.thread_id, registeredAt: registry[entry.issue].last_activity_at, logOffset }
      : null;
    if (pending && !transport.verifyIdentity) registry[entry.issue].last_resume = pending;
    if (resume && entry.thread_id && !transport.startupEvent && !transport.verifyIdentity &&
        registry[entry.issue].startup?.status === "refused") {
      delete registry[entry.issue].startup;
    }
    atomicJson(registryPath, registry);
    return pending;
  }, lifecycle.postSpawnRegistryLockOptions);
  if (haltedAfterSpawn) {
    appendLedgerLine(path.join(root, "ledger.md"),
      `HALT_AFTER_SPAWN ${entry.issue} a${entry.attempt} pid=${child.pid}: ${haltedAfterSpawn}; worker registered and kept running`);
  }
  delete entry.pendingSpawn;
  return { pid: child.pid, thread_id: entry.thread_id, procStart, logOffset, stderrOffset,
    ...(pendingResume && transport.verifyIdentity ? { pendingResume } : {}) };
}
function markClaudeReady(entry, identity) {
  entry.model_launch.actual_model = identity.model;
  entry.model_launch.evidence = "claude-cli init identity and first successful assistant response";
  entry.startup = { status: "ready", identity, first_response: true };
}

async function waitForThread(root, entry, pid, launchedStart, logOffset = 0, register = true, { pendingResume = null, onConfirmed = null } = {}) {
  const registryPath = path.join(root, "workers.json");
  const transport = workerTransport(entry.transport);
  const deadline = Date.now() + (transport.startupTimeoutMs ?? 120_000);
  let offset = logOffset, pending = Buffer.alloc(0), threadId = null, exited = false;
  const state = {};
  while (Date.now() < deadline) {
    const fd = fs.openSync(entry.log, "r"); const buffer = Buffer.alloc(1024 * 1024); let size;
    try {
      if (fs.fstatSync(fd).size < offset) { offset = 0; pending = Buffer.alloc(0); }
      size = fs.readSync(fd, buffer, 0, buffer.length, offset); offset += size;
    } finally { fs.closeSync(fd); }
    pending = Buffer.concat([pending, buffer.subarray(0, size)]);
    let newline;
    while ((newline = pending.indexOf(10)) !== -1) {
      const line = pending.subarray(0, newline).toString("utf8"); pending = pending.subarray(newline + 1);
      let event; try { event = JSON.parse(line); } catch { continue; }
      if (transport.startupEvent) {
        try {
          const confirmed = transport.startupEvent(event, { ...entry, pid }, state);
          if (confirmed || (!register && state.identity && state.procStart)) threadId = state.identity.thread_id;
        }
        catch (error) { error.observedIdentity = state.identity; throw error; }
      } else {
        const observed = transport.startIdentity(event);
        if (observed) {
          try { transport.verifyIdentity?.(observed, entry); }
          catch (error) { error.observedIdentity = observed; throw error; }
          threadId = observed.thread_id; state.identity = observed;
        }
      }
    }
    if (threadId) {
      if (!register) {
        if (launchedStart && state.procStart !== launchedStart)
          throw new Error("startup journal process differs from live writer");
        return { procStart: state.procStart };
      }
      try {
        return await withLock(attemptLockFile(root, entry.issue), () => updateRegistryFiles(root, () => {
          const current = readRegistrySafe(root), writer = current[entry.issue];
          if (!writer || writer.attempt !== entry.attempt || writer.pid !== pid ||
              (writer.thread_id && writer.thread_id !== threadId)) throw new Error("startup writer changed before thread registration");
          const currentStart = processStart(pid);
          if (launchedStart && currentStart && currentStart !== launchedStart) throw new Error("startup writer process changed before thread registration");
          if (state.procStart && (currentStart ?? launchedStart) && state.procStart !== (currentStart ?? launchedStart))
            throw new Error("startup journal process differs from live writer");
          writer.thread_id = threadId; writer.procStart = currentStart ?? launchedStart ?? state.procStart;
          if (!Number.isFinite(writer.procStartEpoch)) {
            const currentEpoch = processStartEpoch(pid);
            if (Number.isFinite(currentEpoch)) writer.procStartEpoch = currentEpoch;
          }
          if (!writer.bootUuid) {
            const currentBoot = currentBootUuid();
            if (currentBoot) writer.bootUuid = currentBoot;
          }
          if (transport.waitingPhase && !writer.procStart) throw new Error("managed worker process start unavailable; inspect retained attempt");
          if (transport.startupEvent) markClaudeReady(writer, state.identity);
          else {
            if (state.identity?.model) {
              writer.model_launch.actual_model = state.identity.model;
              writer.model_launch.evidence = `${transport.transport} init identity`;
            }
            if (transport.verifyIdentity) writer.startup = { status: "ready", pid, logOffset, identity: state.identity };
            else if (writer.startup?.status === "refused") delete writer.startup;
          }
          if (pendingResume) writer.last_resume = pendingResume;
          onConfirmed?.();
          atomicJson(registryPath, current);
          return { pid, thread_id: threadId };
        }), { reclaim: true });
      } catch (error) { if (!isLockedError(error)) throw error; }
    } else {
      if (exited) {
        if (transport.startupEvent) throw new Error(state.identity ? "Claude startup missing first successful response; inspect retained logs and retry"
          : "Claude startup missing identity; inspect retained logs and retry");
        throw new Error("spawn-fail: process " + pid + " exited before thread.started; attempt retained");
      }
      try { process.kill(pid, 0); } catch { exited = true; continue; }
    }
    await new Promise(resolve => setTimeout(resolve, transport.startupEvent || transport.verifyIdentity ? 50 : 1000));
  }
  throw new Error(transport.startupEvent ? state.identity
    ? "Claude startup missing first successful response in startup window; inspect retained logs and retry"
    : "Claude startup missing identity in startup window; inspect retained logs and retry"
    : "spawn-fail: no thread.started within 120 seconds; inspect retained attempt and pid " + pid);
}
async function confirmStartup(root, entry, launched, options) {
  try {
    return await waitForThread(root, entry, launched.pid, launched.procStart, launched.logOffset, true,
      { pendingResume: launched.pendingResume ?? null, onConfirmed: options?.onConfirmed ?? null });
  }
  catch (error) {
    if (workerDeathCause(entry.log, undefined, launched) === MODEL_CAUSE)
      error.message = `model-unavailable: ${entry.model_policy.role} (${entry.model}): the CLI refused the requested model; see the attempt log`;
    const transport = workerTransport(entry.transport);
    if (transport?.startupEvent || transport?.verifyIdentity) {
      try { process.kill(launched.pid, "SIGTERM"); } catch (cause) { if (cause.code !== "ESRCH") throw cause; }
      const recordRefusal = () => withLock(attemptLockFile(root, entry.issue), () => updateRegistryFiles(root, () => {
        const file = path.join(root, "workers.json"), registry = readRegistrySafe(root);
        if (registry[entry.issue]?.attempt === entry.attempt && registry[entry.issue].pid === launched.pid) {
          registry[entry.issue].startup = {
            status: "refused",
            ...(transport.verifyIdentity ? { pid: launched.pid, logOffset: launched.logOffset } : {}),
            reason: error.message,
            identity: error.observedIdentity ?? null,
          };
          registry[entry.issue].model_launch.actual_model = error.observedIdentity?.model ?? null;
          atomicJson(file, registry);
          try { options?.onRefused?.(); }
          catch (cleanup) {
            const wrapped = new Error(`${error.message}; pending task change cleanup failed (${cleanup.message})`);
            wrapped.refusalCleanup = true;
            throw wrapped;
          }
        }
      }), { reclaim: true });
      if (transport.verifyIdentity) {
        for (let attempt = 1; ; attempt++) {
          try { await recordRefusal(); break; }
          catch (lockError) {
            if (lockError.refusalCleanup || !isLockedError(lockError) || attempt >= 20) throw lockError;
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        }
      } else {
        await recordRefusal();
      }
    }
    throw error;
  }
}
function checkReleaseAvailability(root, registry, issue) {
  const existing = Object.values(registry).find(entry => entry.issue !== issue && entry.pins &&
    effectivePins(entry).release === true && attemptState(root, entry).state === "active");
  if (existing) throw new Error(`release task already registered: ${existing.issue}; retire it before another release`);
}
export function approachChange(value) {
  if (value !== undefined && (!value || Object.keys(value).sort().join() !== "changed,reason" || value.changed !== true ||
      typeof value.reason !== "string" || !value.reason.trim() || value.reason.length > 300 || /[\r\n]/.test(value.reason)))
    throw new Error("approach must be {changed: true, reason} with a one-line reason of at most 300 characters");
}
export function checkSpawnAvailability(request) {
  guard(request.root);
  const file = path.join(request.root, "workers.json"), registry = readRegistrySafe(request.root);
  const existing = registry[request.issue];
  assertNoLivePendingSpawn(existing);
  if (isLiveRegisteredWorker(existing))
    throw new Error("Issue already registered; live worker is still running");
  if (releasePin(request)) checkReleaseAvailability(request.root, registry, request.issue);
  const attemptsFile = path.join(request.root, "attempts.json");
  const attempts = fs.existsSync(attemptsFile) ? readJson(attemptsFile) : {};
  const attemptsUsed = attempts[request.issue] ?? 0;
  if (!Number.isInteger(attemptsUsed) || attemptsUsed < 0) throw new Error("invalid attempt registry");
  const used = Math.max(attemptsUsed, Number.isInteger(existing?.attempt) ? existing.attempt : 0);
  if (unresolvedStartup(request.root, request.issue, used + 1)) throw new Error("a refused Claude startup group is unverified; reconcile its process group and retained log before retry");
  if (request.attempt !== undefined && request.attempt !== used + 1) throw new Error('stale dispatch attempt');
  if (existing?.pins?.digest && request.pins?.digest && existing.pins.digest === request.pins.digest)
    throw new Error('duplicate dispatch request: already launched');
  const cap = attemptCapState(request.root, request.issue);
  approachChange(request.approach);
  const uncounted = uncountedReason(request.root, request.issue, used, request.approach);
  const stop = progressStop(issuePasses(request.root, request.issue, used));
  const warnings = [attemptLimitWarning(cap), stop && `warning: progressStop: ${stop}`].filter(Boolean);
  return { file, registry, attemptsFile, attempts, used, cap, uncounted, warnings };
}
const refusalFile = (root, issue, attempt) => path.join(root, "launch-refusals", `${issue}-a${attempt}.json`);
export function unresolvedStartup(root, issue, attempt) {
  const file = refusalFile(root, issue, attempt);
  return fs.existsSync(file) && Boolean(readJson(file).startupGroup);
}
export function recordLaunchRefusal(root, issue, attempt, error, startupGroup) {
  atomicJson(refusalFile(root, issue, attempt),
    { issue, status: "refused", action: error.message, attempt_registered: false, startupGroup });
}

export async function spawnWorker(request, preparation = {}) {
  if (!path.isAbsolute(request.root ?? "") || !/^[A-Z][A-Z0-9]*-\d+$/.test(request.issue)) throw new Error("root/issue required");
  checkWorkerVolumes(request, request.root);
  await checkWorkerRequest(request, 'spawn', preparation.budget);
  request = withLiveProfile(request);
  const attemptRoute = selectedTransport(request), { transport, role } = attemptRoute;
  request = { ...request, role };
  checkWorkerVolumes({ ...request, transport: transport.transport }, request.root);
  if (role === transport.complexRole && !request.modelReason?.trim()) throw new Error("complex worker selection requires a recorded reason");
  const launch = deliveryLaunch(request);
  const modelRoutes = workerPins(request, attemptRoute);
  // MONO-548: an issue-only attempt starts only after a fresh owner re-check, whichever entry point launches it
  // (dispatch, or spawn.mjs --request retrying a saved request with --owner-comments).
  const pinned = launch.pins ? readJson(launch.pins.file) : null;
  if (pinned) {
    if (pinned.packageKind === "issue-only") {
      const releaseRepo = pinned.release === true && typeof request.config === "string" &&
        path.basename(path.dirname(request.config)) === ".agents"
        ? path.dirname(path.dirname(request.config))
        : undefined;
      verifyIssueOnlyOwner(readJson(path.join(pinned.idea?.path ?? "", "issue-only.json")), request.ownerComments, request.config,
        { root: request.root, sourceComments: request.sourceComments, risk: pinned.risk, release: pinned.release === true, repo: releaseRepo, base: pinned.base, workerWritableRoots: pinned.workerWritableRoots });
    }
  } else {
    // A request without pins cannot step around an issue-only dispatch prepared for this issue's next attempt.
    const attemptsFile = path.join(request.root, "attempts.json");
    const existingEntry = readRegistrySafe(request.root)[request.issue];
    const next = Math.max((fs.existsSync(attemptsFile) ? readJson(attemptsFile)[request.issue] : 0) ?? 0,
      Number.isInteger(existingEntry?.attempt) ? existingEntry.attempt : 0) + 1;
    const prepared = path.join(request.root, "dispatch", `${request.issue}-a${next}`, "pins.json");
    if (fs.existsSync(prepared) && readJson(prepared).packageKind === "issue-only")
      throw new Error("issue-only start requires its dispatch pins and a fresh --owner-comments read; retry the saved spawn.json");
  }
  guard(request.root);
  // U4: a worker and its code reviewer of one family are allowed and named in the launch record.
  const family = modelFamily(modelRoutes.roles[request.role], request.packRoot);
  const sameFamily = family && family === modelFamily(modelRoutes.roles["code-review"], request.packRoot) ? family : null;
  // Read-only grant verification runs outside the per-attempt lock; under the lock we re-check only on stamp drift.
  const grantRequest = { ...request, transport: transport.transport };
  const stampFiles = [grantRequest.worktree, grantRequest.worktree && path.join(grantRequest.worktree, ".git"),
    grantRequest.evidenceRoot, grantRequest.packRoot, grantRequest.skillsRoot, grantRequest.pins?.file].filter(Boolean);
  let precheckedGrants = null;
  if (Array.isArray(grantRequest.writable_roots) && !grantRequest.writable_roots.some(p => !path.isAbsolute(p)) &&
      Array.isArray(grantRequest.workerWritableRoots) &&
      typeof grantRequest.worktree === "string" && fs.existsSync(path.join(grantRequest.worktree, ".git"))) {
    const stamp = localGrantStamp(request.root, { extraFiles: stampFiles });
    const roots = effectiveGrants(grantRequest, request.root);
    precheckedGrants = { stamp, roots, resolvedRoot: resolvedLocation(request.root) };
  }
  const runUnderLock = fn => preparation.holdsAttemptLock ? fn() : withLock(attemptLockFile(request.root, request.issue), fn, { reclaim: true });
  const launched = await runUnderLock(async () => {
    guard(request.root);
    checkCodexCompatibility({ root: request.root, transport: transport.transport, packVersion: request.packVersion });
    const { file, attemptsFile, used, cap, uncounted, warnings } = checkSpawnAvailability(request);
      for (const warning of warnings) console.error(warning);
    try {
      // A refused dispatch can undo the merge or pre-application named
      // in its prompt. A retry must materialize the assignment again.
      if (!preparation.beforeStart && request.workbenchAppliedHead && request.workbenchAppliedHead !== worktreeGit(request.worktree, ["HEAD"]))
        throw new Error('Workbench: отменена подготовка рабочей копии. Повторите dispatch');
      // fromBase leaves HEAD unchanged even when dispatch removes the
      // mandate entry on refusal. A direct spawn cannot recreate it.
      if (!preparation.beforeStart && request.workbenchPreapply) {
        const ledger = path.join(request.root, "ledger.md");
        if (!hasActivePreapplyLedger(ledger, request.workbenchPreapply))
          throw new Error("Workbench: нет записи PREAPPLY. Повторите dispatch с --preapply");
      }
      const preparedPrompt = await preparation.beforeStart?.();
      validateWorktreeDelivery(request.worktree, request.base, { root: request.root, packRoot: request.packRoot });
      startGate(request, { beforeSpawn: true });
      if (!path.isAbsolute(request.dispatchFile ?? "")) throw new Error("absolute dispatch file required");
      const dispatch = fs.readFileSync(request.dispatchFile, "utf8");
      if (request.workbenchDispatch) {
        launch.workbenchDispatch = preparedPrompt ?? request.workbenchDispatch;
        if (digest(dispatch) !== launch.workbenchDispatch) throw new Error('Workbench: изменилось поручение dispatch.md');
      }
      const skillNote = deliverySkillNote(request, request.packRoot, dispatch);
      const model_policy = { role: request.role, ...modelRoutes.roles[request.role] };
      if (!Array.isArray(request.writable_roots) || request.writable_roots.some(p => !path.isAbsolute(p))) throw new Error("explicit writable roots required");
      fs.mkdirSync(path.join(request.root, "reports"), { recursive: true });
      try {
        fs.mkdirSync(path.join(request.root, "reports", "linear-outbox"), { recursive: true });
      } catch (error) {
        console.error(`linear-sync: warning: outbox dir(${request.issue}) failed: ${error?.message ?? error}`);
      }
      const roots = precheckedGrants &&
        resolvedLocation(request.root) === precheckedGrants.resolvedRoot &&
        localGrantStamp(request.root, { extraFiles: stampFiles }) === precheckedGrants.stamp &&
        precheckedGrants.roots.includes(resolvedLocation(path.join(request.root, "reports")))
        ? precheckedGrants.roots
        : effectiveGrants(grantRequest, request.root);
      const tools = pinned?.tools;
      const lifecycleMoves = request.lifecycle_moves ?? [];
      if (!Array.isArray(lifecycleMoves)) throw new Error("invalid lifecycle_moves");
      const attempt = used + 1;
      const log = path.join(request.root, "logs", `${request.issue}-mono-deliver-a${attempt}.jsonl`);
      fs.mkdirSync(path.dirname(log), { recursive: true });
      const fd = fs.openSync(log, "wx", 0o600); fs.fsyncSync(fd); fs.closeSync(fd); syncDir(path.dirname(log));
      const model_launch = { case: transport.transport, model_parameter: model_policy.model, effort_parameter: model_policy.effort,
        effort_source: transport.deliveryDifferences ? "requested" : "explicit", actual_model: null, evidence: "requested command parameters",
        ...(transport.deliveryDifferences ? { effort_observed: null, delivery_differences: transport.deliveryDifferences } : {}) };
      const entry = { issue: request.issue, transport: transport.transport, stage: "mono-deliver", attempt, ...launch,
        ...(request.visibleSession ? { visible: true } : { thread_id: transport.startupEvent ? crypto.randomUUID() : null, pid: null }), worktree: request.worktree, branch: request.branch, product_name: request.product_name,
        ...(typeof request.config === 'string' ? { config: path.resolve(request.config) } : {}),
        packVersion: request.packVersion, sourceCommit: request.sourceCommit, surfaceRevision: request.surfaceRevision,
        packRoot: request.packRoot,
        skillsRoot: request.skillsRoot,
        ...(typeof request.delivery_skill === "string" && request.delivery_skill.trim() ? { delivery_skill: request.delivery_skill.trim() } : {}),
        spawned_at: new Date().toISOString(), risk: pinned?.risk ?? request.risk,
        last_activity_at: null, log, dispatchFile: request.dispatchFile,
        modelRoutes, model_policy, model_launch, model: model_policy.model, effort: model_policy.effort,
        writable_roots: roots, workerWritableRoots: roots, evidenceRoot: resolvedLocation(request.evidenceRoot), network_access: true, lifecycle_moves: lifecycleMoves,
        collectionRetries: deliveryConfig(request.config).collectionRetries,
        capsule: { phase: "code", head: worktreeGit(request.worktree, ["HEAD"]),
          open_queue: [], decisions: [], writable_roots: roots } };
      if (tools !== undefined) entry.tools = tools;
      if (pinned?.mcpServers !== undefined) entry.mcpServers = pinned.mcpServers;
      const limit = roundLimit(entry.risk);
      const spent = entry.pins?.file && entry.evidenceRoot
        ? issueSpentRounds({
            evidenceRoot: entry.evidenceRoot,
            pinsFile: entry.pins.file,
            worktree: entry.worktree,
            branch: entry.branch,
            base: request.base,
            head: entry.capsule.head,
            risk: entry.risk,
            critical: pinned?.critical ?? request.critical ?? null,
          })
        : 0;
      const reviewRounds = { spent, limit, hardLimit: RECHECK_ROUND };
      const timing = workerTiming({ start: entry.spawned_at, counted: cap.counted + Number(!uncounted),
        cap: cap.limit, round: spent + 1, spent, limit });
      let registered = false, hadAttemptsFile = false, hadAttempt = false, prevAttempt, hadEntry = false, prevEntry, hadUncountedFile = false, prevUncounted;
      try { return { entry, reviewRounds, ...await launchTransport(request.root, entry, (entry.visible ? [timing] : [timing, skillNote, dispatch]).filter(Boolean).join("\n\n"), false, { validatedRoots: roots, postSpawnRegistryLockOptions: preparation.postSpawnRegistryLockOptions, beforeSpawn({ spawned = false } = {}) {
        let haltedAfterSpawn = null;
        updateRegistryFiles(request.root, () => {
          if (spawned) {
            try { guard(request.root); }
            catch (error) { haltedAfterSpawn = error.message; }
          } else {
            guard(request.root);
          }
          const curRegistry = readRegistrySafe(request.root);
          if (!spawned) assertNoLivePendingSpawn(curRegistry[request.issue]);
          if (!spawned && isLiveRegisteredWorker(curRegistry[request.issue]))
            throw new Error("Issue already registered; live worker is still running");
          hadAttemptsFile = fs.existsSync(attemptsFile);
          const curAttempts = hadAttemptsFile ? readJson(attemptsFile) : {};
          hadAttempt = Object.hasOwn(curAttempts, request.issue);
          prevAttempt = curAttempts[request.issue];
          curAttempts[request.issue] = attempt; atomicJson(attemptsFile, curAttempts);
          if (uncounted) {
            const uFile = uncountedFile(request.root);
            hadUncountedFile = fs.existsSync(uFile);
            const { all, list } = uncountedAttempts(request.root, request.issue);
            prevUncounted = all[request.issue];
            atomicJson(uFile, { ...all, [request.issue]: [...list, { attempt, reason: uncounted, recordedAt: entry.spawned_at }] });
          }
          hadEntry = Object.hasOwn(curRegistry, request.issue);
          prevEntry = curRegistry[request.issue];
          curRegistry[request.issue] = entry; atomicJson(file, curRegistry);
          registered = true;
        }, preparation.registryLockOptions);
        if (haltedAfterSpawn) {
          appendLedgerLine(path.join(request.root, "ledger.md"),
            `HALT_AFTER_SPAWN ${entry.issue} a${attempt} pid=${entry.pid}: ${haltedAfterSpawn}; worker registered and kept running`);
        }
        appendLog(log, { type: "mono.launch", timestamp: entry.spawned_at, issue: entry.issue, attempt, modelRoutes, model_policy, model_launch,
          model: entry.model, effort: entry.effort, ...(uncounted ? { uncounted } : {}), ...(request.approach ? { approach: request.approach } : {}),
          ...(sameFamily ? { sameFamilyReview: sameFamily } : {}) });
      }, onRefusal() {
        if (!registered) return;
        updateRegistryFiles(request.root, () => {
          const curRegistry = readRegistrySafe(request.root);
          if (curRegistry[request.issue]?.attempt === attempt) {
            if (hadEntry) curRegistry[request.issue] = prevEntry;
            else delete curRegistry[request.issue];
            atomicJson(file, curRegistry);
          }
          if (fs.existsSync(attemptsFile)) {
            const curAttempts = readJson(attemptsFile);
            if (curAttempts[request.issue] === attempt) {
              if (hadAttempt) curAttempts[request.issue] = prevAttempt;
              else delete curAttempts[request.issue];
              if (!hadAttemptsFile && !Object.keys(curAttempts).length) fs.rmSync(attemptsFile, { force: true });
              else atomicJson(attemptsFile, curAttempts);
            }
          }
          if (uncounted) {
            const uFile = uncountedFile(request.root);
            if (fs.existsSync(uFile)) {
              const all = readJson(uFile);
              if (prevUncounted === undefined) delete all[request.issue];
              else all[request.issue] = prevUncounted;
              if (!hadUncountedFile && !Object.keys(all).length) fs.rmSync(uFile, { force: true });
              else atomicJson(uFile, all);
            }
          }
        });
      } }) }; }
      catch (error) { if (readRegistrySafe(request.root)[request.issue]?.attempt !== attempt && !error.startupUnstopped && fs.existsSync(log)) fs.unlinkSync(log); throw error; }
    } catch (error) {
      if (!error.startupUnstopped) await preparation.onRefusal?.();
      throw error;
    }
  });
  if (preparation.deferConfirm) return { launched, sameFamily };
  return finishSpawn(request, launched, sameFamily);
}
export async function finishSpawn(request, launched, sameFamily = null) {
  const started = launched.entry.visible
    ? { spawnAgent: spawnAgentParams(launched.entry, { title: request.visibleSession, timing: launched.message }) }
    : await confirmStartup(request.root, launched.entry, launched);
  const collector = await startCollector(request.root, launched.entry);
  let pins = null;
  try { pins = request.pins?.file ? readJson(request.pins.file) : null; } catch {}
  try {
    enqueueIssueStarted({
      issueKey: request.issue,
      attempt: launched.entry.attempt,
      root: request.root,
      sizeForecast: pins?.sizeForecast ?? null,
      projectId: pins?.idea?.projectId ?? null,
      repo: pins?.shipRepo ?? null,
    });
  } catch (error) {
    console.error(`linear-sync: warning: issueStarted(${request.issue}) failed: ${error?.message ?? error}`);
  }
  return { attempt: launched.entry.attempt, ...(launched.reviewRounds ? { reviewRounds: launched.reviewRounds } : {}), ...started, ...(sameFamily ? { sameFamilyReview: sameFamily } : {}), collector };
}
// The collector starts with the attempt, without an orchestrator turn, and waits for round requests.
// A failure is reported, not fatal: the worker's wait-round names a stopped collector.
async function startCollector(root, entry) {
  try { const holder = await ensureCollector({ root, issue: entry.issue, attempt: entry.attempt }); return { status: "running", pid: holder.pid }; }
  catch (error) { return { status: "not-started", reason: error.message }; }
}
async function readCodexThread(entry, transport) {
  const input = fs.createReadStream(entry.log);
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let event; try { event = JSON.parse(line); } catch { continue; }
      const thread = event && transport.startIdentity(event);
      if (thread) return thread.thread_id;
    }
    return null;
  } finally { input.destroy(); }
}

// Resume can carry an attempt-local tool addition, a task change («Изменение задачи» comment, taskChange = its link), a review retry
// (reviewRetry: true, after restoring the environment or fixing the cause of a not-reviewed streak) or recovery input.
// Risk, critical and grants come from the immutable launch pins; changing them is a new attempt on the same branch.
export async function resumeWorker(request, options = {}) {
  const checkEntry = await checkWorkerRequest(request, 'resume', options.budget);
  guard(request.root, true);
  const pinned = readRegistrySafe(request.root)[request.issue];
  if (pinned) checkEntry?.(pinned);
  if (pinned) checkWorkerVolumes(pinned, request.root);
  const extra = Object.keys(request).filter(key => !["root", "issue", "resumeFile", "taskChange", "reviewRetry", "addTool"].includes(key));
  const addition = request.addTool;
  if (addition !== undefined && (!isMcpServerName(addition?.name) || typeof addition.reason !== "string" || !addition.reason.trim()))
    throw new Error("addTool requires an MCP server name and a reason");
  if (extra.length) throw new Error(`resume takes only root, issue, resumeFile, taskChange and reviewRetry; ${extra.join(", ")}: a risk or grant change is a new attempt on the same branch${extra.includes("extraRound") ? "; request the next collection with gate.mjs preflight" : ""}`);
  if (request.reviewRetry !== undefined && request.reviewRetry !== true) throw new Error("reviewRetry must be true when given");
  if (request.reviewRetry && request.taskChange !== undefined)
    throw new Error("reviewRetry and taskChange are exclusive: a review retry repeats a round on the same contract, a task change changes the contract");
  const grantKeyOf = entry => canonical({
    worktree: entry.worktree,
    evidenceRoot: entry.evidenceRoot,
    transport: entry.transport,
    packRoot: entry.packRoot,
    skillsRoot: entry.skillsRoot,
    writable_roots: entry.writable_roots,
    workerWritableRoots: entry.workerWritableRoots,
    pins: entry.pins ?? null,
  });
  const stampFilesOf = entry => [entry.worktree, entry.worktree && path.join(entry.worktree, ".git"),
    entry.evidenceRoot, entry.packRoot, entry.skillsRoot, entry.pins?.file].filter(Boolean);
  let precheckedGrants = null;
  if (pinned && identity(pinned) && pinned.stage === "mono-deliver" &&
      Array.isArray(pinned.writable_roots) && Array.isArray(pinned.workerWritableRoots) &&
      typeof pinned.worktree === "string" && fs.existsSync(path.join(pinned.worktree, ".git"))) {
    const stamp = localGrantStamp(request.root, { extraFiles: stampFilesOf(pinned) });
    const roots = effectiveGrants(pinned, request.root);
    precheckedGrants = { stamp, roots, key: grantKeyOf(pinned), resolvedRoot: resolvedLocation(request.root) };
  }
  if (!pinned) throw new Error("no resumable delivery thread"); // before the lock creates its folder in a wrong root
  const launched = await withLock(attemptLockFile(request.root, request.issue), async () => {
    guard(request.root, true);
    const entry = readRegistrySafe(request.root)[request.issue];
    if (!entry || !identity(entry) || entry.stage !== "mono-deliver") throw new Error("no resumable delivery thread");
    checkEntry?.(entry);
    const transport = workerTransport(entry.transport) ?? workerTransport("codex-cli");
    checkCodexCompatibility({ root: request.root, transport: transport.transport, packVersion: entry.packVersion });
    const visible = entry.visible === true, verifiesIdentity = transport.verifyIdentity && !visible;
    if (!visible && !entry.thread_id && transport.transport !== "codex-cli" && transport.transport !== "agy-cli") throw new Error("no resumable delivery thread");
    // MONO-542: an attempt whose retire plan is unfinished is finished by retire.mjs, never resumed.
    const retiring = retireState(request.root, entry.issue, entry.attempt);
    if (retiring.unfinished || retiring.retired) throw new Error(`retire plan of ${entry.issue} a${entry.attempt} is unfinished; run the same retire.mjs command to finish it`);
    if (!visible) assertNoLivePendingSpawn(entry);
    if (!visible && isLiveRegisteredWorker(entry)) throw new Error("worker process is still live; resume refused");
    const stranded = strandedByMove(request.root, entry, { newRound: request.reviewRetry === true || request.taskChange !== undefined });
    if (stranded) throw new Error(stranded);
    const pins = entry.pins ? effectivePins(entry) : null;
    if (pins?.release === true)
      checkReleaseAvailability(request.root, readRegistrySafe(request.root), entry.issue);
    if (!entry.model_launch?.model_parameter || !entry.model_launch?.effort_parameter) throw new Error("missing launch pins; never backfill a resume from current policy");
    packLayout(entry.packRoot);
    const installed = packLayout(runtimePackRoot()).identity();
    requireCompatiblePack(installed, entry);
    const death = workerDeaths(request.root, entry.issue, entry.attempt).at(-1);
    if (death?.instance === workerInstance(entry) && death.retryAt !== null && Date.now() < death.retryAt)
      return { waiting: true, cause: death.cause, retryAt: new Date(death.retryAt).toISOString() };
    const resumeText = fs.readFileSync(request.resumeFile, "utf8");
    // A dead writer may have emitted its thread id before the launcher registered it.
    const threadId = visible ? undefined : entry.thread_id ?? await readCodexThread(entry, transport);
    const dispatchText = threadId || visible
      ? (!entry.delivery_skill && entry.dispatchFile && fs.existsSync(entry.dispatchFile) ? fs.readFileSync(entry.dispatchFile, "utf8") : null)
      : fs.readFileSync(entry.dispatchFile, "utf8");
    const context = threadId || visible ? resumeText : `${dispatchText}\n\n${resumeText}`;
    const skillNote = deliverySkillNote(entry, entry.packRoot, dispatchText);
    const timing = deliveryTiming(request.root, entry.issue, { entry, next: true });
    const prompt = [timing && workerTiming(timing), skillNote, context, RESUME_RECONCILIATION].filter(Boolean).join('\n\n');
    if (request.taskChange !== undefined && !entry.pins) throw new Error("taskChange requires a pinned attempt");
    if (request.reviewRetry && !entry.pins) throw new Error("reviewRetry requires a pinned attempt");
    // MONO-482 review: a resume that writes a control file beside the pins waits for every host verification run of the
    // root (its snapshot would take the write for a planted one); a retry also for this attempt's rounds
    // in flight. Checked under launch.lock, which the host run's marker also takes, up to the write in beforeSpawn.
    if (request.taskChange !== undefined || request.reviewRetry) {
      settleRetiredHostRunsSync(request.root); const running = hostRunsInProgress(request.root);
      if (running.length) throw new Error(`host verification ${path.basename(running[0], ".running")} is running or unrecovered; resume with a task change or review retry after it ends`);
    }
    if (request.reviewRetry) {
      const open = inFlight(readLedger(request.root, entry.issue, entry.attempt));
      if (open.length) throw new Error(`review round ${open[0].admission.collectionId} has no result yet; resume with a review retry after it ends`);
    }
    const roots = precheckedGrants &&
      precheckedGrants.key === grantKeyOf(entry) &&
      resolvedLocation(request.root) === precheckedGrants.resolvedRoot &&
      localGrantStamp(request.root, { extraFiles: stampFilesOf(entry) }) === precheckedGrants.stamp
      ? precheckedGrants.roots
      : effectiveGrants(entry, request.root);
    if (!visible) transport.assertStopped?.(entry);
    if (transport.startupEvent && !transport.workerRoles.includes(entry.model_policy.role)) throw new Error("registered worker role/transport mismatch");
    const updated = { ...entry, ...(visible ? {} : { thread_id: threadId }),
      capsule: { ...entry.capsule, writable_roots: roots }, writable_roots: roots, workerWritableRoots: roots };
    delete updated.stopRequested;
    if (pins?.tools !== undefined) updated.tools = pins.tools;
    const additions = entry.toolAdditions ?? [];
    const newTool = addition && ![...(updated.tools ?? []), ...additions].some(tool => tool.name === addition.name);
    if (newTool) {
      const definition = orchestrationTools({}, entry.packRoot).find(tool => tool.name === addition.name);
      updated.toolAdditions = [...additions, { ...definition, name: addition.name, reason: addition.reason.trim() }];
    }
    let change = null, retry = null;
    let pendingChange = null;
    let registered = false;
    const spawned = await launchTransport(request.root, updated, prompt, true, { validatedRoots: roots, postSpawnRegistryLockOptions: options.postSpawnRegistryLockOptions, beforeSpawn({ spawned: alreadySpawned = false } = {}) {
      const registryFile = path.join(request.root, "workers.json");
      let haltedAfterSpawn = null;
      updateRegistryFiles(request.root, () => {
        if (alreadySpawned) {
          try { guard(request.root, true); }
          catch (error) { haltedAfterSpawn = error.message; }
        } else {
          guard(request.root, true);
        }
        const registry = readRegistrySafe(request.root); registry[request.issue] = updated;
        atomicJson(registryFile, registry);
        registered = true;
      }, options.registryLockOptions);
      if (haltedAfterSpawn) {
        appendLedgerLine(path.join(request.root, "ledger.md"),
          `HALT_AFTER_SPAWN ${updated.issue} a${updated.attempt} pid=${updated.pid}: ${haltedAfterSpawn}; worker registered and kept running`);
      }
      // Recorded at delivery: the review round reads every delivered task change with the Issue.
      if (request.taskChange !== undefined) {
        if (verifiesIdentity) validateTaskChange(path.dirname(entry.pins.file), request.taskChange, resumeText);
        else change = recordTaskChange(path.dirname(entry.pins.file), request.taskChange, resumeText);
      }
      // A review retry is recorded at delivery too; the gate reads it only against an environmental streak.
      if (request.reviewRetry) retry = recordReviewRetry(path.dirname(entry.pins.file));
      if (newTool)
        appendLog(entry.log, { type: "mono.tools", attempt: entry.attempt, toolAdditions: updated.toolAdditions });
    }, onRefusal() {
      if (change) dropTaskChange(path.dirname(entry.pins.file), change);
      if (retry) dropReviewRetry(path.dirname(entry.pins.file), retry);
      if (registered || newTool) {
        const file = path.join(request.root, "workers.json");
        updateRegistryFiles(request.root, () => {
          const registry = readRegistrySafe(request.root);
          registry[entry.issue] = entry; atomicJson(file, registry);
        });
      }
    } });
    // Record pending task change while still holding the per-attempt lock so concurrent host checks snapshot it
    // instead of flagging the later confirmation as a foreign write.
    if (request.taskChange !== undefined && verifiesIdentity) {
      try {
        pendingChange = recordPendingTaskChange(path.dirname(entry.pins.file), request.taskChange, resumeText, {
          attempt: updated.attempt,
          thread_id: updated.thread_id ?? null,
          pid: spawned.pid,
          procStart: spawned.procStart ?? null,
          logOffset: spawned.logOffset,
        });
      } catch (error) {
        try { process.kill(spawned.pid, "SIGTERM"); } catch {}
        const registryFile = path.join(request.root, "workers.json");
        updateRegistryFiles(request.root, () => {
          const registry = readRegistrySafe(request.root);
          if (registry[request.issue]?.attempt === updated.attempt && registry[request.issue].pid === spawned.pid) {
            registry[request.issue].startup = { status: "refused", pid: spawned.pid, logOffset: spawned.logOffset, reason: error.message, identity: null };
            atomicJson(registryFile, registry);
          }
        });
        throw error;
      }
    }
    return { entry: updated, retry: () => retry, pendingChange, ...spawned };
  }, { reclaim: true });
  if (launched.waiting) return launched;
  const collector = await startCollector(request.root, launched.entry);
  if (launched.entry.visible) return { attempt: launched.entry.attempt, message: launched.message, collector };
  const transport = workerTransport(launched.entry.transport);
  if (!launched.entry.thread_id || transport?.startupEvent || transport?.verifyIdentity) {
    let pendingDropped = false;
    const directory = launched.entry.pins ? path.dirname(launched.entry.pins.file) : null;
    const onConfirmed = launched.pendingChange ? () => confirmPendingTaskChange(directory, launched.pendingChange) : null;
    const onRefused = launched.pendingChange ? () => { dropPendingTaskChange(directory, launched.pendingChange, { recordRefusal: true }); pendingDropped = true; } : null;
    try { return { ...await confirmStartup(request.root, launched.entry, launched, { onConfirmed, onRefused }), collector }; }
    catch (error) {
      if (launched.pendingChange && !pendingDropped && !error.refusalCleanup) {
        try { dropPendingTaskChange(directory, launched.pendingChange, { recordRefusal: true }); }
        catch (cleanup) {
          throw new Error(`${error.message}; pending task change ${launched.pendingChange.number} in ${path.join(directory, "task-changes.json")} could not be removed ` +
            `(${cleanup.message}): remove the pending entry before the next collection`);
        }
      }
      // A refused startup delivered nothing either: its review retry must not stay effective.
      // It is voided under the attempt's own lock (bounded retries), never the shared launch.lock another issue may hold.
      const retry = launched.retry();
      if (retry) {
        try { voidReviewRetry(directory, retry, `startup refused: ${error.message}`); }
        catch (cleanup) {
          throw new Error(`${error.message}; review retry ${retry.number} in ${path.join(directory, "review-retries.json")} could not be voided ` +
            `(${cleanup.message}): mark it void before the next collection`);
        }
      }
      throw error;
    }
  }
  return { pid: launched.pid, thread_id: launched.thread_id, procStart: launched.procStart, collector };
}

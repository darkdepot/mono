import { RESUME_RECONCILIATION, workerDeaths, workerInstance } from "./worker-deaths.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { atomicJson, readJson, identity, requireCompatiblePack, syncDir, withLock, withLockSync, deliveryConfig, canonical, resolvedLocation, isSameOrAncestorPath, pathsOverlap, validateEvidenceGrants, digest, resolveModelRoutes, attemptModelConfig, engineFamily, MODEL_CAUSE, workerDeathCause, processStart, processStartEpoch, currentBootUuid, packLayout, runtimePackRoot } from "../runtime.mjs";
import { decisionRoots, evidenceStorage, implicitWorkerGrants, localGrantStamp, productCatalogsFile, validateVerificationGrants, workerGrants } from "../decision-storage.mjs";
import { startGate, issuePasses, progressStop } from "../gate.mjs";
import crypto from "node:crypto";
import os from "node:os";
import { selectWorkerAttempt, workerTransport } from "../worker-transport.mjs";
import { effectivePins, attemptState, validateTaskChange, recordTaskChange, dropTaskChange, recordPendingTaskChange, confirmPendingTaskChange, dropPendingTaskChange, recordReviewRetry, dropReviewRetry, voidReviewRetry, attemptCapState, attemptLimitWarning, uncountedReason, uncountedAttempts, uncountedFile, retireState, verifyIssueOnlyOwner } from "./command-state.mjs";
import { ensureCollector } from "./collector.mjs";
import { hostRunsInProgress, settleRetiredHostRunsSync, inFlight, readLedger, stopHostGroup } from "../review-rounds.mjs";
import { checkLogins, checkModels } from "../login-preflight.mjs";
import { isMcpServerName, orchestrationTools } from "../settings.mjs";
import { validateWorktreeDelivery } from "./preapply.mjs";
import { codexFoundTools, sharedToolUrls } from "../transports/codex-cli.mjs";
import { deliveryTiming } from "./command-state.mjs";
import { roundLimit, workerTiming } from "../timing.mjs";
import { evaluateProcessReturn } from "../workbench-operation.mjs";
import { readPublication } from "../workbench-publication.mjs";

function releasePin(request) {
  if (!request.pins) return false;
  const bytes = fs.readFileSync(request.pins.file);
  if (crypto.createHash("sha256").update(bytes).digest("hex") !== request.pins.digest) throw new Error("dispatch pins digest mismatch");
  const release = JSON.parse(bytes).release;
  if (release !== undefined && typeof release !== "boolean") throw new Error("release pin must be boolean");
  return release ?? false;
}

// T7 (П5): When a Workbench publication marks shared files incompatible with the prior Codex version
// and Codex upgrade was deferred (П4 = «да»), refuse Codex worker launch until Codex is upgraded via Deploy.
export function checkCodexCompatibility({ root, monoRoot = null, home = os.homedir(), transport = null, packVersion = null } = {}) {
  if (transport !== "codex-cli") return { allowed: true };
  const resolvedMonoRoot = monoRoot ?? (root ? path.join(path.dirname(path.resolve(root)), "mono-agent-workflow") : null);
  if (!resolvedMonoRoot) return { allowed: true };
  let pub = null;
  try { pub = readPublication(resolvedMonoRoot, { home, mode: "work", allowLegacyPub0: true }); }
  catch { return { allowed: true }; }
  if (!pub || pub.legacyPub0 || pub.codexIncompatibleWithPrior !== true) return { allowed: true };
  const mismatchByVersion = Boolean(packVersion && pub.version && packVersion !== pub.version);
  if (pub.codexDeferred === true || mismatchByVersion) {
    const reason = `Codex отложен: общие файлы публикации ${pub.version} несовместимы с прежней версией Codex${packVersion ? ` (${packVersion})` : ""}; обновите Codex через Deploy`;
    throw Object.assign(new Error(reason), { code: "ECODEXINCOMPAT" });
  }
  return { allowed: true };
}

const BOOT_UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
export const attemptLockFile = (root, issue) => path.join(root, "locks", `${issue}.lock`);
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

export function guard(root, resume = false, options = {}) {
  const controlFile = path.join(root, "control.json");
  if (!fs.existsSync(controlFile)) return;
  const control = readJson(controlFile);
  if (control.halt !== undefined && typeof control.halt !== "boolean") throw new Error("control.halt must be boolean");
  if (control.halt === true) {
    // «Возврат процесса» (T5): installer-tagged halt (control.operationId) is bypassed read-only
    // ONLY when the operation is proven dead without readyAt AND places match active publication.
    // Owner halt (no operationId) ALWAYS remains enforced.
    if (control.operationId) {
      const monoRoot = options.monoRoot ?? path.join(path.dirname(root), "mono-agent-workflow");
      const pr = evaluateProcessReturn(monoRoot, { ...options, expectedOperationId: control.operationId });
      if (pr.applies && pr.dead && !pr.hasReadyAt) {
        if (!pr.allowAction) throw new Error(pr.reason ?? "место не сверено, нужен Deploy");
      } else {
        throw new Error("halt: new spawns and resumes are disabled; running workers are untouched");
      }
    } else {
      throw new Error("halt: new spawns and resumes are disabled; running workers are untouched");
    }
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
function deliveryLaunch(request, transport) {
  const handshake = request.handshake ?? "direct", profile = request.profile ?? "full";
  if (!transport.handshakeModes.includes(handshake)) throw new Error(transport.transport + " requires handshake " + transport.handshakeModes.join(" or "));
  if (!["short", "full"].includes(profile)) throw new Error("invalid profile");
  if (profile === "short" && (!["tiny", "standard"].includes(request.risk) || request.critical !== null ||
      request.afk !== true || request.openDecisions !== 0)) throw new Error("short requires tiny/standard, critical null, afk true and openDecisions 0");
  const pins = request.pins ?? null;
  if (pins !== null && (!path.isAbsolute(pins.file ?? "") || !/^[a-f0-9]{64}$/.test(pins.digest ?? "") ||
      crypto.createHash("sha256").update(fs.readFileSync(pins.file)).digest("hex") !== pins.digest)) throw new Error("dispatch pins digest mismatch");
  if (pins === null && (handshake === "wait" || profile === "short")) throw new Error("dispatch pins required for wait/short");
  return { handshake, profile, pins };
}
function selectedTransport(request, allowPinnedConflict = false) {
  const choices = request.modelRoutes ? request.modelRoutes.choices === true : true;
  const { raw, config } = attemptModelConfig(request.worktree, request.base, { choices });
  const attempt = selectWorkerAttempt(config, request.role, { packRoot: request.packRoot, allowPinnedConflict,
    transport: raw.orchestration?.transport ?? null });
  if (request.transport !== undefined && request.transport !== attempt.transport.transport)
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
    packRoot: request.packRoot, legacyReviewer, choices, workerTransport, pinnedRoute: pinnedRoles?.[role],
  });
  const route = modelRoutes.roles[role];
  transport.validateRoute?.(route, role);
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
function managedSettings(entry, root, roots, transport, shared) {
  if (!transport.settings) return;
  const directory = path.join(root, "managed-settings");
  validateEvidenceGrants(directory, roots, "managed settings");
  entry.settingsFile = path.join(directory, entry.issue + "-a" + entry.attempt + ".json");
  const { service, trees } = decisionRoots(roots);
  const protectedPaths = [entry.packRoot, entry.skillsRoot, entry.evidenceRoot,
    service, trees, productCatalogsFile(),
    path.join(os.homedir(), ".claude"), path.join(os.homedir(), ".claude.json"),
    ...fs.readdirSync(root).filter(name => name !== "reports").map(name => path.join(root, name)), directory];
  // MONO-572: the user's Linear server definition reaches the worker as a private file beside its settings, never argv;
  // that file and Claude's own config stay unreadable to the worker's tools.
  const servers = shared?.config ?? transport.mcpConfig?.(entry), mcpConfigFile = path.join(directory, entry.issue + "-a" + entry.attempt + ".mcp.json");
  // The whole managed-settings folder (every attempt's MCP file and temporaries), Claude's config and its backups.
  const secretPaths = [...new Set([path.join(os.homedir(), ".claude.json"), path.join(os.homedir(), ".claude", "backups"), directory]
    .flatMap(value => [value, resolvedLocation(value)]))];
  atomicJson(entry.settingsFile, transport.settings(roots, [...new Set(protectedPaths.map(resolvedLocation))], entry.githubCredentialPaths,
    { packRoot: resolvedLocation(entry.packRoot), skillsRoot: resolvedLocation(entry.skillsRoot), linearPath: entry.linearPath, secretPaths, shared }));
  if (servers) {
    entry.mcpConfigFile = mcpConfigFile;
    fs.mkdirSync(directory, { recursive: true });
    const temporary = entry.mcpConfigFile + "." + process.pid + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(servers), { mode: 0o600 }); fs.renameSync(temporary, entry.mcpConfigFile);
  }
}
function prepareClaudeMcp(transport, entry, invocationOptions) {
  if (!entry.claudeSharedTools) return;
  const tools = [...entry.tools, ...(entry.toolAdditions ?? [])];
  const context = { cwd: entry.worktree };
  const { shared, linearPath } = transport.resolveClaudeLinear(tools, context);
  if (entry.linearPath && canonical(entry.linearPath) !== canonical(linearPath))
    throw new Error("linear-unavailable: restore the Linear connection recorded for this attempt");
  entry.linearPath = linearPath;
  entry.claudeMcpExpected = shared.expected;
  entry.mcpServers = shared.expected.map(item => item.name);
  entry.missingMcpServers = shared.missing;
  let hint;
  try {
    const codex = codexFoundTools(tools, context);
    const difference = (left, right) => left.filter(name => !right.includes(name));
    const onlyClaude = difference(entry.mcpServers, codex), onlyCodex = difference(codex, entry.mcpServers);
    if (onlyClaude.length || onlyCodex.length)
      hint = `MCP list differs. Only Claude: ${onlyClaude.join(", ") || "none"}. Only Codex: ${onlyCodex.join(", ") || "none"}.`;
  } catch { hint = "Codex MCP inventory unavailable for comparison."; }
  entry.mcpToolHint = hint ?? null;
  if (hint) console.error("warning: " + hint);
  if (shared.missing.length) invocationOptions.prompt += "\n\nMCP servers unavailable at startup. Name these in your Issue report and continue this attempt with the tools available: " + shared.missing.join(", ") + ".";
  if (hint) invocationOptions.prompt += "\n\n" + hint;
  return shared;
}

function temporaryDirectory(transport, entry, roots) {
  return transport.temporaryDirectory?.(roots) ?? roots.find(root => root === resolvedLocation(os.tmpdir())) ?? entry.worktree;
}
async function stopClaudeStartup(group, procStart) {
  try {
    for (let i = 0; i < 30; i++) {
      try { process.kill(-group, "SIGKILL"); }
      catch (error) { if (error.code !== "EPERM") throw error; }
      await new Promise(resolve => setTimeout(resolve, 100));
      try { process.kill(-group, 0); }
      catch (error) { if (error.code !== "EPERM") throw error; }
    }
  } catch (error) {
    return error.code === "ESRCH" ? null : error.message;
  }
  // Some hosts retain zombie members. Reuse the host's identity-aware group check.
  return stopHostGroup(group, procStart);
}
async function launchTransport(root, entry, prompt, resume, prepared, lifecycle = {}) {
  const registryPath = path.join(root, "workers.json");
  const readRegistry = () => readRegistrySafe(root);
  const roots = lifecycle.validatedRoots ?? effectiveGrants(entry, root);
  let gateAckDigest = null;
  if (resume && entry.thread_id && entry.gates?.length) {
    const candidates = [path.join(root, "reports", `${entry.issue}-gate-ack-a${entry.attempt}.json`),
      path.join(entry.worktree, ".orchestrator", `${entry.issue}-gate-ack-a${entry.attempt}.json`)].filter(file => fs.existsSync(file));
    if (candidates.length > 1) throw new Error("gate ack present in both locations");
    if (candidates.length === 1) gateAckDigest = digest(readJson(candidates[0]));
  }
  const transport = workerTransport(entry.transport) ?? workerTransport("codex-cli");
  const invocationOptions = { reportsDir: path.join(root, "reports"), roots, prompt, resume };
  if (entry.tools && transport.prepareInvocation) {
    const directory = path.join(root, "managed-settings");
    validateEvidenceGrants(directory, roots, "managed settings");
    invocationOptions.catalogFile = path.join(directory, entry.issue + "-a" + entry.attempt + ".codex-models.json");
  }
  let resolved, shared, env;
  try {
    shared = prepareClaudeMcp(transport, entry, invocationOptions);
    env = transport.environment(entry.modelRoutes?.roles[entry.model_policy.role], process.env,
      { ...prepared, tempDir: temporaryDirectory(transport, entry, roots), linearPath: entry.linearPath,
        connectors: shared?.expected.some(item => item.connector) });
    resolved = await transport.prepareInvocation?.(entry, invocationOptions, env);
  }
  catch (error) {
    if (!resume) recordLaunchRefusal(root, entry.issue, entry.attempt, error);
    throw error;
  }
  if (resolved) Object.assign(entry, resolved.record);
  managedSettings(entry, root, roots, transport, shared);
  const invocation = resolved?.invocation ?? transport.invocation(entry, invocationOptions);
  guard(root, resume);
  const logOffset = fs.statSync(entry.log).size;
  const stderrLog = entry.log.replace(/\.jsonl$/, ".stderr.log");
  const stderrOffset = fs.statSync(stderrLog, { throwIfNoEntry: false })?.size ?? 0;
  const piped = invocation.stdin !== undefined;
  const stdout = piped ? null : fs.openSync(entry.log, "a"), stderr = piped ? null : fs.openSync(stderrLog, "a", 0o600);
  let child, spawned = false;
  const stageStartup = Boolean(shared && !resume);
  try {
    const command = piped ? process.execPath : invocation.command;
    const args = piped ? [path.join(entry.packRoot, transport.journalRunner), entry.log,
      stderrLog, invocation.command, ...invocation.args] : invocation.args;
    const options = { cwd: entry.worktree, detached: true,
      stdio: piped ? ["pipe", "ignore", "ignore"] : ["ignore", stdout, stderr],
      env: { ...env,
        ...(entry.packRoot ? { MONO_BOUND_PACK_ROOT: entry.packRoot } : {}),
        ...(piped ? { MONO_WORKER_JOURNAL_IDENTITY: JSON.stringify({ issue: entry.issue, attempt: entry.attempt, thread_id: entry.thread_id }) } : {}) } };
    guard(root, resume);
    if (!stageStartup) lifecycle.beforeSpawn?.({ spawned: false });
    if (!stageStartup) guard(root, resume);
    child = spawn(command, args, options);
    await new Promise((resolve, reject) => { child.once("spawn", () => { spawned = true; resolve(); }); child.once("error", reject); });
    if (piped) {
      child.stdin.on("error", error => { if (error.code !== "EPIPE") child.kill("SIGTERM"); });
      child.stdin.end(invocation.stdin);
    }
  } catch (error) {
    if (!spawned) lifecycle.onRefusal?.();
    throw error;
  } finally { if (stdout !== null) fs.closeSync(stdout); if (stderr !== null) fs.closeSync(stderr); }
  child.unref();
  if (stageStartup) {
    const procStart = processStart(child.pid);
    try {
      const startup = await waitForThread(root, entry, child.pid, procStart, logOffset, false);
      Object.assign(entry, { pid: child.pid, processGroup: child.pid, procStart: startup.procStart, last_activity_at: new Date().toISOString() });
      entry.procStartEpoch = processStartEpoch(child.pid);
      const bootUuid = currentBootUuid();
      if (bootUuid) entry.bootUuid = bootUuid;
      lifecycle.beforeSpawn?.({ spawned: true });
      return { pid: child.pid, thread_id: entry.thread_id, procStart: entry.procStart, logOffset, stderrOffset };
    } catch (error) {
      const cleanupError = await stopClaudeStartup(child.pid, procStart);
      if (cleanupError) {
        error.startupUnstopped = true;
        error.message += "; Claude startup process group not confirmed stopped: " + cleanupError;
      }
      recordLaunchRefusal(root, entry.issue, entry.attempt, error, cleanupError ? { group: child.pid, procStart } : undefined);
      throw error;
    }
  }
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
    Object.assign(registry[entry.issue], { logOffset, stderrOffset });
    const pending = resume && entry.thread_id
      ? { pid: child.pid, thread_id: entry.thread_id, registeredAt: registry[entry.issue].last_activity_at, gateAckDigest, logOffset }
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
          if (writer.handshake === "wait" && !writer.procStart) throw new Error("waiting writer process start unavailable");
          onConfirmed?.();
          atomicJson(registryPath, current);
          return { pid, thread_id: threadId };
        }));
      } catch (error) { if (error.code !== "ELOCKED") throw error; }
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
      }));
      if (transport.verifyIdentity) {
        for (let attempt = 1; ; attempt++) {
          try { await recordRefusal(); break; }
          catch (lockError) {
            if (lockError.refusalCleanup || lockError.code !== "ELOCKED" || attempt >= 20) throw lockError;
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
  const attemptRoute = selectedTransport(request), { transport, role } = attemptRoute;
  request = { ...request, role };
  checkWorkerVolumes({ ...request, transport: transport.transport }, request.root);
  if (role === transport.complexRole && !request.modelReason?.trim()) throw new Error("complex worker selection requires a recorded reason");
  const launch = deliveryLaunch(request, transport);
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
  // MONO-516: CLI login probes and refreshes run outside any lock; the result is applied locally under the per-attempt lock.
  const logins = preparation.precheckedLogins ?? await checkLogins(modelRoutes, request.role, { transport: transport.transport });
  // MONO-548 (U5): the pinned models exist where they will run (the Codex catalog, the pack's Claude list); applied with the logins.
  const models = preparation.precheckedModels ?? checkModels(modelRoutes, { packRoot: request.packRoot, transport: transport.transport });
  // U4: a worker and its code reviewer of one family are allowed and named in the launch record.
  const family = engineFamily(modelRoutes.roles[request.role]?.engine);
  const sameFamily = family && family === engineFamily(modelRoutes.roles["code-review"]?.engine) ? family : null;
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
  const runUnderLock = fn => preparation.holdsAttemptLock ? fn() : withLock(attemptLockFile(request.root, request.issue), fn);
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
      const model_policy = { role: request.role, ...modelRoutes.roles[request.role] };
      if (!Array.isArray(request.writable_roots) || request.writable_roots.some(p => !path.isAbsolute(p))) throw new Error("explicit writable roots required");
      fs.mkdirSync(path.join(request.root, "reports"), { recursive: true });
      const roots = precheckedGrants &&
        resolvedLocation(request.root) === precheckedGrants.resolvedRoot &&
        localGrantStamp(request.root, { extraFiles: stampFiles }) === precheckedGrants.stamp &&
        precheckedGrants.roots.includes(resolvedLocation(path.join(request.root, "reports")))
        ? precheckedGrants.roots
        : effectiveGrants(grantRequest, request.root);
      // MONO-509: the Linear write path is settled before anything of the attempt exists; a refusal spends nothing.
      // MONO-516: so are the CLI logins of the pinned roles, each in the profile it will run with.
      let linearPath, tools = pinned?.tools;
      const claudeSharedTools = Boolean(transport.resolveClaudeLinear);
      try {
        if (logins.refusal) throw new Error(logins.refusal);
        if (models.refusal) throw new Error(models.refusal);
        // Codex resolves Linear from the same server list and environment it uses to prepare the invocation.
        if (transport.prepareInvocation || claudeSharedTools) {
          if (tools === undefined && (claudeSharedTools || pinned?.mcpServers === undefined)) {
            const { config } = attemptModelConfig(request.worktree, request.base);
            tools = sharedToolUrls(orchestrationTools(config, request.packRoot), { cwd: request.worktree }, transport.transport);
          }
        } else linearPath = transport.resolveLinearPath?.({ cwd: request.worktree });
      }
      catch (error) {
        recordLaunchRefusal(request.root, request.issue, used + 1, error);
        throw error;
      }
      let prepared;
      try {
        // MONO-577: a grant the worker sandbox always denies is refused before the temporary path is chosen.
        transport.validateSandboxWrites?.(roots);
        prepared = transport.prepare?.(model_policy, { cwd: request.worktree,
          roots, tempDir: temporaryDirectory(transport, request, roots) });
      } catch (error) {
        recordLaunchRefusal(request.root, request.issue, used + 1, error);
        throw error;
      }
      const gates = request.gates ?? [];
      if (!Array.isArray(gates) || gates.some(g => typeof g !== "string" || !g.trim()) || new Set(gates).size !== gates.length) throw new Error("invalid dispatched gate list");
      const lifecycleMoves = request.lifecycle_moves ?? [];
      if (!Array.isArray(lifecycleMoves)) throw new Error("invalid lifecycle_moves");
      const attempt = used + 1;
      const log = path.join(request.root, "logs", `${request.issue}-mono-deliver-a${attempt}.jsonl`);
      fs.mkdirSync(path.dirname(log), { recursive: true });
      const fd = fs.openSync(log, "wx", 0o600); fs.fsyncSync(fd); fs.closeSync(fd); syncDir(path.dirname(log));
      const model_launch = { case: transport.transport, model_parameter: model_policy.model, effort_parameter: model_policy.effort,
        effort_source: "explicit", actual_model: null, evidence: "requested command parameters" };
      if (prepared) Object.assign(model_launch, { effort_source: "requested", effort_observed: null,
        auth_requested: prepared.auth.requested, auth_observed: prepared.auth.observed, auth_confirmed: prepared.auth.positive,
        delivery_differences: transport.deliveryDifferences });
      const entry = { issue: request.issue, transport: transport.transport, stage: "mono-deliver", attempt, ...launch,
        thread_id: transport.startupEvent ? crypto.randomUUID() : null, pid: null, worktree: request.worktree, branch: request.branch, product_name: request.product_name,
        ...(typeof request.config === 'string' ? { config: path.resolve(request.config) } : {}),
        packVersion: request.packVersion, sourceCommit: request.sourceCommit, surfaceRevision: request.surfaceRevision,
        packRoot: request.packRoot,
        skillsRoot: request.skillsRoot, spawned_at: new Date().toISOString(), risk: pinned?.risk ?? request.risk,
        last_activity_at: null, log, dispatchFile: request.dispatchFile,
        modelRoutes, model_policy, model_launch, model: model_policy.model, effort: model_policy.effort,
        writable_roots: roots, workerWritableRoots: roots, evidenceRoot: resolvedLocation(request.evidenceRoot), network_access: true, lifecycle_moves: lifecycleMoves,
        collectionRetries: deliveryConfig(request.config).collectionRetries,
        capsule: { phase: "code", head: worktreeGit(request.worktree, ["HEAD"]),
          open_queue: [], decisions: [], writable_roots: roots } };
      if (linearPath) entry.linearPath = linearPath;
      if (tools !== undefined) entry.tools = tools;
      if (claudeSharedTools) entry.claudeSharedTools = true;
      if (pinned?.mcpServers !== undefined) entry.mcpServers = pinned.mcpServers;
      entry.loginTargets = logins.records;
      if (gates.length) entry.gates = gates;
      if (prepared?.credentialPaths) entry.githubCredentialPaths = prepared.credentialPaths;
      if (prepared?.githubConfigDir) entry.githubConfigDir = prepared.githubConfigDir;
      const timing = workerTiming({ start: entry.spawned_at, counted: cap.counted + Number(!uncounted),
        cap: cap.limit, round: 1, limit: roundLimit(entry.risk) });
      let registered = false, hadAttemptsFile = false, hadAttempt = false, prevAttempt, hadEntry = false, prevEntry, hadUncountedFile = false, prevUncounted;
      try { return { entry, ...await launchTransport(request.root, entry, `${timing}\n\n${dispatch}`, false, prepared, { validatedRoots: roots, postSpawnRegistryLockOptions: preparation.postSpawnRegistryLockOptions, beforeSpawn({ spawned = false } = {}) {
        let haltedAfterSpawn = null;
        updateRegistryFiles(request.root, () => {
          if (spawned) {
            try { guard(request.root); }
            catch (error) { haltedAfterSpawn = error.message; }
          } else {
            guard(request.root);
          }
          const curRegistry = readRegistrySafe(request.root);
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
          ...(entry.mcpServers ? { mcpServers: entry.mcpServers, missingMcpServers: entry.missingMcpServers, disabledMcpServers: entry.disabledMcpServers } : {}),
          ...(entry.mcpToolHint ? { mcpToolHint: entry.mcpToolHint } : {}),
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
  const started = await confirmStartup(request.root, launched.entry, launched);
  return { attempt: launched.entry.attempt, ...started, ...(sameFamily ? { sameFamilyReview: sameFamily } : {}), collector: await startCollector(request.root, launched.entry) };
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
  // MONO-516: logins are checked before the per-attempt lock against the registered pins; under it the pins must be unchanged.
  const pinned = readRegistrySafe(request.root)[request.issue];
  if (pinned) checkEntry?.(pinned);
  if (pinned) checkWorkerVolumes(pinned, request.root);
  const logins = await checkLogins(pinned?.modelRoutes, pinned?.model_policy?.role, { transport: pinned?.transport });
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
  const launched = await withLock(attemptLockFile(request.root, request.issue), async () => {
    guard(request.root, true);
    const entry = readRegistrySafe(request.root)[request.issue];
    if (!entry || !identity(entry) || entry.stage !== "mono-deliver") throw new Error("no resumable delivery thread");
    checkEntry?.(entry);
    const transport = workerTransport(entry.transport) ?? workerTransport("codex-cli");
    checkCodexCompatibility({ root: request.root, transport: transport.transport, packVersion: entry.packVersion });
    if (!entry.thread_id && transport.transport !== "codex-cli" && transport.transport !== "agy-cli") throw new Error("no resumable delivery thread");
    // MONO-542: an attempt whose retire plan is unfinished is finished by retire.mjs, never resumed.
    const retiring = retireState(request.root, entry.issue, entry.attempt);
    if (retiring.unfinished || retiring.retired) throw new Error(`retire plan of ${entry.issue} a${entry.attempt} is unfinished; run the same retire.mjs command to finish it`);
    if (isLiveRegisteredWorker(entry)) throw new Error("worker process is still live; resume refused");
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
    const threadId = entry.thread_id ?? await readCodexThread(entry, transport);
    const context = threadId ? resumeText : `${fs.readFileSync(entry.dispatchFile, "utf8")}\n\n${resumeText}`;
    const timing = deliveryTiming(request.root, entry.issue, { entry, next: true });
    const prompt = [timing && workerTiming(timing), context, RESUME_RECONCILIATION].filter(Boolean).join('\n\n');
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
    // MONO-516: a resume runs the same pinned roles; a logged-out CLI refuses before the registry changes.
    if (canonical(entry.modelRoutes ?? null) !== canonical(pinned?.modelRoutes ?? null) ||
        entry.transport !== pinned?.transport || entry.model_policy?.role !== pinned?.model_policy?.role)
      throw new Error("registered pins changed during the login check; retry the resume");
    if (logins.refusal) throw new Error(logins.refusal);
    const roots = precheckedGrants &&
      precheckedGrants.key === grantKeyOf(entry) &&
      resolvedLocation(request.root) === precheckedGrants.resolvedRoot &&
      localGrantStamp(request.root, { extraFiles: stampFilesOf(entry) }) === precheckedGrants.stamp
      ? precheckedGrants.roots
      : effectiveGrants(entry, request.root);
    transport.assertStopped?.(entry);
    if (transport.startupEvent && !transport.workerRoles.includes(entry.model_policy.role)) throw new Error("registered worker role/transport mismatch");
    if (transport.prepare && !path.isAbsolute(entry.githubConfigDir ?? ""))
      throw new Error("GitHub private configuration directory missing; reconcile the pinned attempt before resume");
    transport.validateRoute?.(entry.modelRoutes?.roles[entry.model_policy.role], entry.model_policy.role);
    const prepared = transport.prepare?.(entry.modelRoutes.roles[entry.model_policy.role], { cwd: entry.worktree,
      roots, tempDir: temporaryDirectory(transport, entry, roots),
      githubConfigDir: entry.githubConfigDir, previousCredentialPaths: entry.githubCredentialPaths });
    // MONO-509: a resume keeps the Linear path its attempt launched with and refuses when it is gone; an older entry
    // without one launched on the MCP path (with apps disabled) and stays there.
    // MONO-572: a claude-cli attempt from before Linear access resumes without a server (legacyLinearPath).
    const linearPath = transport.prepareInvocation || entry.claudeSharedTools ? null : transport.resolveLinearPath?.({
      recorded: entry.linearPath ?? transport.legacyLinearPath ?? { kind: "mcp" }, cwd: entry.worktree });
    const updated = { ...entry, thread_id: threadId, ...(linearPath ? { linearPath } : {}), loginTargets: logins.records,
      capsule: { ...entry.capsule, writable_roots: roots }, writable_roots: roots, workerWritableRoots: roots };
    delete updated.stopRequested;
    if (pins?.tools !== undefined) updated.tools = pins.tools;
    if (transport.prepareInvocation && pins?.mcpServers !== undefined) updated.mcpServers = pins.mcpServers;
    if (addition && (!(transport.prepareInvocation || entry.claudeSharedTools) || !updated.tools))
      throw new Error("addTool requires an attempt with a shared tool list");
    const additions = entry.toolAdditions ?? [];
    const newTool = addition && ![...updated.tools, ...additions].some(tool => tool.name === addition.name);
    if (newTool) {
      const definition = orchestrationTools({}, entry.packRoot).find(tool => tool.name === addition.name);
      updated.toolAdditions = [...additions, { ...definition, name: addition.name, reason: addition.reason.trim() }];
    }
    if (prepared?.credentialPaths) updated.githubCredentialPaths = [...new Set([...(entry.githubCredentialPaths ?? []), ...prepared.credentialPaths])];
    let change = null, retry = null;
    let pendingChange = null;
    let registered = false;
    const spawned = await launchTransport(request.root, updated, prompt, true, prepared, { validatedRoots: roots, postSpawnRegistryLockOptions: options.postSpawnRegistryLockOptions, beforeSpawn({ spawned: alreadySpawned = false } = {}) {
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
        if (transport.verifyIdentity) validateTaskChange(path.dirname(entry.pins.file), request.taskChange, resumeText);
        else change = recordTaskChange(path.dirname(entry.pins.file), request.taskChange, resumeText);
      }
      // A review retry is recorded at delivery too; the gate reads it only against an environmental streak.
      if (request.reviewRetry) retry = recordReviewRetry(path.dirname(entry.pins.file));
      if (updated.tools && (transport.prepareInvocation || entry.claudeSharedTools))
        appendLog(entry.log, { type: "mono.tools", attempt: entry.attempt, mcpServers: updated.mcpServers,
          missingMcpServers: updated.missingMcpServers, disabledMcpServers: updated.disabledMcpServers,
          mcpToolHint: updated.mcpToolHint, toolAdditions: updated.toolAdditions });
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
    if (request.taskChange !== undefined && transport.verifyIdentity) {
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
  });
  if (launched.waiting) return launched;
  const collector = await startCollector(request.root, launched.entry);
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

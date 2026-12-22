#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import { atomicJson, changedPaths, canonical, digest, readJson, isMain, runtimePackRoot, withLock, withLockSync, reclaimLock, lockTreeDead, processStart, resolvedLocation, validateEvidenceGrants, packLayout, deliveryConfig, REVIEW_PRODUCER } from "../runtime.mjs";
import { commandFlags, allowedFlags, registryEntry, admitCollection, CollectionAdmissionRefusal, effectivePins, pinnedShipPolicy, retireFiles, taskChanges } from "./command-state.mjs";
import { cleanRounds, needsGreptileCalls, needsGreptileDecision, withHostRunLock, readLedger, inFlight, admissionFor, recordResult, roundRequestName, collectorLock, requestDigest, ownsHostRun, hostRunsInProgress, recoverHostRun, screenCheckHold, spentRounds, screenCheckRequestFile, writeScreenCheckRequest, writeLiveRunRequest, beginCollection, collectionReceiptFiles, RoundWaiting, verificationCommandMatches, readCiFallback, writeCiFallback, readCiVerified, writeCiVerified, clearCiVerified, isMonoCiReview, COLLECTOR_HEARTBEAT_MS, writeCollectorHeartbeat } from "../review-rounds.mjs";
import { readCommitCheckRuns, evaluateNamedCheckRuns } from "./landing-guard.mjs";
import { aliveFile, collectRemarksOnce, proposalFile } from "../remark-check.mjs";

import { readBaseConfig } from '../settings.mjs';
import { GREPTILE_CHECK, observationRequest, observeGreptileComments, decisionFile, greptileDecisionBinding, greptileDecisionInput, greptileRequestFile, publishGreptileCall, publishGreptileDecision } from '../greptile-ship.mjs';
import { ghJson, githubRepo, pushesTo } from '../pr-publications.mjs';

export function releaseTextOnly(worktree, base, head) {
  return changedPaths(worktree, base, head).every(file => {
    if (['CHANGELOG.md', 'VERSION', 'UPGRADING.md'].includes(file) || file.startsWith('changelog.d/')) return true;
    if (!['.claude-plugin/plugin.json', '.codex-plugin/plugin.json'].includes(file)) return false;
    try {
      const { version: before, ...old } = readBaseConfig(worktree, base, file) ?? {};
      const { version: after, ...current } = readBaseConfig(worktree, head, file) ?? {};
      return typeof before === 'string' && typeof after === 'string' && before !== after && canonical(old) === canonical(current);
    } catch (error) {
      if (error instanceof SyntaxError) return false;
      throw error;
    }
  });
}

const originUrl = cwd => execFileSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8' }).trim();

export function decideGreptile(options, io, automatic = false) {
  return publishForCleanRound(options, io, automatic ? 'auto' : 'manual');
}

async function publishForCleanRound(options, { json = ghJson, verify } = {}, operation) {
  const automatic = operation !== 'manual';
  const { root, issue, attempt, repo, number, head } = options;
  const decision = automatic ? null : greptileDecisionInput(options.decision, options.reason);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || !Number.isSafeInteger(number) || number < 1 || !/^[a-f0-9]{40}$/.test(head ?? ''))
    throw new Error('collector decide requires --repo, --pr and --head');
  if (hostRunsInProgress(root).length) throw new Error('Greptile decision waits for host verification to settle');
  const entry = registryEntry(root, issue, attempt), pins = effectivePins(entry);
  const origin = originUrl(entry.worktree);
  if (!pushesTo(origin, repo) || (automatic && repo !== pins.shipRepo)) throw new Error('PR repository differs from this attempt origin');
  validateEvidenceGrants(pins.evidenceRoot, [pins.worktree, pins.root, ...pins.workerWritableRoots]);
  const clean = cleanRounds(readLedger(root, issue, attempt));
  const request = clean.findLast(({ admission }) => admission.request.head === head)?.admission.request;
  if (!request) throw new Error('no clean review receipt for this PR head in this attempt');
  const policy = pinnedShipPolicy(request);
  const mode = policy.effectiveGreptileMode ?? policy.shipBotMode;
  if (operation === 'publish-silence') {
    if (mode === 'on-demand' || mode === 'none' || (mode !== 'own' && !policy.botChecks.includes(GREPTILE_CHECK)))
      throw new Error('silence call requires Greptile own or botChecks mode');
  } else if (mode !== 'on-demand') throw new Error('decide requires Greptile on-demand');
  const checkPr = (pr, base = pr.base?.sha) => {
    if (pr.state !== 'open' || pr.head?.sha !== head || pr.head.ref !== pins.branch ||
        pr.head.repo?.full_name?.toLowerCase() !== repo.toLowerCase() || pr.base?.sha !== base)
      throw new Error('PR branch, head or base differs from this attempt');
  };
  const pr = json('api', `repos/${repo}/pulls/${number}`);
  checkPr(pr);
  // Verify the admitted request by collection ID, even if a later receipt replaced the mutable head file.
  const checkReceipt = verify ?? (await import('../gate.mjs')).verifyPreflight;
  const proof = await checkReceipt(request, { head, baseRefOid: pr.base.sha });
  const io = { json, beforeWrite: current => {
    checkPr(current, pr.base.sha);
    const currentEntry = registryEntry(root, issue, attempt);
    if (currentEntry.pins.digest !== entry.pins.digest || !pushesTo(originUrl(entry.worktree), repo))
      throw new Error('attempt changed before Greptile publication');
  } };
  if (operation === 'publish') return publishGreptileCall({ repo, number, head, preflight: request }, io);
  if (operation === 'publish-silence')
    return publishGreptileCall({ repo, number, head, reason: 'Greptile пока не начал ревью', oncePerPr: true, checkActivity: true, history: request }, io);
  const releaseOnly = automatic && releaseTextOnly(entry.worktree, readJson(proof.receipt.path).receipt.base, head);
  return publishGreptileDecision({ root, repo, number, head, ...decision, evidenceRoot: pins.evidenceRoot,
    excluded: [pins.worktree, ...(pins.workerWritableRoots ?? [])],
    firstCleanAt: clean[0].result.recordedAt, automatic, releaseOnly, binding: greptileDecisionBinding(request, repo, number) },
  { ...io, guard: publish => withHostRunLock(root, () => {
    if (hostRunsInProgress(root).length) throw new Error('Greptile decision waits for host verification to settle');
    return publish();
  }) });
}

const lockPath = ({ root, issue, attempt }) => collectorLock(root, issue, attempt);
const logPath = ({ root, issue, attempt }) => path.join(root, "reports", `${issue}-collector-a${attempt}.log`);
const noted = new Map();
const hostCheckpoints = new WeakMap();
const ciNextPoll = new Map();
export const CI_API_SILENCE_MS = 2 * 60_000;
export const CI_MAX_WAIT_SEC = 60 * 60;
export const CI_APPEAR_WAIT_MS = 10 * 60_000;
const CI_POLL_INTERVAL_MS = 15_000;
const CI_FALLBACK_CONCLUSIONS = new Set(["skipped", "neutral"]);
function log(options, text) { fs.appendFileSync(logPath(options), `${new Date().toISOString()} ${text}\n`); }

function ciRepoFor(entry, pins) {
  const origin = originUrl(entry.worktree);
  const repo = typeof pins.shipRepo === "string" && pins.shipRepo.trim() ? pins.shipRepo.trim() : githubRepo(origin);
  if (!repo || !pushesTo(origin, repo)) throw new Error("CI wait: PR repository differs from attempt origin");
  return repo;
}

function defaultReadPrHead(repo, branch, json = ghJson) {
  const prs = json("pr", "list", "--repo", repo, "--head", branch, "--state", "open",
    "--json", "number,headRefOid,isCrossRepository").filter(pr => !pr.isCrossRepository);
  if (!prs.length) return null;
  if (prs.length !== 1) throw new Error("ambiguous open PR for attempt branch");
  return prs[0].headRefOid;
}

function defaultCheckGitRemote(worktree, baseRef) {
  const ref = execFileSync("git", ["rev-parse", "--symbolic-full-name", baseRef], { cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const remote = ref.startsWith("refs/remotes/")
    ? execFileSync("git", ["remote"], { cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n")
        .sort((a, b) => b.length - a.length).find(name => name && ref.startsWith(`refs/remotes/${name}/`)) ?? "origin"
    : "origin";
  execFileSync("git", ["ls-remote", "--exit-code", remote, "HEAD"], {
    cwd: worktree, encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"],
  });
}

function ciWaitFile(evidenceRoot, head) {
  const root = fs.realpathSync(evidenceRoot);
  const dir = path.join(root, "ci-wait");
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) throw new Error(`ci-wait: symlink or non-directory: ${dir}`);
  if (!stat) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${head}.json`);
  const fstat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (fstat && (fstat.isSymbolicLink() || !fstat.isFile())) throw new Error(`ci-wait: symlink or non-file: ${file}`);
  return file;
}

function loadOrInitCiWait(evidenceRoot, { head, repo, check, waitSec, nowMs }) {
  const file = ciWaitFile(evidenceRoot, head);
  if (fs.existsSync(file)) {
    const saved = readJson(file);
    if (saved?.head === head && saved.repo === repo && saved.check === check &&
        Number.isFinite(Date.parse(saved.firstObservedAt))) {
      // Preserve firstObservedAt and absentSince across restarts; ceiling is never extended.
      const deadlineAt = new Date(Date.parse(saved.firstObservedAt) + waitSec * 1000).toISOString();
      const absentSince = typeof saved.absentSince === "string" && Number.isFinite(Date.parse(saved.absentSince))
        ? saved.absentSince
        : null;
      return {
        file,
        state: {
          ...saved,
          waitSec,
          deadlineAt,
          absentSince,
          everAppeared: Boolean(saved.everAppeared),
          startedCollections: Array.isArray(saved.startedCollections) ? saved.startedCollections : [],
        },
      };
    }
  }
  const firstObservedAt = new Date(nowMs).toISOString();
  const state = {
    head,
    repo,
    check,
    waitSec,
    firstObservedAt,
    deadlineAt: new Date(nowMs + waitSec * 1000).toISOString(),
    apiSilentSince: null,
    absentSince: null,
    everAppeared: false,
    startedCollections: [],
  };
  atomicJson(file, state);
  return { file, state };
}

// MONO-885 (U7, U8, U10) & MONO-1037: wait for pinned CI check on the exact requested head BEFORE beginCollection,
// keeping the collection unregistered and host verification slots free while CI runs.
export async function waitCiBeforeCollection(options, entry, admission, pins, io = {}) {
  const request = admission.request;
  const head = request.head;
  const ciPin = pins.ciVerification;
  const waitSec = ciPin.waitSec ?? CI_MAX_WAIT_SEC;
  const evidenceRoot = validateEvidenceGrants(request.evidenceRoot, [request.root, request.worktree, ...request.workerWritableRoots, ...entry.workerWritableRoots]);
  fs.mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });
  const now = () => (io.now ? io.now() : Date.now());
  const apiSilenceMs = io.apiSilenceMs ?? options.ciApiSilenceMs ?? CI_API_SILENCE_MS;
  const appearWaitMs = io.appearWaitMs ?? options.ciAppearWaitMs ?? CI_APPEAR_WAIT_MS;
  const effectiveAppearMs = Math.min(appearWaitMs, waitSec * 1000);
  const pollIntervalMs = io.pollIntervalMs ?? options.ciPollMs ?? CI_POLL_INTERVAL_MS;
  const repo = io.repo ?? ciRepoFor(entry, pins);
  const readPrHead = io.readPrHead ?? (() => defaultReadPrHead(repo, pins.branch, io.json));
  const readChecks = io.readChecks ?? (() => readCommitCheckRuns(repo, head, io.readPage ? { readPage: io.readPage } : {}));
  const checkGitRemote = io.checkGitRemote ?? (() => defaultCheckGitRemote(entry.worktree, pins.baseRef));

  const endWait = (outcome) => {
    ciNextPoll.delete(admission.collectionId);
    log(options, `ci wait end ${head} ${outcome}`);
  };

  // Re-verify live PR head before every terminal CI/fallback outcome (U8).
  const confirmPrHead = async () => {
    try {
      const liveHead = await readPrHead();
      if (liveHead !== head) {
        clearCiVerified(head, entry.pins);
        if (liveHead) {
          endWait("head-changed");
          return { action: "refuse", reason: `PR head moved to ${liveHead}; request for ${head} is stale, request the new head` };
        }
        endWait("pr-closed");
        return { action: "refuse", reason: `no open PR found for ${head}` };
      }
    } catch { /* keep already-confirmed head if second read blips */ }
    return null;
  };

  const handleFallback = async (code, reason, { checkHead = true } = {}) => {
    if (checkHead) {
      const headMismatch = await confirmPrHead();
      if (headMismatch) return headMismatch;
    }
    clearCiVerified(head, entry.pins);
    if (pins.hostVerification === true) {
      if (io.hostAvailable && !io.hostAvailable()) {
        endWait("fallback-unavailable");
        return { action: "refuse", reason: `CI fallback (${reason}): host verification unavailable and worker verification is not allowed` };
      }
      endWait(`fallback-host-${code}`);
      return { action: "host-fallback", reason };
    }
    const existing = readCiFallback(head, entry.pins);
    if (existing && request.workerVerification) {
      endWait(`fallback-worker-ready-${code}`);
      return { action: "worker-fallback-ready", reason };
    }
    if (existing && !request.workerVerification) {
      endWait("fallback-unavailable");
      return { action: "refuse", reason: `CI fallback (${reason}): host verification is disabled and workerVerification is missing; run full verification and request ${head} with workerVerification {head, exitCode: 0}` };
    }
    writeCiFallback(head, reason, entry.pins);
    endWait(`fallback-worker-${code}`);
    return { action: "refuse", reason: `CI fallback (${reason}): run full verification on ${head} and send a new round request with workerVerification {head, exitCode: 0}` };
  };

  // Worker fallback retry: this attempt has no hostVerification, fallback was already recorded for this exact head,
  // and the worker sent its new request with workerVerification. Do not re-wait waitSec; only verify head/red CI.
  if (!pins.hostVerification && request.workerVerification && readCiFallback(head, entry.pins)) {
    try {
      const liveHead = await readPrHead();
      if (liveHead && liveHead !== head) {
        clearCiVerified(head, entry.pins);
        return { action: "refuse", reason: `PR head moved to ${liveHead}; request for ${head} is stale, request the new head` };
      }
    } catch { /* API may still be unavailable; proceed with recorded fallback */ }
    try {
      const runs = await readChecks();
      const evaluated = evaluateNamedCheckRuns(runs, ciPin.check);
      if (evaluated.state === "completed" && evaluated.conclusion !== "success" && !CI_FALLBACK_CONCLUSIONS.has(evaluated.conclusion)) {
        clearCiVerified(head, entry.pins);
        return { action: "refuse", reason: `CI check ${ciPin.check} on ${head} concluded ${evaluated.conclusion}; fix or manually rerun CI and request again` };
      }
    } catch { /* API may still be unavailable; proceed with recorded fallback */ }
    try {
      const liveHead = await readPrHead();
      if (liveHead && liveHead !== head) {
        clearCiVerified(head, entry.pins);
        return { action: "refuse", reason: `PR head moved to ${liveHead}; request for ${head} is stale, request the new head` };
      }
    } catch { /* API may still be unavailable; proceed with recorded fallback */ }
    clearCiVerified(head, entry.pins);
    return { action: "worker-fallback-ready", reason: "recorded CI fallback" };
  }

  const nowMs = now();
  const { file, state } = loadOrInitCiWait(evidenceRoot, { head, repo, check: ciPin.check, waitSec, nowMs });
  if (!state.startedCollections.includes(admission.collectionId)) {
    state.startedCollections = [...state.startedCollections, admission.collectionId];
    atomicJson(file, state);
    log(options, `ci wait start ${head}`);
  }

  const nextAt = ciNextPoll.get(admission.collectionId) ?? 0;
  if (pollIntervalMs > 0 && nowMs < nextAt) {
    throw new RoundWaiting(`waiting for CI check ${ciPin.check} on ${head}`);
  }
  ciNextPoll.set(admission.collectionId, nowMs + pollIntervalMs);

  const deadlineMs = Date.parse(state.deadlineAt);
  const appearSec = Math.round(effectiveAppearMs / 1000);
  const recordApiSilence = async (errMsg, { checkHead = true } = {}) => {
    const checkNow = now();
    if (!state.apiSilentSince) {
      state.apiSilentSince = new Date(checkNow).toISOString();
      atomicJson(file, state);
    }
    const silentFor = checkNow - Date.parse(state.apiSilentSince);
    if (silentFor >= apiSilenceMs) {
      return handleFallback("api-silent", `check-runs API silent for ${Math.round(silentFor / 1000)}s: ${errMsg}`, { checkHead });
    }
    if (checkNow >= deadlineMs) {
      return handleFallback("deadline", `CI check ${ciPin.check} unavailable at ${waitSec}s ceiling: ${errMsg}`, { checkHead });
    }
    throw new RoundWaiting(`waiting for CI check-runs API on ${head} (${errMsg})`);
  };

  let prHead;
  try {
    prHead = await readPrHead();
  } catch (error) {
    // Distinguish whole GitHub unreachable (fail on git fetch as before, U8) from API-only silence.
    try {
      await checkGitRemote();
    } catch {
      clearCiVerified(head, entry.pins);
      endWait("github-unreachable");
      return { action: "github-unreachable", reason: error.message };
    }
    return recordApiSilence(error.message, { checkHead: false });
  }

  if (prHead && prHead !== head) {
    clearCiVerified(head, entry.pins);
    endWait("head-changed");
    return { action: "refuse", reason: `PR head moved to ${prHead}; request for ${head} is stale, request the new head` };
  }
  if (!prHead) {
    const checkNow = now();
    let prDirty = false;
    if (state.apiSilentSince !== null) {
      state.apiSilentSince = null;
      prDirty = true;
    }
    if (!state.absentSince) {
      state.absentSince = new Date(checkNow).toISOString();
      prDirty = true;
    }
    if (prDirty) atomicJson(file, state);
    const absentFor = checkNow - Date.parse(state.absentSince);
    if (absentFor >= effectiveAppearMs) {
      return handleFallback(
        state.everAppeared ? "deadline" : "never-appeared",
        state.everAppeared
          ? `no open PR found for ${head} for ${appearSec}s`
          : `no open PR found for ${head}; CI check ${ciPin.check} never appeared after ${appearSec}s`,
        { checkHead: false },
      );
    }
    if (checkNow >= deadlineMs) {
      return handleFallback(
        state.everAppeared ? "deadline" : "never-appeared",
        state.everAppeared
          ? `no open PR found for ${head} at ${waitSec}s ceiling`
          : `no open PR found for ${head}; CI check ${ciPin.check} never appeared by ${waitSec}s ceiling`,
        { checkHead: false },
      );
    }
    throw new RoundWaiting(`waiting for open PR on ${head} for CI check ${ciPin.check}`);
  }

  let runs;
  try {
    runs = await readChecks();
  } catch (error) {
    try {
      await checkGitRemote();
    } catch {
      clearCiVerified(head, entry.pins);
      endWait("github-unreachable");
      return { action: "github-unreachable", reason: error.message };
    }
    return recordApiSilence(error.message, { checkHead: true });
  }
  let stateDirty = false;
  if (state.apiSilentSince !== null) {
    state.apiSilentSince = null;
    stateDirty = true;
  }

  const evaluated = evaluateNamedCheckRuns(runs, ciPin.check);
  if (evaluated.state === "completed") {
    if (!state.everAppeared || state.absentSince !== null) {
      state.everAppeared = true;
      state.absentSince = null;
      stateDirty = true;
    }
    if (stateDirty) atomicJson(file, state);
    const headMismatch = await confirmPrHead();
    if (headMismatch) return headMismatch;

    if (evaluated.conclusion === "success") {
      writeCiVerified(head, { check: ciPin.check, runId: evaluated.selected.id }, entry.pins);
      endWait("success");
      return { action: "ci-verified", runId: evaluated.selected.id };
    }
    if (CI_FALLBACK_CONCLUSIONS.has(evaluated.conclusion)) {
      return handleFallback(evaluated.conclusion, `CI check ${ciPin.check} concluded ${evaluated.conclusion} on ${head}`, { checkHead: false });
    }
    clearCiVerified(head, entry.pins);
    fs.rmSync(file, { force: true });
    endWait(`red-${evaluated.conclusion}`);
    return { action: "refuse", reason: `CI check ${ciPin.check} on ${head} concluded ${evaluated.conclusion}; fix or manually rerun CI and request again` };
  }

  const checkNow = now();
  if (evaluated.state === "absent") {
    if (!state.absentSince) {
      state.absentSince = new Date(checkNow).toISOString();
      stateDirty = true;
    }
    if (stateDirty) atomicJson(file, state);
    const absentFor = checkNow - Date.parse(state.absentSince);
    if (absentFor >= effectiveAppearMs) {
      return handleFallback(
        state.everAppeared ? "deadline" : "never-appeared",
        state.everAppeared
          ? `CI check ${ciPin.check} absent on ${head} for ${appearSec}s`
          : `CI check ${ciPin.check} never appeared on ${head} after ${appearSec}s`,
        { checkHead: true },
      );
    }
    if (checkNow >= deadlineMs) {
      return handleFallback(
        state.everAppeared ? "deadline" : "never-appeared",
        state.everAppeared
          ? `CI check ${ciPin.check} absent at ${waitSec}s ceiling on ${head}`
          : `CI check ${ciPin.check} never appeared on ${head} by ${waitSec}s ceiling`,
        { checkHead: true },
      );
    }
    throw new RoundWaiting(`waiting for CI check ${ciPin.check} (absent) on ${head}`);
  }

  if (!state.everAppeared || state.absentSince !== null) {
    state.everAppeared = true;
    state.absentSince = null;
    stateDirty = true;
  }
  if (stateDirty) atomicJson(file, state);
  if (checkNow >= deadlineMs) {
    return handleFallback("deadline", `CI check ${ciPin.check} still pending at ${waitSec}s ceiling on ${head}`, { checkHead: true });
  }
  throw new RoundWaiting(`waiting for CI check ${ciPin.check} (${evaluated.state}) on ${head}`);
}
// Repeated attention for the same subject is logged once per collector process.
function attention(options, subject, text) {
  if (noted.get(subject) === text) return;
  noted.set(subject, text); log(options, `attention: ${text}`);
}
// The receipt is trusted because evidenceRoot is outside every worker grant (launch and gate check it);
// it is a regular file named by its runId in history and bound to the admitted request.
function verifyReceipt(file, request) {
  const envelope = readJson(file), receipt = envelope.receipt;
  if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink() ||
      receipt?.producer !== REVIEW_PRODUCER || !/^[a-f0-9-]{36}$/.test(receipt.runId ?? "") ||
      fs.realpathSync(file) !== path.join(fs.realpathSync(request.evidenceRoot), "history", `${receipt.runId}.json`)) throw new Error("invalid history receipt");
  const expected = { ...(request.packRoot ? { packRoot: request.packRoot } : {}), collectionId: request.collectionId, head: request.head, product: request.product, skillsRoot: request.skillsRoot,
    ...(request.pins ? { pins: request.pins } : {}),
    root: fs.realpathSync(request.root), worktree: fs.realpathSync(request.worktree), evidenceRoot: fs.realpathSync(request.evidenceRoot),
    risk: request.risk, critical: request.critical, workerWritableRoots: request.workerWritableRoots.map(resolvedLocation).sort(),
    modelRoutes: request.modelRoutes ?? null };
  for (const [name, value] of Object.entries(expected)) if (canonical(receipt[name] ?? null) !== canonical(value)) throw new Error(`receipt binding mismatch: ${name}`);
  if (!verificationCommandMatches(receipt.verification, request.verification)) throw new Error("receipt binding mismatch: verification");
  return envelope;
}
// Shared collector verdict via the single verification judge in gate.mjs (MONO-884 U10).
export async function isCleanCollectedReceipt(receipt, request, pins) {
  try {
    const { validatePreflight } = await import('../gate.mjs');
    validatePreflight(receipt, request.head, receipt.base, { pins, binding: request.pins, expectedVerification: request.verification });
    return true;
  } catch { return false; }
}
// A gate that died during its host verification left the marker: what that run may have written is never a
// receipt. Its group is stopped and the evidence settled before any receipt is read; while the group may
// still live, the round stays in flight.
async function settleHostRun(options, request, started, observed) {
  let settled;
  try {
    if (!request.pins?.file) return;
    const markerState = observed?.markerState;
    if (!markerState && !ownsHostRun(request.evidenceRoot, request.collectionId, request.pins.file)) return;
    const gate = observed?.gate ?? collectionStart(started)?.gate;
    if (gate && !lockTreeDead(gate)) throw new Error("gate with a host verification run live/unverified; retry refused");
    settled = await recoverHostRun(request.evidenceRoot, request.collectionId, request.pins.file, { binding: request.pins, markerState });
  }
  catch (error) { throw new GateAlive(error.message); }
  if (settled) log(options, `collection ${request.collectionId}: interrupted host verification settled: ${settled}`);
  if (observed?.markerState && settled?.startsWith("evidence changed during host verification")) return settled;
}
function historyReceipt(request) {
  const matches = collectionReceiptFiles(request.evidenceRoot, request.collectionId, request.pins);
  if (matches.length > 1) throw new Error("multiple history receipts for collectionId");
  return matches.length ? { file: matches[0], envelope: verifyReceipt(matches[0], request) } : null;
}
// A live or unverified gate keeps its round in flight: it may still write a receipt.
class GateAlive extends Error {}
function collectionStart(file) {
  try { return readJson(file); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw new GateAlive(`previous gate record unavailable; retry refused: ${error.message}`);
  }
}
// Not a collection window: a safety ceiling for a gate stuck outside the reviewer time limits
// (for example a blocking Git read). Past it the gate group is stopped and the round fails.
export const GATE_STUCK_MS = 2 * 60 * 60 * 1000;
async function stopGate(gate) {
  // macOS answers a group signal with EPERM once every member is a zombie, and a gate that just ended
  // stays one until this event loop reaps it: probe again after waiting, as for a live group.
  const signal = name => {
    try { process.kill(-gate.processGroup, name); }
    catch (error) { if (!['ESRCH', 'EPERM'].includes(error.code) && !lockTreeDead(gate)) throw error; }
  };
  for (const name of ['SIGTERM', 'SIGKILL']) {
    try { if (lockTreeDead(gate)) return; } catch {} // Unknown telemetry still requires termination.
    signal(name);
    const until = Date.now() + 2000;
    do {
      try { if (lockTreeDead(gate)) return; }
      catch {} // Still escalate to KILL; unavailable telemetry never authorizes retry.
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < until);
  }
  throw new GateAlive('gate descendants live/unverified; retry refused');
}
async function runGate(options, request, running, heldLock = null, startedFile = null, observed = null) {
  const file = path.join(options.root, "reports", `${options.issue}-collector-a${options.attempt}-request.json`);
  atomicJson(file, request);
  const script = packLayout(request.packRoot ?? request.skillsRoot).script("gate.mjs");
  // Release the isolated gate only after its incarnation is durably registered.
  // Parent death before release closes stdin, so no unregistered gate can run.
  // Each reviewer role has its own time limit, so a hung CLI ends the gate. The gate also
  // holds the safety ceiling itself, on wall-clock time (sleep pauses timers), so it ends
  // even when its collector died.
  // MONO-507: time the gate spends queued for a host slot extends the ceiling: inside the gate from its own count,
  // here from the wait file the gate keeps current while it waits.
  const ceilingAt = Date.now() + (options.gateStuckMs ?? GATE_STUCK_MS);
  const waitFile = path.join(options.root, "reports", `${options.issue}-collector-a${options.attempt}-slot-wait.json`);
  fs.rmSync(waitFile, { force: true });
  const slotWait = () => { try { return Math.max(0, Number(readJson(waitFile).waitMs) || 0); } catch { return 0; } };
  const runner = `let token=""; for await (const chunk of process.stdin) token += chunk;
if (token !== "go\\n") process.exit(1);
setInterval(() => { if (Date.now() >= ${ceilingAt} + (globalThis.monoHostSlotWaitMs?.() ?? 0)) { try { process.kill(-process.pid, 'SIGKILL'); } catch { process.exit(1); } } }, 1000).unref();
process.argv = ${JSON.stringify([process.execPath, script, "preflight", "--request", file])};
if (process.send && ${!!observed}) {
  process.channel.unref();
  globalThis.monoHostRunCheckpoint = markerState => new Promise((resolve, reject) => {
    if (markerState === null && !process.connected) return resolve();
    process.send({ markerState }, error => {
      if (error && (markerState !== null || process.connected)) reject(error);
      else resolve();
    });
  });
}
try { await import(${JSON.stringify(pathToFileURL(script).href)}); }
catch (error) { console.error(error); process.exitCode = 1; }`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", runner], { detached: true, stdio: observed ? ["pipe", "pipe", "pipe", "ipc"] : ["pipe", "pipe", "pipe"], env: { ...process.env, MONO_HOST_SLOTS_WAIT_FILE: waitFile,
    // MONO-542: the review records pid, start time and group of every reviewer it launches in this started file.
    ...(startedFile ? { MONO_REVIEW_PROCESSES_FILE: startedFile } : {}) } });
  const locks = [lockPath(options), heldLock].filter(Boolean);
  child.stdin.on("error", () => {}); // Child exit may close the release pipe.
  if (observed) child.on("message", ({ markerState }) => {
    if (markerState?.collectionId === request.collectionId && markerState.pinsFile === request.pins.file) observed.markerState = markerState;
    if (markerState === null && observed.markerState) observed.markerState = null;
  });
  let gate;
  try {
    const procStart = processStart(child.pid);
    if (!procStart) throw new Error("gate process incarnation unavailable");
    gate = { pid: child.pid, procStart, processGroup: child.pid };
    if (observed) observed.gate = gate;
    running.registerGate(gate);
    if (startedFile) atomicJson(startedFile, { ...readJson(startedFile), gate });
    for (const lock of locks) {
      if (!fs.existsSync(lock)) { if (lock === heldLock) throw new Error("held head lock disappeared"); continue; }
      const holder = readJson(lock);
      if (holder.pid !== process.pid) throw new Error(`operation locked: ${lock}; foreign holder`);
      atomicJson(lock, { ...holder, gate });
    }
    child.stdin.end("go\n");
  } catch (error) {
    child.stdin.destroy(); child.kill();
    throw new GateAlive(`gate registration unverified; retry refused: ${error.message}`);
  }
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { output = (output + data).slice(-64 * 1024); fs.appendFileSync(logPath(options), data); });
  // Wait for the leader to exit, not for its pipes to close: a descendant may hold them open.
  const closed = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  let stuck = false, ceiling;
  await new Promise((resolve, reject) => {
    child.once("error", reject); child.once("exit", resolve);
    ceiling = setInterval(() => { if (Date.now() >= ceilingAt + slotWait()) { stuck = true; resolve(); } }, 250);
  });
  clearInterval(ceiling);
  if (stuck) await stopGate(gate);
  const settle = ms => Promise.race([closed.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), ms))]);
  const drained = await settle(2000);
  // A finished leader can leave children surviving independently.
  // Keep the group recorded until telemetry proves the whole group dead.
  let dead = false;
  try { dead = lockTreeDead(gate); } catch {} // Force teardown if telemetry is unavailable.
  if (!dead) await stopGate(gate);
  if (!drained) await settle(2000);
  child.stdout.destroy(); child.stderr.destroy();
  for (const lock of locks) if (fs.existsSync(lock)) {
    const holder = readJson(lock);
    if (holder.pid === process.pid && holder.gate?.pid === child.pid) { delete holder.gate; atomicJson(lock, holder); }
  }
  if (stuck) throw new Error("gate stuck past the safety ceiling; its process group was stopped");
  const answer = output.split("\n").reverse().find(line => /^gate preflight: (pass|fail): .+/.test(line));
  if (!answer) throw new Error("gate terminated without an answer; retain history for reconciliation");
  return answer;
}
async function collection(options, entry, admission, pins, running, { useHost = pins.hostVerification === true } = {}) {
  const request = admission.request;
  const evidenceRoot = validateEvidenceGrants(request.evidenceRoot, [request.root, request.worktree, ...request.workerWritableRoots, ...entry.workerWritableRoots]);
  const headLock = path.join(evidenceRoot, `${request.head}.collect.lock`);
  const retries = entry.collectionRetries ?? deliveryConfig().collectionRetries;
  const started = path.join(options.root, "consumed", `${options.issue}-a${options.attempt}`, "collections", `${admission.collectionId}.json`);
  // A resumed collector can find a gate registered by a collector that exited before it reconciled.
  const previousGate = collectionStart(started)?.gate;
  if (previousGate) running.registerGate(previousGate);
  await settleHostRun(options, request, started);
  const ensurePriorGateDead = async () => {
    const prior = collectionStart(started);
    if (prior && prior.requestDigest !== admission.requestDigest) throw new Error("collection retry admission mismatch");
    if (prior?.gate) {
      let dead;
      try { dead = lockTreeDead(prior.gate); } catch (error) { throw new GateAlive(`previous gate telemetry unavailable; retry refused: ${error.message}`); }
      // A gate left by a dead collector is stopped once it passes the same safety ceiling.
      if (!dead && Date.now() - Date.parse(prior.startedAt) > (options.gateStuckMs ?? GATE_STUCK_MS)) { await stopGate(prior.gate); dead = true; }
      if (!dead) throw new GateAlive('previous gate descendants live/unverified; retry refused');
    }
    return prior;
  };
  let found = historyReceipt(request);
  if (found) await ensurePriorGateDead();
  // MONO-481 pinned screenCheck: until the host has a result for this head the round stays in flight without a gate
  // launch (the worker keeps waiting on wait-round); mismatches go to the gate, which refuses them with a receipt.
  // While it waits, a note in the host-owned ledger makes the watcher report EVENT:screen-check to the orchestrator.
  const note = screenCheckRequestFile(options.root, options.issue, options.attempt);
  if (!found && entry.pins) {
    const hold = screenCheckHold({ pins, binding: entry.pins, spent: spentRounds(evidenceRoot, entry.pins.file), head: request.head });
    if (hold?.state === "waiting") {
      writeScreenCheckRequest(options.root, options.issue, options.attempt, { head: request.head, collectionId: request.collectionId, pins: entry.pins.file });
      // MONO-521: a check by items with unfinished items waits for its continuation on the same head.
      if (hold.continuation) throw new RoundWaiting(`screen check continuation waiting: ${request.head}: continue mono:qa given-version on the items without a result, then qa.mjs screen-check --findings`);
      throw new RoundWaiting(`screen check waiting: ${request.head}: run mono:qa given-version on this head, then qa.mjs screen-check`);
    }
  }
  fs.rmSync(note, { force: true });
  const contractChanges = () => {
    if (!request.pins?.file) return null;
    try { return canonical(taskChanges(path.dirname(request.pins.file))); } catch { return Symbol("changed"); }
  };
  const changesBefore = contractChanges();
  let collectedGate = null;
  while (!found) {
    const prior = await ensurePriorGateDead();
    // Count before release so a collector crash cannot refill retries, even before gate registration.
    const launches = prior?.launches ?? (prior ? 1 : 0);
    if (launches >= retries + 1) throw new Error('collection retries exhausted without a receipt');
    if (fs.existsSync(headLock)) reclaimLock(headLock);
    // Reviewers of an earlier launch stay recorded: retire stops their groups too.
    atomicJson(started, { collectionId: admission.collectionId, requestDigest: admission.requestDigest, launches: launches + 1, startedAt: new Date().toISOString(),
      ...(prior?.reviewers ? { reviewers: prior.reviewers } : {}) });
    log(options, `collection ${admission.collectionId} launch ${launches + 1}`);
    let gate;
    const observed = useHost ? {} : null;
    if (observed) hostCheckpoints.set(options, { observed, admission, started });
    try { gate = await runGate(options, { ...request, collect: true }, running, null, started, observed); }
    catch (error) {
      log(options, `collection ${admission.collectionId} launch ${launches + 1}: ${error.message}`);
      if (error instanceof GateAlive) throw error;
      const active = observed?.gate ?? readJson(started).gate;
      let dead = true;
      try { dead = !active || lockTreeDead(active); } catch { dead = false; }
      if (!dead) throw new GateAlive('gate descendants live/unverified; retry refused');
    }
    const changed = await settleHostRun(options, request, started, observed);
    hostCheckpoints.delete(options);
    if (changed) throw new Error(`collection consistency failed: ${changed}`);
    found = historyReceipt(request);
    if (found && gate) collectedGate = gate;
    // Recovery can quarantine a refusal written while the run's marker was still open.
    // A gate that reported changed evidence failed verification even after that recovery.
    const evidenceRefusal = "gate preflight: fail: collection consistency failed: evidence changed during host verification";
    if (!found && gate?.startsWith(evidenceRefusal)) throw new Error(gate.slice("gate preflight: fail: ".length));
  }
  const gate = await withLock(headLock, async () => {
    // History wins, even if another run replaced the mutable head receipt.
    atomicJson(path.join(evidenceRoot, `${request.head}.json`), found.envelope);
    if (collectedGate && contractChanges() === changesBefore) return collectedGate;
    try { return await runGate(options, { ...request, collect: false }, running, headLock); }
    catch (error) { if (error instanceof GateAlive) throw error; throw new Error(`receipt reconciliation failed: ${error.message}`); }
  }, { reclaim: true });
  log(options, `reconciled ${admission.collectionId} from ${found.file}`);
  // A transient fetch error during reconciliation must not bury a good history receipt.
  // Before publication verifyPreflight still revalidates the full live binding.
  let cleanReceipt = false;
  if (needsGreptileDecision(pins) && !gate.startsWith('gate preflight: pass:')) {
    cleanReceipt = await isCleanCollectedReceipt(found.envelope.receipt, request, pins);
  }
  return { receipt: found.file, receiptDigest: digest(found.envelope), gate, cleanReceipt };
}
async function runRound(options, entry, admission, io = {}) {
  if (admission.refusal !== null && admission.refusal !== undefined) {
    recordResult(options.root, options.issue, options.attempt, admission, { status: "refused", reason: admission.refusal });
    log(options, `round ${admission.ordinal} ${admission.collectionId}: refused: ${admission.refusal}`);
    return;
  }
  let running;
  try {
    const pins = effectivePins(entry);
    if (pins.liveRun === true) writeLiveRunRequest(admission.request.head, entry.pins, admission.collectionId);
    const monoCiParallel = isMonoCiReview(pins);
    let useHost = pins.hostVerification === true && !monoCiParallel;
    const startedFile = path.join(options.root, "consumed", `${options.issue}-a${options.attempt}`, "collections", `${admission.collectionId}.json`);
    const alreadyEnteredCollection = fs.existsSync(startedFile) ||
      ownsHostRun(admission.request.evidenceRoot, admission.collectionId, admission.request.pins?.file);
    if (pins.ciVerification && !monoCiParallel && !historyReceipt(admission.request)) {
      if (alreadyEnteredCollection) {
        if (readCiVerified(admission.request.head, pins.ciVerification.check, entry.pins)) useHost = false;
      } else {
        const ci = await waitCiBeforeCollection(options, entry, admission, pins, io);
        if (ci.action === "refuse") {
          recordResult(options.root, options.issue, options.attempt, admission, { status: "refused", reason: ci.reason });
          log(options, `round ${admission.ordinal} ${admission.collectionId}: refused: ${ci.reason}`);
          return;
        }
        if (ci.action === "ci-verified") useHost = false;
      }
    }
    running = beginCollection(admission.request.pins, admission.collectionId, useHost);
    let evidence, keepGate = false;
    try { evidence = await collection(options, entry, admission, pins, running, { useHost }); }
    catch (error) { keepGate = error instanceof GateAlive; throw error; }
    finally { running.end(keepGate); }
    recordResult(options.root, options.issue, options.attempt, admission, { status: "done", ...evidence });
    log(options, `round ${admission.ordinal} ${admission.collectionId}: done`);
  } catch (error) {
    if (error instanceof GateAlive || error instanceof RoundWaiting || (!running && error.code === "ELOCKED")) {
      attention(options, admission.collectionId, error.message);
      return;
    }
    recordResult(options.root, options.issue, options.attempt, admission, { status: "failed", reason: error.message });
    log(options, `round ${admission.ordinal} ${admission.collectionId}: failed: ${error.message}`);
  }
}
function hasGreptileRequests(root) {
  try { return fs.readdirSync(path.join(root, 'reports')).some(name => /^greptile-request-[a-f0-9]{64}\.json$/.test(name)); }
  catch { return false; }
}
// Avoid polling GitHub every second for an already decided round. A new clean
// collection, missing evidence or restart bypasses this hint immediately.
const decided = new WeakMap();
export const COLLECTOR_ALIVE_INTERVAL_MS = 10_000;

export function startCollectorAlive({
  root,
  issue,
  attempt,
  pid,
  procStart,
  lockId,
  packRoot = runtimePackRoot(),
  intervalMs = COLLECTOR_ALIVE_INTERVAL_MS,
  onRespawn = null,
  onTick = null,
}) {
  const file = aliveFile(root, issue, attempt);
  const payload = { pid, procStart, lockId, issue, attempt, packRoot };
  let stopped = false;
  let currentRequestId = null;
  let lastCounter = 0;
  let consecutiveFailures = 0;
  let worker = null;
  let respawnTimer = null;
  let seq = 0;
  const pendingAcks = new Map();
  const readyWaiters = new Set();

  const notifyReadyWaiters = () => {
    for (const wake of readyWaiters) wake();
    readyWaiters.clear();
  };

  const rejectPending = reason => {
    for (const [id, entry] of pendingAcks) {
      pendingAcks.delete(id);
      entry.reject(new Error(reason));
    }
  };

  const spawnThread = () => new Promise((resolveReady, rejectReady) => {
    if (stopped) return rejectReady(new Error("collector alive controller stopped"));
    let floor = lastCounter;
    try {
      if (fs.existsSync(file)) {
        const disk = readJson(file);
        if (disk?.pid === pid && disk.procStart === procStart && disk.lockId === lockId &&
            Number.isSafeInteger(disk.counter) && disk.counter > floor) {
          floor = disk.counter;
        }
      }
    } catch {}
    lastCounter = floor;
    let settled = false;
    const child = new Worker(new URL("./collector-alive-worker.mjs", import.meta.url), {
      workerData: { file, payload, intervalMs, initialCounter: lastCounter, initialRequestId: currentRequestId },
    });
    worker = child;

    child.on("message", message => {
      if (Number.isSafeInteger(message?.counter) && message.counter > lastCounter) {
        lastCounter = message.counter;
      }
      if (message?.type === "ready" && !settled) {
        settled = true;
        consecutiveFailures = 0;
        child.unref();
        notifyReadyWaiters();
        resolveReady();
      } else if (message?.type === "tick") {
        onTick?.({ counter: message.counter, requestId: message.requestId });
      } else if (message?.type === "ack" && pendingAcks.has(message.seq)) {
        const entry = pendingAcks.get(message.seq);
        pendingAcks.delete(message.seq);
        if (pendingAcks.size === 0 && settled && worker === child) child.unref();
        if (message.error) entry.reject(new Error(message.error));
        else entry.resolve(message.counter);
      }
    });

    child.on("error", error => {
      if (!settled) {
        settled = true;
        rejectReady(error);
      }
    });

    child.on("exit", code => {
      if (worker === child) worker = null;
      if (!settled) {
        settled = true;
        rejectReady(new Error(`collector-alive worker exited before ready (code ${code})`));
      }
      if (stopped) {
        rejectPending("collector alive stopped");
        return;
      }
      const pending = [...pendingAcks.entries()];
      pendingAcks.clear();
      const delay = Math.min(50 * (2 ** consecutiveFailures), 1000);
      consecutiveFailures += 1;
      respawnTimer = setTimeout(() => {
        respawnTimer = null;
        if (stopped) {
          for (const [, entry] of pending) entry.reject(new Error("collector alive stopped"));
          return;
        }
        spawnThread().then(() => {
          onRespawn?.();
          for (const [, entry] of pending) entry.resolve(lastCounter);
        }, error => {
          for (const [, entry] of pending) entry.reject(error);
        });
      }, delay);
      respawnTimer.unref?.();
    });
  });

  const controller = {
    file,
    get worker() { return worker; },
    get counter() { return lastCounter; },
    get requestId() { return currentRequestId; },
    async setRequest(requestId) {
      currentRequestId = requestId ?? null;
      if (stopped) return lastCounter;
      const deadline = Date.now() + 30_000;
      while (!worker && !stopped && Date.now() < deadline) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise(resolve => {
          let timer;
          const wake = () => {
            clearTimeout(timer);
            readyWaiters.delete(wake);
            resolve();
          };
          readyWaiters.add(wake);
          timer = setTimeout(wake, Math.min(250, remaining));
        });
      }
      if (stopped || !worker) {
        lastCounter += 1;
        atomicJson(file, { ...payload, requestId: currentRequestId, counter: lastCounter });
        return lastCounter;
      }
      const id = ++seq;
      const target = worker;
      target.ref();
      return new Promise((resolve, reject) => {
        pendingAcks.set(id, { resolve, reject });
        target.postMessage({ type: "set-request", seq: id, requestId: currentRequestId });
      });
    },
    async stop() {
      stopped = true;
      if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null; }
      notifyReadyWaiters();
      rejectPending("collector alive stopped");
      const current = worker;
      worker = null;
      if (!current) return;
      try { current.postMessage({ type: "stop" }); } catch {}
      try { await current.terminate(); } catch {}
    },
  };

  return spawnThread().then(() => controller);
}

export async function collectOnce(options, io = {}) {
  await collectRound(options, io);
  const { root, issue, attempt } = options;
  const clean = cleanRounds(readLedger(root, issue, attempt));
  // Independent of bot mode and the Greptile polling cache.
  if (fs.existsSync(proposalFile(root, issue, attempt)) && !hostRunsInProgress(root).length) {
    const entry = registryEntry(root, issue, attempt);
    const pins = effectivePins(entry);
    try {
      const file = path.join(root, "consumed", `${issue}-a${attempt}`, "collections", "remarks.json");
      if (!fs.existsSync(file)) atomicJson(file, { reviewers: [] });
      const previous = process.env.MONO_REVIEW_PROCESSES_FILE;
      process.env.MONO_REVIEW_PROCESSES_FILE = file;
      try {
        await collectRemarksOnce(entry.pins, async () => {
          if (!clean.length) throw new Error("PR remark check needs a clean round");
          const repo = pins.shipRepo;
          if (!repo || !pushesTo(originUrl(entry.worktree), repo)) throw new Error("PR origin differs from dispatch");
          const prs = (io.json ?? ghJson)("pr", "list", "--repo", repo, "--head", pins.branch, "--state", "open",
            "--json", "number,headRefOid,isCrossRepository").filter(pr => !pr.isCrossRepository);
          const { request } = clean.at(-1).admission;
          if (prs.length !== 1 || prs[0].headRefOid !== request.head) throw new Error("no unique open PR for the reviewed head");
          if (needsGreptileDecision(pins)) {
            validateEvidenceGrants(pins.evidenceRoot, [pins.worktree, pins.root, ...pins.workerWritableRoots]);
            await observeGreptileComments(pins, entry.pins, prs[0].number, request.head, io.json ?? ghJson);
          }
          const { remarkContext } = await import("../ship-pr.mjs");
          return remarkContext({ ...request, collect: false }, repo, prs[0].number);
        }, io.runRemarkCheck, {
          onStart: id => io.alive?.setRequest(id),
          onFinish: () => io.alive?.setRequest(null),
        });
      } finally {
        if (previous === undefined) delete process.env.MONO_REVIEW_PROCESSES_FILE;
        else process.env.MONO_REVIEW_PROCESSES_FILE = previous;
      }
    } catch (error) { attention(options, "remark-check", error.message); }
  }
  const observe = observationRequest(root, `${issue}-a${attempt}`);
  const requested = fs.lstatSync(observe, { throwIfNoEntry: false })?.isFile();
  if (!clean.length && !requested) return;
  const latest = clean.at(-1)?.admission.collectionId;
  const known = decided.get(options);
  if (!requested && known?.latest === latest && Date.now() < known.until &&
      (!known.file || fs.existsSync(known.file)) && !(known.signal && fs.existsSync(known.signal))) return;
  const entry = registryEntry(root, issue, attempt);
  if (!entry.pins) return;
  const pins = effectivePins(entry);
  const decisionMode = needsGreptileDecision(pins);
  if (!decisionMode && (!needsGreptileCalls(pins) || !hasGreptileRequests(root))) return;
  try {
    const repo = pins.shipRepo;
    if (!repo || !pushesTo(originUrl(entry.worktree), repo)) throw new Error('GitHub origin differs from dispatch');
    const idle = () => decided.set(options, { latest, until: Date.now() + (known?.latest === latest ? 15_000 : 0) });
    const prs = (io.json ?? ghJson)('pr', 'list', '--repo', repo, '--head', pins.branch, '--state', 'open',
      '--json', 'number,headRefOid,isCrossRepository').filter(pr => !pr.isCrossRepository);
    if (!prs.length) return idle();
    if (prs.length !== 1) throw new Error('ambiguous open PR for attempt branch');
    const [{ number, headRefOid: head }] = prs;
    if (decisionMode && requested) {
      validateEvidenceGrants(pins.evidenceRoot, [pins.worktree, pins.root, ...pins.workerWritableRoots]);
      await observeGreptileComments(pins, entry.pins, number, head, io.json ?? ghJson);
      fs.rmSync(observe, { force: true });
    }
    const request = clean.findLast(({ admission }) => admission.request.head === head)?.admission.request;
    if (!request) return idle();
    const binding = greptileDecisionBinding(request, repo, number);
    const signal = greptileRequestFile(root, binding);
    if (!decisionMode) {
      if (fs.lstatSync(signal, { throwIfNoEntry: false })?.isFile()) {
        const result = await publishForCleanRound({ root, issue, attempt, repo, number, head }, io, 'publish-silence');
        fs.unlinkSync(signal);
        log(options, `Greptile #${number} ${head}: ${result.posted ? 'published' : result.active ? 'already active' : 'already called'}`);
      }
      decided.set(options, { file: null, signal, latest, until: Date.now() + 30_000 });
      return;
    }
    const file = decisionFile(pins.evidenceRoot, binding);
    if (!fs.existsSync(file) || readJson(file).pending) {
      const result = await decideGreptile({ root, issue, attempt, repo, number, head }, io, true);
      log(options, `Greptile #${number} ${head}: ${result.action}`);
    }
    if (fs.lstatSync(signal, { throwIfNoEntry: false })?.isFile() && readJson(file).action === 'call') {
      const result = await publishForCleanRound({ root, issue, attempt, repo, number, head }, io, 'publish');
      fs.unlinkSync(signal);
      log(options, `Greptile #${number} ${head}: ${result.posted ? 'published' : 'already called'}`);
    }
    decided.set(options, { file, signal: readJson(file).action === 'call' ? signal : null, latest, until: Date.now() + 30_000 });
  } catch (error) {
    attention(options, 'Greptile', error.message);
  }
}

async function collectRound(options, io = {}) {
  // A prior pass can leave a gate or its host group alive. Retry its checkpoint before
  // reading the registry, which is not a witness to whether that host run finished.
  const checkpoint = hostCheckpoints.get(options);
  if (checkpoint) {
    const { observed, admission, started } = checkpoint, { request } = admission;
    let changed;
    try { changed = await settleHostRun(options, request, started, observed); }
    catch (error) { if (!(error instanceof GateAlive)) throw error; attention(options, request.collectionId, error.message); return; }
    hostCheckpoints.delete(options);
    if (changed) {
      recordResult(options.root, options.issue, options.attempt, admission, { status: "failed", reason: `collection consistency failed: ${changed}` });
      return;
    }
  }
  const entry = registryEntry(options.root, options.issue, options.attempt);
  const open = inFlight(readLedger(options.root, options.issue, options.attempt));
  if (open.length) return runRound(options, entry, open[0].admission, io);
  const name = roundRequestName(options.issue, options.attempt);
  const files = [path.join(options.root, "reports", name), path.join(entry.worktree, ".orchestrator", name)].filter(file => fs.existsSync(file));
  if (!files.length) return;
  let round;
  try {
    const rounds = files.map(file => readJson(file));
    if (rounds.some(other => canonical(other) !== canonical(rounds[0]))) throw new Error("round request differs between mailboxes; keep one");
    round = rounds[0];
    if (round?.issue !== options.issue || round.attempt !== options.attempt) throw new Error("round request names another issue or attempt");
  } catch (error) { attention(options, "request", error.message); return; }
  const known = admissionFor(readLedger(options.root, options.issue, options.attempt), round.request?.collectionId);
  if (known) {
    if (known.admission.requestDigest !== requestDigest(round.request)) attention(options, "request", `collectionId ${round.request.collectionId} already admitted for another request`);
    return;
  }
  let admitted;
  try { admitted = await admitCollection(options.root, round, path.dirname(files[0])); }
  catch (error) {
    if (!(error instanceof CollectionAdmissionRefusal) && !/invalid round request/.test(error.message)) throw error;
    attention(options, "request", error.message); return;
  }
  log(options, `admitted round ${admitted.admission.ordinal} ${admitted.admission.collectionId}`);
  return runRound(options, entry, admitted.admission, io);
}
// Resume a stopped collector from the saved pack too. A running collector
// keeps its process and protocol. Pre-pack attempts keep the original path.
export function collectorScript({ root, issue, attempt }) {
  const entry = registryEntry(root, issue, attempt);
  const pins = entry.pins && effectivePins(entry);
  if (!pins?.packRoot) return fileURLToPath(import.meta.url);
  if (entry.packRoot && entry.packRoot !== pins.packRoot) throw new Error("saved collector pack differs from registry");
  validateEvidenceGrants(pins.packRoot, [pins.worktree, ...(pins.workerWritableRoots ?? [])], "collector pack");
  return packLayout(pins.packRoot).script("orchestrator/collector.mjs");
}
export async function collectorStart(options) {
  const script = collectorScript(options);
  const lock = lockPath(options);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  if (fs.existsSync(lock)) {
    if (!lockTreeDead(readJson(lock))) throw new Error("collector locked: holder or gate descendants live/unverified");
    reclaimLock(lock);
  }
  const child = spawn(process.execPath, [script, "start", "--root", options.root, "--issue", options.issue, "--attempt", String(options.attempt), "--foreground"],
    { detached: true, stdio: "ignore" });
  const holder = await awaitCollectorReady(child, lock);
  child.unref();
  return holder;
}
// Attempt launch and resume: a running collector stays, a stopped or stale one starts.
export async function ensureCollector(options) {
  const status = collectorStatus(options);
  return status.status === "running-or-unverified" ? status : collectorStart(options);
}
export async function awaitCollectorReady(child, lock, timeoutMs = 30_000) {
  let exited = false, failure;
  const closed = new Promise(resolve => {
    child.once("error", error => { failure = error; exited = true; resolve(); });
    child.once("close", () => { exited = true; resolve(); });
  });
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !exited) {
      if (fs.existsSync(lock)) {
        try { const holder = readJson(lock); if (holder.pid === child.pid && holder.ready === true) return holder; }
        catch (error) { if (!(error instanceof SyntaxError) && error.code !== "ENOENT") throw error; }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      let timer;
      await Promise.race([
        closed,
        new Promise(resolve => { timer = setTimeout(resolve, Math.min(50, remaining)); }),
      ]);
      clearTimeout(timer);
    }
    throw failure ?? new Error("collector did not acquire attempt lock; inspect collector log");
  } catch (error) {
    if (!exited) child.kill("SIGTERM");
    await closed;
    throw error;
  }
}
export function collectorStatus(options) {
  registryEntry(options.root, options.issue, options.attempt);
  const lock = lockPath(options);
  if (!fs.existsSync(lock)) return { status: "stopped" };
  const holder = readJson(lock);
  return { status: lockTreeDead(holder) ? "stale" : "running-or-unverified", ...holder };
}
// MONO-542: retire stops the collector with SIGKILL, so the collector's own cleanup never changes reports/
// before the retire plan exists.
// `expect` (pid and procStart) is an identity the caller already verified: a lock that names anything else refuses
// before any signal (the lock lives in the worker-writable reports/).
export class CollectorChanged extends Error {}
export function collectorStop(options, signal = "SIGTERM", { reclaimStale = true, expect = null } = {}) {
  const status = collectorStatus(options);
  if (expect && (status.pid !== expect.pid || status.procStart !== expect.procStart))
    throw new CollectorChanged(`collector lock names ${status.pid ?? "no process"}, not the verified ${expect.pid}; refusing signal`);
  if (status.status === "stopped") return status;
  if (status.status === "stale") { if (reclaimStale) reclaimLock(lockPath(options)); return { status: "stopped" }; }
  if (!status.procStart || processStart(status.pid) !== status.procStart) throw new Error("collector incarnation not verified; refusing signal");
  process.kill(status.pid, signal);
  return { status: "stopping", pid: status.pid };
}
if (isMain(import.meta.url)) {
  try {
    const [command, ...rest] = process.argv.slice(2), args = commandFlags(rest, ["foreground"]);
    allowedFlags(args, ["root", "issue", "attempt", ...(command === "decide" ? ["repo", "pr", "head", "decision", "reason"] : ["foreground"])]);
    if (command === "--help" || args.help) console.log("Usage: collector.mjs start|stop|status --root DIR --issue KEY --attempt N\n       collector.mjs decide --root DIR --issue KEY --attempt N --repo OWNER/REPO --pr N --head SHA --decision call|skip --reason TEXT\nOrchestrator side, outside worker sandboxes. Attempt launch and resume start it; start here only restarts a stopped collector. It waits for the worker's round request reports/KEY-round-aN.json, admits it into consumed/KEY-aN/rounds/ (a new collectionId only after every earlier round has a result; the same collectionId never with another request) and records one result per round: done, refused or failed. Recovery uses receipt history and dead isolated process trees; unknown/live locks refuse. It exits when the attempt leaves the registry.");
    else {
      const options = { root: args.root, issue: args.issue, attempt: Number(args.attempt) };
      if (command === "start" && args.foreground) {
        registryEntry(options.root, options.issue, options.attempt);
        let stopping = false;
        process.on("SIGTERM", () => { stopping = true; }); process.on("SIGINT", () => { stopping = true; });
        await withLock(lockPath(options), async () => {
          const holder = readJson(lockPath(options));
          if (!holder.procStart || holder.processGroup !== process.pid || typeof holder.lockId !== "string" || !holder.lockId)
            throw new Error("collector isolated process incarnation unavailable");
          registryEntry(options.root, options.issue, options.attempt);
          if (fs.existsSync(retireFiles(options.root, options.issue, options.attempt).plan))
            throw new Error("request not registry-correlated: attempt is being retired");
          const envInterval = Number(process.env.MONO_COLLECTOR_ALIVE_MS);
          const aliveIntervalMs = Number.isSafeInteger(envInterval) && envInterval >= 10 && envInterval <= COLLECTOR_ALIVE_INTERVAL_MS
            ? envInterval : COLLECTOR_ALIVE_INTERVAL_MS;
          const alive = await startCollectorAlive({
            root: options.root,
            issue: options.issue,
            attempt: options.attempt,
            pid: holder.pid,
            procStart: holder.procStart,
            lockId: holder.lockId,
            packRoot: runtimePackRoot(),
            intervalMs: aliveIntervalMs,
            onRespawn: () => log(options, "collector-alive worker respawned"),
          });
          let lastBeatMs = 0;
          const beat = (force = false) => {
            const nowMs = Date.now();
            if (!force && nowMs - lastBeatMs < COLLECTOR_HEARTBEAT_MS) return;
            try {
              writeCollectorHeartbeat(options.root, options.issue, options.attempt, { pid: holder.pid, procStart: holder.procStart });
              lastBeatMs = nowMs;
            } catch (error) { attention(options, "heartbeat", error.message); }
          };
          let beatTimer = null;
          try {
            // MONO-542: readiness is published under launch.lock, which retire holds from its scan to the entry removal:
            // a collector is either seen and stopped by retire, or starts after it and finds no entry or a retire plan.
            withLockSync(path.join(options.root, "launch.lock"), () => {
              registryEntry(options.root, options.issue, options.attempt);
              if (fs.existsSync(retireFiles(options.root, options.issue, options.attempt).plan)) throw new Error("request not registry-correlated: attempt is being retired");
              // The host-owned copy of this identity is what retire trusts; the lock in reports/ is the worker mailbox.
              atomicJson(path.join(options.root, "consumed", `${options.issue}-a${options.attempt}`, "collector.json"),
                { remarkProtocol: 1, packRoot: runtimePackRoot(), lockId: holder.lockId, pid: holder.pid, procStart: holder.procStart, procStartEpoch: holder.procStartEpoch ?? null, processGroup: holder.processGroup });
              writeCollectorHeartbeat(options.root, options.issue, options.attempt, { pid: holder.pid, procStart: holder.procStart });
              lastBeatMs = Date.now();
              atomicJson(lockPath(options), { ...holder, ready: true });
            }, { tries: 10, delayMs: 50 });
            beatTimer = setInterval(() => beat(true), COLLECTOR_HEARTBEAT_MS);
            beatTimer.unref?.();
            log(options, "started");
            while (!stopping) {
              beat();
              try { await collectOnce(options, { alive }); }
              catch (error) {
                // A retired or replaced attempt ends this collector.
                if (/request not registry-correlated|no such file.*workers\.json/.test(error.message)) break;
                attention(options, "loop", error.message);
              }
              if (!stopping) await new Promise(resolve => setTimeout(resolve, 1000));
            }
          } finally {
            if (beatTimer) clearInterval(beatTimer);
            await alive.stop();
          }
          log(options, "stopped");
        });
      } else if (command === "start") console.log(JSON.stringify(await collectorStart(options)));
      else if (command === "stop") console.log(JSON.stringify(collectorStop(options)));
      else if (command === "status") console.log(JSON.stringify(collectorStatus(options)));
      else if (command === "decide") console.log(JSON.stringify(await decideGreptile({ ...options, repo: args.repo, number: Number(args.pr),
        head: args.head, decision: args.decision, reason: args.reason })));
      else throw new Error(`unknown command ${command}`);
    }
  } catch (error) { console.error(`collector: ${error.message}`); process.exitCode = 1; }
}

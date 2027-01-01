#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFile, execFileSync, spawnSync, spawn } from "node:child_process";
import { atomicJson, canonical, digest, readJson, flags, identity, isMain, processStart, processStartEpoch, deliveryConfig, shipBotChecks, shipBotMode, withLock, resolvedLocation, validateEvidenceGrants, resolveRole, resolveWorkerRole, baseModelConfig, attemptModelConfig, validateLanding, ownFragment, changedPaths, packLayout, verificationEnvironment, redactSecrets, DOCS_ONLY_PATH, isDocsOnlyDiff, WORKER_ROLES, REVIEW_PRODUCER, REVIEW_ROUND_ROLES } from "./runtime.mjs";
import { selectWorkerAttempt } from "./model-routing.mjs";
import { checkCollectionRequest, assertCollectionNotExecuted, pinnedShipPolicy, verifyIdeaArtifact, effectivePins, collectionPinsBinding, sha256File, taskChanges, reviewRetries, deliveryTiming } from "./orchestrator/command-state.mjs";

import { runReviewRound, prRemarkFindings, isOwnerOrCiRemark, ROUND_LIMIT, RECHECK_ROUND } from './code-review.mjs';
import { roundLimit, elapsed, timestamp } from './timing.mjs';
import { powerEvents, awakeWindow, createAwakeDeadlineChecker } from './qa-sleep.mjs';
import { shipReportFromPr } from './ship-certificate.mjs';
import { reportCertificate } from './qa-certificate.mjs';
import { hostRunPool, withHostSlot } from './host-slots.mjs';
import { decisionRoots, evidenceStorage, outsideUserTemp, productCatalogsFile, protectedInput, protectedLocation, recordProductCatalog, validateVerificationGrants, workerGrants } from './decision-storage.mjs';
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
  sandboxProbeCacheFile,
} from './host-verification-sandbox.mjs';
import { HostRunBusy, hostRunMarker, removeHostCheckout, openHostRun, settleHostRun, stopHostGroup, reapHostTempProcesses, screenCheckHold, readScreenCheck, readLiveRun, readCiFallback, writeCiVerified, clearCiVerified, validVerificationCommand, verificationCommandMatches, LIVE_RUN_WAIT, reviewGroupStore, reviewSessionStore, needsGreptileDecision, withHostRunLock, beginCollection, collectionReceiptFiles, directoryEntries, earlierAttemptPinsFiles, isVoidedRound, pinsHistoryFloorNs, readVoidedRounds, receiptHistoryEntries, receiptHasOpenHostRun, ownsHostRun, RoundWaiting } from './review-rounds.mjs';
import { readCommitCheckRuns, evaluateNamedCheckRuns } from './orchestrator/landing-guard.mjs';
import { currentName, currentNames, monoHome, samePath, sameRecord } from "./mono-home.mjs";

export { reviewEnvironment } from "./model-environment.mjs";
import { packDefaults, readBaseConfig } from './settings.mjs';
import { ghJson, githubRepo, readPrIssueComments, readPrPublications, SHIP_MARKER, urgentRemark } from './pr-publications.mjs';
import { greenShipHistory, lateRemarks, verifiesGreptileFix, commentId, isShipReply, verifiesLateFix, writeAccess } from './late-pr-remarks.mjs';
import { GREPTILE_CHECK, greptileAuthor, urgentBotReplies, greptileAppCheck, greptileModeAtBase, checkName, greptilePublications } from './greptile-ship.mjs';
import { measureChangeSize, sizeReasons, formatSizeLine, formatSizeWarningReasons, SIZE_THRESHOLDS } from './change-size.mjs';
// MONO-548: the built-in review bots come from the pack's defaults file: required for Ship and recognized.
const BOTS = packDefaults().reviewBots;

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const safeGitArgs = ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", "-c", "advice.graftFileDeprecated=false"];
function safeGitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_GRAFT_FILE: "/dev/null", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" });
  return env;
}
function fetchGitEnv() {
  const env = safeGitEnv();
  for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
    "GIT_ASKPASS", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT"]) {
    delete env[key];
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  // Compatibility hint only: collection authority is checked independently.
  if (process.env.MONO_WORKER_JOURNAL_IDENTITY && process.env.GIT_CONFIG_PARAMETERS !== undefined)
    env.GIT_CONFIG_PARAMETERS = process.env.GIT_CONFIG_PARAMETERS;
  return env;
}
function rejectSubmodules(cwd, env) {
  const reason = "submodules unsupported by the collector (executable-filter inspection covers the superproject only)";
  requireThat(!fs.existsSync(path.join(cwd, ".gitmodules")), reason);
  // Inspect gitlinks as index data, without entering submodules or running status.
  const entries = execFileSync("git", [...safeGitArgs, "ls-files", "--stage", "-z"], { cwd, env, encoding: "utf8" });
  requireThat(!entries.split("\0").some(entry => entry.startsWith("160000 ")), reason);
}
function rejectExecutableFilters(cwd, env = safeGitEnv()) {
  const result = spawnSync("git", [...safeGitArgs, "config", "--null", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"], { cwd, env, encoding: "utf8" });
  requireThat([0, 1].includes(result.status), "cannot inspect repository Git filter configuration");
  requireThat(!result.stdout.split("\0").some(item => item.slice(item.indexOf("\n") + 1).trim()),
    "repository Git filters require a trusted isolation policy before privileged gate/review reads");
}
function statusIgnoreArgs(cwd, env) {
  const read = (scope, configEnv) => {
    const result = spawnSync("git", [...safeGitArgs, "config", ...scope, "--includes", "--path", "--null", "--get", "core.excludesFile"],
      { cwd, env: configEnv, encoding: "utf8" });
    requireThat([0, 1].includes(result.status), "cannot read Git excludesFile configuration");
    return result.status === 0 ? result.stdout.replace(/\0$/, "") : null;
  };
  // Preserve repository precedence; only read the global fallback as data.
  if (read([], env) !== null) return [];
  const globalEnv = { ...env }; delete globalEnv.GIT_CONFIG_GLOBAL;
  if (process.env.GIT_CONFIG_GLOBAL !== undefined) globalEnv.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL;
  const excludes = read(["--global"], globalEnv);
  return excludes === null ? [] : ["-c", `core.excludesFile=${excludes}`];
}
const git = (cwd, ...args) => {
  const env = safeGitEnv(); rejectSubmodules(cwd, env); rejectExecutableFilters(cwd, env);
  const fetching = args[0] === "fetch";
  try {
    return execFileSync("git", [...safeGitArgs, ...(args[0] === "status" ? statusIgnoreArgs(cwd, env) : []), ...args],
      { cwd, env: fetching ? fetchGitEnv() : env, encoding: "utf8", ...(fetching ? { timeout: 60_000 } : {}) }).trim();
  } catch (error) {
    if (fetching) throw new ShipPending(`base fetch failed (${error.code ?? error.status ?? "unknown"}); check remote access and credentials`);
    throw error;
  }
};
const requireThat = (truth, reason) => { if (!truth) throw new Error(reason); };
import { ShipPending } from './pr-checks.mjs';
export { ShipPending };
// Shared by the start gate and the launch merge (MONO-543).
export const cleanTree = cwd => git(cwd, "status", "--porcelain", "--untracked-files=all") === "";
export const requireCleanTree = cwd => requireThat(cleanTree(cwd), "working tree is dirty");

export function startGate(request, { beforeSpawn = false } = {}) {
  requireThat(identity(request), "missing pack identity");
  let pins;
  if (request.attempt !== undefined) {
    requireThat(path.isAbsolute(request.root ?? '') && /^[A-Z][A-Z0-9]*-\d+$/.test(request.issue) &&
      Number.isInteger(request.attempt) && request.attempt > 0, 'invalid startup dispatch binding');
    const file = path.join(request.root, 'dispatch', `${request.issue}-a${request.attempt}`, 'pins.json');
    requireThat(samePath(request.pins?.file, file) && sha256File(file) === request.pins.digest, 'stale dispatch pins');
    const workersFile = path.join(request.root, 'workers.json');
    const registry = fs.existsSync(workersFile) ? readJson(workersFile) : {}, entry = registry[request.issue];
    const attemptsFile = path.join(request.root, 'attempts.json');
    const attemptsUsed = fs.existsSync(attemptsFile) ? readJson(attemptsFile)[request.issue] ?? 0 : 0;
    const used = Math.max(attemptsUsed, Number.isInteger(entry?.attempt) ? entry.attempt : 0);
    if (beforeSpawn) {
      requireThat(used + 1 === request.attempt && (!entry || entry.attempt < request.attempt), 'stale dispatch attempt');
      pins = readJson(file);
    } else {
      requireThat(used === request.attempt && entry?.attempt === request.attempt && entry.stage === 'mono-deliver' &&
        entry.worktree === request.worktree && entry.branch === request.branch && identity(entry) &&
        ['packVersion', 'sourceCommit', 'surfaceRevision'].every(key => canonical(entry[key] ?? null) === canonical(request[key] ?? null)), 'stale dispatch attempt');
      requireThat(sameRecord(collectionPinsBinding(entry), request.pins), 'stale dispatch pins');
      pins = effectivePins(entry);
    }
    for (const key of ['worktree', 'branch', 'base', 'packRoot', 'packVersion', 'sourceCommit', 'surfaceRevision', 'risk', 'critical'])
      requireThat(canonical(request[key] ?? null) === canonical(pins[key] ?? null), `stale dispatch field: ${key}`);
  }
  const output = execFileSync(process.execPath, [path.join(scriptDir, "verify-pack-state.mjs"), "identity",
    "--pack-root", request.packRoot,
    "--pack-version", request.packVersion, ...(request.sourceCommit ? ["--source-commit", request.sourceCommit] : []), "--surface-revision", String(request.surfaceRevision)], { encoding: "utf8" });
  requireThat(output.trim() === "pack-state: identity verified", "pack identity not verified");
  requireThat(git(request.worktree, "branch", "--show-current") === request.branch && !["main", "master", ""].includes(request.branch), "wrong delivery branch");
  git(request.worktree, "rev-parse", "--verify", `${request.base}^{commit}`);
  // MONO-1246: an attempt launched with --exhausted continues over the uncommitted work of the previous one.
  const clean = cleanTree(request.worktree);
  if (!clean && pins?.exhausted) return "pack identity and branch base verified; uncommitted changes of the previous attempt kept";
  requireThat(clean, "working tree is dirty");
  return "pack identity, branch base and clean tree verified";
}

// Launch pins bind the review round roles (code-review, code-review-checker); an attempt launched by an
// older pack pinned the legacy reviewer route instead and stays valid. Every pinned role must still resolve
// to its fingerprint on the pinned BASE config: the main file with the choices file of the same commit, aliases
// resolved by the attempt's pack (MONO-548); configDigest is the main file's.
export function verifyModelPins(request, base) {
  const pins = request.modelRoutes;
  // Pins built with the choices file say so; older pins keep the main-file rule they were built with.
  const loadAttemptConfig = (legacyTransport = false) => attemptModelConfig(request.worktree, pins?.base ?? base,
    { choices: pins?.choices === true, personalRoles: pins?.personalRoles, packRoot: request.packRoot ?? request.skillsRoot, legacyTransport });
  const { raw, config, configDigest, transport } = loadAttemptConfig(false);
  if (pins) {
    requireThat(git(request.worktree, 'merge-base', base, pins.base) === pins.base, 'model route base is not an ancestor of the review base');
    const reviewer = REVIEW_ROUND_ROLES.every(role => pins.roles?.[role]) || pins.roles?.autoreview;
    requireThat(pins.configDigest === configDigest && reviewer, 'model route config fingerprint mismatch');
    const workerRoles = Object.keys(pins.roles).filter(role => WORKER_ROLES.includes(role));
    if (pins.workerTransport !== undefined) requireThat(workerRoles.length === 1, 'model route worker transport requires one worker role');
    const verifyAll = (legacyPins, { config: activeConfig = config, transport: activeTransport = transport } = {}) => {
      for (const [role, route] of Object.entries(pins.roles)) {
        const options = { packRoot: request.packRoot, skillsRoot: request.skillsRoot, configDigest, legacyPins };
        if (pins.workerTransport !== undefined && workerRoles.includes(role)) {
          const selected = selectWorkerAttempt(activeConfig, role, { packRoot: options.packRoot ?? options.skillsRoot,
            transport: activeTransport, allowPinnedConflict: true });
          requireThat(selected.role === role && selected.transport.transport === pins.workerTransport, 'model route transport mismatch');
          requireThat(canonical(route) === canonical(resolveWorkerRole(role, activeConfig, pins.workerTransport, { ...options, pinnedRoute: route })), `model route fingerprint mismatch: ${role}`);
          continue;
        }
        const expected = canonical(route);
        // Second Voice can be pinned on either host. The legacy envelope does not carry the host.
        if (role === 'second-voice') {
          const detail = error => error instanceof Error ? error.message : String(error);
          const checkHost = host => {
            try { return { matched: expected === canonical(resolveRole(role, activeConfig, { ...options, host, pinnedRoute: route })), error: null }; }
            catch (error) { return { matched: false, error }; }
          };
          const first = checkHost();
          if (first.matched) continue;
          const second = checkHost('codex');
          if (second.matched) continue;
          if (first.error && second.error)
            throw new Error(`model route verification failed: ${role} (host claude-code: ${detail(first.error)}; host codex: ${detail(second.error)})`, { cause: first.error });
          if (first.error)
            throw new Error(`model route fingerprint mismatch: ${role} (host claude-code: ${detail(first.error)})`, { cause: first.error });
          if (second.error)
            throw new Error(`model route fingerprint mismatch: ${role} (host codex: ${detail(second.error)})`, { cause: second.error });
          requireThat(false, `model route fingerprint mismatch: ${role}`);
        }
        requireThat(expected === canonical(resolveRole(role, activeConfig, { ...options, pinnedRoute: route })), `model route fingerprint mismatch: ${role}`);
      }
    };
    const verifyWithLegacyPins = cfg => {
      try {
        verifyAll(false, cfg);
      } catch (error) {
        if (!Object.values(pins.roles).some(route => route?.engine === 'antigravity')) throw error;
        try { verifyAll(true, cfg); } catch { throw error; }
      }
    };
    try {
      verifyWithLegacyPins({ config, transport });
    } catch (error) {
      if (!(pins.workerTransport !== undefined && raw.orchestration?.transport != null)) throw error;
      try { verifyWithLegacyPins(loadAttemptConfig(true)); } catch { throw error; }
    }
  } else requireThat(config.models === undefined, 'modelRoutes launch pins required for product model overrides');
  requireThat(['tiny', 'standard', 'deep', 'risky'].includes(request.risk) && (!request.critical || request.risk === 'risky'), 'unresolved final risk route');
}
// Hard limit, no exceptions: ROUND_LIMIT (2) strict rounds + 1 recheck-only pass (RECHECK_ROUND = 3).
export { ROUND_LIMIT, RECHECK_ROUND };
export { roundLimit };
const ACCEPTED = ['clean', 'clean-with-successors'];
const findingLine = finding => `${finding.weight} ${finding.file}:${finding.line} ${redactSecrets(finding.title)}`;
// The worker fixes from this line alone: it may not be able to read the receipt.
const clip = (text, limit) => { const flat = String(text ?? '').replace(/\s+/g, ' ').trim(); return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat; };
const openLine = finding => redactSecrets(`${findingLine(finding)} (when: ${clip(redactSecrets(finding.trigger), 200) || 'n/a'}; why: ${clip(redactSecrets(finding.reason), 300) || 'n/a'})`);
const leftover = record => (record?.findings ?? []).filter(finding => !['closed', 'rejected'].includes(finding.status));
// MONO-491: the reviewer may report one defect twice (two keys, different class wording); the checker names one common
// cause and fix with mergeKey. Open findings it merged in one batch (same key on the same checked head) count once;
// a record without a key is its own item. Only open members form the item, so a closed one never closes an open one;
// it shows its heaviest open member (P0 first). Decisions about what may leave the rounds still read every member.
const weightRank = finding => /^P[0-3]$/.test(finding.weight) ? Number(finding.weight[1]) : -1;
const mergeGroup = (finding, index) => typeof finding.mergeKey === 'string' && finding.mergeKey && typeof finding.lastCheckedHead === 'string'
  ? `merge\0${finding.lastCheckedHead}\0${finding.mergeKey}` : `own\0${index}`;
const openItems = findings => {
  const groups = new Map();
  findings.forEach((finding, index) => { const id = mergeGroup(finding, index); groups.set(id, [...(groups.get(id) ?? []), finding]); });
  return [...groups.values()].map(members => ({ ...members.reduce((top, item) => weightRank(item) < weightRank(top) ? item : top), members }));
};
const openDefects = record => openItems(leftover(record));
// Rounds are counted across attempts of the same issue from receipt history; a task change continues the record. The strict path
// keeps the count across attempts; the fast path has one round per contract (onContract: rounds on the current one).
// receipts: history in evidenceRoot, any producer or issue. reuse: a completed round on this exact head.
const sameAttempt = (file, pinsFile) => typeof file === 'string' && path.dirname(currentName(file)) === path.dirname(currentName(pinsFile));
// MONO-483: a not-reviewed receipt names its cause; an old one without it counts as the work's own.
const notReviewedCause = receipt => receipt.review.cause === 'environment' ? 'environment' : 'review';
// MONO-502: sources are spent receipts of earlier attempts of the same issue on the same branch (sourceReceipts):
// their spent rounds count toward the issue's round limit and their record carries over (carriedRecord); a round of an
// earlier attempt is never reused;
// ancestor(a, b) says the review may build on commit a at b (the gate injects git ancestry; pure callers get equality).
export function reviewHistory(receipts, { pins, head, base, contractDigest, retries = [], now = new Date().toISOString(), sources = [], ancestor = (a, b) => a === b, voided = [] }) {
  const mine = receipts.filter(receipt => receipt?.producer === REVIEW_PRODUCER && sameAttempt(receipt.pins?.file, pins.file) && receipt.review)
    .sort((a, b) => String(a.recordedAt).localeCompare(String(b.recordedAt)));
  const completed = mine.filter(receipt => receipt.review.spent === true && !isVoidedRound(receipt, voided));
  const validSources = sources.filter(receipt => !isVoidedRound(receipt, voided));
  const earlierSpent = validSources.filter(receipt => receipt?.producer === REVIEW_PRODUCER && receipt.review?.spent === true &&
    !sameAttempt(receipt.pins?.file, pins.file) && ancestor(receipt.base, base) && ancestor(receipt.head, head)).length;
  const same = receipt => receipt.base === base && receipt.review.contractDigest === contractDigest;
  // A not-reviewed streak belongs to one contract: a task change after restoring the CLIs may try again.
  const onHead = mine.filter(receipt => receipt.head === head && currentName(receipt.pins.file) === currentName(pins.file) && receipt.review.outcome !== 'refused' &&
    receipt.review.contractDigest === contractDigest);
  let start = onHead.length;
  while (start > 0 && onHead[start - 1].review.outcome === 'not-reviewed') start--;
  // MONO-483: a review retry (resume with reviewRetry, recorded on the host) cuts the streak where it was recorded.
  // MONO-502: whatever the streak's cause: a collection again on the same head never needs a task change. It never
  // accepts a head, changes the contract or spends a round.
  let streak = onHead.slice(start);
  // A retry dated later than now (the collection judging it) is no delivered resume: it never counts.
  // A retry voided after a refused startup never counts either.
  retries = retries.filter(retry => typeof retry?.recordedAt === 'string' && retry.recordedAt <= now && retry.void === undefined);
  for (let index = streak.length - 1; index >= 0; index--) {
    const after = streak[index].recordedAt, next = streak[index + 1]?.recordedAt;
    const cut = retries.some(retry => String(retry.recordedAt) > String(after) && (next === undefined || String(retry.recordedAt) < String(next)));
    if (cut) { streak = streak.slice(index + 1); break; }
  }
  const causes = streak.flatMap(receipt => (receipt.review.failures ?? []).filter(failure => failure?.role && failure.cause).map(failure => failure.cause));
  return { spent: completed.length + earlierSpent, attemptSpent: completed.length, onContract: completed.filter(receipt => receipt.review.contractDigest === contractDigest).length, notReviewed: streak.length,
    notReviewedCause: streak.length ? (streak.every(receipt => notReviewedCause(receipt) === 'environment') ? 'environment' : 'review') : null,
    notReviewedCauses: [...new Set(causes)],
    // MONO-488: what in the work kept the streak's rounds from happening, and the last reason for a line without a known cause.
    // The latest round's reason stays on the line whenever that round has no label, whatever earlier rounds named.
    notReviewedWork: [...new Set(streak.flatMap(receipt => receiptWork(receipt.review)))],
    notReviewedReason: streak.length && !receiptWork(streak.at(-1).review).length ? streak.at(-1).review.reason ?? null : null,
    reuse: completed.findLast(receipt => receipt.head === head && same(receipt)) ?? null,
    record: carriedRecord(completed, validSources, head, base, ancestor) };
}
// The record the next round continues: this attempt's latest on this base, or on an older base main moved forward from
// (main merged into the branch). Without one, the latest record of an earlier attempt whose reviewed head and base the
// branch still contains: its findings and last reviewed head carry over, while its rounds list and failures start empty
// for this attempt (spent rounds still count across attempts via reviewHistory). A rewritten branch carries nothing and reads the whole change.
function carriedRecord(completed, sources, head, base, ancestor) {
  const own = completed.findLast(receipt => receipt.base === base || (ancestor(receipt.base, base) && ancestor(receipt.head, head)));
  if (own) return own.review.record ?? null;
  const source = sources.findLast(receipt => receipt.review?.record && ancestor(receipt.base, base) && ancestor(receipt.head, head));
  if (!source) return null;
  const { base: _base, rounds = [], failures: _failures, ...rest } = source.review.record;
  return { ...rest, rounds: [], failures: [], carried: { head: source.head, base: source.base, runId: source.runId,
    // Files reviewed in every earlier attempt, not only the last: a source record may itself be a carried one.
    reviewedFiles: [...new Set([...(rest.carried?.reviewedFiles ?? []), ...rounds.flatMap(round => round.reviewedFiles ?? [])])] } };
}
const isOpenCiFinding = finding => finding?.class === 'pr-remark' && (finding.source === 'ci' || /^ci /.test(finding.anchor ?? '')) && !['closed', 'rejected'].includes(finding.status);
const ciRemarkId = value => String(value).replace(/[^A-Za-z0-9_.:/-]/g, '-').slice(0, 200);
const passingCiCheck = check => check?.__typename === 'CheckRun' && check.checkSuite?.app?.slug === 'github-actions' &&
  check.status === 'COMPLETED' && ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(check.conclusion);
export function greenCiCheckNames(checks, head) {
  if (!Array.isArray(checks) || !/^[a-f0-9]{40}$/.test(head ?? '')) return new Set();
  const byName = new Map();
  for (const check of checks) {
    if (!check || check.head !== head) continue;
    const name = checkName(check);
    if (!name) continue;
    byName.set(name, [...(byName.get(name) ?? []), check]);
  }
  const green = new Set();
  for (const [name, list] of byName) if (list.length > 0 && list.every(passingCiCheck)) green.add(name);
  return green;
}
function ciFindingGreen(finding, greenNames) {
  if (!greenNames.size) return false;
  for (const name of greenNames) {
    if (finding.title === `CI check failed: ${name}`) return true;
    const id = ciRemarkId(`ci:${name}`);
    if (finding.anchor === `ci ${id}` || finding.id === id) return true;
  }
  return false;
}
export function dropGreenCiFindings(record, checks, head) {
  if (!record || !Array.isArray(record.findings)) return record;
  const green = greenCiCheckNames(checks, head);
  if (!green.size) return record;
  const dropped = new Set();
  const findings = record.findings.filter(finding => {
    if (isOpenCiFinding(finding) && ciFindingGreen(finding, green)) { dropped.add(finding.key); return false; }
    return true;
  });
  if (!dropped.size) return record;
  const successorKeys = Array.isArray(record.successorKeys) ? record.successorKeys.filter(key => !dropped.has(key)) : record.successorKeys;
  return { ...record, findings, ...(successorKeys !== undefined ? { successorKeys } : {}) };
}
function dropGreenCiRemarks(remarks, checks, head) {
  if (!Array.isArray(remarks) || !remarks.length) return remarks;
  const green = greenCiCheckNames(checks, head);
  if (!green.size) return remarks;
  return remarks.filter(remark => !(remark?.source === 'ci' && ciFindingGreen(remark, green)));
}
export function readHeadChecks(repo, head, { timeoutMs = 15_000 } = {}) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? '') || !/^[a-f0-9]{40}$/.test(head ?? '')) return null;
  const [owner, name] = repo.split('/');
  const query = 'query($owner:String!,$name:String!,$head:GitObjectID!,$after:String){repository(owner:$owner,name:$name){object(oid:$head){... on Commit{statusCheckRollup{contexts(first:100,after:$after){nodes{__typename ... on CheckRun{name status conclusion startedAt completedAt checkSuite{commit{oid} app{slug}}} ... on StatusContext{context state createdAt targetUrl creator{__typename login}}} pageInfo{hasNextPage endCursor}}}}}}}';
  const nodes = [];
  let after = null;
  try {
    do {
      const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `head=${head}`];
      if (after !== null) args.push('-f', `after=${after}`);
      const data = JSON.parse(execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] }));
      if (data.errors) return null;
      const connection = data.data?.repository?.object?.statusCheckRollup?.contexts;
      if (!connection) return [];
      if (!Array.isArray(connection.nodes) || typeof connection.pageInfo?.hasNextPage !== 'boolean') return null;
      nodes.push(...connection.nodes);
      const next = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
      if (connection.pageInfo.hasNextPage && (!next || next === after)) return null;
      after = next;
    } while (after);
  } catch { return null; }
  return nodes
    .filter(check => check?.__typename === 'CheckRun' && check.checkSuite?.app?.slug === 'github-actions')
    .map(check => ({ ...check, head: check.checkSuite?.commit?.oid }));
}
const isSeparateIssue = finding => finding.section === 'separate-issue' && finding.unchecked === true &&
  finding.danger === false && (finding.recheckNew === true || ['P2', 'P3'].includes(finding.gateWeight ?? finding.weight));
// Hard limit: 2 strict rounds, then 1 recheck-only pass (RECHECK_ROUND = 3), then merge.
// At RECHECK_ROUND every remaining or new item moves to one Triage successor issue with no exceptions.
export function roundOutcome(record, round, strict = false) {
  const open = leftover(record);
  const capReached = round >= RECHECK_ROUND;
  const minorAtRoundTwo = strict && round >= ROUND_LIMIT;
  const successor = finding => capReached || finding.outOfContract || isSeparateIssue(finding) ||
    (finding.origin === 'pre-existing' && finding.outcome !== 'unresolved') ||
    (!isOwnerOrCiRemark(finding) && ['P2', 'P3'].includes(finding.gateWeight ?? finding.weight) && finding.unchecked === true) ||
    (minorAtRoundTwo && !isOwnerOrCiRemark(finding) && finding.outcome !== 'unresolved' && ['P2', 'P3'].includes(finding.weight));
  const blockers = !capReached && open.some(finding => !successor(finding));
  const raisedRisk = record.findings.some(finding => finding.riskRaised);
  const flags = raisedRisk || record.findings.some(finding => finding.outOfContract);
  const notes = [capReached && (open.length || flags) && `review reached hard limit (${ROUND_LIMIT} strict rounds + 1 recheck); remaining items moved to Triage`, raisedRisk && 'review raised the risk'].filter(Boolean);
  const warning = notes.length ? { warning: `warning: ${notes.join('; ')}` } : {};
  const simplifications = record.simplifications?.length ? { simplifications: record.simplifications } : {};
  if (!['clean', 'not-converged'].includes(record.outcome) || blockers)
    return { outcome: blockers && record.outcome === 'clean' ? 'not-converged' : record.outcome, successors: [], ...simplifications, ...warning };
  if (!open.length) return { outcome: 'clean', successors: [], ...simplifications, ...warning };
  const priority = item => capReached && item.members.some(finding => finding.origin !== 'pre-existing' && !finding.outOfContract &&
    ['P0', 'P1'].includes(finding.gateWeight ?? finding.weight));
  const ordered = openItems(open).sort((a, b) => Number(priority(b)) - Number(priority(a)));
  return { outcome: 'clean-with-successors', successors: ordered.map(item => {
    const separate = item.members.find(isSeparateIssue);
    const mustFile = capReached || (minorAtRoundTwo && item.members.some(finding => finding.origin !== 'pre-existing')) || Boolean(separate) || item.members.some(finding => finding.outOfContract || ['P0', 'P1'].includes(finding.gateWeight ?? finding.weight) || (finding.danger !== false && finding.weight !== 'P3'));
    return {
      key: item.key,
      origin: item.origin,
      ...(item.members.length > 1 ? { keys: item.members.map(finding => finding.key) } : {}),
      ...(separate ? { section: 'separate-issue', ...(separate.whyNeeded ? { whyNeeded: separate.whyNeeded } : {}) } : {}),
      line: `${mustFile ? 'must-file ' : ''}${findingLine(item)}`,
    };
  }), ...simplifications, ...warning };
}
function reviewRefusal(review, host = false, risk = undefined, ciPinned = false) {
  if (review.outcome === 'refused') return review.reason;
  if (review.outcome === 'not-reviewed') return review.repeated && (review.streakCause ?? review.cause) !== 'environment'
    ? `blocked: ${notReviewedTwice(review.streakCause ?? review.cause, review.causes, review.streakWork ?? receiptWork(review))}: ${review.reason}`
    : `not-reviewed: ${review.reason}; no round spent, request this head once more`;
  // The collector reads the last 64 KiB of gate output: keep the line inside it and say what was left out.
  const limit = review.limit ?? ROUND_LIMIT;
  const strict = strictPath(risk, limit);
  const all = openDefects(review.record).map(openLine), round = roundText(review.round, review.startedAt ? limit : review.attemptLimit ?? limit, strict), open = [];
  for (const line of all) { if (open.join('; ').length + line.length > 40000) break; open.push(line); }
  const list = `${all.length} open: ${open.join('; ')}${open.length < all.length ? `; ${all.length - open.length} more in the next round` : ''}`;
  if (!strict) return `review not-converged (${round}); ${host ? HOST_FAST_FIX : ciPinned ? CI_FAST_FIX : FAST_FIX}; ${list}${roundElapsed(review)}`;
  const nextStep = review.round >= ROUND_LIMIT
    ? 'fix and request the final recheck-only pass with gate.mjs preflight'
    : 'fix and request the next round with gate.mjs preflight';
  const hint = review.warning ? `${review.warning}; ` : '';
  return `${hint}review not-converged (${round}); ${nextStep}; ${list}${roundElapsed(review)}`;
}
// Strictness comes from the pinned risk (older receipts without it: from their limit, the fast path has one round).
const strictPath = (risk, limit) => risk === undefined ? limit > 1 : risk === 'risky';
const roundText = (round, limit, strict) => round <= limit ? `round ${round} of ${limit}` : round === RECHECK_ROUND ? `round ${round} (recheck-only)` : `round ${round}${strict ? ` (limit ${limit})` : ''}`;
const roundElapsed = review => Number.isFinite(timestamp(review.startedAt)) ? `; ${elapsed(review.startedAt, Date.now())}` : '';
// MONO-505: what the orchestrator picks itself, records with «Решил сам:» and reports to the owner without a question;
// MONO-512: also the way out after the last not-converged round, never another round.
export const EXITS = "pick an exit yourself, record it with «Решил сам:» and tell the owner (no question): merge what is done (behind a flag if incomplete) " +
  "and file the rest as successor issues; move the open findings to successor issues; or park the task";
const isCleanReceipt = (receipt, base, contractDigest) =>
  receipt?.producer === REVIEW_PRODUCER &&
  ACCEPTED.includes(receipt.review?.outcome) &&
  receipt.base === base &&
  (!contractDigest || !receipt.review?.contractDigest || receipt.review.contractDigest === contractDigest) &&
  receipt.consistency?.passed !== false;
function remarkSettled(remark, cleanReceipts, record, urgent = Boolean(remark.urgent)) {
  const [{ key }] = prRemarkFindings([remark]);
  const existing = record?.findings?.find(finding => finding.key === key);
  if (remark.source === 'ci' && !existing) {
    return cleanReceipts.some(receipt =>
      receipt.prRemarks?.some(prior => canonical(prior) === canonical(remark)) &&
      !leftover(receipt.review?.record).some(finding => finding.key === key));
  }
  if (!existing || !['closed', 'rejected'].includes(existing.status)) return false;
  if (existing.evidence !== remark.body) return false;
  return cleanReceipts.some(receipt =>
    receipt.prRemarks?.some(prior => canonical(prior) === canonical(remark)) &&
    receipt.review?.record?.findings?.some(finding =>
      finding.key === key && ['closed', 'rejected'].includes(finding.status) &&
      finding.evidence === remark.body));
}
// Clean is final for its head on the current base and contract; within the hard cap
// (ROUND_LIMIT strict rounds + 1 recheck), only an unsettled urgent remark, red CI,
// an owner remark, or a failed live run may open another round. At RECHECK_ROUND clean is final.
export function postCleanReason({ receipts = [], base, contractDigest, prRemarks = [], record = null, liveRunFailed = false, pins = null, binding = null }) {
  const sameScope = receipts.filter(receipt => receipt?.producer === REVIEW_PRODUCER && receipt.base === base &&
    (!contractDigest || !receipt.review?.contractDigest || receipt.review.contractDigest === contractDigest));
  const cleanReceipts = sameScope
    .filter(receipt => isCleanReceipt(receipt, base, contractDigest))
    .sort((a, b) => String(a.recordedAt).localeCompare(String(b.recordedAt)));
  if (!cleanReceipts.length) return { cleanHead: null, reason: null, cleanReceipts: [] };
  const latestClean = cleanReceipts.at(-1), cleanHead = latestClean.head;
  const spentTotal = receipts.filter(receipt => receipt?.producer === REVIEW_PRODUCER && receipt.review?.spent === true).length;
  const isCiOnlyFix = Boolean(prRemarks?.length) && prRemarks.every(item => item?.source === 'ci');
  if (spentTotal >= RECHECK_ROUND) {
    if (isCiOnlyFix && prRemarks.some(item => !remarkSettled(item, cleanReceipts, record, false))) {
      return { cleanHead, reason: 'red-ci', cleanReceipts };
    }
    return { cleanHead, reason: 'frozen', cleanReceipts };
  }
  const latestSpent = sameScope
    .filter(receipt => receipt.review?.spent === true)
    .sort((a, b) => String(a.recordedAt).localeCompare(String(b.recordedAt)))
    .at(-1);
  const isUrgentBot = item => item.source === 'bot' && item.urgent === true;
  const unsettled = (prRemarks ?? []).filter(item => !remarkSettled(item, cleanReceipts, record, isUrgentBot(item)));
  if (unsettled.some(isUrgentBot))
    return { cleanHead, reason: 'dangerous-finding', cleanReceipts };
  if (unsettled.some(item => item.source === 'ci'))
    return { cleanHead, reason: 'red-ci', cleanReceipts };
  if (unsettled.some(item => item.source === 'owner'))
    return { cleanHead, reason: 'owner-remark', cleanReceipts };
  const failedLiveRun = liveRunFailed === true ||
    Boolean(pins?.liveRun === true && binding && readLiveRun(cleanHead, binding)?.outcome === 'failed');
  if (failedLiveRun)
    return { cleanHead, reason: 'live-run-failed', cleanReceipts };
  if (latestSpent && !ACCEPTED.includes(latestSpent.review?.outcome) && String(latestSpent.recordedAt) > String(latestClean.recordedAt))
    return { cleanHead, reason: 'open-round', cleanReceipts };
  return { cleanHead, reason: 'frozen', cleanReceipts };
}
export function postCleanFreeze({ receipts = [], head, base, contractDigest, prRemarks = [], record = null, liveRunFailed = false, pins = null, binding = null }) {
  const state = postCleanReason({ receipts, base, contractDigest, prRemarks, record, liveRunFailed, pins, binding });
  if (state.reason !== 'frozen') return null;
  const cleanOnHead = state.cleanReceipts.findLast(receipt => receipt.head === head);
  const remarksDiffer = cleanOnHead && canonical(cleanOnHead.prRemarks ?? null) !== canonical(prRemarks?.length ? prRemarks : null);
  if (cleanOnHead && !remarksDiffer) return null;
  return {
    cleanHead: state.cleanHead,
    reason: `clean head ${state.cleanHead} is final on this contract; within the hard limit (${ROUND_LIMIT} strict rounds + 1 recheck) only an unsettled urgent remark, a red CI check, or an owner remark may open another review round; record anything else in one Triage issue`,
  };
}
const FAST_FIX = 'fix, run the full verification on the final head and request it with workerVerification {head, exitCode: 0}';
const HOST_FAST_FIX = 'fix and request the final head; the collection verifies it on the host';
const CI_FAST_FIX = 'fix and request the final head without workerVerification; CI verifies it on the pushed head';
// The worker cannot rerun a check that needs the host (process table): it fixes from this line and the log.
const hostFailure = verification => `verification failed on this head on the host (exit ${verification.exitCode}); fix and request again, ` +
  `the same head too for a flaky run; log ${verification.log}${verification.tail ? `; tail: ${clip(verification.tail.slice(-2000), 2000)}` : ''}`;
// The failing lines (test runner and verify summaries) say more than the last lines of a parallel run.
const failureLines = text => text.split("\n").filter(line => /^\s*(FAIL\b|not ok\b|✖)|AssertionError|Error:/.test(line)).join("\n");
// Pinned hostVerification: the product's full verification needs the host (for example the process table),
// so the collection runs it on the committed head before the review round. Only the verification command is
// wrapped in the host OS write sandbox. The owner opts into host verification per product. The run gets a clean checkout of
// exactly the request's head (a fresh repository beside the marker, outside every worker grant, reading objects
// from the worker repository but none of its configuration, hooks, filters or sparse patterns; only committed
// files, so untracked inputs such as node_modules are the command's own job), its own process group and a
// private temporary directory; the worker's working copy never feeds the result. The marker (review-rounds.mjs) holds the evidence snapshot and,
// before the command is released, the group: a receipt of that collection is not trusted while it exists,
// the group is stopped as a whole and the evidence settled when the command exits (here) or after a gate
// that died mid-run (collector recovery).
// Inherited Git routing would point the command's Git back at the worker repository whatever its directory.
const GIT_ROUTING = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX"];
// Only Mono's standard pinned command has a CI equivalent. A release or
// changed validation plan always takes the original full host path.
const MONO_REPO = "darkdepot/mono";
const VALIDATION_FILES = [".github/workflows/validate.yml", "scripts/verify.mjs", "scripts/ci-wait-parts.mjs",
  "scripts/host-verification-sandbox.mjs", "scripts/host-verification-sandbox.test.mjs"];
const SANDBOX_TEST = "macOS sandbox permits";
const MAC_PATTERNS = ["cleanup after parent exit", "MONO-585: recipe leaves", "MONO-666"];
export const MAC_TESTS = ["--test", "--test-reporter=tap", "--test-concurrency=2",
  `--test-name-pattern=^(${MAC_PATTERNS.join("|")})`,
  "scripts/skills-process.test.mjs", "scripts/qa-gpt-launch.test.mjs"];
// Only the release check runs these, outside sandbox-exec: they start Seatbelt themselves or need the bare host.
export const RELEASE_MAC_PATTERNS = ["AE8 teardown owned volume", "AE8 teardown gate volume", "MONO-1102: warm macOS APFS volume", "a real node --test file process stops once the shell",
  "a detached verification child surviving the gate", "Mono review runs CI wait"];
export const RELEASE_MAC_RUNS = [
  ["--test", "--test-reporter=tap", "--test-concurrency=2",
    "scripts/host-verification-sandbox.test.mjs", "scripts/orphan-guard.test.mjs"],
  ["--test", "--test-reporter=tap", "--test-concurrency=2", `--test-name-pattern=^(${RELEASE_MAC_PATTERNS.slice(-2).join("|")})`,
    "scripts/code-review.test.mjs", "scripts/gate.test.mjs"],
];
// The only selected test that may be skipped on a Mac.
export const LINUX_ONLY_TESTS = ["Linux bwrap allows the checkout and private temp, and denies a neighboring write"];
// Tests declared at the start of a line, also after `if (…) ` or `for (…) `. A title built at run time keeps its fixed
// start; null when it has none.
export const declaredTests = source => source.split(/^(?=(?:[^\n]*\))?[ \t]*test\()/m).flatMap(block => {
  const match = /^(?:[^\n]*?\))?[ \t]*test\((?:(["'`])((?:\\.|(?!\1).)*)\1( \+)?)?/.exec(block);
  if (!match) return [];
  const [title, ...rest] = match[2]?.split("${") ?? [null];
  return [{ title: title?.replace(/\\(.)/g, "$1") ?? null, dynamic: Boolean(match[3] || rest.length), block }];
});
// The first required macOS test absent from the passed names, or null. The run and every reader of its record ask here.
// readSource returns a selected file of the checked commit.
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
// Node exits 0 when tests are skipped and when a name filter selects none.
export function requireMacTests(tap, readSource, release) {
  const bad = tapTests(tap).find(item => !item.ok && !(item.skipped && LINUX_ONLY_TESTS.includes(item.name)));
  requireThat(!bad, `macOS test ${bad?.skipped ? "skipped" : "failed"}: ${bad?.name}`);
  const missing = missingMacTest(passedTests(tap), readSource, release);
  requireThat(missing === null, `no passing macOS test for ${missing}`);
}

const standardMono = pins => pins.shipRepo === MONO_REPO && pins.verification.command === "node" &&
  canonical(pins.verification.args) === canonical(["scripts/verify.mjs"]);

function canUseReviewCI(pins, repo, head, base, platform = process.platform) {
  if (pins.ciVerification || platform !== "darwin" || !standardMono(pins) || pins.release !== false) return false;
  const tree = ref => git(repo, "ls-tree", ref, "--", ...VALIDATION_FILES);
  const trusted = tree(base);
  return trusted.split("\n").length === VALIDATION_FILES.length && trusted === tree(head) && trusted === tree(pins.base);
}

const ghJsonAsync = (signal, ...args) => new Promise((resolve, reject) =>
  execFile("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120_000, signal },
    (error, stdout) => {
      if (error) return reject(error);
      try { resolve(JSON.parse(stdout.trim() || "null")); } catch (parseError) { reject(parseError); }
    }));

export const CI_EVENT_FAST_POLL_MS = 3_000;
export const CI_EVENT_FAST_WINDOW_MS = 2 * 60 * 1000;
export const CI_EVENT_POLL_MS = 30_000;
export const CI_EVENT_DEFAULT_WAIT_SEC = 60 * 60;

// Fast 3s CI polling for the first 2 awake minutes after push/ready (and for the first
// 2 workflow-registration retries when no run exists yet), stepping down to 30s afterward.
export function ciPollIntervalMs({
  awakeElapsedMs = 0,
  runRegistered = true,
  absentRetries = 0,
  pollMs = undefined,
} = {}) {
  if (pollMs !== undefined) return Math.max(1, Number(pollMs) || CI_EVENT_POLL_MS);
  if (!runRegistered) {
    return absentRetries < 2 ? CI_EVENT_FAST_POLL_MS : CI_EVENT_POLL_MS;
  }
  return awakeElapsedMs < CI_EVENT_FAST_WINDOW_MS ? CI_EVENT_FAST_POLL_MS : CI_EVENT_POLL_MS;
}

export async function reviewCI(pins, repo, head, base, { platform = process.platform, read,
  sleep, signal, now = Date.now, power, pollMs = undefined,
  waitSec = pins?.ciVerification?.waitSec ?? CI_EVENT_DEFAULT_WAIT_SEC } = {}) {
  if (!canUseReviewCI(pins, repo, head, base, platform)) return null;
  const fetch = read ?? ((...args) => ghJsonAsync(signal, ...args));
  const wait = sleep ?? (ms => new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  }));
  const effectiveWaitMs = Math.max(1, Number(waitSec) || CI_EVENT_DEFAULT_WAIT_SEC) * 1000;
  const effectivePower = power ?? (now === Date.now ? powerEvents : () => []);
  const startedAt = now();
  const deadline = createAwakeDeadlineChecker({ limitMs: effectiveWaitMs, power: effectivePower });
  let virtualElapsedMs = 0;
  // The draft opens at first collection. Give GitHub time to register the
  // push, without tying up a machine slot while its matrix is running.
  for (let poll = 0; ; poll++) {
    if (signal?.aborted) return null;
    let runs;
    try { runs = (await fetch("api", `repos/${MONO_REPO}/actions/workflows/validate.yml/runs?event=pull_request&head_sha=${head}`))?.workflow_runs; }
    catch { return null; }
    if (signal?.aborted || !Array.isArray(runs)) return null;
    const matchingRuns = runs.filter(r => Number.isSafeInteger(r.id) && r.id > 0 && r.head_sha === head && r.event === "pull_request" && r.path === VALIDATION_FILES[0] &&
      r.head_repository?.full_name === MONO_REPO && r.head_branch === pins.branch &&
      r.pull_requests?.some(pr => pr.head?.sha === head && pr.base?.ref === "main"));
    matchingRuns.sort((a, b) =>
      (Date.parse(b.created_at ?? b.updated_at ?? "") || 0) - (Date.parse(a.created_at ?? a.updated_at ?? "") || 0) || b.id - a.id);
    const run = matchingRuns[0];
    if (run?.status === "completed") {
      if (run.conclusion !== "success") return { refusal: `validate run ${run.id} on ${head}: ${run.conclusion}; fix or rerun CI and request again` };
      return { id: run.id, head, base, conclusion: run.conclusion };
    }
    if (!run && poll >= 2) return null;
    const beforeWaitMs = now();
    const check = deadline.check(startedAt, beforeWaitMs);
    if (check.reached || virtualElapsedMs >= effectiveWaitMs) break;
    const awakeElapsedMs = Math.max(check.awake.ms, virtualElapsedMs);
    const intervalMs = ciPollIntervalMs({
      awakeElapsedMs,
      runRegistered: Boolean(run),
      absentRetries: poll,
      pollMs,
    });
    const stepMs = Math.min(intervalMs, Math.max(1, check.remainingMs));
    await wait(stepMs);
    if (signal?.aborted) return null;
    const afterWaitMs = now();
    if (sleep && afterWaitMs <= beforeWaitMs) virtualElapsedMs += stepMs;
  }
  return { refusal: `validate still pending on ${head}; request again when CI completes` };
}
const VERIFIED_COMMIT_LOG_RE = /Verification passed \(\d+ checks on \d+ machines(, scope docs-only)?, commit ([a-f0-9]{40})\)\./;

const ghTextAsync = (signal, timeoutMs, ...args) => new Promise((resolve, reject) =>
  execFile("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs, signal },
    (error, stdout) => (error ? reject(error) : resolve(String(stdout ?? "")))));

async function readCommitCheckRunsAsync(repoSlug, sha, { signal, timeoutMs = 30_000 } = {}) {
  const found = [];
  const deadline = Date.now() + timeoutMs;
  for (let page = 1; page <= 100; page += 1) {
    if (signal?.aborted) throw new Error("CI wait aborted");
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("GitHub check-runs read timed out");
    const endpoint = `repos/${repoSlug}/commits/${sha}/check-runs?filter=all&per_page=100&page=${page}`;
    const data = await new Promise((resolve, reject) => execFile(
      "gh",
      ["api", endpoint],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: Math.min(15_000, remaining), signal },
      (error, stdout) => {
        if (error) return reject(error);
        try { resolve(JSON.parse(stdout.trim() || "null")); } catch (parseError) { reject(parseError); }
      },
    ));
    if (!data || !Array.isArray(data.check_runs) || !Number.isInteger(data.total_count) || data.total_count < 0) {
      throw new Error("invalid GitHub check-runs response");
    }
    for (const run of data.check_runs) {
      if (!run || typeof run.name !== "string" || !/^[a-f0-9]{40}$/.test(run.head_sha ?? "")) {
        throw new Error("invalid GitHub check run");
      }
      if (run.head_sha === sha) found.push(run);
    }
    if (data.check_runs.length < 100 || page * 100 >= data.total_count) return found;
  }
  throw new Error("GitHub check-runs pagination exceeds 100 pages");
}

async function readPrHeadAsync(repoSlug, branch, { signal } = {}) {
  if (!branch) return undefined;
  const prs = await ghJsonAsync(signal, "pr", "list", "--repo", repoSlug, "--head", branch, "--state", "open",
    "--json", "number,headRefOid,isCrossRepository");
  if (!Array.isArray(prs)) return undefined;
  const same = prs.filter(pr => !pr?.isCrossRepository);
  if (!same.length) return null;
  if (same.length !== 1) return undefined;
  return typeof same[0].headRefOid === "string" ? same[0].headRefOid : undefined;
}

const SHA40 = /^[a-f0-9]{40}$/;

function stripBaseBranchPrefix(ref) {
  if (typeof ref !== "string") return null;
  const trimmed = ref.trim();
  if (!trimmed) return null;
  return trimmed.replace(/^refs\/remotes\/[^/]+\//, "").replace(/^origin\//, "").replace(/^refs\/heads\//, "") || null;
}

function normalizeCommitInfo(raw, fallbackSha = null) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const sha = SHA40.test(raw.sha ?? "") ? raw.sha : fallbackSha;
  const tree = SHA40.test(raw.tree?.sha ?? "")
    ? raw.tree.sha
    : SHA40.test(raw.tree ?? "") ? raw.tree : null;
  const parents = Array.isArray(raw.parents)
    ? raw.parents.map(p => (typeof p === "string" ? p : p?.sha)).filter(s => SHA40.test(s ?? ""))
    : null;
  return { sha, tree, parents };
}

function gitQuiet(cwd, ...args) {
  const env = safeGitEnv();
  const res = spawnSync("git", [...safeGitArgs, ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return res.status === 0 ? String(res.stdout ?? "").trim() : null;
}

async function resolveCommitInfoAsync(repoSlug, repo, sha, { readCommit, readCommitTree, signal } = {}) {
  if (!SHA40.test(sha ?? "")) return null;
  if (readCommit) {
    return normalizeCommitInfo(await readCommit(repoSlug, sha), sha);
  }
  if (readCommitTree) {
    const custom = await readCommitTree(repoSlug, sha);
    return SHA40.test(custom ?? "") ? { sha, tree: custom, parents: null } : null;
  }
  if (repo) {
    const out = gitQuiet(repo, "show", "-s", "--format=%T%n%P", sha);
    if (out !== null) {
      const [treeLine = "", parentsLine = ""] = out.split(/\r?\n/);
      if (SHA40.test(treeLine.trim())) {
        const parents = parentsLine.trim() ? parentsLine.trim().split(/\s+/).filter(s => SHA40.test(s)) : [];
        return { sha, tree: treeLine.trim(), parents };
      }
    }
  }
  const commitObj = await ghJsonAsync(signal, "api", `repos/${repoSlug}/git/commits/${sha}`);
  return normalizeCommitInfo(commitObj, sha);
}

function isLocalAncestor(repo, ancestor, descendantRef) {
  if (!repo || !SHA40.test(ancestor ?? "") || !descendantRef) return false;
  return gitQuiet(repo, "merge-base", "--is-ancestor", ancestor, descendantRef) !== null;
}

async function isCommitOnBaseBranchAsync({ repoSlug, repo, baseParent, baseRef, prBaseRef, isBaseAncestor, signal }) {
  if (!SHA40.test(baseParent ?? "")) return { ok: false, transient: false, reason: "invalid base parent SHA" };
  const baseBranch = stripBaseBranchPrefix(baseRef) || stripBaseBranchPrefix(prBaseRef);
  if (!baseBranch) return { ok: false, transient: false, reason: "cannot determine PR base branch" };
  if (isBaseAncestor) {
    try {
      return { ok: Boolean(await isBaseAncestor(repoSlug, baseParent, baseBranch)), transient: false, baseBranch };
    } catch (error) {
      return { ok: false, transient: true, reason: error.message, baseBranch };
    }
  }
  const localRefs = [...new Set([
    baseRef,
    !baseRef && prBaseRef ? `origin/${prBaseRef}` : null,
    !baseRef && prBaseRef ? prBaseRef : null,
  ].filter(Boolean))];
  for (const ref of localRefs) {
    if (isLocalAncestor(repo, baseParent, ref)) {
      return { ok: true, transient: false, baseBranch };
    }
  }
  const encodedBase = baseBranch.split("/").map(encodeURIComponent).join("/");
  try {
    const cmp = await ghJsonAsync(signal, "api", `repos/${repoSlug}/compare/${encodedBase}...${baseParent}?per_page=1`);
    const onBase = (cmp?.status === "identical" || cmp?.status === "behind") && Number(cmp?.ahead_by) === 0;
    return { ok: onBase, transient: false, baseBranch, status: cmp?.status ?? null };
  } catch (error) {
    const detail = `${error?.message ?? ""}\n${error?.stderr ?? ""}`;
    if (/\bHTTP (404|422)\b/.test(detail)) {
      return { ok: false, transient: false, baseBranch, reason: error.message };
    }
    return { ok: false, transient: true, baseBranch, reason: error.message };
  }
}

async function verifyDocsOnlyDiffAsync({
  repoSlug,
  repo,
  head,
  verifiedCommit = head,
  baseParent = null,
  baseRef = null,
  prBaseRef = null,
  pinsBase = null,
  readDiffFiles,
  signal,
}) {
  const checkFiles = (files) => {
    if (!Array.isArray(files)) return { ok: false, transient: false, reason: "PR diff files unavailable for docs-only scope" };
    if (!isDocsOnlyDiff(files)) {
      const nonDocs = files.filter((file) => typeof file !== "string" || !DOCS_ONLY_PATH.test(file)).slice(0, 5);
      return {
        ok: false,
        transient: false,
        reason: nonDocs.length
          ? `diff touches non-docs files (${nonDocs.join(", ")})`
          : "empty diff cannot justify docs-only scope",
      };
    }
    return { ok: true, transient: false, files };
  };
  if (readDiffFiles) {
    try {
      return checkFiles(await readDiffFiles({ repoSlug, repo, head, verifiedCommit, baseParent, baseRef, prBaseRef, pinsBase }));
    } catch (error) {
      return { ok: false, transient: true, reason: error.message };
    }
  }
  const isSyntheticMerge = Boolean(SHA40.test(baseParent ?? "") && SHA40.test(verifiedCommit ?? "") && verifiedCommit !== head);
  const diffTarget = isSyntheticMerge ? verifiedCommit : head;
  const baseCandidates = isSyntheticMerge
    ? [baseParent]
    : [...new Set([
      SHA40.test(baseParent ?? "") ? baseParent : null,
      SHA40.test(pinsBase ?? "") ? pinsBase : null,
      baseRef || null,
      prBaseRef ? `origin/${stripBaseBranchPrefix(prBaseRef)}` : null,
      prBaseRef ? stripBaseBranchPrefix(prBaseRef) : null,
    ].filter(Boolean))];
  if (repo && gitQuiet(repo, "rev-parse", "--verify", "--quiet", `${diffTarget}^{commit}`) !== null) {
    for (const candidate of baseCandidates) {
      if (gitQuiet(repo, "rev-parse", "--verify", "--quiet", `${candidate}^{commit}`) === null) continue;
      const env = safeGitEnv();
      const res = spawnSync("git", [...safeGitArgs, "diff", "--name-only", "--no-renames", "-z", `${candidate}...${diffTarget}`], {
        cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      });
      if (res.status !== 0) continue;
      return checkFiles(String(res.stdout ?? "").split("\0").filter(Boolean));
    }
  }
  const apiBase = isSyntheticMerge
    ? baseParent
    : (SHA40.test(baseParent ?? "") ? baseParent
      : SHA40.test(pinsBase ?? "") ? pinsBase
      : stripBaseBranchPrefix(baseRef) || stripBaseBranchPrefix(prBaseRef));
  if (!apiBase) {
    return { ok: false, transient: false, reason: "cannot determine PR base to verify docs-only scope" };
  }
  const encodedBase = apiBase.split("/").map(encodeURIComponent).join("/");
  try {
    const cmp = await ghJsonAsync(signal, "api", `repos/${repoSlug}/compare/${encodedBase}...${diffTarget}`);
    const files = Array.isArray(cmp?.files) ? cmp.files : null;
    if (!files || files.length >= 300) {
      return { ok: false, transient: false, reason: "GitHub compare file list unavailable or truncated for docs-only scope" };
    }
    const paths = [];
    for (const file of files) {
      if (typeof file?.filename !== "string" || !file.filename) {
        return { ok: false, transient: false, reason: "invalid file entry in GitHub compare response" };
      }
      paths.push(file.filename);
      if (typeof file?.previous_filename === "string" && file.previous_filename) {
        paths.push(file.previous_filename);
      }
    }
    return checkFiles(paths);
  } catch (error) {
    const detail = `${error?.message ?? ""}\n${error?.stderr ?? ""}`;
    if (/\bHTTP (404|422)\b/.test(detail)) {
      return { ok: false, transient: false, reason: error.message };
    }
    return { ok: false, transient: true, reason: error.message };
  }
}

// Verify that a completed green check-run actually verified `head` with an acceptable scope:
// - `push`: exact Git tree match against `head^{tree}` (always full scope).
// - `pull_request`: either exact `head` commit+tree, or a 2-parent merge commit whose parents
//   are `head` and a commit on the base branch (matching GitHub's `refs/pull/N/merge`).
// - `scope docs-only`: accepted ONLY for pull_request runs whose full diff stays strictly
//   inside DOCS_ONLY_PATH; any other diff or event requires a full run.
async function verifyCheckRunTree({
  pins = null,
  repoSlug,
  repo,
  head,
  expectedTree,
  baseRef = null,
  checkName,
  selected,
  signal,
  readWorkflowRun,
  readJobLogs,
  readCommit,
  readCommitTree,
  isBaseAncestor,
  readDiffFiles,
}) {
  const isMonoVerifyScript = pins?.verification?.command === "node" &&
    canonical(pins?.verification?.args) === canonical(["scripts/verify.mjs"]);
  const requireMonoWorkflow = isMonoVerifyScript && checkName === "validate";
  if (requireMonoWorkflow && selected?.app?.slug && selected.app.slug !== "github-actions") {
    return { ok: false, mismatch: true, reason: `CI check ${checkName} #${selected.id} on ${head} came from untrusted app ${selected.app.slug}` };
  }
  const url = String(selected?.details_url ?? selected?.html_url ?? "");
  const runMatch = /\/actions\/runs\/(\d+)/.exec(url);
  if (!runMatch) {
    if (requireMonoWorkflow) {
      return { ok: false, mismatch: true, reason: `CI check ${checkName} #${selected.id} on ${head} lacks workflow run proof for tree ${expectedTree.slice(0, 12)}` };
    }
    return { ok: true, verifiedCommit: head, verifiedTree: expectedTree, event: null };
  }
  const wfRunId = runMatch[1];
  const jobMatch = /\/job\/(\d+)/.exec(url);
  const jobId = jobMatch ? jobMatch[1] : String(selected.id);
  let wfRun;
  try {
    wfRun = readWorkflowRun
      ? await readWorkflowRun(repoSlug, wfRunId)
      : await ghJsonAsync(signal, "api", `repos/${repoSlug}/actions/runs/${wfRunId}`);
  } catch (error) {
    return { ok: false, transient: true, reason: error.message };
  }
  if (!wfRun || typeof wfRun !== "object" || Array.isArray(wfRun)) {
    return { ok: false, mismatch: true, reason: `CI check ${checkName} #${selected.id} returned invalid workflow run metadata` };
  }
  if (wfRun.head_repository?.full_name && wfRun.head_repository.full_name.toLowerCase() !== repoSlug.toLowerCase()) {
    return { ok: false, mismatch: true, reason: `CI check ${checkName} #${selected.id} belongs to foreign repository ${wfRun.head_repository.full_name}` };
  }
  if (wfRun.head_sha && wfRun.head_sha !== head) {
    return { ok: false, mismatch: true, reason: `CI check ${checkName} #${selected.id} workflow head_sha ${wfRun.head_sha} != ${head}` };
  }
  if (wfRun.status && wfRun.status !== "completed") {
    return { ok: false, transient: true, reason: `workflow run ${wfRunId} still ${wfRun.status}` };
  }
  if (wfRun.conclusion && wfRun.conclusion !== "success") {
    return { ok: false, mismatch: true, reason: `CI check ${checkName} on ${head} workflow run ${wfRunId} concluded ${wfRun.conclusion}` };
  }
  if (requireMonoWorkflow && wfRun.path && wfRun.path !== VALIDATION_FILES[0]) {
    return { ok: false, mismatch: true, reason: `CI check ${checkName} #${selected.id} ran untrusted workflow ${wfRun.path}` };
  }

  if (wfRun.event === "push") {
    let pushTree = SHA40.test(wfRun.head_commit?.tree_id ?? "") ? wfRun.head_commit.tree_id : null;
    if (!pushTree) {
      try { pushTree = (await resolveCommitInfoAsync(repoSlug, repo, head, { readCommit, readCommitTree, signal }))?.tree ?? null; }
      catch (error) { return { ok: false, transient: true, reason: error.message }; }
    }
    if (pushTree !== expectedTree) {
      return { ok: false, mismatch: true, reason: `CI check ${checkName} #${selected.id} verified tree ${String(pushTree).slice(0, 12)}, expected ${expectedTree.slice(0, 12)} for ${head.slice(0, 8)}` };
    }
    return { ok: true, verifiedCommit: head, verifiedTree: pushTree, scope: "full", event: "push" };
  }

  const expectsVerifyLog = Boolean(readJobLogs) || (requireMonoWorkflow && (!wfRun.path || wfRun.path === VALIDATION_FILES[0]));
  if (!expectsVerifyLog) {
    if (wfRun.event === "pull_request" && Array.isArray(wfRun.pull_requests) && wfRun.pull_requests.length > 0 &&
        !wfRun.pull_requests.some(pr => pr?.head?.sha === head)) {
      return { ok: false, mismatch: true, reason: `CI check ${checkName} #${selected.id} pull_request metadata does not match head ${head.slice(0, 8)}` };
    }
    return { ok: true, verifiedCommit: head, verifiedTree: expectedTree, event: wfRun.event ?? null };
  }

  let logs;
  try {
    logs = readJobLogs
      ? String(await readJobLogs(repoSlug, jobId) ?? "")
      : await ghTextAsync(signal, 30_000, "api", `repos/${repoSlug}/actions/jobs/${jobId}/logs`);
  } catch (error) {
    return { ok: false, transient: true, reason: error.message };
  }
  const match = VERIFIED_COMMIT_LOG_RE.exec(logs);
  if (!match) {
    return { ok: false, mismatch: true, reason: `CI check ${checkName} #${selected.id} on ${head} did not report a verified commit SHA for ${head.slice(0, 8)}` };
  }
  const verifiedScope = match[1] ? "docs-only" : "full";
  const verifiedCommit = match[2];
  let verifiedInfo;
  try {
    verifiedInfo = await resolveCommitInfoAsync(repoSlug, repo, verifiedCommit, { readCommit, readCommitTree, signal });
  } catch (error) {
    const detail = `${error?.message ?? ""}\n${error?.stderr ?? ""}`;
    if (/\bHTTP (404|422)\b/.test(detail)) {
      return { ok: false, mismatch: true, reason: `CI check ${checkName} #${selected.id} verified commit ${verifiedCommit.slice(0, 8)} was not found in ${repoSlug}` };
    }
    return { ok: false, transient: true, reason: error.message };
  }
  if (!verifiedInfo?.tree) {
    return { ok: false, mismatch: true, reason: `CI check ${checkName} #${selected.id} verified commit ${verifiedCommit.slice(0, 8)} has no resolvable tree` };
  }

  if (wfRun.event === "pull_request") {
    const matchingPr = Array.isArray(wfRun.pull_requests)
      ? (wfRun.pull_requests.find(pr => pr?.head?.sha === head) ?? (wfRun.pull_requests.length === 1 ? wfRun.pull_requests[0] : null))
      : null;
    const prBaseRef = typeof matchingPr?.base?.ref === "string" ? matchingPr.base.ref : null;
    let baseParent = null;
    if (verifiedCommit === head) {
      if (verifiedInfo.tree !== expectedTree) {
        return {
          ok: false,
          mismatch: true,
          reason: `CI check ${checkName} #${selected.id} verified tree ${verifiedInfo.tree.slice(0, 12)} (commit ${verifiedCommit.slice(0, 8)}), expected ${expectedTree.slice(0, 12)}`,
        };
      }
    } else {
      const parents = verifiedInfo.parents;
      if (!Array.isArray(parents) || parents.length !== 2) {
        return {
          ok: false,
          mismatch: true,
          reason: `CI check ${checkName} #${selected.id} verified commit ${verifiedCommit.slice(0, 8)}, not head ${head.slice(0, 8)} or a 2-parent PR merge commit`,
        };
      }
      const headIdx = parents.indexOf(head);
      if (headIdx === -1) {
        return {
          ok: false,
          mismatch: true,
          reason: `CI check ${checkName} #${selected.id} verified merge commit ${verifiedCommit.slice(0, 8)} (parents ${parents.map(p => p.slice(0, 8)).join(", ")}), which does not include ${head.slice(0, 8)}`,
        };
      }
      baseParent = parents[headIdx === 0 ? 1 : 0];
      if (baseParent === head) {
        return {
          ok: false,
          mismatch: true,
          reason: `CI check ${checkName} #${selected.id} verified merge commit ${verifiedCommit.slice(0, 8)} has no distinct base-branch parent`,
        };
      }
      const baseCheck = await isCommitOnBaseBranchAsync({
        repoSlug,
        repo,
        baseParent,
        baseRef,
        prBaseRef,
        isBaseAncestor,
        signal,
      });
      if (baseCheck.transient) {
        return { ok: false, transient: true, reason: baseCheck.reason };
      }
      if (!baseCheck.ok) {
        return {
          ok: false,
          mismatch: true,
          reason: `CI check ${checkName} #${selected.id} verified merge commit ${verifiedCommit.slice(0, 8)} whose base parent ${baseParent.slice(0, 8)} is not on base branch ${baseCheck.baseBranch ?? "unknown"}`,
        };
      }
    }
    if (verifiedScope === "docs-only") {
      const scopeCheck = await verifyDocsOnlyDiffAsync({
        repoSlug,
        repo,
        head,
        verifiedCommit,
        baseParent,
        baseRef,
        prBaseRef,
        pinsBase: pins?.base ?? null,
        readDiffFiles,
        signal,
      });
      if (scopeCheck.transient) {
        return { ok: false, transient: true, reason: scopeCheck.reason };
      }
      if (!scopeCheck.ok) {
        return {
          ok: false,
          mismatch: true,
          scope: "docs-only",
          reason: `CI check ${checkName} #${selected.id} on ${head} ran docs-only scope, which is invalid because ${scopeCheck.reason}; full CI run required`,
        };
      }
    }
    return {
      ok: true,
      verifiedCommit,
      verifiedTree: verifiedInfo.tree,
      ...(baseParent ? { baseParent } : {}),
      scope: verifiedScope,
      event: "pull_request",
    };
  }

  if (verifiedScope === "docs-only") {
    return {
      ok: false,
      mismatch: true,
      scope: "docs-only",
      reason: `CI check ${checkName} #${selected.id} on ${head} ran docs-only scope outside pull_request (event=${wfRun.event ?? "unknown"}); full CI run required`,
    };
  }
  if (verifiedInfo.tree !== expectedTree) {
    return {
      ok: false,
      mismatch: true,
      reason: `CI check ${checkName} #${selected.id} verified tree ${verifiedInfo.tree.slice(0, 12)} (commit ${verifiedCommit.slice(0, 8)}), not ${head.slice(0, 8)} (tree ${expectedTree.slice(0, 12)})`,
    };
  }
  return { ok: true, verifiedCommit, verifiedTree: verifiedInfo.tree, scope: "full", event: wfRun.event ?? null };
}

// MONO-1078: polls the pinned GitHub CI check on the exact requested commit and verifies what CI tested.
// Never falls back to full host verification, never reserves a host-run, never treats red or
// missing CI (or a mismatched commit/tree) as green, and keeps waiting when responses are absent or unavailable.
export async function watchPinnedCiCheck({
  pins,
  repo,
  head,
  baseRef = pins?.baseRef ?? null,
  binding = null,
  readChecks,
  readPrHead,
  readWorkflowRun,
  readJobLogs,
  readCommit,
  readCommitTree,
  isBaseAncestor,
  readDiffFiles,
  verifyCheckTree,
  onEvent,
  pollMs = undefined,
  waitSec = pins?.ciVerification?.waitSec ?? CI_EVENT_DEFAULT_WAIT_SEC,
  now = Date.now,
  power,
  sleep,
  signal,
} = {}) {
  const checkName = pins?.ciVerification?.check;
  if (!checkName || !SHA40.test(head ?? "")) {
    return { status: "red", check: checkName ?? null, head, reason: "missing pinned CI check or head SHA" };
  }
  let repoSlug = typeof pins?.shipRepo === "string" && pins.shipRepo.trim() ? pins.shipRepo.trim() : null;
  if (!repoSlug && repo) {
    try { repoSlug = githubRepo(git(repo, "remote", "get-url", "origin")); } catch { repoSlug = null; }
  }
  if (!repoSlug) {
    return { status: "red", check: checkName, head, reason: `CI check ${checkName} on ${head}: PR repository unavailable` };
  }
  let expectedTree = null;
  try { expectedTree = (await resolveCommitInfoAsync(repoSlug, repo, head, { readCommit, readCommitTree, signal }))?.tree ?? null; }
  catch { expectedTree = null; }
  if (!expectedTree) {
    return { status: "red", check: checkName, head, reason: `CI check ${checkName} on ${head}: cannot resolve Git tree for ${head}` };
  }
  const effectiveWaitMs = Math.max(1, Number(waitSec) || CI_EVENT_DEFAULT_WAIT_SEC) * 1000;
  const effectivePower = power ?? (now === Date.now ? powerEvents : () => []);
  const startedAt = now();
  const deadline = createAwakeDeadlineChecker({ limitMs: effectiveWaitMs, power: effectivePower });
  const emitEvent = event => {
    try { onEvent?.({ repo: repoSlug, head, check: checkName, at: now(), ...event }); } catch { /* observer error never breaks wait */ }
  };

  const fetchChecks = readChecks
    ? () => readChecks(repoSlug, head)
    : () => readCommitCheckRunsAsync(repoSlug, head, { signal });
  const fetchPrHead = readPrHead
    ? () => readPrHead(repoSlug, pins?.branch)
    : () => readPrHeadAsync(repoSlug, pins?.branch, { signal });

  const confirmPrHead = async () => {
    try {
      const liveHead = await fetchPrHead();
      if (typeof liveHead === "string" && /^[a-f0-9]{40}$/.test(liveHead) && liveHead !== head) {
        if (binding) clearCiVerified(head, binding);
        const reason = `PR head moved to ${liveHead}; request for ${head} is stale, request the new head`;
        emitEvent({ type: "stale", state: "stale", liveHead, reason });
        return { status: "stale", check: checkName, head, liveHead, reason };
      }
    } catch { /* transient PR-head read error keeps waiting */ }
    return null;
  };

  const waitStep = ms => {
    if (signal?.aborted) return Promise.resolve();
    if (sleep) return Promise.resolve(sleep(ms, signal));
    return new Promise(resolve => {
      let settled = false;
      let timer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      if (Number.isFinite(ms) && ms > 0) timer = setTimeout(finish, ms);
      else return resolve();
      signal?.addEventListener("abort", finish, { once: true });
    });
  };

  let sawCheckRun = false;
  let absentRetries = 0;
  while (true) {
    if (signal?.aborted) {
      return { status: "aborted", check: checkName, head, reason: `CI wait for ${checkName} on ${head} aborted` };
    }
    const stale = await confirmPrHead();
    if (stale) return stale;
    let pollSawAbsent = false;
    try {
      const runs = await fetchChecks();
      const headRuns = (Array.isArray(runs) ? runs : []).filter(run => run && run.head_sha === head);
      const evaluated = evaluateNamedCheckRuns(headRuns, checkName);
      if (evaluated.state !== "absent") sawCheckRun = true;
      else pollSawAbsent = true;
      if (evaluated.state === "completed") {
        const staleAfter = await confirmPrHead();
        if (staleAfter) return staleAfter;
        if (evaluated.conclusion === "success") {
          const treeCheck = verifyCheckTree
            ? await verifyCheckTree({ repoSlug, repo, head, expectedTree, baseRef, checkName, selected: evaluated.selected, signal })
            : await verifyCheckRunTree({
              pins, repoSlug, repo, head, expectedTree, baseRef, checkName, selected: evaluated.selected,
              signal, readWorkflowRun, readJobLogs, readCommit, readCommitTree, isBaseAncestor, readDiffFiles,
            });
          if (treeCheck?.ok) {
            const scope = typeof treeCheck.scope === "string" && treeCheck.scope ? treeCheck.scope : undefined;
            if (binding) {
              writeCiVerified(
                head,
                { check: checkName, runId: evaluated.selected.id, ...(scope ? { scope } : {}) },
                binding,
              );
            }
            const verifiedPayload = {
              runId: evaluated.selected.id,
              tree: expectedTree,
              verifiedCommit: treeCheck.verifiedCommit,
              verifiedTree: treeCheck.verifiedTree,
              ...(scope ? { scope } : {}),
              ...(treeCheck.baseParent ? { baseParent: treeCheck.baseParent } : {}),
              event: treeCheck.event ?? null,
            };
            emitEvent({ type: "completed", state: "green", conclusion: "success", ...verifiedPayload });
            return { status: "green", check: checkName, head, conclusion: "success", ...verifiedPayload };
          }
          if (treeCheck?.transient) {
            emitEvent({ type: "waiting", state: "unavailable", error: treeCheck.reason });
          } else {
            if (binding) clearCiVerified(head, binding);
            const reason = treeCheck?.reason ?? `CI check ${checkName} #${evaluated.selected.id} on ${head} does not match tree ${expectedTree.slice(0, 12)}`;
            emitEvent({ type: "completed", state: "red", conclusion: "tree-mismatch", runId: evaluated.selected.id, reason });
            return { status: "red", check: checkName, head, runId: evaluated.selected.id, conclusion: "tree-mismatch", reason };
          }
        } else {
          if (binding) clearCiVerified(head, binding);
          const reason = `CI check ${checkName} on ${head} concluded ${evaluated.conclusion}; fix or manually rerun CI and request again`;
          emitEvent({ type: "completed", state: "red", conclusion: evaluated.conclusion, runId: evaluated.selected.id, reason });
          return { status: "red", check: checkName, head, runId: evaluated.selected.id, conclusion: evaluated.conclusion, reason };
        }
      } else {
        emitEvent({ type: evaluated.state === "pending" ? "pending" : "waiting", state: evaluated.state });
      }
    } catch (error) {
      if (signal?.aborted) {
        return { status: "aborted", check: checkName, head, reason: `CI wait for ${checkName} on ${head} aborted` };
      }
      emitEvent({ type: "waiting", state: "unavailable", error: error.message });
    }
    const check = deadline.check(startedAt, now());
    if (check.reached) {
      const reason = `CI check ${checkName} on ${head} did not complete within ${Math.round(effectiveWaitMs / 1000)}s; request again when CI completes`;
      emitEvent({ type: "timeout", state: "timeout", reason });
      return { status: "timeout", check: checkName, head, reason };
    }
    const nextPollMs = ciPollIntervalMs({
      awakeElapsedMs: check.awake.ms,
      runRegistered: sawCheckRun || !pollSawAbsent,
      absentRetries,
      pollMs,
    });
    if (!sawCheckRun && pollSawAbsent) absentRetries += 1;
    await waitStep(Math.min(nextPollMs, check.remainingMs));
  }
}

// MONO-507: the run first takes a machine-wide host slot in the verification pool; the wait is outside its duration.
// A gate stopped by SIGINT/SIGTERM ends the detached verification group before its slot is released.
export async function runHostVerification(verification, repo, head, evidenceRoot, collectionId, pinsFile, onMarker) {
  if (verification?.noSlot === true) {
    return runHostVerificationInSlot(verification, repo, head, evidenceRoot, collectionId, pinsFile, { setStop: () => {} }, onMarker);
  }
  return withHostSlot({ ...hostRunPool(), label: `host verification ${collectionId}` }, slot => runHostVerificationInSlot(verification, repo, head, evidenceRoot, collectionId, pinsFile, slot, onMarker));
}
function openVerificationLog(marker) {
  const base = marker.replace(/\.running$/, "");
  for (let n = 1; ; n++) {
    const log = n === 1 ? `${base}.log` : `${base}-${n}.log`;
    try { return { log, fd: fs.openSync(log, "wx", 0o644) }; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
}

async function runHostVerificationInSlot({ command, args, ci, macOnly = !!ci, mono, darwinUserTemp, releaseMac, unsandboxed }, repo, head, evidenceRoot, collectionId, pinsFile, slot, onMarker) {
  const marker = hostRunMarker(evidenceRoot, collectionId);
  let checkout = null;
  let warmSlot = null;
  let warmMount = null;
  let keepWarmClaim = false;
  // MONO-482 review: a conflicting open run refuses this one before anything runs.
  let opened;
  try { openHostRun(evidenceRoot, collectionId, pinsFile, { sandboxed: true, onOpen: state => { opened = state; onMarker?.(state); } }); }
  catch (error) { if (error.code === "EHOSTRUN") return { command, args, host: true, head, exitCode: null, busy: error.message }; throw error; }
  const { log, fd } = openVerificationLog(marker);
  const startedAt = Date.now();
  let tempRoot;
  // The wrapper leads the group and runs the command only after "go": the group is durable in the marker first,
  // and a gate that dies before that closes stdin, so nothing unregistered runs.
  // Fixed code: the command arrives as data in argv, never inside the code.
  const wrapper = `(async()=>{let token="";for await(const chunk of process.stdin)token+=chunk;if(token!=="go\\n")process.exit(1);
let status=0;for(const {launch:[command,...args],env} of JSON.parse(process.argv[1])){
const r=require("node:child_process").spawnSync(command,args,{stdio:["ignore","inherit","inherit"],env:{...process.env,...env}});
if(r.error)console.error(r.error.message);status||=r.status??(r.signal?128:1);}process.exit(status);})()`;
  try {
    let sandbox, env;
    let preparing = "clean checkout of the head";
    const probeCacheFile = sandboxProbeCacheFile(process.env);
    // The marker exists before the checkout, so a gate that dies here leaves it to collector recovery.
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
          cwd: checkout,
          env,
          checkout,
          tempRoot,
          profileKind: "darwin-user-temp",
          cacheFile: probeCacheFile,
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
          cwd: checkout,
          env,
          checkout,
          tempRoot,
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
        // Seatbelt cannot be nested. Only the installed pack's trusted test
        // runs here (once per boot for the installed sandbox files). Code from
        // a reviewed head stays inside Seatbelt; only the release check runs
        // its commit outside (releaseMac, unsandboxed).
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
      if (!cause?.volumeCleanupFailed) {
        removeHostCheckout(evidenceRoot, collectionId);
      }
      return { command, args, host: true, head, exitCode: 1, error, durationMs: Date.now() - startedAt, log, tail: error };
    }
    let group = null, procStart = null, procStartEpoch = null, exited = false, registered = null;
    const { exitCode, error } = await new Promise(resolve => {
      const confined = [sandbox.command, ...sandbox.args];
      // Tests that see this run's private temp take themselves for nested ones, so outside the sandbox they get the usual temp.
      const hostTemp = Object.fromEntries(["TMPDIR", "TMP", "TEMP"].map(key => [key, os.tmpdir()]));
      const launches = macOnly ? [] : [unsandboxed ? { launch: [command, ...args], env: hostTemp } : { launch: [...confined, command, ...args] }];
      if (macOnly || releaseMac) launches.push({ launch: [...confined, command, ...MAC_TESTS] });
      // The tests must not take the host's live slots.
      if (releaseMac) for (const run of RELEASE_MAC_RUNS) launches.push({ launch: [command, ...run],
        env: { ...hostTemp, MONO_CLAUDE_LOGIN_CHECK: "off", MONO_HOST_SLOTS_DIR: path.join(tempRoot, "slots") } });
      const child = spawn(process.execPath, ["--input-type=commonjs", "-e", wrapper, JSON.stringify(launches)],
        { cwd: checkout, detached: true, stdio: ["pipe", fd, fd], env });
      child.stdin.on("error", () => {});
      child.once("error", cause => resolve({ exitCode: null, error: cause.message }));
      child.once("exit", (code, signal) => { exited = true; resolve({ exitCode: code ?? (signal ? 128 : null), error: signal ? `signal ${signal}` : null }); });
      try {
        group = child.pid; slot.setStop(() => { if (!exited && group) try { process.kill(-group, "SIGKILL"); } catch {} });
        procStart = processStart(group);
        procStartEpoch = processStartEpoch(group);
        if (!procStart) throw new Error("verification group incarnation unavailable");
        const state = { ...opened, group, procStart, ...(Number.isFinite(procStartEpoch) ? { procStartEpoch } : {}) };
        atomicJson(marker, state);
        onMarker?.(state);
        const release = () => { registered = true; child.stdin.end("go\n"); };
        const refuse = cause => { registered = cause.message; child.stdin.destroy(); };
        // A collector can retain the checkpoint if the gate dies. The host command has no IPC channel.
        if (globalThis.monoHostRunCheckpoint) globalThis.monoHostRunCheckpoint(state).then(release, refuse);
        else release();
      } catch (cause) { child.stdin.destroy(); registered = cause.message; }
    });
    fs.closeSync(fd);
    // Descendants left by the command could still write evidence: the whole group ends before the evidence check.
    const descendants = group ? await stopHostGroup(group, procStart, { procStartEpoch, leaderExited: exited }) : null;
    keepWarmClaim = Boolean(descendants);
    slot.setStop(null);
    let text, logError;
    try { text = fs.readFileSync(log, "utf8"); }
    catch (cause) { text = logError = `host verification log unavailable: ${cause.message}`; }
    if ((macOnly || releaseMac) && exitCode === 0 && !logError) {
      try { requireMacTests(text, file => git(repo, "show", `${head}:${file}`), releaseMac); }
      catch (cause) { logError = cause.message; text += "\n" + logError; }
    }
    return { command, args, host: true, head, ...(macOnly ? { hostArgs: MAC_TESTS } : {}), ...(releaseMac ? { tests: passedTests(text) } : {}), ...(ci ? { ci } : {}), exitCode: registered === true && !logError ? exitCode ?? 1 : 1,
      ...((logError ?? error) ? { error: logError ?? error } : {}),
      ...(registered !== true ? { error: `verification group registration failed: ${registered}` } : {}), ...(descendants ? { descendants } : {}),
      durationMs: Date.now() - startedAt, log, tail: (failureLines(text) || text).slice(-4000) };
  } finally {
    try { fs.closeSync(fd); } catch {}
    if (tempRoot) await reapHostTempProcesses(tempRoot, { startedAt }).catch(() => {});
    if (warmMount) {
      // Keep the warm APFS volume mounted; only wipe its temporary directory when safe.
      if (!keepWarmClaim) {
        try { cleanWarmTempDir(warmMount); } catch {}
      }
    } else if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
    warmSlot?.release(keepWarmClaim);
  }
}
export const VERIFICATION_SOURCES = ["host", "ci", "worker"];
export { verificationCommandMatches };

// MONO-884 (U10): single verification judge for every reader (collector, collection, fast path, gates, history,
// task-change, recovery). `verification` carries `command` and `args`; CI-pinned attempts also require `source`
// (`host`, `ci` with check/head/runId, or `worker` gated on a recorded CI fallback for that exact head).
export function judgeHeadVerification(receipt, {
  head,
  base = receipt?.base ?? null,
  pins = null,
  binding = receipt?.pins ?? null,
  expectedVerification = pins?.verification ?? null,
  requireFullHost = false,
  readFallback = readCiFallback,
} = {}) {
  if (!/^[a-f0-9]{40}$/.test(head ?? "")) return { ok: false, reason: "invalid head SHA for verification check" };
  const verification = receipt?.verification;
  if (!verification || typeof verification !== "object" || Array.isArray(verification)) {
    return { ok: false, reason: "missing verification record in receipt" };
  }
  const ciPin = pins?.ciVerification ?? null;
  const hostPinned = pins?.hostVerification === true;
  const releasePinned = pins?.release === true;
  const source = verification.source;

  if (expectedVerification) {
    if (!verificationCommandMatches(verification, expectedVerification)) {
      return { ok: false, reason: "receipt verification differs from dispatch request" };
    }
  } else if (ciPin || source !== undefined || verification.command !== undefined || verification.args !== undefined) {
    if (!validVerificationCommand(verification)) {
      return { ok: false, reason: "verification must contain command and string-array args" };
    }
  }

  const checkHostProof = () => {
    if (verification.host !== true) return { ok: false, reason: "host verification missing on this head: request a new collection" };
    if (verification.exitCode !== 0) return { ok: false, reason: hostFailure(verification) };
    // Bound to the SHA its clean checkout held; MONO-457 receipts without it need a new collection.
    if (verification.head !== head) return { ok: false, reason: "host verification is not bound to this head: request a new collection" };
    const { ci, hostArgs } = verification;
    if (ci || hostArgs) {
      if (requireFullHost || releasePinned) return { ok: false, reason: "release requires full host verification" };
      if (!(ci?.head === head && ci.base === base && ci.conclusion === "success" &&
          Number.isSafeInteger(ci.id) && ci.id > 0 && canonical(hostArgs) === canonical(MAC_TESTS))) {
        return { ok: false, reason: "invalid CI or macOS verification proof" };
      }
    }
    return { ok: true, ci: ci ?? null };
  };

  const reviewWorker = receipt?.review?.workerVerification;

  if (ciPin) {
    if (!VERIFICATION_SOURCES.includes(source)) {
      return { ok: false, reason: "CI-pinned receipt requires verification.source (host, ci, or worker)" };
    }
    if (requireFullHost && source !== "host") {
      return { ok: false, reason: "full host verification required" };
    }
    if (source === "ci") {
      if (verification.host === true || verification.hostArgs !== undefined) {
        return { ok: false, reason: "CI verification receipt cannot claim host verification" };
      }
      if (verification.exitCode !== undefined && verification.exitCode !== null && verification.exitCode !== 0) {
        return { ok: false, reason: `CI verification failed on this head (exit ${verification.exitCode})` };
      }
      const ci = verification.ci;
      if (!ci || typeof ci !== "object" || Array.isArray(ci) ||
          ci.check !== ciPin.check || ci.head !== head ||
          !Number.isSafeInteger(ci.runId) || ci.runId <= 0 ||
          (ci.conclusion !== undefined && ci.conclusion !== "success") ||
          (ci.base !== undefined && ci.base !== base)) {
        return { ok: false, reason: "invalid CI verification proof: expected matching check, head, and runId" };
      }
      if (reviewWorker !== undefined) {
        return { ok: false, reason: "worker verification is not allowed on a CI-verified receipt" };
      }
      return { ok: true, source: "ci", host: false, ci, worker: false };
    }
    if (source === "host") {
      if (!hostPinned) return { ok: false, reason: "host verification is not pinned for this attempt" };
      const checked = checkHostProof();
      if (!checked.ok) return checked;
      if (reviewWorker !== undefined) {
        return { ok: false, reason: "worker verification is not allowed on a host-verified receipt" };
      }
      return { ok: true, source: "host", host: true, ci: checked.ci, worker: false };
    }
    // source === "worker"
    if (hostPinned) return { ok: false, reason: "host verification missing on this head: request a new collection" };
    if (verification.host === true || verification.ci !== undefined) {
      return { ok: false, reason: "worker verification receipt cannot claim host or CI verification" };
    }
    if (verification.exitCode !== null && verification.exitCode !== undefined) {
      return { ok: false, reason: "worker verification receipt must not carry a host or sandbox exitCode" };
    }
    const fallback = binding ? readFallback(head, binding) : null;
    if (!fallback) {
      return { ok: false, reason: "worker verification requires a recorded CI fallback on this head" };
    }
    if (!(receipt.workerVerification?.head === head && receipt.workerVerification.exitCode === 0)) {
      return { ok: false, reason: "worker verification missing on this head: run the full verification and request with workerVerification {head, exitCode: 0}" };
    }
    if (reviewWorker && !(reviewWorker.head === head && reviewWorker.exitCode === 0)) {
      return { ok: false, reason: "worker verification is not on this head" };
    }
    return { ok: true, source: "worker", host: false, ci: null, worker: true, fallback };
  }

  // Non-CI-pinned attempt (or bare legacy call without pins): fail closed if `source` is present so
  // non-CI attempts or callers that forgot pins can never accept CI-sourced or unverified fallback receipts.
  if (source !== undefined) {
    return { ok: false, reason: pins ? "verification.source is only allowed in CI-pinned attempts" : "verification.source requires attempt pins with ciVerification" };
  }
  if (hostPinned) {
    const checked = checkHostProof();
    if (!checked.ok) return checked;
    if (reviewWorker && !(reviewWorker.head === head && reviewWorker.exitCode === 0)) {
      return { ok: false, reason: "worker verification is not on this head" };
    }
    return { ok: true, source: null, host: true, ci: checked.ci, worker: false };
  }
  if (verification.host === true) {
    const checked = checkHostProof();
    if (!checked.ok) return checked;
    if (reviewWorker && !(reviewWorker.head === head && reviewWorker.exitCode === 0)) {
      return { ok: false, reason: "worker verification is not on this head" };
    }
    return { ok: true, source: null, host: true, ci: checked.ci, worker: false };
  }
  if (requireFullHost) {
    return { ok: false, reason: "full host verification required" };
  }
  if (verification.exitCode === null) {
    if (!(receipt.workerVerification?.head === head && receipt.workerVerification.exitCode === 0)) {
      return { ok: false, reason: "worker verification missing on this head: run the full verification and request with workerVerification {head, exitCode: 0}" };
    }
    if (reviewWorker && !(reviewWorker.head === head && reviewWorker.exitCode === 0)) {
      return { ok: false, reason: "worker verification is not on this head" };
    }
    return { ok: true, source: null, host: false, ci: null, worker: true };
  }
  if (verification.exitCode !== 0) {
    return { ok: false, reason: "verification failed on the reviewed head; fix and run gate.mjs preflight again" };
  }
  if (!(verification.sandbox?.mode === "workspace-write" && verification.sandbox.probed === true)) {
    return { ok: false, reason: "verification sandbox proof missing" };
  }
  if (reviewWorker && !(reviewWorker.head === head && reviewWorker.exitCode === 0)) {
    return { ok: false, reason: "worker verification is not on this head" };
  }
  return { ok: true, source: null, host: false, ci: null, worker: false };
}

export function validatePreflight(receipt, head, base, options = {}) {
  requireThat(receipt?.producer === REVIEW_PRODUCER && receipt.review, "missing review receipt or old receipt format; request a new collection");
  requireThat(receipt.head === head && receipt.base === base, "missing or stale review receipt/head/base");
  const pins = options?.pins ?? null;
  const ciPinned = Boolean(pins?.ciVerification);
  // MONO-481: the worker cannot read the host ledger; the round's line carries the host's screen check of this head.
  const screen = receipt.screenCheck?.head === head ? `; screen check on the host passed on this head (report ${receipt.screenCheck.report})` : '';
  requireThat(ACCEPTED.includes(receipt.review.outcome), reviewRefusal(receipt.review, receipt.verification?.host === true, receipt.risk, ciPinned) + screen + sizeNote(receipt));
  requireThat(receipt.consistency?.passed === true && receipt.consistency.error === null, `collection consistency failed or missing: ${receipt.consistency?.error ?? "no record"}`);
  const verdict = judgeHeadVerification(receipt, {
    head,
    base,
    pins,
    binding: options?.binding ?? receipt.pins ?? null,
    expectedVerification: options?.expectedVerification ?? pins?.verification ?? null,
    requireFullHost: options?.requireFullHost === true,
    readFallback: options?.readFallback,
  });
  requireThat(verdict.ok, verdict.reason);
  const successors = receipt.review.successors ?? [], worker = receipt.review.workerVerification;
  const simplifications = receipt.review.simplifications ?? receipt.review.record?.simplifications ?? [];
  const simplifyNote = simplifications.length ? `; Можно проще: ${simplifications.map(item => `${item.file}:${item.line} ${item.title}`).join('; ')}` : '';
  const host = verdict.host;
  const fixes = receipt.review.ciVerified ? ', fixes after it confirmed by CI verification,' :
    receipt.review.hostVerified && verdict.ci ? ', fixes after it confirmed by validate and macOS tests,' :
    receipt.review.hostVerified ? ', fixes after it confirmed by the full verification on the host,' : worker ? ', fixes after it confirmed by the worker\'s full verification,' : '';
  const limit = receipt.review.limit ?? ROUND_LIMIT;
  const proofLabel = verdict.source === "ci" ? `CI (${verdict.ci.check} #${verdict.ci.runId}) ` :
    verdict.ci ? 'CI and macOS ' : host ? 'host ' : '';
  return `review ${receipt.review.outcome} (${roundText(receipt.review.round, receipt.review.startedAt ? limit : receipt.review.attemptLimit ?? limit, strictPath(receipt.risk, limit))})${fixes} and ${proofLabel}verification verified on head` +
    (successors.length ? `; successor candidates: ${successors.map(item => item.line).join('; ')}` : '') + simplifyNote + screen + sizeNote(receipt) + (receipt.review.warning ? `; ${receipt.review.warning}` : '') + roundElapsed(receipt.review);
}
// Unified post-work size rule (P-MONO-425 U4, U6): counts lines with tests (excluding lockfiles,
// snapshots, generated and binary files), reports forecast/actual/test share on every review line,
// and warns separately on lines > 600, files > 50, and taskChanges > 2 without blocking.
export { SIZE_THRESHOLDS };
function changeSize(repo, base, head, taskChangeCount, forecast = null) {
  return measureChangeSize(repo, base, head, { taskChanges: taskChangeCount, forecast });
}
function sizeNote(receipt) {
  if (!receipt?.size || !Number.isFinite(receipt.size.lines)) return '';
  const summary = formatSizeLine(receipt.size);
  const reasons = formatSizeWarningReasons(receipt.size);
  return `; ${summary}${reasons ? `; предупреждение по размеру: ${reasons}` : ''}`;
}
// MONO-505: the issue's review rounds and QA passes from host-owned facts only (the review receipts bound to each attempt's
// pins, the QA reports under qa/<KEY>/), oldest first. A pass is stalled when its review did not converge or its QA did not
// pass; its blockers are the open findings (finding key, P0/P1 critical) or blocking QA bugs (by item, always critical).
export function issuePasses(root, issue, used) {
  const passes = [];
  const pinsByEvidenceRoot = new Map();
  for (let attempt = 1; attempt <= used; attempt++) {
    const pinsFile = path.join(root, "dispatch", `${issue}-a${attempt}`, "pins.json");
    let evidenceRoot; try { evidenceRoot = readJson(pinsFile).evidenceRoot; } catch { continue; }
    if (typeof evidenceRoot !== "string" || !path.isAbsolute(evidenceRoot)) continue;
    let list = pinsByEvidenceRoot.get(evidenceRoot);
    if (!list) { list = []; pinsByEvidenceRoot.set(evidenceRoot, list); }
    list.push(pinsFile);
  }
  for (const [evidenceRoot, pinsFiles] of pinsByEvidenceRoot) {
    for (const { receipt } of receiptHistoryEntries(evidenceRoot, { sinceNs: pinsHistoryFloorNs(pinsFiles) })) {
      if (!pinsFiles.some(pinsFile => sameAttempt(receipt.pins?.file, pinsFile))) continue;
      const review = receipt.review;
      // A reused round repeats a pass; refused and not-reviewed collections are none.
      if (receipt.producer !== REVIEW_PRODUCER || review?.reusedFrom || !['not-converged', ...ACCEPTED].includes(review?.outcome)) continue;
      const stalled = !ACCEPTED.includes(review.outcome);
      const reasons = receipt.size ? sizeReasons(receipt.size) : [];
      passes.push({ kind: "review", at: String(receipt.recordedAt), stalled, oversized: reasons.length > 0,
        size: receipt.size ?? null, sizeReasons: reasons,
        blockers: stalled ? openDefects(review.record).map(item => ({ id: item.key, critical: item.members.some(finding => ["P0", "P1"].includes(finding.weight)) })) : [] });
    }
  }
  const qa = path.join(root, "qa", issue);
  for (const head of fs.existsSync(qa) ? fs.readdirSync(qa) : []) {
    const file = path.join(qa, head, "task-report.json");
    let report; try { report = reportCertificate(readJson(file)); } catch { continue; }
    passes.push({ kind: "qa", at: fs.statSync(file).mtime.toISOString(), stalled: report?.verdict !== "passed",
      blockers: (Array.isArray(report?.bugs) ? report.bugs : []).filter(bug => bug?.class === "blocking").map(bug => ({ id: `qa:${bug.item ?? bug.id}`, critical: true })) });
  }
  return passes.sort((a, b) => a.at.localeCompare(b.at));
}
// Why the work makes no progress, or null: open blockers (of the latest review plus the latest QA) did not decrease over two
// consecutive passes while some stayed open, a blocker still open came back twice (open in three passes), or the last reviewed
// change triggered size warning thresholds (lines > 600, files > 50, taskChanges > 2, or legacy oversized flag).
export function progressStop(passes) {
  const latest = {}, totals = [], seen = new Map();
  for (const pass of passes) {
    latest[pass.kind] = pass.blockers;
    // Once per pass: several blockers of one item (distinct QA bugs on the same acceptance item) are not a return.
    for (const id of new Set(pass.blockers.map(item => item.id))) seen.set(id, (seen.get(id) ?? 0) + 1);
    totals.push((latest.review?.length ?? 0) + (latest.qa?.length ?? 0));
  }
  const lastReview = passes.findLast(pass => pass.kind === "review");
  const lastReasons = lastReview?.size ? sizeReasons(lastReview.size) : lastReview?.oversized ? ["oversized"] : [];
  const [a, b, c] = totals.slice(-3), open = [...(latest.review ?? []), ...(latest.qa ?? [])];
  if (totals.length >= 3 && a > 0 && c >= b && b >= a) return `open blockers did not decrease over the last two passes (${a}, ${b}, ${c})`;
  const back = open.find(item => seen.get(item.id) >= 3);
  if (back) return `blocker ${back.id} came back twice`;
  if (lastReasons.length) {
    return lastReview?.size ? `предупреждение по размеру: ${formatSizeWarningReasons(lastReview.size)}` : "the change is oversized";
  }
  return null;
}

// MONO-483: the refusal names the cause and the next step. The environment (a role timeout, a sleeping host, the network,
// a login still failing after its refresh, MONO-504: an overloaded model or a rate limit) is restored and retried without a task change; MONO-502: so is the work's own
// cause once fixed (a code fix is a new head; anything else is a review retry): a retry is never a task change.
// MONO-488: the work's cause is named; login is mentioned only when a role failed on its login.
const workBlocked = prior => prior.notReviewed >= 2 && prior.notReviewedCause !== 'environment';
const notReviewedTwice = (cause, causes = [], work = []) => cause === 'environment'
  ? `not-reviewed twice in a row on this head (environment${causes.length ? `: ${causes.join(', ')}` : ''}); restore the environment (host awake, load down, network, CLI login; an overloaded model or a rate limit: wait 1, 5, 15 minutes) and resume the worker with reviewRetry, without a task change`
  : `not-reviewed twice in a row on this head (review${work.length ? `: ${work.join(', ')}` : ''}); ${work.includes(LOGIN_CAUSE) ? 'check the login of the failed review role, then ' : ''}fix it (a code fix is a new head) or resume the worker with reviewRetry, without a task change`;
export const blockedTwice = prior => `blocked: ${notReviewedTwice(prior.notReviewedCause, prior.notReviewedCauses, prior.notReviewedWork)}` +
  (prior.notReviewedCause !== 'environment' && prior.notReviewedReason ? `: ${clip(prior.notReviewedReason, 300)}` : '');
// MONO-488: only the exact messages behind each cause are mapped; any other reason gets no label (the line keeps the raw reason).
const LOGIN_CAUSE = 'CLI login';
const WORK_CAUSES = [
  [/^(?:(?:Codex|Claude) did not complete|Claude (?:result|structured output) missing|unreadable (?:transport|role) JSON|role JSON (?:over size limit|object required)|response fields differ from schema|(?:review|checker) incomplete|finding needs code evidence|finding without checker response|unknown or repeated checker id|contradictory merge verdicts|danger needs a concrete basis|checker provenance missing|closure requires a rejected current defect|invalid (?:reviewer|checker|finding|danger)\b)/, 'malformed or incomplete reviewer answer'],
  [/^incomplete changed-file coverage/, 'incomplete coverage of the changed files'],
  [/^no readable text for /, 'unreadable or binary files'],
  [/^role process (?:could not start|input failed)/, 'a review CLI could not start'],
  [/^review interrupted/, 'review interrupted'],
  [/^(?:native subscription login not confirmed|Claude subscription login not confirmed|Codex requires ChatGPT subscription login)/, LOGIN_CAUSE],
];
const reasonCause = reason => WORK_CAUSES.find(([pattern]) => pattern.test(String(reason ?? '')))?.[1] ?? null;
const failureCause = failure => failure.cause === 'login' ? LOGIN_CAUSE : failure.cause && failure.cause !== 'other' ? failure.cause : reasonCause(failure.reason);
// The causes of one not-reviewed round, from this head's and round's failure records only (the stage record keeps older ones):
// the failed role's attempts when a role failed, otherwise the round's own stop, and unreadable files.
export function roundWork(record, head, number) {
  const mine = (record.failures ?? []).filter(failure => failure?.head === head && failure.round === number);
  // The terminal call's attempts are recorded back to back, attempt 1 first: walk back from its last attempt to its
  // attempt 1, never into an earlier call's failures (a pass whose retry recovered).
  const stop = mine.findLast(failure => !failure.role), at = stop ? mine.findLastIndex(failure => failure.role && failure.reason === stop.reason) : -1;
  let first = at;
  while (first > 0 && mine[first].attempt > 1 && mine[first - 1].role === mine[at].role && mine[first - 1].attempt === mine[first].attempt - 1) first--;
  const sources = at >= 0 ? mine.slice(first, at + 1) : stop ? [stop] : [];
  const work = sources.map(failureCause);
  if (record.unreviewedFiles?.length) work.push('unreadable or binary files');
  return [...new Set(work.filter(Boolean))];
}
// Older receipts carry no causes: their reason is read with the same narrow map.
const receiptWork = review => review.workCauses ?? [reasonCause(review.reason)].filter(Boolean);
// Other issues' and older receipts share this folder: only this attempt's pins files are read further;
// unreadable or irregular files are skipped, never counted. No worker grant reaches evidenceRoot.
// MONO-502: spent review receipts of earlier attempts of the same issue (dispatch/KEY-aM, M < N) on the same branch
// and worktree, with the same risk and critical: a risk change is a new attempt that reads the whole change again.
// The history folder is outside every worker grant; a receipt whose host verification did not finish is skipped,
// and a host run that plants or edits one fails consistency (review-rounds.mjs evidenceSnapshot).
const attemptKey = pinsFile => /^([A-Z][A-Z0-9]*-[1-9][0-9]*)-a([1-9][0-9]*)$/.exec(path.basename(path.dirname(pinsFile ?? '')));
export function sourceReceipts(evidenceRoot, pinsFile, current, scannedEntries = null) {
  const own = attemptKey(pinsFile);
  if (!own || Number(own[2]) <= 1) return [];
  const earlierPins = earlierAttemptPinsFiles(pinsFile);
  if (!earlierPins.length) return [];
  const dispatchDir = path.dirname(path.dirname(currentName(pinsFile)));
  const pinsOf = new Map();
  const voidedOf = new Map();
  const voidedFor = file => {
    const dir = path.dirname(currentName(file));
    if (!voidedOf.has(dir)) voidedOf.set(dir, readVoidedRounds(dir));
    return voidedOf.get(dir);
  };
  const sameBranch = file => {
    const actual = currentName(file);
    if (!pinsOf.has(actual)) {
      try {
        regularEvidence(actual);
        const read = readJson(actual);
        pinsOf.set(actual, samePath(read.worktree, current.worktree) && read.branch === current.branch);
      } catch (error) {
        if (["EACCES", "EPERM"].includes(error.code)) throw error;
        pinsOf.set(actual, false);
      }
    }
    return pinsOf.get(actual);
  };
  const entries = scannedEntries ?? receiptHistoryEntries(evidenceRoot, { sinceNs: pinsHistoryFloorNs(earlierPins), rejectHardLinks: false });
  return entries.flatMap(({ receipt }) => {
    const file = receipt?.pins?.file, key = attemptKey(file);
    const earlier = key && path.dirname(path.dirname(currentName(file))) === dispatchDir && key[1] === own[1] && Number(key[2]) < Number(own[2]);
    return earlier && receipt.producer === REVIEW_PRODUCER && receipt.review?.spent === true && receipt.risk === current.risk &&
      (receipt.critical ?? null) === (current.critical ?? null) && !receiptHasOpenHostRun(evidenceRoot, receipt) &&
      !isVoidedRound(receipt, voidedFor(file)) &&
      sameBranch(file) ? [receipt] : [];
  }).sort((a, b) => String(a.recordedAt).localeCompare(String(b.recordedAt)));
}
function receiptHistory(evidenceRoot, pinsFile) {
  const voided = readVoidedRounds(path.dirname(currentName(pinsFile)));
  return receiptHistoryEntries(evidenceRoot, { sinceNs: pinsHistoryFloorNs(pinsFile) }).flatMap(({ receipt }) =>
    sameAttempt(receipt.pins?.file, pinsFile) && !isVoidedRound(receipt, voided) ? [receipt] : []);
}

export function releasePass(evidenceRoot, binding, head, base, pins = null) {
  return receiptHistory(evidenceRoot, binding.file).find(receipt =>
    receipt.producer === REVIEW_PRODUCER && receipt.head === head && receipt.base === base &&
    sameRecord(receipt.pins, binding) && receipt.consistency?.passed === true && receipt.consistency.error === null &&
    !receiptHasOpenHostRun(evidenceRoot, receipt) &&
    judgeHeadVerification(receipt, { head, base, pins, binding, requireFullHost: true }).ok);
}

export function lateFixReceipt(pins, entries, head, options = {}) {
  const opts = typeof options === "number" ? { asOf: options } : (options ?? {});
  const { historical = false, asOf = null } = opts;
  let resolvedPins = pins;
  if (entries?.file && entries?.digest && fs.existsSync(entries.file)) {
    try { resolvedPins = effectivePins({ pins: entries }); }
    catch { return null; }
  }
  if (!path.isAbsolute(resolvedPins?.evidenceRoot ?? "")) return null;
  const grants = [...(resolvedPins.workerWritableRoots ?? []), ...workerGrants(resolvedPins.root)];
  const transport = resolvedPins.modelRoutes?.workerTransport ?? resolvedPins.workerTransport ?? resolvedPins.transport;
  const evidenceRoot = evidenceStorage(resolvedPins.evidenceRoot, grants, transport);
  const receipts = receiptHistory(evidenceRoot, entries.file).filter(candidate =>
    candidate.producer === REVIEW_PRODUCER && sameRecord(candidate.pins, entries) &&
    (asOf === null ? candidate.head === head : Date.parse(candidate.recordedAt) <= asOf))
    .sort((a, b) => String(a.recordedAt).localeCompare(String(b.recordedAt)));
  // With asOf, only the latest collection at or before that timestamp counts, and only if its head is `head`.
  // Without asOf, admission of the current head always uses only its latest collection unless historical is true.
  const candidates = asOf !== null
    ? receipts.slice(-1).filter(receipt => receipt.head === head)
    : (historical ? receipts : receipts.slice(-1));
  return candidates.findLast(receipt => {
    if (fs.existsSync(hostRunMarker(evidenceRoot, receipt.collectionId))) return false;
    try {
      validatePreflight(receipt, head, receipt.base, { pins: resolvedPins, binding: entries });
      return true;
    } catch { return false; }
  }) ?? null;
}

function preflightEvidenceRoot(request) {
  outsideUserTemp(request.root, "orchestrator root");
  const grants = [...(request.workerWritableRoots ?? []), ...workerGrants(request.root)];
  const transport = request.modelRoutes?.workerTransport;
  const evidenceRoot = evidenceStorage(request.evidenceRoot, [request.worktree, request.root, ...grants], transport);
  for (const child of ['dispatch', 'consumed']) protectedLocation(path.join(request.root, child), child, grants);
  validateVerificationGrants(grants);
  if (request.collect === true) fs.mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });
  requireThat(fs.realpathSync(evidenceRoot) === evidenceRoot, "evidence root changed during resolution");
  return evidenceRoot;
}
function regularEvidence(file) {
  const stat = fs.lstatSync(file);
  requireThat(stat.isFile() && stat.nlink === 1, "evidence file must be a regular file in evidenceRoot");
}
export async function preflightGate(request, io = {}) {
  if (request.collect !== true) {
    const proof = await verifyPreflight(request, null, true);
    return proof.publishRequest ? proof : proof.reason;
  }
  requireThat(/^[a-f0-9]{40}$/.test(request.head), "dispatch head required");
  const root = preflightEvidenceRoot(request);
  return withLock(path.join(root, `${request.head}.collect.lock`), async () => (await verifyPreflight(request, null, false, io)).reason);
}
function reviewBaseTip(repo, baseRef, liveTip) {
  const ref = git(repo, "rev-parse", "--symbolic-full-name", baseRef);
  if (ref.startsWith("refs/remotes/")) {
    const remote = git(repo, "remote").split("\n").sort((a, b) => b.length - a.length)
      .find(name => name && ref.startsWith(`refs/remotes/${name}/`));
    requireThat(remote, "review base remote unavailable");
    const branch = ref.slice(`refs/remotes/${remote}/`.length);
    git(repo, "fetch", "--no-tags", "--no-recurse-submodules", remote, `+refs/heads/${branch}:${ref}`);
    if (liveTip) {
      try { git(repo, "rev-parse", "--verify", `${liveTip}^{commit}`); }
      catch {
        git(repo, "fetch", "--no-tags", "--no-recurse-submodules", remote, liveTip);
      }
    }
  }
  return git(repo, "rev-parse", "--verify", `${liveTip ?? baseRef}^{commit}`);
}
// Shared review inputs for Preflight; HEAD remains usable on a dirty tree.
export function reviewContext(request, pins, liveTip = null) {
  const repo = fs.realpathSync(request.worktree), head = git(repo, "rev-parse", "HEAD");
  const base = git(repo, "merge-base", head, reviewBaseTip(repo, request.baseRef, liveTip));
  return { head, base, ...attemptContext(request, pins, head, base) };
}
function attemptContract(request, pins) {
  let contract = null, contractDigest = null;
  if (!pins || !request.pins) return { contract, contractDigest, taskChangeRecords: [] };
  const pinnedIssue = /^([A-Z][A-Z0-9]*-[1-9][0-9]*)-a[1-9][0-9]*$/.exec(path.basename(path.dirname(request.pins.file)))?.[1];
  const file = path.join(pins.fullSnapshot?.directory ?? path.join(path.dirname(request.pins.file), "snapshot"), `issue-${pinnedIssue}.md`);
  if (!pinnedIssue || !fs.lstatSync(file, { throwIfNoEntry: false })) return { contract, contractDigest, taskChangeRecords: [] };
  contract = fs.readFileSync(protectedInput(file, "review snapshot", [
    ...(request.workerWritableRoots ?? []), ...workerGrants(request.root),
  ]), "utf8");
  // Delivered task changes («Изменение задачи» comment plus resume) narrow or correct the task:
  // the reviewer reads them with the Issue. Resume records them append-only beside the launch pins.
  const taskChangeRecords = taskChanges(path.dirname(request.pins.file));
  for (const change of taskChangeRecords)
    contract += `\n\n## Изменение задачи ${change.number} (${change.url})\n${change.text}`;
  contractDigest = digest(contract);
  return { contract, contractDigest, taskChangeRecords };
}
// The attempt's contract (with its task changes) and round history (with review retries): every
// decision taken from a control file beside the pins. A collection with a host run reads it again once its run opened.
function attemptContext(request, pins, head, base) {
  const { contract, contractDigest, taskChangeRecords } = attemptContract(request, pins);
  if (contract === null) return { contract, contractDigest, history: null, receipts: [] };
  // Review retries live beside the launch pins too, outside every worker grant; they never enter the contract.
  const earlierPins = earlierAttemptPinsFiles(request.pins.file);
  const scanned = receiptHistoryEntries(request.evidenceRoot, { sinceNs: pinsHistoryFloorNs([request.pins.file, ...earlierPins]) });
  const ownVoided = readVoidedRounds(path.dirname(currentName(request.pins.file)));
  const receipts = scanned.flatMap(({ receipt }) =>
    sameAttempt(receipt.pins?.file, request.pins.file) && !isVoidedRound(receipt, ownVoided) ? [receipt] : []);
  const now = new Date().toISOString();
  const repo = fs.realpathSync(request.worktree);
  const ancestor = (a, b) => { try { return a === b || git(repo, "merge-base", a, b) === a; } catch { return false; } };
  const sources = earlierPins.length
    ? sourceReceipts(request.evidenceRoot, request.pins.file, { worktree: pins.worktree, branch: pins.branch, risk: request.risk, critical: request.critical }, scanned)
    : [];
  const history = reviewHistory(receipts, { pins: request.pins, head, base, contractDigest, retries: reviewRetries(path.dirname(request.pins.file)), now, sources, ancestor, voided: ownVoided });
  return { contract, contractDigest, history, taskChangeRecords, receipts };
}
export async function verifyPreflight(request, live = null, allowPending = false, io = {}) {
  requireThat(!Object.hasOwn(request, 'greptileDecision'), 'worker Greptile decision requires collector decide');
  const pins = checkCollectionRequest(request, { checkHistory: false });
  if (request.collect !== true) return verifyPreflightBound(request, pins, live, allowPending, io);
  const ciParallel = Boolean(pins?.ciVerification) && !(pins.hostVerification === true && Boolean(readCiFallback(request.head, request.pins)));
  const running = beginCollection(request.pins, request.collectionId, pins.hostVerification === true && !ciParallel, { gate: true });
  try {
    if (running && ownsHostRun(request.evidenceRoot, request.collectionId, request.pins.file))
      throw new RoundWaiting("the collector must recover this collection's interrupted host verification before a gate can resume it");
    assertCollectionNotExecuted(request);
    return await verifyPreflightBound(request, pins, live, allowPending, io);
  } finally { running?.end(false); }
}

async function recheckRedCiAfterHost(pins, repo, head, io = {}) {
  if (!pins?.ciVerification) return null;
  let slug = typeof pins.shipRepo === "string" && pins.shipRepo.trim() ? pins.shipRepo.trim() : null;
  if (!slug) {
    try { slug = githubRepo(git(repo, "remote", "get-url", "origin")); } catch { slug = null; }
  }
  if (!slug) return null;
  try {
    const rawRuns = io.readCiChecks ? await io.readCiChecks(slug, head) : await readCommitCheckRunsAsync(slug, head);
    const headRuns = (Array.isArray(rawRuns) ? rawRuns : []).filter(run => run && run.head_sha === head);
    const evaluated = evaluateNamedCheckRuns(headRuns, pins.ciVerification.check);
    if (evaluated.state === "completed" && !["success", "skipped", "neutral"].includes(evaluated.conclusion)) {
      return {
        conclusion: evaluated.conclusion,
        runId: evaluated.selected.id,
        reason: `CI check ${pins.ciVerification.check} on ${head} concluded ${evaluated.conclusion} during host verification; red CI overrides local host pass, fix or manually rerun CI and request again`,
      };
    }
  } catch { /* CI API may be unavailable (the very reason host fallback ran); keep host result */ }
  return null;
}

// Re-read the latest check runs (or Mono workflow runs for reviewCI) for the exact head SHA after
// review completes and before accepting the receipt, using the latest conclusion per check name.
async function recheckLatestCiAfterReview({ pins, repo, head, baseRef, verification, binding, io = {} }) {
  if (pins?.ciVerification) {
    const checkName = pins.ciVerification.check;
    let slug = typeof pins.shipRepo === "string" && pins.shipRepo.trim() ? pins.shipRepo.trim() : null;
    if (!slug) {
      try { slug = githubRepo(git(repo, "remote", "get-url", "origin")); } catch { slug = null; }
    }
    if (!slug) return null;
    let rawRuns;
    try {
      rawRuns = io.readCiChecks ? await io.readCiChecks(slug, head) : await readCommitCheckRunsAsync(slug, head);
    } catch {
      // Transient GitHub API error after CI/host/worker already passed: do not falsely fail on an API blip.
      return null;
    }
    const headRuns = (Array.isArray(rawRuns) ? rawRuns : []).filter(run => run && run.head_sha === head);
    const evaluated = evaluateNamedCheckRuns(headRuns, checkName);
    if (verification.source === "ci") {
      if (evaluated.state === "pending") {
        if (binding) clearCiVerified(head, binding);
        return {
          refuse: true,
          reason: `CI check ${checkName} on ${head} has a newer run in progress after review completed; request again when CI completes`,
        };
      }
      if (evaluated.state === "completed") {
        if (evaluated.conclusion !== "success") {
          if (binding) clearCiVerified(head, binding);
          return {
            refuse: true,
            conclusion: evaluated.conclusion,
            runId: evaluated.selected.id,
            reason: `CI check ${checkName} on ${head} concluded ${evaluated.conclusion} (run #${evaluated.selected.id}) while review ran; fix or manually rerun CI and request again`,
          };
        }
        if (evaluated.selected.id !== verification.ci?.runId) {
          let expectedTree = null;
          try { expectedTree = (await resolveCommitInfoAsync(slug, repo, head, { readCommit: io.readCommit, readCommitTree: io.readCommitTree }))?.tree ?? null; }
          catch { expectedTree = null; }
          if (!expectedTree) {
            return null;
          }
          const treeCheck = io.verifyCheckTree
            ? await io.verifyCheckTree({ repoSlug: slug, repo, head, expectedTree, baseRef, checkName, selected: evaluated.selected })
            : await verifyCheckRunTree({
              pins, repoSlug: slug, repo, head, expectedTree, baseRef, checkName, selected: evaluated.selected,
              readWorkflowRun: io.readWorkflowRun, readJobLogs: io.readJobLogs, readCommit: io.readCommit,
              readCommitTree: io.readCommitTree, isBaseAncestor: io.isBaseAncestor, readDiffFiles: io.readDiffFiles,
            });
          if (!treeCheck?.ok) {
            if (treeCheck?.transient) {
              return null;
            }
            if (binding) clearCiVerified(head, binding);
            return {
              refuse: true,
              conclusion: "tree-mismatch",
              runId: evaluated.selected.id,
              reason: treeCheck?.reason ?? `CI check ${checkName} #${evaluated.selected.id} on ${head} does not match tree ${expectedTree.slice(0, 12)}`,
            };
          }
          const verifiedScope = typeof treeCheck.scope === "string" && treeCheck.scope ? treeCheck.scope : undefined;
          if (binding) {
            writeCiVerified(
              head,
              { check: checkName, runId: evaluated.selected.id, ...(verifiedScope ? { scope: verifiedScope } : {}) },
              binding,
            );
          }
          return { refuse: false, updatedRunId: evaluated.selected.id };
        }
      }
      return null;
    }
    // Host or worker fallback under a ciVerification pin: any terminal red rerun overrides the local pass.
    if (evaluated.state === "completed" && !["success", "skipped", "neutral"].includes(evaluated.conclusion)) {
      if (binding) clearCiVerified(head, binding);
      const sourceLabel = verification.source === "worker" ? "worker" : "host";
      return {
        refuse: true,
        conclusion: evaluated.conclusion,
        runId: evaluated.selected.id,
        reason: `CI check ${checkName} on ${head} concluded ${evaluated.conclusion} during ${sourceLabel} verification; red CI overrides local ${sourceLabel} pass, fix or manually rerun CI and request again`,
      };
    }
    return null;
  }

  // Non-ciVerification Mono parallel reviewCI mode: confirm the latest validate.yml run for this head is still green.
  if (verification?.ci?.id && standardMono(pins)) {
    let runs;
    try {
      runs = (await ghJsonAsync(undefined, "api", `repos/${MONO_REPO}/actions/workflows/validate.yml/runs?event=pull_request&head_sha=${head}`))?.workflow_runs;
    } catch {
      return null;
    }
    if (!Array.isArray(runs)) return null;
    const matching = runs.filter(r => Number.isSafeInteger(r.id) && r.id > 0 && r.head_sha === head && r.event === "pull_request" && r.path === VALIDATION_FILES[0] &&
      r.head_repository?.full_name === MONO_REPO && r.head_branch === pins.branch &&
      r.pull_requests?.some(pr => pr.head?.sha === head && pr.base?.ref === "main"));
    matching.sort((a, b) =>
      (Date.parse(b.created_at ?? b.updated_at ?? "") || 0) - (Date.parse(a.created_at ?? a.updated_at ?? "") || 0) || b.id - a.id);
    const latest = matching[0];
    if (!latest) return null;
    if (latest.status !== "completed") {
      return {
        refuse: true,
        reason: `validate run ${latest.id} on ${head} is in progress after review completed; request again when CI completes`,
      };
    }
    if (latest.conclusion !== "success") {
      return {
        refuse: true,
        conclusion: latest.conclusion,
        runId: latest.id,
        reason: `validate run ${latest.id} on ${head}: ${latest.conclusion} while review ran; fix or rerun CI and request again`,
      };
    }
    if (latest.id !== verification.ci.id) return { refuse: false, updatedWorkflowId: latest.id };
  }
  return null;
}

async function verifyPreflightBound(request, pins, live, allowPending, io = {}) {
  if (live) {
    requireThat(request.head === live.head, "preflight request does not match live PR head");
    requireThat(/^[a-f0-9]{40}$/.test(live.baseRefOid ?? ""), "live PR base unavailable");
  }
  requireThat(typeof request.collect === "boolean", "explicit collect mode required (worker: false; orchestrator: true)");
  requireThat(typeof request.product === "string" && request.product.trim(), "dispatch product required");
  requireThat(new RegExp(`^preflight-collect:${request.head}:[1-9][0-9]*$`).test(request.collectionId ?? ""), "collectionId must be preflight-collect:<head>:<n>");
  requireThat(path.isAbsolute(request.skillsRoot ?? ""), "absolute installed skillsRoot required");
  requireThat(Array.isArray(request.workerWritableRoots), "dispatch workerWritableRoots required");
  if (request.packRoot) packLayout(request.packRoot);
  requireThat(request.verification && Object.keys(request.verification).sort().join(",") === "args,command" &&
    typeof request.verification.command === "string" && request.verification.command.trim() &&
    Array.isArray(request.verification.args) && request.verification.args.every(arg => typeof arg === "string"),
    "verification must contain only command and string-array args");
  requireThat(request.critical === null || (typeof request.critical === "string" && request.critical.trim()), "dispatch critical must be null or an escalation reason");
  requireThat(/^[a-f0-9]{40}$/.test(request.head), "dispatch head required");
  // Remarks on the draft PR (bot, CI, owner) the worker fixed: open findings of this round, recorded in the receipt.
  if (request.prRemarks !== undefined) prRemarkFindings(request.prRemarks);
  // Strictness comes from the pinned risk.
  const workerCheck = request.workerVerification, strict = request.risk === 'risky';
  const limit = roundLimit(request.risk);
  requireThat(workerCheck === undefined || (Object.keys(workerCheck ?? {}).sort().join(",") === "exitCode,head" && /^[a-f0-9]{40}$/.test(workerCheck.head) &&
    Number.isInteger(workerCheck.exitCode)), "workerVerification must be {head, exitCode} of the worker's full verification run");
  const workerVerified = workerCheck?.head === request.head && workerCheck.exitCode === 0;
  // A blocking finding always gets a checked fix. Otherwise the fast path needs
  // one round per contract and full verification after fixes, as before.
  const hasUrgentBot = Boolean(pins && needsGreptileDecision(pins) && request.prRemarks?.some(item => item.source === 'bot' && item.urgent));
  const hostVerify = pins?.hostVerification === true;
  const ciPinned = Boolean(pins?.ciVerification);
  const closedRefusal = prior => prior?.spent >= RECHECK_ROUND
    ? `review round limit reached (${ROUND_LIMIT} strict rounds + 1 recheck); no further review rounds allowed`
    : `review round spent (1 of 1 on this task attempt); ${ciPinned ? CI_FAST_FIX : hostVerify ? HOST_FAST_FIX : FAST_FIX}`;
  const evidenceRoot = preflightEvidenceRoot(request);
  validateEvidenceGrants(request.packRoot ?? request.skillsRoot, request.workerWritableRoots, 'packRoot');
  validateEvidenceGrants(request.skillsRoot, request.workerWritableRoots, 'installed skillsRoot');
  const repo = fs.realpathSync(request.worktree);
  requireCleanTree(repo);
  let { head, base, contract, contractDigest, history, taskChangeRecords, receipts: attemptReceipts = [] } = reviewContext(request, pins, live?.baseRefOid);
  // An orchestrator can confirm the fixes in one request after the final recheck.
  // Neither the worker JSON nor a manual review report supplies that decision.
  const lastSpent = receipts => receipts.filter(r => r.producer === REVIEW_PRODUCER && r.review?.spent === true)
    .sort((a, b) => String(a.recordedAt).localeCompare(String(b.recordedAt))).at(-1);
  let fixOf = null, fixScope = null;
  if (io.confirmFix || io.fixScope) {
    const source = lastSpent(attemptReceipts);
    requireThat(history?.spent === RECHECK_ROUND && source?.review.round === RECHECK_ROUND &&
      source.review.record?.round?.scope === 'recheck-only' && sameRecord(source.pins, request.pins),
      'confirmed fix needs this attempt’s final recheck');
    validatePreflight(source, source.head, source.base, { pins, binding: request.pins, expectedVerification: request.verification });
    requireThat(source.head !== head && git(repo, 'merge-base', source.head, head) === source.head &&
      git(repo, 'merge-base', source.base, base) === source.base, 'confirmed fix must follow the accepted recheck');
    fixOf = source.runId;
    fixScope = digest({ request: { ...request, collect: false }, base, contractDigest, fixOf });
    requireThat(request.collect ? io.fixScope === fixScope : io.confirmFix, 'stale fix confirmation');
  }
  const postCleanOf = (prior, receipts = attemptReceipts) => postCleanReason({
    receipts, base, contractDigest, prRemarks: request.prRemarks, record: prior?.record, pins, binding: request.pins,
  });
  const hasVerifiedBotRemark = record => Boolean(record?.findings?.some(finding =>
    finding.class === 'pr-remark' && finding.source === 'bot' && finding.status === 'closed' &&
    ['P0', 'P1'].includes(finding.gateWeight ?? finding.weight ?? 'P1')));
  const roundOpen = (prior, receipts = attemptReceipts) => {
    if (prior.spent >= RECHECK_ROUND) return false;
    const postClean = postCleanOf(prior, receipts);
    if (postClean.reason !== null) return postClean.reason !== 'frozen';
    return strict || hasUrgentBot || prior.onContract < 1;
  };
  if (pins && head !== request.head) throw new Error(`collection request mismatch: head; expected ${canonical(head)}`);
  if (pins && !new RegExp(`^preflight-collect:${head}:[1-9][0-9]*$`).test(request.collectionId ?? ""))
    throw new Error(`collection request mismatch: collectionId; expected ${canonical(`preflight-collect:${head}:<n>`)}`);
  requireThat(head === request.head, "head differs from collection/verification request");
  // The worker supplies item.head. A substituted ancestor must not turn a
  // new remark on an already accepted tree into a verified code fix.
  const patchId = (from, to) => {
    const env = safeGitEnv(); rejectSubmodules(repo, env); rejectExecutableFilters(repo, env);
    const diff = execFileSync("git", [...safeGitArgs, "diff", "-U0", "--binary", "--no-ext-diff", "--no-textconv", from, to],
      { cwd: repo, env, maxBuffer: 64 * 1024 * 1024 });
    if (!diff.length) return null;
    return execFileSync("git", [...safeGitArgs, "patch-id", "--stable"],
      { cwd: repo, env, input: diff, encoding: "utf8" }).trim().split(/\s+/)[0] || null;
  };
  const requireRemarkTreeChange = () => {
    const cleanReceipts = request.pins
      ? receiptHistory(evidenceRoot, request.pins.file).filter(r => r.producer === REVIEW_PRODUCER && ACCEPTED.includes(r.review?.outcome))
      : [];
    if (request.prRemarks?.length && request.pins) {
      const tree = git(repo, "rev-parse", head + "^{tree}");
      const clean = cleanReceipts.find(r => r.head === head || git(repo, "rev-parse", r.head + "^{tree}") === tree);
      if (clean) requireThat(request.prRemarks.every(item => clean.prRemarks?.some(old => canonical(old) === canonical(item))),
        "new PR remarks on an accepted head require a code change or a second-model check");
    }
    for (const item of request.prRemarks ?? []) {
      if (!cleanReceipts.length && item.source === 'ci') continue;
      let changed = false;
      if (item.head !== head) {
        try {
          const itemTree = git(repo, "rev-parse", item.head + "^{tree}");
          const headTree = git(repo, "rev-parse", head + "^{tree}");
          if (itemTree !== headTree) {
            if (git(repo, "merge-base", item.head, head) === item.head) {
              changed = true;
            } else {
              // After a rebase onto updated base, item.head is no longer an ancestor
              // of head; accept only when the PR's own patch actually changed.
              const oldBase = git(repo, "merge-base", item.head, base);
              const oldPatch = oldBase && oldBase !== item.head ? patchId(oldBase, item.head) : null;
              const newPatch = patchId(base, head);
              changed = Boolean(oldPatch && newPatch !== oldPatch);
            }
          }
        } catch { changed = false; }
      }
      requireThat(changed, "a fixed PR remark requires a changed tree after its original commit");
    }
  };
  const policyBase = pins?.base ?? base;
  const landing = validateLanding(baseModelConfig(repo, policyBase));
  const pinnedIssue = request.pins ? /^([A-Z][A-Z0-9]*-[1-9][0-9]*)-a[1-9][0-9]*$/.exec(path.basename(path.dirname(request.pins.file)))?.[1] : null;
  // MONO-518: only a regular file at head is the own fragment; a symlink or a deletion under that name gets no exemption.
  const fragment = [ownFragment(landing, pinnedIssue ?? request.issue)].find(file => file && /^100(644|755) blob /.test(git(repo, "ls-tree", head, "--", file))) ?? null;
  if (landing?.serialPaths !== undefined) {
    requireThat(pins && request.pins, "landing policy requires pinned dispatch");
    requireThat(git(repo, "merge-base", base, policyBase) === policyBase, "landing policy base is not an ancestor of the review base");
    if (pins.release !== true) {
      const touched = changedPaths(repo, base, head).find(file => file !== fragment && landing.serialPaths.some(serial =>
        serial.endsWith("/") ? file.startsWith(serial) : file === serial));
      const action = landing.changelog ? `write ${landing.changelog.fragmentDir.replace(/\/$/, "")}/<KEY>.md or dispatch a release task` : "dispatch a release task";
      requireThat(!touched, `serial path touched: ${touched}; landing.serialPaths on ${policyBase}; ${action}`);
    }
  }
  if (request.issue !== undefined) requireThat(/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/.test(request.issue) &&
    (!pinnedIssue || request.issue === pinnedIssue), "explicit Issue must match the pinned attempt");
  const idea = pins?.idea ? verifyIdeaArtifact(pins.idea, pinnedIssue ?? request.issue) : null;
  const receiptFile = path.join(evidenceRoot, `${head}.json`);
  const binding = { ...(idea ? { idea } : {}), ...(workerCheck ? { workerVerification: workerCheck } : {}), ...(request.issue !== undefined ? { issue: request.issue } : {}), ...(request.packRoot ? { packRoot: request.packRoot } : {}), ...(request.pins ? { pins: request.pins } : {}), ...(request.modelRoutes ? { modelRoutes: request.modelRoutes } : {}), ...(request.prRemarks?.length ? { prRemarks: request.prRemarks } : {}), product: request.product, collectionId: request.collectionId, skillsRoot: request.skillsRoot, risk: request.risk,
    critical: request.critical, root: fs.realpathSync(request.root), worktree: repo, evidenceRoot,
    workerWritableRoots: request.workerWritableRoots.map(resolvedLocation).sort() };
  let receipt, verifiedReceiptFile = receiptFile, spentGroups = null;
  if (request.collect === false) {
    // evidenceRoot is outside every worker grant (checked above), so its regular files are the receipts.
    const readReceipt = file => {
      regularEvidence(file);
      return readJson(file).receipt;
    };
    if (!pins) receipt = readReceipt(receiptFile);
    else {
      // The head copy can name the result only if it agrees with this attempt's history.
      const matches = collectionReceiptFiles(evidenceRoot, request.collectionId, request.pins);
      requireThat(matches.length <= 1, "multiple history receipts for collectionId");
      if (matches.length) {
        verifiedReceiptFile = matches[0];
        receipt = readReceipt(verifiedReceiptFile);
        let copy;
        try { copy = readReceipt(receiptFile); } catch {} // A missing or damaged shortcut leaves the history receipt in use.
        if (copy && canonical(copy) === canonical(receipt)) verifiedReceiptFile = receiptFile;
      }
    }
    if (receipt || !pins) requireThat(!receiptHasOpenHostRun(evidenceRoot, receipt), "host verification of this collection did not finish; request a new collection");
    if (!receipt) {
      requireThat(allowPending, "missing or stale review receipt/head/base");
      if (ciPinned && workerCheck !== undefined) {
        const verdict = judgeHeadVerification(
          { head, base, pins: request.pins, verification: { command: request.verification.command, args: request.verification.args, source: "worker", exitCode: null }, workerVerification: workerCheck },
          { head, base, pins, binding: request.pins, expectedVerification: request.verification },
        );
        requireThat(verdict.ok, verdict.reason);
      }
      // Refuse here, before the worker publishes a request that could only be refused.
      const prior = history;
      if (prior && !fixOf) {
        const freeze = postCleanFreeze({
          receipts: attemptReceipts, head, base, contractDigest, prRemarks: request.prRemarks, record: prior.record,
          pins, binding: request.pins,
        });
        requireThat(!freeze, freeze?.reason);
      }
      requireRemarkTreeChange();
      if (prior && !prior.reuse) {
        requireThat(!workBlocked(prior), blockedTwice(prior));
        // With host verification or pinned CI the collection (or fallback) verifies the fixed head.
        const canFastVerify = hostVerify || (ciPinned && workerCheck === undefined) ||
          (ciPinned && !hostVerify && workerVerified && Boolean(readCiFallback(head, request.pins))) ||
          (!ciPinned && workerVerified);
        requireThat(roundOpen(prior, attemptReceipts) || workerFixed(prior, canFastVerify), closedRefusal(prior));
      }
      return { publishRequest: { ...request, collect: false }, ...(fixOf ? { fixScope } : {}) };
    }
    if (!request.pins && receipt.pins) throw new Error(`collection request mismatch: pins; expected ${canonical(receipt.pins)}`);
    requireThat(canonical(receipt.idea ?? null) === canonical(idea), 'receipt idea differs from dispatch pins');
    requireThat(canonical(receipt.prRemarks ?? null) === canonical(request.prRemarks?.length ? request.prRemarks : null), 'receipt prRemarks differ from the request');
    requireThat(canonical(receipt.workerVerification ?? null) === canonical(workerCheck ?? null), 'receipt workerVerification differs from the request');
    for (const [key, value] of Object.entries(binding)) {
      const [saved, asked] = [receipt[key], value].map(item => canonical(key === "workerWritableRoots" ? currentNames(item ?? []).sort() : currentNames(item)));
      requireThat(saved === asked, `receipt ${key} differs from dispatch request`);
    }
    requireThat(verificationCommandMatches(receipt.verification, request.verification), "receipt verification differs from dispatch request");
    // A delivered task change («Изменение задачи») changes the reviewed contract: an earlier round no longer counts.
    requireThat(!contractDigest || !receipt.review?.contractDigest || receipt.review.contractDigest === contractDigest,
      "the task changed after this review round («Изменение задачи»); request a new round on this head");
  }
  verifyModelPins(request, base);
  validateEvidenceGrants(request.skillsRoot, [repo], "installed skillsRoot");
  const hasOpenCi = (record, remarks) => (record?.findings ?? []).some(isOpenCiFinding) || (remarks ?? []).some(remark => remark?.source === 'ci');
  let headChecksLoaded = false, headChecks = null;
  const loadHeadChecks = () => {
    if (headChecksLoaded) return headChecks;
    headChecksLoaded = true;
    if (Array.isArray(live?.checks) && live?.head === head) { headChecks = live.checks; return headChecks; }
    let slug = typeof pins?.shipRepo === 'string' && pins.shipRepo.trim() ? pins.shipRepo.trim() : null;
    if (!slug) { try { slug = githubRepo(git(repo, 'remote', 'get-url', 'origin')); } catch {} }
    headChecks = slug ? readHeadChecks(slug, head) : null;
    return headChecks;
  };
  // Fast path after its round on this contract: accepted on verified head proof (host, CI, or worker); what the
  // round left for a decision (out of contract, raised risk) never passes on the worker's word.
  function workerFixed(prior, verified = workerVerified, dropCi = false) {
    const verdict = typeof verified === "object" && verified !== null ? verified : null;
    const passed = verdict ? verdict.ok === true : Boolean(verified);
    if (!passed || (!fixOf && prior.onContract < 1)) return null;
    // Only a confirmed fix or the existing CI-only path can follow a final recheck.
    const postClean = postCleanOf(prior, attemptReceipts);
    const ciOnlyAfterCap = prior.spent >= RECHECK_ROUND && postClean.reason === 'red-ci' &&
      Boolean(request.prRemarks?.length) && request.prRemarks.every(item => item?.source === 'ci');
    if (!fixOf && !ciOnlyAfterCap && (strict ||
        (postClean.cleanHead && !postClean.cleanReceipts.some(receipt => receipt.head === head)))) return null;
    // The attempt's last completed round, on any base: a newer base does not clear its blockers or successors.
    const sourceReceipts = request.pins ? receiptHistory(request.evidenceRoot, request.pins.file) : attemptReceipts;
    const source = lastSpent(sourceReceipts);
    if (fixOf && source?.runId !== fixOf) return null;
    const last = source?.review;
    const lastRecord = dropCi && hasOpenCi(last?.record) ? dropGreenCiFindings(last.record, loadHeadChecks(), head) : (last?.record ?? null);
    const older = leftover(lastRecord).filter(finding => finding.origin === 'pre-existing' || finding.outOfContract || isSeparateIssue(finding));
    const successors = last?.successors?.length ? last.successors : roundOutcome({ outcome: 'clean', findings: older }, ROUND_LIMIT).successors;
    const proof = verdict?.source === "ci" ? { ciVerified: true }
      : (verdict ? verdict.host : hostVerify) ? { hostVerified: true }
      : { workerVerification: workerCheck };
    return { outcome: successors.length ? 'clean-with-successors' : 'clean', spent: false, round: prior.spent, successors,
      ...(last?.simplifications?.length ? { simplifications: last.simplifications } : {}),
      ...(last?.startedAt ? { startedAt: last.startedAt } : {}),
      record: lastRecord, ...proof, ...(fixOf ? { fixOf } : {}) };
  }
  const unchanged = () => {
    if (idea) verifyIdeaArtifact(idea, pinnedIssue ?? request.issue);
    requireCleanTree(repo);
    requireThat(git(repo, "rev-parse", "HEAD") === head && git(repo, "merge-base", head, live?.baseRefOid ?? request.baseRef) === base,
      "head or base changed during verification");
  };
  if (request.collect === true) {
    let prior = history;
    requireThat(prior, "review contract missing in the pinned dispatch snapshot (issue-<KEY>.md)");
    const confirmedContract = fixOf && contractDigest;
    const consistency = { passed: true, error: null };
    const checkConsistency = () => {
      try { unchanged(); } catch (error) { consistency.passed = false; consistency.error ??= error.message; }
    };
    // A round is spent only by a completed round on a new head.
    let review;
    const refuse = reason => ({ outcome: 'refused', spent: false, round: null, reason, successors: [], record: null });
    // Host verification runs first. A release can reuse a settled full pass on this head. A red head spends no
    // round and no reviewer call, and the refusal never counts toward not-reviewed.
    // New PR remarks on the same head are not covered by the stored round: they need a round of their own,
    // except non-qualifying remarks on an already-clean head (clean is final for its head).
    const remarkReuse = () => {
      if (prior.reuse && canonical(prior.reuse.prRemarks ?? null) !== canonical(request.prRemarks?.length ? request.prRemarks : null) &&
          postCleanOf(prior, attemptReceipts).reason !== 'frozen')
        prior.reuse = null;
    };
    const cleanFreeze = () => fixOf ? null : postCleanFreeze({
      receipts: attemptReceipts, head, base, contractDigest, prRemarks: request.prRemarks, record: prior.record,
      pins, binding: request.pins,
    });
    remarkReuse();
    // MONO-1102: every ciVerification repo checks the latest live CI run in parallel with review,
    // except explicit workerVerification requests (validated against head-bound ci-fallback) or host fallback.
    const ciWorkerRequest = ciPinned && !hostVerify && workerCheck !== undefined;
    const ciHostFallback = ciPinned && hostVerify && Boolean(readCiFallback(head, request.pins));
    let verification = {
      command: request.verification.command,
      args: request.verification.args,
      ...(ciPinned ? { source: ciWorkerRequest ? "worker" : ciHostFallback ? "host" : "ci" } : {}),
      exitCode: null,
    };
    // MONO-481 pinned screenCheck: until the attempt's first spent round the round waits for the host's screen check of
    // this head. Waiting and mismatches are refusals: no round, no reviewer, no host run, never a not-reviewed.
    const hold = () => screenCheckHold({ pins, binding: request.pins, spent: prior.attemptSpent, head });
    let screen = hold();
    let freeze = cleanFreeze();
    if (!freeze) requireRemarkTreeChange();
    const runAndSettleHost = async spec => {
      let state;
      const runHost = io.runHostVerification ?? runHostVerification;
      const result = await runHost(spec, repo, head, evidenceRoot, request.collectionId, request.pins.file, value => { state = value; });
      if (result.busy === undefined && result.host === true) {
        // Settled under launch.lock from the live snapshot: touched evidence is put back or quarantined, then the
        // contract and history are read again with the attempt reservation still held (MONO-482 review: no decision
        // from a control file read before this run opened); a group that may still live keeps the marker.
        const settled = settleHostRun(evidenceRoot, request.collectionId, request.pins.file, { markerState: state, keepMarker: !!result.descendants,
          reread: () => { try { return { value: attemptContext(request, pins, head, base) }; } catch (error) { return { error: error.message }; } } });
        if (!settled.gone && !settled.pending) await globalThis.monoHostRunCheckpoint?.(null);
        const touched = settled.gone ? 'host verification was settled by recovery before this collection ended' : settled.touched ?? result.descendants ?? settled.read.error ?? null;
        if (touched) { consistency.passed = false; consistency.error = touched; }
        else {
          ({ contract, contractDigest, history, taskChangeRecords, receipts: attemptReceipts = [] } = settled.read.value); prior = history; remarkReuse(); freeze = cleanFreeze();
        }
        checkConsistency();
      }
      return result;
    };
    const ciParallel = ciPinned && !ciWorkerRequest && !ciHostFallback;
    const executeReview = async (reviewPriorRecord, { signal = null, greenCiChecks = null } = {}) => {
      // MONO-1101: keep reviewGroupStore and reviewSessionStore enabled on all CI-verified and non-host-verified runs
      // (including Mono where hostVerification is only a fallback) so finished review answers survive red CI or retries.
      const effectiveHostVerify = hostVerify && !ciParallel;
      const groupStore = !effectiveHostVerify && contractDigest
        ? reviewGroupStore(evidenceRoot, { head, base, contractDigest, pinsFile: request.pins?.file ?? null }, ciParallel ? {} : { root: request.root, pins })
        : null;
      const sessionStore = !effectiveHostVerify
        ? reviewSessionStore(evidenceRoot, { pinsFile: request.pins?.file ?? null, base, contractDigest }, { hostVerification: effectiveHostVerify })
        : null;
      const startedAt = new Date().toISOString();
      const roundNumber = prior.spent + 1;
      const delivery = pinnedIssue ? deliveryTiming(request.root, pinnedIssue, { round: roundNumber }) : undefined;
      const checkBotRemarks = Boolean(pins && needsGreptileDecision(pins) && (hasUrgentBot || hasVerifiedBotRemark(reviewPriorRecord)));
      const roundRemarks = request.prRemarks?.length
        ? (greenCiChecks
          ? dropGreenCiRemarks(request.prRemarks, greenCiChecks, head)
          : hasOpenCi(null, request.prRemarks) ? dropGreenCiRemarks(request.prRemarks, loadHeadChecks(), head) : request.prRemarks)
        : undefined;
      const attemptPackRoot = request.packRoot ?? request.skillsRoot;
      const attemptConfig = attemptModelConfig(repo, request.modelRoutes?.base ?? base, {
        choices: request.modelRoutes?.choices === true, personalRoles: request.modelRoutes?.personalRoles, packRoot: attemptPackRoot,
      });
      const record = await (io.runReviewRound ?? runReviewRound)({ root: request.root, worktree: repo, workerWritableRoots: request.workerWritableRoots, head, base, contract, delivery, risk: request.critical ? 'riskyCritical' : request.risk,
        config: attemptConfig.config, ...(request.modelRoutes?.configDigest ? { configDigest: request.modelRoutes.configDigest } : {}), ...(attemptPackRoot ? { rolesPackRoot: attemptPackRoot } : {}),
        packRoot: path.resolve(scriptDir, '..'), roundLimit: ROUND_LIMIT, roundNumber,
        // MONO-548: the round runs the roles this attempt pinned (verified above); legacy pins resolve them on the pinned base.
        ...(REVIEW_ROUND_ROLES.every(role => request.modelRoutes?.roles?.[role]) ? { roles: request.modelRoutes.roles } : {}), ...(reviewPriorRecord ? { stageRecord: reviewPriorRecord } : {}),
        ...(roundRemarks?.length ? { remarks: roundRemarks } : {}), ...(checkBotRemarks ? { checkBotRemarks: true } : {}), ...(fragment ? { ownFragment: fragment } : {}) }, { groupStore, sessionStore, ...(signal ? { signal } : {}) });
      return { record, groupStore, startedAt, roundNumber };
    };
    const finalizeReview = ({ record, groupStore, startedAt, roundNumber }) => {
      // A spent round covered every group of every pass; its saved answers go once its receipt is durable (below).
      if (record.outcome !== 'not-reviewed') spentGroups = groupStore;
      const cleanedRecord = record.outcome !== 'not-reviewed' && hasOpenCi(record) ? dropGreenCiFindings(record, loadHeadChecks(), head) : record;
      const { costs, host, cause: _cause, ...stageRecord } = cleanedRecord;
      // MONO-483: environment only when every failed role attempt of the round failed on the environment and every file was read.
      const cause = record.cause === 'environment' && !record.unreviewedFiles?.length ? 'environment' : 'review';
      const repeated = prior.notReviewed > 0, number = roundNumber;
      const roleCauses = record.failures.filter(failure => failure.head === head && failure.round === number && failure.role && failure.cause).map(failure => failure.cause);
      const work = record.outcome === 'not-reviewed' ? roundWork(record, head, number) : [];
      return record.outcome === 'not-reviewed'
        ? { outcome: 'not-reviewed', spent: false, round: null, repeated, cause, workCauses: work,
          reason: record.failures.at(-1)?.reason ?? `no readable text for ${record.unreviewedFiles.join(', ') || 'the review'}`,
          // The refusal line of a second one names the streak's cause: environment only when the whole streak is.
          ...(repeated ? { streakCause: prior.notReviewedCause === 'environment' && cause === 'environment' ? 'environment' : 'review',
            causes: [...new Set([...prior.notReviewedCauses, ...roleCauses])], streakWork: [...new Set([...prior.notReviewedWork, ...work])] } : {}),
          successors: [], record: null, failures: record.failures.slice(-6), costs, ...(record.reviewPair ? { reviewPair: record.reviewPair } : {}), ...(host ? { host } : {}) }
        : { ...roundOutcome(cleanedRecord, roundNumber, strict), spent: true, round: roundNumber, startedAt, record: stageRecord, ...(host ? { host } : {}) };
    };
    const pinnedGreenChecks = ciPinned
      ? [{ __typename: "CheckRun", name: pins.ciVerification.check, head, status: "COMPLETED", conclusion: "SUCCESS", checkSuite: { app: { slug: "github-actions" } } }]
      : [];
    const reviewContextDigest = (ctxRecord = prior.record, ctxPrior = prior) => canonical({ contractDigest, spent: ctxPrior.spent, notReviewed: ctxPrior.notReviewed,
      record: ctxRecord ?? null, taskChanges: taskChangeRecords ?? [], cleanHead: postCleanOf(ctxPrior, attemptReceipts).cleanHead });
    let parallelReview = null, parallelReviewDigest = null;
    // MONO-1102 & MONO-1101: for every ciVerification repo (including CI-fix pushes), start single-pass review
    // immediately in parallel with the latest GitHub CI check without reserving a host-run or waiting serially.
    // Abort review on stale/moved PR head; on red CI keep the running/finished review so the worker fixes both in one turn.
    if (ciParallel && !screen && !freeze && (prior.reuse || !workBlocked(prior))) {
      const ciAbort = new AbortController();
      const reviewAbort = new AbortController();
      const reviewStartRecord = hasOpenCi(prior.record) ? dropGreenCiFindings(prior.record, pinnedGreenChecks, head) : prior.record;
      const reviewStartPrior = reviewStartRecord === prior.record ? prior : { ...prior, record: reviewStartRecord };
      const otherOpenCi = hasOpenCi(reviewStartRecord, dropGreenCiRemarks(request.prRemarks, pinnedGreenChecks, head));
      const startReview = !prior.reuse && !otherOpenCi && roundOpen(reviewStartPrior, attemptReceipts);
      parallelReviewDigest = startReview ? reviewContextDigest(reviewStartRecord, reviewStartPrior) : null;
      process.stderr.write(`${new Date().toISOString()} ci wait start ${head}\n`);
      const ciPromise = (io.watchPinnedCiCheck ?? watchPinnedCiCheck)({
        pins,
        repo,
        head,
        binding: request.pins,
        readChecks: io.readCiChecks,
        readPrHead: io.readPrHead,
        readWorkflowRun: io.readWorkflowRun,
        readJobLogs: io.readJobLogs,
        readCommit: io.readCommit,
        readCommitTree: io.readCommitTree,
        isBaseAncestor: io.isBaseAncestor,
        readDiffFiles: io.readDiffFiles,
        verifyCheckTree: io.verifyCheckTree,
        onEvent: io.onCiEvent,
        pollMs: io.ciPollMs,
        waitSec: io.ciWaitSec ?? pins.ciVerification.waitSec,
        now: io.now,
        sleep: io.sleep,
        signal: ciAbort.signal,
      });
      const reviewPromise = startReview ? executeReview(reviewStartRecord, { signal: reviewAbort.signal, greenCiChecks: pinnedGreenChecks }) : null;
      // Avoid unhandled rejection if review rejects before ciPromise settles or after abort.
      reviewPromise?.catch(() => {});
      let ci;
      try {
        ci = await ciPromise;
      } catch (error) {
        process.stderr.write(`${new Date().toISOString()} ci wait end ${head} error\n`);
        reviewAbort.abort();
        if (reviewPromise && !io.runReviewRound) await reviewPromise.catch(() => {});
        throw error;
      } finally {
        ciAbort.abort();
      }
      const ciOutcome = ci.status === "green"
        ? "success"
        : ci.status === "stale" ? "head-changed"
        : ci.status === "red" ? `red-${ci.conclusion ?? "failure"}`
        : ci.status;
      process.stderr.write(`${new Date().toISOString()} ci wait end ${head} ${ciOutcome}\n`);
      if (ci.status === "green") {
        if (reviewPromise) {
          const [reviewRes] = await Promise.allSettled([reviewPromise]);
          parallelReview = reviewRes;
        }
        verification = {
          command: request.verification.command,
          args: request.verification.args,
          source: "ci",
          exitCode: 0,
          ci: { check: ci.check, head, runId: ci.runId },
        };
        // Refresh the attempt contract after CI settles in case a task change landed while waiting.
        try {
          ({ contract, contractDigest, history, taskChangeRecords, receipts: attemptReceipts = [] } = attemptContext(request, pins, head, base));
          prior = history; remarkReuse(); freeze = cleanFreeze();
        } catch (error) {
          consistency.passed = false; consistency.error = error.message;
        }
      } else if (ci.status === "stale" || ci.status === "aborted") {
        // Head moved or wait aborted: stop the obsolete review immediately.
        reviewAbort.abort();
        if (reviewPromise && !io.runReviewRound) await reviewPromise.catch(() => {});
        verification = {
          command: request.verification.command,
          args: request.verification.args,
          source: "ci",
          exitCode: null,
          busy: ci.reason,
        };
      } else {
        // MONO-1101: do NOT abort or discard a running/finished review on red CI or timeout;
        // let it settle so the worker receives both the CI failure and review findings in one turn.
        if (reviewPromise) {
          const [reviewRes] = await Promise.allSettled([reviewPromise]);
          parallelReview = reviewRes;
        }
        verification = {
          command: request.verification.command,
          args: request.verification.args,
          source: "ci",
          exitCode: null,
          busy: ci.reason,
        };
      }
    }
    // Host verification runs in parallel with review (warm Seatbelt checkout/volume) rather than serially before it.
    else if (hostVerify && !screen && !freeze && (prior.reuse || !workBlocked(prior))) {
      const mono = standardMono(pins);
      const passed = mono && pins.release && releasePass(evidenceRoot, request.pins, head, base, pins);
      if (passed) verification = { ...passed.verification, reusedFrom: passed.runId };
      else if (canUseReviewCI(pins, repo, head, base)) {
        // CI wait, focused macOS tests and model review each depend only on the pushed head: run them concurrently.
        const ciAbort = new AbortController();
        const reviewAbort = new AbortController();
        const startReview = !prior.reuse && !hasOpenCi(prior.record, request.prRemarks) && roundOpen(prior, attemptReceipts);
        parallelReviewDigest = startReview ? reviewContextDigest() : null;
        const ciPromise = reviewCI(pins, repo, head, base, { signal: ciAbort.signal });
        const macPromise = runAndSettleHost({ ...request.verification, macOnly: true, mono }).then(result => {
          if (result.busy !== undefined || !consistency.passed || result.exitCode !== 0) {
            ciAbort.abort();
            reviewAbort.abort();
          }
          return result;
        }, error => { ciAbort.abort(); reviewAbort.abort(); throw error; });
        const reviewPromise = startReview ? executeReview(prior.record, { signal: reviewAbort.signal }) : null;
        reviewPromise?.catch(() => {});
        const [ciRes, macRes, reviewRes] = await Promise.allSettled([ciPromise, macPromise, reviewPromise]);
        ciAbort.abort();
        if (macRes.status === 'rejected') throw macRes.reason;
        if (ciRes.status === 'rejected') throw ciRes.reason;
        const mac = macRes.value, ci = ciRes.value;
        parallelReview = reviewRes;
        if (mac.busy !== undefined || !consistency.passed || mac.exitCode !== 0) verification = mac;
        else if (ci?.refusal) verification = { command: request.verification.command, args: request.verification.args, exitCode: null, busy: ci.refusal };
        else if (ci) {
          verification = { ...mac, ci };
          // Refresh the attempt contract after CI settles: a task change can land after Mac tests drop their marker.
          try { ({ contract, contractDigest, history, taskChangeRecords, receipts: attemptReceipts = [] } = attemptContext(request, pins, head, base)); prior = history; remarkReuse(); freeze = cleanFreeze(); }
          catch (error) { consistency.passed = false; consistency.error = error.message; }
        }
        else verification = await runAndSettleHost({ ...request.verification, ci: null, mono });
      }
      else {
        const reviewAbort = new AbortController();
        const startReview = !prior.reuse && !hasOpenCi(prior.record, request.prRemarks) && roundOpen(prior, attemptReceipts);
        parallelReviewDigest = startReview ? reviewContextDigest() : null;
        const reviewPromise = startReview ? executeReview(prior.record, { signal: reviewAbort.signal }) : null;
        reviewPromise?.catch(() => {});
        try {
          verification = await runAndSettleHost({ ...request.verification, ci: null, mono });
        } catch (error) {
          reviewAbort.abort();
          if (reviewPromise && !io.runReviewRound) await reviewPromise.catch(() => {});
          throw error;
        }
        const hostOk = verification.busy === undefined && consistency.passed && verification.exitCode === 0;
        if (reviewPromise) {
          if (hostOk) {
            const [reviewRes] = await Promise.allSettled([reviewPromise]);
            parallelReview = reviewRes;
          } else {
            reviewAbort.abort();
            if (!io.runReviewRound) await reviewPromise.catch(() => {});
          }
        }
      }
      if (ciPinned && verification.source === undefined) verification = { ...verification, source: "host" };
    }
    // Re-validated fresh after any host run, right before the round: a run that changed the approved design (or the
    // result) leaves the round waiting. The receipt names the result this decision read.
    screen ??= hold();
    const passedScreen = !screen && pins?.screenCheck === true && prior.attemptSpent === 0 ? readScreenCheck(head, request.pins) : null;
    const effectiveHeadChecks = () => {
      const loaded = loadHeadChecks() ?? [];
      return verification.source === "ci" && verification.exitCode === 0 && pinnedGreenChecks.length
        ? [...loaded, ...pinnedGreenChecks]
        : loaded;
    };
    const priorRecord = hasOpenCi(prior.record) ? dropGreenCiFindings(prior.record, effectiveHeadChecks(), head) : prior.record;
    const effectivePrior = priorRecord === prior.record ? prior : { ...prior, record: priorRecord };
    const postCleanBeforeDrop = postCleanOf(prior, attemptReceipts);
    const verificationVerdict = judgeHeadVerification(
      { head, base, pins: request.pins, verification, ...(workerCheck ? { workerVerification: workerCheck } : {}) },
      { head, base, pins, binding: request.pins, expectedVerification: request.verification },
    );
    // MONO-885 (U8): when host verification ran as fallback on a CI-pinned attempt, re-read CI before accepting it;
    // a red CI check on the same head wins over the local host pass.
    const redCiAfterHost = ciPinned && verification.source === "host" && verificationVerdict.ok
      ? await recheckRedCiAfterHost(pins, repo, head, io)
      : null;
    if (verification.busy !== undefined) {
      let reason = verification.busy;
      let preservedRecord = null;
      if (parallelReview?.status === 'fulfilled' && parallelReview.value?.record?.outcome && parallelReview.value.record.outcome !== 'not-reviewed') {
        const { costs: _c, host: _h, cause: _ca, ...stageRecord } = parallelReview.value.record;
        preservedRecord = stageRecord;
        const defects = openDefects(stageRecord).map(finding => redactSecrets(openLine(finding)));
        if (defects.length) {
          const shown = [];
          for (const line of defects) {
            if (shown.join('; ').length + line.length > 30_000) break;
            shown.push(line);
          }
          reason = redactSecrets(`${reason}; review findings on ${head.slice(0, 8)} (${defects.length} open — fix with CI in one turn): ${shown.join('; ')}`);
        }
      }
      review = { ...refuse(reason), ...(preservedRecord ? { record: preservedRecord } : {}) };
    }
    else if (!consistency.passed) review = refuse(`collection consistency failed: ${consistency.error}`);
    else if (screen) review = refuse(screen.reason);
    else if (freeze) review = refuse(freeze.reason);
    else if (hostVerify && verification.host !== true && verification.source !== "ci") review = refuse(blockedTwice(prior));
    else if (verification.host && !verificationVerdict.ok) {
      review = refuse(ciPinned && verification.error
        ? `host verification unavailable and worker verification is not allowed: ${verification.error}`
        : verificationVerdict.reason);
    }
    else if (redCiAfterHost) review = refuse(redCiAfterHost.reason);
    else if (ciPinned && !hostVerify && !verificationVerdict.ok) review = refuse(verificationVerdict.reason);
    else if (fixOf && confirmedContract !== contractDigest) review = refuse('the task changed after fix confirmation');
    else if (prior.reuse) {
      const reusedRecord = hasOpenCi(prior.reuse.review.record) ? dropGreenCiFindings(prior.reuse.review.record, effectiveHeadChecks(), head) : prior.reuse.review.record;
      review = { ...prior.reuse.review, record: reusedRecord, ...roundOutcome(reusedRecord, prior.reuse.review.round, strict), spent: false, reusedFrom: prior.reuse.runId };
    }
    else if (workBlocked(prior)) review = refuse(blockedTwice(prior));
    else if (!roundOpen(postCleanBeforeDrop.cleanHead ? prior : effectivePrior, attemptReceipts)) review = workerFixed(effectivePrior, verificationVerdict, true) ?? refuse(closedRefusal(effectivePrior));
    else {
      let ran;
      if (parallelReview && parallelReviewDigest === reviewContextDigest(priorRecord, effectivePrior)) {
        if (parallelReview.status === 'rejected') throw parallelReview.reason;
        ran = parallelReview.value;
      } else {
        ran = await executeReview(priorRecord);
      }
      review = finalizeReview(ran);
    }
    // A task change arriving while the review ran invalidates the reviewed contract before the receipt is written.
    if (contractDigest && review.outcome !== 'refused' && review.outcome !== 'not-reviewed') {
      let latestDigest;
      try { latestDigest = attemptContract(request, pins).contractDigest; }
      catch (error) {
        consistency.passed = false; consistency.error ??= error.message;
        review = refuse(`collection consistency failed: ${consistency.error}`);
        spentGroups = null;
      }
      if (latestDigest && latestDigest !== contractDigest) {
        review = refuse("the task changed after this review round («Изменение задачи»); request a new round on this head");
        spentGroups = null;
      }
    }
    if ((ciPinned || verification?.ci?.id) && review.outcome !== "refused" && review.outcome !== "not-reviewed") {
      const lateCi = await recheckLatestCiAfterReview({
        pins,
        repo,
        head,
        baseRef: request.baseRef,
        verification,
        binding: request.pins,
        io,
      });
      if (lateCi?.refuse) {
        if (verification.source === "ci") {
          const { ci: _staleCi, ...restVerification } = verification;
          verification = { ...restVerification, exitCode: null, busy: lateCi.reason };
        }
        const preservedRecord = review.record ?? null;
        let reason = lateCi.reason;
        if (preservedRecord) {
          const defects = openDefects(preservedRecord).map(openLine);
          if (defects.length) {
            const shown = [];
            for (const line of defects) {
              if (shown.join('; ').length + line.length > 30_000) break;
              shown.push(line);
            }
            reason = `${reason}; review findings on ${head.slice(0, 8)} (${defects.length} open — fix with CI in one turn): ${shown.join('; ')}`;
          }
        }
        review = { ...refuse(reason), ...(preservedRecord ? { record: preservedRecord } : {}) };
        spentGroups = null;
      } else if (lateCi?.updatedRunId && verification.ci) {
        verification = { ...verification, ci: { ...verification.ci, runId: lateCi.updatedRunId } };
      } else if (lateCi?.updatedWorkflowId && verification.ci) {
        verification = { ...verification, ci: { ...verification.ci, id: lateCi.updatedWorkflowId } };
      }
    }
    // A task change keeps the attempt count and records the reviewed additions.
    review.contractDigest = contractDigest; review.limit = limit; review.attemptLimit = ROUND_LIMIT;
    if ((review.spent || review.fixOf) && taskChangeRecords?.length) review.taskChanges = taskChangeRecords;
    checkConsistency();
    const recordedAt = new Date().toISOString();
    receipt = { producer: REVIEW_PRODUCER, recordedAt, ...binding, runId: crypto.randomUUID(), head, base, review,
      // Without host verification the worker runs the full verification; the collection records the pinned command unrun.
      verification, consistency, size: changeSize(repo, base, head, request.pins ? taskChanges(path.dirname(request.pins.file)).length : 0, pins?.sizeForecast ?? null) };
    // The screen check this round waited for, named in the round's line (validatePreflight).
    if (passedScreen?.outcome === 'passed') receipt.screenCheck = { head, report: passedScreen.report };
    atomicJson(path.join(evidenceRoot, "history", `${receipt.runId}.json`), { receipt });
    atomicJson(receiptFile, { receipt });
    // A round that did not finish keeps its saved group answers for the next collection.
    spentGroups?.clear();
  }
  const reason = validatePreflight(receipt, head, base, { pins, binding: request.pins, expectedVerification: request.verification });
  unchanged();
  return { reason, receipt: { path: verifiedReceiptFile, runId: receipt.runId, digest: digest(receipt) } };
}

const checkTerminal = check => check.__typename === "CheckRun"
  ? check.status === "COMPLETED"
  : check.__typename === "StatusContext" && ["SUCCESS", "FAILURE", "ERROR"].includes(check.state);
const checkPassing = check => check.__typename === "CheckRun"
  ? check.status === "COMPLETED" && ["SUCCESS", "SKIPPED", "NEUTRAL"].includes(check.conclusion)
  : check.__typename === "StatusContext" && check.state === "SUCCESS";
const checkAppKey = check => String(check.checkSuite?.app?.slug ?? check.checkSuite?.app?.id ?? check.app?.slug ?? check.app?.id ?? check.creator?.login ?? '');
// Keep the latest check event per (check name, app) for `head`, so reruns supersede older runs.
export function latestChecksForHead(checks = [], head) {
  const byKey = new Map();
  for (const check of checks) {
    if (check.head !== head) continue;
    const key = `${checkName(check)}\0${checkAppKey(check)}`;
    const at = Date.parse(check.completedAt ?? check.startedAt ?? check.createdAt ?? '');
    const prev = byKey.get(key);
    if (!prev || (Number.isFinite(at) && (!Number.isFinite(prev.at) || at >= prev.at)) || (!Number.isFinite(at) && !Number.isFinite(prev.at))) {
      byKey.set(key, { check, at });
    }
  }
  return [...byKey.values()].map(item => item.check);
}
function hasCompletedNonBotChecks(checks, head, botChecks = []) {
  const bots = new Set([...BOTS.recognized, ...(BOTS.ship ?? []), ...(botChecks ?? [])]);
  const nonBotChecks = latestChecksForHead(checks, head).filter(check => !greptileAppCheck(check) && !bots.has(checkName(check)));
  return nonBotChecks.length > 0 &&
    nonBotChecks.every(check => checkTerminal(check)) &&
    nonBotChecks.some(checkPassing);
}

// Resolve required status checks from branch protection and rulesets while dropping checks
// from inactive rulesets (evaluate/disabled) or rulesets GitHub is not enforcing on this PR.
export function filterEnforcedRulesetChecks({ rules = [], rulesetEnforcement = () => null, pr, final = pr, checks = [], head = pr?.headRefOid, branchProtectionChecks = [], botChecks = [] }) {
  requireThat(branchProtectionChecks.every(name => typeof name === "string" && name.trim()), "invalid required checks");
  const activeChecks = [], inactiveIgnored = [], prUnenforced = [];
  for (const rule of rules.filter(item => item?.type === "required_status_checks")) {
    requireThat(Array.isArray(rule.parameters?.required_status_checks), "required status rule incomplete");
    const contexts = rule.parameters.required_status_checks.map(check => check?.context);
    requireThat(contexts.every(name => typeof name === "string" && name.trim()), "invalid required checks");
    const enforcement = typeof rule.enforcement === "string"
      ? rule.enforcement
      : Number.isInteger(rule.ruleset_id) && rule.ruleset_id > 0 ? rulesetEnforcement(rule.ruleset_id) : null;
    if (["evaluate", "disabled"].includes(enforcement)) {
      for (const name of contexts)
        inactiveIgnored.push({ name, kind: "inactive-ruleset", reason: `ruleset enforcement is ${enforcement}`, ...(Number.isInteger(rule.ruleset_id) ? { rulesetId: rule.ruleset_id } : {}) });
      continue;
    }
    activeChecks.push(...contexts);
  }
  const uniqueActive = [...new Set(activeChecks)];
  const protectedSet = new Set(branchProtectionChecks);
  const prNotBlockedByRuleset =
    pr?.state === "OPEN" && final?.state === "OPEN" &&
    pr?.isDraft !== true && final?.isDraft !== true &&
    pr?.mergeable === "MERGEABLE" && final?.mergeable === "MERGEABLE" &&
    ["CLEAN", "UNSTABLE"].includes(pr?.mergeStateStatus) &&
    ["CLEAN", "UNSTABLE"].includes(final?.mergeStateStatus) &&
    hasCompletedNonBotChecks(checks, head, botChecks);
  const present = new Set(checks.map(checkName));
  const enforced = [];
  for (const name of uniqueActive) {
    if (prNotBlockedByRuleset && !protectedSet.has(name) && !present.has(name)) {
      prUnenforced.push({ name, kind: "pr-unenforced", reason: `not enforced by GitHub on this PR (${final.mergeStateStatus}) and absent from CI checks` });
    } else {
      enforced.push(name);
    }
  }
  const requiredChecks = [...new Set([...branchProtectionChecks, ...enforced])];
  const requiredSet = new Set(requiredChecks);
  const seenIgnored = new Set();
  const effectiveIgnored = [...prUnenforced, ...inactiveIgnored].filter(item => {
    if (requiredSet.has(item.name) || seenIgnored.has(item.name)) return false;
    seenIgnored.add(item.name);
    return true;
  });
  return { requiredChecks, ignored: effectiveIgnored };
}

export function readShipSnapshot(repo, number, deadline = Infinity, botSince = null, { greptileCalls = false, managed = false, accepted = [], botChecks = [] } = {}) {
  const gh = (...args) => {
    const remaining = deadline - Date.now();
    if (!(remaining > 0)) throw new ShipPending("GitHub evidence read timed out; gate.mjs ship can poll again");
    try {
      return JSON.parse(execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: Math.max(1, Math.min(60_000, remaining)) }));
    } catch (error) {
      if (Date.now() >= deadline) throw new ShipPending("GitHub evidence read timed out; gate.mjs ship can poll again");
      let response;
      try { response = JSON.parse(error.stdout?.toString() ?? ""); } catch {}
      const status = Number(response?.status ?? error.stderr?.toString().match(/HTTP (\d{3})/)?.[1]) || null;
      const failure = new ShipPending(`GitHub read unavailable${status ? ` (HTTP ${status})` : ""}: ${response?.message ?? error.message}`);
      failure.httpStatus = status;
      throw failure;
    }
  };
  function graphql(query, variables) {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [key, value] of Object.entries(variables)) if (value !== null) args.push(typeof value === "number" ? "-F" : "-f", `${key}=${value}`);
    const data = gh(...args);
    if (data.errors) throw new ShipPending("GitHub GraphQL response incomplete");
    return data.data;
  }
  function pages(query, variables, select) {
    const nodes = []; let after = null;
    do {
      const connection = select(graphql(query, { ...variables, after }));
      requireThat(Array.isArray(connection?.nodes) && typeof connection.pageInfo?.hasNextPage === "boolean", "incomplete GitHub pagination");
      nodes.push(...connection.nodes);
      const next = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
      requireThat(!connection.pageInfo.hasNextPage || (next && next !== after), "invalid GitHub pagination cursor"); after = next;
    } while (after);
    return nodes;
  }
  requireThat(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && Number.isInteger(number) && number > 0, "repo and PR required");
  const [owner, name] = repo.split("/"); const variables = { owner, name, number };
  const pr = graphql('query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid headRefName title createdAt updatedAt state isDraft author{login} mergeStateStatus mergeable baseRefName baseRefOid baseRef{branchProtectionRule{requiredStatusCheckContexts}}}}}', variables).repository.pullRequest;
  requireThat(pr?.headRefOid, "PR not found");
  const head = pr.headRefOid;
  if (botSince === 0 && Number.isFinite(Date.parse(pr.createdAt))) botSince = Date.parse(pr.createdAt);
  requireThat(pr.baseRefName, "PR base branch unavailable");
  let rules = [], rulesEvidence;
  try {
    rules = gh("api", `repos/${repo}/rules/branches/${pr.baseRefName.split("/").map(encodeURIComponent).join("/")}`);
    if (!Array.isArray(rules)) throw new ShipPending("branch rules response incomplete");
    rulesEvidence = { available: true, reason: null };
  } catch (error) {
    if (![403, 404].includes(error.httpStatus)) throw error;
    rulesEvidence = { available: false, reason: `rules unavailable on this plan/visibility (HTTP ${error.httpStatus})` };
  }
  const branchProtectionChecks = pr.baseRef?.branchProtectionRule?.requiredStatusCheckContexts ?? [];
  requireThat(branchProtectionChecks.every(name => typeof name === "string" && name.trim()), "invalid required checks");
  const rulesetEnforcementMap = new Map();
  for (const rule of rules.filter(item => item?.type === "required_status_checks")) {
    requireThat(Array.isArray(rule.parameters?.required_status_checks), "required status rule incomplete");
    requireThat(rule.parameters.required_status_checks.every(check => typeof check?.context === "string" && check.context.trim()), "invalid required checks");
    if (typeof rule.enforcement !== "string" && Number.isInteger(rule.ruleset_id) && rule.ruleset_id > 0 && !rulesetEnforcementMap.has(rule.ruleset_id)) {
      let enforcement = null;
      try {
        const ruleset = gh("api", `repos/${repo}/rulesets/${rule.ruleset_id}`);
        if (!ruleset || typeof ruleset !== "object" || Array.isArray(ruleset))
          throw new ShipPending("ruleset response incomplete");
        enforcement = typeof ruleset.enforcement === "string" ? ruleset.enforcement : null;
      } catch (error) {
        if (![403, 404].includes(error.httpStatus)) throw error;
      }
      rulesetEnforcementMap.set(rule.ruleset_id, enforcement);
    }
  }
  function checksFor(head) {
    let headStartedAt;
    const checks = pages('query($owner:String!,$name:String!,$head:GitObjectID!,$after:String){repository(owner:$owner,name:$name){object(oid:$head){... on Commit{committedDate statusCheckRollup{contexts(first:100,after:$after){nodes{__typename ... on CheckRun{name status conclusion startedAt completedAt checkSuite{commit{oid} app{slug}}} ... on StatusContext{context state createdAt targetUrl creator{__typename login}}} pageInfo{hasNextPage endCursor}}}}}}}',
      { owner, name, head }, d => { headStartedAt = d.repository.object?.committedDate; return d.repository.object?.statusCheckRollup?.contexts ?? { nodes: [], pageInfo: { hasNextPage: false } }; })
      .map(check => ({ ...check, head: check.__typename === "CheckRun" ? check.checkSuite?.commit?.oid : head }));
    return { head, headStartedAt, checks };
  }
  const { checks, headStartedAt } = checksFor(head);
  const viewer = gh("api", "user").login;
  const comments = readPrIssueComments(repo, number, gh);
  const greptile = greptilePublications(comments, viewer, pr.author?.login, managed, accepted);
  // Include heads still in the PR and called heads that disappeared after a rebase.
  const historyHeads = new Set(botSince === null ? [] : gh('api', '--paginate', '--slurp', `repos/${repo}/pulls/${number}/commits`).flat().map(commit => commit.sha));
  // The commits endpoint only describes the current branch. Recover the
  // previous tips even when no Greptile call was made on those commits.
  if (botSince !== null) {
    const rewrites = pages('query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){timelineItems(first:100,after:$after,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){nodes{... on HeadRefForcePushedEvent{createdAt beforeCommit{oid} afterCommit{oid}}} pageInfo{hasNextPage endCursor}}}}}', variables, d => d.repository.pullRequest.timelineItems);
    for (const event of rewrites) {
      if (Date.parse(event?.createdAt) < botSince) continue;
      for (const commit of [event?.beforeCommit, event?.afterCommit]) {
        requireThat(/^[a-f0-9]{40}$/.test(commit?.oid), 'missing PR head in force push history');
        historyHeads.add(commit.oid);
      }
    }
  }
  if (greptileCalls) for (const call of greptile.calls) historyHeads.add(call.head);
  historyHeads.delete(head);
  const ciHistory = [...historyHeads].map(checksFor);
  const threads = pages('query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){nodes{id isResolved isOutdated comments(first:100){nodes{id body publishedAt lastEditedAt author{login} pullRequestReview{state}} pageInfo{hasNextPage endCursor}}} pageInfo{hasNextPage endCursor}}}}}', variables, d => d.repository.pullRequest.reviewThreads);
  for (const thread of threads) {
    const inline = thread.comments;
    if (Array.isArray(inline?.nodes) && inline.pageInfo?.hasNextPage === false) {
      thread.comments = inline.nodes;
      continue;
    }
    const existing = Array.isArray(inline?.nodes) ? [...inline.nodes] : [];
    const cursor = inline?.pageInfo?.hasNextPage ? inline.pageInfo.endCursor : null;
    if (cursor) {
      let after = cursor;
      do {
        const connection = graphql('query($id:ID!,$after:String){node(id:$id){... on PullRequestReviewThread{comments(first:100,after:$after){nodes{id body publishedAt lastEditedAt author{login} pullRequestReview{state}} pageInfo{hasNextPage endCursor}}}}}', { id: thread.id, after }).node.comments;
        requireThat(Array.isArray(connection?.nodes) && typeof connection.pageInfo?.hasNextPage === "boolean", "incomplete GitHub pagination");
        existing.push(...connection.nodes);
        const next = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
        requireThat(!connection.pageInfo.hasNextPage || (next && next !== after), "invalid GitHub pagination cursor");
        after = next;
      } while (after);
      thread.comments = existing;
    } else {
      thread.comments = pages('query($id:ID!,$after:String){node(id:$id){... on PullRequestReviewThread{comments(first:100,after:$after){nodes{id body publishedAt lastEditedAt author{login} pullRequestReview{state}} pageInfo{hasNextPage endCursor}}}}}', { id: thread.id }, d => d.node.comments);
    }
  }
  const reviews = gh("api", "--paginate", "--slurp", `repos/${repo}/pulls/${number}/reviews`).flat();
  const inlineComments = greptileCalls ? gh("api", "--paginate", "--slurp", `repos/${repo}/pulls/${number}/comments`).flat() : [];
  const botComments = [...comments, ...reviews].filter(comment => (comment.user?.type === "Bot" || isReviewBot(comment.user)) && comment.body?.trim())
    .map(comment => ({ id: comment.node_id, body: comment.body, user: comment.user, reviewBot: isReviewBot(comment.user), head: comment.commit_id, createdAt: comment.created_at ?? comment.submitted_at, updatedAt: comment.updated_at ?? comment.submitted_at }));
  const final = graphql('query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid headRefName title createdAt updatedAt state isDraft author{login} mergeStateStatus mergeable baseRefName baseRefOid baseRef{branchProtectionRule{requiredStatusCheckContexts}}}}}', variables).repository.pullRequest;
  requireThat(final.headRefOid === head && final.updatedAt === pr.updatedAt && final.baseRefName === pr.baseRefName && final.baseRefOid === pr.baseRefOid && canonical(final.baseRef) === canonical(pr.baseRef), "head/base policy changed during GitHub read");
  const { requiredChecks, ignored } = filterEnforcedRulesetChecks({
    rules,
    rulesetEnforcement: id => rulesetEnforcementMap.get(id) ?? null,
    pr, final, checks, head, branchProtectionChecks, botChecks,
  });
  if (rulesEvidence.available && ignored.length) rulesEvidence = { ...rulesEvidence, unenforcedChecks: ignored };
  const updated = [final.updatedAt, ...comments.map(row => row.updated_at ?? row.created_at),
    ...reviews.map(row => row.updated_at ?? row.submitted_at),
    ...threads.flatMap(thread => thread.comments.map(row => row.lastEditedAt ?? row.publishedAt)),
    ...checks.map(row => row.completedAt ?? row.createdAt ?? row.startedAt)].map(Date.parse);
  const githubEventAt = updated.every(Number.isFinite) ? Math.max(...updated) : null;
  return { ...final, githubEventAt, head, headStartedAt, ciHistory, botSince, rules: rulesEvidence, requiredChecks, checks, threads, viewer, reviews, botComments, greptile,
    ...(greptileCalls ? { inlineComments } : {}) };
}

// CheckRun authors come from their app; a StatusContext (commit status) names its author in creator.
// Only a Bot creator counts, so a person who posts a status never lends a review bot identity.
const reviewBotLogin = check => {
  const login = check.__typename === 'StatusContext'
    ? (check.creator?.__typename === 'Bot' ? check.creator.login : null) : check.checkSuite?.app?.slug;
  return login ? (login.endsWith('[bot]') ? login : `${login}[bot]`) : null;
};
export const isReviewBot = (user, names = BOTS.recognized, checks = []) =>
  (names.includes(GREPTILE_CHECK) && greptileAuthor(user)) ||
  (names.includes('Devin Review') && ['devin-ai-integration[bot]', 'devin-ai[bot]'].includes(user?.login)) ||
  (user?.login !== 'github-actions[bot]' && checks.some(check => names.includes(check.name ?? check.context) &&
    reviewBotLogin(check) === user?.login));
function solelyGreptile(name, snapshot) {
  const matching = (snapshot.checks ?? []).filter(check => checkName(check) === name);
  return matching.length > 0 && matching.every(greptileAppCheck);
}
function solelyGreptileObserved(name, snapshot = {}) {
  const current = (snapshot.checks ?? []).filter(check => checkName(check) === name);
  if (current.length) return current.every(greptileAppCheck);
  const historical = (snapshot.ciHistory ?? []).flatMap(item => item.checks ?? []).filter(check => checkName(check) === name);
  return historical.length > 0 && historical.every(greptileAppCheck);
}

export function requiredShipChecks(snapshot, policy = {}) {
  const extraBots = policy.botChecks ?? [];
  const restored = [];
  if (extraBots.length && Array.isArray(snapshot.rules?.unenforcedChecks) && Array.isArray(snapshot.checks) &&
      !hasCompletedNonBotChecks(snapshot.checks, snapshot.head, extraBots)) {
    for (const item of snapshot.rules.unenforcedChecks)
      if (item?.kind === "pr-unenforced" && typeof item.name === "string") restored.push(item.name);
  }
  return [...new Set([...(snapshot.requiredChecks ?? []), ...restored, ...(policy.requiredChecks ?? [])])]
    .filter(name => !solelyGreptile(name, snapshot));
}

export function isBotCheck(checkOrName, snapshot, policy = {}) {
  if (checkOrName && typeof checkOrName === 'object') {
    if (greptileAppCheck(checkOrName)) return true;
    const name = checkName(checkOrName);
    return [...(policy.botChecks ?? []), ...BOTS.recognized].includes(name) &&
      !requiredShipChecks(snapshot, policy).includes(name);
  }
  return solelyGreptile(checkOrName, snapshot) ||
    ([...(policy.botChecks ?? []), ...BOTS.recognized].includes(checkOrName) &&
      !requiredShipChecks(snapshot, policy).includes(checkOrName));
}
export const ignoresGreptileCheck = (name, snapshot, policy) =>
  solelyGreptile(name, snapshot) || (['none', 'on-demand'].includes(policy.shipBotMode) && name === GREPTILE_CHECK && isBotCheck(name, snapshot, policy));
const greenCheck = check => check.__typename === 'CheckRun'
  ? check.status === 'COMPLETED' && check.conclusion === 'SUCCESS'
  : check.__typename === 'StatusContext' && check.state === 'SUCCESS';
export function botRemarkDigest(comment) { return digest({ body: comment.body, updatedAt: comment.updatedAt ?? null }); }
// Respect host branch protection and current-head checks (latest event for HEAD);
// no mandatory pre-ship review, readiness check, optional bot wait, or second admission.
export function evaluateShip(snapshot, judgment = null, policy = {}, verifiedBotFix = null) {
  const s = snapshot;
  requireThat(s.state === "OPEN", "PR is not open");
  if (judgment) {
    requireThat(judgment.head === s.head, "judgment missing or stale");
    if (judgment.documentation === "намеренно недоступен")
      requireThat(judgment.documentationReason?.trim(), "documentation unavailability requires a reason");
  }
  requireThat(Array.isArray(s.checks), "check evidence unavailable");
  const onHead = latestChecksForHead(s.checks, s.head);
  const headNames = new Set(onHead.map(checkName));
  const required = requiredShipChecks(s, policy);
  let pendingReason = onHead.length || !required.length ? null : "checks not created on head";
  if (!s.checks.length) pendingReason = "checks not created on head";
  const pending = reason => { pendingReason ??= reason; };
  const successful = new Set(), pendingChecks = new Set();
  let acceptedFailure = false, excludedBotFailure = false;
  for (const check of s.checks) {
    if (check.head === s.head) continue;
    const name = checkName(check);
    if (greptileAppCheck(check) || ignoresGreptileCheck(name, s, policy) || isBotCheck(check, s, policy) || headNames.has(name)) continue;
    requireThat(false, `check ${name} belongs to an old head`);
  }
  for (const check of onHead) {
    const name = checkName(check);
    if (greptileAppCheck(check) || ignoresGreptileCheck(name, s, policy) || isBotCheck(check, s, policy)) {
      excludedBotFailure ||= !greenCheck(check); continue;
    }
    const pass = check.__typename === "CheckRun"
      ? check.status === "COMPLETED" && ["SUCCESS", "SKIPPED", "NEUTRAL"].includes(check.conclusion)
      : check.__typename === "StatusContext" && check.state === "SUCCESS";
    const nonBlocking = policy.nonBlockingChecks?.find(item => item.name === name && item.reason?.trim())
      || (required.length > 0 && !required.includes(name));
    const terminal = check.__typename === "CheckRun" ? check.status === "COMPLETED" : ["SUCCESS", "FAILURE", "ERROR"].includes(check.state);
    const awaiting = check.__typename === "CheckRun"
      ? ["QUEUED", "IN_PROGRESS", "WAITING", "PENDING", "REQUESTED"].includes(check.status)
      : check.__typename === "StatusContext" && ["PENDING", "EXPECTED"].includes(check.state);
    requireThat(pass || (nonBlocking && terminal) || awaiting, `check ${name} not green or accepted non-blocking`);
    if (awaiting) { pendingChecks.add(name); pending(`check ${name} pending on head`); }
    if (!pass && nonBlocking && terminal) acceptedFailure = true;
    if (pass) successful.add(name);
  }
  for (const name of required) {
    const present = onHead.some(c => checkName(c) === name && !greptileAppCheck(c));
    if (!present || pendingChecks.has(name)) {
      const ciPending = [...pendingChecks].some(check => !isBotCheck(check, s, policy));
      pending(!present && onHead.length > 0 && !ciPending
        ? `required check ${name} absent or pending (not among current CI checks on head)`
        : `required check ${name} absent or pending`);
    } else requireThat(successful.has(name), `required check ${name} not successful`);
  }
  requireThat(s.viewer && Array.isArray(s.reviews), "own review state unavailable");
  requireThat(!s.reviews.some(review => review.state === "PENDING" && review.user?.login === s.viewer), "unpublished own PENDING review");
  requireThat(!s.lateOwners?.length, `open owner remarks ${s.lateOwners?.join(', ')}; use pr-publications.mjs reply, or verify the fix with gate.mjs preflight`);
  const decisions = new Map();
  for (const review of [...s.reviews].sort((a, b) =>
    (Date.parse(a.submitted_at) || 0) - (Date.parse(b.submitted_at) || 0) || a.id - b.id)) {
    if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) continue;
    requireThat(review.user?.login && Number.isInteger(review.id), "review decision identity unavailable");
    decisions.set(review.user.login, review.state);
  }
  for (const [reviewer, decision] of decisions) requireThat(decision !== "CHANGES_REQUESTED", `outstanding changes requested by ${reviewer}`);
  if (judgment) {
    requireThat(Array.isArray(s.threads), "review thread/reply evidence missing");
    for (const thread of s.threads) {
      requireThat(thread.isResolved === true, `unresolved thread ${thread.id}`);
    }
    const byNode = new Map(s.inlineComments?.map(comment => [comment.node_id, comment]));
    if (Array.isArray(judgment.closures)) {
      for (const thread of s.threads) {
        if (verifiedBotFix) for (const { id, comment, head: origin, at } of urgentBotReplies(thread, byNode)) {
          requireThat(verifiedBotFix(id, comment.body, at, origin), `urgent Greptile thread ${thread.id} needs a reviewed fix`);
        }
        const closure = judgment.closures.find(item => item.threadId === thread.id);
        const reply = thread.comments?.find(comment => comment.id === closure?.replyId);
        requireThat(reply && thread.comments.indexOf(reply) > 0 && reply.publishedAt && reply.body?.trim() &&
          reply.pullRequestReview?.state !== "PENDING", `closure reply for ${thread.id} is not published`);
      }
    }
    if (Array.isArray(judgment.botRemarks)) {
      requireThat(Array.isArray(s.botComments), "outside-thread bot remarks not inspected");
      for (const comment of s.botComments) {
        const disposition = judgment.botRemarks.find(item => item.id === comment.id);
        requireThat(disposition && ["fixed", "rejected", "deferred", "informational"].includes(disposition.outcome) && disposition.evidence?.trim(), `unaddressed bot remark ${comment.id}`);
        requireThat(disposition.commentDigest === botRemarkDigest(comment), `bot remark ${comment.id} changed since disposition`);
        if (verifiedBotFix && greptileAuthor(comment.user) && urgentRemark(comment.body))
          requireThat(disposition.outcome === 'fixed' && verifiedBotFix(comment.id, comment.body, comment.updatedAt ?? comment.createdAt, comment.head, comment.observedHeads),
            `urgent Greptile remark ${comment.id} needs a reviewed fix`);
      }
    }
  }
  requireThat(s.mergeable !== "CONFLICTING" && !["DIRTY", "BEHIND", "DRAFT", "HAS_HOOKS"].includes(s.mergeStateStatus), "merge state is not clean");
  if (pendingReason && ["CLEAN", "UNSTABLE", "BLOCKED", "UNKNOWN"].includes(s.mergeStateStatus) &&
    ["MERGEABLE", "UNKNOWN"].includes(s.mergeable)) throw new ShipPending(pendingReason);
  if (s.mergeable === "UNKNOWN" || s.mergeStateStatus === "UNKNOWN") throw new ShipPending("mergeability pending (UNKNOWN)");
  requireThat(s.mergeable === "MERGEABLE" && (s.mergeStateStatus === "CLEAN" ||
    (s.mergeStateStatus === "UNSTABLE" && (acceptedFailure || excludedBotFailure))), "merge state is not clean");
  return "all ship conditions satisfied";
}
// Late remarks have their own per-comment disposition. Only early threads
// keep the existing requirement for a GitHub resolve and a published reply.
export function lateShipSnapshot(snapshot, data, { publications, receipt, hasWrite }) {
  const { remarks, replies } = lateRemarks({ ...data, snapshot }, {
    publications, forShip: true, hasWrite,
    fixed: remark => verifiesLateFix(receipt, remark, snapshot.head)
  });
  const late = new Set(remarks.map(remark => remark.id));
  const replyIds = new Set(replies.map(reply => reply.commentId));
  const closed = new Set(remarks.filter(remark => remark.closed).map(remark => remark.id));
  const keep = comment => !late.has(commentId(comment)) && !replyIds.has(commentId(comment));
  const threads = snapshot.threads.map(thread => ({ ...thread, rootCommentId: thread.rootCommentId ?? thread.comments?.[0]?.id, comments: thread.comments.filter(keep) }))
    .filter(thread => thread.comments.some(comment => !isShipReply(comment, snapshot.viewer)));
  return { ...snapshot, threads, reviews: snapshot.reviews.filter(review => review.state === "PENDING" || !closed.has(commentId(review))), botComments: snapshot.botComments.filter(keep),
    lateOwners: remarks.filter(remark => remark.source === 'owner' && !remark.closed).map(remark => remark.id),
    lateEvidence: remarks.map(({ id, textDigest, closed }) => ({ id, textDigest, closed })) };
}
export function advanceEvidence(previous, snapshot, now) {
  const fingerprint = digest(snapshot);
  requireThat(!previous || (Number.isFinite(previous.startedAt) && previous.startedAt <= now && Number.isFinite(previous.lastEventAt) && previous.lastEventAt <= now), "invalid evidence clock");
  return { head: snapshot.head, fingerprint, startedAt: previous?.startedAt ?? now,
    lastEventAt: previous?.head === snapshot.head && previous.fingerprint === fingerprint ? previous.lastEventAt : now };
}
export function shipPolicyAtBase(worktree, head, baseRef, base = null) {
  base ??= git(worktree, "merge-base", head, baseRef);
  const config = baseModelConfig(worktree, base);
  const mode = shipBotMode(config);
  return { botChecks: shipBotChecks(config), botUnavailable: null, ...(mode === null ? {} : { shipBotMode: mode }),
    ...(mode === 'own' ? { effectiveGreptileMode: greptileModeAtBase(mode, () => readBaseConfig(worktree, base, '.greptile/config.json')) } : {}) };
}
// Single-pass Ship gate: preflight and judgment are optional; respects host branch protection
// and latest check events for HEAD; no Greptile wait, quiet pause, or second checks polling loop.
export async function shipGateResult(request, { readSnapshot = readShipSnapshot, snapshot: providedSnapshot = null, proof: providedProof = null } = {}) {
  const preflight = request.preflight ?? null;
  if (preflight !== null) requireThat(preflight.collect === false, "ship requires preflight collect:false request");
  const head = preflight?.head ?? request.head;
  requireThat(/^[a-f0-9]{40}$/.test(head ?? ""), "ship requires preflight or head SHA");
  const target = request.targetVerification ?? null;
  if (target !== null) {
    requireThat(target && typeof target === "object" && target.head === head && target.exitCode === 0,
      "target verification failed or stale for this head");
  }
  const worktree = preflight?.worktree ?? request.worktree ?? null;
  const baseRef = preflight?.baseRef ?? request.baseRef ?? null;
  const trusted = preflight ? (pinnedShipPolicy(preflight) ?? shipPolicyAtBase(worktree, head, baseRef, preflight.modelRoutes?.base))
    : (worktree && baseRef ? shipPolicyAtBase(worktree, head, baseRef) : {});
  const policy = { ...trusted, ...(request.policy ?? {}) };
  if (trusted.effectiveGreptileMode) policy.shipBotMode = trusted.effectiveGreptileMode;
  const scope = { repo: request.repo, number: request.number, attempt: request.attempt ?? 1 };
  const snapshot = providedSnapshot ?? readSnapshot(request.repo, request.number, Date.now() + 120_000, null, { botChecks: policy.botChecks });
  requireThat(snapshot.head === head, `PR head moved: expected ${head}, found ${snapshot.head}`);
  const proof = providedProof ?? (preflight ? await verifyPreflight(preflight, snapshot) : null);
  const launch = preflight?.pins?.file ?? null;
  const shipGrants = preflight ? [...(preflight.workerWritableRoots ?? []), ...workerGrants(preflight.root)] : [];
  let judgment = null;
  if (request.judgmentFile === '/dev/stdin') {
    const stdinStat = fs.fstatSync(0);
    requireThat(stdinStat.isFIFO() || stdinStat.isSocket(), 'pipe the Ship judgment directly on stdin');
    judgment = JSON.parse(fs.readFileSync(0, 'utf8'));
  } else if (typeof request.judgmentFile === 'string' && request.judgmentFile.trim()) {
    judgment = readJson(shipGrants.length ? protectedInput(request.judgmentFile, 'judgmentFile', shipGrants) : request.judgmentFile);
  }
  const shipPublications = launch ? greenShipHistory({ root: preflight.root, issue: path.basename(path.dirname(launch)).replace(/-a[1-9]\d*$/, ''),
    attempt: scope.attempt, worktree: preflight.worktree, repo: request.repo, pr: request.number,
    grants: preflight.workerWritableRoots }) : [];
  const checked = shipPublications.length && proof ? readJson(proof.receipt.path).receipt : null;
  requireThat(!checked || digest(checked) === proof.receipt.digest, "review receipt changed while checking late remarks");
  const shipSnapshot = shipPublications.length ? lateShipSnapshot(snapshot, readPrPublications(request.repo, request.number, { includeReviews: true }), {
    publications: shipPublications, receipt: checked, hasWrite: writeAccess(request.repo)
  }) : snapshot;
  const prReport = shipReportFromPr({
    repo: request.repo, number: request.number, issue: request.issue ?? preflight?.issue ?? null,
    head: snapshot.head, snapshot: shipSnapshot, targetVerification: target, preflight: proof?.receipt ?? null,
  });
  if (typeof request.stateFile === 'string' && request.stateFile.trim()) {
    requireThat(path.isAbsolute(request.stateFile), "absolute evidence state file required");
    atomicJson(request.stateFile, {
      scope, head: snapshot.head, preflightReceipt: proof?.receipt ?? null, rules: snapshot.rules, report: prReport,
    });
  }
  try { evaluateShip(shipSnapshot, judgment, policy); }
  catch (error) { error.prReport = prReport; throw error; }
  const line = `PR ${request.repo}#${request.number} ready on ${snapshot.head}; ${prReport.checks.passed}/${prReport.checks.total} checks passed; merge=${prReport.mergeState}` +
    (proof ? `; preflight receipt: ${proof.receipt.path}` : '') +
    (target ? '; target verification: passed' : '');
  return { line, prReport };
}
export async function shipGate(request, io = {}) {
  return (await shipGateResult(request, io)).line;
}
async function main() {
  const [name, ...rest] = process.argv.slice(2);
  try {
    const args = flags(rest);
    if (name === "--help" || args.help) console.log(`Usage: gate.mjs start|preflight|ship --request <json>
start request: {worktree, branch, base, packRoot, skillsRoot, packVersion, sourceCommit, surfaceRevision}
  Generated dispatch adds {root,issue,attempt,risk,critical,pins:{file,digest}}; start verifies the active registered attempt and current pins before code.
  The orchestrator's locked pre-launch invocation uses --before-spawn true for the next unregistered attempt; worker invocation omits it.
preflight request: {product,collectionId,root,worktree,head,issue?,skillsRoot,risk,critical,baseRef,evidenceRoot,workerWritableRoots:[],pins?:{file,digest},modelRoutes?,prRemarks?:[{id,source:bot|ci|owner,file,line,title,body,urgent,head}],workerVerification?:{head,exitCode},collect,verification:{command,args}}
  prRemarks: remarks from the draft PR the worker fixed (scripts/ship-pr.mjs remarks); they enter the round as open findings and close only when the review verifies the fix.
  modelRoutes pins immutable base/configDigest/roles from resolveModelRoutes; overrides require pins.
  risk is the final approved/diff risk; critical is a concrete escalation reason or null.
  Pin every request field from dispatch. Orchestrator only: collect:true, outside worker sandboxes.
  Worker only: collect:false, reads <evidenceRoot>/<head>.json without creating files.
  Registered attempts require their dispatch pins in every collection request.
  Pending worker collection exits 2 with publishRequest; write exactly that request as the round request (delivery-state.mjs wait-round). Pass exits 0; refusal exits 1.
  Use ~/.mono/evidence/<product>/ outside EVERY worker-writable root,
  including worktree, orchestrator root and additional workerWritableRoots. Pin that list in dispatch.
  workerVerification: the worker's own run of the pinned full verification on this head; a receipt passes only with exitCode 0 on its head.
  collect:true runs the read-only review round first (reviewer and checker from different model families, both CLIs logged in by subscription),
  and records verification unrun (exitCode null); one gate-review-v3 receipt per collectionId.
  Pinned hostVerification (BASE orchestration.delivery.hostVerification): collect:true first runs the pinned verification in a clean checkout of the head
  outside the worker sandbox (log in <evidenceRoot>/verification/). Mono on macOS can pair green validate on that head with focused host tests.
  Releases still require full verification. Exit 0 passes in place of workerVerification, a red head spends no round.
  Hard limit, no exceptions: ${ROUND_LIMIT} strict rounds, then 1 recheck-only pass (recheck cannot open new blockers), then merge; anything remaining or new goes into one Triage issue. Fast path verifies fixes after one round per contract. First clean/clean-with-successors is final for its head; within the hard limit only an unsettled urgent remark, a red CI check, or an owner remark may open another round. The same head reuses its round; not-reviewed spends nothing.
  not-reviewed names review.cause: environment (every failed role attempt timed out, met a sleeping host, the network, a login still failing after its refresh, an overloaded model or a rate limit)
  or review (anything else, and older receipts); with host load at the start and end of the round and a sleep flag.
  Two or more in a row on a head: environment retries automatically through the collector after an escalating cooldown (5 min after the 2nd failure, 15 min after the 3rd, 60 min after the 4th+; gate keeps returning publishRequest and reviewRetry still cuts the streak immediately without a task change); review (or mixed) parks blocked until the cause is fixed (a code fix is a new head) or resumed with reviewRetry; never a task change.
  Refusals are receipts too: fix and request the next round, or park on a needs-decision:/blocked: line.
  The sandbox write boundary is the trust anchor: evidenceRoot is outside every worker grant, so receipts are not worker-writable.
ship request: {repo:"owner/repo", number:123, head:"<sha>", preflight?:<preflight collect:false request>, targetVerification?:{head,exitCode,command?}, stateFile?:"/absolute/file", judgmentFile?:"/absolute/file or /dev/stdin", policy?:{requiredChecks:[],nonBlockingChecks:[{name,reason}]}}
  Preflight and judgmentFile are optional: Ship accepts targeted verification and live PR status on HEAD without a collector receipt or prescribed review rounds.
  Checks evaluate the latest event per check name on HEAD, respecting GitHub branch protection and enforced rulesets without waiting for Greptile, quiet periods, or a second checks poll.`);
    else {
      requireThat(["start", "preflight", "ship"].includes(name), "unknown gate");
      const request = readJson(args.request);
      const reason = name === "start" ? startGate(request, { beforeSpawn: args['before-spawn'] === 'true' })
        : name === "preflight" ? await preflightGate(request, { fixScope: args["fix-scope"] }) : await shipGateResult(request);
      if (name === "preflight" && reason.publishRequest) {
        console.log(`gate preflight: pending: ${reason.publishRequest.collectionId}`);
        console.log(JSON.stringify(reason)); process.exitCode = 2;
      } else if (name === "ship") {
        console.log(`gate ship: pass: ${reason.line}`);
        console.log(JSON.stringify({ prReport: reason.prReport }));
      } else console.log(`gate ${name}: pass: ${reason}`);
    }
  } catch (error) {
    console.log(`gate ${name}: fail: ${error.message.replace(/\s+/g, " ")}`);
    process.exitCode = 1;
  }
}

if (isMain(import.meta.url)) {
  // Ship loads the PR reader which itself imports this gate. Finish module
  // evaluation first. The collector still awaits the entire preflight.
  if (process.argv[2] === "ship") void main();
  else await main();
}

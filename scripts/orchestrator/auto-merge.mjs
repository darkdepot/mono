#!/usr/bin/env node
// MONO-1101: automatic merge right after APPROVE / confirmed green Ship + green CI.
// Runs on the host inside collector.mjs (eliminating idle waits for orchestrator pickup
// and watch-workers.mjs) and as a direct CLI for any approved GitHub PR.
// Zero new gates, generous timeouts, respects control.halt, exact approved head, QA,
// unresolved review threads, and all hard lines. Never enables GitHub native --auto.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { REVIEW_PRODUCER, atomicJson, digest, isMain, readJson, shipBotChecks, stateRoot } from '../runtime.mjs';
import { configFile, deliveryConfig, packDefaults, productId, readBaseConfig, readGateConfig } from '../settings.mjs';
import {
  ShipPending,
  evaluateShip,
  isBotCheck,
  isReviewBot,
  latestChecksForHead,
  readShipSnapshot,
  requiredShipChecks,
  shipPolicyAtBase,
  verifyPreflight,
} from '../gate.mjs';
import { protectedInput, workerGrants } from '../decision-storage.mjs';
import { TESTER_LINES, qaDeliveryState, qaPublicationFields, qaPublicationPending, testerMode } from '../qa-gate.mjs';
import { isShipReply, recordGreenShip } from '../late-pr-remarks.mjs';
import { gh, ghJson, urgentRemark } from '../pr-publications.mjs';
import { requestFromAttempt, runDeploy } from '../deploy.mjs';
import { hasShipEvidence, normalizeShipBinding, shipBinding } from '../ship-certificate.mjs';
import { findShipReportFile } from '../delivery-state.mjs';
import { inFlight, readLedger } from '../review-rounds.mjs';
import { admitCollection, allowedFlags, commandFlags, confirmedShip, effectivePins, registryEntry } from './command-state.mjs';
import { enqueueIssueMerged, resolveOutboxRoot } from '../linear-sync.mjs';
import { extractIssueKey } from '../speed-report.mjs';
import { monoHome, productFolder } from '../mono-home.mjs';

const SHA40 = /^[a-f0-9]{40}$/;
export const AUTO_MERGE_POLL_CI_MS = 15_000;
export const AUTO_MERGE_POLL_QUEUE_MS = 15_000;
export const AUTO_MERGE_POLL_QA_MS = 30_000;
export const AUTO_MERGE_POLL_STOP_MS = 300_000;
export const AUTO_MERGE_DEFAULT_WAIT_SEC = 3600;

function isControlHalted(root) {
  if (!root) return false;
  try {
    return readJson(path.join(root, 'control.json'))?.halt === true;
  } catch {
    return false;
  }
}

export function autoMergeStateFile(root, issue, attempt) {
  return path.join(root, 'consumed', `${issue}-a${attempt}`, 'auto-merge.json');
}

function readAutoMergeState(file) {
  try {
    return readJson(file);
  } catch {
    return null;
  }
}

function appendAutoMergeLedger(root, payload, nowMs) {
  const ledgerFile = path.join(root, 'ledger.md');
  fs.mkdirSync(root, { recursive: true });
  const fd = fs.openSync(ledgerFile, 'a', 0o600);
  try {
    fs.writeSync(fd, `- ${new Date(nowMs).toISOString()} AUTO-MERGED ${JSON.stringify(payload)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function canAutoCloseRun(root, head) {
  try {
    const run = readJson(path.join(root, 'landing/deploy', `${head}.json`));
    return Boolean(
      run &&
      !run.closedAt &&
      SHA40.test(run.merge ?? '') &&
      !run.release &&
      Array.isArray(run.targets) &&
      run.targets.every(target => target?.recipe?.kind === 'pack' || target?.recipe?.kind === 'none'),
    );
  } catch {
    return false;
  }
}

const ACCEPTED_REVIEW_OUTCOMES = ['clean', 'clean-with-successors'];

function readProtectedJson(file, label, { root = null, grants = null } = {}) {
  const shipGrants = [
    ...(Array.isArray(grants) ? grants : []),
    ...(root ? workerGrants(root) : []),
  ];
  return readJson(shipGrants.length ? protectedInput(file, label, shipGrants) : file);
}

// Validate Mono's own gate-review-v3 passing receipt (either { receipt, checksum } envelope or bare receipt)
// for the exact current head SHA. A passing receipt for an older head never approves a newer head.
export function validateMonoReceipt(raw, head) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, approvedHead: null, reason: 'Mono review receipt missing or invalid' };
  }
  const hasEnvelope = Object.hasOwn(raw, 'receipt');
  const receipt = hasEnvelope ? raw.receipt : raw;
  if (hasEnvelope && typeof raw.checksum === 'string') {
    if (digest(receipt) !== raw.checksum) {
      return { ok: false, approvedHead: null, reason: 'Mono review receipt checksum mismatch' };
    }
  }
  if (receipt?.producer !== REVIEW_PRODUCER || !receipt.review) {
    return { ok: false, approvedHead: null, reason: 'missing Mono review receipt or old receipt format' };
  }
  if (!SHA40.test(receipt.head ?? '') || receipt.head !== head) {
    return {
      ok: false,
      approvedHead: null,
      reason: `Mono review receipt is stale: approved head ${receipt.head ?? 'unknown'} does not match current head ${head}`,
    };
  }
  if (!ACCEPTED_REVIEW_OUTCOMES.includes(receipt.review.outcome)) {
    return {
      ok: false,
      approvedHead: null,
      reason: `Mono review receipt did not pass on ${head}: outcome=${receipt.review.outcome ?? 'unknown'}`,
    };
  }
  if (receipt.consistency?.passed !== true || (receipt.consistency.error ?? null) !== null) {
    return {
      ok: false,
      approvedHead: null,
      reason: `Mono review receipt consistency failed: ${receipt.consistency?.error ?? 'no record'}`,
    };
  }
  if (
    receipt.verification &&
    receipt.verification.exitCode !== undefined &&
    receipt.verification.exitCode !== null &&
    receipt.verification.exitCode !== 0
  ) {
    return {
      ok: false,
      approvedHead: null,
      reason: `Mono review receipt verification failed on ${head} (exitCode=${receipt.verification.exitCode})`,
    };
  }
  return { ok: true, approvedHead: receipt.head, source: 'mono-receipt', reason: null };
}

// Resolve the approved head SHA for auto-merge:
// - Any GitHub CHANGES_REQUESTED from anyone ALWAYS blocks.
// - Primary Mono evidence: passing Mono review receipt (preflight proof, explicit receipt/receiptFile,
//   or evidenceRoot/<head>.json) or explicit head-bound Mono judgment.
// - Extra/standalone evidence: GitHub APPROVED review matching exact head (commit_id === head),
//   not required when Mono's own review receipt or judgment passes for the exact head.
// - Stale evidence (receipt, judgment, or GitHub APPROVED for older head A) never approves newer head B.
export async function approvedReviewHead(snapshot, head, approval = {}, io = {}) {
  const requireMonoReceipt = approval?.requireMonoReceipt === true;
  const decisions = new Map();
  if (snapshot !== null && snapshot !== undefined) {
    if (!Array.isArray(snapshot?.reviews)) {
      return { ok: false, approvedHead: null, source: null, reason: 'PR review evidence unavailable' };
    }
    for (const review of [...snapshot.reviews].sort((a, b) =>
      (Date.parse(a.submitted_at) || 0) - (Date.parse(b.submitted_at) || 0) || (a.id ?? 0) - (b.id ?? 0))) {
      if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) continue;
      const login = review.user?.login;
      if (!login) continue;
      decisions.set(login, {
        state: review.state,
        commitId: review.commit_id ?? review.commit?.oid ?? null,
      });
    }
    for (const [reviewer, decision] of decisions) {
      if (decision.state === 'CHANGES_REQUESTED') {
        return { ok: false, approvedHead: null, source: null, reason: `outstanding changes requested by ${reviewer}` };
      }
    }
  } else if (!requireMonoReceipt) {
    return { ok: false, approvedHead: null, source: null, reason: 'PR review evidence unavailable' };
  }

  const {
    preflight = null,
    preflightFile = null,
    receipt = null,
    receiptFile = null,
    evidenceRoot = null,
    judgment = null,
    judgmentFile = null,
    root = null,
    grants = null,
  } = approval;

  // 1. Mono preflight request (same gate verification path used to accept a round).
  let preflightReq = preflight;
  if (!preflightReq && typeof preflightFile === 'string' && preflightFile.trim()) {
    try {
      preflightReq = readJson(preflightFile);
    } catch (error) {
      return { ok: false, approvedHead: null, source: null, reason: `Mono preflight request unreadable: ${error.message}` };
    }
  }
  if (preflightReq && typeof preflightReq === 'object') {
    if (preflightReq.head !== head) {
      return {
        ok: false,
        approvedHead: null,
        source: null,
        reason: `Mono preflight request is stale: head ${preflightReq.head ?? 'unknown'} does not match current head ${head}`,
      };
    }
    try {
      const proof = await (io.verifyPreflight ?? verifyPreflight)({ ...preflightReq, collect: false }, snapshot);
      const provedHead = proof?.receipt?.head ?? preflightReq.head;
      if (!SHA40.test(provedHead ?? '') || provedHead !== head) {
        return {
          ok: false,
          approvedHead: null,
          source: null,
          reason: `Mono review receipt is stale: approved head ${provedHead ?? 'unknown'} does not match current head ${head}`,
        };
      }
      return { ok: true, approvedHead: provedHead, source: 'mono-preflight', reason: null };
    } catch (error) {
      return { ok: false, approvedHead: null, source: null, reason: `Mono review receipt not accepted: ${error.message}` };
    }
  }

  // 2. Direct Mono review receipt (object, explicit receiptFile, or evidenceRoot/<head>.json).
  if (receipt && typeof receipt === 'object') {
    return validateMonoReceipt(receipt, head);
  }
  if (typeof receiptFile === 'string' && receiptFile.trim()) {
    let loaded;
    try {
      loaded = readProtectedJson(receiptFile, 'Mono review receipt', { root, grants });
    } catch (error) {
      return { ok: false, approvedHead: null, source: null, reason: `Mono review receipt unreadable: ${error.message}` };
    }
    return validateMonoReceipt(loaded, head);
  }
  if (typeof evidenceRoot === 'string' && evidenceRoot.trim()) {
    const candidate = path.join(evidenceRoot, `${head}.json`);
    if (fs.existsSync(candidate)) {
      let loaded;
      try {
        loaded = readProtectedJson(candidate, 'Mono review receipt', { root, grants });
      } catch (error) {
        return { ok: false, approvedHead: null, source: null, reason: `Mono review receipt unreadable: ${error.message}` };
      }
      return validateMonoReceipt(loaded, head);
    }
    return {
      ok: false,
      approvedHead: null,
      source: null,
      missingReceipt: true,
      reason: `no Mono review receipt for head ${head} in ${evidenceRoot}`,
    };
  }
  if (requireMonoReceipt) {
    return {
      ok: false,
      approvedHead: null,
      source: null,
      missingReceipt: true,
      reason: `no Mono review receipt for head ${head}: evidenceRoot unavailable`,
    };
  }

  // 3. Explicit Mono judgment (object or judgmentFile) bound to the exact current head.
  const hasExplicitJudgment = Boolean((judgment && typeof judgment === 'object') || (typeof judgmentFile === 'string' && judgmentFile.trim()));
  if (hasExplicitJudgment) {
    let loaded;
    try {
      loaded = judgment && typeof judgment === 'object'
        ? judgment
        : readProtectedJson(judgmentFile, 'judgmentFile', { root, grants });
    } catch (error) {
      return { ok: false, approvedHead: null, source: null, reason: `judgment unreadable: ${error.message}` };
    }
    if (!SHA40.test(loaded?.head ?? '') || loaded.head !== head) {
      return {
        ok: false,
        approvedHead: null,
        source: null,
        reason: `Mono judgment is stale: approved head ${loaded?.head ?? 'unknown'} does not match current head ${head}`,
      };
    }
    return { ok: true, approvedHead: loaded.head, source: 'mono-judgment', reason: null };
  }

  // 4. Optional fallback: GitHub APPROVED review matching exact head (extra evidence when present).
  const approvals = [...decisions.values()].filter(decision => decision.state === 'APPROVED');
  if (!approvals.length) {
    return {
      ok: false,
      approvedHead: null,
      source: null,
      reason: `no approving Mono review receipt, judgment, or GitHub review for head ${head}`,
    };
  }
  const matching = approvals.find(decision => SHA40.test(decision.commitId ?? '') && decision.commitId === head);
  if (!matching) {
    const seen = [...new Set(approvals.map(decision => decision.commitId || 'unknown'))].join(', ');
    return {
      ok: false,
      approvedHead: null,
      source: null,
      reason: `approval is stale: approved commit ${seen} does not match current head ${head}`,
    };
  }
  return { ok: true, approvedHead: matching.commitId, source: 'github-review', reason: null };
}

const UNRESOLVED_THREAD_ERROR = /unresolved.*(?:review )?thread|(?:review threads?|conversations?|comments?).*resolved/i;
const LATE_REMARK_ERROR = /new remarks after Ship/i;
const BASE_BRANCH_POLICY_ERROR = /base branch policy prohibits the merge/i;
const prLinkOf = (repo, pr) => (repo && pr ? `https://github.com/${repo}/pull/${pr}` : null);

function isBlockingUnresolvedThread(thread, snapshot, policy = {}) {
  if (thread?.isResolved === true) return false;
  const botNames = [...new Set([...(policy.botChecks ?? []), ...packDefaults().reviewBots.recognized])];
  const checks = [...(snapshot?.checks ?? []), ...(snapshot?.ciHistory ?? []).flatMap(item => item.checks ?? [])];
  const rootAuthor = thread?.comments?.[0]?.author;
  if (!rootAuthor || !isReviewBot(rootAuthor, botNames, checks)) return true;
  return (thread.comments ?? []).some(comment =>
    comment?.pullRequestReview?.state !== 'PENDING' && !isShipReply(comment, snapshot?.viewer) &&
    (!comment?.author || !isReviewBot(comment.author, botNames, checks) || urgentRemark(comment?.body ?? '')),
  );
}

function unresolvedReviewThread(snapshot, policy = {}, { repo = null, pr = null, includeNonUrgentBots = false } = {}) {
  if (!Array.isArray(snapshot?.threads)) return { ok: false, reason: 'review thread evidence unavailable', openThreadIds: [] };
  const openThreads = snapshot.threads.filter(t => (includeNonUrgentBots ? t?.isResolved !== true : isBlockingUnresolvedThread(t, snapshot, policy)));
  if (!openThreads.length) return { ok: true, reason: null, openThreadIds: [] };
  const firstId = openThreads[0].id ?? 'unknown', link = prLinkOf(repo, pr);
  return { ok: false, threadId: firstId, openThreadIds: openThreads.map(t => t.id ?? 'unknown'), reason: `unresolved review thread ${firstId}${link ? ` (${link})` : ''}` };
}

function loadProductConfig({ config = null, configPath = null, worktree = null, head = null, baseRef = null }) {
  if (config && typeof config === 'object') return config;
  if (configPath) return readGateConfig(configPath);
  if (worktree) {
    const worktreeConfig = configFile(worktree);
    if (fs.existsSync(worktreeConfig)) return readGateConfig(worktreeConfig);
    if (baseRef && SHA40.test(head ?? '')) {
      try {
        const base = execFileSync('git', ['merge-base', head, baseRef], { cwd: worktree, encoding: 'utf8' }).trim();
        if (SHA40.test(base)) return readBaseConfig(worktree, base, undefined, null);
      } catch {}
    }
  }
  return null;
}

// When QA gates this task (qa.beforeMerge !== false with a recipe and a risky task that is not a release,
// or an explicit failed gate record on this head), require a passed QA result for the exact head.
export function verifyQaForAutoMerge(
  { config = null, configPath = null, worktree = null, head, baseRef = null, root = null, issue = null, ship = null, shipCertificate = null, pr = null, repo = null },
  io = {},
) {
  let productConfig;
  try {
    productConfig = loadProductConfig({ config, configPath, worktree, head, baseRef });
  } catch (error) {
    return { ok: false, blocked: true, state: 'failed', reason: `QA: unreadable product config: ${error.message}` };
  }
  if (!productConfig) return { ok: true, state: 'not-configured', reason: null };

  const effectiveRoot = root ?? (() => { try { return stateRoot(productConfig); } catch { return null; } })();
  // The owner's refusal also lifts a failure recorded before it.
  if (effectiveRoot && issue && productConfig.qa?.enabled !== false) {
    const gatePath = path.join(effectiveRoot, 'qa', issue, head, 'gate.json');
    if (fs.existsSync(gatePath)) {
      try {
        const gate = readJson(gatePath);
        if (gate?.head === head && gate.state === 'failed') {
          return { ok: false, blocked: true, state: 'failed', reason: gate.reason || `QA failed on head ${head}` };
        }
      } catch (error) {
        return { ok: false, blocked: true, state: 'failed', reason: `QA: unreadable gate.json: ${error.message}` };
      }
    }
  }

  let mode;
  try {
    mode = testerMode(productConfig, { root: effectiveRoot, issue, head });
  } catch (error) {
    return { ok: false, blocked: true, state: 'failed', reason: `QA: invalid config: ${error.message}` };
  }
  // Without a root and a task the recorded risk is unknown, so a connected product refuses instead of guessing.
  if (mode !== 'gate' && (mode !== 'no-risk' || (effectiveRoot && issue))) return { ok: true, state: 'not-connected', reason: TESTER_LINES[mode] ?? null };

  if (!effectiveRoot || !issue) {
    return {
      ok: false,
      blocked: true,
      state: 'missing',
      reason: `QA is configured for this product; passed QA result for exact head ${head} requires --root and --issue`,
    };
  }
  let resolvedShip;
  const shipSource = hasShipEvidence(ship)
    ? ship
    : shipCertificate
      ? { issue, head, certificate: shipCertificate }
      : pr != null
        ? { issue, head, pr, ...(repo ? { repo } : {}) }
        : null;
  if (shipSource) {
    try {
      resolvedShip = normalizeShipBinding(shipSource, {
        issue,
        head,
        ...(repo ? { repo } : {}),
        ...(pr != null ? { pr } : {}),
      });
    } catch (error) {
      return { ok: false, blocked: true, state: 'failed', reason: `QA: ${error.message}` };
    }
  }
  const qa = (io.qaDeliveryState ?? qaDeliveryState)({
    root: effectiveRoot,
    config: productConfig,
    issue,
    head,
    ...(resolvedShip ? { ship: resolvedShip } : {}),
  });
  if (qa.state === 'passed' || qa.state === 'not-connected') {
    return { ok: true, state: qa.state, reason: null, ...(qa.state === 'passed' ? { qa, effectiveRoot } : {}) };
  }
  if (qa.state === 'waiting') {
    return { ok: false, waiting: true, state: 'waiting', reason: qa.reason || `QA waiting on head ${head}` };
  }
  return { ok: false, blocked: true, state: 'failed', reason: qa.reason || `QA failed on head ${head}` };
}

function resolveJudgment({ judgment = null, judgmentFile = null, head, root = null, grants = null }) {
  if (judgment && typeof judgment === 'object') return judgment;
  if (typeof judgmentFile === 'string' && judgmentFile.trim()) {
    const shipGrants = [
      ...(Array.isArray(grants) ? grants : []),
      ...(root ? workerGrants(root) : []),
    ];
    return readJson(shipGrants.length ? protectedInput(judgmentFile, 'judgmentFile', shipGrants) : judgmentFile);
  }
  return { head };
}

function classifyMergeBlock(snapshot, head, policy = {}, { repo = null, pr = null, expectChecks = true, preMerge = false } = {}) {
  const link = prLinkOf(repo, pr), suffix = link ? ` (${link})` : '';
  if (!snapshot) return { kind: 'obstacle', reason: `PR snapshot unavailable${suffix}` };
  if (snapshot.state !== 'OPEN') return { kind: 'obstacle', reason: `PR is ${snapshot.state}${suffix}` };
  if (snapshot.head !== head) return { kind: 'obstacle', reason: `PR head moved to ${snapshot.head ?? 'unknown'}${suffix}` };
  if (snapshot.mergeable === 'CONFLICTING' || snapshot.mergeStateStatus === 'DIRTY') return { kind: 'obstacle', reason: `PR has merge conflicts${suffix}` };
  if (['BEHIND', 'DRAFT', 'HAS_HOOKS'].includes(snapshot.mergeStateStatus)) return { kind: 'obstacle', reason: `PR merge state ${snapshot.mergeStateStatus}${suffix}` };
  const decisions = new Map();
  for (const review of [...(snapshot.reviews ?? [])].sort((a, b) =>
    (Date.parse(a.submitted_at) || 0) - (Date.parse(b.submitted_at) || 0) || (a.id ?? 0) - (b.id ?? 0))) {
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) continue;
    if (review.user?.login) decisions.set(review.user.login, review.state);
  }
  for (const [reviewer, decision] of decisions) {
    if (decision === 'CHANGES_REQUESTED') return { kind: 'obstacle', reason: `outstanding changes requested by ${reviewer}${suffix}` };
  }
  const blockingThreads = unresolvedReviewThread(snapshot, policy, { repo, pr });
  if (!blockingThreads.ok) return { kind: 'thread', reason: blockingThreads.reason, openThreadIds: blockingThreads.openThreadIds };
  const onHead = latestChecksForHead(snapshot.checks ?? [], head);
  const required = requiredShipChecks(snapshot, policy);
  const checkName = check => check.name ?? check.context;
  const isPassing = check => check.__typename === 'StatusContext'
    ? check.state === 'SUCCESS'
    : check.status === 'COMPLETED' && ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(check.conclusion);
  const isPending = check => check.__typename === 'StatusContext'
    ? ['PENDING', 'EXPECTED'].includes(check.state)
    : ['QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING', 'REQUESTED'].includes(check.status);
  const isOptional = check => isBotCheck(check, snapshot, policy) || (required.length > 0 && !required.includes(checkName(check)));

  if (preMerge && expectChecks && onHead.length === 0) {
    return { kind: 'obstacle', reason: `PR checks unavailable after Ship${suffix}` };
  }
  let pendingFound = (!preMerge && onHead.length === 0) || snapshot.mergeable === 'UNKNOWN' || snapshot.mergeStateStatus === 'UNKNOWN', optionalPending = false;
  for (const check of onHead) {
    if (isOptional(check)) { optionalPending ||= isPending(check); continue; }
    if (isPending(check)) { pendingFound = true; continue; }
    if (!isPassing(check)) return { kind: 'obstacle', reason: `check ${checkName(check)} failed${suffix}` };
  }
  for (const name of required) {
    const matches = onHead.filter(check => checkName(check) === name && !isBotCheck(check, snapshot, policy));
    if (!matches.length || matches.some(isPending)) { pendingFound = true; continue; }
    if (!matches.some(isPassing)) return { kind: 'obstacle', reason: `required check ${name} failed${suffix}` };
  }
  if (pendingFound || (!preMerge && snapshot.mergeStateStatus === 'UNSTABLE' && optionalPending)) return { kind: 'pending', reason: null };
  if (snapshot.mergeStateStatus === 'BLOCKED') {
    const anyOpen = unresolvedReviewThread(snapshot, policy, { repo, pr, includeNonUrgentBots: true });
    return anyOpen.ok ? { kind: 'pending', reason: null } : { kind: 'thread', reason: `${anyOpen.reason} (blocked by GitHub branch rule)`, openThreadIds: anyOpen.openThreadIds };
  }
  if (snapshot.mergeStateStatus === 'CLEAN' || snapshot.mergeStateStatus === 'UNSTABLE') return { kind: 'clean', reason: null };
  return { kind: 'obstacle', reason: `merge state ${snapshot.mergeStateStatus ?? 'unknown'}${suffix}` };
}

function attemptEvidenceContext(entry, config, options = {}) {
  const pins = entry?.pins ? effectivePins(entry) : null;
  const evidenceRoot =
    pins?.evidenceRoot ??
    entry?.evidenceRoot ??
    options.evidenceRoot ??
    config?.orchestration?.dispatch?.evidenceRoot ??
    (() => {
      const slug = productId(config);
      return slug ? productFolder(path.join(monoHome(), 'evidence'), slug) : null;
    })();
  const grants = pins?.workerWritableRoots ?? entry?.workerWritableRoots ?? undefined;
  return { pins, evidenceRoot, grants };
}

function buildAutoReviewRound(entry, pins, head, ledger = []) {
  const usedOrdinals = ledger
    .map(item => {
      const match = new RegExp(`^preflight-collect:${head}:([1-9][0-9]*)$`).exec(item.admission?.collectionId ?? '');
      return match ? Number(match[1]) : 0;
    })
    .filter(n => n > 0);
  const nextN = (usedOrdinals.length ? Math.max(...usedOrdinals) : 0) + 1;
  return {
    issue: entry.issue,
    attempt: entry.attempt,
    request: {
      product: pins.product,
      root: pins.root,
      worktree: pins.worktree,
      head,
      collectionId: `preflight-collect:${head}:${nextN}`,
      packRoot: pins.packRoot,
      skillsRoot: pins.skillsRoot,
      baseRef: pins.baseRef,
      evidenceRoot: pins.evidenceRoot,
      modelRoutes: pins.modelRoutes,
      verification: pins.verification,
      risk: pins.risk,
      critical: pins.critical,
      workerWritableRoots: pins.workerWritableRoots,
      ...(pins.idea ? { idea: pins.idea } : {}),
      pins: entry.pins,
      collect: false,
    },
  };
}

function stampFromStat(stat) {
  return {
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
    mtimeNs: stat.mtimeNs.toString(),
    size: Number(stat.size),
  };
}

function sameStamp(a, b) {
  return Boolean(
    a && b &&
    typeof a.dev === 'string' && a.dev === b.dev &&
    typeof a.ino === 'string' && a.ino === b.ino &&
    typeof a.mtimeNs === 'string' && a.mtimeNs === b.mtimeNs &&
    Number.isFinite(a.size) && a.size === b.size,
  );
}

// Reads file JSON and captures (dev, ino, mtimeNs, size) from the exact same open file descriptor
// so cache metadata can never split across a concurrent overwrite of the report or config.
function readJsonWithStamp(file) {
  if (typeof file !== 'string' || !file) return null;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) return null;
    const data = JSON.parse(fs.readFileSync(fd, 'utf8'));
    return { data, stamp: stampFromStat(stat) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function statStampMatch(file, expected) {
  if (typeof file !== 'string' || !file || !expected) return false;
  try {
    const stat = fs.statSync(file, { bigint: true });
    return stat.isFile() && sameStamp(stampFromStat(stat), expected);
  } catch {
    return false;
  }
}

const TERMINAL_STATUSES = new Set(['closed', 'merged-awaiting-deploy']);
const WAITING_BACKOFF_STATUSES = new Set(['waiting-ci', 'waiting-qa', 'waiting-queue', 'awaiting-validation']);

function cachedAutoMergeAction(previous, nowMs) {
  if (!previous) return null;
  if (TERMINAL_STATUSES.has(previous.status)) {
    return { action: 'skip', reason: previous.status, state: previous };
  }
  if (previous.status === 'stopped') {
    if (previous.reviewBlocked !== true && Number.isFinite(previous.nextAt) && nowMs < previous.nextAt) {
      return { action: 'skip', reason: 'stopped', state: previous };
    }
    return null;
  }
  if (WAITING_BACKOFF_STATUSES.has(previous.status) && Number.isFinite(previous.nextAt) && nowMs < previous.nextAt) {
    return { action: 'wait', reason: previous.status, nextAt: previous.nextAt };
  }
  return null;
}

function normalizeStopText(text) {
  return String(text ?? '')
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/gi, '<ts>')
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '<ts>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<req>')
    .replace(/\b(?:x-github-request-id|request[_ -]?id|req[_ -]?id|trace[_ -]?id|correlation[_ -]?id)(?:\s*[:=]\s*|\s+)[^\s,;)]+/gi, '<req>')
    .replace(/\b[0-9a-f]{4}(?::[0-9a-f]{4,}){2,}\b/gi, '<req>')
    .replace(/(?<![A-Za-z0-9_\p{L}-])(?:\d+(?:\.\d+)?(?:ms|h|m|s|мс|ч|м|с))(?:\s*\d+(?:\.\d+)?(?:ms|h|m|s|мс|ч|м|с))*(?![A-Za-z0-9_\p{L}-])/giu, '<dur>')
    .replace(/:\s*([A-Za-z0-9_.-]+(?:\s*,\s*[A-Za-z0-9_.-]+)+)/g, (_, list) =>
      `: ${[...new Set(list.split(/\s*,\s*/))].sort().join(', ')}`)
    .replace(/\s+/g, ' ')
    .trim();
}

function stopNotificationKey(kind, reason, ids = null) {
  if (kind === 'thread' && Array.isArray(ids) && ids.length) {
    return `thread:${[...new Set(ids.map(id => String(id).trim()).filter(Boolean))].sort().join(',')}`;
  }
  if (kind === 'remarks') {
    const match = /new remarks after Ship:\s*([^;]+)/i.exec(String(reason ?? ''));
    if (match) {
      const sorted = [...new Set(match[1].split(',').map(s => s.trim()).filter(Boolean))].sort();
      if (sorted.length) return `remarks:${sorted.join(',')}`;
    }
  }
  return `${kind}:${normalizeStopText(reason)}`;
}

function legacyStopKind(previous) {
  if (previous?.threadsBlocked === true) return 'thread';
  if (previous?.remarksBlocked === true) return 'remarks';
  if (previous?.reviewBlocked === true) return 'review';
  return 'obstacle';
}

// Host-side automatic merge for a managed attempt (called by collector.mjs on every loop tick).
// Fast no-op when Ship is not green, control.halt is true, or delivery.autoMerge is false.
// MONO-1110: requires a passing Mono review receipt for the exact head via the shared approvedReviewHead
// check; when no receipt exists yet, admits/requests a review round instead of merging or stalling.
// Never uses GitHub native --auto: collector polls and re-checks halt, head, QA and threads right before merging.
export async function tryAutoMergeAttempt(options, io = {}) {
  const { root, issue, attempt } = options;
  const now = io.now ?? Date.now;
  const nowMs = now();
  const pollCiMs = io.pollCiMs ?? AUTO_MERGE_POLL_CI_MS;
  const pollQueueMs = io.pollQueueMs ?? AUTO_MERGE_POLL_QUEUE_MS;
  const pollQaMs = io.pollQaMs ?? AUTO_MERGE_POLL_QA_MS;
  const pollStopMs = io.pollThreadsMs ?? AUTO_MERGE_POLL_STOP_MS;

  if (isControlHalted(root)) return { action: 'skip', reason: 'halted' };

  // Fast path: check auto-merge.json closed/stopped/nextAt BEFORE reading workers.json, ledger,
  // or pins.json, verifying shipFile's (dev, ino, mtimeNs, size) AND report HEAD from the same fd.
  // Any HEAD change immediately invalidates the cache and falls through to re-evaluate the new HEAD.
  const stateFile = autoMergeStateFile(root, issue, attempt);
  const previous = readAutoMergeState(stateFile);
  if (previous && SHA40.test(previous.head ?? '') && previous.shipStamp?.head === previous.head) {
    const fastAction = cachedAutoMergeAction(previous, nowMs);
    if (fastAction) {
      const currentShip = readJsonWithStamp(previous.shipFile);
      const currentShipHead = typeof currentShip?.data?.head === 'string' ? currentShip.data.head : null;
      if (currentShip &&
          currentShipHead === previous.head &&
          sameStamp(currentShip.stamp, previous.shipStamp) &&
          (!previous.configFile || statStampMatch(previous.configFile, previous.configStamp))) {
        return fastAction;
      }
    }
  }

  let entry;
  try {
    entry = registryEntry(root, issue, attempt);
  } catch {
    return { action: 'skip', reason: 'not-registered' };
  }
  const shipFile = findShipReportFile(root, entry);
  if (!shipFile) return { action: 'skip', reason: 'no-ship-report' };
  const shipSnap = readJsonWithStamp(shipFile);

  let confirmed;
  try {
    ({ report: confirmed } = confirmedShip(root, entry));
  } catch (error) {
    if (/has no result yet/.test(error?.message ?? '')) {
      return { action: 'wait', reason: 'waiting-review', detail: error.message };
    }
    return { action: 'skip', reason: 'not-green' };
  }

  let request;
  try {
    request = requestFromAttempt({
      root,
      issue,
      attempt,
      config: options.config,
      repo: options.repo,
    });
  } catch (error) {
    return { action: 'skip', reason: `deploy-context-unavailable: ${error.message}` };
  }

  let config;
  try {
    config = readGateConfig(request.config);
  } catch (error) {
    return { action: 'skip', reason: `config-unreadable: ${error.message}` };
  }
  if (deliveryConfig(config).autoMerge === false) {
    return { action: 'skip', reason: 'disabled' };
  }

  if (previous?.head === request.head) {
    const cachedAction = cachedAutoMergeAction(previous, nowMs);
    if (cachedAction) return cachedAction;
  }

  let evidenceCtx;
  try {
    evidenceCtx = attemptEvidenceContext(entry, config, options);
  } catch (error) {
    return { action: 'skip', reason: `evidence-context-unavailable: ${error.message}` };
  }
  const { pins, evidenceRoot, grants } = evidenceCtx;

  const binding = shipBinding(
    { issue, head: request.head, certificate: request.certificate, pr: request.pr, prReport: request.prReport, repo: request.repo },
    request.repo,
  );
  const shipStamp = shipSnap?.data?.head === request.head
    ? { ...shipSnap.stamp, head: request.head }
    : null;
  const configFile = typeof request.config === 'string' ? request.config : null;
  const configStamp = configFile ? (readJsonWithStamp(configFile)?.stamp ?? null) : null;
  const expectChecks = Number(request.prReport?.checks?.total ?? 0) > 0;
  const priorNotified = previous?.head === request.head
    ? (Array.isArray(previous.notifiedStops)
      ? previous.notifiedStops.filter(item => typeof item === 'string')
      : previous.status === 'stopped' && typeof previous.reason === 'string'
        ? [stopNotificationKey(legacyStopKind(previous), previous.reason, previous.openThreadIds)]
        : [])
    : [];
  const EPHEMERAL_STATUSES = new Set(['waiting-ci', 'waiting-qa', 'waiting-queue', 'waiting-review', 'awaiting-validation']);
  const saveState = next => {
    const savedAtMs = now();
    const keepNotified = !TERMINAL_STATUSES.has(next?.status) && !Object.hasOwn(next ?? {}, 'notifiedStops') && priorNotified.length;
    const record = {
      issue,
      attempt,
      repo: request.repo,
      pr: binding.pr,
      head: request.head,
      shipFile,
      ...(shipStamp ? { shipStamp } : {}),
      ...(configFile ? { configFile } : {}),
      ...(configStamp ? { configStamp } : {}),
      updatedAt: new Date(savedAtMs).toISOString(),
      ...(keepNotified ? { notifiedStops: priorNotified } : {}),
      ...next,
    };
    atomicJson(stateFile, record, { durable: !EPHEMERAL_STATUSES.has(next?.status) });
    return record;
  };
  const stopWithBackoff = (reason, kind = 'obstacle', extra = {}, ids = null) => {
    const key = stopNotificationKey(kind, reason, ids);
    const alreadyNotified = priorNotified.includes(key);
    const notifiedStops = alreadyNotified ? priorNotified : [...priorNotified, key];
    const saved = saveState({ status: 'stopped', ...extra, reason, notifiedStops, nextAt: now() + pollStopMs });
    return alreadyNotified
      ? { action: 'skip', reason: 'stopped', state: saved }
      : { action: 'stopped', reason };
  };
  const threadStop = (reason, openThreadIds) => stopWithBackoff(
    reason,
    'thread',
    { threadsBlocked: true, ...(openThreadIds?.length ? { openThreadIds } : {}) },
    openThreadIds,
  );
  const handleBlock = (state, fallback) => {
    if (state.kind === 'pending' || state.kind === 'clean') {
      const detail = fallback ?? state.reason ?? 'checks or merge state pending';
      saveState({ status: 'waiting-ci', reason: detail, nextAt: now() + pollCiMs });
      return { action: 'wait', reason: 'waiting-ci', detail };
    }
    if (state.kind === 'thread') return threadStop(state.reason, state.openThreadIds);
    return stopWithBackoff(state.reason ?? fallback ?? 'merge blocked');
  };
  if (previous?.head === request.head && previous.status === 'stopped' && previous.threadsBlocked === true) {
    const botChecks = shipBotChecks(config);
    try {
      const snapshot = (io.readShipSnapshot ?? ((r, n) => readShipSnapshot(r, n, now() + 120_000, null, { botChecks })))(request.repo, binding.pr);
      const state = classifyMergeBlock(snapshot, request.head, { botChecks }, { repo: request.repo, pr: binding.pr, expectChecks, preMerge: true });
      if (state.kind === 'thread') return threadStop(state.reason, state.openThreadIds);
    } catch {
      return threadStop(previous.reason, previous.openThreadIds);
    }
  }

  // MONO-1110: require the same passing Mono review receipt for the exact head as autoMergePr.
  const approval = await (io.approvedReviewHead ?? approvedReviewHead)(
    null,
    request.head,
    { evidenceRoot, root, grants, requireMonoReceipt: true },
    io,
  );
  if (!approval.ok || approval.approvedHead !== request.head) {
    const reason = approval.reason ?? `approved head ${approval.approvedHead ?? 'unknown'} !== ${request.head}`;
    if (previous?.head === request.head && previous.status === 'stopped' && previous.reviewBlocked === true) {
      return { action: 'skip', reason: 'stopped', state: previous };
    }
    const reviewStop = detail => {
      saveState({ status: 'stopped', reviewBlocked: true, reason: detail });
      return { action: 'stopped', reason: detail };
    };
    let ledger = [];
    try {
      ledger = readLedger(root, issue, attempt);
    } catch (error) {
      return reviewStop(`${reason}; round ledger unreadable: ${error.message}`);
    }
    const open = inFlight(ledger);
    if (open.length) {
      const collectionId = open[0].admission.collectionId;
      saveState({ status: 'waiting-review', reason, collectionId });
      return { action: 'wait', reason: 'waiting-review', detail: reason, collectionId };
    }
    const priorForHead = ledger.filter(item => item.admission?.request?.head === request.head);
    if (approval.missingReceipt === true && priorForHead.length === 0) {
      if (io.requestReviewRound) {
        try {
          const requested = await io.requestReviewRound({ root, issue, attempt, entry, pins, head: request.head, ledger });
          if (requested?.requested !== false) {
            const collectionId = requested?.collectionId ?? null;
            saveState({ status: 'waiting-review', reason, ...(collectionId ? { collectionId } : {}) });
            return { action: 'review-requested', reason, ...(collectionId ? { collectionId } : {}) };
          }
        } catch (error) {
          return reviewStop(`${reason}; review round request failed: ${error.message}`);
        }
      } else if (pins && entry.pins) {
        const round = buildAutoReviewRound(entry, pins, request.head, ledger);
        try {
          const admitted = await (io.admitCollection ?? admitCollection)(root, round, path.dirname(shipFile));
          if (admitted.refusal !== null && admitted.refusal !== undefined) {
            return reviewStop(`${reason}; review round refused: ${admitted.refusal}`);
          }
          const collectionId = admitted.admission.collectionId;
          saveState({ status: 'waiting-review', reason, collectionId });
          return { action: 'review-requested', reason, collectionId };
        } catch (error) {
          return reviewStop(`${reason}; review round admission failed: ${error.message}`);
        }
      }
    }
    return reviewStop(reason);
  }

  // Record green Ship publication directly on the host so merge never waits for watch-workers.mjs.
  try {
    (io.recordGreenShip ?? recordGreenShip)({ root, worktree: entry.worktree, grants }, confirmed);
  } catch (error) {
    return { action: 'skip', reason: `green-ship-record-failed: ${error.message}` };
  }

  // Re-check control.halt right before invoking deploy merge.
  if (isControlHalted(root)) return { action: 'skip', reason: 'halted' };

  const deployFn = io.runDeploy ?? runDeploy;
  let lastBlock = null;

  try {
    const mergeRequest = {
      ...request,
      waitLanding: false,
      afk: true,
      checkSnapshot: (snapshot, bots) => {
        const state = classifyMergeBlock(snapshot, request.head, { botChecks: bots }, { repo: request.repo, pr: binding.pr, expectChecks, preMerge: true });
        lastBlock = state;
        return state.kind === 'clean' ? null : state;
      },
    };
    const merged = await deployFn('merge', mergeRequest, io.clock);
    if (merged?.state === 'merged' || merged?.state === 'waiting-validation') {
      const alreadyLogged = previous?.head === request.head && SHA40.test(previous?.merge ?? '');
      if (!alreadyLogged) {
        appendAutoMergeLedger(root, {
          repo: request.repo,
          issue,
          attempt,
          pr: binding.pr,
          head: request.head,
          mergeSha: merged.merge,
        }, nowMs);
      }
      // Single merge = single outbox record: runDeploy('merge') writes issue-merged; only honor explicit test hooks here.
      if (io.issueMerged) {
        try {
          await io.issueMerged({
            issueKey: issue,
            root,
            config,
            configPath: request.config,
            repo: request.repo,
            pr: binding.pr,
            mergeSha: merged.merge,
            nowMs,
          });
        } catch (error) {
          console.error(`linear-sync: warning: issueMerged(${issue}) failed: ${error?.message ?? error}`);
        }
      }
      const pubFieldsOf = source => {
        const list = source?.publicationPending ?? source?.qa?.publicationPending;
        if (Array.isArray(list) && list.length) return qaPublicationFields(list);
        return source?.qaPublicationPending ? { qaPublicationPending: source.qaPublicationPending } : {};
      };
      const mergedPub = pubFieldsOf(merged);
      if (merged.closed === true) {
        saveState({ status: 'closed', merge: merged.merge, outcome: merged.outcome ?? null });
        return { action: 'merged', closed: true, merge: merged.merge, outcome: merged.outcome ?? null, ...mergedPub };
      }
      const autoCloseable = io.canAutoCloseRun ? io.canAutoCloseRun(root, request.head, merged) : canAutoCloseRun(root, request.head);
      if (merged.state === 'merged' && autoCloseable) {
        const closed = await deployFn('outcome', request, io.clock);
        const closedPub = pubFieldsOf(closed);
        const effectivePub = Object.keys(closedPub).length ? closedPub : (closed?.qa ? {} : mergedPub);
        saveState({ status: 'closed', merge: merged.merge, outcome: closed?.outcome ?? null });
        return { action: 'merged', closed: true, merge: merged.merge, outcome: closed?.outcome ?? null, ...effectivePub };
      }
      if (merged.state === 'waiting-validation' && autoCloseable) {
        saveState({ status: 'awaiting-validation', merge: merged.merge, nextAt: now() + pollCiMs });
        return { action: 'merged', closed: false, awaitingValidation: true, merge: merged.merge, ...mergedPub };
      }
      saveState({ status: 'merged-awaiting-deploy', merge: merged.merge, targets: merged.targets ?? [] });
      return { action: 'merged', closed: false, merge: merged.merge, targets: merged.targets ?? [], ...mergedPub };
    }
    if (merged?.state === 'blocked' && merged.block) return handleBlock(merged.block, merged.reason);
    if (merged?.state === 'blocked' && merged.qa === 'waiting') {
      saveState({ status: 'waiting-qa', reason: merged.reason ?? 'waiting QA', nextAt: now() + pollQaMs });
      return { action: 'wait', reason: 'waiting-qa', detail: merged.reason };
    }
    if (merged?.state === 'blocked' && /^PR file list (?:unavailable|incomplete)\b/i.test(merged.reason ?? '')) {
      saveState({ status: 'waiting-queue', reason: merged.reason, nextAt: now() + pollQueueMs });
      return { action: 'wait', reason: 'waiting-queue', detail: merged.reason };
    }
    if (merged?.state === 'waiting-remarks') {
      saveState({ status: 'waiting-queue', reason: merged.reason ?? 'waiting remarks read', nextAt: now() + pollQueueMs });
      return { action: 'wait', reason: 'waiting-remarks', detail: merged.reason };
    }
    const reason = merged?.reason ?? `merge returned ${merged?.state ?? 'unknown'}`;
    return stopWithBackoff(reason);
  } catch (error) {
    const message = String(error?.message ?? error);
    if (/control\.halt is true/i.test(message)) {
      return { action: 'skip', reason: 'halted' };
    }
    if (/another deploy run is open|operation locked|waiting-remarks|final PR remarks read failed/i.test(message)) {
      saveState({ status: 'waiting-queue', reason: message, nextAt: now() + pollQueueMs });
      return { action: 'wait', reason: 'waiting-queue', detail: message };
    }
    if (/landing tip validation unfinished/i.test(message)) {
      saveState({ status: 'waiting-ci', reason: message, nextAt: now() + pollCiMs });
      return { action: 'wait', reason: 'waiting-ci', detail: message };
    }
    if (
      !/^deploy:\s/i.test(message) &&
      /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|connection reset|TLS handshake timeout|error connecting to|context deadline exceeded|Client\.Timeout|i\/o timeout|HTTP 50[0234]|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)\b/i.test(message)
    ) {
      saveState({ status: 'waiting-queue', reason: message, nextAt: now() + pollQueueMs });
      return { action: 'wait', reason: 'waiting-queue', detail: message };
    }
    if (LATE_REMARK_ERROR.test(message)) {
      return stopWithBackoff(message, 'remarks', { remarksBlocked: true });
    }
    if (UNRESOLVED_THREAD_ERROR.test(message)) {
      const link = prLinkOf(request.repo, binding.pr);
      const reason = link && !message.includes(link) ? `${message} (${link})` : message;
      return threadStop(reason);
    }
    if (/checks unfinished or red|merge state is not clean|base branch policy prohibits the merge/i.test(message)) {
      let state = lastBlock;
      if (!state || BASE_BRANCH_POLICY_ERROR.test(message)) {
        const botChecks = shipBotChecks(config);
        try {
          const snapshot = (io.readShipSnapshot ?? ((r, n) => readShipSnapshot(r, n, now() + 120_000, null, { botChecks })))(request.repo, binding.pr);
          state = classifyMergeBlock(snapshot, request.head, { botChecks }, { repo: request.repo, pr: binding.pr, expectChecks });
        } catch {
          saveState({ status: 'waiting-ci', reason: message, nextAt: now() + pollCiMs });
          return { action: 'wait', reason: 'waiting-ci', detail: message };
        }
      }
      return handleBlock(state, message);
    }
    return stopWithBackoff(message);
  }
}

// Direct auto-merge for an approved + green GitHub PR (standalone, Workbench, or `ship-pr.mjs ready --auto-merge`).
// Never uses GitHub native --auto; always requires:
//  - control.halt !== true (re-checked right before merge)
//  - passing Mono review receipt or explicit judgment for the exact head (or optional GitHub APPROVED for exact head),
//    with zero GitHub CHANGES_REQUESTED; that approved SHA is passed as --match-head-commit
//  - zero unresolved review threads + real non-null judgment passed to evaluateShip
//  - passed QA result for the exact head when QA is configured for the product
export async function autoMergePr(
  {
    repo,
    pr,
    head,
    root = null,
    issue = null,
    worktree = null,
    baseRef = null,
    config = null,
    configPath = null,
    preflight = null,
    preflightFile = null,
    receipt = null,
    receiptFile = null,
    evidenceRoot = null,
    judgment = null,
    judgmentFile = null,
    grants = null,
    shipCertificate = null,
    policy = {},
    wait = false,
    waitSec = AUTO_MERGE_DEFAULT_WAIT_SEC,
    pollMs = AUTO_MERGE_POLL_CI_MS,
  },
  io = {},
) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? '') || !Number.isInteger(pr) || pr <= 0 || !SHA40.test(head ?? '')) {
    throw new Error('auto-merge pr requires valid --repo OWNER/REPO, --pr N and 40-char --head SHA');
  }
  const now = io.now ?? Date.now;
  const sleep = io.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const trusted = worktree && baseRef ? shipPolicyAtBase(worktree, head, baseRef) : {};
  const effectivePolicy = { ...trusted, ...policy };
  if (trusted.effectiveGreptileMode) effectivePolicy.shipBotMode = trusted.effectiveGreptileMode;
  const readSnapshot = io.readShipSnapshot ?? ((r, n) => readShipSnapshot(r, n, now() + 120_000, null, { botChecks: effectivePolicy.botChecks }));
  const execGh = io.gh ?? gh;
  const execGhJson = io.ghJson ?? ghJson;
  const approvalContext = { preflight, preflightFile, receipt, receiptFile, evidenceRoot, judgment, judgmentFile, root, grants };

  const startedMs = now();
  const deadlineMs = startedMs + Math.max(1, Number(waitSec) || AUTO_MERGE_DEFAULT_WAIT_SEC) * 1000;

  while (true) {
    if (isControlHalted(root)) {
      return { merged: false, halted: true, head, reason: 'control.halt is true; auto-merge skipped' };
    }
    let snapshot;
    try {
      snapshot = await readSnapshot(repo, pr);
    } catch (error) {
      if (wait && now() < deadlineMs) {
        await sleep(Math.min(pollMs, Math.max(0, deadlineMs - now())));
        continue;
      }
      throw error;
    }
    if (snapshot.state === 'MERGED') {
      return { merged: true, alreadyMerged: true, head: snapshot.head };
    }
    if (snapshot.state !== 'OPEN') {
      return { merged: false, blocked: true, head: snapshot.head, reason: `PR #${pr} is ${snapshot.state}` };
    }
    if (snapshot.head !== head) {
      return { merged: false, blocked: true, head: snapshot.head, reason: `PR head moved: expected ${head}, found ${snapshot.head}` };
    }

    // 1. Require Mono passing review receipt or judgment for exact head (optional GitHub APPROVED counts too; CHANGES_REQUESTED always blocks).
    const approval = await approvedReviewHead(snapshot, head, approvalContext, io);
    if (!approval.ok) {
      return { merged: false, blocked: true, head, reason: approval.reason };
    }

    // 2. Require zero blocking unresolved review threads on the head (non-urgent bot threads do not block).
    const threadsCheck = unresolvedReviewThread(snapshot, effectivePolicy, { repo, pr });
    if (!threadsCheck.ok) {
      return { merged: false, blocked: true, head, reason: threadsCheck.reason };
    }

    // 3. Always read and pass a real judgment (never null) into evaluateShip.
    let resolvedJudgment;
    try {
      resolvedJudgment = resolveJudgment({ judgment, judgmentFile, head: approval.approvedHead, root, grants });
    } catch (error) {
      return { merged: false, blocked: true, head, reason: `judgment unreadable: ${error.message}` };
    }

    const shipSnapshot = Array.isArray(snapshot.threads)
      ? { ...snapshot, threads: snapshot.threads.filter(thread => thread?.isResolved === true || isBlockingUnresolvedThread(thread, snapshot, effectivePolicy)) }
      : snapshot;
    let pendingReason = null;
    try {
      evaluateShip(shipSnapshot, resolvedJudgment, effectivePolicy);
    } catch (error) {
      if (error instanceof ShipPending) {
        pendingReason = error.message;
      } else {
        const state = classifyMergeBlock(snapshot, head, effectivePolicy, { repo, pr });
        if (state.kind === 'pending') {
          pendingReason = error.message;
        } else if (state.kind === 'thread') {
          return { merged: false, blocked: true, head, reason: state.reason };
        } else {
          return { merged: false, blocked: true, head, reason: error.message };
        }
      }
    }

    // 4. Require passed QA for the exact head whenever QA gates this task.
    const qaShip = issue ? (shipCertificate ? { issue, head: approval.approvedHead, certificate: shipCertificate } : { issue, head: approval.approvedHead, pr, repo }) : null;
    const qaCheck = verifyQaForAutoMerge(
      { config, configPath, worktree, head: approval.approvedHead, baseRef, root, issue, ship: qaShip, pr, repo },
      io,
    );
    if (!qaCheck.ok) {
      if (qaCheck.waiting) {
        pendingReason ??= qaCheck.reason;
      } else {
        return { merged: false, blocked: true, qa: qaCheck.state, head, reason: qaCheck.reason };
      }
    }

    if (!pendingReason) {
      // Re-check control.halt, approved head, threads, and QA right before calling gh pr merge.
      if (isControlHalted(root)) {
        return { merged: false, halted: true, head, reason: 'control.halt is true; auto-merge skipped' };
      }
      const finalApproval = await approvedReviewHead(snapshot, head, approvalContext, io);
      if (!finalApproval.ok || snapshot.head !== finalApproval.approvedHead) {
        return { merged: false, blocked: true, head, reason: finalApproval.reason ?? `approved head ${finalApproval.approvedHead} !== ${snapshot.head}` };
      }
      const finalQaShip = issue ? (shipCertificate ? { issue, head: finalApproval.approvedHead, certificate: shipCertificate } : { issue, head: finalApproval.approvedHead, pr, repo }) : null;
      const finalQa = verifyQaForAutoMerge(
        { config, configPath, worktree, head: finalApproval.approvedHead, baseRef, root, issue, ship: finalQaShip, pr, repo },
        io,
      );
      if (!finalQa.ok) {
        return { merged: false, blocked: !finalQa.waiting, pending: Boolean(finalQa.waiting), qa: finalQa.state, head, reason: finalQa.reason };
      }
      const finalThreads = unresolvedReviewThread(snapshot, effectivePolicy, { repo, pr });
      if (!finalThreads.ok) {
        return { merged: false, blocked: true, head, reason: finalThreads.reason };
      }
      try {
        execGh('pr', 'merge', String(pr), '--repo', repo, '--squash', '--match-head-commit', finalApproval.approvedHead);
      } catch (error) {
        const detail = (error?.stderr?.toString().trim() || error?.message || '').replace(/\s+/g, ' ');
        if (UNRESOLVED_THREAD_ERROR.test(detail)) {
          const link = prLinkOf(repo, pr);
          return { merged: false, blocked: true, head, reason: `unresolved review thread${link ? ` (${link})` : ''}: ${detail}` };
        }
        if (BASE_BRANCH_POLICY_ERROR.test(detail)) {
          let fresh;
          try { fresh = await readSnapshot(repo, pr); } catch {
            if (wait && now() < deadlineMs) {
              await sleep(Math.min(pollMs, Math.max(0, deadlineMs - now())));
              continue;
            }
            throw error;
          }
          const state = classifyMergeBlock(fresh, head, effectivePolicy, { repo, pr });
          if (state.kind === 'pending' || state.kind === 'clean') {
            if (!wait || now() >= deadlineMs) return { merged: false, pending: true, head, reason: detail };
            await sleep(Math.min(pollMs, Math.max(0, deadlineMs - now())));
            continue;
          }
          return { merged: false, blocked: true, head, reason: state.reason ?? detail };
        }
        throw error;
      }
      let mergeCommitSha = null;
      let prData = null;
      try {
        prData = execGhJson('api', `repos/${repo}/pulls/${pr}`);
        mergeCommitSha = prData?.merge_commit_sha ?? null;
      } catch {}
      const mergedIssueKey = issue
        ?? extractIssueKey(snapshot?.headRefName)
        ?? extractIssueKey(snapshot?.title)
        ?? extractIssueKey(prData?.head?.ref)
        ?? extractIssueKey(prData?.title);
      if (mergedIssueKey) {
        try {
          const outboxRoot = resolveOutboxRoot({ root, preflight, preflightFile });
          if (io.issueMerged) {
            await io.issueMerged({
              issueKey: mergedIssueKey,
              root: outboxRoot,
              config,
              configPath,
              repo,
              pr,
              mergeSha: mergeCommitSha,
              nowMs: now(),
            });
          } else {
            enqueueIssueMerged({
              issueKey: mergedIssueKey,
              root: outboxRoot,
              preflight,
              preflightFile,
              repo,
              pr,
              prUrl: prData?.html_url ?? null,
              mergeSha: mergeCommitSha,
              summary: prData?.title ?? snapshot?.title ?? null,
              nowMs: now(),
            });
          }
        } catch (error) {
          console.error(`linear-sync: warning: issueMerged(${mergedIssueKey}) failed: ${error?.message ?? error}`);
        }
      }
      const gateRoot = finalQa.effectiveRoot ?? root, gateIssue = issue ?? mergedIssueKey;
      const pending = !io.qaDeliveryState && finalQa.state === 'passed' && gateRoot && gateIssue
        ? qaPublicationPending({ root: gateRoot, issue: gateIssue, head: finalApproval.approvedHead })
        : (finalQa.qa?.publicationPending ?? []);
      return { merged: true, head: finalApproval.approvedHead, approvalSource: finalApproval.source, ...(finalQa.state === 'not-connected' && finalQa.reason ? { tester: finalQa.reason } : {}), ...qaPublicationFields(pending), ...(mergeCommitSha ? { mergeCommitSha } : {}) };
    }

    // Never enable GitHub native --auto: caller/collector polls and re-checks control.halt, head, QA, and threads.
    if (!wait || now() >= deadlineMs) {
      return { merged: false, pending: true, head, reason: pendingReason };
    }
    await sleep(Math.min(pollMs, Math.max(0, deadlineMs - now())));
  }
}

const USAGE = `Usage:
  auto-merge.mjs attempt --root DIR --issue KEY --attempt N [--config FILE] [--repo OWNER/REPO]
  auto-merge.mjs pr --repo OWNER/REPO --pr N --head SHA [--preflight FILE | --receipt FILE | --evidence-root DIR | --judgment FILE] [--root DIR] [--issue KEY] [--worktree DIR --base-ref REF] [--config FILE] [--wait] [--wait-sec N] [--poll-sec N]
Automatically merges a PR approved by a passing Mono review receipt/judgment (or GitHub APPROVED) as soon as required checks, QA, and hard lines pass (never uses GitHub --auto).`;

if (isMain(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  (async () => {
    if (!command || command === '--help' || rest.includes('--help')) {
      console.log(USAGE);
      return;
    }
    if (command === 'attempt') {
      const args = commandFlags(rest, []);
      allowedFlags(args, ['root', 'issue', 'attempt', 'config', 'repo']);
      const result = await tryAutoMergeAttempt({
        root: path.resolve(args.root),
        issue: args.issue,
        attempt: Number(args.attempt),
        config: args.config ? path.resolve(args.config) : undefined,
        repo: args.repo,
      });
      console.log(JSON.stringify(result));
      return;
    }
    if (command === 'pr') {
      const args = commandFlags(rest, ['wait']);
      allowedFlags(args, ['repo', 'pr', 'head', 'root', 'issue', 'worktree', 'base-ref', 'config', 'preflight', 'receipt', 'evidence-root', 'judgment', 'wait', 'wait-sec', 'poll-sec']);
      const result = await autoMergePr({
        repo: args.repo,
        pr: Number(args.pr),
        head: args.head,
        root: args.root ? path.resolve(args.root) : null,
        issue: args.issue ?? null,
        worktree: args.worktree ? path.resolve(args.worktree) : null,
        baseRef: args['base-ref'] ?? null,
        configPath: args.config ? path.resolve(args.config) : null,
        preflightFile: args.preflight ? path.resolve(args.preflight) : null,
        receiptFile: args.receipt ? path.resolve(args.receipt) : null,
        evidenceRoot: args['evidence-root'] ? path.resolve(args['evidence-root']) : null,
        judgmentFile: args.judgment ? path.resolve(args.judgment) : null,
        wait: Boolean(args.wait),
        waitSec: args['wait-sec'] ? Number(args['wait-sec']) : AUTO_MERGE_DEFAULT_WAIT_SEC,
        pollMs: args['poll-sec'] ? Number(args['poll-sec']) * 1000 : AUTO_MERGE_POLL_CI_MS,
      });
      console.log(JSON.stringify(result));
      if (result.blocked || result.halted) process.exitCode = 1;
      return;
    }
    throw new Error(`unknown command: ${command}\n${USAGE}`);
  })().catch(error => {
    console.error(`auto-merge: ${error.message}`);
    process.exitCode = 1;
  });
}

#!/usr/bin/env node
// MONO-1101: automatic merge right after APPROVE / confirmed green Ship + green CI.
// Runs on the host inside collector.mjs (eliminating idle waits for orchestrator pickup
// and watch-workers.mjs) and as a direct CLI for any approved GitHub PR.
// Zero new gates, generous timeouts, respects control.halt and all hard lines.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { atomicJson, isMain, readJson, shipBotChecks } from '../runtime.mjs';
import { deliveryConfig, readGateConfig } from '../settings.mjs';
import {
  ShipPending,
  evaluateShip,
  isBotCheck,
  latestChecksForHead,
  readShipSnapshot,
  requiredShipChecks,
  shipPolicyAtBase,
} from '../gate.mjs';
import { recordGreenShip } from '../late-pr-remarks.mjs';
import { gh, ghJson } from '../pr-publications.mjs';
import { requestFromAttempt, runDeploy } from '../deploy.mjs';
import { shipBinding } from '../ship-certificate.mjs';
import { allowedFlags, commandFlags, confirmedShip, effectivePins, registryEntry } from './command-state.mjs';

const SHA40 = /^[a-f0-9]{40}$/;
export const AUTO_MERGE_POLL_CI_MS = 15_000;
export const AUTO_MERGE_POLL_QUEUE_MS = 15_000;
export const AUTO_MERGE_POLL_QA_MS = 30_000;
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

function hasPendingChecksWithoutFailure(snapshot, head, policy = {}) {
  if (!snapshot || snapshot.head !== head || snapshot.state !== 'OPEN') return false;
  if (snapshot.mergeable === 'CONFLICTING' || ['DIRTY', 'BEHIND', 'DRAFT', 'HAS_HOOKS'].includes(snapshot.mergeStateStatus)) {
    return false;
  }
  const decisions = new Map();
  for (const review of [...(snapshot.reviews ?? [])].sort((a, b) =>
    (Date.parse(a.submitted_at) || 0) - (Date.parse(b.submitted_at) || 0) || (a.id ?? 0) - (b.id ?? 0))) {
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) continue;
    if (review.user?.login) decisions.set(review.user.login, review.state);
  }
  for (const decision of decisions.values()) {
    if (decision === 'CHANGES_REQUESTED') return false;
  }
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

  let pendingFound = onHead.length === 0 || snapshot.mergeable === 'UNKNOWN' || snapshot.mergeStateStatus === 'UNKNOWN';
  for (const check of onHead) {
    if (isOptional(check)) continue;
    if (isPending(check)) { pendingFound = true; continue; }
    if (!isPassing(check)) return false;
  }
  for (const name of required) {
    const matches = onHead.filter(check => checkName(check) === name && !isBotCheck(check, snapshot, policy));
    if (!matches.length || matches.some(isPending)) { pendingFound = true; continue; }
    if (!matches.some(isPassing)) return false;
  }
  return pendingFound || snapshot.mergeStateStatus === 'BLOCKED';
}

function shipReportExists(root, entry) {
  return [
    path.join(root, 'reports', `${entry.issue}-phase-ship.json`),
    path.join(entry.worktree, '.orchestrator', `${entry.issue}-phase-ship.json`),
  ].some(file => fs.existsSync(file));
}

// Host-side automatic merge for a managed attempt (called by collector.mjs on every loop tick).
// Fast no-op when Ship is not green, control.halt is true, or delivery.autoMerge is false.
export async function tryAutoMergeAttempt(options, io = {}) {
  const { root, issue, attempt } = options;
  const now = io.now ?? Date.now;
  const nowMs = now();
  const pollCiMs = io.pollCiMs ?? AUTO_MERGE_POLL_CI_MS;
  const pollQueueMs = io.pollQueueMs ?? AUTO_MERGE_POLL_QUEUE_MS;
  const pollQaMs = io.pollQaMs ?? AUTO_MERGE_POLL_QA_MS;

  if (isControlHalted(root)) return { action: 'skip', reason: 'halted' };

  let entry;
  try {
    entry = registryEntry(root, issue, attempt);
  } catch {
    return { action: 'skip', reason: 'not-registered' };
  }
  if (!shipReportExists(root, entry)) return { action: 'skip', reason: 'no-ship-report' };

  let confirmed;
  try {
    ({ report: confirmed } = confirmedShip(root, entry));
  } catch {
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

  const stateFile = autoMergeStateFile(root, issue, attempt);
  const previous = readAutoMergeState(stateFile);
  if (previous?.head === request.head) {
    if (['closed', 'merged-awaiting-deploy', 'stopped'].includes(previous.status)) {
      return { action: 'skip', reason: previous.status, state: previous };
    }
    if (
      ['waiting-ci', 'waiting-qa', 'waiting-queue', 'awaiting-validation'].includes(previous.status) &&
      Number.isFinite(previous.nextAt) &&
      nowMs < previous.nextAt
    ) {
      return { action: 'wait', reason: previous.status, nextAt: previous.nextAt };
    }
  }

  // Record green Ship publication directly on the host so merge never waits for watch-workers.mjs.
  const grants = entry.pins ? effectivePins(entry).workerWritableRoots : undefined;
  try {
    (io.recordGreenShip ?? recordGreenShip)({ root, worktree: entry.worktree, grants }, confirmed);
  } catch (error) {
    return { action: 'skip', reason: `green-ship-record-failed: ${error.message}` };
  }

  const binding = shipBinding(
    { issue, head: request.head, certificate: request.certificate, pr: request.pr, prReport: request.prReport, repo: request.repo },
    request.repo,
  );
  const deployFn = io.runDeploy ?? runDeploy;
  const saveState = next => {
    atomicJson(stateFile, {
      issue,
      attempt,
      repo: request.repo,
      pr: binding.pr,
      head: request.head,
      updatedAt: new Date(nowMs).toISOString(),
      ...next,
    });
  };

  try {
    const mergeRequest = { ...request, waitLanding: false, afk: true };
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
      if (merged.closed === true) {
        saveState({ status: 'closed', merge: merged.merge, outcome: merged.outcome ?? null });
        return { action: 'merged', closed: true, merge: merged.merge, outcome: merged.outcome ?? null };
      }
      const autoCloseable = io.canAutoCloseRun ? io.canAutoCloseRun(root, request.head, merged) : canAutoCloseRun(root, request.head);
      if (merged.state === 'merged' && autoCloseable) {
        const closed = await deployFn('outcome', request, io.clock);
        saveState({ status: 'closed', merge: merged.merge, outcome: closed?.outcome ?? null });
        return { action: 'merged', closed: true, merge: merged.merge, outcome: closed?.outcome ?? null };
      }
      if (merged.state === 'waiting-validation' && autoCloseable) {
        saveState({ status: 'awaiting-validation', merge: merged.merge, nextAt: nowMs + pollCiMs });
        return { action: 'merged', closed: false, awaitingValidation: true, merge: merged.merge };
      }
      saveState({ status: 'merged-awaiting-deploy', merge: merged.merge, targets: merged.targets ?? [] });
      return { action: 'merged', closed: false, merge: merged.merge, targets: merged.targets ?? [] };
    }
    if (merged?.state === 'blocked' && merged.qa === 'waiting') {
      saveState({ status: 'waiting-qa', reason: merged.reason ?? 'waiting QA', nextAt: nowMs + pollQaMs });
      return { action: 'wait', reason: 'waiting-qa', detail: merged.reason };
    }
    if (merged?.state === 'waiting-remarks') {
      saveState({ status: 'waiting-queue', reason: merged.reason ?? 'waiting remarks read', nextAt: nowMs + pollQueueMs });
      return { action: 'wait', reason: 'waiting-remarks', detail: merged.reason };
    }
    const reason = merged?.reason ?? `merge returned ${merged?.state ?? 'unknown'}`;
    saveState({ status: 'stopped', reason });
    return { action: 'stopped', reason };
  } catch (error) {
    const message = String(error?.message ?? error);
    if (/another deploy run is open|operation locked|waiting-remarks|final PR remarks read failed/i.test(message)) {
      saveState({ status: 'waiting-queue', reason: message, nextAt: nowMs + pollQueueMs });
      return { action: 'wait', reason: 'waiting-queue', detail: message };
    }
    if (/checks unfinished or red|merge state is not clean/i.test(message)) {
      const botChecks = shipBotChecks(config);
      try {
        const snapshot = (io.readShipSnapshot ?? ((r, n) => readShipSnapshot(r, n, now() + 120_000, null, { botChecks })))(request.repo, binding.pr);
        if (hasPendingChecksWithoutFailure(snapshot, request.head, { botChecks })) {
          saveState({ status: 'waiting-ci', reason: message, nextAt: nowMs + pollCiMs });
          return { action: 'wait', reason: 'waiting-ci', detail: message };
        }
      } catch {
        // Transient GitHub API error while classifying pending vs red: retry on the CI poll cadence.
        saveState({ status: 'waiting-ci', reason: message, nextAt: nowMs + pollCiMs });
        return { action: 'wait', reason: 'waiting-ci', detail: message };
      }
    }
    saveState({ status: 'stopped', reason: message });
    return { action: 'stopped', reason: message };
  }
}

// Direct auto-merge for any approved + green GitHub PR (standalone, Workbench, or `ship-pr.mjs ready --auto-merge`).
// Never bypasses branch protection, red CI, CHANGES_REQUESTED, or control.halt.
export async function autoMergePr(
  {
    repo,
    pr,
    head,
    root = null,
    worktree = null,
    baseRef = null,
    policy = {},
    wait = false,
    waitSec = AUTO_MERGE_DEFAULT_WAIT_SEC,
    pollMs = AUTO_MERGE_POLL_CI_MS,
    allowGithubAuto = true,
  },
  io = {},
) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? '') || !Number.isInteger(pr) || pr <= 0 || !SHA40.test(head ?? '')) {
    throw new Error('auto-merge pr requires valid --repo OWNER/REPO, --pr N and 40-char --head SHA');
  }
  const now = io.now ?? Date.now;
  const sleep = io.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const readSnapshot = io.readShipSnapshot ?? ((r, n) => readShipSnapshot(r, n, now() + 120_000, null, { botChecks: effectivePolicy.botChecks }));
  const execGh = io.gh ?? gh;
  const execGhJson = io.ghJson ?? ghJson;
  const trusted = worktree && baseRef ? shipPolicyAtBase(worktree, head, baseRef) : {};
  const effectivePolicy = { ...trusted, ...policy };
  if (trusted.effectiveGreptileMode) effectivePolicy.shipBotMode = trusted.effectiveGreptileMode;

  const startedMs = now();
  const deadlineMs = startedMs + Math.max(1, Number(waitSec) || AUTO_MERGE_DEFAULT_WAIT_SEC) * 1000;
  let repoAllowsAutoMerge = null;

  const checkRepoAutoMerge = () => {
    if (!allowGithubAuto) return false;
    if (repoAllowsAutoMerge !== null) return repoAllowsAutoMerge;
    try {
      repoAllowsAutoMerge = execGhJson('api', `repos/${repo}`)?.allow_auto_merge === true;
    } catch {
      repoAllowsAutoMerge = false;
    }
    return repoAllowsAutoMerge;
  };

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

    let pendingReason = null;
    try {
      evaluateShip(snapshot, null, effectivePolicy);
    } catch (error) {
      if (error instanceof ShipPending) {
        pendingReason = error.message;
      } else if (hasPendingChecksWithoutFailure(snapshot, head, effectivePolicy)) {
        pendingReason = error.message;
      } else {
        return { merged: false, blocked: true, head, reason: error.message };
      }
    }

    if (!pendingReason) {
      execGh('pr', 'merge', String(pr), '--repo', repo, '--squash', '--match-head-commit', head);
      let mergeCommitSha = null;
      try {
        mergeCommitSha = execGhJson('api', `repos/${repo}/pulls/${pr}`)?.merge_commit_sha ?? null;
      } catch {}
      return { merged: true, head, ...(mergeCommitSha ? { mergeCommitSha } : {}) };
    }

    if (checkRepoAutoMerge()) {
      execGh('pr', 'merge', String(pr), '--repo', repo, '--auto', '--squash', '--match-head-commit', head);
      return { merged: false, autoMergeEnabled: true, head, reason: pendingReason };
    }

    if (!wait || now() >= deadlineMs) {
      return { merged: false, pending: true, head, reason: pendingReason };
    }
    await sleep(Math.min(pollMs, Math.max(0, deadlineMs - now())));
  }
}

const USAGE = `Usage:
  auto-merge.mjs attempt --root DIR --issue KEY --attempt N [--config FILE] [--repo OWNER/REPO]
  auto-merge.mjs pr --repo OWNER/REPO --pr N --head SHA [--root DIR] [--worktree DIR --base-ref REF] [--wait] [--wait-sec N] [--poll-sec N] [--no-github-auto]
Automatically merges an approved/green PR as soon as required checks and hard lines pass.`;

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
      const args = commandFlags(rest, ['wait', 'no-github-auto']);
      allowedFlags(args, ['repo', 'pr', 'head', 'root', 'worktree', 'base-ref', 'wait', 'wait-sec', 'poll-sec', 'no-github-auto']);
      const result = await autoMergePr({
        repo: args.repo,
        pr: Number(args.pr),
        head: args.head,
        root: args.root ? path.resolve(args.root) : null,
        worktree: args.worktree ? path.resolve(args.worktree) : null,
        baseRef: args['base-ref'] ?? null,
        wait: Boolean(args.wait),
        waitSec: args['wait-sec'] ? Number(args['wait-sec']) : AUTO_MERGE_DEFAULT_WAIT_SEC,
        pollMs: args['poll-sec'] ? Number(args['poll-sec']) * 1000 : AUTO_MERGE_POLL_CI_MS,
        allowGithubAuto: !args['no-github-auto'],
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

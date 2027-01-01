#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { atomicJson, canonical, digest, readJson, isMain, withLock, withLockSync, shipBotChecks } from './runtime.mjs';
import { verifyWorkbenchRelease } from './workbench-install.mjs';
import { readOperationById } from './workbench-operation.mjs';
import { validateDeployConfig, affected, isCommandDeployKind } from './deploy-config.mjs';
import { hasShipEvidence, normalizeShipBinding, shipBinding } from './ship-certificate.mjs';
import { readShipSnapshot, isReviewBot, isBotCheck, latestChecksForHead, requiredShipChecks, lateFixReceipt } from './gate.mjs';
import { applyGreptileObservations } from './greptile-ship.mjs';
import { commentId, greenShipHistory, isShipReply, replyJournal, lateRemarks, verifiesLateFix, writeAccess } from './late-pr-remarks.mjs';
import { urgentRemark } from './pr-publications.mjs';
import { readPrPublications, SHIP_MARKER, authorPart } from './ship-pr.mjs';
import { RISK_LEVELS, stricterRisk, requireQaPassed, qaGateBasis, qaRecipeSource, qaRecipeDigest, advanceHostState, ungatedTester, keepConfirmedGate, MOBILE_RELEASE_LINE, QA_PUBLICATION_PENDING_LINE, qaPublicationFields, qaPublicationPending, testerMode, withQaGateBasis } from './qa-gate.mjs';
import { CONFIG_FILES, configName, productId, packDefaults, readBaseConfig, readGateConfig, settingsLockFile, SETTINGS_LOCK_OPTIONS } from './settings.mjs';
import { collectReleaseIssues, readAndValidateReleaseRecord, verifyPackRelease } from './pack-release.mjs';
import { enqueueIssueMerged, enqueueReleaseUpdate } from './linear-sync.mjs';
import { check as landingCheck, readCommitCheckRuns, evaluateNamedCheckRuns } from './orchestrator/landing-guard.mjs';
import { commandFlags, allowedFlags, registryEntry, confirmedShip, retireState, effectivePins, attemptDeployContext } from './orchestrator/command-state.mjs';
import { checkStandaloneWorktree } from './orchestrator/retire.mjs';
import { measureChangeSize, measureChangeSizeFromPrFiles, formatSizeLine, attributePathsFor, exclusionCategory } from './change-size.mjs';

// MONO-542: a managed Issue (its key in attempts.json) merges only the request of its registered attempt
// (`workerAttempt`), with the certificate of that attempt's confirmed green Ship on this head. A retired attempt,
// one with an unfinished retire plan, a missing or foreign number refuse; the PR stays open. Manual PRs as before.
function requireCurrentAttempt(request) {
  const attempts = path.join(request.root, 'attempts.json');
  if (!fs.existsSync(attempts) || !Object.hasOwn(readJson(attempts), request.issue)) return;
  const number = request.workerAttempt;
  need(Number.isSafeInteger(number) && number > 0, 'managed Issue: workerAttempt (registered attempt number) required; PR stays open');
  const retired = retireState(request.root, request.issue, number);
  need(!retired.unfinished, `attempt ${number} has an unfinished retire plan; PR stays open`);
  need(!retired.retired, `attempt ${number} is retired; PR stays open`);
  const registry = path.join(request.root, 'workers.json');
  const entry = fs.existsSync(registry) ? readJson(registry)[request.issue] : null;
  need(entry?.attempt === number, `workerAttempt ${number} is not the registered attempt ${entry?.attempt ?? 'none'}; PR stays open`);
  let report;
  try { ({ report } = confirmedShip(request.root, entry)); }
  catch (error) { need(false, `no confirmed green Ship of attempt ${number}: ${error.message}; PR stays open`); }
  need(report.head === request.head, `confirmed Ship of attempt ${number} is on ${report.head}, not this head; PR stays open`);
  need(shipBinding(report, request.repo).pr === shipBinding(request, request.repo).pr, `PR differs from the confirmed Ship of attempt ${number}; PR stays open`);
  return entry;
}

const scripts = path.dirname(fileURLToPath(import.meta.url));
const need = (ok, message) => { if (!ok) throw new Error(`deploy: ${message}`); };
const isCommandTarget = target => isCommandDeployKind(target?.recipe?.kind);
const versionLabel = target => target?.recipe?.kind === 'command' ? 'вышедшая версия' : 'локальная версия';
const SHA = /^[a-f0-9]{40}$/;
const stamp = value => typeof value === 'number' ? value : Date.parse(value);
const url = value => `https://${String(value).replace(/^https:\/\//, '').replace(/\/$/, '')}`;
const commit = deployment => deployment?.meta?.githubCommitSha ?? deployment?.gitSource?.sha;
const ready = deployment => deployment?.target === 'production' && deployment.readyState === 'READY';
const CLI_TIMEOUT_MS = 120_000;
const LOCAL_ACTION_TIMEOUT_MS = 600_000;
const formatDuration = ms => {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1_000) return `${safe} мс`;
  if (safe < 10_000) return `${(safe / 1_000).toFixed(1).replace(/\.0$/, '')} с`;
  return `${Math.round(safe / 1_000)} с`;
};
const formatTargetTimeout = (verb, elapsedMs, limitMs) => {
  const elapsed = formatDuration(elapsedMs);
  const limit = formatDuration(limitMs);
  const next = verb === 'status'
    ? 'status только читает — проверь, почему команда не отвечает, и повтори ту же команду'
    : `перед повтором проверь, не работает ли ещё команда ${verb === 'restore' ? 'отката' : 'установки'} (в том числе дочерняя)`;
  const wrapped = new Error(`команда ${verb} прервана по времени (шла ${elapsed}, предел ${limit}); ${next}`);
  wrapped.code = 'ETIMEDOUT';
  return wrapped;
};
const makeCli = (defaultTimeout = CLI_TIMEOUT_MS) => {
  const cli = (command, args, options = {}) => String(execFileSync(command, args, { encoding: 'utf8', timeout: defaultTimeout, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...options }) ?? '').trim();
  const vercel = args => { try { return cli('vercel', args); } catch (error) { // Logout and timeouts get an actionable reason; the Stop stays.
    throw /ETIMEDOUT|not logged in|No existing credentials|\b40[13]\b/i.test(`${error.code} ${error.stderr}`) ? new Error('Vercel CLI не вошёл в аккаунт или не отвечает: войди (`vercel login`) и повтори') : error; } };
  const gh = (...args) => JSON.parse(cli('gh', ['api', ...args]));
  const pages = endpoint => gh('--paginate', '--slurp', endpoint).flat();
  return { cli, vercel, gh, pages };
};
const defaultClients = makeCli();
const gh = defaultClients.gh;
const save = (file, value) => {
  const data = JSON.parse(JSON.stringify(value));
  atomicJson(file, data); need(canonical(readJson(file)) === canonical(data), 'state read-back failed');
};
const gateFile = (root, issue, head) => path.join(root, 'qa', issue, head, 'gate.json');
export { QA_PUBLICATION_PENDING_LINE };
// MONO-520 (U7): the four QA lists of the merged build reach the outcome; only the passed gate.json of that head counts.
// MONO-529 (review 3): an ungated merge (not-connected) brings the lists of the tester pass that ran to a verdict on
// that head (passed or failed, or none saved); a pass still open brings none.
// MONO-529 (review 3, P1 7): per scope (`tester.scopes`) a finished task or project pass brings its rows even while the
// other scope waits or has none saved; the lists hold only rows of finished scopes.
function qaOutcome(root, run) {
  let gate = null; try { gate = JSON.parse(fs.readFileSync(gateFile(root, run.issue, run.head), 'utf8')); } catch {}
  const scopes = gate?.tester?.scopes, finished = scopes ? Object.values(scopes).some(scope => scope?.finished === true && scope.state !== 'none') : false;
  const ungated = gate?.state === 'not-connected' && (['passed', 'failed', 'none'].includes(gate.tester?.state) || finished);
  const descendantAfterShip = Boolean(run.shipHead && run.shipHead !== run.head);
  let shipQaRecorded = false;
  if (descendantAfterShip && gate?.state !== 'passed') {
    let shipGate = null;
    try { shipGate = JSON.parse(fs.readFileSync(gateFile(root, run.issue, run.shipHead), 'utf8')); } catch {}
    shipQaRecorded = Boolean(
      (shipGate?.issue === run.issue && shipGate.head === run.shipHead && (shipGate.state === 'passed' || shipGate.tester?.state === 'passed')) ||
      fs.existsSync(path.join(root, 'qa', run.issue, run.shipHead, 'task-report.json'))
    );
  }
  const qaMismatchReason = shipQaRecorded
    ? `QA проверял коммит Ship ${run.shipHead}; влитый коммит ${run.head} не проверен QA`
    : `влитый коммит ${run.head} (после Ship ${run.shipHead}) не проверен QA`;
  if ((gate?.state === 'passed' || ungated) && gate.issue === run.issue && gate.head === run.head && gate.lists) {
    const unverifiedMerged = descendantAfterShip && gate.state !== 'passed' && gate.tester?.state !== 'passed';
    return { qa: { state: gate.state, lists: gate.lists,
      ...(ungated ? { tester: gate.tester.state, ...(scopes ? { scopes: Object.fromEntries(Object.entries(scopes).map(([name, scope]) => [name, scope.state])) } : {}) } : {}),
      ...(unverifiedMerged ? { unverifiedHead: run.head, shipHead: run.shipHead, ...(shipQaRecorded ? { shipQaRecorded: true } : {}), note: qaMismatchReason } : {}),
      ...(gate.projectOpen ? { projectOpen: gate.projectOpen } : {}),
      // MONO-522 (U8): the polish task of a project closes it even without a proven mobile release, with this line.
      ...(gate.polish ? { polish: gate.polish } : {}), ...(gate.closesProject ? { closing: MOBILE_RELEASE_LINE } : {}) } };
  }
  if (descendantAfterShip && (shipQaRecorded || gate)) {
    return { qa: { state: 'unverified', head: run.head, shipHead: run.shipHead, ...(shipQaRecorded ? { shipQaRecorded: true } : {}), reason: qaMismatchReason } };
  }
  return {};
}
function readGithubGitattributes(repo, ref, paths) {
  const result = new Map();
  if (!ref || !paths.length) return result;
  for (const attrPath of attributePathsFor(paths)) {
    const encodedPath = attrPath.split('/').map(encodeURIComponent).join('/');
    try {
      const data = gh(`repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`);
      if (data?.type === 'file' && typeof data.content === 'string') {
        const text = data.encoding === 'base64'
          ? Buffer.from(data.content.replace(/\s+/g, ''), 'base64').toString('utf8')
          : data.content;
        result.set(attrPath, text);
      }
    } catch {}
  }
  return result;
}
function resolveMergeSize(request, entry, pr, files, head = request.head) {
  let worker = entry;
  if (!worker) {
    try {
      const registryFile = path.join(request.root, 'workers.json');
      if (fs.existsSync(registryFile)) worker = readJson(registryFile)[request.issue] ?? null;
    } catch {}
  }
  let pins = null;
  if (worker?.pins) {
    try { pins = effectivePins(worker); } catch {}
  }
  if (typeof pins?.evidenceRoot === 'string' && path.isAbsolute(pins.evidenceRoot)) {
    try {
      const file = path.join(pins.evidenceRoot, `${head}.json`);
      if (fs.existsSync(file)) {
        const receipt = readJson(file)?.receipt;
        if (receipt?.head === head && receipt.size && Number.isFinite(receipt.size.lines)) return receipt.size;
      }
    } catch {}
  }
  const worktree = worker?.worktree ?? request.worktree;
  const base = pins?.base ?? pr?.base?.sha;
  if (typeof worktree === 'string' && fs.existsSync(worktree) && SHA.test(base ?? '')) {
    try {
      return measureChangeSize(worktree, base, head, { forecast: pins?.sizeForecast ?? null });
    } catch {}
  }
  if (Array.isArray(files) && files.length > 0 && files.every(file => Number.isFinite(file?.additions) && Number.isFinite(file?.deletions))) {
    const presentPaths = files.filter(file => file.status !== 'removed' && !exclusionCategory(file.filename)).map(file => file.filename);
    const removedPaths = files.filter(file => file.status === 'removed' && !exclusionCategory(file.filename)).map(file => file.filename);
    const baseRef = SHA.test(pr?.base?.sha ?? '') ? pr.base.sha : (pr?.base?.ref ?? null);
    let removedRef = baseRef ?? head;
    if (removedPaths.length && baseRef) {
      try {
        const compared = gh(`repos/${request.repo}/compare/${encodeURIComponent(baseRef)}...${head}`);
        if (SHA.test(compared?.merge_base_commit?.sha ?? '')) removedRef = compared.merge_base_commit.sha;
      } catch {}
    }
    const gitattributes = readGithubGitattributes(request.repo, head, presentPaths);
    const baseGitattributes = removedPaths.length ? readGithubGitattributes(request.repo, removedRef, removedPaths) : null;
    return measureChangeSizeFromPrFiles(files, { forecast: pins?.sizeForecast ?? null, gitattributes, baseGitattributes });
  }
  return null;
}

function verifyAlreadyMergedAttemptPr(request, binding, headChanged) {
  const attemptsFile = path.join(request.root, 'attempts.json');
  if (!fs.existsSync(attemptsFile) || !Object.hasOwn(readJson(attemptsFile), request.issue)) return;
  const registryFile = path.join(request.root, 'workers.json');
  const registry = fs.existsSync(registryFile) ? readJson(registryFile) : null;
  if (request.workerAttempt !== undefined) {
    const number = request.workerAttempt;
    need(Number.isSafeInteger(number) && number > 0, 'managed Issue: workerAttempt (registered attempt number) required');
    const retired = retireState(request.root, request.issue, number);
    need(!retired.unfinished, `attempt ${number} has an unfinished retire plan`);
    need(!retired.retired, `attempt ${number} is retired`);
    const entry = registry?.[request.issue] ?? null;
    need(entry?.attempt === number, `workerAttempt ${number} is not the registered attempt ${entry?.attempt ?? 'none'}`);
    let report;
    try { ({ report } = confirmedShip(request.root, entry)); }
    catch (error) { need(false, `no confirmed green Ship of attempt ${number}: ${error.message}`); }
    const shipPr = shipBinding(report, request.repo).pr;
    need(report.head === request.head, `confirmed Ship of attempt ${number} is on ${report.head}, not ${request.head}; укажите коммит Ship задачи и повторите`);
    need(shipPr === binding.pr, `PR #${binding.pr} does not belong to ${request.issue} (confirmed Ship of attempt ${number} is PR #${shipPr}); проверьте номер PR задачи и повторите с PR #${shipPr}`);
    return;
  }
  if (!headChanged) return;
  const entry = registry?.[request.issue] ?? null;
  if (!entry) return;
  let report = null;
  try { ({ report } = confirmedShip(request.root, entry)); } catch {}
  if (!report) return;
  const shipPr = shipBinding(report, request.repo).pr;
  need(shipPr === binding.pr, `PR #${binding.pr} does not belong to ${request.issue} (confirmed Ship of attempt ${entry.attempt} is PR #${shipPr}); проверьте номер PR задачи и повторите с PR #${shipPr}`);
}

function findDeployRunFile(deployDir, request) {
  const direct = path.join(deployDir, `${request.head}.json`);
  if (fs.existsSync(direct)) {
    const row = readJson(direct);
    if (!(row?.supersededBy && !row.merge)) return direct;
  }
  const matches = filesIn(deployDir)
    .map(file => ({ file, row: readJson(file) }))
    .filter(({ row }) => row?.issue === request.issue && row.repo === request.repo
      && row.shipHead === request.head && Boolean(row.merge) && !(row.supersededBy && !row.merge));
  if (matches.length === 1) return matches[0].file;
  if (matches.length > 1) {
    let certPr = null;
    if (request.certificate !== undefined || request.pr !== undefined || request.prReport !== undefined) {
      try { certPr = shipBinding({ issue: request.issue, head: request.head, certificate: request.certificate, pr: request.pr, prReport: request.prReport, repo: request.repo }, request.repo).pr; } catch {}
    }
    const byPr = certPr ? matches.filter(({ row }) => row.pr === certPr) : [];
    if (byPr.length === 1) return byPr[0].file;
    need(false, `multiple deploy runs found for Ship head ${request.head}; pass the merged head SHA in the request`);
  }
  return direct;
}

const filesIn = directory => fs.existsSync(directory) ? fs.readdirSync(directory).filter(name => name.endsWith('.json')).map(name => path.join(directory, name)) : [];

// Only the latest Ship publication on this head is the boundary. Resolved replies
// and Ship's own publications are deliberately excluded from new remarks.
// MONO-532: the review bots Deploy recognizes are the pack's (settings-defaults.json), never a list of its own.
const recognizedBots = () => packDefaults().reviewBots.recognized;
function manualShipRemarks({ snapshot, issueComments, reviewComments, pr, reviewBodies = snapshot.reviews }, head, ignoreBots = false, botChecks = recognizedBots()) {
  const ship = comment => !!snapshot.viewer && (comment.user?.login ?? comment.author?.login) === snapshot.viewer && comment.body?.includes(SHIP_MARKER);
  const body = authorPart(pr.body);
  const bodyPublication = body?.head === head && body.publishedAt ? { ...pr, updated_at: body.publishedAt } : null;
  const publications = [bodyPublication, ...issueComments, ...reviewBodies, ...reviewComments,
    ...snapshot.threads.flatMap(thread => thread.comments)].filter(Boolean);
  const onHead = comment => ship(comment) &&
    (comment.commit_id === head || comment.body.includes(head));
  const time = comment => stamp(comment.updated_at ?? comment.updatedAt ?? comment.submitted_at ?? comment.publishedAt ?? comment.created_at);
  const boundary = Math.max(...publications.filter(onHead).map(time));
  need(Number.isFinite(boundary), 'latest Ship publication time missing; republish Ship body');
  const reviewBot = user => isReviewBot(user, [...new Set([...botChecks, ...recognizedBots()])], [...(snapshot.checks ?? []), ...(snapshot.ciHistory ?? []).flatMap(item => item.checks)]);
  const threads = snapshot.threads.filter(thread => !ignoreBots || !reviewBot(thread.comments?.[0]?.author));
  const openThread = threads.find(thread => thread.isResolved !== true);
  if (openThread) return { unresolved: true, unresolvedThread: openThread, open: [] };
  const threadComments = new Set(threads.flatMap(thread => thread.comments.map(comment => comment.id)));
  const inline = reviewComments.filter(comment => !threadComments.has(comment.node_id) || comment.user?.type === 'Bot' || reviewBot(comment.user));
  const comments = [...issueComments, ...reviewBodies, ...inline];
  if (pr.body && !ship(pr)) comments.push(pr);
  const open = comments.filter(comment => comment.body?.trim() && !ship(comment) && time(comment) > boundary);
  if (!open.length && ignoreBots) {
    const restById = new Map(reviewComments.map(item => [commentId(item), item]));
    const urgentBotThread = snapshot.threads.find(thread => thread.isResolved !== true && (thread.comments ?? []).some(comment =>
      comment.pullRequestReview?.state !== 'PENDING' && !isShipReply(comment, snapshot.viewer) &&
      urgentRemark(comment.body ?? restById.get(commentId(comment))?.body ?? '')));
    if (urgentBotThread) return { unresolved: true, unresolvedThread: urgentBotThread, open: [] };
  }
  return { unresolved: false, open };
}

export function afterShip(...args) {
  const { unresolved, open } = manualShipRemarks(...args);
  need(!unresolved, 'unresolved review thread');
  return open;
}

function mergeRemarkRefusal(prData, request, binding, entry, bots) {
  const prUrl = `https://github.com/${request.repo}/pull/${binding.pr}`;
  if (!entry) {
    const { unresolved, unresolvedThread, open } = manualShipRemarks(prData, request.head, true, bots);
    if (unresolved) return `unresolved review thread${unresolvedThread?.id ? ` ${unresolvedThread.id}` : ''} (${prUrl})`;
    if (!open.length) return null;
    const ids = open.map(commentId).filter(Boolean);
    return ids.length ? `new remarks after Ship: ${ids.join(', ')}` : 'new remarks after Ship';
  }
  const context = { root: request.root, issue: request.issue, worktree: entry.worktree, attempt: entry.attempt, repo: request.repo, pr: binding.pr };
  const pins = entry.pins ? effectivePins(entry) : null;
  const grants = pins?.workerWritableRoots ?? [entry.worktree, path.join(request.root, 'reports')];
  const publications = greenShipHistory({ ...context, grants });
  if (!publications.some(item => item.head === request.head))
    return 'green Ship publication unconfirmed; run watch-workers.mjs --root ROOT --once after publishing the green Ship report';
  const journal = replyJournal(context, grants);
  const fixes = journal.some(row => row.reply.kind === 'fixed') && pins ? lateFixReceipt(pins, entry.pins, request.head) : null;
  const hasWrite = writeAccess(request.repo);
  if (pins && entry.pins) applyGreptileObservations(pins, entry.pins, request.repo, binding.pr, prData.snapshot);
  const { remarks, danger } = lateRemarks(prData, { publications, journal, hasWrite,
    fixed: remark => verifiesLateFix(fixes, remark, request.head) });
  const { snapshot, reviewComments = [] } = prData;
  const late = new Set(remarks.map(remark => remark.id));
  const restById = new Map(reviewComments.map(item => [commentId(item), item]));
  const reviewBot = user => isReviewBot(user, [...new Set([...bots, ...recognizedBots()])], [...(snapshot.checks ?? []), ...(snapshot.ciHistory ?? []).flatMap(item => item.checks)]);
  const isBotActor = (comment, rest = restById.get(commentId(comment))) => {
    const actor = rest?.user ?? comment.user ?? comment.author;
    return Boolean(actor && (actor.type === 'Bot' || actor.__typename === 'Bot' || /\[bot\]$/i.test(actor.login ?? '') ||
      /^(greptile-apps|greptile|devin-ai-integration|devin-ai)$/.test(actor.login ?? '') || reviewBot(actor)));
  };
  const urgentOrDangerousBot = comment => {
    if (comment.pullRequestReview?.state === 'PENDING' || isShipReply(comment, snapshot.viewer)) return false;
    const id = commentId(comment), rest = restById.get(id);
    return isBotActor(comment, rest) && (danger.has(id) || urgentRemark(comment.body ?? rest?.body ?? ''));
  };
  const openOwnerThread = snapshot.threads.find(thread => !thread.isResolved && (thread.comments ?? []).some(comment =>
    !late.has(commentId(comment)) && !isShipReply(comment, snapshot.viewer) && !isBotActor(comment) && hasWrite(comment.author?.login)));
  if (openOwnerThread)
    return `unresolved review thread ${openOwnerThread.id ?? 'unknown'} (${prUrl}); resolve the owner thread and run gate.mjs ship`;
  const openUrgentBotThread = snapshot.threads.find(thread => !thread.isResolved && (thread.comments ?? []).some(comment =>
    !late.has(commentId(comment)) && urgentOrDangerousBot(comment)));
  if (openUrgentBotThread)
    return `unresolved urgent bot review thread ${openUrgentBotThread.id ?? 'unknown'} (${prUrl}); fix or resolve the bot thread and run gate.mjs ship`;
  const open = remarks.filter(remark => !remark.closed);
  return open.length ? `new remarks after Ship: ${open.map(remark => remark.id ?? 'unknown id').join(', ')}; use pr-publications.mjs reply (dangerous: resume.mjs with «Изменение задачи», gate.mjs preflight and ship, then reply fixed)` : null;
}

const POLL_BACKOFF_MS = [2_000, 5_000, 10_000, 20_000];
const LOCAL_QUICK_RETRY_DELAY_MS = 5_000;
const pollDelay = attempt => POLL_BACKOFF_MS[Math.min(attempt, POLL_BACKOFF_MS.length - 1)];

// An interrupted action is never replayed merely because its result is absent.
// The adapter must positively establish non-execution; unknown waits then stops.
export async function performIntent({ state, key, action, target, persist, observe, execute, withExecution = run => run(), now, sleep, deadline, postObserveMs = 0 }) {
  let intent = state.intents[key];
  if (intent?.result) return intent.result;
  if (intent) {
    need(intent.action === action && intent.target === target, 'intent target changed');
    for (let attempt = 0; ; attempt++) {
      const fact = await observe(intent);
      if (fact.state === 'occurred') { intent.result = fact.value; persist(); return intent.result; }
      if (fact.state === 'stopped') {
        if (fact.mark) { Object.assign(intent, fact.mark); persist(); }
        need(false, fact.reason);
      }
      if (fact.state === 'not-executed' && !intent.replayed) break;
      if (intent.error && fact.state === 'not-executed') need(false, `${action} did not confirm (${intent.error}); Stop without repeating`);
      const detail = [intent.error, fact.detail].filter(Boolean).join('; ');
      need(now() < deadline, `${action} did not confirm${detail ? ` (${detail})` : ''}; Stop without repeating`);
      await sleep(Math.min(pollDelay(attempt), deadline - now()));
    }
  }
  let issued = false, timedOut = false;
  try {
    await withExecution(() => {
      if (intent) {
        intent.replayed = true;
        intent.at = now();
        delete intent.error;
        delete intent.ownershipUnproven;
      } else intent = state.intents[key] = { action, target, at: now() };
      persist();
      issued = true;
      return execute(intent);
    });
  } catch (error) {
    if (!issued) throw error;
    intent.error = error.message; persist();
    timedOut = error.code === 'ETIMEDOUT';
  }
  const observeDeadline = !intent.error && postObserveMs > 0 ? Math.max(deadline, now() + postObserveMs) : deadline;
  for (let attempt = 0; ; attempt++) {
    const fact = await observe(intent);
    if (fact.state === 'occurred') { intent.result = fact.value; persist(); return intent.result; }
    if (fact.state === 'stopped') {
      if (fact.mark) { Object.assign(intent, fact.mark); persist(); }
      need(false, fact.reason);
    }
    const detail = [intent.error, fact.detail].filter(Boolean).join('; ');
    if (timedOut) need(false, `${action} did not confirm (${detail}); Stop without repeating`);
    if (intent.error && fact.state === 'not-executed') {
      delete state.intents[key]; persist();
      need(false, `${action} did not confirm (${intent.error}); Stop without repeating`);
    }
    need(now() < observeDeadline, `${action} did not confirm${detail ? ` (${detail})` : ''}; Stop without repeating`);
    await sleep(Math.min(pollDelay(attempt), observeDeadline - now()));
  }
}

function formatDeployLockError(lock, error) {
  let holder = null, readNote = null;
  try {
    const parsed = readJson(lock);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) holder = parsed;
    else readNote = 'некорректный JSON';
  } catch (cause) { readNote = cause.code || cause.message; }
  let detail;
  if (!holder) {
    detail = `не удалось прочитать замок (${readNote}); проверь, не работает ли ещё deploy.mjs или команда установки (в том числе дочерняя), затем удали ${lock} и повтори ту же команду`;
  } else {
    const pid = Number.isInteger(holder.pid) && holder.pid > 0 ? holder.pid : null;
    const holderHost = typeof holder.hostname === 'string' && holder.hostname.trim() ? holder.hostname.trim() : null;
    const localHost = (() => { try { return os.hostname().trim(); } catch { return ''; } })();
    const otherHost = Boolean(holderHost && localHost && holderHost !== localHost);
    const who = [
      `pid ${pid ?? 'неизвестен'}`,
      typeof holder.createdAt === 'string' && holder.createdAt.trim() ? `время ${holder.createdAt.trim()}` : null,
      !otherHost && holderHost ? `машина ${holderHost}` : null,
    ].filter(Boolean).join(', ');
    if (otherHost) {
      const pidCheck = pid ? `процесс ${pid}` : 'deploy.mjs';
      detail = `${who}; замок записан на ${holderHost}; если это другая машина, проверь там; если это тот же компьютер под прежним именем, проверь ${pidCheck} здесь; убедись, что deploy.mjs и команда установки (в том числе дочерняя) не работают, и только после этого удали ${lock} и повтори ту же команду`;
    } else {
      let procState = 'pid неизвестен', alive = false;
      if (pid) {
        try { process.kill(pid, 0); alive = true; procState = 'процесс с этим pid на этой машине жив'; }
        catch (cause) {
          if (cause.code === 'ESRCH') procState = 'процесса с этим pid на этой машине нет';
          else if (cause.code === 'EPERM') { alive = true; procState = 'процесс с этим pid на этой машине жив или нет прав (EPERM)'; }
          else procState = `состояние процесса на этой машине не проверено (${cause.code || cause.message})`;
        }
      }
      const next = alive
        ? `дождись завершения и проверь, не работает ли ещё deploy.mjs или команда установки (в том числе дочерняя); только после этого удали ${lock} и повтори ту же команду`
        : `проверь, не работает ли ещё команда установки (в том числе дочерняя), затем удали ${lock} и повтори ту же команду`;
      detail = `${who}; ${procState}; ${next}`;
    }
  }
  const wrapped = new Error(`operation locked: ${lock}; ${detail}`);
  wrapped.code = error.code ?? 'ELOCKED';
  return wrapped;
}

export async function runDeploy(command, request, clock = {}) {
  const now = clock.now ?? Date.now;
  const sleep = clock.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const verifyRelease = clock.verifyRelease ?? verifyPackRelease;
  const cliTimeoutMs = clock.cliTimeoutMs ?? CLI_TIMEOUT_MS;
  const localActionTimeoutMs = clock.localActionTimeoutMs ?? LOCAL_ACTION_TIMEOUT_MS;
  const { cli, vercel, gh, pages } = cliTimeoutMs === CLI_TIMEOUT_MS ? defaultClients : makeCli(cliTimeoutMs);
  need(['merge', 'prove', 'local', 'check', 'rollback', 'return', 'outcome'].includes(command), 'unknown command');
  need(path.isAbsolute(request.root ?? '') && path.isAbsolute(request.config ?? '') && path.isAbsolute(request.worktree ?? ''), 'absolute root/config/worktree required');
  need(/^[\w.-]+\/[\w.-]+$/.test(request.repo ?? '') && SHA.test(request.head ?? '') && /^[A-Z][A-Z0-9]*-\d+$/.test(request.issue ?? ''), 'repo, head and issue required');
  need(request.alreadyMerged === undefined || typeof request.alreadyMerged === 'boolean', 'alreadyMerged must be boolean');
  need(request.packRelease === undefined || typeof request.packRelease === 'boolean', 'packRelease must be boolean');
  need(request.risk === undefined || RISK_LEVELS.includes(request.risk), 'risk must be tiny, standard, deep or risky');
  // MONO-532 (U9): the tester switch and a recipe the pack wrote come from the choices file too; the rest is the main file's.
  let config = readGateConfig(request.config);
  const started = now(); // No block: merge after the same gates, honest «не проверено».
  // A recipe or switch written meanwhile (another delivery's recipe setup) is read again under the locks before a merge;
  // the settings lock (the one every settings write takes) is held from that last read through `gh pr merge`.
  const refreshQa = () => { const { qa, ...rest } = config, fresh = readGateConfig(request.config).qa; config = fresh === undefined ? rest : { ...rest, qa: fresh }; };
  const settingsLock = settingsLockFile(request.config);
  const underSettings = action => settingsLock ? withLockSync(settingsLock, () => { refreshQa(); return action(); }, SETTINGS_LOCK_OPTIONS) : (refreshQa(), action());
  const recipeDigest = () => { try { return qaRecipeSource(config) ? qaRecipeDigest(config) : null; } catch { return 'invalid'; } };
  const deploy = Object.hasOwn(config, 'deploy') ? validateDeployConfig(config.deploy) : null;
  const lock = path.join(request.root, 'deploy.lock'), deployDir = path.join(request.root, 'landing/deploy');
  const underDeployLock = action => withLock(lock, action).catch(error => {
    if (error?.code === 'ELOCKED' || /^operation locked:/u.test(error?.message ?? '')) throw formatDeployLockError(lock, error);
    throw error;
  });
  let runHead = request.head, shipHead = null, runFile = path.join(deployDir, `${request.head}.json`);
  // The ledger gets a line only when the run state changes, not on every repeated call.
  const phase = r => JSON.stringify([r.merge, r.landing?.code, r.stop?.reason, r.closedAt, r.targets.map(t => [t.proof?.id, !!t.unread, t.rolledBack, t.returned, t.failed])]);
  const write = (r, logged) => {
    save(runFile, r); if (phase(r) === logged) return logged;
    const fd = fs.openSync(path.join(request.root, 'ledger.md'), 'a', 0o600);
    try { fs.writeSync(fd, `- ${new Date(now()).toISOString()} DEPLOY ${JSON.stringify({ head: r.head, command, closed: !!r.closedAt })}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } return phase(r);
  };
  const result = await underDeployLock(async () => {
    refreshQa();
    const isGitRepo = () => {
      try {
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
        cli('git', ['rev-parse', '--git-dir'], { cwd: request.worktree, env });
        return true;
      } catch { return false; }
    };
    let run = null;
    const follows = (base, actual) => SHA.test(actual ?? '') && (actual === base || ['identical', 'ahead'].includes(gh(`repos/${run?.repo ?? request.repo}/compare/${base}...${actual}`).status));
    const isAncestorCommit = (base, tip) => {
      if (!SHA.test(base ?? '') || !SHA.test(tip ?? '')) return false;
      if (base === tip) return true;
      if (isGitRepo()) {
        try {
          const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
          cli('git', ['merge-base', '--is-ancestor', base, tip], { cwd: request.worktree, env, stdio: ['ignore', 'ignore', 'ignore'] });
          return true;
        } catch (error) {
          if (error?.status === 1) return false;
        }
      }
      try {
        return ['identical', 'ahead'].includes(gh(`repos/${run?.repo ?? request.repo}/compare/${base}...${tip}`).status);
      } catch (error) {
        const detail = `${error?.stderr ?? ''} ${error?.message ?? ''}`;
        if (/\b404\b|Not Found|No common ancestor/i.test(detail)) return false;
        throw error;
      }
    };
    const isDescendantCommit = (base, tip) => SHA.test(base ?? '') && SHA.test(tip ?? '') && base !== tip && isAncestorCommit(base, tip);
    let mergeBinding = null, mergePr = null;
    if (command === 'merge') {
      mergeBinding = shipBinding({ issue: request.issue, head: request.head, certificate: request.certificate, pr: request.pr, prReport: request.prReport, repo: request.repo }, request.repo);
      mergePr = gh(`repos/${request.repo}/pulls/${mergeBinding.pr}`);
      if (request.alreadyMerged) {
        need(mergePr.merged === true, `PR #${mergeBinding.pr} is not merged yet; --already-merged only records an already-merged PR`);
        if (mergePr.number !== undefined) need(mergePr.number === mergeBinding.pr, `GitHub returned PR #${mergePr.number}, expected PR #${mergeBinding.pr}; проверьте номер PR задачи`);
        if (mergePr.base?.repo?.full_name) need(mergePr.base.repo.full_name.toLowerCase() === request.repo.toLowerCase(), `PR #${mergeBinding.pr} belongs to repository ${mergePr.base.repo.full_name}, not ${request.repo}; проверьте репозиторий и номер PR задачи`);
        verifyAlreadyMergedAttemptPr(request, mergeBinding, mergePr.head?.sha !== request.head);
      }
      if (mergePr.head?.sha === request.head) {
        runHead = request.head;
        shipHead = null;
      } else if (mergePr.merged === true && request.alreadyMerged) {
        need(SHA.test(mergePr.head?.sha ?? ''), `head changed: merged PR #${mergeBinding.pr} has head ${mergePr.head?.sha ?? 'unknown'}, Ship certificate has ${request.head}; проверьте PR задачи в GitHub`);
        need(isAncestorCommit(request.head, mergePr.head.sha),
          `head changed: merged PR #${mergeBinding.pr} has head ${mergePr.head.sha}, Ship certificate has ${request.head}; коммит Ship не является предком влитого коммита — проверьте, что это PR этой задачи и ветку не переписывали после Ship (иначе разберите и закройте задачу вручную)`);
        runHead = mergePr.head.sha;
        shipHead = request.head;
      } else {
        need(false, mergePr.merged
          ? `head changed: merged PR #${mergeBinding.pr} has head ${mergePr.head?.sha ?? 'unknown'}, Ship certificate has ${request.head}; back to Ship`
          : 'head changed; back to Ship');
      }
      need(mergePr.state === 'open' || mergePr.merged === true, 'PR is not open');
      runFile = path.join(deployDir, `${runHead}.json`);
    } else {
      runFile = findDeployRunFile(deployDir, request);
    }
    run = fs.existsSync(runFile) ? readJson(runFile) : null;
    if (command !== 'merge' && run) {
      runHead = run.head;
      shipHead = run.shipHead ?? null;
    }
    let logged = run && phase(run);
    const persist = () => { logged = write(run, logged); };
    // MONO-529 (review 4): repaying an owed state advance accepts the recorded merge after a later change of the deploy block.
    const repaying = command === 'merge' && run?.merge && run.qaRevision === null;
    const headMatchesRun = run && (command === 'merge'
      ? (run.head === runHead && (!shipHead || !run.shipHead || run.shipHead === shipHead))
      : (run.head === request.head || (run.shipHead === request.head && Boolean(run.merge))));
    if (run) need(run.repo === request.repo && run.issue === request.issue && headMatchesRun && (repaying || canonical(run.config) === canonical(deploy)), 'run/config identity changed');
    if (run && !(command === 'merge' && run.supersededBy && !run.merge) &&
        (request.certificate !== undefined || request.pr !== undefined || request.prReport !== undefined)) {
      const bindingHead = run.shipHead && request.head === run.head &&
        (request.prReport?.head === run.shipHead || (typeof request.certificate === 'string' && request.certificate.includes(run.shipHead)))
        ? run.shipHead : request.head;
      const certBinding = shipBinding({ issue: request.issue, head: bindingHead, certificate: request.certificate, pr: request.pr, prReport: request.prReport, repo: request.repo }, request.repo);
      need(run.pr === certBinding.pr, `run belongs to another PR (#${run.pr}, ${request.certificate !== undefined ? 'Ship certificate' : 'Ship report'} is PR #${certBinding.pr})`);
    }
    const readWorkerEntry = () => {
      const registryFile = path.join(request.root, 'workers.json');
      if (!fs.existsSync(registryFile)) return null;
      let workers;
      try { workers = readJson(registryFile); }
      catch (error) {
        if (request.workerAttempt !== undefined) throw error;
        return null;
      }
      if (!workers || typeof workers !== 'object' || Array.isArray(workers)) return null;
      return workers[request.issue] ?? null;
    };
    const isPackRelease = () => {
      if (request.packRelease === true || run?.release === true) return true;
      const worker = readWorkerEntry();
      if (worker?.pins && (request.workerAttempt === undefined || worker.attempt === request.workerAttempt)) {
        try { return effectivePins(worker).release === true; }
        catch (error) {
          if (request.workerAttempt !== undefined) throw error;
          return false;
        }
      }
      return false;
    };
    // null: no gate.json yet; undefined: one that cannot be read, never replaced (MONO-529 review 4).
    const gateOf = () => { try { return readJson(gateFile(request.root, request.issue, runHead)); } catch (error) { return error.code === 'ENOENT' ? null : undefined; } };
    const requestPr = () => {
      if (run?.pr !== undefined) return run.pr;
      if (hasShipEvidence(request)) {
        try { return shipBinding({ ...request, head: runHead }, request.repo).pr; } catch {}
      }
      return undefined;
    };
    const gateRisk = (pr = requestPr()) => {
      const prior = gateOf();
      if (!prior || typeof prior !== 'object') return null;
      if (pr !== undefined && prior.pr !== undefined && prior.pr !== pr) return null;
      return stricterRisk(prior.risk);
    };
    const effectiveRisk = (pr = requestPr()) => stricterRisk(request.risk, run?.risk, gateRisk(pr));
    const requestRelease = () => request.packRelease === true || run?.release === true;
    const tester = () => { try { return testerMode(config, { root: request.root, issue: request.issue, head: request.head, risk: effectiveRisk(), release: requestRelease() }); } catch { return 'gate'; } };
    // MONO-529 (review 4): only a connected product with the merge gate on owes a state advance; merge and closeout agree.
    const qaSource = () => { try { return qaRecipeSource(config); } catch { return null; } };
    const gated = () => Boolean(qaSource()) && tester() === 'gate';
    const withQaBasis = (basis, action) => withQaGateBasis(request.root, request.issue, basis, action);
    const underQaMutex = (gate, action) => {
      refreshQa();
      if (!qaRecipeSource(config)) return underSettings(() => gate(undefined) ?? action());
      let entered = false;
      const locked = () => withQaBasis(undefined, snapshot => {
        entered = true; return underSettings(() => gate(snapshot) ?? action());
      });
      if (gated()) return locked();
      // An optional tester also uses these locks when available. An unwritable
      // QA folder never holds an ungated product.
      try { return locked(); }
      catch (error) { if (entered || error.code === 'QA_MUTEX_BUSY') throw error; return underSettings(() => gate(undefined) ?? action()); }
    };
    // MONO-529 (review 4): an ungated record is read again at outcome, so a pass finished after the merge reaches it.
    const resolveDeployShip = ({ preferAdmission = true, expectedPr } = {}) => {
      const targetRun = run;
      const admission = preferAdmission ? targetRun?.qaAdmission : null;
      const source = hasShipEvidence(admission) ? admission : hasShipEvidence(request) ? request : null;
      if (!source) return undefined;
      const targetHead = targetRun?.head ?? runHead;
      if (shipHead && targetHead !== shipHead && source === request) return undefined;
      return normalizeShipBinding(source, {
        issue: targetRun?.issue ?? request.issue,
        head: targetHead,
        repo: targetRun?.repo ?? request.repo,
        ...(expectedPr !== undefined ? { pr: expectedPr } : targetRun?.pr !== undefined ? { pr: targetRun.pr } : {}),
      });
    };
    const refreshUngated = () => { try {
      const prev = gateOf();
      if (prev?.state !== 'not-connected' || !qaSource()) return;
      const ship = resolveDeployShip();
      if (!ship) return;
      const seen = ungatedTester({ root: request.root, config, issue: request.issue, head: runHead, ship, state: prev.tester?.basis });
      // Only a report read to a verdict is new; a host state that names no task here adds nothing.
      if (Object.values(seen.tester.scopes ?? {}).some(scope => scope?.finished === true && scope.state !== 'none'))
        save(gateFile(request.root, request.issue, runHead), keepConfirmedGate(prev, { issue: prev.issue, head: prev.head, state: prev.state, reason: prev.reason, ...seen, at: now() }));
    } catch { /* an unwritable qa/ never stops the closeout */ } };
    const rollbackFile = target => path.join(request.root, 'landing/rollback', `${target.key}.json`);
    const rollback = target => fs.existsSync(rollbackFile(target)) ? readJson(rollbackFile(target)) : null;
    const archive = target => { const file = rollbackFile(target), value = readJson(file);
      save(path.join(path.dirname(file), 'archive', `${target.key}-${value.head}.json`), { ...value, returnedAt: now() }); fs.unlinkSync(file); };
    const api = (target, endpoint) => JSON.parse(vercel(['api', endpoint, '--scope', target.recipe.team]));
    const domain = target => api(target, `/v13/deployments/${target.recipe.domain}?teamId=${encodeURIComponent(target.recipe.team)}`);
    const project = target => api(target, `/v9/projects/${target.projectId}`);
    const readCommitTree = sha => {
      if (!SHA.test(sha ?? '')) return null;
      if (isGitRepo()) {
        try {
          const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
          const tree = cli('git', ['rev-parse', '--quiet', '--verify', `${sha}^{tree}`], { cwd: request.worktree, env, stdio: ['ignore', 'pipe', 'ignore'] });
          if (SHA.test(tree)) return tree;
        } catch {}
      }
      try {
        const tree = gh(`repos/${request.repo}/commits/${sha}`)?.commit?.tree?.sha;
        return SHA.test(tree ?? '') ? tree : null;
      } catch { return null; }
    };
    const buildAutoCloseOutcome = (targetRun, correctedRef) => {
      const order = ['откатили', 'выкатка упала, прод на старой версии', 'выкатили, не проверено', 'влито, ждёт выпуска', 'выкатили и проверили'];
      const rows = targetRun.targets.map(t => t.recipe.kind === 'pack'
        ? { target: t.index, outcome: order[3], reason: undefined, note: undefined, versionProven: false, proof: undefined }
        : { target: t.index, outcome: order[2], reason: t.recipe.reason, note: undefined, versionProven: false, proof: undefined });
      rows.sort((a, b) => order.indexOf(a.outcome) - order.indexOf(b.outcome));
      return {
        outcome: rows[0]?.outcome ?? null,
        targets: rows,
        followups: targetRun.followups ?? [],
        noTargets: false,
        projectUpdateAllowed: false,
        ...(targetRun.shipHead ? { head: targetRun.head, shipHead: targetRun.shipHead } : {}),
        ...(correctedRef ? { correctedBy: { issue: correctedRef.issue, head: correctedRef.head, pr: correctedRef.pr, merge: correctedRef.merge } } : {}),
        ...(targetRun.size ? { size: targetRun.size, sizeLine: targetRun.sizeLine ?? formatSizeLine(targetRun.size) } : {}),
        ...qaOutcome(request.root, targetRun),
      };
    };
    const canAutoClose = (targetRun, landingReady) => !targetRun.closedAt
      && landingReady
      && !targetRun.release
      && !isPackRelease()
      && !request.packResult
      && targetRun.targets.length > 0
      && targetRun.targets.every(target => target.recipe.kind === 'none' || target.recipe.kind === 'pack');
    const provenDescendantOnTarget = (targetKey, kind, baseSha) => {
      for (const file of filesIn(path.dirname(runFile))) {
        if (file === runFile) continue;
        const row = readJson(file);
        if (!row || row.head === run?.head || row.repo !== (run?.repo ?? request.repo) || row.supersededBy) continue;
        const match = (row.targets ?? []).find(t => t.key === targetKey && t.proof && !t.rolledBack && !t.failed);
        if (!match) continue;
        const proofSha = kind === 'vercel' ? commit(match.proof) : match.proof.id;
        if (SHA.test(proofSha ?? '') && proofSha !== baseSha && isDescendantCommit(baseSha, proofSha)) {
          return { sha: proofSha, proof: match.proof, head: row.head, issue: row.issue };
        }
      }
      return null;
    };
    const readGuardRecord = sha => {
      const file = path.join(request.root, 'landing/guard', `${sha}.json`);
      return fs.existsSync(file) ? readJson(file) : null;
    };
    const validGuardAuth = (record, sha, repo, issue) => Boolean(record
      && record.repo === repo
      && canonical(record.validation) === canonical(config.landing?.validation)
      && record.corrective?.redSha === sha
      && (issue ? record.corrective.issue === issue : /^[A-Z][A-Z0-9]*-\d+$/.test(record.corrective.issue ?? '')));
    const verifiedCorrectiveLanding = subject => {
      if (!config.landing?.validation || !SHA.test(subject?.merge ?? '')) return null;
      const allRuns = filesIn(path.dirname(runFile)).map(file => readJson(file));
      const seen = new Set([subject.head]);
      const chainHeads = [];
      let cur = subject;
      while (true) {
        const guardRecord = readGuardRecord(cur.merge);
        if (!validGuardAuth(guardRecord, cur.merge, cur.repo)) return null;
        const issue = guardRecord.corrective.issue;
        const matches = allRuns.filter(row => !seen.has(row.head)
          && row.repo === cur.repo
          && row.issue === issue
          && row.correctiveFor === cur.merge
          && SHA.test(row.merge ?? '')
          && row.merge !== cur.merge);
        if (matches.length !== 1) return null;
        const next = matches[0];
        if (next.qaRevision === null && gated()) return null;
        if (!follows(cur.merge, next.merge)) return null;
        seen.add(next.head);
        chainHeads.push(next.head);
        if (next.landing?.code === 0 && next.landing.sha === next.merge) {
          return { issue: next.issue, head: next.head, pr: next.pr, merge: next.merge, sha: next.merge, redSha: subject.merge, landing: next.landing, chainHeads };
        }
        cur = next;
      }
    };
    const runTargetCommand = (t, verb, sha = null, timeoutMs = cliTimeoutMs) => {
      const startedAt = Date.now();
      const shArgs = sha == null
        ? ['-c', `${t.recipe.command} ${verb}`]
        : ['-c', `${t.recipe.command} ${verb} "$1"`, 'deploy-local', sha];
      try {
        return cli('sh', shArgs, { cwd: request.worktree, timeout: timeoutMs });
      } catch (error) {
        if (error?.code === 'ETIMEDOUT') throw formatTargetTimeout(verb, Date.now() - startedAt, timeoutMs);
        throw error;
      }
    };
    const readTargetStatus = t => JSON.parse(runTargetCommand(t, 'status'));
    const quick = (target, address) => {
      let result = 'green', reason = '';
      try { cli('sh', isCommandTarget(target) ? ['-c', target.recipe.check] : ['-c', `${target.recipe.check} "$1"`, 'deploy-check', address], { cwd: request.worktree }); }
      catch (error) { result = 'red'; reason = String(error.stderr ?? error.message).slice(0, 1500); }
      const check = { id: target.proof.id, url: address, kind: 'quick', surface: isCommandTarget(target) ? 'local' : 'domain', result, reason, attempt: target.checks.filter(c => c.id === target.proof.id && c.kind === 'quick' && c.surface === 'domain').length + 1, at: now() };
      target.checks.push(check); persist(); return check;
    };
    const health = (target, message = 'restored production quick check failed; Stop') => need(quick(target, isCommandTarget(target) ? '' : url(target.recipe.domain)).result === 'green', message);
    const followup = (target, reason, kind = 'repair') => {
      if (!(run.followups ??= []).some(row => row.target === target.key && row.reason === reason)) run.followups.push({ target: target.key, reason, kind }); persist(); };
    const stopped = (reason, target, browser = false, customLines = null) => {
      let production = 'не подтверждён';
      if (browser && target?.recipe.kind === 'vercel') try {
        const current = domain(target), rb = rollback(target);
        if (ready(current)) production = current.id === (rb?.rollback.id ?? target.baseline?.id) ? 'на прошлой версии'
          : current.id === target.proof?.id ? 'на новой версии' : 'на версии, которую этот запуск не подтвердил';
      } catch { /* The owner line must preserve unavailable production identity. */ }
      const lines = customLines ?? (browser ? [
        `Стоп в ${config.projectName}: проверка недоступна.`,
        `Сделал: проверить ${rollback(target)?.fix ? 'сборку починки' : 'новую сборку'} без браузера со входом Vercel не смог; прод сейчас ${production}.`,
        'От тебя: дай браузер со входом Vercel.'
      ] : [`Стоп в ${config.projectName}: ${reason}.`]);
      run.stop = { reason, target: target?.key, browser, ...(customLines ? { lines: customLines } : {}), at: now() }; persist();
      return { state: 'stopped', outcome: null, open: true, reason, followups: run.followups ?? [], lines };
    };
    const flagMatches = async (target, expected, deadline = now() + 30_000) => {
      while (project(target).autoAssignCustomDomains !== expected) { need(now() < deadline, 'rollback file and Vercel disagree'); await sleep(Math.min(1_000, deadline - now())); }
    };
    if (command === 'merge') {
      const binding = mergeBinding;
      const pr = mergePr;
      const entry = !pr.merged ? requireCurrentAttempt(request) : null;
      // A head superseded before it merged (MONO-529) that comes back as the PR head starts a fresh run.
      if (run?.supersededBy && !run.merge) run = null;
      if (run) need(run.pr === binding.pr, 'run belongs to another PR');
      // MONO-529 (review 3, P1 1): only a confirmed merge advances qa/state.json (its row gets GitHub's merge time), on every
      // path: a lost merge answer or a failed write is repaired by the next merge call. A merge that owes it (qaRevision
      // null) holds every gated merge on this root; with the gate on it is not reported and its run does not close.
      const recordQaMerge = merged => {
        if (run.qaRevision === undefined && gated()) run.qaRevision = null;
        persist(); // Without the gate the advance is tried on every call and never owed.
        if (run.qaRevision === null || (run.qaRevision === undefined && (qaSource() || fs.existsSync(path.join(request.root, 'qa/state.json'))))) try { run.qaRevision = advanceHostState(request.root, { issue: request.issue, head: runHead, at: merged.merged_at }); persist(); }
        catch (error) { if (gated()) throw new Error(`deploy: merge confirmed, qa/state.json not advanced (${error.message}); repeat merge`); }
      };
      // GitHub's merge fact, then the state advance; right after `gh pr merge` this runs under the same state mutex.
      let mergeConfirmed = false;
      const confirmMerge = () => {
        if (mergeConfirmed) return;
        const merged = gh(`repos/${request.repo}/pulls/${binding.pr}`);
        need(merged.merged && merged.head.sha === runHead && SHA.test(merged.merge_commit_sha) && Number.isFinite(stamp(merged.merged_at)), 'merge not confirmed');
        run.merge = merged.merge_commit_sha; run.mergedAt = stamp(merged.merged_at);
        recordQaMerge(merged);
        mergeConfirmed = true;
      };
      // MONO-532 (R9): a merge without the tester carries its line (по запросу, ещё не настроен, не подключён) to the closeout.
      let testerLine = null;
      let files = null;
      let prValidationGreen = false;
      // The landing work after a confirmed merge (pack install record, main check) is done on every path to success.
      const finish = async () => {
        confirmMerge();
        if (run.correctiveFor) {
          for (const file of filesIn(path.dirname(runFile))) {
            if (file === runFile) continue;
            const pred = readJson(file);
            if (!pred.closedAt && pred.repo === run.repo && pred.merge === run.correctiveFor) {
              const link = { issue: run.issue, head: run.head, pr: run.pr, merge: run.merge, redSha: run.correctiveFor };
              if (canonical(pred.corrective) !== canonical(link)) { pred.corrective = link; save(file, pred); }
              break;
            }
          }
        }
        if (!run.size) {
          const size = resolveMergeSize(request, entry, pr, files, runHead);
          if (size) { run.size = size; run.sizeLine = formatSizeLine(size); persist(); }
        }
        if (run.targets.some(target => target.recipe.kind === 'pack') && config.landing) {
          const entry = readWorkerEntry();
          if (entry?.attempt) cli(process.execPath, [path.join(scripts, 'orchestrator/landing-drain.mjs'), 'record', '--root', request.root, '--issue', request.issue, '--attempt', String(entry.attempt), '--pr', String(binding.pr), '--repo', request.repo, '--config', request.config]);
        }
        let corrected = null;
        if (config.landing?.validation) {
          const validationCheck = config.landing.validation.check;
          let verifiedByPrCi = false;
          if (prValidationGreen && !readGuardRecord(run.merge)?.lastResult) {
            const headTree = readCommitTree(runHead);
            const mergeTree = headTree ? readCommitTree(run.merge) : null;
            if (headTree && mergeTree && headTree === mergeTree) {
              run.landing = {
                code: 0,
                outcome: 'pass',
                reason: 'verified by PR CI on identical tree',
                sha: run.merge,
                check: validationCheck,
                tree: mergeTree,
                conclusion: 'pr-ci-tree',
                verifiedByPrCi: true,
              };
              verifiedByPrCi = true;
            }
          }
          if (!verifiedByPrCi) {
            run.landing = await landingCheck({ root: request.root, repo: request.repo, sha: run.merge, config: request.config });
            if (run.landing?.reason?.startsWith('completed/')) {
              run.landing = { ...run.landing, conclusion: run.landing.reason.slice('completed/'.length) };
            }
          }
          corrected = verifiedCorrectiveLanding(run);
          persist();
        }
        const landingReady = !config.landing?.validation || (run.landing?.code === 0 && run.landing.sha === run.merge) || Boolean(corrected);
        if (canAutoClose(run, landingReady)) {
          run.outcome = buildAutoCloseOutcome(run, corrected);
          run.closedAt = now();
          run.autoClosed = true;
          persist();
        }
        const mergeGate = gateOf();
        const mergePending = mergeGate?.state === 'passed'
          ? qaPublicationPending({ root: request.root, issue: request.issue, head: runHead, state: run.qaAdmission?.state }) : [];
        return { state: run.landing && run.landing.code !== 0 && !corrected ? 'waiting-validation' : 'merged', head: run.head,
          ...(run.shipHead ? { shipHead: run.shipHead } : {}),
          merge: run.merge, landing: run.landing,
          ...(run.closedAt ? { closed: true, closedAt: run.closedAt, outcome: run.outcome?.outcome ?? null } : {}),
          ...(corrected ? { correctedBy: { issue: corrected.issue, head: corrected.head, pr: corrected.pr, merge: corrected.merge } } : {}),
          targets: run.targets.map(target => target.index),
          ...(testerLine ? { tester: testerLine } : {}),
          ...qaPublicationFields(mergePending),
          ...(run.shipHead ? qaOutcome(request.root, run) : {}),
          ...(run.size ? { size: run.size, sizeLine: run.sizeLine ?? formatSizeLine(run.size) } : {}) };
      };
      // Repaying that debt skips the QA read, rollback and repair checks, never the landing work.
      if (run?.merge && run.qaRevision === null && pr.merged) return finish();
      let fileError;
      try { files = pages(`repos/${request.repo}/pulls/${binding.pr}/files`); }
      catch (error) { fileError = error.message; }
      const complete = Number.isSafeInteger(pr.changed_files) && pr.changed_files >= 0 && Array.isArray(files) &&
        files.length === pr.changed_files && files.every(file => typeof file?.filename === 'string' && file.filename.length);
      if (!complete) {
        const reason = `PR file list ${fileError ? `unavailable: ${fileError}` : `incomplete: expected ${pr.changed_files}, read ${files?.length ?? 0}`}`;
        return { state: 'blocked', outcome: null, targets: (deploy?.targets ?? []).map((_, index) => index), reason, lines: [`Не вливаю: ${reason}.`] };
      }
      if (request.afk && !pr.merged && files.some(file => /(^|\/)migrations\//.test(file.filename) &&
        (typeof file.patch !== 'string' || !file.patch.trim() || file.patch.split('\n').some(line => /^\+[^+]/.test(line) && /\b(drop|rename|truncate)\b/i.test(line))))) return { state: 'waiting-morning', outcome: null, reason: 'destructive migration' };
      // MONO-520 (U7): QA runs before the repair binding and before any run record, so a refusal leaves
      // neither an open run nor a bound repair; its four lists go to qa/<KEY>/<head>/gate.json either way.
      const qaRefusal = (snapshot, merged = false) => {
        // A merge whose qa/state.json advance is still owed (open or closed run) leaves every snapshot stale.
        const owed = !pr.merged && gated()
          && filesIn(path.dirname(runFile)).map(file => readJson(file)).find(row => row.head !== runHead && row.merge && row.qaRevision === null);
        if (owed) return { state: 'blocked', outcome: null, qa: 'waiting', reason: `QA: merge of ${owed.issue} (${owed.head}) is not recorded in qa/state.json; repeat its deploy merge`,
          lines: ['Не вливаю: прошлое вливание не записано в состояние тестировщика.'] };
        const mergeShip = resolveDeployShip({ preferAdmission: false, expectedPr: binding.pr });
        const risk = effectiveRisk(binding.pr);
        let qa;
        try { qa = requireQaPassed({ root: request.root, config, issue: request.issue, head: runHead,
          ...(risk ? { risk } : {}), ...(requestRelease() ? { release: true } : {}),
          ...(mergeShip ? { ship: mergeShip } : {}),
          ...(snapshot ? { state: snapshot } : {}) }); }
        catch (error) { if (!error.qa) throw error; qa = error.qa; }
        testerLine = qa.state === 'not-connected' ? qa.reason : null;
        // The latest check replaces an earlier gate.json of this head, so a stale pass never reaches the outcome.
        const file = gateFile(request.root, request.issue, runHead);
        // MONO-529 (finding 10): a connected product with the merge gate off records its ungated merge too, so the
        // polish input can tell «merged without the tester» from a missing record.
        const value = () => ({ issue: request.issue, head: runHead, ...(binding?.pr !== undefined ? { pr: binding.pr } : {}), ...(risk ? { risk } : {}), state: qa.state, reason: qa.reason, lists: qa.lists ?? null,
          ...(typeof qa.polish === 'string' ? { polish: qa.polish } : {}), ...(qa.closesProject ? { closesProject: true } : {}),
          ...(qa.projectOpen ? { projectOpen: qa.projectOpen } : {}), ...(qa.closedRemarks ? { closedRemarks: qa.closedRemarks } : {}),
          ...(qa.tester ? { tester: qa.tester } : {}), at: now() });
        // MONO-529 (review 4): on a merged PR the rows already recorded stay; before the merge the latest check replaces.
        const record = () => {
          const prev = merged ? gateOf() : null;
          if (prev !== undefined) {
            const kept = merged ? keepConfirmedGate(prev, value()) : value();
            save(file, kept);
            // The confirmed gate stays the answer even when the recorded risk is gone by closeout.
            if (merged && kept.state === 'passed') testerLine = null;
          }
        };
        let seen = null;
        if (qa.state === 'not-connected' && qaRecipeSource(config)) {
          try { seen = ungatedTester({ root: request.root, config, issue: request.issue, head: runHead, ...(mergeShip ? { ship: mergeShip } : {}), state: snapshot }); }
          catch { /* the polish input then asks for it */ }
        }
        // MONO-1135: unattended, a failure recorded on this head holds any task, and stays recorded, until a pass on it is
        // green; risk changed since does not lift it, only the owner's `qa.enabled: false` does. A fresh failure replaces it below.
        const prior = request.afk && !merged && config?.qa?.enabled !== false ? gateOf() : null;
        if (prior?.state === 'failed' && !['passed', 'failed'].includes(qa.state) && seen?.tester?.state !== 'passed') return { state: 'blocked', outcome: null, qa: 'failed',
          reason: prior.reason, lists: prior.lists ?? undefined, lines: ['Не вливаю: тестировщик держит задачу.'] };
        if (qa.state === 'not-connected') {
          // MONO-529 (finding 10): a connected product with the merge gate off records its ungated merge too, with the
          // lists of a tester pass that did run on this head (an optional pass still feeds the polish task); an
          // unwritable qa/ never stops the merge.
          // MONO-529 (review 3): the decision (merged without the tester, `state`) and the outcome of the tester pass
          // (`tester`) are kept apart. Finished (a complete polish source): a passed pass, or none saved for a scope
          // (`expectations`). A failed one reaches the closeout with its lists but is not finished: a red task verdict
          // stops the read before an open project pass. A pass open or an unclosed/unauthenticated report is not finished.
          if (seen) { qa = { ...qa, ...seen }; try { record(); } catch { /* an unwritable qa/ never stops the merge */ } }
        } else if (qa.lists || fs.existsSync(file) || risk) record();
        if (!['passed', 'not-connected'].includes(qa.state)) return { state: 'blocked', outcome: null, qa: qa.state, reason: qa.reason, lists: qa.lists,
          lines: [`Не вливаю: ${qa.state === 'waiting' ? 'нет итога тестировщика на этой сборке' : 'тестировщик держит задачу'}.`] };
        return null;
      };
      const elevateRunRisk = () => {
        if (!run || run.closedAt) return;
        const nextRisk = effectiveRisk();
        if (nextRisk && run.risk !== nextRisk) { run.risk = nextRisk; persist(); }
      };
      if (!pr.merged) { elevateRunRisk(); const refusal = qaRefusal(); if (refusal) return refusal; }
      // MONO-529 (finding 10): a PR Deploy first sees already merged still gets the gate.json of its head (the lists of
      // that build for the polish task); nothing is refused, the merge already happened.
      // A gate.json left unfinished by such a backfill (waiting, failed: no host state or report yet) is read again.
      else {
        let recorded = null; try { recorded = readJson(gateFile(request.root, request.issue, runHead)); } catch {}
        // A record Deploy wrote before a merge it never confirmed (gh refused, the PR merged elsewhere) is provisional.
        // An ungated record (not-connected) is read again on every call: a tester pass run on request later on this head
        // still brings its lists (Greptile, MONO-529).
        if (!run?.merge || recorded?.state !== 'passed') qaRefusal(undefined, true);
      }
      // MONO-529 (finding 6): a run of an earlier head of this PR that never merged (gh refused it, or the host stopped
      // before) is superseded by the current head of the same PR instead of blocking it.
      const runs = filesIn(path.dirname(runFile)).map(file => ({ file, row: readJson(file) }));
      for (const { file, row } of runs) if (row.head !== runHead && !row.closedAt && !row.merge
        && row.pr === binding.pr && row.issue === request.issue && row.repo === request.repo) {
        row.closedAt = now(); row.supersededBy = runHead; save(file, row);
      }
      if (!run) {
        const risk = effectiveRisk();
        run = { head: runHead, ...(shipHead ? { shipHead } : {}), ...(request.alreadyMerged ? { alreadyMerged: true } : {}), ...(risk ? { risk } : {}), repo: request.repo, issue: request.issue, pr: binding.pr, config: deploy, createdAt: now(), intents: {}, targets: (deploy?.targets ?? []).map((recipe, index) => ({ key: digest(recipe).slice(0, 16), index, recipe, checks: [] })).filter(target => affected(target.recipe, files.flatMap(file => [file.filename, file.previous_filename].filter(Boolean)))) };
        if (productId(config) === 'mono') run.workbenchRequired = true;
        if (isPackRelease()) run.release = true;
        for (const target of run.targets) if (target.recipe.kind === 'vercel') {
          const current = domain(target);
          target.projectId = current.projectId;
          target.baseline = current;
          if (pr.merged && SHA.test(pr.merge_commit_sha ?? '') && target.projectId) {
            const containsMerge = deployment => {
              const sha = commit(deployment);
              return SHA.test(sha ?? '') && (sha === pr.merge_commit_sha || follows(pr.merge_commit_sha, sha));
            };
            if (containsMerge(current)) {
              const p = project(target);
              const candidates = [...(p.latestDeployments ?? []), p.targets?.production]
                .filter(item => ready(item) && item.id && item.url && SHA.test(commit(item) ?? '') && !containsMerge(item))
                .sort((a, b) => (stamp(b.readyAt ?? b.createdAt ?? 0) || 0) - (stamp(a.readyAt ?? a.createdAt ?? 0) || 0));
              if (candidates[0]) {
                const prev = api(target, `/v13/deployments/${candidates[0].id}`);
                if (ready(prev) && prev.id && prev.url) target.baseline = { ...prev, projectId: prev.projectId ?? target.projectId };
              }
            }
          }
          need(ready(target.baseline) && target.baseline.id && target.baseline.url && target.projectId, 'production rollback target unavailable');
        }
      }
      if (shipHead && !run.shipHead) run.shipHead = shipHead;
      if (request.alreadyMerged && !run.alreadyMerged) run.alreadyMerged = true;
      if (!run.release && isPackRelease()) run.release = true;
      const mergedRisk = effectiveRisk();
      if (mergedRisk && run.risk !== mergedRisk) run.risk = mergedRisk;
      delete run.prValidationCheck;
      const keepQaAdmission = snapshot => {
        const ship = resolveDeployShip({ preferAdmission: false, expectedPr: binding.pr });
        run.qaAdmission = {
          ship,
          ...(request.certificate !== undefined ? { shipCertificate: request.certificate } : {}),
          state: qaGateBasis(request.root, request.issue, snapshot),
        };
      };
      for (const file of filesIn(path.join(request.root, 'landing/rollback')))
        need(run.targets.some(target => path.basename(file) === `${target.key}.json`), 'product on rollback; repair must affect recorded target');
      // MONO-529 (finding 6): the repair binding is checked here and written only right before the merge, after the
      // last QA check: a head refused later (Ship checks, a red QA) never binds the repair, and a bound head of this PR
      // that never merged gives way to the next head of the same PR.
      const repairs = [];
      for (const target of run.targets) {
        const rb = rollback(target);
        if (target.recipe.kind === 'vercel') {
          await flagMatches(target, !rb || rb.phase === 'awaiting-prod');
        }
        if (rb) {
          need(request.fix === rb.issue && request.issue === rb.issue, 'product on rollback; only recorded repair Issue allowed');
          const attempt = { issue: request.issue, pr: binding.pr, head: runHead };
          const boundRun = rb.fix && path.join(path.dirname(runFile), `${rb.fix.head}.json`);
          const unmergedBinding = rb.fix && rb.fix.issue === attempt.issue && rb.fix.pr === attempt.pr
            && SHA.test(rb.fix.head ?? '') && !(fs.existsSync(boundRun) && readJson(boundRun).merge);
          need(!rb.fix || canonical(rb.fix) === canonical(attempt) || unmergedBinding, 'repair attempt belongs to another PR/head');
          if (!rb.fix || canonical(rb.fix) !== canonical(attempt)) repairs.push({ target, rb, attempt });
        }
      }
      const bindRepairs = () => { for (const { target, rb, attempt } of repairs) { rb.fix = attempt; save(rollbackFile(target), rb); } };
      if (pr.merged) bindRepairs();
      if (!pr.merged) {
        if (config.landing?.validation) {
          const tip = gh(`repos/${request.repo}/commits/main`).sha;
          const validationCheck = config.landing.validation.check;
          const existingGuard = readGuardRecord(tip);
          const cachedTipRun = existingGuard?.lastResult?.code !== 1
            ? runs.find(({ row }) => row.repo === request.repo && row.merge === tip
                && row.landing?.code === 0 && row.landing.sha === tip
                && (row.landing.check ?? validationCheck) === validationCheck)?.row ?? null
            : null;
          let tipVerified = false;
          if (cachedTipRun) {
            let liveEval = null;
            try { liveEval = evaluateNamedCheckRuns(readCommitCheckRuns(request.repo, tip), validationCheck); }
            catch { liveEval = null; }
            if (liveEval) {
              const liveConclusion = liveEval.state === 'completed' ? liveEval.conclusion : liveEval.state;
              const cachedConclusion = cachedTipRun.landing.conclusion ?? (cachedTipRun.landing.verifiedByPrCi ? 'pr-ci-tree' : 'success');
              if (cachedTipRun.landing.verifiedByPrCi === true) {
                tipVerified = liveConclusion === 'absent' || liveConclusion === 'pending' || liveConclusion === 'success';
              } else {
                tipVerified = liveEval.state === 'completed' && liveConclusion === 'success' && cachedConclusion === 'success';
              }
            }
          }
          if (tipVerified) {
            delete run.correctiveFor;
          } else {
            const guard = await landingCheck({ root: request.root, config: request.config, repo: request.repo, sha: tip });
            const record = readGuardRecord(tip);
            need(guard.code !== 2, `landing tip validation unfinished${guard.reason ? ` (${guard.reason})` : ''}; repeat deploy merge`);
            need(guard.code === 0 || (guard.code === 1 && validGuardAuth(record, tip, request.repo, request.issue)), 'landing tip is red; corrective authorization required');
            if (guard.code === 1) run.correctiveFor = tip;
            else delete run.correctiveFor;
          }
        }
        const snapshot = readShipSnapshot(request.repo, binding.pr, Infinity, 0);
        need(snapshot.head === request.head && snapshot.state === 'OPEN', 'head changed; back to Ship');
        const bots = shipBotChecks(config);
        if (typeof request.checkSnapshot === 'function') {
          const block = request.checkSnapshot(snapshot, bots);
          if (block && block.kind !== 'clean') {
            return { state: 'blocked', outcome: null, block, reason: block.reason ?? 'merge blocked by PR snapshot' };
          }
        }
        const required = requiredShipChecks(snapshot, { botChecks: bots });
        const checkName = check => check.name ?? check.context;
        const isGreen = check => check.head === request.head && (check.__typename === 'StatusContext' ? check.state === 'SUCCESS' : check.status === 'COMPLETED' && ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.conclusion));
        const isOptional = check =>
          isBotCheck(check, snapshot, { botChecks: bots }) ||
          (required.length > 0 && !required.includes(checkName(check)));
        const onHead = latestChecksForHead(snapshot.checks, request.head);
        const blockingChecks = onHead.filter(check => !isOptional(check));
        const headBlockingNames = new Set(blockingChecks.map(checkName));
        const staleBlocking = snapshot.checks.some(check =>
          check.head !== request.head && !isOptional(check) && !headBlockingNames.has(checkName(check)));
        const optionalNotGreen = onHead.some(check => isOptional(check) && !isGreen(check));
        const allBlockingGreen = !staleBlocking && blockingChecks.every(isGreen) &&
          (required.length === 0 || required.every(name => blockingChecks.some(check => checkName(check) === name && isGreen(check))));
        const prUrl = `https://github.com/${request.repo}/pull/${binding.pr}`;
        if ((snapshot.mergeStateStatus === 'BLOCKED' || pr.mergeable_state === 'blocked') && allBlockingGreen) {
          const openThread = (snapshot.threads ?? []).find(thread => thread?.isResolved !== true);
          need(!openThread, `unresolved review thread ${openThread?.id ?? 'unknown'} (${prUrl}); resolve review threads on GitHub`);
        }
        need((snapshot.mergeStateStatus === 'CLEAN' && pr.mergeable_state === 'clean') ||
          (optionalNotGreen && snapshot.mergeable === 'MERGEABLE' && snapshot.mergeStateStatus === 'UNSTABLE' && pr.mergeable_state === 'unstable'), 'merge state is not clean');
        need(allBlockingGreen, 'checks unfinished or red');
        let publications;
        try {
          publications = readPrPublications(request.repo, binding.pr, { includeReviews: true });
        } catch (error) {
          if (error?.status == null && error?.signal == null && error?.code == null && !error?.stderr) throw error;
          const detail = (error.stderr?.toString().trim() || error.message).replace(/\s+/g, ' ');
          const reason = `final PR remarks read failed: ${detail}; repeat deploy merge`;
          return { state: 'waiting-remarks', outcome: null, reason, lines: [reason] };
        }
        if (!SHA.test(publications.pr?.head?.sha ?? '') || !['open', 'closed'].includes(publications.pr.state)) {
          const reason = 'final PR remarks read failed: PR head or state incomplete in GitHub response; repeat deploy merge';
          return { state: 'waiting-remarks', outcome: null, reason, lines: [reason] };
        }
        need(publications.pr.head.sha === request.head && publications.pr.state === 'open', 'head changed or PR closed; back to Ship');
        const prData = { snapshot, ...publications };
        const refusal = mergeRemarkRefusal(prData, request, binding, entry, bots);
        need(!refusal, refusal);
        prValidationGreen = false;
        if (config.landing?.validation?.check) {
          const matching = snapshot.checks.filter(check =>
            checkName(check) === config.landing.validation.check && check.head === request.head);
          const anyPending = matching.some(check =>
            check.__typename === 'StatusContext' ? check.state === 'PENDING' : check.status !== 'COMPLETED');
          if (matching.length > 0 && !anyPending) {
            const checkTs = check => Date.parse(check.completedAt ?? check.createdAt ?? check.startedAt ?? '') || 0;
            const checkSuccess = check => check.__typename === 'StatusContext'
              ? check.state === 'SUCCESS'
              : check.status === 'COMPLETED' && check.conclusion === 'SUCCESS';
            const maxTs = Math.max(...matching.map(checkTs));
            const latestChecks = matching.filter(check => checkTs(check) === maxTs);
            prValidationGreen = latestChecks.every(checkSuccess);
          }
        }
        // MONO-529 (finding 6): QA is read again right before the merge; a pass started or settled on this SHA since the
        // first check holds it, and gate.json keeps the lists of this last check. The task mutexes of every task the gate
        // may consult (this task and its project's tasks) are held from that check through `gh pr merge`, so no host
        // step starts or settles a pass in between.
        let lateGated = false, lateDigest = null;
        const late = underQaMutex(snapshot => {
          lateGated = gated(); lateDigest = recipeDigest();
          const refusal = qaRefusal(snapshot);
          if (!refusal && lateGated) keepQaAdmission(snapshot);
          return refusal;
        }, () => {
          const currentAttempt = requireCurrentAttempt(request);
          // MONO-532: the settings lock holds since the QA check; a change made without it (an edit by hand) still stops
          // the merge: the tester decision and the recipe fingerprint must be the checked ones.
          refreshQa();
          need(gated() === lateGated && recipeDigest() === lateDigest, 'the tester settings changed since the QA check; repeat deploy merge');
          if (currentAttempt !== entry) {
            const lateRefusal = mergeRemarkRefusal(prData, request, binding, currentAttempt, bots);
            need(!lateRefusal, lateRefusal);
          }
          if (request.afk) {
            let halted = false;
            try { halted = readJson(path.join(request.root, 'control.json'))?.halt === true; } catch {}
            need(!halted, 'control.halt is true; merge skipped');
          }
          // Only a merge that passed the last checks reserves the deploy run and rollback target.
          bindRepairs();
          persist(); // Immutable pre-merge rollback target is read back before gh writes.
          try {
            cli('gh', ['pr', 'merge', String(binding.pr), '--repo', request.repo, '--squash', '--match-head-commit', request.head]);
          } catch (error) {
            const detail = (error?.stderr?.toString().trim() || error?.message || '').replace(/\s+/g, ' ');
            if (/(?:review threads?|conversations?|comments?).*resolved|unresolved.*(?:thread|conversation)/i.test(detail)) {
              need(false, `unresolved review thread blocked by GitHub branch rule (${prUrl}): ${detail}`);
            }
            throw error;
          }
          confirmMerge(); // before the state mutex is released: no snapshot read in between can predate the advance
          return null;
        });
        if (late) return late;
      }
      return finish();
    }
    need(run?.merge, 'merged run required');
    const target = run.targets.find(row => row.index === Number(request.target));
    if (command === 'rollback' && request.repairIssue && target?.rolledBack) {
      const rb = rollback(target);
      need(/^[A-Z][A-Z0-9]*-\d+$/.test(request.repairIssue) && rb?.head === run.head && (!rb.issue || rb.issue === request.repairIssue), 'repair Issue binding conflicts');
      if (isCommandTarget(target) && target.restoreStopReason) {
        const live = readTargetStatus(target);
        const expectedSha = rb.rollback?.processCommit ?? target.baseline?.processCommit;
        need(live.copyCommit === expectedSha && live.processCommit === expectedSha && !live.installing && !live.restoring,
          `${versionLabel(target)} изменилась после отката; привязка repair Issue не снимает стоп`);
      }
      rb.issue = request.repairIssue; save(rollbackFile(target), rb);
      if (target.restoreStopReason && run.stop?.target === target.key) {
        delete target.restoreStopReason;
        delete target.restoreUnverifiedCommit;
        delete run.stop;
      }
      persist();
      return { state: 'repair-bound', outcome: 'откатили' };
    }
    // MONO-529: a gate.json recorded again after the closeout (a repaired backfill) still reaches the closed outcome.
    // An ungated outcome is read again: an on-request pass finished after the closeout still brings its lists.
    const noneTargets = run.targets.filter(t => t.recipe.kind === 'none');
    const hasNoneTarget = noneTargets.length > 0;
    const hasPackTarget = run.targets.some(t => t.recipe.kind === 'pack');
    const isAutoClosed = Boolean(run.autoClosed);
    const uncheckedNone = noneTargets.filter(t => !t.checks.some(c => c.surface === 'none'));
    const allNoneChecked = hasNoneTarget && uncheckedNone.length === 0;
    const upgradingNone = isAutoClosed && hasNoneTarget
      && ((command === 'check' && request.surface === 'none') || (command === 'outcome' && allNoneChecked));
    const upgradingPack = isAutoClosed && hasPackTarget
      && command === 'outcome' && (Boolean(request.packResult) || request.packRelease === true);
    if (upgradingPack) {
      delete run.closedAt; delete run.outcome; delete run.autoClosed; run.release = true; persist();
    }
    if (run.closedAt && !upgradingNone) {
      if (command === 'check') need(false, 'выкладка уже закрыта: итог зафиксирован, проверка не записана');
      // A none target closed on merge stays open to its check: an early outcome only says so.
      const awaitingNone = command === 'outcome' && isAutoClosed && hasNoneTarget;
      const hint = awaitingNone ? {
        hint: noneTargets.length > 1
          ? `цели none: сначала check (surface none, observed) для каждой цели (остались: ${uncheckedNone.map(t => t.index).join(', ')}), потом outcome; итог пока «выкатили, не проверено»`
          : 'цель none: сначала check (surface none, observed), потом outcome; итог пока «выкатили, не проверено»',
      } : {};
      if (command === 'outcome') {
        if (run.autoClosed && !awaitingNone) { delete run.autoClosed; persist(); }
        refreshUngated();
      }
      if (run.outcome?.qa && run.outcome.qa.state === 'passed') {
        const pending = command === 'outcome' ? qaPublicationPending({ root: request.root, issue: run.issue, head: runHead, state: run.qaAdmission?.state }) : [];
        return { state: 'closed', ...run.outcome, ...qaPublicationFields(pending), ...hint };
      }
      // An ungated or unverified outcome is never taken from the cache: a pass finished later brings its lists, one started later none.
      const { qa: _cached, ...rest } = run.outcome ?? {};
      const freshQa = qaOutcome(request.root, run);
      const pending = command === 'outcome' && freshQa.qa?.state === 'passed'
        ? qaPublicationPending({ root: request.root, issue: run.issue, head: runHead, state: run.qaAdmission?.state }) : [];
      return { state: 'closed', ...rest, ...(run.shipHead ? { head: run.head, shipHead: run.shipHead } : {}), ...freshQa, ...qaPublicationFields(pending), ...hint };
    }
    const directLandingGreen = !config.landing?.validation || (run.landing?.code === 0 && run.landing.sha === run.merge);
    const corrected = config.landing?.validation ? verifiedCorrectiveLanding(run) : null;
    if (config.landing?.validation && !directLandingGreen && !corrected && ['local', 'prove', 'return', 'outcome'].includes(command))
      return { state: 'waiting-validation', outcome: null, open: true, reason: 'green landing-guard check on merge commit not recorded; resume merge', landing: run.landing ?? null };
    const deploySha = corrected?.sha ?? run.merge;
    // Retain the merge's QA basis when available. Older runs consult current
    // host state and have to pass the same gate before any new release write.
    const admitRelease = state => {
      if (!gated()) return null;
      let ship;
      try { ship = resolveDeployShip(); }
      catch (error) {
        const qa = { state: 'failed', reason: `QA: ${error.message}` };
        throw Object.assign(new Error(`QA: failed: ${error.message}`), { qa });
      }
      const risk = effectiveRisk();
      return requireQaPassed({ root: request.root, config, issue: run.issue, head: run.head,
        ...(risk ? { risk } : {}), ...(requestRelease() ? { release: true } : {}),
        ...(ship ? { ship } : {}), state });
    };
    const withReleaseAdmission = writeIntent => {
      if (!gated() && underSettings(() => {
        if (gated()) return false;
        writeIntent(); return true;
      })) return;
      return withQaBasis(run.qaAdmission?.state, snapshot => underSettings(() => {
        admitRelease(snapshot);
        return writeIntent();
      }));
    };
    const qaBlocked = ({ qa }) => ({ state: 'blocked', outcome: null, qa: qa.state, reason: qa.reason, lists: qa.lists });
    const actionFailure = error => error.qa ? qaBlocked(error) : stopped(error.message, target);
    if (['prove', 'local', 'check', 'rollback', 'return'].includes(command)) need(target, 'affected target index required');
    if (['local', 'prove', 'return'].includes(command)) {
      const foreignRollback = filesIn(path.join(request.root, 'landing/rollback'))
        .map(file => readJson(file))
        .find(rb => rb.head !== run.head && rb.fix?.head !== run.head);
      need(!foreignRollback, 'product on rollback; only recorded repair Issue allowed');
    }
    const currentChecks = t => isCommandTarget(t) ? t.checks.slice(t.proof?.checksFrom ?? 0) : t.checks;
    const latest = (t, id, surface, kind) => currentChecks(t).filter(check => check.id === id && check.surface === surface && check.kind === kind).at(-1);
    const green = (t, id, surface) => ['quick', 'scenario'].every(kind => latest(t, id, surface, kind)?.result === 'green');
    const browserMissing = t => t.checks.some((check, index) => check.surface === 'browser' && check.result === 'unavailable' && check.browserAvailable !== true && !t.checks.slice(index + 1).some(next => next.id === check.id && next.kind === check.kind && next.surface === 'browser' && (next.result !== 'unavailable' || next.browserAvailable === true)));
    const deploymentFor = t => {
      const p = project(t);
      const found = [...(p.latestDeployments ?? []), p.targets?.production].filter(Boolean).find(item => commit(item) === deploySha && item.target === 'production');
      return found ? api(t, `/v13/deployments/${found.id}`) : null;
    };
    const intent = (key, action, destination, observe, execute, deadline, guard, postObserveMs = 0) => performIntent({
      state: run, key: `${target.key}:${key}`, action, target: destination, persist, observe, execute, now, sleep, deadline, postObserveMs,
      withExecution: ['install', 'repeat', 'promote'].includes(action)
        ? (runAction => withReleaseAdmission(() => { guard?.(); return runAction(); }))
        : undefined,
    });
    const releaseVerificationOn = sha => {
      if (config?.orchestration?.delivery?.releaseVerification === true) return true;
      if (!SHA.test(sha ?? '')) throw new Error(`не удалось прочитать настройки выпуска: неверный коммит ${sha}`);
      let parsed;
      if (isGitRepo()) {
        try { parsed = readBaseConfig(request.worktree, sha); }
        catch (error) {
          throw new Error(`не удалось прочитать настройки выпуска для коммита ${sha} в ${request.worktree}: ${error.message}`);
        }
      } else {
        try {
          let entry;
          configName(name => {
            try { entry = gh(`repos/${run?.repo ?? request.repo}/contents/${name}?ref=${sha}`); return true; }
            catch (error) { if (name !== CONFIG_FILES.at(-1) && /HTTP 404/.test(error.stderr ?? '')) return false; throw error; }
          });
          if (entry?.encoding !== 'base64' || typeof entry?.content !== 'string') throw new Error('unexpected contents response');
          parsed = JSON.parse(Buffer.from(entry.content.replace(/\s+/g, ''), 'base64').toString('utf8'));
        } catch (error) {
          throw new Error(`не удалось прочитать настройки выпуска для коммита ${sha} без локального git: ${error.message}`);
        }
      }
      const flag = parsed?.orchestration?.delivery?.releaseVerification;
      if (flag !== undefined && typeof flag !== 'boolean') {
        throw new Error(`неверное значение orchestration.delivery.releaseVerification для коммита ${sha}`);
      }
      return flag === true;
    };
    const retry = async deadline => {
      // Admission governs a new POST, not observation of a recorded action.
      if (!run.intents[`${target.key}:retry`]) {
        const main = gh(`repos/${run.repo}/commits/main`).sha;
        if (main !== deploySha) {
          const comparison = gh(`repos/${run.repo}/compare/${deploySha}...${main}`);
          need(Array.isArray(comparison.files) && comparison.files.length < 300, 'main comparison incomplete; no repeat');
          if (!['ahead', 'identical'].includes(comparison.status) || affected(target.recipe, (comparison.files ?? []).flatMap(file => [file.filename, file.previous_filename].filter(Boolean)))) return false;
        }
      }
      const p = project(target);
      need(p.link?.repoId && p.id && p.name, 'project GitHub repoId required for repeat');
      await intent('retry', 'repeat', deploySha, async recorded => {
        try {
          if (!rollback(target)) {
            const current = domain(target);
            if (ready(current) && follows(deploySha, commit(current))) return { state: 'occurred', value: { id: current.id, at: recorded.at } };
          }
          const d = deploymentFor(target);
          // Project latestDeployments is a summary, not an authoritative negative
          // receipt. An interrupted POST with no visible build stays unknown.
          if (!d || stamp(d.createdAt) < recorded.at) return { state: 'unknown' };
          if (['INITIALIZING', 'BUILDING', 'QUEUED'].includes(d.readyState)) return { state: 'unknown' };
          return { state: 'occurred', value: { id: d.id, at: recorded.at } };
        } catch { return { state: 'unknown' }; }
      }, () => {
        const body = { name: p.name, project: p.id, target: 'production', gitSource: { type: 'github', repoId: p.link.repoId, ref: 'main', sha: deploySha } };
        const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-deploy-'));
        try {
          const file = path.join(temporary, 'body.json'); fs.writeFileSync(file, JSON.stringify(body));
          vercel(['api', '/v13/deployments', '--scope', target.recipe.team, '-X', 'POST', '--input', file]);
        } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
      }, deadline);
      return true;
    };
    const webAction = async (action, destination, key = action) => {
      const result = await intent(key, action, destination.id, async () => {
        // T1 exposes no authoritative negative action receipt. A different
        // domain target stays unknown; it cannot authorize replaying a write.
        try { const d = domain(target); return ready(d) && d.id === destination.id ? { state: 'occurred', value: d } : { state: 'unknown' }; }
        catch { return { state: 'unknown' }; }
      }, () => vercel([action === 'promote' ? 'promote' : 'rollback', destination.id, '--yes', '--scope', target.recipe.team, '--timeout', '120s']), now() + 600_000);
      target.proof = result; persist(); return result;
    };
    if (command === 'prove') {
      need(target.recipe.kind === 'vercel', 'prove requires vercel');
      const rb = rollback(target), repair = rb?.fix?.head === run.head;
      const initialDeadline = run.mergedAt + 600_000;
      const pendingRepeat = run.intents[`${target.key}:retry`];
      if (pendingRepeat && !pendingRepeat.result) {
        try { await retry(pendingRepeat.at + 600_000); }
        catch (error) { return actionFailure(error); }
      }
      for (let attempt = 0; ; attempt++) {
        let d;
        try { d = repair ? deploymentFor(target) : domain(target); }
        catch (error) { target.unread = error.message; persist(); return { state: 'unverified', outcome: 'выкатили, не проверено', versionProven: false }; }
        if (ready(d) && follows(deploySha, commit(d))) {
          delete target.unread; delete target.failed; target.proof = d;
          if (!repair && commit(d) !== deploySha) target.supersededBy = commit(d);
          if (run.stop?.target === target.key && !run.stop.browser) delete run.stop;
          if (repair) { rb.deployment = d; save(rollbackFile(target), rb); }
          persist();
          if (!repair) quick(target, url(target.recipe.domain));
          return { state: repair ? 'repair-ready' : 'proven', id: d.id, url: url(d.url), ...(target.supersededBy ? { supersededBy: target.supersededBy } : {}) };
        }
        if (!repair && !rb && !run.intents[`${target.key}:retry`]) {
          const provenDesc = provenDescendantOnTarget(target.key, 'vercel', deploySha);
          if (provenDesc) {
            delete target.unread; delete target.failed; target.proof = provenDesc.proof; target.supersededBy = provenDesc.sha;
            if (run.stop?.target === target.key && !run.stop.browser) delete run.stop;
            persist();
            return { state: 'proven', id: provenDesc.proof.id, url: url(provenDesc.proof.url), supersededBy: provenDesc.sha };
          }
        }
        const repeated = run.intents[`${target.key}:retry`];
        const deadline = repeated ? repeated.at + 600_000 : initialDeadline;
        const build = repair ? d : deploymentFor(target);
        if (!repeated && (!build || ['ERROR', 'CANCELED'].includes(build.readyState) || now() >= deadline)) {
          try { if (await retry(now() + 600_000)) continue; }
          catch (error) { return actionFailure(error); }
        }
        if (now() >= deadline) {
          if (repair) return stopped('repair deployment is not READY; production stays on rollback', target);
          if (repeated && d && ready(d) && !follows(deploySha, commit(d))) {
            target.failed = true; target.failureProof = d; followup(target, 'deployment failed; production remains on previous version'); persist();
            return { state: 'failed', outcome: 'выкатка упала, прод на старой версии' };
          }
          return stopped('deployment not confirmed before deadline', target);
        }
        await sleep(Math.min(pollDelay(attempt), deadline - now()));
      }
    }
    if (command === 'check') {
      need(['quick', 'scenario'].includes(request.kind) && ['green', 'red', 'unavailable'].includes(request.result) && [1, 2].includes(request.attempt), 'check kind/result/attempt invalid');
      const surface = request.surface, available = request.browserAvailable === true || request.blockedBy === 'auth';
      need(['domain', 'browser', 'local', 'none'].includes(surface), 'check surface required');
      need(surface === 'local' ? isCommandTarget(target) : surface === 'none' ? target.recipe.kind === 'none' : target.recipe.kind === 'vercel', 'check surface mismatches target');
      const rb = rollback(target), allowed = [target.proof, target.baseline, rb?.deployment, rb?.rollback, surface === 'none' && { id: deploySha }].filter(Boolean);
      const d = allowed.find(d => d.id === request.id);
      need(d, 'check deployment/process id not in run');
      need(request.blockedBy === undefined || (request.blockedBy === 'auth' && surface === 'browser' && request.result === 'unavailable'), 'blockedBy auth marks only an unavailable own-URL browser check');
      if (surface === 'none') need(typeof request.observed === 'string' && request.observed.trim() && (request.release === undefined || /^v?\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(request.release)), 'none scenario needs observed version; release must be a version');
      need(request.kind === 'scenario' || surface === 'browser', 'only browser quick checks are model observations');
      if (rb?.phase === 'awaiting-prod' && surface === 'domain') need(request.attempt === 1, 'production return check has no repeat');
      if (surface === 'domain') need(domain(target).id === request.id && url(request.url) === url(target.recipe.domain), 'domain/id mismatch');
      if (surface === 'browser') need(url(request.url) === url(d.url), 'own deployment URL mismatch');
      if (request.result === 'unavailable') need(request.reason && request.who, 'unavailable check needs reason and who');
      need(!currentChecks(target).some(check => check.id === request.id && check.kind === request.kind && check.surface === surface && check.attempt === request.attempt && check.result !== 'unavailable'), 'check attempt already recorded');
      target.checks.push({ id: request.id, url: request.url, kind: request.kind, result: request.result, reason: request.reason, who: request.who, browserAvailable: available || undefined, blockedBy: request.blockedBy, observed: request.observed, release: request.release, attempt: request.attempt, surface, at: now() });
      if ((request.result !== 'unavailable' || available) && run.stop?.browser && !browserMissing(target)) delete run.stop;
      persist();
      if (surface === 'browser' && request.result === 'unavailable' && !available) return stopped(request.reason, target, true);
      return { state: 'recorded' };
    }
    if (command === 'rollback') {
      need(target.recipe.kind === 'vercel' && target.proof && target.baseline, 'proven vercel deployment required');
      const id = (target.rollbackFrom ?? target.proof).id;
      const rollbackStarted = Boolean(run.intents[`${target.key}:rollback`]);
      const browserFailing = ['quick', 'scenario'].filter(kind => (kind === 'scenario' || latest(target, id, 'domain', kind)?.result === 'red') && [1, 2].every(attempt => target.checks.some(check => check.id === id && check.surface === 'browser' && check.kind === kind && check.attempt === attempt && check.result === 'red')) && latest(target, target.baseline.id, 'browser', kind)?.result === 'green');
      const domainQuicks = target.checks.filter(check => check.surface === 'domain' && check.kind === 'quick');
      const domainRedTwice = domainQuicks.length >= 2 && domainQuicks.slice(-2).every(check => check.id === id && check.result === 'red');
      const hasBrowser = target.checks.some(check =>
        check.surface === 'browser' &&
        (check.result !== 'unavailable' || check.browserAvailable === true || Boolean(check.blockedBy))
      );
      const domainFallback = !hasBrowser && domainRedTwice;
      need(rollbackStarted || browserFailing.length || domainFallback, 'rollback requires domain quick check red twice without browser, or browser red twice on new and green on recorded rollback target');
      const existingRb = rollback(target);
      need(!existingRb || existingRb.head === run.head, 'product on rollback; rollback record belongs to another run');
      if (existingRb && (existingRb.fix || existingRb.phase !== 'rolled-back')) {
        const reason = 'починка уже привязана, дальше return';
        return { state: 'stopped', outcome: null, open: true, reason, followups: run.followups ?? [], lines: [`Стоп в ${config.projectName}: ${reason}.`] };
      }
      if (request.repairIssue) {
        need(/^[A-Z][A-Z0-9]*-\d+$/.test(request.repairIssue) && (!existingRb?.issue || existingRb.issue === request.repairIssue), 'repair Issue binding conflicts');
      }
      try {
        const before = target.rollbackFrom ?? target.proof;
        if (!rollbackStarted) {
          const current = domain(target);
          need(ready(current) && current.id === before.id && commit(current) === deploySha, 'production version changed; refuse rollback');
        }
        target.rollbackFrom = before; persist(); await webAction('rollback', target.baseline);
        const restored = quick(target, url(target.recipe.domain));
        await flagMatches(target, false);
        const currentRb = rollback(target);
        need(!currentRb || currentRb.head === run.head, 'product on rollback; rollback record belongs to another run');
        save(rollbackFile(target), { head: run.head, issue: currentRb?.issue ?? request.repairIssue ?? null, rollback: target.baseline, before, phase: 'rolled-back', fix: null });
        if (restored.result !== 'green') {
          const reason = 'откат на прошлую версию не помог: быстрая проверка домена всё ещё красная; между сборками не прыгаем, ищем причину';
          const lines = [
            `Стоп в ${config.projectName}: откат на прошлую версию не помог, домен прода всё ещё красный.`,
            'Сделал: откатил на сборку до слияния и перепроверил домен, но ошибка осталась; между сборками не прыгаю, продолжаю искать причину.',
          ];
          return { ...stopped(reason, target, false, lines), rollbackHelped: false };
        }
        const rollbackCause = browserFailing.includes('scenario') && !browserFailing.includes('quick')
          ? 'упал сценарий задачи в браузере'
          : browserFailing.includes('scenario') && browserFailing.includes('quick')
            ? 'упали быстрая проверка и сценарий задачи'
            : 'быстрая проверка домена прода упала';
        followup(target, 'production rolled back; create repair Issue with Прод на откате label');
        target.rolledBack = true; delete run.stop; persist();
        return {
          state: 'rolled-back',
          outcome: 'откатили',
          rollbackHelped: true,
          lines: [
            `Откатил ${config.projectName}: после выкатки ${rollbackCause}.`,
            'Прод на прошлой версии, проверил быстрой проверкой домена без ошибок.',
            `Новое в ${config.projectName} не вливаю до починки, она идёт отдельной задачей.`,
          ],
        };
      } catch (error) { return stopped(error.message, target); }
    }
    if (command === 'return') {
      const rb = rollback(target);
      need(target.recipe.kind === 'vercel' && rb?.fix?.head === run.head && rb.fix.issue === run.issue, 'recorded repair required');
      if (rb.phase === 'return-canceled') return stopped('repair return canceled; production stays on rollback until morning', target);
      if (browserMissing(target)) return stopped('browser with Vercel login unavailable', target, true);
      need(rb.deployment && green(target, rb.deployment.id, 'browser'), 'repair own URL scenario and quick checks must be green');
      if (rb.phase !== 'awaiting-prod') {
        try {
          if (!run.intents[`${target.key}:promote`]) {
            const current = domain(target);
            need(ready(current) && current.id === rb.rollback.id, 'production version changed; refuse promote');
          }
          rb.prodChecksFrom ??= target.checks.length; save(rollbackFile(target), rb);
          await webAction('promote', rb.deployment); await flagMatches(target, true);
        }
        catch (error) { return actionFailure(error); }
        rb.phase = 'awaiting-prod'; save(rollbackFile(target), rb); quick(target, url(target.recipe.domain));
        return { state: 'awaiting-prod-check', outcome: null };
      }
      const productionChecks = target.checks.slice(rb.prodChecksFrom).filter(check => check.id === rb.deployment.id && check.surface === 'domain');
      if (!run.intents[`${target.key}:cancel-return`] && !productionChecks.some(check => check.kind === 'quick')) {
        const current = domain(target);
        need(ready(current) && current.id === rb.deployment.id, 'repair is not on production domain');
        productionChecks.push(quick(target, url(target.recipe.domain)));
      }
      if (run.intents[`${target.key}:cancel-return`] || productionChecks.some(check => check.result === 'red')) {
        try {
          if (!run.intents[`${target.key}:cancel-return`]) {
            const current = domain(target);
            need(ready(current) && current.id === rb.deployment.id, 'production version changed; refuse cancel-return');
          }
          await webAction('rollback', rb.rollback, 'cancel-return'); health(target); await flagMatches(target, false);
        }
        catch (error) { return stopped(error.message, target); }
        rb.phase = 'return-canceled'; save(rollbackFile(target), rb);
        return stopped('repair return canceled; production stays on rollback until morning', target);
      }
      need(domain(target).id === rb.deployment.id, 'repair is not on production domain');
      need(['quick', 'scenario'].every(kind => productionChecks.filter(check => check.kind === kind).at(-1)?.result === 'green'), 'return awaits production scenario and quick checks');
      archive(target); target.returned = true;
      if (run.stop?.target === target.key) delete run.stop;
      persist(); return { state: 'returned', outcome: 'выкатили и проверили' };
    }
    if (command === 'local') {
      need(isCommandTarget(target), 'local or command target required');
      const current = () => { const s = readTargetStatus(target); need(SHA.test(s.copyCommit) && SHA.test(s.processCommit) && Number.isFinite(stamp(s.startedAt)), `${target.recipe.kind} status invalid`); return s; };
      const proveProcess = s => {
        const previous = target.proof;
        const same = previous?.copyCommit === s.copyCommit && previous.id === s.processCommit && stamp(previous.startedAt) === stamp(s.startedAt);
        target.proof = { ...s, id: s.processCommit, checksFrom: same ? previous.checksFrom ?? 0 : target.checks.length }; persist();
      };
      const rb = rollback(target), desired = deploySha;
      const repairRun = rb && rb.fix?.head === run.head ? rb : null;
      const ownRollback = rb && rb.head === run.head ? rb : null;
      if (!target.baseline) { target.baseline = current(); target.baseline.id = target.baseline.processCommit; persist(); }
      const releaseCheckApplies = (s, verifyRequired) => {
        if (verifyRequired) return true;
        for (const commitSha of [s.copyCommit, s.processCommit]) {
          try { if (releaseVerificationOn(commitSha)) return true; }
          catch { return true; }
        }
        return false;
      };
      const isUnverifiedLocalBuild = s => {
        if (s.copyCommit !== s.processCommit) return true;
        try { readAndValidateReleaseRecord({ root: request.root, repo: request.worktree, commit: s.processCommit }); return false; }
        catch { return true; }
      };
      const sameLiveState = (a, b) => a.copyCommit === b.copyCommit && a.processCommit === b.processCommit && stamp(a.startedAt) === stamp(b.startedAt);
      const action = async (verb, sha, key, previous, guard, verifyRequired = false) => {
        return await intent(key, verb, sha, async recorded => {
          const stopUnowned = (detail, mark = null) => ({
            state: 'stopped',
            ...(mark ? { mark } : {}),
            reason: `${verb} did not confirm (${recorded.error}): ${detail}; авторство сборки не доказано, чужую установку не откатываю; Stop without repeating`,
          });
          let s;
          try { s = current(); } catch (error) {
            if (verb === 'install' && recorded.error) {
              return stopUnowned(`status недоступен (${error.message})`, { ownershipUnproven: true });
            }
            return { state: 'unknown', ...(error?.code === 'ETIMEDOUT' ? { detail: error.message } : {}) };
          }
          if (s.installing || s.restoring) {
            if (verb === 'install' && recorded.error) {
              return stopUnowned(`идёт ${s.installing ? 'установка (installing=true)' : 'откат (restoring=true)'}`, { ownershipUnproven: true });
            }
            return { state: 'unknown' };
          }
          const confirmedTime = stamp(s.startedAt) >= recorded.at || (verb === 'restore' && previous.copyCommit !== sha);
          if (verb === 'restore') {
            if (s.copyCommit === sha && s.processCommit === sha && confirmedTime) return { state: 'occurred', value: s };
            if (s.copyCommit === previous.copyCommit && s.processCommit === previous.processCommit) return { state: 'not-executed' };
            return { state: 'unknown' };
          }
          if (recorded.error) {
            if (sameLiveState(s, previous)) return { state: 'not-executed' };
            if (s.copyCommit === sha && s.processCommit === sha && confirmedTime) return { state: 'occurred', value: s };
            if (recorded.ownershipUnproven) {
              return stopUnowned(`${versionLabel(target)} изменилась (${s.copyCommit}/${s.processCommit}) после недоступного/занятого status`);
            }
            const splitBrain = s.copyCommit !== s.processCommit;
            if (splitBrain && s.processCommit === previous.processCommit && releaseCheckApplies(s, verifyRequired) && isUnverifiedLocalBuild(s)) {
              return { state: 'occurred', value: s };
            }
            return stopUnowned(`${versionLabel(target)} изменилась (${s.copyCommit}/${s.processCommit}) при ошибке install`);
          }
          if (s.copyCommit === sha && s.processCommit === sha && confirmedTime) return { state: 'occurred', value: s };
          const changedFromPrevious = s.copyCommit !== previous.copyCommit || s.processCommit !== previous.processCommit;
          if (changedFromPrevious && releaseCheckApplies(s, verifyRequired) && isUnverifiedLocalBuild(s)) {
            const splitBrain = s.copyCommit !== s.processCommit;
            if (splitBrain || stamp(s.startedAt) >= recorded.at) return { state: 'occurred', value: s };
          }
          try {
            if (confirmedTime && follows(sha, s.copyCommit) && follows(sha, s.processCommit)) return { state: 'occurred', value: s };
          } catch { return { state: 'unknown' }; }
          if (s.copyCommit === previous.copyCommit && s.processCommit === previous.processCommit) return { state: 'not-executed' };
          return { state: 'unknown' };
        }, () => runTargetCommand(target, verb, sha, localActionTimeoutMs), now() + localActionTimeoutMs, guard, cliTimeoutMs);
      };
      const restore = async (before, stopReason = null, unverifiedCommit = null) => {
        const destination = repairRun?.rollback ?? target.baseline;
        const activeRb = rollback(target);
        need(!activeRb || activeRb.head === run.head || repairRun, 'product on rollback; rollback record belongs to another run');
        if (!run.intents[`${target.key}:restore`]) {
          const s = current();
          need(s.copyCommit === before.copyCommit && s.processCommit === before.processCommit, `${versionLabel(target)} изменилась; откат не делаю`);
        }
        target.restoreFrom = before;
        if (stopReason) target.restoreStopReason = stopReason;
        if (unverifiedCommit) target.restoreUnverifiedCommit = unverifiedCommit;
        persist();
        await action('restore', destination.processCommit, 'restore', before);
        const live = current();
        need(live.copyCommit === destination.processCommit && live.processCommit === destination.processCommit && !live.installing && !live.restoring,
          `${versionLabel(target)} изменилась после отката; доказательство отката не подтверждено`);
        const sameVersionRollback = !repairRun && destination.processCommit === before?.processCommit && destination.processCommit === desired;
        proveProcess(live);
        health(target, sameVersionRollback
          ? 'быстрая проверка после отката красная: прежняя версия не записана, потому что local впервые запущен после выхода новой; верни её командой restore с прежней версией из задачи'
          : undefined);
        const currentRb = rollback(target);
        need(!currentRb || currentRb.head === run.head || repairRun, 'product on rollback; rollback record belongs to another run');
        if (!currentRb) save(rollbackFile(target), { head: run.head, issue: request.repairIssue ?? null, rollback: destination, before, fix: null, phase: 'rolled-back' });
        target.rolledBack = true;
        const reason = stopReason ?? target.restoreStopReason ?? null;
        if (reason) return stopped(reason, target);
        delete run.stop; persist();
        return repairRun ? stopped(`${target.recipe.kind} repair failed; restored rollback version until morning`, target) : { state: 'rolled-back', outcome: 'откатили' };
      };
      const ensureLocalReleaseRecord = async sha => {
        try { return readAndValidateReleaseRecord({ root: request.root, repo: request.worktree, commit: sha }); }
        catch {
          await verifyRelease({ root: request.root, repo: request.worktree, commit: sha });
          return readAndValidateReleaseRecord({ root: request.root, repo: request.worktree, commit: sha });
        }
      };
      try {
        const restoreIntent = run.intents[`${target.key}:restore`];
        if (restoreIntent) {
          if (restoreIntent.result && target.rolledBack && target.restoreStopReason) {
            if (request.repairIssue && ownRollback) {
              need(/^[A-Z][A-Z0-9]*-\d+$/.test(request.repairIssue) && (!ownRollback.issue || ownRollback.issue === request.repairIssue), 'repair Issue binding conflicts');
              const destination = repairRun?.rollback ?? target.baseline;
              const live = current();
              need(live.copyCommit === destination.processCommit && live.processCommit === destination.processCommit && !live.installing && !live.restoring,
                `${versionLabel(target)} изменилась после отката; привязка repair Issue не снимает стоп`);
              ownRollback.issue = request.repairIssue;
              save(rollbackFile(target), ownRollback);
              delete target.restoreStopReason;
              delete target.restoreUnverifiedCommit;
              if (run.stop?.target === target.key) delete run.stop;
              persist();
              return { state: 'repair-bound', outcome: 'откатили' };
            }
            if (target.restoreUnverifiedCommit && !ownRollback?.issue) {
              let allGreen = true;
              try {
                if (releaseVerificationOn(desired)) readAndValidateReleaseRecord({ root: request.root, repo: request.worktree, commit: desired });
                readAndValidateReleaseRecord({ root: request.root, repo: request.worktree, commit: target.restoreUnverifiedCommit });
              } catch { allGreen = false; }
              if (allGreen) {
                const destination = repairRun?.rollback ?? target.baseline;
                const live = current();
                if (live.copyCommit === destination.processCommit && live.processCommit === destination.processCommit && !live.installing && !live.restoring) {
                  if (ownRollback) fs.rmSync(rollbackFile(target), { force: true });
                  delete run.intents[`${target.key}:install`];
                  delete run.intents[`${target.key}:restore`];
                  delete target.rolledBack;
                  delete target.restoreFrom;
                  delete target.restoreStopReason;
                  delete target.restoreUnverifiedCommit;
                  delete target.proof;
                  target.baseline = { ...live, id: live.processCommit };
                  if (run.stop?.target === target.key) delete run.stop;
                  persist();
                }
              }
            }
          }
          if (run.intents[`${target.key}:restore`]) {
            return await restore(target.restoreFrom ?? target.proof, target.restoreStopReason ?? null, target.restoreUnverifiedCommit ?? null);
          }
        }
        const verifyRequired = releaseVerificationOn(desired) || releaseVerificationOn(run.merge);
        const pendingInstall = run.intents[`${target.key}:install`];
        const liveBeforeInstall = current();
        const liveClean = !liveBeforeInstall.installing && !liveBeforeInstall.restoring && liveBeforeInstall.copyCommit === liveBeforeInstall.processCommit;
        let alreadySatisfied = false;
        let supersededBy = null;
        const commandRepair = Boolean(repairRun && target.recipe.kind === 'command');
        if (!pendingInstall && ((!repairRun && !rb) || commandRepair)) {
          if (liveClean) {
            if (corrected && !repairRun) {
              alreadySatisfied = follows(desired, liveBeforeInstall.copyCommit);
            } else if (liveBeforeInstall.copyCommit === desired) {
              alreadySatisfied = target.recipe.kind === 'command';
            } else {
              alreadySatisfied = isDescendantCommit(desired, liveBeforeInstall.copyCommit);
            }
            if (alreadySatisfied && liveBeforeInstall.copyCommit !== desired) {
              supersededBy = liveBeforeInstall.copyCommit;
            }
          }
          if (!alreadySatisfied && !repairRun && !rb) {
            const provenDesc = provenDescendantOnTarget(target.key, target.recipe.kind, desired);
            if (provenDesc) {
              target.proof = provenDesc.proof;
              target.supersededBy = provenDesc.sha;
              if (run.stop?.target === target.key) delete run.stop;
              persist();
              return { state: 'proven', supersededBy: provenDesc.sha };
            }
          }
        }
        let installed;
        if (alreadySatisfied) {
          if (verifyRequired && target.recipe.kind === 'command' && liveBeforeInstall.copyCommit === desired) {
            await ensureLocalReleaseRecord(desired);
          }
          installed = liveBeforeInstall;
        } else {
          if (!pendingInstall && target.recipe.kind === 'command' && !liveBeforeInstall.installing && !liveBeforeInstall.restoring && !sameLiveState(target.baseline, liveBeforeInstall)) {
            target.baseline = { ...liveBeforeInstall, id: liveBeforeInstall.processCommit };
            delete target.proof;
            persist();
          }
          if (verifyRequired && !pendingInstall) {
            const beforeVerify = liveBeforeInstall;
            await ensureLocalReleaseRecord(desired);
            const afterVerify = current();
            if (!sameLiveState(afterVerify, beforeVerify) || !sameLiveState(afterVerify, target.baseline) || afterVerify.installing || afterVerify.restoring) {
              return stopped(`${versionLabel(target)} изменилась во время проверки выпуска; установку не запускаю и чужую сборку не откатываю`, target);
            }
          }
          installed = await action('install', desired, 'install', target.baseline,
            verifyRequired ? () => {
              readAndValidateReleaseRecord({ root: request.root, repo: request.worktree, commit: desired });
              const liveAtExec = current();
              need(sameLiveState(liveAtExec, target.baseline) && !liveAtExec.installing && !liveAtExec.restoring,
                `${versionLabel(target)} изменилась до запуска установки; чужую установку не трогаю`);
            } : undefined,
            verifyRequired);
        }
        const s = current();
        const installedByThisRun = !alreadySatisfied && !target.proof && s.copyCommit === installed.copyCommit && s.processCommit === installed.processCommit;
        const liveIsSuperseded = !repairRun && !installedByThisRun && s.copyCommit === s.processCommit && s.copyCommit !== desired && isDescendantCommit(desired, s.copyCommit);
        const splitBrain = s.copyCommit !== s.processCommit;
        let checkRelease = verifyRequired;
        let configReadError = null;
        for (const commitSha of splitBrain ? [s.processCommit, s.copyCommit] : [s.processCommit]) {
          if (checkRelease) break;
          try { if (releaseVerificationOn(commitSha)) checkRelease = true; }
          catch (error) { checkRelease = true; configReadError = error.message; }
        }
        if (checkRelease) {
          let verifyError = configReadError;
          let unverifiedCommit = configReadError ? (splitBrain ? s.copyCommit : s.processCommit) : null;
          if (!verifyError) {
            if (splitBrain) {
              verifyError = `версия файлов (${s.copyCommit}) и процесса (${s.processCommit}) не совпадают`;
              if (s.copyCommit !== target.baseline.copyCommit) {
                try { readAndValidateReleaseRecord({ root: request.root, repo: request.worktree, commit: s.copyCommit }); }
                catch (error) { unverifiedCommit = s.copyCommit; verifyError = `${verifyError}; ${error.message}`; }
              }
            } else {
              try { readAndValidateReleaseRecord({ root: request.root, repo: request.worktree, commit: s.processCommit }); }
              catch (error) { unverifiedCommit = s.processCommit; verifyError = error.message; }
            }
          }
          if (verifyError) {
            if (!installedByThisRun) {
              return stopped(`${versionLabel(target)} изменилась (${verifyError}); чужую установку не откатываю`, target);
            }
            return await restore(s, `выкатка ${target.recipe.kind} остановлена: ${verifyError}`, unverifiedCommit);
          }
        }
        need(follows(desired, s.copyCommit) && follows(desired, s.processCommit), `${target.recipe.kind} process version not proven`);
        proveProcess(s);
        const first = quick(target, '');
        let healthGreen = first.result === 'green';
        if (!healthGreen) {
          await sleep(LOCAL_QUICK_RETRY_DELAY_MS);
          healthGreen = quick(target, '').result === 'green';
        }
        if (healthGreen) {
          const scenario = latest(target, target.proof.id, 'local', 'scenario');
          if (scenario?.result === 'red') {
            const twice = [1, 2].every(attempt => currentChecks(target).some(c => c.id === target.proof.id && c.surface === 'local' && c.kind === 'scenario' && c.result === 'red' && c.attempt === attempt));
            if (twice) return (alreadySatisfied || liveIsSuperseded) ? stopped(target.recipe.kind === 'command' ? 'сценарий на уже вышедшей версии красный; чужой выпуск не откатываю' : 'сценарий на уже установленной локальной версии красный; чужую установку не откатываю', target) : await restore(s);
            return { state: 'awaiting-local-scenario-repeat', outcome: null };
          }
          if (repairRun && scenario?.result !== 'green') return { state: 'awaiting-local-scenario', outcome: null };
          if (repairRun) archive(target); target.returned = !!repairRun;
          if (supersededBy || liveIsSuperseded) target.supersededBy = supersededBy ?? s.copyCommit;
          if (run.stop?.target === target.key) delete run.stop;
          persist(); return { state: 'proven', ...(target.supersededBy ? { supersededBy: target.supersededBy } : {}) };
        }
        return (alreadySatisfied || liveIsSuperseded) ? stopped(target.recipe.kind === 'command' ? 'вышедшая версия уже опубликована, но health-check красный; чужой выпуск не откатываю' : 'локальная версия уже установлена, но health-check красный; чужую установку не откатываю', target) : await restore(s);
      } catch (error) { return actionFailure(error); }
    }
    if (command === 'outcome') {
      need(run.qaRevision !== null || !gated(), 'merge not recorded in qa/state.json; repeat merge');
      refreshUngated();
      if (run.stop) return stopped(run.stop.reason, run.targets.find(t => t.key === run.stop.target), run.stop.browser, run.stop.lines ?? null);
      const packOpForAdmit = request.packResult?.operationId
        ? readOperationById(request.root, request.packResult.operationId)
        : null;
      const packOpClosedRollback = Boolean(packOpForAdmit && packOpForAdmit.open === false && packOpForAdmit.outcome === 'rolled-back');
      const backfilledDescendant = Boolean(run.alreadyMerged && run.shipHead && run.shipHead !== run.head);
      if (!backfilledDescendant && !run.targets.some(t => t.rolledBack || (t.recipe.kind === 'pack' && (request.packResult?.outcome === 'rolled-back' || packOpClosedRollback)))) {
        try { underSettings(() => admitRelease(run.qaAdmission?.state)); }
        catch (error) { if (error.qa) return qaBlocked(error); throw error; }
      }
      const order = ['откатили', 'выкатка упала, прод на старой версии', 'выкатили, не проверено', 'влито, ждёт выпуска', 'выкатили и проверили'];
      const rows = [];
      for (const t of run.targets) {
        let outcome, reason, note;
        const activeRollback = rollback(t);
        if (activeRollback?.fix?.head === run.head && !t.returned) return stopped('repair awaits verified return', t);
        const expectedWeb = t.failed ? t.failureProof ?? t.baseline : t.proof;
        if (expectedWeb && t.recipe.kind === 'vercel') {
          let current;
          try { current = domain(t); delete t.unread; } catch (error) { t.unread = error.message; }
          if (current) need(ready(current) && current.id === expectedWeb.id, 'current production version changed; rerun prove');
          persist();
        }
        if (t.proof && isCommandTarget(t)) {
          const current = readTargetStatus(t);
          const versionKind = t.recipe.kind === 'command' ? 'released' : 'local';
          need(current.copyCommit === t.proof.copyCommit && current.processCommit === t.proof.id && stamp(current.startedAt) === stamp(t.proof.startedAt) && !current.installing && !current.restoring, `current ${versionKind} version changed; rerun local`);
          if (t.rolledBack) {
            const rbTarget = activeRollback?.rollback ?? t.baseline;
            if (rbTarget) need(current.copyCommit === rbTarget.processCommit && current.processCommit === rbTarget.processCommit, `current ${versionKind} version is not the restored rollback version`);
          }
          let verifyOutcome = false;
          try { verifyOutcome = !t.rolledBack && !t.failed && (releaseVerificationOn(run.merge) || releaseVerificationOn(deploySha) || releaseVerificationOn(t.proof.id)); }
          catch (error) { return stopped(error.message, t); }
          if (verifyOutcome) {
            if (t.proof.copyCommit !== t.proof.id) return stopped(`версия файлов (${t.proof.copyCommit}) и процесса (${t.proof.id}) не совпадают`, t);
            try { readAndValidateReleaseRecord({ root: request.root, repo: request.worktree, commit: t.proof.id }); }
            catch (error) { return stopped(`нет годной записи проверки выпуска для ${t.proof.id}: ${error.message}`, t); }
          }
        }
        if (t.unread) { outcome = order[2]; reason = `На проде подтвердить не смог: ${t.unread}`; }
        else if (t.rolledBack) outcome = order[0];
        else if (t.failed) outcome = order[1];
        else if (t.recipe.kind === 'pack') {
          const installed = request.packResult;
          const validOutcome = ['started', 'waiting', 'stopped', 'installed', 'rolled-back', 'rollback-incomplete', 'pause-restore-failed', 'not-installed'].includes(installed?.outcome);
          need(!installed || validOutcome || (Boolean(installed.operationId) && installed.outcome == null), 'invalid pack install result');
          if (installed && !run.release) { run.release = true; persist(); }
          const verifyInstalledRelease = (rawResult, { opRec = null } = {}) => {
            let effectivePlaces = Array.isArray(rawResult?.places) && rawResult.places.length ? rawResult.places : null;
            let effectiveWorkbench = rawResult?.workbench ?? opRec?.workbench ?? null;
            if (!effectivePlaces && Array.isArray(opRec?.places) && opRec.places.length) effectivePlaces = opRec.places;
            if ((!effectivePlaces || !effectiveWorkbench) && opRec?.tag) {
              const progFile = path.join(request.root, 'landing/install', `${opRec.tag}.progress.json`);
              if (fs.existsSync(progFile)) {
                try {
                  const prog = readJson(progFile);
                  if (!effectivePlaces && Array.isArray(prog?.places) && prog.places.length) effectivePlaces = prog.places;
                  if (!effectiveWorkbench && prog?.workbench?.active) effectiveWorkbench = prog.workbench.active;
                } catch { /* fall through to validation error */ }
              }
            }
            effectivePlaces ??= [];
            const placesForCheck = opRec?.codexOutsideWorkbench && opRec?.codexDeferred
              ? effectivePlaces.filter(place => place.kind !== 'codex')
              : effectivePlaces;
            const version = placesForCheck[0]?.expected;
            need(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version ?? '') && placesForCheck.length > 0 && placesForCheck.every(place => place.verified && place.expected === version && place.actual === version), 'release places must verify one installed version');
            const sha = gh(`repos/${run.repo}/commits/v${version}`).sha;
            need(follows(deploySha, sha), 'installed release does not contain this merge');
            const checkPayload = { ...rawResult, places: effectivePlaces, ...(effectiveWorkbench ? { workbench: effectiveWorkbench } : {}) };
            try {
              underSettings(() => verifyWorkbenchRelease({ home: os.homedir(), root: request.root, config: request.config, required: run.workbenchRequired }, checkPayload, version, sha));
            } catch (error) {
              return { ok: false, stopped: { state: 'stopped', outcome: null, open: true, ...(opRec ? { operationId: opRec.id } : {}), reason: error.message } };
            }
            t.proof = { id: sha, places: effectivePlaces, ...(opRec ? { operationId: opRec.id } : {}) }; persist();
            return { ok: true };
          };
          // MONO-1090: Deploy never waits on open chats (`collecting` / `collected`);
          // once the operation is ready/installed or rolled back, verify immediately.
          if (installed?.operationId) {
            const opRec = readOperationById(request.root, installed.operationId);
            if (!opRec) {
              return { state: 'stopped', outcome: null, open: true, operationId: installed.operationId, reason: `запись операции ${installed.operationId} не найдена`, detail: installed };
            }
            if (opRec.open === true && !opRec.readyAt) {
              return { state: 'waiting', outcome: null, open: true, operationId: opRec.id, reason: opRec.reason ?? installed.reason ?? 'операция установки ещё не готова', detail: installed };
            }
            if (opRec.outcome === 'rolled-back') {
              outcome = order[0];
              const rbPlaces = (Array.isArray(installed.places) && installed.places.length) ? installed.places : (opRec.places ?? installed.places);
              t.proof = { id: rbPlaces?.map(place => place.actual).join(','), places: rbPlaces, operationId: opRec.id }; persist();
            } else if (opRec.outcome === 'installed' || (opRec.open === true && opRec.readyAt)) {
              outcome = order[4];
              const check = verifyInstalledRelease(installed, { opRec });
              if (!check.ok) return check.stopped;
            } else {
              return { state: 'stopped', outcome: null, open: true, operationId: opRec.id, reason: opRec.reason ?? installed.reason ?? `операция ${opRec.id} закрыта без установки (${opRec.outcome ?? 'unknown'})`, detail: installed };
            }
          } else {
            if (installed && ['started', 'waiting', 'rollback-incomplete', 'pause-restore-failed'].includes(installed.outcome)) return { state: 'waiting', outcome: null, open: true, detail: installed };
            if (installed && ['stopped', 'not-installed'].includes(installed.outcome)) return { state: 'stopped', outcome: null, open: true, detail: installed };
            if (!installed && isPackRelease()) return { state: 'stopped', outcome: null, open: true, reason: 'pack release requires packResult after verified installation or rollback; run stays open' };
            outcome = !installed ? order[3] : installed.outcome === 'installed' ? order[4] : order[0];
            if (installed?.outcome === 'installed') {
              const check = verifyInstalledRelease(installed);
              if (!check.ok) return check.stopped;
            } else if (installed) { t.proof = { id: installed.places?.map(place => place.actual).join(','), places: installed.places }; persist(); }
          }
        } else if (t.recipe.kind === 'none') { // Verified only when the observed version is the merge or its tagged release.
          const s = latest(t, deploySha, 'none', 'scenario'), green = s?.result === 'green';
          let tagged = false; // Only refs/tags/v<release>, peeled to its commit; a same-named branch never counts.
          if (green && s.release && s.observed === s.release) try { let o = gh(`repos/${run.repo}/git/ref/tags/v${s.release.replace(/^v/, '')}`).object;
            for (let i = 0; o?.type === 'tag' && i < 5; i++) o = gh(`repos/${run.repo}/git/tags/${o.sha}`).object; tagged = o?.type === 'commit' && follows(deploySha, o.sha); } catch { /* No tag: stays unverified. */ }
          if (green && (s.observed === deploySha || tagged)) { outcome = order[4]; t.proof = { id: deploySha, observed: s.observed, release: s.release }; persist(); }
          else { delete t.proof; outcome = order[2]; reason = [t.recipe.reason, s && (green ? `наблюдённая версия ${s.observed} не подтверждена как влитая` : `сценарий ${s.result === 'red' ? 'красный' : 'недоступен'}: ${s.reason ?? ''}${s.who ? `; проверит ${s.who}` : ''}`)].filter(Boolean).join('; '); }
        }
        else {
          need(t.proof, 'version not proven');
          if (browserMissing(t)) return stopped('browser with Vercel login unavailable', t, true);
          const surface = isCommandTarget(t) ? 'local' : 'domain';
          // Own build URL behind a login: green production quick and scenario on the proven version verify it.
          const own = ['quick', 'scenario'].map(kind => latest(t, t.proof.id, 'browser', kind)).filter(Boolean), prod = ['quick', 'scenario'].map(kind => latest(t, t.proof.id, 'domain', kind));
          const walled = t.recipe.kind === 'vercel' && own.some(check => check.blockedBy === 'auth') && own.every(check => check.result === 'green' || check.blockedBy === 'auth') && !t.checks.some(check => check.id === t.proof.id && check.surface === 'browser' && check.result === 'red');
          if (walled && prod.some(check => check?.result === 'red')) return stopped('проверка по домену красная, а адрес сборки закрыт входом: сравнить нельзя', t);
          if (walled && prod.every(check => check?.result === 'green')) { outcome = order[4]; note = 'проверено на проде: адрес сборки закрыт входом'; }
          else if (walled) { outcome = order[2]; reason = [...new Set([...own, ...prod].filter(check => check?.result === 'unavailable').map(check => `${check.reason}; проверит ${check.who}`))].join('; '); }
          else {
            if (t.recipe.kind === 'vercel') need(latest(t, t.proof.id, 'browser', 'quick') && latest(t, t.proof.id, 'browser', 'scenario'), 'own URL browser quick and scenario results required');
            const scenario = latest(t, t.proof.id, t.recipe.kind === 'vercel' ? 'browser' : surface, 'scenario');
            need(scenario, 'task scenario result or explicit unavailable reason/checker must be recorded');
            const checkFor = kind => kind === 'scenario' ? scenario : latest(t, t.proof.id, surface, 'quick');
            const reds = ['quick', 'scenario'].filter(kind => checkFor(kind)?.result === 'red' || latest(t, t.proof.id, surface, kind)?.result === 'red' || (t.recipe.kind === 'vercel' && latest(t, t.proof.id, 'browser', kind)?.result === 'red'));
            const unavailable = [...new Set(['quick', 'scenario'].flatMap(kind => [checkFor(kind), latest(t, t.proof.id, surface, kind), latest(t, t.proof.id, 'browser', kind)]))].filter(check => check?.result === 'unavailable');
            const discrepancy = reds.length && reds.every(kind => latest(t, t.proof.id, 'browser', kind)?.result === 'green');
            const known = reds.length && reds.every(kind => latest(t, t.baseline.id, 'browser', kind)?.result === 'red');
            if (discrepancy) { // S19 is the explicit U5 exception; preserve the red domain result.
              outcome = order[2]; reason = 'проверка по домену красная, по адресу сборки зелёная'; followup(t, reason, 'discrepancy');
            } else if (known) {
              const otherKinds = ['quick', 'scenario'].filter(kind => !reds.includes(kind));
              const remaining = otherKinds.flatMap(kind => kind === 'quick' && t.recipe.kind === 'vercel' ? [checkFor(kind), latest(t, t.proof.id, 'browser', kind)] : [checkFor(kind)]);
              need(remaining.every(Boolean), 'remaining scenario/check must be recorded');
              outcome = remaining.every(check => check.result === 'green') && !unavailable.length ? order[4] : order[2];
              reason = 'известная поломка на прошлой сборке'; followup(t, reason);
            }
            else {
              need(!reds.length, 'red check unresolved; compare in browser before outcome');
              const checked = scenario.result === 'green' && checkFor('quick')?.result === 'green' && (scenario.surface !== 'browser' || latest(t, t.proof.id, 'browser', 'quick')?.result === 'green');
              need(checked || unavailable.length, 'scenario result or unavailable reason/checker must be recorded');
              outcome = checked && !unavailable.length ? order[4] : order[2];
            }
            if (unavailable.length) reason = [...new Set([reason, ...unavailable.map(check => `${check.reason}; проверит ${check.who}`)])].filter(Boolean).join('; ');
          }
        }
        rows.push({ target: t.index, outcome, reason, note, versionProven: !!t.proof && !t.unread && !t.failed, proof: (t.failed ? expectedWeb : t.proof)?.id });
      }
      rows.sort((a, b) => order.indexOf(a.outcome) - order.indexOf(b.outcome));
      const bare = !run.config && { reason: 'у продукта нет настроек выкатки (блок `deploy`)', noDeployBlock: true };
      const result = { outcome: rows[0]?.outcome ?? (bare ? order[2] : null), ...bare, targets: rows, followups: run.followups ?? [], noTargets: !rows.length && !bare, projectUpdateAllowed: rows.length > 0 && rows.every(row => row.versionProven && ['выкатили и проверили', 'выкатили, не проверено'].includes(row.outcome)),
        ...(run.shipHead ? { head: run.head, shipHead: run.shipHead } : {}),
        ...(corrected ? { correctedBy: { issue: corrected.issue, head: corrected.head, pr: corrected.pr, merge: corrected.merge } } : {}),
        ...(run.size ? { size: run.size, sizeLine: run.sizeLine ?? formatSizeLine(run.size) } : {}),
        ...qaOutcome(request.root, run) };
      delete run.autoClosed; delete run.noneCheckRecorded;
      run.closedAt = now(); run.outcome = result; persist();
      const pending = result.qa?.state === 'passed'
        ? qaPublicationPending({ root: request.root, issue: run.issue, head: runHead, state: run.qaAdmission?.state }) : [];
      return { state: 'closed', ...result, ...qaPublicationFields(pending) };
    }
  });
  // Merge waits ≤4 min for the main check outside deploy.lock unless waitLanding: false (e.g. non-blocking auto-merge).
  // The main check finishes in about a minute, so poll every 3 s for the first 90 s and 5 s after that.
  let landing = command === 'merge' && !result.correctedBy ? result.landing : null, waited = false, closedMeta = null;
  while (request.waitLanding !== false && landing?.code === 2 && now() + 45_000 <= started + 240_000) {
    const pause = now() - started < 90_000 ? 3_000 : 5_000;
    await sleep(pause); waited = true; landing = await landingCheck({ root: request.root, repo: request.repo, sha: result.merge, config: request.config });
  }
  if (waited) landing = await underDeployLock(() => { // Only the result write retakes the lock; a newer persisted result wins.
    const run = readJson(runFile), logged = phase(run);
    need(run.merge === result.merge && !run.closedAt, 'run changed while waiting for main check');
    if (canonical(run.landing) === canonical(result.landing)) {
      run.landing = landing?.reason?.startsWith('completed/')
        ? { ...landing, conclusion: landing.reason.slice('completed/'.length) }
        : landing;
      if (landing.code === 0 && !run.release && !request.packRelease && !request.packResult && run.targets.length > 0
        && run.targets.every(target => target.recipe.kind === 'none' || target.recipe.kind === 'pack')) {
        const order = ['откатили', 'выкатка упала, прод на старой версии', 'выкатили, не проверено', 'влито, ждёт выпуска', 'выкатили и проверили'];
        const rows = run.targets.map(t => t.recipe.kind === 'pack'
          ? { target: t.index, outcome: order[3], reason: undefined, note: undefined, versionProven: false, proof: undefined }
          : { target: t.index, outcome: order[2], reason: t.recipe.reason, note: undefined, versionProven: false, proof: undefined });
        rows.sort((a, b) => order.indexOf(a.outcome) - order.indexOf(b.outcome));
        run.outcome = {
          outcome: rows[0]?.outcome ?? null, targets: rows, followups: run.followups ?? [], noTargets: false, projectUpdateAllowed: false,
          ...(run.shipHead ? { head: run.head, shipHead: run.shipHead } : {}),
          ...(run.size ? { size: run.size, sizeLine: run.sizeLine ?? formatSizeLine(run.size) } : {}),
          ...qaOutcome(request.root, run),
        };
        run.closedAt = now();
        run.autoClosed = true;
        closedMeta = { closed: true, closedAt: run.closedAt, outcome: run.outcome.outcome };
      }
      write(run, logged);
    }
    return run.landing;
  });
  const state = waited ? { ...result, state: landing.code ? 'waiting-validation' : 'merged', landing, ...(closedMeta ?? {}) } : result;
  const resolveSyncPr = () => {
    if (Number.isInteger(request.pr) && request.pr > 0) return request.pr;
    try {
      const savedPr = fs.existsSync(runFile) ? readJson(runFile)?.pr : null;
      if (Number.isInteger(savedPr) && savedPr > 0) return savedPr;
    } catch {}
    try {
      if (request.certificate !== undefined || request.prReport !== undefined) {
        const b = shipBinding({ issue: request.issue, head: request.head, certificate: request.certificate, pr: request.pr, prReport: request.prReport, repo: request.repo }, request.repo);
        if (Number.isInteger(b?.pr) && b.pr > 0) return b.pr;
      }
    } catch {}
    return null;
  };
  if (command === 'merge' && ['merged', 'waiting-validation'].includes(state?.state)) {
    try {
      const prNum = resolveSyncPr();
      if (clock.issueMerged) {
        await clock.issueMerged({
          issueKey: request.issue,
          root: request.root,
          config,
          configPath: request.config,
          repo: request.repo,
          pr: prNum,
          mergeSha: state.merge ?? null,
          nowMs: now(),
        });
      } else {
        enqueueIssueMerged({
          issueKey: request.issue,
          root: request.root,
          repo: request.repo,
          pr: prNum,
          mergeSha: state.merge ?? null,
          deployState: state.state,
          projectUpdateAllowed: false,
          nowMs: now(),
        });
      }
    } catch (error) {
      console.error(`linear-sync: warning: issueMerged(${request.issue}) failed: ${error?.message ?? error}`);
    }
  } else if (command === 'outcome' && state?.state === 'closed') {
    const failedOrRolledBack = ['откатили', 'выкатка упала, прод на старой версии'].includes(state.outcome);
    const updateAllowed = state.projectUpdateAllowed === true;
    if (!failedOrRolledBack) {
      try {
        const prNum = resolveSyncPr();
        const savedRun = fs.existsSync(runFile) ? readJson(runFile) : null;
        let releaseVersion = null;
        let releaseProofSha = null;
        if (state.outcome === 'выкатили и проверили' && savedRun) {
          const packTarget = (savedRun?.targets ?? []).find(t => t?.recipe?.kind === 'pack' && t?.proof?.places?.length);
          const placeVersion = packTarget?.proof?.places?.find(p => p?.verified && p?.expected)?.expected ?? null;
          if (placeVersion) {
            releaseVersion = placeVersion;
            releaseProofSha = packTarget.proof.id ?? null;
          }
        }
        if (releaseVersion && updateAllowed) {
          const issues = collectReleaseIssues(request.worktree, releaseProofSha || 'HEAD', `v${releaseVersion}`);
          if (clock.releaseUpdate) {
            await clock.releaseUpdate({
              version: releaseVersion,
              issues,
              root: request.root,
              config,
              configPath: request.config,
              repo: request.repo,
              nowMs: now(),
            });
          } else {
            enqueueReleaseUpdate({
              version: releaseVersion,
              issues,
              root: request.root,
              repo: request.repo,
              nowMs: now(),
            });
          }
        }
        if (clock.issueMerged) {
          await clock.issueMerged({
            issueKey: request.issue,
            root: request.root,
            config,
            configPath: request.config,
            repo: request.repo,
            pr: prNum,
            mergeSha: savedRun?.merge ?? null,
            projectUpdateAllowed: updateAllowed,
            nowMs: now(),
          });
        } else {
          enqueueIssueMerged({
            issueKey: request.issue,
            root: request.root,
            repo: request.repo,
            pr: prNum,
            mergeSha: savedRun?.merge ?? null,
            deployState: state.outcome ?? null,
            projectUpdateAllowed: updateAllowed,
            summary: state.outcome ?? null,
            nowMs: now(),
          });
        }
      } catch (error) {
        console.error(`linear-sync: warning: deploy closeout sync(${request.issue}) failed: ${error?.message ?? error}`);
      }
    }
  }
  return landing?.code === 2 ? { ...state, reason: 'проверка main ещё идёт, повтори merge' } : state;
}

export function requestFromAttempt({ root, issue, attempt, config, repo, alreadyMerged = false }) {
  need(path.isAbsolute(root ?? ''), 'absolute --root required');
  const normalizedRoot = path.resolve(root);
  need(/^[A-Z][A-Z0-9]*-\d+$/.test(issue ?? ''), 'valid --issue KEY required');
  need(Number.isSafeInteger(attempt) && attempt >= 1, 'positive integer --attempt required');
  const retired = retireState(normalizedRoot, issue, attempt);
  need(!retired.unfinished, `attempt ${attempt} has an unfinished retire plan`);
  need(!retired.retired, `attempt ${attempt} is retired`);
  let entry;
  try { entry = registryEntry(normalizedRoot, issue, attempt); }
  catch (error) { need(false, error.message); }
  need(path.isAbsolute(entry.worktree ?? ''), 'attempt worktree path required');
  try { checkStandaloneWorktree(entry); }
  catch (error) { need(false, error.message); }
  let report;
  try { ({ report } = confirmedShip(normalizedRoot, entry)); }
  catch (error) { need(false, `no confirmed green Ship of attempt ${attempt}: ${error.message}`); }
  let resolved;
  try { resolved = attemptDeployContext(normalizedRoot, entry, report, { config, repo }); }
  catch (error) { need(false, error.message.replace(/^deploy:\s*/u, '')); }
  need(resolved.config, 'attempt config unavailable; pass --config FILE');
  need(resolved.repo, 'attempt repository unavailable; pass --repo OWNER/REPO');
  return {
    root: normalizedRoot,
    config: resolved.config,
    worktree: entry.worktree,
    repo: resolved.repo,
    issue,
    head: report.head,
    pr: resolved.pr,
    ...(report.prReport ? { prReport: report.prReport } : {}),
    workerAttempt: attempt,
    ...(resolved.release ? { packRelease: true } : {}),
    ...(alreadyMerged ? { alreadyMerged: true } : {}),
  };
}

export function parseDeployCli(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || rest.includes('--help')) return { help: true };
  need(['merge', 'prove', 'local', 'check', 'rollback', 'return', 'outcome'].includes(command), 'unknown command');
  let args;
  try {
    args = commandFlags(rest, ['already-merged', 'no-wait-landing']);
    allowedFlags(args, ['request', 'root', 'issue', 'attempt', 'config', 'repo', 'already-merged', 'no-wait-landing']);
  } catch (error) {
    need(false, error.message);
  }
  const attemptFlags = ['root', 'issue', 'attempt', 'config', 'repo'].filter(key => args[key] !== undefined);
  if (args['already-merged'] && command !== 'merge') need(false, '--already-merged is valid only with merge');
  if (args['no-wait-landing'] && command !== 'merge') need(false, '--no-wait-landing is valid only with merge');
  if (args.request !== undefined) {
    need(attemptFlags.length === 0, 'use either --request FILE or --root/--issue/--attempt, not both');
    const request = readJson(args.request);
    need(request && typeof request === 'object' && !Array.isArray(request), 'request JSON must be an object');
    return {
      help: false,
      command,
      request: {
        ...request,
        ...(args['already-merged'] ? { alreadyMerged: true } : {}),
        ...(args['no-wait-landing'] ? { waitLanding: false } : {}),
      },
    };
  }
  need(attemptFlags.length > 0, '--request FILE (or --root --issue --attempt for merge --already-merged / outcome) required');
  need(['merge', 'outcome'].includes(command), '--root/--issue/--attempt is supported only for merge --already-merged and outcome; use --request FILE');
  if (command === 'merge') need(args['already-merged'] === true, 'merge without --request requires --already-merged; use --request FILE for a live merge');
  need(/^[1-9]\d*$/u.test(args.attempt ?? ''), 'positive integer --attempt required');
  const request = requestFromAttempt({
    root: args.root,
    issue: args.issue,
    attempt: Number(args.attempt),
    config: args.config,
    repo: args.repo,
    alreadyMerged: command === 'merge',
  });
  return { help: false, command, request };
}

const DEPLOY_USAGE = 'deploy.mjs merge|prove|local|check|rollback|return|outcome --request FILE (see skills/deploy/references/)\n' +
  '  backfill already-merged PR: deploy.mjs merge --root DIR --issue KEY --attempt N [--config FILE] [--repo OWNER/REPO] --already-merged\n' +
  '  close backfilled run:       deploy.mjs outcome --root DIR --issue KEY --attempt N [--config FILE] [--repo OWNER/REPO]';

if (isMain(import.meta.url)) {
  try {
    const parsed = parseDeployCli(process.argv.slice(2));
    if (parsed.help) console.log(DEPLOY_USAGE);
    else runDeploy(parsed.command, parsed.request).then(result => console.log(JSON.stringify(result))).catch(error => { console.error(error.message); process.exitCode = 1; });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

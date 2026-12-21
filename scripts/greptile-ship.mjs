import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicJson, digest, readJson, resolvedLocation, validateEvidenceGrants, withLock } from './runtime.mjs';
import { ghJson, readPrIssueComments, SHIP_MARKER, urgentRemark } from './pr-publications.mjs';
import { dispatchEvidenceRoots, HostRunBusy, hostRunsInProgress, withHostRunLock } from './review-rounds.mjs';

export { greptileModeAtBase } from './settings.mjs';

export const GREPTILE_CHECK = 'Greptile Review';
export const GREPTILE_WINDOW_MS = 5 * 60_000;
const SHA = /^[a-f0-9]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const AUTHOR = /^(greptile-apps|greptile)\[bot\]$/;
const MENTION = /@greptileai(?![\w-])/i;
const DISABLED = /Automatic reviews are disabled/i;
const DECISION_MARKER = /^<!-- mono:ship -->\r?\n<!-- mono:greptile decision head=([a-f0-9]{40}) action=(call|skip) scope=(manual|[a-f0-9]{64}) -->\r?\n[^\r\n]+\r?\n\r?\nПричина: ([\s\S]+)$/;
const CALL_MARKER = /^<!-- mono:ship -->\r?\n<!-- mono:greptile call head=([a-f0-9]{40}) -->\r?\n@greptileai review \1(?:\r?\n|$)/;
const LEGACY_CALL = /^<!-- mono:ship -->\r?\n@greptileai review ([a-f0-9]{40})(?:\r?\n|$)/i;

const need = (condition, message) => { if (!condition) throw new Error(message); };
export const checkName = check => check.name ?? check.context;
export const greptileAuthor = user => AUTHOR.test(user?.login ?? '');
const fromGreptile = comment => greptileAuthor(comment.author) || /^(greptile-apps|greptile)$/.test(comment.author?.login);
export const originHead = comment => [comment?.original_commit_id, comment?.commit_id].find(sha => SHA.test(sha ?? ''));
// Keep the root finding's thread key; each urgent follow-up has its own stable GitHub id.
export function urgentBotReplies(thread, byNode, isBot = fromGreptile) {
  const rootId = thread.rootCommentId ?? thread.comments?.[0]?.id;
  return (thread.comments ?? []).flatMap(comment => {
    if (!isBot(comment) || !urgentRemark(comment.body)) return [];
    const rest = byNode?.get(comment.id);
    return [{
      id: comment.id === rootId ? thread.id : comment.id,
      comment,
      rest,
      head: originHead(rest),
      at: rest?.updated_at ?? comment.publishedAt,
    }];
  });
}
export const threadEvidence = comments => comments.filter(comment => fromGreptile(comment) || !comment.body?.includes(SHIP_MARKER));
export const greptileAppCheck = check => {
  const app = check.checkSuite?.app ?? check.app;
  return check.__typename !== 'StatusContext' && (/^(greptile-apps|greptile)$/.test(app?.slug ?? '') || app?.id === 867647);
};
export function greptileDecisionInput(action, reason) {
  need(action === 'call' || action === 'skip', 'Greptile decision must be call or skip');
  need(typeof reason === 'string' && reason.trim(), 'Greptile decision requires a nonempty reason');
  return { action, reason: reason.trim() };
}

const visibleReason = reason => reason.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('@', '&#64;');
const decisionLabel = action => action === 'call' ? 'вызвать' : 'пропустить';
const decisionBody = ({ head, action, reason, scope = 'manual' }) =>
  `${SHIP_MARKER}\n<!-- mono:greptile decision head=${head} action=${action} scope=${scope} -->\nGreptile: ${decisionLabel(action)} на \`${head}\`\n\nПричина: ${visibleReason(reason)}`;
const callBody = (head, reason, scope) =>
  `${SHIP_MARKER}\n<!-- mono:greptile call head=${head} -->\n@greptileai review ${head}\n\nПричина: ${visibleReason(reason)}` + (scope ? `\n\n<!-- mono:greptile scope=${scope} -->` : '');
const belongsTo = (comment, viewer) => Boolean(viewer && comment.user?.login === viewer);

export function greptilePublications(comments = [], viewer, prAuthor, managed = false, accepted = []) {
  const decisions = [], calls = [...accepted];
  const acceptedIds = new Set(accepted.map(call => call.commentId).filter(Number.isSafeInteger));
  let unmarked = 0;
  for (const comment of comments) {
    if (acceptedIds.has(comment.id)) continue;
    const body = comment.body ?? '';
    const decision = DECISION_MARKER.exec(body);
    const call = CALL_MARKER.exec(body) ?? LEGACY_CALL.exec(body);
    if (decision) {
      const [, head, action, scope, text] = decision;
      const reason = text.replaceAll('&#64;', '@').replaceAll('&lt;', '<').replaceAll('&amp;', '&');
      if (reason.trim() && body === decisionBody({ head, action, reason, scope }))
        decisions.push({ head, action, scope, reason, byViewer: belongsTo(comment, viewer), comment });
    // Count the actual marked command on the PR, even for legacy calls.
    // Neither changed credentials nor a new evidence directory undo that cost.
    } else if (call && (managed || belongsTo(comment, viewer) || belongsTo(comment, prAuthor)) && Number.isFinite(Date.parse(comment.created_at))) {
      const scope = /\n<!-- mono:greptile scope=([a-f0-9]{64}) -->$/.exec(body)?.[1];
      calls.push({
        head: call[1],
        at: Date.parse(comment.created_at),
        ...(Number.isSafeInteger(comment.id) ? { commentId: comment.id } : {}),
        ...(scope ? { scope } : {}),
      });
    } else if (comment.user?.type !== 'Bot' && MENTION.test(body)) unmarked++;
  }
  calls.sort((a, b) => a.at - b.at);
  return { decisions, calls, unmarked };
}

function withDecisionLock(pins, run) {
  const root = path.dirname(path.dirname(path.dirname(pins.file)));
  return withHostRunLock(root, () => {
    if (hostRunsInProgress(root).length) throw new HostRunBusy('Greptile decision waits for host verification to settle');
    return run();
  });
}

export function greptileDecisionBinding(preflight, repo, number) {
  if (!preflight.pins) return null;
  const { file, digest: pinsDigest } = preflight.pins;
  const attempt = path.basename(path.dirname(file));
  return { attempt, pinsDigest, repo: repo.toLowerCase(), number, head: preflight.head };
}

export function decisionFile(evidenceRoot, binding) {
  const { attempt, pinsDigest, head, repo, number } = binding;
  need(/^[A-Z][A-Z0-9]*-\d+-a[1-9]\d*$/.test(attempt) && /^[a-f0-9]{64}$/.test(pinsDigest) && SHA.test(head) &&
    REPO.test(repo) && Number.isSafeInteger(number) && number > 0, 'invalid Greptile decision binding');
  return path.join(evidenceRoot, `${head}.greptile-${digest(binding)}.json`);
}

// A later skip (even in a different attempt) reports the wait of the original caller.
function callStart(evidenceRoot, binding, publications, fallback) {
  const first = publications.calls?.[0];
  if (!first) return fallback;
  for (const { action, head, scope, comment } of [...publications.decisions].reverse()) {
    if (first.scope && scope !== first.scope) continue;
    if (action !== 'call' || head !== first.head || scope === 'manual' || Date.parse(comment.created_at) > first.at) continue;
    const file = path.join(evidenceRoot, `${head}.greptile-${scope}.json`);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const saved = readJson(file);
    if (saved.action === 'call' && saved.commentId === comment.id && saved.commentAuthorId === comment.user?.id &&
        saved.binding.repo === binding.repo && saved.binding.number === binding.number && digest(saved.binding) === scope)
      return saved.firstCleanAt;
  }
  return undefined;
}

export const waitingForGreptile = request => request.pins ? 'ждёт решения сбора ревью о Greptile' : 'ждёт решения ведущего о Greptile';

export function withGreptileDecision(preflight, repo, number, publications, useDecision) {
  const read = () => useDecision(currentDecision(preflight, repo, number, publications));
  return preflight.pins ? withDecisionLock(preflight.pins, read) : read();
}

function currentDecision(preflight, repo, number, publications) {
  const binding = greptileDecisionBinding(preflight, repo, number);
  const scope = binding ? digest(binding) : 'manual';
  const candidates = publications.decisions.filter(item => item.scope === scope && item.head === preflight.head);
  if (!binding) {
    const manual = candidates.filter(item => item.byViewer);
    need(manual.length <= 1, 'ambiguous Greptile decision on this head');
    return manual.length ? { action: manual[0].action, reason: manual[0].reason } : null;
  }
  const file = decisionFile(preflight.evidenceRoot, binding);
  if (!fs.existsSync(file)) return null;
  need(fs.lstatSync(file).isFile(), 'Greptile decision must be a regular evidence file');
  const saved = readJson(file);
  if (saved.pending) return null;
  const decision = greptileDecisionInput(saved.action, saved.reason);
  const comment = candidates.find(item => item.comment.id === saved.commentId)?.comment;
  need(digest(saved.binding) === scope && Number.isSafeInteger(saved.commentAuthorId) && comment?.user?.id === saved.commentAuthorId &&
    comment.body === decisionBody({ ...decision, head: binding.head, scope }), 'Greptile decision publication does not match host evidence');
  const origin = Object.hasOwn(saved, 'origin') ? saved.origin : 'manual';
  need(['auto', 'manual'].includes(origin), 'invalid Greptile decision origin');
  return { ...decision, origin, firstCleanAt: callStart(preflight.evidenceRoot, binding, publications, saved.firstCleanAt) };
}

export const readGreptileDecision = (preflight, repo, number, publications) =>
  withGreptileDecision(preflight, repo, number, publications, decision => decision);

function api(repo, number, head, { json = ghJson, beforeWrite } = {}) {
  need(REPO.test(repo ?? '') && Number.isSafeInteger(number) && number > 0 && SHA.test(head ?? ''), 'repo, PR and head required');
  const pr = () => {
    const current = json('api', `repos/${repo}/pulls/${number}`);
    need(current?.state === 'open' && current.head?.sha === head, 'open PR head changed before Greptile publication');
    beforeWrite?.(current);
    return current;
  };
  const viewer = () => json('api', 'user');
  return {
    pr, viewer,
    publications: (prAuthor, login = viewer().login, managed, accepted) => greptilePublications(readPrIssueComments(repo, number, json), login, prAuthor, managed, accepted),
    activity: () => {
      const checkPages = json('api', '--paginate', '--slurp', `repos/${repo}/commits/${head}/check-runs?filter=all`);
      need(Array.isArray(checkPages) && checkPages.every(page => Array.isArray(page?.check_runs)), 'invalid GitHub check-runs response');
      const statusPages = json('api', '--paginate', '--slurp', `repos/${repo}/commits/${head}/statuses`);
      need(Array.isArray(statusPages) && statusPages.every(Array.isArray), 'invalid GitHub statuses response');
      const reviewPages = json('api', '--paginate', '--slurp', `repos/${repo}/pulls/${number}/reviews`);
      need(Array.isArray(reviewPages) && reviewPages.every(Array.isArray), 'invalid GitHub reviews response');
      const inlinePages = json('api', '--paginate', '--slurp', `repos/${repo}/pulls/${number}/comments`);
      need(Array.isArray(inlinePages) && inlinePages.every(Array.isArray), 'invalid GitHub inline comments response');
      const checks = [
        ...checkPages.flatMap(page => page.check_runs).map(run => ({ ...run, head: run.head_sha })),
        ...statusPages.flat().map(status => ({ ...status, __typename: 'StatusContext', head })),
      ];
      return { head, checks, reviews: reviewPages.flat(), inlineComments: inlinePages.flat() };
    },
    post: body => json('api', '--method', 'POST', `repos/${repo}/issues/${number}/comments`, '-f', `body=${body}`),
  };
}

const prKey = (repo, number) => digest({ repo: repo.toLowerCase(), number });

// Ship and remarks can only ask the host to read GitHub. No worker-supplied
// head, comment text or timestamp becomes evidence of a first observation.
export const observationRequest = (root, attempt) => path.join(root, 'reports', `${attempt}-greptile-observe.json`);
const commentKey = (id, body, at) => digest([id, body, at]);
function observations(evidenceRoot, repo, number) {
  const file = path.join(evidenceRoot, `greptile-observations-${prKey(repo, number)}.json`);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  need(!stat || stat.isFile(), 'invalid Greptile observation file');
  if (!stat) return { file, seen: {} };
  const seen = readJson(file);
  need(seen && typeof seen === 'object' && !Array.isArray(seen) &&
    Object.values(seen).every(heads => Array.isArray(heads) && heads.length > 0 && heads.every(sha => SHA.test(sha))),
    'invalid Greptile observation file');
  return { file, seen };
}

export function observeGreptileComments(pins, binding, number, head, json) {
  const repo = pins.shipRepo;
  return publicationLock(repo, number, () => withDecisionLock(binding, () => {
    const evidenceRoot = validateEvidenceGrants(pins.evidenceRoot, [pins.worktree, pins.root, ...(pins.workerWritableRoots ?? [])]);
    const comments = readPrIssueComments(repo, number, json);
    const pr = json('api', `repos/${repo}/pulls/${number}`);
    need(pr.state === 'open' && pr.head?.sha === head && pr.head.ref === pins.branch &&
      pr.head.repo?.full_name?.toLowerCase() === repo.toLowerCase() && SHA.test(head), 'PR moved during Greptile observation');
    const { file, seen } = observations(evidenceRoot, repo, number);
    for (const comment of comments) {
      if (!greptileAuthor(comment.user) || !comment.node_id || !comment.body?.trim()) continue;
      const key = commentKey(comment.node_id, comment.body, comment.updated_at ?? comment.created_at);
      const heads = seen[key] ??= [];
      if (!heads.includes(head)) heads.push(head);
    }
    atomicJson(file, seen);
  }));
}

export function bindGreptileComments(request, repo, number, snapshot) {
  const comments = (snapshot.botComments ?? []).filter(c => !c.head && greptileAuthor(c.user));
  if (!comments.length) return true;
  return withDecisionLock(request.pins, () => {
    const evidenceRoot = validateEvidenceGrants(request.evidenceRoot, [request.worktree, request.root, ...(request.workerWritableRoots ?? [])]);
    const { seen } = observations(evidenceRoot, repo, number);
    const resolved = [];
    for (const comment of comments) {
      const heads = seen[commentKey(comment.id, comment.body, comment.updatedAt ?? comment.createdAt)];
      if (!heads?.includes(snapshot.head)) {
        const signal = observationRequest(request.root, path.basename(path.dirname(request.pins.file)));
        if (!fs.lstatSync(signal, { throwIfNoEntry: false })?.isFile()) atomicJson(signal, {});
        return false;
      }
      resolved.push([comment, heads]);
    }
    for (const [comment, heads] of resolved) {
      comment.head = heads[0];
      comment.observedHeads = [...heads];
    }
    return true;
  });
}

// Read-only binding for host callers (reply publication, deploy): applies already-recorded
// collector observations without creating signal files or blocking when none exist yet.
export function applyGreptileObservations(pins, binding, repo, number, snapshot) {
  const comments = (snapshot?.botComments ?? []).filter(c => !c.head && greptileAuthor(c.user));
  if (!comments.length || !pins?.evidenceRoot || !binding?.file) return;
  withDecisionLock(binding, () => {
    const evidenceRoot = validateEvidenceGrants(pins.evidenceRoot, [pins.worktree, pins.root, ...(pins.workerWritableRoots ?? [])]);
    const { seen } = observations(evidenceRoot, repo, number);
    for (const comment of comments) {
      const heads = seen[commentKey(comment.id, comment.body, comment.updatedAt ?? comment.createdAt)];
      if (heads?.length) {
        comment.head = heads[0];
        comment.observedHeads = [...heads];
      }
    }
  });
}

// The worker signals readiness only. The collector reconstructs the binding and
// the entire command from the admitted round, decision evidence and live PR.
export const greptileRequestFile = (root, binding) =>
  path.join(root, 'reports', `greptile-request-${digest(binding)}.json`);

export function requestGreptileCall({ preflight, repo, number }) {
  const file = greptileRequestFile(preflight.root, greptileDecisionBinding(preflight, repo, number));
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) atomicJson(file, {});
}

function historyHostRoot(source, explicitRoot) {
  if (source?.pins?.file) return path.dirname(path.dirname(path.dirname(source.pins.file)));
  if (typeof explicitRoot === 'string' && path.isAbsolute(explicitRoot)) return explicitRoot;
  if (typeof source?.root === 'string' && path.isAbsolute(source.root)) return source.root;
  return null;
}

function historyOptions(source, explicitRoot) {
  const root = historyHostRoot(source, explicitRoot);
  const excluded = [source?.worktree, ...(source?.workerWritableRoots ?? [])].filter(Boolean);
  return { root, excluded };
}

const validScope = scope => scope === undefined || scope === null || /^[a-f0-9]{64}$/.test(scope);
const validCall = call => Boolean(call && typeof call === 'object' && SHA.test(call.head) && validScope(call.scope));
const normalizedCall = call => ({
  commentId: call.commentId,
  head: call.head,
  at: call.at,
  ...(call.scope ? { scope: call.scope } : {}),
});

function mergeCalls(...lists) {
  const byId = new Map();
  for (const list of lists) {
    for (const call of list) {
      if (!byId.has(call.commentId)) byId.set(call.commentId, normalizedCall(call));
    }
  }
  return [...byId.values()].sort((a, b) => a.at - b.at || a.commentId - b.commentId);
}

function readCallFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { file, calls: [], pending: null };
  need(stat.isFile(), 'Greptile calls must be a regular file');
  const { calls, pending } = readJson(file);
  need(Array.isArray(calls) && calls.every(call => validCall(call) && Number.isSafeInteger(call.commentId) &&
    Number.isFinite(call.at)) && (!pending || validCall(pending)), 'invalid Greptile call history');
  return { file, calls: calls.map(normalizedCall), pending: pending ?? null };
}

function callHistory(evidenceRoot, repo, number, { root = null, excluded = [] } = {}) {
  const guards = [root, ...excluded].filter(Boolean);
  const primaryDir = guards.length ? validateEvidenceGrants(evidenceRoot, guards) : resolvedLocation(evidenceRoot);
  const name = `greptile-calls-${prKey(repo, number)}.json`;
  const dirs = [primaryDir];
  const seen = new Set([primaryDir]);
  if (root) {
    for (const peer of dispatchEvidenceRoots(root)) {
      let resolved;
      try { resolved = guards.length ? validateEvidenceGrants(peer, guards) : resolvedLocation(peer); }
      catch { continue; }
      if (!seen.has(resolved)) { seen.add(resolved); dirs.push(resolved); }
    }
  }
  const entries = dirs.map(dir => readCallFile(path.join(dir, name)));
  const primary = entries[0];
  const pendings = entries.filter(entry => entry.pending);
  return {
    file: primary.file,
    ownCalls: primary.calls,
    calls: mergeCalls(...entries.map(entry => entry.calls)),
    pendings,
    pending: pendings[0]?.pending ?? null,
  };
}

function matchesPending(call, pending, entryIds) {
  if (!Number.isSafeInteger(call?.commentId) || entryIds.has(call.commentId)) return false;
  if (call.head !== pending.head) return false;
  return pending.scope ? call.scope === pending.scope : !call.scope;
}

// Reconcile lost POST responses across the current and peer evidence roots.
// Until confirmed, even a restart with another head, attempt, or evidenceRoot must not pay again.
function reconcile(history, publications) {
  if (!history?.pendings?.length) return;
  for (const entry of history.pendings) {
    const entryIds = new Set(entry.calls.map(c => c.commentId));
    const call = publications.calls.find(c => matchesPending(c, entry.pending, entryIds));
    need(Number.isSafeInteger(call?.commentId), 'Greptile call awaiting read-back');
    const saved = normalizedCall(call);
    const updatedOwn = mergeCalls(entry.calls, [saved]);
    atomicJson(entry.file, { calls: updatedOwn });
    entry.calls = updatedOwn;
    entry.pending = null;
    if (entry.file === history.file) history.ownCalls = updatedOwn;
    history.calls = mergeCalls(history.calls, [saved]);
  }
  history.pendings = [];
  history.pending = null;
}

export function readAcceptedCalls(preflight, repo, number) {
  const read = () => callHistory(preflight.evidenceRoot, repo, number, historyOptions(preflight)).calls;
  return publicationLock(repo, number, () => preflight.pins ? withDecisionLock(preflight.pins, read) : read());
}

export function recordAcceptedCall(preflight, repo, number, publications, observed) {
  const record = () => {
    const history = callHistory(preflight.evidenceRoot, repo, number, historyOptions(preflight));
    reconcile(history, publications);
    need(validCall(observed) && Number.isSafeInteger(observed.commentId) && Number.isFinite(observed.at),
      'Greptile call awaiting read-back');
    if (!history.ownCalls.some(c => c.commentId === observed.commentId)) {
      const updated = mergeCalls(history.ownCalls, [observed]);
      atomicJson(history.file, { calls: updated });
      history.ownCalls = updated;
      history.calls = mergeCalls(history.calls, [observed]);
    }
    return history.calls;
  };
  return publicationLock(repo, number, () => preflight.pins ? withDecisionLock(preflight.pins, record) : record());
}

function publicationLock(repo, number, action, guard) {
  const key = prKey(repo, number);
  return withLock(path.join(os.tmpdir(), `mono-pr-${process.getuid()}`, `${key}.lock`), guard ? () => guard(action) : action, { reclaim: true });
}

export async function publishGreptileDecision({ repo, number, head, action, reason, binding = null, evidenceRoot,
  root = null, excluded = [], firstCleanAt, automatic = false, releaseOnly = false }, io) {
  const github = api(repo, number, head, io);
  const file = binding ? decisionFile(evidenceRoot, binding) : null;
  need(!binding || (binding.head === head && binding.repo === repo.toLowerCase() && binding.number === number), 'Greptile decision scope mismatch');
  const scope = binding ? digest(binding) : 'manual';
  return publicationLock(repo, number, () => {
    const pr = github.pr();
    const intent = file && fs.existsSync(file) ? readJson(file) : null;
    need(!intent || (automatic && intent.pending && digest(intent.binding) === scope),
      'Greptile decision already recorded on this head');
    const viewer = github.viewer();
    need(!file || Number.isSafeInteger(viewer?.id) && viewer.id > 0, 'Greptile decision publication author unconfirmed');
    const history = evidenceRoot ? callHistory(evidenceRoot, repo, number, { root, excluded }) : null;
    const publications = github.publications(pr.user?.login, viewer.login, !!binding, history?.calls);
    reconcile(history, publications);
    const existing = publications.decisions.filter(item => item.head === head && item.scope === scope && (file || item.byViewer));
    const reuse = automatic && publications.calls.length > 0;
    need(reuse || !publications.calls.some(call => call.head === head), 'Greptile already called on this head');
    // Preserve the first writer across a lost POST response, even if a call appeared in between.
    const recover = intent && (existing.length || intent.origin === 'manual');
    const origin = recover ? intent.origin : automatic ? 'auto' : 'manual';
    const decision = recover ? greptileDecisionInput(intent.action, intent.reason)
      : !automatic ? greptileDecisionInput(action, reason)
      : reuse ? { action: 'skip', reason: 'ответ на прежней версии сохраняется' }
      : releaseOnly ? { action: 'skip', reason: 'только текст выпуска' }
      : { action: 'call', reason: 'Первый чистый круг ревью PR с кодом' };
    const body = decisionBody({ head, scope, ...decision });
    const author = existing.length ? intent?.commentAuthorId ?? viewer.id : viewer.id;
    need(existing.length === 0 || (file && existing.length === 1 && existing[0].comment.user?.id === author && existing[0].comment.body === body),
      'Greptile decision already published on this head');
    github.pr();
    const evidence = { ...decision, origin, firstCleanAt: intent?.firstCleanAt ?? firstCleanAt, binding };
    if (file && !existing.length) atomicJson(file, { ...evidence, pending: true, commentAuthorId: author });
    const comment = existing[0]?.comment ?? github.post(body);
    need(Number.isSafeInteger(comment?.id) && comment.body === body, 'Greptile decision publication unconfirmed');
    if (file) {
      need(comment.user?.id === author, 'Greptile decision publication author unconfirmed');
      atomicJson(file, { ...evidence, commentId: comment.id, commentAuthorId: author });
    }
    return { ...decision, head, commentId: comment.id, url: comment.html_url };
  }, io?.guard);
}

export function greptileCallReason({ snapshot, policy, decision, publications, settled }) {
  if (snapshot.mergeStateStatus === 'DRAFT' || snapshot.isDraft || publications.calls.some(call => call.head === snapshot.head)) return null;
  if (policy.shipBotMode === 'on-demand')
    return decision?.action === 'call' && !(decision.origin === 'auto' && publications.calls.length) ? decision.reason : null;
  if (settled || publications.calls.length || policy.shipBotMode === 'none' ||
    (policy.shipBotMode !== 'own' && !policy.botChecks.includes(GREPTILE_CHECK))) return null;
  return greptileActivity(snapshot) ? null : 'Greptile пока не начал ревью';
}

export function greptileActivity(snapshot) {
  return snapshot.checks.some(check => check.head === snapshot.head && checkName(check) === GREPTILE_CHECK) ||
    (snapshot.reviews ?? []).some(review => greptileAuthor(review.user) && review.commit_id === snapshot.head && review.state !== 'PENDING') ||
    (snapshot.inlineComments ?? []).some(comment => greptileAuthor(comment.user) && [comment.commit_id, comment.original_commit_id].includes(snapshot.head));
}

export async function publishGreptileCall({ repo, number, head, reason, oncePerPr = false, checkActivity = false, preflight = null, history: historySource = preflight, beforePost, onRefused }, io) {
  const github = api(repo, number, head, io);
  const binding = historySource && greptileDecisionBinding(historySource, repo, number);
  const scope = binding && digest(binding);
  return publicationLock(repo, number, () => {
    const pr = github.pr();
    const publish = () => {
      const history = historySource?.evidenceRoot
        ? callHistory(historySource.evidenceRoot, repo, number, historyOptions(historySource))
        : null;
      const publications = github.publications(pr.user?.login, undefined, !!binding, history?.calls);
      reconcile(history, publications);
      const existing = publications.calls.find(call => oncePerPr || call.head === head);
      if (existing) return { posted: false, at: existing.at };
      if (checkActivity && greptileActivity(github.activity())) return { posted: false, active: true };
      need(github.pr().draft === false, 'Greptile call requires leaving draft first');
      const post = message => {
        const body = callBody(head, message, scope);
        const pending = { head, ...(scope ? { scope } : {}) };
        if (history) atomicJson(history.file, { calls: history.ownCalls, pending });
        try { beforePost?.(); }
        catch (error) {
          if (history) atomicJson(history.file, { calls: history.ownCalls });
          throw error;
        }
        let comment;
        try { comment = github.post(body); }
        catch (error) {
          let response;
          try { response = JSON.parse(error.stdout); } catch {}
          const status = Number(response?.status ?? /\(HTTP (\d{3})\)/.exec(error.stderr ?? '')?.[1]);
          if ((status >= 400 && status < 500 && ![408, 499].includes(status)) || (error.pid === 0 && error.syscall === 'spawnSync gh')) {
            if (history) atomicJson(history.file, { calls: history.ownCalls });
            onRefused?.();
          }
          throw error;
        }
        const at = Date.parse(comment?.created_at);
        need(Number.isSafeInteger(comment?.id), 'Greptile call publication unconfirmed');
        if (history) atomicJson(history.file, { calls: mergeCalls(history.calls, [{
          commentId: comment.id, head, ...(scope ? { scope } : {}), at: Number.isFinite(at) ? at : Date.now(),
        }]) });
        need(comment.body === body && Number.isFinite(at), 'Greptile call publication unconfirmed');
        return { posted: true, at };
      };
      if (!preflight) return post(reason);
      const decision = currentDecision(preflight, repo, number, publications);
      need(decision?.action === 'call' && (reason === undefined || decision.reason === reason), 'Greptile call requires the current decision');
      if (decision.origin === 'auto' && publications.calls.length) return { posted: false, at: publications.calls.at(-1).at };
      return post(decision.reason);
    };
    return binding ? withDecisionLock(historySource.pins, publish) : publish();
  });
}

function firstAnswer(call, snapshot, now) {
  const end = Math.min(now, call.at + GREPTILE_WINDOW_MS);
  const inWindow = time => time >= call.at && time <= end;
  let first = Infinity;
  function consider(value) {
    const time = Date.parse(value);
    if (inWindow(time)) first = Math.min(first, time);
  }
  for (const { checks } of [snapshot, ...(snapshot.ciHistory ?? [])]) for (const check of checks) {
    if (checkName(check) === GREPTILE_CHECK && greptileAppCheck(check) && check.head === call.head &&
        check.status === 'COMPLETED' && check.conclusion === 'SUCCESS' && inWindow(Date.parse(check.startedAt)))
      consider(check.completedAt);
  }
  for (const review of snapshot.reviews ?? []) {
    if (greptileAuthor(review.user) && review.commit_id === call.head &&
        ['COMMENTED', 'APPROVED', 'CHANGES_REQUESTED'].includes(review.state) && !DISABLED.test(review.body ?? ''))
      consider(review.submitted_at);
  }
  for (const comment of snapshot.inlineComments ?? []) {
    if (greptileAuthor(comment.user) && [comment.commit_id, comment.original_commit_id].includes(call.head) && comment.body?.trim() && !DISABLED.test(comment.body))
      consider(comment.created_at);
  }
  return first;
}

export function greptileCallWait(publications, snapshot, now) {
  const { calls } = publications;
  if (!calls.length) return { deadline: null, outcome: 'нет' };
  const last = calls.at(-1), deadline = last.at + GREPTILE_WINDOW_MS;
  const answers = calls.map(call => firstAnswer(call, snapshot, now));
  if (answers.at(-1) === Infinity && now < deadline) return { deadline, outcome: null };
  const answeredAt = Math.min(...answers);
  const wait = answeredAt === Infinity ? { deadline, outcome: 'молчал' } : { deadline, outcome: 'ответил', answeredAt };
  // A manual retry can change the outcome, but intervening work is not idle time.
  if (calls.length > 1) wait.idleEnd = Math.min(answeredAt, calls[0].at + GREPTILE_WINDOW_MS);
  return wait;
}

export function combinedBotOutcome(...outcomes) {
  if (outcomes.includes(null)) return null;
  if (outcomes.includes('молчал')) return 'молчал';
  return outcomes.includes('ответил') ? 'ответил' : 'нет';
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicJson, digest, readJson, withLock } from './runtime.mjs';
import { ghJson, readPrIssueComments, SHIP_MARKER } from './pr-publications.mjs';
import { HostRunBusy, hostRunsInProgress, withHostRunLock } from './review-rounds.mjs';

export const GREPTILE_CHECK = 'Greptile Review';
export const GREPTILE_WINDOW_MS = 30 * 60_000;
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
export const greptileAppCheck = check => {
  const app = check.checkSuite?.app ?? check.app;
  return check.__typename !== 'StatusContext' && (/^(greptile-apps|greptile)$/.test(app?.slug ?? '') || app?.id === 867647);
};
export function greptileModeAtBase(mode, readConfig) {
  if (mode !== 'own') return mode;
  const config = readConfig();
  need(config && typeof config === 'object' && !Array.isArray(config), 'base Greptile settings must be a JSON object');
  return Array.isArray(config.autoReview) && config.autoReview.length === 0 ? 'on-demand' : mode;
}

export function greptileDecisionInput(action, reason) {
  need(action === 'call' || action === 'skip', 'Greptile decision must be call or skip');
  need(typeof reason === 'string' && reason.trim(), 'Greptile decision requires a nonempty reason');
  return { action, reason: reason.trim() };
}

const visibleReason = reason => reason.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('@', '&#64;');
const decisionLabel = action => action === 'call' ? 'вызвать' : 'пропустить';
const decisionBody = ({ head, action, reason, scope = 'manual' }) =>
  `${SHIP_MARKER}\n<!-- mono:greptile decision head=${head} action=${action} scope=${scope} -->\nGreptile: ${decisionLabel(action)} на \`${head}\`\n\nПричина: ${visibleReason(reason)}`;
const callBody = (head, reason) =>
  `${SHIP_MARKER}\n<!-- mono:greptile call head=${head} -->\n@greptileai review ${head}\n\nПричина: ${visibleReason(reason)}`;
const belongsTo = (comment, viewer) => Boolean(viewer && comment.user?.login === viewer);

export function greptilePublications(comments = [], viewer, prAuthor) {
  const decisions = [], calls = [];
  let unmarked = 0;
  for (const comment of comments) {
    const body = comment.body ?? '';
    const decision = DECISION_MARKER.exec(body);
    const call = CALL_MARKER.exec(body) ?? LEGACY_CALL.exec(body);
    if (decision) {
      const [, head, action, scope, text] = decision;
      const reason = text.replaceAll('&#64;', '@').replaceAll('&lt;', '<').replaceAll('&amp;', '&');
      if (reason.trim() && body === decisionBody({ head, action, reason, scope }))
        decisions.push({ head, action, scope, reason, byViewer: belongsTo(comment, viewer), comment });
    } else if (call && (belongsTo(comment, viewer) || belongsTo(comment, prAuthor)) && Number.isFinite(Date.parse(comment.created_at))) {
      calls.push({ head: call[1], at: Date.parse(comment.created_at) });
    } else if (comment.user?.type !== 'Bot' && MENTION.test(body)) unmarked++;
  }
  calls.sort((a, b) => a.at - b.at);
  return { decisions, calls, unmarked };
}

export function greptileDecisionBinding(preflight, repo, number) {
  if (!preflight.pins) return null;
  const { file, digest: pinsDigest } = preflight.pins;
  const attempt = path.basename(path.dirname(file));
  return { attempt, pinsDigest, repo: repo.toLowerCase(), number, head: preflight.head };
}

function decisionFile(evidenceRoot, binding) {
  const { attempt, pinsDigest, head, repo, number } = binding;
  need(/^[A-Z][A-Z0-9]*-\d+-a[1-9]\d*$/.test(attempt) && /^[a-f0-9]{64}$/.test(pinsDigest) && SHA.test(head) &&
    REPO.test(repo) && Number.isSafeInteger(number) && number > 0, 'invalid Greptile decision binding');
  return path.join(evidenceRoot, `${head}.greptile-${digest(binding)}.json`);
}

export function withGreptileDecision(preflight, repo, number, publications, useDecision) {
  const binding = greptileDecisionBinding(preflight, repo, number);
  const scope = binding ? digest(binding) : 'manual';
  const candidates = publications.decisions.filter(item => item.scope === scope && item.head === preflight.head);
  if (!binding) {
    const manual = candidates.filter(item => item.byViewer);
    need(manual.length <= 1, 'ambiguous Greptile decision on this head');
    return useDecision(manual.length ? { action: manual[0].action, reason: manual[0].reason } : null);
  }
  const root = path.dirname(path.dirname(path.dirname(preflight.pins.file)));
  return withHostRunLock(root, () => {
    if (hostRunsInProgress(root).length) throw new HostRunBusy('Greptile decision waits for host verification to settle');
    const file = decisionFile(preflight.evidenceRoot, binding);
    if (!fs.existsSync(file)) return useDecision(null);
    need(fs.lstatSync(file).isFile(), 'Greptile decision must be a regular evidence file');
    const saved = readJson(file);
    const decision = greptileDecisionInput(saved.action, saved.reason);
    const comment = candidates.find(item => item.comment.id === saved.commentId)?.comment;
    need(digest(saved.binding) === scope && Number.isSafeInteger(saved.commentAuthorId) && comment?.user?.id === saved.commentAuthorId &&
      comment.body === decisionBody({ ...decision, head: binding.head, scope }), 'Greptile decision publication does not match host evidence');
    return useDecision(decision);
  });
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
    publications: (prAuthor, login = viewer().login) => greptilePublications(readPrIssueComments(repo, number, json), login, prAuthor),
    post: body => json('api', '--method', 'POST', `repos/${repo}/issues/${number}/comments`, '-f', `body=${body}`),
  };
}

function publicationLock(repo, number, action) {
  const key = digest({ repo: repo.toLowerCase(), number });
  return withLock(path.join(os.tmpdir(), `mono-pr-${process.getuid()}`, `${key}.lock`), action, { reclaim: true });
}

export async function publishGreptileDecision({ repo, number, head, action, reason, binding = null, evidenceRoot }, io) {
  const decision = greptileDecisionInput(action, reason);
  const github = api(repo, number, head, io);
  const file = binding ? decisionFile(evidenceRoot, binding) : null;
  need(!binding || (binding.head === head && binding.repo === repo.toLowerCase() && binding.number === number), 'Greptile decision scope mismatch');
  const scope = binding ? digest(binding) : 'manual';
  const body = decisionBody({ head, scope, ...decision });
  return publicationLock(repo, number, () => {
    const pr = github.pr();
    need(!file || !fs.existsSync(file), 'Greptile decision already recorded on this head');
    const viewer = github.viewer();
    need(!file || Number.isSafeInteger(viewer?.id) && viewer.id > 0, 'Greptile decision publication author unconfirmed');
    const publications = github.publications(pr.user?.login, viewer.login);
    need(!publications.calls.some(call => call.head === head), 'Greptile already called on this head');
    const existing = publications.decisions.filter(item => item.head === head && item.scope === scope && (file || item.byViewer));
    need(existing.length === 0 || (file && existing.length === 1 && existing[0].byViewer && existing[0].comment.body === body),
      'Greptile decision already published on this head');
    github.pr();
    // If the host stopped after the POST, recover the same comment before writing evidence.
    const comment = existing[0]?.comment ?? github.post(body);
    need(Number.isSafeInteger(comment?.id) && comment.body === body, 'Greptile decision publication unconfirmed');
    if (file) {
      need(comment.user?.id === viewer.id, 'Greptile decision publication author unconfirmed');
      atomicJson(file, { ...decision, binding, commentId: comment.id, commentAuthorId: viewer.id });
    }
    return { ...decision, head, commentId: comment.id, url: comment.html_url };
  });
}

export function greptileCallReason({ snapshot, policy, decision, publications, settled }) {
  if (snapshot.mergeStateStatus === 'DRAFT' || snapshot.isDraft || publications.calls.some(call => call.head === snapshot.head)) return null;
  if (policy.shipBotMode === 'on-demand') return decision?.action === 'call' ? decision.reason : null;
  if (settled || publications.calls.length || policy.shipBotMode === 'none' ||
    (policy.shipBotMode !== 'own' && !policy.botChecks.includes(GREPTILE_CHECK))) return null;
  return greptileActivity(snapshot) ? null : 'Greptile пока не начал ревью';
}

export function greptileActivity(snapshot) {
  return snapshot.checks.some(check => check.head === snapshot.head && checkName(check) === GREPTILE_CHECK) ||
    (snapshot.reviews ?? []).some(review => greptileAuthor(review.user) && review.commit_id === snapshot.head && review.state !== 'PENDING') ||
    (snapshot.inlineComments ?? []).some(comment => greptileAuthor(comment.user) && comment.commit_id === snapshot.head);
}

export async function publishGreptileCall({ repo, number, head, reason, oncePerPr = false, preflight = null }, io) {
  const github = api(repo, number, head, io);
  const body = callBody(head, reason);
  return publicationLock(repo, number, () => {
    const pr = github.pr();
    const publications = github.publications(pr.user?.login);
    const existing = publications.calls.find(call => oncePerPr || call.head === head);
    if (existing) return { posted: false, at: existing.at };
    need(github.pr().draft === false, 'Greptile call requires leaving draft first');
    const post = () => {
      const comment = github.post(body);
      const at = Date.parse(comment?.created_at);
      need(Number.isSafeInteger(comment?.id) && comment.body === body && Number.isFinite(at), 'Greptile call publication unconfirmed');
      return { posted: true, at };
    };
    if (!preflight) return post();
    return withGreptileDecision(preflight, repo, number, publications, decision => {
      need(decision?.action === 'call' && decision.reason === reason, 'Greptile call requires the current leader decision');
      return post();
    });
  });
}

function answered(call, snapshot, now) {
  const inWindow = value => {
    const timestamp = Date.parse(value);
    return timestamp >= call.at && timestamp <= Math.min(now, call.at + GREPTILE_WINDOW_MS);
  };
  const checks = [snapshot, ...(snapshot.ciHistory ?? [])].flatMap(item => item.checks);
  return checks.some(check => checkName(check) === GREPTILE_CHECK && greptileAppCheck(check) && check.head === call.head &&
    check.status === 'COMPLETED' && check.conclusion === 'SUCCESS' && inWindow(check.startedAt) && inWindow(check.completedAt)) ||
    (snapshot.reviews ?? []).some(review => greptileAuthor(review.user) && review.commit_id === call.head &&
      ['COMMENTED', 'APPROVED', 'CHANGES_REQUESTED'].includes(review.state) && !DISABLED.test(review.body ?? '') && inWindow(review.submitted_at)) ||
    (snapshot.inlineComments ?? []).some(comment => greptileAuthor(comment.user) && comment.commit_id === call.head &&
      comment.body?.trim() && !DISABLED.test(comment.body) && inWindow(comment.created_at));
}

export function greptileCallWait(publications, snapshot, now) {
  const { calls } = publications;
  if (!calls.length) return { deadline: null, outcome: 'нет' };
  const last = calls.at(-1), deadline = last.at + GREPTILE_WINDOW_MS;
  const lastAnswered = answered(last, snapshot, now);
  if (!lastAnswered && now < deadline) return { deadline, outcome: null };
  return { deadline, outcome: lastAnswered || calls.slice(0, -1).some(call => answered(call, snapshot, now)) ? 'ответил' : 'молчал' };
}

export function combinedBotOutcome(...outcomes) {
  if (outcomes.includes(null)) return null;
  if (outcomes.includes('молчал')) return 'молчал';
  return outcomes.includes('ответил') ? 'ответил' : 'нет';
}

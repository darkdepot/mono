import { ghJson, readPrIssueComments, SHIP_MARKER, urgentRemark } from './pr-publications.mjs';

export { greptileModeAtBase } from './settings.mjs';

export const GREPTILE_CHECK = 'Greptile Review';
const SHA = /^[a-f0-9]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const AUTHOR = /^(greptile-apps|greptile)\[bot\]$/;
const MENTION = /@greptileai(?![\w-])/i;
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
const callBody = (head, reason) =>
  `${SHIP_MARKER}\n<!-- mono:greptile call head=${head} -->\n@greptileai review ${head}\n\nПричина: ${visibleReason(reason)}`;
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

export async function publishGreptileDecision({ repo, number, head, action, reason }, io) {
  const github = api(repo, number, head, io);
  const run = async () => {
    const pr = github.pr();
    const decision = greptileDecisionInput(action, reason);
    if (decision.action === 'call') need(pr.draft === false, 'Greptile call requires leaving draft first');
    const viewer = github.viewer();
    const publications = github.publications(pr.user?.login, viewer.login);
    const existing = publications.decisions.filter(item => item.head === head && item.scope === 'manual' && item.byViewer);
    need(!publications.calls.some(call => call.head === head), 'Greptile already called on this head');
    let comment;
    if (existing.length > 0 && decision.action === 'call' && existing.some(item => item.action === 'call')) {
      comment = existing.find(item => item.action === 'call').comment;
    } else {
      need(existing.length === 0, 'Greptile decision already published on this head');
      const body = decisionBody({ head, scope: 'manual', ...decision });
      github.pr();
      comment = github.post(body);
      need(Number.isSafeInteger(comment?.id) && comment.body === body, 'Greptile decision publication unconfirmed');
    }
    if (decision.action === 'call') {
      const call = await publishGreptileCall({ repo, number, head, reason: decision.reason }, io);
      need(call.posted, 'Greptile already called on this head');
      return { ...decision, head, commentId: comment.id, url: comment.html_url, called: true, call };
    }
    return { ...decision, head, commentId: comment.id, url: comment.html_url, called: false };
  };
  return io?.guard ? io.guard(run) : run();
}

export function greptileActivity(snapshot) {
  return snapshot.checks.some(check => check.head === snapshot.head && checkName(check) === GREPTILE_CHECK) ||
    (snapshot.reviews ?? []).some(review => greptileAuthor(review.user) && review.commit_id === snapshot.head && review.state !== 'PENDING') ||
    (snapshot.inlineComments ?? []).some(comment => greptileAuthor(comment.user) && [comment.commit_id, comment.original_commit_id].includes(snapshot.head));
}

export async function publishGreptileCall({ repo, number, head, reason, oncePerPr = false, checkActivity = false, beforePost }, io) {
  const github = api(repo, number, head, io);
  const pr = github.pr();
  const publications = github.publications(pr.user?.login);
  const existing = publications.calls.find(call => oncePerPr || call.head === head);
  if (existing) return { posted: false, at: existing.at };
  if (checkActivity && greptileActivity(github.activity())) return { posted: false, active: true };
  need(github.pr().draft === false, 'Greptile call requires leaving draft first');
  beforePost?.();
  const body = callBody(head, reason);
  const comment = github.post(body);
  const at = Date.parse(comment?.created_at);
  need(Number.isSafeInteger(comment?.id) && comment.body === body && Number.isFinite(at), 'Greptile call publication unconfirmed');
  return { posted: true, at };
}

export function combinedBotOutcome(...outcomes) {
  if (outcomes.includes(null)) return null;
  if (outcomes.includes('молчал')) return 'молчал';
  return outcomes.includes('ответил') ? 'ответил' : 'нет';
}

// The same PR objects feed Ship and Deploy. Deploy additionally authenticates
// orchestrator replies against the attempt journal.
import fs from 'node:fs';
import path from 'node:path';
import { atomicJson, canonical, digest, readJson, validateEvidenceGrants, withLockSync } from './runtime.mjs';
import { urgentRemark, SHIP_MARKER, ghJson, namesRemark } from './pr-publications.mjs';
import { shipCertificateCore, validateShipCertificate } from './ship-certificate.mjs';
import { blocksReviewLanding, prRemarkFindings } from './code-review.mjs';
import { hostRunsInProgress } from './review-rounds.mjs';

const SHA = /^[a-f0-9]{40}$/;
const REPLY = /^<!-- mono:ship-reply id=([A-Za-z0-9_.:/-]{1,200}) digest=([a-f0-9]{64}) class=(safe|dangerous|fixed)(?: head=([a-f0-9]{40}))? -->\r?\n/;
export const REPLY_LABELS = { safe: 'неопасное', dangerous: 'опасное', fixed: 'исправлено' };
const need = (ok, message) => { if (!ok) throw new Error(message); };
export const commentId = comment => comment?.node_id ?? comment?.id;
const login = comment => (comment?.user ?? comment?.author)?.login;
export const isShipReply = (comment, viewer) => !!viewer && login(comment) === viewer && comment.body?.includes(SHIP_MARKER);
const isBot = comment => comment.user?.type === 'Bot' || /\[bot\]$/i.test(login(comment) ?? '');
const created = comment => Date.parse(comment.created_at ?? comment.createdAt ?? comment.submitted_at ?? comment.submittedAt ?? comment.publishedAt);
const updated = comment => Date.parse(comment.updated_at ?? comment.updatedAt ?? comment.lastEditedAt) || created(comment);
const greenShipFile = (root, issue, attempt) => path.join(root, 'dispatch', `${issue}-a${attempt}`, 'green-ship.json');
const shipGrants = (root, worktree, grants) => grants ?? [worktree, path.join(root, 'reports')];
function readGreenShip(file) {
  if (!fs.existsSync(file)) return [];
  need(fs.lstatSync(file).isFile(), 'green Ship history must be a regular file');
  return readJson(file);
}

function greenShipPublication(report) {
  const { head, sequence } = report;
  const at = Date.parse(report.publishedAt);
  need(Number.isFinite(at) && SHA.test(head), 'invalid green Ship publication');
  const { repo, pr } = validateShipCertificate({ ...report, certificate: shipCertificateCore(report.certificate) });
  return { head, at, repo, pr, sequence };
}

// The host observer seals each confirmed green phase before announcing it.
export function recordGreenShip({ root, worktree, grants }, report) {
  const publication = greenShipPublication(report);
  const file = greenShipFile(root, report.issue, report.attempt);
  const roots = shipGrants(root, worktree, grants);
  validateEvidenceGrants(file, roots, 'green Ship history');
  const lock = validateEvidenceGrants(path.join(root, 'launch.lock'), roots, 'green Ship history lock');
  withLockSync(lock, () => {
    // The host snapshot covers every attempt's Ship history in this root.
    // On the next watcher scan, use the same report's publication time.
    need(!hostRunsInProgress(root).length, 'waiting for host verification to settle before recording green Ship');
    const history = readGreenShip(file);
    if (!history.some(item => item.sequence === publication.sequence))
      atomicJson(file, [...history, publication]);
  }, { tries: 1 });
}

export function requireObservedGreenShip(root, report) {
  const file = greenShipFile(root, report.issue, report.attempt);
  validateEvidenceGrants(file, report.capsule.writable_roots, 'green Ship history');
  const { head, at, repo, pr, sequence } = greenShipPublication(report);
  need(readGreenShip(file).some(item => item.sequence === sequence && item.head === head && item.at === at && item.repo === repo && item.pr === pr),
    'green Ship publication unconfirmed; run watch-workers.mjs --root ROOT --once on the host, then retry delivery-state.mjs publish');
}

export function greenShipHistory({ root, issue, attempt, worktree, repo, pr, grants, currentAttemptOnly = false }) {
  const history = [];
  for (let n = currentAttemptOnly ? attempt : 1; n <= attempt; n++) {
    const file = greenShipFile(root, issue, n);
    validateEvidenceGrants(file, shipGrants(root, worktree, grants), 'green Ship history');
    history.push(...readGreenShip(file).filter(item => (!item.repo || item.repo === repo) && item.pr === pr));
  }
  return history.sort((a, b) => a.at - b.at);
}

export function replyJournalFile(binding, attempt = binding.attempt) {
  return path.join(binding.root, 'dispatch', `${binding.issue}-a${attempt}`, 'late-pr-replies.json');
}

export function replyJournal(binding, grants) {
  const entries = [];
  for (let n = 1; n <= binding.attempt; n++) {
    const file = replyJournalFile(binding, n);
    validateEvidenceGrants(file, grants, 'late PR reply journal');
    if (!fs.existsSync(file)) continue;
    need(fs.lstatSync(file).isFile(), 'late PR reply journal must be a regular file');
    const saved = readJson(file);
    need(saved.issue === binding.issue && saved.attempt === n && Array.isArray(saved.replies), 'late PR reply journal belongs to another attempt');
    if (saved.repo.toLowerCase() !== binding.repo.toLowerCase() || saved.pr !== binding.pr) continue;
    entries.push(...saved.replies);
  }
  return entries;
}

export function markedReply(comment) {
  const match = REPLY.exec(comment?.body ?? '');
  if (!match || (match[3] === 'fixed') !== Boolean(match[4])) return null;
  const [, id, textDigest, kind, head] = match;
  return { id, textDigest, kind, ...(head ? { head } : {}) };
}

export function replyBody({ id, textDigest, kind, head, reason }) {
  return `<!-- mono:ship-reply id=${id} digest=${textDigest} class=${kind}${head ? ` head=${head}` : ''} -->\n` +
    `Оркестратор: ${REPLY_LABELS[kind]} (${id})${head ? ` на \`${head}\`` : ''}.\n\n${reason}`;
}

function matchJournal(comment, reply, journal) {
  return journal.some(row => canonical(row.reply) === canonical(reply) && row.commentId === commentId(comment) &&
    row.authorId === comment.user?.id && row.publicationDigest === digest(comment.body) && row.at === created(comment));
}

export function writeAccess(repo, json = ghJson) {
  // Association alone does not give a human author write permission.
  const cached = new Map();
  return username => {
    if (!username) return false;
    if (!cached.has(username)) {
      const result = json('api', `repos/${repo}/collaborators/${encodeURIComponent(username)}/permission`);
      need(['admin', 'write', 'read', 'none'].includes(result.permission), 'PR author write permission unavailable');
      cached.set(username, ['admin', 'write'].includes(result.permission));
    }
    return cached.get(username);
  };
}

export function lateRemarks({ snapshot, issueComments = [], reviewComments = [], reviewBodies = snapshot.reviews ?? [], pr = {} },
  { publications, journal, hasWrite = name => name === snapshot.viewer, fixed = () => false, forShip = false }) {
  if (!publications.length) return { remarks: [], replies: [], danger: new Map() };
  const first = publications[0].at, head = snapshot.head;
  const onHead = publications.filter(item => item.head === head);
  const latest = onHead.at(-1)?.at ?? -Infinity;
  const shipUser = comment => [snapshot.viewer, pr?.user?.login].filter(Boolean).includes(login(comment));
  const replies = issueComments.flatMap(comment => {
    const reply = markedReply(comment);
    if (!reply || !shipUser(comment) || (!forShip && !matchJournal(comment, reply, journal))) return [];
    return [{ ...reply, commentId: commentId(comment), at: created(comment) }];
  }).sort((a, b) => a.at - b.at);
  const replyIds = new Set(replies.map(reply => reply.commentId));
  // A confirmed classification stays dangerous even if the reply or original
  // comment is edited or deleted. A fixed reply must still be visible and valid.
  const danger = new Map();
  for (const row of (forShip ? [...replies, ...(journal ?? [])] : journal)) {
    const reply = row.reply ?? row;
    if (reply.kind === 'dangerous') danger.set(reply.id, row);
  }
  const inline = new Map(reviewComments.map(comment => [commentId(comment), comment]));
  for (const comment of (snapshot.threads ?? []).flatMap(thread => thread.comments ?? [])) {
    if (!inline.has(commentId(comment)) && comment.pullRequestReview?.state !== 'PENDING') inline.set(commentId(comment), comment);
  }
  const comments = [...issueComments, ...reviewBodies, ...inline.values()];
  const remarks = comments.flatMap(comment => {
    const id = commentId(comment), at = updated(comment);
    const classified = danger.get(id);
    // A review records its commit. An edit is a new event and may have been
    // made on another head. For comments without a head, use PR publication history.
    const urgentBot = isBot(comment) && urgentRemark(comment.body);
    const origin = urgentBot ? comment.original_commit_id ?? comment.commit_id : null;
    const onCommit = at === created(comment) ? origin ?? comment.commit_id : null;
    const commitPublication = onCommit && publications.find(item => item.head === onCommit);
    const boundary = commitPublication ? commitPublication.at : onCommit === head ? Infinity : first;
    if (!comment.body?.trim() || !(at > boundary || classified) || replyIds.has(id)) return [];
    if (!markedReply(comment) && shipUser(comment) && comment.body.includes(SHIP_MARKER)) return [];
    const owner = !isBot(comment) && hasWrite(login(comment));
    const kind = owner ? 'owner' : 'bot';
    const textDigest = digest(comment.body);
    const last = replies.findLast(reply => reply.id === id && reply.textDigest === textDigest && reply.at >= at);
    const observed = urgentBot && snapshot.botComments?.find(item => item.id === id && item.body === comment.body && item.observedHeads);
    const sourceHead = origin ?? observed?.head ?? classified?.onHead ?? (commitPublication ? onCommit : publications.findLast(item => item.at <= at)?.head);
    const remark = { id, textDigest, source: kind, comment, at, head: sourceHead };
    const verifiedFix = () => head !== sourceHead && fixed(remark);
    let closed = last?.kind === 'fixed' && last.head === head && verifiedFix() ||
      last?.kind === 'safe' && !classified && (!owner || forShip || latest >= last.at);
    if (forShip && owner && !closed) closed = verifiedFix();
    return [{ ...remark, closed: Boolean(closed), classified: !!classified }];
  });
  for (const [id, row] of danger) {
    if (remarks.some(remark => remark.id === id) || (forShip && !row.remark)) continue;
    const { textDigest } = row.reply;
    const remark = { id, textDigest, source: row.remark?.source, at: row.remark?.at ?? row.at,
      body: row.remark?.body, file: row.remark?.file, line: row.remark?.line, classified: true, head: row.onHead };
    const last = replies.findLast(reply => reply.id === id && reply.textDigest === textDigest && reply.at >= row.at);
    const canClose = forShip || (last?.kind === 'fixed' && last.head === head);
    remarks.push({ ...remark, closed: Boolean(canClose && head !== remark.head && fixed(remark)) });
  }
  return { remarks, replies, danger };
}

// Proof is the protected, spent round named by the collection on the incoming
// head. A carried/reused finding, unchecked closure or unrelated task change
// cannot establish a fix for this text.
export function verifiesLateFix(receipt, remark, head) {
  return !!receipt?.review?.taskChanges?.some(change => namesRemark(change.text, remark.id)) &&
    verifiesRemarkFix(receipt, remark, head);
}

// The local round number restarts after a rebase. An unrelated later CI
// fix may carry a checked closure, but cannot certify a different text.
export function verifiesGreptileFix(receipt, remark, head, previous, follows = () => true) {
  if (receipt.head !== head || head === remark.head || !SHA.test(remark.head ?? '')) return false;
  const finding = receipt.review?.record?.findings?.find(item => item.class === 'pr-remark' &&
    item.anchor === `bot ${remark.id}` && item.evidence === remark.comment.body &&
    item.status === 'closed' && item.unchecked === false);
  if (!finding) return false;
  // A strict round may recheck the closure and move lastCheckedHead.
  // Find the round given the original remark, including a verified same-head reuse.
  const rounds = receipt.review.record.rounds.filter(round => round.findingKeys?.includes(finding.key));
  return rounds.some(round => {
    if (round.head === remark.head || !SHA.test(round.head)) return false;
    if (remark.observedHeads ? remark.observedHeads.indexOf(round.head) <= 0 : !follows(remark.head, round.head)) return false;
    const proof = round.head === head ? receipt : previous(round.head);
    return (proof?.review?.spent || !!proof?.review?.reusedFrom) && proof.review.contractDigest === receipt.review.contractDigest &&
      verifiesRemarkFix(proof, remark, round.head, round.number, true);
  });
}

function verifiesRemarkFix(receipt, remark, head, number = receipt?.review?.round, greptile = false) {
  const review = receipt?.review, record = review?.record;
  if (receipt?.head !== head || !(Date.parse(receipt.recordedAt) >= remark.at) || !['clean', 'clean-with-successors'].includes(review?.outcome) ||
      !record?.rounds?.some(round => round.head === head && round.number === number)) return false;
  if (record.findings?.some(finding => !['closed', 'rejected'].includes(finding.status) && blocksReviewLanding(finding))) return false;
  const input = receipt.prRemarks?.find(item => item.id === remark.id && (!remark.source || item.source === remark.source));
  if (!input || input.head === head) return false;
  if (greptile && (!input.urgent || input.source !== 'bot' || input.head !== remark.head)) return false;
  if (remark.source === 'bot' && remark.head && input.head !== remark.head) return false;
  const body = remark.comment ? remarkBody(remark.comment.body, remark.source, remark.classified) : remark.body;
  if (body === undefined ? digest(input.body) !== remark.textDigest : input.body !== body) return false;
  const [{ key }] = prRemarkFindings([input]);
  const round = record.rounds.find(item => item.head === head && item.number === number);
  return round.findingKeys?.includes(key) && record.findings?.some(finding => finding.key === key &&
    finding.status === 'closed' && finding.unchecked !== true && finding.lastCheckedHead === head && finding.firstSeenHead !== head);
}

export function remarkBody(body, source, classified = false) {
  return source === 'bot' && (classified || urgentRemark(body)) ? body : clipRemark(body, 4000);
}

export function clipRemark(value, limit) {
  const body = String(value ?? '').trim();
  return body.length > limit ? `${body.slice(0, limit - 90)}…\n[full text sha256 ${digest(body)}]` : body;
}

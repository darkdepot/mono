// The same PR objects feed Ship and Deploy. Deploy additionally authenticates
// orchestrator replies against the attempt journal.
import fs from 'node:fs';
import path from 'node:path';
import { canonical, digest, readJson, validateEvidenceGrants } from './runtime.mjs';
import { SHIP_MARKER, ghJson, namesRemark } from './pr-publications.mjs';
import { shipCertificateCore, validateShipCertificate } from './ship-certificate.mjs';
import { blocksReviewLanding, prRemarkFindings } from './code-review.mjs';

const SHA = /^[a-f0-9]{40}$/;
const REPLY = /^<!-- mono:ship-reply id=([A-Za-z0-9_.:/-]{1,200}) digest=([a-f0-9]{64}) class=(safe|dangerous|fixed)(?: head=([a-f0-9]{40}))? -->\r?\n/;
export const REPLY_LABELS = { safe: 'неопасное', dangerous: 'опасное', fixed: 'исправлено' };
const need = (ok, message) => { if (!ok) throw new Error(message); };
export const commentId = comment => comment?.node_id ?? comment?.id;
const login = comment => (comment?.user ?? comment?.author)?.login;
const isBot = comment => comment.user?.type === 'Bot' || /\[bot\]$/i.test(login(comment) ?? '');
const created = comment => Date.parse(comment.created_at ?? comment.createdAt ?? comment.submitted_at ?? comment.submittedAt ?? comment.publishedAt);
const updated = comment => Date.parse(comment.updated_at ?? comment.updatedAt ?? comment.lastEditedAt) || created(comment);
const historyFiles = (directory, pattern) => fs.existsSync(directory) ? fs.readdirSync(directory)
  .filter(name => pattern.test(name)).map(name => path.join(directory, name)) : [];

function shipPublication(report, issue, attempt, repo, pr) {
  if (report.issue !== issue || report.attempt !== attempt || report.phase !== 'ship' || report.status !== 'green') return null;
  if (!Number.isFinite(Date.parse(report.publishedAt)) || !SHA.test(report.head)) return null;
  try {
    const certificate = validateShipCertificate({ ...report, certificate: shipCertificateCore(report.certificate) }, repo);
    return certificate.pr === pr ? { head: report.head, at: Date.parse(report.publishedAt) } : null;
  } catch { return null; }
}

export function greenShipHistory({ root, issue, attempt, worktree, repo, pr }) {
  const reportName = new RegExp(`^${issue}-phase-ship(?:-a([1-9][0-9]*)-s[1-9][0-9]*)?\\.json$`);
  const directories = [
    { directory: path.join(root, 'reports'), attempt },
    { directory: path.join(worktree, '.orchestrator'), attempt }
  ];
  const consumed = path.join(root, 'consumed');
  for (let n = 1; n < attempt; n++) {
    const archive = path.join(consumed, `${issue}-a${n}`, 'retired');
    for (const source of ['reports', 'fallback']) directories.push({ directory: path.join(archive, source), attempt: n });
  }
  const history = directories.flatMap(({ directory, attempt: number }) => historyFiles(directory, reportName)
    .map(file => shipPublication(readJson(file), issue, number, repo, pr)).filter(Boolean));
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
  for (const row of (forShip ? replies : journal)) {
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
    const onCommit = at === created(comment) ? comment.commit_id : null;
    const commitPublication = onCommit && publications.find(item => item.head === onCommit);
    const boundary = commitPublication ? commitPublication.at : onCommit === head ? Infinity : first;
    if (!comment.body?.trim() || !(at > boundary || classified) || replyIds.has(id)) return [];
    if (!markedReply(comment) && shipUser(comment) && comment.body.includes(SHIP_MARKER)) return [];
    const owner = !isBot(comment) && hasWrite(login(comment));
    const kind = owner ? 'owner' : 'bot';
    const textDigest = digest(comment.body);
    const last = replies.findLast(reply => reply.id === id && reply.textDigest === textDigest && reply.at >= at);
    const sourceHead = classified?.onHead ?? (commitPublication ? onCommit : publications.findLast(item => item.at <= at)?.head);
    const remark = { id, textDigest, source: kind, comment, at, head: sourceHead };
    const verifiedFix = () => head !== sourceHead && fixed(remark);
    let closed = last?.kind === 'fixed' && last.head === head && verifiedFix() ||
      last?.kind === 'safe' && !classified && (!owner || forShip || latest >= last.at);
    if (forShip && owner && !closed) closed = verifiedFix();
    return [{ ...remark, closed: Boolean(closed), classified: !!classified }];
  });
  if (!forShip) for (const [id, row] of danger) {
    if (!remarks.some(remark => remark.id === id))
      remarks.push({ id, source: 'bot', classified: true, closed: false, head: row.onHead });
  }
  return { remarks, replies, danger };
}

// Proof is the protected, spent round named by the collection on the incoming
// head. A carried/reused finding, unchecked closure or unrelated task change
// cannot establish a fix for this text.
export function verifiesLateFix(receipt, remark, head) {
  const review = receipt?.review, record = review?.record;
  if (receipt?.head !== head || !(Date.parse(receipt.recordedAt) >= remark.at) || !['clean', 'clean-with-successors'].includes(review?.outcome) ||
      !record?.rounds?.some(round => round.head === head && round.number === review.round)) return false;
  if (record.findings?.some(finding => !['closed', 'rejected'].includes(finding.status) && blocksReviewLanding(finding))) return false;
  if (!review.taskChanges?.some(change => namesRemark(change.text, remark.id))) return false;
  const input = receipt.prRemarks?.find(item => item.id === remark.id && item.source === remark.source);
  if (!input || input.head === head || input.body !== clipRemark(remark.comment?.body, 4000)) return false;
  const [{ key }] = prRemarkFindings([input]);
  const round = record.rounds.find(item => item.head === head && item.number === review.round);
  return round.findingKeys?.includes(key) && record.findings?.some(finding => finding.key === key &&
    finding.status === 'closed' && finding.unchecked !== true && finding.lastCheckedHead === head && finding.firstSeenHead !== head);
}

export function clipRemark(value, limit) {
  const body = String(value ?? '').trim();
  return body.length > limit ? `${body.slice(0, limit - 90)}…\n[full text sha256 ${digest(body)}]` : body;
}

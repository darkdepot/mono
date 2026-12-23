#!/usr/bin/env node
// The same PR objects feed Ship and Deploy. Deploy additionally authenticates
// orchestrator replies against the attempt journal.
// MONO-854: Also owns the merged-PR late-remarks journal (`<root>/late-remarks.json`),
// watcher scanner, and `ack` CLI entrypoint.
import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { atomicJson, canonical, digest, identity, IDENTITY_FIELDS, isMain, readJson, resolvedLocation, validateEvidenceGrants, withLockSync } from './runtime.mjs';
import { urgentRemark, SHIP_MARKER, ghJson, githubRepo, namesRemark } from './pr-publications.mjs';
import { shipBinding, shipCertificateCore } from './ship-certificate.mjs';
import { prRemarkFindings } from './code-review.mjs';
import { hostRunsInProgress } from './review-rounds.mjs';
import { awakeWindow, powerEvents } from './qa-sleep.mjs';

const SHA = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const REPLY = /^<!-- mono:ship-reply id=([A-Za-z0-9_.:/-]{1,200}) digest=([a-f0-9]{64}) class=(safe|dangerous|fixed)(?: head=([a-f0-9]{40}))? -->\r?\n/;
export const REPLY_LABELS = { safe: 'неопасное', dangerous: 'опасное', fixed: 'исправлено' };
const need = (ok, message) => { if (!ok) throw new Error(message); };
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const pathPrefix = value => value.endsWith(path.sep) ? value : value + path.sep;
const pathInside = (parent, child) => child === parent || child.startsWith(pathPrefix(parent));
const sha256File = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
export const commentId = comment => comment?.node_id ?? comment?.id;
const login = comment => (comment?.user ?? comment?.author)?.login;
export const isShipReply = (comment, viewer) => !!viewer && login(comment) === viewer && comment.body?.includes(SHIP_MARKER);
const isBot = comment =>
  comment?.user?.type === 'Bot' ||
  comment?.author?.__typename === 'Bot' ||
  comment?.author?.type === 'Bot' ||
  /\[bot\]$/i.test(login(comment) ?? '');
const created = comment => Date.parse(comment.created_at ?? comment.createdAt ?? comment.submitted_at ?? comment.submittedAt ?? comment.publishedAt);
const updated = comment => Date.parse(comment.updated_at ?? comment.updatedAt ?? comment.lastEditedAt) || created(comment);
const greenShipFile = (root, issue, attempt) => path.join(root, 'dispatch', `${issue}-a${attempt}`, 'green-ship.json');
const shipGrants = (root, worktree, grants) => grants ?? [worktree, path.join(root, 'reports')];
function readGreenShip(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  need(stat.isFile(), 'green Ship history must be a regular file');
  return readJson(file);
}

function greenShipPublication(report) {
  const { head, sequence } = report;
  const at = Date.parse(report.publishedAt);
  need(Number.isFinite(at) && SHA.test(head), 'invalid green Ship publication');
  const normalized = report.certificate !== undefined ? { ...report, certificate: shipCertificateCore(report.certificate) } : report;
  const { repo, pr } = shipBinding(normalized);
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

function assertOutsideGrants(candidateRoot, paths, grants) {
  const resolvedGrants = [...new Set(grants.map(resolvedLocation))];
  for (const grant of resolvedGrants) {
    need(!pathInside(grant, candidateRoot),
      `orchestrator root ${candidateRoot} is inside or equal to worker-writable root ${grant}`);
  }
  validateEvidenceGrants(paths.workersFile, resolvedGrants, 'orchestrator registry (workers.json)');
  validateEvidenceGrants(paths.dispatchDir, resolvedGrants, 'orchestrator dispatch directory');
  validateEvidenceGrants(paths.attemptDir, resolvedGrants, 'attempt dispatch directory');
  validateEvidenceGrants(paths.pinsFile, resolvedGrants, 'attempt pins');
  validateEvidenceGrants(paths.greenFile, resolvedGrants, 'green Ship history');
  return resolvedGrants;
}

function reportsCandidateRoots(previous, report) {
  const extract = value => {
    const candidates = new Map();
    for (const grant of value.capsule.writable_roots) {
      const normalized = path.resolve(grant);
      const resolved = resolvedLocation(grant);
      if (path.basename(normalized) !== 'reports' || path.basename(resolved) !== 'reports') continue;
      const rawParent = path.dirname(normalized);
      const resolvedRawParent = resolvedLocation(rawParent);
      const resolvedParent = path.dirname(resolved);
      if (resolvedParent === path.parse(resolvedParent).root) continue;
      const rawParentStat = fs.lstatSync(rawParent, { throwIfNoEntry: false });
      const info = {
        candidateRoot: resolvedParent,
        rawParentStat,
        reportsSymlink: resolvedRawParent !== resolvedParent,
      };
      const existing = candidates.get(resolvedParent);
      if (!existing || (!existing.rawParentStat?.isDirectory() && info.rawParentStat?.isDirectory()) ||
          (existing.reportsSymlink && !info.reportsSymlink)) {
        candidates.set(resolvedParent, info);
      }
    }
    return candidates;
  };
  const fromPrevious = extract(previous);
  const fromReport = extract(report);
  const common = [];
  for (const [resolvedParent, prevInfo] of fromPrevious) {
    const nextInfo = fromReport.get(resolvedParent);
    if (!nextInfo) continue;
    common.push({
      candidateRoot: resolvedParent,
      rawParentStat: prevInfo.rawParentStat?.isDirectory() && nextInfo.rawParentStat?.isDirectory()
        ? prevInfo.rawParentStat : null,
      reportsSymlink: prevInfo.reportsSymlink || nextInfo.reportsSymlink,
    });
  }
  return { common, previousCount: fromPrevious.size, reportCount: fromReport.size };
}

function verifyTrustedRoot(info, previous, report, output, baseGrants) {
  const { candidateRoot, rawParentStat, reportsSymlink } = info;
  const { issue, attempt } = previous;
  need(rawParentStat?.isDirectory(), 'orchestrator root missing or not a real directory');
  const rootStat = fs.lstatSync(candidateRoot, { throwIfNoEntry: false });
  need(rootStat?.isDirectory(), 'orchestrator root missing or not a real directory');
  need(!reportsSymlink, 'reports path must not be a symlink');

  const reportsDir = path.join(candidateRoot, 'reports');
  const reportsStat = fs.lstatSync(reportsDir, { throwIfNoEntry: false });
  need(!reportsStat || reportsStat.isDirectory(), 'reports path must be a real directory');

  const workersFile = path.join(candidateRoot, 'workers.json');
  const dispatchDir = path.join(candidateRoot, 'dispatch');
  const attemptDir = path.join(dispatchDir, `${issue}-a${attempt}`);
  const pinsFile = path.join(attemptDir, 'pins.json');
  const greenFile = greenShipFile(candidateRoot, issue, attempt);
  const paths = { workersFile, dispatchDir, attemptDir, pinsFile, greenFile };

  assertOutsideGrants(candidateRoot, paths, baseGrants);

  const workersStat = fs.lstatSync(workersFile, { throwIfNoEntry: false });
  need(workersStat?.isFile(), 'workers.json missing or not a regular file');
  const dispatchStat = fs.lstatSync(dispatchDir, { throwIfNoEntry: false });
  need(dispatchStat?.isDirectory(), 'dispatch directory missing or not a real directory');
  const attemptStat = fs.lstatSync(attemptDir, { throwIfNoEntry: false });
  need(attemptStat?.isDirectory(), `dispatch/${issue}-a${attempt} missing or not a real directory`);
  const pinsStat = fs.lstatSync(pinsFile, { throwIfNoEntry: false });
  need(pinsStat?.isFile(), 'attempt pins.json missing or not a regular file');
  const greenStat = fs.lstatSync(greenFile, { throwIfNoEntry: false });
  need(!greenStat || greenStat.isFile(), 'green Ship history must be a regular file');

  const workers = readJson(workersFile);
  need(plainObject(workers), 'workers.json must be an object');
  const entry = workers[issue];
  need(plainObject(entry) && entry.issue === issue && entry.attempt === attempt && entry.stage === 'mono-deliver',
    `workers.json has no matching mono-deliver entry for ${issue} attempt ${attempt}`);
  need(identity(entry) && IDENTITY_FIELDS.every(field => entry[field] === previous[field] && entry[field] === report[field]),
    'workers.json entry pack identity mismatch');
  need(typeof entry.worktree === 'string' && path.isAbsolute(entry.worktree),
    'workers.json entry requires an absolute worktree');
  need(typeof entry.thread_id === 'string' && entry.thread_id.trim().length > 0,
    'workers.json entry requires a nonempty thread_id');
  need(Number.isSafeInteger(entry.pid) && entry.pid > 0,
    'workers.json entry requires a positive integer pid');
  need((entry.pinsVersion ?? 0) === 0,
    'workers.json entry has unsupported pinsVersion');

  const resolvedWorktree = resolvedLocation(entry.worktree);
  for (const source of [previous, report]) {
    if (source.worktree !== undefined)
      need(typeof source.worktree === 'string' && path.isAbsolute(source.worktree) && resolvedLocation(source.worktree) === resolvedWorktree,
        'report worktree does not match workers.json entry');
    if (source.thread_id !== undefined)
      need(source.thread_id === entry.thread_id, 'report thread_id does not match workers.json entry');
  }
  // A resume in the same attempt updates workers.json pid while keeping the prior report on disk.
  if (report.pid !== undefined)
    need(report.pid === entry.pid, 'report pid does not match workers.json entry');
  const previousGrants = new Set(previous.capsule.writable_roots.map(resolvedLocation));
  const reportGrants = new Set(report.capsule.writable_roots.map(resolvedLocation));
  need(previousGrants.has(resolvedWorktree) && reportGrants.has(resolvedWorktree),
    'workers.json entry worktree is not present in capsule.writable_roots');

  need(plainObject(entry.pins) && typeof entry.pins.file === 'string' && path.isAbsolute(entry.pins.file) &&
    typeof entry.pins.digest === 'string' && SHA256.test(entry.pins.digest),
    'workers.json entry pins must provide an absolute file path and 64-hex sha256 digest');
  const entryPinsStat = fs.lstatSync(entry.pins.file, { throwIfNoEntry: false });
  need(entryPinsStat?.isFile(), 'workers.json entry pins.file missing or not a regular file');
  need(resolvedLocation(entry.pins.file) === resolvedLocation(pinsFile),
    `workers.json entry pins.file must point to ${pinsFile}`);
  need(sha256File(pinsFile) === entry.pins.digest,
    'attempt pins.json sha256 digest mismatch');

  const pins = readJson(pinsFile);
  need(plainObject(pins), 'attempt pins.json must be an object');
  need(typeof pins.root === 'string' && path.isAbsolute(pins.root) && resolvedLocation(pins.root) === candidateRoot,
    'attempt pins.json root does not match candidate orchestrator root');
  need(typeof pins.worktree === 'string' && path.isAbsolute(pins.worktree) && resolvedLocation(pins.worktree) === resolvedWorktree,
    'attempt pins.json worktree does not match workers.json entry');
  if (pins.issue !== undefined) need(pins.issue === issue, 'attempt pins.json issue mismatch');
  if (pins.attempt !== undefined) need(pins.attempt === attempt, 'attempt pins.json attempt mismatch');
  need(IDENTITY_FIELDS.every(field => pins[field] === entry[field]),
    'attempt pins.json pack identity mismatch');
  if (pins.thread_id !== undefined) need(pins.thread_id === entry.thread_id, 'attempt pins.json thread_id mismatch');
  if (pins.pid !== undefined) need(pins.pid === entry.pid, 'attempt pins.json pid mismatch');

  need(Array.isArray(pins.workerWritableRoots) && pins.workerWritableRoots.length > 0 &&
    pins.workerWritableRoots.every(grant => typeof grant === 'string' && path.isAbsolute(grant)),
    'attempt pins.json requires absolute workerWritableRoots');
  const resolvedPinsGrants = pins.workerWritableRoots.map(resolvedLocation);
  need(resolvedPinsGrants.includes(reportsDir) && resolvedPinsGrants.includes(resolvedWorktree),
    'attempt pins.json workerWritableRoots must include reports and worktree');

  const entryExtraGrants = [];
  for (const list of [entry.workerWritableRoots, entry.writable_roots]) {
    if (list === undefined) continue;
    need(Array.isArray(list) && list.every(grant => typeof grant === 'string' && path.isAbsolute(grant)),
      'workers.json writable roots must be absolute paths');
    entryExtraGrants.push(...list);
  }
  const combinedGrants = assertOutsideGrants(candidateRoot, paths,
    [...baseGrants, ...pins.workerWritableRoots, ...entryExtraGrants, entry.worktree]);

  if (output !== undefined) {
    const resolvedOutputDir = path.dirname(resolvedLocation(path.resolve(output)));
    const resolvedFallback = path.join(resolvedWorktree, '.orchestrator');
    need(resolvedOutputDir === reportsDir || resolvedOutputDir === resolvedFallback,
      'output path is outside attempt reports and worktree .orchestrator');
  }

  return { root: candidateRoot, writableRoots: combinedGrants };
}

// Without --root, resolve a candidate root only from <root>/reports grants in
// capsule.writable_roots and accept it only when isolated from writable roots
// and correlated with workers.json and the pinned dispatch/<ISSUE>-a<N>/pins.json.
export function resolveObservedGreenShipRoot(previous, report = previous, output) {
  need(previous?.stage === 'mono-deliver' && report?.stage === 'mono-deliver',
    'phase report stage must be mono-deliver');
  need(previous.issue === report.issue && previous.attempt === report.attempt,
    'phase report issue and attempt must match prior green Ship');
  need(IDENTITY_FIELDS.every(field => previous[field] === report[field]),
    'phase report pack identity must match prior green Ship');
  const { common, previousCount, reportCount } = reportsCandidateRoots(previous, report);
  if (!common.length) {
    const detail = previousCount || reportCount
      ? 'previous and incoming capsule.writable_roots disagree on <root>/reports grants'
      : 'capsule.writable_roots has no <root>/reports grant';
    throw new Error(`trusted orchestrator root not found (${detail}); pass --root explicitly`);
  }
  const baseGrants = [...previous.capsule.writable_roots, ...report.capsule.writable_roots];
  const valid = [], reasons = [];
  for (const candidate of common) {
    try { valid.push(verifyTrustedRoot(candidate, previous, report, output, baseGrants)); }
    catch (error) { reasons.push(`${candidate.candidateRoot}: ${error.message}`); }
  }
  if (valid.length === 1) return valid[0];
  if (valid.length > 1)
    throw new Error(`ambiguous trusted orchestrator root (${valid.map(item => item.root).join(', ')}); pass --root explicitly`);
  throw new Error(`trusted orchestrator root not found (${reasons.join('; ')}); pass --root explicitly`);
}

export function requireObservedGreenShip(root, report, extraGrants = []) {
  const file = greenShipFile(root, report.issue, report.attempt);
  validateEvidenceGrants(file, [...report.capsule.writable_roots, ...extraGrants], 'green Ship history');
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
    // A review or inline comment records its original commit. An edit is a new event and may have been
    // made on another head. For PR issue comments without a head, use host observations or PR publication history.
    const urgentBot = isBot(comment) && urgentRemark(comment.body);
    const origin = [comment.original_commit_id, comment.commit_id].find(sha => SHA.test(sha ?? '')) ?? null;
    const onCommit = at === created(comment) ? origin : null;
    const commitPublication = onCommit && publications.find(item => item.head === onCommit);
    const boundary = commitPublication ? commitPublication.at : onCommit === head ? Infinity : first;
    if (!comment.body?.trim() || !(at > boundary || classified) || replyIds.has(id)) return [];
    if (!markedReply(comment) && shipUser(comment) && comment.body.includes(SHIP_MARKER)) return [];
    const owner = !isBot(comment) && hasWrite(login(comment));
    const kind = owner ? 'owner' : 'bot';
    const textDigest = digest(comment.body);
    const last = replies.findLast(reply => reply.id === id && reply.textDigest === textDigest && reply.at >= at);
    const observed = urgentBot && snapshot.botComments?.find(item => item.id === id && item.body === comment.body && item.observedHeads?.length);
    const sameClassifiedText = (classified?.reply ?? classified)?.textDigest === textDigest;
    const sourceHead = (urgentBot ? origin : null) ?? (sameClassifiedText ? classified?.onHead : null) ?? observed?.head ??
      (commitPublication ? onCommit : publications.findLast(item => item.at <= at)?.head) ?? classified?.onHead;
    const remark = { id, textDigest, source: kind, comment, at, head: sourceHead, classified: !!classified };
    const verifiedFix = () => head !== sourceHead && fixed(remark);
    let closed = last?.kind === 'fixed' && last.head === head && verifiedFix() ||
      last?.kind === 'safe' && !classified && (!owner || forShip || latest >= last.at);
    if (forShip && owner && !closed) closed = verifiedFix();
    return [{ ...remark, closed: Boolean(closed) }];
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
  const expectedBody = remarkBody(remark.comment?.body, 'bot', true);
  const finding = receipt.review?.record?.findings?.find(item => item.class === 'pr-remark' &&
    item.anchor === `bot ${remark.id}` && item.evidence === expectedBody &&
    item.status === 'closed');
  if (!finding) return false;
  // A strict round may recheck the closure and move lastCheckedHead.
  // Find the round given the original remark, including a verified same-head reuse.
  const rounds = receipt.review.record.rounds.filter(round => round.findingKeys?.includes(finding.key));
  return rounds.some(round => {
    if (round.head === remark.head || !SHA.test(round.head)) return false;
    if (remark.observedHeads) {
      if (!Array.isArray(remark.observedHeads) || remark.observedHeads[0] !== remark.head || remark.observedHeads.indexOf(round.head) <= 0) return false;
    } else if (!follows(remark.head, round.head)) {
      return false;
    }
    const proof = round.head === head ? receipt : previous(round.head);
    return (proof?.review?.spent || !!proof?.review?.reusedFrom) && proof.review.contractDigest === receipt.review.contractDigest &&
      verifiesRemarkFix(proof, remark, round.head, round.number, true);
  });
}

function verifiesRemarkFix(receipt, remark, head, number = receipt?.review?.round, greptile = false) {
  const review = receipt?.review, record = review?.record;
  if (receipt?.head !== head || !(Date.parse(receipt.recordedAt) >= remark.at) || !['clean', 'clean-with-successors'].includes(review?.outcome) ||
      !record?.rounds?.some(round => round.head === head && round.number === number)) return false;
  const input = receipt.prRemarks?.find(item => item.id === remark.id && (!remark.source || item.source === remark.source));
  if (!input || input.head === head) return false;
  if (greptile && (!input.urgent || input.source !== 'bot' || input.head !== remark.head)) return false;
  if (remark.source === 'bot' && remark.head && input.head !== remark.head) return false;
  const body = remark.comment ? remarkBody(remark.comment.body, remark.source, remark.classified) : remark.body;
  if (body === undefined ? digest(input.body) !== remark.textDigest : input.body !== body) return false;
  const [{ key }] = prRemarkFindings([input]);
  const round = record.rounds.find(item => item.head === head && item.number === number);
  return round.findingKeys?.includes(key) && record.findings?.some(finding => finding.key === key &&
    finding.status === 'closed' && finding.lastCheckedHead === head && finding.firstSeenHead !== head);
}

export function remarkBody(body, source, classified = false) {
  return source === 'bot' && (classified || urgentRemark(body)) ? String(body ?? '') : clipRemark(body, 4000);
}

export function clipRemark(value, limit) {
  const body = String(value ?? '').trim();
  return body.length > limit ? `${body.slice(0, limit - 90)}…\n[full text sha256 ${digest(body)}]` : body;
}

// ---------------------------------------------------------------------------
// MONO-854 (U17): Post-merge bot remarks journal, watcher scanner, and `ack`.
// ---------------------------------------------------------------------------

export const DEFAULT_LATE_REMARK_INTERVAL_SEC = 600;
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9]*-[1-9]\d*$/;
const REMARK_ID_PATTERN = /^[^\s\r\n]{1,256}$/;
const INSPECTED_PR_SETTLE_MS = 5_000;
const MAX_RETAINED_ACKS = 1000;
const GH_TIMEOUT_MS = 120_000;
const execFileAsync = promisify(execFile);

const MERGED_PRS_QUERY =
  'query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){pullRequests(states:MERGED,first:100,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number mergedAt updatedAt} pageInfo{hasNextPage endCursor}}}}';
const PR_REVIEWS_QUERY =
  'query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviews(first:100,after:$after){nodes{id body state submittedAt updatedAt url author{__typename login}} pageInfo{hasNextPage endCursor}}}}}';
const PROBE_MERGED_PRS_QUERY =
  'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequests(states:MERGED,first:1,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number}}}}';

export const lateRemarksFile = root => path.join(root, 'late-remarks.json');
export const lateRemarksLockFile = root => path.join(root, 'late-remarks.lock');

function expandHomePath(value) {
  if (typeof value !== 'string') return value;
  if (value === '~' || value.startsWith('~/')) {
    const home = process.env.HOME;
    return home ? path.join(home, value.slice(1)) : value;
  }
  return value;
}

function normalizeIso(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function normalizeRemarkId(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return REMARK_ID_PATTERN.test(text) && !FORBIDDEN_KEYS.has(text) ? text : null;
}

function normalizeCursor(raw) {
  if (!plainObject(raw)) return null;
  const updatedAt = normalizeIso(raw.updatedAt ?? raw.updated_at);
  if (!updatedAt) return null;
  const id = raw.id === null || raw.id === undefined || raw.id === '' ? null : normalizeRemarkId(raw.id);
  return { updatedAt, id };
}

function normalizeRepoState(raw) {
  if (!plainObject(raw)) {
    return { cursor: null, lastScanAt: null, pending: {}, acked: {}, inspectedPrs: {} };
  }
  const cursor = normalizeCursor(raw.cursor) ?? normalizeCursor(raw);
  const lastScanAt = normalizeIso(raw.lastScanAt);
  const pending = {};
  if (plainObject(raw.pending)) {
    for (const [key, item] of Object.entries(raw.pending)) {
      const id = normalizeRemarkId(item?.id ?? key);
      const updatedAt = normalizeIso(item?.updatedAt);
      if (!id || !updatedAt) continue;
      pending[id] = { ...item, id, updatedAt };
    }
  }
  const acked = {};
  if (plainObject(raw.acked)) {
    for (const [key, item] of Object.entries(raw.acked)) {
      const id = normalizeRemarkId(item?.id ?? key);
      const updatedAt = normalizeIso(item?.updatedAt);
      if (!id || !updatedAt) continue;
      acked[id] = { ...item, id, updatedAt };
    }
  }
  const inspectedPrs = {};
  if (plainObject(raw.inspectedPrs)) {
    for (const [prNum, ts] of Object.entries(raw.inspectedPrs)) {
      const iso = normalizeIso(ts);
      if (/^[1-9]\d*$/.test(prNum) && iso) inspectedPrs[prNum] = iso;
    }
  }
  return { cursor, lastScanAt, pending, acked, inspectedPrs };
}

export function readLateRemarksJournal(root) {
  need(path.isAbsolute(root ?? ''), 'absolute --root required');
  const file = lateRemarksFile(root);
  if (!fs.existsSync(file)) return { schemaVersion: 1, repos: {} };
  const stat = fs.lstatSync(file);
  need(stat.isFile(), 'late-remarks.json must be a regular file');
  const parsed = readJson(file);
  need(plainObject(parsed), 'late-remarks.json must be a JSON object');
  const rawRepos = plainObject(parsed.repos)
    ? parsed.repos
    : Object.fromEntries(Object.entries(parsed).filter(([key]) => REPO_PATTERN.test(key)));
  const repos = {};
  for (const [repo, state] of Object.entries(rawRepos)) {
    if (!REPO_PATTERN.test(repo)) continue;
    repos[repo] = normalizeRepoState(state);
  }
  return { schemaVersion: 1, repos };
}

function findRepoKey(reposMap, repo) {
  const needle = String(repo ?? '').toLowerCase();
  return Object.keys(reposMap).find(key => key.toLowerCase() === needle) ?? null;
}

export function compareRemarkPoint(a, b) {
  const aMs = Date.parse(a?.updatedAt ?? '');
  const bMs = Date.parse(b?.updatedAt ?? '');
  if (!Number.isFinite(aMs) && !Number.isFinite(bMs)) return 0;
  if (!Number.isFinite(aMs)) return -1;
  if (!Number.isFinite(bMs)) return 1;
  if (aMs !== bMs) return aMs < bMs ? -1 : 1;
  const aId = a?.id == null ? '' : String(a.id);
  const bId = b?.id == null ? '' : String(b.id);
  return aId < bId ? -1 : aId > bId ? 1 : 0;
}

function repoFromConfigPath(configPath) {
  if (typeof configPath !== 'string' || !configPath.trim()) return null;
  const resolved = path.resolve(expandHomePath(configPath));
  if (path.basename(resolved) !== 'mono-workflow.config.json' || path.basename(path.dirname(resolved)) !== '.agents') {
    return null;
  }
  const repoDir = path.dirname(path.dirname(resolved));
  try {
    if (!fs.existsSync(repoDir) || !fs.statSync(repoDir).isDirectory()) return null;
    const url = execFileSync('git', ['-C', repoDir, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    }).trim();
    const slug = githubRepo(url);
    return slug && REPO_PATTERN.test(slug) ? slug : null;
  } catch {
    return null;
  }
}

export function resolveConfigGithubRepo(configPath) {
  return repoFromConfigPath(configPath);
}

export function discoverLateRemarkRepos({ root, repos = [], config = null } = {}) {
  const found = new Map();
  const add = value => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (!REPO_PATTERN.test(trimmed)) return;
    const key = trimmed.toLowerCase();
    if (!found.has(key)) found.set(key, trimmed);
  };
  if (root && path.isAbsolute(root) && fs.existsSync(lateRemarksFile(root))) {
    try {
      const journal = readLateRemarksJournal(root);
      for (const repo of Object.keys(journal.repos)) add(repo);
    } catch {}
  }
  for (const repo of repos) add(repo);
  if (config) add(repoFromConfigPath(config));
  return [...found.values()];
}

export function isLateRemarkRepoDue(repoState, nowMs, intervalSec = DEFAULT_LATE_REMARK_INTERVAL_SEC, getPower = powerEvents) {
  const lastScanMs = Date.parse(repoState?.lastScanAt ?? '');
  if (!Number.isFinite(lastScanMs)) return true;
  const intervalMs = Math.max(1, intervalSec) * 1000;
  const wallElapsed = nowMs - lastScanMs;
  if (wallElapsed < intervalMs) return false;
  const events = typeof getPower === 'function' ? getPower() : getPower;
  return awakeWindow(lastScanMs, nowMs, events).ms >= intervalMs;
}

export function hasDueLateRemarkRepos({ root, repos = [], config = null, nowMs = Date.now(), intervalSec = DEFAULT_LATE_REMARK_INTERVAL_SEC, power = powerEvents } = {}) {
  const candidateRepos = discoverLateRemarkRepos({ root, repos, config });
  if (candidateRepos.length === 0) return false;
  let journal;
  try { journal = readLateRemarksJournal(root); } catch { return true; }
  for (const repoInput of candidateRepos) {
    const key = findRepoKey(journal.repos, repoInput);
    const state = key ? journal.repos[key] : null;
    if (!state?.cursor || isLateRemarkRepoDue(state, nowMs, intervalSec, power)) return true;
  }
  return false;
}

export async function ghJsonAsync(...ghArgs) {
  const { stdout } = await execFileAsync('gh', ghArgs, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: GH_TIMEOUT_MS,
  });
  const text = String(stdout ?? '').trim();
  return text ? JSON.parse(text) : null;
}

function checkGraphqlResponse(data, label) {
  if (!plainObject(data)) throw new Error(`${label}: unexpected GraphQL response`);
  if (Array.isArray(data.errors) && data.errors.length > 0) {
    const messages = data.errors.map(err => err?.message || 'GraphQL error').join('; ');
    throw new Error(`${label}: ${messages}`);
  }
  return data;
}

async function fetchMergedPrReviews(repo, number, runGhJson) {
  const [owner, name] = repo.split('/');
  const reviews = [];
  const seenCursors = new Set();
  let cursor = null;
  do {
    const raw = await runGhJson(
      'api', 'graphql',
      '-f', `query=${PR_REVIEWS_QUERY}`,
      '-F', `owner=${owner}`,
      '-F', `name=${name}`,
      '-F', `number=${number}`,
      ...(cursor ? ['-f', `after=${cursor}`] : []),
    );
    const data = checkGraphqlResponse(raw, `${repo}#${number} reviews`);
    const page = data.data?.repository?.pullRequest?.reviews;
    need(Array.isArray(page?.nodes) && typeof page?.pageInfo?.hasNextPage === 'boolean',
      `${repo}#${number}: PR reviews page unavailable`);
    for (const review of page.nodes) {
      if (review) reviews.push(review);
    }
    if (page.pageInfo.hasNextPage) {
      const next = page.pageInfo.endCursor;
      need(typeof next === 'string' && next.length > 0 && !seenCursors.has(next),
        `${repo}#${number}: PR reviews pagination cursor invalid`);
      seenCursors.add(next);
      cursor = next;
    } else {
      cursor = null;
    }
  } while (cursor);
  return reviews;
}

async function fetchRestList(endpoint, runGhJson) {
  const raw = await runGhJson('api', '--paginate', '--slurp', endpoint);
  need(Array.isArray(raw), `${endpoint}: expected array response`);
  return raw.flat().filter(Boolean);
}

function extractPostMergeBotRemarks(repo, pr, { issueComments, reviewComments, reviews }, repoState) {
  const mergedMs = pr.mergedMs;
  const prUpdatedMs = pr.updatedMs;
  const cursor = repoState.cursor;
  const pending = repoState.pending ?? {};
  const acked = repoState.acked ?? {};

  const candidates = [
    ...issueComments.map(item => ({ kind: 'issue_comment', item })),
    ...reviewComments.map(item => ({ kind: 'review_comment', item })),
    ...reviews.map(item => ({ kind: 'review', item })),
  ];

  const found = [];
  const seenInPr = new Set();
  for (const { kind, item } of candidates) {
    if (!item || typeof item !== 'object') continue;
    if (kind === 'review' && item.state === 'PENDING') continue;
    if (item.pullRequestReview?.state === 'PENDING') continue;
    const body = typeof item.body === 'string' ? item.body : '';
    if (!body.trim()) continue;
    if (!isBot(item)) continue;
    if (body.includes(SHIP_MARKER) || markedReply(item)) continue;

    const id = normalizeRemarkId(commentId(item));
    if (!id || seenInPr.has(id)) continue;
    seenInPr.add(id);

    const createdMs = created(item);
    const rawUpdatedMs = updated(item);
    const hasExplicitUpdatedAt = Number.isFinite(Date.parse(item.updated_at ?? item.updatedAt ?? item.lastEditedAt ?? ''));
    const bodyDigest = digest(body);
    const prior = (Object.hasOwn(pending, id) ? pending[id] : null) ?? (Object.hasOwn(acked, id) ? acked[id] : null);
    const bodyEdited = Boolean(prior && prior.bodyDigest && prior.bodyDigest !== bodyDigest);

    let effectiveMs = Number.isFinite(rawUpdatedMs) ? rawUpdatedMs : createdMs;
    if (bodyEdited && !hasExplicitUpdatedAt && Number.isFinite(prUpdatedMs)) {
      effectiveMs = Math.max(Number.isFinite(effectiveMs) ? effectiveMs : 0, prUpdatedMs, Date.parse(prior.updatedAt) || 0);
    }
    if (!Number.isFinite(effectiveMs)) continue;

    // Only comments/reviews posted or edited at or after merge count as late post-merge remarks.
    if (effectiveMs < mergedMs && !bodyEdited) continue;

    const updatedAt = new Date(effectiveMs).toISOString();
    const createdAt = Number.isFinite(createdMs) ? new Date(createdMs).toISOString() : updatedAt;
    const point = { updatedAt, id };

    if (!bodyEdited && cursor && compareRemarkPoint(point, cursor) <= 0) continue;

    found.push({
      repo,
      pr: pr.number,
      id,
      kind,
      author: login(item) ?? 'bot',
      updatedAt,
      createdAt,
      bodyDigest,
      urgent: urgentRemark(body),
      url: item.html_url ?? item.url ?? null,
      ...(typeof item.path === 'string' ? { path: item.path } : {}),
      ...(Number.isSafeInteger(item.line ?? item.original_line) ? { line: item.line ?? item.original_line } : {}),
      bodyEdited,
    });
  }

  return found.sort(compareRemarkPoint);
}

export async function fetchMergedPrBotRemarks(repo, repoState, { nowMs = Date.now(), ghJson: runGhJson = ghJsonAsync } = {}) {
  need(REPO_PATTERN.test(repo ?? ''), `invalid GitHub repo: ${repo}`);
  const cursor = repoState?.cursor;
  need(cursor && Number.isFinite(Date.parse(cursor.updatedAt)), `missing cursor for ${repo}`);
  const cursorMs = Date.parse(cursor.updatedAt);
  const [owner, name] = repo.split('/');
  const priorInspected = repoState.inspectedPrs ?? {};

  const mergedPrs = [];
  const seenCursors = new Set();
  let pageCursor = null;
  while (true) {
    const raw = await runGhJson(
      'api', 'graphql',
      '-f', `query=${MERGED_PRS_QUERY}`,
      '-F', `owner=${owner}`,
      '-F', `name=${name}`,
      ...(pageCursor ? ['-f', `after=${pageCursor}`] : []),
    );
    const data = checkGraphqlResponse(raw, `${repo} merged PRs`);
    const page = data.data?.repository?.pullRequests;
    need(Array.isArray(page?.nodes) && typeof page?.pageInfo?.hasNextPage === 'boolean',
      `${repo}: merged pullRequests page unavailable`);

    let reachedBeforeCursor = false;
    for (const node of page.nodes) {
      if (!node || !Number.isSafeInteger(node.number) || node.number <= 0) continue;
      const updatedMs = Date.parse(node.updatedAt ?? '');
      const mergedMs = Date.parse(node.mergedAt ?? '');
      if (!Number.isFinite(updatedMs) || !Number.isFinite(mergedMs)) continue;
      if (updatedMs < cursorMs) {
        reachedBeforeCursor = true;
        break;
      }
      mergedPrs.push({
        number: node.number,
        mergedMs,
        updatedMs,
        updatedAt: new Date(updatedMs).toISOString(),
      });
    }
    if (reachedBeforeCursor || !page.pageInfo.hasNextPage) break;
    const next = page.pageInfo.endCursor;
    need(typeof next === 'string' && next.length > 0 && !seenCursors.has(next),
      `${repo}: merged pullRequests pagination cursor invalid`);
    seenCursors.add(next);
    pageCursor = next;
  }

  const remarks = [];
  const newlyInspected = {};
  for (const pr of mergedPrs) {
    const key = String(pr.number);
    if (priorInspected[key] === pr.updatedAt) continue;
    const [issueComments, reviewComments, reviews] = await Promise.all([
      fetchRestList(`repos/${repo}/issues/${pr.number}/comments`, runGhJson),
      fetchRestList(`repos/${repo}/pulls/${pr.number}/comments`, runGhJson),
      fetchMergedPrReviews(repo, pr.number, runGhJson),
    ]);
    remarks.push(...extractPostMergeBotRemarks(repo, pr, { issueComments, reviewComments, reviews }, repoState));
    if (nowMs - pr.updatedMs >= INSPECTED_PR_SETTLE_MS) {
      newlyInspected[key] = pr.updatedAt;
    }
  }

  remarks.sort(compareRemarkPoint);
  return { remarks, newlyInspected };
}

function advanceContiguousCursor(repoState) {
  const pendingList = Object.values(repoState.pending ?? {});
  let minPending = null;
  for (const item of pendingList) {
    if (!minPending || compareRemarkPoint(item, minPending) < 0) minPending = item;
  }
  const eligible = Object.values(repoState.acked ?? {}).filter(
    item => !minPending || compareRemarkPoint(item, minPending) < 0
  );
  let best = repoState.cursor ? { ...repoState.cursor } : null;
  for (const item of eligible) {
    const point = { updatedAt: item.updatedAt, id: item.id };
    if (!best || compareRemarkPoint(point, best) > 0) best = point;
  }
  if (best) repoState.cursor = best;
}

function pruneRepoCaches(repoState) {
  const cursor = repoState.cursor;
  if (cursor && Number.isFinite(Date.parse(cursor.updatedAt))) {
    const cursorMs = Date.parse(cursor.updatedAt);
    for (const [prNum, ts] of Object.entries(repoState.inspectedPrs ?? {})) {
      if (Date.parse(ts) < cursorMs) delete repoState.inspectedPrs[prNum];
    }
  }
  const ackEntries = Object.entries(repoState.acked ?? {});
  if (ackEntries.length > MAX_RETAINED_ACKS) {
    const sorted = ackEntries.sort(([, a], [, b]) => compareRemarkPoint(a, b));
    const keep = new Set();
    for (const [id, item] of sorted) {
      if (cursor && compareRemarkPoint(item, cursor) > 0) keep.add(id);
    }
    for (const [id] of sorted.slice(-MAX_RETAINED_ACKS)) keep.add(id);
    for (const [id] of ackEntries) {
      if (!keep.has(id)) delete repoState.acked[id];
    }
  }
}

export async function scanLateRemarks({
  root,
  repos = [],
  config = null,
  nowMs = Date.now(),
  intervalSec = DEFAULT_LATE_REMARK_INTERVAL_SEC,
  force = false,
  power = powerEvents,
  ghJson: runGhJson = ghJsonAsync,
} = {}) {
  need(path.isAbsolute(root ?? ''), 'absolute --root required');
  const candidateRepos = discoverLateRemarkRepos({ root, repos, config });
  if (candidateRepos.length === 0) {
    return { scanned: [], skipped: [], initialized: [], remarks: [], errors: [] };
  }

  let cachedPower = undefined;
  const getPower = () => {
    if (cachedPower === undefined) cachedPower = typeof power === 'function' ? power() : power;
    return cachedPower;
  };

  const snapshot = readLateRemarksJournal(root);
  const scanned = [];
  const skipped = [];
  const initialized = [];
  const remarks = [];
  const errors = [];

  for (const repoInput of candidateRepos) {
    const existingKey = findRepoKey(snapshot.repos, repoInput);
    const repo = existingKey ?? repoInput;
    const repoState = existingKey ? snapshot.repos[existingKey] : normalizeRepoState(null);

    if (!force && repoState.cursor && !isLateRemarkRepoDue(repoState, nowMs, intervalSec, getPower)) {
      skipped.push(repo);
      continue;
    }

    if (!repoState.cursor) {
      // First-time repo discovery: probe gh before initializing the cursor at nowMs
      // so an unreachable gh never writes a cursor and a healthy repo avoids flooding history.
      try {
        const [owner, name] = repo.split('/');
        const probe = await runGhJson(
          'api', 'graphql',
          '-f', `query=${PROBE_MERGED_PRS_QUERY}`,
          '-F', `owner=${owner}`,
          '-F', `name=${name}`,
        );
        checkGraphqlResponse(probe, `${repo} probe`);
        withLockSync(lateRemarksLockFile(root), () => {
          const fresh = readLateRemarksJournal(root);
          const key = findRepoKey(fresh.repos, repo) ?? repo;
          if (!fresh.repos[key]?.cursor) {
            const nowIso = new Date(nowMs).toISOString();
            fresh.repos[key] = {
              cursor: { updatedAt: nowIso, id: null },
              lastScanAt: nowIso,
              pending: {},
              acked: {},
              inspectedPrs: {},
            };
            atomicJson(lateRemarksFile(root), fresh);
          }
        }, { reclaimDead: true, waitMs: 30_000 });
        initialized.push(repo);
        scanned.push(repo);
      } catch (error) {
        errors.push({ repo, error: error?.message ?? String(error) });
      }
      continue;
    }

    let fetched;
    try {
      fetched = await fetchMergedPrBotRemarks(repo, repoState, { nowMs, ghJson: runGhJson });
    } catch (error) {
      // On network or gh failure, leave late-remarks.json untouched (cursor & lastScanAt stay put).
      errors.push({ repo, error: error?.message ?? String(error) });
      continue;
    }

    // Merge into fresh disk state under lock so concurrent `ack` updates are preserved.
    const newlyObserved = withLockSync(lateRemarksLockFile(root), () => {
      const fresh = readLateRemarksJournal(root);
      const key = findRepoKey(fresh.repos, repo) ?? repo;
      const state = fresh.repos[key] ?? normalizeRepoState(repoState);
      fresh.repos[key] = state;

      const added = [];
      const observedAt = new Date(nowMs).toISOString();
      for (const remark of fetched.remarks) {
        const currentPending = Object.hasOwn(state.pending, remark.id) ? state.pending[remark.id] : null;
        const currentAcked = Object.hasOwn(state.acked, remark.id) ? state.acked[remark.id] : null;
        const remarkMs = Date.parse(remark.updatedAt);
        const isEditOfAcked = Boolean(currentAcked && (
          (currentAcked.bodyDigest && currentAcked.bodyDigest !== remark.bodyDigest) ||
          (Number.isFinite(remarkMs) && remarkMs > (Date.parse(currentAcked.updatedAt) || 0))
        ));
        const isEditOfPending = Boolean(currentPending && (
          (currentPending.bodyDigest && currentPending.bodyDigest !== remark.bodyDigest) ||
          (Number.isFinite(remarkMs) && remarkMs > (Date.parse(currentPending.updatedAt) || 0))
        ));

        if (currentAcked && !isEditOfAcked) continue;
        if (currentPending && !isEditOfPending) continue;
        if (!isEditOfAcked && !isEditOfPending && state.cursor && compareRemarkPoint(remark, state.cursor) <= 0) continue;

        const record = {
          repo: key,
          pr: remark.pr,
          id: remark.id,
          kind: remark.kind,
          author: remark.author,
          updatedAt: remark.updatedAt,
          createdAt: remark.createdAt,
          bodyDigest: remark.bodyDigest,
          urgent: Boolean(remark.urgent),
          url: remark.url ?? null,
          ...(remark.path ? { path: remark.path } : {}),
          ...(Number.isSafeInteger(remark.line) ? { line: remark.line } : {}),
          observedAt,
        };
        state.pending[remark.id] = record;
        added.push(record);
      }

      // Never move state.cursor here — only `ack` advances the cursor.
      state.lastScanAt = observedAt;
      Object.assign(state.inspectedPrs, fetched.newlyInspected);
      pruneRepoCaches(state);
      atomicJson(lateRemarksFile(root), fresh);
      return added;
    }, { reclaimDead: true, waitMs: 30_000 });

    scanned.push(repo);
    remarks.push(...newlyObserved);
  }

  return { scanned, skipped, initialized, remarks, errors };
}

export function ackLateRemark({
  root,
  remarkId,
  issue,
  repo = null,
  pr = null,
  updatedAt = null,
  nowMs = Date.now(),
} = {}) {
  need(path.isAbsolute(root ?? ''), 'absolute --root required');
  const id = normalizeRemarkId(remarkId);
  need(id, 'valid --remark <id> required');
  need(ISSUE_KEY_PATTERN.test(issue ?? ''), 'valid Linear issue key --issue <KEY> required');
  if (repo !== null && repo !== undefined) {
    need(REPO_PATTERN.test(repo), `invalid --repo: ${repo}`);
  }
  const explicitUpdatedAt = updatedAt !== null && updatedAt !== undefined ? normalizeIso(updatedAt) : null;
  if (updatedAt !== null && updatedAt !== undefined) {
    need(explicitUpdatedAt, `invalid --updated-at ISO timestamp: ${updatedAt}`);
  }
  let explicitPr = null;
  if (pr !== null && pr !== undefined) {
    const parsedPr = Number(pr);
    need(Number.isSafeInteger(parsedPr) && parsedPr > 0, `invalid --pr: ${pr}`);
    explicitPr = parsedPr;
  }

  const file = lateRemarksFile(root);
  return withLockSync(lateRemarksLockFile(root), () => {
    const journalExists = fs.existsSync(file);
    need(journalExists || (repo && explicitUpdatedAt), `late-remarks.json not found at ${file}`);
    const journal = journalExists ? readLateRemarksJournal(root) : { schemaVersion: 1, repos: {} };

    let targetRepoKey = null;
    if (repo) {
      targetRepoKey = findRepoKey(journal.repos, repo) ?? repo;
      if (!journal.repos[targetRepoKey]) {
        need(explicitUpdatedAt, `repo ${repo} not found in late-remarks.json`);
        journal.repos[targetRepoKey] = normalizeRepoState(null);
      }
    } else {
      const pendingMatches = Object.entries(journal.repos)
        .filter(([, state]) => Object.hasOwn(state.pending, id))
        .map(([key]) => key);
      if (pendingMatches.length === 1) {
        targetRepoKey = pendingMatches[0];
      } else if (pendingMatches.length > 1) {
        throw new Error(`remark ${id} exists in multiple repos (${pendingMatches.join(', ')}); pass --repo`);
      } else {
        const ackedMatches = Object.entries(journal.repos)
          .filter(([, state]) => Object.hasOwn(state.acked, id))
          .map(([key]) => key);
        if (ackedMatches.length === 1) {
          targetRepoKey = ackedMatches[0];
        } else if (ackedMatches.length > 1) {
          throw new Error(`remark ${id} exists in multiple repos (${ackedMatches.join(', ')}); pass --repo`);
        } else {
          throw new Error(`remark ${id} not found in pending late remarks`);
        }
      }
    }

    const state = journal.repos[targetRepoKey];
    const pendingEntry = Object.hasOwn(state.pending, id) ? state.pending[id] : null;
    const existingAck = Object.hasOwn(state.acked, id) ? state.acked[id] : null;

    let alreadyAcked = false;
    let ackRecord;
    if (pendingEntry) {
      ackRecord = {
        id,
        pr: pendingEntry.pr ?? explicitPr ?? null,
        issue,
        updatedAt: pendingEntry.updatedAt,
        bodyDigest: pendingEntry.bodyDigest ?? null,
        ackedAt: new Date(nowMs).toISOString(),
      };
      delete state.pending[id];
      state.acked[id] = ackRecord;
    } else if (existingAck) {
      need(existingAck.issue === issue, `remark ${id} already acknowledged for ${existingAck.issue}, not ${issue}`);
      alreadyAcked = true;
      ackRecord = existingAck;
    } else {
      need(explicitUpdatedAt, `remark ${id} not found in pending late remarks for ${targetRepoKey}`);
      ackRecord = {
        id,
        pr: explicitPr,
        issue,
        updatedAt: explicitUpdatedAt,
        bodyDigest: null,
        ackedAt: new Date(nowMs).toISOString(),
      };
      state.acked[id] = ackRecord;
    }

    advanceContiguousCursor(state);
    pruneRepoCaches(state);
    atomicJson(file, journal);

    // Read back from disk and verify cursor + ack durability.
    const verified = readLateRemarksJournal(root);
    const verifiedState = verified.repos[targetRepoKey];
    need(verifiedState && canonical(verifiedState.cursor) === canonical(state.cursor),
      'late-remarks.json cursor read-back mismatch');
    need(verifiedState.acked[id]?.issue === issue && !Object.hasOwn(verifiedState.pending, id),
      'late-remarks.json ack read-back mismatch');

    return {
      ok: true,
      repo: targetRepoKey,
      remark: id,
      pr: ackRecord.pr ?? null,
      issue,
      cursor: verifiedState.cursor,
      pendingCount: Object.keys(verifiedState.pending).length,
      alreadyAcked,
      file,
    };
  }, { reclaimDead: true, waitMs: 30_000 });
}

const CLI_USAGE = [
  'Usage:',
  '  node scripts/late-pr-remarks.mjs ack --remark <id> --issue <KEY> --root <dir> [--repo <owner/repo>] [--pr <n>] [--updated-at <ISO>]',
  '  node scripts/late-pr-remarks.mjs scan --root <dir> [--repo <owner/repo>]... [--config <file>] [--force]',
  '  node scripts/late-pr-remarks.mjs status --root <dir>',
  '',
  'Advances <root>/late-remarks.json cursor only on `ack` and reads it back to confirm.',
  'If --root is omitted, falls back to MONO_ORCHESTRATOR_ROOT.',
].join('\n');

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') return { help: true };
  const opts = { command, repos: [], force: false };
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === '--help' || token === '-h') return { help: true };
    if (token === '--force') { opts.force = true; continue; }
    const next = () => {
      if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) throw new Error(`missing value for ${token}`);
      return rest[++i];
    };
    if (token === '--root') opts.root = path.resolve(expandHomePath(next()));
    else if (token === '--remark') opts.remark = next();
    else if (token === '--issue') opts.issue = next();
    else if (token === '--repo') opts.repos.push(next());
    else if (token === '--pr') opts.pr = next();
    else if (token === '--updated-at') opts.updatedAt = next();
    else if (token === '--config') opts.config = path.resolve(expandHomePath(next()));
    else throw new Error(`unknown argument: ${token}`);
  }
  if (!opts.root && process.env.MONO_ORCHESTRATOR_ROOT) {
    opts.root = path.resolve(expandHomePath(process.env.MONO_ORCHESTRATOR_ROOT));
  }
  return opts;
}

async function main() {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(CLI_USAGE);
      return;
    }
    if (opts.command === 'ack') {
      need(opts.repos.length <= 1, 'ack accepts at most one --repo');
      const result = ackLateRemark({
        root: opts.root,
        remarkId: opts.remark,
        issue: opts.issue,
        repo: opts.repos[0] ?? null,
        pr: opts.pr ?? null,
        updatedAt: opts.updatedAt ?? null,
      });
      console.log(JSON.stringify(result));
    } else if (opts.command === 'scan') {
      const result = await scanLateRemarks({
        root: opts.root,
        repos: opts.repos,
        config: opts.config ?? null,
        force: opts.force,
      });
      console.log(JSON.stringify(result));
    } else if (opts.command === 'status') {
      const journal = readLateRemarksJournal(opts.root);
      console.log(JSON.stringify({ file: lateRemarksFile(opts.root), ...journal }));
    } else {
      throw new Error(`unknown subcommand: ${opts.command}\n\n${CLI_USAGE}`);
    }
  } catch (error) {
    console.error(`late-pr-remarks: ${error.message}`);
    process.exitCode = 1;
  }
}

if (isMain(import.meta.url)) void main();

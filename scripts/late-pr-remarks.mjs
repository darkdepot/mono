#!/usr/bin/env node
// The same PR objects feed Ship and Deploy. Deploy additionally authenticates
// orchestrator replies against the attempt journal.
// MONO-854: Also owns the bounded 14-day merged-PR late-remarks journal, scanner, and `ack` CLI.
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
import { dispatchEvidenceRoots, hostRunsInProgress } from './review-rounds.mjs';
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
  try { dispatchEvidenceRoots(root); } catch {}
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

// MONO-854: Bounded 14-day merged-PR bot remarks journal (`<root>/late-remarks.json`).
export const DEFAULT_LATE_REMARK_INTERVAL_SEC = 600;
export const LATE_REMARK_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
export const DEFAULT_LATE_REMARK_GH_TIMEOUT_MS = 15_000;
export const MAX_LATE_REMARK_EMITS_PER_TICK = 20;

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const ISSUE_RE = /^[A-Z][A-Z0-9]*-[1-9]\d*$/;
const REMARK_ID_RE = /^[^\s\r\n]{1,256}$/;
const VERSION_RE = /^[^\s\r\n]{1,128}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PR_SETTLE_MS = 5_000;
const execFileAsync = promisify(execFile);

export const remarkVersion = (updatedAt, bodyDigest = '') => digest(`${updatedAt}\n${bodyDigest ?? ''}`).slice(0, 16);

const MERGED_PRS_QUERY =
  'query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){pullRequests(states:MERGED,first:100,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number mergedAt updatedAt} pageInfo{hasNextPage endCursor}}}}';
const PR_REVIEWS_QUERY =
  'query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviews(first:100,after:$after){nodes{id body state submittedAt updatedAt url author{__typename login}} pageInfo{hasNextPage endCursor}}}}}';

export const lateRemarksFile = root => path.join(root, 'late-remarks.json');
export const lateRemarksLockFile = root => path.join(root, 'late-remarks.lock');

const expandHomePath = value =>
  typeof value === 'string' && (value === '~' || value.startsWith('~/')) && process.env.HOME
    ? path.join(process.env.HOME, value.slice(1))
    : value;
const isoOrNull = value => {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
const cleanRemarkId = value => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return REMARK_ID_RE.test(text) && !FORBIDDEN_KEYS.has(text) ? text : null;
};
const own = (map, key) => (map && Object.hasOwn(map, key) ? map[key] : null);
const findRepoKey = (repos, repo) =>
  Object.keys(repos).find(key => key.toLowerCase() === String(repo ?? '').toLowerCase()) ?? null;

function emptyRepoState() {
  return { lastScanAt: null, prs: {}, pending: {}, acked: {} };
}

function normalizeRepoState(raw) {
  if (!plainObject(raw)) return emptyRepoState();
  const state = { lastScanAt: isoOrNull(raw.lastScanAt), prs: {}, pending: {}, acked: {} };
  if (plainObject(raw.prs)) {
    for (const [num, entry] of Object.entries(raw.prs)) {
      const mergedAt = isoOrNull(entry?.mergedAt);
      if (!/^[1-9]\d*$/.test(num) || !mergedAt) continue;
      const seen = {};
      if (plainObject(entry.seen)) {
        for (const [k, s] of Object.entries(entry.seen)) {
          const id = cleanRemarkId(k), updatedAt = isoOrNull(s?.updatedAt);
          if (id && updatedAt) seen[id] = { updatedAt, ...(typeof s.bodyDigest === 'string' ? { bodyDigest: s.bodyDigest } : {}) };
        }
      }
      state.prs[num] = { mergedAt, updatedAt: isoOrNull(entry.updatedAt), seen };
    }
  }
  if (plainObject(raw.pending)) {
    for (const [k, item] of Object.entries(raw.pending)) {
      const id = cleanRemarkId(item?.id ?? k), updatedAt = isoOrNull(item?.updatedAt);
      if (!id || !updatedAt) continue;
      const version = typeof item.version === 'string' && VERSION_RE.test(item.version)
        ? item.version : remarkVersion(updatedAt, item.bodyDigest ?? '');
      state.pending[id] = { ...item, id, updatedAt, version, emittedAt: isoOrNull(item.emittedAt) };
    }
  }
  if (plainObject(raw.acked)) {
    for (const [k, item] of Object.entries(raw.acked)) {
      const id = cleanRemarkId(item?.id ?? k);
      const updatedAt = isoOrNull(item?.updatedAt);
      const hasVersions = plainObject(item?.versions) && Object.keys(item.versions).length > 0;
      if (!id || (!updatedAt && !hasVersions)) continue;
      const version = typeof item.version === 'string' && VERSION_RE.test(item.version)
        ? item.version : (updatedAt ? remarkVersion(updatedAt, item.bodyDigest ?? '') : null);
      state.acked[id] = { ...item, id, updatedAt, version };
    }
  }
  return state;
}

export function readLateRemarksJournal(root) {
  need(path.isAbsolute(root ?? ''), 'absolute --root required');
  const file = lateRemarksFile(root);
  if (!fs.existsSync(file)) return { schemaVersion: 2, firstStartedAt: null, repos: {} };
  need(fs.lstatSync(file).isFile(), 'late-remarks.json must be a regular file');
  const parsed = readJson(file);
  need(plainObject(parsed), 'late-remarks.json must be a JSON object');
  const rawRepos = plainObject(parsed.repos)
    ? parsed.repos
    : Object.fromEntries(Object.entries(parsed).filter(([k]) => REPO_RE.test(k)));
  const repos = {};
  for (const [repo, state] of Object.entries(rawRepos)) {
    if (REPO_RE.test(repo)) repos[repo] = normalizeRepoState(state);
  }
  return { schemaVersion: 2, firstStartedAt: isoOrNull(parsed.firstStartedAt), repos };
}

export function ensureLateRemarksStarted(root, { nowMs = Date.now(), journal = null } = {}) {
  need(path.isAbsolute(root ?? ''), 'absolute --root required');
  const snapshot = journal ?? readLateRemarksJournal(root);
  if (snapshot.firstStartedAt) return { locked: true, journal: snapshot };
  const res = tryLockLateRemarks(root, () => {
    const fresh = readLateRemarksJournal(root);
    if (!fresh.firstStartedAt) {
      fresh.firstStartedAt = new Date(nowMs).toISOString();
      atomicJson(lateRemarksFile(root), fresh);
    }
    return fresh;
  });
  return { locked: res.locked, journal: res.locked ? res.value : snapshot };
}

export function resolveConfigGithubRepo(configPath) {
  if (typeof configPath !== 'string' || !configPath.trim()) return null;
  const resolved = path.resolve(expandHomePath(configPath));
  if (path.basename(resolved) !== 'mono-workflow.config.json' || path.basename(path.dirname(resolved)) !== '.agents') return null;
  const repoDir = path.dirname(path.dirname(resolved));
  try {
    if (!fs.existsSync(repoDir) || !fs.statSync(repoDir).isDirectory()) return null;
    const url = execFileSync('git', ['-C', repoDir, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000,
    }).trim();
    const slug = githubRepo(url);
    return slug && REPO_RE.test(slug) ? slug : null;
  } catch { return null; }
}

export function reposFromJournal(journal, extraRepos = []) {
  const seen = new Map();
  const add = value => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (REPO_RE.test(trimmed) && !seen.has(trimmed.toLowerCase())) seen.set(trimmed.toLowerCase(), trimmed);
  };
  for (const repo of Object.keys(journal?.repos ?? {})) add(repo);
  for (const repo of extraRepos) add(repo);
  return [...seen.values()];
}

export function isLateRemarkRepoDue(repoState, nowMs, intervalSec = DEFAULT_LATE_REMARK_INTERVAL_SEC, getPower = powerEvents) {
  const lastScanMs = Date.parse(repoState?.lastScanAt ?? '');
  if (!Number.isFinite(lastScanMs)) return true;
  const intervalMs = Math.max(1, intervalSec) * 1000;
  if (nowMs - lastScanMs < intervalMs) return false;
  const events = typeof getPower === 'function' ? getPower() : getPower;
  return awakeWindow(lastScanMs, nowMs, events).ms >= intervalMs;
}

export function pendingRemarksToEmit(journal) {
  const out = [];
  for (const [repo, state] of Object.entries(journal?.repos ?? {})) {
    for (const item of Object.values(state?.pending ?? {})) {
      if (!item.emittedAt) out.push({ ...item, repo });
    }
  }
  return out.sort((a, b) => (Date.parse(a.updatedAt) - Date.parse(b.updatedAt)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// Single-try non-blocking lock (reclaims confirmed dead holders, never calls Atomics.wait).
function tryLockLateRemarks(root, action) {
  try {
    return { locked: true, value: withLockSync(lateRemarksLockFile(root), action, { reclaimDead: true, waitMs: 0 }) };
  } catch (error) {
    if (error?.code === 'ELOCKED') return { locked: false, value: null };
    throw error;
  }
}

export function markLateRemarksEmitted(root, emitted, { nowMs = Date.now() } = {}) {
  if (!Array.isArray(emitted) || emitted.length === 0) return { locked: true, updated: 0 };
  const nowIso = new Date(nowMs).toISOString();
  const res = tryLockLateRemarks(root, () => {
    if (!fs.existsSync(lateRemarksFile(root))) return 0;
    const journal = readLateRemarksJournal(root);
    let updated = 0;
    for (const item of emitted) {
      const key = findRepoKey(journal.repos, item.repo);
      const pending = key ? own(journal.repos[key].pending, item.id) : null;
      if (!pending || pending.version !== item.version) continue;
      if (!pending.emittedAt) {
        pending.emittedAt = nowIso;
        updated += 1;
      }
    }
    if (updated > 0) atomicJson(lateRemarksFile(root), journal);
    return updated;
  });
  return { locked: res.locked, updated: res.value ?? 0 };
}

function defaultGhTimeoutMs() {
  const env = Number(process.env.MONO_LATE_REMARK_GH_TIMEOUT_MS);
  return Number.isFinite(env) && env > 0 ? env : DEFAULT_LATE_REMARK_GH_TIMEOUT_MS;
}

export function createGhJsonAsync(timeoutMs = defaultGhTimeoutMs()) {
  return async (...ghArgs) => {
    const { stdout } = await execFileAsync('gh', ghArgs, {
      encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs,
    });
    const text = String(stdout ?? '').trim();
    return text ? JSON.parse(text) : null;
  };
}

function checkGraphql(data, label) {
  if (!plainObject(data)) throw new Error(`${label}: unexpected GraphQL response`);
  if (Array.isArray(data.errors) && data.errors.length > 0) {
    throw new Error(`${label}: ${data.errors.map(e => e?.message || 'GraphQL error').join('; ')}`);
  }
  return data;
}

async function fetchPrReviews(repo, number, runGhJson) {
  const [owner, name] = repo.split('/');
  const reviews = [], cursors = new Set();
  let after = null;
  do {
    const raw = await runGhJson('api', 'graphql', '-f', `query=${PR_REVIEWS_QUERY}`,
      '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${number}`,
      ...(after ? ['-f', `after=${after}`] : []));
    const page = checkGraphql(raw, `${repo}#${number} reviews`).data?.repository?.pullRequest?.reviews;
    need(Array.isArray(page?.nodes) && typeof page?.pageInfo?.hasNextPage === 'boolean', `${repo}#${number}: reviews unavailable`);
    for (const r of page.nodes) if (r) reviews.push(r);
    if (page.pageInfo.hasNextPage) {
      const next = page.pageInfo.endCursor;
      need(typeof next === 'string' && next && !cursors.has(next), `${repo}#${number}: invalid reviews cursor`);
      cursors.add(next);
      after = next;
    } else after = null;
  } while (after);
  return reviews;
}

async function fetchRestComments(endpoint, runGhJson) {
  const raw = await runGhJson('api', '--paginate', '--slurp', endpoint);
  need(Array.isArray(raw), `${endpoint}: expected array response`);
  return raw.flat().filter(Boolean);
}

function isRemarkChanged(prior, updatedMs, bodyDigest) {
  if (!prior || (!prior.bodyDigest && !prior.updatedAt)) return true;
  if (prior.bodyDigest && prior.bodyDigest !== bodyDigest) return true;
  return Number.isFinite(updatedMs) && updatedMs > (Date.parse(prior.updatedAt) || 0);
}

function extractPrRemarks(repo, pr, { issueComments, reviewComments, reviews }, repoState, firstStartedMs) {
  const prKey = String(pr.number);
  const priorSeen = own(repoState.prs, prKey)?.seen ?? {};
  const candidates = [
    ...issueComments.map(item => ({ kind: 'issue_comment', item })),
    ...reviewComments.map(item => ({ kind: 'review_comment', item })),
    ...reviews.map(item => ({ kind: 'review', item })),
  ];
  const remarks = [], seen = { ...priorSeen }, seenInPr = new Set();
  for (const { kind, item } of candidates) {
    if (!item || typeof item !== 'object') continue;
    if (kind === 'review' && item.state === 'PENDING') continue;
    if (item.pullRequestReview?.state === 'PENDING') continue;
    const body = typeof item.body === 'string' ? item.body : '';
    if (!body.trim() || !isBot(item) || body.includes(SHIP_MARKER) || markedReply(item)) continue;
    const id = cleanRemarkId(commentId(item));
    if (!id || seenInPr.has(id)) continue;
    seenInPr.add(id);

    const bodyDigest = digest(body);
    const ackedPrior = own(repoState.acked, id);
    const prior = own(repoState.pending, id) ?? (ackedPrior?.updatedAt || ackedPrior?.bodyDigest ? ackedPrior : null) ?? own(priorSeen, id);
    const hasExplicitUpdatedAt = Number.isFinite(Date.parse(item.updated_at ?? item.updatedAt ?? item.lastEditedAt ?? ''));
    const bodyEdited = Boolean(prior?.bodyDigest && prior.bodyDigest !== bodyDigest);
    let effectiveMs = updated(item);
    if (!Number.isFinite(effectiveMs)) effectiveMs = created(item);
    if (bodyEdited && !hasExplicitUpdatedAt && Number.isFinite(pr.updatedMs)) {
      effectiveMs = Math.max(Number.isFinite(effectiveMs) ? effectiveMs : 0, pr.updatedMs, Date.parse(prior.updatedAt) || 0);
    }
    if (!Number.isFinite(effectiveMs) || (effectiveMs < pr.mergedMs && !bodyEdited)) continue;

    const updatedAt = new Date(effectiveMs).toISOString();
    seen[id] = { updatedAt, bodyDigest };
    // Remarks older than firstStartedAt are stored as seen (so future edits catch) without flooding.
    if (Number.isFinite(firstStartedMs) && effectiveMs < firstStartedMs && !bodyEdited) continue;
    if (!isRemarkChanged(prior, effectiveMs, bodyDigest)) continue;
    remarks.push({
      repo,
      pr: pr.number,
      mergedAt: pr.mergedAt,
      id,
      version: remarkVersion(updatedAt, bodyDigest),
      kind,
      author: login(item) ?? 'bot',
      updatedAt,
      bodyDigest,
      urgent: urgentRemark(body),
      url: item.html_url ?? item.url ?? null,
    });
  }
  return { remarks, seen };
}

function pruneWindow(state, windowStartMs) {
  for (const [num, pr] of Object.entries(state.prs)) {
    if (Date.parse(pr.mergedAt) < windowStartMs) delete state.prs[num];
  }
  for (const [id, item] of Object.entries(state.pending)) {
    const refMs = Date.parse(item.mergedAt ?? item.updatedAt);
    if (Number.isFinite(refMs) && refMs < windowStartMs) delete state.pending[id];
  }
  for (const [id, ack] of Object.entries(state.acked)) {
    const refMs = Date.parse(ack.mergedAt ?? ack.updatedAt ?? ack.ackedAt);
    if (Number.isFinite(refMs) && refMs < windowStartMs) delete state.acked[id];
  }
}

export async function scanLateRemarks({
  root,
  repos = [],
  journal = null,
  nowMs = Date.now(),
  intervalSec = DEFAULT_LATE_REMARK_INTERVAL_SEC,
  windowMs = LATE_REMARK_WINDOW_MS,
  force = false,
  power = powerEvents,
  ghTimeoutMs = defaultGhTimeoutMs(),
  ghJson: runGhJson = null,
} = {}) {
  need(path.isAbsolute(root ?? ''), 'absolute --root required');
  // Record firstStartedAt (and probe lock non-blocking) before any gh call.
  const started = ensureLateRemarksStarted(root, { nowMs, journal });
  if (!started.locked) {
    return { busy: true, scanned: [], skipped: [], errors: [], journal: null };
  }
  if (!tryLockLateRemarks(root, () => true).locked) {
    return { busy: true, scanned: [], skipped: [], errors: [], journal: null };
  }

  const snapshot = started.journal;
  const candidateRepos = reposFromJournal(snapshot, repos);
  if (candidateRepos.length === 0) {
    return { busy: false, scanned: [], skipped: [], errors: [], journal: snapshot };
  }

  const ghCall = runGhJson ?? createGhJsonAsync(ghTimeoutMs);
  let cachedPower;
  const getPower = () => (cachedPower === undefined ? (cachedPower = typeof power === 'function' ? power() : power) : cachedPower);
  const windowStartMs = nowMs - windowMs;
  const firstStartedMs = Date.parse(snapshot.firstStartedAt ?? '');
  const nowIso = new Date(nowMs).toISOString();
  const scanned = [], skipped = [], errors = [];
  let latestJournal = snapshot;

  for (const repoInput of candidateRepos) {
    const repo = findRepoKey(snapshot.repos, repoInput) ?? repoInput;
    const repoState = snapshot.repos[repo] ?? emptyRepoState();
    if (!force && !isLateRemarkRepoDue(repoState, nowMs, intervalSec, getPower)) {
      skipped.push(repo);
      continue;
    }

    const [owner, name] = repo.split('/');
    const windowPrs = [];
    let listFailed = false;
    try {
      const cursors = new Set();
      let after = null;
      while (true) {
        const raw = await ghCall('api', 'graphql', '-f', `query=${MERGED_PRS_QUERY}`,
          '-F', `owner=${owner}`, '-F', `name=${name}`, ...(after ? ['-f', `after=${after}`] : []));
        const page = checkGraphql(raw, `${repo} merged PRs`).data?.repository?.pullRequests;
        need(Array.isArray(page?.nodes) && typeof page?.pageInfo?.hasNextPage === 'boolean', `${repo}: merged PRs unavailable`);
        let pastWindow = false;
        for (const node of page.nodes) {
          if (!node || !Number.isSafeInteger(node.number) || node.number <= 0) continue;
          const updatedMs = Date.parse(node.updatedAt ?? ''), mergedMs = Date.parse(node.mergedAt ?? '');
          if (!Number.isFinite(updatedMs) || !Number.isFinite(mergedMs)) continue;
          if (updatedMs < windowStartMs) { pastWindow = true; break; }
          if (mergedMs < windowStartMs) continue;
          windowPrs.push({
            number: node.number, mergedMs, updatedMs,
            mergedAt: new Date(mergedMs).toISOString(),
            updatedAt: new Date(updatedMs).toISOString(),
          });
        }
        if (pastWindow || !page.pageInfo.hasNextPage) break;
        const next = page.pageInfo.endCursor;
        need(typeof next === 'string' && next && !cursors.has(next), `${repo}: invalid merged PRs cursor`);
        cursors.add(next);
        after = next;
      }
    } catch (error) {
      listFailed = true;
      errors.push({ repo, error: error?.message ?? String(error) });
    }

    const succeededPrs = [];
    let repoFailedPrs = 0;
    if (!listFailed) {
      for (const pr of windowPrs) {
        const prKey = String(pr.number);
        if (own(repoState.prs, prKey)?.updatedAt === pr.updatedAt) continue;
        try {
          const [issueComments, reviewComments, reviews] = await Promise.all([
            fetchRestComments(`repos/${repo}/issues/${pr.number}/comments`, ghCall),
            fetchRestComments(`repos/${repo}/pulls/${pr.number}/comments`, ghCall),
            fetchPrReviews(repo, pr.number, ghCall),
          ]);
          succeededPrs.push({ pr, ...extractPrRemarks(repo, pr, { issueComments, reviewComments, reviews }, repoState, firstStartedMs) });
        } catch (error) {
          repoFailedPrs += 1;
          errors.push({ repo, pr: pr.number, error: error?.message ?? String(error) });
        }
      }
    }

    const commit = tryLockLateRemarks(root, () => {
      const fresh = readLateRemarksJournal(root);
      if (!fresh.firstStartedAt) fresh.firstStartedAt = snapshot.firstStartedAt ?? nowIso;
      const key = findRepoKey(fresh.repos, repo) ?? repo;
      const state = fresh.repos[key] ?? emptyRepoState();
      fresh.repos[key] = state;

      for (const { pr, remarks, seen } of succeededPrs) {
        const prKey = String(pr.number);
        const existingSeen = own(state.prs, prKey)?.seen ?? {};
        state.prs[prKey] = {
          mergedAt: pr.mergedAt,
          updatedAt: nowMs - pr.updatedMs >= PR_SETTLE_MS ? pr.updatedAt : null,
          seen: { ...existingSeen, ...seen },
        };
        for (const remark of remarks) {
          const acked = own(state.acked, remark.id);
          const pending = own(state.pending, remark.id);
          const ms = Date.parse(remark.updatedAt);
          if (acked && (own(acked.versions, remark.version) || !isRemarkChanged(acked, ms, remark.bodyDigest))) continue;
          if (pending && !isRemarkChanged(pending, ms, remark.bodyDigest)) continue;
          state.pending[remark.id] = {
            pr: remark.pr,
            mergedAt: remark.mergedAt,
            id: remark.id,
            version: remark.version,
            kind: remark.kind,
            author: remark.author,
            updatedAt: remark.updatedAt,
            bodyDigest: remark.bodyDigest,
            urgent: remark.urgent,
            url: remark.url,
            emittedAt: null,
          };
        }
      }

      pruneWindow(state, windowStartMs);
      // Always advance lastScanAt (success or failure) so retries follow the 10-awake-minute cadence.
      state.lastScanAt = nowIso;
      atomicJson(lateRemarksFile(root), fresh);
      return fresh;
    });

    if (!commit.locked) {
      return { busy: true, scanned, skipped, errors, journal: latestJournal };
    }
    latestJournal = commit.value;
    if (!listFailed && repoFailedPrs === 0) scanned.push(repo);
  }

  return { busy: false, scanned, skipped, errors, journal: latestJournal };
}

export function ackLateRemark({ root, remarkId, issue, version = null, repo = null, nowMs = Date.now() } = {}) {
  need(path.isAbsolute(root ?? ''), 'absolute --root required');
  const id = cleanRemarkId(remarkId);
  need(id, 'valid --remark <id> required');
  need(ISSUE_RE.test(issue ?? ''), 'valid Linear issue key --issue <KEY> required');
  if (version !== null && version !== undefined) {
    need(typeof version === 'string' && VERSION_RE.test(version.trim()), `invalid --version: ${version}`);
    version = version.trim();
  }
  if (repo !== null && repo !== undefined) need(REPO_RE.test(repo), `invalid --repo: ${repo}`);

  const file = lateRemarksFile(root);
  const nowIso = new Date(nowMs).toISOString();
  return withLockSync(lateRemarksLockFile(root), () => {
    need(fs.existsSync(file), `late-remarks.json not found at ${file}`);
    const journal = readLateRemarksJournal(root);

    let key = null;
    if (repo) {
      key = findRepoKey(journal.repos, repo);
      need(key, `repo ${repo} not found in late-remarks.json`);
    } else {
      const pendingRepos = Object.entries(journal.repos).filter(([, s]) => Object.hasOwn(s.pending, id)).map(([k]) => k);
      const matches = pendingRepos.length ? pendingRepos : Object.entries(journal.repos).filter(([, s]) => Object.hasOwn(s.acked, id)).map(([k]) => k);
      need(matches.length > 0, `remark ${id} not found in pending late remarks`);
      need(matches.length === 1, `remark ${id} exists in multiple repos (${matches.join(', ')}); pass --repo`);
      key = matches[0];
    }

    const state = journal.repos[key];
    const pending = own(state.pending, id);
    const existing = own(state.acked, id);
    const versions = { ...(plainObject(existing?.versions) ? existing.versions : {}) };
    if (existing?.version && !own(versions, existing.version)) {
      versions[existing.version] = { issue: existing.issue, ackedAt: existing.ackedAt ?? nowIso };
    }

    const targetVersion = version ?? pending?.version ?? existing?.version ?? null;
    need(targetVersion, `remark ${id} not found in pending late remarks for ${key}`);

    let alreadyAcked = false, pendingKept = false, pr = pending?.pr ?? existing?.pr ?? null;
    const priorVersionAck = own(versions, targetVersion);

    if (pending && pending.version === targetVersion) {
      if (priorVersionAck) {
        need(priorVersionAck.issue === issue, `remark ${id} (version ${targetVersion}) already acknowledged for ${priorVersionAck.issue}, not ${issue}`);
      }
      versions[targetVersion] = { issue, ackedAt: nowIso };
      delete state.pending[id];
      state.acked[id] = {
        id, pr: pending.pr ?? null, mergedAt: pending.mergedAt ?? null, issue,
        version: targetVersion, updatedAt: pending.updatedAt, bodyDigest: pending.bodyDigest ?? null,
        ackedAt: nowIso, versions,
      };
      if (pending.pr && own(state.prs, String(pending.pr))) {
        state.prs[String(pending.pr)].seen[id] = { updatedAt: pending.updatedAt, ...(pending.bodyDigest ? { bodyDigest: pending.bodyDigest } : {}) };
      }
    } else if (pending && version && pending.version !== version) {
      // Pending holds a newer edit B while orchestrator acks older version A: keep B pending intact!
      pendingKept = true;
      if (priorVersionAck) {
        need(priorVersionAck.issue === issue, `remark ${id} (version ${version}) already acknowledged for ${priorVersionAck.issue}, not ${issue}`);
        alreadyAcked = true;
      } else {
        versions[version] = { issue, ackedAt: nowIso };
        state.acked[id] = {
          ...(existing ?? { id, pr: pending.pr ?? null, mergedAt: pending.mergedAt ?? null, issue: null, version: null, updatedAt: null, bodyDigest: null, ackedAt: nowIso }),
          versions,
        };
      }
    } else if (priorVersionAck) {
      need(priorVersionAck.issue === issue, `remark ${id} (version ${targetVersion}) already acknowledged for ${priorVersionAck.issue}, not ${issue}`);
      alreadyAcked = true;
    } else {
      throw new Error(`remark ${id} (version ${targetVersion}) not found in pending late remarks for ${key}`);
    }

    atomicJson(file, journal);
    const verified = readLateRemarksJournal(root).repos[key];
    const verifiedAck = verified && own(verified.acked, id);
    need(verifiedAck && (own(verifiedAck.versions, targetVersion)?.issue === issue || (verifiedAck.version === targetVersion && verifiedAck.issue === issue)),
      'late-remarks.json ack read-back mismatch');
    if (pendingKept) {
      need(own(verified.pending, id)?.version === pending.version, 'late-remarks.json pending version preservation read-back mismatch');
    } else {
      need(!Object.hasOwn(verified.pending, id), 'late-remarks.json ack read-back mismatch');
    }

    return {
      ok: true, repo: key, remark: id, version: targetVersion, pr, issue,
      pendingKept, ...(pendingKept ? { pendingVersion: pending.version } : {}),
      pendingCount: Object.keys(verified.pending).length, alreadyAcked, file,
    };
  }, { reclaimDead: true, waitMs: 5_000 });
}

const CLI_USAGE = [
  'Usage:',
  '  node scripts/late-pr-remarks.mjs ack --remark <id> --issue <KEY> [--version <ver>] [--root <dir>] [--repo <owner/repo>]',
  '  node scripts/late-pr-remarks.mjs status [--root <dir>]',
  '',
  'Acknowledges a specific pending post-merge remark version in <root>/late-remarks.json and reads it back.',
  'If pending holds a newer edit, it is kept pending. Falls back to MONO_ORCHESTRATOR_ROOT if --root is omitted.',
].join('\n');

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') return { help: true };
  const opts = { command };
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === '--help' || token === '-h') return { help: true };
    const next = () => {
      if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) throw new Error(`missing value for ${token}`);
      return rest[++i];
    };
    if (token === '--root') opts.root = path.resolve(expandHomePath(next()));
    else if (token === '--remark') opts.remark = next();
    else if (token === '--version') opts.version = next();
    else if (token === '--issue') opts.issue = next();
    else if (token === '--repo') opts.repo = next();
    else throw new Error(`unknown argument: ${token}`);
  }
  if (!opts.root && process.env.MONO_ORCHESTRATOR_ROOT) opts.root = path.resolve(expandHomePath(process.env.MONO_ORCHESTRATOR_ROOT));
  return opts;
}

function main() {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) { console.log(CLI_USAGE); return; }
    if (opts.command === 'ack') {
      console.log(JSON.stringify(ackLateRemark({
        root: opts.root, remarkId: opts.remark, version: opts.version ?? null, issue: opts.issue, repo: opts.repo ?? null,
      })));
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

if (isMain(import.meta.url)) main();

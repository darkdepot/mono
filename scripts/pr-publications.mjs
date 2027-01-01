import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicJson, canonical, digest, flags, isMain, readJson, validateEvidenceGrants, withLock } from './runtime.mjs';

export const SHIP_MARKER = '<!-- mono:ship -->';
export const urgentRemark = body => /\bP[01]\b|badges\/p[01]\.svg/i.test(body);
export const commentId = comment => comment?.node_id ?? comment?.id;
export const isShipReply = (comment, viewer) => !!viewer && (comment?.user ?? comment?.author)?.login === viewer && comment.body?.includes(SHIP_MARKER);
export const clipRemark = (value, limit) => {
  const body = String(value ?? '').trim();
  return body.length > limit ? `${body.slice(0, limit - 90)}…\n[full text sha256 ${digest(body)}]` : body;
};
export const namesRemark = (text, id) => (String(text ?? '').match(/[A-Za-z0-9_.:/-]+/g) ?? [])
  .some(token => token === id || token.replace(/\.+$/, '') === id);
const requireThat = (condition, message) => { if (!condition) throw new Error(message); };

export function githubRepo(url) {
  const match = /^(?:https:\/\/(?:[^\s\\/?#@]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(String(url ?? '').trim());
  return match && `${match[1]}/${match[2]}`;
}

export function pushesTo(url, repo) {
  return githubRepo(url)?.toLowerCase() === String(repo).toLowerCase();
}

export function readPrIssueComments(repo, number, json = ghJson) {
  return json('api', '--paginate', '--slurp', `repos/${repo}/issues/${number}/comments`).flat();
}

export const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120_000 }).trim();
export const ghJson = (...args) => JSON.parse(gh(...args) || 'null');
export function readPrPublications(repo, number, { includeReviews = false } = {}) {
  let reviewBodies;
  if (includeReviews) {
    reviewBodies = [];
    const [owner, name] = repo.split('/');
    let cursor = null;
    do {
      const query = 'query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviews(first:100,after:$after){nodes{id body submittedAt updatedAt author{login} commit{oid}} pageInfo{hasNextPage endCursor}}}}}';
      const data = ghJson('api', 'graphql', '-f', `query=${query}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${number}`, ...(cursor ? ['-f', `after=${cursor}`] : []));
      const page = data.data?.repository?.pullRequest?.reviews;
      requireThat(Array.isArray(page?.nodes) && typeof page.pageInfo?.hasNextPage === 'boolean', 'PR review update times unavailable');
      for (const review of page.nodes) {
        requireThat(review && Number.isFinite(Date.parse(review.updatedAt)), 'PR review updatedAt missing');
        reviewBodies.push({ ...review, commit_id: review.commit?.oid, submitted_at: review.submittedAt });
      }
      cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      requireThat(!page.pageInfo.hasNextPage || cursor, 'PR reviews pagination cursor missing');
    } while (cursor);
  }
  return { issueComments: readPrIssueComments(repo, number),
    reviewComments: ghJson('api', '--paginate', '--slurp', `repos/${repo}/pulls/${number}/comments`).flat(),
    pr: ghJson('api', `repos/${repo}/pulls/${number}`), ...(includeReviews ? { reviewBodies } : {}) };
}

// This command runs at the orchestrator, with the same attempt write boundary
// as review retries. The protected intent makes a lost POST response recoverable.
export async function publishLateReply(binding, input, { json = ghJson, post = gh, load } = {}) {
  const { dispatchEvidenceRoots, hostRunsInProgress } = await import('./review-rounds.mjs');
  const { REPLY_LABELS, remarkBody, commentId, lateRemarks, replyBody, replyJournalFile, replyJournal, verifiesLateFix } = await import('./late-pr-remarks.mjs');
  requireThat(path.isAbsolute(binding.root) && /^[A-Z][A-Z0-9]*-[1-9]\d*$/.test(binding.issue) &&
    /^[\w.-]+\/[\w.-]+$/.test(binding.repo) && [binding.attempt, binding.pr].every(n => Number.isSafeInteger(n) && n > 0), 'root, issue, attempt, repo and PR required');
  requireThat(/^[A-Za-z0-9_.:/-]{1,200}$/.test(input.id ?? '') && Object.hasOwn(REPLY_LABELS, input.kind) &&
    (input.kind === 'fixed' ? /^[a-f0-9]{40}$/.test(input.head ?? '') : input.head === undefined) && input.reason?.trim(),
  'reply requires a remark id, class, reason and head for fixed');
  const file = replyJournalFile(binding);
  const scope = { issue: binding.issue, attempt: binding.attempt, repo: binding.repo.toLowerCase(), pr: binding.pr };
  try { dispatchEvidenceRoots(binding.root); } catch {}
  return withLock(path.join(binding.root, 'launch.lock'), async () => {
    requireThat(!hostRunsInProgress(binding.root).length, 'host verification is running; repeat pr-publications.mjs reply after it finishes');
    const { data, publications, receipt, grants, hasWrite } = await load();
    validateEvidenceGrants(file, grants, 'late PR reply journal');
    const journal = replyJournal(binding, grants);
    const state = fs.existsSync(file) ? readJson(file) : { ...scope, replies: [] };
    requireThat(Object.entries(scope).every(([key, value]) => state[key] === value), 'reply journal belongs to another PR');
    const viewer = json('api', 'user');
    requireThat(Number.isSafeInteger(viewer?.id) && viewer.login === data.snapshot.viewer, 'reply author unavailable');
    const reason = input.reason.trim().replaceAll('<', '&lt;').replaceAll('@', '&#64;');
    const different = 'a different reply has a pending publication; repeat its pr-publications.mjs reply command to reconcile';
    let pending = state.pending;
    const sameIntent = !pending || (pending.reply.id === input.id && pending.reply.kind === input.kind && pending.reply.head === input.head &&
      pending.reason === reason && pending.authorId === viewer.id);
    // An unknown outcome is reconciled using the saved remark text, even if
    // the original remark changed or disappeared. Only a new POST needs it live.
    const canSend = !pending || pending.sendState === 'not-started' || pending.sendState === 'rejected';
    if (!canSend) requireThat(sameIntent, different);
    if (canSend) {
      const fixed = remark => verifiesLateFix(receipt, remark, data.snapshot.head);
      const { remarks, danger } = lateRemarks(data, { publications, journal, hasWrite, fixed });
      // Check the raw read-back too: a remark can fall outside the late window without being edited or deleted.
      const currentComments = [...data.issueComments, ...(data.reviewBodies ?? data.snapshot.reviews ?? []),
        ...(data.reviewComments ?? []), ...(data.snapshot.threads ?? []).flatMap(thread => thread.comments ?? [])];
      const stale = pending && !currentComments.some(comment => commentId(comment) === pending.reply.id &&
        digest(comment.body ?? '') === pending.reply.textDigest);
      requireThat(sameIntent || stale, different);
      const remark = remarks.find(item => item.id === input.id && (item.comment || input.kind !== 'dangerous'));
      requireThat(remark, 'late PR remark not found');
      requireThat(input.kind !== 'safe' || !danger.has(remark.id), 'dangerous remark requires reply --class fixed on a newly reviewed green Ship head');
      requireThat(input.kind !== 'fixed' || (input.head === data.snapshot.head && input.head !== remark.head &&
        publications.some(item => item.head === input.head && item.at >= remark.at) && fixed(remark)),
      'fix requires green Ship on a new head and a review round that verified this remark from «Изменение задачи»');
      const reply = { id: remark.id, textDigest: remark.textDigest, kind: input.kind, ...(input.head ? { head: input.head } : {}) };
      if (pending && (!sameIntent || canonical(pending.reply) !== canonical(reply))) {
        requireThat(stale, different);
        pending = undefined;
      }
      const existing = journal.findLast(row => canonical(row.reply) === canonical(reply) && row.at >= remark.at &&
        data.issueComments.some(comment => commentId(comment) === row.commentId && digest(comment.body) === row.publicationDigest));
      if (existing) {
        if (!pending && state.pending) {
          delete state.pending;
          atomicJson(file, state);
        }
        return existing;
      }
      if (!pending) {
        const target = remark.comment;
        pending = { reply, onHead: remark.head, reason, token: randomUUID(), authorId: viewer.id, sendState: 'not-started',
          ...(input.kind === 'dangerous' ? { remark: { source: remark.source, at: remark.at, body: remarkBody(target.body, remark.source, true),
            file: target.path, line: target.line ?? target.original_line } } : {}) };
        atomicJson(file, { ...state, pending });
      }
    }
    const base = replyBody({ ...pending.reply, reason: pending.reason });
    const body = base + '\n<!-- mono:ship-reply publication=' + pending.token + ' -->';
    if (canSend) {
      atomicJson(file, { ...state, pending: { ...pending, sendState: 'started' } });
      const endpoint = 'repos/' + binding.repo + '/issues/' + binding.pr + '/comments';
      try { post('api', '--include', '--method', 'POST', endpoint, '-f', 'body=' + body); }
      catch (error) {
        if (error?.pid === 0 && error.syscall === 'spawnSync gh') {
          atomicJson(file, { ...state, pending: { ...pending, sendState: 'not-started' } });
          throw new Error('gh could not start; POST did not run; repeat the same pr-publications.mjs reply command to send it');
        }
        // An HTTP client error is a rejection. A timeout or server error can
        // still have left a comment behind.
        const status = /^HTTP\/[\d.]+ (4\d\d)\b/.exec(error.stdout ?? '')?.[1];
        if (status && status !== '408' && status !== '499') {
          atomicJson(file, { ...state, pending: { ...pending, sendState: 'rejected' } });
          throw new Error('GitHub rejected reply publication (HTTP ' + status + '); repeat the same pr-publications.mjs reply command to send it');
        }
      }
    }
    const unknown = 'reply publication outcome unknown; pending retained; repeat the same pr-publications.mjs reply command to read it back';
    let comments;
    try { comments = readPrIssueComments(binding.repo, binding.pr, json); }
    catch (error) { throw new Error(unknown + ' (PR comments could not be read)', { cause: error }); }
    const posted = comments.filter(comment => comment.user?.id === pending.authorId && comment.body === body);
    requireThat(posted.length === 1 && commentId(posted[0]) && Number.isFinite(Date.parse(posted[0].created_at)),
      unknown + ' (expected one matching publication, found ' + posted.length + ')');
    const record = { reply: pending.reply, onHead: pending.onHead, authorId: pending.authorId, commentId: commentId(posted[0]),
      at: Date.parse(posted[0].created_at), publicationDigest: digest(body), ...(pending.remark ? { remark: pending.remark } : {}) };
    delete state.pending;
    atomicJson(file, { ...state, replies: [...state.replies, record] });
    return record;
  }, { reclaim: true });
}

async function main() {
  const usage = 'pr-publications.mjs reply --root ROOT --issue KEY --attempt N --repo OWNER/REPO --pr N --remark ID --class safe|dangerous|fixed [--head SHA] --reason TEXT\n' +
    'A valid reply replaces a proven-unsent pending reply if its original remark changed or was deleted.';
  try {
    const [command, ...rest] = process.argv.slice(2), args = flags(rest);
    if (args.help || command === '--help' || !command) console.log(usage);
    else {
      requireThat(command === 'reply', usage);
      const { confirmedShip, effectivePins, retireState } = await import('./orchestrator/command-state.mjs');
      const { readShipSnapshot, lateFixReceipt } = await import('./gate.mjs');
      const { applyGreptileObservations } = await import('./greptile-ship.mjs');
      const { shipBinding: resolveShipBinding } = await import('./ship-certificate.mjs');
      const { greenShipHistory, writeAccess } = await import('./late-pr-remarks.mjs');
      const binding = { root: args.root, issue: args.issue, attempt: Number(args.attempt), repo: args.repo, pr: Number(args.pr) };
      const input = { id: args.remark, kind: args.class, head: args.head, reason: args.reason };
      const load = () => {
        const entry = readJson(path.join(binding.root, 'workers.json'))[binding.issue];
        requireThat(entry?.attempt === binding.attempt, 'reply requires the registered attempt');
        const retired = retireState(binding.root, binding.issue, binding.attempt);
        requireThat(!retired.retired && !retired.unfinished, 'reply requires an active attempt');
        const pins = effectivePins(entry);
        const grants = pins.workerWritableRoots ?? [entry.worktree, path.join(binding.root, 'reports')];
        const shipBinding = { ...binding, worktree: entry.worktree, grants };
        let fixedHead;
        if (input.kind === 'fixed') {
          const { report } = confirmedShip(binding.root, entry);
          const ship = resolveShipBinding(report, binding.repo);
          requireThat(ship.pr === binding.pr, 'this attempt shipped another PR');
          fixedHead = report.head;
        } else {
          requireThat(greenShipHistory({ ...shipBinding, currentAttemptOnly: true }).length,
            'reply requires a confirmed green Ship publication for this PR and attempt');
        }
        const snapshot = readShipSnapshot(binding.repo, binding.pr, Infinity, null);
        applyGreptileObservations(pins, entry.pins, binding.repo, binding.pr, snapshot);
        const data = { snapshot, ...readPrPublications(binding.repo, binding.pr, { includeReviews: true }) };
        requireThat(data.pr.state === 'open' && data.pr.head?.sha === snapshot.head, 'PR moved; repeat pr-publications.mjs reply after checking the new head');
        return { data, grants, publications: greenShipHistory(shipBinding), hasWrite: writeAccess(binding.repo),
          receipt: fixedHead === snapshot.head ? lateFixReceipt(pins, entry.pins, snapshot.head) : null };
      };
      console.log(JSON.stringify(await publishLateReply(binding, input, { load })));
    }
  } catch (error) { console.error(`pr-publications: ${error.message}`); process.exitCode = 1; }
}

if (isMain(import.meta.url)) void main();

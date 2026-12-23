#!/usr/bin/env node
// Ship's pull request: a draft opened at the first collection, secrets checked before every push,
// remarks from the bot, CI and the owner gathered for the review rounds, and the way out of draft.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { atomicJson, canonical, digest, readJson, flags, isMain, attemptModelConfig, shipBotMode, shipBotChecks, stateRoot, resolvedLocation } from './runtime.mjs';
import { protectedInput, protectedLocation, workerGrants } from './decision-storage.mjs';
import { submitRemarks, checkedRemarks, decisions, withRemarkLock, readRegularJson } from './remark-check.mjs';
import { ShipPending, verifyPreflight, ignoresGreptileCheck, isBotCheck, lateFixReceipt, latestChecksForHead, readShipSnapshot, requiredShipChecks, shipGateResult, shipPolicyAtBase } from './gate.mjs';
import { shipReportFromPr } from './ship-certificate.mjs';
import { effectivePins, pinnedShipPolicy, commandFlags } from './orchestrator/command-state.mjs';
import { CONFIG_FILE } from './settings.mjs';
import { runRemarkCheck, remarkDigest, prRemarkFindings } from './code-review.mjs';

import { gh, ghJson, pushesTo, readPrPublications, SHIP_MARKER, urgentRemark } from './pr-publications.mjs';
import { remarkBody, clipRemark, commentId, greenShipHistory, lateRemarks, replyJournal, verifiesLateFix, verifiesGreptileFix, writeAccess } from './late-pr-remarks.mjs';
import { GREPTILE_CHECK, greptileModeAtBase, checkName, greptileAppCheck, greptileActivity, greptileDecisionInput,
  greptileAuthor, urgentBotReplies, threadEvidence, publishGreptileDecision, publishGreptileCall } from './greptile-ship.mjs';
import { enqueueIssueInReview } from './linear-sync.mjs';
import { extractIssueKey } from './speed-report.mjs';

export { pushesTo, readPrPublications, SHIP_MARKER };
const requireThat = (condition, message) => { if (!condition) throw new Error(message); };

// Plain signs only: a private key header, cloud keys, GitHub and model tokens.
export const SECRET_PATTERNS = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/],
  ['Anthropic key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
];
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).trim();
// Commits that would leave the machine: everything on HEAD that no remote-tracking branch of this remote has.
// Whole blobs of every added or changed file are read, so binary-looking files and diff attributes hide nothing.
const MAX_BLOB = 20 * 1024 * 1024;
export function scanBlob(file, content) {
  const found = [], lines = content.split('\n');
  lines.forEach((line, index) => { for (const [name, pattern] of SECRET_PATTERNS) if (pattern.test(line)) found.push({ file, line: index + 1, kind: name }); });
  return found;
}
export function unpushedSecrets(worktree, remote) {
  const commits = git(worktree, 'rev-list', 'HEAD', '--not', `--remotes=${remote}`).split('\n').filter(Boolean);
  return commits.flatMap(commit => {
    // Raw NUL-separated output: a path may start or end with whitespace.
    const files = execFileSync('git', ['-c', 'core.quotePath=false', 'diff-tree', '--root', '-m', '--no-commit-id', '-r', '-z', '--name-only', '--diff-filter=AMCRT', commit],
      { cwd: worktree, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
    return [...new Set(files)].flatMap(file => {
      const size = Number(git(worktree, 'cat-file', '-s', `${commit}:${file}`));
      if (size > MAX_BLOB) return [{ file, line: 0, kind: 'file too large to scan', commit }];
      const content = execFileSync('git', ['cat-file', 'blob', `${commit}:${file}`], { cwd: worktree, maxBuffer: MAX_BLOB + 1024 }).toString('latin1');
      return scanBlob(file, content).map(item => ({ ...item, commit }));
    });
  });
}
// Where GitHub push protection is on, GitHub is the check; elsewhere (or unreadable) Ship scans first.
// GitHub protection counts only when the remote really pushes to that repository.
export function checkSecrets({ worktree, repo, remote, protection = null }) {
  let pushUrl = null; try { pushUrl = git(worktree, 'remote', 'get-url', '--push', remote); } catch {}
  if (!pushesTo(pushUrl, repo)) protection = 'not this repository';
  let status = protection;
  if (status === null) { try { status = gh('api', `repos/${repo}`, '--jq', '.security_and_analysis.secret_scanning_push_protection.status'); } catch { status = 'unknown'; } }
  if (status === 'enabled') return { scanned: false, protection: 'enabled', found: [] };
  const found = unpushedSecrets(worktree, remote);
  requireThat(!found.length, `secret before push: ${found.map(item => `${item.kind} in ${item.file}:${item.line} (${item.commit.slice(0, 12)})`).join('; ')}; a person decides`);
  return { scanned: true, protection: status, found };
}
function push({ worktree, repo, remote, branch, protection }) {
  const secrets = checkSecrets({ worktree, repo, remote, protection });
  try { execFileSync('git', ['push', remote, `HEAD:refs/heads/${branch}`], { cwd: worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (error) { throw new Error(`push refused: ${String(error.stderr ?? error.message).trim().slice(0, 2000)}`); }
  return secrets;
}
// The author's part of the description sits between its own markers and names the head it describes;
// anything outside them (a bot's block) is kept when the description is rewritten.
const BODY_START = /<!-- mono:ship body head=([a-f0-9]{40}|none)(?: published=([^\s>]+))? -->\n?/, BODY_END = '<!-- /mono:ship body -->';
const BODY_MARKERS = /<!-- mono:ship body head=[^>]*-->\n?|<!-- \/mono:ship body -->\n?/g;
// Exactly one pair of markers; nested, repeated or unclosed ones mean there is no author part to trust.
export function authorPart(body) {
  const text = String(body ?? ''), start = BODY_START.exec(text);
  if (!start || (text.match(BODY_MARKERS) ?? []).length !== 2) return null;
  const end = text.indexOf(BODY_END, start.index + start[0].length);
  if (end < 0) return null;
  return { head: start[1] === 'none' ? null : start[1], publishedAt: start[2] ?? null, text: text.slice(start.index + start[0].length, end).trim(),
    outside: (text.slice(0, start.index) + text.slice(end + BODY_END.length)).replace(SHIP_MARKER, '').trim() };
}
// A bot's block in the description is the one it marks itself (Greptile: <!-- greptile_comment --> … <!-- /greptile_comment -->).
export const botBlocks = body => [...String(body ?? '').matchAll(/<!-- ([a-z][a-z0-9_]*)_comment -->[\s\S]*?<!-- \/\1_comment -->/g)].map(match => match[0]);
export function composeBody({ author, head, current = '', publishedAt = new Date().toISOString() }) {
  // Everything else of the old description is replaced: old author text never stays visible beside the new.
  const rest = botBlocks(current).join('\n\n');
  return `${SHIP_MARKER}\n<!-- mono:ship body head=${head ?? 'none'} published=${publishedAt} -->\n${author.trim()}\n${BODY_END}${rest ? `\n\n${rest}` : ''}\n`;
}
// MONO-562 (U7): the lines Ship writes itself are in the product's Linear language (languages.linear):
// Russian when it is Russian or not set, English for English and for any language the pack has no words for.
const WORDS = {
  ru: { checks: 'Проверки', of: 'из', passed: 'прошли', issue: 'Задача', deferred: 'перенесено',
    states: { skipped: 'пропущено', neutral: 'нейтрально', failed: 'упало', running: 'идёт' } },
  en: { checks: 'Checks', of: 'of', passed: 'passed', issue: 'Issue', deferred: 'deferred',
    states: { skipped: 'skipped', neutral: 'neutral', failed: 'failed', running: 'running' } },
};
export function prLanguage(worktree) {
  let linear;
  try { linear = readJson(path.join(worktree, CONFIG_FILE)).languages?.linear; } catch {}
  const name = String(linear ?? '').trim();
  return !name || /^(?:Russian|русский|ru(?:[-_][A-Za-z]+)?)$/i.test(name) ? 'ru' : 'en';
}
// The product's root: the --worktree flag, else the Git top level of the current directory.
export function productRoot(worktree, cwd = process.cwd()) {
  if (worktree) return path.resolve(worktree);
  try { return git(cwd, 'rev-parse', '--show-toplevel'); } catch { return cwd; }
}
// U7: the PR title carries the issue key once and fits 70 characters with it; a longer one is reported, never refused.
export const TITLE_LIMIT = 70;
export function prTitle(title, issue) {
  const text = String(title).trim(), key = String(issue);
  // The key counts only as a whole word of letters, digits and hyphens; no pattern is built from it.
  const named = (text.match(/[A-Za-z0-9-]+/g) ?? []).includes(key);
  const full = named ? text : `${text} (${key})`;
  const length = [...full].length;
  return { title: full, length, warning: length > TITLE_LIMIT ? `PR title is ${length} characters with the key; keep it to ${TITLE_LIMIT}, one change` : null };
}
export function draftBody({ issue, issueUrl, title, head = null, language = 'ru' }) {
  return composeBody({ author: `${title}\n\n${WORDS[language].issue}: [${issue}](${issueUrl})`, head });
}
// U5: the «Проверки» line comes from the head's check evidence. Only finished, successful checks
// are «прошли»; skipped, neutral, failed, running and carried-over ones are named as such.
const CHECK_STATE = check => {
  if (check.__typename === 'StatusContext') return { SUCCESS: 'passed', PENDING: 'running', EXPECTED: 'running' }[check.state] ?? 'failed';
  if (check.status !== 'COMPLETED') return 'running';
  return { SUCCESS: 'passed', SKIPPED: 'skipped', NEUTRAL: 'neutral' }[check.conclusion] ?? 'failed';
};
export function checksLine({ checks = [], head, deferred = [], language = 'ru' }) {
  const words = WORDS[language];
  const onHead = latestChecksForHead(checks, head), groups = { passed: [], skipped: [], neutral: [], failed: [], running: [] };
  for (const check of onHead) groups[CHECK_STATE(check)].push(check.__typename === 'StatusContext' ? check.context : check.name);
  const parts = Object.entries(words.states).filter(([key]) => groups[key].length).map(([key, word]) => `${word}: ${groups[key].join(', ')}`);
  // Items are separated by commas, so separators inside an item become slashes and the line reads back the same.
  if (deferred.length) parts.push(`${words.deferred}: ${deferred.map(item => item.replace(/\s*[,;·]\s*/g, ' / ').trim()).join(', ')}`);
  return `${words.checks}: ${groups.passed.length} ${words.of} ${onHead.length + deferred.length} ${words.passed}${parts.length ? `; ${parts.join('; ')}` : ''}`;
}
// Ship writes the checks line itself from the head's checks; an author's line in either language is dropped.
const CHECKS_LINE = /^[ \t]*(?:[-*+>][ \t]*)*(?:Проверки|Checks):.*$/gm;
// The author part of `body`: the author's text, then the checks line and the issue key, in the product's Linear language.
export function bodyAuthor({ text, checks = [], head, deferred = [], issue, language = 'ru' }) {
  const line = checksLine({ checks, head, deferred, language });
  return { line, author: `${String(text).replace(CHECKS_LINE, '').trim()}\n\n${line} · ${WORDS[language].issue}: ${issue}` };
}
// U1: push and open the draft once; a second entry finds the open PR of the branch.
export function openDraft({ worktree, repo, remote, branch, base, title, issue, issueUrl, protection = null }) {
  const head = git(worktree, 'rev-parse', 'HEAD');
  requireThat(/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/.test(issue ?? '') && /^https:\/\//.test(issueUrl ?? '') && title?.trim(), 'issue key, issue URL and title required');
  const named = prTitle(title, issue);
  const secrets = push({ worktree, repo, remote, branch, protection });
  const open = ghJson('pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', 'number,url,isDraft');
  requireThat(Array.isArray(open) && open.length <= 1, 'more than one open PR for the branch');
  const warning = named.warning ? { titleWarning: named.warning } : {};
  if (open.length) return { ...open[0], created: false, secrets, ...warning };
  const url = gh('pr', 'create', '--repo', repo, '--base', base, '--head', branch, '--draft', '--title', named.title,
    '--body', draftBody({ issue, issueUrl, title, head, language: prLanguage(worktree) }));
  return { url, number: Number(url.split('/').pop()), isDraft: true, created: true, secrets, ...warning };
}

const BOT = login => /\[bot\]$|greptile|devin/i.test(login ?? '');
const FAILED_RUNS = ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE'];
const marked = body => String(body ?? '').includes(SHIP_MARKER);
// A clipped remark names the digest of its full text, so an edit past the limit still changes the remark.
const clip = clipRemark;
const firstLine = body => clip(String(body ?? '').replace(/<[^>]+>/g, ' ').split('\n').map(line => line.trim()).find(Boolean) ?? 'remark', 300);
const remarkId = value => String(value).replace(/[^A-Za-z0-9_.:/-]/g, '-').slice(0, 200);
// U3/U8: every open remark on the current head, with a stable id and a digest of its text.
// snapshot: readShipSnapshot; reviewComments: REST pulls/N/comments; issueComments: REST issues/N/comments.
export function collectRemarks({ snapshot, reviewComments = [], issueComments = [], reviewBodies, pr = null, policy = {}, late = null }) {
  const head = snapshot.head, remarks = [];
  const byNode = new Map(reviewComments.map(comment => [comment.node_id, comment]));
  const lateState = late ? lateRemarks({ snapshot, issueComments, reviewComments, reviewBodies, pr }, { ...late, forShip: true }) : { remarks: [], replies: [] };
  const skipped = new Set([...lateState.remarks.map(remark => remark.id), ...lateState.replies.map(reply => reply.commentId)]);
  for (const remark of lateState.remarks.filter(remark => !remark.closed)) {
    const at = byNode.get(remark.id), body = remark.comment?.body ?? remark.body;
    remarks.push({ id: remarkId(remark.id), source: remark.source, file: at?.path ?? remark.file ?? '(pr)', line: at?.line ?? at?.original_line ?? remark.line ?? 1,
      title: firstLine(body), body: remarkBody(body, remark.source, remark.classified), urgent: remark.classified || urgentRemark(body), head: remark.head ?? head });
  }
  // Ship's own publications (the draft description included) are recognised by the marker; the owner's
  // instructions are the viewer's unmarked comments newer than Ship's first marked publication on this PR.
  const published = [...issueComments, ...reviewComments, ...(pr ? [pr] : [])].filter(comment => marked(comment.body)).map(comment => comment.created_at).sort();
  const since = published[0] ?? null;
  const owner = comment => !skipped.has(commentId(comment)) && since && comment.user?.login === snapshot.viewer && !marked(comment.body) && comment.created_at > since;
  for (const thread of snapshot.threads ?? []) {
    const rootCommentId = thread.rootCommentId ?? thread.comments?.[0]?.id;
    const comments = thread.comments?.filter(comment => !skipped.has(commentId(comment)));
    const first = comments?.[0];
    // A resolved thread stays a remark: resolving it on GitHub is not evidence that it was settled.
    if (!first) continue;
    const urgent = urgentBotReplies({ ...thread, rootCommentId, comments }, byNode, comment => BOT(comment.author?.login));
    const rest = byNode.get(first.id);
    // Every unmarked owner comment in any thread is an instruction of its own, never part of a bot remark.
    for (const comment of comments) if (owner({ user: { login: comment.author?.login }, body: comment.body, created_at: comment.publishedAt })) {
      const at = byNode.get(comment.id) ?? rest;
      remarks.push({ id: remarkId(comment.id), source: 'owner', file: at?.path ?? '(pr)', line: at?.line ?? at?.original_line ?? 1, title: firstLine(comment.body),
        body: clip(comment.body, 4000), urgent: false, head });
    }
    for (const reply of urgent) {
      const { body } = reply.comment;
      remarks.push({ id: remarkId(reply.id), source: 'bot', file: reply.rest?.path ?? rest?.path ?? '(pr)',
        line: reply.rest?.line ?? reply.rest?.original_line ?? rest?.line ?? rest?.original_line ?? 1,
        title: firstLine(body), body, urgent: true, head: reply.head ?? head });
    }
    if (urgent.length || !comments.some(comment => BOT(comment.author?.login))) continue;
    const source = 'bot';
    const original = [rest?.original_commit_id, rest?.commit_id].find(sha => /^[a-f0-9]{40}$/.test(sha ?? ''));
    const evidence = threadEvidence(comments);
    const body = evidence.map(comment => comment.body).join('\n\n');
    remarks.push({ id: remarkId(thread.id), source, file: rest?.path ?? '(pr)', line: rest?.line ?? rest?.original_line ?? 1, title: firstLine(first.body),
      body: clip(body, 4000), urgent: urgentRemark(first.body), head: original ?? head,
      // Ship's own replies in the thread do not change the remark it answers.
      digest: digest(evidence.map(comment => [comment.id, comment.body])) });
  }
  for (const comment of (snapshot.botComments ?? []).filter(comment => !skipped.has(commentId(comment)))) remarks.push({ id: remarkId(comment.id), source: 'bot', file: '(pr)', line: 1, title: firstLine(comment.body),
    body: remarkBody(comment.body, 'bot'), urgent: urgentRemark(comment.body), head: /^[a-f0-9]{40}$/.test(comment.head ?? '') ? comment.head : head,
    headless: !/^[a-f0-9]{40}$/.test(comment.head ?? ''), digest: digest({ body: comment.body, updatedAt: comment.updatedAt ?? null }) });
  for (const comment of issueComments.filter(owner)) remarks.push({ id: remarkId(comment.node_id), source: 'owner', file: '(pr)', line: 1, title: firstLine(comment.body),
    body: clip(comment.body, 4000), urgent: false, head, digest: digest({ body: comment.body, updatedAt: comment.updated_at ?? null }) });
  const requiredSet = new Set(requiredShipChecks(snapshot, policy));
  for (const check of latestChecksForHead(snapshot.checks ?? [], head)) {
    if (!isBlockingCheck(check, snapshot, policy, requiredSet)) continue;
    const name = checkName(check);
    if (checkIsFailed(check)) remarks.push({ id: remarkId(`ci:${name}`), source: 'ci', file: '(pr)', line: 1, title: `CI check failed: ${name}`,
      body: clip(`${name}: ${check.conclusion ?? check.state}${check.targetUrl ? ` ${check.targetUrl}` : ''}`, 4000), urgent: false, head,
      digest: digest({ name, conclusion: check.conclusion ?? check.state, head }) });
  }
  return remarks.map(remark => ({ ...remark, digest: remarkDigest(remark) }));
}
// The form a remark takes in the collection request (gate.mjs preflight prRemarks).
export const requestRemark = ({ digest: _, headless, ...remark }) => remark;

// U4: the draft leaves only with no failed CI on the head and every remark settled: carried in the
// prRemarks of the clean collection on this head (fixed and verified in the round), or confirmed by the
// read-only pass on this head for exactly this text. An owner instruction is never settled by the pass.
// A SHA-less bot comment needs a checked disposition. A worker-provided
// older SHA cannot establish when the comment first appeared.
const reviewedFix = (item, sent) => !item.headless && sent.some(prior => canonical(prior) === canonical({
  ...requestRemark(item), head: item.source === 'bot' ? item.head : prior.head,
  // A thread's current line moves with subsequent commits.
  line: item.source === 'bot' ? prior.line : item.line,
}));
export function readyBlockers({ head, remarks, sent = [], check = null }) {
  const blockers = [];
  const confirmed = check?.head === head ? new Set(check.remarks.filter(item => check.verdicts.some(verdict =>
    verdict.id === item.id && verdict.verdict === 'confirmed' && verdict.harm !== true &&
    !(item.decision === 'deferred' && ['P0', 'P1'].includes(verdict.weight))))
    .map(item => `${item.id}\0${item.digest}`)) : new Set();
  for (const remark of remarks) {
    if (remark.source === 'ci') { blockers.push(`failed CI on head: ${remark.title}`); continue; }
    if (reviewedFix(remark, sent)) continue;
    if (remark.source === 'owner') { blockers.push(`owner instruction not done; ask the owner one question: ${remark.title}`); continue; }
    if (confirmed.has(`${remark.id}\0${remark.digest}`)) continue;
    blockers.push(`remark not settled on this head: ${remark.title} (${remark.id})`);
  }
  return blockers;
}
// U4: one mention of the bot per head when it has not reported on that head yet.
const mentionsGreptile = mention => /@greptileai(?![\w-])/i.test(mention);
const greptileMentionDisabled = (mode, mention) => mode === 'none' && mentionsGreptile(mention);
export function mentionNeeded({ snapshot, issueComments = [], shipBotMode, mention = '@greptileai' }) {
  if (greptileMentionDisabled(shipBotMode, mention)) return false;
  const head = snapshot.head;
  const botOnHead = (snapshot.checks ?? []).some(check => check.head === head && BOT(check.name ?? check.context)) ||
    (snapshot.reviews ?? []).some(review => BOT(review.user?.login) && review.commit_id === head);
  const mentioned = issueComments.some(comment => marked(comment.body) && comment.body.includes(head));
  return !botOnHead && !mentioned;
}
export const u6File = (stateFile, head) => `${stateFile}.u6-${head}.json`;
function policyForRemarks(request, head) {
  requireThat(request.collect === false && request.head === head, 'preflight request must be collect:false for this head');
  const policy = pinnedShipPolicy(request) ?? shipPolicyAtBase(request.worktree, head, request.baseRef, request.modelRoutes?.base);
  return { ...policy, shipBotMode: policy.effectiveGreptileMode ?? policy.shipBotMode };
}
function standalonePolicy(repo, snapshot) {
  const sha = value => /^[a-f0-9]{40}$/.test(value ?? '');
  requireThat(sha(snapshot.baseRefOid) && sha(snapshot.head), 'PR base and head are required');
  // The PR merge base may be ahead of the local clone.
  const { merge_base_commit } = ghJson('api', '--method', 'GET',
    `repos/${repo}/compare/${snapshot.baseRefOid}...${snapshot.head}?per_page=1`);
  const base = merge_base_commit?.sha;
  requireThat(sha(base), 'PR merge base unavailable');
  const readConfig = name => {
    let file;
    try { file = ghJson('api', '--method', 'GET', `repos/${repo}/contents/${name}?ref=${base}`); }
    catch (error) {
      if (/\(HTTP 404\)/.test(error.stderr ?? '')) return {};
      throw error;
    }
    requireThat(file?.type === 'file' && file.encoding === 'base64' && typeof file.content === 'string', 'base settings unavailable');
    const config = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
    requireThat(config && typeof config === 'object' && !Array.isArray(config), 'base settings must be a JSON object');
    return config;
  };
  const config = readConfig(CONFIG_FILE);
  return { botChecks: shipBotChecks(config),
    shipBotMode: greptileModeAtBase(shipBotMode(config), () => readConfig('.greptile/config.json')) };
}

function manualOnly({ worktree, request, repo, number, pr }) {
  requireThat(!request?.pins && !process.env.MONO_WORKER_JOURNAL_IDENTITY,
    'orchestrated attempt: only the collector can decide and only the Ship gate can call Greptile');
  requireThat(worktree, 'manual Greptile commands require --worktree');
  const root = fs.realpathSync(git(worktree, 'rev-parse', '--show-toplevel'));
  const registryDir = path.join(stateRoot(), 'orchestrator');
  const registries = (fs.existsSync(registryDir) ? fs.readdirSync(registryDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
    .map(entry => path.join(registryDir, entry.name, 'workers.json')) : []);
  if (request?.root) registries.push(path.join(request.root, 'workers.json'));
  const entries = [...new Set(registries)].filter(file => fs.existsSync(file)).flatMap(file => Object.values(readJson(file)));
  const managed = entries.some(entry => entry.stage === 'mono-deliver' && (
    (entry.worktree && resolvedLocation(entry.worktree) === root) ||
    (entry.repo?.toLowerCase() === repo.toLowerCase() && Number(entry.pr) === number) ||
    (pr?.head?.ref && entry.branch === pr.head.ref && entry.worktree &&
      pushesTo(git(entry.worktree, 'remote', 'get-url', 'origin'), repo))));
  requireThat(!managed, 'orchestrated attempt: only the collector can decide and only the Ship gate can call Greptile');
}

const checkIsPassing = check => check.__typename === 'StatusContext'
  ? check.state === 'SUCCESS'
  : check.status === 'COMPLETED' && ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(check.conclusion);
const checkIsPending = check => check.__typename === 'StatusContext'
  ? ['PENDING', 'EXPECTED'].includes(check.state)
  : check.status !== 'COMPLETED';
const checkIsFailed = check => check.__typename === 'StatusContext'
  ? ['FAILURE', 'ERROR'].includes(check.state)
  : check.status === 'COMPLETED' && FAILED_RUNS.includes(check.conclusion);

const isBlockingCheck = (check, snapshot, policy = {}, requiredSet = new Set()) => {
  const name = checkName(check);
  if (greptileAppCheck(check) || ignoresGreptileCheck(name, snapshot, policy)) return false;
  if (requiredSet.size) return requiredSet.has(name);
  if (isBotCheck(check, snapshot, policy)) return false;
  if ((policy.nonBlockingChecks ?? []).some(item => item?.name === name)) return false;
  return true;
};

// Single-read draft-exit check evaluation using the latest check event per name on HEAD.
// Only required checks (or non-bot CI checks when no required checks exist) may block.
// Required checks that have not started yet on Draft (e.g. ready_for_review triggers) are
// deferred so Ready can trigger them; evaluateShip() still enforces them before merge.
export function requiredReadyState({ snapshot, head, policy = {}, ciCheck }) {
  const required = [...new Set([ciCheck, ...requiredShipChecks(snapshot, policy)].filter(Boolean))];
  const requiredSet = new Set(required);
  const onHead = latestChecksForHead(snapshot.checks ?? [], head);
  const failed = new Set(), pending = new Set(), deferred = new Set();
  for (const check of onHead) {
    if (!isBlockingCheck(check, snapshot, policy, requiredSet)) continue;
    const name = checkName(check);
    if (checkIsFailed(check)) failed.add(name);
    else if (checkIsPending(check)) pending.add(name);
    else if (!checkIsPassing(check)) failed.add(name);
  }
  for (const name of required) {
    const matches = onHead.filter(check => checkName(check) === name && !greptileAppCheck(check));
    if (!matches.length) { deferred.add(name); continue; }
    if (matches.some(checkIsFailed)) { failed.add(name); continue; }
    if (matches.some(checkIsPending)) { pending.add(name); continue; }
    if (!matches.every(checkIsPassing)) failed.add(name);
  }
  return {
    ok: failed.size === 0 && pending.size === 0,
    failed: [...failed],
    pending: [...pending],
    deferred: [...deferred],
    required,
  };
}

export function checkReadyChecks({ snapshot, head, policy = {}, ciCheck }) {
  requireThat(snapshot.head === head, `PR head moved: ${snapshot.head}`);
  const state = requiredReadyState({ snapshot, head, policy, ciCheck });
  if (state.failed.length) throw new Error(`stays draft: failed CI on head: ${state.failed.join(', ')}`);
  if (state.pending.length) {
    throw new Error(`stays draft: required CI checks not green on head (pending: ${state.pending.join(', ')})`);
  }
  return state;
}

export function leaveDraft({ repo, pr, head }, beforeReady = () => {}) {
  const liveHead = ghJson('api', `repos/${repo}/pulls/${pr}`)?.head?.sha;
  requireThat(liveHead && liveHead === head, `stays draft: expected PR head ${head}, found ${liveHead ?? 'unavailable'}`);
  beforeReady();
  gh('pr', 'ready', String(pr), '--repo', repo);
}

// Single short GraphQL refresh after leaving draft: verifies head/base stayed put and fetches live merge state + checks.
export function readFreshReadyPr(repo, number, json = ghJson) {
  const [owner, name] = repo.split('/');
  const query = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid headRefName title createdAt updatedAt state isDraft author{login} mergeStateStatus mergeable baseRefName baseRefOid commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100){nodes{__typename ... on CheckRun{name status conclusion startedAt completedAt checkSuite{commit{oid} app{slug}}} ... on StatusContext{context state createdAt targetUrl creator{__typename login}}} pageInfo{hasNextPage}}}}}}}}}';
  const pr = json('api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`)?.data?.repository?.pullRequest;
  requireThat(pr?.headRefOid, 'PR not found');
  const commit = pr.commits?.nodes?.[0]?.commit;
  const ctx = commit?.statusCheckRollup?.contexts;
  const checks = commit?.oid === pr.headRefOid && Array.isArray(ctx?.nodes)
    ? ctx.nodes.map(check => ({ ...check, head: check.__typename === 'CheckRun' ? check.checkSuite?.commit?.oid : pr.headRefOid }))
    : null;
  return { ...pr, checks, checksHasNextPage: ctx?.pageInfo?.hasNextPage === true };
}

export async function evaluateReadyShip(
  { repo, number, head, issue = null, snapshot, wasDraft = false, deferred = [], preflight = null, proof = null, publications = null, policy = {} },
  io = {},
) {
  const fallbackReport = snap => shipReportFromPr({ repo, number, issue, head: snap.head, snapshot: snap, preflight: proof?.receipt ?? null });
  let fresh;
  try { fresh = (io.readFreshPr ?? readFreshReadyPr)(repo, number); }
  catch (error) { return { ship: 'pending', shipReason: error.message, prReport: fallbackReport(snapshot) }; }
  const sameHead = fresh.headRefOid === snapshot.head && fresh.baseRefName === snapshot.baseRefName &&
    fresh.baseRefOid === snapshot.baseRefOid && !fresh.checksHasNextPage;
  let shipSnapshot;
  if (sameHead) {
    shipSnapshot = {
      ...snapshot, headRefOid: fresh.headRefOid, headRefName: fresh.headRefName ?? snapshot.headRefName,
      title: fresh.title ?? snapshot.title, createdAt: fresh.createdAt ?? snapshot.createdAt, updatedAt: fresh.updatedAt ?? snapshot.updatedAt,
      state: fresh.state, isDraft: fresh.isDraft, author: fresh.author ?? snapshot.author,
      mergeStateStatus: fresh.mergeStateStatus, mergeable: fresh.mergeable, baseRefName: fresh.baseRefName, baseRefOid: fresh.baseRefOid,
      ...(Array.isArray(fresh.checks) ? { checks: fresh.checks } : {}),
    };
  } else {
    try { shipSnapshot = (io.readSnapshot ?? readShipSnapshot)(repo, number, Date.now() + 120_000, null, { botChecks: policy.botChecks ?? [] }); }
    catch (error) { return { ship: error instanceof ShipPending ? 'pending' : 'fail', shipReason: error.message, prReport: fallbackReport(snapshot) }; }
  }
  if (wasDraft && shipSnapshot.head === head) {
    if (deferred.length) return { ship: 'pending', shipReason: `checks awaiting ready_for_review: ${deferred.join(', ')}`, prReport: fallbackReport(shipSnapshot) };
    if (shipSnapshot.isDraft === true || shipSnapshot.mergeStateStatus === 'DRAFT')
      return { ship: 'pending', shipReason: 'PR merge state still reflecting draft exit', prReport: fallbackReport(shipSnapshot) };
    if (sameHead && !Array.isArray(fresh.checks))
      return { ship: 'pending', shipReason: 'post-ready checks unavailable', prReport: fallbackReport(shipSnapshot) };
  }
  try {
    const { line, prReport } = await (io.shipGateResult ?? shipGateResult)(
      { repo, number, head, issue, ...(preflight ? { preflight } : {}) },
      { snapshot: shipSnapshot, proof: sameHead ? proof : null, publications: sameHead ? publications : null },
    );
    return { ship: 'green', shipReason: line, prReport };
  } catch (error) {
    return { ship: error instanceof ShipPending ? 'pending' : 'fail', shipReason: error.message, prReport: error.prReport ?? fallbackReport(shipSnapshot) };
  }
}

const usage = `Usage: ship-pr.mjs <command> [flags]
  open    --worktree W --repo R --remote origin --branch B --base main --title T --issue KEY --issue-url URL   push and open the draft (once)
  push    --worktree W --repo R --remote origin --branch B                                                  check secrets, then push a round's fix
  remarks --repo R --pr N [--preflight REQUEST] [--out FILE]                                                open remarks on the head (bot, CI, owner) as JSON
  body    --repo R --pr N --head SHA --issue KEY --file AUTHOR.md [--deferred "a;b"] [--worktree W]       rewrite the author part (templates/pr-body.md) and the checks line in languages.linear of W (default: the Git top level)
  check   --worktree W --base SHA --head SHA --state-file S --remarks FILE [--pins PINS.json]            record structured PR remark dispositions (no LLM remark-check pass)
  ready   --repo R --pr N --head SHA [--preflight REQUEST] [--receipt FILE] [--evidence-root DIR] [--state-file S] [--auto-merge] [--wait] [--root DIR] [--issue KEY] [--worktree W] [--base-ref REF] [--config FILE] [--judgment FILE]  leave draft: latest HEAD checks green, no open owner/CI blockers (--auto-merge merges on approved green head + QA)
  auto-merge --repo R --pr N --head SHA [--preflight REQUEST | --receipt FILE | --evidence-root DIR | --judgment FILE] [--root DIR] [--issue KEY] [--worktree W --base-ref REF] [--config FILE] [--wait] [--wait-sec N] [--poll-sec N]  squash-merge on Mono-approved green head + QA (polls when --wait; never enables GitHub --auto)
  report  --repo R --pr N [--issue KEY] [--head SHA]                                                       build Ship report directly from the PR
  undo    --repo R --pr N                                                                                  back to draft (gh pr ready --undo)
  decide  --worktree W --repo R --pr N --head SHA --decision call|skip --reason TEXT                       manual leader decision
  mention --worktree W --repo R --pr N [--preflight REQUEST]                                               manual legacy fallback
Every published body carries ${SHIP_MARKER}. Exit 1 prints the reason; nothing is merged.`;

function readRemarksFromSnapshot(repo, pr, request, snapshot) {
  const attemptName = request?.pins?.file && /^(.+)-a([1-9]\d*)$/.exec(path.basename(path.dirname(request.pins.file)));
  const publications = attemptName ? greenShipHistory({ root: request.root, issue: attemptName[1], attempt: Number(attemptName[2]),
    worktree: request.worktree, repo, pr, grants: request.workerWritableRoots }) : [];
  if (!publications.length) return { snapshot, ...readPrPublications(repo, pr) };
  const pinned = effectivePins({ pins: request.pins });
  const receipt = lateFixReceipt(pinned, request.pins, snapshot.head);
  const journal = replyJournal({ root: request.root, issue: attemptName[1], attempt: Number(attemptName[2]), repo, pr },
    pinned.workerWritableRoots ?? [request.worktree, path.join(request.root, 'reports')]);
  return { snapshot, ...readPrPublications(repo, pr, { includeReviews: true }), late: {
    publications, journal, hasWrite: writeAccess(repo), fixed: remark => verifiesLateFix(receipt, remark, snapshot.head)
  } };
}

async function readRemarks(repo, pr, request) {
  const snapshot = readShipSnapshot(repo, pr);
  return readRemarksFromSnapshot(repo, pr, request, snapshot);
}

// The final gate also accepts a verified urgent fix carried through a
// later CI change. Require the original PR input on the ancestor as well.
export function carriedFix(item, snapshot, receipt, previous, { byNode = null, follows = () => true } = {}) {
  if (item.source !== 'bot' || !item.urgent) return false;
  let replyMatch = null;
  for (const thread of snapshot.threads ?? []) {
    const found = urgentBotReplies(thread, byNode).find(row => remarkId(row.id) === item.id);
    if (found) { replyMatch = found; break; }
  }
  const comment = !replyMatch
    ? (snapshot.botComments ?? []).find(row => remarkId(row.id) === item.id && (greptileAuthor(row.user) || row.reviewBot))
    : null;
  const at = replyMatch?.at ?? comment?.updatedAt ?? comment?.createdAt;
  if (!at) return false;
  const matches = proof => {
    if (!item.headless) return reviewedFix(item, proof?.prRemarks ?? []);
    // A PR comment without an observed head or original_commit_id. Require the
    // original accepted collection, followed by a checked fix for this comment.
    const input = proof?.prRemarks?.find(row => row.id === item.id);
    if (!input || input.head === proof.head || !reviewedFix({ ...item, headless: false, head: input.head }, [input])) return false;
    const [remark] = prRemarkFindings([input]);
    if (!proof.review.record.findings.some(row => row.key === remark.key && row.firstSeenHead === input.head)) return false;
    const source = previous(input.head, Date.parse(at));
    return source?.head === input.head && Date.parse(source.recordedAt) <= Date.parse(at) &&
      source.review.contractDigest === proof.review.contractDigest;
  };
  if (receipt.prRemarks?.some(row => row.id === item.id) && !matches(receipt)) return false;
  let origin = replyMatch?.head ?? comment?.head ?? item.head;
  if (item.headless) {
    const expectedBody = remarkBody(item.body, 'bot', true);
    const finding = receipt.review?.record?.findings?.find(row =>
      row.class === 'pr-remark' && row.anchor === `bot ${item.id}` && row.evidence === expectedBody &&
      row.status === 'closed');
    if (!finding?.firstSeenHead || finding.firstSeenHead === snapshot.head) return false;
    origin = finding.firstSeenHead;
  }
  return verifiesGreptileFix(receipt, {
    id: item.id, source: 'bot', comment: item, at: Date.parse(at), head: origin,
    ...(comment?.observedHeads ? { observedHeads: comment.observedHeads } : {}),
  }, snapshot.head, sha => {
    const proof = previous(sha);
    return matches(proof) ? proof : null;
  }, follows);
}

// Both ends independently reconstruct the set from GitHub and the admitted
// collection. No PR number, path or URL from the worker signal is used here.
export async function remarkContext(request, repo, number) {
  const found = await readRemarks(repo, number, request);
  const { snapshot } = found;
  const proof = await verifyPreflight(request, snapshot);
  const { receipt } = readJson(proof.receipt.path);
  requireThat(digest(receipt) === proof.receipt.digest, 'review receipt changed');
  const policy = policyForRemarks(request, snapshot.head);
  const remarks = collectRemarks({ ...found, policy });
  const carried = new Set();
  if (request.pins) {
    const byNode = new Map((found.reviewComments ?? []).map(comment => [comment.node_id, comment]));
    const ancestor = (from, to) => { try { return git(request.worktree, 'merge-base', from, to) === from; } catch { return false; } };
    const follows = (from, to) => ancestor(from, to) || (!ancestor(from, snapshot.head) && !ancestor(to, from));
    const previous = (sha, asOf = null) => /^[a-f0-9]{40}$/.test(sha) && (asOf !== null ? follows(sha, snapshot.head) : ancestor(sha, snapshot.head))
      ? lateFixReceipt(request, request.pins, sha, asOf === null ? { historical: true } : { asOf }) : null;
    for (const item of remarks) if (!reviewedFix(item, request.prRemarks ?? []) && carriedFix(item, snapshot, receipt, previous, { byNode, follows }))
      carried.add(item);
  }
  const live = remarks.filter(item => ['bot', 'ci'].includes(item.source) && !carried.has(item) && !reviewedFix(item, request.prRemarks ?? []));
  return { request, proof, repo, number, base: receipt.base, live, snapshot, pr: found.pr ?? null,
    publications: { pr: found.pr, issueComments: found.issueComments, reviewComments: found.reviewComments, reviewBodies: found.reviewBodies },
    policy, remarks, carried };
}

function manualVerdict(file, request, base, live) {
  const { worktree, head, root, workerWritableRoots, evidenceRoot } = request;
  const grants = [worktree, ...(workerWritableRoots ?? []), ...workerGrants(root)];
  const verdictGrants = evidenceRoot ? [...grants, evidenceRoot] : grants;
  const answer = readJson(protectedInput(file, 'manual remark verdict', verdictGrants));
  const proposal = decisions(readJson(protectedInput(answer.input, 'manual remark input', grants)));
  requireThat(answer.head === head && answer.base === base && digest(proposal) === answer.proposal &&
    proposal.length === live.length && proposal.every(item => live.some(row => row.digest === remarkDigest(item))),
    'stale manual remark verdict');
  return { ...answer, decisions: proposal };
}

function directVerdict(file, request, base, live) {
  const answer = readRegularJson(file, 'direct remark verdict');
  if (answer?.engine !== 'direct' || answer?.model !== 'none') return null;
  requireThat(answer.head === request.head && answer.base === base, 'stale direct remark verdict');
  const proposal = decisions(readRegularJson(answer.input, 'remarks input'));
  requireThat(digest(proposal) === answer.proposal, 'changed decisions: re-run ship-pr.mjs check');
  requireThat(
    proposal.length === live.length && proposal.every(item => live.some(row => row.digest === remarkDigest(item))),
    'changed decisions: live PR remarks differ from checked proposal',
  );
  return { ...answer, decisions: proposal };
}

export function verdictFor(context, file) {
  const { request, live, base } = context;
  if (!live.length && !fs.existsSync(file)) return null;
  if (fs.existsSync(file)) {
    const direct = directVerdict(file, request, base, live);
    if (direct) return direct;
  }
  return request.pins ? checkedRemarks(context, file) :
    manualVerdict(file, request, base, live);
}

export function matchesThreadReply(reply, row) {
  return reply?.body?.replaceAll('\r\n', '\n').trim() ===
    [SHIP_MARKER, row.decision, row.evidence.trim()].join('\n').replaceAll('\r\n', '\n');
}

async function main(argv) {
  const [command, ...rest] = argv, args = commandFlags(rest, ['auto-merge', 'wait']);
  if (!command || command === '--help') { console.log(usage); return; }
  const snapshotFor = (request = null) => readRemarks(args.repo, Number(args.pr), request);
  if (command === 'open') return console.log(JSON.stringify(openDraft({ worktree: args.worktree, repo: args.repo, remote: args.remote ?? 'origin', branch: args.branch,
    base: args.base ?? 'main', title: args.title, issue: args.issue, issueUrl: args['issue-url'] })));
  if (command === 'push') return console.log(JSON.stringify(push({ worktree: args.worktree, repo: args.repo, remote: args.remote ?? 'origin', branch: args.branch, protection: null })));
  if (command === 'remarks') {
    const request = args.preflight ? readJson(args.preflight) : null;
    const found = await snapshotFor(request);
    const policy = request ? policyForRemarks(request, found.snapshot.head) : {};
    const remarks = collectRemarks({ ...found, policy }).map(({ headless, ...row }) => row);
    if (args.out) atomicJson(args.out, remarks);
    return console.log(JSON.stringify(remarks, null, 2));
  }
  if (command === 'body') {
    const pr = ghJson('api', `repos/${args.repo}/pulls/${args.pr}`), snapshot = readShipSnapshot(args.repo, Number(args.pr));
    requireThat(snapshot.head === args.head, `PR head moved: ${snapshot.head}`);
    const { line, author } = bodyAuthor({ text: fs.readFileSync(args.file, 'utf8'), checks: snapshot.checks, head: args.head, issue: args.issue,
      deferred: (args.deferred ?? '').split(';').map(item => item.trim()).filter(Boolean), language: prLanguage(productRoot(args.worktree)) });
    const body = composeBody({ author, head: args.head, current: pr.body ?? '' });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ship-pr-body-')), 'body.md');
    fs.writeFileSync(file, body);
    gh('pr', 'edit', String(args.pr), '--repo', args.repo, '--body-file', file);
    return console.log(JSON.stringify({ updated: true, head: args.head, checks: line }));
  }
  if (command === 'check') {
    // MONO-1101: remark-check third LLM pass dropped; validate and record structured dispositions directly.
    const remarks = args.remarks ? decisions(readRegularJson(path.resolve(args.remarks), 'remarks input')) : [];
    if (!remarks.length) return console.log(JSON.stringify({ needsFix: [] }));
    const worktree = path.resolve(args.worktree), file = u6File(path.resolve(args['state-file']), args.head);
    const grants = [worktree, ...workerGrants(args.root, { productsRoot: args['products-root'], deliveryRoot: args['delivery-root'] })];
    const input = args.pins ? path.resolve(args.remarks) : protectedInput(path.resolve(args.remarks), 'manual remark input', grants);
    if (!args.pins) protectedLocation(file, 'manual remark verdict', grants);
    const result = {
      head: args.head,
      base: args.base,
      engine: 'direct',
      model: 'none',
      remarks: remarks.map(remark => ({ id: remark.id, digest: remarkDigest(remark), decision: remark.decision })),
      verdicts: remarks.map(remark => ({
        id: remark.id,
        verdict: 'confirmed',
        weight: remark.urgent ? 'P1' : 'P2',
        harm: false,
        reason: `Structured disposition (${remark.decision}): ${remark.evidence}`,
      })),
      input,
      proposal: digest(remarks),
      recordedAt: new Date().toISOString(),
    };
    atomicJson(file, result);
    console.log(JSON.stringify({ file, needsFix: [] }));
    return;
  }
  if (command === 'ready') {
    const resolveReadyAttempt = ({ attempt = null, request = null, pins = null } = {}) => {
      const direct = Number(attempt ?? request?.attempt ?? pins?.attempt);
      if (Number.isInteger(direct) && direct > 0) return direct;
      const m = request?.pins?.file ? /-a([1-9]\d*)$/.exec(path.basename(path.dirname(request.pins.file))) : null;
      return m ? Number(m[1]) : null;
    };
    const resolveReadyIssueKey = ({ issue = null, request = null, pr = null, snapshot = null } = {}) => {
      const fromPins = request?.pins?.file
        ? path.basename(path.dirname(request.pins.file)).replace(/-a[1-9]\d*$/, '')
        : null;
      return issue
        ?? request?.issue
        ?? fromPins
        ?? extractIssueKey(pr?.head?.ref)
        ?? extractIssueKey(pr?.title)
        ?? extractIssueKey(snapshot?.headRefName)
        ?? extractIssueKey(snapshot?.title);
    };
    const runAutoMergeIfRequested = async ({
      worktree = args.worktree ?? null,
      baseRef = args['base-ref'] ?? null,
      root = args.root ?? null,
      issue = args.issue ?? null,
      configPath = args.config ?? null,
      preflight = null,
      preflightFile = args.preflight ?? null,
      receiptFile = args.receipt ?? null,
      evidenceRoot = args['evidence-root'] ?? null,
      judgmentFile = args.judgment ?? null,
      grants = null,
    } = {}) => {
      if (!args['auto-merge']) return null;
      const { autoMergePr } = await import('./orchestrator/auto-merge.mjs');
      const resolvedWorktree = worktree ? path.resolve(worktree) : productRoot(null);
      return autoMergePr({
        repo: args.repo,
        pr: Number(args.pr),
        head: args.head,
        root: root ? path.resolve(root) : null,
        issue,
        worktree: resolvedWorktree,
        baseRef,
        configPath: configPath ? path.resolve(configPath) : null,
        preflight,
        preflightFile: !preflight && preflightFile ? path.resolve(preflightFile) : null,
        receiptFile: receiptFile ? path.resolve(receiptFile) : null,
        evidenceRoot: evidenceRoot ? path.resolve(evidenceRoot) : null,
        judgmentFile: judgmentFile ? path.resolve(judgmentFile) : null,
        grants,
        wait: Boolean(args.wait),
        ...(args['wait-sec'] ? { waitSec: Number(args['wait-sec']) } : {}),
        ...(args['poll-sec'] ? { pollMs: Number(args['poll-sec']) * 1000 } : {}),
      });
    };
    let request = null, attemptPins = null, snapshot, pr = null, policy = {}, proof = null, publications = null, deferred = [];
    if (args.preflight) {
      request = readJson(args.preflight);
      requireThat(request.collect === false && request.head === args.head, 'preflight request must be collect:false for this head');
      const context = await remarkContext(request, args.repo, Number(args.pr));
      ({ snapshot, pr, policy, proof, publications } = context);
      const file = args['state-file'] ? u6File(path.resolve(args['state-file']), args.head) : null;
      const check = file && fs.existsSync(file) ? verdictFor(context, file) : null;
      attemptPins = request.pins ? effectivePins({ pins: request.pins }) : null;
      const ciPin = attemptPins?.ciVerification ?? null;
      const blockingRemarks = context.remarks
        .filter(item => !context.carried.has(item))
        .filter(item => item.source === 'ci' || item.source === 'owner');
      const blockers = readyBlockers({ head: args.head, remarks: blockingRemarks, sent: request.prRemarks ?? [], check });
      requireThat(!blockers.length, `stays draft: ${blockers.join('; ')}`);
      deferred = (ciPin ? checkReadyChecks({ snapshot, head: args.head, policy, ciCheck: ciPin.check })
        : requiredReadyState({ snapshot, head: args.head, policy })).deferred;
      withRemarkLock(request.pins, () => leaveDraft({ repo: args.repo, pr: args.pr, head: args.head }));
    } else {
      const found = await snapshotFor(null);
      ({ snapshot, pr } = found);
      publications = { pr: found.pr, issueComments: found.issueComments, reviewComments: found.reviewComments, reviewBodies: found.reviewBodies };
      requireThat(snapshot.head === args.head, `PR head moved: ${snapshot.head}`);
      const remarks = collectRemarks({ ...found, policy }).filter(item => item.source === 'ci' || item.source === 'owner');
      const blockers = readyBlockers({ head: args.head, remarks });
      requireThat(!blockers.length, `stays draft: ${blockers.join('; ')}`);
      deferred = checkReadyChecks({ snapshot, head: args.head, policy }).deferred;
      leaveDraft({ repo: args.repo, pr: args.pr, head: args.head });
    }
    const readyIssue = resolveReadyIssueKey({ issue: args.issue, request, pr, snapshot });
    const readyRoot = request?.root ?? attemptPins?.root ?? (args.root ? path.resolve(args.root) : null);
    if (readyIssue) {
      try {
        enqueueIssueInReview({
          issueKey: readyIssue,
          attempt: resolveReadyAttempt({ attempt: args.attempt, request, pins: attemptPins }),
          root: readyRoot,
          ...(request ? { preflight: request, pins: attemptPins } : {}),
          repo: args.repo,
          pr: Number(args.pr),
          prUrl: pr?.url ?? pr?.html_url ?? null,
          summary: snapshot?.title ?? pr?.title ?? null,
        });
      } catch (error) {
        console.error(`linear-sync: warning: issueInReview(${readyIssue}) failed: ${error?.message ?? error}`);
      }
    }
    const shipOutcome = await evaluateReadyShip({
      repo: args.repo, number: Number(args.pr), head: args.head, issue: readyIssue,
      snapshot, wasDraft: snapshot.isDraft === true, deferred, preflight: request, proof, publications, policy,
    });
    const autoMerge = await runAutoMergeIfRequested(request ? {
      worktree: request.worktree, baseRef: request.baseRef, root: readyRoot, issue: readyIssue,
      preflight: request, receiptFile: proof?.receipt?.path ?? null,
      evidenceRoot: request.evidenceRoot ?? null, grants: request.workerWritableRoots ?? null,
    } : { issue: readyIssue });
    console.log(JSON.stringify({
      ready: true, head: args.head, ...shipOutcome,
      ...(deferred.length ? { awaitingAfterReady: deferred } : {}),
      ...(autoMerge ? { autoMerge } : {}),
    }));
    if (autoMerge && (autoMerge.blocked || autoMerge.halted)) process.exitCode = 1;
    return;
  }
  if (command === 'auto-merge') {
    const { autoMergePr } = await import('./orchestrator/auto-merge.mjs');
    const result = await autoMergePr({
      repo: args.repo,
      pr: Number(args.pr),
      head: args.head,
      root: args.root ? path.resolve(args.root) : null,
      issue: args.issue ?? null,
      worktree: args.worktree ? path.resolve(args.worktree) : productRoot(null),
      baseRef: args['base-ref'] ?? null,
      configPath: args.config ? path.resolve(args.config) : null,
      preflightFile: args.preflight ? path.resolve(args.preflight) : null,
      receiptFile: args.receipt ? path.resolve(args.receipt) : null,
      evidenceRoot: args['evidence-root'] ? path.resolve(args['evidence-root']) : null,
      judgmentFile: args.judgment ? path.resolve(args.judgment) : null,
      wait: Boolean(args.wait),
      ...(args['wait-sec'] ? { waitSec: Number(args['wait-sec']) } : {}),
      ...(args['poll-sec'] ? { pollMs: Number(args['poll-sec']) * 1000 } : {}),
    });
    console.log(JSON.stringify(result));
    if (result.blocked || result.halted) process.exitCode = 1;
    return;
  }
  if (command === 'report') {
    const snapshot = readShipSnapshot(args.repo, Number(args.pr));
    if (args.head) requireThat(snapshot.head === args.head, `PR head moved: ${snapshot.head}`);
    return console.log(JSON.stringify(shipReportFromPr({ repo: args.repo, number: Number(args.pr), issue: args.issue ?? null, head: snapshot.head, snapshot }), null, 2));
  }
  if (command === 'undo') { gh('pr', 'ready', String(args.pr), '--repo', args.repo, '--undo'); return console.log(JSON.stringify({ draft: true })); }
  if (command === 'decide' || command === 'mention') {
    const request = args.preflight ? readJson(args.preflight) : null;
    const repo = args.repo, number = Number(args.pr), worktree = args.worktree;
    manualOnly({ worktree, request, repo, number });
    const decision = command === 'decide' ? greptileDecisionInput(args.decision, args.reason) : null;
    const { snapshot, pr } = await snapshotFor();
    const beforeWrite = current => manualOnly({ worktree, request, repo, number, pr: current });
    beforeWrite(pr);
    if (request) requireThat(request.collect === false && request.head === snapshot.head, 'preflight request must be collect:false for this head');
    const policy = standalonePolicy(repo, snapshot);
    if (decision) {
      requireThat(policy.shipBotMode === 'on-demand', 'decide requires Greptile on-demand');
      requireThat(args.head === snapshot.head, 'decision must name the current PR head');
      return console.log(JSON.stringify(await publishGreptileDecision({ ...decision, repo, number, head: args.head,
        ...(request?.evidenceRoot ? { evidenceRoot: request.evidenceRoot, root: request.root,
          excluded: [request.worktree, ...(request.workerWritableRoots ?? [])].filter(Boolean) } : {}) }, { beforeWrite })));
    }
    requireThat(policy.shipBotMode !== 'on-demand', 'manual mention refused in Greptile on-demand; use decide and Ship');
    if (args.mention && !mentionsGreptile(args.mention)) {
      if (!mentionNeeded({ snapshot, issueComments: readPrPublications(repo, number).issueComments, mention: args.mention }))
        return console.log(JSON.stringify({ mentioned: false }));
      const current = ghJson('api', `repos/${repo}/pulls/${number}`);
      beforeWrite(current);
      requireThat(current.head?.sha === snapshot.head && current.state === 'open' && !current.draft, 'PR must be open on this head and out of draft');
      gh('pr', 'comment', String(number), '--repo', repo, '--body', `${SHIP_MARKER}\n${args.mention} review ${snapshot.head}`);
      return console.log(JSON.stringify({ mentioned: true, head: snapshot.head }));
    }
    if (snapshot.greptile.calls.some(call => call.head === snapshot.head)) throw new Error('Greptile already called on this head');
    if (policy.shipBotMode === 'none' ||
      (policy.shipBotMode !== 'own' && !policy.botChecks.includes(GREPTILE_CHECK)) || greptileActivity(snapshot))
      return console.log(JSON.stringify({ mentioned: false }));
    const call = await publishGreptileCall({ repo, number, head: snapshot.head, reason: 'Ручной вызов при молчании Greptile',
      ...(request?.evidenceRoot ? { history: request } : {}) }, { beforeWrite });
    requireThat(call.posted, 'Greptile already called on this head');
    return console.log(JSON.stringify({ mentioned: true, head: snapshot.head }));
  }
  throw new Error(`unknown command: ${command}\n${usage}`);
}
if (isMain(import.meta.url)) main(process.argv.slice(2)).catch(error => { console.log(`ship-pr: fail: ${error.message}`); process.exitCode = 1; });

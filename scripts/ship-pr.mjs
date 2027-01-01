#!/usr/bin/env node
// Ship's pull request: draft open, secret check before push, PR remarks,
// PR description and checks line, leaving draft, and on-demand Greptile calls.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { atomicJson, canonical, digest, readJson, isMain, shipBotMode, shipBotChecks, commandFlags } from './runtime.mjs';
import { ShipPending, checkMatchesRequired, directShipGateResult, ignoresGreptileCheck, isBotCheck, latestChecksForHead, readShipSnapshot, requiredShipCheckSpecs, requiredShipChecks } from './pr-checks.mjs';
import { shipReportFromPr } from './ship-certificate.mjs';
import { configFile, configName } from './settings.mjs';
import { gh, ghJson, pushesTo, readPrPublications, SHIP_MARKER, urgentRemark, clipRemark, commentId } from './pr-publications.mjs';
import { GREPTILE_CHECK, greptileModeAtBase, checkName, greptileAppCheck, greptileActivity, greptileDecisionInput,
  urgentBotReplies, threadEvidence, publishGreptileDecision, publishGreptileCall } from './greptile-ship.mjs';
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
  try { linear = readJson(configFile(worktree)).languages?.linear; } catch {}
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
const ISSUE_LINE = /^[ \t]*(?:[-*+>][ \t]*)*(?:Задача|Issue):(.*)$/gm;
// The author part of `body`: the author's text, then the checks line and (if not already present) the issue key.
export function bodyAuthor({ text, checks = [], head, deferred = [], issue, language = 'ru' }) {
  const line = checksLine({ checks, head, deferred, language });
  const cleaned = String(text).replace(CHECKS_LINE, '').trim();
  const hasIssue = Boolean(issue) && [...cleaned.matchAll(ISSUE_LINE)].some(match => (match[1].match(/[A-Za-z0-9-]+/g) ?? []).includes(String(issue)));
  return { line, author: `${cleaned}\n\n${line}${hasIssue ? '' : ` · ${WORDS[language].issue}: ${issue}`}` };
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
const clip = clipRemark;
const firstLine = body => clip(String(body ?? '').replace(/<[^>]+>/g, ' ').split('\n').map(line => line.trim()).find(Boolean) ?? 'remark', 300);
const remarkId = value => String(value).replace(/[^A-Za-z0-9_.:/-]/g, '-').slice(0, 200);
const remarkBody = (body, source) => source === 'bot' && urgentRemark(body) ? String(body ?? '').trim() : clip(body, 4000);

export function remarkDigest(remark) {
  return digest({ id: remark.id, source: remark.source, file: remark.file, line: remark.line, title: remark.title, body: remark.body });
}

// Every open remark on the current head, with a stable id and a digest of its text.
export function collectRemarks({ snapshot, reviewComments = [], issueComments = [], pr = null, policy = {} }) {
  const head = snapshot.head, remarks = [];
  const byNode = new Map(reviewComments.map(comment => [comment.node_id, comment]));
  const published = [...issueComments, ...reviewComments, ...(pr ? [pr] : [])].filter(comment => marked(comment.body)).map(comment => comment.created_at).sort();
  const since = published[0] ?? null;
  const owner = comment => since && comment.user?.login === snapshot.viewer && !marked(comment.body) && comment.created_at > since;
  for (const thread of snapshot.threads ?? []) {
    const rootCommentId = thread.rootCommentId ?? thread.comments?.[0]?.id;
    const comments = thread.comments;
    const first = comments?.[0];
    if (!first) continue;
    const urgent = urgentBotReplies({ ...thread, rootCommentId, comments }, byNode, comment => BOT(comment.author?.login));
    const rest = byNode.get(first.id);
    if (thread.isResolved !== true) {
      for (const comment of comments) if (owner({ user: { login: comment.author?.login }, body: comment.body, created_at: comment.publishedAt })) {
        const at = byNode.get(comment.id) ?? rest;
        remarks.push({ id: remarkId(comment.id), source: 'owner', file: at?.path ?? '(pr)', line: at?.line ?? at?.original_line ?? 1, title: firstLine(comment.body),
          body: clip(comment.body, 4000), urgent: false, head });
      }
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
      digest: digest(evidence.map(comment => [comment.id, comment.body])) });
  }
  for (const comment of snapshot.botComments ?? []) remarks.push({ id: remarkId(comment.id), source: 'bot', file: '(pr)', line: 1, title: firstLine(comment.body),
    body: remarkBody(comment.body, 'bot'), urgent: urgentRemark(comment.body), head: /^[a-f0-9]{40}$/.test(comment.head ?? '') ? comment.head : head,
    headless: !/^[a-f0-9]{40}$/.test(comment.head ?? ''), digest: digest({ body: comment.body, updatedAt: comment.updatedAt ?? null }) });
  for (const comment of issueComments.filter(owner)) remarks.push({ id: remarkId(comment.node_id), source: 'owner', file: '(pr)', line: 1, title: firstLine(comment.body),
    body: clip(comment.body, 4000), urgent: false, head, digest: digest({ body: comment.body, updatedAt: comment.updated_at ?? null }) });
  const requiredSpecs = requiredShipCheckSpecs(snapshot, policy);
  for (const check of latestChecksForHead(snapshot.checks ?? [], head)) {
    if (!isBlockingCheck(check, snapshot, policy, requiredSpecs)) continue;
    const name = checkName(check);
    if (checkIsFailed(check)) remarks.push({ id: remarkId(`ci:${name}`), source: 'ci', file: '(pr)', line: 1, title: `CI check failed: ${name}`,
      body: clip(`${name}: ${check.conclusion ?? check.state}${check.targetUrl ? ` ${check.targetUrl}` : ''}`, 4000), urgent: false, head,
      digest: digest({ name, conclusion: check.conclusion ?? check.state, head }) });
  }
  return remarks.map(remark => ({ ...remark, digest: remarkDigest(remark) }));
}
export const requestRemark = ({ digest: _, headless, ...remark }) => remark;

const reviewedFix = (item, sent) => !item.headless && sent.some(prior => canonical(prior) === canonical({
  ...requestRemark(item), head: item.source === 'bot' ? item.head : prior.head,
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

function standalonePolicy(repo, snapshot) {
  const sha = value => /^[a-f0-9]{40}$/.test(value ?? '');
  requireThat(sha(snapshot.baseRefOid) && sha(snapshot.head), 'PR base and head are required');
  const { merge_base_commit } = ghJson('api', '--method', 'GET',
    `repos/${repo}/compare/${snapshot.baseRefOid}...${snapshot.head}?per_page=1`);
  const base = merge_base_commit?.sha;
  requireThat(sha(base), 'PR merge base unavailable');
  const readConfig = name => {
    let file;
    try { file = ghJson('api', '--method', 'GET', `repos/${repo}/contents/${name}?ref=${base}`); }
    catch (error) {
      if (/\(HTTP 404\)/.test(error.stderr ?? '')) return null;
      throw error;
    }
    requireThat(file?.type === 'file' && file.encoding === 'base64' && typeof file.content === 'string', 'base settings unavailable');
    const config = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
    requireThat(config && typeof config === 'object' && !Array.isArray(config), 'base settings must be a JSON object');
    return config;
  };
  let config;
  configName(name => config = readConfig(name));
  config ??= {};
  return { botChecks: shipBotChecks(config),
    shipBotMode: greptileModeAtBase(shipBotMode(config), () => readConfig('.greptile/config.json') ?? {}) };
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

const isBlockingCheck = (check, snapshot, policy = {}, requiredSpecs = []) => {
  const name = checkName(check);
  if (isBotCheck(check, snapshot, policy)) return false;
  if (requiredSpecs.length) return requiredSpecs.some(spec => checkMatchesRequired(check, spec));
  if (greptileAppCheck(check) || ignoresGreptileCheck(name, snapshot, policy)) return false;
  if ((policy.nonBlockingChecks ?? []).some(item => item?.name === name)) return false;
  return true;
};

// Single-read draft-exit check evaluation using the latest check event per name on HEAD.
export function requiredReadyState({ snapshot, head, policy = {}, ciCheck }) {
  const baseSpecs = requiredShipCheckSpecs(snapshot, policy);
  const requiredSpecs = ciCheck && !baseSpecs.some(spec => spec.context === ciCheck)
    ? [{ context: ciCheck, appId: null, appSlug: null }, ...baseSpecs]
    : baseSpecs;
  const required = [...new Set(requiredSpecs.map(spec => spec.context))];
  const onHead = latestChecksForHead(snapshot.checks ?? [], head);
  const failed = new Set(), pending = new Set(), deferred = new Set();
  for (const check of onHead) {
    if (!isBlockingCheck(check, snapshot, policy, requiredSpecs)) continue;
    const name = checkName(check);
    if (checkIsFailed(check)) failed.add(name);
    else if (checkIsPending(check)) pending.add(name);
    else if (!checkIsPassing(check)) failed.add(name);
  }
  for (const spec of requiredSpecs) {
    const name = spec.context;
    const matches = onHead.filter(check => checkMatchesRequired(check, spec) && !isBotCheck(check, snapshot, policy));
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

export async function evaluateReadyShip(input, io = {}) {
  return readyShipOutcome(input, io);
}

async function readyShipOutcome(
  { repo, number, head, issue = null, snapshot, wasDraft = false, deferred = [], policy = {}, worktree = null },
  io,
) {
  const fallbackReport = snap => shipReportFromPr({ repo, number, issue, head: snap.head, snapshot: snap });
  let shipSnapshot;
  try { shipSnapshot = (io.readSnapshot ?? readShipSnapshot)(repo, number, Date.now() + 120_000, null, { botChecks: policy.botChecks ?? [] }); }
  catch (error) { return { ship: error instanceof ShipPending ? 'pending' : 'fail', shipReason: error.message, prReport: fallbackReport(snapshot) }; }
  if (wasDraft && shipSnapshot.head === head) {
    if (deferred.length) return { ship: 'pending', shipReason: `checks awaiting ready_for_review: ${deferred.join(', ')}`, prReport: fallbackReport(shipSnapshot) };
    if (shipSnapshot.isDraft === true || shipSnapshot.mergeStateStatus === 'DRAFT')
      return { ship: 'pending', shipReason: 'PR merge state still reflecting draft exit', prReport: fallbackReport(shipSnapshot) };
  }
  try {
    const { line, prReport } = await (io.shipGateResult ?? directShipGateResult)(
      { repo, number, head, issue, worktree },
      { snapshot: shipSnapshot },
    );
    return { ship: 'green', shipReason: line, prReport };
  } catch (error) {
    return { ship: error instanceof ShipPending ? 'pending' : 'fail', shipReason: error.message, prReport: error.prReport ?? fallbackReport(shipSnapshot) };
  }
}

export function matchesThreadReply(reply, row) {
  return reply?.body?.replaceAll('\r\n', '\n').trim() ===
    [SHIP_MARKER, row.decision, row.evidence.trim()].join('\n').replaceAll('\r\n', '\n');
}

const usage = `Usage: ship-pr.mjs <command> [flags]
  open    --worktree W --repo R --remote origin --branch B --base main --title T --issue KEY --issue-url URL   push and open the draft (once)
  push    --worktree W --repo R --remote origin --branch B                                                  check secrets, then push a round's fix
  remarks --repo R --pr N [--out FILE]                                                                      open remarks on the head (bot, CI, owner) as JSON
  body    --repo R --pr N --head SHA --issue KEY --file AUTHOR.md [--deferred "a;b"] [--worktree W]       rewrite the author part (templates/pr-body.md) and the checks line in languages.linear of W (default: the Git top level)
  ready   --repo R --pr N --head SHA [--root DIR] [--issue KEY] [--worktree W]                             leave draft: latest HEAD checks green, no open owner/CI blockers
  report  --repo R --pr N [--issue KEY] [--head SHA]                                                       build Ship report directly from the PR
  undo    --repo R --pr N                                                                                  back to draft (gh pr ready --undo)
  decide  --worktree W --repo R --pr N --head SHA --decision call|skip --reason TEXT                       manual Greptile decision
  mention --worktree W --repo R --pr N                                                                     manual Greptile call
Every published body carries ${SHIP_MARKER}. Exit 1 prints the reason; nothing is merged.`;

function readRemarks(repo, pr) {
  const snapshot = readShipSnapshot(repo, pr);
  return { snapshot, ...readPrPublications(repo, pr) };
}

async function main(argv) {
  const [command, ...rest] = argv, args = commandFlags(rest);
  if (!command || command === '--help') { console.log(usage); return; }
  if (command === 'open') return console.log(JSON.stringify(openDraft({ worktree: args.worktree, repo: args.repo, remote: args.remote ?? 'origin', branch: args.branch,
    base: args.base ?? 'main', title: args.title, issue: args.issue, issueUrl: args['issue-url'] })));
  if (command === 'push') return console.log(JSON.stringify(push({ worktree: args.worktree, repo: args.repo, remote: args.remote ?? 'origin', branch: args.branch, protection: null })));
  if (command === 'remarks') {
    const found = readRemarks(args.repo, Number(args.pr));
    const remarks = collectRemarks({ ...found, policy: {} }).map(({ headless, ...row }) => row);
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
  if (command === 'ready') {
    const found = readRemarks(args.repo, Number(args.pr));
    const { snapshot, pr } = found;
    requireThat(snapshot.head === args.head, `PR head moved: ${snapshot.head}`);
    const remarks = collectRemarks({ ...found, policy: {} }).filter(item => item.source === 'ci' || item.source === 'owner');
    const blockers = readyBlockers({ head: args.head, remarks });
    requireThat(!blockers.length, `stays draft: ${blockers.join('; ')}`);
    const deferred = checkReadyChecks({ snapshot, head: args.head, policy: {} }).deferred;
    leaveDraft({ repo: args.repo, pr: args.pr, head: args.head });
    const readyIssue = args.issue
      ?? extractIssueKey(pr?.head?.ref)
      ?? extractIssueKey(pr?.title)
      ?? extractIssueKey(snapshot?.headRefName)
      ?? extractIssueKey(snapshot?.title);
    const readyRoot = args.root ? path.resolve(args.root) : null;
    if (readyIssue) {
      try {
        enqueueIssueInReview({
          issueKey: readyIssue,
          attempt: null,
          root: readyRoot,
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
      snapshot, wasDraft: snapshot.isDraft === true, deferred, policy: {},
      worktree: args.worktree ? path.resolve(args.worktree) : null,
    });
    console.log(JSON.stringify({
      ready: true, head: args.head, ...shipOutcome,
      ...(deferred.length ? { awaitingAfterReady: deferred } : {}),
    }));
    return;
  }
  if (command === 'report') {
    const snapshot = readShipSnapshot(args.repo, Number(args.pr));
    if (args.head) requireThat(snapshot.head === args.head, `PR head moved: ${snapshot.head}`);
    return console.log(JSON.stringify(shipReportFromPr({ repo: args.repo, number: Number(args.pr), issue: args.issue ?? null, head: snapshot.head, snapshot }), null, 2));
  }
  if (command === 'undo') { gh('pr', 'ready', String(args.pr), '--repo', args.repo, '--undo'); return console.log(JSON.stringify({ draft: true })); }
  if (command === 'decide' || command === 'mention') {
    const repo = args.repo, number = Number(args.pr);
    const decision = command === 'decide' ? greptileDecisionInput(args.decision, args.reason) : null;
    const { snapshot } = readRemarks(repo, number);
    const policy = standalonePolicy(repo, snapshot);
    if (decision) {
      requireThat(policy.shipBotMode === 'on-demand', 'decide requires Greptile on-demand');
      requireThat(args.head === snapshot.head, 'decision must name the current PR head');
      return console.log(JSON.stringify(await publishGreptileDecision({ ...decision, repo, number, head: args.head })));
    }
    requireThat(policy.shipBotMode !== 'on-demand', 'manual mention refused in Greptile on-demand; use decide');
    if (args.mention && !mentionsGreptile(args.mention)) {
      if (!mentionNeeded({ snapshot, issueComments: readPrPublications(repo, number).issueComments, mention: args.mention }))
        return console.log(JSON.stringify({ mentioned: false }));
      const current = ghJson('api', `repos/${repo}/pulls/${number}`);
      requireThat(current.head?.sha === snapshot.head && current.state === 'open' && !current.draft, 'PR must be open on this head and out of draft');
      gh('pr', 'comment', String(number), '--repo', repo, '--body', `${SHIP_MARKER}\n${args.mention} review ${snapshot.head}`);
      return console.log(JSON.stringify({ mentioned: true, head: snapshot.head }));
    }
    if (snapshot.greptile.calls.some(call => call.head === snapshot.head)) throw new Error('Greptile already called on this head');
    if (policy.shipBotMode === 'none' ||
      (policy.shipBotMode !== 'own' && !policy.botChecks.includes(GREPTILE_CHECK)) || greptileActivity(snapshot))
      return console.log(JSON.stringify({ mentioned: false }));
    const call = await publishGreptileCall({ repo, number, head: snapshot.head, reason: 'Ручной вызов при молчании Greptile' });
    requireThat(call.posted, 'Greptile already called on this head');
    return console.log(JSON.stringify({ mentioned: true, head: snapshot.head }));
  }
  throw new Error(`unknown command: ${command}\n${usage}`);
}
if (isMain(import.meta.url)) main(process.argv.slice(2)).catch(error => { console.log(`ship-pr: fail: ${error.message}`); process.exitCode = 1; });

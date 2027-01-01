import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { atomicJson, digest, readJson } from '../runtime.mjs';
import { isDirectIdeaApproval } from '../idea-gate.mjs';
import { sameIssueNumber } from '../workbench-linear.mjs';
import { ghJson as defaultGhJson, githubRepo } from '../pr-publications.mjs';

export const PREDECESSOR_BODY_LIMIT = 16_000;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const NOT_FOUND_RE = /(?:HTTP(?:\/[\d.]+)?\s+404\b|\bstatus(?: code)?[:=]?\s*404\b|"status"\s*:\s*"?404"?\b|\bNot Found\b|\bNo common ancestor\b|\bNo commit found\b)/i;

function validRepoSlug(value) {
  return typeof value === 'string' && REPO_SLUG_RE.test(value) && !value.split('/').some(part => part === '.' || part === '..');
}

function resolveCurrentRepo(worktree, explicit) {
  if (explicit !== undefined) return explicit;
  try {
    const url = execFileSync('git', ['-C', worktree, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return githubRepo(url);
  } catch {
    return null;
  }
}

function errorDetail(error) {
  const detail = [error?.stderr, error?.message].map(v => String(v ?? '').trim()).find(Boolean);
  return detail || 'unknown error';
}

function verifyRemotePredecessorCommit(key, repo, mergeCommit, readGhJson) {
  let meta;
  try {
    meta = readGhJson('api', '--method', 'GET', `repos/${repo}`);
  } catch (error) {
    throw new Error(`${key}: cannot verify predecessor merge in ${repo}: ${errorDetail(error)}`);
  }
  const defaultBranch = typeof meta?.default_branch === 'string' && meta.default_branch.trim() ? meta.default_branch.trim() : null;
  if (!defaultBranch) {
    throw new Error(`${key}: cannot verify predecessor merge in ${repo}: default branch unavailable`);
  }
  let compared;
  try {
    compared = readGhJson('api', '--method', 'GET', `repos/${repo}/compare/${mergeCommit}...${encodeURIComponent(defaultBranch)}?per_page=1`);
  } catch (error) {
    const detail = `${error?.stderr ?? ''} ${error?.message ?? ''}`;
    if (NOT_FOUND_RE.test(detail)) {
      throw new Error(`${key}: predecessor merge ${mergeCommit} is not on ${repo} default branch (${defaultBranch})`);
    }
    throw new Error(`${key}: cannot verify predecessor merge in ${repo}: ${errorDetail(error)}`);
  }
  const status = compared?.status;
  if (status === 'identical' || status === 'ahead') return;
  if (status === 'behind' || status === 'diverged') {
    throw new Error(`${key}: predecessor merge ${mergeCommit} is not on ${repo} default branch (${defaultBranch})`);
  }
  throw new Error(`${key}: cannot verify predecessor merge in ${repo}: unexpected compare status ${String(status ?? 'missing')}`);
}

// Bulky machine-only fields identified across 413 real JSON predecessor reports (16.6 MB total):
// linear_mutations_pending (3.0 MB), capsule.open_queue (3.0 MB), capsule.pendingPreviousPhase (2.2 MB),
// capsule.confirmed_queue (0.38 MB), and launch/queue plumbing.
const STRIP_TOP_KEYS = new Set(['linear_mutations_pending', 'superseded_reports', 'modelRoutes', 'pins', 'workerWritableRoots']);
const STRIP_CAPSULE_KEYS = new Set([
  'open_queue', 'pendingPreviousPhase', 'confirmed_queue', 'superseded_queue',
  'deferred_reports', 'writable_roots', 'modelRoutes', 'pins',
  'ship_ci', 'verification_history', 'external_collections', 'verification_attempts',
]);
const REPORT_MARKER_KEYS = ['issue', 'phase', 'phase_result', 'criteria'];

const isPlainObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

export function compactPredecessorBody(body, parsed, reportPath, limit = PREDECESSOR_BODY_LIMIT) {
  if (!String(body ?? '').trim()) return 'отчёт пустой';
  let text = body;
  if (isPlainObject(parsed)) {
    const cleaned = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (STRIP_TOP_KEYS.has(key)) continue;
      if (key === 'capsule' && isPlainObject(value)) {
        const cap = {};
        for (const [ck, cv] of Object.entries(value)) if (!STRIP_CAPSULE_KEYS.has(ck)) cap[ck] = cv;
        if (Object.keys(cap).length) cleaned.capsule = cap;
        continue;
      }
      cleaned[key] = value;
    }
    text = JSON.stringify(cleaned);
  }
  if (text.length > limit) {
    return `${text.slice(0, limit).trimEnd()}\nсокращено, полный отчёт: ${reportPath ?? '<reportPath>'}`;
  }
  return text;
}

export function formatChainContext(chainSnapshot, snapshotDir = null, limit = PREDECESSOR_BODY_LIMIT) {
  if (!chainSnapshot) return null;
  return {
    issue: chainSnapshot.issue,
    base: chainSnapshot.base,
    predecessors: (chainSnapshot.predecessors ?? []).map(({ rawBody, parsed, ...entry }) => {
      const reportPath = snapshotDir && entry.report ? path.join(snapshotDir, entry.report) : entry.report;
      const body = rawBody !== undefined ? compactPredecessorBody(rawBody, parsed, reportPath, limit) : entry.body;
      return { ...entry, reportPath, body };
    }),
  };
}

export function predecessorDir(root, key) {
  if (!root) return null;
  const exact = path.join(root, key);
  if (fs.existsSync(exact)) return exact;
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) return null;
  const matches = fs.readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && sameIssueNumber(entry.name, key))
    .map(entry => path.join(root, entry.name));
  return matches.length === 1 ? matches[0] : null;
}

function resolveChainEntries(source, issue, approval) {
  if (fs.existsSync(path.join(source, 'issue-only.json'))) return null;
  const context = readJson(path.join(source, 'issue-context.json'));
  const blockers = context.blockedBy ?? [];
  if (!Array.isArray(blockers) || blockers.some(key => !/^[A-Z][A-Z0-9]*-\d+$/.test(key))) throw new Error('invalid Blocked by snapshot');
  const token = /(?:^|\s)issues=([^\s]+)/u.exec(approval)?.[1];
  const directIdea = !token && isDirectIdeaApproval(approval);
  const explicitMembers = Array.isArray(context.packageIssues) ? context.packageIssues : null;
  if (!token && !directIdea && !explicitMembers) return null;
  if ((token || directIdea) && !Array.isArray(context.blockedBy)) throw new Error('approved package requires an explicit Blocked by snapshot');
  let members;
  if (token) {
    members = token.split(',').map(item => /^[^:]+:([A-Z][A-Z0-9]*-\d+)$/u.exec(item)?.[1]);
  } else if (explicitMembers) {
    if (!explicitMembers.length || explicitMembers.some(key => !/^[A-Z][A-Z0-9]*-\d+$/.test(key)))
      throw new Error('Blocked by requires the approved package Issue set');
    members = explicitMembers;
  } else {
    if (blockers.length) throw new Error('Blocked by requires issues= in mono-package: start or packageIssues in issue-context.json');
    return null;
  }
  const inMembers = key => members.some(member => sameIssueNumber(member, key));
  if (blockers.length && (!inMembers(issue) || members.some(key => !key))) throw new Error('Blocked by requires the approved package Issue set');
  const chain = [...new Set(blockers.filter(inMembers))];
  if (!chain.length) return null;
  return chain.map(key => {
    if (sameIssueNumber(key, issue)) throw new Error('a chain cannot depend on itself');
    const directory = predecessorDir(path.join(source, 'predecessors'), key);
    const mergeFile = directory && path.join(directory, 'merge.json');
    const json = directory && path.join(directory, 'code-report.json');
    const markdown = directory && path.join(directory, 'code-report.md');
    const reportFile = json && fs.existsSync(json) ? json : markdown;
    if (!directory || !fs.existsSync(reportFile) || !fs.existsSync(mergeFile)) throw new Error(`blocked: нет отчёта предшественницы ${key}`);
    const mergeRaw = fs.readFileSync(mergeFile, 'utf8');
    const merge = JSON.parse(mergeRaw);
    if (!sameIssueNumber(merge.issue, key) || !/^[a-f0-9]{40}$/.test(merge.mergeCommit ?? '')) throw new Error(`invalid predecessor ${key}`);
    if (merge.repo !== undefined && !validRepoSlug(merge.repo)) throw new Error(`${key}: invalid predecessor repo ${JSON.stringify(merge.repo)}`);
    return { key, directory, mergeFile, reportFile, json, merge, mergeRaw };
  });
}

// Verify cross-repo predecessor merges before acquiring any attempt lock so locked sections stay network-free.
export function verifyExternalChainPredecessors(source, issue, approval, worktree, options = {}) {
  const entries = resolveChainEntries(source, issue, approval);
  const verified = new Set();
  if (!entries) return verified;
  const hasRepoField = entries.some(({ merge }) => merge.repo !== undefined);
  const currentRepo = hasRepoField ? resolveCurrentRepo(worktree, options.currentRepo) : null;
  const readGhJson = options.ghJson ?? defaultGhJson;
  for (const { key, merge } of entries) {
    if (merge.repo === undefined) continue;
    if (currentRepo && merge.repo.toLowerCase() === currentRepo.toLowerCase()) continue;
    const remoteKey = `${merge.repo.toLowerCase()}@${merge.mergeCommit}`;
    if (!verified.has(remoteKey)) {
      verifyRemotePredecessorCommit(key, merge.repo, merge.mergeCommit, readGhJson);
      verified.add(remoteKey);
    }
  }
  return verified;
}

// Relations are normalized from Linear, membership from the approved start's
// literal issues= token (or issue-context packageIssues for a direct Idea start).
// A cross-package blocker is scheduling, not a chain.
export function copyChainSnapshot(source, target, issue, approval, worktree, base, options = {}) {
  const entries = resolveChainEntries(source, issue, approval);
  if (!entries) return null;
  const hasRepoField = entries.some(({ merge }) => merge.repo !== undefined);
  const currentRepo = hasRepoField ? resolveCurrentRepo(worktree, options.currentRepo) : null;
  const readGhJson = options.ghJson ?? defaultGhJson;
  const verified = options.verifiedRemoteCommits;
  const predecessors = entries.map(({ key, directory, mergeFile, reportFile, json, merge, mergeRaw }) => {
    const rawBody = fs.readFileSync(reportFile, 'utf8');
    const isOtherRepo = merge.repo !== undefined && (!currentRepo || merge.repo.toLowerCase() !== currentRepo.toLowerCase());
    if (isOtherRepo) {
      const remoteKey = `${merge.repo.toLowerCase()}@${merge.mergeCommit}`;
      if (!verified?.has(remoteKey)) {
        if (options.allowNetwork === false) throw new Error(`${key}: cannot verify predecessor merge in ${merge.repo}: network verification not allowed under lock`);
        verifyRemotePredecessorCommit(key, merge.repo, merge.mergeCommit, readGhJson);
      }
    } else {
      try { execFileSync('git', ['-C', worktree, 'merge-base', '--is-ancestor', merge.mergeCommit, base], { stdio: 'pipe' }); }
      catch { throw new Error(`${key}: predecessor merge is not on dispatch main`); }
    }
    let report = null;
    if (reportFile === json && rawBody.trim()) {
      try {
        const parsed = JSON.parse(rawBody);
        if (isPlainObject(parsed) && REPORT_MARKER_KEYS.some(field => Object.hasOwn(parsed, field))) report = parsed;
      } catch { /* corrupt JSON falls back to raw text */ }
    }
    const okPhase = report?.phase === undefined ? !Array.isArray(report?.criteria)
      : (report.phase === 'code' && (!Array.isArray(report.criteria) || report.phase_result === 'implemented-needs-preflight')) ||
        (report.phase === 'ship' && (report.status === 'green' || report.phase_result === 'green'));
    if (report && (!sameIssueNumber(report.issue, key) || !okPhase)) throw new Error(`invalid final code report ${key}`);
    const meta = { issue: key, mergeCommit: merge.mergeCommit, ...(merge.repo ? { repo: merge.repo } : {}), legacy: !Array.isArray(report?.criteria),
      report: `predecessors/${key}/${path.basename(reportFile)}`, reportDigest: digest(rawBody) };
    return { meta, rawBody, parsed: report, directory, reportFile, mergeFile, mergeRaw };
  });
  for (const entry of predecessors) {
    const directory = path.join(target, 'predecessors', entry.meta.issue); fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, path.basename(entry.reportFile)), entry.rawBody);
    fs.writeFileSync(path.join(directory, 'merge.json'), entry.mergeRaw);
  }
  const saved = { issue, base, predecessors: predecessors.map(entry => entry.meta) };
  atomicJson(path.join(target, 'chain.json'), saved);
  return { ...saved, predecessors: predecessors.map(({ meta, rawBody, parsed }) => ({ ...meta, rawBody, parsed })) };
}

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { atomicJson, digest, readJson } from '../runtime.mjs';
import { isDirectIdeaApproval } from '../idea-gate.mjs';
import { sameIssueNumber } from '../workbench-linear.mjs';

export const PREDECESSOR_BODY_LIMIT = 16_000;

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

// Relations are normalized from Linear, membership from the approved start's
// literal issues= token (or issue-context packageIssues for a direct Idea start).
// A cross-package blocker is scheduling, not a chain.
export function copyChainSnapshot(source, target, issue, approval, worktree, base) {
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
  const predecessors = chain.map(key => {
    if (sameIssueNumber(key, issue)) throw new Error('a chain cannot depend on itself');
    const directory = predecessorDir(path.join(source, 'predecessors'), key);
    const mergeFile = directory && path.join(directory, 'merge.json');
    const json = directory && path.join(directory, 'code-report.json');
    const markdown = directory && path.join(directory, 'code-report.md');
    const reportFile = json && fs.existsSync(json) ? json : markdown;
    if (!directory || !fs.existsSync(reportFile) || !fs.existsSync(mergeFile)) throw new Error(`blocked: нет отчёта предшественницы ${key}`);
    const merge = readJson(mergeFile), rawBody = fs.readFileSync(reportFile, 'utf8');
    if (!sameIssueNumber(merge.issue, key) || !/^[a-f0-9]{40}$/.test(merge.mergeCommit ?? '')) throw new Error(`invalid predecessor ${key}`);
    try { execFileSync('git', ['-C', worktree, 'merge-base', '--is-ancestor', merge.mergeCommit, base], { stdio: 'pipe' }); }
    catch { throw new Error(`${key}: predecessor merge is not on dispatch main`); }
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
    const meta = { issue: key, mergeCommit: merge.mergeCommit, legacy: !Array.isArray(report?.criteria),
      report: `predecessors/${key}/${path.basename(reportFile)}`, reportDigest: digest(rawBody) };
    return { meta, rawBody, parsed: report, directory, reportFile, mergeFile };
  });
  for (const entry of predecessors) {
    const directory = path.join(target, 'predecessors', entry.meta.issue); fs.mkdirSync(directory, { recursive: true });
    fs.copyFileSync(entry.reportFile, path.join(directory, path.basename(entry.reportFile)));
    fs.copyFileSync(entry.mergeFile, path.join(directory, 'merge.json'));
  }
  const saved = { issue, base, predecessors: predecessors.map(entry => entry.meta) };
  atomicJson(path.join(target, 'chain.json'), saved);
  return { ...saved, predecessors: predecessors.map(({ meta, rawBody, parsed }) => ({ ...meta, rawBody, parsed })) };
}

// Releases clean, idle Linear Workbench worktrees whose HEAD is already merged into the default branch.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkBusy, readBusySnapshot } from './cleanup.mjs';
import { isOwnedCanonicalDir, isSameOrAncestorPath, requireWorkingGit, samePhysicalPath, withWorkingGitPath } from './runtime.mjs';
import { workbenchWorktreesDir } from './workbench-host.mjs';

export const MERGED_WORKTREES_BUDGET_MS = 60_000;

const SHA_RE = /^[a-f0-9]{40}$/;
const BRANCH_NAME_RE = /^(?!-)(?!.*(?:\.\.|[\s~^:?*[\\\x00-\x1f\x7f]))\S+$/;
const IN_PROGRESS_GIT_FILES = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply'];
const REBUILDABLE_DIRS = new Set([
  'node_modules', '.pnpm-store', '.yarn', 'bower_components',
  'dist', 'build', 'out', 'target', 'deriveddata', '.build', 'pods', 'carthage',
  '.next', '.nuxt', '.svelte-kit', '.astro', '.output', '.expo', '.angular',
  '.turbo', '.parcel-cache', '.cache', '.vite', '.rollup.cache', '.swc',
  'coverage', '.nyc_output', 'htmlcov',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.eggs',
  '.gradle', '.mvn', 'vendor', '.dart_tool', '.pub-cache',
  'tmp', '.tmp', 'logs',
]);
const REBUILDABLE_FILE_RE = /^(?:\.ds_store|thumbs\.db|desktop\.ini|.*\.(?:tsbuildinfo|eslintcache|stylelintcache|pyc|pyo|o|a|class|log))$/i;

class BudgetExceeded extends Error {
  constructor() { super('budget exceeded'); }
}

const oneLine = error => String(error?.message ?? error).replace(/\s+/g, ' ').trim();
const safeLstat = target => { try { return fs.lstatSync(target, { throwIfNoEntry: false }); } catch { return null; } };
const safeRealpath = target => { try { return fs.realpathSync(target); } catch { return null; } };
const isStrictlyInside = (parent, candidate) => !samePhysicalPath(parent, candidate) && isSameOrAncestorPath(parent, candidate);

function appendCleanupLog(root, row) {
  const realRoot = typeof root === 'string' && path.isAbsolute(root) ? safeRealpath(root) : null;
  if (realRoot && safeLstat(realRoot)?.isDirectory()) {
    try { fs.appendFileSync(path.join(realRoot, 'cleanup.jsonl'), `${JSON.stringify(row)}\n`, { mode: 0o600 }); } catch {}
  }
  return row;
}

function runGit(cwd, args, { timeoutMs } = {}) {
  if (timeoutMs !== undefined && timeoutMs <= 0) throw new BudgetExceeded();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  env.GIT_TERMINAL_PROMPT = '0';
  return spawnSync(
    requireWorkingGit(env, { cwd }),
    ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, env, encoding: 'utf8', ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}), maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

function gitPath(dir, flag, timeoutMs) {
  if (typeof dir !== 'string' || !dir || !safeLstat(dir)?.isDirectory()) return null;
  const res = runGit(dir, ['rev-parse', flag], { timeoutMs });
  return !res.error && res.status === 0 && res.stdout.trim() ? safeRealpath(path.resolve(dir, res.stdout.trim())) : null;
}

function githubRepoFromOrigin(originUrl) {
  if (typeof originUrl !== 'string' || !originUrl.trim()) return null;
  const match = /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(originUrl.trim().replace(/\/+$/, ''));
  return match ? match[1] : null;
}

export function parseWorktreePorcelain(stdout) {
  const records = [];
  let cur = null;
  for (const token of String(stdout ?? '').split('\0')) {
    if (token === '') { if (cur) { records.push(cur); cur = null; } continue; }
    if (token.startsWith('worktree ')) {
      if (cur) records.push(cur);
      cur = { worktree: token.slice(9), head: null, branch: null, detached: false, bare: false, locked: false, prunable: false };
    } else if (!cur) continue;
    else if (token.startsWith('HEAD ')) cur.head = token.slice(5);
    else if (token.startsWith('branch ')) {
      const ref = token.slice(7);
      cur.branch = ref.startsWith('refs/heads/') ? ref.slice(11) : ref;
    } else if (token === 'detached') cur.detached = true;
    else if (token === 'bare') cur.bare = true;
    else if (token === 'locked' || token.startsWith('locked ')) cur.locked = true;
    else if (token === 'prunable' || token.startsWith('prunable ')) cur.prunable = true;
  }
  if (cur) records.push(cur);
  return records;
}

const isRebuildableDir = seg => {
  const lower = seg.toLowerCase();
  return REBUILDABLE_DIRS.has(lower) || lower.endsWith('.egg-info');
};

export function isRebuildableIgnoredPath(rawEntry) {
  const raw = String(rawEntry ?? ''), isDir = raw.endsWith('/');
  const parts = (isDir ? raw.slice(0, -1) : raw).split('/').filter(Boolean);
  if (!parts.length) return false;
  return parts.some(isRebuildableDir) || (!isDir && REBUILDABLE_FILE_RE.test(parts.at(-1)));
}

export function findBlockedIgnoredFile(wtPath, { timeoutMs } = {}) {
  const res = runGit(wtPath, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { timeoutMs });
  if (res.error || res.status !== 0) {
    return { ok: false, reason: `ignored file check failed: ${oneLine(res.error?.message || res.stderr || `git ls-files exited ${res.status}`)}` };
  }
  for (const rawEntry of res.stdout.split('\0')) {
    if (rawEntry && !isRebuildableIgnoredPath(rawEntry)) {
      return { ok: false, reason: `ignored file: ${rawEntry.replace(/\/+$/, '')}` };
    }
  }
  return { ok: true };
}

export function selectMergedPr(pulls, { repo, defaultBranch, branch }) {
  if (!Array.isArray(pulls) || pulls.length === 0) return { ok: false, reason: 'no PR for commit' };
  const openPr = pulls.find(pr => {
    const state = String(pr?.state ?? '').toLowerCase();
    return state === 'open' || (state !== '' && state !== 'closed');
  });
  if (openPr) return { ok: false, reason: `commit belongs to open PR #${openPr.number ?? '?'}` };
  const expectedRepo = typeof repo === 'string' ? repo.toLowerCase() : '';
  const merged = pulls.filter(pr =>
    typeof pr?.merged_at === 'string' && pr.merged_at.trim() && Number.isFinite(Date.parse(pr.merged_at)) &&
    SHA_RE.test(pr?.merge_commit_sha ?? '') &&
    pr?.base?.ref === defaultBranch &&
    typeof pr?.base?.repo?.full_name === 'string' && pr.base.repo.full_name.toLowerCase() === expectedRepo,
  );
  if (merged.length === 0) return { ok: false, reason: `no merged PR to ${defaultBranch}` };
  if (branch === null) return { ok: true, prs: merged };
  const matching = merged.filter(pr =>
    pr?.head?.ref === branch &&
    typeof pr?.head?.repo?.full_name === 'string' && pr.head.repo.full_name.toLowerCase() === expectedRepo,
  );
  return matching.length
    ? { ok: true, prs: matching }
    : { ok: false, reason: `worktree branch ${branch} does not match merged PR in ${repo}` };
}

function runGhApi(args, { cwd, timeoutMs }) {
  if (timeoutMs <= 0) throw new BudgetExceeded();
  const res = spawnSync('gh', ['api', ...args], {
    cwd, env: withWorkingGitPath(process.env, { cwd }), encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error || res.status !== 0) {
    throw new Error(oneLine(res.error?.message || res.stderr || `gh api exited ${res.status}`));
  }
  return JSON.parse(res.stdout || 'null');
}

function defaultReadDefaultBranch(repo, { cwd, timeoutMs }) {
  const branch = runGhApi([`repos/${repo}`], { cwd, timeoutMs })?.default_branch;
  if (typeof branch !== 'string' || !BRANCH_NAME_RE.test(branch)) {
    throw new Error('GitHub repository response missing valid default_branch');
  }
  return branch;
}

function defaultReadPulls(repo, sha, { cwd, timeoutMs }) {
  const parsed = runGhApi(['--paginate', '--slurp', `repos/${repo}/commits/${sha}/pulls`], { cwd, timeoutMs });
  if (!Array.isArray(parsed)) throw new Error('unexpected GitHub pulls response');
  return parsed.length > 0 && Array.isArray(parsed[0]) ? parsed.flat() : parsed;
}

function readHeadAndBranch(wtPath, timeoutMs) {
  const headRes = runGit(wtPath, ['rev-parse', '--verify', '--quiet', 'HEAD'], { timeoutMs });
  const head = headRes.stdout?.trim() ?? '';
  if (headRes.error || headRes.status !== 0 || !SHA_RE.test(head)) return { ok: false, reason: 'worktree HEAD unavailable' };
  const symRes = runGit(wtPath, ['symbolic-ref', '--quiet', 'HEAD'], { timeoutMs });
  if (!symRes.error && symRes.status === 0) {
    const ref = symRes.stdout.trim();
    return ref.startsWith('refs/heads/') ? { ok: true, head, branch: ref.slice(11) } : { ok: false, reason: `unexpected symbolic HEAD ${ref}` };
  }
  return !symRes.error && symRes.status === 1 ? { ok: true, head, branch: null } : { ok: false, reason: 'unable to read worktree branch' };
}

function readWorktreeState(wtPath, targetRef, ensureBudget) {
  const gitDir = gitPath(wtPath, '--git-dir', ensureBudget());
  if (!gitDir) return { ok: false, reason: 'git metadata unavailable' };
  if (IN_PROGRESS_GIT_FILES.some(name => safeLstat(path.join(gitDir, name)) != null)) {
    return { ok: false, reason: 'git operation in progress' };
  }
  const hb = readHeadAndBranch(wtPath, ensureBudget());
  if (!hb.ok) return hb;
  const { head, branch } = hb;
  const ancRes = runGit(wtPath, ['merge-base', '--is-ancestor', head, targetRef], { timeoutMs: ensureBudget() });
  if (!ancRes.error && ancRes.status === 0) return { ok: true, alreadyInTarget: true, head, branch, gitDir };
  if (ancRes.error || ancRes.status !== 1) return { ok: false, reason: 'unable to compare HEAD with default branch', head, branch };
  const statusRes = runGit(wtPath, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'], { timeoutMs: ensureBudget() });
  if (statusRes.error || statusRes.status !== 0) {
    return { ok: false, reason: `git status failed: ${oneLine(statusRes.error?.message || statusRes.stderr || statusRes.status)}`, head, branch };
  }
  if (statusRes.stdout.length > 0) return { ok: false, reason: 'dirty working tree', head, branch };
  const idxRes = runGit(wtPath, ['ls-files', '-v', '-z'], { timeoutMs: ensureBudget() });
  if (idxRes.error || idxRes.status !== 0) {
    return { ok: false, reason: `git ls-files -v failed: ${oneLine(idxRes.error?.message || idxRes.stderr || idxRes.status)}`, head, branch };
  }
  for (const entry of idxRes.stdout.split('\0')) {
    if (entry && !entry.startsWith('H ')) {
      return { ok: false, reason: `index has assume-unchanged or skip-worktree entry: ${entry.slice(2)}`, head, branch };
    }
  }
  const ignored = findBlockedIgnoredFile(wtPath, { timeoutMs: ensureBudget() });
  return ignored.ok ? { ok: true, alreadyInTarget: false, head, branch, gitDir } : { ok: false, reason: ignored.reason, head, branch };
}

const isCleanStatus = (wtPath, timeoutMs) => {
  const r = runGit(wtPath, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'], { timeoutMs });
  return !r.error && r.status === 0 && r.stdout.length === 0;
};

function readOurSwitchReflog(wtPath, gitDir, targetSha, targetRef) {
  const shortRef = targetRef.replace(/^refs\/remotes\//, '');
  const matchFrom = msg => {
    const m = /^checkout: moving from (.+?) to (.+)$/.exec(msg);
    return m && [targetRef, shortRef, targetSha].includes(m[2]) ? m[1] : null;
  };
  try {
    const lines = fs.readFileSync(path.join(gitDir, 'logs', 'HEAD'), 'utf8').split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = /^([a-f0-9]{40}) ([a-f0-9]{40}) [^\t]+\t(.*)$/.exec(lines[i]);
      const fromRef = m && m[2] === targetSha ? matchFrom(m[3]) : null;
      if (fromRef) return { oldSha: m[1], newSha: m[2], fromRef };
    }
  } catch {}
  const logRes = runGit(wtPath, ['log', '-g', '-n', '10', '--format=%H%x00%gs', 'HEAD'], { timeoutMs: 5_000 });
  if (logRes.error || logRes.status !== 0) return null;
  const entries = logRes.stdout.split(/\r?\n/).filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const [newSha = '', msg = ''] = entries[i].split('\0');
    const fromRef = newSha === targetSha ? matchFrom(msg.trim()) : null;
    if (!fromRef) continue;
    const prev = runGit(wtPath, ['rev-parse', '--verify', '--quiet', `HEAD@{${i + 1}}`], { timeoutMs: 5_000 });
    if (!prev.error && prev.status === 0 && SHA_RE.test(prev.stdout.trim())) return { oldSha: prev.stdout.trim(), newSha, fromRef };
  }
  return null;
}

function safeRestoreHead(wtPath, targetSha, reflog, fallback) {
  const cur = readHeadAndBranch(wtPath, 5_000);
  if (!cur.ok || cur.branch !== null || cur.head !== targetSha) return { ok: false, reason: 'HEAD already changed by another process' };
  if (!isCleanStatus(wtPath, 5_000)) return { ok: false, reason: 'working tree not clean' };
  const oldSha = reflog?.oldSha, fromRef = reflog?.fromRef;
  if (fromRef && !SHA_RE.test(fromRef) && SHA_RE.test(oldSha ?? '')) {
    const b = runGit(wtPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${fromRef}`], { timeoutMs: 5_000 });
    if (!b.error && b.status === 0 && b.stdout.trim() === oldSha) {
      const sw = runGit(wtPath, ['switch', '--no-overwrite-ignore', fromRef], { timeoutMs: 10_000 });
      if (!sw.error && sw.status === 0) return { ok: true, reason: 'restored' };
    }
  }
  const sw = runGit(wtPath, ['switch', '--detach', '--no-overwrite-ignore', SHA_RE.test(oldSha ?? '') ? oldSha : fallback.head], { timeoutMs: 10_000 });
  return sw.error || sw.status !== 0 ? { ok: false, reason: 'restore failed' } : { ok: true, reason: 'restored' };
}

export function releaseMergedWorktrees({
  root,
  repo,
  worktree,
  issue = null,
  cwd = process.cwd(),
  budgetMs = MERGED_WORKTREES_BUDGET_MS,
  now = Date.now,
  worktreesDir,
  readDefaultBranch,
  readBusy = readBusySnapshot,
  readPulls,
} = {}) {
  const rows = [];
  const log = ({ path: wtPath = null, head = null, branch = null, pr = null, target = null, action, reason }) => {
    const row = {
      at: new Date(now()).toISOString(),
      kind: 'worktree',
      issue: issue ?? null,
      path: wtPath,
      ...(head ? { head } : {}),
      ...(branch !== null ? { branch } : {}),
      ...(pr !== null ? { pr } : {}),
      ...(target ? { target } : {}),
      action,
      reason,
    };
    rows.push(appendCleanupLog(root, row));
    return row;
  };
  const keep = (wtPath, reason, extra = {}) => log({ path: wtPath, action: 'keep', reason, ...extra });

  try {
    if (typeof worktree !== 'string' || !path.isAbsolute(worktree) || typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
      return rows;
    }
    const deadline = now() + budgetMs;
    const ensureBudget = () => {
      const left = deadline - now();
      if (left <= 0) throw new BudgetExceeded();
      return left;
    };

    const wbDir = worktreesDir ?? workbenchWorktreesDir();
    const wbStat = safeLstat(wbDir);
    if (!wbStat || wbStat.isSymbolicLink() || !wbStat.isDirectory()) return rows;
    const realWbRoot = safeRealpath(wbDir);
    if (!realWbRoot || !isOwnedCanonicalDir(realWbRoot)) return rows;

    const realWorktree = safeRealpath(worktree);
    if (!realWorktree || !safeLstat(realWorktree)?.isDirectory()) return rows;

    const callerCommonDir = gitPath(realWorktree, '--git-common-dir', ensureBudget());
    if (!callerCommonDir) return rows;

    const listRes = runGit(realWorktree, ['worktree', 'list', '--porcelain', '-z'], { timeoutMs: ensureBudget() });
    if (listRes.error || listRes.status !== 0) return rows;

    const excluded = [realWorktree, gitPath(realWorktree, '--show-toplevel', ensureBudget()), safeRealpath(cwd), gitPath(cwd, '--show-toplevel', ensureBudget())].filter(Boolean);
    const isExcluded = wt => excluded.some(ex => samePhysicalPath(wt, ex) || isSameOrAncestorPath(wt, ex));

    const candidates = [];
    for (const entry of parseWorktreePorcelain(listRes.stdout)) {
      if (entry.bare || entry.prunable || !entry.worktree) continue;
      const st = safeLstat(entry.worktree);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      const realWt = safeRealpath(entry.worktree);
      if (!realWt || !isOwnedCanonicalDir(realWt) || !isStrictlyInside(realWbRoot, realWt) || isExcluded(realWt)) continue;
      if (entry.locked) { keep(realWt, 'worktree is locked', { head: entry.head, branch: entry.branch }); continue; }
      candidates.push({ rawPath: entry.worktree, path: realWt });
    }
    if (candidates.length === 0) return rows;

    const originRes = runGit(realWorktree, ['remote', 'get-url', 'origin'], { timeoutMs: ensureBudget() });
    const originUrl = !originRes.error && originRes.status === 0 ? originRes.stdout.trim() : '';
    if (!originUrl) { keep(realWorktree, 'origin remote unavailable'); return rows; }
    const originRepo = githubRepoFromOrigin(originUrl);
    if (originRepo && originRepo.toLowerCase() !== repo.toLowerCase()) {
      keep(realWorktree, `origin repository ${originRepo} does not match ${repo}`);
      return rows;
    }

    const fetchDefaultBranch = readDefaultBranch ?? (timeoutMs => defaultReadDefaultBranch(repo, { cwd: realWorktree, timeoutMs }));
    let defaultBranch;
    try {
      defaultBranch = fetchDefaultBranch(ensureBudget());
      if (typeof defaultBranch !== 'string' || !BRANCH_NAME_RE.test(defaultBranch)) throw new Error('invalid default_branch');
    } catch (error) {
      if (error instanceof BudgetExceeded) throw error;
      keep(realWorktree, `default branch unavailable from GitHub: ${oneLine(error)}`);
      return rows;
    }

    const fetchRes = runGit(realWorktree, ['fetch', '--no-tags', 'origin', `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`], { timeoutMs: ensureBudget() });
    if (fetchRes.error || fetchRes.status !== 0) {
      keep(realWorktree, `fetch origin/${defaultBranch} failed: ${oneLine(fetchRes.error?.message || fetchRes.stderr || `git fetch exited ${fetchRes.status}`)}`);
      return rows;
    }
    const targetRef = `refs/remotes/origin/${defaultBranch}`;
    const targetRes = runGit(realWorktree, ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`], { timeoutMs: ensureBudget() });
    const targetSha = targetRes.stdout?.trim() ?? '';
    if (targetRes.error || targetRes.status !== 0 || !SHA_RE.test(targetSha)) {
      keep(realWorktree, `origin/${defaultBranch} unavailable`);
      return rows;
    }

    const fetchPulls = readPulls ?? ((sha, timeoutMs) => defaultReadPulls(repo, sha, { cwd: realWorktree, timeoutMs }));
    const pullsCache = new Map();
    candidates.sort((a, b) => a.path.localeCompare(b.path));

    for (const { rawPath, path: realWt } of candidates) {
      let meta = {};
      try {
        ensureBudget();
        const sameCommon = () => {
          const wtCommon = gitPath(realWt, '--git-common-dir', ensureBudget());
          return Boolean(wtCommon && samePhysicalPath(callerCommonDir, wtCommon));
        };
        if (!sameCommon()) { keep(realWt, 'worktree belongs to another repository (git-common-dir mismatch)'); continue; }

        const state1 = readWorktreeState(realWt, targetRef, ensureBudget);
        meta = { head: state1.head ?? null, branch: state1.branch ?? null };
        if (!state1.ok) { keep(realWt, state1.reason, meta); continue; }
        if (state1.alreadyInTarget) continue;

        const pulls = pullsCache.has(state1.head)
          ? pullsCache.get(state1.head)
          : (() => { const res = fetchPulls(state1.head, ensureBudget()); pullsCache.set(state1.head, res); return res; })();
        const prCheck = selectMergedPr(pulls, { repo, defaultBranch, branch: state1.branch });
        if (!prCheck.ok) { keep(realWt, prCheck.reason, meta); continue; }

        const matchedPr = prCheck.prs.find(pr => {
          const r = runGit(realWt, ['merge-base', '--is-ancestor', pr.merge_commit_sha, targetRef], { timeoutMs: ensureBudget() });
          return !r.error && r.status === 0;
        });
        if (!matchedPr) {
          const num = prCheck.prs[0]?.number ?? null;
          keep(realWt, `PR #${num ?? '?'} merge commit is not in origin/${defaultBranch}`, { ...meta, pr: num });
          continue;
        }
        meta = { ...meta, pr: matchedPr.number ?? null };

        // Re-verify path, repo identity, cleanliness, HEAD/branch, then busy immediately before switch.
        ensureBudget();
        if (safeRealpath(wbDir) !== realWbRoot || safeRealpath(rawPath) !== realWt ||
            !isOwnedCanonicalDir(realWt) || !isStrictlyInside(realWbRoot, realWt)) {
          keep(realWt, 'worktree path changed before switch', meta); continue;
        }
        if (!sameCommon()) { keep(realWt, 'worktree belongs to another repository (git-common-dir mismatch)', meta); continue; }
        const state2 = readWorktreeState(realWt, targetRef, ensureBudget);
        if (!state2.ok) { keep(realWt, state2.reason, { ...meta, head: state2.head ?? state1.head, branch: state2.branch ?? state1.branch }); continue; }
        if (state2.alreadyInTarget) continue;
        if (state2.head !== state1.head || state2.branch !== state1.branch) {
          keep(realWt, 'worktree HEAD or branch changed before switch', { ...meta, head: state2.head, branch: state2.branch }); continue;
        }

        const busyCheck = checkBusy(realWt, readBusy({ timeoutMs: ensureBudget() }), 'worktree');
        if (!busyCheck.ok) { keep(realWt, busyCheck.reason, meta); continue; }

        const hbFinal = readHeadAndBranch(realWt, ensureBudget());
        if (!hbFinal.ok || hbFinal.head !== state1.head || hbFinal.branch !== state1.branch) {
          keep(realWt, 'worktree HEAD or branch changed before switch', { ...meta, head: hbFinal.head ?? state2.head, branch: hbFinal.branch ?? state2.branch }); continue;
        }
        if (!isCleanStatus(realWt, ensureBudget())) { keep(realWt, 'dirty working tree', meta); continue; }

        const sw = runGit(realWt, ['-c', 'core.logAllRefUpdates=always', 'switch', '--detach', '--no-overwrite-ignore', targetRef], { timeoutMs: ensureBudget() });
        if (sw.error || sw.status !== 0) {
          keep(realWt, `switch failed: ${oneLine(sw.error?.message || sw.stderr || `git switch exited ${sw.status}`)}`, meta);
          continue;
        }

        const curAfter = readHeadAndBranch(realWt, 5_000);
        if (!curAfter.ok || curAfter.branch !== null || curAfter.head !== targetSha) {
          keep(realWt, 'HEAD changed by another process after switch', { ...meta, head: curAfter.head ?? targetSha, branch: curAfter.branch ?? null });
          continue;
        }
        const reflog = readOurSwitchReflog(realWt, state2.gitDir, targetSha, targetRef);
        if (!reflog || reflog.oldSha !== state1.head) {
          const r = safeRestoreHead(realWt, targetSha, reflog, state2);
          keep(realWt, `HEAD changed during switch (reflog old=${reflog?.oldSha ?? 'unknown'}, expected=${state1.head}); ${r.reason}`, { ...meta, head: reflog?.oldSha ?? state2.head });
          continue;
        }
        if (!isCleanStatus(realWt, 5_000)) { keep(realWt, 'working tree became dirty after switch', { ...meta, head: targetSha }); continue; }
        const postBusy = checkBusy(realWt, readBusy({ timeoutMs: Math.max(0, deadline - now()) }), 'worktree');
        if (!postBusy.ok) {
          const r = safeRestoreHead(realWt, targetSha, reflog, state2);
          keep(realWt, `${postBusy.reason} after switch; ${r.reason}`, { ...meta, head: r.ok ? state1.head : targetSha });
          continue;
        }

        log({ path: realWt, ...meta, target: targetSha, action: 'release', reason: `merged PR #${matchedPr.number ?? '?'} to ${defaultBranch}` });
      } catch (error) {
        if (error instanceof BudgetExceeded) { keep(realWt, 'budget exceeded', meta); break; }
        keep(realWt, `error: ${oneLine(error)}`, meta);
      }
    }
    return rows;
  } catch (error) {
    keep(null, error instanceof BudgetExceeded ? 'budget exceeded' : `error: ${oneLine(error)}`);
    return rows;
  }
}

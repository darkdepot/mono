// Releases clean, idle Linear Workbench worktrees whose HEAD is already merged into the default branch.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkBusy, readBusySnapshot } from './cleanup.mjs';
import { isOwnedCanonicalDir, isSameOrAncestorPath, requireWorkingGit, samePhysicalPath, withWorkingGitPath } from './runtime.mjs';
import { workbenchWorktreesDir } from './workbench-host.mjs';

export const MERGED_WORKTREES_BUDGET_MS = 60_000;

const SHA_RE = /^[a-f0-9]{40}$/;
const IN_PROGRESS_GIT_FILES = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply'];
const BUILD_DEP_DIRS = new Set([
  'node_modules', '.pnpm-store', '.yarn', 'bower_components',
  'dist', 'build', 'out', 'target', 'deriveddata', '.build', 'pods', 'carthage',
  '.next', '.nuxt', '.svelte-kit', '.astro', '.output', '.expo', '.angular',
  '.turbo', '.parcel-cache', '.cache', '.vite', '.rollup.cache', '.swc',
  'coverage', '.nyc_output', 'htmlcov',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.eggs',
  '.gradle', '.mvn', 'vendor', '.dart_tool', '.pub-cache',
  'tmp', '.tmp', 'logs',
]);
const SECRET_DIR_RE = /^(?:\.?secrets?|certs?|keys?|credentials?|\.ssh|\.gnupg|\.aws)$/i;
const SECRET_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|crt|cer|der|p8|mobileprovision|gpg|asc|age|secrets?|tfvars)$/i;
const SECRET_BASE_RE = /^(?:\.env(?:rc)?(?:\..+)?|.+\.env|\.(?:npmrc|pypirc|netrc|htpasswd|pgpass|my\.cnf|boto|dockercfg|dockerconfigjson|git-credentials)|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|kubeconfig|mono\.choices\.json|google-services\.json|googleservice-info\.plist|authkey_[^/]+\.p8|local\.(?:settings\.json|properties|json|ya?ml|toml|ini|conf|cfg)|(?:settings|config)\.local\.[^/]+|.+\.local\.(?:json|ya?ml|toml|ini|conf|cfg|properties|js|mjs|cjs|ts)|appsettings\.[^/]+\.json|application-local\.[^/]+|(?:config|settings)\.(?:json|ya?ml|toml|ini|conf|cfg)|.*(?:secret|credential|apikey|api[_-]key|token|keystore|service[-_]?account).*)$/i;
const NOISE_FILE_RE = /\.(?:log|tsbuildinfo|map|pyc|pyo|swp|swo|o|a|so|dylib|dll|class)$/i;

const oneLine = error => String(error?.message ?? error).replace(/\s+/g, ' ').trim();
const safeLstat = target => { try { return fs.lstatSync(target, { throwIfNoEntry: false }); } catch { return null; } };
const safeRealpath = target => { try { return fs.realpathSync(target); } catch { return null; } };

function isStrictlyInside(parent, candidate) {
  return !samePhysicalPath(parent, candidate) && isSameOrAncestorPath(parent, candidate);
}

function appendCleanupLog(root, row) {
  if (typeof root === 'string' && path.isAbsolute(root) && safeLstat(root)?.isDirectory()) {
    try { fs.appendFileSync(path.join(root, 'cleanup.jsonl'), `${JSON.stringify(row)}\n`, { mode: 0o600 }); } catch {}
  }
  return row;
}

function runGit(cwd, args, { timeoutMs = 15_000 } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  env.GIT_TERMINAL_PROMPT = '0';
  return spawnSync(
    requireWorkingGit(env, { cwd }),
    ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, env, encoding: 'utf8', timeout: Math.max(1_000, timeoutMs), maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

function gitToplevel(dir, timeoutMs = 10_000) {
  if (typeof dir !== 'string' || !dir || !safeLstat(dir)?.isDirectory()) return null;
  const res = runGit(dir, ['rev-parse', '--show-toplevel'], { timeoutMs });
  if (res.error || res.status !== 0) return null;
  return safeRealpath(res.stdout.trim());
}

function githubRepoFromOrigin(originUrl) {
  if (typeof originUrl !== 'string' || !originUrl.trim()) return null;
  const trimmed = originUrl.trim().replace(/\/+$/, '');
  const match = /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(trimmed);
  return match ? match[1] : null;
}

export function parseWorktreePorcelain(stdout) {
  const records = [];
  let current = null;
  for (const token of String(stdout ?? '').split('\0')) {
    if (token === '') {
      if (current) { records.push(current); current = null; }
      continue;
    }
    if (token.startsWith('worktree ')) {
      if (current) records.push(current);
      current = { worktree: token.slice('worktree '.length), head: null, branch: null, detached: false, bare: false, locked: false, prunable: false };
    } else if (!current) {
      continue;
    } else if (token.startsWith('HEAD ')) {
      current.head = token.slice('HEAD '.length);
    } else if (token.startsWith('branch ')) {
      const ref = token.slice('branch '.length);
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    } else if (token === 'detached') {
      current.detached = true;
    } else if (token === 'bare') {
      current.bare = true;
    } else if (token === 'locked' || token.startsWith('locked ')) {
      current.locked = true;
    } else if (token === 'prunable' || token.startsWith('prunable ')) {
      current.prunable = true;
    }
  }
  if (current) records.push(current);
  return records;
}

function isBuildOrDepSegment(segment) {
  const lower = segment.toLowerCase();
  return BUILD_DEP_DIRS.has(lower) || lower.endsWith('.egg-info');
}

export function isSuspiciousIgnoredPath(relPosixPath) {
  const parts = String(relPosixPath ?? '').split('/').filter(Boolean);
  if (!parts.length || parts.some(isBuildOrDepSegment)) return false;
  const base = parts.at(-1);
  if (base === '.DS_Store' || NOISE_FILE_RE.test(base)) return false;
  if (SECRET_BASE_RE.test(base) || SECRET_EXT_RE.test(base)) return true;
  return parts.slice(0, -1).some(segment => SECRET_DIR_RE.test(segment));
}

function findSuspiciousInDir(wtPath, relDir) {
  const stack = [{ abs: path.join(wtPath, relDir), rel: relDir.replace(/\/+$/, ''), depth: 0 }];
  let visited = 0;
  while (stack.length && visited < 500) {
    const { abs, rel, depth } = stack.pop();
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); }
    catch { return rel; } // fail closed if an ignored non-build dir is unreadable
    for (const entry of entries) {
      visited += 1;
      if (visited > 500) break;
      const childRel = `${rel}/${entry.name}`;
      if (isBuildOrDepSegment(entry.name)) continue;
      if (entry.isDirectory()) {
        if (depth < 6) stack.push({ abs: path.join(abs, entry.name), rel: childRel, depth: depth + 1 });
      } else if (isSuspiciousIgnoredPath(childRel)) {
        return childRel;
      }
    }
  }
  return null;
}

function isTrackedInRef(wtPath, targetRef, relPosixPath, timeoutMs) {
  const res = runGit(wtPath, ['ls-tree', '--name-only', targetRef, '--', relPosixPath], { timeoutMs });
  return !res.error && res.status === 0 && res.stdout.trim().length > 0;
}

export function findSuspiciousIgnoredFile(wtPath, targetRef, { timeoutMs = 15_000 } = {}) {
  const res = runGit(wtPath, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { timeoutMs });
  if (res.error || res.status !== 0) {
    return { ok: false, reason: `ignored file check failed: ${oneLine(res.error?.message || res.stderr || `git ls-files exited ${res.status}`)}` };
  }
  for (const rawEntry of res.stdout.split('\0')) {
    if (!rawEntry) continue;
    const isDir = rawEntry.endsWith('/');
    const rel = isDir ? rawEntry.slice(0, -1) : rawEntry;
    const parts = rel.split('/').filter(Boolean);
    if (!parts.length || parts.some(isBuildOrDepSegment)) continue;
    if (isDir) {
      const hit = findSuspiciousInDir(wtPath, rel);
      if (hit && !isTrackedInRef(wtPath, targetRef, hit, timeoutMs)) {
        return { ok: false, reason: `ignored config/key file: ${hit}` };
      }
    } else if (isSuspiciousIgnoredPath(rel) && !isTrackedInRef(wtPath, targetRef, rel, timeoutMs)) {
      return { ok: false, reason: `ignored config/key file: ${rel}` };
    }
  }
  return { ok: true };
}

export function selectMergedPr(pulls, { repo, defaultBranch, branch }) {
  if (!Array.isArray(pulls) || pulls.length === 0) {
    return { ok: false, reason: 'no PR for commit' };
  }
  const openPr = pulls.find(pr => {
    const state = String(pr?.state ?? '').toLowerCase();
    return state === 'open' || (state !== '' && state !== 'closed');
  });
  if (openPr) {
    return { ok: false, reason: `commit belongs to open PR #${openPr.number ?? '?'}` };
  }
  const expectedRepo = typeof repo === 'string' ? repo.toLowerCase() : null;
  const mergedToDefault = pulls.filter(pr => {
    if (typeof pr?.merged_at !== 'string' || !pr.merged_at.trim() || !Number.isFinite(Date.parse(pr.merged_at))) return false;
    if (pr?.base?.ref !== defaultBranch) return false;
    const baseRepo = pr?.base?.repo?.full_name;
    if (expectedRepo && typeof baseRepo === 'string' && baseRepo.toLowerCase() !== expectedRepo) return false;
    return true;
  });
  if (mergedToDefault.length === 0) {
    return { ok: false, reason: `no merged PR to ${defaultBranch}` };
  }
  if (branch === null) {
    return { ok: true, pr: mergedToDefault[0] };
  }
  const matchingBranch = mergedToDefault.find(pr => pr?.head?.ref === branch);
  if (!matchingBranch) {
    return { ok: false, reason: `worktree branch ${branch} does not match merged PR` };
  }
  return { ok: true, pr: matchingBranch };
}

function defaultReadPulls(repo, sha, { cwd, timeoutMs }) {
  const env = withWorkingGitPath(process.env, { cwd });
  const res = spawnSync('gh', ['api', '--paginate', '--slurp', `repos/${repo}/commits/${sha}/pulls`], {
    cwd, env, encoding: 'utf8', timeout: Math.max(1_000, timeoutMs), maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error || res.status !== 0) {
    throw new Error(oneLine(res.error?.message || res.stderr || `gh api exited ${res.status}`));
  }
  const parsed = JSON.parse(res.stdout || '[]');
  if (!Array.isArray(parsed)) throw new Error('unexpected GitHub pulls response');
  return parsed.length > 0 && Array.isArray(parsed[0]) ? parsed.flat() : parsed;
}

function resolveDefaultBranch(repoDir, fallbackBranch, timeoutMs) {
  const sym = runGit(repoDir, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], { timeoutMs });
  if (!sym.error && sym.status === 0) {
    const ref = sym.stdout.trim();
    if (ref.startsWith('refs/remotes/origin/')) return ref.slice('refs/remotes/origin/'.length);
  }
  const hasRef = name => {
    const r = runGit(repoDir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}^{commit}`], { timeoutMs });
    return !r.error && r.status === 0 && SHA_RE.test(r.stdout.trim());
  };
  if (hasRef('main')) return 'main';
  if (typeof fallbackBranch === 'string' && fallbackBranch && !fallbackBranch.startsWith('-') && !/\s/.test(fallbackBranch)) {
    return fallbackBranch;
  }
  return 'main';
}

function readWorktreeState(wtPath, targetRef, timeoutMs) {
  const gitDirRes = runGit(wtPath, ['rev-parse', '--git-dir'], { timeoutMs });
  if (gitDirRes.error || gitDirRes.status !== 0 || !gitDirRes.stdout.trim()) {
    return { ok: false, reason: 'git metadata unavailable' };
  }
  const gitDir = path.resolve(wtPath, gitDirRes.stdout.trim());
  if (IN_PROGRESS_GIT_FILES.some(name => safeLstat(path.join(gitDir, name)) != null)) {
    return { ok: false, reason: 'git operation in progress' };
  }
  const headRes = runGit(wtPath, ['rev-parse', '--verify', '--quiet', 'HEAD'], { timeoutMs });
  const head = headRes.stdout?.trim() ?? '';
  if (headRes.error || headRes.status !== 0 || !SHA_RE.test(head)) {
    return { ok: false, reason: 'worktree HEAD unavailable' };
  }
  const symRes = runGit(wtPath, ['symbolic-ref', '--quiet', 'HEAD'], { timeoutMs });
  let branch = null;
  if (!symRes.error && symRes.status === 0) {
    const ref = symRes.stdout.trim();
    if (!ref.startsWith('refs/heads/')) return { ok: false, reason: `unexpected symbolic HEAD ${ref}` };
    branch = ref.slice('refs/heads/'.length);
  } else if (symRes.error || symRes.status !== 1) {
    return { ok: false, reason: 'unable to read worktree branch' };
  }
  const ancRes = runGit(wtPath, ['merge-base', '--is-ancestor', head, targetRef], { timeoutMs });
  if (!ancRes.error && ancRes.status === 0) {
    return { ok: true, alreadyInTarget: true, head, branch };
  }
  if (ancRes.error || ancRes.status !== 1) {
    return { ok: false, reason: 'unable to compare HEAD with default branch' };
  }
  const statusRes = runGit(wtPath, ['status', '--porcelain', '--untracked-files=all'], { timeoutMs });
  if (statusRes.error || statusRes.status !== 0) {
    return { ok: false, reason: `git status failed: ${oneLine(statusRes.error?.message || statusRes.stderr || statusRes.status)}` };
  }
  if (statusRes.stdout.length > 0) {
    return { ok: false, reason: 'dirty working tree', head, branch };
  }
  const ignored = findSuspiciousIgnoredFile(wtPath, targetRef, { timeoutMs });
  if (!ignored.ok) {
    return { ok: false, reason: ignored.reason, head, branch };
  }
  return { ok: true, alreadyInTarget: false, head, branch };
}

export function releaseMergedWorktrees({
  root,
  repo,
  worktree,
  issue = null,
  defaultBranch: fallbackBranch = 'main',
  cwd = process.cwd(),
  budgetMs = MERGED_WORKTREES_BUDGET_MS,
  now = Date.now,
  worktreesDir,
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

  try {
    if (typeof worktree !== 'string' || !path.isAbsolute(worktree) || typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
      return rows;
    }
    const deadline = now() + budgetMs;
    const rem = (cap = 20_000) => Math.max(1_000, Math.min(cap, deadline - now()));

    const wbDir = worktreesDir ?? workbenchWorktreesDir();
    const wbStat = safeLstat(wbDir);
    if (!wbStat || wbStat.isSymbolicLink() || !wbStat.isDirectory()) return rows;
    const realWbRoot = safeRealpath(wbDir);
    if (!realWbRoot || !isOwnedCanonicalDir(realWbRoot)) return rows;

    const realWorktree = safeRealpath(worktree);
    if (!realWorktree || !safeLstat(realWorktree)?.isDirectory()) return rows;

    const listRes = runGit(realWorktree, ['worktree', 'list', '--porcelain', '-z'], { timeoutMs: rem() });
    if (listRes.error || listRes.status !== 0) return rows;

    const excluded = [
      realWorktree,
      gitToplevel(realWorktree, rem()),
      safeRealpath(cwd),
      gitToplevel(cwd, rem()),
    ].filter(Boolean);
    const isExcluded = wt => excluded.some(ex => samePhysicalPath(wt, ex) || isSameOrAncestorPath(wt, ex));

    const candidates = [];
    for (const entry of parseWorktreePorcelain(listRes.stdout)) {
      if (entry.bare || entry.prunable || !entry.worktree) continue;
      const st = safeLstat(entry.worktree);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      const realWt = safeRealpath(entry.worktree);
      if (!realWt || !isOwnedCanonicalDir(realWt) || !isStrictlyInside(realWbRoot, realWt)) continue;
      if (isExcluded(realWt)) continue;
      if (entry.locked) {
        log({ path: realWt, head: entry.head, branch: entry.branch, action: 'keep', reason: 'worktree is locked' });
        continue;
      }
      candidates.push({ path: realWt, entry });
    }
    if (candidates.length === 0) return rows;

    const originRes = runGit(realWorktree, ['remote', 'get-url', 'origin'], { timeoutMs: rem() });
    const originUrl = !originRes.error && originRes.status === 0 ? originRes.stdout.trim() : '';
    const originRepo = githubRepoFromOrigin(originUrl);
    if (originRepo && originRepo.toLowerCase() !== repo.toLowerCase()) {
      log({ path: realWorktree, action: 'keep', reason: `origin repository ${originRepo} does not match ${repo}` });
      return rows;
    }

    const defaultBranch = resolveDefaultBranch(realWorktree, fallbackBranch, rem());
    if (originUrl && now() < deadline) {
      runGit(realWorktree, ['fetch', '--no-tags', 'origin', `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`], {
        timeoutMs: rem(15_000),
      });
    }
    const targetRef = `refs/remotes/origin/${defaultBranch}`;
    const targetRes = runGit(realWorktree, ['rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`], { timeoutMs: rem() });
    const targetSha = targetRes.stdout?.trim() ?? '';
    if (targetRes.error || targetRes.status !== 0 || !SHA_RE.test(targetSha)) {
      log({ path: realWorktree, action: 'keep', reason: `origin/${defaultBranch} unavailable` });
      return rows;
    }

    const fetchPulls = readPulls ?? ((sha, timeoutMs) => defaultReadPulls(repo, sha, { cwd: realWorktree, timeoutMs }));
    const pullsCache = new Map();
    candidates.sort((a, b) => a.path.localeCompare(b.path));

    for (const { path: realWt } of candidates) {
      if (now() >= deadline) {
        log({ path: realWt, action: 'keep', reason: 'budget exceeded' });
        break;
      }
      try {
        const state1 = readWorktreeState(realWt, targetRef, rem());
        if (!state1.ok) {
          log({ path: realWt, head: state1.head ?? null, branch: state1.branch ?? null, action: 'keep', reason: state1.reason });
          continue;
        }
        if (state1.alreadyInTarget) continue;

        if (now() >= deadline) {
          log({ path: realWt, head: state1.head, branch: state1.branch, action: 'keep', reason: 'budget exceeded' });
          break;
        }
        let pulls;
        if (pullsCache.has(state1.head)) {
          pulls = pullsCache.get(state1.head);
        } else {
          pulls = fetchPulls(state1.head, rem());
          pullsCache.set(state1.head, pulls);
        }
        const prCheck = selectMergedPr(pulls, { repo, defaultBranch, branch: state1.branch });
        if (!prCheck.ok) {
          log({ path: realWt, head: state1.head, branch: state1.branch, action: 'keep', reason: prCheck.reason });
          continue;
        }

        if (now() >= deadline) {
          log({ path: realWt, head: state1.head, branch: state1.branch, pr: prCheck.pr.number ?? null, action: 'keep', reason: 'budget exceeded' });
          break;
        }
        const busy = readBusy();
        const busyCheck = checkBusy(realWt, busy, 'worktree');
        if (!busyCheck.ok) {
          log({ path: realWt, head: state1.head, branch: state1.branch, pr: prCheck.pr.number ?? null, action: 'keep', reason: busyCheck.reason });
          continue;
        }

        if (!isOwnedCanonicalDir(realWt) || !isStrictlyInside(realWbRoot, realWt)) {
          log({ path: realWt, head: state1.head, branch: state1.branch, pr: prCheck.pr.number ?? null, action: 'keep', reason: 'worktree path changed before switch' });
          continue;
        }
        const state2 = readWorktreeState(realWt, targetRef, rem());
        if (!state2.ok) {
          log({ path: realWt, head: state2.head ?? state1.head, branch: state2.branch ?? state1.branch, pr: prCheck.pr.number ?? null, action: 'keep', reason: state2.reason });
          continue;
        }
        if (state2.alreadyInTarget) continue;
        if (state2.head !== state1.head || state2.branch !== state1.branch) {
          log({ path: realWt, head: state2.head, branch: state2.branch, pr: prCheck.pr.number ?? null, action: 'keep', reason: 'worktree HEAD or branch changed before switch' });
          continue;
        }

        const sw = runGit(realWt, ['switch', '--detach', targetRef], { timeoutMs: rem() });
        if (sw.error || sw.status !== 0) {
          log({
            path: realWt,
            head: state2.head,
            branch: state2.branch,
            pr: prCheck.pr.number ?? null,
            action: 'keep',
            reason: `switch failed: ${oneLine(sw.error?.message || sw.stderr || `git switch exited ${sw.status}`)}`,
          });
          continue;
        }
        log({
          path: realWt,
          head: state2.head,
          branch: state2.branch,
          pr: prCheck.pr.number ?? null,
          target: targetSha,
          action: 'release',
          reason: `merged PR #${prCheck.pr.number ?? '?'} to ${defaultBranch}`,
        });
      } catch (error) {
        log({ path: realWt, action: 'keep', reason: `error: ${oneLine(error)}` });
      }
    }
    return rows;
  } catch (error) {
    log({ action: 'keep', reason: `error: ${oneLine(error)}` });
    return rows;
  }
}

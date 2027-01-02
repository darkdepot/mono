import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  MERGED_WORKTREES_SWEEP_BUDGET_MS,
  MERGED_WORKTREES_SWITCH_MIN_BUDGET_MS,
  findBlockedIgnoredFile,
  isRebuildableIgnoredPath,
  parseWorktreePorcelain,
  releaseMergedWorktrees,
  selectMergedPr,
} from './merged-worktrees.mjs';
import { workbenchWorktreesDir } from './workbench-host.mjs';

const git = (cwd, ...args) => {
  const res = spawnSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, encoding: 'utf8' },
  );
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
};

const readCleanup = root => {
  const file = path.join(root, 'cleanup.jsonl');
  return fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : [];
};

function makeTempGitFixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-merged-wt-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const wbWorktrees = path.join(home, '.linear', 'local-coding-worker', 'worktrees', 'test');
  const stateRoot = path.join(base, 'state');
  const bare = path.join(base, 'origin.git');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(wbWorktrees, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.mkdirSync(bare, { recursive: true });

  git(bare, 'init', '--bare', '-b', 'main');
  git(base, 'clone', bare, repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), [
    'node_modules/',
    'dist/',
    '.env',
    '.env.*',
    '*.pem',
    'secrets/',
    '.claude/settings.local.json',
    '.DS_Store',
    '*.log',
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(repo, 'app.txt'), 'v1\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  git(repo, 'push', '-u', 'origin', 'main');
  const mainSha = git(repo, 'rev-parse', 'HEAD');

  const addBranchCommit = (branch, file, content, { from = mainSha } = {}) => {
    const wtDir = path.join(wbWorktrees, `wt-${branch.replace(/[^a-z0-9-]/gi, '-')}`);
    git(repo, 'worktree', 'add', '-b', branch, wtDir, from);
    fs.writeFileSync(path.join(wtDir, file), content);
    git(wtDir, 'add', '.');
    git(wtDir, 'commit', '-m', `commit on ${branch}`);
    return { dir: fs.realpathSync(wtDir), sha: git(wtDir, 'rev-parse', 'HEAD') };
  };

  return { base, home, wbWorktrees, stateRoot, bare, repo, mainSha, addBranchCommit };
}

test('workbenchWorktreesDir resolves dynamically under provided HOME', t => {
  const tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-wb-home-')));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  assert.equal(workbenchWorktreesDir(tmpHome), path.join(tmpHome, '.linear', 'local-coding-worker', 'worktrees'));
});

test('parseWorktreePorcelain parses normal, detached, locked, bare, and spaced paths', () => {
  const sample = [
    'worktree /tmp/repo bare', 'bare', '',
    'worktree /tmp/wb/my worktree', 'HEAD ' + 'a'.repeat(40), 'branch refs/heads/sasha/mono-1', '',
    'worktree /tmp/wb/detached', 'HEAD ' + 'b'.repeat(40), 'detached', 'locked reason here', '',
  ].join('\0') + '\0';
  const rows = parseWorktreePorcelain(sample);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].bare, true);
  assert.equal(rows[1].worktree, '/tmp/wb/my worktree');
  assert.equal(rows[1].branch, 'sasha/mono-1');
  assert.equal(rows[2].detached, true);
  assert.equal(rows[2].locked, true);
});

test('selectMergedPr enforces merged_at, merge_commit_sha, default branch, same repo head, no open PR, and matching branch or detached', () => {
  const mergeSha = '1'.repeat(40);
  const merged = { number: 10, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: mergeSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'sasha/mono-1', repo: { full_name: 'test/product' } } };
  const forkMerged = { number: 14, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: mergeSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'sasha/mono-1', repo: { full_name: 'forker/product' } } };
  const open = { number: 11, state: 'open', merged_at: null, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'sasha/mono-2', repo: { full_name: 'test/product' } } };
  const closedUnmerged = { number: 12, state: 'closed', merged_at: null, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'sasha/mono-3', repo: { full_name: 'test/product' } } };
  const nonMain = { number: 13, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: mergeSha, base: { ref: 'release', repo: { full_name: 'test/product' } }, head: { ref: 'sasha/mono-4', repo: { full_name: 'test/product' } } };

  assert.equal(selectMergedPr([], { repo: 'test/product', defaultBranch: 'main', branch: null }).ok, false);
  assert.equal(selectMergedPr([merged], { repo: 'test/product', defaultBranch: 'main', branch: null }).ok, true);
  assert.equal(selectMergedPr([merged], { repo: 'test/product', defaultBranch: 'main', branch: 'sasha/mono-1' }).ok, true);
  assert.equal(selectMergedPr([forkMerged], { repo: 'test/product', defaultBranch: 'main', branch: 'sasha/mono-1' }).ok, false);
  assert.equal(selectMergedPr([merged], { repo: 'test/product', defaultBranch: 'main', branch: 'other-branch' }).ok, false);
  assert.equal(selectMergedPr([merged, open], { repo: 'test/product', defaultBranch: 'main', branch: 'sasha/mono-1' }).ok, false);
  assert.equal(selectMergedPr([open], { repo: 'test/product', defaultBranch: 'main', branch: 'sasha/mono-2' }).ok, false);
  assert.equal(selectMergedPr([closedUnmerged], { repo: 'test/product', defaultBranch: 'main', branch: 'sasha/mono-3' }).ok, false);
  assert.equal(selectMergedPr([nonMain], { repo: 'test/product', defaultBranch: 'main', branch: 'sasha/mono-4' }).ok, false);
});

test('isRebuildableIgnoredPath allows only known rebuildable dirs/caches and blocks everything else', () => {
  for (const keep of ['.env', '.env.local', 'apps/web/.env.production', '.envrc', 'certs/dev.pem', 'secrets/', 'user.sqlite', 'output.csv', '.claude/settings.local.json', '.agents/mono.choices.json', 'config/local.json', 'keys/id_rsa', 'notes.txt']) {
    assert.equal(isRebuildableIgnoredPath(keep), false, `expected non-rebuildable: ${keep}`);
  }
  for (const allow of ['node_modules/', 'apps/web/node_modules/', 'dist/', 'build/', 'target/', '.next/', '.venv/', 'DerivedData/', 'Pods/', 'coverage/', '.DS_Store', 'debug.log', 'tsconfig.tsbuildinfo']) {
    assert.equal(isRebuildableIgnoredPath(allow), true, `expected rebuildable: ${allow}`);
  }
});

test('findBlockedIgnoredFile skips rebuildable dirs/files and blocks any other ignored file or dir', t => {
  const f = makeTempGitFixture(t);
  const wt = f.addBranchCommit('feat-ignored', 'f.txt', 'hello\n');
  fs.mkdirSync(path.join(wt.dir, 'node_modules', 'dotenv'), { recursive: true });
  fs.writeFileSync(path.join(wt.dir, 'node_modules', 'dotenv', '.env'), 'INSIDE_DEP=1\n');
  fs.mkdirSync(path.join(wt.dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(wt.dir, 'dist', 'config.json'), '{}\n');
  fs.writeFileSync(path.join(wt.dir, '.DS_Store'), 'junk');
  fs.writeFileSync(path.join(wt.dir, 'run.log'), 'log');
  assert.equal(findBlockedIgnoredFile(wt.dir).ok, true);

  fs.writeFileSync(path.join(wt.dir, '.env.local'), 'SECRET=1\n');
  const blockedEnv = findBlockedIgnoredFile(wt.dir);
  assert.equal(blockedEnv.ok, false);
  assert.match(blockedEnv.reason, /\.env\.local/);
  fs.unlinkSync(path.join(wt.dir, '.env.local'));

  fs.mkdirSync(path.join(wt.dir, 'secrets'), { recursive: true });
  fs.writeFileSync(path.join(wt.dir, 'secrets', 'token.txt'), 'abc\n');
  const blockedDir = findBlockedIgnoredFile(wt.dir);
  assert.equal(blockedDir.ok, false);
  assert.match(blockedDir.reason, /secrets/);
});

test('releaseMergedWorktrees enforces 1-minute budget and re-reads cleanliness/HEAD right before switch', t => {
  const f = makeTempGitFixture(t);
  const wtA = f.addBranchCommit('task-a', 'a.txt', 'a\n');
  const wtB = f.addBranchCommit('task-b', 'b.txt', 'b\n');
  const wtC = f.addBranchCommit('task-c', 'c.txt', 'c\n');

  const pullsBySha = {
    [wtA.sha]: [{ number: 1, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: f.mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'task-a', repo: { full_name: 'test/product' } } }],
    [wtB.sha]: [{ number: 2, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: f.mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'task-b', repo: { full_name: 'test/product' } } }],
    [wtC.sha]: [{ number: 3, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: f.mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'task-c', repo: { full_name: 'test/product' } } }],
  };

  let clock = 1_000_000;
  // Mutate wtA during its GitHub lookup (simulate edit arriving right before switch),
  // and advance clock past 60s budget after wtB so wtC is deferred to the next merge.
  const rows1 = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1535',
    cwd: f.base,
    budgetMs: 60_000,
    now: () => clock,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readBusy: () => ({ cwds: [], commands: [] }),
    readPulls: sha => {
      if (sha === wtA.sha) {
        fs.writeFileSync(path.join(wtA.dir, 'late-edit.txt'), 'unsaved\n');
      }
      if (sha === wtB.sha) {
        clock += 65_000;
      }
      return pullsBySha[sha] ?? [];
    },
  });

  // wtA became dirty mid-pass -> kept on task-a; wtB hit budget before switch -> kept; wtC skipped by budget -> kept.
  assert.equal(git(wtA.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'task-a');
  assert.equal(git(wtB.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'task-b');
  assert.equal(git(wtC.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'task-c');
  assert.ok(rows1.some(r => r.path === wtA.dir && r.action === 'keep' && /dirty/.test(r.reason)));
  assert.ok(rows1.some(r => r.path === wtB.dir && r.action === 'keep' && /budget exceeded/.test(r.reason)));

  // Clean late edit on wtA; simulate new commit arriving on wtB during its GitHub lookup; wtC stays clean.
  fs.unlinkSync(path.join(wtA.dir, 'late-edit.txt'));
  clock = 2_000_000;
  const rows2 = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1535',
    cwd: f.base,
    budgetMs: 60_000,
    now: () => clock,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readBusy: () => ({ cwds: [], commands: [] }),
    readPulls: sha => {
      if (sha === wtB.sha) {
        fs.writeFileSync(path.join(wtB.dir, 'b2.txt'), 'extra commit\n');
        git(wtB.dir, 'add', '.');
        git(wtB.dir, 'commit', '-m', 'late commit');
      }
      return pullsBySha[sha] ?? [];
    },
  });

  assert.equal(git(wtA.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'wtA detached on origin/main');
  assert.equal(git(wtA.dir, 'rev-parse', 'HEAD'), f.mainSha);
  assert.equal(git(wtB.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'task-b', 'wtB kept after late commit changed HEAD');
  assert.equal(git(wtC.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'wtC picked up and detached on next pass');
  assert.equal(git(wtC.dir, 'rev-parse', 'HEAD'), f.mainSha);
  // Local branches survive!
  assert.equal(git(f.repo, 'rev-parse', 'refs/heads/task-a'), wtA.sha);
  assert.equal(git(f.repo, 'rev-parse', 'refs/heads/task-c'), wtC.sha);
  assert.ok(rows2.some(r => r.path === wtB.dir && r.action === 'keep' && /HEAD or branch changed/.test(r.reason)));
  assert.ok(readCleanup(f.stateRoot).some(r => r.path === wtC.dir && r.action === 'release'));
});

test('MONO-1535 review B1 & allowlist: preserves colliding ignored files/dirs via --no-overwrite-ignore and keeps non-rebuildable ignored files', t => {
  const f = makeTempGitFixture(t);
  fs.appendFileSync(path.join(f.repo, '.gitignore'), 'user.sqlite\noutput.csv\n');
  git(f.repo, 'add', '.gitignore');
  git(f.repo, 'commit', '-m', 'ignore sqlite and csv');
  git(f.repo, 'push', 'origin', 'main');
  const baseSha = git(f.repo, 'rev-parse', 'HEAD');

  const wtEnvCollide = f.addBranchCommit('b1-env', 'e1.txt', '1\n', { from: baseSha });
  const wtDistCollide = f.addBranchCommit('b1-dist', 'd1.txt', '1\n', { from: baseSha });
  const wtSqlite = f.addBranchCommit('b1-sqlite', 's1.txt', '1\n', { from: baseSha });
  const wtCsv = f.addBranchCommit('b1-csv', 'c1.txt', '1\n', { from: baseSha });

  // Main now adds tracked .env.local AND tracked dist/out.txt (force-added).
  fs.writeFileSync(path.join(f.repo, '.env.local'), 'MAIN_ENV=1\n');
  fs.mkdirSync(path.join(f.repo, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(f.repo, 'dist', 'out.txt'), 'MAIN_DIST\n');
  git(f.repo, 'add', '-f', '.env.local', 'dist/out.txt');
  git(f.repo, 'commit', '-m', 'track env and dist in main');
  git(f.repo, 'push', 'origin', 'main');
  const mainSha = git(f.repo, 'rev-parse', 'HEAD');

  fs.writeFileSync(path.join(wtEnvCollide.dir, '.env.local'), 'LOCAL_SECRET=keep\n');
  fs.mkdirSync(path.join(wtDistCollide.dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(wtDistCollide.dir, 'dist', 'out.txt'), 'LOCAL_DIST=keep\n');
  fs.writeFileSync(path.join(wtSqlite.dir, 'user.sqlite'), 'sqlite-data');
  fs.writeFileSync(path.join(wtCsv.dir, 'output.csv'), 'a,b\n1,2\n');

  const mkPr = (n, headRef) => [{ number: n, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: headRef, repo: { full_name: 'test/product' } } }];
  const pullsBySha = {
    [wtEnvCollide.sha]: mkPr(1, 'b1-env'),
    [wtDistCollide.sha]: mkPr(2, 'b1-dist'),
    [wtSqlite.sha]: mkPr(3, 'b1-sqlite'),
    [wtCsv.sha]: mkPr(4, 'b1-csv'),
  };

  const rows = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1535',
    cwd: f.base,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readBusy: () => ({ cwds: [], commands: [] }),
    readPulls: sha => pullsBySha[sha] ?? [],
  });

  assert.equal(fs.readFileSync(path.join(wtEnvCollide.dir, '.env.local'), 'utf8'), 'LOCAL_SECRET=keep\n', '.env.local must not be overwritten');
  assert.equal(git(wtEnvCollide.dir, 'rev-parse', 'HEAD'), wtEnvCollide.sha);
  assert.equal(fs.readFileSync(path.join(wtDistCollide.dir, 'dist', 'out.txt'), 'utf8'), 'LOCAL_DIST=keep\n', 'colliding dist/out.txt must not be overwritten');
  assert.equal(git(wtDistCollide.dir, 'rev-parse', 'HEAD'), wtDistCollide.sha);
  assert.equal(git(wtSqlite.dir, 'rev-parse', 'HEAD'), wtSqlite.sha, 'ignored user.sqlite must keep worktree');
  assert.equal(git(wtCsv.dir, 'rev-parse', 'HEAD'), wtCsv.sha, 'ignored output.csv must keep worktree');
  assert.ok(rows.some(r => r.path === wtDistCollide.dir && r.action === 'keep' && /switch failed|overwrite/i.test(r.reason)));
  assert.ok(rows.some(r => r.path === wtSqlite.dir && r.action === 'keep' && /user\.sqlite/.test(r.reason)));
  assert.ok(rows.some(r => r.path === wtCsv.dir && r.action === 'keep' && /output\.csv/.test(r.reason)));
});

test('MONO-1535 review B2: restores worktree via reflog if HEAD advances right before git switch', t => {
  const f = makeTempGitFixture(t);
  const wt = f.addBranchCommit('b2-race', 'r.txt', '1\n');
  const pulls = [{ number: 20, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: f.mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'b2-race', repo: { full_name: 'test/product' } } }];

  // Wrapper around real git: when `switch --detach` runs the FIRST time in wt.dir, sneak in a commit BEFORE forwarding switch!
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  const wrapDir = path.join(f.base, 'wrap-git-race');
  fs.mkdirSync(wrapDir);
  const fired = path.join(f.base, 'race-fired');
  const racedShaFile = path.join(f.base, 'raced-sha');
  fs.writeFileSync(path.join(wrapDir, 'git'), `#!/bin/sh
if [ "$PWD" = ${JSON.stringify(wt.dir)} ] && [ ! -f ${JSON.stringify(fired)} ]; then
  case " $* " in
    *" switch --detach "*)
      : > ${JSON.stringify(fired)}
      printf 'late\\n' > late.txt
      ${JSON.stringify(realGit)} -c user.name=Race -c user.email=race@e.invalid -c commit.gpgsign=false -c core.hooksPath=/dev/null add late.txt
      ${JSON.stringify(realGit)} -c user.name=Race -c user.email=race@e.invalid -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q -m "raced commit"
      ${JSON.stringify(realGit)} rev-parse HEAD > ${JSON.stringify(racedShaFile)}
      ;;
  esac
fi
exec ${JSON.stringify(realGit)} "$@"
`, { mode: 0o755 });

  const prevPath = process.env.PATH;
  process.env.PATH = `${wrapDir}${path.delimiter}${prevPath}`;
  t.after(() => { process.env.PATH = prevPath; });

  const rows = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1535',
    cwd: f.base,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readBusy: () => ({ cwds: [], commands: [] }),
    readPulls: () => pulls,
  });

  const racedSha = fs.readFileSync(racedShaFile, 'utf8').trim();
  assert.notEqual(racedSha, wt.sha);
  assert.equal(git(wt.dir, 'rev-parse', 'HEAD'), racedSha, 'worktree must be restored to raced commit');
  assert.equal(git(wt.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'b2-race', 'worktree branch must be restored');
  assert.ok(rows.some(r => r.path === wt.dir && r.action === 'keep' && /reflog|changed during switch/i.test(r.reason)));
});

test('MONO-1535 review B3: refuses independent clone placed at registered worktree path (different git-common-dir)', t => {
  const f = makeTempGitFixture(t);
  const wt = f.addBranchCommit('b3-replaced', 'x.txt', '1\n');
  const origSha = wt.sha;
  // Replace registered worktree directory with an independent clone having its own .git dir and the same commit!
  fs.rmSync(wt.dir, { recursive: true, force: true });
  git(f.base, 'clone', f.bare, wt.dir);
  git(wt.dir, 'fetch', f.repo, `refs/heads/b3-replaced:refs/heads/b3-replaced`);
  git(wt.dir, 'checkout', 'b3-replaced');
  assert.equal(git(wt.dir, 'rev-parse', 'HEAD'), origSha);

  const pulls = [{ number: 30, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: f.mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'b3-replaced', repo: { full_name: 'test/product' } } }];
  const rows = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1535',
    cwd: f.base,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readBusy: () => ({ cwds: [], commands: [] }),
    readPulls: () => pulls,
  });

  assert.equal(git(wt.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'b3-replaced', 'independent clone must stay untouched');
  assert.equal(git(wt.dir, 'rev-parse', 'HEAD'), origSha);
  assert.ok(rows.some(r => r.path === wt.dir && r.action === 'keep' && /another repository|common-dir/i.test(r.reason)));
});

test('MONO-1535 review B4, fork PR & GitHub default_branch: fetch error aborts pass, missing merge_commit_sha keeps copy, fork PR rejected, GitHub default_branch wins', t => {
  const f = makeTempGitFixture(t);
  const wt = f.addBranchCommit('b4-feat', 'f4.txt', '1\n');
  const wtFork = f.addBranchCommit('b4-fork', 'f5.txt', '1\n');

  // 1. Fetch fails (broken origin URL) -> entire pass aborts without switching anything.
  const origUrl = git(f.repo, 'remote', 'get-url', 'origin');
  git(f.repo, 'remote', 'set-url', 'origin', path.join(f.base, 'missing-origin.git'));
  const rowsFetchFail = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1535',
    cwd: f.base,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readBusy: () => ({ cwds: [], commands: [] }),
    readPulls: () => [{ number: 40, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: f.mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'b4-feat', repo: { full_name: 'test/product' } } }],
  });
  assert.equal(git(wt.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'b4-feat', 'must not switch when fetch fails');
  assert.ok(rowsFetchFail.some(r => r.action === 'keep' && /fetch/i.test(r.reason)));
  git(f.repo, 'remote', 'set-url', 'origin', origUrl);

  // 2. PR merge_commit_sha is NOT in origin/main + fork PR with same branch name -> both kept.
  const unknownMergeSha = '9'.repeat(40);
  const rowsBadPr = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1535',
    cwd: f.base,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readBusy: () => ({ cwds: [], commands: [] }),
    readPulls: sha => sha === wt.sha
      ? [{ number: 41, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: unknownMergeSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'b4-feat', repo: { full_name: 'test/product' } } }]
      : [{ number: 42, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: f.mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'b4-fork', repo: { full_name: 'forker/product' } } }],
  });
  assert.equal(git(wt.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'b4-feat', 'must keep when merge_commit_sha not in origin/main');
  assert.equal(git(wtFork.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'b4-fork', 'must keep fork PR with same branch name');
  assert.ok(rowsBadPr.some(r => r.path === wt.dir && r.action === 'keep' && /merge commit/i.test(r.reason)));
  assert.ok(rowsBadPr.some(r => r.path === wtFork.dir && r.action === 'keep' && /does not match merged PR|fork|repo/i.test(r.reason)));

  // 3. GitHub default_branch is 'trunk' while local origin/HEAD is 'main' -> PR merged to 'main' is rejected.
  git(f.repo, 'push', 'origin', 'HEAD:refs/heads/trunk');
  const rowsTrunk = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1535',
    cwd: f.base,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'trunk',
    readBusy: () => ({ cwds: [], commands: [] }),
    readPulls: () => [{ number: 43, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: f.mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'b4-feat', repo: { full_name: 'test/product' } } }],
  });
  assert.equal(git(wt.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'b4-feat', 'must use GitHub default_branch trunk, not stale origin/HEAD main');
  assert.ok(rowsTrunk.some(r => r.path === wt.dir && r.action === 'keep' && /no merged PR to trunk/.test(r.reason)));
});

test('MONO-1535 review B5: passes exact remaining timeout to readBusy and stops immediately at deadline before switch', t => {
  const f = makeTempGitFixture(t);
  const wt = f.addBranchCommit('b5-budget', 'b5.txt', '1\n');
  const pulls = [{ number: 50, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: f.mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'b5-budget', repo: { full_name: 'test/product' } } }];
  let clock = 5_000_000;
  let observedBusyTimeout = null;

  const rows = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1535',
    mergedHead: wt.sha,
    cwd: f.base,
    budgetMs: 60_000,
    now: () => clock,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readPulls: () => {
      clock += 52_000; // 8s left
      return pulls;
    },
    readBusy: opts => {
      observedBusyTimeout = opts?.timeoutMs;
      clock += 9_000; // deadline exceeded right before switch!
      return { cwds: [], commands: [] };
    },
  });

  assert.equal(observedBusyTimeout, 8_000, 'readBusy must receive exact remaining pass budget');
  assert.equal(git(wt.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'b5-budget', 'must not switch once deadline expired');
  assert.ok(rows.some(r => r.path === wt.dir && r.action === 'keep' && /budget exceeded/.test(r.reason)));
});

test('MONO-1535 review extra: keeps assume-unchanged, skip-worktree, dirty/untracked submodule, and symlinked parent escaping worktrees', t => {
  const f = makeTempGitFixture(t);
  // Add a real local submodule with ignore = all in .gitmodules
  const subRepo = path.join(f.base, 'sub-origin');
  fs.mkdirSync(subRepo);
  git(subRepo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(subRepo, 'sub.txt'), 's1\n');
  git(subRepo, 'add', '.'); git(subRepo, 'commit', '-m', 'sub init');
  git(f.repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', subRepo, 'submod');
  git(f.repo, 'config', '-f', '.gitmodules', 'submodule.submod.ignore', 'all');
  git(f.repo, 'add', '.'); git(f.repo, 'commit', '-m', 'add submodule');
  git(f.repo, 'push', 'origin', 'main');
  const mainWithSub = git(f.repo, 'rev-parse', 'HEAD');

  const wtAssume = f.addBranchCommit('ex-assume', 'a1.txt', '1\n', { from: mainWithSub });
  git(wtAssume.dir, 'update-index', '--assume-unchanged', 'a1.txt');

  const wtSkip = f.addBranchCommit('ex-skip', 'k1.txt', '1\n', { from: mainWithSub });
  git(wtSkip.dir, 'update-index', '--skip-worktree', 'k1.txt');

  const wtSubDirty = f.addBranchCommit('ex-sub', 'u1.txt', '1\n', { from: mainWithSub });
  git(wtSubDirty.dir, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init');
  fs.writeFileSync(path.join(wtSubDirty.dir, 'submod', 'untracked-in-sub.txt'), 'hello\n');

  // Symlink in parent directory inside worktrees/ pointing outside!
  const outside = path.join(f.base, 'outside-parent');
  fs.mkdirSync(outside);
  const symOrg = path.join(f.home, '.linear', 'local-coding-worker', 'worktrees', 'sym-org');
  fs.symlinkSync(outside, symOrg);
  const symWtPath = path.join(symOrg, 'wt-outside-via-parent');
  git(f.repo, 'worktree', 'add', '--detach', symWtPath, wtAssume.sha);

  const mkPr = (n, headRef) => [{ number: n, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: mainWithSub, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: headRef, repo: { full_name: 'test/product' } } }];
  const pullsBySha = {
    [wtAssume.sha]: mkPr(61, 'ex-assume'),
    [wtSkip.sha]: mkPr(62, 'ex-skip'),
    [wtSubDirty.sha]: mkPr(63, 'ex-sub'),
  };

  const rows = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1535',
    cwd: f.base,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readBusy: () => ({ cwds: [], commands: [] }),
    readPulls: sha => pullsBySha[sha] ?? [],
  });

  assert.equal(git(wtAssume.dir, 'rev-parse', 'HEAD'), wtAssume.sha, 'assume-unchanged must be kept');
  assert.equal(git(wtSkip.dir, 'rev-parse', 'HEAD'), wtSkip.sha, 'skip-worktree must be kept');
  assert.equal(git(wtSubDirty.dir, 'rev-parse', 'HEAD'), wtSubDirty.sha, 'dirty/untracked submodule must be kept');
  assert.equal(git(symWtPath, 'rev-parse', 'HEAD'), wtAssume.sha, 'worktree via escaping parent symlink must be untouched');
  assert.ok(rows.some(r => r.path === wtAssume.dir && r.action === 'keep' && /assume-unchanged|skip-worktree/i.test(r.reason)));
  assert.ok(rows.some(r => r.path === wtSkip.dir && r.action === 'keep' && /assume-unchanged|skip-worktree/i.test(r.reason)));
  assert.ok(rows.some(r => r.path === wtSubDirty.dir && r.action === 'keep' && /dirty/i.test(r.reason)));
});

test('MONO-1535 review2 #1: preserves foreign commit created immediately after switch without moving HEAD back', t => {
  const f = makeTempGitFixture(t);
  const wt = f.addBranchCommit('r2-post-commit', 'a.txt', '1\n');
  const pulls = [{ number: 70, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: f.mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'r2-post-commit', repo: { full_name: 'test/product' } } }];

  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  const wrapDir = path.join(f.base, 'wrap-post-commit');
  fs.mkdirSync(wrapDir);
  const fired = path.join(f.base, 'post-commit-fired');
  const foreignShaFile = path.join(f.base, 'foreign-sha');
  fs.writeFileSync(path.join(wrapDir, 'git'), `#!/bin/sh
if [ "$PWD" = ${JSON.stringify(wt.dir)} ] && [ ! -f ${JSON.stringify(fired)} ]; then
  case " $* " in
    *" switch --detach "*)
      : > ${JSON.stringify(fired)}
      ${JSON.stringify(realGit)} "$@"
      st=$?
      if [ $st -eq 0 ]; then
        printf 'foreign-data\\n' > foreign.txt
        ${JSON.stringify(realGit)} -c user.name=Other -c user.email=other@e.invalid -c commit.gpgsign=false -c core.hooksPath=/dev/null add foreign.txt
        ${JSON.stringify(realGit)} -c user.name=Other -c user.email=other@e.invalid -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q -m "foreign commit after switch"
        ${JSON.stringify(realGit)} rev-parse HEAD > ${JSON.stringify(foreignShaFile)}
      fi
      exit $st
      ;;
  esac
fi
exec ${JSON.stringify(realGit)} "$@"
`, { mode: 0o755 });

  const prevPath = process.env.PATH;
  process.env.PATH = `${wrapDir}${path.delimiter}${prevPath}`;
  t.after(() => { process.env.PATH = prevPath; });

  const rows = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1535',
    cwd: f.base,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readBusy: () => ({ cwds: [], commands: [] }),
    readPulls: () => pulls,
  });

  const foreignSha = fs.readFileSync(foreignShaFile, 'utf8').trim();
  assert.notEqual(foreignSha, f.mainSha);
  assert.equal(git(wt.dir, 'rev-parse', 'HEAD'), foreignSha, 'foreign commit created after switch must remain HEAD');
  assert.equal(fs.readFileSync(path.join(wt.dir, 'foreign.txt'), 'utf8'), 'foreign-data\n', 'foreign committed file must remain intact');
  assert.ok(rows.some(r => r.path === wt.dir && r.action === 'keep' && /another process/i.test(r.reason)));
});

test('MONO-1535 review2 #2: post-switch busy restores clean worktree to previous branch and keeps dirty worktree untouched', t => {
  const f = makeTempGitFixture(t);
  const wtClean = f.addBranchCommit('r2-busy-clean', 'c1.txt', '1\n');
  const wtDirty = f.addBranchCommit('r2-busy-dirty', 'c2.txt', '2\n');
  const mkPr = (n, headRef) => [{ number: n, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: f.mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: headRef, repo: { full_name: 'test/product' } } }];
  const pullsBySha = { [wtClean.sha]: mkPr(71, 'r2-busy-clean'), [wtDirty.sha]: mkPr(72, 'r2-busy-dirty') };

  // For wtClean (1st alphabetically): pre-switch busy is idle, post-switch busy sees a live process -> restored to r2-busy-clean.
  // For wtDirty (2nd): pre-switch busy is idle, a file appears right after switch -> kept without moving HEAD, file preserved.
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  const wrapDir = path.join(f.base, 'wrap-post-dirty');
  fs.mkdirSync(wrapDir);
  const dirtyFired = path.join(f.base, 'dirty-fired');
  fs.writeFileSync(path.join(wrapDir, 'git'), `#!/bin/sh
if [ "$PWD" = ${JSON.stringify(wtDirty.dir)} ] && [ ! -f ${JSON.stringify(dirtyFired)} ]; then
  case " $* " in
    *" switch --detach "*)
      : > ${JSON.stringify(dirtyFired)}
      ${JSON.stringify(realGit)} "$@"
      st=$?
      if [ $st -eq 0 ]; then printf 'unsaved\\n' > late-new.txt; fi
      exit $st
      ;;
  esac
fi
exec ${JSON.stringify(realGit)} "$@"
`, { mode: 0o755 });

  const prevPath = process.env.PATH;
  process.env.PATH = `${wrapDir}${path.delimiter}${prevPath}`;
  t.after(() => { process.env.PATH = prevPath; });

  let busyCalls = 0;
  const rows = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1535',
    cwd: f.base,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readBusy: () => {
      busyCalls += 1;
      // Call 1: pre-switch wtClean (idle); Call 2: post-switch wtClean (process appeared!); Call 3+: idle.
      return busyCalls === 2 ? { cwds: [wtClean.dir], commands: [] } : { cwds: [], commands: [] };
    },
    readPulls: sha => pullsBySha[sha] ?? [],
  });

  assert.equal(git(wtClean.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'r2-busy-clean', 'clean worktree with post-switch process must be restored');
  assert.equal(git(wtClean.dir, 'rev-parse', 'HEAD'), wtClean.sha);
  assert.ok(rows.some(r => r.path === wtClean.dir && r.action === 'keep' && /process.*after switch.*restored/i.test(r.reason)));

  assert.equal(fs.readFileSync(path.join(wtDirty.dir, 'late-new.txt'), 'utf8'), 'unsaved\n', 'late untracked file must be preserved');
  assert.ok(rows.some(r => r.path === wtDirty.dir && r.action === 'keep' && /dirty.*after switch/i.test(r.reason)));
});

test('MONO-1568: empty ignored dirs (including nested) are allowed; non-empty dir, symlink, or unreadable dir still blocks', t => {
  const f = makeTempGitFixture(t);
  fs.appendFileSync(path.join(f.repo, '.gitignore'), '.worktrees/\nsym-ignored\n');
  git(f.repo, 'add', '.gitignore');
  git(f.repo, 'commit', '-m', 'ignore worktrees and sym');
  git(f.repo, 'push', 'origin', 'main');
  const mainSha = git(f.repo, 'rev-parse', 'HEAD');

  const mkPr = (n, headRef) => [{ number: n, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: headRef, repo: { full_name: 'test/product' } } }];

  const wtEmpty = f.addBranchCommit('ig-empty', 'e1.txt', '1\n', { from: mainSha });
  fs.mkdirSync(path.join(wtEmpty.dir, '.worktrees', 'nested', 'deep'), { recursive: true });
  assert.equal(findBlockedIgnoredFile(wtEmpty.dir).ok, true, 'nested empty ignored dirs must pass');

  const wtWithFile = f.addBranchCommit('ig-file', 'e2.txt', '2\n', { from: mainSha });
  fs.mkdirSync(path.join(wtWithFile.dir, '.worktrees', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(wtWithFile.dir, '.worktrees', 'nested', 'data.txt'), '');
  assert.equal(findBlockedIgnoredFile(wtWithFile.dir).ok, false, 'ignored dir with any file must block');

  const extEmpty = path.join(f.base, 'ext-empty');
  fs.mkdirSync(extEmpty, { recursive: true });
  const wtWithSymInside = f.addBranchCommit('ig-sym-in', 'e3.txt', '3\n', { from: mainSha });
  fs.mkdirSync(path.join(wtWithSymInside.dir, '.worktrees'), { recursive: true });
  fs.symlinkSync(extEmpty, path.join(wtWithSymInside.dir, '.worktrees', 'link'));
  assert.equal(findBlockedIgnoredFile(wtWithSymInside.dir).ok, false, 'symlink inside ignored dir must block');

  const wtSymItself = f.addBranchCommit('ig-sym-top', 'e4.txt', '4\n', { from: mainSha });
  fs.symlinkSync(extEmpty, path.join(wtSymItself.dir, 'sym-ignored'));
  assert.equal(findBlockedIgnoredFile(wtSymItself.dir).ok, false, 'ignored symlink to empty dir must block');

  const wtRealEnv = f.addBranchCommit('ig-env', 'e5.txt', '5\n', { from: mainSha });
  fs.writeFileSync(path.join(wtRealEnv.dir, '.env.local'), 'SECRET=1\n');

  const wtUnreadable = f.addBranchCommit('ig-unreadable', 'e6.txt', '6\n', { from: mainSha });
  const lockedSub = path.join(wtUnreadable.dir, '.worktrees', 'locked');
  fs.mkdirSync(lockedSub, { recursive: true });
  const canChmod = process.getuid?.() !== 0;
  if (canChmod) fs.chmodSync(lockedSub, 0o000);
  try {
    if (canChmod) assert.equal(findBlockedIgnoredFile(wtUnreadable.dir).ok, false, 'unreadable ignored dir must block');

    const pullsBySha = {
      [wtEmpty.sha]: mkPr(1, 'ig-empty'),
      [wtWithFile.sha]: mkPr(2, 'ig-file'),
      [wtWithSymInside.sha]: mkPr(3, 'ig-sym-in'),
      [wtSymItself.sha]: mkPr(4, 'ig-sym-top'),
      [wtRealEnv.sha]: mkPr(5, 'ig-env'),
      [wtUnreadable.sha]: mkPr(6, 'ig-unreadable'),
    };

    releaseMergedWorktrees({
      root: f.stateRoot,
      repo: 'test/product',
      worktree: f.repo,
      issue: 'MONO-1568',
      cwd: f.base,
      worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
      readDefaultBranch: () => 'main',
      readBusy: () => ({ cwds: [], commands: [] }),
      readPulls: sha => pullsBySha[sha] ?? [],
    });

    assert.equal(git(wtEmpty.dir, 'rev-parse', 'HEAD'), mainSha, 'empty ignored dir copy must be released');
    assert.equal(git(wtEmpty.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
    assert.equal(git(wtWithFile.dir, 'rev-parse', 'HEAD'), wtWithFile.sha, 'non-empty ignored dir must be kept');
    assert.equal(git(wtWithSymInside.dir, 'rev-parse', 'HEAD'), wtWithSymInside.sha, 'symlink inside ignored dir must be kept');
    assert.equal(git(wtSymItself.dir, 'rev-parse', 'HEAD'), wtSymItself.sha, 'ignored symlink must be kept');
    assert.equal(git(wtRealEnv.dir, 'rev-parse', 'HEAD'), wtRealEnv.sha, 'real ignored .env.local must be kept');
    if (canChmod) {
      assert.equal(git(wtUnreadable.dir, 'rev-parse', 'HEAD'), wtUnreadable.sha, 'unreadable ignored dir must be kept');
    }
  } finally {
    if (canChmod) try { fs.chmodSync(lockedSub, 0o700); } catch {}
  }
});

test('MONO-1568: 170 copies release just-merged task copies (branch & HEAD) on first merge while capping old sweep at 20s', t => {
  const f = makeTempGitFixture(t);
  fs.appendFileSync(path.join(f.repo, '.gitignore'), '.worktrees/\n');
  git(f.repo, 'add', '.gitignore');
  git(f.repo, 'commit', '-m', 'ignore worktrees');
  git(f.repo, 'push', 'origin', 'main');
  const mainSha = git(f.repo, 'rev-parse', 'HEAD');
  const tree = git(f.repo, 'rev-parse', 'HEAD^{tree}');
  const makeCommit = msg => git(f.repo, 'commit-tree', tree, '-p', mainSha, '-m', msg);
  const mkPr = (n, headRef) => [{ number: n, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: headRef, repo: { full_name: 'test/product' } } }];

  const freshBranch = 'sasha/mono-1568-fresh';
  const freshSha = makeCommit('fresh-pr');
  git(f.repo, 'branch', freshBranch, freshSha);
  const pullsBySha = { [freshSha]: mkPr(1568, freshBranch) };

  const oldWts = [];
  for (let i = 1; i <= 168; i++) {
    const id = String(i).padStart(3, '0');
    const dir = path.join(f.wbWorktrees, `wt-${id}`);
    const sha = makeCommit(`old-${id}`);
    const br = `old-${id}`;
    git(f.repo, 'branch', br, sha);
    git(f.repo, 'worktree', 'add', '-q', dir, br);
    pullsBySha[sha] = mkPr(1000 + i, br);
    oldWts.push({ dir: fs.realpathSync(dir), sha });
  }
  // #169 detached at mergedHead, #170 on mergedBranch with empty .worktrees/ (both last alphabetically).
  const wtDetachedFresh = path.join(f.wbWorktrees, 'wt-169-detached');
  git(f.repo, 'worktree', 'add', '-q', '--detach', wtDetachedFresh, freshSha);
  const wtBranchFresh = path.join(f.wbWorktrees, 'wt-170-branch');
  git(f.repo, 'worktree', 'add', '-q', wtBranchFresh, freshBranch);
  fs.mkdirSync(path.join(wtBranchFresh, '.worktrees', 'empty'), { recursive: true });

  let clock = 1_000_000;
  const rows = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1568',
    mergedBranch: freshBranch,
    mergedHead: freshSha,
    cwd: f.base,
    now: () => clock,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readBusy: () => { clock += 2_000; return { cwds: [], commands: [] }; },
    readPulls: sha => { clock += 1_000; return pullsBySha[sha] ?? []; },
  });

  const realDetached = fs.realpathSync(wtDetachedFresh);
  const realBranch = fs.realpathSync(wtBranchFresh);
  assert.equal(git(realDetached, 'rev-parse', 'HEAD'), mainSha, 'detached copy at mergedHead must be released on merge #1');
  assert.equal(git(realBranch, 'rev-parse', 'HEAD'), mainSha, 'branch copy at mergedBranch must be released on merge #1');
  assert.equal(rows[0].path, realDetached, 'priority copies must run before old copies');
  assert.equal(rows[1].path, realBranch, 'priority copies must run before old copies');
  // 2 priority releases (~9s) + 20s sweep cap -> total simulated time well under 35s (not 60s on old copies).
  assert.ok(clock - 1_000_000 < 35_000, `expected priority + <=20s sweep, got ${clock - 1_000_000}ms`);
  // Cursor saved from oldWts (not wt-170), so next merge continues into oldWts without restarting at wt-001.
  const firstOldReleased = rows.filter(r => r.action === 'release' && oldWts.some(w => w.dir === r.path));
  assert.ok(firstOldReleased.length > 0 && firstOldReleased.length < 10, 'sweep should release only a few old copies within 20s');
  const nextStart = clock;
  const rows2 = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1568',
    cwd: f.base,
    now: () => clock,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readBusy: () => { clock += 2_000; return { cwds: [], commands: [] }; },
    readPulls: sha => { clock += 1_000; return pullsBySha[sha] ?? []; },
  });
  assert.ok(clock - nextStart <= MERGED_WORKTREES_SWEEP_BUDGET_MS + 5_000, 'second sweep must stay within 20s cap');
  assert.notEqual(rows2[0]?.path, oldWts[0].dir, 'second sweep must continue from cursor, not restart at wt-001');
});

test('MONO-1568: round-robin visits every remaining copy across consecutive sweeps and handles corrupt cursor gracefully', t => {
  const f = makeTempGitFixture(t);
  const mkPr = (n, headRef) => [{ number: n, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: f.mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: headRef, repo: { full_name: 'test/product' } } }];
  const wts = [1, 2, 3, 4, 5, 6].map(i => f.addBranchCommit(`rr-${i}`, `f${i}.txt`, `${i}\n`));
  const pullsBySha = Object.fromEntries(wts.map((w, i) => [w.sha, mkPr(i + 1, `rr-${i + 1}`)]));

  // Corrupt cursor file before pass 1 -> must fall back to starting from beginning.
  fs.writeFileSync(path.join(f.stateRoot, 'worktree-sweep-cursor.json'), '{not-valid-json');

  let clock = 2_000_000;
  const visitedPerPass = [];
  for (let pass = 0; pass < 3; pass++) {
    const rows = releaseMergedWorktrees({
      root: f.stateRoot,
      repo: 'test/product',
      worktree: f.repo,
      issue: 'MONO-1568',
      cwd: f.base,
      sweepBudgetMs: 20_000,
      now: () => clock,
      worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
      readDefaultBranch: () => 'main',
      // Each release takes 2k (pulls) + 3k (pre-busy) + 3k (post-busy) = 8k -> 2 releases (16k) fit, 3rd stops (<5k left before switch).
      readPulls: sha => { clock += 2_000; return pullsBySha[sha] ?? []; },
      readBusy: () => { clock += 3_000; return { cwds: [], commands: [] }; },
    });
    visitedPerPass.push(rows.filter(r => r.action === 'release').map(r => r.path));
  }

  assert.deepEqual(visitedPerPass, [
    [wts[0].dir, wts[1].dir],
    [wts[2].dir, wts[3].dir],
    [wts[4].dir, wts[5].dir],
  ]);
  for (const w of wts) {
    assert.equal(git(w.dir, 'rev-parse', 'HEAD'), f.mainSha, `expected ${w.dir} released after 3 sweeps`);
  }
});

test('MONO-1568: skips git switch below minimum remaining budget, and completes post-switch busy/restore after budget expires', t => {
  const f = makeTempGitFixture(t);
  const mkPr = (n, headRef) => [{ number: n, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: f.mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: headRef, repo: { full_name: 'test/product' } } }];

  // Part A: remaining time before switch is 2s (< MERGED_WORKTREES_SWITCH_MIN_BUDGET_MS) -> must NOT start git switch.
  const wtLow = f.addBranchCommit('low-left', 'l.txt', '1\n');
  let clockA = 3_000_000;
  const rowsA = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1568',
    cwd: f.base,
    sweepBudgetMs: 20_000,
    now: () => clockA,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readPulls: () => { clockA += 20_000 - (MERGED_WORKTREES_SWITCH_MIN_BUDGET_MS - 1_000); return mkPr(1, 'low-left'); },
    readBusy: () => ({ cwds: [], commands: [] }),
  });
  assert.equal(git(wtLow.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'low-left', 'switch must not start with insufficient remaining budget');
  assert.ok(rowsA.some(r => r.path === wtLow.dir && r.action === 'keep' && /budget exceeded/.test(r.reason)));

  // Part B: remaining time before switch is sufficient (8s), budget expires before post-switch busy -> post-switch busy still gets positive timeout and restores branch!
  const wtPost = f.addBranchCommit('post-expired', 'p.txt', '2\n');
  let clockB = 4_000_000;
  let busyCall = 0;
  let postBusyTimeout = null;
  const rowsB = releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1568',
    mergedBranch: 'post-expired',
    cwd: f.base,
    budgetMs: 20_000,
    now: () => clockB,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readPulls: () => { clockB += 12_000; return mkPr(2, 'post-expired'); }, // 8s left (>= 5s min)
    readBusy: opts => {
      busyCall += 1;
      if (busyCall === 1) return { cwds: [], commands: [] };
      // Simulate switch taking 15s so budget is already expired (-7s) when post-switch busy runs!
      clockB += 15_000;
      postBusyTimeout = opts?.timeoutMs;
      return { cwds: [wtPost.dir], commands: [] };
    },
  });
  assert.ok(postBusyTimeout > 0, `post-switch readBusy must receive fixed positive timeout even after budget expired, got ${postBusyTimeout}`);
  assert.equal(git(wtPost.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'post-expired', 'post-switch busy must restore branch even after budget expired');
  assert.equal(git(wtPost.dir, 'rev-parse', 'HEAD'), wtPost.sha);
  assert.ok(rowsB.some(r => r.path === wtPost.dir && r.action === 'keep' && /after switch; restored/.test(r.reason)));
});

test('MONO-1568: cheap local checks run before GitHub (no readPulls for dirty, in-progress, ignored, other-repo, locked, or already-on-main copies)', t => {
  const f = makeTempGitFixture(t);
  const wtDirty = f.addBranchCommit('ch-dirty', 'd.txt', '1\n');
  fs.writeFileSync(path.join(wtDirty.dir, 'd.txt'), 'modified\n');

  const wtIgnored = f.addBranchCommit('ch-ignored', 'i.txt', '1\n');
  fs.writeFileSync(path.join(wtIgnored.dir, '.env.local'), 'SECRET=1\n');

  const wtRebase = f.addBranchCommit('ch-rebase', 'r.txt', '1\n');
  const rebaseGitDir = path.resolve(wtRebase.dir, git(wtRebase.dir, 'rev-parse', '--git-dir'));
  fs.mkdirSync(path.join(rebaseGitDir, 'rebase-merge'), { recursive: true });

  const wtLocked = f.addBranchCommit('ch-locked', 'l.txt', '1\n');
  git(f.repo, 'worktree', 'lock', wtLocked.dir);

  const wtOtherRepo = f.addBranchCommit('ch-other', 'o.txt', '1\n');
  fs.rmSync(wtOtherRepo.dir, { recursive: true, force: true });
  git(f.base, 'clone', f.bare, wtOtherRepo.dir);

  const wtOnMain = path.join(f.wbWorktrees, 'wt-on-main');
  git(f.repo, 'worktree', 'add', '--detach', wtOnMain, f.mainSha);

  const wtClean = f.addBranchCommit('ch-clean', 'c.txt', '1\n');
  const queriedShas = [];

  releaseMergedWorktrees({
    root: f.stateRoot,
    repo: 'test/product',
    worktree: f.repo,
    issue: 'MONO-1568',
    cwd: f.base,
    worktreesDir: path.join(f.home, '.linear', 'local-coding-worker', 'worktrees'),
    readDefaultBranch: () => 'main',
    readBusy: () => ({ cwds: [], commands: [] }),
    readPulls: sha => {
      queriedShas.push(sha);
      return sha === wtClean.sha
        ? [{ number: 99, state: 'closed', merged_at: '2027-01-02T10:00:00Z', merge_commit_sha: f.mainSha, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'ch-clean', repo: { full_name: 'test/product' } } }]
        : [];
    },
  });

  assert.deepEqual(queriedShas, [wtClean.sha], 'readPulls must only be called for clean non-main worktree');
  assert.equal(git(wtClean.dir, 'rev-parse', 'HEAD'), f.mainSha);
  assert.equal(git(wtDirty.dir, 'rev-parse', 'HEAD'), wtDirty.sha);
  assert.equal(git(wtIgnored.dir, 'rev-parse', 'HEAD'), wtIgnored.sha);
  assert.equal(git(wtRebase.dir, 'rev-parse', 'HEAD'), wtRebase.sha);
  assert.equal(git(wtLocked.dir, 'rev-parse', 'HEAD'), wtLocked.sha);
});

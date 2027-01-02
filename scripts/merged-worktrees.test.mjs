import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  findSuspiciousIgnoredFile,
  isSuspiciousIgnoredPath,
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

test('selectMergedPr enforces merged_at, default branch, no open PR, and matching branch or detached', () => {
  const merged = { number: 10, state: 'closed', merged_at: '2027-01-02T10:00:00Z', base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'sasha/mono-1' } };
  const open = { number: 11, state: 'open', merged_at: null, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'sasha/mono-2' } };
  const closedUnmerged = { number: 12, state: 'closed', merged_at: null, base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'sasha/mono-3' } };
  const nonMain = { number: 13, state: 'closed', merged_at: '2027-01-02T10:00:00Z', base: { ref: 'release', repo: { full_name: 'test/product' } }, head: { ref: 'sasha/mono-4' } };

  assert.equal(selectMergedPr([], { repo: 'test/product', defaultBranch: 'main', branch: null }).ok, false);
  assert.equal(selectMergedPr([merged], { repo: 'test/product', defaultBranch: 'main', branch: null }).ok, true);
  assert.equal(selectMergedPr([merged], { repo: 'test/product', defaultBranch: 'main', branch: 'sasha/mono-1' }).ok, true);
  assert.equal(selectMergedPr([merged], { repo: 'test/product', defaultBranch: 'main', branch: 'other-branch' }).ok, false);
  assert.equal(selectMergedPr([merged, open], { repo: 'test/product', defaultBranch: 'main', branch: 'sasha/mono-1' }).ok, false);
  assert.equal(selectMergedPr([open], { repo: 'test/product', defaultBranch: 'main', branch: 'sasha/mono-2' }).ok, false);
  assert.equal(selectMergedPr([closedUnmerged], { repo: 'test/product', defaultBranch: 'main', branch: 'sasha/mono-3' }).ok, false);
  assert.equal(selectMergedPr([nonMain], { repo: 'test/product', defaultBranch: 'main', branch: 'sasha/mono-4' }).ok, false);
});

test('isSuspiciousIgnoredPath flags env/keys/local configs and ignores build/dependency folders and OS noise', () => {
  for (const keep of ['.env', '.env.local', 'apps/web/.env.production', '.envrc', 'certs/dev.pem', 'secrets/api.txt', '.claude/settings.local.json', '.agents/mono.choices.json', 'config/local.json', 'keys/id_rsa', 'service-account.json']) {
    assert.equal(isSuspiciousIgnoredPath(keep), true, `expected suspicious: ${keep}`);
  }
  for (const allow of ['node_modules/pkg/.env', 'apps/web/node_modules/dotenv/.env', 'dist/config.json', 'build/settings.json', 'target/debug/app', '.next/cache/token.json', 'coverage/lcov.info', '.DS_Store', 'debug.log']) {
    assert.equal(isSuspiciousIgnoredPath(allow), false, `expected allowed: ${allow}`);
  }
});

test('findSuspiciousIgnoredFile skips build/dep dirs and blocks ignored config/key files not in main', t => {
  const f = makeTempGitFixture(t);
  const wt = f.addBranchCommit('feat-ignored', 'f.txt', 'hello\n');
  fs.mkdirSync(path.join(wt.dir, 'node_modules', 'dotenv'), { recursive: true });
  fs.writeFileSync(path.join(wt.dir, 'node_modules', 'dotenv', '.env'), 'INSIDE_DEP=1\n');
  fs.mkdirSync(path.join(wt.dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(wt.dir, 'dist', 'config.json'), '{}\n');
  fs.writeFileSync(path.join(wt.dir, '.DS_Store'), 'junk');
  fs.writeFileSync(path.join(wt.dir, 'run.log'), 'log');
  assert.equal(findSuspiciousIgnoredFile(wt.dir, 'refs/remotes/origin/main').ok, true);

  fs.writeFileSync(path.join(wt.dir, '.env.local'), 'SECRET=1\n');
  const blockedEnv = findSuspiciousIgnoredFile(wt.dir, 'refs/remotes/origin/main');
  assert.equal(blockedEnv.ok, false);
  assert.match(blockedEnv.reason, /\.env\.local/);
  fs.unlinkSync(path.join(wt.dir, '.env.local'));

  fs.mkdirSync(path.join(wt.dir, 'secrets'), { recursive: true });
  fs.writeFileSync(path.join(wt.dir, 'secrets', 'token.txt'), 'abc\n');
  const blockedDir = findSuspiciousIgnoredFile(wt.dir, 'refs/remotes/origin/main');
  assert.equal(blockedDir.ok, false);
  assert.match(blockedDir.reason, /secrets\/token\.txt/);
});

test('releaseMergedWorktrees enforces 1-minute budget and re-reads cleanliness/HEAD right before switch', t => {
  const f = makeTempGitFixture(t);
  const wtA = f.addBranchCommit('task-a', 'a.txt', 'a\n');
  const wtB = f.addBranchCommit('task-b', 'b.txt', 'b\n');
  const wtC = f.addBranchCommit('task-c', 'c.txt', 'c\n');

  const pullsBySha = {
    [wtA.sha]: [{ number: 1, state: 'closed', merged_at: '2027-01-02T10:00:00Z', base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'task-a' } }],
    [wtB.sha]: [{ number: 2, state: 'closed', merged_at: '2027-01-02T10:00:00Z', base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'task-b' } }],
    [wtC.sha]: [{ number: 3, state: 'closed', merged_at: '2027-01-02T10:00:00Z', base: { ref: 'main', repo: { full_name: 'test/product' } }, head: { ref: 'task-c' } }],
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

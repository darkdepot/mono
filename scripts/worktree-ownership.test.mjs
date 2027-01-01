import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "./test-fixtures/shard.mjs";
import { fixtureGitEnv } from "./fixtures/workbench.mjs";
import { checkStandaloneWorktree, isRepoWorktree } from "./orchestrator/command-state.mjs";

test("MONO-862 isRepoWorktree distinguishes own linked worktrees from foreign repos, plain dirs, symlinks and forged gitfiles", t => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-retire-iswt-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const gitEnv = { ...fixtureGitEnv, PATH: process.env.PATH };
  const git = (cwd, ...args) => {
    const res = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], { env: gitEnv, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    return res.stdout.trim();
  };
  const initRepo = dir => {
    fs.mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
    git(dir, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "init");
  };
  const repoA = path.join(scratch, "repo-a"), repoB = path.join(scratch, "repo-b");
  initRepo(repoA); initRepo(repoB);
  const wt = path.join(repoA, ".worktrees", "Q-1");
  const sibling = path.join(repoA, ".worktrees", "Q-2");
  git(repoA, "worktree", "add", "-q", "-b", "mono/q-1", wt);
  git(repoA, "worktree", "add", "-q", "-b", "mono/q-2", sibling);

  assert.equal(isRepoWorktree(repoA, repoA), true);
  assert.equal(isRepoWorktree(repoA, wt), true);
  const prevGitDir = process.env.GIT_DIR, prevCommon = process.env.GIT_COMMON_DIR;
  t.after(() => {
    if (prevGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = prevGitDir;
    if (prevCommon === undefined) delete process.env.GIT_COMMON_DIR; else process.env.GIT_COMMON_DIR = prevCommon;
  });
  process.env.GIT_DIR = path.join(repoA, ".git");
  process.env.GIT_COMMON_DIR = path.join(repoA, ".git");
  assert.equal(isRepoWorktree(repoA, repoB), false);
  delete process.env.GIT_DIR; delete process.env.GIT_COMMON_DIR;

  const wtB = path.join(scratch, "wt-b");
  git(repoB, "worktree", "add", "-q", "-b", "mono/b", wtB);
  assert.equal(isRepoWorktree(repoA, wtB), false);

  const linkWt = path.join(repoA, ".worktrees", "Q-link");
  fs.symlinkSync(wt, linkWt);
  assert.equal(isRepoWorktree(repoA, linkWt), false);
  assert.equal(isRepoWorktree(repoA, `${linkWt}/`), false);
  const dangling = path.join(repoA, ".worktrees", "Q-dangling");
  fs.symlinkSync(path.join(scratch, "missing"), dangling);
  assert.equal(isRepoWorktree(repoA, dangling), false);
  assert.equal(isRepoWorktree(repoA, path.join(repoA, ".worktrees", "Q-missing")), false);

  const plain = path.join(repoA, ".worktrees", "Q-plain");
  fs.mkdirSync(plain, { recursive: true });
  assert.equal(isRepoWorktree(repoA, plain), false);

  fs.writeFileSync(path.join(plain, ".git"), "gitdir: ../../.git\n");
  assert.equal(isRepoWorktree(repoA, plain), false);
  fs.writeFileSync(path.join(plain, ".git"), fs.readFileSync(path.join(sibling, ".git"), "utf8"));
  assert.equal(isRepoWorktree(repoA, plain), false);

  fs.rmSync(path.join(plain, ".git"));
  fs.symlinkSync(path.join(wt, ".git"), path.join(plain, ".git"));
  assert.equal(isRepoWorktree(repoA, plain), false);

  git(repoA, "worktree", "remove", "--force", wt);
  initRepo(wt);
  assert.equal(isRepoWorktree(repoA, wt), false);

  const savedGitConfig = fs.readFileSync(path.join(repoA, ".git", "config"), "utf8");
  fs.writeFileSync(path.join(repoA, ".git", "config"), "[broken\n");
  assert.throws(() => checkStandaloneWorktree({ worktree: wt }), /not a worktree/u);
  assert.throws(() => checkStandaloneWorktree({ worktree: `${wt}/` }), /not a worktree/u);
  fs.rmSync(wt, { recursive: true, force: true });
  assert.doesNotThrow(() => checkStandaloneWorktree({ worktree: wt }));
  fs.writeFileSync(path.join(repoA, ".git", "config"), savedGitConfig);
  const nonGit = path.join(scratch, "worktree");
  fs.mkdirSync(nonGit, { recursive: true });
  assert.doesNotThrow(() => checkStandaloneWorktree({ worktree: nonGit }));
});

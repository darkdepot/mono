// MONO-543: a new attempt on an existing task branch merges the pinned BASE (fresh main) itself, as a merge commit,
// or refuses with a reason and leaves branch, index, files, the server and the attempt counter as they were.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { requireCleanTree } from "../gate.mjs";

const NETWORK_TIMEOUT_MS = 60_000;
const SAFE = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
// No password prompt on the network calls: no terminal, no credential manager window, a fixed time limit.
const networkEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" });
const run = (cwd, args, options = {}) => spawnSync("git", [...SAFE, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...options });
const git = (cwd, ...args) => {
  const result = run(cwd, args);
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${(result.stderr || result.stdout || "").trim()}`);
  return result.stdout.trim();
};
const UNCHANGED = "nothing changed, attempt not spent";
const refuse = reason => { throw new Error(`launch merge refused: ${reason}; ${UNCHANGED}`); };
const failure = result => (result.error?.code === "ETIMEDOUT" ? `no answer within ${NETWORK_TIMEOUT_MS / 1000} s` : (result.stderr || result.error?.message || `exit ${result.status}`).trim().split("\n").at(-1));

// The first network call of a dispatch (under dispatch.lock).
export function fetchMain(repo) {
  const result = run(repo, ["fetch", "origin", "main"], { env: networkEnv(), timeout: NETWORK_TIMEOUT_MS });
  if (result.status !== 0 || result.error) throw new Error(`dispatch refused: remote unreachable on git fetch origin main (${failure(result)}); ${UNCHANGED}`);
}

// Author and committer come from git settings, never from auto-detection (user.useConfigOnly); checked even when no commit is needed.
export function requireAuthor(cwd) {
  for (const kind of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
    const result = run(cwd, ["-c", "user.useConfigOnly=true", "var", kind]);
    if (result.status !== 0) refuse(`commit ${kind === "GIT_AUTHOR_IDENT" ? "author" : "committer"} is not configured in git (set user.name and user.email; auto-detection is off)`);
  }
}

// A branch without a worktree gets one on that branch; a branch checked out elsewhere refuses; no branch starts at BASE.
export function prepareWorktree(repo, worktree, branch, base) {
  if (fs.existsSync(worktree)) return { created: false };
  if (run(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).status !== 0) {
    git(repo, "worktree", "add", "-b", branch, worktree, base);
    return { created: true, existingBranch: false };
  }
  const blocks = git(repo, "worktree", "list", "--porcelain").split("\n\n");
  const holder = blocks.find(block => block.split("\n").includes(`branch refs/heads/${branch}`));
  if (holder) refuse(`branch ${branch} is checked out in another worktree: ${holder.split("\n")[0].replace(/^worktree /u, "")}`);
  git(repo, "worktree", "add", worktree, branch);
  return { created: true, existingBranch: true };
}

const nulList = text => text.split("\0").filter(Boolean);
const raw = (cwd, ...args) => {
  const result = run(cwd, args);
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${(result.stderr || "").trim()}`);
  return result.stdout;
};
const ignoredFiles = worktree => nulList(raw(worktree, "ls-files", "-z", "--others", "--ignored", "--exclude-standard"));
// What changed in the tree since the launch merge: every status entry except ignored files the merge made visible.
export function launchTreeChanges(worktree, state) {
  const allowed = new Set(state?.ignored ?? []), entries = [], parts = raw(worktree, "status", "--porcelain=v1", "-z", "--untracked-files=all").split("\0");
  for (let index = 0; index < parts.length; index++) {
    if (!parts[index]) continue;
    entries.push(parts[index]);
    if (/^[RC]/u.test(parts[index])) index++;
  }
  return entries.filter(entry => !(entry.startsWith("?? ") && allowed.has(entry.slice(3)))).map(entry => entry.slice(3));
}

// Called first in beforeStart (under launch.lock, after the registry and limit checks), before pre-application.
export function mergeBaseOnLaunch({ worktree, branch, base, issue, attempt }) {
  const originalHead = git(worktree, "rev-parse", "HEAD");
  requireAuthor(worktree);
  try { requireCleanTree(worktree); } catch (error) { refuse(error.message); }
  const state = { originalHead, commit: null, ignored: [] };
  if (run(worktree, ["merge-base", "--is-ancestor", base, "HEAD"]).status === 0) return state;
  // Paths of ignored files, one by one, without reading them: the same paths after the merge do not stop a rollback.
  state.ignored = ignoredFiles(worktree);
  const merged = run(worktree, ["merge-tree", "--write-tree", "--name-only", "-z", "--no-messages", "HEAD", base]);
  const [tree, ...conflicts] = nulList(merged.stdout ?? "");
  if (merged.status === 1 && /^[0-9a-f]{40,64}$/u.test(tree ?? "")) refuse(`conflict with main in: ${[...new Set(conflicts)].join(", ")}`);
  if (merged.status !== 0 || !/^[0-9a-f]{40,64}$/u.test(tree ?? "")) refuse(`git merge-tree failed: ${(merged.stderr || merged.stdout || "").trim()}`);
  const tracked = revision => new Set(nulList(git(worktree, "ls-tree", "-r", "-z", "--name-only", revision)));
  const before = tracked("HEAD"), after = tracked(tree);
  // Git treats ignored files as expendable: refuse when a new tracked path takes an ignored file's place, its parent's or its child's.
  const lineage = name => name.split("/").map((_, index, parts) => parts.slice(0, index + 1).join("/"));
  const ignored = new Set(state.ignored), added = [...after].filter(name => !before.has(name));
  const hit = state.ignored.find(file => lineage(file).some(name => after.has(name) && !before.has(name))) ?? added.flatMap(lineage).find(name => ignored.has(name));
  if (hit) refuse(`the merge would overwrite ignored file ${hit}`);
  const commit = git(worktree, "commit-tree", tree, "-p", originalHead, "-p", base, "-m", `Merge main ${base.slice(0, 12)} into ${branch} (launch of ${issue} a${attempt})`);
  // Fresh, right before the branch changes: no server branch, or its tip is local and an ancestor of HEAD.
  const remote = run(worktree, ["ls-remote", "origin", `refs/heads/${branch}`], { env: networkEnv(), timeout: NETWORK_TIMEOUT_MS });
  if (remote.status !== 0 || remote.error) refuse(`remote unreachable on git ls-remote (${failure(remote)})`);
  const tip = remote.stdout.split("\n").map(line => line.split("\t")).find(([, ref]) => ref === `refs/heads/${branch}`)?.[0];
  if (tip && (run(worktree, ["cat-file", "-e", `${tip}^{commit}`]).status !== 0 || run(worktree, ["merge-base", "--is-ancestor", tip, originalHead]).status !== 0))
    refuse(`origin/${branch} has commits that are not in the local branch (tip ${tip.slice(0, 12)})`);
  const forward = run(worktree, ["merge", "--ff-only", "--no-overwrite-ignore", "--no-edit", "--quiet", commit]);
  if (forward.status !== 0 || git(worktree, "rev-parse", "HEAD") !== commit) {
    if (git(worktree, "rev-parse", "HEAD") === originalHead) refuse(`fast-forward to the merge failed: ${(forward.stderr || "").trim()}`);
    throw new Error(`launch merge failed after moving the branch: ${(forward.stderr || "").trim()}; inspect ${worktree}`);
  }
  state.commit = commit;
  return state;
}

// A refusal before the attempt is recorded, after pre-application was undone: back to the original HEAD only when HEAD
// is still the launch merge and the tree is clean (ignored files that became visible with the merge do not count).
// Returns the words of the outcome; only the unpublished launch commit is removed.
export function rollbackLaunchMerge(worktree, state) {
  if (!state?.commit) return null;
  const kept = reason => `launch merge kept: ${reason}; branch at ${state.commit.slice(0, 12)}, original head ${state.originalHead.slice(0, 12)}`;
  if (git(worktree, "rev-parse", "HEAD") !== state.commit) return kept("HEAD is no longer the launch merge");
  const before = launchTreeChanges(worktree, state);
  if (before.length) return kept(`the tree changed after the merge: ${before.join(", ")}`);
  git(worktree, "reset", "--quiet", "--hard", state.originalHead);
  const after = launchTreeChanges(worktree, state);
  if (git(worktree, "rev-parse", "HEAD") !== state.originalHead || after.length || run(worktree, ["diff", "--cached", "--quiet", state.originalHead]).status !== 0)
    return `launch merge rollback incomplete: branch at ${git(worktree, "rev-parse", "HEAD").slice(0, 12)}, expected ${state.originalHead.slice(0, 12)}${after.length ? `; changed: ${after.join(", ")}` : ""}`;
  return `launch merge undone: branch back at ${state.originalHead.slice(0, 12)}`;
}

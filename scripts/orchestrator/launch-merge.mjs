// MONO-543: a new attempt on an existing task branch merges the pinned BASE (fresh main) itself, as a merge commit,
// or refuses with a reason and leaves branch, index, files, the server and the attempt counter as they were.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { cleanTree } from "../gate.mjs";

const NETWORK_TIMEOUT_MS = 60_000;
const SAFE = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
// No password prompt on the network calls: no terminal (own session, so SSH has no /dev/tty), no credential manager
// window, an asking program that fails, a fixed time limit. Credential helpers and SSH agents still answer.
const networkEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_ASKPASS: "false", SSH_ASKPASS_REQUIRE: "never" });
const NETWORK = () => ({ env: networkEnv(), timeout: NETWORK_TIMEOUT_MS, detached: true });
const run = (cwd, args, options = {}) => spawnSync("git", [...SAFE, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, ...options });
const raw = (cwd, ...args) => {
  const result = run(cwd, args);
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${(result.stderr || result.stdout || "").trim()}`);
  return result.stdout;
};
const git = (cwd, ...args) => raw(cwd, ...args).trim();
const nulList = text => text.split("\0").filter(Boolean);
export const onBranch = (worktree, branch) => run(worktree, ["symbolic-ref", "-q", "HEAD"]).stdout?.trim() === `refs/heads/${branch}`;
const UNCHANGED = "nothing changed, attempt not spent";
const refuse = reason => { throw new Error(`launch merge refused: ${reason}; ${UNCHANGED}`); };
const failure = result => (result.error?.code === "ETIMEDOUT" ? `no answer within ${NETWORK_TIMEOUT_MS / 1000} s` : (result.stderr || result.error?.message || `exit ${result.status}`).trim().split("\n").at(-1));

// The first network call of a dispatch (under dispatch.lock); the explicit refspec updates origin/main whatever the remote's fetch settings.
export function fetchMain(repo) {
  const result = run(repo, ["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"], NETWORK());
  if (result.status !== 0 || result.error) throw new Error(`dispatch refused: remote unreachable on git fetch origin main (${failure(result)}); ${UNCHANGED}`);
}

// MONO-1275: a takeover continues the open PR on its own branch. A missing local branch starts at origin's, one
// that is only behind fast-forwards to it; local commits or uncommitted changes stay for the worker.
export function fetchTaskBranch(repo, branch) {
  if (branch === "main" || run(repo, ["check-ref-format", "--branch", branch]).status !== 0) throw new Error(`dispatch refused: --branch ${branch} is not a task branch; ${UNCHANGED}`);
  const remote = `refs/remotes/origin/${branch}`, local = `refs/heads/${branch}`;
  const result = run(repo, ["fetch", "origin", `+${local}:${remote}`], NETWORK());
  if (result.status !== 0 || result.error) throw new Error(`dispatch refused: no branch ${branch} on origin (${failure(result)}); ${UNCHANGED}`);
  const old = run(repo, ["rev-parse", "--verify", "--quiet", local]).stdout?.trim();
  if (!old) return void git(repo, "branch", branch, remote);
  if (run(repo, ["merge-base", "--is-ancestor", local, remote]).status !== 0) return;
  const holder = raw(repo, "worktree", "list", "--porcelain").split("\n\n").find(block => block.split("\n").includes(`branch ${local}`));
  if (!holder) return void git(repo, "update-ref", local, remote, old);
  const tree = holder.split("\n")[0].replace(/^worktree /u, "");
  if (!raw(tree, "status", "--porcelain").trim()) {
    const ff = run(tree, ["merge", "--ff-only", "--no-overwrite-ignore", "-q", remote]);
    if (ff.status !== 0) {
      const detail = (ff.stderr || ff.stdout || `exit ${ff.status}`).trim().replace(/\s+/g, " ");
      throw new Error(`dispatch refused: cannot fast-forward ${branch} to origin/${branch} (${detail}); ${UNCHANGED}`);
    }
  }
}

// Author and committer come from git settings (or Git's own GIT_AUTHOR_*/GIT_COMMITTER_* variables), never from
// auto-detection (user.useConfigOnly); checked even when no commit follows.
export function requireAuthor(cwd) {
  for (const kind of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
    const result = run(cwd, ["-c", "user.useConfigOnly=true", "var", kind]);
    if (result.status !== 0) refuse(`commit ${kind === "GIT_AUTHOR_IDENT" ? "author" : "committer"} is not configured in git (set user.name and user.email; auto-detection is off)`);
  }
}

// A branch without a worktree gets one on that branch; a branch checked out elsewhere refuses; no branch starts at BASE.
// An existing path must be a worktree of its own, not a directory inside another checkout.
export function prepareWorktree(repo, worktree, branch, base) {
  if (fs.existsSync(worktree)) {
    const top = run(worktree, ["rev-parse", "--show-toplevel"]), common = cwd => run(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout?.trim();
    if (top.status !== 0 || fs.realpathSync(top.stdout.trim()) !== fs.realpathSync(worktree) || !common(worktree) || fs.realpathSync(common(worktree)) !== fs.realpathSync(common(repo)))
      refuse(`${worktree} exists but is not a worktree of this repository`);
    return { created: false };
  }
  // A checkout runs smudge filters: the task-writable repository settings must not name any before one.
  refuseExecutableSettings(repo, FILTERS);
  if (run(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).status !== 0) {
    git(repo, "worktree", "add", "-b", branch, worktree, base);
    return { created: true, existingBranch: false };
  }
  const blocks = raw(repo, "worktree", "list", "--porcelain").split("\n\n");
  const holder = blocks.find(block => block.split("\n").includes(`branch refs/heads/${branch}`));
  if (holder) refuse(`branch ${branch} is checked out in another worktree: ${holder.split("\n")[0].replace(/^worktree /u, "")}`);
  git(repo, "worktree", "add", worktree, branch);
  return { created: true, existingBranch: true, head: git(worktree, "rev-parse", "HEAD") };
}

// A worktree this dispatch created on an existing branch goes away again when the dispatch refuses, while untouched.
export function removeCreatedWorktree(repo, worktree, created) {
  if (!created?.existingBranch || !fs.existsSync(worktree)) return;
  if (git(worktree, "rev-parse", "HEAD") !== created.head || launchTreeChanges(worktree, null).length || ignoredFiles(worktree).length) return;
  run(repo, ["worktree", "remove", worktree]);
}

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

// Repository settings the task can write must not run programs with the orchestrator's rights during the merge.
const FILTERS = "^filter\\..*\\.(clean|smudge|process)$", RUNNERS = "^(merge\\..*\\.driver|filter\\..*\\.(clean|smudge|process))$";
function refuseExecutableSettings(worktree, pattern = RUNNERS) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const result = run(worktree, ["config", "--null", "--name-only", "--get-regexp", pattern], { env });
  if (![0, 1].includes(result.status)) refuse(`cannot read the repository's git settings: ${(result.stderr || "").trim()}`);
  const names = nulList(result.stdout ?? "");
  if (names.length) refuse(`repository git settings run programs during a checkout or merge: ${names.join(", ")}`);
}

// Called first in beforeStart (under launch.lock, after the registry and limit checks), before pre-application.
// `keepChanges` (MONO-1246): uncommitted work stays as it is, and the worker merges main after committing it.
export function mergeBaseOnLaunch({ worktree, branch, base, issue, attempt, keepChanges = false }) {
  const originalHead = git(worktree, "rev-parse", "HEAD");
  requireAuthor(worktree);
  let dirty;
  try { dirty = !cleanTree(worktree); } catch (error) { refuse(error.message); }
  if (dirty && !keepChanges) refuse("working tree is dirty");
  const state = { originalHead, commit: null, ignored: [], deferred: false, conflicts: [], conflictDetail: null };
  if (run(worktree, ["merge-base", "--is-ancestor", base, "HEAD"]).status === 0) return state;
  if (dirty) return { ...state, deferred: true, dirty };
  refuseExecutableSettings(worktree);
  // Paths of ignored files, one by one, without reading them: the same paths after the merge do not stop a rollback.
  state.ignored = ignoredFiles(worktree);
  // Output: the tree, the conflicted paths, an empty field, then Git's messages.
  const merged = run(worktree, ["merge-tree", "--write-tree", "--name-only", "-z", "HEAD", base]);
  const [head = "", ...messages] = (merged.stdout ?? "").split("\0\0");
  const [tree, ...conflicts] = nulList(head);
  const treeOk = /^[0-9a-f]{40,64}$/u.test(tree ?? "");
  const said = messages.join("\n").replace(/\0/gu, " ").trim();
  // MONO-738: on conflict with main, leave the branch clean at originalHead and let the worker merge and resolve it.
  if (merged.status === 1 && treeOk) {
    return { ...state, deferred: true, conflicts: [...new Set(conflicts)], conflictDetail: said || null };
  }
  if (merged.status !== 0 || !treeOk) refuse(`git merge-tree failed: ${(merged.stderr || said || "").trim()}`);
  const tracked = revision => new Set(nulList(raw(worktree, "ls-tree", "-r", "-z", "--name-only", revision)));
  const before = tracked("HEAD"), after = tracked(tree);
  // Git treats ignored files as expendable: refuse when a new tracked path takes an ignored file's place, its parent's or its child's.
  const lineage = name => name.split("/").map((_, index, parts) => parts.slice(0, index + 1).join("/"));
  const ignored = new Set(state.ignored), added = [...after].filter(name => !before.has(name));
  const hit = state.ignored.find(file => lineage(file).some(name => after.has(name) && !before.has(name))) ?? added.flatMap(lineage).find(name => ignored.has(name));
  if (hit) refuse(`the merge would overwrite ignored file ${hit}`);
  const commit = git(worktree, "commit-tree", tree, "-p", originalHead, "-p", base, "-m", `Merge main ${base.slice(0, 12)} into ${branch} (launch of ${issue} a${attempt})`);
  // Fresh, right before the branch changes: no server branch, or its tip is local and an ancestor of HEAD.
  const remote = run(worktree, ["ls-remote", "origin", `refs/heads/${branch}`], NETWORK());
  if (remote.status !== 0 || remote.error) refuse(`remote unreachable on git ls-remote (${failure(remote)})`);
  const tip = remote.stdout.split("\n").map(line => line.split("\t")).find(([, ref]) => ref === `refs/heads/${branch}`)?.[0];
  if (tip && (run(worktree, ["cat-file", "-e", `${tip}^{commit}`]).status !== 0 || run(worktree, ["merge-base", "--is-ancestor", tip, originalHead]).status !== 0))
    refuse(`origin/${branch} has commits that are not in the local branch (tip ${tip.slice(0, 12)})`);
  if (!onBranch(worktree, branch)) refuse(`the worktree is no longer on ${branch}`);
  const forward = run(worktree, ["merge", "--ff-only", "--no-overwrite-ignore", "--no-edit", "--quiet", commit]);
  if (forward.status !== 0 || git(worktree, "rev-parse", "HEAD") !== commit) {
    const reason = (forward.stderr || "").trim();
    if (git(worktree, "rev-parse", "HEAD") !== originalHead) throw new Error(`launch merge failed after moving the branch: ${reason}; inspect ${worktree}`);
    // Git refuses before writing when a change is in the way; anything left in the tree is not ours to discard.
    const leftovers = launchTreeChanges(worktree, state);
    if (leftovers.length || run(worktree, ["diff", "--cached", "--quiet", originalHead]).status !== 0)
      throw new Error(`launch merge failed: the fast-forward stopped (${reason}); branch at the original head, the tree differs in: ${leftovers.join(", ") || "the index"}; inspect ${worktree}; attempt not spent`);
    refuse(`fast-forward to the merge failed: ${reason}`);
  }
  state.commit = commit;
  return state;
}

// A refusal before the attempt is recorded, after pre-application was undone: back to the original HEAD only when the
// task branch is checked out at the launch merge and the tree is clean (ignored files the merge made visible do not count).
// Returns the words of the outcome; only the unpublished launch commit is removed.
export function rollbackLaunchMerge(worktree, state, branch) {
  if (!state?.commit) return null;
  const kept = reason => `launch merge kept: ${reason}; branch at ${state.commit.slice(0, 12)}, original head ${state.originalHead.slice(0, 12)}`;
  if (branch && !onBranch(worktree, branch)) return kept(`the worktree is no longer on ${branch}`);
  if (git(worktree, "rev-parse", "HEAD") !== state.commit) return kept("HEAD is no longer the launch merge");
  const before = launchTreeChanges(worktree, state);
  if (before.length) return kept(`the tree changed after the merge: ${before.join(", ")}`);
  // A file the original head tracks and the merge removed must not exist now (status does not show ignored files).
  const removed = nulList(raw(worktree, "diff", "--name-only", "-z", "--no-renames", "--diff-filter=D", state.originalHead, state.commit));
  // A directory there is the merge's own (main turned the file into a directory); anything else came back.
  const reappeared = removed.filter(name => { try { return !fs.lstatSync(path.join(worktree, name)).isDirectory(); } catch { return false; } });
  if (reappeared.length) return kept(`files the merge removed exist again: ${reappeared.join(", ")}`);
  // Where a file became a directory, ignored files inside it would go with the reset: keep the merge, delete nothing.
  const filled = removed.filter(name => { try { return fs.lstatSync(path.join(worktree, name)).isDirectory(); } catch { return false; } })
    .find(name => nulList(raw(worktree, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", name)).length);
  if (filled) return `launch merge rollback not done: ignored files appeared in ${filled}; branch at ${state.commit.slice(0, 12)}, original head ${state.originalHead.slice(0, 12)}`;
  // --keep refuses instead of overwriting a change made after the check above.
  const reset = run(worktree, ["reset", "--quiet", "--keep", state.originalHead]);
  if (reset.status !== 0) return kept(`git reset refused: ${(reset.stderr || "").trim()}`);
  const after = launchTreeChanges(worktree, state);
  if (git(worktree, "rev-parse", "HEAD") !== state.originalHead || after.length || run(worktree, ["diff", "--cached", "--quiet", state.originalHead]).status !== 0)
    return `launch merge rollback incomplete: branch at ${git(worktree, "rev-parse", "HEAD").slice(0, 12)}, expected ${state.originalHead.slice(0, 12)}${after.length ? `; changed: ${after.join(", ")}` : ""}`;
  return `launch merge undone: branch back at ${state.originalHead.slice(0, 12)}`;
}

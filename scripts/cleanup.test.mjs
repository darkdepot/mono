import "./test-fixtures/orphan-guard.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import EventEmitter from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ownerWatchdog } from "./test-fixtures/fixture-processes.mjs";
import { cleanAttempt, parseLsofCwds, parsePsCommands, readBusySnapshot, removeReviewSessions, removeWorktree, spawnWorktreeCleanup, worktreeVerdict } from "./cleanup.mjs";
import { retireFiles } from "./orchestrator/command-state.mjs";
import { attemptLockFile } from "./orchestrator/launch.mjs";
import { reviewSessionsDirectory, reviewSessionStore } from "./review-rounds.mjs";
import { SURFACE_REVISION, withLock } from "./runtime.mjs";

const BASE = "a".repeat(40), CONTRACT = "c".repeat(64);
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const makeScratch = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-cleanup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const makeScope = (root, name, content) => {
  const dir = path.join(root, name), home = path.join(dir, "codex-home-code-review.noindex");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "state.txt"), "x\n");
  if (content !== undefined) fs.writeFileSync(path.join(dir, "sessions.json"), typeof content === "string" ? content : JSON.stringify(content));
  return dir;
};

test("MONO-1176 removeReviewSessions removes only own real folders and preserves targets and non-matching entries", t => {
  const scratch = makeScratch(t), evidenceRoot = path.join(scratch, "evidence"), sessionsRoot = reviewSessionsDirectory(evidenceRoot);
  const pinsA1 = path.join(scratch, "root", "dispatch", "MONO-1-a1", "pins.json");
  const pinsA2 = path.join(scratch, "root", "dispatch", "MONO-1-a2", "pins.json");
  const pinsOther = path.join(scratch, "root", "dispatch", "MONO-2-a1", "pins.json");
  const own1 = makeScope(sessionsRoot, "scope-base-1", { pinsFile: pinsA1, base: BASE, contractDigest: CONTRACT, roles: {} });
  const own2 = makeScope(sessionsRoot, "scope-base-2", { pinsFile: pinsA1, base: "b".repeat(40), contractDigest: CONTRACT, roles: {} });
  const outsideFile = path.join(scratch, "outside-auth.json");
  fs.writeFileSync(outsideFile, '{"token":"keep"}\n');
  fs.symlinkSync(outsideFile, path.join(own1, "codex-home-code-review.noindex", "auth.json"));

  const keep = [
    makeScope(sessionsRoot, "other-a2", { pinsFile: pinsA2, roles: {} }),
    makeScope(sessionsRoot, "other-issue", { pinsFile: pinsOther, roles: {} }),
    makeScope(sessionsRoot, "null-pins", { pinsFile: null, roles: {} }),
    makeScope(sessionsRoot, "no-sessions"),
    makeScope(sessionsRoot, "broken-json", "{broken"),
  ];
  const symlinkTarget = path.join(scratch, "external-scope");
  fs.mkdirSync(symlinkTarget, { recursive: true });
  fs.writeFileSync(path.join(symlinkTarget, "sessions.json"), JSON.stringify({ pinsFile: pinsA1, roles: {} }));
  const symlinkChild = path.join(sessionsRoot, "linked-scope");
  fs.symlinkSync(symlinkTarget, symlinkChild);
  const symlinkSessions = makeScope(sessionsRoot, "linked-sessions");
  fs.symlinkSync(path.join(symlinkTarget, "sessions.json"), path.join(symlinkSessions, "sessions.json"));

  assert.deepEqual(removeReviewSessions({ evidenceRoot, pinsFile: pinsA1 }), { removed: 2, failed: [] });
  assert.equal(fs.existsSync(own1), false);
  assert.equal(fs.existsSync(own2), false);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), '{"token":"keep"}\n');
  for (const dir of [...keep, symlinkTarget, symlinkSessions]) assert.equal(fs.existsSync(dir), true, path.basename(dir));
  assert.equal(fs.lstatSync(symlinkChild).isSymbolicLink(), true);
  assert.deepEqual(removeReviewSessions(), { removed: 0, failed: [] });
  assert.deepEqual(removeReviewSessions({ evidenceRoot: "relative", pinsFile: pinsA1 }), { removed: 0, failed: [] });
  assert.deepEqual(removeReviewSessions({ evidenceRoot, pinsFile: "relative/pins.json" }), { removed: 0, failed: [] });
  assert.deepEqual(removeReviewSessions({ evidenceRoot: path.join(scratch, "missing"), pinsFile: pinsA1 }), { removed: 0, failed: [] });
});

test("MONO-1176 removeReviewSessions reports an unremovable folder without throwing and still removes siblings", { skip: isRoot ? "running as root" : false }, t => {
  const scratch = makeScratch(t), evidenceRoot = path.join(scratch, "evidence"), sessionsRoot = reviewSessionsDirectory(evidenceRoot);
  const pinsA1 = path.join(scratch, "root", "dispatch", "MONO-1-a1", "pins.json");
  const blocked = makeScope(sessionsRoot, "a-blocked", { pinsFile: pinsA1, roles: {} });
  const removable = makeScope(sessionsRoot, "b-removable", { pinsFile: pinsA1, roles: {} });
  fs.chmodSync(blocked, 0o500);
  try {
    const res = removeReviewSessions({ evidenceRoot, pinsFile: pinsA1 });
    assert.equal(res.removed, 1);
    assert.equal(res.failed.length, 1);
    assert.match(res.failed[0], /a-blocked/u);
    assert.equal(fs.existsSync(removable), false);
    assert.equal(fs.existsSync(blocked), true);
  } finally { fs.chmodSync(blocked, 0o700); }
});

test("MONO-1182 Mono deletes its own Codex conversations when it forgets them", async t => {
  const scratch = makeScratch(t), evidenceRoot = path.join(scratch, "evidence"), bin = path.join(scratch, "bin"), log = path.join(scratch, "deleted.log");
  const pinsFile = path.join(scratch, "root", "dispatch", "MONO-1-a1", "pins.json"), savedPath = process.env.PATH;
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh\necho "$*" >> '${log}'\n`, { mode: 0o700 });
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  t.after(() => { process.env.PATH = savedPath; });
  const id = n => `01a2a63b-3291-7420-9868-00000000000${n}`;
  const store = reviewSessionStore(evidenceRoot, { pinsFile, base: BASE, contractDigest: CONTRACT });
  const put = (n, role = "code-review", extra = {}) => store.put(role, { engine: "codex", sessionId: id(n), ...extra });
  put(1); put(1); // the resumed conversation is kept
  put(2); // replaced: 1 goes
  store.delete("code-review"); // 2 goes
  put(3); store.clear(); // 3 goes
  put(4); put(5, "claude", { engine: "claude" }); put(6, "older", { codexHome: "/old/codex-home" });
  assert.deepEqual(removeReviewSessions({ evidenceRoot, pinsFile }), { removed: 1, failed: [] }); // 4 goes, 5 and 6 are not ours to delete here
  const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").sort() : []);
  for (let n = 0; n < 100 && lines().length < 4; n += 1) await new Promise(done => setTimeout(done, 50));
  await new Promise(done => setTimeout(done, 200));
  assert.deepEqual(lines(), [1, 2, 3, 4].map(n => `delete --force ${id(n)}`));
});

const CLEANUP_SCRIPT = path.resolve("scripts/cleanup.mjs");
const RETIRE_SCRIPT = path.resolve("scripts/orchestrator/retire.mjs");
const git = (cwd, ...args) => {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
};
const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
const writeFile = (file, text = "x\n") => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const initNestedRepo = dir => {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q"); git(dir, "config", "user.email", "t@example.com"); git(dir, "config", "user.name", "Test");
  writeFile(path.join(dir, "lib.swift"), "let x = 1\n"); git(dir, "add", "."); git(dir, "commit", "-q", "-m", "pkg");
};
const spawnWaiter = async (t, { cwd, args = [], env = process.env, code = "console.log('ready'); setInterval(() => {}, 1000);" }) => {
  const child = spawn(process.execPath, ["-e", `${ownerWatchdog()}\n${code}`, ...args], { cwd, env, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  await new Promise((resolve, reject) => { child.once("error", reject); child.stdout.once("data", () => resolve()); });
  return child;
};

function makeWorktreeFixture(t, { issue = "MONO-1", attempt = 1, mode = "closeout", merge = "b".repeat(40), worktreePath = null, sub = "" } = {}) {
  const scratch = fs.realpathSync(makeScratch(t)), root = path.join(scratch, "root"), repo = path.join(scratch, sub, "repo");
  fs.mkdirSync(root, { recursive: true }); fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q"); git(repo, "config", "user.email", "t@example.com"); git(repo, "config", "user.name", "Test");
  writeFile(path.join(repo, ".gitignore"), "node_modules\n.next/\n.build/\ndist/\n.env\nlinked-dir\nplans/\nnext-env.d.ts\n*.tsbuildinfo\n.DS_Store\n");
  writeFile(path.join(repo, "tracked.txt"), "initial\n");
  git(repo, "add", "."); git(repo, "commit", "-q", "-m", "init");
  const branch = `owner/${issue.toLowerCase()}`, worktree = worktreePath ?? path.join(repo, ".worktrees", issue);
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  git(repo, "worktree", "add", "-q", "-b", branch, worktree, "HEAD");
  writeFile(path.join(worktree, "feature.txt"), "done\n");
  git(worktree, "add", "feature.txt"); git(worktree, "commit", "-q", "-m", "work");
  const head = git(worktree, "rev-parse", "HEAD"), files = retireFiles(root, issue, attempt);
  writeJson(files.receipt, { issue, attempt, mode, deployHead: head, deployRun: merge ? { head, pr: 1, merge, closedAt: "2026-12-24T00:00:00Z" } : { head, pr: 1 } });
  writeJson(path.join(files.archive, "entry.json"), { issue, attempt, stage: "mono-deliver", worktree });
  writeJson(path.join(root, "workers.json"), {});
  const jsonl = () => fs.existsSync(path.join(root, "cleanup.jsonl")) ? fs.readFileSync(path.join(root, "cleanup.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l)) : [];
  return { scratch, root, repo, worktree, branch, head, issue, attempt, jsonl };
}

test("MONO-1177 removes clean merged worktree with known caches, ignored symlinks, clean .build/checkouts, --dry-run", async t => {
  const f = makeWorktreeFixture(t), busy = { cwds: [], commands: [] };
  writeFile(path.join(f.worktree, "node_modules/pkg/index.js"), "module.exports = 1;\n");
  writeFile(path.join(f.worktree, ".next/cache/build.bin"), "x".repeat(4096));
  for (const name of ["next-env.d.ts", "tsconfig.tsbuildinfo", ".DS_Store"]) writeFile(path.join(f.worktree, name), "ok\n");
  const dry = spawnSync(process.execPath, [CLEANUP_SCRIPT, "--root", f.root, "--issue", f.issue, "--attempt", "1", "--dry-run"], { encoding: "utf8" });
  assert.equal(dry.status, 0, dry.stderr); assert.equal(JSON.parse(dry.stdout.trim()).action, "remove");
  assert.equal(fs.existsSync(f.worktree), true); assert.equal(fs.existsSync(path.join(f.root, "cleanup.jsonl")), false);

  const res = await cleanAttempt(f.root, f.issue, 1);
  assert.equal(res.action, "remove"); assert.ok(res.files > 0 && res.bytes > 0);
  assert.equal(fs.existsSync(f.worktree), false);
  assert.equal(git(f.repo, "rev-parse", "--verify", `refs/heads/${f.branch}`), f.head);
  assert.equal(git(f.repo, "worktree", "list", "--porcelain").includes(f.worktree), false);
  assert.equal(f.jsonl().length, 1); assert.equal(f.jsonl()[0].action, "remove");

  const fEnv = makeWorktreeFixture(t, { issue: "MONO-2" }), extEnv = path.join(fEnv.scratch, "shared.env");
  writeFile(extEnv, "TOKEN=outside\n"); fs.symlinkSync(extEnv, path.join(fEnv.worktree, ".env"));
  assert.equal((await cleanAttempt(fEnv.root, "MONO-2", 1, { busy })).action, "remove");
  assert.equal(fs.existsSync(fEnv.worktree), false); assert.equal(fs.readFileSync(extEnv, "utf8"), "TOKEN=outside\n");

  const fDir = makeWorktreeFixture(t, { issue: "MONO-3" }), extDir = path.join(fDir.scratch, "shared-dir"), extFile = path.join(extDir, "keep.txt");
  writeFile(extFile, "dir-target\n"); fs.symlinkSync(extDir, path.join(fDir.worktree, "linked-dir"));
  assert.equal((await cleanAttempt(fDir.root, "MONO-3", 1, { busy })).action, "remove");
  assert.equal(fs.existsSync(fDir.worktree), false); assert.equal(fs.readFileSync(extFile, "utf8"), "dir-target\n");

  const fBuild = makeWorktreeFixture(t, { issue: "MONO-4" });
  initNestedRepo(path.join(fBuild.worktree, ".build/checkouts/pkg"));
  assert.equal((await cleanAttempt(fBuild.root, "MONO-4", 1, { busy })).action, "remove");
  assert.equal(fs.existsSync(fBuild.worktree), false);
});

test("MONO-1177 keeps worktree untouched on every safety guard and separates MONO-1 from MONO-10", async t => {
  const busy = { cwds: [], commands: [] };
  const expectKeep = async (f, opts = { busy }, pattern = null) => {
    const res = await cleanAttempt(f.root, f.issue, 1, opts);
    assert.equal(res.action, "keep", res.reason);
    if (pattern) assert.match(res.reason, pattern);
    assert.equal(fs.existsSync(f.worktree), true);
  };
  let f = makeWorktreeFixture(t); writeFile(path.join(f.worktree, "extra.txt"), "1\n"); git(f.worktree, "add", "extra.txt"); git(f.worktree, "commit", "-q", "-m", "extra"); await expectKeep(f);
  f = makeWorktreeFixture(t); writeFile(path.join(f.worktree, "tracked.txt"), "dirty\n"); await expectKeep(f); assert.equal(fs.readFileSync(path.join(f.worktree, "tracked.txt"), "utf8"), "dirty\n");
  f = makeWorktreeFixture(t); writeFile(path.join(f.worktree, "notes.txt"), "unsaved\n"); await expectKeep(f); assert.equal(fs.existsSync(path.join(f.worktree, "notes.txt")), true);
  f = makeWorktreeFixture(t); fs.symlinkSync(f.scratch, path.join(f.worktree, "untracked-link")); await expectKeep(f);
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    f = makeWorktreeFixture(t); git(f.worktree, "update-index", flag, "tracked.txt"); writeFile(path.join(f.worktree, "tracked.txt"), "hidden\n"); await expectKeep(f);
  }
  f = makeWorktreeFixture(t); git(f.repo, "worktree", "lock", f.worktree); assert.equal(worktreeVerdict({ worktree: f.worktree, mergedHead: f.head, busy }).action, "keep"); await expectKeep(f, { busy }, /locked/u);
  f = makeWorktreeFixture(t); await spawnWaiter(t, { cwd: f.worktree }); await expectKeep(f, {}, /cwd/u);
  f = makeWorktreeFixture(t); await spawnWaiter(t, { cwd: f.scratch, args: ["--", f.worktree] }); await expectKeep(f, {}, /command line/u);
  f = makeWorktreeFixture(t); await expectKeep(f, { busy: null }, /unavailable/u);
  assert.equal(parseLsofCwds("p999\nfcwd\nn/tmp/other\n", 123), null);
  assert.deepEqual(parseLsofCwds("p123\nfcwd\nn/tmp/self\np999\nf4\nn/tmp/open.txt\n", 123), ["/tmp/open.txt"]);
  assert.equal(parsePsCommands("  999 S node other.js\n", 123), null);
  assert.deepEqual(parsePsCommands("  123 S node self.js\n  999 S node other.js\n  998 Z zombie\n", 123), ["node other.js"]);
  await expectKeep(f, { busy: { cwds: parseLsofCwds("p999\nfcwd\nn/other\n", 123), commands: [] } }, /unavailable/u);
  await expectKeep(f, { busy: { cwds: [], commands: parsePsCommands("999 S other\n", 123) } }, /unavailable/u);
  f = makeWorktreeFixture(t); writeJson(path.join(f.root, "workers.json"), { [f.issue]: { issue: f.issue, attempt: 1 } }); await expectKeep(f, { busy }, /workers\.json/u);
  f = makeWorktreeFixture(t); await withLock(attemptLockFile(f.root, f.issue), () => expectKeep(f, { busy }, /lock/u));
  for (const mode of ["retry", "cancel"]) await expectKeep(makeWorktreeFixture(t, { mode }));
  await expectKeep(makeWorktreeFixture(t, { merge: null }));
  const outside = path.join(fs.realpathSync(makeScratch(t)), "elsewhere", "MONO-1");
  f = makeWorktreeFixture(t, { worktreePath: outside });
  const mainV = worktreeVerdict({ worktree: f.repo, mergedHead: git(f.repo, "rev-parse", "HEAD"), busy });
  assert.equal(mainV.action, "keep"); assert.match(mainV.reason, /main worktree/u);
  await expectKeep(f); assert.equal(fs.existsSync(outside), true);
  f = makeWorktreeFixture(t);
  writeJson(path.join(retireFiles(f.root, f.issue, 1).archive, "entry.json"), { issue: f.issue, attempt: 1, worktree: f.repo });
  await expectKeep(f); assert.equal(fs.existsSync(f.repo), true);
  f = makeWorktreeFixture(t, { issue: "MONO-1" });
  const wt10 = path.join(f.repo, ".worktrees", "MONO-10");
  git(f.repo, "worktree", "add", "-q", "-b", "owner/mono-10", wt10, "HEAD");
  await spawnWaiter(t, { cwd: wt10 }); await spawnWaiter(t, { cwd: f.scratch, args: ["--", wt10] });
  assert.equal((await cleanAttempt(f.root, "MONO-1", 1)).action, "remove");
  assert.equal(fs.existsSync(f.worktree), false); assert.equal(fs.existsSync(wt10), true);
});

test("MONO-1234 MONO-1243 an ignored folder with nothing but empty folders does not hold a merged copy, anything worth keeping still does", async t => {
  const busy = { cwds: [], commands: [] };
  const withEmpty = issue => { const f = makeWorktreeFixture(t, { issue }); fs.mkdirSync(path.join(f.worktree, "plans/run-1/logs"), { recursive: true }); return f; };
  const gone = withEmpty("MONO-1");
  assert.deepEqual(worktreeVerdict({ worktree: gone.worktree, mergedHead: gone.head, busy }), { action: "remove", reason: "clean merged worktree", trim: [] });
  assert.equal((await cleanAttempt(gone.root, gone.issue, 1, { busy })).action, "remove");
  assert.equal(fs.existsSync(gone.worktree), false);
  assert.equal(git(gone.repo, "worktree", "list", "--porcelain").includes(gone.worktree), false);

  const holders = [
    [f => writeFile(path.join(f.worktree, "plans/note.md")), /unknown ignored: plans/u],
    [f => writeFile(path.join(f.worktree, "plans/run-1/logs/note.md")), /unknown ignored: plans/u],
    [f => fs.symlinkSync(f.scratch, path.join(f.worktree, "plans/run-1/link")), /unknown ignored: plans/u],
    [f => writeFile(path.join(f.worktree, "notes.txt")), /uncommitted or untracked/u],
    [f => writeFile(path.join(f.worktree, "tracked.txt"), "dirty\n"), /uncommitted or untracked/u],
    [f => git(f.worktree, "commit", "-q", "--allow-empty", "-m", "extra"), /HEAD differs/u],
    [f => spawnWaiter(t, { cwd: path.join(f.worktree, "plans") }), /cwd/u, {}],
  ];
  for (const [index, [hold, reason, opts = { busy }]] of holders.entries()) {
    const f = withEmpty(`MONO-${index + 2}`);
    await hold(f);
    const res = await cleanAttempt(f.root, f.issue, 1, opts);
    assert.equal(res.action, "keep", res.reason); assert.match(res.reason, reason);
    assert.equal(fs.existsSync(path.join(f.worktree, "plans")), true);
  }
});

test("MONO-1250 the folder of an interrupted verification leaves with a merged copy, anything else in .worktrees holds it", async t => {
  const busy = { cwds: [], commands: [] };
  const interrupted = issue => {
    const f = makeWorktreeFixture(t, { issue });
    writeFile(path.join(f.repo, ".git/info/exclude"), ".worktrees\n");
    writeFile(path.join(f.worktree, ".worktrees/vAb3xYz.noindex/pack/VERSION"));
    return f;
  };
  const gone = interrupted("MONO-1");
  assert.equal((await cleanAttempt(gone.root, gone.issue, 1, { busy })).action, "remove");
  assert.equal(fs.existsSync(gone.worktree), false);

  for (const [index, hold] of [
    dir => writeFile(path.join(dir, "note.md")),
    dir => writeFile(path.join(dir, "vAb3xYz/note.md")),
    dir => writeFile(path.join(dir, "vAb3xYz1.noindex/note.md")),
    dir => writeFile(path.join(dir, "vAb3xY1.noindex")),
    (dir, f) => fs.symlinkSync(f.scratch, path.join(dir, "vAb3xY2.noindex")),
  ].entries()) {
    const f = interrupted(`MONO-${index + 2}`);
    hold(path.join(f.worktree, ".worktrees"), f);
    const res = await cleanAttempt(f.root, f.issue, 1, { busy });
    assert.equal(res.action, "keep"); assert.match(res.reason, /unknown ignored: \.worktrees/u);
    assert.equal(fs.existsSync(path.join(f.worktree, ".worktrees/vAb3xYz.noindex/pack/VERSION")), true);
  }
});

test("MONO-1238 the worker's drafts leave with a merged copy, its remaining reports are saved first", async t => {
  const busy = { cwds: [], commands: [] };
  const withDrafts = (issue, dir = ".orchestrator") => {
    const f = makeWorktreeFixture(t, { issue });
    writeFile(path.join(f.repo, ".git/info/exclude"), ".orchestrator\n");
    writeFile(path.join(f.worktree, dir, "sample/tests.log")); writeFile(path.join(f.worktree, dir, `${issue}-proof.md`), "proof\n");
    return f;
  };
  const gone = withDrafts("MONO-1"), saved = path.join(gone.root, "cleanup-left/MONO-1", gone.head);
  assert.equal((await cleanAttempt(gone.root, gone.issue, 1, { busy })).action, "remove");
  assert.equal(fs.existsSync(gone.worktree), false);
  assert.deepEqual(fs.readdirSync(saved), ["MONO-1-proof.md"]);
  assert.equal(fs.readFileSync(path.join(saved, "MONO-1-proof.md"), "utf8"), "proof\n");

  const trimmed = withDrafts("MONO-2");
  writeFile(path.join(trimmed.worktree, ".env")); writeFile(path.join(trimmed.worktree, "node_modules/a.js"));
  const trim = await cleanAttempt(trimmed.root, trimmed.issue, 1, { busy });
  assert.equal(trim.action, "trim"); assert.equal(trim.reason, "unknown ignored: .env");
  const nested = withDrafts("MONO-3", "sub/.orchestrator"), unsaved = withDrafts("MONO-4");
  assert.match((await cleanAttempt(nested.root, nested.issue, 1, { busy })).reason, /unknown ignored: sub/u);
  writeFile(path.join(unsaved.root, "cleanup-left"));
  assert.match((await cleanAttempt(unsaved.root, unsaved.issue, 1, { busy })).reason, /reports not saved/u);
  for (const [f, dir] of [[trimmed, ".orchestrator"], [nested, "sub/.orchestrator"], [unsaved, ".orchestrator"]])
    assert.deepEqual(fs.readdirSync(path.join(f.worktree, dir)).sort(), [`${f.issue}-proof.md`, "sample"]);
});

test("MONO-1234 a folder that cannot be read is not taken for an empty one", { skip: isRoot ? "running as root" : false }, async t => {
  const f = makeWorktreeFixture(t), dir = path.join(f.worktree, "plans/run-1");
  writeFile(path.join(dir, "note.md")); fs.chmodSync(dir, 0o000);
  try { assert.equal((await cleanAttempt(f.root, f.issue, 1, { busy: { cwds: [], commands: [] } })).action, "keep"); } finally { fs.chmodSync(dir, 0o700); }
  assert.equal(fs.existsSync(path.join(dir, "note.md")), true);
});

test("MONO-1177 trims only known cache dirs, protects dist, nested worktrees, dirty .build/checkouts, and cleans leftover trim", async t => {
  const busy = { cwds: [], commands: [] };
  const f = makeWorktreeFixture(t), envFile = path.join(f.worktree, ".env"), planFile = path.join(f.worktree, "plans/note.md");
  writeFile(envFile, "SECRET=42\n"); writeFile(planFile, "# Plan\nkeep me\n");
  writeFile(path.join(f.worktree, "node_modules/pkg/index.js"), "x".repeat(4096));
  const extDir = path.join(f.scratch, "shared-nm"), extFile = path.join(extDir, "important.txt");
  writeFile(extFile, "must survive\n");
  fs.mkdirSync(path.join(f.worktree, "apps/web"), { recursive: true });
  fs.symlinkSync(extDir, path.join(f.worktree, "apps/web/node_modules"));
  const res = await cleanAttempt(f.root, f.issue, 1, { busy });
  assert.equal(res.action, "trim"); assert.match(res.reason, /\.env/u); assert.match(res.reason, /plans/u);
  assert.ok(res.files > 0 && res.bytes > 0);
  assert.equal(fs.readFileSync(envFile, "utf8"), "SECRET=42\n"); assert.equal(fs.readFileSync(planFile, "utf8"), "# Plan\nkeep me\n");
  assert.equal(fs.existsSync(path.join(f.worktree, "node_modules")), false);
  assert.equal(fs.lstatSync(path.join(f.worktree, "apps/web/node_modules"), { throwIfNoEntry: false }), undefined);
  assert.equal(fs.readFileSync(extFile, "utf8"), "must survive\n");
  assert.equal(fs.existsSync(`${f.worktree}.mono-trim.noindex`), false);
  assert.equal(git(f.worktree, "status", "--porcelain"), "");

  const fDist = makeWorktreeFixture(t, { issue: "MONO-21" });
  writeFile(path.join(fDist.worktree, "dist/.env"), "DIST_SECRET=1\n");
  assert.equal((await cleanAttempt(fDist.root, "MONO-21", 1, { busy })).action, "keep");
  assert.equal(fs.readFileSync(path.join(fDist.worktree, "dist/.env"), "utf8"), "DIST_SECRET=1\n");

  const fNest = makeWorktreeFixture(t, { issue: "MONO-22" }), innerWt = path.join(fNest.worktree, "dist");
  writeFile(path.join(fNest.worktree, "node_modules/a/index.js"), "x\n");
  git(fNest.repo, "worktree", "add", "-q", "-b", "owner/inner-22", innerWt, "HEAD"); git(fNest.repo, "worktree", "lock", innerWt);
  assert.equal((await cleanAttempt(fNest.root, "MONO-22", 1, { busy })).action, "keep");
  assert.equal(fs.existsSync(innerWt), true); assert.equal(fs.existsSync(path.join(fNest.worktree, "node_modules/a/index.js")), true);

  const fDirty = makeWorktreeFixture(t, { issue: "MONO-23" }), pkg = path.join(fDirty.worktree, ".build/checkouts/pkg");
  initNestedRepo(pkg); writeFile(path.join(pkg, "local-edit.swift"), "unsaved\n");
  assert.equal((await cleanAttempt(fDirty.root, "MONO-23", 1, { busy })).action, "keep");
  assert.equal(fs.readFileSync(path.join(pkg, "local-edit.swift"), "utf8"), "unsaved\n");

  const fTrim = makeWorktreeFixture(t, { issue: "MONO-24" }), trimDir = `${fTrim.worktree}.mono-trim.noindex`;
  writeFile(path.join(fTrim.worktree, ".env"), "KEEP=1\n"); writeFile(path.join(trimDir, "0-node_modules/a.js"), "x".repeat(4096));
  assert.equal((await cleanAttempt(fTrim.root, "MONO-24", 1, { busy: { cwds: [trimDir], commands: [] } })).action, "keep");
  assert.equal(fs.existsSync(trimDir), true);
  assert.equal((await cleanAttempt(fTrim.root, "MONO-24", 1, { busy })).action, "trim");
  assert.equal(fs.existsSync(trimDir), false); assert.equal(fs.readFileSync(path.join(fTrim.worktree, ".env"), "utf8"), "KEEP=1\n");
});

test("MONO-1177 refuses without --force when a file appears after move and moves copy back", async t => {
  const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  for (const mode of ["after-move", "before-remove"]) {
    const f = makeWorktreeFixture(t, { issue: mode === "after-move" ? "MONO-31" : "MONO-32" });
    writeFile(path.join(f.worktree, "node_modules/a/index.js"), "x\n");
    const bin = path.join(f.scratch, "bin"), shim = path.join(bin, "git"), marker = path.join(f.scratch, "injected.txt");
    writeFile(shim, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), { spawnSync } = require("node:child_process");
const args = process.argv.slice(2), mode = ${JSON.stringify(mode)}, marker = ${JSON.stringify(marker)};
const inject = () => { fs.writeFileSync(path.join(args.at(-1), "late.txt"), "do not lose\\n"); fs.writeFileSync(marker, "1"); };
if (mode === "before-remove" && args.includes("worktree") && args.includes("remove") && !fs.existsSync(marker)) inject();
const res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
if (mode === "after-move" && res.status === 0 && args.includes("worktree") && args.includes("move") && !fs.existsSync(marker)) inject();
process.exit(res.status ?? 1);
`);
    fs.chmodSync(shim, 0o755);
    const cli = spawnSync(process.execPath, [CLEANUP_SCRIPT, "--root", f.root, "--issue", f.issue, "--attempt", "1"], {
      encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
    });
    assert.equal(cli.status, 0, cli.stderr); assert.equal(JSON.parse(cli.stdout.trim()).action, "keep", mode);
    assert.equal(fs.readFileSync(path.join(f.worktree, "late.txt"), "utf8"), "do not lose\n", mode);
    assert.equal(fs.existsSync(`${f.worktree}.mono-trash.noindex`), false, mode);
  }

  for (const [issue, triggerOn, withEnv] of [["MONO-33", 3, false], ["MONO-34", 2, true]]) {
    const f = makeWorktreeFixture(t, { issue }), bin = path.join(f.scratch, "bin"), shim = path.join(bin, "git"), nFile = path.join(f.scratch, "n");
    initNestedRepo(path.join(f.worktree, ".build/checkouts/pkg"));
    if (withEnv) writeFile(path.join(f.worktree, ".env"), "KEEP=1\n");
    writeFile(shim, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), { spawnSync } = require("node:child_process");
const args = process.argv.slice(2), ci = args.indexOf("-C"), cwd = ci >= 0 ? args[ci + 1] : "", res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
if (res.status === 0 && cwd.endsWith(".build/checkouts/pkg") && args.includes("status")) {
  const n = (fs.existsSync(${JSON.stringify(nFile)}) ? Number(fs.readFileSync(${JSON.stringify(nFile)}, "utf8")) : 0) + 1;
  fs.writeFileSync(${JSON.stringify(nFile)}, String(n));
  if (n === ${triggerOn}) fs.writeFileSync(path.join(cwd, "lib.swift"), "late edit\\n");
}
process.exit(res.status ?? 1);
`);
    fs.chmodSync(shim, 0o755);
    const cli = spawnSync(process.execPath, [CLEANUP_SCRIPT, "--root", f.root, "--issue", issue, "--attempt", "1"], { encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
    const out = JSON.parse(cli.stdout.trim()), saved = withEnv ? path.join(`${f.worktree}.mono-trim.noindex`, "0-.build/checkouts/pkg/lib.swift") : path.join(f.worktree, ".build/checkouts/pkg/lib.swift");
    assert.equal(cli.status, 0, cli.stderr); assert.equal(out.action, "keep", issue); assert.equal(out.files, 0, issue); assert.equal(out.bytes, 0, issue);
    if (withEnv) assert.match(out.reason, /0-\.build/u);
    assert.equal(fs.readFileSync(saved, "utf8"), "late edit\n", issue);
  }
  const fLeft = makeWorktreeFixture(t, { issue: "MONO-35" }), trimDir = `${fLeft.worktree}.mono-trim.noindex`, pkg = path.join(trimDir, "0-.build/checkouts/pkg");
  writeFile(path.join(fLeft.worktree, ".env"), "KEEP=1\n"); writeFile(path.join(trimDir, "1-node_modules/a.js"), "x".repeat(4096));
  initNestedRepo(pkg); writeFile(path.join(pkg, "lib.swift"), "leftover edit\n");
  const leftRes = await cleanAttempt(fLeft.root, "MONO-35", 1, { busy: { cwds: [], commands: [] } });
  assert.equal(leftRes.action, "trim"); assert.match(leftRes.reason, /0-\.build/u); assert.equal(leftRes.files, 1);
  assert.equal(fs.existsSync(path.join(trimDir, "1-node_modules")), false); assert.equal(fs.readFileSync(path.join(pkg, "lib.swift"), "utf8"), "leftover edit\n");
});

test("MONO-1200 a moved Swift build is deleted when clean and kept when a package was edited", async t => {
  for (const [issue, edited] of [["MONO-36", false], ["MONO-37", true]]) {
    const f = makeWorktreeFixture(t, { issue }), build = path.join(f.worktree, ".build"), source = path.join(build, "repositories/pkg-1a2b");
    const origin = path.join(f.scratch, "pkg-origin");
    initNestedRepo(origin); git(f.scratch, "clone", "-q", "--bare", origin, source);
    // Like SwiftPM: the checkout keeps the absolute path of the package copy it borrows objects from.
    git(f.scratch, "clone", "-q", "--shared", source, path.join(build, "checkouts/pkg"));
    writeFile(path.join(f.worktree, ".env"), "KEEP=1\n");
    const trimDir = `${f.worktree}.mono-trim.noindex`, moved = path.join(trimDir, "0-.build");
    if (edited) { fs.mkdirSync(trimDir); fs.renameSync(build, moved); writeFile(path.join(moved, "checkouts/pkg/lib.swift"), "my edit\n"); }
    const res = await cleanAttempt(f.root, issue, 1, { busy: { cwds: [], commands: [] } });
    assert.equal(fs.existsSync(build), false); assert.equal(fs.existsSync(trimDir), edited, res.reason);
    if (edited) assert.equal(fs.readFileSync(path.join(moved, "checkouts/pkg/lib.swift"), "utf8"), "my edit\n");
    else assert.equal(res.action, "trim");
    assert.equal(fs.readFileSync(path.join(f.worktree, ".env"), "utf8"), "KEEP=1\n");
  }
});

test("MONO-1177 leftover trash runs full verdict, restores deleted tracked files, keeps dirty/env and finishes an interrupted removal", async t => {
  const busy = { cwds: [], commands: [] };
  const fClean = makeWorktreeFixture(t, { issue: "MONO-40" }), tClean = `${fClean.worktree}.mono-trash.noindex`;
  git(fClean.repo, "worktree", "move", fClean.worktree, tClean);
  assert.equal((await cleanAttempt(fClean.root, "MONO-40", 1, { busy })).action, "remove");
  assert.equal(fs.existsSync(tClean), false); assert.equal(git(fClean.repo, "rev-parse", "--verify", `refs/heads/${fClean.branch}`), fClean.head);

  const fEdit = makeWorktreeFixture(t, { issue: "MONO-41" }), tEdit = `${fEdit.worktree}.mono-trash.noindex`;
  git(fEdit.repo, "worktree", "move", fEdit.worktree, tEdit); writeFile(path.join(tEdit, "tracked.txt"), "edited in trash\n");
  assert.equal((await cleanAttempt(fEdit.root, "MONO-41", 1, { busy })).action, "keep");
  assert.equal(fs.readFileSync(path.join(tEdit, "tracked.txt"), "utf8"), "edited in trash\n");

  const fEnv = makeWorktreeFixture(t, { issue: "MONO-42" }), tEnv = `${fEnv.worktree}.mono-trash.noindex`;
  git(fEnv.repo, "worktree", "move", fEnv.worktree, tEnv); writeFile(path.join(tEnv, ".env"), "TRASH_SECRET=9\n");
  assert.equal((await cleanAttempt(fEnv.root, "MONO-42", 1, { busy })).action, "keep");
  assert.equal(fs.readFileSync(path.join(tEnv, ".env"), "utf8"), "TRASH_SECRET=9\n");

  const fDel = makeWorktreeFixture(t, { issue: "MONO-43" }), tDel = `${fDel.worktree}.mono-trash.noindex`;
  git(fDel.repo, "worktree", "move", fDel.worktree, tDel); fs.rmSync(path.join(tDel, "tracked.txt"));
  assert.equal((await cleanAttempt(fDel.root, "MONO-43", 1, { busy })).action, "remove");
  assert.equal(fs.existsSync(tDel), false); assert.equal(git(fDel.repo, "rev-parse", "--verify", `refs/heads/${fDel.branch}`), fDel.head);

  const fNoGit = makeWorktreeFixture(t, { issue: "MONO-44" }), tNoGit = `${fNoGit.worktree}.mono-trash.noindex`;
  git(fNoGit.repo, "worktree", "move", fNoGit.worktree, tNoGit); fs.rmSync(path.join(tNoGit, ".git"));
  const inside = { cwds: [tNoGit], commands: [] }, sweepRest = snapshot => removeWorktree({ root: fNoGit.root, issue: "MONO-44", worktree: fNoGit.worktree, busy: snapshot });
  assert.match((await sweepRest(busy)).reason, /not checked/u);
  writeFile(path.join(fNoGit.root, "cleanup-checked/MONO-44"));
  assert.equal((await sweepRest(inside)).action, "keep"); assert.equal(fs.existsSync(tNoGit), true);
  assert.equal((await sweepRest(busy)).action, "remove"); assert.equal(fs.existsSync(tNoGit), false);
});

test("MONO-1186 a locked leftover or one with another worktree inside is kept before any file is restored", async t => {
  for (const [issue, reason] of [["MONO-45", /locked/u], ["MONO-46", /another registered worktree/u]]) {
    const f = makeWorktreeFixture(t, { issue }), trash = `${f.worktree}.mono-trash.noindex`;
    git(f.repo, "worktree", "move", f.worktree, trash);
    // dist/ is ignored, so git status alone does not show the inner copy.
    if (issue === "MONO-45") git(f.repo, "worktree", "lock", trash);
    else git(f.repo, "worktree", "add", "-q", "-b", "owner/inner-46", path.join(trash, "dist"), "HEAD");
    fs.rmSync(path.join(trash, "tracked.txt"));
    const res = await cleanAttempt(f.root, issue, 1, { busy: { cwds: [], commands: [] } });
    assert.equal(res.action, "keep"); assert.match(res.reason, reason);
    assert.equal(fs.existsSync(path.join(trash, "tracked.txt")), false, issue);
  }
});

// Runs one cleanup with a git that first does `script`; $real is git itself, $trash the staging path.
async function cleanWithGit(f, script) {
  const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim(), bin = path.join(f.scratch, "bin"), savedPath = process.env.PATH;
  writeFile(path.join(bin, "git"), `#!/bin/sh\nreal='${realGit}'; wt='${f.worktree}'; trash="$wt.mono-trash.noindex"\n${script}\nexec "$real" "$@"\n`);
  fs.chmodSync(path.join(bin, "git"), 0o755);
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  try { return await cleanAttempt(f.root, f.issue, 1, { busy: { cwds: [], commands: [] } }); } finally { process.env.PATH = savedPath; }
}

test("MONO-1186 a file the owner deleted before the removal started is not restored", async t => {
  const busy = { cwds: [], commands: [] }, move = 'case "$*" in *"worktree move $wt $trash"*) rm "$wt/tracked.txt";';
  const f = makeWorktreeFixture(t, { issue: "MONO-49" });
  const first = await cleanWithGit(f, `${move} esac`);
  assert.equal(first.action, "keep"); assert.equal(first.path, f.worktree);
  assert.equal(fs.existsSync(path.join(f.worktree, "tracked.txt")), false);
  assert.equal((await cleanAttempt(f.root, f.issue, 1, { busy })).action, "keep"); assert.equal(fs.existsSync(f.worktree), true);

  const fLock = makeWorktreeFixture(t, { issue: "MONO-50" }), trash = `${fLock.worktree}.mono-trash.noindex`;
  const locked = await cleanWithGit(fLock, `${move} "$real" "$@" && exec "$real" -C "$trash" worktree lock "$trash";; esac`);
  assert.equal(locked.action, "keep"); assert.equal(locked.path, trash);
  assert.equal(fs.existsSync(path.join(trash, "tracked.txt")), false);
});

test("MONO-1186 a copy that could not be restored in full stays in the trash for the next run", async t => {
  const f = makeWorktreeFixture(t, { issue: "MONO-53" }), trash = `${f.worktree}.mono-trash.noindex`;
  const res = await cleanWithGit(f, `case "$*" in
*"worktree remove"*) rm "$trash/tracked.txt" "$trash/feature.txt"; exit 1;;
*"checkout-index -a"*) "$real" -C "$trash" checkout-index tracked.txt; exit 1;;
esac`);
  assert.equal(res.action, "keep"); assert.equal(res.path, trash);
  assert.equal(fs.existsSync(f.worktree), false); assert.equal(fs.existsSync(trash), true);
  assert.equal((await cleanAttempt(f.root, f.issue, 1, { busy: { cwds: [], commands: [] } })).action, "remove");
  assert.equal(fs.existsSync(trash), false);
});

test("MONO-1186 a removal stopped by its time limit is finished by the next run", async t => {
  const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim(), savedPath = process.env.PATH;
  t.after(() => { process.env.PATH = savedPath; });
  for (const [issue, deleted, whole] of [["MONO-47", ["tracked.txt"], true], ["MONO-48", ["tracked.txt", ".git"], false]]) {
    const f = makeWorktreeFixture(t, { issue }), bin = path.join(f.scratch, "bin"), trash = `${f.worktree}.mono-trash.noindex`;
    const options = { root: f.root, issue, worktree: f.worktree, mergedHead: f.head, busy: { cwds: [], commands: [] } };
    const stallScript = path.join(f.scratch, "stall.cjs");
    writeFile(stallScript, `${ownerWatchdog()}\nsetInterval(() => {}, 1000);\n`);
    writeFile(path.join(bin, "git"), `#!/bin/sh
case "$*" in *"worktree remove"*) cd '${trash}' && rm ${deleted.join(" ")}; exec '${process.execPath}' '${stallScript}';; esac
exec '${realGit}' "$@"
`);
    fs.chmodSync(path.join(bin, "git"), 0o755);
    process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
    const stopped = await removeWorktree({ ...options, removeTimeoutMs: 5000 });
    process.env.PATH = savedPath;
    assert.equal(stopped.action, "keep"); assert.match(stopped.reason, /ETIMEDOUT/u);
    assert.equal(fs.existsSync(f.worktree), whole, issue); assert.equal(fs.existsSync(trash), !whole, issue);
    if (whole) assert.equal(git(f.worktree, "status", "--porcelain"), "");
    assert.equal(git(f.repo, "rev-parse", "--verify", `refs/heads/${f.branch}`), f.head);
    assert.equal((await removeWorktree(options)).action, "remove", issue);
    assert.equal(fs.existsSync(f.worktree) || fs.existsSync(trash), false, issue);
    git(f.repo, "worktree", "add", "-q", f.worktree, f.branch);
    assert.equal(fs.readFileSync(path.join(f.repo, "tracked.txt"), "utf8"), "initial\n");
  }
});

test("MONO-1177 detects open file descriptors and Cyrillic paths under LC_ALL=C", async t => {
  const fOpen = makeWorktreeFixture(t, { issue: "MONO-51" });
  await spawnWaiter(t, { cwd: fOpen.scratch, env: { ...process.env, OPEN_FILE: path.join(fOpen.worktree, "tracked.txt") },
    code: "const fs=require('node:fs'); fs.openSync(process.env.OPEN_FILE,'r'); console.log('ready'); setInterval(()=>{},1000);" });
  assert.equal((await cleanAttempt(fOpen.root, "MONO-51", 1)).action, "keep");
  assert.equal(fs.existsSync(fOpen.worktree), true);

  const fCyr = makeWorktreeFixture(t, { issue: "MONO-52", sub: "тест" });
  await spawnWaiter(t, { cwd: fCyr.worktree });
  const cli = spawnSync(process.execPath, [CLEANUP_SCRIPT, "--root", fCyr.root, "--issue", "MONO-52", "--attempt", "1"], {
    encoding: "utf8", env: { ...process.env, LC_ALL: "C" },
  });
  assert.equal(cli.status, 0, cli.stderr); assert.equal(JSON.parse(cli.stdout.trim()).action, "keep");
  assert.equal(fs.existsSync(fCyr.worktree), true);
});

test("MONO-1177 retire closeout starts background cleanup and never fails if cleanup cannot run", async t => {
  const setupRetire = (issue, mode = "closeout") => {
    const f = makeWorktreeFixture(t, { issue });
    fs.rmSync(path.join(f.root, "consumed"), { recursive: true, force: true });
    for (const d of ["reports", "logs"]) fs.mkdirSync(path.join(f.root, d), { recursive: true });
    const id = { packVersion: "fixture", surfaceRevision: SURFACE_REVISION };
    writeJson(path.join(f.root, "workers.json"), { [issue]: { issue, attempt: 1, stage: "mono-deliver", worktree: f.worktree, pid: null, spawned_at: "2026-12-01T00:00:00Z", ...id } });
    writeJson(path.join(f.root, "attempts.json"), { [issue]: 1 });
    const base = { ...id, issue, attempt: 1, stage: "mono-deliver", sequence: 1, kind: "phase", head: f.head, publishedAt: "2026-12-01T00:01:00Z" };
    const cap = phase => ({ phase, head: f.head, decisions: [], writable_roots: [f.worktree] });
    for (const phase of ["code", "preflight"]) writeJson(path.join(f.root, "reports", `${issue}-phase-${phase}.json`), { ...base, phase, capsule: cap(phase) });
    const cert = `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${f.head}\nPR: https://github.com/test/product/pull/1`;
    writeJson(path.join(f.root, "reports", `${issue}-phase-ship.json`), { ...base, phase: "ship", status: "green", certificate: cert, capsule: cap("ship") });
    if (mode === "closeout") writeJson(path.join(f.root, "landing/deploy", `${f.head}.json`), { issue, repo: "test/product", pr: 1, head: f.head, merge: "b".repeat(40), closedAt: "2026-12-01T00:02:00Z", outcome: { outcome: "без выкладки", targets: [] }, targets: [] });
    const args = [RETIRE_SCRIPT, "--root", f.root, "--issue", issue, "--attempt", "1", "--mode", mode, ...(mode === "closeout" ? ["--closeout", `https://linear.app/example/issue/${issue}#comment-1`] : [])];
    return { ...f, run: (env = {}) => spawnSync(process.execPath, args, { cwd: f.scratch, encoding: "utf8", env: { ...process.env, MONO_HOUSEKEEP_BACKGROUND: "1", ...env } }) };
  };
  // The sweep prints its result last, so after that nothing writes into the folder this test deletes.
  const sweepDone = async f => {
    const log = path.join(f.root, "cleanup.log"), done = () => fs.existsSync(log) && fs.readFileSync(log, "utf8").includes('"unownedReviews"');
    for (let i = 0; i < 200 && !done(); i += 1) await new Promise(r => setTimeout(r, 100));
    assert.equal(done(), true, "background sweep should finish");
  };
  const f1 = setupRetire("MONO-81", "closeout");
  writeFile(path.join(f1.worktree, "node_modules/a/index.js"), "x\n");
  const r1 = f1.run(); assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  const deadline = Date.now() + 20_000;
  while ((fs.existsSync(f1.worktree) || !f1.jsonl().length) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
  assert.equal(fs.existsSync(f1.worktree), false); assert.equal(f1.jsonl().at(-1)?.action, "remove");
  await sweepDone(f1);

  for (const mode of ["retry", "cancel"]) {
    const f = setupRetire(mode === "retry" ? "MONO-82" : "MONO-83", mode);
    const r = f.run(); assert.equal(r.status, 0, r.stdout + r.stderr);
    await sweepDone(f);
    assert.equal(fs.existsSync(f.worktree), true, mode); assert.equal(fs.existsSync(path.join(f.root, "cleanup.jsonl")), false, mode);
  }
  const f4 = setupRetire("MONO-84", "closeout");
  fs.mkdirSync(path.join(f4.root, "cleanup.log"));
  const r4 = f4.run(); assert.equal(r4.status, 0, r4.stdout + r4.stderr); assert.equal(fs.existsSync(f4.worktree), true);
  assert.equal(spawnWorktreeCleanup({ root: f4.root, issue: "MONO-84", attempt: 1, env: { MONO_HOUSEKEEP_BACKGROUND: "1" }, spawnFn: () => { throw new Error("boom"); } }).spawned, false);
  const em = new EventEmitter(); em.unref = () => {};
  assert.equal(spawnWorktreeCleanup({ root: f1.root, issue: "MONO-84", attempt: 1, env: { MONO_HOUSEKEEP_BACKGROUND: "1" }, spawnFn: () => em }).spawned, true);
  em.emit("error", new Error("ENOENT"));
  assert.ok(readBusySnapshot() !== null);
  assert.equal((await removeWorktree({ worktree: "relative" })).action, "keep");
});

const addTempDir = (f, { name = null, file = "cache.bin", text = "x".repeat(1024) } = {}) => {
  const dir = name ? path.join(f.scratch, name) : fs.mkdtempSync(path.join(f.scratch, "mono-"));
  writeFile(path.join(dir, file), text);
  const entryFile = path.join(retireFiles(f.root, f.issue, f.attempt).archive, "entry.json");
  writeJson(entryFile, { ...JSON.parse(fs.readFileSync(entryFile, "utf8")), tempDir: dir });
  return dir;
};

test("MONO-1178 cleanAttempt removes attempt tempDir in all modes, first before worktree, even if worktree is gone or newer attempt is registered", async t => {
  const busy = { cwds: [], commands: [] };
  const fClose = makeWorktreeFixture(t, { issue: "MONO-181", mode: "closeout" }), tClose = addTempDir(fClose);
  const dry = await cleanAttempt(fClose.root, "MONO-181", 1, { busy, dryRun: true });
  assert.equal(dry.action, "remove"); assert.equal(dry.temp?.action, "remove");
  assert.equal(fs.existsSync(tClose), true); assert.equal(fClose.jsonl().length, 0);
  const resClose = await cleanAttempt(fClose.root, "MONO-181", 1, { busy });
  assert.equal(resClose.action, "remove"); assert.equal(resClose.temp?.action, "remove");
  assert.equal(fs.existsSync(tClose), false); assert.equal(fs.existsSync(fClose.worktree), false);
  const closeRows = fClose.jsonl();
  assert.equal(closeRows.length, 2); assert.equal(closeRows[0].path, tClose); assert.equal(closeRows[0].action, "remove");
  assert.ok(closeRows[0].files > 0 && closeRows[0].bytes > 0);
  assert.equal(closeRows[1].path, fClose.worktree); assert.equal(closeRows[1].action, "remove");

  for (const [mode, issue] of [["retry", "MONO-182"], ["cancel", "MONO-183"]]) {
    const f = makeWorktreeFixture(t, { issue, mode }), dir = addTempDir(f);
    assert.equal((await cleanAttempt(f.root, issue, 1, { busy })).action, "remove", mode);
    assert.equal(fs.existsSync(dir), false, mode); assert.equal(fs.existsSync(f.worktree), true, mode);
    assert.equal(f.jsonl().length, 1, mode); assert.equal(f.jsonl()[0].path, dir, mode);
  }
  const fGone = makeWorktreeFixture(t, { issue: "MONO-184", mode: "retry" }), tGone = addTempDir(fGone);
  git(fGone.repo, "worktree", "remove", "--force", fGone.worktree);
  assert.equal((await cleanAttempt(fGone.root, "MONO-184", 1, { busy })).action, "remove"); assert.equal(fs.existsSync(tGone), false);

  const fNewer = makeWorktreeFixture(t, { issue: "MONO-185", mode: "retry" }), t1 = addTempDir(fNewer);
  const t2 = fs.mkdtempSync(path.join(fNewer.scratch, "mono-")); writeFile(path.join(t2, "a2.txt"), "keep-a2\n");
  writeJson(path.join(fNewer.root, "workers.json"), { "MONO-185": { issue: "MONO-185", attempt: 2, stage: "mono-deliver", tempDir: t2 } });
  assert.equal((await cleanAttempt(fNewer.root, "MONO-185", 1, { busy })).action, "remove");
  assert.equal(fs.existsSync(t1), false); assert.equal(fs.readFileSync(path.join(t2, "a2.txt"), "utf8"), "keep-a2\n");
});

test("MONO-1178 cleanAttempt keeps tempDir on every safety guard", async t => {
  const busy = { cwds: [], commands: [] };
  const mk = (issue, name = null) => { const f = makeWorktreeFixture(t, { issue, mode: "retry" }); return { ...f, dir: addTempDir(f, { name, file: "data.txt", text: "keep\n" }) }; };

  const fCwd = mk("MONO-191"); await spawnWaiter(t, { cwd: fCwd.dir });
  const rCwd = await cleanAttempt(fCwd.root, "MONO-191", 1);
  assert.equal(rCwd.action, "keep"); assert.match(rCwd.reason, /cwd/u); assert.equal(fs.existsSync(fCwd.dir), true);

  const fNoProc = mk("MONO-192"), rNoProc = await cleanAttempt(fNoProc.root, "MONO-192", 1, { busy: null });
  assert.equal(rNoProc.action, "keep"); assert.match(rNoProc.reason, /unavailable/u); assert.equal(fs.existsSync(fNoProc.dir), true);

  const fNest = mk("MONO-193"), innerWt = path.join(fNest.dir, "inner-wt");
  git(fNest.repo, "worktree", "add", "-q", "-b", "owner/inner-193", innerWt, "HEAD");
  assert.match((await cleanAttempt(fNest.root, "MONO-193", 1, { busy })).reason, /worktree/u);
  git(fNest.repo, "worktree", "remove", "--force", fNest.worktree);
  assert.match((await cleanAttempt(fNest.root, "MONO-193", 1, { busy })).reason, /worktree/u); assert.equal(fs.existsSync(innerWt), true);

  const fUnreadable = mk("MONO-194");
  writeJson(path.join(retireFiles(fUnreadable.root, "MONO-194", 1).archive, "entry.json"), { issue: "MONO-194", attempt: 1, stage: "mono-deliver", worktree: path.join(fUnreadable.scratch, "plain", ".worktrees", "MONO-194"), tempDir: fUnreadable.dir });
  assert.match((await cleanAttempt(fUnreadable.root, "MONO-194", 1, { busy })).reason, /worktree list/u); assert.equal(fs.existsSync(fUnreadable.dir), true);

  for (const bad of ["other-dir", "mono-MONO-195-a1"]) {
    const fWrong = mk("MONO-195", bad);
    assert.match((await cleanAttempt(fWrong.root, "MONO-195", 1, { busy })).reason, /basename/u); assert.equal(fs.existsSync(fWrong.dir), true);
  }
  const fLink = makeWorktreeFixture(t, { issue: "MONO-196", mode: "retry" });
  const linkTarget = path.join(fLink.scratch, "outside"), linkPath = path.join(fLink.scratch, "mono-Ab12Cd");
  writeFile(path.join(linkTarget, "secret.txt"), "safe\n"); fs.symlinkSync(linkTarget, linkPath);
  const linkEntry = path.join(retireFiles(fLink.root, "MONO-196", 1).archive, "entry.json");
  writeJson(linkEntry, { ...JSON.parse(fs.readFileSync(linkEntry, "utf8")), tempDir: linkPath });
  assert.match((await cleanAttempt(fLink.root, "MONO-196", 1, { busy })).reason, /canonical/u);
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true); assert.equal(fs.readFileSync(path.join(linkTarget, "secret.txt"), "utf8"), "safe\n");

  const fReg = mk("MONO-197");
  writeJson(path.join(fReg.root, "workers.json"), { "MONO-197": { issue: "MONO-197", attempt: 1 } });
  assert.match((await cleanAttempt(fReg.root, "MONO-197", 1, { busy })).reason, /workers\.json/u);
  writeJson(path.join(fReg.root, "workers.json"), { "MONO-198": { issue: "MONO-198", attempt: 2, tempDir: fReg.dir } });
  assert.match((await cleanAttempt(fReg.root, "MONO-197", 1, { busy })).reason, /tempDir is registered/u); assert.equal(fs.existsSync(fReg.dir), true);
});

test("MONO-1178 process entering worktree after tempDir deletion or before move/trim keeps worktree", async t => {
  const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  const cases = [
    ["after-temp", "MONO-186", true, false],
    ["before-move", "MONO-187", false, false],
    ["before-trim", "MONO-188", false, true],
  ];
  for (const [label, issue, withTemp, withTrim] of cases) await t.test(label, t => {
    const f = makeWorktreeFixture(t, { issue, mode: "closeout" });
    const tempDir = withTemp ? addTempDir(f, { file: "tmp.bin", text: "x\n" }) : null;
    if (withTrim) { writeFile(path.join(f.worktree, ".env"), "SECRET=1\n"); writeFile(path.join(f.worktree, "node_modules/a/index.js"), "x\n"); }
    const bin = path.join(f.scratch, "bin"), shim = path.join(bin, "git");
    const pidFile = path.join(f.scratch, "waiter.pid"), readyFile = path.join(f.scratch, "waiter.ready");
    const waiterCode = `${ownerWatchdog()} require("node:fs").writeFileSync(${JSON.stringify(readyFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const trigger = withTemp
      ? `args.includes("worktree") && args.includes("list") && !fs.existsSync(${JSON.stringify(tempDir)})`
      : `args.includes("status")`;
    writeFile(shim, `#!/usr/bin/env node
const fs = require("node:fs"), { spawn, spawnSync } = require("node:child_process"), args = process.argv.slice(2);
if (${trigger} && !fs.existsSync(${JSON.stringify(pidFile)})) {
  const child = spawn(${JSON.stringify(process.execPath)}, ["-e", ${JSON.stringify(waiterCode)}], { cwd: ${JSON.stringify(f.worktree)}, detached: true, stdio: "ignore" });
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); child.unref();
  const sab = new Int32Array(new SharedArrayBuffer(4)), until = Date.now() + 5000;
  while (!fs.existsSync(${JSON.stringify(readyFile)}) && Date.now() < until) Atomics.wait(sab, 0, 0, 10);
}
process.exit(spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" }).status ?? 1);
`);
    fs.chmodSync(shim, 0o755);
    const cli = spawnSync(process.execPath, [CLEANUP_SCRIPT, "--root", f.root, "--issue", issue, "--attempt", "1"], {
      encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
    });
    // Stop the waiter here: the fixture removes the scratch folder, with this PID file, before later hooks run.
    if (fs.existsSync(pidFile)) try { process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL"); } catch {}
    assert.equal(cli.status, 0, cli.stderr);
    const out = JSON.parse(cli.stdout.trim());
    if (withTemp) { assert.equal(fs.existsSync(tempDir), false); assert.equal(out.temp?.action, "remove"); }
    assert.equal(out.action, "keep"); assert.match(out.reason, /cwd/u); assert.equal(fs.existsSync(f.worktree), true);
    if (withTrim) assert.equal(fs.existsSync(path.join(f.worktree, "node_modules/a/index.js")), true);
  });
});

test("MONO-1178 temp folder fits Python multiprocessing AF_UNIX 103-byte limit under 56-char macOS tmpdir", async t => {
  const { TEMP_DIR_RE } = await import("./orchestrator/launch.mjs");
  const macTmp56 = "/private/var/folders/xx/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx/T";
  assert.equal(macTmp56.length, 56);
  const name = path.basename(fs.mkdtempSync(path.join(makeScratch(t), "mono-")));
  assert.match(name, TEMP_DIR_RE);
  assert.ok(Buffer.byteLength(path.join(macTmp56, name, "pymp-XXXXXXXX", "listener-XXXXXXXX")) <= 103);
});

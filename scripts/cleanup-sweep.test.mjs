import "./test-fixtures/orphan-guard.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { askMergedHeads, summaryLine, sweep } from "./cleanup-sweep.mjs";
import { VERIFICATION_OWNER_FILE } from "./host-verification-sandbox.mjs";
import { processStart } from "./runtime.mjs";
import { ownerWatchdog } from "./test-fixtures/fixture-processes.mjs";
import { retireFiles } from "./orchestrator/command-state.mjs";
import { activateRelease, computeManifestDigest, RELEASE_MANIFEST_FILE, RELEASE_STORE_SCHEMA } from "./pack-releases.mjs";

const SWEEP = path.resolve("scripts/cleanup-sweep.mjs");
const git = (cwd, ...args) => {
  const res = spawnSync("git", ["-C", cwd, "-c", "user.email=t@example.com", "-c", "user.name=Test", ...args], { encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
};
const writeFile = (file, text = "x\n") => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const writeJson = (file, value) => writeFile(file, JSON.stringify(value));
const none = () => new Set();

// Everything lives under a temporary folder named like Mono's state folder, so no real copy or version is in reach.
function makeFixture(t) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-sweep-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const state = path.join(scratch, ".mono-agent-workflow"), root = path.join(state, "orchestrator/product"), repo = path.join(scratch, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  writeFile(path.join(repo, ".gitignore"), "node_modules\n.env\n.worktrees/\n");
  git(repo, "add", "."); git(repo, "commit", "-q", "-m", "init");
  writeJson(path.join(root, "workers.json"), {});
  const task = (issue, { attempt = 1, mode = "closeout", retired = true } = {}) => {
    const worktree = path.join(repo, ".worktrees", issue), pinsFile = path.join(root, "dispatch", `${issue}-a${attempt}`, "pins.json");
    const evidenceRoot = path.join(state, "evidence/product");
    if (!fs.existsSync(worktree)) {
      git(repo, "worktree", "add", "-q", "-b", issue, worktree);
      writeFile(path.join(worktree, `${issue}.txt`)); git(worktree, "add", "."); git(worktree, "commit", "-q", "-m", issue);
    }
    const head = git(worktree, "rev-parse", "HEAD"), files = retireFiles(root, issue, attempt);
    writeJson(pinsFile, { worktree, evidenceRoot });
    if (retired) {
      writeJson(files.receipt, { issue, attempt, mode, ...(mode === "closeout" ? { deployRun: { head, merge: "b".repeat(40) } } : {}) });
      writeJson(path.join(files.archive, "entry.json"), { issue, attempt, worktree, evidenceRoot });
    }
    return { issue, worktree, head, pinsFile, evidenceRoot, entryFile: path.join(files.archive, "entry.json") };
  };
  const journal = () => { try { return fs.readFileSync(path.join(root, "cleanup.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)); } catch { return []; } };
  return { scratch, state, root, repo, task, journal };
}
const waiter = async (t, cwd) => {
  const child = spawn(process.execPath, ["-e", `${ownerWatchdog()} console.log('ready'); setInterval(() => {}, 1000);`], { cwd, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => child.kill("SIGKILL"));
  await new Promise(resolve => child.stdout.once("data", resolve));
  return child;
};
const actionOf = (result, target) => result.rows.find(row => row.path === target)?.action;

test("MONO-1180 sweep takes merged copies, keeps the rest, only counts foreign ones and finds nothing the second time", async t => {
  const f = makeFixture(t), closed = f.task("MONO-1"), old = f.task("MONO-2", { retired: false }), open = f.task("MONO-3", { mode: "retry" });
  const live = f.task("MONO-4"), dirty = f.task("MONO-5"), env = f.task("MONO-6"), pytest = f.task("MONO-7"), handmade = path.join(f.repo, ".worktrees/hostcheck");
  writeJson(path.join(f.root, "workers.json"), { "MONO-4": { issue: "MONO-4", attempt: 1 } });
  writeFile(path.join(dirty.worktree, "note.txt"));
  // Mono's own tests leave this empty folder in every copy they run in (MONO-1234).
  fs.mkdirSync(path.join(old.worktree, ".worktrees"));
  writeFile(path.join(env.worktree, ".env")); writeFile(path.join(env.worktree, "node_modules/a/index.js"));
  // Python tools ignore their own folder from the inside, so git lists its files too.
  for (const name of [".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv"]) { writeFile(path.join(pytest.worktree, name, ".gitignore"), "*\n"); writeFile(path.join(pytest.worktree, name, "v/data.json")); }
  git(f.repo, "worktree", "add", "-q", "--detach", handmade); writeFile(path.join(handmade, "node_modules/a.js"));
  const tempDir = path.join(f.scratch, "mono-AbC123");
  writeFile(path.join(tempDir, "cache.bin")); writeJson(closed.entryFile, { ...JSON.parse(fs.readFileSync(closed.entryFile, "utf8")), tempDir });
  const asked = [], askMerged = (main, heads) => { asked.push([main, heads]); return new Set([old.head]); };

  const before = fs.readdirSync(f.root), dry = await sweep(f.root, { dryRun: true, askMerged });
  assert.deepEqual(fs.readdirSync(f.root), before, "a dry run writes nothing");
  for (const item of [closed, old, pytest]) { assert.equal(actionOf(dry, item.worktree), "remove", item.issue); assert.equal(fs.existsSync(item.worktree), true); }
  assert.deepEqual(asked, [[f.repo, [old.head, open.head]]], "GitHub is asked only about heads the closeout record does not prove");

  const first = await sweep(f.root, { askMerged });
  for (const target of [closed.worktree, old.worktree, pytest.worktree, tempDir]) assert.equal(fs.existsSync(target), false, target);
  for (const item of [open, live, dirty, env]) assert.equal(fs.existsSync(item.worktree), true, item.issue);
  assert.equal(actionOf(first, live.worktree), undefined);
  assert.equal(actionOf(first, env.worktree), "trim");
  assert.equal(fs.existsSync(path.join(env.worktree, ".env")), true);
  assert.equal(fs.existsSync(path.join(env.worktree, "node_modules")), false);
  assert.equal(fs.existsSync(path.join(handmade, "node_modules/a.js")), true);
  assert.equal(first.foreign, 1);
  assert.match(summaryLine(f.root), /^Уборка: убрано файлов \d+, 0,0 ГБ; оставлено копий 3 \(.*не влиты 1.*\); чужих копий 1\.$/u);

  const written = f.journal().length, second = await sweep(f.root, { askMerged });
  assert.deepEqual(second.rows.filter(row => row.action !== "keep"), []);
  assert.equal(f.journal().length, written, "kept copies do not grow the journal");
  assert.match(summaryLine(f.root, new Date(Date.now() + 60_000).toISOString()), /убрано файлов 0, .*оставлено копий 3 /u);
});

test("MONO-1180 no answer from GitHub, unreadable workers.json or a running sweep leave everything in place", async t => {
  const f = makeFixture(t), old = f.task("MONO-1", { retired: false }), closed = f.task("MONO-2");
  assert.deepEqual([...askMergedHeads(f.repo, [old.head])], [], "a repository without a GitHub origin proves nothing");
  writeFile(path.join(f.root, "workers.json"), "{broken");
  assert.equal((await sweep(f.root, { askMerged: none })).skipped, "workers.json unreadable");
  writeJson(path.join(f.root, "workers.json"), {});
  writeJson(path.join(f.root, "cleanup-sweep.lock"), { pid: process.pid, createdAt: new Date().toISOString() });
  assert.equal((await sweep(f.root, { askMerged: none })).skipped, "another sweep is running");
  assert.equal(fs.existsSync(closed.worktree), true);
  fs.rmSync(path.join(f.root, "cleanup-sweep.lock"));
  await sweep(f.root, { askMerged: none });
  assert.equal(fs.existsSync(old.worktree), true);
  assert.equal(fs.existsSync(closed.worktree), false);
});

test("MONO-1180 askMergedHeads accepts only the last commit of a merged PR", t => {
  const f = makeFixture(t), bin = path.join(f.scratch, "bin"), [good, stale, closed, unknown] = ["a", "b", "c", "d"].map(char => char.repeat(40));
  git(f.repo, "remote", "add", "origin", "git@github.com:test/product.git");
  const nodes = list => ({ associatedPullRequests: { nodes: list } });
  writeJson(path.join(f.scratch, "answer.json"), { data: { repository: { c0: nodes([{ state: "MERGED", headRefOid: good }]),
    c1: nodes([{ state: "MERGED", headRefOid: good }]), c2: nodes([{ state: "CLOSED", headRefOid: closed }]), c3: null } } });
  writeFile(path.join(bin, "gh"), `#!/bin/sh\ncat '${path.join(f.scratch, "answer.json")}'\nexit 1\n`);
  fs.chmodSync(path.join(bin, "gh"), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try { assert.deepEqual([...askMergedHeads(f.repo, [good, stale, closed, unknown])], [good]); } finally { process.env.PATH = saved; }
});

test("MONO-1180 the rest of an interrupted removal goes on the next pass, but not while a process is inside", async t => {
  const f = makeFixture(t), task = f.task("MONO-1"), trash = `${task.worktree}.mono-trash.noindex`;
  git(f.repo, "worktree", "move", task.worktree, trash);
  fs.rmSync(path.join(trash, ".git")); writeFile(path.join(f.root, "cleanup-checked/MONO-1"));
  const child = await waiter(t, trash);
  await sweep(f.root, { askMerged: none });
  assert.equal(fs.existsSync(trash), true);
  child.kill("SIGKILL"); await new Promise(resolve => child.once("exit", resolve));
  await sweep(f.root, { askMerged: none });
  assert.equal(fs.existsSync(trash), false);
});

test("MONO-1197 a removal killed while it held the task lock is finished by the next pass, a live holder is left alone", async t => {
  const f = makeFixture(t), task = f.task("MONO-1"), trash = `${task.worktree}.mono-trash.noindex`, lock = path.join(f.root, "locks/MONO-1.lock");
  git(f.repo, "worktree", "move", task.worktree, trash);
  const code = `import { createRequire } from "node:module";
    import { withLock } from ${JSON.stringify(new URL("./runtime.mjs", import.meta.url).href)};
    const require = createRequire(import.meta.url);
    ${ownerWatchdog()}
    await withLock(${JSON.stringify(lock)}, () => { console.log("held"); return new Promise(() => setInterval(() => {}, 1000)); });`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], { detached: true, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  await new Promise(resolve => child.stdout.once("data", resolve));
  assert.equal((await sweep(f.root, { askMerged: none })).rows.find(row => row.path === trash)?.reason, "attempt lock held");
  assert.equal(fs.existsSync(trash) && fs.existsSync(lock), true);
  child.kill("SIGKILL"); await new Promise(resolve => child.once("exit", resolve));
  assert.equal(fs.existsSync(lock), true, "a killed holder leaves its lock behind");
  await sweep(f.root, { askMerged: none });
  assert.equal(fs.existsSync(trash) || fs.existsSync(lock), false);
  git(f.repo, "worktree", "add", "-q", task.worktree, "MONO-1");
});

test("MONO-1180 review folders go only with a retired owner and only when nobody works in them", async t => {
  const f = makeFixture(t), done = f.task("MONO-1", { mode: "retry" }), active = f.task("MONO-2", { retired: false });
  const dir = name => path.join(done.evidenceRoot, "review-sessions", name);
  const id = "01a2a63b-3291-7420-9868-000000000001", bin = path.join(f.scratch, "bin"), log = path.join(f.scratch, "deleted.log"), savedPath = process.env.PATH;
  writeFile(path.join(bin, "codex"), `#!/bin/sh\necho "$*" >> '${log}'\n`); fs.chmodSync(path.join(bin, "codex"), 0o700);
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`; t.after(() => { process.env.PATH = savedPath; });
  writeJson(path.join(dir("done"), "sessions.json"), { pinsFile: done.pinsFile, roles: { "code-review": { engine: "codex", sessionId: id } } });
  writeJson(path.join(dir("active"), "sessions.json"), { pinsFile: active.pinsFile });
  writeJson(path.join(dir("in-use"), "sessions.json"), { pinsFile: done.pinsFile });
  await waiter(t, dir("in-use"));
  writeFile(path.join(dir("unowned"), "home/state.txt"));
  const result = await sweep(f.root, { askMerged: none });
  assert.deepEqual(["done", "active", "in-use", "unowned"].map(name => fs.existsSync(dir(name))), [false, true, true, true]);
  assert.equal(result.unownedReviews, 1);
  assert.match(summaryLine(f.root), /папок ревью без хозяина 1\.$/u);
  for (let n = 0; n < 100 && !fs.existsSync(log); n += 1) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(fs.readFileSync(log, "utf8"), `delete --force ${id}\n`, "the kept conversation goes with its folder");
});

test("MONO-1252 review folders saved before the Mono folder moved still find their retired owner", async t => {
  const f = makeFixture(t), done = f.task("MONO-1", { mode: "retry" }), next = path.join(f.scratch, ".mono");
  writeJson(path.join(done.evidenceRoot, "review-sessions/done/sessions.json"), { pinsFile: done.pinsFile });
  fs.renameSync(f.state, next); fs.symlinkSync(".mono", f.state);
  await sweep(f.root.replace(f.state, next), { askMerged: none });
  assert.equal(fs.existsSync(path.join(next, "evidence/product/review-sessions/done")), false);
});

test("MONO-1180 QA copies of merged tasks go, evidence, .env, foreign repositories and open passes stay", async t => {
  const f = makeFixture(t), task = f.task("MONO-1"), running = f.task("MONO-2"), qa = path.join(f.root, "qa/MONO-1"), pass = path.join(qa, task.head);
  const clone = (target, head) => { fs.mkdirSync(path.dirname(target), { recursive: true }); git(f.repo, "clone", "-q", "--no-local", f.repo, target); git(target, "checkout", "-q", "--detach", head); return target; };
  const plain = clone(path.join(pass, "copy"), task.head), env = clone(path.join(qa, "live/copy"), task.head), dirty = clone(path.join(qa, "dirty"), task.head);
  const ahead = clone(path.join(qa, "ahead"), task.head), scratch = path.join(qa, "scratch"), linked = clone(path.join(qa, "linked"), task.head);
  writeFile(path.join(env, ".env")); writeFile(path.join(env, "node_modules/a.js")); writeFile(path.join(dirty, "note.txt"));
  git(ahead, "checkout", "-q", "-b", "tester"); git(ahead, "commit", "-q", "--allow-empty", "-m", "tester"); git(ahead, "checkout", "-q", "--detach", task.head);
  fs.mkdirSync(scratch); git(scratch, "init", "-q"); git(scratch, "commit", "-q", "--allow-empty", "-m", "own");
  git(linked, "worktree", "add", "-q", "--detach", path.join(f.scratch, "side"));
  writeFile(path.join(qa, "host-mutex.db")); writeFile(path.join(pass, "report.md")); writeFile(path.join(pass, "video.mp4"));
  const ids = [1, 2, 3].map(n => `00000000-0000-4000-8000-00000000000${n}`);
  const workspace = (issue, head, launchId, suffix) => {
    const target = path.join(f.state, "qa-copies.noindex", `${issue}-${suffix}`);
    writeFile(path.join(target, "copy/file")); writeJson(path.join(f.root, "qa", issue, head, `workspace-${launchId}.json`), { path: target, issue, head, scope: "task", launchId });
    return target;
  };
  const runDir = path.join(f.root, "qa/MONO-2", running.head), runCopy = clone(path.join(runDir, "copy"), running.head);
  const over = workspace("MONO-1", task.head, ids[0], "aaaaaa"), crashed = workspace("MONO-2", running.head, ids[1], "bbbbbb"), current = workspace("MONO-2", running.head, ids[2], "cccccc");
  writeJson(path.join(pass, "task-launch.json"), { id: ids[0] }); writeJson(path.join(pass, "task-publication.json"), {});
  writeJson(path.join(runDir, "task-launch.json"), { id: ids[2] });

  const result = await sweep(f.root, { askMerged: none });
  for (const target of [plain, over, crashed]) assert.equal(fs.existsSync(target), false, target);
  for (const target of [dirty, ahead, scratch, linked, runCopy, current, path.join(pass, "report.md"), path.join(pass, "video.mp4"), path.join(env, ".env"), path.join(env, ".git")])
    assert.equal(fs.existsSync(target), true, target);
  assert.equal(actionOf(result, env), "trim");
  assert.equal(fs.existsSync(path.join(env, "node_modules")), false);
});

test("MONO-1180 a QA copy stays when its commits are not in the merged history or a pass opens during the sweep", async t => {
  const f = makeFixture(t), task = f.task("MONO-1"), other = f.task("MONO-3", { mode: "retry" }), qa = path.join(f.root, "qa/MONO-1");
  const clone = (name, head) => { const target = path.join(qa, name); fs.mkdirSync(qa, { recursive: true }); git(f.repo, "clone", "-q", "--no-local", f.repo, target); git(target, "checkout", "-q", "--detach", head); return target; };
  const plain = clone("plain", task.head), unmerged = clone("unmerged", other.head), reflog = clone("reflog", task.head), amended = clone("amended", task.head);
  git(reflog, "commit", "-q", "--allow-empty", "-m", "tester"); git(reflog, "checkout", "-q", "--detach", task.head);
  git(amended, "merge", "-q", "--no-edit", other.head); git(amended, "commit", "-q", "--amend", "--allow-empty", "-m", "tester");
  const pass = path.join(qa, "e".repeat(40)), open = name => () => { writeJson(path.join(pass, name), {}); return new Set(); };
  for (const name of ["task-launch.json", "task-progress.json"]) {
    await sweep(f.root, { askMerged: open(name) });
    assert.equal(fs.existsSync(plain), true, name);
    fs.rmSync(pass, { recursive: true });
  }
  await sweep(f.root, { askMerged: none });
  assert.deepEqual([plain, unmerged, reflog, amended].map(dir => fs.existsSync(dir)), [false, true, true, true]);
});

test("MONO-1180 a copy with a folder git cannot read stays whole", { skip: process.getuid?.() === 0 ? "running as root" : false }, async t => {
  const f = makeFixture(t), task = f.task("MONO-1"), data = path.join(task.worktree, "data");
  writeFile(path.join(data, ".env")); fs.chmodSync(data, 0o000);
  try { await sweep(f.root, { askMerged: none }); } finally { fs.chmodSync(data, 0o700); }
  await sweep(f.root, { askMerged: none });
  assert.equal(fs.existsSync(path.join(data, ".env")), true);
});

test("MONO-1180 old Mono versions go, but not the current, previous, newer or used ones", async t => {
  const f = makeFixture(t), releases = path.join(f.state, "releases");
  const add = (version, char) => {
    const commit = char.repeat(40), packRoot = path.join(releases, commit);
    const manifest = { schema: RELEASE_STORE_SCHEMA, tag: `v${version}`, version, commit, tree: commit, entryPaths: {}, files: {} };
    writeFile(path.join(packRoot, "VERSION"), `${version}\n`);
    writeJson(path.join(packRoot, RELEASE_MANIFEST_FILE), { ...manifest, manifestSha256: computeManifestDigest(manifest) });
    return packRoot;
  };
  const [old, worker, bound, previous, current, staged] = [["0.9.0", "1"], ["0.10.0", "2"], ["0.11.0", "3"], ["0.86.0", "4"], ["0.87.0", "5"], ["0.88.0", "6"]].map(args => add(...args));
  const pointer = (version, packRoot) => ({ version, packRoot, commit: path.basename(packRoot) });
  writeJson(path.join(releases, "current.json"), { schema: 1, ...pointer("0.87.0", current), previous: pointer("0.86.0", previous) });
  writeJson(path.join(releases, "bindings/x.json"), { packRoot: bound });
  writeJson(path.join(f.state, "orchestrator/other/workers.json"), { "SHOP-1": { packRoot: worker } });
  await sweep(f.root, { askMerged: none });
  assert.equal(fs.existsSync(old), false);
  for (const kept of [worker, bound, previous, current, staged]) assert.equal(fs.existsSync(kept), true, kept);
  // A rollback whose target the sweep takes after its check refuses and leaves the working version active.
  const target = add("0.12.0", "7"), before = fs.readFileSync(path.join(releases, "current.json"), "utf8");
  assert.throws(() => activateRelease({ releasesRoot: releases, commit: "7".repeat(40), fullHash: false,
    beforeSwitch: () => spawnSync(process.execPath, [SWEEP, "--root", f.root]) }), /каталог исчез/u);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(path.join(releases, "current.json"), "utf8"), before);
});

test("MONO-1180 the background command cleans the named attempt, then sweeps, and a failure is only a line", async t => {
  const f = makeFixture(t), named = f.task("MONO-1"), other = f.task("MONO-2");
  const run = (...args) => spawnSync(process.execPath, [SWEEP, "--root", f.root, ...args], { encoding: "utf8" });
  const res = run("--issue", "MONO-1", "--attempt", "1");
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(named.worktree) || fs.existsSync(other.worktree), false);
  assert.match(run("--summary").stdout, /^Уборка: убрано файлов [1-9]/u);
  assert.equal(run("--wrong").status, 1);
});

test("MONO-1371 sweep removes abandoned verification .mt* and empty unmounted .mv* folders and preserves live, mounted and foreign ones", async t => {
  const f = makeFixture(t), shared = path.join(f.scratch, "shared"), outside = path.join(f.scratch, "outside");
  fs.mkdirSync(shared, { recursive: true });
  writeFile(path.join(outside, "keep.txt"), "safe\n");
  const mkPrivate = name => { const dir = path.join(shared, name); fs.mkdirSync(dir, { mode: 0o700 }); fs.chmodSync(dir, 0o700); return dir; };

  // 1. Dead owner (.mono-owner.json): removed immediately (even when fresh), including read-only subdirs.
  const deadOwned = mkPrivate(".mtDead01");
  writeJson(path.join(deadOwned, VERIFICATION_OWNER_FILE), { pid: 999_999_999, procStart: "Mon Jan  1 00:00:00 1999", bootUuid: "00000000-0000-4000-8000-000000000000" });
  const roSub = path.join(deadOwned, "locked");
  writeFile(path.join(roSub, "data.txt"), "old\n");
  if (process.getuid?.() !== 0) fs.chmodSync(roSub, 0o500);
  t.after(() => { try { fs.chmodSync(roSub, 0o700); } catch {} });

  // 2. Live owner (.mono-owner.json): kept even when aged >24h; reused PID (different procStart): removed immediately.
  const liveOwned = mkPrivate(".mtLive01");
  writeJson(path.join(liveOwned, VERIFICATION_OWNER_FILE), { pid: process.pid, procStart: processStart(process.pid), bootUuid: null });
  writeFile(path.join(liveOwned, "active.txt"), "live\n");
  const reusedPid = mkPrivate(".mtReus01");
  writeJson(path.join(reusedPid, VERIFICATION_OWNER_FILE), { pid: process.pid, procStart: "Mon Jan  1 00:00:00 1999", bootUuid: null });
  writeFile(path.join(reusedPid, "stale.txt"), "reused\n");

  // 3. Unowned legacy .mt* and empty unmounted .mv*: kept when <24h, removed when >=24h and free.
  const legacyTemp = mkPrivate(".mtOld001");
  writeFile(path.join(legacyTemp, "sub/file.txt"), "legacy\n");
  const emptyMount = mkPrivate(".mvOld001");

  // 4. Busy abandoned .mt*: kept while a process has cwd inside it, removed once the process exits.
  const busyTemp = mkPrivate(".mtBusy01");
  writeJson(path.join(busyTemp, VERIFICATION_OWNER_FILE), { pid: 999_999_998, procStart: "Mon Jan  1 00:00:00 1999" });
  const holder = await waiter(t, busyTemp);
  try {

  // 5. Protected cases: mounted .mv*, non-empty .mv*, non-0700 dir, symlink, foreign entries.
  const mounted = mkPrivate(".mvMnt001");
  const nonEmptyMount = mkPrivate(".mvFull01");
  writeFile(path.join(nonEmptyMount, "user.txt"), "keep\n");
  const sharedMode = path.join(shared, ".mtOpen01");
  fs.mkdirSync(sharedMode, { mode: 0o755 });
  fs.chmodSync(sharedMode, 0o755);
  const linkEntry = path.join(shared, ".mtLink01");
  fs.symlinkSync(outside, linkEntry);
  const foreignDir = path.join(shared, "SharedProject");
  writeFile(path.join(foreignDir, "doc.txt"), "foreign\n");
  const foreignDot = path.join(shared, ".other123");
  fs.mkdirSync(foreignDot, { mode: 0o700 });

  const isMounted = target => target === mounted;
  const nowMs = Date.now();
  const sweepShared = (extra = {}) => sweep(f.root, { askMerged: none, verificationParent: shared, isMounted, ...extra });

  // Fresh pass: only deadOwned and reusedPid are eligible (busyTemp is kept as busy); legacyTemp and emptyMount wait for 24h.
  const dry = await sweepShared({ dryRun: true, now: () => nowMs });
  assert.equal(actionOf(dry, deadOwned), "remove");
  assert.equal(actionOf(dry, reusedPid), "remove");
  assert.equal(actionOf(dry, busyTemp), "keep");
  assert.equal(actionOf(dry, legacyTemp), undefined);
  assert.equal(actionOf(dry, emptyMount), undefined);
  assert.equal(fs.existsSync(deadOwned), true);

  const first = await sweepShared({ now: () => nowMs });
  assert.equal(actionOf(first, deadOwned), "remove");
  assert.equal(actionOf(first, reusedPid), "remove");
  assert.equal(actionOf(first, busyTemp), "keep");
  assert.equal(fs.existsSync(deadOwned), false);
  assert.equal(fs.existsSync(reusedPid), false);
  for (const kept of [liveOwned, legacyTemp, emptyMount, busyTemp, mounted, nonEmptyMount, sharedMode, linkEntry, foreignDir, foreignDot]) {
    assert.equal(fs.existsSync(kept), true, kept);
  }

  // After 25h and after the busy process exits: legacyTemp, emptyMount and busyTemp are removed; liveOwned and all protected entries stay.
  holder.kill("SIGKILL");
  await new Promise(resolve => holder.once("exit", resolve));
  const future = nowMs + 25 * 60 * 60 * 1000;
  const second = await sweepShared({ now: () => future });
  for (const gone of [legacyTemp, emptyMount, busyTemp]) {
    assert.equal(actionOf(second, gone), "remove", gone);
    assert.equal(fs.existsSync(gone), false, gone);
  }
  for (const kept of [liveOwned, mounted, nonEmptyMount, sharedMode, linkEntry, foreignDir, foreignDot]) {
    assert.equal(fs.existsSync(kept), true, kept);
  }
  assert.equal(fs.lstatSync(linkEntry).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "safe\n");
  } finally {
    try { holder.kill("SIGKILL"); } catch {}
    try { fs.chmodSync(roSub, 0o700); } catch {}
  }
});

import "./test-fixtures/orphan-guard.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { askMergedHeads, summaryLine, sweep } from "./cleanup-sweep.mjs";
import { ownerWatchdog } from "./test-fixtures/fixture-processes.mjs";
import { retireFiles } from "./legacy-workers.mjs";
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

test("MONO-1180 QA copies of merged tasks go, evidence, .env, foreign repositories and unmerged passes stay", async t => {
  const f = makeFixture(t), task = f.task("MONO-1"), running = f.task("MONO-2", { mode: "retry" }), qa = path.join(f.root, "qa/MONO-1"), pass = path.join(qa, task.head);
  const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  const ageDir = dir => fs.utimesSync(dir, oldTime, oldTime);
  const clone = (target, head) => { fs.mkdirSync(path.dirname(target), { recursive: true }); git(f.repo, "clone", "-q", "--no-local", f.repo, target); git(target, "checkout", "-q", "--detach", head); ageDir(target); return target; };
  const plain = clone(path.join(pass, "copy"), task.head), env = clone(path.join(qa, "live/copy"), task.head), dirty = clone(path.join(qa, "dirty"), task.head);
  const ahead = clone(path.join(qa, "ahead"), task.head), scratch = path.join(qa, "scratch"), linked = clone(path.join(qa, "linked"), task.head);
  writeFile(path.join(env, ".env")); writeFile(path.join(env, "node_modules/a.js")); writeFile(path.join(dirty, "note.txt"));
  git(ahead, "checkout", "-q", "-b", "tester"); git(ahead, "commit", "-q", "--allow-empty", "-m", "tester"); git(ahead, "checkout", "-q", "--detach", task.head);
  fs.mkdirSync(scratch); git(scratch, "init", "-q"); git(scratch, "commit", "-q", "--allow-empty", "-m", "own");
  git(linked, "worktree", "add", "-q", "--detach", path.join(f.scratch, "side"));
  for (const dir of [env, dirty, ahead, scratch, linked]) ageDir(dir);
  writeFile(path.join(qa, "host-mutex.db")); writeFile(path.join(pass, "report.md")); writeFile(path.join(pass, "video.mp4"));
  const ids = [1, 2, 3].map(n => `00000000-0000-4000-8000-00000000000${n}`);
  const workspace = (issue, head, launchId, suffix, stale = false) => {
    const target = path.join(f.state, "qa-copies.noindex", `${issue}-${suffix}`);
    const record = path.join(f.root, "qa", issue, head, `workspace-${launchId}.json`);
    writeFile(path.join(target, "copy/file")); writeJson(record, { path: target, issue, head, scope: "task", launchId });
    if (stale) { ageDir(target); ageDir(record); }
    return target;
  };
  const runDir = path.join(f.root, "qa/MONO-2", running.head), runCopy = clone(path.join(runDir, "copy"), running.head);
  const over = workspace("MONO-1", task.head, ids[0], "aaaaaa", true), current = workspace("MONO-2", running.head, ids[2], "cccccc", false);

  const result = await sweep(f.root, { askMerged: none });
  for (const target of [plain, over]) assert.equal(fs.existsSync(target), false, target);
  for (const target of [dirty, ahead, scratch, linked, runCopy, current, path.join(pass, "report.md"), path.join(pass, "video.mp4"), path.join(env, ".env"), path.join(env, ".git")])
    assert.equal(fs.existsSync(target), true, target);
  assert.equal(actionOf(result, env), "trim");
  assert.equal(fs.existsSync(path.join(env, "node_modules")), false);
});

test("MONO-1180 a QA copy stays when its commits are not in the merged history", async t => {
  const f = makeFixture(t), task = f.task("MONO-1"), other = f.task("MONO-3", { mode: "retry" }), qa = path.join(f.root, "qa/MONO-1");
  const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  const clone = (name, head) => { const target = path.join(qa, name); fs.mkdirSync(qa, { recursive: true }); git(f.repo, "clone", "-q", "--no-local", f.repo, target); git(target, "checkout", "-q", "--detach", head); fs.utimesSync(target, oldTime, oldTime); return target; };
  const plain = clone("plain", task.head), unmerged = clone("unmerged", other.head), reflog = clone("reflog", task.head), amended = clone("amended", task.head);
  git(reflog, "commit", "-q", "--allow-empty", "-m", "tester"); git(reflog, "checkout", "-q", "--detach", task.head);
  git(amended, "merge", "-q", "--no-edit", other.head); git(amended, "commit", "-q", "--amend", "--allow-empty", "-m", "tester");
  for (const dir of [unmerged, reflog, amended]) fs.utimesSync(dir, oldTime, oldTime);
  await sweep(f.root, { askMerged: none });
  assert.deepEqual([plain, unmerged, reflog, amended].map(dir => fs.existsSync(dir)), [false, true, true, true]);
});

test("MONO-1507 sweep keeps a qa.mjs copy younger than 7 days and removes it once older than 7 days", async t => {
  const f = makeFixture(t), task = f.task("MONO-1");
  const qaCli = path.resolve("scripts/orchestrator/qa.mjs");
  const res = spawnSync(process.execPath, [qaCli, "copy", "--root", f.root, "--issue", "MONO-1", "--head", task.head, "--source", task.worktree, "--mode", "given-version"], {
    encoding: "utf8",
    env: { ...process.env, MONO_HOST: "cli" },
  });
  assert.equal(res.status, 0, res.stderr);
  const created = JSON.parse(res.stdout);
  const recordFile = path.join(f.root, "qa/MONO-1", task.head, `workspace-${created.launchId}.json`);
  assert.equal(fs.existsSync(created.copy), true);
  assert.equal(fs.existsSync(created.workspace), true);
  assert.equal(fs.existsSync(recordFile), true);

  // Immediately after qa.mjs copy AND at 4 days (< 7 days), sweep MUST keep the copy even for a merged task.
  await sweep(f.root, { askMerged: none });
  assert.equal(fs.existsSync(created.workspace), true, "fresh QA workspace stays during active pass");
  assert.equal(fs.existsSync(created.copy), true, "fresh QA copy stays during active pass");
  const fourDaysAgo = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
  for (const target of [created.copy, created.workspace, recordFile]) fs.utimesSync(target, fourDaysAgo, fourDaysAgo);
  await sweep(f.root, { askMerged: none });
  assert.equal(fs.existsSync(created.workspace), true, "4-day QA workspace (< 7 days) still stays");

  // Once older than 7 days, sweep cleans the copy and workspace record.
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  for (const target of [created.copy, created.workspace, recordFile]) fs.utimesSync(target, eightDaysAgo, eightDaysAgo);
  await sweep(f.root, { askMerged: none });
  assert.equal(fs.existsSync(created.workspace), false, "QA workspace older than 7 days is removed");
  assert.equal(fs.existsSync(recordFile), false, "stale workspace record is removed");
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

import "./test-fixtures/orphan-guard.mjs";
import "./test-fixtures/decision-home.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_LOCK_MAX_AGE_MS,
  SEVEN_DAYS_MS,
  extractIssueAttempts,
  housekeep,
  formatHousekeepReport,
  maybeTriggerWatcherHousekeep,
  parseLsofCwdOutput,
  resolveStateRootFromOrchestrator,
  spawnHousekeepBackground,
} from "./housekeep.mjs";
import {
  NOINDEX_MARKER,
  NO_GIT_AUTO_MAINTENANCE_ARGS,
  atomicJson,
  disableGitAutoMaintenance,
  durableDirectory,
  ensureNoIndexMarker,
  mkdtempNoIndex,
} from "./runtime.mjs";
import { reviewSessionStore } from "./review-rounds.mjs";
import { decisionScratch } from "./decision-storage.mjs";
import { parsePmsetLog } from "./qa-sleep.mjs";

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const housekeepScript = path.join(checkout, "scripts", "housekeep.mjs");
const retireScript = path.join(checkout, "scripts", "orchestrator", "retire.mjs");

function makeTempDir(t, prefix = "mono-housekeep-test-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Guard: tests must NEVER invoke live housekeep (dryRun: false) outside a temp fixture under os.tmpdir().
function runLiveHousekeep(opts) {
  const realTmp = fs.realpathSync(os.tmpdir());
  const target = opts?.stateRoot ?? opts?.orchestratorRoot;
  assert.equal(typeof target, "string", "live housekeep test requires an explicit temp stateRoot");
  const realTarget = fs.realpathSync(path.resolve(target));
  assert.ok(
    realTarget.startsWith(realTmp + path.sep),
    `refusing to run dryRun:false outside os.tmpdir() (${realTmp}): got ${realTarget}`,
  );
  return housekeep({ ...opts, dryRun: false });
}

function writeFile(filePath, content = "x", mtimeMs = null) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  if (mtimeMs !== null) {
    const d = new Date(mtimeMs);
    fs.utimesSync(filePath, d, d);
  }
}

function setMtimeRecursive(root, mtimeMs) {
  const d = new Date(mtimeMs);
  const dirs = [];
  const stack = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      dirs.push(cur);
      for (const entry of fs.readdirSync(cur)) {
        stack.push(path.join(cur, entry));
      }
    } else {
      fs.utimesSync(cur, d, d);
    }
  }
  for (let i = dirs.length - 1; i >= 0; i -= 1) {
    fs.utimesSync(dirs[i], d, d);
  }
}

function gitRun(cwd, args, extraEnv = {}) {
  const res = spawnSync("git", [
    "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null",
    "-c", "commit.gpgsign=false",
    "-c", "user.name=Test",
    "-c", "user.email=test@example.invalid",
    ...NO_GIT_AUTO_MAINTENANCE_ARGS,
    ...args,
  ], {
    cwd,
    encoding: "utf8",
    env: disableGitAutoMaintenance({ PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...extraEnv }),
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed:\n${res.stderr}`);
  return res.stdout.trim();
}

function makeCleanGitRepo(dir, mtimeMs = null) {
  fs.mkdirSync(dir, { recursive: true });
  gitRun(dir, ["init", "-b", "main"]);
  writeFile(path.join(dir, ".gitignore"), "node_modules/\n.next-stand/\n");
  writeFile(path.join(dir, "README.md"), "repo\n");
  gitRun(dir, ["add", "."]);
  gitRun(dir, ["commit", "-m", "init"]);
  if (mtimeMs !== null) setMtimeRecursive(dir, mtimeMs);
}

test("guard: runLiveHousekeep refuses paths outside os.tmpdir()", () => {
  assert.throws(
    () => runLiveHousekeep({ stateRoot: checkout }),
    /refusing to run dryRun:false outside os\.tmpdir\(\)/,
  );
});

// ---- Round-2 final blocker fixtures (R2-1 through R2-6) ----

test("R2-1: universal 7-day full-depth mtime rule and single lsof process-cwd scan protect every category including verify-wt", async t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const nowMs = Date.now();
  const tenDaysAgo = nowMs - 10 * 24 * 3600 * 1000;
  const twoHoursAgo = nowMs - 2 * 3600 * 1000;

  // Verify parseLsofCwdOutput ignores selfPid and non-cwd entries while keeping all other process cwds.
  const parsedCwds = parseLsofCwdOutput([
    `p${process.pid}`,
    "fcwd",
    "n/should-ignore-self",
    "p4242",
    "fcwd",
    "n/Users/sasha/.mono-agent-workflow/qa-copies/whispr-old/sub",
    "p4243",
    "ftxt",
    "n/usr/bin/node",
    "fcwd",
    "n/Users/sasha/.mono-agent-workflow/verify-wt/wt-live",
  ].join("\n"), process.pid);
  assert.deepEqual(parsedCwds.sort(), [
    "/Users/sasha/.mono-agent-workflow/qa-copies/whispr-old/sub",
    "/Users/sasha/.mono-agent-workflow/verify-wt/wt-live",
  ]);

  // 1. Old (>10d) qa-copy with a REAL running child process whose cwd is inside a subdir (relative-path QA, no path in argv!).
  const copyWithRealCwd = path.join(stateRoot, "qa-copies", "whispr-old-cwd");
  const cwdSubdir = path.join(copyWithRealCwd, "nested", "work");
  makeCleanGitRepo(copyWithRealCwd);
  fs.mkdirSync(cwdSubdir, { recursive: true });
  setMtimeRecursive(copyWithRealCwd, tenDaysAgo);

  const sleeper = spawn(process.execPath, ["-e", "process.stdout.write('ready\\n'); setTimeout(() => {}, 30000)"], {
    cwd: cwdSubdir,
    stdio: ["ignore", "pipe", "ignore"],
  });
  t.after(() => { try { sleeper.kill("SIGKILL"); } catch {} });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("sleeper did not start")), 5000);
    sleeper.stdout.once("data", () => { clearTimeout(timer); resolve(); });
    sleeper.once("error", err => { clearTimeout(timer); reject(err); });
    sleeper.once("exit", code => { clearTimeout(timer); reject(new Error(`sleeper exited early: ${code}`)); });
  });

  // 2. Old (>10d) qa-copy with NO live cwd -> removed.
  const copySafe = path.join(stateRoot, "qa-copies", "whispr-old-idle");
  makeCleanGitRepo(copySafe, tenDaysAgo);

  // 3. Clean merged verify-wt whose files are <7d old -> MUST STAY under universal 7-day rule!
  //    Clean merged verify-wt whose files are >10d old AND has no cwd -> REMOVED!
  const repo = path.join(tmp, "repo");
  const wtRoot = path.join(stateRoot, "verify-wt");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(wtRoot, { recursive: true });
  gitRun(repo, ["init", "-b", "main"]);
  writeFile(path.join(repo, "a.txt"), "v1\n");
  gitRun(repo, ["add", "."]);
  gitRun(repo, ["commit", "-m", "init"]);
  const sha = gitRun(repo, ["rev-parse", "HEAD"]);
  gitRun(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

  const wtFresh = path.join(wtRoot, "wt-merged-fresh");
  const wtOld = path.join(wtRoot, "wt-merged-old");
  gitRun(repo, ["worktree", "add", "--detach", wtFresh, sha]);
  gitRun(repo, ["worktree", "add", "--detach", wtOld, sha]);
  setMtimeRecursive(wtFresh, twoHoursAgo);
  setMtimeRecursive(wtOld, tenDaysAgo);

  // 4. Empty probe dir younger than 7d (2h old) -> MUST STAY under universal 7-day rule!
  const probeFresh = path.join(stateRoot, "workbench-probes", "fresh-probe");
  fs.mkdirSync(path.join(probeFresh, "hooks"), { recursive: true });
  setMtimeRecursive(probeFresh, twoHoursAgo);

  // Run with REAL lsof (no readProcessCwds override!) so the real child's cwd protects copyWithRealCwd.
  const res = runLiveHousekeep({ stateRoot, nowMs, readProcesses: () => [] });
  assert.equal(res.errors.length, 0);
  assert.equal(fs.existsSync(copyWithRealCwd), true, "old copy with live child cwd (no path in argv) must stay");
  assert.equal(fs.existsSync(copySafe), false, "old idle copy removed");
  assert.equal(fs.existsSync(wtFresh), true, "clean merged verify-wt <7d must stay");
  assert.equal(fs.existsSync(wtOld), false, "clean merged verify-wt >7d removed");
  assert.equal(fs.existsSync(probeFresh), true, "empty probe <7d must stay");

  // Also verify readProcessCwds is called ONCE per run (parsed once).
  let cwdCalls = 0;
  const copySecond = path.join(stateRoot, "qa-copies", "second-copy");
  const copyThird = path.join(stateRoot, "qa-copies", "third-copy");
  makeCleanGitRepo(copySecond, tenDaysAgo);
  makeCleanGitRepo(copyThird, tenDaysAgo);
  const resCounted = runLiveHousekeep({
    stateRoot,
    nowMs,
    readProcesses: () => [],
    readProcessCwds: () => {
      cwdCalls += 1;
      return [path.join(copySecond, "inner")];
    },
  });
  assert.equal(cwdCalls, 1, "process cwds scan must execute exactly once per run");
  assert.equal(resCounted.errors.length, 0);
  assert.equal(fs.existsSync(copySecond), true, "injected process cwd protects target");
  assert.equal(fs.existsSync(copyThird), false, "unprotected old target removed");
});

test("R2-2: retiring a1 matches only (issue, a1) and never covers a2, a10, or unnumbered copies", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const monoRoot = path.join(stateRoot, "orchestrator", "mono-agent-workflow");
  const nowMs = Date.now();
  const tenDaysAgo = nowMs - 10 * 24 * 3600 * 1000;
  const twoHoursAgo = nowMs - 2 * 3600 * 1000;

  assert.deepEqual([...extractIssueAttempts("MONO-50-a1-deadbeef")], ["MONO-50#a1"]);
  assert.deepEqual([...extractIssueAttempts("MONO-50-a10-deadbeef")], ["MONO-50#a10"]);
  assert.deepEqual([...extractIssueAttempts("MONO-50-deadbeef")], []);

  // Only MONO-50 a1 is retired (in consumed/ and ledger.md); a2 is NOT retired.
  atomicJson(path.join(monoRoot, "consumed", "MONO-50-a1", "retired.json"), { issue: "MONO-50", attempt: 1 });
  writeFile(
    path.join(monoRoot, "ledger.md"),
    '- 2026-12-23T01:00:00Z RETIRED {"issue":"MONO-50","attempt":1,"mode":"retry"}\n',
  );

  // Copies for a1 (old), a2 (old + fresh), a10 (old), and unnumbered (old) + review-session for a1 vs a10.
  const copyA1Old = path.join(stateRoot, "qa-copies", "MONO-50-a1-old");
  const copyA2Old = path.join(stateRoot, "qa-copies", "MONO-50-a2-old");
  const copyA2Fresh = path.join(stateRoot, "qa-copies", "MONO-50-a2-fresh");
  const copyA10Old = path.join(stateRoot, "qa-copies", "MONO-50-a10-old");
  const copyUnnumbered = path.join(stateRoot, "qa-copies", "MONO-50-unnumbered");
  makeCleanGitRepo(copyA1Old, tenDaysAgo);
  makeCleanGitRepo(copyA2Old, tenDaysAgo);
  makeCleanGitRepo(copyA2Fresh, twoHoursAgo);
  makeCleanGitRepo(copyA10Old, tenDaysAgo);
  makeCleanGitRepo(copyUnnumbered, tenDaysAgo);

  const sessA1 = path.join(stateRoot, "evidence", "mono-agent-workflow", "review-sessions", "s1", "codex-home-code-review.noindex");
  atomicJson(path.join(path.dirname(sessA1), "sessions.json"), { pinsFile: path.join(monoRoot, "dispatch", "MONO-50-a1", "pins.json") });
  writeFile(path.join(sessA1, "cache.bin"), "a1", tenDaysAgo);
  setMtimeRecursive(sessA1, tenDaysAgo);

  const sessA10 = path.join(stateRoot, "evidence", "mono-agent-workflow", "review-sessions", "s10", "codex-home-code-review.noindex");
  atomicJson(path.join(path.dirname(sessA10), "sessions.json"), { pinsFile: path.join(monoRoot, "dispatch", "MONO-50-a10", "pins.json") });
  writeFile(path.join(sessA10, "cache.bin"), "a10", tenDaysAgo);
  setMtimeRecursive(sessA10, tenDaysAgo);

  // 1. --retire-attempt for (MONO-50, a1) removes ONLY a1 targets (never a2, a10, or unnumbered!).
  const retireRes = runLiveHousekeep({
    stateRoot,
    product: "mono-agent-workflow",
    issue: "MONO-50",
    attempt: 1,
    retireAttempt: true,
    nowMs,
    readProcesses: () => [],
    readProcessCwds: () => [],
  });
  assert.equal(retireRes.errors.length, 0);
  assert.equal(fs.existsSync(copyA1Old), false, "retired a1 old copy removed");
  assert.equal(fs.existsSync(sessA1), false, "retired a1 old review codex-home removed");
  assert.equal(fs.existsSync(copyA2Old), true, "a2 old copy NOT touched by a1 retirement");
  assert.equal(fs.existsSync(copyA2Fresh), true, "a2 fresh copy NOT touched by a1 retirement");
  assert.equal(fs.existsSync(copyA10Old), true, "a10 copy NOT falsely matched by a1 prefix");
  assert.equal(fs.existsSync(copyUnnumbered), true, "unnumbered copy NOT matched by a1 retirement");
  assert.equal(fs.existsSync(sessA10), true, "a10 review session NOT matched by a1");

  // 2. Full run: a2 fresh copy STILL protected (never treated as retired by a1!).
  const fullRes = runLiveHousekeep({
    stateRoot,
    nowMs,
    readProcesses: () => [],
    readProcessCwds: () => [],
  });
  assert.equal(fullRes.errors.length, 0);
  assert.equal(fs.existsSync(copyA2Fresh), true, "fresh a2 copy kept in full run even though a1 is retired");
});

test("R2-3: full-depth age check and unlimited-depth dirty git search (skipping node_modules/.git)", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const zeniRoot = path.join(stateRoot, "orchestrator", "zeni");
  const nowMs = Date.now();
  const tenDaysAgo = nowMs - 10 * 24 * 3600 * 1000;
  const twoHoursAgo = nowMs - 2 * 3600 * 1000;

  // 1. Fresh file buried 6 levels deep inside an otherwise 10-day-old qa-work dir -> MUST STAY!
  const deepFreshDir = path.join(zeniRoot, "qa-work", "deep-fresh-file");
  const deepFile = path.join(deepFreshDir, "l1", "l2", "l3", "l4", "l5", "l6", "recent.txt");
  writeFile(deepFile, "fresh at depth 6\n", twoHoursAgo);
  setMtimeRecursive(deepFreshDir, tenDaysAgo);
  fs.utimesSync(deepFile, new Date(twoHoursAgo), new Date(twoHoursAgo));

  // 2. Dirty git repo buried 5 levels deep inside a clean outer git repo -> MUST STAY!
  const deepDirtyOuter = path.join(zeniRoot, "qa-work", "deep-dirty-git");
  makeCleanGitRepo(deepDirtyOuter);
  writeFile(path.join(deepDirtyOuter, ".gitignore"), "node_modules/\nscratch/\n");
  gitRun(deepDirtyOuter, ["add", ".gitignore"]);
  gitRun(deepDirtyOuter, ["commit", "-m", "ignore scratch"]);
  const deepInnerRepo = path.join(deepDirtyOuter, "scratch", "l1", "l2", "l3", "l4", "inner-repo");
  makeCleanGitRepo(deepInnerRepo);
  writeFile(path.join(deepInnerRepo, "README.md"), "uncommitted deep edit\n");
  setMtimeRecursive(deepDirtyOuter, tenDaysAgo);

  // 3. Clean >10d repo whose node_modules/pkg contains a stray dirty .git (node_modules is skipped in git scan) -> REMOVED!
  const cleanWithNmGit = path.join(zeniRoot, "qa-work", "clean-with-nm-git");
  makeCleanGitRepo(cleanWithNmGit);
  const nmFakeGit = path.join(cleanWithNmGit, "node_modules", "some-dep");
  makeCleanGitRepo(nmFakeGit);
  writeFile(path.join(nmFakeGit, "dirty-in-nm.txt"), "regenerable dep\n");
  setMtimeRecursive(cleanWithNmGit, tenDaysAgo);

  const res = runLiveHousekeep({
    stateRoot,
    nowMs,
    readProcesses: () => [],
    readProcessCwds: () => [],
  });
  assert.equal(res.errors.length, 0);
  assert.equal(fs.existsSync(deepFreshDir), true, "dir with fresh file at depth 6 must stay");
  assert.equal(fs.existsSync(deepDirtyOuter), true, "dir with dirty git repo at depth 5 inside clean outer repo must stay");
  assert.equal(fs.existsSync(cleanWithNmGit), false, "clean >7d repo removes regenerable node_modules without descending into node_modules for git status");
});

test("R2-4: leftover .trash.noindex/<old-run> dirs from crashed runs are swept at startup under housekeep.lock", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const nowMs = Date.now();

  const leftoverRun1 = path.join(stateRoot, ".trash.noindex", "99999-abcdef123456", "1-crashed-copy");
  const leftoverRun2 = path.join(stateRoot, ".trash.noindex", "88888-fedcba654321", "1-other-copy");
  writeFile(path.join(leftoverRun1, "big.bin"), "leftover1");
  writeFile(path.join(leftoverRun2, "big.bin"), "leftover2");

  // Dry-run must NOT touch leftover trash.
  const dry = housekeep({ stateRoot, dryRun: true, nowMs, readProcesses: () => [], readProcessCwds: () => [] });
  assert.equal(dry.sweptTrashEntries, 0);
  assert.equal(fs.existsSync(leftoverRun1), true, "dry-run leaves .trash.noindex untouched");

  // Live run (even with zero new candidates) sweeps all leftover run dirs under the lock.
  const live = runLiveHousekeep({ stateRoot, nowMs, readProcesses: () => [], readProcessCwds: () => [] });
  assert.equal(live.errors.length, 0);
  assert.equal(live.sweptTrashEntries, 2);
  assert.equal(fs.existsSync(path.join(stateRoot, ".trash.noindex")), false, "leftover .trash.noindex fully removed");
});

test("R2-5: housekeep.lock stores pid + process start time and reclaims on reused PID or lock older than 6h", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const orchRoot = path.join(stateRoot, "orchestrator", "demo");
  fs.mkdirSync(orchRoot, { recursive: true });
  const nowMs = Date.now();
  const tenDaysAgo = nowMs - 10 * 24 * 3600 * 1000;
  const tenMinAgo = nowMs - 10 * 60 * 1000;
  const sevenHoursAgo = nowMs - 7 * 3600 * 1000;
  const lockFile = path.join(stateRoot, "housekeep.lock");

  const copy1 = path.join(stateRoot, "qa-copies", "ZENI-701-old");
  makeCleanGitRepo(copy1, tenDaysAgo);

  // 1. Live holder with MATCHING start time and age < 6h -> blocked!
  writeFile(lockFile, JSON.stringify({
    pid: 999111,
    procStart: "Wed Dec 23 13:00:00 2026",
    token: "active",
    startedAt: new Date(tenMinAgo).toISOString(),
    startedAtMs: tenMinAgo,
  }));
  const blocked = runLiveHousekeep({
    stateRoot,
    nowMs,
    readProcesses: () => [{ pid: 999111, ppid: 1, group: 999111, state: "S", uid: 501, procStart: "Wed Dec 23 13:00:00 2026" }],
    readProcessCwds: () => [],
  });
  assert.equal(blocked.skippedLocked, true);
  assert.equal(fs.existsSync(copy1), true, "valid live lock blocks cleanup");

  // 2. Same PID is live, but process start time DIFFERS (reused PID!) -> reclaimed!
  const reclaimedReusedPid = runLiveHousekeep({
    stateRoot,
    nowMs,
    readProcesses: () => [{ pid: 999111, ppid: 1, group: 999111, state: "S", uid: 501, procStart: "Wed Dec 23 14:10:00 2026" }],
    readProcessCwds: () => [],
  });
  assert.equal(reclaimedReusedPid.skippedLocked, false);
  assert.equal(fs.existsSync(copy1), false, "reused-PID lock reclaimed and cleanup succeeded");
  assert.equal(fs.existsSync(lockFile), false, "lock released after run");

  // 3. Same PID is live with MATCHING start time, but lock is > 6h old -> reclaimed!
  const copy2 = path.join(stateRoot, "qa-copies", "ZENI-702-old");
  makeCleanGitRepo(copy2, tenDaysAgo);
  writeFile(lockFile, JSON.stringify({
    pid: 999112,
    procStart: "Wed Dec 23 07:00:00 2026",
    token: "stuck",
    startedAt: new Date(sevenHoursAgo).toISOString(),
    startedAtMs: sevenHoursAgo,
  }), sevenHoursAgo);
  const reclaimedOld = runLiveHousekeep({
    stateRoot,
    nowMs,
    readProcesses: () => [{ pid: 999112, ppid: 1, group: 999112, state: "S", uid: 501, procStart: "Wed Dec 23 07:00:00 2026" }],
    readProcessCwds: () => [],
  });
  assert.equal(reclaimedOld.skippedLocked, false);
  assert.equal(fs.existsSync(copy2), false, ">6h lock reclaimed and cleanup succeeded");
  assert.equal(DEFAULT_LOCK_MAX_AGE_MS, 6 * 60 * 60 * 1000);

  // 4. Watcher trigger also reclaims reused-PID lock and >6h lock instead of staying stuck.
  const t0 = nowMs - 25 * 3600 * 1000;
  writeFile(lockFile, JSON.stringify({
    pid: 999113,
    procStart: "Tue Dec 22 10:00:00 2026",
    token: "old",
    startedAtMs: tenMinAgo,
  }));
  const spawned = [];
  const watcherRes = maybeTriggerWatcherHousekeep({
    root: orchRoot,
    nowMs,
    startedAtMs: t0,
    getPower: () => [],
    spawnBg: opts => { spawned.push(opts); return { spawned: true, pid: 555002 }; },
    readProcesses: () => [{ pid: 999113, ppid: 1, group: 999113, state: "S", uid: 501, procStart: "Wed Dec 23 14:00:00 2026" }],
  });
  assert.equal(watcherRes.triggered, true, "watcher ignores lock with reused PID");
  assert.equal(spawned.length, 1);
});

test("R2-6: background spawn attaches error handler for async EAGAIN and catches sync EMFILE without crashing caller", async t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  fs.mkdirSync(stateRoot, { recursive: true });
  const logFile = path.join(stateRoot, "housekeep.log");

  const bgEnabledEnv = { ...process.env, MONO_HOUSEKEEP_BACKGROUND: "1" };
  // 0. Disabled via MONO_HOUSEKEEP_BACKGROUND=0 -> no spawn and no housekeep.log created.
  const disabledRes = spawnHousekeepBackground({
    stateRoot,
    reason: "retire",
    retireAttempt: true,
    issue: "MONO-9",
    attempt: 1,
    env: { ...process.env, MONO_HOUSEKEEP_BACKGROUND: "0" },
  });
  assert.deepEqual(disabledRes, { spawned: false, reason: "disabled" });
  assert.equal(fs.existsSync(logFile), false, "disabled background spawn must not touch housekeep.log");

  // 1. Async EventEmitter 'error' event (EAGAIN) on next tick -> handled, logged, no crash!
  let fakeChild = null;
  const asyncRes = spawnHousekeepBackground({
    stateRoot,
    reason: "retire",
    retireAttempt: true,
    issue: "MONO-9",
    attempt: 1,
    env: bgEnabledEnv,
    spawnFn: () => {
      fakeChild = new EventEmitter();
      fakeChild.pid = undefined;
      fakeChild.unref = () => {};
      process.nextTick(() => {
        const err = new Error("spawn EAGAIN");
        err.code = "EAGAIN";
        fakeChild.emit("error", err);
      });
      return fakeChild;
    },
  });
  assert.equal(asyncRes.spawned, true);
  assert.ok(fakeChild.listenerCount("error") >= 1, "child must have an error listener attached");
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.match(fs.readFileSync(logFile, "utf8"), /housekeep\(retire\) spawn-error=EAGAIN/);

  // 2. Synchronous throw (EMFILE) -> caught, logged, never throws!
  const syncRes = spawnHousekeepBackground({
    stateRoot,
    reason: "watcher-daily",
    env: bgEnabledEnv,
    spawnFn: () => {
      const err = new Error("spawn EMFILE");
      err.code = "EMFILE";
      throw err;
    },
  });
  assert.equal(syncRes.spawned, false);
  assert.equal(syncRes.reason, "EMFILE");
  assert.match(fs.readFileSync(logFile, "utf8"), /housekeep\(watcher-daily\) spawn-error=EMFILE/);
});

// ---- Round-1 blocker fixtures (B1 through B8b) ----

test("B1 & B7: releases/ and control.json.pre-update-* are never deleted", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const monoRoot = path.join(stateRoot, "orchestrator", "mono-agent-workflow");
  const nowMs = Date.now();
  const veryOldMs = nowMs - 30 * 24 * 3600 * 1000;

  const shas = ["1", "2", "3", "4", "5"].map(ch => ch.repeat(40));
  for (const sha of shas) {
    const dir = path.join(stateRoot, "releases", sha);
    writeFile(path.join(dir, "VERSION"), "0.70.0\n", veryOldMs);
    writeFile(path.join(dir, "release-manifest.json"), JSON.stringify({ commit: sha, publishedAt: new Date(veryOldMs).toISOString() }), veryOldMs);
    setMtimeRecursive(dir, veryOldMs);
  }
  atomicJson(path.join(stateRoot, "releases", "current.json"), { commit: shas[4] });

  const versions = ["0.72.0", "0.73.0", "0.74.0", "0.75.0", "0.76.0", "0.77.0", "0.78.0", "0.79.0"];
  for (const ver of versions) {
    writeFile(path.join(monoRoot, `control.json.pre-update-${ver}`), `{"v":"${ver}"}\n`, veryOldMs);
  }

  const res = runLiveHousekeep({ stateRoot, nowMs, readProcesses: () => [], readProcessCwds: () => [] });
  assert.equal(res.errors.length, 0);
  assert.equal(res.byCategory["old-releases"], undefined);
  assert.equal(res.byCategory["control-pre-update"], undefined);
  for (const sha of shas) {
    assert.equal(fs.existsSync(path.join(stateRoot, "releases", sha, "VERSION")), true, `release ${sha} must stay`);
  }
  for (const ver of versions) {
    assert.equal(fs.existsSync(path.join(monoRoot, `control.json.pre-update-${ver}`)), true, `pre-update-${ver} must stay`);
  }
});

test("B2: codex-home copies are deleted only when older than 7 days by mtime of dir AND newest file", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const monoRoot = path.join(stateRoot, "orchestrator", "mono-agent-workflow");
  const nowMs = Date.now();
  const tenDaysAgo = nowMs - 10 * 24 * 3600 * 1000;
  const twoHoursAgo = nowMs - 2 * 3600 * 1000;
  const oneDayAgo = nowMs - 24 * 3600 * 1000;

  atomicJson(path.join(monoRoot, "consumed", "MONO-50-a1", "retired.json"), { issue: "MONO-50", attempt: 1 });

  const noSessionsReview = path.join(stateRoot, "evidence", "mono-agent-workflow", "review-sessions", "in-flight-no-json", "codex-home-code-review.noindex");
  writeFile(path.join(noSessionsReview, "sessions", "rollout.jsonl"), "live", twoHoursAgo);
  setMtimeRecursive(noSessionsReview, twoHoursAgo);

  const nestedFreshReview = path.join(stateRoot, "evidence", "mono-agent-workflow", "review-sessions", "nested-fresh", "codex-home-code-review.noindex");
  writeFile(path.join(nestedFreshReview, "config.toml"), "[mcp]\n", tenDaysAgo);
  writeFile(path.join(nestedFreshReview, "sessions", "active-rollout.jsonl"), "recent", oneDayAgo);
  fs.utimesSync(nestedFreshReview, new Date(tenDaysAgo), new Date(tenDaysAgo));

  const qaNestedFresh = path.join(monoRoot, "qa", "MONO-50", "a".repeat(40), "run-fresh", "codex-home");
  writeFile(path.join(qaNestedFresh, "models_cache.json"), "old", tenDaysAgo);
  writeFile(path.join(qaNestedFresh, "sessions", "recent.jsonl"), "recent", oneDayAgo);
  fs.utimesSync(qaNestedFresh, new Date(tenDaysAgo), new Date(tenDaysAgo));

  const staleReview = path.join(stateRoot, "evidence", "mono-agent-workflow", "review-sessions", "old-scope", "codex-home-code-review.noindex");
  atomicJson(path.join(path.dirname(staleReview), "sessions.json"), { pinsFile: path.join(monoRoot, "dispatch", "MONO-50-a1", "pins.json"), roles: {} });
  writeFile(path.join(staleReview, "cache.bin"), "stale-review", tenDaysAgo);
  setMtimeRecursive(staleReview, tenDaysAgo);

  const staleQaHome = path.join(monoRoot, "qa", "MONO-50", "a".repeat(40), "run-old", "codex-home");
  writeFile(path.join(staleQaHome, "models_cache.json"), "stale-qa", tenDaysAgo);
  // Codex plugin cache inside codex-home often holds a partial/dirty .git checkout; it is still ephemeral cache, not a user repo.
  const pluginCacheRepo = path.join(staleQaHome, ".tmp", "plugins");
  makeCleanGitRepo(pluginCacheRepo);
  writeFile(path.join(pluginCacheRepo, "partial-plugin.json"), "cache\n");
  setMtimeRecursive(staleQaHome, tenDaysAgo);

  const staleEvStructural = path.join(stateRoot, "evidence", "mono-agent-workflow", "qa", "MONO-50", "deadbeef", "live", "codex", "home");
  writeFile(path.join(staleEvStructural, "config.toml"), "[mcp]\n", tenDaysAgo);
  writeFile(path.join(staleEvStructural, "plugins", "pack.bin"), "stale-ev", tenDaysAgo);
  writeFile(path.join(path.dirname(staleEvStructural), "report.md"), "keep report\n", tenDaysAgo);
  setMtimeRecursive(staleEvStructural, tenDaysAgo);

  const res = runLiveHousekeep({ stateRoot, nowMs, readProcesses: () => [], readProcessCwds: () => [] });
  assert.equal(res.errors.length, 0);
  assert.equal(fs.existsSync(noSessionsReview), true, "2h codex-home without sessions.json must stay");
  assert.equal(fs.existsSync(nestedFreshReview), true, "codex-home with 1d nested file must stay");
  assert.equal(fs.existsSync(qaNestedFresh), true, "QA codex-home with 1d nested file must stay");
  assert.equal(fs.existsSync(staleReview), false, "10d review codex-home removed");
  assert.equal(fs.existsSync(path.join(path.dirname(staleReview), "sessions.json")), true, "sessions.json kept");
  assert.equal(fs.existsSync(staleQaHome), false, "10d QA codex-home removed");
  assert.equal(fs.existsSync(staleEvStructural), false, "10d structural evidence codex home removed");
  assert.equal(fs.existsSync(path.join(path.dirname(staleEvStructural), "report.md")), true, "evidence report.md kept");
});

test("B3: TOCTOU per-target re-check skips newly active/live targets and atomically renames deleted targets via .trash.noindex", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const monoRoot = path.join(stateRoot, "orchestrator", "mono-agent-workflow");
  const nowMs = Date.now();
  const tenDaysAgo = nowMs - 10 * 24 * 3600 * 1000;

  atomicJson(path.join(monoRoot, "workers.json"), {});
  atomicJson(path.join(monoRoot, "consumed", "MONO-201-a1", "retired.json"), { issue: "MONO-201", attempt: 1 });
  atomicJson(path.join(monoRoot, "consumed", "MONO-202-a1", "retired.json"), { issue: "MONO-202", attempt: 1 });
  atomicJson(path.join(monoRoot, "consumed", "MONO-203-a1", "retired.json"), { issue: "MONO-203", attempt: 1 });

  const copyWorkersRace = path.join(stateRoot, "qa-copies", "MONO-201-a1-aaaa");
  const copyPidRace = path.join(stateRoot, "qa-copies", "MONO-202-a1-bbbb");
  const copySafe = path.join(stateRoot, "qa-copies", "MONO-203-a1-cccc");
  makeCleanGitRepo(copyWorkersRace, tenDaysAgo);
  makeCleanGitRepo(copyPidRace, tenDaysAgo);
  makeCleanGitRepo(copySafe, tenDaysAgo);

  let liveRows = [];
  let liveArgv = new Map();
  const stagedEvents = [];

  const res = runLiveHousekeep({
    stateRoot,
    nowMs,
    readProcesses: () => liveRows,
    readArgv: () => liveArgv,
    readProcessCwds: () => [],
    beforeDeleteTarget(item) {
      if (item.path === copyWorkersRace) {
        atomicJson(path.join(monoRoot, "workers.json"), {
          "MONO-201": { issue: "MONO-201", attempt: 2, stage: "mono-deliver", pid: 888001 },
        });
      }
      if (item.path === copyPidRace) {
        liveRows = [{ pid: 888002, ppid: 1, group: 888002, state: "S", uid: 501 }];
        liveArgv = new Map([[888002, ["node", path.join(copyPidRace, "run.mjs")]]]);
      }
    },
    onStagedToTrash(event) {
      stagedEvents.push(event);
      assert.equal(fs.existsSync(event.safeTarget), false, "source vanished atomically on rename");
      assert.equal(fs.existsSync(event.staged), true, "staged path exists inside .trash.noindex/<run-id>/");
      assert.ok(
        event.staged.startsWith(path.join(stateRoot, ".trash.noindex") + path.sep),
        `staged path must live under .trash.noindex: ${event.staged}`,
      );
    },
  });

  assert.equal(res.errors.length, 0);
  assert.equal(fs.existsSync(copyWorkersRace), true, "target that appeared in workers.json right before delete must stay");
  assert.equal(fs.existsSync(copyPidRace), true, "target that got a live PID right before delete must stay");
  assert.equal(fs.existsSync(copySafe), false, "still-retired clean target removed");
  assert.equal(stagedEvents.length, 1);
  assert.equal(stagedEvents[0].safeTarget, copySafe);
  assert.equal(fs.existsSync(path.join(stateRoot, ".trash.noindex")), false, "empty .trash.noindex cleaned up after run");
});

test("B4: verify-wt removes only >7d strict origin/main ancestors with clean --ignored (node_modules/build only) via git worktree remove and never prunes", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const repo = path.join(tmp, "repo");
  const wtRoot = path.join(stateRoot, "verify-wt");
  const nowMs = Date.now();
  const tenDaysAgo = nowMs - 10 * 24 * 3600 * 1000;
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(wtRoot, { recursive: true });

  gitRun(repo, ["init", "-b", "main"]);
  writeFile(path.join(repo, ".gitignore"), "node_modules/\n.next/\n.env\n");
  writeFile(path.join(repo, "a.txt"), "v1\n");
  gitRun(repo, ["add", "."]);
  gitRun(repo, ["commit", "-m", "initial"]);
  const baseSha = gitRun(repo, ["rev-parse", "HEAD"]);

  gitRun(repo, ["checkout", "-b", "feat-774"]);
  writeFile(path.join(repo, "f774.txt"), "feature\n");
  gitRun(repo, ["add", "f774.txt"]);
  gitRun(repo, ["commit", "-m", "feat 774"]);
  const pr774Sha = gitRun(repo, ["rev-parse", "HEAD"]);

  gitRun(repo, ["checkout", "main"]);
  writeFile(path.join(repo, "f774.txt"), "feature squashed\n");
  gitRun(repo, ["add", "f774.txt"]);
  gitRun(repo, ["commit", "-m", "Fix disk growth (#774)"]);
  gitRun(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

  const wtMergedWithBuild = path.join(wtRoot, "main758");
  const wtSquashNotAncestor = path.join(wtRoot, "pr774");
  const wtIgnoredEnv = path.join(wtRoot, "main-with-env");
  const wtDirty = path.join(wtRoot, "main-dirty");
  const wtLive = path.join(wtRoot, "main-live");
  gitRun(repo, ["worktree", "add", "--detach", wtMergedWithBuild, baseSha]);
  gitRun(repo, ["worktree", "add", "--detach", wtSquashNotAncestor, pr774Sha]);
  gitRun(repo, ["worktree", "add", "--detach", wtIgnoredEnv, baseSha]);
  gitRun(repo, ["worktree", "add", "--detach", wtDirty, baseSha]);
  gitRun(repo, ["worktree", "add", "--detach", wtLive, baseSha]);

  writeFile(path.join(wtMergedWithBuild, "node_modules", "pkg", "index.js"), "ok");
  writeFile(path.join(wtMergedWithBuild, ".next", "cache.bin"), "ok");
  writeFile(path.join(wtIgnoredEnv, ".env"), "LOCAL_VAR=1\n");
  writeFile(path.join(wtDirty, "scratch.txt"), "keep me\n");
  for (const wt of [wtMergedWithBuild, wtSquashNotAncestor, wtIgnoredEnv, wtDirty, wtLive]) {
    setMtimeRecursive(wt, tenDaysAgo);
  }

  const foreignWt = path.join(tmp, "foreign-wt");
  gitRun(repo, ["worktree", "add", "--detach", foreignWt, baseSha]);
  fs.rmSync(foreignWt, { recursive: true, force: true });
  const foreignAdmin = path.join(repo, ".git", "worktrees", "foreign-wt");
  assert.equal(fs.existsSync(foreignAdmin), true);

  const res = runLiveHousekeep({
    stateRoot,
    nowMs,
    readProcesses: () => [{ pid: 777777, ppid: 1, group: 777777, state: "S", uid: 501 }],
    readArgv: () => new Map([[777777, ["node", path.join(wtLive, "scripts/verify.mjs")]]]),
    readProcessCwds: () => [],
  });

  assert.equal(res.errors.length, 0);
  assert.equal(fs.existsSync(wtMergedWithBuild), false, "strict >7d origin/main ancestor with only ignored node_modules/.next removed");
  assert.equal(fs.existsSync(path.join(repo, ".git", "worktrees", "main758")), false, "git worktree remove cleaned its own admin dir");
  assert.equal(fs.existsSync(wtSquashNotAncestor), true, "non-ancestor pr774 kept even though (#774) appears in origin/main log");
  assert.equal(fs.existsSync(wtIgnoredEnv), true, "ancestor with ignored .env kept");
  assert.equal(fs.existsSync(wtDirty), true, "dirty worktree kept");
  assert.equal(fs.existsSync(wtLive), true, "live-PID worktree kept");
  assert.equal(fs.existsSync(foreignAdmin), true, "foreign worktree admin entry untouched (git worktree prune was never run)");
});

test("B5: qa-copies and qa-work obey universal 7-day rule, workers.json protection, and skip dirty git repos", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const monoRoot = path.join(stateRoot, "orchestrator", "mono-agent-workflow");
  const zeniRoot = path.join(stateRoot, "orchestrator", "zeni");
  const nowMs = Date.now();
  const twoHoursAgo = nowMs - 2 * 3600 * 1000;
  const tenDaysAgo = nowMs - 10 * 24 * 3600 * 1000;

  atomicJson(path.join(monoRoot, "workers.json"), {
    "MONO-999": { issue: "MONO-999", attempt: 1, stage: "mono-deliver", pid: 999991 },
  });
  atomicJson(path.join(monoRoot, "consumed", "MONO-302-a1", "retired.json"), { issue: "MONO-302", attempt: 1 });
  writeFile(
    path.join(monoRoot, "ledger.md"),
    '- 2026-12-23T01:00:00Z RETIRED {"issue":"MONO-301","attempt":1,"mode":"closeout"}\n',
  );

  const recentUnretired = path.join(stateRoot, "qa-copies", "MONO-300-a1-abc");
  makeCleanGitRepo(recentUnretired, twoHoursAgo);

  const retiredInLedgerOld = path.join(stateRoot, "qa-copies", "MONO-301-a1-def");
  makeCleanGitRepo(retiredInLedgerOld, tenDaysAgo);

  const retiredDirty = path.join(stateRoot, "qa-copies", "MONO-302-a1-ghi");
  makeCleanGitRepo(retiredDirty, tenDaysAgo);
  writeFile(path.join(retiredDirty, "README.md"), "edited locally\n", tenDaysAgo);

  const oldClean = path.join(zeniRoot, "qa-work", "scratch-old-clean");
  makeCleanGitRepo(oldClean, tenDaysAgo);

  const oldDirty = path.join(zeniRoot, "qa-work", "scratch-old-dirty");
  makeCleanGitRepo(oldDirty, tenDaysAgo);
  writeFile(path.join(oldDirty, "user-notes.txt"), "do not lose\n", tenDaysAgo);

  const oldActive = path.join(stateRoot, "qa-copies", "MONO-999-a1-old");
  makeCleanGitRepo(oldActive, tenDaysAgo);

  const res = runLiveHousekeep({ stateRoot, nowMs, readProcesses: () => [], readProcessCwds: () => [] });
  assert.equal(res.errors.length, 0);
  assert.equal(fs.existsSync(recentUnretired), true, "2h unretired copy kept");
  assert.equal(fs.existsSync(retiredInLedgerOld), false, "ledger-retired >7d clean copy removed");
  assert.equal(fs.existsSync(retiredDirty), true, "retired copy with uncommitted changes kept");
  assert.equal(fs.existsSync(oldClean), false, ">7d unreferenced clean copy removed");
  assert.equal(fs.existsSync(oldDirty), true, ">7d copy with untracked user file kept");
  assert.equal(fs.existsSync(oldActive), true, ">7d copy referenced in workers.json kept");
});

test("B6: parent swapped for a symlink between discovery and delete cannot escape ~/.mono-agent-workflow", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const outsideVictim = path.join(tmp, "outside-victim");
  const outsideCodex = path.join(tmp, "outside-codex");
  const nowMs = Date.now();
  const tenDaysAgo = nowMs - 10 * 24 * 3600 * 1000;

  writeFile(path.join(outsideVictim, "ZENI-500-aaa", "precious.txt"), "MUST SURVIVE");
  writeFile(path.join(outsideCodex, "auth.json"), "{\"token\":\"MUST-SURVIVE\"}");

  const qaCopies = path.join(stateRoot, "qa-copies");
  const targetCopy = path.join(qaCopies, "ZENI-500-aaa");
  makeCleanGitRepo(targetCopy, tenDaysAgo);

  const realCodexTarget = path.join(tmp, "real-codex-target.json");
  writeFile(realCodexTarget, "REAL");
  const monoCodexHome = path.join(stateRoot, "monotest", "codex-home");
  const monoAuthLink = path.join(monoCodexHome, "auth.json");
  fs.mkdirSync(monoCodexHome, { recursive: true });
  fs.symlinkSync(realCodexTarget, monoAuthLink);

  const res = runLiveHousekeep({
    stateRoot,
    nowMs,
    readProcesses: () => [],
    readProcessCwds: () => [],
    beforeDeleteTarget(item) {
      if (item.path === targetCopy) {
        fs.rmSync(qaCopies, { recursive: true, force: true });
        fs.symlinkSync(outsideVictim, qaCopies);
      }
      if (item.path === monoAuthLink) {
        fs.rmSync(monoCodexHome, { recursive: true, force: true });
        fs.symlinkSync(outsideCodex, monoCodexHome);
      }
    },
  });

  assert.equal(res.totals.entries, 0, "neither swapped target may be deleted");
  assert.equal(fs.existsSync(path.join(outsideVictim, "ZENI-500-aaa", "precious.txt")), true, "outside victim untouched");
  assert.equal(fs.existsSync(path.join(outsideCodex, "auth.json")), true, "outside codex auth.json untouched");
  assert.equal(fs.existsSync(realCodexTarget), true, "real target untouched");
});

test("B8b: retire.mjs triggers cheap attempt-only cleanup (exact issue+attempt, >7d, no full tree walk) and logs to housekeep.log", async t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const orchRoot = path.join(stateRoot, "orchestrator", "demo");
  const worktree = path.join(tmp, "wt");
  const nowMs = Date.now();
  const tenDaysAgo = nowMs - 10 * 24 * 3600 * 1000;

  fs.mkdirSync(path.join(orchRoot, "reports"), { recursive: true });
  fs.mkdirSync(path.join(orchRoot, "logs"), { recursive: true });
  fs.mkdirSync(path.join(worktree, ".orchestrator"), { recursive: true });

  const deadPid = 4999980;
  atomicJson(path.join(orchRoot, "workers.json"), {
    "MONO-777": {
      issue: "MONO-777",
      stage: "mono-deliver",
      attempt: 1,
      pid: deadPid,
      processGroup: deadPid,
      procStart: "Mon Jan  1 00:00:00 2024",
      worktree,
    },
    "MONO-888": {
      issue: "MONO-888",
      stage: "mono-deliver",
      attempt: 1,
      pid: deadPid + 1,
      processGroup: deadPid + 1,
      procStart: "Mon Jan  1 00:00:00 2024",
      worktree: path.join(tmp, "wt-888"),
    },
  });
  atomicJson(path.join(orchRoot, "attempts.json"), { "MONO-777": 1, "MONO-888": 1 });
  writeFile(path.join(orchRoot, "ledger.md"), "");

  // Target retired attempt >7d copy (should be cleaned by retire's cheap pass)
  const copy777a1Old = path.join(stateRoot, "qa-copies", "MONO-777-a1-deadbeef");
  makeCleanGitRepo(copy777a1Old, tenDaysAgo);
  // Target retired attempt fresh copy (<7d, must stay under universal 7-day rule!)
  const copy777a1Fresh = path.join(stateRoot, "qa-copies", "MONO-777-a1-fresh");
  makeCleanGitRepo(copy777a1Fresh);
  // Another attempt a2 (>7d, must stay because only a1 is retired!)
  const copy777a2Old = path.join(stateRoot, "qa-copies", "MONO-777-a2-deadbeef");
  makeCleanGitRepo(copy777a2Old, tenDaysAgo);
  // Active issue copy (must stay)
  const copy888 = path.join(stateRoot, "qa-copies", "MONO-888-a1-cafebabe");
  makeCleanGitRepo(copy888, tenDaysAgo);
  // Unrelated 10d-old copy and empty probe dir (must NOT be touched by retire's cheap pass!)
  const unrelatedOld = path.join(stateRoot, "qa-copies", "ZENI-100-a1-unrelated");
  makeCleanGitRepo(unrelatedOld, tenDaysAgo);
  const unrelatedProbe = path.join(stateRoot, "workbench-probes", "empty-probe-01");
  fs.mkdirSync(path.join(unrelatedProbe, "hooks"), { recursive: true });
  setMtimeRecursive(unrelatedProbe, tenDaysAgo);

  const res = spawnSync(
    process.execPath,
    [retireScript, "--root", orchRoot, "--issue", "MONO-777", "--attempt", "1", "--mode", "retry"],
    { cwd: tmp, encoding: "utf8", timeout: 30_000, env: { ...process.env, MONO_HOST: "cli", MONO_HOUSEKEEP_BACKGROUND: "1" } },
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /^retire: MONO-777 a1 retired \(retry\)/u);

  const logFile = path.join(stateRoot, "housekeep.log");
  const lockFile = path.join(stateRoot, "housekeep.lock");
  const bgStillRunning = () => {
    const ps = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
    if (ps.status !== 0) return false;
    return ps.stdout.split("\n").some(line => line.includes("housekeep.mjs") && line.includes(stateRoot));
  };
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
    if (/housekeep\(retire\).*\n/.test(logText) && !fs.existsSync(copy777a1Old) && !fs.existsSync(lockFile) && !bgStillRunning()) {
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(bgStillRunning(), false, "background housekeep process must exit before temp cleanup");
  assert.equal(fs.existsSync(copy777a1Old), false, "retired MONO-777 a1 >7d QA copy cleaned in background");
  assert.equal(fs.existsSync(copy777a1Fresh), true, "fresh <7d copy kept by universal 7-day rule");
  assert.equal(fs.existsSync(copy777a2Old), true, "a2 copy untouched when a1 is retired");
  assert.equal(fs.existsSync(copy888), true, "active MONO-888 QA copy untouched");
  assert.equal(fs.existsSync(unrelatedOld), true, "retire pass does not sweep unrelated issues");
  assert.equal(fs.existsSync(unrelatedProbe), true, "retire pass does not run full probe walk");
  assert.equal(fs.existsSync(path.join(stateRoot, NOINDEX_MARKER)), true);
  assert.match(fs.readFileSync(logFile, "utf8"), /housekeep\(retire\).*issue=MONO-777.*removed=1/);
});

test("dry-run measures regenerable totals and kept media separately without mutating disk; protected dirs and small evidence stay", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const monoRoot = path.join(stateRoot, "orchestrator", "mono-agent-workflow");
  const whisprRoot = path.join(stateRoot, "orchestrator", "whispr");
  const zeniRoot = path.join(stateRoot, "orchestrator", "zeni");
  const nowMs = Date.now();
  const tenDaysAgo = nowMs - 10 * 24 * 3600 * 1000;

  writeFile(path.join(stateRoot, "private", "owner.json"), "owner-data", tenDaysAgo);
  writeFile(path.join(stateRoot, "models", "model.bin"), "weights", tenDaysAgo);
  writeFile(path.join(stateRoot, "research", "report.md"), "# Report\n", tenDaysAgo);
  writeFile(path.join(stateRoot, "backups", "snap.json"), "{}", tenDaysAgo);
  writeFile(path.join(stateRoot, "archive", "old.md"), "archive", tenDaysAgo);
  writeFile(path.join(monoRoot, "ledger.md"), "- RETIRED\n", tenDaysAgo);

  atomicJson(path.join(whisprRoot, "workers.json"), {
    "W-267": { issue: "W-267", attempt: 1, stage: "mono-deliver", pid: 999993 },
  });
  atomicJson(path.join(monoRoot, "consumed", "MONO-50-a1", "retired.json"), { issue: "MONO-50", attempt: 1 });

  const qaHead = path.join(monoRoot, "qa", "MONO-50", "b".repeat(40));
  writeFile(path.join(qaHead, "task-report.json"), "{\"verdict\":\"passed\"}", tenDaysAgo);
  writeFile(path.join(qaHead, "report.md"), "# Passed\n", tenDaysAgo);
  writeFile(path.join(qaHead, "demo.mp4"), "V".repeat(5000), tenDaysAgo);
  writeFile(path.join(qaHead, "playwright-trace.zip"), "T".repeat(3000), tenDaysAgo);
  writeFile(path.join(qaHead, "frames", "screen.png"), "P".repeat(1500), tenDaysAgo);
  writeFile(path.join(qaHead, "node_modules", "dep", "index.js"), "N".repeat(2000), tenDaysAgo);
  const qcopy = path.join(monoRoot, "qa", "MONO-50", "qcopy-abc");
  makeCleanGitRepo(qcopy, tenDaysAgo);
  const staleCodex = path.join(qaHead, "scenarios", "run-1", "codex-home");
  writeFile(path.join(staleCodex, "models_cache.json"), "C".repeat(6000), tenDaysAgo);
  setMtimeRecursive(path.join(monoRoot, "qa", "MONO-50"), tenDaysAgo);

  const whHc = path.join(whisprRoot, "hostcheck");
  writeFile(path.join(whHc, "WINDOW-PROTOCOL.md"), "# Protocol", tenDaysAgo);
  writeFile(path.join(whHc, "archive-w265-run1", "result.json"), "{}", tenDaysAgo);
  const hctDir = path.join(whHc, "hct.5Sk0");
  writeFile(path.join(hctDir, "spm-cache", "pack.bin"), "H".repeat(3500), tenDaysAgo);
  setMtimeRecursive(hctDir, tenDaysAgo);
  const hcOldCopy = path.join(whHc, "hc-w258-966f8ba");
  makeCleanGitRepo(hcOldCopy, tenDaysAgo);
  const hcActive = path.join(whHc, "hc-w267-live");
  makeCleanGitRepo(hcActive, tenDaysAgo);

  const oldApp = path.join(zeniRoot, "builds", "Zeni-241-accept.app");
  writeFile(path.join(oldApp, "Contents", "bin"), "A".repeat(3000), tenDaysAgo);
  setMtimeRecursive(oldApp, tenDaysAgo);

  const emptyProbe = path.join(stateRoot, "workbench-probes", "deadbeef01");
  fs.mkdirSync(path.join(emptyProbe, "hooks", "sub1"), { recursive: true });
  setMtimeRecursive(emptyProbe, tenDaysAgo);
  const activeProbe = path.join(stateRoot, "workbench-probes", "active02");
  writeFile(path.join(activeProbe, "workbench", "manifest.json"), "{}", tenDaysAgo);

  fs.rmSync(path.join(stateRoot, NOINDEX_MARKER), { force: true });

  const dry = housekeep({ stateRoot, dryRun: true, nowMs, readProcesses: () => [], readProcessCwds: () => [] });
  assert.equal(dry.spotlightMarker.action, "would-create");
  assert.equal(fs.existsSync(path.join(stateRoot, NOINDEX_MARKER)), false);
  assert.equal(dry.media.files, 3);
  assert.equal(dry.media.bytes, 5000 + 3000 + 1500);
  assert.equal(dry.media.byKind.video.files, 1);
  assert.equal(dry.media.byKind.trace.files, 1);
  assert.equal(dry.media.byKind.screenshot.files, 1);
  assert.match(formatHousekeepReport(dry), /Kept media \(not deleted\): 3 files/);

  const live = runLiveHousekeep({ stateRoot, nowMs, readProcesses: () => [], readProcessCwds: () => [] });
  assert.equal(live.errors.length, 0);
  assert.equal(fs.existsSync(path.join(stateRoot, NOINDEX_MARKER)), true);
  assert.equal(fs.existsSync(path.join(qaHead, "node_modules")), false);
  assert.equal(fs.existsSync(qcopy), false);
  assert.equal(fs.existsSync(staleCodex), false);
  assert.equal(fs.existsSync(hctDir), false);
  assert.equal(fs.existsSync(hcOldCopy), false);
  assert.equal(fs.existsSync(oldApp), false);
  assert.equal(fs.existsSync(emptyProbe), false);

  for (const kept of [
    path.join(qaHead, "task-report.json"),
    path.join(qaHead, "report.md"),
    path.join(qaHead, "demo.mp4"),
    path.join(qaHead, "playwright-trace.zip"),
    path.join(qaHead, "frames", "screen.png"),
    path.join(whHc, "WINDOW-PROTOCOL.md"),
    path.join(whHc, "archive-w265-run1", "result.json"),
    hcActive,
    path.join(activeProbe, "workbench", "manifest.json"),
    path.join(stateRoot, "private", "owner.json"),
    path.join(stateRoot, "models", "model.bin"),
    path.join(stateRoot, "research", "report.md"),
    path.join(stateRoot, "backups", "snap.json"),
    path.join(stateRoot, "archive", "old.md"),
    path.join(monoRoot, "ledger.md"),
  ]) {
    assert.equal(fs.existsSync(kept), true, `must remain: ${kept}`);
  }
});

test("secrets hygiene: unlinks only monotest auth.json symlink (never target) and reports plain secret paths without values", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const realCodexDir = path.join(tmp, "real-codex");
  const realAuth = path.join(realCodexDir, "auth.json");
  writeFile(realAuth, JSON.stringify({ sentinel: "DO-NOT-DELETE-TARGET" }));

  const monoAuthLink = path.join(stateRoot, "monotest", "codex-home", "auth.json");
  fs.mkdirSync(path.dirname(monoAuthLink), { recursive: true });
  fs.symlinkSync(realAuth, monoAuthLink);

  const fakeGhToken = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const fakePem = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ") + "\nMIIFAKEBODY\n" + ["-----END", "RSA PRIVATE KEY-----"].join(" ");

  const confSecret = path.join(stateRoot, "orchestrator", "mono-agent-workflow", "confirmations", "MONO-1.json");
  const logSecret = path.join(stateRoot, "orchestrator", "callcatch", "logs", "CALL-7-mono-deliver-a1.jsonl");
  const evSecret = path.join(stateRoot, "evidence", "whatsapp-mcp", "receipt.json");
  const privateFile = path.join(stateRoot, "private", "do-not-scan.txt");

  writeFile(confSecret, JSON.stringify({ note: fakeGhToken }));
  writeFile(logSecret, `{"line":1}\n{"pem":${JSON.stringify(fakePem)}}\n`);
  writeFile(evSecret, fakePem);
  writeFile(privateFile, fakeGhToken);

  const dry = housekeep({ stateRoot, dryRun: true, readProcesses: () => [], readProcessCwds: () => [] });
  assert.equal(dry.byCategory["secret-symlink"]?.entries, 1);
  assert.deepEqual(dry.secretPlainFiles, [evSecret, logSecret, confSecret].sort());
  assert.ok(!formatHousekeepReport(dry).includes(fakeGhToken));
  assert.ok(!formatHousekeepReport(dry).includes("MIIFAKEBODY"));
  assert.ok(!JSON.stringify(dry).includes(fakeGhToken));

  const live = runLiveHousekeep({ stateRoot, readProcesses: () => [], readProcessCwds: () => [] });
  assert.equal(live.byCategory["secret-symlink"]?.entries, 1);
  assert.equal(fs.lstatSync(monoAuthLink, { throwIfNoEntry: false }), undefined, "symlink removed");
  assert.equal(fs.existsSync(realAuth), true, "symlink target untouched");
  assert.equal(JSON.parse(fs.readFileSync(realAuth, "utf8")).sentinel, "DO-NOT-DELETE-TARGET");

  writeFile(monoAuthLink, JSON.stringify({ regular: true }));
  const second = runLiveHousekeep({ stateRoot, readProcesses: () => [], readProcessCwds: () => [] });
  assert.equal(second.byCategory["secret-symlink"], undefined);
  assert.equal(fs.lstatSync(monoAuthLink).isFile(), true);
});

test("Spotlight *.noindex copy paths and .metadata_never_index marker", t => {
  const tmp = makeTempDir(t);
  const noindexDir = mkdtempNoIndex(tmp, "mono-qa-gpt-");
  assert.match(path.basename(noindexDir), /^mono-qa-gpt-.+\.noindex$/);

  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  durableDirectory(path.join(stateRoot, "orchestrator", "demo"));
  assert.equal(fs.existsSync(path.join(stateRoot, NOINDEX_MARKER)), true);

  const evRoot = path.join(stateRoot, "evidence", "demo");
  const store = reviewSessionStore(evRoot, { base: "a".repeat(40), contractDigest: "cd" });
  assert.match(path.basename(store.codexHome("code-review")), /^codex-home-code-review\.noindex$/);

  const home = path.join(tmp, "home");
  fs.mkdirSync(home, { recursive: true });
  const reviewTree = decisionScratch("mono-review-tree-", [], { home });
  assert.match(path.basename(reviewTree), /^mono-review-tree-.+\.noindex$/);
  assert.equal(fs.existsSync(path.join(home, ".mono-review-trees", NOINDEX_MARKER)), true);
  assert.equal(ensureNoIndexMarker(path.join(tmp, "missing")), false);
});

test("watcher daily housekeep counts awake time excluding Mac sleep, skips when housekeep.lock is held, and triggers nice-19 daily pass", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const orchRoot = path.join(stateRoot, "orchestrator", "demo");
  fs.mkdirSync(orchRoot, { recursive: true });
  assert.deepEqual(resolveStateRootFromOrchestrator(orchRoot), { stateRoot, product: "demo" });

  const t0 = Date.UTC(2026, 11, 20, 0, 0, 0);
  const hour = 3600 * 1000;
  const events = parsePmsetLog([
    "2026-12-20 04:00:00 +0000 Sleep               \tEntering Sleep state due to 'Clamshell Sleep':TCPKeepAlive=active",
    "2026-12-20 14:00:00 +0000 Wake                \tWake from Deep Idle [CDNVA] : due to UserActivity",
  ].join("\n"));

  const spawned = [];
  const fakeSpawn = opts => {
    spawned.push(opts);
    return { spawned: true, pid: 555001, logFile: path.join(stateRoot, "housekeep.log") };
  };

  maybeTriggerWatcherHousekeep({ root: orchRoot, nowMs: t0 + hour, startedAtMs: t0, getPower: () => events, spawnBg: fakeSpawn, readProcesses: () => [] });
  const r1 = maybeTriggerWatcherHousekeep({ root: orchRoot, nowMs: t0 + 24 * hour, startedAtMs: t0, getPower: () => events, spawnBg: fakeSpawn, readProcesses: () => [] });
  assert.equal(r1.triggered, false);
  assert.equal(r1.reason, "awake-window");

  const lockFile = path.join(stateRoot, "housekeep.lock");
  const lockStamp = t0 + 34 * hour - 5 * 60 * 1000;
  writeFile(lockFile, JSON.stringify({
    pid: 555999,
    procStart: "Mon Dec 21 09:55:00 2026",
    token: "t",
    startedAtMs: lockStamp,
  }));
  const rLocked = maybeTriggerWatcherHousekeep({
    root: orchRoot,
    nowMs: t0 + 34 * hour,
    startedAtMs: t0,
    getPower: () => events,
    spawnBg: fakeSpawn,
    readProcesses: () => [{ pid: 555999, ppid: 1, group: 555999, state: "S", uid: 501, procStart: "Mon Dec 21 09:55:00 2026" }],
  });
  assert.equal(rLocked.triggered, false);
  assert.equal(rLocked.reason, "locked");
  fs.unlinkSync(lockFile);

  const r2 = maybeTriggerWatcherHousekeep({ root: orchRoot, nowMs: t0 + 34 * hour, startedAtMs: t0, getPower: () => events, spawnBg: fakeSpawn, readProcesses: () => [] });
  assert.equal(r2.triggered, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].retireAttempt, false);
  assert.equal(spawned[0].reason, "watcher-daily");

  const r3 = maybeTriggerWatcherHousekeep({ root: orchRoot, nowMs: t0 + 35 * hour, startedAtMs: t0, getPower: () => events, spawnBg: fakeSpawn, readProcesses: () => [] });
  assert.equal(r3.triggered, false);
  assert.equal(spawned.length, 1);
});

test("CLI --dry-run --json exits 0 with structured totals and enforces 7-day threshold", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const tenDaysAgo = Date.now() - SEVEN_DAYS_MS - 3 * 24 * 3600 * 1000;
  const copyDir = path.join(stateRoot, "qa-copies", "MONO-12-a1-abc");
  makeCleanGitRepo(copyDir, tenDaysAgo);
  writeFile(path.join(copyDir, "node_modules", "a.js"), "hello", tenDaysAgo);
  setMtimeRecursive(copyDir, tenDaysAgo);

  const res = execFileSync(
    process.execPath,
    [housekeepScript, "--state-root", stateRoot, "--dry-run", "--json"],
    { encoding: "utf8", timeout: 30_000 },
  );
  const parsed = JSON.parse(res);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.totals.entries, 1);
  assert.ok(parsed.totals.bytes >= 5);
  assert.equal(fs.existsSync(copyDir), true);
});

test("hostcheck* variants (hostcheck-mini): cleans old subdirs and root .log/.sh/.txt files, keeps fresh, cwd-active, dirty, and non-matching files", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const whisprRoot = path.join(stateRoot, "orchestrator", "whispr");
  const hcMini = path.join(whisprRoot, "hostcheck-mini");
  const hcFoo = path.join(whisprRoot, "hostcheck-foo");
  const nowMs = Date.UTC(2026, 11, 23, 12, 0, 0);
  const tenDaysAgo = nowMs - 10 * 24 * 3600 * 1000;
  const twoDaysAgo = nowMs - 2 * 24 * 3600 * 1000;

  // Old subdirectories in hostcheck-mini -> must be removed.
  const oldHct = path.join(hcMini, "hct.9XyZ");
  writeFile(path.join(oldHct, "spm-cache", "pack.bin"), "H".repeat(2000), tenDaysAgo);
  setMtimeRecursive(oldHct, tenDaysAgo);

  const oldHcCopy = path.join(hcMini, "hc-w258-966f8ba");
  makeCleanGitRepo(oldHcCopy, tenDaysAgo);
  const oldW278 = path.join(hcMini, "w278-run1");
  makeCleanGitRepo(oldW278, tenDaysAgo);
  const oldSaved = path.join(hcMini, "saved-baseline");
  makeCleanGitRepo(oldSaved, tenDaysAgo);
  const oldTestMain = path.join(hcMini, "test-main-01");
  makeCleanGitRepo(oldTestMain, tenDaysAgo);

  // Old root *.log, *.sh, *.txt files in hostcheck-mini and hostcheck-foo -> must be removed.
  const oldLog = path.join(hcMini, "run.log");
  const oldSh = path.join(hcMini, "probe.sh");
  const oldTxt = path.join(hcMini, "notes.txt");
  const oldFooLog = path.join(hcFoo, "check.log");
  writeFile(oldLog, "old log output\n", tenDaysAgo);
  writeFile(oldSh, "#!/bin/sh\necho hi\n", tenDaysAgo);
  writeFile(oldTxt, "old notes\n", tenDaysAgo);
  writeFile(oldFooLog, "old foo log\n", tenDaysAgo);

  // Non-matching root file (>7d) -> must remain untouched.
  const keepMd = path.join(hcMini, "WINDOW-PROTOCOL.md");
  writeFile(keepMd, "# Keep\n", tenDaysAgo);

  // Fresh (<7d) subdirectories and root files -> must remain untouched.
  const freshHct = path.join(hcMini, "hct.fresh");
  writeFile(path.join(freshHct, "spm-cache", "pack.bin"), "F".repeat(500), twoDaysAgo);
  setMtimeRecursive(freshHct, twoDaysAgo);

  const freshCopy = path.join(hcMini, "hc-fresh-copy");
  makeCleanGitRepo(freshCopy, twoDaysAgo);

  const freshLog = path.join(hcMini, "recent.log");
  const freshSh = path.join(hcMini, "recent.sh");
  const freshTxt = path.join(hcMini, "recent.txt");
  writeFile(freshLog, "fresh log\n", twoDaysAgo);
  writeFile(freshSh, "#!/bin/sh\n", twoDaysAgo);
  writeFile(freshTxt, "fresh txt\n", twoDaysAgo);

  // Old (>7d) subdir with cwd of a live process -> must remain untouched.
  const liveCwdDir = path.join(hcMini, "hc-live-cwd");
  makeCleanGitRepo(liveCwdDir, tenDaysAgo);

  // Old (>7d) subdir with uncommitted git changes -> must remain untouched.
  const dirtyDir = path.join(hcMini, "hc-dirty-copy");
  makeCleanGitRepo(dirtyDir, tenDaysAgo);
  writeFile(path.join(dirtyDir, "uncommitted.txt"), "dirty\n", tenDaysAgo);
  setMtimeRecursive(dirtyDir, tenDaysAgo);

  // Secret scan skips hostcheck* subdirs by prefix inside logs/.
  const fakeGhToken = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const skippedSecret = path.join(whisprRoot, "logs", "hostcheck-mini", "ignored.log");
  writeFile(skippedSecret, fakeGhToken, tenDaysAgo);

  const live = runLiveHousekeep({
    stateRoot,
    nowMs,
    readProcesses: () => [],
    readProcessCwds: () => [liveCwdDir],
  });
  assert.equal(live.errors.length, 0);
  assert.deepEqual(live.secretPlainFiles, []);

  for (const gone of [oldHct, oldHcCopy, oldW278, oldSaved, oldTestMain, oldLog, oldSh, oldTxt, oldFooLog]) {
    assert.equal(fs.existsSync(gone), false, `must be removed: ${gone}`);
  }
  for (const kept of [keepMd, freshHct, freshCopy, freshLog, freshSh, freshTxt, liveCwdDir, dirtyDir]) {
    assert.equal(fs.existsSync(kept), true, `must remain: ${kept}`);
  }
});

test("MONO-1136: git helpers and disableGitAutoMaintenance suppress detached git maintenance run and preserve external GIT_CONFIG_*", t => {
  const dir = makeTempDir(t, "mono-1136-maint-");
  const repoA = path.join(dir, "repo-a"), traceA = path.join(dir, "trace-a.log");
  fs.mkdirSync(repoA, { recursive: true });
  gitRun(repoA, ["init", "-b", "main"], { GIT_TRACE: traceA });
  writeFile(path.join(repoA, "README.md"), "repo\n");
  gitRun(repoA, ["add", "."], { GIT_TRACE: traceA });
  gitRun(repoA, ["commit", "-m", "init"], { GIT_TRACE: traceA });
  const logA = fs.readFileSync(traceA, "utf8");
  assert.match(logA, /git commit/, "GIT_TRACE must record git commit");
  assert.doesNotMatch(logA, /maintenance run/, "gitRun commit must not spawn git maintenance run");

  const extended = disableGitAutoMaintenance({
    PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "External",
  });
  assert.equal(extended.GIT_CONFIG_COUNT, "3");
  assert.equal(extended.GIT_CONFIG_KEY_0, "user.name");
  assert.equal(extended.GIT_CONFIG_VALUE_0, "External");
  assert.equal(extended.GIT_CONFIG_KEY_1, "maintenance.auto");
  assert.equal(extended.GIT_CONFIG_VALUE_1, "false");
  assert.equal(extended.GIT_CONFIG_KEY_2, "gc.auto");
  assert.equal(extended.GIT_CONFIG_VALUE_2, "0");
  assert.equal(disableGitAutoMaintenance(extended).GIT_CONFIG_COUNT, "3");

  const repoB = path.join(dir, "repo-b"), traceB = path.join(dir, "trace-b.log");
  fs.mkdirSync(repoB, { recursive: true });
  const envB = { ...extended, GIT_TRACE: traceB };
  for (const args of [["init", "-b", "main"], ["add", "."], ["-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "env-check"]]) {
    if (args[0] === "add") writeFile(path.join(repoB, "a.txt"), "x\n");
    const r = spawnSync("git", args, { cwd: repoB, encoding: "utf8", env: envB });
    assert.equal(r.status, 0, r.stderr);
  }
  const logB = fs.readFileSync(traceB, "utf8");
  assert.match(logB, /git commit/);
  assert.doesNotMatch(logB, /maintenance run/);
});

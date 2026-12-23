import "./test-fixtures/orphan-guard.mjs";
import "./test-fixtures/decision-home.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  SEVEN_DAYS_MS,
  housekeep,
  formatHousekeepReport,
  maybeTriggerWatcherHousekeep,
  resolveStateRootFromOrchestrator,
} from "./housekeep.mjs";
import {
  NOINDEX_MARKER,
  atomicJson,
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

function gitRun(cwd, args) {
  const res = spawnSync("git", [
    "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null",
    "-c", "commit.gpgsign=false",
    "-c", "user.name=Test",
    "-c", "user.email=test@example.invalid",
    ...args,
  ], {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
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

test("B1 & B7: releases/ and control.json.pre-update-* are never deleted", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const monoRoot = path.join(stateRoot, "orchestrator", "mono-agent-workflow");
  const nowMs = Date.now();
  const veryOldMs = nowMs - 30 * 24 * 3600 * 1000;

  // 5 old release commits (unpinned, >30 days old)
  const shas = ["1", "2", "3", "4", "5"].map(ch => ch.repeat(40));
  for (const sha of shas) {
    const dir = path.join(stateRoot, "releases", sha);
    writeFile(path.join(dir, "VERSION"), "0.70.0\n", veryOldMs);
    writeFile(path.join(dir, "release-manifest.json"), JSON.stringify({ commit: sha, publishedAt: new Date(veryOldMs).toISOString() }), veryOldMs);
    setMtimeRecursive(dir, veryOldMs);
  }
  atomicJson(path.join(stateRoot, "releases", "current.json"), { commit: shas[4] });

  // 8 old control.json.pre-update-* backups
  const versions = ["0.72.0", "0.73.0", "0.74.0", "0.75.0", "0.76.0", "0.77.0", "0.78.0", "0.79.0"];
  for (const ver of versions) {
    writeFile(path.join(monoRoot, `control.json.pre-update-${ver}`), `{"v":"${ver}"}\n`, veryOldMs);
  }

  const res = runLiveHousekeep({ stateRoot, nowMs, readProcesses: () => [] });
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

  // 1. Live review >1h without sessions.json (2h old) -> MUST STAY!
  const noSessionsReview = path.join(stateRoot, "evidence", "mono-agent-workflow", "review-sessions", "in-flight-no-json", "codex-home-code-review.noindex");
  writeFile(path.join(noSessionsReview, "sessions", "rollout.jsonl"), "live", twoHoursAgo);
  setMtimeRecursive(noSessionsReview, twoHoursAgo);

  // 2. Review codex-home whose dir is 10d old, but a nested file was modified 1 day ago -> MUST STAY!
  const nestedFreshReview = path.join(stateRoot, "evidence", "mono-agent-workflow", "review-sessions", "nested-fresh", "codex-home-code-review.noindex");
  writeFile(path.join(nestedFreshReview, "config.toml"), "[mcp]\n", tenDaysAgo);
  writeFile(path.join(nestedFreshReview, "sessions", "active-rollout.jsonl"), "recent", oneDayAgo);
  fs.utimesSync(nestedFreshReview, new Date(tenDaysAgo), new Date(tenDaysAgo));

  // 3. QA codex-home whose dir is 10d old, but nested file is 1 day old -> MUST STAY!
  const qaNestedFresh = path.join(monoRoot, "qa", "MONO-50", "a".repeat(40), "run-fresh", "codex-home");
  writeFile(path.join(qaNestedFresh, "models_cache.json"), "old", tenDaysAgo);
  writeFile(path.join(qaNestedFresh, "sessions", "recent.jsonl"), "recent", oneDayAgo);
  fs.utimesSync(qaNestedFresh, new Date(tenDaysAgo), new Date(tenDaysAgo));

  // 4. Truly stale (>7d dir AND all files) review codex-home and QA codex-home (including structural "home") -> REMOVED!
  const staleReview = path.join(stateRoot, "evidence", "mono-agent-workflow", "review-sessions", "old-scope", "codex-home-code-review.noindex");
  atomicJson(path.join(path.dirname(staleReview), "sessions.json"), { pinsFile: path.join(monoRoot, "dispatch", "MONO-50-a1", "pins.json"), roles: {} });
  writeFile(path.join(staleReview, "cache.bin"), "stale-review", tenDaysAgo);
  setMtimeRecursive(staleReview, tenDaysAgo);

  const staleQaHome = path.join(monoRoot, "qa", "MONO-50", "a".repeat(40), "run-old", "codex-home");
  writeFile(path.join(staleQaHome, "models_cache.json"), "stale-qa", tenDaysAgo);
  setMtimeRecursive(staleQaHome, tenDaysAgo);

  const staleEvStructural = path.join(stateRoot, "evidence", "mono-agent-workflow", "qa", "MONO-50", "deadbeef", "live", "codex", "home");
  writeFile(path.join(staleEvStructural, "config.toml"), "[mcp]\n", tenDaysAgo);
  writeFile(path.join(staleEvStructural, "plugins", "pack.bin"), "stale-ev", tenDaysAgo);
  writeFile(path.join(path.dirname(staleEvStructural), "report.md"), "keep report\n", tenDaysAgo);
  setMtimeRecursive(staleEvStructural, tenDaysAgo);

  const res = runLiveHousekeep({ stateRoot, nowMs, readProcesses: () => [] });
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

  const copyWorkersRace = path.join(stateRoot, "qa-copies", "MONO-201-aaaa");
  const copyPidRace = path.join(stateRoot, "qa-copies", "MONO-202-bbbb");
  const copySafe = path.join(stateRoot, "qa-copies", "MONO-203-cccc");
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
    beforeDeleteTarget(item) {
      if (item.path === copyWorkersRace) {
        // Worker starts for MONO-201 right between discovery and deletion!
        atomicJson(path.join(monoRoot, "workers.json"), {
          "MONO-201": { issue: "MONO-201", attempt: 2, stage: "mono-deliver", pid: 888001 },
        });
      }
      if (item.path === copyPidRace) {
        // Live process starts touching MONO-202 right between discovery and deletion!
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

test("B4: verify-wt removes only strict origin/main ancestors with clean --ignored (node_modules/build only) via git worktree remove and never prunes", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const repo = path.join(tmp, "repo");
  const wtRoot = path.join(stateRoot, "verify-wt");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(wtRoot, { recursive: true });

  gitRun(repo, ["init", "-b", "main"]);
  writeFile(path.join(repo, ".gitignore"), "node_modules/\n.next/\n.env\n");
  writeFile(path.join(repo, "a.txt"), "v1\n");
  gitRun(repo, ["add", "."]);
  gitRun(repo, ["commit", "-m", "initial"]);
  const baseSha = gitRun(repo, ["rev-parse", "HEAD"]);

  // Unmerged commit representing PR #774 pre-squash
  gitRun(repo, ["checkout", "-b", "feat-774"]);
  writeFile(path.join(repo, "f774.txt"), "feature\n");
  gitRun(repo, ["add", "f774.txt"]);
  gitRun(repo, ["commit", "-m", "feat 774"]);
  const pr774Sha = gitRun(repo, ["rev-parse", "HEAD"]);

  // Squash-merge (#774) onto main and update origin/main
  gitRun(repo, ["checkout", "main"]);
  writeFile(path.join(repo, "f774.txt"), "feature squashed\n");
  gitRun(repo, ["add", "f774.txt"]);
  gitRun(repo, ["commit", "-m", "Fix disk growth (#774)"]);
  gitRun(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

  // Worktrees:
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

  // Ignored node_modules + .next are allowed in wtMergedWithBuild
  writeFile(path.join(wtMergedWithBuild, "node_modules", "pkg", "index.js"), "ok");
  writeFile(path.join(wtMergedWithBuild, ".next", "cache.bin"), "ok");
  // Ignored .env must NOT be deleted!
  writeFile(path.join(wtIgnoredEnv, ".env"), "LOCAL_VAR=1\n");
  // Untracked file must NOT be deleted!
  writeFile(path.join(wtDirty, "scratch.txt"), "keep me\n");

  // Plant a foreign missing worktree admin dir in shared repo to prove `git worktree prune` is NEVER called!
  const foreignWt = path.join(tmp, "foreign-wt");
  gitRun(repo, ["worktree", "add", "--detach", foreignWt, baseSha]);
  fs.rmSync(foreignWt, { recursive: true, force: true });
  const foreignAdmin = path.join(repo, ".git", "worktrees", "foreign-wt");
  assert.equal(fs.existsSync(foreignAdmin), true);

  const res = runLiveHousekeep({
    stateRoot,
    readProcesses: () => [{ pid: 777777, ppid: 1, group: 777777, state: "S", uid: 501 }],
    readArgv: () => new Map([[777777, ["node", path.join(wtLive, "scripts/verify.mjs")]]]),
  });

  assert.equal(res.errors.length, 0);
  assert.equal(fs.existsSync(wtMergedWithBuild), false, "strict origin/main ancestor with only ignored node_modules/.next removed");
  assert.equal(fs.existsSync(path.join(repo, ".git", "worktrees", "main758")), false, "git worktree remove cleaned its own admin dir");
  assert.equal(fs.existsSync(wtSquashNotAncestor), true, "non-ancestor pr774 kept even though (#774) appears in origin/main log");
  assert.equal(fs.existsSync(wtIgnoredEnv), true, "ancestor with ignored .env kept");
  assert.equal(fs.existsSync(wtDirty), true, "dirty worktree kept");
  assert.equal(fs.existsSync(wtLive), true, "live-PID worktree kept");
  assert.equal(fs.existsSync(foreignAdmin), true, "foreign worktree admin entry untouched (git worktree prune was never run)");
});

test("B5: qa-copies and qa-work require retired/closed in registry/ledger OR >7d unreferenced, and skip dirty git repos", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const monoRoot = path.join(stateRoot, "orchestrator", "mono-agent-workflow");
  const zeniRoot = path.join(stateRoot, "orchestrator", "zeni");
  const nowMs = Date.now();
  const tenMinAgo = nowMs - 10 * 60 * 1000;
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

  // 1. 2h old, NOT retired -> MUST STAY (never removed by a 1h rule!)
  const recentUnretired = path.join(stateRoot, "qa-copies", "MONO-300-abc");
  makeCleanGitRepo(recentUnretired, twoHoursAgo);

  // 2. 10m old, explicitly RETIRED in ledger.md, clean git repo -> REMOVED!
  const retiredInLedger = path.join(stateRoot, "qa-copies", "MONO-301-def");
  makeCleanGitRepo(retiredInLedger, tenMinAgo);

  // 3. Retired in consumed/, but has uncommitted tracked modification -> MUST STAY!
  const retiredDirty = path.join(stateRoot, "qa-copies", "MONO-302-ghi");
  makeCleanGitRepo(retiredDirty, tenDaysAgo);
  writeFile(path.join(retiredDirty, "README.md"), "edited locally\n", tenDaysAgo);

  // 4. 10 days old (>7d), unreferenced in workers.json, clean git repo -> REMOVED!
  const oldClean = path.join(zeniRoot, "qa-work", "scratch-old-clean");
  makeCleanGitRepo(oldClean, tenDaysAgo);

  // 5. 10 days old (>7d), unreferenced in workers.json, git repo with untracked user file -> MUST STAY!
  const oldDirty = path.join(zeniRoot, "qa-work", "scratch-old-dirty");
  makeCleanGitRepo(oldDirty, tenDaysAgo);
  writeFile(path.join(oldDirty, "user-notes.txt"), "do not lose\n", tenDaysAgo);

  // 6. 10 days old, but issue MONO-999 is still in workers.json -> MUST STAY!
  const oldActive = path.join(stateRoot, "qa-copies", "MONO-999-old");
  makeCleanGitRepo(oldActive, tenDaysAgo);

  // 7. 10-day-old non-git qa-work dir whose nested file was edited 2h ago -> MUST STAY!
  const oldDirRecentFile = path.join(zeniRoot, "qa-work", "scratch-fresh-child");
  writeFile(path.join(oldDirRecentFile, "notes.txt"), "edited today\n", twoHoursAgo);
  fs.utimesSync(oldDirRecentFile, new Date(tenDaysAgo), new Date(tenDaysAgo));

  // 8. 10-day-old wrapper dir containing a nested dirty git repo at depth 2 -> MUST STAY!
  const nestedDirtyParent = path.join(zeniRoot, "qa-work", "nested-wrapper");
  const nestedDirtyRepo = path.join(nestedDirtyParent, "sub", "app");
  makeCleanGitRepo(nestedDirtyRepo, tenDaysAgo);
  writeFile(path.join(nestedDirtyRepo, "README.md"), "dirty nested\n", tenDaysAgo);
  setMtimeRecursive(nestedDirtyParent, tenDaysAgo);

  const res = runLiveHousekeep({ stateRoot, nowMs, readProcesses: () => [] });
  assert.equal(res.errors.length, 0);
  assert.equal(fs.existsSync(recentUnretired), true, "2h unretired copy kept");
  assert.equal(fs.existsSync(retiredInLedger), false, "ledger-retired clean copy removed");
  assert.equal(fs.existsSync(retiredDirty), true, "retired copy with uncommitted changes kept");
  assert.equal(fs.existsSync(oldClean), false, ">7d unreferenced clean copy removed");
  assert.equal(fs.existsSync(oldDirty), true, ">7d copy with untracked user file kept");
  assert.equal(fs.existsSync(oldActive), true, ">7d copy referenced in workers.json kept");
  assert.equal(fs.existsSync(oldDirRecentFile), true, "dir with recently edited child file kept");
  assert.equal(fs.existsSync(nestedDirtyParent), true, "wrapper dir containing nested dirty git repo kept");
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

  // Also test monotest/codex-home parent swap right before unlinking auth.json symlink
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
    beforeDeleteTarget(item) {
      if (item.path === targetCopy) {
        // Swap parent qa-copies/ for a symlink pointing outside stateRoot!
        fs.rmSync(qaCopies, { recursive: true, force: true });
        fs.symlinkSync(outsideVictim, qaCopies);
      }
      if (item.path === monoAuthLink) {
        // Swap parent monotest/codex-home/ for a symlink pointing to outsideCodex!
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

test("B8a: single-run non-blocking housekeep.lock exits immediately when held by live PID and reclaims stale dead-PID lock", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const nowMs = Date.now();
  const tenDaysAgo = nowMs - 10 * 24 * 3600 * 1000;

  const staleCopy = path.join(stateRoot, "qa-copies", "ZENI-700-old");
  makeCleanGitRepo(staleCopy, tenDaysAgo);

  // 1. Live holder -> exit immediately, remove NOTHING
  const lockFile = path.join(stateRoot, "housekeep.lock");
  writeFile(lockFile, JSON.stringify({ pid: 999111, token: "other", startedAt: new Date(nowMs).toISOString() }));
  const blocked = runLiveHousekeep({
    stateRoot,
    nowMs,
    readProcesses: () => [{ pid: 999111, ppid: 1, group: 999111, state: "S", uid: 501 }],
  });
  assert.equal(blocked.skippedLocked, true);
  assert.equal(blocked.lockHolderPid, 999111);
  assert.equal(fs.existsSync(staleCopy), true, "locked run must not delete anything");
  assert.equal(fs.existsSync(lockFile), true, "live holder lock untouched");

  // 2. Dead holder -> stale lock reclaimed and run succeeds
  const unblocked = runLiveHousekeep({
    stateRoot,
    nowMs,
    readProcesses: () => [],
  });
  assert.equal(unblocked.skippedLocked, false);
  assert.equal(fs.existsSync(staleCopy), false, "stale lock reclaimed and target cleaned");
  assert.equal(fs.existsSync(lockFile), false, "lock released after completion");
});

test("B8b: retire.mjs triggers cheap attempt-only cleanup (no full tree walk) and logs to housekeep.log", async t => {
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

  // Target attempt copy (should be cleaned by retire's cheap pass)
  const copy777 = path.join(stateRoot, "qa-copies", "MONO-777-deadbeef");
  makeCleanGitRepo(copy777);
  // Active issue copy (must stay)
  const copy888 = path.join(stateRoot, "qa-copies", "MONO-888-cafebabe");
  makeCleanGitRepo(copy888);
  // Unrelated 10d-old copy and empty probe dir (must NOT be touched by retire's cheap attempt-only pass!)
  const unrelatedOld = path.join(stateRoot, "qa-copies", "ZENI-100-unrelated");
  makeCleanGitRepo(unrelatedOld, tenDaysAgo);
  const unrelatedProbe = path.join(stateRoot, "workbench-probes", "empty-probe-01");
  fs.mkdirSync(path.join(unrelatedProbe, "hooks"), { recursive: true });
  setMtimeRecursive(unrelatedProbe, tenDaysAgo);

  const res = spawnSync(
    process.execPath,
    [retireScript, "--root", orchRoot, "--issue", "MONO-777", "--attempt", "1", "--mode", "retry"],
    { cwd: tmp, encoding: "utf8", timeout: 30_000, env: { ...process.env, MONO_HOST: "cli" } },
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /^retire: MONO-777 a1 retired \(retry\)/u);

  const logFile = path.join(stateRoot, "housekeep.log");
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(logFile) && fs.readFileSync(logFile, "utf8").includes("housekeep(retire)") && !fs.existsSync(copy777)) {
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(fs.existsSync(copy777), false, "retired MONO-777 QA copy cleaned in background");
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

  // Protected dirs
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

  // QA dir with small evidence, kept media, node_modules, clean qcopy, and stale codex-home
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
  setMtimeRecursive(staleCodex, tenDaysAgo);
  setMtimeRecursive(path.join(monoRoot, "qa", "MONO-50"), tenDaysAgo);

  // whispr/hostcheck duplicates (>7d) vs active W-267 and archive logs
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

  // zeni/builds .app (>7d)
  const oldApp = path.join(zeniRoot, "builds", "Zeni-241-accept.app");
  writeFile(path.join(oldApp, "Contents", "bin"), "A".repeat(3000), tenDaysAgo);
  setMtimeRecursive(oldApp, tenDaysAgo);

  // empty probe dir vs active probe
  const emptyProbe = path.join(stateRoot, "workbench-probes", "deadbeef01");
  fs.mkdirSync(path.join(emptyProbe, "hooks", "sub1"), { recursive: true });
  setMtimeRecursive(emptyProbe, tenDaysAgo);
  const activeProbe = path.join(stateRoot, "workbench-probes", "active02");
  writeFile(path.join(activeProbe, "workbench", "manifest.json"), "{}", tenDaysAgo);

  fs.rmSync(path.join(stateRoot, NOINDEX_MARKER), { force: true });

  const dry = housekeep({ stateRoot, dryRun: true, nowMs, readProcesses: () => [] });
  assert.equal(dry.spotlightMarker.action, "would-create");
  assert.equal(fs.existsSync(path.join(stateRoot, NOINDEX_MARKER)), false);
  assert.equal(dry.media.files, 3);
  assert.equal(dry.media.bytes, 5000 + 3000 + 1500);
  assert.equal(dry.media.byKind.video.files, 1);
  assert.equal(dry.media.byKind.trace.files, 1);
  assert.equal(dry.media.byKind.screenshot.files, 1);
  assert.match(formatHousekeepReport(dry), /Kept media \(not deleted\): 3 files/);

  const live = runLiveHousekeep({ stateRoot, nowMs, readProcesses: () => [] });
  assert.equal(live.errors.length, 0);
  assert.equal(fs.existsSync(path.join(stateRoot, NOINDEX_MARKER)), true);
  assert.equal(fs.existsSync(path.join(qaHead, "node_modules")), false);
  assert.equal(fs.existsSync(qcopy), false);
  assert.equal(fs.existsSync(staleCodex), false);
  assert.equal(fs.existsSync(hctDir), false);
  assert.equal(fs.existsSync(hcOldCopy), false);
  assert.equal(fs.existsSync(oldApp), false);
  assert.equal(fs.existsSync(emptyProbe), false);

  // Kept evidence, media, active items, protected dirs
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

  const dry = housekeep({ stateRoot, dryRun: true, readProcesses: () => [] });
  assert.equal(dry.byCategory["secret-symlink"]?.entries, 1);
  assert.deepEqual(dry.secretPlainFiles, [evSecret, logSecret, confSecret].sort());
  assert.ok(!formatHousekeepReport(dry).includes(fakeGhToken));
  assert.ok(!formatHousekeepReport(dry).includes("MIIFAKEBODY"));
  assert.ok(!JSON.stringify(dry).includes(fakeGhToken));

  const live = runLiveHousekeep({ stateRoot, readProcesses: () => [] });
  assert.equal(live.byCategory["secret-symlink"]?.entries, 1);
  assert.equal(fs.lstatSync(monoAuthLink, { throwIfNoEntry: false }), undefined, "symlink removed");
  assert.equal(fs.existsSync(realAuth), true, "symlink target untouched");
  assert.equal(JSON.parse(fs.readFileSync(realAuth, "utf8")).sentinel, "DO-NOT-DELETE-TARGET");

  // Regular file auth.json is never deleted.
  writeFile(monoAuthLink, JSON.stringify({ regular: true }));
  const second = runLiveHousekeep({ stateRoot, readProcesses: () => [] });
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

  // Seed anchor; 14h awake at 24h wall -> does NOT trigger
  maybeTriggerWatcherHousekeep({ root: orchRoot, nowMs: t0 + hour, startedAtMs: t0, getPower: () => events, spawnBg: fakeSpawn, readProcesses: () => [] });
  const r1 = maybeTriggerWatcherHousekeep({ root: orchRoot, nowMs: t0 + 24 * hour, startedAtMs: t0, getPower: () => events, spawnBg: fakeSpawn, readProcesses: () => [] });
  assert.equal(r1.triggered, false);
  assert.equal(r1.reason, "awake-window");

  // Lock held at 34h wall (24h awake) -> skips
  const lockFile = path.join(stateRoot, "housekeep.lock");
  writeFile(lockFile, JSON.stringify({ pid: 555999, token: "t" }));
  const rLocked = maybeTriggerWatcherHousekeep({
    root: orchRoot,
    nowMs: t0 + 34 * hour,
    startedAtMs: t0,
    getPower: () => events,
    spawnBg: fakeSpawn,
    readProcesses: () => [{ pid: 555999, ppid: 1, group: 555999, state: "S", uid: 501 }],
  });
  assert.equal(rLocked.triggered, false);
  assert.equal(rLocked.reason, "locked");
  fs.unlinkSync(lockFile);

  // Unlocked at 34h wall (24h awake) -> triggers full daily pass once
  const r2 = maybeTriggerWatcherHousekeep({ root: orchRoot, nowMs: t0 + 34 * hour, startedAtMs: t0, getPower: () => events, spawnBg: fakeSpawn, readProcesses: () => [] });
  assert.equal(r2.triggered, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].retireAttempt, false);
  assert.equal(spawned[0].reason, "watcher-daily");

  // 1h later -> does NOT re-trigger
  const r3 = maybeTriggerWatcherHousekeep({ root: orchRoot, nowMs: t0 + 35 * hour, startedAtMs: t0, getPower: () => events, spawnBg: fakeSpawn, readProcesses: () => [] });
  assert.equal(r3.triggered, false);
  assert.equal(spawned.length, 1);
});

test("CLI --dry-run --json exits 0 with structured totals and enforces 7-day threshold", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const tenDaysAgo = Date.now() - SEVEN_DAYS_MS - 3 * 24 * 3600 * 1000;
  const copyDir = path.join(stateRoot, "qa-copies", "MONO-12-abc");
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

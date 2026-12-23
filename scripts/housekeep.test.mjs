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

function writeFile(filePath, content = "x", mtimeMs = null) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  if (mtimeMs !== null) {
    const d = new Date(mtimeMs);
    fs.utimesSync(filePath, d, d);
  }
}

function setMtime(target, mtimeMs) {
  const d = new Date(mtimeMs);
  fs.utimesSync(target, d, d);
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

test("MONO-1117: dry-run reports regenerable totals and kept media separately without mutating disk; live run cleans only regenerable targets", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  fs.mkdirSync(stateRoot, { recursive: true });
  const nowMs = Date.now();
  const oldMs = nowMs - 48 * 3600 * 1000;

  // Protected top-level directories
  writeFile(path.join(stateRoot, "private", "owner-catalog.json"), "owner-secret-data", oldMs);
  writeFile(path.join(stateRoot, "models", "gigaam.bin"), "model-bytes", oldMs);
  writeFile(path.join(stateRoot, "research", "storage-audit.md"), "# Audit\n", oldMs);
  writeFile(path.join(stateRoot, "backups", "snap.json"), "{}", oldMs);
  writeFile(path.join(stateRoot, "archive", "old.md"), "archive", oldMs);

  // Orchestrator products: mono, zeni, whispr
  const monoRoot = path.join(stateRoot, "orchestrator", "mono-agent-workflow");
  const zeniRoot = path.join(stateRoot, "orchestrator", "zeni");
  const whisprRoot = path.join(stateRoot, "orchestrator", "whispr");

  const oldestReleaseSha = "1".repeat(40);
  atomicJson(path.join(monoRoot, "workers.json"), {
    "MONO-ACTIVE": { issue: "MONO-ACTIVE", attempt: 1, stage: "mono-deliver", pid: 999991 },
  });
  atomicJson(path.join(zeniRoot, "workers.json"), {
    "ZENI-ACTIVE": {
      issue: "ZENI-ACTIVE",
      attempt: 1,
      stage: "mono-deliver",
      pid: 999992,
      packRoot: path.join(stateRoot, "releases", oldestReleaseSha),
    },
  });
  atomicJson(path.join(whisprRoot, "workers.json"), {
    "W-267": { issue: "W-267", attempt: 1, stage: "mono-deliver", pid: 999993 },
  });
  writeFile(path.join(monoRoot, "ledger.md"), "- RETIRED MONO-50\n", oldMs);
  writeFile(path.join(monoRoot, "reports", "MONO-50-report.json"), "{\"ok\":true}", oldMs);
  atomicJson(path.join(monoRoot, "consumed", "MONO-50-a1", "retired.json"), { issue: "MONO-50", attempt: 1 });
  // Open deploy run protects MONO-DEPLOY
  atomicJson(path.join(monoRoot, "landing", "deploy", "aaaa.json"), { issue: "MONO-DEPLOY", head: "a".repeat(40), closedAt: null });

  // Top-level qa-copies & qa-copies.noindex
  const retiredCopy = path.join(stateRoot, "qa-copies", "ZENI-100-abc1234");
  writeFile(path.join(retiredCopy, ".git", "HEAD"), "ref: refs/heads/main\n", oldMs);
  writeFile(path.join(retiredCopy, "node_modules", "pkg", "index.js"), "a".repeat(4096), oldMs);
  setMtime(retiredCopy, oldMs);

  const activeCopy = path.join(stateRoot, "qa-copies", "ZENI-ACTIVE-def5678");
  writeFile(path.join(activeCopy, "node_modules", "pkg", "index.js"), "active", oldMs);
  setMtime(activeCopy, oldMs);

  const livePidCopy = path.join(stateRoot, "qa-copies.noindex", "MONO-50-livepid");
  writeFile(path.join(livePidCopy, ".git", "HEAD"), "ref: refs/heads/main\n", oldMs);
  setMtime(livePidCopy, oldMs);

  // Per-product qa-copies & qa-work
  const zeniSubCopy = path.join(zeniRoot, "qa-copies", "ZENI-90-aaa");
  writeFile(path.join(zeniSubCopy, "node_modules", "x.js"), "b".repeat(2048), oldMs);
  setMtime(zeniSubCopy, oldMs);
  const zeniSubWork = path.join(zeniRoot, "qa-work", "ZENI-91-bbb");
  writeFile(path.join(zeniSubWork, "package.json"), "{}", oldMs);
  setMtime(zeniSubWork, oldMs);

  // orchestrator/mono/qa: retired issue with codex-home, qcopy, node_modules, small evidence, and media
  const qaHead = path.join(monoRoot, "qa", "MONO-50", "b".repeat(40));
  writeFile(path.join(qaHead, "task-report.json"), "{\"verdict\":\"passed\"}", oldMs);
  writeFile(path.join(qaHead, "report.md"), "# Passed\n", oldMs);
  writeFile(path.join(qaHead, "demo.mp4"), "V".repeat(5000), oldMs);
  writeFile(path.join(qaHead, "playwright-trace.zip"), "T".repeat(3000), oldMs);
  writeFile(path.join(qaHead, "frames", "screen.png"), "P".repeat(1500), oldMs);
  writeFile(path.join(qaHead, "scenarios", "run-1", "codex-home", "models_cache.json"), "C".repeat(6000), oldMs);
  writeFile(path.join(qaHead, "scenarios", "run-1", "result.json"), "{\"ok\":true}", oldMs);
  writeFile(path.join(monoRoot, "qa", "MONO-50", "qcopy-abc", ".git", "HEAD"), "HEAD\n", oldMs);
  writeFile(path.join(monoRoot, "qa", "MONO-50", "qcopy-abc", "file.js"), "Q".repeat(2000), oldMs);
  writeFile(path.join(qaHead, "node_modules", "dep", "index.js"), "N".repeat(1000), oldMs);

  // Active QA pass (open progress.json) must stay untouched
  const openQaHead = path.join(monoRoot, "qa", "MONO-OPENQA", "c".repeat(40));
  atomicJson(path.join(openQaHead, "task-progress.json"), { status: "open" });
  writeFile(path.join(openQaHead, "codex-home", "state.db"), "keep-me", oldMs);

  // Open deploy issue QA dir must stay untouched
  const openDeployQa = path.join(monoRoot, "qa", "MONO-DEPLOY", "a".repeat(40));
  writeFile(path.join(openDeployQa, "codex-home", "state.db"), "keep-deploy", oldMs);

  // evidence/mono/qa with embedded structural codex-home named "home"
  const evQaCodex = path.join(stateRoot, "evidence", "mono-agent-workflow", "qa", "MONO-50", "deadbeef", "live", "codex");
  writeFile(path.join(evQaCodex, "report.md"), "evidence report", oldMs);
  writeFile(path.join(evQaCodex, "home", "config.toml"), "[mcp]\n", oldMs);
  writeFile(path.join(evQaCodex, "home", "plugins", "pack.bin"), "E".repeat(4000), oldMs);

  // evidence/mono/review-sessions: retired vs active
  const retiredSess = path.join(stateRoot, "evidence", "mono-agent-workflow", "review-sessions", "scope-retired");
  atomicJson(path.join(retiredSess, "sessions.json"), { pinsFile: path.join(monoRoot, "dispatch", "MONO-50-a1", "pins.json"), roles: {} });
  writeFile(path.join(retiredSess, "codex-home-code-review.noindex", "cache.bin"), "R".repeat(2500), oldMs);
  const activeSess = path.join(stateRoot, "evidence", "mono-agent-workflow", "review-sessions", "scope-active");
  atomicJson(path.join(activeSess, "sessions.json"), { pinsFile: path.join(monoRoot, "dispatch", "MONO-ACTIVE-a1", "pins.json"), roles: {} });
  writeFile(path.join(activeSess, "codex-home-code-review.noindex", "cache.bin"), "keep-active-review", oldMs);

  // whispr/hostcheck: duplicate hct.* and git repo copy vs archive logs and active W-267
  const whHc = path.join(whisprRoot, "hostcheck");
  writeFile(path.join(whHc, "WINDOW-PROTOCOL.md"), "# Protocol", oldMs);
  const hctDir = path.join(whHc, "hct.5Sk0");
  writeFile(path.join(hctDir, "spm-cache", "pack.bin"), "H".repeat(3500), oldMs);
  setMtime(hctDir, oldMs);
  const hcOldCopy = path.join(whHc, "hc-w258-966f8ba");
  writeFile(path.join(hcOldCopy, ".git"), "gitdir: /tmp/x\n", oldMs);
  writeFile(path.join(hcOldCopy, "Package.swift"), "// swift", oldMs);
  setMtime(hcOldCopy, oldMs);
  const hcActive = path.join(whHc, "hc-w267-live");
  writeFile(path.join(hcActive, ".git"), "gitdir: /tmp/y\n", oldMs);
  setMtime(hcActive, oldMs);
  writeFile(path.join(whHc, "archive-w265-run1", "result.json"), "{}", oldMs);

  // zeni/builds: .app bundle for retired vs active
  const oldApp = path.join(zeniRoot, "builds", "Zeni-241-accept.app");
  writeFile(path.join(oldApp, "Contents", "bin"), "A".repeat(3000), oldMs);
  setMtime(oldApp, oldMs);
  const activeApp = path.join(zeniRoot, "builds", "ZENI-ACTIVE-accept.app");
  writeFile(path.join(activeApp, "Contents", "bin"), "keep", oldMs);
  setMtime(activeApp, oldMs);

  // workbench-probes: empty nested dir vs non-empty probe
  const emptyProbe = path.join(stateRoot, "workbench-probes", "deadbeef01");
  fs.mkdirSync(path.join(emptyProbe, "hooks", "sub1"), { recursive: true });
  fs.mkdirSync(path.join(emptyProbe, "workbench"), { recursive: true });
  setMtime(emptyProbe, oldMs);
  const nonEmptyProbe = path.join(stateRoot, "workbench-probes", "active02");
  writeFile(path.join(nonEmptyProbe, "workbench", "manifest.json"), "{}", oldMs);

  // control.json.pre-update-* (5 files -> keep last 3, remove oldest 2)
  const preVersions = ["0.75.0", "0.76.0", "0.77.0", "0.78.0", "0.79.0"];
  preVersions.forEach((ver, idx) => {
    writeFile(path.join(monoRoot, `control.json.pre-update-${ver}`), `{"v":"${ver}"}\n`, oldMs + idx * 1000);
  });

  // releases/ (5 commits: keep last 3 + oldest pinned by ZENI-ACTIVE worker; remove only 2nd oldest)
  const relShas = [oldestReleaseSha, "2".repeat(40), "3".repeat(40), "4".repeat(40), "5".repeat(40)];
  relShas.forEach((sha, idx) => {
    const rdir = path.join(stateRoot, "releases", sha);
    writeFile(
      path.join(rdir, "release-manifest.json"),
      JSON.stringify({ publishedAt: new Date(oldMs + idx * 10_000).toISOString(), commit: sha }),
      oldMs + idx * 10_000,
    );
    writeFile(path.join(rdir, "VERSION"), `0.7${idx}.0\n`, oldMs + idx * 10_000);
  });
  atomicJson(path.join(stateRoot, "releases", "current.json"), {
    commit: relShas[4],
    previous: { commit: relShas[3] },
  });

  // Remove .metadata_never_index created by atomicJson/durableDirectory above so we can verify dry-run does NOT create it.
  fs.rmSync(path.join(stateRoot, NOINDEX_MARKER), { force: true });

  const stubProcesses = () => [{ pid: 424242, ppid: 1, group: 424242, state: "S", uid: 501 }];
  const stubArgv = () => new Map([[424242, ["node", path.join(livePidCopy, "script.mjs")]]]);

  // 1. Dry-run: measures sizes + kept media separately, touches NOTHING on disk.
  const dry = housekeep({
    stateRoot,
    dryRun: true,
    nowMs,
    readProcesses: stubProcesses,
    readArgv: stubArgv,
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.spotlightMarker.action, "would-create");
  assert.equal(fs.existsSync(path.join(stateRoot, NOINDEX_MARKER)), false, "dry-run must not write .metadata_never_index");
  assert.equal(fs.existsSync(retiredCopy), true, "dry-run must not delete anything");
  assert.equal(dry.media.files, 3);
  assert.equal(dry.media.bytes, 5000 + 3000 + 1500);
  assert.equal(dry.media.byKind.video.files, 1);
  assert.equal(dry.media.byKind.trace.files, 1);
  assert.equal(dry.media.byKind.screenshot.files, 1);
  assert.ok(dry.totals.bytes > 20_000);
  assert.ok(dry.byCategory["qa-copies"]);
  assert.ok(dry.byCategory["codex-home-copies"]);
  assert.ok(dry.byCategory["qa-repo-copies"]);
  assert.ok(dry.byCategory["build-caches"]);
  assert.ok(dry.byCategory["hostcheck-copies"]);
  assert.ok(dry.byCategory["empty-probe-dirs"]);
  assert.equal(dry.byCategory["control-pre-update"].entries, 2);
  assert.equal(dry.byCategory["old-releases"].entries, 1);

  const reportText = formatHousekeepReport(dry);
  assert.match(reportText, /DRY-RUN/);
  assert.match(reportText, /Kept media \(not deleted\): 3 files/);

  // 2. Live cleanup: drops .metadata_never_index and removes ONLY regenerable targets.
  const live = housekeep({
    stateRoot,
    dryRun: false,
    nowMs,
    readProcesses: stubProcesses,
    readArgv: stubArgv,
  });
  assert.equal(live.errors.length, 0);
  assert.equal(live.spotlightMarker.action, "created");
  assert.equal(fs.existsSync(path.join(stateRoot, NOINDEX_MARKER)), true);

  // Removed regenerable targets
  assert.equal(fs.existsSync(retiredCopy), false);
  assert.equal(fs.existsSync(zeniSubCopy), false);
  assert.equal(fs.existsSync(zeniSubWork), false);
  assert.equal(fs.existsSync(path.join(qaHead, "scenarios", "run-1", "codex-home")), false);
  assert.equal(fs.existsSync(path.join(monoRoot, "qa", "MONO-50", "qcopy-abc")), false);
  assert.equal(fs.existsSync(path.join(qaHead, "node_modules")), false);
  assert.equal(fs.existsSync(path.join(evQaCodex, "home")), false);
  assert.equal(fs.existsSync(path.join(retiredSess, "codex-home-code-review.noindex")), false);
  assert.equal(fs.existsSync(hctDir), false);
  assert.equal(fs.existsSync(hcOldCopy), false);
  assert.equal(fs.existsSync(oldApp), false);
  assert.equal(fs.existsSync(emptyProbe), false);
  assert.equal(fs.existsSync(path.join(monoRoot, "control.json.pre-update-0.75.0")), false);
  assert.equal(fs.existsSync(path.join(monoRoot, "control.json.pre-update-0.76.0")), false);
  assert.equal(fs.existsSync(path.join(stateRoot, "releases", relShas[1])), false);

  // Preserved active, protected, evidence, media, last-3 backups/releases
  assert.equal(fs.existsSync(activeCopy), true);
  assert.equal(fs.existsSync(livePidCopy), true);
  assert.equal(fs.existsSync(path.join(qaHead, "task-report.json")), true);
  assert.equal(fs.existsSync(path.join(qaHead, "report.md")), true);
  assert.equal(fs.existsSync(path.join(qaHead, "scenarios", "run-1", "result.json")), true);
  assert.equal(fs.existsSync(path.join(qaHead, "demo.mp4")), true);
  assert.equal(fs.existsSync(path.join(qaHead, "playwright-trace.zip")), true);
  assert.equal(fs.existsSync(path.join(qaHead, "frames", "screen.png")), true);
  assert.equal(fs.existsSync(path.join(openQaHead, "codex-home", "state.db")), true);
  assert.equal(fs.existsSync(path.join(openDeployQa, "codex-home", "state.db")), true);
  assert.equal(fs.existsSync(path.join(evQaCodex, "report.md")), true);
  assert.equal(fs.existsSync(path.join(retiredSess, "sessions.json")), true);
  assert.equal(fs.existsSync(path.join(activeSess, "codex-home-code-review.noindex", "cache.bin")), true);
  assert.equal(fs.existsSync(path.join(whHc, "WINDOW-PROTOCOL.md")), true);
  assert.equal(fs.existsSync(path.join(whHc, "archive-w265-run1", "result.json")), true);
  assert.equal(fs.existsSync(hcActive), true);
  assert.equal(fs.existsSync(activeApp), true);
  assert.equal(fs.existsSync(path.join(nonEmptyProbe, "workbench", "manifest.json")), true);
  for (const ver of ["0.77.0", "0.78.0", "0.79.0"]) {
    assert.equal(fs.existsSync(path.join(monoRoot, `control.json.pre-update-${ver}`)), true);
  }
  assert.equal(fs.existsSync(path.join(stateRoot, "releases", oldestReleaseSha)), true, "worker-pinned release kept");
  for (const sha of relShas.slice(2)) {
    assert.equal(fs.existsSync(path.join(stateRoot, "releases", sha)), true);
  }
  for (const kept of [
    path.join(stateRoot, "private", "owner-catalog.json"),
    path.join(stateRoot, "models", "gigaam.bin"),
    path.join(stateRoot, "research", "storage-audit.md"),
    path.join(stateRoot, "backups", "snap.json"),
    path.join(stateRoot, "archive", "old.md"),
    path.join(monoRoot, "ledger.md"),
    path.join(monoRoot, "reports", "MONO-50-report.json"),
  ]) {
    assert.equal(fs.existsSync(kept), true, `protected path must remain: ${kept}`);
  }
});

test("MONO-1117: verify-wt removes only clean merged/squash-merged worktrees and preserves unmerged, dirty, and live-PID ones", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const repo = path.join(tmp, "repo");
  const wtRoot = path.join(stateRoot, "verify-wt");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(wtRoot, { recursive: true });

  gitRun(repo, ["init", "-b", "main"]);
  writeFile(path.join(repo, "a.txt"), "v1\n");
  gitRun(repo, ["add", "a.txt"]);
  gitRun(repo, ["commit", "-m", "initial"]);
  const baseSha = gitRun(repo, ["rev-parse", "HEAD"]);

  // Create an unmerged feature commit representing PR #774 pre-squash
  gitRun(repo, ["checkout", "-b", "feat-774"]);
  writeFile(path.join(repo, "f774.txt"), "feature\n");
  gitRun(repo, ["add", "f774.txt"]);
  gitRun(repo, ["commit", "-m", "feat 774"]);
  const pr774Sha = gitRun(repo, ["rev-parse", "HEAD"]);

  // Create an unmerged PR #999 commit
  gitRun(repo, ["checkout", "main"]);
  gitRun(repo, ["checkout", "-b", "feat-999"]);
  writeFile(path.join(repo, "f999.txt"), "open\n");
  gitRun(repo, ["add", "f999.txt"]);
  gitRun(repo, ["commit", "-m", "open 999"]);
  const pr999Sha = gitRun(repo, ["rev-parse", "HEAD"]);

  // Squash-merge #774 onto main and point origin/main there
  gitRun(repo, ["checkout", "main"]);
  writeFile(path.join(repo, "f774.txt"), "feature squashed\n");
  gitRun(repo, ["add", "f774.txt"]);
  gitRun(repo, ["commit", "-m", "Fix disk growth (#774)"]);
  gitRun(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

  const wtMain = path.join(wtRoot, "main758");
  const wtPr774 = path.join(wtRoot, "pr774");
  const wtPr999 = path.join(wtRoot, "pr999");
  const wtDirty = path.join(wtRoot, "pr774-dirty");
  const wtLive = path.join(wtRoot, "pr774-live");
  gitRun(repo, ["worktree", "add", "--detach", wtMain, baseSha]);
  gitRun(repo, ["worktree", "add", "--detach", wtPr774, pr774Sha]);
  gitRun(repo, ["worktree", "add", "--detach", wtPr999, pr999Sha]);
  gitRun(repo, ["worktree", "add", "--detach", wtDirty, pr774Sha]);
  gitRun(repo, ["worktree", "add", "--detach", wtLive, pr774Sha]);
  writeFile(path.join(wtDirty, "uncommitted.txt"), "keep me\n");

  const result = housekeep({
    stateRoot,
    dryRun: false,
    minAgeMs: 0,
    readProcesses: () => [{ pid: 777777, ppid: 1, group: 777777, state: "S", uid: 501 }],
    readArgv: () => new Map([[777777, ["node", path.join(wtLive, "scripts/verify.mjs")]]]),
  });

  assert.equal(result.errors.length, 0);
  assert.equal(fs.existsSync(wtMain), false, "merged ancestor worktree removed");
  assert.equal(fs.existsSync(wtPr774), false, "squash-merged pr774 worktree removed");
  assert.equal(fs.existsSync(wtPr999), true, "unmerged pr999 worktree kept");
  assert.equal(fs.existsSync(wtDirty), true, "dirty worktree kept");
  assert.equal(fs.existsSync(wtLive), true, "live-PID worktree kept");
});

test("MONO-1117: secrets hygiene unlinks only monotest auth.json symlink (never target) and reports plain secret paths without values", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const realCodexDir = path.join(tmp, "real-codex");
  const realAuth = path.join(realCodexDir, "auth.json");
  writeFile(realAuth, JSON.stringify({ sentinel: "DO-NOT-DELETE-TARGET" }));

  const monoAuthLink = path.join(stateRoot, "monotest", "codex-home", "auth.json");
  fs.mkdirSync(path.dirname(monoAuthLink), { recursive: true });
  fs.symlinkSync(realAuth, monoAuthLink);

  // Synthetic token/PEM patterns assembled at runtime
  const fakeGhToken = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const fakePem = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ") + "\nMIIFAKEBODY\n" + ["-----END", "RSA PRIVATE KEY-----"].join(" ");

  const confSecret = path.join(stateRoot, "orchestrator", "mono-agent-workflow", "confirmations", "MONO-1.json");
  const logSecret = path.join(stateRoot, "orchestrator", "callcatch", "logs", "CALL-7-mono-deliver-a1.jsonl");
  const evSecret = path.join(stateRoot, "evidence", "whatsapp-mcp", "receipt.json");
  const cleanFile = path.join(stateRoot, "evidence", "whatsapp-mcp", "clean.json");
  const privateFile = path.join(stateRoot, "private", "do-not-scan.txt");

  writeFile(confSecret, JSON.stringify({ note: fakeGhToken }));
  writeFile(logSecret, `{"line":1}\n{"pem":${JSON.stringify(fakePem)}}\n`);
  writeFile(evSecret, fakePem);
  writeFile(cleanFile, JSON.stringify({ ok: true }));
  writeFile(privateFile, fakeGhToken);

  const dry = housekeep({
    stateRoot,
    dryRun: true,
    readProcesses: () => [],
  });
  assert.equal(dry.byCategory["secret-symlink"]?.entries, 1);
  assert.deepEqual(dry.secretPlainFiles, [evSecret, logSecret, confSecret].sort());
  const dryText = formatHousekeepReport(dry);
  assert.ok(!dryText.includes(fakeGhToken), "report must never print token value");
  assert.ok(!dryText.includes("MIIFAKEBODY"), "report must never print PEM body");
  assert.ok(!JSON.stringify(dry).includes(fakeGhToken), "JSON output must never contain token value");
  assert.equal(fs.lstatSync(monoAuthLink).isSymbolicLink(), true, "dry-run keeps symlink");

  const live = housekeep({
    stateRoot,
    dryRun: false,
    readProcesses: () => [],
  });
  assert.equal(live.byCategory["secret-symlink"]?.entries, 1);
  assert.equal(fs.lstatSync(monoAuthLink, { throwIfNoEntry: false }), undefined, "symlink removed");
  assert.equal(fs.existsSync(realAuth), true, "symlink target must remain intact");
  assert.equal(JSON.parse(fs.readFileSync(realAuth, "utf8")).sentinel, "DO-NOT-DELETE-TARGET");
  // Plain files are reported only, not deleted.
  assert.equal(fs.existsSync(confSecret), true);
  assert.equal(fs.existsSync(logSecret), true);
  assert.equal(fs.existsSync(evSecret), true);

  // Regular (non-symlink) auth.json inside monotest/codex-home must NOT be deleted.
  writeFile(monoAuthLink, JSON.stringify({ regular: true }));
  const second = housekeep({ stateRoot, dryRun: false, readProcesses: () => [] });
  assert.equal(second.byCategory["secret-symlink"], undefined);
  assert.equal(fs.lstatSync(monoAuthLink).isFile(), true);
});

test("MONO-1117: Spotlight *.noindex copy paths and .metadata_never_index marker", t => {
  const tmp = makeTempDir(t);
  const noindexDir = mkdtempNoIndex(tmp, "mono-qa-gpt-");
  assert.match(path.basename(noindexDir), /^mono-qa-gpt-.+\.noindex$/);
  assert.equal(fs.statSync(noindexDir).isDirectory(), true);

  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  durableDirectory(path.join(stateRoot, "orchestrator", "demo"));
  assert.equal(fs.existsSync(path.join(stateRoot, NOINDEX_MARKER)), true, "durableDirectory drops .metadata_never_index");

  const evRoot = path.join(stateRoot, "evidence", "demo");
  const store = reviewSessionStore(evRoot, { base: "a".repeat(40), contractDigest: "cd" });
  const revCodexHome = store.codexHome("code-review");
  assert.match(path.basename(revCodexHome), /^codex-home-code-review\.noindex$/);

  const home = path.join(tmp, "home");
  fs.mkdirSync(home, { recursive: true });
  const reviewTree = decisionScratch("mono-review-tree-", [], { home });
  assert.match(path.basename(reviewTree), /^mono-review-tree-.+\.noindex$/);
  assert.equal(fs.existsSync(path.join(home, ".mono-review-trees", NOINDEX_MARKER)), true);

  // ensureNoIndexMarker is non-blocking on missing or symlinked paths.
  assert.equal(ensureNoIndexMarker(path.join(tmp, "does-not-exist")), false);
});

test("MONO-1117: watcher daily housekeep counts awake time excluding Mac sleep and runs at most once per 24 awake hours", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const orchRoot = path.join(stateRoot, "orchestrator", "demo");
  fs.mkdirSync(orchRoot, { recursive: true });
  assert.deepEqual(resolveStateRootFromOrchestrator(orchRoot), { stateRoot, product: "demo" });

  const t0 = Date.UTC(2026, 11, 20, 0, 0, 0);
  const hour = 3600 * 1000;
  // 10-hour sleep from 04:00 to 14:00 UTC
  const events = parsePmsetLog([
    "2026-12-20 04:00:00 +0000 Sleep               \tEntering Sleep state due to 'Clamshell Sleep':TCPKeepAlive=active",
    "2026-12-20 14:00:00 +0000 Wake                \tWake from Deep Idle [CDNVA] : due to UserActivity",
  ].join("\n"));

  const spawned = [];
  const fakeSpawn = opts => {
    spawned.push(opts);
    return { spawned: true, pid: 555001, logFile: path.join(stateRoot, "housekeep.log") };
  };

  // Initial tick seeds anchor; wall < 24h -> skip
  const r0 = maybeTriggerWatcherHousekeep({
    root: orchRoot,
    nowMs: t0 + 1 * hour,
    startedAtMs: t0,
    getPower: () => events,
    spawnBg: fakeSpawn,
    readProcesses: () => [],
  });
  assert.equal(r0.triggered, false);
  assert.equal(r0.reason, "wall-window");
  assert.equal(spawned.length, 0);

  // At 24h wall time, 10h was sleep -> only 14h awake -> must NOT trigger
  const r1 = maybeTriggerWatcherHousekeep({
    root: orchRoot,
    nowMs: t0 + 24 * hour,
    startedAtMs: t0,
    getPower: () => events,
    spawnBg: fakeSpawn,
    readProcesses: () => [],
  });
  assert.equal(r1.triggered, false);
  assert.equal(r1.reason, "awake-window");
  assert.equal(r1.awakeMs, 14 * hour);
  assert.equal(spawned.length, 0);

  // At 34h wall time, 24h awake -> triggers once!
  const r2 = maybeTriggerWatcherHousekeep({
    root: orchRoot,
    nowMs: t0 + 34 * hour,
    startedAtMs: t0,
    getPower: () => events,
    spawnBg: fakeSpawn,
    readProcesses: () => [],
  });
  assert.equal(r2.triggered, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].stateRoot, stateRoot);
  assert.equal(spawned[0].reason, "watcher-daily");

  // One hour later -> does NOT re-trigger
  const r3 = maybeTriggerWatcherHousekeep({
    root: orchRoot,
    nowMs: t0 + 35 * hour,
    startedAtMs: t0,
    getPower: () => events,
    spawnBg: fakeSpawn,
    readProcesses: () => [],
  });
  assert.equal(r3.triggered, false);
  assert.equal(r3.reason, "wall-window");
  assert.equal(spawned.length, 1);
});

test("MONO-1117: retire.mjs triggers non-blocking background housekeep for the retired issue and logs to housekeep.log", async t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const orchRoot = path.join(stateRoot, "orchestrator", "demo");
  const worktree = path.join(tmp, "wt");
  fs.mkdirSync(path.join(orchRoot, "reports"), { recursive: true });
  fs.mkdirSync(path.join(orchRoot, "logs"), { recursive: true });
  fs.mkdirSync(path.join(worktree, ".orchestrator"), { recursive: true });

  // Retired issue MONO-777 and active issue MONO-888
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

  // QA copies for retired MONO-777 and active MONO-888
  const copy777 = path.join(stateRoot, "qa-copies", "MONO-777-deadbeef");
  const copy888 = path.join(stateRoot, "qa-copies", "MONO-888-cafebabe");
  writeFile(path.join(copy777, ".git", "HEAD"), "HEAD\n");
  writeFile(path.join(copy888, ".git", "HEAD"), "HEAD\n");

  const res = spawnSync(
    process.execPath,
    [retireScript, "--root", orchRoot, "--issue", "MONO-777", "--attempt", "1", "--mode", "retry"],
    { cwd: tmp, encoding: "utf8", timeout: 30_000, env: { ...process.env, MONO_HOST: "cli" } },
  );
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /^retire: MONO-777 a1 retired \(retry\)/u);

  // Wait up to 8s for detached background housekeep process to finish logging.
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
  assert.equal(fs.existsSync(path.join(stateRoot, NOINDEX_MARKER)), true);
  assert.match(fs.readFileSync(logFile, "utf8"), /housekeep\(retire\).*issue=MONO-777.*removed=1/);
});

test("MONO-1117: CLI --dry-run --json exits 0 with structured totals", t => {
  const tmp = makeTempDir(t);
  const stateRoot = path.join(tmp, ".mono-agent-workflow");
  const oldMs = Date.now() - 10 * 3600 * 1000;
  const copyDir = path.join(stateRoot, "qa-copies", "MONO-12-abc");
  writeFile(path.join(copyDir, "node_modules", "a.js"), "hello", oldMs);
  setMtime(copyDir, oldMs);

  const res = execFileSync(
    process.execPath,
    [housekeepScript, "--state-root", stateRoot, "--dry-run", "--json"],
    { encoding: "utf8", timeout: 30_000 },
  );
  const parsed = JSON.parse(res);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.totals.entries, 1);
  assert.equal(parsed.totals.bytes, 5);
  assert.equal(fs.existsSync(copyDir), true);
});

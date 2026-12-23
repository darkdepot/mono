import "./test-fixtures/orphan-guard.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "./test-fixtures/shard.mjs";
import {
  DEFAULT_NOTIFY_INTERVAL_SEC,
  DEFAULT_RECONCILE_INTERVAL_SEC,
  DEFAULT_REMIND_INTERVAL_SEC,
  ackOutbox,
  enqueueIssueCanceled,
  enqueueIssueInReview,
  enqueueIssueMerged,
  enqueueIssueStarted,
  enqueueReconcile,
  enqueueReleaseUpdate,
  formatPendingOutput,
  formatRecordInstruction,
  isNotifyDue,
  isReconcileDue,
  isRemindDue,
  outboxDir,
  outboxRecordFile,
  readLinearSyncState,
  readOutbox,
  readPendingOutbox,
  resolveOutboxRoot,
  stableEventId,
  writeLinearSyncState,
} from "./linear-sync.mjs";
import * as speedReportModule from "./speed-report.mjs";
import { autoMergePr } from "./orchestrator/auto-merge.mjs";
import { syncPackReleaseToLinear } from "./pack-release.mjs";
import { readEvents } from "./orchestrator/wait.mjs";
import { atomicJson, verificationEnvironment } from "./runtime.mjs";

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const linearSyncScript = path.join(checkout, "scripts", "linear-sync.mjs");
const watchScript = path.join(checkout, "scripts", "watch-workers.mjs");
const retireScript = path.join(checkout, "scripts", "orchestrator", "retire.mjs");

const NOW_ISO = "2026-12-23T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function makeVerifyDir(t, prefix = "linear-sync-") {
  const base = (() => {
    const preferred = path.join(os.homedir(), ".mono-agent-workflow", "verify-wt");
    try { fs.mkdirSync(preferred, { recursive: true }); return preferred; }
    catch { return os.tmpdir(); }
  })();
  const raw = fs.mkdtempSync(path.join(base, prefix));
  const dir = `${raw}.noindex`;
  fs.renameSync(raw, dir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeWatcherRoot(t, prefix = "ls-watch-") {
  const root = makeVerifyDir(t, prefix);
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports", "linear-outbox"), { recursive: true });
  atomicJson(path.join(root, "control.json"), { state: "active" });
  atomicJson(path.join(root, "workers.json"), {});
  return root;
}

function envWithoutLinearKey(extra = {}) {
  const env = { ...verificationEnvironment(process.env), ...extra };
  delete env.LINEAR_API_KEY;
  delete env.MONO_ORCHESTRATOR_ROOT;
  delete env.MONO_LINEAR_SYNC_DIR;
  return env;
}

function pmsetStamp(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

function writeMutableClockPreload(dir, initialMs) {
  const clockStateFile = path.join(dir, "clock-ms.txt");
  const clockPreloadFile = path.join(dir, "clock-preload.mjs");
  fs.writeFileSync(clockStateFile, String(initialMs));
  fs.writeFileSync(
    clockPreloadFile,
    [
      'import fs from "node:fs";',
      `const statePath = ${JSON.stringify(clockStateFile)};`,
      "Date.now = () => {",
      '  try { const n = Number(fs.readFileSync(statePath, "utf8").trim()); if (Number.isFinite(n)) return n; } catch {}',
      `  return ${initialMs};`,
      "};",
    ].join("\n") + "\n",
  );
  return {
    preloadUrl: pathToFileURL(clockPreloadFile).href,
    setNow: (ms) => fs.writeFileSync(clockStateFile, String(ms)),
  };
}

async function waitFor(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

// ---- 1. Architecture, zero network/API-key, cleaned speed-report exports ------------------

test("linear-sync.mjs is compact (<400 lines), uses per-file outbox, zero network/key/global fallback, and speed-report cleaned", () => {
  const src = fs.readFileSync(linearSyncScript, "utf8");
  const lineCount = src.split("\n").length;
  assert.ok(lineCount <= 400, `expected linear-sync.mjs <= 400 lines, got ${lineCount}`);
  assert.doesNotMatch(src, /api\.linear\.app/);
  assert.doesNotMatch(src, /\bLINEAR_API_KEY\b/);
  assert.doesNotMatch(src, /\blinearGraphql\b/);
  assert.doesNotMatch(src, /\bfetch\s*\(/);
  assert.doesNotMatch(src, /\bspawn\s*\(/);
  assert.doesNotMatch(src, /node:http/);
  assert.doesNotMatch(src, /\.mono-agent-workflow/);

  assert.equal("LINEAR_GRAPHQL_URL" in speedReportModule, false);
  assert.equal("formatSafeLinearError" in speedReportModule, false);
  assert.equal("linearGraphql" in speedReportModule, false);
  assert.equal(typeof speedReportModule.buildSpeedReport, "function");
  assert.equal(typeof speedReportModule.extractIssueKey, "function");
  assert.equal(typeof speedReportModule.fetchLinearProjectsApi, "function");
});

// ---- 2. One file per record in reports/linear-outbox/, IDs & second attempt after ack -----

test("per-file records store all local metadata, deduplicate while pending, and allow second attempt/PR after ack", (t) => {
  const root = makeVerifyDir(t);
  const env = envWithoutLinearKey();

  const s1 = enqueueIssueStarted({ issueKey: "acme-1", attempt: 1, root, sizeForecast: "m", projectId: "proj-1", repo: "acme/app", nowMs: NOW_MS, env });
  assert.equal(s1.queued, true);
  assert.equal(s1.id, "issue-started--ACME-1--a1");
  assert.equal(s1.record.dueDate, "2026-12-25");
  assert.equal(fs.existsSync(outboxRecordFile(root, s1.id)), true);

  // Repeat same attempt while pending -> deduplicated.
  const s1Dup = enqueueIssueStarted({ issueKey: "ACME-1", attempt: 1, root, sizeForecast: "M", nowMs: NOW_MS + 1000, env });
  assert.equal(s1Dup.duplicate, true);
  assert.equal(readPendingOutbox(root).length, 1);

  // Ack deletes the file cleanly.
  const ack1 = ackOutbox({ root, ids: [s1.id], env });
  assert.deepEqual(ack1.acked, [s1.id]);
  assert.equal(ack1.remainingPending, 0);
  assert.equal(fs.existsSync(outboxRecordFile(root, s1.id)), false);

  // Second attempt after ack creates a fresh record (blocker 3).
  const s2 = enqueueIssueStarted({ issueKey: "ACME-1", attempt: 2, root, sizeForecast: "L", nowMs: NOW_MS + 2000, env });
  assert.equal(s2.queued, true);
  assert.equal(s2.id, "issue-started--ACME-1--a2");
  assert.equal(s2.record.attempt, 2);

  // Repeat of same ID after ack is also permitted (orchestrator checks Linear before writing).
  const s1Again = enqueueIssueStarted({ issueKey: "ACME-1", attempt: 1, root, nowMs: NOW_MS + 3000, env });
  assert.equal(s1Again.queued, true);

  // PR distinguishes review & merged; attempt distinguishes canceled; version (+ optional project) distinguishes release; date distinguishes reconcile.
  const r1 = enqueueIssueInReview({ issueKey: "ACME-1", pr: 42, root, repo: "acme/app", summary: "Очередь — без ключа", nowMs: NOW_MS, env });
  const r2 = enqueueIssueInReview({ issueKey: "ACME-1", pr: 43, root, repo: "acme/app", nowMs: NOW_MS, env });
  assert.equal(r1.id, "issue-in-review--ACME-1--pr42");
  assert.equal(r2.id, "issue-in-review--ACME-1--pr43");
  assert.equal(r1.record.summary, "Очередь: без ключа");

  const m1 = enqueueIssueMerged({ issueKey: "ACME-1", pr: 42, root, repo: "acme/app", mergeSha: "a".repeat(40), deployState: "waiting-validation", projectUpdateAllowed: false, nowMs: NOW_MS, env });
  assert.equal(m1.id, "issue-merged--ACME-1--pr42");
  assert.match(formatRecordInstruction(m1.record), /пока не публикуй/);
  assert.match(formatRecordInstruction(m1.record), /skills\/deploy\/references\/project-update\.md/);

  // Confirmed deploy outcome upgrades pending issue-merged atomically with replaceIfPending.
  const m1Up = enqueueIssueMerged({ issueKey: "ACME-1", pr: 42, root, repo: "acme/app", deployState: "выкатили и проверили", projectUpdateAllowed: true, replaceIfPending: true, nowMs: NOW_MS + 5000, env });
  assert.equal(m1Up.queued, true);
  const loadedM1 = readPendingOutbox(root).find((x) => x.id === m1.id);
  assert.equal(loadedM1.projectUpdateAllowed, true);
  assert.match(formatRecordInstruction(loadedM1), /не завершай тематический проект/);
  assert.match(formatRecordInstruction(loadedM1), /где все задачи отменены/);

  const c1 = enqueueIssueCanceled({ issueKey: "ACME-2", attempt: 1, reason: "Не актуально — закрыли иначе", root, nowMs: NOW_MS, env });
  const c2 = enqueueIssueCanceled({ issueKey: "ACME-2", attempt: 2, reason: "Второй раз", root, nowMs: NOW_MS, env });
  assert.equal(c1.id, "issue-canceled--ACME-2--a1");
  assert.equal(c2.id, "issue-canceled--ACME-2--a2");

  const relAll = enqueueReleaseUpdate({ version: "v0.81.0", issues: ["ACME-1", "ACME-2"], projects: ["P-1", "P-2"], root, nowMs: NOW_MS, env });
  const relProj = enqueueReleaseUpdate({ version: "0.81.0", issues: ["ACME-1"], projectId: "proj-core", root, nowMs: NOW_MS, env });
  assert.equal(relAll.id, "release-update--0.81.0");
  assert.deepEqual(relAll.record.projects, ["P-1", "P-2"]);
  assert.equal(relProj.id, "release-update--0.81.0--proj-core");
  assert.match(formatRecordInstruction(relAll.record), /skills\/deploy\/references\/pack\.md/);
  assert.match(formatRecordInstruction(relAll.record), /только перечисляет версию и ссылки без повторов/);

  const rec1 = enqueueReconcile({ root, repos: ["acme/app"], nowMs: NOW_MS, env });
  const rec2 = enqueueReconcile({ root, repos: ["acme/app"], nowMs: NOW_MS + 86_400_000, env });
  assert.equal(rec1.id, "reconcile--2026-12-23");
  assert.equal(rec2.id, "reconcile--2026-12-24");

  // Deadlines & overdue rules in start and reconcile instructions (point 8).
  assert.match(formatRecordInstruction(s2.record), /targetDate.*короткой причиной в апдейте/);
  assert.match(formatRecordInstruction(rec1.record), /просроченных проектов.*короткой причиной в апдейте/);
});

// ---- 3. End-to-end with worker permissions (only reports/ writable) -----------------------

test("end-to-end with worker permissions: only reports/ is writable; watcher and retire ignore reports/linear-outbox/", (t) => {
  const scratch = makeVerifyDir(t, "ls-worker-perms-");
  const root = path.join(scratch, "root");
  const wt = path.join(scratch, "wt");
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports", "linear-outbox"), { recursive: true });
  fs.mkdirSync(wt, { recursive: true });
  atomicJson(path.join(root, "control.json"), { state: "active" });
  atomicJson(path.join(root, "attempts.json"), { "ACME-30": 1 });
  atomicJson(path.join(root, "workers.json"), {
    "ACME-30": { issue: "ACME-30", attempt: 1, stage: "mono-deliver", worktree: wt, pid: 999991, procStart: "Mon Jan  1 00:00:00 2020", procStartEpoch: 1577836800 },
  });

  const env = envWithoutLinearKey();
  // Lock down <root> to read-only (0o500), keeping ONLY <root>/reports/ and its outbox writable (0o700), matching launch.mjs:193-199!
  fs.chmodSync(root, 0o500);
  t.after(() => { try { fs.chmodSync(root, 0o700); } catch {} });

  const queued = enqueueIssueInReview({ issueKey: "ACME-30", pr: 30, root, repo: "acme/app", nowMs: NOW_MS, env });
  assert.equal(queued.ok, true, queued.warning);
  assert.equal(queued.queued, true);
  assert.equal(fs.existsSync(outboxRecordFile(root, "issue-in-review--ACME-30--pr30")), true);

  // watch-workers --once must NOT treat linear-outbox files as worker reports or phases.
  const watchOnce = spawnSync(process.execPath, [watchScript, "--root", root, "--once"], { env, encoding: "utf8" });
  assert.equal(watchOnce.status, 0, watchOnce.stderr);
  assert.doesNotMatch(watchOnce.stdout, /EVENT:(report|phase|phase-rejected)/);

  // Restore root permissions for orchestrator-owned retire --mode retry -> must NOT move or delete outbox files!
  fs.chmodSync(root, 0o700);
  const ret = spawnSync(process.execPath, [retireScript, "--root", root, "--issue", "ACME-30", "--attempt", "1", "--mode", "retry"], { env, encoding: "utf8" });
  assert.equal(ret.status, 0, ret.stdout + ret.stderr);
  assert.equal(fs.existsSync(outboxRecordFile(root, "issue-in-review--ACME-30--pr30")), true, "retire must not touch pending outbox records");
});

// ---- 4. Corrupted file skipped with warning; unreadable outbox dir errors in pending ------

test("corrupted outbox file is skipped with warning while valid records remain visible, and unreadable dir errors in pending", (t) => {
  const root = makeVerifyDir(t, "ls-corrupt-");
  const env = envWithoutLinearKey();
  const dir = outboxDir(root);
  fs.mkdirSync(dir, { recursive: true });

  enqueueIssueStarted({ issueKey: "ACME-5", attempt: 1, root, sizeForecast: "S", nowMs: NOW_MS, env });
  fs.writeFileSync(path.join(dir, "broken.json"), "{not-valid-json");
  fs.writeFileSync(path.join(dir, "missing-fields.json"), JSON.stringify({ hello: "world" }));
  fs.writeFileSync(path.join(dir, ".tmp-in-flight.json"), "{partial");

  const runCli = (args) => spawnSync(process.execPath, [linearSyncScript, ...args], { env, encoding: "utf8" });
  const pendingRes = runCli(["pending", "--root", root]);
  assert.equal(pendingRes.status, 0, pendingRes.stderr);
  assert.match(pendingRes.stdout, /linear-sync: 1 pending/);
  assert.match(pendingRes.stdout, /issue-started--ACME-5--a1/);
  assert.doesNotMatch(pendingRes.stdout, /[—–]/);
  assert.match(pendingRes.stderr, /skipping corrupted outbox file broken\.json/);
  assert.match(pendingRes.stderr, /skipping corrupted outbox file missing-fields\.json/);
  assert.doesNotMatch(pendingRes.stderr, /\.tmp-in-flight\.json/);

  // Unreadable / non-directory outbox must fail loudly in `pending`, NOT print "0 pending"!
  const badRoot = makeVerifyDir(t, "ls-bad-dir-");
  fs.mkdirSync(path.join(badRoot, "reports"), { recursive: true });
  fs.writeFileSync(outboxDir(badRoot), "not-a-directory");
  const badPending = runCli(["pending", "--root", badRoot]);
  assert.notEqual(badPending.status, 0);
  assert.doesNotMatch(badPending.stdout, /0 pending/);
  assert.match(badPending.stderr, /outbox unreadable/);

  // Write failure on the same bad dir warns only and never throws!
  const warnings = [];
  const failedWrite = enqueueIssueStarted({ issueKey: "ACME-50", attempt: 1, root: badRoot, warn: (m) => warnings.push(m), env });
  assert.equal(failedWrite.ok, false);
  assert.equal(warnings.length, 1);
});

// ---- 5. Root from --preflight / pins + unknown root prints one ready inline instruction ---

test("autoMergePr resolves root from --preflight / pins without --root, and unknown root prints inline instruction without $HOME fallback", async (t) => {
  const scratch = makeVerifyDir(t, "ls-preflight-");
  const root = path.join(scratch, "orch-root");
  const attemptDir = path.join(root, "dispatch", "ACME-88-a1");
  fs.mkdirSync(attemptDir, { recursive: true });
  fs.mkdirSync(outboxDir(root), { recursive: true });

  const head = "e".repeat(40);
  const pinsFile = path.join(attemptDir, "pins.json");
  atomicJson(pinsFile, { root, issue: "ACME-88", attempt: 1 });
  const preflightFile = path.join(scratch, "preflight.json");
  atomicJson(preflightFile, { issue: "ACME-88", head, pins: { file: pinsFile } });

  const io = {
    verifyPreflight: async () => ({ receipt: { head } }),
    readShipSnapshot: async () => ({
      state: "OPEN", isDraft: false, viewer: "owner", head,
      mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
      reviews: [{ id: 1, state: "APPROVED", commit_id: head, submitted_at: NOW_ISO, user: { login: "owner" } }],
      threads: [], botComments: [],
      checks: [{ __typename: "CheckRun", name: "validate", status: "COMPLETED", conclusion: "SUCCESS", head }],
    }),
    gh: () => "",
    ghJson: () => ({
      merge_commit_sha: "f".repeat(40),
      html_url: "https://github.com/acme/app/pull/88",
      head: { ref: "sasha/ACME-88-feature" },
      title: "ACME-88: Ship feature",
    }),
  };

  // Pass preflightFile WITHOUT root!
  const res = await autoMergePr({ repo: "acme/app", pr: 88, head, root: null, preflightFile, judgment: { head } }, io);
  assert.equal(res.merged, true);
  const pending = readPendingOutbox(root);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, "issue-merged--ACME-88--pr88");
  assert.equal(pending[0].pr, 88);

  // Unknown root: resolveOutboxRoot returns null (no ~/.mono-agent-workflow/linear-sync fallback) and prints one ready instruction line!
  const env = envWithoutLinearKey();
  assert.equal(resolveOutboxRoot({ root: null, env }), null);
  const inlineLines = [];
  const inlineRes = enqueueIssueInReview({
    issueKey: "ACME-99", pr: 99, root: null, repo: "acme/app",
    env, printInline: (line) => inlineLines.push(line),
  });
  assert.equal(inlineRes.ok, true);
  assert.equal(inlineRes.queued, false);
  assert.equal(inlineRes.inline, true);
  assert.equal(inlineLines.length, 1);
  assert.match(inlineLines[0], /ревью ACME-99.*PR #99/);
});

// ---- 6. Wired callers: retire --mode cancel and pack-release ------------------------------

test("wired callers: retire --mode cancel uses attempt ID, ignores old attempt, and survives unwritable outbox", (t) => {
  const scratch = makeVerifyDir(t, "ls-retire-");
  const root = path.join(scratch, "root");
  const wt = path.join(scratch, "wt");
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports", "linear-outbox"), { recursive: true });
  fs.mkdirSync(wt, { recursive: true });

  atomicJson(path.join(root, "attempts.json"), { "ACME-71": 2, "ACME-72": 2, "ACME-73": 1 });
  atomicJson(path.join(root, "workers.json"), {
    "ACME-71": { issue: "ACME-71", attempt: 1, stage: "mono-deliver", worktree: wt, pid: 999999, procStart: "Mon Jan  1 00:00:00 2020", procStartEpoch: 1577836800 },
    "ACME-72": { issue: "ACME-72", attempt: 2, stage: "mono-deliver", worktree: wt, pid: 999998, procStart: "Mon Jan  1 00:00:00 2020", procStartEpoch: 1577836800 },
  });

  const env = envWithoutLinearKey();
  const runRetire = (r, issueKey, attemptNum, reason) => spawnSync(
    process.execPath,
    [retireScript, "--root", r, "--issue", issueKey, "--attempt", String(attemptNum), "--mode", "cancel", "--reason", reason],
    { env, encoding: "utf8" },
  );

  assert.equal(runRetire(root, "ACME-71", 1, "Старая").status, 0);
  assert.equal(readPendingOutbox(root).length, 0);

  assert.equal(runRetire(root, "ACME-72", 2, "Отменили фичу").status, 0);
  const pending = readPendingOutbox(root);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, "issue-canceled--ACME-72--a2");
  assert.equal(pending[0].reason, "Отменили фичу");

  // Unwritable outbox must NOT break retire!
  const badRoot = path.join(scratch, "bad-root");
  fs.mkdirSync(path.join(badRoot, "logs"), { recursive: true });
  fs.mkdirSync(path.join(badRoot, "reports"), { recursive: true });
  fs.writeFileSync(outboxDir(badRoot), "not-a-dir");
  atomicJson(path.join(badRoot, "attempts.json"), { "ACME-73": 1 });
  atomicJson(path.join(badRoot, "workers.json"), {
    "ACME-73": { issue: "ACME-73", attempt: 1, stage: "mono-deliver", worktree: wt, pid: 999997, procStart: "Mon Jan  1 00:00:00 2020", procStartEpoch: 1577836800 },
  });
  const badRun = runRetire(badRoot, "ACME-73", 1, "Сбой очереди");
  assert.equal(badRun.status, 0, badRun.stdout + badRun.stderr);
  assert.match(badRun.stderr, /linear-sync: warning:/);
});

test("wired callers: syncPackReleaseToLinear creates one record per version with issues and optional projects", async (t) => {
  const scratch = makeVerifyDir(t, "ls-release-");
  const root = path.join(scratch, "root");
  const repoDir = path.join(scratch, "repo");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const env = envWithoutLinearKey({ GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com" });
  const git = (args) => execFileSync("git", args, { cwd: repoDir, env, encoding: "utf8" });
  git(["init", "-q"]);
  fs.writeFileSync(path.join(repoDir, "CHANGELOG.md"), "# Changelog\n\n## [2.4.0] - 2026-12-23\n\n- Первая (ACME-11)\n- Вторая (ACME-12)\n");
  git(["add", "CHANGELOG.md"]);
  git(["commit", "-q", "-m", "Release 2.4.0"]);

  assert.equal((await syncPackReleaseToLinear({ root, repo: repoDir, tag: "v2.4.0", githubRepo: "acme/app", pushed: false, env })).skipped, true);
  const pushed = await syncPackReleaseToLinear({ root, repo: repoDir, tag: "v2.4.0", githubRepo: "acme/app", projects: ["Mono"], pushed: true, env });
  assert.equal(pushed.queued, true);
  assert.equal(pushed.id, "release-update--2.4.0");
  assert.deepEqual(pushed.record.issues, ["ACME-11", "ACME-12"]);
  assert.deepEqual(pushed.record.projects, ["Mono"]);
  assert.equal((await syncPackReleaseToLinear({ root, repo: repoDir, tag: "v2.4.0", githubRepo: "acme/app", pushed: true, env })).duplicate, true);
});

// ---- 7. Watcher: immediate emit, missed event + hourly awake reminder, 10m batch, 24h rec -

test("watch-workers emits immediately on pending records, reminds once per awake hour if missed, and stops after ack", async (t) => {
  const root = makeWatcherRoot(t, "ls-watch-remind-");
  const clock = writeMutableClockPreload(root, NOW_MS);
  const sleepStart = NOW_MS + 25 * 60_000;
  const sleepEnd = NOW_MS + 55 * 60_000; // 30 min asleep
  const powerLogFile = path.join(root, "pmset.log");
  fs.writeFileSync(
    powerLogFile,
    [
      `${pmsetStamp(sleepStart)} Sleep               \tEntering Sleep state due to 'Idle Sleep'`,
      `${pmsetStamp(sleepEnd)} Wake                \tWake from Normal Sleep`,
    ].join("\n") + "\n",
  );
  const env = envWithoutLinearKey({ MONO_POWER_LOG_FILE: powerLogFile });

  enqueueIssueStarted({ issueKey: "ACME-101", attempt: 1, root, nowMs: NOW_MS, env });
  enqueueIssueInReview({ issueKey: "ACME-101", pr: 5, root, nowMs: NOW_MS, env });

  const child = spawn(
    process.execPath,
    [
      "--import", clock.preloadUrl,
      watchScript,
      "--root", root,
      "--interval-sec", "1",
      "--linear-sync-interval-sec", String(DEFAULT_NOTIFY_INTERVAL_SEC),
      "--linear-sync-remind-sec", String(DEFAULT_REMIND_INTERVAL_SEC),
      "--idle-sec", "360000",
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  t.after(() => { try { child.kill("SIGTERM"); } catch {} });

  // T0: emits 2 pending immediately.
  assert.equal(await waitFor(() => /EVENT:linear-sync 2 pending/.test(stdout)), true, stderr);
  assert.equal((stdout.match(/EVENT:linear-sync/g) ?? []).length, 1);

  // Wall T0 + 70m with 30m sleep = 40 awake min (< 60m) -> no reminder yet.
  clock.setNow(NOW_MS + 70 * 60_000);
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal((stdout.match(/EVENT:linear-sync/g) ?? []).length, 1, "must not remind before 60 awake minutes");

  // Wall T0 + 91m with 30m sleep = 61 awake min (>= 60m) -> reminds once!
  clock.setNow(NOW_MS + 91 * 60_000);
  assert.equal(await waitFor(() => (stdout.match(/EVENT:linear-sync 2 pending/g) ?? []).length === 2), true, `expected hourly reminder; stdout=${stdout} stderr=${stderr}`);

  // Ack both records -> files deleted -> advancing another 65 awake min emits nothing!
  ackOutbox({ root, ids: ["issue-started--ACME-101--a1", "issue-in-review--ACME-101--pr5"], env });
  clock.setNow(NOW_MS + 160 * 60_000);
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal((stdout.match(/EVENT:linear-sync/g) ?? []).length, 2, "no reminder once outbox is empty");
  assert.equal(readEvents(root).events.filter((e) => e.event === "linear-sync").length, 2);

  child.kill("SIGTERM");
  await new Promise((r) => child.once("exit", r));
});

test("watch-workers batches new records under 10-awake-minute throttle and enqueues daily reconcile after 24 awake hours", async (t) => {
  const root = makeWatcherRoot(t, "ls-watch-batch-rec-");
  const clock = writeMutableClockPreload(root, NOW_MS);
  const sleepStart = NOW_MS + 3 * 60_000;
  const sleepEnd = NOW_MS + 13 * 60_000; // 10 min sleep
  const powerLogFile = path.join(root, "pmset.log");
  fs.writeFileSync(
    powerLogFile,
    [
      `${pmsetStamp(sleepStart)} Sleep               \tEntering Sleep state due to 'Idle Sleep'`,
      `${pmsetStamp(sleepEnd)} Wake                \tWake from Normal Sleep`,
    ].join("\n") + "\n",
  );
  const env = envWithoutLinearKey({ MONO_POWER_LOG_FILE: powerLogFile });
  enqueueIssueStarted({ issueKey: "ACME-201", attempt: 1, root, nowMs: NOW_MS, env });

  const child = spawn(
    process.execPath,
    [
      "--import", clock.preloadUrl,
      watchScript,
      "--root", root,
      "--repo", "acme/app",
      "--interval-sec", "1",
      "--linear-sync-interval-sec", String(DEFAULT_NOTIFY_INTERVAL_SEC),
      "--reconcile-interval-sec", String(DEFAULT_RECONCILE_INTERVAL_SEC),
      "--idle-sec", "360000",
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  t.after(() => { try { child.kill("SIGTERM"); } catch {} });

  assert.equal(await waitFor(() => /EVENT:linear-sync 1 pending/.test(stdout)), true, stderr);

  // Add 2 new records during 10-awake-min cooldown; at wall +15m (5 awake min) still throttled; at +21m (11 awake min) batched!
  clock.setNow(NOW_MS + 2 * 60_000);
  enqueueIssueInReview({ issueKey: "ACME-201", pr: 9, root, nowMs: NOW_MS + 2 * 60_000, env });
  enqueueIssueMerged({ issueKey: "ACME-201", pr: 9, root, nowMs: NOW_MS + 2 * 60_000, env });
  clock.setNow(NOW_MS + 15 * 60_000);
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal((stdout.match(/EVENT:linear-sync/g) ?? []).length, 1);

  clock.setNow(NOW_MS + 21 * 60_000);
  assert.equal(await waitFor(() => /EVENT:linear-sync 3 pending/.test(stdout)), true, stderr);

  // Advance to 24h + 15m wall (24h + 5m awake past anchor) -> daily reconcile enqueued and notified!
  clock.setNow(NOW_MS + 86_400_000 + 15 * 60_000);
  assert.equal(await waitFor(() => /EVENT:linear-sync 4 pending/.test(stdout)), true, `expected reconcile + 4 pending; stdout=${stdout} stderr=${stderr}`);
  assert.ok(readPendingOutbox(root).some((r) => r.event === "reconcile" && r.repos?.includes("acme/app")));
  assert.ok(readLinearSyncState(root).lastReconcileAt);

  child.kill("SIGTERM");
  await new Promise((r) => child.once("exit", r));
});

test("isNotifyDue, isRemindDue, and isReconcileDue compute awake intervals accurately", () => {
  const sleep = [{ type: "Sleep", at: NOW_MS + 60_000 }, { type: "Wake", at: NOW_MS + 660_000 }]; // 10 min sleep
  assert.equal(isNotifyDue({ lastEmittedAt: null }, NOW_MS, 600, () => []), true);
  assert.equal(isNotifyDue({ lastEmittedAt: NOW_ISO }, NOW_MS + 15 * 60_000, 600, () => sleep), false);
  assert.equal(isNotifyDue({ lastEmittedAt: NOW_ISO }, NOW_MS + 20 * 60_000, 600, () => sleep), true);

  assert.equal(isRemindDue({ lastEmittedAt: null }, NOW_MS, 3600, () => []), false);
  assert.equal(isRemindDue({ lastEmittedAt: NOW_ISO }, NOW_MS + 65 * 60_000, 3600, () => sleep), false);
  assert.equal(isRemindDue({ lastEmittedAt: NOW_ISO }, NOW_MS + 70 * 60_000, 3600, () => sleep), true);

  assert.equal(isReconcileDue({ reconcileAnchorAt: null, lastReconcileAt: null }, NOW_MS, 86_400, () => []), false);
  assert.equal(isReconcileDue({ reconcileAnchorAt: NOW_ISO }, NOW_MS + 86_400_000, 86_400, () => sleep), false);
  assert.equal(isReconcileDue({ reconcileAnchorAt: NOW_ISO }, NOW_MS + 86_400_000 + 600_000, 86_400, () => sleep), true);

  const formatted = formatPendingOutput([{ id: "issue-started--ACME-1--a1", at: NOW_ISO, date: "23.12.2026", event: "issue-started", issue: "ACME-1" }], "/tmp/root");
  assert.match(formatted, /issue-started--ACME-1--a1/);
});

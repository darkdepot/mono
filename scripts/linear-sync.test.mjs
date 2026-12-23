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
  ackOutbox,
  enqueueIssueCanceled,
  enqueueIssueInReview,
  enqueueIssueMerged,
  enqueueIssueStarted,
  enqueueLinearEvent,
  enqueueReconcile,
  enqueueReleaseUpdate,
  formatPendingOutput,
  formatRecordInstruction,
  isNotifyDue,
  isReconcileDue,
  outboxFile,
  readLinearSyncState,
  readOutbox,
  readPendingOutbox,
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
    try {
      fs.mkdirSync(preferred, { recursive: true });
      return preferred;
    } catch {
      return os.tmpdir();
    }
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
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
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

// ---- 1. Architecture & no-network / no-key guarantees -------------------------------------

test("linear-sync.mjs is compact (<400 lines), has zero network/API-key code, and speed-report drops linear-sync-only exports", () => {
  const src = fs.readFileSync(linearSyncScript, "utf8");
  const lineCount = src.split("\n").length;
  assert.ok(lineCount <= 400, `expected linear-sync.mjs <= 400 lines, got ${lineCount}`);
  assert.doesNotMatch(src, /api\.linear\.app/);
  assert.doesNotMatch(src, /\bLINEAR_API_KEY\b/);
  assert.doesNotMatch(src, /\blinearGraphql\b/);
  assert.doesNotMatch(src, /\bfetch\s*\(/);
  assert.doesNotMatch(src, /\bspawn\s*\(/);
  assert.doesNotMatch(src, /node:http/);

  assert.equal("LINEAR_GRAPHQL_URL" in speedReportModule, false, "LINEAR_GRAPHQL_URL must not be exported");
  assert.equal("formatSafeLinearError" in speedReportModule, false, "formatSafeLinearError must not be exported");
  assert.equal("linearGraphql" in speedReportModule, false, "linearGraphql must not be exported");
  assert.equal(typeof speedReportModule.buildSpeedReport, "function");
  assert.equal(typeof speedReportModule.extractIssueKey, "function");
  assert.equal(typeof speedReportModule.fetchLinearProjectsApi, "function");
});

// ---- 2. Every event creates a record with all local fields --------------------------------

test("every event writer creates an outbox record with all local fields and no LINEAR_API_KEY", (t) => {
  const root = makeVerifyDir(t);
  const env = envWithoutLinearKey();

  const rStart = enqueueIssueStarted({
    issueKey: "acme-1",
    root,
    sizeForecast: "m",
    projectId: "proj-1",
    repo: "acme/app",
    nowMs: NOW_MS,
    env,
  });
  assert.equal(rStart.ok, true);
  assert.equal(rStart.queued, true);
  assert.equal(rStart.id, "issue-started:ACME-1");
  assert.equal(rStart.record.dueDate, "2026-12-25");
  assert.equal(rStart.record.sizeForecast, "M");
  assert.equal(rStart.record.date, "23.12.2026");

  const rReview = enqueueIssueInReview({
    issueKey: "ACME-1",
    root,
    repo: "acme/app",
    pr: 42,
    prUrl: "https://github.com/acme/app/pull/42",
    summary: "Очередь — без ключа",
    nowMs: NOW_MS,
    env,
  });
  assert.equal(rReview.queued, true);
  assert.equal(rReview.id, "issue-in-review:ACME-1");
  assert.equal(rReview.record.pr, 42);
  assert.equal(rReview.record.summary, "Очередь: без ключа");

  const rMerged = enqueueIssueMerged({
    issueKey: "ACME-1",
    root,
    repo: "acme/app",
    pr: 42,
    prUrl: "https://github.com/acme/app/pull/42",
    mergeSha: "a".repeat(40),
    projectId: "proj-1",
    summary: "Очередь работает",
    next: "Тесты",
    nowMs: NOW_MS,
    env,
  });
  assert.equal(rMerged.queued, true);
  assert.equal(rMerged.id, "issue-merged:ACME-1");
  assert.equal(rMerged.record.mergeSha, "a".repeat(40));

  const rCanceled = enqueueIssueCanceled({
    issueKey: "ACME-2",
    reason: "Не актуально — закрыли иначе",
    root,
    nowMs: NOW_MS,
    env,
  });
  assert.equal(rCanceled.queued, true);
  assert.equal(rCanceled.id, "issue-canceled:ACME-2");
  assert.equal(rCanceled.record.reason, "Не актуально: закрыли иначе");

  const rRelease = enqueueReleaseUpdate({
    version: "v1.4.0",
    issues: ["acme-1", "ACME-1", "ACME-3", "invalid"],
    projectId: "proj-prod",
    root,
    repo: "acme/app",
    nowMs: NOW_MS,
    env,
  });
  assert.equal(rRelease.queued, true);
  assert.equal(rRelease.id, "release-update:1.4.0");
  assert.deepEqual(rRelease.record.issues, ["ACME-1", "ACME-3"]);

  const rReconcile = enqueueReconcile({
    root,
    repos: ["acme/app", "acme/app", "acme/web"],
    nowMs: NOW_MS,
    env,
  });
  assert.equal(rReconcile.queued, true);
  assert.equal(rReconcile.id, "reconcile:2026-12-23");
  assert.deepEqual(rReconcile.record.repos, ["acme/app", "acme/web"]);

  // Invalid inputs skip cleanly without writing.
  assert.equal(enqueueIssueStarted({ issueKey: "not-a-key", root, env }).skipped, true);
  assert.equal(enqueueReleaseUpdate({ version: "", root, env }).skipped, true);

  const pending = readPendingOutbox(root);
  assert.equal(pending.length, 6);
  assert.deepEqual(pending.map((r) => r.id), [
    "issue-started:ACME-1",
    "issue-in-review:ACME-1",
    "issue-merged:ACME-1",
    "issue-canceled:ACME-2",
    "release-update:1.4.0",
    "reconcile:2026-12-23",
  ]);
});

// ---- 3. Deduplication by stable event key -------------------------------------------------

test("deduplication prevents duplicate records before and after ack, while allowing next-day reconcile", (t) => {
  const root = makeVerifyDir(t);
  const env = envWithoutLinearKey();

  const first = enqueueIssueMerged({ issueKey: "ACME-10", root, pr: 10, nowMs: NOW_MS, env });
  const second = enqueueIssueMerged({ issueKey: "ACME-10", root, pr: 10, summary: "second", nowMs: NOW_MS + 1000, env });
  assert.equal(first.queued, true);
  assert.equal(second.queued, false);
  assert.equal(second.duplicate, true);
  assert.equal(fs.readFileSync(outboxFile(root), "utf8").trim().split("\n").length, 1);

  // Ack the record, then fire the same event again (e.g. deploy outcome after auto-merge).
  const ackRes = ackOutbox({ root, ids: ["issue-merged:ACME-10"], nowMs: NOW_MS + 2000, env });
  assert.deepEqual(ackRes.acked, ["issue-merged:ACME-10"]);
  assert.equal(ackRes.remainingPending, 0);

  const third = enqueueIssueMerged({ issueKey: "ACME-10", root, nowMs: NOW_MS + 3000, env });
  assert.equal(third.queued, false);
  assert.equal(third.duplicate, true);
  assert.equal(readPendingOutbox(root).length, 0);

  // Reconcile deduplicates on the same day, but creates a fresh entry on the next day.
  const rec1 = enqueueReconcile({ root, nowMs: NOW_MS, env });
  const rec2 = enqueueReconcile({ root, nowMs: NOW_MS + 3600_000, env });
  const recNextDay = enqueueReconcile({ root, nowMs: NOW_MS + 86_400_000, env });
  assert.equal(rec1.queued, true);
  assert.equal(rec2.duplicate, true);
  assert.equal(recNextDay.queued, true);
  assert.equal(recNextDay.id, "reconcile:2026-12-24");

  // Even if two concurrent writers ever appended duplicate lines with the same id + a corrupt line, readOutbox deduplicates cleanly.
  const dupLine = JSON.stringify({ id: "issue-started:ACME-99", at: NOW_ISO, date: "23.12.2026", event: "issue-started", issue: "ACME-99" });
  fs.appendFileSync(outboxFile(root), `${dupLine}\nnot-json\n${dupLine}\n`);
  const pending99 = readPendingOutbox(root, { issue: "ACME-99" });
  assert.equal(pending99.length, 1);
  assert.equal(ackOutbox({ root, ids: ["issue-started:ACME-99"], env }).acked.length, 1);
  assert.equal(readPendingOutbox(root, { issue: "ACME-99" }).length, 0);
});

// ---- 4. CLI pending and ack (including multiple IDs and Russian instructions) -------------

test("CLI pending prints compact Russian instructions without em-dashes and ack handles multiple IDs", (t) => {
  const root = makeVerifyDir(t);
  const env = envWithoutLinearKey();
  const runCli = (args) => spawnSync(process.execPath, [linearSyncScript, ...args], { env, encoding: "utf8" });

  // Empty queue
  const empty = runCli(["pending", "--root", root]);
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /linear-sync: 0 pending/);

  // Enqueue via CLI
  assert.equal(runCli(["issue-started", "--root", root, "--issue", "ACME-5", "--size", "L"]).status, 0);
  assert.equal(runCli(["issue-in-review", "--root", root, "--issue", "ACME-5", "--pr", "15"]).status, 0);
  assert.equal(runCli(["issue-merged", "--root", root, "--issue", "ACME-5", "--pr", "15"]).status, 0);
  assert.equal(runCli(["issue-canceled", "--root", root, "--issue", "ACME-6", "--reason", "Дубль"]).status, 0);
  assert.equal(runCli(["release-update", "--root", root, "--version", "0.81.0", "--issues", "ACME-5,ACME-6"]).status, 0);
  assert.equal(runCli(["reconcile", "--root", root, "--repo", "acme/app"]).status, 0);

  const pendingOut = runCli(["pending", "--root", root]);
  assert.equal(pendingOut.status, 0, pendingOut.stderr);
  assert.match(pendingOut.stdout, /linear-sync: 6 pending/);
  assert.doesNotMatch(pendingOut.stdout, /[—–]/, "instructions must not use long dashes");
  assert.match(pendingOut.stdout, /закрытую не возвращай/);
  assert.match(pendingOut.stdout, /среди состояний типа started/);
  assert.match(pendingOut.stdout, /Backlog\/Paused\/Canceled/);
  assert.match(pendingOut.stdout, /нет ли уже апдейта/);
  assert.match(pendingOut.stdout, /templates\/project-update\.md/);

  // --issue filter and --json output
  const filtered = JSON.parse(runCli(["pending", "--root", root, "--issue", "ACME-6", "--json"]).stdout);
  assert.equal(filtered.count, 2); // issue-canceled:ACME-6 + release-update containing ACME-6
  assert.ok(filtered.pending.every((item) => typeof item.instruction === "string" && item.instruction.length > 0));

  // Multi-ID ack: repeated --id, comma-separated --id, space-separated --id
  const ack1 = JSON.parse(runCli([
    "ack", "--root", root,
    "--id", "issue-started:ACME-5",
    "--id", "issue-in-review:ACME-5,issue-merged:ACME-5",
  ]).stdout);
  assert.equal(ack1.ok, true);
  assert.equal(ack1.acked.length, 3);
  assert.equal(ack1.remainingPending, 3);

  const todayId = stableEventId({ event: "reconcile", dateIso: new Date().toISOString().slice(0, 10) });
  const ack2 = JSON.parse(runCli([
    "ack", "--root", root,
    "--id", "issue-canceled:ACME-6", "release-update:0.81.0", todayId, "issue-started:ACME-5", "missing:1",
  ]).stdout);
  assert.equal(ack2.acked.length, 3);
  assert.deepEqual(ack2.alreadyAcked, ["issue-started:ACME-5"]);
  assert.deepEqual(ack2.notFound, ["missing:1"]);
  assert.equal(ack2.remainingPending, 0);
  assert.match(runCli(["pending", "--root", root]).stdout, /linear-sync: 0 pending/);
});

// ---- 5. Write failures warn only and never break callers ----------------------------------

test("outbox write failure warns only and never throws or blocks primary operations", async (t) => {
  const root = makeVerifyDir(t);
  // Make <root>/linear-outbox.jsonl a directory so append/read fails with EISDIR.
  fs.mkdirSync(outboxFile(root), { recursive: true });
  const warnings = [];
  const res = enqueueIssueStarted({
    issueKey: "ACME-50",
    root,
    warn: (msg) => warnings.push(msg),
    env: envWithoutLinearKey(),
  });
  assert.equal(res.ok, false);
  assert.equal(res.queued, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /outbox write failed/);

  // autoMergePr still succeeds even when outbox write fails!
  const head = "c".repeat(40);
  const merged = await autoMergePr(
    { repo: "acme/app", pr: 77, head, root, issue: "ACME-77", judgment: { head } },
    {
      readShipSnapshot: async () => ({
        state: "OPEN",
        isDraft: false,
        viewer: "owner",
        head,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviews: [{ id: 1, state: "APPROVED", commit_id: head, submitted_at: NOW_ISO, user: { login: "owner" } }],
        threads: [],
        botComments: [],
        checks: [{ __typename: "CheckRun", name: "validate", status: "COMPLETED", conclusion: "SUCCESS", head }],
      }),
      gh: () => "",
      ghJson: () => ({
        merge_commit_sha: "d".repeat(40),
        html_url: "https://github.com/acme/app/pull/77",
        head: { ref: "sasha/ACME-77-test" },
        title: "ACME-77: Merge test",
      }),
    },
  );
  assert.equal(merged.merged, true);
});

// ---- 6. Wired caller integrations (auto-merge, retire, pack-release) ----------------------

test("wired callers: autoMergePr enqueues issue-merged with PR metadata and no API key", async (t) => {
  const root = makeVerifyDir(t);
  const head = "e".repeat(40);
  const res = await autoMergePr(
    { repo: "acme/app", pr: 88, head, root, issue: null, judgment: { head } },
    {
      readShipSnapshot: async () => ({
        state: "OPEN",
        isDraft: false,
        viewer: "owner",
        head,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviews: [{ id: 1, state: "APPROVED", commit_id: head, submitted_at: NOW_ISO, user: { login: "owner" } }],
        threads: [],
        botComments: [],
        checks: [{ __typename: "CheckRun", name: "validate", status: "COMPLETED", conclusion: "SUCCESS", head }],
      }),
      gh: () => "",
      ghJson: () => ({
        merge_commit_sha: "f".repeat(40),
        html_url: "https://github.com/acme/app/pull/88",
        head: { ref: "sasha/ACME-88-feature" },
        title: "ACME-88: Ship feature",
      }),
    },
  );
  assert.equal(res.merged, true);
  const pending = readPendingOutbox(root);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, "issue-merged:ACME-88");
  assert.equal(pending[0].pr, 88);
  assert.equal(pending[0].mergeSha, "f".repeat(40));
  assert.equal(pending[0].repo, "acme/app");
});

test("wired callers: retire --mode cancel enqueues issue-canceled only for current attempt and survives outbox errors", async (t) => {
  const scratch = makeVerifyDir(t, "ls-retire-");
  const root = path.join(scratch, "root");
  const wt = path.join(scratch, "wt");
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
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

  // Old attempt a1 while attempts.json has a2 -> must NOT enqueue cancel.
  const oldRun = runRetire(root, "ACME-71", 1, "Старая попытка");
  assert.equal(oldRun.status, 0, oldRun.stdout + oldRun.stderr);
  assert.equal(readPendingOutbox(root).length, 0);

  // Current attempt a2 -> enqueues issue-canceled:ACME-72 with reason; repeat deduplicates.
  const curRun = runRetire(root, "ACME-72", 2, "Отменили фичу");
  assert.equal(curRun.status, 0, curRun.stdout + curRun.stderr);
  const pending = readPendingOutbox(root);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, "issue-canceled:ACME-72");
  assert.equal(pending[0].reason, "Отменили фичу");

  const dupRun = runRetire(root, "ACME-72", 2, "Отменили фичу");
  assert.equal(dupRun.status, 0, dupRun.stdout + dupRun.stderr);
  assert.equal(readPendingOutbox(root).length, 1);

  // Unwritable outbox must NOT break retire!
  const badRoot = path.join(scratch, "bad-root");
  fs.mkdirSync(path.join(badRoot, "logs"), { recursive: true });
  fs.mkdirSync(path.join(badRoot, "reports"), { recursive: true });
  fs.mkdirSync(outboxFile(badRoot), { recursive: true });
  atomicJson(path.join(badRoot, "attempts.json"), { "ACME-73": 1 });
  atomicJson(path.join(badRoot, "workers.json"), {
    "ACME-73": { issue: "ACME-73", attempt: 1, stage: "mono-deliver", worktree: wt, pid: 999997, procStart: "Mon Jan  1 00:00:00 2020", procStartEpoch: 1577836800 },
  });
  const badRun = runRetire(badRoot, "ACME-73", 1, "Сбой очереди");
  assert.equal(badRun.status, 0, badRun.stdout + badRun.stderr);
  assert.match(badRun.stderr, /linear-sync: warning:/);
});

test("wired callers: syncPackReleaseToLinear queues release-update when pushed, skips --no-push, and deduplicates", async (t) => {
  const scratch = makeVerifyDir(t, "ls-release-");
  const root = path.join(scratch, "root");
  const repoDir = path.join(scratch, "repo");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const env = envWithoutLinearKey({ GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com" });
  const git = (args) => execFileSync("git", args, { cwd: repoDir, env, encoding: "utf8" });
  git(["init", "-q"]);
  fs.writeFileSync(
    path.join(repoDir, "CHANGELOG.md"),
    "# Changelog\n\n## [2.4.0] - 2026-12-23\n\n- Первая задача (ACME-11)\n- Вторая задача (ACME-12)\n",
  );
  git(["add", "CHANGELOG.md"]);
  git(["commit", "-q", "-m", "Release 2.4.0"]);

  const skipped = await syncPackReleaseToLinear({ root, repo: repoDir, tag: "v2.4.0", githubRepo: "acme/app", pushed: false, env });
  assert.equal(skipped.skipped, true);
  assert.equal(readPendingOutbox(root).length, 0);

  const pushed = await syncPackReleaseToLinear({ root, repo: repoDir, tag: "v2.4.0", githubRepo: "acme/app", pushed: true, env });
  assert.equal(pushed.queued, true);
  assert.equal(pushed.id, "release-update:2.4.0");
  assert.deepEqual(pushed.record.issues, ["ACME-11", "ACME-12"]);

  const dup = await syncPackReleaseToLinear({ root, repo: repoDir, tag: "v2.4.0", githubRepo: "acme/app", pushed: true, env });
  assert.equal(dup.duplicate, true);
  assert.equal(readPendingOutbox(root).length, 1);
});

// ---- 7. Watcher EVENT:linear-sync batching, non-repeat, 10m awake throttle, 24h reconcile -

test("watch-workers emits EVENT:linear-sync once per batch, never repeats shown records, and honors restart state", async (t) => {
  const root = makeWatcherRoot(t, "ls-watch-once-");
  const env = envWithoutLinearKey();

  enqueueIssueStarted({ issueKey: "ACME-101", root, nowMs: NOW_MS, env });
  enqueueIssueInReview({ issueKey: "ACME-101", root, pr: 5, nowMs: NOW_MS, env });

  const startWatcher = () => {
    const child = spawn(
      process.execPath,
      [watchScript, "--root", root, "--interval-sec", "1", "--linear-sync-interval-sec", "1", "--idle-sec", "3600"],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    t.after(() => { try { child.kill("SIGTERM"); } catch {} });
    return {
      child,
      getStdout: () => stdout,
      getStderr: () => stderr,
      stop: async () => {
        child.kill("SIGTERM");
        await new Promise((r) => child.once("exit", r));
      },
    };
  };

  const w1 = startWatcher();
  const emitted = await waitFor(() => /EVENT:linear-sync 2 pending/.test(w1.getStdout()));
  assert.equal(emitted, true, `expected EVENT:linear-sync 2 pending; stdout=${w1.getStdout()} stderr=${w1.getStderr()}`);

  // Let at least 2 more watcher scans run after the 1s notify interval -> must NOT repeat for already-shown records!
  await new Promise((r) => setTimeout(r, 2300));
  await w1.stop();

  const matches1 = w1.getStdout().match(/EVENT:linear-sync/g) ?? [];
  assert.equal(matches1.length, 1, `expected single emit for shown records, got ${matches1.length}:\n${w1.getStdout()}`);
  const evs1 = readEvents(root).events.filter((e) => e.event === "linear-sync");
  assert.equal(evs1.length, 1);
  assert.equal(evs1[0].line.endsWith("EVENT:linear-sync 2 pending"), true);

  // Restart watcher with the same un-acked records -> still must NOT repeat!
  const w2 = startWatcher();
  await new Promise((r) => setTimeout(r, 1500));
  await w2.stop();
  assert.equal((w2.getStdout().match(/EVENT:linear-sync/g) ?? []).length, 0, `restarted watcher must not re-emit shown records:\n${w2.getStdout()}`);
});

test("watch-workers batches new records under 10-awake-minute throttle and excludes Mac sleep", async (t) => {
  const root = makeWatcherRoot(t, "ls-watch-throttle-");
  const clock = writeMutableClockPreload(root, NOW_MS);
  const powerLogFile = path.join(root, "pmset.log");
  // Sleep from T0+3m to T0+13m (10 minutes asleep).
  const sleepStart = NOW_MS + 3 * 60_000;
  const sleepEnd = NOW_MS + 13 * 60_000;
  fs.writeFileSync(
    powerLogFile,
    [
      `${pmsetStamp(sleepStart)} Sleep               \tEntering Sleep state due to 'Idle Sleep'`,
      `${pmsetStamp(sleepEnd)} Wake                \tWake from Normal Sleep`,
    ].join("\n") + "\n",
  );

  const env = envWithoutLinearKey({ MONO_POWER_LOG_FILE: powerLogFile });
  enqueueIssueStarted({ issueKey: "ACME-201", root, nowMs: NOW_MS, env });

  const child = spawn(
    process.execPath,
    [
      "--import", clock.preloadUrl,
      watchScript,
      "--root", root,
      "--interval-sec", "1",
      "--linear-sync-interval-sec", String(DEFAULT_NOTIFY_INTERVAL_SEC),
      "--idle-sec", "36000",
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  t.after(() => { try { child.kill("SIGTERM"); } catch {} });

  // T0: emits 1 pending immediately.
  assert.equal(await waitFor(() => /EVENT:linear-sync 1 pending/.test(stdout)), true, stderr);

  // T0 + 2m: enqueue 2 new records during cooldown.
  clock.setNow(NOW_MS + 2 * 60_000);
  enqueueIssueInReview({ issueKey: "ACME-201", root, pr: 9, nowMs: NOW_MS + 2 * 60_000, env });
  enqueueIssueMerged({ issueKey: "ACME-201", root, pr: 9, nowMs: NOW_MS + 2 * 60_000, env });
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal((stdout.match(/EVENT:linear-sync/g) ?? []).length, 1, "must stay throttled at 2 awake minutes");

  // T0 + 15m wall time, with 10m sleep -> only 5 awake minutes elapsed (< 10 awake min) -> still throttled!
  clock.setNow(NOW_MS + 15 * 60_000);
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal((stdout.match(/EVENT:linear-sync/g) ?? []).length, 1, "must stay throttled during sleep-adjusted 5 awake minutes");

  // T0 + 21m wall time, with 10m sleep -> 11 awake minutes elapsed (>= 10 awake min) -> emits ONE batched event for all 3 pending!
  clock.setNow(NOW_MS + 21 * 60_000);
  assert.equal(await waitFor(() => /EVENT:linear-sync 3 pending/.test(stdout)), true, `expected batched 3 pending; stdout=${stdout} stderr=${stderr}`);
  assert.equal((stdout.match(/EVENT:linear-sync/g) ?? []).length, 2);

  child.kill("SIGTERM");
  await new Promise((r) => child.once("exit", r));
});

test("watch-workers enqueues daily reconcile after 24 awake hours (excluding sleep) and notifies", async (t) => {
  const root = makeWatcherRoot(t, "ls-watch-reconcile-");
  const anchorMs = NOW_MS;
  const sleepStart = anchorMs + 2 * 3600_000;
  const sleepEnd = anchorMs + 5 * 3600_000; // 3 hours asleep
  const powerLogFile = path.join(root, "pmset.log");
  fs.writeFileSync(
    powerLogFile,
    [
      `${pmsetStamp(sleepStart)} Sleep               \tEntering Sleep state due to 'Idle Sleep'`,
      `${pmsetStamp(sleepEnd)} Wake                \tWake from Normal Sleep`,
    ].join("\n") + "\n",
  );
  // Seed anchor 25 wall hours before current clock -> only 22 awake hours elapsed.
  writeLinearSyncState(root, { reconcileAnchorAt: new Date(anchorMs).toISOString(), lastReconcileAt: null, lastEmittedAt: null, emittedIds: [] });

  const clock = writeMutableClockPreload(root, anchorMs + 25 * 3600_000);
  const env = envWithoutLinearKey({ MONO_POWER_LOG_FILE: powerLogFile });

  const child = spawn(
    process.execPath,
    [
      "--import", clock.preloadUrl,
      watchScript,
      "--root", root,
      "--repo", "acme/app",
      "--interval-sec", "1",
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

  // At 25 wall hours / 22 awake hours -> reconcile must NOT fire yet.
  await new Promise((r) => setTimeout(r, 1400));
  assert.equal(readPendingOutbox(root).length, 0, "must not enqueue reconcile before 24 awake hours");
  assert.equal((stdout.match(/EVENT:linear-sync/g) ?? []).length, 0);

  // Advance to 28 wall hours / 25 awake hours -> reconcile enqueues and emits EVENT:linear-sync 1 pending!
  clock.setNow(anchorMs + 28 * 3600_000);
  assert.equal(await waitFor(() => /EVENT:linear-sync 1 pending/.test(stdout)), true, `expected reconcile notify; stdout=${stdout} stderr=${stderr}`);

  const pending = readPendingOutbox(root);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].event, "reconcile");
  assert.deepEqual(pending[0].repos, ["acme/app"]);
  assert.ok(readLinearSyncState(root).lastReconcileAt, "lastReconcileAt should be recorded");

  child.kill("SIGTERM");
  await new Promise((r) => child.once("exit", r));
});

test("isNotifyDue and isReconcileDue compute awake-time intervals accurately", () => {
  const sleep = [{ type: "Sleep", at: NOW_MS + 60_000 }, { type: "Wake", at: NOW_MS + 660_000 }]; // 10 min sleep
  assert.equal(isNotifyDue({ lastEmittedAt: null }, NOW_MS, 600, () => []), true);
  assert.equal(isNotifyDue({ lastEmittedAt: NOW_ISO }, NOW_MS + 15 * 60_000, 600, () => sleep), false);
  assert.equal(isNotifyDue({ lastEmittedAt: NOW_ISO }, NOW_MS + 20 * 60_000, 600, () => sleep), true);

  assert.equal(isReconcileDue({ reconcileAnchorAt: null, lastReconcileAt: null }, NOW_MS, 86_400, () => []), false);
  assert.equal(isReconcileDue({ reconcileAnchorAt: NOW_ISO }, NOW_MS + 86_400_000, 86_400, () => sleep), false);
  assert.equal(isReconcileDue({ reconcileAnchorAt: NOW_ISO }, NOW_MS + 86_400_000 + 600_000, 86_400, () => sleep), true);

  // Format check sanity
  const formatted = formatPendingOutput([{ id: "issue-started:ACME-1", at: NOW_ISO, date: "23.12.2026", event: "issue-started", issue: "ACME-1" }], "/tmp/root");
  assert.match(formatted, /issue-started:ACME-1/);
  assert.match(formatRecordInstruction({ event: "reconcile", repos: ["acme/app"] }), /суточная сверка/);
});

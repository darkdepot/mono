import './test-fixtures/orphan-guard.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { atomicJson, processStart } from "./runtime.mjs";
import {
  parsePmsetLog,
  parsePmsetBatt,
  parseKernelTimevalList,
  sleepDuration,
  awakeWindow,
  sleepEpisodes,
  readPmsetLog,
  detectSleep,
  detectClockJump,
  powerEvents,
  resetPowerEventsCache,
  createAwakeDeadlineChecker,
  createPowerEventCache,
  FAILED_POWER_REFRESH_MS,
  OPEN_SLEEP_REFRESH_MS,
  KERNEL_SLEEP_MARGIN_MS,
  batteryStatus,
} from "./qa-sleep.mjs";
import { openWait, readEvents, readWaits } from "./orchestrator/wait.mjs";

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const watchScript = path.join(checkout, "scripts", "watch-workers.mjs");

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-849-"));
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  atomicJson(path.join(root, "control.json"), { state: "active" });
  atomicJson(path.join(root, "workers.json"), {});
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function pmsetTimestampUtc(ms) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

function writeJsonl(file, events, mtimeMs) {
  fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join("\n") + "\n");
  const date = new Date(mtimeMs);
  fs.utimesSync(file, date, date);
}

function watchOnce(root, envExtra = {}) {
  const res = spawnSync(process.execPath, [watchScript, "--root", root, "--once"], {
    cwd: checkout,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, ...envExtra },
  });
  assert.equal(res.status, 0, `watch-workers failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
  return res.stdout;
}

test("MONO-849: parsePmsetBatt, sleepEpisodes, and backward-compatible qa-sleep exports", () => {
  assert.deepEqual(
    parsePmsetBatt("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining present: true\n"),
    { source: "AC Power", percent: 100, state: "charged", onAc: true, charging: true, text: "100%, AC Power, charged" },
  );
  assert.deepEqual(
    parsePmsetBatt("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t72%; discharging; 4:10 remaining present: true\n"),
    { source: "Battery Power", percent: 72, state: "discharging", onAc: false, charging: false, text: "72%, Battery Power, discharging" },
  );
  assert.deepEqual(
    parsePmsetBatt("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t45%; charging; 1:10 remaining present: true\n"),
    { source: "AC Power", percent: 45, state: "charging", onAc: true, charging: true, text: "45%, AC Power, charging" },
  );
  assert.deepEqual(
    parsePmsetBatt("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t80%; AC attached; not charging present: true\n"),
    { source: "AC Power", percent: 80, state: "AC attached; not charging", onAc: true, charging: false, text: "80%, AC Power, AC attached; not charging" },
  );
  assert.deepEqual(
    parsePmsetBatt("Now drawing from 'AC Power'\n"),
    { source: "AC Power", percent: null, state: null, onAc: true, charging: true, text: "AC Power" },
  );
  assert.equal(parsePmsetBatt(""), null);

  // DarkWake inside an 8-hour sleep stays one episode; existing qa-sleep APIs preserve behavior.
  const journal = [
    "2026-12-01 10:00:00 +0000 Sleep               \tEntering Sleep state due to 'Clamshell Sleep':TCPKeepAlive=active Using AC (Charge:100%)",
    "2026-12-01 13:00:00 +0000 DarkWake            \tDarkWake from Deep Idle [CDNP] : due to rtc/Maintenance Using AC (Charge:100%)",
    "2026-12-01 13:01:00 +0000 Sleep               \tEntering Sleep state due to 'Maintenance Sleep':TCPKeepAlive=active Using AC (Charge:100%)",
    "2026-12-01 18:00:00 +0000 Wake                \tWake from Deep Idle [CDNVA] : due to UserActivity Using AC (Charge:100%)",
  ].join("\n");
  const events = parsePmsetLog(journal);
  const episodes = sleepEpisodes(events);
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].durationMs, 8 * 3600 * 1000);
  assert.equal(episodes[0].reason, "Clamshell Sleep");
  assert.equal(episodes[0].darkWakes, 1);
  assert.equal(episodes[0].wakeType, "Wake");

  const start = Date.parse("2026-12-01T09:59:00Z");
  const end = Date.parse("2026-12-01T18:01:00Z");
  assert.equal(sleepDuration(events, start, end), 8 * 3600 * 1000);
  assert.equal(awakeWindow(start, end, events).ms, 120_000);
  assert.deepEqual(detectSleep({ journal, from: start, to: end }), {
    sleep: true,
    source: "pmset",
    at: "2026-12-01T10:00:00.000Z",
    reason: "Clamshell Sleep",
  });
});

test("MONO-849: 8-hour sleep with DarkWake, one crashed worker, one finished worker, and one live worker emits one EVENT:wake without shifting deadlines or burning attempts", t => {
  const root = makeRoot(t);
  const now = Date.now();
  const wakeAt = now - 10_000;
  const sleepAt = wakeAt - 8 * 3600 * 1000;
  const darkWakeAt = sleepAt + 3 * 3600 * 1000;
  const darkSleepAt = darkWakeAt + 60_000;
  const beforeSleep = sleepAt - 30_000;

  const powerLog = path.join(root, "pmset.log");
  fs.writeFileSync(powerLog, [
    `${pmsetTimestampUtc(sleepAt)} Sleep               \tEntering Sleep state due to 'Clamshell Sleep':TCPKeepAlive=active Using Batt (Charge:80%)`,
    `${pmsetTimestampUtc(darkWakeAt)} DarkWake            \tDarkWake from Deep Idle [CDNP] : due to rtc/Maintenance Using Batt (Charge:76%)`,
    `${pmsetTimestampUtc(darkSleepAt)} Sleep               \tEntering Sleep state due to 'Maintenance Sleep':TCPKeepAlive=active Using Batt (Charge:76%)`,
    `${pmsetTimestampUtc(wakeAt)} Wake                \tWake from Deep Idle [CDNVA] : due to UserActivity Using Batt (Charge:72%)`,
  ].join("\n") + "\n");
  const battFile = path.join(root, "batt.txt");
  fs.writeFileSync(battFile, "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t72%; discharging; 4:10 remaining present: true\n");

  const identity = { packVersion: "test", sourceCommit: "a".repeat(40), surfaceRevision: 4 };
  const worktree = path.join(root, "repo");
  fs.mkdirSync(worktree, { recursive: true });

  // 1. Crashed worker: dead PID, truncated turn, no report.
  const crashLog = path.join(root, "logs", "MONO-901-mono-deliver-a1.jsonl");
  writeJsonl(crashLog, [
    { type: "thread.started", thread_id: "t-crash" },
    { type: "turn.started" },
  ], beforeSleep);

  // 2. Finished worker: completed turn + fresh report (must NOT appear in failed).
  const doneLog = path.join(root, "logs", "MONO-902-mono-deliver-a1.jsonl");
  writeJsonl(doneLog, [
    { type: "thread.started", thread_id: "t-done" },
    { type: "turn.started" },
    { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } },
  ], beforeSleep);
  const doneReport = path.join(root, "reports", "MONO-902-mono-deliver.json");
  atomicJson(doneReport, {
    ...identity, issue: "MONO-902", stage: "mono-deliver", attempt: 1,
    status: "green", phase_result: "green", head: "b".repeat(40),
  });
  const freshReportTime = new Date(Math.ceil(fs.statSync(doneLog).birthtimeMs) + 5);
  fs.utimesSync(doneReport, freshReportTime, freshReportTime);

  // 3. Alive worker: live PID, last activity 30s before 8h sleep -> awake age is 40s < stallSec (120s).
  const aliveLog = path.join(root, "logs", "MONO-903-mono-deliver-a1.jsonl");
  writeJsonl(aliveLog, [
    { type: "thread.started", thread_id: "t-alive" },
    { type: "turn.started" },
  ], beforeSleep);

  atomicJson(path.join(root, "workers.json"), {
    "MONO-901": {
      issue: "MONO-901", stage: "mono-deliver", transport: "codex-cli", attempt: 1,
      ...identity, pid: 999_999_981, procStart: "dead-start", thread_id: "t-crash",
      worktree, log: crashLog, spawned_at: new Date(beforeSleep - 30_000).toISOString(),
    },
    "MONO-902": {
      issue: "MONO-902", stage: "mono-deliver", transport: "codex-cli", attempt: 1,
      ...identity, pid: 999_999_982, procStart: "done-start", thread_id: "t-done",
      worktree, log: doneLog, spawned_at: new Date(beforeSleep - 30_000).toISOString(),
    },
    "MONO-903": {
      issue: "MONO-903", stage: "mono-deliver", transport: "codex-cli", attempt: 1,
      ...identity, pid: process.pid, procStart: processStart(process.pid), thread_id: "t-alive",
      worktree, log: aliveLog, spawned_at: new Date(beforeSleep - 30_000).toISOString(),
    },
  });

  const env = { MONO_POWER_LOG_FILE: powerLog, MONO_BATTERY_FILE: battFile };
  const out = watchOnce(root, env);
  const wakeLines = out.split("\n").filter(line => line.includes("EVENT:wake "));
  assert.equal(wakeLines.length, 1, `expected exactly one EVENT:wake:\n${out}`);
  assert.match(wakeLines[0], /8h0m, darkWake=1/);
  assert.match(wakeLines[0], /reason=Clamshell Sleep/);
  assert.match(wakeLines[0], /battery=72%, Battery Power, discharging/);
  assert.match(wakeLines[0], /failed=MONO-901\b/);
  assert.doesNotMatch(wakeLines[0], /MONO-902|MONO-903/);
  // Deadlines and progress are not shifted by sleep, and no duplicate EVENT:dead or death attempt is recorded.
  assert.doesNotMatch(out, /EVENT:deadline MONO-903\b/, `sleep must not trigger deadline on live worker:\n${out}`);
  assert.doesNotMatch(out, /EVENT:long-command MONO-903\b/, `sleep must not count as 60m hang:\n${out}`);
  assert.doesNotMatch(out, /EVENT:dead MONO-90[123]\b/, `no duplicate dead event alongside wake:\n${out}`);
  assert.equal(fs.existsSync(path.join(root, "worker-deaths.json")), false, "sleep crash summary must not spend death attempts");

  // Second scan after restart must NOT emit a duplicate EVENT:wake for the same sleep episode.
  const out2 = watchOnce(root, env);
  assert.doesNotMatch(out2, /EVENT:wake\b/, `wake must not duplicate across watcher restarts:\n${out2}`);
  assert.equal(readEvents(root, { since: 0 }).events.filter(e => e.event === "wake").length, 1);
});

test("MONO-849: 01.12.2026 case (lid closed at 100% AC Power, nothing crashed) emits one EVENT:wake with failed=none", t => {
  const root = makeRoot(t);
  const now = Date.now();
  const wakeAt = now - 5_000;
  const sleepAt = wakeAt - 45 * 60 * 1000;
  const beforeSleep = sleepAt - 20_000;

  const powerLog = path.join(root, "pmset-0112.log");
  fs.writeFileSync(powerLog, [
    `${pmsetTimestampUtc(sleepAt)} Sleep               \tEntering Sleep state due to 'Clamshell Sleep':TCPKeepAlive=active Using AC (Charge:100%)`,
    `${pmsetTimestampUtc(wakeAt)} Wake                \tWake from Deep Idle [CDNVA] : due to UserActivity Using AC (Charge:100%)`,
  ].join("\n") + "\n");
  const battFile = path.join(root, "batt-100.txt");
  fs.writeFileSync(battFile, "Now drawing from 'AC Power'\n -InternalBattery-0 (id=23265379)\t100%; charged; 0:00 remaining present: true\n");

  const log = path.join(root, "logs", "ZENI-1-mono-deliver-a1.jsonl");
  writeJsonl(log, [
    { type: "thread.started", thread_id: "t-zeni" },
    { type: "turn.started" },
  ], beforeSleep);
  atomicJson(path.join(root, "workers.json"), {
    "ZENI-1": {
      issue: "ZENI-1", stage: "mono-deliver", transport: "codex-cli", attempt: 1,
      pid: process.pid, procStart: processStart(process.pid), thread_id: "t-zeni",
      log, spawned_at: new Date(beforeSleep - 10_000).toISOString(),
    },
  });

  const out = watchOnce(root, { MONO_POWER_LOG_FILE: powerLog, MONO_BATTERY_FILE: battFile });
  const wakeLines = out.split("\n").filter(line => line.includes("EVENT:wake "));
  assert.equal(wakeLines.length, 1, out);
  assert.match(wakeLines[0], /45m/);
  assert.match(wakeLines[0], /reason=Clamshell Sleep/);
  assert.match(wakeLines[0], /battery=100%, AC Power, charged/);
  assert.match(wakeLines[0], /failed=none\b/);
  assert.doesNotMatch(out, /EVENT:(deadline|dead|long-command)/, out);
});

test("MONO-849: sleep mid-wait does not advance wait deadline, emits one EVENT:wake for open wait, and sleep without work emits nothing", t => {
  const root = makeRoot(t);
  const now = Date.now();
  const wakeAt = now - 10_000;
  const sleepAt = wakeAt - 2 * 3600 * 1000;
  const openedAt = sleepAt - 300_000; // 5m awake before 2h sleep -> 5m10s awake total < 10m timeoutSec

  const powerLog = path.join(root, "pmset-wait.log");
  fs.writeFileSync(powerLog, [
    `${pmsetTimestampUtc(sleepAt)} Sleep               \tEntering Sleep state due to 'Idle Sleep':TCPKeepAlive=active Using AC (Charge:100%)`,
    `${pmsetTimestampUtc(wakeAt)} Wake                \tWake from Deep Idle [CDNVA] : due to UserActivity Using AC (Charge:100%)`,
  ].join("\n") + "\n");
  const battFile = path.join(root, "batt.txt");
  fs.writeFileSync(battFile, "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining present: true\n");
  const env = { MONO_POWER_LOG_FILE: powerLog, MONO_BATTERY_FILE: battFile };

  // 1. No work in flight (empty workers.json and no open waits) -> NO EVENT:wake.
  const emptyOut = watchOnce(root, env);
  assert.doesNotMatch(emptyOut, /EVENT:wake\b/, `sleep without work in flight must not emit wake:\n${emptyOut}`);

  // 2. Open wait spanning the 2-hour sleep -> wait stays open without deadline, emits one EVENT:wake.
  openWait({ root, kind: "ci", id: "ci-sleep", timeoutSec: 600, nowMs: openedAt });
  const out = watchOnce(root, env);
  assert.match(out, /EVENT:wake - .*2h0m.*reason=Idle Sleep.*failed=none/, out);
  assert.doesNotMatch(out, /EVENT:deadline ci-sleep\b/, `2h sleep must not advance 10m wait deadline:\n${out}`);
  assert.equal(readWaits(root)["ci-sleep"]?.status, "open");
  assert.equal(readWaits(root)["ci-sleep"]?.deadlineEmittedAt, null);

  // 3. Sleep that ended BEFORE work started must NOT emit EVENT:wake.
  const root2 = makeRoot(t);
  openWait({ root: root2, kind: "ci", id: "ci-after-wake", timeoutSec: 600, nowMs: now - 1_000 });
  const afterOut = watchOnce(root2, env);
  assert.doesNotMatch(afterOut, /EVENT:wake\b/, `sleep prior to work start must not emit wake:\n${afterOut}`);
});

test("MONO-849: live macOS pmset -g log and pmset -g batt smoke check", { skip: process.platform !== "darwin" }, () => {
  // Without the watcher's 10 s limit: on a busy Mac the log alone can take longer.
  const events = powerEvents({ readLog: () => readPmsetLog() });
  assert.ok(Array.isArray(events), "darwin powerEvents() must parse pmset -g log");
  const now = Date.now();
  const weekAgo = now - 7 * 24 * 3600 * 1000;
  const episodes = sleepEpisodes(events, weekAgo, now);
  for (const ep of episodes) {
    assert.ok(ep.wakeAt >= ep.sleepAt, "wakeAt must be >= sleepAt");
    assert.ok(ep.wakeAt >= weekAgo && ep.wakeAt <= now);
  }
  const batt = batteryStatus();
  assert.ok(batt !== null && typeof batt.text === "string" && batt.text.length > 0, "darwin batteryStatus() must parse pmset -g batt");
});

test("MONO-1119: parseKernelTimevalList, detectClockJump, powerEvents cache reuse, and createAwakeDeadlineChecker prevent pmset storms", t => {
  t.after(() => resetPowerEventsCache());
  resetPowerEventsCache();

  // 1. parseKernelTimevalList parses macOS sysctl kern.sleeptime + kern.waketime output.
  assert.deepEqual(
    parseKernelTimevalList("{ sec = 1798008169, usec = 826448 } Wed Dec 23 14:42:49 2026\n{ sec = 1798008835, usec = 207031 } Wed Dec 23 14:53:55 2026\n"),
    { sleepMs: 1798008169826, wakeMs: 1798008835207 },
  );
  assert.equal(parseKernelTimevalList("invalid"), null);

  // 2. detectClockJump detects both wall-vs-mono skew and expected tick interval overrun.
  assert.equal(detectClockJump({ prevWallMs: 100_000, prevMonoMs: 10_000, nowWallMs: 110_000, nowMonoMs: 20_000, maxExpectedWallDeltaMs: 15_000 }), false);
  assert.equal(detectClockJump({ prevWallMs: 100_000, prevMonoMs: 10_000, nowWallMs: 170_000, nowMonoMs: 20_000 }), true);
  assert.equal(detectClockJump({ prevWallMs: 100_000, prevMonoMs: 10_000, nowWallMs: 130_000, nowMonoMs: 40_000, maxExpectedWallDeltaMs: 15_000 }), true);

  // 3. powerEvents skips readLog when kernel sleep/wake timestamps predate sinceMs - margin,
  //    caches parsed events across calls with unchanged kernel timestamps, and refreshes when timestamps change.
  const baseWall = Date.now();
  const baseMono = Number(process.hrtime.bigint() / 1_000_000n);
  let readLogCalls = 0;
  let currentStamp = { sleepMs: baseWall - 3_600_000, wakeMs: baseWall - 3_500_000 };
  const sampleJournal = [
    `${pmsetTimestampUtc(baseWall - 3_600_000)} Sleep               \tEntering Sleep state due to 'Idle Sleep':TCPKeepAlive=active Using AC (Charge:100%)`,
    `${pmsetTimestampUtc(baseWall - 3_500_000)} Wake                \tWake from Deep Idle [CDNVA] : due to UserActivity Using AC (Charge:100%)`,
  ].join("\n");
  const readLog = () => { readLogCalls += 1; return sampleJournal; };
  const kernelStamp = () => currentStamp;

  // Cold cache + sinceMs strictly after wakeMs + KERNEL_SLEEP_MARGIN_MS -> 0 pmset reads!
  const empty = powerEvents({ sinceMs: baseWall - 10_000, nowMs: baseWall, monoMs: baseMono, kernelStamp, readLog });
  assert.deepEqual(empty, []);
  assert.equal(readLogCalls, 0);

  // Sleep occurred after sinceMs - margin -> reads pmset once and caches.
  const first = powerEvents({ sinceMs: baseWall - 3_500_000 - KERNEL_SLEEP_MARGIN_MS, nowMs: baseWall, monoMs: baseMono, kernelStamp, readLog });
  assert.equal(first.length, 2);
  assert.equal(readLogCalls, 1);

  // Subsequent warm call 10s later with same kernelStamp -> 0 extra pmset reads.
  const second = powerEvents({ nowMs: baseWall + 10_000, monoMs: baseMono + 10_000, kernelStamp, readLog });
  assert.equal(second.length, 2);
  assert.equal(readLogCalls, 1);

  // New sleep/wake updates kernelStamp -> refreshes pmset once.
  currentStamp = { sleepMs: baseWall + 15_000, wakeMs: baseWall + 25_000 };
  const third = powerEvents({ nowMs: baseWall + 26_000, monoMs: baseMono + 26_000, kernelStamp, readLog });
  assert.equal(third.length, 2);
  assert.equal(readLogCalls, 2);

  // 4. createAwakeDeadlineChecker calls power() 0 times before limitMs and 1 time across 20 post-wake polls.
  let powerCalls = 0;
  const t0 = Date.UTC(2026, 11, 22, 10, 0, 0);
  const sleepEvents = [
    { at: t0 + 10_000, type: "Sleep", reason: "Clamshell Sleep" },
    { at: t0 + 3_610_000, type: "Wake", reason: null },
  ];
  const checker = createAwakeDeadlineChecker({
    limitMs: 60_000,
    power: () => { powerCalls += 1; return sleepEvents; },
  });
  assert.equal(checker.check(t0, t0 + 5_000).reached, false);
  assert.equal(powerCalls, 0, "must not call power() before wallElapsed >= limitMs");
  // Wake after 1-hour sleep: 10s awake elapsed, 50s remaining -> 20 polls in [0..40s] call power() only ONCE.
  for (let i = 0; i < 20; i += 1) {
    const res = checker.check(t0, t0 + 3_610_000 + i * 2_000);
    assert.equal(res.reached, false);
  }
  assert.equal(powerCalls, 1, "post-wake polls while awake < limit must reuse cached sleep events");
  // Reaching the extended awake deadline (50s after wake) re-checks once and fires.
  const hit = checker.check(t0, t0 + 3_660_000);
  assert.equal(hit.reached, true);
  assert.equal(powerCalls, 2);
});

test("MONO-1119 Astra #1 & #3: open Sleep without Wake re-reads every 15s until Wake appears; pmset error (null) retries after 30s", () => {
  // 1. Open Sleep without Wake: polling every 2s must NOT keep pushing nextFetchAtMs forward.
  const t0 = Date.UTC(2026, 11, 22, 10, 0, 0);
  const sleepAt = t0 + 10_000;
  let wakePublished = false;
  let openChecks = 0;
  const checker = createAwakeDeadlineChecker({
    limitMs: 60_000,
    openSleepRefreshMs: OPEN_SLEEP_REFRESH_MS,
    power: () => {
      openChecks += 1;
      const events = [{ at: sleepAt, type: "Sleep", reason: "Clamshell Sleep" }];
      if (wakePublished) events.push({ at: sleepAt + 120_000, type: "Wake", reason: null });
      return events;
    },
  });

  // First check at t0 + 125s (after 115s sleep): sees open Sleep, schedules next fetch at +15s (t0 + 140s).
  let now = t0 + 125_000;
  assert.equal(checker.check(t0, now).reached, false);
  assert.equal(openChecks, 1);

  // Publish Wake at t0 + 130s, then poll every 2s from t0 + 127s to t0 + 139s (all < t0 + 140s):
  // nextFetchAtMs must NOT drift forward on skipped ticks.
  wakePublished = true;
  for (now = t0 + 127_000; now < t0 + 140_000; now += 2_000) {
    assert.equal(checker.check(t0, now).reached, false);
  }
  assert.equal(openChecks, 1, "should not re-read before openSleepRefreshMs (15s)");

  // At t0 + 140s (15s after initial fetch), checker MUST re-read journal and observe the Wake event!
  const refreshed = checker.check(t0, t0 + 140_000);
  assert.equal(openChecks, 2, "open Sleep must re-read at openSleepRefreshMs (15s), never drift forever");
  assert.equal(refreshed.reached, false);
  assert.equal(refreshed.events.some(e => e.type === "Wake"), true, "Wake must be observed on 15s refresh");
  // Awake time at t0 + 140s = 10s (before sleep) + 10s (after Wake at t0 + 130s) = 20s; 40s remaining -> hits deadline at t0 + 180s.
  assert.equal(checker.check(t0, t0 + 180_000).reached, true);

  // 2. Watcher power cache: pmset error (null) is NOT cached forever — retries after 30s and recovers.
  let attempts = 0;
  let shouldFail = true;
  const cache = createPowerEventCache({
    failedRefreshMs: FAILED_POWER_REFRESH_MS,
    kernelStamp: () => null,
    power: () => {
      attempts += 1;
      if (shouldFail) return null;
      return [{ at: t0 + 1_000, type: "Start", reason: null }];
    },
  });

  const baseNow = t0 + 200_000;
  const baseMono = 500_000;
  assert.equal(cache.get({ nowMs: baseNow, monoMs: baseMono }), null);
  assert.equal(attempts, 1);
  // Within 30s cooldown: returns null without re-invoking pmset.
  assert.equal(cache.get({ nowMs: baseNow + 10_000, monoMs: baseMono + 10_000 }), null);
  assert.equal(cache.get({ nowMs: baseNow + 29_000, monoMs: baseMono + 29_000 }), null);
  assert.equal(attempts, 1);
  // At 30s: retries pmset and recovers once pmset succeeds!
  shouldFail = false;
  const recovered = cache.get({ nowMs: baseNow + FAILED_POWER_REFRESH_MS, monoMs: baseMono + FAILED_POWER_REFRESH_MS });
  assert.equal(attempts, 2, "failed pmset read must retry after 30s");
  assert.equal(Array.isArray(recovered), true);
  assert.equal(recovered.length, 1);
  // Subsequent ticks reuse the recovered array without calling pmset again.
  assert.equal(cache.get({ nowMs: baseNow + FAILED_POWER_REFRESH_MS + 60_000, monoMs: baseMono + FAILED_POWER_REFRESH_MS + 60_000 }).length, 1);
  assert.equal(attempts, 2);
});

test("MONO-1119 load guard: open Sleep near deadline refreshes at fixed 15s cadence, never clamped by tiny remainingMs", () => {
  const t0 = Date.UTC(2026, 11, 22, 10, 0, 0);
  // Worker ran awake for 59.8s out of 60s limit (remainingMs = 200ms) right before Sleep began (no Wake yet).
  const sleepAt = t0 + 59_800;
  let calls = 0;
  const checker = createAwakeDeadlineChecker({
    limitMs: 60_000,
    openSleepRefreshMs: OPEN_SLEEP_REFRESH_MS,
    power: () => {
      calls += 1;
      return [{ at: sleepAt, type: "Sleep", reason: "Clamshell Sleep" }];
    },
  });

  // Poll every 200ms for 44 seconds while Sleep stays open with only 200ms remaining awake budget.
  // Before the fix, Math.min(remainingMs=200ms, 15_000ms) would call power() ~220 times; fixed 15s calls it only 3 times (at 0s, 15s, 30s).
  const startPoll = t0 + 120_000;
  for (let offset = 0; offset <= 44_000; offset += 200) {
    const res = checker.check(t0, startPoll + offset);
    assert.equal(res.reached, false);
    assert.equal(res.remainingMs, 200);
  }
  assert.equal(calls, 3, `44s of 200ms polling during open Sleep near deadline must call power() only 3 times (0s, 15s, 30s), got ${calls}`);
});

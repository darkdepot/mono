import './test-fixtures/orphan-guard.mjs';
import assert from "node:assert/strict";
import test from "node:test";
import {
  parseKernelTimevalList,
  detectClockJump,
  powerEvents,
  resetPowerEventsCache,
  createAwakeDeadlineChecker,
  createPowerEventCache,
  FAILED_POWER_REFRESH_MS,
  OPEN_SLEEP_REFRESH_MS,
  KERNEL_SLEEP_MARGIN_MS,
} from "./qa-sleep.mjs";

function pmsetTimestampUtc(ms) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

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

  // 2. Power cache: pmset error (null) is NOT cached forever — retries after 30s and recovers.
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

  const startPoll = t0 + 120_000;
  for (let offset = 0; offset <= 44_000; offset += 200) {
    const res = checker.check(t0, startPoll + offset);
    assert.equal(res.reached, false);
    assert.equal(res.remainingMs, 200);
  }
  assert.equal(calls, 3, `44s of 200ms polling during open Sleep near deadline must call power() only 3 times (0s, 15s, 30s), got ${calls}`);
});

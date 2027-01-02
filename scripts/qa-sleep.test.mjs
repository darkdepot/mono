import './test-fixtures/orphan-guard.mjs';
import assert from "node:assert/strict";
import test from "node:test";
import {
  parseKernelTimevalList,
  detectClockJump,
  detectSleep,
  powerEvents,
  resetPowerEventsCache,
  KERNEL_SLEEP_MARGIN_MS,
} from "./qa-sleep.mjs";

function pmsetTimestampUtc(ms) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

test("MONO-1119: parseKernelTimevalList, detectClockJump, powerEvents cache reuse, and detectSleep", t => {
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

  // 4. detectSleep detects sleep within [from, to] and ignores events outside the window.
  const slept = detectSleep({ journal: sampleJournal, from: baseWall - 3_700_000, to: baseWall - 3_400_000 });
  assert.equal(slept.sleep, true);
  assert.equal(slept.source, "pmset");
  assert.equal(slept.reason, "Idle Sleep");
  const awake = detectSleep({ journal: sampleJournal, from: baseWall - 60_000, to: baseWall });
  assert.deepEqual(awake, { sleep: false, source: "pmset" });
});

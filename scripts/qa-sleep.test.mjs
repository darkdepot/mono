import "./test-fixtures/orphan-guard.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { detectSleep } from "./qa-sleep.mjs";

function pmsetTimestampUtc(ms) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

test("detectSleep detects sleep within [from, to] and ignores events outside the window", () => {
  const baseWall = Date.now();
  const sampleJournal = [
    `${pmsetTimestampUtc(baseWall - 3_600_000)} Sleep               \tEntering Sleep state due to 'Idle Sleep':TCPKeepAlive=active Using AC (Charge:100%)`,
    `${pmsetTimestampUtc(baseWall - 3_500_000)} Wake                \tWake from Deep Idle [CDNVA] : due to UserActivity Using AC (Charge:100%)`,
  ].join("\n");

  const slept = detectSleep({ journal: sampleJournal, from: baseWall - 3_700_000, to: baseWall - 3_400_000 });
  assert.equal(slept.sleep, true);
  assert.equal(slept.source, "pmset");
  assert.equal(slept.reason, "Idle Sleep");

  const awake = detectSleep({ journal: sampleJournal, from: baseWall - 60_000, to: baseWall });
  assert.deepEqual(awake, { sleep: false, source: "pmset" });
});

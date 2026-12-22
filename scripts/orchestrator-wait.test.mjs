// MONO-848: orchestrator waits with generous awake-clock deadlines, sequenced events.jsonl,
// report-end completion checks, wrapped run waits, bounded until, and EVENT:deadline on delivery workers.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test, atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import {
  REPORT_END_MARKER,
  appendEvent,
  closeWait,
  defaultWaitTimeoutSec,
  eventsSummary,
  extendWait,
  openWait,
  readEvents,
  readWaits,
  reportHasEndMarker,
  runWait,
  scanWaits,
  untilEvent,
} from "./orchestrator/wait.mjs";

const checkout = process.cwd();
const waitScript = path.resolve("scripts/orchestrator/wait.mjs");
const watchScript = path.resolve("scripts/watch-workers.mjs");

function makeRoot(t, prefix = "mono-848-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  atomicJson(path.join(root, "workers.json"), {});
  atomicJson(path.join(root, "control.json"), { state: "active" });
  return root;
}

test("MONO-848: agent wait stays open without report-end marker, fires one EVENT:deadline, supports extend, and closes on report-end", t => {
  const root = makeRoot(t);
  const reportPath = path.join(root, "reports", "stage-research.md");
  const t0 = Date.UTC(2026, 11, 9, 19, 0, 0);

  // Opening without watcher.json warns advisably without refusing (AGENTS.md: no new gate).
  const opened = openWait({ root, kind: "agent", id: "research-1", timeoutSec: 3000, reportPath, nowMs: t0 });
  assert.match(opened.warning ?? "", /advisory: watcher pulse missing/i);
  assert.ok(opened.agentInstruction.includes(reportPath));
  assert.ok(opened.agentInstruction.includes(REPORT_END_MARKER));

  // Case 08-09.12.2026: agent says "done" and even writes a partial file WITHOUT <!-- mono:report-end -->.
  fs.writeFileSync(reportPath, "# Research draft\nГотово, жду команду.\n");
  assert.equal(reportHasEndMarker(reportPath), false);

  // Before deadline: wait stays open, no deadline emitted.
  assert.deepEqual(scanWaits(root, t0 + 2999 * 1000, { power: () => [] }), []);
  assert.equal(readWaits(root)["research-1"].status, "open");

  // At deadline: emits ONE EVENT:deadline; wait stays open (never kills work).
  const atDeadline = scanWaits(root, t0 + 3000 * 1000, { power: () => [] });
  assert.equal(atDeadline.length, 1);
  assert.equal(atDeadline[0].event, "deadline");
  assert.equal(atDeadline[0].target, "research-1");
  assert.match(atDeadline[0].detail, /agent research-1 timeout=3000s/);
  assert.equal(readWaits(root)["research-1"].status, "open");

  // Subsequent scan after deadline emits NO duplicate deadline.
  assert.deepEqual(scanWaits(root, t0 + 3500 * 1000, { power: () => [] }), []);

  // Explicit orchestrator extend re-arms deadline.
  const extended = extendWait({ root, id: "research-1", addSec: 1200, nowMs: t0 + 3500 * 1000 });
  assert.equal(extended.timeoutSec, 4200);
  assert.equal(extended.deadlineEmittedAt, null);
  assert.deepEqual(scanWaits(root, t0 + 4100 * 1000, { power: () => [] }), []);

  // Appending the report-end marker closes the wait and emits EVENT:wait-done.
  fs.appendFileSync(reportPath, `\n${REPORT_END_MARKER}\n`);
  assert.equal(reportHasEndMarker(reportPath), true);
  const done = scanWaits(root, t0 + 4150 * 1000, { power: () => [] });
  assert.equal(done.length, 1);
  assert.equal(done[0].event, "wait-done");
  assert.equal(readWaits(root)["research-1"].status, "closed");
  assert.equal(readWaits(root)["research-1"].closeReason, "report-complete");
});

test("MONO-848: sleep is excluded from awake-clock wait deadlines", t => {
  const root = makeRoot(t);
  const t0 = Date.UTC(2026, 11, 10, 10, 0, 0);
  openWait({ root, kind: "ci", id: "ci-sleep", timeoutSec: 1800, nowMs: t0 });

  // Machine slept 40 minutes out of 50 elapsed minutes -> only 10 awake minutes (< 30m timeout).
  const power = () => [
    { at: t0 + 5 * 60_000, type: "Sleep" },
    { at: t0 + 45 * 60_000, type: "Wake" },
  ];
  assert.deepEqual(scanWaits(root, t0 + 50 * 60_000, { power }), []);
  assert.equal(readWaits(root)["ci-sleep"].deadlineEmittedAt, null);

  // At 70 elapsed minutes (30 awake minutes) -> fires one EVENT:deadline.
  const fired = scanWaits(root, t0 + 70 * 60_000, { power });
  assert.equal(fired.length, 1);
  assert.equal(fired[0].event, "deadline");
  assert.equal(fired[0].target, "ci-sleep");
});

test("MONO-848: wait.mjs run closes wait and appends EVENT:wait-done on any exit code (including nonzero)", async t => {
  const root = makeRoot(t);
  // Case 22.11.2026: wrapped CI poll exits with network error code 23.
  const failed = await runWait({
    root,
    kind: "ci",
    id: "pr-748-ci",
    timeoutSec: 600,
    command: process.execPath,
    args: ["-e", "process.exit(23)"],
    stdio: "ignore",
  });
  assert.equal(failed.exitCode, 23);
  assert.equal(readWaits(root)["pr-748-ci"].status, "closed");
  assert.equal(failed.event.event, "wait-done");
  assert.match(failed.event.line, /EVENT:wait-done pr-748-ci ci pr-748-ci exit=23/);

  // CLI wrapper preserves child exit code and passes flags after -- verbatim.
  const okCli = spawnSync(
    process.execPath,
    [waitScript, "run", "helper", "probe-1", "--root", root, "--", process.execPath, "-e", "process.exit(0)"],
    { encoding: "utf8" },
  );
  assert.equal(okCli.status, 0, okCli.stderr);
  assert.match(okCli.stdout, /EVENT:wait-done probe-1 helper probe-1 exit=0/);

  const errCli = spawnSync(
    process.execPath,
    [waitScript, "run", "ci", "poll-err", "--root", root, "--timeout-sec", "120", "--", process.execPath, "-e", "process.exit(7)"],
    { encoding: "utf8" },
  );
  assert.equal(errCli.status, 7);
  assert.match(errCli.stdout, /EVENT:wait-done poll-err ci poll-err exit=7/);
});

test("MONO-848: events between watcher restarts are preserved with monotonic seq; until returns on event and on deadline", async t => {
  const root = makeRoot(t);
  const e1 = appendEvent(root, { event: "gate-ack", target: "MONO-100", detail: "first" });
  const e2 = appendEvent(root, { event: "report", target: "MONO-100", detail: "second" });
  assert.equal(e1.seq, 1);
  assert.equal(e2.seq, 2);

  // Simulate watcher scan firing an expired wait between orchestrator polls.
  const old = Date.now() - 10_000;
  openWait({ root, kind: "qa", id: "qa-1", timeoutSec: 5, nowMs: old });
  const watchRes = spawnSync(process.execPath, [watchScript, "--root", root, "--once"], {
    cwd: checkout, encoding: "utf8", timeout: 30_000,
  });
  assert.equal(watchRes.status, 0, watchRes.stdout + watchRes.stderr);
  assert.match(watchRes.stdout, /EVENT:deadline qa-1 qa qa-1 timeout=5s/);

  // eventsSummary returns all unread events since seq 1 plus open waits summary.
  const summary = eventsSummary({ root, since: 1 });
  assert.equal(summary.lastSeq, 3);
  assert.deepEqual(summary.events.map(e => [e.seq, e.event, e.target]), [
    [2, "report", "MONO-100"],
    [3, "deadline", "qa-1"],
  ]);
  assert.equal(summary.openWaits.length, 1);
  assert.equal(summary.openWaits[0].id, "qa-1");

  // until returns immediately when unread events exist after --since.
  const immediate = await untilEvent({ root, since: 2, timeoutSec: 5, pollMs: 25, power: () => [] });
  assert.equal(immediate.reason, "event");
  assert.equal(immediate.lastSeq, 3);
  assert.equal(immediate.events[0].event, "deadline");

  // until wakes on event written asynchronously after starting.
  const timer = setTimeout(() => {
    appendEvent(root, { event: "wait-done", target: "qa-1", detail: "qa qa-1 exit=0" });
  }, 80);
  t.after(() => clearTimeout(timer));
  const woken = await untilEvent({ root, since: 3, timeoutSec: 5, pollMs: 25, power: () => [] });
  assert.equal(woken.reason, "event");
  assert.equal(woken.lastSeq, 4);
  assert.equal(woken.events[0].event, "wait-done");

  // until returns cleanly on bounded deadline when no new event arrives.
  const timedOut = await untilEvent({ root, since: 4, timeoutSec: 1, pollMs: 25, power: () => [] });
  assert.equal(timedOut.reason, "deadline");
  assert.equal(timedOut.lastSeq, 4);
  assert.deepEqual(timedOut.events, []);

  // closeWait marks open wait closed.
  const closed = closeWait({ root, id: "qa-1", reason: "done" });
  assert.equal(closed.status, "closed");
  assert.equal(readEvents(root, { since: 0 }).events.length, 4);
});

test("MONO-848: generous wait defaults exist in settings-defaults.json and delivery stall uses EVENT:deadline (no EVENT:stall)", t => {
  for (const kind of ["helper", "agent", "ci", "qa", "live-run", "other"]) {
    assert.ok(defaultWaitTimeoutSec(kind) >= 1800, `${kind} default must be generous (>= 30m)`);
  }

  const root = makeRoot(t);
  const log = path.join(root, "logs", "MONO-848-mono-deliver-a1.jsonl");
  fs.writeFileSync(log, JSON.stringify({ type: "thread.started", thread_id: "t-1" }) + "\n");
  const past = new Date(Date.now() - 400_000);
  fs.utimesSync(log, past, past);
  atomicJson(path.join(root, "workers.json"), {
    "MONO-848": {
      issue: "MONO-848", stage: "mono-deliver", transport: "codex-cli", attempt: 1,
      pid: process.pid, thread_id: "t-1", log,
    },
  });
  const res = spawnSync(process.execPath, [watchScript, "--root", root, "--once"], {
    cwd: checkout, encoding: "utf8", timeout: 30_000,
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /EVENT:deadline MONO-848\b/, res.stdout);
  assert.doesNotMatch(res.stdout, /EVENT:stall\b/, res.stdout);
});

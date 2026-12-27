// MONO-848: orchestrator waits with generous awake-clock deadlines, sequenced events.jsonl,
// report-end completion checks, wrapped run waits, bounded until, and EVENT:deadline on delivery workers.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { test, atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { ownerWatchdog } from "./test-fixtures/fixture-processes.mjs";
import { currentBootUuid, processStart, processStartEpoch } from "./runtime.mjs";
import {
  REPORT_END_MARKER,
  appendEvent,
  closeWait,
  defaultWaitTimeoutSec,
  eventsFile,
  eventsSummary,
  extendWait,
  openWait,
  readEvents,
  readWaits,
  reportHasEndMarker,
  runWait,
  scanWaits,
  untilEvent,
  waitsLockFile,
} from "./orchestrator/wait.mjs";

const checkout = process.cwd();
const waitScript = path.resolve("scripts/orchestrator/wait.mjs");
const watchScript = path.resolve("scripts/watch-workers.mjs");
const orphanGuardUrl = new URL("./test-fixtures/orphan-guard.mjs", import.meta.url).href;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async (pid, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && alive(pid)) await sleep(50);
  return !alive(pid);
};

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
  assert.equal(opened.wait.generation, 1);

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
  assert.equal(atDeadline[0].generation, 1);
  assert.match(atDeadline[0].detail, /agent research-1 timeout=3000s/);
  assert.equal(readWaits(root)["research-1"].status, "open");

  // Subsequent scan after deadline emits NO duplicate deadline.
  assert.deepEqual(scanWaits(root, t0 + 3500 * 1000, { power: () => [] }), []);

  // Explicit orchestrator extend re-arms deadline and increments generation.
  const extended = extendWait({ root, id: "research-1", addSec: 1200, nowMs: t0 + 3500 * 1000 });
  assert.equal(extended.timeoutSec, 4200);
  assert.equal(extended.generation, 2);
  assert.equal(extended.deadlineEmittedAt, null);
  assert.deepEqual(scanWaits(root, t0 + 4100 * 1000, { power: () => [] }), []);

  // Appending the report-end marker closes the wait and emits EVENT:wait-done.
  fs.appendFileSync(reportPath, `\n${REPORT_END_MARKER}\n`);
  assert.equal(reportHasEndMarker(reportPath), true);
  const done = scanWaits(root, t0 + 4150 * 1000, { power: () => [] });
  assert.equal(done.length, 1);
  assert.equal(done[0].event, "wait-done");
  assert.equal(done[0].generation, 2);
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
  const e1 = appendEvent(root, { event: "phase", target: "MONO-100", detail: "first" });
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

test("MONO-848 regression (blocker 1): SIGTERM to wait run forwards signal to child process group and closes the wait", async t => {
  const root = makeRoot(t);
  const pidFile = path.join(root, "child-pids.json");
  // Child spawns a grandchild and writes both PIDs so we prove neither survives as an orphan (PPID=1).
  const helper = path.join(root, "spawn-tree.mjs");
  const watchdog = ownerWatchdog();
  fs.writeFileSync(helper, `import fs from "node:fs";
import { spawn } from "node:child_process";
const grand = spawn(process.execPath, ["-e", ${JSON.stringify(`${watchdog} setInterval(() => {}, 1000);`)}], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grand: grand.pid }));
setInterval(() => { if (process.ppid === 1) process.kill(0, "SIGKILL"); }, 1000); // the wrapper is gone: leave no orphans
`);

  const wrapper = spawn(
    process.execPath,
    [`--import=${orphanGuardUrl}`, waitScript, "run", "build", "sigterm-test", "--root", root, "--", process.execPath, helper],
    { cwd: checkout, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  wrapper.stdout.on("data", chunk => { stdout += chunk.toString(); });
  wrapper.stderr.on("data", chunk => { stderr += chunk.toString(); });
  t.after(() => { try { wrapper.kill("SIGKILL"); } catch {} });

  // Wait until child + grandchild are alive and PID file is written.
  const startDeadline = Date.now() + 60_000;
  while (Date.now() < startDeadline && !fs.existsSync(pidFile)) await sleep(40);
  assert.equal(fs.existsSync(pidFile), true, `child never started; stderr=${stderr}`);
  const pids = JSON.parse(fs.readFileSync(pidFile, "utf8"));
  t.after(() => {
    try { process.kill(pids.grand, "SIGKILL"); } catch {}
    try { process.kill(pids.child, "SIGKILL"); } catch {}
  });
  assert.equal(alive(pids.child), true);
  assert.equal(alive(pids.grand), true);

  // Send SIGTERM to wait.mjs wrapper.
  wrapper.kill("SIGTERM");
  const exitCode = await new Promise(resolve => wrapper.once("exit", code => resolve(code)));
  assert.equal(await gone(pids.child), true, "child must exit when wait run receives SIGTERM");
  assert.equal(await gone(pids.grand), true, "grandchild in process group must not be orphaned with PPID=1");
  assert.notEqual(exitCode, 0);
  assert.equal(readWaits(root)["sigterm-test"]?.status, "closed", "wait must be closed after SIGTERM");
  assert.match(stdout, /EVENT:wait-done sigterm-test build sigterm-test/, stdout + "\n" + stderr);
  const events = readEvents(root, { since: 0 }).events;
  assert.equal(events.some(e => e.event === "wait-done" && e.target === "sigterm-test"), true);
});

test("MONO-848 regression (round 2): SIGTERM keeps SIGKILL fallback armed until a SIGTERM-ignoring descendant and group are gone before wait-done", async t => {
  const root = makeRoot(t);
  const pidFile = path.join(root, "stubborn-pids.json");
  // Main child exits immediately on SIGTERM, while descendant explicitly ignores SIGTERM.
  // Descendant signals readiness on stdout before the parent writes pidFile so SIGTERM never races setup.
  const helper = path.join(root, "spawn-stubborn-tree.mjs");
  const watchdog = ownerWatchdog();
  fs.writeFileSync(helper, `import fs from "node:fs";
import { spawn } from "node:child_process";
const grand = spawn(
  process.execPath,
  ["-e", ${JSON.stringify(`${watchdog} process.on('SIGTERM', () => {}); process.stdout.write('READY\\n'); setInterval(() => {}, 1000);`)}],
  { stdio: ["ignore", "pipe", "ignore"] },
);
grand.stdout.once("data", () => {
  fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grand: grand.pid }));
});
setInterval(() => { if (process.ppid === 1) process.kill(0, "SIGKILL"); }, 1000); // the wrapper is gone: leave no orphans
`);

  const wrapper = spawn(
    process.execPath,
    [`--import=${orphanGuardUrl}`, waitScript, "run", "build", "sigterm-stubborn", "--root", root, "--", process.execPath, helper],
    { cwd: checkout, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  let wrapperExited = false;
  wrapper.stdout.on("data", chunk => { stdout += chunk.toString(); });
  wrapper.stderr.on("data", chunk => { stderr += chunk.toString(); });
  const exitPromise = new Promise(resolve => wrapper.once("exit", code => { wrapperExited = true; resolve(code); }));
  t.after(() => { try { wrapper.kill("SIGKILL"); } catch {} });

  const startDeadline = Date.now() + 60_000;
  while (Date.now() < startDeadline && !fs.existsSync(pidFile)) await sleep(40);
  assert.equal(fs.existsSync(pidFile), true, `stubborn tree never started; stderr=${stderr}`);
  const pids = JSON.parse(fs.readFileSync(pidFile, "utf8"));
  t.after(() => {
    try { process.kill(-pids.child, "SIGKILL"); } catch {}
    try { process.kill(pids.grand, "SIGKILL"); } catch {}
    try { process.kill(pids.child, "SIGKILL"); } catch {}
  });
  assert.equal(alive(pids.child), true);
  assert.equal(alive(pids.grand), true);

  // Send SIGTERM: main child dies immediately, descendant ignores SIGTERM and stays alive.
  wrapper.kill("SIGTERM");
  assert.equal(await gone(pids.child, 2_000), true, "main child must exit on SIGTERM");
  // While the descendant is still alive in the process group, the wait must stay open and not emit wait-done yet.
  assert.equal(alive(pids.grand), true, "descendant ignoring SIGTERM should still be alive before SIGKILL grace expires");
  assert.equal(wrapperExited, false, "wrapper must stay alive until the process group is empty");
  assert.equal(readWaits(root)["sigterm-stubborn"]?.status, "open", "wait must stay open while descendant is alive");
  assert.equal(readEvents(root, { since: 0 }).events.some(e => e.event === "wait-done" && e.target === "sigterm-stubborn"), false,
    "wait-done must not be emitted before the process group is empty");

  // After SIGKILL grace expires, wrapper kills the entire process group, leaves no orphan, closes wait, and emits wait-done.
  const exitCode = await exitPromise;
  assert.notEqual(exitCode, 0);
  assert.equal(alive(pids.grand), false, "SIGTERM-ignoring descendant must be dead before wait-done/exit (no PPID=1 orphan)");
  assert.equal(alive(-pids.child), false, "entire process group must be empty before wait-done/exit");
  assert.equal(readWaits(root)["sigterm-stubborn"]?.status, "closed", "wait must be closed after group is empty");
  assert.match(stdout, /EVENT:wait-done sigterm-stubborn build sigterm-stubborn/, stdout + "\n" + stderr);
  assert.equal(readEvents(root, { since: 0 }).events.some(e => e.event === "wait-done" && e.target === "sigterm-stubborn"), true);
});

test("MONO-848 regression (round 2b): SIGTERM-ignoring main child is SIGKILLed with its group before wait-done", async t => {
  const root = makeRoot(t);
  const pidFile = path.join(root, "stubborn-main-pids.json");
  const helper = path.join(root, "stubborn-main.mjs");
  const watchdog = ownerWatchdog();
  fs.writeFileSync(helper, `import fs from "node:fs";
import { spawn } from "node:child_process";
process.on("SIGTERM", () => {});
const grand = spawn(
  process.execPath,
  ["-e", ${JSON.stringify(`${watchdog} process.on('SIGTERM', () => {}); process.stdout.write('READY\\n'); setInterval(() => {}, 1000);`)}],
  { stdio: ["ignore", "pipe", "ignore"] },
);
grand.stdout.once("data", () => {
  fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grand: grand.pid }));
});
setInterval(() => { if (process.ppid === 1) process.kill(0, "SIGKILL"); }, 1000); // the wrapper is gone: leave no orphans
`);

  const wrapper = spawn(
    process.execPath,
    [`--import=${orphanGuardUrl}`, waitScript, "run", "build", "sigterm-stubborn-main", "--root", root, "--", process.execPath, helper],
    { cwd: checkout, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  wrapper.stdout.on("data", chunk => { stdout += chunk.toString(); });
  wrapper.stderr.on("data", chunk => { stderr += chunk.toString(); });
  const exitPromise = new Promise(resolve => wrapper.once("exit", code => resolve(code)));
  t.after(() => { try { wrapper.kill("SIGKILL"); } catch {} });

  const startDeadline = Date.now() + 60_000;
  while (Date.now() < startDeadline && !fs.existsSync(pidFile)) await sleep(40);
  assert.equal(fs.existsSync(pidFile), true, `stubborn main never started; stderr=${stderr}`);
  const pids = JSON.parse(fs.readFileSync(pidFile, "utf8"));
  t.after(() => {
    try { process.kill(-pids.child, "SIGKILL"); } catch {}
    try { process.kill(pids.grand, "SIGKILL"); } catch {}
    try { process.kill(pids.child, "SIGKILL"); } catch {}
  });

  wrapper.kill("SIGTERM");
  const exitCode = await exitPromise;
  assert.notEqual(exitCode, 0);
  assert.equal(alive(pids.child), false, "SIGTERM-ignoring main child must be killed before wait-done");
  assert.equal(alive(pids.grand), false, "SIGTERM-ignoring descendant must be killed before wait-done");
  assert.equal(alive(-pids.child), false, "process group must be empty before wait-done");
  assert.equal(readWaits(root)["sigterm-stubborn-main"]?.status, "closed");
  assert.match(stdout, /EVENT:wait-done sigterm-stubborn-main build sigterm-stubborn-main/, stdout + "\n" + stderr);
});

test("MONO-848 regression (blocker 2): persistent watcher emits second deadline after extend and second wait-done after reopening same id", async t => {
  const root = makeRoot(t);
  const reportPath = path.join(root, "reports", "reopen.md");

  const watcher = spawn(process.execPath, [`--import=${orphanGuardUrl}`, watchScript, "--root", root, "--interval-sec", "1"], {
    cwd: checkout, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  watcher.stdout.on("data", chunk => { stdout += chunk.toString(); });
  watcher.stderr.on("data", chunk => { stderr += chunk.toString(); });
  t.after(() => { try { watcher.kill("SIGTERM"); } catch {} });

  // 1. Open wait with expired deadline -> first EVENT:deadline fires.
  const t0 = Date.now() - 10_000;
  openWait({ root, kind: "agent", id: "same-id", timeoutSec: 5, reportPath, nowMs: t0 });
  let deadline = Date.now() + 8_000;
  while (Date.now() < deadline && (stdout.match(/EVENT:deadline same-id\b/g) ?? []).length < 1) await sleep(100);
  assert.equal((stdout.match(/EVENT:deadline same-id\b/g) ?? []).length, 1, stdout + "\n" + stderr);

  // 2. Extend the same wait (with a timeout that is already elapsed) -> SECOND EVENT:deadline must fire!
  extendWait({ root, id: "same-id", addSec: 1 });
  deadline = Date.now() + 8_000;
  while (Date.now() < deadline && (stdout.match(/EVENT:deadline same-id\b/g) ?? []).length < 2) await sleep(100);
  assert.equal((stdout.match(/EVENT:deadline same-id\b/g) ?? []).length, 2, "extended wait must emit new deadline:\n" + stdout);

  // 3. Complete report -> first EVENT:wait-done fires.
  fs.writeFileSync(reportPath, `first pass\n${REPORT_END_MARKER}\n`);
  deadline = Date.now() + 8_000;
  while (Date.now() < deadline && (stdout.match(/EVENT:wait-done same-id\b/g) ?? []).length < 1) await sleep(100);
  assert.equal((stdout.match(/EVENT:wait-done same-id\b/g) ?? []).length, 1, stdout);

  // 4. Reopen the SAME id and complete report again -> SECOND EVENT:wait-done must fire!
  fs.writeFileSync(reportPath, "second pass in progress\n");
  openWait({ root, kind: "agent", id: "same-id", timeoutSec: 3600, reportPath });
  fs.appendFileSync(reportPath, `\n${REPORT_END_MARKER}\n`);
  deadline = Date.now() + 8_000;
  while (Date.now() < deadline && (stdout.match(/EVENT:wait-done same-id\b/g) ?? []).length < 2) await sleep(100);
  assert.equal((stdout.match(/EVENT:wait-done same-id\b/g) ?? []).length, 2, "reopened id must emit second wait-done:\n" + stdout);

  watcher.kill("SIGTERM");
  await new Promise(resolve => watcher.once("exit", resolve));
});

test("MONO-848 regression (blocker 3): dead holder of waits.lock is reclaimed automatically by watcher and wait commands", t => {
  const root = makeRoot(t);
  const reportPath = path.join(root, "reports", "ready.md");
  openWait({ root, kind: "agent", id: "locked-wait", timeoutSec: 3600, reportPath });
  fs.writeFileSync(reportPath, `finished\n${REPORT_END_MARKER}\n`);

  // Plant a stale waits.lock left behind by a crashed holder (non-existent PID + old boot UUID).
  fs.writeFileSync(waitsLockFile(root), JSON.stringify({
    pid: 999_999_999,
    procStart: "Mon Jan  1 00:00:00 1999",
    procStartEpoch: 915148800,
    bootUuid: "00000000-0000-4000-8000-000000000000",
    lockId: "dead-holder-lock",
    createdAt: "2026-01-01T00:00:00.000Z",
  }));

  // Watcher reclaims the dead lock and closes the ready report wait cleanly (no ELOCKED).
  const emitted = scanWaits(root, Date.now(), { power: () => [] });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].event, "wait-done");
  assert.equal(emitted[0].target, "locked-wait");
  assert.equal(readWaits(root)["locked-wait"].status, "closed");
  assert.equal(fs.existsSync(waitsLockFile(root)), false, "reclaimed lock must be released cleanly");
});

test("MONO-848 regression (blocker 4): torn last line in events.jsonl never glues or loses the next event", t => {
  const root = makeRoot(t);
  const e1 = appendEvent(root, { event: "phase", target: "MONO-1", detail: "clean-1" });
  assert.equal(e1.seq, 1);

  // Simulate a mid-write crash leaving a torn JSON line WITHOUT a trailing newline.
  fs.appendFileSync(eventsFile(root), '{"seq":2,"at":"2026-12-22T00:00:00.000Z","event":"truncated');

  // Next append must start on a new line so seq 2 is NOT glued to the torn fragment.
  const e2 = appendEvent(root, { event: "wait-done", target: "MONO-2", detail: "clean-2" });
  assert.equal(e2.seq, 2);

  const readBack = readEvents(root, { since: 0 });
  assert.equal(readBack.lastSeq, 2);
  assert.deepEqual(readBack.events.map(e => [e.seq, e.event, e.target]), [
    [1, "phase", "MONO-1"],
    [2, "wait-done", "MONO-2"],
  ]);
});

test("MONO-848 regression (blocker 5 & until timeout): arbitrary wait kinds like 'build' work and until --timeout-sec is not clamped to 300s", async t => {
  const root = makeRoot(t);

  // Arbitrary kind "build" works in openWait, defaultWaitTimeoutSec, and CLI wait run.
  assert.equal(defaultWaitTimeoutSec("build"), defaultWaitTimeoutSec("other"));
  const cli = spawnSync(
    process.execPath,
    [waitScript, "run", "build", "web-build-1", "--root", root, "--", process.execPath, "-e", "process.exit(0)"],
    { encoding: "utf8" },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /EVENT:wait-done web-build-1 build web-build-1 exit=0/);
  assert.equal(readWaits(root)["web-build-1"]?.kind, "build");
  assert.equal(readWaits(root)["web-build-1"]?.status, "closed");

  // until --timeout-sec 900 must NOT silently clamp to 300s (verify with controlled clock).
  let fakeNow = Date.UTC(2026, 11, 22, 10, 0, 0);
  let polls = 0;
  const result = await untilEvent({
    root,
    since: readEvents(root, { since: 0 }).lastSeq,
    timeoutSec: 900,
    pollMs: 1,
    power: () => [],
    now: () => {
      polls += 1;
      // Advance 400s on poll 2 (> 300s old clamp, < 900s requested) -> must keep waiting!
      // Advance to 900s on poll 3 -> returns deadline with 15m elapsed (not 5m!).
      if (polls === 2) fakeNow += 400_000;
      else if (polls >= 3) fakeNow += 500_000;
      return fakeNow;
    },
  });
  assert.equal(result.reason, "deadline");
  assert.ok(polls >= 3, `until must not stop at 300s when timeoutSec=900 (stopped after ${polls} polls, elapsed=${result.elapsed})`);
  assert.match(result.elapsed, /15 мин/, `expected ~15m elapsed for 900s timeout, got: ${result.elapsed}`);
});

test("MONO-1119: untilEvent avoids post-sleep power() storms and reads appended events incrementally; scanWaits skips waits.lock when no open wait needs action", async t => {
  const root = makeRoot(t, "mono-1119-wait-");
  const t0 = Date.UTC(2026, 11, 22, 10, 0, 0);
  let fakeNow = t0;
  let powerCalls = 0;
  let polls = 0;
  const sleepEvents = [
    { at: t0 + 10_000, type: "Sleep", reason: "Clamshell Sleep" },
    { at: t0 + 3_610_000, type: "Wake", reason: null },
  ];
  const res = await untilEvent({
    root,
    since: 0,
    timeoutSec: 60,
    pollMs: 1,
    power: () => { powerCalls += 1; return sleepEvents; },
    now: () => {
      polls += 1;
      if (polls === 1) return t0;
      if (polls === 2) { fakeNow = t0 + 3_610_000; return fakeNow; }
      fakeNow += 1_000;
      if (polls === 22) appendEvent(root, { event: "wait-done", target: "inc-target", detail: "done" });
      return fakeNow;
    },
  });
  assert.equal(res.reason, "event");
  assert.equal(res.events.length, 1);
  assert.equal(res.events[0].target, "inc-target");
  assert.equal(powerCalls, 1, `expected 1 power() call across 20 post-wake polls, got ${powerCalls}`);

  // Closed waits (and open waits far from deadline with no report) must return [] without acquiring waits.lock.
  openWait({ root, kind: "ci", id: "closed-one", timeoutSec: 600, nowMs: t0 });
  closeWait({ root, id: "closed-one", nowMs: t0 + 1_000 });
  // Hold a live waits.lock with our own PID: if scanWaits attempted to acquire it, withLockSync would block/fail.
  atomicJson(waitsLockFile(root), {
    pid: process.pid,
    procStart: processStart(process.pid),
    procStartEpoch: processStartEpoch(process.pid),
    bootUuid: currentBootUuid(),
    lockId: "live-test-holder",
    createdAt: new Date().toISOString(),
  });
  const emitted = scanWaits(root, t0 + 5_000, { power: () => [] });
  assert.deepEqual(emitted, []);
  fs.rmSync(waitsLockFile(root), { force: true });
});

test("MONO-1119 Astra #4: untilEvent detects in-place events.jsonl rewind/rewrite of identical size and reads from start", async t => {
  const root = makeRoot(t, "mono-1119-rewind-");
  const file = eventsFile(root);
  const line1 = JSON.stringify({ seq: 1, at: "2026-12-22T10:00:00.000Z", event: "wait-done", target: "AAA-1", detail: "first" }) + "\n";
  const line2 = JSON.stringify({ seq: 2, at: "2026-12-22T10:00:01.000Z", event: "wait-done", target: "BBB-2", detail: "after" }) + "\n";
  assert.equal(Buffer.byteLength(line1), Buffer.byteLength(line2), "rewritten file must have exact same byte size");
  fs.writeFileSync(file, line1);
  const origStat = fs.statSync(file);

  const t0 = Date.UTC(2026, 11, 22, 10, 0, 0);
  let clock = t0;
  let polls = 0;
  const res = await untilEvent({
    root,
    since: 1,
    timeoutSec: 60,
    pollMs: 1,
    power: () => [],
    now: () => {
      polls += 1;
      if (polls === 3) {
        // Rewrite events.jsonl in-place (same inode, exact same byte size, and even restored mtime!).
        fs.writeFileSync(file, line2);
        fs.utimesSync(file, origStat.atime, origStat.mtime);
      }
      clock += 100;
      return clock;
    },
  });
  assert.equal(res.reason, "event", "in-place rewind to same size must be detected and read from byte 0");
  assert.equal(res.events.length, 1);
  assert.equal(res.events[0].seq, 2);
  assert.equal(res.events[0].target, "BBB-2");
});

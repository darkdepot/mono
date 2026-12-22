// MONO-847: watcher distinguishes real crash from finished turn / decision wait / intentional stop,
// stops 60-minute hung workers safely in persistent mode, never auto-restarts, and never repeats unchanged events.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { test, atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { processStart, processStartEpoch, readJson, withLock } from "./runtime.mjs";
import { stampStopRequested, stopWorker, StopError } from "./orchestrator/stop.mjs";
import { processTableAvailable } from "./test-fixtures/fixture-processes.mjs";

const checkout = process.cwd();
const watchScript = path.resolve("scripts/watch-workers.mjs");
const stopScript = path.resolve("scripts/orchestrator/stop.mjs");
const skipProc = processTableAvailable() ? false : "process table unavailable (sandbox)";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async (pid, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && alive(pid)) await sleep(50);
  return !alive(pid);
};

function makeRoot(t, prefix = "mono-847-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  atomicJson(path.join(root, "control.json"), { state: "active" });
  return root;
}

function writeJsonl(file, lines, ageSec = 400) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map(item => typeof item === "string" ? item : JSON.stringify(item)).join("\n") + "\n");
  const past = new Date(Date.now() - ageSec * 1000);
  fs.utimesSync(file, past, past);
}

function watchOnce(root, extra = [], env = process.env) {
  const res = spawnSync(process.execPath, [watchScript, "--root", root, "--once", ...extra], {
    cwd: checkout, encoding: "utf8", env, timeout: 30_000,
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  return res.stdout;
}

function spawnDetachedSleeper(t) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
    detached: true, stdio: "ignore",
  });
  t.after(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} });
  return child;
}

test("MONO-847 (U1): finished Codex/Claude turns, decision waits, and stopRequested never emit EVENT:dead", t => {
  const root = makeRoot(t);
  const identity = { packVersion: "test", sourceCommit: "a".repeat(40), surfaceRevision: 4 };
  const worktree = path.join(root, "repo");
  fs.mkdirSync(worktree, { recursive: true });

  // 1. Codex log ending with turn.completed, process exited.
  const codexLog = path.join(root, "logs", "MONO-801-mono-deliver-a1.jsonl");
  writeJsonl(codexLog, [
    { type: "thread.started", thread_id: "t-codex" },
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", text: "done" } },
    { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } },
  ]);

  // 2. Claude log ending with result (is_error: false), process exited.
  const claudeLog = path.join(root, "logs", "MONO-802-mono-deliver-a1.jsonl");
  writeJsonl(claudeLog, [
    { type: "system", subtype: "init", session_id: "s-claude" },
    { type: "assistant", session_id: "s-claude", message: { content: [{ type: "text", text: "done" }] } },
    { type: "result", session_id: "s-claude", is_error: false },
  ]);

  // 3. Decision wait (parked phase report), process exited mid-turn without final stage report.
  const waitLog = path.join(root, "logs", "MONO-803-mono-deliver-a1.jsonl");
  writeJsonl(waitLog, [
    { type: "thread.started", thread_id: "t-wait" },
    { type: "turn.started" },
  ], 300);
  const waitPhase = path.join(root, "reports", "MONO-803-phase-code.json");
  atomicJson(waitPhase, {
    ...identity, issue: "MONO-803", attempt: 1, stage: "mono-deliver", phase: "code", sequence: 1, kind: "phase",
    head: "b".repeat(40), status: "parked", reason: "needs-decision", next: "orchestrator",
    publishedAt: new Date(Date.now() - 250_000).toISOString(),
    capsule: { phase: "code", head: "b".repeat(40), decisions: [], writable_roots: [worktree] },
  });
  const waitPhaseTime = new Date(Date.now() - 250_000);
  fs.utimesSync(waitPhase, waitPhaseTime, waitPhaseTime);

  // 4. Intentionally stopped via stopRequested, process exited mid-turn.
  const stoppedLog = path.join(root, "logs", "MONO-804-mono-deliver-a1.jsonl");
  writeJsonl(stoppedLog, [
    { type: "thread.started", thread_id: "t-stop" },
    { type: "turn.started" },
  ]);

  atomicJson(path.join(root, "workers.json"), {
    "MONO-801": { issue: "MONO-801", stage: "mono-deliver", transport: "codex-cli", attempt: 1, ...identity, pid: 999_999_991, procStart: "old", thread_id: "t-codex", worktree, log: codexLog },
    "MONO-802": { issue: "MONO-802", stage: "mono-deliver", transport: "claude-cli", attempt: 1, ...identity, pid: 999_999_992, procStart: "old", thread_id: "s-claude", worktree, log: claudeLog },
    "MONO-803": { issue: "MONO-803", stage: "mono-deliver", transport: "codex-cli", attempt: 1, ...identity, pid: 999_999_993, procStart: "old", thread_id: "t-wait", worktree, log: waitLog },
    "MONO-804": { issue: "MONO-804", stage: "mono-deliver", transport: "codex-cli", attempt: 1, ...identity, pid: 999_999_994, procStart: "old", thread_id: "t-stop", worktree, log: stoppedLog,
      stopRequested: { at: new Date().toISOString(), reason: "owner canceled", by: "orchestrator" } },
  });

  const out = watchOnce(root);
  assert.doesNotMatch(out, /EVENT:dead MONO-80[1234]\b/, out);
  assert.doesNotMatch(out, /EVENT:stall MONO-804\b/, out);
  assert.match(out, /EVENT:parked MONO-803\b/, "decision wait still surfaces EVENT:parked");
});

test("MONO-847 (U1): real crashes (abrupt exit, truncated turn, host reboot / reused PID) emit EVENT:dead and never restart", t => {
  const root = makeRoot(t);
  const identity = { packVersion: "test", sourceCommit: "a".repeat(40), surfaceRevision: 4 };
  const worktree = path.join(root, "repo");
  fs.mkdirSync(worktree, { recursive: true });

  // 1. Abrupt crash mid-turn (no turn.completed).
  const crashLog = path.join(root, "logs", "MONO-811-mono-deliver-a1.jsonl");
  writeJsonl(crashLog, [
    { type: "thread.started", thread_id: "t-crash" },
    { type: "turn.started" },
    { type: "item.started", item: { type: "agent_message", id: "m1" } },
  ]);

  // 2. Truncated turn (incomplete JSON trailing line right after an earlier turn.completed).
  const truncLog = path.join(root, "logs", "MONO-812-mono-deliver-a1.jsonl");
  fs.writeFileSync(truncLog,
    JSON.stringify({ type: "thread.started", thread_id: "t-trunc" }) + "\n" +
    JSON.stringify({ type: "turn.completed" }) + "\n" +
    '{"type":"turn.started","partial":',
  );
  const old = new Date(Date.now() - 400_000);
  fs.utimesSync(truncLog, old, old);

  // 3. Host reboot / PID reuse: live PID (process.pid) whose procStart does not match recorded start time.
  const rebootLog = path.join(root, "logs", "MONO-813-mono-deliver-a1.jsonl");
  writeJsonl(rebootLog, [
    { type: "thread.started", thread_id: "t-reboot" },
    { type: "turn.started" },
  ]);

  const workersBefore = {
    "MONO-811": { issue: "MONO-811", stage: "mono-deliver", transport: "codex-cli", attempt: 1, ...identity, pid: 999_999_981, procStart: "old", thread_id: "t-crash", worktree, log: crashLog },
    "MONO-812": { issue: "MONO-812", stage: "mono-deliver", transport: "codex-cli", attempt: 1, ...identity, pid: 999_999_982, procStart: "old", thread_id: "t-trunc", worktree, log: truncLog },
    "MONO-813": { issue: "MONO-813", stage: "mono-deliver", transport: "codex-cli", attempt: 1, ...identity, pid: process.pid, procStart: "Mon Jan  1 00:00:00 1999", thread_id: "t-reboot", worktree, log: rebootLog },
  };
  atomicJson(path.join(root, "workers.json"), workersBefore);

  const out = watchOnce(root);
  for (const key of ["MONO-811", "MONO-812", "MONO-813"]) {
    assert.match(out, new RegExp(`EVENT:dead ${key}\\b`), `${key} must emit EVENT:dead:\n${out}`);
  }
  // Watcher never auto-restarts or mutates workers.json for crashed workers.
  assert.deepEqual(readJson(path.join(root, "workers.json")), workersBefore);
});

test("MONO-847: stop.mjs refuses unregistered issues without signals, and stamps + reads back stopRequested before signalling", { skip: skipProc }, async t => {
  const root = makeRoot(t);
  atomicJson(path.join(root, "workers.json"), {});

  // 1. Unregistered issue -> refuse, exit non-zero, send no signal.
  const missing = spawnSync(process.execPath, [stopScript, "MONO-899", "--root", root, "--reason", "cancel"], { encoding: "utf8" });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /not in workers\.json/i);
  await assert.rejects(
    stopWorker({ root, issue: "MONO-899", reason: "cancel", kill: () => { throw new Error("must not signal"); } }),
    StopError,
  );

  // 2. Registered detached process group: stopRequested is durably on disk BEFORE the first signal is sent.
  const child = spawnDetachedSleeper(t);
  const start = processStart(child.pid);
  const startEpoch = processStartEpoch(child.pid);
  assert.ok(start, "detached child procStart available");
  const log = path.join(root, "logs", "MONO-820-mono-deliver-a1.jsonl");
  writeJsonl(log, [{ type: "thread.started", thread_id: "t-stop" }, { type: "turn.started" }]);
  atomicJson(path.join(root, "workers.json"), {
    "MONO-820": {
      issue: "MONO-820", stage: "mono-deliver", transport: "codex-cli", attempt: 1,
      pid: child.pid, processGroup: child.pid, procStart: start, procStartEpoch: startEpoch,
      thread_id: "t-stop", log,
    },
  });

  const signals = [];
  let sawStopRequestedBeforeSignal = false;
  const result = await stopWorker({
    root, issue: "MONO-820", reason: "owner pause", by: "orchestrator", graceMs: 1000, killMs: 1000,
    kill: (target, sig) => {
      const saved = readJson(path.join(root, "workers.json"))["MONO-820"]?.stopRequested;
      sawStopRequestedBeforeSignal = Boolean(saved?.at && saved.reason === "owner pause" && saved.by === "orchestrator");
      signals.push({ target, sig });
      return process.kill(target, sig);
    },
  });
  assert.equal(sawStopRequestedBeforeSignal, true, "stopRequested must be written and readable before any signal");
  assert.ok(signals.length >= 1 && signals[0].target === -child.pid);
  assert.equal(result.stopped, true);
  assert.equal(await gone(child.pid), true);

  // Watcher now sees stopRequested and emits no EVENT:dead.
  const out = watchOnce(root);
  assert.doesNotMatch(out, /EVENT:(dead|stall|hung) MONO-820\b/, out);

  // stampStopRequested also enforces attempt check cleanly.
  assert.throws(() => stampStopRequested(root, "MONO-820", { reason: "x", expectedAttempt: 9 }), StopError);
});

test("MONO-847 (U2 & U5): 60m no-progress hang (ignoring reconnect errors), --once no-kill, busy launch.lock deferral, and no duplicate events", { skip: skipProc }, async t => {
  const root = makeRoot(t);
  const child = spawnDetachedSleeper(t);
  const start = processStart(child.pid);
  const startEpoch = processStartEpoch(child.pid);
  assert.ok(start);

  const issue = "MONO-830";
  const log = path.join(root, "logs", `${issue}-mono-deliver-a1.jsonl`);
  // Real progress happened 65 minutes ago; a reconnect error just landed 5 seconds ago.
  const oldProgressAt = new Date(Date.now() - 65 * 60 * 1000).toISOString();
  writeJsonl(log, [
    { type: "thread.started", thread_id: "t-hung", timestamp: oldProgressAt },
    { type: "turn.started", timestamp: oldProgressAt },
    { type: "item.completed", item: { type: "agent_message", text: "working" }, timestamp: oldProgressAt },
    { type: "error", message: "Reconnecting... 4/5 (stream disconnected before completion)" },
  ], 5);

  // Also add a dead crashed worker to verify U5 non-repeating emission across scans.
  const deadLog = path.join(root, "logs", "MONO-831-mono-deliver-a1.jsonl");
  writeJsonl(deadLog, [{ type: "thread.started", thread_id: "t-dead" }, { type: "turn.started" }], 400);

  atomicJson(path.join(root, "workers.json"), {
    [issue]: {
      issue, stage: "mono-deliver", transport: "codex-cli", attempt: 1,
      pid: child.pid, processGroup: child.pid, procStart: start, procStartEpoch: startEpoch,
      thread_id: "t-hung", log,
    },
    "MONO-831": {
      issue: "MONO-831", stage: "mono-deliver", transport: "codex-cli", attempt: 1,
      pid: 999_999_970, procStart: "old", thread_id: "t-dead", log: deadLog,
    },
  });

  // 1. --once NEVER kills a hung process.
  watchOnce(root);
  await sleep(200);
  assert.equal(alive(child.pid), true, "--once must never kill a live hung worker");

  // 2. Persistent watcher with busy launch.lock defers removal until lock is released, then stops process group once.
  const lockFile = path.join(root, "launch.lock");
  let releaseLock;
  const lockHeld = new Promise(resolve => { releaseLock = resolve; });
  const holdPromise = withLock(lockFile, async () => { await lockHeld; });
  await sleep(100);

  const watcher = spawn(process.execPath, [watchScript, "--root", root, "--interval-sec", "1"], {
    cwd: checkout, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  watcher.stdout.on("data", chunk => { stdout += chunk.toString(); });
  watcher.stderr.on("data", chunk => { stderr += chunk.toString(); });
  t.after(() => { try { watcher.kill("SIGTERM"); } catch {} });

  // Wait for ~2 scans while launch.lock is held: child must STAY alive!
  await sleep(1600);
  assert.equal(alive(child.pid), true, "busy launch.lock must defer hung-worker removal");
  assert.doesNotMatch(stdout, new RegExp(`EVENT:hung ${issue}`), stdout);

  // Release launch.lock: next scan stops the hung process group and emits ONE EVENT:hung.
  releaseLock();
  await holdPromise;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && (!stdout.includes(`EVENT:hung ${issue}`) || alive(child.pid))) {
    await sleep(100);
  }
  assert.equal(await gone(child.pid), true, "hung worker process group must be stopped after lock release");
  assert.match(stdout, new RegExp(`EVENT:hung ${issue}`), stdout + "\nSTDERR:\n" + stderr);

  // Wait two more ticks to verify U5: neither EVENT:hung nor EVENT:dead repeats without state change.
  await sleep(2200);
  watcher.kill("SIGTERM");
  await new Promise(resolve => watcher.once("exit", resolve));
  assert.equal((stdout.match(new RegExp(`EVENT:hung ${issue}`, "g")) ?? []).length, 1, stdout);
  assert.equal((stdout.match(/EVENT:dead MONO-831\b/g) ?? []).length, 1, stdout);
  assert.equal(readJson(path.join(root, "workers.json"))[issue]?.stopRequested?.by, "watcher");
});

test("MONO-847 (U2): unfinished command past 60m emits one EVENT:long-command without killing the process", { skip: skipProc }, async t => {
  const root = makeRoot(t);
  const child = spawnDetachedSleeper(t);
  const start = processStart(child.pid);
  const startEpoch = processStartEpoch(child.pid);
  assert.ok(start);

  const issue = "MONO-835";
  const log = path.join(root, "logs", `${issue}-mono-deliver-a1.jsonl`);
  writeJsonl(log, [
    { type: "thread.started", thread_id: "t-cmd" },
    { type: "item.started", item: { type: "command_execution", id: "cmd-1" } },
  ], 400);

  atomicJson(path.join(root, "workers.json"), {
    [issue]: {
      issue, stage: "mono-deliver", transport: "codex-cli", attempt: 1,
      pid: child.pid, processGroup: child.pid, procStart: start, procStartEpoch: startEpoch,
      thread_id: "t-cmd", log,
    },
  });

  // Use a runner with controlled clock + --hang-sec 2 to hit the long-command threshold cleanly.
  const runner = path.join(root, "clock.mjs");
  fs.writeFileSync(runner, `let clock = Date.now(); Date.now = () => clock;
globalThis.setInterval = scan => {
  clock += 1500; scan();
  clock += 1000; scan();
  clock += 5000; scan();
  process.exit(0);
};
await import(${JSON.stringify(pathToFileURL(watchScript).href)});
`);
  const res = spawnSync(process.execPath, [runner, "--root", root, "--hang-sec", "2"], {
    cwd: checkout, encoding: "utf8", timeout: 15_000,
    env: { ...process.env, MONO_LOGIN_PROBE_BIN: path.resolve("scripts/test-fixtures/fake-login-probe.mjs") },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal((res.stdout.match(new RegExp(`EVENT:long-command ${issue}`, "g")) ?? []).length, 1, res.stdout);
  assert.doesNotMatch(res.stdout, new RegExp(`EVENT:hung ${issue}`), res.stdout);
  assert.equal(alive(child.pid), true, "long-command must never kill the running worker");
});

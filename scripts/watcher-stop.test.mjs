// MONO-847: watcher distinguishes real crash from finished turn / decision wait / intentional stop,
// never kills live workers on a timer (emits advisory EVENT:long-command only), never auto-restarts,
// clears process-bound stopRequested on resume, and never repeats unchanged events.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { test, atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { fixturePack, registerFixtureCatalog } from "./test-fixtures/decision-home.mjs";
import { processStart, processStartEpoch, readJson } from "./runtime.mjs";
import { isStopRequested, stampStopRequested, stopWorker, StopError } from "./orchestrator/stop.mjs";
import { resumeWorker } from "./orchestrator/launch.mjs";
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
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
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

// A quiet power log by default: the Mac's own recent sleep must not decide what the watcher reports here.
function watchOnce(root, extra = [], env = process.env) {
  const powerLog = path.join(root, "quiet-pmset.log");
  fs.writeFileSync(powerLog, "2026-01-01 00:00:00 +0000 Start               \tpowerd process is started\n");
  const res = spawnSync(process.execPath, [watchScript, "--root", root, "--once", ...extra], {
    cwd: checkout, encoding: "utf8", env: { MONO_POWER_LOG_FILE: powerLog, ...env }, timeout: 30_000,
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

test("MONO-847 (U1): finished Codex/Claude turns, decision waits, and stopRequested never emit EVENT:dead; Codex turn without report emits EVENT:completed-without-report", t => {
  const root = makeRoot(t);
  const identity = { packVersion: "test", sourceCommit: "a".repeat(40), surfaceRevision: 4 };
  const worktree = path.join(root, "repo");
  fs.mkdirSync(worktree, { recursive: true });

  // 1a. Codex log ending with turn.completed and NO report -> EVENT:completed-without-report, never EVENT:dead.
  const codexNoReportLog = path.join(root, "logs", "MONO-801-mono-deliver-a1.jsonl");
  writeJsonl(codexNoReportLog, [
    { type: "thread.started", thread_id: "t-codex" },
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", text: "done" } },
    { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } },
  ], 15);

  // 1b. Codex log ending with turn.completed WITH a fresh report -> neither EVENT:dead nor EVENT:completed-without-report.
  const codexReportedLog = path.join(root, "logs", "MONO-805-mono-deliver-a1.jsonl");
  writeJsonl(codexReportedLog, [
    { type: "thread.started", thread_id: "t-codex-rep" },
    { type: "turn.started" },
    { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } },
  ], 300);
  const codexReportFile = path.join(root, "reports", "MONO-805-mono-deliver.json");
  atomicJson(codexReportFile, {
    ...identity, issue: "MONO-805", stage: "mono-deliver", attempt: 1, status: "green",
    phase_result: "green", head: "c".repeat(40),
  });
  // Round report mtime cleanly above nanosecond log birthtimeMs so isFreshForLog passes on Linux ext4/tmpfs.
  const fresh = new Date(Math.ceil(fs.statSync(codexReportedLog).birthtimeMs) + 5);
  fs.utimesSync(codexReportFile, fresh, fresh);

  // 2. Claude log ending with result (is_error: false) without report -> EVENT:completed-without-report, never EVENT:dead.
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

  // 4. Intentionally stopped via stopRequested matching process identity, process exited mid-turn.
  const stoppedLog = path.join(root, "logs", "MONO-804-mono-deliver-a1.jsonl");
  writeJsonl(stoppedLog, [
    { type: "thread.started", thread_id: "t-stop" },
    { type: "turn.started" },
  ]);

  atomicJson(path.join(root, "workers.json"), {
    "MONO-801": { issue: "MONO-801", stage: "mono-deliver", transport: "codex-cli", attempt: 1, ...identity, pid: 999_999_991, procStart: "old", thread_id: "t-codex", worktree, log: codexNoReportLog },
    "MONO-805": { issue: "MONO-805", stage: "mono-deliver", transport: "codex-cli", attempt: 1, ...identity, pid: 999_999_995, procStart: "old", thread_id: "t-codex-rep", worktree, log: codexReportedLog },
    "MONO-802": { issue: "MONO-802", stage: "mono-deliver", transport: "claude-cli", attempt: 1, ...identity, pid: 999_999_992, procStart: "old", thread_id: "s-claude", worktree, log: claudeLog },
    "MONO-803": { issue: "MONO-803", stage: "mono-deliver", transport: "codex-cli", attempt: 1, ...identity, pid: 999_999_993, procStart: "old", thread_id: "t-wait", worktree, log: waitLog },
    "MONO-804": { issue: "MONO-804", stage: "mono-deliver", transport: "codex-cli", attempt: 1, ...identity, pid: 999_999_994, procStart: "old", thread_id: "t-stop", worktree, log: stoppedLog,
      stopRequested: { at: new Date().toISOString(), reason: "owner canceled", by: "orchestrator", pid: 999_999_994, procStart: "old" } },
  });

  const out = watchOnce(root);
  assert.doesNotMatch(out, /EVENT:dead MONO-80[12345]\b/, out);
  assert.match(out, /EVENT:completed-without-report MONO-801\b/, "Codex finished turn without report must emit completed-without-report:\n" + out);
  assert.doesNotMatch(out, /EVENT:completed-without-report MONO-805\b/, "Codex finished turn WITH report must stay quiet:\n" + out);
  assert.match(out, /EVENT:completed-without-report MONO-802\b/, out);
  assert.doesNotMatch(out, /EVENT:stall MONO-804\b/, out);
  assert.match(out, /EVENT:parked MONO-803\b/, "decision wait still surfaces EVENT:parked");
});

test("MONO-1215: the watcher reports a visible attempt and never calls its silence a death", t => {
  const root = makeRoot(t), identity = { packVersion: "test", sourceCommit: "a".repeat(40), surfaceRevision: 4 };
  const entry = (issue, fields = {}) => ({ issue, stage: "mono-deliver", transport: "claude-cli", attempt: 1, ...identity, visible: true,
    worktree: root, log: path.join(root, "logs", `${issue}-mono-deliver-a1.jsonl`), ...fields });
  const workers = { "MONO-821": entry("MONO-821"), "MONO-822": entry("MONO-822"), "MONO-823": entry("MONO-823", { log: path.join(root, "logs/absent.jsonl") }),
    "MONO-824": entry("MONO-824", { visible: undefined, pid: 999_999_994, procStart: "old", thread_id: "background" }) };
  for (const issue of ["MONO-821", "MONO-822", "MONO-824"]) writeJsonl(workers[issue].log, [{ type: "mono.launch", issue, attempt: 1, model_launch: { case: "claude-cli" } }], 7200);
  atomicJson(path.join(root, "workers.json"), workers);
  const report = path.join(root, "reports", "MONO-821-mono-deliver.json");
  atomicJson(report, { ...identity, issue: "MONO-821", stage: "mono-deliver", attempt: 1, status: "parked", reason: "needs-decision", text: "Choose", head: "c".repeat(40) });
  const out = watchOnce(root, ["--stall-sec", "90"]);
  for (const event of ["report", "parked"]) assert.match(out, new RegExp(`EVENT:${event} MONO-821\\b`), out);
  assert.doesNotMatch(out, /EVENT:(?:dead|stall|spawn-fail|deadline|completed-without-report) MONO-82[123]\b/, out);
  assert.match(out, /EVENT:(?:dead|spawn-fail) MONO-824\b/, "a background attempt is still watched:\n" + out);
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

test("MONO-847: stop.mjs refuses unregistered issues without signals, and stamps + reads back process-bound stopRequested before signalling", { skip: skipProc }, async t => {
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
      sawStopRequestedBeforeSignal = Boolean(
        saved?.at && saved.reason === "owner pause" && saved.by === "orchestrator" &&
        saved.pid === child.pid && saved.procStart === start,
      );
      signals.push({ target, sig });
      return process.kill(target, sig);
    },
  });
  assert.equal(sawStopRequestedBeforeSignal, true, "process-bound stopRequested must be written and readable before any signal");
  assert.ok(signals.length >= 1 && signals[0].target === -child.pid);
  assert.equal(result.stopped, true);
  assert.equal(await gone(child.pid), true);

  // Watcher sees matching stopRequested and emits no EVENT:dead.
  const out = watchOnce(root);
  assert.doesNotMatch(out, /EVENT:(dead|stall|long-command) MONO-820\b/, out);

  // stampStopRequested also enforces attempt check cleanly.
  assert.throws(() => stampStopRequested(root, "MONO-820", { reason: "x", expectedAttempt: 9 }), StopError);
});

test("MONO-847 regression (blocker 3): resume clears stopRequested and process-bound stopRequested never hides a crash of a resumed process", async t => {
  const base = makeRoot(t, "mono-847-resume-");
  const productsRoot = path.join(base, "products");
  const root = path.join(productsRoot, "demo");
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  atomicJson(path.join(root, "control.json"), { state: "active" });
  const worktree = path.join(base, "repo");
  fs.mkdirSync(worktree, { recursive: true });
  const identity = { packVersion: "test", sourceCommit: "a".repeat(40), surfaceRevision: 4 };

  // 1. Even if a stale stopRequested from an earlier PID remains on the entry, isStopRequested ignores it
  // for a newer process identity and the watcher reports EVENT:dead when that new process crashes.
  const staleLog = path.join(root, "logs", "MONO-825-mono-deliver-a1.jsonl");
  writeJsonl(staleLog, [{ type: "thread.started", thread_id: "t-825" }, { type: "turn.started" }], 400);
  const staleEntry = {
    issue: "MONO-825", stage: "mono-deliver", transport: "codex-cli", attempt: 1, ...identity,
    pid: 999_999_825, procStart: "Tue Dec 22 10:05:00 2026", thread_id: "t-825", worktree, log: staleLog,
    stopRequested: {
      at: new Date(Date.now() - 60_000).toISOString(), reason: "earlier stop", by: "orchestrator",
      pid: 999_999_111, procStart: "Tue Dec 22 10:00:00 2026",
    },
  };
  assert.equal(isStopRequested(staleEntry), false, "stopRequested bound to an older PID must not match a new process");
  atomicJson(path.join(root, "workers.json"), { "MONO-825": staleEntry });
  const outStale = watchOnce(root);
  assert.match(outStale, /EVENT:dead MONO-825\b/, "crash of new process must emit EVENT:dead despite stale stopRequested:\n" + outStale);

  // 2. Real resumeWorker clears stopRequested from workers.json when resuming the same attempt.
  const init = spawnSync("git", ["init"], { cwd: worktree, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  const binDir = path.join(root, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const fakeCodex = path.join(binDir, "codex");
  fs.writeFileSync(fakeCodex, `#!/usr/bin/env node
if (process.argv.includes("mcp") && process.argv.includes("list")) {
  console.log(JSON.stringify([{ name: "linear", enabled: true, auth_status: "o_auth", transport: { type: "streamable_http", url: "https://mcp.linear.app/mcp" } }]));
  process.exit(0);
}
if (process.argv.includes("features") && process.argv.includes("list")) {
  console.log("apps false");
  process.exit(0);
}
console.log(JSON.stringify({ type: "thread.started", thread_id: "t-826" }));
console.log(JSON.stringify({ type: "turn.started" }));
setTimeout(() => process.exit(1), 300);
`);
  fs.chmodSync(fakeCodex, 0o755);

  const resumeLog = path.join(root, "logs", "MONO-826-mono-deliver-a1.jsonl");
  writeJsonl(resumeLog, [{ type: "thread.started", thread_id: "t-826" }, { type: "turn.started" }], 400);
  const resumeFile = path.join(root, "resume.md");
  fs.writeFileSync(resumeFile, "Continue after manual stop.\n");
  const prevPath = process.env.PATH;
  const prevHost = process.env.MONO_HOST;
  const prevLogin = process.env.MONO_CLAUDE_LOGIN_CHECK;
  process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;
  process.env.MONO_HOST = "cli";
  process.env.MONO_CLAUDE_LOGIN_CHECK = "off";
  t.after(() => {
    process.env.PATH = prevPath;
    if (prevHost === undefined) delete process.env.MONO_HOST; else process.env.MONO_HOST = prevHost;
    if (prevLogin === undefined) delete process.env.MONO_CLAUDE_LOGIN_CHECK; else process.env.MONO_CLAUDE_LOGIN_CHECK = prevLogin;
  });
  registerFixtureCatalog(productsRoot, { t });
  const packRoot = fixturePack();

  // Prepare minimal valid pack + config + pins so resumeWorker runs end-to-end.
  const evidenceRoot = path.join(base, "evidence");
  fs.mkdirSync(evidenceRoot, { recursive: true });
  const cfgFile = path.join(base, "config.json");
  atomicJson(cfgFile, { projectName: "Test", orchestration: { transport: "codex-cli", dispatch: { evidenceRoot } } });
  const pinsFile = path.join(root, "dispatch", "MONO-826-a1", "pins.json");
  fs.mkdirSync(path.dirname(pinsFile), { recursive: true });
  const { readJson: _, ...rt } = await import("./runtime.mjs");
  const packId = rt.packLayout(packRoot).identity();
  const route = rt.resolveRole("worker-default", {}, { packRoot, host: "codex" });
  const modelRoutes = { roles: { "worker-default": route } };
  const gitDir = fs.realpathSync(path.join(worktree, ".git"));
  const grants = [worktree, path.join(root, "reports"), gitDir];
  atomicJson(path.join(root, "workers.json"), {
    "MONO-826": {
      issue: "MONO-826", stage: "mono-deliver", transport: "codex-cli", attempt: 1,
      ...packId, packRoot, skillsRoot: packRoot, config: cfgFile, evidenceRoot,
      pid: 999_999_112, procStart: "Tue Dec 22 09:00:00 2026",
      thread_id: "t-826", worktree, branch: "mono/test", log: resumeLog,
      model_policy: { role: "worker-default", model: route.model, effort: route.effort },
      model_launch: { case: "codex-cli", model_parameter: route.model, effort_parameter: route.effort, effort_source: "explicit", actual_model: null, evidence: "test" },
      modelRoutes,
      capsule: { writable_roots: grants },
      writable_roots: grants,
      workerWritableRoots: grants,
      stopRequested: {
        at: new Date(Date.now() - 60_000).toISOString(), reason: "manual stop", by: "orchestrator",
        pid: 999_999_112, procStart: "Tue Dec 22 09:00:00 2026",
      },
    },
  });

  await resumeWorker({ root, issue: "MONO-826", resumeFile });
  const afterResume = readJson(path.join(root, "workers.json"))["MONO-826"];
  assert.equal(afterResume.stopRequested, undefined, "resumeWorker must clear stopRequested on the resumed entry");
  assert.notEqual(afterResume.pid, 999_999_112);
  // Wait for the fake codex process to exit mid-turn (simulated crash), age log, verify EVENT:dead fires.
  await gone(afterResume.pid);
  const old = new Date(Date.now() - 400_000);
  fs.utimesSync(resumeLog, old, old);
  const outResumed = watchOnce(root);
  assert.match(outResumed, /EVENT:dead MONO-826\b/, "crash of manually resumed process must emit EVENT:dead:\n" + outResumed);
});

test("MONO-847 regression (blocker 1 & U5): 60m silent live worker (e.g. in-flight MCP call) emits one advisory EVENT:long-command without any signal and never repeats unchanged events", { skip: skipProc }, async t => {
  const root = makeRoot(t);
  const child = spawnDetachedSleeper(t);
  const start = processStart(child.pid);
  const startEpoch = processStartEpoch(child.pid);
  assert.ok(start);

  const issue = "MONO-830";
  const log = path.join(root, "logs", `${issue}-mono-deliver-a1.jsonl`);
  // Real progress happened 65 minutes ago (simulating an in-flight MCP call with no command_execution);
  // a reconnect error landed 5 seconds ago.
  const oldProgressAt = new Date(Date.now() - 65 * 60 * 1000).toISOString();
  writeJsonl(log, [
    { type: "thread.started", thread_id: "t-mcp", timestamp: oldProgressAt },
    { type: "turn.started", timestamp: oldProgressAt },
    { type: "item.completed", item: { type: "agent_message", text: "calling MCP tool" }, timestamp: oldProgressAt },
    { type: "error", message: "Reconnecting... 4/5 (stream disconnected before completion)" },
  ], 5);

  // Also add a dead crashed worker to verify U5 non-repeating emission across scans.
  const deadLog = path.join(root, "logs", "MONO-831-mono-deliver-a1.jsonl");
  writeJsonl(deadLog, [{ type: "thread.started", thread_id: "t-dead" }, { type: "turn.started" }], 400);

  atomicJson(path.join(root, "workers.json"), {
    [issue]: {
      issue, stage: "mono-deliver", transport: "codex-cli", attempt: 1,
      pid: child.pid, processGroup: child.pid, procStart: start, procStartEpoch: startEpoch,
      thread_id: "t-mcp", log,
    },
    "MONO-831": {
      issue: "MONO-831", stage: "mono-deliver", transport: "codex-cli", attempt: 1,
      pid: 999_999_970, procStart: "old", thread_id: "t-dead", log: deadLog,
    },
  });

  const powerLog = path.join(root, "no-sleep-pmset.log");
  fs.writeFileSync(powerLog, "2026-01-01 00:00:00 +0000 Start               \tpowerd process is started\n");
  const watcher = spawn(process.execPath, [watchScript, "--root", root, "--interval-sec", "1"], {
    cwd: checkout, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, MONO_POWER_LOG_FILE: powerLog },
  });
  let stdout = "";
  let stderr = "";
  watcher.stdout.on("data", chunk => { stdout += chunk.toString(); });
  watcher.stderr.on("data", chunk => { stderr += chunk.toString(); });
  t.after(() => { try { watcher.kill("SIGTERM"); } catch {} });

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline && (!stdout.includes(`EVENT:long-command ${issue}`) || !stdout.includes("EVENT:dead MONO-831"))) {
    await sleep(100);
  }
  // Let two more ticks run to confirm no kill, no stopRequested, and U5 no duplicate emission.
  await sleep(2200);
  watcher.kill("SIGTERM");
  await new Promise(resolve => watcher.once("exit", resolve));

  assert.equal(alive(child.pid), true, "watcher must NEVER kill a live worker on a timer");
  assert.equal(readJson(path.join(root, "workers.json"))[issue]?.stopRequested, undefined, "timer warning must not stamp stopRequested");
  assert.equal((stdout.match(new RegExp(`EVENT:long-command ${issue}`, "g")) ?? []).length, 1, stdout + "\nSTDERR:\n" + stderr);
  assert.doesNotMatch(stdout, new RegExp(`EVENT:hung ${issue}`), stdout);
  assert.equal((stdout.match(/EVENT:dead MONO-831\b/g) ?? []).length, 1, stdout);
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
  assert.equal(alive(child.pid), true, "long-command must never kill the running worker");
});

test("MONO-1125: watcher tracks unified mono-deliver.json across code, parked, and green ship without suppressing EVENT:report", t => {
  const root = makeRoot(t, "mono-1125-watch-");
  const id = { packVersion: "test", sourceCommit: "a".repeat(40), surfaceRevision: 6 };
  const worktree = path.join(root, "repo"), reports = path.join(root, "reports");
  fs.mkdirSync(worktree, { recursive: true });
  const head = "d".repeat(40);
  const spawnedAt = new Date(Date.now() - 300_000).toISOString();
  const publishedAt = new Date(Date.now() - 20_000).toISOString();
  const makeLog = (issue, lines) => {
    const file = path.join(root, "logs", `${issue}-mono-deliver-a1.jsonl`);
    writeJsonl(file, lines, 200);
    return file;
  };
  const touchFresh = (file, log) => {
    const ts = new Date(Math.ceil(fs.statSync(log).birthtimeMs) + 10);
    fs.utimesSync(file, ts, ts);
  };

  // 1. Intermediate code phase in unified mono-deliver.json -> EVENT:phase only (no report/green/parked).
  const codeLog = makeLog("MONO-851", [{ type: "thread.started", thread_id: "t-1" }, { type: "turn.started" }]);
  const codeFile = path.join(reports, "MONO-851-mono-deliver.json");
  atomicJson(codeFile, {
    ...id, issue: "MONO-851", stage: "mono-deliver", attempt: 1, phase: "code", sequence: 1, kind: "phase",
    head, phase_result: "implemented-needs-preflight", summary: "ok", not_built: [], not_verified: [],
    criteria: [{ criterion: "C1", done: true, outcome: "confirmed", proof: "p", result: "r", head, worktree_fingerprint: "e".repeat(64) }],
    publishedAt, capsule: { phase: "code", head, decisions: [], writable_roots: [reports, worktree] },
  });
  touchFresh(codeFile, codeLog);

  // 2. Parked unified mono-deliver.json -> EVENT:phase + EVENT:parked, never EVENT:dead.
  const parkedLog = makeLog("MONO-852", [{ type: "thread.started", thread_id: "t-2" }, { type: "turn.started" }]);
  const parkedFile = path.join(reports, "MONO-852-mono-deliver.json");
  atomicJson(parkedFile, {
    ...id, issue: "MONO-852", stage: "mono-deliver", attempt: 1, phase: "code", sequence: 1, kind: "phase",
    head, status: "parked", reason: "needs-decision", text: "owner choice", next: "orchestrator",
    publishedAt, capsule: { phase: "code", head, decisions: [], writable_roots: [reports, worktree] },
  });
  touchFresh(parkedFile, parkedLog);

  // 3. Green ship in unified mono-deliver.json (sequence=2) -> EVENT:phase + EVENT:report + EVENT:green, never EVENT:dead.
  const shipLog = makeLog("MONO-853", [{ type: "thread.started", thread_id: "t-3" }, { type: "turn.completed" }]);
  const shipFile = path.join(reports, "MONO-853-mono-deliver.json");
  atomicJson(shipFile, {
    ...id, issue: "MONO-853", stage: "mono-deliver", attempt: 1, phase: "ship", sequence: 2, kind: "phase",
    head, status: "green", phase_result: "green", prReport: { repo: "o/r", pr: 11, head }, text: "ok", next: "mono:deploy",
    publishedAt, capsule: { phase: "ship", head, decisions: [], writable_roots: [reports, worktree] },
  });
  touchFresh(shipFile, shipLog);

  atomicJson(path.join(root, "workers.json"), {
    "MONO-851": { issue: "MONO-851", stage: "mono-deliver", transport: "codex-cli", attempt: 1, ...id, pid: 999_999_851, procStart: "old", thread_id: "t-1", worktree, log: codeLog, spawned_at: spawnedAt },
    "MONO-852": { issue: "MONO-852", stage: "mono-deliver", transport: "codex-cli", attempt: 1, ...id, pid: 999_999_852, procStart: "old", thread_id: "t-2", worktree, log: parkedLog, spawned_at: spawnedAt },
    "MONO-853": { issue: "MONO-853", stage: "mono-deliver", transport: "codex-cli", attempt: 1, ...id, pid: 999_999_853, procStart: "old", thread_id: "t-3", worktree, log: shipLog, spawned_at: spawnedAt },
  });

  const out = watchOnce(root);
  assert.match(out, /EVENT:phase MONO-851 phase code sequence 1:/, out);
  assert.doesNotMatch(out, /EVENT:(report|green|parked) MONO-851\b/, out);
  assert.match(out, /EVENT:phase MONO-852 phase code sequence 1:/, out);
  assert.match(out, /EVENT:parked MONO-852\b/, out);
  assert.doesNotMatch(out, /EVENT:dead MONO-852\b/, out);
  assert.match(out, /EVENT:phase MONO-853 phase ship sequence 2:/, out);
  assert.match(out, /EVENT:report MONO-853\b/, out);
  assert.match(out, /EVENT:green MONO-853\b/, out);
  assert.doesNotMatch(out, /EVENT:dead MONO-853\b/, out);
});

test("MONO-1125 blocker 1: intermediate code/preflight unified report with status=green does not mask worker death", t => {
  const root = makeRoot(t, "mono-1125-death-");
  const id = { packVersion: "test", sourceCommit: "a".repeat(40), surfaceRevision: 6 };
  const worktree = path.join(root, "repo"), reports = path.join(root, "reports");
  fs.mkdirSync(worktree, { recursive: true });
  const head = "d".repeat(40);
  const spawnedAt = new Date(Date.now() - 300_000).toISOString();
  const publishedAt = new Date(Date.now() - 20_000).toISOString();
  const workers = {};
  for (const [issue, phase, pid] of [["MONO-854", "code", 999_999_854], ["MONO-855", "preflight", 999_999_855]]) {
    const log = path.join(root, "logs", `${issue}-mono-deliver-a1.jsonl`);
    writeJsonl(log, [{ type: "thread.started", thread_id: `t-${issue}` }, { type: "turn.started" }], 200);
    const file = path.join(reports, `${issue}-mono-deliver.json`);
    atomicJson(file, {
      ...id, issue, stage: "mono-deliver", attempt: 1, phase, sequence: 1, kind: "phase",
      head, status: "green", phase_result: phase === "code" ? "in-progress" : "ready",
      publishedAt, capsule: { phase, head, decisions: [], writable_roots: [reports, worktree] },
    });
    const ts = new Date(Math.ceil(fs.statSync(log).birthtimeMs) + 10);
    fs.utimesSync(file, ts, ts);
    workers[issue] = { issue, stage: "mono-deliver", transport: "codex-cli", attempt: 1, ...id, pid, procStart: "old", thread_id: `t-${issue}`, worktree, log, spawned_at: spawnedAt };
  }
  atomicJson(path.join(root, "workers.json"), workers);

  const out = watchOnce(root);
  for (const issue of ["MONO-854", "MONO-855"]) {
    assert.match(out, new RegExp(`EVENT:phase ${issue}\\b`), out);
    assert.match(out, new RegExp(`EVENT:dead ${issue}\\b`), `crashed worker after intermediate green phase must emit EVENT:dead:\n${out}`);
    assert.doesNotMatch(out, new RegExp(`EVENT:(report|green) ${issue}\\b`), out);
  }
});

test("MONO-1168: without --repeat-sec, halt and idle re-emit after state clears, ignore unreadable files, stay quiet while unchanged, and --help matches", t => {
  const root = makeRoot(t, "mono-1168-watch-");
  const controlFile = path.join(root, "control.json");
  const workersFile = path.join(root, "workers.json");
  const powerLog = path.join(root, "no-sleep-pmset.log");
  fs.writeFileSync(powerLog, "2026-01-01 00:00:00 +0000 Start               \tpowerd process is started\n");

  const startWall = Date.now();
  const pastIdle = new Date(startWall - 400_000);
  atomicJson(controlFile, { state: "active", halt: true });
  atomicJson(workersFile, {});
  fs.utimesSync(workersFile, pastIdle, pastIdle);

  const runner = path.join(root, "reemit-clock.mjs");
  fs.writeFileSync(runner, `import fs from "node:fs";
import path from "node:path";
const root = ${JSON.stringify(root)};
const controlFile = path.join(root, "control.json");
const workersFile = path.join(root, "workers.json");
let clock = ${startWall};
Date.now = () => clock;
const setJson = (file, value, mtimeMs = clock) => {
  fs.writeFileSync(file, JSON.stringify(value));
  const at = new Date(mtimeMs);
  fs.utimesSync(file, at, at);
};
globalThis.setInterval = scan => {
  // Scan 1 already ran at startup: halt=true emits EVENT:halt (updates lastEventAtMs).
  console.log("MARK:1");
  // Scan 2: +400s -> idle threshold elapsed -> emits 1st EVENT:idle; halt still active -> no repeat.
  clock += 400_000; scan();
  console.log("MARK:2");
  // Scan 3: +600s unchanged active states -> neither halt nor idle repeats without --repeat-sec.
  clock += 600_000; scan();
  console.log("MARK:3");
  // Scan 4: unreadable control.json and workers.json -> must NOT clear emittedAt keys.
  fs.writeFileSync(controlFile, "{broken");
  fs.writeFileSync(workersFile, "{broken");
  clock += 60_000; scan();
  // Scan 5: files readable again with same active halt/idle -> still no repeat.
  setJson(controlFile, { state: "active", halt: true });
  setJson(workersFile, {}, clock - 400_000);
  clock += 600_000; scan();
  console.log("MARK:5");
  // Scan 6: halt cleared and a worker is registered -> keys reset.
  setJson(controlFile, { state: "active", halt: false });
  setJson(workersFile, { "MONO-1": { issue: "MONO-1", stage: "mono-deliver", transport: "fallback" } });
  clock += 60_000; scan();
  // Scan 7: second halt + empty registry (idle threshold not elapsed yet) -> 2nd halt, still 1 idle.
  setJson(controlFile, { state: "active", halt: true });
  setJson(workersFile, {}, clock);
  clock += 60_000; scan();
  console.log("MARK:7");
  // Scan 8: +400s -> idle threshold elapsed for second empty period -> 2nd idle; halt unchanged -> still 2 halts.
  clock += 400_000; scan();
  console.log("MARK:8");
  // Scan 9: +600s -> both states persist -> no repeat without --repeat-sec.
  clock += 600_000; scan();
  console.log("MARK:9");
  process.exit(0);
};
await import(${JSON.stringify(pathToFileURL(watchScript).href)});
`);

  const res = spawnSync(process.execPath, [runner, "--root", root, "--idle-sec", "300"], {
    cwd: checkout, encoding: "utf8", timeout: 15_000,
    env: { ...process.env, MONO_POWER_LOG_FILE: powerLog },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const upTo = mark => res.stdout.slice(0, res.stdout.indexOf(`MARK:${mark}`));
  const count = (text, re) => (text.match(re) ?? []).length;
  assert.deepEqual([count(upTo(1), /EVENT:halt\b/g), count(upTo(1), /EVENT:idle\b/g)], [1, 0], res.stdout);
  assert.deepEqual([count(upTo(2), /EVENT:halt\b/g), count(upTo(2), /EVENT:idle\b/g)], [1, 1], "first idle fires once threshold elapses");
  assert.deepEqual([count(upTo(3), /EVENT:halt\b/g), count(upTo(3), /EVENT:idle\b/g)], [1, 1], "unchanged state must not repeat");
  assert.deepEqual([count(upTo(5), /EVENT:halt\b/g), count(upTo(5), /EVENT:idle\b/g)], [1, 1], "unreadable files must not reset state");
  assert.deepEqual([count(upTo(7), /EVENT:halt\b/g), count(upTo(7), /EVENT:idle\b/g)], [2, 1], "second halt re-emits after clear");
  assert.deepEqual([count(upTo(8), /EVENT:halt\b/g), count(upTo(8), /EVENT:idle\b/g)], [2, 2], "second idle re-emits after worker clears idle");
  assert.deepEqual([count(upTo(9), /EVENT:halt\b/g), count(upTo(9), /EVENT:idle\b/g)], [2, 2], "second active state must not repeat");

  const help = spawnSync(process.execPath, [watchScript, "--help"], { cwd: checkout, encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stderr, /--repeat-sec.*once per state/i, help.stderr);
});

test("MONO-1391: Claude command past 60m with tool_progress liveness pings emits long-command once per command without killing", { skip: skipProc }, async t => {
  const root = makeRoot(t, "mono-1391-stuck-");
  const child = spawnDetachedSleeper(t);
  const start = processStart(child.pid);
  const startEpoch = processStartEpoch(child.pid);
  assert.ok(start);

  const issue = "MONO-1391";
  const threadId = "s-claude-stuck";
  const log = path.join(root, "logs", `${issue}-mono-deliver-a1.jsonl`);
  const powerLog = path.join(root, "no-sleep-pmset.log");
  fs.writeFileSync(powerLog, "2026-01-01 00:00:00 +0000 Start               \tpowerd process is started\n");

  const startWall = Date.now();
  const initLines = [
    { type: "mono.worker-instance", issue, attempt: 1, thread_id: threadId, pid: child.pid, procStart: start },
    { type: "system", subtype: "init", session_id: threadId, model: "fixture-model" },
    { type: "assistant", session_id: threadId, message: { content: [{ type: "tool_use", id: "call-1", name: "Bash", input: { command: "cat > /tmp/x.py" } }] } },
  ];
  fs.writeFileSync(log, initLines.map(e => JSON.stringify(e)).join("\n") + "\n");
  fs.utimesSync(log, new Date(startWall), new Date(startWall));

  atomicJson(path.join(root, "workers.json"), {
    [issue]: {
      issue, stage: "mono-deliver", transport: "claude-cli", attempt: 1,
      pid: child.pid, processGroup: child.pid, procStart: start, procStartEpoch: startEpoch,
      thread_id: threadId, log,
    },
  });

  const runner = path.join(root, "stuck-clock.mjs");
  fs.writeFileSync(runner, `import fs from "node:fs";
const log = ${JSON.stringify(log)};
const threadId = ${JSON.stringify(threadId)};
let clock = ${startWall};
Date.now = () => clock;
const append = (event) => {
  fs.appendFileSync(log, JSON.stringify(event) + "\\n");
  const at = new Date(clock);
  fs.utimesSync(log, at, at);
};
globalThis.setInterval = scan => {
  // 30s..59m30s: repeated liveness-only tool_progress pings keep log mtime fresh (ageSec = 0).
  clock += 30 * 1000;
  append({ type: "tool_progress", session_id: threadId, tool_use_id: "call-1", elapsed_time_seconds: 30 });
  scan();
  clock += 59 * 60 * 1000;
  append({ type: "tool_progress", session_id: threadId, tool_use_id: "call-1", elapsed_time_seconds: 3570 });
  scan();
  console.log("MARK:before-60m");

  // 60m00s: still receiving fresh tool_progress ping -> must emit EVENT:long-command once.
  clock += 30 * 1000;
  append({ type: "tool_progress", session_id: threadId, tool_use_id: "call-1", elapsed_time_seconds: 3600 });
  scan();
  console.log("MARK:at-60m");

  // 75m00s: further liveness pings must NOT repeat long-command for call-1.
  clock += 15 * 60 * 1000;
  append({ type: "tool_progress", session_id: threadId, tool_use_id: "call-1", elapsed_time_seconds: 4500 });
  scan();
  console.log("MARK:at-75m");

  // call-1 finishes and call-2 starts in the same turn -> call-2 gets its own 60m window and one alert.
  clock += 60 * 1000;
  append({ type: "user", session_id: threadId, message: { content: [{ type: "tool_result", tool_use_id: "call-1", content: "done" }] } });
  append({ type: "assistant", session_id: threadId, message: { content: [{ type: "tool_use", id: "call-2", name: "Bash", input: { command: "cat > /tmp/y.py" } }] } });
  scan();
  clock += 59 * 60 * 1000 + 30 * 1000;
  append({ type: "tool_progress", session_id: threadId, tool_use_id: "call-2", elapsed_time_seconds: 3570 });
  scan();
  console.log("MARK:cmd2-before-60m");

  clock += 30 * 1000;
  append({ type: "tool_progress", session_id: threadId, tool_use_id: "call-2", elapsed_time_seconds: 3600 });
  scan();
  console.log("MARK:cmd2-at-60m");

  clock += 5 * 60 * 1000;
  append({ type: "tool_progress", session_id: threadId, tool_use_id: "call-2", elapsed_time_seconds: 3900 });
  scan();
  console.log("MARK:cmd2-after-60m");
  process.exit(0);
};
await import(${JSON.stringify(pathToFileURL(watchScript).href)});
`);

  const res = spawnSync(process.execPath, [runner, "--root", root], {
    cwd: checkout, encoding: "utf8", timeout: 15_000,
    env: { ...process.env, MONO_POWER_LOG_FILE: powerLog },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const upTo = mark => res.stdout.slice(0, res.stdout.indexOf(`MARK:${mark}`));
  const count = (text, re) => (text.match(re) ?? []).length;

  assert.equal(count(upTo("before-60m"), /EVENT:(long-command|deadline|dead)\b/g), 0, res.stdout);
  assert.equal(count(upTo("at-60m"), new RegExp(`EVENT:long-command ${issue}\\b`, "g")), 1, res.stdout);
  assert.match(upTo("at-60m"), /идёт команда дольше 60 минут/, res.stdout);
  assert.equal(count(upTo("at-75m"), new RegExp(`EVENT:long-command ${issue}\\b`, "g")), 1, "must not repeat for the same command:\n" + res.stdout);
  assert.equal(count(upTo("cmd2-before-60m"), new RegExp(`EVENT:long-command ${issue}\\b`, "g")), 1, "second command starts a fresh 60m clock:\n" + res.stdout);
  assert.equal(count(upTo("cmd2-at-60m"), new RegExp(`EVENT:long-command ${issue}\\b`, "g")), 2, "second stuck command must emit once:\n" + res.stdout);
  assert.equal(count(upTo("cmd2-after-60m"), new RegExp(`EVENT:long-command ${issue}\\b`, "g")), 2, "second command must not repeat:\n" + res.stdout);
  assert.equal(count(res.stdout, /EVENT:(deadline|dead)\b/g), 0, res.stdout);
  assert.equal(alive(child.pid), true, "watcher must never kill a running worker");
  assert.equal(readJson(path.join(root, "workers.json"))[issue]?.stopRequested, undefined, "watcher must not stamp stopRequested");
});

test("MONO-1391: long commands writing real output (Claude, Codex, Antigravity) avoid false long-command alerts", { skip: skipProc }, async t => {
  const root = makeRoot(t, "mono-1391-output-");
  const child = spawnDetachedSleeper(t);
  const start = processStart(child.pid);
  const startEpoch = processStartEpoch(child.pid);
  assert.ok(start);

  const powerLog = path.join(root, "no-sleep-pmset.log");
  fs.writeFileSync(powerLog, "2026-01-01 00:00:00 +0000 Start               \tpowerd process is started\n");
  const startWall = Date.now();

  const claudeLog = path.join(root, "logs", "MONO-1392-mono-deliver-a1.jsonl");
  const codexLog = path.join(root, "logs", "MONO-1393-mono-deliver-a1.jsonl");
  const agyLog = path.join(root, "logs", "MONO-1394-mono-deliver-a1.jsonl");

  const writeInitial = (file, events) => {
    fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join("\n") + "\n");
    fs.utimesSync(file, new Date(startWall), new Date(startWall));
  };
  writeInitial(claudeLog, [
    { type: "mono.worker-instance", issue: "MONO-1392", attempt: 1, thread_id: "s-claude-out", pid: child.pid, procStart: start },
    { type: "system", subtype: "init", session_id: "s-claude-out", model: "fixture-model" },
    { type: "assistant", session_id: "s-claude-out", message: { content: [{ type: "tool_use", id: "bash-out", name: "Bash", input: { command: "node scripts/verify.mjs" } }] } },
  ]);
  writeInitial(codexLog, [
    { type: "thread.started", thread_id: "t-codex-out" },
    { type: "item.started", item: { type: "command_execution", id: "cmd-out", command: "node scripts/verify.mjs" } },
  ]);
  writeInitial(agyLog, [
    { event: "init", conversation_id: "c-agy-out", init: { model: "gemini-4-neon-high" } },
    { event: "step_update", step_update: { conversation_id: "c-agy-out", step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "node scripts/verify.mjs" } } } },
  ]);

  atomicJson(path.join(root, "workers.json"), {
    "MONO-1392": { issue: "MONO-1392", stage: "mono-deliver", transport: "claude-cli", attempt: 1, pid: child.pid, processGroup: child.pid, procStart: start, procStartEpoch: startEpoch, thread_id: "s-claude-out", log: claudeLog },
    "MONO-1393": { issue: "MONO-1393", stage: "mono-deliver", transport: "codex-cli", attempt: 1, pid: child.pid, processGroup: child.pid, procStart: start, procStartEpoch: startEpoch, thread_id: "t-codex-out", log: codexLog },
    "MONO-1394": { issue: "MONO-1394", stage: "mono-deliver", transport: "agy-cli", attempt: 1, pid: child.pid, processGroup: child.pid, procStart: start, procStartEpoch: startEpoch, thread_id: "c-agy-out", log: agyLog, logOffset: 0 },
  });

  const runner = path.join(root, "output-clock.mjs");
  fs.writeFileSync(runner, `import fs from "node:fs";
const claudeLog = ${JSON.stringify(claudeLog)};
const codexLog = ${JSON.stringify(codexLog)};
const agyLog = ${JSON.stringify(agyLog)};
let clock = ${startWall};
Date.now = () => clock;
const append = (file, event) => {
  fs.appendFileSync(file, JSON.stringify(event) + "\\n");
  const at = new Date(clock);
  fs.utimesSync(file, at, at);
};
globalThis.setInterval = scan => {
  // Minute 35: real output across all 3 transports.
  clock += 35 * 60 * 1000;
  append(claudeLog, { type: "tool_progress", session_id: "s-claude-out", tool_use_id: "bash-out", elapsed_time_seconds: 2100, text: "passed shard 1\\n" });
  append(codexLog, { type: "item.updated", item: { type: "command_execution", id: "cmd-out", aggregated_output: "passed shard 1\\n" } });
  append(agyLog, { event: "step_update", step_update: { conversation_id: "c-agy-out", step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { output: "passed shard 1\\n" } } });
  scan();

  // Minute 65 (past 60m wall-clock, only 30m since real output): Claude gets liveness ping, Codex/Agy are quiet -> NO false alerts!
  clock += 30 * 60 * 1000;
  append(claudeLog, { type: "tool_progress", session_id: "s-claude-out", tool_use_id: "bash-out", elapsed_time_seconds: 3900 });
  scan();
  console.log("MARK:at-65m-with-output");

  // Minute 70: more real output across all 3 transports -> still NO false alerts!
  clock += 5 * 60 * 1000;
  append(claudeLog, { type: "tool_progress", session_id: "s-claude-out", tool_use_id: "bash-out", elapsed_time_seconds: 4200, text: "passed shard 2\\n" });
  append(codexLog, { type: "item.updated", item: { type: "command_execution", id: "cmd-out", aggregated_output: "passed shard 1\\npassed shard 2\\n" } });
  append(agyLog, { event: "step_update", step_update: { conversation_id: "c-agy-out", step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { output: "passed shard 1\\npassed shard 2\\n" } } });
  scan();
  console.log("MARK:at-70m-still-writing");

  // Minute 130 (60m after last real output at minute 70, with only a liveness ping on Claude): NOW all 3 fire once.
  clock += 60 * 60 * 1000;
  append(claudeLog, { type: "tool_progress", session_id: "s-claude-out", tool_use_id: "bash-out", elapsed_time_seconds: 7800 });
  scan();
  console.log("MARK:at-130m-hung-after-output");
  process.exit(0);
};
await import(${JSON.stringify(pathToFileURL(watchScript).href)});
`);

  const res = spawnSync(process.execPath, [runner, "--root", root], {
    cwd: checkout, encoding: "utf8", timeout: 15_000,
    env: { ...process.env, MONO_POWER_LOG_FILE: powerLog },
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const upTo = mark => res.stdout.slice(0, res.stdout.indexOf(`MARK:${mark}`));
  const after = mark => res.stdout.slice(res.stdout.indexOf(`MARK:${mark}`));
  const count = (text, re) => (text.match(re) ?? []).length;

  assert.equal(count(upTo("at-65m-with-output"), /EVENT:(long-command|deadline|dead)\b/g), 0, "must not false-alarm at 65m when real output happened at 35m:\n" + res.stdout);
  assert.equal(count(upTo("at-70m-still-writing"), /EVENT:(long-command|deadline|dead)\b/g), 0, res.stdout);
  for (const key of ["MONO-1392", "MONO-1393", "MONO-1394"]) {
    assert.equal(count(after("at-70m-still-writing"), new RegExp(`EVENT:long-command ${key}\\b`, "g")), 1, `expected one long-command for ${key} after 60m without real output:\n` + res.stdout);
  }
  assert.equal(alive(child.pid), true, "watcher must never kill live workers");
});

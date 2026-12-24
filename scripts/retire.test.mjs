// MONO-542 (AE3): retire.mjs on real process groups and files in a temporary root.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { test, atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SURFACE_REVISION, currentBootUuid, disableGitAutoMaintenance, processStart, processStartEpoch, readJson, withLock } from "./runtime.mjs";
import { retireState, retireFiles } from "./orchestrator/command-state.mjs";
import { checkStandaloneWorktree, groupState, isRepoWorktree, stopAttempt } from "./orchestrator/retire.mjs";
import { reviewSessionStore } from "./review-rounds.mjs";
import { workersLockFile } from "./orchestrator/launch.mjs";
import { guardScratch, processTableAvailable, reapScratch } from "./test-fixtures/fixture-processes.mjs";

const script = path.resolve("scripts/orchestrator/retire.mjs");
const skip = processTableAvailable() ? false : "process table unavailable (sandbox)";
const ISSUE = "MONO-777";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
// A killed child of this test process stays a zombie until the event loop reaps it.
const gone = async pid => { for (let i = 0; i < 60 && alive(pid); i++) await sleep(50); return !alive(pid); };
const FAKE = 4999990, FAKE_START = "Mon Jan  1 00:00:00 2024";
// A collector is confirmed only by a command that names its attempt, as the real one does.
const collectorArgs = ["collector.mjs", "start", "--root", "ROOT", "--issue", ISSUE, "--attempt", "1", "--foreground"];

const T0 = Date.UTC(2024, 0, 1);
const reviewerRecord = { pid: FAKE, group: FAKE, procStart: FAKE_START, procStartEpoch: T0 };
const member = (offset, fields = {}) => ({
  pid: FAKE + 1, group: FAKE, state: "S", procStart: new Date(T0 + offset).toISOString(),
  procStartEpoch: T0 + offset, command: "group fixture", ...fields
});

test("MONO-660 marks a leaderless group stopped only when every live member is proven foreign", async t => {
  const stopped = { ...reviewerRecord, stoppedEpoch: T0 + 60_500 };
  const late = member(3_600_000);
  const cases = [
    ["reused group an hour after the stop", stopped, [late], "stopped"],
    ["no stop stamp", reviewerRecord, [late], "unconfirmed"],
    ["same second", stopped, [member(60_000)], "unconfirmed"],
    ["next second", stopped, [member(61_000)], "stopped"],
    ["start predates the leader", reviewerRecord, [member(-1000)], "stopped"],
    ["still has a possible descendant", stopped, [late, member(5000, { pid: FAKE + 2 })], "unconfirmed"],
    ["unknown start epoch", stopped, [member(61_000, { procStartEpoch: null })], "unconfirmed"],
    ["only a zombie", reviewerRecord, [member(5000, { state: "Z+" })], "stopped"],
    ["live recorded leader", stopped, [member(0, { pid: FAKE })], "live"],
    ["live pid reused outside the group", reviewerRecord, [member(3_600_000, { pid: FAKE, group: FAKE + 2 }), late], "stopped"]
  ];
  for (const [name, record, rows, expected] of cases) {
    await t.test(name, () => assert.equal(groupState(record, rows), expected));
  }
});

test("MONO-660 retire reads reviewer stamps from the started file and never signals foreign members", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-retire-group-state-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const started = path.join(root, "consumed", `${ISSUE}-a1`, "collections", "round.json");
  const writeReviewer = reviewer => atomicJson(started, { reviewers: [reviewer] });
  const stamped = { ...reviewerRecord, stoppedEpoch: T0 + 60_000 };
  const late = member(3_600_000, { command: "unrelated app" });
  let rows = [late];
  const kill = t.mock.method(process, "kill", () => { rows = []; return true; });
  const stop = () => stopAttempt(root, ISSUE, 1, {}, { readProcessTable: () => rows });
  const stopped = [`reviewer round ${FAKE}`];

  writeReviewer(stamped);
  assert.deepEqual(await stop(), stopped);
  writeReviewer(reviewerRecord);
  await assert.rejects(stop(), error => {
    assert.match(error.message, /identity not confirmed/u);
    assert.ok(error.message.includes(`pid=${late.pid} start="${late.procStart}" command="unrelated app"`));
    return true;
  });

  writeReviewer(stamped);
  const sameSecond = member(60_000, { pid: FAKE + 2, command: "possible descendant" });
  const noEpoch = member(61_000, { pid: FAKE + 3, procStartEpoch: null, command: "unknown start" });
  rows = [late, sameSecond, noEpoch, member(-1000, { pid: FAKE + 4, command: "older process" }),
    member(1000, { pid: FAKE + 5, state: "Z", command: "zombie" })];
  await assert.rejects(stop(), error => {
    assert.match(error.message, /identity not confirmed/u);
    for (const row of [sameSecond, noEpoch]) {
      assert.ok(error.message.includes(`pid=${row.pid} start="${row.procStart}" command="${row.command}"`));
    }
    assert.doesNotMatch(error.message, /unrelated app|older process|zombie/u);
    return true;
  });

  rows = [member(61_000)];
  assert.deepEqual(await stop(), stopped);
  writeReviewer(reviewerRecord);
  rows = [member(-1000)];
  assert.deepEqual(await stop(), stopped);
  rows = [member(3_600_000, { pid: FAKE, group: FAKE + 2 }), late];
  assert.deepEqual(await stop(), stopped);
  assert.equal(kill.mock.callCount(), 0);

  rows = [member(0, { pid: FAKE }), member(5000)];
  assert.deepEqual(await stop(), stopped);
  assert.deepEqual(kill.mock.calls.map(call => call.arguments), [[-FAKE, "SIGTERM"]]);
});

function fixture(t) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-retire-"));
  guardScratch(scratch);
  t.after(async () => { await reapScratch(scratch, { graceMs: 0 }); fs.rmSync(scratch, { recursive: true, force: true }); });
  const root = path.join(scratch, "root"), worktree = path.join(scratch, "worktree"), bin = path.join(scratch, "bin");
  for (const dir of [root, path.join(root, "reports"), path.join(root, "logs"), path.join(worktree, ".orchestrator"), bin]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(scratch, "sleeper.mjs"), "setInterval(() => {}, 1000);\n");
  // A leader that leaves its child in its group and exits.
  fs.writeFileSync(path.join(scratch, "orphan.mjs"), `import { spawn } from "node:child_process";
spawn(process.execPath, [${JSON.stringify(path.join(scratch, "sleeper.mjs"))}], { stdio: "ignore" }); setTimeout(() => process.exit(0), 800);\n`);
  // A ps that also lists one fake process which never dies: a group that outlives the wait.
  fs.writeFileSync(path.join(bin, "ps"), `#!/usr/bin/env node
const { execFileSync } = require("node:child_process"), fs = require("node:fs"), path = require("node:path");
if (process.env.RETIRE_PS_STUB) process.exit(70); // never call itself
const self = fs.realpathSync(__filename);
const real = process.env.PATH.split(path.delimiter).map(dir => path.join(dir, "ps")).find(file => fs.existsSync(file) && fs.realpathSync(file) !== self);
const args = process.argv.slice(2), p = args.indexOf("-p");
if (p >= 0 && Number(args[p + 1]) === ${FAKE}) { console.log(${JSON.stringify(FAKE_START)}); process.exit(0); }
try { process.stdout.write(execFileSync(real, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, RETIRE_PS_STUB: "1" } })); }
catch (error) { process.stdout.write(error.stdout ?? ""); process.exit(error.status ?? 1); }
const format = args[args.indexOf("-axo") + 1];
if (args.includes("-axo")) console.log(format === "pid=,ppid=,pgid=,stat=,uid=,lstart=" ? "${FAKE} 1 ${FAKE} S " + process.getuid() + " ${FAKE_START}" : format === "pid=,lstart=" ? "${FAKE} ${FAKE_START}" : "${FAKE} fake");
`);
  fs.chmodSync(path.join(bin, "ps"), 0o755);
  const start = (file = "sleeper.mjs", args = []) => {
    const child = spawn(process.execPath, [path.join(scratch, file), ...args], { detached: true, stdio: "ignore" });
    child.unref();
    return { pid: child.pid, procStart: processStart(child.pid), processGroup: child.pid };
  };
  const worker = start();
  const entry = { issue: ISSUE, attempt: 1, stage: "mono-deliver", worktree, pid: worker.pid, procStart: worker.procStart, thread_id: "thread-1",
    packVersion: "fixture", surfaceRevision: 4, spawned_at: "2026-12-01T00:00:00Z", log: path.join(root, "logs", `${ISSUE}-mono-deliver-a1.jsonl`) };
  const workers = { [ISSUE]: entry, "MONO-5": { issue: "MONO-5", attempt: 1, stage: "mono-deliver", worktree: path.join(scratch, "other") } };
  atomicJson(path.join(root, "workers.json"), workers);
  atomicJson(path.join(root, "attempts.json"), { [ISSUE]: 1, "MONO-5": 1 });
  fs.writeFileSync(entry.log, "{\"type\":\"thread.started\"}\n");
  const report = (phase, attempt = 1, issue = ISSUE) => ({ issue, attempt, phase, kind: "phase" });
  atomicJson(path.join(root, "reports", `${ISSUE}-phase-code.json`), report("code"));
  atomicJson(path.join(root, "reports", `${ISSUE}-round-a1.json`), { issue: ISSUE, attempt: 1 });
  fs.writeFileSync(path.join(root, "reports", `${ISSUE}-collector-a1.log`), "started\n");
  fs.writeFileSync(path.join(root, "reports", `${ISSUE}-collector-a2.log`), "foreign attempt\n");
  fs.writeFileSync(path.join(root, "reports", `${ISSUE}-notes.txt`), "no attempt token, no report\n");
  atomicJson(path.join(root, "reports", "MONO-5-phase-code.json"), report("code", 1, "MONO-5"));
  atomicJson(path.join(root, "reports", "MONO-7770-phase-code.json"), report("code", 1, "MONO-7770"));
  atomicJson(path.join(worktree, ".orchestrator", `${ISSUE}-phase-preflight.json`), report("preflight"));
  atomicJson(path.join(worktree, ".orchestrator", `${ISSUE}-phase-ship.json`), report("ship", 2));
  const run = (env = {}, more = []) => spawnSync(process.execPath, [script, "--root", root, "--issue", ISSUE, "--attempt", "1", "--mode", "retry", ...more],
    { cwd: scratch, encoding: "utf8", env: { ...process.env, MONO_RETIRE_WAIT_MS: "400", MONO_HOUSEKEEP_BACKGROUND: "0", ...env } });
  const snapshot = () => {
    const files = {};
    const walk = dir => { for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
      const file = path.join(dir, name), stat = fs.lstatSync(file);
      if (stat.isDirectory()) walk(file); else if (dir !== root || !/\.lock(\.|$)/u.test(name)) files[path.relative(scratch, file)] = fs.readFileSync(file, "utf8");
    } };
    walk(root); walk(path.join(worktree, ".orchestrator"));
    return files;
  };
  return { scratch, root, worktree, bin, entry, workers, worker, start, run, snapshot };
}
const files = f => retireFiles(f.root, ISSUE, 1);
function assertRetired(f, result) {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.trim().split("\n").length, 1, "one summary line");
  assert.match(result.stdout, /^retire: MONO-777 a1 retired \(retry\)/u);
  const { archive, receipt, plan } = files(f);
  assert.deepEqual(fs.readdirSync(path.join(archive, "reports")).filter(name => !name.endsWith(".lock")).sort(), [`${ISSUE}-collector-a1.log`, `${ISSUE}-phase-code.json`, `${ISSUE}-round-a1.json`]);
  assert.deepEqual(fs.readdirSync(path.join(archive, "fallback")), [`${ISSUE}-phase-preflight.json`]);
  const archived = readJson(path.join(archive, "entry.json"));
  const { stopRequested, ...archivedRest } = archived;
  assert.deepEqual(archivedRest, f.entry);
  if (stopRequested) {
    assert.equal(stopRequested.by, "retire");
    assert.match(stopRequested.reason, /^retire:(?:retry|closeout)$/u);
    assert.ok(Date.parse(stopRequested.at));
  }
  const saved = readJson(receipt);
  assert.equal(saved.mode, "retry");
  assert.deepEqual(saved.left.sort(), [`fallback/${ISSUE}-phase-ship.json`, `reports/${ISSUE}-collector-a2.log`, `reports/${ISSUE}-notes.txt`]);
  assert.ok(readJson(plan).completedAt);
  // Foreign files stay; the counter, the logs and other Issues are untouched.
  for (const name of [`${ISSUE}-collector-a2.log`, `${ISSUE}-notes.txt`, "MONO-5-phase-code.json", "MONO-7770-phase-code.json"]) assert.ok(fs.existsSync(path.join(f.root, "reports", name)), name);
  assert.ok(fs.existsSync(path.join(f.worktree, ".orchestrator", `${ISSUE}-phase-ship.json`)));
  assert.deepEqual(readJson(path.join(f.root, "attempts.json")), { [ISSUE]: 1, "MONO-5": 1 });
  assert.ok(fs.existsSync(f.entry.log));
  const registry = readJson(path.join(f.root, "workers.json"));
  assert.equal(registry[ISSUE], undefined); assert.deepEqual(registry["MONO-5"], f.workers["MONO-5"]);
  assert.equal(fs.readFileSync(path.join(f.root, "ledger.md"), "utf8").match(/ RETIRED /gu).length, 1);
  for (const lock of ["deploy.lock", "dispatch.lock", "launch.lock"]) assert.ok(!fs.existsSync(path.join(f.root, lock)), lock);
  assert.deepEqual(retireState(f.root, ISSUE, 1), { unfinished: false, retired: true });
}
function assertUnchanged(f, before) {
  assert.deepEqual(f.snapshot(), before);
  for (const file of Object.values(files(f)).slice(1)) assert.ok(!fs.existsSync(file), file);
}
function assertUnchangedExceptStopRequested(f, before) {
  const after = f.snapshot();
  const regBefore = JSON.parse(before["root/workers.json"]);
  const regAfter = JSON.parse(after["root/workers.json"]);
  assert.equal(regAfter[ISSUE]?.stopRequested?.by, "retire", "retire must stamp stopRequested before signalling");
  assert.ok(Date.parse(regAfter[ISSUE].stopRequested.at));
  const { stopRequested: _ignored, ...restEntry } = regAfter[ISSUE];
  assert.deepEqual({ ...regAfter, [ISSUE]: restEntry }, regBefore);
  assert.deepEqual({ ...after, "root/workers.json": before["root/workers.json"] }, before);
  for (const file of Object.values(files(f)).slice(1)) assert.ok(!fs.existsSync(file), file);
}

test("AE3 retire a1 stops only its worker, archives its reports, writes the receipt and removes the entry last", { skip }, async t => {
  const f = fixture(t), bystander = f.start();
  assertRetired(f, f.run());
  assert.ok(await gone(f.worker.pid), "the worker group stopped");
  assert.ok(alive(bystander.pid), "another process untouched");
  assert.match(readJson(files(f).receipt).stopped.join(","), /worker/u);
});

test("AE3 retiring a1 again after a2 started reports a1 and changes nothing of a2", { skip }, async t => {
  const f = fixture(t);
  assertRetired(f, f.run());
  const a2 = { ...f.entry, attempt: 2, ...f.start() };
  atomicJson(path.join(f.root, "workers.json"), { ...readJson(path.join(f.root, "workers.json")), [ISSUE]: a2 });
  atomicJson(path.join(f.root, "attempts.json"), { [ISSUE]: 2, "MONO-5": 1 });
  atomicJson(path.join(f.root, "reports", `${ISSUE}-phase-code.json`), { issue: ISSUE, attempt: 2, phase: "code" });
  const before = f.snapshot();
  const again = f.run();
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /^retire: MONO-777 a1 retired \(retry\)/u);
  assert.deepEqual(f.snapshot(), before);
  assert.ok(alive(a2.pid), "a2 keeps working");
  // Never retired and not in the registry: said so, nothing changed.
  const other = spawnSync(process.execPath, [script, "--root", f.root, "--issue", ISSUE, "--attempt", "3", "--mode", "retry"], { cwd: f.scratch, encoding: "utf8", env: { ...process.env, MONO_HOUSEKEEP_BACKGROUND: "0" } });
  assert.equal(other.status, 0); assert.match(other.stdout, /a3 is not in the registry/u);
  assert.deepEqual(f.snapshot(), before);
});

for (const point of ["after-first-move", "after-receipt"]) test(`AE3 a retire process killed ${point} is finished by the same command without removing locks by hand`, { skip }, async t => {
  const f = fixture(t);
  const killed = f.run({ MONO_RETIRE_CRASH: point });
  assert.equal(killed.status, 2, killed.stdout + killed.stderr);
  assert.match(killed.stdout, /снятие не завершено/u);
  assert.equal(retireState(f.root, ISSUE, 1).unfinished, true);
  for (const lock of ["deploy.lock", "dispatch.lock", "launch.lock"]) assert.ok(fs.existsSync(path.join(f.root, lock)), `${lock} left by the killed process`);
  assertRetired(f, f.run());
});

test("AE3 a retire process killed after the first stop and before the plan changes nothing; the same command finishes", { skip }, async t => {
  const f = fixture(t), before = f.snapshot();
  const killed = f.run({ MONO_RETIRE_CRASH: "after-first-stop" });
  assert.equal(killed.status, 2, killed.stdout + killed.stderr);
  assert.ok(await gone(f.worker.pid));
  assertUnchangedExceptStopRequested(f, before);
  assertRetired(f, f.run());
  // The retry names the worker the killed run stopped.
  assert.deepEqual(readJson(files(f).receipt).stopped, ["worker"]);
});

test("AE3 identity not confirmed refuses before any signal; a dead leader with a live group refuses", { skip }, async t => {
  const f = fixture(t);
  const registry = readJson(path.join(f.root, "workers.json"));
  registry[ISSUE] = { ...f.entry, procStart: null }; atomicJson(path.join(f.root, "workers.json"), registry);
  let before = f.snapshot(), result = f.run();
  assert.equal(result.status, 2); assert.match(result.stdout, /снятие не завершено: worker \d+: identity not confirmed/u);
  assert.ok(alive(f.worker.pid), "no signal before identity"); assertUnchanged(f, before);
  const orphan = f.start("orphan.mjs");
  registry[ISSUE] = { ...f.entry, pid: orphan.pid, procStart: orphan.procStart }; atomicJson(path.join(f.root, "workers.json"), registry);
  await sleep(1500);
  before = f.snapshot(); result = f.run();
  assert.equal(result.status, 2); assert.match(result.stdout, /worker \d+: identity not confirmed/u); assertUnchanged(f, before);
});

test("AE3 collector with an active check: gate killed, a reviewer that outlives the wait gives code 2 and nothing changes; the retry finishes", { skip }, async t => {
  const f = fixture(t);
  const collector = f.start("sleeper.mjs", collectorArgs.map(arg => arg === "ROOT" ? f.root : arg)), gate = f.start();
  atomicJson(path.join(f.root, "reports", `${ISSUE}-collector-a1.lock`), { ...collector, ready: true, lockId: "fixture", gate });
  const started = path.join(f.root, "consumed", `${ISSUE}-a1`, "collections", "preflight-collect:x:1.json");
  atomicJson(started, { collectionId: "preflight-collect:x:1", launches: 1, gate, reviewers: [{ pid: FAKE, procStart: FAKE_START, group: FAKE }] });
  process.kill(-gate.pid, "SIGKILL"); await sleep(200);
  const before = f.snapshot();
  const result = f.run({ PATH: f.bin + path.delimiter + process.env.PATH });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stdout, /not stopped within the wait: reviewer preflight-collect:x:1 4999990/u);
  assert.match(result.stdout, /stopped: .*collector/u);
  assert.ok(await gone(collector.pid));
  // The collector is stopped by SIGKILL, so even its own lock in reports/ stays as it was.
  assertUnchangedExceptStopRequested(f, before);
  const done = f.run();
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.ok(await gone(f.worker.pid));
  assert.ok(fs.existsSync(path.join(files(f).archive, "reports", `${ISSUE}-collector-a1.lock`)));
  assert.deepEqual(readJson(files(f).receipt).stopped.sort(), ["collector", "gate preflight-collect:x:1", `reviewer preflight-collect:x:1 ${FAKE}`, "worker"].sort());
});

test("AE3 a collector lock naming a process whose command is not this attempt's collector refuses before any signal", { skip }, async t => {
  const f = fixture(t), other = f.start();
  atomicJson(path.join(f.root, "reports", `${ISSUE}-collector-a1.lock`), { ...other, ready: true, lockId: "planted" });
  const before = f.snapshot(), result = f.run();
  assert.equal(result.status, 2); assert.match(result.stdout, /collector \d+: identity not confirmed/u);
  assert.ok(alive(other.pid)); assert.ok(alive(f.worker.pid)); assertUnchanged(f, before);
});

test("AE3 a dead collector with a live gate: the gate is stopped and the retire finishes", { skip }, async t => {
  const f = fixture(t), collector = f.start("sleeper.mjs", collectorArgs.map(arg => arg === "ROOT" ? f.root : arg)), gate = f.start("sleeper.mjs", [path.join(f.root, "reports", `${ISSUE}-collector-a1-request.json`)]);
  atomicJson(path.join(f.root, "reports", `${ISSUE}-collector-a1.lock`), { ...collector, ready: true, lockId: "fixture", gate });
  process.kill(-collector.pid, "SIGKILL");
  assert.ok(await gone(collector.pid));
  assertRetired(f, f.run());
  assert.ok(await gone(gate.pid));
  assert.deepEqual(readJson(files(f).receipt).stopped.sort(), ["collector", "gate", "worker"]);
});

test("AE3 a replay never removes a newer file written at a moved path; a dead reclaimer's marker does not block", { skip }, async t => {
  const f = fixture(t);
  const killed = f.run({ MONO_RETIRE_CRASH: "after-first-move" });
  assert.equal(killed.status, 2);
  const moved = readJson(files(f).plan).moves[0];
  assert.ok(!fs.existsSync(moved.from) && fs.existsSync(moved.to));
  fs.writeFileSync(moved.from, "written by the next attempt\n");
  atomicJson(path.join(f.root, "deploy.lock.reclaim"), { pid: FAKE + 1, procStart: FAKE_START });
  const done = f.run();
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.equal(fs.readFileSync(moved.from, "utf8"), "written by the next attempt\n");
  assert.ok(readJson(files(f).receipt).left.some(name => name.includes(path.basename(moved.from)) && /newer than the move/u.test(name)));
  assert.ok(readJson(files(f).plan).completedAt);
  assert.equal(readJson(path.join(f.root, "workers.json"))[ISSUE], undefined);
});

test("AE3 a started installation wave holds the attempt until it closes; pending-install alone does not", { skip }, async t => {
  const f = fixture(t), sha = "f".repeat(40), record = { repo: "o/r", issue: ISSUE, attempt: 1, pr: 1, head: "a".repeat(40), mergeSha: "b".repeat(40), mergedAt: "2026-12-01T00:00:00Z" };
  atomicJson(path.join(f.root, "landing/pending-install.json"), [record]);
  atomicJson(path.join(f.root, "landing", `batch-${sha}.json`), { installSha: sha, records: [record] });
  const before = f.snapshot(), held = f.run();
  assert.equal(held.status, 2); assert.match(held.stdout, /started installation wave/u);
  assert.ok(alive(f.worker.pid)); assertUnchanged(f, before);
  atomicJson(path.join(f.root, "landing/installed", `${sha}.json`), { installSha: sha, records: [record] });
  assertRetired(f, f.run());
  // An ordinary pack PR waiting for a release (only pending-install.json) retires.
  const g = fixture(t);
  atomicJson(path.join(g.root, "landing/pending-install.json"), [record]);
  assertRetired(g, g.run());
});

test("AE3 retire of a pack release Issue and a foreign lock holder", { skip }, async t => {
  const f = fixture(t);
  const pins = path.join(f.root, "dispatch", `${ISSUE}-a1`, "pins.json");
  atomicJson(pins, { release: true, baseRef: "origin/main" });
  const registry = readJson(path.join(f.root, "workers.json"));
  f.entry.pins = { file: pins, digest: "fixture" }; registry[ISSUE] = f.entry; atomicJson(path.join(f.root, "workers.json"), registry);
  // A live deploy holding deploy.lock is never reclaimed: refused, nothing changed.
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const holding = withLock(path.join(f.root, "deploy.lock"), () => held);
  const before = f.snapshot(), refused = f.run();
  assert.equal(refused.status, 2); assert.match(refused.stdout, /operation locked/u); assertUnchanged(f, before);
  release(); await holding;
  assertRetired(f, f.run());
});

test("retire arguments: closeout needs its Linear link, retry refuses one", () => {
  const base = ["--root", "/tmp/x", "--issue", ISSUE, "--attempt", "1"];
  for (const args of [[...base, "--mode", "closeout"], [...base, "--mode", "retry", "--closeout", "https://linear.app/x"], [...base, "--mode", "other"], [...base, "--mode", "retry", "--repair", "bad"]]) {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: os.tmpdir(), encoding: "utf8", env: { ...process.env, MONO_HOUSEKEEP_BACKGROUND: "0" } });
    assert.equal(result.status, 1, args.join(" ")); assert.match(result.stderr, /retire:/u);
  }
});

test("a collector check records each reviewer group in its started file before the role gets its prompt", { skip }, async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-retire-reviewer-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const started = path.join(scratch, "started.json");
  atomicJson(started, { collectionId: "preflight-collect:x:1", launches: 1 });
  const { runInvocation } = await import("./code-review.mjs");
  const prior = process.env.MONO_REVIEW_PROCESSES_FILE;
  t.after(() => { if (prior === undefined) delete process.env.MONO_REVIEW_PROCESSES_FILE; else process.env.MONO_REVIEW_PROCESSES_FILE = prior; });
  process.env.MONO_REVIEW_PROCESSES_FILE = started;
  const role = { command: process.execPath, args: ["-e", "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(s))"], cwd: scratch, env: process.env };
  assert.equal((await runInvocation(role, "prompt", 10_000)).stdout, "prompt");
  const [reviewer] = readJson(started).reviewers;
  assert.ok(Number.isSafeInteger(reviewer.pid) && reviewer.group === reviewer.pid && reviewer.procStart);
  assert.equal(readJson(started).collectionId, "preflight-collect:x:1");
  // Without the variable (a check outside the collector) nothing is recorded.
  delete process.env.MONO_REVIEW_PROCESSES_FILE;
  await runInvocation(role, "again", 10_000);
  assert.equal(readJson(started).reviewers.length, 1);
  // A registration lock left by a holder that died is removed by pid and start time; a live holder's is kept.
  const { withReviewerLock } = await import("./code-review.mjs");
  fs.writeFileSync(`${started}.lock`, JSON.stringify({ pid: FAKE, procStart: FAKE_START, lockId: "dead" }));
  process.env.MONO_REVIEW_PROCESSES_FILE = started;
  assert.equal((await runInvocation(role, "after a dead holder", 10_000)).stdout, "after a dead holder");
  assert.equal(readJson(started).reviewers.length, 2);
  assert.ok(!fs.existsSync(`${started}.lock`));
  fs.writeFileSync(`${started}.lock`, JSON.stringify({ pid: process.pid, procStart: processStart(process.pid), lockId: "live" }));
  assert.throws(() => withReviewerLock(`${started}.lock`, () => {}, { tries: 3, delayMs: 1 }), /operation locked/u);
  assert.equal(readJson(`${started}.lock`).lockId, "live");
});

test("collectorStop with a verified identity refuses a lock that names another process, before any signal", { skip }, async t => {
  const f = fixture(t), verified = f.start(), planted = f.start();
  atomicJson(path.join(f.root, "reports", `${ISSUE}-collector-a1.lock`), { ...planted, ready: true, lockId: "swapped" });
  const { collectorStop, CollectorChanged } = await import("./orchestrator/collector.mjs");
  assert.throws(() => collectorStop({ root: f.root, issue: ISSUE, attempt: 1 }, "SIGKILL", { reclaimStale: false, expect: { pid: verified.pid, procStart: verified.procStart } }),
    error => error instanceof CollectorChanged && /refusing signal/u.test(error.message));
  await sleep(200);
  assert.ok(alive(planted.pid), "the process named by the swapped lock got no signal");
  assert.ok(alive(verified.pid));
  // The same identity passes and is signalled.
  collectorStop({ root: f.root, issue: ISSUE, attempt: 1 }, "SIGKILL", { reclaimStale: false, expect: { pid: planted.pid, procStart: planted.procStart } });
  assert.ok(await gone(planted.pid));
});

test("MONO-862 isRepoWorktree distinguishes own linked worktrees from foreign repos, plain dirs, symlinks and forged gitfiles", t => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-retire-iswt-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const gitEnv = disableGitAutoMaintenance({ PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_TEMPLATE_DIR: "" });
  const git = (cwd, ...args) => {
    const res = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], { env: gitEnv, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    return res.stdout.trim();
  };
  const initRepo = dir => {
    fs.mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
    git(dir, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "init");
  };
  const repoA = path.join(scratch, "repo-a"), repoB = path.join(scratch, "repo-b");
  initRepo(repoA); initRepo(repoB);
  const wt = path.join(repoA, ".worktrees", "Q-1");
  const sibling = path.join(repoA, ".worktrees", "Q-2");
  git(repoA, "worktree", "add", "-q", "-b", "mono/q-1", wt);
  git(repoA, "worktree", "add", "-q", "-b", "mono/q-2", sibling);

  assert.equal(isRepoWorktree(repoA, repoA), true);
  assert.equal(isRepoWorktree(repoA, wt), true);
  // Inherited GIT_DIR / GIT_COMMON_DIR must not spoof ownership.
  const prevGitDir = process.env.GIT_DIR, prevCommon = process.env.GIT_COMMON_DIR;
  t.after(() => {
    if (prevGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = prevGitDir;
    if (prevCommon === undefined) delete process.env.GIT_COMMON_DIR; else process.env.GIT_COMMON_DIR = prevCommon;
  });
  process.env.GIT_DIR = path.join(repoA, ".git");
  process.env.GIT_COMMON_DIR = path.join(repoA, ".git");
  assert.equal(isRepoWorktree(repoA, repoB), false);
  delete process.env.GIT_DIR; delete process.env.GIT_COMMON_DIR;

  // Linked worktree of repoB placed anywhere is rejected.
  const wtB = path.join(scratch, "wt-b");
  git(repoB, "worktree", "add", "-q", "-b", "mono/b", wtB);
  assert.equal(isRepoWorktree(repoA, wtB), false);

  // Symlink pointing to genuine worktree is rejected (even with a trailing slash).
  const linkWt = path.join(repoA, ".worktrees", "Q-link");
  fs.symlinkSync(wt, linkWt);
  assert.equal(isRepoWorktree(repoA, linkWt), false);
  assert.equal(isRepoWorktree(repoA, `${linkWt}/`), false);
  // Dangling symlink and missing path are rejected.
  const dangling = path.join(repoA, ".worktrees", "Q-dangling");
  fs.symlinkSync(path.join(scratch, "missing"), dangling);
  assert.equal(isRepoWorktree(repoA, dangling), false);
  assert.equal(isRepoWorktree(repoA, path.join(repoA, ".worktrees", "Q-missing")), false);

  // Plain subdir inside repoA is rejected.
  const plain = path.join(repoA, ".worktrees", "Q-plain");
  fs.mkdirSync(plain, { recursive: true });
  assert.equal(isRepoWorktree(repoA, plain), false);

  // Forged .git file pointing to repoA/.git or sibling's admin dir is rejected.
  fs.writeFileSync(path.join(plain, ".git"), "gitdir: ../../.git\n");
  assert.equal(isRepoWorktree(repoA, plain), false);
  fs.writeFileSync(path.join(plain, ".git"), fs.readFileSync(path.join(sibling, ".git"), "utf8"));
  assert.equal(isRepoWorktree(repoA, plain), false);

  // Symlinked .git inside directory is rejected.
  fs.rmSync(path.join(plain, ".git"));
  fs.symlinkSync(path.join(wt, ".git"), path.join(plain, ".git"));
  assert.equal(isRepoWorktree(repoA, plain), false);

  // Independent repo B at exact .worktrees/Q-1 path after removing genuine worktree is rejected.
  git(repoA, "worktree", "remove", "--force", wt);
  initRepo(wt);
  assert.equal(isRepoWorktree(repoA, wt), false);

  // Legacy entry without config fails closed even when repoA/.git/config is damaged.
  const savedGitConfig = fs.readFileSync(path.join(repoA, ".git", "config"), "utf8");
  fs.writeFileSync(path.join(repoA, ".git", "config"), "[broken\n");
  assert.throws(() => checkStandaloneWorktree({ worktree: wt }), /not a worktree/u);
  assert.throws(() => checkStandaloneWorktree({ worktree: `${wt}/` }), /not a worktree/u);
  // Missing worktree folder still passes without fallback reads.
  fs.rmSync(wt, { recursive: true, force: true });
  assert.doesNotThrow(() => checkStandaloneWorktree({ worktree: wt }));
  fs.writeFileSync(path.join(repoA, ".git", "config"), savedGitConfig);
  // Non-git fixture path (not under .worktrees and no .agents config) still passes.
  const nonGit = path.join(scratch, "worktree");
  fs.mkdirSync(nonGit, { recursive: true });
  assert.doesNotThrow(() => checkStandaloneWorktree({ worktree: nonGit }));
});

test("MONO-862 standalone retire checks Git worktree ownership before using fallback reports", { skip }, async t => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-retire-wt-")));
  guardScratch(scratch);
  t.after(async () => { await reapScratch(scratch, { graceMs: 0 }); fs.rmSync(scratch, { recursive: true, force: true }); });
  const gitEnv = disableGitAutoMaintenance({ PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_TEMPLATE_DIR: "" });
  const git = (cwd, ...args) => {
    const res = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], { env: gitEnv, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    return res.stdout.trim();
  };
  const initRepo = dir => {
    fs.mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
    git(dir, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "init");
  };
  const repoA = path.join(scratch, "repo-a"), root = path.join(scratch, "root");
  const worktree = path.join(repoA, ".worktrees", ISSUE);
  const config = path.join(repoA, ".agents", "mono-workflow.config.json");
  initRepo(repoA);
  atomicJson(config, { projectName: "demo" });
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  fs.writeFileSync(path.join(scratch, "sleeper.mjs"), "setInterval(() => {}, 1000);\n");
  const startWorker = () => {
    const child = spawn(process.execPath, [path.join(scratch, "sleeper.mjs")], { detached: true, stdio: "ignore" });
    child.unref();
    return { pid: child.pid, procStart: processStart(child.pid), processGroup: child.pid };
  };
  const runRetire = attempt => spawnSync(process.execPath, [script, "--root", root, "--issue", ISSUE, "--attempt", String(attempt), "--mode", "retry"],
    { cwd: scratch, encoding: "utf8", env: { ...process.env, MONO_RETIRE_WAIT_MS: "400", MONO_HOUSEKEEP_BACKGROUND: "0" } });

  const worker1 = startWorker();
  const entry1 = { issue: ISSUE, attempt: 1, stage: "mono-deliver", config, worktree, pid: worker1.pid, procStart: worker1.procStart,
    packVersion: "fixture", surfaceRevision: 4, spawned_at: "2026-12-01T00:00:00Z" };
  atomicJson(path.join(root, "workers.json"), { [ISSUE]: entry1 });
  atomicJson(path.join(root, "reports", `${ISSUE}-a1.json`), { issue: ISSUE, attempt: 1 });

  // 1. Independent Git repository B at A's worktree path: refused before stopping worker or moving B's report.
  initRepo(worktree);
  const foreignReport = path.join(worktree, ".orchestrator", `${ISSUE}-phase-preflight.json`);
  atomicJson(foreignReport, { issue: ISSUE, attempt: 1, phase: "preflight", foreign: true });
  let res = runRetire(1);
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stdout, /not a worktree/u);
  assert.ok(alive(worker1.pid), "worker must not be signalled on worktree mismatch");
  assert.deepEqual(readJson(foreignReport), { issue: ISSUE, attempt: 1, phase: "preflight", foreign: true });
  assert.equal(readJson(path.join(root, "workers.json"))[ISSUE]?.attempt, 1);

  // Crash-recovery plan replay referencing the replaced worktree is also refused before touching B.
  const planFile = retireFiles(root, ISSUE, 1).plan;
  atomicJson(planFile, {
    issue: ISSUE, attempt: 1, mode: "retry", entry: entry1, verdict: { head: null, run: null, rolledBack: [] },
    stopped: [], left: [], moves: [
      { from: foreignReport, to: path.join(retireFiles(root, ISSUE, 1).archive, "fallback", `${ISSUE}-phase-preflight.json`), digest: null },
    ],
  });
  res = runRetire(1);
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stdout, /not a worktree/u);
  assert.deepEqual(readJson(foreignReport), { issue: ISSUE, attempt: 1, phase: "preflight", foreign: true });
  fs.rmSync(planFile, { force: true });

  // 1b. Legacy entry without config when repoA/.git/config is damaged and repo B sits at .worktrees/<ISSUE>: also refused.
  const savedGitConfig = fs.readFileSync(path.join(repoA, ".git", "config"), "utf8");
  const { config: _omitConfig, ...legacyEntry } = entry1;
  atomicJson(path.join(root, "workers.json"), { [ISSUE]: legacyEntry });
  fs.writeFileSync(path.join(repoA, ".git", "config"), "[broken\n");
  res = runRetire(1);
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stdout, /not a worktree/u);
  assert.ok(alive(worker1.pid), "worker must not be signalled when legacy repo git config is damaged");
  assert.deepEqual(readJson(foreignReport), { issue: ISSUE, attempt: 1, phase: "preflight", foreign: true });
  assert.equal(readJson(path.join(root, "workers.json"))[ISSUE]?.attempt, 1);
  fs.writeFileSync(path.join(repoA, ".git", "config"), savedGitConfig);
  atomicJson(path.join(root, "workers.json"), { [ISSUE]: entry1 });

  // 2. Forged .git file pointing to repo A's .git: refused, file untouched.
  fs.rmSync(worktree, { recursive: true, force: true });
  atomicJson(foreignReport, { issue: ISSUE, attempt: 1, phase: "preflight", forged: true });
  fs.writeFileSync(path.join(worktree, ".git"), "gitdir: ../../.git\n");
  res = runRetire(1);
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.match(res.stdout, /not a worktree/u);
  assert.ok(alive(worker1.pid));
  assert.deepEqual(readJson(foreignReport), { issue: ISSUE, attempt: 1, phase: "preflight", forged: true });

  // 3. Genuine linked worktree of repo A: stops worker and archives fallback report.
  fs.rmSync(worktree, { recursive: true, force: true });
  git(repoA, "worktree", "add", "-q", "-b", `mono/${ISSUE.toLowerCase()}`, worktree);
  const ownReport = path.join(worktree, ".orchestrator", `${ISSUE}-phase-preflight.json`);
  atomicJson(ownReport, { issue: ISSUE, attempt: 1, phase: "preflight", own: true });
  res = runRetire(1);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(await gone(worker1.pid));
  assert.equal(fs.existsSync(ownReport), false);
  assert.deepEqual(readJson(path.join(retireFiles(root, ISSUE, 1).archive, "fallback", `${ISSUE}-phase-preflight.json`)),
    { issue: ISSUE, attempt: 1, phase: "preflight", own: true });
  assert.equal(readJson(path.join(root, "workers.json"))[ISSUE], undefined);

  // 4. Absent worktree folder: retirement succeeds cleanly.
  git(repoA, "worktree", "remove", "--force", worktree);
  assert.equal(fs.existsSync(worktree), false);
  const worker2 = startWorker();
  atomicJson(path.join(root, "workers.json"), { [ISSUE]: { ...entry1, attempt: 2, pid: worker2.pid, procStart: worker2.procStart } });
  atomicJson(path.join(root, "reports", `${ISSUE}-a2.json`), { issue: ISSUE, attempt: 2 });
  res = runRetire(2);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(await gone(worker2.pid));
  assert.ok(fs.existsSync(path.join(retireFiles(root, ISSUE, 2).archive, "reports", `${ISSUE}-a2.json`)));
  assert.equal(readJson(path.join(root, "workers.json"))[ISSUE], undefined);
});

test("MONO-1084 blocker 3: full retire() acquires workers.lock and preserves a concurrent live worker B", async t => {
  const f = fixture(t);
  const { root, worktree } = f;
  const workerA = { issue: ISSUE, attempt: 1, stage: "mono-deliver", worktree, pid: 999999999, procStart: "dead-a" };
  const workerB = {
    issue: "MONO-778", attempt: 1, stage: "mono-deliver", worktree: path.join(f.scratch, "wt-b"),
    pid: process.pid, procStart: processStart(process.pid), procStartEpoch: processStartEpoch(process.pid),
  };
  const workersFile = path.join(root, "workers.json");
  const lockFile = workersLockFile(root);
  const markerFile = path.join(f.scratch, "interleaved.json");
  atomicJson(workersFile, { [ISSUE]: workerA });
  atomicJson(retireFiles(root, ISSUE, 1).receipt, {
    issue: ISSUE, attempt: 1, mode: "retry", retiredAt: new Date().toISOString(),
    stopped: [], moved: [], left: [], deployHead: null, deployRun: null, rolledBack: false, repair: null, links: {},
  });
  atomicJson(lockFile, {
    pid: process.pid, procStart: processStart(process.pid), procStartEpoch: processStartEpoch(process.pid),
    bootUuid: currentBootUuid(), lockId: "concurrent-launch-b", createdAt: new Date().toISOString(),
  });
  // Run retire() in a detached child so it leads its own process group (just like retire.mjs --inner).
  const runner = path.join(f.scratch, "run-retire-race.mjs");
  fs.writeFileSync(runner, `import fs from "node:fs";
import { retire } from ${JSON.stringify(pathToFileURL(script).href)};
import { atomicJson, readJson } from ${JSON.stringify(pathToFileURL(path.resolve("scripts/runtime.mjs")).href)};
const workersFile = ${JSON.stringify(workersFile)};
const lockFile = ${JSON.stringify(lockFile)};
const markerFile = ${JSON.stringify(markerFile)};
const workerB = ${JSON.stringify(workerB)};
let interleaved = false;
await retire(
  { root: ${JSON.stringify(root)}, issue: ${JSON.stringify(ISSUE)}, attempt: 1, mode: "retry", closeout: null, repair: null, inner: true },
  {
    registryLockOptions: {
      onWait() {
        if (!interleaved) {
          interleaved = true;
          const current = readJson(workersFile);
          current["MONO-778"] = workerB;
          atomicJson(workersFile, current);
          fs.unlinkSync(lockFile);
          fs.writeFileSync(markerFile, JSON.stringify({ interleaved: true }));
        }
        return true;
      },
    },
  },
);
`);
  const child = spawn(process.execPath, [runner], { cwd: f.scratch, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, MONO_HOUSEKEEP_BACKGROUND: "0" } });
  let out = "", err = "";
  child.stdout.on("data", chunk => { out += chunk; });
  child.stderr.on("data", chunk => { err += chunk; });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  assert.equal(code, 0, out + err);
  assert.equal(readJson(markerFile).interleaved, true, "retire() must wait on workers.lock");
  const after = readJson(workersFile);
  assert.equal(after[ISSUE], undefined, "retired worker A must be removed");
  assert.deepEqual(after["MONO-778"], workerB, "concurrent live worker B must survive retire()");
});

test("MONO-1176 retire removes a1 review folders, leaves a2 untouched and names count in summary", { skip }, async t => {
  const f = fixture(t), evidenceRoot = path.join(f.scratch, "evidence");
  f.entry.evidenceRoot = evidenceRoot;
  atomicJson(path.join(f.root, "workers.json"), { ...f.workers, [ISSUE]: f.entry });
  const pinsA1 = path.join(f.root, "dispatch", `${ISSUE}-a1`, "pins.json"), pinsA2 = path.join(f.root, "dispatch", `${ISSUE}-a2`, "pins.json");
  const a1First = reviewSessionStore(evidenceRoot, { pinsFile: pinsA1, base: "a".repeat(40), contractDigest: "1".repeat(64) });
  const a1Second = reviewSessionStore(evidenceRoot, { pinsFile: pinsA1, base: "b".repeat(40), contractDigest: "2".repeat(64) });
  const a2Store = reviewSessionStore(evidenceRoot, { pinsFile: pinsA2, base: "a".repeat(40), contractDigest: "1".repeat(64) });
  a1First.put("code-review", { sessionId: "sess-1" }); a1Second.put("code-review-checker", { sessionId: "sess-1" }); a2Store.put("code-review", { sessionId: "sess-1" });

  const res = f.run();
  assertRetired(f, res);
  assert.match(res.stdout.trim(), /; review folders removed: 2$/u);
  assert.equal(fs.existsSync(a1First.directory), false);
  assert.equal(fs.existsSync(a1Second.directory), false);
  assert.equal(fs.existsSync(a2Store.directory), true);

  // Repeat run after a crash past receipt still cleans when the registry entry is already gone.
  const f2 = fixture(t), ev2 = path.join(f2.scratch, "evidence"), pins2 = path.join(f2.root, "dispatch", `${ISSUE}-a1`, "pins.json");
  f2.entry.evidenceRoot = ev2;
  atomicJson(path.join(f2.root, "workers.json"), { ...f2.workers, [ISSUE]: f2.entry });
  const crashedStore = reviewSessionStore(ev2, { pinsFile: pins2, base: "a".repeat(40), contractDigest: "1".repeat(64) });
  crashedStore.put("code-review", { sessionId: "sess-1" });
  assert.equal(f2.run({ MONO_RETIRE_CRASH: "after-receipt" }).status, 2);
  assert.equal(fs.existsSync(crashedStore.directory), true);
  const reg = readJson(path.join(f2.root, "workers.json")); delete reg[ISSUE];
  atomicJson(path.join(f2.root, "workers.json"), reg);
  const resumed = f2.run();
  assertRetired(f2, resumed);
  assert.match(resumed.stdout.trim(), /; review folders removed: 1$/u);
  assert.equal(fs.existsSync(crashedStore.directory), false);
});

test("MONO-1176 retire still exits 0 and removes entry when review folder cleanup fails", { skip: skip || (typeof process.getuid === "function" && process.getuid() === 0 ? "running as root" : false) }, async t => {
  const f = fixture(t), evidenceRoot = path.join(f.scratch, "evidence"), pinsA1 = path.join(f.root, "dispatch", `${ISSUE}-a1`, "pins.json");
  atomicJson(pinsA1, { evidenceRoot });
  const store = reviewSessionStore(evidenceRoot, { pinsFile: pinsA1, base: "a".repeat(40), contractDigest: "1".repeat(64) });
  store.put("code-review", { sessionId: "sess-1" });
  fs.chmodSync(store.directory, 0o500);
  try {
    const res = f.run();
    assertRetired(f, res);
    assert.match(res.stdout.trim(), /; review folder cleanup failed: /u);
    assert.equal(fs.existsSync(store.directory), true);
  } finally { fs.chmodSync(store.directory, 0o700); }
});

test("MONO-1178 retire preserves tempDir in entry.json and removes temp folder for retry, cancel and closeout while keeping worktree for retry/cancel", { skip }, async t => {
  const gitEnv = disableGitAutoMaintenance({ PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_TEMPLATE_DIR: "" });
  const git = (cwd, ...args) => { const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], { env: gitEnv, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr + r.stdout); return r.stdout.trim(); };
  // MONO-1215: a visible Workbench attempt has no process fields and is retired the same way.
  for (const [mode, issue, fields = { pid: null }] of [["retry", "MONO-171"], ["cancel", "MONO-172"], ["closeout", "MONO-173"],
    ["retry", "MONO-174", { visible: true }], ["closeout", "MONO-175", { visible: true }]]) {
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-retire-tmp-")));
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
    const root = path.join(scratch, "root"), repo = path.join(scratch, "repo"), worktree = path.join(repo, ".worktrees", issue);
    const tempDir = fs.mkdtempSync(path.join(scratch, "mono-"));
    for (const d of [repo, path.join(root, "reports"), path.join(root, "logs")]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(tempDir, "build.tmp"), "temp-data\n");
    git(repo, "init", "-q"); git(repo, "-c", "user.name=T", "-c", "user.email=t@e.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "init");
    git(repo, "worktree", "add", "-q", "-b", `sasha/${issue.toLowerCase()}`, worktree, "HEAD");
    const head = git(worktree, "rev-parse", "HEAD"), id = { packVersion: "fixture", surfaceRevision: SURFACE_REVISION };
    atomicJson(path.join(root, "workers.json"), { [issue]: { issue, attempt: 1, stage: "mono-deliver", worktree, tempDir, ...fields, spawned_at: "2026-12-01T00:00:00Z", ...id } });
    atomicJson(path.join(root, "attempts.json"), { [issue]: 1 });
    if (mode === "closeout") {
      const base = { ...id, issue, attempt: 1, stage: "mono-deliver", sequence: 1, kind: "phase", head, publishedAt: "2026-12-01T00:01:00Z" };
      const cap = phase => ({ phase, head, decisions: [], writable_roots: [worktree] });
      for (const phase of ["code", "preflight"]) atomicJson(path.join(root, "reports", `${issue}-phase-${phase}.json`), { ...base, phase, capsule: cap(phase) });
      atomicJson(path.join(root, "reports", `${issue}-phase-ship.json`), { ...base, phase: "ship", status: "green", certificate: `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: https://github.com/test/product/pull/1`, capsule: cap("ship") });
      atomicJson(path.join(root, "landing/deploy", `${head}.json`), { issue, repo: "test/product", pr: 1, head, merge: "b".repeat(40), closedAt: "2026-12-01T00:02:00Z", outcome: { outcome: "без выкладки", targets: [] }, targets: [] });
    }
    const args = [script, "--root", root, "--issue", issue, "--attempt", "1", "--mode", mode, ...(mode === "closeout" ? ["--closeout", `https://linear.app/darkdepot/issue/${issue}#comment-1`] : [])];
    const res = spawnSync(process.execPath, args, { cwd: scratch, encoding: "utf8", env: { ...process.env, MONO_HOUSEKEEP_BACKGROUND: "1" } });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(readJson(path.join(retireFiles(root, issue, 1).archive, "entry.json")).tempDir, tempDir, mode);
    const jsonlFile = path.join(root, "cleanup.jsonl"), expectedRows = mode === "closeout" ? 2 : 1, deadline = Date.now() + 120_000;
    while (Date.now() < deadline && (fs.existsSync(tempDir) || (fs.existsSync(jsonlFile) ? fs.readFileSync(jsonlFile, "utf8").trim().split("\n").filter(Boolean).length : 0) < expectedRows)) await sleep(100);
    assert.equal(fs.existsSync(tempDir), false, `${mode} should remove tempDir`);
    assert.equal(fs.existsSync(worktree), mode !== "closeout", `${mode} worktree expectation`);
    const rows = fs.readFileSync(jsonlFile, "utf8").trim().split("\n").map(l => JSON.parse(l));
    assert.equal(rows.length, expectedRows, mode); assert.equal(rows[0].path, tempDir, mode); assert.equal(rows[0].action, "remove", mode);
    // The sweep prints its result last, so after that nothing writes into the folder this test deletes.
    const swept = () => fs.readFileSync(path.join(root, "cleanup.log"), "utf8").includes('"unownedReviews"');
    while (Date.now() < deadline && !swept()) await sleep(100);
    assert.equal(swept(), true, `${mode} background sweep should finish`);
  }
});

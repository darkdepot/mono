import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test, atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { lockTreeDead, packLayout, processStart, resolveRole, digest, REVIEW_PRODUCER } from "./runtime.mjs";
import { workerTransport } from "./worker-transport.mjs";
import { codexCli, CODEX_BACKGROUND_TERMINAL_MAX_TIMEOUT_MS } from "./transports/codex-cli.mjs";
import { collectorStart, collectorStop } from "./orchestrator/collector.mjs";
import { checkReadyChecks } from "./ship-pr.mjs";
import {
  admitRound,
  collectorHeartbeatFile,
  collectorLock,
  environmentRetryAt,
  readCollectorHeartbeat,
  recordResult,
  roundRequestName,
  waitForRound,
  waitRoundTimeoutSec,
  writeCollectorHeartbeat,
} from "./review-rounds.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptsDir, "..");
const head = "a".repeat(40);
const base = "b".repeat(40);

function roundRequest(root, n, extra = {}) {
  return {
    product: "mono",
    root,
    worktree: path.join(root, "worktree"),
    head,
    collectionId: `preflight-collect:${head}:${n}`,
    packRoot: repoRoot,
    skillsRoot: repoRoot,
    baseRef: "origin/main",
    evidenceRoot: path.join(root, "evidence"),
    verification: { command: "node", args: ["scripts/verify.mjs"] },
    risk: "standard",
    critical: null,
    workerWritableRoots: [path.join(root, "worktree"), path.join(root, "reports")],
    collect: false,
    ...extra,
  };
}

const codexRole = resolveRole("worker-default", {});
const claudeRole = resolveRole("worker-claude", {});

function makeFakeCodexEntry(worktree) {
  return {
    worktree,
    thread_id: "thread-mono-888",
    network_access: true,
    linearPath: { kind: "mcp" },
    model_launch: { model_parameter: codexRole.model, effort_parameter: codexRole.effort },
  };
}

test("MONO-888: codex-cli launches and resumes with 30m background_terminal_max_timeout window", () => {
  assert.equal(CODEX_BACKGROUND_TERMINAL_MAX_TIMEOUT_MS, 1800000);
  const entry = makeFakeCodexEntry("/fixture/worktree");
  for (const resume of [false, true]) {
    const inv = codexCli.invocation(entry, {
      reportsDir: "/fixture/reports",
      roots: ["/fixture/worktree", "/fixture/reports"],
      prompt: "deliver",
      resume,
    });
    assert.equal(inv.command, "codex");
    const index = inv.args.indexOf("background_terminal_max_timeout=1800000");
    assert.ok(index > 0 && inv.args[index - 1] === "-c", `resume=${resume} missing -c background_terminal_max_timeout=1800000: ${inv.args.join(" ")}`);
  }
});

test("MONO-888: claude-cli keeps ~2h Bash timeout and strict foreground wait-round recognition", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-888-claude-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transport = workerTransport("claude-cli");
  const route = { engine: "claude", model: claudeRole.model, effort: claudeRole.effort, provider: { id: "anthropic", endpoint: null }, credentialEnv: null };
  const env = transport.environment(route, { HOME: dir, PATH: process.env.PATH }, { tempDir: dir });
  assert.equal(Number(env.BASH_MAX_TIMEOUT_MS), 6_900_000);
  assert.equal(env.BASH_DEFAULT_TIMEOUT_MS, env.BASH_MAX_TIMEOUT_MS);

  const log = path.join(dir, "MONO-888-mono-deliver-a1.jsonl");
  const roundFile = path.join(dir, "reports", roundRequestName("MONO-888", 1));
  const entry = {
    issue: "MONO-888",
    attempt: 1,
    log,
    packRoot: "/fixture/pack",
    thread_id: "session-888",
    pid: process.pid,
    procStart: "start-888",
  };
  const baseEvents = [
    { type: "mono.worker-instance", issue: "MONO-888", attempt: 1, thread_id: entry.thread_id, pid: entry.pid, procStart: entry.procStart },
    { type: "system", subtype: "init", session_id: entry.thread_id, model: claudeRole.model },
  ];
  const plainCmd = `node '/fixture/pack/scripts/delivery-state.mjs' wait-round --request '${roundFile}'`;
  const writeBash = (input) => {
    fs.writeFileSync(log, [...baseEvents, {
      type: "assistant",
      session_id: entry.thread_id,
      message: { content: [{ type: "tool_use", id: "call-1", name: "Bash", input }] },
    }].map(row => JSON.stringify(row)).join("\n") + "\n");
  };
  writeBash({ command: plainCmd });
  assert.equal(transport.waitingPhase(entry, roundFile)?.callId, "call-1");
  for (const bad of [
    { command: plainCmd, run_in_background: true },
    { command: `${plainCmd} && echo done` },
    { command: `${plainCmd}; true` },
    { command: `timeout 600 ${plainCmd}` },
    { command: `${plainCmd} --extra 1` },
  ]) {
    writeBash(bad);
    assert.equal(transport.waitingPhase(entry, roundFile), null, `must reject non-plain wait-round: ${JSON.stringify(bad)}`);
  }
});

test("MONO-888: agy-cli keeps unlimited print timeout and reports wait-round and ready outcomes with reason", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-888-agy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transport = workerTransport("agy-cli");
  const entry = {
    worktree: path.join(dir, "worktree"),
    thread_id: "agy-888-cid",
    model_launch: { model_parameter: "gemini-4-neon", effort_parameter: "xhigh" },
  };
  for (const resume of [false, true]) {
    const inv = transport.invocation(entry, { reportsDir: path.join(dir, "reports"), prompt: "deliver", resume });
    assert.equal(inv.command, "agy");
    assert.equal(inv.args.includes("--print-timeout"), false, "default 0s print timeout stays unbounded");
  }

  const log = path.join(dir, "MONO-888-mono-deliver-a1.jsonl");
  const roundCmd = `node '/fixture/pack/scripts/delivery-state.mjs' wait-round --request '${dir}/reports/MONO-888-round-a1.json'`;
  const readyCmd = `node '/fixture/pack/scripts/ship-pr.mjs' ready --repo darkdepot/mono --pr 1 --head ${head} --state-file '${dir}/u6.json' --preflight '${dir}/req.json'`;
  const init = { event: "init", conversation_id: entry.thread_id, init: { model: "gemini-4-neon-xhigh" } };
  const roundFail = {
    event: "step_update",
    step_update: {
      conversation_id: entry.thread_id,
      step_index: 2,
      state: "DONE",
      step_type: "tool",
      tool_name: "run_command",
      tool_info: {
        name: "run_command",
        parameters: { CommandLine: roundCmd },
        output: "delivery-state: timed-out: wait-round exceeded 6300s",
      },
    },
  };
  const readyFail = {
    event: "step_update",
    step_update: {
      conversation_id: entry.thread_id,
      step_index: 3,
      state: "DONE",
      step_type: "tool",
      tool_name: "run_command",
      tool_info: {
        name: "run_command",
        parameters: { CommandLine: readyCmd },
        output: "stays draft: required CI checks not green after 10m (missing: validate)",
      },
    },
  };
  const doneResult = {
    event: "result",
    result: {
      conversation_id: entry.thread_id,
      status: "SUCCESS",
      usage: { input_tokens: 100, cache_read_tokens: 50, output_tokens: 20, thinking_tokens: 5 },
    },
  };
  fs.writeFileSync(log, [init, roundFail, readyFail, doneResult].map(r => JSON.stringify(r)).join("\n") + "\n");
  assert.match(transport.commandOutput(roundFail) ?? "", /timed-out: wait-round exceeded 6300s/);
  assert.match(transport.commandOutput(readyFail) ?? "", /stays draft: required CI checks not green after 10m/);
  assert.deepEqual(transport.turnState({ ...entry, log }), { status: "completed", session: entry.thread_id });
});

test("MONO-888: wait-round fails when collector is dead >60s after last heartbeat and respects sleep", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-888-heartbeat-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const roundFile = path.join(root, "reports", roundRequestName("MONO-888", 1));
  fs.mkdirSync(path.dirname(roundFile), { recursive: true });
  fs.writeFileSync(roundFile, JSON.stringify({ issue: "MONO-888", attempt: 1, request: roundRequest(root, 1) }));
  // Request is already 10 minutes old, but the collector beat 20s ago before dying -> must NOT fail yet.
  const t0 = Date.UTC(2026, 11, 21, 1, 0, 0);
  const oldReq = new Date(t0 - 600_000);
  fs.utimesSync(roundFile, oldReq, oldReq);
  const beatAt = new Date(t0 - 20_000).toISOString();
  writeCollectorHeartbeat(root, "MONO-888", 1, { pid: 999999, procStart: "dead", now: beatAt });
  const readBeat = readCollectorHeartbeat(root, "MONO-888", 1);
  assert.equal(readBeat?.beatAt, beatAt);
  assert.equal(readBeat?.beatMs, t0 - 20_000);

  let clock = t0;
  let polls = 0;
  // Dead for 20s -> still waiting on poll 1; at +61s after beatAt -> fails with reason.
  await assert.rejects(
    waitForRound(roundFile, 1, {
      collectorAlive: () => false,
      now: () => clock,
      journal: () => [],
      sleep: async () => {
        polls += 1;
        if (polls === 1) clock = t0 + 39_000; // 59s after beatAt -> still <= 60s
        else clock = t0 + 42_000; // 62s after beatAt -> > 60s -> fail
      },
    }),
    /collector not running.*heartbeat/i
  );
  assert.equal(polls, 2, "must stay waiting at 20s and 59s after heartbeat, and fail once >60s");

  // Machine sleep of 120s inside the dead window does NOT count toward the 60s awake grace.
  let sleepClock = t0 + 150_000; // 170s wall time since beatAt, but 120s asleep => 50s awake
  let sleepPolls = 0;
  const power = [
    { at: t0, type: "Sleep" },
    { at: t0 + 120_000, type: "Wake" },
  ];
  await assert.rejects(
    waitForRound(roundFile, 1, {
      collectorAlive: () => false,
      now: () => sleepClock,
      journal: () => power,
      sleep: async () => {
        sleepPolls += 1;
        sleepClock += 15_000; // now 65s awake -> fail
      },
    }),
    /collector not running.*heartbeat/i
  );
  assert.equal(sleepPolls, 1, "sleep pauses dead-collector 60s grace until 60s awake elapse");

  // Regression (round 1): an open Sleep + DarkWake without Wake on first journal read must NOT
  // freeze the cache forever; once Wake arrives in a later journal read, both dead-collector and
  // total-timeout checks fail promptly.
  let openClock = t0 + 150_000;
  let openPolls = 0;
  let woke = false;
  const openJournal = () => woke
    ? [
        { at: t0, type: "Sleep" },
        { at: t0 + 60_000, type: "DarkWake" },
        { at: t0 + 120_000, type: "Wake" },
      ]
    : [
        { at: t0, type: "Sleep" },
        { at: t0 + 60_000, type: "DarkWake" },
      ];
  await assert.rejects(
    waitForRound(roundFile, 1, {
      collectorAlive: () => false,
      now: () => openClock,
      journal: openJournal,
      sleep: async () => {
        openPolls += 1;
        woke = true;
        openClock = t0 + 200_000; // 80s awake after Wake (total awake 100s > 60s dead grace, < 7200s limit)
      },
    }),
    /collector not running.*heartbeat/i
  );
  assert.equal(openPolls, 1, "must wait while Sleep+DarkWake is open and fail immediately once Wake appears");

  // Same open-sleep scenario across 24h after wake when collector is alive -> hits total timeout promptly.
  let openTimeoutClock = t0 + 8_000_000;
  let openTimeoutPolls = 0;
  woke = false;
  await assert.rejects(
    waitForRound(roundFile, 1, {
      collectorAlive: () => true,
      now: () => openTimeoutClock,
      journal: openJournal,
      sleep: async () => {
        openTimeoutPolls += 1;
        woke = true;
        openTimeoutClock = t0 + 24 * 3600_000;
      },
    }),
    /timed-out:.*7200s/i
  );
  assert.equal(openTimeoutPolls, 1, "open Sleep+DarkWake must not freeze total-timeout check after Wake");
});

test("MONO-888: wait-round detects dead collector even if detached gate child or same-group child is still alive", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-888-dead-collector-live-gate-"));
  const gateChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  const deadCollector = spawn(process.execPath, ["-e", "process.exit(0)"], { detached: true, stdio: "ignore" });
  await new Promise(resolve => deadCollector.once("exit", resolve));
  // Regression (round 1): spawn a detached collector parent that leaves a non-detached child alive
  // in its own process group (like a lingering `gh pr list`) and then exits.
  const childPidFile = path.join(root, "same-group-child.pid");
  const parentWithGroupChild = spawn(
    process.execPath,
    ["-e", `const fs=require("node:fs"),{spawn}=require("node:child_process");const c=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});fs.writeFileSync(${JSON.stringify(childPidFile)},String(c.pid));c.unref();process.exit(0);`],
    { detached: true, stdio: "ignore" }
  );
  const parentStart = processStart(parentWithGroupChild.pid) || "dead-group-parent-start";
  await new Promise(resolve => parentWithGroupChild.once("exit", resolve));
  const sameGroupChildPid = Number(fs.readFileSync(childPidFile, "utf8").trim());
  t.after(() => {
    try { process.kill(-gateChild.pid, "SIGKILL"); } catch {}
    try { process.kill(sameGroupChildPid, "SIGKILL"); } catch {}
    try { process.kill(-parentWithGroupChild.pid, "SIGKILL"); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });
  const roundFile = path.join(root, "reports", roundRequestName("MONO-888", 1));
  fs.mkdirSync(path.dirname(roundFile), { recursive: true });
  fs.writeFileSync(roundFile, JSON.stringify({ issue: "MONO-888", attempt: 1, request: roundRequest(root, 1) }));
  atomicJson(collectorLock(root, "MONO-888", 1), {
    pid: deadCollector.pid,
    procStart: "dead-collector-start",
    processGroup: deadCollector.pid,
    gate: { pid: gateChild.pid, procStart: processStart(gateChild.pid), processGroup: gateChild.pid },
  });
  const staleBeat = new Date(Date.now() - 90_000).toISOString();
  writeCollectorHeartbeat(root, "MONO-888", 1, { pid: deadCollector.pid, procStart: "dead-collector-start", now: staleBeat });
  await assert.rejects(waitForRound(roundFile, 10, { journal: () => [] }), /collector not running.*heartbeat/i);

  // Confirm the orphaned same-group child keeps lockTreeDead === false, yet waitForRound still detects the dead collector.
  const sameGroupHolder = { pid: parentWithGroupChild.pid, procStart: parentStart, processGroup: parentWithGroupChild.pid };
  assert.equal(lockTreeDead(sameGroupHolder), false, "fixture must have a live child in the dead collector's process group");
  atomicJson(collectorLock(root, "MONO-888", 1), sameGroupHolder);
  writeCollectorHeartbeat(root, "MONO-888", 1, { pid: parentWithGroupChild.pid, procStart: parentStart, now: staleBeat });
  await assert.rejects(waitForRound(roundFile, 10, { journal: () => [] }), /collector not running.*heartbeat/i);
});

test("MONO-888: wait-round timeout equals evidenceLimitSec + waitSec (with and without CI pin) and respects sleep", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-888-timeout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, "worktree");
  fs.mkdirSync(path.join(worktree, ".agents"), { recursive: true });
  atomicJson(path.join(worktree, ".agents", "mono-workflow.config.json"), {
    schemaVersion: 1,
    projectName: "Fixture",
    linearTeam: "Mono",
    languages: { linear: "Russian", repo: "English" },
    deploy: { targets: [{ kind: "pack" }] },
    orchestration: {
      dispatch: { verification: { command: "node", args: ["scripts/verify.mjs"] } },
      delivery: { evidenceLimitSec: 300, releaseVerification: true, ciVerification: { check: "validate", waitSec: 120 } },
    },
  });

  const pinsWithCi = path.join(root, "dispatch", "MONO-888-a1", "pins.json");
  atomicJson(pinsWithCi, { worktree, packRoot: repoRoot, ciVerification: { check: "validate", waitSec: 120 } });
  const reqWithCi = roundRequest(root, 1, { worktree, pins: { file: pinsWithCi, digest: "0".repeat(64) } });
  assert.deepEqual(waitRoundTimeoutSec(reqWithCi), { evidenceLimitSec: 300, waitSec: 120, totalSec: 420 });

  const pinsNoCi = path.join(root, "dispatch", "MONO-888-a2", "pins.json");
  atomicJson(pinsNoCi, { worktree, packRoot: repoRoot });
  const reqNoCi = roundRequest(root, 1, { worktree, pins: { file: pinsNoCi, digest: "0".repeat(64) } });
  assert.deepEqual(waitRoundTimeoutSec(reqNoCi), { evidenceLimitSec: 300, waitSec: 0, totalSec: 300 });

  // Timeout fires at 420s awake even while collector is alive, and sleeps pause the timeout.
  const roundFile = path.join(root, "reports", roundRequestName("MONO-888", 1));
  fs.mkdirSync(path.dirname(roundFile), { recursive: true });
  fs.writeFileSync(roundFile, JSON.stringify({ issue: "MONO-888", attempt: 1, request: reqWithCi }));
  const startMs = Date.UTC(2026, 11, 21, 1, 0, 0);
  fs.utimesSync(roundFile, new Date(startMs), new Date(startMs));

  let clock = startMs + 410_000; // 410s < 420s -> wait
  let polls = 0;
  await assert.rejects(
    waitForRound(roundFile, 1, {
      collectorAlive: () => true,
      now: () => clock,
      journal: () => [],
      sleep: async () => {
        polls += 1;
        clock = startMs + 421_000; // 421s >= 420s -> timeout
      },
    }),
    /timed-out:.*420s.*evidenceLimitSec 300s.*waitSec 120s/i
  );
  assert.equal(polls, 1);

  // CLI delivery-state.mjs wait-round exits non-zero with timed-out reason when request is past deadline.
  const expired = new Date(Date.now() - 430_000);
  fs.utimesSync(roundFile, expired, expired);
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  t.after(() => { try { process.kill(-holder.pid, "SIGKILL"); } catch {} });
  atomicJson(collectorLock(root, "MONO-888", 1), { pid: holder.pid, procStart: processStart(holder.pid), processGroup: holder.pid });
  const cli = spawnSync(process.execPath, [path.join(scriptsDir, "delivery-state.mjs"), "wait-round", "--request", roundFile], { encoding: "utf8" });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /timed-out:.*420s/);
});

test("MONO-888: collector foreground loop publishes collector-heartbeat.json and wait-round CLI exits with refused reason", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-888-collector-beat-"));
  let holder = null;
  const waitCollectorExit = async (identity, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (lockTreeDead(identity)) return true;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return lockTreeDead(identity);
  };
  t.after(async () => {
    if (holder) {
      try { collectorStop({ root, issue: "MONO-888", attempt: 1 }, "SIGKILL"); } catch {}
      await waitCollectorExit(holder, 15_000);
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const worktree = path.join(root, "worktree");
  fs.mkdirSync(worktree, { recursive: true });
  atomicJson(path.join(root, "workers.json"), {
    "MONO-888": {
      issue: "MONO-888",
      attempt: 1,
      worktree,
      stage: "mono-deliver",
      ...packLayout(repoRoot).identity(),
      workerWritableRoots: [worktree, path.join(root, "reports")],
    },
  });
  holder = await collectorStart({ root, issue: "MONO-888", attempt: 1 });
  assert.ok(fs.existsSync(collectorHeartbeatFile(root, "MONO-888", 1)), "collector writes collector-heartbeat.json before ready");
  const first = readCollectorHeartbeat(root, "MONO-888", 1);
  assert.ok(first, "collector heartbeat is readable immediately after collectorStart");
  assert.equal(first.pid, holder.pid);
  assert.equal(first.procStart, holder.procStart);
  assert.equal(first.issue, "MONO-888");
  assert.equal(first.attempt, 1);

  // Stop the live collector and wait for it to exit before seeding a synthetic
  // ledger entry; otherwise its background loop can pick up the in-flight
  // admission between admitRound and recordResult and fail it on missing pins.
  collectorStop({ root, issue: "MONO-888", attempt: 1 }, "SIGTERM");
  assert.equal(await waitCollectorExit(holder), true, "collector exits after SIGTERM before seeding synthetic round");
  holder = null;

  // Also check wait-round returns refused/failed reason cleanly via CLI.
  const roundFile = path.join(root, "reports", roundRequestName("MONO-888", 1));
  const req = roundRequest(root, 1, { worktree });
  fs.writeFileSync(roundFile, JSON.stringify({ issue: "MONO-888", attempt: 1, request: req }));
  const adm = admitRound(root, "MONO-888", 1, req);
  recordResult(root, "MONO-888", 1, adm, { status: "refused", reason: "CI failed on head: validate" });
  const cli = spawnSync(process.execPath, [path.join(scriptsDir, "delivery-state.mjs"), "wait-round", "--request", roundFile], { encoding: "utf8" });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /review round refused: CI failed on head: validate/);
});

test("MONO-1085 / MONO-888: draft-exit check (checkReadyChecks) evaluates latest HEAD event once without polling", () => {
  const passed = checkReadyChecks({
    head,
    ciCheck: "validate",
    policy: {},
    snapshot: {
      head,
      checks: [
        { head, name: "validate", status: "COMPLETED", conclusion: "FAILURE", completedAt: "2026-12-22T01:00:00Z" },
        { head, name: "validate", status: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-22T01:05:00Z" },
      ],
    },
  });
  assert.equal(passed.ok, true);

  assert.throws(
    () => checkReadyChecks({
      head,
      ciCheck: "validate",
      policy: {},
      snapshot: { head, checks: [{ head, name: "validate", status: "COMPLETED", conclusion: "FAILURE" }] },
    }),
    /stays draft: failed CI on head: validate/,
  );

  const deferred = checkReadyChecks({
    head,
    ciCheck: "validate",
    policy: {},
    snapshot: { head, checks: [] },
  });
  assert.equal(deferred.ok, true);
  assert.deepEqual(deferred.deferred, ["validate"]);
});

test("MONO-888: worker contract, deliver skill, dispatch template and HANDBOOK align on quiet wait for all 3 transports", () => {
  const contract = fs.readFileSync(path.join(repoRoot, "references/worker-contract.md"), "utf8");
  const deliver = fs.readFileSync(path.join(repoRoot, "skills/delivery/SKILL.md"), "utf8");
  const dispatch = fs.readFileSync(path.join(repoRoot, "skills/orchestrator/templates/orchestrator-dispatch.md"), "utf8");
  const handbook = fs.readFileSync(path.join(repoRoot, "HANDBOOK.md"), "utf8");

  assert.match(contract, /wait-round/);
  assert.match(contract, /ship-pr\.mjs ready/);
  assert.match(contract, /evidenceLimitSec/);
  assert.match(contract, /Codex/i);
  assert.match(contract, /Claude/i);
  assert.match(contract, /agy/i);

  assert.match(deliver, /wait-round/);
  assert.match(deliver, /ship-pr\.mjs ready/);

  assert.match(dispatch, /background_terminal_max_timeout|30m|empty stdin/i);
  assert.match(dispatch, /ship-pr\.mjs ready/);

  assert.match(handbook, /background_terminal_max_timeout=1800000/);
  assert.match(handbook, /collector-heartbeat\.json/);
  assert.match(handbook, /evidenceLimitSec/);
});

test("MONO-1437: wait-round waiting line prints environmentRetryAt during cooldown and stays unchanged without pause", t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-1437-wait-line-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, "worktree");
  const evidence = path.join(root, "evidence");
  const pinsDir = path.join(root, "dispatch", "PARUS-1437-a1");
  const pinsFile = path.join(pinsDir, "pins.json");
  const issueFile = path.join(pinsDir, "snapshot", "issue-PARUS-1437.md");
  fs.mkdirSync(worktree, { recursive: true });
  fs.mkdirSync(path.dirname(issueFile), { recursive: true });
  fs.mkdirSync(path.join(evidence, "history"), { recursive: true });
  const contract = "# PARUS-1437\n\nWait line cooldown test.\n";
  fs.writeFileSync(issueFile, contract);
  const contractDigest = digest(contract);
  atomicJson(pinsFile, { worktree, packRoot: repoRoot, evidenceRoot: evidence });
  const req = roundRequest(root, 3, {
    worktree,
    evidenceRoot: evidence,
    pins: { file: pinsFile, digest: "0".repeat(64) },
  });
  const roundFile = path.join(root, "reports", roundRequestName("PARUS-1437", 1));
  atomicJson(roundFile, { issue: "PARUS-1437", attempt: 1, request: req });

  // Dead collector with stale heartbeat so CLI prints the waiting line and exits immediately.
  const staleBeat = new Date(Date.now() - 120_000).toISOString();
  atomicJson(collectorLock(root, "PARUS-1437", 1), { pid: 999999, procStart: "dead", processGroup: 999999 });
  writeCollectorHeartbeat(root, "PARUS-1437", 1, { pid: 999999, procStart: "dead", now: staleBeat });

  const runWaitLine = () => {
    const cli = spawnSync(process.execPath, [path.join(scriptsDir, "delivery-state.mjs"), "wait-round", "--request", roundFile], { encoding: "utf8" });
    return cli.stderr.split("\n")[0];
  };

  const writeEnvReceipt = (idx, recordedAt) => {
    atomicJson(path.join(evidence, "history", `00000000-0000-4000-8000-00000000000${idx}.json`), {
      receipt: {
        producer: REVIEW_PRODUCER,
        recordedAt,
        runId: `00000000-0000-4000-8000-00000000000${idx}`,
        collectionId: `preflight-collect:${head}:${idx}`,
        head,
        base,
        root,
        worktree,
        evidenceRoot: evidence,
        pins: { file: pinsFile, digest: "0".repeat(64) },
        review: { outcome: "not-reviewed", spent: false, round: null, cause: "environment", contractDigest },
      },
    });
  };

  // 1. Without cooldown (0 receipts): exact existing line, no retry time.
  const plainLine = runWaitLine();
  assert.match(plainLine, /^delivery-state wait-round: waiting; начало [^,]+, прошло \d+ мин$/u);

  // 2. Active cooldown (2 recent environment receipts): same line includes exact environmentRetryAt time.
  const nowMs = Date.now();
  writeEnvReceipt(1, new Date(nowMs - 90_000).toISOString());
  writeEnvReceipt(2, new Date(nowMs - 10_000).toISOString());
  const expectedRetryAt = environmentRetryAt(req, { nowMs });
  assert.ok(expectedRetryAt !== null && expectedRetryAt > nowMs, "fixture must be inside active cooldown");
  const expectedIso = new Date(expectedRetryAt).toISOString();
  const pausedLine = runWaitLine();
  assert.match(pausedLine, new RegExp(`^delivery-state wait-round: waiting; начало [^,]+, прошло \\d+ мин, повтор после ${expectedIso.replaceAll(".", "\\.")}$`, "u"));

  // 3. Once the round is admitted, cooldown no longer applies -> original line.
  admitRound(root, "PARUS-1437", 1, req);
  const admittedLine = runWaitLine();
  assert.match(admittedLine, /^delivery-state wait-round: waiting; начало [^,]+, прошло \d+ мин$/u);

  // 4. Expired cooldown (last failure > 5 min ago) on a fresh unadmitted round -> original line.
  const req4 = roundRequest(root, 4, {
    worktree,
    evidenceRoot: evidence,
    pins: { file: pinsFile, digest: "0".repeat(64) },
  });
  atomicJson(roundFile, { issue: "PARUS-1437", attempt: 1, request: req4 });
  writeEnvReceipt(1, new Date(nowMs - 12 * 60_000).toISOString());
  writeEnvReceipt(2, new Date(nowMs - 10 * 60_000).toISOString());
  const expiredLine = runWaitLine();
  assert.match(expiredLine, /^delivery-state wait-round: waiting; начало [^,]+, прошло \d+ мин$/u);
});

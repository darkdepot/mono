import "./test-fixtures/decision-home.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { test } from "./test-fixtures/shard.mjs";
import {
  reapHostTempProcesses,
  runHostVerification,
  stopHostGroup,
} from "./host-verification.mjs";
import { processStart, processStartEpoch } from "./runtime.mjs";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function makeFixture(t, files = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-host-ver-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  const evidence = path.join(root, "evidence");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(evidence, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: repo, env: { ...process.env, ...GIT_ENV }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  git("add", ".");
  git("commit", "-qm", "initial");
  const head = git("rev-parse", "HEAD");
  return { root, repo, evidence, head, git };
}

test("MONO-1526: runHostVerification runs a clean checkout of exact head, ignores dirty tree, and isolates HOME", async t => {
  const sentinel = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-sentinel-home-")));
  t.after(() => fs.rmSync(sentinel, { recursive: true, force: true }));
  const savedEnv = {
    HOME: process.env.HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    CODEX_HOME: process.env.CODEX_HOME,
    ANTIGRAVITY_CLI_HOME: process.env.ANTIGRAVITY_CLI_HOME,
  };
  t.after(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });
  process.env.HOME = sentinel;
  process.env.CLAUDE_CONFIG_DIR = path.join(sentinel, ".claude");
  process.env.CODEX_HOME = path.join(sentinel, ".codex");
  process.env.ANTIGRAVITY_CLI_HOME = path.join(sentinel, ".gemini");

  const reportFile = path.join(sentinel, "outside-report.json");
  const f = makeFixture(t, {
    "check.mjs": `
      import fs from "node:fs";
      import path from "node:path";
      for (const dir of [".mono", ".claude", ".codex", ".gemini"]) {
        const target = path.join(process.env.HOME, dir);
        fs.mkdirSync(target, { recursive: true });
        fs.writeFileSync(path.join(target, "probe.txt"), "isolated");
      }
      fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({
        cwd: process.cwd(),
        home: process.env.HOME,
        tmpdir: process.env.TMPDIR,
        claudeDir: process.env.CLAUDE_CONFIG_DIR ?? null,
        codexHome: process.env.CODEX_HOME ?? null,
        agyHome: process.env.ANTIGRAVITY_CLI_HOME ?? null,
        marker: fs.readFileSync("committed.txt", "utf8").trim(),
      }));
      console.log("ok 1 - isolated");
    `,
    "committed.txt": "from-head\n",
  });
  // Dirty working-tree edits must never leak into the verified clean checkout.
  fs.writeFileSync(path.join(f.repo, "committed.txt"), "dirty-working-tree\n");
  fs.writeFileSync(path.join(f.repo, "check.mjs"), "process.exit(1);\n");

  const res = await runHostVerification(
    { command: process.execPath, args: ["check.mjs"] },
    f.repo, f.head, f.evidence, "clean-home-test",
  );
  assert.equal(res.exitCode, 0, res.tail);
  const info = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  assert.equal(info.marker, "from-head", "must verify committed head, not dirty working tree");
  assert.notEqual(info.home, sentinel, "HOME must point to a temporary directory");
  assert.match(info.home, /mono-verify-/);
  assert.equal(info.claudeDir, null, "CLAUDE_CONFIG_DIR must be stripped");
  assert.equal(info.codexHome, null, "CODEX_HOME must be stripped");
  assert.equal(info.agyHome, null, "ANTIGRAVITY_CLI_HOME must be stripped");
  for (const dir of [".mono", ".claude", ".codex", ".gemini"]) {
    assert.equal(fs.existsSync(path.join(sentinel, dir)), false, `must not write to real ~/${dir}`);
  }
  assert.equal(fs.existsSync(path.dirname(info.home)), false, "temp run directory must be cleaned up");
});

test("MONO-1526: failing test stops verification with clear failure output, and hung test times out and kills its process group and detached child", async t => {
  const f = makeFixture(t, {
    "fail.mjs": `
      console.log("not ok 1 - macOS regression");
      process.exit(1);
    `,
    "hang.mjs": `
      import fs from "node:fs";
      import { spawn } from "node:child_process";
      const pidFile = process.argv[2];
      const groupChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      const detachedChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
      detachedChild.unref();
      fs.writeFileSync(pidFile, JSON.stringify({ groupPid: groupChild.pid, detachedPid: detachedChild.pid }));
      setInterval(() => {}, 1000);
    `,
  });

  const red = await runHostVerification(
    { command: process.execPath, args: ["fail.mjs"] },
    f.repo, f.head, f.evidence, "red-test",
  );
  assert.equal(red.exitCode, 1);
  assert.match(red.tail, /not ok 1 - macOS regression/);

  const pidFile = path.join(f.root, "hung-pids.json");
  const hung = await runHostVerification(
    { command: process.execPath, args: ["hang.mjs", pidFile], timeoutMs: 4000 },
    f.repo, f.head, f.evidence, "hang-test",
  );
  assert.equal(hung.exitCode, 1);
  assert.equal(hung.timedOut, true);
  assert.match(hung.error ?? "", /timed out after 4000ms/);
  assert.equal(hung.descendants, undefined, `descendants must be stopped cleanly: ${hung.descendants}`);

  const { groupPid, detachedPid } = JSON.parse(fs.readFileSync(pidFile, "utf8"));
  t.after(() => {
    for (const pid of [groupPid, detachedPid]) { try { process.kill(pid, "SIGKILL"); } catch {} }
  });
  assert.ok(groupPid > 0 && detachedPid > 0, "both child processes must have spawned");
  assert.throws(() => process.kill(groupPid, 0), { code: "ESRCH" }, "in-group child must be killed on timeout");
  assert.throws(() => process.kill(detachedPid, 0), { code: "ESRCH" }, "detached child must be reaped on timeout");
});

test("MONO-1526: killing only the parent (SIGKILL and SIGTERM) stops the verification process group within seconds and spares a bystander", async t => {
  const f = makeFixture(t, {
    "hang.mjs": `
      import fs from "node:fs";
      import path from "node:path";
      import { spawn } from "node:child_process";
      const pidFile = process.argv[2];
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      fs.writeFileSync(pidFile, JSON.stringify({
        wrapperPid: process.ppid,
        testPid: process.pid,
        childPid: child.pid,
        runTmp: path.dirname(process.env.HOME),
      }));
      setInterval(() => {}, 1000);
    `,
  });
  const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  t.after(() => { try { process.kill(-bystander.pid, "SIGKILL"); } catch {} });
  await new Promise(resolve => bystander.once("spawn", resolve));

  const hostVerUrl = new URL("./host-verification.mjs", import.meta.url).href;
  const isAlive = pid => {
    try { process.kill(pid, 0); return true; }
    catch (err) { return err.code !== "ESRCH"; }
  };

  for (const sig of ["SIGKILL", "SIGTERM"]) {
    const pidFile = path.join(f.root, `parent-death-${sig}.json`);
    const parent = spawn(process.execPath, [
      "--input-type=module", "-e",
      `import { runHostVerification } from ${JSON.stringify(hostVerUrl)};
       await runHostVerification(
         { command: process.execPath, args: ["hang.mjs", ${JSON.stringify(pidFile)}], timeoutMs: 60000 },
         ${JSON.stringify(f.repo)}, ${JSON.stringify(f.head)}, ${JSON.stringify(f.evidence)}, ${JSON.stringify("parent-death-" + sig)}
       );`,
    ], { stdio: "ignore" });
    let info = null;
    t.after(() => {
      try { process.kill(parent.pid, "SIGKILL"); } catch {}
      if (info) {
        try { process.kill(-info.wrapperPid, "SIGKILL"); } catch {}
        for (const pid of [info.wrapperPid, info.testPid, info.childPid]) {
          try { process.kill(pid, "SIGKILL"); } catch {}
        }
        if (typeof info.runTmp === "string" && path.basename(info.runTmp).startsWith("mono-verify-")) {
          fs.rmSync(info.runTmp, { recursive: true, force: true });
        }
      }
    });

    const waitReady = Date.now() + 15_000;
    while (Date.now() < waitReady && !fs.existsSync(pidFile)) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(fs.existsSync(pidFile), `${sig}: hung test must start and write pid file`);
    info = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    for (const pid of [info.wrapperPid, info.testPid, info.childPid]) {
      assert.equal(isAlive(pid), true, `${sig}: pid ${pid} must be alive before parent dies`);
    }

    const parentExit = new Promise(resolve => parent.once("exit", resolve));
    process.kill(parent.pid, sig);
    await parentExit;

    const deadline = Date.now() + 3000;
    let remaining = [info.wrapperPid, info.testPid, info.childPid];
    while (Date.now() < deadline) {
      remaining = [info.wrapperPid, info.testPid, info.childPid].filter(isAlive);
      if (remaining.length === 0) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.deepEqual(remaining, [], `${sig}: verification group processes must exit after parent dies`);
    assert.equal(isAlive(bystander.pid), true, `${sig}: unrelated bystander process must survive`);
  }
});

test("MONO-1485 P3: stopHostGroup handles leaderless descendants and reapHostTempProcesses cleans leaked detached children", async t => {
  const T0 = Date.UTC(2026, 11, 12, 10, 0, 0);
  const START = "Sat Dec 12 10:00:00 2026";
  const GROUP = 4958;
  const runCase = async (rows, procStart, options = {}) => {
    const signals = [];
    const error = await stopHostGroup(GROUP, procStart, {
      waitMs: 1,
      readProcessTable: () => (typeof rows === "function" ? rows(signals) : rows),
      signal: (target, sig) => { signals.push([target, sig]); },
      ...options,
    });
    return { error, signals };
  };

  assert.deepEqual(await runCase([], START, { procStartEpoch: T0 }), { error: null, signals: [] });
  assert.deepEqual(await runCase(
    [{ pid: GROUP, group: GROUP, state: "S", procStart: "Sat Dec 12 11:00:00 2026", procStartEpoch: T0 + 3_600_000 }],
    START, { procStartEpoch: T0 }), { error: null, signals: [] });
  assert.deepEqual(await runCase(
    [{ pid: GROUP, group: GROUP, state: "S", procStart: START, procStartEpoch: T0 }],
    START, { procStartEpoch: T0, leaderExited: true }), { error: null, signals: [] });
  assert.deepEqual(await runCase(
    [{ pid: 6387, group: GROUP, state: "S", procStart: "Mon Dec  7 09:00:00 2026", procStartEpoch: T0 - 5 * 86_400_000 }],
    START, { procStartEpoch: T0 }), { error: null, signals: [] });
  const unconfirmed = await runCase(
    [{ pid: 6389, group: GROUP, state: "S", procStart: "Sat Dec 12 10:05:00 2026", procStartEpoch: T0 + 300_000 }],
    START, { procStartEpoch: T0 });
  assert.match(unconfirmed.error ?? "", /identity not confirmed/u);
  assert.deepEqual(unconfirmed.signals, []);

  const confirmed = await runCase(signals => {
    if (signals.length === 0) return [{ pid: GROUP, group: GROUP, state: "S", procStart: START, procStartEpoch: T0 }];
    if (signals.length === 1) return [{ pid: GROUP + 1, group: GROUP, state: "S", procStart: START, procStartEpoch: T0 + 1000 }];
    return [];
  }, START, { procStartEpoch: T0 });
  assert.equal(confirmed.error, null);
  assert.deepEqual(confirmed.signals, [[-GROUP, "SIGKILL"], [-GROUP, "SIGKILL"]]);

  const ownDesc = await runCase(signals => (
    signals.length === 0 ? [{ pid: GROUP + 2, group: GROUP, state: "S", procStart: START, procStartEpoch: T0 + 10_000 }] : []
  ), START, { procStartEpoch: T0, leaderExited: true });
  assert.equal(ownDesc.error, null);
  assert.deepEqual(ownDesc.signals, [[-GROUP, "SIGKILL"]]);

  const signals = [];
  const envMatched = new Set([100, 200, 300, 301, 401, 402]);
  let aliveRows = [
    { pid: 100, ppid: 1, group: 100, state: "S", uid: 501, procStartEpoch: T0, command: "node /tmp/v716unit/ancestor" },
    { pid: 200, ppid: 100, group: 100, state: "S", uid: 501, procStartEpoch: T0, command: "node /tmp/v716unit/self" },
    { pid: 300, ppid: 1, group: 300, state: "S", uid: 502, procStartEpoch: T0, command: "node /tmp/v716unit/other-user" },
    { pid: 301, ppid: 1, group: 301, state: "S", uid: 501, procStartEpoch: T0 - 60_000, command: "node /tmp/v716unit/too-old" },
    { pid: 302, ppid: 1, group: 302, state: "S", uid: 501, procStartEpoch: T0, command: "tail -f /tmp/v716unit/verify.log" },
    { pid: 401, ppid: 1, group: 401, state: "S", uid: 501, procStartEpoch: T0, command: "node /tmp/v716unit/leaked-leader" },
    { pid: 402, ppid: 1, group: 100, state: "S", uid: 501, procStartEpoch: T0, command: "node /tmp/v716unit/shared-ancestor-pgid" },
  ];
  const reaped = await reapHostTempProcesses("/tmp/v716unit", {
    startedAt: T0, ownPid: 200, ownUid: 501, waitMs: 1, maxWaitMs: 20,
    readProcessTable: () => aliveRows,
    checkTempRoot: row => (envMatched.has(row.pid) ? "matched" : "absent"),
    signal: (target, sig) => { signals.push([target, sig]); aliveRows = aliveRows.filter(row => row.pid !== Math.abs(target)); },
  });
  assert.deepEqual(reaped.map(row => row.pid), [401, 402]);
  assert.deepEqual(signals, [[-401, "SIGKILL"], [402, "SIGKILL"]]);

  const readyFile = path.join(os.tmpdir(), `mono-p3-desc-${process.pid}-${Date.now()}.pid`);
  t.after(() => fs.rmSync(readyFile, { force: true }));
  const leader = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const d = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    fs.writeFileSync(${JSON.stringify(readyFile)}, String(d.pid));
    d.unref();
    process.exit(0);
  `], { detached: true, stdio: "ignore" });
  await new Promise(resolve => leader.once("spawn", resolve));
  const leaderStart = processStart(leader.pid);
  const leaderEpoch = processStartEpoch(leader.pid) ?? Date.now();
  await new Promise(resolve => leader.once("exit", resolve));
  let descPid = 0;
  for (let i = 0; i < 100 && !descPid; i++) {
    if (fs.existsSync(readyFile)) descPid = Number(fs.readFileSync(readyFile, "utf8").trim()) || 0;
    if (!descPid) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(descPid > 0, "descendant process must start");
  t.after(() => { try { process.kill(descPid, "SIGKILL"); } catch {} try { process.kill(-leader.pid, "SIGKILL"); } catch {} });
  const stopErr = await stopHostGroup(leader.pid, leaderStart, { procStartEpoch: leaderEpoch, leaderExited: true });
  assert.equal(stopErr, null, `surviving descendant must be stopped: ${stopErr}`);
  assert.throws(() => process.kill(descPid, 0), { code: "ESRCH" });
});

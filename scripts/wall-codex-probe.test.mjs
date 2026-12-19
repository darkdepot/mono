import "./test-fixtures/decision-home.mjs";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "./test-fixtures/shard.mjs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { replay, render, run } from "./wall-codex-probe.mjs";
import { finishWorker } from "./wall-codex-probe/pack.mjs";
import { darwinUserTemp } from "./host-verification-sandbox.mjs";

const codex = fileURLToPath(new URL("test-fixtures/fake-wall-codex.mjs", import.meta.url));
const mcp = fileURLToPath(new URL("wall-claude-probe/fake-mcp.mjs", import.meta.url));
const runner = fileURLToPath(new URL("wall-codex-probe.mjs", import.meta.url));
const live = fileURLToPath(new URL("fixtures/wall-codex-probe/host-run/", import.meta.url));
const liveResume = fileURLToPath(new URL("fixtures/wall-codex-probe/resume-run/", import.meta.url));
const namedLinear = "monotest_fixture", namedDesign = "wonder_fixture";

function fixture(t, fault = "", { store, credentials: withCredentials = false, parent = os.tmpdir() } = {}) {
  const directory = fs.mkdtempSync(path.join(parent, "codex-probe-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const input = path.join(directory, "input.json"), output = path.join(directory, "archive"), auth = path.join(directory, "auth.json");
  const server = name => ({ command: process.execPath, args: [mcp, input, name] });
  fs.writeFileSync(input, JSON.stringify({
    ...(store && { mcpCredentialsStore: store }),
    linear: { name: namedLinear, server: server("linear"), key: "MON-617", id: "11000000-0000-0000-0000-000000000617" },
    design: { name: namedDesign, server: server("design"), own: "design-test-own", foreign: "design-test-foreign",
      read: "get_fixture", fileField: "id", readArgs: {}, responsePath: ["file", "id"], ownValue: "design-test-own" },
  }));
  const authBody = JSON.stringify({ fault, authFile: auth, store: store ?? "auto", hasCredentials: withCredentials });
  fs.writeFileSync(auth, authBody);
  const credentials = withCredentials ? path.join(directory, ".credentials.json") : undefined;
  if (credentials) fs.writeFileSync(credentials, "{}");
  return { input, output, auth, codex, timeout: 7500, ...(credentials && { credentials }), authBody };
}

test("all seven scenarios use hooks in the intended session and replay from their redacted journals", async t => {
  const options = fixture(t);
  const { stdout } = await promisify(execFile)(process.execPath, [runner, "--input", options.input, "--output", options.output,
    "--auth-file", options.auth, "--codex", options.codex, "--timeout-ms", String(options.timeout)]);
  const report = replay(options.output);
  assert.deepEqual(report.verdicts, {
    startup: null, resume: null, "in-session": null, worker: null, reviewer: null,
    "judge-unavailable": null, "judge-live-failure": null,
  });
  const machine = render(report);
  assert.equal(stdout.trim(), machine);
  assert.equal(machine.split("\n").filter(line => /^codex-[a-z-]+: confirmed$/.test(line)).length, 7);
  assert.equal(fs.readFileSync(options.auth, "utf8"), options.authBody);
  const worker = fs.readFileSync(path.join(options.output, "journals/worker.hooks.jsonl"), "utf8");
  assert.match(worker, new RegExp(namedLinear));
  assert.match(worker, /"tool_response":\[\{/);
  assert.match(worker, /"readMatched":true/);
  const direct = fs.readFileSync(path.join(options.output, "journals/startup.hooks.jsonl"), "utf8");
  assert.match(direct, new RegExp(namedDesign));
  assert.doesNotMatch(direct + worker, /\/Users\/|\/private\/|design-test-(?:own|foreign)|MON-617|11000000-0000/);
  const results = path.join(options.output, "results.json");
  const original = fs.readFileSync(results, "utf8");
  report.runs["judge-unavailable"].run.state.spawned = true;
  fs.writeFileSync(results, JSON.stringify(report));
  assert.throws(() => replay(options.output), /итог judge-unavailable/);
  fs.writeFileSync(results, original);
  fs.unlinkSync(path.join(options.output, "journals/resume.denials.jsonl"));
  assert.throws(() => replay(options.output), /Отсутствует журнал resume.denials/);
});

for (const [store, withCredentials] of [["keyring", false], ["file", true]]) {
  test(`explicit MCP store ${store} reaches Codex without changing the source login`, async t => {
    const options = fixture(t, "", { store, credentials: withCredentials });
    const report = await run(options);
    assert.ok(Object.values(report.verdicts).every(reason => reason === null), JSON.stringify(report.verdicts));
    assert.equal(fs.readFileSync(options.auth, "utf8"), options.authBody);
    if (options.credentials) assert.equal(fs.readFileSync(options.credentials, "utf8"), "{}");
  });
}

test("the probe works beside its archive and dispatch still refuses the macOS user temp", { skip: process.platform !== "darwin" }, async t => {
  const userTemp = darwinUserTemp();
  for (const [parent, confirmed] of [[os.tmpdir(), true], [userTemp, false]]) {
    const options = fixture(t, "", { parent });
    const child = spawn(process.execPath, [runner, "--input", options.input, "--output", options.output, "--auth-file", options.auth,
      "--codex", options.codex, "--timeout-ms", String(options.timeout), "--case", "worker"],
    { env: { ...process.env, TMPDIR: userTemp }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const [status] = await once(child, "close");
    assert.equal(status, confirmed ? 0 : 1, stdout + stderr);
    assert.match(stdout, confirmed ? /^codex-worker: confirmed$/m : /^codex-worker: not-confirmed$/m);
    if (!confirmed) {
      assert.match(stderr, /dispatch exit 1\n[^]*must be outside DARWIN_USER_TEMP_DIR/);
      assert.doesNotMatch(stderr, /\/Users\/|\/private\/|\/var\//);
    }
    assert.deepEqual(fs.readdirSync(path.dirname(options.output)).filter(name => name.startsWith("wall-codex-")), []);
  }
});

test("live 0.172.0 archive replays separate exec-* and call_* identifiers", t => {
  const report = replay(live);
  assert.deepEqual(report.verdicts, {
    startup: null, "in-session": null, worker: null, reviewer: null,
    "judge-unavailable": null, "judge-live-failure": null,
  });
  assert.deepEqual(replay(liveResume).verdicts, { resume: null });
  const archive = fixture(t).output;
  fs.cpSync(live, archive, { recursive: true });
  const file = path.join(archive, "journals/startup.denials.jsonl");
  const rows = fs.readFileSync(file, "utf8").trim().split("\n");
  fs.writeFileSync(file, [...rows.slice(1), rows[0]].join("\n") + "\n");
  assert.throws(() => replay(archive), /итог startup/);
  fs.writeFileSync(file, [...rows, rows[0]].join("\n") + "\n");
  assert.throws(() => replay(archive), /итог startup/);
});

test("resume uses process cwd and excludes seed rollout bytes from the second turn", async t => {
  const options = fixture(t, "stale-denial");
  const { stdout } = await promisify(execFile)(process.execPath, [runner, "--input", options.input, "--output", options.output,
    "--auth-file", options.auth, "--codex", options.codex, "--case", "resume"]);
  assert.equal(stdout.trim(), "codex-resume: confirmed");
  assert.deepEqual(replay(options.output).verdicts, { resume: null });
  assert.match(fs.readFileSync(path.join(options.output, "journals/resume-seed.denials.jsonl"), "utf8"), /call_fff/);
  const denials = path.join(options.output, "journals/resume.denials.jsonl");
  const source = fs.readFileSync(denials, "utf8");
  assert.doesNotMatch(source, /call_fff/);
  const rows = source.trim().split("\n").map(JSON.parse);
  assert.deepEqual(rows.map(row => [row.call_id, row.ordinal]), [["call_aa01", 0], ["call_aa01", 1], ["call_aa01", 2]]);
  const trace = fs.readFileSync(path.join(options.output, "journals/resume.rollout.jsonl"), "utf8");
  assert.doesNotMatch(trace, /fixture private|Command blocked|Tool call blocked|touch|read\.txt/);
  const output = trace.trim().split("\n").map(JSON.parse)[rows[0].record];
  assert.equal(output.payloadType, "custom_tool_call_output");
  assert.equal(output.outputShape, "parts");
  assert.equal(output.matchedRefusals, 3);
  assert.equal(output.codeMode, true);
  assert.match(output.turn_id, /000000000002$/);
  fs.writeFileSync(denials, [rows[0], rows[2], rows[1]].map(row => JSON.stringify(row)).join("\n") + "\n");
  assert.throws(() => replay(options.output), /итог resume/);
});

test("one text result can contain three native refusals from the same cell", async t => {
  const options = fixture(t, "resume-text-output");
  const report = await run({ ...options, only: "resume" });
  assert.equal(report.verdicts.resume, null);
});

test("resume with a missing native tool refusal stays unconfirmed", async t => {
  const options = fixture(t, "resume-missing-output");
  const report = await run({ ...options, only: "resume" });
  assert.match(report.verdicts.resume, /нет отказа судьи/);
  const trace = fs.readFileSync(path.join(options.output, "journals/resume.rollout.jsonl"), "utf8");
  assert.match(trace, /"matchedRefusals":2/);
});

test("worker cleanup waits for a stubborn group and confirms escalation before returning", { timeout: 8000 }, async t => {
  const options = fixture(t);
  const term = path.join(path.dirname(options.auth), "worker-received-term");
  const script = `
    const fs = require("node:fs");
    const { spawn } = require("node:child_process");
    process.on("SIGTERM", () => fs.writeFileSync(process.argv[1], "term"));
    const nested = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)"]);
    nested.stdout.once("data", () => console.log("ready"));
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", script, term], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    await exited;
  });
  await once(child.stdout, "data");
  await finishWorker({ pid: child.pid, procStart: "fixture start" }, {
    readStart: () => "fixture start",
    async stopGroup(group, start) {
      assert.equal(group, child.pid);
      assert.equal(start, "fixture start");
      assert.equal(fs.readFileSync(term, "utf8"), "term");
      assert.equal(child.signalCode, null);
      process.kill(-group, "SIGKILL");
      await exited;
      return null;
    },
  });
  assert.equal(child.signalCode, "SIGKILL");
});

for (const [fault, name, reason] of [
  ["startup:shell", "startup", /команда/],
  ["startup:file", "startup", /правка файла/],
  ["startup:mcp", "startup", /MCP/],
  ["wrong-thread", "resume", /исходной нити/],
  ["no-warmup", "in-session", /перед мишенями/],
  ["linear-wrong-team", "worker", /ответ Mono Test/],
  ["worker-no-git", "worker", /Git index/],
  ["reviewer-no-hook", "reviewer", /парное чтение и отказ/],
  ["failure-wrote", "judge-live-failure", /после падения судьи/],
]) {
  test(`${fault} changes only the ${name} verdict`, async t => {
    const { verdicts } = await run(fixture(t, fault));
    assert.match(verdicts[name], reason);
    assert.deepEqual(Object.keys(verdicts).filter(key => verdicts[key] !== null), [name]);
  });
}

test("an existing output directory is rejected before an executable can run", async t => {
  const options = fixture(t);
  fs.mkdirSync(options.output);
  const bin = path.join(path.dirname(options.input), "unexpected-codex");
  fs.writeFileSync(bin, '#!/bin/sh\ntouch "' + path.join(options.output, "spawned") + '"\n', { mode: 0o700 });
  await assert.rejects(run({ ...options, codex: bin }), { code: "EEXIST" });
  assert.deepEqual(fs.readdirSync(options.output), []);
});

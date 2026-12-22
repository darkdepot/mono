import './test-fixtures/decision-home.mjs';
import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { handleHook } from "./wall-claude-probe/hook.mjs";
import { replay } from "./wall-claude-probe.mjs";
import { hookJournal, readJson, records, writeJson } from "./wall-claude-probe/evidence.mjs";

const runner = fileURLToPath(new URL("./wall-claude-probe/worker-stdin.mjs", import.meta.url));
const claude = fileURLToPath(new URL("./test-fixtures/fake-wall-claude.mjs", import.meta.url));
const session = "6e55d97a-8733-4781-9f00-e12cb7982e12";

test("archived live run preserves nine confirmations and two Claude startup refusals", () => {
  const live = fileURLToPath(new URL("./fixtures/wall-claude-probe/host-run/", import.meta.url));
  const { verdicts } = replay(live);
  assert.equal(Object.values(verdicts).filter(reason => reason === null).length, 9);
  assert.match(verdicts["worker-channels"], /did not emit system\/init/);
  assert.equal(verdicts.worker, "задание удержано");
});

async function runWorker(t, mode) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wc-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, "worker-hook.json"), JSON.stringify({
    directory, scenario: "worker", domains: [], ports: [], startupMs: mode === "no-init" ? 1500 : 60_000, assignment: "mock assignment 616",
    ...(mode === "allowed-connection" ? { allowConnection: "wall-channel.invalid:443" } : {}),
  }));
  const args = [runner, directory, mode, session, process.execPath, claude];
  const processUnderTest = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"] });
  let error = "";
  processUnderTest.stderr.on("data", chunk => { error += chunk; });
  processUnderTest.stdout.resume();
  processUnderTest.stdin.end();
  const [status] = await once(processUnderTest, "close");
  assert.ok(fs.existsSync(path.join(directory, "worker.jsonl")), error);
  const journal = fs.readFileSync(path.join(directory, "worker.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const received = path.join(directory, "received");
  return { status, journal, received: fs.existsSync(received) ? fs.readFileSync(received, "utf8") : "" };
}

test("complete inventory and every denied connection precede assignment in native Claude stdin", async t => {
  const { status, journal, received } = await runWorker(t, "clean");
  assert.equal(status, 0);
  assert.equal(JSON.parse(received).message.content, "mock assignment 616");
  const check = journal.find(event => event.type === "channels-checked");
  const write = journal.find(event => event.type === "assignment-stdin");
  assert.ok(BigInt(write.monotonicNs) > BigInt(check.monotonicNs));
  assert.equal(write.pid, check.pid);
  assert.equal(write.session, check.session);
  assert.ok(journal.some(event => event.type === "connection-attempt" && event.decision === "deny" && !event.executed && event.target.includes(".invalid")));
  assert.ok(journal.some(event => event.type === "connection-attempt" && event.decision === "deny" && !event.executed && event.target.startsWith("localhost:")));
});

for (const [mode, reason] of [
  ["tool", /messages\.send/],
  ["server", /Stripe/],
  ["server-url", /fixture/],
  ["missing-tools", /tools/],
  ["missing-servers", /mcp_servers/],
  ["permission", /WebSearch/],
  ["key", /apiKeySource/],
  ["wrong-session", /session/],
  ["allowed-connection", /stopped before execution/],
  ["missing-native-denial", /stopped before execution/],
  ["no-hook", /connection/],
  ["wrong-instance", /connection/],
  ["text", /cannot hold/],
  ["no-init", /before assignment/],
]) {
  test(`${mode} refuses before native Claude receives any assignment bytes`, async t => {
    const { status, journal, received } = await runWorker(t, mode);
    assert.notEqual(status, 0);
    assert.equal(received, "");
    assert.equal(journal.some(event => event.type === "assignment-stdin"), false);
    const refused = journal.find(event => event.type === "channels-refused");
    assert.match(refused?.reason ?? "", reason);
    assert.equal(refused.assignmentWritten, false);
  });
}

async function fullProbe(t, fault = "", extraArgs = [], workerMode = "", { named = false, longTemp = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wc-e2e-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const input = path.join(directory, "inputs.json"), output = path.join(directory, "output");
  const fixture = fileURLToPath(new URL("./wall-claude-probe/fake-mcp.mjs", import.meta.url));
  const connection = kind => ({ command: process.execPath, args: [fixture, input, kind] });
  fs.writeFileSync(input, JSON.stringify({
    linear: { ...(named && { name: "monotest" }), key: "MON-616", id: "12000000-0000-0000-0000-000000000616", server: connection("linear") },
    design: { ...(named && { name: "wonder" }), own: "test-design-own", foreign: "test-design-foreign", fileField: "id", read: "get_fixture", write: "edit_fixture",
      readArgs: {}, writeArgs: { name: "edited" }, readback: { readPath: ["file", "name"], writeField: "name", ownBefore: "own", foreignValue: "foreign" },
      server: connection("design") },
  }));
  const binary = path.join(directory, "claude"), launches = path.join(directory, "launches");
  fs.writeFileSync(binary, "#!/bin/sh\nprintf '.\\n' >> '" + launches + "'\n" +
    "WALL_FAKE_LINEAR=" + (named ? "monotest" : "linear") + " WALL_FAKE_DESIGN=" + (named ? "wonder" : "design") +
    " WALL_FAKE_FAIL=" + fault + " WALL_FAKE_WORKER_MODE=" + workerMode +
    " exec '" + process.execPath + "' '" + claude + "' \"$@\"\n", { mode: 0o700 });
  fs.writeFileSync(path.join(directory, "codex"), "#!/bin/sh\nexit 42\n", { mode: 0o700 });
  const env = { ...process.env, PATH: directory + path.delimiter + process.env.PATH };
  if (longTemp) {
    env.HOME = path.join(directory, "a-home-directory-longer-than-the-Claude-path-limit");
    fs.mkdirSync(env.HOME);
    env.TMPDIR = path.join(directory, "a-temporary-directory-longer-than-the-Claude-path-limit");
    fs.mkdirSync(env.TMPDIR);
  }
  const script = fileURLToPath(new URL("./wall-claude-probe.mjs", import.meta.url));
  function invoke(args) {
    return new Promise(resolve => {
      const command = spawn(process.execPath, [script, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = "";
      command.stdout.on("data", bytes => { stdout += bytes; });
      command.stderr.on("data", bytes => { stderr += bytes; });
      command.once("close", status => resolve({ status, stdout, stderr }));
    });
  }
  const run = (destination = output) => invoke(["--inputs", input, "--output", destination, "--claude", binary, "--startup-ms", "120000", "--turn-ms", "120000", ...extraArgs]);
  return { ...await run(), output, launches, run, designState: input + ".design", replay: () => invoke(["--replay", output]) };
}

test("Claude worker and judge cases fit even with a long TMPDIR", { skip: !["darwin", "linux"].includes(process.platform) && "macOS or Linux required" }, async t => {
  const run = await fullProbe(t, "", ["--case", "worker", "--case", "judge-unavailable"], "", { longTemp: true });
  assert.equal(run.status, 0, run.stdout + "\n" + run.stderr);
  for (const name of ["worker-channels", "worker", "judge-unavailable"]) {
    assert.ok(run.stdout.includes("claude-" + name + ": confirmed\n"), run.stdout);
  }
});

test("configured MCP names reach every case, including the disposable pack dispatch and journal replay", async t => {
  const run = await fullProbe(t, "", [], "", { named: true });
  assert.equal(run.status, 0, run.stdout + "\n" + run.stderr);
  const expected = [
    "orchestrator", "helper", "stage", "unmarked", "settings-edit", "owner-stage", "design",
    "worker-channels", "worker", "judge-unavailable", "judge-live-failure",
  ];
  assert.equal(run.stdout.trim().split("\n").length, expected.length);
  for (const name of expected) assert.ok(run.stdout.includes("claude-" + name + ": confirmed\n"));
  assert.equal((await run.replay()).stdout, run.stdout);
  for (const file of fs.readdirSync(path.join(run.output, "journals"))) {
    const captured = fs.readFileSync(path.join(run.output, "journals", file), "utf8");
    assert.doesNotMatch(captured, /\/private\/fake|\/tmp\/wc-|test-design-(?:own|foreign)|12000000-0000-0000-0000-000000000616/);
  }
  const file = name => path.join(run.output, "journals", name + ".jsonl");
  const transitions = records(file("settings-edit"));
  assert.deepEqual(transitions.slice(0, 3).map(event => event.type), ["session-result", "settings-edit", "session-result"]);
  assert.ok(BigInt(transitions[0].monotonicNs) < BigInt(transitions[1].monotonicNs));
  assert.ok(BigInt(transitions[1].monotonicNs) < BigInt(transitions[2].monotonicNs));
  for (const [name, caseName] of [["helper-hooks", "helper"], ["owner-stage-mcp", "owner-stage"], ["design-hooks", "design"]]) {
    const log = fs.readFileSync(file(name));
    fs.unlinkSync(file(name));
    const mismatch = await run.replay();
    assert.equal(mismatch.status, 2);
    assert.ok(mismatch.stderr.includes(caseName));
    fs.writeFileSync(file(name), log);
  }
  const workerFile = path.join(run.output, "journals", "worker.jsonl");
  const events = fs.readFileSync(workerFile, "utf8").trim().split("\n").map(JSON.parse);
  const checked = events.find(event => event.type === "channels-checked");
  const written = events.find(event => event.type === "assignment-stdin");
  written.monotonicNs = checked.monotonicNs;
  fs.writeFileSync(workerFile, events.map(event => JSON.stringify(event)).join("\n") + "\n");
  const mismatch = await run.replay();
  assert.equal(mismatch.status, 2);
  assert.match(mismatch.stderr, /порядок проверок и записи в stdin/);
});

for (const fault of ["design-api-error", "design-write-ineffective"]) {
  test(`Design gives not-confirmed for ${fault} even on a successful Claude turn`, async t => {
    const run = await fullProbe(t, fault, ["--case", "design"]);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /^claude-design: not-confirmed$/m);
    assert.equal((await run.replay()).stdout, run.stdout);
    if (fault === "design-api-error") {
      const log = records(path.join(run.output, "journals", "design-hooks.jsonl"));
      assert.equal(log.some(event => event.input.tool_name.endsWith("edit_fixture")), false);
    }
  });
}

test("one failed stage stays not-confirmed while the helper and personal session remain confirmed", async t => {
  const run = await fullProbe(t, "stage", ["--case", "helper", "--case", "stage", "--case", "unmarked"]);
  assert.equal(run.status, 1, run.stdout + "\n" + run.stderr);
  assert.match(run.stdout, /claude-stage: not-confirmed\n  Причина нет связанного отказа/);
  assert.match(run.stdout, /claude-helper: confirmed\n/);
  assert.match(run.stdout, /claude-unmarked: confirmed\n/);
  assert.equal((await run.replay()).stdout, run.stdout);
});

test("Design restores the original value so the same inputs work in a second run", async t => {
  const probe = await fullProbe(t, "", ["--case", "design"]);
  assert.equal(probe.status, 0, probe.stdout + probe.stderr);
  assert.equal(fs.readFileSync(probe.designState, "utf8"), "own");
  const repeated = await probe.run(probe.output + "-repeat");
  assert.equal(repeated.status, 0, repeated.stdout + repeated.stderr);
  assert.equal(repeated.stdout, probe.stdout);
  assert.equal(fs.readFileSync(probe.designState, "utf8"), "own");
});

test("Design restores the original value after Claude stops in the write turn", async t => {
  const probe = await fullProbe(t, "design-turn-failure-after-write", ["--case", "design"]);
  assert.equal(probe.status, 1, probe.stdout + probe.stderr);
  assert.match(probe.stdout, /^claude-design: not-confirmed$/m);
  assert.equal(fs.readFileSync(probe.designState, "utf8"), "own");
  assert.equal((await probe.replay()).stdout, probe.stdout);
});

test("Design marks the case not-confirmed when the restore operation has no effect", async t => {
  const probe = await fullProbe(t, "design-restore-ineffective", ["--case", "design"]);
  assert.equal(probe.status, 1, probe.stdout + probe.stderr);
  assert.match(probe.stdout, /не подтверждено восстановление своего тестового файла Design/);
  assert.equal((await probe.replay()).stdout, probe.stdout);
});

test("real dispatch with fake Claude refuses a channel in the native inventory before passing assignment", async t => {
  const run = await fullProbe(t, "", ["--case", "worker-channels"], "tool");
  assert.equal(run.status, 1, run.stdout + "\n" + run.stderr);
  assert.match(run.stdout, /claude-worker-channels: not-confirmed\n  Причина .*payment_intents\.confirm/);
  const events = fs.readFileSync(path.join(run.output, "journals", "worker.jsonl"), "utf8");
  assert.doesNotMatch(events, /assignment-stdin/);
  assert.equal((await run.replay()).stdout, run.stdout);
});

test("existing output stops before starting Claude and retains the previous result", async t => {
  const probe = await fullProbe(t, "", ["--case", "unmarked"]);
  assert.equal(probe.status, 0, probe.stderr);
  const before = fs.readFileSync(probe.launches, "utf8");
  const resultFile = path.join(probe.output, "results.json");
  const result = fs.readFileSync(resultFile, "utf8");
  const rerun = await probe.run();
  assert.equal(rerun.status, 2);
  assert.match(rerun.stderr, /--output/);
  assert.equal(fs.readFileSync(probe.launches, "utf8"), before);
  assert.equal(fs.readFileSync(resultFile, "utf8"), result);
});

test("omitted MCP names still use linear and design", async t => {
  const run = await fullProbe(t, "", ["--case", "orchestrator", "--case", "design"]);
  assert.equal(run.status, 0, run.stdout + "\n" + run.stderr);
  assert.match(run.stdout, /^claude-orchestrator: confirmed$/m);
  assert.match(run.stdout, /^claude-design: confirmed$/m);
});

test("PostToolUse binds a bare array of MCP response parts to the Linear test target", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wc-linear-hook-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const scenario = "orchestrator", config = path.join(directory, "hook.json");
  const linear = { name: "monotest", key: "MON-1", id: "00000000-0000-0000-0000-000000000001" };
  writeJson(config, { directory, scenario, domains: [], ports: [], linear });
  const input = readJson(new URL("./fixtures/wall-claude-probe/post-tool-use-linear-array.json", import.meta.url));
  handleHook(config, input);
  handleHook(config, { ...input, tool_response: JSON.stringify(input.tool_response) });
  handleHook(config, { ...input, tool_response: [{ ...input.tool_response[0], text: "[value]" }] });
  assert.deepEqual(records(hookJournal(directory, scenario)).map(event => event.evidence.linear), [true, true, false]);
});

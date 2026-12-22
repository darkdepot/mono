import "./fixtures/terminal-ancestry.mjs";
import { registerFixtureCatalog } from "./test-fixtures/decision-home.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { copyPluginFixture, writeWatcherFixture } from "./plugin-fixture.mjs";
import { deliveryCapability, deliveryReadiness, selectWorkerAttempt, workerLog, workerTransport } from "./worker-transport.mjs";
import { resolveAgyModel } from "./transports/agy-cli.mjs";
import { parseAgyMcpList, resolveLinearPath } from "./transports/agy-linear.mjs";
import { confirmedLinearWrites, recordWorkerDeath } from "./orchestrator/worker-deaths.mjs";
import { packDefaults, readSettings } from "./settings.mjs";
import { resolveModelRoutes, resolveRole, resolveWorkerRole, streamFailureCause, validateModels, workerDeathCause, workerTransportConflict, workerTransportName } from "./runtime.mjs";
import { checkModels, checkSettingsModels, loginTargets, probeLoginStatus } from "./login-preflight.mjs";
import { settingsCheck } from "./settings-check.mjs";

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtureLog = path.join(checkout, "scripts/fixtures/agy-stream-json.jsonl");
const fakeLoginBin = path.join(checkout, "scripts/test-fixtures/fake-login-probe.mjs");
const defaults = packDefaults();
const packModel = (role, family) => defaults.models.roles[role][family].model;
const codexReviewModel = packModel("code-review", "gpt");
const claudeWorkerModel = packModel("worker-default", "claude");

const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};

function makeFakeAgy(dir, { mcpOutput = "", mcpExit = 0, modes = {} } = {}) {
  const bin = path.join(dir, "agy");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const value = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : null;
if (args[0] === "mcp" && args[1] === "list") {
  process.stdout.write(${JSON.stringify(mcpOutput)});
  process.exit(${mcpExit});
}
if (args[0] === "models") {
  if (${JSON.stringify(Boolean(modes.loggedOut))}) {
    console.error("Error: Please sign in to view available models. Launch the CLI without arguments to sign in.");
    process.exit(1);
  }
  console.log("gemini-4-neon-high            Gemini Neon (High)");
  console.log("gemini-4-neon-xhigh           Gemini Neon (XHigh)");
  process.exit(0);
}
const record = ${JSON.stringify(modes.recordFile ?? null)};
if (record) {
  fs.appendFileSync(record, JSON.stringify({ args, cwd: process.cwd() }) + "\\n");
}
const cid = ${JSON.stringify(modes.initConversation ?? null)} || value("--conversation") || "11111111-2222-4333-8444-555555555555";
const model = ${JSON.stringify(modes.initModel ?? null)} || value("--model") || "gemini-4-neon-high";
if (${JSON.stringify(Boolean(modes.ignoreSigterm))}) {
  process.on("SIGTERM", () => {});
}
const waitAckCommand = ${JSON.stringify(modes.waitAckCommand ?? null)};
const stayAliveMs = ${JSON.stringify(modes.stayAliveMs ?? 0)};
const waitForFile = ${JSON.stringify(modes.waitForFile ?? null)};
function emitAndRun() {
  console.log(JSON.stringify({ event: "init", conversation_id: cid, init: { model, cwd: process.cwd(), tools: ["run_command", "view_file", "call_mcp_tool"], permission_mode: "always-proceed" } }));
  if (waitAckCommand) {
    console.log(JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: cid, step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: waitAckCommand } },
      },
    }));
  }
  if (stayAliveMs > 0) {
    setTimeout(() => process.exit(0), stayAliveMs);
  } else {
    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: cid, step_index: 0, state: "DONE", step_type: "user_input" } }));
    const turn = value("--conversation") ? 2 : 1;
    console.log(JSON.stringify({ event: "result", result: { conversation_id: cid, status: "SUCCESS", response: "ok", duration_seconds: 0.5, num_turns: turn, usage: { input_tokens: 100 * turn, output_tokens: 10 * turn, thinking_tokens: 5 * turn, cache_read_tokens: 50 * turn, total_tokens: 110 * turn } } }));
  }
}
if (waitForFile && !fs.existsSync(waitForFile)) {
  const poll = setInterval(() => {
    if (fs.existsSync(waitForFile)) {
      clearInterval(poll);
      emitAndRun();
    }
  }, 20);
} else {
  emitAndRun();
}
`;
  write(bin, script);
  fs.chmodSync(bin, 0o700);
  return bin;
}

test("resolveAgyModel maps split Workbench model+effort and fused agy ids explicitly", () => {
  assert.deepEqual(resolveAgyModel("gemini-4-neon", "high"), {
    requestedModel: "gemini-4-neon",
    baseModel: "gemini-4-neon",
    effort: "high",
    cliModel: "gemini-4-neon-high",
    cliEffort: "high",
    fused: true,
  });
  assert.deepEqual(resolveAgyModel("gemini-4-neon", "xhigh"), {
    requestedModel: "gemini-4-neon",
    baseModel: "gemini-4-neon",
    effort: "xhigh",
    cliModel: "gemini-4-neon-xhigh",
    cliEffort: "xhigh",
    fused: true,
  });
  assert.deepEqual(resolveAgyModel("gemini-4-neon-xhigh", "xhigh"), {
    requestedModel: "gemini-4-neon-xhigh",
    baseModel: "gemini-4-neon",
    effort: "xhigh",
    cliModel: "gemini-4-neon-xhigh",
    cliEffort: "xhigh",
    fused: true,
  });
  assert.deepEqual(resolveAgyModel("gemini-4-neon-medium", null), {
    requestedModel: "gemini-4-neon-medium",
    baseModel: "gemini-4-neon",
    effort: "medium",
    cliModel: "gemini-4-neon-medium",
    cliEffort: "medium",
    fused: true,
  });
  assert.throws(
    () => resolveAgyModel("gemini-4-neon-high", "xhigh"),
    /embeds effort high, which conflicts with requested effort xhigh/
  );
  // Models outside the known split-effort catalog pass through unchanged without inventing suffixes.
  assert.deepEqual(resolveAgyModel("gemini-pro-orchestrator-neon", "high"), {
    requestedModel: "gemini-pro-orchestrator-neon",
    baseModel: "gemini-pro-orchestrator-neon",
    effort: "high",
    cliModel: "gemini-pro-orchestrator-neon",
    cliEffort: "high",
    fused: false,
  });
});

test("agy-cli builds launch and resume argv with pinned model, effort, add-dir, and conversation id", () => {
  const transport = workerTransport("agy-cli");
  assert.ok(transport);
  assert.deepEqual(transport.workerRoles, ["worker-default", "worker-complex"]);
  assert.equal(transport.complexRole, "worker-complex");
  assert.equal(transport.linearWrites, true);

  const entry = {
    worktree: "/fixture/worktree",
    thread_id: "ba61e729-3c96-4b40-a4c4-d6442f9ddb61",
    model_launch: { model_parameter: "gemini-4-neon", effort_parameter: "high" },
  };
  const launch = transport.invocation(entry, {
    reportsDir: "/fixture/control/reports",
    prompt: "deliver task",
    resume: false,
  });
  assert.equal(launch.command, "agy");
  assert.equal(launch.stdin, undefined);
  assert.deepEqual(launch.args, [
    "--print", "deliver task",
    "--output-format", "stream-json",
    "--model", "gemini-4-neon-high",
    "--effort", "high",
    "--dangerously-skip-permissions",
    "--no-server",
    "--add-dir", "/fixture/control/reports",
  ]);

  const complexEntry = {
    ...entry,
    model_launch: { model_parameter: "gemini-4-neon", effort_parameter: "xhigh" },
  };
  const resumed = transport.invocation(complexEntry, {
    reportsDir: "/fixture/control/reports",
    prompt: "continue task",
    resume: true,
  });
  assert.deepEqual(resumed.args, [
    "--print", "continue task",
    "--output-format", "stream-json",
    "--model", "gemini-4-neon-xhigh",
    "--effort", "xhigh",
    "--dangerously-skip-permissions",
    "--no-server",
    "--add-dir", "/fixture/control/reports",
    "--conversation", "ba61e729-3c96-4b40-a4c4-d6442f9ddb61",
  ]);

  // Same reportsDir as worktree omits redundant --add-dir.
  const sameDir = transport.invocation(entry, { reportsDir: "/fixture/worktree", prompt: "ok", resume: false });
  assert.equal(sameDir.args.includes("--add-dir"), false);
});

test("agy-cli parses real captured stream-json fixture (init, tools, cumulative resume usage, metadata)", () => {
  const parsed = workerLog(fixtureLog);
  assert.equal(parsed.transport.transport, "agy-cli");
  assert.deepEqual(parsed.errors, []);

  const inits = parsed.events.map(({ value }) => parsed.transport.startIdentity(value)).filter(Boolean);
  assert.equal(inits.length, 2);
  assert.deepEqual(inits[0], { thread_id: "ba61e729-3c96-4b40-a4c4-d6442f9ddb61", model: "gemini-4-neon-high" });
  assert.deepEqual(inits[1], { thread_id: "ba61e729-3c96-4b40-a4c4-d6442f9ddb61", model: "gemini-4-neon-high" });

  // Usage: two cumulative result events across resume -> thread-total, no double counting;
  // uncached input_tokens (28302) + cache_read_tokens (58065) = 86367 total input_tokens.
  const measured = parsed.transport.attemptUsage(parsed, "agy-stream-json.jsonl");
  assert.equal(measured.status, "measured");
  assert.equal(measured.complete, true);
  assert.equal(measured.turns, 2);
  assert.equal(measured.counting, "thread-total");
  assert.deepEqual(measured.usage, {
    input_tokens: 28302 + 58065,
    cached_input_tokens: 58065,
    cache_write_input_tokens: 0,
    output_tokens: 792,
    reasoning_output_tokens: 596,
    uncached_input_tokens: 28302,
    non_overlapping_total_tokens: 28302 + 58065 + 792,
  });

  // Model metadata from mono.launch and from agy init (fused model + effort, and unfused fallback).
  const metadata = parsed.events.map(({ value }) => parsed.transport.modelMetadata(value, "agy.jsonl")).filter(Boolean);
  assert.deepEqual(metadata[0], { model: "gemini-4-neon", effort: "high", source: "agy.jsonl" });
  assert.deepEqual(metadata[1], { model: "gemini-4-neon-high", effort: "high", source: "agy.jsonl" });
  assert.deepEqual(
    parsed.transport.modelMetadata({ event: "init", conversation_id: "cid-1", init: { model: "gemini-4-neon" } }, "agy.jsonl"),
    { model: "gemini-4-neon", effort: "unavailable: effort is requested, not observed", source: "agy.jsonl" }
  );

  // Read inputs counted once on DONE tool step; command output extracted from DONE run_command step.
  const reads = parsed.events.map(({ value }) => parsed.transport.readingInputs(value)).filter(Boolean);
  assert.deepEqual(reads, [["/tmp/agy-fixture/sample.txt"]]);
  const outputs = parsed.events.map(({ value }) => parsed.transport.commandOutput(value)).filter(Boolean);
  assert.deepEqual(outputs, ["Command exited with code 0.\n\nCommand output:\nhi-from-shell\r\n"]);
});

test("agy-cli tracks waitingCommand, runningCommandState, turnState, and error/interrupted usage", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-state-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transport = workerTransport("agy-cli");
  const log = path.join(dir, "MONO-99-mono-deliver-a1.jsonl");
  const cid = "cid-wait-1";
  const entry = { log, thread_id: cid };

  const writeLines = lines => fs.writeFileSync(log, lines.map(line => JSON.stringify(line)).join("\n") + "\n");
  const init = { event: "init", conversation_id: cid, init: { model: "gemini-4-neon-high" } };
  const waitStart = {
    event: "step_update",
    step_update: {
      conversation_id: cid, step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "run_command",
      tool_info: { name: "run_command", parameters: { CommandLine: "node '/pack/scripts/delivery-state.mjs' wait-ack --root '/r' --issue MONO-99 --attempt 1" } },
    },
  };
  const waitDone = {
    event: "step_update",
    step_update: {
      conversation_id: cid, step_index: 3, state: "DONE", step_type: "tool", tool_name: "run_command",
      tool_info: { name: "run_command", parameters: { CommandLine: "node '/pack/scripts/delivery-state.mjs' wait-ack --root '/r' --issue MONO-99 --attempt 1" }, output: "released" },
    },
  };
  writeLines([init, waitStart]);
  assert.equal(transport.waitingCommand(entry, "MONO-99", 1), true);
  assert.equal(transport.waitingCommand(entry, "MONO-99", 2), false);
  const runningId = transport.runningCommandState(entry);
  assert.equal(typeof runningId, "string");
  assert.strictEqual(transport.runningCommandState(entry), runningId);
  assert.equal(transport.turnState(entry), null);

  writeLines([init, waitStart, waitDone]);
  assert.equal(transport.waitingCommand(entry, "MONO-99", 1), false);
  assert.equal(transport.runningCommandState(entry), null);

  const errorResult = {
    event: "result",
    result: {
      conversation_id: cid, status: "ERROR", response: "",
      error: 'invalid model selection (--model "bad-model" --effort ""): bad-model is not recognized',
      duration_seconds: 0, num_turns: 0,
      usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
      finished_reason: "error",
    },
  };
  writeLines([init, errorResult]);
  assert.deepEqual(transport.turnState(entry), { status: "failed", session: cid });
  assert.equal(streamFailureCause(JSON.stringify(errorResult)), "model");
  assert.equal(workerDeathCause(log), "model");

  const rateLimitResult = {
    event: "result",
    result: { conversation_id: cid, status: "ERROR", error: "HTTP 429 too many requests", usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0 } },
  };
  assert.equal(streamFailureCause(JSON.stringify(rateLimitResult)), "rate-limit");

  const parsedErr = transport.readLog(log);
  const errUsage = transport.attemptUsage(parsedErr, "err.jsonl");
  assert.equal(errUsage.complete, false);
  assert.match(errUsage.status, /^incomplete:/);
});

test("config validation, route resolution, transport selection, and conflict detection for antigravity / agy-cli", t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "agy-config-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const productConfig = {
    schemaVersion: 1,
    projectName: "Fixture Agy",
    linearTeam: "Fixture",
    languages: { linear: "Russian", repo: "English" },
    models: {
      roles: {
        "worker-default": { engine: "antigravity", model: "gemini-4-neon", effort: "high" },
        "worker-complex": { engine: "antigravity", model: "gemini-4-neon", effort: "xhigh" },
        "code-review": { engine: "codex", model: codexReviewModel, effort: "high" },
      },
    },
  };
  write(path.join(repo, ".agents/mono-workflow.config.json"), productConfig);
  const checked = spawnSync(process.execPath, ["scripts/project-config.mjs", "--repo", repo, "--check"], { cwd: checkout, encoding: "utf8" });
  assert.equal(checked.status, 0, checked.stderr + checked.stdout);

  // Role routes resolve accurately and code-review stays on Codex untouched.
  const roles = validateModels(productConfig, { reviewerRole: "code-review" });
  assert.deepEqual(roles["worker-default"], {
    engine: "antigravity", model: "gemini-4-neon", effort: "high",
    provider: { id: "google", endpoint: null }, credentialEnv: null,
  });
  assert.deepEqual(roles["worker-complex"], {
    engine: "antigravity", model: "gemini-4-neon", effort: "xhigh",
    provider: { id: "google", endpoint: null }, credentialEnv: null,
  });
  assert.equal(roles["code-review"].engine, "codex");
  assert.equal(roles["code-review"].model, codexReviewModel);

  const settings = readSettings({ config: productConfig, overlay: false });
  assert.deepEqual(settings.errors, []);

  // Transport auto-selection from engine=antigravity (no orchestration.transport needed).
  assert.equal(workerTransportName(productConfig, "worker-default"), "agy-cli");
  assert.equal(workerTransportName(productConfig, "worker-complex"), "agy-cli");
  assert.equal(selectWorkerAttempt(productConfig, undefined).transport.transport, "agy-cli");
  assert.equal(selectWorkerAttempt(productConfig, "worker-complex").transport.transport, "agy-cli");

  // Explicit orchestration.transport: "agy-cli" without model overrides resolves Antigravity defaults
  // and keeps code-review untouched.
  const transportOnly = {
    schemaVersion: 1, projectName: "Fixture Agy", linearTeam: "Fixture",
    languages: { linear: "Russian", repo: "English" },
    orchestration: { transport: "agy-cli" },
  };
  write(path.join(repo, ".agents/mono-workflow.config.json"), transportOnly);
  const checkedTransportOnly = spawnSync(process.execPath, ["scripts/project-config.mjs", "--repo", repo, "--check"], { cwd: checkout, encoding: "utf8" });
  assert.equal(checkedTransportOnly.status, 0, checkedTransportOnly.stderr + checkedTransportOnly.stdout);
  assert.equal(workerTransportName(transportOnly, "worker-default"), "agy-cli");
  assert.equal(workerTransportConflict(transportOnly, "worker-default"), null);
  const defaultAgy = resolveWorkerRole("worker-default", transportOnly, "agy-cli");
  assert.deepEqual([defaultAgy.engine, defaultAgy.model, defaultAgy.effort], ["antigravity", "gemini-4-neon", "high"]);
  const complexAgy = resolveWorkerRole("worker-complex", transportOnly, "agy-cli");
  assert.deepEqual([complexAgy.engine, complexAgy.model, complexAgy.effort], ["antigravity", "gemini-4-neon", "xhigh"]);
  const reviewUnchanged = resolveRole("code-review", transportOnly);
  assert.equal(reviewUnchanged.engine, "claude");

  // code-review rejects antigravity.
  assert.throws(
    () => validateModels({ models: { roles: { "code-review": { engine: "antigravity", model: "gemini-4-neon", effort: "high" } } } }, { reviewerRole: "code-review" }),
    /code-review: unsupported engine\/transport/
  );

  // Conflict detection in both directions.
  const conflictAgyVsCodex = {
    orchestration: { transport: "agy-cli" },
    models: { roles: { "worker-default": { engine: "codex", model: codexReviewModel, effort: "high" } } },
  };
  assert.match(workerTransportConflict(conflictAgyVsCodex, "worker-default"), /worker-default .*orchestration\.transport=agy-cli/);
  assert.throws(() => selectWorkerAttempt(conflictAgyVsCodex, "worker-default"), /orchestration\.transport=agy-cli/);

  const conflictCodexVsAgy = {
    orchestration: { transport: "codex-cli" },
    models: { roles: { "worker-default": { engine: "antigravity", model: "gemini-4-neon", effort: "high" } } },
  };
  assert.match(workerTransportConflict(conflictCodexVsAgy, "worker-default"), /worker-default \(gemini-4-neon\).*orchestration\.transport=codex-cli/);
  assert.throws(() => selectWorkerAttempt(conflictCodexVsAgy, "worker-default"), /orchestration\.transport=codex-cli/);

  const conflictClaudeVsAgy = {
    orchestration: { transport: "claude-cli" },
    models: { roles: { "worker-complex": { transport: "agy-cli", model: "gemini-4-neon", effort: "xhigh" } } },
  };
  assert.match(workerTransportConflict(conflictClaudeVsAgy, "worker-complex"), /worker-complex \(gemini-4-neon\).*orchestration\.transport=claude-cli/);
});

test("model catalog and login preflight checks validate antigravity routes and logins", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-preflight-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const validRoute = resolveRole("worker-default", {
    models: { roles: { "worker-default": { engine: "antigravity", model: "gemini-4-neon", effort: "high" } } },
  });
  const fusedRoute = resolveRole("worker-complex", {
    models: { roles: { "worker-complex": { engine: "antigravity", model: "gemini-4-neon-xhigh", effort: "xhigh" } } },
  });
  const badEffortRoute = resolveRole("worker-default", {
    models: { roles: { "worker-default": { engine: "antigravity", model: "gemini-4-neon", effort: "max" } } },
  });
  const unknownModelRoute = resolveRole("worker-default", {
    models: { roles: { "worker-default": { engine: "antigravity", model: "gemini-99-unknown", effort: "high" } } },
  });

  assert.equal(checkModels({ roles: { "worker-default": validRoute, "worker-complex": fusedRoute } }).refusal, null);
  assert.match(checkModels({ roles: { "worker-default": badEffortRoute } }).refusal, /глубина max модели gemini-4-neon/);
  assert.match(checkModels({ roles: { "worker-default": unknownModelRoute } }).refusal, /модель gemini-99-unknown.*неизвестна/);

  const targets = loginTargets({
    workerTransport: "agy-cli",
    roles: {
      "worker-default": validRoute,
      "code-review": resolveRole("code-review", { models: { roles: { "code-review": { engine: "codex", model: codexReviewModel, effort: "high" } } } }),
      "code-review-checker": resolveRole("code-review-checker", {}),
    },
  }, "worker-default", { HOME: "/home/owner" });
  assert.ok(targets.some(item => item.engine === "antigravity" && item.uses.includes("worker-default")));

  // Probe login via fake-login-probe.mjs.
  const okProbe = await probeLoginStatus("antigravity", { PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: fakeLoginBin, MONO_FAKE_LOGIN: "{}" });
  assert.equal(okProbe, true);
  const outProbe = await probeLoginStatus("antigravity", { PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: fakeLoginBin, MONO_FAKE_LOGIN: JSON.stringify({ antigravity: false }) });
  assert.equal(outProbe, false);

  // checkSettingsModels validates family, effort, and login for antigravity.
  const settingsOk = await checkSettingsModels([["worker-default", validRoute], ["worker-complex", fusedRoute]], {
    login: async () => true,
  });
  assert.deepEqual(settingsOk.errors, []);

  const wrongFamily = await checkSettingsModels([
    ["worker-default", { ...validRoute, model: codexReviewModel }],
    ["worker-complex", { ...validRoute, model: claudeWorkerModel }],
  ], { login: async () => true });
  assert.equal(wrongFamily.errors.length, 2);
  assert.ok(wrongFamily.errors.every(line => /модель другой семьи, выбран Antigravity/.test(line)));

  const loggedOut = await checkSettingsModels([["worker-default", validRoute]], { login: async () => false });
  assert.match(loggedOut.errors.join("\n"), /войди в Antigravity.*agy login/);
});

test("deliveryReadiness and resolveLinearPath check agy mcp list honestly (enabled, missing, disabled, missing CLI)", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-linear-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(deliveryCapability("agy-cli"), { ok: true });

  // Parser handles real table format, disabled rows, and empty notice.
  const sampleTable = [
    "NAME      TYPE   STATUS    COMMAND/URL",
    "exa       stdio  enabled   /usr/local/bin/exa",
    "linear    http   enabled   https://mcp.linear.app/mcp",
    "paper     stdio  disabled  /usr/local/bin/paper",
  ].join("\n");
  assert.deepEqual(parseAgyMcpList(sampleTable), [
    { name: "exa", type: "stdio", status: "enabled", enabled: true },
    { name: "linear", type: "http", status: "enabled", enabled: true },
    { name: "paper", type: "stdio", status: "disabled", enabled: false },
  ]);
  assert.deepEqual(parseAgyMcpList("No MCP servers configured.\n"), []);

  // Connected / enabled linear server passes.
  const enabledDir = path.join(dir, "enabled");
  const enabledBin = makeFakeAgy(enabledDir, { mcpOutput: sampleTable });
  assert.deepEqual(resolveLinearPath({ env: { ...process.env, MONO_AGY_PROBE_BIN: enabledBin }, cwd: dir }), {
    kind: "mcp", name: "linear", type: "http",
  });
  assert.deepEqual(deliveryReadiness("agy-cli", { env: { ...process.env, MONO_AGY_PROBE_BIN: enabledBin }, cwd: dir }), { ok: true });

  // Missing linear server (only exa configured) fails cleanly.
  const missingDir = path.join(dir, "missing");
  const missingBin = makeFakeAgy(missingDir, {
    mcpOutput: "NAME  TYPE   STATUS   COMMAND/URL\nexa   stdio  enabled  /usr/local/bin/exa\n",
  });
  const missingReady = deliveryReadiness("agy-cli", { env: { ...process.env, MONO_AGY_PROBE_BIN: missingBin }, cwd: dir });
  assert.equal(missingReady.ok, false);
  assert.match(missingReady.reason, /linear-unavailable: no linear MCP server configured in Antigravity/);

  // Empty MCP list fails cleanly.
  const emptyDir = path.join(dir, "empty");
  const emptyBin = makeFakeAgy(emptyDir, { mcpOutput: "No MCP servers configured.\n" });
  const emptyReady = deliveryReadiness("agy-cli", { env: { ...process.env, MONO_AGY_PROBE_BIN: emptyBin }, cwd: dir });
  assert.equal(emptyReady.ok, false);
  assert.match(emptyReady.reason, /linear-unavailable/);

  // Disabled linear server fails cleanly.
  const disabledDir = path.join(dir, "disabled");
  const disabledBin = makeFakeAgy(disabledDir, {
    mcpOutput: "NAME    TYPE  STATUS    COMMAND/URL\nlinear  http  disabled  https://mcp.linear.app/mcp\n",
  });
  const disabledReady = deliveryReadiness("agy-cli", { env: { ...process.env, MONO_AGY_PROBE_BIN: disabledBin }, cwd: dir });
  assert.equal(disabledReady.ok, false);
  assert.match(disabledReady.reason, /linear-unavailable: the linear MCP server in Antigravity is disabled/);

  // Missing agy binary fails cleanly without throwing.
  const absentReady = deliveryReadiness("agy-cli", { env: { ...process.env, MONO_AGY_PROBE_BIN: path.join(dir, "no-such-agy") }, cwd: dir });
  assert.equal(absentReady.ok, false);
  assert.match(absentReady.reason, /agy-cli is not installed/);
});

test("orchestrator spawnWorker and resumeWorker launch, pin actual_model, refuse without Linear MCP, and resume agy-cli", async t => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-launch-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const repo = path.join(scratch, "repo");
  const root = path.join(scratch, "control");
  const pack = path.join(scratch, "pack");
  const skills = path.join(scratch, "skills");
  const bin = path.join(scratch, "bin");
  const evidence = path.join(scratch, "evidence");
  const temp = path.join(scratch, "temp");
  for (const dir of [repo, root, skills, bin, evidence, temp]) fs.mkdirSync(dir, { recursive: true });
  copyPluginFixture(pack);

  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "-b", "mono/agy-1");
  const configFile = path.join(repo, ".agents/mono-workflow.config.json");
  write(configFile, {
    schemaVersion: 1,
    projectName: "Fixture Agy",
    linearTeam: "Fixture",
    languages: { linear: "Russian", repo: "English" },
    models: {
      roles: {
        "worker-default": { engine: "antigravity", model: "gemini-4-neon", effort: "high" },
        "worker-complex": { engine: "antigravity", model: "gemini-4-neon", effort: "xhigh" },
        "code-review": { engine: "codex", model: codexReviewModel, effort: "high" },
      },
    },
  });
  git("add", ".");
  git("commit", "-m", "fixture");
  const base = git("rev-parse", "HEAD");
  const gitDir = fs.realpathSync(git("rev-parse", "--absolute-git-dir"));
  const reportsDir = path.join(root, "reports");
  fs.mkdirSync(reportsDir, { recursive: true });
  const roots = [...new Set([repo, reportsDir, gitDir, temp].map(p => fs.realpathSync(p)))].sort();
  const dispatchFile = path.join(scratch, "dispatch.md");
  write(dispatchFile, "# Fixture dispatch\n");
  write(path.join(root, "control.json"), { state: "active", halt: false });
  write(path.join(root, "workers.json"), {});

  const recordFile = path.join(scratch, "agy-calls.jsonl");
  const savedEnv = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  });
  process.env.PATH = `${bin}${path.delimiter}${savedEnv.PATH}`;
  process.env.MONO_LOGIN_PROBE_BIN = fakeLoginBin;
  process.env.MONO_FAKE_LOGIN = "{}";
  writeWatcherFixture(root, process.env);

  const { spawnWorker, resumeWorker, resolveWorkerPins } = await import(pathToFileURL(path.join(pack, "scripts/orchestrator/launch.mjs")));
  const { packLayout } = await import(pathToFileURL(path.join(pack, "scripts/runtime.mjs")));
  const installed = packLayout(pack).identity();

  const request = {
    root, issue: "AGY-1", worktree: repo, branch: "mono/agy-1", base, packRoot: pack, skillsRoot: skills,
    ...installed, dispatchFile, evidenceRoot: evidence, writable_roots: [temp], workerWritableRoots: roots,
    gates: [], lifecycle_moves: [], config: configFile, product_name: "fixture-agy",
    handshake: "resume", profile: "full", risk: "standard", critical: null, afk: true, openDecisions: 0,
  };

  // Pin resolution works with antigravity worker + codex code-review.
  const pins = resolveWorkerPins(request);
  assert.equal(pins.workerTransport, "agy-cli");
  assert.equal(pins.roles["worker-default"].engine, "antigravity");
  assert.equal(pins.roles["worker-default"].model, "gemini-4-neon");
  assert.equal(pins.roles["code-review"].engine, "codex");
  assert.equal(pins.roles["code-review"].model, codexReviewModel);

  // 1) Refusal when Linear MCP is missing in agy: no attempt registered.
  makeFakeAgy(bin, { mcpOutput: "No MCP servers configured.\n", modes: { recordFile } });
  await assert.rejects(() => spawnWorker(request), /linear-unavailable/);
  assert.equal(fs.existsSync(path.join(root, "attempts.json")), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8")), {});

  // 2) Launch succeeds when Linear MCP is enabled; records conversation_id and actual_model from init.
  makeFakeAgy(bin, {
    mcpOutput: "NAME    TYPE  STATUS   COMMAND/URL\nlinear  http  enabled  https://mcp.linear.app/mcp\n",
    modes: { recordFile },
  });
  const spawned = await spawnWorker(request);
  t.after(() => {
    for (const pid of [spawned.collector?.pid, spawned.pid]) {
      if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} }
    }
  });
  assert.equal(spawned.attempt, 1);
  assert.equal(spawned.thread_id, "11111111-2222-4333-8444-555555555555");

  const registry = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"));
  const saved = registry["AGY-1"];
  assert.equal(saved.transport, "agy-cli");
  assert.equal(saved.model, "gemini-4-neon");
  assert.equal(saved.effort, "high");
  assert.equal(saved.model_launch.case, "agy-cli");
  assert.equal(saved.model_launch.model_parameter, "gemini-4-neon");
  assert.equal(saved.model_launch.effort_parameter, "high");
  assert.equal(saved.model_launch.actual_model, "gemini-4-neon-high");
  assert.equal(saved.model_launch.evidence, "agy-cli init identity");
  assert.deepEqual(saved.linearPath, { kind: "mcp", name: "linear", type: "http" });

  // Wait for stub process to finish cleanly, then resume the same conversation.
  for (let i = 0; i < 40; i++) {
    try { process.kill(saved.pid, 0); await new Promise(resolve => setTimeout(resolve, 50)); }
    catch { break; }
  }
  const resumeFile = path.join(scratch, "resume.md");
  write(resumeFile, "Follow-up instruction");
  const resumed = await resumeWorker({ root, issue: "AGY-1", resumeFile });
  assert.equal(resumed.thread_id, "11111111-2222-4333-8444-555555555555");
  for (let i = 0; i < 40; i++) {
    try { process.kill(resumed.pid, 0); await new Promise(resolve => setTimeout(resolve, 50)); }
    catch { break; }
  }

  const calls = fs.readFileSync(recordFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args.includes("--conversation"), false);
  assert.equal(calls[0].args[calls[0].args.indexOf("--model") + 1], "gemini-4-neon-high");
  assert.equal(calls[0].args[calls[0].args.indexOf("--effort") + 1], "high");
  assert.equal(calls[1].args[calls[1].args.indexOf("--conversation") + 1], "11111111-2222-4333-8444-555555555555");
  assert.equal(calls[1].args[calls[1].args.indexOf("--model") + 1], "gemini-4-neon-high");

  // workerLog reads back the full launch + resume journal cleanly.
  const logRead = workerLog(saved.log);
  assert.equal(logRead.transport.transport, "agy-cli");
  const usage = logRead.transport.attemptUsage(logRead, path.basename(saved.log));
  assert.equal(usage.complete, true);
  assert.equal(usage.turns, 2);
  assert.equal(usage.counting, "thread-total");
  assert.equal(usage.usage.uncached_input_tokens, 200);
  assert.equal(usage.usage.cached_input_tokens, 100);
});

test("settingsCheck reports agy-cli delivery readiness and warns when complex worker falls back to Codex", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-settings-check-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, "product"), home = path.join(tmp, "home"), state = path.join(tmp, "state");
  fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  write(path.join(repo, ".agents/mono-workflow.config.json"), {
    schemaVersion: 1, projectName: "Fixture Agy", linearTeam: "Fixture",
    languages: { linear: "Russian", repo: "English" },
    orchestration: { ship: { greptile: { mode: "none" } } },
    models: { roles: { "worker-default": { engine: "antigravity", model: "gemini-4-neon", effort: "high" } } },
  });
  const host = {
    installed: () => [{ installPath: checkout, version: fs.readFileSync(path.join(checkout, "VERSION"), "utf8").trim(), lastUpdated: "2026-12-01T00:00:00.000Z" }],
    profiles: () => [], copies: () => [], processes: () => [], cwdOf: () => repo,
    attemptState: () => ({ state: "landed" }),
    delivery: transport => transport === "agy-cli"
      ? { ok: false, reason: "agy-cli cannot deliver on this computer: linear-unavailable" }
      : { ok: true },
    modelProbes: {
      catalog: () => ({ bundled: { models: [{ slug: packModel("worker-complex", "gpt"), supported_reasoning_levels: ["low", "medium", "high", "xhigh"].map(effort => ({ effort })) }] }, liveAvailable: false }),
      login: async () => true,
    },
  };
  const result = await settingsCheck({ repo, home, env: { MONO_WORKFLOW_STATE_ROOT: state }, host, roles: [] });
  assert.equal(result.delivery.transport, "agy-cli");
  assert.equal(result.delivery.ok, false);
  assert.match(result.text, /Исполнитель задач agy-cli \(семья роли worker-default\) не сможет вести задачи/);
  assert.ok(result.warnings.includes("сложная попытка пойдёт через Codex; чтобы работать без Codex, выберите worker-complex на Antigravity"));
});

async function setupLaunchFixture(t, issue = "AGY-FIX", { gates = [], lifecycle_moves = [], withPins = false, handshake = "resume" } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-reg-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const repo = path.join(scratch, "repo");
  const root = path.join(scratch, "control");
  const pack = path.join(scratch, "pack");
  const skills = path.join(scratch, "skills");
  const bin = path.join(scratch, "bin");
  const evidence = path.join(scratch, "evidence");
  const temp = path.join(scratch, "temp");
  for (const dir of [repo, root, skills, bin, evidence, temp]) fs.mkdirSync(dir, { recursive: true });
  copyPluginFixture(pack);

  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "-b", `mono/${issue.toLowerCase()}`);
  const configFile = path.join(repo, ".agents/mono-workflow.config.json");
  write(configFile, {
    schemaVersion: 1,
    projectName: "Fixture Agy",
    linearTeam: "Fixture",
    languages: { linear: "Russian", repo: "English" },
    models: {
      roles: {
        "worker-default": { engine: "antigravity", model: "gemini-4-neon", effort: "high" },
        "worker-complex": { engine: "antigravity", model: "gemini-4-neon", effort: "xhigh" },
        "code-review": { engine: "codex", model: codexReviewModel, effort: "high" },
      },
    },
  });
  git("add", ".");
  git("commit", "-m", "fixture");
  const base = git("rev-parse", "HEAD");
  const gitDir = fs.realpathSync(git("rev-parse", "--absolute-git-dir"));
  const reportsDir = path.join(root, "reports");
  fs.mkdirSync(reportsDir, { recursive: true });
  const roots = [...new Set([repo, reportsDir, gitDir, temp].map(p => fs.realpathSync(p)))].sort();
  const dispatchFile = path.join(scratch, "dispatch.md");
  write(dispatchFile, "# Fixture dispatch\n");
  write(path.join(root, "control.json"), { state: "active", halt: false });
  write(path.join(root, "workers.json"), {});

  const savedEnv = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  });
  process.env.PATH = `${bin}${path.delimiter}${savedEnv.PATH}`;
  process.env.MONO_LOGIN_PROBE_BIN = fakeLoginBin;
  process.env.MONO_FAKE_LOGIN = "{}";
  writeWatcherFixture(root, process.env);

  const { spawnWorker, resumeWorker } = await import(pathToFileURL(path.join(pack, "scripts/orchestrator/launch.mjs")));
  const { acceptAck } = await import(pathToFileURL(path.join(pack, "scripts/orchestrator/accept.mjs")));
  const { taskChanges } = await import(pathToFileURL(path.join(pack, "scripts/orchestrator/command-state.mjs")));
  const { openHostRun, settleHostRun } = await import(pathToFileURL(path.join(pack, "scripts/review-rounds.mjs")));
  const { packLayout } = await import(pathToFileURL(path.join(pack, "scripts/runtime.mjs")));
  const installed = packLayout(pack).identity();
  let pins;
  if (withPins) {
    const pinsFile = path.join(root, "dispatch", `${issue}-a1`, "pins.json");
    write(pinsFile, { risk: "standard", idea: { path: path.join(scratch, "idea") }, packVersion: installed.packVersion, evidenceRoot: evidence });
    pins = { file: pinsFile, digest: crypto.createHash("sha256").update(fs.readFileSync(pinsFile)).digest("hex") };
  }
  const request = {
    root, issue, worktree: repo, branch: `mono/${issue.toLowerCase()}`, base, packRoot: pack, skillsRoot: skills,
    ...installed, dispatchFile, evidenceRoot: evidence, writable_roots: [temp], workerWritableRoots: roots,
    gates, lifecycle_moves, config: configFile, product_name: "fixture-agy",
    handshake, profile: "full", risk: "standard", critical: null, afk: true, openDecisions: 0,
    ...(pins ? { pins } : {}),
  };
  return { scratch, root, bin, evidence, request, spawnWorker, resumeWorker, acceptAck, taskChanges, openHostRun, settleHostRun };
}

async function waitForExit(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); }
    catch { return true; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return false;
}

function watcherProcessFixture(root) {
  const bin = path.join(root, "bin");
  write(path.join(bin, "ps"), '#!/usr/bin/env node\nconsole.log("fixture-start");\n');
  fs.chmodSync(path.join(bin, "ps"), 0o700);
  return { ...process.env, PATH: bin + path.delimiter + process.env.PATH };
}

test("regression(1): agy deliveryReadiness uses agy mcp list enabled state without running a model probe", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-reg1-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // agy 1.6.1 exposes only enabled/disabled in `agy mcp list`; accepted limit is that an enabled
  // broken stdio target (e.g. /bin/false) still passes without making a model call.
  const recordFile = path.join(dir, "model-calls.jsonl");
  const brokenEnabledBin = makeFakeAgy(path.join(dir, "broken-enabled"), {
    mcpOutput: "NAME    TYPE   STATUS   COMMAND/URL\nlinear  stdio  enabled  /bin/false\n",
    modes: { recordFile },
  });
  assert.deepEqual(
    deliveryReadiness("agy-cli", { env: { ...process.env, MONO_AGY_PROBE_BIN: brokenEnabledBin }, cwd: dir }),
    { ok: true }
  );
  assert.equal(fs.existsSync(recordFile), false, "readiness must not launch a model turn");

  // Non-enabled status or failed `agy mcp list` exit must fail cleanly.
  const errorStatusBin = makeFakeAgy(path.join(dir, "error-status"), {
    mcpOutput: "NAME    TYPE   STATUS  COMMAND/URL\nlinear  stdio  error   /bin/false\n",
  });
  const errored = deliveryReadiness("agy-cli", { env: { ...process.env, MONO_AGY_PROBE_BIN: errorStatusBin }, cwd: dir });
  assert.equal(errored.ok, false);
  assert.match(errored.reason, /linear-unavailable: the linear MCP server in Antigravity is error/);

  const nonZeroBin = makeFakeAgy(path.join(dir, "nonzero"), { mcpOutput: "", mcpExit: 1 });
  const failed = deliveryReadiness("agy-cli", { env: { ...process.env, MONO_AGY_PROBE_BIN: nonZeroBin }, cwd: dir });
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /agy mcp list failed \(exit 1\)/);
});

test("regression(2): spawnWorker fails launch when agy init.model differs from pinned model", async t => {
  const { root, bin, request, spawnWorker } = await setupLaunchFixture(t, "AGY-2");
  makeFakeAgy(bin, {
    mcpOutput: "NAME    TYPE  STATUS   COMMAND/URL\nlinear  http  enabled  https://mcp.linear.app/mcp\n",
    modes: { initModel: "gemini-4-neon-low", stayAliveMs: 10_000 },
  });

  await assert.rejects(
    () => spawnWorker(request),
    /agy-cli startup model differs from requested model: worker-default requested gemini-4-neon-high, observed gemini-4-neon-low/
  );
  const saved = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-2"];
  t.after(() => { if (saved?.pid) { try { process.kill(saved.pid, "SIGKILL"); } catch {} } });
  assert.equal(saved.thread_id, null);
  assert.equal(saved.startup.status, "refused");
  assert.equal(saved.startup.identity.model, "gemini-4-neon-low");
  assert.equal(saved.model_launch.actual_model, "gemini-4-neon-low");
  assert.equal(await waitForExit(saved.pid), true, "refused worker process must be terminated");
});

test("regression(3): resumeWorker fails when agy opens a different conversation and attemptUsage does not merge conversations", async t => {
  const { scratch, root, bin, request, spawnWorker, resumeWorker } = await setupLaunchFixture(t, "AGY-3");
  const linearMcp = "NAME    TYPE  STATUS   COMMAND/URL\nlinear  http  enabled  https://mcp.linear.app/mcp\n";
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1" } });

  const spawned = await spawnWorker(request);
  t.after(() => {
    for (const pid of [spawned.collector?.pid, spawned.pid]) {
      if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} }
    }
  });
  assert.equal(spawned.thread_id, "cid-1");
  assert.equal(await waitForExit(spawned.pid), true);

  // Swap stub so resume opens cid-2 instead of pinned cid-1.
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-2", stayAliveMs: 10_000 } });
  const resumeFile = path.join(scratch, "resume.md");
  write(resumeFile, "Continue in cid-1");
  await assert.rejects(
    () => resumeWorker({ root, issue: "AGY-3", resumeFile }),
    /agy-cli startup conversation differs from pinned conversation: expected cid-1, observed cid-2/
  );
  const saved = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-3"];
  t.after(() => { if (saved?.pid) { try { process.kill(saved.pid, "SIGKILL"); } catch {} } });
  assert.equal(saved.thread_id, "cid-1");
  assert.equal(saved.startup.status, "refused");
  assert.equal(saved.startup.identity.thread_id, "cid-2");
  assert.equal(await waitForExit(saved.pid), true, "mismatched resume worker must be terminated");

  // Journal containing cid-1 (120 tokens) + cid-2 (120 tokens) must sum to 240 and mark incomplete, never thread-total 120.
  const mismatchLog = path.join(scratch, "AGY-3-mismatch.jsonl");
  const lines = [
    { type: "mono.launch", issue: "AGY-3", attempt: 1, model: "gemini-4-neon", effort: "high", model_launch: { case: "agy-cli", model_parameter: "gemini-4-neon", effort_parameter: "high" } },
    { event: "init", conversation_id: "cid-1", init: { model: "gemini-4-neon-high" } },
    { event: "result", result: { conversation_id: "cid-1", status: "SUCCESS", num_turns: 1, usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 120 } } },
    { event: "init", conversation_id: "cid-2", init: { model: "gemini-4-neon-high" } },
    { event: "result", result: { conversation_id: "cid-2", status: "SUCCESS", num_turns: 1, usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 120 } } },
  ];
  write(mismatchLog, lines.map(line => JSON.stringify(line)).join("\n") + "\n");
  const parsed = workerLog(mismatchLog);
  const measured = parsed.transport.attemptUsage(parsed, "AGY-3-mismatch.jsonl");
  assert.equal(measured.complete, false);
  assert.equal(measured.status, "incomplete: attempt resumed into a different conversation");
  assert.equal(measured.counting, "per-conversation");
  assert.equal(measured.usage.non_overlapping_total_tokens, 240);
  assert.equal(measured.usage.input_tokens, 200);
  assert.equal(measured.usage.output_tokens, 40);
});

test("regression(4): after resume before new init arrives, previous run result does not trigger completed-without-report or dead", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-reg4-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = watcherProcessFixture(root);
  const transport = workerTransport("agy-cli");
  const nowIso = new Date().toISOString();

  // Case A: Run 1 ended with SUCCESS; Run 2 resumed (logOffset past Run 1) and has not emitted init yet.
  const logSuccess = path.join(root, "logs", "AGY-4S-mono-deliver-a1.jsonl");
  write(logSuccess, [
    { event: "init", conversation_id: "cid-s", init: { model: "gemini-4-neon-high" } },
    { event: "result", result: { conversation_id: "cid-s", status: "SUCCESS", usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0 } } },
  ].map(e => JSON.stringify(e)).join("\n") + "\n");
  const offsetS = fs.statSync(logSuccess).size;
  const entrySuccess = {
    issue: "AGY-4S", stage: "mono-deliver", transport: "agy-cli", attempt: 1,
    pid: process.pid, procStart: "fixture-start", thread_id: "cid-s", log: logSuccess,
    logOffset: offsetS, last_resume: { pid: process.pid, thread_id: "cid-s", registeredAt: nowIso, logOffset: offsetS },
  };

  // Case B: Run 1 ended with ERROR; Run 2 resumed (logOffset past Run 1) and has not emitted init yet.
  const logError = path.join(root, "logs", "AGY-4E-mono-deliver-a1.jsonl");
  write(logError, [
    { event: "init", conversation_id: "cid-e", init: { model: "gemini-4-neon-high" } },
    { event: "result", result: { conversation_id: "cid-e", status: "ERROR", error: "transient error", usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0 } } },
  ].map(e => JSON.stringify(e)).join("\n") + "\n");
  const offsetE = fs.statSync(logError).size;
  const entryError = {
    issue: "AGY-4E", stage: "mono-deliver", transport: "agy-cli", attempt: 1,
    pid: process.pid, procStart: "fixture-start", thread_id: "cid-e", log: logError,
    logOffset: offsetE, last_resume: { pid: process.pid, thread_id: "cid-e", registeredAt: nowIso, logOffset: offsetE },
  };

  assert.equal(transport.turnState(entrySuccess), null);
  assert.equal(transport.turnState(entryError), null);

  write(path.join(root, "workers.json"), { "AGY-4S": entrySuccess, "AGY-4E": entryError });
  write(path.join(root, "control.json"), { state: "active" });
  const watch = spawnSync(process.execPath, ["scripts/watch-workers.mjs", "--root", root, "--once"], {
    cwd: checkout, env, encoding: "utf8",
  });
  assert.equal(watch.status, 0, watch.stderr + watch.stdout);
  assert.doesNotMatch(watch.stdout, /EVENT:(completed-without-report|failed|dead)\b/);
  assert.equal(fs.existsSync(path.join(root, "deaths.json")), false, "live resumed process after Run 1 ERROR must not be recorded dead");

  // Once Run 2 emits init, turnState stays null until Run 2 emits its own result.
  fs.appendFileSync(logSuccess, JSON.stringify({ event: "init", conversation_id: "cid-s", init: { model: "gemini-4-neon-high" } }) + "\n");
  fs.appendFileSync(logError, JSON.stringify({ event: "init", conversation_id: "cid-e", init: { model: "gemini-4-neon-high" } }) + "\n");
  assert.equal(transport.turnState(entrySuccess), null);
  assert.equal(transport.turnState(entryError), null);

  fs.appendFileSync(logSuccess, JSON.stringify({ event: "result", result: { conversation_id: "cid-s", status: "SUCCESS", usage: { input_tokens: 20, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 0 } } }) + "\n");
  fs.appendFileSync(logError, JSON.stringify({ event: "result", result: { conversation_id: "cid-e", status: "ERROR", error: "run 2 failed", usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0 } } }) + "\n");
  assert.deepEqual(transport.turnState(entrySuccess), { status: "completed", session: "cid-s" });
  assert.deepEqual(transport.turnState(entryError), { status: "failed", session: "cid-e" });
});

test("regression(5): runningCommandState keeps a stable identity for a hung command so watch-workers fires the 60-minute warning", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-reg5-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = watcherProcessFixture(root);
  const pack = path.join(root, "pack");
  copyPluginFixture(pack);
  const watcher = path.join(pack, "scripts/watch-workers.mjs");
  write(watcher, fs.readFileSync(watcher, "utf8").replace("const RUNNING_COMMAND_LIMIT_MS = 60 * 60 * 1000;", "const RUNNING_COMMAND_LIMIT_MS = 2000;"));

  const issue = "AGY-5";
  const log = path.join(root, "logs", `${issue}-mono-deliver-a1.jsonl`);
  const entry = {
    issue, stage: "mono-deliver", transport: "agy-cli", attempt: 1,
    pid: process.pid, procStart: "fixture-start", thread_id: "cid-hung-5", log, logOffset: 0,
  };
  write(log, [
    { event: "init", conversation_id: entry.thread_id, init: { model: "gemini-4-neon-high" } },
    {
      event: "step_update",
      step_update: {
        conversation_id: entry.thread_id, step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: "sleep 9999" } },
      },
    },
  ].map(e => JSON.stringify(e)).join("\n") + "\n");
  const quiet = new Date(Date.now() - 7200_000);
  fs.utimesSync(log, quiet, quiet);

  const transport = workerTransport("agy-cli");
  const firstId = transport.runningCommandState(entry);
  const secondId = transport.runningCommandState(entry);
  assert.ok(firstId);
  assert.strictEqual(firstId, secondId, "repeated scans of the same hung command must return an identical token");

  write(path.join(root, "workers.json"), { [issue]: entry });
  write(path.join(root, "control.json"), { state: "active" });
  const runner = path.join(root, "clock.mjs");
  write(runner, `let clock = Date.now(); Date.now = () => clock;
globalThis.setInterval = scan => {
  clock += 1999; scan(); console.log("fixture:before-limit");
  clock += 1; scan(); console.log("fixture:at-limit");
  clock += 301000; scan(); console.log("fixture:after-repeat");
};
await import(${JSON.stringify(pathToFileURL(watcher).href)});
`);
  const run = spawnSync(process.execPath, [runner, "--root", root], { cwd: checkout, env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.doesNotMatch(run.stdout.split("fixture:before-limit")[0], /EVENT:(deadline|stall|long-command)/);
  assert.match(run.stdout.split("fixture:at-limit")[0], new RegExp(`EVENT:long-command ${issue}.*идёт команда дольше 60 минут`));
  assert.equal((run.stdout.match(new RegExp(`EVENT:long-command ${issue}`, "g")) ?? []).length, 1);

  // Completing step 3 clears the running command state.
  fs.appendFileSync(log, JSON.stringify({
    event: "step_update",
    step_update: { conversation_id: entry.thread_id, step_index: 3, state: "DONE", step_type: "tool", tool_name: "run_command" },
  }) + "\n");
  assert.equal(transport.runningCommandState(entry), null);
});

test("regression(6): refused resume for foreign conversation does not record last_resume, refuses acceptAck, and keeps gates", async t => {
  const { scratch, root, bin, request, spawnWorker, resumeWorker, acceptAck } = await setupLaunchFixture(t, "AGY-6", {
    gates: ["identity"],
    lifecycle_moves: [{ kind: "status", issue: "AGY-6", state: "In Progress" }],
  });
  const linearMcp = "NAME    TYPE  STATUS   COMMAND/URL\nlinear  http  enabled  https://mcp.linear.app/mcp\n";
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1" } });

  const spawned = await spawnWorker(request);
  t.after(() => {
    for (const pid of [spawned.collector?.pid, spawned.pid]) {
      if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} }
    }
  });
  assert.equal(spawned.thread_id, "cid-1");
  assert.equal(await waitForExit(spawned.pid), true);

  const ackFile = path.join(root, "reports", "AGY-6-gate-ack-a1.json");
  write(ackFile, {
    issue: "AGY-6", phase: "gate", status: "gates-passed",
    gates: [{ gate: "identity", status: "pass", evidence: "verified" }],
  });

  // Refused resume (opens cid-2 instead of cid-1) must not persist last_resume.
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-2", stayAliveMs: 10_000 } });
  const resumeFile = path.join(scratch, "resume.md");
  write(resumeFile, "Gates passed, continue.");
  await assert.rejects(
    () => resumeWorker({ root, issue: "AGY-6", resumeFile }),
    /agy-cli startup conversation differs from pinned conversation: expected cid-1, observed cid-2/
  );
  const afterRefusal = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-6"];
  t.after(() => { if (afterRefusal?.pid) { try { process.kill(afterRefusal.pid, "SIGKILL"); } catch {} } });
  assert.equal(await waitForExit(afterRefusal.pid), true);
  assert.equal(afterRefusal.startup.status, "refused");
  assert.equal(afterRefusal.last_resume, undefined);
  assert.deepEqual(afterRefusal.gates, ["identity"]);

  // acceptAck must refuse to apply and keep gates + unconsumed ack file.
  let plan = null;
  await acceptAck({ root, issue: "AGY-6", attempt: "1" }, value => { plan = value; });
  assert.ok(plan?.planDigest);
  const readbackFile = path.join(scratch, "readback.json");
  write(readbackFile, {
    planDigest: plan.planDigest,
    readback: plan.moves.map(move => ({ moveDigest: move.moveDigest, evidence: "status confirmed", observedAt: new Date().toISOString() })),
  });
  await assert.rejects(
    () => acceptAck({ root, issue: "AGY-6", attempt: "1", readback: readbackFile }, () => {}),
    /worker startup was refused|resumed writer registration for this ack required before consumption/
  );
  const afterRejectedAck = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-6"];
  assert.deepEqual(afterRejectedAck.gates, ["identity"]);
  assert.equal(fs.existsSync(ackFile), true);
  assert.equal(fs.existsSync(path.join(root, "consumed", "AGY-6-gate-ack-a1.json")), false);

  // A subsequent confirmed resume for cid-1 records last_resume and lets acceptAck apply cleanly.
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1" } });
  const resumed = await resumeWorker({ root, issue: "AGY-6", resumeFile });
  assert.equal(resumed.thread_id, "cid-1");
  assert.equal(await waitForExit(resumed.pid), true);
  const afterConfirm = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-6"];
  assert.equal(afterConfirm.last_resume.thread_id, "cid-1");
  assert.equal(afterConfirm.last_resume.pid, resumed.pid);
  const applied = await acceptAck({ root, issue: "AGY-6", attempt: "1", readback: readbackFile }, () => {});
  assert.equal(applied.outcome, "applied");
  const afterApplied = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-6"];
  assert.equal(afterApplied.gates, undefined);
});

test("regression(7): refused resume with taskChange leaves task-changes.json untouched so retry records it once", async t => {
  const { scratch, root, bin, request, spawnWorker, resumeWorker } = await setupLaunchFixture(t, "AGY-7", { withPins: true });
  const linearMcp = "NAME    TYPE  STATUS   COMMAND/URL\nlinear  http  enabled  https://mcp.linear.app/mcp\n";
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1" } });

  const spawned = await spawnWorker(request);
  t.after(() => {
    for (const pid of [spawned.collector?.pid, spawned.pid]) {
      if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} }
    }
  });
  assert.equal(spawned.thread_id, "cid-1");
  assert.equal(await waitForExit(spawned.pid), true);

  const changeUrl = "https://linear.app/fixture/issue/AGY-7/x#comment-1";
  const resumeFile = path.join(scratch, "task-change.md");
  write(resumeFile, `Изменение задачи: ${changeUrl}\nKeep the old response header.\n`);
  const changesFile = path.join(root, "dispatch", "AGY-7-a1", "task-changes.json");

  // Refused resume for foreign cid-2 must not leave a record in task-changes.json.
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-2", stayAliveMs: 10_000 } });
  await assert.rejects(
    () => resumeWorker({ root, issue: "AGY-7", resumeFile, taskChange: changeUrl }),
    /agy-cli startup conversation differs from pinned conversation: expected cid-1, observed cid-2/
  );
  const afterRefusal = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-7"];
  t.after(() => { if (afterRefusal?.pid) { try { process.kill(afterRefusal.pid, "SIGKILL"); } catch {} } });
  assert.equal(await waitForExit(afterRefusal.pid), true);
  assert.equal(fs.existsSync(changesFile), false, "refused resume must not write task-changes.json");

  // Subsequent confirmed resume for cid-1 records the task change exactly once.
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1" } });
  const resumed = await resumeWorker({ root, issue: "AGY-7", resumeFile, taskChange: changeUrl });
  assert.equal(resumed.thread_id, "cid-1");
  assert.equal(await waitForExit(resumed.pid), true);
  const recorded = JSON.parse(fs.readFileSync(changesFile, "utf8"));
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].number, 1);
  assert.equal(recorded[0].url, changeUrl);
});

test("regression(8): null and non-object JSON lines after init do not throw or crash watch-workers", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-reg8-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = watcherProcessFixture(root);
  const transport = workerTransport("agy-cli");
  const issue = "AGY-8";
  const log = path.join(root, "logs", `${issue}-mono-deliver-a1.jsonl`);
  const entry = {
    issue, stage: "mono-deliver", transport: "agy-cli", attempt: 1,
    pid: process.pid, procStart: "fixture-start", thread_id: "cid-null-8", log, logOffset: 0,
  };
  write(log, [
    JSON.stringify({ event: "init", conversation_id: entry.thread_id, init: { model: "gemini-4-neon-high" } }),
    "null",
    "42",
    '"str"',
    "[]",
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: entry.thread_id, step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: "echo ok" } },
      },
    }),
  ].join("\n") + "\n");

  assert.equal(transport.turnState(entry), null);
  assert.equal(transport.runningCommandState(entry), "cid-null-8:0:1:2");

  write(path.join(root, "workers.json"), { [issue]: entry });
  write(path.join(root, "control.json"), { state: "active" });
  const watch = spawnSync(process.execPath, ["scripts/watch-workers.mjs", "--root", root, "--once"], {
    cwd: checkout, env, encoding: "utf8",
  });
  assert.equal(watch.status, 0, watch.stderr + watch.stdout);
  assert.doesNotMatch(watch.stderr, /TypeError/);
});

test("regression(9): handshake wait refuses acceptAck while a refused wrong-model resume is still exiting", async t => {
  const { scratch, root, bin, request, spawnWorker, resumeWorker, acceptAck } = await setupLaunchFixture(t, "AGY-9", {
    handshake: "wait",
    withPins: true,
    gates: ["identity"],
    lifecycle_moves: [{ kind: "status", issue: "AGY-9", state: "In Progress" }],
  });
  const linearMcp = "NAME    TYPE  STATUS   COMMAND/URL\nlinear  http  enabled  https://mcp.linear.app/mcp\n";
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1" } });

  const spawned = await spawnWorker(request);
  t.after(() => {
    for (const pid of [spawned.collector?.pid, spawned.pid]) {
      if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} }
    }
  });
  assert.equal(spawned.thread_id, "cid-1");
  assert.equal(await waitForExit(spawned.pid), true);

  const ackFile = path.join(root, "reports", "AGY-9-gate-ack-a1.json");
  write(ackFile, {
    issue: "AGY-9", phase: "gate", status: "gates-passed",
    gates: [{ gate: "identity", status: "pass", evidence: "verified" }],
  });

  // Resume opens the old conversation (cid-1) with the wrong model, starts wait-ack, and stays alive after SIGTERM.
  makeFakeAgy(bin, {
    mcpOutput: linearMcp,
    modes: {
      initConversation: "cid-1",
      initModel: "gemini-4-neon-low",
      ignoreSigterm: true,
      stayAliveMs: 10_000,
      waitAckCommand: `node '/pack/scripts/delivery-state.mjs' wait-ack --root '${root}' --issue AGY-9 --attempt 1`,
    },
  });
  const resumeFile = path.join(scratch, "resume.md");
  write(resumeFile, "Continue with wait-ack.");
  await assert.rejects(
    () => resumeWorker({ root, issue: "AGY-9", resumeFile }),
    /agy-cli startup model differs from requested model: worker-default requested gemini-4-neon-high, observed gemini-4-neon-low/
  );
  const afterRefusal = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-9"];
  t.after(() => { if (afterRefusal?.pid) { try { process.kill(afterRefusal.pid, "SIGKILL"); } catch {} } });
  // Confirm the refused child is still alive (exiting after SIGTERM), startup is refused, and last_resume is absent.
  assert.doesNotThrow(() => process.kill(afterRefusal.pid, 0), "stub process must still be alive to test the exit window");
  assert.equal(afterRefusal.startup.status, "refused");
  assert.equal(afterRefusal.last_resume, undefined);
  assert.deepEqual(afterRefusal.gates, ["identity"]);

  // waitingCommand must refuse both when startup.status=refused and even before startup.status is persisted (wrong model).
  const transport = workerTransport("agy-cli");
  assert.equal(transport.waitingCommand(afterRefusal, "AGY-9", 1), false);
  assert.equal(transport.waitingCommand({ ...afterRefusal, startup: undefined }, "AGY-9", 1), false);

  // acceptAck must refuse while startup is refused and keep gates + unconsumed ack intact.
  let plan = null;
  await acceptAck({ root, issue: "AGY-9", attempt: "1" }, value => { plan = value; });
  assert.ok(plan?.planDigest);
  const readbackFile = path.join(scratch, "readback.json");
  write(readbackFile, {
    planDigest: plan.planDigest,
    readback: plan.moves.map(move => ({ moveDigest: move.moveDigest, evidence: "status confirmed", observedAt: new Date().toISOString() })),
  });
  await assert.rejects(
    () => acceptAck({ root, issue: "AGY-9", attempt: "1", readback: readbackFile }, () => {}),
    /worker startup was refused|waiting writer not verified/
  );
  const afterRejectedAck = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-9"];
  assert.deepEqual(afterRejectedAck.gates, ["identity"]);
  assert.equal(fs.existsSync(ackFile), true);
  assert.equal(fs.existsSync(path.join(root, "consumed", "AGY-9-gate-ack-a1.json")), false);

  // Once the refused process is stopped and a valid resume confirms, acceptAck succeeds and clears gates.
  try { process.kill(afterRefusal.pid, "SIGKILL"); } catch {}
  assert.equal(await waitForExit(afterRefusal.pid), true);
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1" } });
  const resumed = await resumeWorker({ root, issue: "AGY-9", resumeFile });
  assert.equal(resumed.thread_id, "cid-1");
  assert.equal(await waitForExit(resumed.pid), true);
  const applied = await acceptAck({ root, issue: "AGY-9", attempt: "1", readback: readbackFile }, () => {});
  assert.equal(applied.outcome, "applied");
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-9"].gates, undefined);
});

test("regression(10): worker-deaths recognizes confirmed Linear writes from agy step_update events between HTTP 429s", t => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-reg11-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, "control");
  const worktree = path.join(scratch, "repo");
  fs.mkdirSync(worktree, { recursive: true });
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "-b", "mono/agy-11");
  write(path.join(worktree, "README.md"), "fixture\n");
  git("add", ".");
  git("commit", "-m", "init");

  const issue = "AGY-11";
  write(path.join(root, "dispatch", `${issue}-a1`, "pins.json"), { risk: "standard", evidenceRoot: path.join(scratch, "evidence") });
  const log = path.join(root, "logs", `${issue}-mono-deliver-a1.jsonl`);

  const mcpDone = (stepIndex, serverName, toolName, output) => JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "cid-11", step_index: stepIndex, state: "DONE", step_type: "tool", tool_name: "call_mcp_tool",
      tool_info: { name: "call_mcp_tool", parameters: { ServerName: serverName, ToolName: toolName, Arguments: {} }, output: JSON.stringify(output) },
    },
  });
  const savedIssue = { id: "uuid-11", identifier: issue, status: "In Progress", updatedAt: "2026-12-20T14:00:00Z" };
  const saveLine = mcpDone(2, "linear", "save_issue", savedIssue);
  const readLine = mcpDone(3, "linear", "get_issue", savedIssue);
  const mismatchRead = mcpDone(3, "linear", "get_issue", { ...savedIssue, status: "Todo" });
  const foreignWrite = mcpDone(2, "exa", "save_issue", savedIssue);

  assert.deepEqual(confirmedLinearWrites(saveLine, issue), []);
  assert.deepEqual(confirmedLinearWrites(`${saveLine}\n${mismatchRead}`, issue), []);
  assert.deepEqual(confirmedLinearWrites(`${foreignWrite}\n${readLine}`, issue), []);
  assert.equal(confirmedLinearWrites(`${saveLine}\n${readLine}`, issue).length, 1);

  // Also verify save_comment + list_comments confirmation via agy step_update.
  const comment = { id: "comment-11", body: "Progress update" };
  const saveComment = mcpDone(4, "linear", "save_comment", comment);
  const listComments = mcpDone(5, "linear", "list_comments", { comments: [comment] });
  assert.equal(confirmedLinearWrites(`${saveComment}\n${listComments}`, issue).length, 1);

  // Death 1: HTTP 429 before any Linear write.
  const rateLimit = JSON.stringify({
    event: "result",
    result: { conversation_id: "cid-11", status: "ERROR", error: "HTTP 429 too many requests", usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0 } },
  });
  write(log, [
    JSON.stringify({ event: "init", conversation_id: "cid-11", init: { model: "gemini-4-neon-high" } }),
    rateLimit,
  ].join("\n") + "\n");
  const t0 = 1_700_000_000_000;
  const first = recordWorkerDeath(root, { issue, attempt: 1, pid: 101, procStart: "p1", log, worktree, logOffset: 0 }, t0);
  assert.equal(first.cause, "rate-limit");
  assert.deepEqual(first.progress.writes, []);
  assert.equal(first.repeat, 1);
  assert.equal(first.retryAt, t0 + 60_000);

  // Between Death 1 and Death 2: no new git commit and no new report, only agy save_issue + get_issue read-back.
  const offset2 = fs.statSync(log).size;
  fs.appendFileSync(log, [
    JSON.stringify({ event: "init", conversation_id: "cid-11", init: { model: "gemini-4-neon-high" } }),
    saveLine,
    readLine,
    rateLimit,
  ].join("\n") + "\n");
  const t1 = t0 + 120_000;
  const second = recordWorkerDeath(root, { issue, attempt: 1, pid: 102, procStart: "p2", log, worktree, logOffset: offset2 }, t1);
  assert.equal(second.cause, "rate-limit");
  assert.equal(second.progress.writes.length, 1, "agy step_update save_issue + get_issue must count as confirmed Linear write");
  assert.equal(second.repeat, 1, "confirmed Linear write between 429s must reset repeat counter");
  assert.equal(second.retryAt, t1 + 5 * 60_000, "second 429 after progress must retry in 5 minutes, not park");
});

async function waitUntil(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return false;
}

test("regression(11): agy-cli taskChange resume survives concurrent host verification snapshot taken between launch.lock release and init", async t => {
  const { scratch, root, bin, evidence, request, spawnWorker, resumeWorker, taskChanges, openHostRun, settleHostRun } =
    await setupLaunchFixture(t, "AGY-12", { withPins: true });
  const linearMcp = "NAME    TYPE  STATUS   COMMAND/URL\nlinear  http  enabled  https://mcp.linear.app/mcp\n";
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1" } });

  const spawned = await spawnWorker(request);
  t.after(() => {
    for (const pid of [spawned.collector?.pid, spawned.pid]) {
      if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} }
    }
  });
  assert.equal(spawned.thread_id, "cid-1");
  assert.equal(await waitForExit(spawned.pid), true);

  const attemptDir = path.dirname(request.pins.file);
  const changesFile = path.join(attemptDir, "task-changes.json");
  const launchLock = path.join(root, "launch.lock");
  const readWorker = () => JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-12"];

  // Window 1: same-attempt sandboxed host verification snapshot between launch.lock release and agy init.
  const gate1 = path.join(scratch, "init-gate-1");
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1", waitForFile: gate1 } });
  const changeUrl1 = "https://linear.app/fixture/issue/AGY-12/x#comment-1";
  const resumeFile1 = path.join(scratch, "task-change-1.md");
  write(resumeFile1, `Изменение задачи: ${changeUrl1}\nKeep the header format unchanged.\n`);

  const resuming1 = resumeWorker({ root, issue: "AGY-12", resumeFile: resumeFile1, taskChange: changeUrl1 });
  let childPid1 = null;
  t.after(() => { if (childPid1) { try { process.kill(childPid1, "SIGKILL"); } catch {} } });
  assert.equal(
    await waitUntil(() => {
      const entry = readWorker();
      if (entry?.pid && entry.pid !== spawned.pid && !fs.existsSync(launchLock)) {
        childPid1 = entry.pid;
        return true;
      }
      return false;
    }),
    true,
    "resumeWorker must release launch.lock before agy emits init"
  );
  // While startup is pending, openHostRun must succeed without waiting on launch.lock,
  // task-changes.json holds the pending entry with startup identity, and active taskChanges remains empty.
  assert.equal(fs.existsSync(launchLock), false, "launch.lock must not be held across confirmStartup");
  const rawPending1 = JSON.parse(fs.readFileSync(changesFile, "utf8"));
  assert.equal(rawPending1.length, 1);
  assert.equal(rawPending1[0].status, "pending");
  assert.equal(rawPending1[0].pending.attempt, 1);
  assert.equal(rawPending1[0].pending.thread_id, "cid-1");
  assert.equal(rawPending1[0].pending.pid, childPid1);
  assert.deepEqual(taskChanges(attemptDir), [], "pending taskChange must not enter active taskChanges before init");
  const collectionId1 = `preflight-collect:${"a".repeat(40)}:1`;
  let opened1 = null;
  openHostRun(evidence, collectionId1, request.pins.file, { sandboxed: true, onOpen: state => { opened1 = state; } });
  assert.ok(opened1, "concurrent openHostRun must open cleanly while agy init is pending");

  // Release agy init while the host run is open; confirmStartup flips pending -> confirmed.
  write(gate1, "go");
  const resumed1 = await resuming1;
  assert.equal(resumed1.thread_id, "cid-1");
  assert.equal(await waitForExit(resumed1.pid), true);

  const settled1 = settleHostRun(evidence, collectionId1, request.pins.file, {
    markerState: opened1,
    reread: () => taskChanges(attemptDir),
  });
  assert.equal(settled1.touched, null, `host check must not flag confirmed task-changes.json: ${settled1.touched}`);
  assert.equal(settled1.read.length, 1);
  assert.equal(settled1.read[0].url, changeUrl1);
  assert.equal(fs.existsSync(changesFile), true, "confirmed task-changes.json must not be quarantined");
  const rawAfter1 = JSON.parse(fs.readFileSync(changesFile, "utf8"));
  assert.equal(rawAfter1.length, 1);
  assert.equal(rawAfter1[0].number, 1);
  assert.equal(rawAfter1[0].url, changeUrl1);
  assert.equal(rawAfter1[0].status, undefined);
  assert.equal(rawAfter1[0].pending, undefined);

  // Window 2: sibling-attempt root-wide host verification snapshot between launch.lock release and agy init.
  const siblingPins = path.join(root, "dispatch", "OTHER-1-a1", "pins.json");
  write(siblingPins, { risk: "standard", evidenceRoot: evidence });
  const gate2 = path.join(scratch, "init-gate-2");
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1", waitForFile: gate2 } });
  const changeUrl2 = "https://linear.app/fixture/issue/AGY-12/x#comment-2";
  const resumeFile2 = path.join(scratch, "task-change-2.md");
  write(resumeFile2, `Изменение задачи: ${changeUrl2}\nAlso cover the retry header.\n`);

  const resuming2 = resumeWorker({ root, issue: "AGY-12", resumeFile: resumeFile2, taskChange: changeUrl2 });
  let childPid2 = null;
  t.after(() => { if (childPid2) { try { process.kill(childPid2, "SIGKILL"); } catch {} } });
  assert.equal(
    await waitUntil(() => {
      const entry = readWorker();
      if (entry?.pid && entry.pid !== resumed1.pid && !fs.existsSync(launchLock)) {
        childPid2 = entry.pid;
        return true;
      }
      return false;
    }),
    true
  );
  assert.equal(taskChanges(attemptDir).length, 1, "second pending taskChange stays hidden until confirmed");
  const collectionId2 = `preflight-collect:${"b".repeat(40)}:1`;
  let opened2 = null;
  openHostRun(evidence, collectionId2, siblingPins, { onOpen: state => { opened2 = state; } });
  write(gate2, "go");
  const resumed2 = await resuming2;
  assert.equal(resumed2.thread_id, "cid-1");
  assert.equal(await waitForExit(resumed2.pid), true);

  const settled2 = settleHostRun(evidence, collectionId2, siblingPins, { markerState: opened2 });
  assert.equal(settled2.touched, null, `sibling root-wide host check must not flag confirmed task-changes.json: ${settled2.touched}`);
  assert.deepEqual(taskChanges(attemptDir).map(item => [item.number, item.url]), [[1, changeUrl1], [2, changeUrl2]]);
});

test("regression(12): refused agy-cli startup cleans up pending taskChange during host check, with prior confirmed entry, and under held launch.lock", async t => {
  const { scratch, root, bin, evidence, request, spawnWorker, resumeWorker, taskChanges, openHostRun, settleHostRun } =
    await setupLaunchFixture(t, "AGY-13", { withPins: true });
  const linearMcp = "NAME    TYPE  STATUS   COMMAND/URL\nlinear  http  enabled  https://mcp.linear.app/mcp\n";
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1" } });

  const spawned = await spawnWorker(request);
  t.after(() => {
    for (const pid of [spawned.collector?.pid, spawned.pid]) {
      if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} }
    }
  });
  assert.equal(spawned.thread_id, "cid-1");
  assert.equal(await waitForExit(spawned.pid), true);

  const attemptDir = path.dirname(request.pins.file);
  const changesFile = path.join(attemptDir, "task-changes.json");
  const launchLock = path.join(root, "launch.lock");
  const readWorker = () => JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-13"];

  // Case A: no prior confirmed entry; host check snapshots pending entry, then startup refuses (foreign cid-2).
  const gateA = path.join(scratch, "refuse-gate-a");
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-2", waitForFile: gateA, stayAliveMs: 10_000 } });
  const url1 = "https://linear.app/fixture/issue/AGY-13/x#comment-1";
  const resume1 = path.join(scratch, "tc-1.md");
  write(resume1, `Изменение задачи: ${url1}\nFirst change.\n`);
  const resumingA = resumeWorker({ root, issue: "AGY-13", resumeFile: resume1, taskChange: url1 });
  let pidA = null;
  t.after(() => { if (pidA) { try { process.kill(pidA, "SIGKILL"); } catch {} } });
  assert.equal(
    await waitUntil(() => {
      const entry = readWorker();
      if (entry?.pid && entry.pid !== spawned.pid && !fs.existsSync(launchLock)) {
        pidA = entry.pid;
        return true;
      }
      return false;
    }),
    true
  );
  assert.equal(fs.existsSync(changesFile), true, "pending task-changes.json must exist before host snapshot");
  assert.deepEqual(taskChanges(attemptDir), []);
  const idA = `preflight-collect:${"c".repeat(40)}:1`;
  let openedA = null;
  openHostRun(evidence, idA, request.pins.file, { sandboxed: true, onOpen: state => { openedA = state; } });
  write(gateA, "go");
  await assert.rejects(() => resumingA, /agy-cli startup conversation differs from pinned conversation: expected cid-1, observed cid-2/);
  assert.equal(await waitForExit(pidA), true);
  assert.equal(fs.existsSync(changesFile), false, "refused startup with no confirmed prefix must unlink task-changes.json");
  const settledA = settleHostRun(evidence, idA, request.pins.file, { markerState: openedA, reread: () => taskChanges(attemptDir) });
  assert.equal(settledA.touched, null, `host check must accept refused pending removal: ${settledA.touched}`);
  assert.deepEqual(settledA.read, []);
  assert.equal(fs.existsSync(changesFile), false, "host settlement must not resurrect a refused pending entry");

  // Confirm change #1 so a confirmed prefix [C1] exists for Cases B and C.
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1" } });
  const confirmed1 = await resumeWorker({ root, issue: "AGY-13", resumeFile: resume1, taskChange: url1 });
  assert.equal(await waitForExit(confirmed1.pid), true);
  assert.deepEqual(taskChanges(attemptDir).map(c => [c.number, c.url]), [[1, url1]]);

  // Case B: prior confirmed [C1] exists; host check snapshots [C1, pending2], then startup refuses (wrong model).
  const gateB = path.join(scratch, "refuse-gate-b");
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1", initModel: "gemini-4-neon-low", waitForFile: gateB, stayAliveMs: 10_000 } });
  const url2 = "https://linear.app/fixture/issue/AGY-13/x#comment-2";
  const resume2 = path.join(scratch, "tc-2.md");
  write(resume2, `Изменение задачи: ${url2}\nSecond change.\n`);
  const resumingB = resumeWorker({ root, issue: "AGY-13", resumeFile: resume2, taskChange: url2 });
  let pidB = null;
  t.after(() => { if (pidB) { try { process.kill(pidB, "SIGKILL"); } catch {} } });
  assert.equal(
    await waitUntil(() => {
      const entry = readWorker();
      if (entry?.pid && entry.pid !== confirmed1.pid && !fs.existsSync(launchLock)) {
        pidB = entry.pid;
        return true;
      }
      return false;
    }),
    true
  );
  assert.equal(JSON.parse(fs.readFileSync(changesFile, "utf8")).length, 2);
  assert.equal(taskChanges(attemptDir).length, 1);
  const idB = `preflight-collect:${"d".repeat(40)}:1`;
  let openedB = null;
  openHostRun(evidence, idB, request.pins.file, { sandboxed: true, onOpen: state => { openedB = state; } });
  write(gateB, "go");
  await assert.rejects(() => resumingB, /agy-cli startup model differs from requested model/);
  assert.equal(await waitForExit(pidB), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(changesFile, "utf8")).map(c => [c.number, c.url, c.status]), [[1, url1, undefined]]);
  const settledB = settleHostRun(evidence, idB, request.pins.file, { markerState: openedB, reread: () => taskChanges(attemptDir) });
  assert.equal(settledB.touched, null, `host check must accept refused pending removal preserving confirmed prefix: ${settledB.touched}`);
  assert.deepEqual(settledB.read.map(c => [c.number, c.url]), [[1, url1]]);

  // Case C (blocker 1): host check snapshots pending #2, then another launch holds launch.lock across all
  // refusal retries; fallback cleanup still drops pending #2 and records refusal so settlement passes cleanly.
  const gateC = path.join(scratch, "refuse-gate-c");
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-2", waitForFile: gateC, stayAliveMs: 10_000 } });
  const resumingC = resumeWorker({ root, issue: "AGY-13", resumeFile: resume2, taskChange: url2 });
  let pidC = null;
  t.after(() => { if (pidC) { try { process.kill(pidC, "SIGKILL"); } catch {} } });
  assert.equal(
    await waitUntil(() => {
      const entry = readWorker();
      if (entry?.pid && entry.pid !== pidB && !fs.existsSync(launchLock)) {
        pidC = entry.pid;
        return true;
      }
      return false;
    }),
    true
  );
  const idC = `preflight-collect:${"e".repeat(40)}:1`;
  let openedC = null;
  openHostRun(evidence, idC, request.pins.file, { sandboxed: true, onOpen: state => { openedC = state; } });
  write(launchLock, { pid: process.pid, lockId: "held-by-other-launch" });
  t.after(() => fs.rmSync(launchLock, { force: true }));
  write(gateC, "go");
  await assert.rejects(() => resumingC, /operation locked|agy-cli startup conversation differs/);
  assert.equal(fs.existsSync(launchLock), true, "external launch.lock must stay intact");
  fs.rmSync(launchLock, { force: true });
  assert.equal(await waitForExit(pidC), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(changesFile, "utf8")).map(c => [c.number, c.url, c.status]), [[1, url1, undefined]]);
  const settledC = settleHostRun(evidence, idC, request.pins.file, { markerState: openedC, reread: () => taskChanges(attemptDir) });
  assert.equal(settledC.touched, null, `host check must accept refusal recorded under held launch.lock: ${settledC.touched}`);
  assert.deepEqual(settledC.read.map(c => [c.number, c.url]), [[1, url1]]);
  assert.deepEqual(JSON.parse(fs.readFileSync(changesFile, "utf8")).map(c => [c.number, c.url, c.status]), [[1, url1, undefined]]);

  // Case D (blockers 2 & 3): after confirmation, a byte-for-byte rollback to pending OR a deletion after a
  // later plain resume (new PID in workers.json) is still caught and restored to the confirmed entry.
  const gateD = path.join(scratch, "confirm-gate-d");
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1", waitForFile: gateD } });
  const resumingD = resumeWorker({ root, issue: "AGY-13", resumeFile: resume2, taskChange: url2 });
  let pidD = null;
  t.after(() => { if (pidD) { try { process.kill(pidD, "SIGKILL"); } catch {} } });
  assert.equal(
    await waitUntil(() => {
      const entry = readWorker();
      if (entry?.pid && entry.pid !== pidC && !fs.existsSync(launchLock)) {
        pidD = entry.pid;
        return true;
      }
      return false;
    }),
    true
  );
  const pendingBytesD = fs.readFileSync(changesFile);
  const idD1 = `preflight-collect:${"f".repeat(40)}:1`;
  let openedD1 = null;
  openHostRun(evidence, idD1, request.pins.file, { sandboxed: true, onOpen: state => { openedD1 = state; } });
  write(gateD, "go");
  const resumedD = await resumingD;
  assert.equal(await waitForExit(resumedD.pid), true);
  // Tamper 1 (blocker 2): overwrite task-changes.json byte-for-byte back to original pending snapshot.
  fs.writeFileSync(changesFile, pendingBytesD);
  const settledD1 = settleHostRun(evidence, idD1, request.pins.file, { markerState: openedD1 });
  assert.match(settledD1.touched ?? "", /task-changes\.json/, "byte-for-byte rollback to pending after confirmation must fail consistency");
  assert.deepEqual(taskChanges(attemptDir).map(c => [c.number, c.url]), [[1, url1], [2, url2]]);

  // Tamper 2 (blocker 3): after confirmation, run a plain resume (new PID) and delete task-changes.json during a host run.
  const gateD2 = path.join(scratch, "confirm-gate-d2");
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1", waitForFile: gateD2 } });
  const url3 = "https://linear.app/fixture/issue/AGY-13/x#comment-3";
  const resume3 = path.join(scratch, "tc-3.md");
  write(resume3, `Изменение задачи: ${url3}\nThird change.\n`);
  const resumingD2 = resumeWorker({ root, issue: "AGY-13", resumeFile: resume3, taskChange: url3 });
  let pidD2 = null;
  t.after(() => { if (pidD2) { try { process.kill(pidD2, "SIGKILL"); } catch {} } });
  assert.equal(
    await waitUntil(() => {
      const entry = readWorker();
      if (entry?.pid && entry.pid !== resumedD.pid && !fs.existsSync(launchLock)) {
        pidD2 = entry.pid;
        return true;
      }
      return false;
    }),
    true
  );
  const idD2 = `preflight-collect:${"1".repeat(40)}:1`;
  let openedD2 = null;
  openHostRun(evidence, idD2, request.pins.file, { sandboxed: true, onOpen: state => { openedD2 = state; } });
  write(gateD2, "go");
  const resumedD2 = await resumingD2;
  assert.equal(await waitForExit(resumedD2.pid), true);
  // Plain resume advances workers.json to a newer PID while the host run is still open.
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1" } });
  const plainResumeFile = path.join(scratch, "plain-resume.md");
  write(plainResumeFile, "Continue after task change.\n");
  const plainResumed = await resumeWorker({ root, issue: "AGY-13", resumeFile: plainResumeFile });
  assert.notEqual(plainResumed.pid, resumedD2.pid);
  assert.equal(await waitForExit(plainResumed.pid), true);
  fs.rmSync(changesFile);
  const settledD2 = settleHostRun(evidence, idD2, request.pins.file, { markerState: openedD2 });
  assert.match(settledD2.touched ?? "", /task-changes\.json/, "deleting task-changes.json after confirm + plain resume must fail consistency");
  assert.deepEqual(taskChanges(attemptDir).map(c => [c.number, c.url]), [[1, url1], [2, url2], [3, url3]]);
});

test("regression(13): spawnWorker and resumeWorker run read-only workerGrants outside per-attempt lock and re-check on stamp drift", async t => {
  const { scratch, root, bin, evidence, request, spawnWorker, resumeWorker } = await setupLaunchFixture(t, "AGY-14", { withPins: true });
  const linearMcp = "NAME    TYPE  STATUS   COMMAND/URL\nlinear  http  enabled  https://mcp.linear.app/mcp\n";
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-14" } });
  const attemptLock = path.join(root, "locks", "AGY-14.lock");
  const poisonFile = path.join(root, "dispatch", "POISON-1-a1", "pins.json");

  // Seed retired attempts to prove workerGrants reads them before the per-attempt lock and NEVER re-reads them under it.
  const retiredPins = new Set();
  for (let i = 1; i <= 5; i++) {
    const file = path.join(root, "dispatch", `OLD-${i}-a1`, "pins.json");
    write(file, {
      worktree: path.join(scratch, `wt-old-${i}`),
      workerWritableRoots: [path.join(root, "reports"), path.join(scratch, `wt-old-${i}`)],
      modelRoutes: { workerTransport: "codex-cli" },
    });
    retiredPins.add(fs.realpathSync(file));
  }

  let readsOutsideLock = 0;
  let readsUnderLock = 0;
  const origReadFileSync = fs.readFileSync;
  fs.readFileSync = function wrappedReadFileSync(file, ...rest) {
    if (typeof file === "string" && retiredPins.has(file)) {
      if (fs.existsSync(attemptLock)) readsUnderLock++;
      else readsOutsideLock++;
    }
    return origReadFileSync.call(this, file, ...rest);
  };
  t.after(() => { fs.readFileSync = origReadFileSync; });

  // 1. Hold attemptLock externally and plant a poisoned retired pin.
  // spawnWorker must fail with the grant refusal BEFORE touching or waiting on attemptLock.
  write(poisonFile, {
    worktree: path.join(scratch, "wt-poison"),
    workerWritableRoots: [path.join(root, "dispatch")],
  });
  write(attemptLock, { pid: process.pid, startedAt: new Date().toISOString() });
  t.after(() => fs.rmSync(attemptLock, { force: true }));
  await assert.rejects(
    () => spawnWorker(request),
    /dispatch directory must be outside/,
    "spawnWorker must run read-only workerGrants before acquiring per-attempt lock",
  );
  assert.equal(fs.existsSync(attemptLock), true, "external attempt lock must stay untouched");

  // 2. Remove poisoned pin and release attemptLock. Simulate a concurrent writer mutating dispatch/*/pins.json
  // between pre-lock effectiveGrants and under-lock registration (beforeStart runs under attemptLock):
  // localGrantStamp drift must force a fresh effectiveGrants re-check and refuse before spawning.
  fs.rmSync(path.dirname(poisonFile), { recursive: true, force: true });
  fs.rmSync(attemptLock, { force: true });
  await assert.rejects(
    () => spawnWorker(request, {
      beforeStart() {
        write(poisonFile, {
          worktree: path.join(scratch, "wt-toctou"),
          workerWritableRoots: [path.join(root, "dispatch")],
        });
      },
    }),
    /dispatch directory must be outside/,
    "spawnWorker must detect localGrantStamp drift under per-attempt lock and re-run effectiveGrants",
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-14"], undefined);

  // 3. Clean spawn succeeds with ZERO retired-pin reads under per-attempt lock — even when lock creation,
  // beforeStart (writing spawn.json beside pins.json, touching evidenceRoot) mutate directory mtimes.
  fs.rmSync(path.dirname(poisonFile), { recursive: true, force: true });
  readsOutsideLock = 0;
  readsUnderLock = 0;
  const spawned = await spawnWorker(request, {
    beforeStart() {
      assert.equal(fs.existsSync(attemptLock), true, "beforeStart must run under per-attempt lock");
      assert.equal(fs.existsSync(path.join(root, "launch.lock")), false, "spawnWorker must not take global launch.lock");
      write(path.join(path.dirname(request.pins.file), "spawn.json"), { ok: true });
      write(path.join(evidence, "note.txt"), "receipt\n");
    },
  });
  assert.equal(readsOutsideLock, retiredPins.size, "spawnWorker must read retired pins once before per-attempt lock");
  assert.equal(readsUnderLock, 0, "spawnWorker must NOT re-run workerGrants under per-attempt lock when local grants did not drift");
  assert.equal(await waitForExit(spawned.pid), true);
  const resumeFile = path.join(scratch, "resume-14.md");
  write(resumeFile, "Continue.\n");

  // 4. resumeWorker also runs read-only workerGrants before per-attempt lock when poisoned and lock is held.
  write(poisonFile, {
    worktree: path.join(scratch, "wt-poison-resume"),
    workerWritableRoots: [path.join(root, "dispatch")],
  });
  write(attemptLock, { pid: process.pid, startedAt: new Date().toISOString() });
  await assert.rejects(
    () => resumeWorker({ root, issue: "AGY-14", resumeFile }),
    /dispatch directory must be outside/,
    "resumeWorker must run read-only workerGrants before acquiring per-attempt lock",
  );
  assert.equal(fs.existsSync(attemptLock), true, "external attempt lock must stay untouched on resume refusal");
  fs.rmSync(attemptLock, { force: true });
  fs.rmSync(path.dirname(poisonFile), { recursive: true, force: true });

  // 5. Clean resume succeeds with ZERO retired-pin reads under per-attempt lock.
  readsOutsideLock = 0;
  readsUnderLock = 0;
  const resumed = await resumeWorker({ root, issue: "AGY-14", resumeFile });
  assert.equal(readsOutsideLock, retiredPins.size, "resumeWorker must read retired pins once before per-attempt lock");
  assert.equal(readsUnderLock, 0, "resumeWorker must NOT re-run workerGrants under per-attempt lock when local grants did not drift");
  assert.equal(await waitForExit(resumed.pid), true);
});

test("worker-deaths confirmedLinearWrites handles new Linear MCP tool set and mixed old/new writes across agy, Claude, and Codex", () => {
  const issue = "AGY-22";
  const issueUuid = "00000000-0000-4000-a000-000000000022";
  const commentUuid = "00000000-0000-4000-a000-000000000099";
  const updatedAt = "2026-12-22T01:00:00Z";
  const newIssue = {
    id: issueUuid, identifier: issue, entityName: "Issue",
    status: { id: "s1", name: "In Progress" }, updatedAt,
  };
  const newComment = { id: commentUuid, body: "New progress comment", entityName: "Comment", issue: { id: issueUuid, identifier: issue } };

  // 1. Antigravity step_update events with new-set UpdateIssue + RetrieveEntities and PostComment + RetrieveEntities(comments).
  const agyCall = (idx, toolName, output) => JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "cid-22", step_index: idx, state: "DONE", step_type: "tool", tool_name: "call_mcp_tool",
      tool_info: { name: "call_mcp_tool", parameters: { ServerName: "linear", ToolName: toolName, Arguments: {} }, output: JSON.stringify(output) },
    },
  });
  const agyUpdate = agyCall(1, "UpdateIssue", newIssue);
  const agyRead = agyCall(2, "RetrieveEntities", { entities: [newIssue] });
  const agyMismatch = agyCall(2, "RetrieveEntities", { entities: [{ ...newIssue, status: { id: "s2", name: "Todo" } }] });
  assert.deepEqual(confirmedLinearWrites(agyUpdate, issue), []);
  assert.deepEqual(confirmedLinearWrites(`${agyUpdate}\n${agyMismatch}`, issue), []);
  assert.equal(confirmedLinearWrites(`${agyUpdate}\n${agyRead}`, issue).length, 1);

  const agyPost = agyCall(3, "PostComment", newComment);
  const agyReadComments = agyCall(4, "RetrieveEntities", {
    entities: [{ ...newIssue, comments: { page: { offset: 0, hasMore: false, totalCount: 1 }, items: [newComment] } }],
  });
  assert.equal(confirmedLinearWrites(`${agyPost}\n${agyReadComments}`, issue).length, 1);

  // 2. Mixed-set: old save_issue confirmed by new RetrieveEntities, and new PostComment confirmed by old list_comments.
  const oldSave = agyCall(5, "save_issue", { id: issue, uuid: issueUuid, status: "In Progress", updatedAt });
  const oldList = agyCall(6, "list_comments", { comments: [newComment], hasNextPage: false });
  assert.equal(confirmedLinearWrites(`${oldSave}\n${agyRead}`, issue).length, 1);
  assert.equal(confirmedLinearWrites(`${agyPost}\n${oldList}`, issue).length, 1);

  // 3. Claude assistant/user events with new-set tools.
  const claudePair = (id, tool, out) => [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: `mcp__linear__${tool}`, input: {} }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: JSON.stringify(out) }] } }),
  ].join("\n");
  const claudeLog = [
    claudePair("u1", "UpdateIssue", newIssue),
    claudePair("r1", "RetrieveEntities", { entities: [newIssue] }),
    claudePair("c1", "PostComment", newComment),
    claudePair("r2", "RetrieveEntities", { entities: [{ ...newIssue, comments: [newComment] }] }),
  ].join("\n");
  assert.equal(confirmedLinearWrites(claudeLog, issue).length, 2);

  // 4. Codex mcp_tool_call events with new-set tools.
  const codexCall = (tool, out) => JSON.stringify({
    type: "item.completed",
    item: { type: "mcp_tool_call", status: "completed", server: "linear", tool, result: { structured_content: out } },
  });
  const codexLog = [
    codexCall("UpdateIssue", newIssue),
    codexCall("RetrieveEntities", { entities: [newIssue] }),
    codexCall("PostComment", newComment),
    codexCall("RetrieveEntities", { entities: [newComment] }),
  ].join("\n");
  assert.equal(confirmedLinearWrites(codexLog, issue).length, 2);
});

test("regression(astra-r1 #13): worker-deaths ignores RetrieveEntities comments from foreign Issue Q-42 and pins Issue UUID", () => {
  const q1Uuid = "00000000-0000-4000-a000-000000000101";
  const q42Uuid = "00000000-0000-4000-a000-000000000142";
  const cForeign = "00000000-0000-4000-a000-000000000242";
  const cOwned = "00000000-0000-4000-a000-000000000201";
  const claudePair = (id, tool, input, out) => [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: `mcp__linear__${tool}`, input }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: JSON.stringify(out) }] } }),
  ].join("\n");

  // 1. Worker assigned to Q-1 writes a comment and reads Q-42's comments -> ZERO confirmed progress for Q-1!
  const foreignReadLog = [
    claudePair("p1", "PostComment", { target: { type: "Issue", id: q42Uuid }, body: "Q-42 work" }, { id: cForeign, body: "Q-42 work", entityName: "Comment", issue: { id: q42Uuid, identifier: "Q-42" } }),
    claudePair("r1", "RetrieveEntities", { entities: [{ type: "Issue", id: "Q-42" }], selectByType: { Issue: { comments: true } } }, {
      entities: [{
        id: q42Uuid, identifier: "Q-42", entityName: "Issue", trashed: false,
        comments: { page: { offset: 0, hasMore: false, totalCount: 1 }, items: [{ id: cForeign, body: "Q-42 work" }] },
      }],
    }),
  ].join("\n");
  assert.deepEqual(confirmedLinearWrites(foreignReadLog, "Q-1"), []);

  // 2. Standalone Comment without verified Issue ownership -> ZERO confirmed progress.
  const unownedLog = [
    claudePair("p1", "PostComment", { target: { type: "Issue", id: q1Uuid }, body: "unowned" }, { id: cOwned, body: "unowned", entityName: "Comment" }),
    claudePair("r1", "RetrieveEntities", { entities: [{ type: "Comment", id: cOwned }] }, {
      entities: [{ id: cOwned, body: "unowned", entityName: "Comment", trashed: false }],
    }),
  ].join("\n");
  assert.deepEqual(confirmedLinearWrites(unownedLog, "Q-1"), []);

  // 3. Trashed Issue entity -> ZERO confirmed progress.
  const trashedLog = [
    claudePair("u1", "UpdateIssue", { issue: { id: q1Uuid }, state: { id: "s1" } }, { id: q1Uuid, identifier: "Q-1", entityName: "Issue", status: { id: "s1", name: "In Progress" }, updatedAt: "2026-12-22T01:00:00Z" }),
    claudePair("r1", "RetrieveEntities", { entities: [{ type: "Issue", id: "Q-1" }] }, {
      entities: [{ id: q1Uuid, identifier: "Q-1", entityName: "Issue", status: { id: "s1", name: "In Progress" }, updatedAt: "2026-12-22T01:00:00Z", trashed: true }],
    }),
  ].join("\n");
  assert.deepEqual(confirmedLinearWrites(trashedLog, "Q-1"), []);

  // 4. Conflicting UUID for same short key Q-1 after pinning q1Uuid -> second UUID ignored!
  const conflictUuid = "00000000-0000-4000-a000-000000000199";
  const conflictLog = [
    claudePair("r0", "RetrieveEntities", { entities: [{ type: "Issue", id: "Q-1" }] }, {
      entities: [{ id: q1Uuid, identifier: "Q-1", entityName: "Issue", status: { id: "s0", name: "Todo" }, updatedAt: "2026-12-22T00:00:00Z", trashed: false }],
    }),
    claudePair("u1", "UpdateIssue", { issue: { id: conflictUuid }, state: { id: "s1" } }, { id: conflictUuid, identifier: "Q-1", entityName: "Issue", status: { id: "s1", name: "In Progress" }, updatedAt: "2026-12-22T01:00:00Z" }),
    claudePair("r1", "RetrieveEntities", { entities: [{ type: "Issue", id: "Q-1" }] }, {
      entities: [{ id: conflictUuid, identifier: "Q-1", entityName: "Issue", status: { id: "s1", name: "In Progress" }, updatedAt: "2026-12-22T01:00:00Z", trashed: false }],
    }),
  ].join("\n");
  assert.deepEqual(confirmedLinearWrites(conflictLog, "Q-1"), []);

  // 5. Truncated comments read (grep filter) -> ZERO confirmed progress; clean read on Q-1 -> 1 confirmed write.
  const truncLog = [
    claudePair("p1", "PostComment", { target: { type: "Issue", id: q1Uuid }, body: "Q-1 work" }, { id: cOwned, body: "Q-1 work", entityName: "Comment", issue: { id: q1Uuid, identifier: "Q-1" } }),
    claudePair("r1", "RetrieveEntities", { entities: [{ type: "Issue", id: "Q-1" }], selectByType: { Issue: { comments: { grep: "Q-1" } } } }, {
      entities: [{ id: q1Uuid, identifier: "Q-1", entityName: "Issue", trashed: false, comments: { page: { offset: 0, hasMore: false, totalCount: 1 }, items: [{ id: cOwned, body: "Q-1 work" }] } }],
    }),
  ].join("\n");
  assert.deepEqual(confirmedLinearWrites(truncLog, "Q-1"), []);
  const cleanLog = [
    claudePair("p1", "PostComment", { target: { type: "Issue", id: q1Uuid }, body: "Q-1 work" }, { id: cOwned, body: "Q-1 work", entityName: "Comment", issue: { id: q1Uuid, identifier: "Q-1" } }),
    claudePair("r1", "RetrieveEntities", { entities: [{ type: "Issue", id: "Q-1" }], selectByType: { Issue: { comments: true } } }, {
      entities: [{ id: q1Uuid, identifier: "Q-1", entityName: "Issue", trashed: false, comments: { page: { offset: 0, hasMore: false, totalCount: 1 }, items: [{ id: cOwned, body: "Q-1 work" }] } }],
    }),
  ].join("\n");
  assert.equal(confirmedLinearWrites(cleanLog, "Q-1").length, 1);
});

test("regression(astra-r2 #13): worker-deaths rejects RetrieveEntities Issue re-read with missing or invalid UUID after pinning Q-1 UUID", () => {
  const q1Uuid = "00000000-0000-4000-a000-000000000101";
  const updatedAt = "2026-12-22T02:00:00Z";
  const claudePair = (id, tool, input, out) => [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: `mcp__linear__${tool}`, input }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: JSON.stringify(out) }] } }),
  ].join("\n");

  const pinRead = claudePair("r0", "RetrieveEntities", { entities: [{ type: "Issue", id: "Q-1" }] }, {
    entities: [{ id: q1Uuid, identifier: "Q-1", entityName: "Issue", status: { id: "s0", name: "Todo" }, updatedAt: "2026-12-22T01:00:00Z", trashed: false }],
  });
  const update = claudePair("u1", "UpdateIssue", { issue: { id: q1Uuid }, state: { id: "s1" } }, {
    id: q1Uuid, identifier: "Q-1", entityName: "Issue", status: { id: "s1", name: "In Progress" }, updatedAt,
  });

  // 1. Re-read with same identifier Q-1 but MISSING id -> ZERO confirmed progress!
  const missingUuidLog = [
    pinRead,
    update,
    claudePair("r1", "RetrieveEntities", { entities: [{ type: "Issue", id: "Q-1" }] }, {
      entities: [{ identifier: "Q-1", entityName: "Issue", status: { id: "s1", name: "In Progress" }, updatedAt, trashed: false }],
    }),
  ].join("\n");
  assert.deepEqual(confirmedLinearWrites(missingUuidLog, "Q-1"), []);

  // 2. Re-read with same identifier Q-1 but INVALID non-UUID id -> ZERO confirmed progress!
  const invalidUuidLog = [
    pinRead,
    update,
    claudePair("r1", "RetrieveEntities", { entities: [{ type: "Issue", id: "Q-1" }] }, {
      entities: [{ id: "Q-1", identifier: "Q-1", entityName: "Issue", status: { id: "s1", name: "In Progress" }, updatedAt, trashed: false }],
    }),
  ].join("\n");
  assert.deepEqual(confirmedLinearWrites(invalidUuidLog, "Q-1"), []);

  // 3. Control: re-read with matching pinned UUID -> 1 confirmed progress!
  const matchingUuidLog = [
    pinRead,
    update,
    claudePair("r1", "RetrieveEntities", { entities: [{ type: "Issue", id: "Q-1" }] }, {
      entities: [{ id: q1Uuid, identifier: "Q-1", entityName: "Issue", status: { id: "s1", name: "In Progress" }, updatedAt, trashed: false }],
    }),
  ].join("\n");
  assert.equal(confirmedLinearWrites(matchingUuidLog, "Q-1").length, 1);
});

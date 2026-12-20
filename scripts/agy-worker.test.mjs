import "./fixtures/terminal-ancestry.mjs";
import assert from "node:assert/strict";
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
const cid = value("--conversation") || "11111111-2222-4333-8444-555555555555";
const model = value("--model") || "gemini-4-neon-high";
console.log(JSON.stringify({ event: "init", conversation_id: cid, init: { model, cwd: process.cwd(), tools: ["run_command", "view_file", "call_mcp_tool"], permission_mode: "always-proceed" } }));
console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: cid, step_index: 0, state: "DONE", step_type: "user_input" } }));
const turn = value("--conversation") ? 2 : 1;
console.log(JSON.stringify({ event: "result", result: { conversation_id: cid, status: "SUCCESS", response: "ok", duration_seconds: 0.5, num_turns: turn, usage: { input_tokens: 100 * turn, output_tokens: 10 * turn, thinking_tokens: 5 * turn, cache_read_tokens: 50 * turn, total_tokens: 110 * turn } } }));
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
  assert.deepEqual(transport.runningCommandState(entry), { conversation_id: cid });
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

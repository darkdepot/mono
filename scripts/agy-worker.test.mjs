import './test-fixtures/orphan-guard.mjs';
import "./fixtures/terminal-ancestry.mjs";
import { registerFixtureCatalog } from "./test-fixtures/decision-home.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { monoHome } from "./mono-home.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { copyPluginFixture, writeWatcherFixture } from "./plugin-fixture.mjs";
import { deliveryCapability, deliveryReadiness, selectWorkerAttempt, workerLog, workerTransport } from "./worker-transport.mjs";
import { resolveAgyModel } from "./transports/agy-cli.mjs";
import { confirmedLinearWrites, recordWorkerDeath } from "./orchestrator/worker-deaths.mjs";
import { packDefaults, readSettings } from "./settings.mjs";
import { resolveModelRoutes, resolveRole, resolveWorkerRole, streamFailureCause, validateModels, workerDeathCause, workerTransportConflict, workerTransportName } from "./runtime.mjs";
import { checkSettingsModels, probeLoginStatus } from "./login-preflight.mjs";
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
const model = ${JSON.stringify(modes.initModel ?? null)} || (value("--model") ? value("--model") + (value("--effort") && !/-(?:none|low|medium|high|xhigh|max)$/.test(value("--model")) ? "-" + value("--effort") : "") : "gemini-4-neon-high");
if (${JSON.stringify(Boolean(modes.ignoreSigterm))}) {
  process.on("SIGTERM", () => {});
}
const stayAliveMs = ${JSON.stringify(modes.stayAliveMs ?? 0)};
const waitForFile = ${JSON.stringify(modes.waitForFile ?? null)};
function emitAndRun() {
  console.log(JSON.stringify({ event: "init", conversation_id: cid, init: { model, cwd: process.cwd(), tools: ["run_command", "view_file", "call_mcp_tool"], permission_mode: "always-proceed" } }));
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

test("resolveAgyModel maps split Workbench model+effort, latest alias, and fused agy ids explicitly", () => {
  assert.deepEqual(resolveAgyModel("gemini-latest", "high"), {
    requestedModel: "gemini-latest",
    baseModel: "gemini-latest",
    effort: "high",
    cliModel: null,
    cliEffort: "high",
    fused: false,
  });
  assert.deepEqual(resolveAgyModel("gemini-4-neon", "high"), {
    requestedModel: "gemini-4-neon",
    baseModel: "gemini-4-neon",
    effort: "high",
    cliModel: "gemini-4-neon",
    cliEffort: "high",
    fused: false,
  });
  assert.deepEqual(resolveAgyModel("gemini-4-neon", "xhigh"), {
    requestedModel: "gemini-4-neon",
    baseModel: "gemini-4-neon",
    effort: "xhigh",
    cliModel: "gemini-4-neon",
    cliEffort: "xhigh",
    fused: false,
  });
  assert.deepEqual(resolveAgyModel(claudeWorkerModel, "low"), {
    requestedModel: claudeWorkerModel,
    baseModel: claudeWorkerModel,
    effort: "low",
    cliModel: claudeWorkerModel,
    cliEffort: "low",
    fused: false,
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
  // Fused ids pass through to agy without refusing effort overrides or unknown models.
  assert.deepEqual(resolveAgyModel("gemini-4-neon-high", "xhigh"), {
    requestedModel: "gemini-4-neon-high",
    baseModel: "gemini-4-neon",
    effort: "xhigh",
    cliModel: "gemini-4-neon-high",
    cliEffort: "xhigh",
    fused: true,
  });
  // Models outside the old catalog also pass through unchanged without inventing suffixes.
  assert.deepEqual(resolveAgyModel("gemini-pro-orchestrator-neon", "high"), {
    requestedModel: "gemini-pro-orchestrator-neon",
    baseModel: "gemini-pro-orchestrator-neon",
    effort: "high",
    cliModel: "gemini-pro-orchestrator-neon",
    cliEffort: "high",
    fused: false,
  });
});

test("agy-cli builds launch and resume argv with pinned model, latest alias, effort, add-dir, and conversation id", async () => {
  const { sessionModel, spawnAgentParams } = await import("./worker-transport.mjs");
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
    "--model", "gemini-4-neon",
    "--effort", "high",
    "--dangerously-skip-permissions",
    "--no-server",
    "--add-dir", "/fixture/control/reports",
  ]);
  assert.equal(launch.args.includes("--dangerously-skip-permissions"), true);
  assert.equal(launch.args.includes("--sandbox"), false);
  assert.equal(launch.args.includes("--settings"), false);

  // MONO-1449: gemini-latest omits --model while keeping --effort; manual pins (Gemini, Claude, fused) keep --model.
  const latestAgy = transport.invocation(
    { ...entry, model_launch: { model_parameter: "gemini-latest", effort_parameter: "xhigh" } },
    { reportsDir: "/fixture/control/reports", prompt: "deliver latest", resume: false }
  );
  assert.equal(latestAgy.args.includes("--model"), false);
  assert.equal(latestAgy.args[latestAgy.args.indexOf("--effort") + 1], "xhigh");
  for (const [pin, eff] of [["gemini-fixture-carbon", "low"], [claudeWorkerModel, "high"], ["gemini-4-neon-low", "low"]]) {
    const pinned = transport.invocation(
      { ...entry, model_launch: { model_parameter: pin, effort_parameter: eff } },
      { reportsDir: "/fixture/control/reports", prompt: "pin", resume: false }
    );
    assert.equal(pinned.args[pinned.args.indexOf("--model") + 1], pin);
    assert.equal(pinned.args[pinned.args.indexOf("--effort") + 1], eff);
  }

  // MONO-1449: codex-cli omits -c model=... for gpt-latest and keeps it for manual pins.
  const codex = workerTransport("codex-cli");
  const codexLatest = codex.invocation(
    { ...entry, model_launch: { model_parameter: "gpt-latest", effort_parameter: "high" } },
    { reportsDir: "/fixture/control/reports", prompt: "deliver latest", resume: false }
  );
  assert.equal(codexLatest.args.some(arg => arg === "--model" || arg.startsWith("model=")), false);
  assert.ok(codexLatest.args.includes('model_reasoning_effort="high"'));
  const codexPinned = codex.invocation(
    { ...entry, model_launch: { model_parameter: "gpt-fixture-pin", effort_parameter: "xhigh" } },
    { reportsDir: "/fixture/control/reports", prompt: "deliver pin", resume: true }
  );
  assert.ok(codexPinned.args.includes('model="gpt-fixture-pin"'));
  assert.ok(codexPinned.args.includes('model_reasoning_effort="xhigh"'));

  // MONO-1449: sessionModel and spawnAgentParams omit literal latest aliases from `model` while keeping manual pins.
  assert.deepEqual(sessionModel("codex", "gpt-latest", "high"), { target: "codex", effort: "high" });
  assert.deepEqual(sessionModel("antigravity", "gemini-latest", "xhigh"), { target: "antigravity", effort: "xhigh" });
  assert.deepEqual(sessionModel("antigravity", "gemini-4-neon-low"), { target: "antigravity", model: "gemini-4-neon", effort: "low" });
  assert.deepEqual(sessionModel("claude", "opus", "high"), { target: "claude", model: "opus", effort: "high" });
  const baseSpawn = { issue: "MONO-1", worktree: "/fixture/worktree", dispatchFile: "/fixture/dispatch.md" };
  for (const [transportName, target, model, effort] of [
    ["codex-cli", "codex", "gpt-latest", "high"],
    ["agy-cli", "antigravity", "gemini-latest", "xhigh"],
  ]) {
    const params = spawnAgentParams({ ...baseSpawn, transport: transportName, model, effort }, { title: "Demo", timing: "t" });
    assert.equal(Object.hasOwn(params, "model"), false, transportName);
    assert.deepEqual([params.target, params.effort], [target, effort]);
  }
  const pinnedSpawn = spawnAgentParams({ ...baseSpawn, transport: "agy-cli", model: "gemini-4-neon-low", effort: "low" }, { title: "Demo", timing: "t" });
  assert.deepEqual([pinnedSpawn.target, pinnedSpawn.model, pinnedSpawn.effort], ["antigravity", "gemini-4-neon", "low"]);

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
    "--model", "gemini-4-neon",
    "--effort", "xhigh",
    "--dangerously-skip-permissions",
    "--no-server",
    "--add-dir", "/fixture/control/reports",
    "--conversation", "ba61e729-3c96-4b40-a4c4-d6442f9ddb61",
  ]);
  assert.equal(resumed.args.includes("--dangerously-skip-permissions"), true);
  assert.equal(resumed.args.includes("--sandbox"), false);
  assert.equal(resumed.args.includes("--settings"), false);

  // Environment inherits normal host HOME (never substitutes a temporary HOME for agy).
  const env = transport.environment(null, { HOME: "/Users/owner", PATH: "/usr/bin", CUSTOM_HOST_VAR: "keep", MONO_ATTEMPT: "1" });
  assert.equal(env.HOME, "/Users/owner");
  assert.equal(env.CUSTOM_HOST_VAR, "keep");
  assert.equal(env.MONO_ATTEMPT, undefined);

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

test("agy-cli tracks runningCommandState, turnState, and error/interrupted usage", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-state-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transport = workerTransport("agy-cli");
  const log = path.join(dir, "MONO-99-mono-deliver-a1.jsonl");
  const cid = "cid-command-1";
  const entry = { log, thread_id: cid };

  const writeLines = lines => fs.writeFileSync(log, lines.map(line => JSON.stringify(line)).join("\n") + "\n");
  const init = { event: "init", conversation_id: cid, init: { model: "gemini-4-neon-high" } };
  const commandStart = {
    event: "step_update",
    step_update: {
      conversation_id: cid, step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "run_command",
      tool_info: { name: "run_command", parameters: { CommandLine: "npm test" } },
    },
  };
  const commandDone = {
    event: "step_update",
    step_update: {
      conversation_id: cid, step_index: 3, state: "DONE", step_type: "tool", tool_name: "run_command",
      tool_info: { name: "run_command", parameters: { CommandLine: "npm test" }, output: "released" },
    },
  };
  writeLines([init, commandStart]);
  const runningId = transport.runningCommandState(entry);
  assert.equal(typeof runningId, "string");
  assert.strictEqual(transport.runningCommandState(entry), runningId);
  assert.equal(transport.turnState(entry), null);

  writeLines([init, commandStart, commandDone]);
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

  // MONO-1222: code-review runs on antigravity too.
  assert.equal(validateModels({ models: { roles: { "code-review": { engine: "antigravity" } } } }, { reviewerRole: "code-review" })["code-review"].model, "gemini-4-neon");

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

test("MONO-1081: antigravity routes pass through without pre-launch model/login/MCP refusals", async () => {
  const unknownModelRoute = resolveRole("worker-default", {
    models: { roles: { "worker-default": { engine: "antigravity", model: "gemini-99-unknown", effort: "high" } } },
  });

  assert.deepEqual(deliveryCapability("agy-cli"), { ok: true });
  assert.deepEqual(deliveryReadiness("agy-cli"), { ok: true });
  assert.deepEqual(await checkSettingsModels([["worker-default", unknownModelRoute]]), { errors: [], warnings: [] });

  const okProbe = await probeLoginStatus("antigravity", { PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: fakeLoginBin, MONO_FAKE_LOGIN: "{}" });
  assert.equal(okProbe, true);
  const outProbe = await probeLoginStatus("antigravity", { PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: fakeLoginBin, MONO_FAKE_LOGIN: JSON.stringify({ antigravity: false }) });
  assert.equal(outProbe, false);
});

test("orchestrator spawnWorker and resumeWorker launch, pin actual_model, and resume agy-cli without Linear MCP pre-probe", async t => {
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
    lifecycle_moves: [], config: configFile, product_name: "fixture-agy",
    profile: "full", risk: "standard", critical: null, afk: true, openDecisions: 0,
  };

  // Pin resolution works with antigravity worker + codex code-review.
  const pins = resolveWorkerPins(request);
  assert.equal(pins.workerTransport, "agy-cli");
  assert.equal(pins.roles["worker-default"].engine, "antigravity");
  assert.equal(pins.roles["worker-default"].model, "gemini-4-neon");
  assert.equal(pins.roles["code-review"].engine, "codex");
  assert.equal(pins.roles["code-review"].model, codexReviewModel);

  // Launch succeeds directly without pre-probing agy mcp list; records conversation_id and actual_model from init.
  makeFakeAgy(bin, {
    mcpOutput: "No MCP servers configured.\n",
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
  assert.equal(calls[0].args.includes("--dangerously-skip-permissions"), true);
  assert.equal(calls[0].args[calls[0].args.indexOf("--model") + 1], "gemini-4-neon");
  assert.equal(calls[0].args[calls[0].args.indexOf("--effort") + 1], "high");
  assert.equal(calls[1].args.includes("--dangerously-skip-permissions"), true);
  assert.equal(calls[1].args[calls[1].args.indexOf("--conversation") + 1], "11111111-2222-4333-8444-555555555555");
  assert.equal(calls[1].args[calls[1].args.indexOf("--model") + 1], "gemini-4-neon");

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

async function setupLaunchFixture(t, issue = "AGY-FIX", { withPins = false } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-reg-")));
  t.after(async () => {
    // This hook runs before those of the test itself: the attempt's collector still writes under scratch.
    const consumed = path.join(scratch, "control", "consumed");
    for (const attempt of fs.existsSync(consumed) ? fs.readdirSync(consumed) : []) {
      const file = path.join(consumed, attempt, "collector.json");
      if (!fs.existsSync(file)) continue;
      const { pid } = JSON.parse(fs.readFileSync(file, "utf8"));
      try { process.kill(pid, "SIGTERM"); } catch {}
      assert.equal(await waitForExit(pid, 60_000), true, `collector ${pid} must exit before its folder is removed`);
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  });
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
  const { taskChanges } = await import(pathToFileURL(path.join(pack, "scripts/orchestrator/command-state.mjs")));
  const { openHostRun, settleHostRun } = await import(pathToFileURL(path.join(pack, "scripts/review-rounds.mjs")));
  const { packLayout } = await import(pathToFileURL(path.join(pack, "scripts/runtime.mjs")));
  const installed = packLayout(pack).identity();
  let pins;
  if (withPins) {
    const pinsFile = path.join(root, "dispatch", `${issue}-a1`, "pins.json");
    write(pinsFile, { risk: "standard", idea: { path: path.join(scratch, "idea") }, packVersion: installed.packVersion, evidenceRoot: evidence, workerWritableRoots: roots });
    pins = { file: pinsFile, digest: crypto.createHash("sha256").update(fs.readFileSync(pinsFile)).digest("hex") };
  }
  const request = {
    root, issue, worktree: repo, branch: `mono/${issue.toLowerCase()}`, base, packRoot: pack, skillsRoot: skills,
    ...installed, dispatchFile, evidenceRoot: evidence, writable_roots: [temp], workerWritableRoots: roots,
    lifecycle_moves: [], config: configFile, product_name: "fixture-agy",
    profile: "full", risk: "standard", critical: null, afk: true, openDecisions: 0,
    ...(pins ? { pins } : {}),
  };
  return { scratch, root, bin, evidence, request, spawnWorker, resumeWorker, taskChanges, openHostRun, settleHostRun };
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

test("regression(6): refused resume for foreign conversation does not record last_resume and a later confirmed resume does", async t => {
  const { scratch, root, bin, request, spawnWorker, resumeWorker } = await setupLaunchFixture(t, "AGY-6");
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

  // Refused resume (opens cid-2 instead of cid-1) must not persist last_resume.
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-2", stayAliveMs: 10_000 } });
  const resumeFile = path.join(scratch, "resume.md");
  write(resumeFile, "Continue.");
  await assert.rejects(
    () => resumeWorker({ root, issue: "AGY-6", resumeFile }),
    /agy-cli startup conversation differs from pinned conversation: expected cid-1, observed cid-2/
  );
  const afterRefusal = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-6"];
  t.after(() => { if (afterRefusal?.pid) { try { process.kill(afterRefusal.pid, "SIGKILL"); } catch {} } });
  assert.equal(await waitForExit(afterRefusal.pid), true);
  assert.equal(afterRefusal.startup.status, "refused");
  assert.equal(afterRefusal.last_resume, undefined);

  // A subsequent confirmed resume for cid-1 records last_resume.
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1" } });
  const resumed = await resumeWorker({ root, issue: "AGY-6", resumeFile });
  assert.equal(resumed.thread_id, "cid-1");
  assert.equal(await waitForExit(resumed.pid), true);
  const afterConfirm = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-6"];
  assert.equal(afterConfirm.last_resume.thread_id, "cid-1");
  assert.equal(afterConfirm.last_resume.pid, resumed.pid);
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

for (const transport of ["codex-cli", "claude-cli", "agy-cli"]) test(`MONO-1215 resume of a visible ${transport} attempt records the task change and returns the message without a process`, async t => {
  const { scratch, root, request, spawnWorker, resumeWorker } = await setupLaunchFixture(t, "AGY-15", { withPins: true });
  const spawned = await spawnWorker({ ...request, visibleSession: "Visible" });
  t.after(() => { try { process.kill(spawned.collector.pid, "SIGTERM"); } catch {} });
  const workersFile = path.join(root, "workers.json"), read = () => JSON.parse(fs.readFileSync(workersFile, "utf8"))["AGY-15"];
  const launchEntry = read(), role = transport === "claude-cli" ? "worker-claude" : "worker-default";
  const stopped = { ...launchEntry, transport, model_policy: { ...launchEntry.model_policy, role }, last_activity_at: "2026-12-01T00:00:00.000Z", stopRequested: { at: new Date().toISOString(), reason: "pause", by: "orchestrator" } };
  write(workersFile, { "AGY-15": stopped });
  const changeUrl = "https://linear.app/fixture/issue/AGY-15/x#comment-1", resumeFile = path.join(scratch, "change.md");
  write(resumeFile, `Изменение задачи: ${changeUrl}\nKeep the header.\n`);
  const resumed = await resumeWorker({ root, issue: "AGY-15", resumeFile, taskChange: changeUrl });
  assert.match(resumed.message, /Keep the header\./);
  assert.equal("pid" in resumed, false);
  assert.equal(resumed.collector.status, "running", "review rounds need the collector");
  const changes = JSON.parse(fs.readFileSync(path.join(root, "dispatch/AGY-15-a1/task-changes.json"), "utf8"));
  assert.deepEqual(changes.map(({ url, status }) => [url, status]), [[changeUrl, undefined]]);
  const entry = read();
  assert.equal("stopRequested" in entry || "pid" in entry || "thread_id" in entry, false);
  assert.ok(Date.parse(entry.last_activity_at) > Date.parse(stopped.last_activity_at));
  const retried = await resumeWorker({ root, issue: "AGY-15", resumeFile, reviewRetry: true });
  assert.ok(retried.message, "a live visible attempt is resumable");
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "dispatch/AGY-15-a1/review-retries.json"), "utf8")).length, 1);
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

test("regression(9): a refused foreign-conversation resume that is still exiting stays refused until a valid resume confirms", async t => {
  const { scratch, root, bin, request, spawnWorker, resumeWorker } = await setupLaunchFixture(t, "AGY-9", { withPins: true });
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

  // Resume opens a foreign conversation (cid-2) and stays alive after SIGTERM.
  makeFakeAgy(bin, {
    mcpOutput: linearMcp,
    modes: {
      initConversation: "cid-2",
      ignoreSigterm: true,
      stayAliveMs: 10_000,
    },
  });
  const resumeFile = path.join(scratch, "resume.md");
  write(resumeFile, "Continue.");
  await assert.rejects(
    () => resumeWorker({ root, issue: "AGY-9", resumeFile }),
    /agy-cli startup conversation differs from pinned conversation: expected cid-1, observed cid-2/
  );
  const afterRefusal = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-9"];
  t.after(() => { if (afterRefusal?.pid) { try { process.kill(afterRefusal.pid, "SIGKILL"); } catch {} } });
  // Confirm the refused child is still alive (exiting after SIGTERM), startup is refused, and last_resume is absent.
  assert.doesNotThrow(() => process.kill(afterRefusal.pid, 0), "stub process must still be alive to test the exit window");
  assert.equal(afterRefusal.startup.status, "refused");
  assert.equal(afterRefusal.last_resume, undefined);

  // Once the refused process is stopped and a valid resume confirms, the attempt is ready again.
  try { process.kill(afterRefusal.pid, "SIGKILL"); } catch {}
  assert.equal(await waitForExit(afterRefusal.pid), true);
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-1" } });
  const resumed = await resumeWorker({ root, issue: "AGY-9", resumeFile });
  assert.equal(resumed.thread_id, "cid-1");
  assert.equal(await waitForExit(resumed.pid), true);
  const afterConfirm = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))["AGY-9"];
  assert.equal(afterConfirm.last_resume.pid, resumed.pid);
  assert.notEqual(afterConfirm.startup?.status, "refused");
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
  const savedIssue = { id: "00000000-0000-4000-a000-000000000011", identifier: issue, entityName: "Issue", status: { id: "s1", name: "In Progress" }, updatedAt: "2026-12-20T14:00:00Z" };
  const saveLine = mcpDone(2, "linear", "UpdateIssue", savedIssue);
  const readLine = mcpDone(3, "linear", "RetrieveEntities", { entities: [savedIssue] });
  const mismatchRead = mcpDone(3, "linear", "RetrieveEntities", { entities: [{ ...savedIssue, status: { id: "s2", name: "Todo" } }] });
  const foreignWrite = mcpDone(2, "exa", "UpdateIssue", savedIssue);

  assert.deepEqual(confirmedLinearWrites(saveLine, issue), []);
  assert.deepEqual(confirmedLinearWrites(`${saveLine}\n${mismatchRead}`, issue), []);
  assert.deepEqual(confirmedLinearWrites(`${foreignWrite}\n${readLine}`, issue), []);
  assert.equal(confirmedLinearWrites(`${saveLine}\n${readLine}`, issue).length, 1);

  // Also verify PostComment + RetrieveEntities(comments) confirmation via agy step_update.
  const comment = { id: "00000000-0000-4000-a000-000000000012", body: "Progress update", entityName: "Comment", issue: { id: savedIssue.id, identifier: issue } };
  const saveComment = mcpDone(4, "linear", "PostComment", comment);
  const listComments = mcpDone(5, "linear", "RetrieveEntities", { entities: [{ ...savedIssue, comments: [comment] }] });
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

  // Between Death 1 and Death 2: no new git commit and no new report, only agy UpdateIssue + RetrieveEntities read-back.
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
  assert.equal(second.progress.writes.length, 1, "agy step_update UpdateIssue + RetrieveEntities must count as confirmed Linear write");
  assert.equal(second.repeat, 1, "confirmed Linear write between 429s must reset repeat counter");
  assert.equal(second.retryAt, t1 + 60_000, "a 429 after progress starts the pauses again");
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

  // Case B: prior confirmed [C1] exists; host check snapshots [C1, pending2], then startup refuses (foreign cid-2).
  const gateB = path.join(scratch, "refuse-gate-b");
  makeFakeAgy(bin, { mcpOutput: linearMcp, modes: { initConversation: "cid-2", waitForFile: gateB, stayAliveMs: 10_000 } });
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
  await assert.rejects(() => resumingB, /agy-cli startup conversation differs from pinned conversation/);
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
  const registryFile = path.join(root, "workers.json");
  const poisonFile = path.join(root, "dispatch", "POISON-1-a1", "pins.json");

  // Seed retired attempts (not in workers.json) and one live peer attempt in workers.json
  // to prove workerGrants runs once outside the per-attempt lock and NEVER re-runs under it.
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
  const livePeerFile = path.join(root, "dispatch", "LIVE-1-a1", "pins.json");
  write(livePeerFile, {
    worktree: path.join(scratch, "wt-live-1"),
    workerWritableRoots: [path.join(root, "reports"), path.join(scratch, "wt-live-1")],
    modelRoutes: { workerTransport: "codex-cli" },
  });
  const realLivePeerFile = fs.realpathSync(livePeerFile);
  const setRegistry = extra => {
    const existing = fs.existsSync(registryFile) ? JSON.parse(fs.readFileSync(registryFile, "utf8")) : {};
    write(registryFile, { ...existing, "LIVE-1": { issue: "LIVE-1", attempt: 1 }, ...extra });
  };
  const dropPoison = () => {
    const existing = fs.existsSync(registryFile) ? JSON.parse(fs.readFileSync(registryFile, "utf8")) : {};
    delete existing["POISON-1"];
    write(registryFile, existing);
    fs.rmSync(path.dirname(poisonFile), { recursive: true, force: true });
  };
  setRegistry({});

  let liveReadsOutsideLock = 0;
  let liveReadsUnderLock = 0;
  let retiredReadsUnderLock = 0;
  const origReadFileSync = fs.readFileSync;
  fs.readFileSync = function wrappedReadFileSync(file, ...rest) {
    if (typeof file === "string") {
      if (retiredPins.has(file) && fs.existsSync(attemptLock)) retiredReadsUnderLock++;
      if (file === realLivePeerFile) {
        if (fs.existsSync(attemptLock)) liveReadsUnderLock++;
        else liveReadsOutsideLock++;
      }
    }
    return origReadFileSync.call(this, file, ...rest);
  };
  t.after(() => { fs.readFileSync = origReadFileSync; });

  // 1. Hold attemptLock externally and plant a poisoned live pin in workers.json.
  // spawnWorker must fail with the grant refusal BEFORE touching or waiting on attemptLock.
  write(poisonFile, {
    worktree: path.join(scratch, "wt-poison"),
    workerWritableRoots: [path.join(root, "dispatch")],
  });
  setRegistry({ "POISON-1": { issue: "POISON-1", attempt: 1 } });
  write(attemptLock, { pid: process.pid, startedAt: new Date().toISOString() });
  t.after(() => fs.rmSync(attemptLock, { force: true }));
  await assert.rejects(
    () => spawnWorker(request),
    /dispatch directory must be outside/,
    "spawnWorker must run read-only workerGrants before acquiring per-attempt lock",
  );
  assert.equal(fs.existsSync(attemptLock), true, "external attempt lock must stay untouched");

  // 2. Remove poisoned pin and release attemptLock. Simulate a concurrent writer mutating workers.json + live pins.json
  // between pre-lock effectiveGrants and under-lock registration (beforeStart runs under attemptLock):
  // localGrantStamp drift must force a fresh effectiveGrants re-check and refuse before spawning.
  dropPoison();
  fs.rmSync(attemptLock, { force: true });
  await assert.rejects(
    () => spawnWorker(request, {
      beforeStart() {
        write(poisonFile, {
          worktree: path.join(scratch, "wt-toctou"),
          workerWritableRoots: [path.join(root, "dispatch")],
        });
        setRegistry({ "POISON-1": { issue: "POISON-1", attempt: 1 } });
      },
    }),
    /dispatch directory must be outside/,
    "spawnWorker must detect localGrantStamp drift under per-attempt lock and re-run effectiveGrants",
  );
  assert.equal(JSON.parse(fs.readFileSync(registryFile, "utf8"))["AGY-14"], undefined);

  // 3. Clean spawn succeeds with ZERO pin reads under per-attempt lock —
  // even when lock creation and beforeStart mutate attempt-dir/evidence mtimes.
  dropPoison();
  liveReadsOutsideLock = 0;
  liveReadsUnderLock = 0;
  retiredReadsUnderLock = 0;
  const spawned = await spawnWorker(request, {
    beforeStart() {
      assert.equal(fs.existsSync(attemptLock), true, "beforeStart must run under per-attempt lock");
      assert.equal(fs.existsSync(path.join(root, "launch.lock")), false, "spawnWorker must not take global launch.lock");
      write(path.join(path.dirname(request.pins.file), "spawn.json"), { ok: true });
      write(path.join(evidence, "note.txt"), "receipt\n");
    },
  });
  assert.equal(liveReadsOutsideLock, 1, "spawnWorker must read live peer pins once before per-attempt lock");
  assert.equal(liveReadsUnderLock, 0, "spawnWorker must NOT re-run workerGrants under per-attempt lock when local grants did not drift");
  assert.equal(retiredReadsUnderLock, 0, "spawnWorker must not re-read retired pins under per-attempt lock");
  assert.equal(await waitForExit(spawned.pid), true);
  const resumeFile = path.join(scratch, "resume-14.md");
  write(resumeFile, "Continue.\n");

  // 4. resumeWorker also runs read-only workerGrants before per-attempt lock when poisoned and lock is held.
  write(poisonFile, {
    worktree: path.join(scratch, "wt-poison-resume"),
    workerWritableRoots: [path.join(root, "dispatch")],
  });
  setRegistry({ "POISON-1": { issue: "POISON-1", attempt: 1 } });
  write(attemptLock, { pid: process.pid, startedAt: new Date().toISOString() });
  await assert.rejects(
    () => resumeWorker({ root, issue: "AGY-14", resumeFile }),
    /dispatch directory must be outside/,
    "resumeWorker must run read-only workerGrants before acquiring per-attempt lock",
  );
  assert.equal(fs.existsSync(attemptLock), true, "external attempt lock must stay untouched on resume refusal");
  fs.rmSync(attemptLock, { force: true });
  dropPoison();

  // 5. Clean resume succeeds with ZERO pin reads under per-attempt lock.
  liveReadsOutsideLock = 0;
  liveReadsUnderLock = 0;
  retiredReadsUnderLock = 0;
  const resumed = await resumeWorker({ root, issue: "AGY-14", resumeFile });
  assert.equal(liveReadsOutsideLock, 1, "resumeWorker must read live peer pins once before per-attempt lock");
  assert.equal(liveReadsUnderLock, 0, "resumeWorker must NOT re-run workerGrants under per-attempt lock when local grants did not drift");
  assert.equal(retiredReadsUnderLock, 0, "resumeWorker must not re-read retired pins under per-attempt lock");
  assert.equal(await waitForExit(resumed.pid), true);
});

test("worker-deaths confirmedLinearWrites handles Linear MCP writes across agy, Claude, and Codex", () => {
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

  // 2. Claude assistant/user events with new-set tools.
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

test("MONO-1119: agy-cli incremental log cursor reuses parsed state across appends, handles partial trailing lines, and resets on truncation", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cursor-1119-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "AGY-1119-mono-deliver-a1.jsonl");
  const transport = workerTransport("agy-cli");
  const entry = { issue: "AGY-1119", transport: "agy-cli", attempt: 1, thread_id: "cid-1119", log };

  fs.writeFileSync(log, [
    JSON.stringify({ event: "init", conversation_id: "cid-1119", init: { model: "gemini-4-neon-high" } }),
    JSON.stringify({ event: "step_update", step_update: { conversation_id: "cid-1119", step_index: 1, step_type: "tool", tool_name: "run_command", state: "ACTIVE", tool_info: { parameters: { CommandLine: "npm test" } } } }),
  ].join("\n") + "\n");

  // Running command + turnState share the cached incremental cursor on unchanged file.
  const cmd1 = transport.runningCommandState(entry);
  assert.equal(cmd1, "cid-1119:0:1:1");
  const origReadSync = fs.readSync;
  let bytesRead = 0;
  fs.readSync = (...args) => { const n = origReadSync.apply(fs, args); bytesRead += n; return n; };
  try {
    assert.equal(transport.turnState(entry), null);
    assert.ok(bytesRead <= 128, `unchanged cursor hit should only check boundaries (<=128B), read ${bytesRead}B`);
  } finally {
    fs.readSync = origReadSync;
  }

  // Partial trailing line (no newline yet) does not drop active command and completes once flushed.
  const doneStep = JSON.stringify({ event: "step_update", step_update: { conversation_id: "cid-1119", step_index: 1, step_type: "tool", tool_name: "run_command", state: "DONE" } });
  const splitAt = Math.floor(doneStep.length / 2);
  fs.appendFileSync(log, doneStep.slice(0, splitAt));
  assert.equal(transport.runningCommandState(entry), "cid-1119:0:1:1", "incomplete JSON line must not drop open command");
  fs.appendFileSync(log, doneStep.slice(splitAt) + "\n");
  assert.equal(transport.runningCommandState(entry), null, "completed appended step_update closes open command");

  // Appending final result without trailing newline is visible immediately and stays valid once newline arrives.
  const doneLine = JSON.stringify({ event: "result", result: { conversation_id: "cid-1119", status: "SUCCESS" } });
  fs.appendFileSync(log, doneLine);
  assert.equal(transport.turnState(entry)?.status, "completed");
  fs.appendFileSync(log, "\n");
  assert.equal(transport.turnState(entry)?.status, "completed");

  // Truncating/rewriting the log file resets the incremental cursor cleanly.
  fs.writeFileSync(log, JSON.stringify({ event: "init", conversation_id: "cid-1119", init: { model: "gemini-4-neon-high" } }) + "\n");
  assert.equal(transport.turnState(entry), null);
  assert.equal(transport.runningCommandState(entry), null);
});

test("MONO-1119 Astra #5: agy-cli detects middle-of-log overwrite (same-size mtime change and grown-file prefix hash mismatch)", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mid-1119-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "AGY-1119M-mono-deliver-a1.jsonl");
  const transport = workerTransport("agy-cli");
  const entry = { issue: "AGY-1119M", transport: "agy-cli", attempt: 1, thread_id: "cid-mid", log };

  const headLine = JSON.stringify({ event: "init", conversation_id: "cid-mid", init: { model: "gemini-4-neon-high" }, pad: "x".repeat(120) }) + "\n";
  const midActive = JSON.stringify({ event: "step_update", step_update: { conversation_id: "cid-mid", step_index: 7, step_type: "tool", tool_name: "run_command", state: "ACTIVE", tool_info: { parameters: { CommandLine: "sleep 10" } } } }) + "\n";
  const midDone = JSON.stringify({ event: "step_update", step_update: { conversation_id: "cid-mid", step_index: 7, step_type: "tool", tool_name: "run_command", state: "DONE  ", tool_info: { parameters: { CommandLine: "sleep 10" } } } }) + "\n";
  const tailLine = JSON.stringify({ event: "step_update", step_update: { conversation_id: "cid-mid", step_index: 9, step_type: "thought", state: "DONE" }, pad: "y".repeat(120) }) + "\n";
  assert.equal(Buffer.byteLength(midActive), Buffer.byteLength(midDone), "middle replacement keeps identical file size");

  fs.writeFileSync(log, headLine + midActive + tailLine);
  assert.equal(transport.runningCommandState(entry), "cid-mid:0:1:7");

  // 1. Same-size overwrite in the middle of the file (both head 64B and tail 64B untouched!): mtime change invalidates cache.
  const fd = fs.openSync(log, "r+");
  try {
    fs.writeSync(fd, Buffer.from(midDone), 0, Buffer.byteLength(midDone), Buffer.byteLength(headLine));
  } finally {
    fs.closeSync(fd);
  }
  const bumped = new Date(fs.statSync(log).mtimeMs + 5_000);
  fs.utimesSync(log, bumped, bumped);
  assert.equal(transport.runningCommandState(entry), null, "same-size middle overwrite must invalidate cursor and drop closed command");

  // 2. Overwrite middle back to ACTIVE AND append a new trailing line (file size grows -> prefix SHA-256 mismatch forces full rescan).
  const fd2 = fs.openSync(log, "r+");
  try {
    fs.writeSync(fd2, Buffer.from(midActive), 0, Buffer.byteLength(midActive), Buffer.byteLength(headLine));
  } finally {
    fs.closeSync(fd2);
  }
  fs.appendFileSync(log, JSON.stringify({ event: "step_update", step_update: { conversation_id: "cid-mid", step_index: 10, step_type: "thought", state: "DONE" } }) + "\n");
  assert.equal(transport.runningCommandState(entry), "cid-mid:0:1:7", "middle overwrite followed by append must fail prefix hash and rescan");
});

test("MONO-1119 load guard: growing 32 MiB agy log reads at most 8 KiB verification + appended tail per tick, and verifies once before terminal state", t => {
  const scratchBase = (() => {
    const preferred = path.join(monoHome(), "verify-wt");
    try { fs.mkdirSync(preferred, { recursive: true }); return preferred; }
    catch { return os.tmpdir(); }
  })();
  const dir = fs.mkdtempSync(path.join(scratchBase, "agy-32mb-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "AGY-32MB-mono-deliver-a1.jsonl");
  const transport = workerTransport("agy-cli");
  const entry = { issue: "AGY-32MB", transport: "agy-cli", attempt: 1, thread_id: "cid-32mb", log };

  // Build a 32 MiB log outside /tmp.
  const initLine = JSON.stringify({ event: "init", conversation_id: "cid-32mb", init: { model: "gemini-4-neon-high" } }) + "\n";
  const fillerLine = JSON.stringify({ event: "step_update", step_update: { conversation_id: "cid-32mb", step_index: 2, step_type: "thought", state: "DONE" }, pad: "p".repeat(1000) }) + "\n";
  const fillerChunk = fillerLine.repeat(64);
  const targetBytes = 32 * 1024 * 1024;
  const fd = fs.openSync(log, "w");
  try {
    let written = fs.writeSync(fd, initLine);
    const chunkBuf = Buffer.from(fillerChunk);
    while (written < targetBytes) {
      written += fs.writeSync(fd, chunkBuf);
    }
  } finally {
    fs.closeSync(fd);
  }
  const baseSize = fs.statSync(log).size;
  assert.ok(baseSize >= targetBytes, `expected >= 32 MiB log, got ${baseSize}`);

  // Cold scan initializes the incremental cursor.
  assert.equal(transport.runningCommandState(entry), null);
  assert.equal(transport.turnState(entry), null);

  // Append a new active command line and measure bytes read on the append tick.
  const appendedLine = JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "cid-32mb", step_index: 99, step_type: "tool", tool_name: "run_command", state: "ACTIVE",
      tool_info: { parameters: { CommandLine: "echo big" } },
    },
  }) + "\n";
  const appendedBytes = Buffer.byteLength(appendedLine);
  fs.appendFileSync(log, appendedLine);

  const origReadSync = fs.readSync;
  let bytesRead = 0;
  fs.readSync = (...args) => { const n = origReadSync.apply(fs, args); bytesRead += n; return n; };
  try {
    assert.equal(transport.runningCommandState(entry), "cid-32mb:0:1:99");
    assert.ok(
      bytesRead <= 8192 + appendedBytes,
      `append tick on 32 MiB log must read <= 8 KiB + new tail (${8192 + appendedBytes}B), read ${bytesRead}B`,
    );
    // Immediate unchanged turnState call reads 0 bytes.
    bytesRead = 0;
    assert.equal(transport.turnState(entry), null);
    assert.equal(bytesRead, 0, `unchanged tick must read 0B, read ${bytesRead}B`);

    // Terminal result triggers ONE full verification rescan before returning completed, then 0 bytes on repeat.
    const resultLine = JSON.stringify({ event: "result", result: { conversation_id: "cid-32mb", status: "SUCCESS" } }) + "\n";
    fs.appendFileSync(log, resultLine);
    bytesRead = 0;
    assert.equal(transport.turnState(entry)?.status, "completed");
    assert.ok(bytesRead >= baseSize, `terminal transition must run one full rescan (>= ${baseSize}B), read ${bytesRead}B`);

    bytesRead = 0;
    assert.equal(transport.turnState(entry)?.status, "completed");
    assert.equal(bytesRead, 0, `repeated terminal check on unchanged file must read 0B, read ${bytesRead}B`);
  } finally {
    fs.readSync = origReadSync;
  }
});

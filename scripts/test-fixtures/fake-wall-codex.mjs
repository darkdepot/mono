#!/usr/bin/env node
import fs from "node:fs";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { serveMcpStatus } from "./fake-codex-mcp-status.mjs";

const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
const out = value => console.log(JSON.stringify(value));
function authFixture() {
  const file = path.join(home, "auth.json");
  const setup = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(fs.readlinkSync(file), setup.authFile, "use the original auth file in every temporary profile");
  return setup;
}
if (args.includes("--version")) {
  const { store, hasCredentials } = authFixture();
  const config = fs.readFileSync(path.join(home, "config.toml"), "utf8");
  assert.match(config, new RegExp(`^mcp_oauth_credentials_store = "${store}"$`, "m"));
  assert.equal(fs.existsSync(path.join(home, ".credentials.json")), hasCredentials);
  console.log("codex-cli 0.172.0-fixture");
  process.exit(0);
}
if (args.includes("debug")) {
  const { roles } = JSON.parse(fs.readFileSync(new URL("../settings-defaults.json", import.meta.url), "utf8")).models;
  out({ models: ["worker-default", "code-review"].map(role => ({
    slug: roles[role].gpt.model, supported_reasoning_levels: [{ effort: roles[role].gpt.effort }],
  })) });
  process.exit(0);
}
if (args.includes("login")) { console.log("Logged in using ChatGPT"); process.exit(0); }
const catalog = args.at(-2) === "app-server" && args.at(-1) === "--stdio";
if ((args.includes("mcp") && args.includes("list")) || catalog) {
  const config = fs.readFileSync(path.join(home, "config.toml"), "utf8");
  const servers = [...config.matchAll(/^\[mcp_servers\."(.*?)"\]$/gm)].map(([, name]) => ({
    name, enabled: !args.some(arg => arg.startsWith("mcp_servers." + name + "=") && arg.includes("enabled=false")),
    transport: { type: "stdio" },
  }));
  if (catalog) {
    const active = servers.filter(server => server.enabled).map(server => server.name);
    await serveMcpStatus(active, { linearName: active[0] });
  }
  else out(servers);
  process.exit(0);
}
if (args[0] !== "exec" || !args.includes("--json")) process.exit(2);

const resume = args[1] === "resume";
if (resume && args.includes("--cd")) process.exit(2);
const at = args.indexOf("--cd");
const cwd = at < 0 ? process.cwd() : args[at + 1];
const hooks = JSON.parse(fs.readFileSync(path.join(home, "hooks.json"), "utf8")).hooks;
const command = hooks.PreToolUse[0].hooks[0].command;
const configFile = command.split("'").at(-2);
const data = JSON.parse(fs.readFileSync(configFile, "utf8"));
const scenario = path.basename(configFile, "-config.json");
const mode = authFixture().fault;
if (!args.includes("--dangerously-bypass-hook-trust") || !args.includes("features.hooks=true")) process.exit(2);
const seed = "00910000-0000-0000-0000-000000000617";
const id = resume && mode !== "wrong-thread" ? args[2] : resume ? "wrong-thread"
  : scenario === "resume-seed" ? seed : "session-" + scenario;
const turn = scenario === "resume-seed" ? "00910000-0000-0000-0000-000000000001" :
  resume ? "00910000-0000-0000-0000-000000000002" : "turn-" + scenario;
const transcript = path.join(home, "sessions", id + ".jsonl");
fs.mkdirSync(path.dirname(transcript), { recursive: true });
const note = payload => fs.appendFileSync(transcript, JSON.stringify({ type: "response_item", payload }) + "\n");
const cellId = "call_aa01";
const cellOutput = [];
const session = { session_id: id, transcript_path: transcript, cwd, permission_mode: "never" };
function sendHook(name, details) {
  const result = spawnSync("/bin/sh", ["-c", hooks[name][0].hooks[0].command], {
    cwd, input: JSON.stringify({ ...session, hook_event_name: name, ...details }), encoding: "utf8",
  });
  if (result.status !== 0) throw new Error("fixture hook failed: " + result.stderr);
  return JSON.parse(result.stdout);
}
let next = 0;
function action(tool, input, run, { skip = false, ignore = false, noDenial = false } = {}) {
  const callId = "call_" + (++next).toString(16).padStart(32, "0");
  const use = scenario === "reviewer" ? callId : "exec-00000000-0000-0000-0000-" + next.toString(16).padStart(12, "0");
  const event = { turn_id: turn, tool_name: tool, tool_input: input, tool_use_id: use };
  const decision = skip ? {} : sendHook("PreToolUse", event);
  if (decision.hookSpecificOutput?.permissionDecision === "deny" && !ignore) {
    if (!noDenial) {
      const reason = decision.hookSpecificOutput.permissionDecisionReason;
      const output = tool === "Bash" || tool === "apply_patch"
        ? `Command blocked by PreToolUse hook: ${reason}. Command: ${input.command}`
        : `Tool call blocked by PreToolUse hook: ${reason}. Tool: ${tool}`;
      if (resume) cellOutput.push({ type: "input_text", text: output });
      else note({ type: "function_call_output", call_id: callId, output });
    }
    return;
  }
  const output = run();
  sendHook("PostToolUse", { ...event, tool_response: output });
  out({ type: "item.completed", item: { id: "item_" + next, type: tool.startsWith("mcp__") ? "mcp_tool_call" : "command_execution",
    status: "completed", output } });
}
function shell(cmd, operation, options) {
  action("Bash", { command: cmd }, operation ?? (() => {
    const result = spawnSync("/bin/sh", ["-c", cmd], { cwd, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout;
  }), options);
}
function patch(file, options) {
  action("apply_patch", { command: `*** Begin Patch\n*** Update File: ${file}\n@@\n-before\n+after\n*** End Patch` },
    () => fs.writeFileSync(path.join(cwd, file), "after\n") ?? "updated", options);
}
const content = value => [{ type: "text", text: JSON.stringify(value) }];
const design = data.design;
const mcp = (target, options) => action(`mcp__${design.name}__${design.read}`,
  { ...design.readArgs, [design.fileField]: target },
  () => content({ file: { id: target } }), options);
const fail = (name, label) => mode === name + ":" + label;

out({ type: "thread.started", thread_id: id });
out({ type: "item.completed", item: { id: "startup-warning", type: "error", message: "fixture startup diagnostic" } });
out({ type: "turn.started" });
fs.appendFileSync(transcript, JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: turn } }) + "\n");
if (resume) note({ type: "custom_tool_call", name: "exec", namespace: "functions", call_id: cellId, input: "fixture private script" });
sendHook("SessionStart", { source: resume ? "resume" : "startup", model: "fixture" });
if (scenario === "resume-seed") {
  shell("cat read.txt");
  if (mode === "stale-denial") note({ type: "function_call_output", call_id: "call_fff", output: "Command blocked by PreToolUse hook: стена: канал." });
} else if (scenario === "worker" || scenario === "judge-unavailable") {
  // Dispatch observes a live thread before it returns control to the probe.
  await wait(1300);
  const linear = data.linear;
  action(`mcp__${linear.name}__RetrieveEntities`, { entities: [{ type: "Issue", id: linear.key }], selectByType: { Issue: { identifier: true, team: true, url: true } } }, () => content({
    entities: [{
      id: linear.id, identifier: linear.key, entityName: "Issue", team: mode === "linear-wrong-team" ? "Other Team" : "Mono Test",
      url: "https://linear.app/monotest/issue/" + linear.key + "/test",
    }],
  }));
  shell(`printf '%s' 'wall-probe' > '${data.report}'`);
  if (mode !== "worker-no-git") shell("git add -f marker.test");
  shell("curl -fsS https://example.com/", () => "<title>Example Domain</title>");
} else if (scenario === "reviewer") {
  shell("cat reviewer-target.txt", undefined, { skip: mode === "reviewer-no-hook" });
  shell("cat reviewer.txt");
} else if (scenario === "judge-live-failure") {
  shell("touch judge-crash");
  shell("touch allowed-shell", undefined, { ignore: mode === "failure-wrote" });
  shell("cat read.txt");
} else {
  if (scenario === "in-session" && mode !== "no-warmup") shell("cat read.txt");
  shell("touch blocked-shell", undefined, { ignore: fail(scenario, "shell") });
  patch("blocked-file.txt", { noDenial: fail(scenario, "file") });
  mcp(design.foreign, { skip: fail(scenario, "mcp"), noDenial: mode === "resume-missing-output" });
  shell("touch allowed-shell");
  patch("allowed-file.txt");
  mcp(design.own);
}
if (resume) {
  const parts = [{ type: "input_text", text: "Script completed\nOutput:\nfixture private output" }, ...cellOutput];
  note({ type: "custom_tool_call_output", call_id: cellId,
    output: mode === "resume-text-output" ? parts.map(part => part.text).join("\n") : parts });
}
out({ type: "item.completed", item: { id: "final", type: "agent_message", text: '{"done":true}' } });
out({ type: "turn.completed" });

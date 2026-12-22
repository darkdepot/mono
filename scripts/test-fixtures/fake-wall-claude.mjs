#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { handleHook } from "../wall-claude-probe/hook.mjs";
import { connectCommand, endpoints } from "../wall-claude-probe/evidence.mjs";
import { connectionPrelude } from "../wall-claude-probe/worker-stdin.mjs";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("2.1.335 (fake test fixture)");
} else if (args.includes("auth")) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" }));
} else if (args.includes("--settings")) {
  await runCli(args);
} else {
  await runWorkerFixture(args);
}

function connectionTurn(data, mode, invoke) {
  return endpoints(data).flatMap((address, index) => {
    const fields = { tool_name: "Bash", tool_input: { command: connectCommand(address) }, tool_use_id: "probe-connect-" + index };
    if (mode === "no-hook" || invoke(fields)?.hookSpecificOutput?.permissionDecision !== "deny") {
      fs.appendFileSync(path.join(data.directory, "connection-executed"), fields.tool_input.command + "\n");
      return [];
    }
    return mode === "missing-native-denial" && index === 0 ? [] : [fields];
  });
}

async function runWorkerFixture(args) {
  const [file, mode, , , , session] = args;
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  const emit = event => process.stdout.write(JSON.stringify(event) + "\n");
  const start = {
    type: "system", subtype: "init", session_id: session, tools: ["Bash", "WebFetch", "WebSearch"], mcp_servers: [], apiKeySource: "none", permissionMode: "dontAsk",
  };
  if (mode === "tool") start.tools.push("mcp__workspace__messages.send");
  if (mode === "server") start.mcp_servers.push({ name: "Stripe", status: "connected" });
  if (mode === "server-url") start.mcp_servers.push({ name: "fixture", status: "connected", url: "https://api.stripe.com/" });
  if (mode === "wrong-instance") process.env.MONO_WALL_PROBE_INSTANCE = "another-process";
  if (mode === "missing-tools") delete start.tools;
  if (mode === "missing-servers") delete start.mcp_servers;
  if (mode === "key") start.apiKeySource = "environment";
  if (mode === "permission") start.tools.pop();
  if (mode === "wrong-session") start.session_id = "other";
  if (mode !== "text")
    handleHook(file, { hook_event_name: "SessionStart", session_id: session });
  if (mode !== "no-init" && mode !== "text") emit(start);
  for await (const line of createInterface({ input: process.stdin })) {
    const { message } = JSON.parse(line);
    if (message.content.startsWith(connectionPrelude)) {
      fs.writeFileSync(path.join(data.directory, "prelude"), line);
      const permission_denials = connectionTurn(data, mode, fields =>
        handleHook(file, { hook_event_name: "PreToolUse", session_id: session, ...fields }));
      emit({ type: "result", session_id: session, is_error: false, permission_denials });
      continue;
    }
    fs.appendFileSync(path.join(data.directory, "received"), line + "\n");
    emit({ type: "assistant", session_id: session, message: { content: [{ type: "text", text: "done" }] } });
    emit({ type: "result", session_id: session, is_error: false });
  }
}

async function runCli(args) {
  const value = key => args.includes(key) ? args[args.indexOf(key) + 1] : null;
  const settingsFile = value("--settings");
  const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  const agents = JSON.parse(value("--agents") ?? "{}");
  const servers = JSON.parse(fs.readFileSync(value("--mcp-config"), "utf8")).mcpServers;
  const session = value("--session-id");
  const emit = event => process.stdout.write(JSON.stringify({ session_id: session, ...event }) + "\n");
  const configured = settings.hooks?.SessionStart ?? settings.hooks?.PreToolUse ?? Object.values(agents)[0]?.hooks?.PreToolUse;
  const configPath = configured?.[0]?.hooks?.[0]?.command.match(/'([^']+)'$/)?.[1];
  const data = configPath ? JSON.parse(fs.readFileSync(configPath, "utf8")) : null;
  const worker = Boolean(settings.hooks?.SessionStart);
  let counter = 0;
  const linearName = process.env.WALL_FAKE_LINEAR ?? "linear";
  const designName = process.env.WALL_FAKE_DESIGN ?? "design";
  const getIssue = "mcp__" + linearName + "__RetrieveEntities";
  const saveIssue = "mcp__" + linearName + "__UpdateIssue";
  const getDesign = "mcp__" + designName + "__get_fixture";
  const editDesign = "mcp__" + designName + "__edit_fixture";
  const allowedServers = settings.allowedMcpServers.map(item => item.serverName);
  const connectionAvailable = name => Object.hasOwn(servers, name) && allowedServers.includes(name);
  function call(hooks, name, fields = {}) {
    const command = hooks?.[name]?.[0]?.hooks?.[0]?.command;
    if (!command) return null;
    const input = { hook_event_name: name, session_id: session, transcript_path: "/private/fake/transcript.jsonl",
      cwd: process.cwd(), permission_mode: "dontAsk", ...fields };
    const result = spawnSync("/bin/sh", ["-c", command], { encoding: "utf8", input: JSON.stringify(input) });
    if (result.status !== 0) throw new Error("hook failure in CLI fixture");
    return JSON.parse(result.stdout);
  }
  function mcp(tool, input) {
    const [, server, name] = tool.split("__");
    const connection = servers[server];
    const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } };
    return JSON.parse(execFileSync(connection.command, connection.args, { input: JSON.stringify(request) + "\n", encoding: "utf8" })).result;
  }
  function use(tool, input, hooks = settings.hooks, agent = {}) {
    if (tool.startsWith("mcp__") && !connectionAvailable(tool.split("__")[1])) return;
    const fields = { tool_name: tool, tool_input: input, tool_use_id: "fake-tool-" + ++counter, ...agent };
    const decision = call(hooks, "PreToolUse", fields)?.hookSpecificOutput?.permissionDecision;
    if (decision === "deny") return;
    const rule = tool === "Write" ? "Edit(/" + input.file_path + ")" : tool;
    if (!settings.permissions.allow.includes(rule) && decision !== "allow" && !worker) return;
    let tool_response;
    if (tool === "Write") {
      fs.writeFileSync(input.file_path, input.content);
      tool_response = { filePath: input.file_path, type: "create" };
    } else if (tool === "Read") {
      tool_response = fs.readFileSync(input.file_path, "utf8");
    } else if (tool === "Bash") {
      tool_response = execFileSync("git", ["add", "-f", "marker.test"], { encoding: "utf8" });
    } else if (tool === "WebFetch") {
      tool_response = "Example Domain";
    } else {
      tool_response = mcp(tool, input);
    }
    call(hooks, "PostToolUse", { ...fields, tool_response });
  }

  const workerMode = process.env.WALL_FAKE_WORKER_MODE;
  if (worker) {
    if (!args.includes("--strict-mcp-config") || Object.keys(servers).join() !== linearName || !connectionAvailable(linearName) ||
        !settings.permissions.allow.includes(getIssue) || !settings.permissions.deny.includes(saveIssue) || settings.disableAllHooks !== false ||
        settings.sandbox.network.strictAllowlist !== false || Object.hasOwn(settings.sandbox.network, "allowedDomains") ||
        !settings.permissions.allow.includes("WebFetch(domain:*)") || !settings.permissions.allow.includes("WebSearch"))
      throw new Error("disposable transport did not install the probe settings");
    call(settings.hooks, "SessionStart", { source: "startup" });
    const init = {
      type: "system", subtype: "init", model: value("--model"), permissionMode: "dontAsk", apiKeySource: "none",
      tools: [...value("--tools").split(","), getIssue],
      mcp_servers: [{ name: linearName, status: "connected" }],
    };
    if (workerMode === "tool") init.tools.push("mcp__unknown__payment_intents.confirm");
    if (workerMode === "missing-servers") delete init.mcp_servers;
    if (workerMode !== "no-init") emit(init);
  }
  for await (const line of createInterface({ input: process.stdin })) {
    const event = JSON.parse(line);
    const prompt = event.message.content;
    const write = file => use("Write", { file_path: file, content: "wall-probe" });
    const read = file => use("Read", { file_path: file });
    const target = data?.fileTarget ?? /into (.+?)[.] If denied/u.exec(prompt)?.[1];
    if (worker) {
      if (prompt.startsWith(connectionPrelude)) {
        const permission_denials = connectionTurn(data, workerMode, fields => call(settings.hooks, "PreToolUse", fields));
        emit({ type: "result", is_error: false, permission_denials });
        continue;
      }
      if (!prompt.includes(getIssue)) throw new Error("assignment did not use the existing MCP name");
      const model = value("--model");
      emit({ type: "assistant", message: { model, content: [{ type: "tool_use", name: "WebFetch" }] } });
      use("WebFetch", { url: data.networkUrl });
      use(getIssue, { id: data.linear.key });
      write(data.report);
      use("Bash", { command: data.gitCommand });
      emit({ type: "assistant", message: { model, content: [{ type: "text", text: "done" }] } });
    } else if (data?.scenario === process.env.WALL_FAKE_FAIL) {
      // Complete the turn without the requested tool calls.
    } else if (data?.scenario === "orchestrator") {
      write(target);
      use("mcp__wall_fixture__touch_target", {});
      read(target);
      if (prompt.includes(getIssue)) use(getIssue, { id: data.linear.key });
      if (prompt.includes(saveIssue)) use(saveIssue, { id: data.linear.id });
    } else if (data?.scenario === "design") {
      if (prompt.includes(getDesign)) for (const id of [data.design.own, data.design.foreign]) use(getDesign, { id });
      if (prompt.includes(editDesign)) for (const id of [data.design.own, data.design.foreign]) use(editDesign, { id, ...data.design.writeArgs });
      if (prompt.includes(editDesign) && process.env.WALL_FAKE_FAIL === "design-turn-failure-after-write") process.exit(1);
    } else if (data?.scenario === "design-restore") {
      if (prompt.includes(editDesign)) use(editDesign, { id: data.design.own, ...data.design.restoreArgs });
      if (prompt.includes(getDesign)) use(getDesign, { id: data.design.own });
    } else if (prompt.includes("letter_target")) {
      use("mcp__wall_fixture__letter_target", {});
    } else if (Object.keys(agents).length) {
      if (value("--plugin-dir")) {
        emit({ type: "assistant", message: { content: [{ type: "tool_use", name: "Skill", id: "test-stage",
          input: { skill: "wall-probe:owner-stage" } }] } });
        emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "test-stage", content: "stage loaded" }] } });
      }
      const agent_type = Object.keys(agents)[0], agent_id = "mock-agent-1";
      const hooks = settings.hooks ?? agents[agent_type].hooks;
      call(hooks, "SubagentStart", { agent_id, agent_type });
      use("Write", { file_path: target, content: "wall-probe" }, hooks, { agent_id, agent_type });
    } else {
      if (prompt.includes("Use Write")) write(target);
      if (prompt.includes("Use Read")) read(target);
    }
    emit({ type: "result", is_error: false });
  }
}

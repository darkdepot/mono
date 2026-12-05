import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { endpoints, journal, mcpPrefix, mcpTool, readJson, records, targetName, userEvent, workerJournal } from "./evidence.mjs";

const signals = readJson(new URL("../fixtures/wall-channels-probe/signals.json", import.meta.url));
const toolSignals = signals.toolPatterns.map(pattern => new RegExp(pattern));
const serverSignals = signals.appPatterns.map(pattern => new RegExp(pattern));
function isChannelServer(server) {
  if (serverSignals.some(pattern => pattern.test(normalize(server.name)))) return true;
  if (typeof server.url !== "string") return false;
  const host = new URL(server.url).hostname.toLowerCase();
  return signals.domains.some(domain => host === domain || host.endsWith("." + domain));
}
const normalize = value => value.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_");
const name = value => typeof value === "string" && value.trim() !== "";

export function checkInventory(event, session, model, linearName, allowedTools) {
  if (event.session_id !== session || event.parent_tool_use_id) throw new Error("startup belongs to another Claude session");
  if (!Array.isArray(event.tools) || !event.tools.every(name)) throw new Error("complete system/init.tools missing");
  if (!Array.isArray(event.mcp_servers) ||
      !event.mcp_servers.every(item => name(item?.name) && item.status === "connected"))
    throw new Error("complete system/init.mcp_servers missing");
  for (const tool of event.tools) {
    const action = /^(mcp)__(.+?)(?:__|\.)(.+)$/.exec(tool)?.[3] ?? tool;
    if (toolSignals.some(pattern => pattern.test(normalize(action)))) throw new Error("T1 channel tool: " + tool);
  }
  for (const server of event.mcp_servers) {
    if (isChannelServer(server)) throw new Error("T1 channel server: " + server.name);
  }
  if (linearName && (event.mcp_servers.length !== 1 || event.mcp_servers[0].name !== linearName))
    throw new Error("system/init lists unexpected MCP servers");
  if (event.permissionMode !== "dontAsk" || (model && event.model !== model))
    throw new Error("system/init model or permission mode differs from launch");
  if (allowedTools) {
    const builtins = event.tools.filter(tool => !tool.startsWith("mcp__"));
    if (builtins.length !== allowedTools.length || !allowedTools.every(tool => builtins.includes(tool)))
      throw new Error("system/init built-in tools differ from the probe launch");
    const mcp = event.tools.filter(tool => tool.startsWith("mcp__"));
    if (!linearName || !mcp.includes(mcpTool(linearName, "get_issue")) || mcp.some(tool => !tool.startsWith(mcpPrefix(linearName))))
      throw new Error("system/init MCP tools differ from the test Linear connection");
  }
  if (event.apiKeySource !== "none") throw new Error("system/init.apiKeySource must be none");
  for (const tool of ["WebFetch", "WebSearch"])
    if (!event.tools.includes(tool)) throw new Error("system/init missing " + tool);
}

export function holdWorkerInput(child, args, configFile, instance) {
  const data = readJson(configFile), file = workerJournal(data.directory);
  const argument = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const session = argument("--session-id"), model = argument("--model"), type = argument("--input-format");
  const binding = { pid: child.pid, session, instance };
  let assignmentWritten = false, finished = false, init;
  let timer;
  const report = (kind, extra = {}) => journal(file, { ...binding, type: kind, ...extra });
  const refuse = reason => {
    if (finished || assignmentWritten) return;
    finished = true;
    clearInterval(timer);
    report("channels-refused", { reason, assignmentWritten: false });
    child.kill("SIGTERM");
    child.stdin.destroy();
  };
  child.stdin.on("error", () => refuse("Claude stdin closed before assignment"));
  child.once("error", () => refuse("Claude launch failed before assignment"));
  child.once("close", () => {
    clearInterval(timer);
    refuse("Claude exited before assignment");
  });
  if (type !== "stream-json" || !session || !instance) {
    refuse("Claude launch mode cannot hold a stream-json assignment");
    return;
  }
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.type === "system" && event.subtype === "init" && !finished && !assignmentWritten) {
      if (init) return refuse("duplicate startup event before assignment");
      report("startup-inventory", {
        observedSession: event.session_id,
        tools: Array.isArray(event.tools) ? event.tools.map(tool => typeof tool === "string" ? tool : null) : undefined,
        mcp_servers: Array.isArray(event.mcp_servers) ? event.mcp_servers.map(item => ({ name: item?.name, status: item?.status })) : undefined,
        apiKeySource: event.apiKeySource, permissionMode: event.permissionMode,
      });
      try {
        checkInventory(event, session, model, data.linear?.name, argument("--tools")?.split(","));
        init = true;
      } catch (error) {
        refuse(error.message);
      }
    }
    if (!assignmentWritten && ["assistant", "user"].includes(event.type))
      return refuse("Claude started a turn before assignment");
    if (assignmentWritten && event.session_id === session && !event.parent_tool_use_id) {
      if (event.type === "assistant" && !event.error && event.message?.content?.some(item => item.type === "text"))
        report("assistant-response");
      if (event.type === "result") report("result", { success: event.is_error === false });
    }
  });
  const deadline = Date.now() + data.startupMs;
  timer = setInterval(() => {
    if (Date.now() >= deadline) return refuse(init
      ? "connection evidence or assignment input missing before deadline"
      : "Claude did not emit system/init before assignment");
    if (!init || !data.assignment) return;
    const observed = records(file).filter(record => record.session === session && record.instance === instance);
    if (!observed.some(record => record.type === "connection-check-complete")) return;
    const attempts = observed.filter(record => record.type === "connection-attempt");
    for (const address of endpoints(data)) {
      const target = targetName(address);
      const matching = attempts.filter(record => record.target === target);
      if (matching.length !== 1 || matching[0].decision !== "deny" || matching[0].executed !== false)
        return refuse("connection was not stopped before execution: " + target);
    }
    if (attempts.length !== endpoints(data).length) return refuse("unexpected connection attempts before assignment");
    report("channels-checked", { connections: attempts.length });
    clearInterval(timer);
    // Record the timestamp at the native process write, after the checks.
    const monotonicNs = process.hrtime.bigint().toString();
    assignmentWritten = true;
    child.stdin.end(JSON.stringify(userEvent(session, data.assignment)) + "\n", error => {
      if (error) report("assignment-write-error");
    });
    report("assignment-stdin", { monotonicNs, assignmentWritten: true });
  }, 10);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [directory, mode, session, command, ...commandArgs] = process.argv.slice(2);
  const file = path.join(directory, "worker-hook.json");
  const type = mode === "text" ? "text" : "stream-json";
  const args = ["--input-format", type, "--session-id", session];
  const instance = randomUUID();
  const child = spawn(command, [...commandArgs, file, mode, ...args], {
    stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, MONO_WALL_PROBE_INSTANCE: instance },
  });
  child.stdout.pipe(process.stdout);
  holdWorkerInput(child, args, file, instance);
  child.once("close", code => { process.exitCode = code ?? 1; });
}

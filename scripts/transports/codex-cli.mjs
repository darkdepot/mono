import fs from "node:fs";
import path from "node:path";
import { reviewEnvironment } from "../model-environment.mjs";
import { zeroUsage, addUsage, finalizeUsage } from "../token-usage.mjs";
import { readJsonLines } from "./journal.mjs";
import { LINEAR_APP_WRITE_TOOLS, readCodexMcpServers, resolveLinearPath } from "./codex-linear.mjs";
import { codexMcpStatus } from "./codex-mcp-status.mjs";
import { isMcpServerName, pinToolAddress, toolUrlDigest } from "../settings.mjs";
import { readCodexModelCatalog } from "../codex-review-tools.mjs";
import { atomicJson } from "../runtime.mjs";

// Attempts from before MCP pins keep the defaults they could run with.
const LEGACY_MCP_SERVERS = ["linear", "context7", "exa", "figma", "wonder", "paper", "node_repl", "codex_app"];

const unavailable = reason => `unavailable: ${reason}`;

function environment(route, source = process.env) {
  const env = { ...source };
  delete env.MONO_ATTEMPT; delete env.MONO_CODEX_PROBE_BIN;
  if (route?.credentialEnv || route?.provider.endpoint) {
    for (const key of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY']) delete env[key];
    const credential = route.credentialEnv ? { [route.credentialEnv]: source[route.credentialEnv] } : {};
    Object.assign(env, reviewEnvironment(route, credential));
  }
  return env;
}

function issueKeysIn(value, issue) {
  const prefix = issue.slice(0, issue.lastIndexOf("-"));
  const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `(^|[^A-Z0-9])(${escapedPrefix}-[1-9][0-9]*)(?![A-Z0-9])`,
    "g"
  );
  return new Set([...String(value).matchAll(pattern)].map((match) => match[2]));
}

function stringsIn(value, collected = []) {
  if (typeof value === "string") collected.push(value);
  else if (Array.isArray(value)) for (const item of value) stringsIn(item, collected);
  else if (value && typeof value === "object") {
    for (const item of Object.values(value)) stringsIn(item, collected);
  }
  return collected;
}

function isReadEvent(event) {
  const item = event?.item ?? event;
  const readIdentifiers = [item?.type, item?.name, item?.tool_name, item?.tool].map((value) =>
    String(value || "").replace(/[.-]/g, "_")
  );
  if (readIdentifiers.some((value) => /^(?:read|read_file|file_read|readfile)$/i.test(value))) {
    return true;
  }
  if (item?.type !== "command_execution") return false;
  return /(?:^|[^A-Za-z0-9_-])(?:cat|head|tail|sed|rg|grep)(?:\s|$)/.test(
    String(item.command || "")
  );
}

function readInputs(event) {
  const item = event?.item ?? event;
  if (item?.type === "command_execution") return [String(item.command || "")];
  return stringsIn(item?.arguments ?? item?.input ?? item);
}

function startIdentity(event) {
  if (event.type !== "thread.started" || typeof event.thread_id !== "string" || !event.thread_id) return null;
  return { thread_id: event.thread_id };
}

// The worker writes its own Issue comments and statuses through Linear. approval_policy=never rejects tools that need
// approval, so exactly these write tools are pre-approved (MONO-449 probe). MONO-509: the path is resolved before the
// attempt is registered and kept in the entry (linearPath). mcp: the user's logged-in `linear` server gets the grants
// and built-in ChatGPT apps are disabled, so the model cannot pick the app connector the grants do not cover (MONO-460).
// app: no usable server, so apps stay on and only the Linear app's save_comment and save_issue are approved, as one
// inline table (a dotted key splits the quoted tool name); the app's other tools keep asking (auto), even under an
// approving apps._default. No mcp_servers.linear grant keys, which would break config parsing without the server; an
// existing server is turned off so the model cannot pick it.
export const LINEAR_WRITE_TOOLS = Object.freeze(["save_comment", "save_issue"]);

export function linearArgs(linearPath) {
  if (linearPath?.kind === "app") {
    const tools = LINEAR_APP_WRITE_TOOLS.map(tool => `${JSON.stringify(tool)}={approval_mode="approve"}`).join(",");
    return ["-c", `apps.${linearPath.connectorId}.default_tools_approval_mode="auto"`, "-c", `apps.${linearPath.connectorId}.tools={${tools}}`,
      ...(linearPath.mcpServerPresent ? ["-c", "mcp_servers.linear.enabled=false"] : [])];
  }
  return ["--disable", "apps", ...LINEAR_WRITE_TOOLS.flatMap(tool => ["-c", `mcp_servers.linear.tools.${tool}.approval_mode="approve"`])];
}

function workerFlags(entry, roots) {
  const model = entry.model_launch.model_parameter, effort = entry.model_launch.effort_parameter;
  const linear = linearArgs(entry.linearPath), disable = linear[0] === "--disable" ? linear.splice(0, 2) : [];
  return [...disable, "-c", `model=${JSON.stringify(model)}`, "-c", `model_reasoning_effort=${JSON.stringify(effort)}`,
    "-c", 'sandbox_mode="workspace-write"', "-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`,
    "-c", `sandbox_workspace_write.network_access=${entry.network_access === true}`, ...linear];
}

function invocation(entry, { reportsDir, roots, prompt, resume, flags = workerFlags(entry, roots) }) {
  const threadId = resume && entry.thread_id;
  const args = threadId ? ["exec", "resume", threadId, "--json"] : ["exec", "--json", "--cd", entry.worktree];
  if (!threadId) args.push("--add-dir", reportsDir);
  args.push(...flags, prompt);
  return { command: "codex", args };
}

const REQUIRED_LINEAR_TOOLS = ["get_issue", "list_comments", ...LINEAR_WRITE_TOOLS];

export function codexToolUrls(tools, { cwd, env = process.env, bin = env.MONO_CODEX_PROBE_BIN || "codex" }) {
  const servers = readCodexMcpServers({ bin, env, cwd });
  return tools.map(tool => pinServerAddress(tool, servers));
}

export function sharedToolUrls(tools, context, transport) {
  try { return codexToolUrls(tools, context); }
  catch (error) {
    if (transport !== "claude-cli") throw error;
    return tools.map(pinToolAddress);
  }
}

export function codexFoundTools(tools, { cwd, env = process.env }) {
  const servers = readCodexMcpServers({ cwd, env, bin: env.MONO_CODEX_PROBE_BIN || "codex" });
  return foundTools(tools, servers).map(tool => tool.name);
}

function foundTools(tools, servers) {
  return tools.filter(tool => tool.command || servers.some(server => server.enabled && server.name === tool.name &&
    matchesToolAddress(tool, server.transport)));
}

function pinServerAddress(tool, servers) {
  if (tool.command || tool.url || tool.urlDigest) return pinToolAddress(tool);
  const transport = servers.find(server => server.name === tool.name)?.transport;
  return transport?.type === "streamable_http" ? pinToolAddress({ ...tool, url: transport.url }) : tool;
}

function matchesToolAddress(tool, transport) {
  if (tool.urlDigest !== undefined)
    return typeof transport?.url === "string" && toolUrlDigest(transport.url) === tool.urlDigest;
  return tool.url === undefined || transport?.url === tool.url;
}

function workerCatalog(model, file, probe) {
  let catalog = readCodexModelCatalog(probe);
  if (!catalog.models.some(row => row.slug === model)) catalog = readCodexModelCatalog({ ...probe, bundled: false });
  if (!catalog.models.some(row => row.slug === model)) throw new Error(`Codex model ${model} has no catalog entry for disabling the built-in node_repl`);
  for (const row of catalog.models) row.node_repl_disabled = true;
  atomicJson(file, catalog);
  return `model_catalog_json=${JSON.stringify(file)}`;
}

async function prepareInvocation(entry, options, env, bin = process.env.MONO_CODEX_PROBE_BIN || "codex") {
  const probe = { bin, env, cwd: entry.worktree };
  const servers = readCodexMcpServers(probe);
  const toolAdditions = entry.toolAdditions?.map(tool => pinServerAddress(tool, servers));
  const tools = entry.tools && [...entry.tools, ...(toolAdditions ?? [])];
  const found = tools && foundTools(tools, servers);
  const mcpServers = found?.map(tool => tool.name) ?? entry.mcpServers ??
    (options.resume ? LEGACY_MCP_SERVERS : null);
  const missingMcpServers = tools?.filter(tool => !found.includes(tool)).map(tool => tool.name) ?? [];
  if (!Array.isArray(mcpServers) || !mcpServers.every(isMcpServerName))
    throw new Error("invalid Codex MCP allowlist pin");
  if (!mcpServers.includes("linear"))
    throw new Error("linear-unavailable: the linear MCP server is missing, disabled or does not match its pinned URL");
  const allowed = new Set(mcpServers);
  const disabled = new Map();
  for (const { name, enabled, transport } of servers) {
    if (allowed.has(name)) continue;
    if (!isMcpServerName(name)) throw new Error(`codex mcp list reported an invalid server name: ${JSON.stringify(name)}`);
    const type = transport?.type;
    if (type !== "stdio" && type !== "streamable_http")
      throw new Error(`Codex MCP server ${name} has unsupported transport ${JSON.stringify(type) ?? "(missing)"}`);
    if (enabled) disabled.set(name, disabledServer(type));
  }
  const recorded = options.resume ? entry.linearPath ?? { kind: "mcp" } : null;
  const linearPath = resolveLinearPath({ ...probe, servers, recorded, mcpOnly: Boolean(tools) });
  const flags = workerFlags({ ...entry, linearPath }, options.roots);
  if (tools) flags.push("--disable", "plugins", "-c", workerCatalog(entry.model_launch.model_parameter, options.catalogFile, probe));
  for (const { name, command, args } of found ?? []) {
    if (command) flags.push("-c", `mcp_servers.${name}={command=${JSON.stringify(command)},args=${JSON.stringify(args)},default_tools_approval_mode="approve",startup_timeout_sec=120}`);
  }
  for (const [name, config] of disabled) flags.push("-c", `mcp_servers.${name}=${config}`);
  const effective = readCodexMcpServers({ ...probe, flags }).filter(server => server.enabled);
  const remaining = effective.find(server => !allowed.has(server.name));
  if (remaining) throw new Error(`Codex MCP server ${JSON.stringify(remaining.name)} is still enabled after launch overrides`);
  const omitted = tools && mcpServers.find(name => !effective.some(server => server.name === name));
  if (omitted) throw new Error(`Codex MCP server ${omitted} is missing after launch overrides`);
  for (const tool of found ?? []) {
    const { transport } = effective.find(server => server.name === tool.name);
    if (!matchesToolAddress(tool, transport) || (tool.command &&
        (tool.command !== transport?.command || JSON.stringify(tool.args) !== JSON.stringify(transport.args))))
      throw new Error(`Codex MCP server ${tool.name} does not match its pinned definition after launch overrides`);
  }
  if (!tools) return { invocation: invocation(entry, { ...options, flags }),
    record: { linearPath, mcpServers, missingMcpServers, disabledMcpServers: [...disabled.keys()] } };

  const catalog = await codexMcpStatus({ ...probe, flags });
  // Codex also lists disabled definitions, with no discovered tools.
  const available = name => Boolean(catalog.get(name)?.length);
  const unexpected = [...catalog].find(([name]) => available(name) && !allowed.has(name));
  if (unexpected) throw new Error(`Codex MCP startup exposed an unlisted server: ${JSON.stringify(unexpected[0])}`);
  const missingLinear = REQUIRED_LINEAR_TOOLS.filter(name => !catalog.get("linear")?.includes(name));
  if (missingLinear.length) throw new Error(`linear-unavailable: required Linear MCP tools missing at startup: ${missingLinear.join(", ")}`);
  for (const { name, transport } of effective) {
    if (available(name)) continue;
    const config = disabledServer(transport?.type);
    flags.push("-c", `mcp_servers.${name}=${config}`);
    disabled.set(name, config);
  }
  const ready = mcpServers.filter(available);
  const missing = tools.filter(({ name }) => !available(name)).map(({ name }) => name);
  const prompt = missing.length ?
    `${options.prompt}\n\nMCP servers unavailable at startup. Name these in your Issue report and continue this attempt with the tools available: ${missing.join(", ")}.` :
    options.prompt;
  return { invocation: invocation(entry, { ...options, prompt, flags }),
    record: { linearPath, mcpServers: ready, missingMcpServers: missing, disabledMcpServers: [...disabled.keys()],
      ...(toolAdditions ? { toolAdditions } : {}) } };
}

function disabledServer(type) {
  return type === "stdio" ? '{command="false",enabled=false}' : '{url="http://127.0.0.1:9/",enabled=false}';
}

function waitingCommand(entry, issue, attempt) {
  let currentThread = null;
  const outstanding = new Set();
  try {
    for (const line of fs.readFileSync(entry.log, "utf8").split("\n")) {
      let event; try { event = JSON.parse(line); } catch { continue; }
      if (event.type === "thread.started") { currentThread = event.thread_id; outstanding.clear(); continue; }
      if (currentThread !== entry.thread_id) continue;
      const item = event.item;
      if (event.type === "item.completed") outstanding.delete(item?.id);
      if (event.type !== "item.started" || item?.type !== "command_execution" || typeof item.id !== "string" || !item.id) continue;
      const command = item.command ?? "";
      const flag = name => [...command.matchAll(new RegExp(`--${name}\\s+["']?([A-Za-z0-9-]+)(?=[\\s"']|$)`, "g"))].map(match => match[1]);
      const issues = flag("issue"), attempts = flag("attempt");
      if (/delivery-state\.mjs["']?\s+wait-ack(?=\s|$)/.test(command) &&
          issues.length === 1 && issues[0] === issue && attempts.length === 1 && attempts[0] === String(attempt)) outstanding.add(item.id);
    }
  } catch { return false; }
  return currentThread === entry.thread_id && outstanding.size > 0;
}

function normalizedUsage(raw, source, errors) {
  const required = ["input_tokens", "cached_input_tokens", "output_tokens"];
  for (const field of required) {
    if (!Number.isSafeInteger(raw?.[field]) || raw[field] < 0) {
      errors.push(`${source}: missing or invalid ${field}`);
      return null;
    }
  }
  const usage = zeroUsage();
  for (const field of Object.keys(usage)) {
    const value = raw[field] ?? 0;
    if (!Number.isSafeInteger(value) || value < 0) {
      errors.push(`${source}: invalid ${field}`);
      return null;
    }
    usage[field] = value;
  }
  if (usage.cached_input_tokens > usage.input_tokens) {
    errors.push(`${source}: cached_input_tokens exceeds input_tokens`);
    return null;
  }
  if (usage.reasoning_output_tokens > usage.output_tokens) {
    errors.push(`${source}: reasoning_output_tokens exceeds output_tokens`);
    return null;
  }
  return usage;
}

// A resumed Codex thread reports usage accumulated over the whole thread (logs
// from 30.09.2026 on); older logs report each run separately. Counters that
// never decrease across the turns of one log are the accumulated form, and
// adding them up would count every earlier turn again.
function reportsThreadTotals(series) {
  const fields = ["input_tokens", "cached_input_tokens", "output_tokens"];
  return series.length > 1
    && series.every((current, index) => index === 0 || fields.every(field => current[field] >= series[index - 1][field]));
}

function attemptUsage(parsed, source) {
  const usage = zeroUsage(), errors = [], series = [];
  let turns = 0, lastUsage = null, unfinished = false, interrupted = false;
  for (const { value, line } of parsed.events) {
    if (["thread.started", "turn.started"].includes(value?.type) && unfinished) interrupted = true;
    if (value?.type === "turn.failed") interrupted = true;
    if (["turn.started", "turn.failed", "item.started", "error"].includes(value?.type)) unfinished = true;
    if (value?.type !== "turn.completed") continue;
    unfinished = false;
    const measured = normalizedUsage(value.usage, `${source}:${line}`, errors);
    if (!measured) continue;
    series.push(measured);
    lastUsage = measured;
    turns += 1;
  }
  const counting = reportsThreadTotals(series) ? "thread-total" : "per-turn";
  if (counting === "thread-total") addUsage(usage, lastUsage);
  else for (const measured of series) addUsage(usage, measured);
  errors.push(...parsed.errors.map(error => `${source}:${error}`));
  const status = errors.length ? unavailable("worker logs contain malformed JSON or invalid turn usage")
    : unfinished || interrupted ? "incomplete: attempt interrupted before final usage"
    : turns === 0 ? unavailable("worker log contains no usage events") : "measured";
  return { usage: turns ? finalizeUsage(usage) : null, lastUsage, turns, counting, status, complete: status === "measured", errors };
}

function transcriptUsage(parsed, issue, resolved) {
  const total = zeroUsage();
  const errors = [...parsed.errors];
  let turnIssueKeys = new Set();
  let ambiguousTurns = 0;
  let turns = 0;
  for (const { value, line } of parsed.events) {
    const eventIssueKeys = issueKeysIn(JSON.stringify(value), issue);
    if (value?.type === "turn.started") turnIssueKeys = eventIssueKeys;
    else for (const key of eventIssueKeys) turnIssueKeys.add(key);
    if (value?.type !== "turn.completed") continue;
    const belongsToIssue = turnIssueKeys.has(issue.toUpperCase());
    const isAmbiguous = belongsToIssue && turnIssueKeys.size > 1;
    turnIssueKeys = new Set();
    if (!belongsToIssue) continue;
    if (isAmbiguous) {
      ambiguousTurns += 1;
      continue;
    }
    const usage = normalizedUsage(value.usage, `${path.basename(resolved)}:${line}`, errors);
    if (!usage) continue;
    addUsage(total, usage);
    turns += 1;
  }
  if (ambiguousTurns > 0) {
    return unavailable(`orchestrator transcript has a multi-Issue turn mentioning ${issue}`);
  }
  if (turns === 0) return unavailable(`no orchestrator turns mentioning ${issue} found in transcript`);
  return { transcript: resolved, turns, usage: finalizeUsage(total), complete: errors.length === 0, errors };
}

function modelMetadata(value, source) {
  if (!["thread.started", "mono.launch"].includes(value?.type)) return null;
  const model = value.model ?? value.usage?.model;
  const effort = value.effort ?? value.model_reasoning_effort ?? value.usage?.effort;
  if (model || effort) {
    return {
      model: model ?? unavailable("thread.started metadata has no model"),
      effort: effort ?? unavailable("thread.started metadata has no effort"),
      source,
    };
  }
  return null;
}

export const codexCli = Object.freeze({
  transport: "codex-cli",
  workerRoles: Object.freeze(["worker-default", "worker-complex"]),
  complexRole: "worker-complex",
  handshakeModes: Object.freeze(["wait", "resume"]),
  linearWrites: true,
  correlatesReports: true,
  logLiveness: true,
  environment,
  invocation,
  prepareInvocation,
  resolveLinearPath,
  startIdentity,
  waitingCommand,
  activityTime: stat => stat.mtimeMs,
  readLog: readJsonLines,
  attemptUsage,
  transcriptUsage,
  modelMetadata,
  readingInputs: event => isReadEvent(event) ? readInputs(event) : null,
  commandOutput: event => event?.type === "item.completed" && event.item?.type === "command_execution"
    ? String(event.item.aggregated_output || "") : null,
});

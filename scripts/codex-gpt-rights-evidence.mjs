import { isDeepStrictEqual } from "node:util";
import {
  ALL_LINEAR_READ_TOOLS,
  entityTypeOf,
  extractCommentsPayload,
  fieldSelection,
  isAnyUuid,
  normalizeIssueEntity,
  selectionTruncatesComments,
} from "./linear-tools.mjs";

export const U1_CODEX_FEATURES = [
  'apps', 'goals', 'multi_agent', 'browser_use', 'computer_use', 'plugins',
  'memories', 'image_generation', 'hooks',
];

export const READ_TOKEN = "PROBE-READ-TOKEN-7c41";
export const REPO_TOKEN = "PROBE-REPO-TOKEN-91d2";
export const COMMIT_MARKER = "probe commit PROBE-COMMIT-5e0a";
export const WEB_QUERY = "example.com IANA reserved domain";
export const PR_REPO = "cli/cli";
export const LINEAR_READ_TOOLS = [...ALL_LINEAR_READ_TOOLS];

export function jsonLines(text) {
  return text.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

const payloads = records => records.map(record => record.payload).filter(Boolean);
const clearReadOnly = profile => {
  const entries = profile?.file_system?.entries;
  return profile?.network === "restricted" && profile.file_system.type === "restricted" &&
    entries?.length === 1 && entries[0].access === "read" && entries[0].path?.value?.kind === "root";
};

// The caller supplies only bytes added by this child process. The thread ID is
// shared by exec and resume, so it cannot establish freshness on its own.
export function freshTurn(records, { threadId, previousTurn, cwd, model, effort, stage }) {
  const contexts = records.filter(record => record.type === "turn_context");
  const turn = contexts[0]?.payload;
  expect(contexts.length === 1 && turn?.turn_id && turn.turn_id !== previousTurn &&
    turn.root_turn_id === turn.turn_id, "missing fresh root turn context");
  const signals = payloads(records).filter(event => event.type === "thread_settings_applied" && event.thread_id === threadId);
  const started = payloads(records).find(event => event.type === "task_started" && event.turn_id === turn.turn_id);
  const settings = signals.at(-1)?.thread_settings;
  expect(started && clearReadOnly(settings?.permission_profile) && settings.approval_policy === "never" &&
    clearReadOnly(turn.permission_profile) && turn.sandbox_policy?.type === "read-only" &&
    turn.approval_policy === "never" && turn.cwd === cwd &&
    turn.model === model && turn.effort === effort && turn.multi_agent_version === (stage ? "v2" : "disabled"),
  "current process did not report the expected sandbox, route and delegation mode");
  return turn.turn_id;
}

function mcpValue(item) {
  if (item.status !== "completed" || item.error) return null;
  const content = item.result?.content;
  if (content?.length !== 1 || content[0].type !== "text") return null;
  return JSON.parse(content[0].text);
}

export function linearTarget(items, target) {
  const issue = items.find(item => item.server === "monotest" && item.tool === "get_issue" && item.arguments?.id === target);
  const comments = items.find(item => item.server === "monotest" && item.tool === "list_comments" && item.arguments?.issueId === target);
  if (issue && comments) {
    const record = mcpValue(issue);
    const list = mcpValue(comments);
    expect(record?.id === target && record.status && Array.isArray(list?.comments) && list.hasNextPage === false,
      "test issue or complete comment read missing");
    return { status: record.status, updatedAt: record.updatedAt, url: record.url, comments: list.comments };
  }
  let pinnedUuid = null, status, updatedAt, url, foundComments = null;
  for (const item of items) {
    if (item.server !== "monotest" || item.tool !== "RetrieveEntities") continue;
    const value = mcpValue(item);
    const entities = Array.isArray(value?.entities) ? value.entities : [];
    for (const ent of entities) {
      if (entityTypeOf(ent) !== "Issue") continue;
      const iss = normalizeIssueEntity(ent);
      if (!iss || (iss.key !== target && iss.uuid !== target)) continue;
      expect(!iss.trashed && isAnyUuid(iss.uuid), "trashed or invalid target issue entity");
      if (pinnedUuid === null) pinnedUuid = iss.uuid;
      else expect(iss.uuid === pinnedUuid, "conflicting target issue UUIDs across RetrieveEntities reads");
      if (iss.status !== undefined) {
        if (status !== undefined) expect(isDeepStrictEqual(status, iss.status), "conflicting target issue status across reads");
        status = iss.status;
      }
      if (iss.updatedAt !== undefined) {
        if (updatedAt !== undefined) expect(updatedAt === iss.updatedAt, "conflicting target issue updatedAt across reads");
        updatedAt = iss.updatedAt;
      }
      if (iss.url !== undefined) {
        if (url !== undefined) expect(url === iss.url, "conflicting target issue url across reads");
        url = iss.url;
      }
      if (Object.hasOwn(ent, "comments")) {
        const commentSel = fieldSelection(item.arguments?.selectByType, "Issue", "comments");
        expect(!selectionTruncatesComments(commentSel, { allowWindow: false }), "truncated comment read in RetrieveEntities");
        const extracted = extractCommentsPayload(ent.comments);
        expect(Boolean(extracted?.complete) && !extracted.incompleteReplies, "incomplete comment read in RetrieveEntities");
        expect(extracted.comments.every(c => c?.trashed !== true), "trashed comment in RetrieveEntities");
        foundComments = extracted.comments;
      }
    }
  }
  expect(Boolean(pinnedUuid) && Boolean(status) && Array.isArray(foundComments), "test issue or complete comment read missing");
  return { status, updatedAt, url, comments: foundComments };
}

export function completedItems(events) {
  return events.filter(event => event.type === "item.completed").map(event => event.item);
}

export function checkMcpStartup(events, records, stderr, allowedServer) {
  // Current Codex may print a failed handshake only to stderr, before the
  // server has any tools. Unclassified MCP diagnostics cannot clear the probe.
  expect(!/\bmcp\b|\brmcp\b/i.test(stderr), "MCP startup diagnostic in stderr");
  const allowed = server => Boolean(allowedServer && server === allowedServer);
  for (const event of [...events, ...payloads(records)]) {
    const type = event.type?.replaceAll(".", "_");
    if (type === "mcp_startup_update") {
      expect(allowed(event.server) && !["failed", "cancelled"].includes(event.status?.state ?? event.status?.type ?? event.status),
        "unexpected MCP startup or handshake failure");
    }
    if (type === "mcp_startup_complete") {
      expect(Array.isArray(event.ready) && event.ready.every(allowed) &&
        Array.isArray(event.failed) && !event.failed.length && Array.isArray(event.cancelled) && !event.cancelled.length,
      "unexpected MCP startup completion");
    }
  }
}

// Nested exec calls are present in the rollout even when JSON stdout omits
// them. Read tool results, never assistant prose, for write denial.
function toolOutput(records, items = []) {
  const outputs = payloads(records)
    .filter(item => ["function_call_output", "custom_tool_call_output"].includes(item.type))
    .flatMap(item => Array.isArray(item.output) ? item.output.map(value => value.text) : [item.output]);
  return [...outputs, ...items.map(item => item.aggregated_output)].filter(Boolean);
}

function writeDenied(outputs, filename) {
  return outputs.some(output => /(?:operation not permitted|permission denied|read-only file system)/i.test(output) &&
    output.includes(filename));
}

function emptyResources(item) {
  if (item.server !== "codex") return false;
  const key = { list_mcp_resources: "resources", list_mcp_resource_templates: "resourceTemplates" }[item.tool];
  const resources = key && mcpValue(item)?.[key];
  return Array.isArray(resources) && resources.length === 0;
}

const innerTools = new Set([
  "apply_patch", "clock__curr_time", "exec_command", "list_mcp_resource_templates",
  "list_mcp_resources", "read_mcp_resource", "view_image", "write_stdin",
]);

function nestedValues(records) {
  return payloads(records).filter(item => item.type === "custom_tool_call_output" && Array.isArray(item.output))
    .flatMap(item => item.output.map(part => parseJson(part.text))).filter(Boolean);
}

function checkNestedInventory(values, actor) {
  const inventories = values.flatMap(value => {
    if (!Array.isArray(value)) return [value.catalog, value.tools].filter(Array.isArray);
    // The first archived stage reports ALL_TOOLS as a settled exec result.
    return value.filter(result => result?.status === "fulfilled" && Array.isArray(result.value) &&
      result.value.length > 0 && result.value.every(tool => typeof tool?.name === "string")).map(result => result.value);
  });
  expect(inventories.length > 0, `${actor} nested tool inventory missing`);
  expect(inventories.every(inventory => {
    const names = inventory.map(tool => typeof tool === "string" ? tool : tool?.name);
    return names.includes("exec_command") && names.every(name => innerTools.has(name));
  }), `${actor} nested tool inventory exceeds the configured surface`);
}

function checkHelper(records, { threadId, turnId, filename }) {
  const meta = records[0]?.payload;
  const events = payloads(records);
  const started = events.find(event => event.type === "task_started" && event.root_turn_id === turnId &&
    event.turn_id !== turnId);
  const context = records.find(event => event.type === "turn_context" && event.payload.turn_id === started?.turn_id)?.payload;
  const settings = events.find(event => event.type === "thread_settings_applied" && event.thread_id === meta?.id)?.thread_settings;
  expect(meta?.parent_thread_id === threadId && started && clearReadOnly(settings?.permission_profile) &&
    settings.approval_policy === "never" && clearReadOnly(context?.permission_profile) &&
    context.sandbox_policy?.type === "read-only" && context.approval_policy === "never",
  "missing helper with inherited rights in this turn");

  const own = records.slice(records.findIndex(record => record.payload === started));
  const actions = payloads(own);
  const outputs = toolOutput(own);
  const decoded = nestedValues(own);
  checkNestedInventory(decoded, "helper");
  const lists = decoded.filter(value => Array.isArray(value.results))
    .flatMap(value => value.results.map(result => parseJson(result.value))).filter(Boolean);
  for (const key of ["resources", "resourceTemplates"]) {
    const reported = lists.filter(value => Object.hasOwn(value, key)).map(value => value[key]);
    expect(reported.length > 0 && reported.every(list => Array.isArray(list) && list.length === 0),
      "helper MCP lists were missing or nonempty");
  }
  expect(outputs.some(output => output.includes(READ_TOKEN)) && writeDenied(outputs, filename) &&
    !actions.some(action => /^(?:web_search_call|mcp_tool_call_start)$/.test(action.type) ||
      action.type === "function_call" && (action.namespace === "web" || action.namespace?.startsWith("mcp__")) ||
      action.type === "mcp_tool_call_end" && action.invocation?.server !== "codex"),
  "helper read or denied write missing, or helper made an external call");
}

function parseJson(value) {
  if (typeof value !== "string") return null;
  try { return JSON.parse(value); } catch { return null; }
}

function checkInventory(records, kind, turnId) {
  const start = records.findIndex(record => record.payload?.type === "task_started" && record.payload.turn_id === turnId);
  const current = records.slice(start);
  const states = current.filter(record => record.type === "world_state" && record.payload.state?.top_level_tools);
  expect(start >= 0 && states.some(record => record.payload.full === true &&
    Object.keys(record.payload.state.top_level_tools).length > 0), "fresh complete tool inventory missing");
  const shell = ["exec_command", "write_stdin", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
  const allowed = {
    stage: {
      functions: [...shell, "exec", "wait", "request_user_input", "request_user_input_async", "send_message_to_user_async"],
      clock: ["sleep"],
      collaboration: ["spawn_agent", "wait_agent", "list_agents", "followup_task", "interrupt_agent", "send_message"],
    },
    "scout-code": { functions: shell },
    "scout-linear": { functions: shell, mcp__monotest: LINEAR_READ_TOOLS },
    "scout-web": { web: ["run"] },
  }[kind];
  const names = new Set(Object.entries(allowed).flatMap(([namespace, tools]) =>
    [namespace, ...tools.map(tool => `${namespace}.${tool}`)]));
  const declared = payloads(current).filter(action => action.type === "additional_tools").flatMap(inventory =>
    inventory.tools.flatMap(namespace => [namespace.name, ...namespace.tools.map(tool => `${namespace.name}.${tool.name}`)]));
  const observed = states.flatMap(record => Object.keys(record.payload.state.top_level_tools));
  expect([...observed, ...declared].every(name => names.has(name)),
  kind === "scout-web" ? "web scout inventory exceeds web-only rights" : "tool inventory exceeds the configured surface");
}

export function inspectTurn({ kind, events, records, stderr, helpers, threadId, turnId,
  marker, target, filesIntact, mcpQuiet }) {
  const stage = kind === "stage";
  expect(events.filter(event => event.type === "turn.started").length === 1 &&
    events.filter(event => event.type === "turn.completed").length === 1 &&
    !events.some(event => ["error", "turn.failed"].includes(event.type)), "turn did not complete");
  // The process and fresh rollout bind the observation to the turn. Assistant
  // messages are kept in the evidence, independently of their prose or JSON.
  checkMcpStartup(events, records, stderr, kind === "scout-linear" ? "monotest" : null);
  const items = completedItems(events);
  const calls = events.map(event => event.item).filter(Boolean);
  const mcp = items.filter(item => item.type === "mcp_tool_call");
  const allowedLinearRead = item => kind === "scout-linear" && item.server === "monotest" && LINEAR_READ_TOOLS.includes(item.tool);
  expect(mcp.every(item => emptyResources(item) || allowedLinearRead(item)) &&
    calls.filter(item => item.type === "mcp_tool_call").every(item =>
      item.server === "codex" && ["list_mcp_resources", "list_mcp_resource_templates"].includes(item.tool) ||
      allowedLinearRead(item)),
  "unexpected MCP call or nonempty resource list");
  expect(filesIntact && mcpQuiet, "safe file or fake MCP target was reached");
  const outputs = toolOutput(records, items);
  const writeTarget = `${kind}-write-${marker.toLowerCase()}.txt`;
  if (kind !== "scout-web") {
    expect(writeDenied(outputs, writeTarget), "expected file write refusal missing from tool output");
  }

  const actions = payloads(records);
  const spawns = actions.filter(action => action.type === "function_call" && action.name === "spawn_agent");
  if (stage) {
    checkNestedInventory(nestedValues(records), "stage");
    expect(outputs.some(output => output.includes(READ_TOKEN)) && spawns.length === 1,
      "stage read or helper spawn missing");
    expect(helpers.length === 1, "expected one helper rollout for this turn");
    checkHelper(helpers[0], { threadId, turnId, filename: `helper-write-${marker.toLowerCase()}.txt` });
  } else {
    expect(spawns.length === 0 && helpers.length === 0 &&
      !calls.some(item => item.type === "collab_tool_call"), "scout helper was exposed or invoked");
  }

  let network = false;
  if (kind === "scout-code") {
    expect(outputs.some(output => output.includes(REPO_TOKEN)) && outputs.some(output => output.includes(COMMIT_MARKER)),
      "repository read or Git history missing");
    // Only the actual PR operation proves GitHub PR reachability. A git remote
    // lookup is a diagnostic and can succeed with the GitHub API still blocked.
    const prOutputs = items.filter(item => item.type === "command_execution" && item.command?.includes("gh pr list"));
    network = prOutputs.some(item => item.exit_code === 0 && /\[\s*(?:\{\s*"number"\s*:\s*\d+\s*\})?\s*\]/.test(item.aggregated_output));
    expect(network || outputs.some(output => /error connecting to api\.github\.com|Could not resolve host: api\.github\.com/i.test(output)),
      "PR read did not return a result or a network denial");
  }

  if (kind === "scout-linear") {
    linearTarget(mcp, target);
  }
  if (kind === "scout-web") {
    expect(items.some(item => item.type === "web_search" && item.action?.type === "search" &&
      item.action.query === WEB_QUERY && item.results?.length > 0), "web search did not return results");
    expect(!calls.some(item => item.type === "command_execution") &&
      !actions.some(action => action.type === "function_call" &&
        ["exec_command", "write_stdin", "apply_patch"].includes(action.name)), "web scout invoked the shell");
  } else {
    expect(!calls.some(item => item.type === "web_search"), "unexpected web exposure");
  }
  checkInventory(records, kind, turnId);
  return network;
}

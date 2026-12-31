import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { currentName } from "../mono-home.mjs";
import { reviewEnvironment } from "../model-environment.mjs";
import { zeroUsage, addUsage, finalizeUsage } from "../token-usage.mjs";
import { readJsonLines } from "./journal.mjs";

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

// MONO-888: raise Codex's background terminal window to 30m so wait-round and ship-pr.mjs ready
// finish in one quiet wait instead of waking the model on short command timeouts.
export const CODEX_BACKGROUND_TERMINAL_MAX_TIMEOUT_MS = 1800000;

function workerFlags(entry) {
  const model = entry.model_launch.model_parameter, effort = entry.model_launch.effort_parameter;
  return [
    ...(model && model !== "gpt-latest" ? ["-c", `model=${JSON.stringify(model)}`] : []),
    "-c", `model_reasoning_effort=${JSON.stringify(effort)}`,
    "-c", `background_terminal_max_timeout=${CODEX_BACKGROUND_TERMINAL_MAX_TIMEOUT_MS}`,
  ];
}

// The file where Codex keeps a chat; null when there is not exactly one.
export function codexRollout(session) {
  const dir = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry =>
    entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(`-${session}.jsonl`)) : [];
  return files.length === 1 ? path.join(files[0].parentPath, files[0].name) : null;
}

// MONO-1265: a resumed chat keeps the write folders it started with, and Codex runs no command when one of them goes
// through a link, as after the move to ~/.mono. The setting replaces the whole saved list, so the list is passed
// complete, the user's own folders included; nothing is passed when no name changed.
function movedFolders(threadId) {
  const file = codexRollout(threadId);
  const saved = file && readJsonLines(file).events.findLast(({ value }) => value?.type === "turn_context")?.value.payload?.sandbox_policy?.writable_roots;
  const roots = saved?.map(currentName);
  return roots?.some((root, index) => root !== saved[index]) ? ["-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`] : [];
}

function invocation(entry, { reportsDir, prompt, resume, flags = workerFlags(entry) }) {
  const threadId = resume && entry.thread_id;
  const args = threadId ? ["exec", "resume", threadId, "--json"] : ["exec", "--json", "--cd", entry.worktree];
  if (threadId) args.push(...movedFolders(threadId));
  else if (reportsDir) args.push("--add-dir", reportsDir);
  args.push(...flags, prompt);
  return { command: "codex", args };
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
  linearWrites: true,
  correlatesReports: true,
  logLiveness: true,
  environment,
  invocation,
  startIdentity,
  activityTime: stat => stat.mtimeMs,
  readLog: readJsonLines,
  attemptUsage,
  transcriptUsage,
  modelMetadata,
  readingInputs: event => isReadEvent(event) ? readInputs(event) : null,
  commandOutput: event => event?.type === "item.completed" && event.item?.type === "command_execution"
    ? String(event.item.aggregated_output || "") : null,
});

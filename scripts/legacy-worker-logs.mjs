// Read-only parsers for historical worker and review JSONL logs (used by wave-cost.mjs and code-review.mjs).
import path from "node:path";
import { zeroUsage, addUsage, finalizeUsage } from "./token-usage.mjs";
import { readJsonLines } from "./jsonl.mjs";

const unavailable = reason => `unavailable: ${reason}`;
const EFFORT_SUFFIX = /^(.+)-(none|low|medium|high|xhigh|max)$/u;
const AGY_READ_TOOLS = new Set(["read_file", "view_file", "grep_search", "find_by_name", "list_dir"]);

function stringsIn(value, collected = []) {
  if (typeof value === "string") collected.push(value);
  else if (Array.isArray(value)) for (const item of value) stringsIn(item, collected);
  else if (value && typeof value === "object") {
    for (const item of Object.values(value)) stringsIn(item, collected);
  }
  return collected;
}

function reportsThreadTotals(series) {
  const fields = ["input_tokens", "cached_input_tokens", "output_tokens"];
  return series.length > 1
    && series.every((current, index) => index === 0 || fields.every(field => current[field] >= series[index - 1][field]));
}

// --- Codex log reader ---
function issueKeysIn(value, issue) {
  const prefix = issue.slice(0, issue.lastIndexOf("-"));
  const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(^|[^A-Z0-9])(${escapedPrefix}-[1-9][0-9]*)(?![A-Z0-9])`, "g");
  return new Set([...String(value).matchAll(pattern)].map(match => match[2]));
}

function isCodexReadEvent(event) {
  const item = event?.item ?? event;
  const readIdentifiers = [item?.type, item?.name, item?.tool_name, item?.tool].map(value =>
    String(value || "").replace(/[.-]/g, "_"),
  );
  if (readIdentifiers.some(value => /^(?:read|read_file|file_read|readfile)$/i.test(value))) return true;
  if (item?.type !== "command_execution") return false;
  return /(?:^|[^A-Za-z0-9_-])(?:cat|head|tail|sed|rg|grep)(?:\s|$)/.test(String(item.command || ""));
}

function codexReadInputs(event) {
  const item = event?.item ?? event;
  if (item?.type === "command_execution") return [String(item.command || "")];
  return stringsIn(item?.arguments ?? item?.input ?? item);
}

function normalizedCodexUsage(raw, source, errors) {
  for (const field of ["input_tokens", "cached_input_tokens", "output_tokens"]) {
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

function codexAttemptUsage(parsed, source) {
  const usage = zeroUsage(), errors = [], series = [];
  let turns = 0, lastUsage = null, unfinished = false, interrupted = false;
  for (const { value, line } of parsed.events) {
    if (["thread.started", "turn.started"].includes(value?.type) && unfinished) interrupted = true;
    if (value?.type === "turn.failed") interrupted = true;
    if (["turn.started", "turn.failed", "item.started", "error"].includes(value?.type)) unfinished = true;
    if (value?.type !== "turn.completed") continue;
    unfinished = false;
    const measured = normalizedCodexUsage(value.usage, `${source}:${line}`, errors);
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

function codexTranscriptUsage(parsed, issue, resolved) {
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
    if (isAmbiguous) { ambiguousTurns += 1; continue; }
    const usage = normalizedCodexUsage(value.usage, `${path.basename(resolved)}:${line}`, errors);
    if (!usage) continue;
    addUsage(total, usage);
    turns += 1;
  }
  if (ambiguousTurns > 0) return unavailable(`orchestrator transcript has a multi-Issue turn mentioning ${issue}`);
  if (turns === 0) return unavailable(`no orchestrator turns mentioning ${issue} found in transcript`);
  return { transcript: resolved, turns, usage: finalizeUsage(total), complete: errors.length === 0, errors };
}

function codexModelMetadata(value, source) {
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

export const codexLogReader = Object.freeze({
  transport: "codex-cli",
  readLog: readJsonLines,
  attemptUsage: codexAttemptUsage,
  transcriptUsage: codexTranscriptUsage,
  modelMetadata: codexModelMetadata,
  readingInputs: event => isCodexReadEvent(event) ? codexReadInputs(event) : null,
  commandOutput: event => event?.type === "item.completed" && event.item?.type === "command_execution"
    ? String(event.item.aggregated_output || "") : null,
});

// --- Claude log reader ---
function claudeAttemptUsage(parsed, source) {
  const total = zeroUsage(), errors = [...parsed.errors];
  let turns = 0, lastUsage = null, unfinished = false, interrupted = false, awaitingInit = false;
  for (const { value, line } of parsed.events) {
    if (value.type === "mono.worker-instance") {
      if (unfinished) interrupted = true;
      unfinished = true; awaitingInit = true;
    }
    if (value.type === "system" && value.subtype === "init") {
      if (unfinished && !awaitingInit) interrupted = true;
      unfinished = true; awaitingInit = false;
    }
    if (["assistant", "user", "tool_progress"].includes(value.type)) unfinished = true;
    if (value.type !== "result") continue;
    unfinished = false; awaitingInit = false;
    const raw = value.usage;
    if (["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"].some(key =>
      !Number.isSafeInteger(raw?.[key]) || raw[key] < 0)) {
      errors.push(`${source}:${line}: missing or invalid result usage`); continue;
    }
    if (["error_during_execution", "error_max_budget_usd"].includes(value.subtype)) {
      interrupted = true;
      if (Object.values(raw).every(count => count === 0)) continue;
    }
    const usage = {
      ...zeroUsage(),
      input_tokens: raw.input_tokens + raw.cache_creation_input_tokens + raw.cache_read_input_tokens,
      cached_input_tokens: raw.cache_read_input_tokens,
      cache_write_input_tokens: raw.cache_creation_input_tokens,
      output_tokens: raw.output_tokens,
    };
    if (!Number.isSafeInteger(usage.input_tokens)) { errors.push(`${source}:${line}: invalid input total`); continue; }
    addUsage(total, usage); lastUsage = usage; turns++;
  }
  const status = errors.length ? "unavailable: worker logs contain malformed JSON or invalid turn usage"
    : unfinished || interrupted ? "incomplete: attempt contains interrupted or incomplete turn usage"
    : turns ? "measured" : "unavailable: worker log contains no usage events";
  return { usage: turns ? finalizeUsage(total) : null, lastUsage, turns, counting: "per-turn", status, complete: status === "measured", errors };
}

function claudeReadingInputs(event) {
  if (event.type !== "assistant") return null;
  const inputs = [];
  for (const item of event.message?.content ?? []) {
    if (item.type !== "tool_use") continue;
    if (["Read", "Glob", "Grep"].includes(item.name)) inputs.push(...Object.values(item.input ?? {}).filter(value => typeof value === "string"));
    if (item.name === "Bash" && /(?:^|\s)(?:cat|head|tail|sed|rg|grep)(?:\s|$)/.test(item.input?.command ?? "")) inputs.push(item.input.command);
  }
  return inputs.length ? inputs : null;
}

function claudeCommandOutput(event) {
  if (event.type !== "user") return null;
  const results = (event.message?.content ?? []).filter(item => item.type === "tool_result");
  return results.length ? results.map(item => typeof item.content === "string" ? item.content
    : (item.content ?? []).map(block => block.text ?? "").join("\n")).join("\n") : null;
}

export const claudeLogReader = Object.freeze({
  transport: "claude-cli",
  readLog: readJsonLines,
  attemptUsage: claudeAttemptUsage,
  readingInputs: claudeReadingInputs,
  commandOutput: claudeCommandOutput,
  modelMetadata: (event, source) => event.type === "mono.launch"
    ? { model: event.model, effort: event.effort, source }
    : event?.type === "system" && event.subtype === "init" && typeof event.session_id === "string" && event.session_id
      ? { model: event.model, effort: "unavailable: effort is requested, not observed", source }
      : null,
});

// --- Antigravity log reader ---
function normalizedAgyUsage(raw, source, errors) {
  for (const field of ["input_tokens", "cache_read_tokens", "output_tokens"]) {
    if (!Number.isSafeInteger(raw?.[field]) || raw[field] < 0) {
      errors.push(`${source}: missing or invalid ${field}`);
      return null;
    }
  }
  const thinking = raw.thinking_tokens ?? 0;
  if (!Number.isSafeInteger(thinking) || thinking < 0) {
    errors.push(`${source}: invalid thinking_tokens`);
    return null;
  }
  if (thinking > raw.output_tokens) {
    errors.push(`${source}: thinking_tokens exceeds output_tokens`);
    return null;
  }
  const input_tokens = raw.input_tokens + raw.cache_read_tokens;
  if (!Number.isSafeInteger(input_tokens)) {
    errors.push(`${source}: invalid input total`);
    return null;
  }
  return {
    ...zeroUsage(),
    input_tokens,
    cached_input_tokens: raw.cache_read_tokens,
    output_tokens: raw.output_tokens,
    reasoning_output_tokens: thinking,
  };
}

export function turnUsage(total, before) {
  if (!total || !before) return null;
  return finalizeUsage(Object.fromEntries(Object.keys(zeroUsage()).map(field => [field, total[field] - before[field]])));
}

export function agyAttemptUsage(parsed, source) {
  const usage = zeroUsage(), errors = [], byConversation = new Map();
  let turns = 0, lastUsage = null, unfinished = false, interrupted = false;
  let primaryConversation = null, currentConversation = null, conversationMismatch = false;
  for (const { value, line } of parsed.events) {
    if (value?.event === "init") {
      if (unfinished) interrupted = true;
      unfinished = true;
      const cid = typeof value.conversation_id === "string" && value.conversation_id ? value.conversation_id : null;
      if (cid) {
        if (primaryConversation === null) primaryConversation = cid;
        else if (cid !== primaryConversation) conversationMismatch = true;
        currentConversation = cid;
      }
      continue;
    }
    if (value?.event === "step_update") { unfinished = true; continue; }
    if (value?.event !== "result") continue;
    unfinished = false;
    const res = value.result;
    const cid = typeof res?.conversation_id === "string" && res.conversation_id ? res.conversation_id : currentConversation;
    if (cid) {
      if (primaryConversation === null) primaryConversation = cid;
      else if (cid !== primaryConversation) conversationMismatch = true;
    }
    if (res?.status !== "SUCCESS") {
      interrupted = true;
      const raw = res?.usage;
      if (!raw || ["input_tokens", "cache_read_tokens", "output_tokens", "thinking_tokens"].every(field => (raw[field] ?? 0) === 0)) {
        continue;
      }
    }
    const measured = normalizedAgyUsage(res?.usage, `${source}:${line}`, errors);
    if (!measured) continue;
    const key = cid ?? "";
    if (!byConversation.has(key)) byConversation.set(key, []);
    byConversation.get(key).push(measured);
    lastUsage = measured;
    turns += 1;
  }
  let anyThreadTotal = false;
  for (const series of byConversation.values()) {
    if (reportsThreadTotals(series)) {
      anyThreadTotal = true;
      addUsage(usage, series.at(-1));
    } else {
      for (const measured of series) addUsage(usage, measured);
    }
  }
  const counting = byConversation.size > 1 ? "per-conversation"
    : anyThreadTotal ? "thread-total" : "per-turn";
  errors.push(...parsed.errors.map(error => `${source}:${error}`));
  const status = errors.length ? unavailable("worker logs contain malformed JSON or invalid turn usage")
    : conversationMismatch ? "incomplete: attempt resumed into a different conversation"
    : unfinished || interrupted ? "incomplete: attempt interrupted before final usage"
    : turns === 0 ? unavailable("worker log contains no usage events") : "measured";
  return { usage: turns ? finalizeUsage(usage) : null, lastUsage, turns, counting, status, complete: status === "measured", errors };
}

function agyModelMetadata(event, source) {
  if (event?.type === "mono.launch") {
    if (event.model || event.effort) {
      return {
        model: event.model ?? unavailable("mono.launch metadata has no model"),
        effort: event.effort ?? unavailable("mono.launch metadata has no effort"),
        source,
      };
    }
    return null;
  }
  const model = event?.event === "init" && typeof event.conversation_id === "string" && event.conversation_id
    && typeof event.init?.model === "string" && event.init.model ? event.init.model : null;
  if (!model) return null;
  const embedded = EFFORT_SUFFIX.exec(model)?.[2];
  return { model, effort: embedded ?? "unavailable: effort is requested, not observed", source };
}

function agyReadingInputs(event) {
  if (event?.event !== "step_update") return null;
  const update = event.step_update;
  if (update?.step_type !== "tool" || update.state !== "DONE") return null;
  const name = String(update.tool_name || update.tool_info?.name || "").toLowerCase();
  if (AGY_READ_TOOLS.has(name)) {
    const inputs = stringsIn(update.tool_info?.parameters ?? {});
    return inputs.length ? inputs : null;
  }
  if (name === "run_command") {
    const command = typeof update?.tool_info?.parameters?.CommandLine === "string" ? update.tool_info.parameters.CommandLine : "";
    if (/(?:^|[^A-Za-z0-9_-])(?:cat|head|tail|sed|rg|grep)(?:\s|$)/.test(command)) return [command];
  }
  return null;
}

function agyCommandOutput(event) {
  if (event?.event !== "step_update") return null;
  const update = event.step_update;
  if (update?.step_type !== "tool" || update.state !== "DONE" || update.tool_name !== "run_command") return null;
  return typeof update.tool_info?.output === "string" ? update.tool_info.output : null;
}

export const agyLogReader = Object.freeze({
  transport: "agy-cli",
  readLog: readJsonLines,
  attemptUsage: agyAttemptUsage,
  modelMetadata: agyModelMetadata,
  readingInputs: agyReadingInputs,
  commandOutput: agyCommandOutput,
});

const LOG_READERS = Object.freeze({
  "codex-cli": codexLogReader,
  "claude-cli": claudeLogReader,
  "agy-cli": agyLogReader,
});

export function legacyLogReader(transport) {
  return Object.hasOwn(LOG_READERS, transport) ? LOG_READERS[transport] : null;
}

export function readWorkerLog(filename) {
  const parsed = readJsonLines(filename);
  const launch = parsed.events.find(({ value }) => value.type === "mono.launch")?.value;
  const name = launch?.model_launch?.case ?? "codex-cli";
  const transport = legacyLogReader(name);
  if (!transport) throw new Error(`unsupported worker journal transport: ${name}`);
  return { ...parsed, transport };
}

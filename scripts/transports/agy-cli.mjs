import crypto from "node:crypto";
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { zeroUsage, addUsage, finalizeUsage } from "../token-usage.mjs";
import { packDefaults } from "../settings.mjs";
import { readJsonLines } from "./journal.mjs";

const EFFORT_SUFFIX = /^(.+)-(none|low|medium|high|xhigh|max)$/u;
// Classification only for log event reading (readingInputs), never a tool restriction.
const READ_TOOLS = new Set(["read_file", "view_file", "grep_search", "find_by_name", "list_dir"]);
const unavailable = reason => `unavailable: ${reason}`;

function knownAgyModels(models) {
  if (models) return models;
  try { return packDefaults().models.antigravityModels ?? {}; }
  catch { return {}; }
}

// Passes the requested model identifier and effort directly to agy; fuses known split-effort
// models so agy receives the matching tier without rejecting unknown or host-managed models.
export function resolveAgyModel(model, effort, models) {
  if (typeof model !== "string" || !model.trim()) {
    throw new Error("agy-cli requires a model identifier");
  }
  const known = knownAgyModels(models);
  const fused = EFFORT_SUFFIX.exec(model);
  if (fused) {
    const [, baseModel, embedded] = fused;
    const cliEffort = effort ?? embedded;
    return { requestedModel: model, baseModel, effort: cliEffort, cliModel: model, cliEffort, fused: true };
  }
  if (effort != null && Object.hasOwn(known, model)) {
    return { requestedModel: model, baseModel: model, effort, cliModel: `${model}-${effort}`, cliEffort: effort, fused: true };
  }
  return { requestedModel: model, baseModel: model, effort: effort ?? null, cliModel: model, cliEffort: effort ?? null, fused: false };
}

function environment(_route, source = process.env) {
  // Never replace HOME for agy; inherit the user's normal host environment.
  const env = { ...source };
  delete env.MONO_ATTEMPT;
  delete env.MONO_AGY_PROBE_BIN;
  return env;
}

function invocation(entry, { reportsDir, prompt, resume }) {
  const { cliModel, cliEffort } = resolveAgyModel(
    entry.model_launch.model_parameter,
    entry.model_launch.effort_parameter
  );
  const args = ["--print", prompt, "--output-format", "stream-json", "--model", cliModel];
  if (cliEffort) args.push("--effort", cliEffort);
  // MONO-1109: headless --print soft-denies MCP tools (e.g. mcp(linear/*)) and unsandboxed commands
  // unless full host permissions are granted at launch, without requiring per-machine settings edits.
  args.push("--dangerously-skip-permissions", "--no-server");
  if (reportsDir && reportsDir !== entry.worktree) args.push("--add-dir", reportsDir);
  const threadId = resume && entry.thread_id;
  if (threadId) args.push("--conversation", threadId);
  return { command: "agy", args };
}

function startIdentity(event) {
  if (event?.event !== "init" || typeof event.conversation_id !== "string" || !event.conversation_id) return null;
  const model = typeof event.init?.model === "string" && event.init.model ? event.init.model : null;
  return { thread_id: event.conversation_id, ...(model ? { model } : {}) };
}

function verifyIdentity(identity, entry) {
  if (entry.thread_id && identity.thread_id !== entry.thread_id) {
    throw new Error(`agy-cli startup conversation differs from pinned conversation: expected ${entry.thread_id}, observed ${identity.thread_id}`);
  }
}

function stringsIn(value, collected = []) {
  if (typeof value === "string") collected.push(value);
  else if (Array.isArray(value)) for (const item of value) stringsIn(item, collected);
  else if (value && typeof value === "object") {
    for (const item of Object.values(value)) stringsIn(item, collected);
  }
  return collected;
}

function commandLineOf(update) {
  const params = update?.tool_info?.parameters;
  return typeof params?.CommandLine === "string" ? params.CommandLine : "";
}

function runStartOffset(entry) {
  const direct = Number.isSafeInteger(entry?.logOffset) && entry.logOffset >= 0 ? entry.logOffset : null;
  const resumed = Number.isSafeInteger(entry?.last_resume?.logOffset) && entry.last_resume.logOffset >= 0 ? entry.last_resume.logOffset : null;
  if (direct !== null && resumed !== null) return Math.max(direct, resumed);
  return direct ?? resumed ?? 0;
}

const currentLogs = new Map();
const currentLogLimit = 64;

function reduceConversationEvent(state, event, threadId) {
  if (!event || typeof event !== "object" || Array.isArray(event)) return;
  if (event.event === "init" && typeof event.conversation_id === "string" && event.conversation_id) {
    state.currentConversation = event.conversation_id;
    state.initCount += 1;
    state.lastInit = startIdentity(event);
    state.activeCommands.clear();
    state.lastResult = null;
    return;
  }
  if (state.currentConversation !== threadId) return;
  if (event.event === "result" && event.result?.conversation_id === threadId) {
    state.activeCommands.clear();
    state.lastResult = event.result;
    return;
  }
  if (event.event !== "step_update") return;
  const update = event.step_update;
  if (update?.conversation_id !== threadId || update?.step_type !== "tool") return;
  const key = String(update.step_index ?? "");
  if (!key) return;
  if (update.state === "ACTIVE" && update.tool_name === "run_command") {
    state.activeCommands.set(key, commandLineOf(update));
  } else if (update.state !== "ACTIVE") {
    state.activeCommands.delete(key);
  }
}

function sha256Range(fd, startOffset, length) {
  const hash = crypto.createHash("sha256");
  if (length <= 0) return hash.digest("hex");
  const buf = Buffer.alloc(Math.min(64 * 1024, length));
  let offset = startOffset;
  const end = startOffset + length;
  while (offset < end) {
    const toRead = Math.min(buf.length, end - offset);
    const count = fs.readSync(fd, buf, 0, toRead, offset);
    if (!count) return null;
    hash.update(buf.subarray(0, count));
    offset += count;
  }
  return hash.digest("hex");
}

function scanConversationState(entry) {
  if (!entry?.log || typeof entry.thread_id !== "string" || !entry.thread_id) return null;
  const startOffset = runStartOffset(entry);
  let fd;
  try {
    fd = fs.openSync(entry.log, "r");
    const stat = fs.fstatSync(fd, { bigint: true });
    const fileSize = Number(stat.size);
    if (fileSize < startOffset) return null;
    let state = currentLogs.get(entry.log);
    const sameIdentity = Boolean(
      state &&
      state.dev === stat.dev &&
      state.ino === stat.ino &&
      state.startOffset === startOffset &&
      state.threadId === entry.thread_id,
    );
    let intact = false;
    if (sameIdentity && fileSize === state.offset &&
        state.mtimeNs === stat.mtimeNs && state.ctimeNs === stat.ctimeNs) {
      // Unchanged file (same dev/ino/size/mtimeNs/ctimeNs): zero bytes read.
      intact = true;
    } else if (sameIdentity && fileSize > state.offset) {
      // Append-only tail path: verify the entire consumed prefix hash matches before reading only the tail.
      const consumedLen = state.offset - startOffset;
      intact = consumedLen === 0 || sha256Range(fd, startOffset, consumedLen) === state.prefixHash;
    }
    if (!intact) {
      state = {
        dev: stat.dev,
        ino: stat.ino,
        mtimeNs: stat.mtimeNs,
        ctimeNs: stat.ctimeNs,
        startOffset,
        threadId: entry.thread_id,
        offset: startOffset,
        hasher: crypto.createHash("sha256"),
        prefixHash: crypto.createHash("sha256").digest("hex"),
        pending: "",
        decoder: new StringDecoder("utf8"),
        currentConversation: null,
        initCount: 0,
        lastInit: null,
        activeCommands: new Map(),
        lastResult: null,
      };
    }
    currentLogs.delete(entry.log);
    currentLogs.set(entry.log, state);
    while (currentLogs.size > currentLogLimit) currentLogs.delete(currentLogs.keys().next().value);

    if (state.offset < fileSize) {
      const buffer = Buffer.alloc(Math.min(64 * 1024, fileSize - state.offset));
      while (state.offset < fileSize) {
        const toRead = Math.min(buffer.length, fileSize - state.offset);
        const count = fs.readSync(fd, buffer, 0, toRead, state.offset);
        if (!count) break;
        const slice = buffer.subarray(0, count);
        state.hasher.update(slice);
        state.offset += count;
        state.pending += state.decoder.write(slice);
        let newline;
        while ((newline = state.pending.indexOf("\n")) >= 0) {
          const line = state.pending.slice(0, newline);
          state.pending = state.pending.slice(newline + 1);
          if (!line.trim()) continue;
          let event; try { event = JSON.parse(line); } catch { continue; }
          reduceConversationEvent(state, event, entry.thread_id);
        }
      }
      state.prefixHash = state.hasher.copy().digest("hex");
      state.mtimeNs = stat.mtimeNs;
      state.ctimeNs = stat.ctimeNs;
    }

    // If the file ends with a complete JSON event not yet newline-terminated, apply it to a
    // non-mutating snapshot so the committed cursor stays clean for future appends.
    if (state.pending.trim()) {
      let trailing = null;
      try { trailing = JSON.parse(state.pending); } catch {}
      if (trailing && typeof trailing === "object" && !Array.isArray(trailing)) {
        const snapshot = {
          currentConversation: state.currentConversation,
          initCount: state.initCount,
          lastInit: state.lastInit,
          activeCommands: new Map(state.activeCommands),
          lastResult: state.lastResult,
          startOffset: state.startOffset,
        };
        reduceConversationEvent(snapshot, trailing, entry.thread_id);
        return snapshot;
      }
    }
    return state;
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function waitingCommand(entry, issue, attempt) {
  if (entry?.startup?.status === "refused") return false;
  const state = scanConversationState(entry);
  if (!state || state.currentConversation !== entry.thread_id) return false;
  if (entry.model_launch?.model_parameter) {
    try { verifyIdentity(state.lastInit ?? {}, entry); }
    catch { return false; }
  }
  for (const command of state.activeCommands.values()) {
    const flag = name => [...command.matchAll(new RegExp(`--${name}\\s+["']?([A-Za-z0-9-]+)(?=[\\s"']|$)`, "g"))].map(match => match[1]);
    const issues = flag("issue"), attempts = flag("attempt");
    if (/delivery-state\.mjs["']?\s+wait-ack(?=\s|$)/.test(command) &&
        issues.length === 1 && issues[0] === issue && attempts.length === 1 && attempts[0] === String(attempt)) {
      return true;
    }
  }
  return false;
}

function runningCommandState(entry) {
  const state = scanConversationState(entry);
  if (!state || state.currentConversation !== entry.thread_id || state.activeCommands.size === 0) return null;
  const firstStep = state.activeCommands.keys().next().value;
  return `${entry.thread_id}:${state.startOffset}:${state.initCount}:${firstStep}`;
}

function turnState(entry) {
  const state = scanConversationState(entry);
  if (!state || state.currentConversation !== entry.thread_id || !state.lastResult) return null;
  return { status: state.lastResult.status === "SUCCESS" ? "completed" : "failed", session: entry.thread_id };
}

function normalizedUsage(raw, source, errors) {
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
  // agy reports uncached input_tokens separately from cache_read_tokens; combine into total input_tokens
  // so finalizeUsage() computes uncached_input_tokens = input_tokens - cached_input_tokens accurately.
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

// Resumed agy conversations report cumulative usage across turns in each result event.
function reportsThreadTotals(series) {
  const fields = ["input_tokens", "cached_input_tokens", "output_tokens"];
  return series.length > 1
    && series.every((current, index) => index === 0 || fields.every(field => current[field] >= series[index - 1][field]));
}

function attemptUsage(parsed, source) {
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
    if (value?.event === "step_update") {
      unfinished = true;
      continue;
    }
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
    const measured = normalizedUsage(res?.usage, `${source}:${line}`, errors);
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

function modelMetadata(event, source) {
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
  const identity = startIdentity(event);
  if (!identity?.model) return null;
  const embedded = EFFORT_SUFFIX.exec(identity.model)?.[2];
  return {
    model: identity.model,
    effort: embedded ?? "unavailable: effort is requested, not observed",
    source,
  };
}

function readingInputs(event) {
  if (event?.event !== "step_update") return null;
  const update = event.step_update;
  if (update?.step_type !== "tool" || update.state !== "DONE") return null;
  const name = String(update.tool_name || update.tool_info?.name || "").toLowerCase();
  if (READ_TOOLS.has(name)) {
    const inputs = stringsIn(update.tool_info?.parameters ?? {});
    return inputs.length ? inputs : null;
  }
  if (name === "run_command") {
    const command = commandLineOf(update);
    if (/(?:^|[^A-Za-z0-9_-])(?:cat|head|tail|sed|rg|grep)(?:\s|$)/.test(command)) return [command];
  }
  return null;
}

function commandOutput(event) {
  if (event?.event !== "step_update") return null;
  const update = event.step_update;
  if (update?.step_type !== "tool" || update.state !== "DONE" || update.tool_name !== "run_command") return null;
  return typeof update.tool_info?.output === "string" ? update.tool_info.output : null;
}

export const agyCli = Object.freeze({
  transport: "agy-cli",
  workerRoles: Object.freeze(["worker-default", "worker-complex"]),
  complexRole: "worker-complex",
  handshakeModes: Object.freeze(["direct", "wait", "resume"]),
  linearWrites: true,
  correlatesReports: true,
  logLiveness: true,
  environment,
  invocation,
  startIdentity,
  verifyIdentity,
  waitingCommand,
  runningCommandState,
  turnState,
  activityTime: stat => stat.mtimeMs,
  readLog: readJsonLines,
  attemptUsage,
  modelMetadata,
  readingInputs,
  commandOutput,
});

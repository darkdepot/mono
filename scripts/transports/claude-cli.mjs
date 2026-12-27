import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { readJsonLines } from "./journal.mjs";
import { reviewEnvironment } from "../model-environment.mjs";
import { zeroUsage, addUsage, finalizeUsage } from "../token-usage.mjs";

function assertStopped(entry) {
  const group = entry.processGroup ?? entry.pid;
  if (!Number.isSafeInteger(group) || group <= 0) throw new Error("Claude process group missing; reconcile the previous worker before resume");
  try { process.kill(-group, 0); }
  catch (error) { if (error.code === "ESRCH") return; throw error; }
  throw new Error("Claude worker process group is still live; stop the previous worker and its commands before resume");
}

const CLAUDE_BASH_TIMEOUT_MS = "6900000";

function environment(route, source = process.env) {
  const env = { ...source };
  delete env.MONO_ATTEMPT;
  if (route?.credentialEnv || route?.provider?.endpoint) {
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]) delete env[key];
    const credential = route.credentialEnv ? { [route.credentialEnv]: source[route.credentialEnv] } : {};
    Object.assign(env, reviewEnvironment({ engine: "claude", provider: { id: "anthropic", endpoint: null }, ...route }, credential));
  }
  env.BASH_MAX_TIMEOUT_MS ??= CLAUDE_BASH_TIMEOUT_MS;
  env.BASH_DEFAULT_TIMEOUT_MS ??= env.BASH_MAX_TIMEOUT_MS;
  return env;
}

function invocation(entry, { reportsDir, prompt, resume } = {}) {
  const args = [
    "--print", "--verbose", "--output-format", "stream-json", "--input-format", "text",
    resume ? "--resume" : "--session-id", entry.thread_id,
    "--model", entry.model_launch.model_parameter,
    "--effort", entry.model_launch.effort_parameter,
    // MONO-1109: headless --print denies Bash/Edit/MCP calls that would prompt interactively
    // unless full host permissions are granted at launch, without per-machine settings edits.
    "--dangerously-skip-permissions",
  ];
  // MONO-1212: a session plugin replaces the installed one of the same name, so mono:* skills come from the attempt's pinned pack.
  if (entry.packRoot) args.push("--plugin-dir", entry.packRoot);
  if (reportsDir && reportsDir !== entry.worktree) args.push("--add-dir", reportsDir);
  return { command: "claude", args, stdin: prompt };
}

function startIdentity(event) {
  if (event?.type !== "system" || event.subtype !== "init") return null;
  return { thread_id: event.session_id, model: event.model, permissionMode: event.permissionMode,
    apiKeySource: event.apiKeySource, mcp_servers: event.mcp_servers, tools: event.tools };
}
function startupEvent(event, entry, state) {
  if (event?.type === "mono.worker-instance") {
    const mismatch = ["issue", "attempt", "thread_id", "pid"].filter(key => event[key] !== entry[key]);
    if (typeof event.procStart !== "string" || !event.procStart) mismatch.push("procStart");
    if (mismatch.length) throw new Error("Claude journal process identity differs from the launch (" + mismatch.join(", ") + "); inspect retained attempt");
    state.procStart = event.procStart;
  }
  const identity = startIdentity(event);
  if (identity) {
    state.identity = identity;
    if (identity.thread_id !== entry.thread_id) throw new Error("Claude startup session differs from pinned session; inspect retained attempt and retry");
  }
  if (event?.type === "result" && event.is_error === true)
    throw new Error("Claude startup response failed; inspect retained logs");
  if (event?.type === "assistant" && event.session_id === entry.thread_id && state.identity &&
      event.is_error !== true && !event.error && !event.message?.error &&
      Array.isArray(event.message?.content) && event.message.content.length)
    state.response = true;
  return Boolean(state.identity && state.response && state.procStart);
}

const currentLogs = new Map();
const currentLogLimit = 64;

function reduceCurrent(state, event) {
  if (event?.type === "mono.worker-instance") {
    state.instance = event; state.invalid = false; state.calls.clear(); state.result = null; return;
  }
  if (event?.session_id && event.session_id !== state.instance?.thread_id) return;
  if (event?.type === "result" || (event?.type === "system" && event.subtype === "init")) {
    state.calls.clear(); state.result = event.type === "result" ? event : null;
  }
  if (event?.type === "system" && event.subtype === "permission_denied") {
    if (event.tool_use_id) state.calls.delete(event.tool_use_id); else state.calls.clear();
  }
  for (const item of event?.message?.content ?? []) {
    if (item.type === "tool_result") state.calls.delete(item.tool_use_id);
    if (event.type === "assistant" && event.session_id === state.instance?.thread_id && item.type === "tool_use" &&
        item.name === "Bash" && typeof item.id === "string" && item.id) state.calls.set(item.id, item.input);
  }
}

function currentState(entry) {
  let fd;
  try {
    fd = fs.openSync(entry.log, "r");
    const stat = fs.fstatSync(fd);
    let state = currentLogs.get(entry.log);
    // Verify the consumed boundary as well as inode/size: truncation followed
    // by regrowth must not reuse outstanding calls from the replaced content.
    const boundary = state && Buffer.alloc(state.boundary.length);
    const intact = state && stat.size >= state.offset &&
      fs.readSync(fd, boundary, 0, boundary.length, state.offset - boundary.length) === boundary.length && boundary.equals(state.boundary);
    if (!state || state.dev !== stat.dev || state.ino !== stat.ino || !intact) {
      state = { dev: stat.dev, ino: stat.ino, offset: 0, boundary: Buffer.alloc(0), pending: "",
        decoder: new StringDecoder("utf8"), instance: null, invalid: false, calls: new Map(), result: null };
    }
    currentLogs.delete(entry.log);
    currentLogs.set(entry.log, state);
    while (currentLogs.size > currentLogLimit) currentLogs.delete(currentLogs.keys().next().value);
    const buffer = Buffer.alloc(64 * 1024);
    while (state.offset < stat.size) {
      const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - state.offset), state.offset);
      if (!count) break;
      state.offset += count;
      state.boundary = Buffer.from(Buffer.concat([state.boundary, buffer.subarray(0, count)]).subarray(-64));
      state.pending += state.decoder.write(buffer.subarray(0, count));
      let newline;
      while ((newline = state.pending.indexOf("\n")) >= 0) {
        const line = state.pending.slice(0, newline); state.pending = state.pending.slice(newline + 1);
        if (!line.trim()) continue;
        try { reduceCurrent(state, JSON.parse(line)); } catch { state.invalid = true; }
      }
    }
    const instance = state.instance;
    if (state.invalid || state.pending.trim() || state.decoder.lastNeed || state.offset !== stat.size || !instance ||
        ["issue", "attempt", "thread_id", "pid", "procStart"].some(key => instance[key] !== entry[key]) ||
        !entry.thread_id || !entry.procStart || !Number.isInteger(entry.pid)) return null;
    return state;
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function runningCommandState(entry) {
  const state = currentState(entry);
  if (!state?.calls.size) return null;
  const firstCallId = state.calls.keys().next().value;
  return `${entry.thread_id}:${state.instance.pid}:${state.instance.procStart}:${firstCallId}`;
}

function waitingPhase(entry, roundFile) {
  const calls = new Map();
  for (const [id, input] of currentState(entry)?.calls ?? []) {
    const command = input?.command;
    // Plain foreground invocation only. Shell control operators, substitutions
    // and wrapper commands cannot prove that this call blocks the worker.
    if (input?.run_in_background === true || typeof command !== "string" || /[;&|`\n\r$<>]/.test(command)) continue;
    const tokens = command.match(/'[^']*'|"[^"]*"|[^\s'"]+/g)?.map(token => token.replace(/^(['"])(.*)\1$/, "$2")) ?? [];
    if (tokens[0] !== "node" || !entry.packRoot || tokens[1] !== path.join(entry.packRoot, "scripts/delivery-state.mjs") || tokens[2] !== "wait-round") continue;
    if (tokens.length === 5 && tokens[3] === "--request" && tokens[4] === roundFile)
      calls.set(id, { callId: id, issue: entry.issue, attempt: entry.attempt,
        thread_id: entry.thread_id, pid: entry.pid, procStart: entry.procStart });
  }
  return [...calls.values()].at(-1) ?? null;
}

function turnState(entry) {
  const result = currentState(entry)?.result;
  if (result?.session_id !== entry.thread_id) return null;
  return result ? { status: result.is_error === true ? "failed" : "completed", session: entry.thread_id } : null;
}

function attemptUsage(parsed, source) {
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
    // Execution crashes can zero every counter; budget errors omit the response
    // crossing the cap. Neither result proves complete usage, even after resume.
    if (["error_during_execution", "error_max_budget_usd"].includes(value.subtype)) {
      interrupted = true;
      if (Object.values(raw).every(count => count === 0)) continue;
    }
    const usage = { ...zeroUsage(), input_tokens: raw.input_tokens + raw.cache_creation_input_tokens + raw.cache_read_input_tokens,
      cached_input_tokens: raw.cache_read_input_tokens, cache_write_input_tokens: raw.cache_creation_input_tokens, output_tokens: raw.output_tokens };
    if (!Number.isSafeInteger(usage.input_tokens)) { errors.push(`${source}:${line}: invalid input total`); continue; }
    addUsage(total, usage); lastUsage = usage; turns++;
  }
  const status = errors.length ? "unavailable: worker logs contain malformed JSON or invalid turn usage"
    : unfinished || interrupted ? "incomplete: attempt contains interrupted or incomplete turn usage"
    : turns ? "measured" : "unavailable: worker log contains no usage events";
  return { usage: turns ? finalizeUsage(total) : null, lastUsage, turns, counting: "per-turn", status, complete: status === "measured", errors };
}

function readingInputs(event) {
  if (event.type !== "assistant") return null;
  const inputs = [];
  for (const item of event.message?.content ?? []) {
    if (item.type !== "tool_use") continue;
    if (["Read", "Glob", "Grep"].includes(item.name)) inputs.push(...Object.values(item.input ?? {}).filter(value => typeof value === "string"));
    if (item.name === "Bash" && /(?:^|\s)(?:cat|head|tail|sed|rg|grep)(?:\s|$)/.test(item.input?.command ?? "")) inputs.push(item.input.command);
  }
  return inputs.length ? inputs : null;
}

function commandOutput(event) {
  if (event.type !== "user") return null;
  const results = (event.message?.content ?? []).filter(item => item.type === "tool_result");
  return results.length ? results.map(item => typeof item.content === "string" ? item.content
    : (item.content ?? []).map(block => block.text ?? "").join("\n")).join("\n") : null;
}

export const claudeCli = Object.freeze({
  transport: "claude-cli", workerRoles: Object.freeze(["worker-claude", "worker-complex"]), complexRole: "worker-complex",
  linearWrites: true,
  correlatesReports: true, logLiveness: true,
  deliveryDifferences: Object.freeze(["Start acknowledgement stops the worker; the orchestrator applies/read-backs moves and resumes the same session.",
    "Pre-PR review uses external collection on committed heads only; no in-worker review pass."]),
  waitingPhase, runningCommandState, turnState, activityTime: stat => stat.mtimeMs, readLog: readJsonLines, attemptUsage, readingInputs, commandOutput,
  modelMetadata: (event, source) => event.type === "mono.launch" ? { model: event.model, effort: event.effort, source }
    : startIdentity(event) ? { model: event.model, effort: "unavailable: effort is requested, not observed", source } : null,
  journalRunner: "scripts/transports/claude-runner.mjs",
  startupTimeoutMs: 120_000,
  assertStopped, environment, invocation, startIdentity, startupEvent,
});

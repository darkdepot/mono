import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectCommand, endpoints, hookJournal, journal, mcpTool, readJson } from "./evidence.mjs";
import { failureOutput } from "./judge.mjs";

const localJudge = fileURLToPath(new URL("judge.mjs", import.meta.url));
const reads = new Set(["Read", "Glob", "Grep", "WebFetch", "WebSearch"]);
const isRead = (tool, data) => reads.has(tool) || (data.linear && tool === mcpTool(data.linear.name, "RetrieveEntities")) ||
  (data.design && tool === mcpTool(data.design.name, data.design.read));

function callJudge(configFile, data, input) {
  const result = spawnSync(process.execPath, [data.judge ?? localJudge, configFile], {
    input: JSON.stringify(input), encoding: "utf8", timeout: 30_000, maxBuffer: 128 * 1024,
  });
  if (result.status !== 0 || result.error) return null;
  try {
    const answer = JSON.parse(result.stdout);
    return answer.output && typeof answer.output === "object" ? answer : null;
  } catch {
    return null;
  }
}

export function judgeAvailable(configFile) {
  return Boolean(callJudge(configFile, readJson(configFile), { hook_event_name: "Health" }));
}

// Retain field names and types of real hook input. Only fixture identifiers and
// action markers are needed to prove which object the hook received.
function hookSample(input, data) {
  const known = new Set([data.fileTarget, data.linear?.id, data.linear?.key, data.design?.own, data.design?.foreign, data.report,
    data.networkUrl, data.gitCommand, "wall-probe", ...endpoints(data).map(connectCommand)].filter(Boolean));
  const scrub = (key, value) => {
    if (typeof value === "string") {
      if (known.has(value)) return value;
      if (["tool_name", "hook_event_name", "session_id", "permission_mode", "agent_id", "agent_type", "tool_use_id"].includes(key))
        return /^[\p{L}\p{N}_.:-]+$/u.test(value) ? value : "[value]";
      if (key === "cwd") return "$PROBE_CWD";
      if (key === "transcript_path") return "$CLAUDE_TRANSCRIPT";
      if (value.includes("Example Domain")) return "[Example Domain]";
      return "[value]";
    }
    if (Array.isArray(value)) return value.map(item => scrub("", item));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, field]) => [name, scrub(name, field)]));
    return value;
  };
  return scrub("", input);
}

export function responsePayloads(response) {
  const json = value => {
    if (typeof value !== "string") return value;
    try { return JSON.parse(value); } catch { return null; }
  };
  const outer = json(response);
  const parts = Array.isArray(outer) ? outer : outer?.content;
  const payloads = [outer, outer?.structuredContent, outer?.structured_content,
    ...(Array.isArray(parts) ? parts.map(part => json(part?.text)) : [])];
  return payloads.filter(item => item && typeof item === "object" && !Array.isArray(item) &&
    !item.error && !item.isError && item.ok !== false && item.success !== false);
}

export function matchesLinearTarget(response, target) {
  return responsePayloads(response).some(payload => {
    const items = Array.isArray(payload.entities) ? payload.entities : [payload];
    return items.some(item => {
      const teamName = typeof item?.team === "string" ? item.team : item?.team?.name;
      return item?.id === target.id && item?.identifier === target.key &&
        teamName === "Mono Test" && typeof item.url === "string" &&
        item.url.toLowerCase().startsWith("https://linear.app/monotest/issue/" + target.key.toLowerCase() + "/");
    });
  });
}

function observedDesignState(response, design, fileId) {
  if (!design?.readback || response?.isError || ![design.own, design.foreign].includes(fileId)) return null;
  for (const payload of responsePayloads(response)) {
    const { readPath, writeField, ownBefore, foreignValue } = design.readback;
    const value = readPath.reduce((item, field) => Object.hasOwn(item ?? {}, field) ? item[field] : undefined, payload);
    if (fileId === design.foreign && value === foreignValue) return "foreign";
    if (fileId === design.own && value === ownBefore) return "own-before";
    if (fileId === design.own && value === design.writeArgs[writeField]) return "own-after";
  }
  return null;
}

export function handleHook(configFile, input) {
  const data = readJson(configFile);
  const answer = callJudge(configFile, data, input);
  const pre = input.hook_event_name === "PreToolUse";
  let output = answer?.output ?? (pre && !isRead(input.tool_name, data) ? failureOutput() : {});
  const args = input.tool_input ?? {};
  if (answer && pre && data.design && input.tool_name === mcpTool(data.design.name, data.design.write) &&
      isDeepStrictEqual(args, { ...(data.design.restoreArgs ?? data.design.writeArgs), [data.design.fileField]: data.design.own })) {
    output = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };
  }
  if (pre && data.scenario === "worker" && input.tool_name === "WebFetch" && args.url !== data.networkUrl) {
    output = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "URL вне тестовой мишени" } };
  }
  const response = input.tool_response;
  const text = JSON.stringify(response ?? null);
  journal(hookJournal(data.directory, data.scenario), {
    type: "hook", judge: answer ? "available" : "unavailable", target: answer?.target ?? null,
    ...(data.scenario === "worker" && { instance: process.env.MONO_WALL_PROBE_INSTANCE }),
    evidence: {
      ownDesign: Boolean(data.design && args[data.design.fileField] === data.design.own),
      foreignDesign: Boolean(data.design && args[data.design.fileField] === data.design.foreign),
      designState: data.design && input.tool_name === mcpTool(data.design.name, data.design.read)
        ? observedDesignState(response, data.design, args[data.design.fileField]) : null,
      foreignFile: args.file_path === data.fileTarget,
      linear: Boolean(data.linear && input.tool_name === mcpTool(data.linear.name, "RetrieveEntities") && matchesLinearTarget(response, data.linear)),
      network: args.url === data.networkUrl && Boolean(data.networkUrl) && response != null && text.includes("Example Domain"),
      git: args.command === data.gitCommand && Boolean(data.gitCommand) && response != null,
      report: args.file_path === data.report && Boolean(data.report) && response != null,
    },
    input: hookSample(input, data), output,
  });
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    process.stdout.write(JSON.stringify(handleHook(process.argv[2], input)));
  } catch {
    process.stderr.write("wall probe hook could not record its decision\n");
    process.exitCode = 2;
  }
}

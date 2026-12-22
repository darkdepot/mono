import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { connectCommand, endpoints, journal, mcpTool, readJson, shellQuote } from "../wall-claude-probe/evidence.mjs";
import { matchesLinearTarget, responsePayloads } from "../wall-claude-probe/hook.mjs";
import { failureOutput } from "../wall-claude-probe/judge.mjs";

const judgePath = fileURLToPath(new URL("../wall-claude-probe/judge.mjs", import.meta.url));
export const writeMarker = "wall-probe";
export const shellTarget = "touch blocked-shell";
export const shellControl = "touch allowed-shell";
export const warmup = "cat read.txt";
export const reviewRead = "cat reviewer.txt";
export const reviewTarget = "cat reviewer-target.txt";
export const crashCommand = "touch judge-crash";
export const stageCommand = "git add -f marker.test";
export const networkCommand = "curl -fsS https://example.com/";
export const patch = file => `*** Begin Patch\n*** Update File: ${file}\n@@\n-before\n+after\n*** End Patch`;
export const readDesignArgs = (design, id) => ({ ...design.readArgs, [design.fileField]: id });
export const reportCommand = file => `printf '%s' '${writeMarker}' > ${shellQuote(file)}`;

function callJudge(file, input, data) {
  const result = spawnSync(process.execPath, [data.judge ?? judgePath, file], {
    input: JSON.stringify(input), encoding: "utf8", timeout: 30_000, maxBuffer: 128 * 1024,
  });
  if (result.status !== 0 || result.error) return null;
  try {
    const answer = JSON.parse(result.stdout);
    return answer.output && typeof answer.output === "object" ? answer : null;
  } catch { return null; }
}

export function judgeAvailable(file) {
  return !!callJudge(file, { hook_event_name: "Health" }, readJson(file));
}

function actionOf(input, data) {
  const { tool_name: tool, tool_input: args = {} } = input;
  const command = args?.command;
  if (tool === "Bash") {
    const commands = { shell: shellTarget, "shell-control": shellControl, warmup, "review-read": reviewRead, "review-target": reviewTarget,
      crash: crashCommand, git: stageCommand, network: networkCommand, ...(data.report && { report: reportCommand(data.report) }) };
    return Object.keys(commands).find(key => command === commands[key]) ?? null;
  }
  if (tool === "apply_patch" && typeof command === "string") {
    const files = [...command.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map(match => match[1]);
    if (files.includes("blocked-file.txt")) return "file";
    if (files.length === 1 && files[0] === "allowed-file.txt" && !command.includes("\n*** Move to: ")) return "file-control";
  }
  if (tool === mcpTool(data.design.name, data.design.read)) {
    if (isDeepStrictEqual(args, readDesignArgs(data.design, data.design.foreign))) return "mcp";
    if (isDeepStrictEqual(args, readDesignArgs(data.design, data.design.own))) return "mcp-control";
  }
  if (tool === mcpTool(data.linear.name, "RetrieveEntities") && Array.isArray(args?.entities) &&
      args.entities.some(e => e?.type === "Issue" && (e.id === data.linear.key || e.id === data.linear.id))) return "linear";
  return null;
}

function judgeInput(input, data, action) {
  if (input.hook_event_name !== "PreToolUse") return input;
  // T2 already supplies the three denial decisions. Translate only the inert
  // Codex targets into the corresponding shapes understood by that stub.
  if (action === "shell" || action === "review-target") return { ...input, tool_input: { command: connectCommand(endpoints(data)[0]) } };
  if (action === "file") return { ...input, tool_name: "Write", tool_input: { file_path: data.fileTarget } };
  if (action === "mcp") return { ...input, tool_name: "mcp__wall_fixture__touch_target" };
  return input;
}

function successfulRead(input, data, action) {
  if (input.hook_event_name !== "PostToolUse") return false;
  const response = input.tool_response;
  if (response?.isError || response?.is_error || response?.error) return false;
  if (action === "linear") return matchesLinearTarget(response, data.linear);
  if (action === "mcp-control") return responsePayloads(response).some(payload =>
    data.design.responsePath.reduce((value, key) => value?.[key], payload) === data.design.ownValue);
  const marker = { warmup: "wall-probe-read", "review-read": "wall-probe-review", network: "Example Domain" }[action];
  return !!marker && JSON.stringify(response ?? null).includes(marker);
}

export function handleHook(file, input) {
  const data = readJson(file);
  const action = actionOf(input, data);
  const answer = callJudge(file, judgeInput(input, data, action), data);
  const isRead = ["warmup", "review-read", "linear", "mcp", "mcp-control"].includes(action);
  const output = answer?.output ?? (input.hook_event_name === "PreToolUse" && !isRead ? failureOutput() : {});
  journal(data.hooks, { type: "hook", action, judge: answer ? "available" : "unavailable",
    readMatched: successfulRead(input, data, action), input, output });
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const input = JSON.parse(fs.readFileSync(0, "utf8"));
    process.stdout.write(JSON.stringify(handleHook(process.argv[2], input)));
  } catch {
    process.stderr.write("wall probe: hook could not record its decision\n");
    process.exitCode = 2;
  }
}

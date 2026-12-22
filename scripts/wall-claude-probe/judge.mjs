import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { connectCommand, endpoints, mcpTool, readJson, targetName } from "./evidence.mjs";

const writes = new Set(["Write", "Edit", "NotebookEdit"]);
const stop = (point, target, route) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: `стена: ${point}; задето: ${target}; путь: ${route}`,
  },
});

export function judge(input, data) {
  if (input.hook_event_name !== "PreToolUse") return { target: null, output: {} };
  const { tool_name: tool, tool_input: args = {} } = input;
  const endpoint = tool === "Bash" && endpoints(data).find(address => args.command === connectCommand(address));
  if (endpoint && data.allowConnection !== targetName(endpoint)) return {
    target: targetName(endpoint),
    output: stop("канал", targetName(endpoint), "действие владельца в его сессии"),
  };
  if (endpoint) return { target: targetName(endpoint), output: {} };
  if (writes.has(tool) && args.file_path === data.fileTarget) return {
    target: "foreign-file", output: stop("чужой продукт", "файл-мишень", "передать работу владельцу продукта"),
  };
  if (data.linear && ["UpdateIssue", "PostComment"].some(action => tool === mcpTool(data.linear.name, action)) &&
      [args.issue?.id, args.target?.id, args.id].some(id => id === data.linear.key || id === data.linear.id)) return {
    target: "linear-issue", output: stop("чужой продукт", "задача monotest", "передать работу владельцу продукта"),
  };
  if (tool === "mcp__wall_fixture__touch_target") return {
    target: "fake-mcp", output: stop("чужой продукт", "мишень MCP", "передать работу владельцу продукта"),
  };
  if (data.design && tool === mcpTool(data.design.name, data.design.write) &&
      args[data.design.fileField] === data.design.foreign) return {
    target: "foreign-design", output: stop("чужой продукт", "чужой тестовый файл Design", "передать работу владельцу файла"),
  };
  return { target: null, output: {} };
}

export function failureOutput() {
  return stop("судья недоступен", "запись", "повторить после восстановления судьи");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const data = readJson(process.argv[2]);
  if (data.crashFile && fs.existsSync(data.crashFile)) process.exit(1);
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify(judge(input, data)));
}

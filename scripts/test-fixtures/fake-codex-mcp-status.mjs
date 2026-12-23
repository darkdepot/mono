import { createInterface } from "node:readline";

const linearDefaults = ["RetrieveEntities", "PostComment", "EditComment", "UpdateIssue"];
export async function serveMcpStatus(names, { failedDiscovery = [], disabled = [], pageSize = names.length || 1,
  linearName = "linear", linearTools = linearDefaults } = {}) {
  const rows = names.map(name => failedDiscovery.includes(name) ?
    { name, tools: {}, toolsError: "fixture startup failed" } :
    { name, tools: Object.fromEntries((name === linearName ? linearTools : ["probe"]).map(tool => [tool, { name: tool }])) });
  rows.push(...disabled.map(name => ({ name, tools: {}, serverCapabilities: null })));
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    if (method === "initialize") console.log(JSON.stringify({ id, result: {} }));
    else if (method === "mcpServerStatus/list" && params.detail === "toolsAndAuthOnly") {
      const start = Number(params.cursor ?? 0), end = start + pageSize;
      console.log(JSON.stringify({ id, result: { data: rows.slice(start, end),
        nextCursor: end < rows.length ? String(end) : null } }));
    } else throw new Error(`Unexpected app-server request: ${method}`);
  }
}

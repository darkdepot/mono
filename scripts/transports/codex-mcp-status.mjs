import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostProcess } from "../skills-process.mjs";

// Use Codex's runtime inventory. The CLI's mcp list only reads configuration.
export async function codexMcpStatus({ bin, cwd, env, flags }) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-codex-mcp-"));
  const servers = new Map(), cursors = new Set();
  let id = 1;
  const list = (controls, cursor) => controls.send({
    id: ++id, method: "mcpServerStatus/list", params: { detail: "toolsAndAuthOnly", cursor },
  });
  try {
    const run = await hostProcess({
      binary: { command: bin }, args: [...flags, "app-server", "--stdio"], cwd, env,
      trace: path.join(scratch, "stdout"), stderr: path.join(scratch, "stderr"), sent: path.join(scratch, "stdin"),
      timeoutMs: 125_000,
      input: { id, method: "initialize", params: { clientInfo: { name: "mono_codex_worker", version: "1" } } },
      onEvent(event, controls) {
        if (event.id !== id || event.method) return;
        if (id === 1) {
          if (!event.result) return controls.stop("initialize failed");
          controls.send({ method: "initialized" });
          return list(controls);
        }
        const { data, nextCursor } = event.result ?? {};
        if (!Array.isArray(data) || (nextCursor != null && (typeof nextCursor !== "string" || !nextCursor || cursors.has(nextCursor))))
          return controls.stop("incomplete MCP catalog");
        for (const server of data) {
          const { name, tools, toolsError } = server ?? {};
          if (typeof name !== "string" || !name || !tools || typeof tools !== "object" || Array.isArray(tools))
            return controls.stop("invalid MCP catalog entry");
          const prefix = `mcp__${name}__`;
          servers.set(name, toolsError || server.serverCapabilities === null ? [] :
            Object.entries(tools).map(([key, tool]) => {
              const toolName = typeof tool?.name === "string" ? tool.name : key;
              return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;
            }));
        }
        if (nextCursor == null) return controls.complete();
        cursors.add(nextCursor);
        list(controls, nextCursor);
      },
    });
    if (!run.completed || run.code !== 0 || run.failure)
      throw new Error(`Codex MCP startup inventory unavailable (${run.failure?.startsWith("host timeout") ? "timed out" : "app-server did not complete discovery"})`);
    return servers;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

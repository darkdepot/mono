import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toolUrlDigest } from "../settings.mjs";
import { probeEnvironment, userServerLookup } from "./claude-linear.mjs";

function connectorInventory(env) {
  // No project or user settings are loaded. The host CLI lists cloud connectors and their URLs.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mono-claude-mcp-"));
  try {
    const output = execFileSync(env.MONO_CLAUDE_PROBE_BIN || "claude",
      ["--setting-sources", "", "mcp", "list"],
      { cwd: directory, env: probeEnvironment(env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    return [...output.matchAll(/^(claude\.ai [^\r\n]+?):[ \t]+(https?:\/\/\S+)[ \t]+/gmu)]
      .map(([, name, url]) => ({ name, url }));
  } catch {
    throw new Error("Claude MCP inventory unavailable (claude mcp list); inspect the subscription connection and retry");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

export function resolveClaudeTools(tools, { cwd, env = process.env, connectors = connectorInventory(env) }) {
  const configured = userServerLookup({ cwd, home: env.HOME });
  const expected = [], rules = [], definitions = [], missing = [];
  for (const { name, command, args, urlDigest } of tools) {
    const local = command ? { command, args } : configured(name)?.server;
    const localMatches = local && (!urlDigest || (typeof local.url === "string" && toolUrlDigest(local.url) === urlDigest));
    // Select a named connector to discover an implicit address only when there is no matching local definition.
    // With an address pin, the connector's display name is irrelevant.
    const connector = !command && connectors.find(item => urlDigest
      ? toolUrlDigest(item.url) === urlDigest
      : !localMatches && item.name.toLowerCase() === `claude.ai ${name.toLowerCase()}`);
    if (!connector && !localMatches) {
      missing.push(name);
      continue;
    }
    const serverName = connector ? connector.name : name;
    const url = connector ? connector.url : local.url;
    if (url?.includes("*")) throw new Error(`Claude MCP server ${name} has a non-literal URL`);
    const prefix = `mcp__${serverName.replace(/[^a-zA-Z0-9_-]/gu, "_")}__`;
    if (expected.some(item => item.prefix === prefix))
      throw new Error(`Claude MCP server ${name} shares a tool prefix with another allowed server`);
    expected.push({ name, serverName, prefix, connector: Boolean(connector) });
    rules.push(url ? { serverUrl: url } : { serverName: name });
    if (!connector) definitions.push([name, local]);
  }
  return { expected, rules, missing, config: { mcpServers: Object.fromEntries(definitions) } };
}

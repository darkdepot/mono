import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toolUrlDigest } from "../settings.mjs";
import { probeEnvironment, userServerLookup } from "./claude-linear.mjs";

function connectorInventory(env) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mono-claude-mcp-"));
  try {
    // The CLI health-checks its inventory. Exclude local definitions and all stdio commands before that check.
    const home = env.HOME || os.homedir(), userConfig = path.join(home, ".claude.json");
    const definitions = fs.existsSync(userConfig) ? JSON.parse(fs.readFileSync(userConfig, "utf8")).mcpServers : null;
    const settings = path.join(directory, "settings.json");
    fs.writeFileSync(settings, JSON.stringify({
      allowedMcpServers: [{ serverUrl: "https://*" }, { serverUrl: "http://*" }],
      deniedMcpServers: Object.keys(definitions ?? {}).map(serverName => ({ serverName })),
    }), { mode: 0o600 });
    const output = execFileSync(env.MONO_CLAUDE_PROBE_BIN || "claude",
      ["--setting-sources", "", "--settings", settings, "mcp", "list"],
      { cwd: directory, env: probeEnvironment(env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    return [...output.matchAll(/^(claude\.ai [^\r\n]+?):[ \t]+(https?:\/\/\S+)[ \t]+([^\r\n]*)/gmu)]
      .map(([, name, url, status]) => ({ name, url, connected: /✔\s*Connected\b/u.test(status) }));
  } catch {
    throw new Error("Claude MCP inventory unavailable (claude mcp list); inspect the subscription connection and retry");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

export function resolveClaudeLinear(tools, context) {
  const shared = resolveClaudeTools(tools, context);
  const linear = shared.expected.find(item => item.name === "linear");
  if (!linear) throw new Error("linear-unavailable: no Linear connection in Claude Code matches the shared tool list");
  return { shared, connected: linear.connected, linearPath: {
    kind: linear.connector ? "connector" : "mcp", server: { name: linear.serverName, prefix: linear.prefix },
  } };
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
    expected.push({ name, serverName, prefix, connector: Boolean(connector), connected: connector?.connected });
    rules.push(url ? { serverUrl: url } : { serverName: name });
    if (!connector) definitions.push([name, local]);
  }
  return { expected, rules, missing, config: { mcpServers: Object.fromEntries(definitions) } };
}

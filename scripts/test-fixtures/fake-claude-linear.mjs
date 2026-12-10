#!/usr/bin/env node
// Fixture stand-in for `claude` in the MONO-572 Linear path probe (MONO_CLAUDE_PROBE_BIN). MONO_FAKE_CLAUDE_LINEAR is JSON:
// {user: "absent"|"connected"|"auth"|"failed"|"crash", userScope: "User config"|"Local config"|"Project config",
//  connector: "connected"|"absent"|"auth", cwdFile?}; the default is no linear server and a connected claude.ai Linear.
import fs from "node:fs";
const spec = { user: "absent", userScope: "User config (available in all your projects)", connector: "connected",
  ...JSON.parse(process.env.MONO_FAKE_CLAUDE_LINEAR || "{}") };
if (spec.cwdFile) fs.appendFileSync(spec.cwdFile, process.cwd() + "\n");
const [command, sub, name] = process.argv.slice(2);
const status = { connected: "✔ Connected", auth: "! Needs authentication", failed: "✘ Failed to connect" };
if (command === "mcp" && sub === "get") {
  const state = name === "linear" ? spec.user : name === "claude.ai Linear" ? spec.connector : "absent";
  if (state === "crash") { console.error("fixture crash with https://secret.example/token"); process.exit(3); }
  if (state === "absent") { console.error(`No MCP server named "${name}". Configured servers: fixture`); process.exit(1); }
  console.log(`${name}:\n  Scope: ${name === "linear" ? spec.userScope : "claude.ai config"}\n  Status: ${status[state]}`);
} else if (process.argv.includes("mcp") && process.argv.includes("list")) {
  if (spec.connector !== "absent") console.log(`${spec.connectorName ?? "claude.ai Linear"}: https://mcp.linear.app/mcp (HTTP) - ${status[spec.connector]}`);
} else { console.error(`fake claude: unexpected ${process.argv.slice(2).join(" ")}`); process.exit(2); }

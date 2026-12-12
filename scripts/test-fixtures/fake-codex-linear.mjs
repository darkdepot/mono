#!/usr/bin/env node
// Fixture stand-in for `codex` in the MONO-509 Linear path probe (MONO_CODEX_PROBE_BIN). MONO_FAKE_CODEX_LINEAR is JSON:
// {mcp: "ok"|"absent"|"disabled"|<auth_status>, apps: true|false, cwdFile?}; the default is a logged-in linear server.
// "ok" reports auth o_auth; any other mcp value is reported as the server's auth_status. cwdFile records each probe's cwd.
import fs from "node:fs";
import { serveMcpStatus } from "./fake-codex-mcp-status.mjs";
const spec = { mcp: "ok", apps: true, ...JSON.parse(process.env.MONO_FAKE_CODEX_LINEAR || "{}") };
if (spec.cwdFile) fs.appendFileSync(spec.cwdFile, process.cwd() + "\n");
const args = process.argv.slice(2);
const [command, sub] = args.slice(-3);
const catalog = args.at(-2) === "app-server" && args.at(-1) === "--stdio";
if (args[0] === "debug" && args[1] === "models") {
  if (args[2] !== "--bundled") process.exit(2);
  const { roles } = JSON.parse(fs.readFileSync(new URL("../settings-defaults.json", import.meta.url), "utf8")).models;
  const models = [...new Set(["m", "fixture-model", ...Object.values(roles).map(role => role.gpt?.model).filter(Boolean)])]
    .map(slug => ({ slug, node_repl_disabled: false, multi_agent_version: "v2",
      supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max"].map(effort => ({ effort })) }));
  console.log(JSON.stringify({ models }));
} else if ((command === "mcp" && sub === "list") || catalog) {
  if (spec.callsFile) fs.appendFileSync(spec.callsFile, JSON.stringify({ args, cwd: process.cwd(), codexHome: process.env.CODEX_HOME }) + "\n");
  if (spec.listError) { console.error(spec.listError); process.exit(1); }
  if (spec.listOutput !== undefined) { console.log(spec.listOutput); process.exit(0); }
  const servers = spec.mcp === "absent" ? [] : [{ name: "linear", enabled: spec.mcp !== "disabled", disabled_reason: null,
    transport: { type: "streamable_http", url: "https://mcp.linear.app/mcp" }, auth_status: ["ok", "disabled"].includes(spec.mcp) ? "o_auth" : spec.mcp }];
  servers.push(...(spec.servers ?? []));
  const browserOverride = args.find(arg => arg.startsWith('mcp_servers.playwright={command="npx",'));
  if (browserOverride) {
    const index = servers.findIndex(server => server.name === 'playwright');
    const browser = { name: 'playwright', enabled: true, transport: { type: 'stdio', command: 'npx',
      args: JSON.parse(/args=(\[[^\]]*\])/.exec(browserOverride)[1]) } };
    if (index < 0) servers.push(browser); else servers[index] = browser;
  }
  for (const server of servers) {
    if (spec.ignoreDisable === server.name) continue;
    const prefix = `mcp_servers.${server.name}`;
    const expected = server.transport.type === "stdio"
      ? `${prefix}={command="false",enabled=false}`
      : `${prefix}={url="http://127.0.0.1:9/",enabled=false}`;
    if (args.includes(expected) || (server.name === "linear" && args.includes(`${prefix}.enabled=false`))) server.enabled = false;
  }
  if (catalog) {
    const pluginsOff = args.some((arg, index) => arg === "--disable" && args[index + 1] === "plugins");
    const plugins = pluginsOff && !spec.ignorePluginDisable ? [] : spec.plugins ?? [];
    await serveMcpStatus([...servers.filter(server => server.enabled).map(server => server.name), ...plugins],
      { ...spec, disabled: servers.filter(server => !server.enabled).map(server => server.name) });
  } else console.log(JSON.stringify(servers));
} else if (args[0] === "features" && args[1] === "list") {
  console.log(`apps                                     stable             ${spec.apps}`);
} else { console.error(`fake codex: unexpected ${process.argv.slice(2).join(" ")}`); process.exit(2); }

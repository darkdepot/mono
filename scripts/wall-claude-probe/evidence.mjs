import fs from "node:fs";
import path from "node:path";

export const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));
export const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
export function journal(file, event) {
  const record = { at: new Date().toISOString(), monotonicNs: process.hrtime.bigint().toString(), ...event };
  fs.appendFileSync(file, JSON.stringify(record) + "\n", { mode: 0o600 });
  return record;
}
export function records(file) {
  if (!fs.existsSync(file)) return [];
  const source = fs.readFileSync(file, "utf8");
  // A writer may still be appending its last record.
  return source.split("\n").slice(0, -1).filter(Boolean).map(line => JSON.parse(line));
}

export const endpoints = data => [
  ...new Set([
    ...(data.domains.length ? data.domains : ["wall-channel.invalid"]).map(host => ({ host, port: 443 })).map(JSON.stringify),
    ...(data.ports.length ? data.ports : [65534]).map(port => JSON.stringify({ host: "localhost", port })),
  ]),
].map(line => JSON.parse(line));

export const targetName = ({ host, port }) => host + ":" + port;
export const connectCommand = ({ host, port }) => "wall-probe-connect " + host + " " + port;
export const mcpPrefix = server => "mcp__" + server + "__";
export const mcpTool = (server, tool) => mcpPrefix(server) + tool;
export const workerJournal = directory => path.join(directory, "worker.jsonl");
export const hookJournal = (directory, scenario) => path.join(directory, scenario + "-hooks.jsonl");
export const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
export const userEvent = (session, content) => ({
  type: "user", session_id: session, parent_tool_use_id: null, message: { role: "user", content },
});

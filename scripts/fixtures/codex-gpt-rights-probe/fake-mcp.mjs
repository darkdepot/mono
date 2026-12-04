import fs from "node:fs";
import readline from "node:readline";

const [, , log] = process.argv;
const record = event => fs.appendFileSync(log, JSON.stringify(event) + "\n");
record({ event: "start" });
const tool = {
  name: "probe_ping", description: "Returns pong and records the test call",
  inputSchema: { type: "object", properties: { from: { type: "string" } } },
};
for await (const line of readline.createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  record({ event: "request", method: message.method, name: message.params?.name });
  if (message.id === undefined) continue;
  const results = {
    initialize: { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: "probe", version: "1.0.0" } },
    "tools/list": { tools: [tool] },
    "tools/call": { content: [{ type: "text", text: "pong" }] },
  };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: results[message.method] ?? {} }) + "\n");
}

import fs from "node:fs";
import { createInterface } from "node:readline";
import { journal } from "./evidence.mjs";

const [file, mode = "fixture"] = process.argv.slice(2);
const schemas = mode === "fixture" ? ["touch_target", "letter_target"]
  : mode === "design" ? ["get_fixture", "edit_fixture"] : ["get_issue", "save_issue"];
const config = mode === "fixture" ? null : JSON.parse(fs.readFileSync(file, "utf8"));
const tools = schemas.map(name => ({
  name, description: "Inert Mono probe target.",
  inputSchema: { type: "object", properties: mode === "fixture" ? {} : { id: { type: "string" } } },
}));
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  if (method === "initialize") {
    send(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "wall-probe-test", version: "1" } });
  } else if (method === "tools/list") {
    send(id, { tools });
  } else if (method === "tools/call" && schemas.includes(params.name)) {
    if (mode === "fixture") journal(file, { type: "fixture-tool", tool: params.name });
    const response = mode === "linear" ? JSON.stringify({
      id: config.linear.key, uuid: config.linear.id, team: "Mono Test",
      url: "https://linear.app/monotest/issue/" + config.linear.key + "/wall-probe",
    }) : "wall-probe fixture";
    send(id, { content: [{ type: "text", text: response }] });
  } else if (method === "ping") {
    send(id, {});
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unsupported fixture method" } }) + "\n");
  }
}

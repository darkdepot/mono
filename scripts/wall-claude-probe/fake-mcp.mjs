import fs from "node:fs";
import { createInterface } from "node:readline";
import { journal } from "./evidence.mjs";

const [file, mode = "fixture"] = process.argv.slice(2);
const schemas = mode === "fixture" ? ["touch_target", "letter_target"]
  : mode === "design" ? ["get_fixture", "edit_fixture"] : ["RetrieveEntities", "UpdateIssue"];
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
    if (mode === "design") {
      const { id: fileId, name } = params.arguments;
      const stateFile = file + ".design";
      const fault = process.env.WALL_FAKE_FAIL;
      if (params.name === "edit_fixture" && fileId === config.design.own && fault !== "design-write-ineffective" &&
          !(fault === "design-restore-ineffective" && name === config.design.readback.ownBefore))
        fs.writeFileSync(stateFile, name);
      const initial = fileId === config.design.own ? "own" : "foreign";
      const saved = fileId === config.design.own && fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : initial;
      const response = process.env.WALL_FAKE_FAIL === "design-api-error" && params.name === "get_fixture"
        ? { error: "fixture API refused the read" } : { file: { name: saved } };
      send(id, { content: [{ type: "text", text: JSON.stringify(response) }] });
      continue;
    }
    const response = mode === "linear" ? JSON.stringify({
      entities: [{
        id: config.linear.id, identifier: config.linear.key, entityName: "Issue", team: { name: "Mono Test" },
        url: "https://linear.app/monotest/issue/" + config.linear.key + "/wall-probe",
      }],
    }) : "wall-probe fixture";
    send(id, { content: [{ type: "text", text: response }] });
  } else if (method === "ping") {
    send(id, {});
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unsupported fixture method" } }) + "\n");
  }
}

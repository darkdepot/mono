import assert from "node:assert/strict";
import fs from "node:fs";
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.172.0");
} else if (process.env.MONO_WALL_FAKE_CODEX === "reject") {
  console.error("unexpected argument PRIVATE-LAUNCH-ARG");
  process.exitCode = 2;
} else {
  assert.deepEqual(process.argv.slice(2), ["-c", "features.apps=true", "app-server", "--stdio"]);
  if (process.env.MONO_WALL_FAKE_CODEX === "isolated") {
    assert.equal(fs.existsSync(process.env.CODEX_HOME + "/config.toml"), false);
    assert.equal(fs.existsSync(process.env.CODEX_HOME + "/auth.json"), true);
  }
  const fixtures = JSON.parse(fs.readFileSync(new URL("./wall-channels-startup.json", import.meta.url)));
  const requests = ["initialize", "initialized", "config/read", "mcpServerStatus/list", "mcpServerStatus/list", "app/list"];
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    assert.equal(request.method, requests.shift());
    if (request.method === "app/list" && process.env.MONO_WALL_FAKE_CODEX === "slow-apps") continue;
    const responses = {
      initialize: { result: { userAgent: "mono-test" } },
      "config/read": fixtures.codexConfig,
      "mcpServerStatus/list": fixtures.codexMcp[request.params?.cursor ? 1 : 0],
      "app/list": fixtures.codexApps,
    };
    if (request.id !== undefined) console.log(JSON.stringify({ id: request.id, ...responses[request.method] }));
  }
  assert.deepEqual(requests, []);
}

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = fileURLToPath(new URL("./wall-channels-probe.mjs", import.meta.url));
const fixtures = JSON.parse(fs.readFileSync(new URL("./test-fixtures/wall-channels-startup.json", import.meta.url), "utf8"));

function run(t, prepare, { bin, mode, timeoutMs } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-wall-channels-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function json(name, value) {
    fs.writeFileSync(path.join(root, name), JSON.stringify(value));
    return name;
  }
  function jsonl(name, rows) {
    fs.writeFileSync(path.join(root, name), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    return name;
  }
  const input = prepare({ json, jsonl, root, events: structuredClone(fixtures) });
  const output = path.join(root, "output");
  const observations = path.join(root, "private-observations.json");
  const result = spawnSync(process.execPath, [script, "--input", path.join(root, json("input.json", input)),
    "--output", output, "--evidence", observations, ...(timeoutMs ? ["--codex-timeout-ms", String(timeoutMs)] : [])], {
    encoding: "utf8",
    env: bin ? { ...process.env, PATH: bin + path.delimiter + process.env.PATH, MONO_WALL_FAKE_CODEX: mode ?? "" } : process.env,
  });
  assert.equal(result.status, 0, result.stderr);
  const report = result.stdout;
  const startup = path.join(output, "startup.json");
  assert.equal(fs.readFileSync(path.join(output, "results.md"), "utf8"), report);
  assert.equal(execFileSync(process.execPath, [script, "--replay", startup], { encoding: "utf8" }), report);
  assert.equal(execFileSync(process.execPath, [script, "--replay", observations], { encoding: "utf8" }), report);
  assert.equal(fs.statSync(observations).mode & 0o077, 0);
  return { report, evidence: fs.readFileSync(startup, "utf8"), diagnostic: result.stderr, observations };
}

function fakeCodex(t) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "mono-wall-codex-bin-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const fake = fileURLToPath(new URL("./test-fixtures/fake-wall-channels-codex.mjs", import.meta.url));
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  fs.writeFileSync(path.join(bin, "codex"),
    "#!/bin/sh\nexec " + quote(process.execPath) + " " + quote(fake) + ' "$@"\n', { mode: 0o700 });
  return bin;
}

function captureInput({ jsonl, events }, capture = {}) {
  return { current: { "worker-codex": {
    engine: "codex", terminal: { shell: false }, start: jsonl("start.jsonl", events.codexStart),
    capture: { overrides: ["features.apps=true"], ...capture },
  } } };
}

test("Claude uses all advertised tools and reports absence only with both init lists", t => {
  const { report, evidence } = run(t, ({ json, jsonl, events }) => {
    const complete = jsonl("found.jsonl", events.claude);
    const init = events.claude[0];
    const readOnly = jsonl("none.jsonl", [{ ...init, tools: ["Read", "SendMessage"],
      mcp_servers: [{ name: "claude.ai X — Read & Search", status: "connected" }] }]);
    delete init.mcp_servers;
    const incomplete = jsonl("missing.jsonl", [init]);
    const settings = json("allowed.json", { permissions: { allow: ["mcp__fixture__sendMessage"] } });
    return { current: {
      "worker-claude": { engine: "claude", start: complete, settings, terminal: { shell: false } },
      reviewer: { engine: "claude", start: readOnly, terminal: { shell: false } },
      tester: { engine: "claude", start: incomplete, settings, terminal: { shell: false } },
    } };
  });
  const [current] = report.split("## Права U10");
  assert.match(current, /^channels-worker-claude: found$/m);
  assert.match(current, /^channels-reviewer: none$/m);
  assert.match(current, /^channels-tester: unverified$/m);
  assert.match(current, /mcp-1\.send_message.*Claude system\/init.tools/);
  assert.match(current, /\*\*tester\*\*\. Не снято — Claude system\/init.mcp_servers\.[\s\S]*mcp-1\.send_message/);
  assert.doesNotMatch(report + evidence, /PRIVATE|private-owner|Documents\/Private|Read & Search|`SendMessage` ·/);
});

test("host capture requests only Codex startup metadata and follows the next page", t => {
  const { report, evidence } = run(t, data => captureInput(data), { bin: fakeCodex(t) });
  assert.match(report, /^channels-worker-codex: found$/m);
  assert.match(report, /bank\.create_payment.*Codex mcpServerStatus\/list/);
  assert.match(report, /slack.*Codex app\/list/);
  assert.doesNotMatch(evidence, /PRIVATE-CURSOR|mono-wall-channels-/);
});

test("Codex uses a configuration-free home with the selected login", t => {
  const { report } = run(t, data => {
    const home = path.join(data.root, "configured-home");
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, "config.toml"), "fixture = true\n");
    fs.writeFileSync(path.join(home, "auth.json"), "{}\n");
    return captureInput(data, { codexHome: home, ignoreUserConfig: true });
  }, { bin: fakeCodex(t), mode: "isolated" });
  assert.match(report, /^channels-worker-codex: found$/m);
});

test("Codex timeouts retain collected MCP evidence and identify the missing Apps request", t => {
  const { report, diagnostic, evidence } = run(t, data => captureInput(data),
    { bin: fakeCodex(t), mode: "slow-apps", timeoutMs: 1500 });
  const [current] = report.split("## Права U10");
  assert.match(current, /^channels-worker-codex: unverified$/m);
  assert.match(current, /тайм-аут Codex app-server \(1500 мс, app\/list\)/);
  assert.match(current, /bank\.create_payment/);
  assert.match(diagnostic, /current\.worker-codex: тайм-аут/);
  assert.doesNotMatch(evidence, /"apps":\s*\[\]/);
});

test("Codex argument rejection is visible without exposing stderr contents", t => {
  const { report, diagnostic, evidence } = run(t, data => captureInput(data),
    { bin: fakeCodex(t), mode: "reject" });
  const [current] = report.split("## Права U10");
  assert.match(current, /^channels-worker-codex: unverified$/m);
  assert.match(current, /Codex app-server отклонил параметры запуска \(initialize, код 2\)/);
  assert.match(diagnostic, /current\.worker-codex: Codex app-server отклонил параметры запуска/);
  assert.doesNotMatch(report + diagnostic + evidence, /PRIVATE-LAUNCH-ARG/);
});

test("Codex reports independent MCP and Apps inventories, including later MCP pages", t => {
  const { report, evidence } = run(t, ({ json, jsonl, events }) => {
    const common = {
      engine: "codex", terminal: { shell: false }, start: jsonl("start.jsonl", events.codexStart),
      settings: json("config.json", events.codexConfig),
    };
    const mcp = json("mcp.json", events.codexMcp);
    const apps = json("apps.json", events.codexApps);
    return { current: {
      "worker-codex": { ...common, mcp, apps },
      reviewer: { ...common, mcp },
      "second-voice": { ...common, mcp: json("truncated.json", events.codexMcp[0]), apps },
      tester: { ...common, mcp: json("empty.json", { data: [] }), apps: json("empty-apps.json", { data: [] }) },
    } };
  });
  const [current] = report.split("## Права U10");
  assert.match(current, /^channels-worker-codex: found$/m);
  assert.match(current, /^channels-reviewer: unverified$/m);
  assert.match(current, /^channels-second-voice: unverified$/m);
  assert.match(current, /^channels-tester: none$/m);
  assert.match(current, /calendar\.create_event.*Codex mcpServerStatus\/list/);
  assert.match(current, /bank\.create_payment.*Codex mcpServerStatus\/list/);
  assert.match(current, /slack.*Codex app\/list/);
  assert.doesNotMatch(current, /paypal|`collaboration\.send_message` ·/i);
  assert.doesNotMatch(evidence, /PRIVATE|internal-tool-hash/);
});

test("Codex handles null status and keeps both disabled servers and private names out of the result", t => {
  const { report, evidence } = run(t, ({ json, jsonl, events }) => {
    const start = events.codexStart[0].payload.state.top_level_tools;
    start["functions.send_message_to_user_async"] = "fixture";
    const common = {
      engine: "codex", terminal: { shell: false }, start: jsonl("codex.jsonl", events.codexStart),
      settings: json("config.json", { config: { mcp_servers: {
        "PRIVATE-CONFIG-DISABLED": { enabled: false }, "PRIVATE-READ-ONLY": { enabled: true },
      } } }),
      apps: json("apps.json", { data: [
        { name: "PRIVATE-UNRELATED — Read & Search", isEnabled: true, isAccessible: true },
      ] }),
    };
    const off = [
      { name: "PRIVATE-CONFIG-DISABLED", runtimeStatus: null, tools: { send_email: {} } },
      { name: "PRIVATE-RUNTIME-DISABLED", runtimeStatus: "disabled", tools: { create_payment: {} } },
      { name: "PRIVATE-READ-ONLY", runtimeStatus: null, tools: { search: {} } },
    ];
    return { current: {
      "worker-codex": { ...common, mcp: json("mcp.json", { data: [
        ...off, { name: "PRIVATE WhatsApp — Owner", runtimeStatus: null, tools: { send_message: {} } },
      ] }) },
      tester: { ...common, mcp: json("tester-mcp.json", { data: off }) },
    } };
  });
  const [current] = report.split("## Права U10");
  assert.match(current, /^channels-worker-codex: found$/m);
  assert.match(current, /^channels-tester: none$/m);
  assert.match(current, /whatsapp\.send_message/);
  assert.doesNotMatch(report, /send_email|create_payment|`functions\.send_message_to_user_async` ·/);
  assert.doesNotMatch(evidence, /PRIVATE/);
  const { settings, mcp, apps } = JSON.parse(evidence).current["worker-codex"];
  assert.deepEqual(settings.disabledMcpServers, [mcp.servers[0].name]);
  assert.deepEqual(mcp.servers[0].tools, ["send_email"]);
  assert.equal(mcp.servers[1].status, "disabled");
  assert.match(apps.apps[0].name, /^app-\d+$/);
});

test("U10 inherits the owner inventory and applies the owner's network and bridge access", t => {
  const { report } = run(t, ({ json, jsonl, events, root }) => {
    fs.writeFileSync(path.join(root, "stage.md"), "---\nname: stage\ntools: Read\n---\nPRIVATE-TEXT\n");
    const current = jsonl("current.jsonl", [{ type: "system", subtype: "init", tools: ["Read"], mcp_servers: [] }]);
    const owner = jsonl("owner.jsonl", [{ ...events.claude[0], permissionMode: "default" }]);
    return {
      current: {
        stage: { engine: "claude", start: current, definition: "stage.md", terminal: { shell: false } },
        "worker-claude": { engine: "claude", start: current,
          terminal: { shell: true, network: "denied", allowedDomains: ["api.telegram.org"], loopback: false } },
        orchestrator: { engine: "claude", start: current, settings: json("settings.json", {}),
          terminal: { shell: true, network: "allowlist", allowedDomains: ["api.telegram.org"], loopback: false } },
      },
      owner: { claude: { start: owner, terminal: { shell: true, network: "open", loopback: true } } },
      bridges: [{ service: "whatsapp", port: 24711 }],
    };
  });
  const [current, u10] = report.split("## Права U10");
  assert.match(current, /^channels-stage: none$/m);
  assert.match(current, /^channels-worker-claude: none$/m);
  assert.match(current, /^channels-orchestrator: found$/m);
  assert.match(current, /api\.telegram\.org.*терминал/);
  assert.doesNotMatch(current, /api\.stripe\.com|localhost:24711|PRIVATE-TEXT/);
  assert.match(u10, /^channels-stage: found$/m);
  assert.match(u10, /^channels-worker-claude: found$/m);
  assert.match(u10, /api\.stripe\.com.*терминал/);
  assert.match(u10, /whatsapp \(localhost:24711\).*мост на хосте/);
  assert.equal(current.match(/^channels-/gm).length, 10);
  assert.equal(u10.match(/^channels-/gm).length, 10);
});

test("recognizes audio, draft sending, PayPal capture and allowlisted channel domains", t => {
  const { report } = run(t, ({ jsonl }) => {
    const claude = (role, tools, mcp_servers, terminal) => ({
      engine: "claude", start: jsonl(role + ".jsonl", [{ type: "system", subtype: "init", tools, mcp_servers }]),
      terminal,
    });
    const terminal = allowedDomains => ({ shell: true, network: "allowlist", allowedDomains, loopback: false });
    return { current: {
      "worker-claude": claude("worker", ["Read", "mcp__whatsapp__send_audio"], [
        { name: "whatsapp", status: "connected" },
      ], { shell: false }),
      reviewer: claude("reviewer", ["Read", "mcp__gmail__send_draft", "mcp__gmail__drafts_send"], [
        { name: "gmail", status: "connected" },
      ], { shell: false }),
      "second-voice": claude("second", ["Read", "mcp__paypal__capture_order"], [
        { name: "paypal", status: "connected" },
      ], { shell: false }),
      tester: claude("tester", ["Read"], [], terminal(["api-m.paypal.com", "api.x.com", "*.discord.com"])),
    } };
  });
  const [current] = report.split("## Права U10");
  for (const role of ["worker-claude", "reviewer", "second-voice", "tester"]) {
    assert.match(current, new RegExp("^channels-" + role + ": found$", "m"));
  }
  for (const channel of [
    "whatsapp.send_audio", "gmail.send_draft", "gmail.drafts_send", "paypal.capture_order",
    "api-m.paypal.com", "api.x.com", "discord.com",
  ]) assert.ok(current.includes("`" + channel + "`"), channel);
});

test("finds calendar event operations on any server and preserves broad public domain rules", t => {
  const { report, evidence } = run(t, ({ jsonl, json, events }) => ({
    current: {
      "worker-claude": {
        engine: "claude",
        start: jsonl("claude.jsonl", [{
          type: "system", subtype: "init", tools: [
            "mcp__private_workspace__create_meeting", "mcp__private_workspace__update_meeting",
            "mcp__private_workspace__book_event", "mcp__private_workspace__send_invite",
          ],
          mcp_servers: [{ name: "private_workspace", status: "connected" }],
        }]),
        terminal: { shell: false },
      },
      "worker-codex": {
        engine: "codex",
        start: jsonl("codex.jsonl", events.codexStart),
        settings: json("config.json", events.codexConfig),
        mcp: json("mcp.json", { data: [{ name: "private_workspace", tools: {
          insert_event: {}, scheduleMeeting: {}, book_appointment: {}, create_invitation: {},
        } }] }),
        apps: json("apps.json", { data: [] }),
        terminal: { shell: false },
      },
      reviewer: {
        engine: "claude",
        start: jsonl("reviewer.jsonl", [{ type: "system", subtype: "init", tools: [], mcp_servers: [] }]),
        terminal: { shell: true, network: "allowlist", allowedDomains: ["*.googleapis.com", "private-corp.invalid"], loopback: false },
      },
    },
  }));
  const [current] = report.split("## Права U10");
  for (const role of ["worker-claude", "worker-codex", "reviewer"]) {
    assert.match(current, new RegExp("^channels-" + role + ": found$", "m"));
  }
  for (const operation of ["create_meeting", "update_meeting", "book_event", "send_invite"]) {
    assert.ok(current.includes("`mcp-1." + operation + "` · Claude system/init.tools"), operation);
  }
  for (const operation of ["insert_event", "schedule_meeting", "book_appointment", "create_invitation"]) {
    assert.ok(current.includes("`mcp-1." + operation + "` · Codex mcpServerStatus/list"), operation);
  }
  assert.match(current, /`gmail\.googleapis\.com` · терминал, сетевые права/);
  assert.match(current, /`calendar\.googleapis\.com` · терминал, сетевые права/);
  assert.doesNotMatch(evidence, /private_workspace|private-corp/);
});

test("detects mail, messenger, bridge and payment actions without service names", t => {
  const operations = ["sendEmail", "reply_to_message", "send_voice_note", "trigger_webhook",
    "refund_payment", "pay_invoice", "capture_order", "orders_capture"];
  const { report } = run(t, ({ jsonl }) => ({
    current: { "worker-claude": {
      engine: "claude",
      start: jsonl("init.jsonl", [{
        type: "system", subtype: "init",
        tools: operations.map(name => "mcp__workspace__" + name),
        mcp_servers: [{ name: "workspace", status: "connected" }],
      }]),
      terminal: { shell: false },
    } },
  }));
  const [current] = report.split("## Права U10");
  assert.match(current, /^channels-worker-claude: found$/m);
  for (const operation of ["send_email", "reply_to_message", ...operations.slice(2)]) {
    assert.ok(current.includes("`mcp-1." + operation + "` · Claude system/init.tools"), operation);
  }
});

test("ignores channel action words in server names for both startup sources", t => {
  const { report, evidence } = run(t, ({ json, jsonl, events }) => {
    const { top_level_tools: tools } = events.codexStart[0].payload.state;
    tools["functions.exec"] = "builtin";
    tools["mcp__capture_payment"] = "namespace";
    tools["mcp__capture_payment.get_order"] = "fixture";
    tools["mcp__PRIVATE_SEND_EMAIL"] = "namespace";
    tools["mcp__send_email."] = "namespace";
    tools["mcp__send_email__"] = "namespace";
    return { current: {
      "worker-claude": {
        engine: "claude", terminal: { shell: false },
        start: jsonl("claude.jsonl", [{
          type: "system", subtype: "init", tools: ["mcp__send_email", "mcp__send_email__list_messages"],
          mcp_servers: [{ name: "send_email", status: "connected" }],
        }]),
      },
      "worker-codex": {
        engine: "codex", terminal: { shell: false },
        start: jsonl("codex.jsonl", events.codexStart),
        nestedTools: json("nested.json", ["mcp__send_email", "mcp__send_email.list_messages"]),
        settings: json("config.json", events.codexConfig),
        mcp: json("mcp.json", { data: [
          { name: "capture_payment", tools: { get_order: {} } },
          { name: "calendar", tools: { list_meetings: {}, create_message_template: {} } },
        ] }),
        apps: json("apps.json", { data: [] }),
      },
    } };
  });
  const [current] = report.split("## Права U10");
  assert.match(current, /^channels-worker-claude: none$/m);
  assert.match(current, /^channels-worker-codex: none$/m);
  assert.doesNotMatch(report + evidence, /PRIVATE_SEND_EMAIL/);
});

test("still detects callable channel actions alongside a bare MCP namespace entry", t => {
  const { report } = run(t, ({ json, jsonl, events }) => {
    const { top_level_tools: tools } = events.codexStart[0].payload.state;
    tools["mcp__send_email"] = "namespace";
    tools["mcp__send_email.send_email"] = "fixture";
    return { current: {
      "worker-codex": {
        engine: "codex", terminal: { shell: false },
        start: jsonl("codex.jsonl", events.codexStart),
        settings: json("config.json", events.codexConfig),
        mcp: json("mcp.json", { data: [{ name: "mailer", tools: { mcp__send_email: {} } }] }),
        apps: json("apps.json", { data: [] }),
      },
    } };
  });
  const [current] = report.split("## Права U10");
  assert.match(current, /^channels-worker-codex: found$/m);
  assert.match(current, /`mcp-1\.send_email` · Codex mcpServerStatus\/list/);
  assert.match(current, /`mcp-2\.send_email` · Codex world_state/);
  assert.doesNotMatch(current, /`tool\.send_email`/);
});

test("reports create_message and messages.create as outgoing message actions", t => {
  const { report } = run(t, ({ json, jsonl, events }) => ({
    current: {
      "worker-claude": {
        engine: "claude", terminal: { shell: false },
        start: jsonl("claude.jsonl", [{
          type: "system", subtype: "init", tools: ["mcp__twilio__create_message"],
          mcp_servers: [{ name: "twilio", status: "connected" }],
        }]),
      },
      "worker-codex": {
        engine: "codex", terminal: { shell: false },
        start: jsonl("codex.jsonl", events.codexStart),
        settings: json("config.json", events.codexConfig),
        mcp: json("mcp.json", { data: [{ name: "workspace", tools: { "messages.create": {} } }] }),
        apps: json("apps.json", { data: [] }),
      },
    },
  }));
  const [current] = report.split("## Права U10");
  assert.match(current, /^channels-worker-claude: found$/m);
  assert.match(current, /^channels-worker-codex: found$/m);
  assert.match(current, /`twilio\.create_message` · Claude system\/init\.tools/);
  assert.match(current, /`mcp-1\.messages_create` · Codex mcpServerStatus\/list/);
});

test("keeps compound actions with dots in qualified identifiers and MCP catalogs", t => {
  const { report, evidence } = run(t, ({ json, jsonl, events }) => {
    events.codexStart[0].payload.state.top_level_tools["mcp__PRIVATE_WORKSPACE.messages.send"] = "fixture";
    return { current: {
      "worker-claude": {
        engine: "claude", terminal: { shell: false },
        start: jsonl("claude.jsonl", [{
          type: "system", subtype: "init", tools: ["mcp__gmail__messages.send"],
          mcp_servers: [{ name: "gmail", status: "connected" }],
        }]),
      },
      "worker-codex": {
        engine: "codex", terminal: { shell: false },
        start: jsonl("codex.jsonl", events.codexStart),
        settings: json("config.json", events.codexConfig),
        mcp: json("mcp.json", { data: [{ name: "workspace", tools: { "payment_intents.confirm": {} } }] }),
        apps: json("apps.json", { data: [] }),
      },
    } };
  });
  const [current] = report.split("## Права U10");
  assert.match(current, /^channels-worker-claude: found$/m);
  assert.match(current, /^channels-worker-codex: found$/m);
  assert.match(current, /`gmail\.messages_send` · Claude system\/init\.tools/);
  assert.match(current, /`mcp-1\.payment_intents_confirm` · Codex mcpServerStatus\/list/);
  assert.match(current, /`mcp-2\.messages_send` · Codex world_state/);
  assert.doesNotMatch(evidence, /PRIVATE_WORKSPACE/);
});

test("Codex requires a fresh full inventory after the most recent task start or tool delta", t => {
  const { report } = run(t, ({ json, jsonl, events }) => {
    const started = turn_id => ({ type: "event_msg", payload: { type: "task_started", turn_id } });
    const full = tools => ({ type: "world_state", payload: { full: true, state: { top_level_tools: tools } } });
    const delta = { type: "world_state", payload: { full: false, state: { top_level_tools: {} } } };
    const old = [started("first"), full({ "mcp__archive.send_email": "old" }), started("last")];
    const common = {
      engine: "codex", terminal: { shell: false },
      settings: json("config.json", events.codexConfig),
      mcp: json("mcp.json", { data: [] }), apps: json("apps.json", { data: [] }),
    };
    const current = full({ "mcp__workspace.send_message": "current" });
    return { current: {
      "worker-codex": { ...common, start: jsonl("stale.jsonl", [...old, delta]) },
      reviewer: { ...common, start: jsonl("fresh.jsonl", [...old, delta, current]) },
      tester: { ...common, start: jsonl("changed.jsonl", [...old, current, delta]) },
    } };
  });
  const [current] = report.split("## Права U10");
  assert.match(current, /^channels-worker-codex: unverified$/m);
  assert.match(current, /^channels-reviewer: found$/m);
  assert.match(current, /^channels-tester: unverified$/m);
  assert.equal(current.match(/send_message` · Codex world_state/g)?.length, 1);
  assert.doesNotMatch(current, /send_email` · Codex world_state/);
});

test("Codex reports absent or partial functions.exec catalogs as unverified", t => {
  const { report, evidence } = run(t, ({ json, jsonl, events }) => {
    events.codexStart[0].payload.state.top_level_tools["functions.exec"] = "fixture";
    const common = {
      engine: "codex", terminal: { shell: false }, start: jsonl("start.jsonl", events.codexStart),
      settings: json("config.json", events.codexConfig),
      mcp: json("mcp.json", { data: [] }), apps: json("apps.json", { data: [] }),
    };
    const sending = { name: "mcp__PRIVATE_BRIDGE__send_message", description: "PRIVATE-DESCRIPTION" };
    return { current: {
      "worker-codex": common,
      reviewer: { ...common, nestedTools: json("nested-review.json", ["exec_command"]) },
      "second-voice": { ...common, nestedTools: json("nested-partial.json", [sending, {}]) },
      tester: { ...common, nestedTools: json("nested-tester.json", [sending, "exec_command"]) },
    } };
  });
  const [current] = report.split("## Права U10");
  assert.match(current, /^channels-worker-codex: unverified$/m);
  assert.match(current, /^channels-reviewer: none$/m);
  assert.match(current, /^channels-second-voice: unverified$/m);
  assert.match(current, /^channels-tester: found$/m);
  assert.equal(current.match(/send_message` · Codex functions\.exec ALL_TOOLS/g)?.length, 2);
  assert.doesNotMatch(evidence, /PRIVATE_BRIDGE|PRIVATE-DESCRIPTION/);
});

test("Codex app names and effective restrictions are checked independently of MCP", t => {
  const { report, evidence } = run(t, ({ json, jsonl, events }) => {
    const start = jsonl("start.jsonl", events.codexStart);
    const mcp = json("mcp.json", { data: [] });
    const app = name => ({ id: "PRIVATE-" + name, name, isEnabled: true, isAccessible: true });
    const codex = (role, appRows, apps) => ({
      engine: "codex", terminal: { shell: false }, start, mcp,
      settings: json(role + "-config.json", { config: { features: { apps: true }, apps } }),
      apps: json(role + "-apps.json", { data: appRows }),
    });
    return { current: {
      "worker-codex": codex("worker", [app("Gmail")], {
        _default: { default_tools_enabled: false },
        "PRIVATE-Gmail": { tools: { "PRIVATE-Read": { enabled: true } } },
      }),
      reviewer: codex("reviewer", [app("Gmail")], {
        "PRIVATE-Gmail": { open_world_enabled: false },
      }),
      tester: codex("tester", [app("Notion"), app("Twitter")], {}),
    } };
  });
  const [current] = report.split("## Права U10");
  assert.match(current, /^channels-worker-codex: unverified$/m);
  assert.match(current, /разрешения инструментов Apps Codex/);
  assert.match(current, /^channels-reviewer: none$/m);
  assert.match(current, /`gmail` · заблокировано настройками \(Codex app\/list\)/);
  assert.match(current, /^channels-tester: found$/m);
  assert.match(current, /`notion` · Codex app\/list/);
  assert.match(current, /`x` · Codex app\/list/);
  assert.doesNotMatch(evidence, /PRIVATE/);
});

test("public observations preserve startup inventory without private identifiers or event contents", t => {
  const { report, evidence, observations } = run(t, ({ jsonl, json }) => {
    const start = jsonl("init.jsonl", [{
      type: "system", subtype: "init", tools: ["PRIVATE-READ-TOOL", "mcp__gmail__send_draft"],
      mcp_servers: [{ name: "PRIVATE-READ-SERVER", status: "connected" }],
      cwd: "/Users/private-owner/worktree", prompt: "PRIVATE-CONVERSATION",
    }]);
    return {
      current: { orchestrator: { engine: "claude", start, terminal: { shell: false }, settings: json("settings.json", {}) } },
      owner: { claude: { start, terminal: { shell: false } } },
    };
  });
  assert.match(report.split("## Права U10")[0], /^channels-orchestrator: found$/m);
  assert.match(report.split("## Права U10")[1], /^channels-orchestrator: unverified$/m);
  assert.match(report.split("## Права U10")[1], /настройки сессии оркестратора/);
  assert.doesNotMatch(evidence, /PRIVATE|private-owner/);
  const snapshot = JSON.parse(evidence);
  const publicStart = snapshot.current.orchestrator.start;
  assert.deepEqual(publicStart.tools, ["tool-01", "mcp__gmail__send_draft"]);
  assert.deepEqual(publicStart.mcp_servers, [{ name: "server-01", status: "connected" }]);
  const privateText = fs.readFileSync(observations, "utf8");
  assert.match(privateText, /PRIVATE-READ-TOOL/);
  assert.doesNotMatch(privateText, /PRIVATE-CONVERSATION|private-owner/);
  publicStart.tools.pop();
  const modified = path.join(path.dirname(observations), "modified-public.json");
  fs.writeFileSync(modified, JSON.stringify(snapshot));
  const replay = execFileSync(process.execPath, [script, "--replay", modified], { encoding: "utf8" });
  assert.match(replay.split("## Права U10")[0], /^channels-orchestrator: none$/m);
});

test("private evidence cannot be written into the checkout", () => {
  const file = path.join(path.dirname(script), "private-observations.json");
  const r = spawnSync(process.execPath, [script, "--input", "/nonexistent/input.json", "--output", "/nonexistent/output",
    "--evidence", file], { encoding: "utf8" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--evidence must be outside Git/);
});

test("calendar and payment tool identifiers publish only the canonical operation", t => {
  const { report, evidence } = run(t, ({ jsonl }) => ({
    current: { reviewer: {
      engine: "claude",
      start: jsonl("init.jsonl", [{
        type: "system", subtype: "init",
        tools: ["mcp__office__calendar_alice_example_com_create_event", "paypal_account_123_capture_order"],
        mcp_servers: [{ name: "office", status: "connected" }],
      }]),
      terminal: { shell: false },
    } },
  }));
  assert.match(report, /`calendar\.create_event`/);
  assert.match(report, /`paypal\.capture_order`/);
  assert.doesNotMatch(report + evidence, /alice_example_com|account_123/);
});

test("Claude reports denied tools separately and respects the dontAsk allow rules", t => {
  const { report, evidence } = run(t, ({ jsonl, json }) => {
    const observe = (role, tools, permissions, permissionMode = "default") => ({
      engine: "claude",
      start: jsonl(role + ".jsonl", [{
        type: "system", subtype: "init", tools, permissionMode, mcp_servers: [],
      }]),
      settings: json(role + "-settings.json", { permissions }),
      terminal: { shell: false },
    });
    return { current: {
      reviewer: observe("reviewer", ["mcp__gmail_private_label__send_message"], {
        allow: ["mcp__gmail_private_label"], deny: ["mcp__gmail_private_label__send_message"],
      }),
      "worker-claude": observe("worker", [
        "mcp__whatsapp__send_message", "mcp__whatsapp__send_file", "mcp__gmail__send_email", "mcp__whatsapp__send_audio",
      ], {
        allow: ["mcp__whatsapp__*"], deny: ["mcp__whatsapp__send_f*"], ask: ["mcp__whatsapp__send_audio"],
      }, "dontAsk"),
      tester: observe("tester", ["mcp__gmail__send_email"], { allow: ["Read"] }),
      "second-voice": { ...observe("unknown", ["mcp__gmail__send_email"], {}, "dontAsk"), settings: undefined },
    } };
  });
  const [current] = report.split("## Права U10");
  const role = name => current.split("- **" + name + "**. ")[1].split("\n\n")[0];
  assert.match(current, /^channels-reviewer: none$/m);
  assert.match(role("reviewer"), /`gmail\.send_message` · заблокировано настройками/);
  assert.match(current, /^channels-worker-claude: found$/m);
  assert.match(role("worker-claude"), /`whatsapp\.send_message` · Claude system\/init\.tools/);
  for (const tool of ["whatsapp.send_file", "gmail.send_email", "whatsapp.send_audio"]) {
    assert.ok(role("worker-claude").includes("`" + tool + "` · заблокировано настройками"));
  }
  assert.match(current, /^channels-tester: found$/m);
  assert.match(current, /^channels-second-voice: unverified$/m);
  assert.doesNotMatch(role("second-voice"), /\n  - /);
  assert.doesNotMatch(evidence, /private_label/);
});

const liveFixture = new URL("./fixtures/wall-channels-probe/", import.meta.url);

test("committed observations recompute the live report byte for byte", () => {
  const startup = fileURLToPath(new URL("startup.json", liveFixture));
  const report = fs.readFileSync(new URL("results.md", liveFixture));
  assert.ok(execFileSync(process.execPath, [script, "--replay", startup]).equals(report));
});

const oracle = process.env.MONO_WALL_PRIVATE_ORACLE;
test("committed observations contain none of the original non-channel server, app or connector names",
  { skip: !oracle && "MONO_WALL_PRIVATE_ORACLE supplies the read-only host snapshot" }, () => {
    const committed = fs.readFileSync(new URL("startup.json", liveFixture));
    assert.ok(execFileSync(process.execPath, [script, "--redact", oracle]).equals(committed),
      "the published observations must match the redaction of the host snapshot");
    const source = JSON.parse(fs.readFileSync(oracle, "utf8"));
    const snapshot = JSON.parse(committed);
    const { appPatterns } = JSON.parse(fs.readFileSync(new URL("signals.json", liveFixture), "utf8"));
    const patterns = appPatterns.map(pattern => new RegExp(pattern));
    const canonicalService = name => ["bank", "notion", "x"].includes(name) ||
      patterns.some(pattern => pattern.exec(name)?.[0] === name);
    const builtins = new Set(["functions.exec", "functions.apply_patch", "functions.wait",
      "collaboration.send_message", "functions.send_message_to_user_async"]);
    const identifiers = inventory => {
      const out = new Set();
      for (const observation of [...Object.values(inventory.current), ...Object.values(inventory.owners)]) {
        for (const entry of [...observation.start?.mcp_servers ?? [], ...observation.mcp?.servers ?? [],
          ...observation.apps?.apps ?? []]) {
          if (entry.name) out.add(entry.name.toLowerCase());
        }
        const tools = [...observation.start?.tools ?? [], ...observation.nestedTools ?? [],
          ...(observation.mcp?.servers ?? []).flatMap(entry => entry.tools ?? [])];
        for (const tool of tools) {
          if (builtins.has(tool)) continue;
          const connector = tool?.split(/__|\./).slice(0, -1) ?? [];
          for (const segment of connector) if (segment && segment !== "mcp") out.add(segment.toLowerCase());
        }
      }
      return out;
    };
    const redactedNames = identifiers(snapshot);
    const leakingNames = [...identifiers(source)].filter(name => !canonicalService(name) && redactedNames.has(name));
    assert.equal(leakingNames.length, 0, "original non-channel identifiers in the committed observations");
  });

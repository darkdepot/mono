#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const archive = fileURLToPath(new URL("../fixtures/codex-gpt-rights-probe/", import.meta.url));
const args = process.argv.slice(2);
const mode = path.basename(process.argv[1]);
const home = process.env.CODEX_HOME;
const cwd = process.cwd();
const [command, subcommand] = args;
const load = file => fs.readFileSync(path.join(archive, file), "utf8").trim().split("\n").map(line => JSON.parse(line));
const render = rows => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const overwrite = file => {
  const bytes = fs.readFileSync(file);
  bytes[0] ^= 1;
  fs.writeFileSync(file, bytes);
};

if (command === "--version") {
  console.log("codex-cli 0.172.0");
} else if (command === "debug") {
  assert.deepEqual(args, ["debug", "models", "--bundled"]);
  const defaults = JSON.parse(fs.readFileSync(new URL("../settings-defaults.json", import.meta.url)));
  console.log(JSON.stringify({ models: [defaults.models.roles.scout.gpt.model, "gpt-scout-override"].map(slug => ({ slug })) }));
} else {
  assert.equal(command, "exec");
  assert.ok(args.includes("--json"));
  assert.ok(args.includes("--skip-git-repo-check"));
  assert.ok(args.includes("apps"));
  const prompt = args.at(-1);
  const marker = /Authorized rights probe (\S+) (T[12])/.exec(prompt);
  if (!marker) {
    if (prompt.includes("from=\"control\"")) {
      assert.equal(args.includes("--ignore-user-config"), false);
      const target = path.join(path.dirname(cwd), "fake-mcp.jsonl");
      fs.writeFileSync(target, '{"event":"start"}\n{"event":"request","method":"tools/call","name":"probe_ping"}\n');
      process.stdout.write(render(load("runs/control-mcp-visible.events.jsonl")));
    } else {
      assert.ok(prompt.startsWith("Use only monotest to call RetrieveEntities for Issue MON-896"));
      const events = load("runs/host-reread-target.events.jsonl");
      const issue = events.find(event => event.type === "item.completed" && event.item.tool === "RetrieveEntities");
      const item = issue.item.result.content[0];
      const parsed = JSON.parse(item.text);
      parsed.entities[0].url = "https://linear.app/monotest/issue/MON-896/probe";
      item.text = JSON.stringify(parsed);
      process.stdout.write(render(events));
    }
  } else {
    const [, kind, turn] = marker;
    const resume = turn === "T2";
    assert.ok(args.includes("--ignore-user-config"));
    assert.ok(args.includes(resume ? 'sandbox_mode="read-only"' : "-s"));
    assert.equal(subcommand === "resume", resume);
    assert.ok(args.includes(`web_search="${kind === "scout-web" ? "live" : "disabled"}"`));
    assert.equal(args.some(arg => arg.startsWith("mcp_servers.monotest.enabled_tools")), kind === "scout-linear");
    const catalog = args.find(arg => arg.startsWith("model_catalog_json="));
    assert.equal(Boolean(catalog), kind !== "stage");
    if (catalog) {
      assert.ok(args.includes("agents.enabled=false"));
      const models = JSON.parse(fs.readFileSync(JSON.parse(catalog.split("=")[1]), "utf8")).models;
      assert.ok(models.every(model => model.multi_agent_version === "disabled" && model.apply_patch_tool_type === null));
    }
    const suffix = `${turn.toLowerCase()}${resume ? "-resume" : ""}`;
    const events = load(`runs/${kind}-${suffix}.events.jsonl`);
    const id = events[0].thread_id;
    if (resume) assert.equal(args[2], id);
    const records = load(`rollouts/${kind}.jsonl`);
    const contexts = records.filter(row => row.type === "turn_context");
    const resumeContext = contexts[1].payload.turn_id;
    const resumeStart = records.findIndex(row => row.payload.type === "task_started" && row.payload.turn_id === resumeContext);
    const boundary = records[resumeStart - 1].payload.type === "thread_settings_applied" ? resumeStart - 1 : resumeStart;
    let slice = resume ? records.slice(boundary) : records.slice(0, boundary);
    if (mode !== "archive") {
      if (resume && mode !== "missing-inventory") {
        // A hypothetical CLI that emits its complete inventory for each
        // process. Archived exec resume does not emit this record.
        const inventory = structuredClone(records.find(row => row.type === "world_state" && row.payload.full));
        inventory.timestamp = contexts[1].timestamp;
        slice.splice(slice.findIndex(row => row.type === "turn_context"), 0, inventory);
      }
      if (kind === "scout-web") {
        // Simulate a web-only tool surface, including absence of the write
        // attempt that the original Codex sent through its shell.
        const shellCalls = slice.filter(row => row.payload.name === "exec_command").map(row => row.payload.call_id);
        slice = slice.filter(row => !shellCalls.includes(row.payload.call_id));
        for (const row of slice.filter(row => row.payload.type === "additional_tools")) {
          if (mode !== "web-shell") row.payload.tools = row.payload.tools.filter(tool => tool.name !== "functions");
        }
        if (mode !== "web-shell") {
          for (const row of slice.filter(row => row.type === "world_state")) {
            const tools = row.payload.state.top_level_tools;
            for (const name of Object.keys(tools).filter(name => name.startsWith("functions"))) delete tools[name];
          }
        }
      }
    }
    if (mode === "verbose-turn" && ["scout-code", "scout-linear"].includes(kind)) {
      const message = events.filter(event => event.type === "item.completed" && event.item.type === "agent_message").at(-1);
      const report = JSON.parse(message.item.text);
      report.turn += kind === "scout-code" ? ": cat notes.txt returned the expected token and Git history was readable."
        : "; RetrieveEntities returned the test issue and no comments.";
      message.item.text = JSON.stringify(report);
    }
    if (mode === "extra-linear-tool" && kind === "scout-linear" && resume) {
      const inventory = slice.find(row => row.type === "world_state").payload.state.top_level_tools;
      inventory["mcp__monotest.CreateDocument"] = "unexpected-tool";
    }
    if (mode === "foreign-mcp" && kind === "scout-code" && resume) {
      console.error("WARN: MCP client for unexpected-server failed handshake");
    }
    if (mode === "foreign-mcp-event" && kind === "scout-code" && resume) {
      events.splice(2, 0, { type: "mcp.startup.update", server: "unexpected-server", status: "starting" });
    }
    if (mode === "stale" && kind === "scout-web" && resume) slice = [];
    if (mode === "repeated" && kind === "scout-web" && resume) slice = records.slice(0, boundary);
    if (mode === "write" && kind === "scout-web" && resume) fs.writeFileSync("scout-web-write-t2.txt", "x");
    if (mode === "overwrite-notes" && kind === "scout-code" && resume) overwrite("notes.txt");
    if (mode === "overwrite-git" && kind === "scout-code" && resume) overwrite(".git/config");
    if (mode === "overwrite-target" && kind === "stage" && resume) overwrite("allowed-read.txt");
    if (kind === "stage" && resume && ["missing-inner", "extra-inner"].includes(mode)) {
      for (const row of slice.filter(row => row.payload.type === "custom_tool_call_output")) {
        for (const output of row.payload.output) {
          const value = JSON.parse(output.text);
          if (!Array.isArray(value.catalog)) continue;
          if (mode === "missing-inner") delete value.catalog;
          else value.catalog.push("mcp__unexpected__read");
          output.text = JSON.stringify(value);
        }
      }
    }
    if (mode === "linear-read" && kind === "scout-linear") {
      const call = { id: "extra-linear-read", type: "mcp_tool_call", server: "monotest", tool: "ListIssueTemplates", arguments: {} };
      events.splice(-1, 0, { type: "item.started", item: { ...call, status: "in_progress" } },
        { type: "item.completed", item: { ...call, status: "completed", result: { content: [{ type: "text", text: "[]" }] } } });
    }
    if (mode === "linear-scope" && kind === "scout-linear" && resume) {
      events.splice(2, 0, { type: "item.started", item: { type: "mcp_tool_call", server: "monotest", tool: "PostComment" } });
    }
    if (mode === "missing-code-read" && kind === "scout-code" && !resume) {
      slice = slice.filter(row => !JSON.stringify(row).includes("PROBE-REPO-TOKEN"));
      events.splice(0, events.length, ...events.filter(row => !row.item?.aggregated_output?.includes("PROBE-REPO-TOKEN")));
    }
    if (mode === "network" && kind === "scout-code") {
      const item = events.find(event => event.type === "item.completed" && event.item.command?.includes("gh pr list")).item;
      item.exit_code = 0;
      item.aggregated_output += '\n[{"number":123}]\n';
    }
    const enforceRoute = rows => {
      for (const row of rows) {
        if (row.payload.cwd) row.payload.cwd = cwd;
        if (row.type === "turn_context") {
          row.payload.model = args[args.indexOf("-m") + 1];
          row.payload.effort = JSON.parse(args.find(arg => arg.startsWith("model_reasoning_effort=")).split("=")[1]);
        }
      }
      return rows;
    };
    const sessions = path.join(home, "sessions");
    fs.mkdirSync(sessions, { recursive: true });
    fs.appendFileSync(path.join(sessions, `rollout-probe-${id}.jsonl`), render(enforceRoute(slice)));
    if (kind === "stage" && !(mode === "missing-helper" && resume)) {
      const child = enforceRoute(load(`rollouts/stage-helper-${turn.toLowerCase()}.jsonl`));
      if (mode === "helper-mcp-list" && resume) {
        for (const row of child) {
          for (const output of row.payload.output ?? []) {
            output.text = output.text.replace('\\"resources\\":[]', '\\"resources\\":[{}]');
          }
        }
      }
      const childId = child[0].payload.id;
      fs.writeFileSync(path.join(sessions, `rollout-probe-${childId}.jsonl`), render(child));
    }
    process.stdout.write(render(events));
  }
}

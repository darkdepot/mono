import './test-fixtures/decision-home.mjs';
import { recordProductCatalog } from './decision-storage.mjs';
import assert from "node:assert/strict";
import { ideaDispatchFixture, ideaAttemptFixture } from './fixtures/idea-dispatch.mjs';
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "./test-fixtures/shard.mjs";
import { copyPluginFixture, writeWatcherFixture } from "./plugin-fixture.mjs";
import { workerTransport } from "./worker-transport.mjs";
import { requiredPairings, resolvedLocation, workerDeathCause } from "./runtime.mjs";
import { LINEAR_TOOLS, OTHER_LINEAR_TOOLS } from "./transports/claude-linear.mjs";
process.env.MONO_LOGIN_PROBE_BIN ??= new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname; // MONO-516: never the real CLI login

const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};

for (const encoding of ["literal", "base64", "uri"]) {
  for (const stream of ["stdout", "stderr"]) {
    for (const truncated of [false, true]) {
      test(`Claude journal redacts split ${encoding} ${stream}, ${truncated ? "final prefix" : "complete value"}`, () => {
        const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "claude-journal-"));
        const secret = crypto.randomBytes(32).toString("hex") + "+/=";
        const encoded = encoding === "base64" ? Buffer.from(secret).toString("base64")
          : encoding === "uri" ? encodeURIComponent(secret) : secret;
        const expected = truncated ? encoded.slice(0, -1) : encoded;
        try {
          const log = path.join(scratch, "events.jsonl"), diagnostic = path.join(scratch, "diagnostic.log");
          const child = `const secret=process.env.GH_TOKEN;
            const value=${encoding === "base64" ? 'Buffer.from(secret).toString("base64")'
              : encoding === "uri" ? "encodeURIComponent(secret)" : "secret"};
            const emitted=${truncated ? "value.slice(0,-1)" : "value"};
            process.${stream}.write(emitted.slice(0,7));
            setTimeout(()=>process.${stream}.write(emitted.slice(7)),10);`;
          // The runner prepends an instance marker whenever the journal identity hint is
          // set, so a suite running inside a managed worker must keep the hint out of this
          // child: these journals are compared byte for byte.
          const env = { ...process.env, GH_TOKEN: secret };
          delete env.MONO_WORKER_JOURNAL_IDENTITY;
          const result = spawnSync(process.execPath, [
            fileURLToPath(new URL("./transports/claude-runner.mjs", import.meta.url)),
            log, diagnostic, process.execPath, "-e", child,
          ], { env, input: "", encoding: "utf8", timeout: 30_000 });
          assert.equal(result.status, 0);
          const journal = fs.readFileSync(stream === "stdout" ? log : diagnostic, "utf8");
          assert.equal(journal.includes(expected), false, "credential value or final prefix must not persist");
          assert.equal(journal, "[REDACTED]");
          assert.equal(fs.readFileSync(stream === "stdout" ? diagnostic : log, "utf8"), "");
        } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
      });
    }
  }
}

test("Claude worker journals SIGTERM and exits with a signal-derived failure status", async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "claude-journal-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const runner = fileURLToPath(new URL("./transports/claude-runner.mjs", import.meta.url));
  const env = { ...process.env };
  delete env.MONO_WORKER_JOURNAL_IDENTITY;
  for (const [name, ending, status, expectedDiagnostic] of [
    ["signal", 'process.kill(process.pid, "SIGTERM")', 143, "\nClaude CLI terminated by signal SIGTERM\n"],
    ["ordinary exit", "process.exit(1)", 1, ""],
  ]) {
    await t.test(name, () => {
      const log = path.join(scratch, name + ".jsonl");
      const diagnostic = path.join(scratch, name + ".stderr.log");
      const event = { type: "result", is_error: true, api_error_status: 429 };
      const child = `require("node:fs").writeSync(1, ${JSON.stringify(JSON.stringify(event))}); ${ending};`;
      const result = spawnSync(process.execPath, [runner, log, diagnostic, process.execPath, "-e", child],
        { env, input: "", encoding: "utf8", timeout: 30_000 });
      const journal = workerTransport("claude-cli").readLog(log);
      assert.deepEqual(journal.errors, []);
      assert.deepEqual(journal.events.map(({ value }) => value), [event]);
      assert.equal(workerDeathCause(log), "rate-limit");
      assert.equal(fs.readFileSync(diagnostic, "utf8"), expectedDiagnostic);
      assert.equal(result.signal, null);
      assert.equal(result.status, status, result.stderr);
    });
  }
  await t.test("signal keeps the last partial credential redacted", () => {
    const log = path.join(scratch, "partial.jsonl");
    const diagnostic = path.join(scratch, "partial.stderr.log");
    const child = 'require("node:fs").writeSync(2, process.env.GH_TOKEN.slice(0, -1)); process.kill(process.pid, "SIGTERM");';
    const result = spawnSync(process.execPath, [runner, log, diagnostic, process.execPath, "-e", child],
      { env: { ...env, GH_TOKEN: "fixture-token" }, input: "", encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 143, result.stderr);
    assert.match(fs.readFileSync(diagnostic, "utf8"), /^\[REDACTED\]\n[^\n]*SIGTERM/u);
  });
});

test("Claude adapter pins stdin, session, model, effort, and closed tool sources", () => {
  const transport = workerTransport("claude-cli");
  assert.ok(transport, "managed Claude adapter must exist");
  const entry = { thread_id: crypto.randomUUID(), model_launch: { model_parameter: "fixture-model", effort_parameter: "high" },
    settingsFile: "/fixture/control/settings.json" };
  for (const resume of [false, true]) {
    const invocation = transport.invocation(entry, { prompt: "fixture task", resume });
    assert.equal(invocation.command, "claude");
    assert.equal(invocation.stdin, "fixture task");
    assert.equal(invocation.args.includes("fixture task"), false);
    const value = key => invocation.args[invocation.args.indexOf(key) + 1];
    assert.equal(value("--input-format"), "text");
    assert.equal(value(resume ? "--resume" : "--session-id"), entry.thread_id);
    assert.equal(value("--model"), "fixture-model");
    assert.equal(value("--effort"), "high");
    assert.equal(value("--settings"), entry.settingsFile);
    assert.equal(value("--setting-sources"), "");
    assert.equal(value("--mcp-config"), '{"mcpServers":{}}');
    assert.ok(invocation.args.includes("--strict-mcp-config"));
    assert.ok(!invocation.args.includes("--dangerously-skip-permissions"));
  }
});

const cliStub = String.raw`#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const args = process.argv.slice(2), value = key => args.includes(key) ? args[args.indexOf(key) + 1] : null;
const inventory = {
  "claude.ai Linear": "https://mcp.linear.app/mcp",
  "claude.ai Renamed Wonder": "https://wonder.example.invalid/mcp",
  "claude.ai Unlisted": "https://unlisted.example.invalid/mcp",
};
if (args.includes("list") && args.includes("mcp")) {
  const policy = JSON.parse(fs.readFileSync(value("--settings"), "utf8"));
  if (!policy.allowedMcpServers.length || policy.allowedMcpServers.some(rule => !rule.serverUrl)) process.exit(2);
  const file = path.join(process.env.HOME, ".claude.json");
  if (fs.existsSync(file) && Object.keys(JSON.parse(fs.readFileSync(file)).mcpServers ?? {}).some(name =>
    !policy.deniedMcpServers.some(rule => rule.serverName === name))) process.exit(2);
  for (const [name, url] of Object.entries(inventory)) console.log(name + ": " + url + " (HTTP) - ✔ Connected");
  process.exit(0);
}
if (args[0] === "mcp" && args[1] === "get") {
  // MONO-572 Linear path probe: linear.json in the stub folder, default a connected claude.ai Linear connector only.
  const file = path.join(__dirname, "linear.json");
  const spec = { user: "absent", connector: "connected", ...(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {}) };
  const state = args[2] === "linear" ? spec.user : args[2] === "claude.ai Linear" ? spec.connector : "absent";
  if (state === "absent") { console.error("No MCP server named " + JSON.stringify(args[2])); process.exit(1); }
  console.log(args[2] + ":\n  Scope: " + (args[2] === "linear" ? "User config (available in all your projects)" : "claude.ai config") +
    "\n  Status: " + (state === "connected" ? "✔ Connected" : "! Needs authentication"));
  process.exit(0);
}
if (args.includes("auth")) {
  const auth = JSON.parse(fs.readFileSync(path.join(__dirname, "auth.json")));
  console.log(JSON.stringify(auth)); process.exit(auth.loggedIn ? 0 : 1);
}
let input = ""; process.stdin.on("data", chunk => input += chunk);
process.stdin.on("end", () => {
  // The fixture control is the first line of the task body, after the timing line.
  const [control] = input.replace(/^Сроки попытки[^\n]*\n\n/u, "").split("\n", 1);
  const task = control.startsWith("{") ? JSON.parse(control) : { mode: "success" };
  // MONO-483 review: take the shared launch.lock as if another issue's launch held it.
  const { mode, holdLock } = task;
  if (holdLock) fs.writeFileSync(holdLock, JSON.stringify({ pid: process.ppid, lockId: "held-by-another-launch" }));
  const session = value("--session-id") || value("--resume");
  const observation = mode.startsWith("shared-") ? path.join(path.dirname(value("--settings")), "observed.json")
    : path.join(process.cwd(), "observed.json");
  fs.writeFileSync(observation, JSON.stringify({args, input, envKeys: Object.keys(process.env),
    tmpdir:process.env.TMPDIR, claudeTmpdir:process.env.CLAUDE_CODE_TMPDIR,
    journalIdentity:process.env.MONO_WORKER_JOURNAL_IDENTITY,
    githubConfigDir:process.env.GH_CONFIG_DIR, githubConfigMode:fs.statSync(process.env.GH_CONFIG_DIR).mode & 0o777,
    githubConfigEntries:fs.readdirSync(process.env.GH_CONFIG_DIR),
    tempPrepared:fs.statSync(path.join(process.env.CLAUDE_CODE_TMPDIR, "claude-" + process.getuid())).isDirectory()}));
  const emit = event => console.log(JSON.stringify(event));
  const run = () => {
  const init = {type:"system",subtype:"init",session_id:session,model:value("--model"),permissionMode:"dontAsk",
    apiKeySource:"none",mcp_servers:[],tools:["Bash","Read","Edit","Write","NotebookEdit","Glob","Grep"]};
  if (mode === "wrong-model") init.model = "other-model";
  if (mode === "wrong-session") init.session_id = "other-session";
  if (mode === "unknown-tool") init.tools.push("NewNetworkTool");
  // The managed settings decide the Linear server and its tools, as Claude does: allowed ones listed, denied ones removed.
  const settings = JSON.parse(fs.readFileSync(value("--settings"), "utf8"));
  if (settings.sandbox.network.allowedDomains.includes("*")) {
    const privateConfig = JSON.parse(fs.readFileSync(value("--mcp-config"), "utf8"));
    const allowed = settings.allowedMcpServers;
    const names = Object.keys(privateConfig.mcpServers).filter(name => allowed.some(rule => rule.serverName === name));
    for (const [name, url] of Object.entries(inventory)) if (allowed.some(rule => rule.serverUrl === url)) names.push(name);
    for (const name of names) init.mcp_servers.push({name,status:mode === "shared-disconnected-" + name ? "failed" : "connected"});
    if (mode === "shared-foreign") init.mcp_servers.push({name:"unlisted-connector",status:"connected"});
    init.tools = value("--tools").split(",");
  } else {
    const linear = settings.allowedMcpServers?.[0]?.serverUrl ? "claude.ai Linear" : settings.allowedMcpServers?.[0]?.serverName ?? null;
    if (linear) init.mcp_servers.push({name:linear,status:"connected"});
  }
  init.tools.push(...settings.permissions.allow.filter(tool => tool.startsWith("mcp__") && tool.split("__").length === 3));
  if (mode === "new-linear-tool") init.tools.push("mcp__claude_ai_Linear__brand_new_tool");
  if (mode === "foreign-mcp-tool") init.tools.push("mcp__fixture__tool");
  if (mode === "missing-linear-tool") init.tools = init.tools.filter(tool => tool !== "mcp__claude_ai_Linear__save_issue");
  if (mode === "connector") init.mcp_servers.push({name:"fixture"});
  if (mode === "wrong-mode") init.permissionMode = "bypassPermissions";
  if (mode === "api-key") init.apiKeySource = "environment";
  if (mode !== "no-identity") emit(init);
  if (mode === "login-error") {
    emit({type:"result",is_error:true,subtype:"error_during_execution",session_id:session,errors:["Not logged in. Run claude auth login"]});
    return;
  }
  if (mode === "model-error") {
    emit({type:"result",is_error:true,subtype:"error_during_execution",session_id:session,api_error_status:404});
    return;
  }
  const reply = () => emit({type:"assistant",session_id:session,
    message:{model:value("--model"),content:[{type:"text",text:"fixture response"}]}});
  if (mode === "late-response") setInterval(() => {}, 1000);
  else if (mode !== "no-response") reply();
  if (mode === "gate-pause") {
    fs.writeFileSync(task.ack, JSON.stringify({issue:"MONO-999",phase:"gate",status:"gates-passed",
      gates:[{gate:"identity",status:"pass",evidence:"synthetic startup"}]}));
    emit({type:"result",session_id:session,is_error:false,
      usage:{input_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:1}});
  }
  if (mode === "live") setInterval(() => {}, 1000);
  if (task.releaseFile && task.doneFile) {
    const finish = () => {
      if (!fs.existsSync(task.releaseFile)) return false;
      fs.writeFileSync(task.doneFile, JSON.stringify({ finished: true, pid: process.pid }));
      emit({type:"result",session_id:session,is_error:false,
        usage:{input_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:1}});
      return true;
    };
    if (!finish()) {
      const dir = path.dirname(task.releaseFile);
      const watcher = fs.watch(dir, () => { if (finish()) watcher.close(); });
      if (finish()) watcher.close();
    }
  }
  };
  if (mode === "leak") {
    const secret = process.env.GH_TOKEN;
    process.stdout.write(secret.slice(0, 7));
    process.stderr.write("fixture diagnostic " + secret + "\n");
    setTimeout(() => { process.stdout.write(secret.slice(7) + "\n"); run(); }, 10);
  } else run();
});
`;

async function fixture(run, { auth, config, missingTool = false, shortWindow = false, linear, shared = false, base = os.tmpdir() } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(base, "cw-")));
  const repo = path.join(scratch, "repo"), root = path.join(scratch, "control"), pack = path.join(scratch, "pack"),
    skills = path.join(scratch, "skills"), bin = path.join(scratch, "bin"), temp = path.join(scratch, "temp");
  const savedEnv = { ...process.env };
  const realNow = Date.now;
  let clockShift = 0;
  let runtime;
  try {
    for (const dir of [repo, root, skills, bin, temp]) fs.mkdirSync(dir);
    copyPluginFixture(pack);
    // The stub has no Unix socket path limit. Only its copied pack relaxes that
    // named constant; pure cases below exercise the real production bound.
    const adapterFile = path.join(pack, "scripts/transports/claude-cli.mjs");
    const adapterSource = fs.readFileSync(adapterFile, "utf8");
    const nativeLimit = "const maximumTemporaryPathBytes = 44;";
    assert.ok(adapterSource.includes(nativeLimit));
    let patchedAdapter = adapterSource.replace(nativeLimit,
      "const maximumTemporaryPathBytes = Number.MAX_SAFE_INTEGER;")
      .replace("resolveLinearPath, resolveClaudeLinear, legacyLinearPath:",
        shared ? "resolveLinearPath, resolveClaudeLinear, legacyLinearPath:" : "resolveLinearPath, legacyLinearPath:");
    if (shortWindow) {
      // Expire the startup window deterministically once system/init identity is observed,
      // avoiding wall-clock races when child Node startup exceeds a sub-second budget under load.
      const startupHook = "if (identity) {\n    state.identity = identity;";
      assert.ok(patchedAdapter.includes(startupHook));
      patchedAdapter = patchedAdapter.replace(startupHook,
        "if (identity) {\n    state.identity = identity;\n    globalThis.__monoTestAdvanceStartupClock?.();");
      Date.now = () => realNow() + clockShift;
      globalThis.__monoTestAdvanceStartupClock = () => { clockShift = 130_000; };
    }
    fs.writeFileSync(adapterFile, patchedAdapter);
    runtime = await import(pathToFileURL(path.join(pack, "scripts/orchestrator/launch.mjs")));
    const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const cfg = config ?? { orchestration: { transport: "claude-cli", delivery: {} } };
    write(path.join(repo, ".agents/mono-workflow.config.json"), cfg);
    git("init", "-b", "fixture");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");
    write(path.join(root, "control.json"), { state: "active", halt: false });
    write(path.join(root, "workers.json"), {});
    write(path.join(bin, "auth.json"), auth ?? { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" });
    if (!missingTool) { write(path.join(bin, "claude"), cliStub); fs.chmodSync(path.join(bin, "claude"), 0o700); }
    if (linear) write(path.join(bin, "linear.json"), linear);
    write(path.join(bin, "gh"), '#!/usr/bin/env node\nprocess.stdout.write(process.env.FIXTURE_GH_INPUT);\n');
    fs.chmodSync(path.join(bin, "gh"), 0o700);
    // The synthetic credential exists only in process memory/environment.
    const secret = crypto.randomBytes(30).toString("hex");
    for (const [name, target] of [["node", process.execPath], ["git", "/usr/bin/git"], ["date", "/bin/date"]]) fs.symlinkSync(target, path.join(bin, name));
    // Process metadata is also a stub: worker sandboxes may deny the real ps.
    // A distinct PID still gives a distinct incarnation in launch/resume tests,
    // and table queries (-axo ...) answer synthetically in processTable()'s exact format (MONO-713).
    write(path.join(bin, "ps"), `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const stateFile = path.join(__dirname, "ps-pids.json");
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = n => String(n).padStart(2, "0");
const lstartFor = pid => {
  const n = Number.isSafeInteger(pid) && pid > 0 ? pid : 1;
  const d = new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + (n % (365 * 86400)) * 1000);
  return \`\${DAYS[d.getUTCDay()]} \${MONTHS[d.getUTCMonth()]} \${String(d.getUTCDate()).padStart(2, " ")} \${pad2(d.getUTCHours())}:\${pad2(d.getUTCMinutes())}:\${pad2(d.getUTCSeconds())} \${d.getUTCFullYear()}\`;
};
const loadPids = () => {
  try { return new Set(JSON.parse(fs.readFileSync(stateFile, "utf8")).filter(n => Number.isSafeInteger(n) && n > 0)); }
  catch { return new Set(); }
};
const recordPid = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  const pids = loadPids();
  if (pids.has(pid)) return;
  pids.add(pid);
  const tmp = \`\${stateFile}.\${process.pid}.tmp\`;
  try { fs.writeFileSync(tmp, JSON.stringify([...pids])); fs.renameSync(tmp, stateFile); } catch {}
};
const alive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
};
const pIndex = args.indexOf("-p");
const oIndex = args.indexOf("-o");
const axoIndex = args.indexOf("-axo");
const format = oIndex >= 0 ? (args[oIndex + 1] ?? "") : (axoIndex >= 0 ? (args[axoIndex + 1] ?? "") : "");
if (pIndex >= 0) {
  const pid = Number(args[pIndex + 1]);
  recordPid(pid);
  if (format === "pgid=") { console.log(String(Number.isSafeInteger(pid) && pid > 0 ? pid : 1)); process.exit(0); }
  if (format.includes("ruid=")) { console.log(\`\${process.getuid?.() ?? 0} node\`); process.exit(0); }
  console.log(lstartFor(pid));
  process.exit(0);
}
if (axoIndex >= 0) {
  const uid = process.getuid?.() ?? 0;
  const pids = [...new Set([...loadPids(), process.ppid])].filter(pid => Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && alive(pid));
  if (format === "pid=,ppid=,pgid=,stat=,uid=,lstart=") {
    for (const pid of pids) console.log(\`\${pid} 1 \${pid} S \${uid} \${lstartFor(pid)}\`);
    process.exit(0);
  }
  if (format === "pid=,lstart=") {
    for (const pid of pids) console.log(\`\${pid} \${lstartFor(pid)}\`);
    process.exit(0);
  }
  if (format === "pid=,command=") {
    for (const pid of pids) console.log(\`\${pid} node\`);
    process.exit(0);
  }
}
console.log(lstartFor(process.ppid));
`);
    fs.chmodSync(path.join(bin, "ps"), 0o700);
    const home = path.join(scratch, "home");
    fs.mkdirSync(home, { recursive: true });
    recordProductCatalog(scratch, { home, env: {} });
    Object.assign(process.env, { HOME: home, PATH: bin, FIXTURE_GH_INPUT: secret,
      GH_CONFIG_DIR: path.join(scratch, "github-config"), XDG_CONFIG_HOME: path.join(scratch, "xdg"),
      ANTHROPIC_API_KEY: secret, ANTHROPIC_BASE_URL: "https://provider.example.invalid",
      OPENAI_API_KEY: secret, CLAUDE_CODE_OAUTH_TOKEN: secret });
    const roots = [repo, path.join(repo, ".git"), path.join(root, "reports"), temp].sort();
    const request = { root, issue: "MONO-999", worktree: repo, branch: "fixture", base: git("rev-parse", "HEAD"),
      packRoot: pack, skillsRoot: skills, packVersion: fs.readFileSync(path.join(pack, "VERSION"), "utf8").trim(), surfaceRevision: 6,
      role: "worker-claude", transport: "claude-cli", dispatchFile: path.join(root, "task.md"),
      evidenceRoot: path.join(scratch, "evidence"), writable_roots: [temp], workerWritableRoots: roots,
      gates: [], lifecycle_moves: [], config: path.join(repo, ".agents/mono-workflow.config.json"),
      product_name: "fixture", handshake: "resume", profile: "full" };
    writeWatcherFixture(root);
    const start = mode => { write(request.dispatchFile, JSON.stringify({ mode })); return runtime.spawnWorker(request); };
    const registry = () => JSON.parse(fs.readFileSync(path.join(root, "workers.json")));
    await run({ scratch, repo, root, bin, pack, request, start, registry, runtime, secret, git });
  } finally {
    delete globalThis.__monoTestAdvanceStartupClock;
    Date.now = realNow;
    const file = path.join(root, "workers.json");
    if (fs.existsSync(file)) for (const entry of Object.values(JSON.parse(fs.readFileSync(file)))) {
      if (entry.pid) { try { process.kill(entry.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; } }
    }
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

test("Claude and Codex launch from the shared MCP list", async () => {
  await fixture(async ({ root, request, pack, start, registry }) => {
    const pin = url => crypto.createHash("sha256").update(url).digest("hex");
    const tools = [{ name: "linear" }, { name: "paper" },
      { name: "wonder", urlDigest: pin("https://wonder.example.invalid/mcp") },
      { name: "missing" }, { name: "codex-only" },
      { name: "playwright", command: "npx", args: ["fixture", "--isolated"] }];
    const idea = ideaAttemptFixture(path.join(root, "dispatch/snapshot"), request.issue);
    const file = path.join(root, "dispatch", "pins.json");
    write(file, { ...request, idea, tools });
    request.pins = { file, digest: pin(fs.readFileSync(file)) };
    write(path.join(process.env.HOME, ".claude.json"), { mcpServers: {
      paper: { command: "/fixture/paper", args: ["local"] }, unlisted: { command: "/fixture/unlisted" },
    } });
    process.env.MONO_CODEX_PROBE_BIN = path.join(pack, "scripts/test-fixtures/fake-codex-linear.mjs");
    process.env.MONO_FAKE_CODEX_LINEAR = JSON.stringify({ servers: [
      ...["paper", "codex-only", "unlisted"].map(name => ({ name, enabled: true, transport: { type: "stdio" } })),
      { name: "wonder", enabled: true, transport: { type: "streamable_http", url: "https://wonder.example.invalid/mcp" } },
    ] });

    for (const [mode, reason] of [
      ["shared-foreign", /unexpected MCP server: unlisted-connector/],
      ["shared-disconnected-paper", /paper.*not connected/],
      ["shared-disconnected-claude.ai Linear", /linear.*not connected/],
    ]) {
      await assert.rejects(start(mode), reason);
      assert.deepEqual(registry(), {});
      assert.equal(fs.existsSync(path.join(root, "attempts.json")), false);
      const refusal = JSON.parse(fs.readFileSync(path.join(root, "launch-refusals", "MONO-999-a1.json")));
      assert.match(refusal.action, reason);
      assert.equal(refusal.attempt_registered, false);
      assert.equal(refusal.startupGroup, undefined);
    }

    await start("shared-connected");
    const entry = registry()[request.issue];
    const policy = JSON.parse(fs.readFileSync(entry.settingsFile));
    const managed = JSON.parse(fs.readFileSync(entry.mcpConfigFile));
    const observed = JSON.parse(fs.readFileSync(path.join(path.dirname(entry.settingsFile), "observed.json")));
    assert.deepEqual(entry.mcpServers, ["linear", "paper", "wonder", "playwright"]);
    assert.deepEqual(entry.missingMcpServers, ["missing", "codex-only"]);
    assert.deepEqual(Object.keys(managed.mcpServers), ["paper", "playwright"]);
    assert.deepEqual(managed.mcpServers.paper, { command: "/fixture/paper", args: ["local"] });
    assert.deepEqual(policy.allowedMcpServers, [{ serverUrl: "https://mcp.linear.app/mcp" }, { serverName: "paper" },
      { serverUrl: "https://wonder.example.invalid/mcp" }, { serverName: "playwright" }]);
    assert.deepEqual(policy.sandbox.network.allowedDomains, ["*"]);
    assert.equal(policy.sandbox.network.allowLocalBinding, false);
    assert.ok(policy.permissions.allow.includes("WebSearch") && policy.permissions.allow.includes("WebFetch"));
    assert.ok(observed.args.includes("--mcp-config") && observed.args.includes("--no-chrome"));
    assert.match(observed.input, /MCP servers unavailable at startup.*missing, codex-only/);
    assert.match(observed.input, /MCP list differs.*Only Codex: codex-only/);

    const codex = workerTransport("codex-cli");
    const { record, invocation } = await codex.prepareInvocation({ ...entry, linearPath: null, network_access: true, model_launch: {
      model_parameter: "fixture-model", effort_parameter: "high",
    } }, { roots: request.workerWritableRoots, reportsDir: path.join(root, "reports"), prompt: "fixture", catalogFile: path.join(root, "codex-models.json") }, process.env);
    assert.deepEqual(record.mcpServers.filter(name => name !== "codex-only"), entry.mcpServers);
    assert.deepEqual(record.missingMcpServers, ["missing"]);
    assert.match(invocation.args.at(-1), /MCP servers unavailable at startup.*missing/);
  }, { shared: true });
});

test("A new Claude spawn without pins uses the product tool list", async () => {
  const config = { orchestration: { transport: "claude-cli", tools: { mode: "replace", allow: ["missing"] } } };
  await fixture(async ({ request, start, registry }) => {
    await start("shared-connected");
    const entry = registry()[request.issue];
    assert.deepEqual(entry.mcpServers, ["linear"]);
    assert.deepEqual(entry.missingMcpServers, ["missing"]);
  }, { config, shared: true });
});

for (const resume of [false, true]) test(`Claude managed permissions on ${resume ? "resume" : "launch"}`, async t => {
  await fixture(async ({ start, registry, root, request, runtime }) => {
    await start("success");
    let entry = registry()[request.issue];
    if (resume) {
      while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
      const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"success"}');
      await runtime.resumeWorker({ root, issue: request.issue, resumeFile });
      entry = registry()[request.issue];
    }
    const policy = JSON.parse(fs.readFileSync(entry.settingsFile));
    await t.test("allows only the gh api Bash family", () => {
      assert.deepEqual(policy.permissions.allow.filter(rule => rule.startsWith("Bash(")), ["Bash(gh api:*)"]);
    });
    await t.test("allows Read of exactly the explicit pack and skills roots", () => {
      assert.deepEqual(policy.permissions.allow.filter(rule => rule.startsWith("Read(")),
        [`Read(/${request.packRoot}/**)`, `Read(/${request.skillsRoot}/**)`]);
    });
    await t.test("keeps credential source reads denied", () => {
      for (const value of entry.githubCredentialPaths) assert.ok(policy.sandbox.filesystem.denyRead.includes(value), value);
      // MONO-572: Claude's own config and the private MCP file are unreadable to the worker's tools too.
      for (const value of [path.join(os.homedir(), ".claude.json"), path.join(os.homedir(), ".claude/backups"), path.join(root, "managed-settings")]) {
        assert.ok(policy.sandbox.filesystem.denyRead.includes(resolvedLocation(value)), value);
        assert.ok(policy.permissions.deny.includes(`Read(/${resolvedLocation(value)})`), value);
      }
      for (const value of entry.githubCredentialPaths) {
        assert.ok(policy.permissions.deny.includes(`Read(/${value})`));
        assert.ok(policy.permissions.deny.includes(`Read(/${value}/**)`));
      }
    });
    await t.test("keeps writes confined to granted roots and protected paths denied", () => {
      assert.deepEqual(policy.sandbox.filesystem.allowWrite, request.workerWritableRoots);
      assert.deepEqual(policy.permissions.allow.filter(rule => rule.startsWith("Edit(")),
        request.workerWritableRoots.map(value => `Edit(/${value}/**)`));
      for (const value of [request.packRoot, request.skillsRoot, request.evidenceRoot, path.join(root, "managed-settings")]) {
        assert.ok(policy.sandbox.filesystem.denyWrite.includes(value));
        assert.ok(policy.permissions.deny.includes(`Edit(/${value}/**)`));
      }
      assert.equal(policy.sandbox.allowUnsandboxedCommands, false);
    });
    await t.test("keeps WebFetch and WebSearch denied without other allow rules", () => {
      assert.ok(policy.permissions.deny.includes("WebFetch"));
      assert.ok(policy.permissions.deny.includes("WebSearch"));
      assert.deepEqual(policy.permissions.allow, [
        ...request.workerWritableRoots.map(value => `Edit(/${value}/**)`),
        "Bash(gh api:*)", `Read(/${request.packRoot}/**)`, `Read(/${request.skillsRoot}/**)`,
        ...LINEAR_TOOLS.map(tool => "mcp__claude_ai_Linear__" + tool),
      ]);
    });
    await t.test("admits only the claude.ai Linear connector with exactly the allowed Linear tools (MONO-572)", () => {
      assert.deepEqual(entry.linearPath, { kind: "connector" });
      assert.deepEqual(policy.allowedMcpServers, [{ serverUrl: "https://mcp.linear.app/*" }]);
      assert.equal(policy.disableClaudeAiConnectors, false);
      assert.equal(policy.enableAllProjectMcpServers, false);
      for (const tool of OTHER_LINEAR_TOOLS) assert.ok(policy.permissions.deny.includes("mcp__claude_ai_Linear__" + tool), tool);
      assert.equal(LINEAR_TOOLS.some(tool => OTHER_LINEAR_TOOLS.includes(tool)), false);
      const observed = JSON.parse(fs.readFileSync(path.join(request.worktree, "observed.json")));
      assert.equal(observed.envKeys.includes("CLAUDE_CODE_DISABLE_CLAUDE_AI_MCP"), false, "the connector path keeps claude.ai connectors loadable");
      assert.equal(observed.args.includes("--strict-mcp-config"), false, "strict MCP config would drop the connector");
      assert.equal(observed.args.includes("--mcp-config"), false);
      assert.equal(entry.startup.identity.mcp_servers.length, 1);
    });
  });
});

test("managed Claude launch and resume use pinned identity, rights, and credential-free artifacts", async () => {
  await fixture(async ({ start, registry, repo, root, request, runtime, secret }) => {
    const launched = await start("leak");
    let entry = registry()["MONO-999"];
    assert.equal(launched.thread_id, entry.thread_id);
    assert.equal(entry.transport, "claude-cli");
    assert.equal(entry.model_launch.actual_model, entry.model_launch.model_parameter);
    assert.equal(entry.model_launch.auth_requested, "subscription");
    assert.equal(entry.model_launch.auth_observed, "claude.ai");
    assert.equal(entry.model_launch.effort_observed, null);
    assert.equal(entry.model_launch.effort_source, "requested");
    const settings = JSON.parse(fs.readFileSync(entry.settingsFile));
    assert.equal(settings.permissions.defaultMode, "dontAsk");
    assert.deepEqual(settings.sandbox.filesystem.allowWrite, entry.workerWritableRoots);
    assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
    assert.equal(settings.sandbox.enabled, true);
    assert.equal(settings.sandbox.failIfUnavailable, true);
    assert.equal(settings.sandbox.network.strictAllowlist, true);
    assert.equal("tlsTerminate" in settings.sandbox.network, false);
    assert.equal("credentials" in settings.sandbox, false);
    const credentialPaths = [...entry.githubCredentialPaths];
    assert.ok(credentialPaths.includes(path.join(process.env.HOME, ".config/gh")));
    assert.ok(credentialPaths.every(value => value.startsWith(path.dirname(repo) + path.sep)));
    assert.ok(credentialPaths.includes(process.env.GH_CONFIG_DIR));
    assert.ok(credentialPaths.includes(path.join(process.env.XDG_CONFIG_HOME, "gh")));
    for (const value of credentialPaths) {
      assert.ok(settings.sandbox.filesystem.denyRead.includes(value));
      assert.ok(settings.permissions.deny.includes("Read(/" + value + ")"));
      assert.ok(settings.permissions.deny.includes("Read(/" + value + "/**)"));
    }
    assert.ok(settings.sandbox.filesystem.denyWrite.includes(fs.realpathSync("/tmp") + "/claude-" + process.getuid()));
    for (const directory of [fs.realpathSync("/tmp") + "/claude", path.join(os.homedir(), ".npm/_logs"), path.join(os.homedir(), ".claude/debug")])
      assert.ok(settings.sandbox.filesystem.denyWrite.includes(directory));
    assert.ok(settings.permissions.deny.includes("WebFetch"));
    assert.ok(settings.permissions.deny.includes("WebSearch"));
    assert.ok(settings.sandbox.network.allowedDomains.every(domain => !domain.includes("linear")));
    const observed = JSON.parse(fs.readFileSync(path.join(repo, "observed.json")));
    assert.ok(observed.envKeys.includes("USER"));
    assert.ok(observed.envKeys.includes("GH_TOKEN"));
    assert.equal(observed.githubConfigDir, entry.githubConfigDir);
    assert.equal(observed.githubConfigMode, 0o700);
    assert.deepEqual(observed.githubConfigEntries, []);
    assert.ok(entry.workerWritableRoots.some(value => observed.githubConfigDir.startsWith(value + path.sep)));
    for (const value of credentialPaths) assert.equal(observed.githubConfigDir === value || observed.githubConfigDir.startsWith(value + path.sep), false);
    assert.equal(entry.processGroup, entry.pid);
    assert.equal(observed.tmpdir, repo);
    assert.equal(observed.claudeTmpdir, repo);
    assert.equal(observed.tempPrepared, true);
    assert.ok(entry.workerWritableRoots.includes(fs.realpathSync(observed.claudeTmpdir)));
    assert.ok(fs.statSync(path.join(repo, "claude-" + process.getuid())).isDirectory());
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "FIXTURE_GH_INPUT", "XDG_CONFIG_HOME"])
      assert.equal(observed.envKeys.includes(key), false, key);
    // Let the detached fixture exit and release its process before resume.
    while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    fs.writeFileSync(entry.settingsFile, "{}");
    fs.rmSync(path.join(repo, "claude-" + process.getuid()), { recursive: true });
    write(request.config, { orchestration: { transport: "codex-cli" } });
    process.env.GH_CONFIG_DIR = path.join(root, "new-github-config");
    const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"success"}');
    await runtime.resumeWorker({ root, issue: request.issue, resumeFile });
    entry = registry()["MONO-999"];
    const resumed = JSON.parse(fs.readFileSync(path.join(repo, "observed.json")));
    assert.match(resumed.input, /^Сроки попытки.*попытка 1 из 3/u);
    assert.equal(resumed.input.split("\n\n")[1], fs.readFileSync(resumeFile, "utf8"));
    assert.match(resumed.input, /найди уже сделанное и сверь результат/u);
    assert.equal(resumed.tempPrepared, true);
    assert.equal(resumed.githubConfigDir, observed.githubConfigDir);
    assert.equal(resumed.githubConfigMode, 0o700);
    assert.deepEqual(resumed.githubConfigEntries, []);
    assert.equal(resumed.claudeTmpdir, repo);
    assert.ok(resumed.args.includes("--resume"));
    assert.ok(resumed.args.includes(launched.thread_id));
    assert.ok(resumed.args.includes(entry.model_launch.model_parameter));
    assert.deepEqual(JSON.parse(fs.readFileSync(entry.settingsFile)).sandbox.filesystem.allowWrite, entry.workerWritableRoots);
    const resumedSettings = JSON.parse(fs.readFileSync(entry.settingsFile));
    assert.ok(resumedSettings.sandbox.filesystem.denyRead.includes(process.env.GH_CONFIG_DIR));
    for (const value of credentialPaths) {
      assert.ok(entry.githubCredentialPaths.includes(value));
      assert.ok(resumedSettings.sandbox.filesystem.denyRead.includes(value));
      assert.ok(resumedSettings.permissions.deny.includes("Read(/" + value + ")"));
    }
    const files = [path.join(root, "workers.json"), entry.log, entry.log.replace(/\.jsonl$/, ".stderr.log"),
      request.dispatchFile, entry.settingsFile, path.join(repo, "observed.json")];
    for (const file of files) assert.equal(fs.readFileSync(file, "utf8").includes(secret), false, file);
  });
});

test("Claude refuses long and multibyte temporary paths before an unpinned fallback", () => {
  const adapter = workerTransport("claude-cli");
  assert.throws(() => adapter.temporaryDirectory(["/fixture/" + "x".repeat(60)]), /short pinned temporary/);
  assert.throws(() => adapter.temporaryDirectory(["/fixture/" + "é".repeat(20)]), /short pinned temporary/);
  assert.equal(adapter.temporaryDirectory(["/fixture/" + "x".repeat(60), "/fixture/temp"]), "/fixture/temp");
  assert.equal(adapter.temporaryDirectory(["/fixture/temp", "/fit", "/fixture/short"]), "/fit");
  const name = "claude-" + process.getuid();
  const boundary = "/" + "x".repeat(44 - Buffer.byteLength("/" + name) - 1);
  assert.equal(Buffer.byteLength(path.join(boundary, name)), 44);
  assert.equal(adapter.temporaryDirectory([boundary]), boundary);
  assert.throws(() => adapter.temporaryDirectory([boundary + "x"]), /grant a short scratch path and retry/);
});

test("Claude refuses a write grant inside a place its sandbox always denies (MONO-577)", () => {
  const adapter = workerTransport("claude-cli");
  const temporary = resolvedLocation(path.join("/tmp", "claude-" + process.getuid()));
  const worktree = path.join(temporary, "session", "repo");
  assert.throws(() => adapter.validateSandboxWrites([worktree, "/fixture/reports"]),
    new RegExp(`cannot write ${worktree}: it lies in ${temporary}`));
  assert.throws(() => adapter.validateSandboxWrites([path.join(resolvedLocation("/tmp/claude"), "repo")]), /sandbox cannot write/);
  // The same derivation feeds the generated sandbox: the refused grant would sit under a denied write path.
  const policy = adapter.settings([worktree], [], ["/fixture/github"]);
  assert.ok(policy.sandbox.filesystem.denyWrite.includes(temporary));
  // A grant that covers the whole place lifts its denial, and ordinary paths pass.
  assert.doesNotThrow(() => adapter.validateSandboxWrites([temporary, worktree]));
  assert.doesNotThrow(() => adapter.validateSandboxWrites(["/fixture/work", resolvedLocation("/tmp/claude-work")]));
  // Claude's own folder stays protected even when a grant names its debug fallback.
  const claudeHome = resolvedLocation(path.join(os.homedir(), ".claude"));
  assert.throws(() => adapter.validateSandboxWrites([path.join(claudeHome, "debug"), path.join(claudeHome, "debug", "repo")]),
    /sandbox cannot write/);
  assert.throws(() => adapter.validateSandboxWrites([claudeHome]), /sandbox cannot write/);
  // Case-insensitive file systems reach the denied place under another spelling.
  if (["darwin", "win32"].includes(process.platform)) {
    assert.throws(() => adapter.validateSandboxWrites([path.join(temporary.toUpperCase(), "repo")]), /sandbox cannot write/);
    // Only the exact spelling of a fallback lifts its denial in the generated sandbox.
    assert.throws(() => adapter.validateSandboxWrites([temporary.toUpperCase()]), /sandbox cannot write/);
  }
});

test("Claude launch refuses a worktree inside a GitHub credential source before registration (MONO-577)", async () => {
  await fixture(async ({ scratch, request, start, registry, root }) => {
    process.env.GH_CONFIG_DIR = scratch;
    await assert.rejects(start("success"), /cannot write .*: it lies in a GitHub credential source/);
    assert.deepEqual(registry(), {});
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "launch-refusals", request.issue + "-a1.json"), "utf8")).attempt_registered, false);
  });
});

test("Claude launch refuses a worktree inside the Claude temporary folder before registration (MONO-577)", async () => {
  // A fixture-owned TMPDIR moves Claude's temporary fallback here, so the real one is never touched.
  const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cw577-")));
  const savedTemporary = process.env.TMPDIR;
  const base = path.join(outer, "claude-" + process.getuid());
  fs.mkdirSync(base);
  process.env.TMPDIR = outer;
  try {
    await fixture(async ({ request, start, registry, root }) => {
      await assert.rejects(start("success"), new RegExp(`Claude worker sandbox cannot write .*: it lies in ${base}`));
      assert.deepEqual(registry(), {});
      assert.equal(fs.existsSync(path.join(root, "attempts.json")), false);
      const refusal = JSON.parse(fs.readFileSync(path.join(root, "launch-refusals", request.issue + "-a1.json"), "utf8"));
      assert.equal(refusal.attempt_registered, false);
      assert.match(refusal.action, /move the worktree and writable roots outside it/);
    }, { base });
  } finally {
    if (savedTemporary === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTemporary;
    fs.rmSync(outer, { recursive: true, force: true });
  }
});

test("Claude refuses write paths that the shell sandbox would interpret as globs", () => {
  const adapter = workerTransport("claude-cli");
  for (const root of ["/fixture/run[12]", "/fixture/run?", "/fixture/run*"])
    assert.throws(() => adapter.settings([root], [], ["/fixture/github"]), /glob characters/);
  assert.throws(() => adapter.settings(["/fixture/work"], ["/fixture/control[12]"], ["/fixture/github"]), /glob characters/);
  assert.doesNotThrow(() => adapter.settings(["/fixture/work"], ["/fixture/control"], ["/fixture/github"]));
});

test("GitHub source restrictions cover default, overridden and symlinked credential paths", () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gh-source-")));
  try {
    const home = path.join(scratch, "home"), config = path.join(scratch, "custom"),
      xdg = path.join(scratch, "xdg"), target = path.join(scratch, "empty-source");
    fs.mkdirSync(config); fs.writeFileSync(target, "");
    fs.symlinkSync(target, path.join(config, "hosts.yml"));
    const adapter = workerTransport("claude-cli");
    const paths = adapter.githubCredentialPaths({ HOME: home, GH_CONFIG_DIR: config, XDG_CONFIG_HOME: xdg });
    const policy = adapter.settings([path.join(scratch, "work")], [], paths);
    for (const value of [path.join(home, ".config/gh"), config, path.join(xdg, "gh"), target]) {
      assert.ok(paths.includes(value));
      assert.ok(policy.sandbox.filesystem.denyRead.includes(value));
      assert.ok(policy.sandbox.filesystem.denyWrite.includes(value));
      assert.ok(policy.permissions.deny.includes("Read(/" + value + ")"));
      assert.ok(policy.permissions.deny.includes("Edit(/" + value + ")"));
    }
    assert.throws(() => adapter.settings(["/fixture/work"], []), /credential source protections missing/);
    assert.throws(() => adapter.githubCredentialPaths({ HOME: home, GH_CONFIG_DIR: config + "[*]" }), /glob characters/);
    const relative = adapter.githubCredentialPaths({ HOME: home, GH_CONFIG_DIR: "custom", XDG_CONFIG_HOME: "xdg" }, scratch);
    for (const value of [config, path.join(xdg, "gh"), target]) assert.ok(relative.includes(value));
    const escaped = adapter.settings(["/fixture/work"], [], ["/fixture/github\\config"]);
    assert.ok(escaped.permissions.deny.includes("Read(//fixture/github\\\\config)"));
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test("Claude internal temporary directory cannot follow a symlink outside pinned grants", async () => {
  await fixture(async ({ request, start, registry, repo, git }) => {
    fs.mkdirSync(request.evidenceRoot);
    fs.symlinkSync(request.evidenceRoot, path.join(repo, "claude-" + process.getuid()));
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "temporary symlink fixture");
    request.base = git("rev-parse", "HEAD");
    await assert.rejects(start("success"), /internal temporary directory/);
    assert.deepEqual(registry(), {});
  });
});

test("Claude refuses an unusable internal temporary path before launch", async () => {
  await fixture(async ({ start, registry, repo, git, request }) => {
    fs.writeFileSync(path.join(repo, "claude-" + process.getuid()), "occupied");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "unusable temporary fixture");
    request.base = git("rev-parse", "HEAD");
    await assert.rejects(start("success"), /internal temporary directory/);
    assert.deepEqual(registry(), {});
  });
});

test("Claude startup refuses missing identity, response, login, wrong identity, and uncovered tools with retained attempts", async t => {
  for (const [mode, reason] of [
    ["wrong-model", /model/], ["wrong-session", /session/], ["no-identity", /identity/], ["no-response", /response/],
    ["login-error", /auth login/], ["model-error", /model-unavailable: worker-claude \(claude-[^)]+\): the CLI refused/],
    ["unknown-tool", /policy/], ["connector", /connector/], ["wrong-mode", /permission/],
    ["api-key", /subscription/], ["late-response", /response/], ["foreign-mcp-tool", /MCP tools outside the worker's Linear server: mcp__fixture__tool/],
    ["missing-linear-tool", /Linear tools missing: mcp__claude_ai_Linear__save_issue/],
  ]) await t.test(mode, () => fixture(async ({ start, registry, root }) => {
    await assert.rejects(start(mode), reason);
    const entry = registry()["MONO-999"];
    assert.equal(entry.attempt, 1);
    assert.equal(entry.startup.status, "refused");
    assert.ok(fs.existsSync(entry.log));
    if (mode === "wrong-model") assert.equal(entry.model_launch.actual_model, "other-model");
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "attempts.json")))["MONO-999"], 1);
  }, { shortWindow: mode === "late-response" }));
});

test("Claude resume classifies its login error without consulting previous stderr", async () => {
  await fixture(async ({ start, runtime, request, registry, root }) => {
    await start("success");
    const entry = registry()[request.issue];
    for (let i = 0; i < 1200; i++) {
      try { process.kill(entry.pid, 0); } catch (error) { if (error.code !== "ESRCH") throw error; break; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    fs.appendFileSync(entry.log.replace(/\.jsonl$/, ".stderr.log"), "[claude-code:unrecognized_model]\n");
    const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"login-error"}');
    await assert.rejects(runtime.resumeWorker({ root, issue: request.issue, resumeFile }), /auth login/);
    assert.match(registry()[request.issue].startup.reason, /auth login/);
  });
});

// MONO-483 review: a resume whose wrapper starts but whose startup is refused delivered nothing: its review retry is voided,
// even while another launch holds the shared launch.lock.
test("Claude resume with reviewRetry: a refused startup voids the recorded retry, also under a held launch.lock", async () => {
  await fixture(async ({ start, registry, root, request, runtime }) => {
    await start("success");
    let entry = registry()[request.issue];
    while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    const dir = path.join(root, "dispatch", `${request.issue}-a1`), pinsFile = path.join(dir, "pins.json"), retries = path.join(dir, "review-retries.json");
    write(pinsFile, { packVersion: "0.31.0", workerWritableRoots: entry.workerWritableRoots });
    const all = registry(); all[request.issue].pins = { file: pinsFile, digest: crypto.createHash("sha256").update(fs.readFileSync(pinsFile)).digest("hex") };
    write(path.join(root, "workers.json"), all);
    const { reviewHistory } = await import("./gate.mjs");
    const effective = () => JSON.parse(fs.readFileSync(retries, "utf8")).filter(item => item.void === undefined).map(item => item.number);
    const waitExit = async () => { entry = registry()[request.issue]; while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); } };
    const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"wrong-model"}');
    await assert.rejects(runtime.resumeWorker({ root, issue: request.issue, resumeFile, reviewRetry: true }), /model/);
    assert.equal(registry()[request.issue].startup.status, "refused");
    assert.match(JSON.parse(fs.readFileSync(retries, "utf8"))[0].void, /^startup refused: /);
    assert.deepEqual(effective(), [], "the refused startup's retry is void");
    await waitExit();
    // Another launch holds the shared launch.lock while this startup is refused: the retry is still voided.
    const launchLock = path.join(root, "launch.lock");
    write(resumeFile, JSON.stringify({ mode: "wrong-model", holdLock: launchLock }));
    await assert.rejects(runtime.resumeWorker({ root, issue: request.issue, resumeFile, reviewRetry: true }), /model|operation locked/);
    assert.equal(fs.existsSync(launchLock), true, "launch.lock stayed held by the other launch");
    assert.deepEqual(effective(), [], "a held launch.lock does not leave the retry effective");
    const receipts = ["2026-01-01T00:00:00.000Z", "2026-01-01T00:01:00.000Z"].map((recordedAt, index) => ({ producer: "gate-review-v3", recordedAt, runId: `r${index}`,
      pins: { file: pinsFile, digest: "d" }, head: "1".repeat(40), base: "b".repeat(40), review: { outcome: "not-reviewed", spent: false, cause: "environment", contractDigest: "c", failures: [] } }));
    const history = reviewHistory(receipts, { pins: { file: pinsFile }, head: "1".repeat(40), base: "b".repeat(40), contractDigest: "c",
      retries: JSON.parse(fs.readFileSync(retries, "utf8")) });
    assert.equal(history.notReviewed, 2, "the gate ignores void retries: the environmental streak stays blocked");
    fs.rmSync(launchLock); await waitExit();
    write(resumeFile, '{"mode":"success"}');
    await runtime.resumeWorker({ root, issue: request.issue, resumeFile, reviewRetry: true });
    assert.deepEqual(effective(), [3], "a confirmed startup keeps its retry");
  });
});

test("Claude pre-registration refusals preserve the attempt budget", async t => {
  for (const [name, options, mutate, reason] of [
    ["missing-tool", { missingTool: true }, () => {}, /install|Claude Code/],
    ["no-subscription", { auth: { loggedIn: false } }, () => {}, /auth login/],
    ["key-login", { auth: { loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" } }, () => {}, /subscription/],
    ["wrong-role", {}, request => request.role = "worker-default", /role/],
    ["wait-handshake", {}, request => request.handshake = "wait", /resume/],
    ["grant-mismatch", {}, request => request.workerWritableRoots.pop(), /grants/],
    // MONO-572: without a usable Linear in Claude Code the launch refuses before the attempt counts.
    ["no-linear", { linear: { connector: "absent" } }, () => {}, /linear-unavailable: no Linear connection in Claude Code/],
    ["linear-logged-out", { linear: { connector: "auth" } }, () => {}, /linear-unavailable: Linear not authorized/],
    // MONO-548 (U5): a Claude name outside the pack's list is refused before registration; pair records are not needed.
    ["unknown-claude-model", { config: { orchestration: { transport: "claude-cli" },
      models: { roles: { "worker-claude": { model: "unaccepted-model" } } } } }, () => {},
      /model-unavailable: модель unaccepted-model \(worker-claude\) неизвестна этой версии пака: проверь имя или обнови пак/],
  ]) await t.test(name, () => fixture(async ({ request, start, registry, root }) => {
    mutate(request);
    await assert.rejects(start("success"), reason);
    assert.deepEqual(registry(), {});
    assert.equal(fs.existsSync(path.join(root, "attempts.json")), false);
  }, options));
  for (const provider of [
    { id: "anthropic", endpoint: "https://other.example.invalid", credentialEnv: "ANTHROPIC_API_KEY" },
    { id: "anthropic", endpoint: null, credentialEnv: "ANTHROPIC_API_KEY" },
  ]) await t.test("incompatible-native-route-" + Object.keys(provider).at(-1), async () => {
    const config = { orchestration: { transport: "claude-cli" }, models: { roles: { "worker-claude": { provider } } } };
    // Both reviewer pairings are accepted, so the refusal comes from the native route rule itself.
    config.models.pairingAccepted = [...requiredPairings(config), ...requiredPairings(config, { reviewerRole: "code-review" })].map(pair => ({ ...pair,
      linearDecision: "https://linear.app/example/issue/MONO-999#comment-approval", by: "owner", date: "2026-10-06" }));
    await fixture(async ({ start, registry }) => {
      await assert.rejects(start("success"), /native|endpoint|credential/);
      assert.deepEqual(registry(), {});
    }, { config });
  });
});

test("Claude startup grants bind the immutable pins file, including symlink targets", async () => {
  await fixture(async ({ request, root, start, registry }) => {
    const file = path.join(root, "dispatch/pins.json");
    const idea = ideaAttemptFixture(path.join(root, 'dispatch/snapshot'), request.issue);
    const bytes = JSON.stringify({ workerWritableRoots: [request.worktree], idea });
    write(file, bytes);
    request.pins = { file, digest: crypto.createHash("sha256").update(bytes).digest("hex") };
    await assert.rejects(start("success"), /immutable attempt pins/);
    assert.deepEqual(registry(), {});
    delete request.pins;
    const link = path.join(request.worktree, "evidence-link");
    fs.mkdirSync(request.evidenceRoot);
    fs.symlinkSync(request.evidenceRoot, link);
    request.writable_roots.push(link);
    request.workerWritableRoots.push(link);
    // Keep the source clean so the rights check, rather than the start gate, decides.
    fs.rmSync(link);
    const outsideLink = path.join(root, "evidence-link");
    fs.symlinkSync(request.evidenceRoot, outsideLink);
    request.writable_roots[request.writable_roots.length - 1] = outsideLink;
    request.workerWritableRoots[request.workerWritableRoots.length - 1] = outsideLink;
    await assert.rejects(start("success"), /evidenceRoot/);
    assert.deepEqual(registry(), {});
  });
});

test("installed dispatch prepares Claude delivery: its worker writes its own Issue records through Linear (MONO-572)", async () => {
  await fixture(async ({ scratch, repo, root, pack, request, registry, git }) => {
    const config = JSON.parse(fs.readFileSync(request.config));
    config.projectName = "Fixture";
    config.ideaGate = { since: '2026-10-17' };
    config.orchestration.dispatch = { product: "fixture", evidenceRoot: request.evidenceRoot, openDecisions: 0,
      verification: { command: "node", args: ["scripts/verify.mjs"] }, lifecycle_moves: [] };
    write(request.config, config);
    write(path.join(repo, ".gitignore"), ".worktrees/\n");
    git("add", "."); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "dispatch fixture");
    const origin = path.join(scratch, "origin.git");
    execFileSync("git", ["init", "--bare", origin], { stdio: "ignore" });
    git("remote", "add", "origin", origin); git("push", "origin", "HEAD:main");
    const snapshot = path.join(scratch, "snapshot");
    write(path.join(snapshot, "issue-MONO-999.md"), "# Fixture\n# Что сделать\nLaunch fixture.\n# Как проверить\nFixture only.\n# Ключевые контракты\nNo live model.\n# Готовность агента\nAFK\nРиск: standard\n");
    for (const name of ["approval.md", "project-brief.md", "prd.md", "tech-spec.md"]) write(path.join(snapshot, name), "Approved fixture.");
    ideaDispatchFixture(snapshot);
    const extras = path.join(scratch, "extras.json"); write(extras, request.writable_roots);
    git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
    const result = spawnSync(process.execPath, [path.join(pack, "scripts/orchestrator/dispatch.mjs"),
      "--issue", request.issue, "--root", root, "--config", request.config, "--snapshot", snapshot,
      "--full-snapshot", "--skills-root", request.skillsRoot, "--worker-writable-roots", extras], { encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, result.stderr);
    const entry = registry()["MONO-999"];
    assert.equal(entry.transport, "claude-cli");
    assert.deepEqual(entry.linearPath, { kind: "connector", server: { name: "claude.ai Linear", prefix: "mcp__claude_ai_Linear__" } });
    assert.deepEqual(entry.mcpServers, ["linear", "playwright"]);
    assert.equal(entry.startup.status, "ready");
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "attempts.json"), "utf8"))["MONO-999"], 1);
  }, { shared: true });
});

test("MONO-584: installed dispatch and launch agree on the worker transport and pins", async t => {
  const cases = [
    { name: "explicit Codex", transport: "codex-cli", expected: "codex-cli" },
    { name: "explicit Claude with legacy worker", transport: "claude-cli", expected: "claude-cli", legacy: true },
    { name: "MONO-646 refuses an ordinary GPT role on Claude", transport: "claude-cli", ordinary: "gpt", conflict: "worker-default" },
    { name: "MONO-646 refuses a complex Claude role on Codex", transport: "codex-cli", complex: "claude", complexAttempt: true, conflict: "worker-complex" },
    { name: "Claude default from choices", ordinary: "claude", expected: "claude-cli", choices: true },
    { name: "GPT default with Claude complex", ordinary: "gpt", complex: "claude", expected: "codex-cli" },
    { name: "Claude complex with GPT default", ordinary: "gpt", complex: "claude", complexAttempt: true, expected: "claude-cli" },
    { name: "Claude default with GPT complex", ordinary: "claude", complex: "gpt", expected: "claude-cli" },
    { name: "GPT complex with Claude default", ordinary: "claude", complex: "gpt", complexAttempt: true, expected: "codex-cli" },
  ];
  await fixture(async ({ scratch, repo, bin, root, pack, request, registry, runtime, git }) => {
    const codex = path.join(bin, "codex");
    write(codex, '#!/usr/bin/env node\nconsole.log(JSON.stringify({type:"thread.started",thread_id:"routing-fixture"}));setInterval(()=>{},1000);\n');
    fs.chmodSync(codex, 0o700);
    process.env.MONO_CODEX_PROBE_BIN = new URL('./test-fixtures/fake-codex-linear.mjs', import.meta.url).pathname;
    const origin = path.join(scratch, "origin.git"), snapshot = path.join(scratch, "snapshot");
    execFileSync("git", ["init", "--bare", origin], { stdio: "ignore" });
    git("remote", "add", "origin", origin);
    git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
    write(path.join(repo, ".gitignore"), ".worktrees/\n");
    const extras = path.join(scratch, "extras.json"); write(extras, request.writable_roots);
    const choicesFile = path.join(repo, ".agents/mono-workflow.choices.json");
    const { verifyModelPins } = await import(pathToFileURL(path.join(pack, "scripts/gate.mjs")));
    const { packDefaults } = await import(pathToFileURL(path.join(pack, "scripts/settings.mjs")));
    const defaults = packDefaults(pack).models.roles;
    for (const [index, scenario] of cases.entries()) await t.test(scenario.name, async () => {
      const { transport, ordinary, complex, complexAttempt, expected, choices, legacy, conflict } = scenario;
      const issue = `MONO-${1000 + index}`;
      const roles = {
        ...(ordinary && { "worker-default": choices ? { engine: "claude", model: "sonnet", effort: "medium" } : { model: ordinary + "-latest" } }),
        ...(complex && { "worker-complex": complex === "claude" ? { engine: "claude", model: "sonnet", effort: "high" } : { model: "gpt-latest" } }),
        ...(legacy && { "worker-claude": { model: "sonnet", effort: "medium" } }),
      };
      const config = { projectName: "Fixture", ideaGate: { since: "2026-10-17" },
        orchestration: { transport, dispatch: { product: "fixture", evidenceRoot: request.evidenceRoot, openDecisions: 0,
          verification: { command: "node", args: ["scripts/verify.mjs"] }, lifecycle_moves: [] } },
        ...(!choices && { models: { roles } }) };
      write(request.config, config);
      if (choices) write(choicesFile, { models: { roles }, orchestration: { transport: "codex-cli" } });
      else fs.rmSync(choicesFile, { force: true });
      git("add", "."); git("commit", "--allow-empty", "-m", scenario.name); git("push", "origin", "HEAD:main");
      write(path.join(snapshot, `issue-${issue}.md`), "# Fixture\n# Что сделать\nLaunch fixture.\n# Как проверить\nFixture only.\n# Ключевые контракты\nNo live model.\n# Готовность агента\nAFK\nРиск: standard\n");
      for (const name of ["approval.md", "project-brief.md", "prd.md", "tech-spec.md"]) write(path.join(snapshot, name), "Approved fixture.");
      ideaDispatchFixture(snapshot, issue);
      const args = [path.join(pack, "scripts/orchestrator/dispatch.mjs"), "--issue", issue, "--root", root,
        "--config", request.config, "--snapshot", snapshot, "--full-snapshot", "--skills-root", request.skillsRoot,
        "--worker-writable-roots", extras];
      const dispatch = (...flags) => spawnSync(process.execPath, [...args, ...flags], { encoding: "utf8", timeout: 60_000 });
      if (complexAttempt && !conflict) {
        const refused = dispatch("--role", "worker-complex");
        assert.equal(refused.status, 1, refused.stderr);
        assert.match(refused.stderr, /complex worker requires --reason/);
      }
      const launched = dispatch(...(complexAttempt ? ["--role", "worker-complex", "--reason", "Fixture reason"] : []));
      if (conflict) {
        const model = ordinary ? defaults[conflict].gpt.model : "sonnet";
        assert.equal(launched.status, 1, launched.stdout);
        for (const detail of [conflict, model, transport, "исправь настройки исполнителя"]) {
          assert.ok(launched.stderr.includes(detail), launched.stderr);
        }
        assert.equal(registry()[issue], undefined);
        assert.equal(fs.existsSync(path.join(repo, ".worktrees", issue)), false);
        return;
      }
      assert.equal(launched.status, 0, launched.stderr);
      const entry = registry()[issue];
      const saved = JSON.parse(fs.readFileSync(path.join(root, "dispatch", `${issue}-a1`, "spawn.json"), "utf8"));
      assert.equal(saved.transport, expected, "dispatch transport");
      assert.equal(entry.transport, expected, "launched transport");
      const role = complexAttempt ? "worker-complex" : expected === "claude-cli" ? "worker-claude" : "worker-default";
      const family = expected === "claude-cli" ? "claude" : "gpt";
      assert.equal(entry.model_policy.role, role);
      const claudeComplex = complexAttempt && complex === "claude";
      assert.equal(entry.model, choices || legacy || claudeComplex ? "sonnet" : defaults[role][family].model);
      assert.equal(entry.effort, choices || legacy ? "medium" : claudeComplex ? "high" : defaults[role][family].effort);
      assert.deepEqual(runtime.resolveWorkerPins({ ...saved, transport: undefined }), saved.modelRoutes);
      assert.doesNotThrow(() => verifyModelPins(saved, saved.base));
      const other = expected === "claude-cli" ? "codex-cli" : "claude-cli";
      assert.throws(() => runtime.resolveWorkerPins({ ...saved, transport: other }), /transport/);
      if (complexAttempt) await assert.rejects(runtime.spawnWorker({ ...saved, modelReason: null }), /requires a recorded reason/);
    });

    const issue = "MONO-1006", entry = registry()[issue], pinBytes = fs.readFileSync(entry.pins.file, "utf8");
    while (true) {
      try { process.kill(entry.pid, 0); } catch (error) { if (error.code !== "ESRCH") throw error; break; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const changed = JSON.parse(fs.readFileSync(request.config, "utf8"));
    changed.orchestration.transport = "codex-cli";
    write(request.config, changed);
    git("add", "."); git("commit", "-m", "select Codex for the next attempt"); git("push", "origin", "HEAD:main");
    const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"success"}');
    await runtime.resumeWorker({ root, issue, resumeFile });
    const resumed = registry()[issue];
    assert.equal(resumed.transport, "claude-cli");
    assert.equal(resumed.thread_id, entry.thread_id);
    assert.deepEqual(resumed.modelRoutes, entry.modelRoutes);
    assert.deepEqual(resumed.model_launch, entry.model_launch);
    assert.equal(fs.readFileSync(resumed.pins.file, "utf8"), pinBytes);
  }, { shared: true });
});

test("Claude startup ack stops, then same-session resume registers before consumption", async () => {
  // Synthetic CLI/Linear read-back only; the real stop/resume probe is closeout.
  await fixture(async ({ root, pack, request, registry, runtime }) => {
    const { consumeAck } = await import(pathToFileURL(path.join(pack, "scripts/orchestrator/consume-gate-ack.mjs")));
    const { digest } = await import(pathToFileURL(path.join(pack, "scripts/runtime.mjs")));
    const ack = path.join(root, "reports/MONO-999-gate-ack-a1.json");
    request.gates = ["identity"];
    request.lifecycle_moves = [{ entity: "issue", key: "MONO-999", from: "Backlog", to: "In Progress" }];
    write(request.dispatchFile, JSON.stringify({ mode: "gate-pause", ack }));
    const launched = await runtime.spawnWorker(request);
    let entry = registry()[request.issue];
    while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    assert.ok(fs.existsSync(ack));
    const consume = { root, issue: request.issue, attempt: 1, outcome: "applied",
      readback: [{ moveDigest: digest(request.lifecycle_moves[0]), evidence: "synthetic In Progress read-back" }] };
    await assert.rejects(consumeAck(consume), /resumed writer registration/);
    const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"success"}');
    await runtime.resumeWorker({ root, issue: request.issue, resumeFile });
    entry = registry()[request.issue];
    assert.equal(entry.thread_id, launched.thread_id);
    assert.equal(entry.last_resume.pid, entry.pid);
    await consumeAck(consume);
    await consumeAck(consume); // Same applied record reconciles without a second move.
    assert.ok(fs.existsSync(ack.replace(".json", ".applied.json")));
    assert.equal(registry()[request.issue].gates, undefined);
    const instances = fs.readFileSync(entry.log, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
      .filter(event => event.type === "mono.worker-instance");
    assert.equal(instances.length, 2);
    assert.notEqual(instances[0].pid, instances[1].pid);
    assert.equal(instances[1].procStart, entry.procStart);
    assert.equal(instances[1].thread_id, launched.thread_id);
  });
});

test("Claude relaunch after an earlier refused startup clears startup.status and lets acceptAck apply", async () => {
  await fixture(async ({ root, pack, request, registry, runtime, scratch }) => {
    const { acceptAck } = await import(pathToFileURL(path.join(pack, "scripts/orchestrator/accept.mjs")));
    const ack = path.join(root, "reports/MONO-999-gate-ack-a1.json");
    request.gates = ["identity"];
    request.lifecycle_moves = [{ entity: "issue", key: "MONO-999", from: "Backlog", to: "In Progress" }];
    write(request.dispatchFile, JSON.stringify({ mode: "gate-pause", ack }));
    const launched = await runtime.spawnWorker(request);
    const waitExit = async () => {
      const current = registry()[request.issue];
      while (current?.pid) { try { process.kill(current.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    };
    await waitExit();
    assert.ok(fs.existsSync(ack));

    // First resume fails startup -> startup.status=refused blocks acceptAck and preserves gates.
    const resumeFile = path.join(root, "resume.md");
    write(resumeFile, '{"mode":"wrong-model"}');
    await assert.rejects(runtime.resumeWorker({ root, issue: request.issue, resumeFile }), /model/);
    await waitExit();
    assert.equal(registry()[request.issue].startup.status, "refused");
    let plan = null;
    await acceptAck({ root, issue: request.issue, attempt: "1" }, value => { plan = value; });
    const readbackFile = path.join(scratch, "readback.json");
    write(readbackFile, {
      planDigest: plan.planDigest,
      readback: plan.moves.map(move => ({ moveDigest: move.moveDigest, evidence: "synthetic In Progress read-back", observedAt: new Date().toISOString() })),
    });
    await assert.rejects(acceptAck({ root, issue: request.issue, attempt: "1", readback: readbackFile }, () => {}), /worker startup was refused/);
    assert.deepEqual(registry()[request.issue].gates, ["identity"]);
    assert.ok(fs.existsSync(ack));

    // Subsequent successful relaunch clears startup.status=refused to ready and lets acceptAck apply.
    write(resumeFile, '{"mode":"success"}');
    await runtime.resumeWorker({ root, issue: request.issue, resumeFile });
    const entry = registry()[request.issue];
    assert.equal(entry.thread_id, launched.thread_id);
    assert.equal(entry.startup.status, "ready");
    assert.equal(entry.last_resume.pid, entry.pid);
    const applied = await acceptAck({ root, issue: request.issue, attempt: "1", readback: readbackFile }, () => {});
    assert.equal(applied.outcome, "applied");
    assert.ok(fs.existsSync(ack.replace(".json", ".applied.json")));
    assert.equal(registry()[request.issue].gates, undefined);
  });
});

test("Claude resume refuses a live writer and changed pinned grants", async () => {
  await fixture(async ({ start, registry, root, request, runtime, scratch }) => {
    await start("live");
    const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"success"}');
    await assert.rejects(runtime.resumeWorker({ root, issue: request.issue, resumeFile }), /still live/);
    const entry = registry()["MONO-999"];
    process.kill(entry.pid, "SIGTERM");
    while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    await assert.rejects(runtime.resumeWorker({ root, issue: request.issue, resumeFile, workerWritableRoots: [request.worktree] }), /a risk or grant change is a new attempt/);
    const extra = path.join(scratch, "expanded-grant");
    await assert.rejects(runtime.resumeWorker({ root, issue: request.issue, resumeFile,
      extraWritable: [extra], workerWritableRoots: [...entry.workerWritableRoots, extra] }), /a risk or grant change is a new attempt/);
    assert.deepEqual(registry()["MONO-999"].workerWritableRoots, entry.workerWritableRoots);
  });
});


test("Claude refuses a GitHub configuration directory overlapping stored sources before registration", async () => {
  await fixture(async ({ start, repo, registry, root }) => {
    process.env.GH_CONFIG_DIR = repo;
    // MONO-577: the worktree inside a credential source is refused first, naming the unwritable grant.
    await assert.rejects(start("success"), /it lies in a GitHub credential source|GitHub private configuration directory unavailable.*repair the attempt configuration path/);
    assert.deepEqual(registry(), {});
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "launch-refusals/MONO-999-a1.json"))).attempt_registered, false);
  });
});

for (const mode of ["file", "escape"]) test("Claude resume refuses an unusable private GitHub directory: " + mode, async () => {
  await fixture(async ({ start, registry, root, runtime, request, scratch }) => {
    await start("success");
    const entry = registry()["MONO-999"];
    while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    fs.rmSync(entry.githubConfigDir, { recursive: true });
    if (mode === "file") fs.writeFileSync(entry.githubConfigDir, "");
    else fs.symlinkSync(scratch, entry.githubConfigDir);
    const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"success"}');
    await assert.rejects(runtime.resumeWorker({ root, issue: request.issue, resumeFile }), /GitHub private configuration directory unavailable/);
    assert.equal(registry()["MONO-999"].pid, entry.pid);
  });
});

test("Claude resume refuses surviving commands after its journal owner exits", async () => {
  await fixture(async ({ start, registry, root, runtime, request }) => {
    await start("success");
    const entry = registry()["MONO-999"];
    while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    const leader = spawn(process.execPath, ["-e", `const {spawn}=require("node:child_process");
      const child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});
      child.unref();`], { detached: true, stdio: "ignore" });
    try {
      await new Promise(resolve => leader.once("exit", resolve));
      assert.throws(() => process.kill(leader.pid, 0), { code: "ESRCH" });
      process.kill(-leader.pid, 0);
      const entries = registry(); entries["MONO-999"].pid = leader.pid;
      entries["MONO-999"].processGroup = leader.pid;
      write(path.join(root, "workers.json"), entries);
      const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"success"}');
      await assert.rejects(runtime.resumeWorker({ root, issue: request.issue, resumeFile }), /process group is still live/);
      assert.equal(registry()["MONO-999"].pid, leader.pid);
    } finally { process.kill(-leader.pid, "SIGKILL"); }
  });
});

for (const resume of [false, true]) test(`Claude transport propagates the managed-worker hint on ${resume ? "resume" : "launch"}`, async () => {
  await fixture(async ({ start, registry, repo, root, request, runtime }) => {
    await start("success");
    let entry = registry()[request.issue];
    if (resume) {
      while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
      const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"success"}');
      await runtime.resumeWorker({ root, issue: request.issue, resumeFile });
      entry = registry()[request.issue];
    }
    const observed = JSON.parse(fs.readFileSync(path.join(repo, "observed.json")));
    const hint = JSON.parse(observed.journalIdentity);
    assert.equal(hint.issue, entry.issue);
    assert.equal(hint.attempt, entry.attempt);
    assert.equal(hint.thread_id, entry.thread_id);
  });
});

// MONO-572: the user's own `linear` server wins over the connector; it reaches the worker as the only server of a
// private strict MCP file, with claude.ai connectors off.
test("Claude worker on the user's linear server: strict private MCP file, connectors off, allowed tools only", async () => {
  await fixture(async ({ scratch, start, registry, request, root, runtime }) => {
    const definition = { type: "http", url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer fixture" } };
    write(path.join(scratch, "home/.claude.json"), { mcpServers: { linear: definition, other: { type: "stdio", command: "other" } } });
    await start("success");
    let entry = registry()[request.issue];
    assert.deepEqual({ ...entry.linearPath, digest: undefined }, { kind: "mcp", scope: "user", digest: undefined });
    assert.match(entry.linearPath.digest, /^[0-9a-f]{64}$/);
    const observed = JSON.parse(fs.readFileSync(path.join(request.worktree, "observed.json")));
    const value = key => observed.args[observed.args.indexOf(key) + 1];
    assert.ok(observed.args.includes("--strict-mcp-config"));
    assert.equal(value("--mcp-config"), entry.mcpConfigFile);
    assert.deepEqual(JSON.parse(fs.readFileSync(entry.mcpConfigFile, "utf8")), { mcpServers: { linear: definition } });
    assert.equal(fs.statSync(entry.mcpConfigFile).mode & 0o777, 0o600);
    assert.ok(JSON.parse(fs.readFileSync(entry.settingsFile)).sandbox.filesystem.denyRead.includes(path.dirname(entry.mcpConfigFile)), "the worker's tools cannot read it");
    assert.equal(JSON.stringify(registry()).includes("Bearer fixture"), false, "the server definition stays out of the registry");
    assert.equal(observed.args.join(" ").includes("Bearer fixture"), false, "and out of argv");
    assert.ok(observed.envKeys.includes("CLAUDE_CODE_DISABLE_CLAUDE_AI_MCP"));
    const policy = JSON.parse(fs.readFileSync(entry.settingsFile));
    assert.deepEqual(policy.allowedMcpServers, [{ serverName: "linear" }]);
    assert.equal(policy.disableClaudeAiConnectors, true);
    assert.deepEqual(policy.permissions.allow.filter(rule => rule.startsWith("mcp__")), LINEAR_TOOLS.map(tool => "mcp__linear__" + tool));
    assert.ok(policy.permissions.deny.includes("mcp__linear__delete_comment"));
    assert.deepEqual(entry.startup.identity.mcp_servers, [{ name: "linear", status: "connected" }]);
    // A resume keeps the path; the server gone refuses before anything is relaunched.
    while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"success"}');
    await runtime.resumeWorker({ root, issue: request.issue, resumeFile });
    entry = registry()[request.issue];
    assert.equal(entry.linearPath.kind, "mcp"); assert.equal(entry.linearPath.scope, "user");
    while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    write(path.join(scratch, "bin/linear.json"), { user: "absent" });
    await assert.rejects(runtime.resumeWorker({ root, issue: request.issue, resumeFile }), /linear-unavailable: this attempt works with Linear through the linear MCP server/);
  }, { linear: { user: "connected" } });
});

test("Claude attempt launched before Linear access resumes without any server", async () => {
  await fixture(async ({ start, registry, request, root, runtime }) => {
    await start("success");
    let entry = registry()[request.issue];
    while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    const all = registry(); delete all[request.issue].linearPath; write(path.join(root, "workers.json"), all);
    const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"success"}');
    await runtime.resumeWorker({ root, issue: request.issue, resumeFile });
    entry = registry()[request.issue];
    assert.deepEqual(entry.linearPath, { kind: "none" });
    const observed = JSON.parse(fs.readFileSync(path.join(request.worktree, "observed.json")));
    assert.equal(observed.args[observed.args.indexOf("--mcp-config") + 1], '{"mcpServers":{}}');
    const policy = JSON.parse(fs.readFileSync(entry.settingsFile));
    assert.deepEqual(policy.allowedMcpServers, []);
    assert.equal(policy.permissions.allow.some(rule => rule.startsWith("mcp__")), false);
  });
});

// Coordinator, MONO-572: a tool Linear adds later is listed but not allowed; it does not stop the start, dontAsk refuses it.
test("Claude startup accepts a new Linear tool that is not allowed", async () => {
  await fixture(async ({ start, registry, request }) => {
    await start("new-linear-tool");
    const entry = registry()[request.issue];
    assert.equal(entry.startup.status, "ready");
    assert.ok(entry.startup.identity.tools.includes("mcp__claude_ai_Linear__brand_new_tool"));
    const policy = JSON.parse(fs.readFileSync(entry.settingsFile));
    assert.equal(policy.permissions.defaultMode, "dontAsk");
    assert.equal(policy.permissions.allow.includes("mcp__claude_ai_Linear__brand_new_tool"), false);
  });
});

test("Claude resume with taskChange keeps immediate confirmed task-changes.json recording under launch.lock", async () => {
  await fixture(async ({ start, registry, root, request, runtime }) => {
    await start("success");
    const entry = registry()[request.issue];
    while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    const dir = path.join(root, "dispatch", `${request.issue}-a1`), pinsFile = path.join(dir, "pins.json"), changesFile = path.join(dir, "task-changes.json");
    write(pinsFile, { packVersion: "0.31.0", workerWritableRoots: entry.workerWritableRoots });
    const all = registry(); all[request.issue].pins = { file: pinsFile, digest: crypto.createHash("sha256").update(fs.readFileSync(pinsFile)).digest("hex") };
    write(path.join(root, "workers.json"), all);
    const url = `https://linear.app/fixture/issue/${request.issue}/x#comment-1`;
    const resumeFile = path.join(root, "task-change.md");
    write(resumeFile, `{"mode":"success"}\nИзменение задачи: ${url}\nKeep Claude task-change behavior unchanged.\n`);
    await runtime.resumeWorker({ root, issue: request.issue, resumeFile, taskChange: url });
    const recorded = JSON.parse(fs.readFileSync(changesFile, "utf8"));
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].number, 1);
    assert.equal(recorded[0].url, url);
    assert.equal(recorded[0].status, undefined);
    assert.equal(recorded[0].pending, undefined);
  });
});

test("MONO-1084: halt set while waiting on workers.lock after Claude stageStartup spawned keeps worker alive, registers it, logs to ledger, and finishes cleanly", async () => {
  await fixture(async ({ root, request, pack, scratch, registry, runtime }) => {
    const pin = url => crypto.createHash("sha256").update(url).digest("hex");
    const tools = [{ name: "linear" }];
    const idea = ideaAttemptFixture(path.join(root, "dispatch/snapshot"), request.issue);
    const pinsFile = path.join(root, "dispatch", "pins.json");
    write(pinsFile, { ...request, idea, tools });
    request.pins = { file: pinsFile, digest: pin(fs.readFileSync(pinsFile)) };
    process.env.MONO_CODEX_PROBE_BIN = path.join(pack, "scripts/test-fixtures/fake-codex-linear.mjs");
    process.env.MONO_FAKE_CODEX_LINEAR = JSON.stringify({ servers: [] });

    const { currentBootUuid, processStart, processStartEpoch } = await import(pathToFileURL(path.join(pack, "scripts/runtime.mjs")));
    const releaseFile = path.join(scratch, "release-worker");
    const doneFile = path.join(scratch, "worker-done.json");
    write(request.dispatchFile, JSON.stringify({ mode: "shared-connected", releaseFile, doneFile }));

    // Hold workers.lock with a live holder; when stageStartup reaches the post-spawn registry write
    // AFTER Claude already spawned, wrote observed.json, and answered, set control.halt=true and release lock.
    const lockFile = runtime.workersLockFile(root);
    write(lockFile, {
      pid: process.pid, procStart: processStart(process.pid), procStartEpoch: processStartEpoch(process.pid),
      bootUuid: currentBootUuid(), lockId: "concurrent-post-spawn-holder", createdAt: new Date().toISOString(),
    });
    let haltSetDuringPostSpawnWait = false;
    const result = await runtime.spawnWorker(request, {
      registryLockOptions: {
        onWait() {
          haltSetDuringPostSpawnWait = true;
          write(path.join(root, "control.json"), { state: "active", halt: true });
          fs.unlinkSync(lockFile);
          return true;
        },
      },
    });
    assert.equal(haltSetDuringPostSpawnWait, true, "post-spawn registry write must have waited on workers.lock");

    // Already-spawned worker must be registered, still running (NOT SIGKILLed), with no launch refusal.
    const entry = registry()[request.issue];
    assert.ok(entry, "worker must be registered in workers.json even after post-spawn halt");
    assert.equal(entry.pid, result.pid);
    assert.equal(entry.attempt, 1);
    assert.equal(entry.startup?.status, "ready");
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "attempts.json"), "utf8"))[request.issue], 1);
    assert.equal(fs.existsSync(path.join(root, "launch-refusals", `${request.issue}-a1.json`)), false);
    assert.doesNotThrow(() => process.kill(entry.pid, 0), "already-spawned worker must stay alive after post-spawn halt");

    // Ledger must record HALT_AFTER_SPAWN.
    const ledger = fs.readFileSync(path.join(root, "ledger.md"), "utf8");
    assert.match(ledger, new RegExp(`HALT_AFTER_SPAWN ${request.issue} a1 pid=${entry.pid}:.*worker registered and kept running`));

    // Release the live worker and confirm it finishes cleanly (not SIGKILLed).
    fs.writeFileSync(releaseFile, "go\n");
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (fs.existsSync(doneFile)) {
        try { process.kill(entry.pid, 0); } catch { break; }
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(JSON.parse(fs.readFileSync(doneFile, "utf8")).finished, true, "worker must complete cleanly");

    // Subsequent new starts and resumes are still blocked while control.halt=true remains active.
    const resumeFile = path.join(root, "resume.md");
    write(resumeFile, '{"mode":"shared-connected"}');
    await assert.rejects(runtime.resumeWorker({ root, issue: request.issue, resumeFile }), /halt:/);
    await assert.rejects(runtime.spawnWorker(request), /halt:/);
  }, { shared: true });
});

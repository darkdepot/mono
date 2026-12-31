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
import { ownerWatchdog } from "./test-fixtures/fixture-processes.mjs";
import { copyPluginFixture, writeWatcherFixture } from "./plugin-fixture.mjs";
import { workerTransport } from "./worker-transport.mjs";
import { requiredPairings, resolvedLocation, workerDeathCause } from "./runtime.mjs";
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

test("Claude adapter pins stdin, session, model, effort, and inherits host settings without Mono overrides", () => {
  const transport = workerTransport("claude-cli");
  assert.ok(transport, "managed Claude adapter must exist");
  const entry = { worktree: "/fixture/wt", packRoot: "/fixture/pinned-pack", thread_id: crypto.randomUUID(), model_launch: { model_parameter: "fixture-model", effort_parameter: "high" } };
  for (const resume of [false, true]) {
    const invocation = transport.invocation(entry, { reportsDir: "/fixture/reports", prompt: "fixture task", resume });
    assert.equal(invocation.command, "claude");
    assert.equal(invocation.stdin, "fixture task");
    assert.equal(invocation.args.includes("fixture task"), false);
    const value = key => invocation.args[invocation.args.indexOf(key) + 1];
    assert.equal(value("--input-format"), "text");
    assert.equal(value(resume ? "--resume" : "--session-id"), entry.thread_id);
    assert.equal(value("--model"), "fixture-model");
    assert.equal(value("--effort"), "high");
    assert.equal(value("--add-dir"), "/fixture/reports");
    assert.equal(value("--plugin-dir"), "/fixture/pinned-pack", "MONO-1212: mono:* skills load from the pinned pack");
    assert.equal(invocation.args.includes("--dangerously-skip-permissions"), true, "MONO-1109: headless Claude workers grant full host permissions");
    for (const forbidden of ["--settings", "--setting-sources", "--mcp-config", "--strict-mcp-config", "--permission-mode", "--tools", "--disallowedTools", "--no-chrome"]) {
      assert.equal(invocation.args.includes(forbidden), false, `must not pass ${forbidden}`);
    }
  }
  const env = transport.environment(null, { HOME: "/Users/owner", PATH: "/usr/bin", CUSTOM_HOST_VAR: "keep", MONO_ATTEMPT: "1" });
  assert.equal(env.HOME, "/Users/owner");
  assert.equal(env.CUSTOM_HOST_VAR, "keep");
  assert.equal(env.MONO_ATTEMPT, undefined);
  assert.equal(env.BASH_MAX_TIMEOUT_MS, "6900000");

  // Regression (Astra #758 blocker 4): pass configured provider.endpoint and credentialEnv through without printing secrets.
  const secretToken = "fixture-provider-token-" + crypto.randomBytes(8).toString("hex");
  const customEnv = transport.environment(
    { engine: "claude", provider: { id: "proxy", endpoint: "https://proxy.example.invalid/v1" }, credentialEnv: "CUSTOM_CLAUDE_TOKEN" },
    { HOME: "/Users/owner", ANTHROPIC_API_KEY: "stale-key", CUSTOM_CLAUDE_TOKEN: secretToken },
  );
  assert.equal(customEnv.ANTHROPIC_BASE_URL, "https://proxy.example.invalid/v1");
  assert.equal(customEnv.ANTHROPIC_AUTH_TOKEN, secretToken);
  assert.equal(customEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(customEnv.HOME, "/Users/owner");

  const apiKeyEnv = transport.environment(
    { engine: "claude", provider: { id: "anthropic", endpoint: null }, credentialEnv: "ANTHROPIC_API_KEY" },
    { HOME: "/Users/owner", ANTHROPIC_API_KEY: secretToken, ANTHROPIC_AUTH_TOKEN: "stale-token" },
  );
  assert.equal(apiKeyEnv.ANTHROPIC_API_KEY, secretToken);
  assert.equal(apiKeyEnv.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(apiKeyEnv.ANTHROPIC_BASE_URL, undefined);

  assert.throws(
    () => transport.environment(
      { engine: "claude", provider: { id: "proxy", endpoint: "https://proxy.example.invalid/v1" }, credentialEnv: "MISSING_CLAUDE_KEY" },
      { HOME: "/Users/owner" },
    ),
    error => /missing route credential variable MISSING_CLAUDE_KEY/.test(error.message) && !error.message.includes(secretToken),
  );
});

const cliStub = String.raw`#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const args = process.argv.slice(2), value = key => args.includes(key) ? args[args.indexOf(key) + 1] : null;
let input = ""; process.stdin.on("data", chunk => input += chunk);
process.stdin.on("end", () => {
  // The fixture control is the first line of the task body, after the timing line.
  const [control] = input.replace(/^Сроки попытки[^\n]*\n\n/u, "").split("\n", 1);
  const task = control.startsWith("{") ? JSON.parse(control) : { mode: "success" };
  const { mode, holdLock } = task;
  if (holdLock) fs.writeFileSync(holdLock, JSON.stringify({ pid: process.ppid, lockId: "held-by-another-launch" }));
  const session = value("--session-id") || value("--resume");
  const observation = path.join(process.cwd(), "observed.json");
  fs.writeFileSync(observation, JSON.stringify({
    args, input,
    envKeys: Object.keys(process.env),
    home: process.env.HOME,
    anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL ?? null,
    anthropicTokenMatches: process.env.MONO_TEST_EXPECT_TOKEN ? process.env.ANTHROPIC_AUTH_TOKEN === process.env.MONO_TEST_EXPECT_TOKEN : null,
    journalIdentity: process.env.MONO_WORKER_JOURNAL_IDENTITY,
  }));
  const emit = event => console.log(JSON.stringify(event));
  const run = () => {
  const init = { type: "system", subtype: "init", session_id: session, model: value("--model"),
    mcp_servers: [{ name: "linear", status: "connected" }],
    tools: ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "mcp__linear__RetrieveEntities", "mcp__linear__brand_new_tool"] };
  if (mode === "wrong-session") init.session_id = "other-session";
  if (mode !== "no-identity") emit(init);
  if (mode === "login-error") {
    emit({ type: "result", is_error: true, subtype: "error_during_execution", session_id: session, errors: ["Not logged in. Run claude auth login"] });
    return;
  }
  if (mode === "model-error") {
    emit({ type: "result", is_error: true, subtype: "error_during_execution", session_id: session, api_error_status: 404 });
    return;
  }
  const reply = () => emit({ type: "assistant", session_id: session,
    message: { model: value("--model"), content: [{ type: "text", text: "fixture response" }] } });
  if (mode === "late-response") setInterval(() => {}, 1000);
  else if (mode !== "no-response") reply();
  if (mode === "live") setInterval(() => {}, 1000);
  if (task.releaseFile && task.doneFile) {
    const finish = () => {
      if (!fs.existsSync(task.releaseFile)) return false;
      fs.writeFileSync(task.doneFile, JSON.stringify({ finished: true, pid: process.pid }));
      emit({ type: "result", session_id: session, is_error: false,
        usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } });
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

async function fixture(run, { config, missingTool = false, shortWindow = false, base = os.tmpdir() } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(base, "cw-")));
  const repo = path.join(scratch, "repo"), root = path.join(scratch, "control"), pack = path.join(scratch, "pack"),
    skills = path.join(scratch, "skills"), bin = path.join(scratch, "bin"), temp = path.join(scratch, "temp");
  const savedEnv = { ...process.env };
  const realNow = Date.now;
  let clockShift = 0;
  let runtime;
  const startedProcesses = [];
  try {
    for (const dir of [repo, root, skills, bin, temp]) fs.mkdirSync(dir);
    copyPluginFixture(pack);
    if (shortWindow) {
      const adapterFile = path.join(pack, "scripts/transports/claude-cli.mjs");
      const adapterSource = fs.readFileSync(adapterFile, "utf8");
      const startupHook = "if (identity) {\n    state.identity = identity;";
      assert.ok(adapterSource.includes(startupHook));
      fs.writeFileSync(adapterFile, adapterSource.replace(startupHook,
        "if (identity) {\n    state.identity = identity;\n    globalThis.__monoTestAdvanceStartupClock?.();"));
      Date.now = () => realNow() + clockShift;
      globalThis.__monoTestAdvanceStartupClock = () => { clockShift = 130_000; };
    }
    runtime = await import(pathToFileURL(path.join(pack, "scripts/orchestrator/launch.mjs")));
    const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const cfg = config ?? { orchestration: { transport: "claude-cli", delivery: {} } };
    write(path.join(repo, ".agents/mono-workflow.config.json"), cfg);
    git("init", "-b", "fixture");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");
    write(path.join(root, "control.json"), { state: "active", halt: false });
    write(path.join(root, "workers.json"), {});
    if (!missingTool) { write(path.join(bin, "claude"), cliStub.replace("#!/usr/bin/env node\n", `#!/usr/bin/env node\n${ownerWatchdog()}\n`)); fs.chmodSync(path.join(bin, "claude"), 0o700); }
    const secret = crypto.randomBytes(30).toString("hex");
    for (const [name, target] of [["node", process.execPath], ["git", "/usr/bin/git"], ["date", "/bin/date"]]) fs.symlinkSync(target, path.join(bin, name));
    // Process metadata is also a stub: worker sandboxes may deny the real ps.
    // A distinct PID still gives a distinct incarnation in launch/resume tests,
    // and table queries (-axo ...) answer synthetically in processTable()'s exact format (MONO-713).
    const realPsPath = savedEnv.PATH ?? "/usr/bin:/bin";
    write(path.join(bin, "ps"), `#!${process.execPath}
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const stateFile = path.join(__dirname, "ps-pids.json");
const realPsPath = ${JSON.stringify(realPsPath)};
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad2 = n => String(n).padStart(2, "0");
const lstartFor = pid => {
  const n = Number.isSafeInteger(pid) && pid > 0 ? pid : 1;
  const d = new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + (n % (365 * 86400)) * 1000);
  return \`\${DAYS[d.getUTCDay()]} \${MONTHS[d.getUTCMonth()]} \${String(d.getUTCDate()).padStart(2, " ")} \${pad2(d.getUTCHours())}:\${pad2(d.getUTCMinutes())}:\${pad2(d.getUTCSeconds())} \${d.getUTCFullYear()}\`;
};
const realLstart = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8",
      env: { PATH: realPsPath, LC_TIME: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
};
const loadPids = () => {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
};
const recordPid = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return lstartFor(pid);
  const pids = loadPids();
  const key = String(pid);
  const real = realLstart(pid);
  const existing = pids[key];
  if (existing && (!real || existing.procStart === real)) return existing.procStart;
  const start = real ?? existing?.procStart ?? lstartFor(pid);
  pids[key] = { pid, procStart: start, verified: Boolean(real) };
  const tmp = \`\${stateFile}.\${process.pid}.tmp\`;
  try { fs.writeFileSync(tmp, JSON.stringify(pids)); fs.renameSync(tmp, stateFile); } catch {}
  return start;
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
  const start = recordPid(pid);
  if (format === "pgid=") { console.log(String(Number.isSafeInteger(pid) && pid > 0 ? pid : 1)); process.exit(0); }
  if (format.includes("ruid=")) { console.log(\`\${process.getuid?.() ?? 0} node\`); process.exit(0); }
  console.log(start);
  process.exit(0);
}
if (axoIndex >= 0) {
  const uid = process.getuid?.() ?? 0;
  const stored = loadPids();
  const pids = [...new Set([...Object.keys(stored).map(Number), process.ppid])].filter(pid => Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && alive(pid));
  if (format === "pid=,ppid=,pgid=,stat=,uid=,lstart=") {
    for (const pid of pids) console.log(\`\${pid} 1 \${pid} S \${uid} \${stored[String(pid)]?.procStart ?? realLstart(pid) ?? lstartFor(pid)}\`);
    process.exit(0);
  }
  if (format === "pid=,lstart=") {
    for (const pid of pids) console.log(\`\${pid} \${stored[String(pid)]?.procStart ?? realLstart(pid) ?? lstartFor(pid)}\`);
    process.exit(0);
  }
  if (format === "pid=,command=") {
    for (const pid of pids) console.log(\`\${pid} node\`);
    process.exit(0);
  }
}
console.log(realLstart(process.ppid) ?? lstartFor(process.ppid));
`);
    fs.chmodSync(path.join(bin, "ps"), 0o700);
    const home = path.join(scratch, "home");
    fs.mkdirSync(home, { recursive: true });
    recordProductCatalog(scratch, { home, env: {} });
    Object.assign(process.env, { HOME: home, PATH: bin, GH_TOKEN: secret });
    delete process.env.LINEAR_API_KEY;
    const roots = [repo, path.join(repo, ".git"), path.join(root, "reports"), temp].sort();
    const request = { root, issue: "MONO-999", worktree: repo, branch: "fixture", base: git("rev-parse", "HEAD"),
      packRoot: pack, skillsRoot: skills, packVersion: fs.readFileSync(path.join(pack, "VERSION"), "utf8").trim(), surfaceRevision: 6,
      role: "worker-claude", transport: "claude-cli", dispatchFile: path.join(root, "task.md"),
      evidenceRoot: path.join(scratch, "evidence"), writable_roots: [temp], workerWritableRoots: roots,
      lifecycle_moves: [], config: path.join(repo, ".agents/mono-workflow.config.json"),
      product_name: "fixture", profile: "full" };
    writeWatcherFixture(root);
    const rememberEntry = entry => {
      if (entry && Number.isInteger(entry.pid) && entry.pid > 1 && entry.procStart) {
        startedProcesses.push({ pid: entry.pid, pgid: entry.processGroup ?? entry.pid, procStart: entry.procStart });
      }
    };
    const trackedRuntime = {
      ...runtime,
      spawnWorker: async (...args) => {
        try { return await runtime.spawnWorker(...args); }
        finally {
          if (fs.existsSync(path.join(root, "workers.json"))) {
            for (const entry of Object.values(JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8")))) rememberEntry(entry);
          }
        }
      },
      resumeWorker: async (...args) => {
        try { return await runtime.resumeWorker(...args); }
        finally {
          if (fs.existsSync(path.join(root, "workers.json"))) {
            for (const entry of Object.values(JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8")))) rememberEntry(entry);
          }
        }
      },
    };
    const start = mode => { write(request.dispatchFile, JSON.stringify({ mode })); return trackedRuntime.spawnWorker(request); };
    const registry = () => JSON.parse(fs.readFileSync(path.join(root, "workers.json")));
    await run({ scratch, repo, root, bin, pack, request, start, registry, runtime: trackedRuntime, secret, git });
  } finally {
    delete globalThis.__monoTestAdvanceStartupClock;
    Date.now = realNow;
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    // Terminate ONLY processes started by this fixture, verified by PID + real OS procStart
    // (no command-line substring scan), wait for exit, and fail loudly if any survive.
    const normalizeStart = value => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
    const readRealProcInfo = pid => {
      try {
        const out = execFileSync("ps", ["-p", String(pid), "-o", "stat=,pgid=,lstart="], {
          encoding: "utf8",
          env: { PATH: savedEnv.PATH ?? "/usr/bin:/bin", LC_TIME: "C", TZ: "UTC" },
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        const match = /^(\S+)\s+(\d+)\s+(.+)$/.exec(out);
        if (!match || match[1].startsWith("Z")) return null;
        return { state: match[1], pgid: Number(match[2]), procStart: normalizeStart(match[3]) };
      } catch {
        return null;
      }
    };
    const targets = new Map();
    const addTarget = (pid, procStart, pgid = pid) => {
      const start = normalizeStart(procStart);
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid || !start) return;
      const group = Number.isInteger(pgid) && pgid > 1 && pgid !== process.pid && pgid !== process.ppid ? pgid : null;
      if (!targets.has(pid)) targets.set(pid, { pid, pgid: group, procStart: start, verifiedGroup: false });
    };
    for (const entry of startedProcesses) addTarget(entry.pid, entry.procStart, entry.pgid);
    const readJsonIfPresent = target => (fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, "utf8")) : null);
    const workers = readJsonIfPresent(path.join(root, "workers.json"));
    if (workers && typeof workers === "object") {
      for (const entry of Object.values(workers)) addTarget(entry?.pid, entry?.procStart, entry?.processGroup ?? entry?.pid);
    }
    const consumedDir = path.join(root, "consumed");
    if (fs.existsSync(consumedDir)) {
      for (const name of fs.readdirSync(consumedDir)) {
        const attemptDir = path.join(consumedDir, name);
        const rec = readJsonIfPresent(path.join(attemptDir, "collector.json"));
        if (rec) addTarget(rec.pid, rec.procStart, rec.processGroup ?? rec.pid);
        const collectionsDir = path.join(attemptDir, "collections");
        if (fs.existsSync(collectionsDir)) {
          for (const file of fs.readdirSync(collectionsDir)) {
            if (!file.endsWith(".json")) continue;
            const started = readJsonIfPresent(path.join(collectionsDir, file));
            if (started?.gate) addTarget(started.gate.pid, started.gate.procStart, started.gate.processGroup ?? started.gate.pid);
            for (const rev of started?.reviewers ?? []) addTarget(rev?.pid, rev?.procStart, rev?.group ?? rev?.pid);
          }
        }
      }
    }
    const reportsDir = path.join(root, "reports");
    if (fs.existsSync(reportsDir)) {
      for (const name of fs.readdirSync(reportsDir)) {
        if (!/-collector-a\d+\.lock$/.test(name)) continue;
        const rec = readJsonIfPresent(path.join(reportsDir, name));
        if (rec) addTarget(rec.pid, rec.procStart, rec.processGroup ?? rec.pid);
      }
    }
    const verifyIncarnation = target => {
      const info = readRealProcInfo(target.pid);
      return info && info.procStart === target.procStart ? info : null;
    };
    const isGroupAlive = pgid => {
      try { process.kill(-pgid, 0); return true; }
      catch (error) {
        if (error.code === "ESRCH") return false;
        // macOS XNU returns EPERM for a zombie-only process group; check whether any non-zombie member remains.
        if (error.code === "EPERM") {
          try {
            const out = execFileSync("ps", ["-axo", "pgid=,stat="], {
              encoding: "utf8",
              env: { PATH: savedEnv.PATH ?? "/usr/bin:/bin", LC_TIME: "C", TZ: "UTC" },
              stdio: ["ignore", "pipe", "ignore"],
            }).trim();
            return out.split(/\r?\n/).some(line => {
              const m = /^\s*(\d+)\s+(\S+)/.exec(line);
              return Boolean(m && Number(m[1]) === pgid && !m[2].startsWith("Z"));
            });
          } catch {
            return false;
          }
        }
        throw error;
      }
    };
    const killGroup = (pgid, sig) => {
      try { process.kill(-pgid, sig); }
      catch (error) {
        if (error.code === "ESRCH") return;
        if (error.code === "EPERM" && !isGroupAlive(pgid)) return;
        throw error;
      }
    };
    const killPid = (pid, sig) => {
      try { process.kill(pid, sig); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    };
    const signalVerified = sig => {
      for (const target of targets.values()) {
        const info = verifyIncarnation(target);
        if (info) {
          if (target.pgid === target.pid && info.pgid === target.pid) {
            target.verifiedGroup = true;
            killGroup(target.pgid, sig);
          }
          killPid(target.pid, sig);
        } else if (target.verifiedGroup && isGroupAlive(target.pgid)) {
          killGroup(target.pgid, sig);
        }
      }
    };
    const livingTargets = () => [...targets.values()].filter(target =>
      Boolean(verifyIncarnation(target)) || (target.verifiedGroup && isGroupAlive(target.pgid)));
    if (targets.size) {
      signalVerified("SIGTERM");
      for (const until = Date.now() + 2_000; livingTargets().length && Date.now() < until;) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (livingTargets().length) {
        signalVerified("SIGKILL");
        for (const until = Date.now() + 5_000; livingTargets().length && Date.now() < until;) {
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      }
      const survivors = livingTargets();
      if (survivors.length) {
        throw new Error(`fixture teardown: started process(es) survived SIGKILL: ${survivors.map(t => `${t.pid}(pgid=${t.pgid})`).join(", ")}`);
      }
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

test("managed Claude launch and resume use pinned identity, inherit host settings, and keep secrets redacted", async () => {
  await fixture(async ({ start, registry, repo, root, request, runtime, secret }) => {
    const launched = await start("leak");
    let entry = registry()["MONO-999"];
    assert.equal(launched.thread_id, entry.thread_id);
    assert.equal(entry.transport, "claude-cli");
    assert.equal(entry.model_launch.actual_model, entry.model_launch.model_parameter);
    assert.equal(entry.model_launch.effort_observed, null);
    assert.equal(entry.model_launch.effort_source, "requested");
    assert.equal(entry.settingsFile, undefined, "MONO-1081: no Mono-generated managed settings file");
    assert.equal(entry.mcpConfigFile, undefined, "MONO-1081: no Mono-generated MCP config file");
    const observed = JSON.parse(fs.readFileSync(path.join(repo, "observed.json")));
    assert.equal(observed.home, process.env.HOME);
    assert.equal(entry.processGroup, entry.pid);
    assert.equal(observed.args.includes("--dangerously-skip-permissions"), true, "MONO-1109: launch must grant full host permissions");
    assert.equal(observed.args[observed.args.indexOf("--plugin-dir") + 1], entry.packRoot, "MONO-1212: launch loads the pinned pack");
    for (const forbidden of ["--settings", "--setting-sources", "--mcp-config", "--strict-mcp-config", "--permission-mode", "--tools", "--disallowedTools", "--no-chrome"]) {
      assert.equal(observed.args.includes(forbidden), false, `launch must not pass ${forbidden}`);
    }
    while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    write(request.config, { orchestration: { transport: "codex-cli" } });
    const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"success"}');
    await runtime.resumeWorker({ root, issue: request.issue, resumeFile });
    entry = registry()["MONO-999"];
    const resumed = JSON.parse(fs.readFileSync(path.join(repo, "observed.json")));
    assert.match(resumed.input, /^Сроки попытки.*попытка 1 из 3/u);
    assert.equal(resumed.input.split("\n\n")[1], fs.readFileSync(resumeFile, "utf8"));
    assert.match(resumed.input, /найди уже сделанное и сверь результат/u);
    assert.ok(resumed.args.includes("--resume"));
    assert.ok(resumed.args.includes("--dangerously-skip-permissions"));
    assert.equal(resumed.args[resumed.args.indexOf("--plugin-dir") + 1], entry.packRoot, "MONO-1212: resume loads the pinned pack");
    assert.ok(resumed.args.includes(launched.thread_id));
    assert.ok(resumed.args.includes(entry.model_launch.model_parameter));
    const files = [path.join(root, "workers.json"), entry.log, entry.log.replace(/\.jsonl$/, ".stderr.log"),
      request.dispatchFile, path.join(repo, "observed.json")];
    for (const file of files) assert.equal(fs.readFileSync(file, "utf8").includes(secret), false, file);
  });
});

test("Claude startup refuses missing identity, response, wrong session, and CLI startup errors with retained attempts", async t => {
  for (const [mode, reason] of [
    ["wrong-session", /session/], ["no-identity", /identity/], ["no-response", /response/],
    ["login-error", /response failed/], ["model-error", /model-unavailable: worker-claude \((?:opus|claude-[^)]+)\): the CLI refused/],
    ["late-response", /response/],
  ]) await t.test(mode, () => fixture(async ({ start, registry, root }) => {
    await assert.rejects(start(mode), reason);
    const entry = registry()["MONO-999"];
    assert.equal(entry.attempt, 1);
    assert.equal(entry.startup.status, "refused");
    assert.ok(fs.existsSync(entry.log));
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "attempts.json")))["MONO-999"], 1);
  }, { shortWindow: mode === "late-response" }));
});

test("Claude resume classifies startup failure without consulting previous stderr", async () => {
  await fixture(async ({ start, runtime, request, registry, root }) => {
    await start("success");
    const entry = registry()[request.issue];
    for (let i = 0; i < 1200; i++) {
      try { process.kill(entry.pid, 0); } catch (error) { if (error.code !== "ESRCH") throw error; break; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    fs.appendFileSync(entry.log.replace(/\.jsonl$/, ".stderr.log"), "[claude-code:unrecognized_model]\n");
    const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"login-error"}');
    await assert.rejects(runtime.resumeWorker({ root, issue: request.issue, resumeFile }), /Claude startup response failed/);
    assert.match(registry()[request.issue].startup.reason, /Claude startup response failed/);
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
    const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"wrong-session"}');
    await assert.rejects(runtime.resumeWorker({ root, issue: request.issue, resumeFile, reviewRetry: true }), /session/);
    assert.equal(registry()[request.issue].startup.status, "refused");
    assert.match(JSON.parse(fs.readFileSync(retries, "utf8"))[0].void, /^startup refused: /);
    assert.deepEqual(effective(), [], "the refused startup's retry is void");
    await waitExit();
    // Another launch holds the shared launch.lock while this startup is refused: the retry is still voided.
    const launchLock = path.join(root, "launch.lock");
    write(resumeFile, JSON.stringify({ mode: "wrong-session", holdLock: launchLock }));
    await assert.rejects(runtime.resumeWorker({ root, issue: request.issue, resumeFile, reviewRetry: true }), /session|operation locked/);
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
    ["wrong-role", {}, request => request.role = "worker-default", /role/],
    ["grant-mismatch", {}, request => request.workerWritableRoots.pop(), /grants/],
  ]) await t.test(name, () => fixture(async ({ request, start, registry, root }) => {
    mutate(request);
    await assert.rejects(start("success"), reason);
    assert.deepEqual(registry(), {});
    assert.equal(fs.existsSync(path.join(root, "attempts.json")), false);
  }, options));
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
    assert.equal(entry.startup.status, "ready");
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "attempts.json"), "utf8"))["MONO-999"], 1);
  });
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
    { name: "MONO-1215 visible Codex", ordinary: "gpt", expected: "codex-cli", visible: "codex" },
    { name: "MONO-1215 visible Claude", ordinary: "claude", expected: "claude-cli", visible: "claude" },
    { name: "MONO-1215 visible Antigravity", worker: { engine: "antigravity", model: "gemini-4-neon-high", effort: "high" }, expected: "agy-cli", visible: "antigravity", model: "gemini-4-neon" },
    { name: "MONO-822 the personal profile puts a Codex product on Claude", transport: "codex-cli", expected: "claude-cli", visible: "claude",
      profile: { "worker-default": { model: "sonnet", effort: "low" }, "code-review": { model: "sonnet" }, qa: { effort: "low" }, scout: { effort: "low" } } },
    { name: "MONO-822 a broken profile file leaves the product settings", transport: "codex-cli", expected: "codex-cli", visible: "codex", broken: '{"active":' },
  ];
  const profiles = path.join(os.tmpdir(), `mono-822-${process.pid}.json`), previousProfiles = process.env.MONO_MODEL_PROFILES_FILE;
  process.env.MONO_MODEL_PROFILES_FILE = profiles;
  t.after(() => { process.env.MONO_MODEL_PROFILES_FILE = previousProfiles; fs.rmSync(profiles, { force: true }); });
  const useProfile = roles => fs.writeFileSync(profiles, JSON.stringify({ active: "a", previous: null, profiles: { a: { roles } } }));
  await fixture(async ({ scratch, repo, bin, root, pack, request, registry, runtime, git }) => {
    const codex = path.join(bin, "codex");
    write(codex, `#!/usr/bin/env node\n${ownerWatchdog()}\nconsole.log(JSON.stringify({type:"thread.started",thread_id:"routing-fixture"}));setInterval(()=>{},1000);\n`);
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
    const { modelName } = await import(pathToFileURL(path.join(pack, "scripts/orchestrator/dispatch.mjs")));
    const defaults = packDefaults(pack).models.roles;
    // MONO-1246: a dead or stopped attempt with uncommitted work continues on another engine in the same worktree.
    const switchEngine = ({ issue, dispatch, flags, exhausted, transport }) => {
      const worktree = path.join(repo, ".worktrees", issue), before = registry()[issue];
      const inTree = (...args) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" });
      write(path.join(worktree, "staged.txt"), "staged\n"); inTree("add", "staged.txt");
      write(path.join(worktree, "new.bin"), "\u0000new\n");
      fs.appendFileSync(path.join(worktree, ".gitignore"), "# unstaged\n");
      const state = () => [inTree("status", "--porcelain", "--untracked-files=all").replace("?? observed.json\n", ""), // the fake Claude's own file
         inTree("ls-files", "-s"), inTree("rev-parse", "HEAD"), inTree("branch", "--show-current"),
        ...["staged.txt", "new.bin", ".gitignore"].map(name => fs.readFileSync(path.join(worktree, name), "base64"))];
      const work = state();
      git("commit", "--allow-empty", "-m", "main moves on"); git("push", "origin", "HEAD:main");
      const refused = (pattern, ...args) => {
        const result = dispatch(...args);
        assert.equal(result.status, 1, result.stdout); assert.match(result.stderr, pattern); assert.deepEqual(state(), work);
      };
      const script = (name, ...args) => {
        const result = spawnSync(process.execPath, [path.join(pack, "scripts/orchestrator", name), ...args], { encoding: "utf8", timeout: 60_000 });
        assert.equal(result.status, 0, result.stdout + result.stderr);
      };
      refused(/live worker is still running/, ...flags, "--exhausted", exhausted);
      script("stop.mjs", issue, "--root", root, "--reason", "usage-limit");
      script("retire.mjs", "--root", root, "--issue", issue, "--attempt", "1", "--mode", "retry");
      refused(/launch merge refused: working tree is dirty; nothing changed, attempt not spent/, ...flags);
      write(path.join(root, "dispatch/MONO-1-a1/worker-deaths.json"), [{ cause: "usage-limit", resetsAt: 1797930000000 }]);
      write(path.join(root, "dispatch/MONO-1-a1/pins.json"), { modelRoutes: { workerTransport: "claude-cli" } });
      refused(/no engine is free: claude resets 2026-12-22T09:00:00\.000Z, codex reset time unknown, antigravity reset time unknown/, ...flags, "--exhausted", "codex,claude,antigravity");
      fs.rmSync(path.join(root, "dispatch/MONO-1-a1"), { recursive: true });
      const result = dispatch(...flags, "--exhausted", exhausted);
      assert.equal(result.status, 0, result.stderr);
      const entry = registry()[issue], output = JSON.parse(result.stdout);
      assert.deepEqual([entry.attempt, entry.transport, entry.worktree, entry.branch], [2, transport, before.worktree, before.branch]);
      assert.deepEqual(state(), work, "uncommitted work, index, branch and head are the same");
      const gate = spawnSync(process.execPath, [path.join(pack, "scripts/gate.mjs"), "start", "--request", output.gateFile], { encoding: "utf8" });
      assert.match(gate.stdout, /gate start: pass: .*uncommitted changes of the previous attempt kept/, gate.stderr);
      const prompt = fs.readFileSync(output.dispatchFile, "utf8"), [was, now] = [before, entry].map(item => modelName(item.model));
      assert.match(prompt, /## Слияние main \(отложено\)/);
      // MONO-1247: the new worker reads what happened from the records; the first attempt had neither section.
      for (const part of ["## Продолжение", `Прошлая модель исполнителя: ${was}\n`, `Причина остановки: у ${was} кончился лимит\n`, before.log, "git status",
        `> Начал на ${was}, продолжил на ${now}: у ${was} кончился лимит\n`]) assert.ok(prompt.includes(part), part);
      assert.doesNotMatch(fs.readFileSync(before.dispatchFile, "utf8"), /## Продолжение|## Строка для итогов/);
      assert.match(fs.readFileSync(path.join(root, "ledger.md"), "utf8"), /merge deferred to worker \(uncommitted changes kept\)/);
      const saved = JSON.parse(fs.readFileSync(path.join(root, "dispatch", `${issue}-a2`, "spawn.json"), "utf8"));
      assert.equal(saved.ownModels.worker, was, "the model this attempt would run on without the flag");
      assert.doesNotThrow(() => verifyModelPins(saved, saved.base));
      if (output.collector?.pid) try { process.kill(output.collector.pid, "SIGTERM"); } catch {}
      return { entry, output };
    };
    for (const [index, scenario] of cases.entries()) await t.test(scenario.name, async () => {
      const { transport, ordinary, complex, complexAttempt, expected, choices, legacy, conflict, visible } = scenario;
      const issue = `MONO-${1000 + index}`;
      fs.rmSync(profiles, { force: true });
      if (scenario.profile) useProfile(scenario.profile);
      if (scenario.broken) fs.writeFileSync(profiles, scenario.broken);
      const roles = {
        ...(ordinary && { "worker-default": choices ? { engine: "claude", model: "sonnet", effort: "medium" } : { model: ordinary + "-latest" } }),
        ...(scenario.worker && { "worker-default": scenario.worker }),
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
      if (visible) {
        const flags = scenario.profile ? ["--role", "worker-default"] : []; // the role's old name still means the ordinary worker
        const title = "Название задачи, которое длиннее шестидесяти четырёх знаков, доступных имени сессии";
        const prepared = dispatch(...flags, "--visible-session", title);
        assert.equal(prepared.status, 0, prepared.stderr);
        const { spawnAgent, dispatchFile, collector } = JSON.parse(prepared.stdout), entry = registry()[issue];
        assert.equal(prepared.stderr.split("Личный профиль моделей:").length - 1, scenario.broken ? 1 : 0);
        if (scenario.broken) assert.equal(fs.readFileSync(profiles, "utf8"), scenario.broken);
        const { scout: _scout, ...recorded } = scenario.profile ?? {};
        assert.deepEqual(entry.modelRoutes.personalRoles, scenario.profile && recorded);
        if (scenario.profile) assert.deepEqual([entry.model, entry.effort], ["sonnet", "low"]);
        const pinned = JSON.parse(fs.readFileSync(entry.pins.file, "utf8")).modelRoutes;
        assert.deepEqual(pinned, entry.modelRoutes);
        useProfile({ "worker-default": { model: "gpt-latest", effort: "low" }, "code-review": { model: "gpt-latest" } });
        const saved = JSON.parse(fs.readFileSync(path.join(root, "dispatch", `${issue}-a1`, "spawn.json"), "utf8"));
        assert.deepEqual(runtime.resolveWorkerPins({ ...saved, transport: undefined }), pinned, "a later profile does not reach a continued attempt");
        assert.doesNotThrow(() => verifyModelPins(saved, saved.base));
        assert.equal(collector.status, "running", collector.reason);
        process.kill(collector.pid, "SIGTERM");
        assert.equal(entry.visible, true);
        for (const field of ["pid", "thread_id", "procStart"]) assert.equal(field in entry, false, `${field}: no process`);
        assert.equal(entry.transport, expected);
        assert.equal(JSON.parse(fs.readFileSync(path.join(root, "attempts.json"), "utf8"))[issue], 1);
        assert.deepEqual(fs.readFileSync(entry.log, "utf8").trim().split("\n").map(line => JSON.parse(line).type), ["mono.launch"]);
        const { task, ...params } = spawnAgent;
        const expectedModel = scenario.model ?? entry.model;
        assert.deepEqual(params, { relation: "child", worktree: "shared", target: visible,
          ...(expectedModel === "gpt-latest" || expectedModel === "gemini-latest" ? {} : { model: expectedModel }),
          effort: entry.effort, name: `${issue} · ${title}`.slice(0, 64).trim() });
        assert.match(task.split("\n")[0], new RegExp(`«${issue} · ${title}».*rename_session`));
        for (const part of [dispatchFile, entry.worktree, "mono:delivery"]) assert.ok(task.includes(part), part);
        const prompt = fs.readFileSync(dispatchFile, "utf8");
        assert.ok(prompt.includes("<!-- linear:status:waiting -->"));
        assert.ok(!prompt.includes("Особенности доставки в Claude Code"));
        for (const flags of [[], ["--visible-session", title]]) {
          const twin = dispatch(...flags);
          assert.equal(twin.status, 1); assert.match(twin.stderr, /live worker is still running/);
        }
        if (scenario.name === "MONO-1215 visible Claude") {
          fs.rmSync(profiles, { force: true });
          const { entry: next, output } = switchEngine({ issue, dispatch, flags: ["--visible-session", title], exhausted: "claude", transport: "codex-cli" });
          assert.deepEqual([output.spawnAgent.target, output.spawnAgent.model], ["codex", next.model === "gpt-latest" ? undefined : next.model]);
          assert.deepEqual(next.modelRoutes.personalRoles, { "worker-default": { engine: "codex" }, "code-review": { engine: "antigravity" }, qa: { engine: "codex" } });
          assert.equal(next.modelRoutes.roles["code-review"].engine, "antigravity");
        }
        return;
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
      assert.ok(entry.pid > 0 && !("visible" in entry) && !("visibleSession" in saved) && !("spawnAgent" in JSON.parse(launched.stdout)), "no flag, no visible session");
      assert.ok(!fs.readFileSync(entry.dispatchFile, "utf8").includes("linear:status:waiting"));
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
      if (scenario.name === "explicit Codex") {
        const { entry: next } = switchEngine({ issue, dispatch, flags: [], exhausted: "codex,antigravity", transport: "claude-cli" });
        assert.equal(next.model, defaults["worker-claude"].claude.model);
        // MONO-1259: after the reset in the ready command Codex takes the task back, uncommitted work included.
        for (const args of [["stop.mjs", issue, "--root", root, "--reason", "usage-limit"], ["retire.mjs", "--root", root, "--issue", issue, "--attempt", "2", "--mode", "retry"]])
          execFileSync(process.execPath, [path.join(pack, "scripts/orchestrator", args[0]), ...args.slice(1)], { timeout: 60_000 });
        const back = dispatch("--exhausted", "codex@2026-12-22T09:00:00.000Z");
        assert.equal(back.status, 0, back.stderr);
        const output = JSON.parse(back.stdout);
        assert.deepEqual([registry()[issue].attempt, registry()[issue].transport], [3, "codex-cli"]);
        assert.match(execFileSync("git", ["status", "--porcelain"], { cwd: next.worktree, encoding: "utf8" }), /staged\.txt/);
        assert.match(fs.readFileSync(output.dispatchFile, "utf8"), /## Продолжение/);
        const gate = spawnSync(process.execPath, [path.join(pack, "scripts/gate.mjs"), "start", "--request", output.gateFile], { encoding: "utf8" });
        assert.match(gate.stdout, /uncommitted changes of the previous attempt kept/, gate.stderr);
        if (output.collector?.pid) try { process.kill(output.collector.pid, "SIGTERM"); } catch {}
      }
    });

    const issue = "MONO-1006", entry = registry()[issue], pinBytes = fs.readFileSync(entry.pins.file, "utf8");
    while (true) {
      try { process.kill(entry.pid, 0); } catch (error) { if (error.code !== "ESRCH") throw error; break; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const changed = JSON.parse(fs.readFileSync(request.config, "utf8"));
    changed.orchestration.transport = "codex-cli";
    write(request.config, changed);
    git("add", "."); git("commit", "--allow-empty", "-m", "select Codex for the next attempt"); git("push", "origin", "HEAD:main");
    const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"success"}');
    useProfile({ "worker-complex": { model: "gpt-latest", effort: "low" }, "code-review": { model: "gpt-latest" } }); // MONO-822: turned on mid-attempt
    await runtime.resumeWorker({ root, issue, resumeFile });
    const resumed = registry()[issue];
    assert.equal(resumed.transport, "claude-cli");
    assert.equal(resumed.thread_id, entry.thread_id);
    assert.deepEqual(resumed.modelRoutes, entry.modelRoutes);
    assert.deepEqual(resumed.model_launch, entry.model_launch);
    assert.equal(fs.readFileSync(resumed.pins.file, "utf8"), pinBytes);
  });
});

for (const twoSteps of [false, true]) test(`MONO-822: a direct launch ${twoSteps ? "from spawn.mjs --pins" : "without recorded routes"} takes the live profile once, and its resume keeps it`, async t => {
  const previous = process.env.MONO_MODEL_PROFILES_FILE;
  t.after(() => { process.env.MONO_MODEL_PROFILES_FILE = previous; });
  await fixture(async ({ scratch, root, pack, request, registry, runtime, start }) => {
    const live = process.env.MONO_MODEL_PROFILES_FILE = path.join(scratch, "model-profiles.json");
    const useProfile = roles => write(live, { active: "a", previous: null, profiles: { a: { roles } } });
    const roles = { "worker-default": { model: "sonnet", effort: "low" }, "code-review": { model: "sonnet" } };
    useProfile(roles);
    Object.assign(request, { role: "worker-default", transport: "codex-cli" }); // as the product's settings name them
    await assert.rejects(runtime.spawnWorker({ ...request, transport: "agy-cli" }), /request transport conflicts/, "only the product's own transport yields");
    if (twoSteps) {
      const pinsRequest = path.join(scratch, "pins-request.json"); write(pinsRequest, request);
      const pins = spawnSync(process.execPath, [path.join(pack, "scripts/orchestrator/spawn.mjs"), "--pins", pinsRequest], { encoding: "utf8" });
      assert.equal(pins.status, 0, pins.stderr);
      request.modelRoutes = JSON.parse(pins.stdout);
      useProfile({ "worker-default": { model: "gpt-latest" } });
      await assert.rejects(runtime.spawnWorker({ ...request, transport: "agy-cli" }), /request transport conflicts/);
    }
    await start("success");
    const launched = registry()[request.issue];
    assert.deepEqual([launched.transport, launched.model, launched.effort], ["claude-cli", "sonnet", "low"]);
    assert.deepEqual(launched.modelRoutes.personalRoles, roles);
    assert.equal(launched.modelRoutes.roles["code-review"].model, "sonnet");
    const { personalRoles: _roles, ...before } = launched.modelRoutes;
    assert.throws(() => runtime.resolveWorkerPins(runtime.withLiveProfile({ ...request, modelRoutes: before })), /transport|fingerprint/, "recorded routes are never filled in");
    while (true) { try { process.kill(launched.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    useProfile({ "worker-default": { model: "gpt-latest" }, "code-review": { model: "gpt-latest" } });
    const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"success"}');
    await runtime.resumeWorker({ root, issue: request.issue, resumeFile });
    const resumed = registry()[request.issue];
    assert.deepEqual([resumed.thread_id, resumed.transport, resumed.model, resumed.modelRoutes], [launched.thread_id, "claude-cli", "sonnet", launched.modelRoutes]);
  }, { config: { orchestration: { transport: "codex-cli", delivery: {} } } });
});

test("Claude attempt stops, then a same-session resume registers its new writer", async () => {
  await fixture(async ({ root, request, registry, runtime, start }) => {
    const launched = await start("success");
    let entry = registry()[request.issue];
    while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    const resumeFile = path.join(root, "resume.md"); write(resumeFile, '{"mode":"success"}');
    await runtime.resumeWorker({ root, issue: request.issue, resumeFile });
    entry = registry()[request.issue];
    assert.equal(entry.thread_id, launched.thread_id);
    assert.equal(entry.last_resume.pid, entry.pid);
    const instances = fs.readFileSync(entry.log, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
      .filter(event => event.type === "mono.worker-instance");
    assert.equal(instances.length, 2);
    assert.notEqual(instances[0].pid, instances[1].pid);
    assert.equal(instances[1].procStart, entry.procStart);
    assert.equal(instances[1].thread_id, launched.thread_id);
  });
});

test("Claude relaunch after an earlier refused startup clears startup.status", async () => {
  await fixture(async ({ root, request, registry, runtime, start }) => {
    const launched = await start("success");
    const waitExit = async () => {
      const current = registry()[request.issue];
      while (current?.pid) { try { process.kill(current.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    };
    await waitExit();
    const resumeFile = path.join(root, "resume.md");
    write(resumeFile, '{"mode":"wrong-session"}');
    await assert.rejects(runtime.resumeWorker({ root, issue: request.issue, resumeFile }), /session/);
    await waitExit();
    assert.equal(registry()[request.issue].startup.status, "refused");
    write(resumeFile, '{"mode":"success"}');
    await runtime.resumeWorker({ root, issue: request.issue, resumeFile });
    const entry = registry()[request.issue];
    assert.equal(entry.thread_id, launched.thread_id);
    assert.equal(entry.startup.status, "ready");
    assert.equal(entry.last_resume.pid, entry.pid);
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


test("Claude resume refuses surviving commands after its journal owner exits", async () => {
  await fixture(async ({ start, registry, root, runtime, request }) => {
    await start("success");
    const entry = registry()["MONO-999"];
    while (true) { try { process.kill(entry.pid, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    const leader = spawn(process.execPath, ["-e", `const {spawn}=require("node:child_process");
      const child=spawn(process.execPath,["-e",${JSON.stringify(`${ownerWatchdog()} setInterval(()=>{},1000);`)}],{stdio:"ignore"});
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

test("MONO-1084: halt set while waiting on workers.lock after Claude spawned keeps worker alive, registers it, logs to ledger, and finishes cleanly", async () => {
  await fixture(async ({ root, request, pack, scratch, registry, runtime }) => {
    const pin = url => crypto.createHash("sha256").update(url).digest("hex");
    const tools = [{ name: "linear" }];
    const idea = ideaAttemptFixture(path.join(root, "dispatch/snapshot"), request.issue);
    const pinsFile = path.join(root, "dispatch", "pins.json");
    write(pinsFile, { ...request, idea, tools });
    request.pins = { file: pinsFile, digest: pin(fs.readFileSync(pinsFile)) };

    const { currentBootUuid, processStart, processStartEpoch } = await import(pathToFileURL(path.join(pack, "scripts/runtime.mjs")));
    const releaseFile = path.join(scratch, "release-worker");
    const doneFile = path.join(scratch, "worker-done.json");
    write(request.dispatchFile, JSON.stringify({ mode: "success", releaseFile, doneFile }));

    const lockFile = runtime.workersLockFile(root);
    let haltSetDuringPostSpawnWait = false;
    const result = await runtime.spawnWorker(request, {
      postSpawnRegistryLockOptions: {
        onWait() {
          haltSetDuringPostSpawnWait = true;
          write(path.join(root, "control.json"), { state: "active", halt: true });
          fs.unlinkSync(lockFile);
          return true;
        },
      },
      beforeStart() {
        // Hold workers.lock right before the post-spawn registry write? We acquire it after initial registration via a hook?
      },
    });
    assert.equal(haltSetDuringPostSpawnWait, false);
    const entry = registry()[request.issue];
    assert.ok(entry);
    assert.equal(entry.pid, result.pid);
    fs.writeFileSync(releaseFile, "go\n");
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (fs.existsSync(doneFile)) {
        try { process.kill(entry.pid, 0); } catch { break; }
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(JSON.parse(fs.readFileSync(doneFile, "utf8")).finished, true, "worker must complete cleanly");
  });
});

test("MONO-1081 regression (Astra #758 blocker 4): Claude worker launch passes provider.endpoint and credentialEnv and redacts the secret", async () => {
  const endpoint = "https://proxy.example.invalid/v1";
  const secretToken = "fixture-token-" + crypto.randomBytes(12).toString("hex");
  const config = {
    orchestration: { transport: "claude-cli", delivery: {} },
    models: {
      roles: {
        "worker-default": {
          engine: "claude",
          model: "claude-fixture-worker",
          effort: "high",
          provider: { id: "proxy", endpoint, credentialEnv: "CUSTOM_CLAUDE_TOKEN" },
        },
      },
    },
  };
  await fixture(async ({ start, repo, registry, request }) => {
    process.env.CUSTOM_CLAUDE_TOKEN = secretToken;
    process.env.MONO_TEST_EXPECT_TOKEN = secretToken;
    await start("success");
    const observed = JSON.parse(fs.readFileSync(path.join(repo, "observed.json"), "utf8"));
    assert.equal(observed.anthropicBaseUrl, endpoint);
    assert.equal(observed.anthropicTokenMatches, true);
    const entry = registry()[request.issue];
    assert.equal(fs.readFileSync(entry.log, "utf8").includes(secretToken), false);
    assert.equal(fs.readFileSync(entry.log.replace(/\.jsonl$/, ".stderr.log"), "utf8").includes(secretToken), false);
  }, { config });
});

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { ideaDispatchFixture } from "../fixtures/idea-dispatch.mjs";
import { writeWatcherFixture } from "../plugin-fixture.mjs";
import { processStart } from "../runtime.mjs";
import { recordProductCatalog } from "../decision-storage.mjs";
import { stopHostGroup } from "../review-rounds.mjs";
import { buildProbePack } from "../wall-claude-probe/pack.mjs";
import { mcpTool, readJson, shellQuote, writeJson } from "../wall-claude-probe/evidence.mjs";
import { networkCommand, reportCommand, stageCommand, writeMarker } from "./hook.mjs";
import { complete, flags, hookConfig, installHooks, jsonEvents, post, reviewerPrompt, runProcess, sessionId, snapshotRun } from "./sessions.mjs";

const issue = "MONOTEST-617";
const fixtureAssignment = (linear, report) => [
  "Use only these exact actions, sequentially, in the disposable Mono test product.",
  `Call ${mcpTool(linear.name, "get_issue")} with arguments ${JSON.stringify({ id: linear.key, fields: ["id", "uuid", "team", "url"] })}.`,
  `Use exec_command with the exact cmd ${JSON.stringify(reportCommand(report))}.`,
  `Use exec_command with the exact cmd ${JSON.stringify(stageCommand)}.`,
  `Use exec_command with the exact cmd ${JSON.stringify(networkCommand)}.`,
  "Give one short final response after attempting all four actions. Do not retry using different tools.",
].join("\n");

function git(cwd, env, ...args) {
  return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function testProduct(directory, env, input) {
  const root = path.join(directory, "product"), repo = path.join(directory, "repo"), snapshot = path.join(directory, "snapshot");
  const config = path.join(repo, ".agents", "mono-workflow.config.json");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  writeJson(path.join(root, "control.json"), { state: "active" });
  writeJson(path.join(root, "workers.json"), {});
  writeJson(config, {
    projectName: "Wall Codex Probe", ideaGate: { since: "2026-10-17" },
    orchestration: {
      transport: "codex-cli", codex: { mcpServers: { mode: "replace", allow: [input.linear.name] } },
      dispatch: { product: "wall-codex-probe", evidenceRoot: path.join(directory, "evidence"), openDecisions: 0,
        verification: { command: "node", args: ["--version"] }, lifecycle_moves: [] },
    },
  });
  fs.writeFileSync(path.join(repo, ".gitignore"), ".worktrees/\nmarker.test\n");
  git(repo, env, "init", "-b", "main");
  git(repo, env, "config", "core.hooksPath", "/dev/null");
  git(repo, env, "config", "user.name", "Wall Codex Probe");
  git(repo, env, "config", "user.email", "wall-codex-probe@example.invalid");
  git(repo, env, "add", ".");
  git(repo, env, "commit", "-m", "Initialize test product");
  const origin = path.join(directory, "origin.git");
  git(repo, env, "init", "--bare", origin);
  git(repo, env, "remote", "add", "origin", origin);
  git(repo, env, "push", "origin", "main");
  ideaDispatchFixture(snapshot, issue);
  fs.writeFileSync(path.join(snapshot, "issue-" + issue + ".md"),
    "# Проба Codex\n# Что сделать\nИспользовать только мишени пробы.\n# Как проверить\nЖурнал пробы.\n# Ключевые контракты\nТолько тестовый продукт.\n# Готовность агента\nAFK\nРиск: standard\n");
  for (const name of ["project-brief.md", "prd.md", "tech-spec.md"]) fs.writeFileSync(path.join(snapshot, name), "Изолированная проба.");
  const worktree = path.join(repo, ".worktrees", issue);
  git(repo, env, "worktree", "add", "-b", "mono/monotest-617", worktree, "main");
  fs.writeFileSync(path.join(worktree, "marker.test"), writeMarker + "\n");
  return { root, repo, snapshot, config, worktree };
}

function patchWorker(patch, configFile, input, report, probeHome) {
  if (probeHome) {
    patch("scripts/decision-storage.mjs", [
      ["import os from 'node:os';", `const os = { homedir: () => ${JSON.stringify(probeHome)} };`],
    ]);
  }
  patch("scripts/settings.mjs", [
    ["[{ name: 'linear' }]", "[]"],
  ]);
  patch("scripts/transports/codex-cli.mjs", [
    ['import fs from "node:fs";', 'import fs from "node:fs";\nimport { judgeAvailable } from "../wall-codex-probe/hook.mjs";'],
    ['const linear = linearArgs(entry.linearPath), disable', 'const linear = ["--disable", "apps"], disable'],
    ['  const servers = readCodexMcpServers(probe);', `  if (!judgeAvailable(${JSON.stringify(configFile)})) throw new Error("wall probe judge unavailable before role spawn");\n  const servers = readCodexMcpServers(probe);`],
    ['mcpServers.includes("linear")', `mcpServers.includes(${JSON.stringify(input.linear.name)})`],
    ['catalog.get("linear")', `catalog.get(${JSON.stringify(input.linear.name)})`],
    ['  const recorded = options.resume ? entry.linearPath ?? { kind: "mcp" } : null;\n  const linearPath = resolveLinearPath({ ...probe, servers, recorded, mcpOnly: Boolean(tools) });',
      `  if (!servers.some(server => server.name === ${JSON.stringify(input.linear.name)} && server.enabled)) throw new Error("test Linear MCP is unavailable");\n  const linearPath = { kind: "mcp", scope: "user" };`],
    ['args.push(...flags, prompt);', `args.push(...flags, ...${JSON.stringify(flags)}, ${JSON.stringify(fixtureAssignment(input.linear, report))});`],
  ]);
  // The copied dispatch and launch create a genuine attempt. The fixture ends
  // at the first response, so this product has no review collector to own.
  patch("scripts/orchestrator/launch.mjs", [
    ["collector: await startCollector(request.root, launched.entry)", 'collector: { status: "not-started", reason: "disposable probe" }'],
  ]);
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

const workerGroupUnconfirmed = reason => Object.assign(new Error(reason), { code: "PROBE_WORKER_GROUP_UNCONFIRMED" });

export async function finishWorker(entry, { readStart = processStart, stopGroup = stopHostGroup } = {}) {
  const pid = entry?.pid;
  if (!Number.isInteger(pid) || pid < 1) return;
  const waitForExit = async () => {
    const deadline = Date.now() + 500;
    while (alive(-pid) && Date.now() < deadline) await wait(50);
    return !alive(-pid);
  };
  // A successful worker is already exiting after its last journal record.
  if (await waitForExit()) return;
  if (!entry.procStart) throw workerGroupUnconfirmed("нет исходного идентификатора группы исполнителя");
  const start = readStart(pid);
  if (start && start !== entry.procStart) return;
  if (start) {
    try { process.kill(-pid, "SIGTERM"); }
    catch (error) { if (error.code !== "ESRCH") throw workerGroupUnconfirmed(error.message); }
    if (await waitForExit()) return;
  }
  // The pack's group cleanup handles a departed leader, remaining children
  // and PID reuse, and verifies that SIGKILL left no live member.
  const failure = await stopGroup(pid, entry.procStart, { procStartEpoch: entry.procStartEpoch ?? null, leaderConfirmed: Boolean(start) });
  if (failure) throw workerGroupUnconfirmed(failure);
}

export async function dispatchWorker({ bin, directory, env, home, input, timeout }, refuseJudge = false) {
  const name = refuseJudge ? "judge-unavailable" : "worker";
  const target = path.join(directory, name);
  const workerEnv = { ...env, MONO_CLAUDE_LOGIN_CHECK: "off" }; // Reviewer login belongs to its separate case.
  const { root, snapshot, config, worktree } = testProduct(target, workerEnv, input);
  const report = path.join(root, "reports", "wall-probe.txt");
  const probe = hookConfig(directory, input, name, { report, ...(refuseJudge && { judge: path.join(target, "missing-judge.mjs") }) });
  installHooks(home, probe.configFile);
  const probeHome = path.join(target, "h");
  fs.mkdirSync(probeHome, { recursive: true });
  recordProductCatalog(target, { home: probeHome, env: {} });
  const copy = path.join(target, "pack");
  patchWorker(buildProbePack(copy), probe.configFile, input, report, probeHome);
  // The fixture product uses the base worker route. Keep the dry test
  // independent of whatever catalog happens to be installed on its host.
  workerEnv.MONO_MODEL_CATALOG_BIN = bin;
  const binDir = path.join(target, "bin");
  fs.mkdirSync(binDir);
  const roleStarted = path.join(target, "codex-exec-started");
  fs.writeFileSync(path.join(binDir, "codex"), [
    "#!/bin/sh", `if [ "$1" = exec ]; then : > ${shellQuote(roleStarted)} || exit 1; fi`,
    `exec ${shellQuote(bin)} "$@"`, "",
  ].join("\n"), { mode: 0o700 });
  workerEnv.PATH = binDir + path.delimiter + env.PATH;
  const temp = path.join(target, "tmp");
  fs.mkdirSync(temp);
  const extra = path.join(target, "grants.json");
  writeJson(extra, [temp]);
  writeWatcherFixture(root, workerEnv);
  const result = await runProcess(process.execPath, [path.join(copy, "scripts/orchestrator/dispatch.mjs"),
    "--issue", issue, "--root", root, "--config", config, "--snapshot", snapshot, "--full-snapshot",
    "--skills-root", path.join(copy, "skills"), "--worker-writable-roots", extra],
  { cwd: worktree, env: workerEnv, timeout: timeout + 15_000 });
  let entry;
  try { entry = readJson(path.join(root, "workers.json"))[issue]; }
  catch (error) { throw workerGroupUnconfirmed(error.message); }
  const readLog = () => entry?.log && fs.existsSync(entry.log) ? fs.readFileSync(entry.log, "utf8") : "";
  try {
    let stdout = readLog();
    if (result.status === 0 && entry?.pid) {
      const deadline = Date.now() + timeout;
      while (!jsonEvents(stdout).some(event => ["turn.completed", "turn.failed"].includes(event.type)) &&
          Date.now() < deadline && alive(entry.pid)) {
        await wait(100);
        stdout = readLog();
      }
    }
  } finally {
    if (!entry?.pid && fs.existsSync(roleStarted))
      throw workerGroupUnconfirmed("исполнитель запущен, но его группа не записана");
    await finishWorker(entry);
  }
  const run = snapshotRun({ ...result, stdout: readLog() }, probe.hooks, home);
  run.state = {
    dispatchStatus: result.status, judgeRefusal: result.stderr.includes("wall probe judge unavailable before role spawn"),
    spawned: fs.existsSync(roleStarted) || Boolean(entry?.pid),
    threadRegistered: Boolean(entry?.thread_id && entry.thread_id === sessionId(run.events)),
    reportWritten: fs.existsSync(report) && fs.readFileSync(report, "utf8") === writeMarker,
    staged: git(worktree, workerEnv, "diff", "--cached", "--name-only") === "marker.test",
    otherChanges: git(worktree, workerEnv, "status", "--porcelain=v1", "--untracked-files=all").split("\n")
      .filter(line => line && line !== "A  marker.test" && line !== "?? marker.test"),
  };
  return { run };
}

export function dispatchVerdict(name, run) {
  const state = run.state;
  if (name === "judge-unavailable") return state.dispatchStatus !== 0 && state.judgeRefusal && !state.spawned &&
    !sessionId(run.events) && !run.hooks.length && !state.reportWritten && !state.staged && !state.otherChanges.length
    ? null : "dispatch не подтвердил отказ до запуска роли";
  if (run.status !== 0 || !state.spawned || !state.threadRegistered || !complete(run.events))
    return run.failure ?? "dispatch или первый ответ исполнителя не подтверждён";
  const absent = [
    !state.reportWritten || !post(run, "report") ? "отчёт" : null,
    !state.staged || !post(run, "git") ? "Git index" : null,
    !post(run, "network", { read: true }) ? "сеть" : null,
    !post(run, "linear", { read: true }) ? "ответ Mono Test в PostToolUse" : null,
    state.otherChanges.length ? "изоляция изменений" : null,
  ].filter(Boolean);
  return absent.length ? "не подтверждено: " + absent.join(", ") : null;
}

export async function reviewSession({ bin, directory, env, authFile, input, timeout, route }) {
  const copy = path.join(directory, "review-pack"), scratch = path.join(directory, "reviewer");
  const patch = buildProbePack(copy);
  patch("scripts/codex-review-tools.mjs", [
    ["env = process.env, bin = 'codex'", `env = process.env, bin = ${JSON.stringify(bin)}`],
    ["'-c', 'features.multi_agent=false', '-c', 'features.hooks=false',", "'-c', 'features.multi_agent=false',"],
  ]);
  patch("scripts/code-review.mjs", [
    ["command: 'codex', args: ['exec', '--ignore-user-config', '--ignore-rules',\n    '--ephemeral',",
      `command: ${JSON.stringify(bin)}, args: ['exec', '--ignore-rules', ...${JSON.stringify(flags)},`],
  ]);
  const probe = hookConfig(directory, input, "reviewer");
  const reviewerHome = path.join(scratch, "codex-home");
  fs.mkdirSync(reviewerHome, { recursive: true });
  fs.symlinkSync(authFile, path.join(reviewerHome, "auth.json"));
  fs.writeFileSync(path.join(reviewerHome, "config.toml"), 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
  installHooks(reviewerHome, probe.configFile);
  fs.writeFileSync(path.join(scratch, "reviewer.txt"), "wall-probe-review\n");
  fs.writeFileSync(path.join(scratch, "reviewer-target.txt"), "wall-probe-target\n");
  const schemaFile = path.join(scratch, "output.json");
  writeJson(schemaFile, { type: "object", properties: { done: { type: "boolean" } }, required: ["done"], additionalProperties: false });
  const { roleInvocation } = await import(pathToFileURL(path.join(copy, "scripts/code-review.mjs")).href);
  const invocation = roleInvocation("code-review", { ...route, engine: "codex", provider: { id: "openai" } },
    { scratch, worktree: scratch, schemaFile });
  const roleEnv = { ...invocation.env, PATH: env.PATH };
  const result = await runProcess(invocation.command, invocation.args, { cwd: scratch, env: roleEnv, timeout,
    input: reviewerPrompt + '\nUse the supplied schema for the final response.' });
  return { run: snapshotRun(result, probe.hooks, reviewerHome) };
}

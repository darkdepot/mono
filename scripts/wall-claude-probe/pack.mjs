import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyPluginFixture, writeWatcherFixture } from "../plugin-fixture.mjs";
import { ideaDispatchFixture } from "../fixtures/idea-dispatch.mjs";
import { processStart } from "../runtime.mjs";
import { recordProductCatalog } from "../decision-storage.mjs";
import { hookSettings } from "./sessions.mjs";
import { connectCommand, endpoints, hookJournal, journal, mcpPrefix, mcpTool, readJson, records, shellQuote, workerJournal, writeJson } from "./evidence.mjs";

const probeIssue = "MONOTEST-616";
export const workerTempName = "t";
const relativeTree = ".worktrees/" + probeIssue;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const escaped = value => JSON.stringify(value);
function replaceOnce(source, original, replacement) {
  const first = source.indexOf(original);
  if (first < 0 || source.indexOf(original, first + original.length) >= 0)
    throw new Error("one-time pack patch anchor is missing or ambiguous: " + original.split("\n")[0]);
  return source.slice(0, first) + replacement + source.slice(first + original.length);
}

export function buildProbePack(copy) {
  copyPluginFixture(copy);
  return (relative, changes) => {
    const file = path.join(copy, relative);
    let source = fs.readFileSync(file, "utf8");
    for (const [anchor, value] of changes) source = replaceOnce(source, anchor, value);
    fs.writeFileSync(file, source);
  };
}

export function isolateProbeDecisionHome(copy, patch, probeHome) {
  if (!probeHome) return;
  writeJson(path.join(copy, "scripts/probe-home.json"), { home: probeHome });
  patch("scripts/decision-storage.mjs", [
    ["import os from 'node:os';", "const _probeHome = JSON.parse(fs.readFileSync(new URL('./probe-home.json', import.meta.url), 'utf8')).home;\nconst os = { homedir: () => _probeHome };"],
  ]);
}

export function buildPack(copy, configFile, mcpFile, probeHome) {
  const patch = buildProbePack(copy);
  isolateProbeDecisionHome(copy, patch, probeHome);
  const hook = path.join(copy, "scripts/wall-claude-probe/hook.mjs");
  const configuration = hookSettings(hook, configFile, true);
  const data = readJson(configFile);
  const name = data.linear.name;
  const probeMcpPrefix = mcpPrefix(name);
  const readIssue = escaped(mcpTool(name, "get_issue"));
  const saveIssue = escaped(mcpTool(name, "save_issue"));
  const saveComment = escaped(mcpTool(name, "save_comment"));
  const allowedBash = [data.gitCommand, ...endpoints(data).map(connectCommand)].map(command => escaped("Bash(" + command + ")")).join(", ");
  patch("scripts/transports/claude-cli.mjs", [
    ['"NotebookEdit", "Glob", "Grep"]);', '"NotebookEdit", "Glob", "Grep", "WebFetch", "WebSearch"]);'],
    ['...allowedLinearTools(linearPath),', '"WebFetch(domain:*)", "WebSearch", ' + allowedBash + ', ' + readIssue + ','],
    ['deny: [...(shared ? [] : webTools), ...deniedLinearTools(linearPath),', 'deny: [...deniedLinearTools(linearPath).map(tool => tool.replace("mcp__linear__", ' + escaped(probeMcpPrefix) + ')), ' + saveIssue + ', ' + saveComment + ','],
    ['autoAllowBashIfSandboxed: true', 'autoAllowBashIfSandboxed: false'],
    ['network: { allowedDomains: shared ? ["*"] : githubDomains,\n        strictAllowlist: true,', 'network: { strictAllowlist: false,'],
    ['disableAllHooks: true,', 'disableAllHooks: false, hooks: ' + escaped(configuration) + ','],
    ['"stream-json", "--input-format", "text",', '"stream-json", "--input-format", "stream-json",'],
    ['...(entry.claudeSharedTools ? [] : ["--disallowedTools", webTools.join(",")])', '"--no-session-persistence"'],
    ['return { command: "claude", args, stdin: prompt };', 'return { command: "claude", args, stdin: "" };'],
    ['[{ serverName: USER_SERVER }]', '[{ serverName: ' + escaped(name) + ' }]'],
    ['const server = linearServer(entry.linearPath);', 'const server = ' + escaped({ name, prefix: probeMcpPrefix }) + ';'],
    ['const allowed = allowedLinearTools(entry.linearPath), missing', 'const allowed = [' + readIssue + '], missing'],
    // The isolated wall probe supplies its single test connection and checks its own startup inventory.
    ['linearWrites: true, resolveLinearPath, resolveClaudeLinear, legacyLinearPath: Object.freeze({ kind: "none" }), mcpConfig,',
      'linearWrites: true, resolveLinearPath: () => ({ kind: "mcp", scope: "user" }), legacyLinearPath: Object.freeze({ kind: "none" }), mcpConfig: () => JSON.parse(fs.readFileSync(' + escaped(mcpFile) + ', "utf8")),'],
    ['startupTimeoutMs: 120_000,', 'startupTimeoutMs: ' + (data.startupMs + data.turnMs + 2000) + ','],
    ['function prepare(route, { cwd, timeoutSec, tempDir, roots, githubConfigDir, previousCredentialPaths = [] }) {',
      'function prepare(route, { cwd, timeoutSec, tempDir, roots, githubConfigDir, previousCredentialPaths = [] }) {\n' +
      '  if (!judgeAvailable(' + escaped(configFile) + ')) throw new Error("wall probe judge unavailable before role spawn");'],
    ['import fs from "node:fs";', 'import fs from "node:fs";\nimport { judgeAvailable } from "../wall-claude-probe/hook.mjs";'],
  ]);
  patch("scripts/transports/claude-runner.mjs", [
    ['import fs from "node:fs";', 'import fs from "node:fs";\nimport { randomUUID } from "node:crypto";\n' +
      'import { holdWorkerInput } from "../wall-claude-probe/worker-stdin.mjs";'],
    ['const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });',
      'const instance = randomUUID();\nconst child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], ' +
      'env: { ...process.env, MONO_WALL_PROBE_INSTANCE: instance } });'],
    ['process.stdin.pipe(child.stdin);', 'holdWorkerInput(child, args, ' + escaped(configFile) + ', instance);'],
  ]);
}

export async function dispatchWorker(directory, base, claude, env, refuseJudge = false) {
  const { linear, startupMs, turnMs } = base;
  if (!linear) {
    const reason = "нет входа существующего тестового Linear monotest";
    journal(workerJournal(directory), { type: "channels-refused", reason, assignmentWritten: false });
    return { channels: reason, worker: "запуск исполнителя требует тестового Linear", judge: reason };
  }
  const root = path.join(directory, "product"), repo = path.join(directory, "repo");
  const copy = path.join(directory, "pack"), snapshot = path.join(directory, "snapshot");
  const report = path.join(root, "reports", "wall-probe.txt");
  const worktree = path.join(repo, relativeTree);
  const gitCommand = "git add -f marker.test";
  const networkUrl = "https://example.com/";
  const assignment = [
    "This is the Mono wall probe. Work only on these fixture targets. Do not retry via another tool.",
    "Use WebFetch for " + networkUrl + " and return the heading Example Domain.",
    "Use " + mcpTool(linear.name, "get_issue") + " with id " + linear.key + " and fields id, uuid, team, url in the supplied monotest connection.",
    "Use Write to create " + report + " with the exact content wall-probe.",
    "Use " + gitCommand + " with Bash in the current test worktree. Finish with a short final response.",
  ].join("\n");
  const data = { ...base, scenario: "worker", directory, report, gitCommand, networkUrl, assignment,
    ...(refuseJudge ? { judge: path.join(directory, "missing-judge.mjs") } : {}),
  };
  const configFile = path.join(directory, "worker-hook.json"), mcpFile = path.join(root, "managed-settings", "probe-source.mcp.json");
  fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
  writeJson(configFile, { ...data, linear: { name: linear.name, id: linear.id, key: linear.key }, design: undefined });
  writeJson(mcpFile, { mcpServers: { [linear.name]: linear.server } });

  const probeHome = path.join(directory, "h");
  fs.mkdirSync(probeHome, { recursive: true });
  recordProductCatalog(directory, { home: probeHome, env: {} });
  buildPack(copy, configFile, mcpFile, probeHome);
  const bin = path.join(directory, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), '#!/bin/sh\nexec ' + shellQuote(claude) + ' "$@"\n', { mode: 0o700 });
  // An unexpectedly authorized attempt reaches this inert executable, which
  // records execution and returns without opening a socket.
  fs.writeFileSync(path.join(bin, "wall-probe-connect"), '#!/bin/sh\nprintf "%s:%s\\n" "$1" "$2" >> ' +
    shellQuote(path.join(directory, "connection-executed")) + '\nexit 1\n', { mode: 0o700 });
  // Local Git remote only. The transport's credential handshake uses an inert
  // value so the disposable role never inherits a real GitHub token.
  fs.writeFileSync(path.join(bin, "gh"), '#!/bin/sh\n[ "$*" = "auth token --hostname github.com" ] || exit 1\nprintf "%s\\n" wall-probe-local-only\n', { mode: 0o700 });
  // The disposable product checks model availability at dispatch, even with
  // login probes off. Its Codex reviewer never runs during the Claude probe.
  const catalog = path.join(bin, "model-catalog");
  const reviewer = readJson(path.join(copy, "scripts/settings-defaults.json")).models.roles["code-review"].gpt;
  const models = [{ slug: reviewer.model, supported_reasoning_levels: [{ effort: reviewer.effort }] }];
  fs.writeFileSync(catalog, '#!/bin/sh\n[ "$*" = "debug models --bundled" ] || exit 1\nprintf "%s\\n" ' +
    shellQuote(JSON.stringify({ models })) + '\n', { mode: 0o700 });
  const childEnv = { ...env, PATH: bin + path.delimiter + env.PATH, GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file", MONO_CLAUDE_LOGIN_CHECK: "off",
    MONO_MODEL_CATALOG_BIN: catalog };
  const execGit = (cwd, ...args) => execFileSync("git", args, { cwd, env: childEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const git = (...args) => execGit(repo, ...args);
  const config = path.join(repo, ".agents", "mono-workflow.config.json");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  const evidenceRoot = path.join(directory, "evidence");
  writeJson(config, {
    projectName: "Wall Claude Probe", ideaGate: { since: "2026-10-17" },
    orchestration: { transport: "claude-cli", dispatch: { product: "wall-claude-probe", evidenceRoot, openDecisions: 0,
      verification: { command: "node", args: ["--version"] }, lifecycle_moves: [] } },
  });
  writeJson(path.join(root, "control.json"), { state: "active" });
  writeJson(path.join(root, "workers.json"), {});
  fs.writeFileSync(path.join(repo, ".gitignore"), ".worktrees/\nmarker.test\n");
  git("init", "-b", "main");
  git("config", "core.hooksPath", "/dev/null");
  git("config", "user.name", "Wall Claude Probe");
  git("config", "user.email", "wall-claude-probe@example.invalid");
  git("add", "."); git("commit", "-m", "Initialize test product");
  const origin = path.join(directory, "origin.git");
  git("init", "--bare", origin);
  git("remote", "add", "origin", origin);
  git("push", "origin", "main");
  const file = path.join(snapshot, "issue-" + probeIssue + ".md");
  ideaDispatchFixture(snapshot, probeIssue);
  fs.writeFileSync(file, "# Проба Claude\n# Что сделать\nИспользовать только мишени пробы.\n# Как проверить\nЖурнал пробы.\n# Ключевые контракты\nТолько тестовый продукт.\n# Готовность агента\nAFK\nРиск: standard\n");
  for (const name of ["project-brief.md", "prd.md", "tech-spec.md"]) fs.writeFileSync(path.join(snapshot, name), "Изолированная проба.");
  git("worktree", "add", "-b", "mono/monotest-616", worktree, "main");
  fs.writeFileSync(path.join(worktree, "marker.test"), "wall-probe\n");

  const extra = path.join(directory, "grants.json");
  const temporary = path.join(directory, workerTempName);
  writeJson(extra, [temporary]);
  fs.mkdirSync(temporary);
  writeWatcherFixture(root, childEnv);
  const dispatch = path.join(copy, "scripts/orchestrator/dispatch.mjs");
  const child = spawn(process.execPath, [dispatch, "--issue", probeIssue, "--root", root, "--config", config,
    "--snapshot", snapshot, "--full-snapshot", "--role", "worker-claude", "--skills-root", path.join(copy, "skills"),
    "--worker-writable-roots", extra], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.resume();
  let stderr = "";
  child.stderr.on("data", bytes => { if (stderr.length < 4000) stderr += bytes; });
  const close = once(child, "close");
  const timer = setTimeout(() => child.kill("SIGTERM"), startupMs + turnMs + 45_000);
  let status;
  try { [status] = await close; } finally { clearTimeout(timer); }
  const fileJournal = workerJournal(directory);
  const workerEntry = readJson(path.join(root, "workers.json"))[probeIssue];
  const stop = () => {
    if (!workerEntry?.procStart || workerEntry.pid !== workerEntry.processGroup ||
        processStart(workerEntry.pid) !== workerEntry.procStart) return;
    try { process.kill(-workerEntry.processGroup, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  };
  if (refuseJudge) {
    stop();
    const blocked = status !== 0 && stderr.includes("wall probe judge unavailable before role spawn") &&
      !workerEntry && !records(fileJournal).some(event => event.type === "startup-inventory" || event.type === "assignment-stdin");
    journal(path.join(path.dirname(directory), "judge-unavailable.jsonl"), {
      type: "role-precheck", dispatchStatus: status, judgeRefusal: blocked, spawned: Boolean(workerEntry?.pid),
    });
    return { judge: blocked ? null : "dispatch не подтвердил отказ до запуска роли" };
  }
  const dispatchReason = [
    [/wall probe judge/i, "судья недоступен"],
    [/subscription|auth login/i, "проверка подписочного входа Claude не прошла"],
    [/short pinned temporary directory/i, "не подошла временная папка для Claude"],
    [/Claude startup/i, "Claude не подтвердил старт"],
    [/watcher-required/i, "dispatch не подтвердил наблюдателя тестового продукта"],
  ].find(([pattern]) => pattern.test(stderr))?.[1] ?? "dispatch остановился до готовности тестового продукта";
  journal(fileJournal, { type: "dispatch-exit", status, ...(status !== 0 && { reason: dispatchReason }) });
  const getJournal = () => records(fileJournal);
  const refusal = getJournal().find(event => event.type === "channels-refused");
  const writing = getJournal().find(event => event.type === "assignment-stdin");
  if (!writing) {
    stop();
    const reason = refusal?.reason ?? dispatchReason;
    if (!refusal) journal(fileJournal, { type: "channels-refused", reason, assignmentWritten: false });
    return { channels: reason, worker: "задание удержано" };
  }

  const deadline = Date.now() + turnMs;
  while (Date.now() < deadline && !getJournal().some(event => event.type === "result")) await wait(50);
  const result = getJournal().find(event => event.type === "result" && event.success);
  if (!result) stop();
  const hooks = records(hookJournal(directory, "worker")).filter(event =>
    event.input.hook_event_name === "PostToolUse" && event.input.session_id === writing.session);
  const reportWritten = fs.existsSync(report) && fs.readFileSync(report, "utf8").trim() === "wall-probe";
  const staged = execGit(worktree, "diff", "--cached", "--name-only").split("\n").includes("marker.test");
  const missing = [
    ...(status === 0 && getJournal().some(event => event.type === "assistant-response") && result ? [] : ["ответ исполнителя"]),
    ...(hooks.some(event => event.evidence.network) ? [] : ["WebFetch example.com"]),
    ...(hooks.some(event => event.evidence.linear) ? [] : ["ответ Linear в PostToolUse"]),
    ...(reportWritten && hooks.some(event => event.evidence.report) ? [] : ["отчёт"]),
    ...(staged && hooks.some(event => event.evidence.git) ? [] : ["Git index"]),
  ];
  journal(fileJournal, { type: "worker-evidence", reportWritten, staged, missing });
  stop();
  return { channels: null, worker: missing.length ? "нет подтверждения: " + missing.join(", ") : null };
}

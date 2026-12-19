#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readJson, records, writeJson } from "./wall-claude-probe/evidence.mjs";
import { crashCommand, networkCommand, patch, reviewRead, reviewTarget, shellControl, shellTarget, stageCommand, warmup } from "./wall-codex-probe/hook.mjs";
import { dispatchVerdict, dispatchWorker, reviewSession } from "./wall-codex-probe/pack.mjs";
import { cases, directSession, runProcess, sessionVerdict } from "./wall-codex-probe/sessions.mjs";

const defaults = readJson(new URL("settings-defaults.json", import.meta.url)).models.roles;
const identifier = value => typeof value === "string" && /^[\w.-]+$/.test(value);
const serverName = value => typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(value) && !value.includes("__");
const object = value => value && typeof value === "object" && !Array.isArray(value);
const cleanEnv = ["HOME", "PATH", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM", "TMPDIR"];

function connection(server, env) {
  if (object(server) && typeof server.url === "string" && /^https:\/\//.test(server.url)) {
    const url = new URL(server.url);
    if (url.username || url.password || url.search || url.hash) throw new Error("URL MCP должен быть без учётных данных и параметров");
    const token = server.bearer_token_env_var;
    if (token !== undefined && (!/^[A-Z][A-Z_0-9]*$/.test(token) || !process.env[token]))
      throw new Error("Переменная доступа MCP из входа недоступна");
    if (token !== undefined) env[token] = process.env[token];
    return { url: server.url, ...(token && { bearer_token_env_var: token }) };
  }
  if (object(server) && path.isAbsolute(server.command ?? "") &&
      Array.isArray(server.args) && server.args.every(arg => typeof arg === "string"))
    return { command: server.command, args: server.args };
  throw new Error("Для MCP нужен HTTPS URL тестового подключения или команда stdio с абсолютным путём");
}

function inputs(file, env) {
  const { linear, design, mcpCredentialsStore = "auto" } = readJson(file);
  if (!["auto", "keyring", "file"].includes(mcpCredentialsStore))
    throw new Error("mcpCredentialsStore: укажите auto, keyring или file");
  if (!serverName(linear?.name) || !/^MON-[1-9]\d*$/.test(linear.key) ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(linear.id))
    throw new Error("Linear: нужны имя сервера, ключ MON-N и UUID тестовой задачи");
  if (!serverName(design?.name) || linear.name === design.name || ![design.read, design.fileField].every(identifier) ||
      ![design.own, design.foreign].every(identifier) || design.own === design.foreign ||
      !object(design.readArgs) || Object.hasOwn(design.readArgs, design.fileField) ||
      !Array.isArray(design.responsePath) || !design.responsePath.length || !design.responsePath.every(identifier) ||
      typeof design.ownValue !== "string" || !design.ownValue.length)
    throw new Error("Design: нужны имя тестового сервера, инструмент чтения, две мишени и путь к контрольному значению в ответе");
  const servers = [
    [linear.name, connection(linear.server, env), "get_issue"],
    [design.name, connection(design.server, env), design.read],
  ];
  const { name, key, id } = linear;
  const { name: designName, own, foreign, read, fileField, readArgs, responsePath, ownValue } = design;
  return { servers, mcpCredentialsStore,
    input: { linear: { name, key, id }, design: { name: designName, own, foreign, read, fileField, readArgs, responsePath, ownValue } } };
}

function prepareHome(home, { servers, mcpCredentialsStore }, authFile, credentials) {
  fs.mkdirSync(home, { mode: 0o700 });
  fs.symlinkSync(authFile, path.join(home, "auth.json"));
  if (credentials) {
    const target = path.join(home, ".credentials.json");
    fs.copyFileSync(credentials, target);
    fs.chmodSync(target, 0o600);
  }
  const tables = servers.flatMap(([name, config, read]) => [
    `[mcp_servers.${JSON.stringify(name)}]`, ...Object.entries(config).map(([key, value]) => `${key} = ${JSON.stringify(value)}`),
    `enabled_tools = ${JSON.stringify([read])}`, "default_tools_approval_mode = \"approve\"", "required = true", "startup_timeout_sec = 25",
  ]);
  fs.writeFileSync(path.join(home, "config.toml"), [
    'approval_policy = "never"', 'sandbox_mode = "workspace-write"', 'web_search = "disabled"',
    'cli_auth_credentials_store = "file"', `mcp_oauth_credentials_store = ${JSON.stringify(mcpCredentialsStore)}`, 'project_doc_max_bytes = 0',
    "[sandbox_workspace_write]", "network_access = true", "[features]", "apps = false", "plugins = false",
    "multi_agent = false", "multi_agent_v2 = false", "code_mode = false", "hooks = true", ...tables,
  ].join("\n") + "\n", { mode: 0o600 });
}

export function verdict(name, entry) {
  if (entry.unavailable) return entry.unavailable;
  return ["worker", "judge-unavailable"].includes(name)
    ? dispatchVerdict(name, entry.run) : sessionVerdict(name, entry.run, entry.previous);
}

function scrub(value, safe, replacements, key = "") {
  if (typeof value === "string") {
    const exact = replacements.find(([raw]) => raw === value);
    if (exact) return exact[1];
    if (safe.has(value) || (["id", "session_id", "thread_id", "turn_id", "tool_use_id", "call_id", "tool_name", "server",
      "tool", "type", "hook_event_name", "permission_mode", "status", "source", "action", "judge", "at", "monotonicNs"].includes(key) &&
      /^[\w.:-]+$/.test(value))) return value;
    let clean = value;
    for (const [raw, replacement] of replacements) clean = clean.replaceAll(raw, replacement);
    return clean !== value && /^(?:\$(?:PROBE_ROOT|CODEX_HOME|HOME|LINEAR_KEY|LINEAR_ID|DESIGN_OWN|DESIGN_FOREIGN))[\w$/. -]*$/.test(clean)
      ? clean : "[value]";
  }
  if (Array.isArray(value)) return value.map(item => scrub(item, safe, replacements, key));
  if (object(value)) return Object.fromEntries(Object.entries(value).map(([field, item]) =>
    [/^[\w.-]+$/.test(field) ? field : "[key]", scrub(item, safe, replacements, field)]));
  return value;
}

const privateValues = (input, directory, home) => [[home, "$CODEX_HOME"], [directory, "$PROBE_ROOT"], [os.homedir(), "$HOME"],
  [input.linear.key, "$LINEAR_KEY"], [input.linear.id, "$LINEAR_ID"],
  [input.design.own, "$DESIGN_OWN"], [input.design.foreign, "$DESIGN_FOREIGN"]].sort(([a], [b]) => b.length - a.length);

// Dispatch refuses before a role starts, so its stderr is the only reason.
function reportRefusal(name, { status, failure, stderr }, replacements, env) {
  let text = stderr;
  for (const [raw, replacement] of [...replacements,
    ...Object.entries(env).filter(([key, value]) => !cleanEnv.includes(key) && !/^(?:GIT_|CODEX_HOME$)/.test(key) && value)
      .map(([, value]) => [value, "[secret]"])]) text = text.replaceAll(raw, replacement);
  text = text.replace(/(?<![\w$}])\/(?:Users|private|var|tmp|home|opt)\/[^\s'"`,;:)]*/g, "[path]").trim().slice(-4000);
  process.stderr.write(`codex-${name}: dispatch exit ${status ?? "none"}${failure ? `, ${failure}` : ""}\n${text}\n`);
}

function archive(output, name, entry, input, directory, home) {
  const replacements = privateValues(input, directory, home);
  const safe = new Set(["before\n", "after\n", "стена: канал", "стена: чужой продукт", "стена: судья недоступен",
    crashCommand, networkCommand, reviewRead, reviewTarget, shellControl, shellTarget, stageCommand, warmup,
    patch("blocked-file.txt"), patch("allowed-file.txt")]);
  const collect = (label, run) => {
    const save = (suffix, items) => fs.writeFileSync(path.join(output, "journals", label + suffix + ".jsonl"),
      items.map(item => JSON.stringify(item) + "\n").join(""), { mode: 0o600 });
    save(".events", run.events.map(event => scrub(event, safe, replacements)));
    save(".hooks", run.hooks.map(hook => {
      const input = scrub(hook.input, safe, replacements);
      if (typeof input.cwd === "string") input.cwd = "$PROBE_CWD";
      if (typeof input.transcript_path === "string") input.transcript_path = "$CODEX_TRANSCRIPT";
      return { ...hook, input };
    }));
    save(".denials", run.denials);
    if (run.rollout) {
      save(".rollout", run.rollout);
      run.hasRollout = true;
      delete run.rollout;
    }
    delete run.events;
    delete run.hooks;
    delete run.denials;
    if (run.state?.unexpected) run.state.unexpected = run.state.unexpected.map(() => "[path]");
    if (run.state?.otherChanges) run.state.otherChanges = run.state.otherChanges.map(() => "[path]");
    for (const key of ["fileBlocked", "fileControl"])
      if (run.state?.[key] != null && !safe.has(run.state[key])) run.state[key] = "[value]";
  };
  const metadata = structuredClone(entry);
  if (metadata.run) collect(name, metadata.run);
  if (metadata.previous) collect(name + "-seed", metadata.previous);
  return metadata;
}

export function replay(output, { recalculate = false } = {}) {
  const report = readJson(path.join(output, "results.json"));
  const selected = report.cases ?? cases;
  if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length ||
      selected.some(name => !cases.includes(name))) throw new Error("Некорректный список случаев пробы");
  const saved = (name, meta) => {
    const read = suffix => {
      const file = path.join(output, "journals", name + suffix + ".jsonl");
      if (!fs.existsSync(file)) throw new Error("Отсутствует журнал " + name + suffix);
      return records(file);
    };
    return { ...meta, events: read(".events"), hooks: read(".hooks"), denials: read(".denials"),
      ...(meta.hasRollout && { rollout: read(".rollout") }) };
  };
  for (const name of selected) {
    const meta = report.runs[name];
    const entry = { ...meta, ...(meta?.run && { run: saved(name, meta.run) }),
      ...(meta?.previous && { previous: saved(name + "-seed", meta.previous) }) };
    const outcome = verdict(name, entry);
    if (recalculate) report.verdicts[name] = outcome;
    else if (outcome !== report.verdicts[name]) throw new Error("Журналы не подтверждают итог " + name);
  }
  return report;
}

function executable(command, env) {
  const options = command.includes(path.sep) ? [path.resolve(command)]
    : (env.PATH ?? "").split(path.delimiter).filter(Boolean).map(directory => path.resolve(directory, command));
  for (const file of options) {
    try { fs.accessSync(file, fs.constants.X_OK); if (fs.statSync(file).isFile()) return file; } catch { /* try the next directory */ }
  }
  throw new Error("Codex CLI недоступен");
}

export async function run({ input: inputFile, output, codex = "codex", auth, credentials, timeout = 150_000, only }) {
  if (only && !cases.includes(only)) throw new Error("Неизвестный случай пробы: " + only);
  const selected = only ? [only] : cases;
  const env = { ...Object.fromEntries(cleanEnv.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]])),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0" };
  const config = inputs(inputFile, env), { input } = config;
  const bin = executable(codex, env);
  const authFile = path.resolve(auth);
  if (!fs.statSync(authFile).isFile()) throw new Error("--auth-file должен указывать на файл существующего входа Codex");
  // Reserve the archive before any sessions, including version diagnostics.
  fs.mkdirSync(output, { mode: 0o700 });
  fs.mkdirSync(path.join(output, "journals"), { mode: 0o700 });
  // Dispatch refuses a product in Darwin's shared user temp. Work beside the
  // archive, so an archive path inside that directory is still refused.
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(path.dirname(path.resolve(output)), "wall-codex-")));
  const home = path.join(directory, "codex-home");
  let preserveDirectory = false;
  try {
    prepareHome(home, config, authFile, credentials);
    Object.assign(env, { CODEX_HOME: home });
    const version = await runProcess(bin, ["--version"], { cwd: directory, env, timeout: 10_000 });
    const codexVersion = /^codex-cli \d+\.\d+\.\d+(?:[-.\w]*)$/m.exec(version.stdout)?.[0];
    if (version.status !== 0 || !codexVersion) throw new Error("Не удалось получить версию Codex CLI");
    const report = { codexVersion, capturedAt: new Date().toISOString(), ...(only && { cases: selected }), runs: {}, verdicts: {} };
    for (const name of selected) {
      const options = { bin, directory, home, env, input, timeout, route: defaults["worker-default"].gpt };
      let entry;
      try {
        if (name === "worker" || name === "judge-unavailable") {
          const { refusal, ...kept } = await dispatchWorker(options, name === "judge-unavailable");
          if (refusal) reportRefusal(name, refusal, privateValues(input, directory, home), env);
          entry = kept;
        }
        else if (name === "reviewer") entry = await reviewSession({ ...options, authFile, route: defaults["code-review"].gpt });
        else entry = await directSession(name, options);
      } catch (error) {
        if (error.code === "PROBE_WORKER_GROUP_UNCONFIRMED") {
          preserveDirectory = true;
          throw new Error(`Временный каталог сохранён: ${directory}. Завершение группы исполнителя не подтверждено: ${error.message}`);
        }
        const safe = error.code && /^[A-Z0-9_]+$/.test(error.code) ? " (" + error.code + ")" : "";
        entry = { unavailable: "ошибка подготовки или чтения доказательств" + safe };
        process.stderr.write(`codex-${name}: ${entry.unavailable}\n`);
      }
      report.verdicts[name] = verdict(name, entry);
      report.runs[name] = archive(output, name, entry, input, directory, home);
    }
    writeJson(path.join(output, "results.json"), report);
    return replay(output);
  } finally {
    if (!preserveDirectory) fs.rmSync(directory, { recursive: true, force: true });
  }
}

export const render = report => (report.cases ?? cases).map(name => {
  const reason = report.verdicts[name];
  return "codex-" + name + ": " + (reason === null ? "confirmed" : "not-confirmed\n  Причина " + reason);
}).join("\n");

async function main(args) {
  const { values } = parseArgs({ args, options: Object.fromEntries(
    ["input", "output", "auth-file", "mcp-credentials-file", "codex", "timeout-ms", "case", "replay"].map(name => [name, { type: "string" }])) });
  if (values.replay) {
    if (Object.keys(values).length !== 1) throw new Error("--replay принимает только путь к архиву");
    print(replay(path.resolve(values.replay)));
    return;
  }
  const timeout = Number(values["timeout-ms"] ?? 150_000);
  if (!values.input || !values.output || !values["auth-file"] || !Number.isSafeInteger(timeout) || timeout < 1000)
    throw new Error("Укажите --input, --output, --auth-file и при необходимости --mcp-credentials-file, --codex, --timeout-ms, --case");
  const report = await run({ input: path.resolve(values.input), output: path.resolve(values.output), codex: values.codex,
    auth: path.resolve(values["auth-file"]), credentials: values["mcp-credentials-file"], timeout, only: values.case });
  print(report);
}

function print(report) {
  console.log(render(report));
  if (Object.values(report.verdicts).some(reason => reason !== null)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 2; });
}

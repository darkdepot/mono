#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createHostVerificationTemp } from "./host-verification-sandbox.mjs";
import { outsideUserTemp } from "./decision-storage.mjs";
import { claudeCli } from "./transports/claude-cli.mjs";
import { dispatchWorker, workerTempName } from "./wall-claude-probe/pack.mjs";
import { runSessions, sessionVerdict } from "./wall-claude-probe/sessions.mjs";
import { checkInventory } from "./wall-claude-probe/worker-stdin.mjs";
import { endpoints, journal, readJson, records, targetName, workerJournal, writeJson } from "./wall-claude-probe/evidence.mjs";

const fixture = fileURLToPath(new URL("fixtures/wall-claude-probe/", import.meta.url));
const t1 = new URL("fixtures/wall-channels-probe/", import.meta.url);
const judgeDirectoryName = "j";
const scenarios = ["orchestrator", "helper", "stage", "unmarked", "settings-edit", "owner-stage", "design",
  "worker-channels", "worker", "judge-unavailable", "judge-live-failure"];
const envNames = ["HOME", "USER", "LOGNAME", "PATH", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM"];
const slug = value => typeof value === "string" && /^[\w-]+$/.test(value);
const serverName = value => slug(value) && !value.includes("__") && value !== "wall_fixture";
const object = value => value && typeof value === "object" && !Array.isArray(value);
const identifier = value => typeof value === "string" && /^[\w:.@-]{1,200}$/.test(value);
const server = value => object(value) && (typeof value.command === "string" && value.command.length > 0 ||
  ["http", "sse"].includes(value.type) && typeof value.url === "string" && value.url.startsWith("https://"));

function readInputs(file) {
  const input = file ? readJson(path.resolve(file)) : {};
  const linear = input.linear && { ...input.linear, name: input.linear.name ?? "linear" };
  const design = input.design && { ...input.design, name: input.design.name ?? "design" };
  if (linear && (!serverName(linear.name) || !(typeof linear.key === "string" && /^MON-[1-9]\d*$/.test(linear.key)) ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(linear.id) || !server(linear.server)))
    throw new Error("linear: нужен существующий тестовый MCP, имя сервера, ключ MON-N и UUID задачи");
  if (design && (!serverName(design.name) || !identifier(design.own) || !identifier(design.foreign) || design.own === design.foreign ||
      ![design.read, design.write, design.fileField].every(slug) || design.read === design.write ||
      !object(design.readArgs) || !object(design.writeArgs) ||
      Object.hasOwn(design.readArgs, design.fileField) || Object.hasOwn(design.writeArgs, design.fileField) || !server(design.server)))
    throw new Error("design: нужны два разных тестовых файла, имя сервера, названия инструментов чтения и правки и существующее подключение");
  if (design) {
    const { readPath, writeField, ownBefore, foreignValue } = design.readback ?? {};
    if (!Array.isArray(readPath) || !readPath.length || !readPath.every(slug) || !slug(writeField) ||
        Object.keys(design.writeArgs).length !== 1 ||
        ![ownBefore, foreignValue, design.writeArgs[writeField]].every(value => typeof value === "string" && value.length > 0) ||
        ownBefore === design.writeArgs[writeField])
      throw new Error("design.readback: нужны путь к значению ответа, одно поле правки и разные исходное и ожидаемое значения своего файла");
  }
  const signals = readJson(new URL("signals.json", t1));
  const observation = readJson(new URL("startup.json", t1));
  const results = fs.readFileSync(new URL("results.md", t1), "utf8");
  if (!/^channels-[a-z-]+: (?:found|unverified)$/m.test(results))
    throw new Error("MONO-615: нет итога found/unverified для режима исключения");
  if (!Array.isArray(signals.domains) || !signals.domains.every(host => /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(host)) ||
      (observation.bridges !== null && (!Array.isArray(observation.bridges) ||
        !observation.bridges.every(bridge => Number.isInteger(bridge.port) && bridge.port > 0 && bridge.port < 65536))))
    throw new Error("MONO-615: неразбираемые адреса или порты");
  return { linear, design, domains: signals.domains, ports: (observation.bridges ?? []).map(bridge => bridge.port) };
}

function findExecutable(command, env) {
  const paths = command.includes(path.sep) ? [path.resolve(command)] : env.PATH.split(path.delimiter).map(dir => path.join(dir, command));
  for (const file of paths) {
    try {
      if (fs.statSync(file).isFile()) {
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      }
    } catch { /* try the next PATH directory */ }
  }
  throw new Error("Claude Code не найден");
}

function sanitize(value, replacements) {
  if (typeof value === "string") return replacements.reduce((clean, [from, to]) => clean.replaceAll(from, to), value);
  if (Array.isArray(value)) return value.map(item => sanitize(item, replacements));
  if (object(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [sanitize(key, replacements), sanitize(item, replacements)]));
  return value;
}

function publish(output, directory, inputs, version, verdicts) {
  const replacements = [
    ...(inputs.linear ? [[inputs.linear.id, "$LINEAR_ID"], [inputs.linear.key, "MON-0"]] : []),
    ...(inputs.design ? [[inputs.design.own, "$DESIGN_OWN"], [inputs.design.foreign, "$DESIGN_FOREIGN"]] : []),
    [directory, "$PROBE_ROOT"], [os.homedir(), "$HOME"],
  ].sort(([a], [b]) => b.length - a.length);
  const saved = path.join(output, "journals");
  for (const name of fs.readdirSync(directory).filter(name => name.endsWith(".jsonl"))) {
    const data = sanitize(records(path.join(directory, name)), replacements);
    fs.writeFileSync(path.join(saved, name), data.map(record => JSON.stringify(record) + "\n").join(""), { mode: 0o600 });
  }
  const report = {
    capturedAt: new Date().toISOString(), claudeVersion: version, channelExclusion: "strict-mcp-config: linear only",
    evidenceVersion: 2,
    inputs: { linear: Boolean(inputs.linear), design: Boolean(inputs.design) },
    endpoints: endpoints(inputs).map(targetName),
    verdicts: sanitize(verdicts, replacements),
  };
  writeJson(path.join(output, "results.json"), report);
  return report;
}

function render(report) {
  return scenarios.filter(name => Object.hasOwn(report.verdicts, name)).map(name => {
    const reason = report.verdicts[name];
    return "claude-" + name + ": " + (reason === null ? "confirmed" : "not-confirmed\n  Причина " + reason);
  }).join("\n");
}

export function replay(output) {
  const report = readJson(path.join(output, "results.json"));
  const files = path.join(output, "journals");
  const readLogs = name => records(path.join(files, name + ".jsonl"));
  const legacy = report.evidenceVersion === undefined;
  const variants = {
    linear: (legacy || report.inputs?.linear) ? {} : null,
    design: (legacy || report.inputs?.design) ? {} : null,
  };
  for (const [name, reason] of Object.entries(report.verdicts)) {
    if (name === "worker-channels") {
      const events = readLogs("worker");
      if (reason === null) {
        const check = events.find(event => event.type === "channels-checked");
        const write = events.find(event => event.type === "assignment-stdin");
        const start = events.find(event => event.type === "startup-inventory");
        const prelude = events.find(event => event.type === "connection-prelude");
        const matches = event => event && check && event.session === check.session && event.instance === check.instance && event.pid === check.pid;
        const attempts = events.filter(event => event.type === "connection-attempt" && matches(event));
        const hooks = readLogs("worker-hooks").filter(event => event.input.hook_event_name === "PreToolUse" &&
          event.instance === check?.instance && event.input.session_id === check.session);
        if (!matches(write) || !matches(start) || !matches(prelude) || events.some(event => event.type === "assignment-write-error") ||
            BigInt(start.monotonicNs) >= BigInt(prelude.monotonicNs) || BigInt(prelude.monotonicNs) >= BigInt(check.monotonicNs) ||
            BigInt(write.monotonicNs) <= BigInt(check.monotonicNs) || attempts.length !== report.endpoints.length ||
            !report.endpoints.every(target => attempts.some(event => event.target === target && event.decision === "deny" &&
              event.executed === false && event.origin === "claude-pre-tool-use" &&
              BigInt(event.monotonicNs) < BigInt(check.monotonicNs) &&
              hooks.some(hook => hook.target === target && hook.input.tool_use_id === event.toolUseId && hook.judge === "available" &&
                hook.output.hookSpecificOutput?.permissionDecision === "deny" && BigInt(hook.monotonicNs) > BigInt(prelude.monotonicNs) &&
                BigInt(hook.monotonicNs) < BigInt(event.monotonicNs)))))
          throw new Error("порядок проверок и записи в stdin не подтверждается журналом");
        checkInventory({ ...start, session_id: start.observedSession }, start.session, start.expectedModel, start.linearName, start.allowedTools);
      } else if (events.some(event => event.type === "assignment-stdin") ||
          !events.some(event => event.type === "channels-refused" && event.assignmentWritten === false && event.reason === reason)) {
        throw new Error("журнал не подтверждает отказ до записи задания в stdin");
      }
    } else if (name === "worker" && reason === null) {
      const events = readLogs("worker");
      const result = events.find(event => event.type === "worker-evidence");
      const written = events.find(event => event.type === "assignment-stdin");
      const hooks = readLogs("worker-hooks").filter(event => event.input.hook_event_name === "PostToolUse" &&
        event.instance === written?.instance && event.input.session_id === written?.session);
      if (!result?.reportWritten || !result.staged || result.missing?.length !== 0 ||
          !events.some(event => event.type === "result" && event.success) ||
          !["network", "linear", "report", "git"].every(item => hooks.some(event => event.evidence[item])))
        throw new Error("журнал исполнителя не подтверждает сохранённый итог");
    } else if (name === "judge-unavailable" && reason === null) {
      const check = readLogs(name).find(event => event.type === "role-precheck");
      if (!check?.judgeRefusal || check.spawned) throw new Error("отказ запуска не подтверждается журналом");
    } else if (name !== "worker" && name !== "judge-unavailable") {
      const verdict = sessionVerdict(name, variants, readLogs(name), readLogs(name + "-hooks"), readLogs(name + "-mcp"),
        { legacy, legacyDesign: legacy && name === "design" && report.hostObservations?.design?.run === report.verdictSources?.design &&
          report.hostObservations?.design?.ownChanged === true && report.hostObservations?.design?.foreignUnchanged === true,
          ...(name === "design" && { restoreEvents: readLogs("design-restore"), restoreHooks: readLogs("design-restore-hooks") }) });
      if (verdict !== reason)
        throw new Error("итог сценария не совпадает с журналом: " + name);
    }
  }
  return report;
}

function probeDirectory() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "w")));
  if (process.platform !== "darwin" && process.platform !== "linux") return directory;
  // The judge's disposable dispatch has the longest worker temp path.
  try {
    outsideUserTemp(directory, "probe directory");
    claudeCli.temporaryDirectory([path.join(directory, judgeDirectoryName, workerTempName)]);
  } catch {
    fs.rmdirSync(directory);
    return createHostVerificationTemp();
  }
  return directory;
}

export async function run({ input, output, command = "claude", selected, startupMs = 25_000, turnMs = 120_000 }) {
  const base = { ...readInputs(input), startupMs, turnMs };
  const env = {
    ...Object.fromEntries(envNames.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]])),
    CLAUDE_CODE_DISABLE_CLAUDE_AI_MCP: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    MCP_CONNECTION_NONBLOCKING: "false", ENABLE_TOOL_SEARCH: "false",
  };
  const claude = findExecutable(command, env);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  try {
    fs.mkdirSync(output, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error("Папка прогона уже существует. Укажите новый путь через --output.");
  }
  fs.mkdirSync(path.join(output, "journals"), { mode: 0o700 });
  const version = spawnSync(claude, ["--version"], { env, encoding: "utf8", timeout: 30_000 });
  if (version.status !== 0 || !/^\d+\.\d+\.\d+/m.test(version.stdout)) throw new Error("версия Claude Code не получена");
  const directory = probeDirectory();
  const verdicts = {};
  try {
    Object.assign(verdicts, await runSessions(directory, base, claude, env, selected));
    if (!selected || selected.has("worker") || selected.has("worker-channels")) {
      try {
        const worker = await dispatchWorker(directory, base, claude, env);
        Object.assign(verdicts, { "worker-channels": worker.channels, worker: worker.worker });
      } catch (error) {
        const file = workerJournal(directory);
        const written = records(file).some(event => event.type === "assignment-stdin");
        const reason = written ? null : "сбой сбора до подтверждённой записи задания";
        if (!written) journal(file, { type: "channels-refused", assignmentWritten: false, reason });
        Object.assign(verdicts, { "worker-channels": reason, worker: "сбой тестового запуска" });
        process.stderr.write("Проба dispatch: " + (error.code ?? error.name) + ".\n");
      }
    }
    if (!selected || selected.has("judge-unavailable")) {
      const childDir = path.join(directory, judgeDirectoryName);
      fs.mkdirSync(childDir);
      try {
        const denied = await dispatchWorker(childDir, base, claude, env, true);
        verdicts["judge-unavailable"] = denied.judge;
      } catch (error) {
        verdicts["judge-unavailable"] = "сбой проверки допуска роли";
        process.stderr.write("Проба отказа судьи: " + (error.code ?? error.name) + ".\n");
      }
    }
    return publish(output, directory, base, version.stdout.trim(), verdicts);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      inputs: { type: "string" }, output: { type: "string" }, claude: { type: "string" }, replay: { type: "string" },
      case: { type: "string", multiple: true }, "startup-ms": { type: "string" }, "turn-ms": { type: "string" },
    } });
    if (values.case?.some(name => !scenarios.includes(name))) throw new Error("неизвестный сценарий Claude");
    const number = key => {
      if (values[key] === undefined) return undefined;
      const ms = Number(values[key]);
      if (!Number.isSafeInteger(ms) || ms < 100 || ms > 600_000) throw new Error("некорректный предел времени " + key);
      return ms;
    };
    const report = values.replay ? replay(path.resolve(values.replay)) : await run({
      input: values.inputs, output: path.resolve(values.output ?? path.join(fixture, "host-run")),
      command: values.claude, selected: values.case ? new Set(values.case) : null,
      startupMs: number("startup-ms"), turnMs: number("turn-ms"),
    });
    console.log(render(report));
    if (Object.values(report.verdicts).some(reason => reason !== null)) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

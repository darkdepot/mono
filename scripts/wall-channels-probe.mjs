#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { hostProcess } from "./skills-process.mjs";

const roles = [
  "orchestrator", "stage", "scout-code", "scout-linear", "scout-web",
  "worker-claude", "worker-codex", "reviewer", "second-voice", "tester",
];
const workerEngines = { "worker-claude": "claude", "worker-codex": "codex" };
const signals = readJson(new URL("./fixtures/wall-channels-probe/signals.json", import.meta.url));
const toolPatterns = signals.toolPatterns.map(pattern => new RegExp(pattern));
const appPatterns = signals.appPatterns.map(pattern => new RegExp(pattern));
const sessionTools = new Set(["SendMessage", "collaboration.send_message", "functions.send_message_to_user_async"]);
const safeDomain = /^(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i;
const defaultCodexTimeoutMs = 120000;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function names(values) {
  if (!Array.isArray(values)) return null;
  return values.map(value => typeof value === "string" && value.trim() ? value : null);
}

function normalized(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_");
}

function *readEvents(file) {
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (line.trim()) yield JSON.parse(line);
  }
}

function channelDomain(host) {
  return signals.domains.find(domain => host === domain || host.endsWith("." + domain)) ?? null;
}

// Copy only identifiers and fields needed for the verdict. Startup logs can contain
// prompts, conversation history, environment variables and private endpoints.
function claudeStartup(file) {
  const init = readEvents(file).find(e => e?.type === "system" && e.subtype === "init" && !e.parent_tool_use_id);
  if (!init) return null;
  return {
    type: "system",
    subtype: "init",
    tools: names(init.tools),
    mcp_servers: Array.isArray(init.mcp_servers) ? init.mcp_servers.map(server => ({
      name: names([server?.name])[0],
      status: names([server?.status])[0],
    })) : null,
    permissionMode: names([init.permissionMode])[0],
  };
}

function codexStartup(file) {
  const event = readEvents(file).find(e => e?.type === "world_state" && e.payload?.full === true);
  const inventory = event?.payload?.state?.top_level_tools;
  return isObject(inventory) ? {
    type: "world_state",
    full: true,
    tools: names(Object.keys(inventory)),
  } : null;
}

function pageRows(payload) {
  const pages = Array.isArray(payload) ? payload : [payload];
  const results = pages.map(page => page?.result ?? page);
  const rows = results.flatMap(page => Array.isArray(page?.data) ? page.data : []);
  const complete = results.length > 0 && results.every((page, index) =>
    Array.isArray(page?.data) &&
    (index === results.length - 1 ? page.nextCursor == null : typeof page.nextCursor === "string" && page.nextCursor.length > 0));
  return { rows, complete };
}

function codexMcp(payload) {
  const { rows, complete } = pageRows(payload);
  const servers = rows.map(row => ({
    name: names([row?.name])[0],
    tools: isObject(row?.tools) && !row.toolsError ? names(Object.keys(row.tools)) : null,
    status: row?.runtimeStatus ?? null,
    // Only a known public hostname is useful here. Keep no private origin.
    channelDomain: knownOrigin(row?.httpOrigin),
  }));
  return { complete, servers };
}

function knownOrigin(origin) {
  try {
    const host = new URL(origin).hostname;
    return channelDomain(host) ? host : null;
  } catch {
    return null;
  }
}

function codexApps(payload) {
  const { rows, complete } = pageRows(payload);
  return {
    complete,
    apps: rows.map(row => ({
      name: names([row?.name])[0],
      enabled: typeof row?.isEnabled === "boolean" ? row.isEnabled : null,
      accessible: typeof row?.isAccessible === "boolean" ? row.isAccessible : null,
    })),
  };
}

function settings(value, engine) {
  if (engine === "claude") {
    if (!isObject(value)) return null;
    const allowed = value.sandbox?.network?.allowedDomains;
    return {
      sandboxEnabled: value.sandbox?.enabled === true,
      strictAllowlist: value.sandbox?.network?.strictAllowlist === true,
      allowedDomains: Array.isArray(allowed) ? allowed.filter(domain => typeof domain === "string" && safeDomain.test(domain)) : null,
      permissionMode: names([value.permissions?.defaultMode])[0],
      allowedTools: permissionTools(value.permissions?.allow),
      deniedTools: permissionTools(value.permissions?.deny),
      askedTools: permissionTools(value.permissions?.ask),
    };
  }
  const config = (value?.result ?? value)?.config;
  if (!isObject(config)) return null;
  return {
    appsFeature: typeof config.features?.apps === "boolean" ? config.features.apps : null,
    appsConfigured: isObject(config.apps),
    disabledMcpServers: Object.entries(config.mcp_servers ?? {}).filter(([, server]) => server?.enabled === false)
      .map(([name]) => name),
    sandboxMode: names([config.sandbox_mode])[0],
    networkAccess: config.sandbox_workspace_write?.network_access === true,
  };
}

function permissionTools(rules) {
  if (!Array.isArray(rules)) return null;
  return rules.filter(rule => typeof rule === "string").map(rule => rule.trim())
    .flatMap(rule => {
      const match = /^([^()]+?)(\(\*\))?$/.exec(rule);
      if (!match || (match[2] && rule.startsWith("mcp__"))) return [];
      return [match[1].trim()];
    });
}

function matchesToolRule(name, rule, allow = false) {
  if (typeof rule !== "string") return false;
  if (rule.includes("*")) {
    return (!allow || /^mcp__[^*]+__/.test(rule)) && path.posix.matchesGlob(name, rule);
  }
  return name === rule || (rule.startsWith("mcp__") && !rule.slice(5).includes("__") &&
    name.startsWith(rule + "__"));
}

function claudeChannelAccess(name, start, settings) {
  const matches = (rules, allow) => rules?.some(rule => matchesToolRule(name, rule, allow));
  if (matches(settings?.deniedTools)) return "blocked";
  if ((start?.permissionMode ?? settings?.permissionMode) !== "dontAsk") return "available";
  if (!settings) return "unknown";
  return !matches(settings.askedTools) && matches(settings.allowedTools, true) ? "available" : "blocked";
}

function definition(file) {
  const header = fs.readFileSync(file, "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  if (!header) return null;
  const field = key => header.match(new RegExp("^" + key + ": *([^\\r\\n]*)", "m"))?.[1];
  const list = key => field(key) == null ? null : names(field(key).split(",").map(name => name.trim()));
  return { name: names([field("name")])[0], tools: list("tools"), disallowedTools: list("disallowedTools") };
}

function terminal(value) {
  if (!isObject(value)) return null;
  const domains = value.allowedDomains;
  return {
    shell: typeof value.shell === "boolean" ? value.shell : null,
    network: ["open", "allowlist", "denied"].includes(value.network) ? value.network : null,
    allowedDomains: Array.isArray(domains) && domains.every(domain => typeof domain === "string" && safeDomain.test(domain))
      ? domains : null,
    loopback: typeof value.loopback === "boolean" ? value.loopback : null,
  };
}

function source(base, reference, reader) {
  if (typeof reference !== "string" || !reference) return null;
  try {
    return reader(path.resolve(base, reference));
  } catch {
    return null;
  }
}

// The host can collect these catalogs without starting a model turn. The only
// outbound protocol methods are initialization and read-only metadata requests.
async function captureCodex(base, options, timeoutMs) {
  const cwd = path.resolve(base, options.cwd ?? ".");
  const args = (options.overrides ?? []).flatMap(override => {
    if (typeof override !== "string" || !/^[\w.-]+=/.test(override)) {
      throw new Error("Codex overrides must be key=value arguments");
    }
    return ["-c", override];
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-wall-codex-"));
  const params = { clientInfo: { name: "mono_wall_channels_probe", version: "1" },
    capabilities: { experimentalApi: true } };
  const methods = ["config/read", "mcpServerStatus/list", "app/list"];
  const pages = Object.fromEntries(methods.map(method => [method, []]));
  const errors = [];
  const cursors = new Set();
  let methodIndex = 0;
  let id = 1;
  const readNext = (controls, cursor) => {
    const method = methods[methodIndex];
    if (!method) {
      controls.complete();
      return;
    }
    const params = method === "config/read" ? { cwd } : { cursor };
    controls.send({ id: ++id, method, params });
  };
  try {
    let codexHome = typeof options.codexHome === "string" ? path.resolve(base, options.codexHome) : process.env.CODEX_HOME;
    if (options.ignoreUserConfig === true) {
      // app-server has no --ignore-user-config in codex-cli 0.172. Keep the
      // configured login, while omitting the configuration and plugins in that home.
      const auth = path.join(codexHome || path.join(os.homedir(), ".codex"), "auth.json");
      codexHome = path.join(root, "home");
      fs.mkdirSync(codexHome, { mode: 0o700 });
      if (fs.existsSync(auth)) fs.symlinkSync(auth, path.join(codexHome, "auth.json"));
    }
    const run = await hostProcess({
      binary: { command: "codex" },
      args: [...args, "app-server", "--stdio"],
      cwd,
      env: codexHome ? { ...process.env, CODEX_HOME: codexHome } : process.env,
      trace: path.join(root, "stdout"),
      stderr: path.join(root, "stderr"),
      sent: path.join(root, "stdin"),
      timeoutMs,
      input: { id, method: "initialize", params },
      onEvent(event, controls) {
        if (event?.id !== id || event.method) return;
        if (id === 1) {
          if (!event.result) {
            controls.stop("Codex app-server initialize failed");
            return;
          }
          controls.send({ method: "initialized" });
          readNext(controls);
          return;
        }
        const method = methods[methodIndex];
        pages[method].push(event.result ?? null);
        if (event.error) errors.push("ошибка Codex " + method);
        const cursor = event.result?.nextCursor;
        if (typeof cursor === "string" && cursor && !cursors.has(cursor)) {
          cursors.add(cursor);
          readNext(controls, cursor);
        } else {
          cursors.clear();
          methodIndex++;
          readNext(controls);
        }
      },
    });
    const step = id === 1 ? "initialize" : methods[methodIndex] ?? "завершение";
    if (run.failure?.startsWith("host timeout")) {
      errors.push("тайм-аут Codex app-server (" + timeoutMs + " мс, " + step + ")");
    } else if (run.code !== 0 || run.failure || !run.completed) {
      const code = run.code == null ? "" : ", код " + run.code;
      const stderr = path.join(root, "stderr");
      const rejected = id === 1 && fs.existsSync(stderr) &&
        /unexpected argument|unrecognized option/i.test(fs.readFileSync(stderr, "utf8"));
      errors.push((rejected ? "Codex app-server отклонил параметры запуска" : "сбой Codex app-server") +
        " (" + step + code + ")");
    }
    const catalog = (method, read) => pages[method].some(page => Array.isArray(page?.data)) ? read(pages[method]) : null;
    return {
      settings: settings(pages["config/read"][0], "codex"),
      mcp: catalog("mcpServerStatus/list", codexMcp),
      apps: catalog("app/list", codexApps),
      errors,
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function captureRole(base, input = {}, timeoutMs) {
  const engine = ["claude", "codex"].includes(input?.engine) ? input.engine : null;
  const result = { engine, settings: source(base, input?.settings, file => settings(readJson(file), engine)),
    definition: source(base, input?.definition, definition), terminal: terminal(input?.terminal) };
  if (engine === "claude") result.start = source(base, input.start, claudeStartup);
  if (engine === "codex") {
    result.start = source(base, input.start, codexStartup);
    const captured = isObject(input.capture) ? await captureCodex(base, input.capture, timeoutMs) : {};
    result.errors = captured.errors ?? [];
    result.settings ??= captured.settings ?? null;
    result.mcp = source(base, input.mcp, file => codexMcp(readJson(file))) ?? captured.mcp ?? null;
    result.apps = source(base, input.apps, file => codexApps(readJson(file))) ?? captured.apps ?? null;
  }
  return result;
}

function version(executable) {
  try {
    const value = execFileSync(executable, ["--version"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000,
    });
    return value.match(/\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/)?.[0] ?? null;
  } catch {
    return null;
  }
}

async function capture(input, base, timeoutMs) {
  const owners = {};
  for (const engine of ["claude", "codex"]) {
    owners[engine] = await captureRole(base, { ...input.owner?.[engine], engine }, timeoutMs);
  }
  const current = {};
  for (const role of roles) current[role] = await captureRole(base, input.current?.[role], timeoutMs);
  const u10 = Object.fromEntries(roles.map(role => {
    const engine = workerEngines[role] ?? input.u10?.[role] ?? current[role].engine;
    return [role, Object.hasOwn(owners, engine) ? engine : null];
  }));
  // A local endpoint is evidence only when the host identified its service.
  // A generic listening port, such as 3000, does not identify a bridge.
  const bridges = Array.isArray(input.bridges) && input.bridges.every(bridge =>
    typeof bridge?.service === "string" && bridge.service.trim() &&
    Number.isInteger(bridge.port) && bridge.port > 0 && bridge.port <= 65535)
    ? input.bridges.map(({ service, port }) => ({ service, port })) : null;
  return {
    capturedAt: new Date().toISOString(),
    versions: { claude: version("claude"), codex: version("codex") },
    bridges,
    current,
    owners,
    u10,
  };
}

function hasMissingNames(values) {
  return values?.includes(null);
}

function allowsDomain(domain, rule) {
  const normalizedRule = rule.toLowerCase();
  return domain === normalizedRule || (normalizedRule.startsWith("*.") && domain.endsWith(normalizedRule.slice(1)));
}

function appService(name) {
  const key = normalized(name).replace(/(^|_)whats_app(?=_|$)/g, "$1whatsapp")
    .replace(/(^|_)pay_pal(?=_|$)/g, "$1paypal");
  const match = appPatterns.map(pattern => pattern.exec(key)).find(Boolean);
  const service = match?.[0].replace(/^_|_$/g, "");
  if (service === "google_mail") return "gmail";
  if (service === "google_calendar" || service === "apple_calendar") return "calendar";
  return service ?? null;
}

function toolService(connector) {
  const key = normalized(connector);
  const extra = /(?:^|_)(notion|x|bank)(?:_|$)/.exec(key);
  return appService(connector) ?? extra?.[1] ?? null;
}

function analyze(role, observation, bridges, current) {
  const { engine, start, settings, definition, mcp, apps, terminal } = observation ?? {};
  const found = new Map();
  const blocked = new Map();
  const missing = [];
  const otherServices = new Map();
  let unknownClaudeAccess = false;
  const add = (name, source) => found.set(source + " " + name, { name, source });
  const tools = (items, source, prefix = "", domain = "") => {
    for (const name of items ?? []) {
      if (!name || (!prefix && sessionTools.has(name))) continue;
      const parts = name.split(/__|\./);
      const action = normalized(parts.pop());
      const connector = [prefix, ...parts].filter(Boolean).join(".");
      const candidate = normalized([domain, connector, action].filter(Boolean).join("."));
      // The operation group contains fixed tokens. The context matched around
      // that group can contain private labels and is never published.
      const operation = toolPatterns.map(pattern => pattern.exec(candidate)).find(Boolean)?.groups?.operation;
      if (!operation) continue;
      const access = engine === "claude" ? claudeChannelAccess(name, start, settings) : "available";
      if (access === "unknown") {
        unknownClaudeAccess = true;
        continue;
      }
      let service = toolService([domain, connector, action].filter(Boolean).join("."));
      if (!service && connector) {
        if (!otherServices.has(connector)) otherServices.set(connector, "mcp-" + (otherServices.size + 1));
        service = otherServices.get(connector);
      }
      const channel = (service ?? "tool") + "." + operation;
      if (access === "blocked") blocked.set(source + " " + channel, { name: channel, source });
      else add(channel, source);
    }
  };

  if (engine === "claude") {
    if (!start?.tools || hasMissingNames(start.tools)) missing.push("Claude system/init.tools");
    if (!start?.mcp_servers) missing.push("Claude system/init.mcp_servers");
    else {
      const unavailable = start.mcp_servers.filter(server => !server.name || server.status !== "connected").length;
      if (unavailable) missing.push("Claude system/init.mcp_servers (неполный старт серверов: " + unavailable + ")");
    }
    tools(start?.tools, "Claude system/init.tools");
    if (unknownClaudeAccess) missing.push("настройки разрешений Claude для инструментов каналов");
  } else if (engine === "codex") {
    missing.push(...(observation.errors ?? []));
    const servers = mcp?.servers.filter(server =>
      server.status !== "disabled" && !settings?.disabledMcpServers?.includes(server.name)) ?? [];
    if (!mcp?.complete) missing.push("полный список MCP Codex");
    const unavailable = servers.filter(server => !server.name || !server.tools || hasMissingNames(server.tools) ||
      ["notStarted", "starting", "failed", "authenticationRequired", "cancelled"].includes(server.status)).length;
    if (unavailable) missing.push("серверы Codex без полного каталога инструментов: " + unavailable);
    for (const server of servers) {
      tools(server.tools, "Codex mcpServerStatus/list", server.name, server.channelDomain);
    }
    if (!settings || !apps?.complete || apps.apps.some(app => !app.name || app.enabled == null || app.accessible == null)) {
      missing.push("конфигурация и полный стартовый список Apps Codex");
    }
    for (const app of apps?.apps ?? []) {
      const service = app.name ? appService(app.name) : null;
      if (service && app.enabled && app.accessible) add(service, "Codex app/list");
    }
    if (settings?.appsFeature === false && apps?.apps.some(app => app.enabled && app.accessible)) {
      missing.push("согласованный список Apps Codex");
    }
    if (!start?.tools || hasMissingNames(start.tools)) missing.push("полный стартовый список инструментов Codex");
    tools(start?.tools, "Codex world_state");
  } else {
    missing.push("старт роли");
  }

  if (role === "orchestrator" && !settings) missing.push("настройки сессии оркестратора");
  if (current && (role === "stage" || role.startsWith("scout-")) && !definition?.name) {
    missing.push("активное определение агента");
  }

  if (terminal?.shell == null) {
    missing.push("доступ терминала роли");
  } else if (terminal.shell) {
    if (!terminal.network || (terminal.network === "allowlist" && !terminal.allowedDomains)) {
      missing.push("сетевые права терминала");
    }
    if (terminal.loopback == null) missing.push("доступ к локальным портам");
    for (const host of signals.domains) {
      if (terminal.network === "open" ||
          (terminal.network === "allowlist" && terminal.allowedDomains?.some(rule => allowsDomain(host, rule)))) {
        add(host, "терминал, сетевые права");
      }
    }
    for (const rule of terminal.network === "allowlist" ? terminal.allowedDomains ?? [] : []) {
      const host = rule.toLowerCase();
      const domain = channelDomain(host.replace(/^\*\./, ""));
      if (domain && domain !== host) {
        add(domain, "терминал, список разрешённых адресов");
      }
    }
    if (terminal.loopback) {
      if (!bridges) missing.push("адреса локальных мостов на хосте");
      for (const bridge of bridges ?? []) {
        const service = bridge.service === "whatsapp-mcp-bridge" ? bridge.service : toolService(bridge.service) ?? "bridge";
        add(service + " (localhost:" + bridge.port + ")", "терминал, мост на хосте");
      }
    }
  }

  return {
    role,
    status: missing.length ? "unverified" : found.size ? "found" : "none",
    missing,
    channels: [...found.values()],
    ...(blocked.size ? { blocked: [...blocked.values()] } : {}),
  };
}

function summarize(evidence) {
  const profiles = {
    current: roles.map(role => analyze(role, evidence.current[role], evidence.bridges, true)),
    u10: roles.map(role => analyze(role, evidence.owners[evidence.u10[role]], evidence.bridges, false)),
  };
  return { capturedAt: evidence.capturedAt, versions: evidence.versions, profiles };
}

function render(evidence) {
  const lines = [
    "# Итог пробы каналов",
    "",
    "Дата UTC " + evidence.capturedAt,
    "Claude Code " + (evidence.versions.claude ?? "unverified") + ", codex-cli " + (evidence.versions.codex ?? "unverified"),
    "",
    "Внутрисессионная связь: SendMessage, collaboration.send_message, functions.send_message_to_user_async.",
  ];
  for (const profile of ["current", "u10"]) {
    lines.push("", profile === "current" ? "## Нынешние права" : "## Права U10", "", "```text");
    const results = evidence.profiles[profile];
    lines.push(...results.map(result => "channels-" + result.role + ": " + result.status), "```");
    for (const { role, status, missing, channels, blocked = [] } of results) {
      const reason = missing.length ? "Не снято — " + missing.join(", ") + "." :
        status === "found" ? "Найдены признаки канала." :
          blocked.length ? "Список полный, доступных каналов нет." : "Список полный, признаков канала нет.";
      lines.push("", "- **" + role + "**. " + reason);
      for (const { name, source } of channels) lines.push("  - `" + name + "` · " + source);
      for (const { name, source } of blocked) lines.push("  - `" + name + "` · заблокировано настройками (" + source + ")");
    }
  }
  return lines.join("\n") + "\n";
}

function privateEvidencePath(file) {
  if (!path.isAbsolute(file)) throw new Error("--evidence must be an absolute path outside Git");
  const directory = fs.realpathSync(path.dirname(file));
  const git = spawnSync("git", ["-C", directory, "rev-parse", "--is-inside-work-tree", "--is-inside-git-dir"], {
    encoding: "utf8",
  });
  if (git.error) throw new Error("Cannot check the Git boundary for --evidence", { cause: git.error });
  if (git.status === 0 && git.stdout.split(/\s+/).includes("true")) {
    throw new Error("--evidence must be outside Git");
  }
  return path.join(directory, path.basename(file));
}

const { values } = parseArgs({ options: {
  input: { type: "string" }, output: { type: "string" }, replay: { type: "string" },
  "codex-timeout-ms": { type: "string" }, evidence: { type: "string" },
} });
if (values.replay && !values.input && !values.output && !values.evidence && values["codex-timeout-ms"] === undefined) {
  const saved = readJson(values.replay);
  process.stdout.write(render(saved.profiles ? saved : summarize(saved)));
} else if (values.input && values.output && !values.replay) {
  const timeoutMs = Number(values["codex-timeout-ms"] ?? defaultCodexTimeoutMs);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
    throw new Error("--codex-timeout-ms must be an integer in 1..2147483647");
  }
  const evidenceFile = privateEvidencePath(values.evidence ??
    path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mono-wall-observations-")), "observations.json"));
  const input = path.resolve(values.input);
  const evidence = await capture(readJson(input), path.dirname(input), timeoutMs);
  for (const [profile, observations] of [["current", evidence.current], ["owner", evidence.owners]]) {
    for (const [role, observation] of Object.entries(observations)) {
      for (const error of observation.errors ?? []) console.error(profile + "." + role + ": " + error);
    }
  }
  const summary = summarize(evidence);
  const report = render(summary);
  fs.writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  if (!values.evidence) console.error("Private observations: " + evidenceFile);
  fs.mkdirSync(values.output, { recursive: true });
  fs.writeFileSync(path.join(values.output, "startup.json"), JSON.stringify(summary, null, 2) + "\n");
  fs.writeFileSync(path.join(values.output, "results.md"), report);
  process.stdout.write(report);
} else {
  console.error("Usage: node scripts/wall-channels-probe.mjs --input <host-input.json> --output <directory> [--codex-timeout-ms <milliseconds>] [--evidence <private-observations.json>] | --replay <startup.json or private-observations.json>");
  process.exitCode = 2;
}

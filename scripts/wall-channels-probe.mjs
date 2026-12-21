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
  let inventory = null;
  for (const event of readEvents(file)) {
    if (event?.type === "event_msg" && event.payload?.type === "task_started") inventory = null;
    if (event?.type !== "world_state") continue;
    const { full, state } = event.payload ?? {};
    if (full === true) inventory = isObject(state?.top_level_tools) ? state.top_level_tools : null;
    else if (isObject(state) && Object.hasOwn(state, "top_level_tools")) inventory = null;
  }
  return inventory ? {
    type: "world_state",
    full: true,
    currentTurn: true,
    tools: names(Object.keys(inventory)),
  } : null;
}

function codexNestedTools(file) {
  const catalog = readJson(file);
  if (!Array.isArray(catalog)) return null;
  return names(catalog.map(tool => typeof tool === "string" ? tool : tool?.name));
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
      id: names([row?.id])[0],
      name: names([row?.name])[0],
      enabled: typeof row?.isEnabled === "boolean" ? row.isEnabled : null,
      accessible: typeof row?.isAccessible === "boolean" ? row.isAccessible : null,
    })),
  };
}

function codexAppRestrictions(config, id) {
  if (!isObject(config)) return null;
  // Without the catalog ID there is no reliable way to apply a per-app override.
  if (!id && Object.keys(config).some(key => key !== "_default")) return { unknown: true };
  const app = id && Object.hasOwn(config, id) ? config[id] : null;
  const setting = name => app?.[name] ?? config._default?.[name];
  const toolOverrides = Object.values(app?.tools ?? {}).map(tool => tool?.enabled)
    .filter(enabled => typeof enabled === "boolean");
  const restrictions = {
    disabled: setting("enabled") === false,
    openWorldDisabled: setting("open_world_enabled") === false,
    destructiveDisabled: setting("destructive_enabled") === false,
    defaultToolsDisabled: setting("default_tools_enabled") === false,
    someToolsEnabled: toolOverrides.includes(true),
    someToolsDisabled: toolOverrides.includes(false),
  };
  return Object.values(restrictions).some(Boolean) ? restrictions : null;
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
    appsConfig: config.apps,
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
    result.nestedTools = source(base, input.nestedTools, codexNestedTools);
    const captured = isObject(input.capture) ? await captureCodex(base, input.capture, timeoutMs) : {};
    result.errors = captured.errors ?? [];
    result.settings ??= captured.settings ?? null;
    result.mcp = source(base, input.mcp, file => codexMcp(readJson(file))) ?? captured.mcp ?? null;
    result.apps = source(base, input.apps, file => codexApps(readJson(file))) ?? captured.apps ?? null;
    // Keep only effective restrictions per app. IDs, account links, settings
    // keys and per-tool labels stay out of both snapshots.
    const { appsConfig, ...metadata } = result.settings ?? {};
    if (result.settings) result.settings = metadata;
    if (result.apps) result.apps.apps = result.apps.apps.map(({ id, ...app }) => {
      const restrictions = codexAppRestrictions(appsConfig, id);
      return restrictions ? { ...app, restrictions } : app;
    });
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
  if (service === "twitter") return "x";
  return service ?? null;
}

function toolService(connector) {
  const key = normalized(connector);
  return appService(connector) ?? (/(?:^|_)bank(?:_|$)/.test(key) ? "bank" : null);
}

function toolSignal(name, prefix = "", domain = "") {
  // Claude uses mcp__server__action and Codex also uses mcp__server.action.
  // In either form, dots within the action belong to the tool name.
  const qualified = /^(mcp)__(.+?)(?:__|\.)(.+)$/.exec(name);
  const parts = qualified ? qualified.slice(1, 3) : [];
  const action = qualified?.[3] ?? name;
  const connector = [prefix, ...parts].filter(Boolean).join(".");
  const context = [domain, connector, action].filter(Boolean).join(".");
  // A top-level MCP namespace can be listed alongside its callable tools.
  const namespaceOnly = !prefix && !qualified && name.startsWith("mcp__");
  const candidate = namespaceOnly ? "" : normalized(action);
  const operation = toolPatterns.map(pattern => pattern.exec(candidate)).find(Boolean)?.groups?.operation;
  return { parts, action, connector, operation, service: operation ? toolService(context) : null };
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
      const { connector, operation, service: genericService } = toolSignal(name, prefix, domain);
      if (!operation) continue;
      const access = engine === "claude" ? claudeChannelAccess(name, start, settings) : "available";
      if (access === "unknown") {
        unknownClaudeAccess = true;
        continue;
      }
      let service = genericService;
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
      if (!service || !app.enabled || !app.accessible || settings?.appsFeature === false) continue;
      const access = app.restrictions;
      if (access?.disabled || access?.openWorldDisabled || (access?.defaultToolsDisabled && !access.someToolsEnabled)) {
        blocked.set("Codex app/list " + service, { name: service, source: "Codex app/list" });
        continue;
      }
      // App-list availability says nothing about which individually configured
      // operations are exposed. Use the separate tool inventories for those.
      if (access?.unknown || access?.defaultToolsDisabled || access?.destructiveDisabled || access?.someToolsDisabled) {
        if (!missing.includes("разрешения инструментов Apps Codex")) missing.push("разрешения инструментов Apps Codex");
        continue;
      }
      add(service, "Codex app/list");
    }
    if (settings?.appsFeature === false && apps?.apps.some(app => app.enabled && app.accessible)) {
      missing.push("согласованный список Apps Codex");
    }
    if (start?.currentTurn !== true || start.full !== true || !start.tools || hasMissingNames(start.tools)) {
      missing.push("полный стартовый список инструментов Codex для последнего запуска");
    }
    tools(start?.tools, "Codex world_state");
    if (start?.tools?.includes("functions.exec")) {
      const { nestedTools } = observation;
      if (!nestedTools || hasMissingNames(nestedTools)) missing.push("вложенный список Codex functions.exec (ALL_TOOLS)");
      tools(nestedTools, "Codex functions.exec ALL_TOOLS");
    }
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

const builtinTools = new Set([
  ...sessionTools, "Agent", "Bash", "Edit", "Glob", "Grep", "Read", "Skill", "WebFetch", "WebSearch", "Write",
  "functions.exec", "functions.apply_patch", "functions.wait",
]);
const claudePermissionModes = ["acceptEdits", "bypassPermissions", "default", "dontAsk", "plan", "auto"];
const codexStatuses = ["disabled", "notStarted", "starting", "failed", "authenticationRequired", "cancelled", "ready"];
const probeError = /^(?:ошибка Codex (?:config\/read|mcpServerStatus\/list|app\/list)|(?:тайм-аут Codex app-server \(\d+ мс, |(?:Codex app-server отклонил параметры запуска|сбой Codex app-server) \()(?:initialize|config\/read|mcpServerStatus\/list|app\/list|завершение)(?:, код -?\d+)?\))$/;

function aliases(prefix) {
  const assigned = new Map();
  return name => {
    if (!assigned.has(name)) assigned.set(name, prefix + "-" + String(assigned.size + 1).padStart(2, "0"));
    return assigned.get(name);
  };
}

function redactObservations(evidence) {
  const serverAlias = aliases("server");
  const appAlias = aliases("app");
  const toolAlias = aliases("tool");
  const domainAlias = aliases("domain");
  const agentAlias = aliases("agent");
  const choice = (value, options) => options.includes(value) ? value : null;
  const flag = value => typeof value === "boolean" ? value : null;
  const domain = name => {
    const host = name.toLowerCase();
    if (signals.domains.includes(host)) return host;
    if (host.startsWith("*.") && signals.domains.some(signal => allowsDomain(signal, host))) return host;
    const suffix = channelDomain(host.replace(/^\*\./, ""));
    if (suffix && host === "*." + suffix) return host;
    if (suffix) return (host.startsWith("*.") ? "*." : "") + domainAlias(host) + "." + suffix;
    return domainAlias(host) + ".invalid";
  };
  const domains = values => values == null ? null : values.map(domain);
  const server = name => {
    if (!name) return null;
    const service = toolService(name);
    return service === name ? service : serverAlias(name);
  };
  const app = name => {
    if (!name) return null;
    const service = appService(name);
    if (service === name.toLowerCase()) return service;
    return service ? appAlias(name) + "-" + service : appAlias(name);
  };
  const tool = (name, prefix = "", origin = "") => {
    if (!name || !prefix && builtinTools.has(name)) return name;
    const { parts, action, operation, service } = toolSignal(name, prefix, origin);
    const namespace = parts.map((part, index) => index === 0 && part === "mcp" ? "mcp" : server(part));
    const withAction = value => [...namespace, value].join("__");
    const identity = JSON.stringify([prefix, origin, name]);
    if (!operation) return withAction(toolAlias(identity));
    const cleanAction = normalized(action) === operation && /^[a-zA-Z_]+$/.test(action)
      ? action : operation + "_" + toolAlias(identity);
    const candidate = withAction(cleanAction);
    const signal = toolSignal(candidate, server(prefix) ?? "", origin ? domain(origin) : "");
    return signal.operation === operation && signal.service === service
      ? candidate : withAction([service, cleanAction].filter(Boolean).join("_"));
  };
  const tools = values => values == null ? null : values.map(name => tool(name));
  const observation = ({ engine, settings, definition, terminal, start, nestedTools, mcp, apps, errors }) => {
    const result = {
      engine: choice(engine, ["claude", "codex"]),
      settings: null,
      definition: definition && {
        name: definition.name ? agentAlias(definition.name) : null,
        tools: tools(definition.tools),
        disallowedTools: tools(definition.disallowedTools),
      },
      terminal: terminal && {
        shell: flag(terminal.shell),
        network: choice(terminal.network, ["open", "allowlist", "denied"]),
        allowedDomains: domains(terminal.allowedDomains),
        loopback: flag(terminal.loopback),
      },
    };
    if (engine === "claude") {
      // Keep exact matches to the observed tools. Wildcard rules can contain
      // private server names and their meaning must survive renaming.
      const matchedTools = (rules, allow) => rules == null ? null : (start?.tools ?? [])
        .filter(name => name && rules.some(rule => matchesToolRule(name, rule, allow))).map(name => tool(name));
      result.settings = settings && {
        sandboxEnabled: flag(settings.sandboxEnabled),
        strictAllowlist: flag(settings.strictAllowlist),
        allowedDomains: domains(settings.allowedDomains),
        permissionMode: choice(settings.permissionMode, claudePermissionModes),
        allowedTools: matchedTools(settings.allowedTools, true),
        deniedTools: matchedTools(settings.deniedTools),
        askedTools: matchedTools(settings.askedTools),
      };
      result.start = start && {
        type: "system",
        subtype: "init",
        permissionMode: choice(start.permissionMode, claudePermissionModes),
        tools: tools(start.tools),
        mcp_servers: start.mcp_servers?.map(entry => ({
          name: server(entry.name),
          status: choice(entry.status, ["connected", "needs-auth", "failed", "pending", "disabled"]) ?? "unavailable",
        })) ?? null,
      };
    }
    if (engine === "codex") {
      result.settings = settings && {
        appsFeature: flag(settings.appsFeature),
        appsConfigured: flag(settings.appsConfigured),
        disabledMcpServers: settings.disabledMcpServers?.map(server) ?? null,
        sandboxMode: choice(settings.sandboxMode, ["read-only", "workspace-write", "danger-full-access"]),
        networkAccess: flag(settings.networkAccess),
      };
      result.start = start && {
        type: "world_state", full: flag(start.full), currentTurn: flag(start.currentTurn), tools: tools(start.tools),
      };
      result.nestedTools = tools(nestedTools);
      result.mcp = mcp && {
        complete: flag(mcp.complete),
        servers: mcp.servers.map(entry => {
          const origin = entry.channelDomain ? domain(entry.channelDomain) : null;
          return {
            name: server(entry.name),
            status: choice(entry.status, codexStatuses),
            channelDomain: origin,
            tools: entry.tools?.map(name => tool(name, entry.name ?? "", entry.channelDomain ?? "")) ?? null,
          };
        }),
      };
      result.apps = apps && {
        complete: flag(apps.complete),
        apps: apps.apps.map(entry => ({
          name: app(entry.name),
          enabled: flag(entry.enabled),
          accessible: flag(entry.accessible),
          ...(entry.restrictions && { restrictions: {
            disabled: flag(entry.restrictions.disabled),
            openWorldDisabled: flag(entry.restrictions.openWorldDisabled),
            destructiveDisabled: flag(entry.restrictions.destructiveDisabled),
            defaultToolsDisabled: flag(entry.restrictions.defaultToolsDisabled),
            someToolsEnabled: flag(entry.restrictions.someToolsEnabled),
            someToolsDisabled: flag(entry.restrictions.someToolsDisabled),
            unknown: flag(entry.restrictions.unknown),
          } }),
        })),
      };
      result.errors = (errors ?? []).map(error => probeError.test(error) ? error : "ошибка сбора метаданных Codex");
    }
    return result;
  };
  const version = value => /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(value) ? value : null;
  return {
    capturedAt: new Date(evidence.capturedAt).toISOString(),
    versions: { claude: version(evidence.versions.claude), codex: version(evidence.versions.codex) },
    bridges: evidence.bridges?.map(({ service, port }) => ({
      service: service === "whatsapp-mcp-bridge" ? service : toolService(service) ?? "bridge",
      port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null,
    })) ?? null,
    current: Object.fromEntries(roles.map(role => [role, observation(evidence.current[role])])),
    owners: { claude: observation(evidence.owners.claude), codex: observation(evidence.owners.codex) },
    u10: Object.fromEntries(roles.map(role => [role, choice(evidence.u10[role], ["claude", "codex"])])),
  };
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

function publicSnapshot(evidence, report) {
  const snapshot = redactObservations(evidence);
  if (render(summarize(snapshot)) !== report) {
    throw new Error("Redaction changed the report. Public observations were not written.");
  }
  // Keep the generated fixture readable and small enough for the review diff.
  return JSON.stringify(snapshot, null, 1) + "\n";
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
  input: { type: "string" }, output: { type: "string" }, replay: { type: "string" }, redact: { type: "string" },
  "codex-timeout-ms": { type: "string" }, evidence: { type: "string" },
} });
if ((values.replay || values.redact) && Object.keys(values).length === 1) {
  const saved = readJson(values.replay ?? values.redact);
  const report = render(summarize(saved));
  process.stdout.write(values.redact ? publicSnapshot(saved, report) : report);
} else if (values.input && values.output && !values.replay && !values.redact) {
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
  const report = render(summarize(evidence));
  fs.writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  if (!values.evidence) console.error("Private observations: " + evidenceFile);
  const snapshot = publicSnapshot(evidence, report);
  fs.mkdirSync(values.output, { recursive: true });
  fs.writeFileSync(path.join(values.output, "startup.json"), snapshot);
  fs.writeFileSync(path.join(values.output, "results.md"), report);
  process.stdout.write(report);
} else {
  console.error("Usage: node scripts/wall-channels-probe.mjs --input <host-input.json> --output <directory> [--codex-timeout-ms <milliseconds>] [--evidence <private-observations.json>] | --replay <observations.json> | --redact <private-observations.json>");
  process.exitCode = 2;
}

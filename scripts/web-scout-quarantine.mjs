// Quarantined web-scout launch helpers and lightweight CLI invocation specs for agent-launch.mjs.
import { reviewEnvironment } from "./model-environment.mjs";
import { resolveAgyModel } from "./runtime.mjs";

const CLAUDE_BASH_TIMEOUT_MS = "6900000";

export const QUARANTINE_BUILTIN_TOOLS = Object.freeze(["WebSearch", "WebFetch"]);
export const QUARANTINE_ENV_ALLOWLIST = Object.freeze([
  "PATH", "HOME", "USER", "LOGNAME",
  "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "CLAUDE_CONFIG_DIR",
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN",
  "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
]);

function claudeEnvironment(route, source = process.env) {
  const env = { ...source };
  delete env.MONO_ATTEMPT;
  if (route?.credentialEnv || route?.provider?.endpoint) {
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]) delete env[key];
    const credential = route.credentialEnv ? { [route.credentialEnv]: source[route.credentialEnv] } : {};
    Object.assign(env, reviewEnvironment({ engine: "claude", provider: { id: "anthropic", endpoint: null }, ...route }, credential));
  }
  env.BASH_MAX_TIMEOUT_MS ??= CLAUDE_BASH_TIMEOUT_MS;
  env.BASH_DEFAULT_TIMEOUT_MS ??= env.BASH_MAX_TIMEOUT_MS;
  return env;
}

export function quarantineEnvironment(route, source = process.env, { tmpDir } = {}) {
  const base = claudeEnvironment(route, source);
  const env = { DISABLE_AUTOUPDATER: "1" };
  for (const key of QUARANTINE_ENV_ALLOWLIST) {
    const value = base?.[key];
    if (typeof value === "string" && value !== "") env[key] = value;
  }
  if (tmpDir) Object.assign(env, { TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir });
  return env;
}

export function buildPublicMcpConfig(source = process.env) {
  const exaKey = typeof source?.EXA_API_KEY === "string" ? source.EXA_API_KEY.trim() : "";
  const githitsToken = typeof source?.GITHITS_API_TOKEN === "string" ? source.GITHITS_API_TOKEN.trim() : "";
  const exaTools = exaKey
    ? "web_search_exa,web_fetch_exa,web_search_advanced_exa,agent_tools"
    : "web_search_exa,web_fetch_exa,web_search_advanced_exa";
  const mcpServers = {
    exa: {
      type: "http",
      url: `https://mcp.exa.ai/mcp?tools=${exaTools}`,
      ...(exaKey ? { headers: { "x-api-key": exaKey } } : {}),
    },
    deepwiki: { type: "http", url: "https://mcp.deepwiki.com/mcp" },
    grep: { type: "http", url: "https://mcp.grep.app" },
    context7: { type: "http", url: "https://mcp.context7.com/mcp" },
  };
  if (githitsToken) {
    mcpServers.githits = {
      type: "http",
      url: "https://mcp.githits.com",
      headers: { Authorization: `Bearer ${githitsToken}` },
    };
  }
  return { mcpServers };
}

export function validateQuarantineInit(event, allowedServers) {
  if (event?.type !== "system" || event.subtype !== "init") {
    return { ok: false, reason: "карантин web-scout: получено неверное событие инициализации" };
  }
  const servers = allowedServers instanceof Set ? allowedServers : new Set(allowedServers ?? []);
  if (!Array.isArray(event.tools) || !Array.isArray(event.mcp_servers)) {
    return { ok: false, reason: "карантин web-scout: в system.init отсутствуют списки tools или mcp_servers" };
  }
  const unexpectedServers = [];
  const seenServers = new Map();
  for (const entry of event.mcp_servers) {
    const name = typeof entry === "string" ? entry : entry?.name;
    const status = typeof entry === "object" && entry !== null && typeof entry.status === "string" ? entry.status : "unknown";
    if (typeof name !== "string" || !name || !servers.has(name)) {
      unexpectedServers.push(typeof name === "string" && name ? name : "<invalid>");
      continue;
    }
    seenServers.set(name, status);
  }
  const unexpectedTools = [];
  for (const tool of event.tools) {
    if (typeof tool !== "string" || !tool) { unexpectedTools.push("<invalid>"); continue; }
    if (QUARANTINE_BUILTIN_TOOLS.includes(tool)) continue;
    const match = /^mcp__([a-z0-9]+)__(.+)$/u.exec(tool);
    if (match && servers.has(match[1]) && match[2].length > 0) continue;
    unexpectedTools.push(tool);
  }
  if (unexpectedTools.length || unexpectedServers.length) {
    const parts = [];
    if (unexpectedTools.length) parts.push(`инструменты вне белого списка: ${unexpectedTools.join(", ")}`);
    if (unexpectedServers.length) parts.push(`MCP-серверы вне белого списка: ${unexpectedServers.join(", ")}`);
    return { ok: false, reason: `карантин web-scout остановлен: ${parts.join("; ")}`, unexpectedTools, unexpectedServers };
  }
  const unavailableMcp = [];
  for (const name of servers) {
    const status = seenServers.get(name) ?? "missing";
    if (status !== "connected") unavailableMcp.push({ name, status });
  }
  return {
    ok: true,
    tools: [...event.tools],
    mcpServers: [...servers].map(name => ({ name, status: seenServers.get(name) ?? "missing" })),
    unavailableMcp,
  };
}

function claudeInvocation(entry, { reportsDir, prompt, resume, quarantine } = {}) {
  const args = [
    "--print", "--verbose", "--output-format", "stream-json", "--input-format", "text",
    resume && !quarantine ? "--resume" : "--session-id", entry.thread_id,
    "--model", entry.model_launch.model_parameter,
    "--effort", entry.model_launch.effort_parameter,
    "--dangerously-skip-permissions",
  ];
  if (quarantine) {
    args.push(
      "--tools", QUARANTINE_BUILTIN_TOOLS.join(","),
      "--strict-mcp-config", "--mcp-config", quarantine.mcpConfigPath,
      "--setting-sources", "",
      "--disable-slash-commands",
      "--no-session-persistence",
    );
    return { command: "claude", args, stdin: prompt };
  }
  if (entry.packRoot) args.push("--plugin-dir", entry.packRoot);
  if (reportsDir && reportsDir !== entry.worktree) args.push("--add-dir", reportsDir);
  return { command: "claude", args, stdin: prompt };
}

function codexEnvironment(route, source = process.env) {
  const env = { ...source };
  delete env.MONO_ATTEMPT;
  delete env.MONO_CODEX_PROBE_BIN;
  if (route?.credentialEnv || route?.provider?.endpoint) {
    for (const key of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY"]) delete env[key];
    const credential = route.credentialEnv ? { [route.credentialEnv]: source[route.credentialEnv] } : {};
    Object.assign(env, reviewEnvironment(route, credential));
  }
  return env;
}

function agyEnvironment(_route, source = process.env) {
  const env = { ...source };
  delete env.MONO_ATTEMPT;
  delete env.MONO_AGY_PROBE_BIN;
  return env;
}

function agyInvocation(entry, { reportsDir, prompt, resume } = {}) {
  const { cliModel, cliEffort } = resolveAgyModel(
    entry.model_launch.model_parameter,
    entry.model_launch.effort_parameter,
  );
  const args = ["--print", prompt, "--output-format", "stream-json"];
  if (cliModel) args.push("--model", cliModel);
  if (cliEffort) args.push("--effort", cliEffort);
  args.push("--dangerously-skip-permissions", "--no-server");
  if (reportsDir && reportsDir !== entry.worktree) args.push("--add-dir", reportsDir);
  const threadId = resume && entry.thread_id;
  if (threadId) args.push("--conversation", threadId);
  return { command: "agy", args };
}

export const cliProgramSpecs = Object.freeze({
  claude: Object.freeze({
    environment: claudeEnvironment,
    quarantineEnvironment,
    invocation: claudeInvocation,
    startIdentity: event =>
      event?.type === "system" && event.subtype === "init" && typeof event.session_id === "string" && event.session_id
        ? { thread_id: event.session_id, ...(typeof event.model === "string" && event.model ? { model: event.model } : {}) }
        : null,
  }),
  codex: Object.freeze({
    environment: codexEnvironment,
    startIdentity: event =>
      event?.type === "thread.started" && typeof event.thread_id === "string" && event.thread_id
        ? { thread_id: event.thread_id }
        : null,
  }),
  antigravity: Object.freeze({
    environment: agyEnvironment,
    invocation: agyInvocation,
    startIdentity: event =>
      event?.event === "init" && typeof event.conversation_id === "string" && event.conversation_id
        ? { thread_id: event.conversation_id, ...(typeof event.init?.model === "string" && event.init.model ? { model: event.init.model } : {}) }
        : null,
  }),
});

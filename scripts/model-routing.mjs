import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { modelChoiceRole, packDefaults, resolveAliases, roleRoute } from "./settings.mjs";
import {
  layPersonalRoles,
  modelFamily,
  resolveAgyModel,
  resolveRole,
  resolveWorkerRole,
  REVIEW_ROUND_ROLES,
  workerTransportConflict,
  workerTransportName,
} from "./runtime.mjs";
import { attemptPersonalRoles } from "./model-profiles.mjs";
import { modelMismatch } from "./login-preflight.mjs";

export { resolveAgyModel };

const AGENT_ENGINES = ["claude", "codex", "antigravity"];
const ENGINE_LABELS = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" };
const ENGINE_BINS = { claude: "claude", codex: "codex", antigravity: "agy" };
const HOST_ENGINES = { "claude-code": "claude", codex: "codex", antigravity: "antigravity" };
const NATIVE_PROVIDERS = { claude: "anthropic", codex: "openai", antigravity: "google" };
const ENGINE_CHOICE_FIELDS = ["engine", "transport", "model", "provider"];

function normalizeEngine(raw) {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "claude" || value.startsWith("claude-")) return "claude";
  if (value === "codex" || value.startsWith("codex-") || value === "gpt") return "codex";
  if (value === "antigravity" || value.startsWith("antigravity-") || value === "agy" || value.startsWith("agy-")) return "antigravity";
  return null;
}

function detectAvailableEngines(env = process.env) {
  const rawPath = env?.PATH ? String(env.PATH) : "";
  if (!rawPath) return [];
  const dirs = rawPath.split(path.delimiter).map(dir => path.resolve(dir || "."));
  const hasBin = bin => dirs.some(dir => {
    const file = path.join(dir, bin);
    try { return fs.statSync(file).isFile() && (fs.accessSync(file, fs.constants.X_OK), true); } catch { return false; }
  });
  return AGENT_ENGINES.filter(engine => hasBin(ENGINE_BINS[engine]));
}

export function parseAvailable(value, env = process.env) {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim(), lower = trimmed.toLowerCase();
    if (!trimmed || lower === "none") return { engines: [], targets: {}, unknown: [] };
    if (lower === "path") {
      const engines = detectAvailableEngines(env);
      return { engines, targets: Object.fromEntries(engines.map(engine => [engine, engine])), unknown: [] };
    }
    value = trimmed.split(/[,\s]+/u).filter(Boolean);
  }
  if (!Array.isArray(value)) throw new Error("available engines must be a string or list");
  const targets = {}, unknown = [];
  for (const raw of value) {
    const token = typeof raw === "string" ? raw.trim() : "";
    if (!token) continue;
    const engine = normalizeEngine(token);
    if (!engine) unknown.push(token);
    else if (token === engine || !Object.hasOwn(targets, engine)) targets[engine] = token;
  }
  const engines = AGENT_ENGINES.filter(engine => Object.hasOwn(targets, engine));
  if (unknown.length && !engines.length) {
    throw new Error(`неизвестный агент в --available: ${unknown.join(", ")} (поддерживаются claude, codex, antigravity)`);
  }
  return { engines, targets, unknown };
}

export function unknownAvailableWarning(available) {
  return available?.unknown?.length
    ? `неизвестные программы в --available пропущены: ${available.unknown.join(", ")}`
    : null;
}

export function oneAgentNotice(available) {
  if (available?.engines.length !== 1) return null;
  const only = available.engines[0], label = ENGINE_LABELS[only] ?? only;
  const extra = only === "claude" ? "" : "; веб-разведка в исследовании недоступна без Claude";
  return `Работаем с одним агентом (${label}): все роли и проверка кода идут в ${label} отдельной сессией с пометкой «одна семья»${extra}.`;
}

const hasEngineChoice = entry => Boolean(entry && typeof entry === "object" && ENGINE_CHOICE_FIELDS.some(field => entry[field] !== undefined));

// Single place where a pack-default role adapts to connected agents; explicit human choices are never substituted.
export function adaptRouteForAvailable(route, { role, host = "claude-code", config = {}, profile = null, available = null, packRoot } = {}) {
  if (!available) return { route, adapted: false, target: route.engine, explicitEffort: undefined };
  const { engines, targets } = available;
  const defaults = packDefaults(packRoot).models;
  const policyRole = role === "worker-claude" ? "worker-default" : role === "second-voice-alt" ? "second-voice" : role;
  const profileEntry = profile?.roles?.[role] ?? (policyRole !== role ? profile?.roles?.[policyRole] : undefined);
  const baseProductRole = modelChoiceRole(defaults, config?.models?.roles, policyRole, route.engine);
  const productRole = hasEngineChoice(config?.models?.roles?.[policyRole]) ? policyRole : baseProductRole;
  const productEntry = config?.models?.roles?.[productRole];
  const explicitEffort = profileEntry?.effort ?? productEntry?.effort;
  if (engines.includes(route.engine)) return { route, adapted: false, target: targets[route.engine] ?? route.engine, explicitEffort };
  const source = hasEngineChoice(profileEntry) ? "profile" : hasEngineChoice(productEntry) ? "product" : null;
  const chosenName = ENGINE_LABELS[route.engine] ?? route.engine;
  if (source) {
    const connected = engines.length ? ` (подключены: ${engines.map(e => ENGINE_LABELS[e] ?? e).join(", ")})` : " (ни один агент не подключён)";
    const fix = source === "profile"
      ? `подключите ${chosenName} или уберите выбор в личном профиле (model-profiles.mjs unset --role ${policyRole})`
      : `подключите ${chosenName} или измените/уберите models.roles.${productRole} в .agents/mono.config.json`;
    throw new Error(`${role}: выбран ${chosenName}, но он не подключён${connected}. Чтобы исправить: ${fix}`);
  }
  if (!engines.length) throw new Error(`${role}: ни один агент (Claude Code, Codex, Antigravity) не подключён. Подключите хотя бы одного агента и повторите запуск`);
  const fallbackEngine = [...new Set([HOST_ENGINES[host], ...AGENT_ENGINES].filter(Boolean))].find(engine => engines.includes(engine));
  const fallbackFamily = Object.keys(defaults.families).find(name => defaults.families[name] === fallbackEngine);
  const spec = fallbackFamily ? defaults.roles[policyRole]?.[fallbackFamily] : null;
  if (!spec) throw new Error(`${role}: нет штатной модели для ${ENGINE_LABELS[fallbackEngine] ?? fallbackEngine}; подключите ${chosenName}`);
  const fallbackRole = modelChoiceRole(defaults, config?.models?.roles, policyRole, fallbackEngine);
  const fallbackOverride = fallbackRole !== policyRole ? config?.models?.roles?.[fallbackRole] : undefined;
  const resolvedFallback = fallbackOverride
    ? resolveAliases({ models: { roles: { [fallbackRole]: fallbackOverride } } }, packRoot).config.models.roles[fallbackRole]
    : undefined;
  const adaptedRoute = {
    engine: fallbackEngine,
    model: resolvedFallback?.model ?? spec.model,
    effort: explicitEffort ?? fallbackOverride?.effort ?? spec.effort,
    provider: { id: NATIVE_PROVIDERS[fallbackEngine], endpoint: null },
    credentialEnv: null,
  };
  const mismatch = modelMismatch(role, adaptedRoute);
  if (mismatch) throw new Error(mismatch);
  return { route: adaptedRoute, adapted: true, target: targets[fallbackEngine] ?? fallbackEngine, explicitEffort: explicitEffort ?? fallbackOverride?.effort };
}

export const WORKER_ROLE_MAP = Object.freeze({
  "codex-cli": Object.freeze({
    transport: "codex-cli",
    workerRoles: Object.freeze(["worker-default", "worker-complex"]),
    complexRole: "worker-complex",
    linearWrites: true,
    correlatesReports: true,
  }),
  "claude-cli": Object.freeze({
    transport: "claude-cli",
    workerRoles: Object.freeze(["worker-claude", "worker-complex"]),
    complexRole: "worker-complex",
    linearWrites: true,
    correlatesReports: true,
  }),
  "agy-cli": Object.freeze({
    transport: "agy-cli",
    workerRoles: Object.freeze(["worker-default", "worker-complex"]),
    complexRole: "worker-complex",
    linearWrites: true,
    correlatesReports: true,
  }),
});

export function workerRoleSpec(transport) {
  return Object.hasOwn(WORKER_ROLE_MAP, transport) ? WORKER_ROLE_MAP[transport] : null;
}

// A chosen engine, model and effort as the Workbench names them. Its targets carry the engine names,
// latest family aliases omit `model` so spawn_agent never receives them literally, and Antigravity
// strips any embedded effort suffix.
export function sessionModel(engine, model, effort) {
  if (engine !== "antigravity") {
    return model === "gpt-latest" ? { target: engine, effort } : { target: engine, model, effort };
  }
  const resolved = resolveAgyModel(model, effort);
  return resolved.cliModel === null
    ? { target: engine, effort: resolved.effort }
    : { target: engine, model: resolved.baseModel, effort: resolved.effort };
}

// `gemini-4-neon-low` without its own effort field means low, not the role's default.
export function namedModelEffort(route, explicitEffort) {
  return route?.engine === "antigravity" && explicitEffort === undefined
    ? sessionModel(route.engine, route.model).effort : null;
}

// Single route selector for quarantined web-scout, shared by agent-launch and settings-show (including --to).
export function resolveWebScoutRoute(config, profileSources = {}, { packRoot } = {}) {
  const defaults = packDefaults(packRoot).models;
  const webDefault = defaults.roles.scout.web ?? defaults.roles.scout.claude;
  const override = config?.models?.roles?.scout ?? {};
  const configured = roleRoute("scout", config, { host: "claude-code", packRoot });
  const family = modelFamily(configured, packRoot);
  if (configured.engine === "claude" && family === "claude") {
    const alias = typeof override.model === "string" && Object.hasOwn(defaults.aliases, override.model) ? override.model : null;
    const explicitModel = profileSources.model === "pack" ? false : override.model !== undefined && alias === null;
    const route = explicitModel
      ? configured
      : { ...configured, model: webDefault.model, effort: override.effort !== undefined ? configured.effort : webDefault.effort };
    const sources = {
      engine: profileSources.engine ?? (override.engine !== undefined || override.transport !== undefined || alias !== null ? "product" : "pack"),
      model: explicitModel ? (profileSources.model ?? "product") : "pack",
      effort: override.effort !== undefined ? (profileSources.effort ?? "product") : "pack",
      provider: override.provider !== undefined ? (profileSources.provider ?? "product") : "pack",
    };
    const values = {
      family: override.transport ?? override.engine ?? alias ?? null,
      model: explicitModel ? override.model : alias,
      effort: override.effort ?? null,
      provider: override.provider ?? null,
    };
    return { route, sources, standard: webDefault.model, alias, values, modelFallback: null };
  }
  const fallbackBase = roleRoute("scout", {}, { host: "claude-code", packRoot });
  const requestedEffort = override.effort
    ?? (configured.engine === "antigravity" || family === "antigravity"
      ? resolveAgyModel(configured.model).effort : null);
  return {
    route: { ...fallbackBase, model: webDefault.model, effort: webDefault.effort },
    sources: { engine: "pack", model: "pack", effort: "pack", provider: "pack" },
    standard: webDefault.model,
    alias: null,
    values: { family: null, model: null, effort: null, provider: null },
    modelFallback: {
      requestedModel: configured.model,
      ...(requestedEffort ? { requestedEffort } : {}),
      reason: "карантин web-scout работает только в Claude",
    },
  };
}

export const sessionName = text => [...text].slice(0, 64).join("").trim();

export function selectWorkerAttempt(config, requestedRole, { allowPinnedConflict = false, personalWorker = false, transport = null, ...options } = {}) {
  const conflict = !allowPinnedConflict && workerTransportConflict(config, requestedRole, { ...options, transport });
  if (conflict) throw new Error(conflict + ". Чтобы продолжить, исправь настройки исполнителя.");
  const spec = workerRoleSpec(workerTransportName(config, requestedRole, { ...options, transport }));
  const ordinary = requestedRole === undefined || (personalWorker && requestedRole !== spec?.complexRole);
  const role = ordinary ? spec?.workerRoles[0] : requestedRole;
  if (!spec?.workerRoles.includes(role)) throw new Error("unsupported managed worker role/transport on BASE");
  return { transport: spec, role };
}

// What a worker or review role resolves to, for the profile's answer and settings-show.
export function workerLaunch(settings, role, active, packRoot) {
  const personalRoles = attemptPersonalRoles(role, active) ?? {};
  const { config, sources, ...options } = layPersonalRoles(settings, personalRoles, packRoot);
  const attempt = selectWorkerAttempt(config, role === "worker-complex" ? role : undefined, { ...options, packRoot });
  const routes = {
    [attempt.role]: resolveWorkerRole(attempt.role, config, attempt.transport.transport, { packRoot }),
    ...Object.fromEntries(REVIEW_ROUND_ROLES.map(name => [name, resolveRole(name, config, { packRoot })])),
  };
  for (const [name, chosen] of Object.entries(routes)) {
    const policyRole = name === "worker-claude" ? "worker-default" : name;
    const mismatch = Object.hasOwn(personalRoles, policyRole) && modelMismatch(policyRole, chosen);
    if (mismatch) throw new Error(mismatch);
  }
  return { config, sources: sources[role] ?? {}, route: REVIEW_ROUND_ROLES.includes(role) ? routes[role] : routes[attempt.role] };
}

export function deliveryCapability(name) {
  const spec = workerRoleSpec(name);
  if (!spec) return { ok: false, reason: `${name} has no supported delivery model family` };
  if (spec.linearWrites !== true) return { ok: false, reason: `${name} delivery workers have no Linear MCP to write and read back their own comments and statuses` };
  return { ok: true };
}

export function deliveryReadiness(name) {
  return deliveryCapability(name);
}

// The file where Codex keeps a chat; null when there is not exactly one.
export function codexRollout(session) {
  const dir = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry =>
    entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(`-${session}.jsonl`)) : [];
  return files.length === 1 ? path.join(files[0].parentPath, files[0].name) : null;
}

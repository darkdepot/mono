import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { packDefaults, roleRoute } from "./settings.mjs";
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

export const AGENT_ENGINES = Object.freeze(["claude", "codex", "antigravity"]);
const ENGINE_LABELS = Object.freeze({ claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" });
const ENGINE_BINS = Object.freeze({ claude: "claude", codex: "codex", antigravity: "agy" });
const HOST_ENGINES = Object.freeze({ "claude-code": "claude", codex: "codex", antigravity: "antigravity" });
const NATIVE_PROVIDERS = Object.freeze({ claude: "anthropic", codex: "openai", antigravity: "google" });
const ENGINE_CHOICE_FIELDS = Object.freeze(["engine", "transport", "model", "provider"]);

function defaultIsExecutableFile(candidate) {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function normalizeAvailableEngine(raw) {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  if (value === "claude" || value.startsWith("claude-")) return "claude";
  if (value === "codex" || value.startsWith("codex-") || value === "gpt") return "codex";
  if (value === "antigravity" || value.startsWith("antigravity-") || value === "agy" || value.startsWith("agy-")) return "antigravity";
  return null;
}

export function detectAvailableEngines(env = process.env, { cwd = process.cwd(), isExecutable = defaultIsExecutableFile } = {}) {
  const rawPath = env != null && Object.hasOwn(env, "PATH") && env.PATH !== undefined ? String(env.PATH) : "";
  if (!rawPath) return [];
  const dirs = rawPath.split(path.delimiter).map(dir => (dir ? path.resolve(cwd, dir) : path.resolve(cwd)));
  return AGENT_ENGINES.filter(engine => dirs.some(dir => isExecutable(path.join(dir, ENGINE_BINS[engine]))));
}

export function parseAvailableEngines(value, options = {}) {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) {
    const set = new Set(value.map(normalizeAvailableEngine).filter(Boolean));
    return AGENT_ENGINES.filter(engine => set.has(engine));
  }
  if (typeof value !== "string") throw new Error("available engines must be a string or list");
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "none") return [];
  if (trimmed.toLowerCase() === "auto" || trimmed.toLowerCase() === "path") return detectAvailableEngines(options.env, options);
  const set = new Set(trimmed.split(/[,\s]+/u).map(normalizeAvailableEngine).filter(Boolean));
  return AGENT_ENGINES.filter(engine => set.has(engine));
}

export function oneAgentNotice(available) {
  if (!Array.isArray(available) || available.length !== 1) return null;
  const [only] = available;
  const label = ENGINE_LABELS[only] ?? only;
  const extra = only === "claude" ? "" : "; веб-разведка в исследовании недоступна без Claude";
  return `Работаем с одним агентом (${label}): все роли и проверка кода идут в ${label} отдельной сессией с пометкой «одна семья»${extra}.`;
}

const hasEngineChoice = entry => entry && typeof entry === "object" && ENGINE_CHOICE_FIELDS.some(field => entry[field] !== undefined);

export function explicitEngineChoice(role, config = {}, profile = null) {
  const policyRole = role === "worker-claude" ? "worker-default" : role === "second-voice-alt" ? "second-voice" : role;
  const profileEntry = profile?.roles?.[role] ?? (policyRole !== role ? profile?.roles?.[policyRole] : undefined);
  const productEntry = config?.models?.roles?.[policyRole] ?? (policyRole !== role ? config?.models?.roles?.[role] : undefined);
  const explicitEffort = profileEntry?.effort ?? productEntry?.effort;
  if (hasEngineChoice(profileEntry)) return { explicit: true, source: "profile", policyRole, explicitEffort };
  if (hasEngineChoice(productEntry)) return { explicit: true, source: "product", policyRole, explicitEffort };
  if (role === "worker-claude" && hasEngineChoice(config?.models?.roles?.["worker-claude"])) {
    return { explicit: true, source: "product", policyRole: "worker-claude", explicitEffort: explicitEffort ?? config.models.roles["worker-claude"].effort };
  }
  return { explicit: false, source: null, policyRole, explicitEffort };
}

// Single place where a pack-default role adapts to the connected agents; explicit human choices are never substituted.
export function adaptRouteForAvailable(route, { role, host = "claude-code", config = {}, profile = null, available, packRoot } = {}) {
  const engines = parseAvailableEngines(available);
  if (engines === null) return { route, adapted: false, engines: null, explicitEffort: undefined };
  const choice = explicitEngineChoice(role, config, profile);
  if (engines.includes(route.engine)) return { route, adapted: false, engines, explicitEffort: choice.explicitEffort };
  const chosenName = ENGINE_LABELS[route.engine] ?? route.engine;
  const connected = engines.length
    ? ` (подключены: ${engines.map(engine => ENGINE_LABELS[engine] ?? engine).join(", ")})`
    : " (ни один агент не подключён)";
  if (choice.explicit) {
    const fix = choice.source === "profile"
      ? `подключите ${chosenName} или уберите выбор в личном профиле (model-profiles.mjs unset --role ${choice.policyRole})`
      : `подключите ${chosenName} или измените/уберите models.roles.${choice.policyRole} в .agents/mono.config.json`;
    throw new Error(`${role}: выбран ${chosenName}, но он не подключён${connected}. Чтобы исправить: ${fix}`);
  }
  if (!engines.length) {
    throw new Error(`${role}: ни один агент (Claude Code, Codex, Antigravity) не подключён. Подключите хотя бы одного агента и повторите запуск`);
  }
  const hostEngine = HOST_ENGINES[host] ?? null;
  const order = [...new Set([hostEngine, ...AGENT_ENGINES].filter(Boolean))];
  const fallbackEngine = order.find(engine => engines.includes(engine));
  const defaults = packDefaults(packRoot).models;
  const fallbackFamily = Object.keys(defaults.families).find(name => defaults.families[name] === fallbackEngine);
  const spec = fallbackFamily ? defaults.roles[choice.policyRole]?.[fallbackFamily] : null;
  if (!spec) {
    throw new Error(`${role}: нет штатной модели для ${ENGINE_LABELS[fallbackEngine] ?? fallbackEngine}; подключите ${chosenName}`);
  }
  return {
    route: {
      engine: fallbackEngine,
      model: spec.model,
      effort: choice.explicitEffort ?? spec.effort,
      provider: { id: NATIVE_PROVIDERS[fallbackEngine], endpoint: null },
      credentialEnv: null,
    },
    adapted: true,
    engines,
    explicitEffort: choice.explicitEffort,
  };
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

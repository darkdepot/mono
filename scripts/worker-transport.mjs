import { codexCli } from "./transports/codex-cli.mjs";
import { claudeCli } from "./transports/claude-cli.mjs";
import { agyCli, resolveAgyModel } from "./transports/agy-cli.mjs";
import { readJsonLines } from "./transports/journal.mjs";
import { packDefaults, roleRoute, TRANSPORT_ENGINES } from "./settings.mjs";
import { layPersonalRoles, modelFamily, resolveRole, resolveWorkerRole, REVIEW_ROUND_ROLES, workerTransportConflict, workerTransportName } from "./runtime.mjs";
import { attemptPersonalRoles } from "./model-profiles.mjs";
import { modelMismatch } from "./login-preflight.mjs";

// Consumers use capabilities; journal events and CLI options belong to implementations.
export const workerTransports = Object.freeze({ "codex-cli": codexCli, "claude-cli": claudeCli, "agy-cli": agyCli });

export function workerTransport(transport) {
  return Object.hasOwn(workerTransports, transport) ? workerTransports[transport] : null;
}

export function sameStart(a, b) {
  return typeof a === "string" && typeof b === "string" &&
    a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
}
// An intentional stop recorded by stop.mjs.
export function isStopRequested(entry) {
  const mark = entry?.stopRequested;
  if (
    !mark ||
    typeof mark !== "object" ||
    Array.isArray(mark) ||
    typeof mark.at !== "string" ||
    !mark.at.trim()
  ) {
    return false;
  }
  if (mark.pid != null && entry?.pid != null && mark.pid !== entry.pid) return false;
  if (mark.bootUuid != null && entry?.bootUuid != null && mark.bootUuid !== entry.bootUuid) return false;
  if (
    Number.isFinite(mark.procStartEpoch) &&
    Number.isFinite(entry?.procStartEpoch) &&
    Math.abs(mark.procStartEpoch - entry.procStartEpoch) > 1
  ) {
    return false;
  }
  if (mark.procStart != null && entry?.procStart != null && !sameStart(mark.procStart, entry.procStart)) {
    return false;
  }
  return true;
}

// MONO-1215: a visible attempt is a Linear Workbench session, not a process of this machine: its entry has no pid and
// no thread_id. It is live until stop.mjs marks it. null means an ordinary background attempt.
export function visibleState(entry) {
  if (entry?.visible !== true) return null;
  return isStopRequested(entry) ? "stopped" : "live";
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
// The ready parameters of the Workbench spawn_agent tool. The orchestrator calls it; scripts never do.
export function spawnAgentParams(entry, { title, timing }) {
  const heading = `${entry.issue} · ${title}`;
  return { relation: "child", worktree: "shared", name: sessionName(heading), ...sessionModel(TRANSPORT_ENGINES[entry.transport], entry.model, entry.effort),
    task: [`Владелец просит: назови эту сессию «${heading}» инструментом \`rename_session\`.`,
      `Затем прочитай задание целиком и выполни его: ${entry.dispatchFile}`,
      `Рабочая папка задачи: ${entry.worktree}. Работай только в ней, по абсолютным путям: сессия открыта в другой папке.`,
      "Правила `mono:delivery` из задания важнее общих правил Workbench о ветках, PR и отчётах.",
      timing].join("\n\n") };
}

// `personalWorker`: the personal profile chose the family, so an ordinary role becomes the new transport's own.
export function selectWorkerAttempt(config, requestedRole, { allowPinnedConflict = false, personalWorker = false, ...options } = {}) {
  const conflict = !allowPinnedConflict && workerTransportConflict(config, requestedRole, options);
  if (conflict) throw new Error(conflict + ". Чтобы продолжить, исправь настройки исполнителя.");
  const transport = workerTransport(workerTransportName(config, requestedRole, options));
  const ordinary = requestedRole === undefined || (personalWorker && requestedRole !== transport?.complexRole);
  const role = ordinary ? transport?.workerRoles[0] : requestedRole;
  if (!transport?.workerRoles.includes(role)) throw new Error("unsupported managed worker role/transport on BASE");
  return { transport, role };
}

// What a new attempt of a worker or review role would run on, for the profile's answer and settings-show.
// `settings` comes from readSettings; the profile's part is laid over the whole config exactly as in dispatch.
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

export function workerLog(filename) {
  const parsed = readJsonLines(filename);
  const launch = parsed.events.find(({ value }) => value.type === "mono.launch")?.value;
  const name = launch?.model_launch?.case ?? "codex-cli";
  const transport = workerTransport(name);
  if (!transport) throw new Error(`unsupported worker journal transport: ${name}`);
  return { ...parsed, transport };
}

// MONO-572: what a transport the owner can select needs to deliver an Issue. Every managed worker transport declares
// linearWrites (its worker writes and reads back its own Issue records) and, when that depends on the host, a
// resolveLinearPath probe. Transports without a managed worker (claude-code-desktop, fallback) cannot be dispatched.
// The static answer is deterministic (config validation); the host answer probes this machine (settings check, choose).
export function deliveryCapability(name) {
  const transport = workerTransport(name);
  if (!transport) return { ok: false, reason: `${name} has no managed delivery worker; dispatch.mjs launches codex-cli, claude-cli or agy-cli` };
  if (transport.linearWrites !== true) return { ok: false, reason: `${name} delivery workers have no Linear MCP to write and read back their own comments and statuses` };
  return { ok: true };
}
export function deliveryReadiness(name) {
  return deliveryCapability(name);
}

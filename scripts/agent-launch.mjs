#!/usr/bin/env node
import { helperTiming } from './timing.mjs';
import { deliveryTiming } from './orchestrator/command-state.mjs';
import fs from 'node:fs';
import { decisionRoots, decisionScratch, protectedInput, protectedLocation, workerGrants } from './decision-storage.mjs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { checkSettingsModels } from './login-preflight.mjs';
import { CONFIG_FILE, CHOICES_FILE, packDefaults, readSettings, roleRoute } from './settings.mjs';
import { engineFamily, isMain, stderrInfraCause, streamFailureCause } from './runtime.mjs';
import { U1_CODEX_FEATURES } from './codex-gpt-rights-evidence.mjs';
import { CODEX_REVIEW_TOOL_OVERRIDES, seedCodexModelCache, writeCodexReviewCatalog } from './codex-review-tools.mjs';
import { codeScoutReads, codeScoutServer } from './scout-code-tools.mjs';
import { GPT_DEFERRED_REASON, gptQaModeRefusal } from './qa-recipe.mjs';
import { QA_LINEAR_TOOLS, qaPublicationPrompt } from './qa-publication.mjs';
import { SCOUT_LINEAR_READ_NAMES, isLinearServerName, linearToolSet, missingLinearTools, splitMcpTool } from './linear-tools.mjs';
import { readCodexMcpServers, requireCodexAppsDisabled, resolveLinearPath, restrictCodexMcp } from './transports/codex-linear.mjs';
import { hostKind, wbName, processBudget } from './workbench-host.mjs';
import { checkLaunch, after } from './workbench.mjs';
import { assertDirectLaunchAllowed } from './workbench-holders.mjs';

const packRoot = path.resolve(import.meta.dirname, '..');
const kinds = ['code', 'linear', 'web'];
const hosts = ['claude-code', 'codex'];
const shortClaudeModel = /^(sonnet|opus|haiku)$/u;
const SECOND_VOICE_TIMEOUT_MS = 600_000;

export function definitionParts(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/u.exec(text);
  if (!match) throw new Error('нет шапки определения');
  const lines = match[1].split(/\r?\n/u);
  const fields = new Map();
  for (const line of lines) {
    const entry = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]+(.+)$/u.exec(line);
    if (!entry) throw new Error('неверный формат шапки определения');
    const [, key, value] = entry;
    if (fields.has(key)) throw new Error('поле повторено: ' + key);
    fields.set(key, value.trim());
  }
  return { lines, fields, body: match[2] };
}

const MCP_SERVER_TOKEN = name => String(name).replace(/[^\w-]/gu, '_');
const LINEAR_URL_RE = /^https?:\/\/mcp\.linear\.app(?:\/|$)/iu;
const LINEAR_UUID_SERVER_RE = /^[a-f\d]{8}(?:[-_][a-f\d]{4}){3}[-_][a-f\d]{12}$/iu;
const GENERIC_MCP_TOOLS = new Set(['whoami', 'search_documentation']);

function safeRealpath(file) {
  try { return fs.realpathSync(file); }
  catch { return null; }
}

function safeReadJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

function normalizeLinearServer(value) {
  if (typeof value !== 'string') return null;
  let name = value.trim();
  if (!name) return null;
  if (name.startsWith('mcp__')) name = name.slice('mcp__'.length);
  if (name.endsWith('__')) name = name.slice(0, -2);
  name = MCP_SERVER_TOKEN(name);
  return /^[\w-]+$/u.test(name) ? name : null;
}

function pickLinearServer(servers) {
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return null;
  const entries = Object.entries(servers).filter(([, def]) => def && typeof def === 'object' && def.disabled !== true);
  const exact = entries.find(([name]) => name.toLowerCase() === 'linear');
  if (exact) return MCP_SERVER_TOKEN(exact[0]);
  const byUrl = entries.find(([, def]) => typeof def.url === 'string' && LINEAR_URL_RE.test(def.url));
  if (byUrl) return MCP_SERVER_TOKEN(byUrl[0]);
  const byName = entries.find(([name]) => isLinearServerName(name));
  if (byName) return MCP_SERVER_TOKEN(byName[0]);
  return null;
}

function detectPluginLinearServer(configDir) {
  const enabled = safeReadJson(path.join(configDir, 'settings.json'))?.enabledPlugins;
  const registry = safeReadJson(path.join(configDir, 'plugins/installed_plugins.json'))?.plugins;
  if (!enabled || !registry) return null;
  const candidates = [];
  for (const [id, on] of Object.entries(enabled)) {
    if (on !== true) continue;
    const row = (Array.isArray(registry[id]) ? registry[id] : []).find(entry => entry?.scope === 'user' && entry.installPath);
    if (!row?.installPath) continue;
    const manifest = safeReadJson(path.join(row.installPath, '.claude-plugin/plugin.json')) ?? {};
    const config = manifest.mcpServers ?? '.mcp.json';
    const plugin = id.split('@')[0];
    for (const source of Array.isArray(config) ? config : [config]) {
      const parsed = typeof source === 'string' ? safeReadJson(path.join(row.installPath, source)) : source;
      const servers = parsed?.mcpServers ?? parsed;
      if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;
      for (const [name, def] of Object.entries(servers)) {
        if (!def || typeof def !== 'object' || def.disabled === true) continue;
        candidates.push({ name, def, token: MCP_SERVER_TOKEN(`plugin_${plugin}_${name}`) });
      }
    }
  }
  const exact = candidates.find(item => item.name.toLowerCase() === 'linear');
  if (exact) return exact.token;
  const byUrl = candidates.find(item => typeof item.def.url === 'string' && LINEAR_URL_RE.test(item.def.url));
  if (byUrl) return byUrl.token;
  const byName = candidates.find(item => isLinearServerName(item.name));
  if (byName) return byName.token;
  return null;
}

export function detectClaudeLinearServer({ env = process.env, cwd = process.cwd(), configFile } = {}) {
  const home = env.HOME || os.homedir();
  const defaultDir = path.join(home, '.claude');
  const configDir = env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : defaultDir;
  const sameDefault = path.resolve(configDir) === path.resolve(defaultDir) ||
    (safeRealpath(configDir) !== null && safeRealpath(configDir) === safeRealpath(defaultDir));
  const settings = safeReadJson(sameDefault ? path.join(home, '.claude.json') : path.join(configDir, '.claude.json')) ?? {};

  const places = new Set();
  const addPlace = dir => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    places.add(resolved);
    const real = safeRealpath(resolved);
    if (real) places.add(real);
    if (path.basename(path.dirname(resolved)) === '.worktrees') {
      const mainRepo = path.dirname(path.dirname(resolved));
      places.add(mainRepo);
      const realRepo = safeRealpath(mainRepo);
      if (realRepo) places.add(realRepo);
    }
  };
  addPlace(cwd);
  if (configFile) addPlace(path.dirname(path.dirname(path.resolve(configFile))));
  for (const place of places) {
    const local = pickLinearServer(settings?.projects?.[place]?.mcpServers);
    if (local) return local;
  }

  const user = pickLinearServer(settings?.mcpServers);
  if (user) return user;

  const plugin = detectPluginLinearServer(configDir);
  if (plugin) return plugin;

  const cloud = Array.isArray(settings?.claudeAiMcpEverConnected) ? settings.claudeAiMcpEverConnected : [];
  const connected = cloud.find(name => typeof name === 'string' && /^claude\.ai\s+linear$/iu.test(name.trim()));
  if (connected) return MCP_SERVER_TOKEN(connected.trim());

  return null;
}

export function mapLinearTools(toolsValue, linearServer) {
  const target = normalizeLinearServer(linearServer);
  if (!target || typeof toolsValue !== 'string' || !toolsValue.trim()) return toolsValue;
  const entries = toolsValue.split(',').map(name => name.trim()).filter(Boolean);
  const byServer = new Map();
  for (const entry of entries) {
    const parsed = splitMcpTool(entry);
    if (!parsed) continue;
    if (!byServer.has(parsed.server)) byServer.set(parsed.server, []);
    byServer.get(parsed.server).push(parsed.tool);
  }
  const linearServers = new Set();
  for (const [server, tools] of byServer) {
    if (isLinearServerName(server)) {
      linearServers.add(server);
    } else if (LINEAR_UUID_SERVER_RE.test(server) &&
        tools.every(tool => linearToolSet(tool) !== 'unknown') &&
        tools.some(tool => !GENERIC_MCP_TOOLS.has(tool))) {
      linearServers.add(server);
    }
  }
  if (!linearServers.size) return toolsValue;
  const mapped = [];
  const seen = new Set();
  for (const entry of entries) {
    const parsed = splitMcpTool(entry);
    const next = parsed && linearServers.has(parsed.server) ? `mcp__${target}__${parsed.tool}` : entry;
    if (!seen.has(next)) {
      seen.add(next);
      mapped.push(next);
    }
  }
  return mapped.join(', ');
}

export function renderAgentDefinition(text, route, { linearServer } = {}) {
  const { lines, body } = definitionParts(text);
  // Leave permissions and body alone, except mapping Linear MCP server names when resolved.
  const other = lines
    .filter(line => !/^(model|effort):/u.test(line))
    .map(line => {
      if (!linearServer) return line;
      const match = /^(tools:[ \t]+)(.+)$/u.exec(line);
      return match ? match[1] + mapLinearTools(match[2], linearServer) : line;
    });
  return ['---', ...other, 'model: ' + route.model, 'effort: ' + route.effort, '---', body].join('\n');
}

function requireQaLinearTools(fields) {
  const byServer = new Map();
  for (const tool of (fields.get('tools') ?? '').split(',').map(name => name.trim())) {
    const parsed = splitMcpTool(tool);
    if (!parsed || !QA_LINEAR_TOOLS.includes(parsed.tool)) continue;
    if (!byServer.has(parsed.server)) byServer.set(parsed.server, new Set());
    byServer.get(parsed.server).add(parsed.tool);
  }
  let bestMissing = missingLinearTools(QA_LINEAR_TOOLS, []);
  for (const tools of byServer.values()) {
    const missing = missingLinearTools(QA_LINEAR_TOOLS, tools);
    if (missing.length < bestMissing.length) bestMissing = missing;
  }
  if (bestMissing.length) throw new Error(`не хватает инструментов одного подключения Linear: ${bestMissing.join(', ')}`);
}

export function agentRoute({ role, host, file }, settings) {
  if (!hosts.includes(host)) throw new Error('укажите хост claude-code или codex');
  const defaults = packDefaults(packRoot).models;
  if (!['scout', 'second-voice', 'qa'].includes(role) && !(role?.startsWith('stage-') && Object.hasOwn(defaults.roles, role))) {
    throw new Error('неизвестная роль запуска: ' + role);
  }
  let config, route;
  try {
    config = settings ?? (file ? readSettings({ file }).merged : {});
    route = roleRoute(role, config, { host, packRoot });
  } catch (error) {
    const model = config?.models?.roles?.[role]?.model ?? 'модель не разрешена';
    reject(role, { model }, error.message);
  }
  const reason = role === 'qa' && route.engine === 'codex' && gptQaModeRefusal(config);
  if (reason) reject(role, route, reason);
  return route;
}

const reject = (role, route, reason) => { throw new Error(`${role} (${route.model}): ${reason}`); };

function launchMode({ role, kind, host, delegated }, route) {
  if (role === 'second-voice') return route.engine + '-cli';
  if (role === 'qa') {
    if (route.engine === 'codex') {
      if (host !== 'claude-code' || !delegated) reject(role, route, 'этот запуск тестировщика требует оркестратора');
      return 'codex-cli';
    }
    if (route.engine !== 'claude' || host !== 'claude-code' || !delegated) {
      reject(role, route, 'этот запуск тестировщика требует помощника Claude Code под оркестратором');
    }
    return 'claude-agent';
  }
  if (role !== 'scout') {
    if (route.engine === 'codex') reject(role, route, GPT_DEFERRED_REASON);
    if (host !== 'claude-code') reject(role, route, 'этапы делегированного проекта идут в Claude Code');
    return 'claude-agent';
  }
  if (!kinds.includes(kind)) reject(role, route, 'укажите вид разведчика: code, linear или web');
  if (route.engine === 'claude') {
    return host === 'claude-code' && (delegated || shortClaudeModel.test(route.model)) ? 'claude-agent' : 'claude-cli';
  }
  if (host === 'codex') return 'codex-agent';
  if (!packDefaults(packRoot).models.claudeCodeGptScoutKinds.includes(kind)) {
    reject(role, route, GPT_DEFERRED_REASON);
  }
  // The owner moved isolated GPT scout launches to a separate project.
  // https://linear.app/darkdepot/project/svobodnyj-vybor-modelej-6c78c2949125#comment-d8977af2-9391-4a9d-aa14-b251a827295b
  reject(role, route, 'для этого вида не установлен запуск GPT под Claude Code');
}

function checkDefinition(options, route, workbench, { adopted = false } = {}) {
  if (!options.definition || !options.name) {
    reject(options.role, route, 'не передан файл определения: добавьте --definition <файл агента, загруженного в этой сессии> ' +
      '--name <его имя> --session-started <ISO-время старта сессии>');
  }
  try {
    const stat = fs.statSync(options.definition);
    const { fields } = definitionParts(fs.readFileSync(options.definition, 'utf8'));
    if (!fields.has('model') || !fields.has('effort')) {
      throw new Error('в файле нет модели и усилия: это шаблон пака, нужен собранный агент продукта с моделью и усилием из настроек');
    }
    if (fields.get('name') !== options.name || fields.get('model') !== route.model || fields.get('effort') !== route.effort) {
      throw new Error('имя, модель или усилие разошлись с настройками');
    }
    const allowed = ['name', 'description', 'tools', 'model', 'effort'];
    // Only a byte-matched Workbench definition can add its required hook.
    if (workbench) allowed.push('hooks');
    if (options.role === 'qa' && (![...fields.keys()].every(key => allowed.includes(key)) ||
        !/^[A-Za-z][\w-]*(?:,\s*[A-Za-z][\w-]*)*$/u.test(fields.get('tools') ?? ''))) {
      throw new Error('тестировщику нужен точный список инструментов хоста без новых подключений и разрешений');
    }
    if (options.role === 'qa') {
      // checkLaunch has already matched the complete installed definition.
      if (workbench && options.probe) {
        if (fields.get('tools') !== 'Read') throw new Error('в частной пробе QA доступно только чтение определения');
      } else requireQaLinearTools(fields);
    }
    const started = Date.parse(options['session-started']);
    if (!Number.isFinite(started) || (!(workbench && adopted) && stat.mtimeMs >= started)) {
      throw new Error('нет подтверждения, что определение загружено в этой сессии');
    }
  } catch (error) {
    const recovery = workbench
      ? 'Примите актуальную публикацию и повторите проверку'
      : 'Пересоберите определение и начните новую сессию';
    reject(options.role, route, 'определение устарело (' + error.message + '). ' + recovery);
  }
}

export async function prepareAgentLaunch(options, probes = {}, budget = processBudget()) {
  assertDirectLaunchAllowed({ packRoot });
  let workbench = options.probe || wbName(options.name) || options.session !== undefined;
  if (!workbench) workbench = hostKind(options.role, budget) === 'workbench';
  // Never run a provider probe using a config from an untrusted branch.
  if (workbench) checkLaunch(options, undefined, budget);
  const route = agentRoute(options);
  if (options.expectedEngine && route.engine !== options.expectedEngine)
    reject(options.role, route, `этот запуск требует модель ${options.expectedEngine === 'codex' ? 'GPT' : 'Claude'}`);
  const mode = launchMode(options, route);
  const voice = options.role === 'second-voice' && options.host === 'claude-code' && !options.probe;
  if (workbench && !voice && mode !== 'claude-agent') reject(options.role, route, 'Workbench требует установленную роль Claude');
  const forcedEffort = (probes.env ?? process.env).CLAUDE_CODE_EFFORT_LEVEL;
  if (options.role === 'qa' && mode === 'claude-agent' && forcedEffort && forcedEffort !== route.effort) {
    reject(options.role, route, `CLAUDE_CODE_EFFORT_LEVEL задаёт ${forcedEffort}, ожидалось ${route.effort}`);
  }
  const checks = await checkSettingsModels([[options.role, route]], { packRoot, launchHost: options.host, ...probes });
  if (checks.errors.length) throw new Error(checks.errors.join('\n'));
  if (checks.warnings.length) throw new Error(checks.warnings.join('\n'));
  if (!isDeepStrictEqual(agentRoute(options), route)) reject(options.role, route, 'маршрут изменился во время проверки. Проверьте запуск заново');
  if (workbench && voice) checkLaunch(options, undefined, budget);
  if (mode === 'claude-agent') {
    const launchResult = workbench ? checkLaunch(options, route, budget) : null;
    checkDefinition(options, route, workbench, { adopted: Boolean(launchResult?.adopted) });
  }
  return { role: options.role, ...route, mode };
}

function observedClaudeModel(observed, requested) {
  return observed === requested || (shortClaudeModel.test(requested) && typeof observed === 'string' &&
    observed.startsWith(`claude-${requested}-`));
}

export function checkOwnerQaSession({ file, family, model, effort, launch }) {
  assertDirectLaunchAllowed({ packRoot });
  const host = family === 'gpt' ? 'codex' : 'claude-code';
  const route = agentRoute({ role: 'qa', host, file });
  const routeFamily = engineFamily(route.engine);
  const matches = routeFamily === 'claude' ? observedClaudeModel(model, route.model) : model === route.model;
  const stop = reason => {
    throw new Error(`qa (${route.model}, ${route.effort}): ${reason}. ` +
      'Откройте сессию на выбранной модели и усилии или измените роль qa в настройках продукта');
  };
  if (family !== routeFamily) stop(`семья сессии не совпадает (прочитано ${family || 'неизвестно'})`);
  if (!model) stop('модель текущей сессии прочитать не удалось');
  if (!matches) stop(`модель сессии не совпадает (прочитано ${model})`);
  if (!effort) stop('усилие текущей сессии прочитать не удалось');
  if (effort !== route.effort) stop(`усилие сессии не совпадает (прочитано ${effort})`);
  if (launch?.agent) reject('qa', route, 'возобновите помощника исходного запуска через оркестратора');
  if (launch && (launch.family !== family || launch.model !== model || launch.effort !== effort)) {
    reject('qa', route, `исходный запуск записан на ${launch.model} с усилием ${launch.effort}. ` +
      'Начните новый проход или верните настройки и сессию исходного запуска');
  }
}

const sessionId = event => event?.session_id ?? event?.sessionId;

function observedClaudeEffort(events, responses, transcript, route) {
  const checks = [...events, ...transcript];
  let observed = route.effort;
  for (const response of responses) {
    const sameAgent = row => sessionId(row) === sessionId(response) && row.agentId === response.agentId;
    // stream-json can omit effort. Only the transcript's copy of this response
    // and its linked API request can attest what Claude recorded for it.
    const copies = response.uuid ? transcript.filter(row =>
      row.type === 'assistant' && row.uuid === response.uuid && sameAgent(row) &&
      row.message?.model === response.message?.model) : [];
    const rows = [response, ...copies];
    const effort = rows.map(row => row.effort);
    const refs = new Set(rows.map(row => row.requestRef).filter(Boolean));
    for (const row of checks) {
      if (row.type === 'api-request' && refs.has(row.id) && sameAgent(row)) effort.push(row.params?.output_config?.effort);
    }
    const recorded = effort.filter(value => value != null);
    if (!recorded.length) observed = null;
    const mismatch = recorded.find(value => value !== route.effort);
    if (mismatch !== undefined) reject(route.role, route, `усилие не совпадает (записано ${mismatch}, ожидалось ${route.effort})`);
  }
  return observed;
}

const failedToolResult = item => item?.type === 'tool_result' && item.is_error === true;

const codexTaskStart = event => event.type === 'event_msg' && event.payload?.type === 'task_started';
const unknownCodexResult = 'неизвестный вид результата инструмента';
const incompleteCodexCommand = 'команда не завершилась к концу хода';
const codexCommand = call => call.type === 'function_call' && ['exec_command', 'write_stdin'].includes(call.name);
const codexExternalFunction = call => call.type === 'function_call' && /^(?:mcp__|web(?:$|[._]))/u.test(call.namespace || call.name);

function codexHelperCall(event) {
  const call = event.payload;
  return event.type === 'response_item' && ['function_call', 'custom_tool_call'].includes(call?.type) &&
    (call.namespace === 'collaboration' || call.name === 'spawn_agent' ||
      call.name === 'collaboration' || call.name?.startsWith('collaboration.'));
}

function parseJson(text) {
  try { return JSON.parse(text); }
  catch { return undefined; }
}

function codexCommandValue(value) {
  return value && typeof value === 'object' && (Object.hasOwn(value, 'exit_code') ||
    Number.isInteger(value.session_id) || (typeof value.chunk_id === 'string' && typeof value.output === 'string'));
}

function codexCustomCommandFailure(value, pendingSessions, allowNonzero) {
  const session = Number.isInteger(value.session_id) ? String(value.session_id) : null;
  const exit = value.exit_code;
  if (Number.isInteger(exit)) {
    if (!allowNonzero && exit !== 0) return `код выхода ${exit}`;
    if (session) pendingSessions.delete(session);
  } else if (exit != null) {
    return unknownCodexResult;
  } else if (session) {
    pendingSessions.add(session);
  } else {
    return incompleteCodexCommand;
  }
}

function codexCustomFailure(call, output, pendingSessions, allowNonzero) {
  const first = Array.isArray(output) && output[0];
  if (first?.type !== 'input_text' || typeof first.text !== 'string') return unknownCodexResult;

  // Code mode renders arbitrary text after this header. Its nested outcomes
  // are service events in the turn, without an outer call_id.
  if (call.name === 'exec' && /^Script completed\r?\nWall time \d+(?:\.\d+)? seconds\r?\nOutput:\r?\n?$/u.test(first.text)) return;

  for (const part of output) {
    if (part?.type !== 'input_text' || typeof part.text !== 'string') return unknownCodexResult;
    const decoded = parseJson(part.text);
    const results = Array.isArray(decoded) ? decoded : decoded?.results;
    if (Array.isArray(results)) {
      for (const result of results) {
        if (result?.status === 'rejected') return 'вызов в скрипте отклонён';
        if (result?.status !== 'fulfilled' || !Object.hasOwn(result, 'value')) return unknownCodexResult;
        const value = typeof result.value === 'string' ? parseJson(result.value) : result.value;
        if (codexCommandValue(value)) {
          const failure = codexCustomCommandFailure(value, pendingSessions, allowNonzero);
          if (failure) return failure;
        }
      }
    } else {
      if (!codexCommandValue(decoded) || typeof decoded.output !== 'string') return unknownCodexResult;
      const failure = codexCustomCommandFailure(decoded, pendingSessions, allowNonzero);
      if (failure) return failure;
    }
  }
}

function codexFunctionFailure(call, output, pendingSessions, allowNonzero) {
  if (typeof output === 'string' && /^patch rejected\b/u.test(output)) return 'правка отклонена';
  if (!codexCommand(call)) return;
  if (typeof output !== 'string') return unknownCodexResult;

  const [header] = output.split(/^Output:[ \t]*\r?$/mu, 1);
  const exit = /^Process exited with code (-?\d+)\r?$/mu.exec(header);
  const session = /^Process running with session ID (\d+)\r?$/mu.exec(header)?.[1];
  if (!exit && !session) return incompleteCodexCommand;
  if (call.name === 'write_stdin') pendingSessions.delete(String(parseJson(call.arguments)?.session_id));
  if (session && !exit) pendingSessions.add(session);
  if (!allowNonzero && exit && Number(exit[1]) !== 0) return `код выхода ${exit[1]}`;
}

function codexTurnFailure(events, turn, { allowNonzero = false } = {}) {
  const calls = new Map();
  const pendingSessions = new Set();
  const pendingCommands = new Set();
  const externalCalls = new Set();
  const externalResults = new Set();

  for (const event of events) {
    const row = event.payload;
    if (event.type === 'event_msg' && row?.turn_id === turn) {
      const item = row.item;
      const command = item?.type === 'CommandExecution';
      const external = item?.type === 'McpToolCall' || (item?.type === 'Extension' && item.kind === 'web.search');
      if (row.type === 'item_started' && command) pendingCommands.add(item.id);
      if (row.type !== 'item_completed' || (!command && !external)) continue;
      if (command && allowNonzero && ['completed', 'failed'].includes(item.status) && Number.isInteger(item.exit_code)) {
        pendingCommands.delete(item.id);
        continue;
      }
      if (item.status === 'failed' || item.result?.isError === true) return `${item.type} завершился ошибкой`;
      if (command) {
        if (Number.isInteger(item.exit_code) && item.exit_code !== 0) return `код выхода ${item.exit_code}`;
        if (item.status === 'completed' && item.exit_code === 0) pendingCommands.delete(item.id);
        else pendingCommands.add(item.id);
      } else {
        if (item.type === 'McpToolCall' && item.status !== 'completed') return unknownCodexResult;
        externalResults.add(item.id);
      }
    }
    if (event.type !== 'response_item') continue;
    if (row?.type === 'function_call' || row?.type === 'custom_tool_call') {
      if (row.call_id) calls.set(row.call_id, row);
      continue;
    }
    if (!row?.type?.endsWith('_output')) continue;
    if (!['function_call_output', 'custom_tool_call_output'].includes(row.type)) return unknownCodexResult;

    const call = calls.get(row.call_id);
    if (!call || call.type + '_output' !== row.type) return 'результат без парного вызова в ходе';
    calls.delete(row.call_id);
    const failure = call.type === 'custom_tool_call'
      ? codexCustomFailure(call, row.output, pendingSessions, allowNonzero)
      : codexFunctionFailure(call, row.output, pendingSessions, allowNonzero);
    if (failure) return failure;
    if (codexExternalFunction(call)) externalCalls.add(row.call_id);
  }

  const pendingCalls = [...calls.values()];
  if (pendingSessions.size || pendingCommands.size || pendingCalls.some(codexCommand)) return incompleteCodexCommand;
  if (pendingCalls.some(codexExternalFunction)) return 'вызов MCP или веба не завершился к концу хода';
  if (pendingCalls.some(call => allowNonzero || call.type === 'custom_tool_call') ||
      [...externalCalls].some(id => !externalResults.has(id))) return unknownCodexResult;
}

export function verifyAgentModel(events, route, { turn, native = false, transcript = [], codexStream = [], agentId } = {}) {
  if (['second-voice', 'qa'].includes(route.role) && [...events, ...transcript].some(event => event.subtype === 'model_refusal_fallback')) {
    reject(route.role, route, 'model_refusal_fallback: запрошенная модель отклонена');
  }
  if (route.engine === 'codex') {
    const start = events.findIndex(event => codexTaskStart(event) && event.payload.turn_id === turn);
    const end = events.findIndex((event, index) => index > start && codexTaskStart(event));
    const scoped = start === -1 ? [] : events.slice(start, end === -1 ? events.length : end);
    const contexts = scoped.filter(event => event.type === 'turn_context' && event.payload?.turn_id === turn);
    const context = contexts[0]?.payload;
    if (!turn || contexts.length !== 1 || context.model !== route.model || context.effort !== route.effort) {
      reject(route.role, route, 'журнал хода Codex не подтвердил модель и усилие' +
        (context ? ` (записано ${context.model}, ${context.effort})` : ''));
    }
    if (['second-voice', 'qa'].includes(route.role) && (scoped.some(codexHelperCall) ||
        codexStream.some(event => ['item.started', 'item.updated', 'item.completed'].includes(event.type) &&
          event.item?.type === 'collab_tool_call'))) {
      reject(route.role, route, route.role === 'qa' ? 'тестировщик вызвал помощника' : 'второе мнение вызвало помощника');
    }
    const qa = route.role === 'qa';
    // A finished read-only command may exit nonzero (an empty search or `diff` finding
    // differences exits 1); QA and the second voice judge from command output, so only
    // unfinished or broken tool calls reject.
    const allowNonzero = qa || route.role === 'second-voice';
    const failure = (qa && qaCodexToolRefusal(scoped, codexStream)) || codexTurnFailure(scoped, turn, { allowNonzero });
    if (failure) reject(route.role, route, `инструмент Codex вернул ошибку: ${failure}`);
    return { model: context.model, effort: context.effort, turn };
  }

  if (['scout', 'second-voice'].includes(route.role) && [...events, ...transcript].some(event =>
    failedToolResult(event) || (Array.isArray(event?.message?.content) && event.message.content.some(failedToolResult)))) {
    reject(route.role, route, 'инструмент Claude Code вернул ошибку');
  }
  const inits = events.filter(event => event.type === 'system' && event.subtype === 'init');
  const init = inits[0];
  const responses = events.filter(event => event.type === 'assistant' && event.message?.model !== '<synthetic>');
  if (agentId !== undefined && responses.some(event => event.agentId !== agentId)) {
    reject(route.role, route, 'запись сессии принадлежит другому помощнику Claude');
  }
  const models = responses.map(event => event.message?.model);
  // Interactive Agent transcripts can have assistant records without a print-mode init.
  const model = init?.model ?? models[0];
  const session = sessionId(init ?? responses[0]);
  const invalidInit = (!native || inits.length > 0) && inits.length !== 1;
  const mixedSessions = !session || responses.some(event => sessionId(event) !== session || event.agentId !== responses[0].agentId);
  if (invalidInit || mixedSessions || !observedClaudeModel(model, route.model) || !models.length || models.some(value => value !== model)) {
    reject(route.role, route, 'запись сессии Claude не подтвердила модель' + (model ? ` (записано ${model})` : ''));
  }
  const effort = observedClaudeEffort(events, responses, transcript, route);
  return { model, effort, session, evidence: init ? 'init + assistant' : 'assistant' };
}

export const linearReads = SCOUT_LINEAR_READ_NAMES;
export const exaReads = Object.freeze(['web_search_exa', 'web_fetch_exa']);
const builtIns = { code: ['Read', 'Glob', 'Grep'], linear: [], web: ['WebSearch', 'WebFetch'] };
const subscriptionEnv = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'USER', 'LOGNAME',
  'SystemRoot', 'PATHEXT', 'CLAUDE_CONFIG_DIR'];
const emptyMcpConfig = '{"mcpServers":{}}';

function scoutPermissions(kind, configFile) {
  if (kind === 'code') {
    if (configFile) throw new Error('кодовый разведчик использует только подключение чтения из пака');
    const mcp = { mcpServers: {
      [codeScoutServer]: { type: 'stdio', command: process.execPath, args: [path.join(import.meta.dirname, 'scout-code-tools.mjs')] },
    } };
    return { mcp, allowed: [...builtIns.code, ...codeScoutReads], server: codeScoutServer, reads: codeScoutReads };
  }
  const server = { linear: 'linear', web: 'exa' }[kind];
  let mcp = { mcpServers: {} };
  if (configFile) {
    mcp = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    const names = Object.keys(mcp.mcpServers ?? {});
    if (names.length !== 1 || names[0] !== server) throw new Error('нужен отдельный MCP-файл только для ' + server);
  } else if (kind === 'linear') throw new Error('нет отдельного MCP-файла с существующим подключением Linear');
  const reads = configFile ? (kind === 'linear' ? linearReads : exaReads).map(name => `mcp__${server}__${name}`) : [];
  const allowed = [...builtIns[kind], ...reads];
  return { mcp, allowed, server: configFile ? server : null, reads };
}

export async function runClaudeScout(options) {
  if (options.role !== 'scout') throw new Error('scout: для запуска нужна роль разведчика');
  const route = await prepareAgentLaunch(options);
  const { kind } = options;
  if (route.mode !== 'claude-cli') reject(route.role, route, 'для этой роли используйте ' + route.mode);
  let permissions;
  try { permissions = scoutPermissions(kind, options['mcp-config']); }
  catch (error) { reject(route.role, route, error.message); }
  const source = definitionParts(fs.readFileSync(path.join(packRoot, 'agents', kind + '-scout.md'), 'utf8'));
  const denied = source.fields.get('disallowedTools') + (kind === 'code' ? ', Bash' : '');
  const args = ['--model', route.model,
    '--setting-sources', '', '--strict-mcp-config', '--mcp-config', options['mcp-config'] ?? JSON.stringify(permissions.mcp),
    '--no-chrome', '--disable-slash-commands', '--permission-mode', 'dontAsk', '--tools', builtIns[kind].join(','),
    '--disallowedTools', denied, '--allowedTools', ...permissions.allowed];
  const task = options.task ? fs.readFileSync(options.task, 'utf8') : '';
  if (options.task && !task.trim()) reject(route.role, route, 'файл задания разведчика пуст');
  return runClaudePrint(route, options, args, [source.body, task].filter(Boolean).join('\n\n') + '\n\n', permissions);
}

async function runClaudeStageProbe(options) {
  const route = await prepareAgentLaunch(options);
  if (!route.role.startsWith('stage-')) reject(route.role, route, 'для пробы нужна роль этапа');
  // This startup probe reads the definition's model but Claude print mode
  // does not inherit its effort. The native Agent launch keeps its definition.
  const args = ['--agent', options.name, '--strict-mcp-config', '--mcp-config', emptyMcpConfig,
    '--permission-mode', 'dontAsk', '--no-chrome', '--tools', ''];
  return runClaudePrint(route, options, args);
}

export function sessionTranscript(id, cwd, env) {
  const projects = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  const slug = cwd.replace(/[^a-zA-Z0-9]/gu, '-');
  const direct = path.join(projects, slug, id + '.jsonl');
  if (fs.existsSync(direct)) return direct;
  // Long project names are truncated and hashed by Claude Code. Match only
  // the known prefix and our fresh session ID, without reading other logs.
  if (slug.length <= 200 || !fs.existsSync(projects)) return undefined;
  for (const dir of fs.readdirSync(projects, { withFileTypes: true })) {
    if (!dir.isDirectory() || !dir.name.startsWith(slug.slice(0, 200))) continue;
    const candidate = path.join(projects, dir.name, id + '.jsonl');
    if (fs.existsSync(candidate)) return candidate;
  }
}

const claudeErrors = {
  model: 'выбранная модель недоступна в Claude Code',
  capacity: 'модель Claude временно перегружена',
  'rate-limit': 'достигнут лимит запросов Claude',
  network: 'ошибка сети при запуске Claude',
};
const codexErrors = {
  model: 'выбранная модель недоступна в Codex',
  capacity: 'модель Codex временно перегружена',
  'rate-limit': 'достигнут лимит запросов Codex',
  network: 'ошибка сети при запуске Codex',
};

function claudePrintFailure(result, launchArgs) {
  const cause = streamFailureCause(result.stdout) ?? stderrInfraCause(result.stderr);
  if (cause) return claudeErrors[cause];
  // Only report an option we passed. Other stderr can contain private paths,
  // tool output or authentication details.
  const option = /^(?:error:\s*)?(?:unknown|unrecognized) (?:option|flag) ['"]?(--[a-z-]+)\b/imu.exec(result.stderr ?? '')?.[1];
  if (launchArgs.includes(option)) return `Claude Code не поддерживает параметр ${option}`;
  if (result.error) return `ошибка запуска Claude Code (${result.error.code ?? 'неизвестная причина'})`;
  if (result.signal) return `Claude Code остановлен сигналом ${result.signal}`;
  return result.status !== 0 ? `Claude Code вернул код ${result.status}` : 'Claude Code не вернул итог запуска';
}

function runClaudePrint(route, options, args, prefix = '', permissions = null) {
  assertDirectLaunchAllowed({ packRoot });
  const env = Object.fromEntries(subscriptionEnv.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  if (permissions && options.kind === 'code' && process.env.GH_CONFIG_DIR) env.GH_CONFIG_DIR = process.env.GH_CONFIG_DIR;
  if (permissions?.server) {
    // The scout has no ToolSearch permission. Load its one connector at startup.
    env.ENABLE_TOOL_SEARCH = 'false';
    env.MCP_CONNECTION_NONBLOCKING = 'false';
  }
  const prompt = fs.readFileSync(options.prompt, 'utf8');
  if (!prompt.trim()) reject(route.role, route, 'файл задания пуст');
  const log = fs.openSync(options.log, 'wx', 0o600);
  const id = randomUUID();
  const printArgs = ['-p', '--verbose', '--output-format', 'stream-json', '--session-id', id, '--effort', route.effort, ...args];
  const timeout = route.role === 'second-voice' ? SECOND_VOICE_TIMEOUT_MS : 300_000;
  let result;
  try {
    result = spawnSync('claude', printArgs, { cwd: options.cwd, env, input: launchTiming(options, timeout) + prefix + prompt, encoding: 'utf8',
      timeout, maxBuffer: 16 * 1024 * 1024 });
    fs.writeFileSync(log, result.stdout ?? '');
  } finally {
    fs.closeSync(log);
  }
  if (result.status !== 0) reject(route.role, route, claudePrintFailure(result, printArgs));
  const events = parseLog(result.stdout);
  const end = events.at(-1);
  const structured = args.includes('--json-schema');
  if (end?.type !== 'result' || end.is_error !== false || (!structured && !end.result?.trim())) {
    reject(route.role, route, claudePrintFailure(result, printArgs));
  }
  const init = events.find(event => event.type === 'system' && event.subtype === 'init');
  if (init?.session_id !== id) reject(route.role, route, 'запись запуска Claude не подтвердила идентификатор сессии');
  if (permissions?.server) {
    const servers = init.mcp_servers;
    const available = Array.isArray(init.tools) ? init.tools : [];
    const expectedTools = permissions.server === codeScoutServer
      ? permissions.reads.every(tool => available.includes(tool))
      : permissions.reads.some(tool => available.includes(tool));
    if (!Array.isArray(servers) || servers.length !== 1 || servers[0]?.name !== permissions.server || servers[0]?.status !== 'connected' ||
        !expectedTools) {
      reject(route.role, route, `источник ${permissions.server} недоступен в записи запуска Claude`);
    }
  }
  if ((permissions || route.role === 'second-voice') && end.permission_denials?.length) {
    reject(route.role, route, 'Claude Code отказал в доступе к инструменту');
  }
  let transcriptPath;
  let transcript;
  try {
    transcriptPath = sessionTranscript(id, init.cwd ?? options.cwd ?? process.cwd(), env);
    if (transcriptPath) transcript = parseLog(fs.readFileSync(transcriptPath, 'utf8'));
  } catch (error) {
    reject(route.role, route, `усилие не подтверждено: запись сессии Claude недоступна (${error.code ?? 'неверный формат'})`);
  }
  const proof = verifyAgentModel(events, route, { transcript });
  return { ...proof, transcript: transcriptPath, result: structured ? end.structured_output : end.result };
}

const parseLog = text => text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line));

function qaCodexToolRefusal(records, stream) {
  if (records.some(row => row.type === 'response_item' && row.payload &&
    (codexExternalFunction(row.payload) || row.payload.type === 'web_search_call')) ||
    stream.some(row => ['mcp_tool_call', 'web_search'].includes(row.item?.type)))
    return 'тестировщик вызвал MCP или поиск в вебе';
  for (const row of records) {
    const call = row.type === 'response_item' && row.payload;
    if (!call || !codexCommand(call)) continue;
    const options = parseJson(call.arguments);
    if (options?.sandbox_permissions === 'require_escalated') return 'тестировщик запросил команду вне песочницы';
  }
}

export function verifyClaudeQaLog(log, agentId, launch, reconcile = false, budget) {
  const route = { role: 'qa', engine: 'claude', model: launch.model, effort: launch.effort };
  if (!agentId) reject(route.role, route, 'нет id запущенного помощника Claude');
  let events;
  try {
    events = parseLog(fs.readFileSync(log, 'utf8'));
    if (events.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw new Error('invalid session event');
  } catch { reject(route.role, route, 'журнал запущенного помощника Claude прочитать не удалось'); }
  const verified = verifyAgentModel(events, route, { native: true, agentId });
  if (wbName(launch.agent)) {
    const workbench = after({ name: launch.agent, session: verified.session, agent: agentId, log, launch, reconcile }, budget);
    if (workbench.summaries) verified.summaries = workbench.summaries;
  }
  const marker = `mono-qa launch: ${launch.id}`;
  const launched = events.some(row => {
    if (row.type !== 'user' || row.agentId !== agentId || sessionId(row) !== verified.session) return false;
    const content = row.message?.content;
    const texts = Array.isArray(content) ? content.filter(part => part?.type === 'text').map(part => part.text) : [content];
    return texts.some(text => typeof text === 'string' && text.split(/\r?\n/u, 1)[0] === marker);
  });
  if (!launched) reject(route.role, route, 'в задании помощника нет id текущего запуска');
  return { ...verified, effort: launch.effort };
}

const conclusionSchema = {
  type: 'object', additionalProperties: false, required: ['verdict', 'conclusion'],
  properties: { verdict: { enum: ['approve', 'block'], type: 'string' }, conclusion: { type: 'string' } },
};
const conclusionInstructions = [
  'Ты проверяешь черновик в отдельной сессии. Только чтение, без изменений, подключений и помощников.',
  'Дай заключение по заданию. Вердикт block при любом оставшемся блокере, approve при их отсутствии.',
  'Код выхода 1 у diff означает «есть различия» (обычный результат, не ошибка инструмента); ошибкой сравнения считай только код больше 1 или сбой запуска.',
  'В conclusion запиши вывод, возражения и их основания. Если проверку завершить нельзя, укажи причину и verdict block.',
].join('\n') + '\n\n';

function isolatedCodexEnvironment(directory, temp) {
  const env = Object.fromEntries([...subscriptionEnv, 'CODEX_HOME'].filter(key => process.env[key] !== undefined)
    .map(key => [key, process.env[key]]));
  const sourceHome = env.CODEX_HOME || path.join(os.homedir(), '.codex');
  env.CODEX_HOME = path.join(directory, 'codex-home');
  fs.mkdirSync(env.CODEX_HOME, { mode: 0o700 });
  fs.symlinkSync(path.join(sourceHome, 'auth.json'), path.join(env.CODEX_HOME, 'auth.json'));
  seedCodexModelCache(sourceHome, env.CODEX_HOME);
  if (temp) Object.assign(env, { TMPDIR: temp, TMP: temp, TEMP: temp });
  return env;
}

function codexArguments(route, catalogFile, sandbox) {
  return ['exec', '--json', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
    '-s', sandbox, '--model', route.model, '-c', `model_reasoning_effort=${JSON.stringify(route.effort)}`,
    '-c', `model_catalog_json=${JSON.stringify(catalogFile)}`,
    '-c', 'approval_policy="never"', '-c', 'project_doc_max_bytes=0', '-c', 'web_search="disabled"', '-c', 'mcp_servers={}',
    ...CODEX_REVIEW_TOOL_OVERRIDES,
    ...U1_CODEX_FEATURES.flatMap(name => ['--disable', name])];
}

function launchTiming(options, timeout) {
  const { 'work-started': start, 'delivery-root': root, 'delivery-issue': issue } = options;
  const delivery = root && issue ? deliveryTiming(root, issue) : undefined;
  return helperTiming({ start, delivery, seconds: timeout / 1000, round: Number(options.round), limit: Number(options['round-limit']) }) + '\n\n';
}

function runCodexVoice(route, options) {
  assertDirectLaunchAllowed({ packRoot });
  const { cwd, log, grants = [] } = options;
  // The persisted copy of the rollout and the stream are evidence too.
  if (path.dirname(log) !== decisionRoots(grants).service)
    throw new Error('second-voice --log: use a new file in ~/.mono-agent-workflow/decisions');
  protectedLocation(log, 'second-voice --log', grants);
  const env = isolatedCodexEnvironment(cwd);
  const schema = path.join(cwd, 'conclusion.json');
  fs.writeFileSync(schema, JSON.stringify(conclusionSchema));
  const catalogFile = writeCodexReviewCatalog(route.model, route.effort, { cwd, env });
  const args = [...codexArguments(route, catalogFile, 'read-only'), '--output-schema', schema, '-'];
  const prompt = fs.readFileSync(options.prompt, 'utf8');
  if (!prompt.trim()) reject(route.role, route, 'файл задания пуст');
  const fd = fs.openSync(log, 'wx', 0o600);
  let result;
  try {
    result = spawnSync('codex', args, { cwd, env, input: launchTiming(options, SECOND_VOICE_TIMEOUT_MS) + conclusionInstructions + prompt, encoding: 'utf8',
      timeout: SECOND_VOICE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
    fs.writeFileSync(fd, result.stdout ?? '');
  } finally { fs.closeSync(fd); }
  const { events, ...proof } = verifyCodexExecution(result, route, env, log);
  const final = events.filter(event => event.type === 'item.completed' && event.item?.type === 'agent_message').at(-1);
  if (!final) reject(route.role, route, 'Codex не вернул заключение');
  return { ...proof, result: parseJson(final.item.text) };
}

function verifyCodexExecution(result, route, env, log) {
  const cause = streamFailureCause(result.stdout) ?? stderrInfraCause(result.stderr);
  if (cause) reject(route.role, route, codexErrors[cause]);
  if (result.status !== 0) {
    if (result.error) reject(route.role, route, `ошибка запуска Codex (${result.error.code})`);
    if (result.signal) reject(route.role, route, `Codex остановлен сигналом ${result.signal}`);
    reject(route.role, route, `Codex вернул код ${result.status}`);
  }
  const events = parseLog(result.stdout);
  const threads = events.filter(event => event.type === 'thread.started');
  const session = threads[0]?.thread_id;
  if (threads.length !== 1 || !/^[a-f0-9-]{36}$/iu.test(session ?? '')) {
    reject(route.role, route, 'не подтверждена свежая сессия Codex');
  }
  const dir = path.join(env.CODEX_HOME, 'sessions');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry =>
    entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(`-${session}.jsonl`)) : [];
  if (files.length !== 1) reject(route.role, route, 'нет журнала свежей сессии Codex');
  const bytes = fs.readFileSync(path.join(files[0].parentPath, files[0].name), 'utf8');
  const transcript = log + '.rollout.jsonl';
  fs.writeFileSync(transcript, bytes, { flag: 'wx', mode: 0o600 });
  const records = parseLog(bytes);
  const turns = records.filter(codexTaskStart);
  const turn = turns[0]?.payload.turn_id;
  if (records[0]?.type !== 'session_meta' || records[0]?.payload?.id !== session || turns.length !== 1 ||
      !records.some(event => event.type === 'event_msg' && event.payload?.type === 'task_complete' && event.payload.turn_id === turn)) {
    reject(route.role, route, 'журнал Codex не подтвердил завершённый свежий ход');
  }
  const proof = verifyAgentModel(records, route, { turn, codexStream: events });
  if (!events.some(event => event.type === 'turn.completed') ||
      events.some(event => ['error', 'turn.failed'].includes(event.type) || event.item?.type === 'error')) {
    reject(route.role, route, 'Codex не завершил ход');
  }
  return { ...proof, session, transcript, events };
}

export function prepareCodexQa(route, { workspace, temp }) {
  const env = isolatedCodexEnvironment(workspace, temp);
  try {
    const catalogFile = writeCodexReviewCatalog(route.model, route.effort, { cwd: workspace, env });
    return { env, catalogFile };
  } catch (error) { reject(route.role, route, error.message); }
}

export function runCodexQa(route, { env, catalogFile, output, temp, log, prompt, timeout }) {
  assertDirectLaunchAllowed({ packRoot });
  const args = [...codexArguments(route, catalogFile, 'workspace-write'), '--cd', output,
    '-c', 'sandbox_workspace_write.network_access=false',
    '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
    '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
    '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([output, temp])}`, '-'];
  const result = spawnSync('codex', args, { cwd: output, env, input: prompt, encoding: 'utf8',
    timeout, maxBuffer: 16 * 1024 * 1024 });
  fs.writeFileSync(log, result.stdout ?? '', { flag: 'wx', mode: 0o600 });
  const { events, ...proof } = verifyCodexExecution(result, route, env, log);
  return proof;
}

function codexPublicationEnvironment(temp) {
  const env = Object.fromEntries(subscriptionEnv.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  env.CODEX_HOME = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  if (temp) Object.assign(env, { TMPDIR: temp, TMP: temp, TEMP: temp });
  return env;
}

export function requireQaCodexLinear(cwd) {
  return resolveLinearPath({ cwd, env: codexPublicationEnvironment(), mcpOnly: true });
}

export async function runCodexQaPublication(turn, temp, lockFd) {
  assertDirectLaunchAllowed({ packRoot });
  const { dir, launch } = turn;
  const env = codexPublicationEnvironment(temp);
  const probe = { bin: 'codex', env, cwd: dir };
  const catalogFile = writeCodexReviewCatalog(launch.model, launch.effort, { cwd: dir, env });
  const flags = [
    '-c', `model=${JSON.stringify(launch.model)}`, '-c', `model_reasoning_effort=${JSON.stringify(launch.effort)}`,
    '-c', `model_catalog_json=${JSON.stringify(catalogFile)}`,
    '-c', 'sandbox_mode="workspace-write"', '-c', 'sandbox_workspace_write.network_access=true',
    '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
    '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([dir, temp])}`,
    '-c', 'approval_policy="never"', '-c', 'project_doc_max_bytes=0', '-c', 'web_search="disabled"',
    ...CODEX_REVIEW_TOOL_OVERRIDES,
    '-c', `mcp_servers.linear.enabled_tools=${JSON.stringify(QA_LINEAR_TOOLS)}`,
    ...QA_LINEAR_TOOLS.flatMap(tool => ['-c', `mcp_servers.linear.tools.${tool}.approval_mode="approve"`]),
  ];
  const servers = readCodexMcpServers(probe);
  const { listed } = restrictCodexMcp({ ...probe, servers, allowed: new Set(['linear']), flags });
  resolveLinearPath({ ...probe, servers: listed, mcpOnly: true });
  requireCodexAppsDisabled({ ...probe, flags });
  const command = [probe.bin, ...flags, 'exec', '--json', '--ignore-rules', '--skip-git-repo-check', '-'];
  // The native Codex entry point can close extra descriptors during execve.
  const script = fileURLToPath(new URL('./qa-publication-supervisor.mjs', import.meta.url));
  const supervisor = spawn(process.execPath, [script, ...command], {
    cwd: dir, env, detached: true, stdio: ['pipe', 'pipe', 'ignore', lockFd],
  });
  let cause = '';
  supervisor.stdout.setEncoding('utf8').on('data', chunk => { cause += chunk; });
  supervisor.stdin.on('error', () => {});
  const closed = once(supervisor, 'close');
  supervisor.stdin.end(qaPublicationPrompt(turn, { codex: true }));
  const [code, signal] = await closed;
  if (code !== 0) {
    const reasons = { ...codexErrors, auth: 'Codex не авторизован', config: 'Codex не принял конфигурацию публикации',
      spawn: 'не удалось запустить Codex', timeout: 'истёк срок хода публикации Codex' };
    const reason = Object.hasOwn(reasons, cause) ? reasons[cause] : `ход публикации Codex завершился с ошибкой (${signal ?? code})`;
    throw new Error(reason);
  }
}

async function runSecondVoice(options) {
  if (!options.file) throw new Error('second-voice: укажите конфиг продукта через --config');
  const grants = workerGrants(options.root, { productsRoot: options['products-root'], deliveryRoot: options['delivery-root'] });
  const verifySettings = () => {
    const file = protectedInput(path.resolve(options.file), 'second-voice --config', grants);
    if (path.basename(file) === path.basename(CONFIG_FILE)) {
      const choices = path.join(path.dirname(file), path.basename(CHOICES_FILE));
      if (fs.lstatSync(choices, { throwIfNoEntry: false })) protectedInput(choices, 'second-voice choices', grants);
    }
  };
  verifySettings();
  const launch = { ...options, role: 'second-voice' };
  const { role, mode, ...selected } = await prepareAgentLaunch(launch);
  const route = { role, ...selected };
  const authorFamily = options['author-family'];
  if (!['gpt', 'claude'].includes(authorFamily)) reject(route.role, route, 'укажите семью автора содержания: gpt или claude');
  if (!options.log || !options.prompt) reject(route.role, route, 'укажите новый файл журнала и файл задания');
  const log = path.resolve(options.log), prompt = path.resolve(options.prompt);
  const { service } = decisionRoots(grants);
  if (path.dirname(log) !== service) throw new Error('second-voice --log: use a new file in ~/.mono-agent-workflow/decisions');
  protectedLocation(log, 'second-voice --log', grants);
  if (path.dirname(prompt) !== service || fs.realpathSync(prompt) !== prompt)
    throw new Error('second-voice --prompt: save the draft in ~/.mono-agent-workflow/decisions');
  protectedInput(prompt, 'second-voice --prompt', grants);
  const invocation = { ...options, grants, cwd: decisionScratch('mono-second-voice-', grants), log, prompt };
  try {
    const { result, ...proof } = mode === 'codex-cli' ? runCodexVoice(route, invocation)
      : runClaudePrint(route, invocation, ['--model', route.model, '--safe-mode', '--setting-sources', '',
        '--strict-mcp-config', '--mcp-config', emptyMcpConfig, '--no-chrome', '--disable-slash-commands',
        '--permission-mode', 'dontAsk', '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read', 'Glob', 'Grep',
        '--json-schema', JSON.stringify(conclusionSchema)], conclusionInstructions);
    if (!['approve', 'block'].includes(result?.verdict) || typeof result.conclusion !== 'string' || !result.conclusion.trim()) {
      reject(route.role, route, 'заключение отсутствует или не содержит вердикт и вывод');
    }
    verifySettings();
    if (!isDeepStrictEqual(agentRoute(launch), selected)) reject(role, route, 'маршрут изменился во время проверки. Проверьте заново');
    return { role, engine: route.engine, requestedModel: route.model, ...proof,
      verdict: result.verdict, conclusion: result.conclusion.trim(), log: invocation.log,
      ...(authorFamily === engineFamily(route.engine) ? { recordNote: 'противовес той же семьи' } : {}) };
  } catch (error) {
    if (error.message.startsWith(route.role + ' (')) throw error;
    reject(route.role, route, error.message);
  } finally { fs.rmSync(invocation.cwd, { recursive: true, force: true }); }
}

async function main(argv) {
  const [command, ...args] = argv;
  const flags = ['role', 'host', 'kind', 'config', 'definition', 'name', 'session-started', 'log', 'transcript', 'turn', 'prompt', 'task', 'mcp-config', 'author-family'];
  flags.push('session', 'target', 'read', 'caller', 'work-started', 'round', 'round-limit', 'delivery-root', 'delivery-issue', 'linear-server');
  if (command === 'second-voice') flags.push('root', 'products-root');
  const { values } = parseArgs({ args, options: { ...Object.fromEntries(flags.map(flag => [flag, { type: 'string' }])),
    probe: { type: 'boolean' }, delegated: { type: 'boolean' }, native: { type: 'boolean' } } });
  const options = { ...values, file: values.config };
  switch (command) {
    case 'render': {
      const route = agentRoute(options);
      if (route.engine !== 'claude') reject(options.role, route, 'определения Claude требуют модель Claude');
      const source = fs.readFileSync(options.definition, 'utf8');
      let linearServer = normalizeLinearServer(options['linear-server']);
      if (!linearServer) {
        let inWorkbench = false;
        try { inWorkbench = hostKind('render', processBudget()) === 'workbench'; } catch {}
        linearServer = inWorkbench ? 'linear' : detectClaudeLinearServer({ cwd: process.cwd(), configFile: options.file });
      }
      const rendered = renderAgentDefinition(source, route, { linearServer });
      if (options.role === 'qa') requireQaLinearTools(definitionParts(rendered).fields);
      process.stdout.write(rendered);
      break;
    }
    case 'check':
      console.log(JSON.stringify(await prepareAgentLaunch(options)));
      break;
    case 'scout':
      console.log(JSON.stringify(await runClaudeScout(options)));
      break;
    case 'stage-probe':
      console.log(JSON.stringify(await runClaudeStageProbe(options)));
      break;
    case 'second-voice': {
      const result = await runSecondVoice(options);
      console.log(JSON.stringify(result));
      if (result.verdict === 'block') {
        console.error(`${result.role} (${result.requestedModel}): блокер: ${result.conclusion}`);
        process.exitCode = 1;
      }
      break;
    }
    case 'verify': {
      const route = { role: options.role, ...agentRoute(options) };
      const transcript = options.transcript ? parseLog(fs.readFileSync(options.transcript, 'utf8')) : undefined;
      console.log(JSON.stringify(verifyAgentModel(parseLog(fs.readFileSync(options.log, 'utf8')), route, { ...options, transcript })));
      break;
    }
    default:
      throw new Error('Usage: agent-launch.mjs render|check|scout|stage-probe|second-voice|verify --host <host>');
  }
}

if (isMain(import.meta.url)) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

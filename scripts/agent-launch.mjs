#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { checkSettingsModels } from './login-preflight.mjs';
import { packDefaults, readSettings, roleRoute } from './settings.mjs';
import { isMain, streamFailureCause } from './runtime.mjs';

const packRoot = path.resolve(import.meta.dirname, '..');
const kinds = ['code', 'linear', 'web'];
const hosts = ['claude-code', 'codex'];
const shortClaudeModel = /^(sonnet|opus|haiku)$/u;

function definitionParts(text) {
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

export function renderAgentDefinition(text, route) {
  const { lines, body } = definitionParts(text);
  // Leave permissions and body alone.
  const other = lines.filter(line => !/^(model|effort):/u.test(line));
  return ['---', ...other, 'model: ' + route.model, 'effort: ' + route.effort, '---', body].join('\n');
}

export function agentRoute({ role, host, file }) {
  if (!hosts.includes(host)) throw new Error('укажите хост claude-code или codex');
  const defaults = packDefaults(packRoot).models;
  if (role !== 'scout' && !(role?.startsWith('stage-') && Object.hasOwn(defaults.roles, role))) {
    throw new Error('неизвестная роль этапа или разведчика: ' + role);
  }
  let config;
  try {
    config = file ? readSettings({ file }).merged : {};
    return roleRoute(role, config, { host, packRoot });
  } catch (error) {
    const model = config?.models?.roles?.[role]?.model ?? 'модель не разрешена';
    reject(role, { model }, error.message);
  }
}

const reject = (role, route, reason) => { throw new Error(`${role} (${route.model}): ${reason}`); };

function launchMode({ role, kind, host, delegated }, route) {
  if (role !== 'scout') {
    if (route.engine === 'codex') reject(role, route, 'этапы на GPT ещё не выпущены');
    if (host !== 'claude-code') reject(role, route, 'этапы делегированного проекта идут в Claude Code');
    return 'claude-agent';
  }
  if (!kinds.includes(kind)) reject(role, route, 'укажите вид разведчика: code, linear или web');
  if (route.engine === 'claude') {
    return host === 'claude-code' && (delegated || shortClaudeModel.test(route.model)) ? 'claude-agent' : 'claude-cli';
  }
  if (host === 'codex') return 'codex-agent';
  if (!packDefaults(packRoot).models.claudeCodeGptScoutKinds.includes(kind)) {
    reject(role, route, 'разведчик на GPT под Claude Code ещё не выпущен');
  }
  // MONO-586 owns the isolated Codex launch and its per-process rights check.
  reject(role, route, 'для этого вида не установлен запуск GPT под Claude Code');
}

function checkDefinition(options, route) {
  try {
    const stat = fs.statSync(options.definition);
    const { fields } = definitionParts(fs.readFileSync(options.definition, 'utf8'));
    if (fields.get('name') !== options.name || fields.get('model') !== route.model || fields.get('effort') !== route.effort) {
      throw new Error('имя, модель или усилие разошлись с настройками');
    }
    const started = Date.parse(options['session-started']);
    if (!Number.isFinite(started) || stat.mtimeMs >= started) {
      throw new Error('нет подтверждения, что определение загружено в этой сессии');
    }
  } catch (error) {
    reject(options.role, route, 'определение устарело (' + error.message + '). Пересоберите определение и начните новую сессию');
  }
}

export async function prepareAgentLaunch(options, probes = {}) {
  const route = agentRoute(options);
  const mode = launchMode(options, route);
  const checks = await checkSettingsModels([[options.role, route]], { packRoot, ...probes });
  if (checks.errors.length) throw new Error(checks.errors.join('\n'));
  if (checks.warnings.length) throw new Error(checks.warnings.join('\n'));
  if (!isDeepStrictEqual(agentRoute(options), route)) reject(options.role, route, 'маршрут изменился во время проверки. Проверьте запуск заново');
  if (mode === 'claude-agent') checkDefinition(options, route);
  return { role: options.role, ...route, mode };
}

function observedClaudeModel(observed, requested) {
  return observed === requested || (shortClaudeModel.test(requested) && typeof observed === 'string' &&
    observed.startsWith(`claude-${requested}-`));
}

export function verifyAgentModel(events, route, { turn, native = false } = {}) {
  if (route.engine === 'codex') {
    const contexts = events.filter(event => event.type === 'turn_context' && event.payload?.turn_id === turn);
    const context = contexts[0]?.payload;
    if (!turn || contexts.length !== 1 || context.model !== route.model || context.effort !== route.effort) {
      reject(route.role, route, 'журнал хода Codex не подтвердил модель и усилие' +
        (context ? ` (записано ${context.model}, ${context.effort})` : ''));
    }
    return { model: context.model, effort: context.effort, turn };
  }

  const inits = events.filter(event => event.type === 'system' && event.subtype === 'init');
  const init = inits[0];
  const responses = events.filter(event => event.type === 'assistant' && event.message?.model !== '<synthetic>');
  const models = responses.map(event => event.message?.model);
  // Interactive Agent transcripts can have assistant records without a print-mode init.
  const model = init?.model ?? models[0];
  const invalidInit = (!native || inits.length > 0) && (inits.length !== 1 || !init.session_id ||
    responses.some(event => event.session_id !== init.session_id));
  if (invalidInit || !observedClaudeModel(model, route.model) || !models.length || models.some(value => value !== model)) {
    reject(route.role, route, 'запись сессии Claude не подтвердила модель' + (model ? ` (записано ${model})` : ''));
  }
  return { model, session: init?.session_id, evidence: init ? 'init + assistant' : 'assistant' };
}

const linearReads = ['get_issue', 'list_issues', 'list_comments', 'get_project', 'list_projects',
  'get_document', 'list_documents', 'list_issue_statuses', 'get_issue_status'];
const exaReads = ['web_search_exa', 'web_fetch_exa'];
const builtIns = { code: ['Read', 'Glob', 'Grep', 'Bash'], linear: [], web: ['WebSearch', 'WebFetch'] };
const codeCommands = ['Bash(git log *)', 'Bash(gh pr list *)'];
const subscriptionEnv = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'USER', 'LOGNAME',
  'SystemRoot', 'PATHEXT', 'CLAUDE_CONFIG_DIR'];

function scoutPermissions(kind, configFile) {
  const server = { code: null, linear: 'linear', web: 'exa' }[kind];
  let mcp = { mcpServers: {} };
  if (configFile) {
    mcp = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    const names = Object.keys(mcp.mcpServers ?? {});
    if (names.length !== 1 || names[0] !== server) throw new Error('нужен отдельный MCP-файл только для ' + (server ?? 'пустого списка'));
  } else if (kind === 'linear') throw new Error('нет отдельного MCP-файла с существующим подключением Linear');
  const reads = configFile ? (kind === 'linear' ? linearReads : exaReads).map(name => `mcp__${server}__${name}`) : [];
  const allowed = [...builtIns[kind].filter(tool => tool !== 'Bash'), ...reads, ...(kind === 'code' ? codeCommands : [])];
  return { mcp, allowed };
}

export async function runClaudeScout(options) {
  const route = await prepareAgentLaunch(options);
  const { kind } = options;
  if (route.mode !== 'claude-cli') reject(route.role, route, 'для этой роли используйте ' + route.mode);
  let permissions;
  try { permissions = scoutPermissions(kind, options['mcp-config']); }
  catch (error) { reject(route.role, route, error.message); }
  const source = definitionParts(fs.readFileSync(path.join(packRoot, 'agents', kind + '-scout.md'), 'utf8'));
  const args = ['-p', '--verbose', '--output-format', 'stream-json', '--model', route.model, '--effort', route.effort,
    '--setting-sources', '', '--strict-mcp-config', '--mcp-config', options['mcp-config'] ?? JSON.stringify(permissions.mcp),
    '--no-chrome', '--disable-slash-commands', '--permission-mode', 'dontAsk', '--tools', builtIns[kind].join(','),
    '--disallowedTools', source.fields.get('disallowedTools'), '--allowedTools', ...permissions.allowed];
  const env = Object.fromEntries(subscriptionEnv.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  const prompt = fs.readFileSync(options.prompt, 'utf8');
  if (!prompt.trim()) reject(route.role, route, 'файл задания пуст');
  const log = fs.openSync(options.log, 'wx', 0o600);
  let result;
  try {
    result = spawnSync('claude', args, { env, input: source.body + '\n\n' + prompt, encoding: 'utf8',
      timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
    fs.writeFileSync(log, result.stdout ?? '');
  } finally {
    fs.closeSync(log);
  }
  if (result.status !== 0) reject(route.role, route, result.error?.message ?? streamFailureCause(result.stdout) ?? 'Claude Code вернул код ' + result.status);
  const events = parseLog(result.stdout);
  const proof = verifyAgentModel(events, route);
  const end = events.at(-1);
  if (end?.type !== 'result' || end.is_error !== false || !end.result?.trim()) {
    reject(route.role, route, streamFailureCause(result.stdout) ?? 'Claude Code не вернул итог разведчика');
  }
  return { ...proof, result: end.result };
}

const parseLog = text => text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line));

async function main(argv) {
  const [command, ...args] = argv;
  const flags = ['role', 'host', 'kind', 'config', 'definition', 'name', 'session-started', 'log', 'turn', 'prompt', 'mcp-config'];
  const { values } = parseArgs({ args, options: { ...Object.fromEntries(flags.map(flag => [flag, { type: 'string' }])),
    delegated: { type: 'boolean' }, native: { type: 'boolean' } } });
  const options = { ...values, file: values.config };
  switch (command) {
    case 'render': {
      const route = agentRoute(options);
      if (route.engine !== 'claude') reject(options.role, route, 'определения Claude требуют модель Claude');
      process.stdout.write(renderAgentDefinition(fs.readFileSync(options.definition, 'utf8'), route));
      break;
    }
    case 'check':
      console.log(JSON.stringify(await prepareAgentLaunch(options)));
      break;
    case 'scout':
      console.log(JSON.stringify(await runClaudeScout(options)));
      break;
    case 'verify': {
      const route = { role: options.role, ...agentRoute(options) };
      console.log(JSON.stringify(verifyAgentModel(parseLog(fs.readFileSync(options.log, 'utf8')), route, options)));
      break;
    }
    default:
      throw new Error('Usage: agent-launch.mjs render|check|scout|verify --role <role> --host <host>');
  }
}

if (isMain(import.meta.url)) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

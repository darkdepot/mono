// Workbench launch, PreToolUse and completion share one session check.
// The installer owns ready.json, both immutable bundles and the journal.
// This consumer never writes transcripts, answers or session state.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { verifyAgentModel, sessionTranscript } from './agent-launch.mjs';
import { buildWorkbenchRoles, checkWorkbenchRole } from './workbench-roles.mjs';
import { home, root, workerDir, inside, hostKind, currentSession, diagnostic } from './workbench-host.mjs';
import { available, exactCall, helper, need, replay, requireTools, timeline } from './workbench-log.mjs';
import { isWrite } from './workbench-linear.mjs';
import { CONFIG_FILE, readSettings } from './settings.mjs';
import { isMain } from './runtime.mjs';

const pack = path.resolve(import.meta.dirname, '..');
const marker = 'mono-workbench ';
const validId = id => typeof id === 'string' && /^[\w-]+$/.test(id);
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
function bytes(file, before = Infinity) {
  const info = stat(file);
  need(info?.isFile() && fs.realpathSync(file) === file && info.mtimeMs < before,
    'нет обычного файла, подготовленного до старта сессии');
  return fs.readFileSync(file, 'utf8');
}
const json = (file, before) => JSON.parse(bytes(file, before));
const journal = file => bytes(file).split('\n').filter(line => line.trim()).map(line => JSON.parse(line));

function closedInstall() {
  const dir = path.join(root, 'landing/install');
  if (!stat(dir)) return;
  need(fs.realpathSync(dir) === dir, 'неверная папка установки');
  for (const name of fs.readdirSync(dir).filter(file => file.endsWith('.progress.json'))) {
    const progress = json(path.join(dir, name));
    need(['installed', 'rolled-back'].includes(progress.outcome) && !progress.pauseActive, 'установка ещё не завершена');
  }
}

function uniqueDefinition(ctx, name) {
  const file = path.join(ctx.configDir, 'agents', name + '.md');
  const role = checkWorkbenchRole(ctx.bundle, name, bytes(file, ctx.started));
  // Project definitions take precedence. Also catch an alias in a nested
  // agents folder with a different filename but the same frontmatter name.
  const dirs = [path.dirname(file), '/Library/Application Support/ClaudeCode/agents'];
  for (let dir = ctx.cwd; ; dir = path.dirname(dir)) {
    dirs.push(path.join(dir, '.claude/agents'));
    if (dir === home || dir === path.dirname(dir)) break;
  }
  for (const dir of new Set(dirs)) {
    if (!stat(dir)) continue;
    need(fs.realpathSync(dir) === dir, 'неоднозначная папка определений');
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const other = path.join(entry.parentPath, entry.name);
      if (other === file || entry.isDirectory()) continue;
      need(!entry.isSymbolicLink(), 'ссылка в папке определений');
      if (!entry.name.endsWith('.md')) continue;
      const header = bytes(other).split(/\r?\n---\r?\n/u, 1)[0];
      need(entry.name !== name + '.md' && !new RegExp(`^name:\\s*["']?${name}["']?\\s*(?:#.*)?$`, 'mu').test(header),
        'другая версия роли имеет приоритет');
    }
  }
  return { role, file };
}

function sessionContext(requested) {
  const cwd = fs.realpathSync('.');
  const configDir = fs.realpathSync(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'));
  const profile = ['claude', 'claude-depot'].find(p => configDir === path.join(home, '.' + p));
  need(profile, 'неизвестный профиль');
  const session = currentSession(configDir, cwd);
  need(validId(session) && (requested === undefined || requested === session) &&
    (!process.env.CLAUDE_SESSION_ID || process.env.CLAUDE_SESSION_ID === session), 'другая сессия Workbench');
  const file = sessionTranscript(session, cwd, { CLAUDE_CONFIG_DIR: configDir });
  need(file, 'нет журнала текущей сессии');
  const rows = journal(file);
  const started = Date.parse(rows.find(row => row.timestamp)?.timestamp);
  need(Number.isFinite(started) && started <= Date.now(), 'не подтверждено начало сессии');
  const main = timeline(rows, session, cwd);
  need([...main.tools].some(name => name.startsWith('mcp__linear__')), 'пропали инструменты Workbench');
  closedInstall();
  const ready = json(path.join(root, 'workbench/ready.json'), started);
  need(ready.packRoot === pack && (inside(workerDir, cwd) || cwd === ready.productRoot),
    'не совпадает рабочая папка или версия пакета');
  const settings = readSettings({ file: path.join(ready.productRoot, CONFIG_FILE) });
  need(settings.raw.linearTeam === 'Mono', 'другая команда продукта');
  const bundle = buildWorkbenchRoles({ productRoot: ready.productRoot, profile, mode: ready.mode, hookRoot: path.join(root, 'hooks') });
  need(bundle && ready.version === bundle.version && ['work', 'probe'].includes(ready.mode) &&
    ['claude', 'claude-depot'].every(p => /^[a-f\d]{64}$/.test(ready.profiles?.[p])) &&
    ready.profiles[profile] === bundle.fingerprint && bytes(bundle.hook.path, started) === bundle.hook.bytes,
    'устаревший комплект или защита');
  need(!process.env.CLAUDE_CODE_EFFORT_LEVEL && !process.env.CLAUDE_CODE_SUBAGENT_MODEL,
    'переопределена модель или усилие');
  return { bundle, main, file, session, cwd, started, configDir,
    agents: path.join(path.dirname(file), session, 'subagents') };
}

function parentScope(ctx, events, order) {
  need(validId(order.read), 'нет идентификатора чтения родителя');
  if (ctx.bundle.mode === 'probe') need(order.target?.project === 'P-MONO-414' &&
    order.target.projectId === 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0', 'другая цель приватной пробы');
  if (order.target?.create) {
    for (const call of events) {
      if (!['Agent', 'Task'].includes(call.name) || !call.input?.subagent_type?.endsWith('-idea') ||
          !call.input.prompt?.includes(marker)) continue;
      need(!orderFrom(call).target?.create, 'создание уже поручено. Сверьте проект без повторного создания');
    }
  }
  return replay(events, { ...order, id: 'orchestrator', complete: true });
}

function roleFor(bundle, name) {
  const id = Object.keys(bundle.roles).find(key => bundle.roles[key].name === name);
  need(id, 'неизвестная или устаревшая роль');
  return id;
}

function orderFrom(call) {
  const lines = call.input.prompt?.split(/\r?\n/u).filter(line => line.startsWith(marker));
  need(lines?.length === 1, 'нет однозначного поручения родителя');
  const { target, read } = JSON.parse(lines[0].slice(marker.length));
  return { target, read };
}

function child(ctx, agent, name, depth) {
  need(validId(agent), 'нет идентификатора помощника');
  const base = path.join(ctx.agents, 'agent-' + agent);
  if (!stat(base + '.meta.json') || !stat(base + '.jsonl')) {
    throw Object.assign(new Error('нет журнала или метаданных помощника'), { pending: true });
  }
  const meta = json(base + '.meta.json');
  need(meta.spawnDepth === depth && validId(meta.toolUseId) && (!meta.agentType || meta.agentType === name) &&
    (depth === 1 ? !meta.parentAgentId : validId(meta.parentAgentId)), 'не совпал родитель помощника');
  const id = roleFor(ctx.bundle, name);
  const { role, file } = uniqueDefinition(ctx, name);
  const rows = journal(base + '.jsonl');
  const log = timeline(rows, ctx.session, ctx.cwd, agent);
  return { id, agent, log, meta, role, file, path: base + '.jsonl' };
}

function proof(ctx, entry) {
  const { log, agent, role } = entry;
  need(!log.rows.some(row => row.subtype === 'model_refusal_fallback'), 'подмена модели');
  const verified = verifyAgentModel(log.rows, { ...role, engine: 'claude' }, { native: true, agentId: agent });
  need(verified.session === ctx.session && verified.effort === role.effort, 'не подтверждено усилие или сессия');
  requireTools(log, role);
  return verified;
}

function linked(ctx, entry) {
  const { meta, role, id } = entry;
  if (meta.spawnDepth === 1) {
    need(role.helpers.length || id === 'qa', 'помощнику нужен назначенный этап');
    const { call, prior } = exactCall(ctx.main, meta.toolUseId);
    helper(call, role);
    return parentScope(ctx, prior, orderFrom(call));
  }
  const stage = Object.values(ctx.bundle.roles).find(r => r.helpers.includes(role.name));
  need(stage, 'помощник не принадлежит этапу');
  const caller = child(ctx, meta.parentAgentId, stage.name, 1);
  const target = linked(ctx, caller);
  proof(ctx, caller);
  const { call, prior } = exactCall(caller.log, meta.toolUseId);
  helper(call, role);
  return replay(prior, { ...caller, bundle: ctx.bundle, target, complete: true });
}

function inspect(ctx, agent, name, input) {
  const id = roleFor(ctx.bundle, name);
  const depth = ctx.bundle.roles[id].helpers.length || id === 'qa' ? 1 : 2;
  const entry = child(ctx, agent, name, depth);
  const { log, role } = entry;
  const current = input && exactCall(log, input.tool_use_id, input);
  const target = linked(ctx, entry);
  const verified = proof(ctx, entry);
  const events = current ? [...current.prior, current.call] : log.events;
  if (id === 'qa' && ctx.bundle.mode === 'probe') {
    need(events.every(e => e.name !== 'Read' || e.input.file_path === entry.file), 'можно прочитать только своё определение');
  }
  replay(events, { id, role, bundle: ctx.bundle, target, complete: !current,
    mayGreet: id === 'qa' && !log.rows.some(row => row.type === 'user' &&
      JSON.stringify(row.message?.content).includes('mono-qa check: ')) });
  if (current && ['Agent', 'Task'].includes(current.call.name)) uniqueDefinition(ctx, current.call.input.subagent_type);
  closedInstall();
  return { ...verified, path: entry.path, call: entry.meta.toolUseId, target };
}

export async function guard(name, input) {
  try {
    const deadline = performance.now() + 3000;
    need(input.hook_event_name === 'PreToolUse' && validId(input.session_id) && validId(input.tool_use_id) && validId(input.agent_id),
      'нет идентификатора текущего вызова');
    for (;;) {
      try {
        const ctx = sessionContext(input.session_id);
        need(input.cwd === ctx.cwd && input.transcript_path === ctx.file &&
          (!input.agent_type || input.agent_type === name), 'событие относится к другому журналу');
        inspect(ctx, input.agent_id, name, input);
        return;
      } catch (error) {
        if ((!error.pending && !(error instanceof SyntaxError)) || performance.now() >= deadline) throw error;
        await delay(80);
      }
    }
  } catch (error) { throw diagnostic(name, error); }
}

function launch(ctx, options, route) {
  const { bundle, main } = ctx;
  const id = roleFor(bundle, options.name);
  const { role, file } = uniqueDefinition(ctx, options.name);
  need(options.definition && options.file, 'нужны определение роли и настройки продукта');
  need(role.role === options.role && (!options.kind || id.endsWith('-' + options.kind + '-scout')) &&
    role.model === route.model && role.effort === route.effort && path.resolve(options.definition) === file &&
    fs.realpathSync(options.file) === path.join(bundle.productRoot, CONFIG_FILE) &&
    Date.parse(options['session-started']) === ctx.started, 'не совпали роль, файл, настройки или начало сессии');
  if (id === 'qa') need(bundle.mode === 'work' && options.issue === options.target?.issue,
    'нужна рабочая защита QA для назначенной задачи');
  if (role.helpers.length || id === 'qa') {
    available(main, role);
    const current = parentScope(ctx, main.events, { target: options.target, read: options.read });
    need(!current.create || id === 'idea', 'создание доступно только Idea');
  } else {
    const stage = Object.values(bundle.roles).find(r => r.helpers.includes(role.name));
    const caller = child(ctx, options.caller, stage.name, 1);
    proof(ctx, caller);
    const target = linked(ctx, caller);
    replay(caller.log.events, { ...caller, bundle, target, complete: true });
    available(caller.log, role);
  }
}

export function checkLaunch(options, route) {
  try {
    const ctx = sessionContext(options.session);
    launch(ctx, { ...options, target: options.target && JSON.parse(options.target) }, route);
  } catch (error) { throw diagnostic(options.role, error); }
}

export function after({ session, agent, name, call, log, issue }) {
  try {
    const result = inspect(sessionContext(session), agent, name);
    need((!log || path.resolve(log) === result.path) && (issue ? result.target.issue === issue : call === undefined || result.call === call),
      'журнал не относится к поручению');
    return result;
  } catch (error) { throw diagnostic(name, error); }
}

function before(ctx, args, input) {
  const target = JSON.parse(args.target);
  const { bundle, main } = ctx;
  let read = args.read;
  if (read === undefined) {
    const matches = main.events.filter(e => e.type === 'tool_use' && (target.create
      ? e.name === 'mcp__linear__get_team'
      : e.name === 'mcp__linear__get_project' && [target.project, target.projectId].includes(e.input.query)));
    need(matches.length === 1, 'нет однозначного чтения родителя для этого поручения');
    read = matches[0].id;
  }
  const order = { target, read };
  const current = parentScope(ctx, main.events, order);
  if (args.tool) {
    const op = args.tool.slice('mcp__linear__'.length);
    need(!args.role && bundle.mode === 'work' && args.tool === 'mcp__linear__' + op && isWrite(op) &&
      main.tools.has(args.tool), 'нет разрешённой операции встроенного Linear');
    replay([...main.events, { type: 'tool_use', name: args.tool, input, tools: main.tools }],
      { ...order, id: 'orchestrator' });
    return { allowed: true, tool: args.tool };
  }
  need(Object.hasOwn(bundle.roles, args.role), 'неизвестная роль');
  const role = bundle.roles[args.role];
  need(role.helpers.length || args.role === 'qa', 'разведчика запускает только назначенный этап');
  if (args.role === 'qa' && bundle.mode === 'work') need(current.issue && current.issueId, 'нет назначения QA');
  available(main, role);
  need(!current.create || args.role === 'idea', 'создание доступно только Idea');
  const { file } = uniqueDefinition(ctx, role.name);
  return { session: ctx.session, read, name: role.name, definition: file, started: new Date(ctx.started).toISOString(),
    helpers: role.helpers, order: marker + JSON.stringify(order) };
}

if (isMain(import.meta.url)) {
  const [action, ...args] = process.argv.slice(2);
  const keys = ['session', 'target', 'read', 'role', 'tool', 'name', 'agent', 'call'];
  const { values } = parseArgs({ args, options: Object.fromEntries(keys.map(key => [key, { type: 'string' }])) });
  try {
    if (action === 'host') console.log(hostKind());
    else if (action === 'after') console.log(JSON.stringify(after(values)));
    else {
      need(action === 'before', 'укажите host, before или after');
      const ctx = sessionContext(values.session);
      const input = values.tool ? JSON.parse(fs.readFileSync(0, 'utf8')) : null;
      console.log(JSON.stringify(before(ctx, values, input)));
    }
  } catch (error) {
    console.error(action === 'after' ? error.message : diagnostic(values.role || 'orchestrator', error).message);
    process.exitCode = 1;
  }
}

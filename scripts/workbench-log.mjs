// Native Claude evidence. Only assistant tool_use and its matching user
// tool_result can change state. Never search in prompts or returned prose.
import { isDeepStrictEqual } from 'node:util';
import { isWrite, linearScope } from './workbench-linear.mjs';

export const need = (ok, reason) => { if (!ok) throw new Error(reason); };
const linear = 'mcp__linear__';
const calls = row => Array.isArray(row.message?.content) ? row.message.content : [];
const resultText = value => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length === 1 && value[0].type === 'text') return value[0].text;
  throw new Error('неоднозначный ответ Linear');
};

export function timeline(rows, session, cwd, agentId) {
  const tools = new Set(), agents = new Set(), ids = new Set(), results = new Set();
  const events = [];
  for (const row of rows) {
    const delta = row.type === 'attachment' ? row.attachment : row;
    const listing = delta?.type === 'agent_listing_delta', catalog = delta?.type === 'deferred_tools_delta';
    if (!listing && !catalog && !['assistant', 'user'].includes(row.type)) continue;
    need((row.sessionId ?? row.session_id) === session && row.cwd === cwd && (row.agentId ?? undefined) === agentId,
      'другая сессия, папка или помощник в журнале');
    if (listing || catalog) {
      const added = listing ? delta.addedTypes : delta.addedNames;
      const removed = listing ? delta.removedTypes : delta.removedNames;
      const set = listing ? agents : tools;
      need(Array.isArray(added) && Array.isArray(removed) && [...added, ...removed].every(v => typeof v === 'string'),
        'не удалось сверить изменения каталога');
      for (const name of removed) set.delete(name);
      for (const name of added) {
        need((!set.has(name) && !removed.includes(name)) || !name.startsWith('mono-mono-wb-'), 'неоднозначное определение роли');
        set.add(name);
      }
      continue;
    }
    for (const part of calls(row)) {
      if (row.type === 'assistant' && part.type === 'tool_use') {
        need(part.id && !ids.has(part.id) && row.message.model !== '<synthetic>', 'неоднозначный вызов');
        ids.add(part.id);
        events.push({ ...part, tools: new Set(tools), agents: new Set(agents), row });
      } else if (row.type === 'user' && part.type === 'tool_result') {
        need(part.tool_use_id && !results.has(part.tool_use_id), 'неоднозначный результат вызова');
        results.add(part.tool_use_id);
        events.push(part);
      }
    }
  }
  return { rows, events, tools, agents };
}

export function exactCall(log, id, input) {
  const index = log.events.findIndex(event => event.type === 'tool_use' && event.id === id);
  if (index === -1) throw Object.assign(new Error('текущий вызов ещё не появился в журнале'), { pending: true });
  const call = log.events[index];
  if (input) {
    // Workbench supplies this one default to the hook after logging ToolSearch.
    const implicit = call.name === 'ToolSearch' && !Object.hasOwn(call.input, 'max_results') &&
      input.tool_input?.max_results === 5;
    const expected = implicit ? { ...call.input, max_results: 5 } : call.input;
    need(call.name === input.tool_name && isDeepStrictEqual(expected, input.tool_input) &&
      !log.events.some(event => event.tool_use_id === id), 'аргументы или имя текущего вызова изменились');
  }
  return { call, prior: log.events.slice(0, index) };
}

export function available(catalog, role) {
  need(catalog.agents.has(role.name), 'нет точного имени в списке вызывающей стороны');
  requireTools(catalog, role);
}

export function requireTools(catalog, role) {
  for (const name of role.tools) {
    if (name.startsWith('mcp__') && !role.optionalTools.includes(name)) {
      need(catalog.tools.has(name), 'нет обязательного инструмента ' + name);
    }
  }
}

export function helper(call, role) {
  const args = call.input;
  need(['Agent', 'Task'].includes(call.name) && args.subagent_type === role.name &&
    !['model', 'effort', 'resume', 'isolation', 'mode'].some(key => Object.hasOwn(args, key)),
  'чужой помощник или переопределение запуска');
  available(call, role);
}

function search(call, role, ready, initial) {
  const query = call.input.query;
  need(typeof query === 'string' && query.startsWith('select:'), 'нужна точная загрузка схемы ToolSearch');
  for (const name of query.slice(7).split(',')) {
    need(role.tools.includes(name) && call.tools.has(name) &&
      (ready || name === linear + initial),
    'схема инструмента вне поручения');
  }
}

// Replaying through the *current* call prevents a later response authorizing
// an earlier action. The parent starts at the exact read named in its order.
export function replay(events, { target, id, role, read, bundle, complete = false, mayGreet = false }) {
  const parent = id === 'orchestrator';
  const linked = parent || role.tools.some(name => name.startsWith(linear));
  const scope = linked && linearScope(target, id);
  const ready = () => !linked || scope.ready();
  const pending = new Map();
  let started = !parent, used = false;
  for (const event of events) {
    if (event.type === 'tool_result') {
      const call = pending.get(event.tool_use_id);
      if (!call) continue;
      pending.delete(event.tool_use_id);
      need(!event.is_error, 'Linear отказал. Сверьте результат чтением без повторной записи');
      scope.result(call.name.slice(linear.length), call.input, JSON.parse(resultText(event.content)));
      continue;
    }
    const { name, input } = event;
    if (!started) {
      if (target.create && name === linear + 'save_project' && !Object.hasOwn(input, 'id')) {
        throw new Error('создание уже запрошено. Сначала сверьте состояние без повтора');
      }
      if (event.id !== read) continue;
      need(name === linear + (target.create ? 'get_team' : 'get_project'), 'нужно собственное чтение встроенного Linear');
      started = true;
    }
    if (parent && !name.startsWith(linear)) continue;
    if (!parent) {
      // Native completion is a control message, never a helper or MCP grant.
      if (name === 'SubagentHandback') {
        need((ready() || id === 'qa' && !used) && !pending.size, 'нет подтверждения перед возвратом');
        continue;
      }
      used = true;
      need(role.tools.includes(name), 'операция вне разрешений роли');
      requireTools(event, role);
    }
    if (name === 'ToolSearch') {
      search(event, role, ready(), linked && scope.initial());
    } else if (name.startsWith(linear)) {
      need(event.tools.has(name), 'инструмент отсутствует в текущем подключении');
      const op = name.slice(linear.length);
      need(!pending.size || (!isWrite(op) && [...pending.values()].every(c => !isWrite(c.name.slice(linear.length)))),
        'нет результата предыдущего вызова. Перечитайте состояние без повтора');
      scope.check(op, input);
      pending.set(event.id, event);
    } else {
      need(ready() && !pending.size, 'сначала подтвердите цель чтением Linear');
      if (name === 'Agent' || name === 'Task') {
        need(role.helpers.includes(input.subagent_type), 'чужой помощник');
        const child = Object.values(bundle.roles).find(r => r.name === input.subagent_type);
        helper(event, child);
      }
    }
  }
  if (complete && !(mayGreet && !used)) {
    need(started && ready() && !pending.size, 'нет успешного чтения или завершения записи Linear. Сверьте состояние без повтора');
  }
  return linked ? scope.target() : target;
}

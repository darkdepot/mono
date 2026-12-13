// Workbench launch, PreToolUse and completion share one session check.
// The installer owns ready.json, both immutable bundles and the journal.
// This consumer never writes transcripts, answers or session state.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { verifyAgentModel, sessionTranscript } from './agent-launch.mjs';
import { buildWorkbenchRoles, checkWorkbenchRole } from './workbench-roles.mjs';
import { home, root, workerDir, inside, hostKind, currentSession, diagnostic } from './workbench-host.mjs';
import { userText, successfulHandback, verifyReadback, available, exactCall, helper, need, replay, parentReads, requireTools, timeline } from './workbench-log.mjs';
import { formatQaPublication, readQaLaunch, checkWorkbenchPublication } from './qa-publication.mjs';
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

export function closedInstall(state = root) {
  const dir = path.join(state, 'landing/install');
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
  checkPriority(ctx, [name]);
  return { role, file };
}

export function verifyWorkbenchBundle(ctx) {
  const { bundle, configDir, started } = ctx;
  need(bytes(bundle.hook.path, started) === bundle.hook.bytes, 'устаревший комплект или защита');
  const names = Object.values(bundle.roles).map(role => role.name);
  for (const name of names) {
    const file = path.join(configDir, 'agents', name + '.md');
    checkWorkbenchRole(bundle, name, bytes(file, started));
  }
  checkPriority(ctx, names);
}

function checkPriority(ctx, names) {
  // Project definitions take precedence. Also catch an alias in a nested
  // agents folder with a different filename but the same frontmatter name.
  const agents = path.join(ctx.configDir, 'agents');
  const dirs = [agents, '/Library/Application Support/ClaudeCode/agents'];
  for (let dir = ctx.cwd; ; dir = path.dirname(dir)) {
    dirs.push(path.join(dir, '.claude/agents'));
    if (dir === home || dir === path.dirname(dir)) break;
  }
  for (const dir of new Set(dirs)) {
    if (!stat(dir)) continue;
    need(fs.realpathSync(dir) === dir, 'неоднозначная папка определений');
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      const other = path.join(entry.parentPath, entry.name);
      if (entry.isDirectory()) continue;
      need(!entry.isSymbolicLink(), 'ссылка в папке определений');
      if (!entry.name.endsWith('.md')) continue;
      const source = bytes(other);
      // Canonical stages name their own helpers in the hooks. For all
      // other definitions reject ambiguous headers regardless of YAML style.
      const canonical = Object.values(ctx.bundle.roles).find(item => entry.name === item.name + '.md');
      if (dir === agents && canonical?.bytes === source && path.dirname(other) === agents) continue;
      const header = source.split(/\r?\n---\s*(?:\r?\n|$)/u, 1)[0]
        .replace(/\\[ \t]*\r?\n[ \t]*/gu, '')
        .replace(/\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|U([\da-fA-F]{8}))/gu,
          (match, x, u, wide) => String.fromCharCode(parseInt(x ?? u ?? wide, 16)));
      need(!names.some(name => entry.name === name + '.md' || header.includes(name)),
        'другая версия роли имеет приоритет');
    }
  }
}

// A cache may outlive a manual marketplace change. Require the profile's
// installed user entry, not just a matching copy still present on disk.
export function checkWorkbenchProfiles(ready, home, sha) {
  for (const profile of ['claude', 'claude-depot']) {
    const registry = json(path.join(home, '.' + profile, 'plugins/installed_plugins.json'));
    const entries = registry.plugins?.['mono@mono-marketplace']?.filter(row => !row.projectPath);
    need(entries?.length === 1 && entries[0].version === ready.version && entries[0].gitCommitSha === sha &&
      fs.realpathSync(entries[0].installPath) === ready.packRoots[profile],
      'другая версия плагина ' + profile + '. Повторите установку');
  }
}

// The release check and the launch gate both regenerate the pair with
// the current pack and product settings. A private probe can run alone.
export function verifyWorkbenchReady({ ready, state, home, cwd, profile, started }) {
  const settings = readSettings({ file: path.join(ready.productRoot, CONFIG_FILE) });
  need(settings.raw.linearTeam === 'Mono', 'другая команда продукта');
  const pair = ['claude', 'claude-depot'];
  need(['work', 'probe'].includes(ready.mode) && pair.every(p => /^[a-f\d]{64}$/.test(ready.profiles?.[p])),
    'устаревший комплект или защита');
  let selected;
  for (const p of ready.mode === 'probe' ? [profile] : pair) {
    const bundle = buildWorkbenchRoles({ productRoot: ready.productRoot, profile: p,
      mode: ready.mode, hookRoot: path.join(state, 'hooks') });
    need(bundle && ready.version === bundle.version && ready.profiles[p] === bundle.fingerprint,
      'устаревший комплект или защита');
    verifyWorkbenchBundle({ bundle, configDir: path.join(home, '.' + p), started, cwd });
    if (p === profile) selected = bundle;
  }
  if (ready.mode === 'work') {
    need(ready.packRoots && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(ready.version) &&
      ready.packRoot === ready.packRoots.claude, 'устаревший комплект или защита');
    const base = path.join(state, 'landing/install', 'v' + ready.version);
    const progress = json(base + '.progress.json');
    need(isDeepStrictEqual(progress.workbench?.active, ready), 'указатель не совпадает с установкой');
    checkWorkbenchProfiles(ready, home, json(base + '.json').sha);
  }
  return selected;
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
  need((ready.packRoots ? ready.packRoots[profile] : ready.packRoot) === pack && (inside(workerDir, cwd) || cwd === ready.productRoot),
    'не совпадает рабочая папка или версия пакета');
  const bundle = verifyWorkbenchReady({ ready, state: root, home, cwd, profile, started });
  closedInstall();
  need(!process.env.CLAUDE_CODE_EFFORT_LEVEL && !process.env.CLAUDE_CODE_SUBAGENT_MODEL,
    'переопределена модель или усилие');
  return { bundle, main, file, session, cwd, started, configDir,
    agents: path.join(path.dirname(file), session, 'subagents') };
}

function parentScope(ctx, events, order, caller) {
  need(validId(order.read), 'нет идентификатора чтения родителя');
  if (ctx.bundle.mode === 'probe') need(order.target?.project === 'P-MONO-414' &&
    order.target.projectId === 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0', 'другая цель приватной пробы');
  if (order.target?.create) {
    for (const call of events) {
      if (!['Agent', 'Task'].includes(call.name) || !call.input?.subagent_type?.endsWith('-idea') ||
          !call.input.prompt?.includes(marker)) continue;
      const previous = orderFrom(call);
      if (!previous.target?.create) continue;
      need(caller && sameOrder(previous, order), 'создание уже поручено. Сверьте проект без повторного создания');
      const idea = child(ctx, caller, ctx.bundle.roles.idea.name, 1);
      need(idea.meta.toolUseId === call.id && !idea.log.events.some(e => e.name === 'mcp__linear__save_project'),
        'создание уже начато. Сверьте проект без повтора');
      const finished = inspect(ctx, caller, idea.role.name);
      need(sameOrder({ target: finished.target, read: previous.read }, order), 'другое поручение Idea');
    }
  }
  return replay(events, { ...order, id: 'orchestrator', complete: true });
}

function roleFor(bundle, name) {
  const id = Object.keys(bundle.roles).find(key => bundle.roles[key].name === name);
  need(id, 'неизвестная или устаревшая роль');
  return id;
}

// A later owner reply can add exactly one initiative to the original
// creation assignment. Only a parent message to that agent can do so.
function sameOrder(previous, next) {
  if (isDeepStrictEqual(previous, next)) return true;
  return previous.target.create && !previous.target.initiativeId && next.target.initiativeId &&
    isDeepStrictEqual({ ...previous, target: { ...previous.target, initiativeId: next.target.initiativeId } }, next);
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

function exactMessage(row, text) {
  const observed = userText(row);
  return observed === text || observed === 'The coordinator sent a message while you were working:\n' +
    text + '\n\nAddress this before completing your current task.';
}

function delivered(receipt, agent) {
  if (receipt.is_error) return false;
  const content = receipt.content;
  const text = Array.isArray(content) && content.length === 1 && content[0].type === 'text'
    ? content[0].text : content;
  try {
    const result = JSON.parse(text);
    return result.success === true && result.resumedAgentId === agent;
  } catch { return false; }
}

function continuations(parent, call, agent) {
  return parent.events.slice(parent.events.indexOf(call) + 1).filter(e => e.name === 'SendMessage' &&
    [e.input.to, e.input.recipient, e.input.agent_id, e.input.agentId].includes(agent));
}

function terminalAnswer(last, log) {
  if (last.type !== 'assistant' || last.message?.model === '<synthetic>') return false;
  const message = last.message;
  const parts = Array.isArray(message?.content) ? message.content : [];
  const handback = parts.find(p => p.type === 'tool_use' && p.name === 'SubagentHandback');
  if (handback) {
    const reply = log.events.find(e => e.type === 'tool_result' && e.tool_use_id === handback.id);
    need(successfulHandback(reply) && log.events.indexOf(reply) > log.events.findIndex(e => e.id === handback.id),
      'нет успешной передачи отчёта');
  }
  return handback ||
    ((message?.stop_reason == null || message.stop_reason === 'end_turn') &&
      !parts.some(p => p.type === 'tool_use' || p.type === 'server_tool_use') &&
      (parts.some(p => p.type === 'text' && p.text?.trim()) || typeof message?.content === 'string' && message.content.trim()));
}

function deliveries(parent, call, { agent, log }, complete) {
  const sends = continuations(parent, call, agent);
  const first = log.rows.findIndex(row => row.type === 'assistant');
  const tasks = log.rows.flatMap((row, index) => userText(row).trim() ? [index] : []);
  // At most the initial Agent prompt can precede the first response.
  // Account for every other user message once, even consecutive ones.
  const initial = tasks.shift();
  need(initial < first && log.rows[initial].rowSource === 'recorded' &&
    userText(log.rows[initial]) === call.input.prompt, 'начальное поручение не совпадает с вызовом родителя');
  need(tasks.length === sends.length, 'нет передачи следующего поручения от родителя');
  let cursor = -1;
  for (const [i, send] of sends.entries()) {
    const receipt = parent.events.find(e => e.tool_use_id === send.id);
    const text = send.input.message ?? send.input.content;
    // The same instruction can be repeated verbatim. Consume one
    // finished turn before matching each new delivery in the child.
    const boundary = log.rows.findIndex((row, index) => index > cursor && terminalAnswer(row, log));
    cursor = tasks[i];
    need(boundary >= 0 && cursor > boundary && typeof text === 'string' && text.trim() &&
      exactMessage(log.rows[cursor], text) &&
      !(Date.parse(log.rows[cursor].timestamp) < Date.parse(send.row.timestamp)), 'нет подтверждения передачи продолжения');
    // During a synchronous continuation only its own receipt may
    // still be pending. A known refusal never authorizes an action.
    need(receipt ? delivered(receipt, agent) && parent.events.indexOf(receipt) > parent.events.indexOf(send)
      : !complete && send === sends.at(-1), 'нет успешной передачи продолжения');
  }
}

function finished(parent, call, { log, meta }) {
  const result = parent.events.find(e => e.type === 'tool_result' && e.tool_use_id === call.id);
  const last = log.rows.findLast(row => row.type === 'assistant');
  need(log.rows.indexOf(last) > log.rows.findLastIndex(row => userText(row).trim()),
    'нет ответа на последнее поручение');
  need((meta.finished === undefined || meta.finished === true) && result && !result.is_error && parent.events.indexOf(result) > parent.events.indexOf(call) &&
    terminalAnswer(last, log), 'нет успешного завершения помощника');
  const handback = log.events.find(e => e.row === last && e.name === 'SubagentHandback');
  return handback ? log.events.find(e => e.tool_use_id === handback.id).row : last;
}

function linked(ctx, entry, expected) {
  const { meta, role, id } = entry;
  if (meta.spawnDepth === 1) {
    need(role.helpers.length || id === 'qa', 'помощнику нужен назначенный этап');
    const { call, prior } = exactCall(ctx.main, meta.toolUseId);
    helper(call, role);
    let order = orderFrom(call);
    if (id === 'idea' && order.target.create) {
      for (const send of continuations(ctx.main, call, entry.agent)) {
        const prompt = send.input.message ?? send.input.content;
        if (!prompt?.split(/\r?\n/u).some(line => line.startsWith(marker))) continue;
        const next = orderFrom({ input: { prompt } });
        const index = entry.log.rows.findIndex(row => exactMessage(row, prompt));
        need(index >= 0 && sameOrder(order, next) &&
          !entry.log.events.some(e => e.name === 'mcp__linear__save_project' && entry.log.rows.indexOf(e.row) < index),
          'поручение Idea изменилось после начала создания');
        order = next;
      }
    }
    if (expected) need(isDeepStrictEqual(order, expected), 'журнал другого поручения');
    if (entry.role.tools.some(t => t.startsWith('mcp__linear__'))) {
      need(!ctx.main.events.slice(prior.length).some(e => e.type === 'disconnect'), 'подключение родителя изменилось');
    }
    const target = parentScope(ctx, prior, order);
    const observations = parentReads(ctx.main.events, order.read,
      [call, ...continuations(ctx.main, call, entry.agent)]);
    return { target, call, parent: ctx.main, observations };
  }
  const stage = Object.values(ctx.bundle.roles).find(r => r.helpers.includes(role.name));
  need(stage, 'помощник не принадлежит этапу');
  const caller = child(ctx, meta.parentAgentId, stage.name, 1);
  const { target, observations: rootReads } = linked(ctx, caller, expected);
  proof(ctx, caller);
  deliveries(ctx.main, exactCall(ctx.main, caller.meta.toolUseId).call, caller, false);
  const { call, prior } = exactCall(caller.log, meta.toolUseId);
  helper(call, role, true);
  const usesLinear = role.tools.some(tool => tool.startsWith('mcp__linear__'));
  if (usesLinear) need(!caller.log.events.slice(prior.length).some(e => e.type === 'disconnect'), 'подключение этапа изменилось');
  const assigned = replay(prior, { ...caller, ...(usesLinear && rootReads), bundle: ctx.bundle, target, complete: true });
  if (!usesLinear) return { target: assigned, call, parent: caller.log };
  const observations = parentReads(caller.log.events, null, [call, ...continuations(caller.log, call, entry.agent)]);
  // A scout has two ancestors. Keep the stage's own observations and
  // recheck the coordinator even when the stage has not yet resumed.
  observations.concurrent.push(...rootReads.turns.flat(), ...rootReads.concurrent);
  return { target: assigned, call, parent: caller.log, observations };
}

function checkQa(ctx, entry, call, current, expectedLaunch, publication) {
  const [marker, binding] = call.input.prompt.split(/\r?\n/u);
  const id = /^mono-qa launch: ([\da-f-]+)$/.exec(marker)?.[1];
  const [, scope, head] = /^mono-qa scope: (task|project) ([a-f\d]{40})$/.exec(binding) ?? [];
  const order = orderFrom(call);
  need(id && scope && head && /^MONO-\d+$/.test(order.target.issue), 'нет привязки к запуску QA');
  const identity = { root, issue: order.target.issue, head, scope, launchId: id };
  const launch = readQaLaunch(identity);
  need(launch.agent === entry.role.name && launch.workbench?.session === ctx.session &&
    isDeepStrictEqual(launch.workbench.order, order) && (!expectedLaunch || expectedLaunch.id === launch.id),
    'другое поручение QA');
  const rows = entry.log.rows;
  const instructions = rows.slice(0, current ? rows.indexOf(current.call.row) : rows.length)
    .filter(row => userText(row).trim());
  const messages = instructions.map(userText);
  const matches = prompt => exactMessage(instructions.at(-1), prompt);
  if (publication) need(matches(publication.prompt), 'нет поручения подтверждаемого хода публикации QA');
  need(messages.some(m => m.split(/\r?\n/u)[0] === marker), 'нет запуска в журнале QA');
  const assigned = messages.slice(1).some(m => m.split(/\r?\n/u).includes('mono-qa check: ' + id) &&
    m.split(/\r?\n/u).includes('mono-qa video: ' + (launch.mainVideo ?? launch.videoOmissionReason)) && /\bmono:qa\b/u.test(m));
  if (current && current.call.name !== 'SubagentHandback') {
    need(assigned, 'нет полного задания QA');
    const op = current.call.name.slice('mcp__linear__'.length);
    if (isWrite(op) && entry.role.tools.includes(current.call.name)) checkWorkbenchPublication(identity, launch, entry.agent, op, current.call.input, matches);
  }
  function checkPut(event, prepared) {
    if (event === current?.call) checkWorkbenchPublication(identity, launch, entry.agent, 'prepare_attachment_upload', prepared, matches);
  }
  return { launch, mayGreet: !assigned, publicationBody: () => formatQaPublication(identity), checkPut };
}

function inspect(ctx, agent, name, input, expected, launch, publication, reconcile) {
  const id = roleFor(ctx.bundle, name);
  const depth = ctx.bundle.roles[id].helpers.length || id === 'qa' ? 1 : 2;
  const entry = child(ctx, agent, name, depth);
  const { log, role } = entry;
  const current = input && exactCall(log, input.tool_use_id, input);
  const { target, call, parent, observations } = linked(ctx, entry, expected);
  const verified = proof(ctx, entry);
  const events = current ? [...current.prior, current.call] : log.events;
  const qa = id === 'qa' && ctx.bundle.mode === 'work' && checkQa(ctx, entry, call, current, launch, publication);
  replay(events, { id, role, bundle: ctx.bundle, target, ...observations, complete: !current, reconcile, ...qa });
  if (ctx.bundle.mode === 'probe') {
    need(events.every(e => !['Glob', 'Grep'].includes(e.name) && (e.name !== 'Read' || e.input.file_path === entry.file)),
      'можно прочитать только своё определение');
  }
  deliveries(parent, call, entry, !current);
  const last = !current && finished(parent, call, entry);
  if (publication) {
    // SendMessage can acknowledge delivery while the tester is still
    // working. Require calls made after both delivery and the final reply.
    const send = continuations(parent, call, agent).at(-1);
    need(send && last, 'нет передачи поручения QA');
    const receipt = parent.events.findIndex(e => e.tool_use_id === send.id);
    need(receipt >= 0, 'нет квитанции передачи поручения QA');
    const end = Date.parse(last.timestamp);
    const independent = parent.events.slice(receipt + 1).filter(event =>
      event.type !== 'tool_use' || Date.parse(event.row.timestamp) > end);
    verifyReadback(events, publication, launch, independent, target);
  }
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
  if (id === 'qa') need(bundle.mode === 'work' && options.session === ctx.session && options.issue === options.target?.issue,
    'нужна рабочая защита QA для назначенной задачи');
  if (role.helpers.length || id === 'qa') {
    available(main, role);
    const current = parentScope(ctx, main.events, { target: options.target, read: options.read }, options.caller);
    need(!current.create || id === 'idea', 'создание доступно только Idea');
  } else {
    const stage = Object.values(bundle.roles).find(r => r.helpers.includes(role.name));
    const caller = child(ctx, options.caller, stage.name, 1);
    proof(ctx, caller);
    const { target, call, observations } = linked(ctx, caller);
    deliveries(ctx.main, call, caller, false);
    replay(caller.log.events, { ...caller, ...observations, bundle, target, complete: true });
    available(caller.log, role, true);
  }
}

export function checkLaunch(options, route) {
  try {
    const ctx = sessionContext(options.session);
    launch(ctx, { ...options, target: options.target && JSON.parse(options.target) }, route);
  } catch (error) { throw diagnostic(options.role, error); }
}

export function after({ session, agent, name, call, log, launch, target, read, publication, reconcile }) {
  try {
    const ctx = sessionContext(session);
    const expected = launch?.workbench?.order ?? { target: target && JSON.parse(target), read };
    need(expected.target && validId(expected.read), 'нужны цель и чтение текущего поручения');
    const result = inspect(ctx, agent, name, null, expected, launch, publication, reconcile);
    need((!log || path.resolve(log) === result.path) && (call === undefined || result.call === call),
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
      : target.projectId === null ? e.name === 'mcp__linear__get_issue' && [target.issue, target.issueId].includes(e.input.id)
      : e.name === 'mcp__linear__get_project' && [target.project, target.projectId].includes(e.input.query)));
    need(matches.length === 1, 'нет однозначного чтения родителя для этого поручения');
    read = matches[0].id;
  }
  const order = { target, read };
  const current = parentScope(ctx, main.events, order, args.tool ? undefined : args.caller);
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
  const keys = ['session', 'target', 'read', 'role', 'tool', 'name', 'agent', 'call', 'caller'];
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

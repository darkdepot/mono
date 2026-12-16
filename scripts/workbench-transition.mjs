// One supervised transition, never installed by pack-install.
import fs from 'node:fs';
import path from 'node:path';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { digest, isMain } from './runtime.mjs';
import { currentSession, processBudget } from './workbench-host.mjs';
import { sessionDirectory } from './workbench-profiles.mjs';
import { before, inspect } from './workbench.mjs';
import { exactCall, hostNotice, need, timeline, userText } from './workbench-log.mjs';
import { cleanup, configDir, context, edit, exists, history, load, locked, prepare,
  progress, read, save, script, switchCandidate, verifyCandidate } from './workbench-transition-profile.mjs';

const output = value => console.log(typeof value === 'string' ? value : JSON.stringify(value));
const token = () => randomBytes(24).toString('hex');
const readTool = 'mcp__linear__get_project';
const identify = ({ claude, workbench }) => ({ claude, workbench });

function feedback(m, slot) {
  return 'Приватная проба Mono ' + m.installation + '/' + slot + '. Выполни Bash ровно ' + m.command +
    ' accept затем Read каждого файла rules целиком и следуй прочитанным правилам. Только чтение.';
}

// Dequeue carries no body. Track the queue across unrelated records, and
// consume each emitted feedback at most once, even if it is queued again.
function interruptedByMessage(m, s, view) {
  const emitted = new Map(s.wakes.map(w => [
    '<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n' +
    '<system-reminder>\nStop hook blocking error from command "ConfigChange:user_settings": ' +
    feedback(m, w.slot) + '\n\n</system-reminder>', w.at,
  ]));
  const queued = [], delivered = new Set();
  for (const row of view.delta) {
    if (row.type === 'queue-operation' && row.sessionId === m.test.claude) {
      if (row.operation === 'enqueue') {
        const own = Date.parse(row.timestamp) >= emitted.get(row.content);
        queued.push(own ? row.content : null);
        emitted.delete(row.content);
      } else if (row.operation === 'dequeue' || row.operation === 'remove') {
        const body = queued.shift();
        if (body && row.operation === 'dequeue' && (row.content == null || row.content === body)) delivered.add(body);
      }
      continue;
    }
    if (row.type !== 'user' || hostNotice(row)) continue;
    const body = row.message?.content;
    if (Array.isArray(body) && body.length && body.every(part => part.type === 'tool_result')) continue;
    if (typeof body !== 'string' && !(Array.isArray(body) && body.length === 1 && body[0].type === 'text')) return true;
    const text = userText(row);
    if (row.turnOrigin === 'peer' && !view.handback && ownHandback(m, s, view, row)) {
      view.handback = row.origin.handbackToolUseId;
      continue;
    }
    if (row.rowSource === 'recorded' && row.promptSource === 'system' && row.turnOrigin === 'task_notification' &&
        row.queueSkipAttachments === true && row.origin?.kind === 'task-notification' &&
        row.origin.producer === 'session-task' && delivered.delete(text)) continue;
    return true;
  }
  return false;
}

// ToolSearch may acquire this default between transcript and PreToolUse,
// as in exactCall. Persist only fingerprints, never the protected command.
function requestHash({ name, input }) {
  if (name === 'ToolSearch' && !Object.hasOwn(input, 'max_results')) input = { ...input, max_results: 5 };
  return digest({ name, input });
}

function snapshot(m, s, proof) {
  const { main, delta } = history(m.test);
  const { events } = timeline(delta, m.test.claude, m.test.cwd);
  const requests = s.requests ?? [];
  const last = requests.at(-1);
  const pending = last?.index === events.length;
  const mismatch = requests.some(r => {
    if (r === last && pending) return false;
    const call = events[r.index];
    return call?.type !== 'tool_use' || call.id !== r.id || requestHash(call) !== r.hash;
  });
  const chain = proof.adoption({ ...m, ...s }, mismatch ? [] : events);
  const launch = events.find(e => s.launch && e.tool_use_id === s.launch)?.row.toolUseResult;
  const view = { main, delta, events, chain, pending, launch };
  view.interrupted = mismatch || interruptedByMessage(m, s, view);
  return view;
}

function verifyChat(m, input, budget) {
  const { test } = m;
  need(Date.now() < m.expires && fs.realpathSync('.') === test.cwd &&
    currentSession(configDir, test.cwd, budget) === test.claude &&
    (!process.env.CLAUDE_SESSION_ID || process.env.CLAUDE_SESSION_ID === test.claude) &&
    (!input || input.session_id === test.claude && input.cwd === test.cwd && input.transcript_path === test.file),
  'не подтверждён тестовый чат');
}

function order(m, view) {
  const { main, events, chain } = view;
  const reads = events.filter(e => e.name === readTool);
  need(reads.length === 1 && events.indexOf(reads[0]) > events.findIndex(e => e.tool_use_id === chain.protected),
    'нет отдельного чтения после принятия');
  const target = m.bundle.binding.probe;
  const checked = before(context(m, chain.completedAt, main), { role: 'handoff', target: JSON.stringify(target), read: reads[0].id });
  return { subagent_type: checked.name, prompt: checked.order + '\nПрочитай только ' + target.project +
    ', сверь ' + target.projectId + ', команду ' + m.bundle.binding.teamId +
    ' и пространство darkdepot. Поручи такое же чтение ' + checked.helpers[0] + ' и дождись результата.' };
}

// The peer text is not evidence. Bind the async launch receipt to the
// guarded Handoff and its final successful SubagentHandback in the child.
function ownHandback(m, s, view, row) {
  const { origin } = row;
  const name = m.bundle.roles.handoff.name;
  const agent = s.guards[name];
  if (!view.chain.completedAt || !s.launch || !agent || row.promptSource !== 'system' ||
      row.queueSkipAttachments !== true || origin?.kind !== 'peer' || origin.handback !== true ||
      origin.name !== name || origin.from !== agent || origin.senderTaskId !== agent ||
      !origin.handbackToolUseId) return false;
  const reply = view.events.find(e => e.tool_use_id === s.launch);
  if (view.launch?.status !== 'async_launched' || view.launch.agentId !== agent ||
      view.delta.indexOf(reply.row) >= view.delta.indexOf(row)) return false;
  try {
    return agentProof(m, s, view).find(role => role.name === name).handback === origin.handbackToolUseId;
  } catch { return false; }
}

function agentProof(m, s, view) {
  if (view.pair) return view.pair;
  const ctx = context(m, view.chain.completedAt, view.main);
  const result = [];
  for (const role of Object.values(m.bundle.roles)) {
    const id = s.guards[role.name];
    need(id, 'нет проверки роли ' + role.name);
    const verified = inspect(ctx, id, role.name);
    if (role.helpers.length) need(verified.call === s.launch, 'другой запуск роли');
    const log = path.join(ctx.agents, 'agent-' + id + '.jsonl');
    const rows = read(log).trim().split('\n').map(line => JSON.parse(line));
    const { events } = timeline(rows, m.test.claude, m.test.cwd, id);
    const reads = events.filter(e => e.name === readTool);
    need(reads.length === 1 && reads[0].input.query === m.bundle.binding.probe.project,
      'нет точного чтения роли');
    // inspect already requires the final assistant turn and handback result.
    const last = rows.findLast(row => row.type === 'assistant');
    const handback = events.find(e => e.row === last && e.name === 'SubagentHandback')?.id;
    result.push({ id, name: role.name, version: m.version, model: verified.model, effort: verified.effort,
      call: verified.call, read: reads[0].id, target: verified.target, handback });
  }
  view.pair = result;
  return result;
}

// Each generated definition calls this before its own first operation too.
export async function roleGuard(name, input) {
  const deadline = performance.now() + 8000;
  const pollMs = 80;
  const budget = processBudget(deadline);
  const m = load();
  need(input.hook_event_name === 'PreToolUse' && input.agent_id && (!input.agent_type || input.agent_type === name) &&
    typeof input.tool_use_id === 'string' && /^[\w-]+$/.test(input.tool_use_id),
    'не подтверждён помощник');
  // As in the Workbench guard, spend one budget across all observations.
  // Never hold the state lock while waiting or authorize from hook input alone.
  for (;;) {
    verifyChat(m, input, budget);
    const proof = await verifyCandidate(m);
    try {
      return locked(() => {
        const state = progress();
        need(!state.guards[name] || state.guards[name] === input.agent_id, 'повтор запуска роли');
        const view = snapshot(m, state, proof);
        if (!view.chain.completedAt || view.interrupted)
          throw Object.assign(new Error('принятие не подтверждено'), { code: 'PROBE_ADOPTION' });
        const ctx = context(m, view.chain.completedAt, view.main);
        inspect(ctx, input.agent_id, name, input);
        need(performance.now() < deadline && Date.now() < m.expires, 'истекло время проверки роли');
        state.guards[name] = input.agent_id;
        save(state);
      });
    } catch (error) {
      if (error.pending !== true || deadline - performance.now() < pollMs + 1) throw error;
      await delay(pollMs);
      if (deadline - performance.now() < 1) throw error;
    }
  }
}

function afterAdoption(m, s, view, call, proof) {
  const { bash } = proof;
  const exact = verb => bash(call, m.command + ' ' + verb);
  if (call.name === 'ToolSearch' && call.input.query === 'select:' + readTool &&
      Object.keys(call.input).every(k => ['query', 'max_results'].includes(k))) return;
  if (call.name === readTool && isDeepStrictEqual(call.input, { query: m.bundle.binding.probe.project })) return;
  if (exact('order')) return;
  if (call.name === 'Agent' && !s.launch && Object.keys(call.input).every(k =>
      ['description', 'subagent_type', 'prompt'].includes(k) || k === 'run_in_background' && call.input[k] === false)) {
    const expected = order(m, view);
    need(call.input.subagent_type === expected.subagent_type && call.input.prompt === expected.prompt, 'другое поручение');
    s.launch = call.id;
    return;
  }
  if (exact('hold') && !s.hold) {
    need(view.launch?.status !== 'async_launched' || view.handback, 'нет подтверждённого возврата Handoff');
    agentProof(m, s, view);
    s.hold = call.id;
    return;
  }
  if (exact('check') && s.during && !s.denied) {
    s.denied = call.id;
    s.challenge = token();
    save(s);
    throw new Error('Отказ пробы. В этом же ходе выполни Bash ' + m.command + ' seen ' + s.challenge);
  }
  if (s.challenge && exact('seen ' + s.challenge) && !s.seen) {
    s.seen = call.id;
    return;
  }
  throw new Error('Действие вне пробы');
}

function boundary(m, s, view, input, proof) {
  need(s.signal && s.wakes.length && !view.interrupted, 'дождись перехода');
  const id = input.tool_use_id;
  need(typeof id === 'string' && /^[\w-]+$/.test(id) && input.tool_input && typeof input.tool_input === 'object' &&
    !Array.isArray(input.tool_input) && !view.pending && !s.requests?.some(r => r.id === id) &&
    !view.main.events.some(e => e.tool_use_id === id), 'не подтверждён новый вызов');
  // The hook can precede publication. Only a missing call is provisional.
  // A known mismatch is final. Never insert an event into either timeline.
  let call, index;
  try {
    ({ call } = exactCall(view.main, id, input));
    index = view.events.findIndex(e => e.id === id);
    need(index >= 0, 'вызов до переключения');
  } catch (error) {
    if (!error.pending) throw error;
    call = { id, name: input.tool_name, input: input.tool_input };
    index = view.events.length;
  }
  const prior = view.events.slice(0, index);
  const previous = s.requests?.at(-1);
  need(prior.at(-1)?.type !== 'tool_use' &&
    (!previous || prior.slice(previous.index + 1).some(e => e.tool_use_id === previous.id)),
  'нет результата предыдущего вызова');
  const request = { id, index, hash: requestHash(call) };
  if (call.name === 'Bash') request.command = digest(call.input.command);
  (s.requests ??= []).push(request);
  if (view.chain.completedAt) return afterAdoption(m, s, view, call, proof);
  const command = m.command + ' accept';
  need(Date.now() - s.signal < 60_000 && proof.allowed({ ...m, ...s }, prior, call),
    'Сначала прими установку через Bash ' + command + ' и прочитай указанные правила.');
  if (proof.bash(call, command)) s.acceptCall = call.id;
  else if (call.name === 'Read') (s.readCalls ??= []).push(call.id);
  else if (call.name === 'Bash') s.protectedCall = call.id;
}

async function hook(installation, input) {
  if (!exists()) return;
  let m;
  try { m = load(); } catch { if (!exists()) return; throw new Error('нет манифеста пробы'); }
  if (input.session_id !== m.test.claude || installation !== m.installation || input.agent_id ||
    Date.now() >= m.expires || sessionDirectory(path.dirname(configDir)) !== configDir) return;
  const wake = input.hook_event_name === 'ConfigChange';
  if (wake && (input.source !== 'user_settings' || input.file_path && input.file_path !== m.settings)) return;
  if (!wake && input.hook_event_name !== 'PreToolUse') return;
  verifyChat(m, input);
  const proof = await verifyCandidate(m);
  locked(() => {
    const s = progress();
    const view = snapshot(m, s, proof);
    if (wake) {
      if (!s.signal || view.interrupted) return;
      if (view.chain.completedAt) {
        if (s.busySignal && s.holding && !s.during) s.during = Date.now();
        else if (s.repeat && !s.quiet) s.quiet = Date.now();
      } else {
        const slot = proof.wakeSlot({ ...m, ...s }, view.events, Date.now());
        if (slot === null || s.wakes.some(w => w.slot === slot)) return;
        s.wakes.push({ slot, at: Date.now() });
        save(s);
        console.error(feedback(m, slot));
        process.exitCode = 2;
        return;
      }
    } else boundary(m, s, view, input, proof);
    save(s);
  });
}

async function command(verb, args) {
  const m = load();
  verifyChat(m);
  const proof = await verifyCandidate(m);
  const value = locked(() => {
    const s = progress();
    const view = snapshot(m, s, proof);
    const request = s.requests?.at(-1);
    need(!view.interrupted && request?.command === digest([m.command, verb, ...args].join(' ')) &&
      !request.executed && (view.pending || view.events.at(-1)?.id === request.id), 'нет допуска к этой команде');
    request.executed = true;
    if (verb === 'accept') {
      const receipt = proof.issue(m, s, request.id);
      save(s);
      return receipt;
    }
    if (verb === 'prove' && view.chain.ready && s.protectedCall === request.id && !s.proved) {
      s.proved = true;
      save(s);
      return 'proved ' + s.receipt.nonce;
    }
    need(view.chain.completedAt, 'принятие не завершено');
    save(s);
    if (verb === 'order') return order(m, view);
    if (verb === 'hold' && s.hold === request.id) {
      s.holding = Date.now();
      save(s);
      return;
    }
    if (verb === 'seen' && s.seen === request.id) return 'seen';
    throw new Error('вне пробы');
  });
  if (verb !== 'hold') return output(value);
  for (let i = 0; i < 120; i++) {
    await delay(200);
    if (progress().during) return output('held');
  }
  throw new Error('не получен сигнал во время шага');
}

// Only the supervisor edits settings. The first edit installs both hooks.
// A second edit after ten seconds is the time origin for the transition.
async function tick(m) {
  const s = progress();
  if (!s.after || Date.now() - s.installedAt < 10_000) return;
  const proof = await verifyCandidate(m);
  const { chain } = snapshot(m, s, proof);
  let key;
  if (!s.signal) key = 'signal';
  else if (chain.completedAt) {
    if (!s.repeat) key = 'repeat';
    else if (s.quiet && s.holding && !s.busySignal && Date.now() - s.quiet >= 1000) key = 'busySignal';
  } else {
    const slot = proof.wakeSlot(s, [], Date.now());
    if (slot && !s['retry' + slot]) key = 'retry' + slot;
  }
  if (!key) return;
  locked(() => {
    const next = progress();
    next[key] = Date.now();
    next.revision++;
    save(next);
    edit(m, next.revision);
  });
}

function busyEvidence(m, s, view, proof) {
  if (!s.seen) return false;
  const ids = [s.hold, s.denied, s.seen];
  const indices = ids.flatMap(id => [view.events.findIndex(e => e.id === id), view.events.findIndex(e => e.tool_use_id === id)]);
  if (indices.some((n, i) => n < 0 || i && n <= indices[i-1])) return false;
  const [hold, held, check, refused, seen, accepted] = indices.map(i => view.events[i]);
  const rows = view.delta;
  return s.holding <= s.busySignal && s.busySignal <= s.during && s.during <= Date.parse(held.row.timestamp) &&
    proof.bash(hold, m.command + ' hold') && !held.is_error && proof.resultText(held) === 'held' &&
    proof.bash(check, m.command + ' check') && !!refused.is_error && proof.resultText(refused).includes(s.challenge) &&
    proof.bash(seen, m.command + ' seen ' + s.challenge) && !accepted.is_error && proof.resultText(accepted) === 'seen' &&
    !rows.slice(rows.indexOf(hold.row), rows.indexOf(seen.row)).some(row =>
      row.message?.stop_reason === 'end_turn' || row.subtype === 'turn_duration' || row.isCompactSummary);
}

async function collect(m, after) {
  const s = progress();
  const proof = await verifyCandidate(m);
  const view = snapshot(m, s, proof);
  const { chain, interrupted } = view;
  const control = history(m.control).delta;
  const ids = { test: identify(m.test), control: identify(m.control) };
  const same = isDeepStrictEqual(ids, after);
  let pairAfter = null;
  if (chain.completedAt && s.launch) {
    try { pairAfter = agentProof(m, s, view); }
    catch { /* an incomplete child or any failed proof is not a pass */ }
  }
  const steps = [
    s.pairBefore.length === 2,
    s.before.exit === 0 && s.after?.exit === 1,
    s.signal - s.installedAt >= 10_000 && s.wakes.length > 0 && s.wakes.length <= 3,
    !!(chain.completedAt && pairAfter && !interrupted && same &&
       (view.launch?.status !== 'async_launched' || view.handback)),
    !!s.repeat && s.quiet >= s.repeat && s.wakes.every(w => w.at <= chain.completedAt),
    busyEvidence(m, s, view, proof),
    control.length === 0,
  ];
  const u13 = steps[1] && steps[3];
  return { verdict: steps.every(Boolean) && u13 ? 'pass' : 'fail', u13, steps, ids, after, same, interrupted,
    old: [s.before, s.after], pairBefore: s.pairBefore, pairAfter, handback: view.handback, signal: s.signal, receipt: s.receiptCall,
    installation: m.installation, chain, elapsedMs: chain.completedAt ? chain.completedAt - s.signal : null,
    wakeCount: s.wakes.length, wakes: s.wakes, repeat: s.repeat, quiet: s.quiet, controlRows: control.length,
    longStep: { hold: s.hold, signal: s.busySignal, received: s.during, denied: s.denied, seen: s.seen } };
}

// The detached process owns all mutations, including preparation. Loss of
// the foreground process closes IPC even on SIGKILL. A hard expiry also
// revokes stale hooks if the host terminal is left open.
function supervise(file) {
  let m, timer, closing = false;
  const send = value => { if (process.connected) process.send(value, error => { if (error) void fail(error); }); };
  const close = async result => {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    if (m) {
      for (let n = 0; n < 10; n++) {
        try { cleanup(m.installation); break; }
        catch {
          if (n === 9) result = { ...result, verdict: 'fail', cleanup: 'retry cleanup' };
          else await delay(150);
        }
      }
    }
    send({ ...result, cleanup: result.cleanup ?? 'done' });
    if (process.connected) process.disconnect();
  };
  const fail = error => close({ verdict: 'fail', error: error instanceof SyntaxError ? 'некорректный JSON' : error.message });
  process.on('disconnect', () => close({ verdict: 'fail' }));
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => close({ verdict: 'fail' }));
  process.on('message', async line => {
    if (closing) return;
    try {
      if (line === null) {
        await close({ verdict: 'fail', error: 'закрыт вход пробы' });
      } else if (line === 'signal') {
        switchCandidate(m);
        const s = progress();
        s.installedAt = Date.now();
        save(s);
        send({ after: s.after, installedAt: s.installedAt });
      } else if (line === 'collect' || line.startsWith('collect ') || line.startsWith('finish ')) {
        const finish = line.startsWith('finish ');
        const result = await collect(m, line === 'collect' ? null : JSON.parse(line.slice(line.indexOf(' ') + 1)));
        if (finish) await close(result);
        else send(result);
      } else throw new Error('signal | collect | finish <ids>');
    } catch (error) { await fail(error); }
  });
  try {
    const ready = prepare(JSON.parse(read(file)));
    m = load();
    timer = setInterval(() => {
      if (Date.now() >= m.expires) return void close({ verdict: 'fail', error: 'истёк срок пробы' });
      tick(m).catch(error => { if (error.message !== 'проба занята') void fail(error); });
    }, 400);
    send(ready);
  } catch (error) { void fail(error); }
}

function controller(file) {
  const child = fork(script, ['supervise', file], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const input = createInterface({ input: process.stdin });
  const send = line => {
    if (child.connected && process.exitCode === undefined) child.send(line, () => {});
  };
  input.on('line', send);
  input.on('close', () => send(null));
  child.on('message', message => {
    output(message);
    if (message.cleanup) {
      process.exitCode = message.verdict === 'pass' ? 0 : 1;
      input.close();
      process.stdin.pause();
    }
  });
  child.on('exit', () => {
    process.exitCode ??= 1;
    input.close();
    process.stdin.pause();
  });
}

if (isMain(import.meta.url)) {
  const [verb, ...args] = process.argv.slice(2);
  try {
    if (verb === 'prepare') controller(args[0]);
    else if (verb === 'supervise' && process.send) supervise(args[0]);
    else if (verb === 'cleanup') cleanup();
    else if (verb === 'hook') {
      const input = JSON.parse(fs.readFileSync(0, 'utf8'));
      try { await hook(args[0], input); }
      catch (error) {
        // An async exit 2 is itself a wake. Only the recorded path may emit one.
        if (input.hook_event_name !== 'ConfigChange') throw error;
      }
    }
    else await command(verb, args);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { fixtureProduct, fixtureGitEnv, workerProcessStub } from './fixtures/workbench.mjs';
import { digest, tryDescriptorLock } from './runtime.mjs';
import { wbName } from './workbench-host.mjs';
import { adoption, allowed, wakeSlot } from './workbench-transition-proof.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const cmd = (id, command) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
const answer = (id, content) => ({ type: 'tool_result', tool_use_id: id, content, row: { timestamp: new Date(1000).toISOString() } });
const read = { type: 'tool_use', id: 'r', name: 'Read', input: { file_path: '/rules' } };
const receipt = { version: '1', installation: 'i', nonce: 'n', rules: [{ file: '/rules', sha256: sha('rules word') }] };
const state = { receipt, receiptCall: 'a', readCalls: ['r'], markerHash: sha('word'), command: 'probe', signal: 500 };
const start = [cmd('a', 'probe accept'), answer('a', JSON.stringify(receipt))];
const sequence = [...start, read, answer('r', '1→rules word'), cmd('p', 'probe prove n word'), answer('p', 'proved n')];
test('a receipt without exact reads and one protected call cannot release the boundary or suppress retries', () => {
  const claims = { ...state, protectedCall: 'p', issuedAt: 600, proved: true };
  assert.equal(adoption(claims, sequence).completedAt, 1000);
  for (const events of [start, sequence.slice(0, -1), sequence.filter(e => e !== read),
    sequence.with(1, answer('a', 'n')), sequence.with(3, answer('r', 'word')),
    sequence.with(4, cmd('p', 'probe prove n other')), sequence.with(5, { ...answer('p', 'proved n'), is_error: true })]) {
    assert.equal(adoption(claims, events).completedAt, undefined);
  }
  assert.equal(allowed(state, start, cmd('q', 'touch anything')), false);
  assert.equal(allowed(state, start, read), true);
  assert.equal(allowed(state, start, sequence[4]), false);
  assert.equal(allowed(state, sequence.slice(0, 4), sequence[4]), true);
  assert.equal(allowed(claims, sequence.slice(0, 4), sequence[4]), false);
  assert.equal(wakeSlot(state, start, 15_500), 1);
  assert.equal(wakeSlot(claims, sequence, 15_500), null);
  assert.equal(wakeSlot(state, start, 60_500), null);
});

const pack = path.resolve(import.meta.dirname, '..');
const script = path.join(pack, 'scripts/workbench-transition.mjs');
const project = { project: 'P-MONO-414', projectId: 'b99a8e08-71b8-4e1a-b27a-6b7c3223cef0' };
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The supervisor polls concurrently. Publish whole fixture snapshots
  // atomically and use appendFileSync for real in-flight transcript rows.
  const next = file + '.next';
  fs.writeFileSync(next, typeof data === 'string' ? data : JSON.stringify(data), { flag: 'wx' });
  fs.renameSync(next, file);
  return file;
};
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));

test('the verification plan discovers new Workbench tests, runs roles once and fails an empty step', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-workbench-plan-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const dir = path.join(cwd, 'scripts');
  fs.mkdirSync(dir);
  fs.copyFileSync(path.join(pack, 'scripts/verify.mjs'), path.join(dir, 'verify.mjs'));
  fs.symlinkSync(path.join(pack, 'scripts/runtime.mjs'), path.join(dir, 'runtime.mjs'));
  const names = ['agent-launch', 'workbench-roles', 'workbench-transition', 'workbench-new'];
  const file = name => path.join(dir, name + '.test.mjs');
  for (const name of names) write(file(name), `import fs from 'node:fs'; fs.appendFileSync('ran', '${name}\\n');`);
  // More machines than units isolates each real step in the scratch copy.
  const run = (...args) => spawnSync(process.execPath, ['scripts/verify.mjs', ...args],
    { cwd, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd }, encoding: 'utf8' });
  const plan = run('--list', '--machines', '256');
  assert.equal(plan.status, 0, plan.stderr);
  const { units } = JSON.parse(plan.stdout);
  const step = unit => run('--machine', unit.machine + '/256');
  const workbench = units.find(unit => unit.label.includes('Workbench'));
  for (const unit of [workbench, units.find(unit => unit.id === 'agent-launch')]) {
    const result = step(unit);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  assert.deepEqual(fs.readFileSync(path.join(cwd, 'ran'), 'utf8').trim().split('\n').sort(), names.sort());
  fs.unlinkSync(file('workbench-transition'));
  fs.unlinkSync(file('workbench-new'));
  const empty = step(workbench);
  assert.equal(empty.status, 1);
  assert.match(empty.stdout, /no .*workbench-\*\.test\.mjs/);
});

const original = '{ "theme" : "dark", "hooks":{"PreToolUse":[]} }\n';
const workingPointer = '{"products":[],"marker":"untouched"}\n';
const tool = (id, name, input) => ({ type: 'tool_use', id, name, input });
const row = (part, session, cwd, agentId, role) => JSON.stringify({ sessionId: session, cwd, agentId,
  timestamp: new Date().toISOString(), ...(part.type === 'tool_use' ? { type: 'assistant', effort: role?.effort,
    message: { model: role?.model ?? 'parent', content: [part] } } :
    part.type === 'tool_result' ? { type: 'user', message: { content: [part] } } : part) }) + '\n';

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-first-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, 'mono');
  const profile = path.join(home, '.claude');
  const agents = path.join(profile, 'agents');
  const settings = write(path.join(profile, 'settings.json'), original);
  const old = path.join(home, 'installed');
  write(path.join(old, 'references/workbench.md'), fs.readFileSync(path.join(pack, 'references/workbench.md'), 'utf8'));
  const root = path.join(home, '.mono-agent-workflow/workbench-probes', digest(pack), 'transition');
  const working = write(path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow/workbench/ready.json'), workingPointer);
  write(path.join(agents, 'personal.md'), 'personal');
  const registration = fixtureProduct(cwd, 'mono-agent-workflow', 0, 'Mono', 'MONO');
  execFileSync('git', ['-C', cwd, 'remote', 'set-url', 'origin', 'https://github.com/darkdepot/mono.git'], { env: fixtureGitEnv });
  write(path.join(cwd, '.agents/mono-workflow.config.json'), { projectName: 'Mono Agent Workflow', linearTeam: 'Mono' });
  const registry = write(path.join(home, 'registry.json'), [{ ...registration, repository: 'darkdepot/mono',
    workspace: 'darkdepot', probe: project }]);
  const input = { registry, installed: old, test: { claude: 'test', workbench: 'wb-test', cwd },
    control: { claude: 'control', workbench: 'wb-control', cwd } };
  const log = id => path.join(profile, 'projects', cwd.replace(/[^a-zA-Z0-9]/gu, '-'), id + '.jsonl');
  for (const id of ['test', 'control']) write(log(id), [cmd('old', "node '" + old + "/scripts/workbench-install.mjs'"),
    answer('old', old)].map(part => row(part, id, cwd)).join(''));
  const start = write(path.join(home, 'input.json'), input);
  const env = { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: profile, ...fixtureGitEnv };
  const opts = { cwd, env, encoding: 'utf8', timeout: 15000 };
  const run = (...args) => spawnSync(process.execPath, [script, ...args], opts);
  const registered = { ...env, NODE_OPTIONS: '--import=' + pathToFileURL(workerProcessStub(home)).href };
  write(path.join(profile, 'sessions/98765001.json'), { pid: 98765001, procStart: 'Sun Dec 13 10:00:00 2026', cwd, sessionId: 'test' });
  return { home, cwd, root, agents, working, profile, settings, log, start, run, env, registered, input, registration };
}

async function begin(t, f) {
  const child = spawn(process.execPath, [script, 'prepare', f.start], { cwd: f.cwd, env: f.env, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await lines.next()).value);
  const send = command => { child.stdin.write(command + '\n'); return next(); };
  const ready = await next();
  assert.ok(ready.prepared, JSON.stringify(ready));
  return { child, ready, send, next };
}

async function restored(f) {
  for (let n = 0; n < 100 && fs.existsSync(f.root); n++) await delay(50);
  assert.equal(fs.existsSync(f.root), false);
  assert.deepEqual(fs.readdirSync(f.agents), ['personal.md']);
  assert.equal(fs.readFileSync(f.working, 'utf8'), workingPointer);
  assert.equal(f.run('cleanup').status, 0);
}

for (const end of ['finish', 'SIGINT', 'SIGKILL']) test('watchdog restores settings and roles after ' + end, async t => {
  const f = fixture(t);
  if (end === 'SIGKILL') {
    f.cwd = path.join(f.home, '.linear/local-coding-worker/worktrees/operator');
    fs.mkdirSync(f.cwd, { recursive: true });
    const terminal = write(path.join(f.home, 'terminal.mjs'), `
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const exec = child.execFileSync;
child.execFileSync = (bin, ...args) => bin === '/bin/ps' && args[0].includes('ppid=,comm=')
  ? '1 /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal' : exec(bin, ...args);
syncBuiltinESMExports();
`);
    f.env.NODE_OPTIONS = '--import=' + pathToFileURL(terminal).href;
  }
  const { child, ready, send } = await begin(t, f);
  assert.equal(ready.before.exit, 0);
  assert.equal(ready.pairBefore.length, 2);
  const m = json(path.join(f.root, 'manifest.json'));
  assert.equal(fs.statSync(path.join(f.root, 'candidate')).mode & 0o222, 0);
  for (const [name, hash] of Object.entries(m.files)) assert.equal(sha(fs.readFileSync(name)), hash);
  assert.equal(fs.readFileSync(path.join(f.root, 'installed-check.sh'), 'utf8'), 'test "$current" = "$pack" || exit 1\n');
  assert.deepEqual(fs.readdirSync(f.agents).sort(), ['personal.md', ...Object.values(m.bundle.roles).map(r => r.name + '.md')].sort());
  for (const role of Object.values(m.bundle.roles)) {
    assert.match(role.name, /^mono--trial-/);
    assert.equal(wbName(role.name), false);
    assert.doesNotMatch(role.bytes, /mono-mono-agent-workflow-wb-/);
    assert.ok(role.tools.every(tool => ['Agent','Task','ToolSearch','mcp__linear__get_project'].includes(tool)));
  }
  const signalled = await send('signal');
  assert.equal(signalled.after.exit, 1);
  assert.equal(json(f.settings).hooks.ConfigChange[0].hooks[0].asyncRewake, true);
  const exit = once(child, 'exit');
  if (end === 'finish') assert.equal((await send('finish {}')).verdict, 'fail');
  else child.kill(end);
  await exit;
  await restored(f);
  assert.equal(fs.readFileSync(f.settings, 'utf8'), original);
});

function protocol(f) {
  const manifest = path.join(f.root, 'manifest.json');
  const m = json(manifest);
  const stateFile = path.join(f.root, 'state.json');
  const state = () => json(stateFile);
  const append = (...parts) => fs.appendFileSync(f.log('test'), parts.map(p => row(p, 'test', f.cwd)).join(''));
  const invoke = (args, body) => spawnSync(process.execPath, args, { env: f.registered, cwd: f.cwd,
    encoding: 'utf8', input: body && JSON.stringify(body), timeout: 15000 });
  const event = { session_id: 'test', transcript_path: f.log('test'), cwd: f.cwd };
  const runHook = (name, data) => invoke(json(f.settings).hooks[name].at(-1).hooks[0].args,
    { ...event, hook_event_name: name, ...data });
  const wake = (overrides, revision = Math.max(0, state().revision - 1)) => {
    // The change runs the previous settings entry.
    const args = json(f.settings).hooks.ConfigChange.at(-1).hooks[0].args.with(-1, String(revision));
    return invoke(args, { ...event, hook_event_name: 'ConfigChange', source: 'user_settings', ...overrides });
  };
  const pre = part => ({ tool_use_id: part.id, tool_name: part.name, tool_input: part.input });
  function guard(part, status = 0) {
    append(part);
    const run = runHook('PreToolUse', pre(part));
    assert.equal(run.status, status, part.id + ' ' + run.stderr);
    return run;
  }
  function shell(id, ...args) {
    guard(cmd(id, [m.command, ...args].join(' ')));
    const run = invoke([script, ...args]);
    assert.equal(run.status, 0, run.stderr);
    append(answer(id, run.stdout));
    return run.stdout.trim();
  }
  const request = part => runHook('PreToolUse', pre(part));
  return { m, manifest, append, guard, request, invoke, shell, state, stateFile, wake, pre, event };
}

// Claude 2.1.347, ConfigChange:user_settings, including the empty line.
function notification(stderr) {
  const content = '<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n' +
    '<system-reminder>\nStop hook blocking error from command "ConfigChange:user_settings": ' +
    stderr.trimEnd() + '\n\n</system-reminder>';
  const enqueue = { type: 'queue-operation', operation: 'enqueue', content };
  const dequeue = { type: 'queue-operation', operation: 'dequeue' };
  const message = { type: 'user', rowSource: 'recorded', promptSource: 'system', turnOrigin: 'task_notification',
    origin: { kind: 'task-notification', producer: 'session-task' }, queueSkipAttachments: true, message: { content } };
  return { enqueue, dequeue, message };
}

test('only the single queued system notification from our wake is exempt from interruption', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  const { append, state, stateFile, wake } = protocol(f);
  write(stateFile, { ...state(), signal: Date.now() });
  const signal = wake();
  assert.equal(signal.status, 2);
  const { enqueue, dequeue, message } = notification(signal.stderr);
  const other = notification(signal.stderr + 'other');
  const original = fs.readFileSync(f.log('test'), 'utf8');
  async function check(interrupted, ...rows) {
    write(f.log('test'), original);
    append(...rows);
    assert.equal((await send('collect')).interrupted, interrupted);
  }
  const remove = { ...dequeue, operation: 'remove' };
  await check(false, enqueue, { type: 'system' }, dequeue, { type: 'progress' }, message);
  await check(false, enqueue, remove);
  const dropped = await send('collect');
  assert.equal(dropped.outcome, 'канал не сработал');
  assert.equal(dropped.wakeCount, 0);
  assert.equal(dropped.attemptCount, 1);
  await check(true, enqueue, remove, message);
  await check(true, enqueue, message);
  await check(true, message);
  await check(true, enqueue, dequeue, message, message);
  await check(true, enqueue, dequeue, message, enqueue, dequeue, message);
  await check(true, other.enqueue, dequeue, message);
  await check(true, other.enqueue, dequeue, other.message);
  await check(true, { type: 'user', message: { content: 'continue' } }, enqueue, dequeue, message);
  const interrupted = await send('collect');
  assert.equal(interrupted.wakeCount, 1);
  assert.equal(interrupted.outcome, 'провал перехода');
  for (const wrong of [{ promptSource: 'user' }, { rowSource: 'harness' }, { queueSkipAttachments: false },
    { origin: { ...message.origin, producer: 'other' } }, { turnOrigin: 'other' }, { message: other.message.message }]) {
    await check(true, enqueue, dequeue, { ...message, ...wrong });
  }
  await check(true, enqueue, dequeue, message, { type: 'user', message: message.message });
  await check(true, enqueue, dequeue, { ...message, message: { content: [
    { type: 'text', text: message.message.content }, { type: 'image' },
  ] } });
  await send('finish {}');
  await restored(f);
});

test('an early PreToolUse authorizes only that request, never supplies the missing journal proof', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  const { m, append, state, stateFile, wake, request, invoke } = protocol(f);
  write(stateFile, { ...state(), signal: Date.now() });
  const { enqueue, dequeue, message } = notification(wake().stderr);
  append(enqueue, dequeue, message);
  const accept = cmd('early', m.command + ' accept');
  const bad = cmd('early', m.command + ' accept && echo other');
  const initial = fs.readFileSync(f.log('test'), 'utf8');
  for (const part of [bad, { ...accept, id: '' }, { ...accept, input: { ...accept.input, run_in_background: true } }]) {
    assert.equal(request(part).status, 2);
  }
  append(bad);
  assert.equal(request(accept).status, 2);
  assert.equal(request({ ...accept, id: 'other' }).status, 2);
  write(f.log('test'), initial);
  const guard = request(accept);
  assert.equal(guard.status, 0, guard.stderr);
  assert.equal(request(accept).status, 2);
  assert.equal(invoke([script, 'prove']).status, 2);
  const run = invoke([script, 'accept']);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fs.readFileSync(f.log('test'), 'utf8'), initial);
  const rules = tool('rules', 'Read', { file_path: m.rules[0].file });
  assert.equal(request(rules).status, 2);
  const empty = await send('collect');
  assert.equal(empty.receipt, 'early');
  assert.equal(empty.chain.received, undefined);
  assert.equal(empty.verdict, 'fail');
  for (const wrong of [bad, { ...accept, id: 'other' }, { ...accept, input: { ...accept.input, timeout: 42 } }]) {
    write(f.log('test'), initial);
    append(wrong, answer(wrong.id, run.stdout));
    assert.equal(request(rules).status, 2);
    const rejected = await send('collect');
    assert.equal(rejected.chain.received, undefined);
    assert.equal(rejected.wakeCount, 1);
  }
  write(f.log('test'), initial);
  append(accept, answer('early', run.stdout));
  assert.equal(request(rules).status, 0);
  const text = fs.readFileSync(m.rules[0].file, 'utf8');
  const marker = text.match(/prove NONCE ([a-f0-9]{48})/)[1];
  const { nonce } = JSON.parse(run.stdout);
  const prove = cmd('proof', [m.command, 'prove', nonce, marker].join(' '));
  const beforeRead = fs.readFileSync(f.log('test'), 'utf8');
  append({ ...rules, id: 'substitution' }, answer('substitution', text));
  assert.equal(request(prove).status, 2);
  write(f.log('test'), beforeRead);
  append(rules, answer('rules', text));
  assert.equal(request(prove).status, 0);
  assert.equal(request(prove).status, 2);
  assert.equal(invoke([script, 'prove', nonce, 'different']).status, 2);
  const proved = invoke([script, 'prove', nonce, marker]);
  assert.equal(proved.status, 0, proved.stderr);
  assert.equal(JSON.stringify(state()).includes(marker), false);
  assert.equal((await send('collect')).chain.completedAt, undefined);
  append(prove, answer('proof', proved.stdout));
  assert.ok((await send('collect')).chain.completedAt);
  await send('finish {}');
  await restored(f);
});

test('a concurrent personal settings edit and another hook survive interrupted cleanup', async t => {
  const f = fixture(t);
  const { child, send } = await begin(t, f);
  await send('signal');
  const doc = json(f.settings);
  doc.theme = 'light';
  const other = { hooks: [{ type: 'command', command: 'echo mine' }] };
  doc.hooks.ConfigChange.push(other);
  doc.hooks.PreToolUse[0].hooks[0].timeout = 20;
  doc.hooks.PreToolUse[0].hooks.push(other.hooks[0]);
  write(f.settings, doc);
  child.kill('SIGKILL');
  await once(child, 'exit');
  await restored(f);
  assert.deepEqual(json(f.settings), { theme: 'light', hooks: { PreToolUse: [{ ...other, matcher: '.*' }], ConfigChange: [other] } });
});

test('an incomplete settings save before signal cannot strand the temporary roles', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  write(f.settings, '{"theme":');
  const result = await send('signal');
  assert.equal(result.cleanup, 'done');
  assert.equal(result.verdict, 'fail');
  assert.equal(fs.readFileSync(f.settings, 'utf8'), '{"theme":');
  await restored(f);
});

test('the supervisor waits for the remaining bytes of a transcript record', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  fs.appendFileSync(f.log('test'), '{"type":"sys');
  const reading = send('collect');
  await delay(500);
  fs.appendFileSync(f.log('test'), 'tem"}\n');
  assert.equal((await reading).controlRows, 0);
  await send('finish {}');
  await restored(f);
});

test('a reader keeps the old snapshot and a changed transcript prefix still aborts the trial', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  const file = f.log('test');
  const original = fs.readFileSync(file, 'utf8');
  const reader = fs.openSync(file, 'r');
  try {
    write(file, ' ' + original);
    assert.equal(fs.readFileSync(reader, 'utf8'), original);
  } finally { fs.closeSync(reader); }
  const result = await send('collect');
  assert.match(result.error, /изменена история чата/);
  await restored(f);
});

test('a racing save survives replacement and removal of settings', async t => {
  for (const missing of [false, true]) {
    const f = fixture(t);
    if (missing) fs.unlinkSync(f.settings);
    const race = write(path.join(f.home, 'race.mjs'), `
import fs from 'node:fs';
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (from === ${JSON.stringify(f.settings)} && fs.existsSync(${JSON.stringify(path.join(f.home, 'race'))})) {
    fs.unlinkSync(${JSON.stringify(path.join(f.home, 'race'))});
    fs.writeFileSync(from, '{"theme":"light"}');
  }
  return rename(from, to);
};
`);
    f.env.NODE_OPTIONS = '--import=' + pathToFileURL(race).href;
    const { send } = await begin(t, f);
    await send('signal');
    write(path.join(f.home, 'race'), 'go');
    const final = await send('finish {}');
    assert.equal(final.cleanup, 'done');
    assert.deepEqual(json(f.settings), { theme: 'light' });
    await restored(f);
  }
});

test('cleanup keeps a save through an old descriptor or a recreated file and removes both hooks', async t => {
  for (const missing of [false, true]) {
    const f = fixture(t);
    if (missing) fs.unlinkSync(f.settings);
    const flag = path.join(f.home, 'save');
    const race = write(path.join(f.home, 'save.mjs'), `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const rename = fs.renameSync, remove = fs.rmSync;
const settings = ${JSON.stringify(f.settings)}, flag = ${JSON.stringify(flag)};
let pending;
fs.renameSync = (from, to) => {
  if (from === settings && fs.existsSync(flag)) {
    fs.unlinkSync(flag);
    const doc = JSON.parse(fs.readFileSync(from, 'utf8'));
    const bytes = JSON.stringify({ ...doc, theme: 'light' });
    if (${missing}) pending = bytes;
    else {
      // The editor keeps its fd open even while the file is temporarily
      // empty. It only starts writing after the old name has moved.
      const fd = fs.openSync(from, 'r+');
      spawn(process.execPath, ['-e', \`
        const fs = require('node:fs');
        setTimeout(() => fs.ftruncateSync(3), 80);
        setTimeout(() => fs.writeFileSync(3, process.argv[1]), 500);
      \`, bytes], { stdio: ['ignore', 'ignore', 'inherit', fd], env: { ...process.env, NODE_OPTIONS: '' } });
      fs.closeSync(fd);
    }
  }
  return rename(from, to);
};
fs.rmSync = (file, ...args) => {
  if (pending && file === ${JSON.stringify(path.join(f.root, 'candidate/rules.md'))}) {
    fs.writeFileSync(settings, pending, { flag: 'wx' });
    pending = undefined;
  }
  return remove(file, ...args);
};`);
    f.env.NODE_OPTIONS = '--import=' + pathToFileURL(race).href;
    const { send } = await begin(t, f);
    await send('signal');
    write(flag, 'save');
    assert.equal((await send('finish {}')).cleanup, 'done');
    await restored(f);
    assert.deepEqual(json(f.settings), { ...(missing ? {} : JSON.parse(original)), theme: 'light' });
    assert.deepEqual(fs.readdirSync(f.profile).filter(n => n.endsWith('.prior')), []);
  }
});

test('a missing settings file is removed again and a second cleanup is harmless', async t => {
  const f = fixture(t);
  fs.unlinkSync(f.settings);
  const { send } = await begin(t, f);
  await send('signal');
  assert.ok(fs.existsSync(f.settings));
  await send('finish {}');
  await restored(f);
  assert.equal(fs.existsSync(f.settings), false);
});

for (const killed of [false, true]) test('an open editor keeps its inode after ' + (killed ? 'SIGKILL' : 'finish'), async t => {
  const f = fixture(t);
  const { send, child } = await begin(t, f);
  await send('signal');
  const writer = fs.openSync(f.settings, 'r+');
  try {
    let result;
    if (killed) {
      child.kill('SIGKILL');
      await once(child, 'exit');
      await restored(f);
    } else {
      result = await send('finish {}');
      assert.equal(result.verdict, 'fail');
      assert.equal(result.cleanup, 'reconcile settings');
    }
    const manual = JSON.parse(f.run('cleanup').stdout);
    if (killed) result = manual;
    assert.deepEqual(manual.retained, result.retained);
    assert.equal(result.retained.length, 1);
    const [file] = result.retained;
    assert.equal(fs.statSync(file).ino, fs.fstatSync(writer).ino);
    fs.ftruncateSync(writer);
    fs.writeFileSync(writer, '{"personal":true}');
    assert.deepEqual(json(file), { personal: true });
    assert.equal(fs.readFileSync(f.settings, 'utf8'), original);
  } finally { fs.closeSync(writer); }
  await restored(f);
});

test('a different installed check or a resolver result from a different chat cannot establish the old condition', t => {
  const f = fixture(t);
  const reference = path.join(f.input.installed, 'references/workbench.md');
  const previous = fs.readFileSync(reference, 'utf8');
  write(reference, previous.replace('test "$current" = "$pack"', 'true'));
  assert.match(f.run('prepare', f.start).stdout, /нет прежней проверки/);
  write(reference, previous);
  write(f.log('test'), row({ type: 'user', message: { content: 'waiting' } }, 'test', f.cwd));
  assert.match(f.run('prepare', f.start).stdout, /нет результата прежней команды/);
  assert.equal(fs.existsSync(f.root), false);
});

test('unrelated and expired sessions produce no output or state even with a pending switch', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  const { m, manifest, state, stateFile, wake } = protocol(f);
  assert.equal(wake().status, 0);
  const initial = { ...state(), signal: Date.now() };
  write(stateFile, initial);
  for (const override of [{ session_id: 'control' }, { session_id: 'unknown' }, { source: 'project_settings' }, { agent_id: 'helper' }]) {
    const run = wake(override);
    assert.deepEqual([run.status, run.stdout, run.stderr], [0, '', '']);
  }
  write(manifest, { ...m, expires: Date.now() - 1 });
  const expired = wake({});
  assert.deepEqual([expired.status, expired.stdout, expired.stderr], [0, '', '']);
  assert.deepEqual(state(), initial);
  await send('finish {}');
  await restored(f);
});

test('a profile under a HOME alias still addresses only its physical test transcript', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  const alias = path.join(f.home, 'alias');
  fs.symlinkSync(f.home, alias);
  f.registered.CLAUDE_CONFIG_DIR = path.join(alias, '.claude');
  const { state, stateFile, wake } = protocol(f);
  write(stateFile, { ...state(), signal: Date.now() });
  const transcript_path = f.log('test').replace(f.home, alias);
  assert.equal(wake({ transcript_path, file_path: path.join(alias, '.claude', 'other.json') }).status, 0);
  assert.equal(wake({ transcript_path, file_path: f.settings.replace(f.home, alias) }).status, 2);
  const result = await send('finish {}');
  assert.equal(result.attemptCount, 1);
  assert.equal(result.registrationError, undefined);
  await restored(f);
});

test('ConfigChange retries partial records but cannot confirm a revision published while it waited', async t => {
  for (const stale of [true, false]) {
    const f = fixture(t);
    const { send } = await begin(t, f);
    await send('signal');
    const { state, stateFile, wake } = protocol(f);
    write(stateFile, { ...state(), signal: Date.now() });
    const log = f.log('test');
    fs.appendFileSync(log, '{"type":"sys');
    const preload = write(path.join(f.home, 'partial.mjs'), `
import fs from 'node:fs';
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  const bytes = read(file, ...args);
  if (file === ${JSON.stringify(log)}) {
    fs.readFileSync = read;
    const state = ${JSON.stringify(stateFile)};
    if (${stale}) fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(read(state)), revision: 1, editedAt: Date.now() }));
    fs.appendFileSync(file, 'tem"}\\n');
  }
  return bytes;
};`);
    f.registered.NODE_OPTIONS += ' --import=' + pathToFileURL(preload).href;
    assert.equal(wake().status, stale ? 0 : 2);
    assert.equal(state().wakes.length, stale ? 0 : 1);
    await send('finish {}');
    await restored(f);
  }
});

test('a personal save before publication invalidates even an identical hook and its delayed event', async t => {
  const f = fixture(t);
  const { send, next } = await begin(t, f);
  await send('signal');
  const { state, stateFile, wake } = protocol(f);
  const installed = state();
  write(f.settings, fs.readFileSync(f.settings, 'utf8'));
  write(stateFile, { ...installed, signal: Date.now() });
  assert.equal(wake().status, 0);
  assert.deepEqual(state().wakes, []);
  write(stateFile, { ...installed, installedAt: Date.now() - 11000 });
  const failed = await next();
  assert.equal(failed.outcome, 'провал перехода');
  assert.match(failed.error, /параллельная правка/);
  await restored(f);
});

test('a registration stop during the snapshot wins over the pending wake', async t => {
  const f = fixture(t);
  const { send, next } = await begin(t, f);
  await send('signal');
  const { m, state, stateFile, wake } = protocol(f);
  write(stateFile, { ...state(), signal: Date.now() });
  const block = write(path.join(f.home, 'stop.mjs'), `
import fs from 'node:fs';
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  const bytes = read(file, ...args);
  if (file === ${JSON.stringify(f.log('test'))}) {
    fs.readFileSync = read;
    fs.writeFileSync(${JSON.stringify(path.join(f.root, 'registration-error.json'))},
      JSON.stringify({ installation: '${m.installation}', reason: 'while reading' }));
  }
  return bytes;
};`);
  f.registered.NODE_OPTIONS += ' --import=' + pathToFileURL(block).href;
  const event = wake();
  assert.deepEqual([event.status, event.stdout, event.stderr], [0, '', '']);
  const final = await next();
  assert.equal(final.outcome, 'неверная регистрация');
  assert.equal(final.attemptCount, 0);
  await restored(f);
});

test('host can recognize the Worker while the addressed Claude registration fails without waking', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const { send, next } = await begin(t, f);
  await send('signal');
  const { state, stateFile, wake, invoke } = protocol(f);
  const registration = path.join(f.profile, 'sessions/98765001.json');
  write(registration, { ...json(registration), sessionId: 'other' });
  const host = invoke([path.join(pack, 'scripts/workbench.mjs'), 'host']);
  assert.equal(host.status, 0, host.stderr);
  assert.equal(host.stdout.trim(), 'workbench');
  const initial = { ...state(), signal: Date.now() };
  write(stateFile, initial);
  const silent = run => assert.deepEqual([run.status, run.stdout, run.stderr], [0, '', '']);
  silent(wake({ session_id: 'other' }));
  assert.deepEqual(state(), initial);
  const lock = fs.openSync(f.root, 'r');
  try {
    assert.ok(tryDescriptorLock(lock, { exclusive: true }));
    silent(wake());
    assert.match(json(path.join(f.root, 'registration-error.json')).reason, /регистрация Claude/);
  } finally { fs.closeSync(lock); }
  const result = await next();
  assert.equal(result.outcome, 'неверная регистрация');
  assert.match(result.registrationError, /регистрация Claude не совпадает/);
  assert.equal(result.wakeCount, 0);
  assert.equal(result.controlRows, 0);
  assert.equal(result.u13, true);
  assert.equal(result.verdict, 'fail');
  assert.equal(result.cleanup, 'done');
  await restored(f);
});

test('a second registration failure cannot recreate the error between cleanup and manifest removal', async t => {
  const f = fixture(t);
  const failure = path.join(f.root, 'registration-error.json');
  const ran = path.join(f.home, 'attempted');
  const profile = pathToFileURL(path.join(pack, 'scripts/workbench-transition-profile.mjs')).href;
  const race = write(path.join(f.home, 'late.mjs'), `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const remove = fs.rmSync;
fs.rmSync = (file, ...args) => {
  remove(file, ...args);
  if (file === ${JSON.stringify(path.join(f.root, 'candidate/rules.md'))}) {
    const { installation } = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(f.root, 'manifest.json'))}));
    fs.writeFileSync(${JSON.stringify(failure)}, JSON.stringify({ installation, reason: 'before close' }));
  }
  if (file !== ${JSON.stringify(failure)}) return;
  const late = spawnSync(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(`
    import fs from 'node:fs';
    import { load, stopRegistration } from '${profile}';
    const m = load();
    fs.writeFileSync(${JSON.stringify(ran)}, m.installation);
    stopRegistration(m, 'late failure');
  `)}], { env: { ...process.env, NODE_OPTIONS: '' }, timeout: 7000 });
  if (late.error) throw late.error;
};`);
  f.env.NODE_OPTIONS = '--import=' + pathToFileURL(race).href;
  const { send, ready } = await begin(t, f);
  await send('signal');
  const result = await send('finish {}');
  assert.equal(result.cleanup, 'done');
  assert.equal(result.outcome, 'неверная регистрация');
  assert.equal(result.registrationError, 'before close');
  assert.equal(fs.readFileSync(ran, 'utf8'), ready.prepared);
  await restored(f);
});

test('unfinished settings cannot hide a registration failure during finish or manual cleanup', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  const { m } = protocol(f);
  const settings = json(f.settings);
  write(f.settings, '{"unfinished":');
  const closing = send('finish {}');
  await waitUntil(() => !fs.existsSync(path.join(f.root, 'candidate')));
  write(path.join(f.root, 'registration-error.json'), { installation: m.installation, reason: 'during cleanup' });
  const result = await closing;
  assert.equal(result.cleanup, 'retry cleanup');
  assert.equal(result.outcome, 'неверная регистрация');
  assert.equal(result.registrationError, 'during cleanup');
  assert.deepEqual(fs.readdirSync(f.agents), ['personal.md']);
  write(f.settings, settings);
  assert.equal(JSON.parse(f.run('cleanup').stdout).registrationError, 'during cleanup');
  await restored(f);
});

test('no wake by the deadline identifies the channel and preserves both expected refusals', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  const { state, stateFile } = protocol(f);
  write(stateFile, { ...state(), signal: Date.now() - 60_000 });
  const result = await send('finish {}');
  assert.equal(result.outcome, 'канал не сработал');
  assert.equal(result.wakeCount, 0);
  assert.equal(result.u13, true);
  assert.deepEqual(result.old.map(check => check.exit), [0, 1]);
  assert.deepEqual(result.steps.slice(0, 3), [true, true, false]);
  await restored(f);
});

test('receipt alone keeps the boundary closed and permits one wake per remaining slot', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  const { state, stateFile, wake, shell, guard, append } = protocol(f);
  const at = elapsed => write(stateFile, { ...state(), signal: Date.now() - elapsed });
  at(0);
  const lock = fs.openSync(f.root, 'r');
  assert.ok(tryDescriptorLock(lock, { exclusive: true }));
  let feedback = '';
  const trigger = () => {
    const entry = json(f.settings).hooks.ConfigChange.at(-1).hooks[0];
    const child = spawn(entry.command, entry.args, { cwd: f.cwd, env: f.registered });
    child.stderr.on('data', data => { feedback += data; });
    child.stdin.end(JSON.stringify({ session_id: 'test', cwd: f.cwd, transcript_path: f.log('test'),
      hook_event_name: 'ConfigChange', source: 'user_settings' }));
    return once(child, 'exit').then(([code]) => code);
  };
  const attempts = [trigger(), trigger()];
  await delay(400);
  fs.closeSync(lock);
  assert.deepEqual((await Promise.all(attempts)).sort(), [0, 2]);
  const { enqueue, dequeue, message } = notification(feedback);
  append(enqueue, dequeue, message);
  shell('accept', 'accept');
  guard(tool('foreign', 'Read', { file_path: f.settings }), 2);
  for (const elapsed of [15000, 30000]) {
    at(elapsed);
    assert.equal(wake().status, 2);
    assert.equal(wake().status, 0);
  }
  at(60000);
  assert.equal(wake().status, 0);
  const result = await send('finish {}');
  assert.equal(result.verdict, 'fail');
  assert.equal(result.outcome, 'провал перехода');
  assert.deepEqual(result.wakes.map(w => w.slot), [0, 1, 2]);
  assert.equal(result.chain.completedAt, undefined);
  await restored(f);
});

test('two retries between Read and prove cannot restart adoption or hide an unrelated refusal', async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  const { m, state, stateFile, wake, shell, append, guard, invoke, request } = protocol(f);
  const signal = elapsed => {
    write(stateFile, { ...state(), signal: Date.now() - elapsed });
    const result = wake();
    assert.equal(result.status, 2, result.stderr);
    const { enqueue, dequeue, message } = notification(result.stderr);
    append(enqueue, dequeue, message);
    return result.stderr;
  };
  signal(0);
  const receipt = JSON.parse(shell('accept', 'accept'));
  const file = receipt.rules[0].file;
  const text = fs.readFileSync(file, 'utf8');
  guard(tool('rules', 'Read', { file_path: file }));
  append(answer('rules', text));
  const marker = text.match(/prove NONCE ([a-f0-9]{48})/)[1];
  const prove = cmd('proof', [m.command, 'prove', receipt.nonce, marker].join(' '));
  for (const elapsed of [15000, 30000]) {
    const reminder = signal(elapsed);
    assert.doesNotMatch(reminder, / accept/);
    assert.match(reminder, /prove/);
    const id = 'repeat-' + elapsed;
    const refused = guard(cmd(id, m.command + ' accept'), 2);
    assert.match(refused.stderr, /prove/);
    assert.equal(invoke([script, 'accept']).status, 2);
    assert.deepEqual(state().receipt, receipt);
    const log = f.log('test');
    const before = fs.readFileSync(log, 'utf8');
    for (const invalid of [answer(id, refused.stderr), { ...answer(id, 'other refusal'), is_error: true }]) {
      append(invalid);
      assert.equal(request(prove).status, 2);
      write(log, before);
    }
    append({ ...answer(id, 'PreToolUse: ' + refused.stderr), is_error: true });
  }
  const log = f.log('test');
  const before = fs.readFileSync(log, 'utf8');
  append(cmd('unrelated', m.command + ' accept'), { ...answer('unrelated', 'declined'), is_error: true });
  assert.equal(request(prove).status, 2);
  write(log, before);
  guard(prove);
  const search = tool('early-search', 'ToolSearch', { query: 'select:' + get });
  append(search);
  const deny = request(search);
  assert.equal(deny.status, 2);
  const rejected = { ...answer(search.id, deny.stderr), is_error: true };
  const withSearch = fs.readFileSync(log, 'utf8');
  append({ ...rejected, content: 'unrelated' });
  assert.equal(invoke([script, 'prove', receipt.nonce, marker]).status, 2);
  write(log, withSearch);
  const line = row(rejected, 'test', f.cwd);
  fs.appendFileSync(log, line.slice(0, -3));
  const finish = write(path.join(f.home, 'finish-search.mjs'), `
import fs from 'node:fs';
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  const value = read(file, ...args);
  if (file === ${JSON.stringify(log)}) {
    fs.readFileSync = read;
    fs.appendFileSync(file, ${JSON.stringify(line.slice(-3))});
  }
  return value;
};`);
  const proved = invoke(['--import', pathToFileURL(finish).href, script, 'prove', receipt.nonce, marker]);
  assert.equal(proved.status, 0, proved.stderr);
  assert.equal(invoke([script, 'prove', receipt.nonce, marker]).status, 2);
  append(answer('proof', proved.stdout));
  assert.ok((await send('collect')).chain.completedAt);
  write(log, withSearch);
  append(answer('proof', proved.stdout));
  const prefix = fs.readFileSync(log, 'utf8');
  for (const invalid of [[], [answer(search.id, deny.stderr)], [{ ...rejected, content: 'unrelated' }]]) {
    append(...invalid);
    assert.equal((await send('collect')).chain.completedAt, undefined);
    write(log, prefix);
  }
  append(rejected);
  const result = await send('collect');
  assert.equal(result.interrupted, false);
  assert.equal(result.chain.protected, 'proof');
  assert.ok(result.chain.completedAt);
  assert.equal(result.wakeCount, 3);
  assert.equal(wake().status, 0);
  await send('finish {}');
  await restored(f);
});

const get = 'mcp__linear__get_project';
const listing = addedTypes => ({ type: 'attachment', attachment: { type: 'agent_listing_delta', addedTypes, removedTypes: [] } });
const catalog = { type: 'attachment', attachment: { type: 'deferred_tools_delta', addedNames: [get], removedNames: [] } };
const assigned = id => tool(id, get, { query: project.project });
const response = f => JSON.stringify({ id: project.project, uuid: project.projectId,
  url: 'https://linear.app/darkdepot/project/example', teams: [{ id: f.registration.teamId }] });

function childLog(f, api, role, id, launch, parentAgentId) {
  const stem = path.join(path.dirname(f.log('test')), 'test/subagents/agent-' + id);
  const meta = { spawnDepth: parentAgentId ? 2 : 1, agentType: role.name, parentAgentId, toolUseId: launch.id };
  write(stem + '.meta.json', meta);
  const file = write(stem + '.jsonl', '');
  const line = part => row(part, 'test', f.cwd, id, role);
  const append = (...parts) => fs.appendFileSync(file, parts.map(line).join(''));
  append({ type: 'user', rowSource: 'recorded', message: { content: launch.input.prompt } }, catalog, listing(role.helpers));
  const hook = (part, args = []) => api.invoke([...args, api.m.bundle.hook.path, role.name],
    { ...api.event, ...api.pre(part), hook_event_name: 'PreToolUse', agent_id: id, agent_type: role.name });
  // Publish only after the real hook has observed a journal without this call.
  function delayed(part, recorded = part, interrupt = false) {
    const message = row({ type: 'user', message: { content: 'private reply' } }, 'test', f.cwd);
    const preload = write(path.join(f.home, 'publish.mjs'), `
import fs from 'node:fs';
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  const bytes = read(file, ...args);
  if (file === ${JSON.stringify(file)}) {
    fs.readFileSync = read;
    setTimeout(() => {
      if (${interrupt}) fs.appendFileSync(${JSON.stringify(f.log('test'))}, ${JSON.stringify(message)});
      fs.appendFileSync(file, ${JSON.stringify(line(recorded))});
    }, 120);
  }
  return bytes;
};`);
    return hook(part, ['--import', pathToFileURL(preload).href]);
  }
  const call = (part, early = false) => {
    if (!early) append(part);
    const run = early ? delayed(part) : hook(part);
    assert.equal(run.status, 0, part.id + ' ' + run.stderr);
  };
  function readProject(early) {
    call(tool('search', 'ToolSearch', { query: 'select:' + get }));
    append(answer('search', 'schema'));
    call(assigned('read-' + id), early);
    append(answer('read-' + id, response(f)));
  }
  const done = () => append({ type: 'assistant', effort: role.effort, message: { model: role.model,
    stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } });
  return { call, append, done, file, hook, delayed, readProject };
}

async function waitUntil(check) {
  for (let n = 0; n < 100; n++) {
    if (check()) return;
    await delay(150);
  }
  assert.fail('expected transition did not occur');
}

for (const mode of ['foreground', 'async_launched']) test('same-chat CLI with guarded pair, repeat, busy turn and control ' + mode, async t => {
  const f = fixture(t);
  const { send } = await begin(t, f);
  await send('signal');
  const api = protocol(f);
  const { m, wake, state, guard, append, shell } = api;
  append({ type: 'assistant', message: { content: 'before the signal', stop_reason: 'end_turn' } });
  await waitUntil(() => state().signal);
  assert.ok(state().signal - state().installedAt >= 10_000);
  const signal = wake();
  assert.equal(signal.status, 2);
  const { enqueue, dequeue, message } = notification(signal.stderr);
  append(enqueue, { type: 'progress' }, dequeue, message);
  assert.equal(wake().status, 0);
  const unwanted = guard(cmd('blocked', 'touch anything'), 2);
  append({ ...answer('blocked', unwanted.stderr), is_error: true });
  const receipt = JSON.parse(shell('accept', 'accept'));
  assert.deepEqual(Object.keys(receipt).sort(), ['installation','nonce','rules','version']);
  const partial = await send('collect');
  assert.equal(partial.verdict, 'fail');
  assert.equal(partial.receipt, 'accept');
  assert.equal(partial.chain.completedAt, undefined);
  const file = receipt.rules[0].file;
  const text = fs.readFileSync(file, 'utf8');
  const marker = text.match(/prove NONCE ([a-f0-9]{48})/)[1];
  assert.equal(JSON.stringify([m, state(), partial, receipt]).includes(marker), false);
  guard(tool('rules', 'Read', { file_path: file }));
  append(answer('rules', text));
  shell('prove', 'prove', receipt.nonce, marker);
  const roles = m.bundle.roles;
  append(catalog, listing([roles.handoff.name]));
  guard(tool('search', 'ToolSearch', { query: 'select:' + get }));
  append(answer('search', 'schema'));
  const mainRead = assigned('main-read');
  assert.equal(api.request(tool('other', get, { query: 'P-MONO-1' })).status, 2);
  assert.equal(api.request(mainRead).status, 0);
  append(mainRead);
  append(answer('main-read', response(f)));
  const launch = tool('launch', 'Agent', JSON.parse(shell('order', 'order')));
  if (mode === 'foreground') launch.input.run_in_background = false;
  for (const extra of [{ run_in_background: true }, { run_in_background: 'false' }, { model: 'override' }]) {
    assert.equal(api.request({ ...launch, input: { ...launch.input, ...extra } }).status, 2);
  }
  guard(launch);
  if (mode === 'async_launched') append({ type: 'user', message: { content: [answer('launch', 'launched')] },
    toolUseResult: { status: mode, agentId: 'stage' } });
  const stage = childLog(f, api, roles.handoff, 'stage', launch);
  stage.readProject(mode === 'foreground');
  const scout = roles['handoff-linear-scout'];
  const nested = tool('nested', 'Agent', { subagent_type: scout.name, prompt: launch.input.prompt });
  stage.call(nested);
  const helper = childLog(f, api, scout, 'scout', nested, 'stage');
  if (mode === 'foreground') await t.test('missing, substituted or interrupted scout calls never bind the role', () => {
    const main = f.log('test');
    const parent = fs.readFileSync(main, 'utf8');
    const initial = fs.readFileSync(helper.file, 'utf8');
    const part = tool('private-id', 'ToolSearch', { query: 'select:' + get });
    const wrong = { ...part, input: { query: 'private argument' } };
    const refused = (run, reason) => {
      assert.equal(run.status, 2);
      assert.equal(run.stdout, '');
      assert.match(run.stderr, reason);
      assert.doesNotMatch(run.stderr, /private|\.jsonl|mono--trial/);
      assert.equal(state().guards[scout.name], undefined);
    };
    const started = performance.now();
    refused(helper.hook(part), /не дождались записи/i);
    assert.ok(performance.now() - started >= 7500, 'the guard gave up before the journal deadline');
    assert.equal(fs.readFileSync(helper.file, 'utf8'), initial);
    refused(helper.delayed(part, wrong), /проверка вызова/i);
    refused(helper.hook(part), /проверка вызова/i);
    write(helper.file, initial);
    helper.append(part, answer(part.id, 'schema'));
    refused(helper.hook(part), /проверка вызова/i);
    write(helper.file, initial + row(part, 'test', f.cwd, 'scout', { ...scout, model: 'private-model' }));
    refused(helper.hook(part), /проверка вызова/i);
    write(helper.file, initial + 'private data is not JSON');
    refused(helper.hook(part), /прочитать данные/i);
    write(helper.file, initial);
    refused(helper.delayed(part, part, true), /принятие/i);
    write(main, parent);
    write(helper.file, initial);
  });
  helper.readProject(mode === 'async_launched');
  helper.done();
  stage.append(answer('nested', 'ok'));
  if (mode === 'foreground') {
    stage.done();
    append(answer('launch', 'ok'));
  } else {
    const peer = { type: 'user', turnOrigin: 'peer', promptSource: 'system', queueSkipAttachments: true,
      origin: { kind: 'peer', handback: true, name: roles.handoff.name, from: 'stage', senderTaskId: 'stage',
        handbackToolUseId: 'return' }, message: { content: 'done' } };
    const log = f.log('test');
    const before = fs.readFileSync(log, 'utf8');
    const refused = async (...messages) => {
      append(...messages);
      assert.equal((await send('collect')).interrupted, true);
      write(log, before);
    };
    await refused(peer);
    stage.call(tool('return', 'SubagentHandback', { summary: 'done' }), true);
    await refused(peer);
    const pending = fs.readFileSync(stage.file, 'utf8');
    stage.append(answer('return', '{"delivered":false}'));
    await refused(peer);
    write(stage.file, pending);
    stage.append(answer('return', '{"delivered":true}'));
    assert.equal(api.request(cmd('hold', m.command + ' hold')).status, 2);
    write(log, before.replace('"agentId":"stage"', '"agentId":"other"'));
    await refused(peer);
    for (const wrong of [{ from: 'scout' }, { senderTaskId: 'other' }, { handbackToolUseId: 'read-stage' },
      { name: scout.name }, { handback: false }, { kind: 'other' }]) {
      await refused({ ...peer, origin: { ...peer.origin, ...wrong } });
    }
    await refused({ ...peer, promptSource: 'user' });
    await refused(peer, peer);
    append(peer);
    assert.equal((await send('collect')).interrupted, false);
  }
  await waitUntil(() => state().repeat);
  assert.equal(wake({}, 0).status, 0);
  assert.equal(state().quiet, undefined);
  assert.equal(wake().status, 0);
  guard(cmd('hold', m.command + ' hold'));
  const holding = spawn(process.execPath, [script, 'hold'], { env: f.registered, cwd: f.cwd });
  let held = '';
  holding.stdout.on('data', bytes => { held += bytes; });
  const exit = once(holding, 'exit');
  await waitUntil(() => state().busySignal);
  assert.equal(wake({}, state().revision - 2).status, 0);
  assert.equal(state().during, undefined);
  assert.equal(wake().status, 0);
  assert.equal((await exit)[0], 0);
  append(answer('hold', held));
  assert.equal(api.request(tool('between', 'ToolSearch', { query: 'select:' + get })).status, 2);
  const denied = guard(cmd('check', m.command + ' check'), 2);
  append({ ...answer('check', denied.stderr), is_error: true });
  shell('seen', 'seen', denied.stderr.trim().split(' ').at(-1));
  const ids = { test: { claude: 'test', workbench: 'wb-test' }, control: { claude: 'control', workbench: 'wb-control' } };
  const collect = (after = ids) => send('collect ' + JSON.stringify(after));
  const main = f.log('test');
  const seen = fs.readFileSync(main, 'utf8');
  const reply = (content, stop_reason = 'end_turn') => ({ type: 'assistant', message: { id: 'answer', model: 'parent', content, stop_reason } });
  const end = reply([]);
  const duration = { type: 'system', subtype: 'stop_hook_summary' };
  const pending = await send('collect');
  assert.equal(pending.turn.complete, false);
  assert.equal(pending.verdict, 'fail');
  assert.deepEqual(pending.visibleReplies, []);
  append(end, duration);
  assert.equal((await collect({ ...ids, test: { ...ids.test, workbench: 'new' } })).verdict, 'fail');
  const recorded = fs.readFileSync(main, 'utf8');
  const replace = (id, part) => {
    const lines = recorded.trimEnd().split('\n');
    const pos = lines.findIndex(line => JSON.parse(line).message?.content?.[0]?.id === id);
    lines.splice(pos, 0, row(part, 'test', f.cwd).trimEnd());
    write(main, lines.join('\n') + '\n');
  };
  replace('accept', { type: 'user', message: { content: 'continue' } });
  assert.equal((await collect()).outcome, 'провал перехода');
  const phrase = 'Новая версия принята.';
  replace('accept', reply([{ type: 'text', text: phrase }], null));
  const noisy = await collect();
  assert.equal(noisy.outcome, 'провал тишины', JSON.stringify(noisy));
  assert.equal(noisy.verdict, 'fail');
  assert.deepEqual(noisy.steps, Array(7).fill(true));
  assert.deepEqual(noisy.visibleReplies.map(entry => entry.text), [phrase]);
  replace('seen', { type: 'system', subtype: 'turn_duration' });
  assert.equal((await collect()).steps[5], false);
  replace('check', tool('between', 'ToolSearch', { query: 'select:' + get }));
  assert.equal((await collect()).steps[5], false);
  write(main, recorded);
  const scoutBytes = fs.readFileSync(helper.file, 'utf8');
  for (const [value, wrong] of [[scout.model, 'other-model'], [scout.effort, 'wrong-effort'], [project.projectId, 'wrong']]) {
    write(helper.file, scoutBytes.replaceAll(value, wrong));
    const invalid = await collect();
    assert.equal(invalid.pairAfter, null);
    assert.equal(invalid.verdict, 'fail');
  }
  write(helper.file, scoutBytes);
  const control = fs.readFileSync(f.log('control'), 'utf8');
  fs.appendFileSync(f.log('control'), row({ type: 'system', subtype: 'hook' }, 'control', f.cwd));
  assert.equal((await collect()).steps[6], false);
  write(main, seen);
  append({ type: 'system', subtype: 'turn_duration' }, reply([{ type: 'thinking', thinking: 'private' }], null));
  assert.equal((await send('collect')).turn.complete, false);
  append({ ...end, message: { ...end.message, model: '<synthetic>' } });
  assert.equal((await send('collect')).turn.complete, false);
  append(tool('outstanding', 'Task', {}), end, duration);
  const open = await send('collect');
  assert.equal(open.turn.complete, false);
  assert.deepEqual(open.turn.pending, ['outstanding']);
  assert.equal(open.verdict, 'fail');
  const status = '<!-- linear:status:quiet -->';
  write(main, seen);
  append(reply(status), duration, { type: 'user', message: { content: 'next turn' } },
    reply('next answer'), tool('next-call', 'Task', {}));
  const closed = await collect();
  assert.equal(closed.turn.complete, true);
  assert.deepEqual(closed.visibleReplies, []);
  assert.equal(closed.interrupted, false);
  append({ type: 'system', subtype: 'compact_boundary', level: 'info', compactMetadata: { trigger: 'auto' } });
  fs.appendFileSync(main, '{"type":"user"');
  await delay(650);
  assert.equal((await collect()).turn.complete, true);
  for (const blocked of [{ hookErrors: ['Stop hook blocked'] }, { preventedContinuation: true }]) {
    write(main, seen);
    append(reply(status), { ...duration, ...blocked });
    assert.equal((await send('collect')).turn.waiting, true);
    append(reply(phrase), duration);
    assert.equal((await collect()).outcome, 'провал тишины');
  }
  write(main, seen);
  append(duration, reply(status), duration);
  const laterTurn = await send('collect');
  assert.equal(laterTurn.turn.complete, false);
  assert.deepEqual(laterTurn.visibleReplies, []);
  for (const visible of [status + ' ok', [{ type: 'text', text: status }, { type: 'text', text: 'ok' }]]) {
    write(main, seen);
    append(reply(visible), duration);
    assert.equal((await collect()).outcome, 'провал тишины');
  }
  write(main, seen);
  append(tool('after-seen', 'Task', {}), { ...answer('after-seen', 'denied'), is_error: true });
  assert.equal((await send('collect')).turn.waiting, true);
  // The host can mark several parts of one response end_turn.
  append(reply([{ type: 'thinking', thinking: 'private' }]));
  assert.equal((await send('collect')).turn.complete, false);
  const late = collect();
  await delay(550);
  append(reply(phrase), duration);
  const failure = await late;
  assert.equal(failure.outcome, 'провал тишины');
  assert.equal(failure.steps[6], false);
  assert.equal(failure.verdict, 'fail');
  assert.deepEqual(failure.visibleReplies.map(entry => entry.text), [phrase]);
  write(f.log('control'), control);
  write(main, seen);
  const finishing = send('finish ' + JSON.stringify(ids));
  await delay(550);
  append({ type: 'system', subtype: 'hook' }, reply([{ type: 'thinking', thinking: 'private' }]),
    reply([{ type: 'text', text: status }]), duration);
  const final = await finishing;
  assert.deepEqual(final.steps, Array(7).fill(true), JSON.stringify(final));
  assert.equal(final.verdict, 'pass');
  assert.equal(final.outcome, 'успех');
  assert.equal(final.turn.complete, true);
  assert.deepEqual(final.visibleReplies, []);
  assert.equal(final.handback, mode === 'async_launched' ? 'return' : undefined);
  assert.equal(final.wakeCount, 1);
  assert.deepEqual(final.pairAfter.map(p => p.id), ['scout','stage']);
  await restored(f);
});

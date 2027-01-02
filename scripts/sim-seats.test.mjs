import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monoHome } from './mono-home.mjs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EXIT, configRequest, grant, hold, request, listTickets, databaseFile, mark, stopped, end, verdict, show, readJournal, ticketKey, ticketId, simSeatsDir, findSession, productLimit, statusLines, startTrial, endTrial, summarize, trialSummary } from './sim-seats.mjs';
import { atomicJson, processStartEpoch } from './runtime.mjs';
import { productId } from './settings.mjs';

const progressFile = (root, issue, head, scope = 'task') => path.join(root, 'qa', issue, head, `${scope}-progress.json`);
const writeHostState = (root, value) => {
  const file = path.join(root, 'qa/state.json');
  const next = { ...value, revision: (value.revision ?? 0) + 1 };
  atomicJson(file, next);
  return { file, revision: next.revision };
};
const advanceHostState = (root, { issue, head }) => {
  const file = path.join(root, 'qa/state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (state.tasks?.[issue]) state.tasks[issue].head = head;
  state.revision = (state.revision ?? 0) + 1;
  atomicJson(file, state);
  return state.revision;
};

const screenCheckRequestFile = (root, issue, attempt) => path.join(root, 'consumed', `${issue}-a${attempt}`, 'screen-check-request.json');
function writeScreenCheckRequest(root, issue, attempt, { head, collectionId, pins, now = new Date().toISOString() }) {
  const file = screenCheckRequestFile(root, issue, attempt);
  const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (existing && existing.head === head && existing.collectionId === collectionId) return file;
  atomicJson(file, { issue, attempt, head, collectionId, pins, requestedAt: now });
  return file;
}

// MONO-526: the machine's simulator seats. Tests never touch the real ~/.mono/sim-seats.
const fallbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-sim-seats-'));
process.env.MONO_SIM_SEATS_DIR = fallbackDir;
process.on('exit', () => fs.rmSync(fallbackDir, { recursive: true, force: true }));
const packRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(packRoot, 'scripts/sim-seats.mjs');
const scratch = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-sim-seats-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
// Keepers are processes the tests started (through hold): stopped before the directory goes.
function keepersOf(dir) {
  try { return listTickets(dir).map(ticket => ticket.keeper?.pid).filter(Boolean); }
  catch { return []; }
}
const seatsDir = (t, machine) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-sim-seats-')), dir = path.join(base, 'sim-seats');
  t.after(() => {
    for (const pid of keepersOf(dir)) try { process.kill(pid, 'SIGKILL'); } catch {}
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  });
  if (machine !== undefined) { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'machine.json'), JSON.stringify({ seats: machine, measured: '2026-12-02' })); }
  return dir;
};
// A stand-in orchestrator session: a process the test owns and may stop.
const started = new Set();
process.on('exit', () => { for (const child of started) try { child.kill('SIGKILL'); } catch {} });
function session(t) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore' });
  started.add(child);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  return { pid: child.pid, procStart: processStartEpoch(child.pid), child };
}
const kill = async owner => { const gone = new Promise(resolve => owner.child.once('exit', resolve)); owner.child.kill('SIGKILL'); await gone; };
const stand = (issue, extra = {}) => ({ product: 'app', seats: 2, kind: 'stand', issue, launch: `launch-${issue}`, ...extra });
const ask = (dir, input, owner) => request(input, { dir, session: { pid: owner.pid, procStart: owner.procStart } });
const status = (dir, id) => show({ ticket: id }, { dir }).ticket;
function evidence(dir, ticket, body) {
  const file = path.join(dir, `${ticket}-${Math.random().toString(16).slice(2)}.stop.json`);
  fs.writeFileSync(file, JSON.stringify({ ticket, ...body }));
  return file;
}
// Takes the granted ticket through starting and ready with a run id.
function raise(dir, id, run = `run-${id}`, udid = `udid-${id}`) {
  assert.equal(mark({ ticket: id, stand: 'starting', attempt: `attempt-${id}` }, { dir }).code, EXIT.ok);
  assert.equal(mark({ ticket: id, stand: 'ready', udid, run }, { dir }).code, EXIT.ok);
  return { run, udid };
}
const stopRun = (dir, id, { run, udid }) => stopped({ ticket: id, evidence: evidence(dir, id, { run, udid, checks: { runFinished: true, resourcesGone: true } }) }, { dir });
const at = (h, m) => new Date(Date.UTC(2026, 10, 26, h, m)).toISOString();
const row = (id, product, status, seats, requestedAt, seq) => ({ id, product, status, seats, requestedAt, seq });

test('grant: holders first, waiters by request time, a product limit and a machine limit', () => {
  // AE4: machine 3, product X with one seat held by X-1; X-2 asked at 10:00 waits, Y-1 asked at 10:05 gets a seat.
  const tickets = [row('X-1', 'x', 'ready', 1, at(9, 0), 1), row('X-2', 'x', 'waiting', 1, at(10, 0), 2), row('Y-1', 'y', 'waiting', 1, at(10, 5), 3)];
  assert.deepEqual(grant(tickets, 3), { granted: ['Y-1'], abandoned: [] });
  // 26.11.2026 with two seats: 884 holds, 880 gets the second seat at once, 882 the first one freed.
  const day = [row('884', 'app', 'ready', 2, at(8, 0), 1), row('880', 'app', 'waiting', 2, at(9, 0), 2), row('882', 'app', 'waiting', 2, at(9, 30), 3)];
  assert.deepEqual(grant(day, 2).granted, ['880']);
  day[1].status = 'ready'; day[0].status = 'stopped';
  assert.deepEqual(grant(day, 2).granted, ['882']);
  // Different declared seats of one product: the limit is the smallest among live tickets.
  const mixed = [row('a', 'p', 'ready', 3, at(8, 0), 1), row('b', 'p', 'waiting', 1, at(8, 1), 2), row('c', 'p', 'waiting', 3, at(8, 2), 3)];
  assert.equal(productLimit(mixed, 'p'), 1);
  assert.deepEqual(grant(mixed, 5).granted, []);
  mixed[1].status = 'cancelled';
  assert.deepEqual(grant(mixed, 5).granted, ['c']);
  // A stale waiter is abandoned and the next one served; ties keep the request order.
  const stale = [row('s1', 'p', 'waiting', 1, at(8, 0), 1), row('s2', 'p', 'waiting', 1, at(8, 0), 2)];
  assert.deepEqual(grant(stale, 1, ticket => ticket.id !== 's1'), { granted: ['s2'], abandoned: ['s1'] });
});

test('AE1: product and machine with two seats; 880 gets a seat beside 884, after its stop the next waiter gets it', t => {
  const dir = seatsDir(t, 2), owner = session(t);
  const pass884 = ask(dir, stand('APP-884'), owner); raise(dir, pass884.id);
  const check880 = ask(dir, stand('APP-880'), owner);
  assert.equal(check880.status, 'granted', '880 is granted at once');
  const waiting882 = ask(dir, stand('APP-882'), owner);
  assert.equal(waiting882.status, 'waiting');
  const run880 = raise(dir, check880.id);
  assert.equal(stopRun(dir, check880.id, run880).code, EXIT.ok);
  assert.equal(status(dir, waiting882.id).status, 'granted', 'the next waiter gets the freed seat');
  assert.equal(status(dir, pass884.id).status, 'ready', '884 keeps its seat');
});

test('AE2 and AE3: a full product waits; the first waiter gets the freed seat; one seat lets one check at a time', t => {
  const dir = seatsDir(t, 2), owner = session(t);
  const a = ask(dir, stand('APP-884'), owner), b = ask(dir, stand('APP-880'), owner);
  const runA = raise(dir, a.id); raise(dir, b.id);
  const w882 = ask(dir, stand('APP-882'), owner), w883 = ask(dir, stand('APP-883'), owner);
  assert.deepEqual([w882.status, w883.status], ['waiting', 'waiting'], 'no grant while 2 of 2 are held');
  stopRun(dir, a.id, runA);
  assert.deepEqual([status(dir, w882.id).status, status(dir, w883.id).status], ['granted', 'waiting']);
  // AE3: a product with one seat.
  const single = seatsDir(t, 3);
  const first = ask(single, stand('APP-1', { seats: 1 }), owner), second = ask(single, stand('APP-2', { seats: 1 }), owner);
  assert.deepEqual([first.status, second.status], ['granted', 'waiting']);
  const run = raise(single, first.id);
  assert.equal(status(single, second.id).status, 'waiting');
  stopRun(single, first.id, run);
  assert.equal(status(single, second.id).status, 'granted');
});

test('U3: before starting end or session death returns the seat; after it only a confirmed stop does', async t => {
  const dir = seatsDir(t, 1), owner = session(t), next = session(t);
  // end before starting.
  const ended = ask(dir, stand('APP-1'), owner), queued = ask(dir, stand('APP-2'), next);
  assert.equal(end({ ticket: ended.id }, { dir }).code, EXIT.ok);
  assert.equal(status(dir, queued.id).status, 'granted');
  assert.equal(end({ ticket: queued.id }, { dir }).code, EXIT.ok);
  // Session death before starting.
  const dying = session(t), lost = ask(dir, stand('APP-3'), dying), after = ask(dir, stand('APP-4'), next);
  assert.equal(lost.status, 'granted');
  await kill(dying);
  assert.equal(status(dir, after.id).status, 'granted', 'the dead session\'s ticket was cancelled');
  assert.equal(status(dir, lost.id).status, 'cancelled');
  assert.equal(end({ ticket: after.id }, { dir }).code, EXIT.ok);
  // After starting: session death and end keep the seat; the next waits for stopped.
  const crashed = session(t), held = ask(dir, stand('APP-5'), crashed), waiter = ask(dir, stand('APP-6'), next);
  mark({ ticket: held.id, stand: 'starting', attempt: 'attempt-5' }, { dir });
  await kill(crashed);
  assert.equal(status(dir, waiter.id).status, 'waiting');
  const awaiting = status(dir, held.id);
  assert.equal(awaiting.status, 'awaiting-stop');
  assert.match(awaiting.awaitingStop.reason, /session ended after stand starting/);
  assert.equal(end({ ticket: held.id }, { dir }).code, EXIT.notConfirmed);
  // No confirmation: the seat stays held.
  const vague = evidence(dir, held.id, { attempt: 'attempt-5', run: null, checks: { noRunForAttempt: true } });
  assert.equal(stopped({ ticket: held.id, evidence: vague }, { dir }).code, EXIT.notConfirmed);
  assert.equal(status(dir, waiter.id).status, 'waiting');
  // (a) the launch will not happen and left nothing.
  const branchA = evidence(dir, held.id, { attempt: 'attempt-5', run: null, checks: { noRunForAttempt: true, portFree: true } });
  assert.equal(stopped({ ticket: held.id, evidence: branchA }, { dir }).code, EXIT.ok);
  assert.equal(status(dir, waiter.id).status, 'granted');
  // (b) this run was found and its cleanup confirmed.
  const queued2 = ask(dir, stand('APP-7'), next);
  mark({ ticket: waiter.id, stand: 'starting', attempt: 'attempt-6' }, { dir });
  const wrongAttempt = evidence(dir, waiter.id, { attempt: 'attempt-5', run: 'run-6', checks: { runFinished: true, resourcesGone: true } });
  assert.equal(stopped({ ticket: waiter.id, evidence: wrongAttempt }, { dir }).code, EXIT.notConfirmed);
  const branchB = evidence(dir, waiter.id, { attempt: 'attempt-6', run: 'run-6', checks: { runFinished: true, resourcesGone: true } });
  assert.equal(stopped({ ticket: waiter.id, evidence: branchB }, { dir }).code, EXIT.ok);
  assert.equal(status(dir, queued2.id).status, 'granted');
});

test('keys: a repeat is one ticket; task and project, a continuation and another launch are new tickets', t => {
  const dir = seatsDir(t, 4), owner = session(t), root = scratch(t), head = 'a'.repeat(40);
  fs.mkdirSync(path.join(root, 'qa'));
  fs.writeFileSync(path.join(root, 'qa/state.json'), JSON.stringify({ tasks: { 'APP-9': { head } } }));
  const pass = scope => ({ product: 'app', seats: 4, kind: 'qa-pass', issue: 'APP-9', head, scope, expectations: 'e1', root });
  const task = ask(dir, pass('task'), owner), again = ask(dir, pass('task'), owner), project = ask(dir, pass('project'), owner);
  assert.equal(task.id, again.id);
  assert.notEqual(task.id, project.id);
  const continued = ask(dir, { ...pass('task'), continuation: 1 }, owner);
  assert.notEqual(continued.id, task.id);
  assert.ok(continued.requestedAt >= task.requestedAt && continued.seq > task.seq, 'the continuation has its own request time');
  // stand: the same launch id is the same ticket, another launch of the same task a new one.
  const first = ask(dir, stand('APP-9', { seats: 4 }), owner);
  assert.equal(ask(dir, stand('APP-9', { seats: 4 }), owner).id, first.id);
  assert.notEqual(ask(dir, stand('APP-9', { seats: 4, launch: 'other' }), owner).id, first.id);
  assert.equal(ticketId(ticketKey(stand('APP-9'))), ticketId(ticketKey(stand('APP-9', { seats: 3 }))), 'declared seats are not part of the key');
  assert.equal(readJournal(dir).filter(event => event.event === 'requested').length, 5);
});

test('freshness: a changed build or another collectionId abandons the ticket instead of granting it', t => {
  const dir = seatsDir(t, 1), owner = session(t), root = scratch(t), head = 'b'.repeat(40);
  const note = screenCheckRequestFile(root, 'APP-880', 2);
  fs.mkdirSync(path.dirname(note), { recursive: true });
  fs.writeFileSync(note, JSON.stringify({ issue: 'APP-880', attempt: 2, head, collectionId: 'c-2' }));
  fs.mkdirSync(path.join(root, 'qa'));
  fs.writeFileSync(path.join(root, 'qa/state.json'), JSON.stringify({ tasks: { 'APP-884': { head } } }));
  const blocker = ask(dir, stand('APP-1'), owner);
  const check = ask(dir, { product: 'app', seats: 2, kind: 'screen-check', issue: 'APP-880', attempt: 2, head, collection: 'c-2', root }, owner);
  const pass = ask(dir, { product: 'app', seats: 2, kind: 'qa-pass', issue: 'APP-884', head, scope: 'task', expectations: 'e', root }, owner);
  assert.deepEqual([check.status, pass.status], ['waiting', 'waiting']);
  fs.writeFileSync(note, JSON.stringify({ issue: 'APP-880', attempt: 2, head, collectionId: 'c-3' }));
  fs.writeFileSync(path.join(root, 'qa/state.json'), JSON.stringify({ tasks: { 'APP-884': { head: 'c'.repeat(40) } } }));
  end({ ticket: blocker.id }, { dir });
  assert.equal(status(dir, check.id).status, 'abandoned');
  assert.equal(status(dir, pass.id).status, 'abandoned');
  const abandoned = readJournal(dir).filter(event => event.event === 'abandoned');
  assert.deepEqual(abandoned.map(event => event.reason), ['screen-check request has another collectionId', 'qa/state.json has another head for the task']);
  // A current request is granted.
  fs.writeFileSync(note, JSON.stringify({ issue: 'APP-880', attempt: 2, head, collectionId: 'c-3' }));
  assert.equal(ask(dir, { product: 'app', seats: 2, kind: 'screen-check', issue: 'APP-880', attempt: 2, head, collection: 'c-3', root }, owner).status, 'granted');
});

test('the old recipe end to end: ready without a run id, checks, stop evidence; several seats need the run id', t => {
  const dir = seatsDir(t, 2), owner = session(t);
  const one = ask(dir, stand('APP-1', { seats: 1 }), owner), two = ask(dir, stand('APP-2', { seats: 1 }), owner);
  mark({ ticket: one.id, stand: 'starting', attempt: 'a1' }, { dir });
  mark({ ticket: one.id, stand: 'ready', udid: 'U-1' }, { dir });
  assert.throws(() => mark({ ticket: one.id, check: 'started', udid: 'U-other', evidence: 'rec' }, { dir }), /simulator U-1/);
  assert.equal(mark({ ticket: one.id, check: 'started', udid: 'U-1', evidence: 'check-1.json' }, { dir }).code, EXIT.ok);
  assert.equal(mark({ ticket: one.id, check: 'ended', udid: 'U-1', evidence: 'check-1.json' }, { dir }).code, EXIT.ok);
  const partial = evidence(dir, one.id, { run: null, udid: 'U-1', checks: { groupStopped: true } });
  assert.equal(stopped({ ticket: one.id, evidence: partial }, { dir }).code, EXIT.notConfirmed, 'a group stop alone is not a stop of the run');
  assert.equal(status(dir, two.id).status, 'waiting');
  const full = evidence(dir, one.id, { run: null, udid: 'U-1', checks: { groupStopped: true, portSilent: true, simulatorGone: true } });
  assert.equal(stopped({ ticket: one.id, evidence: full }, { dir }).code, EXIT.ok);
  assert.equal(status(dir, two.id).status, 'granted');
  // A product with two seats and no run id: the same evidence does not return the seat.
  const many = seatsDir(t, 2);
  const shared = ask(many, stand('APP-3', { seats: 2 }), owner);
  mark({ ticket: shared.id, stand: 'starting', attempt: 'a3' }, { dir: many });
  mark({ ticket: shared.id, stand: 'ready', udid: 'U-3' }, { dir: many });
  const same = evidence(many, shared.id, { run: null, udid: 'U-3', checks: { groupStopped: true, portSilent: true, simulatorGone: true } });
  const result = stopped({ ticket: shared.id, evidence: same }, { dir: many });
  assert.equal(result.code, EXIT.notConfirmed);
  assert.equal(result.ticket.status, 'awaiting-stop');
  assert.equal(result.ticket.seat, true);
});

test('journal: UTC events from request to verdict, wait = granted - requested, verdicts kept apart', t => {
  const dir = seatsDir(t, 1), owner = session(t);
  const first = ask(dir, stand('APP-1', { seats: 1 }), owner), second = ask(dir, stand('APP-2', { seats: 1 }), owner);
  const run = raise(dir, first.id);
  mark({ ticket: first.id, check: 'started', udid: run.udid, evidence: 'r1' }, { dir });
  mark({ ticket: first.id, check: 'ended', udid: run.udid, evidence: 'r1' }, { dir });
  verdict({ ticket: first.id, outcome: 'failed' }, { dir });
  stopRun(dir, first.id, run);
  const run2 = raise(dir, second.id);
  verdict({ ticket: second.id, outcome: 'stand-failure' }, { dir });
  stopRun(dir, second.id, run2);
  assert.throws(() => verdict({ ticket: first.id, outcome: 'maybe' }, { dir }), /--outcome/);
  const journal = readJournal(dir);
  assert.ok(journal.every(event => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(event.at)), 'UTC times');
  assert.deepEqual(journal.filter(event => event.ticket === first.id).map(event => event.event),
    ['requested', 'granted', 'stand-starting', 'stand-ready', 'check-started', 'check-ended', 'verdict', 'stand-stopped']);
  assert.deepEqual(journal.filter(event => event.event === 'verdict').map(event => [event.issue, event.outcome]), [['APP-1', 'failed'], ['APP-2', 'stand-failure']]);
  const granted = journal.find(event => event.event === 'granted' && event.ticket === second.id);
  assert.equal(granted.waitMs, Date.parse(granted.at) - Date.parse(granted.requestedAt));
  const stop = journal.find(event => event.event === 'stand-stopped' && event.ticket === first.id);
  assert.ok(stop.evidence && Number.isFinite(stop.peakLoad) && Number.isFinite(stop.minFreeMem), 'the stop carries its evidence, peak load and least free memory');
});

test('environment: the first hold creates the directory; one that cannot be created is an error; a dead session pid is refused', async t => {
  const parent = scratch(t), blocked = path.join(parent, 'file');
  fs.writeFileSync(blocked, '');
  const owner = session(t);
  assert.throws(() => ask(path.join(blocked, 'sim-seats'), stand('APP-1'), owner), error => error.exitCode === EXIT.error && /cannot be created or written/.test(error.message));
  assert.throws(() => mark({ ticket: 's-x', stand: 'starting', attempt: 'a' }, { dir: path.join(parent, 'missing') }), /hold creates it/);
  assert.equal(simSeatsDir({ MONO_WORKFLOW_STATE_ROOT: '/state' }), '/state/sim-seats');
  assert.equal(simSeatsDir({}), path.join(monoHome(), 'sim-seats'));
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.throws(() => findSession(dead), /not running/);
  assert.throws(() => request({ ...stand('APP-1'), seats: 0 }, { dir: path.join(parent, 'x'), session: owner }), /--seats/);
});

// The command line: real processes, a keeper per ticket, a fake orchestrator session.
function cli(t, dir, args, { session: owner } = {}) {
  const env = { ...process.env, MONO_SIM_SEATS_DIR: dir, MONO_SIM_SEATS_POLL_MS: '20', MONO_SIM_SEATS_SAMPLE_MS: '50' };
  const child = spawn(process.execPath, [script, ...args, ...(owner ? ['--session', String(owner.pid)] : [])], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => stdout += data); child.stderr.on('data', data => stderr += data);
  const done = new Promise(resolve => child.once('exit', code => resolve({ code, stdout, stderr })));
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  return Object.assign(done, { child });
}
const ticketOf = out => /ticket=(\S+)/.exec(out)?.[1];
const until = async (check, ms = 10000) => { const deadline = Date.now() + ms; while (!check()) { if (Date.now() > deadline) throw new Error('timed out'); await new Promise(resolve => setTimeout(resolve, 20)); } };
const standArgs = (issue, ...extra) => ['hold', '--product', 'app', '--kind', 'stand', '--issue', issue, '--launch', `l-${issue}`, ...extra];

test('cli: a clean machine gets its one seat with one warning; a race for the last seat has one winner', async t => {
  const dir = seatsDir(t), owner = session(t);
  const first = await cli(t, dir, standArgs('APP-1'), { session: owner });
  assert.equal(first.code, EXIT.ok, first.stderr);
  assert.match(first.stdout, /^granted ticket=s-[0-9a-f]{16} status=granted product=app issue=APP-1/);
  assert.equal(first.stderr.match(/machine\.json missing or invalid/g)?.length, 1, 'one warning');
  assert.ok(fs.statSync(dir).isDirectory());
  // Two processes race for the seat after the first returns it.
  const racers = [cli(t, dir, standArgs('APP-2'), { session: owner }), cli(t, dir, standArgs('APP-3'), { session: owner })];
  await until(() => readJournal(dir).filter(event => event.event === 'requested').length === 3);
  const ended = await cli(t, dir, ['end', '--ticket', ticketOf(first.stdout)]);
  assert.equal(ended.code, EXIT.ok, ended.stderr);
  const winner = await Promise.race(racers);
  assert.equal(winner.code, EXIT.ok, `${winner.stdout}${winner.stderr}`);
  await new Promise(resolve => setTimeout(resolve, 300));
  const granted = readJournal(dir).filter(event => event.event === 'granted');
  assert.equal(granted.length, 2, `exactly one racer got the seat: ${JSON.stringify(readJournal(dir))}`);
  const loser = racers.find(run => run.child.exitCode === null);
  assert.ok(loser, 'the other racer still waits');
  // The keeper of the waiting ticket samples nothing yet, the holder's keeper samples load and memory.
  const held = ticketOf(winner.stdout);
  await until(() => status(dir, held).sampledAt);
  assert.ok(Number.isFinite(status(dir, held).peakLoad));
});

test('cli: parallel holds of one key give one ticket and one "already granted"; a second starting is "already started"', async t => {
  // Two orchestrator sessions deliver the same event; the same session asking again is covered by the next test.
  const dir = seatsDir(t, 2), owner = session(t), twin = session(t);
  const runs = await Promise.all([cli(t, dir, standArgs('APP-5'), { session: owner }), cli(t, dir, standArgs('APP-5'), { session: twin })]);
  assert.deepEqual(runs.map(run => run.code).sort(), [EXIT.ok, EXIT.alreadyGranted]);
  assert.equal(new Set(runs.map(run => ticketOf(run.stdout))).size, 1);
  assert.equal(readJournal(dir).filter(event => event.event === 'requested').length, 1);
  const id = ticketOf(runs[0].stdout);
  const starts = await Promise.all([cli(t, dir, ['mark', '--ticket', id, '--stand', 'starting', '--attempt', 'a1']), cli(t, dir, ['mark', '--ticket', id, '--stand', 'starting', '--attempt', 'a2'])]);
  assert.deepEqual(starts.map(run => run.code).sort(), [EXIT.ok, EXIT.alreadyStarted]);
  assert.equal((await cli(t, dir, ['mark', '--ticket', id, '--stand', 'starting', '--attempt', 'a1'])).code, EXIT.alreadyStarted);
  // After starting the hold of the same key is still "already granted"; the keeper and the hold exiting keep the seat.
  assert.equal((await cli(t, dir, standArgs('APP-5'), { session: owner })).code, EXIT.alreadyGranted);
  const keeper = status(dir, id).keeper.pid;
  process.kill(keeper, 'SIGKILL');
  await until(() => { try { process.kill(keeper, 0); return false; } catch { return true; } });
  assert.equal(status(dir, id).status, 'starting');
  const file = evidence(dir, id, { attempt: status(dir, id).attempt, run: null, checks: { noRunForAttempt: true, portFree: true } });
  const stop = await cli(t, dir, ['stopped', '--ticket', id, '--evidence', file]);
  assert.equal(stop.code, EXIT.ok, stop.stderr);
  assert.match(stop.stdout, /^stopped ticket=/);
  const refused = await cli(t, dir, ['verdict', '--ticket', id, '--outcome', 'nope']);
  assert.equal(refused.code, EXIT.usage);
});

test('cli: an invalid machine.json is one machine seat with one warning, however long the hold waits', async t => {
  const dir = seatsDir(t, 1), owner = session(t);
  fs.writeFileSync(path.join(dir, 'machine.json'), JSON.stringify({ seats: 'two' }));
  const first = await cli(t, dir, standArgs('APP-1', '--seats', '3'), { session: owner });
  assert.equal(first.code, EXIT.ok, first.stderr);
  const second = cli(t, dir, standArgs('APP-2', '--seats', '3'), { session: owner });
  await until(() => readJournal(dir).some(event => event.event === 'requested' && event.issue === 'APP-2'));
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(second.child.exitCode, null, 'the product has room, the machine has one seat');
  second.child.kill('SIGKILL');
  const { stderr } = await second;
  assert.equal(stderr.match(/machine\.json missing or invalid/g)?.length, 1);
});

test('review fixes: a found run confirms a several-seat stop; check intervals pair; pinned keys; the announcing session owns the ticket', async t => {
  const dir = seatsDir(t, 2), owner = session(t), other = session(t);
  const shared = ask(dir, stand('APP-3', { seats: 2 }), owner);
  mark({ ticket: shared.id, stand: 'starting', attempt: 'a3' }, { dir });
  mark({ ticket: shared.id, stand: 'ready', udid: 'U-3' }, { dir });
  assert.throws(() => mark({ ticket: shared.id, check: 'ended', udid: 'U-3', evidence: 'r9' }, { dir }), /no check started/);
  mark({ ticket: shared.id, check: 'started', udid: 'U-3', evidence: 'r1' }, { dir });
  mark({ ticket: shared.id, check: 'started', udid: 'U-3', evidence: 'r1' }, { dir });
  mark({ ticket: shared.id, check: 'ended', udid: 'U-3', evidence: 'r1' }, { dir });
  mark({ ticket: shared.id, check: 'ended', udid: 'U-3', evidence: 'r1' }, { dir });
  assert.deepEqual(readJournal(dir).filter(event => event.event.startsWith('check-')).map(event => event.event), ['check-started', 'check-ended']);
  const found = evidence(dir, shared.id, { run: 'run-found', udid: 'U-3', checks: { runFinished: true, resourcesGone: true } });
  assert.equal(stopped({ ticket: shared.id, evidence: found }, { dir }).code, EXIT.ok);
  assert.equal(readJournal(dir).find(event => event.event === 'stand-stopped').run, 'run-found');
  const pinned = issue => ({ product: 'app', seats: 2, kind: 'pinned', issue, head: 'd'.repeat(40), expectations: 'e', trial: 'tr-1', repo: '/r' });
  assert.equal(ticketId(ticketKey(pinned('APP-1'))), ticketId(ticketKey(pinned('APP-2'))), 'a pinned version is keyed by SHA, expectations and trial');
  // Session B wins the announcement of a ticket A filed: B's session owns it, A ending does not cancel it.
  const filed = ask(dir, stand('APP-8'), owner);
  const won = await hold(stand('APP-8'), { dir, keeper: false, session: { pid: other.pid, procStart: other.procStart } });
  assert.equal(won.code, EXIT.ok);
  assert.equal(won.ticket.id, filed.id);
  await kill(owner);
  assert.equal(status(dir, filed.id).status, 'granted');
  // A reopened key is a new ticket: a late end or mark naming the old one never touches it.
  assert.equal(end({ ticket: filed.id }, { dir }).code, EXIT.ok);
  const reopened = ask(dir, stand('APP-8'), other);
  assert.equal(reopened.id, `${filed.id}-2`);
  assert.equal(reopened.status, 'granted');
  assert.equal(end({ ticket: filed.id }, { dir }).code, EXIT.ok);
  assert.throws(() => mark({ ticket: filed.id, stand: 'starting', attempt: 'late' }, { dir }), /cancelled/);
  assert.equal(status(dir, reopened.id).status, 'granted');
  assert.equal(ask(dir, stand('APP-8'), other).id, reopened.id, 'the key now names the new ticket');
  // A retried check after the stop is recognised; a pinned version needs no issue.
  assert.equal(mark({ ticket: shared.id, check: 'ended', udid: 'U-3', evidence: 'r1' }, { dir }).code, EXIT.ok);
  assert.doesNotThrow(() => ask(dir, { ...pinned('APP-1'), issue: undefined, repo: scratch(t) }, other));
});

test('a stale waiter neither takes a seat nor lowers its product limit', t => {
  const tickets = [row('h', 'p', 'ready', 3, at(8, 0), 1), row('stale', 'p', 'waiting', 1, at(8, 1), 2), row('w', 'p', 'waiting', 3, at(8, 2), 3)];
  assert.deepEqual(grant(tickets, 5, ticket => ticket.id !== 'stale'), { granted: ['w'], abandoned: ['stale'] });
  // Through the queue: a stale screen check behind the queue does not hold back a fresh pass of the same product.
  const dir = seatsDir(t, 3), owner = session(t), root = scratch(t), head = 'e'.repeat(40);
  const note = screenCheckRequestFile(root, 'APP-1', 1);
  fs.mkdirSync(path.dirname(note), { recursive: true });
  fs.writeFileSync(note, JSON.stringify({ head, collectionId: 'old' }));
  const holder = ask(dir, stand('APP-9', { seats: 3 }), owner);
  const stale = ask(dir, { product: 'app', seats: 1, kind: 'screen-check', issue: 'APP-1', attempt: 1, head, collection: 'new', root }, owner);
  assert.equal(stale.status, 'abandoned');
  assert.equal(ask(dir, stand('APP-2', { seats: 3 }), owner).status, 'granted');
  assert.equal(status(dir, holder.id).status, 'granted');
});

test('race: two processes for the last seat, many times, always exactly one winner', async t => {
  const owner = session(t);
  for (let round = 0; round < 8; round++) {
    const dir = seatsDir(t, 1);
    const racers = [cli(t, dir, standArgs(`APP-${round}1`), { session: owner }), cli(t, dir, standArgs(`APP-${round}2`), { session: owner })];
    const first = await Promise.race(racers);
    assert.equal(first.code, EXIT.ok, `${first.stdout}${first.stderr}`);
    await until(() => readJournal(dir).filter(event => event.event === 'requested').length === 2);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(readJournal(dir).filter(event => event.event === 'granted').length, 1, `round ${round}: one grant`);
    assert.equal(racers.filter(run => run.child.exitCode === null).length, 1, `round ${round}: the other waits`);
    for (const run of racers) run.child.kill('SIGKILL');
    for (const pid of keepersOf(dir)) try { process.kill(pid, 'SIGKILL'); } catch {}
  }
});

test('crash: a process killed inside a transaction leaves the queue and journal as they were, and the queue goes on', async t => {
  const dir = seatsDir(t, 1), owner = session(t);
  const before = ask(dir, stand('APP-1'), owner);
  const code = `import(${JSON.stringify(script)}).then(({ request, txHooks }) => {
    txHooks.beforeCommit = () => { require('node:fs').writeSync(1, 'in-tx\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); };
    request(${JSON.stringify(stand('APP-2'))}, { dir: ${JSON.stringify(dir)}, session: ${JSON.stringify({ pid: owner.pid, procStart: owner.procStart })} });
  });`;
  const child = spawn(process.execPath, ['--input-type=commonjs', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await new Promise((resolve, reject) => { child.stdout.on('data', data => { if (String(data).includes('in-tx')) resolve(); }); child.once('exit', () => reject(new Error('child exited before its transaction'))); });
  const gone = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGKILL'); await gone;
  // Nothing of the killed transaction is visible: no ticket, no journal rows; the database is usable at once.
  assert.deepEqual(listTickets(dir).map(ticket => ticket.issue), ['APP-1']);
  assert.deepEqual(readJournal(dir).map(event => event.event), ['requested', 'granted']);
  assert.equal(end({ ticket: before.id }, { dir }).code, EXIT.ok);
  const next = ask(dir, stand('APP-2'), owner);
  assert.equal(next.status, 'granted');
  assert.deepEqual(readJournal(dir).map(event => [event.rev, event.n, event.event]), [[1, 0, 'requested'], [1, 1, 'granted'], [2, 0, 'cancelled'], [3, 0, 'requested'], [3, 1, 'granted']]);
  // The journal export is the same rows as JSON lines.
  const exported = await cli(t, dir, ['journal', '--jsonl']);
  assert.deepEqual(exported.stdout.trim().split('\n').map(line => JSON.parse(line)), readJournal(dir));
  assert.ok(fs.existsSync(databaseFile(dir)));
});

test('round 3: a lost grant line is recovered by the same session; verdicts are idempotent; zombie and dead sessions; an unwritable directory', async t => {
  const dir = seatsDir(t, 2), owner = session(t), other = session(t);
  const asOwner = { pid: owner.pid, procStart: owner.procStart }, asOther = { pid: other.pid, procStart: other.procStart };
  // The first hold announced the grant and died before printing it: the same session gets it again, another does not.
  const first = await hold(stand('APP-1'), { dir, keeper: false, session: asOwner });
  assert.equal(first.code, EXIT.ok);
  assert.equal((await hold(stand('APP-1'), { dir, keeper: false, session: asOwner })).code, EXIT.ok);
  assert.equal((await hold(stand('APP-1'), { dir, keeper: false, session: asOther })).code, EXIT.alreadyGranted);
  mark({ ticket: first.ticket.id, stand: 'starting', attempt: 'a1' }, { dir });
  assert.equal((await hold(stand('APP-1'), { dir, keeper: false, session: asOwner })).code, EXIT.alreadyGranted, 'after starting nobody gets the launch again');
  // A repeated verdict is one event; a verdict with its own id is another.
  verdict({ ticket: first.ticket.id, outcome: 'failed' }, { dir });
  verdict({ ticket: first.ticket.id, outcome: 'failed' }, { dir });
  verdict({ ticket: first.ticket.id, outcome: 'failed', id: 'v2' }, { dir });
  verdict({ ticket: first.ticket.id, outcome: 'failed', id: 'v2' }, { dir });
  assert.equal(readJournal(dir).filter(event => event.event === 'verdict').length, 2);
  // An exited but unreaped session (a zombie) is dead: its waiting ticket is cancelled.
  const parent = spawn('/bin/sh', ['-c', 'sleep 0.1 & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { try { parent.kill('SIGKILL'); } catch {} });
  const zombie = Number(await new Promise(resolve => parent.stdout.once('data', data => resolve(String(data).trim()))));
  await until(() => { try { return execFileSync('ps', ['-o', 'stat=', '-p', String(zombie)], { encoding: 'utf8' }).trim().startsWith('Z'); } catch { return false; } });
  assert.equal(ask(dir, stand('APP-2'), { pid: zombie, procStart: processStartEpoch(zombie) }).status, 'cancelled');
  // A request whose session is already gone is never granted.
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.equal(request(stand('APP-3'), { dir, session: { pid: dead, procStart: null } }).status, 'cancelled');
  // A directory that cannot be written refuses every transition.
  fs.chmodSync(dir, 0o500);
  t.after(() => { try { fs.chmodSync(dir, 0o700); } catch {} });
  assert.throws(() => verdict({ ticket: first.ticket.id, outcome: 'passed' }, { dir }), /cannot be written/);
  fs.chmodSync(dir, 0o700);
});

test('cli: an unwritable state root fails hold with an error and grants nothing', async t => {
  const parent = scratch(t), owner = session(t);
  fs.writeFileSync(path.join(parent, 'root'), '');
  const result = await cli(t, path.join(parent, 'root', 'sim-seats'), standArgs('APP-1'), { session: owner });
  assert.equal(result.code, EXIT.error);
  assert.match(result.stderr, /cannot be created or written/);
  assert.equal(result.stdout, '');
});

test('host slots keep their own directory', () => {
  assert.notEqual(simSeatsDir({ MONO_WORKFLOW_STATE_ROOT: '/s' }), path.join('/s', 'host-slots'));
  execFileSync(process.execPath, ['--check', script]);
});

// MONO-527: the waiting line, the trial of seats and its summary.
const app = (issue, extra = {}) => stand(issue, { productName: 'App', ...extra });
const other = (product, issue) => ({ product, productName: product.toUpperCase(), seats: 1, kind: 'stand', issue, launch: `launch-${issue}` });
const LINE = 'ждёт места для проверки на симуляторе';

test('status: AE2 a full product, R3 a free product on a full machine, AE4 after Y starts, queue order', t => {
  const owner = session(t);
  // AE2: 2 of 2 held by APP-884 and APP-880, APP-882 and APP-883 wait.
  const full = seatsDir(t, 2);
  const a = ask(full, app('APP-884'), owner), b = ask(full, app('APP-880'), owner);
  raise(full, a.id); raise(full, b.id);
  ask(full, app('APP-882'), owner); ask(full, app('APP-883'), owner);
  assert.deepEqual(statusLines({}, { dir: full }), [
    `\`APP-882\` ${LINE}: места App 2 из 2 (\`APP-884\`, \`APP-880\`), машина 2 из 2; первая в очереди`,
    `\`APP-883\` ${LINE}: места App 2 из 2 (\`APP-884\`, \`APP-880\`), машина 2 из 2; вторая в очереди`,
  ]);
  // R3: the product's seats are free, the machine is held by other products' tasks.
  const busy = seatsDir(t, 2);
  raise(busy, ask(busy, other('x', 'X-1'), owner).id); raise(busy, ask(busy, other('y', 'Y-1'), owner).id);
  ask(busy, app('APP-882'), owner);
  assert.deepEqual(statusLines({}, { dir: busy }), [`\`APP-882\` ${LINE}: места App 0 из 2, машина 2 из 2 (\`X-1\`, \`Y-1\`); первая в очереди`]);
  assert.deepEqual(statusLines({ product: 'x' }, { dir: busy }), [], '--product keeps only that product\'s lines');
  assert.equal(statusLines({ product: 'app' }, { dir: busy }).length, 1);
  // AE4: machine 3, X has one seat held by X-1; after Y starts X-2 still waits.
  const ae4 = seatsDir(t, 3);
  raise(ae4, ask(ae4, other('x', 'X-1'), owner).id);
  ask(ae4, other('x', 'X-2'), owner);
  const y = ask(ae4, other('y', 'Y-1'), owner);
  assert.equal(y.status, 'granted');
  raise(ae4, y.id);
  assert.deepEqual(statusLines({}, { dir: ae4 }), [`\`X-2\` ${LINE}: места X 1 из 1 (\`X-1\`), машина 2 из 3; первая в очереди`]);
});

test('status: declared seats that differ are shown; a stop not confirmed has its own line; no directory prints nothing', t => {
  const owner = session(t), dir = seatsDir(t, 3);
  const a = ask(dir, app('APP-1', { seats: 3 }), owner);
  raise(dir, a.id);
  const narrow = ask(dir, app('APP-2', { seats: 1 }), owner);
  assert.deepEqual(statusLines({}, { dir }), [`\`APP-2\` ${LINE}: места App 1 из 1 (\`APP-1\`), машина 1 из 3; первая в очереди; места App объявлены по-разному (1, 3), действует 1`]);
  end({ ticket: narrow.id }, { dir });
  // The holder's stop is not confirmed: the seat stays held and the line names the run, the task and the time.
  const since = () => new Date(Date.UTC(2026, 10, 26, 14, 5));
  assert.equal(end({ ticket: a.id }, { dir, now: since }).code, EXIT.notConfirmed);
  const stuck = ask(dir, app('APP-3', { seats: 3, launch: 'l3' }), owner);
  mark({ ticket: stuck.id, stand: 'starting', attempt: 'a3' }, { dir });
  end({ ticket: stuck.id }, { dir, now: since });
  const lines = statusLines({}, { dir });
  assert.ok(lines.includes(`\`APP-1\` ждёт подтверждения остановки: прогон \`run-${a.id}\`, место App занято с 26.11.2026 14:05 UTC`), lines.join('\n'));
  assert.ok(lines.includes('`APP-3` ждёт подтверждения остановки: прогон не назван (попытка `a3`), место App занято с 26.11.2026 14:05 UTC'), lines.join('\n'));
  assert.deepEqual(statusLines({ product: 'x' }, { dir }), []);
  const none = path.join(scratch(t), 'sim-seats');
  assert.deepEqual(statusLines({}, { dir: none }), []);
  assert.equal(fs.existsSync(none), false, 'status never creates the directory');
  // Differing declarations are shown even when nobody waits.
  const held = seatsDir(t, 3);
  ask(held, app('APP-7', { seats: 3 }), owner); ask(held, app('APP-8', { seats: 2 }), owner);
  assert.deepEqual(statusLines({ product: 'app' }, { dir: held }), ['Места App объявлены по-разному (2, 3), действует 2']);
  // A display value stays on one line and cannot close its quote.
  ask(held, { product: 'app', productName: 'App\nTwo', seats: 1, kind: 'stand', label: 'two\nlines `x`', launch: 'lx' }, owner);
  const quoted = statusLines({}, { dir: held });
  assert.equal(quoted.length, 1);
  assert.ok(quoted[0].startsWith("`two lines 'x'` ждёт места"), quoted[0]);
  assert.match(quoted[0], /места App Two \d из 1/);
});

// A scratch repository with n commits, for pinned versions.
function repoWith(t, n) {
  const repo = scratch(t), git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  return { repo, heads: Array.from({ length: n }, (_, i) => { git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', `build ${i + 1}`); return git('rev-parse', 'HEAD'); }) };
}
const pinned = (repo, head, trial, n) => ({ product: 'app', productName: 'App', seats: 3, kind: 'pinned', head, expectations: 'exp-1', trial, repo, label: `build-${n}` });
const trialIdOf = child => new Promise((resolve, reject) => {
  let out = '';
  child.stdout.on('data', data => { out += data; const match = /trial=(\S+)/.exec(out); if (match) resolve(match[1]); });
  child.once('exit', code => reject(new Error(`trial exited ${code} before printing its id`)));
});

test('trial --seats 2: two pinned checks run, the third waits with a line and starts after a stop; killing the trial restores machine.json', async t => {
  const dir = seatsDir(t, 1), owner = session(t), { repo, heads } = repoWith(t, 4);
  const machine = fs.readFileSync(path.join(dir, 'machine.json'));
  const run = cli(t, dir, ['trial', '--seats', '2', '--until', '+10m']);
  const id = await trialIdOf(run.child);
  const [b1, b2, b3] = heads.slice(0, 3).map((head, i) => ask(dir, pinned(repo, head, id, i + 1), owner));
  assert.deepEqual([b1.status, b2.status, b3.status], ['granted', 'granted', 'waiting']);
  const r1 = raise(dir, b1.id), r2 = raise(dir, b2.id);
  const lines = statusLines({}, { dir });
  assert.match(lines[0], new RegExp(`^Идёт испытание мест \`${id}\`: машина 2 места до \\d\\d\\.\\d\\d\\.\\d{4} \\d\\d:\\d\\d UTC, по machine.json 1$`));
  assert.equal(lines[1], `\`build-3\` ${LINE}: места App 2 из 3, машина 2 из 2 (\`build-1\`, \`build-2\`); первая в очереди`);
  stopRun(dir, b1.id, r1);
  assert.equal(status(dir, b3.id).status, 'granted', 'the third starts after one stops');
  // The trial process dies: the limit is machine.json's again at the next transition, machine.json untouched.
  run.child.kill('SIGKILL');
  await run;
  const b4 = ask(dir, pinned(repo, heads[3], id, 4), owner);
  assert.equal(b4.status, 'waiting', 'one machine seat again');
  // With one holder left the waiter still waits (two seats would grant it); after the last stop it gets machine.json's seat.
  const r3 = raise(dir, b3.id);
  stopRun(dir, b2.id, r2);
  assert.equal(status(dir, b4.id).status, 'waiting', 'one seat, one holder');
  stopRun(dir, b3.id, r3);
  assert.equal(status(dir, b4.id).status, 'granted');
  const grantedB4 = readJournal(dir).find(event => event.event === 'granted' && event.ticket === b4.id);
  assert.deepEqual([grantedB4.seats.machine, grantedB4.trial], [1, null]);
  // The summary keeps b4 counted but out of the mode's measurements: it got its seat outside the trial.
  const summary = trialSummary({ trial: id }, { dir });
  assert.deepEqual([summary.tickets, summary.outsideTrial, summary.runs], [4, [b4.id], 3]);
  assert.match(summary.line, /вне испытания получили место и не учтены в замере: `s-/);
  const ended = readJournal(dir).filter(event => event.event === 'trial-ended');
  assert.deepEqual(ended.map(event => [event.trial, event.reason]), [[id, 'process-ended']]);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'machine.json')), machine);
  assert.equal(statusLines({}, { dir }).some(line => line.startsWith('Идёт испытание')), false);
});

test('trial: the deadline and an interrupt end it; a second live trial is refused; machine.json is never written', async t => {
  const dir = seatsDir(t), owner = session(t);
  // Deadline: the process ends by itself and journals it; a clean machine keeps no machine.json.
  const soon = new Date(Date.now() + 1500).toISOString();
  const run = cli(t, dir, ['trial', '--seats', '3', '--until', soon]);
  const id = await trialIdOf(run.child);
  const done = await run;
  assert.equal(done.code, EXIT.ok, done.stderr);
  assert.match(done.stdout, new RegExp(`trial ended trial=${id} reason=deadline`));
  assert.equal(fs.existsSync(path.join(dir, 'machine.json')), false);
  // Interrupt.
  const again = cli(t, dir, ['trial', '--seats', '2', '--until', '+10m']);
  const second = await trialIdOf(again.child);
  // Only one trial at a time.
  const refused = await cli(t, dir, ['trial', '--seats', '3', '--until', '+5m']);
  assert.equal(refused.code, EXIT.error);
  assert.match(refused.stderr, new RegExp(`trial ${second} is running`));
  again.child.kill('SIGTERM');
  assert.equal((await again).code, EXIT.ok);
  assert.deepEqual(readJournal(dir).filter(event => event.event.startsWith('trial-')).map(event => [event.event, event.trial, event.reason ?? null]),
    [['trial-started', id, null], ['trial-ended', id, 'deadline'], ['trial-started', second, null], ['trial-ended', second, 'interrupted']]);
  // The deadline holds without the process: a live owner past until is one seat.
  const t0 = Date.UTC(2026, 11, 2, 10, 0), clock = ms => () => new Date(t0 + ms);
  const as = { pid: owner.pid, procStart: owner.procStart };
  const record = startTrial({ seats: 2, until: '+1m' }, { dir, owner: as, now: clock(0) });
  assert.equal(record.seats, 2);
  assert.throws(() => startTrial({ seats: 2, until: '+1m' }, { dir, owner: as, now: clock(1000) }), /is running/);
  assert.throws(() => startTrial({ seats: 2, until: new Date(t0 - 1).toISOString() }, { dir, owner: as, now: clock(120000) }), /--until/);
  assert.deepEqual(statusLines({}, { dir, now: clock(120000) }), []);
  assert.equal(readJournal(dir).at(-1).reason, 'deadline');
  assert.equal(endTrial({ trial: record.id, reason: 'interrupted' }, { dir }).status, 'ended', 'ending an ended trial changes nothing');
  assert.equal(readJournal(dir).filter(event => event.event === 'trial-ended').length, 3);
  assert.equal(fs.existsSync(path.join(dir, 'machine.json')), false);
  assert.throws(() => startTrial({ seats: 0, until: '+1m' }, { dir, owner: as }), /--seats/);
  // The limit is taken on a fresh clock after the freshness checks: a deadline passed during the transaction grants nothing.
  const late = seatsDir(t, 1);
  request(app('APP-1'), { dir: late, session: as, now: clock(0) });
  startTrial({ seats: 2, until: '+1m' }, { dir: late, owner: as, now: clock(1000) });
  let calls = 0;
  const crossing = () => new Date(t0 + (calls++ ? 120000 : 30000));
  assert.equal(request(app('APP-2'), { dir: late, session: as, now: crossing }).status, 'waiting');
  assert.equal(readJournal(late).find(event => event.event === 'trial-ended').reason, 'deadline');
  // Neither another process's pid nor this process's own pid with another start time owns a trial.
  const mine = seatsDir(t, 1);
  assert.throws(() => startTrial({ seats: 2, until: '+10m' }, { dir: mine, owner: { pid: process.pid, procStart: (processStartEpoch(process.pid) ?? 0) - 100 } }), /not running/);
  assert.equal(request(app('APP-1'), { dir: mine, session: as }).status, 'granted');
  assert.equal(request(app('APP-2'), { dir: mine, session: as }).status, 'waiting', 'a reused own pid is not the trial owner');
  assert.equal(readJournal(mine).some(event => event.event.startsWith('trial-')), false, 'the refused start left nothing');
  // An unreadable start time fails closed; a start already over at its grant decision is no start and leaves nothing.
  assert.throws(() => startTrial({ seats: 2, until: '+10m' }, { dir: seatsDir(t, 1), owner: { pid: owner.pid, procStart: null } }), /start time/);
  const gone = seatsDir(t, 1);
  let reads = 0;
  assert.throws(() => startTrial({ seats: 2, until: '+1m' }, { dir: gone, owner: as, now: () => new Date(t0 + [0, 0, 120000][Math.min(reads++, 2)]) }), /passed before the trial could start/);
  assert.deepEqual(readJournal(gone), []);
});

test('trial: two starts racing on a fresh machine give one trial', async t => {
  const dir = seatsDir(t);
  const runs = [cli(t, dir, ['trial', '--seats', '2', '--until', '+10m']), cli(t, dir, ['trial', '--seats', '3', '--until', '+10m'])];
  const loser = await Promise.race(runs);
  assert.equal(loser.code, EXIT.error, `${loser.stdout}${loser.stderr}`);
  assert.match(loser.stderr, /is running/);
  const winner = runs.find(run => run.child.exitCode === null);
  assert.ok(winner, 'the other trial runs');
  assert.equal(readJournal(dir).filter(event => event.event === 'trial-started').length, 1);
  winner.child.kill('SIGINT');
  assert.equal((await winner).code, EXIT.ok);
});

test('trial: a repeated delivery changes nothing; three builds x modes 1/2/3 give nine tickets and nine verdicts', t => {
  const dir = seatsDir(t, 1), owner = session(t), { repo, heads } = repoWith(t, 3);
  const as = { pid: owner.pid, procStart: owner.procStart };
  const trials = [];
  for (const seats of [1, 2, 3]) {
    const trial = startTrial({ seats, until: '+10m' }, { dir, owner: as });
    trials.push(trial.id);
    const tickets = heads.map((head, i) => ask(dir, pinned(repo, head, trial.id, i + 1), owner));
    assert.deepEqual(heads.map((head, i) => ask(dir, pinned(repo, head, trial.id, i + 1), owner).id), tickets.map(ticket => ticket.id), 'a repeat is the same ticket');
    assert.equal(tickets.filter(ticket => ticket.status === 'granted').length, seats);
    for (let left = [...tickets]; left.length;) {
      const ready = left.filter(ticket => status(dir, ticket.id).status === 'granted');
      assert.ok(ready.length, 'a ticket is granted');
      for (const ticket of ready) {
        const run = raise(dir, ticket.id);
        verdict({ ticket: ticket.id, outcome: 'passed' }, { dir });
        verdict({ ticket: ticket.id, outcome: 'passed' }, { dir });
        stopRun(dir, ticket.id, run);
      }
      left = left.filter(ticket => !ready.includes(ticket));
    }
    endTrial({ trial: trial.id, reason: 'interrupted' }, { dir });
  }
  const journal = readJournal(dir);
  assert.equal(journal.filter(event => event.event === 'requested').length, 9);
  assert.equal(journal.filter(event => event.event === 'verdict').length, 9);
  for (const [i, id] of trials.entries()) {
    const summary = trialSummary({ trial: id }, { dir });
    assert.deepEqual([summary.seats, summary.tickets, summary.verdicts, summary.runs, summary.standFailures], [i + 1, 3, 3, 3, 0]);
  }
  assert.deepEqual(journal.filter(event => event.event === 'granted' && trials.includes(event.trial)).map(event => event.seats.machine), [1, 1, 1, 2, 2, 2, 3, 3, 3]);
});

// Synthetic journal rows for the summary.
const ev = (m, event, ticket, extra = {}) => ({ at: at(10, m), event, ...(ticket ? { ticket, issue: ticket.toUpperCase() } : {}), ...extra });
const req = (m, ticket, trial = 'tr-1', continuation = 0) => ev(m, 'requested', ticket, { requestedAt: at(10, m), key: { kind: 'pinned', head: ticket, trial, continuation } });
const gr = (m, ticket, requested = 1, trial = 'tr-1') => ev(m, 'granted', ticket, { waitMs: (m - requested) * 60000, trial });

test('summary: last verdict from the common start, check overlap, waits, load, memory and stand failures by S13', () => {
  const events = [
    ev(0, 'trial-started', null, { trial: 'tr-1', seats: 2, machineSeats: 1, until: at(12, 0) }),
    req(1, 'a'), req(1, 'b'), req(1, 'c'), req(1, 'd'), req(1, 'e'), req(1, 'f'), req(1, 'z', 'tr-2'),
    gr(1, 'a'), gr(1, 'b'), ev(2, 'cancelled', 'f'), ev(5, 'abandoned', 'e'),
    ev(2, 'stand-starting', 'a'), ev(3, 'stand-starting', 'b'),
    ev(5, 'check-started', 'a', { udid: 'u-a', evidence: 'ra' }), ev(10, 'check-started', 'b', { udid: 'u-b', evidence: 'rb' }),
    ev(20, 'check-ended', 'a', { udid: 'u-a', evidence: 'ra' }), ev(21, 'verdict', 'a', { outcome: 'failed' }),
    ev(22, 'stand-stopped', 'a', { peakLoad: 5, minFreeMem: 2e9 }), gr(22, 'c'), ev(23, 'stand-starting', 'c'),
    ev(30, 'check-ended', 'b', { udid: 'u-b', evidence: 'rb' }), ev(30, 'verdict', 'c', { outcome: 'stand-failure' }),
    ev(31, 'verdict', 'b', { outcome: 'paused' }), ev(31, 'stand-stopped', 'c', { peakLoad: 6, minFreeMem: 3e9 }),
    ev(32, 'stand-stopped', 'b', { peakLoad: 7, minFreeMem: 1e9 }), gr(32, 'd'), req(32, 'b2', 'tr-1', 1), ev(33, 'stand-starting', 'd'),
    ev(40, 'stand-stopped', 'd', { peakLoad: 4, minFreeMem: null }), gr(40, 'b2', 32), ev(41, 'stand-starting', 'b2'),
    ev(50, 'verdict', 'b2', { outcome: 'passed' }), ev(51, 'stand-stopped', 'b2', { peakLoad: 3, minFreeMem: 4e9 }),
    gr(52, 'z', 1, 'tr-2'), ev(53, 'stand-starting', 'z'), ev(59, 'verdict', 'z', { outcome: 'passed' }),
    ev(55, 'trial-ended', null, { trial: 'tr-1', reason: 'interrupted' }),
  ];
  const summary = summarize(events, 'tr-1');
  assert.equal(summary.seats, 2);
  assert.equal(summary.start, at(10, 1));
  assert.equal(summary.lastVerdictMs, 49 * 60000, 'the last verdict (paused is not one) from the first request');
  assert.deepEqual([summary.tickets, summary.verdicts], [7, 4]);
  assert.deepEqual(summary.checks.map(check => [check.ticket, check.ms]), [['a', 15 * 60000], ['b', 20 * 60000]]);
  assert.deepEqual([summary.overlapMs, summary.maxConcurrent], [10 * 60000, 2]);
  assert.deepEqual(summary.waits.map(wait => [wait.ticket, wait.waitMs]), [['a', 0], ['b', 0], ['c', 21 * 60000], ['d', 31 * 60000], ['b2', 8 * 60000]]);
  assert.equal(summary.maxWaitMs, 31 * 60000);
  assert.deepEqual([summary.peakLoad, summary.minFreeMem], [7, 1e9]);
  // failed is not a stand failure; stand-failure and a stop without any verdict are; abandoned and cancelled are not runs.
  assert.deepEqual([summary.runs, summary.standFailures, summary.standFailureShare], [5, 2, 0.4]);
  assert.deepEqual(summary.failedTickets, ['c', 'd']);
  assert.equal(summary.endReason, 'interrupted');
  assert.match(summary.line, /^Испытание `tr-1` на 2 места: заявок 7, вердиктов 4; последний вердикт через 49 мин от общего начала; проверки на симуляторе пересекались 10 мин, до 2 одновременно; ожидание до 31 мин/);
  assert.match(summary.line, /пик загрузки 7\.00, минимум свободной памяти 0\.9 ГБ; прогонов 5, без вердикта из-за стенда 2 \(40%\)\.$/);
  // A pause with a successful continuation is no stand failure; without check-* no overlap is claimed.
  const paused = summarize([
    req(0, 'p'), gr(0, 'p', 0), ev(1, 'stand-starting', 'p'), ev(5, 'verdict', 'p', { outcome: 'paused' }), ev(6, 'stand-stopped', 'p', { peakLoad: 2, minFreeMem: 5e9 }),
    req(6, 'p2', 'tr-1', 1), gr(7, 'p2', 6), ev(8, 'stand-starting', 'p2'), ev(20, 'verdict', 'p2', { outcome: 'passed' }), ev(21, 'stand-stopped', 'p2', { peakLoad: 2, minFreeMem: 5e9 }),
  ], 'tr-1');
  assert.deepEqual([paused.runs, paused.standFailures, paused.overlapMs, paused.maxConcurrent, paused.checks.length], [2, 0, null, null, 0]);
  assert.equal(paused.seats, null);
  assert.match(paused.line, /пересечение проверок не заявляется: нет интервалов check-\*/);
  assert.throws(() => summarize([], 'tr-9'), /no journal events for trial tr-9/);
  // A verdict before stand-starting does not hide a stop without a verdict; one check, or two that only touch, do not overlap.
  const early = summarize([
    req(0, 'v'), gr(0, 'v', 0), ev(1, 'verdict', 'v', { outcome: 'passed' }), ev(2, 'stand-starting', 'v'), ev(9, 'stand-stopped', 'v', { peakLoad: 1, minFreeMem: 1e9 }),
    req(0, 'w'), gr(0, 'w', 0), ev(2, 'stand-starting', 'w'), ev(3, 'check-started', 'w', { evidence: 'r1' }), ev(5, 'check-ended', 'w', { evidence: 'r1' }),
    ev(5, 'check-started', 'v', { evidence: 'r2' }), ev(8, 'check-ended', 'v', { evidence: 'r2' }), ev(8, 'verdict', 'w', { outcome: 'passed' }), ev(9, 'stand-stopped', 'w', {}),
  ], 'tr-1');
  assert.deepEqual([early.runs, early.failedTickets, early.overlapMs, early.maxConcurrent, early.verdicts, early.lastVerdictMs], [2, ['v'], 0, 1, 1, 8 * 60000]);
  assert.match(early.line, /проверки на симуляторе не пересекались \(интервалов 2\)/);
  const brief = summarize([req(0, 'q'), req(0, 'r'), ev(1, 'check-started', 'q', { evidence: 'a' }), ev(1, 'check-started', 'r', { evidence: 'b' }),
    { ...ev(1, 'check-ended', 'q', { evidence: 'a' }), at: new Date(Date.parse(at(10, 1)) + 2000).toISOString() }, ev(2, 'check-ended', 'r', { evidence: 'b' })], 'tr-1');
  assert.deepEqual([brief.overlapMs, brief.maxConcurrent], [2000, 2]);
  assert.match(brief.line, /пересекались <0\.1 мин, до 2 одновременно/);
});

test('cli: status lines and the summary as JSON or one line', async t => {
  const dir = seatsDir(t, 1), owner = session(t);
  const held = ask(dir, app('APP-1'), owner);
  raise(dir, held.id);
  ask(dir, app('APP-2'), owner);
  const lines = await cli(t, dir, ['status', '--product', 'app']);
  assert.equal(lines.code, EXIT.ok, lines.stderr);
  assert.equal(lines.stdout, `\`APP-2\` ${LINE}: места App 1 из 2, машина 1 из 1 (\`APP-1\`); первая в очереди\n`);
  assert.equal((await cli(t, dir, ['status'])).stdout, lines.stdout);
  const run = cli(t, dir, ['trial', '--seats', '2', '--until', '+10m']);
  const id = await trialIdOf(run.child);
  run.child.kill('SIGINT');
  await run;
  const json = await cli(t, dir, ['summary', '--trial', id, '--json']);
  assert.equal(json.code, EXIT.ok, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.deepEqual([parsed.trial, parsed.seats, parsed.tickets, parsed.overlapMs], [id, 2, 0, null]);
  const human = await cli(t, dir, ['summary', '--trial', id]);
  assert.equal(human.stdout, `${parsed.line}\n`);
  assert.equal((await cli(t, dir, ['summary', '--trial', 'tr-none'])).code, EXIT.error);
  const empty = await cli(t, path.join(scratch(t), 'sim-seats'), ['status']);
  assert.deepEqual([empty.code, empty.stdout], [EXIT.ok, '']);
});

// MONO-528: the product declares its seats (qa.seats) and the host rule takes a seat before every mobile stand.
const mobileRecipe = { mode: 'mobile', install: [], start: 'stand up --port $QA_PORT', ready: { command: 'stand ready', identity: 'run id and udid' },
  data: { source: 'synthetic', description: 'Synthetic stand data' }, forbiddenActions: ['No real data writes'] };
function productConfig(t, { projectName = 'Example Ledger', qa = mobileRecipe, dispatch } = {}) {
  const repo = scratch(t);
  fs.mkdirSync(path.join(repo, '.agents'));
  const file = path.join(repo, '.agents/mono-workflow.config.json');
  fs.writeFileSync(file, JSON.stringify({ projectName, ...(qa ? { qa } : {}), ...(dispatch ? { orchestration: { dispatch } } : {}) }));
  return file;
}
// Every file under a host root with its bytes: waiting for a seat must leave it as it was.
const tree = dir => fs.readdirSync(dir, { recursive: true }).sort().map(name => {
  const file = path.join(dir, name);
  return fs.statSync(file).isFile() ? `${name}:${fs.readFileSync(file, 'base64')}` : `${name}/`;
});
const hostState = (root, heads) => writeHostState(root, { tasks: Object.fromEntries(Object.entries(heads).map(([issue, head]) => [issue, { head, project: null }])), projects: {} }, { expect: 0 });

test('MONO-528 U1: dispatch and hold --config name one product; seats from qa.seats, absent = 1; web, terminal and bad configs are refused', t => {
  for (const [config, expected] of [[{ projectName: 'Example Ledger' }, 'example-ledger'], [{ projectName: ' Example  App 2 ' }, 'example-app-2'],
    [{ projectName: 'Example', orchestration: { dispatch: { product: 'ledger' } } }, 'ledger'], [{ projectName: '!!!' }, null],
    [{ projectName: 'Example', orchestration: { dispatch: { product: 'Bad Slug' } } }, null], [{}, null]])
    assert.equal(productId(config), expected, JSON.stringify(config));
  assert.deepEqual(configRequest(productConfig(t)), { product: 'example-ledger', productName: 'Example Ledger', seats: 1 });
  assert.deepEqual(configRequest(productConfig(t, { qa: { ...mobileRecipe, seats: 3 }, dispatch: { product: 'ledger' } })), { product: 'ledger', productName: 'Example Ledger', seats: 3 });
  // A registry record counts by the mode of its section: the pack's own record is terminal; no recipe takes no seat.
  assert.throws(() => configRequest(productConfig(t, { projectName: 'Mono', qa: null })), /qa.mode terminal takes no simulator seat/);
  assert.throws(() => configRequest(productConfig(t, { qa: null })), /no QA recipe with a mode/);
  // MONO-532 (U9): the recipe is read as the QA host reads it, with a recipe the pack wrote into the choices file;
  // the declared seats stay the main file's (a choices file never changes them).
  const main = productConfig(t, { qa: { ...mobileRecipe, seats: 2 } });
  fs.writeFileSync(path.join(path.dirname(main), 'mono-workflow.choices.json'), JSON.stringify({ qa: { ...mobileRecipe, seats: 5 } }));
  assert.deepEqual(configRequest(main), { product: 'example-ledger', productName: 'Example Ledger', seats: 2 });
  const composed = productConfig(t, { qa: null });
  fs.writeFileSync(path.join(path.dirname(composed), 'mono-workflow.choices.json'), JSON.stringify({ qa: mobileRecipe }));
  assert.deepEqual(configRequest(composed), { product: 'example-ledger', productName: 'Example Ledger', seats: 1 });
  assert.throws(() => configRequest(productConfig(t, { qa: { ...mobileRecipe, mode: 'web' } })), /qa.mode web takes no simulator seat/);
  assert.throws(() => configRequest(productConfig(t, { qa: { ...mobileRecipe, mode: 'terminal', start: 'node cli.mjs' } })), /qa.mode terminal takes no simulator seat/);
  assert.throws(() => configRequest(productConfig(t, { qa: { ...mobileRecipe, mode: 'macos', start: 'xcodebuild test' } })), /qa.mode macos takes no simulator seat/);
  assert.throws(() => configRequest(productConfig(t, { qa: { ...mobileRecipe, seats: 0 } })), /seats must be a whole number/);
  assert.throws(() => configRequest(productConfig(t, { projectName: '!!!' })), /no product id/);
  assert.throws(() => configRequest(path.join(scratch(t), 'missing.json')), /unreadable: ENOENT/);
});

test('MONO-528 AE3 and the rule: one seat without qa.seats; the second pass waits before it starts, spends nothing, and starts after the stop (old recipe, S12)', async t => {
  const dir = seatsDir(t, 2), owner = session(t), root = scratch(t), config = productConfig(t), head = 'a'.repeat(40);
  hostState(root, { 'APP-1': head, 'APP-2': head });
  fs.writeFileSync(path.join(root, 'attempts.json'), JSON.stringify({ 'APP-1': 1, 'APP-2': 1 }));
  const pass = issue => ['hold', '--config', config, '--kind', 'qa-pass', '--issue', issue, '--head', head, '--scope', 'task', '--expectations', `e-${issue}`, '--root', root, '--continuation', 'auto'];
  const first = await cli(t, dir, pass('APP-1'), { session: owner });
  assert.equal(first.code, EXIT.ok, first.stderr);
  assert.match(first.stdout, /^granted ticket=\S+ status=granted product=example-ledger issue=APP-1/);
  assert.equal((await cli(t, dir, [...pass('APP-1'), '--seats', '2'], { session: owner })).code, EXIT.usage, '--config replaces --seats');
  const before = tree(root);
  const second = cli(t, dir, pass('APP-2'), { session: owner });
  await until(() => readJournal(dir).filter(event => event.event === 'requested').length === 2);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(second.child.exitCode, null, 'no grant: the host does not launch the tester');
  assert.deepEqual(statusLines({}, { dir }), [`\`APP-2\` ${LINE}: места Example Ledger 1 из 1 (\`APP-1\`), машина 1 из 2; первая в очереди`]);
  assert.deepEqual(tree(root), before, 'waiting writes nothing under the host root');
  assert.equal(fs.existsSync(progressFile(root, 'APP-2', head, 'task')), false, 'no pass started, no 60/120 minute limit running');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'attempts.json'), 'utf8'))['APP-2'], 1, 'no attempt');
  // The holder runs an old recipe: ready without a run id; the stop by group, port and simulator (one product seat).
  const id = ticketOf(first.stdout);
  assert.equal((await cli(t, dir, ['mark', '--ticket', id, '--stand', 'starting', '--attempt', 'start-1'])).code, EXIT.ok);
  assert.equal((await cli(t, dir, ['mark', '--ticket', id, '--stand', 'ready', '--udid', 'SIM-1'])).code, EXIT.ok);
  assert.equal((await cli(t, dir, ['verdict', '--ticket', id, '--outcome', 'passed'])).code, EXIT.ok);
  const partial = evidence(dir, id, { run: null, udid: 'SIM-1', checks: { groupStopped: true } });
  assert.equal((await cli(t, dir, ['stopped', '--ticket', id, '--evidence', partial])).code, EXIT.notConfirmed, 'the group stop alone keeps the seat');
  assert.equal(second.child.exitCode, null);
  const proof = evidence(dir, id, { run: null, udid: 'SIM-1', checks: { groupStopped: true, portSilent: true, simulatorGone: true } });
  assert.equal((await cli(t, dir, ['stopped', '--ticket', id, '--evidence', proof])).code, EXIT.ok);
  const granted = await second;
  assert.equal(granted.code, EXIT.ok, granted.stderr);
  assert.match(granted.stdout, /^granted .*issue=APP-2/);
});

test('MONO-528 rule: only the machine is full; the line names the machine holders and the pass starts after their stop', async t => {
  const dir = seatsDir(t, 1), owner = session(t), config = productConfig(t, { qa: { ...mobileRecipe, seats: 2 } });
  const zeta = ask(dir, { product: 'zeta', productName: 'Zeta', seats: 1, kind: 'stand', issue: 'ZETA-1', launch: 'z-1' }, owner);
  const run = raise(dir, zeta.id);
  const waiting = cli(t, dir, ['hold', '--config', config, '--kind', 'stand', '--issue', 'APP-7', '--launch', 'l-7'], { session: owner });
  await until(() => statusLines({}, { dir }).length === 1);
  assert.deepEqual(statusLines({}, { dir }), [`\`APP-7\` ${LINE}: места Example Ledger 0 из 2, машина 1 из 1 (\`ZETA-1\`); первая в очереди`]);
  assert.equal(waiting.child.exitCode, null);
  stopRun(dir, zeta.id, run);
  const done = await waiting;
  assert.equal(done.code, EXIT.ok, done.stderr);
  assert.match(done.stdout, /product=example-ledger issue=APP-7/);
});

test('MONO-528 U7: a repeated event, a pause, the seat to another task, the continuation waits by its own request time', async t => {
  const dir = seatsDir(t, 1), owner = session(t), root = scratch(t), head = 'c'.repeat(40);
  hostState(root, { 'APP-1': head, 'APP-2': head });
  // The host rule's form: `--continuation auto`; the pass has no progress file (expectations without kind).
  const passOf = (issue, continuation = 'auto') => ({ product: 'app', productName: 'App', seats: 1, kind: 'qa-pass', issue, head, scope: 'task', expectations: `e-${issue}`, root, continuation });
  const options = { dir, keeper: false, session: owner, pollMs: 10 };
  const first = await hold(passOf('APP-1'), options);
  assert.equal(first.code, EXIT.ok);
  // The event is delivered again by the same session: the same ticket; `stand starting` is the one launch gate.
  const again = await hold(passOf('APP-1'), options);
  assert.equal(again.ticket.id, first.ticket.id);
  const other = ask(dir, passOf('APP-2'), owner);
  assert.equal(other.status, 'waiting');
  const run = raise(dir, first.ticket.id);
  assert.equal(mark({ ticket: first.ticket.id, stand: 'starting', attempt: 'again' }, { dir }).code, EXIT.alreadyStarted, 'a repeat raises no second stand');
  // The pass pauses (a stand failure, a limit or sleep): the verdict `paused`, then the seat returns by the stop.
  assert.equal(verdict({ ticket: first.ticket.id, outcome: 'paused', id: 'pause-1' }, { dir }).code, EXIT.ok);
  assert.equal(verdict({ ticket: first.ticket.id, outcome: 'paused', id: 'pause-1' }, { dir }).code, EXIT.ok);
  assert.equal(stopRun(dir, first.ticket.id, run).code, EXIT.ok);
  assert.equal(status(dir, other.id).status, 'granted', 'the seat goes to the task that waited');
  // The continuation is a new ticket with its own request time; it waits behind the holder, no priority.
  const continuation = ask(dir, passOf('APP-1'), owner);
  assert.notEqual(continuation.id, first.ticket.id);
  assert.equal(continuation.status, 'waiting');
  assert.ok(continuation.requestedAt >= other.requestedAt);
  assert.equal(ask(dir, passOf('APP-1'), owner).id, continuation.id, 'a repeated continuation event is the same ticket');
  assert.equal(ask(dir, passOf('APP-1', 1), owner).id, continuation.id, 'auto numbered it 1');
  assert.deepEqual(statusLines({}, { dir }), [`\`APP-1\` ${LINE}: места App 1 из 1 (\`APP-2\`), машина 1 из 1; первая в очереди`]);
  stopRun(dir, other.id, raise(dir, other.id));
  assert.equal(status(dir, continuation.id).status, 'granted');
  let journal = readJournal(dir).filter(event => event.issue === 'APP-1');
  assert.equal(journal.filter(event => event.event === 'stand-starting').length, 1, 'one stand so far: the continuation has not started');
  assert.deepEqual(journal.filter(event => event.event === 'verdict').map(event => event.outcome), ['paused']);
  assert.deepEqual(journal.filter(event => event.event === 'requested').map(event => event.continuation), [0, 1]);
  // The continuation finishes: a late repeat of the event files nothing and launches nothing (closed).
  const runC = raise(dir, continuation.id);
  verdict({ ticket: continuation.id, outcome: 'passed' }, { dir });
  stopRun(dir, continuation.id, runC);
  const late = await hold(passOf('APP-1'), options);
  assert.deepEqual([late.code, late.ticket.id], [EXIT.closed, continuation.id]);
  journal = readJournal(dir).filter(event => event.issue === 'APP-1');
  assert.equal(journal.filter(event => event.event === 'requested').length, 2);
  assert.throws(() => ask(dir, passOf('APP-1', 'later'), owner), /--continuation must be auto or an integer/);
});

test('MONO-528 S6: the queue reads the screen-check request and qa/state.json as the collector and the host write them after MONO-521/522', async t => {
  const dir = seatsDir(t, 2), owner = session(t), root = scratch(t), head = 'd'.repeat(40);
  // The collector's note through the collector's own writer, and the host state through writeHostState (revision, projects).
  const note = screenCheckRequestFile(root, 'APP-3', 1), collectionId = `preflight-collect:${head}:1`;
  fs.mkdirSync(path.dirname(note), { recursive: true });
  assert.equal(writeScreenCheckRequest(root, 'APP-3', 1, { head, collectionId, pins: path.join(root, 'dispatch/APP-3-a1/pins.json') }), note);
  const firstNote = JSON.parse(fs.readFileSync(note, 'utf8'));
  writeScreenCheckRequest(root, 'APP-3', 1, { head, collectionId, pins: path.join(root, 'dispatch/APP-3-a1/pins.json'), now: '2099-01-01T00:00:00.000Z' });
  assert.deepEqual(JSON.parse(fs.readFileSync(note, 'utf8')), firstNote, 'a repeat for the same head and collection keeps the note');
  const written = hostState(root, { 'APP-4': head });
  assert.equal(written.revision, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'qa/state.json'), 'utf8')).revision, 1);
  const check = { product: 'app', seats: 2, kind: 'screen-check', issue: 'APP-3', attempt: 1, head, collection: collectionId, root };
  const pass = { product: 'app', seats: 2, kind: 'qa-pass', issue: 'APP-4', head, scope: 'project', expectations: 'e', root };
  const options = { dir, keeper: false, session: owner, pollMs: 10 };
  // A repeated delivery of each event: one ticket, one stand, one verdict.
  for (const input of [check, pass]) {
    const one = await hold(input, options), two = await hold(input, options);
    assert.deepEqual([one.code, two.code, one.ticket.id], [EXIT.ok, EXIT.ok, two.ticket.id], input.kind);
    raise(dir, one.ticket.id);
    assert.equal(mark({ ticket: one.ticket.id, stand: 'starting', attempt: 'second' }, { dir }).code, EXIT.alreadyStarted);
    verdict({ ticket: one.ticket.id, outcome: 'passed', id: `v-${input.kind}` }, { dir });
    verdict({ ticket: one.ticket.id, outcome: 'passed', id: `v-${input.kind}` }, { dir });
  }
  const journal = readJournal(dir);
  for (const kind of ['screen-check', 'qa-pass'])
    assert.deepEqual(['requested', 'stand-starting', 'verdict'].map(name => journal.filter(event => event.kind === kind && event.event === name).length), [1, 1, 1], kind);
  // The continuation of a check by items keeps the note (same head, same collection): its ticket is current.
  const continued = ask(dir, { ...check, continuation: 1 }, owner);
  assert.equal(continued.status, 'waiting');
  // A merge advances the host state (advanceHostState): a pass waiting for the old build is abandoned, not granted.
  const stale = ask(dir, { ...pass, scope: 'task' }, owner);
  advanceHostState(root, { issue: 'APP-4', head: 'e'.repeat(40) });
  for (const ticket of listTickets(dir).filter(ticket => ticket.status === 'ready')) stopRun(dir, ticket.id, { run: ticket.run, udid: ticket.udid });
  assert.equal(status(dir, continued.id).status, 'granted');
  assert.equal(status(dir, stale.id).status, 'abandoned');
  assert.equal(readJournal(dir).find(event => event.event === 'abandoned').reason, 'qa/state.json has another head for the task');
  // The screen check finished (`passed`, stopped) while the collector's note still stands: a replayed event with
  // `--continuation auto` finds the event's latest ticket and launches nothing new.
  assert.equal(ask(dir, { ...check, continuation: 'auto' }, owner).id, continued.id);
  const done = listTickets(dir).find(ticket => ticket.kind === 'screen-check' && ticket.key.continuation === 0);
  assert.equal(done.status, 'stopped');
  assert.equal(readJournal(dir).filter(event => event.kind === 'screen-check' && event.event === 'requested').length, 2);
});

test('MONO-528 review 2: auto continues after a lost verdict and past a gap, closes on a final verdict; a refreshed mockup is a new screen check', t => {
  const dir = seatsDir(t, 2), owner = session(t), root = scratch(t), head = 'f'.repeat(40);
  hostState(root, { 'APP-5': head });
  const passOf = continuation => ({ product: 'app', seats: 2, kind: 'qa-pass', issue: 'APP-5', head, scope: 'task', expectations: 'e', root, continuation });
  // The session died after stand starting, before any verdict: the orchestrator confirms the stop; the check continues.
  const first = ask(dir, passOf('auto'), owner), run = raise(dir, first.id);
  assert.equal(stopRun(dir, first.id, run).code, EXIT.ok);
  const second = ask(dir, passOf('auto'), owner);
  assert.equal(second.key.continuation, 1);
  // A final verdict closes the event; a `paused` written late changes nothing.
  const run2 = raise(dir, second.id);
  verdict({ ticket: second.id, outcome: 'failed' }, { dir });
  stopRun(dir, second.id, run2);
  verdict({ ticket: second.id, outcome: 'paused' }, { dir });
  assert.equal(ask(dir, passOf('auto'), owner).id, second.id);
  // An explicit number past a gap: auto finds the highest one.
  const gap = ask(dir, passOf(4), owner);
  assert.equal(ask(dir, passOf('auto'), owner).id, gap.id);
  // Screen check: the key carries the approved design of the attempt; a refreshed snapshot is a new check, and a
  // waiting check whose design changed is abandoned.
  const snapshot = path.join(root, 'dispatch/APP-6-a1/snapshot');
  fs.mkdirSync(path.join(snapshot, 'design'), { recursive: true });
  fs.writeFileSync(path.join(snapshot, 'design.json'), JSON.stringify({ artboards: ['Home'] }));
  fs.writeFileSync(path.join(snapshot, 'design/home.png'), 'v1');
  const note = screenCheckRequestFile(root, 'APP-6', 1), collectionId = `preflight-collect:${head}:1`;
  fs.mkdirSync(path.dirname(note), { recursive: true });
  writeScreenCheckRequest(root, 'APP-6', 1, { head, collectionId, pins: path.join(root, 'dispatch/APP-6-a1/pins.json') });
  const check = { product: 'app', seats: 2, kind: 'screen-check', issue: 'APP-6', attempt: 1, head, collection: collectionId, root, continuation: 'auto' };
  const old = ask(dir, check, owner), oldRun = raise(dir, old.id);
  verdict({ ticket: old.id, outcome: 'passed' }, { dir });
  stopRun(dir, old.id, oldRun);
  assert.equal(ask(dir, check, owner).id, old.id, 'the same mockup: the finished check stays closed');
  fs.writeFileSync(path.join(snapshot, 'design/home.png'), 'v2');
  const fresh = ask(dir, check, owner);
  assert.notEqual(fresh.id, old.id);
  assert.notEqual(fresh.key.design, old.key.design);
  // The mockup changes again while a check waits: it is abandoned, not granted.
  const one = seatsDir(t, 1);
  const holder = ask(one, { product: 'app', seats: 1, kind: 'stand', issue: 'APP-9', launch: 'l9' }, owner);
  const queued = ask(one, { ...check, seats: 1 }, owner);
  assert.equal(queued.status, 'waiting');
  fs.writeFileSync(path.join(snapshot, 'design/home.png'), 'v3');
  end({ ticket: holder.id }, { dir: one });
  assert.equal(status(one, queued.id).status, 'abandoned');
  assert.equal(readJournal(one).find(event => event.event === 'abandoned').reason, 'the approved design changed');
});

test('MONO-528 Greptile: a screen-check ticket saved under the key form before the design binding is reused; no second stand', async t => {
  const dir = seatsDir(t, 2), owner = session(t), root = scratch(t), head = '9'.repeat(40);
  const collectionId = `preflight-collect:${head}:1`, note = screenCheckRequestFile(root, 'APP-8', 1);
  fs.mkdirSync(path.dirname(note), { recursive: true });
  writeScreenCheckRequest(root, 'APP-8', 1, { head, collectionId, pins: path.join(root, 'dispatch/APP-8-a1/pins.json') });
  const check = { product: 'app', seats: 2, kind: 'screen-check', issue: 'APP-8', attempt: 1, head, collection: collectionId, root };
  // A ticket as MONO-526/527 saved it: its key has no `design`. Filed, then rewritten into the earlier key form.
  const filed = ask(dir, { ...check, design: null }, owner);
  const { DatabaseSync } = await import('node:sqlite');
  const legacy = { ...filed.key }; delete legacy.design;
  const legacyId = ticketId(legacy);
  const db = new DatabaseSync(databaseFile(dir));
  const body = JSON.parse(db.prepare('SELECT body FROM tickets WHERE id = ?').get(filed.id).body);
  db.prepare('DELETE FROM tickets WHERE id = ?').run(filed.id);
  db.prepare('DELETE FROM keys WHERE id = ?').run(filed.id);
  db.prepare('INSERT INTO tickets (id, body) VALUES (?, ?)').run(legacyId, JSON.stringify({ ...body, id: legacyId, key: legacy }));
  db.prepare('INSERT INTO keys (base, id) VALUES (?, ?)').run(legacyId, legacyId);
  db.close();
  const run = raise(dir, legacyId);
  // The repeated event (with the design binding now, explicit or auto continuation) finds the earlier ticket.
  for (const input of [check, { ...check, continuation: 'auto' }]) {
    const again = await hold(input, { dir, keeper: false, session: owner, pollMs: 10 });
    assert.deepEqual([again.code, again.ticket.id], [EXIT.alreadyGranted, legacyId]);
  }
  assert.equal(mark({ ticket: legacyId, stand: 'starting', attempt: 'again' }, { dir }).code, EXIT.alreadyStarted);
  verdict({ ticket: legacyId, outcome: 'passed' }, { dir });
  stopRun(dir, legacyId, run);
  assert.equal((await hold({ ...check, continuation: 'auto' }, { dir, keeper: false, session: owner, pollMs: 10 })).code, EXIT.closed);
  assert.equal(listTickets(dir).length, 1, 'no second ticket');
  assert.equal(readJournal(dir).filter(event => event.event === 'stand-starting').length, 1, 'one stand');
});

test('MONO-1369: a flag without a value before the next flag is refused and leaves the seat untouched', async t => {
  const dir = seatsDir(t, 1), owner = session(t);
  const held = ask(dir, stand('APP-1'), owner);
  assert.equal((await cli(t, dir, ['mark', '--ticket', held.id, '--stand', 'starting', '--attempt', 'a1'])).code, EXIT.ok);
  const bad = await cli(t, dir, ['mark', '--ticket', held.id, '--stand', 'ready', '--udid', '--run']);
  assert.equal(bad.code, EXIT.usage, `expected usage error, got code=${bad.code} udid=${status(dir, held.id).udid}`);
  assert.match(bad.stderr, /bad argument --udid/);
  assert.deepEqual([status(dir, held.id).status, status(dir, held.id).udid, status(dir, held.id).run], ['starting', null, null]);
  const badWithValue = await cli(t, dir, ['mark', '--ticket', held.id, '--stand', 'ready', '--udid', '--run', 'run-1']);
  assert.equal(badWithValue.code, EXIT.usage);
  assert.match(badWithValue.stderr, /bad argument --udid/);
  assert.equal(status(dir, held.id).status, 'starting');
  const ok = await cli(t, dir, ['mark', '--ticket', held.id, '--stand', 'ready', '--udid', 'SIM-1', '--run', 'run-1']);
  assert.equal(ok.code, EXIT.ok, ok.stderr);
  assert.deepEqual([status(dir, held.id).status, status(dir, held.id).udid, status(dir, held.id).run], ['ready', 'SIM-1', 'run-1']);
  const exported = await cli(t, dir, ['journal', '--jsonl']);
  assert.equal(exported.code, EXIT.ok, exported.stderr);
  assert.deepEqual(exported.stdout.trim().split('\n').map(line => JSON.parse(line).event), ['requested', 'granted', 'stand-starting', 'stand-ready']);
});

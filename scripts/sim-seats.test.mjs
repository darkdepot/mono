import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monoHome } from './mono-home.mjs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EXIT, configRequest, grant, hold, request, listTickets, databaseFile, mark, stopped, end, verdict, show, ticketKey, ticketId, simSeatsDir, findSession, productLimit, statusLines } from './sim-seats.mjs';
import { processStartEpoch } from './runtime.mjs';
import { productId } from './settings.mjs';

// MONO-526: the machine's simulator seats. Tests never touch the real ~/.mono/sim-seats.
const fallbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-sim-seats-'));
process.env.MONO_SIM_SEATS_DIR = fallbackDir;
process.on('exit', () => fs.rmSync(fallbackDir, { recursive: true, force: true }));
const packRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(packRoot, 'scripts/sim-seats.mjs');
const scratch = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-sim-seats-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const seatsDir = (t, machine) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-sim-seats-')), dir = path.join(base, 'sim-seats');
  t.after(() => {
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

test('keys: a repeat is one ticket; task and project, a continuation and another launch are new tickets; --expectations is optional for qa-pass', t => {
  const dir = seatsDir(t, 4), owner = session(t), head = 'a'.repeat(40);
  const pass = scope => ({ product: 'app', seats: 4, kind: 'qa-pass', issue: 'APP-9', head, scope });
  const task = ask(dir, pass('task'), owner), again = ask(dir, pass('task'), owner), project = ask(dir, pass('project'), owner);
  assert.equal(task.status, 'granted');
  assert.equal(task.id, again.id);
  assert.notEqual(task.id, project.id);
  // Legacy --expectations is still silently accepted when passed by an older session, and maps to the same ticket.
  const withExp = ask(dir, { ...pass('task'), expectations: 'e1' }, owner);
  assert.equal(withExp.status, 'granted');
  assert.equal(withExp.id, task.id);
  assert.equal(Object.hasOwn(withExp.key, 'expectations'), false);
  const continued = ask(dir, { ...pass('task'), continuation: 1 }, owner);
  assert.notEqual(continued.id, task.id);
  assert.ok(continued.requestedAt >= task.requestedAt && continued.seq > task.seq, 'the continuation has its own request time');
  // stand: the same launch id is the same ticket, another launch of the same task a new one.
  const first = ask(dir, stand('APP-9', { seats: 4 }), owner);
  assert.equal(ask(dir, stand('APP-9', { seats: 4 }), owner).id, first.id);
  assert.notEqual(ask(dir, stand('APP-9', { seats: 4, launch: 'other' }), owner).id, first.id);
  assert.equal(ticketId(ticketKey(stand('APP-9'))), ticketId(ticketKey(stand('APP-9', { seats: 3 }))), 'declared seats are not part of the key');
  assert.equal(listTickets(dir).length, 5);
});

test('freshness: a refreshed design snapshot abandons a waiting screen-check; qa-pass grants without state.json and releases on dead holder', t => {
  const dir = seatsDir(t, 1), owner = session(t), root = scratch(t), head = 'b'.repeat(40);
  const snapshot = path.join(root, 'qa/APP-880/design-snapshot');
  fs.mkdirSync(path.join(snapshot, 'design'), { recursive: true });
  fs.writeFileSync(path.join(snapshot, 'design.json'), JSON.stringify({ artboards: ['Home'] }));
  fs.writeFileSync(path.join(snapshot, 'design/home.png'), 'v1');
  const blocker = ask(dir, stand('APP-1'), owner);
  const check = ask(dir, { product: 'app', seats: 2, kind: 'screen-check', issue: 'APP-880', attempt: 2, head, collection: 'c-2', root }, owner);
  const pass = ask(dir, { product: 'app', seats: 2, kind: 'qa-pass', issue: 'APP-884', head, scope: 'task' }, owner);
  assert.deepEqual([check.status, pass.status], ['waiting', 'waiting']);
  fs.writeFileSync(path.join(snapshot, 'design/home.png'), 'v2');
  end({ ticket: blocker.id }, { dir });
  assert.equal(status(dir, check.id).status, 'abandoned');
  assert.equal(status(dir, pass.id).status, 'granted');
  // Dead holder cancels a granted qa-pass ticket and frees the seat.
  const transient = session(t);
  end({ ticket: pass.id }, { dir });
  const held = ask(dir, { product: 'app', seats: 2, kind: 'qa-pass', issue: 'APP-885', head, scope: 'task' }, transient);
  assert.equal(held.status, 'granted');
  process.kill(transient.pid, 'SIGKILL');
  for (let i = 0; i < 50; i++) {
    try { process.kill(transient.pid, 0); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); } catch { break; }
  }
  const next = ask(dir, { product: 'app', seats: 2, kind: 'qa-pass', issue: 'APP-886', head, scope: 'task' }, owner);
  assert.equal(next.status, 'granted');
  assert.equal(status(dir, held.id).status, 'cancelled');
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

test('verdicts and checks: UTC times, outcomes kept apart, invalid outcome refused', t => {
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
  const t1 = status(dir, first.id), t2 = status(dir, second.id);
  assert.match(t1.requestedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(t1.checks.length, 1);
  assert.ok(t1.checks[0].startedAt && t1.checks[0].endedAt);
  assert.deepEqual([t1.verdicts.map(v => v.outcome), t2.verdicts.map(v => v.outcome)], [['failed'], ['stand-failure']]);
  assert.ok(t1.evidence && t2.grantedAt >= t2.requestedAt);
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

// The command line: real processes and a fake orchestrator session.
function cli(t, dir, args, { session: owner } = {}) {
  const env = { ...process.env, MONO_SIM_SEATS_DIR: dir, MONO_SIM_SEATS_POLL_MS: '20' };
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
  await until(() => listTickets(dir).length === 3);
  const ended = await cli(t, dir, ['end', '--ticket', ticketOf(first.stdout)]);
  assert.equal(ended.code, EXIT.ok, ended.stderr);
  const winner = await Promise.race(racers);
  assert.equal(winner.code, EXIT.ok, `${winner.stdout}${winner.stderr}`);
  await new Promise(resolve => setTimeout(resolve, 300));
  const granted = listTickets(dir).filter(ticket => ticket.grantedAt);
  assert.equal(granted.length, 2, `exactly one racer got the seat: ${JSON.stringify(listTickets(dir))}`);
  const loser = racers.find(run => run.child.exitCode === null);
  assert.ok(loser, 'the other racer still waits');
});

test('cli: parallel holds of one key give one ticket and one "already granted"; a second starting is "already started"', async t => {
  // Two orchestrator sessions deliver the same event; the same session asking again is covered by the next test.
  const dir = seatsDir(t, 2), owner = session(t), twin = session(t);
  const runs = await Promise.all([cli(t, dir, standArgs('APP-5'), { session: owner }), cli(t, dir, standArgs('APP-5'), { session: twin })]);
  assert.deepEqual(runs.map(run => run.code).sort(), [EXIT.ok, EXIT.alreadyGranted]);
  assert.equal(new Set(runs.map(run => ticketOf(run.stdout))).size, 1);
  assert.equal(listTickets(dir).length, 1);
  const id = ticketOf(runs[0].stdout);
  const starts = await Promise.all([cli(t, dir, ['mark', '--ticket', id, '--stand', 'starting', '--attempt', 'a1']), cli(t, dir, ['mark', '--ticket', id, '--stand', 'starting', '--attempt', 'a2'])]);
  assert.deepEqual(starts.map(run => run.code).sort(), [EXIT.ok, EXIT.alreadyStarted]);
  assert.equal((await cli(t, dir, ['mark', '--ticket', id, '--stand', 'starting', '--attempt', 'a1'])).code, EXIT.alreadyStarted);
  // After starting the hold of the same key is still "already granted"; the hold exiting keeps the seat.
  assert.equal((await cli(t, dir, standArgs('APP-5'), { session: owner })).code, EXIT.alreadyGranted);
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
  await until(() => listTickets(dir).some(ticket => ticket.issue === 'APP-2'));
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
  assert.equal(status(dir, shared.id).checks.length, 1);
  assert.ok(status(dir, shared.id).checks[0].endedAt);
  const found = evidence(dir, shared.id, { run: 'run-found', udid: 'U-3', checks: { runFinished: true, resourcesGone: true } });
  assert.equal(stopped({ ticket: shared.id, evidence: found }, { dir }).code, EXIT.ok);
  assert.equal(status(dir, shared.id).status, 'stopped');
  assert.equal(status(dir, shared.id).evidence, found);
  const pinned = issue => ({ product: 'app', seats: 2, kind: 'pinned', issue, head: 'd'.repeat(40), expectations: 'e', trial: 'tr-1', repo: '/r' });
  assert.equal(ticketId(ticketKey(pinned('APP-1'))), ticketId(ticketKey(pinned('APP-2'))), 'a pinned version is keyed by SHA, expectations and trial');
  // Session B wins the announcement of a ticket A filed: B's session owns it, A ending does not cancel it.
  const filed = ask(dir, stand('APP-8'), owner);
  const won = await hold(stand('APP-8'), { dir, session: { pid: other.pid, procStart: other.procStart } });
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
  const snapshot = path.join(root, 'qa/APP-1/design-snapshot');
  fs.mkdirSync(path.join(snapshot, 'design'), { recursive: true });
  fs.writeFileSync(path.join(snapshot, 'design.json'), JSON.stringify({ artboards: ['Home'] }));
  fs.writeFileSync(path.join(snapshot, 'design/home.png'), 'v2');
  const holder = ask(dir, stand('APP-9', { seats: 3 }), owner);
  const stale = ask(dir, { product: 'app', seats: 1, kind: 'screen-check', issue: 'APP-1', attempt: 1, head, collection: 'new', design: 'stale-digest', root }, owner);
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
    await until(() => listTickets(dir).length === 2);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(listTickets(dir).filter(ticket => ticket.grantedAt).length, 1, `round ${round}: one grant`);
    assert.equal(racers.filter(run => run.child.exitCode === null).length, 1, `round ${round}: the other waits`);
    for (const run of racers) run.child.kill('SIGKILL');
  }
});

test('crash: a process killed inside a transaction leaves the queue as it was, and the queue goes on', async t => {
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
  // Nothing of the killed transaction is visible: no ticket; the database is usable at once.
  assert.deepEqual(listTickets(dir).map(ticket => ticket.issue), ['APP-1']);
  assert.equal(end({ ticket: before.id }, { dir }).code, EXIT.ok);
  const next = ask(dir, stand('APP-2'), owner);
  assert.equal(next.status, 'granted');
  assert.equal(status(dir, before.id).status, 'cancelled');
  assert.ok(fs.existsSync(databaseFile(dir)));
});

test('round 3: a lost grant line is recovered by the same session; verdicts are idempotent; zombie and dead sessions; an unwritable directory', async t => {
  const dir = seatsDir(t, 2), owner = session(t), other = session(t);
  const asOwner = { pid: owner.pid, procStart: owner.procStart }, asOther = { pid: other.pid, procStart: other.procStart };
  // The first hold announced the grant and died before printing it: the same session gets it again, another does not.
  const first = await hold(stand('APP-1'), { dir, session: asOwner });
  assert.equal(first.code, EXIT.ok);
  assert.equal((await hold(stand('APP-1'), { dir, session: asOwner })).code, EXIT.ok);
  assert.equal((await hold(stand('APP-1'), { dir, session: asOther })).code, EXIT.alreadyGranted);
  mark({ ticket: first.ticket.id, stand: 'starting', attempt: 'a1' }, { dir });
  assert.equal((await hold(stand('APP-1'), { dir, session: asOwner })).code, EXIT.alreadyGranted, 'after starting nobody gets the launch again');
  // A repeated verdict is one entry; a verdict with its own id is another.
  verdict({ ticket: first.ticket.id, outcome: 'failed' }, { dir });
  verdict({ ticket: first.ticket.id, outcome: 'failed' }, { dir });
  verdict({ ticket: first.ticket.id, outcome: 'failed', id: 'v2' }, { dir });
  verdict({ ticket: first.ticket.id, outcome: 'failed', id: 'v2' }, { dir });
  assert.equal(status(dir, first.ticket.id).verdicts.length, 2);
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

test('cli: status lines and empty directory', async t => {
  const dir = seatsDir(t, 1), owner = session(t);
  const held = ask(dir, app('APP-1'), owner);
  raise(dir, held.id);
  ask(dir, app('APP-2'), owner);
  const lines = await cli(t, dir, ['status', '--product', 'app']);
  assert.equal(lines.code, EXIT.ok, lines.stderr);
  assert.equal(lines.stdout, `\`APP-2\` ${LINE}: места App 1 из 2, машина 1 из 1 (\`APP-1\`); первая в очереди\n`);
  assert.equal((await cli(t, dir, ['status'])).stdout, lines.stdout);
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
  fs.writeFileSync(path.join(root, 'attempts.json'), JSON.stringify({ 'APP-1': 1, 'APP-2': 1 }));
  const pass = issue => ['hold', '--config', config, '--kind', 'qa-pass', '--issue', issue, '--head', head, '--scope', 'task', '--continuation', 'auto'];
  const first = await cli(t, dir, pass('APP-1'), { session: owner });
  assert.equal(first.code, EXIT.ok, first.stderr);
  assert.match(first.stdout, /^granted ticket=\S+ status=granted product=example-ledger issue=APP-1/);
  assert.equal((await cli(t, dir, [...pass('APP-1'), '--seats', '2'], { session: owner })).code, EXIT.usage, '--config replaces --seats');
  const before = tree(root);
  const second = cli(t, dir, pass('APP-2'), { session: owner });
  await until(() => listTickets(dir).length === 2);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(second.child.exitCode, null, 'no grant: the host does not launch the tester');
  assert.deepEqual(statusLines({}, { dir }), [`\`APP-2\` ${LINE}: места Example Ledger 1 из 1 (\`APP-1\`), машина 1 из 2; первая в очереди`]);
  assert.deepEqual(tree(root), before, 'waiting writes nothing under the host root');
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
  const dir = seatsDir(t, 1), owner = session(t), head = 'c'.repeat(40);
  const passOf = (issue, continuation = 'auto') => ({ product: 'app', productName: 'App', seats: 1, kind: 'qa-pass', issue, head, scope: 'task', continuation });
  const options = { dir, session: owner, pollMs: 10 };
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
  let app1 = listTickets(dir).filter(ticket => ticket.issue === 'APP-1').sort((a, b) => a.seq - b.seq);
  assert.equal(app1.filter(ticket => ticket.startingAt).length, 1, 'one stand so far: the continuation has not started');
  assert.deepEqual(app1.flatMap(ticket => ticket.verdicts.map(v => v.outcome)), ['paused']);
  assert.deepEqual(app1.map(ticket => ticket.key.continuation), [0, 1]);
  // The continuation finishes: a late repeat of the event files nothing and launches nothing (closed).
  const runC = raise(dir, continuation.id);
  verdict({ ticket: continuation.id, outcome: 'passed' }, { dir });
  stopRun(dir, continuation.id, runC);
  const late = await hold(passOf('APP-1'), options);
  assert.deepEqual([late.code, late.ticket.id], [EXIT.closed, continuation.id]);
  assert.equal(listTickets(dir).filter(ticket => ticket.issue === 'APP-1').length, 2);
  assert.throws(() => ask(dir, passOf('APP-1', 'later'), owner), /--continuation must be auto or an integer/);
});

test('MONO-528 S6: repeated delivery of screen-check and qa-pass deduplicates without qa/state.json or screen-check-request.json', async t => {
  const dir = seatsDir(t, 2), owner = session(t), root = scratch(t), head = 'd'.repeat(40);
  const collectionId = `preflight-collect:${head}:1`;
  const check = { product: 'app', seats: 2, kind: 'screen-check', issue: 'APP-3', attempt: 1, head, collection: collectionId, root };
  const pass = { product: 'app', seats: 2, kind: 'qa-pass', issue: 'APP-4', head, scope: 'project' };
  const options = { dir, session: owner, pollMs: 10 };
  // A repeated delivery of each event: one ticket, one stand, one verdict.
  for (const input of [check, pass]) {
    const one = await hold(input, options), two = await hold(input, options);
    assert.deepEqual([one.code, two.code, one.ticket.id], [EXIT.ok, EXIT.ok, two.ticket.id], input.kind);
    raise(dir, one.ticket.id);
    assert.equal(mark({ ticket: one.ticket.id, stand: 'starting', attempt: 'second' }, { dir }).code, EXIT.alreadyStarted);
    verdict({ ticket: one.ticket.id, outcome: 'passed', id: `v-${input.kind}` }, { dir });
    verdict({ ticket: one.ticket.id, outcome: 'passed', id: `v-${input.kind}` }, { dir });
  }
  const all = listTickets(dir);
  for (const kind of ['screen-check', 'qa-pass']) {
    const mine = all.filter(ticket => ticket.kind === kind);
    assert.deepEqual([mine.length, mine.filter(t => t.startingAt).length, mine.flatMap(t => t.verdicts).length], [1, 1, 1], kind);
  }
  // The continuation of a check by items keeps its own ticket and grants once a seat frees.
  const continued = ask(dir, { ...check, continuation: 1 }, owner);
  assert.equal(continued.status, 'waiting');
  for (const ticket of listTickets(dir).filter(ticket => ticket.status === 'ready')) stopRun(dir, ticket.id, { run: ticket.run, udid: ticket.udid });
  assert.equal(status(dir, continued.id).status, 'granted');
  // Replayed `--continuation auto` finds the event's latest ticket and launches nothing new.
  assert.equal(ask(dir, { ...check, continuation: 'auto' }, owner).id, continued.id);
  const done = listTickets(dir).find(ticket => ticket.kind === 'screen-check' && ticket.key.continuation === 0);
  assert.equal(done.status, 'stopped');
  assert.equal(listTickets(dir).filter(ticket => ticket.kind === 'screen-check').length, 2);
});

test('MONO-528 review 2: auto continues after a lost verdict and past a gap, closes on a final verdict; a refreshed mockup is a new screen check', t => {
  const dir = seatsDir(t, 2), owner = session(t), root = scratch(t), head = 'f'.repeat(40);
  const passOf = continuation => ({ product: 'app', seats: 2, kind: 'qa-pass', issue: 'APP-5', head, scope: 'task', continuation });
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
  // Screen check: the key carries the approved design snapshot (qa/<KEY>/design-snapshot/);
  // a refreshed snapshot is a new check, and a waiting check whose design changed is abandoned.
  const snapshot = path.join(root, 'qa/APP-6/design-snapshot');
  fs.mkdirSync(path.join(snapshot, 'design'), { recursive: true });
  fs.writeFileSync(path.join(snapshot, 'design.json'), JSON.stringify({ artboards: ['Home'] }));
  fs.writeFileSync(path.join(snapshot, 'design/home.png'), 'v1');
  const collectionId = `preflight-collect:${head}:1`;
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
});

test('MONO-1525: seats.db created with legacy trials/journal tables opens cleanly and preserves monotonic rev', async t => {
  const dir = seatsDir(t, 1), owner = session(t);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(databaseFile(dir));
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
    CREATE TABLE tickets (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE keys (base TEXT PRIMARY KEY, id TEXT NOT NULL);
    CREATE TABLE trials (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE journal (rev INTEGER NOT NULL, n INTEGER NOT NULL, at TEXT NOT NULL, event TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (rev, n));`);
  const legacyTicket = {
    id: 's-legacy0000000001', generation: 1, key: ticketKey(stand('APP-1')), seq: 1,
    product: 'app', productName: 'App', seats: 1, kind: 'stand', issue: 'APP-1', label: null, root: null, repo: null,
    session: { pid: owner.pid, procStart: owner.procStart }, keeper: { pid: 999999, procStart: 1 },
    status: 'granted', requestedAt: at(10, 0), grantedAt: at(10, 0), announced: true,
    attempt: null, run: null, udid: null, awaitingStop: null, checks: [], verdicts: [], peakLoad: 2.5, minFreeMem: 1e9, closedAt: null,
  };
  db.prepare('INSERT INTO meta (k, v) VALUES (?, ?)').run('seq', 1);
  db.prepare('INSERT INTO meta (k, v) VALUES (?, ?)').run('rev', 5);
  db.prepare('INSERT INTO tickets (id, body) VALUES (?, ?)').run(legacyTicket.id, JSON.stringify(legacyTicket));
  db.prepare('INSERT INTO keys (base, id) VALUES (?, ?)').run(ticketId(legacyTicket.key), legacyTicket.id);
  db.prepare('INSERT INTO journal (rev, n, at, event, body) VALUES (?, ?, ?, ?, ?)').run(5, 0, at(10, 0), 'granted', '{}');
  db.close();
  assert.equal(status(dir, legacyTicket.id).status, 'granted');
  const waiting = ask(dir, stand('APP-2', { seats: 1 }), owner);
  assert.equal(waiting.status, 'waiting');
  assert.equal(end({ ticket: legacyTicket.id }, { dir }).code, EXIT.ok);
  assert.equal(status(dir, waiting.id).status, 'granted');
  const checkDb = new DatabaseSync(databaseFile(dir));
  const rev = checkDb.prepare("SELECT v FROM meta WHERE k = 'rev'").get().v;
  const oldJournal = checkDb.prepare('SELECT COUNT(*) AS c FROM journal').get().c;
  checkDb.close();
  assert.ok(rev > 5, 'meta.rev keeps increasing so rollback never collides on journal primary key');
  assert.equal(oldJournal, 1, 'legacy journal rows stay untouched');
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
});

test('MONO-1507 R2 #7: qa-pass ignores expectations in both old and new forms; old then new yields already-granted', async t => {
  const dir = seatsDir(t, 2), firstOwner = session(t), secondOwner = session(t), head = '8'.repeat(40);
  const base = { product: 'app', seats: 2, kind: 'qa-pass', issue: 'APP-9', head, scope: 'task', continuation: 'auto' };

  // 1. Old call form with --expectations, then new call form without --expectations -> same ticket, already-granted.
  const first = await hold({ ...base, expectations: 'legacy-digest-1' }, { dir, session: firstOwner, pollMs: 10 });
  assert.equal(first.code, EXIT.ok);
  assert.equal(Object.hasOwn(first.ticket.key, 'expectations'), false);
  const second = await hold(base, { dir, session: secondOwner, pollMs: 10 });
  assert.deepEqual([second.code, second.ticket.id], [EXIT.alreadyGranted, first.ticket.id]);
  assert.equal(listTickets(dir).length, 1);

  // 2. Ticket already saved in SQLite by a pre-MONO-1507 version WITH key.expectations -> new call form finds it and returns already-granted.
  const legacyDir = seatsDir(t, 2);
  const stored = ask(legacyDir, base, firstOwner);
  const { DatabaseSync } = await import('node:sqlite');
  const legacyKeyObj = { ...stored.key, expectations: 'old-version-digest' };
  const legacyId = ticketId(legacyKeyObj);
  const db = new DatabaseSync(databaseFile(legacyDir));
  const body = JSON.parse(db.prepare('SELECT body FROM tickets WHERE id = ?').get(stored.id).body);
  db.prepare('DELETE FROM tickets WHERE id = ?').run(stored.id);
  db.prepare('DELETE FROM keys WHERE id = ?').run(stored.id);
  db.prepare('INSERT INTO tickets (id, body) VALUES (?, ?)').run(legacyId, JSON.stringify({ ...body, id: legacyId, key: legacyKeyObj, announced: true }));
  db.prepare('INSERT INTO keys (base, id) VALUES (?, ?)').run(legacyId, legacyId);
  db.close();
  const replayed = await hold(base, { dir: legacyDir, session: secondOwner, pollMs: 10 });
  assert.deepEqual([replayed.code, replayed.ticket.id], [EXIT.alreadyGranted, legacyId]);
  assert.equal(listTickets(legacyDir).length, 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EXIT, grant, hold, request, acquireLock, releaseLock, lockHooks, journalHooks, mark, stopped, end, verdict, show, readJournal, ticketKey, ticketId, simSeatsDir, findSession, productLimit } from './sim-seats.mjs';
import { processStartEpoch } from './runtime.mjs';
import { screenCheckRequestFile } from './review-rounds.mjs';

// MONO-526: the machine's simulator seats. Tests never touch the real ~/.mono-agent-workflow/sim-seats.
const fallbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-sim-seats-'));
process.env.MONO_SIM_SEATS_DIR = fallbackDir;
process.on('exit', () => fs.rmSync(fallbackDir, { recursive: true, force: true }));
const packRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(packRoot, 'scripts/sim-seats.mjs');
const scratch = t => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-sim-seats-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
// Keepers are processes the tests started (through hold): stopped before the directory goes.
function keepersOf(dir) {
  try { return Object.values(JSON.parse(fs.readFileSync(path.join(dir, 'queue.json'), 'utf8')).tickets).map(ticket => ticket.keeper?.pid).filter(Boolean); }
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
const stand = (issue, extra = {}) => ({ product: 'zeni', seats: 2, kind: 'stand', issue, launch: `launch-${issue}`, ...extra });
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
  const day = [row('884', 'zeni', 'ready', 2, at(8, 0), 1), row('880', 'zeni', 'waiting', 2, at(9, 0), 2), row('882', 'zeni', 'waiting', 2, at(9, 30), 3)];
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
  const pass884 = ask(dir, stand('ZENI-884'), owner); raise(dir, pass884.id);
  const check880 = ask(dir, stand('ZENI-880'), owner);
  assert.equal(check880.status, 'granted', '880 is granted at once');
  const waiting882 = ask(dir, stand('ZENI-882'), owner);
  assert.equal(waiting882.status, 'waiting');
  const run880 = raise(dir, check880.id);
  assert.equal(stopRun(dir, check880.id, run880).code, EXIT.ok);
  assert.equal(status(dir, waiting882.id).status, 'granted', 'the next waiter gets the freed seat');
  assert.equal(status(dir, pass884.id).status, 'ready', '884 keeps its seat');
});

test('AE2 and AE3: a full product waits; the first waiter gets the freed seat; one seat lets one check at a time', t => {
  const dir = seatsDir(t, 2), owner = session(t);
  const a = ask(dir, stand('ZENI-884'), owner), b = ask(dir, stand('ZENI-880'), owner);
  const runA = raise(dir, a.id); raise(dir, b.id);
  const w882 = ask(dir, stand('ZENI-882'), owner), w883 = ask(dir, stand('ZENI-883'), owner);
  assert.deepEqual([w882.status, w883.status], ['waiting', 'waiting'], 'no grant while 2 of 2 are held');
  stopRun(dir, a.id, runA);
  assert.deepEqual([status(dir, w882.id).status, status(dir, w883.id).status], ['granted', 'waiting']);
  // AE3: a product with one seat.
  const single = seatsDir(t, 3);
  const first = ask(single, stand('ZENI-1', { seats: 1 }), owner), second = ask(single, stand('ZENI-2', { seats: 1 }), owner);
  assert.deepEqual([first.status, second.status], ['granted', 'waiting']);
  const run = raise(single, first.id);
  assert.equal(status(single, second.id).status, 'waiting');
  stopRun(single, first.id, run);
  assert.equal(status(single, second.id).status, 'granted');
});

test('U3: before starting end or session death returns the seat; after it only a confirmed stop does', async t => {
  const dir = seatsDir(t, 1), owner = session(t), next = session(t);
  // end before starting.
  const ended = ask(dir, stand('ZENI-1'), owner), queued = ask(dir, stand('ZENI-2'), next);
  assert.equal(end({ ticket: ended.id }, { dir }).code, EXIT.ok);
  assert.equal(status(dir, queued.id).status, 'granted');
  assert.equal(end({ ticket: queued.id }, { dir }).code, EXIT.ok);
  // Session death before starting.
  const dying = session(t), lost = ask(dir, stand('ZENI-3'), dying), after = ask(dir, stand('ZENI-4'), next);
  assert.equal(lost.status, 'granted');
  await kill(dying);
  assert.equal(status(dir, after.id).status, 'granted', 'the dead session\'s ticket was cancelled');
  assert.equal(status(dir, lost.id).status, 'cancelled');
  assert.equal(end({ ticket: after.id }, { dir }).code, EXIT.ok);
  // After starting: session death and end keep the seat; the next waits for stopped.
  const crashed = session(t), held = ask(dir, stand('ZENI-5'), crashed), waiter = ask(dir, stand('ZENI-6'), next);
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
  const queued2 = ask(dir, stand('ZENI-7'), next);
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
  fs.writeFileSync(path.join(root, 'qa/state.json'), JSON.stringify({ tasks: { 'ZENI-9': { head } } }));
  const pass = scope => ({ product: 'zeni', seats: 4, kind: 'qa-pass', issue: 'ZENI-9', head, scope, expectations: 'e1', root });
  const task = ask(dir, pass('task'), owner), again = ask(dir, pass('task'), owner), project = ask(dir, pass('project'), owner);
  assert.equal(task.id, again.id);
  assert.notEqual(task.id, project.id);
  const continued = ask(dir, { ...pass('task'), continuation: 1 }, owner);
  assert.notEqual(continued.id, task.id);
  assert.ok(continued.requestedAt >= task.requestedAt && continued.seq > task.seq, 'the continuation has its own request time');
  // stand: the same launch id is the same ticket, another launch of the same task a new one.
  const first = ask(dir, stand('ZENI-9', { seats: 4 }), owner);
  assert.equal(ask(dir, stand('ZENI-9', { seats: 4 }), owner).id, first.id);
  assert.notEqual(ask(dir, stand('ZENI-9', { seats: 4, launch: 'other' }), owner).id, first.id);
  assert.equal(ticketId(ticketKey(stand('ZENI-9'))), ticketId(ticketKey(stand('ZENI-9', { seats: 3 }))), 'declared seats are not part of the key');
  assert.equal(readJournal(dir).filter(event => event.event === 'requested').length, 5);
});

test('freshness: a changed build or another collectionId abandons the ticket instead of granting it', t => {
  const dir = seatsDir(t, 1), owner = session(t), root = scratch(t), head = 'b'.repeat(40);
  const note = screenCheckRequestFile(root, 'ZENI-880', 2);
  fs.mkdirSync(path.dirname(note), { recursive: true });
  fs.writeFileSync(note, JSON.stringify({ issue: 'ZENI-880', attempt: 2, head, collectionId: 'c-2' }));
  fs.mkdirSync(path.join(root, 'qa'));
  fs.writeFileSync(path.join(root, 'qa/state.json'), JSON.stringify({ tasks: { 'ZENI-884': { head } } }));
  const blocker = ask(dir, stand('ZENI-1'), owner);
  const check = ask(dir, { product: 'zeni', seats: 2, kind: 'screen-check', issue: 'ZENI-880', attempt: 2, head, collection: 'c-2', root }, owner);
  const pass = ask(dir, { product: 'zeni', seats: 2, kind: 'qa-pass', issue: 'ZENI-884', head, scope: 'task', expectations: 'e', root }, owner);
  assert.deepEqual([check.status, pass.status], ['waiting', 'waiting']);
  fs.writeFileSync(note, JSON.stringify({ issue: 'ZENI-880', attempt: 2, head, collectionId: 'c-3' }));
  fs.writeFileSync(path.join(root, 'qa/state.json'), JSON.stringify({ tasks: { 'ZENI-884': { head: 'c'.repeat(40) } } }));
  end({ ticket: blocker.id }, { dir });
  assert.equal(status(dir, check.id).status, 'abandoned');
  assert.equal(status(dir, pass.id).status, 'abandoned');
  const abandoned = readJournal(dir).filter(event => event.event === 'abandoned');
  assert.deepEqual(abandoned.map(event => event.reason), ['screen-check request has another collectionId', 'qa/state.json has another head for the task']);
  // A current request is granted.
  fs.writeFileSync(note, JSON.stringify({ issue: 'ZENI-880', attempt: 2, head, collectionId: 'c-3' }));
  assert.equal(ask(dir, { product: 'zeni', seats: 2, kind: 'screen-check', issue: 'ZENI-880', attempt: 2, head, collection: 'c-3', root }, owner).status, 'granted');
});

test('the old recipe end to end: ready without a run id, checks, stop evidence; several seats need the run id', t => {
  const dir = seatsDir(t, 2), owner = session(t);
  const one = ask(dir, stand('ZENI-1', { seats: 1 }), owner), two = ask(dir, stand('ZENI-2', { seats: 1 }), owner);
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
  const shared = ask(many, stand('ZENI-3', { seats: 2 }), owner);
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
  const first = ask(dir, stand('ZENI-1', { seats: 1 }), owner), second = ask(dir, stand('ZENI-2', { seats: 1 }), owner);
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
  assert.deepEqual(journal.filter(event => event.event === 'verdict').map(event => [event.issue, event.outcome]), [['ZENI-1', 'failed'], ['ZENI-2', 'stand-failure']]);
  const granted = journal.find(event => event.event === 'granted' && event.ticket === second.id);
  assert.equal(granted.waitMs, Date.parse(granted.at) - Date.parse(granted.requestedAt));
  const stop = journal.find(event => event.event === 'stand-stopped' && event.ticket === first.id);
  assert.ok(stop.evidence && Number.isFinite(stop.peakLoad) && Number.isFinite(stop.minFreeMem), 'the stop carries its evidence, peak load and least free memory');
});

test('environment: the first hold creates the directory; one that cannot be created is an error; a dead session pid is refused', async t => {
  const parent = scratch(t), blocked = path.join(parent, 'file');
  fs.writeFileSync(blocked, '');
  const owner = session(t);
  assert.throws(() => ask(path.join(blocked, 'sim-seats'), stand('ZENI-1'), owner), error => error.exitCode === EXIT.error && /cannot be created or written/.test(error.message));
  assert.throws(() => mark({ ticket: 's-x', stand: 'starting', attempt: 'a' }, { dir: path.join(parent, 'missing') }), /hold creates it/);
  assert.equal(simSeatsDir({ MONO_WORKFLOW_STATE_ROOT: '/state' }), '/state/sim-seats');
  assert.equal(simSeatsDir({}), path.join(os.homedir(), '.mono-agent-workflow', 'sim-seats'));
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.throws(() => findSession(dead), /not running/);
  assert.throws(() => request({ ...stand('ZENI-1'), seats: 0 }, { dir: path.join(parent, 'x'), session: owner }), /--seats/);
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
const standArgs = (issue, ...extra) => ['hold', '--product', 'zeni', '--kind', 'stand', '--issue', issue, '--launch', `l-${issue}`, ...extra];

test('cli: a clean machine gets its one seat with one warning; a race for the last seat has one winner', async t => {
  const dir = seatsDir(t), owner = session(t);
  const first = await cli(t, dir, standArgs('ZENI-1'), { session: owner });
  assert.equal(first.code, EXIT.ok, first.stderr);
  assert.match(first.stdout, /^granted ticket=s-[0-9a-f]{16} status=granted product=zeni issue=ZENI-1/);
  assert.equal(first.stderr.match(/machine\.json missing or invalid/g)?.length, 1, 'one warning');
  assert.ok(fs.statSync(dir).isDirectory());
  // Two processes race for the seat after the first returns it.
  const racers = [cli(t, dir, standArgs('ZENI-2'), { session: owner }), cli(t, dir, standArgs('ZENI-3'), { session: owner })];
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
  const dir = seatsDir(t, 2), owner = session(t);
  const runs = await Promise.all([cli(t, dir, standArgs('ZENI-5'), { session: owner }), cli(t, dir, standArgs('ZENI-5'), { session: owner })]);
  assert.deepEqual(runs.map(run => run.code).sort(), [EXIT.ok, EXIT.alreadyGranted]);
  assert.equal(new Set(runs.map(run => ticketOf(run.stdout))).size, 1);
  assert.equal(readJournal(dir).filter(event => event.event === 'requested').length, 1);
  const id = ticketOf(runs[0].stdout);
  const starts = await Promise.all([cli(t, dir, ['mark', '--ticket', id, '--stand', 'starting', '--attempt', 'a1']), cli(t, dir, ['mark', '--ticket', id, '--stand', 'starting', '--attempt', 'a2'])]);
  assert.deepEqual(starts.map(run => run.code).sort(), [EXIT.ok, EXIT.alreadyStarted]);
  assert.equal((await cli(t, dir, ['mark', '--ticket', id, '--stand', 'starting', '--attempt', 'a1'])).code, EXIT.alreadyStarted);
  // After starting the hold of the same key is still "already granted"; the keeper and the hold exiting keep the seat.
  assert.equal((await cli(t, dir, standArgs('ZENI-5'), { session: owner })).code, EXIT.alreadyGranted);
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

test('cli: a dead holder of the directory lock is moved aside by its tombstone and the queue goes on', async t => {
  const dir = seatsDir(t, 1), owner = session(t);
  const code = `import(${JSON.stringify(path.join(packRoot, 'scripts/host-slots.mjs'))}).then(({ claimOne }) => {
    claimOne(${JSON.stringify(path.join(dir, 'lock.1'))}, 'sim-seats'); console.log('locked'); setInterval(() => {}, 1e6); });`;
  const holder = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { try { holder.kill('SIGKILL'); } catch {} });
  await new Promise((resolve, reject) => { holder.stdout.on('data', data => { if (String(data).includes('locked')) resolve(); }); holder.once('exit', () => reject(new Error('lock holder exited'))); });
  const waiting = cli(t, dir, standArgs('ZENI-1'), { session: owner });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(waiting.child.exitCode, null, 'a live lock holder blocks the queue');
  const gone = new Promise(resolve => holder.once('exit', resolve));
  holder.kill('SIGKILL'); await gone;
  const result = await waiting;
  assert.equal(result.code, EXIT.ok, result.stderr);
});

test('cli: an invalid machine.json is one machine seat with one warning, however long the hold waits', async t => {
  const dir = seatsDir(t, 1), owner = session(t);
  fs.writeFileSync(path.join(dir, 'machine.json'), JSON.stringify({ seats: 'two' }));
  const first = await cli(t, dir, standArgs('ZENI-1', '--seats', '3'), { session: owner });
  assert.equal(first.code, EXIT.ok, first.stderr);
  const second = cli(t, dir, standArgs('ZENI-2', '--seats', '3'), { session: owner });
  await until(() => readJournal(dir).some(event => event.event === 'requested' && event.issue === 'ZENI-2'));
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(second.child.exitCode, null, 'the product has room, the machine has one seat');
  second.child.kill('SIGKILL');
  const { stderr } = await second;
  assert.equal(stderr.match(/machine\.json missing or invalid/g)?.length, 1);
});

test('review fixes: a found run confirms a several-seat stop; check intervals pair; pinned keys; the announcing session owns the ticket', async t => {
  const dir = seatsDir(t, 2), owner = session(t), other = session(t);
  const shared = ask(dir, stand('ZENI-3', { seats: 2 }), owner);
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
  const pinned = issue => ({ product: 'zeni', seats: 2, kind: 'pinned', issue, head: 'd'.repeat(40), expectations: 'e', trial: 'tr-1', repo: '/r' });
  assert.equal(ticketId(ticketKey(pinned('ZENI-1'))), ticketId(ticketKey(pinned('ZENI-2'))), 'a pinned version is keyed by SHA, expectations and trial');
  // Session B wins the announcement of a ticket A filed: B's session owns it, A ending does not cancel it.
  const filed = ask(dir, stand('ZENI-8'), owner);
  const won = await hold(stand('ZENI-8'), { dir, keeper: false, session: { pid: other.pid, procStart: other.procStart } });
  assert.equal(won.code, EXIT.ok);
  assert.equal(won.ticket.id, filed.id);
  await kill(owner);
  assert.equal(status(dir, filed.id).status, 'granted');
  // A reopened key is a new ticket: a late end or mark naming the old one never touches it.
  assert.equal(end({ ticket: filed.id }, { dir }).code, EXIT.ok);
  const reopened = ask(dir, stand('ZENI-8'), other);
  assert.equal(reopened.id, `${filed.id}-2`);
  assert.equal(reopened.status, 'granted');
  assert.equal(end({ ticket: filed.id }, { dir }).code, EXIT.ok);
  assert.throws(() => mark({ ticket: filed.id, stand: 'starting', attempt: 'late' }, { dir }), /cancelled/);
  assert.equal(status(dir, reopened.id).status, 'granted');
  assert.equal(ask(dir, stand('ZENI-8'), other).id, reopened.id, 'the key now names the new ticket');
  // A retried check after the stop is recognised; a pinned version needs no issue.
  assert.equal(mark({ ticket: shared.id, check: 'ended', udid: 'U-3', evidence: 'r1' }, { dir }).code, EXIT.ok);
  assert.doesNotThrow(() => ask(dir, { ...pinned('ZENI-1'), issue: undefined, repo: scratch(t) }, other));
});

test('lock: a stale reading never lets a second holder in, whatever happens between reading and claiming', t => {
  const dir = seatsDir(t, 1), owner = session(t);
  fs.mkdirSync(dir, { recursive: true });
  const live = { pid: owner.pid, procStart: owner.procStart, token: 'live' };
  t.after(() => { lockHooks.beforeClaim = null; });
  // The holder of lock.1 died. Between this process reading that and claiming lock.2, a live process takes lock.2.
  fs.writeFileSync(path.join(dir, 'lock.1'), JSON.stringify({ pid: spawnSync(process.execPath, ['-e', '']).pid, token: 'dead' }));
  lockHooks.beforeClaim = top => { if (top === 1) fs.writeFileSync(path.join(dir, 'lock.2'), JSON.stringify(live)); };
  assert.throws(() => acquireLock(dir, { waitMs: 200 }), /lock busy: .*lock\.2/, 'the live holder keeps the lock');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'lock.2'), 'utf8')).token, 'live', 'its lock file is untouched');
  // A reading older than a pruning: lock.3 was pruned, a live lock.4 exists; the late creator of lock.3 withdraws.
  fs.writeFileSync(path.join(dir, 'lock.2.released'), 'x');
  lockHooks.beforeClaim = top => { if (top === 2) fs.writeFileSync(path.join(dir, 'lock.4'), JSON.stringify(live)); };
  assert.throws(() => acquireLock(dir, { waitMs: 200 }), /lock busy: .*lock\.4/);
  assert.ok(fs.existsSync(path.join(dir, 'lock.3.released')), 'the late creator withdrew');
  // Released, the lock goes to the next number.
  lockHooks.beforeClaim = null;
  fs.writeFileSync(path.join(dir, 'lock.4.released'), 'x');
  const held = acquireLock(dir, { waitMs: 200 });
  assert.equal(held.n, 5);
  releaseLock(dir, held);
  assert.equal(acquireLock(dir, { waitMs: 200 }).n, 6);
});

test('a stale waiter neither takes a seat nor lowers its product limit', t => {
  const tickets = [row('h', 'p', 'ready', 3, at(8, 0), 1), row('stale', 'p', 'waiting', 1, at(8, 1), 2), row('w', 'p', 'waiting', 3, at(8, 2), 3)];
  assert.deepEqual(grant(tickets, 5, ticket => ticket.id !== 'stale'), { granted: ['w'], abandoned: ['stale'] });
  // Through the queue: a stale screen check behind the queue does not hold back a fresh pass of the same product.
  const dir = seatsDir(t, 3), owner = session(t), root = scratch(t), head = 'e'.repeat(40);
  const note = screenCheckRequestFile(root, 'ZENI-1', 1);
  fs.mkdirSync(path.dirname(note), { recursive: true });
  fs.writeFileSync(note, JSON.stringify({ head, collectionId: 'old' }));
  const holder = ask(dir, stand('ZENI-9', { seats: 3 }), owner);
  const stale = ask(dir, { product: 'zeni', seats: 1, kind: 'screen-check', issue: 'ZENI-1', attempt: 1, head, collection: 'new', root }, owner);
  assert.equal(stale.status, 'abandoned');
  assert.equal(ask(dir, stand('ZENI-2', { seats: 3 }), owner).status, 'granted');
  assert.equal(status(dir, holder.id).status, 'granted');
});

test('journal: a failure after the queue is saved is repaired once by the next transaction', t => {
  const dir = seatsDir(t, 1), owner = session(t);
  t.after(() => { journalHooks.afterState = null; });
  journalHooks.afterState = () => { throw new Error('disk full'); };
  assert.throws(() => ask(dir, stand('ZENI-1'), owner), /disk full/);
  journalHooks.afterState = null;
  assert.deepEqual(readJournal(dir), [], 'nothing journaled yet');
  const ticket = status(dir, ticketId(ticketKey(stand('ZENI-1'))));
  assert.equal(ticket.status, 'granted', 'the queue was saved');
  assert.deepEqual(readJournal(dir).map(event => event.event), ['requested', 'granted'], 'the next transaction appends the missing events');
  status(dir, ticket.id); end({ ticket: ticket.id }, { dir });
  assert.deepEqual(readJournal(dir).map(event => event.event), ['requested', 'granted', 'cancelled'], 'each event once');
  const lines = fs.readFileSync(path.join(dir, 'journal.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 3);
  assert.ok(lines.map(line => JSON.parse(line)).every(event => Number.isSafeInteger(event.rev)));
});

test('cli: an unwritable state root fails hold with an error and grants nothing', async t => {
  const parent = scratch(t), owner = session(t);
  fs.writeFileSync(path.join(parent, 'root'), '');
  const result = await cli(t, path.join(parent, 'root', 'sim-seats'), standArgs('ZENI-1'), { session: owner });
  assert.equal(result.code, EXIT.error);
  assert.match(result.stderr, /cannot be created or written/);
  assert.equal(result.stdout, '');
});

test('host slots keep their own directory', () => {
  assert.notEqual(simSeatsDir({ MONO_WORKFLOW_STATE_ROOT: '/s' }), path.join('/s', 'host-slots'));
  execFileSync(process.execPath, ['--check', script]);
});

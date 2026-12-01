#!/usr/bin/env node
// MONO-526: the machine's queue of simulator seats. A check on a simulator (screen check, QA pass, pinned version or
// another stand launch) holds a seat while its stand lives. A seat is granted when both the product's seats and the
// machine's seats have room; waiters are served by request time. Before `stand starting` a ticket is cancelled by
// `end` or by the death of its orchestrator session; after it only a confirmed stop of this run (`stopped` with
// evidence) returns the seat. Every transition runs under one directory lock (exclusive create and tombstone from
// host-slots.mjs) and is appended to journal.jsonl. Unlike host slots there is no "no directory, no limit" mode: a
// directory that cannot be created or written is an error and no seat is granted.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { claimOne, readOwner, ownerAlive } from './host-slots.mjs';
import { canonical, processStartEpoch, syncDir } from './runtime.mjs';
import { screenCheckRequestFile } from './review-rounds.mjs';

export const KINDS = ['screen-check', 'qa-pass', 'pinned', 'stand'];
export const OUTCOMES = ['passed', 'failed', 'paused', 'stand-failure'];
// Exit codes: callers (the host rule) branch on them.
export const EXIT = { ok: 0, error: 1, usage: 2, alreadyGranted: 3, alreadyStarted: 4, abandoned: 5, closed: 6, notConfirmed: 7 };
export const SAMPLE_MS = 30000;
export const POLL_MS = 2000;
const LOCK_WAIT_MS = 60000;
const KEEP_CLOSED_MS = 30 * 24 * 3600 * 1000;
const HOLDING = new Set(['granted', 'starting', 'ready', 'awaiting-stop']);
const LIVE = new Set(['waiting', ...HOLDING]);
const STARTED = new Set(['starting', 'ready', 'awaiting-stop', 'stopped']);
const SELF = fileURLToPath(import.meta.url);

export class SeatError extends Error {
  constructor(message, code = EXIT.error) { super(message); this.exitCode = code; }
}
const need = (value, message, code = EXIT.usage) => { if (!value) throw new SeatError(message, code); };

export function simSeatsDir(env = process.env) {
  if (env.MONO_SIM_SEATS_DIR) return env.MONO_SIM_SEATS_DIR;
  return path.join(env.MONO_WORKFLOW_STATE_ROOT || path.join(os.homedir(), '.mono-agent-workflow'), 'sim-seats');
}
const stateFile = dir => path.join(dir, 'queue.json');
const journalFile = dir => path.join(dir, 'journal.jsonl');
const envMs = (name, fallback) => { const value = Number(process.env[name]); return Number.isSafeInteger(value) && value > 0 ? value : fallback; };
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isTerminal = ticket => !LIVE.has(ticket.status);

// The machine's seats: sim-seats/machine.json {seats, measured}; missing or invalid is one seat with one warning per process.
let warnedMachine = false;
export function machineSeats(dir, warn = message => process.stderr.write(message)) {
  let seats = null;
  try { const value = JSON.parse(fs.readFileSync(path.join(dir, 'machine.json'), 'utf8')).seats; if (Number.isSafeInteger(value) && value >= 1) seats = value; } catch {}
  if (seats !== null) return seats;
  if (!warnedMachine) { warnedMachine = true; warn(`mono sim seats: ${path.join(dir, 'machine.json')} missing or invalid; the machine has 1 seat\n`); }
  return 1;
}

// The product's limit: the smallest declared --seats among its live tickets.
export function productLimit(tickets, product) {
  const declared = tickets.filter(ticket => LIVE.has(ticket.status) && ticket.product === product).map(ticket => ticket.seats);
  return declared.length ? Math.min(...declared) : Infinity;
}

// The grant, a pure function: holders count first, waiters are taken by requestedAt (then request order); a waiter
// gets a seat while its product holds fewer than the product limit and the machine fewer than its seats. Stale waiters
// (fresh() false) are abandoned first, so they neither take a seat nor lower a product limit. Each grant counts for
// the next waiter.
export function grant(tickets, seats, fresh = () => true) {
  const granted = [];
  const waiting = tickets.filter(ticket => ticket.status === 'waiting')
    .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt) || a.seq - b.seq);
  const abandoned = waiting.filter(ticket => !fresh(ticket)).map(ticket => ticket.id);
  const live = tickets.filter(ticket => LIVE.has(ticket.status) && !abandoned.includes(ticket.id));
  const holding = ticket => HOLDING.has(ticket.status) || granted.includes(ticket.id);
  for (const ticket of waiting) {
    if (abandoned.includes(ticket.id)) continue;
    if (live.filter(holding).length >= seats) break;
    if (live.filter(other => other.product === ticket.product && holding(other)).length >= productLimit(live, ticket.product)) continue;
    granted.push(ticket.id);
  }
  return { granted, abandoned };
}

// The ticket key tells a repeated delivery from a new pass (U2, U5, S11).
export function ticketKey(input) {
  const base = { product: input.product, kind: input.kind, continuation: input.continuation ?? 0 };
  if (input.kind === 'screen-check') return { ...base, issue: input.issue, attempt: input.attempt, head: input.head, collection: input.collection };
  if (input.kind === 'qa-pass') return { ...base, issue: input.issue, head: input.head, scope: input.scope, expectations: input.expectations };
  if (input.kind === 'pinned') return { ...base, head: input.head, expectations: input.expectations, trial: input.trial ?? null };
  return { ...base, issue: input.issue ?? null, label: input.label ?? null, launch: input.launch };
}
export const ticketId = key => `s-${crypto.createHash('sha256').update(canonical(key)).digest('hex').slice(0, 16)}`;

export function validateRequest(input) {
  need(/^[a-z0-9][a-z0-9-]*$/u.test(input.product ?? ''), '--product must be a dispatch product slug');
  need(Number.isSafeInteger(input.seats) && input.seats >= 1, '--seats must be an integer >= 1');
  need(KINDS.includes(input.kind), `--kind must be ${KINDS.join(', ')}`);
  need(Number.isSafeInteger(input.continuation ?? 0) && (input.continuation ?? 0) >= 0, '--continuation must be an integer >= 0');
  const issue = /^[A-Z][A-Z0-9]*-[0-9]+$/u.test(input.issue ?? '');
  const head = /^[0-9a-f]{7,64}$/u.test(input.head ?? '');
  if (input.kind === 'stand') {
    need(issue || (typeof input.label === 'string' && input.label.trim()), 'stand: --issue or --label required');
    need(typeof input.launch === 'string' && input.launch.trim(), 'stand: --launch <stable launch id> required');
    return;
  }
  need(issue || (input.kind === 'pinned' && input.issue === undefined), '--issue <KEY> required');
  need(head, '--head <commit> required');
  if (input.kind === 'screen-check') {
    need(Number.isSafeInteger(input.attempt) && input.attempt >= 1, 'screen-check: --attempt <n> required');
    need(typeof input.collection === 'string' && input.collection.trim(), 'screen-check: --collection <collectionId> required');
    need(typeof input.root === 'string' && path.isAbsolute(input.root), 'screen-check: absolute --root required');
  } else if (input.kind === 'qa-pass') {
    need(['task', 'project'].includes(input.scope), 'qa-pass: --scope task|project required');
    need(typeof input.expectations === 'string' && input.expectations.trim(), 'qa-pass: --expectations <digest> required');
    need(typeof input.root === 'string' && path.isAbsolute(input.root), 'qa-pass: absolute --root required');
  } else {
    need(typeof input.expectations === 'string' && input.expectations.trim(), 'pinned: --expectations <digest> required');
    need(typeof input.repo === 'string' && path.isAbsolute(input.repo), 'pinned: absolute --repo required');
  }
}

// Freshness before a grant (U2, S6): only collectionId and head of the screen-check request, only tasks[KEY].head of
// qa/state.json, the commit for a pinned version; a stand launch is always current.
export function staleReason(ticket) {
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  try {
    if (ticket.kind === 'screen-check') {
      const request = read(screenCheckRequestFile(ticket.root, ticket.issue, ticket.key.attempt));
      if (request?.collectionId !== ticket.key.collection) return 'screen-check request has another collectionId';
      if (request?.head !== ticket.key.head) return 'screen-check request has another head';
    } else if (ticket.kind === 'qa-pass') {
      if (read(path.join(ticket.root, 'qa/state.json'))?.tasks?.[ticket.issue]?.head !== ticket.key.head) return 'qa/state.json has another head for the task';
    } else if (ticket.kind === 'pinned') {
      execFileSync('git', ['-C', ticket.repo, 'cat-file', '-e', `${ticket.key.head}^{commit}`], { stdio: 'ignore' });
    }
  } catch (error) {
    return ticket.kind === 'pinned' ? 'pinned commit not found' : `request unreadable: ${error.code ?? error.message}`;
  }
  return null;
}

// The orchestrator session: an explicit pid, or the nearest `claude` or `codex` ancestor. Recorded with its start
// time, so a reused pid is a dead session.
const sessionName = text => ['claude', 'codex'].includes(path.basename(text ?? ''));
export function findSession(explicit) {
  if (explicit !== undefined) {
    need(Number.isSafeInteger(explicit) && explicit > 1, '--session must be a pid');
    const session = { pid: explicit, procStart: processStartEpoch(explicit) };
    need(sessionAlive(session), `session ${explicit} is not running`, EXIT.error);
    return session;
  }
  let pid = process.ppid;
  for (let depth = 0; pid > 1 && depth < 64; depth++) {
    let line;
    try { line = execFileSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { break; }
    const match = /^(\d+)\s+(.*)$/u.exec(line);
    if (!match) break;
    let args = '';
    try { args = execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
    const words = args.split(/\s+/u);
    if (sessionName(match[2]) || sessionName(words[0]) || (/node$/u.test(path.basename(words[0] ?? '')) && sessionName(words[1]))) return { pid, procStart: processStartEpoch(pid) };
    pid = Number(match[1]);
  }
  throw new SeatError('no orchestrator session found (claude or codex ancestor); pass --session <pid>', EXIT.error);
}
// A pid that answers (EPERM included) is alive unless its recorded start differs (a reused pid).
export function sessionAlive(session) {
  if (!Number.isSafeInteger(session?.pid) || session.pid <= 0) return false;
  if (session.pid === process.pid) return true;
  try { process.kill(session.pid, 0); } catch (error) { if (error.code === 'ESRCH') return false; }
  if (Number.isFinite(session.procStart)) { const now = processStartEpoch(session.pid); if (now !== null && now !== session.procStart) return false; }
  return true;
}

// The directory lock: exclusive create; a lock whose holder died is moved to a tombstone. The critical section is
// synchronous and never nested, so this process never sees its own lock.
// The directory lock is a chain of numbered files lock.<n> (exclusive create from host-slots). The holder is the owner
// of the highest number until it writes lock.<n>.released. The next holder, after a release or the death of the owner
// (pid and start time), creates lock.<n+1>: exactly one process can create it, and no lock file is ever removed or
// moved while it may be the newest, so a stale reading can never displace a live holder. A creator that finds a higher
// number afterwards (its reading was older than a pruning) withdraws. Old numbers are pruned by the holder.
const LOCK_KEEP = 64;
const lockFile = (dir, n) => path.join(dir, `lock.${n}`);
function lockNumbers(dir) {
  return fs.readdirSync(dir).map(name => /^lock\.([1-9][0-9]*)$/u.exec(name)).filter(Boolean).map(match => Number(match[1])).sort((a, b) => a - b);
}
export const lockHooks = { beforeClaim: null };
export function acquireLock(dir, { waitMs = LOCK_WAIT_MS } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const top = lockNumbers(dir).at(-1) ?? 0;
    let free = top === 0 || fs.existsSync(`${lockFile(dir, top)}.released`);
    if (!free) { const owner = readOwner(lockFile(dir, top)); free = owner !== null && !ownerAlive(owner); }
    if (free) {
      lockHooks.beforeClaim?.(top);
      const token = claimOne(lockFile(dir, top + 1), 'sim-seats');
      if (token) {
        if (lockNumbers(dir).at(-1) === top + 1) return { n: top + 1, token };
        fs.writeFileSync(`${lockFile(dir, top + 1)}.released`, token);
      }
      continue;
    }
    if (Date.now() > deadline) throw new SeatError(`sim seats lock busy: ${lockFile(dir, top)}`);
    sleepSync(5);
  }
}
export function releaseLock(dir, { n, token }) {
  try { fs.writeFileSync(`${lockFile(dir, n)}.released`, token); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const old of lockNumbers(dir)) if (old < n - LOCK_KEEP) for (const file of [lockFile(dir, old), `${lockFile(dir, old)}.released`]) try { fs.unlinkSync(file); } catch {}
}
function withLock(dir, work) {
  const held = acquireLock(dir);
  try { return work(); } finally { releaseLock(dir, held); }
}

// Never creates the directory: a queue whose directory was removed stays removed.
function writeState(dir, state) {
  const file = stateFile(dir), temp = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(state, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } catch (error) { try { fs.unlinkSync(temp); } catch {} throw error; }
  syncDir(dir);
}
export const journalHooks = { afterState: null };
function appendJournal(dir, events) {
  if (!events.length) return;
  const fd = fs.openSync(journalFile(dir), 'a', 0o600);
  try { fs.writeSync(fd, events.map(event => JSON.stringify(event) + '\n').join('')); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
// Appends the events of the saved revision that the journal lacks (a failure after the queue was written).
function recoverJournal(dir, state) {
  const pending = state.lastEvents ?? [];
  if (!pending.length) return;
  const have = new Set(journalTail(dir).filter(event => event.rev === state.rev).map(event => event.n));
  appendJournal(dir, pending.filter(event => !have.has(event.n)));
}
function journalTail(dir, bytes = 1 << 16) {
  let fd;
  try { fd = fs.openSync(journalFile(dir), 'r'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  try {
    const size = fs.fstatSync(fd).size, length = Math.min(size, bytes), buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    return parseLines(buffer.toString('utf8'));
  } finally { fs.closeSync(fd); }
}
const parseLines = text => text.split('\n').flatMap(line => { try { return line ? [JSON.parse(line)] : []; } catch { return []; } });
function readState(dir) {
  try { return JSON.parse(fs.readFileSync(stateFile(dir), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { version: 1, seq: 0, tickets: {} }; throw new SeatError(`sim seats state unreadable: ${error.message}`); }
}
function requireDir(dir) {
  let stat;
  try { stat = fs.statSync(dir); } catch (error) { throw new SeatError(`sim seats directory ${dir} unavailable (${error.code}); hold creates it`); }
  need(stat.isDirectory(), `sim seats directory ${dir} is not a directory`, EXIT.error);
}
function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.accessSync(dir, fs.constants.W_OK); }
  catch (error) { throw new SeatError(`sim seats directory ${dir} cannot be created or written (${error.code ?? error.message}); no seat is granted`); }
}

// One transaction: lock, read, sweep dead sessions, the change, grant, write, journal. Returns the change's result.
function transact(dir, change, { now = () => new Date() } = {}) {
  return withLock(dir, () => {
    const state = readState(dir);
    recoverJournal(dir, state);
    const before = JSON.stringify(state), events = [];
    const at = now().toISOString();
    const emit = (event, ticket, extra = {}) => events.push({ at, event, ticket: ticket.id, product: ticket.product, issue: ticket.issue ?? null, kind: ticket.kind, continuation: ticket.key.continuation, ...extra });
    const tickets = () => Object.values(state.tickets);
    for (const ticket of tickets()) {
      if (!LIVE.has(ticket.status) || sessionAlive(ticket.session)) continue;
      if (['waiting', 'granted'].includes(ticket.status)) close(ticket, 'cancelled', at, emit, { reason: 'session ended before stand starting' });
      else if (ticket.status !== 'awaiting-stop') awaitStop(ticket, at, 'session ended after stand starting');
    }
    const result = change(state, { at, emit });
    const seats = machineSeats(dir);
    const { granted, abandoned } = grant(tickets(), seats, ticket => { const reason = staleReason(ticket); if (reason) ticket.staleReason = reason; return !reason; });
    for (const id of abandoned) { const ticket = state.tickets[id]; close(ticket, 'abandoned', at, emit, { reason: ticket.staleReason }); delete ticket.staleReason; }
    for (const id of granted) {
      const ticket = state.tickets[id];
      Object.assign(ticket, { status: 'granted', grantedAt: at });
      emit('granted', ticket, { requestedAt: ticket.requestedAt, waitMs: Date.parse(at) - Date.parse(ticket.requestedAt), seats: { product: productLimit(tickets(), ticket.product), machine: seats } });
    }
    // Old closed tickets shrink to their key and outcome but stay, so the same key never starts a stand again.
    for (const [id, ticket] of Object.entries(state.tickets)) if (!ticket.compacted && ticket.closedAt && Date.parse(at) - Date.parse(ticket.closedAt) > KEEP_CLOSED_MS) {
      const { generation, key, seq, product, productName, seats, kind, issue, label, status, requestedAt, grantedAt, closedAt, verdicts } = ticket;
      state.tickets[id] = { id, generation, key, seq, product, productName, seats, kind, issue, label, status, requestedAt, grantedAt, closedAt, verdicts, compacted: true, session: null, checks: [] };
    }
    // The queue first, with a new revision and its events; then the journal lines carrying that revision. A failure
    // between the two is repaired by the next transaction (recoverJournal), never written twice.
    if (JSON.stringify(state) !== before) {
      state.rev = (state.rev ?? 0) + 1;
      state.lastEvents = events.map((event, n) => ({ rev: state.rev, n, ...event }));
      writeState(dir, state);
      journalHooks.afterState?.();
      appendJournal(dir, state.lastEvents);
    }
    if (typeof result === 'function') return result(state);
    // A returned ticket shows its state after this transaction's grant.
    if (result?.ticket?.id && state.tickets[result.ticket.id]) result.ticket = view(state.tickets[result.ticket.id]);
    return result;
  });
}
function close(ticket, status, at, emit, extra) {
  Object.assign(ticket, { status, closedAt: at, awaitingStop: null });
  if (status === 'cancelled' || status === 'abandoned') emit(status, ticket, extra);
}
function awaitStop(ticket, at, reason) {
  ticket.stage ??= ticket.status;
  Object.assign(ticket, { status: 'awaiting-stop', awaitingStop: { since: ticket.awaitingStop?.since ?? at, reason } });
}
function sample(ticket) {
  const load = os.loadavg()[0], free = os.freemem();
  ticket.peakLoad = Math.max(ticket.peakLoad ?? 0, load);
  ticket.minFreeMem = Math.min(ticket.minFreeMem ?? Infinity, free);
}
function ticketOf(state, id) {
  const ticket = state.tickets[id];
  if (!ticket) throw new SeatError(`unknown ticket ${id}`);
  return ticket;
}
const view = ticket => ({ ...ticket, seat: HOLDING.has(ticket.status) });

// Files a request (or finds the same key's ticket) and runs one grant. A cancelled or abandoned ticket of the same key
// is requested again as a new ticket (`<id>-<n>`, its own request time and keeper); the old one stays closed, so a late
// end or mark naming it never touches the new request. Any other ticket of the key is returned as it is.
export function request(input, { dir = simSeatsDir(), now, session } = {}) {
  validateRequest(input);
  ensureDir(dir);
  const recorded = session ?? findSession(input.session);
  const key = ticketKey(input), base = ticketId(key);
  return transact(dir, (state, { at, emit }) => {
    state.keys ??= {};
    let id = state.keys[base] ?? base, ticket = state.tickets[id];
    if (!ticket || ['cancelled', 'abandoned'].includes(ticket.status)) {
      const generation = ticket ? (ticket.generation ?? 1) + 1 : 1;
      id = generation === 1 ? base : `${base}-${generation}`;
      state.keys[base] = id;
      ticket = { id, generation, key, seq: ++state.seq, product: input.product, productName: input.productName || input.product, seats: input.seats,
        kind: input.kind, issue: input.issue ?? null, label: input.label ?? null, root: input.root ?? null, repo: input.repo ?? null,
        session: recorded, keeper: null, status: 'waiting', requestedAt: at, grantedAt: null, announced: false,
        attempt: null, run: null, udid: null, awaitingStop: null, checks: [], verdicts: [], peakLoad: null, minFreeMem: null, closedAt: null };
      state.tickets[id] = ticket;
      emit('requested', ticket, { requestedAt: at, seats: input.seats, key });
    }
    return current => view(current.tickets[id]);
  }, { now });
}
// Claims the announcement of a granted ticket: exactly one caller gets announced=true for a grant.
// The announcing hold's session becomes the ticket's session. A hold bound to an earlier request of the key (seq) sees
// the ticket as closed instead of claiming the new request.
function announce(dir, id, seq, session, now) {
  return transact(dir, state => {
    const ticket = ticketOf(state, id);
    if (ticket.seq !== seq) return { code: EXIT.closed, ticket: view(ticket) };
    if (ticket.status === 'granted' && !ticket.announced) {
      if (!sessionAlive(session)) return { code: EXIT.closed, ticket: view(ticket), problem: 'the announcing session ended' };
      Object.assign(ticket, { announced: true, session }); return { code: EXIT.ok, ticket: view(ticket) };
    }
    if (HOLDING.has(ticket.status) || ticket.status === 'stopped') return { code: HOLDING.has(ticket.status) ? EXIT.alreadyGranted : EXIT.closed, ticket: view(ticket) };
    if (ticket.status === 'abandoned') return { code: EXIT.abandoned, ticket: view(ticket) };
    if (ticket.status === 'cancelled') return { code: EXIT.closed, ticket: view(ticket) };
    return null;
  }, { now });
}
// hold: request, make sure a keeper watches the ticket, wait for the grant. Returns {code, ticket}.
export async function hold(input, { dir = simSeatsDir(), pollMs = envMs('MONO_SIM_SEATS_POLL_MS', POLL_MS), keeper = true, now, session } = {}) {
  const recorded = session ?? findSession(input.session);
  const ticket = request(input, { dir, now, session: recorded });
  if (keeper && !isTerminal(ticket)) ensureKeeper(dir, ticket);
  for (;;) {
    const outcome = announce(dir, ticket.id, ticket.seq, recorded, now);
    if (outcome) return outcome;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
}
function ensureKeeper(dir, ticket) {
  if (ticket.keeper && sessionAlive(ticket.keeper)) return;
  const child = spawn(process.execPath, [SELF, 'keep', '--ticket', ticket.id], { detached: true, stdio: 'ignore', env: { ...process.env, MONO_SIM_SEATS_DIR: dir } });
  child.unref();
  const record = { pid: child.pid, procStart: processStartEpoch(child.pid) };
  transact(dir, state => { const current = state.tickets[ticket.id]; if (current && !(current.keeper && sessionAlive(current.keeper))) current.keeper = record; });
}
// The keeper: while the ticket lives it runs the sweep and grant and, while the seat is held, samples load and memory.
export async function keep({ id, dir = simSeatsDir(), sampleMs = envMs('MONO_SIM_SEATS_SAMPLE_MS', SAMPLE_MS) }) {
  const me = { pid: process.pid, procStart: processStartEpoch(process.pid) };
  for (;;) {
    let done;
    if (!fs.existsSync(dir)) return;
    try {
      done = transact(dir, state => {
        const ticket = state.tickets[id];
        if (!ticket || isTerminal(ticket)) return true;
        if (ticket.keeper && ticket.keeper.pid !== me.pid && sessionAlive(ticket.keeper)) return true;
        ticket.keeper = me;
        if (HOLDING.has(ticket.status)) { sample(ticket); ticket.sampledAt = new Date().toISOString(); }
        return false;
      });
    } catch (error) {
      // A transient failure (a busy lock, a full disk) is retried; the keeper ends only with its ticket or directory.
      process.stderr.write(`sim-seats keeper ${id}: ${error.message}\n`);
      done = false;
    }
    if (done) return;
    await new Promise(resolve => setTimeout(resolve, sampleMs));
  }
}

// mark --stand starting|ready, mark --check started|ended.
export function mark(input, { dir = simSeatsDir(), now } = {}) {
  requireDir(dir);
  need(typeof input.ticket === 'string', '--ticket required');
  return transact(dir, (state, { at, emit }) => {
    const ticket = ticketOf(state, input.ticket);
    if (input.stand === 'starting') {
      need(typeof input.attempt === 'string' && input.attempt.trim(), 'mark --stand starting: --attempt <id> required');
      if (STARTED.has(ticket.status)) return { code: EXIT.alreadyStarted, ticket: view(ticket) };
      need(ticket.status === 'granted', `ticket ${ticket.id} is ${ticket.status}, not granted`, EXIT.error);
      Object.assign(ticket, { status: 'starting', attempt: input.attempt, startingAt: at });
      sample(ticket);
      emit('stand-starting', ticket, { attempt: input.attempt });
      return { code: EXIT.ok, ticket: view(ticket) };
    }
    if (input.stand === 'ready') {
      need(typeof input.udid === 'string' && input.udid.trim(), 'mark --stand ready: --udid required');
      const run = input.run ?? null;
      if (ticket.status === 'ready' && ticket.udid === input.udid && ticket.run === run) return { code: EXIT.ok, ticket: view(ticket) };
      need(ticket.status === 'starting', `ticket ${ticket.id} is ${ticket.status}, not starting`, EXIT.error);
      Object.assign(ticket, { status: 'ready', udid: input.udid, run, readyAt: at });
      emit('stand-ready', ticket, { udid: input.udid, run, attempt: ticket.attempt });
      return { code: EXIT.ok, ticket: view(ticket) };
    }
    if (['started', 'ended'].includes(input.check)) {
      need(typeof input.evidence === 'string' && input.evidence.trim(), 'mark --check: --evidence <record> required');
      // A check interval is one evidence record: started once, then ended once; repeats change nothing.
      const record = ticket.checks.find(check => check.evidence === input.evidence);
      if (record && record.udid === input.udid && (input.check === 'started' || record.endedAt)) return { code: EXIT.ok, ticket: view(ticket) };
      need(ticket.status === 'ready', `ticket ${ticket.id} is ${ticket.status}, not ready`, EXIT.error);
      need(input.udid === ticket.udid, `mark --check: --udid must be the ticket's simulator ${ticket.udid}`, EXIT.error);
      if (input.check === 'started') { if (record) return { code: EXIT.ok, ticket: view(ticket) }; ticket.checks.push({ evidence: input.evidence, udid: input.udid, startedAt: at, endedAt: null }); }
      else {
        need(record, `mark --check ended: no check started with evidence ${input.evidence}`, EXIT.error);
        if (record.endedAt) return { code: EXIT.ok, ticket: view(ticket) };
        record.endedAt = at;
      }
      emit(`check-${input.check}`, ticket, { udid: input.udid, evidence: input.evidence });
      return { code: EXIT.ok, ticket: view(ticket) };
    }
    throw new SeatError('mark needs --stand starting|ready or --check started|ended');
  }, { now });
}

// The stop evidence (S12, U3): a JSON file naming the ticket; returns null when it confirms the stop, else why not.
const CHECKS = { run: ['runFinished', 'resourcesGone'], noRun: ['groupStopped', 'portSilent', 'simulatorGone'], notLaunched: ['noRunForAttempt', 'portFree'] };
export function stopProblem(ticket, evidence) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return 'evidence must be a JSON object';
  if (evidence.ticket !== ticket.id) return `evidence names ticket ${evidence.ticket}, not ${ticket.id}`;
  const missing = names => names.filter(name => evidence.checks?.[name] !== true);
  const lacking = names => { const gone = missing(names); return gone.length ? `evidence lacks confirmed checks: ${gone.join(', ')}` : null; };
  if (!ticket.readyAt) {
    if (evidence.attempt !== ticket.attempt) return `evidence must name the start attempt ${ticket.attempt}`;
    // (a) the launch will not happen and left nothing; (b) this run was found and its cleanup confirmed.
    if (evidence.run === null || evidence.run === undefined) return lacking(CHECKS.notLaunched);
    if (typeof evidence.run !== 'string' || !evidence.run.trim()) return 'evidence run must be a run id or null';
    return lacking(CHECKS.run);
  }
  if (evidence.udid !== ticket.udid) return `evidence names simulator ${evidence.udid}, not ${ticket.udid}`;
  if (ticket.run) return evidence.run !== ticket.run ? `evidence names run ${evidence.run}, not ${ticket.run}` : lacking(CHECKS.run);
  // The stand reported no run id: the run found afterwards and stopped by the recipe, or (one product seat only) the
  // stopped group, the silent port and the gone simulator.
  if (typeof evidence.run === 'string' && evidence.run.trim()) return lacking(CHECKS.run);
  if (evidence.run !== null) return 'evidence run must be the found run id or null';
  if (ticket.seats !== 1) return 'a product with several seats needs the run id to confirm the stop';
  return lacking(CHECKS.noRun);
}
export function stopped(input, { dir = simSeatsDir(), now } = {}) {
  requireDir(dir);
  need(typeof input.ticket === 'string', '--ticket required');
  need(typeof input.evidence === 'string' && input.evidence.trim(), 'stopped: --evidence <file> required');
  let evidence = null, unreadable = null;
  try { evidence = JSON.parse(fs.readFileSync(input.evidence, 'utf8')); } catch (error) { unreadable = `evidence unreadable: ${error.code ?? error.message}`; }
  return transact(dir, (state, { at, emit }) => {
    const ticket = ticketOf(state, input.ticket);
    if (ticket.status === 'stopped') return { code: EXIT.ok, ticket: view(ticket) };
    need(['starting', 'ready', 'awaiting-stop'].includes(ticket.status), `ticket ${ticket.id} is ${ticket.status}: before stand starting use end`, EXIT.error);
    const problem = unreadable ?? stopProblem(ticket, evidence);
    if (problem) { awaitStop(ticket, at, problem); return { code: EXIT.notConfirmed, ticket: view(ticket), problem }; }
    sample(ticket);
    const stage = ticket.status === 'awaiting-stop' ? ticket.stage : ticket.status;
    Object.assign(ticket, { status: 'stopped', stage, closedAt: at, awaitingStop: null, evidence: input.evidence });
    emit('stand-stopped', ticket, { evidence: input.evidence, run: evidence.run ?? ticket.run, attempt: ticket.attempt, udid: ticket.udid, checks: evidence.checks, peakLoad: ticket.peakLoad, minFreeMem: ticket.minFreeMem });
    return { code: EXIT.ok, ticket: view(ticket) };
  }, { now });
}
// end: before stand starting the ticket is cancelled and its seat returns; after it only `stopped` returns the seat.
export function end(input, { dir = simSeatsDir(), now } = {}) {
  requireDir(dir);
  need(typeof input.ticket === 'string', '--ticket required');
  return transact(dir, (state, { at, emit }) => {
    const ticket = ticketOf(state, input.ticket);
    if (['waiting', 'granted'].includes(ticket.status)) { close(ticket, 'cancelled', at, emit, { reason: 'end' }); return { code: EXIT.ok, ticket: view(ticket) }; }
    if (isTerminal(ticket)) return { code: EXIT.ok, ticket: view(ticket) };
    awaitStop(ticket, at, 'end after stand starting: confirm the stop of this run with stopped');
    return { code: EXIT.notConfirmed, ticket: view(ticket), problem: 'end after stand starting does not return the seat' };
  }, { now });
}
export function verdict(input, { dir = simSeatsDir(), now } = {}) {
  requireDir(dir);
  need(typeof input.ticket === 'string', '--ticket required');
  need(OUTCOMES.includes(input.outcome), `--outcome must be ${OUTCOMES.join(', ')}`);
  return transact(dir, (state, { at, emit }) => {
    const ticket = ticketOf(state, input.ticket);
    need(ticket.grantedAt, `ticket ${ticket.id} was never granted`, EXIT.error);
    ticket.verdicts.push({ outcome: input.outcome, at });
    emit('verdict', ticket, { outcome: input.outcome });
    return { code: EXIT.ok, ticket: view(ticket) };
  }, { now });
}
export function show(input, { dir = simSeatsDir() } = {}) {
  requireDir(dir);
  return transact(dir, state => ({ code: EXIT.ok, ticket: view(ticketOf(state, input.ticket)) }));
}
// The journal's events, each once (a line cut short by a crash is skipped; a revision's event is kept once).
export const readJournal = (dir = simSeatsDir()) => {
  let text;
  try { text = fs.readFileSync(journalFile(dir), 'utf8'); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const seen = new Set();
  return parseLines(text).filter(event => { const id = `${event.rev}:${event.n}`; if (seen.has(id)) return false; seen.add(id); return true; });
};

const USAGE = `Usage:
  sim-seats.mjs hold --product <slug> [--product-name <name>] [--seats <n>] --kind screen-check|qa-pass|pinned|stand
                     [--issue <KEY>] [--head <sha>] [--attempt <n>] [--collection <id>] [--scope task|project]
                     [--expectations <digest>] [--trial <id>] [--label <text>] [--launch <id>] [--continuation <n>]
                     [--root <dir>] [--repo <dir>] [--session <pid>]
  sim-seats.mjs mark --ticket <id> --stand starting --attempt <id>
  sim-seats.mjs mark --ticket <id> --stand ready --udid <udid> [--run <id>]
  sim-seats.mjs mark --ticket <id> --check started|ended --udid <udid> --evidence <record>
  sim-seats.mjs stopped --ticket <id> --evidence <file>
  sim-seats.mjs end --ticket <id>
  sim-seats.mjs verdict --ticket <id> --outcome passed|failed|paused|stand-failure
  sim-seats.mjs show --ticket <id>`;
const NUMBERS = new Set(['seats', 'continuation', 'session']);
function parse(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    need(/^--[a-z-]+$/u.test(flag ?? '') && argv[i + 1] !== undefined, `bad argument ${flag}\n${USAGE}`);
    const name = flag.slice(2).replace(/-([a-z])/gu, (_, c) => c.toUpperCase());
    args[name] = NUMBERS.has(name) ? Number(argv[i + 1]) : argv[i + 1];
  }
  return args;
}
const LABELS = { [EXIT.ok]: 'ok', [EXIT.alreadyGranted]: 'already-granted', [EXIT.alreadyStarted]: 'already-started', [EXIT.abandoned]: 'abandoned', [EXIT.closed]: 'closed', [EXIT.notConfirmed]: 'awaiting-stop' };
function line(command, { code, ticket, problem }) {
  const head = code === EXIT.ok ? (command === 'hold' ? 'granted' : command) : LABELS[code];
  const parts = [head, `ticket=${ticket.id}`, `status=${ticket.status}`, `product=${ticket.product}`];
  if (ticket.issue) parts.push(`issue=${ticket.issue}`);
  if (problem) parts.push(`reason=${JSON.stringify(problem)}`);
  return parts.join(' ');
}
async function main(argv) {
  const [command, ...rest] = argv;
  const args = parse(rest);
  const dir = simSeatsDir();
  if (command === 'keep') return keep({ id: args.ticket, dir });
  let result;
  if (command === 'hold') result = await hold({ ...args, seats: args.seats ?? 1, attempt: args.attempt === undefined ? undefined : Number(args.attempt) }, { dir });
  else if (command === 'mark') result = mark(args, { dir });
  else if (command === 'stopped') result = stopped(args, { dir });
  else if (command === 'end') result = end(args, { dir });
  else if (command === 'verdict') result = verdict(args, { dir });
  else if (command === 'show') { result = show(args, { dir }); process.stdout.write(JSON.stringify(result.ticket, null, 2) + '\n'); return; }
  else throw new SeatError(USAGE);
  process.stdout.write(line(command, result) + '\n');
  process.exitCode = result.code;
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF)) {
  main(process.argv.slice(2)).catch(error => { process.stderr.write(`sim-seats: ${error.message}\n`); process.exitCode = error.exitCode ?? EXIT.error; });
}

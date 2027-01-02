#!/usr/bin/env node
// MONO-526: the machine's queue of simulator seats. A check on a simulator (screen check, QA pass, pinned version or
// another stand launch) holds a seat while its stand lives. A seat is granted when both the product's seats and the
// machine's seats have room; waiters are served by request time. Before `stand starting` a ticket is cancelled by
// `end` or by the death of its orchestrator session; after it only a confirmed stop of this run (`stopped` with
// evidence) returns the seat. The queue and its journal live in one SQLite database (sim-seats/seats.db, WAL): every
// transition is one BEGIN IMMEDIATE transaction that updates the tickets and inserts its journal rows together, and
// the database lock is released by the system when its process dies. Unlike host slots there is no "no directory, no
// limit" mode: a directory that cannot be created or written is an error and no seat is granted.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonical, MissingGitError, processStartEpoch, requireWorkingGit } from './runtime.mjs';
function screenDesignDigest(root, issue) {
  const snapshot = path.join(root, 'qa', issue, 'design-snapshot');
  const manifest = path.join(snapshot, 'design.json'), images = path.join(snapshot, 'design');
  if (!fs.existsSync(manifest) && !fs.existsSync(images)) return null;
  const hash = crypto.createHash('sha256');
  hash.update(fs.existsSync(manifest) ? fs.readFileSync(manifest) : 'no design.json').update('\0');
  for (const name of fs.existsSync(images) ? fs.readdirSync(images).sort() : [])
    hash.update(name).update('\0').update(fs.readFileSync(path.join(images, name))).update('\0');
  return hash.digest('hex');
}
import { productId, readConfigFile, readSettings, withQaChoices, choicesBeside } from './settings.mjs';
import { qaRecipeMode } from './qa-recipe.mjs';
import { monoHome } from './mono-home.mjs';

// node:sqlite is experimental on older Node releases: only its ExperimentalWarning is silenced, while it loads.
const { DatabaseSync } = await (async () => {
  const emit = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
    if (type === 'ExperimentalWarning' && /SQLite/iu.test(String(warning?.message ?? warning))) return;
    return emit.call(process, warning, ...rest);
  };
  try { return await import('node:sqlite'); } finally { process.emitWarning = emit; }
})();

export const KINDS = ['screen-check', 'qa-pass', 'pinned', 'stand'];
export const OUTCOMES = ['passed', 'failed', 'paused', 'stand-failure'];
// Exit codes: callers (the host rule) branch on them.
export const EXIT = { ok: 0, error: 1, usage: 2, alreadyGranted: 3, alreadyStarted: 4, abandoned: 5, closed: 6, notConfirmed: 7 };
export const SAMPLE_MS = 30000;
export const POLL_MS = 2000;
const BUSY_MS = 60000;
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
  return path.join(env.MONO_WORKFLOW_STATE_ROOT || monoHome(), 'sim-seats');
}
export const databaseFile = dir => path.join(dir, 'seats.db');
const envMs = (name, fallback) => { const value = Number(process.env[name]); return Number.isSafeInteger(value) && value > 0 ? value : fallback; };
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
  if (input.kind === 'screen-check') return { ...base, issue: input.issue, attempt: input.attempt, head: input.head, collection: input.collection, design: input.design ?? null };
  if (input.kind === 'qa-pass') return { ...base, issue: input.issue, head: input.head, scope: input.scope };
  if (input.kind === 'pinned') return { ...base, head: input.head, expectations: input.expectations, trial: input.trial ?? null };
  return { ...base, issue: input.issue ?? null, label: input.label ?? null, launch: input.launch };
}
export const ticketId = key => `s-${crypto.createHash('sha256').update(canonical(key)).digest('hex').slice(0, 16)}`;

export function validateRequest(input) {
  need(/^[a-z0-9][a-z0-9-]*$/u.test(input.product ?? ''), '--product must be a dispatch product slug');
  need(Number.isSafeInteger(input.seats) && input.seats >= 1, '--seats must be an integer >= 1');
  need(KINDS.includes(input.kind), `--kind must be ${KINDS.join(', ')}`);
  need(input.continuation === 'auto' || (Number.isSafeInteger(input.continuation ?? 0) && (input.continuation ?? 0) >= 0), '--continuation must be auto or an integer >= 0');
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
    need(input.expectations === undefined || (typeof input.expectations === 'string' && input.expectations.trim()), 'qa-pass: --expectations must be non-empty when passed');
    need(input.root === undefined || (typeof input.root === 'string' && path.isAbsolute(input.root)), 'qa-pass: --root must be absolute when passed');
  } else {
    need(typeof input.expectations === 'string' && input.expectations.trim(), 'pinned: --expectations <digest> required');
    need(typeof input.repo === 'string' && path.isAbsolute(input.repo), 'pinned: absolute --repo required');
  }
}

// MONO-528 (U1, S4): `hold --config <file>` takes the product from the product's main settings file, read once and
// as dispatch and the QA host read it (no choices overlay): the product id and name (productId, projectName), the
// recipe and its mode, and the seats through the settings reader (`qa.seats`, absent = the pack's 1). Only a mobile
// recipe (config block or registry record) takes a seat; web, terminal and no recipe are refused.
export function configRequest(file) {
  let raw, settings;
  try { raw = readConfigFile(file); } catch (error) { throw new SeatError(`--config ${file} unreadable: ${error.code ?? error.message}`); }
  need(raw !== null && typeof raw === 'object' && !Array.isArray(raw), `--config ${file} must hold a settings object`);
  let mode;
  // MONO-532 (U9): the recipe may be one the pack wrote into the choices file; the seats stay the main file's.
  try { settings = readSettings({ config: raw, overlay: false }); mode = qaRecipeMode(withQaChoices(raw, choicesBeside(file))); }
  catch (error) { throw new SeatError(`--config ${file}: ${error.message}`); }
  need(mode === 'mobile', `--config ${file}: ${mode ? `qa.mode ${mode} takes no simulator seat` : 'no QA recipe with a mode'}; only mobile checks wait in this queue`);
  const product = productId(raw);
  need(product, `--config ${file}: no product id (orchestration.dispatch.product or projectName)`);
  return { product, productName: typeof raw.projectName === 'string' && raw.projectName.trim() ? raw.projectName.trim() : product, seats: settings.effective.qa.seats };
}

// The digest of the task's approved design snapshot (qa/<KEY>/design-snapshot/):
// a mockup refreshed on the same head is a new screen check.
const approvedDesign = (root, issue) => screenDesignDigest(root, issue);
// Freshness before a grant: approved design snapshot for a screen check, commit existence for a pinned version;
// qa-pass and stand releases are governed by session liveness and stop confirmation.
export function staleReason(ticket) {
  try {
    if (ticket.kind === 'screen-check') {
      if (ticket.key.design && approvedDesign(ticket.root, ticket.issue) !== ticket.key.design) return 'the approved design changed';
    } else if (ticket.kind === 'pinned') {
      execFileSync(requireWorkingGit(), ['-C', ticket.repo, 'cat-file', '-e', `${ticket.key.head}^{commit}`], { stdio: 'ignore' });
    }
  } catch (error) {
    if (error instanceof MissingGitError) throw error;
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
  // An exited process its parent has not reaped yet (state Z) is not a session.
  try { if (/^Z/u.test(execFileSync('ps', ['-o', 'stat=', '-p', String(session.pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim())) return false; } catch {}
  return true;
}

// The directory lock: exclusive create; a lock whose holder died is moved to a tombstone. The critical section is
// synchronous and never nested, so this process never sees its own lock.
// The database: tickets (one JSON body per ticket), keys (a key's current ticket), meta (seq, rev) and journal (rev, n,
// one event per row). Opened per call; never creates the directory.
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS keys (base TEXT PRIMARY KEY, id TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS trials (id TEXT PRIMARY KEY, body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS journal (rev INTEGER NOT NULL, n INTEGER NOT NULL, at TEXT NOT NULL, event TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (rev, n));`;
function openDatabase(dir) {
  let db;
  try {
    db = new DatabaseSync(databaseFile(dir));
    db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
    // Switching to WAL does not wait on the busy handler: a first open racing another one retries. WAL then persists.
    for (const deadline = Date.now() + BUSY_MS; ;) {
      try {
        const mode = db.prepare('PRAGMA journal_mode').get().journal_mode === 'wal' ? 'wal' : db.prepare('PRAGMA journal_mode = WAL').get().journal_mode;
        if (mode !== 'wal') throw new Error(`journal mode ${mode}, WAL required`);
        break;
      }
      catch (error) { if (!/locked|busy/iu.test(error.message) || Date.now() > deadline) throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }
    }
    db.exec('PRAGMA synchronous = FULL');
    db.exec(SCHEMA);
    return db;
  } catch (error) {
    try { db?.close(); } catch {}
    throw new SeatError(`sim seats database ${databaseFile(dir)} cannot be opened or written (${error.message}); no seat is granted`);
  }
}
function readState(db) {
  const meta = Object.fromEntries(db.prepare('SELECT k, v FROM meta').all().map(row => [row.k, row.v]));
  const tickets = Object.fromEntries(db.prepare('SELECT id, body FROM tickets').all().map(row => [row.id, JSON.parse(row.body)]));
  const keys = Object.fromEntries(db.prepare('SELECT base, id FROM keys').all().map(row => [row.base, row.id]));
  const trials = Object.fromEntries(db.prepare('SELECT id, body FROM trials').all().map(row => [row.id, JSON.parse(row.body)]));
  return { seq: meta.seq ?? 0, rev: meta.rev ?? 0, keys, tickets, trials };
}
// Test hook: runs inside the transaction, after its writes and before COMMIT.
export const txHooks = { beforeCommit: null };
function writeState(db, state, before, events) {
  const rev = state.rev + 1;
  const putTicket = db.prepare('INSERT INTO tickets (id, body) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET body = excluded.body');
  for (const [id, ticket] of Object.entries(state.tickets)) { const body = JSON.stringify(ticket); if (before.tickets[id] !== body) putTicket.run(id, body); }
  const putKey = db.prepare('INSERT INTO keys (base, id) VALUES (?, ?) ON CONFLICT (base) DO UPDATE SET id = excluded.id');
  for (const [base, id] of Object.entries(state.keys)) if (before.keys[base] !== id) putKey.run(base, id);
  const putTrial = db.prepare('INSERT INTO trials (id, body) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET body = excluded.body');
  for (const [id, trial] of Object.entries(state.trials)) { const body = JSON.stringify(trial); if (before.trials[id] !== body) putTrial.run(id, body); }
  const putMeta = db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v');
  putMeta.run('seq', state.seq); putMeta.run('rev', rev);
  const putEvent = db.prepare('INSERT INTO journal (rev, n, at, event, body) VALUES (?, ?, ?, ?, ?)');
  events.forEach((event, n) => putEvent.run(rev, n, event.at, event.event, JSON.stringify({ rev, n, ...event })));
  state.rev = rev;
}
function requireDir(dir) {
  let stat;
  try { stat = fs.statSync(dir); } catch (error) { throw new SeatError(`sim seats directory ${dir} unavailable (${error.code}); hold creates it`); }
  need(stat.isDirectory(), `sim seats directory ${dir} is not a directory`, EXIT.error);
  try { fs.accessSync(dir, fs.constants.W_OK); } catch (error) { throw new SeatError(`sim seats directory ${dir} cannot be written (${error.code}); no seat is granted`); }
}
function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.accessSync(dir, fs.constants.W_OK); }
  catch (error) { throw new SeatError(`sim seats directory ${dir} cannot be created or written (${error.code ?? error.message}); no seat is granted`); }
}

// One transaction: BEGIN IMMEDIATE, read, sweep dead sessions, the change, grant, write tickets and journal rows,
// COMMIT. Returns the change's result.
function transact(dir, change, { now = () => new Date() } = {}) {
  requireDir(dir);
  const db = openDatabase(dir);
  try {
    db.exec('BEGIN IMMEDIATE');
    let result;
    try { result = step(db, dir, change, now); txHooks.beforeCommit?.(); db.exec('COMMIT'); }
    catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
    return result;
  } finally { db.close(); }
}
function step(db, dir, change, now) {
  {
    const state = readState(db);
    const bodies = records => Object.fromEntries(Object.entries(records).map(([id, record]) => [id, JSON.stringify(record)]));
    const before = { tickets: bodies(state.tickets), keys: { ...state.keys }, trials: bodies(state.trials) };
    const snapshot = JSON.stringify(state), events = [];
    const at = now().toISOString();
    const emit = (event, ticket, extra = {}) => events.push({ at, event, ticket: ticket.id, product: ticket.product, issue: ticket.issue ?? null, kind: ticket.kind, continuation: ticket.key.continuation, ...extra });
    const note = (event, extra) => events.push({ at, event, ...extra });
    const tickets = () => Object.values(state.tickets);
    const sweep = statuses => { for (const ticket of tickets()) {
      if (!statuses.has(ticket.status) || sessionAlive(ticket.session)) continue;
      if (['waiting', 'granted'].includes(ticket.status)) close(ticket, 'cancelled', at, emit, { reason: 'session ended before stand starting' });
      else if (ticket.status !== 'awaiting-stop') awaitStop(ticket, at, 'session ended after stand starting');
    } };
    sweep(LIVE);
    // A trial whose process died or whose deadline passed ends here, in the same transaction as the next grant.
    // A trial ends at the first decision that finds its process gone or its deadline passed; the end carries that time.
    const endTrials = (when, alive = trial => ownerAlive(trial.owner)) => {
      for (const trial of Object.values(state.trials)) if (trial.status === 'active' && !(Date.parse(when) < Date.parse(trial.until) && alive(trial)))
        finishTrial(trial, Date.parse(when) >= Date.parse(trial.until) ? 'deadline' : 'process-ended', when, note);
    };
    endTrials(at);
    const result = change(state, { at, emit, note });
    // Tickets this change filed or reopened are checked too: a waiter is granted only with a live session.
    sweep(new Set(['waiting']));
    // Freshness first (it may run git), then the machine's limit on a fresh clock: a live trial's seats, else
    // machine.json. Computed in every transaction, never stored, so a trial past its deadline never grants.
    const stale = new Map();
    for (const ticket of tickets()) if (ticket.status === 'waiting') { const reason = staleReason(ticket); if (reason) stale.set(ticket.id, reason); }
    // The slow probes (machine.json, the owner's process) come first; the clock is read last, right at the decision.
    const machine = machineSeats(dir);
    const owners = new Map(Object.values(state.trials).filter(trial => trial.status === 'active').map(trial => [trial.id, ownerAlive(trial.owner)]));
    endTrials(new Date(Math.max(Date.parse(at), now().getTime())).toISOString(), trial => owners.get(trial.id));
    const trial = Object.values(state.trials).find(record => record.status === 'active') ?? null;
    const seats = trial ? trial.seats : machine;
    const { granted, abandoned } = grant(tickets(), seats, ticket => !stale.has(ticket.id));
    for (const id of abandoned) close(state.tickets[id], 'abandoned', at, emit, { reason: stale.get(id) });
    for (const id of granted) {
      const ticket = state.tickets[id];
      Object.assign(ticket, { status: 'granted', grantedAt: at });
      emit('granted', ticket, { requestedAt: ticket.requestedAt, waitMs: Date.parse(at) - Date.parse(ticket.requestedAt), seats: { product: productLimit(tickets(), ticket.product), machine: seats }, trial: trial?.id ?? null });
    }
    // Old closed tickets shrink to their key and outcome but stay, so the same key never starts a stand again.
    for (const [id, ticket] of Object.entries(state.tickets)) if (!ticket.compacted && ticket.closedAt && Date.parse(at) - Date.parse(ticket.closedAt) > KEEP_CLOSED_MS) {
      const { generation, key, seq, product, productName, seats, kind, issue, label, status, requestedAt, grantedAt, closedAt, verdicts } = ticket;
      state.tickets[id] = { id, generation, key, seq, product, productName, seats, kind, issue, label, status, requestedAt, grantedAt, closedAt, verdicts, compacted: true, session: null, checks: [] };
    }
    // Tickets, keys and journal rows of this transition commit together or not at all.
    if (JSON.stringify(state) !== snapshot || events.length) writeState(db, state, before, events);
    if (typeof result === 'function') return result(state, { seats, machine, trial });
    // A returned ticket shows its state after this transaction's grant.
    if (result?.ticket?.id && state.tickets[result.ticket.id]) result.ticket = view(state.tickets[result.ticket.id]);
    return result;
  }
}
function close(ticket, status, at, emit, extra) {
  Object.assign(ticket, { status, closedAt: at, awaitingStop: null });
  if (status === 'cancelled' || status === 'abandoned') emit(status, ticket, extra);
}
function awaitStop(ticket, at, reason) {
  ticket.stage ??= ticket.status;
  Object.assign(ticket, { status: 'awaiting-stop', awaitingStop: { since: ticket.awaitingStop?.since ?? at, reason } });
}
// A trial holds its seats while its process lives and its deadline has not passed (U8); nothing has to undo it.
// The owner is checked strictly: a pid reused by this very process (a later hold, keeper or trial) is not the owner.
const ownStart = processStartEpoch(process.pid);
// The start time must be known and match: an unreadable one fails closed (machine.json applies).
const ownerAlive = owner => {
  if (!Number.isFinite(owner?.procStart)) return false;
  if (owner.pid === process.pid) return owner.procStart === ownStart;
  return sessionAlive(owner) && processStartEpoch(owner.pid) === owner.procStart;
};
function finishTrial(trial, reason, at, note) {
  Object.assign(trial, { status: 'ended', endedAt: at, reason });
  note('trial-ended', { at, trial: trial.id, seats: trial.seats, reason });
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
// MONO-528 (U5, U7): `continuation: 'auto'` lets the queue number the continuation of an event: the event's ticket with
// the highest continuation (its key without the continuation, the current generation), or the next number once that
// ticket stopped without a final verdict (`passed` or `failed`): a pause, a stand failure or a session that died
// before its verdict. A repeated event, before or after the pause, so maps to one ticket, and a check with a final
// verdict is never filed again.
const FINAL = new Set(['passed', 'failed']);
// A screen-check key saved before MONO-528 has no `design`, and a qa-pass key saved before MONO-1507 carried
// `expectations`: normalize both forms so repeated deliveries map to the same ticket.
const withoutDesign = key => { const { design, ...rest } = key; return rest; };
const withoutExpectations = key => { const { expectations, ...rest } = key; return rest; };
const legacyKey = key => key.kind === 'screen-check' && Object.hasOwn(key, 'design') ? withoutDesign(key) : null;
const normalizeTicketKey = key => key?.kind === 'qa-pass' ? withoutExpectations(key) : key;
// The current ticket of a key, else a live or finished ticket saved under an earlier key form.
function ticketOfKey(state, key) {
  const base = ticketId(key), ticket = state.tickets[state.keys?.[base] ?? base];
  if (ticket) return ticket;
  const legacy = legacyKey(key);
  if (legacy) {
    const old = state.tickets[state.keys?.[ticketId(legacy)] ?? ticketId(legacy)];
    if (old && !['cancelled', 'abandoned'].includes(old.status)) return old;
  }
  if (key.kind === 'qa-pass') {
    const target = canonical(key);
    let found = null;
    for (const candidate of Object.values(state.tickets)) {
      if (candidate.key?.kind !== 'qa-pass' || !Object.hasOwn(candidate.key, 'expectations')) continue;
      if (['cancelled', 'abandoned'].includes(candidate.status)) continue;
      if (canonical(withoutExpectations(candidate.key)) !== target) continue;
      if (!found || (candidate.seq ?? 0) > (found.seq ?? 0)) found = candidate;
    }
    return found ?? undefined;
  }
  return undefined;
}
export function nextContinuation(state, input) {
  const eventKey = ticketKey({ ...input, continuation: 0 });
  const event = canonical({ ...eventKey, continuation: null }), legacy = legacyKey(eventKey);
  const earlier = legacy && canonical({ ...legacy, continuation: null });
  let best = -1;
  for (const ticket of Object.values(state.tickets)) {
    const normalized = normalizeTicketKey(ticket.key);
    const form = normalized && canonical({ ...normalized, continuation: null });
    if (form && (form === event || (earlier && !Object.hasOwn(ticket.key, 'design') && form === earlier))) best = Math.max(best, ticket.key.continuation ?? 0);
  }
  if (best < 0) return 0;
  const latest = ticketOfKey(state, ticketKey({ ...input, continuation: best }));
  return latest?.status === 'stopped' && !latest.verdicts.some(entry => FINAL.has(entry.outcome)) ? best + 1 : best;
}
export function request(input, { dir = simSeatsDir(), now, session } = {}) {
  validateRequest(input);
  ensureDir(dir);
  // A screen check is bound to the task's approved design snapshot (qa/<KEY>/design-snapshot/) when present.
  if (input.kind === 'screen-check' && input.design === undefined) input = { ...input, design: approvedDesign(input.root, input.issue) };
  const recorded = session ?? findSession(input.session);
  return transact(dir, (state, { at, emit }) => {
    state.keys ??= {};
    if (input.continuation === 'auto') input = { ...input, continuation: nextContinuation(state, input) };
    const key = ticketKey(input), base = ticketId(key);
    let id = state.keys[base] ?? base, ticket = state.tickets[id];
    // A repeated event whose ticket was saved under the earlier key form reuses it: no second stand.
    if (!ticket) { const old = ticketOfKey(state, key); if (old) return current => view(current.tickets[old.id]); }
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
const sameSession = (a, b) => a?.pid === b?.pid && (a?.procStart ?? null) === (b?.procStart ?? null);
function announce(dir, id, seq, session, now) {
  return transact(dir, state => {
    const ticket = ticketOf(state, id);
    if (ticket.seq !== seq) return { code: EXIT.closed, ticket: view(ticket) };
    if (ticket.status === 'granted' && !ticket.announced) {
      if (!sessionAlive(session)) return { code: EXIT.closed, ticket: view(ticket), problem: 'the announcing session ended' };
      Object.assign(ticket, { announced: true, session }); return { code: EXIT.ok, ticket: view(ticket) };
    }
    // The same session asking again before the stand starts gets the grant again (its first hold may have died before
    // printing it); `mark --stand starting` stays the one launch gate. Any other caller is told it is already granted.
    if (ticket.status === 'granted' && sameSession(ticket.session, session)) return { code: EXIT.ok, ticket: view(ticket) };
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
    // A repeated verdict (same --id, or the same outcome without one) changes nothing.
    const key = input.id ? `id:${input.id}` : `outcome:${input.outcome}`;
    if (ticket.verdicts.some(entry => (entry.key ?? `outcome:${entry.outcome}`) === key)) return { code: EXIT.ok, ticket: view(ticket) };
    ticket.verdicts.push({ outcome: input.outcome, key, at });
    emit('verdict', ticket, { outcome: input.outcome, ...(input.id ? { id: input.id } : {}) });
    return { code: EXIT.ok, ticket: view(ticket) };
  }, { now });
}
export function show(input, { dir = simSeatsDir() } = {}) {
  requireDir(dir);
  return transact(dir, state => ({ code: EXIT.ok, ticket: view(ticketOf(state, input.ticket)) }));
}
// The journal's events in (rev, n) order; an absent database has none.
export function readJournal(dir = simSeatsDir()) {
  if (!fs.existsSync(databaseFile(dir))) return [];
  const db = openDatabase(dir);
  try { return db.prepare('SELECT body FROM journal ORDER BY rev, n').all().map(row => JSON.parse(row.body)); } finally { db.close(); }
}
// All tickets as stored (read only).
export function listTickets(dir = simSeatsDir()) {
  if (!fs.existsSync(databaseFile(dir))) return [];
  const db = openDatabase(dir);
  try { return db.prepare('SELECT body FROM tickets').all().map(row => JSON.parse(row.body)); } finally { db.close(); }
}

// The trial of seats (U8, S11): a temporary machine limit while the trial process lives and until its deadline.
// machine.json is never written; the process ending in any way (deadline, signal, kill) leaves machine.json in force.
export function parseUntil(text, now) {
  const relative = /^\+(\d+)(s|m|h)$/u.exec(text ?? '');
  const at = relative ? now.getTime() + Number(relative[1]) * { s: 1e3, m: 6e4, h: 36e5 }[relative[2]]
    : /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)$/u.test(text ?? '') ? Date.parse(text) : NaN;
  need(Number.isFinite(at) && at > now.getTime(), '--until must be a future time: ISO 8601 with a zone, or +<n>s|m|h');
  return new Date(at).toISOString();
}
export function startTrial(input, { dir = simSeatsDir(), now, owner } = {}) {
  need(Number.isSafeInteger(input.seats) && input.seats >= 1, '--seats must be an integer >= 1');
  const until = parseUntil(input.until, (now ?? (() => new Date()))());
  ensureDir(dir);
  const me = owner ?? { pid: process.pid, procStart: processStartEpoch(process.pid) };
  need(Number.isFinite(me.procStart), 'the trial process start time cannot be read; no trial', EXIT.error);
  return transact(dir, (state, { at, note }) => {
    // Ended trials were swept before this change: an active one is live.
    const running = Object.values(state.trials).find(trial => trial.status === 'active');
    if (running) throw new SeatError(`trial ${running.id} is running until ${running.until}; one trial at a time`);
    need(Date.parse(until) > Date.parse(at), '--until passed before the trial could start');
    const id = `tr-${at.replace(/[-:]/gu, '').replace(/\.\d+Z$/u, 'Z')}-${crypto.randomBytes(3).toString('hex')}`;
    const machine = machineSeats(dir);
    state.trials[id] = { id, seats: input.seats, until, owner: me, status: 'active', startedAt: at, endedAt: null, reason: null, machineSeats: machine };
    note('trial-started', { trial: id, seats: input.seats, until, machineSeats: machine });
    // Checked again at the grant decision of this transaction: a start that is already over is no start.
    return current => {
      const trial = current.trials[id];
      if (trial.status !== 'active') throw new SeatError(trial.reason === 'deadline' ? '--until passed before the trial could start' : 'the trial process is not running (pid or start time do not match); no trial');
      return { ...current.trials[id] };
    };
  }, { now });
}
export function endTrial(input, { dir = simSeatsDir(), now } = {}) {
  requireDir(dir);
  return transact(dir, (state, { at, note }) => {
    const trial = state.trials[input.trial];
    if (!trial) throw new SeatError(`unknown trial ${input.trial}`);
    if (trial.status === 'active') finishTrial(trial, input.reason, at, note);
    return current => ({ ...current.trials[input.trial] });
  }, { now });
}
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
async function runTrial(input, dir) {
  // Signals are taken before the id is printed, so a caller may interrupt as soon as it reads the id.
  let interrupted = false, wake = null;
  const onSignal = () => { interrupted = true; wake?.('interrupted'); };
  for (const signal of SIGNALS) process.on(signal, onSignal);
  const trial = startTrial(input, { dir });
  process.stdout.write(`trial=${trial.id} seats=${trial.seats} until=${trial.until} machine=${trial.machineSeats}\n`);
  const reason = await new Promise(resolve => {
    let timer;
    const finish = why => { clearTimeout(timer); for (const signal of SIGNALS) process.removeListener(signal, onSignal); resolve(why); };
    wake = finish;
    if (interrupted) return finish('interrupted');
    const tick = () => { const left = Date.parse(trial.until) - Date.now(); if (left <= 0) finish('deadline'); else timer = setTimeout(tick, Math.min(left, 60000)); };
    tick();
  });
  const ended = endTrial({ trial: trial.id, reason }, { dir });
  process.stdout.write(`trial ended trial=${trial.id} reason=${ended.reason}\n`);
}

// The waiting line (U6): one line per waiting ticket in queue order, one per stop not confirmed. Text for the owner.
const ORDINALS = ['первая', 'вторая', 'третья', 'четвёртая', 'пятая', 'шестая', 'седьмая', 'восьмая', 'девятая', 'десятая'];
const ordinal = n => ORDINALS[n - 1] ?? `${n}-я`;
const seatWord = n => n % 10 === 1 && n % 100 !== 11 ? 'место' : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? 'места' : 'мест';
// Display values stay on one line and cannot close the quote.
const quote = text => `\`${String(text).replace(/\s+/gu, ' ').replace(/`/gu, "'")}\``;
const nameOf = ticket => ticket.issue ?? ticket.label ?? (ticket.key?.head ? ticket.key.head.slice(0, 12) : ticket.id);
const names = tickets => tickets.length ? ` (${tickets.map(ticket => quote(nameOf(ticket))).join(', ')})` : '';
const utc = iso => {
  const date = new Date(iso), two = n => String(n).padStart(2, '0');
  return `${two(date.getUTCDate())}.${two(date.getUTCMonth() + 1)}.${date.getUTCFullYear()} ${two(date.getUTCHours())}:${two(date.getUTCMinutes())} UTC`;
};
export function renderStatus(tickets, { seats, machine = seats, trial = null } = {}, product) {
  const live = tickets.filter(ticket => LIVE.has(ticket.status));
  const holders = live.filter(ticket => HOLDING.has(ticket.status)).sort((a, b) => a.seq - b.seq);
  const waiting = live.filter(ticket => ticket.status === 'waiting').sort((a, b) => a.requestedAt.localeCompare(b.requestedAt) || a.seq - b.seq);
  const shown = ticket => !product || ticket.product === product;
  const productName = ticket => String(ticket.productName || ticket.product).replace(/\s+/gu, ' ');
  const lines = [];
  if (trial) lines.push(`Идёт испытание мест ${quote(trial.id)}: машина ${trial.seats} ${seatWord(trial.seats)} до ${utc(trial.until)}, по machine.json ${machine}`);
  // The position is in the machine's one queue; a waiter is held back by a full product (named holders of the product)
  // or a full machine (named holders of the machine).
  // Declared seats that differ among a product's live tickets (U1) ride on its waiting lines, or stand alone.
  const mismatch = ticket => {
    const declared = [...new Set(live.filter(other => other.product === ticket.product).map(other => other.seats))].sort((a, b) => a - b);
    return declared.length > 1 ? `места ${productName(ticket)} объявлены по-разному (${declared.join(', ')}), действует ${productLimit(live, ticket.product)}` : null;
  };
  waiting.forEach((ticket, index) => {
    if (!shown(ticket)) return;
    const mine = holders.filter(other => other.product === ticket.product), limit = productLimit(live, ticket.product), full = mine.length >= limit;
    const text = `${quote(nameOf(ticket))} ждёт места для проверки на симуляторе: места ${productName(ticket)} ${mine.length} из ${limit}${full ? names(mine) : ''}, `
      + `машина ${holders.length} из ${seats}${full ? '' : names(holders)}; ${ordinal(index + 1)} в очереди`;
    lines.push(mismatch(ticket) ? `${text}; ${mismatch(ticket)}` : text);
  });
  for (const product of new Set(holders.filter(shown).map(ticket => ticket.product))) {
    const first = holders.find(ticket => ticket.product === product);
    if (!waiting.some(ticket => ticket.product === product) && mismatch(first)) { const text = mismatch(first); lines.push(text[0].toUpperCase() + text.slice(1)); }
  }
  for (const ticket of holders) if (ticket.status === 'awaiting-stop' && shown(ticket)) {
    const run = ticket.run ? `прогон ${quote(ticket.run)}` : `прогон не назван${ticket.attempt ? ` (попытка ${quote(ticket.attempt)})` : ''}`;
    lines.push(`${quote(nameOf(ticket))} ждёт подтверждения остановки: ${run}, место ${productName(ticket)} занято с ${utc(ticket.awaitingStop?.since ?? ticket.startingAt)}`);
  }
  return lines;
}
// The lines after this transaction's sweep and grant; no database prints nothing and creates nothing.
export function statusLines({ product } = {}, { dir = simSeatsDir(), now } = {}) {
  if (!fs.existsSync(databaseFile(dir))) return [];
  return transact(dir, () => (state, limits) => renderStatus(Object.values(state.tickets), limits, product), { now });
}

// The summary of one trial from the journal (U4, U10, S13). The common start is the trial's first request; the last
// verdict is the last one that is not `paused`. Overlap is claimed only from closed check-* intervals of different
// tickets. A run is a ticket that reached stand-starting; it failed by the stand when it got `stand-failure` or was
// stopped without any verdict.
export function summarize(events, trialId) {
  const ids = [...new Set(events.filter(event => event.event === 'requested' && event.key?.trial === trialId).map(event => event.ticket))];
  const own = events.filter(event => event.trial === trialId && event.event.startsWith('trial-'));
  if (!ids.length && !own.length) throw new SeatError(`no journal events for trial ${trialId}`);
  const started = own.find(event => event.event === 'trial-started') ?? null, ended = own.find(event => event.event === 'trial-ended') ?? null;
  // A ticket granted outside this trial (it waited past the trial's end) is kept in the counts but left out of the
  // mode's measurements, and the summary says so.
  const outside = ids.filter(id => events.some(event => event.event === 'granted' && event.ticket === id && event.trial !== trialId));
  const measured = new Set(ids.filter(id => !outside.includes(id)));
  const set = new Set(ids);
  const mine = events.filter(event => measured.has(event.ticket)), of = name => mine.filter(event => event.event === name);
  const span = (from, to) => Date.parse(to) - Date.parse(from);
  const start = events.filter(event => event.event === 'requested' && set.has(event.ticket)).map(event => event.at).sort()[0] ?? started?.at ?? null;
  // A run's verdicts are those after its stand-starting, in journal order.
  const after = (list, id) => { const begin = list.findIndex(event => event.event === 'stand-starting' && event.ticket === id); return begin < 0 ? [] : list.slice(begin + 1).filter(event => event.ticket === id); };
  const all = events.filter(event => set.has(event.ticket));
  const verdicts = ids.flatMap(id => after(all, id).filter(event => event.event === 'verdict'));
  const last = verdicts.filter(event => measured.has(event.ticket) && event.outcome !== 'paused').map(event => event.at).sort().at(-1) ?? null;
  const checks = [];
  for (const begin of of('check-started')) {
    const close = of('check-ended').find(event => event.ticket === begin.ticket && event.evidence === begin.evidence);
    if (close) checks.push({ ticket: begin.ticket, issue: begin.issue ?? null, udid: begin.udid ?? null, evidence: begin.evidence, startedAt: begin.at, endedAt: close.at, ms: span(begin.at, close.at) });
  }
  // Each ticket's intervals are merged first, so only different tickets overlap.
  const merged = [...measured].flatMap(id => checks.filter(check => check.ticket === id).map(check => [Date.parse(check.startedAt), Date.parse(check.endedAt)]).sort((a, b) => a[0] - b[0])
    .reduce((out, [from, to]) => { const prev = out.at(-1); if (prev && from <= prev[1]) prev[1] = Math.max(prev[1], to); else out.push([from, to]); return out; }, []));
  let overlapMs = null, maxConcurrent = null;
  if (checks.length) {
    overlapMs = 0; maxConcurrent = 0;
    let depth = 0, prev = null;
    for (const [time, step] of merged.flatMap(([from, to]) => [[from, 1], [to, -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
      if (depth >= 2) overlapMs += time - prev;
      depth += step; maxConcurrent = Math.max(maxConcurrent, depth); prev = time;
    }
  }
  const waits = of('granted').map(event => ({ ticket: event.ticket, issue: event.issue ?? null, waitMs: event.waitMs }));
  const stops = of('stand-stopped'), finite = values => values.filter(Number.isFinite);
  const loads = finite(stops.map(event => event.peakLoad)), mems = finite(stops.map(event => event.minFreeMem));
  // Only verdicts after the run's stand-starting count for the run (a verdict before it does not hide a stand failure).
  const runs = [...measured].filter(id => of('stand-starting').some(event => event.ticket === id));
  const has = (list, name) => list.some(event => event.event === name);
  const failedTickets = runs.filter(id => { const rest = after(mine, id); return rest.some(event => event.event === 'verdict' && event.outcome === 'stand-failure') || (has(rest, 'stand-stopped') && !has(rest, 'verdict')); });
  const summary = {
    trial: trialId, seats: started?.seats ?? null, machineSeats: started?.machineSeats ?? null, until: started?.until ?? null,
    startedAt: started?.at ?? null, endedAt: ended?.at ?? null, endReason: ended?.reason ?? null,
    start, lastVerdictAt: last, lastVerdictMs: start && last ? span(start, last) : null,
    tickets: ids.length, verdicts: verdicts.length, checks, openChecks: of('check-started').length - checks.length, overlapMs, maxConcurrent,
    waits, maxWaitMs: waits.length ? Math.max(...waits.map(wait => wait.waitMs)) : null, totalWaitMs: waits.length ? waits.reduce((sum, wait) => sum + wait.waitMs, 0) : null,
    peakLoad: loads.length ? Math.max(...loads) : null, minFreeMem: mems.length ? Math.min(...mems) : null,
    runs: runs.length, standFailures: failedTickets.length, standFailureShare: runs.length ? failedTickets.length / runs.length : null, failedTickets,
    unfinished: runs.filter(id => { const rest = after(mine, id); return !has(rest, 'stand-stopped') && !has(rest, 'verdict'); }).length,
    outsideTrial: outside,
  };
  const minutes = ms => ms > 0 && ms < 6000 ? '<0.1 мин' : `${Number((ms / 60000).toFixed(1))} мин`;
  summary.line = [
    `Испытание ${quote(trialId)}${summary.seats ? ` на ${summary.seats} ${seatWord(summary.seats)}` : ''}: заявок ${summary.tickets}, вердиктов ${summary.verdicts}`,
    summary.lastVerdictMs === null ? 'последнего вердикта нет' : `последний вердикт через ${minutes(summary.lastVerdictMs)} от общего начала`,
    !checks.length ? 'пересечение проверок не заявляется: нет интервалов check-*'
      : maxConcurrent >= 2 && overlapMs > 0 ? `проверки на симуляторе пересекались ${minutes(overlapMs)}, до ${maxConcurrent} одновременно`
        : `проверки на симуляторе не пересекались (интервалов ${checks.length})`,
    waits.length ? `ожидание до ${minutes(summary.maxWaitMs)}, всего ${minutes(summary.totalWaitMs)}` : 'выдач не было',
    `пик загрузки ${summary.peakLoad === null ? 'не записан' : summary.peakLoad.toFixed(2)}, минимум свободной памяти ${summary.minFreeMem === null ? 'не записан' : `${(summary.minFreeMem / 2 ** 30).toFixed(1)} ГБ`}`,
    `прогонов ${summary.runs}, без вердикта из-за стенда ${summary.standFailures}${summary.runs ? ` (${Math.round(summary.standFailureShare * 100)}%)` : ''}`,
    ...(outside.length ? [`вне испытания получили место и не учтены в замере: ${outside.map(id => quote(events.find(event => event.ticket === id)?.issue ?? id)).join(', ')}`] : []),
  ].join('; ') + '.';
  return summary;
}
export const trialSummary = (input, { dir = simSeatsDir() } = {}) => summarize(readJournal(dir), input.trial);

const USAGE = `Usage:
  sim-seats.mjs hold --config <product settings file> | --product <slug> [--product-name <name>] [--seats <n>]
                     --kind screen-check|qa-pass|pinned|stand
                     [--issue <KEY>] [--head <sha>] [--attempt <n>] [--collection <id>] [--scope task|project]
                     [--expectations <digest>] [--trial <id>] [--label <text>] [--launch <id>] [--continuation <n>|auto]
                     [--root <dir>] [--repo <dir>] [--session <pid>]
  sim-seats.mjs mark --ticket <id> --stand starting --attempt <id>
  sim-seats.mjs mark --ticket <id> --stand ready --udid <udid> [--run <id>]
  sim-seats.mjs mark --ticket <id> --check started|ended --udid <udid> --evidence <record>
  sim-seats.mjs stopped --ticket <id> --evidence <file>
  sim-seats.mjs end --ticket <id>
  sim-seats.mjs verdict --ticket <id> --outcome passed|failed|paused|stand-failure [--id <verdict id>]
  sim-seats.mjs show --ticket <id>
  sim-seats.mjs status [--product <slug>]
  sim-seats.mjs trial --seats <n> --until <ISO time with zone|+<n>s|m|h>
  sim-seats.mjs summary --trial <id> [--json]
  sim-seats.mjs journal --jsonl`;
const NUMBERS = new Set(['seats', 'continuation', 'session']);
function parse(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i], value = argv[i + 1];
    need(/^--[a-z-]+$/u.test(flag ?? '') && value !== undefined && !value.startsWith('--'), `bad argument ${flag}\n${USAGE}`);
    const name = flag.slice(2).replace(/-([a-z])/gu, (_, c) => c.toUpperCase());
    args[name] = NUMBERS.has(name) && !(name === 'continuation' && value === 'auto') ? Number(value) : value;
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
  const dir = simSeatsDir();
  if (command === 'journal') {
    need(rest.length === 1 && rest[0] === '--jsonl', USAGE);
    requireDir(dir);
    for (const event of readJournal(dir)) process.stdout.write(JSON.stringify(event) + '\n');
    return;
  }
  if (command === 'summary') {
    const json = rest.includes('--json'), args = parse(rest.filter(arg => arg !== '--json'));
    need(typeof args.trial === 'string', `summary: --trial <id> required\n${USAGE}`);
    requireDir(dir);
    const summary = trialSummary(args, { dir });
    process.stdout.write((json ? JSON.stringify(summary) : summary.line) + '\n');
    return;
  }
  const args = parse(rest);
  if (command === 'keep') return keep({ id: args.ticket, dir });
  if (command === 'status') { for (const text of statusLines(args, { dir })) process.stdout.write(text + '\n'); return; }
  if (command === 'trial') return runTrial(args, dir);
  let result;
  if (command === 'hold') {
    let input = { ...args, seats: args.seats ?? 1 };
    if (args.config !== undefined) {
      need(args.product === undefined && args.seats === undefined && args.productName === undefined, 'hold: --config replaces --product, --product-name and --seats');
      const { config, ...rest } = args;
      input = { ...rest, ...configRequest(path.resolve(config)) };
    }
    result = await hold({ ...input, attempt: args.attempt === undefined ? undefined : Number(args.attempt) }, { dir });
  }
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

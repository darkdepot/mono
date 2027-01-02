import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { REPO_ROOT, resolveNativeBin } from './mono-parity.mjs';

// Native `mono sim-seats` integration, fixture parity, concurrency, crash, and legacy SQLite tests.
// Never touches the real ~/.mono/sim-seats.
const nativeEnv = resolveNativeBin({ label: 'sim-seats' });
const CASES = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts/test-fixtures/sim-seats-cases.json'), 'utf8'));
const EXIT = CASES.exitCodes;
const LINE = 'ждёт места для проверки на симуляторе';

const mobileRecipe = {
  mode: 'mobile', install: [], start: 'stand up --port $QA_PORT',
  ready: { command: 'stand ready', identity: 'run id and udid' },
  data: { source: 'synthetic', description: 'Synthetic stand data' },
  forbiddenActions: ['No real data writes'],
};
const recipeMap = {
  MOBILE: mobileRecipe,
  MOBILE_0: { ...mobileRecipe, seats: 0 },
  MOBILE_2: { ...mobileRecipe, seats: 2 },
  MOBILE_3: { ...mobileRecipe, seats: 3 },
  MOBILE_5: { ...mobileRecipe, seats: 5 },
  WEB: { ...mobileRecipe, mode: 'web' },
  TERMINAL: { ...mobileRecipe, mode: 'terminal', start: 'node cli.mjs' },
  MACOS: { ...mobileRecipe, mode: 'macos', start: 'xcodebuild test' },
};
const expandCfg = obj => {
  const copy = { ...obj };
  if (typeof copy.qa === 'string') copy.qa = recipeMap[copy.qa];
  return copy;
};

const started = new Set();
process.on('exit', () => { for (const child of started) try { child.kill('SIGKILL'); } catch {} });

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-sim-seats-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {} });
  return dir;
}

function seatsDir(t, machine) {
  const dir = path.join(scratch(t), 'sim-seats');
  if (machine !== undefined) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'machine.json'), JSON.stringify({ seats: machine, measured: '2026-12-02' }));
  }
  return dir;
}

function session(t) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore' });
  started.add(child);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  return child;
}

async function killWait(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const done = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGKILL');
  await done;
}

function runSeats(dir, args, { env: extraEnv = {}, session: owner } = {}) {
  const fullArgs = ['sim-seats', ...args, ...(owner ? ['--session', String(owner.pid)] : [])];
  const env = { ...process.env, MONO_SIM_SEATS_DIR: dir, MONO_SIM_SEATS_POLL_MS: '20', MONO_PACK_ROOT: REPO_ROOT, ...extraEnv };
  return spawnSync(nativeEnv.bin, fullArgs, { env, encoding: 'utf8', timeout: 30000 });
}

function startSeats(t, dir, args, { env: extraEnv = {}, session: owner } = {}) {
  const fullArgs = ['sim-seats', ...args, ...(owner ? ['--session', String(owner.pid)] : [])];
  const env = { ...process.env, MONO_SIM_SEATS_DIR: dir, MONO_SIM_SEATS_POLL_MS: '20', MONO_PACK_ROOT: REPO_ROOT, ...extraEnv };
  const child = spawn(nativeEnv.bin, fullArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  started.add(child);
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  let stdout = '', stderr = '';
  child.stdout.on('data', d => stdout += d);
  child.stderr.on('data', d => stderr += d);
  const done = new Promise(resolve => child.once('exit', code => resolve({ status: code, stdout, stderr })));
  return Object.assign(done, { child });
}

const ticketOf = out => /ticket=(\S+)/.exec(out)?.[1];
const showTicket = (dir, id) => JSON.parse(runSeats(dir, ['show', '--ticket', id]).stdout);
const readTickets = dir => {
  const dbPath = path.join(dir, 'seats.db');
  if (!fs.existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    return db.prepare('SELECT body FROM tickets').all().map(r => JSON.parse(r.body));
  } catch (e) {
    if (/locked|busy/i.test(String(e?.message))) return [];
    throw e;
  } finally { db.close(); }
};
const until = async (check, ms = 10000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};
const evidence = (dir, ticket, body) => {
  const file = path.join(dir, `${ticket}-${Math.random().toString(16).slice(2)}.stop.json`);
  fs.writeFileSync(file, JSON.stringify({ ticket, ...body }));
  return file;
};
const standArgs = (issue, ...extra) => ['hold', '--product', 'app', '--product-name', 'App', '--kind', 'stand', '--issue', issue, '--launch', `l-${issue}`, ...extra];
const raise = (dir, id, run = `run-${id}`, udid = `udid-${id}`) => {
  assert.equal(runSeats(dir, ['mark', '--ticket', id, '--stand', 'starting', '--attempt', `a-${id}`]).status, EXIT.ok);
  assert.equal(runSeats(dir, ['mark', '--ticket', id, '--stand', 'ready', '--udid', udid, '--run', run]).status, EXIT.ok);
  return { run, udid };
};
const stopRun = (dir, id, { run, udid }) =>
  runSeats(dir, ['stopped', '--ticket', id, '--evidence', evidence(dir, id, { run, udid, checks: { runFinished: true, resourcesGone: true } })]);

test('fixture cases: keys, product configs, bad arguments, and stop evidence branches', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const owner = session(t);
  const gitRepo = scratch(t);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'init', '-q', '-b', 'main'], { cwd: gitRepo });
  fs.writeFileSync(path.join(gitRepo, 'f.txt'), 'x');
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'add', '.'], { cwd: gitRepo });
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'commit', '-qm', 'init'], { cwd: gitRepo });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: gitRepo, encoding: 'utf8' }).trim();
  const patch = args => {
    const out = [...args];
    const ri = out.indexOf('--repo');
    if (ri >= 0) { out[ri + 1] = gitRepo; const hi = out.indexOf('--head'); if (hi >= 0) out[hi + 1] = head; }
    return out;
  };

  for (const c of CASES.keyCases) {
    const dir = seatsDir(t, 4);
    const r1 = runSeats(dir, ['hold', ...patch(c.args)], { session: owner });
    assert.equal(r1.status, EXIT.ok, `${c.name}: ${r1.stderr}`);
    if (c.sameAs) {
      const r2 = runSeats(dir, ['hold', ...patch(c.sameAs)], { session: owner });
      assert.equal(r2.status, EXIT.ok, `${c.name} sameAs: ${r2.stderr}`);
      assert.equal(ticketOf(r2.stdout), ticketOf(r1.stdout), `${c.name} dedup`);
    }
  }

  for (const c of CASES.configCases) {
    const repo = scratch(t);
    fs.mkdirSync(path.join(repo, '.agents'));
    const cfg = path.join(repo, '.agents/mono-workflow.config.json');
    fs.writeFileSync(cfg, JSON.stringify(expandCfg(c.config)));
    if (c.choices) fs.writeFileSync(path.join(repo, '.agents/mono-workflow.choices.json'), JSON.stringify(expandCfg(c.choices)));
    const dir = seatsDir(t, 4);
    const res = runSeats(dir, ['hold', '--config', cfg, '--kind', 'stand', '--issue', 'APP-1', '--launch', 'l1'], { session: owner });
    if (c.expect.ok) {
      assert.equal(res.status, EXIT.ok, `${c.name}: ${res.stderr}`);
      const shown = showTicket(dir, ticketOf(res.stdout));
      assert.equal(shown.product, c.expect.product);
      assert.equal(shown.productName, c.expect.productName);
      assert.equal(shown.seats, c.expect.seats);
    } else {
      assert.equal(res.status, c.expect.code, `${c.name}: ${res.stderr}`);
      assert.ok(res.stderr.includes(c.expect.match), `${c.name}: ${res.stderr}`);
    }
  }
  const missingCfg = runSeats(seatsDir(t, 1), ['hold', '--config', path.join(scratch(t), 'missing.json'), '--kind', 'stand', '--issue', 'APP-1', '--launch', 'l1'], { session: owner });
  assert.equal(missingCfg.status, EXIT.error);
  assert.match(missingCfg.stderr, /unreadable: ENOENT/);

  for (const c of CASES.badArgCases) {
    const args = c.args[0] === 'hold' ? [...c.args, '--session', String(owner.pid)] : c.args;
    const res = runSeats(seatsDir(t, 1), args);
    assert.equal(res.status, c.code, `${c.name}: ${res.stderr}`);
    assert.ok(res.stderr.includes(c.match), `${c.name}: ${res.stderr}`);
  }

  for (const c of CASES.stopEvidenceCases) {
    const dir = seatsDir(t, 2);
    const h = runSeats(dir, standArgs('APP-1', '--seats', String(c.seats)), { session: owner });
    const id = ticketOf(h.stdout);
    assert.equal(runSeats(dir, ['mark', '--ticket', id, '--stand', 'starting', '--attempt', 'a1']).status, EXIT.ok);
    if (c.stage === 'ready-no-run') assert.equal(runSeats(dir, ['mark', '--ticket', id, '--stand', 'ready', '--udid', 'U-1']).status, EXIT.ok);
    if (c.stage === 'ready-with-run') assert.equal(runSeats(dir, ['mark', '--ticket', id, '--stand', 'ready', '--udid', 'U-1', '--run', 'run-1']).status, EXIT.ok);
    const s = runSeats(dir, ['stopped', '--ticket', id, '--evidence', evidence(dir, id, c.evidence)]);
    assert.equal(s.status, c.expectCode, `${c.name}: ${s.stdout}${s.stderr}`);
    if (c.match) assert.ok(s.stdout.includes(c.match), `${c.name}: ${s.stdout}`);
  }
});

test('lifecycle: AE1/AE2/AE3, U3 dead sessions, U7 continuation auto, verdicts, checks, and status lines', async t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const owner = session(t), dying = session(t), crashed = session(t);

  // AE2 + status lines + U3 session death
  const dir = seatsDir(t, 2);
  const a = ticketOf(runSeats(dir, standArgs('APP-884', '--seats', '2'), { session: owner }).stdout);
  const b = ticketOf(runSeats(dir, standArgs('APP-880', '--seats', '2'), { session: owner }).stdout);
  const runA = raise(dir, a);
  raise(dir, b);
  const w882 = startSeats(t, dir, standArgs('APP-882', '--seats', '2'), { session: owner });
  await until(() => readTickets(dir).length === 3);
  const w883 = startSeats(t, dir, standArgs('APP-883', '--seats', '2'), { session: owner });
  await until(() => readTickets(dir).length === 4);
  const st = runSeats(dir, ['status']);
  assert.equal(st.status, EXIT.ok);
  assert.equal(st.stdout, [
    `\`APP-882\` ${LINE}: места App 2 из 2 (\`APP-884\`, \`APP-880\`), машина 2 из 2; первая в очереди`,
    `\`APP-883\` ${LINE}: места App 2 из 2 (\`APP-884\`, \`APP-880\`), машина 2 из 2; вторая в очереди`,
    '',
  ].join('\n'));
  assert.equal(stopRun(dir, a, runA).status, EXIT.ok);
  assert.equal((await w882).status, EXIT.ok);
  assert.equal(w883.child.exitCode, null);
  await killWait(w883.child);

  // U3: dying before starting cancels; crashing after starting keeps seat as awaiting-stop
  const u3 = seatsDir(t, 1);
  const lost = ticketOf(runSeats(u3, standArgs('APP-3', '--seats', '1'), { session: dying }).stdout);
  await killWait(dying);
  const next = runSeats(u3, standArgs('APP-4', '--seats', '1'), { session: crashed });
  assert.equal(next.status, EXIT.ok);
  assert.equal(showTicket(u3, lost).status, 'cancelled');
  const heldId = ticketOf(next.stdout);
  assert.equal(runSeats(u3, ['mark', '--ticket', heldId, '--stand', 'starting', '--attempt', 'a4']).status, EXIT.ok);
  await killWait(crashed);
  const aw = showTicket(u3, heldId);
  assert.equal(aw.status, 'awaiting-stop');
  assert.match(aw.awaitingStop.reason, /session ended after stand starting/);
  assert.equal(runSeats(u3, ['end', '--ticket', heldId]).status, EXIT.notConfirmed);
  assert.match(runSeats(u3, ['status']).stdout, /`APP-4` ждёт подтверждения остановки: прогон не назван \(попытка `a4`\), место App занято с \d{2}\.\d{2}\.\d{4} \d{2}:\d{2} UTC/);

  // U7: continuation auto + check intervals + verdicts + closed exit 6
  const u7 = seatsDir(t, 1);
  const head = 'c'.repeat(40);
  const passArgs = ['hold', '--product', 'app', '--seats', '1', '--kind', 'qa-pass', '--issue', 'APP-1', '--head', head, '--scope', 'task', '--continuation', 'auto'];
  const c0 = ticketOf(runSeats(u7, passArgs, { session: owner }).stdout);
  const r0 = raise(u7, c0);
  assert.equal(runSeats(u7, ['mark', '--ticket', c0, '--check', 'started', '--udid', r0.udid, '--evidence', 'rec1']).status, EXIT.ok);
  assert.equal(runSeats(u7, ['mark', '--ticket', c0, '--check', 'ended', '--udid', r0.udid, '--evidence', 'rec1']).status, EXIT.ok);
  assert.equal(runSeats(u7, ['verdict', '--ticket', c0, '--outcome', 'paused', '--id', 'p1']).status, EXIT.ok);
  assert.equal(runSeats(u7, ['verdict', '--ticket', c0, '--outcome', 'paused', '--id', 'p1']).status, EXIT.ok);
  assert.equal(stopRun(u7, c0, r0).status, EXIT.ok);
  const c1 = ticketOf(runSeats(u7, passArgs, { session: owner }).stdout);
  assert.notEqual(c1, c0);
  const r1 = raise(u7, c1);
  assert.equal(runSeats(u7, ['verdict', '--ticket', c1, '--outcome', 'passed']).status, EXIT.ok);
  assert.equal(stopRun(u7, c1, r1).status, EXIT.ok);
  assert.equal(runSeats(u7, passArgs, { session: owner }).status, EXIT.closed);
  const t0 = showTicket(u7, c0);
  assert.match(t0.requestedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(t0.verdicts.length, 1);
  assert.equal(t0.checks.length, 1);
});

test('concurrency, machine.json warnings, freshness, zombie/dead sessions, chmod 0500, and env vars', async t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const owner = session(t), twin = session(t);

  // Missing machine.json -> 1 seat + 1 warning; invalid machine.json -> 1 warning even while waiting
  const cleanDir = seatsDir(t);
  const first = runSeats(cleanDir, standArgs('APP-1', '--seats', '3'), { session: owner });
  assert.equal(first.status, EXIT.ok, first.stderr);
  assert.equal(first.stderr.match(/machine\.json missing or invalid/g)?.length, 1);
  fs.writeFileSync(path.join(cleanDir, 'machine.json'), JSON.stringify({ seats: 'two' }));
  const waiting = startSeats(t, cleanDir, standArgs('APP-2', '--seats', '3'), { session: owner });
  await until(() => readTickets(cleanDir).length === 2);
  await new Promise(r => setTimeout(r, 150));
  assert.equal(waiting.child.exitCode, null);
  await killWait(waiting.child);
  assert.equal((await waiting).stderr.match(/machine\.json missing or invalid/g)?.length, 1);

  // Parallel holds of one key (0 + 3) and parallel starting (0 + 4) + same-session recovery
  const parDir = seatsDir(t, 2);
  const [p1, p2] = await Promise.all([
    startSeats(t, parDir, standArgs('APP-5'), { session: owner }),
    startSeats(t, parDir, standArgs('APP-5'), { session: twin }),
  ]);
  assert.deepEqual([p1.status, p2.status].sort(), [EXIT.ok, EXIT.alreadyGranted]);
  const pid = ticketOf(p1.stdout);
  assert.equal(pid, ticketOf(p2.stdout));
  const winnerSession = p1.status === EXIT.ok ? owner : twin;
  assert.equal(runSeats(parDir, standArgs('APP-5'), { session: winnerSession }).status, EXIT.ok);
  const [s1, s2] = await Promise.all([
    startSeats(t, parDir, ['mark', '--ticket', pid, '--stand', 'starting', '--attempt', 'a1']),
    startSeats(t, parDir, ['mark', '--ticket', pid, '--stand', 'starting', '--attempt', 'a2']),
  ]);
  assert.deepEqual([s1.status, s2.status].sort(), [EXIT.ok, EXIT.alreadyStarted]);
  assert.equal(runSeats(parDir, standArgs('APP-5'), { session: winnerSession }).status, EXIT.alreadyGranted);

  // Race for last seat (6 rounds): always exactly 1 winner
  for (let round = 0; round < 6; round++) {
    const rdir = seatsDir(t, 1);
    const racers = [
      startSeats(t, rdir, standArgs(`APP-${round}1`), { session: owner }),
      startSeats(t, rdir, standArgs(`APP-${round}2`), { session: owner }),
    ];
    const winner = await Promise.race(racers);
    assert.equal(winner.status, EXIT.ok, winner.stderr);
    await until(() => readTickets(rdir).length === 2);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(readTickets(rdir).filter(tk => tk.grantedAt).length, 1);
    for (const r of racers) await killWait(r.child);
  }

  // Freshness (screen-check design snapshot change -> abandoned 5)
  const fdir = seatsDir(t, 1), root = scratch(t);
  const snap = path.join(root, 'qa/APP-880/design-snapshot');
  fs.mkdirSync(path.join(snap, 'design'), { recursive: true });
  fs.writeFileSync(path.join(snap, 'design.json'), JSON.stringify({ artboards: ['Home'] }));
  fs.writeFileSync(path.join(snap, 'design/home.png'), 'v1');
  const blocker = ticketOf(runSeats(fdir, standArgs('APP-1'), { session: owner }).stdout);
  const sc = startSeats(t, fdir, ['hold', '--product', 'app', '--seats', '1', '--kind', 'screen-check', '--issue', 'APP-880', '--attempt', '1', '--head', 'b'.repeat(40), '--collection', 'c-1', '--root', root], { session: owner });
  await until(() => readTickets(fdir).length === 2);
  fs.writeFileSync(path.join(snap, 'design/home.png'), 'v2');
  assert.equal(runSeats(fdir, ['end', '--ticket', blocker]).status, EXIT.ok);
  assert.equal((await sc).status, EXIT.abandoned);

  // Zombie session is dead; chmod 0500 refuses transitions; status on empty dir creates nothing; MONO_WORKFLOW_STATE_ROOT works
  const zParent = spawn('/bin/sh', ['-c', 'sleep 0.05 & echo $!; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'] });
  started.add(zParent);
  t.after(() => { try { zParent.kill('SIGKILL'); } catch {} });
  const zPid = Number(await new Promise(resolve => zParent.stdout.once('data', d => resolve(String(d).trim()))));
  await until(() => { try { return execFileSync('ps', ['-o', 'stat=', '-p', String(zPid)], { encoding: 'utf8' }).trim().startsWith('Z'); } catch { return false; } });
  assert.equal(runSeats(fdir, [...standArgs('APP-Z'), '--session', String(zPid)]).status, EXIT.error);

  fs.chmodSync(fdir, 0o500);
  t.after(() => { try { fs.chmodSync(fdir, 0o700); } catch {} });
  const ro = runSeats(fdir, ['verdict', '--ticket', blocker, '--outcome', 'passed']);
  assert.equal(ro.status, EXIT.error);
  assert.match(ro.stderr, /cannot be written/);
  fs.chmodSync(fdir, 0o700);

  const stateRoot = scratch(t);
  const emptyStatus = spawnSync(nativeEnv.bin, ['sim-seats', 'status'], {
    encoding: 'utf8',
    env: { ...process.env, MONO_SIM_SEATS_DIR: '', MONO_WORKFLOW_STATE_ROOT: stateRoot, MONO_PACK_ROOT: REPO_ROOT },
  });
  assert.equal(emptyStatus.status, EXIT.ok);
  assert.equal(emptyStatus.stdout, '');
  assert.equal(fs.existsSync(path.join(stateRoot, 'sim-seats')), false);
});

test('crash (kill -9 mid-write) and legacy SQLite DB (trials/journal + unknown fields)', async t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const owner = session(t);

  // Legacy DB with extra tables & unknown ticket fields
  const legDir = seatsDir(t, 1);
  const db = new DatabaseSync(path.join(legDir, 'seats.db'));
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
    CREATE TABLE tickets (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE keys (base TEXT PRIMARY KEY, id TEXT NOT NULL);
    CREATE TABLE trials (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE journal (rev INTEGER NOT NULL, n INTEGER NOT NULL, at TEXT NOT NULL, event TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (rev, n));`);
  const legacyTicket = {
    id: 's-legacy0000000001', generation: 1,
    key: { product: 'app', kind: 'stand', continuation: 0, issue: 'APP-1', label: null, launch: 'l-APP-1' },
    seq: 1, product: 'app', productName: 'App', seats: 1, kind: 'stand', issue: 'APP-1', label: null, root: null, repo: null,
    session: { pid: owner.pid, procStart: null }, keeper: { pid: 999999, procStart: 1 },
    status: 'granted', requestedAt: '2026-11-26T10:00:00.000Z', grantedAt: '2026-11-26T10:00:00.000Z', announced: true,
    attempt: null, run: null, udid: null, awaitingStop: null, checks: [], verdicts: [], peakLoad: 2.5, minFreeMem: 1e9, closedAt: null,
  };
  db.prepare('INSERT INTO meta (k, v) VALUES (?, ?)').run('seq', 1);
  db.prepare('INSERT INTO meta (k, v) VALUES (?, ?)').run('rev', 5);
  db.prepare('INSERT INTO tickets (id, body) VALUES (?, ?)').run(legacyTicket.id, JSON.stringify(legacyTicket));
  db.prepare('INSERT INTO keys (base, id) VALUES (?, ?)').run(legacyTicket.id, legacyTicket.id);
  db.prepare('INSERT INTO journal (rev, n, at, event, body) VALUES (?, ?, ?, ?, ?)').run(5, 0, '2026-11-26T10:00:00.000Z', 'granted', '{}');
  db.close();

  assert.equal(runSeats(legDir, ['end', '--ticket', legacyTicket.id]).status, EXIT.ok);
  const afterLeg = showTicket(legDir, legacyTicket.id);
  assert.equal(afterLeg.status, 'cancelled');
  assert.deepEqual(afterLeg.keeper, { pid: 999999, procStart: 1 });
  assert.equal(afterLeg.peakLoad, 2.5);
  const chkLeg = new DatabaseSync(path.join(legDir, 'seats.db'));
  assert.ok(chkLeg.prepare("SELECT v FROM meta WHERE k = 'rev'").get().v > 5);
  assert.equal(chkLeg.prepare('SELECT COUNT(*) AS c FROM journal').get().c, 1);
  chkLeg.close();

  // kill -9 mid-write: writer killed inside BEGIN IMMEDIATE; mono sim-seats recovers with integrity_check ok and WAL intact
  const crashDir = seatsDir(t, 1);
  const heldId = ticketOf(runSeats(crashDir, standArgs('APP-1'), { session: owner }).stdout);
  const writerCode = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(path.join(crashDir, 'seats.db'))});
    db.exec('PRAGMA busy_timeout = 60000; BEGIN IMMEDIATE;');
    db.prepare('INSERT INTO tickets (id, body) VALUES (?, ?)').run('s-uncommitted', '{"id":"s-uncommitted","status":"granted"}');
    process.stdout.write('LOCKED\\n');
    setInterval(() => {}, 1e6);
  `;
  const writer = spawn(process.execPath, ['--input-type=module', '-e', writerCode], { stdio: ['ignore', 'pipe', 'inherit'] });
  started.add(writer);
  t.after(() => { try { writer.kill('SIGKILL'); } catch {} });
  await new Promise((resolve, reject) => {
    writer.stdout.on('data', d => { if (String(d).includes('LOCKED')) resolve(); });
    writer.once('exit', () => reject(new Error('writer exited early')));
  });
  const pendingEnd = startSeats(t, crashDir, ['end', '--ticket', heldId]);
  await new Promise(r => setTimeout(r, 120));
  assert.equal(pendingEnd.child.exitCode, null, 'mono sim-seats waits on BEGIN IMMEDIATE lock');
  await killWait(writer);
  assert.equal((await pendingEnd).status, EXIT.ok);
  const chkCrash = new DatabaseSync(path.join(crashDir, 'seats.db'));
  assert.equal(chkCrash.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(chkCrash.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.deepEqual(chkCrash.prepare('SELECT id FROM tickets').all().map(r => r.id), [heldId]);
  chkCrash.close();
});

test('corrupt/mistyped DB fields, symlinks, and waiting hold single write-probe leave disk intact on refusal', async t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const owner = session(t);
  const baseTicket = (overrides = {}) => ({
    id: 't1', generation: 1,
    key: { product: 'app', kind: 'stand', continuation: 0, issue: 'APP-1', label: null, launch: 'l-APP-1' },
    seq: 1, product: 'app', productName: 'App', seats: 1, kind: 'stand', issue: 'APP-1', label: null, root: null, repo: null,
    session: { pid: owner.pid, procStart: null }, status: 'ready',
    requestedAt: '2026-01-01T00:00:00.000Z', grantedAt: '2026-01-01T00:00:01.000Z', startingAt: '2026-01-01T00:00:02.000Z', readyAt: '2026-01-01T00:00:03.000Z',
    announced: true, attempt: 'a1', run: null, udid: 'UDID-1', awaitingStop: null, checks: [], verdicts: [], closedAt: null,
    ...overrides,
  });
  const seedDb = (dir, { tickets = [], keys = [], meta = [['seq', 1], ['rev', 1]] } = {}) => {
    const db = new DatabaseSync(path.join(dir, 'seats.db'));
    db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
      CREATE TABLE tickets (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE keys (base TEXT PRIMARY KEY, id TEXT NOT NULL);`);
    for (const [k, v] of meta) db.prepare('INSERT INTO meta (k, v) VALUES (?, ?)').run(k, v);
    for (const [id, b] of tickets) db.prepare('INSERT INTO tickets (id, body) VALUES (?, ?)').run(id, typeof b === 'string' ? b : JSON.stringify(b));
    for (const [b, id] of keys) db.prepare('INSERT INTO keys (base, id) VALUES (?, ?)').run(b, id);
    db.close();
  };
  const dumpRows = dir => {
    const db = new DatabaseSync(path.join(dir, 'seats.db'), { readOnly: true });
    try {
      return JSON.stringify({
        meta: db.prepare('SELECT k, v FROM meta ORDER BY k').all(),
        tickets: db.prepare('SELECT id, body FROM tickets ORDER BY id').all(),
        keys: db.prepare('SELECT base, id FROM keys ORDER BY base').all(),
      });
    } finally { db.close(); }
  };

  // checks={} refuses mark --check without modifying disk
  const dChecks = seatsDir(t, 2);
  seedDb(dChecks, { tickets: [['t1', baseTicket({ checks: {} })]] });
  const beforeChecks = dumpRows(dChecks);
  assert.equal(runSeats(dChecks, ['mark', '--ticket', 't1', '--check', 'started', '--udid', 'UDID-1', '--evidence', 'ev1']).status, EXIT.error);
  assert.equal(dumpRows(dChecks), beforeChecks);

  // verdicts={} refuses verdict and hold --continuation auto without modifying disk
  const dVerdicts = seatsDir(t, 2);
  const tid = ticketOf(runSeats(seatsDir(t, 2), standArgs('APP-1'), { session: owner }).stdout);
  seedDb(dVerdicts, {
    tickets: [[tid, baseTicket({ id: tid, status: 'stopped', closedAt: '2026-01-01T00:05:00.000Z', verdicts: {} })]],
    keys: [[tid, tid]],
  });
  const beforeVerdicts = dumpRows(dVerdicts);
  assert.equal(runSeats(dVerdicts, ['verdict', '--ticket', tid, '--outcome', 'passed']).status, EXIT.error);
  assert.equal(runSeats(dVerdicts, [...standArgs('APP-1'), '--continuation', 'auto'], { session: owner }).status, EXIT.error);
  assert.equal(dumpRows(dVerdicts), beforeVerdicts);

  // seats="bad" fails closed on no-run stopped (exit 7 awaiting-stop)
  const dSeats = seatsDir(t, 2);
  seedDb(dSeats, { tickets: [['t1', baseTicket({ seats: 'bad', run: null })]] });
  const evFile = path.join(dSeats, 'ev.json');
  fs.writeFileSync(evFile, JSON.stringify({ ticket: 't1', udid: 'UDID-1', run: null, checks: { groupStopped: true, portSilent: true, simulatorGone: true } }));
  assert.equal(runSeats(dSeats, ['stopped', '--ticket', 't1', '--evidence', evFile]).status, EXIT.notConfirmed);

  // Non-object ticket body (null / []) and non-int meta.seq refuse cleanly without modifying disk
  for (const [label, seed] of [
    ['null-body', { tickets: [['t1', 'null']] }],
    ['array-body', { tickets: [['t1', '[]']] }],
    ['bad-seq', { meta: [['seq', 'bad'], ['rev', 1]] }],
  ]) {
    const d = seatsDir(t, 2);
    seedDb(d, seed);
    const snap = dumpRows(d);
    assert.equal(runSeats(d, ['status']).status, EXIT.error, label);
    assert.equal(dumpRows(d), snap, label);
  }

  // Numeric fields instead of strings render cleanly in status
  const dNum = seatsDir(t, 1);
  seedDb(dNum, {
    tickets: [
      ['t1', baseTicket({ id: 't1', status: 'ready', issue: 42, productName: 99, seats: 1 })],
      ['t2', baseTicket({ id: 't2', seq: 2, status: 'waiting', issue: 77, productName: 99, seats: 1, requestedAt: '2026-01-01T00:01:00.000Z' })],
    ],
  });
  const numStatus = runSeats(dNum, ['status']);
  assert.equal(numStatus.status, EXIT.ok);
  assert.match(numStatus.stdout, /`77` ждёт места для проверки на симуляторе: места 99 1 из 1 \(`42`\)/);

  // Symlink instead of seats.db (pointing to real DB or dangling) refuses cleanly without touching target
  const dReal = seatsDir(t, 2);
  seedDb(dReal, { tickets: [['t1', baseTicket()]] });
  const realSnap = dumpRows(dReal);
  const dSym = seatsDir(t, 2);
  fs.symlinkSync(path.join(dReal, 'seats.db'), path.join(dSym, 'seats.db'));
  assert.equal(runSeats(dSym, ['show', '--ticket', 't1']).status, EXIT.error);
  assert.equal(runSeats(dSym, ['status']).status, EXIT.error);
  assert.equal(dumpRows(dReal), realSnap);

  const dDang = seatsDir(t, 2);
  const dangTarget = path.join(dDang, 'never-created.db');
  fs.symlinkSync(dangTarget, path.join(dDang, 'seats.db'));
  assert.equal(runSeats(dDang, standArgs('APP-1'), { session: owner }).status, EXIT.error);
  assert.equal(fs.existsSync(dangTarget), false);

  // Waiting hold probes dir writability once and leaves no .sim-seats-w-* files
  const dProbe = seatsDir(t, 1);
  const holder = ticketOf(runSeats(dProbe, standArgs('APP-1'), { session: owner }).stdout);
  const waiter = startSeats(t, dProbe, standArgs('APP-2'), { session: owner });
  await until(() => readTickets(dProbe).length === 2);
  await new Promise(r => setTimeout(r, 150));
  assert.deepEqual(fs.readdirSync(dProbe).filter(n => n.startsWith('.sim-seats-w-')), []);
  assert.equal(runSeats(dProbe, ['end', '--ticket', holder]).status, EXIT.ok);
  assert.equal((await waiter).status, EXIT.ok);
  assert.deepEqual(fs.readdirSync(dProbe).filter(n => n.startsWith('.sim-seats-w-')), []);

  // Round-2: cancelled -2 with invalid generation ("2", "1", "x", 1.5) refuses hold without overwriting -2
  const dGen = seatsDir(t, 2);
  const g1 = ticketOf(runSeats(dGen, standArgs('APP-91'), { session: owner }).stdout);
  assert.equal(runSeats(dGen, ['end', '--ticket', g1]).status, EXIT.ok);
  const g2 = ticketOf(runSeats(dGen, standArgs('APP-91'), { session: owner }).stdout);
  assert.equal(g2, `${g1}-2`);
  assert.equal(runSeats(dGen, ['end', '--ticket', g2]).status, EXIT.ok);
  for (const badGen of ['2', '1', 'x', 1.5]) {
    {
      const db = new DatabaseSync(path.join(dGen, 'seats.db'));
      const row = JSON.parse(db.prepare('SELECT body FROM tickets WHERE id = ?').get(g2).body);
      row.generation = badGen;
      row.keeper = { preserve: true };
      db.prepare('UPDATE tickets SET body = ? WHERE id = ?').run(JSON.stringify(row), g2);
      db.close();
    }
    const genSnap = dumpRows(dGen);
    const res = runSeats(dGen, standArgs('APP-91'), { session: owner });
    assert.equal(res.status, EXIT.error, `generation=${JSON.stringify(badGen)}`);
    assert.match(res.stderr, /corrupt ticket/, `generation=${JSON.stringify(badGen)}`);
    assert.equal(dumpRows(dGen), genSnap, `generation=${JSON.stringify(badGen)}`);
  }

  // Round-2: missing keys row while base is cancelled and base-2 is ready never overwrites ready base-2
  const dMissingKey = seatsDir(t, 2);
  const k1 = ticketOf(runSeats(dMissingKey, standArgs('APP-92'), { session: owner }).stdout);
  assert.equal(runSeats(dMissingKey, ['end', '--ticket', k1]).status, EXIT.ok);
  const k2 = ticketOf(runSeats(dMissingKey, standArgs('APP-92'), { session: owner }).stdout);
  assert.equal(runSeats(dMissingKey, ['mark', '--ticket', k2, '--stand', 'starting', '--attempt', 'a1']).status, EXIT.ok);
  assert.equal(runSeats(dMissingKey, ['mark', '--ticket', k2, '--stand', 'ready', '--udid', 'UDID-1', '--run', 'r1']).status, EXIT.ok);
  {
    const db = new DatabaseSync(path.join(dMissingKey, 'seats.db'));
    db.exec('DELETE FROM keys');
    db.close();
  }
  const mkSnap = dumpRows(dMissingKey);
  assert.equal(runSeats(dMissingKey, standArgs('APP-92'), { session: owner }).status, EXIT.error);
  assert.equal(dumpRows(dMissingKey), mkSnap);
  assert.equal(showTicket(dMissingKey, k2).status, 'ready');

  // Round-2: ready ticket and evidence both with run:{"id":"r"} or run:["r"] keep awaiting-stop (code 7), never release seat
  for (const badRun of [{ id: 'r' }, ['r']]) {
    const dObjRun = seatsDir(t, 2);
    seedDb(dObjRun, { tickets: [['t1', baseTicket({ run: badRun, udid: 'UDID-1', seats: 1 })]] });
    const evObjRun = path.join(dObjRun, 'ev-obj-run.json');
    fs.writeFileSync(evObjRun, JSON.stringify({ ticket: 't1', udid: 'UDID-1', run: badRun, checks: { runFinished: true, resourcesGone: true } }));
    assert.equal(runSeats(dObjRun, ['stopped', '--ticket', 't1', '--evidence', evObjRun]).status, EXIT.notConfirmed);
    assert.equal(showTicket(dObjRun, 't1').status, 'awaiting-stop');
  }

  // Round-2: corrupt status (non-string, missing, unknown word) refuses with code 1 and "corrupt ticket", never grants seat
  for (const [label, patch] of [
    ['non-string', tk => { tk.status = 123; }],
    ['missing', tk => { delete tk.status; }],
    ['unknown', tk => { tk.status = 'mystery'; }],
  ]) {
    const dSt = seatsDir(t, 1);
    const tk = baseTicket({ status: 'ready', seats: 1 });
    patch(tk);
    seedDb(dSt, { tickets: [['t1', tk]] });
    const stSnap = dumpRows(dSt);
    const res = runSeats(dSt, standArgs('APP-93'), { session: owner });
    assert.equal(res.status, EXIT.error, label);
    assert.match(res.stderr, /corrupt ticket status for t1 in .*seats\.db \(other tickets are intact\)/, label);
    assert.equal(dumpRows(dSt), stSnap, label);
  }

  // Round-2: corrupt status / corrupt live session / granted with stand state / live ticket with closedAt never release or overwrite
  const dGuard = seatsDir(t, 2);
  seedDb(dGuard, { tickets: [['t1', baseTicket({ status: 'granted', udid: 'UDID-1', startingAt: '2026-01-01T00:00:02.000Z' })]] });
  const gSnap = dumpRows(dGuard);
  assert.equal(runSeats(dGuard, ['end', '--ticket', 't1']).status, EXIT.error);
  assert.equal(dumpRows(dGuard), gSnap);

  const dSess = seatsDir(t, 2);
  seedDb(dSess, { tickets: [['t1', baseTicket({ status: 'granted', session: { pid: '1234' }, startingAt: null, readyAt: null, udid: null })]] });
  const sSnap = dumpRows(dSess);
  assert.equal(runSeats(dSess, ['status']).status, EXIT.error);
  assert.equal(dumpRows(dSess), sSnap);
});

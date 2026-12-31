import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test, atomicFixtureJson as atomicJson } from './test-fixtures/shard.mjs';
import { REVIEW_PRODUCER } from './runtime.mjs';
import { checkSpawnAvailability, resumeWorker } from './orchestrator/launch.mjs';
import { uncountedFile } from './orchestrator/command-state.mjs';
import { continuation, modelName, renderDispatch } from './orchestrator/dispatch.mjs';
import { confirmedLinearWrites, DEATH_EXITS, recordWorkerDeath, RESUME_RECONCILIATION, workerDeaths } from './orchestrator/worker-deaths.mjs';
import { QA_MARKER } from './qa-certificate.mjs';
import { packDefaults } from './settings.mjs';
import { validatePreflight, progressStop } from './gate.mjs';
import { summarizeEntries } from './change-size.mjs';

// The attempt threshold and repeated review/QA progress checks are advisory.
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'orchestrator/attempt-cap.mjs');
const ISSUE = 'MONO-900';
const CHANGED = { changed: true, reason: 'split the parser from the writer' };

function fixture(used = 1) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-attempt-cap-')));
  const root = path.join(scratch, 'root'), evidence = path.join(scratch, 'evidence');
  fs.mkdirSync(path.join(evidence, 'history'), { recursive: true });
  atomicJson(path.join(root, 'control.json'), { state: 'active' });
  atomicJson(path.join(root, 'workers.json'), {});
  atomicJson(path.join(root, 'attempts.json'), { [ISSUE]: used });
  let clock = Date.parse('2026-11-27T00:00:00.000Z'), runs = 0;
  const pinsOf = attempt => path.join(root, 'dispatch', `${ISSUE}-a${attempt}`, 'pins.json');
  // One review round of an attempt: open findings as [key, weight]; an empty list is a clean round.
  const round = (attempt, open, extra = {}) => {
    if (!fs.existsSync(pinsOf(attempt))) atomicJson(pinsOf(attempt), { evidenceRoot: evidence });
    const findings = open.map(([key, weight]) => ({ key, weight, status: 'confirmed', file: 'a.mjs', line: 1, title: key }));
    atomicJson(path.join(evidence, 'history', `run-${++runs}.json`), { receipt: { producer: REVIEW_PRODUCER, pins: { file: pinsOf(attempt) },
      recordedAt: new Date(clock += 60_000).toISOString(), review: { outcome: open.length ? 'not-converged' : 'clean', spent: true, record: { findings } }, ...extra } });
  };
  // One QA pass at a head, in the real report format (certificate after its marker line): blocking bugs as item ids.
  const qa = (head, blocking, verdict = blocking.length ? 'failed' : 'passed') => {
    const file = path.join(root, 'qa', ISSUE, head, 'task-report.json');
    atomicJson(file, { certificate: `${QA_MARKER}\n${JSON.stringify({ scope: 'task', issue: ISSUE, head, verdict,
      bugs: blocking.map((item, n) => ({ id: `B${n}`, class: 'blocking', why: 'acceptance', item, summary: item })) })}` });
    const at = new Date(clock += 60_000); fs.utimesSync(file, at, at);
  };
  const spawnCheck = (extra = {}) => checkSpawnAvailability({ root, issue: ISSUE, ...extra });
  const setUsed = n => atomicJson(path.join(root, 'attempts.json'), { [ISSUE]: n });
  return { root, round, qa, spawnCheck, setUsed, cleanup: () => fs.rmSync(scratch, { recursive: true, force: true }) };
}

test('ATTEMPT_LIMIT warns and a new approach can start after three counted attempts', () => {
  const f = fixture(2);
  try {
    assert.equal(f.spawnCheck().used, 2);
    f.setUsed(3);
    for (const extra of [{}, { approach: CHANGED }])
      assert.match(f.spawnCheck(extra).warnings.join(' '), /ATTEMPT_LIMIT.*3 counted/);
    const raise = spawnSync(process.execPath, [script, 'raise', '--root', f.root, '--issue', ISSUE, '--reason', 'r'], { encoding: 'utf8' });
    assert.notEqual(raise.status, 0); assert.match(raise.stderr, /Usage: attempt-cap\.mjs show/);
    // An attempt-cap-raises.json of an older pack is ignored.
    atomicJson(path.join(f.root, 'attempt-cap-raises.json'), { [ISSUE]: [{ number: 1, reason: 'r', recordedAt: new Date().toISOString(), cap: 9, ownerWords: 'да' }] });
    assert.match(f.spawnCheck().warnings.join(' '), /ATTEMPT_LIMIT/);
    const shown = spawnSync(process.execPath, [script, 'show', '--root', f.root, '--issue', ISSUE], { encoding: 'utf8' });
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stderr, /ATTEMPT_LIMIT/);
    assert.deepEqual(JSON.parse(shown.stdout), { issue: ISSUE, used: 3, counted: 3, uncounted: 0, limit: 3, exhausted: true });
  } finally { f.cleanup(); }
});

test('a stalled pass permits continuation and only a changed approach counts', () => {
  const f = fixture();
  try {
    f.round(1, [['k1', 'P2']]);
    assert.equal(f.spawnCheck().uncounted, 'без смены подхода');
    assert.equal(f.spawnCheck({ approach: CHANGED }).uncounted, null);
    for (const approach of [{ changed: true, reason: ' ' }, { changed: true, reason: 'two\nlines' }, { changed: 'yes', reason: 'r' }, { changed: true }])
      assert.throws(() => f.spawnCheck({ approach }), /approach must be \{changed: true, reason\}/);
    f.round(1, [['k1', 'P1']]);
    assert.equal(f.spawnCheck().used, 1, 'a P1 finding is a critical defect');
    f.round(1, []);
    f.qa('a'.repeat(40), []);
    assert.equal(f.spawnCheck().used, 1, 'nothing stalled');
  } finally { f.cleanup(); }
  const g = fixture();
  try {
    g.round(1, []);
    g.qa('b'.repeat(40), [], 'unverified');
    assert.equal(g.spawnCheck().uncounted, 'без смены подхода');
    g.qa('c'.repeat(40), ['item-1']);
    assert.equal(g.spawnCheck().used, 1, 'a blocking QA bug is a critical defect');
  } finally { g.cleanup(); }
  const h = fixture();
  try {
    h.round(1, [['k1', 'P2']]); h.qa('d'.repeat(40), []);
    assert.equal(h.spawnCheck().used, 1, 'a passed QA after the review leaves no stalled pass');
  } finally { h.cleanup(); }
});

test('progressStop warns on blockers that do not decrease, repeat or make the change oversized', () => {
  const f = fixture();
  try {
    f.round(1, [['k1', 'P1'], ['k2', 'P1']]); f.round(1, [['k3', 'P1']]); f.qa('a'.repeat(40), ['item-1']);
    assert.equal(f.spawnCheck().used, 1, '2, 1, 2: one decrease');
    f.round(1, [['k3', 'P0']]);
    assert.match(f.spawnCheck().warnings.join(' '), /progressStop: open blockers did not decrease over the last two passes \(1, 2, 2\)/);
    assert.equal(f.spawnCheck({ approach: CHANGED }).used, 1);
  } finally { f.cleanup(); }
  const g = fixture();
  try {
    g.round(1, [['k1', 'P1'], ['k2', 'P1'], ['k3', 'P1']]); g.round(1, [['k1', 'P1'], ['k2', 'P1']]); g.round(1, [['k1', 'P1']]);
    assert.match(g.spawnCheck().warnings.join(' '), /progressStop: blocker k1 came back twice/);
  } finally { g.cleanup(); }
  const h = fixture();
  try {
    // Legacy receipt carrying only `oversized: true` (no `reasons` array) stays readable.
    h.round(1, [], { size: { lines: 500, files: 10, taskChanges: 0, oversized: true } });
    assert.match(h.spawnCheck().warnings.join(' '), /progressStop: предупреждение по размеру: прежний флаг oversized/);
    assert.equal(h.spawnCheck().used, 1, 'size warning never blocks the next attempt');
  } finally { h.cleanup(); }
});

test('MONO-977: review line and progressStop report forecast/actual and warn separately above 600 lines, 50 files, or 2 task changes without blocking', () => {
  const head = 'a'.repeat(40), base = 'b'.repeat(40);
  const receipt = size => ({ producer: REVIEW_PRODUCER, head, base, risk: 'standard', review: { outcome: 'clean', round: 1, limit: 1, successors: [] },
    consistency: { passed: true, error: null }, verification: { exitCode: null }, workerVerification: { head, exitCode: 0 }, size });

  // Boundary: 600 lines (L), 50 files, 2 task changes -> no warning; forecast & actual always shown.
  const atLimit = validatePreflight(receipt({ lines: 600, testLines: 240, testShare: 40, files: 50, taskChanges: 2, forecast: 'L', actual: 'L', reasons: [], oversized: false }), head, base);
  assert.match(atLimit, /; Размер: прогноз L, факт 600 строк \(тесты 40%\), L$/);
  assert.doesNotMatch(atLimit, /предупреждение по размеру/);

  // MONO-1169: the lines warning starts above the 600-line target; «больше XL» is named only above 1000.
  const lineEntry = lines => [{ path: 'src/a.mjs', lines, binary: false }];
  assert.deepEqual([600, 601, 1000].map(lines => summarizeEntries(lineEntry(lines)).reasons), [[], ['lines'], ['lines']]);
  const overTarget = validatePreflight(receipt({ lines: 601, testLines: 0, testShare: 0, files: 1, taskChanges: 0, forecast: 'L', actual: 'L', reasons: ['lines'], oversized: true }), head, base);
  assert.match(overTarget, /; Размер: прогноз L, факт 601 строк \(тесты 0%\), L; предупреждение по размеру: строк 601 > 600$/);
  // A size warning never hides a returning blocker.
  const stuck = Array.from({ length: 3 }, () => ({ kind: 'review', size: { lines: 700, files: 1, taskChanges: 0, reasons: ['lines'] }, blockers: [{ id: 'same', critical: true }] }));
  assert.match(progressStop(stuck), /open blockers did not decrease/);

  // 1001 lines -> «больше XL» and lines warning only.
  const overLines = validatePreflight(receipt({ lines: 1001, testLines: 300, testShare: 30, files: 10, taskChanges: 0, forecast: 'XL', actual: 'больше XL', reasons: ['lines'], oversized: true }), head, base);
  assert.match(overLines, /; Размер: прогноз XL, факт 1001 строк \(тесты 30%\), больше XL; предупреждение по размеру: строк 1001 > 600 \(больше XL\)$/);

  // AE3: 150 lines in 40 files -> silent on both lines and files (threshold 50).
  const ae3 = validatePreflight(receipt({ lines: 150, testLines: 75, testShare: 50, files: 40, taskChanges: 0, forecast: 'S', actual: 'S', reasons: [], oversized: false }), head, base);
  assert.match(ae3, /; Размер: прогноз S, факт 150 строк \(тесты 50%\), S$/);
  assert.doesNotMatch(ae3, /предупреждение по размеру/);

  // 150 lines in 51 files -> files warning only (not lines).
  const overFiles = validatePreflight(receipt({ lines: 150, testLines: 75, testShare: 50, files: 51, taskChanges: 0, forecast: 'S', actual: 'S', reasons: ['files'], oversized: true }), head, base);
  assert.match(overFiles, /; Размер: прогноз S, факт 150 строк \(тесты 50%\), S; предупреждение по размеру: файлов 51 > 50$/);
  assert.doesNotMatch(overFiles, /строк 150/);

  // Combination of all three reasons on a projectless task (`forecast: null` -> «прогноза нет»).
  const comboSize = { lines: 1001, testLines: 0, testShare: 0, files: 51, taskChanges: 3, forecast: null, actual: 'больше XL', reasons: ['lines', 'files', 'taskChanges'], oversized: true };
  const comboLine = validatePreflight(receipt(comboSize), head, base);
  assert.match(comboLine, /; Размер: прогноза нет, факт 1001 строк \(тесты 0%\), больше XL; предупреждение по размеру: строк 1001 > 600 \(больше XL\), файлов 51 > 50, смен задачи 3 > 2$/);

  // progressStop carries the exact same reason list and never blocks spawnCheck.
  const f = fixture();
  try {
    f.round(1, [], { size: comboSize });
    const check = f.spawnCheck();
    assert.match(check.warnings.join(' '), /progressStop: предупреждение по размеру: строк 1001 > 600 \(больше XL\), файлов 51 > 50, смен задачи 3 > 2/);
    assert.equal(check.used, 1, 'next attempt remains permitted');
  } finally { f.cleanup(); }

  // Task without forecast (issue-only).
  const projectlessOk = validatePreflight(receipt({ lines: 600, testLines: 120, testShare: 20, files: 12, taskChanges: 0, forecast: null, actual: 'L', reasons: [], oversized: false }), head, base);
  assert.match(projectlessOk, /; Размер: прогноза нет, факт 600 строк \(тесты 20%\), L$/);
  assert.doesNotMatch(projectlessOk, /предупреждение по размеру/);

  // Legacy receipt with only `{ lines, files, taskChanges, oversized }` still renders cleanly.
  const legacy = validatePreflight(receipt({ lines: 500, files: 12, taskChanges: 3, oversized: true }), head, base);
  assert.match(legacy, /; Размер: прогноза нет, факт 500 строк, M; предупреждение по размеру: смен задачи 3 > 2$/);
});

for (const [cause, message] of [['other', 'progress ended'], ['rate-limit', 'HTTP 429 Too Many Requests']])
test(`MONO-623: ${cause} resumes after one minute and parks without progress`, () => {
  const f = fixture(3);
  try {
    f.round(3, []);
    const log = path.join(f.root, 'worker.jsonl'), worktree = path.join(f.root, 'worktree');
    fs.mkdirSync(worktree);
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: worktree });
    git('init', '-q'); git('commit', '-qm', 'start', '--allow-empty');
    fs.writeFileSync(log, JSON.stringify({ type: 'error', message }) + '\n');
    const death = (pid, now) => recordWorkerDeath(f.root, { issue: ISSUE, attempt: 3, pid, log, worktree, procStart: String(pid) }, now);
    assert.equal(death(1, 1000).retryAt, 61_000);
    assert.equal(death(1, 9000).at, 1000, 'watcher polling does not count the same process twice');
    // MONO-1245: an overload or a short 429 uses all three pauses before it parks; any other cause parks on its second death.
    const transient = cause === 'rate-limit';
    assert.equal(death(2, 62_000).retryAt, transient ? 362_000 : null);
    if (transient) assert.deepEqual([death(21, 400_000).retryAt, death(22, 1_400_000).retryAt], [1_300_000, null]);
    assert.match(DEATH_EXITS, /resume.mjs.*retire.mjs.*dispatch.mjs --approach-changed/);
    git('commit', '-qm', 'progress', '--allow-empty');
    assert.equal(death(3, 2_000_000).retryAt, transient ? 2_060_000 : 2_900_000);
    assert.equal(f.spawnCheck().uncounted, `attempt 3: cause=${cause}`);
    assert.equal(f.spawnCheck({ approach: CHANGED }).uncounted, null);
    atomicJson(uncountedFile(f.root), { [ISSUE]: [{ attempt: 4, reason: f.spawnCheck().uncounted }] });
    f.setUsed(4);
    assert.equal(f.spawnCheck().cap.counted, 3);
    assert.match(RESUME_RECONCILIATION, /найди уже сделанное/);
  } finally { f.cleanup(); }
});

for (const progress of ['none', 'commit', 'report', 'Linear', 'different cause'])
test('MONO-677: watcher records deaths before thread.started with ' + progress, () => {
  const f = fixture();
  try {
    f.round(1, []);
    const log = path.join(f.root, 'logs', ISSUE + '-mono-deliver-a1.jsonl'), worktree = path.join(f.root, 'worktree');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.mkdirSync(worktree);
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: worktree });
    git('init', '-q'); git('commit', '-qm', 'start', '--allow-empty');
    const watcher = fileURLToPath(new URL('./watch-workers.mjs', import.meta.url));
    const failure = JSON.stringify({ type: 'error', message: 'HTTP 429 Too Many Requests' }) + '\n';
    const entry = { issue: ISSUE, stage: 'mono-deliver', transport: 'codex-cli', attempt: 1, packVersion: 'test', surfaceRevision: 6,
      thread_id: null, spawned_at: new Date(Date.now() - 300_000).toISOString(), gates: ['identity'], log, worktree };
    const scan = (pid, logOffset) => {
      atomicJson(path.join(f.root, 'workers.json'), { [ISSUE]: { ...entry, pid, logOffset } });
      const result = spawnSync(process.execPath, [watcher, '--root', f.root, '--once'], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const exitedPid = () => spawnSync(process.execPath, ['-e', 'process.exit(1)']).pid;
    fs.writeFileSync(log, failure);
    const firstPid = exitedPid();
    assert.match(scan(firstPid, 0), /EVENT:spawn-fail .*cause=rate-limit; resume.mjs on the same attempt at /);
    const [first] = workerDeaths(f.root, ISSUE, 1);
    assert.equal(first.retryAt - first.at, 60_000);
    scan(firstPid, 0);
    assert.deepEqual(workerDeaths(f.root, ISSUE, 1), [first]);

    if (progress === 'commit') git('commit', '-qm', 'progress', '--allow-empty');
    if (progress === 'report') atomicJson(path.join(f.root, 'reports', ISSUE + '-phase-code.json'), { issue: ISSUE, attempt: 1 });
    if (progress === 'Linear') {
      const event = (tool, result) => JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call',
        server: 'linear', status: 'completed', tool, result: { structured_content: result } } }) + '\n';
      const issue = { id: '4994fc52-1df5-452c-9a25-bb5bd8d140a9', identifier: ISSUE, entityName: 'Issue', status: { name: 'In Review' } };
      fs.appendFileSync(log, event('UpdateIssue', issue) + event('RetrieveEntities', { entities: [issue] }));
    }
    const logOffset = fs.statSync(log).size;
    if (progress !== 'different cause') fs.appendFileSync(log, failure);
    const second = scan(exitedPid(), logOffset);
    const deaths = workerDeaths(f.root, ISSUE, 1);
    assert.equal(deaths.length, 2);
    if (progress === 'none') {
      assert.doesNotMatch(second, /EVENT:parked/);
      assert.equal(deaths[1].retryAt - deaths[1].at, 300_000);
      for (const parks of [false, true]) {
        const offset = fs.statSync(log).size;
        fs.appendFileSync(log, failure);
        const next = scan(exitedPid(), offset), row = workerDeaths(f.root, ISSUE, 1).at(-1);
        assert.equal(row.retryAt === null ? null : row.retryAt - row.at, parks ? null : 900_000);
        assert.equal(/EVENT:parked .*reason=needs-decision cause=rate-limit repeated without progress; continue on another model: .*--exhausted 'codex'/.test(next), parks);
      }
    } else {
      assert.doesNotMatch(second, /EVENT:parked/);
      assert.match(second, /EVENT:spawn-fail .*resume.mjs on the same attempt at /);
      assert.equal(deaths[1].retryAt - deaths[1].at, progress === 'different cause' ? 300_000 : 60_000);
    }
    assert.equal(deaths[1].cause, progress === 'different cause' ? 'other' : 'rate-limit');
  } finally { f.cleanup(); }
});

test('MONO-1245: overload and a short 429 share one count, and a spent limit parks at once with its reset', () => {
  const f = fixture();
  try {
    f.round(1, []);
    const log = path.join(f.root, 'logs', ISSUE + '-mono-deliver-a1.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const error = message => JSON.stringify({ type: 'error', message }) + '\n';
    let pid = 0;
    const death = message => { fs.writeFileSync(log, error(message)); return recordWorkerDeath(f.root, { issue: ISSUE, attempt: 1, pid: ++pid, log }, 1000); };
    const busy = 'Selected model is at capacity.', short = 'HTTP 429 Too Many Requests';
    assert.deepEqual([busy, short, busy, short].map(message => death(message).retryAt), [61_000, 301_000, 901_000, null]);
    const quota = 'Individual quota reached. Resets in 57h5m16s.';
    const spent = death(quota);
    assert.deepEqual([spent.cause, spent.retryAt, spent.resetsAt], ['usage-limit', null, 1000 + 205_516_000]);
    assert.equal(f.spawnCheck().uncounted, 'attempt 1: cause=usage-limit');

    const watcher = fileURLToPath(new URL('./watch-workers.mjs', import.meta.url));
    const scan = message => {
      fs.writeFileSync(log, error(message));
      atomicJson(path.join(f.root, 'workers.json'), { [ISSUE]: { issue: ISSUE, stage: 'mono-deliver', transport: 'codex-cli', attempt: 1, packVersion: 'test', surfaceRevision: 6,
        thread_id: null, spawned_at: new Date(Date.now() - 300_000).toISOString(), gates: ['identity'], log, worktree: f.root, logOffset: 0, pid: spawnSync(process.execPath, ['-e', '']).pid } });
      const result = spawnSync(process.execPath, [watcher, '--root', f.root, '--once'], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const named = scan(quota), row = workerDeaths(f.root, ISSUE, 1).at(-1);
    assert.match(named, new RegExp(`EVENT:parked .*reason=needs-decision cause=usage-limit resets ${new Date(row.resetsAt).toISOString()}; continue on another model: node `));
    const steps = ["stop.mjs' MONO-900 --root", "retire.mjs' --root", "--attempt '1' --mode 'retry'", "dispatch.mjs' --issue 'MONO-900'", "--snapshot '<snapshot>' --exhausted 'codex@", "'; or resume.mjs"];
    const places = steps.map(step => named.indexOf(step));
    assert.ok(places[0] > 0 && places.every((place, index) => !index || place > places[index - 1]), named);
    atomicJson(path.join(f.root, 'dispatch', `${ISSUE}-a1`, 'spawn.json'), { dispatchArgs: { issue: ISSUE, root: f.root, config: '/c.json', snapshot: '/s', 'owner-comments': '/gone.json', 'live-run': true, exhausted: 'claude', 'approach-changed': 'once' } });
    const other = path.join(f.root, 'dispatch', 'MONO-901-a1');
    fs.mkdirSync(other, { recursive: true });
    atomicJson(path.join(other, 'pins.json'), { modelRoutes: { workerTransport: 'claude-cli' } });
    // The attempt started 5 minutes ago: only a reset since then frees Claude; an older one says nothing about its new limit.
    for (const [minutesAgo, engines] of [[null, 'claude,codex'], [60, 'claude,codex'], [1, 'codex'], [-60, 'claude,codex']]) {
      if (minutesAgo !== null) atomicJson(path.join(other, 'worker-deaths.json'), [{ cause: 'usage-limit', resetsAt: Date.now() - minutesAgo * 60_000 }]);
      const event = scan(quota), reset = new Date(workerDeaths(f.root, ISSUE, 1).at(-1).resetsAt).toISOString();
      assert.ok(event.includes(`--config '/c.json' --snapshot '/s' --owner-comments '<fresh owner-comments>' --live-run --exhausted '${engines}@${reset}'; or`), event);
    }
    // MONO-1259: a refusal without a reset time leaves the engine in the command without one.
    assert.match(scan('You hit your spend cap'), /cause=usage-limit reset time unknown; continue on another model: .* --exhausted 'claude,codex'; or/);
    assert.match(scan("You've hit your usage limit."), /cause=usage-limit reset time unknown; continue on another model/);
  } finally { f.cleanup(); }
});

test('MONO-1259: a resume with a root that does not exist refuses and creates nothing', async () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-no-root-'))), root = path.join(scratch, 'root');
  try {
    await assert.rejects(resumeWorker({ root, issue: ISSUE, resumeFile: path.join(scratch, 'resume.md') }), /no resumable delivery thread/);
    assert.deepEqual(fs.readdirSync(scratch), []);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('MONO-1268: after the Mono folder moved, resume names a new attempt instead of a start that cannot reach the review', async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-stranded-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const old = path.join(home, '.mono-agent-workflow'), root = path.join(old, 'orchestrator/demo'), moved = path.join(home, '.mono/orchestrator/demo');
  const pack = path.join(home, 'pack'), rounds = path.join(root, 'consumed', `${ISSUE}-a1`, 'rounds');
  fs.mkdirSync(path.join(pack, 'scripts'), { recursive: true });
  atomicJson(path.join(root, 'control.json'), { state: 'active' });
  atomicJson(path.join(root, 'dispatch', `${ISSUE}-a1`, 'spawn.json'), { dispatchArgs: { issue: ISSUE, root, config: '/c.json',
    snapshot: path.join(old, 'decisions/s'), 'skills-root': path.join(pack, 'skills'), risk: 'tiny', 'approach-changed': 'once' } });
  atomicJson(path.join(root, 'workers.json'), { [ISSUE]: { issue: ISSUE, stage: 'mono-deliver', transport: 'claude-cli', attempt: 1, packVersion: '0.92.0',
    surfaceRevision: 6, packRoot: pack, thread_id: 'thread', pid: spawnSync(process.execPath, ['-e', '']).pid } });
  const round = (ordinal, gate) => {
    const id = { ordinal, collectionId: `c${ordinal}`, requestDigest: 'd' };
    atomicJson(path.join(rounds, `${ordinal}.json`), id);
    atomicJson(path.join(rounds, `${ordinal}.result.json`), { ...id, status: 'done', gate });
  };
  // An attempt that may go on is stopped by the next check: this fixture has no launch pins.
  const goesOn = /missing launch pins/, stranded = /a1 started on Mono 0\.92\.0, which cannot request a review/;
  const refuses = (reason, folder = moved, extra = {}) => assert.rejects(resumeWorker({ root: folder, issue: ISSUE, resumeFile: '/r.md', ...extra }), reason);
  await refuses(goesOn, root);
  fs.renameSync(old, path.join(home, '.mono')); fs.symlinkSync('.mono', old);
  for (const folder of [moved, root]) await refuses(error => {
    assert.match(error.message, stranded);
    const [retire, dispatch] = error.message.split(': node ')[1].split(' && node ');
    assert.ok(retire.endsWith(`retire.mjs' --root '${moved}' --issue '${ISSUE}' --attempt '1' --mode 'retry'`), retire);
    assert.ok(dispatch.endsWith(`dispatch.mjs' --issue '${ISSUE}' --root '${moved}' --config '/c.json' --snapshot '${path.join(home, '.mono/decisions/s')}' ` +
      `--skills-root '${fileURLToPath(new URL('../skills', import.meta.url))}' --risk 'tiny'`), dispatch);
    return true;
  }, folder);
  round(1, 'gate preflight: fail: open findings'); await refuses(stranded);
  round(2, 'gate preflight: pass: review clean'); await refuses(goesOn);
  await refuses(stranded, moved, { reviewRetry: true });
  round(3, 'gate preflight: fail: open findings'); await refuses(stranded);
  fs.writeFileSync(path.join(pack, 'scripts/mono-home.mjs'), ''); await refuses(goesOn);
});

test('MONO-623: a Linear write counts only with a matching read-back', () => {
  const call = (tool, data) => JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', server: 'linear', tool,
    status: 'completed', result: { structured_content: data } } });
  const issueUuid = '4994fc52-1df5-452c-9a25-bb5bd8d140a9';
  const comment = { id: 'external-1', body: 'confirmed state', entityName: 'Comment' };
  const write = call('PostComment', comment);
  assert.deepEqual(confirmedLinearWrites(write, ISSUE), []);
  assert.deepEqual(confirmedLinearWrites([write, call('RetrieveEntities', { entities: [{ id: issueUuid, identifier: ISSUE, entityName: 'Issue', comments: { items: [{ ...comment, body: 'old' }], page: { offset: 0, hasMore: false } } }] })].join('\n'), ISSUE), []);
  assert.equal(confirmedLinearWrites([write, call('RetrieveEntities', { entities: [{ id: issueUuid, identifier: ISSUE, entityName: 'Issue', comments: { items: [comment], page: { offset: 0, hasMore: false } } }] })].join('\n'), ISSUE).length, 1);
});

function claudeLinearExchange(name, id, input, output) {
  return [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: JSON.stringify(output) }] }] } },
  ].map(event => JSON.stringify(event)).join('\n') + '\n';
}

for (const readBack of ['matching', 'missing', 'stale'])
test(`MONO-678: recorded Claude connector comment with ${readBack} read-back between identical deaths`, () => {
  const f = fixture();
  try {
    f.round(1, []);
    const log = path.join(f.root, 'claude.jsonl');
    const failure = JSON.stringify({ type: 'error', message: 'HTTP 429 Too Many Requests' }) + '\n';
    const death = (pid, logOffset, now) => recordWorkerDeath(f.root, { issue: ISSUE, attempt: 1, pid, log, logOffset }, now);
    fs.writeFileSync(log, failure);
    assert.equal(death(1, 0, 1000).retryAt, 61_000);

    const recorded = fs.readFileSync(new URL('./fixtures/claude-linear-progress/connector-comment.jsonl', import.meta.url), 'utf8');
    const events = recorded.trimEnd().split('\n');
    if (readBack === 'missing') events.pop();
    if (readBack === 'stale') {
      const event = JSON.parse(events.at(-1));
      const content = event.message.content[0].content[0];
      const result = JSON.parse(content.text);
      result.entities[0].comments.items[0].body = 'Old comment';
      content.text = JSON.stringify(result);
      events[events.length - 1] = JSON.stringify(event);
    }
    fs.appendFileSync(log, events.join('\n') + '\n' + failure);
    const second = death(2, Buffer.byteLength(failure), 62_000);
    assert.equal(second.cause, 'rate-limit');
    assert.equal(second.retryAt, readBack === 'matching' ? 122_000 : 362_000);
  } finally { f.cleanup(); }
});

test('MONO-678: issue read-back accepts a UUID with the matching Linear identifier', () => {
  const issue = { id: '4994fc52-1df5-452c-9a25-bb5bd8d140a9', identifier: ISSUE, entityName: 'Issue', status: { name: 'In Review' }, updatedAt: '2026-12-10T12:00:00Z' };
  const write = (result) => claudeLinearExchange('mcp__linear__UpdateIssue', 'write', { id: issue.id, state: issue.status.name }, result);
  const read = (result) => claudeLinearExchange('mcp__linear__RetrieveEntities', 'read', { queries: [{ entityType: 'Issue', id: issue.id }] }, { entities: [result] });
  const confirmed = confirmedLinearWrites(write(issue) + read(issue), ISSUE);
  assert.equal(confirmed.length, 1);
  for (const mismatch of [
    { identifier: 'MONO-901' },
    { id: '1b655064-eb34-489c-b99a-5c4ad60623dd' },
    { status: { name: 'In Progress' } },
    { updatedAt: '2026-12-10T12:01:00Z' },
  ]) assert.deepEqual(confirmedLinearWrites(write(issue) + read({ ...issue, ...mismatch }), ISSUE), []);
});

test('several blocking bugs on one item in one pass are not a returned blocker (MONO-505)', () => {
  const qa = n => ({ kind: 'qa', at: `2026-11-27T0${n}:00:00Z`, stalled: true, blockers: [1, 2, 3].map(() => ({ id: 'qa:AC-1', critical: true })) });
  assert.equal(progressStop([qa(1)]), null);
  assert.equal(progressStop([qa(1), { kind: 'qa', at: '2026-11-27T02:00:00Z', stalled: true, blockers: [{ id: 'qa:AC-1', critical: true }] }]), null);
});

test('MONO-1247: a dispatch on a spare model tells what the earlier attempts recorded', () => {
  const f = fixture();
  try {
    const models = (worker, review = 'Astra') => ({ worker, review }), standard = packDefaults().models.roles['worker-default'];
    const ids = { Opus: standard.claude.model, Astra: 'gpt-astra', Neon: 'gemini-neon-high' };
    const log = attempt => path.join(f.root, 'logs', `${ISSUE}-a${attempt}.jsonl`);
    const past = (attempt, { worker, review = 'Astra', stop, by = 'orchestrator', death, own }) => {
      const entry = { issue: ISSUE, attempt, pid: 7, procStart: `start ${attempt}`, transport: { Opus: 'claude-cli', Astra: 'codex-cli', Neon: 'agy-cli' }[worker], model: ids[worker], log: log(attempt), ...(stop ? { stopRequested: { reason: stop, by } } : {}),
        modelRoutes: { roles: { 'code-review': { model: ids[review] } } } };
      atomicJson(path.join(f.root, 'consumed', `${ISSUE}-a${attempt}`, 'retired/entry.json'), entry);
      atomicJson(path.join(f.root, 'dispatch', `${ISSUE}-a${attempt}`, 'worker-deaths.json'), death ? [{ instance: `7:start ${attempt}`, cause: death }] : []);
      atomicJson(path.join(f.root, 'dispatch', `${ISSUE}-a${attempt}`, 'spawn.json'), own ? { ownModels: own } : {});
    };
    const next = (attempt, now, own = models('Opus')) => continuation({ root: f.root, issue: ISSUE, attempt, now, own });
    assert.deepEqual(['opus', ...Object.values(ids)].map(modelName), ['Opus', 'Opus', 'Astra', 'Neon']);
    assert.deepEqual([standard.claude.model, standard.gpt.model, standard.antigravity.model].map(modelName), ['Opus', 'GPT', 'Gemini']);
    assert.deepEqual(['gpt-latest', 'claude-latest', 'gemini-latest'].map(modelName), ['GPT', 'Claude', 'Gemini']);

    // A new task: only the line, and nothing at all when the flag moved no role.
    assert.deepEqual(next(1, models('Neon')), { model_line: 'Шла на Neon: у Opus кончился лимит' });
    assert.deepEqual(next(1, models('Opus', 'Neon')), { model_line: 'Проверка шла на Neon: у Astra кончился лимит; исполнитель Opus' });
    assert.deepEqual(next(1, models('Opus')), {});

    past(1, { worker: 'Opus', death: 'usage-limit', stop: 'other words' });
    assert.deepEqual(next(2, models('Astra', 'Neon')), { model_line: 'Начал на Opus, продолжил на Astra: у Opus кончился лимит',
      previous_attempt: 1, previous_model: 'Opus', previous_reason: 'у Opus кончился лимит', previous_log: log(1) });
    past(2, { worker: 'Astra', stop: 'capacity' });
    assert.equal(next(3, models('Neon')).model_line, 'Начал на Opus, продолжил на Astra: у Opus кончился лимит, затем на Neon: перегрузка у Astra');
    assert.equal(next(3, models('Astra')).model_line, 'Начал на Opus, продолжил на Astra: у Opus кончился лимит', 'a repeat on the same model adds nothing');
    past(1, { worker: 'Astra', stop: 'usage-limit', own: models('Opus') });
    assert.equal(next(2, models('Neon')).model_line, 'Начал на Astra (у Opus кончился лимит), продолжил на Neon: у Astra кончился лимит');

    // Only the review moved: the spent limit is the reviewer's.
    past(1, { worker: 'Opus', stop: 'usage-limit' });
    const review = next(2, models('Opus', 'Neon'));
    assert.deepEqual([review.model_line, review.previous_model, review.previous_reason],
      ['Проверку перевели с Astra на Neon: у Astra кончился лимит; исполнитель прежний, Opus', 'Opus', 'у Astra кончился лимит']);

    past(2, { worker: 'Opus', review: 'Neon', death: 'usage-limit' });
    assert.equal(next(3, models('Astra', 'Neon')).model_line,
      'Проверку перевели с Astra на Neon: у Astra кончился лимит; исполнитель прежний, Opus. Затем исполнитель перешёл с Opus на Astra: у Opus кончился лимит');
    // The review's limit ended the attempt while the worker's own model came back.
    past(1, { worker: 'Astra', review: 'Neon', stop: 'usage-limit', own: models('Opus', 'Neon') });
    assert.equal(next(2, models('Opus', 'Astra'), { ...models('Opus', 'Neon'), exhausted: ['antigravity'] }).model_line,
      'Начал на Astra (у Opus кончился лимит), продолжил на Opus: у Neon кончился лимит');

    // retire.mjs's own stamp and an unknown death are not a reason; the orchestrator's words are.
    past(1, { worker: 'Opus', stop: 'retire:retry', by: 'retire', death: 'other' });
    assert.equal(next(2, models('Astra')).previous_reason, 'причина не записана');
    past(1, { worker: 'Opus', stop: 'Лимит\nдо вечера.' });
    assert.equal(next(2, models('Astra')).model_line, 'Начал на Opus, продолжил на Astra: Лимит до вечера');

    const template = fs.readFileSync(path.join(path.dirname(script), '../../skills/orchestrator/templates/orchestrator-dispatch.md'), 'utf8');
    const values = Object.fromEntries([...template.matchAll(/\{\{(\w+)\}\}/g)].map(([, key]) => [key, `<${key}>`]));
    const { previous_attempt: _a, previous_model: _m, previous_reason: _r, previous_log: _l, model_line: _line, ...plain } = values;
    const before = template.replace(/<!-- continuation:start -->[\s\S]*<!-- model-line:end -->\n/, '');
    assert.equal(renderDispatch(template, plain), renderDispatch(before, plain), 'without the flag the dispatch is the same byte for byte');
    const fresh = renderDispatch(template, { ...plain, model_line: 'L' });
    assert.ok(fresh.includes('## Строка для итогов') && !fresh.includes('## Продолжение'));
  } finally { f.cleanup(); }
});

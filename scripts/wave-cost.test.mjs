import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from './test-fixtures/shard.mjs';
import { claudeLogReader, readWorkerLog } from './legacy-worker-logs.mjs';

function measure(events) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-127-cost-'));
  try {
    fs.mkdirSync(path.join(root, 'logs'));
    fs.writeFileSync(path.join(root, 'logs/MONO-999-mono-deliver-a1.jsonl'),
      events.map(event => JSON.stringify(event)).join('\n') + '\n');
    const output = execFileSync(process.execPath, ['scripts/wave-cost.mjs', 'MONO-999', '--root', root], { encoding: 'utf8' });
    return { result: JSON.parse(output.slice(0, output.lastIndexOf('\nЦена волны'))), output };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('attempt log without usage is unavailable and the wave total is incomplete (AE17)', () => {
  const { result, output } = measure([{ type: 'thread.started', thread_id: 'fixture' }]);
  assert.equal(result.worker.complete, false);
  assert.match(result.worker.attempts[0].usage_status, /^unavailable:/);
  assert.equal(result.worker.attempts[0].usage, null);
  assert.equal(result.worker.usage, null);
  assert.equal(result.measurable_total, null);
  assert.notEqual(result.measurable_total_status, 'measured');
  assert.match(output, /итог неполный/);
});

test('attempt interrupted before final usage is incomplete (AE9)', () => {
  for (const priorUsage of [[], [{ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 3, output_tokens: 2 } }]]) {
    const { result, output } = measure([
      { type: 'thread.started', thread_id: 'fixture' }, ...priorUsage,
      { type: 'turn.started' },
      { type: 'item.started', item: { id: 'work', type: 'command_execution', command: 'node scripts/verify.mjs' } },
    ]);
    assert.equal(result.worker.complete, false);
    assert.match(result.worker.attempts[0].usage_status, /^incomplete:/);
    assert.notEqual(result.measurable_total_status, 'measured');
    assert.equal(result.worker.usage?.input_tokens ?? null, priorUsage.length ? 10 : null);
    assert.match(output, /итог неполный/);
  }
});

test('an explicitly measured zero stays measured', () => {
  const { result } = measure([{ type: 'turn.completed', usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } }]);
  assert.equal(result.worker.usage_status, 'measured');
  assert.equal(result.worker.usage.non_overlapping_total_tokens, 0);
});

test('a resumed completed turn does not erase missing usage from an interrupted turn', () => {
  const { result } = measure([
    { type: 'thread.started', thread_id: 'fixture' },
    { type: 'turn.started' },
    { type: 'thread.started', thread_id: 'fixture' },
    { type: 'turn.started' },
    { type: 'turn.completed', usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1 } },
  ]);
  assert.equal(result.worker.usage.input_tokens, 5);
  assert.match(result.worker.attempts[0].usage_status, /^incomplete:/);
  assert.equal(result.worker.complete, false);
  assert.notEqual(result.measurable_total_status, 'measured');
});

test('a log whose counters never decrease carries thread totals and is counted once', () => {
  const turn = (input, cached, output) => ({ type: 'turn.completed', usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } });
  const { result } = measure([
    { type: 'thread.started', thread_id: 'fixture' }, turn(100, 90, 10),
    { type: 'thread.started', thread_id: 'fixture' }, turn(250, 220, 25),
    { type: 'thread.started', thread_id: 'fixture' }, turn(400, 350, 40),
  ]);
  assert.equal(result.worker.attempts[0].counting, 'thread-total');
  assert.equal(result.worker.usage.input_tokens, 400);
  assert.equal(result.worker.usage.non_overlapping_total_tokens, 440);
  assert.equal(result.worker.usage_status, 'measured');
});

test('a log that reports each run separately is still summed', () => {
  const turn = (input, cached, output) => ({ type: 'turn.completed', usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } });
  const { result } = measure([turn(100, 90, 10), turn(500, 450, 30), turn(40, 30, 5)]);
  assert.equal(result.worker.attempts[0].counting, 'per-turn');
  assert.equal(result.worker.usage.input_tokens, 640);
  assert.equal(result.worker.usage.non_overlapping_total_tokens, 685);
});

function measureWithReceipts(envelopes) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-378-cost-'));
  try {
    const evidence = path.join(root, 'evidence');
    fs.mkdirSync(path.join(root, 'logs')); fs.mkdirSync(path.join(evidence, 'history'), { recursive: true });
    fs.writeFileSync(path.join(root, 'logs/MONO-999-mono-deliver-a1.jsonl'),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 } }) + '\n');
    const pins = (issue, name = 'pins.json') => ({ file: path.join(root, 'dispatch', `${issue}-a1`, name), digest: 'd'.repeat(64) });
    for (const [index, make] of envelopes.entries()) {
      const receipt = make(pins);
      fs.writeFileSync(path.join(evidence, 'history', `${receipt.runId ?? index}.json`), JSON.stringify({ receipt }));
    }
    const output = execFileSync(process.execPath, ['scripts/wave-cost.mjs', 'MONO-999', '--root', root, '--evidence-root', evidence], { encoding: 'utf8' });
    return { result: JSON.parse(output.slice(0, output.lastIndexOf('\nЦена волны'))), line: output.slice(output.lastIndexOf('\nЦена волны') + 1).trim() };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const codexUsage = { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50, reasoning_output_tokens: 10 };
const claudeUsage = { input_tokens: 10, cache_creation_input_tokens: 30, cache_read_input_tokens: 60, output_tokens: 5 };
const cost = (role, engine, usage) => ({ role, engine, model: `${engine}-model`, family: engine, attempt: 1, elapsedMs: 5, usage });
const round = (number, head, costs) => ({ number, head: head.repeat(40), base: 'b'.repeat(40), costs });
const receipt = (runId, pins, head, review) => ({ producer: 'gate-review-v3', recordedAt: `2026-11-11T00:00:0${runId.slice(1)}Z`, runId, pins, head: head.repeat(40), base: 'b'.repeat(40), review });

test('review cost comes from gate receipts and counts every round once', () => {
  const first = round(1, '1', [cost('reviewer', 'codex', codexUsage), cost('checker', 'claude', claudeUsage)]);
  const second = round(2, '2', [cost('reviewer', 'codex', codexUsage), { ...cost('checker', 'claude', null), failure: true }]);
  const record = rounds => ({ schemaVersion: 1, contractDigest: 'c'.repeat(64), rounds, round: rounds.at(-1) });
  const failed = [cost('reviewer', 'codex', codexUsage)];
  const { result, line } = measureWithReceipts([
    pins => receipt('r1', pins('MONO-999'), '1', { outcome: 'findings', spent: true, round: 1, record: record([first]) }),
    pins => receipt('r2', pins('MONO-999'), '2', { outcome: 'clean', spent: true, round: 2, record: record([first, second]) }),
    pins => receipt('r3', pins('MONO-999'), '2', { outcome: 'clean', spent: false, reusedFrom: 'r2', round: 2, record: record([first, second]) }),
    pins => receipt('r4', pins('MONO-999'), '3', { outcome: 'not-reviewed', spent: false, round: null, record: null, costs: failed, failures: [{ reason: 'offline', costs: failed }] }),
    pins => receipt('r5', pins('MONO-999', 'pins.v1.json'), '2', { outcome: 'clean', spent: true, round: 1, record: record([round(1, '2', [cost('reviewer', 'claude', claudeUsage)])]) }),
    pins => receipt('r7', pins('MONO-9999'), '5', { outcome: 'clean', spent: true, round: 1, record: record([round(1, '5', [cost('reviewer', 'codex', codexUsage)])]) }),
    pins => ({ ...receipt('r8', pins('MONO-999'), '6', { outcome: 'clean', spent: true, round: 1, record: record([round(1, '6', [cost('reviewer', 'codex', codexUsage)])]) }), producer: 'gate-review-v2' }),
  ]);
  assert.deepEqual(result.autoreview.receipts, { receipts: 5, rounds: 3, not_reviewed: 1, calls: 6, measured_calls: 5 });
  assert.deepEqual(result.autoreview.usage, { input_tokens: 3200, cached_input_tokens: 1320, cache_write_input_tokens: 60, output_tokens: 160,
    reasoning_output_tokens: 30, uncached_input_tokens: 1880, non_overlapping_total_tokens: 3360 });
  assert.equal(result.measurable_total.input_tokens, 3210);
  assert.match(line, /исполнитель 11, авто-ревью: кругов 3 \(не состоялось: 1\), 3 тыс\. токенов \(измерено 5 из 6 вызовов\), оркестратор/);
  assert.doesNotMatch(line, /проходов авто-ревью|unavailable:/);
});

test('a role call counts its boundary probe, and an unreadable probe leaves the call unmeasured', () => {
  const usage = { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50, reasoning_output_tokens: 10 };
  const probed = { ...cost('reviewer', 'codex', usage), boundary: { probeUsage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 1 } } };
  const broken = { ...cost('reviewer', 'codex', usage), boundary: { probeUsage: { input_tokens: 'many' } } };
  const { result } = measureWithReceipts([pins => receipt('r1', pins('MONO-999'), '1', { outcome: 'clean', spent: true, round: 1,
    record: { schemaVersion: 1, contractDigest: 'c'.repeat(64), rounds: [round(1, '1', [probed, broken])] } })]);
  assert.deepEqual(result.autoreview.receipts, { receipts: 1, rounds: 1, not_reviewed: 0, calls: 2, measured_calls: 1 });
  assert.equal(result.autoreview.usage.input_tokens, 2100);
  assert.equal(result.autoreview.usage.output_tokens, 105);
});
test('a record carried across a task change counts its earlier rounds once', () => {
  const first = round(1, '1', [cost('reviewer', 'codex', codexUsage)]), second = round(2, '2', [cost('reviewer', 'codex', codexUsage)]);
  const record = (digest, rounds) => ({ schemaVersion: 1, contractDigest: digest.repeat(64), rounds, round: rounds.at(-1) });
  const { result } = measureWithReceipts([
    pins => receipt('r1', pins('MONO-999'), '1', { outcome: 'not-converged', spent: true, round: 1, record: record('c', [first]) }),
    pins => receipt('r2', pins('MONO-999', 'pins.v1.json'), '2', { outcome: 'clean', spent: true, round: 2, record: record('e', [first, second]) }),
  ]);
  assert.deepEqual([result.autoreview.receipts.rounds, result.autoreview.receipts.calls], [2, 2]);
});
test('receipts without usage are unavailable, and an Issue without receipts keeps the helper-log wording', () => {
  const silent = measureWithReceipts([pins => receipt('r1', pins('MONO-999'), '1', { outcome: 'clean', spent: true, round: 1,
    record: { contractDigest: 'c'.repeat(64), rounds: [round(1, '1', [cost('reviewer', 'codex', null)])] } })]);
  assert.match(silent.result.autoreview.usage, /^unavailable: review receipts carry no token usage/);
  assert.match(silent.line, /авто-ревью: кругов 1, н\/д \(в квитанциях нет учёта\), оркестратор/);
  const legacy = measureWithReceipts([pins => receipt('r1', pins('MONO-9999'), '1', { outcome: 'clean', spent: true, round: 1,
    record: { contractDigest: 'c'.repeat(64), rounds: [round(1, '1', [cost('reviewer', 'codex', codexUsage)])] } })]);
  assert.equal(legacy.result.autoreview.receipts, undefined);
  assert.match(legacy.result.autoreview.usage, /^unavailable: autoreview helper output does not report token usage/);
  assert.match(legacy.line, /авто-ревью н\/д \(помощник не сообщает учёт\).*проходов авто-ревью н\/д \(вывод помощника не найден\)/);
});

test('MONO-1125: wave-cost reads unified mono-deliver.json (kind=phase, phase=ship) for green_pr time and review_rounds', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1125-cost-'));
  try {
    fs.mkdirSync(path.join(root, 'logs'));
    fs.mkdirSync(path.join(root, 'reports'));
    fs.writeFileSync(path.join(root, 'logs/MONO-999-mono-deliver-a1.jsonl'),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }) + '\n');
    fs.writeFileSync(path.join(root, 'ledger.md'), '## 2026-12-23\n- 2026-12-23T10:00:00Z MONO-999 DISPATCHED\n');
    // Intermediate code phase report must not be counted.
    fs.writeFileSync(path.join(root, 'reports/MONO-999-mono-deliver.json'), JSON.stringify({
      issue: 'MONO-999', stage: 'mono-deliver', attempt: 1, kind: 'phase', phase: 'code', sequence: 1,
      status: 'in-progress', publishedAt: '2026-12-23T10:05:00Z', review_rounds: 9,
    }));
    const midOut = execFileSync(process.execPath, ['scripts/wave-cost.mjs', 'MONO-999', '--root', root], { encoding: 'utf8' });
    const mid = JSON.parse(midOut.slice(0, midOut.lastIndexOf('\nЦена волны')));
    assert.match(mid.review_rounds_source, /^unavailable:/);
    assert.match(mid.intervals.sources.green_pr, /^unavailable:/);

    // Unified ship report with kind=phase, phase=ship provides both green_pr timestamp and review_rounds.
    fs.writeFileSync(path.join(root, 'reports/MONO-999-mono-deliver.json'), JSON.stringify({
      issue: 'MONO-999', stage: 'mono-deliver', attempt: 1, kind: 'phase', phase: 'ship', sequence: 2,
      status: 'green', phase_result: 'green', publishedAt: '2026-12-23T10:12:00Z', review_rounds: 2,
    }));
    const shipOut = execFileSync(process.execPath, ['scripts/wave-cost.mjs', 'MONO-999', '--root', root], { encoding: 'utf8' });
    const ship = JSON.parse(shipOut.slice(0, shipOut.lastIndexOf('\nЦена волны')));
    assert.equal(ship.review_rounds, 2);
    assert.equal(ship.intervals.dispatch_to_green_pr.seconds, 720);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-1168: wave-cost parses dispatch.mjs DISPATCHED/AUTO-MERGED ledger lines, keeps legacy format, and counts current packLayout paths', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1168-cost-'));
  try {
    fs.mkdirSync(path.join(root, 'logs'));
    fs.mkdirSync(path.join(root, 'reports'));
    const packFiles = [
      path.join(root, '.mono-agent-workflow/releases/e53aa8a4a50334ba2397b40b0019869909a31802/skills/delivery/SKILL.md'),
      path.join(root, '.mono-agent-workflow/releases/e53aa8a4a50334ba2397b40b0019869909a31802/references/artifact-rules.md'),
      path.join(root, '.claude/plugins/cache/mono-marketplace/mono/0.86.0/skills/ship/SKILL.md'),
      path.join(root, '.codex/plugins/cache/mono-marketplace/mono/0.86.0/templates/issue.md'),
      path.join(root, '.gemini/config/plugins/mono/references/lifecycle.md'),
      path.join(root, '.claude/skills/mono-implement/SKILL.md'),
    ];
    const repoFiles = [
      path.join(root, 'product-repo/AGENTS.md'),
      path.join(root, 'product-repo/references/notes.md'),
    ];
    for (const file of [...packFiles, ...repoFiles]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `# ${path.basename(file)}\n1234567890\n`);
    }
    const events = [
      ...[...packFiles, ...repoFiles].map(file => ({
        type: 'item.completed',
        item: { type: 'command_execution', command: `cat ${file}` },
      })),
      { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } },
    ];
    fs.writeFileSync(path.join(root, 'logs/MONO-999-mono-deliver-a1.jsonl'),
      events.map(e => JSON.stringify(e)).join('\n') + '\n');
    fs.writeFileSync(path.join(root, 'reports/MONO-999-mono-deliver.json'), JSON.stringify({
      issue: 'MONO-999', stage: 'mono-deliver', attempt: 1, kind: 'phase', phase: 'ship', sequence: 2,
      status: 'green', phase_result: 'green', publishedAt: '2026-12-24T01:12:00+08:00', review_rounds: 1,
    }));
    fs.writeFileSync(path.join(root, 'ledger.md'), [
      '## 2026-12-24',
      '- 2026-12-24T01:00:00+08:00 DISPATCHED MONO-999 a1: dispatch/MONO-999-a1/dispatch.md; pins abc',
      '- 2026-12-24T01:02:00+08:00 DISPATCHED MONO-9999 a1: dispatch/MONO-9999-a1/dispatch.md; pins def',
      '- 2026-12-24T01:05:00+08:00 MONO-1000 MERGED: mentions DISPATCHED MONO-999',
      '- 2026-12-24T01:20:00+08:00 AUTO-MERGED {"repo":"darkdepot/mono","issue":"MONO-999","pr":852}',
      '',
    ].join('\n'));

    const out = execFileSync(process.execPath, ['scripts/wave-cost.mjs', 'MONO-999', '--root', root], { encoding: 'utf8' });
    const parsed = JSON.parse(out.slice(0, out.lastIndexOf('\nЦена волны')));
    const line = out.slice(out.lastIndexOf('\nЦена волны') + 1).trim();
    assert.equal(parsed.orchestrator.ledger_entries, 2);
    assert.equal(parsed.intervals.sources.dispatch, 'ledger.md:2');
    assert.equal(parsed.intervals.dispatch_to_green_pr.seconds, 720);
    assert.equal(parsed.intervals.dispatch_to_merge.seconds, 1200);
    assert.match(line, /до зелёного PR 12 мин, до слияния 20 мин/);
    const expectedBytes = packFiles.reduce((sum, f) => sum + fs.statSync(f).size, 0);
    assert.equal(parsed.pack_reading.files.length, packFiles.length, JSON.stringify(parsed.pack_reading.files));
    assert.equal(parsed.pack_reading.total_bytes, expectedBytes);
    assert.doesNotMatch(line, /чтение пака ~0 токенов/);

    // Legacy ledger format still parses.
    fs.writeFileSync(path.join(root, 'ledger.md'), '## 2026-09-09\n- 10:00 (09.09) MONO-999 DISPATCHED: legacy\n- 10:15 (09.09) MONO-999 MERGED: legacy\n');
    fs.rmSync(path.join(root, 'reports/MONO-999-mono-deliver.json'));
    const legacyOut = execFileSync(process.execPath, ['scripts/wave-cost.mjs', 'MONO-999', '--root', root], { encoding: 'utf8' });
    const legacy = JSON.parse(legacyOut.slice(0, legacyOut.lastIndexOf('\nЦена волны')));
    assert.equal(legacy.intervals.dispatch_to_merge.seconds, 900);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-1168 r1: DISPATCHED lines with merged main or ship green tail never count as merge or green_pr', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1168-r1-cost-'));
  try {
    fs.mkdirSync(path.join(root, 'logs'));
    fs.writeFileSync(path.join(root, 'logs/MONO-999-mono-deliver-a1.jsonl'),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }) + '\n');
    const dispatches = [
      '## 2026-12-24',
      '- 2026-12-24T01:00:00Z DISPATCHED MONO-999 a1: dispatch/MONO-999-a1/dispatch.md; pins aaa; profile short; snapshot extracts',
      '- 2026-12-24T01:05:00Z DISPATCHED MONO-999 a2: dispatch/MONO-999-a2/dispatch.md; pins bbb; profile full; merged main 1111111 as 2222222; snapshot extracts; approach changed: retry after ship green',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(root, 'ledger.md'), dispatches);

    const beforeMergeOut = execFileSync(process.execPath, ['scripts/wave-cost.mjs', 'MONO-999', '--root', root], { encoding: 'utf8' });
    const beforeMerge = JSON.parse(beforeMergeOut.slice(0, beforeMergeOut.lastIndexOf('\nЦена волны')));
    const beforeLine = beforeMergeOut.slice(beforeMergeOut.lastIndexOf('\nЦена волны') + 1).trim();
    assert.match(String(beforeMerge.intervals.dispatch_to_merge), /^unavailable:/, JSON.stringify(beforeMerge.intervals));
    assert.match(String(beforeMerge.intervals.sources.merge), /^unavailable:/, JSON.stringify(beforeMerge.intervals.sources));
    assert.match(String(beforeMerge.intervals.dispatch_to_green_pr), /^unavailable:/, JSON.stringify(beforeMerge.intervals));
    assert.match(beforeLine, /до слияния н\/д/);

    fs.appendFileSync(path.join(root, 'ledger.md'),
      '- 2026-12-24T01:25:00Z AUTO-MERGED {"repo":"darkdepot/mono","issue":"MONO-999","pr":862}\n');
    const afterMergeOut = execFileSync(process.execPath, ['scripts/wave-cost.mjs', 'MONO-999', '--root', root], { encoding: 'utf8' });
    const afterMerge = JSON.parse(afterMergeOut.slice(0, afterMergeOut.lastIndexOf('\nЦена волны')));
    assert.equal(afterMerge.intervals.sources.dispatch, 'ledger.md:2');
    assert.equal(afterMerge.intervals.sources.merge, 'ledger.md:4');
    assert.equal(afterMerge.intervals.dispatch_to_merge.seconds, 1500);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('legacy-worker-logs parses real captured agy-cli stream-json fixture (usage, metadata, reads, command output)', () => {
  const fixtureLog = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/agy-stream-json.jsonl');
  const parsed = readWorkerLog(fixtureLog);
  assert.equal(parsed.transport.transport, 'agy-cli');
  assert.deepEqual(parsed.errors, []);

  const measured = parsed.transport.attemptUsage(parsed, 'agy-stream-json.jsonl');
  assert.equal(measured.status, 'measured');
  assert.equal(measured.complete, true);
  assert.equal(measured.turns, 2);
  assert.equal(measured.counting, 'thread-total');
  assert.deepEqual(measured.usage, {
    input_tokens: 28302 + 58065,
    cached_input_tokens: 58065,
    cache_write_input_tokens: 0,
    output_tokens: 792,
    reasoning_output_tokens: 596,
    uncached_input_tokens: 28302,
    non_overlapping_total_tokens: 28302 + 58065 + 792,
  });

  const metadata = parsed.events.map(({ value }) => parsed.transport.modelMetadata(value, 'agy.jsonl')).filter(Boolean);
  assert.deepEqual(metadata[0], { model: 'gemini-4-neon', effort: 'high', source: 'agy.jsonl' });
  assert.deepEqual(metadata[1], { model: 'gemini-4-neon-high', effort: 'high', source: 'agy.jsonl' });
  assert.deepEqual(
    parsed.transport.modelMetadata({ event: 'init', conversation_id: 'cid-1', init: { model: 'gemini-4-neon' } }, 'agy.jsonl'),
    { model: 'gemini-4-neon', effort: 'unavailable: effort is requested, not observed', source: 'agy.jsonl' },
  );

  const reads = parsed.events.map(({ value }) => parsed.transport.readingInputs(value)).filter(Boolean);
  assert.deepEqual(reads, [['/tmp/agy-fixture/sample.txt']]);
  const outputs = parsed.events.map(({ value }) => parsed.transport.commandOutput(value)).filter(Boolean);
  assert.deepEqual(outputs, ['Command exited with code 0.\n\nCommand output:\nhi-from-shell\r\n']);
});

test('legacy-worker-logs sums resumed Claude turns, normalizes caches, and keeps missing/interrupted data incomplete', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-claude-log-cost-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'logs'));
  const log = path.join(root, 'logs/MONO-999-mono-deliver-a1.jsonl');
  const threadId = '11111111-1111-4111-8111-111111111111';
  const instance = { type: 'mono.worker-instance', pid: 41, procStart: 'Mon Jan 1 00:00:00 2026' };
  const init = { type: 'system', subtype: 'init', session_id: threadId, model: 'claude-fixture' };
  const events = [instance, init];
  const result = {
    type: 'result', session_id: threadId, is_error: false,
    usage: { input_tokens: 10, cache_creation_input_tokens: 3, cache_read_input_tokens: 7, output_tokens: 5 },
  };
  const measureLog = values => {
    fs.writeFileSync(log, values.map(v => JSON.stringify(v)).join('\n') + '\n');
    return claudeLogReader.attemptUsage(claudeLogReader.readLog(log), 'fixture');
  };

  const complete = measureLog([...events, result, { ...instance, pid: 42 }, init, result]);
  assert.equal(complete.status, 'measured');
  assert.equal(complete.turns, 2);
  assert.equal(complete.counting, 'per-turn');
  assert.equal(complete.usage.input_tokens, 40);
  assert.equal(complete.usage.cached_input_tokens, 14);
  assert.equal(complete.usage.cache_write_input_tokens, 6);
  assert.equal(complete.usage.non_overlapping_total_tokens, 50);
  assert.match(measureLog([]).status, /^unavailable:/);
  assert.match(measureLog(events).status, /^incomplete:/);
  assert.match(measureLog([...events, result, { ...instance, pid: 42 }]).status, /^incomplete:/);
  assert.match(measureLog([...events, { ...instance, pid: 42 }, init, result]).status, /^incomplete:/);
  assert.match(measureLog([init, { ...result, usage: undefined }]).status, /^unavailable:/);

  const crash = {
    ...result, subtype: 'error_during_execution', is_error: true,
    usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
  };
  const crashed = measureLog([...events, crash]);
  assert.match(crashed.status, /^incomplete:/);
  assert.equal(crashed.usage, null);
  const recovered = measureLog([...events, result, { ...instance, pid: 42 }, init, crash, { ...instance, pid: 43 }, init, result]);
  assert.match(recovered.status, /^incomplete:/);
  assert.equal(recovered.complete, false);
  assert.equal(recovered.usage.input_tokens, 40);
  assert.match(measureLog([...events, { ...result, subtype: 'error_max_budget_usd', is_error: true }]).status, /^incomplete:/);

  fs.writeFileSync(log, [{ type: 'mono.launch', model_launch: { case: 'claude-cli' } }, ...events, result].map(v => JSON.stringify(v)).join('\n') + '\n');
  const output = execFileSync(process.execPath, ['scripts/wave-cost.mjs', 'MONO-999', '--root', root], { encoding: 'utf8' });
  const wave = JSON.parse(output.slice(0, output.lastIndexOf('\nЦена волны')));
  assert.equal(wave.worker.usage.input_tokens, 20);
  assert.equal(wave.worker.usage_status, 'measured');
});

test('orchestrator transcript turn mentioning multiple issues is not attributed to either issue', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-wave-cost-multi-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'logs'));
  for (const issue of ['MONO-999', 'MONO-1000']) {
    fs.writeFileSync(
      path.join(root, `logs/${issue}-mono-deliver-a1.jsonl`),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }) + '\n',
    );
  }
  const transcript = path.join(root, 'orchestrator.jsonl');
  const lines = [
    { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Check MONO-999 status' } },
    { type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 5, cache_write_input_tokens: 0, output_tokens: 3, reasoning_output_tokens: 1 } },
    { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Ignore MONO-9999' } },
    { type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 10 } },
  ];
  fs.writeFileSync(transcript, lines.map((e) => JSON.stringify(e)).join('\n') + '\n');

  const cleanOut = execFileSync(
    process.execPath,
    ['scripts/wave-cost.mjs', 'MONO-999', '--root', root, '--orchestrator-transcript', transcript],
    { encoding: 'utf8' },
  );
  const clean = JSON.parse(cleanOut.slice(0, cleanOut.lastIndexOf('\nЦена волны')));
  assert.equal(clean.orchestrator.usage.usage.input_tokens, 20);
  assert.equal(clean.orchestrator.usage.turns, 1);

  fs.appendFileSync(
    transcript,
    [
      { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'Compare MONO-999 with MONO-1000' } },
      { type: 'turn.completed', usage: { input_tokens: 500, cached_input_tokens: 100, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 10 } },
    ].map((e) => JSON.stringify(e)).join('\n') + '\n',
  );

  for (const issue of ['MONO-999', 'MONO-1000']) {
    const out = execFileSync(
      process.execPath,
      ['scripts/wave-cost.mjs', issue, '--root', root, '--orchestrator-transcript', transcript],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(out.slice(0, out.lastIndexOf('\nЦена волны')));
    const line = out.slice(out.lastIndexOf('\nЦена волны') + 1).trim();
    assert.match(String(parsed.orchestrator.usage), /^unavailable: orchestrator transcript has a multi-Issue turn/);
    assert.match(line, /оркестратор н\/д \(ход затрагивает несколько задач\)/);
  }
});

import { copyPluginFixture } from './plugin-fixture.mjs';
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "./test-fixtures/shard.mjs";
import crypto from "node:crypto";
import { publishPhase, validatePhase, waitForGateAck } from "./delivery-state.mjs";
import { admitRound, recordResult } from "./review-rounds.mjs";
import { atomicJson, canonical, currentBootUuid, digest, processInfo, processStart, processStartEpoch, readJson, withLockSync, REVIEW_PRODUCER } from "./runtime.mjs";
import { consumeAck } from "./orchestrator/consume-gate-ack.mjs";
import {
  appendLedgerLine,
  checkSpawnAvailability,
  hasActivePreapplyLedger,
  isLiveRegisteredWorker,
  preapplyRollbackBody,
  updateRegistryFiles,
  workersLockFile,
} from "./orchestrator/launch.mjs";
import { finalize as finalizeRetire } from "./orchestrator/retire.mjs";
process.env.MONO_LOGIN_PROBE_BIN ??= new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname; // MONO-516: never the real CLI login

test('no-write-queue: queued writes and confirmation-request reports are refused; reports never wait', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-not-queued-'));
  const file = path.join(root, 'reports/MONO-161-phase-code.json');
  const head = 'a'.repeat(40);
  const candidate = { issue: 'MONO-161', stage: 'mono-deliver', attempt: 1, packVersion: 'test', surfaceRevision: 6,
    phase: 'code', sequence: 1, kind: 'phase', head,
    capsule: { phase: 'code', head, decisions: [], writable_roots: [path.join(root, 'reports')] } };
  try {
    const collectionId = `preflight-collect:${head}:1`;
    for (const write of [{ id: 'comment', operation: 'comment', target: 'MONO-161', payload: { body: 'x' } },
      { id: collectionId, operation: 'preflight-collect', target: head, payload: { request: { collectionId } } }]) {
      const queued = structuredClone(candidate); queued.capsule.open_queue = queued.linear_mutations_pending = [write];
      assert.throws(() => validatePhase(queued), /queued writes no longer exist/);
      assert.throws(() => publishPhase(queued, file), /queued writes no longer exist/);
      assert.equal(fs.existsSync(file), false);
    }
    assert.throws(() => validatePhase({ ...candidate, kind: 'confirmation-request' }), /invalid phase identity/);
    assert.doesNotThrow(() => validatePhase({ ...candidate, linear_mutations_pending: [], capsule: { ...candidate.capsule, open_queue: [] } }),
      'empty legacy queue fields stay readable');
    publishPhase(candidate, file);
    assert.equal(publishPhase({ ...candidate, sequence: 2 }, file).sequence, 2, 'the next report needs no confirmation');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("phase chain: earlier phases are required; no report waits for a confirmation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-phase-order-"));
  const reports = path.join(root, "reports"), worktree = path.join(root, "worktree");
  const file = phase => path.join(reports, `MONO-75-phase-${phase}.json`);
  const head = "b".repeat(40);
  const candidate = (phase, sequence = 1) => ({ issue: "MONO-75", stage: "mono-deliver", attempt: 1, packVersion: "test",
    sourceCommit: "a".repeat(40), surfaceRevision: 6, phase, sequence, kind: "phase", head,
    capsule: { phase, head, decisions: [], writable_roots: [reports, worktree] } });
  try {
    assert.throws(() => publishPhase(candidate("preflight"), file("preflight")), /phase code report is missing/);
    publishPhase(candidate("code"), file("code"));
    // MONO-1085: preflight is optional and green ship accepts PR-derived report without manual certificate.
    publishPhase({ ...candidate("ship"), status: "green", pr: 42, prReport: { url: "https://github.com/o/r/pull/42", head } }, file("ship"));
    fs.unlinkSync(file("ship"));
    publishPhase(candidate("code", 2), file("code"));
    publishPhase(candidate("preflight", 1), file("preflight"));
    publishPhase(candidate("preflight", 2), file("preflight"));
    assert.throws(() => publishPhase(candidate("preflight", 1), file("preflight")), /sequence must advance/);
    publishPhase(candidate("ship", 2), file("ship"));
    assert.equal(fs.existsSync(path.join(root, "confirmations")), false);
    const fallback = path.join(worktree, ".orchestrator", "MONO-75-phase-code.json");
    fs.mkdirSync(path.dirname(fallback), { recursive: true });
    fs.copyFileSync(file("code"), fallback);
    fs.writeFileSync(fallback, JSON.stringify({ ...JSON.parse(fs.readFileSync(fallback, "utf8")), sequence: 3 }));
    assert.throws(() => publishPhase(candidate("ship", 3), file("ship")), /phase code report is foreign or conflicts between mailboxes/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("blocked ack requires current pack identity, parked reason and log freshness", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-blocked-ack-"));
  const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  try {
    const issue = "MONO-999", log = path.join(root, "logs", `${issue}-mono-deliver-a1.jsonl`);
    put(log, { type: "thread.started", thread_id: "fixture" });
    const entry = { issue, stage: "mono-deliver", transport: "codex-cli", attempt: 1, log, worktree: path.join(root, "repo"),
      packVersion: "test", sourceCommit: "a".repeat(40), surfaceRevision: 4, gates: ["identity"] };
    put(path.join(root, "workers.json"), { [issue]: entry });
    const ackFile = path.join(root, "reports", `${issue}-gate-ack-a1.json`);
    put(ackFile, { issue, phase: "gate", status: "blocked", gates: [{ gate: "identity", status: "blocked", evidence: "fixture" }] });
    const reportFile = path.join(root, "reports", `${issue}-mono-deliver.json`);
    const report = { issue, stage: "mono-deliver", attempt: 1, packVersion: "test", sourceCommit: entry.sourceCommit,
      surfaceRevision: 4, status: "parked", reason: "blocked", text: "identity failed" };
    const request = { root, issue, attempt: 1, outcome: "blocked" };
    for (const change of [{ packVersion: "foreign" }, { sourceCommit: "b".repeat(40) }, { surfaceRevision: 3 },
      { stage: "mono-ship" }, { attempt: 2 }, { reason: "invented" }, { text: " " }]) {
      put(reportFile, { ...report, ...change });
      await assert.rejects(consumeAck(request), /correlated blocked report/);
      assert.ok(fs.existsSync(ackFile));
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "workers.json")))[issue].gates, entry.gates);
    }
    put(reportFile, report);
    const old = new Date(fs.statSync(log).birthtimeMs - 1000); fs.utimesSync(reportFile, old, old);
    await assert.rejects(consumeAck(request), /correlated blocked report/);
    put(reportFile, report);
    const later = new Date(Date.now() + 150_000); fs.utimesSync(log, later, later);
    await assert.rejects(consumeAck(request), /correlated blocked report/);
    const now = new Date(); fs.utimesSync(log, now, now); put(reportFile, report);
    await consumeAck(request);
    assert.ok(fs.existsSync(ackFile.replace(/\.json$/, ".blocked.json")));
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "workers.json")))[issue].gates, undefined);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('wait-ack binds consumption to own ack, attempt and every dispatched move', async () => {
  const { waitForGateAck } = await import('./delivery-state.mjs');
  const { digest } = await import('./runtime.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-wait-ack-'));
  const issue = 'MONO-993', attempt = 1;
  const ack = path.join(root, 'reports', `${issue}-gate-ack-a1.json`);
  const consumed = path.join(root, 'consumed', `${issue}-gate-ack-a1.json`);
  const moves = [{ entity: 'issue', key: issue, from: 'Backlog', to: 'In Progress' }];
  const own = { issue, phase: 'gate', status: 'gates-passed', gates: [{ gate: 'identity', status: 'pass', evidence: 'fixture' }] };
  const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  const record = { issue, attempt, outcome: 'applied', ack: own, ackDigest: digest(own), readback: [{ moveDigest: digest(moves[0]), evidence: { state: 'In Progress' } }] };
  const request = { root, issue, attempt, ack, moves, config: { orchestration: { delivery: { ackWaitSec: 2, pollSec: 0.01 } } } };
  try {
    put(ack, own);
    for (const change of [{ issue: 'MONO-994' }, { attempt: 2 }, { ackDigest: '0'.repeat(64) }, { readback: [] }, { readback: [{ moveDigest: '0'.repeat(64), evidence: 'foreign' }] }]) {
      put(consumed, { ...record, ...change });
      await assert.rejects(waitForGateAck(request), /consumption|read-back/);
    }
    for (const outcome of ['blocked', 'rejected']) {
      put(consumed, { ...record, outcome });
      await assert.rejects(waitForGateAck(request), new RegExp(`gate-ack ${outcome}`));
    }
    const rejected = ack.replace(/\.json$/, '.rejected.json');
    fs.renameSync(ack, rejected);
    await assert.rejects(waitForGateAck(request), /gate-ack rejected/, 'an early rejection retains its recorded outcome');
    put(consumed, { ...record, outcome: 'rejected', ackDigest: '0'.repeat(64) });
    await assert.rejects(waitForGateAck(request), /identity\/digest mismatch/, 'the rejected tombstone does not bypass identity');
    fs.renameSync(rejected, ack);
    put(consumed, record);
    assert.deepEqual(await waitForGateAck(request), record);
    const tombstone = ack.replace(/\.json$/, '.applied.json');
    fs.renameSync(ack, tombstone);
    assert.deepEqual(await waitForGateAck(request), record, 'consumption can rename ack before initialization');
    fs.renameSync(tombstone, ack);
    fs.unlinkSync(consumed);
    const futureRecord = setTimeout(() => put(consumed, record), 20);
    assert.deepEqual(await waitForGateAck(request), record);
    clearTimeout(futureRecord);
    fs.unlinkSync(consumed);
    const before = Date.now();
    const past = new Date(before - 1900); fs.utimesSync(ack, past, past);
    fs.renameSync(ack, tombstone);
    const warnings = [];
    let polls = 0, now = before + 2000;
    assert.deepEqual(await waitForGateAck(request, { now: () => now, journal: () => null, warn: line => warnings.push(line), sleep: async () => {
      now += 2000;
      if (++polls === 3) put(consumed, record);
    } }), record);
    assert.equal(warnings.length, 3);
    assert.ok(warnings.every(line => /ackWaitSec.*начало .*Z, прошло 0 мин.*сон не учтён/u.test(line)));
    fs.unlinkSync(consumed);
    warnings.length = 0;
    const start = fs.statSync(tombstone).mtimeMs;
    const journal = () => [
      { type: 'Sleep', at: start - 1000 }, { type: 'Wake', at: start + 1000 },
      { type: 'Sleep', at: start + 2000 }, { type: 'Wake', at: start + 3000 },
    ];
    now = start + 3999;
    let delay;
    await waitForGateAck(request, { now: () => now, journal, warn: line => warnings.push(line), sleep: async ms => {
      if (delay === undefined) { delay = ms; assert.deepEqual(warnings, []); now += ms; }
      else put(consumed, record);
    } });
    assert.equal(delay, 1);
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0], /сон не учтён/u);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('wait-ack reads a recorded outcome before declaring expiry after a delayed poll', async () => {
  const { waitForGateAck } = await import('./delivery-state.mjs');
  const { digest } = await import('./runtime.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-wait-ack-delayed-poll-'));
  const issue = 'MONO-993', attempt = 1;
  const ack = path.join(root, 'reports', `${issue}-gate-ack-a1.json`);
  const consumed = path.join(root, 'consumed', `${issue}-gate-ack-a1.json`);
  const own = { issue, phase: 'gate', status: 'gates-passed', gates: [{ gate: 'identity', status: 'pass', evidence: 'fixture' }] };
  const record = { issue, attempt, outcome: 'applied', ackDigest: digest(own), readback: [] };
  fs.mkdirSync(path.dirname(ack), { recursive: true });
  fs.mkdirSync(path.dirname(consumed), { recursive: true });
  fs.writeFileSync(ack, JSON.stringify(own));
  const deadline = fs.statSync(ack).mtimeMs + 200;
  const publisher = setTimeout(() => {
    fs.writeFileSync(consumed, JSON.stringify(record));
    // Model an event-loop delay after publication but before the polling continuation.
    while (Date.now() < deadline + 50) {}
  }, 10);
  try {
    const request = { root, issue, attempt, ack, moves: [], config: { orchestration: { delivery: { ackWaitSec: 0.2, pollSec: 0.03 } } } };
    assert.deepEqual(await waitForGateAck(request), record);
    fs.writeFileSync(consumed, JSON.stringify({ ...record, attempt: 2 }));
    await assert.rejects(waitForGateAck(request), /identity\/digest mismatch/, 'an expired poll still validates the record');
    fs.unlinkSync(consumed);
    fs.writeFileSync(consumed, JSON.stringify({ ...record, readback: null }));
    await assert.rejects(waitForGateAck(request), /read-back incomplete/, 'expiry still requires verified consumption');
  } finally { clearTimeout(publisher); fs.rmSync(root, { recursive: true, force: true }); }
});

test('delivery configuration shares stall and ack clocks and rejects incompatible windows', async () => {
  const { deliveryConfig } = await import('./runtime.mjs');
  assert.equal(deliveryConfig().stallSec, 120);
  assert.equal(deliveryConfig().ackWaitSec, 420);
  assert.doesNotThrow(() => deliveryConfig({ orchestration: { delivery: { stallSec: 90, ackWaitSec: 350, pollSec: 10 } } }));
  assert.doesNotThrow(() => deliveryConfig({ orchestration: { delivery: { stallSec: 90, ackWaitSec: 351, pollSec: 10 } } }));
  for (const [field, value] of [['stallSec', 0], ['ackWaitSec', -1], ['ackWaitSec', Infinity]])
    assert.throws(() => deliveryConfig({ orchestration: { delivery: { [field]: value } } }), /invalid/);
  // MONO-457: host verification is off unless the product opts in with a boolean.
  assert.equal(deliveryConfig().hostVerification, false);
  assert.equal(deliveryConfig({ orchestration: { delivery: { hostVerification: true } } }).hostVerification, true);
  for (const value of ['true', 1, {}]) assert.throws(() => deliveryConfig({ orchestration: { delivery: { hostVerification: value } } }), /hostVerification must be true or false/);
});

test('pre-rename stage fixture: queued certificate comments are refused and the code comment is printed for the worker', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-short-certificate-'));
  const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const ready = JSON.parse(fs.readFileSync(path.join(checkout, 'scripts/fixtures/short-ready-report.json'), 'utf8'));
  assert.equal(ready.stage, 'mono-deliver');
  const reports = path.join(root, 'reports');
  ready.capsule.writable_roots = [reports]; ready.capsule.open_queue = ready.linear_mutations_pending;
  ready.kind = 'phase';
  const code = JSON.parse(fs.readFileSync(path.join(checkout, 'scripts/fixtures/short-code-report.json'), 'utf8'));
  code.capsule.writable_roots = [reports];
  try {
    const { captureCriteria } = await import("./delivery-state.mjs");
    const issueFile = path.join(root, "issue-start-read.md");
    fs.writeFileSync(issueFile, "# Критерии приемки\nГотово, когда:\n* Справка называет действующую команду\n");
    captureCriteria({ root, issue: code.issue, attempt: code.attempt, issueFile });
    const codeFile = path.join(reports, 'MONO-993-phase-code.json');
    const publishedCode = publishPhase(code, codeFile);
    assert.equal(publishedCode.capsule.open_queue?.length ?? 0, 0, 'the code exit publishes no queue; the worker posts its comment');
    const printed = spawnSync(process.execPath, [path.join(checkout, 'scripts/delivery-state.mjs'), 'comment', '--report', codeFile], { encoding: 'utf8' });
    assert.equal(printed.status, 0, printed.stderr);
    assert.match(printed.stdout, /\nНе проверено\n/);
    assert.doesNotMatch(printed.stdout, /delivery-state comment: pass/);
    assert.throws(() => publishPhase(ready, path.join(reports, 'MONO-993-phase-preflight.json')), /queued writes no longer exist/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('scratch wait-ack CLI scenario refuses foreign digest and accepts own read-backs past expiry', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-wait-cli-'));
  const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const skills = path.join(root, 'skills'), state = path.join(root, 'state');
  const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  const env = { ...process.env, };
  const run = args => spawnSync(process.execPath, args, { cwd: checkout, env, encoding: 'utf8' });
  try {
    copyPluginFixture(skills);
    const issue = 'MONO-993', ack = path.join(state, 'reports', `${issue}-gate-ack-a1.json`), config = path.join(root, 'config.json'), moves = path.join(root, 'moves.json');
    const own = { issue, phase: 'gate', status: 'gates-passed', gates: [{ gate: 'identity', status: 'pass', evidence: 'fixture' }] };
    put(ack, own); put(moves, []); put(config, { orchestration: { delivery: { ackWaitSec: 0.3, pollSec: 0.01 } } });
    const consumed = path.join(state, 'consumed', `${issue}-gate-ack-a1.json`);
    const command = [path.join(skills, 'scripts/delivery-state.mjs'), 'wait-ack', '--root', state, '--issue', issue, '--attempt', '1', '--ack', ack, '--moves', moves, '--config', config];
    const canonical = value => value && typeof value === 'object' ? Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : `{${Object.keys(value).sort().map(k=>`${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}` : JSON.stringify(value);
    const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
    put(consumed, { issue, attempt: 1, outcome: 'applied', ackDigest: '0'.repeat(64), readback: [] });
    const forged = run(command); assert.notEqual(forged.status, 0); assert.match(forged.stderr, /digest mismatch/);
    put(ack, own); put(consumed, { issue, attempt: 1, outcome: 'applied', ackDigest: digest(own), readback: [] });
    const applied = run(command); assert.equal(applied.status, 0, applied.stderr); assert.match(applied.stdout, /wait-ack: pass/);
    fs.unlinkSync(consumed); put(ack, own);
    const publish = spawnSync(process.execPath, ['-e', `const fs=require('node:fs');fs.writeFileSync(process.argv[1],process.argv[2])`, consumed,
      JSON.stringify({ issue, attempt: 1, outcome: 'applied', ackDigest: digest(own), readback: [] })]);
    assert.equal(publish.status, 0, publish.stderr?.toString());
    const past = new Date(Date.now() - 1000); fs.utimesSync(ack, past, past);
    const after = run(command); assert.equal(after.status, 0, after.stderr);
    put(config, { orchestration: { delivery: { stallSec: 0, ackWaitSec: 351, pollSec: 10 } } });
    const invalid = run(command); assert.notEqual(invalid.status, 0); assert.match(invalid.stderr, /invalid/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('ship-green-certificate: publication and landing share issue/head/PR validation', async () => {
  const { landedShip } = await import('./orchestrator/command-state.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ship-certificate-'));
  const head = 'a'.repeat(40), issue = 'MONO-162';
  const entry = { issue, attempt: 1, stage: 'mono-deliver', packVersion: 'test', surfaceRevision: 4,
    worktree: root, config: path.join(root, 'config.json'), spawned_at: new Date(Date.now() - 1000).toISOString(), pinsVersion: 0 };
  fs.writeFileSync(entry.config, JSON.stringify({}));
  const file = phase => path.join(root, 'reports', `${issue}-phase-${phase}.json`);
  const candidate = phase => ({ ...entry, phase, sequence: 1, kind: 'phase', head,
    linear_mutations_pending: [], capsule: { phase, head, open_queue: [], decisions: [], writable_roots: [root] } });
  const certificate = `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: https://github.com/owner/repo/pull/162\n`;
  try {
    for (const phase of ['code', 'preflight']) publishPhase(candidate(phase), file(phase));
    for (const invalid of [null, ' ', 'arbitrary text', certificate.replace(head, 'b'.repeat(40))]) {
      assert.throws(() => publishPhase({ ...candidate('ship'), status: 'green', certificate: invalid }, file('ship')), /green ship report/);
      assert.equal(fs.existsSync(file('ship')), false);
    }
    const report = publishPhase({ ...candidate('ship'), status: 'green', certificate }, file('ship'));
    const pinsFile = path.join(root, 'dispatch', `${issue}-a1`, 'pins.json');
    fs.mkdirSync(path.dirname(pinsFile), { recursive: true }); fs.writeFileSync(pinsFile, JSON.stringify({ baseRef: 'origin/main' }));
    entry.pins = { file: pinsFile, digest: createHash('sha256').update(fs.readFileSync(pinsFile)).digest('hex') };
    fs.writeFileSync(path.join(root, 'workers.json'), JSON.stringify({ [issue]: entry }));
    assert.equal(fs.existsSync(path.join(root, 'confirmations')), false, 'a green ship report lands without any confirmation');
    const code = fs.readFileSync(file('code')); fs.unlinkSync(file('code'));
    assert.throws(() => landedShip(root, entry), /phase code report is missing/, 'landing still requires the phase chain');
    fs.writeFileSync(file('code'), code);
    const admission = admitRound(root, issue, 1, { collectionId: `preflight-collect:${head}:1`, head, root });
    assert.throws(() => landedShip(root, entry), /review round preflight-collect:.*:1 has no result yet; landing waits/, 'an admitted round in flight blocks landing, even if the worker overwrote its request');
    recordResult(root, issue, 1, admission, { status: 'refused', reason: 'fixture' });
    assert.deepEqual(landedShip(root, entry), { repo: 'owner/repo', pr: 162, head, branch: 'main' }, 'a refused round is terminal and never blocks landing forever');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-1085 regression: certificate-less green Ship report (prReport) passes confirmedShip, attemptDeployContext, and landedShip', async () => {
  const { confirmedShip, attemptDeployContext, landedShip } = await import('./orchestrator/command-state.mjs');
  const { shipReportFromPr } = await import('./ship-certificate.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ship-pr-report-'));
  const head = 'c'.repeat(40), issue = 'MONO-1085';
  const entry = { issue, attempt: 1, stage: 'mono-deliver', packVersion: 'test', surfaceRevision: 4,
    worktree: root, config: path.join(root, 'config.json'), spawned_at: new Date(Date.now() - 1000).toISOString(), pinsVersion: 0 };
  fs.writeFileSync(entry.config, JSON.stringify({}));
  const file = phase => path.join(root, 'reports', `${issue}-phase-${phase}.json`);
  const candidate = phase => ({ ...entry, phase, sequence: 1, kind: 'phase', head,
    linear_mutations_pending: [], capsule: { phase, head, open_queue: [], decisions: [], writable_roots: [root] } });
  try {
    // Code -> Ship directly (no preflight phase, no manual certificate).
    publishPhase(candidate('code'), file('code'));
    const prReport = shipReportFromPr({ repo: 'owner/repo', number: 162, issue, head, snapshot: { head, checks: [], threads: [], botComments: [], mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE' } });
    const published = publishPhase({ ...candidate('ship'), status: 'green', prReport }, file('ship'));
    const pinsFile = path.join(root, 'dispatch', `${issue}-a1`, 'pins.json');
    fs.mkdirSync(path.dirname(pinsFile), { recursive: true });
    fs.writeFileSync(pinsFile, JSON.stringify({ baseRef: 'origin/main' }));
    entry.pins = { file: pinsFile, digest: createHash('sha256').update(fs.readFileSync(pinsFile)).digest('hex') };
    fs.writeFileSync(path.join(root, 'workers.json'), JSON.stringify({ [issue]: entry }));
    const confirmed = confirmedShip(root, entry);
    assert.equal(confirmed.report.head, head);
    assert.equal(confirmed.report.certificate, undefined);
    const ctx = attemptDeployContext(root, entry, published);
    assert.equal(ctx.repo, 'owner/repo');
    assert.equal(ctx.pr, 162);
    assert.deepEqual(landedShip(root, entry), { repo: 'owner/repo', pr: 162, head, branch: 'main' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-1125: shipBinding uses pr/prReport without certificate format validation and reads PR: #N from old records', async () => {
  const { shipBinding } = await import('./ship-certificate.mjs');
  const head = 'a'.repeat(40);
  // Stray or empty certificate never fails when pr/prReport is present.
  assert.deepEqual(
    shipBinding({ issue: 'MONO-1125', head, pr: 42, repo: 'owner/repo', certificate: 'arbitrary text without marker' }),
    { repo: 'owner/repo', pr: 42, head },
  );
  assert.deepEqual(
    shipBinding({ issue: 'MONO-1125', head, pr: 42, repo: 'owner/repo', certificate: null }),
    { repo: 'owner/repo', pr: 42, head },
  );
  // Old records without pr/prReport still resolve PR: #N, URL, and combined #N/URL, checking mismatches.
  assert.deepEqual(shipBinding({ issue: 'MONO-559', head, certificate: `PR: https://github.com/owner/repo/pull/7\n` }), { repo: 'owner/repo', pr: 7, head });
  assert.deepEqual(shipBinding({ issue: 'MONO-559', head, certificate: `PR: #7` }, 'owner/repo'), { repo: 'owner/repo', pr: 7, head });
  assert.deepEqual(shipBinding({ issue: 'MONO-559', head, certificate: `PR: #10/https://github.com/test/repo/pull/10\n` }), { repo: 'test/repo', pr: 10, head });
  assert.throws(() => shipBinding({ issue: 'MONO-559', head, certificate: `PR: #10/https://github.com/test/repo/pull/11\n` }), /PR number mismatch/);
  assert.throws(() => shipBinding({ issue: 'MONO-559', head, certificate: `PR: #10/https://github.com/test/repo/pull/10\n` }, 'other/repo'), /repository mismatch/);
  assert.throws(() => shipBinding({ issue: 'MONO-559', head, certificate: `Head SHA: ${'b'.repeat(40)}\nPR: #7` }), /head mismatch/);
  assert.throws(() => shipBinding({ issue: 'MONO-559', head, certificate: 'no pr here' }), /requires a valid PR number/);
});

test('MONO-725: repeat Ship publication via fallback .orchestrator without --root reads host green Ship history', async () => {
  const { recordGreenShip } = await import('./late-pr-remarks.mjs');
  const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n'); };
  const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const head = 'a'.repeat(40);
  const id = { packVersion: 'test', sourceCommit: 'b'.repeat(40), surfaceRevision: 6 };
  const certFor = (issue, pr = 725) => `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: https://github.com/owner/repo/pull/${pr}\n`;

  function setup({ issue = 'MONO-725', attempt = 1, parentDir = null, rootInParent = false, predecessorsInFallback = false } = {}) {
    const base = parentDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'mono-725-'));
    const root = rootInParent ? path.join(base, 'orchestrator') : fs.mkdtempSync(path.join(os.tmpdir(), 'mono-725-root-'));
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-725-worktree-'));
    const reports = path.join(root, 'reports'), fallback = path.join(worktree, '.orchestrator');
    const writableRoots = [worktree, reports];
    fs.mkdirSync(reports, { recursive: true });
    fs.mkdirSync(fallback, { recursive: true });
    const pinsFile = path.join(root, 'dispatch', `${issue}-a${attempt}`, 'pins.json');
    const writePins = (overrides = {}) => {
      put(pinsFile, { root, worktree, ...id, baseRef: 'origin/main', workerWritableRoots: writableRoots, ...overrides });
      return sha(pinsFile);
    };
    const writeWorker = (overrides = {}, pinsDigest = writePins()) => {
      const entry = {
        issue, stage: 'mono-deliver', attempt, ...id, worktree, thread_id: 'thread-725', pid: process.pid,
        pins: { file: pinsFile, digest: pinsDigest }, ...overrides,
      };
      put(path.join(root, 'workers.json'), { [issue]: entry });
      return entry;
    };
    const phase = (name, sequence, extra = {}, roots = writableRoots) => ({
      issue, stage: 'mono-deliver', attempt, ...id, phase: name, sequence, kind: 'phase', head,
      capsule: { phase: name, head, decisions: [], writable_roots: roots }, ...extra,
    });
    const entry = writeWorker();
    const predDir = predecessorsInFallback ? fallback : reports;
    publishPhase(phase('code', 1), path.join(predDir, `${issue}-phase-code.json`));
    publishPhase(phase('preflight', 1), path.join(predDir, `${issue}-phase-preflight.json`));
    const fallbackShip = path.join(fallback, `${issue}-phase-ship.json`);
    const cleanup = () => {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(worktree, { recursive: true, force: true });
      if (!parentDir) fs.rmSync(base, { recursive: true, force: true });
    };
    return { base, root, worktree, reports, fallback, writableRoots, pinsFile, fallbackShip, entry, writePins, writeWorker, phase, cleanup };
  }

  // 1. Both fallback-only predecessors and mailbox predecessors work for repeat green/parked Ship without --root.
  for (const predecessorsInFallback of [true, false]) {
    const f = setup({ predecessorsInFallback });
    try {
      const cert = certFor('MONO-725');
      const first = publishPhase(f.phase('ship', 1, { status: 'green', certificate: cert }), f.fallbackShip);
      assert.deepEqual(publishPhase(f.phase('ship', 1, { status: 'green', certificate: cert }), f.fallbackShip), first, 'identical replay preserves timestamp');
      // Fake green-ship.json copy in worktree is never accepted before host records confirmation.
      const fakeCopy = path.join(f.worktree, 'dispatch', 'MONO-725-a1', 'green-ship.json');
      put(fakeCopy, [{ head, at: Date.parse(first.publishedAt), repo: 'owner/repo', pr: 725, sequence: 1 }]);
      assert.throws(() => publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert }), f.fallbackShip), /green Ship publication unconfirmed/);
      if (predecessorsInFallback) {
        assert.throws(() => publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert }), f.fallbackShip, f.worktree), /green Ship history must be outside/);
      }
      recordGreenShip({ root: f.root, worktree: f.worktree }, first);
      const second = publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert }), f.fallbackShip);
      assert.equal(second.sequence, 2);
      assert.equal(second.status, 'green');
      recordGreenShip({ root: f.root, worktree: f.worktree }, second);
      const parked = publishPhase(f.phase('ship', 3, { status: 'parked', reason: 'needs-decision', text: 'late remark', certificate: null }), f.fallbackShip);
      assert.equal(parked.sequence, 3);
      assert.equal(parked.status, 'parked');
    } finally { f.cleanup(); }
  }

  // 1b. Repeat Ship after resume in the same attempt (registry pid changes from 111 to 222) passes via both .orchestrator and reports/.
  for (const useFallback of [true, false]) {
    const f = setup({ predecessorsInFallback: useFallback });
    try {
      const cert = certFor('MONO-725');
      const shipOut = useFallback ? f.fallbackShip : path.join(f.reports, 'MONO-725-phase-ship.json');
      f.writeWorker({ pid: 111 });
      const first = publishPhase(f.phase('ship', 1, { status: 'green', certificate: cert, pid: 111 }), shipOut);
      recordGreenShip({ root: f.root, worktree: f.worktree }, first);
      f.writeWorker({ pid: 222 });
      const second = publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert, pid: 222 }), shipOut);
      assert.equal(second.sequence, 2);
      recordGreenShip({ root: f.root, worktree: f.worktree }, second);
      const third = publishPhase(f.phase('ship', 3, { status: 'parked', reason: 'needs-decision', text: 'after resume', certificate: null }), shipOut);
      assert.equal(third.sequence, 3);
      assert.equal(third.status, 'parked');
    } finally { f.cleanup(); }
  }

  // 2. Explicit --root keeps working as before; foreign explicit root refuses.
  {
    const f = setup({ predecessorsInFallback: true });
    const foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-725-foreign-'));
    try {
      const cert = certFor('MONO-725');
      fs.rmSync(path.join(f.root, 'workers.json'));
      const first = publishPhase(f.phase('ship', 1, { status: 'green', certificate: cert }), f.fallbackShip, f.root);
      recordGreenShip({ root: f.root, worktree: f.worktree }, first);
      assert.throws(() => publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert }), f.fallbackShip, foreign), /green Ship publication unconfirmed/);
      const second = publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert }), f.fallbackShip, f.root);
      assert.equal(second.sequence, 2);
    } finally {
      f.cleanup();
      fs.rmSync(foreign, { recursive: true, force: true });
    }
  }

  // 3. Condition 1: root equal to or inside writable_roots, overlapping workers.json/dispatch, hidden pins grant, symlinks, output-only path.
  {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-725-parent-'));
    const f = setup({ parentDir: parent, rootInParent: true, predecessorsInFallback: true });
    try {
      const cert = certFor('MONO-725');
      // Output path <root>/reports/... is NOT trusted if capsule.writable_roots omits <root>/reports.
      const mailboxShip = path.join(f.reports, 'MONO-725-phase-ship.json');
      const onlyWorktreeFirst = publishPhase(f.phase('ship', 1, { status: 'green', certificate: cert }, [f.worktree]), mailboxShip);
      recordGreenShip({ root: f.root, worktree: f.worktree }, onlyWorktreeFirst);
      assert.throws(() => publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert }, [f.worktree]), mailboxShip), /no <root>\/reports grant/);
      fs.rmSync(mailboxShip);

      const badGrantSets = [
        { label: 'root equals writable root', roots: [f.worktree, f.root, f.reports], pattern: /inside or equal to worker-writable root/ },
        { label: 'root inside writable root', roots: [f.worktree, parent, f.reports], pattern: /inside or equal to worker-writable root/ },
        { label: 'workers.json writable', roots: [f.worktree, f.reports, path.join(f.root, 'workers.json')], pattern: /orchestrator registry/ },
        { label: 'dispatch writable', roots: [f.worktree, f.reports, path.join(f.root, 'dispatch')], pattern: /orchestrator dispatch directory/ },
        { label: 'attempt dispatch writable', roots: [f.worktree, f.reports, path.join(f.root, 'dispatch', 'MONO-725-a1')], pattern: /dispatch/ },
      ];
      for (const { label, roots, pattern } of badGrantSets) {
        fs.rmSync(f.fallbackShip, { force: true });
        fs.rmSync(path.join(f.fallback, 'MONO-725-phase-ship-a1-s1.json'), { force: true });
        const first = publishPhase(f.phase('ship', 1, { status: 'green', certificate: cert }, roots), f.fallbackShip);
        if (label !== 'root equals writable root' && label !== 'root inside writable root') {
          recordGreenShip({ root: f.root, worktree: f.worktree }, first);
        }
        assert.throws(() => publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert }, roots), f.fallbackShip), pattern, label);
      }

      // Hidden grant in pins.workerWritableRoots (parent of root omitted from report capsule) is still refused.
      fs.rmSync(f.fallbackShip, { force: true });
      fs.rmSync(path.join(f.fallback, 'MONO-725-phase-ship-a1-s1.json'), { force: true });
      const first = publishPhase(f.phase('ship', 1, { status: 'green', certificate: cert }), f.fallbackShip);
      recordGreenShip({ root: f.root, worktree: f.worktree }, first);
      const widePinsDigest = f.writePins({ workerWritableRoots: [parent, f.worktree, f.reports] });
      f.writeWorker({}, widePinsDigest);
      assert.throws(() => publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert }), f.fallbackShip), /inside or equal to worker-writable root/);
      f.writeWorker({}, f.writePins());

      // Symlinked workers.json and symlinked pins.json are refused.
      const realWorkers = path.join(f.root, 'workers.json');
      const movedWorkers = path.join(parent, 'workers-real.json');
      fs.renameSync(realWorkers, movedWorkers);
      fs.symlinkSync(movedWorkers, realWorkers);
      assert.throws(() => publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert }), f.fallbackShip), /workers\.json missing or not a regular file/);
      fs.unlinkSync(realWorkers);
      fs.renameSync(movedWorkers, realWorkers);

      const movedPins = path.join(parent, 'pins-real.json');
      fs.renameSync(f.pinsFile, movedPins);
      fs.symlinkSync(movedPins, f.pinsFile);
      assert.throws(() => publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert }), f.fallbackShip), /pins\.json missing or not a regular file/);
      fs.unlinkSync(f.pinsFile);
      fs.renameSync(movedPins, f.pinsFile);

      // Symlinked reports directory is refused.
      const movedReports = path.join(parent, 'reports-real');
      fs.renameSync(f.reports, movedReports);
      fs.symlinkSync(movedReports, f.reports);
      assert.throws(() => publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert }), f.fallbackShip), /reports/);
      fs.unlinkSync(f.reports);
      fs.renameSync(movedReports, f.reports);
    } finally {
      f.cleanup();
      fs.rmSync(parent, { recursive: true, force: true });
    }
  }

  // 4. Condition 2: registry & pins mismatches, foreign issue/attempt/worktree, ambiguous roots.
  {
    const f = setup({ predecessorsInFallback: false });
    const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-725-other-root-'));
    const otherWorktree = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-725-other-wt-'));
    try {
      const cert = certFor('MONO-725');
      const first = publishPhase(f.phase('ship', 1, { status: 'green', certificate: cert }), f.fallbackShip);
      recordGreenShip({ root: f.root, worktree: f.worktree }, first);

      // Foreign output directory outside attempt reports and worktree .orchestrator is refused.
      const foreignFallback = path.join(otherWorktree, '.orchestrator', 'MONO-725-phase-ship.json');
      put(foreignFallback, first);
      assert.throws(() => publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert }), foreignFallback), /output path is outside/);

      // Previous vs incoming capsule disagreement on <root>/reports is refused.
      fs.mkdirSync(path.join(otherRoot, 'reports'), { recursive: true });
      assert.throws(() => publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert }, [f.worktree, path.join(otherRoot, 'reports')]), f.fallbackShip), /disagree on <root>\/reports/);

      const corruptions = [
        { label: 'missing workers.json', run: () => fs.rmSync(path.join(f.root, 'workers.json')), pattern: /workers\.json missing/ },
        { label: 'foreign issue in workers.json', run: () => put(path.join(f.root, 'workers.json'), { 'MONO-999': { ...f.entry, issue: 'MONO-999' } }), pattern: /no matching mono-deliver entry/ },
        { label: 'wrong attempt in workers.json', run: () => f.writeWorker({ attempt: 2 }), pattern: /no matching mono-deliver entry/ },
        { label: 'wrong stage in workers.json', run: () => f.writeWorker({ stage: 'mono-ship' }), pattern: /no matching mono-deliver entry/ },
        { label: 'wrong packVersion in workers.json', run: () => f.writeWorker({ packVersion: 'foreign' }), pattern: /pack identity mismatch/ },
        { label: 'blank thread_id', run: () => f.writeWorker({ thread_id: '   ' }), pattern: /nonempty thread_id/ },
        { label: 'invalid pid', run: () => f.writeWorker({ pid: 0 }), pattern: /positive integer pid/ },
        { label: 'foreign worktree in workers.json', run: () => f.writeWorker({ worktree: otherWorktree }), pattern: /worktree is not present/ },
        { label: 'missing pins on entry', run: () => f.writeWorker({ pins: null }), pattern: /entry pins must provide/ },
        {
          label: 'pins.file points to another attempt',
          run: () => {
            const otherPins = path.join(f.root, 'dispatch', 'MONO-725-a2', 'pins.json');
            put(otherPins, { root: f.root, worktree: f.worktree, ...id, workerWritableRoots: f.writableRoots });
            f.writeWorker({ pins: { file: otherPins, digest: sha(otherPins) } });
          },
          pattern: /pins\.file must point to/,
        },
        { label: 'pins.json digest mismatch', run: () => { const d = f.writePins(); f.writeWorker({}, d); put(f.pinsFile, { root: f.root, worktree: f.worktree, ...id, workerWritableRoots: f.writableRoots, tampered: true }); }, pattern: /sha256 digest mismatch/ },
        { label: 'pins.json wrong root', run: () => f.writeWorker({}, f.writePins({ root: otherRoot })), pattern: /pins\.json root does not match/ },
        { label: 'pins.json wrong worktree', run: () => f.writeWorker({}, f.writePins({ worktree: otherWorktree })), pattern: /pins\.json worktree does not match/ },
        { label: 'pins.json wrong packVersion', run: () => f.writeWorker({}, f.writePins({ packVersion: 'other' })), pattern: /pins\.json pack identity mismatch/ },
        { label: 'pins.json missing workerWritableRoots', run: () => f.writeWorker({}, f.writePins({ workerWritableRoots: [] })), pattern: /requires absolute workerWritableRoots/ },
      ];
      for (const { label, run, pattern } of corruptions) {
        f.writeWorker({}, f.writePins());
        run();
        assert.throws(() => publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert }), f.fallbackShip), pattern, label);
      }

      // Restore valid root, then test report thread_id/pid mismatch against workers.json.
      f.writeWorker({}, f.writePins());
      assert.throws(() => publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert, thread_id: 'other-thread' }), f.fallbackShip), /report thread_id does not match/);
      assert.throws(() => publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert, pid: process.pid + 1 }), f.fallbackShip), /report pid does not match/);

      // Ambiguous roots: two separate valid orchestrator roots both match the attempt -> refuse.
      const secondReports = path.join(otherRoot, 'reports');
      const dualRoots = [f.worktree, f.reports, secondReports];
      const secondPins = path.join(otherRoot, 'dispatch', 'MONO-725-a1', 'pins.json');
      put(secondPins, { root: otherRoot, worktree: f.worktree, ...id, baseRef: 'origin/main', workerWritableRoots: dualRoots });
      put(path.join(otherRoot, 'workers.json'), {
        'MONO-725': { issue: 'MONO-725', stage: 'mono-deliver', attempt: 1, ...id, worktree: f.worktree, thread_id: 'thread-725', pid: process.pid, pins: { file: secondPins, digest: sha(secondPins) } },
      });
      f.writeWorker({}, f.writePins({ workerWritableRoots: dualRoots }));
      fs.rmSync(f.fallbackShip, { force: true });
      fs.rmSync(path.join(f.fallback, 'MONO-725-phase-ship-a1-s1.json'), { force: true });
      put(f.fallbackShip, { ...f.phase('ship', 1, { status: 'green', certificate: cert }, dualRoots), publishedAt: first.publishedAt });
      assert.throws(() => publishPhase(f.phase('ship', 2, { status: 'green', certificate: cert }, dualRoots), f.fallbackShip), /ambiguous trusted orchestrator root/);
    } finally {
      f.cleanup();
      fs.rmSync(otherRoot, { recursive: true, force: true });
      fs.rmSync(otherWorktree, { recursive: true, force: true });
    }
  }

  // 5. Live CLI run: standard `delivery-state.mjs publish --report ... --output <worktree>/.orchestrator/...` without --root.
  {
    const f = setup({ predecessorsInFallback: false });
    try {
      const cert = certFor('MONO-725');
      const cli = path.join(checkout, 'scripts/delivery-state.mjs');
      const runPublish = (name, payload) => {
        const candidateFile = path.join(f.worktree, `${name}.json`);
        put(candidateFile, payload);
        return spawnSync(process.execPath, [cli, 'publish', '--report', candidateFile, '--output', f.fallbackShip], { encoding: 'utf8' });
      };
      const firstRun = runPublish('ship-1', f.phase('ship', 1, { status: 'green', certificate: cert }));
      assert.equal(firstRun.status, 0, firstRun.stderr);
      assert.match(firstRun.stdout, /delivery-state publish: pass/);
      const first = JSON.parse(fs.readFileSync(f.fallbackShip, 'utf8'));
      recordGreenShip({ root: f.root, worktree: f.worktree }, first);
      const secondRun = runPublish('ship-2', f.phase('ship', 2, { status: 'green', certificate: cert }));
      assert.equal(secondRun.status, 0, secondRun.stderr);
      assert.match(secondRun.stdout, /delivery-state publish: pass/);
      const second = JSON.parse(fs.readFileSync(f.fallbackShip, 'utf8'));
      assert.equal(second.sequence, 2);
      recordGreenShip({ root: f.root, worktree: f.worktree }, second);
      const parkedRun = runPublish('ship-3', f.phase('ship', 3, { status: 'parked', reason: 'needs-decision', text: 'owner question', certificate: null }));
      assert.equal(parkedRun.status, 0, parkedRun.stderr);
      assert.match(parkedRun.stdout, /delivery-state publish: pass/);
      assert.equal(JSON.parse(fs.readFileSync(f.fallbackShip, 'utf8')).status, 'parked');
    } finally { f.cleanup(); }
  }
});

test('MONO-1084 blocker 1: timezone change keeps live worker alive via UTC procStartEpoch while reused PID and prior boot are dead', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1084-tz-'));
  const savedTz = process.env.TZ;
  try {
    const epoch = processStartEpoch(process.pid);
    assert.ok(Number.isFinite(epoch), 'real ps must expose UTC procStartEpoch');
    const bootUuid = currentBootUuid();
    const nyStart = execFileSync('ps', ['-p', String(process.pid), '-o', 'lstart='], {
      encoding: 'utf8', env: { ...process.env, LC_TIME: 'C', TZ: 'America/New_York' },
    }).trim();
    const tokyoStart = execFileSync('ps', ['-p', String(process.pid), '-o', 'lstart='], {
      encoding: 'utf8', env: { ...process.env, LC_TIME: 'C', TZ: 'Asia/Tokyo' },
    }).trim();
    assert.notEqual(nyStart, tokyoStart, 'local lstart string must differ across timezones');

    process.env.TZ = 'Asia/Tokyo';
    const entry = {
      issue: 'MONO-901', attempt: 1, pid: process.pid,
      procStart: nyStart, procStartEpoch: epoch,
      ...(bootUuid ? { bootUuid } : {}),
    };
    assert.equal(isLiveRegisteredWorker(entry), true, 'TZ shift must not turn a live worker into dead');
    atomicJson(path.join(root, 'workers.json'), { 'MONO-901': entry });
    assert.throws(
      () => checkSpawnAvailability({ root, issue: 'MONO-901' }),
      /live worker is still running/,
      'second attempt must be refused after TZ shift while worker is still live',
    );

    // Same PID with a different UTC procStartEpoch means PID reuse -> dead -> next attempt admitted.
    const reused = { ...entry, procStartEpoch: epoch - 60_000 };
    assert.equal(isLiveRegisteredWorker(reused), false);
    atomicJson(path.join(root, 'workers.json'), { 'MONO-901': reused });
    assert.equal(checkSpawnAvailability({ root, issue: 'MONO-901' }).used, 1);

    // Same PID and epoch from a different bootUuid -> dead -> next attempt admitted.
    if (bootUuid) {
      const foreignBoot = bootUuid.toLowerCase() === '00000000-0000-4000-8000-000000000000'
        ? '11111111-1111-4111-8111-111111111111'
        : '00000000-0000-4000-8000-000000000000';
      const priorBoot = { ...entry, bootUuid: foreignBoot };
      assert.equal(isLiveRegisteredWorker(priorBoot), false);
      atomicJson(path.join(root, 'workers.json'), { 'MONO-901': priorBoot });
      assert.equal(checkSpawnAvailability({ root, issue: 'MONO-901' }).used, 1);
    }
  } finally {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MONO-1084 blocker 3: retire finalize and wait-mode consumeAck serialize workers.json through workers.lock without losing live worker B', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1084-registry-race-'));
  try {
    const epoch = processStartEpoch(process.pid);
    const procStart = processStart(process.pid);
    const bootUuid = currentBootUuid();
    const workersFile = path.join(root, 'workers.json');
    const lockFile = workersLockFile(root);
    const liveLock = { pid: process.pid, procStart, procStartEpoch: epoch, bootUuid, lockId: 'concurrent-launcher-b', createdAt: new Date().toISOString() };
    const workerB = { issue: 'MONO-902', stage: 'mono-deliver', attempt: 1, pid: process.pid, procStart, procStartEpoch: epoch };

    // 3a. retire.mjs finalize(): while finalize waits on workers.lock, launcher B adds MONO-902 and releases the lock.
    const workerA = { issue: 'MONO-901', stage: 'mono-deliver', attempt: 1, pid: 999999, procStart: 'dead-a' };
    atomicJson(workersFile, { 'MONO-901': workerA });
    atomicJson(lockFile, liveLock);
    let injectedB = false;
    finalizeRetire(
      { root, issue: 'MONO-901', attempt: 1, mode: 'retry' },
      { issue: 'MONO-901', attempt: 1, mode: 'retry', moved: [], left: [], stopped: [] },
      {
        registryLockOptions: {
          onWait() {
            if (!injectedB) {
              injectedB = true;
              const cur = readJson(workersFile);
              cur['MONO-902'] = workerB;
              atomicJson(workersFile, cur);
              fs.unlinkSync(lockFile);
            }
            return true;
          },
        },
      },
    );
    assert.equal(injectedB, true, 'retire finalize must acquire workers.lock before writing workers.json');
    const afterRetire = readJson(workersFile);
    assert.equal(afterRetire['MONO-901'], undefined, 'retired attempt A must be removed');
    assert.deepEqual(afterRetire['MONO-902'], workerB, 'concurrent live worker B must not be lost by retire');

    // 3b. consume-gate-ack.mjs wait-mode last_wait + gates update:
    // consumeAck reads stale workers.json containing only A; while it waits on workers.lock for its
    // last_wait write, launcher B adds MONO-902 to workers.json and releases workers.lock.
    const worktree = path.join(root, 'wt');
    const log = path.join(root, 'logs', 'MONO-901-mono-deliver-a1.jsonl');
    const cid = 'cid-race-wait-1';
    fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.mkdirSync(path.join(worktree, '.orchestrator'), { recursive: true });
    fs.writeFileSync(log, [
      JSON.stringify({ event: 'init', conversation_id: cid, init: { model: 'gemini-4-neon-high' } }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: cid, step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command',
          tool_info: { name: 'run_command', parameters: { CommandLine: `node delivery-state.mjs wait-ack --root '${root}' --issue MONO-901 --attempt 1` } },
        },
      }),
    ].join('\n') + '\n');
    const waitWorkerA = {
      issue: 'MONO-901', stage: 'mono-deliver', transport: 'agy-cli', handshake: 'wait',
      attempt: 1, pid: process.pid, procStart, procStartEpoch: epoch,
      thread_id: cid, log, worktree, gates: ['identity'], lifecycle_moves: [],
    };
    const ack = { issue: 'MONO-901', phase: 'gate', status: 'gates-passed', gates: [{ gate: 'identity', status: 'pass', evidence: 'ok' }] };
    atomicJson(path.join(root, 'reports', 'MONO-901-gate-ack-a1.json'), ack);
    atomicJson(workersFile, { 'MONO-901': waitWorkerA });
    atomicJson(lockFile, liveLock);
    let injectedDuringAck = false;
    const ackResult = await consumeAck({
      root, issue: 'MONO-901', attempt: 1, outcome: 'applied', readback: [],
      registryLockOptions: {
        onWait() {
          if (!injectedDuringAck) {
            injectedDuringAck = true;
            const cur = readJson(workersFile);
            cur['MONO-902'] = workerB;
            atomicJson(workersFile, cur);
            fs.unlinkSync(lockFile);
          }
          return true;
        },
      },
    });
    assert.deepEqual(ackResult, { issue: 'MONO-901', attempt: 1, outcome: 'applied' });
    assert.equal(injectedDuringAck, true, 'consumeAck last_wait write must serialize under workers.lock');
    const afterAck = readJson(workersFile);
    assert.equal(afterAck['MONO-901'].gates, undefined, 'consumed gates must be cleared on A');
    assert.equal(afterAck['MONO-901'].last_wait?.gateAckDigest, digest(ack), 'last_wait must be persisted on A');
    assert.deepEqual(afterAck['MONO-902'], workerB, 'concurrent live worker B must not be lost by wait-mode consumeAck');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-1084 blocker 4: crashed workers.lock is reclaimed by pid/bootUuid/procStartEpoch while live holder is awaited', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1084-lock-reclaim-'));
  try {
    const lockFile = workersLockFile(root);
    const realBoot = currentBootUuid();
    const realEpoch = processStartEpoch(process.pid);
    const realStart = processStart(process.pid);

    // 1. Dead PID -> reclaimed immediately without ELOCKED.
    atomicJson(lockFile, { pid: 999999999, bootUuid: realBoot, procStartEpoch: 1700000000000, lockId: 'dead-pid' });
    assert.equal(updateRegistryFiles(root, holder => holder.pid), process.pid);
    assert.equal(fs.existsSync(lockFile), false);

    // 2. Reused live PID with different UTC procStartEpoch -> reclaimed immediately.
    atomicJson(lockFile, { pid: process.pid, bootUuid: realBoot, procStartEpoch: realEpoch - 60_000, lockId: 'reused-pid' });
    assert.equal(updateRegistryFiles(root, () => 'reclaimed-reused'), 'reclaimed-reused');
    assert.equal(fs.existsSync(lockFile), false);

    // 3. Prior boot UUID with same live PID & procStartEpoch -> reclaimed immediately.
    if (realBoot) {
      const foreignBoot = realBoot.toLowerCase() === '00000000-0000-4000-8000-000000000000'
        ? '11111111-1111-4111-8111-111111111111'
        : '00000000-0000-4000-8000-000000000000';
      atomicJson(lockFile, { pid: process.pid, bootUuid: foreignBoot, procStartEpoch: realEpoch, lockId: 'prior-boot' });
      assert.equal(updateRegistryFiles(root, () => 'reclaimed-boot'), 'reclaimed-boot');
      assert.equal(fs.existsSync(lockFile), false);
    }

    // 4. Corrupt lock file + stale dead .reclaim marker -> both reclaimed cleanly.
    fs.writeFileSync(lockFile, '{truncated');
    atomicJson(`${lockFile}.reclaim`, { pid: 999999998, bootUuid: realBoot, procStartEpoch: 1700000000000, lockId: 'dead-reclaim' });
    assert.equal(updateRegistryFiles(root, () => 'reclaimed-corrupt'), 'reclaimed-corrupt');
    assert.equal(fs.existsSync(lockFile), false);
    assert.equal(fs.existsSync(`${lockFile}.reclaim`), false);

    // 5. Live holder (even with mismatched local procStart from TZ shift) is NOT stolen and is awaited until released.
    const liveHolder = {
      pid: process.pid, bootUuid: realBoot, procStart: 'Mon Jan  1 00:00:00 1970',
      procStartEpoch: realEpoch, lockId: 'live-holder-stays', createdAt: new Date().toISOString(),
    };
    atomicJson(lockFile, liveHolder);
    assert.throws(
      () => updateRegistryFiles(root, () => 'should-not-run', { waitMs: 0 }),
      error => error.code === 'ELOCKED',
      'a live holder lock must never be stolen',
    );
    assert.equal(readJson(lockFile).lockId, 'live-holder-stays', 'live lock remains intact after timeout');

    let waits = 0;
    const waited = updateRegistryFiles(root, holder => {
      assert.equal(holder.pid, process.pid);
      assert.equal(holder.bootUuid, realBoot);
      return 'acquired-after-release';
    }, {
      onWait({ attempt }) {
        waits = attempt;
        if (attempt === 2) fs.unlinkSync(lockFile);
        return true;
      },
    });
    assert.equal(waited, 'acquired-after-release');
    assert.equal(waits, 2, 'must wait for live holder without stealing, then acquire immediately on release');
    assert.equal(fs.existsSync(lockFile), false);
    assert.ok(realStart !== null || realEpoch !== null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-1084 blocker 5: append-only PREAPPLY rollback preserves concurrent DISPATCHED lines and invalidates active PREAPPLY', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1084-ledger-append-'));
  try {
    const ledger = path.join(root, 'ledger.md');
    const preapplyA = 'PREAPPLY MONO-901 1111111111111111111111111111111111111111 per mandate https://linear.app/x/issue/MONO-901#comment-1';
    const dispatchedB = 'DISPATCHED MONO-902 a1: /tmp/dispatch.md; pins deadbeef; profile full; snapshot extracts';

    appendLedgerLine(ledger, preapplyA);
    assert.equal(hasActivePreapplyLedger(ledger, preapplyA), true);

    // Concurrent worker B appends its DISPATCHED line before A rolls back.
    appendLedgerLine(ledger, dispatchedB);
    const beforeRollback = fs.readFileSync(ledger, 'utf8');

    // A rolls back by appending PREAPPLY_ROLLBACK, never rewriting ledger.md.
    appendLedgerLine(ledger, preapplyRollbackBody(preapplyA));
    const afterRollback = fs.readFileSync(ledger, 'utf8');
    assert.ok(afterRollback.startsWith(beforeRollback), 'rollback must strictly append to ledger.md without rewriting');
    assert.ok(afterRollback.includes(dispatchedB), 'concurrent B DISPATCHED line must remain intact');
    assert.equal(hasActivePreapplyLedger(ledger, preapplyA), false, 'rolled-back PREAPPLY must no longer be active');

    // A later successful retry appends a fresh PREAPPLY line and re-activates it while preserving history.
    appendLedgerLine(ledger, preapplyA);
    assert.equal(hasActivePreapplyLedger(ledger, preapplyA), true);
    assert.ok(fs.readFileSync(ledger, 'utf8').includes(dispatchedB));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-1119: waitForGateAck avoids post-sleep journal storms; atomicJson durable:false skips fsync; withLockSync fsyncs once across retries', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1119-ds-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  fs.mkdirSync(path.join(root, 'consumed'), { recursive: true });

  // 1. waitForGateAck calls journal() once across 20 post-wake polls before ackWaitSec elapses.
  const ackFile = path.join(root, 'reports', 'MONO-1119-gate-ack.json');
  const ackPayload = { issue: 'MONO-1119', phase: 'gate', status: 'gates-passed', gates: [] };
  atomicJson(ackFile, ackPayload);
  const ackMtime = Date.UTC(2026, 11, 22, 10, 0, 0);
  fs.utimesSync(ackFile, new Date(ackMtime), new Date(ackMtime));
  const consumedFile = path.join(root, 'consumed', 'MONO-1119-gate-ack-a1.json');
  let clock = ackMtime + 3_610_000;
  let journalCalls = 0;
  let polls = 0;
  const warnings = [];
  const sleepEvents = [
    { at: ackMtime + 10_000, type: 'Sleep', reason: 'Clamshell Sleep' },
    { at: ackMtime + 3_610_000, type: 'Wake', reason: null },
  ];
  const ackRes = await waitForGateAck(
    { root, issue: 'MONO-1119', attempt: 1, ack: ackFile, moves: [], config: { orchestration: { delivery: { ackWaitSec: 60, pollSec: 1 } } } },
    {
      now: () => clock,
      journal: () => { journalCalls += 1; return sleepEvents; },
      warn: msg => warnings.push(msg),
      sleep: async () => {
        polls += 1;
        clock += 1_000;
        if (polls === 20) {
          atomicJson(consumedFile, { issue: 'MONO-1119', attempt: 1, ackDigest: digest(ackPayload), outcome: 'applied', readback: [] });
        }
      },
    },
  );
  assert.equal(ackRes.outcome, 'applied');
  assert.equal(journalCalls, 1, `expected 1 journal() call across 20 post-wake polls, got ${journalCalls}`);
  assert.deepEqual(warnings, [], 'awake time remained below ackWaitSec (30s < 60s)');

  // 2. atomicJson({ durable: false }) skips fsyncSync; withLockSync contended retries fsync tmp only once.
  const origFsync = fs.fsyncSync;
  let fsyncCount = 0;
  fs.fsyncSync = (...args) => { fsyncCount += 1; return origFsync.apply(fs, args); };
  try {
    atomicJson(path.join(root, 'ephemeral.json'), { beat: 1 }, { durable: false });
    assert.equal(fsyncCount, 0, 'durable:false must not call fsyncSync');

    const lockFile = path.join(root, 'contended.lock');
    atomicJson(lockFile, {
      pid: process.pid,
      procStart: processStart(process.pid),
      procStartEpoch: processStartEpoch(process.pid),
      bootUuid: currentBootUuid(),
      lockId: 'holder-a',
      createdAt: new Date().toISOString(),
    }, { durable: false });
    fsyncCount = 0;
    const origOpen = fs.openSync;
    let tmpCreates = 0;
    fs.openSync = (p, ...rest) => {
      if (typeof p === 'string' && p.endsWith('.tmp')) tmpCreates += 1;
      return origOpen.call(fs, p, ...rest);
    };
    let retries = 0;
    try {
      const lockOut = withLockSync(lockFile, () => 'locked-ok', {
        reclaimDead: true,
        waitMs: 5_000,
        onWait({ attempt }) {
          retries = attempt;
          if (attempt === 5) fs.unlinkSync(lockFile);
          return true;
        },
      });
      assert.equal(lockOut, 'locked-ok');
      assert.equal(retries, 5);
      assert.equal(tmpCreates, 1, `contended withLockSync must create temp lock file once across retries, got ${tmpCreates}`);
      assert.equal(fsyncCount, 3, `contended withLockSync must fsync temp once + acquire/release syncDir (3 total), got ${fsyncCount}`);
    } finally {
      fs.openSync = origOpen;
    }
    assert.equal(processInfo(999_999_999), null, 'out-of-range dead PID must return null instead of throwing');
    assert.equal(processInfo(process.pid)?.pid, process.pid);
  } finally {
    fs.fsyncSync = origFsync;
  }
});

test('MONO-1125: single mono-deliver.json report evolves code -> ship, carries fields, works across readers, and keeps legacy phase-* fallback', async () => {
  const { captureCriteria, findShipReportFile, requirePredecessors } = await import('./delivery-state.mjs');
  const { confirmedShip, attemptDeployContext, landedShip, retiredShip, retireFiles } = await import('./orchestrator/command-state.mjs');
  const { shipReportFromPr } = await import('./ship-certificate.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1125-single-'));
  const reports = path.join(root, 'reports'), worktree = path.join(root, 'worktree');
  const issue = 'MONO-1125', head1 = 'a'.repeat(40), head2 = 'b'.repeat(40), fp = 'f'.repeat(64);
  const reportFile = path.join(reports, `${issue}-mono-deliver.json`);
  const id = { packVersion: 'test', sourceCommit: 'c'.repeat(40), surfaceRevision: 6 };
  try {
    fs.mkdirSync(worktree, { recursive: true });
    const issueFile = path.join(root, 'issue.md');
    fs.writeFileSync(issueFile, '# Критерии приемки\nГотово, когда:\n* Работает один отчёт\n');
    captureCriteria({ root, issue, attempt: 1, issueFile });

    // Ship before code is refused.
    assert.throws(() => publishPhase({
      ...id, issue, stage: 'mono-deliver', attempt: 1, phase: 'ship', sequence: 1, kind: 'phase', head: head1,
      status: 'green', phase_result: 'green', pr: 99, repo: 'o/r',
      capsule: { phase: 'ship', head: head1, decisions: [], writable_roots: [reports, worktree] },
    }, reportFile, root), /phase code report is missing/);

    // 1. Code exit writes the single attempt report.
    const codeReport = publishPhase({
      ...id, issue, stage: 'mono-deliver', attempt: 1, phase: 'code', sequence: 1, kind: 'phase', head: head1,
      phase_result: 'implemented-needs-preflight', branch: 'sasha/mono-1125',
      summary: 'Один отчёт на попытку.',
      criteria: [{ criterion: 'Работает один отчёт', done: true, outcome: 'confirmed', proof: 'test', result: 'pass', head: head1, worktree_fingerprint: fp }],
      not_built: [], not_verified: [], changed_files: ['scripts/delivery-state.mjs'],
      tests: { run: 'node --test', result: 'pass' },
      verification_items: [{ item: 'Работает один отчёт', status: 'pass', evidence: 'ok' }],
      capsule: { phase: 'code', head: head1, decisions: ['keep fallback'], writable_roots: [reports, worktree] },
    }, reportFile, root);
    assert.equal(codeReport.phase, 'code');
    const entry = { issue, stage: 'mono-deliver', attempt: 1, ...id, worktree, spawned_at: new Date(Date.now() - 5000).toISOString() };
    assert.equal(findShipReportFile(root, entry), null, 'code phase must not look like a ship report');
    assert.doesNotThrow(() => requirePredecessors({ ...id, issue, attempt: 1, phase: 'preflight', capsule: { writable_roots: [reports, worktree] } }, root, reports, 'admitting'));

    // 2. Preflight without head inherits previous head; Ship without head reads prReport.head (never stale code head).
    const preflightReport = publishPhase({ phase: 'preflight', sequence: 2, phase_result: 'ready' }, reportFile, root);
    assert.equal(preflightReport.head, head1);
    assert.equal(preflightReport.capsule.head, head1);
    assert.throws(() => publishPhase({ phase: 'ship', sequence: 3, status: 'green', phase_result: 'green' }, reportFile, root), /invalid phase identity/);

    const prReport = shipReportFromPr({ repo: 'o/r', number: 99, issue, head: head2, snapshot: { head: head2, checks: [], threads: [], botComments: [], mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE' } });
    const shipDelta = { phase: 'ship', sequence: 3, status: 'green', phase_result: 'green', prReport, text: 'PR #99 зелёный', next: 'mono:deploy' };
    const shipReport = publishPhase(shipDelta, reportFile, root);
    assert.deepEqual(publishPhase(shipDelta, reportFile, root), shipReport, 're-publishing the same ship delta is idempotent');
    assert.equal(shipReport.phase, 'ship');
    assert.equal(shipReport.head, head2);
    assert.equal(shipReport.summary, 'Один отчёт на попытку.');
    assert.equal(shipReport.criteria.length, 1);
    assert.deepEqual(shipReport.changed_files, ['scripts/delivery-state.mjs']);
    assert.deepEqual(shipReport.capsule, { phase: 'ship', head: head2, decisions: ['keep fallback'], writable_roots: [reports, worktree] });

    // 3. Readers (findShipReportFile, confirmedShip, attemptDeployContext, landedShip, retiredShip) consume the single file.
    const pinsFile = path.join(root, 'dispatch', `${issue}-a1`, 'pins.json');
    fs.mkdirSync(path.dirname(pinsFile), { recursive: true });
    fs.writeFileSync(pinsFile, JSON.stringify({ baseRef: 'origin/main' }));
    entry.pins = { file: pinsFile, digest: createHash('sha256').update(fs.readFileSync(pinsFile)).digest('hex') };
    fs.writeFileSync(path.join(root, 'workers.json'), JSON.stringify({ [issue]: entry }));
    assert.equal(findShipReportFile(root, entry), reportFile);
    assert.equal(confirmedShip(root, entry).report.head, head2);
    assert.equal(attemptDeployContext(root, entry, shipReport).pr, 99);
    assert.deepEqual(landedShip(root, entry, undefined, {}), { repo: 'o/r', pr: 99, head: head2, branch: 'main' });

    const rf = retireFiles(root, issue, 1);
    fs.mkdirSync(path.join(rf.archive, 'reports'), { recursive: true });
    fs.copyFileSync(reportFile, path.join(rf.archive, 'reports', `${issue}-mono-deliver.json`));
    fs.writeFileSync(path.join(rf.archive, 'entry.json'), JSON.stringify(entry));
    fs.writeFileSync(rf.receipt, JSON.stringify({ issue, attempt: 1, deployHead: head2 }));
    assert.deepEqual(retiredShip(root, issue, 1), { repo: 'o/r', pr: 99, head: head2, branch: 'main' });

    // 4. Bypassing code with a raw sequence=1 ship file is still refused by confirmedShip.
    fs.writeFileSync(reportFile, JSON.stringify({ ...shipReport, sequence: 1 }));
    assert.throws(() => confirmedShip(root, entry), /phase code report is foreign/);

    // 5. Legacy in-flight attempt with split phase-*.json + non-phase mono-deliver.json still passes via fallback.
    fs.writeFileSync(reportFile, JSON.stringify({ ...id, issue, stage: 'mono-deliver', attempt: 1, status: 'green', head: head2 }));
    fs.writeFileSync(path.join(reports, `${issue}-phase-code.json`), JSON.stringify(codeReport));
    fs.writeFileSync(path.join(reports, `${issue}-phase-ship.json`), JSON.stringify({ ...shipReport, sequence: 1 }));
    assert.equal(findShipReportFile(root, entry), path.join(reports, `${issue}-phase-ship.json`));
    assert.equal(confirmedShip(root, entry).report.head, head2);

    // 6. Stale legacy phase-ship.json from attempt 1 does not shadow current attempt 2 unified mono-deliver.json.
    const entry2 = { ...entry, attempt: 2 };
    fs.writeFileSync(path.join(root, 'workers.json'), JSON.stringify({ [issue]: entry2 }));
    fs.writeFileSync(reportFile, JSON.stringify({ ...codeReport, attempt: 2, sequence: 1 }));
    assert.equal(findShipReportFile(root, entry2), null, 'attempt 2 still in code must not pick stale attempt 1 phase-ship.json');
    fs.writeFileSync(reportFile, JSON.stringify({ ...shipReport, attempt: 2, sequence: 2 }));
    assert.equal(findShipReportFile(root, entry2), reportFile);
    assert.equal(confirmedShip(root, entry2).report.attempt, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-1125: stale phase-preflight.json from attempt 1 does not block publishing Ship for attempt 2, while same-attempt mailbox conflict still refuses', async () => {
  const { captureCriteria } = await import('./delivery-state.mjs');
  const { confirmedShip } = await import('./orchestrator/command-state.mjs');
  const { shipReportFromPr } = await import('./ship-certificate.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1125-stale-preflight-'));
  const reports = path.join(root, 'reports'), worktree = path.join(root, 'worktree');
  const issue = 'MONO-1125', head1 = 'a'.repeat(40), head2 = 'b'.repeat(40), fp = 'f'.repeat(64);
  const reportFile = path.join(reports, `${issue}-mono-deliver.json`);
  const id = { packVersion: 'test', sourceCommit: 'c'.repeat(40), surfaceRevision: 6 };
  try {
    fs.mkdirSync(reports, { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    const issueFile = path.join(root, 'issue.md');
    fs.writeFileSync(issueFile, '# Критерии приемки\nГотово, когда:\n* Работает один отчёт\n');
    captureCriteria({ root, issue, attempt: 2, issueFile });

    // Stale legacy phase-preflight.json left behind by aborted attempt 1 (0.83.0).
    fs.writeFileSync(path.join(reports, `${issue}-phase-preflight.json`), JSON.stringify({
      ...id, issue, stage: 'mono-deliver', attempt: 1, phase: 'preflight', sequence: 1, kind: 'phase',
      head: head1, phase_result: 'ready', publishedAt: new Date(Date.now() - 10_000).toISOString(),
      capsule: { phase: 'preflight', head: head1, decisions: [], writable_roots: [reports, worktree] },
    }));

    // Attempt 2 publishes code and then Ship into the unified mono-deliver.json.
    publishPhase({
      ...id, issue, stage: 'mono-deliver', attempt: 2, phase: 'code', sequence: 1, kind: 'phase', head: head2,
      phase_result: 'implemented-needs-preflight', summary: 'Попытка 2.',
      criteria: [{ criterion: 'Работает один отчёт', done: true, outcome: 'confirmed', proof: 'test', result: 'pass', head: head2, worktree_fingerprint: fp }],
      not_built: [], not_verified: [],
      capsule: { phase: 'code', head: head2, decisions: [], writable_roots: [reports, worktree] },
    }, reportFile, root);

    const prReport = shipReportFromPr({ repo: 'o/r', number: 99, issue, head: head2, snapshot: { head: head2, checks: [], threads: [], botComments: [], mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE' } });
    const ship = publishPhase({ phase: 'ship', sequence: 2, status: 'green', phase_result: 'green', prReport, text: 'ok', next: 'mono:deploy' }, reportFile, root);
    assert.equal(ship.attempt, 2);
    assert.equal(ship.phase, 'ship');

    const entry2 = { issue, stage: 'mono-deliver', attempt: 2, ...id, worktree, spawned_at: new Date(Date.now() - 5000).toISOString() };
    fs.writeFileSync(path.join(root, 'workers.json'), JSON.stringify({ [issue]: entry2 }));
    assert.equal(confirmedShip(root, entry2).report.attempt, 2);

    // Same-attempt conflicting phase-preflight.json across mailboxes still refuses.
    const pf2 = { ...id, issue, stage: 'mono-deliver', attempt: 2, phase: 'preflight', sequence: 1, kind: 'phase', head: head2, phase_result: 'ready', capsule: { phase: 'preflight', head: head2, decisions: [], writable_roots: [reports, worktree] } };
    fs.writeFileSync(path.join(reports, `${issue}-phase-preflight.json`), JSON.stringify(pf2));
    const fallbackPf = path.join(worktree, '.orchestrator', `${issue}-phase-preflight.json`);
    fs.mkdirSync(path.dirname(fallbackPf), { recursive: true });
    fs.writeFileSync(fallbackPf, JSON.stringify({ ...pf2, sequence: 2 }));
    assert.throws(() => confirmedShip(root, entry2), /phase preflight report is foreign or conflicts between mailboxes/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-1168: delivery-state --help lists qa-status', () => {
  const res = spawnSync(process.execPath, [path.resolve('scripts/delivery-state.mjs'), '--help'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /\bqa-status\b/);
});

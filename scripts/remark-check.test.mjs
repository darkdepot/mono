import './test-fixtures/host-slots-isolation.mjs';
import { fixturePack, guardVerificationRoot } from './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import test from './test-fixtures/shard.mjs';
import {
  DEFAULT_CHILD_EMERGENCY_MS,
  createSyntheticClock,
  spawnManagedChild,
  waitForFileState,
  waitForPromise,
} from './test-fixtures/ready-barrier.mjs';
import { atomicJson, digest, readJson, runtimePackRoot } from './runtime.mjs';
import { recordProductCatalog } from './decision-storage.mjs';
import { sha256File } from './orchestrator/command-state.mjs';
import { remarkDigest } from './code-review.mjs';
import {
  COLLECTOR_ALIVE_STALL_REASON,
  aliveFile,
  channel,
  checkedRemarks,
  collectRemarksOnce,
  proposalFile,
  readRegularJson,
  submitRemarks,
  withRemarkLock,
} from './remark-check.mjs';
import { startCollectorAlive, collectorScript } from './orchestrator/collector.mjs';
import { u6File, readyBlockers } from './ship-pr.mjs';
import { postCleanFreeze, postCleanReason, runHostVerification } from './gate.mjs';
import { settleHostRun, waitForRound, admitRound, recordResult, roundRequestName, writeCollectorHeartbeat } from './review-rounds.mjs';
import { usableHostVerificationSandbox } from './test-fixtures/host-verification-sandbox.mjs';

const HEAD = 'a'.repeat(40);
const OLDER = 'b'.repeat(40);
const OTHER_HEAD = 'c'.repeat(40);
const CHECKER = { model: 'fixture-checker', engine: 'claude', fingerprint: 'f'.repeat(64) };

function makeAttemptFixture(t, { issue = 'TEST-1', attempt = 2, transport = null, packRoot = runtimePackRoot() } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-u16-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'control');
  const worktree = path.join(dir, 'work');
  const evidenceRoot = path.join(dir, 'evidence');
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.mkdirSync(evidenceRoot, { recursive: true });
  const home = process.env.HOME;
  recordProductCatalog(dir, { home, env: {} });

  const pinsFile = path.join(root, 'dispatch', `${issue}-a${attempt}`, 'pins.json');
  const pins = {
    root,
    packRoot,
    evidenceRoot,
    worktree,
    workerWritableRoots: [worktree, path.join(root, 'reports')],
    modelRoutes: {
      ...(transport ? { workerTransport: transport } : {}),
      roles: { 'code-review-checker': CHECKER },
    },
  };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  const box = channel(binding);
  const request = { ...pins, pins: binding, head: HEAD, collectionId: `preflight-collect:${HEAD}:3` };
  const remark = { id: 'bot-1', source: 'bot', title: 'remark title', body: 'old text', urgent: false, head: HEAD };
  const live = [{ ...remark, digest: remarkDigest(remark) }];
  const remarks = [{ ...remark, decision: 'rejected', evidence: 'guarded at line 1' }];
  const input = path.join(worktree, 'proposal-input.json');
  const state = u6File(path.join(worktree, 'state.json'), HEAD);
  atomicJson(input, remarks);
  const context = {
    request,
    proof: { receipt: { digest: 'review-digest-1' } },
    repo: 'owner/repo',
    number: 1,
    base: OLDER,
    live,
    snapshot: { baseRefOid: OLDER },
  };
  const lockId = randomUUID();
  const collectorJsonFile = path.join(root, 'consumed', `${issue}-a${attempt}`, 'collector.json');
  const collectorLockFile = path.join(root, 'reports', `${issue}-collector-a${attempt}.lock`);
  const collectorAliveFile = aliveFile(root, issue, attempt);
  const writeCollectorFiles = ({
    pid = process.pid,
    procStart = 'fixture-start',
    id = lockId,
    ready = true,
    remarkProtocol = 1,
    collectorPack = packRoot,
    alivePack = packRoot,
    aliveIssue = issue,
    aliveAttempt = attempt,
    requestId = null,
    counter = 1,
    gate = undefined,
  } = {}) => {
    atomicJson(collectorJsonFile, {
      ...(remarkProtocol !== undefined ? { remarkProtocol } : {}),
      ...(collectorPack !== undefined ? { packRoot: collectorPack } : {}),
      lockId: id, pid, procStart,
    });
    atomicJson(collectorLockFile, {
      pid, procStart, lockId: id, ready, ...(gate !== undefined ? { gate } : {}),
    });
    atomicJson(collectorAliveFile, {
      pid, procStart, lockId: id, issue: aliveIssue, attempt: aliveAttempt,
      packRoot: alivePack, requestId, counter,
    });
  };
  writeCollectorFiles();

  const okResult = (verdict = 'confirmed', extra = {}) => ({
    head: HEAD,
    base: OLDER,
    model: CHECKER.model,
    engine: CHECKER.engine,
    remarks: remarks.map(item => ({ id: item.id, digest: remarkDigest(item), decision: item.decision })),
    verdicts: remarks.map(item => ({ id: item.id, verdict, weight: 'P3', harm: false, reason: 'checked', ...extra })),
  });

  return {
    dir, root, worktree, evidenceRoot, pinsFile, pins, binding, box, request,
    remark, live, remarks, input, state, context, lockId,
    collectorJsonFile, collectorLockFile, collectorAliveFile,
    writeCollectorFiles, okResult,
  };
}

test('U16 collector waiting: missing/unreadable files and every field mismatch fail immediately without grace', async t => {
  const f = makeAttemptFixture(t);
  // Seed a prior confirmed receipt so we also prove pre-admission refusal leaves prior intact.
  await submitRemarks(
    { pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD, input: f.input, state: f.state, remarks: f.remarks, pollMs: 1 },
    async () => { await collectRemarksOnce(f.binding, () => f.context, async () => f.okResult('confirmed')); return 1; },
  );
  const priorReceiptBytes = fs.readFileSync(f.box.file);
  const priorSignalBytes = fs.readFileSync(f.box.signal);

  const assertPreAdmissionRefusal = async (mutate, label) => {
    f.writeCollectorFiles();
    mutate();
    await assert.rejects(
      submitRemarks({
        pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD,
        input: f.input, state: f.state, remarks: f.remarks, graceMs: 60_000, pollMs: 1,
      }, async () => { assert.fail(`grace must not pause on ${label}`); }),
      /incompatible or unavailable collector/,
      `pre-admission refusal expected for ${label}`,
    );
    assert.deepEqual(fs.readFileSync(f.box.file), priorReceiptBytes, `prior receipt intact on ${label}`);
    assert.deepEqual(fs.readFileSync(f.box.signal), priorSignalBytes, `prior signal intact on ${label}`);
  };

  // Row 1: missing or unreadable collector.json, collector.lock, collector-alive.json (before proposal).
  for (const [label, target] of [
    ['missing collector.json', f.collectorJsonFile],
    ['missing collector.lock', f.collectorLockFile],
    ['missing collector-alive.json', f.collectorAliveFile],
  ]) {
    await assertPreAdmissionRefusal(() => fs.rmSync(target, { force: true }), label);
    await assertPreAdmissionRefusal(() => fs.writeFileSync(target, '{broken-json'), `corrupt ${label}`);
  }

  // Row 2: every field mismatch fails immediately without grace.
  const mismatches = [
    ['pid mismatch in alive', () => atomicJson(f.collectorAliveFile, { ...readJson(f.collectorAliveFile), pid: process.pid + 999 })],
    ['procStart mismatch in alive', () => atomicJson(f.collectorAliveFile, { ...readJson(f.collectorAliveFile), procStart: 'other-start' })],
    ['lockId mismatch in alive', () => atomicJson(f.collectorAliveFile, { ...readJson(f.collectorAliveFile), lockId: randomUUID() })],
    ['lockId mismatch in lock', () => atomicJson(f.collectorLockFile, { ...readJson(f.collectorLockFile), lockId: randomUUID() })],
    ['issue mismatch in alive', () => atomicJson(f.collectorAliveFile, { ...readJson(f.collectorAliveFile), issue: 'OTHER-9' })],
    ['attempt mismatch in alive', () => atomicJson(f.collectorAliveFile, { ...readJson(f.collectorAliveFile), attempt: 99 })],
    ['packRoot mismatch in alive', () => atomicJson(f.collectorAliveFile, { ...readJson(f.collectorAliveFile), packRoot: f.dir })],
    ['packRoot mismatch in collector.json', () => atomicJson(f.collectorJsonFile, { ...readJson(f.collectorJsonFile), packRoot: f.dir })],
    ['ready false in lock', () => atomicJson(f.collectorLockFile, { ...readJson(f.collectorLockFile), ready: false })],
    ['missing remarkProtocol', () => { const c = readJson(f.collectorJsonFile); delete c.remarkProtocol; atomicJson(f.collectorJsonFile, c); }],
    ['non-integer counter', () => atomicJson(f.collectorAliveFile, { ...readJson(f.collectorAliveFile), counter: 'bad' })],
  ];
  for (const [label, mutate] of mismatches) {
    await assertPreAdmissionRefusal(mutate, label);
  }

  // Also check missing/mismatched DURING wait refuses on the very next poll without waiting for grace.
  for (const [label, mutate] of [
    ['deleted collector.json during wait', () => fs.rmSync(f.collectorJsonFile, { force: true })],
    ['deleted collector.lock during wait', () => fs.rmSync(f.collectorLockFile, { force: true })],
    ['deleted collector-alive.json during wait', () => fs.rmSync(f.collectorAliveFile, { force: true })],
    ['mismatched lockId during wait', () => atomicJson(f.collectorAliveFile, { ...readJson(f.collectorAliveFile), lockId: randomUUID() })],
  ]) {
    f.writeCollectorFiles();
    let polls = 0;
    await assert.rejects(
      submitRemarks({
        pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD,
        input: f.input, state: f.state, remarks: f.remarks, graceMs: 60_000, pollMs: 1,
      }, async () => {
        polls += 1;
        if (polls === 1) mutate();
        return 100;
      }),
      /incompatible or unavailable collector/,
      label,
    );
    assert.equal(polls, 1, `must refuse immediately on next poll for ${label}`);
  }
});

test('U16 collector waiting: dead grace threshold, gate updates, empty/foreign requestId, clock jump, and request drop', async t => {
  const f = makeAttemptFixture(t);

  // Dead collector below grace keeps waiting; reaching grace refuses with exact Russian reason (even with live gate in lock).
  {
    f.writeCollectorFiles({ counter: 5, gate: { pid: process.pid, procStart: 'live-gate', processGroup: process.pid } });
    const clock = createSyntheticClock(1_000);
    let pauses = 0;
    await assert.rejects(
      submitRemarks({
        pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD,
        input: f.input, state: f.state, remarks: f.remarks, graceMs: 60_000, pollMs: 10_000,
      }, async (_box, ms) => { pauses += 1; return clock.sleep(ms); }),
      new RegExp(COLLECTOR_ALIVE_STALL_REASON),
    );
    assert.equal(pauses, 6, 'refuses once accumulated unchanged-counter pauses reach 60_000ms');
    assert.equal(clock.elapsed, 60_000, 'synthetic clock advances exactly to graceMs without real sleeps');
  }

  // Below threshold (50s dead) then counter ticks -> resets sum and continues past original 60s mark to succeed.
  {
    f.writeCollectorFiles({ counter: 1 });
    const clock = createSyntheticClock(1_000);
    let step = 0;
    const res = await submitRemarks({
      pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD,
      input: f.input, state: f.state, remarks: f.remarks, graceMs: 60_000, pollMs: 10_000,
    }, async (_box, ms) => {
      step += 1;
      // 5 pauses = 50s (< 60s) unchanged, then counter increments with null/foreign requestId and gate add/remove.
      if (step === 5) f.writeCollectorFiles({ counter: 2, requestId: null, gate: { pid: 99999, procStart: 'g', processGroup: 99999 } });
      if (step === 8) f.writeCollectorFiles({ counter: 3, requestId: randomUUID() }); // foreign requestId + gate cleared
      if (step === 12) await collectRemarksOnce(f.binding, () => f.context, async () => f.okResult('confirmed'));
      return clock.sleep(ms);
    });
    assert.equal(res.verdicts[0].verdict, 'confirmed');
    assert.equal(step, 12, 'waited past 120s total simulated pauses while counter kept ticking');
    assert.equal(clock.elapsed, 120_000);
  }

  // Receipt published AND requestId cleared between two reads (including mid-poll race after seenOwnRequest=true) -> accepted!
  {
    f.writeCollectorFiles({ counter: 10 });
    let step = 0;
    const res = await submitRemarks({
      pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD,
      input: f.input, state: f.state, remarks: f.remarks, graceMs: 60_000, pollMs: 1000,
    }, async () => {
      step += 1;
      const proposal = readJson(f.box.signal);
      if (step === 1) {
        f.writeCollectorFiles({ counter: 11, requestId: proposal.id });
      } else if (step === 2) {
        await collectRemarksOnce(f.binding, () => f.context, async () => f.okResult('confirmed'));
        f.writeCollectorFiles({ counter: 12, requestId: null });
      }
      return 1000;
    });
    assert.equal(res.verdicts[0].verdict, 'confirmed');
  }

  // Own requestId appeared then disappeared WITHOUT a final receipt -> rereads receipt once, then refuses!
  {
    f.writeCollectorFiles({ counter: 20 });
    let step = 0;
    await assert.rejects(
      submitRemarks({
        pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD,
        input: f.input, state: f.state, remarks: f.remarks, graceMs: 60_000, pollMs: 1000,
      }, async () => {
        step += 1;
        const proposal = readJson(f.box.signal);
        if (step === 1) f.writeCollectorFiles({ counter: 21, requestId: proposal.id });
        else if (step === 2) f.writeCollectorFiles({ counter: 22, requestId: null });
        return 1000;
      }),
      /without publishing a final receipt/,
    );
    assert.equal(step, 2);
  }

  // Wall-clock jump (+3h and -3h) never aborts a healthy wait.
  {
    f.writeCollectorFiles({ counter: 30 });
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      let step = 0;
      const res = await submitRemarks({
        pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD,
        input: f.input, state: f.state, remarks: f.remarks, graceMs: 60_000, pollMs: 5000,
      }, async () => {
        step += 1;
        if (step === 1) offset = 3 * 3600_000;
        if (step === 2) { offset = -3 * 3600_000; f.writeCollectorFiles({ counter: 31 }); }
        if (step === 3) await collectRemarksOnce(f.binding, () => f.context, async () => f.okResult('confirmed'));
        return 5000;
      });
      assert.equal(res.verdicts[0].verdict, 'confirmed');
    } finally { Date.now = realNow; }
  }

  // New collector replacing a dead one:
  // (a) Taken pending proposal -> closed with 'collector interrupted, repeat check'
  {
    f.writeCollectorFiles({ pid: 11111, procStart: 'old-start', counter: 1 });
    let step = 0;
    await assert.rejects(
      submitRemarks({
        pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD,
        input: f.input, state: f.state, remarks: f.remarks, graceMs: 60_000, pollMs: 10_000,
      }, async () => {
        step += 1;
        const proposal = readJson(f.box.signal);
        if (step === 1) {
          // Old collector admitted pending receipt and advertised requestId, then died.
          const pending = { id: proposal.id, proposal: digest(proposal), decisions: proposal.remarks, error: 'incomplete', pending: true };
          atomicJson(f.box.file, { receipt: pending, checksum: digest(pending) });
          f.writeCollectorFiles({ pid: 11111, procStart: 'old-start', counter: 2, requestId: proposal.id });
        } else if (step === 3) {
          // New collector starts with new pid/procStart and runs collectRemarksOnce.
          f.writeCollectorFiles({ pid: 22222, procStart: 'new-start', counter: 1, requestId: null });
          await collectRemarksOnce(f.binding, () => f.context, async () => f.okResult('confirmed'));
        }
        return 10_000;
      }),
      /collector interrupted, repeat check/,
    );
  }

  // (b) Untaken proposal -> new collector processes normally and confirms!
  {
    f.writeCollectorFiles({ pid: 33333, procStart: 'old-start-2', counter: 1 });
    let step = 0;
    const res = await submitRemarks({
      pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD,
      input: f.input, state: f.state, remarks: f.remarks, graceMs: 60_000, pollMs: 20_000,
    }, async () => {
      step += 1;
      if (step === 2) {
        f.writeCollectorFiles({ pid: 44444, procStart: 'new-start-2', counter: 1, requestId: null });
        await collectRemarksOnce(f.binding, () => f.context, async () => f.okResult('confirmed'));
      }
      return 20_000;
    });
    assert.equal(res.verdicts[0].verdict, 'confirmed');
  }

  // Proposal or remarks input modified while waiting -> immediate refusal.
  for (const kind of ['proposal', 'input']) {
    f.writeCollectorFiles({ counter: 40 });
    atomicJson(f.input, f.remarks);
    await assert.rejects(
      submitRemarks({
        pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD,
        input: f.input, state: f.state, remarks: f.remarks, graceMs: 60_000, pollMs: 1000,
      }, async () => {
        if (kind === 'proposal') atomicJson(f.box.signal, { ...readJson(f.box.signal), head: OTHER_HEAD });
        else atomicJson(f.input, [{ ...f.remarks[0], evidence: 'tampered while waiting' }]);
        return 1000;
      }),
      kind === 'proposal' ? /proposal changed while waiting/ : /input changed/,
    );
    atomicJson(f.input, f.remarks);
  }
});

test('collector-alive worker thread: ticks while main loop is synchronously blocked past synthetic grace, respawns on crash, unrefs cleanly, and orders requestId after receipt', async t => {
  const f = makeAttemptFixture(t);
  let respawns = 0;
  const alive = await startCollectorAlive({
    root: f.root, issue: 'TEST-1', attempt: 2,
    pid: process.pid, procStart: 'worker-thread-test', lockId: f.lockId,
    packRoot: f.pins.packRoot, intervalMs: 30,
    onRespawn: () => { respawns += 1; },
  });
  t.after(() => alive.stop());

  // 1. First write already completed before startCollectorAlive resolved (pre-ready invariant).
  const initial = readJson(f.collectorAliveFile);
  assert.equal(initial.counter, 1);
  assert.equal(initial.requestId, null);
  assert.equal(initial.lockId, f.lockId);
  assert.equal(initial.issue, 'TEST-1');
  assert.equal(initial.attempt, 2);
  atomicJson(f.collectorJsonFile, { remarkProtocol: 1, packRoot: f.pins.packRoot, lockId: f.lockId, pid: process.pid, procStart: 'worker-thread-test' });
  atomicJson(f.collectorLockFile, { pid: process.pid, procStart: 'worker-thread-test', lockId: f.lockId, ready: true });

  // 2. Main event loop synchronously blocked (zero event-loop yield) while real worker thread keeps incrementing counter.
  // Also prove concurrent readRegularJson never fails with nlink=0 while the worker thread atomically renames collector-alive.json.
  const counterBeforeBlock = readJson(f.collectorAliveFile).counter;
  const sab = new Int32Array(new SharedArrayBuffer(4));
  const blockDeadline = Date.now() + DEFAULT_CHILD_EMERGENCY_MS;
  let counterWhileBlocked = counterBeforeBlock;
  while (counterWhileBlocked < counterBeforeBlock + 2 && Date.now() < blockDeadline) {
    Atomics.wait(sab, 0, 0, 20);
    const snap = readRegularJson(f.collectorAliveFile, 'collector-alive.json');
    if (snap.counter > counterWhileBlocked) counterWhileBlocked = snap.counter;
  }
  assert.ok(
    counterWhileBlocked >= counterBeforeBlock + 2,
    `worker thread must tick while main loop is synchronously blocked (${counterBeforeBlock} -> ${counterWhileBlocked})`,
  );

  // Also prove submitRemarks stays alive across synthetic graceMs while a real collector child process
  // has its main event loop synchronously blocked: synchronized strictly via ready/state handshakes,
  // file-change events, and a synthetic clock (no fixed sleeps, 60s emergency child ceiling, finally cleanup).
  const workerScript = path.join(f.dir, 'blocked-collector.mjs');
  fs.writeFileSync(workerScript, `
    import readline from 'node:readline';
    import { startCollectorAlive } from ${JSON.stringify(path.resolve('scripts/orchestrator/collector.mjs'))};
    import { collectRemarksOnce } from ${JSON.stringify(path.resolve('scripts/remark-check.mjs'))};
    import { atomicJson, readJson } from ${JSON.stringify(path.resolve('scripts/runtime.mjs'))};
    const cfg = JSON.parse(process.argv[2]);
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const queued = [];
    const waiters = [];
    rl.on('line', line => {
      const next = waiters.shift();
      if (next) next(line.trim());
      else queued.push(line.trim());
    });
    const nextCommand = () => queued.length ? Promise.resolve(queued.shift()) : new Promise(resolve => waiters.push(resolve));

    const alive = await startCollectorAlive({
      root: cfg.root, issue: 'TEST-1', attempt: 2,
      pid: process.pid, procStart: 'blocked-child', lockId: cfg.lockId,
      packRoot: cfg.packRoot, intervalMs: 25,
    });
    try {
      atomicJson(cfg.collectorJsonFile, { remarkProtocol: 1, packRoot: cfg.packRoot, lockId: cfg.lockId, pid: process.pid, procStart: 'blocked-child' });
      atomicJson(cfg.collectorLockFile, { pid: process.pid, procStart: 'blocked-child', lockId: cfg.lockId, ready: true });
      process.stdout.write('READY\\n');

      const blockCmd = await nextCommand();
      if (blockCmd !== 'BLOCK') throw new Error('expected BLOCK, got ' + blockCmd);
      const startCounter = readJson(alive.file).counter;
      process.stdout.write('BLOCKING ' + startCounter + '\\n');
      const waitBuf = new Int32Array(new SharedArrayBuffer(4));
      const emergencyDeadline = Date.now() + ${DEFAULT_CHILD_EMERGENCY_MS};
      let currentCounter = startCounter;
      while (currentCounter < startCounter + 3 && Date.now() < emergencyDeadline) {
        Atomics.wait(waitBuf, 0, 0, 20);
        try {
          const disk = readJson(alive.file);
          if (disk.counter > currentCounter) currentCounter = disk.counter;
        } catch {}
      }
      process.stdout.write('UNBLOCKED ' + currentCounter + '\\n');

      const collectCmd = await nextCommand();
      if (collectCmd !== 'COLLECT') throw new Error('expected COLLECT, got ' + collectCmd);
      await collectRemarksOnce(cfg.binding, () => cfg.context, async () => cfg.okResult, {
        onStart: id => alive.setRequest(id),
        onFinish: () => alive.setRequest(null),
      });
      process.stdout.write('COLLECTED\\n');

      const stopCmd = await nextCommand();
      if (stopCmd !== 'STOP') throw new Error('expected STOP, got ' + stopCmd);
    } finally {
      rl.close();
      await alive.stop();
    }
    process.stdout.write('STOPPED\\n');
  `);
  await alive.stop();

  const child = await spawnManagedChild(
    process.execPath,
    [workerScript, JSON.stringify({
      root: f.root, lockId: f.lockId, packRoot: f.pins.packRoot,
      collectorJsonFile: f.collectorJsonFile, collectorLockFile: f.collectorLockFile,
      binding: f.binding, context: f.context, okResult: f.okResult('confirmed'),
    })],
    { readyMarker: 'READY', emergencyTimeoutMs: DEFAULT_CHILD_EMERGENCY_MS, label: 'blocked-collector' },
  );
  try {
    assert.equal(readJson(f.collectorLockFile).procStart, 'blocked-child');
    const clock = createSyntheticClock(0);
    let waitStep = 0;
    let observedCounter = readJson(f.collectorAliveFile).counter;
    const waitForCounterAdvance = async () => {
      const next = await waitForFileState(
        f.collectorAliveFile,
        file => {
          const disk = readRegularJson(file, 'collector-alive.json');
          return disk.procStart === 'blocked-child' && disk.counter > observedCounter ? disk.counter : false;
        },
        { child: child.child, label: 'collector-alive counter advance', getDiagnostics: () => child.stderr.output },
      );
      observedCounter = next;
    };

    const blockedRes = await submitRemarks({
      pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD,
      input: f.input, state: f.state, remarks: f.remarks, graceMs: 600, pollMs: 300,
    }, async (_box, ms) => {
      waitStep += 1;
      if (waitStep === 1) {
        child.sendLine('BLOCK');
        await child.stdout.waitFor('BLOCKING ', { child: child.child, getDiagnostics: () => child.stderr.output });
        await waitForCounterAdvance();
      } else if (waitStep === 2) {
        await waitForCounterAdvance();
      } else if (waitStep === 3) {
        await child.stdout.waitFor('UNBLOCKED ', { child: child.child, getDiagnostics: () => child.stderr.output });
        await waitForCounterAdvance();
        child.sendLine('COLLECT');
        await child.stdout.waitFor('COLLECTED', { child: child.child, getDiagnostics: () => child.stderr.output });
      }
      // Synthetic elapsed wait exceeds graceMs (3 * 300ms = 900ms > 600ms), proving real worker ticks reset stall tracking.
      return clock.sleep(ms);
    });
    assert.equal(blockedRes.verdicts[0].verdict, 'confirmed');
    assert.equal(clock.elapsed, 900);
    child.sendLine('STOP');
    await child.stdout.waitFor('STOPPED', { child: child.child, getDiagnostics: () => child.stderr.output });
    const childExit = await child.waitForExit({ timeoutMs: DEFAULT_CHILD_EMERGENCY_MS });
    assert.equal(childExit.code, 0, `blocked-collector exited with ${childExit.code}: ${child.stderr.output}`);
  } finally {
    await child.stop();
  }

  // 3. Worker thread crash -> collector automatically respawns with strictly monotonic counter and preserved requestId.
  let resolveRespawn;
  const respawned = new Promise(resolve => { resolveRespawn = resolve; });
  const alive2 = await startCollectorAlive({
    root: f.root, issue: 'TEST-1', attempt: 2,
    pid: process.pid, procStart: 'respawn-test', lockId: f.lockId,
    packRoot: f.pins.packRoot, intervalMs: 30,
    onRespawn: () => { respawns += 1; resolveRespawn(); },
  });
  t.after(() => alive2.stop());
  const reqId = randomUUID();
  await alive2.setRequest(reqId);
  const beforeCrash = readJson(f.collectorAliveFile);
  assert.equal(beforeCrash.requestId, reqId);
  await alive2.worker.terminate();
  await waitForPromise(respawned, { timeoutMs: DEFAULT_CHILD_EMERGENCY_MS, label: 'collector-alive worker respawn' });
  assert.ok(respawns >= 1, 'crashed worker thread must be respawned');
  const afterRespawn = readJson(f.collectorAliveFile);
  assert.ok(afterRespawn.counter > beforeCrash.counter, 'counter stays strictly monotonic across respawn');
  assert.equal(afterRespawn.requestId, reqId, 'requestId preserved across respawn');

  // 4. Strict ordering: final receipt is published BEFORE requestId is cleared to null.
  const order = [];
  const proposal = { id: randomUUID(), pins: f.binding.digest, base: OLDER, head: HEAD, remarks: f.remarks };
  atomicJson(f.box.signal, proposal);
  await collectRemarksOnce(f.binding, () => f.context, async () => {
    const mid = readJson(f.collectorAliveFile);
    assert.equal(mid.requestId, proposal.id);
    return f.okResult('confirmed');
  }, {
    onStart: async id => { await alive2.setRequest(id); order.push('start'); },
    onFinish: async () => {
      const saved = readJson(f.box.file);
      assert.equal(saved.receipt.id, proposal.id);
      assert.equal(saved.receipt.pending, undefined, 'final receipt must already be durable before clearing requestId');
      await alive2.setRequest(null);
      assert.equal(readJson(f.collectorAliveFile).requestId, null);
      order.push('finish');
    },
  });
  assert.deepEqual(order, ['start', 'finish']);
  await alive2.stop();

  // 5. Worker thread is unref'd: a standalone Node process starting it exits naturally without stop().
  const unrefScript = path.join(f.dir, 'unref-test.mjs');
  fs.writeFileSync(unrefScript, `
    import { startCollectorAlive } from ${JSON.stringify(path.resolve('scripts/orchestrator/collector.mjs'))};
    await startCollectorAlive({
      root: ${JSON.stringify(f.root)}, issue: 'TEST-1', attempt: 2,
      pid: process.pid, procStart: 'unref-test', lockId: ${JSON.stringify(f.lockId)},
      packRoot: ${JSON.stringify(f.pins.packRoot)}, intervalMs: 5000,
    });
  `);
  const unrefChild = await spawnManagedChild(process.execPath, [unrefScript], {
    emergencyTimeoutMs: DEFAULT_CHILD_EMERGENCY_MS,
    label: 'collector-alive-unref',
  });
  try {
    const unrefExit = await unrefChild.waitForExit({ timeoutMs: DEFAULT_CHILD_EMERGENCY_MS });
    assert.equal(unrefExit.code, 0, `unref'd worker thread must not keep process alive: ${unrefChild.stderr.output}`);
    assert.equal(readJson(f.collectorAliveFile).procStart, 'unref-test');
  } finally {
    await unrefChild.stop();
  }
});

test('AE9 refusals: forged proposal fields, wrong model/commit/attempt/pack, mid-check mutations, symlink/hardlink/FIFO, malformed model answers, and S9 agy-cli', async t => {
  const f = makeAttemptFixture(t);
  const runCollect = (ctx, runFn) => collectRemarksOnce(f.binding, ctx, runFn);

  // Seed initial valid receipt.
  await submitRemarks(
    { pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD, input: f.input, state: f.state, remarks: f.remarks, pollMs: 1 },
    async () => { await runCollect(() => f.context, async () => f.okResult('confirmed')); return 1; },
  );
  assert.equal(checkedRemarks(f.context, f.state).verdicts[0].verdict, 'confirmed');

  // 1. Forged verdict or extra model field in proposal -> invalidates prior receipt, collector publishes error, ready refuses.
  for (const extra of [
    { verdicts: [{ id: 'bot-1', verdict: 'confirmed', weight: 'P3', harm: false, reason: 'forged' }] },
    { model: 'other-model' },
  ]) {
    const forged = { id: randomUUID(), pins: f.binding.digest, base: OLDER, head: HEAD, remarks: f.remarks, ...extra };
    atomicJson(f.box.signal, forged);
    assert.throws(() => checkedRemarks(f.context, f.state), /missing, superseded or changed request|missing or stale receipt/);
    await runCollect(() => f.context, async () => { assert.fail('model must not run on forged proposal'); });
    const rec = readJson(f.box.file).receipt;
    assert.equal(rec.id, forged.id);
    assert.match(rec.error, /unexpected proposal fields/);
    assert.throws(() => checkedRemarks(f.context, f.state));
  }

  // 2. Wrong base or head commit in proposal -> refused.
  for (const commits of [{ base: HEAD, head: HEAD }, { base: OLDER, head: OTHER_HEAD }]) {
    const bad = { id: randomUUID(), pins: f.binding.digest, ...commits, remarks: f.remarks };
    atomicJson(f.box.signal, bad);
    await runCollect(() => f.context, async () => { assert.fail('model must not run on wrong commits'); });
    assert.match(readJson(f.box.file).receipt.error, /stale attempt or commits/);
  }

  // 3. Extra, missing, or repeated remark in proposal -> refused.
  for (const badRemarks of [
    [...f.remarks, { ...f.remarks[0], id: 'bot-extra' }],
    [],
    [f.remarks[0], f.remarks[0]],
  ]) {
    const bad = { id: randomUUID(), pins: f.binding.digest, base: OLDER, head: HEAD, remarks: badRemarks };
    atomicJson(f.box.signal, bad);
    await runCollect(() => f.context, async () => { assert.fail('model must not run on wrong remark list'); });
    assert.ok(readJson(f.box.file).receipt.error);
  }

  // 4. Collector receives wrong model or engine from run() -> refused & error published.
  for (const badModel of [{ model: 'wrong-model' }, { engine: 'codex' }]) {
    const p = { id: randomUUID(), pins: f.binding.digest, base: OLDER, head: HEAD, remarks: f.remarks };
    atomicJson(f.box.signal, p);
    await runCollect(() => f.context, async () => ({ ...f.okResult('confirmed'), ...badModel }));
    assert.match(readJson(f.box.file).receipt.error, /wrong commits, decisions or checker/);
  }

  // 5. Foreign attempt in proposal: own attempt invalidated, foreign attempt receipt stays intact (content + nlink=1).
  {
    const otherPinsFile = path.join(f.root, 'dispatch', 'TEST-2-a1', 'pins.json');
    atomicJson(otherPinsFile, { ...f.pins, issue: 'TEST-2' });
    const otherBinding = { file: otherPinsFile, digest: sha256File(otherPinsFile) };
    const otherBox = channel(otherBinding);
    const otherReceipt = { id: randomUUID(), intact: true };
    atomicJson(otherBox.file, { receipt: otherReceipt, checksum: digest(otherReceipt) });
    const otherBefore = fs.readFileSync(otherBox.file);
    const foreignProp = { id: randomUUID(), pins: otherBinding.digest, base: OLDER, head: HEAD, remarks: f.remarks };
    atomicJson(f.box.signal, foreignProp);
    await runCollect(() => f.context, async () => { assert.fail('must not run for foreign attempt'); });
    assert.match(readJson(f.box.file).receipt.error, /attempt or package changed/);
    assert.deepEqual(fs.readFileSync(otherBox.file), otherBefore);
    assert.equal(fs.lstatSync(otherBox.file).nlink, 1);
  }

  // 6. Mid-check GitHub PR change (edited, deleted, added) AND mid-check proposal change -> refused.
  for (const mutatedLive of [
    [{ ...f.live[0], body: 'edited on github', digest: remarkDigest({ ...f.remark, body: 'edited on github' }) }],
    [],
    [...f.live, { ...f.live[0], id: 'bot-2', digest: remarkDigest({ ...f.remark, id: 'bot-2' }) }],
  ]) {
    const p = { id: randomUUID(), pins: f.binding.digest, base: OLDER, head: HEAD, remarks: f.remarks };
    atomicJson(f.box.signal, p);
    let reads = 0;
    await runCollect(() => (++reads === 1 ? f.context : { ...f.context, live: mutatedLive }), async () => f.okResult('confirmed'));
    assert.match(readJson(f.box.file).receipt.error, /review or PR changed during check/);
  }
  {
    const p = { id: randomUUID(), pins: f.binding.digest, base: OLDER, head: HEAD, remarks: f.remarks };
    atomicJson(f.box.signal, p);
    await runCollect(() => f.context, async () => {
      atomicJson(f.box.signal, { ...p, id: randomUUID() });
      return f.okResult('confirmed');
    });
    assert.match(readJson(f.box.file).receipt.error, /missing, superseded or changed request/);
  }

  // 7. Malformed / missing-verdict / unknown-id / duplicate-id model responses -> error receipt, ready refuses.
  for (const badVerdicts of [
    null,
    [],
    [{ id: 'unknown-id', verdict: 'confirmed', weight: 'P3', harm: false, reason: 'x' }],
    [
      { id: 'bot-1', verdict: 'confirmed', weight: 'P3', harm: false, reason: 'x' },
      { id: 'bot-1', verdict: 'confirmed', weight: 'P3', harm: false, reason: 'dup' },
    ],
    [{ id: 'bot-1', verdict: 'bogus', weight: 'P3', harm: false, reason: 'x' }],
  ]) {
    const p = { id: randomUUID(), pins: f.binding.digest, base: OLDER, head: HEAD, remarks: f.remarks };
    atomicJson(f.box.signal, p);
    await runCollect(() => f.context, async () => ({ ...f.okResult('confirmed'), verdicts: badVerdicts }));
    const saved = readJson(f.box.file);
    assert.ok(saved.receipt.error, 'malformed model answer must record error');
    atomicJson(f.state, { input: f.input, token: digest(saved.receipt) });
    assert.throws(() => checkedRemarks(f.context, f.state));
  }

  // 8. Symlink, hardlink (nlink>1), and FIFO (mkfifo) substitution on proposal and input -> refused without hanging!
  {
    const realTarget = path.join(f.worktree, 'real-target.json');
    atomicJson(realTarget, f.remarks);
    const linkInput = path.join(f.worktree, 'link-input.json');
    fs.symlinkSync(realTarget, linkInput);
    await assert.rejects(
      submitRemarks({ pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD, input: linkInput, state: f.state, remarks: f.remarks, pollMs: 1 }),
      /unreadable remarks input|invalid remarks input/,
    );
    const hardInput = path.join(f.worktree, 'hard-input.json');
    fs.linkSync(realTarget, hardInput);
    await assert.rejects(
      submitRemarks({ pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD, input: hardInput, state: f.state, remarks: f.remarks, pollMs: 1 }),
      /invalid remarks input/,
    );
    const fifoInput = path.join(f.worktree, 'fifo-input.json');
    execFileSync('mkfifo', [fifoInput]);
    await assert.rejects(
      submitRemarks({ pinsFile: f.pinsFile, worktree: f.worktree, base: OLDER, head: HEAD, input: fifoInput, state: f.state, remarks: f.remarks, pollMs: 1 }),
      /invalid remarks input/,
    );
    // Proposal replaced with symlink or FIFO -> collectRemarksOnce refuses immediately without blocking!
    fs.rmSync(f.box.signal, { force: true });
    fs.symlinkSync(realTarget, f.box.signal);
    await assert.rejects(runCollect(() => f.context, async () => f.okResult('confirmed')), /unreadable proposal file|invalid proposal file/);
    fs.unlinkSync(f.box.signal);
    execFileSync('mkfifo', [f.box.signal]);
    await assert.rejects(runCollect(() => f.context, async () => f.okResult('confirmed')), /invalid proposal file/);
    fs.unlinkSync(f.box.signal);
  }

  // 8b. MONO-1086 regression: concurrent atomic rename between openSync and fstatSync (nlink === 0 on the
  // superseded inode) retries and reads the replacement file cleanly, while nlink > 1 hardlinks stay rejected.
  {
    const pulseTarget = path.join(f.dir, 'atomic-rename-race.json');
    atomicJson(pulseTarget, { counter: 1 });
    const origOpen = fs.openSync;
    const origFstat = fs.fstatSync;
    let firstOpen = true;
    try {
      fs.fstatSync = fd => {
        const stat = origFstat(fd);
        if (firstOpen) {
          firstOpen = false;
          // Simulate atomicJson renaming a fresh inode over pulseTarget right between openSync and fstatSync.
          atomicJson(pulseTarget, { counter: 2 });
          return { ...stat, isFile: () => stat.isFile(), nlink: 0, size: stat.size };
        }
        return stat;
      };
      assert.deepEqual(readRegularJson(pulseTarget, 'collector-alive.json'), { counter: 2 });
    } finally {
      fs.openSync = origOpen;
      fs.fstatSync = origFstat;
    }
  }

  // 9. S9 #4 (agy-cli): evidenceRoot overlapping ~/.gemini or ANTIGRAVITY_CLI_HOME is rejected by channel().
  {
    const agyHome = path.join(process.env.HOME, '.gemini');
    fs.mkdirSync(agyHome, { recursive: true });
    const agyPinsFile = path.join(f.root, 'dispatch', 'AGY-1-a1', 'pins.json');
    atomicJson(agyPinsFile, {
      ...f.pins,
      evidenceRoot: path.join(agyHome, 'evidence'),
      modelRoutes: { workerTransport: 'agy-cli', roles: { 'code-review-checker': CHECKER } },
    });
    assert.throws(
      () => channel({ file: agyPinsFile, digest: sha256File(agyPinsFile) }),
      /overlapping grants|outside/,
    );
    fs.rmSync(path.dirname(agyPinsFile), { recursive: true, force: true });
  }

  // 10. MONO-889 + U16 integration: host-owned remark-checks/<digest>.json P1/harm=true lifts postCleanFreeze,
  // while forged worker-writable reports/*.u6-*.json does NOT lift freeze when checker is pinned!
  {
    const cleanReceipt = {
      producer: 'gate-review-v3', head: HEAD, base: OLDER, recordedAt: '2026-12-21T00:00:00Z',
      review: { outcome: 'clean', spent: true, contractDigest: 'c-digest', record: { findings: [] } },
      consistency: { passed: true, error: null },
    };
    const p2Remark = { id: 'bot-1', source: 'bot', file: 'input.mjs', line: 1, title: 'remark title', body: 'old text', urgent: false, head: HEAD };
    // Forged reports/*.u6-<HEAD>.json must be ignored when checker is pinned.
    atomicJson(path.join(f.root, 'reports', `TEST-1-ship.json.u6-${HEAD}.json`), {
      head: HEAD, base: OLDER, checker: CHECKER.fingerprint,
      remarks: [{ id: p2Remark.id, digest: remarkDigest(p2Remark), decision: 'deferred' }],
      verdicts: [{ id: p2Remark.id, verdict: 'needs-fix', weight: 'P1', harm: true, reason: 'forged' }],
    });
    fs.rmSync(f.box.file, { force: true });
    assert.equal(
      postCleanReason({ receipts: [cleanReceipt], base: OLDER, contractDigest: 'c-digest', prRemarks: [p2Remark], pins: f.pins, binding: f.binding }).reason,
      'frozen',
      'forged reports u6 file must not lift postCleanFreeze on a U16 pinned attempt',
    );
    // Real host-owned remark-checks/<digest>.json with P1/harm=true lifts postCleanFreeze!
    const hostEscalation = {
      id: randomUUID(), proposal: 'p', decisions: f.remarks, checker: CHECKER.fingerprint,
      result: {
        head: HEAD, base: OLDER, engine: CHECKER.engine, model: CHECKER.model,
        remarks: [{ id: p2Remark.id, digest: remarkDigest(p2Remark), decision: 'deferred' }],
        verdicts: [{ id: p2Remark.id, verdict: 'needs-fix', weight: 'P1', harm: true, reason: 'double debit' }],
      },
    };
    atomicJson(f.box.file, { receipt: hostEscalation, checksum: digest(hostEscalation) });
    assert.equal(
      postCleanReason({ receipts: [cleanReceipt], base: OLDER, contractDigest: 'c-digest', prRemarks: [p2Remark], pins: f.pins, binding: f.binding }).reason,
      'dangerous-finding',
      'host-owned U16 remark receipt lifts postCleanFreeze',
    );
    assert.equal(
      postCleanFreeze({ receipts: [cleanReceipt], head: OTHER_HEAD, base: OLDER, contractDigest: 'c-digest', prRemarks: [p2Remark], pins: f.pins, binding: f.binding }),
      null,
    );
  }

  // 11. Other commands keep prior behavior: waitForRound still uses collectorAlive/heartbeat and collectorScript resolves saved pack.
  {
    const roundFile = path.join(f.root, 'reports', roundRequestName('TEST-1', 2));
    const req = {
      product: 'fixture', collectionId: `preflight-collect:${HEAD}:1`, root: f.root, worktree: f.worktree,
      head: HEAD, skillsRoot: f.dir, risk: 'standard', critical: null, baseRef: 'main',
      evidenceRoot: f.evidenceRoot, workerWritableRoots: f.pins.workerWritableRoots,
      pins: f.binding, collect: false, verification: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
    };
    atomicJson(roundFile, { issue: 'TEST-1', attempt: 2, request: req });
    const admitted = admitRound(f.root, 'TEST-1', 2, req);
    recordResult(f.root, 'TEST-1', 2, admitted, { status: 'done' });
    writeCollectorHeartbeat(f.root, 'TEST-1', 2, { pid: process.pid, procStart: 'hb' });
    const roundRes = await waitForRound(roundFile, 10, { collectorAlive: () => true });
    assert.equal(roundRes.status, 'done');

    const packPinsFile = path.join(f.root, 'dispatch', 'PACK-1-a2', 'pins.json');
    const packPins = { ...f.pins, issue: 'PACK-1', packRoot: fixturePack() };
    atomicJson(packPinsFile, packPins);
    const packBinding = { file: packPinsFile, digest: sha256File(packPinsFile) };
    atomicJson(path.join(f.root, 'workers.json'), {
      'PACK-1': { issue: 'PACK-1', attempt: 2, stage: 'mono-deliver', packVersion: 'fixture', sourceCommit: 'b'.repeat(40), surfaceRevision: 6, packRoot: packPins.packRoot, pins: packBinding },
    });
    assert.equal(collectorScript({ root: f.root, issue: 'PACK-1', attempt: 2 }), path.join(fs.realpathSync(packPins.packRoot), 'scripts/orchestrator/collector.mjs'));
  }
});

test('AE9 host verification sandbox: verification command cannot write, delete, rename, or hard-link saved U16 receipt or collector files', async t => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ae9-host-')));
  const cleanup = guardVerificationRoot(scratch);
  t.after(cleanup);
  const repo = path.join(scratch, 'repo');
  const root = path.join(scratch, 'orchestrator');
  const evidence = path.join(scratch, 'evidence');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  fs.mkdirSync(evidence, { recursive: true });
  recordProductCatalog(scratch, { home: process.env.HOME, env: {} });

  const probeTemp = fs.mkdtempSync(path.join(scratch, 'probe-'));
  if (!usableHostVerificationSandbox(t, repo, probeTemp)) return;

  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'attack.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
const targets = JSON.parse(process.argv[2]);
const denied = e => ['EPERM', 'EACCES', 'EROFS', 'EXDEV'].includes(e.code);
for (const file of targets) {
  assert.throws(() => fs.openSync(file, fs.existsSync(file) ? 'r+' : 'wx'), denied, 'write ' + file);
  if (fs.existsSync(file)) {
    assert.throws(() => fs.unlinkSync(file), denied, 'unlink ' + file);
    assert.throws(() => fs.renameSync(file, path.join(process.env.TMPDIR, 'moved-' + path.basename(file))), denied, 'rename ' + file);
    assert.throws(() => fs.linkSync(file, path.join(process.env.TMPDIR, 'link-' + path.basename(file))), denied, 'link ' + file);
  }
}
console.log('ALL_DENIED');
`);
  git('add', 'attack.mjs');
  git(...author, 'commit', '-qm', 'attack probe');
  const head = git('rev-parse', 'HEAD');

  const pinsFile = path.join(root, 'dispatch', 'AE9-1-a1', 'pins.json');
  atomicJson(pinsFile, {
    root, packRoot: fixturePack(), evidenceRoot: evidence, worktree: repo,
    workerWritableRoots: [repo, path.join(root, 'reports')],
    modelRoutes: { roles: { 'code-review-checker': CHECKER } },
  });
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  const box = channel(binding);
  const savedPayload = { receipt: { id: randomUUID(), intact: 'u16-host-proof' }, checksum: 'ok' };
  atomicJson(box.file, savedPayload);
  const collectorFile = path.join(root, 'consumed', 'AE9-1-a1', 'collector.json');
  const aliveJson = aliveFile(root, 'AE9-1-a1'.split('-a')[0], 1);
  atomicJson(collectorFile, { remarkProtocol: 1, pid: process.pid });
  atomicJson(aliveJson, { pid: process.pid, counter: 7 });
  const decisionsProbe = path.join(process.env.HOME, '.mono-agent-workflow', 'decisions', 'ae9-denied.txt');
  const treesProbe = path.join(process.env.HOME, '.mono-review-trees', 'ae9-denied.txt');
  fs.mkdirSync(path.dirname(decisionsProbe), { recursive: true });
  fs.mkdirSync(path.dirname(treesProbe), { recursive: true });

  const targets = [box.file, collectorFile, aliveJson, decisionsProbe, treesProbe];
  const before = targets.map(file => fs.existsSync(file)
    ? { exists: true, content: fs.readFileSync(file), nlink: fs.lstatSync(file).nlink }
    : { exists: false });

  const collectionId = `preflight-collect:${head}:1`;
  let marker = null;
  const result = await runHostVerification(
    { command: process.execPath, args: ['attack.mjs', JSON.stringify(targets)] },
    repo, head, evidence, collectionId, pinsFile, state => { marker = state; },
  );
  settleHostRun(evidence, collectionId, pinsFile, { markerState: marker });
  assert.equal(result.exitCode, 0, fs.readFileSync(result.log, 'utf8'));
  assert.match(fs.readFileSync(result.log, 'utf8'), /ALL_DENIED/);

  targets.forEach((file, i) => {
    if (before[i].exists) {
      assert.deepEqual(fs.readFileSync(file), before[i].content);
      assert.equal(fs.lstatSync(file).nlink, before[i].nlink);
    } else {
      assert.equal(fs.existsSync(file), false);
    }
  });
});

test('MONO-908 round 1: requireRemarkTreeChange accepts a rebased P1 fix with changed patch and refuses a pure rebase with identical patch', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-rebase-remark-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo'), root = path.join(dir, 'orchestrator'), evidence = path.join(dir, 'evidence');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  fs.mkdirSync(evidence, { recursive: true });
  recordProductCatalog(dir, { home: process.env.HOME, env: {} });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'app.mjs'), 'export const header = 0;\nexport const sep = 0;\nexport const a = 1;\nexport const footer = 0;\n');
  git('add', 'app.mjs');
  git(...author, 'commit', '-qm', 'base');
  const oldBase = git('rev-parse', 'HEAD');

  // Pre-rebase PR commit with P1 bug on line 3 (within -U3 diff context of line 1 that main will modify).
  git('checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(repo, 'app.mjs'), 'export const header = 0;\nexport const sep = 0;\nexport const a = -1;\nexport const footer = 0;\n');
  git('add', 'app.mjs');
  git(...author, 'commit', '-qm', 'feature bug');
  const oldPrHead = git('rev-parse', 'HEAD');

  // Main advances by editing line 1 (changes -U3 diff context, not PR's hunk).
  git('checkout', '-q', 'main');
  fs.writeFileSync(path.join(repo, 'app.mjs'), 'export const header = 1;\nexport const sep = 0;\nexport const a = 1;\nexport const footer = 0;\n');
  git('add', 'app.mjs');
  git(...author, 'commit', '-qm', 'main advance context line');
  const newBase = git('rev-parse', 'HEAD');

  // Pure rebase (no fix): tree differs from oldPrHead AND -U3 context changed, but -U0 patch-id is identical.
  git('checkout', '-q', '-b', 'feature-pure-rebase', oldPrHead);
  git(...author, 'rebase', '-q', 'main');
  const pureRebaseHead = git('rev-parse', 'HEAD');

  // Rebase + real P1 fix: -U0 patch-id changed.
  git('checkout', '-q', '-b', 'feature-fixed-rebase', pureRebaseHead);
  fs.writeFileSync(path.join(repo, 'app.mjs'), 'export const header = 1;\nexport const sep = 0;\nexport const a = 2;\nexport const footer = 0;\n');
  git('add', 'app.mjs');
  git(...author, 'commit', '-qm', 'fix P1 after rebase');
  const fixedRebaseHead = git('rev-parse', 'HEAD');

  const pinsFile = path.join(root, 'dispatch', 'RB-1-a1', 'pins.json');
  const snapshotDir = path.join(path.dirname(pinsFile), 'snapshot');
  fs.mkdirSync(snapshotDir, { recursive: true });
  fs.writeFileSync(path.join(snapshotDir, 'issue-RB-1.md'), '# RB-1\nFixture.\n');
  const pins = {
    product: 'fixture', root, packRoot: fixturePack(), skillsRoot: fixturePack(), evidenceRoot: evidence,
    worktree: repo, workerWritableRoots: [repo, path.join(root, 'reports')],
    baseRef: 'main', risk: 'standard', critical: null, branch: 'feature', base: oldBase,
    verification: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
  };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(root, 'workers.json'), {
    'RB-1': { issue: 'RB-1', attempt: 1, stage: 'mono-deliver', worktree: repo, packVersion: 'fixture', sourceCommit: 'b'.repeat(40), surfaceRevision: 6, pins: binding, pinsVersion: 0 },
  });
  const prRemarks = [{ id: 'bot-p1', source: 'bot', file: 'app.mjs', line: 1, title: 'P1 negative value', body: 'a is -1', urgent: true, head: oldPrHead }];
  const callPreflight = tip => {
    git('checkout', '-q', tip);
    const reqFile = path.join(dir, `req-${tip.slice(0, 7)}.json`);
    atomicJson(reqFile, { ...pins, pins: binding, head: tip, collect: false, collectionId: `preflight-collect:${tip}:1`, workerVerification: { head: tip, exitCode: 0 }, prRemarks });
    return spawnSync(process.execPath, [path.resolve('scripts/gate.mjs'), 'preflight', '--request', reqFile], { encoding: 'utf8' });
  };
  assert.notEqual(git('merge-base', oldPrHead, fixedRebaseHead), oldPrHead, 'oldPrHead must not be an ancestor after rebase');
  assert.notEqual(git('rev-parse', oldPrHead + '^{tree}'), git('rev-parse', pureRebaseHead + '^{tree}'));
  const refusedPure = callPreflight(pureRebaseHead);
  assert.equal(refusedPure.status, 1, refusedPure.stdout + refusedPure.stderr);
  assert.match(refusedPure.stdout, /a fixed PR remark requires a changed tree/);
  const acceptedFixed = callPreflight(fixedRebaseHead);
  assert.equal(acceptedFixed.status, 2, acceptedFixed.stdout + acceptedFixed.stderr);
  assert.match(acceptedFixed.stdout, /gate preflight: pending:/);
  assert.ok(newBase);
});

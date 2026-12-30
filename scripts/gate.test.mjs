import './test-fixtures/host-slots-isolation.mjs';
import { fixturePack, registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
import { cloneTree } from './test-fixtures/clone-tree.mjs';
import { recordProductCatalog } from './decision-storage.mjs';
import assert from "node:assert/strict";
import { test, atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CI_EVENT_FAST_POLL_MS, MAC_TESTS, LINUX_ONLY_TESTS, RELEASE_MAC_PATTERNS, RELEASE_MAC_RUNS, declaredTests, missingMacTest, requireMacTests, evaluateShip, validatePreflight, verifyPreflight, shipGate, latestChecksForHead, advanceEvidence, botRemarkDigest, reviewHistory, roundWork, blockedTwice, roundOutcome, reviewContext, sourceReceipts, roundLimit, ROUND_LIMIT, runHostVerification, greenCiCheckNames, dropGreenCiFindings, readShipSnapshot } from "./gate.mjs";
import { REVIEW_PRODUCER, digest, validateEvidenceGrants } from "./runtime.mjs";
import { collectionReceiptFiles, hostRunMarker, settleHostRun } from "./review-rounds.mjs";
import { verifyReceipt } from "./orchestrator/collector.mjs";
import { installReviewClis, setReview, reviewCalls, reviewFinding, reviewVerdict } from "./test-fixtures/review-clis.mjs";
import { ideaDispatchFixture } from './fixtures/idea-dispatch.mjs';
import { ideaBinding } from './orchestrator/command-state.mjs';
import { checkIdea } from './idea-gate.mjs';
import { usableHostVerificationSandbox } from './test-fixtures/host-verification-sandbox.mjs';
process.env.MONO_LOGIN_PROBE_BIN ??= new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname; // MONO-516: never the real CLI login

const head = "a".repeat(40);
const sample = () => ({ head, state: "OPEN", mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", viewer: "worker",
  checks: [ { __typename: "CheckRun", name: "validate", status: "COMPLETED", conclusion: "SUCCESS", head },
    { __typename: "StatusContext", context: "Devin Review", state: "SUCCESS", head },
    { __typename: "CheckRun", name: "Greptile Review", status: "COMPLETED", conclusion: "SUCCESS", head } ],
  reviews: [], threads: [], botComments: [] });
const judgment = () => ({ head, preShipReview: "выполнено", readinessCheck: "пройдена", documentation: "без изменений", closures: [], botRemarks: [] });
test("outstanding requested changes block without inline threads or branch protection", () => {
  const s = sample();
  s.reviews = [{ id: 1, state: "CHANGES_REQUESTED", user: { login: "reviewer" }, commit_id: "old-head" }];
  assert.throws(() => evaluateShip(s, judgment()), /outstanding changes requested/);
  s.reviews.push({ id: 2, state: "COMMENTED", user: { login: "reviewer" } });
  assert.throws(() => evaluateShip(s, judgment()), /outstanding changes requested/);
  s.reviews.push({ id: 3, state: "APPROVED", user: { login: "other" } });
  assert.throws(() => evaluateShip(s, judgment()), /outstanding changes requested/);
  s.reviews.unshift({ id: 4, state: "APPROVED", user: { login: "reviewer" } });
  assert.doesNotThrow(() => evaluateShip(s, judgment()));
  s.reviews = [{ id: 1, state: "DISMISSED", user: { login: "reviewer" } }];
  assert.doesNotThrow(() => evaluateShip(s, judgment()));
  s.reviews = [
    { id: 1, state: "CHANGES_REQUESTED", user: { login: "reviewer" }, submitted_at: "2026-09-15T01:00:00Z" },
    { id: 2, state: "APPROVED", user: { login: "reviewer" }, submitted_at: "2026-09-15T00:00:00Z" },
  ];
  assert.throws(() => evaluateShip(s, judgment()), /outstanding changes requested/, "a draft created earlier can be submitted later");
});
test("ship checks host requirements and PR state without mandatory second admission or optional bot waits", () => {
  assert.equal(evaluateShip(sample()), "all ship conditions satisfied", "PR-only Ship needs no judgmentFile");
  assert.equal(evaluateShip(sample(), judgment()), "all ship conditions satisfied");
  const failures = [
    ["empty checks", s => s.checks = []], ["red CI", s => s.checks[0].conclusion = "FAILURE"],
    ["old CI check", s => s.checks[0].head = "b".repeat(40)],
    ["unresolved thread (with judgment)", s => s.threads = [{ id: "T", isResolved: false }]],
    ["unpublished reply (with judgment)", s => s.threads = [{ id: "T", isResolved: true, comments: [] }]],
    ["outside remark (with judgment)", s => s.botComments = [{ id: "C", body: "fix this" }]],
    ["pending own review", s => s.reviews = [{ state: "PENDING", user: { login: "worker" } }]],
    ["unknown merge", s => s.mergeStateStatus = "UNKNOWN"], ["closed PR", s => s.state = "CLOSED"],
    ["required check not created", s => s.requiredChecks = ["delayed-required-check"]],
  ];
  for (const [name, mutate] of failures) { const s = sample(); mutate(s); assert.throws(() => evaluateShip(s, judgment()), undefined, name); }
  // MONO-1085: no mandatory preShipReview / readinessCheck / documentation second admission.
  for (const field of ["preShipReview", "readinessCheck", "documentation"]) {
    const j = judgment(); delete j[field];
    assert.equal(evaluateShip(sample(), j), "all ship conditions satisfied", `${field} is not required`);
  }
  // Optional bot checks (Greptile/Devin) never block Ship when pending, missing, or red unless required by host branch protection.
  const botPending = sample(); botPending.checks[2].status = "IN_PROGRESS"; botPending.checks[2].conclusion = null;
  assert.equal(evaluateShip(botPending), "all ship conditions satisfied");
  const botRed = sample(); botRed.checks[2].conclusion = "FAILURE"; botRed.mergeStateStatus = "UNSTABLE";
  assert.equal(evaluateShip(botRed), "all ship conditions satisfied");
  // Latest event for HEAD supersedes an earlier failed run of the same check.
  const rerun = sample();
  rerun.checks = [
    { __typename: "CheckRun", name: "validate", status: "COMPLETED", conclusion: "FAILURE", head, completedAt: "2026-12-22T01:00:00Z" },
    { __typename: "CheckRun", name: "validate", status: "COMPLETED", conclusion: "SUCCESS", head, completedAt: "2026-12-22T01:05:00Z" },
  ];
  assert.equal(evaluateShip(rerun), "all ship conditions satisfied");
  const s = sample(), j = judgment();
  s.threads = [{ id: "T", isResolved: true, comments: [{ id: "R", author: { login: "worker" }, body: "Fixed in commit", publishedAt: "2026-09-14T00:00:00Z", pullRequestReview: { state: "COMMENTED" } }] }];
  j.closures = [{ threadId: "T", replyId: "R" }];
  const reply = s.threads[0].comments[0];
  s.threads[0].comments.unshift({ ...reply, id: "F", body: "original finding", author: { login: "reviewer" } });
  assert.throws(() => evaluateShip(s, { ...j, closures: [{ threadId: "T", replyId: "F" }] }), /closure reply .* not published/);
  s.botComments = [{ id: "C", body: "fix this" }]; j.botRemarks = [{ id: "C", commentDigest: botRemarkDigest(s.botComments[0]), outcome: "fixed", evidence: "commit" }];
  assert.doesNotThrow(() => evaluateShip(s, j));
  s.botComments[0].body = "new uninspected remarks";
  assert.throws(() => evaluateShip(s, j), /changed since disposition/);
  j.botRemarks[0].commentDigest = botRemarkDigest(s.botComments[0]);
  assert.doesNotThrow(() => evaluateShip(s, j));
  reply.author.login = "human-reviewer";
  assert.doesNotThrow(() => evaluateShip(s, j));
  reply.pullRequestReview.state = "PENDING";
  assert.throws(() => evaluateShip(s, j), /closure reply .* not published/);
  reply.pullRequestReview.state = "COMMENTED";
  for (const conclusion of ["SKIPPED", "NEUTRAL"]) {
    const ci = sample(); ci.checks[0].conclusion = conclusion; ci.requiredChecks = ["validate"];
    assert.doesNotThrow(() => evaluateShip(ci, judgment()));
  }
  const unstable = sample(); unstable.mergeStateStatus = "UNSTABLE";
  assert.throws(() => evaluateShip(unstable, judgment()), /merge state is not clean/);
  const required = sample(); required.requiredChecks = ["validate"]; required.checks[0].conclusion = "FAILURE";
  assert.throws(() => evaluateShip(required, judgment(), { nonBlockingChecks: [{ name: "validate", reason: "not allowed to override GitHub requirements" }] }), /required check/);
});
test("UNSTABLE permits only accepted terminal failures and waits for pending checks", () => {
  const policy = { nonBlockingChecks: [{ name: "optional", reason: "repository policy accepts this check as advisory" }] };
  for (const red of [
    { __typename: "CheckRun", name: "optional", status: "COMPLETED", conclusion: "FAILURE", head },
    { __typename: "StatusContext", context: "optional", state: "ERROR", head },
  ]) {
    const s = sample(); s.mergeStateStatus = "UNSTABLE"; s.checks.push(red);
    assert.equal(evaluateShip(s, judgment(), policy), "all ship conditions satisfied");
    assert.throws(() => evaluateShip(s, judgment()), /check optional not green or accepted non-blocking/);
    assert.throws(() => evaluateShip(s, judgment(), { nonBlockingChecks: [{ name: "optional", reason: " " }] }), /check optional not green/);
    s.requiredChecks = ["optional"];
    assert.throws(() => evaluateShip(s, judgment(), policy), /required check optional not successful/);
    delete s.requiredChecks;
    for (const state of ["BLOCKED", "DIRTY", "BEHIND", "DRAFT", "HAS_HOOKS"]) {
      s.mergeStateStatus = state;
      assert.throws(() => evaluateShip(s, judgment(), policy), error => error.constructor.name !== "ShipPending" && /merge state is not clean/.test(error.message));
    }
    s.mergeStateStatus = "UNSTABLE"; s.checks[0].status = "IN_PROGRESS"; s.checks[0].conclusion = null;
    assert.throws(() => evaluateShip(s, judgment(), policy), error => error.constructor.name === "ShipPending");
    s.mergeable = "UNKNOWN";
    assert.throws(() => evaluateShip(s, judgment(), policy), error => error.constructor.name === "ShipPending");
  }
});
test("pending checks defer transient merge states but never terminal failures", () => {
  const isPending = error => error.constructor.name === "ShipPending";
  const isTerminal = error => !isPending(error);
  for (const state of ["BLOCKED", "UNKNOWN"]) {
    for (const status of ["QUEUED", "IN_PROGRESS", "missing", "empty"]) {
      const s = sample(); s.requiredChecks = ["validate"]; s.mergeStateStatus = state;
      s.mergeable = state === "UNKNOWN" ? "UNKNOWN" : "MERGEABLE";
      if (status === "empty") s.checks = [];
      else if (status === "missing") s.checks.shift();
      else { s.checks[0].status = status; s.checks[0].conclusion = null; }
      assert.throws(() => evaluateShip(s, judgment()), isPending);
    }
    const complete = sample(); complete.mergeStateStatus = state;
    assert.throws(() => evaluateShip(complete, judgment()), state === "UNKNOWN" ? isPending : isTerminal);
  }
  for (const unknown of [{ mergeable: "UNKNOWN" }, { mergeStateStatus: "UNKNOWN" }, { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" }]) {
    const s = { ...sample(), ...unknown };
    assert.throws(() => evaluateShip(s, judgment()), error => isPending(error) && /mergeability pending/.test(error.message));
    s.checks[0].conclusion = "FAILURE";
    assert.throws(() => evaluateShip(s, judgment()), isTerminal);
  }
  for (const state of ["DIRTY", "BEHIND", "DRAFT", "HAS_HOOKS"]) {
    const s = sample(); s.mergeStateStatus = state; s.mergeable = "UNKNOWN"; s.checks[0].status = "IN_PROGRESS";
    assert.throws(() => evaluateShip(s, judgment()), isTerminal);
  }
  const red = sample(); red.mergeStateStatus = "BLOCKED"; red.checks[0].conclusion = "FAILURE"; red.checks[2].status = "IN_PROGRESS";
  assert.throws(() => evaluateShip(red, judgment()), error => isTerminal(error) && /check validate not green/.test(error.message));
  red.state = "CLOSED";
  assert.throws(() => evaluateShip(red, judgment()), error => isTerminal(error) && /PR is not open/.test(error.message));
});
test("head changes reset evidence; new events reset quiet time; deadline survives", () => {
  const s = sample();
  let state = advanceEvidence(null, s, 1000);
  assert.equal(advanceEvidence(state, s, 2000).lastEventAt, 1000);
  s.head = "b".repeat(40); state = advanceEvidence(state, s, 3000);
  assert.equal(state.lastEventAt, 3000); assert.equal(state.startedAt, 1000);
  s.reviews.push({ id: 1 }); assert.equal(advanceEvidence(state, s, 4000).lastEventAt, 4000);
});
const reviewed = (extra = {}) => ({ key: 'k1', weight: 'P2', file: 'a.mjs', line: 3, title: 'Leftover', status: 'confirmed', outcome: 'confirmed', danger: false, origin: 'introduced', outOfContract: false, riskRaised: false, ...extra });
test("review outcome mapping: what leaves the rounds as a successor candidate", () => {
  const record = (outcome, findings = []) => ({ outcome, findings });
  const minor = (extra = {}) => reviewed({ weight: 'P3', danger: true, dangerCase: 'silent-result', ...extra });
  for (const [name, input, last, expected] of [
    ['clean stays clean', record('clean'), 3, 'clean'],
    ['a clean round lists its older harmless defects', record('clean', [reviewed({ origin: 'pre-existing' })]), 1, 'clean-with-successors'],
    ['open findings before the last round', record('not-converged', [reviewed()]), 1, 'not-converged'],
    ['harmless leftovers on the last round', record('not-converged', [reviewed(), reviewed({ key: 'k2', status: 'closed' })]), 3, 'clean-with-successors'],
    ['dangerous', record('not-converged', [reviewed({ danger: true })]), 3, 'clean-with-successors'],
    ['unresolved', record('not-converged', [reviewed({ outcome: 'unresolved', status: 'unresolved' })]), 3, 'clean-with-successors'],
    ['out of contract', record('not-converged', [reviewed({ outOfContract: true })]), 3, 'clean-with-successors'],
    ['risk raised on a closed finding', record('not-converged', [reviewed(), reviewed({ key: 'k2', status: 'closed', riskRaised: true })]), 3, 'clean-with-successors'],
    ['closed with prior scope warning', record('not-converged', [reviewed({ status: 'closed', outOfContract: true })]), 3, 'clean'],
    ['not reviewed', record('not-reviewed', [reviewed()]), 3, 'not-reviewed'],
    ['minor leftovers are fixed in round one', record('not-converged', [minor()]), 1, 'not-converged'],
    ['round 2 stays strict for open blockers (recheck pass follows)', record('not-converged', [minor({ outcome: 'unresolved', status: 'unresolved', dangerCase: 'unknown' })]), 2, 'not-converged'],
    ['round 3 hard cap moves data findings to Triage with no exceptions', record('not-converged', [minor({ dangerCase: 'data' })]), 3, 'clean-with-successors'],
    ['round 3 hard cap moves security findings to Triage with no exceptions', record('not-converged', [reviewed({ weight: 'P1', danger: true, dangerCase: 'security' })]), 3, 'clean-with-successors'],
    ['round 3 hard cap moves gate-bypass findings to Triage with no exceptions', record('not-converged', [reviewed({ weight: 'P1', danger: true, dangerCase: 'gate-bypass' })]), 3, 'clean-with-successors'],
    ['round 3 recheck new P0 security finding is non-blocking Triage successor', record('clean', [reviewed({ unchecked: true, weight: 'P0', danger: false, section: 'separate-issue', recheckNew: true })]), 3, 'clean-with-successors'],
    ['an older confirmed defect is a successor in round one', record('not-converged', [reviewed({ origin: 'pre-existing', danger: true, dangerCase: 'data' })]), 1, 'clean-with-successors'],
    ['an older unresolved defect becomes a successor at round 3 hard cap', record('not-converged', [reviewed({ origin: 'pre-existing', outcome: 'unresolved', status: 'unresolved' })]), 3, 'clean-with-successors'],
    // MONO-512: a P2 or P3 the checker did not recheck leaves in any round; a P1 that stood unchecked does not.
    ['an unchecked P2 leaves in round one', record('not-converged', [reviewed({ unchecked: true })]), 1, 'clean-with-successors'],
    ['an unchecked P1 blocks in round one', record('not-converged', [reviewed({ unchecked: true, weight: 'P1' })]), 1, 'not-converged'],
    ['an unchecked owner remark blocks in round one', record('not-converged', [reviewed({ unchecked: true, class: 'pr-remark', source: 'owner' })]), 1, 'not-converged'],
    ['round 3 hard cap never blocks even on owner remark', record('not-converged', [reviewed({ unchecked: true, class: 'pr-remark', source: 'owner' })]), 3, 'clean-with-successors'],
  ]) {
    const result = roundOutcome(input, last, true);
    assert.equal(result.outcome, expected, name);
    assert.deepEqual(result.successors.map(item => item.key), expected === 'clean-with-successors' ? ['k1'] : [], name);
  }
});
test("the pinned risk sets the round limit and the strict path holds older harmful defects too", () => {
  assert.deepEqual(['tiny', 'standard', 'deep', 'risky'].map(roundLimit), [1, 1, 1, 2]);
  assert.equal(ROUND_LIMIT, 2, 'MONO-512: two rounds per attempt for every risk');
  assert.equal(roundOutcome({ outcome: 'not-converged', findings: [reviewed({ unchecked: true, danger: null })] }, 1).successors[0].line, 'must-file P2 a.mjs:3 Leftover', 'an unchecked P2 the reviewer did not call harmless is filed');
  const older = extra => ({ outcome: 'not-converged', findings: [reviewed({ origin: 'pre-existing', ...extra })] });
  // AE3: on the strict path an older defect harming the main path, data or install never leaves as a successor.
  for (const round of [1, 2, 3]) assert.equal(roundOutcome(older({ danger: true, dangerCase: 'readiness' }), round, true).outcome, 'clean-with-successors');
  assert.equal(roundOutcome(older({ weight: 'P3', danger: true, dangerCase: 'data' }), 2, true).outcome, 'clean-with-successors');
  assert.equal(roundOutcome(older({ danger: true, dangerCase: 'readiness' }), 1).outcome, 'clean-with-successors', 'the fast path keeps must-file successors');
  assert.equal(roundOutcome(older({}), 1, true).successors[0].line, 'P2 a.mjs:3 Leftover', 'a harmless older defect still passes');
  assert.equal(roundOutcome(older({ weight: 'P3', danger: true, dangerCase: 'silent-result' }), 1, true).outcome, 'clean-with-successors');
  const head = "a".repeat(40), base = "b".repeat(40), workerVerification = { head, exitCode: 0 };
  const fast = review => ({ producer: REVIEW_PRODUCER, head, base, consistency: { passed: true, error: null },
    verification: { exitCode: 0, sandbox: { mode: "workspace-write", probed: true } }, review: { round: 1, limit: 1, successors: [], record: { findings: [reviewed()] }, ...review } });
  assert.match(validatePreflight(fast({ outcome: 'clean', workerVerification }), head, base), /^review clean \(round 1 of 1\), fixes after it confirmed by the worker's full verification, and verification/);
  assert.throws(() => validatePreflight(fast({ outcome: 'clean', workerVerification: { head: base, exitCode: 0 } }), head, base), /worker verification is not on this head/);
  assert.throws(() => validatePreflight(fast({ outcome: 'not-converged' }), head, base), { message: /^review not-converged \(round 1 of 1\); fix, run the full verification on the final head/ });
});
test("review refusal and successor lines: an older dangerous defect must be filed, a long list stays readable by the collector", () => {
  const older = roundOutcome({ outcome: 'not-converged', findings: [reviewed({ origin: 'pre-existing', danger: true, dangerCase: 'data' })] }, 1);
  assert.equal(older.outcome, 'clean-with-successors');
  assert.equal(older.successors[0].line, 'must-file P2 a.mjs:3 Leftover');
  assert.equal(roundOutcome({ outcome: 'clean', findings: [reviewed({ origin: 'pre-existing' })] }, 1).successors[0].line, 'P2 a.mjs:3 Leftover');
  assert.equal(roundOutcome({ outcome: 'not-converged', findings: [reviewed({ origin: 'pre-existing', weight: 'P0', danger: false })] }, 1).successors[0].line, 'must-file P0 a.mjs:3 Leftover', 'MONO-1147: pre-existing P0 without danger mark must still get must-file');
  assert.equal(roundOutcome({ outcome: 'not-converged', findings: [reviewed({ origin: 'pre-existing', weight: 'P1', danger: false })] }, 1).successors[0].line, 'must-file P1 a.mjs:3 Leftover', 'MONO-1147: pre-existing P1 without danger mark must still get must-file');
  assert.equal(roundOutcome({ outcome: 'not-converged', findings: [reviewed({ origin: 'pre-existing', weight: 'P2', gateWeight: 'P1', danger: false })] }, 1).successors[0].line, 'must-file P2 a.mjs:3 Leftover', 'MONO-1147: pre-existing finding gated as P1 without danger mark gets must-file');
  const owner = reviewed({ class: 'pr-remark', source: 'owner', weight: 'P3', danger: false });
  assert.equal(roundOutcome({ outcome: 'not-converged', findings: [owner] }, 1).outcome, 'not-converged', 'an owner instruction blocks in round 1');
  assert.equal(roundOutcome({ outcome: 'not-converged', findings: [owner] }, 3).outcome, 'clean-with-successors', 'hard cap at round 3 moves leftovers to Triage');
  assert.equal(roundOutcome({ outcome: 'not-converged', findings: [{ ...owner, source: 'bot', unchecked: true }] }, 2, true).outcome, 'clean-with-successors', 'a minor unchecked bot remark leaves as successor');
  assert.equal(roundOutcome({ outcome: 'not-converged', findings: [reviewed({ origin: 'pre-existing', weight: 'P3', danger: true, dangerCase: 'silent-result' })] }, 1).successors[0].line, 'P3 a.mjs:3 Leftover', 'a minor older defect is a candidate');
  const many = Array.from({ length: 200 }, (_, index) => reviewed({ key: `k${index}`, trigger: 't'.repeat(300), reason: 'r'.repeat(400) }));
  const head = "a".repeat(40), base = "b".repeat(40);
  const receipt = { producer: REVIEW_PRODUCER, head, base, consistency: { passed: true, error: null }, verification: { exitCode: null },
    review: { outcome: 'not-converged', round: 1, successors: [], record: { findings: many } } };
  assert.throws(() => validatePreflight(receipt, head, base), error => error.message.length < 48000 && /^review not-converged \(round 1 of 2\); fix and request the next round with gate.mjs preflight; 200 open: /.test(error.message) && / more in the next round$/.test(error.message));
});
test("review rounds are counted across attempts from receipt history", () => {
  const pins = { file: '/root/dispatch/MONO-1-a1/pins.json', digest: 'd' }, base = 'b'.repeat(40), contractDigest = 'c'.repeat(64);
  const heads = ['1', '2', '3', '4'].map(digit => digit.repeat(40));
  let clock = 0;
  const receipt = (at, outcome, extra = {}) => ({ producer: REVIEW_PRODUCER, recordedAt: new Date(Date.UTC(2026, 10, 10, 0, clock++)).toISOString(), runId: `run-${clock}`, pins, head: at, base,
    ...extra, review: { outcome, spent: !['not-reviewed', 'refused'].includes(outcome), contractDigest, record: { run: clock }, ...extra.review } });
  const read = (receipts, at = heads[0], other = {}) => reviewHistory(receipts, { pins, head: at, base, contractDigest, ...other });
  assert.deepEqual(read([]), { spent: 0, attemptSpent: 0, onContract: 0, notReviewed: 0, notReviewedCause: null, notReviewedCauses: [], notReviewedWork: [], notReviewedReason: null, reuse: null, record: null });
  const three = [receipt(heads[0], 'not-converged'), receipt(heads[1], 'not-converged'), receipt(heads[2], 'clean-with-successors')];
  assert.equal(read(three, heads[3]).spent, 3, 'a fourth head finds the limit spent');
  assert.equal(read(three, heads[3]).reuse, null);
  assert.equal(read(three, heads[2]).reuse, three[2], 'the same head reuses its stored round');
  assert.deepEqual(read(three, heads[3]).record, three[2].review.record, 'the next round continues the latest record');
  const reused = receipt(heads[0], 'not-converged', { review: { spent: false, reusedFrom: 'run-1' } });
  assert.equal(read([three[0], reused]).spent, 1, 'a reused round spends nothing');
  const failed = [receipt(heads[0], 'not-reviewed'), receipt(heads[1], 'not-reviewed'), receipt(heads[0], 'not-reviewed')];
  assert.deepEqual([read(failed).spent, read(failed).notReviewed, read(failed, heads[1]).notReviewed], [0, 2, 1], 'not-reviewed spends nothing and counts in a row per head');
  assert.equal(read([...failed, receipt(heads[0], 'clean')]).notReviewed, 0);
  assert.equal(read([...failed, receipt(heads[0], 'refused')]).notReviewed, 2, 'a refusal is not a review attempt');
  const changedContract = 'f'.repeat(64);
  assert.equal(read(failed, heads[0], { contractDigest: changedContract }).notReviewed, 0, 'a task change clears the failure streak');
  assert.deepEqual(read(three, heads[3], { contractDigest: changedContract }), { spent: 3, attemptSpent: 3, onContract: 0, notReviewed: 0, notReviewedCause: null, notReviewedCauses: [], notReviewedWork: [], notReviewedReason: null, reuse: null, record: three[2].review.record },
    'a task change keeps the count, starts the count on its contract and continues the record');
  assert.equal(read(three, heads[2], { contractDigest: changedContract }).reuse, null, 'a changed contract never reuses a round');
  assert.deepEqual(read(three.slice(0, 2), heads[1], { contractDigest: changedContract }), { spent: 2, attemptSpent: 2, onContract: 0, notReviewed: 0, notReviewedCause: null, notReviewedCauses: [], notReviewedWork: [], notReviewedReason: null, reuse: null, record: three[1].review.record }, 'a new contract continues the record');
  assert.deepEqual(read(three.slice(0, 2), heads[1], { base: 'e'.repeat(40) }), { spent: 2, attemptSpent: 2, onContract: 2, notReviewed: 0, notReviewedCause: null, notReviewedCauses: [], notReviewedWork: [], notReviewedReason: null, reuse: null, record: null }, 'a new base starts a fresh record and keeps the count');
  const foreign = [{ ...three[0], producer: 'gate-autoreview-v2' }, { ...three[1], pins: { file: '/root/dispatch/MONO-2-a1/pins.json', digest: 'd' } },
    { ...three[2], pins: { file: '/root/dispatch/MONO-1-a2/pins.json', digest: 'd' } }, { producer: REVIEW_PRODUCER, pins }, null];
  assert.equal(read(foreign).spent, 0, 'old receipts, other tasks and other attempts are never counted');
  const earlier1 = receipt(heads[0], 'not-converged', { pins: { file: '/root/dispatch/MONO-1-a0/pins.json', digest: 'd' } });
  const earlier2 = receipt(heads[1], 'not-converged', { pins: { file: '/root/dispatch/MONO-1-a0/pins.json', digest: 'd' } });
  const carried = read([three[0]], heads[1], { sources: [earlier1], ancestor: () => true });
  assert.deepEqual([carried.spent, carried.attemptSpent], [2, 1], 'carried earlier attempts count toward spent rounds while attemptSpent stays per attempt');
  const rewritten = read([], heads[2], { sources: [earlier1, earlier2], ancestor: () => false });
  assert.deepEqual([rewritten.spent, rewritten.attemptSpent, rewritten.record], [0, 0, null], 'a rewritten branch counts zero earlier rounds and carries nothing');
});
test("MONO-488: a round's work causes come only from the call that ended it", () => {
  const head = 'a'.repeat(40), on = extra => ({ head, round: 1, ...extra });
  const interrupted = 'review interrupted; role process group stopped';
  // A login failure recovered on the retry of an earlier pass, then the next pass interrupted on its first attempt.
  const recovered = [on({ role: 'code-review', attempt: 1, reason: 'Claude login expired; login refresh: ok', cause: 'login' }),
    on({ role: 'code-review', attempt: 1, reason: interrupted, cause: 'other' }), on({ reason: interrupted, interrupted: true })];
  assert.deepEqual(roundWork({ failures: recovered }, head, 1), ['review interrupted']);
  // A call that failed both attempts names both, and nothing of an earlier recovered pass.
  const both = [on({ role: 'code-review', attempt: 1, reason: 'Claude login expired', cause: 'login' }),
    on({ role: 'code-review', attempt: 1, reason: 'role failed (timeout); no response admitted', cause: 'timeout' }),
    on({ role: 'code-review', attempt: 2, reason: 'Codex did not complete', cause: 'other' }), on({ reason: 'Codex did not complete' })];
  assert.deepEqual(roundWork({ failures: both }, head, 1), ['timeout', 'malformed or incomplete reviewer answer']);
  assert.deepEqual(roundWork({ failures: [on({ reason: 'incomplete changed-file coverage after focused pass' })], unreviewedFiles: ['a.bin'] }, head, 1),
    ['incomplete coverage of the changed files', 'unreadable or binary files']);
});
test("a review retry clears a not-reviewed streak recorded before it, whatever its cause (MONO-483, MONO-502)", () => {
  const pins = { file: '/root/dispatch/MONO-1-a1/pins.json', digest: 'd' }, base = 'b'.repeat(40), contractDigest = 'c'.repeat(64), at = '1'.repeat(40);
  let clock = 0;
  const time = () => new Date(Date.UTC(2026, 10, 10, 0, clock++)).toISOString();
  const receipt = (outcome, cause, extra = {}) => ({ producer: REVIEW_PRODUCER, recordedAt: time(), runId: `run-${clock}`, pins, head: at, base,
    review: { outcome, spent: outcome !== 'not-reviewed', contractDigest, record: { run: clock }, ...(cause ? { cause } : {}),
      failures: cause === 'environment' ? [{ role: 'code-review', attempt: 1, cause: 'timeout' }, { role: 'code-review', attempt: 2, cause: 'network' }] : [], ...extra } });
  const retry = number => ({ number, recordedAt: time() });
  const read = (receipts, retries = []) => reviewHistory(receipts, { pins, head: at, base, contractDigest, retries });
  const env = [receipt('not-reviewed', 'environment'), receipt('not-reviewed', 'environment')];
  assert.deepEqual([read(env).notReviewed, read(env).notReviewedCause], [2, 'environment']);
  assert.deepEqual(read(env).notReviewedCauses, ['timeout', 'network'], 'the streak names its environmental causes');
  const marked = retry(1);
  assert.equal(read(env, [marked]).notReviewed, 0, 'a retry after an environmental streak clears it');
  const again = [...env, receipt('not-reviewed', 'environment')];
  assert.equal(read(again, [marked]).notReviewed, 1, 'the streak starts again after the retry');
  assert.equal(read([...again, receipt('not-reviewed', 'environment')], [marked]).notReviewed, 2, 'two more after the retry block again');
  const before = retry(9), late = [receipt('not-reviewed', 'environment'), receipt('not-reviewed', 'environment')];
  assert.equal(read(late, [before]).notReviewed, 2, 'a retry recorded before the last receipt of the streak does not cut it');
  const work = [receipt('not-reviewed', 'review'), receipt('not-reviewed', 'review')];
  assert.deepEqual([read(work, [retry(1)]).notReviewed, read(work).notReviewedCause], [0, 'review'], 'MONO-502: a streak caused by the work is retried without a task change too');
  assert.equal(read(work, [retry(1)]).spent, read(work).spent, 'the retry changes no round count');
  // MONO-488: the streak names the work's causes from each receipt, or from an older receipt's reason.
  const named = [receipt('not-reviewed', 'review', { workCauses: ['malformed or incomplete reviewer answer'] }),
    receipt('not-reviewed', 'review', { reason: 'incomplete changed-file coverage after focused pass' })];
  assert.deepEqual(read(named).notReviewedWork, ['malformed or incomplete reviewer answer', 'incomplete coverage of the changed files']);
  // MONO-488 review: a mixed streak keeps its labels and the latest unlabeled reason.
  const mixedWork = [receipt('not-reviewed', 'review', { workCauses: ['malformed or incomplete reviewer answer'], reason: 'Codex did not complete' }),
    receipt('not-reviewed', 'review', { workCauses: [], reason: 'role failed (output limit); no response admitted' })];
  assert.equal(blockedTwice(read(mixedWork)), 'blocked: not-reviewed twice in a row on this head (review: malformed or incomplete reviewer answer); fix it (a code fix is a new head) or resume the worker with reviewRetry, without a task change: role failed (output limit); no response admitted');
  assert.equal(blockedTwice(read([...mixedWork].reverse().map((item, index) => ({ ...item, recordedAt: `2026-11-1${index}T00:00:00.000Z` })))),
    'blocked: not-reviewed twice in a row on this head (review: malformed or incomplete reviewer answer); fix it (a code fix is a new head) or resume the worker with reviewRetry, without a task change', 'a labelled latest round needs no raw reason');
  const mixed = [receipt('not-reviewed', 'environment'), receipt('not-reviewed', 'review')];
  assert.deepEqual([read(mixed, [retry(1)]).notReviewed, read(mixed).notReviewedCause], [0, 'review'], 'a mixed streak is retried the same way');
  const legacy = [receipt('not-reviewed', null), receipt('not-reviewed', null)];
  assert.deepEqual([read(legacy, [retry(1)]).notReviewed, read(legacy).notReviewedCause], [0, 'review'], 'an old receipt without a cause counts as the work and is retried too');
  const spentFirst = [receipt('not-converged', null), ...[receipt('not-reviewed', 'environment'), receipt('not-reviewed', 'environment')]];
  const plain = read(spentFirst), retried = read(spentFirst, [retry(1)]);
  assert.deepEqual([retried.spent, retried.onContract, retried.record], [plain.spent, plain.onContract, plain.record], 'a retry changes no round count and no record');
  assert.deepEqual([plain.spent, plain.onContract, retried.notReviewed], [1, 1, 0]);
  // MONO-483 review: a retry dated after the collection that judges it (a planted future record) never counts.
  const pending = [receipt('not-reviewed', 'environment'), receipt('not-reviewed', 'environment')], future = { number: 1, recordedAt: '2099-01-01T00:00:00.000Z' };
  assert.equal(reviewHistory(pending, { pins, head: at, base, contractDigest, retries: [future], now: time() }).notReviewed, 2, 'a future-dated retry is ignored');
  const delivered = retry(1), judged = time();
  assert.equal(reviewHistory(pending, { pins, head: at, base, contractDigest, retries: [delivered], now: judged }).notReviewed, 0);
  assert.equal(reviewHistory(pending, { pins, head: at, base, contractDigest, retries: [delivered], now: pending[1].recordedAt }).notReviewed, 2,
    'a retry later than the judging time does not count');
  assert.equal(reviewHistory(pending, { pins, head: at, base, contractDigest, retries: [{ ...delivered, void: 'startup refused: fixture' }], now: judged }).notReviewed, 2,
    'a retry voided after a refused startup never counts');
});
test("MONO-623/MONO-1075: the second strict round points to the final recheck-only pass and clean has no dangerous-finding override", () => {
  const base = "b".repeat(40);
  const receipt = review => ({ producer: REVIEW_PRODUCER, head, base, risk: 'risky', consistency: { passed: true, error: null },
    verification: { exitCode: null }, workerVerification: { head, exitCode: 0 }, review: { round: 2, limit: 2, successors: [], ...review } });
  assert.match(validatePreflight(receipt({ outcome: 'clean' }), head, base), /^review clean \(round 2 of 2\) and verification verified on head$/);
  const record = { findings: [reviewed({ dangerCase: 'security' })] };
  assert.throws(() => validatePreflight(receipt({ outcome: 'not-converged', record }), head, base),
    /review not-converged \(round 2 of 2\); fix and request the final recheck-only pass with gate\.mjs preflight/);
  assert.match(validatePreflight(receipt({ outcome: 'clean', record }), head, base), /^review clean \(round 2 of 2\) and verification verified on head$/);
  assert.throws(() => validatePreflight(receipt({ outcome: 'refused', reason: 'review round limit reached (2 strict rounds + 1 recheck)' }), head, base),
    /review round limit reached \(2 strict rounds \+ 1 recheck\)/);
});
// MONO-491: the reviewer may report one defect twice (two keys, different class wording); the checker merges them under
// one mergeKey. Open findings count once per merge: in the gate lines and the successor list.
test("MONO-491 findings the checker merged count once; distinct ones, old receipts and closed members stay as they were", () => {
  const live = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/review-merged-duplicate.json'), 'utf8')).receipts;
  // How many open items the gate line of the last receipt names.
  const decide = receipts => { const last = receipts.at(-1); try { validatePreflight(last, last.head, last.base); return 0; } catch (error) { return Number(/; (\d+) open: /.exec(error.message)?.[1] ?? -1); } };
  const third = live[2], findings = third.review.record.findings;
  assert.equal(findings.length, 2); assert.notEqual(findings[0].key, findings[1].key); assert.equal(findings[0].mergeKey, findings[1].mergeKey, 'the live receipt persists the checker merge key');
  // Live: one planted defect reported twice after round 3 is one open finding.
  assert.equal(decide(live), 1);
  assert.throws(() => validatePreflight(third, third.head, third.base),
    { message: /^review not-converged \(round 3 of 3\); .*gate\.mjs preflight; 1 open: P2 average\.mjs:6 Empty arrays return NaN instead of throwing RangeError \(when: [^;]*; why: Verified on pinned head 201437c/ });
  assert.throws(() => validatePreflight(live[0], live[0].head, live[0].base), { message: /^review not-converged \(round 1 of 3\); fix and request the next round with gate.mjs preflight; 1 open: P2 average\.mjs:5 / });
  const withFindings = (list, receipts = live) => receipts.map((item, index) => index < receipts.length - 1 ? item : { ...item, review: { ...item.review, record: { ...item.review.record, findings: list } } });
  // An old receipt without merge keys counts as before.
  const old = withFindings(findings.map(({ mergeKey, ...finding }) => finding));
  assert.equal(decide(old), 2);
  assert.throws(() => validatePreflight(old[2], third.head, third.base), { message: /; 2 open: P2 average\.mjs:6 .*; P2 average\.mjs:6 / });
  for (const blank of ['', null, 7]) assert.equal(decide(withFindings(findings.map(finding => ({ ...finding, mergeKey: blank })))), 2, `merge key ${JSON.stringify(blank)}`);
  // Two different keys stay two; the same key text from another checked head (another checker batch) never merges.
  assert.equal(decide(withFindings([findings[0], { ...findings[1], mergeKey: 'largest.mjs empty guard' }])), 2);
  assert.equal(decide(withFindings([findings[0], { ...findings[1], lastCheckedHead: 'e'.repeat(40) }])), 2);
  // Mixed severity: the merged item shows its heaviest member.
  const mixed = withFindings([{ ...findings[0], weight: 'P3' }, { ...findings[1], weight: 'P1' }]);
  assert.throws(() => validatePreflight(mixed[2], third.head, third.base), { message: /; 1 open: P1 average\.mjs:6 Empty arrays/ });
  // A closed member never closes an open one; all members closed close the merged item.
  const halfClosed = withFindings([{ ...findings[0], status: 'closed', closed: true, outcome: 'rejected' }, findings[1]]);
  assert.equal(decide(halfClosed), 1);
  assert.throws(() => validatePreflight(halfClosed[2], third.head, third.base), { message: /; 1 open: P2 average\.mjs:6 .*why: Same mechanism/ });
  assert.equal(decide(withFindings(findings.map(finding => ({ ...finding, status: 'closed' })))), 0);
  // Round outcome: one successor line per merged item, listing every member; a blocking member is never carried out by a harmless one.
  const merged = (extra = {}) => reviewed({ mergeKey: 'm', lastCheckedHead: head, ...extra });
  const pair = roundOutcome({ outcome: 'not-converged', findings: [merged({ weight: 'P3' }), merged({ key: 'k2', weight: 'P2' })] }, 3, true);
  assert.equal(pair.outcome, 'clean-with-successors');
  assert.deepEqual(pair.successors.map(item => [item.line, [...item.keys].sort()]), [['must-file P2 a.mjs:3 Leftover', ['k1', 'k2']]]);
  // MONO-512 (E): the last-round harmless exception never admits an open P0/P1 of the task, also by its gating weight.
  assert.equal(roundOutcome({ outcome: 'not-converged', findings: [merged({ key: 'k2', weight: 'P1' })] }, 3, true).outcome, 'clean-with-successors');
  assert.equal(roundOutcome({ outcome: 'not-converged', findings: [merged({ key: 'k2', weight: 'P3', gateWeight: 'P1' })] }, 2, true).outcome, 'clean-with-successors');
  assert.equal(roundOutcome({ outcome: 'not-converged', findings: [merged({ key: 'k2', weight: 'P1', origin: 'pre-existing' })] }, 2).outcome, 'clean-with-successors', 'an older one still leaves');
  assert.equal(roundOutcome({ outcome: 'not-converged', findings: [merged(), merged({ key: 'k2', danger: true, dangerCase: 'data' })] }, 3, true).outcome, 'clean-with-successors');
  assert.deepEqual(roundOutcome({ outcome: 'not-converged', findings: [reviewed(), reviewed({ key: 'k2' })] }, 3, true).successors.map(item => item.key), ['k1', 'k2'], 'unmerged successors stay separate');
});
test('shared review context refreshes the remote base, uses HEAD while dirty, and reads this attempt\'s current-contract rounds with delivered task changes', async () => {
  const { execFileSync } = await import('node:child_process');
  const { recordTaskChange, dropTaskChange, taskChanges } = await import('./orchestrator/command-state.mjs');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-review-context-'));
  try {
    const repo = path.join(scratch, 'repo'), origin = path.join(scratch, 'origin.git');
    fs.mkdirSync(repo);
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const commit = message => { git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', message); return git('rev-parse', 'HEAD'); };
    git('init', '-b', 'main'); const first = commit('base');
    git('init', '--bare', origin); git('remote', 'add', 'origin', origin); git('push', 'origin', 'main');
    const second = commit('new base'); git('push', 'origin', 'main');
    git('update-ref', 'refs/remotes/origin/main', first); // Simulate a worker's stale remote ref.
    git('switch', '-c', 'delivery'); const tip = commit('work');
    fs.writeFileSync(path.join(repo, 'dirty'), 'uncommitted');
    const root = path.join(scratch, 'control'), attempt = path.join(root, 'dispatch/MONO-999-a1');
    fs.mkdirSync(path.join(attempt, 'snapshot'), { recursive: true });
    fs.writeFileSync(path.join(attempt, 'snapshot/issue-MONO-999.md'), 'Approved task.');
    const pins = { file: path.join(attempt, 'pins.json'), digest: 'a'.repeat(64) };
    const url = 'https://linear.app/example/issue/MONO-999/x#comment-1';
    recordTaskChange(attempt, url, `Изменение задачи: ${url}\nNarrow to input.mjs.`);
    assert.throws(() => recordTaskChange(attempt, url, 'no link in the text'), /quoted in the resume file/);
    const undelivered = recordTaskChange(attempt, url + '0', `Undelivered: ${url}0`);
    dropTaskChange(attempt, { ...undelivered, number: 9 }); assert.equal(taskChanges(attempt).length, 2, 'only the exact recorded change is dropped');
    dropTaskChange(attempt, undelivered); assert.equal(taskChanges(attempt).length, 1, 'a refused spawn drops its undelivered change');
    const evidenceRoot = path.join(scratch, 'evidence'); fs.mkdirSync(path.join(evidenceRoot, 'history'), { recursive: true });
    const expected = `Approved task.\n\n## Изменение задачи 1 (${url})\nИзменение задачи: ${url}\nNarrow to input.mjs.`;
    const receipt = { producer: REVIEW_PRODUCER, pins, head: tip, base: second, recordedAt: '2026-11-15T00:00:01Z',
      review: { spent: true, contractDigest: digest(expected), record: {}, outcome: 'clean' } };
    const seal = (name, value) => atomicJson(path.join(evidenceRoot, 'history', name + '.json'), { receipt: value });
    seal('valid', receipt);
    seal('other-attempt', { ...receipt, pins: { ...pins, file: path.join(root, 'dispatch/MONO-999-a2/pins.json') } });
    fs.symlinkSync(path.join(evidenceRoot, 'history', 'valid.json'), path.join(evidenceRoot, 'history', 'linked.json'));
    const request = { worktree: repo, baseRef: 'origin/main', evidenceRoot, pins };
    const result = reviewContext(request, {});
    assert.equal(result.head, tip); assert.equal(result.base, second);
    assert.equal(git('rev-parse', 'origin/main'), second, 'base refresh uses the gate remote fetch');
    assert.equal(result.contract, expected); assert.equal(result.contractDigest, digest(expected));
    assert.equal(result.history.spent, 1); assert.deepEqual(result.history.reuse, receipt);
    const live = reviewContext(request, {}, first);
    assert.equal(live.base, first, 'the live PR base remains authoritative'); assert.equal(live.history.reuse, null);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});
// MONO-502: a new attempt on the same branch carries the last record (findings, last reviewed head; rounds and failures
// start afresh), never reuses an earlier attempt's round, and after main is merged in keeps the record; a rewritten
// branch, another branch, another risk or an unfinished host run carry nothing.
test('MONO-502 a new attempt on the same branch carries the record, never an earlier round', async () => {
  const { execFileSync } = await import('node:child_process');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-carry-'));
  try {
    const repo = path.join(scratch, 'repo'), origin = path.join(scratch, 'origin.git');
    fs.mkdirSync(repo);
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const commit = message => { git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', message); return git('rev-parse', 'HEAD'); };
    git('init', '-b', 'main'); const base = commit('base');
    git('init', '--bare', origin); git('remote', 'add', 'origin', origin); git('push', 'origin', 'main');
    git('switch', '-c', 'mono/mono-999'); const reviewed = commit('work'); const fixed = commit('fix');
    const root = path.join(scratch, 'control'), evidenceRoot = path.join(scratch, 'evidence'), branchPins = { worktree: repo, branch: 'mono/mono-999' };
    const attempt = n => { const dir = path.join(root, `dispatch/MONO-999-a${n}`); fs.mkdirSync(path.join(dir, 'snapshot'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'snapshot/issue-MONO-999.md'), 'Approved task.'); atomicJson(path.join(dir, 'pins.json'), branchPins); return { file: path.join(dir, 'pins.json'), digest: 'a'.repeat(64) }; };
    const [a1, a2] = [attempt(1), attempt(2)];
    fs.mkdirSync(path.join(evidenceRoot, 'history'), { recursive: true });
    const record = { schemaVersion: 1, base, contractDigest: digest('Approved task.'), rounds: [{ number: 1, head: reviewed, base, reviewedFiles: ['input.mjs'] }, { number: 2, head: reviewed, base, reviewedFiles: ['other.mjs'] }],
      findings: [{ key: 'k1', status: 'unresolved' }], failures: [{ head: reviewed, round: 1 }] };
    let clock = 0;
    const seal = (name, value) => { atomicJson(path.join(evidenceRoot, 'history', name + '.json'), { receipt: value }); return value; };
    const receipt = (pins, head, outcome, extra = {}) => ({ producer: REVIEW_PRODUCER, pins, head, base, risk: 'risky', critical: null, collectionId: `preflight-collect:${head}:${++clock}`, runId: `run-${clock}`,
      recordedAt: `2026-11-20T00:00:0${clock}Z`, ...extra, review: { spent: true, outcome, contractDigest: digest('Approved task.'), record, ...extra.review } });
    const source = seal('source', receipt(a1, reviewed, 'not-converged'));
    const request = pins => ({ worktree: repo, baseRef: 'origin/main', evidenceRoot, pins, risk: 'risky', critical: null });
    let context = reviewContext(request(a2), branchPins);
    assert.deepEqual([context.history.spent, context.history.attemptSpent], [1, 0], 'spent rounds count across attempts of the same issue');
    assert.deepEqual(context.history.record, { schemaVersion: 1, contractDigest: record.contractDigest, findings: record.findings, rounds: [], failures: [],
      carried: { head: reviewed, base, runId: source.runId, reviewedFiles: ['input.mjs', 'other.mjs'] } }, 'findings and the last reviewed head carry over');
    assert.equal(context.history.reuse, null, 'a not-converged earlier round is never reused');
    assert.deepEqual(reviewContext(request(a1), branchPins).history.record, record, 'the own attempt keeps its record as before');
    // A clean earlier round on this very head, base and contract is not reused: the new attempt reviews it as a delta.
    const clean = seal('clean', receipt(a1, fixed, 'clean'));
    context = reviewContext(request(a2), branchPins);
    assert.deepEqual([context.history.spent, context.history.attemptSpent, context.history.reuse, context.history.record?.carried?.head], [2, 0, null, fixed], 'an earlier attempt\'s round is never reused; its record and round count carry');
    assert.equal(sourceReceipts(evidenceRoot, a2.file, { ...branchPins, risk: 'standard', critical: null }).length, 0, 'another risk carries nothing');
    assert.equal(sourceReceipts(evidenceRoot, a2.file, { ...branchPins, branch: 'mono/other', risk: 'risky', critical: null }).length, 0, 'another branch carries nothing');
    assert.equal(sourceReceipts(evidenceRoot, a1.file, { ...branchPins, risk: 'risky', critical: null }).length, 0, 'a later attempt is never a source');
    const marker = hostRunMarker(evidenceRoot, clean.collectionId); fs.mkdirSync(path.dirname(marker), { recursive: true }); fs.writeFileSync(marker, '{}');
    assert.equal(reviewContext(request(a2), branchPins).history.record?.carried?.head, reviewed, 'a receipt whose host run did not finish is not trusted');
    fs.rmSync(marker);
    // Main merged into the branch: the earlier attempt's record still carries (its base and head are in the branch).
    git('switch', 'main'); fs.writeFileSync(path.join(repo, 'main.txt'), 'main'); const main = commit('main moved'); git('push', 'origin', 'main');
    git('switch', 'mono/mono-999'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'merge', '-q', '--no-edit', 'main');
    context = reviewContext(request(a2), branchPins);
    assert.deepEqual([context.base, context.history.record?.carried?.head, context.history.reuse], [main, fixed, null], 'main merged in: carried from the latest earlier head');
    // A rewritten branch (the reviewed heads are gone from it) carries nothing and resets earlier round counts.
    git('reset', '-q', '--hard', main); commit('rewritten');
    const rewritten = reviewContext(request(a2), branchPins).history;
    assert.deepEqual([rewritten.spent, rewritten.attemptSpent, rewritten.record], [0, 0, null]);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});
test("preflight accepts only a v3 receipt with an accepted review, exact head/base and proven verification", () => {
  const base = "b".repeat(40);
  const receipt = (extra = {}) => ({ producer: REVIEW_PRODUCER, head, base, consistency: { passed: true, error: null },
    verification: { exitCode: 0, sandbox: { mode: "workspace-write", probed: true } }, ...extra,
    review: { outcome: 'clean', round: 1, successors: [], record: { findings: [reviewed()] }, ...extra.review } });
  assert.match(validatePreflight(receipt(), head, base), /^review clean \(round 1 of 2\) and verification verified on head$/);
  assert.match(validatePreflight(receipt({ review: { outcome: 'clean-with-successors', round: 2, successors: [{ key: 'k1', line: 'P2 a.mjs:3 Leftover' }] } }), head, base),
    /^review clean-with-successors \(round 2 of 2\).*successor candidates: P2 a\.mjs:3 Leftover$/);
  assert.throws(() => validatePreflight(null, head, base), /old receipt format/u);
  for (const [extra, refusal] of [
    [{ producer: 'gate-autoreview-v2' }, /old receipt format/],
    [{ head: "c".repeat(40) }, /stale review receipt/], [{ base: "c".repeat(40) }, /stale review receipt/],
    [{ review: { outcome: 'not-converged' } }, /^review not-converged \(round 1 of 2\); fix and request the next round with gate.mjs preflight; 1 open: P2 a\.mjs:3 Leftover \(when: /],
    [{ review: { outcome: 'not-converged', round: 2 } }, /^review not-converged \(round 2 of 2\); fix and request the final recheck-only pass with gate\.mjs preflight; 1 open/],
    [{ review: { outcome: 'not-reviewed', round: null, reason: 'role failed' } }, /^not-reviewed: role failed; no round spent, request this head once more$/],
    // MONO-488: the work's own cause is named from the receipt; login is mentioned only for a login failure.
    [{ review: { outcome: 'not-reviewed', round: null, reason: 'role failed', repeated: true } }, /^blocked: not-reviewed twice in a row on this head \(review\); fix it \(a code fix is a new head\) or resume the worker with reviewRetry, without a task change: role failed$/],
    [{ review: { outcome: 'not-reviewed', round: null, reason: 'Codex did not complete', repeated: true } },
      /^blocked: not-reviewed twice in a row on this head \(review: malformed or incomplete reviewer answer\); fix it \(a code fix is a new head\) or resume the worker with reviewRetry, without a task change: Codex did not complete$/],
    [{ review: { outcome: 'not-reviewed', round: null, reason: 'incomplete changed-file coverage after focused pass', repeated: true } },
      /^blocked: not-reviewed twice in a row on this head \(review: incomplete coverage of the changed files\); fix it \(a code fix is a new head\) or resume the worker with reviewRetry, without a task change: incomplete changed-file coverage after focused pass$/],
    [{ review: { outcome: 'not-reviewed', round: null, reason: 'role failed (1); no response admitted', repeated: true, streakWork: ['CLI login', 'malformed or incomplete reviewer answer'] } },
      /^blocked: not-reviewed twice in a row on this head \(review: CLI login, malformed or incomplete reviewer answer\); check the login of the failed review role, then fix it \(a code fix is a new head\) or resume the worker with reviewRetry, without a task change: role failed/],
    [{ review: { outcome: 'not-reviewed', round: null, reason: 'role failed (timeout)', repeated: true, cause: 'environment', causes: ['timeout', 'host-slept'] } },
      /^not-reviewed: role failed \(timeout\); no round spent, request this head once more$/],
    [{ review: { outcome: 'refused', round: null, reason: 'review round limit reached (2 strict rounds + 1 recheck)' } }, /^review round limit reached \(2 strict rounds \+ 1 recheck\)$/],
    [{ verification: { exitCode: 1, sandbox: { mode: "workspace-write", probed: true } } }, /^verification failed/],
    [{ verification: { exitCode: null } }, /^worker verification missing on this head/],
    [{ verification: { exitCode: null }, workerVerification: { head, exitCode: 1 } }, /^worker verification missing on this head/],
    [{ verification: { exitCode: null }, workerVerification: { head: "c".repeat(40), exitCode: 0 } }, /^worker verification missing on this head/],
    [{ verification: { exitCode: 0, sandbox: { mode: "workspace-write", probed: false } } }, /sandbox proof missing/],
    [{ consistency: { passed: false, error: 'head or base changed during verification' } }, /consistency failed or missing: head or base changed/],
    // MONO-457: a host verification receipt needs its own exit 0; neither the worker's word nor a sandbox proof replaces it.
    [{ verification: { host: true, head, exitCode: 1, log: '/e/v.log', tail: 'ps:\n  failed' }, workerVerification: { head, exitCode: 0 } },
      /^verification failed on this head on the host \(exit 1\); fix and request again, the same head too for a flaky run; log \/e\/v\.log; tail: ps: failed$/],
    [{ verification: { host: true, exitCode: null, sandbox: { mode: "workspace-write", probed: true } } }, /^verification failed on this head on the host \(exit null\)/],
    // MONO-462: a green host run counts only bound to the head its clean checkout held.
    [{ verification: { host: true, exitCode: 0, log: '/e/v.log' } }, /^host verification is not bound to this head: request a new collection$/],
    [{ verification: { host: true, head: "c".repeat(40), exitCode: 0, log: '/e/v.log' } }, /^host verification is not bound to this head/],
  ]) assert.throws(() => validatePreflight(receipt(extra), head, base), { message: refusal });
  assert.match(validatePreflight(receipt({ verification: { host: true, head, exitCode: 0, log: '/e/v.log' } }), head, base),
    /^review clean \(round 1 of 2\) and host verification verified on head$/);
  const proof = { host: true, head, exitCode: 0, hostArgs: MAC_TESTS, ci: { id: 123, head, base, conclusion: "success" } };
  assert.match(validatePreflight(receipt({ verification: proof }), head, base), /CI and macOS/);
  for (const ci of [null, { ...proof.ci, head: base }, { ...proof.ci, base: head }, { ...proof.ci, conclusion: "failure" }])
    assert.throws(() => validatePreflight(receipt({ verification: { ...proof, ci } }), head, base), /invalid CI/);
  // The collection no longer verifies: its receipt passes only with the worker's full verification of this head.
  assert.match(validatePreflight(receipt({ verification: { command: 'node', args: ['verify.mjs'], exitCode: null }, workerVerification: { head, exitCode: 0 } }), head, base),
    /^review clean \(round 1 of 2\) and verification verified on head$/);
});

test('the collection lock remains held until its asynchronous action settles', async () => {
  const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
  const {withLock}=await import('./runtime.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mono-async-lock-')),file=path.join(root,'collection.lock');
  let release;const barrier=new Promise(resolve=>{release=resolve;});
  try {
    const running=withLock(file,async()=>{await barrier;return 'done';});
    assert.equal(fs.existsSync(file),true);
    await assert.rejects(withLock(file,()=>{throw new Error('second action must not run');}),error=>error.code==='ELOCKED');
    release();assert.equal(await running,'done');assert.equal(fs.existsSync(file),false);
  }finally{release();fs.rmSync(root,{recursive:true,force:true});}
});

test('review environment is built from the route', async () => {
  const { reviewEnvironment } = await import('./gate.mjs');
  assert.equal(typeof reviewEnvironment, 'function');
  const secret = String(Math.random());
  const ambient = { PATH: '/bin', HOME: '/fixture', REVIEW_CREDENTIAL: secret,
    ANTHROPIC_AUTH_TOKEN: 'external', ANTHROPIC_BASE_URL: 'https://external.invalid',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'external', OPENAI_API_KEY: 'external', XAI_API_KEY: 'external',
    KIMI_BASE_URL: 'https://external.invalid', AWS_PROFILE: 'external', GOOGLE_APPLICATION_CREDENTIALS: '/external',
    AUTOREVIEW_FALLBACK_MODEL: 'external', CLAUDE_CODE_USE_BEDROCK: '1' };
  for (const [engine, id, target, endpointKey, effort] of [
    ['claude', 'example', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'high'],
    ['kimi', 'moonshot', 'KIMI_API_KEY', 'KIMI_BASE_URL', 'on'],
    ['pi', 'openai', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'high'],
    ['codex', 'openai', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'high'],
  ]) {
    const route = {engine,model:'example',effort,provider:{id,endpoint:'https://route.invalid/v1'},credentialEnv:'REVIEW_CREDENTIAL',fingerprint:'f'.repeat(64)};
    const env = reviewEnvironment(route, ambient);
    assert.equal(env[target], secret); assert.equal(env[endpointKey], route.provider.endpoint);
    assert.equal(env.REVIEW_CREDENTIAL, undefined);
    for (const key of Object.keys(ambient).filter(key=>!['PATH','HOME',target,endpointKey].includes(key))) assert.equal(env[key],undefined,key);
    assert.throws(()=>reviewEnvironment(route,{}),/credential.*REVIEW_CREDENTIAL/i);
  }
});

// Each named collection has its own repository, ledger and CLI. Register in
// stable order so the shards can run these independent cases concurrently.
{
  const files = fs.readdirSync("scripts/fixtures").filter(name => /^(collection-u13|collection-idea|collection-review)-.*\.json$/u.test(name)).sort();
  assert.ok(files.length, "no collection fixtures found");
  for (const name of files) test(name, async t => {
    const crypto = await import("node:crypto");
    const { spawn } = await import("node:child_process");
    const { canonical } = await import("./runtime.mjs");
    const { sha256File, recordTaskChange, recordReviewRetry } = await import("./orchestrator/command-state.mjs");
    const fixture = JSON.parse(fs.readFileSync(path.join("scripts/fixtures", name), "utf8"));
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-u13-cli-"));
    const catalog = registerFixtureCatalog(scratch);
    try {
      const old = path.join(scratch, "home/.mono-agent-workflow"), state = fixture.mode === "moved" ? old : scratch;
      const repo = path.join(scratch, "repo"), root = path.join(state, fixture.mode === "moved" ? "orchestrator/fixture" : "orchestrator"), evidence = path.join(state, "evidence"), skills = path.join(scratch, "skills"), bin = path.join(scratch, "bin");
      for (const dir of [repo, root, evidence, skills, bin]) fs.mkdirSync(dir, { recursive: true });
      if (fixture.mode.startsWith("review-host")) {
        const probeTemp = fs.mkdtempSync(path.join(scratch, "mono-host-verify-"));
        if (!usableHostVerificationSandbox(t, repo, probeTemp)) return;
      }
      const env = { ...process.env, HOME: path.join(scratch, "home"), PATH: `${bin}:${process.env.PATH}` };
      fs.mkdirSync(env.HOME, { recursive: true });
      recordProductCatalog(scratch, { home: env.HOME, env: {} });
      const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); };
      const git = (...args) => { const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
      write(path.join(repo, ".gitignore"), ".orchestrator/\n");
      git("init", "-b", "delivery"); git("add", ".gitignore"); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");
      const head = git("rev-parse", "HEAD");
      for (const policy of ["model-policy.md"]) write(path.join(skills, "references", policy), fs.readFileSync(path.join("references", policy), "utf8"));
      // The collection runs only the review roles: any other codex call (the old sandbox) fails the fixture.
      installReviewClis(bin);
      if (!fixture.mode.startsWith("review-host")) {
        // Direct fixture collections need a process identity, even when the sandbox denies the real ps.
        const ps = path.join(bin, "ps");
        write(ps, "#!/bin/sh\nif [ \"$1\" = -p ]; then echo fixture-start; else exec /bin/ps \"$@\"; fi\n");
        fs.chmodSync(ps, 0o700);
      }
      const pinsFile = path.join(root, "dispatch/MONO-999-a1/pins.json");
      write(path.join(path.dirname(pinsFile), "snapshot/issue-MONO-999.md"), "# MONO-999\n\nFixture task contract.\n");
      const pins = { product: "fixture", root, worktree: repo, skillsRoot: skills, baseRef: "HEAD", evidenceRoot: evidence,
        risk: "standard", critical: null, verification: { command: process.execPath, args: ["-e", "process.exit(0)"] }, workerWritableRoots: [repo] };
      // AC4: preserve the complete old manifest; obsolete fields are ignored, never trimmed.
      if (fixture.mode === "compatibility") {
        const archive = path.join(evidence, "datasets/fixture.v1.md");
        if (fixture.populated) { write(archive, "Old archived decisions.\n"); write(archive + ".sha256", sha256File(archive) + "\n"); }
        Object.assign(pins, { reviewDataset: fixture.populated ? archive : null,
          reviewDatasetVersion: fixture.populated ? 1 : 0, reviewDatasetDigest: fixture.populated ? sha256File(archive) : null });
      }
      if (fixture.mode.startsWith("review-")) {
        git("branch", "review-base"); pins.baseRef = "review-base";
        // The strict path keeps up to two rounds; the fast path has one.
        if (fixture.mode === "review-rounds" || fixture.mode === "review-limit") pins.risk = "risky";
        // This fixture exercises sealed receipt handling with no checks or review bots on the PR.
        if (fixture.mode === "review-rounds") pins.shipBotChecks = [];
        pins.verification.args = ["-e", `const fs=require('node:fs');fs.mkdirSync('.orchestrator',{recursive:true});fs.writeFileSync('.orchestrator/verify-saw',fs.readFileSync(${JSON.stringify(path.join(bin, "review.log"))},'utf8'))`];
      }
      if (fixture.mode.startsWith("review-host")) {
        // MONO-462: Git routing inherited by the collection never reaches the command (it would read the worker's copy).
        Object.assign(env, { GIT_DIR: path.join(repo, ".git"), GIT_WORK_TREE: repo });
        // The probe logs where it ran. The verification may read fixture controls, and its writes use the checkout or log fd.
        pins.hostVerification = true;
        const control = JSON.stringify(scratch), history = JSON.stringify(path.join(evidence, "history"));
        pins.verification.args = ["-e", `const fs=require('node:fs'),p=require('node:path'),d=${control};
const read=n=>{try{return fs.readFileSync(p.join(d,n),'utf8').trim()}catch{return null}};
console.log('verify-run '+JSON.stringify({cwd:process.cwd(),tmp:process.env.TMPDIR,gitDir:process.env.GIT_DIR??null,head:require('node:child_process').execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()}));
if(read('verify-psfail'))fs.writeFileSync('ps-fail','1');
const w=read('verify-probe');if(w){const f=p.join(w,'input.mjs'),kept=fs.readFileSync(f);fs.writeFileSync(f,kept+'// uncommitted fix\\n');const seen=fs.readFileSync('input.mjs','utf8');fs.writeFileSync(f,kept);if(!seen.includes('uncommitted fix')){console.log('FAIL add broken');process.exit(1);}}
const t=read('verify-tamper');if(t){const x=JSON.parse(t);fs.writeFileSync(p.join(${history},'planted.json'),JSON.stringify({receipt:{producer:'gate-review-v3',pins:{file:x.pins},collectionId:x.collectionId,verification:{host:true,exitCode:0}}}));fs.appendFileSync(x.edit,' ');}
const sc=read('verify-screen');if(sc){const x=JSON.parse(sc);fs.mkdirSync(p.dirname(x.file),{recursive:true});fs.writeFileSync(x.file,JSON.stringify(x.body));}
if(read('verify-child')){const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>console.log("late descendant output"),1500)'],{stdio:['ignore','inherit','inherit']});c.unref();}
const code=Number(read('verify-exit')??0);if(code)console.log('FAIL fixture step');console.log('host verify output: process table read');process.exit(code);`];
      }
      if (fixture.mode.startsWith('idea-')) {
        pins.packVersion = fixture.mode === 'idea-old-no-pin' ? '0.31.1' : '0.32.0';
        if (!fixture.mode.endsWith('no-pin')) {
          const directory = path.join(path.dirname(pinsFile), 'snapshot');
          const input = ideaDispatchFixture(directory);
          atomicJson(path.join(directory, 'idea/gate-config.json'), { ideaGate: { since: '2026-10-17' } });
          const lane = fixture.mode === 'idea-issue-only' ? JSON.parse(fs.readFileSync('scripts/fixtures/idea-gate/issue-only/issue-only.json')) : null;
          if (lane) {
            atomicJson(path.join(directory, 'issue-only.json'), lane);
            for (const name of ['idea/project.json', 'idea/idea-records.json', 'approval.json', 'issue-context.json']) fs.unlinkSync(path.join(directory, name));
          }
          atomicJson(path.join(directory, 'idea/selected-record.json'), lane ? null : input.records.comments[0]);
          pins.idea = ideaBinding(directory, checkIdea(lane ? { mode: 'approved', since: '2026-10-17', issueOnlySeam: lane.seam } :
            { mode: 'approved', project: input.project, records: input.records,
              approval: { ...input.approval, body: input.body }, issueContext: input.context, since: '2026-10-17' }));
        }
      }
      // MONO-481: the screen check before the first review round, pinned like hostVerification.
      if (fixture.mode.endsWith("-screen")) pins.screenCheck = true;
      atomicJson(pinsFile, pins);
      const binding = { file: pinsFile, digest: sha256File(pinsFile) };
      const entry = { issue: "MONO-999", attempt: 1, stage: "mono-deliver", worktree: repo,
        packVersion: "fixture", sourceCommit: "b".repeat(40), surfaceRevision: 4, pins: binding, pinsVersion: 0 };
      const registryFile = path.join(root, "workers.json");
      const register = () => atomicJson(registryFile, { "MONO-999": entry }); register();
      // The worker ran the full verification on this head before asking for the collection.
      let request = { ...pins, head, collect: false, collectionId: `preflight-collect:${head}:1`, pins: binding, workerVerification: { head, exitCode: 0 } };
      const file = path.join(scratch, "request.json"), receiptFile = path.join(evidence, `${head}.json`);
      const call = value => { atomicJson(file, value); return spawnSync(process.execPath, ["scripts/gate.mjs", "preflight", "--request", file], { env, encoding: "utf8" }); };
      const runs = () => {
        const directory = path.join(evidence, "verification");
        if (!fs.existsSync(directory)) return [];
        return fs.readdirSync(directory).filter(name => name.endsWith(".log")).flatMap(name =>
          fs.readFileSync(path.join(directory, name), "utf8").split("\n")
            .filter(line => line.startsWith("verify-run ")).map(line => JSON.parse(line.slice("verify-run ".length))));
      };
      const admit = async value => {
        if(!fs.existsSync(registryFile))return;
        // The collector's ledger: earlier rounds of the fixture are closed before the next admission.
        const {admitRound,recordResult,readLedger,inFlight}=await import('./review-rounds.mjs');
        for (const { admission } of inFlight(readLedger(root,'MONO-999',1))) if (admission.collectionId !== value.collectionId) recordResult(root,'MONO-999',1,admission,{status:'done'});
        return admitRound(root,'MONO-999',1,{...value,collect:false});
      };
      const collect = async (value, expected = 0) => { await admit(value); const r = call({ ...value, collect: true }); assert.equal(r.status, expected, r.stdout + r.stderr); return JSON.parse(fs.readFileSync(receiptFile, "utf8")); };
      const seal = envelope => atomicJson(receiptFile, envelope);
      const historyReceiptFile = receipt => path.join(evidence, "history", `${receipt.runId}.json`);
      if (fixture.mode === "compatibility") {
        delete request.reviewDatasetDigest;
        if (!fixture.populated) delete request.reviewDataset;
        // An old manifest with retired fields still collects, and an old signed receipt still reads.
        await collect(request);
        const envelope = JSON.parse(fs.readFileSync(receiptFile));
        assert.equal(Object.hasOwn(envelope.receipt, "reviewDataset"), false, "new gate receipt omits retired binding");
        assert.equal(Object.hasOwn(envelope, "signature"), false, "receipts are no longer signed");
        const beforeArchive = fixture.populated ? fs.readFileSync(pins.reviewDataset) : null;
        envelope.receipt.reviewDataset = fixture.populated ? { source: pins.reviewDataset, digest: pins.reviewDatasetDigest,
          copy: ".orchestrator/review-dataset-old.md", archive: pins.reviewDataset, version: 1 } : null;
        envelope.signature = "0".repeat(64); seal(envelope);
        if (fixture.populated) fs.unlinkSync(pins.reviewDataset);
        assert.equal(call(request).status, 0, "old signed receipt reads without inspecting the obsolete archive");
        if (fixture.populated) write(pins.reviewDataset, beforeArchive);
        else assert.equal(fs.existsSync(path.join(evidence, "datasets")), false);
        return;
      }
      if (fixture.mode.startsWith('idea-')) {
        if (fixture.mode === 'idea-new-no-pin') {
          const result = call(request); assert.equal(result.status, 1); assert.match(result.stdout, /idea pin required/u);
          assert.equal(fs.existsSync(receiptFile), false); return;
        }
        if (fixture.mode === 'idea-request-mismatch') {
          delete request.idea; const result = call(request); assert.equal(result.status, 1); assert.match(result.stdout, /mismatch: idea/u); return;
        }
        if (fixture.mode === 'idea-tamper-before-collect') {
          const projectFile = path.join(pins.idea.path, 'idea/project.json'), project = JSON.parse(fs.readFileSync(projectFile));
          project.status = 'Delivery'; atomicJson(projectFile, project);
          await admit(request); const result = call({ ...request, collect: true });
          assert.equal(result.status, 1); assert.match(result.stdout, /idea artifact/u);
          assert.equal(fs.existsSync(receiptFile), false); return;
        }
        const envelope = await collect(request);
        if (fixture.mode !== 'idea-old-no-pin') assert.deepEqual(envelope.receipt.idea, pins.idea, 'signed receipt binds the saved idea');
        else assert.equal(Object.hasOwn(envelope.receipt, 'idea'), false, 'old attempt remains field-free');
        if (fixture.mode === 'idea-missing-receipt' || fixture.mode === 'idea-other-project-receipt') {
          if (fixture.mode === 'idea-missing-receipt') delete envelope.receipt.idea;
          else envelope.receipt.idea.projectId = '11111111-1111-1111-1111-111111111111';
          atomicJson(historyReceiptFile(envelope.receipt), envelope);
        }
        if (fixture.mode === 'idea-tamper') {
          const projectFile = path.join(pins.idea.path, 'idea/project.json'), project = JSON.parse(fs.readFileSync(projectFile));
          project.status = 'Delivery'; project.body += '\n## Additional section\nLater change.\n';
          atomicJson(projectFile, project);
          assert.equal(checkIdea({ mode: 'approved', project, records: JSON.parse(fs.readFileSync(path.join(pins.idea.path, 'idea/idea-records.json'))), since: '2026-10-17' }).code, 'pass');
        }
        const result = call(request), rejected = ['idea-tamper', 'idea-missing-receipt', 'idea-other-project-receipt'].includes(fixture.mode);
        assert.equal(result.status, rejected ? 1 : 0, result.stdout + result.stderr);
        if (rejected) assert.match(result.stdout, /idea/u);
        // Ship must perform the same artifact/receipt check before judgment.
        if (rejected) {
          const gh = path.join(bin, 'gh');
          write(gh, `#!/usr/bin/env node
const a=process.argv.slice(2),empty={nodes:[],pageInfo:{hasNextPage:false}};
const pr={headRefOid:${JSON.stringify(head)},baseRefOid:${JSON.stringify(head)},baseRefName:'delivery',state:'OPEN',mergeStateStatus:'CLEAN',mergeable:'MERGEABLE',timelineItems:empty,reviewThreads:empty};
console.log(JSON.stringify(a.includes('graphql')?{data:{repository:{pullRequest:pr,object:{statusCheckRollup:{contexts:empty}}}}}:a.includes('user')?{login:'fixture'}:[]));
`);
          fs.chmodSync(gh, 0o700);
          const judgmentFile = path.join(scratch, 'judgment.json'); atomicJson(judgmentFile, { ...judgment(), head });
          atomicJson(file, { preflight: request, repo: 'fixture/repo', number: 1, attempt: 1, stateFile: path.join(scratch, 'ship.json'), judgmentFile, watch: false });
          const shipped = spawnSync(process.execPath, ['scripts/gate.mjs', 'ship', '--request', file], { env, encoding: 'utf8' });
          assert.equal(shipped.status, 1, shipped.stdout + shipped.stderr); assert.match(shipped.stdout, /idea/u);
        }
        return;
      }
      if (fixture.mode === 'review-rounds') {
        // One task through the whole path: findings, fix, ship read, the last round, the limit, an amendment and a role that cannot run.
        const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'], base = head;
        const commit = text => { fs.appendFileSync(path.join(repo, 'input.mjs'), text); git('add', 'input.mjs'); git(...author, 'commit', '-m', text.trim()); return git('rev-parse', 'HEAD'); };
        const at = (tip, n = 1, pinned = binding) => ({ ...request, head: tip, collectionId: `preflight-collect:${tip}:${n}`, pins: pinned, workerVerification: { head: tip, exitCode: 0 } });
        const stored = tip => path.join(evidence, `${tip}.json`);
        const round = async (value, status, line) => {
          await admit(value);
          for (const result of [call({ ...value, collect: true }), call(value)]) { assert.equal(result.status, status, result.stdout + result.stderr); assert.match(result.stdout, line); }
          return JSON.parse(fs.readFileSync(stored(value.head), 'utf8')).receipt;
        };
        const leftover = text => [reviewFinding('input.mjs', { anchor: text, title: text })], closing = reviewVerdict({ outcome: 'rejected', closed: true });
        setReview(bin, { findings: leftover('First leftover') });
        const first = commit('export const one = 1;\n');
        // MONO-494: saved group answers of this head (here a stale file) are cleared once the round is spent.
        const savedGroups = path.join(evidence, 'review-groups', `${first}.json`);
        write(savedGroups, JSON.stringify({ head: first, base, contractDigest: 'stale', pinsFile, entries: {} }));
        let receipt = await round(at(first), 1, /fail: review not-converged \(round 1 of 2\); fix and request the next round with gate.mjs preflight; 1 open: P1 input\.mjs:1 First leftover/);
        assert.equal(fs.existsSync(savedGroups), false, 'a spent round clears its saved groups after its receipt');
        assert.deepEqual([receipt.producer, receipt.review.spent, receipt.verification.exitCode, receipt.base], [REVIEW_PRODUCER, true, null, base]);
        const verifySaw = path.join(repo, '.orchestrator/verify-saw');
        assert.deepEqual([reviewCalls(bin), fs.existsSync(verifySaw)], [['reviewer'], false], 'the collection never runs the verification and runs single-pass code review');
        receipt = await round(at(first, 2), 1, /review not-converged \(round 1 of 2\)/);
        assert.equal(receipt.review.spent, false); assert.ok(receipt.review.reusedFrom); assert.equal(reviewCalls(bin).length, 1, 'the same head reuses its round');
        // A role that cannot run spends no round.
        setReview(bin, { loggedOut: 'claude' });
        const offline = commit('export const offline = 0;\n');
        receipt = await round(at(offline), 1, /fail: not-reviewed: .*no round spent, request this head once more/);
        assert.deepEqual([receipt.review.spent, receipt.review.record], [false, null]);
        await round(at(offline, 2), 1, /fail: not-reviewed: .*no round spent, request this head once more/);
        const retryable = call(at(offline, 3)); assert.equal(retryable.status, 2, 'environment streak still publishes next round request for collector cooldown');
        setReview(bin, { loggedOut: null, findings: [], verdict: closing });
        const second = commit('export const two = 2;\n');
        // A bot remark from the draft PR, fixed on this head: it enters the round and is signed with the receipt.
        const prRemarks = [{ id: 'PRRT_1', source: 'bot', file: 'input.mjs', line: 1, title: 'Remark from the PR bot', body: 'one is not validated', urgent: false, head: offline }];
        const unchanged = call({ ...at(second), prRemarks: [{ ...prRemarks[0], head: second }] });
        assert.match(unchanged.stdout, /requires a changed tree/);
        const withRemarks = (value, extra = {}) => ({ ...value, prRemarks, ...extra });
        receipt = await round(withRemarks(at(second)), 0, /pass: review clean \(round 2 of 2\) and verification verified on head/);
        assert.deepEqual(receipt.prRemarks, prRemarks, 'the remarks are bound in the signed receipt');
        // MONO-512: the P2 remark and the P2 leftover are not rechecked; the reviewer no longer reports them, so they close.
        assert.ok(receipt.review.record.findings.some(finding => finding.class === 'pr-remark' && finding.status === 'closed' && finding.unchecked), 'the fixed remark closed without the checker');
        assert.deepEqual(receipt.review.record.rounds.map(item => item.scope), ['full', 'fixes-and-open-findings'], 'only the first round reads the whole change');
        const unbound = call(at(second)); assert.equal(unbound.status, 1); assert.match(unbound.stdout, /collection request mismatch: admission; expected "the admitted round request for collectionId"/);
        const malformed = call(withRemarks(at(second, 2), { prRemarks: [{ ...prRemarks[0], file: '../outside' }] })); assert.equal(malformed.status, 1); assert.match(malformed.stdout, /invalid PR remark location/);
        assert.deepEqual([fs.existsSync(verifySaw), receipt.verification], [false, { ...pins.verification, exitCode: null }], 'the collection records the verification unrun');
        const gh = path.join(bin, 'gh');
        write(gh, `#!/usr/bin/env node
const a=process.argv.slice(2),empty={nodes:[],pageInfo:{hasNextPage:false}};
const pr={headRefOid:${JSON.stringify(second)},baseRefOid:${JSON.stringify(base)},baseRefName:'delivery',state:'OPEN',mergeStateStatus:'CLEAN',mergeable:'MERGEABLE',timelineItems:empty,reviewThreads:empty};
console.log(JSON.stringify(a.includes('graphql')?{data:{repository:{pullRequest:pr,object:{statusCheckRollup:{contexts:empty}}}}}:a.includes('user')?{login:'fixture'}:[]));
`); fs.chmodSync(gh, 0o700);
        const judgmentFile = path.join(scratch, 'judgment.json'), stateFile = path.join(scratch, 'ship.json'); atomicJson(judgmentFile, { ...judgment(), head: second });
        const ship = () => { atomicJson(file, { preflight: withRemarks(at(second)), repo: 'fixture/repo', number: 1, attempt: 1, stateFile, judgmentFile, watch: false });
          return spawnSync(process.execPath, ['scripts/gate.mjs', 'ship', '--request', file], { env, encoding: 'utf8' }); };
        let shipped = ship(); assert.match(shipped.stdout, /fail: checks not created on head/, shipped.stdout + shipped.stderr);
        assert.equal(JSON.parse(fs.readFileSync(stateFile)).preflightReceipt.runId, receipt.runId, 'ship read the signed review receipt');
        const receiptHistory = historyReceiptFile(receipt);
        const sealed = fs.readFileSync(receiptHistory), old = JSON.parse(sealed); old.receipt.producer = 'gate-autoreview-v2';
        atomicJson(receiptHistory, old);
        for (const refused of [ship(), call(withRemarks(at(second)))]) { assert.equal(refused.status, 1); assert.match(refused.stdout, /old receipt format/); }
        fs.writeFileSync(receiptHistory, sealed);
        // Without the worker's verification of this head the signed round does not pass; the same head with it does, without a new round.
        const calls2 = reviewCalls(bin).length, { workerVerification: _, ...unverified } = withRemarks(at(second, 2));
        await admit(unverified); const missing = call({ ...unverified, collect: true });
        assert.equal(missing.status, 1); assert.match(missing.stdout, /fail: worker verification missing on this head/);
        for (const exitCode of [0, 1]) {
          const answered = withRemarks(at(second, 3 + exitCode), { workerVerification: { head: second, exitCode } }); await admit(answered);
          for (const result of [call({ ...answered, collect: true }), call(answered)]) assert.equal(result.status, exitCode ? 1 : 0, result.stdout + result.stderr);
        }
        assert.equal(reviewCalls(bin).length, calls2, 'the same head reuses its round');
        setReview(bin, { findings: leftover('Second leftover'), verdict: reviewVerdict() });
        const fourth = commit('export const four = 4;\n'), calls = reviewCalls(bin).length;
        const frozen = call(at(fourth)); assert.equal(frozen.status, 1, 'clean head is final without a qualifying post-clean trigger');
        assert.match(frozen.stdout, /clean head .* is final on this contract/);
        assert.equal(reviewCalls(bin).length, calls, 'frozen post-clean commit spends no reviewer call');
        const ownerRemark = { id: 'IC_owner_4', source: 'owner', file: 'input.mjs', line: 1, title: 'Owner check four', body: 'Please handle four', urgent: false, head: second };
        const fourthWithOwner = { ...at(fourth), prRemarks: [ownerRemark] };
        const unpublished = call(fourthWithOwner); assert.equal(unpublished.status, 2, 'owner remark after clean still opens another round');
        receipt = await round(fourthWithOwner, 0, /pass: review clean-with-successors \(round 3 \(recheck-only\)\).*successor candidates: must-file .*Second leftover.*warning: review reached hard limit/);
        assert.equal(receipt.review.round, 3);
        assert.ok(reviewCalls(bin).length > calls);
        // Regression (Astra #725): CI goes red after the final recheck round (round 3); a CI-only fix on a new green SHA is accepted without opening a 4th review round.
        const ciFixHead = commit('export const ciFix = 1;\n'), callsBeforeCiFix = reviewCalls(bin).length;
        const ciRemark = { id: 'ci:validate', source: 'ci', file: '(pr)', line: 1, title: 'CI check failed: validate', body: 'validate: FAILURE', urgent: false, head: fourth };
        const redCiFix = { ...at(ciFixHead, 1), prRemarks: [ciRemark], workerVerification: { head: ciFixHead, exitCode: 1 } };
        assert.equal(call(redCiFix).status, 1, 'a red CI-only fix after round 3 is still refused');
        const greenCiFix = { ...at(ciFixHead, 2), prRemarks: [ciRemark], workerVerification: { head: ciFixHead, exitCode: 0 } };
        assert.equal(call(greenCiFix).status, 2, 'green CI-only fix after round 3 publishes without hitting postCleanFreeze or round-limit refusal');
        const ciFixReceipt = await round(greenCiFix, 0, /pass: review clean-with-successors \(round 3 \(recheck-only\)\)/);
        assert.equal(ciFixReceipt.head, ciFixHead);
        assert.equal(ciFixReceipt.review.spent, false, 'CI-only fix after final recheck spends no new review round');
        assert.equal(reviewCalls(bin).length, callsBeforeCiFix, 'CI-only fix after final recheck invokes zero reviewer LLM calls');
        const url = 'https://linear.app/example/issue/MONO-999/x#comment-2';
        recordTaskChange(path.dirname(pinsFile), url, `Изменение задачи: ${url}\nNarrow: only input.mjs.`);
        const fifth = commit('export const five = 5;\n'), callsAtCap = reviewCalls(bin).length;
        const refusedFourth = call(at(fifth));
        assert.equal(refusedFourth.status, 1, 'round 4 is impossible even after a task change');
        assert.match(refusedFourth.stdout, /review round limit reached \(2 strict rounds \+ 1 recheck\)/);
        assert.equal(reviewCalls(bin).length, callsAtCap, 'round 4 spends zero LLM calls');
        git('checkout', '-q', second);
        const stale = call(withRemarks(at(second))); assert.equal(stale.status, 1, 'a clean round from before the task change no longer counts');
        assert.match(stale.stdout, /the task changed after this review round/);
        return;
      }
      if (fixture.mode === 'review-environment') {
        // MONO-483: a review that did not happen because of the environment (here: the Codex role cannot resolve its host)
        // is retried by a plain resume with reviewRetry, without a task change; one that did not happen because of the
        // work itself (a malformed answer) too, once its cause is fixed (MONO-502): a retry is never a task change.
        const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
        const commit = text => { fs.appendFileSync(path.join(repo, 'input.mjs'), text); git('add', 'input.mjs'); git(...author, 'commit', '-m', text.trim()); return git('rev-parse', 'HEAD'); };
        const at = (tip, n = 1) => ({ ...request, head: tip, collectionId: `preflight-collect:${tip}:${n}`, workerVerification: { head: tip, exitCode: 0 } });
        const round = async (value, status, line) => {
          await admit(value);
          for (const result of [call({ ...value, collect: true }), call(value)]) { assert.equal(result.status, status, result.stdout + result.stderr); assert.match(result.stdout, line); }
          return JSON.parse(fs.readFileSync(path.join(evidence, `${value.head}.json`), 'utf8')).receipt;
        };
        const attempt = path.dirname(pinsFile), changes = path.join(attempt, 'task-changes.json'), retries = path.join(attempt, 'review-retries.json');
        const leftover = [reviewFinding('input.mjs', { anchor: 'Leftover', title: 'Leftover' })];
        // A malformed answer is the work's own cause; MONO-502: a review retry clears its streak too, without a task change.
        setReview(bin, { failRole: 'malformed', findings: leftover });
        const broken = commit('export const broken = 1;\n');
        let receipt = await round(at(broken), 1, /fail: not-reviewed: /);
        assert.equal(receipt.review.cause, 'review');
        assert.ok(receipt.review.failures.filter(item => item.role).every(item => item.cause === 'other'));
        assert.deepEqual(receipt.review.workCauses, ['malformed or incomplete reviewer answer']);
        // MONO-488: the blocked line names the malformed answer, not a login, on the round's own line and on later requests.
        const malformedLine = /fail: blocked: not-reviewed twice in a row on this head \(review: malformed or incomplete reviewer answer\); fix it \(a code fix is a new head\) or resume the worker with reviewRetry, without a task change/;
        receipt = await round(at(broken, 2), 1, malformedLine);
        for (const text of [fs.readFileSync(path.join(evidence, `${broken}.json`), 'utf8'), call(at(broken, 2)).stdout]) assert.doesNotMatch(text, /logged in/);
        const blockedCalls = reviewCalls(bin).length;
        await round(at(broken, 3), 1, malformedLine);
        assert.equal(reviewCalls(bin).length, blockedCalls, 'no role runs on a blocked work streak');
        const digestBefore = receipt.review.contractDigest;
        recordReviewRetry(attempt);
        receipt = await round(at(broken, 4), 1, /fail: not-reviewed: /);
        assert.deepEqual([receipt.review.repeated, receipt.review.failures.some(item => item.role === 'code-review')], [false, true],
          'MONO-502: after a review retry the same head runs a round again (the role ran; a fresh streak)');
        assert.deepEqual([receipt.review.contractDigest, fs.existsSync(changes)], [digestBefore, false], 'the retry neither needs nor makes a task change');
        // MONO-488: incomplete coverage of the changed files is named the same way.
        setReview(bin, { failRole: null, skipCoverage: true });
        const uncovered = commit('export const uncovered = 1;\n');
        receipt = await round(at(uncovered), 1, /fail: not-reviewed: incomplete changed-file coverage after focused pass; no round spent/);
        assert.deepEqual([receipt.review.cause, receipt.review.workCauses], ['review', ['incomplete coverage of the changed files']]);
        const coverageLine = /fail: blocked: not-reviewed twice in a row on this head \(review: incomplete coverage of the changed files\); fix it \(a code fix is a new head\) or resume the worker with reviewRetry, without a task change/;
        await round(at(uncovered, 2), 1, coverageLine);
        const parkedCoverage = call(at(uncovered, 3)); assert.match(parkedCoverage.stdout, coverageLine); assert.doesNotMatch(parkedCoverage.stdout, /logged in/);
        setReview(bin, { skipCoverage: false });
        // The environment: the Codex role cannot resolve its host on a new head.
        setReview(bin, { failRole: 'network' });
        const offline = commit('export const offline = 0;\n');
        receipt = await round(at(offline), 1, /fail: not-reviewed: .*Could not resolve host.*no round spent, request this head once more/);
        assert.deepEqual([receipt.review.spent, receipt.review.cause], [false, 'environment']);
        assert.deepEqual(receipt.review.failures.filter(item => item.role).map(item => item.cause), ['network', 'network'], 'each failed role attempt names its cause');
        for (const side of ['start', 'end']) assert.ok(Number.isFinite(receipt.review.host[side].load1) && receipt.review.host[side].cpus > 0, `host load at the ${side} of the round`);
        assert.equal(typeof receipt.review.host.slept, 'boolean');
        const contractDigest = receipt.review.contractDigest;
        receipt = await round(at(offline, 2), 1, /fail: not-reviewed: .*Could not resolve host.*no round spent, request this head once more/);
        assert.equal(receipt.review.cause, 'environment');
        const nextPub = call(at(offline, 3)); assert.equal(nextPub.status, 2, 'environment streak publishes 3rd round request without blocking in gate');
        // The orchestrator restored the network and resumed the worker with reviewRetry: the next collection on the same head runs a round.
        setReview(bin, { failRole: null });
        recordReviewRetry(attempt);
        receipt = await round(at(offline, 3), 1, /fail: review not-converged \(round 1 of 1\)/);
        assert.deepEqual([receipt.review.spent, receipt.review.round, receipt.review.contractDigest], [true, 1, contractDigest], 'a review retry keeps the contract');
        assert.ok(receipt.review.host && receipt.review.record && !Object.hasOwn(receipt.review.record, 'host'), 'host facts sit on the review, not in the stage record');
        assert.equal(fs.existsSync(changes), false, 'no task change was recorded');
        assert.deepEqual(JSON.parse(fs.readFileSync(retries, 'utf8')).map(item => item.number), [1, 2]);
        // The fast path gets no extra round from a retry: the fixed head passes on the worker's verification, no role runs.
        recordReviewRetry(attempt);
        const fixed = commit('export const fixed = 1;\n'), before = reviewCalls(bin).length;
        receipt = await round(at(fixed), 0, /pass: review clean \(round 1 of 1\), fixes after it confirmed by the worker's full verification/);
        assert.deepEqual([reviewCalls(bin).length, receipt.review.spent], [before, false]);
        return;
      }
      if (fixture.mode === 'review-host') {
        // MONO-457: pinned hostVerification. The collection runs the full verification on the committed head outside the
        // worker sandbox, before the review round; the worker sends no workerVerification and never parks for it.
        const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
        const commit = text => { fs.appendFileSync(path.join(repo, 'input.mjs'), text); git('add', 'input.mjs'); git(...author, 'commit', '-m', text.trim()); return git('rev-parse', 'HEAD'); };
        const { workerVerification: _, ...base } = request;
        const at = (tip, n = 1) => ({ ...base, head: tip, collectionId: `preflight-collect:${tip}:${n}` });
        const round = async (value, status, line) => {
          await admit(value);
          for (const result of [call({ ...value, collect: true }), call(value)]) { assert.equal(result.status, status, result.stdout + result.stderr); assert.match(result.stdout, line); }
          return JSON.parse(fs.readFileSync(path.join(evidence, `${value.head}.json`), 'utf8')).receipt;
        };
        setReview(bin, { findings: [reviewFinding('input.mjs', { anchor: 'First leftover', title: 'First leftover' })] });
        // MONO-462: the checkout is a repository of its own: worker Git configuration that would apply only there
        // (a conditional include for the checkout's Git directory turning on a smudge filter) never runs.
        const smudged = path.join(scratch, 'smudged'), included = path.join(scratch, 'checkout-include.gitconfig');
        write(included, `[filter "probe"]\n\tsmudge = "sh -c 'touch ${smudged} && cat'"\n`);
        for (const pattern of ['gitdir:**/.git/worktrees/**', 'gitdir:**/*.checkout/**', `gitdir:**/${path.basename(scratch)}/evidence/**/warm/**`]) git('config', `includeIf.${pattern}.path`, included);
        write(path.join(repo, '.gitattributes'), 'input.mjs filter=probe\n'); git('add', '.gitattributes');
        const first = commit('export const one = 1;\n');
        const pendingFirst = call(at(first));
        assert.equal(pendingFirst.status, 2, 'pending without workerVerification: the round verifies: ' + pendingFirst.stdout + pendingFirst.stderr);
        // A red head: host verification runs in parallel with review; failing host aborts review without spending a round.
        write(path.join(scratch, 'verify-exit'), '1');
        let receipt = await round(at(first), 1, /fail: verification failed on this head on the host \(exit 1\); fix and request again, the same head too for a flaky run; log .*preflight-collect-[a-f0-9]{40}-1\.log; tail: FAIL fixture step; Размер: прогноза нет, факт \d+ строк \(тесты (?:\d+%|нет строк)\), XS$/m);
        assert.deepEqual([receipt.review.outcome, receipt.review.spent, receipt.verification.host, receipt.verification.exitCode], ['refused', false, true, 1]);
        assert.match(fs.readFileSync(receipt.verification.log, 'utf8'), /host verify output/);
        const [ran] = runs();
        // MONO-1102: the run executes in a warm checkout under evidence/verification/warm/ and keeps it warm for reuse.
        assert.ok(ran.cwd.startsWith(path.join(fs.realpathSync(evidence), 'verification', 'warm') + path.sep), ran.cwd);
        assert.deepEqual([ran.head, receipt.verification.head, fs.existsSync(ran.cwd), ran.gitDir], [first, first, true, null]);
        assert.equal(git('worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).length, 1, 'no checkout left registered');
        const systemTemp = fs.realpathSync(process.platform === 'darwin' ? '/private/tmp' : '/tmp');
        if (process.platform === 'darwin' && !ran.tmp.startsWith(systemTemp + '/'))
          assert.match(ran.tmp, /^\/Users\/Shared\/\.mt[A-Za-z0-9]{6}(?:\/[a-z0-9]{1,2})?$/);
        else assert.match(path.relative(systemTemp, ran.tmp), /^v[A-Za-z0-9]{6}(?:\/v[A-Za-z0-9]{6})*$/);
        assert.equal(fs.existsSync(smudged), false, 'no worker filter ran for the checkout');
        assert.equal(fs.existsSync(ran.tmp), false, 'the private temporary directory is removed');
        // The verification cannot even write the uncommitted fix into the worker's copy.
        write(path.join(scratch, 'verify-exit'), '0'); write(path.join(scratch, 'verify-probe'), repo);
        receipt = await round(at(first, 2), 1, /fail: verification failed on this head on the host \(exit 1\)/);
        assert.match(receipt.verification.tail, /EPERM|EACCES|EROFS/);
        assert.ok(receipt.verification.tail.includes(path.join(repo, 'input.mjs')));
        assert.deepEqual([receipt.review.spent, receipt.consistency.passed, git('status', '--porcelain')], [false, true, '']);
        assert.equal(runs()[1].cwd, ran.cwd, 'second run reuses the warm checkout directory');
        fs.unlinkSync(path.join(scratch, 'verify-probe'));
        // The same head again (a flaky run): the verification reruns, then the round runs.
        receipt = await round(at(first, 3), 1, /fail: review not-converged \(round 1 of 1\); fix and request the final head; the collection verifies it on the host/);
        assert.deepEqual([runs().length, receipt.review.spent, receipt.verification.exitCode], [3, true, 0]);
        // Fast path: the fixed head passes on the host verification without a second round.
        const fixed = commit('export const fixed = 1;\n'), calls = reviewCalls(bin).length;
        assert.equal(call(at(fixed)).status, 2, 'the spent round still admits the fixed head for host verification');
        receipt = await round(at(fixed), 0, /pass: review clean \(round 1 of 1\), fixes after it confirmed by the full verification on the host, and host verification verified on head/);
        assert.deepEqual([reviewCalls(bin).length, receipt.review.spent, receipt.review.hostVerified, receipt.workerVerification], [calls, false, true, undefined]);
        // A write beside the checkout is denied before a receipt can be planted. Snapshot
        // quarantine and restoration are exercised directly in review-rounds.test.mjs.
        const history = path.join(evidence, 'history'), earlier = path.join(history, fs.readdirSync(history).sort()[0]), kept = fs.readFileSync(earlier);
        write(path.join(scratch, 'verify-tamper'), JSON.stringify({ pins: pinsFile, collectionId: `preflight-collect:${fixed}:3`, edit: earlier }));
        receipt = await round(at(fixed, 2), 1, /fail: verification failed on this head on the host \(exit 1\)/);
        const denied = fs.readFileSync(receipt.verification.log, 'utf8');
        assert.match(denied, /EPERM|EACCES|EROFS/);
        assert.ok(denied.includes(path.join(history, 'planted.json')));
        assert.deepEqual([reviewCalls(bin).length, receipt.consistency.passed], [calls, true]);
        assert.equal(fs.existsSync(path.join(history, 'planted.json')), false);
        assert.deepEqual(fs.readFileSync(earlier), kept);
        fs.unlinkSync(path.join(scratch, 'verify-tamper'));
        assert.equal(call(at(fixed, 3)).status, 2, 'no planted receipt answers the next collection');
        // A descendant the command leaves behind is stopped with its group before it can use the log fd.
        write(path.join(scratch, 'verify-child'), '1');
        receipt = await round(at(fixed, 3), 0, /pass: review clean \(round 1 of 1\)/);
        await new Promise(resolve => setTimeout(resolve, 2500));
        assert.doesNotMatch(fs.readFileSync(receipt.verification.log, 'utf8'), /late descendant output/);
        fs.unlinkSync(path.join(scratch, 'verify-child'));
        assert.equal(fs.readdirSync(path.join(evidence, 'verification')).some(name => name.endsWith('.running')), false, 'no marker after finished runs');
        // A receipt of a collection whose host run did not finish (marker left by a dead gate) is never read.
        const markerFile = path.join(evidence, 'verification', `preflight-collect-${fixed}-3.running`);
        write(markerFile, JSON.stringify({ collectionId: `preflight-collect:${fixed}:3`, group: null }));
        const unfinished = call(at(fixed, 3)); assert.equal(unfinished.status, 1); assert.match(unfinished.stdout, /host verification of this collection did not finish/);
        fs.unlinkSync(markerFile);
        // MONO-462 / MONO-1102: when the group stop cannot be confirmed (process table unreadable after the run),
        // the warm slot claim and marker stay for recovery, which clears both once the group is confirmed stopped.
        const keptMarker = path.join(evidence, 'verification', `preflight-collect-${fixed}-4.running`);
        const keptInUse = path.join(path.dirname(ran.cwd), 'in-use.json');
        const psFail = path.join(ran.cwd, 'ps-fail');
        write(path.join(bin, 'ps'), `#!/bin/sh\nif [ -f ${JSON.stringify(psFail)} ] && [ "$1" = "-axo" ]; then echo 'ps: denied' >&2; exit 1; fi\nexec /bin/ps "$@"\n`);
        fs.chmodSync(path.join(bin, 'ps'), 0o755); write(path.join(scratch, 'verify-psfail'), '1');
        const unconfirmed = at(fixed, 4); await admit(unconfirmed);
        const stuck = call({ ...unconfirmed, collect: true }); fs.rmSync(psFail, { force: true }); fs.unlinkSync(path.join(scratch, 'verify-psfail'));
        assert.equal(stuck.status, 1, stuck.stdout + stuck.stderr); assert.match(stuck.stdout, /collection consistency failed: verification descendants unverified/);
        assert.deepEqual([fs.existsSync(keptInUse), fs.existsSync(keptMarker)], [true, true], 'warm slot claim and marker kept while the group stop is unconfirmed');
        const { recoverHostRun, hostRunMarker } = await import('./review-rounds.mjs')
        assert.equal(typeof await recoverHostRun(evidence, `preflight-collect:${fixed}:4`, pinsFile), 'string');
        assert.deepEqual([fs.existsSync(keptInUse), fs.existsSync(keptMarker)], [false, false], 'recovery clears the warm slot claim and marker after the confirmed stop');
        // MONO-482 review: one host run per root at a time. While another collection's marker is open this one is refused
        // before any worker code runs: no snapshot, no verification run, no review round, no round spent, not a not-reviewed.
        const otherMarker = path.join(evidence, 'verification', `preflight-collect-${'e'.repeat(40)}-1.running`);
        write(otherMarker, JSON.stringify({ collectionId: `preflight-collect:${'e'.repeat(40)}:1`, pinsFile, group: null, snapshot: [] }));
        const runsBefore = runs().length, reviewsBefore = reviewCalls(bin).length;
        const busy = await round(at(fixed, 5), 1, /fail: host verification preflight-collect-e{40}-1 is running or unrecovered in this orchestrator root; nothing ran and no round is spent, request this head again after it ends/);
        assert.deepEqual([runs().length, reviewCalls(bin).length, busy.review.outcome, busy.review.spent, fs.existsSync(hostRunMarker(evidence, `preflight-collect:${fixed}:5`))],
          [runsBefore, reviewsBefore, 'refused', false, false]);
        fs.rmSync(otherMarker);
        // The pin decides: a receipt without the host run (older sandbox form) never passes a pinned attempt.
        const receiptHistory = path.join(history, fs.readdirSync(history).find(name =>
          JSON.parse(fs.readFileSync(path.join(history, name))).receipt.collectionId === `preflight-collect:${fixed}:1`));
        const passing = JSON.parse(fs.readFileSync(receiptHistory));
        passing.receipt.verification = { ...pins.verification, exitCode: 0, sandbox: { mode: 'workspace-write', probed: true } };
        atomicJson(receiptHistory, passing);
        const sandboxed = call(at(fixed)); assert.equal(sandboxed.status, 1); assert.match(sandboxed.stdout, /host verification missing on this head/);
        return;
      }
      if (fixture.mode === 'review-screen' || fixture.mode === 'review-host-screen') {
        // MONO-481: pinned screenCheck. Before the attempt's first spent round the collection waits for the host's screen
        // check of exactly this head: waiting and mismatches run no reviewer, spend no round and never count toward
        // not-reviewed; from the first spent round on (task changes included) the collection no longer waits.
        const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
        const commit = text => { fs.appendFileSync(path.join(repo, 'input.mjs'), text); git('add', 'input.mjs'); git(...author, 'commit', '-m', text.trim()); return git('rev-parse', 'HEAD'); };
        const host = fixture.mode === 'review-host-screen', { workerVerification: _, ...unverified } = request;
        const at = (tip, n = 1, extra = {}) => ({ ...(host ? unverified : { ...request, workerVerification: { head: tip, exitCode: 0 } }),
          head: tip, collectionId: `preflight-collect:${tip}:${n}`, ...extra });
        const round = async (value, status, line) => {
          await admit(value);
          for (const result of [call({ ...value, collect: true }), call(value)]) { assert.equal(result.status, status, result.stdout + result.stderr); assert.match(result.stdout, line); }
          return JSON.parse(fs.readFileSync(path.join(evidence, `${value.head}.json`), 'utf8')).receipt;
        };
        const screen = (tip, outcome) => {
          const r = spawnSync(process.execPath, ['scripts/orchestrator/qa.mjs', 'screen-check', '--pins', pinsFile, '--head', tip, '--outcome', outcome,
            '--report', `https://linear.app/example/issue/MONO-999/x#comment-screen-${outcome}`], { env, encoding: 'utf8' });
          assert.equal(r.status, 0, r.stdout + r.stderr);
        };
        const waiting = /fail: screen check on the host has no result for this head yet; no round spent/;
        const reviewers = () => reviewCalls(bin).filter(role => role === 'reviewer').length;
        setReview(bin, { findings: [reviewFinding('input.mjs', { anchor: 'First leftover', title: 'First leftover' })] });
        const first = commit('export const one = 1;\n');
        if (host) {
          // With host verification pinned too, a waiting head runs neither the verification nor the reviewer.
          let receipt = await round(at(first), 1, waiting);
          assert.deepEqual([runs().length, reviewers(), receipt.review.spent, receipt.verification.exitCode], [0, 0, false, null]);
          screen(first, 'passed'); setReview(bin, { findings: [] });
          // Dispatch never pins both switches (round 3); these pins only exercise the gate's re-validation after a run.
          // The verification is denied when it tries to write into the approved design snapshot.
          const design = path.join(path.dirname(pinsFile), 'snapshot/design.json');
          write(path.join(scratch, 'verify-screen'), JSON.stringify({ file: design, body: { forged: true } }));
          receipt = await round(at(first, 2), 1, /fail: verification failed on this head on the host \(exit 1\)/);
          assert.deepEqual([runs().length, receipt.review.outcome, receipt.review.spent], [1, 'refused', false], 'the run happened, the round did not');
          assert.match(receipt.verification.tail, /EPERM|EACCES|EROFS/);
          assert.equal(fs.existsSync(design), false);
          fs.unlinkSync(path.join(scratch, 'verify-screen'));
          // The result lives in the host-owned ledger, not in evidenceRoot: nothing a host run is judged on, nothing to quarantine.
          assert.equal(fs.existsSync(path.join(evidence, 'screen-check')), false);
          receipt = await round(at(first, 3), 0, /pass: review clean \(round 1 of 1\) and host verification verified on head; screen check on the host passed on this head \(report .*#comment-screen-passed\); Размер: прогноза нет, факт \d+ строк \(тесты (?:\d+%|нет строк)\), XS; начало .*Z, прошло \d+ мин$/m);
          assert.deepEqual([runs().length, receipt.review.round, receipt.review.spent], [2, 1, true]);
          return;
        }
        let receipt = await round(at(first), 1, waiting);
        assert.deepEqual([receipt.review.outcome, receipt.review.spent, reviewCalls(bin).length], ['refused', false, 0]);
        // Another head's result does not count: a file for another head, or this head's file naming another head.
        const other = 'e'.repeat(40);
        screen(other, 'passed'); await round(at(first, 2), 1, waiting);
        atomicJson(path.join(fs.realpathSync(root), 'consumed/MONO-999-a1/screen-check', `${first}.json`), { head: other, outcome: 'passed', report: 'x' });
        await round(at(first, 3), 1, waiting);
        // A result without the host's binding to this attempt's launch pins (hand-written) does not count either.
        atomicJson(path.join(fs.realpathSync(root), 'consumed/MONO-999-a1/screen-check', `${first}.json`), { head: first, outcome: 'passed', report: 'x' });
        await round(at(first, 5), 1, waiting);
        screen(first, 'mismatches');
        receipt = await round(at(first, 4), 1, /fail: screen check on the host found mismatches with the mockup on this head .*#comment-screen-mismatches\); fix them from the task change and request the new head; no round spent/);
        assert.deepEqual([receipt.review.spent, reviewCalls(bin).length], [false, 0]);
        // The fixed head needs its own screen check before the first round.
        const second = commit('export const second = 2;\n');
        await round(at(second), 1, waiting);
        // MONO-521: the fixed head is checked by items. A transient item without holding ones keeps the round waiting for
        // the continuation; --outcome cannot go around the saved list; the continuation finishes it and the round runs.
        const qaCli = (...args) => spawnSync(process.execPath, ['scripts/orchestrator/qa.mjs', ...args], { env, encoding: 'utf8' });
        const shot = path.join(scratch, 'screen-shot.png'); fs.writeFileSync(shot, 'png');
        write(path.join(scratch, 'screen-items.json'), JSON.stringify({ items: [
          { id: 'A1', source: 'design', kind: 'action', artboard: '01', mode: 'light', expectation: 'Save stores the entry.' },
          { id: 'L1', source: 'design', kind: 'look', artboard: '01', mode: 'light', expectation: 'Artboard 01 in light mode.' }] }));
        assert.equal(qaCli('screen-items', '--pins', pinsFile, '--head', second, '--items', path.join(scratch, 'screen-items.json')).status, 0);
        const findings = (name, items) => { write(path.join(scratch, name), JSON.stringify({ items })); return path.join(scratch, name); };
        let checked = qaCli('screen-check', '--pins', pinsFile, '--head', second, '--report', 'https://linear.app/example/issue/MONO-999/x#comment-screen-1',
          '--findings', findings('f1.json', [{ id: 'A1', outcome: 'passed', evidence: [shot] }, { id: 'L1', outcome: 'transient', reason: 'The stand answered 500.' }]));
        assert.equal(JSON.parse(checked.stdout).outcome, 'continue', checked.stderr);
        await round(at(second, 4), 1, /fail: screen check on the host needs a continuation on this head \(1 items without a result\); no round spent/);
        assert.match(qaCli('screen-check', '--pins', pinsFile, '--head', second, '--outcome', 'passed', '--report', 'x').stderr, /record the check with --findings/);
        checked = qaCli('screen-check', '--pins', pinsFile, '--head', second, '--report', 'https://linear.app/example/issue/MONO-999/x#comment-screen-passed',
          '--findings', findings('f2.json', [{ id: 'L1', outcome: 'remark', actual: 'The title font is smaller.', evidence: [shot] }]));
        assert.deepEqual([JSON.parse(checked.stdout).outcome, JSON.parse(checked.stdout).remarks], ['passed', ['SC-L1']], checked.stderr);
        assert.equal(reviewCalls(bin).length, 0, 'waiting for the continuation ran no reviewer');
        // Waiting refusals never count toward not-reviewed: the first one after them is not yet blocked.
        setReview(bin, { loggedOut: 'claude' });
        receipt = await round(at(second, 2), 1, /fail: not-reviewed: .*no round spent, request this head once more/);
        setReview(bin, { loggedOut: null });
        // The round's line carries the host's result for this head: the worker cannot read evidenceRoot.
        receipt = await round(at(second, 3), 1, /fail: review not-converged \(round 1 of 1\).*; начало .*Z, прошло \d+ мин; screen check on the host passed on this head \(report .*#comment-screen-passed\); Размер: прогноза нет, факт \d+ строк \(тесты (?:\d+%|нет строк)\), XS$/m);
        assert.deepEqual([receipt.review.spent, reviewers(), receipt.screenCheck.head], [true, 1, second]);
        // From the first spent round on no screen check is needed: the fixed head passes on the worker's verification.
        const third = commit('export const third = 3;\n');
        await round(at(third), 0, /pass: review clean \(round 1 of 1\), fixes after it confirmed by the worker's full verification/);
        // A task change after the spent round gets its round without a screen check either.
        const url = 'https://linear.app/example/issue/MONO-999/x#comment-7';
        recordTaskChange(path.dirname(pinsFile), url, `Изменение задачи: ${url}\nRound the result.`);
        setReview(bin, { findings: [], verdict: reviewVerdict({ outcome: 'rejected', closed: true }) });
        await round(at(third, 2), 0, /pass: review clean \(round 2\) and verification verified on head/);
        assert.equal(reviewers(), 2);
        return;
      }
      if (fixture.mode === 'review-fast') {
        // AC1: one round, a fix, then the final head passes on the worker's full verification without a second round.
        const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
        const commit = text => { fs.appendFileSync(path.join(repo, 'input.mjs'), text); git('add', 'input.mjs'); git(...author, 'commit', '-m', text.trim()); return git('rev-parse', 'HEAD'); };
        const at = (tip, n = 1, extra = {}) => ({ ...request, head: tip, collectionId: `preflight-collect:${tip}:${n}`, workerVerification: { head: tip, exitCode: 0 }, ...extra });
        const stored = tip => path.join(evidence, `${tip}.json`);
        const round = async (value, status, line) => {
          await admit(value);
          for (const result of [call({ ...value, collect: true }), call(value)]) { assert.equal(result.status, status, result.stdout + result.stderr); assert.match(result.stdout, line); }
          return JSON.parse(fs.readFileSync(stored(value.head), 'utf8')).receipt;
        };
        setReview(bin, { findings: [reviewFinding('input.mjs', { anchor: 'First leftover', title: 'First leftover' })] });
        const first = commit('export const one = 1;\n');
        let receipt = await round(at(first), 1, /fail: review not-converged \(round 1 of 1\); fix, run the full verification on the final head and request it with workerVerification/);
        assert.deepEqual([receipt.review.spent, receipt.review.limit], [true, 1]);
        const fixed = commit('export const fixed = 1;\n'), calls = reviewCalls(bin).length, spent = /fail: review round spent \(1 of 1 on this task attempt\); fix, run the full verification/;
        for (const workerVerification of [undefined, { head: first, exitCode: 0 }, { head: fixed, exitCode: 1 }]) {
          const refused = call(at(fixed, 1, { workerVerification })); assert.equal(refused.status, 1); assert.match(refused.stdout, spent);
        }
        const malformed = call(at(fixed, 1, { workerVerification: { head: fixed, exitCode: 0, note: 'x' } })); assert.equal(malformed.status, 1); assert.match(malformed.stdout, /workerVerification must be/);
        const verified = at(fixed, 1, { workerVerification: { head: fixed, exitCode: 0 } });
        receipt = await round(verified, 0, /pass: review clean \(round 1 of 1\), fixes after it confirmed by the worker's full verification, and verification verified on head/);
        assert.equal(reviewCalls(bin).length, calls, 'no second round on the fast path');
        assert.deepEqual([receipt.review.spent, receipt.workerVerification, receipt.review.workerVerification], [false, verified.workerVerification, verified.workerVerification]);
        const unbound = call(at(fixed, 1, { workerVerification: undefined })); assert.equal(unbound.status, 1); assert.match(unbound.stdout, /collection request mismatch: admission; expected "the admitted round request for collectionId"/);
        // A task change («Изменение задачи» plus resume) after the spent round: the reviewer gets exactly one round on the
        // new contract, on the same head, reading the fixes since the last reviewed head (none) and the open findings
        // (MONO-502); the next requests pass on the worker's verification again.
        const changeTask = n => { const url = `https://linear.app/example/issue/MONO-999/x#comment-${n}`;
          recordTaskChange(path.dirname(pinsFile), url, `Изменение задачи: ${url}\nRound ${n}: round the result.`); };
        const reviewers = () => reviewCalls(bin).filter(role => role === 'reviewer').length;
        changeTask(1); setReview(bin, { findings: [], verdict: reviewVerdict({ outcome: 'rejected', closed: true }) });
        const stale = call(verified); assert.equal(stale.status, 1); assert.match(stale.stdout, /the task changed after this review round/);
        let before = reviewers();
        receipt = await round(at(fixed, 2), 0, /pass: review clean \(round 2\) and verification verified on head/);
        assert.equal(reviewers() - before, 1, 'the task change gets one review round on the unchanged head');
        assert.deepEqual([receipt.review.spent, receipt.review.round, receipt.review.record.rounds.length, receipt.review.record.rounds.at(-1).scope, receipt.review.record.rounds.at(-1).reviewedFiles],
          [true, 2, 2, 'fixes-and-open-findings', ['input.mjs']], 'MONO-502: the round after a task change stays narrow (the stub reviewer lists input.mjs)');
        assert.equal(receipt.review.contractDigest, digest(`# MONO-999\n\nFixture task contract.\n\n\n## Изменение задачи 1 (https://linear.app/example/issue/MONO-999/x#comment-1)\nИзменение задачи: https://linear.app/example/issue/MONO-999/x#comment-1\nRound 1: round the result.`));
        before = reviewers();
        await round(at(fixed, 3), 0, /pass: review clean \(round 2\)/);
        const afterChange = commit('export const afterChange = 1;\n');
        const frozenAfterClean = call(at(afterChange)); assert.equal(frozenAfterClean.status, 1); assert.match(frozenAfterClean.stdout, /clean head .* is final on this contract/);
        assert.equal(reviewers(), before, 'clean head stays final without another task change or qualifying trigger');
        changeTask(2); before = reviewers();
        setReview(bin, { findings: [reviewFinding('input.mjs', { anchor: 'Fast pass', title: 'Fast pass', weight: 'P1' })] });
        await round(at(afterChange, 2), 0, /pass: review clean-with-successors \(round 3 \(recheck-only\)\).*must-file P1 input\.mjs:1 Fast pass/);
        assert.equal(reviewers() - before, 1, 'round 3 runs recheck-only and moves new findings to Triage without blocking');
        const fresh =() => { for (const name of fs.readdirSync(path.join(evidence, 'history'))) fs.unlinkSync(path.join(evidence, 'history', name)); };
        // MONO-512: the fast path never calls the checker. A P2 the reviewer reports leaves as a successor candidate on
        // the clean head; chasing it on another commit is refused while P1 stands and blocks the round.
        fresh(); setReview(bin, { findings: [reviewFinding('input.mjs', { anchor: 'Minor', title: 'Minor', weight: 'P2' })] });
        const minorHead = commit('export const minor = 1;\n'), checkers = () => reviewCalls(bin).filter(role => role === 'checker').length, checked = checkers();
        await round(at(minorHead), 0, /pass: review clean-with-successors \(round 1 of 1\).*successor candidates: P2 input\.mjs:1 Minor; Размер: прогноза нет, факт \d+ строк \(тесты (?:\d+%|нет строк)\), XS; начало .*Z, прошло \d+ мин$/m);
        const minorFix = commit('export const minorFix = 1;\n');
        const frozenMinor = call(at(minorFix)); assert.equal(frozenMinor.status, 1); assert.match(frozenMinor.stdout, /clean head .* is final on this contract/);
        fresh(); setReview(bin, { findings: [reviewFinding('input.mjs', { anchor: 'Serious', title: 'Serious', weight: 'P1' })] });
        await round(at(commit('export const serious = 1;\n')), 1, /fail: review not-converged \(round 1 of 1\); fix, run the full verification.*1 open: P1 input\.mjs:1 Serious/);
        assert.equal(checkers(), checked, 'no checker on the fast path');
        return;
      }
      if (fixture.mode === 'review-limit') {
        // MONO-1075: hard limit, no exceptions — 2 strict rounds, then 1 recheck-only pass (cannot open new blockers),
        // then merge (remaining/new items go to one Triage issue); round 4 is impossible (0 LLM calls).
        const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
        const commit = text => { fs.appendFileSync(path.join(repo, 'input.mjs'), text); git('add', 'input.mjs'); git(...author, 'commit', '-m', text.trim()); return git('rev-parse', 'HEAD'); };
        const at = (tip, n = 1) => ({ ...request, head: tip, collectionId: `preflight-collect:${tip}:${n}`, workerVerification: { head: tip, exitCode: 0 } });
        const round = async (value, status, line) => {
          await admit(value);
          for (const result of [call({ ...value, collect: true }), call(value)]) { assert.equal(result.status, status, result.stdout + result.stderr); assert.match(result.stdout, line); }
          return JSON.parse(fs.readFileSync(path.join(evidence, `${value.head}.json`), 'utf8')).receipt;
        };
        const reviewers = () => reviewCalls(bin).filter(role => role === 'reviewer').length;
        const dangerous = reviewVerdict({ weight: 'P1', danger: true, dangerCase: 'data', dangerReason: 'Negative values corrupt stored records.' });
        setReview(bin, { findings: [reviewFinding('input.mjs', { anchor: 'Leftover', title: 'Leftover' })], verdict: dangerous });
        let receipt = await round(at(commit('export const one = 1;\n')), 1, /fail: review not-converged \(round 1 of 2\)/);
        // MONO-505: the collection measures the change against the base; a small one is not oversized.
        assert.ok(receipt.size.lines > 0 && receipt.size.files > 0 && receipt.size.taskChanges === 0 && receipt.size.oversized === false, JSON.stringify(receipt.size));
        receipt = await round(at(commit('export const two = 2;\n')), 1, /fail: review not-converged \(round 2 of 2\); fix and request the final recheck-only pass with gate\.mjs preflight.*P1 input\.mjs:1 Leftover/);
        // Round 3 is recheck-only: even with open P1 data finding + brand-new P0 security finding, it converges for merge!
        const newP0 = reviewFinding('input.mjs', { class: 'security', anchor: 'brand-new', title: 'New security finding on recheck', weight: 'P0', danger: true });
        setReview(bin, { findings: [reviewFinding('input.mjs', { anchor: 'Leftover', title: 'Leftover' }), newP0], verdict: dangerous });
        const third = commit('export const three = 3;\n'), calls = reviewers();
        receipt = await round(at(third), 0, /pass: review clean-with-successors \(round 3 \(recheck-only\)\).*must-file P1 input\.mjs:1 Leftover.*must-file P0 input\.mjs:1 New security finding on recheck/);
        assert.equal(receipt.review.outcome, 'clean-with-successors');
        assert.equal(receipt.review.record.round.scope, 'recheck-only');
        assert.equal(reviewers() - calls, 1, 'round 3 runs the single recheck-only pass');
        // Round 4 is impossible: refused with 0 LLM calls.
        const fourth = commit('export const four = 4;\n'), callsBeforeFourth = reviewers();
        const refused = call(at(fourth));
        assert.equal(refused.status, 1);
        assert.match(refused.stdout, /clean head .* is final on this contract/);
        assert.equal(reviewers(), callsBeforeFourth, 'round 4 spends zero LLM calls');
        return;
      }
      let expectedField = null, expectedValue = null, expectedStatus = 2;
      if (fixture.mode === "mismatch") { expectedField = fixture.field; expectedValue = pins[fixture.field]; if (fixture.omit) delete request[fixture.field]; else request[fixture.field] = fixture.value; }
      if (fixture.mode === "pins-digest") { request.pins = { ...binding, digest: "0".repeat(64) }; expectedField = "pins.digest"; expectedValue = binding.digest; }
      if (fixture.mode === "no-pins") { delete request.pins; expectedField = "pins"; expectedValue = binding; }
      if (fixture.mode === "amended") {
        // Pins versions no longer exist: an amended attempt from an older pack is refused, never read as launch pins.
        entry.pinsVersion = 1; register();
        const result = call(request); assert.equal(result.status, 1); assert.match(result.stdout, /pins versions no longer exist; start a new attempt/);
        return;
      }
      if (fixture.mode === "replaced-request") {
        // A worker cannot replace an admitted request under the same collectionId: collection refuses it.
        await admit(request);
        const result = call({ ...request, risk: "tiny", collect: true }); assert.equal(result.status, 1);
        assert.match(result.stdout, /collection request mismatch: admission; expected "the admitted round request for collectionId"/);
        assert.equal(fs.existsSync(receiptFile), false); return;
      }
      if (fixture.mode === "other-head") {
        const envelope = await collect(request); envelope.receipt.collectionId = `preflight-collect:${head}:2`; seal(envelope);
        request.collectionId = `preflight-collect:${head}:3`;
      }
      if (fixture.mode === "collect") { expectedStatus = 0; request.collect = true; }
      if (fixture.mode === "moved") {
        // MONO-1252: the round ended before ~/.mono-agent-workflow became ~/.mono. The worker repeats its saved request.
        await collect(request); expectedStatus = 0;
        const next = path.join(path.dirname(old), ".mono"); fs.renameSync(old, next); fs.symlinkSync(".mono", old);
        const moved = file => file.replace(old, next), a2 = moved(pinsFile).replace("-a1/", "-a2/");
        atomicJson(a2, pins);
        assert.equal(sourceReceipts(moved(evidence), a2, { worktree: pins.worktree, branch: pins.branch, risk: pins.risk, critical: null }).length, 1, "the next attempt counts the rounds from before the move");
        const [saved, ...more] = collectionReceiptFiles(moved(evidence), request.collectionId, { ...request.pins, file: moved(pinsFile) });
        assert.equal(more.length, 0); assert.ok(verifyReceipt(saved, request), "the collector accepts the receipt written before the move");
      }
      if (fixture.mode === "legacy") {
        const envelope = await collect(request); delete envelope.receipt.pins; delete envelope.receipt.idea; seal(envelope);
        expectedStatus = 0;
        if (fixture.unregistered) delete request.pins;
      }
      if (fixture.mode === "receipt-pins") {
        const envelope = await collect(request); envelope.receipt.pins.digest = "0".repeat(64); seal(envelope); expectedStatus = 0;
      }
      if (fixture.mode === "history") {
        const original = await collect(request);
        const historyFile = historyReceiptFile(original.receipt), history = path.dirname(historyFile);
        // A matching copy is a shortcut even if its JSON formatting or key order differs.
        fs.writeFileSync(receiptFile, JSON.stringify({ receipt: Object.fromEntries(Object.entries(original.receipt).reverse()) }));
        assert.equal((await verifyPreflight(request)).receipt.path, fs.realpathSync(receiptFile));

        const findings = { ...original.receipt, review: { ...original.receipt.review, outcome: "findings" } };
        atomicJson(historyFile, { receipt: findings });
        const refused = call(request);
        assert.equal(refused.status, 1, refused.stdout + refused.stderr);
        assert.match(refused.stdout, /review not-converged/);
        atomicJson(historyFile, original);

        // A mismatched copy also cannot replace an accepted history receipt.
        seal({ receipt: findings });
        assert.equal((await verifyPreflight(request)).receipt.path, fs.realpathSync(historyFile));
        fs.unlinkSync(receiptFile);
        assert.equal((await verifyPreflight(request)).receipt.path, fs.realpathSync(historyFile));
        fs.mkdirSync(receiptFile);
        assert.equal((await verifyPreflight(request)).receipt.path, fs.realpathSync(historyFile));
        fs.rmdirSync(receiptFile);
        fs.unlinkSync(historyFile);
        seal(original);
        assert.deepEqual(await verifyPreflight(request, null, true), { publishRequest: request });
        atomicJson(historyFile, original);

        const unrelated = path.join(history, "other-collection.json");
        write(unrelated, "{");
        assert.equal((await verifyPreflight(request)).receipt.path, fs.realpathSync(receiptFile));
        const unreadable = fs.realpathSync(unrelated);
        fs.chmodSync(unrelated, 0);
        try {
          await assert.rejects(verifyPreflight(request), error => error.code === "EACCES" && fs.realpathSync(error.path) === unreadable);
        } finally { fs.chmodSync(unrelated, 0o600); }
        atomicJson(unrelated, original);
        await assert.rejects(verifyPreflight(request), /multiple history receipts for collectionId/);
        fs.unlinkSync(unrelated);

        const envelope = structuredClone(original);
        envelope.receipt.collectionId = `preflight-collect:${head}:2`;
        seal(envelope);
        expectedStatus = 0;
        const peer = { ...envelope.receipt, collectionId: request.collectionId, runId: crypto.randomUUID(),
          pins: { file: path.join(root, "dispatch/MONO-998-a1/pins.json"), digest: "d".repeat(64) } };
        atomicJson(path.join(evidence, "history", `${peer.runId}.json`), { receipt: peer });
      }
      if (fixture.mode === "unregistered-receipt") {
        await collect(request); fs.unlinkSync(registryFile); delete request.pins; expectedField = "pins"; expectedValue = binding;
      }
      if (fixture.mode === "unmatched-no-pins") {
        entry.worktree = path.join(scratch, "another-worktree"); register(); delete request.pins;
        expectedField = "registry"; expectedValue = "one registered attempt for worktree";
      }
      if (fixture.unregistered) fs.unlinkSync(registryFile);
      if(request.collect===true)await admit(request);
      const registryBefore = fs.existsSync(registryFile) ? fs.readFileSync(registryFile) : null, receiptBefore = fs.existsSync(receiptFile) ? fs.readFileSync(receiptFile) : null;
      const result = call(request);
      if (expectedField) { expectedStatus = 1; assert.equal(result.stdout.trim(), `gate preflight: fail: collection request mismatch: ${expectedField}; expected ${canonical(expectedValue)}`); }
      assert.equal(result.status, expectedStatus, result.stdout + result.stderr);
      assert.deepEqual(fs.existsSync(registryFile) ? fs.readFileSync(registryFile) : null, registryBefore, "gate never writes the registry");
      assert.equal(fs.existsSync(path.join(root, "reports/MONO-999-phase-preflight.json")), false);
      if (expectedStatus === 2) {
        assert.deepEqual(result.stdout.trim().split("\n"), [`gate preflight: pending: ${request.collectionId}`, JSON.stringify({ publishRequest: request })]);
        if (receiptBefore) assert.deepEqual(fs.readFileSync(receiptFile), receiptBefore);
        else assert.equal(fs.existsSync(receiptFile), false);
      }
      if (fixture.mode === "collect") {
        const envelope = JSON.parse(fs.readFileSync(receiptFile, "utf8")); assert.deepEqual(envelope.receipt.pins, binding);
        const history = path.join(evidence, "history", `${envelope.receipt.runId}.json`);
        assert.deepEqual(JSON.parse(fs.readFileSync(history)), envelope);
        assert.deepEqual([envelope.receipt.verification, envelope.receipt.workerVerification], [{ ...pins.verification, exitCode: null }, { head, exitCode: 0 }]);
        write(path.join(root, 'reports/collector.log'), 'edited ordinary log');
        const bytes = fs.readFileSync(history), verified = call({ ...request, collect: false }); assert.equal(verified.status, 0, verified.stdout);
        assert.deepEqual(fs.readFileSync(history), bytes, 'signed output survives a fresh gate process and ordinary log edits');
        const tampered = call({ ...request, collect: false, workerVerification: { head, exitCode: 1 } }); assert.equal(tampered.status, 1);
        assert.match(tampered.stdout, /collection request mismatch: admission; expected "the admitted round request for collectionId"/);
        // The cost report reads the round exactly as the gate signed it.
        write(path.join(root, 'logs/MONO-999-mono-deliver-a1.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }) + '\n');
        const cost = spawnSync(process.execPath, ['scripts/wave-cost.mjs', 'MONO-999', '--root', root, '--evidence-root', evidence], { encoding: 'utf8' });
        assert.deepEqual(JSON.parse(cost.stdout.split('\nЦена волны')[0]).autoreview.receipts, { receipts: 1, rounds: 1, not_reviewed: 0, calls: 1, measured_calls: 0 }, cost.stderr);
      }
      if (fixture.mode === "history") assert.deepEqual(fs.readFileSync(receiptFile), receiptBefore, "history verification does not reconcile the mutable head");
    } finally {
      catalog.unregister();
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
}

test("host verification omits orchestrator environment in the real sandbox", async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-host-env-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const repo = path.join(scratch, "repo"), evidence = path.join(scratch, "evidence");
  fs.mkdirSync(repo);
  const probeTemp = fs.mkdtempSync(path.join(scratch, "probe-"));
  if (!usableHostVerificationSandbox(t, repo, probeTemp)) return;

  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "fixture");
  const head = git("rev-parse", "HEAD"), pins = path.join(scratch, "dispatch", "MONO-688-a1", "pins.json");
  fs.mkdirSync(path.dirname(pins), { recursive: true });
  fs.writeFileSync(pins, JSON.stringify({ evidenceRoot: evidence }));

  const processes = path.join(scratch, "review-processes.json");
  const settings = { MONO_HOST_SLOTS: "64", MONO_VERIFY_JOBS: "3" };
  const inherited = {
    MONO_REVIEW_PROCESSES_FILE: processes,
    MONO_HOST_SLOTS_WAIT_FILE: path.join(scratch, "slot-wait.json"),
    MONO_WORKER_JOURNAL_IDENTITY: "{}",
    MONO_HOST_SLOTS_DIR: process.env.MONO_HOST_SLOTS_DIR,
    MONO_WORKFLOW_STATE_ROOT: scratch,
    MONO_SIM_SEATS_DIR: path.join(scratch, "sim-seats"),
    MONO_ORCHESTRATOR_ROOT: scratch,
    MONO_ATTEMPT: "fixture-attempt",
    ...settings,
  };
  const keys = Object.keys(inherited), saved = keys.map(key => [key, process.env[key]]);
  Object.assign(process.env, inherited);
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const command = { command: process.execPath, args: ["-e", `
    const selected = Object.fromEntries(process.argv.slice(1).map(key => [key, process.env[key]]));
    console.log(JSON.stringify(selected));
    if (selected.MONO_REVIEW_PROCESSES_FILE)
      require("node:fs").appendFileSync(selected.MONO_REVIEW_PROCESSES_FILE, "verification wrote here");
  `, ...keys] };

  const original = "collector process record\n";
  for (const [round, existing] of [[1, false], [2, true]]) {
    if (existing) fs.writeFileSync(processes, original);
    const id = `preflight-collect:${head}:${round}`;
    try {
      const result = await runHostVerification(command, repo, head, evidence, id, pins);
      const log = fs.readFileSync(result.log, "utf8");
      assert.equal(result.exitCode, 0, log);
      assert.deepEqual(JSON.parse(log), settings);
      if (existing) assert.equal(fs.readFileSync(processes, "utf8"), original);
      else assert.equal(fs.existsSync(processes), false);
    } finally {
      settleHostRun(evidence, id, pins);
    }
  }
});

test("verify.mjs isolates step environments when the gate passes live state through", t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-verify-env-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const bin = path.join(scratch, "bin");
  fs.mkdirSync(bin);
  // Run the real verification runner with fixture executables in place of its suites.
  const step = `#!/bin/sh
printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "\${MONO_REVIEW_PROCESSES_FILE+x}" "\${MONO_WORKFLOW_STATE_ROOT+x}" "$MONO_HOST_SLOTS_DIR" "$MONO_HOST_SLOTS" "$MONO_VERIFY_JOBS" "$MONO_MODEL_PROFILES_FILE" >> "$TMPDIR/steps"
`;
  for (const cmd of ["node", "git"]) fs.writeFileSync(path.join(bin, cmd), step, { mode: 0o700 });
  const liveSlots = path.join(scratch, "live-slots");
  const liveProfiles = path.join(scratch, "live-model-profiles.json");
  fs.writeFileSync(liveProfiles, JSON.stringify({ active: "personal", previous: null, profiles: { personal: { roles: { qa: { effort: "low" } } } } }));
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    TMPDIR: scratch,
    MONO_REVIEW_PROCESSES_FILE: path.join(scratch, "review-processes.json"),
    MONO_WORKFLOW_STATE_ROOT: path.join(scratch, "live-state"),
    MONO_MODEL_PROFILES_FILE: liveProfiles,
    MONO_HOST_SLOTS_DIR: liveSlots,
    MONO_HOST_SLOTS: "3",
    MONO_VERIFY_JOBS: "1",
  };
  delete env.GITHUB_BASE_REF;
  execFileSync(process.execPath, [fileURLToPath(new URL("./verify.mjs", import.meta.url))], { env });

  const steps = fs.readFileSync(path.join(scratch, "steps"), "utf8").trimEnd().split("\n");
  assert.ok(steps.length > 1, "the runner launched multiple steps");
  for (const row of steps) {
    const [reviewProcesses, workflowState, slots, capacity, jobs, profiles] = row.split("\t");
    assert.deepEqual([reviewProcesses, workflowState, capacity, jobs], ["", "", "3", "1"]);
    assert.equal(path.dirname(slots), scratch);
    assert.notEqual(slots, liveSlots);
    assert.ok(profiles);
    assert.notEqual(profiles, liveProfiles);
    assert.equal(fs.existsSync(profiles), false);
  }
});

async function gitEnvironmentFixture(run) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "gate-git-env-"));
  const saved = { ...process.env };
  try {
    const pack = path.join(scratch, "pack");
    cloneTree(path.dirname(fileURLToPath(import.meta.url)), path.join(pack, "scripts"));
    const gate = path.join(pack, "scripts/gate.mjs");
    // Expose only the copied fixture's private environment seam.
    fs.appendFileSync(gate, "\nexport { safeGitEnv, fetchGitEnv };\n");
    const environments = await import(pathToFileURL(gate));
    process.env.GIT_CONFIG_PARAMETERS = "'http.proxyAuthMethod'='basic' 'credential.helper'='!fixture proxy helper'";
    process.env.GIT_DIR = "/fixture/inherited-git-dir";
    process.env.GIT_ASKPASS = "/fixture/askpass";
    process.env.GIT_CONFIG_GLOBAL = "/fixture/global";
    delete process.env.MONO_WORKER_JOURNAL_IDENTITY;
    await run(environments);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

test("fetchGitEnv preserves sandbox proxy parameters verbatim with the managed-worker hint", () => gitEnvironmentFixture(({ fetchGitEnv }) => {
  process.env.MONO_WORKER_JOURNAL_IDENTITY = "synthetic compatibility hint";
  const env = fetchGitEnv();
  assert.equal(env.GIT_CONFIG_PARAMETERS, process.env.GIT_CONFIG_PARAMETERS);
  assert.equal(env.GIT_DIR, undefined);
  assert.equal(env.GIT_ASKPASS, process.env.GIT_ASKPASS);
  assert.equal(env.GIT_CONFIG_GLOBAL, process.env.GIT_CONFIG_GLOBAL);
  assert.equal(env.GIT_NO_REPLACE_OBJECTS, "1");
}));

test("fetchGitEnv removes inherited proxy parameters without the managed-worker hint", () => gitEnvironmentFixture(({ fetchGitEnv }) => {
  assert.equal(fetchGitEnv().GIT_CONFIG_PARAMETERS, undefined);
}));

test("safeGitEnv removes inherited proxy parameters for non-fetch git even with the hint", () => gitEnvironmentFixture(({ safeGitEnv }) => {
  process.env.MONO_WORKER_JOURNAL_IDENTITY = "synthetic compatibility hint";
  const env = safeGitEnv();
  assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
  assert.equal(env.GIT_DIR, undefined);
  assert.equal(env.GIT_ASKPASS, undefined);
  assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
}));

test('MONO-1085: Ship accepts targeted verification and live PR status without preflight, judgmentFile, Greptile wait, quiet pause, or second checks poll', async t => {
  let reads = 0;
  const oldFail = { __typename: 'CheckRun', name: 'validate', head, status: 'COMPLETED', conclusion: 'FAILURE', completedAt: '2026-12-22T01:00:00Z', checkSuite: { app: { slug: 'github-actions' } } };
  const newPass = { __typename: 'CheckRun', name: 'validate', head, status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-12-22T01:05:00Z', checkSuite: { app: { slug: 'github-actions' } } };
  const greptilePending = { __typename: 'CheckRun', name: 'Greptile Review', head, status: 'IN_PROGRESS', conclusion: null, checkSuite: { app: { slug: 'greptile-apps' } } };
  const liveSnap = () => {
    reads++;
    return {
      ...sample(),
      requiredChecks: ['validate'],
      checks: [oldFail, newPass, greptilePending],
      threads: [{ id: 'T1', isResolved: false, comments: [{ id: 'C1', body: 'Advisory note', author: { login: 'greptile-apps[bot]' } }] }],
      botComments: [{ id: 'B1', body: 'Greptile summary' }],
    };
  };
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1085-ship-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const stateFile = path.join(stateDir, 'ship-state.json');

  // 1. Small fix without preflight, collector receipt, or judgmentFile passes in a single read.
  const passLine = await shipGate({
    repo: 'owner/repo', number: 1085, head, issue: 'MONO-1085', stateFile,
    targetVerification: { head, exitCode: 0, command: 'node --test scripts/gate.test.mjs' },
  }, { readSnapshot: liveSnap });
  assert.equal(reads, 1, 'single snapshot read, no second checks poll or quiet loop');
  assert.match(passLine, /PR owner\/repo#1085 ready on .*target verification: passed/);
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.preflightReceipt, null);
  assert.equal(saved.report.checks.passed, 1);
  assert.equal(saved.report.unresolvedThreads, 1);
  assert.equal(saved.report.botComments, 1);

  // 2. Failed or stale targeted verification refuses immediately.
  await assert.rejects(shipGate({ repo: 'owner/repo', number: 1085, head, targetVerification: { head, exitCode: 1 } }, { readSnapshot: liveSnap }),
    /target verification failed or stale/);
  await assert.rejects(shipGate({ repo: 'owner/repo', number: 1085, head, targetVerification: { head: 'b'.repeat(40), exitCode: 0 } }, { readSnapshot: liveSnap }),
    /target verification failed or stale/);

  // 3. Host branch-protection required check still blocks if missing or red.
  await assert.rejects(shipGate({ repo: 'owner/repo', number: 1085, head }, {
    readSnapshot: () => ({ ...sample(), requiredChecks: ['host-required'], checks: [newPass] }),
  }), /required check host-required absent or pending/);

  // 4. latestChecksForHead preserves colliding apps separately while deduplicating reruns per (name, app).
  const colliding = latestChecksForHead([
    oldFail, newPass,
    { __typename: 'CheckRun', name: 'Greptile Security Review', head, status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'greptile-apps' } } },
    { __typename: 'CheckRun', name: 'Greptile Security Review', head, status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { slug: 'github-actions' } } },
  ], head);
  assert.equal(colliding.length, 3);
  assert.equal(colliding.find(c => c.name === 'validate').conclusion, 'SUCCESS');

  // 5. greptile-ship no longer exports wait timers or per-PR network locks; events still publish at most once.
  const greptile = await import('./greptile-ship.mjs');
  assert.equal(greptile.GREPTILE_WINDOW_MS, undefined);
  assert.equal(greptile.greptileCallWait, undefined);
  assert.equal(greptile.waitingForGreptile, undefined);
  assert.doesNotMatch(fs.readFileSync(new URL('./greptile-ship.mjs', import.meta.url), 'utf8'), /publicationLock/);
  const comments = [];
  let postId = 0;
  const gh = (...args) => {
    if (args.includes('POST')) {
      const c = { id: ++postId, user: { login: 'owner', id: 7 }, body: args.at(-1).slice('body='.length), created_at: new Date().toISOString(), html_url: `https://github.com/o/r/pull/1#issuecomment-${postId}` };
      comments.push(c); return c;
    }
    if (args.includes('--slurp')) return [comments];
    if (args.includes('user')) return { login: 'owner', id: 7 };
    return { state: 'open', draft: false, user: { login: 'owner' }, head: { sha: head } };
  };
  const firstCall = await greptile.publishGreptileCall({ repo: 'o/r', number: 1, head, reason: 'Manual review' }, { json: gh });
  assert.equal(firstCall.posted, true);
  const secondCall = await greptile.publishGreptileCall({ repo: 'o/r', number: 1, head, reason: 'Manual review' }, { json: gh });
  assert.equal(secondCall.posted, false);
  assert.equal(comments.length, 1);
});

test('ship-bot-policy: project configuration accepts no bots and requires unique check names', async () => {
  const { shipBotChecks } = await import('./runtime.mjs');
  assert.deepEqual(shipBotChecks(), ['Greptile Review']);
  assert.deepEqual(shipBotChecks({ orchestration: { ship: { botChecks: ['Custom Review'] } } }), ['Custom Review']);
  assert.deepEqual(shipBotChecks({ orchestration: { ship: { botChecks: [] } } }), []);
  for (const botChecks of [null, 'Greptile Review', [' '], ['Bot', 'Bot'], [' Bot']])
    assert.throws(() => shipBotChecks({ orchestration: { ship: { botChecks } } }), /botChecks/);
});

test('review bot identities exclude CI apps and ordinary users', async () => {
  const { isReviewBot } = await import('./gate.mjs');
  for (const login of ['github-actions[bot]', 'vercel[bot]', 'codecov[bot]', 'buildkite[bot]', 'owner', 'greptile-fan']) {
    assert.equal(isReviewBot({ login, type: login.endsWith('[bot]') ? 'Bot' : 'User' }), false, login);
  }
  assert.equal(isReviewBot({ login: 'greptile-apps[bot]' }), true);
  const status = { __typename: 'StatusContext', context: 'Custom Review', head, state: 'PENDING', creator: { __typename: 'Bot', login: 'custom-review' } };
  assert.equal(isReviewBot({ login: 'custom-review[bot]' }, ['Custom Review'], [status]), true);
  assert.equal(isReviewBot({ login: 'owner' }, ['Custom Review'], [{ ...status, creator: { __typename: 'User', login: 'owner' } }]), false);
});

test('Greptile Apps security checks are bot checks even when their name is outside the configured list', async () => {
  const { isBotCheck } = await import('./gate.mjs');
  const samples = JSON.parse(fs.readFileSync(new URL('./fixtures/greptile-check-runs.json', import.meta.url)));
  for (const { check } of Object.values(samples)) {
    const review = { __typename: 'CheckRun', name: check.name, checkSuite: { app: check.app } };
    assert.ok(isBotCheck(review.name, { checks: [review] }, { botChecks: [] }));
  }
  const name = 'Greptile Security Review';
  const security = { __typename: 'CheckRun', name, checkSuite: { app: samples.mono.check.app } };
  assert.ok(isBotCheck(name, { checks: [security] }, { botChecks: [] }));
  assert.equal(isBotCheck(name, { checks: [{ ...security, checkSuite: { app: { slug: 'github-actions' } } }] }, { botChecks: [] }), false);
  const actions = { ...security, checkSuite: { app: { slug: 'github-actions' } } };
  const colliding = { checks: [security, actions] };
  assert.equal(isBotCheck(security, colliding, { botChecks: [] }), true);
  assert.equal(isBotCheck(actions, colliding, { botChecks: [] }), false);
});

test('MONO-623/MONO-1075: hard cap at round 3 sends all remaining findings to successors with no dangerous-findings exception', () => {
  const findings = [reviewed({ weight: 'P1', danger: null, outOfContract: true }), reviewed({ key: 'k2', riskRaised: true, dangerCase: 'readiness' })];
  const record = { outcome: 'not-converged', findings };
  assert.equal(roundOutcome(record, 1, true).outcome, 'not-converged');
  assert.equal(roundOutcome(record, 2, true).outcome, 'clean-with-successors');
  assert.equal(roundOutcome({ outcome: 'not-converged', findings: [...findings, reviewed({ key: 'k3', weight: 'P1' })] }, 2, true).outcome, 'not-converged');
  const decision = roundOutcome(record, 3, true);
  assert.equal(decision.outcome, 'clean-with-successors');
  assert.deepEqual(decision.successors.map(item => item.key), ['k1', 'k2']);
  for (const dangerCase of ['data', 'security', 'gate-bypass']) {
    for (const origin of ['introduced', 'pre-existing']) {
      const open = [...findings, reviewed({ key: 'k3', weight: 'P1', danger: true, dangerCase, origin })];
      assert.equal(roundOutcome({ ...record, findings: open }, 3, true).outcome, 'clean-with-successors');
    }
  }
});

test('MONO-780: a disposition or resolved thread alone cannot clear an urgent Greptile remark', () => {
  const user = { login: 'greptile-apps[bot]' }, body = 'P1: data loss', id = 'P1-review';
  const comment = { user, id, body, updatedAt: '2026-12-11T00:00:00Z' };
  const snapshot = { ...sample(), botComments: [comment] }, policy = { shipBotMode: 'on-demand' };
  const decision = outcome => ({ ...judgment(), botRemarks: [{ id, commentDigest: botRemarkDigest(comment), outcome, evidence: 'details' }] });
  assert.throws(() => evaluateShip(snapshot, decision('deferred'), policy, () => true), /urgent Greptile/);
  assert.throws(() => evaluateShip(snapshot, decision('fixed'), policy, () => false), /urgent Greptile/);
  assert.doesNotThrow(() => evaluateShip(snapshot, decision('fixed'), policy, key => key === id));
  const thread = { id, isResolved: true, comments: [{ body: 'P2', author: user }, { body, author: user }, { body: '<!-- mono:ship --> fixed', id: 'reply', publishedAt: comment.updatedAt }] };
  assert.throws(() => evaluateShip({ ...sample(), threads: [thread] },
    { ...judgment(), closures: [{ threadId: id, replyId: 'reply' }] }, policy, () => false), /urgent Greptile thread/);
});

test('MONO-791: the accepted comment ID wins over an edited head without hiding another call', async () => {
  const { greptilePublications } = await import('./greptile-ship.mjs');
  const at = Date.parse('2026-12-14T00:00:00Z');
  const accepted = { head, at, commentId: 17, scope: 'c'.repeat(64) };
  const next = 'b'.repeat(40);
  const edited = { id: 17, created_at: new Date(at).toISOString(), body: `<!-- mono:ship -->\n@greptileai review ${next}` };
  const other = { ...edited, id: 18, created_at: new Date(at + 1000).toISOString() };
  const publications = greptilePublications([edited, other], 'worker', null, true, [accepted]);
  assert.deepEqual(publications.calls, [accepted, { head: next, at: at + 1000, commentId: 18 }]);
});

test("Mono review accepts only the validate workflow for this head and unchanged validation files", async t => {
  const { reviewCI } = await import("./gate.mjs");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "mono-review-ci-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  const commit = () => {
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  const files = [".github/workflows/validate.yml", "scripts/verify.mjs", "scripts/ci-wait-parts.mjs",
    "scripts/host-verification-sandbox.mjs", "scripts/host-verification-sandbox.test.mjs"];
  for (const name of files) {
    const file = path.join(repo, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "trusted");
  }
  const base = commit();
  fs.writeFileSync(path.join(repo, "change"), "change");
  const tip = commit();
  const pins = { shipRepo: "darkdepot/mono", branch: "mono/proof", verification: { command: "node", args: ["scripts/verify.mjs"] }, release: false, base };
  const run = { id: 123, head_sha: tip, head_repository: { full_name: pins.shipRepo }, head_branch: pins.branch, event: "pull_request",
    path: files[0], status: "completed", conclusion: "success", pull_requests: [{ head: { sha: tip }, base: { ref: "main" } }] };
  const check = (change, opts = {}, sha = tip) => reviewCI(pins, repo, sha, base,
    { platform: "darwin", sleep: async () => {}, read: () => ({ workflow_runs: [{ ...run, ...change }] }), ...opts });
  assert.deepEqual(await check({}), { id: 123, head: tip, base, conclusion: "success" });
  for (const other of [{ head_sha: base }, { head_branch: "other" }, { event: "push" }, { path: "other" }, { pull_requests: [] },
    { head_repository: { full_name: "fork/mono" } }]) assert.equal(await check(other), null);
  for (const conclusion of ["failure", "skipped", "cancelled"]) assert.match((await check({ conclusion })).refusal, /validate run/);
  assert.match((await check({ status: "in_progress" })).refusal, /pending/);
  assert.equal(await check({}, { platform: "linux" }), null);
  pins.release = true;
  assert.equal(await check({}), null);
  pins.release = false;
  for (const name of files) {
    fs.writeFileSync(path.join(repo, name), "changed");
    assert.equal(await check({}, { read: () => assert.fail("unexpected CI query") }, commit()), null);
    fs.writeFileSync(path.join(repo, name), "trusted");
  }
  const abort = new AbortController();
  let polls = 0, settled = false;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    setTimeout(() => abort.abort(), 30);
    const pending = reviewCI(pins, repo, tip, base, { platform: "darwin", signal: abort.signal,
      read: () => { polls++; return { workflow_runs: [{ ...run, status: "in_progress" }] }; } });
    pending.then(() => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(30);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, true, "abort stops CI polling without waiting for the 15s sleep");
    assert.equal(await pending, null);
    assert.equal(polls, 1);
  } finally {
    t.mock.timers.reset();
  }

  // Regression: gh exiting 0 with non-JSON (HTML proxy/gateway page) must reject inside the promise and return null.
  const htmlBin = path.join(repo, ".tmp-html-gh");
  fs.mkdirSync(htmlBin, { recursive: true });
  fs.writeFileSync(path.join(htmlBin, "gh"), `#!/bin/sh\nprintf '<html>502 Bad Gateway</html>\\n'\nexit 0\n`, { mode: 0o700 });
  const prevPath = process.env.PATH;
  process.env.PATH = `${htmlBin}:${prevPath}`;
  try {
    assert.equal(await reviewCI(pins, repo, tip, base, { platform: "darwin", sleep: async () => {} }), null);
  } finally {
    process.env.PATH = prevPath;
    fs.rmSync(htmlBin, { recursive: true, force: true });
  }
});

test("Mono review runs CI wait, focused macOS tests and model review concurrently and fails closed", async t => {
  if (process.platform !== "darwin") { t.skip("macOS CI+host parallel path"); return; }
  const { resolveModelRoutes } = await import("./runtime.mjs");
  const { admitRound, inFlight, readLedger, recordResult } = await import("./review-rounds.mjs");
  const { sha256File } = await import("./orchestrator/command-state.mjs");
  const { preflightGate } = await import("./gate.mjs");
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-parallel-round-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const repo = path.join(scratch, "repo"), root = path.join(scratch, "control"), evidence = path.join(scratch, "evidence"), bin = path.join(scratch, "bin");
  fs.mkdirSync(repo); fs.mkdirSync(bin);
  if (!usableHostVerificationSandbox(t, repo, fs.mkdtempSync(path.join(scratch, "probe-")))) return;
  const write = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = msg => { git("add", "."); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", msg); return git("rev-parse", "HEAD"); };
  git("init", "-qb", "main");
  const validationFiles = [".github/workflows/validate.yml", "scripts/verify.mjs", "scripts/ci-wait-parts.mjs",
    "scripts/host-verification-sandbox.mjs", "scripts/host-verification-sandbox.test.mjs"];
  for (const name of validationFiles) write(path.join(repo, name), name === "scripts/verify.mjs"
    ? 'console.log("FULL_VERIFY_RAN");\n' : "trusted\n");
  write(path.join(repo, "scripts/delivery-runtime.test.mjs"), 'import test from "node:test"; test("watcher shares configured clocks", () => {});\n');
  write(path.join(repo, "scripts/skills-process.test.mjs"), 'import test from "node:test"; test("cleanup after parent exit", () => {}); test("MONO-585: recipe leaves", () => {});\n');
  write(path.join(repo, "scripts/qa-gpt-launch.test.mjs"), 'import test from "node:test"; test("MONO-666", () => {});\n');
  write(path.join(repo, "app.mjs"), "export const v = 0;\n");
  const base = commit("base");
  git("switch", "-qc", "mono/parallel");
  const pack = fixturePack();
  const modelRoutes = resolveModelRoutes(repo, base, "worker-default", { packRoot: pack, skillsRoot: pack });
  installReviewClis(bin, { packRoot: pack, model: modelRoutes.roles["code-review"].model });
  const traceFile = path.join(scratch, "trace.json"), ghModeFile = path.join(scratch, "gh-mode.json"), reviewReadyFile = path.join(scratch, "review-started");
  // Wrap the installed reviewer CLI to record start/end timestamps and signal the CI overlap barrier.
  const reviewExe = modelRoutes.roles["code-review"].engine === "codex" ? "codex" : "claude";
  const realReview = path.join(bin, `${reviewExe}.real`);
  fs.renameSync(path.join(bin, reviewExe), realReview);
  write(path.join(bin, reviewExe), `#!${process.execPath}
const fs = require('node:fs'), { spawnSync } = require('node:child_process');
const isReview = process.argv.includes('exec') || process.argv.includes('-p');
const start = Date.now();
if (isReview) fs.writeFileSync(${JSON.stringify(reviewReadyFile)}, String(start));
const r = spawnSync(${JSON.stringify(realReview)}, process.argv.slice(2), { stdio: 'inherit' });
if (isReview) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
const end = Date.now();
if (isReview) fs.appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ who: 'review', start, end }) + '\\n');
process.exit(r.status ?? 1);
`);
  fs.chmodSync(path.join(bin, reviewExe), 0o700);
  write(path.join(bin, "gh"), `#!${process.execPath}
const fs = require('node:fs');
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(ghModeFile)}, 'utf8'));
const start = Date.now();
let sawReview = false;
if (cfg.waitForReview) {
  // Stay below the pack's 120 s limit on one gh call.
  const deadline = Date.now() + 100_000;
  while (Date.now() < deadline && !fs.existsSync(${JSON.stringify(reviewReadyFile)}))
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  sawReview = fs.existsSync(${JSON.stringify(reviewReadyFile)});
  if (sawReview) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
}
let macTimeout = null;
if (cfg.waitForMacSettle) {
  // CI stays in progress until the Mac tests settle: the pack polls again, so its limit on one gh call does not matter.
  const { logFile, markerFile, taskChangesFile, changes, startedAt, waitSec } = cfg.waitForMacSettle;
  if (!fs.existsSync(logFile) || fs.existsSync(markerFile)) {
    if (Date.now() - startedAt < waitSec * 1000) cfg.mode = 'pending';
    else macTimeout = 'тесты Mac не закончились за ' + waitSec + ' секунд';
  } else if (!fs.existsSync(taskChangesFile)) fs.writeFileSync(taskChangesFile, JSON.stringify(changes, null, 2));
}
const end = Date.now();
fs.appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ who: 'ci', start, end, sawReview }) + '\\n');
if (cfg.mode === 'missing') process.exit(1);
if (cfg.mode === 'html') { console.log('<html>502 Bad Gateway</html>'); process.exit(0); }
const run = { id: cfg.runId ?? 777, head_sha: cfg.head, head_repository: { full_name: 'darkdepot/mono' }, head_branch: 'mono/parallel',
  event: 'pull_request', path: '.github/workflows/validate.yml',
  status: cfg.mode === 'pending' ? 'in_progress' : 'completed',
  conclusion: macTimeout ?? (cfg.mode === 'red' ? 'failure' : cfg.mode === 'pending' ? null : 'success'),
  pull_requests: [{ head: { sha: cfg.head }, base: { ref: 'main' } }] };
console.log(JSON.stringify({ workflow_runs: [run] }));
`);
  fs.chmodSync(path.join(bin, "gh"), 0o700);
  const savedEnv = { PATH: process.env.PATH, MONO_HOST_SLOTS_DIR: process.env.MONO_HOST_SLOTS_DIR,
    MONO_CLAUDE_LOGIN_CHECK: process.env.MONO_CLAUDE_LOGIN_CHECK, MONO_LOGIN_PROBE_BIN: process.env.MONO_LOGIN_PROBE_BIN };
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.MONO_HOST_SLOTS_DIR = path.join(scratch, "slots");
  process.env.MONO_CLAUDE_LOGIN_CHECK = "off";
  process.env.MONO_LOGIN_PROBE_BIN = path.join(process.cwd(), "scripts/test-fixtures/fake-login-probe.mjs");
  t.after(() => { for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  const pinsDir = path.join(root, "dispatch/MONO-999-a1"), pinsFile = path.join(pinsDir, "pins.json");
  write(path.join(pinsDir, "snapshot/issue-MONO-999.md"), "# MONO-999\nKeep app.mjs clean.\n");
  const pins = { product: "mono", root, issue: "MONO-999", attempt: 1, worktree: repo, branch: "mono/parallel", base,
    packRoot: pack, skillsRoot: pack, packVersion: "fixture", sourceCommit: base, surfaceRevision: 4,
    evidenceRoot: evidence, workerWritableRoots: [repo], verification: { command: "node", args: ["scripts/verify.mjs"] },
    baseRef: "main", risk: "standard", critical: null, modelRoutes, shipRepo: "darkdepot/mono", shipBotChecks: [],
    release: false, hostVerification: true };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(root, "workers.json"), { "MONO-999": { issue: "MONO-999", attempt: 1, stage: "mono-deliver",
    worktree: repo, packVersion: "fixture", sourceCommit: base, surfaceRevision: 4, pins: binding, pinsVersion: 0 } });
  const makeReq = (tip, n) => ({ ...pins, pins: binding, head: tip, collect: false, collectionId: `preflight-collect:${tip}:${n}` });
  const admit = async req => {
    for (const open of inFlight(readLedger(root, "MONO-999", 1))) recordResult(root, "MONO-999", 1, open.admission, { status: "done" });
    await admitRound(root, "MONO-999", 1, req);
  };

  // 1. Red CI fails closed even when review runs concurrently: refuses without spending a round or recording hostArgs.
  write(path.join(repo, "app.mjs"), "export const v = 1;\n");
  const head1 = commit("v1");
  atomicJson(ghModeFile, { mode: "red", head: head1, runId: 778, ciDelayMs: 50, reviewDelayMs: 0 });
  const req1 = makeReq(head1, 1);
  await admit(req1);
  await assert.rejects(preflightGate({ ...req1, collect: true }), /validate run 778.*failure/);
  const r1 = JSON.parse(fs.readFileSync(path.join(evidence, `${head1}.json`), "utf8")).receipt;
  assert.equal(r1.review.outcome, "refused");
  assert.equal(r1.review.spent, false);
  assert.match(r1.verification.busy, /validate run 778/);
  assert.equal(r1.verification.hostArgs, undefined);

  // 2. Red Mac test fails closed, aborts pending CI polling promptly, and spends no round.
  fs.rmSync(traceFile, { force: true });
  write(path.join(repo, "scripts/qa-gpt-launch.test.mjs"), 'import test from "node:test"; test("MONO-666", () => { throw new Error("mac boom"); });\n');
  const head2 = commit("break mac");
  atomicJson(ghModeFile, { mode: "pending", head: head2, runId: 779, ciDelayMs: 0, reviewDelayMs: 0 });
  const req2 = makeReq(head2, 1);
  await admit(req2);
  await assert.rejects(preflightGate({ ...req2, collect: true }), /verification failed on this head on the host \(exit 1\)/);
  const ciPolls = () => fs.readFileSync(traceFile, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(e => e.who === "ci").length;
  const redMacCiPolls = ciPolls();
  await new Promise(resolve => setTimeout(resolve, CI_EVENT_FAST_POLL_MS + 1_000));
  assert.equal(ciPolls(), redMacCiPolls, "failed Mac test stops CI polling");
  const r2 = JSON.parse(fs.readFileSync(path.join(evidence, `${head2}.json`), "utf8")).receipt;
  assert.equal(r2.review.outcome, "refused");
  assert.equal(r2.review.spent, false);
  assert.equal(r2.verification.exitCode, 1);
  assert.equal(r2.verification.ci, undefined);

  // 3. Happy path: CI wait, focused Mac tests, and model review overlap concurrently (CI sees reviewer start while still alive).
  fs.rmSync(traceFile, { force: true });
  fs.rmSync(reviewReadyFile, { force: true });
  write(path.join(repo, "scripts/qa-gpt-launch.test.mjs"), 'import test from "node:test"; test("MONO-666", () => {});\n');
  const head3 = commit("fix mac");
  atomicJson(ghModeFile, { mode: "pass", head: head3, runId: 777, waitForReview: true });
  const req3 = makeReq(head3, 1);
  await admit(req3);
  const t0 = Date.now();
  const passLine = await preflightGate({ ...req3, collect: true });
  const wallMs = Date.now() - t0;
  assert.match(passLine, /review clean \(round 1 of 1\) and CI and macOS verification verified on head/);
  const events = fs.readFileSync(traceFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const ciEv = events.find(e => e.who === "ci"), revEv = events.find(e => e.who === "review");
  assert.ok(ciEv && revEv, "both CI poll and reviewer ran");
  assert.equal(ciEv.sawReview, true, "CI poll did not see the concurrent reviewer start within 100 s");
  assert.ok(Math.max(ciEv.start, revEv.start) < Math.min(ciEv.end, revEv.end),
    `CI (${ciEv.start}-${ciEv.end}) and review (${revEv.start}-${revEv.end}) must overlap`);
  const r3 = JSON.parse(fs.readFileSync(path.join(evidence, `${head3}.json`), "utf8")).receipt;
  assert.deepEqual(r3.verification.ci, { id: 777, head: head3, base, conclusion: "success" });
  assert.deepEqual(r3.verification.hostArgs, MAC_TESTS);
  assert.equal(r3.verification.exitCode, 0);
  assert.equal(r3.consistency.passed, true);
  assert.equal(r3.review.spent, true);
  const macEnd = fs.statSync(r3.verification.log).mtimeMs;
  const macStart = macEnd - r3.verification.durationMs;
  assert.ok(macStart < Math.max(ciEv.end, revEv.end),
    `Mac tests (${macStart}-${macEnd}) must start before CI (${ciEv.end}) and review (${revEv.end}) finish`);

  // 4. Unprompted post-clean commit is frozen; a qualifying owner remark enters CI wait, and missing CI falls back to full verification (scripts/verify.mjs), with no ci/hostArgs on receipt.
  write(path.join(repo, "app.mjs"), "export const v = 4;\n");
  const head4 = commit("v4");
  atomicJson(ghModeFile, { mode: "missing", head: head4, ciDelayMs: 0, reviewDelayMs: 0 });
  const req4Frozen = makeReq(head4, 1);
  await admit(req4Frozen);
  await assert.rejects(preflightGate({ ...req4Frozen, collect: true }), /clean head .* is final on this contract/);
  const req4 = { ...makeReq(head4, 2), prRemarks: [{ id: "owner:v4", source: "owner", file: "app.mjs", line: 1, title: "Owner follow-up v4", body: "Adjust v4", urgent: false, head: head3 }] };
  await admit(req4);
  const fallbackLine = await preflightGate({ ...req4, collect: true });
  assert.match(fallbackLine, /review clean \(round 2\) and host verification verified on head/);
  const r4 = JSON.parse(fs.readFileSync(path.join(evidence, `${head4}.json`), "utf8")).receipt;
  assert.equal(r4.verification.host, true);
  assert.equal(r4.verification.exitCode, 0);
  assert.equal(r4.verification.ci, undefined);
  assert.equal(r4.verification.hostArgs, undefined);
  assert.match(fs.readFileSync(r4.verification.log, "utf8"), /FULL_VERIFY_RAN/);

  // 5. Regression: gh exiting 0 with HTML does not crash JSON.parse outside Promise; falls back cleanly to full verification.
  write(path.join(repo, "app.mjs"), "export const v = 5;\n");
  const head5 = commit("v5");
  atomicJson(ghModeFile, { mode: "html", head: head5 });
  const req5 = { ...makeReq(head5, 1), prRemarks: [{ id: "owner:v5", source: "owner", file: "app.mjs", line: 1, title: "Owner follow-up v5", body: "Adjust v5", urgent: false, head: head4 }] };
  await admit(req5);
  const htmlFallbackLine = await preflightGate({ ...req5, collect: true });
  assert.match(htmlFallbackLine, /review clean \(round 3 \(recheck-only\)\) and host verification verified on head/);
  const r5 = JSON.parse(fs.readFileSync(path.join(evidence, `${head5}.json`), "utf8")).receipt;
  assert.equal(r5.verification.host, true);
  assert.equal(r5.verification.exitCode, 0);
  assert.equal(r5.verification.ci, undefined);
  assert.equal(r5.verification.hostArgs, undefined);
  assert.match(fs.readFileSync(r5.verification.log, "utf8"), /FULL_VERIFY_RAN/);

  // 6. Regression: a task change arriving after Mac tests settle while CI is still running invalidates the old contract;
  // gate must re-review on the new contract so the written receipt is bound to the current contract and passes collect:false.
  // Reset history for a fresh attempt budget after rounds 1-3 above reached MONO-1075's 3-round hard limit.
  fs.rmSync(path.join(evidence, "history"), { recursive: true, force: true });
  fs.mkdirSync(path.join(evidence, "history"), { recursive: true });
  write(path.join(repo, "app.mjs"), "export const v = 6;\n");
  const head6 = commit("v6");
  const id6 = `preflight-collect:${head6}:1`;
  const marker6 = hostRunMarker(evidence, id6), log6 = marker6.replace(/\.running$/, ".log");
  const taskChangeUrl = "https://linear.app/example/issue/MONO-999/x#comment-late-ci";
  const taskChangeText = `Изменение задачи: ${taskChangeUrl}\nKeep app.mjs strictly scoped.`;
  atomicJson(ghModeFile, { mode: "pass", head: head6, runId: 780, waitForMacSettle: {
    startedAt: Date.now(), waitSec: 600,
    logFile: log6, markerFile: marker6, taskChangesFile: path.join(pinsDir, "task-changes.json"),
    changes: [{ number: 1, url: taskChangeUrl, text: taskChangeText, recordedAt: new Date().toISOString() }],
  } });
  const req6 = makeReq(head6, 1);
  await admit(req6);
  const changedLine = await preflightGate({ ...req6, collect: true });
  assert.match(changedLine, /review clean \(round 1 of 1\) and CI and macOS verification verified on head/);
  const r6 = JSON.parse(fs.readFileSync(path.join(evidence, `${head6}.json`), "utf8")).receipt;
  assert.equal(r6.review.spent, true);
  assert.equal(r6.review.taskChanges?.length, 1);
  assert.equal(r6.review.taskChanges[0].url, taskChangeUrl);
  // Confirming collect:false must accept the receipt because it was bound to the contract current at write time.
  const confirmed = await preflightGate({ ...req6, collect: false });
  assert.match(confirmed, /review clean \(round 1 of 1\) and CI and macOS verification verified on head/);
});

test("preflight refuses before writing a passing receipt when a task change arrives mid-review", async t => {
  const { resolveModelRoutes } = await import("./runtime.mjs");
  const { admitRound } = await import("./review-rounds.mjs");
  const { sha256File } = await import("./orchestrator/command-state.mjs");
  const { preflightGate } = await import("./gate.mjs");
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-mid-review-change-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const repo = path.join(scratch, "repo"), root = path.join(scratch, "control"), evidence = path.join(scratch, "evidence"), bin = path.join(scratch, "bin");
  fs.mkdirSync(repo); fs.mkdirSync(bin);
  const write = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = msg => { git("add", "."); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", msg); return git("rev-parse", "HEAD"); };
  git("init", "-qb", "main");
  write(path.join(repo, "app.mjs"), "export const v = 0;\n");
  const base = commit("base");
  git("switch", "-qc", "mono/mid-change");
  write(path.join(repo, "app.mjs"), "export const v = 1;\n");
  const tip = commit("v1");
  const pack = fixturePack();
  const modelRoutes = resolveModelRoutes(repo, base, "worker-default", { packRoot: pack, skillsRoot: pack });
  installReviewClis(bin, { packRoot: pack, model: modelRoutes.roles["code-review"].model });
  const pinsDir = path.join(root, "dispatch/MONO-999-a1"), pinsFile = path.join(pinsDir, "pins.json");
  const taskChangesPath = path.join(pinsDir, "task-changes.json");
  const reviewExe = modelRoutes.roles["code-review"].engine === "codex" ? "codex" : "claude";
  const realReview = path.join(bin, `${reviewExe}.real`);
  fs.renameSync(path.join(bin, reviewExe), realReview);
  write(path.join(bin, reviewExe), `#!${process.execPath}
const fs = require('node:fs'), { spawnSync } = require('node:child_process');
if ((process.argv.includes('exec') || process.argv.includes('-p')) && !fs.existsSync(${JSON.stringify(taskChangesPath)})) {
  fs.writeFileSync(${JSON.stringify(taskChangesPath)}, JSON.stringify([{
    number: 1, url: 'https://linear.app/example/issue/MONO-999/x#comment-mid',
    text: 'Изменение задачи: https://linear.app/example/issue/MONO-999/x#comment-mid\\nNarrow scope.',
    recordedAt: new Date().toISOString(),
  }], null, 2));
}
const r = spawnSync(${JSON.stringify(realReview)}, process.argv.slice(2), { stdio: 'inherit' });
process.exit(r.status ?? 1);
`);
  fs.chmodSync(path.join(bin, reviewExe), 0o700);
  const savedEnv = { PATH: process.env.PATH, MONO_HOST_SLOTS_DIR: process.env.MONO_HOST_SLOTS_DIR,
    MONO_CLAUDE_LOGIN_CHECK: process.env.MONO_CLAUDE_LOGIN_CHECK, MONO_LOGIN_PROBE_BIN: process.env.MONO_LOGIN_PROBE_BIN };
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.MONO_HOST_SLOTS_DIR = path.join(scratch, "slots");
  process.env.MONO_CLAUDE_LOGIN_CHECK = "off";
  process.env.MONO_LOGIN_PROBE_BIN = path.join(process.cwd(), "scripts/test-fixtures/fake-login-probe.mjs");
  t.after(() => { for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  write(path.join(pinsDir, "snapshot/issue-MONO-999.md"), "# MONO-999\nKeep app.mjs clean.\n");
  const pins = { product: "mono", root, issue: "MONO-999", attempt: 1, worktree: repo, branch: "mono/mid-change", base,
    packRoot: pack, skillsRoot: pack, packVersion: "fixture", sourceCommit: base, surfaceRevision: 4,
    evidenceRoot: evidence, workerWritableRoots: [repo], verification: { command: process.execPath, args: ["-e", "process.exit(0)"] },
    baseRef: "main", risk: "standard", critical: null, modelRoutes, shipRepo: "darkdepot/mono", shipBotChecks: [],
    release: false, hostVerification: false };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(root, "workers.json"), { "MONO-999": { issue: "MONO-999", attempt: 1, stage: "mono-deliver",
    worktree: repo, packVersion: "fixture", sourceCommit: base, surfaceRevision: 4, pins: binding, pinsVersion: 0 } });
  const req = { ...pins, pins: binding, head: tip, collect: false, collectionId: `preflight-collect:${tip}:1`, workerVerification: { head: tip, exitCode: 0 } };
  await admitRound(root, "MONO-999", 1, req);
  await assert.rejects(preflightGate({ ...req, collect: true }), /the task changed after this review round/);
  const receipt = JSON.parse(fs.readFileSync(path.join(evidence, `${tip}.json`), "utf8")).receipt;
  assert.equal(receipt.review.outcome, "refused");
  assert.equal(receipt.review.spent, false);
  await assert.rejects(preflightGate({ ...req, collect: false }), /the task changed after this review round/);
});

test("a Mono release reuses only a settled full pass for the same attempt, head and base", async t => {
  const { releasePass } = await import("./gate.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-release-pass-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pins = { file: path.join(root, "dispatch/MONO-1-a1/pins.json"), digest: "a".repeat(64) };
  const base = "b".repeat(40), collectionId = `preflight-collect:${head}:1`;
  const verification = { host: true, head, exitCode: 0 };
  const receipt = { producer: REVIEW_PRODUCER, pins, head, base, collectionId, verification, consistency: { passed: true, error: null } };
  fs.mkdirSync(path.join(root, "history"));
  const save = change => fs.writeFileSync(path.join(root, "history/receipt.json"), JSON.stringify({ receipt: { ...receipt, ...change } }));
  for (const change of [{ pins: { ...pins, digest: "old" } }, { head: base }, { base: head }, { consistency: { passed: false } },
    { verification: { ...verification, exitCode: 1 } }, { verification: { ...verification, ci: { head }, hostArgs: MAC_TESTS } }]) {
    save(change);
    assert.equal(releasePass(root, pins, head, base), undefined);
  }
  save({});
  assert.deepEqual(releasePass(root, pins, head, base), receipt);
  fs.mkdirSync(path.join(root, "verification"));
  fs.writeFileSync(hostRunMarker(root, collectionId), JSON.stringify({ collectionId, pinsFile: pins.file }));
  assert.equal(releasePass(root, pins, head, base), undefined);
});

test("every macOS test the release check requires still exists in the selected files", () => {
  const titles = MAC_TESTS.filter(arg => arg.endsWith(".test.mjs")).flatMap(file =>
    [...fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8").matchAll(/^\s*test\((["'`])(.+?)\1/gm)].map(match => match[2]));
  const names = MAC_TESTS.find(arg => arg.startsWith("--test-name-pattern=")).match(/\^\((.+)\)$/)[1].split("|");
  assert.deepEqual(names.filter(name => !titles.some(title => title.startsWith(name))), []);
  const sources = RELEASE_MAC_RUNS.flat().filter(arg => arg.endsWith(".test.mjs")).map(file => fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
  const releaseTitles = sources.flatMap(macOnlyTitles);
  assert.deepEqual(RELEASE_MAC_PATTERNS.filter(name => !name.startsWith("AE8 teardown ") && !releaseTitles.some(title => title?.startsWith(name))), []);
  assert.ok(LINUX_ONLY_TESTS.every(name => sources.some(source => declaredTests(source).some(item => item.title === name))));
});

// Titles of tests a source skips outside macOS; null for a title built at run time.
function macOnlyTitles(source) {
  const platform = `process\\.platform(?!\\s*!==\\s*["']linux["'])`;
  const names = [...source.matchAll(new RegExp(`^const (\\w+) = [^\\n]*${platform}`, "gm"))].map(match => match[1]);
  const only = new RegExp([`\\bskip\\b[^\\n]*(?:${[platform, ...names.map(name => `\\b${name}\\b`)].join("|")})`,
    `process\\.platform\\s*!==\\s*["']darwin["']`, `^[^\\n]*process\\.platform\\s*===\\s*["']darwin["']\\s*\\)\\s*test\\(`].join("|"));
  return declaredTests(source).filter(item => only.test(item.block)).map(item => item.title);
}

test("every test skipped outside macOS runs in the macOS part of the release check", () => {
  const selected = [MAC_TESTS, ...RELEASE_MAC_RUNS].map(run => ({
    files: run.filter(arg => arg.endsWith(".test.mjs")),
    pattern: new RegExp(run.find(arg => arg.startsWith("--test-name-pattern="))?.split("=")[1] ?? ""),
  }));
  const missing = (file, source) => macOnlyTitles(source).filter(title =>
    !selected.some(run => run.files.includes(file) && (run.pattern.source === "(?:)" || (title !== null && run.pattern.test(title)))));
  const dir = new URL("./", import.meta.url), found = [];
  for (const name of fs.readdirSync(dir, { recursive: true }).filter(name => name.endsWith(".test.mjs"))) {
    const source = fs.readFileSync(new URL(name, dir), "utf8"), file = `scripts/${name}`;
    assert.deepEqual(missing(file, source), [], `${file}: add these macOS tests to RELEASE_MAC_RUNS in scripts/gate.mjs`);
    if (macOnlyTitles(source).length) found.push(name);
  }
  for (const name of ["code-review", "gate", "host-verification-sandbox", "orphan-guard", "watcher-sleep"])
    assert.ok(found.includes(`${name}.test.mjs`), `${name}: its macOS tests are no longer detected`);
  // A new macOS test outside the list fails, whichever way it skips.
  const platform = "process.platform";
  for (const source of [
    `test("new", { skip: ${platform} !== "darwin" }, () => {});`,
    `test("new", {\n  skip: ${platform} !== 'darwin' && 'macOS only',\n}, () => {});`,
    `test("new", t => {\n  if (${platform} !== "darwin") { t.skip("macOS"); return; }\n});`,
    `const notMac = ${platform} !== "darwin";\ntest("new", { skip: notMac }, () => {});`,
    `if (${platform} === "darwin") test("new", () => {});`,
    `test("old", () => {});\n  if (${platform} === 'darwin') test('new', () => {});`,
    `test("new", t => {\n  if (${platform} !== "darwin") return t.skip("macOS");\n});`,
    `test("new", t => { if (${platform} !== 'darwin') return t.skip('macOS'); });`,
    `test("new", t => {\n  if(${platform}!=="darwin") return t.skip("mac")\n});`,
    `for (const n of [1]) {\n  test("new", { skip: ${platform} !== "darwin" }, () => {});\n}`,
    `if(${platform}==="darwin")test("new", () => {});`,
  ]) for (const file of ["scripts/new.test.mjs", "scripts/gate.test.mjs"]) assert.deepEqual(missing(file, source), ["new"], source);
  for (const source of ['test("portable", () => {});', `test("linux", { skip: ${platform} !== "linux" && "Linux only" }, () => {});`,
    `test("linux", { skip: ${platform}!=="linux" }, () => {});`])
    assert.deepEqual(missing("scripts/new.test.mjs", source), [], source);
});

test("the macOS part passes only when every selected test passed, except the Linux-only one", () => {
  const sources = { "scripts/qa-gpt-launch.test.mjs": "test('MONO-666: one', () => {});\ntest('MONO-666: two \\'#2\\'', () => {});\ntest('other', () => {});\n",
    "scripts/host-verification-sandbox.test.mjs": `test("SwiftPM builds", () => {});\n]) test("refuses: " + label, () => {});\ntest("${LINUX_ONLY_TESTS[0]}", () => {});\n` };
  const read = file => sources[file] ?? "";
  const names = [...MAC_TESTS.find(arg => arg.startsWith("--test-name-pattern=")).match(/\^\((.+)\)$/)[1].split("|").filter(name => name !== "MONO-666"),
    ...RELEASE_MAC_PATTERNS, "MONO-666: one", "MONO-666: two '#2'", "SwiftPM builds", "refuses: a"];
  const tap = (change = {}) => names.filter(name => change[name] !== null)
    .map((name, i) => `${change[name] === "not ok" ? "not ok" : "ok"} ${i + 1} - ${name.replaceAll("#", "\\#")}${change[name]?.startsWith("#") ? ` ${change[name]}` : ""}\n`).join("");
  requireMacTests(tap() + `ok 99 - ${LINUX_ONLY_TESTS[0]} # SKIP Linux required\n`, read, true);
  for (const name of ["SwiftPM builds", "MONO-666: two '#2'", "refuses: a"]) {
    assert.throws(() => requireMacTests(tap({ [name]: "# SKIP reason" }), read, true), error => error.message.includes(`macOS test skipped: ${name}`), name);
    assert.throws(() => requireMacTests(tap({ [name]: "not ok" }), read, true), /macOS test failed: /, name);
    assert.throws(() => requireMacTests(tap({ [name]: null }), read, true), /no passing macOS test for /, name);
    assert.ok(missingMacTest(names.filter(item => item !== name), read, true), name);
  }
  assert.throws(() => requireMacTests(tap() + "    ok 1 - inner # SKIP\n", read, true), /macOS test skipped: inner/);
  assert.throws(() => requireMacTests(tap() + `not ok 99 - ${LINUX_ONLY_TESTS[0]}\n`, read, true), /macOS test failed: Linux/);
  assert.equal(missingMacTest(names, read, true), null);
});

test("the release check runs its macOS tests outside the sandbox with the usual temp folder", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-release-mac-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo"), evidence = path.join(root, "evidence"), outside = path.join(root, "outside");
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  if (!usableHostVerificationSandbox(t, repo, fs.mkdtempSync(path.join(root, "probe-")))) return;
  const names = MAC_TESTS.find(arg => arg.startsWith("--test-name-pattern=")).match(/\^\((.+)\)$/)[1].split("|");
  const files = run => run.filter(arg => arg.endsWith(".test.mjs"));
  for (const file of files(MAC_TESTS)) fs.writeFileSync(path.join(repo, file), `import test from "node:test";\nfor (const name of ${JSON.stringify(names)}) test(name, () => {});\n`);
  for (const file of files(RELEASE_MAC_RUNS.flat())) fs.writeFileSync(path.join(repo, file), `import test from "node:test"; import fs from "node:fs"; import os from "node:os"; import assert from "node:assert";
for (const name of ${JSON.stringify(RELEASE_MAC_PATTERNS)}) test(name, () => { assert.equal(os.tmpdir(), ${JSON.stringify(os.tmpdir())}); fs.appendFileSync(${JSON.stringify(outside)}, "ran\\n"); });\n`);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  const head = git("rev-parse", "HEAD"), id = `release-verify:${head}:1`;
  const pins = path.join(root, "dispatch", "MONO-1-a1", "pins.json");
  fs.mkdirSync(path.dirname(pins), { recursive: true });
  fs.writeFileSync(pins, JSON.stringify({ evidenceRoot: evidence }));
  try {
    const proof = await runHostVerification({ command: process.execPath, args: [], macOnly: true, releaseMac: true }, repo, head, evidence, id, pins);
    assert.equal(proof.exitCode, 0, proof.tail);
    for (const name of [...names, ...RELEASE_MAC_PATTERNS]) assert.ok(proof.tests.includes(name), name);
    assert.ok(fs.existsSync(outside));
  } finally { settleHostRun(evidence, id, pins); }
  // --full names no tests of its own: the same macOS part follows it. One skipped test there refuses the run.
  fs.appendFileSync(path.join(repo, files(RELEASE_MAC_RUNS[0])[0]), 'test("SwiftPM builds", { skip: "no toolchain" }, () => {});\n');
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qam", "skip");
  const next = git("rev-parse", "HEAD"), fullId = `release-verify:${next}:1`;
  try {
    const proof = await runHostVerification({ command: process.execPath, args: ["-e", "console.log('full suite')"], unsandboxed: true, releaseMac: true }, repo, next, evidence, fullId, pins);
    assert.deepEqual([proof.exitCode, proof.error], [1, "macOS test skipped: SwiftPM builds"], proof.tail);
    assert.ok(names.every(name => proof.tests.includes(name)));
    assert.match(fs.readFileSync(proof.log, "utf8"), /^full suite$/m);
  } finally { settleHostRun(evidence, fullId, pins); }
});

test("macOS review fails when the selected files have no matching tests", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-empty-mac-tests-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo"), evidence = path.join(root, "evidence");
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  if (!usableHostVerificationSandbox(t, repo, fs.mkdtempSync(path.join(root, "probe-")))) return;
  for (const file of MAC_TESTS.filter(arg => arg.endsWith(".test.mjs"))) {
    fs.writeFileSync(path.join(repo, file), 'import test from "node:test"; test("renamed", () => {});\n');
  }
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  const head = git("rev-parse", "HEAD"), id = `preflight-collect:${head}:1`;
  const pins = path.join(root, "dispatch", "MONO-1-a1", "pins.json");
  fs.mkdirSync(path.dirname(pins), { recursive: true });
  fs.writeFileSync(pins, JSON.stringify({ evidenceRoot: evidence }));
  try {
    const proof = await runHostVerification({ command: process.execPath, args: [], mono: true, ci: { head } }, repo, head, evidence, id, pins);
    assert.equal(proof.exitCode, 1, proof.tail);
    assert.match(proof.error, /no passing macOS test for watcher shares configured clocks/);
  } finally {
    settleHostRun(evidence, id, pins);
  }
});

test('stale CI findings are dropped when their check is green on the current head, letting round two converge', () => {
  const olderHead = 'b'.repeat(40);
  const ciVerify = reviewed({ key: 'ci-1', class: 'pr-remark', source: 'ci', file: '(pr)', line: 1, anchor: 'ci ci:verify-2/12', title: 'CI check failed: verify 2/12', weight: 'P2', danger: false, firstSeenHead: olderHead, lastCheckedHead: olderHead });
  const ciLint = reviewed({ key: 'ci-2', class: 'pr-remark', source: 'ci', file: '(pr)', line: 1, anchor: 'ci ci:lint', title: 'CI check failed: lint', weight: 'P2', danger: false, firstSeenHead: olderHead, lastCheckedHead: olderHead });
  const p2 = reviewed({ key: 'p2-1', weight: 'P2', gateWeight: 'P1', danger: false, title: 'Edge case in helper' });
  const record = { outcome: 'not-converged', findings: [ciVerify, ciLint, p2], successorKeys: ['p2-1'] };
  const actionsCheck = (name, conclusion, at = head, slug = 'github-actions') =>
    ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion, head: at, checkSuite: { commit: { oid: at }, app: { slug } } });

  // Still failing, on an older head, a StatusContext, or a non-Actions CheckRun: nothing is dropped.
  const untrustedOrRed = [
    actionsCheck('verify 2/12', 'SUCCESS', olderHead),
    actionsCheck('verify 2/12', 'FAILURE', head),
    actionsCheck('lint', 'SUCCESS', head, 'third-party-app'),
    { __typename: 'StatusContext', context: 'verify 2/12', state: 'SUCCESS', head },
    { __typename: 'StatusContext', context: 'lint', state: 'SUCCESS', head },
  ];
  assert.deepEqual([...greenCiCheckNames(untrustedOrRed, head)], []);
  assert.equal(dropGreenCiFindings(record, untrustedOrRed, head).findings.length, 3);
  assert.equal(roundOutcome(dropGreenCiFindings(record, untrustedOrRed, head), 2, true).outcome, 'not-converged');

  // One GitHub Actions check green on current head, the other still pending/StatusContext: only the green Actions check drops.
  const partialChecks = [
    actionsCheck('verify 2/12', 'SUCCESS', head),
    { __typename: 'StatusContext', context: 'lint', state: 'SUCCESS', head },
  ];
  const partial = dropGreenCiFindings(record, partialChecks, head);
  assert.deepEqual(partial.findings.map(item => item.key), ['ci-2', 'p2-1']);
  assert.equal(roundOutcome(partial, 2, true).outcome, 'not-converged');

  // Both GitHub Actions checks green on current head: both stale CI findings drop and round two passes with P2 as must-file successor.
  const greenChecks = [
    actionsCheck('verify 2/12', 'SUCCESS', head),
    actionsCheck('lint', 'SUCCESS', head),
  ];
  const cleaned = dropGreenCiFindings(record, greenChecks, head);
  assert.deepEqual(cleaned.findings.map(item => item.key), ['p2-1']);
  const converged = roundOutcome(cleaned, 2, true);
  assert.equal(converged.outcome, 'clean-with-successors');
  assert.deepEqual(converged.successors.map(item => item.line), ['must-file P2 a.mjs:3 Edge case in helper']);
});

test('end-to-end preflight: strict review converges in two rounds across attempts, drops green CI findings, and still blocks on dangerous findings', async t => {
  const { packLayout, resolveModelRoutes } = await import('./runtime.mjs');
  const { admitRound, recordResult, readLedger, inFlight } = await import('./review-rounds.mjs');
  const { sha256File } = await import('./orchestrator/command-state.mjs');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-converge-e2e-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const write = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };
  const repo = path.join(scratch, 'repo'), origin = path.join(scratch, 'origin.git'), root = path.join(scratch, 'control');
  const evidence = path.join(scratch, 'evidence'), bin = path.join(scratch, 'bin'), packRoot = fixturePack();
  fs.mkdirSync(repo); fs.mkdirSync(bin);
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (text, msg) => { fs.appendFileSync(path.join(repo, 'input.mjs'), text); git('add', 'input.mjs'); git(...author, 'commit', '-m', msg); return git('rev-parse', 'HEAD'); };
  git('init', '-b', 'main');
  write(path.join(repo, 'input.mjs'), 'export const base = 0;\n');
  git('add', '.'); git(...author, 'commit', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('init', '--bare', origin); git('remote', 'add', 'origin', origin); git('push', 'origin', 'main');
  git('switch', '-c', 'mono/mono-999');

  installReviewClis(bin);
  const ghState = path.join(scratch, 'gh-checks.json');
  write(ghState, JSON.stringify({}));
  const gh = path.join(bin, 'gh');
  write(gh, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const headArg = args.find(a => a.startsWith('head='));
const head = headArg ? headArg.slice('head='.length) : '';
const map = JSON.parse(fs.readFileSync(${JSON.stringify(ghState)}, 'utf8'));
const nodes = map[head] || [];
console.log(JSON.stringify({ data: { repository: { object: { statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } } } }));
`);
  fs.chmodSync(gh, 0o700);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const modelRoutes = resolveModelRoutes(repo, base, 'worker-default', { packRoot, skillsRoot: packRoot });
  const verification = { command: process.execPath, args: ['-e', 'process.exit(0)'] };
  const workerWritableRoots = [repo, path.join(root, 'reports')];

  const setupAttempt = attempt => {
    const dir = path.join(root, 'dispatch', `MONO-999-a${attempt}`);
    write(path.join(dir, 'snapshot', 'issue-MONO-999.md'), '# MONO-999\nKeep input.mjs clean.\n');
    const pinsFile = path.join(dir, 'pins.json');
    const pinsData = { product: 'mono', root, issue: 'MONO-999', attempt, worktree: repo, branch: 'mono/mono-999', base, packRoot, skillsRoot: packRoot,
      packVersion: 'fixture', sourceCommit: 'b'.repeat(40), surfaceRevision: 4, evidenceRoot: evidence, workerWritableRoots, verification,
      baseRef: 'origin/main', risk: 'risky', critical: null, modelRoutes, shipRepo: 'darkdepot/mono', shipBotChecks: [] };
    atomicJson(pinsFile, pinsData);
    const binding = { file: pinsFile, digest: sha256File(pinsFile) };
    const registryFile = path.join(root, 'workers.json');
    atomicJson(registryFile, { 'MONO-999': { issue: 'MONO-999', attempt, stage: 'mono-deliver', worktree: repo,
      packVersion: 'fixture', sourceCommit: 'b'.repeat(40), surfaceRevision: 4, pins: binding, pinsVersion: 0, spawned_at: new Date().toISOString() } });
    return binding;
  };
  const runPreflight = (attempt, binding, tip, n = 1, extra = {}) => {
    const req = { product: 'mono', collectionId: `preflight-collect:${tip}:${n}`, root, worktree: repo, head: tip, issue: 'MONO-999',
      packRoot, skillsRoot: packRoot, risk: 'risky', critical: null, baseRef: 'origin/main', evidenceRoot: evidence,
      workerWritableRoots, pins: binding, modelRoutes, verification, workerVerification: { head: tip, exitCode: 0 }, collect: false, ...extra };
    for (const open of inFlight(readLedger(root, 'MONO-999', attempt))) recordResult(root, 'MONO-999', attempt, open.admission, { status: 'done' });
    admitRound(root, 'MONO-999', attempt, req);
    const reqFile = path.join(scratch, `req-a${attempt}-${n}.json`);
    atomicJson(reqFile, { ...req, collect: true });
    const collected = spawnSync(process.execPath, [packLayout(packRoot).script('gate.mjs'), 'preflight', '--request', reqFile], { env, encoding: 'utf8' });
    atomicJson(reqFile, req);
    const checked = spawnSync(process.execPath, [packLayout(packRoot).script('gate.mjs'), 'preflight', '--request', reqFile], { env, encoding: 'utf8' });
    const receiptPath = path.join(evidence, `${tip}.json`);
    assert.ok(fs.existsSync(receiptPath), `missing receipt: ${collected.stdout}\n${collected.stderr}`);
    return { collected, checked, receipt: JSON.parse(fs.readFileSync(receiptPath, 'utf8')).receipt };
  };

  // Attempt 1, Round 1: open P1 + stale CI failure on head1.
  const a1 = setupAttempt(1);
  const head1 = commit('export const one = 1;\n', 'first edit');
  const ciRemark = { id: 'ci:verify-2/12', source: 'ci', file: '(pr)', line: 1, title: 'CI check failed: verify 2/12', body: 'verify 2/12: FAILURE', urgent: false, head: head1 };
  const p1Finding = reviewFinding('input.mjs', { anchor: 'one', title: 'P1 edge case on one', weight: 'P1', danger: false });
  const p2Finding = reviewFinding('input.mjs', { anchor: 'two', title: 'P2 edge case on one', weight: 'P2', danger: false });
  setReview(bin, { findings: [p1Finding] });
  const r1 = runPreflight(1, a1, head1, 1, { prRemarks: [ciRemark] });
  assert.equal(r1.collected.status, 1, r1.collected.stdout + r1.collected.stderr);
  assert.match(r1.collected.stdout, /gate preflight: fail: review not-converged \(round 1 of 2\)/);
  assert.equal(r1.receipt.review.round, 1);

  // Attempt 2, Round 2 (counts across attempts!): CI check verify 2/12 is now GREEN on head2, P1 fixed and P2 stays open -> passes with must-file successor!
  const a2 = setupAttempt(2);
  const head2 = commit('export const two = 2;\n', 'second edit');
  atomicJson(ghState, { [head2]: [{ __typename: 'CheckRun', name: 'verify 2/12', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { commit: { oid: head2 }, app: { slug: 'github-actions' } } }] });
  const ciEcho = reviewFinding('(pr)', { class: 'pr-remark', anchor: 'ci ci:verify-2/12', title: 'CI check failed: verify 2/12', weight: 'P2', danger: false });
  setReview(bin, { findings: [p2Finding, ciEcho] });
  const r2 = runPreflight(2, a2, head2, 1);
  assert.equal(r2.collected.status, 0, r2.collected.stdout + r2.collected.stderr);
  assert.equal(r2.checked.status, 0, r2.checked.stdout + r2.checked.stderr);
  assert.match(r2.checked.stdout, /gate preflight: pass: review clean-with-successors \(round 2 of 2\)/);
  assert.match(r2.checked.stdout, /successor candidates: must-file P2 input\.mjs:1 P2 edge case on one/);
  assert.equal(r2.receipt.review.record.findings.some(finding => finding.source === 'ci' || /^ci /.test(finding.anchor ?? '')), false, 'stale green CI finding was dropped');

  // Unprompted new commit after clean-with-successors is frozen; an owner remark opens round 3 (recheck-only),
  // where a new security finding CANNOT open a new blocker and moves into Triage instead of opening round 4.
  const head3 = commit('export const three = 3;\n', 'third edit');
  const secFinding = reviewFinding('input.mjs', { anchor: 'three', title: 'Missing auth check', weight: 'P1', danger: true });
  setReview(bin, { findings: [secFinding] });
  const r3Frozen = runPreflight(2, a2, head3, 1);
  assert.equal(r3Frozen.collected.status, 1, r3Frozen.collected.stdout + r3Frozen.collected.stderr);
  assert.match(r3Frozen.collected.stdout, /clean head .* is final on this contract/);
  const r3 = runPreflight(2, a2, head3, 2, { prRemarks: [{ id: 'owner:auth', source: 'owner', file: 'input.mjs', line: 1, title: 'Check auth', body: 'Verify auth check', urgent: false, head: head2 }] });
  assert.equal(r3.collected.status, 0, r3.collected.stdout + r3.collected.stderr);
  assert.match(r3.collected.stdout, /gate preflight: pass: review clean-with-successors \(round 3 \(recheck-only\)\)/);
  assert.match(r3.collected.stdout, /must-file P1 input\.mjs:1 Missing auth check/);

  // Rewritten branch on attempt 3: earlier attempts' rounds do not carry; first full read is round 1 with a single reviewer pass.
  const a3 = setupAttempt(3);
  git('reset', '-q', '--hard', base);
  const rewrittenHead = commit('export const fresh = 4;\n', 'rewritten approach');
  const freshFinding = reviewFinding('input.mjs', { anchor: 'fresh', title: 'P1 bug in new approach', weight: 'P1', danger: false });
  setReview(bin, { findings: [freshFinding] });
  const callsBefore = reviewCalls(bin).length;
  const rFresh = runPreflight(3, a3, rewrittenHead, 1);
  assert.equal(rFresh.collected.status, 1, rFresh.collected.stdout + rFresh.collected.stderr);
  assert.match(rFresh.collected.stdout, /gate preflight: fail: review not-converged \(round 1 of 2\)/);
  assert.equal(rFresh.receipt.review.round, 1, 'rewritten branch starts at round 1');
  assert.deepEqual(reviewCalls(bin).slice(callsBefore), ['reviewer'], 'first full read of rewritten branch runs a single all-defects reviewer pass (no serial checker)');
});

test('MONO-931 replay: clean is final for its head; only dangerous findings, red CI, or owner remarks open another round', async t => {
  const { postCleanReason, postCleanFreeze } = await import('./gate.mjs');
  const { sha256File } = await import('./orchestrator/command-state.mjs');
  const { admitRound, recordResult, readLedger, inFlight } = await import('./review-rounds.mjs');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-931-freeze-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const repo = path.join(scratch, 'repo'), root = path.join(scratch, 'orchestrator'),
    evidence = path.join(scratch, 'evidence'), skills = path.join(scratch, 'skills'), bin = path.join(scratch, 'bin');
  for (const dir of [repo, root, evidence, skills, bin]) fs.mkdirSync(dir);
  const env = { ...process.env, HOME: path.join(scratch, 'home'), PATH: `${bin}:${process.env.PATH}` };
  fs.mkdirSync(env.HOME, { recursive: true });
  recordProductCatalog(scratch, { home: env.HOME, env: {} });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  fs.writeFileSync(path.join(repo, '.gitignore'), '.orchestrator/\n');
  git('init', '-q', '-b', 'mono/mono-931');
  git('add', '.gitignore');
  git(...author, 'commit', '-q', '-m', 'base');
  git('branch', 'review-base');
  fs.mkdirSync(path.join(skills, 'references'), { recursive: true });
  fs.copyFileSync('references/model-policy.md', path.join(skills, 'references/model-policy.md'));
  installReviewClis(bin);
  const ps = path.join(bin, 'ps');
  fs.writeFileSync(ps, '#!/bin/sh\nif [ "$1" = -p ]; then echo fixture-start; else exec /bin/ps "$@"; fi\n', { mode: 0o700 });

  const issue = 'MONO-931', pinsFile = path.join(root, `dispatch/${issue}-a1/pins.json`);
  fs.mkdirSync(path.join(path.dirname(pinsFile), 'snapshot'), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(pinsFile), `snapshot/issue-${issue}.md`), '# MONO-931\n\nVerify brief read before approval.\n');
  const pins = {
    product: 'mono-agent-workflow', root, worktree: repo, skillsRoot: skills, baseRef: 'review-base',
    evidenceRoot: evidence, risk: 'standard', critical: null, shipBotMode: 'on-demand', shipBotChecks: [],
    verification: { command: process.execPath, args: ['-e', 'process.exit(0)'] }, workerWritableRoots: [repo],
  };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(root, 'workers.json'), {
    [issue]: { issue, attempt: 1, stage: 'mono-deliver', worktree: repo, packVersion: 'fixture', sourceCommit: 'b'.repeat(40), surfaceRevision: 6, pins: binding, pinsVersion: 0 },
  });

  const reqFile = path.join(scratch, 'request.json');
  const call = value => { atomicJson(reqFile, value); return spawnSync(process.execPath, ['scripts/gate.mjs', 'preflight', '--request', reqFile], { env, encoding: 'utf8' }); };
  const commit = text => { fs.appendFileSync(path.join(repo, 'input.mjs'), text); git('add', 'input.mjs'); git(...author, 'commit', '-q', '-m', text.trim()); return git('rev-parse', 'HEAD'); };
  const at = (tip, n = 1, prRemarks = undefined) => ({
    ...pins, head: tip, collect: false, collectionId: `preflight-collect:${tip}:${n}`, pins: binding,
    workerVerification: { head: tip, exitCode: 0 }, ...(prRemarks ? { prRemarks } : {}),
  });
  const runRound = (req, expectedCollect) => {
    const pending = call(req);
    assert.equal(pending.status, 2, pending.stdout + pending.stderr);
    for (const { admission } of inFlight(readLedger(root, issue, 1))) recordResult(root, issue, 1, admission, { status: 'done' });
    admitRound(root, issue, 1, req);
    const col = call({ ...req, collect: true });
    assert.equal(col.status, expectedCollect, col.stdout + col.stderr);
    const ver = call(req);
    assert.equal(ver.status, expectedCollect, ver.stdout + ver.stderr);
    return JSON.parse(fs.readFileSync(path.join(evidence, `${req.head}.json`), 'utf8')).receipt;
  };

  // Round 1 reaches clean-with-successors (P2 only).
  const h1 = commit('export const checkBrief = () => true;\n');
  setReview(bin, { findings: [reviewFinding('input.mjs', { anchor: 'checkBrief', title: 'P2 indented code comparison', weight: 'P2' })] });
  const r1 = runRound(at(h1), 0);
  assert.equal(r1.review.outcome, 'clean-with-successors');

  // Round 2: red CI + urgent Greptile P1 remark (allowed after clean); closes urgent Greptile, leaves CI open.
  const h2 = commit('export const fixUrgent = () => true;\n');
  const ciRemark = { id: 'ci:CodeQL', source: 'ci', file: '(pr)', line: 1, title: 'CI check failed: CodeQL', body: 'CodeQL: FAILURE', urgent: false, head: h1 };
  const urgentBot = { id: 'PRRT_kwDOSf2ZUM7FaOZJ', source: 'bot', file: 'input.mjs', line: 1, title: '**Valid replies block approval**', body: 'P1: Valid replies block approval', urgent: true, head: h1 };
  const p2Bot = { id: 'PRRT_kwDOSf2ZUM7FaOZO', source: 'bot', file: 'input.mjs', line: 1, title: '**Helper changes skip stage checks**', body: 'P2: Helper changes skip stage checks', urgent: false, head: h1 };
  const carried = [ciRemark, urgentBot, p2Bot];
  setReview(bin, {
    findings: [reviewFinding('(pr)', { class: 'pr-remark', anchor: 'ci ci:CodeQL', title: 'CI check failed: CodeQL', weight: 'P2', danger: false })],
    verdict: reviewVerdict({ outcome: 'rejected', closed: true }),
  });
  const r2 = runRound(at(h2, 1, carried), 1);
  assert.equal(r2.review.outcome, 'not-converged');

  // Round 3: closes red CI -> clean-with-successors (both CodeQL and urgent Greptile closed on clean head).
  const h3 = commit('export const fixCodeQL = () => true;\n');
  setReview(bin, { findings: [reviewFinding('input.mjs', { anchor: 'fixCodeQL', title: 'P2 quoted code nit', weight: 'P2' })], verdict: reviewVerdict({ outcome: 'rejected', closed: true }) });
  const r3 = runRound(at(h3, 1, carried), 0);
  assert.equal(r3.review.outcome, 'clean-with-successors');

  // Re-running preflight on the same clean head with an extra non-urgent P2 bot remark is refused (clean is final for its head).
  const p2Extra = { id: 'PRRC_p2_nit', source: 'bot', file: 'input.mjs', line: 1, title: 'P2 style nit', body: 'P2: style nit', urgent: false, head: h3 };
  const callsBeforeFreeze = reviewCalls(bin).length;
  const sameHeadNit = call(at(h3, 2, [...carried, p2Extra]));
  assert.equal(sameHeadNit.status, 1, 'same clean head refuses non-qualifying remark rerun');
  assert.match(sameHeadNit.stdout, /clean head .* is final on this contract/);

  // Post-clean nitpick commits carrying already-closed prRemarks + new P2 bot remarks STOP immediately (0 rounds, 0 LLM calls).
  for (const label of ['nit1', 'nit2', 'nit3']) {
    const hNit = commit(`export const ${label} = 1;\n`);
    const refused = call(at(hNit, 1, [...carried, p2Extra]));
    assert.equal(refused.status, 1, `${label} must stop after clean`);
    assert.match(refused.stdout, /clean head .* is final on this contract; within the hard limit \(2 strict rounds \+ 1 recheck\) only an unsettled urgent remark, a red CI check, or an owner remark may open another review round; record anything else in one Triage issue/);
    // Direct collect:true must also refuse without spending a review round.
    for (const { admission } of inFlight(readLedger(root, issue, 1))) recordResult(root, issue, 1, admission, { status: 'done' });
    admitRound(root, issue, 1, at(hNit, 1, [...carried, p2Extra]));
    const colRefused = call({ ...at(hNit, 1, [...carried, p2Extra]), collect: true });
    assert.equal(colRefused.status, 1, `${label} collect:true must refuse`);
    assert.match(colRefused.stdout, /clean head .* is final on this contract/);
  }
  assert.equal(reviewCalls(bin).length, callsBeforeFreeze, 'post-clean nitpicks spend zero LLM calls');

  // Hard cap reached (3 rounds spent): even a P1 security remark or owner remark CANNOT open round 4 (0 LLM calls).
  const hSec1 = commit('export const fixSec1 = () => true;\n');
  const secRemark = { id: 'PRRT_sec_1', source: 'bot', file: 'input.mjs', line: 1, title: 'P1 security: auth bypass', body: 'P1: security bypass', urgent: true, head: h3 };
  const refusedSec = call(at(hSec1, 1, [secRemark]));
  assert.equal(refusedSec.status, 1, 'round 4 refused even for P1 security remark');
  assert.match(refusedSec.stdout, /clean head .* is final on this contract/);
  const hOwner = commit('export const fixOwner = () => true;\n');
  const ownerRemark = { id: 'IC_owner_1', source: 'owner', file: 'input.mjs', line: 1, title: 'Owner instruction', body: 'Adjust error text', urgent: false, head: h3 };
  const refusedOwner = call(at(hOwner, 1, [ownerRemark]));
  assert.equal(refusedOwner.status, 1, 'round 4 refused even for owner remark');
  assert.equal(reviewCalls(bin).length, callsBeforeFreeze, 'no 4th round may call LLM');

  // Pure helper checks (within cap, 1 spent receipt): leftover data finding no longer lifts freeze; red CI and owner remarks still lift freeze within cap.
  const baseSha = r1.base, contractDigest = r1.review.contractDigest;
  assert.equal(postCleanReason({ receipts: [r1], base: baseSha, contractDigest, record: { findings: [{ status: 'confirmed', dangerCase: 'data' }] } }).reason, 'frozen');
  assert.equal(postCleanReason({ receipts: [r1], base: baseSha, contractDigest, prRemarks: [{ id: 'ci:validate', source: 'ci', file: '(pr)', line: 1, title: 'CI failed', body: 'validate: FAILURE', urgent: false, head: h1 }] }).reason, 'red-ci');
  assert.equal(postCleanReason({ receipts: [r1], base: baseSha, contractDigest, prRemarks: [{ id: 'IC_owner_2', source: 'owner', file: 'input.mjs', line: 1, title: 'Owner note', body: 'Fix wording', urgent: false, head: h1 }] }).reason, 'owner-remark');
  assert.equal(postCleanFreeze({ receipts: [r1], head: 'f'.repeat(40), base: 'e'.repeat(40), contractDigest }), null, 'a moved base is not frozen by an older base');
});

test('PR 591 regression 1: post-clean open CI turning green never lets unreviewed code get clean via workerFixed', async t => {
  const { sha256File } = await import('./orchestrator/command-state.mjs');
  const { admitRound, recordResult, readLedger, inFlight } = await import('./review-rounds.mjs');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-pr591-unreviewed-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const repo = path.join(scratch, 'repo'), root = path.join(scratch, 'orchestrator'),
    evidence = path.join(scratch, 'evidence'), skills = path.join(scratch, 'skills'), bin = path.join(scratch, 'bin');
  for (const dir of [repo, root, evidence, skills, bin]) fs.mkdirSync(dir);
  const ghState = path.join(scratch, 'gh-checks.json');
  atomicJson(ghState, {});
  const env = { ...process.env, HOME: path.join(scratch, 'home'), PATH: `${bin}:${process.env.PATH}` };
  fs.mkdirSync(env.HOME, { recursive: true });
  recordProductCatalog(scratch, { home: env.HOME, env: {} });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  fs.writeFileSync(path.join(repo, '.gitignore'), '.orchestrator/\n');
  git('init', '-q', '-b', 'mono/mono-991');
  git('add', '.gitignore');
  git(...author, 'commit', '-q', '-m', 'base');
  git('branch', 'review-base');
  fs.mkdirSync(path.join(skills, 'references'), { recursive: true });
  fs.copyFileSync('references/model-policy.md', path.join(skills, 'references/model-policy.md'));
  installReviewClis(bin);
  fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nif [ "$1" = -p ]; then echo fixture-start; else exec /bin/ps "$@"; fi\n', { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const headArg = process.argv.slice(2).find(a => a.startsWith('head='));
const head = headArg ? headArg.slice('head='.length) : '';
const nodes = (JSON.parse(fs.readFileSync(${JSON.stringify(ghState)}, 'utf8')))[head] || [];
console.log(JSON.stringify({ data: { repository: { object: { statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } } } }));
`, { mode: 0o700 });

  const issue = 'MONO-991', pinsFile = path.join(root, `dispatch/${issue}-a1/pins.json`);
  fs.mkdirSync(path.join(path.dirname(pinsFile), 'snapshot'), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(pinsFile), `snapshot/issue-${issue}.md`), '# MONO-991\nKeep input.mjs reviewed.\n');
  const pins = {
    product: 'mono-agent-workflow', root, worktree: repo, skillsRoot: skills, baseRef: 'review-base',
    evidenceRoot: evidence, risk: 'standard', critical: null, shipRepo: 'darkdepot/mono', shipBotMode: 'on-demand', shipBotChecks: [],
    verification: { command: process.execPath, args: ['-e', 'process.exit(0)'] }, workerWritableRoots: [repo],
  };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(root, 'workers.json'), {
    [issue]: { issue, attempt: 1, stage: 'mono-deliver', worktree: repo, packVersion: 'fixture', sourceCommit: 'b'.repeat(40), surfaceRevision: 6, pins: binding, pinsVersion: 0 },
  });

  const reqFile = path.join(scratch, 'request.json');
  const call = value => { atomicJson(reqFile, value); return spawnSync(process.execPath, ['scripts/gate.mjs', 'preflight', '--request', reqFile], { env, encoding: 'utf8' }); };
  const commit = text => { fs.appendFileSync(path.join(repo, 'input.mjs'), text); git('add', 'input.mjs'); git(...author, 'commit', '-q', '-m', text.trim()); return git('rev-parse', 'HEAD'); };
  const at = (tip, n = 1, prRemarks = undefined) => ({
    ...pins, head: tip, collect: false, collectionId: `preflight-collect:${tip}:${n}`, pins: binding,
    workerVerification: { head: tip, exitCode: 0 }, ...(prRemarks ? { prRemarks } : {}),
  });
  const collect = (req, expected) => {
    const pending = call(req);
    assert.equal(pending.status, 2, pending.stdout + pending.stderr);
    for (const { admission } of inFlight(readLedger(root, issue, 1))) recordResult(root, issue, 1, admission, { status: 'done' });
    admitRound(root, issue, 1, req);
    const col = call({ ...req, collect: true });
    assert.equal(col.status, expected, col.stdout + col.stderr);
    return JSON.parse(fs.readFileSync(path.join(evidence, `${req.head}.json`), 'utf8')).receipt;
  };
  const greenValidate = tip => ({ [tip]: [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { commit: { oid: tip }, app: { slug: 'github-actions' } } }] });

  // 1. Initial head reaches clean.
  const h1 = commit('export const one = 1;\n');
  setReview(bin, { findings: [] });
  const r1 = collect(at(h1), 0);
  assert.equal(r1.review.outcome, 'clean');

  // 2. Open CI remark opens round 2 and stays open (not-converged).
  const h2 = commit('export const two = 2;\n');
  const ciRemark = { id: 'ci:validate', source: 'ci', file: '(pr)', line: 1, title: 'CI check failed: validate', body: 'validate: FAILURE', urgent: false, head: h1 };
  setReview(bin, { findings: [reviewFinding('(pr)', { class: 'pr-remark', anchor: 'ci ci:validate', title: 'CI check failed: validate', weight: 'P2', danger: false })] });
  const r2 = collect(at(h2, 1, [ciRemark]), 1);
  assert.equal(r2.review.outcome, 'not-converged');

  // 3. New code commit h3 where CI is now green: must run a real review round on the delta, NEVER workerFixed.
  const h3 = commit('export const three = 3;\n');
  atomicJson(ghState, greenValidate(h3));
  setReview(bin, { findings: [] });
  const callsBeforeH3 = reviewCalls(bin).length;
  const r3 = collect(at(h3), 0);
  assert.equal(r3.review.outcome, 'clean');
  assert.equal(r3.review.spent, true, 'new head after clean must run a review round, never workerFixed');
  assert.ok(reviewCalls(bin).length > callsBeforeH3, 'reviewer actually reviewed h3 delta');

  // 4. Subsequent unreviewed code commits (h4, h5) after r3 clean are refused immediately (0 LLM calls, no clean receipt).
  const callsAfterH3 = reviewCalls(bin).length;
  for (const label of ['four', 'five']) {
    const tip = commit(`export const ${label} = 1;\n`);
    atomicJson(ghState, greenValidate(tip));
    const refused = call(at(tip));
    assert.equal(refused.status, 1, `${label} must be refused after clean`);
    assert.match(refused.stdout, /clean head .* is final on this contract/);
    assert.equal(fs.existsSync(path.join(evidence, `${tip}.json`)), false, `no clean receipt created for ${label}`);
  }
  assert.equal(reviewCalls(bin).length, callsAfterH3, 'frozen heads after clean spend zero LLM calls');
});

test('PR 591 regression 3: reverted owner requirement on a later CI commit is not hidden by settled filter and blocks', async t => {
  const { sha256File } = await import('./orchestrator/command-state.mjs');
  const { admitRound, recordResult, readLedger, inFlight } = await import('./review-rounds.mjs');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-pr591-owner-revert-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const repo = path.join(scratch, 'repo'), root = path.join(scratch, 'orchestrator'),
    evidence = path.join(scratch, 'evidence'), skills = path.join(scratch, 'skills'), bin = path.join(scratch, 'bin');
  for (const dir of [repo, root, evidence, skills, bin]) fs.mkdirSync(dir);
  const env = { ...process.env, HOME: path.join(scratch, 'home'), PATH: `${bin}:${process.env.PATH}` };
  fs.mkdirSync(env.HOME, { recursive: true });
  recordProductCatalog(scratch, { home: env.HOME, env: {} });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  fs.writeFileSync(path.join(repo, '.gitignore'), '.orchestrator/\n');
  git('init', '-q', '-b', 'mono/mono-993');
  git('add', '.gitignore');
  git(...author, 'commit', '-q', '-m', 'base');
  git('branch', 'review-base');
  fs.mkdirSync(path.join(skills, 'references'), { recursive: true });
  fs.copyFileSync('references/model-policy.md', path.join(skills, 'references/model-policy.md'));
  installReviewClis(bin);
  // Instrument the reviewer CLI so it inspects context.openFindings AND the real file at HEAD:
  // if the owner requirement is present in openFindings and guardAuth is missing from input.mjs, report it open.
  const seenOpenLog = path.join(scratch, 'seen-open.jsonl');
  for (const tool of ['codex', 'claude']) {
    const file = path.join(bin, tool);
    const src = fs.readFileSync(file, 'utf8').replace(
      'return{completed:true,reviewedFiles:state().skipCoverage?[]:context.files,findings:state().findings??[]};',
      `fs.appendFileSync(${JSON.stringify(seenOpenLog)}, JSON.stringify({ open: (context.openFindings ?? []).map(f => f.anchor) }) + '\\n');
      const ownerOpen = (context.openFindings ?? []).find(f => f.source === 'owner');
      const body = fs.existsSync(path.join(${JSON.stringify(repo)}, 'input.mjs')) ? fs.readFileSync(path.join(${JSON.stringify(repo)}, 'input.mjs'), 'utf8') : '';
      const extra = ownerOpen && !body.includes('guardAuth')
        ? [{ danger: false, class: 'pr-remark', file: ownerOpen.file, anchor: ownerOpen.anchor, line: ownerOpen.line, title: ownerOpen.title, trigger: ownerOpen.trigger, evidence: ownerOpen.evidence, weight: 'P1' }]
        : [];
      return{completed:true,reviewedFiles:state().skipCoverage?[]:context.files,findings:[...(state().findings??[]),...extra]};`
    );
    fs.writeFileSync(file, src, { mode: 0o700 });
  }
  fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nif [ "$1" = -p ]; then echo fixture-start; else exec /bin/ps "$@"; fi\n', { mode: 0o700 });

  const issue = 'MONO-993', pinsFile = path.join(root, `dispatch/${issue}-a1/pins.json`);
  fs.mkdirSync(path.join(path.dirname(pinsFile), 'snapshot'), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(pinsFile), `snapshot/issue-${issue}.md`), '# MONO-993\nPreserve owner requirement.\n');
  const pins = {
    product: 'mono-agent-workflow', root, worktree: repo, skillsRoot: skills, baseRef: 'review-base',
    evidenceRoot: evidence, risk: 'standard', critical: null, shipBotMode: 'on-demand', shipBotChecks: [],
    verification: { command: process.execPath, args: ['-e', 'process.exit(0)'] }, workerWritableRoots: [repo],
  };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(root, 'workers.json'), {
    [issue]: { issue, attempt: 1, stage: 'mono-deliver', worktree: repo, packVersion: 'fixture', sourceCommit: 'b'.repeat(40), surfaceRevision: 6, pins: binding, pinsVersion: 0 },
  });

  const reqFile = path.join(scratch, 'request.json');
  const call = value => { atomicJson(reqFile, value); return spawnSync(process.execPath, ['scripts/gate.mjs', 'preflight', '--request', reqFile], { env, encoding: 'utf8' }); };
  const writeAndCommit = (content, msg) => { fs.writeFileSync(path.join(repo, 'input.mjs'), content); git('add', 'input.mjs'); git(...author, 'commit', '-q', '-m', msg); return git('rev-parse', 'HEAD'); };
  const at = (tip, n = 1, prRemarks = undefined) => ({
    ...pins, head: tip, collect: false, collectionId: `preflight-collect:${tip}:${n}`, pins: binding,
    workerVerification: { head: tip, exitCode: 0 }, ...(prRemarks ? { prRemarks } : {}),
  });
  const collect = (req, expected) => {
    const pending = call(req);
    assert.equal(pending.status, 2, pending.stdout + pending.stderr);
    for (const { admission } of inFlight(readLedger(root, issue, 1))) recordResult(root, issue, 1, admission, { status: 'done' });
    admitRound(root, issue, 1, req);
    const col = call({ ...req, collect: true });
    assert.equal(col.status, expected, col.stdout + col.stderr);
    return { col, receipt: JSON.parse(fs.readFileSync(path.join(evidence, `${req.head}.json`), 'utf8')).receipt };
  };

  // 1. Initial commit + owner requirement accepted cleanly on h2 (round 1).
  const h1 = writeAndCommit('export const base = 1;\n', 'initial');
  const ownerRemark = { id: 'IC_owner_guard', source: 'owner', file: 'input.mjs', line: 1, title: 'Keep guardAuth', body: 'Do not remove guardAuth', urgent: false, head: h1 };
  const h2 = writeAndCommit('export const base = 1;\nexport const guardAuth = true;\n', 'add owner guard');
  setReview(bin, { findings: [] });
  assert.equal(collect(at(h2, 1, [ownerRemark]), 0).receipt.review.outcome, 'clean');

  // 2. Later CI commit reverts guardAuth and repeats the original prRemarks (round 2) -> reviewer sees ownerRemark and blocks.
  const ciRemark = { id: 'ci:validate', source: 'ci', file: '(pr)', line: 1, title: 'CI check failed: validate', body: 'validate: FAILURE', urgent: false, head: h2 };
  const h3 = writeAndCommit('export const base = 1;\nexport const ciFix = true;\n', 'ci commit accidentally reverts owner guard');
  const r2 = collect(at(h3, 1, [ownerRemark, ciRemark]), 1);
  assert.equal(r2.receipt.review.outcome, 'not-converged');
  assert.match(r2.col.stdout, /Keep guardAuth/);
  const lastSeen = JSON.parse(fs.readFileSync(seenOpenLog, 'utf8').trim().split('\n').at(-1));
  assert.ok(lastSeen.open.includes('owner IC_owner_guard'), 'owner requirement was not hidden from reviewer');
});

test('PR 591 regression 4: verified Greptile P1 fix stays checked (unchecked: false) across subsequent CI commits and passes Ship', async t => {
  const { sha256File } = await import('./orchestrator/command-state.mjs');
  const { admitRound, recordResult, readLedger, inFlight } = await import('./review-rounds.mjs');
  const { verifiesGreptileFix } = await import('./late-pr-remarks.mjs');
  const { lateFixReceipt } = await import('./gate.mjs');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-pr591-p1-confirm-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const repo = path.join(scratch, 'repo'), root = path.join(scratch, 'orchestrator'),
    evidence = path.join(scratch, 'evidence'), skills = path.join(scratch, 'skills'), bin = path.join(scratch, 'bin');
  for (const dir of [repo, root, evidence, skills, bin]) fs.mkdirSync(dir);
  const env = { ...process.env, HOME: path.join(scratch, 'home'), PATH: `${bin}:${process.env.PATH}` };
  fs.mkdirSync(env.HOME, { recursive: true });
  recordProductCatalog(scratch, { home: env.HOME, env: {} });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  fs.writeFileSync(path.join(repo, '.gitignore'), '.orchestrator/\n');
  git('init', '-q', '-b', 'mono/mono-994');
  git('add', '.gitignore');
  git(...author, 'commit', '-q', '-m', 'base');
  git('branch', 'review-base');
  fs.mkdirSync(path.join(skills, 'references'), { recursive: true });
  fs.copyFileSync('references/model-policy.md', path.join(skills, 'references/model-policy.md'));
  installReviewClis(bin);
  fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nif [ "$1" = -p ]; then echo fixture-start; else exec /bin/ps "$@"; fi\n', { mode: 0o700 });

  const issue = 'MONO-994', pinsFile = path.join(root, `dispatch/${issue}-a1/pins.json`);
  fs.mkdirSync(path.join(path.dirname(pinsFile), 'snapshot'), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(pinsFile), `snapshot/issue-${issue}.md`), '# MONO-994\nKeep verified Greptile P1 confirmation.\n');
  const pins = {
    product: 'mono-agent-workflow', root, worktree: repo, skillsRoot: skills, baseRef: 'review-base',
    evidenceRoot: evidence, risk: 'standard', critical: null, shipBotMode: 'on-demand', shipBotChecks: [],
    verification: { command: process.execPath, args: ['-e', 'process.exit(0)'] }, workerWritableRoots: [repo],
  };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(root, 'workers.json'), {
    [issue]: { issue, attempt: 1, stage: 'mono-deliver', worktree: repo, packVersion: 'fixture', sourceCommit: 'b'.repeat(40), surfaceRevision: 6, pins: binding, pinsVersion: 0 },
  });

  const reqFile = path.join(scratch, 'request.json');
  const call = value => { atomicJson(reqFile, value); return spawnSync(process.execPath, ['scripts/gate.mjs', 'preflight', '--request', reqFile], { env, encoding: 'utf8' }); };
  const commit = text => { fs.appendFileSync(path.join(repo, 'input.mjs'), text); git('add', 'input.mjs'); git(...author, 'commit', '-q', '-m', text.trim()); return git('rev-parse', 'HEAD'); };
  const at = (tip, n = 1, prRemarks = undefined) => ({
    ...pins, head: tip, collect: false, collectionId: `preflight-collect:${tip}:${n}`, pins: binding,
    workerVerification: { head: tip, exitCode: 0 }, ...(prRemarks ? { prRemarks } : {}),
  });
  const collect = (req, expected) => {
    const pending = call(req);
    assert.equal(pending.status, 2, pending.stdout + pending.stderr);
    for (const { admission } of inFlight(readLedger(root, issue, 1))) recordResult(root, issue, 1, admission, { status: 'done' });
    admitRound(root, issue, 1, req);
    const col = call({ ...req, collect: true });
    assert.equal(col.status, expected, col.stdout + col.stderr);
    return JSON.parse(fs.readFileSync(path.join(evidence, `${req.head}.json`), 'utf8')).receipt;
  };
  const checkShipPasses = (receipt, tip, comment) => {
    const verified = (id, body, atIso, origin = comment.head, observedHeads = comment.observedHeads) => verifiesGreptileFix(receipt,
      { id, source: 'bot', comment: { body }, at: Date.parse(atIso), head: origin, observedHeads }, tip,
      fixed => lateFixReceipt(pins, binding, fixed, { historical: true }));
    assert.equal(verified(comment.id, comment.body, comment.updatedAt, comment.head, comment.observedHeads), true, `verifiesGreptileFix must pass on ${tip}`);
    assert.doesNotThrow(() => evaluateShip(
      { ...sample(), head: tip, checks: sample().checks.map(c => ({ ...c, head: tip })), botComments: [comment] },
      { ...judgment(), head: tip, botRemarks: [{ id: comment.id, commentDigest: botRemarkDigest(comment), outcome: 'fixed', evidence: tip }] },
      { shipBotMode: 'on-demand', botOutcome: 'ответил' }, verified));
  };

  // 1. Initial head + urgent Greptile P1 verified fixed on h2 (round 1, single-pass closed).
  const h1 = commit('export const init = 1;\n');
  setReview(bin, { findings: [] });
  const remarkAt = new Date(Date.now() - 5_000).toISOString();
  const greptileComment = { user: { login: 'greptile-apps[bot]' }, id: 'PRRT_p1_confirm', body: 'P1: null deref on empty payload', head: h1, updatedAt: remarkAt };
  const urgentBot = { id: greptileComment.id, source: 'bot', file: 'input.mjs', line: 1, title: 'P1: null deref', body: greptileComment.body, urgent: true, head: h1 };
  const h2 = commit('export const fixNullDeref = x => x ?? null;\n');
  const r1 = collect(at(h2, 1, [urgentBot]), 0);
  assert.equal(r1.review.outcome, 'clean');
  const f1 = r1.review.record.findings.find(item => item.anchor === `bot ${urgentBot.id}`);
  assert.equal(f1?.status, 'closed');
  checkShipPasses(r1, h2, greptileComment);

  // 2. Subsequent CI commit (round 2) repeating [urgentBot, ciRemark] keeps closed status and passes Ship (including repeat on same SHA).
  const ciRemark1 = { id: 'ci:validate', source: 'ci', file: '(pr)', line: 1, title: 'CI check failed: validate', body: 'validate: FAILURE', urgent: false, head: h2 };
  const h3 = commit('export const fixCi1 = true;\n');
  const r2 = collect(at(h3, 1, [urgentBot, ciRemark1]), 0);
  const f2 = r2.review.record.findings.find(item => item.anchor === `bot ${urgentBot.id}`);
  assert.equal(f2?.status, 'closed', 'P1 must remain closed after CI commit');
  checkShipPasses(r2, h3, greptileComment);
  const r2Repeat = collect(at(h3, 2, [urgentBot, ciRemark1]), 0);
  const f2Repeat = r2Repeat.review.record.findings.find(item => item.anchor === `bot ${urgentBot.id}`);
  assert.equal(f2Repeat?.status, 'closed');
  checkShipPasses(r2Repeat, h3, greptileComment);

  // 3. Subsequent CI commit (round 3) WITHOUT repeating urgentBot in prRemarks ALSO preserves closed status and passes Ship.
  const ciRemark2 = { id: 'ci:lint', source: 'ci', file: '(pr)', line: 1, title: 'CI check failed: lint', body: 'lint: FAILURE', urgent: false, head: h3 };
  const h4 = commit('export const fixCi2 = true;\n');
  const r3 = collect(at(h4, 1, [ciRemark2]), 0);
  const f3 = r3.review.record.findings.find(item => item.anchor === `bot ${urgentBot.id}`);
  assert.equal(f3?.status, 'closed', 'P1 verified status carries across CI heads');
  checkShipPasses(r3, h4, greptileComment);
});

test('MONO-889: failed liveRun on clean head lifts postCleanFreeze so fix head runs a full round and re-freezes once clean', async t => {
  const { postCleanReason, postCleanFreeze } = await import('./gate.mjs');
  const { sha256File } = await import('./orchestrator/command-state.mjs');
  const { admitRound, recordResult, readLedger, inFlight, writeLiveRun } = await import('./review-rounds.mjs');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-889-live-run-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const repo = path.join(scratch, 'repo'), root = path.join(scratch, 'orchestrator'),
    evidence = path.join(scratch, 'evidence'), skills = path.join(scratch, 'skills'), bin = path.join(scratch, 'bin');
  for (const dir of [repo, root, evidence, skills, bin]) fs.mkdirSync(dir);
  const env = { ...process.env, HOME: path.join(scratch, 'home'), PATH: `${bin}:${process.env.PATH}` };
  fs.mkdirSync(env.HOME, { recursive: true });
  recordProductCatalog(scratch, { home: env.HOME, env: {} });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  fs.writeFileSync(path.join(repo, '.gitignore'), '.orchestrator/\n');
  git('init', '-q', '-b', 'mono/mono-889');
  git('add', '.gitignore');
  git(...author, 'commit', '-q', '-m', 'base');
  git('branch', 'review-base');
  fs.mkdirSync(path.join(skills, 'references'), { recursive: true });
  fs.copyFileSync('references/model-policy.md', path.join(skills, 'references/model-policy.md'));
  installReviewClis(bin);
  const ps = path.join(bin, 'ps');
  fs.writeFileSync(ps, '#!/bin/sh\nif [ "$1" = -p ]; then echo fixture-start; else exec /bin/ps "$@"; fi\n', { mode: 0o700 });

  const issue = 'MONO-889', pinsFile = path.join(root, `dispatch/${issue}-a1/pins.json`);
  fs.mkdirSync(path.join(path.dirname(pinsFile), 'snapshot'), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(pinsFile), `snapshot/issue-${issue}.md`), '# MONO-889\n\nLive run unfreezes fix head.\n');
  const pins = {
    product: 'mono-agent-workflow', root, worktree: repo, skillsRoot: skills, baseRef: 'review-base',
    evidenceRoot: evidence, risk: 'standard', critical: null, shipBotMode: 'on-demand', shipBotChecks: [],
    liveRun: true, verification: { command: process.execPath, args: ['-e', 'process.exit(0)'] }, workerWritableRoots: [repo],
  };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(root, 'workers.json'), {
    [issue]: { issue, attempt: 1, stage: 'mono-deliver', worktree: repo, packVersion: 'fixture', sourceCommit: 'b'.repeat(40), surfaceRevision: 6, pins: binding, pinsVersion: 0 },
  });

  const reqFile = path.join(scratch, 'request.json');
  const call = value => { atomicJson(reqFile, value); return spawnSync(process.execPath, ['scripts/gate.mjs', 'preflight', '--request', reqFile], { env, encoding: 'utf8' }); };
  const commit = text => { fs.appendFileSync(path.join(repo, 'input.mjs'), text); git('add', 'input.mjs'); git(...author, 'commit', '-q', '-m', text.trim()); return git('rev-parse', 'HEAD'); };
  const at = (tip, n = 1) => ({
    ...pins, head: tip, collect: false, collectionId: `preflight-collect:${tip}:${n}`, pins: binding,
    workerVerification: { head: tip, exitCode: 0 },
  });
  const recordLive = (tip, outcome, reason = undefined) => writeLiveRun({
    head: tip, outcome, report: `https://linear.app/test/issue/${issue}/fixture#comment-${outcome}-${tip.slice(0, 6)}`, reason,
  }, binding);
  const runRound = (req, expectedCollect) => {
    const pending = call(req);
    assert.equal(pending.status, 2, pending.stdout + pending.stderr);
    for (const { admission } of inFlight(readLedger(root, issue, 1))) recordResult(root, issue, 1, admission, { status: 'done' });
    admitRound(root, issue, 1, req);
    const col = call({ ...req, collect: true });
    assert.equal(col.status, expectedCollect, col.stdout + col.stderr);
    const ver = call(req);
    assert.equal(ver.status, expectedCollect, ver.stdout + ver.stderr);
    return JSON.parse(fs.readFileSync(path.join(evidence, `${req.head}.json`), 'utf8')).receipt;
  };

  // 1. Round 1 reaches clean on h1.
  const h1 = commit('export const v1 = 1;\n');
  setReview(bin, { findings: [] });
  const r1 = runRound(at(h1), 0);
  assert.equal(r1.review.outcome, 'clean');

  // 2. While liveRun is pending (no failed record), a new commit h2 is frozen.
  const h2 = commit('export const v2 = 2;\n');
  const frozenBeforeFail = call(at(h2));
  assert.equal(frozenBeforeFail.status, 1);
  assert.match(frozenBeforeFail.stdout, /clean head .* is final on this contract/);

  // 3. Pure helper checks: non-liveRun pins ignore failed file; liveRunFailed: true lifts freeze.
  assert.equal(postCleanReason({ receipts: [r1], base: r1.base, contractDigest: r1.review.contractDigest, liveRunFailed: true }).reason, 'live-run-failed');
  assert.equal(postCleanFreeze({ receipts: [r1], head: h2, base: r1.base, contractDigest: r1.review.contractDigest, liveRunFailed: true }), null);

  // 4. Host records failed liveRun on h1 -> freeze lifts on h2 and h2 runs a FULL review round (spent: true, not workerFixed).
  recordLive(h1, 'failed', 'crash in live app');
  assert.equal(postCleanReason({ receipts: [r1], base: r1.base, contractDigest: r1.review.contractDigest, pins: { liveRun: false }, binding }).reason, 'frozen');
  assert.equal(postCleanReason({ receipts: [r1], base: r1.base, contractDigest: r1.review.contractDigest, pins, binding }).reason, 'live-run-failed');
  const callsBeforeH2 = reviewCalls(bin).length;
  const r2 = runRound(at(h2), 0);
  assert.equal(r2.review.outcome, 'clean');
  assert.equal(r2.review.spent, true, 'fix head after failed liveRun must run a full review round, never workerFixed');
  assert.ok(reviewCalls(bin).length > callsBeforeH2);

  // 5. Once h2 is clean (with passed or pending liveRun on h2), freeze re-engages on h3.
  recordLive(h2, 'passed');
  const h3 = commit('export const nitAfterClean = 3;\n');
  const refrozen = call(at(h3));
  assert.equal(refrozen.status, 1);
  assert.match(refrozen.stdout, new RegExp(`clean head ${h2} is final on this contract`));
});

test('MONO-889 round 1 regression: an urgent bot remark lifts postCleanFreeze while P2 does not, is closed by the reviewer on the fix head, leaves draft, and re-freezes', async t => {
  const { postCleanReason, postCleanFreeze } = await import('./gate.mjs');
  const { remarkDigest } = await import('./code-review.mjs');
  const { readyBlockers, requestRemark } = await import('./ship-pr.mjs');
  const { sha256File } = await import('./orchestrator/command-state.mjs');
  const { admitRound, recordResult, readLedger, inFlight } = await import('./review-rounds.mjs');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-889-escalated-p2-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const repo = path.join(scratch, 'repo'), root = path.join(scratch, 'orchestrator'),
    evidence = path.join(scratch, 'evidence'), skills = path.join(scratch, 'skills'), bin = path.join(scratch, 'bin');
  for (const dir of [repo, root, evidence, skills, bin]) fs.mkdirSync(dir);
  const env = { ...process.env, HOME: path.join(scratch, 'home'), PATH: `${bin}:${process.env.PATH}` };
  fs.mkdirSync(env.HOME, { recursive: true });
  recordProductCatalog(scratch, { home: env.HOME, env: {} });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  fs.writeFileSync(path.join(repo, '.gitignore'), '.orchestrator/\n');
  git('init', '-q', '-b', 'mono/mono-889-esc');
  git('add', '.gitignore');
  git(...author, 'commit', '-q', '-m', 'base');
  git('branch', 'review-base');
  fs.mkdirSync(path.join(skills, 'references'), { recursive: true });
  fs.copyFileSync('references/model-policy.md', path.join(skills, 'references/model-policy.md'));
  installReviewClis(bin);
  const ps = path.join(bin, 'ps');
  fs.writeFileSync(ps, '#!/bin/sh\nif [ "$1" = -p ]; then echo fixture-start; else exec /bin/ps "$@"; fi\n', { mode: 0o700 });

  const issue = 'MONO-889', pinsFile = path.join(root, `dispatch/${issue}-a1/pins.json`);
  fs.mkdirSync(path.join(path.dirname(pinsFile), 'snapshot'), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(pinsFile), `snapshot/issue-${issue}.md`), '# MONO-889\n\nNo double debit on retry.\n');
  const pins = {
    product: 'mono-agent-workflow', root, worktree: repo, skillsRoot: skills, baseRef: 'review-base',
    evidenceRoot: evidence, risk: 'standard', critical: null, shipBotMode: 'on-demand', shipBotChecks: [],
    verification: { command: process.execPath, args: ['-e', 'process.exit(0)'] }, workerWritableRoots: [repo, path.join(root, 'reports')],
  };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(root, 'workers.json'), {
    [issue]: { issue, attempt: 1, stage: 'mono-deliver', worktree: repo, packVersion: 'fixture', sourceCommit: 'b'.repeat(40), surfaceRevision: 6, pins: binding, pinsVersion: 0 },
  });

  const reqFile = path.join(scratch, 'request.json');
  const call = value => { atomicJson(reqFile, value); return spawnSync(process.execPath, ['scripts/gate.mjs', 'preflight', '--request', reqFile], { env, encoding: 'utf8' }); };
  const commit = text => { fs.appendFileSync(path.join(repo, 'input.mjs'), text); git('add', 'input.mjs'); git(...author, 'commit', '-q', '-m', text.trim()); return git('rev-parse', 'HEAD'); };
  const at = (tip, n = 1, prRemarks = undefined) => ({
    ...pins, head: tip, collect: false, collectionId: `preflight-collect:${tip}:${n}`, pins: binding,
    workerVerification: { head: tip, exitCode: 0 }, ...(prRemarks ? { prRemarks } : {}),
  });
  const runRound = (req, expectedCollect) => {
    const pending = call(req);
    assert.equal(pending.status, 2, pending.stdout + pending.stderr);
    for (const { admission } of inFlight(readLedger(root, issue, 1))) recordResult(root, issue, 1, admission, { status: 'done' });
    admitRound(root, issue, 1, req);
    const col = call({ ...req, collect: true });
    assert.equal(col.status, expectedCollect, col.stdout + col.stderr);
    const ver = call(req);
    assert.equal(ver.status, expectedCollect, ver.stdout + ver.stderr);
    return JSON.parse(fs.readFileSync(path.join(evidence, `${req.head}.json`), 'utf8')).receipt;
  };

  // 1. Round 1 reaches clean on h1.
  const h1 = commit('export const debit = () => charge();\n');
  setReview(bin, { findings: [] });
  const r1 = runRound(at(h1), 0);
  assert.equal(r1.review.outcome, 'clean');

  // 2. A P2 (urgent=false) bot remark leaves h2 frozen.
  const urgentDebit = { id: 'PRRT_debit_1', source: 'bot', file: 'input.mjs', line: 1, title: 'P1: retry may double-charge', body: 'P1: retry may double-charge', urgent: true, head: h1 };
  const p2Debit = { ...urgentDebit, title: 'P2: retry may double-charge', body: 'P2: retry may double-charge', urgent: false };
  const h2 = commit('export const debit = key => chargeOnce(key);\n');
  const after = remark => ({ receipts: [r1], base: r1.base, contractDigest: r1.review.contractDigest, prRemarks: [remark] });
  assert.equal(postCleanReason(after(p2Debit)).reason, 'frozen');
  assert.equal(call(at(h2, 1, [p2Debit])).status, 1, 'P2 stays frozen');

  // 3. The same remark marked urgent lifts the freeze.
  assert.equal(postCleanReason(after(urgentDebit)).reason, 'dangerous-finding');
  assert.equal(postCleanFreeze({ ...after(urgentDebit), head: h2 }), null);

  // 4. Fix head h2 passes preflight, runs a single-pass review round (status=closed), and clears readyBlockers.
  setReview(bin, { findings: [] });
  const r2 = runRound(at(h2, 1, [urgentDebit]), 0);
  assert.equal(r2.review.outcome, 'clean');
  assert.equal(r2.review.spent, true);
  const f2 = r2.review.record.findings.find(item => item.anchor === `bot ${urgentDebit.id}`);
  assert.equal(f2?.status, 'closed', 'the urgent remark must be closed by reviewer on fix head');
  assert.deepEqual(readyBlockers({ head: h2, remarks: [{ ...urgentDebit, digest: remarkDigest(urgentDebit) }], sent: [requestRemark(urgentDebit)] }), []);

  // 5. Once fixed on clean head h2, freeze re-engages on h3 (even if prRemarks still carries the settled remark).
  const h3 = commit('export const nitAfterFix = 1;\n');
  const refrozen = call(at(h3, 1, [urgentDebit]));
  assert.equal(refrozen.status, 1);
  assert.match(refrozen.stdout, new RegExp(`clean head ${h2} is final on this contract`));
});

test('MONO-977: unified change-size module handles exclusions, linguist-generated, binaries, renames, tests, zero lines, and thresholds', async t => {
  const { measureChangeSize, formatSizeLine, tshirtForLines, isTestPath, exclusionCategory } = await import('./change-size.mjs');
  const { extractSizeForecast } = await import('./orchestrator/snapshot.mjs');

  // T-shirt thresholds inclusive: XS<=50, S<=200, M<=500, L<=800, XL<=1000, >1000 «больше XL».
  assert.deepEqual(
    [0, 50, 51, 200, 201, 500, 501, 800, 801, 1000, 1001].map(tshirtForLines),
    ['XS', 'XS', 'S', 'S', 'M', 'M', 'L', 'L', 'XL', 'XL', 'больше XL'],
  );

  // Test path patterns.
  for (const p of ['test/a.js', 'src/tests/b.ts', 'pkg/__tests__/c.mjs', 'App/Tests/Foo.swift', 'src/a.test.js', 'src/b.spec.tsx', 'AppTests.swift', 'pkg/foo_test.go', 'py/test_bar.py']) {
    assert.equal(isTestPath(p), true, p);
  }
  for (const p of ['src/contest.js', 'src/attestation.ts', 'src/app.swift', 'pkg/foo.go', 'py/bar.py']) {
    assert.equal(isTestPath(p), false, p);
  }

  // Known lockfile names and suffixes.
  for (const p of ['yarn.lock', 'Cargo.lock', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'bun.lockb', 'go.sum', 'ios/Package.resolved']) {
    assert.equal(exclusionCategory(p), 'lock', p);
  }
  assert.equal(exclusionCategory('src/__snapshots__/a.js.snap'), 'snapshot');
  assert.equal(exclusionCategory('src/a.snap'), 'snapshot');
  assert.equal(exclusionCategory('src/schema.generated.ts'), 'generated');

  // Forecast parsing from Issue `Зависимости` (ignores fences and other sections).
  assert.equal(extractSizeForecast('# Зависимости\n- Размер: M, около 350 строк, тесты около 40%\n'), 'M');
  assert.equal(extractSizeForecast('# Зависимости\n* **Размер:** XL, неделимая\n'), 'XL');
  assert.equal(extractSizeForecast('# Зависимости\n```text\nРазмер: L\n```\n'), null);
  assert.equal(extractSizeForecast('# Коротко\nРазмер: S\n'), null);
  assert.equal(extractSizeForecast('# Зависимости\n- Причина: доводка\n'), null);

  // Real git repo: exclusions, linguist-generated, binary, rename with small edit, fork-to-head when main advances, zero counted lines.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-change-size-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runGit = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  const put = (rel, content) => { const full = path.join(dir, rel); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, content); };

  runGit('init', '-b', 'main');
  put('.gitattributes', 'gen/** linguist-generated=true\nnotgen/** linguist-generated=false\n');
  put('src/move.js', Array.from({ length: 40 }, (_, i) => `export const line${i} = ${i};`).join('\n') + '\n');
  runGit('add', '.'); runGit('commit', '-m', 'base');
  const base = runGit('rev-parse', 'HEAD');

  // Commit with only excluded & binary files -> 0 counted lines -> XS, «нет строк».
  runGit('checkout', '-b', 'feat');
  put('yarn.lock', 'a\n'.repeat(120));
  put('package-lock.json', '{}\n'.repeat(80));
  put('pnpm-lock.yaml', 'x\n'.repeat(50));
  put('go.sum', 'h\n'.repeat(40));
  put('ios/Package.resolved', 'p\n'.repeat(30));
  put('src/__snapshots__/ui.snap', 's\n'.repeat(60));
  put('src/api.generated.ts', 'g\n'.repeat(90));
  put('gen/schema.ts', 'attr\n'.repeat(70));
  put('assets/icon.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x00]));
  runGit('add', '.'); runGit('commit', '-m', 'excluded only');
  const onlyExcluded = measureChangeSize(dir, base, runGit('rev-parse', 'HEAD'), { forecast: 'S' });
  assert.equal(onlyExcluded.lines, 0);
  assert.equal(onlyExcluded.files, 0);
  assert.equal(onlyExcluded.testShare, null);
  assert.equal(onlyExcluded.actual, 'XS');
  assert.equal(onlyExcluded.excluded.lock, 5);
  assert.equal(onlyExcluded.excluded.snapshot, 1);
  assert.equal(onlyExcluded.excluded.generated, 2);
  assert.equal(onlyExcluded.excluded.binary, 1);
  assert.equal(onlyExcluded.excluded.files, 9);
  assert.equal(formatSizeLine(onlyExcluded), 'Размер: прогноз S, факт 0 строк (тесты: нет строк), XS');

  // Add real code + tests + linguist-generated=false file + rename of 40-line file with 2 changed lines.
  put('src/app.js', 'a\n'.repeat(10));
  put('notgen/keep.ts', 'k\n'.repeat(4));
  put('tests/app.test.js', 't\n'.repeat(10));
  fs.unlinkSync(path.join(dir, 'src/move.js'));
  const renamed = Array.from({ length: 40 }, (_, i) => i === 0 ? 'export const line0 = 999;' : `export const line${i} = ${i};`).join('\n') + '\n';
  put('src/moved.js', renamed);
  runGit('add', '.'); runGit('commit', '-m', 'real changes and rename');
  const featHead = runGit('rev-parse', 'HEAD');

  // Advance main independently: fork-to-head measurement must ignore main's unrelated commit.
  runGit('checkout', 'main');
  put('unrelated-main.js', 'm\n'.repeat(500));
  runGit('add', '.'); runGit('commit', '-m', 'main moves ahead');
  const advancedMain = runGit('rev-parse', 'HEAD');

  const measured = measureChangeSize(dir, advancedMain, featHead, { forecast: 'M' });
  // 10 (app.js) + 4 (notgen/keep.ts) + 10 (tests/app.test.js) + 2 (1 del + 1 add in 40-line rename) = 26 lines, 4 files.
  assert.equal(measured.lines, 26);
  assert.equal(measured.testLines, 10);
  assert.equal(measured.testShare, Math.round((10 / 26) * 100));
  assert.equal(measured.files, 4);
  assert.equal(measured.actual, 'XS');
  assert.deepEqual(measured.reasons, []);
  assert.equal(measured.oversized, false);
  assert.equal(formatSizeLine(measured), 'Размер: прогноз M, факт 26 строк (тесты 38%), XS');

  // Regression 1 (Git 2.39): when `git check-attr --source` fails with exit 129 (unknown option),
  // measureChangeSize falls back to reading `.gitattributes` from the commit tree and keeps exact counts.
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-git239-'));
  t.after(() => fs.rmSync(fakeBin, { recursive: true, force: true }));
  const fakeGit = path.join(fakeBin, 'git');
  fs.writeFileSync(fakeGit, `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    --source=*) echo "error: unknown option 'source'" >&2; exit 129 ;;
  esac
done
exec "${realGit}" "$@"
`, { mode: 0o755 });
  const prevPath = process.env.PATH;
  process.env.PATH = `${fakeBin}${path.delimiter}${prevPath}`;
  try {
    const measuredGit239 = measureChangeSize(dir, advancedMain, featHead, { forecast: 'M' });
    assert.deepEqual(measuredGit239, measured);
    const onlyExcludedGit239 = measureChangeSize(dir, base, runGit('rev-parse', 'feat~1'), { forecast: 'S' });
    assert.deepEqual(onlyExcludedGit239, onlyExcluded);
  } finally {
    process.env.PATH = prevPath;
  }

  // Regression 2: deleting a 1001-line linguist-generated file together with its 1-line .gitattributes
  // evaluates the deleted file against the fork commit's .gitattributes -> 1 line (XS), no warning.
  const delDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-change-size-del-'));
  t.after(() => fs.rmSync(delDir, { recursive: true, force: true }));
  const runDelGit = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: delDir, encoding: 'utf8' }).trim();
  const putDel = (rel, content) => { const full = path.join(delDir, rel); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, content); };
  runDelGit('init', '-b', 'main');
  putDel('.gitattributes', 'gen/big.js linguist-generated\n');
  putDel('gen/big.js', 'line\n'.repeat(1001));
  runDelGit('add', '.'); runDelGit('commit', '-m', 'base with generated file');
  const delBase = runDelGit('rev-parse', 'HEAD');
  fs.unlinkSync(path.join(delDir, 'gen/big.js'));
  fs.unlinkSync(path.join(delDir, '.gitattributes'));
  runDelGit('add', '-A'); runDelGit('commit', '-m', 'delete generated file and .gitattributes');
  const delHead = runDelGit('rev-parse', 'HEAD');

  const delMeasured = measureChangeSize(delDir, delBase, delHead);
  assert.equal(delMeasured.lines, 1);
  assert.equal(delMeasured.files, 1);
  assert.equal(delMeasured.excluded.generated, 1);
  assert.equal(delMeasured.excluded.lines, 1001);
  assert.equal(delMeasured.actual, 'XS');
  assert.deepEqual(delMeasured.reasons, []);
  assert.equal(delMeasured.oversized, false);

  // Also verify deleted-file exclusion works on the Git 2.39 tree fallback.
  process.env.PATH = `${fakeBin}${path.delimiter}${prevPath}`;
  try {
    assert.deepEqual(measureChangeSize(delDir, delBase, delHead), delMeasured);
  } finally {
    process.env.PATH = prevPath;
  }

  // Regression 3: POSIX character classes match Git wildmatch (12 standard POSIX classes work;
  // non-POSIX classes like [:ascii:] and [:word:] never match, even when negated).
  const { evaluateLinguistGenerated } = await import('./change-size.mjs');
  const posixAttrs = {
    '.gitattributes': [
      'gen-[[:digit:]].js linguist-generated',
      'src/[![:digit:]]*.pb.go linguist-generated=true',
      'nonposix-[[:ascii:]].js linguist-generated',
      'nonposix-[[:word:]].js linguist-generated',
      'nonposix-neg-[![:ascii:]].js linguist-generated',
    ].join('\n') + '\n',
  };
  const posixMatched = evaluateLinguistGenerated(
    ['gen-7.js', 'gen-a.js', 'src/foo.pb.go', 'src/9bar.pb.go', 'nonposix-a.js', 'nonposix-a].js', 'nonposix-neg-a.js'],
    posixAttrs,
  );
  assert.deepEqual([...posixMatched].sort(), ['gen-7.js', 'src/foo.pb.go']);
});

test('MONO-739: readShipSnapshot ignores inactive or GitHub-unenforced ruleset checks while keeping enforced ones', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-739-gh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scenarioFile = path.join(dir, 'scenario.json');
  fs.writeFileSync(path.join(dir, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const s = JSON.parse(fs.readFileSync(${JSON.stringify(scenarioFile)}, 'utf8'));
const args = process.argv.slice(2);
const send = v => { process.stdout.write(JSON.stringify(v) + '\\n'); process.exit(0); };
const fail = (status, msg) => { process.stdout.write(JSON.stringify({ status: String(status), message: msg }) + '\\n'); process.stderr.write('gh: ' + msg + ' (HTTP ' + status + ')\\n'); process.exit(1); };
const query = args.find(a => a.startsWith('query=')) || '';
if (args.includes('user')) send({ login: 'worker' });
if (args.includes('--slurp')) send([[]]);
const rulesetArg = args.find(a => /\\/rulesets\\/\\d+$/.test(a));
if (rulesetArg) {
  const id = rulesetArg.split('/').at(-1);
  const entry = (s.rulesets || {})[id];
  if (!entry) fail(404, 'Not Found');
  if (entry.status) fail(entry.status, 'ruleset error');
  send(entry);
}
if (args.some(a => a.includes('/rules/branches/'))) send(s.rules || []);
if (query.includes('statusCheckRollup')) send({ data: { repository: { object: { committedDate: '2026-12-12T00:00:00Z', statusCheckRollup: { contexts: { nodes: s.checks || [], pageInfo: { hasNextPage: false, endCursor: null } } } } } } });
if (query.includes('timelineItems')) send({ data: { repository: { pullRequest: { timelineItems: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
if (query.includes('reviewThreads')) send({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } });
send({ data: { repository: { pullRequest: s.pr } } });
`, { mode: 0o755 });
  const prevPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${prevPath}`;
  t.after(() => { process.env.PATH = prevPath; });

  const basePr = (overrides = {}) => ({
    headRefOid: head, createdAt: '2026-12-12T00:00:00Z', state: 'OPEN', isDraft: false,
    author: { login: 'worker' }, mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE',
    baseRefName: 'main', baseRefOid: 'b'.repeat(40),
    baseRef: { branchProtectionRule: null }, ...overrides,
  });
  const staleRules = [{
    type: 'required_status_checks', ruleset_id: 19054929, ruleset_source_type: 'Repository', ruleset_source: 'owner/shop',
    parameters: { required_status_checks: [{ context: 'Verify' }, { context: 'Subscription DB gate' }] },
  }];
  const shopChecks = [
    { __typename: 'CheckRun', name: 'Можно вливать', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { commit: { oid: head }, app: { slug: 'github-actions' } } },
    { __typename: 'CheckRun', name: 'Greptile Review', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { commit: { oid: head }, app: { slug: 'greptile-apps' } } },
  ];

  // 1. Shop scenario: active ruleset on a plan where GitHub does not enforce it (CLEAN + completed CI, stale checks absent).
  fs.writeFileSync(scenarioFile, JSON.stringify({
    pr: basePr(), rules: staleRules, rulesets: { 19054929: { id: 19054929, name: 'main-required-checks', enforcement: 'active' } }, checks: shopChecks,
  }));
  const shopSnap = readShipSnapshot('owner/shop', 1109);
  assert.deepEqual(shopSnap.requiredChecks, []);
  assert.deepEqual(shopSnap.rules.unenforcedChecks.map(item => item.name), ['Verify', 'Subscription DB gate']);
  assert.equal(evaluateShip(shopSnap, judgment(), { botChecks: ['Greptile Review'] }), 'all ship conditions satisfied');

  // 2. Inactive ruleset (evaluate / disabled) is excluded even if PR is BLOCKED for another reason.
  for (const enforcement of ['evaluate', 'disabled']) {
    fs.writeFileSync(scenarioFile, JSON.stringify({
      pr: basePr({ mergeStateStatus: 'BLOCKED' }), rules: staleRules,
      rulesets: { 19054929: { id: 19054929, name: 'main-required-checks', enforcement } }, checks: shopChecks,
    }));
    const snap = readShipSnapshot('owner/shop', 1109);
    assert.deepEqual(snap.requiredChecks, [], enforcement);
    assert.ok(snap.rules.unenforcedChecks.every(item => item.reason.includes(enforcement)));
  }

  // 3. Genuinely enforced active ruleset (BLOCKED/UNKNOWN when check absent) MUST stay required and wait.
  for (const state of ['BLOCKED', 'UNKNOWN']) {
    fs.writeFileSync(scenarioFile, JSON.stringify({
      pr: basePr({ mergeStateStatus: state, mergeable: state === 'UNKNOWN' ? 'UNKNOWN' : 'MERGEABLE' }),
      rules: staleRules, rulesets: { 19054929: { id: 19054929, enforcement: 'active' } }, checks: shopChecks,
    }));
    const snap = readShipSnapshot('owner/shop', 1109);
    assert.deepEqual(snap.requiredChecks, ['Verify', 'Subscription DB gate']);
    assert.throws(() => evaluateShip(snap, judgment(), { botChecks: ['Greptile Review'] }), err => err.constructor.name === 'ShipPending');
  }

  // 4. Never drop ruleset checks on a draft PR, while a CI check is still pending, when only bot checks ran,
  // or when the check comes from classic branchProtectionRule.
  const keepCases = [
    ['draft PR', { pr: basePr({ isDraft: true }), checks: shopChecks }],
    ['pending CI check', { pr: basePr(), checks: [...shopChecks, { __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: null, checkSuite: { commit: { oid: head }, app: { slug: 'github-actions' } } }] }],
    ['only bot checks', { pr: basePr(), checks: [shopChecks[1]] }],
    ['classic branch protection', { pr: basePr({ baseRef: { branchProtectionRule: { requiredStatusCheckContexts: ['Verify'] } } }), checks: shopChecks }],
  ];
  for (const [label, extra] of keepCases) {
    fs.writeFileSync(scenarioFile, JSON.stringify({
      rules: staleRules, rulesets: { 19054929: { id: 19054929, enforcement: 'active' } }, ...extra,
    }));
    const snap = readShipSnapshot('owner/shop', 1109);
    assert.ok(snap.requiredChecks.includes('Verify'), label);
  }

  // 5. Ruleset metadata 403/404 falls back safely; 500 fails closed as retryable ShipPending.
  for (const status of [403, 404]) {
    fs.writeFileSync(scenarioFile, JSON.stringify({
      pr: basePr(), rules: staleRules, rulesets: { 19054929: { status } }, checks: shopChecks,
    }));
    const snap = readShipSnapshot('owner/shop', 1109);
    assert.deepEqual(snap.requiredChecks, []);
    fs.writeFileSync(scenarioFile, JSON.stringify({
      pr: basePr({ mergeStateStatus: 'BLOCKED' }), rules: staleRules, rulesets: { 19054929: { status } }, checks: shopChecks,
    }));
    assert.deepEqual(readShipSnapshot('owner/shop', 1109).requiredChecks, ['Verify', 'Subscription DB gate']);
  }
  fs.writeFileSync(scenarioFile, JSON.stringify({
    pr: basePr(), rules: staleRules, rulesets: { 19054929: { status: 500 } }, checks: shopChecks,
  }));
  assert.throws(() => readShipSnapshot('owner/shop', 1109), err => err.constructor.name === 'ShipPending' && /HTTP 500/.test(err.message));

  // 6. Mixed rulesets: evaluate + active naming the same check keeps it required when BLOCKED, and does not list it in unenforcedChecks.
  fs.writeFileSync(scenarioFile, JSON.stringify({
    pr: basePr({ mergeStateStatus: 'BLOCKED' }),
    rules: [
      { type: 'required_status_checks', ruleset_id: 1, parameters: { required_status_checks: [{ context: 'Verify' }] } },
      { type: 'required_status_checks', ruleset_id: 2, parameters: { required_status_checks: [{ context: 'Verify' }] } },
    ],
    rulesets: { 1: { id: 1, enforcement: 'evaluate' }, 2: { id: 2, enforcement: 'active' } },
    checks: shopChecks,
  }));
  const mixedSnap = readShipSnapshot('owner/shop', 1109);
  assert.deepEqual(mixedSnap.requiredChecks, ['Verify']);
  assert.equal(mixedSnap.rules.unenforcedChecks, undefined);
  assert.throws(() => evaluateShip(mixedSnap, judgment(), { botChecks: ['Greptile Review'] }),
    err => err.constructor.name === 'ShipPending' && /required check Verify absent or pending \(not among current CI checks on head\)/.test(err.message));

  // 7. UNSTABLE PR due to failed bot check still drops unenforced ruleset checks, while unwaived failed CI still fails.
  const unstableChecks = [
    shopChecks[0],
    { __typename: 'CheckRun', name: 'Greptile Review', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { commit: { oid: head }, app: { slug: 'greptile-apps' } } },
  ];
  fs.writeFileSync(scenarioFile, JSON.stringify({
    pr: basePr({ mergeStateStatus: 'UNSTABLE' }), rules: staleRules,
    rulesets: { 19054929: { id: 19054929, enforcement: 'active' } }, checks: unstableChecks,
  }));
  const unstableSnap = readShipSnapshot('owner/shop', 1109);
  assert.deepEqual(unstableSnap.requiredChecks, []);
  assert.equal(evaluateShip(unstableSnap, judgment(), { botChecks: ['Greptile Review'], botOutcome: 'ответил' }), 'all ship conditions satisfied');

  // 8. Unknown or empty enforcement strings fail closed when GitHub reports BLOCKED.
  for (const enforcement of ['', 'unknown']) {
    fs.writeFileSync(scenarioFile, JSON.stringify({
      pr: basePr({ mergeStateStatus: 'BLOCKED' }), rules: staleRules,
      rulesets: { 19054929: { id: 19054929, enforcement } }, checks: shopChecks,
    }));
    assert.deepEqual(readShipSnapshot('owner/shop', 1109).requiredChecks, ['Verify', 'Subscription DB gate']);
  }

  // 9. Custom bot check in policy.botChecks never counts as CI: neither readShipSnapshot({ botChecks })
  // nor readShipSnapshot() + evaluateShip/advanceBotWait({ botChecks }) drops absent ruleset checks without a CI run.
  const customBotCheck = { __typename: 'CheckRun', name: 'Custom Review', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { commit: { oid: head }, app: { slug: 'custom-bot' } } };
  fs.writeFileSync(scenarioFile, JSON.stringify({
    pr: basePr(), rules: staleRules, rulesets: { 19054929: { id: 19054929, enforcement: 'active' } }, checks: [customBotCheck],
  }));
  const withBotHint = readShipSnapshot('owner/shop', 1109, Infinity, null, { botChecks: ['Custom Review'] });
  assert.deepEqual(withBotHint.requiredChecks, ['Verify', 'Subscription DB gate']);
  const withoutBotHint = readShipSnapshot('owner/shop', 1109);
  assert.throws(() => evaluateShip(withoutBotHint, judgment(), { botChecks: ['Custom Review'] }),
    err => err.constructor.name === 'ShipPending' && /required check Verify absent or pending/.test(err.message));

  // Once a real CI check completes alongside the custom bot, unenforced ruleset checks stay excluded.
  fs.writeFileSync(scenarioFile, JSON.stringify({
    pr: basePr(), rules: staleRules, rulesets: { 19054929: { id: 19054929, enforcement: 'active' } }, checks: [shopChecks[0], customBotCheck],
  }));
  const withCiAndCustomBot = readShipSnapshot('owner/shop', 1109);
  assert.equal(evaluateShip(withCiAndCustomBot, judgment(), { botChecks: ['Custom Review'] }), 'all ship conditions satisfied');

  // 10. Overlapping inactive + active ruleset naming the same check retains pr-unenforced kind,
  // so custom policy.botChecks without a CI run still restores it to ShipPending.
  fs.writeFileSync(scenarioFile, JSON.stringify({
    pr: basePr(),
    rules: [
      { type: 'required_status_checks', ruleset_id: 1, parameters: { required_status_checks: [{ context: 'Verify' }] } },
      { type: 'required_status_checks', ruleset_id: 2, parameters: { required_status_checks: [{ context: 'Verify' }] } },
    ],
    rulesets: { 1: { id: 1, enforcement: 'evaluate' }, 2: { id: 2, enforcement: 'active' } },
    checks: [customBotCheck],
  }));
  const overlapNoHint = readShipSnapshot('owner/shop', 1109);
  assert.equal(overlapNoHint.rules.unenforcedChecks[0].kind, 'pr-unenforced');
  assert.throws(() => evaluateShip(overlapNoHint, judgment(), { botChecks: ['Custom Review'] }),
    err => err.constructor.name === 'ShipPending' && /required check Verify absent or pending/.test(err.message));
  const overlapWithHint = readShipSnapshot('owner/shop', 1109, Infinity, null, { botChecks: ['Custom Review'] });
  assert.deepEqual(overlapWithHint.requiredChecks, ['Verify']);
});

test('MONO-633: Ship excludes Greptile app checks while keeping non-Greptile checks gated', () => {
  const now = 1_000_000;
  const ci = { __typename: 'CheckRun', name: 'ci', head, status: 'COMPLETED', conclusion: 'SUCCESS',
    completedAt: new Date(now - 10_000).toISOString(), checkSuite: { app: { slug: 'github-actions' } } };
  const greptileSecurity = {
    __typename: 'CheckRun', name: 'Greptile Security Review', head, status: 'COMPLETED',
    conclusion: 'FAILURE', completedAt: new Date(now - 5_000).toISOString(),
    checkSuite: { app: { slug: 'greptile-apps' } },
  };
  const s = sample();
  s.checks = [ci, greptileSecurity];
  s.requiredChecks = ['ci'];
  s.mergeStateStatus = 'UNSTABLE';
  for (const shipBotMode of ['on-demand', 'none', 'own']) {
    assert.equal(evaluateShip(s, null, { shipBotMode, botChecks: ['Greptile Review', 'Greptile Security Review'] }),
      'all ship conditions satisfied');
  }
  const byAppId = { ...s, checks: [ci, { ...greptileSecurity, name: 'Custom Greptile Check', checkSuite: { app: { id: 867647 } } }] };
  assert.equal(evaluateShip(byAppId, null, { shipBotMode: 'on-demand', botChecks: ['Custom Greptile Check'] }),
    'all ship conditions satisfied');
  const pendingNonGreptile = { __typename: 'CheckRun', name: 'Greptile Security Review', head, status: 'IN_PROGRESS',
    conclusion: null, checkSuite: { app: { slug: 'github-actions' } } };
  const sameName = { ...s, checks: [ci, { ...greptileSecurity, conclusion: 'SUCCESS' }, pendingNonGreptile], mergeStateStatus: 'CLEAN' };
  assert.throws(() => evaluateShip(sameName, null, { shipBotMode: 'on-demand' }), /pending/);
});

test('MONO-792: only a prior Ship fix can use a clean receipt behind a failed host run', async t => {
  const { lateFixReceipt } = await import('./gate.mjs');
  const { atomicJson } = await import('./runtime.mjs');
  const { verifiesGreptileFix } = await import('./late-pr-remarks.mjs');
  const { prRemarkFindings } = await import('./code-review.mjs');
  const evidenceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-fix-')));
  t.after(() => fs.rmSync(evidenceRoot, { recursive: true, force: true }));
  const pins = { evidenceRoot, hostVerification: true }, entries = { file: '/dispatch/test-a1/pins.json', digest: digest('pins') };
  const old = 'b'.repeat(40), fixed = 'c'.repeat(40);
  const remark = { id: 'B1', head: old, source: 'bot', file: '(pr)', line: 1, title: 'Bug', body: 'P1 bug', urgent: true };
  const [finding] = prRemarkFindings([remark]);
  const record = { findings: [{ ...finding, status: 'closed', unchecked: false, lastCheckedHead: fixed }],
    rounds: [{ number: 2, head: fixed, findingKeys: [finding.key] }] };
  const store = (n, exitCode) => atomicJson(path.join(evidenceRoot, 'history', n + '.json'), { receipt: {
    producer: REVIEW_PRODUCER, pins: entries, collectionId: 'collection-' + n, recordedAt: new Date(n * 1000).toISOString(),
    head: fixed, base: old, consistency: { passed: true, error: null }, risk: 'risky', prRemarks: [remark],
    verification: { host: true, exitCode, head: fixed }, review: { outcome: 'clean', spent: true, round: 2, record }
  } });
  store(1, 0);
  store(2, 0);
  assert.equal(lateFixReceipt(pins, entries, fixed).collectionId, 'collection-2');
  store(3, 1);
  assert.equal(lateFixReceipt(pins, entries, fixed), null, 'Deploy, fixed publication and current remarks use only the latest collection');
  const previous = sha => lateFixReceipt(pins, entries, sha, { historical: true });
  const current = { head, prRemarks: [{ source: 'ci' }], review: { record } };
  assert.equal(verifiesGreptileFix(current, { ...remark, at: 0, comment: remark }, head, previous), true);
  assert.equal(previous(fixed).collectionId, 'collection-2');
  atomicJson(hostRunMarker(evidenceRoot, 'collection-2'), {});
  assert.equal(previous(fixed).collectionId, 'collection-1');
});

for (const kind of ['inline', 'review', 'issue comment']) test('MONO-792: Ship rejects a forged origin for ' + kind, async () => {
  const { verifiesGreptileFix } = await import('./late-pr-remarks.mjs');
  const { prRemarkFindings } = await import('./code-review.mjs');
  const origin = 'c'.repeat(40), earlier = 'd'.repeat(40), id = 'urgent', body = 'P1\nData loss';
  const user = { login: 'greptile-apps[bot]' }, at = '2026-12-12T10:00:00Z';
  function run(actual, claimed, observedOverride, follows = () => true) {
    const snapshot = sample(), j = judgment();
    const input = { id, head: claimed, body, source: 'bot', file: '(pr)', line: 1, title: 'P1', urgent: true };
    const [finding] = prRemarkFindings([input]);
    const receipt = { head, recordedAt: '2026-12-12T11:00:00Z', prRemarks: [input], review: {
      outcome: 'clean', spent: true, record: { rounds: [{ number: 1, head, findingKeys: [finding.key] }],
        findings: [{ ...finding, lastCheckedHead: head, status: 'closed', unchecked: false }] } } };
    if (kind === 'inline') {
      snapshot.threads = [{ id, isResolved: true, comments: [{ id: 'C', author: user, body, publishedAt: at },
        { id: 'reply', body: '<!-- mono:ship --> fixed', publishedAt: at }] }];
      snapshot.inlineComments = [{ node_id: 'C', original_commit_id: actual, commit_id: head }];
      j.closures.push({ threadId: id, replyId: 'reply' });
    } else {
      const comment = { id, body, user, createdAt: at, head: actual,
        ...(kind === 'issue comment' ? { observedHeads: observedOverride ?? [actual, head] } : {}) };
      snapshot.botComments.push(comment);
      j.botRemarks.push({ id, outcome: 'fixed', commentDigest: botRemarkDigest(comment), evidence: 'checked' });
    }
    return evaluateShip(snapshot, j, { shipBotMode: 'on-demand' }, (key, text, time, sourceHead, observedHeads) =>
      verifiesGreptileFix(receipt, { id: key, source: 'bot', comment: { body: text }, at: Date.parse(time), head: sourceHead, observedHeads }, head, () => null, follows));
  }
  assert.throws(() => run(head, earlier), /needs a reviewed fix/);
  assert.throws(() => run(origin, earlier), /needs a reviewed fix/);
  if (kind === 'issue comment') {
    assert.throws(() => run(origin, origin, [origin]), /needs a reviewed fix/, 'unobserved fix head must be rejected');
  } else {
    assert.throws(() => run(origin, origin, undefined, () => false), /needs a reviewed fix/, 'non-following fix head must be rejected');
  }
  assert.doesNotThrow(() => run(origin, origin));
});

test('S9: preflight refuses unregistered root and live peer-catalog grants overlapping evidence', async t => {
  const { atomicJson } = await import('./runtime.mjs');
  const { sha256File } = await import('./orchestrator/command-state.mjs');
  const { preflightGate } = await import('./gate.mjs');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-s9-gate-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const catalogA = path.join(scratch, 'catalog-a'), catalogB = path.join(scratch, 'catalog-b');
  const root = path.join(catalogA, 'product-a'), peerRoot = path.join(catalogB, 'product-b');
  const repo = path.join(scratch, 'repo'), evidence = path.join(scratch, 'evidence'), skills = path.join(scratch, 'skills');
  for (const dir of [root, peerRoot, repo, evidence, skills]) fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'app.mjs'), 'export const x = 1;\n');
  git('add', '.'); git(...author, 'commit', '-q', '-m', 'base');
  const tip = git('rev-parse', 'HEAD');
  const pinsFile = path.join(root, 'dispatch/MONO-1-a1/pins.json');
  const pins = {
    product: 'product-a', root, worktree: repo, skillsRoot: skills, baseRef: 'main',
    evidenceRoot: evidence, risk: 'standard', critical: null,
    verification: { command: process.execPath, args: ['-e', 'process.exit(0)'] }, workerWritableRoots: [repo],
  };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(root, 'workers.json'), {
    'MONO-1': { issue: 'MONO-1', attempt: 1, stage: 'mono-deliver', worktree: repo, packVersion: 'fixture', sourceCommit: tip, surfaceRevision: 6, pins: binding, pinsVersion: 0 },
  });
  const req = { ...pins, head: tip, collect: false, collectionId: `preflight-collect:${tip}:1`, pins: binding, workerVerification: { head: tip, exitCode: 0 } };
  // Unregistered product catalog is rejected immediately before reading receipts.
  await assert.rejects(preflightGate(req), /--root is not in product catalog list/);
  // Once catalogA and catalogB are registered, a live attempt in catalogB granting write access
  // to evidenceRoot blocks product-a preflight.
  registerFixtureCatalog(catalogA, { t });
  registerFixtureCatalog(catalogB, { t });
  atomicJson(path.join(peerRoot, 'workers.json'), {
    'PEER-9': { issue: 'PEER-9', attempt: 1 },
  });
  atomicJson(path.join(peerRoot, 'dispatch/PEER-9-a1/pins.json'), {
    root: peerRoot, worktree: path.join(scratch, 'peer-tree'), workerWritableRoots: [evidence],
  });
  await assert.rejects(preflightGate(req), /evidenceRoot must be outside/);
});

test('MONO-1102: host verification runs in parallel with review on non-Mono hostVerification repos and aborts review fast on host failure', async t => {
  const { atomicJson, resolveModelRoutes } = await import('./runtime.mjs');
  const { sha256File } = await import('./orchestrator/command-state.mjs');
  const { admitRound, openHostRun, recordResult } = await import('./review-rounds.mjs');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1102-host-par-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const pack = fixturePack();
  const repo = path.join(scratch, 'repo'), root = path.join(scratch, 'control'), evidence = path.join(scratch, 'evidence');
  for (const dir of [repo, root, evidence]) fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'app.swift'), 'let x = 1\n');
  git('add', '.'); git(...author, 'commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'mono/notes-1102');
  const modelRoutes = resolveModelRoutes(repo, base, 'worker-default', { packRoot: pack, skillsRoot: pack });
  const pinsDir = path.join(root, 'dispatch/NOTES-1102-a1');
  const snapshotDir = path.join(pinsDir, 'snapshot');
  fs.mkdirSync(snapshotDir, { recursive: true });
  fs.writeFileSync(path.join(snapshotDir, 'issue-NOTES-1102.md'), '# NOTES-1102\n\nParallel host verification and review.\n');
  const pinsFile = path.join(pinsDir, 'pins.json');
  const verification = { command: process.execPath, args: ['-e', 'process.exit(0)'] };
  const pins = {
    product: 'notes-fixture', root, worktree: repo, branch: 'mono/notes-1102', base, baseRef: 'main',
    packRoot: pack, skillsRoot: pack, packVersion: 'fixture', sourceCommit: base, surfaceRevision: 6,
    evidenceRoot: evidence, risk: 'standard', critical: null, modelRoutes, shipRepo: 'owner/notes',
    verification, workerWritableRoots: [repo], hostVerification: true,
  };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(root, 'workers.json'), {
    'NOTES-1102': {
      issue: 'NOTES-1102', attempt: 1, stage: 'mono-deliver', worktree: repo, branch: pins.branch,
      packRoot: pack, skillsRoot: pack, packVersion: 'fixture', sourceCommit: base, surfaceRevision: 6,
      workerWritableRoots: [repo], pins: binding, pinsVersion: 0,
    },
  });
  const makeReq = (head, n = 1) => ({
    product: pins.product, collectionId: `preflight-collect:${head}:${n}`, root, worktree: repo, head,
    packRoot: pack, skillsRoot: pack, packVersion: 'fixture', sourceCommit: base, surfaceRevision: 6,
    baseRef: 'main', evidenceRoot: evidence, verification, risk: 'standard', critical: null,
    modelRoutes, workerWritableRoots: [repo], pins: binding, collect: true,
  });

  // 1. Failing host verification aborts the concurrently started review without spending a round.
  fs.writeFileSync(path.join(repo, 'app.swift'), 'let x = 2\n');
  git('add', '.'); git(...author, 'commit', '-q', '-m', 'broken');
  const hFail = git('rev-parse', 'HEAD');
  const reqFail = makeReq(hFail, 1);
  const admFail = admitRound(root, 'NOTES-1102', 1, reqFail);
  let aborted = false;
  let reviewFinished = false;
  const failStart = Date.now();
  await assert.rejects(
    () => verifyPreflight(reqFail, null, false, {
      runHostVerification: async (spec, _repo, head, ev, cid, pf, onMarker) => {
        openHostRun(ev, cid, pf, { sandboxed: true, onOpen: onMarker });
        const log = path.join(ev, 'verification', `${cid.replace(/[^A-Za-z0-9.-]+/g, '-')}.log`);
        fs.writeFileSync(log, 'FAIL swift test\n');
        return { command: spec.command, args: spec.args, host: true, head, exitCode: 1, log, tail: 'FAIL swift test' };
      },
      runReviewRound: async (_input, { signal }) => new Promise(resolve => {
        signal?.addEventListener('abort', () => { aborted = true; }, { once: true });
        setTimeout(() => { reviewFinished = true; resolve({ outcome: 'clean', findings: [], failures: [], unreviewedFiles: [], costs: [] }); }, 30_000).unref?.();
      }),
    }),
    /verification failed on this head on the host \(exit 1\)/,
  );
  recordResult(root, 'NOTES-1102', 1, admFail, { status: 'done' });
  assert.equal(aborted, true, 'failing host verification must abort parallel review immediately');
  assert.equal(reviewFinished, false, 'failing host verification must not wait for review');
  assert.ok(Date.now() - failStart < 15_000, 'fail-fast host refusal must not wait on review timer');
  const failReceipt = JSON.parse(fs.readFileSync(path.join(evidence, `${hFail}.json`), 'utf8')).receipt;
  assert.equal(failReceipt.review.outcome, 'refused');
  assert.equal(failReceipt.review.spent, false);

  // 2. Passing host verification and review overlap concurrently and reuse the parallel review result once.
  fs.writeFileSync(path.join(repo, 'app.swift'), 'let x = 3\n');
  git('add', '.'); git(...author, 'commit', '-q', '-m', 'fixed');
  const hPass = git('rev-parse', 'HEAD');
  const reqPass = makeReq(hPass, 1);
  const admPass = admitRound(root, 'NOTES-1102', 1, reqPass);
  let releaseHost;
  const hostBarrier = new Promise(resolve => { releaseHost = resolve; });
  let hostFinished = false;
  let reviewSawHostOpen = false;
  let reviewCount = 0;
  let hostStart = 0, hostEnd = 0, revStart = 0, revEnd = 0;
  const passResult = await verifyPreflight(reqPass, null, false, {
    runHostVerification: async (spec, _repo, head, ev, cid, pf, onMarker) => {
      hostStart = Date.now();
      openHostRun(ev, cid, pf, { sandboxed: true, onOpen: onMarker });
      await hostBarrier;
      await new Promise(resolve => setTimeout(resolve, 60));
      const log = path.join(ev, 'verification', `${cid.replace(/[^A-Za-z0-9.-]+/g, '-')}.log`);
      fs.writeFileSync(log, 'PASS swift test\n');
      hostFinished = true;
      hostEnd = Date.now();
      return { command: spec.command, args: spec.args, host: true, head, exitCode: 0, log, tail: 'PASS swift test' };
    },
    runReviewRound: async () => {
      reviewCount += 1;
      revStart = Date.now();
      reviewSawHostOpen = !hostFinished;
      releaseHost();
      await new Promise(resolve => setTimeout(resolve, 80));
      revEnd = Date.now();
      return { outcome: 'clean', findings: [], failures: [], unreviewedFiles: [], costs: [] };
    },
  });
  recordResult(root, 'NOTES-1102', 1, admPass, { status: 'done' });
  assert.equal(reviewSawHostOpen, true, 'review must start concurrently while host verification is still running');
  assert.equal(reviewCount, 1, 'parallel review result must be reused without a second review pass');
  assert.ok(Math.max(hostStart, revStart) < Math.min(hostEnd, revEnd),
    `host (${hostStart}-${hostEnd}) and review (${revStart}-${revEnd}) must overlap concurrently`);
  assert.match(passResult.reason, /review clean \(round 1 of 1\) and host verification verified on head/);
});

test('MONO-1424: end-to-end environment retry via real gate.mjs publishRequest and collector cooldown before admission', async t => {
  const { resolveModelRoutes } = await import('./runtime.mjs');
  const { sha256File, recordReviewRetry } = await import('./orchestrator/command-state.mjs');
  const rounds = await import('./review-rounds.mjs');
  const { collectOnce } = await import('./orchestrator/collector.mjs');
  assert.equal(typeof rounds.environmentRetryDeadline, 'function', 'environmentRetryDeadline must be exported from review-rounds.mjs');
  assert.equal(typeof rounds.environmentRetryAt, 'function', 'environmentRetryAt must be exported from review-rounds.mjs');

  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1424-e2e-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const pack = fixturePack();
  const repo = path.join(scratch, 'repo'), root = path.join(scratch, 'control'), evidence = path.join(scratch, 'evidence'), bin = path.join(scratch, 'bin');
  for (const dir of [repo, root, evidence, path.join(root, 'reports')]) fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'app.mjs'), 'export const v = 0;\n');
  git('add', '.'); git(...author, 'commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'mono/mayak-1424');
  const commit = text => { fs.appendFileSync(path.join(repo, 'app.mjs'), text); git('add', 'app.mjs'); git(...author, 'commit', '-q', '-m', text.trim()); return git('rev-parse', 'HEAD'); };
  const h1 = commit('export const a = 1;\n');

  const modelRoutes = resolveModelRoutes(repo, base, 'worker-default', { packRoot: pack, skillsRoot: pack });
  const verification = { command: process.execPath, args: ['-e', 'process.exit(0)'] };
  const oldPath = process.env.PATH;
  installReviewClis(bin, { packRoot: pack, failRole: 'network', findings: [], verdict: reviewVerdict() });
  process.env.PATH = `${bin}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });
  const gateScript = path.join(pack, 'scripts/gate.mjs');
  const workersFile = path.join(root, 'workers.json');
  const setupIssue = (issue, tip) => {
    const pinsDir = path.join(root, `dispatch/${issue}-a1`);
    fs.mkdirSync(path.join(pinsDir, 'snapshot'), { recursive: true });
    fs.writeFileSync(path.join(pinsDir, `snapshot/issue-${issue}.md`), `# ${issue}\n\nAuto retry.\n`);
    const pinsFile = path.join(pinsDir, 'pins.json');
    const pins = {
      product: 'mayak-fixture', root, worktree: repo, branch: 'mono/mayak-1424', base, baseRef: 'main',
      packRoot: pack, skillsRoot: pack, packVersion: 'fixture', sourceCommit: base, surfaceRevision: 6,
      evidenceRoot: evidence, risk: 'standard', critical: null, modelRoutes, shipRepo: 'owner/mayak',
      verification, workerWritableRoots: [repo],
    };
    atomicJson(pinsFile, pins);
    const binding = { file: pinsFile, digest: sha256File(pinsFile) };
    const workers = fs.existsSync(workersFile) ? JSON.parse(fs.readFileSync(workersFile, 'utf8')) : {};
    workers[issue] = {
      issue, attempt: 1, stage: 'mono-deliver', worktree: repo, branch: pins.branch,
      packRoot: pack, skillsRoot: pack, packVersion: 'fixture', sourceCommit: base, surfaceRevision: 6,
      workerWritableRoots: [repo], pins: binding, pinsVersion: 0,
    };
    atomicJson(workersFile, workers);
    atomicJson(path.join(root, `reports/${issue}-mono-deliver.json`), {
      issue, stage: 'mono-deliver', attempt: 1, sequence: 1, phase: 'code', kind: 'phase',
      head: tip, packVersion: 'fixture', sourceCommit: base, surfaceRevision: 6,
      phase_result: 'in-progress', capsule: { phase: 'code', head: tip, decisions: [], writable_roots: [repo] },
    });
    const roundFile = path.join(root, 'reports', rounds.roundRequestName(issue, 1));
    const reqFor = (sha, n) => ({
      product: pins.product, collectionId: `preflight-collect:${sha}:${n}`, root, worktree: repo, head: sha,
      packRoot: pack, skillsRoot: pack, packVersion: 'fixture', sourceCommit: base, surfaceRevision: 6,
      baseRef: 'main', evidenceRoot: evidence, verification, risk: 'standard', critical: null,
      modelRoutes, workerWritableRoots: [repo], pins: binding, collect: false,
      workerVerification: { head: sha, exitCode: 0 },
    });
    const callGate = req => {
      const file = path.join(scratch, `${issue}-${req.collectionId.replace(/[^a-z0-9]+/gi, '-')}.json`);
      atomicJson(file, req);
      return spawnSync(process.execPath, [gateScript, 'preflight', '--request', file], { encoding: 'utf8', env: process.env });
    };
    const publishViaGate = req => {
      const res = callGate(req);
      assert.equal(res.status, 2, `expected exit 2 publishRequest: ${res.stdout}${res.stderr}`);
      const parsed = JSON.parse(res.stdout.trim().split('\n').at(-1));
      assert.ok(parsed.publishRequest, 'gate must return publishRequest');
      atomicJson(roundFile, { issue, attempt: 1, request: parsed.publishRequest });
      return parsed.publishRequest;
    };
    return { pinsDir, opts: { root, issue, attempt: 1 }, reqFor, callGate, publishViaGate, ledger: () => rounds.readLedger(root, issue, 1) };
  };

  // 1. Two environment failures -> 3rd publishRequest -> held without ledger entry -> runs at 5m -> clean round 1.
  const a1 = setupIssue('MAYAK-1424', h1);
  a1.publishViaGate(a1.reqFor(h1, 1));
  await collectOnce(a1.opts);
  assert.match(a1.ledger()[0].result.gate, /^gate preflight: fail: not-reviewed:/);
  a1.publishViaGate(a1.reqFor(h1, 2));
  await collectOnce(a1.opts);
  const res2 = a1.ledger()[1].result;
  assert.match(res2.gate, /^gate preflight: fail: not-reviewed:.*no round spent, request this head once more/);
  const t2 = Date.parse(JSON.parse(fs.readFileSync(res2.receipt, 'utf8')).receipt.recordedAt);

  setReview(bin, { failRole: null, findings: [], verdict: reviewVerdict() });
  a1.publishViaGate(a1.reqFor(h1, 3));
  const callsBeforeWait = reviewCalls(bin).length;
  await collectOnce(a1.opts, { now: () => t2 + 4 * 60_000 });
  assert.equal(a1.ledger().length, 2, 'held request must not create a ledger admission');
  assert.equal(reviewCalls(bin).length, callsBeforeWait, 'reviewer must not run before cooldown');

  await collectOnce(a1.opts, { now: () => t2 + 5 * 60_000 });
  assert.equal(a1.ledger().length, 3);
  assert.match(a1.ledger()[2].result.gate, /^gate preflight: pass: review clean \(round 1 of 1\)/);
  const cleanReceipt = JSON.parse(fs.readFileSync(a1.ledger()[2].result.receipt, 'utf8')).receipt;
  assert.deepEqual([cleanReceipt.review.outcome, cleanReceipt.review.spent, cleanReceipt.review.round], ['clean', true, 1]);
  const confirmed = a1.callGate(a1.reqFor(h1, 3));
  assert.equal(confirmed.status, 0, confirmed.stdout + confirmed.stderr);
  assert.match(confirmed.stdout, /^gate preflight: pass: review clean \(round 1 of 1\)/);

  // 2. reviewRetry during cooldown unblocks immediately (nothing in-flight in the ledger).
  setReview(bin, { failRole: 'network' });
  const h2 = commit('export const b = 2;\n');
  const a2 = setupIssue('MAYAK-1425', h2);
  a2.publishViaGate(a2.reqFor(h2, 1)); await collectOnce(a2.opts);
  a2.publishViaGate(a2.reqFor(h2, 2)); await collectOnce(a2.opts);
  const h2T2 = Date.parse(JSON.parse(fs.readFileSync(a2.ledger()[1].result.receipt, 'utf8')).receipt.recordedAt);
  setReview(bin, { failRole: null, findings: [], verdict: reviewVerdict() });
  a2.publishViaGate(a2.reqFor(h2, 3));
  await collectOnce(a2.opts, { now: () => h2T2 + 60_000 });
  assert.equal(a2.ledger().length, 2, 'held before reviewRetry');
  recordReviewRetry(a2.pinsDir);
  await collectOnce(a2.opts, { now: () => Date.now() + 1_000 });
  assert.equal(a2.ledger().length, 3, 'reviewRetry unblocks cooldown immediately');
  assert.match(a2.ledger()[2].result.gate, /^gate preflight: pass: review clean \(round 1 of 1\)/);

  // 3. New commit during cooldown replaces the held request and runs immediately without waiting.
  setReview(bin, { failRole: 'network' });
  const h3 = commit('export const c = 3;\n');
  const a3 = setupIssue('MAYAK-1426', h3);
  a3.publishViaGate(a3.reqFor(h3, 1)); await collectOnce(a3.opts);
  a3.publishViaGate(a3.reqFor(h3, 2)); await collectOnce(a3.opts);
  const h3T2 = Date.parse(JSON.parse(fs.readFileSync(a3.ledger()[1].result.receipt, 'utf8')).receipt.recordedAt);
  a3.publishViaGate(a3.reqFor(h3, 3));
  await collectOnce(a3.opts, { now: () => h3T2 + 60_000 });
  assert.equal(a3.ledger().length, 2, 'h3 held before cooldown');
  setReview(bin, { failRole: null, findings: [], verdict: reviewVerdict() });
  const h4 = commit('export const d = 4;\n');
  a3.publishViaGate(a3.reqFor(h4, 1));
  await collectOnce(a3.opts, { now: () => h3T2 + 61_000 });
  assert.equal(a3.ledger().length, 3, 'new commit bypasses prior head cooldown immediately');
  assert.match(a3.ledger()[2].result.gate, /^gate preflight: pass: review clean \(round 1 of 1\)/);

  // 4. Work cause and mixed (environment + review) stay blocked in gate.mjs as in 0.104.0.
  setReview(bin, { failRole: 'network' });
  const hMix = commit('export const m = 5;\n');
  const aMix = setupIssue('MAYAK-1427', hMix);
  aMix.publishViaGate(aMix.reqFor(hMix, 1)); await collectOnce(aMix.opts);
  setReview(bin, { failRole: 'malformed' });
  aMix.publishViaGate(aMix.reqFor(hMix, 2)); await collectOnce(aMix.opts);
  assert.match(aMix.ledger()[1].result.gate, /^gate preflight: fail: blocked: not-reviewed twice in a row on this head \(review:/);
  const blockedMix = aMix.callGate(aMix.reqFor(hMix, 3));
  assert.equal(blockedMix.status, 1);
  assert.match(blockedMix.stdout, /^gate preflight: fail: blocked: not-reviewed twice in a row on this head \(review:/);
});

test('MONO-1424: deadline progression, invalid/future timestamps, recordedAt at completion, and wait-round excludes 60m cooldown from 1800s budget', async t => {
  const { resolveModelRoutes } = await import('./runtime.mjs');
  const { sha256File } = await import('./orchestrator/command-state.mjs');
  const rounds = await import('./review-rounds.mjs');

  const t0 = Date.UTC(2026, 10, 10, 10, 0, 0);
  const iso = ms => new Date(ms).toISOString();

  // 1. Escalating cooldown (5, 15, 60, 60 min) and fail-open on missing, corrupted, or future lastFailedAt.
  assert.equal(rounds.environmentRetryDeadline(1, iso(t0), t0 + 1000), null);
  assert.equal(rounds.environmentRetryDeadline(2, iso(t0), t0 + 1000), t0 + 5 * 60_000);
  assert.equal(rounds.environmentRetryDeadline(3, iso(t0), t0 + 1000), t0 + 15 * 60_000);
  assert.equal(rounds.environmentRetryDeadline(4, iso(t0), t0 + 1000), t0 + 60 * 60_000);
  assert.equal(rounds.environmentRetryDeadline(5, iso(t0), t0 + 1000), t0 + 60 * 60_000);
  assert.equal(rounds.environmentRetryDeadline(2, null, t0), null, 'missing timestamp -> elapsed');
  assert.equal(rounds.environmentRetryDeadline(2, 'not-a-date', t0), null, 'corrupted timestamp -> elapsed');
  assert.equal(rounds.environmentRetryDeadline(2, iso(t0 + 60_000), t0), null, 'future timestamp -> elapsed');

  // 2. Fixture for wait-round (evidenceLimitSec 1800 + 60m cooldown), future/corrupted receipts, and recordedAt at completion.
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1424-wait-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const pack = fixturePack();
  const repo = path.join(scratch, 'repo'), root = path.join(scratch, 'control'), evidence = path.join(scratch, 'evidence');
  for (const dir of [repo, root, evidence, path.join(root, 'reports'), path.join(evidence, 'history')]) fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
  git('init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.agents/mono.config.json'), JSON.stringify({ orchestration: { delivery: { evidenceLimitSec: 1800 } } }, null, 2));
  fs.writeFileSync(path.join(repo, 'app.mjs'), 'export const x = 0;\n');
  git('add', '.'); git(...author, 'commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'mono/parus-1424');
  fs.writeFileSync(path.join(repo, 'app.mjs'), 'export const x = 1;\n');
  git('add', '.'); git(...author, 'commit', '-q', '-m', 'change');
  const tip = git('rev-parse', 'HEAD');

  const modelRoutes = resolveModelRoutes(repo, base, 'worker-default', { packRoot: pack, skillsRoot: pack });
  const verification = { command: process.execPath, args: ['-e', 'process.exit(0)'] };
  const pinsDir = path.join(root, 'dispatch/PARUS-1424-a1');
  fs.mkdirSync(path.join(pinsDir, 'snapshot'), { recursive: true });
  const contractText = '# PARUS-1424\n\nWait budget test.\n';
  fs.writeFileSync(path.join(pinsDir, 'snapshot/issue-PARUS-1424.md'), contractText);
  const contractDigest = digest(contractText);
  const pinsFile = path.join(pinsDir, 'pins.json');
  const pins = {
    product: 'parus-fixture', root, worktree: repo, branch: 'mono/parus-1424', base, baseRef: 'main',
    packRoot: pack, skillsRoot: pack, packVersion: 'fixture', sourceCommit: base, surfaceRevision: 6,
    evidenceRoot: evidence, risk: 'standard', critical: null, modelRoutes, shipRepo: 'owner/parus',
    verification, workerWritableRoots: [repo],
  };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(root, 'workers.json'), {
    'PARUS-1424': {
      issue: 'PARUS-1424', attempt: 1, stage: 'mono-deliver', worktree: repo, branch: pins.branch,
      packRoot: pack, skillsRoot: pack, packVersion: 'fixture', sourceCommit: base, surfaceRevision: 6,
      workerWritableRoots: [repo], pins: binding, pinsVersion: 0,
    },
  });
  const req5 = {
    product: pins.product, collectionId: `preflight-collect:${tip}:5`, root, worktree: repo, head: tip,
    packRoot: pack, skillsRoot: pack, packVersion: 'fixture', sourceCommit: base, surfaceRevision: 6,
    baseRef: 'main', evidenceRoot: evidence, verification, risk: 'standard', critical: null,
    modelRoutes, workerWritableRoots: [repo], pins: binding, collect: false,
    workerVerification: { head: tip, exitCode: 0 },
  };
  const writeEnvReceipt = (idx, recordedAt) => {
    const runId = `00000000-0000-4000-8000-00000000000${idx}`;
    atomicJson(path.join(evidence, 'history', `${runId}.json`), {
      receipt: {
        producer: REVIEW_PRODUCER, recordedAt, runId, product: pins.product,
        collectionId: `preflight-collect:${tip}:${idx}`, head: tip, base, root, worktree: repo,
        evidenceRoot: evidence, packRoot: pack, skillsRoot: pack, risk: 'standard', critical: null,
        modelRoutes, workerWritableRoots: [repo], pins: binding, verification: { ...verification, exitCode: null },
        workerVerification: { head: tip, exitCode: 0 }, consistency: { passed: true, error: null },
        review: { outcome: 'not-reviewed', spent: false, round: null, repeated: idx > 1, cause: 'environment',
          streakCause: 'environment', contractDigest, reason: 'overloaded',
          failures: [{ head: tip, round: 1, role: 'code-review', attempt: 1, cause: 'capacity', reason: 'overloaded' }] },
      },
    });
  };
  for (let i = 1; i <= 4; i++) writeEnvReceipt(i, iso(t0 - (4 - i) * 60_000));

  // waitForRound with evidenceLimitSec=1800 and 60m cooldown (t0 -> t0+3600s): must not time out during 60m pause or first 29m59s after it.
  const roundFile = path.join(root, 'reports', rounds.roundRequestName('PARUS-1424', 1));
  atomicJson(roundFile, { issue: 'PARUS-1424', attempt: 1, request: req5 });
  const mtimeSec = (t0 + 1000) / 1000;
  fs.utimesSync(roundFile, mtimeSec, mtimeSec);
  let waitNow = t0 + 1801_000; // past 1800s from request start, still inside 60m cooldown
  const ticks = [t0 + 1801_000, t0 + 3600_000, t0 + 3600_000 + 1799_000, t0 + 3600_000 + 1800_000];
  let idx = 0;
  await assert.rejects(
    rounds.waitForRound(roundFile, 1, {
      now: () => waitNow,
      sleep: async () => {
        idx += 1;
        if (idx >= ticks.length) throw new Error('waitForRound exceeded expected cooldown ticks');
        waitNow = ticks[idx];
      },
      journal: () => [],
      collectorAlive: () => true,
    }),
    /timed-out: wait-round exceeded 1800s/,
  );
  assert.equal(idx, 3, 'wait-round must wait full 60m cooldown plus full 1800s budget before timing out');

  // Round-file replacement by a new commit during wait rejects immediately instead of waiting until timeout.
  let replaceTick = 0;
  await assert.rejects(
    rounds.waitForRound(roundFile, 1, {
      now: () => t0 + 2000,
      sleep: async () => {
        replaceTick += 1;
        if (replaceTick === 1) {
          atomicJson(roundFile, { issue: 'PARUS-1424', attempt: 1, request: { ...req5, head: '9'.repeat(40), collectionId: `preflight-collect:${'9'.repeat(40)}:1` } });
          fs.utimesSync(roundFile, mtimeSec, mtimeSec);
        } else {
          throw new Error('waitForRound did not notice replaced roundFile');
        }
      },
      journal: () => [],
      collectorAlive: () => true,
    }),
    /round request changed while waiting/,
  );
  assert.equal(replaceTick, 1, 'wait-round must notice a replaced round file on the very next tick');
  atomicJson(roundFile, { issue: 'PARUS-1424', attempt: 1, request: req5 });
  fs.utimesSync(roundFile, mtimeSec, mtimeSec);

  // Early pause release at 40m BEFORE admission (reviewRetry and taskChange): both live and restarted waitForRound keep full 1800s budget.
  for (const [label, fileName, entry] of [
    ['reviewRetry', 'review-retries.json', [{ number: 1, recordedAt: iso(t0 + 40 * 60_000) }]],
    ['taskChange', 'task-changes.json', [{ number: 1, url: 'https://linear.app/example/issue/PARUS-1424#comment-1', text: 'Изменение задачи: https://linear.app/example/issue/PARUS-1424#comment-1', recordedAt: iso(t0 + 40 * 60_000) }]],
  ]) {
    await t.test(`early release before admission via ${label} (live and restarted)`, async () => {
      const controlFile = path.join(pinsDir, fileName);
      try {
        const liveTicks = [t0 + 1801_000, t0 + 40 * 60_000 + 5_000, t0 + 40 * 60_000 + 1799_000, t0 + 40 * 60_000 + 1800_000];
        let liveNow = liveTicks[0], liveIdx = 0;
        await assert.rejects(
          rounds.waitForRound(roundFile, 1, {
            now: () => liveNow,
            sleep: async () => {
              liveIdx += 1;
              if (liveIdx === 1) atomicJson(controlFile, entry);
              if (liveIdx >= liveTicks.length) throw new Error(`${label} live waitForRound exceeded expected ticks`);
              liveNow = liveTicks[liveIdx];
            },
            journal: () => [],
            collectorAlive: () => true,
          }),
          /timed-out: wait-round exceeded 1800s/,
        );
        assert.equal(liveIdx, 3, `live wait-round must not false-timeout after ${label} release before admission`);

        const restartPreTicks = [t0 + 40 * 60_000 + 5_000, t0 + 40 * 60_000 + 1799_000, t0 + 40 * 60_000 + 1800_000];
        let restartPreNow = restartPreTicks[0], restartPreIdx = 0;
        await assert.rejects(
          rounds.waitForRound(roundFile, 1, {
            now: () => restartPreNow,
            sleep: async () => {
              restartPreIdx += 1;
              if (restartPreIdx >= restartPreTicks.length) throw new Error(`${label} restarted waitForRound exceeded expected ticks`);
              restartPreNow = restartPreTicks[restartPreIdx];
            },
            journal: () => [],
            collectorAlive: () => true,
          }),
          /timed-out: wait-round exceeded 1800s/,
        );
        assert.equal(restartPreIdx, 2, `restarted wait-round must not false-timeout after ${label} release before admission`);
      } finally {
        fs.rmSync(controlFile, { force: true });
      }
    });
  }

  await t.test('future recordedAt in reviewRetry and taskChange does not extend wait budget', async () => {
    const reqFresh = { ...req5, head: '8'.repeat(40), collectionId: `preflight-collect:${'8'.repeat(40)}:1` };
    try {
      atomicJson(roundFile, { issue: 'PARUS-1424', attempt: 1, request: reqFresh });
      fs.utimesSync(roundFile, mtimeSec, mtimeSec);
      atomicJson(path.join(pinsDir, 'review-retries.json'), [{ number: 1, recordedAt: iso(t0 + 999 * 60_000) }]);
      atomicJson(path.join(pinsDir, 'task-changes.json'), [{ number: 1, url: 'https://linear.app/example/issue/PARUS-1424#comment-2', text: 'Изменение задачи: https://linear.app/example/issue/PARUS-1424#comment-2', recordedAt: iso(t0 + 999 * 60_000) }]);
      let futureTicks = 0;
      await assert.rejects(
        rounds.waitForRound(roundFile, 1, {
          now: () => t0 + 1801_000,
          sleep: async () => {
            futureTicks += 1;
            throw new Error('future reviewRetry/taskChange timestamp wrongly extended waitForRound budget');
          },
          journal: () => [],
          collectorAlive: () => true,
        }),
        /timed-out: wait-round exceeded 1800s/,
      );
      assert.equal(futureTicks, 0, 'future timestamps must not extend wait budget');
    } finally {
      fs.rmSync(path.join(pinsDir, 'review-retries.json'), { force: true });
      fs.rmSync(path.join(pinsDir, 'task-changes.json'), { force: true });
      atomicJson(roundFile, { issue: 'PARUS-1424', attempt: 1, request: req5 });
      fs.utimesSync(roundFile, mtimeSec, mtimeSec);
    }
  });

  // Restarted waitForRound after reviewRetry admission at 40m of a 60m cooldown uses ledger admittedAt (no immediate timeout).
  const adm5 = rounds.admitRound(root, 'PARUS-1424', 1, req5);
  const adm5File = path.join(rounds.roundsDirectory(root, 'PARUS-1424', 1), `${adm5.ordinal}.json`);
  atomicJson(adm5File, { ...adm5, admittedAt: iso(t0 + 40 * 60_000) });
  atomicJson(path.join(pinsDir, 'review-retries.json'), [{ number: 1, recordedAt: iso(t0 + 40 * 60_000) }]);
  let restartNow = t0 + 40 * 60_000 + 5_000;
  const restartTicks = [restartNow, t0 + 40 * 60_000 + 1799_000, t0 + 40 * 60_000 + 1800_000];
  let restartIdx = 0;
  await assert.rejects(
    rounds.waitForRound(roundFile, 1, {
      now: () => restartNow,
      sleep: async () => {
        restartIdx += 1;
        if (restartIdx >= restartTicks.length) throw new Error('waitForRound exceeded expected restart ticks');
        restartNow = restartTicks[restartIdx];
      },
      journal: () => [],
      collectorAlive: () => true,
    }),
    /timed-out: wait-round exceeded 1800s/,
  );
  assert.equal(restartIdx, 2, 'restarted wait-round must measure budget from ledger admittedAt after reviewRetry');

  await t.test('truncated roundFile JSON on one tick recovers and returns result', async () => {
    let partialTick = 0;
    const partialRes = await rounds.waitForRound(roundFile, 1, {
      now: () => t0 + 40 * 60_000 + 10_000,
      sleep: async () => {
        partialTick += 1;
        if (partialTick === 1) {
          fs.writeFileSync(roundFile, '{"issue":"PARUS-1424",');
          fs.utimesSync(roundFile, mtimeSec, mtimeSec);
        } else if (partialTick === 2) {
          atomicJson(roundFile, { issue: 'PARUS-1424', attempt: 1, request: req5 });
          fs.utimesSync(roundFile, mtimeSec, mtimeSec);
          rounds.recordResult(root, 'PARUS-1424', 1, adm5, { status: 'done' });
        } else {
          throw new Error('waitForRound did not finish after truncated roundFile recovered');
        }
      },
      journal: () => [],
      collectorAlive: () => true,
    });
    assert.equal(partialRes.status, 'done');
    assert.equal(partialTick, 2);
  });
  fs.rmSync(path.join(pinsDir, 'review-retries.json'), { force: true });

  // An earlier corrupted timestamp does not disable cooldown when the latest failure timestamp is valid.
  writeEnvReceipt(1, 'corrupted-timestamp');
  assert.equal(rounds.environmentRetryAt(req5, { nowMs: t0 + 1000 }), t0 + 60 * 60_000,
    'earlier corrupted recordedAt must not disable cooldown of valid latest failure');
  writeEnvReceipt(1, iso(t0 - 3 * 60_000));

  // Corrupted or future recordedAt on the latest receipt treats cooldown as elapsed in environmentRetryAt.
  writeEnvReceipt(4, 'corrupted-timestamp');
  assert.equal(rounds.environmentRetryAt(req5, { nowMs: t0 + 1000 }), null, 'corrupted latest receipt recordedAt -> elapsed');
  writeEnvReceipt(4, iso(t0 + 10 * 60_000));
  assert.equal(rounds.environmentRetryAt(req5, { nowMs: t0 + 1000 }), null, 'future latest receipt recordedAt -> elapsed');

  // recordedAt on a newly written receipt reflects review completion, not collection start.
  const req6 = { ...req5, collectionId: `preflight-collect:${tip}:6`, collect: true };
  const adm6 = rounds.admitRound(root, 'PARUS-1424', 1, { ...req6, collect: false });
  let finishedAt = 0;
  try {
    await verifyPreflight(req6, null, false, {
      runReviewRound: async () => {
        await new Promise(resolve => setTimeout(resolve, 60));
        finishedAt = Date.now();
        return { outcome: 'clean', findings: [], failures: [], unreviewedFiles: [], costs: [] };
      },
    });
  } finally {
    rounds.recordResult(root, 'PARUS-1424', 1, adm6, { status: 'done' });
  }
  const writtenReceipt = JSON.parse(fs.readFileSync(path.join(evidence, `${tip}.json`), 'utf8')).receipt;
  assert.ok(Date.parse(writtenReceipt.recordedAt) >= finishedAt, 'receipt recordedAt must reflect review completion, not start');
});

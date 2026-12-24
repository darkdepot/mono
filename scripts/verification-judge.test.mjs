import { fixturePack, registerFixtureCatalog } from "./test-fixtures/decision-home.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test, { atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { digest, packLayout, REVIEW_PRODUCER } from "./runtime.mjs";
import { dispatchIdea, effectivePins, ideaBinding, sha256File } from "./orchestrator/command-state.mjs";
import { admitRound, readCiFallback, recordResult, writeCiFallback } from "./review-rounds.mjs";
import {
  judgeHeadVerification,
  lateFixReceipt,
  postCleanFreeze,
  releasePass,
  validatePreflight,
  verifyPreflight,
} from "./gate.mjs";
import { verifiesGreptileFix } from "./late-pr-remarks.mjs";
import { prRemarkFindings } from "./code-review.mjs";
import { isCleanCollectedReceipt } from "./orchestrator/collector.mjs";
import { acceptedReceipt } from "./orchestrator/task-change.mjs";
import { renderDispatch } from "./orchestrator/dispatch.mjs";

const PACK_ROOT = fixturePack();
const FIXTURE_IDENTITY = { packVersion: "fixture", sourceCommit: "b".repeat(40), surfaceRevision: 6 };
const VERIFY_CMD = { command: process.execPath, args: ["-e", "process.exit(0)"] };
const CI_PIN = { check: "validate", waitSec: 900 };

function makeAttemptEnv(t, { issue = "MONO-884", hostVerification = false, ciVerification = null, risk = "standard", launch = FIXTURE_IDENTITY } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-verify-judge-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const repo = path.join(scratch, "repo");
  const root = path.join(scratch, "orchestrator");
  const evidenceRoot = path.join(scratch, "evidence");
  const skillsRoot = PACK_ROOT;
  for (const dir of [repo, root, evidenceRoot]) fs.mkdirSync(dir, { recursive: true });

  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
  git("init", "-q", "-b", `mono/${issue.toLowerCase()}`);
  fs.writeFileSync(path.join(repo, ".gitignore"), ".orchestrator/\n");
  fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
  atomicJson(path.join(repo, ".agents/mono-workflow.config.json"), {
    schemaVersion: 1,
    projectName: "Judge Fixture",
    linearTeam: "Mono",
    languages: { linear: "Russian", repo: "English" },
    deploy: { targets: [{ kind: "pack" }] },
    orchestration: {
      dispatch: { verification: VERIFY_CMD },
      delivery: {
        hostVerification,
        releaseVerification: Boolean(ciVerification),
        ...(ciVerification ? { ciVerification } : {}),
      },
    },
    qa: { beforeMerge: false },
  });
  git("add", ".");
  git(...author, "commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("branch", "review-base");

  const commit = (file, text) => {
    fs.writeFileSync(path.join(repo, file), text);
    git("add", file);
    git(...author, "commit", "-q", "-m", `edit ${file}`);
    return git("rev-parse", "HEAD");
  };

  const dispatchDir = path.join(root, "dispatch", `${issue}-a1`);
  const snapshotDir = path.join(dispatchDir, "snapshot");
  fs.mkdirSync(snapshotDir, { recursive: true });
  const contractText = `# ${issue}\n\nVerify single verification judge.\n`;
  fs.writeFileSync(path.join(snapshotDir, `issue-${issue}.md`), contractText);
  const contractDigest = digest(contractText);

  const pinsFile = path.join(dispatchDir, "pins.json");
  const pins = {
    product: "judge-fixture",
    root,
    worktree: repo,
    branch: `mono/${issue.toLowerCase()}`,
    base,
    baseRef: "review-base",
    packRoot: PACK_ROOT,
    skillsRoot,
    ...launch,
    evidenceRoot,
    verification: VERIFY_CMD,
    risk,
    critical: null,
    workerWritableRoots: [repo],
    ...(hostVerification ? { hostVerification: true } : {}),
    ...(ciVerification ? { ciVerification } : {}),
  };
  if (launch.packVersion !== "fixture") {
    const lane = { marker: "fixture", label: "issue-only", config: "fixture enabled",
      fingerprint: sha256File(path.join(snapshotDir, `issue-${issue}.md`)), ownerApproval: { id: "issue-only-approval" },
      seam: { package_kind: "issue-only", lifecycle_state_entity: "issue", approval_status: "approved-fresh" } };
    atomicJson(path.join(snapshotDir, "issue-only.json"), lane);
    atomicJson(path.join(snapshotDir, "idea/gate-config.json"), {});
    atomicJson(path.join(snapshotDir, "idea/selected-record.json"), null);
    fs.writeFileSync(path.join(snapshotDir, "approval.md"), "Approved fixture fingerprint.");
    pins.idea = ideaBinding(snapshotDir, dispatchIdea(snapshotDir, {}, issue, lane));
  }
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(root, "workers.json"), {
    [issue]: {
      issue,
      attempt: 1,
      stage: "mono-deliver",
      worktree: repo,
      branch: pins.branch,
      packRoot: PACK_ROOT,
      skillsRoot,
      ...launch,
      workerWritableRoots: [repo],
      pins: binding,
      pinsVersion: 0,
    },
  });

  const makeReceipt = ({ head, verification, workerVerification, outcome = "clean", round = 1, spent = true, collectionId = `preflight-collect:${head}:1`, runId = "11111111-1111-4111-8111-111111111111", reviewExtra = {} }) => ({
    producer: REVIEW_PRODUCER,
    ...(pins.idea ? { idea: pins.idea } : {}),
    recordedAt: "2026-12-21T00:00:00.000Z",
    product: pins.product,
    collectionId,
    skillsRoot,
    packRoot: PACK_ROOT,
    risk,
    critical: null,
    root,
    worktree: repo,
    evidenceRoot,
    workerWritableRoots: [repo],
    pins: binding,
    runId,
    head,
    base,
    review: {
      outcome,
      spent,
      round,
      successors: [],
      record: { outcome: "clean", findings: [] },
      contractDigest,
      limit: risk === "risky" ? 2 : 1,
      attemptLimit: 2,
      ...reviewExtra,
    },
    verification,
    ...(workerVerification !== undefined ? { workerVerification } : {}),
    consistency: { passed: true, error: null },
  });

  const writeReceipt = receipt => {
    atomicJson(path.join(evidenceRoot, "history", `${receipt.runId}.json`), { receipt });
    atomicJson(path.join(evidenceRoot, `${receipt.head}.json`), { receipt });
  };

  const makeRequest = (head, { n = 1, workerVerification, collect = false } = {}) => ({
    product: pins.product,
    ...(pins.idea ? { idea: pins.idea } : {}),
    collectionId: `preflight-collect:${head}:${n}`,
    root,
    worktree: repo,
    head,
    packRoot: PACK_ROOT,
    skillsRoot,
    risk,
    critical: null,
    baseRef: "review-base",
    evidenceRoot,
    workerWritableRoots: [repo],
    pins: binding,
    verification: VERIFY_CMD,
    collect,
    ...(workerVerification !== undefined ? { workerVerification } : {}),
  });

  return { scratch, repo, root, evidenceRoot, base, pins, binding, contractDigest, commit, makeReceipt, writeReceipt, makeRequest };
}

async function readAllU10Verdicts(env, receipt, request) {
  const { pins, binding, base, contractDigest } = env;
  const { head } = receipt;

  const judgeOk = judgeHeadVerification(receipt, {
    head, base, pins, binding, expectedVerification: request.verification,
  }).ok;

  let gateValidateOk = false;
  try {
    validatePreflight(receipt, head, base, { pins, binding, expectedVerification: request.verification });
    gateValidateOk = true;
  } catch { gateValidateOk = false; }

  const collectorOk = await isCleanCollectedReceipt(receipt, request, pins);

  env.writeReceipt(receipt);
  const lateFixOk = lateFixReceipt(pins, binding, head) !== null;

  let taskChangeOk = false;
  try {
    const pack = { validatePreflight, judgeHeadVerification };
    acceptedReceipt([receipt], { head, base }, contractDigest, pins, pack, null, binding);
    taskChangeOk = true;
  } catch { taskChangeOk = false; }

  return { judgeOk, gateValidateOk, collectorOk, lateFixOk, taskChangeOk };
}

test("MONO-884 U10: every reader agrees on CI-pinned receipts across source=ci, host, worker, and invalid cases", async t => {
  const cases = [
    {
      name: "CI-pinned + hostVerification: source=ci with matching check, head, runId -> PASS everywhere",
      hostVerification: true,
      ciVerification: CI_PIN,
      expectPass: true,
      expectReleasePass: false,
      build: ({ head }) => ({
        verification: { ...VERIFY_CMD, source: "ci", exitCode: 0, ci: { check: "validate", head, runId: 987654 } },
      }),
    },
    {
      name: "CI-pinned without hostVerification: source=ci with matching check, head, runId -> PASS everywhere",
      hostVerification: false,
      ciVerification: CI_PIN,
      expectPass: true,
      expectReleasePass: false,
      build: ({ head }) => ({
        verification: { ...VERIFY_CMD, source: "ci", exitCode: 0, ci: { check: "validate", head, runId: 123456 } },
      }),
    },
    {
      name: "CI-pinned: source=ci with wrong check name -> FAIL everywhere",
      hostVerification: true,
      ciVerification: CI_PIN,
      expectPass: false,
      build: ({ head }) => ({
        verification: { ...VERIFY_CMD, source: "ci", exitCode: 0, ci: { check: "lint", head, runId: 123456 } },
      }),
    },
    {
      name: "CI-pinned: source=ci with wrong head SHA -> FAIL everywhere",
      hostVerification: true,
      ciVerification: CI_PIN,
      expectPass: false,
      build: ({ base }) => ({
        verification: { ...VERIFY_CMD, source: "ci", exitCode: 0, ci: { check: "validate", head: base, runId: 123456 } },
      }),
    },
    {
      name: "CI-pinned: source=ci with missing/invalid runId -> FAIL everywhere",
      hostVerification: true,
      ciVerification: CI_PIN,
      expectPass: false,
      build: ({ head }) => ({
        verification: { ...VERIFY_CMD, source: "ci", exitCode: 0, ci: { check: "validate", head, runId: 0 } },
      }),
    },
    {
      name: "CI-pinned + hostVerification: source=host full host pass -> PASS everywhere including releasePass",
      hostVerification: true,
      ciVerification: CI_PIN,
      expectPass: true,
      expectReleasePass: true,
      build: ({ head }) => ({
        verification: { ...VERIFY_CMD, source: "host", host: true, head, exitCode: 0 },
      }),
    },
    {
      name: "CI-pinned without hostVerification: source=host -> FAIL everywhere",
      hostVerification: false,
      ciVerification: CI_PIN,
      expectPass: false,
      build: ({ head }) => ({
        verification: { ...VERIFY_CMD, source: "host", host: true, head, exitCode: 0 },
      }),
    },
    {
      name: "CI-pinned without hostVerification: source=worker WITHOUT recorded fallback -> FAIL everywhere",
      hostVerification: false,
      ciVerification: CI_PIN,
      expectPass: false,
      build: ({ head }) => ({
        verification: { ...VERIFY_CMD, source: "worker", exitCode: null },
        workerVerification: { head, exitCode: 0 },
      }),
    },
    {
      name: "CI-pinned without hostVerification: source=worker with fallback recorded for ANOTHER head -> FAIL everywhere",
      hostVerification: false,
      ciVerification: CI_PIN,
      expectPass: false,
      setup: ({ binding, base }) => writeCiFallback(base, "CI check skipped on older head", binding),
      build: ({ head }) => ({
        verification: { ...VERIFY_CMD, source: "worker", exitCode: null },
        workerVerification: { head, exitCode: 0 },
      }),
    },
    {
      name: "CI-pinned without hostVerification: source=worker WITH recorded fallback for THIS head -> PASS everywhere",
      hostVerification: false,
      ciVerification: CI_PIN,
      expectPass: true,
      expectReleasePass: false,
      setup: ({ binding, head }) => writeCiFallback(head, "CI check skipped", binding),
      build: ({ head }) => ({
        verification: { ...VERIFY_CMD, source: "worker", exitCode: null },
        workerVerification: { head, exitCode: 0 },
      }),
    },
    {
      name: "CI-pinned + hostVerification: source=worker even with fallback record -> FAIL everywhere",
      hostVerification: true,
      ciVerification: CI_PIN,
      expectPass: false,
      setup: ({ binding, head }) => writeCiFallback(head, "CI check skipped", binding),
      build: ({ head }) => ({
        verification: { ...VERIFY_CMD, source: "worker", exitCode: null },
        workerVerification: { head, exitCode: 0 },
      }),
    },
    {
      name: "CI-pinned: missing source field -> FAIL everywhere",
      hostVerification: true,
      ciVerification: CI_PIN,
      expectPass: false,
      build: ({ head }) => ({
        verification: { ...VERIFY_CMD, host: true, head, exitCode: 0 },
      }),
    },
    {
      name: "Non-CI-pinned with hostVerification: host receipt without source -> PASS everywhere including releasePass",
      hostVerification: true,
      ciVerification: null,
      expectPass: true,
      expectReleasePass: true,
      build: ({ head }) => ({
        verification: { ...VERIFY_CMD, host: true, head, exitCode: 0 },
      }),
    },
    {
      name: "Non-CI-pinned without hostVerification: worker receipt without source -> PASS everywhere",
      hostVerification: false,
      ciVerification: null,
      expectPass: true,
      expectReleasePass: false,
      build: ({ head }) => ({
        verification: { ...VERIFY_CMD, exitCode: null },
        workerVerification: { head, exitCode: 0 },
      }),
    },
    {
      name: "Non-CI-pinned: receipt claiming source=ci -> FAIL everywhere",
      hostVerification: false,
      ciVerification: null,
      expectPass: false,
      build: ({ head }) => ({
        verification: { ...VERIFY_CMD, source: "ci", exitCode: 0, ci: { check: "validate", head, runId: 55 } },
      }),
    },
  ];

  for (const scenario of cases) {
    const env = makeAttemptEnv(t, {
      hostVerification: scenario.hostVerification,
      ciVerification: scenario.ciVerification,
    });
    const head = env.commit("feature.mjs", `export const x = ${JSON.stringify(scenario.name)};\n`);
    scenario.setup?.({ ...env, head });
    const built = scenario.build({ ...env, head });
    const receipt = env.makeReceipt({ head, ...built });
    const request = env.makeRequest(head, { workerVerification: built.workerVerification });

    const verdicts = await readAllU10Verdicts(env, receipt, request);
    for (const [reader, ok] of Object.entries(verdicts)) {
      assert.equal(ok, scenario.expectPass, `${scenario.name}: ${reader} returned ${ok}, expected ${scenario.expectPass}`);
    }

    // Verify full-gate verifyPreflight (collect:false) agrees with every other reader too.
    if (scenario.expectPass) {
      const proof = await verifyPreflight(request, null, false);
      assert.ok(proof.reason.includes("verified on head"), `${scenario.name}: ${proof.reason}`);
      if (built.verification.source === "ci") {
        assert.match(proof.reason, /CI \(validate #\d+\) verification verified on head/);
      }
    } else {
      await assert.rejects(() => verifyPreflight(request, null, false), `${scenario.name}: verifyPreflight must reject`);
    }

    if (scenario.expectReleasePass !== undefined) {
      const foundRelease = releasePass(env.evidenceRoot, env.binding, head, env.base, env.pins);
      assert.equal(Boolean(foundRelease), scenario.expectReleasePass, `${scenario.name}: releasePass`);
    }
  }
});

test("MONO-884 U10: bare validatePreflight fails closed on verification.source without pins and keeps legacy receipts unchanged", () => {
  const head = "a".repeat(40), base = "b".repeat(40);
  const legacyReceipt = {
    producer: REVIEW_PRODUCER,
    head,
    base,
    review: { outcome: "clean", round: 1, limit: 2, successors: [], record: { outcome: "clean", findings: [] } },
    consistency: { passed: true, error: null },
    verification: { exitCode: null },
    workerVerification: { head, exitCode: 0 },
  };
  assert.match(validatePreflight(legacyReceipt, head, base), /^review clean \(round 1 of 2\) and verification verified on head/);

  const ciReceipt = {
    ...legacyReceipt,
    verification: { ...VERIFY_CMD, source: "ci", exitCode: 0, ci: { check: "validate", head, runId: 77 } },
  };
  assert.throws(() => validatePreflight(ciReceipt, head, base), /verification\.source requires attempt pins/);
});

test("MONO-884 U10: CI-pinned without hostVerification rejects workerVerification without fallback, accepts after head-bound fallback, and keeps fast path open without workerVerification", async t => {
  const env = makeAttemptEnv(t, { hostVerification: false, ciVerification: CI_PIN, risk: "standard" });
  const h1 = env.commit("step1.mjs", "export const step = 1;\n");

  // 1. Before any CI fallback: workerVerification is refused at collect:false AND at collect:true without spending a round.
  const reqWithPrematureWorker = env.makeRequest(h1, { n: 1, workerVerification: { head: h1, exitCode: 0 } });
  await assert.rejects(
    () => verifyPreflight(reqWithPrematureWorker, null, true),
    /worker verification requires a recorded CI fallback on this head/,
  );

  admitRound(env.root, "MONO-884", 1, reqWithPrematureWorker);
  await assert.rejects(
    () => verifyPreflight({ ...reqWithPrematureWorker, collect: true }),
    /worker verification requires a recorded CI fallback on this head/,
  );
  const refusedReceipt = JSON.parse(fs.readFileSync(path.join(env.evidenceRoot, `${h1}.json`), "utf8")).receipt;
  assert.equal(refusedReceipt.review.outcome, "refused");
  assert.equal(refusedReceipt.review.spent, false);
  assert.equal(refusedReceipt.verification.source, "worker");
  assert.deepEqual({ command: refusedReceipt.verification.command, args: refusedReceipt.verification.args }, VERIFY_CMD);
  recordResult(env.root, "MONO-884", 1, { ordinal: 1, collectionId: reqWithPrematureWorker.collectionId, requestDigest: digest({ ...reqWithPrematureWorker, collect: false }) }, { status: "done" });

  // 2. Without workerVerification, collect:false returns publishRequest (worker does not run full verification pre-request).
  const reqNoWorker = env.makeRequest(h1, { n: 2 });
  const pending1 = await verifyPreflight(reqNoWorker, null, true);
  assert.ok(pending1.publishRequest, "request without workerVerification should be publishable");

  // 3. Fallback recorded for ANOTHER head (env.base) still refuses workerVerification for h1.
  writeCiFallback(env.base, "CI check skipped on base", env.binding);
  assert.equal(readCiFallback(h1, env.binding), null);
  assert.ok(readCiFallback(env.base, env.binding));
  await assert.rejects(
    () => verifyPreflight(env.makeRequest(h1, { n: 3, workerVerification: { head: h1, exitCode: 0 } }), null, true),
    /worker verification requires a recorded CI fallback on this head/,
  );

  // 4. Fallback recorded for h1 lets workerVerification pass collect:false (returning publishRequest).
  writeCiFallback(h1, "CI check skipped on h1", env.binding);
  const pendingWithFallback = await verifyPreflight(env.makeRequest(h1, { n: 3, workerVerification: { head: h1, exitCode: 0 } }), null, true);
  assert.ok(pendingWithFallback.publishRequest);

  // 5. Fast path after round 1 not-converged on h1:
  //    Seed spent round 1 not-converged receipt on h1 (with source: 'ci'), then commit fix head h2.
  const round1Receipt = env.makeReceipt({
    head: h1,
    collectionId: `preflight-collect:${h1}:4`,
    runId: "22222222-2222-4222-8222-222222222222",
    outcome: "not-converged",
    round: 1,
    spent: true,
    verification: { ...VERIFY_CMD, source: "ci", exitCode: 0, ci: { check: "validate", head: h1, runId: 501 } },
    reviewExtra: {
      startedAt: "2026-12-21T00:00:00.000Z",
      record: {
        outcome: "not-converged",
        findings: [{ key: "f1", weight: "P2", file: "step1.mjs", line: 1, title: "Fix nit", status: "open", origin: "task" }],
      },
    },
  });
  env.writeReceipt(round1Receipt);
  const h2 = env.commit("step2.mjs", "export const step = 2;\n");

  // Fast path on h2 WITHOUT workerVerification is allowed to publish (CI will verify h2).
  const fastPendingNoWorker = await verifyPreflight(env.makeRequest(h2, { n: 1 }), null, true);
  assert.ok(fastPendingNoWorker.publishRequest, "fast path under CI pin must allow request without workerVerification");

  // Fast path on h2 WITH workerVerification BEFORE fallback on h2 (even though h1 has fallback!) is refused.
  await assert.rejects(
    () => verifyPreflight(env.makeRequest(h2, { n: 2, workerVerification: { head: h2, exitCode: 0 } }), null, true),
    /worker verification requires a recorded CI fallback on this head/,
  );

  // Fast path on h2 WITH recorded fallback for h2 and workerVerification executes collect:true cleanly with source: 'worker'!
  writeCiFallback(h2, "CI check skipped on h2", env.binding);
  const fastWithFallback = env.makeRequest(h2, { n: 2, workerVerification: { head: h2, exitCode: 0 } });
  const fastPendingFallback = await verifyPreflight(fastWithFallback, null, true);
  assert.ok(fastPendingFallback.publishRequest);
  admitRound(env.root, "MONO-884", 1, fastWithFallback);
  const fastResult = await verifyPreflight({ ...fastWithFallback, collect: true });
  assert.match(fastResult.reason, /^review clean \(round 1 of 1\), fixes after it confirmed by the worker's full verification, and verification verified on head/);
  const fastReceipt = JSON.parse(fs.readFileSync(fastResult.receipt.path, "utf8")).receipt;
  assert.equal(fastReceipt.verification.source, "worker");
  assert.equal(fastReceipt.review.spent, false);
  assert.deepEqual({ command: fastReceipt.verification.command, args: fastReceipt.verification.args }, VERIFY_CMD);
});

test("MONO-884: dispatch template and worker instructions agree on CI-pinned verification rules", () => {
  const dispatchTemplate = fs.readFileSync(path.join(PACK_ROOT, "skills/orchestrator/templates/orchestrator-dispatch.md"), "utf8");
  const stripped = renderDispatch("a\n<!-- ci-verification:start -->\nCI {{ci_verification_check}}\n<!-- ci-verification:end -->\nb", {});
  assert.equal(stripped, "a\nb");
  const rendered = renderDispatch("a\n<!-- ci-verification:start -->\nCI {{ci_verification_check}}\n<!-- ci-verification:end -->\nb", {
    ci_verification: true,
    ci_verification_check: "validate",
  });
  assert.match(rendered, /CI validate/);

  for (const rel of [
    "references/worker-contract.md",
    "skills/delivery/SKILL.md",
    "references/review-admission.md",
    "skills/orchestrator/templates/orchestrator-dispatch.md",
  ]) {
    const text = fs.readFileSync(path.join(PACK_ROOT, rel), "utf8");
    assert.match(text, /ciVerification/, `${rel} must mention ciVerification`);
    assert.match(text, /workerVerification/, `${rel} must mention workerVerification`);
    assert.match(text, /fallback/, `${rel} must describe the CI fallback protocol`);
  }
  assert.match(dispatchTemplate, /<!-- ci-verification:start -->[\s\S]*\{\{ci_verification_check\}\}[\s\S]*<!-- ci-verification:end -->/);
});

test("MONO-884 regression(1): non-CI clean round without workerVerification still freezes new commits so fast path cannot skip review", async t => {
  const env = makeAttemptEnv(t, { hostVerification: false, ciVerification: null, risk: "standard" });
  const h1 = env.commit("step1.mjs", "export const a = 1;\n");

  // Round 1 reached review clean on h1 without workerVerification (fails validatePreflight, but reviewed h1 cleanly).
  const r1 = env.makeReceipt({
    head: h1,
    collectionId: `preflight-collect:${h1}:1`,
    runId: "33333333-3333-4333-8333-333333333333",
    outcome: "clean",
    round: 1,
    spent: true,
    verification: { ...VERIFY_CMD, exitCode: null },
    reviewExtra: { startedAt: "2026-12-21T00:00:00.000Z" },
  });
  env.writeReceipt(r1);

  // h1 itself cannot pass without workerVerification, but re-requesting h1 with workerVerification is NOT frozen.
  assert.equal(postCleanFreeze({ receipts: [r1], head: h1, base: env.base, contractDigest: env.contractDigest, pins: env.pins, binding: env.binding }), null);

  // Committing new unreviewed code h2 with workerVerification MUST stay frozen and never pass via workerFixed.
  const h2 = env.commit("step2.mjs", "export const unreviewed = 2;\n");
  const freeze = postCleanFreeze({ receipts: [r1], head: h2, base: env.base, contractDigest: env.contractDigest, pins: env.pins, binding: env.binding });
  assert.ok(freeze && freeze.cleanHead === h1, "new head after unverified clean round must stay frozen");

  const reqH2 = env.makeRequest(h2, { n: 1, workerVerification: { head: h2, exitCode: 0 } });
  await assert.rejects(() => verifyPreflight(reqH2, null, true), /clean head .* is final on this contract/);
  admitRound(env.root, "MONO-884", 1, reqH2);
  await assert.rejects(() => verifyPreflight({ ...reqH2, collect: true }), /clean head .* is final on this contract/);
  const refused = JSON.parse(fs.readFileSync(path.join(env.evidenceRoot, `${h2}.json`), "utf8")).receipt;
  assert.equal(refused.review.outcome, "refused");
});

test("MONO-884 regression(2): lateFixReceipt resolves immutable attempt pins so Ship accepts CI-verified Greptile P1 fix on ancestor head", t => {
  const env = makeAttemptEnv(t, { hostVerification: true, ciVerification: CI_PIN, risk: "standard" });
  const h1 = env.commit("fix-p1.mjs", "export const safe = true;\n");
  const remark = {
    id: "PRRT_ci_p1",
    source: "bot",
    file: "fix-p1.mjs",
    line: 1,
    title: "P1 null deref",
    body: "P1: null deref on empty input",
    urgent: true,
    head: env.base,
  };
  const [{ key: remarkKey }] = prRemarkFindings([remark]);
  const closedFinding = {
    key: remarkKey,
    class: "pr-remark",
    source: "bot",
    anchor: `bot ${remark.id}`,
    weight: "P1",
    gateWeight: "P1",
    file: "fix-p1.mjs",
    line: 1,
    title: remark.title,
    evidence: remark.body,
    status: "closed",
    unchecked: false,
    firstSeenHead: env.base,
    lastCheckedHead: h1,
  };
  const round1Entry = { number: 1, head: h1, findingKeys: [remarkKey] };
  const r1 = env.makeReceipt({
    head: h1,
    collectionId: `preflight-collect:${h1}:1`,
    runId: "44444444-4444-4444-8444-444444444444",
    outcome: "clean",
    round: 1,
    spent: true,
    verification: { ...VERIFY_CMD, source: "ci", exitCode: 0, ci: { check: "validate", head: h1, runId: 901 } },
    reviewExtra: {
      startedAt: "2026-12-21T00:00:00.000Z",
      record: {
        outcome: "clean",
        findings: [closedFinding],
        rounds: [round1Entry],
      },
    },
  });
  r1.prRemarks = [remark];
  env.writeReceipt(r1);

  // Follow-up CI fix commit h2 has its own CI-verified clean receipt, carrying the closed P1 record from h1.
  const h2 = env.commit("fix-ci.mjs", "export const ciFix = true;\n");
  const r2 = env.makeReceipt({
    head: h2,
    collectionId: `preflight-collect:${h2}:1`,
    runId: "55555555-5555-4555-8555-555555555555",
    outcome: "clean",
    round: 2,
    spent: true,
    verification: { ...VERIFY_CMD, source: "ci", exitCode: 0, ci: { check: "validate", head: h2, runId: 902 } },
    reviewExtra: {
      startedAt: "2026-12-21T00:01:00.000Z",
      record: {
        outcome: "clean",
        findings: [closedFinding],
        rounds: [round1Entry, { number: 2, head: h2, findingKeys: [] }],
      },
    },
  });
  env.writeReceipt(r2);

  // Simulate shipGate passing either request.preflight (no ciVerification field) or resolved effectivePins.
  const preflightRequestWithoutCiPin = env.makeRequest(h2, { n: 1 });
  assert.equal(preflightRequestWithoutCiPin.ciVerification, undefined);
  assert.ok(lateFixReceipt(preflightRequestWithoutCiPin, env.binding, h1), "lateFixReceipt must resolve ciVerification from pins binding");
  const resolved = effectivePins({ pins: env.binding });
  assert.ok(lateFixReceipt(resolved, env.binding, h1));

  // verifiesGreptileFix on h2 confirms the P1 fix from h1's CI-verified receipt.
  const verified = verifiesGreptileFix(
    r2,
    { id: remark.id, source: "bot", head: remark.head, comment: { body: remark.body }, at: Date.parse("2026-12-20T23:59:00.000Z") },
    h2,
    fixed => lateFixReceipt(preflightRequestWithoutCiPin, env.binding, fixed, { historical: true }),
  );
  assert.equal(verified, true);
});

test("MONO-1027: fast-path workerFixed preserves must-file separateIssues P2 after fixing a round-1 P1 blocker", async t => {
  const env = makeAttemptEnv(t, { issue: "MONO-1027", hostVerification: false, ciVerification: null, risk: "standard" });
  const h1 = env.commit("feature.mjs", "export const v = -1;\n");

  const p1Blocker = {
    key: "p1-blocker",
    class: "wrong-result",
    file: "feature.mjs",
    anchor: "export const v",
    line: 1,
    title: "Returns negative value",
    trigger: "normal call",
    evidence: "v is -1",
    weight: "P1",
    gateWeight: "P1",
    danger: false,
    dangerMaximum: false,
    origin: "introduced",
    status: "confirmed",
    outcome: "confirmed",
    unchecked: true,
    outOfContract: false,
    riskRaised: false,
    lastCheckedHead: h1,
  };
  const separateP2 = {
    key: "sep-p2",
    class: "rare-edge-case",
    file: "feature.mjs",
    anchor: "export const v",
    line: 1,
    title: "Exotic serializer edge",
    trigger: "custom proxy serializer",
    evidence: "non-plain object input",
    section: "separate-issue",
    whyNeeded: "Tracks rare custom serializer compatibility.",
    weight: "P2",
    gateWeight: "P2",
    danger: false,
    dangerMaximum: false,
    origin: "introduced",
    status: "confirmed",
    outcome: "confirmed",
    unchecked: true,
    outOfContract: false,
    riskRaised: false,
    lastCheckedHead: h1,
  };
  const simplification = { file: "feature.mjs", line: 1, title: "Inline helper", suggestion: "Return constant directly." };

  const r1 = env.makeReceipt({
    head: h1,
    collectionId: `preflight-collect:${h1}:1`,
    runId: "66666666-6666-4666-8666-666666666666",
    outcome: "not-converged",
    round: 1,
    spent: true,
    verification: { ...VERIFY_CMD, exitCode: null },
    workerVerification: { head: h1, exitCode: 0 },
    reviewExtra: {
      startedAt: "2026-12-21T00:00:00.000Z",
      successors: [],
      simplifications: [simplification],
      record: {
        outcome: "not-converged",
        findings: [p1Blocker, separateP2],
        successorKeys: [separateP2.key],
        simplifications: [simplification],
        rounds: [{ number: 1, head: h1, findingKeys: [p1Blocker.key, separateP2.key] }],
      },
    },
  });
  env.writeReceipt(r1);

  // Worker fixes the P1 blocker on h2 and verifies the final head on the fast path.
  const h2 = env.commit("feature.mjs", "export const v = 1;\n");
  const req2 = env.makeRequest(h2, { n: 1, workerVerification: { head: h2, exitCode: 0 } });
  admitRound(env.root, "MONO-1027", 1, req2);
  const result = await verifyPreflight({ ...req2, collect: true });
  assert.match(result.reason, /review clean-with-successors/);
  assert.match(result.reason, /must-file P2 feature\.mjs:1 Exotic serializer edge/);
  assert.match(result.reason, /Можно проще: feature\.mjs:1 Inline helper/);

  const saved = JSON.parse(fs.readFileSync(result.receipt.path, "utf8")).receipt;
  assert.equal(saved.review.outcome, "clean-with-successors");
  assert.deepEqual(saved.review.successors, [{
    key: separateP2.key,
    origin: "introduced",
    section: "separate-issue",
    whyNeeded: separateP2.whyNeeded,
    line: "must-file P2 feature.mjs:1 Exotic serializer edge",
  }]);
  assert.deepEqual(saved.review.simplifications, [simplification]);
});

// Simulate older launch metadata. The fixture pack is a separate copy of this checkout.
const priorLaunch = { ...FIXTURE_IDENTITY, packVersion: '0.87.0' };
function afterRecheck(t) {
  const env = makeAttemptEnv(t, { risk: 'risky', launch: priorLaunch });
  const receipts = [];
  for (const round of [1, 2, 3]) {
    const head = env.commit('edit.txt', 'round ' + round);
    const receipt = env.makeReceipt({
      head, round, runId: '11111111-1111-4111-8111-11111111111' + round,
      outcome: round === 3 ? 'clean-with-successors' : 'not-converged',
      verification: { ...VERIFY_CMD, exitCode: null }, workerVerification: { head, exitCode: 0 },
      reviewExtra: {
        record: { findings: [], round: { number: round, head, scope: round === 3 ? 'recheck-only' : 'full' } },
        successors: [{ key: 't', line: 'must-file P2 follow-up' }],
      },
    });
    receipt.recordedAt = '2026-12-21T00:00:0' + round + '.000Z';
    env.writeReceipt(receipt);
    receipts.push(receipt);
  }
  const source = receipts.at(-1);
  const request = head => ({
    ...env.makeRequest(head, { workerVerification: { head, exitCode: 0 } }),
    prRemarks: [{ id: 'IC_fix', source: 'owner', file: 'edit.txt', line: 1,
      title: 'Stale position', body: 'Reject edits after undo', urgent: false, head: source.head }],
  });
  return { ...env, request, source };
}

test('MONO-1209: a confirmed owner fix after the recheck binds one verified request, never a fourth review', async t => {
  const env = afterRecheck(t);
  const head = env.commit('edit.txt', 'fix');
  const request = env.request(head);
  await assert.rejects(verifyPreflight(request, null, true), /clean head .* is final/);
  const { fixScope } = await verifyPreflight(request, null, true, { confirmFix: true });
  assert.ok(fixScope);
  const collect = async (r, scope) => {
    const admission = admitRound(env.root, 'MONO-884', 1, r);
    await verifyPreflight({ ...r, collect: true }, null, false, {
      fixScope: scope, runReviewRound: () => assert.fail('no extra round'),
    });
    recordResult(env.root, 'MONO-884', 1, admission, { status: 'done' });
    return JSON.parse(fs.readFileSync(path.join(env.evidenceRoot, r.head + '.json'))).receipt;
  };
  const receipt = await collect(request, fixScope);
  assert.equal(receipt.review.fixOf, env.source.runId);
  assert.equal(receipt.review.spent, false);
  assert.equal(receipt.review.round, 3);
  assert.deepEqual(receipt.review.successors, env.source.review.successors);
  assert.deepEqual(receipt.review.record, env.source.review.record);
  assert.equal(receipt.review.outcome, 'clean-with-successors');
  assert.equal((await verifyPreflight(request)).receipt.runId, receipt.runId);
  const another = env.request(env.commit('edit.txt', 'other change'));
  await assert.rejects(verifyPreflight(another, null, true), /clean head .* is final/);
  await assert.rejects(collect(another, fixScope), /confirmation|confirmed fix/);
});

test('MONO-1209: stale or failed verification and an unaccepted recheck cannot certify a fix', async t => {
  const env = afterRecheck(t);
  const request = env.request(env.commit('edit.txt', 'change'));
  const prepare = r => verifyPreflight(r, null, true, { confirmFix: true });
  for (const workerVerification of [undefined, { head: request.head, exitCode: 1 }, { head: env.source.head, exitCode: 0 }]) {
    await assert.rejects(prepare({ ...request, workerVerification }), /verification|review round limit/);
  }
  env.source.review.outcome = 'not-converged';
  env.writeReceipt(env.source);
  await assert.rejects(prepare(request), /recheck|not-converged/);
});

test('MONO-1209: confirmation follows the merge base and task on the same head', async t => {
  const { recordTaskChange } = await import('./orchestrator/command-state.mjs');
  const env = afterRecheck(t);
  const request = env.request(env.commit('edit.txt', 'fix'));
  const confirm = async () => (await verifyPreflight(request, null, true, { confirmFix: true })).fixScope;
  const original = await confirm();
  const git = (...args) => execFileSync('git', args, { cwd: env.repo, encoding: 'utf8' }).trim();
  const branch = git('branch', '--show-current');
  git('checkout', '-q', 'review-base');
  env.commit('elsewhere.txt', 'unrelated');
  git('checkout', '-q', branch);
  assert.equal(git('merge-base', 'review-base', request.head), env.base);
  assert.equal(await confirm(), original);
  git('checkout', '-q', 'review-base');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'merge', '--no-edit', env.source.head);
  git('checkout', '-q', branch);
  assert.equal(git('merge-base', 'review-base', request.head), env.source.head);
  const updated = await confirm();
  assert.notEqual(original, updated);
  const url = 'https://linear.app/example/issue/MONO-884/test#comment-1';
  recordTaskChange(path.dirname(env.binding.file), url, 'Изменение задачи. ' + url + '\nDifferent requirement.');
  admitRound(env.root, 'MONO-884', 1, request);
  await assert.rejects(verifyPreflight({ ...request, collect: true }, null, false, { fixScope: updated }), /stale fix confirmation/);
  assert.equal(fs.existsSync(path.join(env.evidenceRoot, request.head + '.json')), false);
});

test('MONO-1209: the collector preserves launch pins after conflict resolution and the pinned copy reads the result after main advances', async t => {
  const { collectorStop, collectorScript } = await import('./orchestrator/collector.mjs');
  const { recordTaskChange } = await import('./orchestrator/command-state.mjs');
  const { readLedger } = await import('./review-rounds.mjs');
  const { lockTreeDead } = await import('./runtime.mjs');
  const env = afterRecheck(t);
  const git = (...args) => execFileSync('git', args, { cwd: env.repo, encoding: 'utf8' }).trim();
  const options = { root: env.root, issue: 'MONO-884', attempt: 1 };
  const branch = git('branch', '--show-current');
  git('checkout', '-q', 'review-base');
  const base = env.commit('edit.txt', 'main');
  git('checkout', '-q', branch);
  assert.throws(() => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'merge', '--no-edit', 'review-base'));
  assert.equal(git('diff', '--name-only', '--diff-filter=U'), 'edit.txt');
  const head = env.commit('edit.txt', 'main + fix');
  const url = 'https://linear.app/example/issue/MONO-884/test#comment-1';
  recordTaskChange(path.dirname(env.binding.file), url, 'Изменение задачи. ' + url + '\nFix stale edit.');
  const request = env.request(head);
  const before = fs.readFileSync(env.binding.file);
  const pathToReport = path.join(env.root, 'reports', options.issue + '-mono-deliver.json');
  atomicJson(pathToReport, {
    ...priorLaunch, issue: options.issue, attempt: 1, stage: 'mono-deliver', kind: 'phase',
    phase: 'preflight', status: 'parked', sequence: 2, head,
    capsule: { phase: 'preflight', head, decisions: [], writable_roots: [env.repo] },
  });
  const input = path.join(env.scratch, 'confirmed.json');
  atomicJson(input, request);
  const current = packLayout().script('orchestrator/collector.mjs');
  assert.notEqual(current, collectorScript(options));
  const holder = JSON.parse(execFileSync(process.execPath, [current, 'start', '--root', env.root, '--issue',
    options.issue, '--attempt', '1', '--confirmed-fix', input], { encoding: 'utf8' }));
  try {
    const until = Date.now() + 90_000;
    const result = () => readLedger(env.root, options.issue, 1).at(-1)?.result;
    while (!result() && Date.now() < until && !lockTreeDead(holder)) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(result()?.status, 'done', JSON.stringify(result()));
    assert.match(result().gate, /^gate preflight: pass:/);
    git('checkout', '-q', 'review-base');
    env.commit('elsewhere.txt', 'unrelated change after collection');
    git('checkout', '-q', branch);
    assert.equal(git('merge-base', 'review-base', head), base);
    const readback = execFileSync(process.execPath, [packLayout(env.pins.packRoot).script('gate.mjs'),
      'preflight', '--request', input], { encoding: 'utf8' });
    assert.match(readback, /^gate preflight: pass:/);
    const file = (await verifyPreflight(request)).receipt.path;
    const { receipt } = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(receipt.head, head);
    assert.equal(receipt.base, base);
    assert.equal(receipt.packRoot, env.pins.packRoot);
    assert.deepEqual(fs.readFileSync(env.binding.file), before);
    assert.equal(receipt.review.fixOf, env.source.runId);
    assert.equal(receipt.review.taskChanges[0].url, url);
    assert.notEqual(receipt.review.contractDigest, env.contractDigest);
    assert.deepEqual(receipt.review.successors, env.source.review.successors);
    assert.equal(receipt.review.spent, false);
    assert.equal(fs.readdirSync(path.join(env.evidenceRoot, 'history')).length, 4);
    assert.ok(await isCleanCollectedReceipt(receipt, request, env.pins));
  } finally {
    if (!lockTreeDead(holder)) collectorStop(options, 'SIGTERM', { expect: holder });
    const until = Date.now() + 15_000;
    while (!lockTreeDead(holder) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(lockTreeDead(holder));
  }
});

import { fixturePack, registerFixtureCatalog } from "./test-fixtures/decision-home.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test, { atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { digest, resolveModelRoutes, REVIEW_PRODUCER } from "./runtime.mjs";
import { installReviewClis } from "./test-fixtures/review-clis.mjs";
import { effectivePins, sha256File } from "./orchestrator/command-state.mjs";
import * as reviewRoundsModule from "./review-rounds.mjs";
import {
  admitRound,
  hostRunsInProgress,
  readCiVerified,
  readLedger,
  recordResult,
  writeCiFallback,
  writeCiVerified,
} from "./review-rounds.mjs";
import {
  evaluateNamedCheckRuns,
  readCommitCheckRuns,
} from "./orchestrator/landing-guard.mjs";
import * as collectorModule from "./orchestrator/collector.mjs";
import { collectOnce } from "./orchestrator/collector.mjs";
import {
  CI_EVENT_FAST_POLL_MS,
  CI_EVENT_FAST_WINDOW_MS,
  CI_EVENT_POLL_MS,
  judgeHeadVerification,
  reviewCI,
  validatePreflight,
  verifyPreflight,
  watchPinnedCiCheck,
} from "./gate.mjs";
import {
  checkReadyChecks,
  requiredReadyState,
} from "./ship-pr.mjs";

const PACK_ROOT = fixturePack();
const FIXTURE_IDENTITY = { packVersion: "fixture", sourceCommit: "b".repeat(40), surfaceRevision: 6 };
const PASS_CMD = { command: process.execPath, args: ["-e", "process.exit(0)"] };
const FAIL_CMD = { command: process.execPath, args: ["-e", "process.exit(42)"] };
const CI_PIN = { check: "validate", waitSec: 900 };
const REPO_SLUG = "owner/repo";

// Regexes from .claude/skills/session-audit/scripts/measure.mjs (U7/U1 contract).
const MEASURE_CI_START = /ci wait start ([0-9a-f]{40})\b/;
const MEASURE_CI_END = /ci wait end ([0-9a-f]{40})\s+(\S+)/;

function makeCollectorEnv(t, {
  issue = "MONO-885",
  hostVerification = true,
  ciVerification = CI_PIN,
  verification = PASS_CMD,
  risk = "standard",
  remoteUrl = `https://github.com/${REPO_SLUG}.git`,
} = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-ci-wait-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const repo = path.join(scratch, "repo");
  const root = path.join(scratch, "orchestrator");
  const evidenceRoot = path.join(scratch, "evidence");
  const reportsDir = path.join(root, "reports");
  const skillsRoot = PACK_ROOT;
  for (const dir of [repo, root, evidenceRoot, reportsDir]) fs.mkdirSync(dir, { recursive: true });

  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
  git("init", "-q", "-b", `mono/${issue.toLowerCase()}`);
  git("remote", "add", "origin", remoteUrl);
  fs.writeFileSync(path.join(repo, ".gitignore"), ".orchestrator/\n");
  fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
  atomicJson(path.join(repo, ".agents/mono-workflow.config.json"), {
    schemaVersion: 1,
    projectName: "CI Wait Fixture",
    linearTeam: "Mono",
    languages: { linear: "Russian", repo: "English" },
    deploy: { targets: [{ kind: "pack" }] },
    orchestration: {
      dispatch: { verification },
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
  const contractText = `# ${issue}\n\nVerify CI wait collector and draft exit.\n`;
  fs.writeFileSync(path.join(snapshotDir, `issue-${issue}.md`), contractText);
  const contractDigest = digest(contractText);

  const modelRoutes = resolveModelRoutes(repo, base, "worker-default", { packRoot: PACK_ROOT, skillsRoot });
  const pinsFile = path.join(dispatchDir, "pins.json");
  const pins = {
    product: "ci-wait-fixture",
    root,
    worktree: repo,
    branch: `mono/${issue.toLowerCase()}`,
    base,
    baseRef: "review-base",
    packRoot: PACK_ROOT,
    skillsRoot,
    ...FIXTURE_IDENTITY,
    evidenceRoot,
    verification,
    risk,
    critical: null,
    modelRoutes,
    shipRepo: REPO_SLUG,
    workerWritableRoots: [repo],
    ...(hostVerification ? { hostVerification: true } : {}),
    ...(ciVerification ? { ciVerification } : {}),
  };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  const entry = {
    issue,
    attempt: 1,
    stage: "mono-deliver",
    worktree: repo,
    branch: pins.branch,
    packRoot: PACK_ROOT,
    skillsRoot,
    ...FIXTURE_IDENTITY,
    workerWritableRoots: [repo],
    pins: binding,
    pinsVersion: 0,
  };
  atomicJson(path.join(root, "workers.json"), { [issue]: entry });

  const options = { root, issue, attempt: 1, ciPollMs: 0 };
  const logFile = path.join(reportsDir, `${issue}-collector-a1.log`);
  const readLog = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "");

  const makeRequest = (head, { n = 1, workerVerification, collect = false } = {}) => ({
    product: pins.product,
    collectionId: `preflight-collect:${head}:${n}`,
    root,
    worktree: repo,
    head,
    packRoot: PACK_ROOT,
    skillsRoot,
    ...FIXTURE_IDENTITY,
    baseRef: "review-base",
    evidenceRoot,
    verification,
    risk,
    critical: null,
    modelRoutes,
    workerWritableRoots: [repo],
    pins: binding,
    collect,
    ...(workerVerification !== undefined ? { workerVerification } : {}),
  });

  const seedPriorRound = (head, { outcome = "not-converged", runId = "11111111-1111-4111-8111-111111111111" } = {}) => {
    const receipt = {
      producer: REVIEW_PRODUCER,
      recordedAt: "2026-12-21T00:00:00.000Z",
      product: pins.product,
      collectionId: `preflight-collect:${head}:1`,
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
        spent: true,
        round: 1,
        successors: [],
        record: {
          outcome,
          findings: outcome === "clean" ? [] : [{ id: "F1", weight: "P2", status: "open", file: "a.txt", line: 1, title: "Fix" }],
        },
        contractDigest,
        limit: 1,
        attemptLimit: 2,
      },
      verification: {
        ...verification,
        ...(ciVerification ? { source: "ci", ci: { check: ciVerification.check, head, runId: 100 } } : {}),
        exitCode: 0,
      },
      consistency: { passed: true, error: null },
    };
    atomicJson(path.join(evidenceRoot, "history", `${runId}.json`), { receipt });
    atomicJson(path.join(evidenceRoot, `${head}.json`), { receipt });
    return receipt;
  };

  return {
    scratch,
    repo,
    root,
    evidenceRoot,
    base,
    commit,
    entry,
    pins: effectivePins(entry),
    binding,
    options,
    modelRoutes,
    readLog,
    makeRequest,
    seedPriorRound,
  };
}

const makeRun = ({ id = 101, name = "validate", head, status = "completed", conclusion = "success", completed_at = "2026-12-21T01:00:00Z" }) => ({
  id,
  name,
  head_sha: head,
  status,
  conclusion,
  completed_at: status === "completed" ? completed_at : null,
});

test("shared check-runs reader filters exact head_sha, paginates, and selects latest completed run", () => {
  const head = "a".repeat(40);
  const older = "b".repeat(40);
  const endpoints = [];
  const page1 = [
    ...Array.from({ length: 99 }, (_, i) => makeRun({ id: i + 1, name: `other-${i}`, head })),
    makeRun({ id: 200, name: "validate", head: older, conclusion: "success", completed_at: "2026-12-21T02:00:00Z" }),
  ];
  const page2 = [
    makeRun({ id: 201, name: "validate", head, conclusion: "failure", completed_at: "2026-12-21T01:00:00Z" }),
    makeRun({ id: 202, name: "validate", head, conclusion: "success", completed_at: "2026-12-21T01:05:00Z" }),
  ];
  const runs = readCommitCheckRuns(REPO_SLUG, head, {
    readPage(endpoint) {
      endpoints.push(endpoint);
      if (endpoint.endsWith("page=1")) return { total_count: 102, check_runs: page1 };
      if (endpoint.endsWith("page=2")) return { total_count: 102, check_runs: page2 };
      throw new Error(`unexpected endpoint ${endpoint}`);
    },
  });
  assert.deepEqual(endpoints, [
    `repos/${REPO_SLUG}/commits/${head}/check-runs?filter=all&per_page=100&page=1`,
    `repos/${REPO_SLUG}/commits/${head}/check-runs?filter=all&per_page=100&page=2`,
  ]);
  assert.equal(runs.some(run => run.id === 200), false, "check run for another head_sha must be dropped");
  const evaluated = evaluateNamedCheckRuns(runs, "validate");
  assert.equal(evaluated.state, "completed");
  assert.equal(evaluated.conclusion, "success");
  assert.equal(evaluated.selected.id, 202, "latest completed run on manual rerun wins");

  assert.equal(evaluateNamedCheckRuns([makeRun({ id: 1, name: "other", head })], "validate").state, "absent");
  assert.equal(
    evaluateNamedCheckRuns([
      makeRun({ id: 201, name: "validate", head, conclusion: "failure" }),
      makeRun({ id: 203, name: "validate", head, status: "in_progress", conclusion: null }),
    ], "validate").state,
    "pending",
  );
});

test("MONO-1102: CI and review overlap for every non-Mono ciVerification repo, poll every 3s for first 2m then 30s, and removed Mono-only hardcode & serial waitCiBeforeCollection", async t => {
  assert.equal(CI_EVENT_FAST_POLL_MS, 3_000, "initial CI poll interval must be 3s");
  assert.equal(CI_EVENT_FAST_WINDOW_MS, 120_000, "fast CI poll window must be 2 minutes");
  assert.equal(CI_EVENT_POLL_MS, 30_000, "steady-state CI poll interval must be 30s");
  assert.equal("isMonoCiReview" in reviewRoundsModule, false, "darkdepot/mono hardcode isMonoCiReview must be removed");
  assert.equal("waitCiBeforeCollection" in collectorModule, false, "serial waitCiBeforeCollection must be removed");

  const env = makeCollectorEnv(t, {
    issue: "APP-42",
    hostVerification: true,
    ciVerification: { check: "ci-tests", waitSec: 900 },
    verification: FAIL_CMD,
  });
  const h1 = env.commit("src.txt", "non-mono feature\n");
  const req1 = env.makeRequest(h1, { n: 1 });
  const adm1 = admitRound(env.root, "APP-42", 1, req1);
  const collectionRunFile = path.join(env.root, "consumed", "APP-42-a1", "collection-running.json");

  let hostCalls = 0;
  const forbidHost = async () => {
    hostCalls += 1;
    throw new Error("host verification must not run when ciVerification overlaps with review");
  };
  const cleanReviewRecord = { outcome: "clean", findings: [], failures: [], unreviewedFiles: [], costs: [] };

  let releaseCi;
  const ciGate = new Promise(resolve => { releaseCi = resolve; });
  let ciResolved = false;
  let reviewStartedWhileCiOpen = false;
  let hostReservedDuringReview = null;
  const sleepDurations = [];
  let ciPollCount = 0;
  let clock = Date.parse("2026-12-22T10:00:00.000Z");

  const res1 = await verifyPreflight({ ...req1, collect: true }, null, false, {
    runHostVerification: forbidHost,
    now: () => clock,
    sleep: async ms => { sleepDurations.push(ms); clock += ms; },
    readPrHead: () => h1,
    readCiChecks: async () => {
      ciPollCount += 1;
      if (ciPollCount === 1) {
        await ciGate;
        return [makeRun({ id: 4201, name: "ci-tests", head: h1, status: "in_progress", conclusion: null })];
      }
      return [{
        ...makeRun({ id: 4201, name: "ci-tests", head: h1, status: "completed", conclusion: "success" }),
        app: { slug: "github-actions" },
        details_url: `https://github.com/${REPO_SLUG}/actions/runs/94201/job/4201`,
      }];
    },
    readWorkflowRun: () => ({
      id: 94201,
      event: "pull_request",
      path: ".github/workflows/ci.yml",
      head_sha: h1,
      head_repository: { full_name: REPO_SLUG },
      pull_requests: [{ number: 42, head: { sha: h1 }, base: { ref: "review-base", sha: env.base } }],
      status: "completed",
      conclusion: "success",
    }),
    runReviewRound: async () => {
      reviewStartedWhileCiOpen = !ciResolved;
      hostReservedDuringReview = JSON.parse(fs.readFileSync(collectionRunFile, "utf8")).hostVerification;
      ciResolved = true;
      releaseCi();
      return cleanReviewRecord;
    },
  });
  recordResult(env.root, "APP-42", 1, adm1, { status: "done" });

  assert.equal(hostCalls, 0);
  assert.equal(reviewStartedWhileCiOpen, true, "non-Mono repo review must start while CI is still open");
  assert.equal(hostReservedDuringReview, false, "non-Mono ciVerification must not reserve hostVerification");
  assert.deepEqual(sleepDurations, [3_000], "initial CI watch poll within first 2 minutes must use 3s interval");
  assert.match(res1.reason, /review clean \(round 1 of 1\) and CI \(ci-tests #4201\) verification verified on head/);
  const rec1 = JSON.parse(fs.readFileSync(res1.receipt.path, "utf8")).receipt;
  assert.equal(rec1.verification.source, "ci");
  assert.equal(rec1.verification.host, undefined);
  assert.deepEqual(rec1.verification.ci, { check: "ci-tests", head: h1, runId: 4201 });
  assert.equal(validatePreflight(rec1, h1, env.base, { pins: env.pins, binding: env.binding, expectedVerification: FAIL_CMD }).includes("review clean"), true);

  // External / non-Actions check-run (no /actions/runs/ URL) on a non-Mono repo also succeeds when head_sha matches.
  const extEnv = makeCollectorEnv(t, {
    issue: "APP-43",
    hostVerification: true,
    ciVerification: { check: "ci-tests", waitSec: 900 },
    verification: FAIL_CMD,
  });
  const h2 = extEnv.commit("src2.txt", "third-party CI\n");
  const req2 = extEnv.makeRequest(h2, { n: 1 });
  const adm2 = admitRound(extEnv.root, "APP-43", 1, req2);
  const res2 = await verifyPreflight({ ...req2, collect: true }, null, false, {
    runHostVerification: forbidHost,
    readPrHead: () => h2,
    readCiChecks: () => [makeRun({ id: 4202, name: "ci-tests", head: h2, status: "completed", conclusion: "success" })],
    runReviewRound: async () => cleanReviewRecord,
  });
  recordResult(extEnv.root, "APP-43", 1, adm2, { status: "done" });
  const rec2 = JSON.parse(fs.readFileSync(res2.receipt.path, "utf8")).receipt;
  assert.equal(rec2.verification.source, "ci");
  assert.deepEqual(rec2.verification.ci, { check: "ci-tests", head: h2, runId: 4202 });

  // Moved PR head refuses stale request and aborts parallel review without spending a round.
  const staleEnv = makeCollectorEnv(t, {
    issue: "APP-44",
    hostVerification: true,
    ciVerification: { check: "ci-tests", waitSec: 900 },
    verification: FAIL_CMD,
  });
  const h3 = staleEnv.commit("src3.txt", "stale head\n");
  const movedPrHead = "4".repeat(40);
  const req3 = staleEnv.makeRequest(h3, { n: 1 });
  const adm3 = admitRound(staleEnv.root, "APP-44", 1, req3);
  let staleReviewAborted = false;
  await assert.rejects(
    () => verifyPreflight({ ...req3, collect: true }, null, false, {
      runHostVerification: forbidHost,
      readPrHead: () => movedPrHead,
      readCiChecks: () => [],
      runReviewRound: async (_input, { signal }) => new Promise(resolve => {
        signal?.addEventListener("abort", () => { staleReviewAborted = true; }, { once: true });
        setTimeout(() => resolve(cleanReviewRecord), 30_000).unref?.();
      }),
    }),
    new RegExp(`PR head moved to ${movedPrHead}`),
  );
  recordResult(staleEnv.root, "APP-44", 1, adm3, { status: "done" });
  assert.equal(staleReviewAborted, true);
  assert.deepEqual(hostRunsInProgress(staleEnv.root), []);
});

test("MONO-1085 / MONO-885 U9: ship-pr.mjs ready evaluates latest HEAD checks once without a second polling loop", async () => {
  const head = "c".repeat(40);
  const older = "d".repeat(40);
  const checkRun = (name, { status = "COMPLETED", conclusion = "SUCCESS", sha = head, appSlug = "github-actions", completedAt } = {}) => ({
    __typename: "CheckRun",
    name,
    status,
    conclusion: status === "COMPLETED" ? conclusion : null,
    head: sha,
    ...(completedAt ? { completedAt } : {}),
    checkSuite: { commit: { oid: sha }, app: { slug: appSlug } },
  });
  const makeSnap = (checks, requiredChecks = ["ship-req"]) => ({
    head, checks, requiredChecks, rules: { available: true },
  });

  // 1. Missing optional check does not block; skipped and neutral on required checks pass.
  const passState = requiredReadyState({
    snapshot: makeSnap([
      checkRun("validate", { conclusion: "SKIPPED" }),
      checkRun("ship-req", { conclusion: "NEUTRAL" }),
    ]),
    head,
    policy: { requiredChecks: ["ship-req"] },
    ciCheck: "validate",
  });
  assert.equal(passState.ok, true);
  assert.deepEqual(passState.deferred, []);

  // 2. Latest event for HEAD wins (earlier red superseded by later green); single check, no poll loop.
  const rerunPassed = checkReadyChecks({
    snapshot: makeSnap([
      checkRun("validate", { conclusion: "FAILURE", completedAt: "2026-12-21T05:00:00.000Z" }),
      checkRun("validate", { conclusion: "SUCCESS", completedAt: "2026-12-21T05:05:00.000Z" }),
      checkRun("ship-req", { conclusion: "SUCCESS" }),
    ]),
    head,
    policy: {},
    ciCheck: "validate",
  });
  assert.equal(rerunPassed.ok, true);

  // 3. Pending required check refuses immediately without polling; absent required check (e.g. ready_for_review) is deferred for merge gate.
  assert.throws(
    () => checkReadyChecks({
      snapshot: makeSnap([checkRun("validate", { status: "IN_PROGRESS" }), checkRun("ship-req", { conclusion: "SUCCESS" })]),
      head, policy: {}, ciCheck: "validate",
    }),
    /stays draft: required CI checks not green on head \(pending: validate\)/,
  );
  const deferredOnOldHead = checkReadyChecks({
    snapshot: makeSnap([checkRun("validate", { conclusion: "SUCCESS", sha: older }), checkRun("ship-req", { conclusion: "SUCCESS" })]),
    head, policy: {}, ciCheck: "validate",
  });
  assert.equal(deferredOnOldHead.ok, true);
  assert.deepEqual(deferredOnOldHead.deferred, ["validate"]);

  // 4. Optional red check on head does not block leaving Draft when required checks are green; required red check does block.
  const optionalRedPassed = checkReadyChecks({
    snapshot: makeSnap([
      checkRun("validate", { conclusion: "SUCCESS" }),
      checkRun("ship-req", { conclusion: "SUCCESS" }),
      checkRun("optional-lint", { conclusion: "FAILURE" }),
    ]),
    head, policy: {}, ciCheck: "validate",
  });
  assert.equal(optionalRedPassed.ok, true);
  assert.throws(
    () => checkReadyChecks({
      snapshot: makeSnap([
        checkRun("validate", { conclusion: "SUCCESS" }),
        checkRun("ship-req", { conclusion: "FAILURE" }),
      ]),
      head, policy: {}, ciCheck: "validate",
    }),
    /stays draft: failed CI on head: ship-req/,
  );

  // 5. Ignored Greptile app failure does not block draft exit.
  const greptileIgnored = requiredReadyState({
    snapshot: makeSnap([
      checkRun("validate", { conclusion: "SUCCESS" }),
      checkRun("ship-req", { conclusion: "SUCCESS" }),
      checkRun("Greptile Review", { conclusion: "FAILURE", appSlug: "greptile-apps" }),
    ]),
    head,
    policy: { shipBotMode: "on-demand" },
    ciCheck: "validate",
  });
  assert.equal(greptileIgnored.ok, true);
});

test("MONO-1102 e2e: non-Mono ciVerification repo overlaps gh check-runs with review CLI and emits measure.mjs ci wait start/end lines", async t => {
  const env = makeCollectorEnv(t, {
    issue: "APP-1102",
    hostVerification: true,
    ciVerification: { check: "ci-tests", waitSec: 3600 },
    verification: FAIL_CMD,
  });
  const bin = path.join(env.scratch, "bin");
  fs.mkdirSync(bin);
  installReviewClis(bin, { packRoot: PACK_ROOT, model: env.modelRoutes.roles["code-review"].model });

  const traceFile = path.join(env.scratch, "trace.jsonl");
  const reviewStartedFile = path.join(env.scratch, "review-started");
  const reviewExe = env.modelRoutes.roles["code-review"].engine === "codex" ? "codex" : "claude";
  const realReview = path.join(bin, `${reviewExe}.real`);
  fs.renameSync(path.join(bin, reviewExe), realReview);
  fs.writeFileSync(path.join(bin, reviewExe), `#!${process.execPath}
const fs = require('node:fs'), { spawnSync } = require('node:child_process');
const isReview = process.argv.includes('exec') || process.argv.includes('-p');
const start = Date.now();
if (isReview) fs.writeFileSync(${JSON.stringify(reviewStartedFile)}, String(start));
const r = spawnSync(${JSON.stringify(realReview)}, process.argv.slice(2), { stdio: 'inherit' });
if (isReview) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
const end = Date.now();
if (isReview) fs.appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ who: 'review', start, end }) + '\\n');
process.exit(r.status ?? 1);
`, { mode: 0o700 });

  const head = env.commit("feature.txt", "non-mono parallel ci e2e\n");
  fs.writeFileSync(path.join(bin, "gh"), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'pr' && args[1] === 'list') {
  console.log(JSON.stringify([{ number: 88, headRefOid: ${JSON.stringify(head)}, isCrossRepository: false }]));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1] || '').includes('/check-runs')) {
  const start = Date.now();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !fs.existsSync(${JSON.stringify(reviewStartedFile)})) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  const sawReview = fs.existsSync(${JSON.stringify(reviewStartedFile)});
  if (sawReview) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
  const end = Date.now();
  fs.appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ who: 'ci', start, end, sawReview }) + '\\n');
  console.log(JSON.stringify({
    total_count: 1,
    check_runs: [{
      id: 8801,
      name: 'ci-tests',
      head_sha: ${JSON.stringify(head)},
      status: 'completed',
      conclusion: 'success',
      completed_at: '2026-12-22T09:10:00Z',
      app: { slug: 'github-actions' },
      details_url: 'https://github.com/${REPO_SLUG}/actions/runs/98801/job/8801',
    }],
  }));
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'repos/${REPO_SLUG}/actions/runs/98801') {
  console.log(JSON.stringify({
    id: 98801,
    event: 'pull_request',
    path: '.github/workflows/ci.yml',
    head_sha: ${JSON.stringify(head)},
    head_repository: { full_name: '${REPO_SLUG}' },
    pull_requests: [{ number: 88, head: { sha: ${JSON.stringify(head)} }, base: { ref: 'review-base', sha: ${JSON.stringify(env.base)} } }],
    status: 'completed',
    conclusion: 'success',
  }));
  process.exit(0);
}
console.error('unexpected gh call: ' + args.join(' '));
process.exit(1);
`, { mode: 0o700 });

  const savedEnv = {
    PATH: process.env.PATH,
    MONO_HOST_SLOTS_DIR: process.env.MONO_HOST_SLOTS_DIR,
    MONO_CLAUDE_LOGIN_CHECK: process.env.MONO_CLAUDE_LOGIN_CHECK,
    MONO_LOGIN_PROBE_BIN: process.env.MONO_LOGIN_PROBE_BIN,
  };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.MONO_HOST_SLOTS_DIR = path.join(env.scratch, "slots");
  process.env.MONO_CLAUDE_LOGIN_CHECK = "off";
  process.env.MONO_LOGIN_PROBE_BIN = path.join(process.cwd(), "scripts/test-fixtures/fake-login-probe.mjs");
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const req = env.makeRequest(head, { n: 1 });
  admitRound(env.root, "APP-1102", 1, req);
  await collectOnce(env.options);

  const ledger = readLedger(env.root, "APP-1102", 1);
  assert.equal(ledger.at(-1).result.status, "done", `expected done, got ${JSON.stringify(ledger.at(-1).result)}`);
  const receipt = JSON.parse(fs.readFileSync(ledger.at(-1).result.receipt, "utf8")).receipt;
  assert.equal(receipt.verification.source, "ci");
  assert.equal(receipt.verification.host, undefined, "FAIL_CMD must not have run on host");
  assert.deepEqual(receipt.verification.ci, { check: "ci-tests", head, runId: 8801 });
  assert.equal(receipt.review.outcome, "clean");
  assert.deepEqual(hostRunsInProgress(env.root), []);

  const events = fs.readFileSync(traceFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const ciEv = events.find(e => e.who === "ci");
  const revEv = events.find(e => e.who === "review");
  assert.ok(ciEv && revEv, `expected both ci and review trace entries, got ${JSON.stringify(events)}`);
  assert.equal(ciEv.sawReview, true, "CI poll observed concurrent reviewer start on non-Mono repo");
  assert.ok(Math.max(ciEv.start, revEv.start) < Math.min(ciEv.end, revEv.end),
    `CI (${ciEv.start}-${ciEv.end}) and review (${revEv.start}-${revEv.end}) must overlap concurrently`);

  const logLines = env.readLog().trim().split("\n");
  const starts = logLines.filter(line => MEASURE_CI_START.test(line));
  const ends = logLines.filter(line => MEASURE_CI_END.test(line));
  assert.equal(starts.length, 1, "parallel CI watch logs ci wait start");
  assert.equal(ends.length, 1, "parallel CI watch logs ci wait end");
  assert.equal(MEASURE_CI_START.exec(starts[0])[1], head);
  assert.deepEqual(MEASURE_CI_END.exec(ends[0]).slice(1, 3), [head, "success"]);
});

function makeMonoParallelEnv(t, { issue = "MONO-1078", waitSec = 3600, hostVerification = true } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-1078-parallel-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const repo = path.join(scratch, "repo");
  const root = path.join(scratch, "orchestrator");
  const evidenceRoot = path.join(scratch, "evidence");
  const reportsDir = path.join(root, "reports");
  const skillsRoot = PACK_ROOT;
  for (const dir of [repo, root, evidenceRoot, reportsDir]) fs.mkdirSync(dir, { recursive: true });

  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
  git("init", "-q", "-b", `mono/${issue.toLowerCase()}`);
  git("remote", "add", "origin", "https://github.com/darkdepot/mono.git");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".orchestrator/\n");
  fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(repo, "scripts/verify.mjs"), 'throw new Error("FULL_VERIFY_RAN_UNEXPECTEDLY");\n');
  const verification = { command: "node", args: ["scripts/verify.mjs"] };
  const ciVerification = { check: "validate", waitSec };
  atomicJson(path.join(repo, ".agents/mono-workflow.config.json"), {
    schemaVersion: 1,
    projectName: "Mono Parallel CI Fixture",
    linearTeam: "Mono",
    languages: { linear: "Russian", repo: "English" },
    deploy: { targets: [{ kind: "pack" }] },
    orchestration: {
      dispatch: { verification },
      delivery: {
        hostVerification,
        releaseVerification: true,
        ciVerification,
      },
    },
    qa: { beforeMerge: false },
  });
  git("add", ".");
  git(...author, "commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("branch", "review-base");

  const commit = (file, text) => {
    const target = path.join(repo, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
    git("add", file);
    git(...author, "commit", "-q", "-m", `edit ${file}`);
    return git("rev-parse", "HEAD");
  };

  const dispatchDir = path.join(root, "dispatch", `${issue}-a1`);
  const snapshotDir = path.join(dispatchDir, "snapshot");
  fs.mkdirSync(snapshotDir, { recursive: true });
  fs.writeFileSync(path.join(snapshotDir, `issue-${issue}.md`), `# ${issue}\n\nParallel CI and review without host-run reservation.\n`);

  const modelRoutes = resolveModelRoutes(repo, base, "worker-default", { packRoot: PACK_ROOT, skillsRoot });
  const pinsFile = path.join(dispatchDir, "pins.json");
  const pins = {
    product: "mono",
    root,
    worktree: repo,
    branch: `mono/${issue.toLowerCase()}`,
    base,
    baseRef: "review-base",
    packRoot: PACK_ROOT,
    skillsRoot,
    ...FIXTURE_IDENTITY,
    evidenceRoot,
    verification,
    risk: "standard",
    critical: null,
    modelRoutes,
    shipRepo: "darkdepot/mono",
    workerWritableRoots: [repo],
    ...(hostVerification ? { hostVerification: true } : {}),
    ciVerification,
  };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  const entry = {
    issue,
    attempt: 1,
    stage: "mono-deliver",
    worktree: repo,
    branch: pins.branch,
    packRoot: PACK_ROOT,
    skillsRoot,
    ...FIXTURE_IDENTITY,
    workerWritableRoots: [repo],
    pins: binding,
    pinsVersion: 0,
  };
  atomicJson(path.join(root, "workers.json"), { [issue]: entry });
  const options = { root, issue, attempt: 1, ciPollMs: 0 };
  const makeRequest = (head, { n = 1, collect = false } = {}) => ({
    product: pins.product,
    collectionId: `preflight-collect:${head}:${n}`,
    root,
    worktree: repo,
    head,
    packRoot: PACK_ROOT,
    skillsRoot,
    ...FIXTURE_IDENTITY,
    baseRef: "review-base",
    evidenceRoot,
    verification,
    risk: "standard",
    critical: null,
    modelRoutes,
    workerWritableRoots: [repo],
    pins: binding,
    collect,
  });
  return { scratch, repo, root, evidenceRoot, base, commit, entry, pins: effectivePins(entry), binding, options, modelRoutes, makeRequest, verification };
}

test("MONO-1078: Mono ciVerification runs review in parallel with latest verified validate (PR merge commit or exact push tree), fails fast on red CI, rejects foreign merge/non-base/push mismatches & stale cache, and waits on missing responses", async t => {
  const env = makeMonoParallelEnv(t);

  let hostCalls = 0;
  const forbidHost = async () => {
    hostCalls += 1;
    throw new Error("host verification must never run before review on Mono ciVerification");
  };
  const cleanReviewRecord = { outcome: "clean", findings: [], failures: [], unreviewedFiles: [], costs: [] };
  const treeOf = (repoDir, sha) => execFileSync("git", ["rev-parse", `${sha}^{tree}`], { cwd: repoDir, encoding: "utf8" }).trim();
  const makeActionsRun = ({ id, head, status = "completed", conclusion = "success", wfRunId = id + 50000, completed_at = "2026-12-22T08:00:00Z" }) => ({
    ...makeRun({ id, name: "validate", head, status, conclusion, completed_at }),
    app: { slug: "github-actions" },
    details_url: `https://github.com/darkdepot/mono/actions/runs/${wfRunId}/job/${id}`,
  });

  // 1. Regression (Astra R2): real GitHub pull_request merge-commit shape where verifiedCommit != head,
  // verifiedTree != head^{tree} (because main moved ahead of the branch fork point), and parents = [baseParent, head]
  // with baseParent on the base branch MUST PASS and overlap with review even when scripts/verify.mjs changed.
  const h1 = env.commit("scripts/verify.mjs", 'throw new Error("FULL_VERIFY_RAN_ON_H1");\n');
  const t1 = treeOf(env.repo, h1);
  // Advance review-base with a new base commit (simulating main advancing after the PR branched).
  const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
  execFileSync("git", ["checkout", "-q", "review-base"], { cwd: env.repo });
  fs.writeFileSync(path.join(env.repo, "main-moved.txt"), "main advanced\n");
  execFileSync("git", ["add", "main-moved.txt"], { cwd: env.repo });
  execFileSync("git", [...author, "commit", "-q", "-m", "main moved"], { cwd: env.repo });
  const movedBase = execFileSync("git", ["rev-parse", "HEAD"], { cwd: env.repo, encoding: "utf8" }).trim();
  execFileSync("git", ["checkout", "-q", env.pins.branch], { cwd: env.repo });
  const mergeSha1 = "b89cc005feec985eee14d830fd0bb4aa44759ace";
  const mergedTree1 = "890dba732389a0eaa5bba126b2799898adc98be7";
  assert.notEqual(mergedTree1, t1, "synthetic PR merge tree must differ from head^{tree}");
  const req1 = env.makeRequest(h1, { n: 1 });
  const adm1 = admitRound(env.root, "MONO-1078", 1, req1);
  const collectionRunFile = path.join(env.root, "consumed", "MONO-1078-a1", "collection-running.json");
  const observedEvents = [];
  let releaseCi;
  const ciGate = new Promise(resolve => { releaseCi = resolve; });
  let reviewStartedWhileCiOpen = false;
  let hostReservationDuringReview = null;
  let hostMarkersDuringReview = null;
  let ciResolved = false;

  const res1 = await verifyPreflight({ ...req1, collect: true }, null, false, {
    runHostVerification: forbidHost,
    onCiEvent: event => observedEvents.push(event),
    readPrHead: () => h1,
    readCiChecks: async () => {
      await ciGate;
      return [
        // Foreign commit run must be ignored.
        makeActionsRun({ id: 999, head: env.base, conclusion: "failure" }),
        makeActionsRun({ id: 10781, head: h1, conclusion: "success", wfRunId: 51012543837 }),
      ];
    },
    readWorkflowRun: () => ({
      id: 51012543837,
      event: "pull_request",
      path: ".github/workflows/validate.yml",
      head_sha: h1,
      head_repository: { full_name: "darkdepot/mono" },
      pull_requests: [{ number: 727, head: { sha: h1 }, base: { ref: "review-base", sha: env.base } }],
      status: "completed",
      conclusion: "success",
    }),
    readJobLogs: () => `Verification passed (160 checks on 24 machines, commit ${mergeSha1}).\n`,
    readCommit: (_slug, sha) => {
      if (sha === mergeSha1) return { sha: mergeSha1, tree: { sha: mergedTree1 }, parents: [{ sha: movedBase }, { sha: h1 }] };
      if (sha === h1) return { sha: h1, tree: { sha: t1 }, parents: [{ sha: env.base }] };
      return null;
    },
    runReviewRound: async () => {
      reviewStartedWhileCiOpen = !ciResolved;
      hostReservationDuringReview = JSON.parse(fs.readFileSync(collectionRunFile, "utf8")).hostVerification;
      hostMarkersDuringReview = hostRunsInProgress(env.root);
      ciResolved = true;
      releaseCi();
      return cleanReviewRecord;
    },
  });
  recordResult(env.root, "MONO-1078", 1, adm1, { status: "done" });

  assert.equal(hostCalls, 0, "host verification must never run");
  assert.equal(reviewStartedWhileCiOpen, true, "review must start immediately while CI is still open");
  assert.equal(hostReservationDuringReview, false, "collection-running.json must not reserve hostVerification");
  assert.deepEqual(hostMarkersDuringReview, [], "no host-run marker may be opened");
  assert.match(res1.reason, /review clean \(round 1 of 1\) and CI \(validate #10781\) verification verified on head/);
  const rec1 = JSON.parse(fs.readFileSync(res1.receipt.path, "utf8")).receipt;
  assert.equal(rec1.verification.source, "ci");
  assert.equal(rec1.verification.host, undefined);
  assert.deepEqual(rec1.verification.ci, { check: "validate", head: h1, runId: 10781 });
  assert.equal(judgeHeadVerification(rec1, { head: h1, base: env.base, pins: env.pins, binding: env.binding, expectedVerification: env.verification }).ok, true);
  assert.equal(observedEvents.some(e => e.type === "completed" && e.state === "green" && e.runId === 10781 && e.verifiedCommit === mergeSha1 && e.baseParent === movedBase), true);

  // 2a. Regression (Astra #1): green pull_request build of a synthetic merge commit whose parents
  // do NOT include the expected head SHA (e.g. merged a different PR head) must FAIL without spending a round.
  const mismatchEnv = makeMonoParallelEnv(t, { issue: "MONO-1079" });
  const hMismatch = mismatchEnv.commit("mismatch.txt", "pr tree\n");
  const tMismatch = treeOf(mismatchEnv.repo, hMismatch);
  const foreignMergeSha = "2".repeat(40);
  const otherPrHead = "4".repeat(40);
  const foreignTree = "c0e34d37778c78bb73de27e1f199217eed984334";
  assert.notEqual(foreignTree, tMismatch);
  const reqMismatch = mismatchEnv.makeRequest(hMismatch, { n: 1 });
  const admMismatch = admitRound(mismatchEnv.root, "MONO-1079", 1, reqMismatch);
  await assert.rejects(
    () => verifyPreflight({ ...reqMismatch, collect: true }, null, false, {
      runHostVerification: forbidHost,
      readPrHead: () => hMismatch,
      readCiChecks: () => [makeActionsRun({ id: 10791, head: hMismatch, conclusion: "success", wfRunId: 51008023925 })],
      readWorkflowRun: () => ({
        id: 51008023925,
        event: "pull_request",
        path: ".github/workflows/validate.yml",
        head_sha: hMismatch,
        head_repository: { full_name: "darkdepot/mono" },
        pull_requests: [{ number: 727, head: { sha: hMismatch }, base: { ref: "review-base", sha: mismatchEnv.base } }],
        status: "completed",
        conclusion: "success",
      }),
      readJobLogs: () => `Verification passed (174 checks on 24 machines, commit ${foreignMergeSha}).\n`,
      readCommit: (_slug, sha) => {
        if (sha === foreignMergeSha) return { sha: foreignMergeSha, tree: { sha: foreignTree }, parents: [{ sha: mismatchEnv.base }, { sha: otherPrHead }] };
        if (sha === hMismatch) return { sha: hMismatch, tree: { sha: tMismatch }, parents: [{ sha: mismatchEnv.base }] };
        return null;
      },
      runReviewRound: async () => cleanReviewRecord,
    }),
    new RegExp(`verified merge commit ${foreignMergeSha.slice(0, 8)}.*does not include ${hMismatch.slice(0, 8)}`),
  );
  recordResult(mismatchEnv.root, "MONO-1079", 1, admMismatch, { status: "done" });
  const mismatchReceipt = JSON.parse(fs.readFileSync(path.join(mismatchEnv.evidenceRoot, `${hMismatch}.json`), "utf8")).receipt;
  assert.equal(mismatchReceipt.review.outcome, "refused");
  assert.equal(mismatchReceipt.review.spent, false);
  assert.equal(readCiVerified(hMismatch, "validate", mismatchEnv.binding), null);

  // 2b. pull_request merge commit whose other parent is NOT on the base branch must ALSO fail,
  // and a push run with a mismatched head tree must still fail.
  const nonBaseParent = "5".repeat(40);
  const nonBaseMergeRes = await watchPinnedCiCheck({
    pins: mismatchEnv.pins,
    repo: mismatchEnv.repo,
    head: hMismatch,
    readPrHead: () => hMismatch,
    readChecks: () => [makeActionsRun({ id: 10792, head: hMismatch, conclusion: "success", wfRunId: 51008023926 })],
    readWorkflowRun: () => ({
      id: 51008023926,
      event: "pull_request",
      path: ".github/workflows/validate.yml",
      head_sha: hMismatch,
      head_repository: { full_name: "darkdepot/mono" },
      pull_requests: [{ number: 727, head: { sha: hMismatch }, base: { ref: "review-base", sha: mismatchEnv.base } }],
      status: "completed",
      conclusion: "success",
    }),
    readJobLogs: () => `Verification passed (174 checks on 24 machines, commit ${foreignMergeSha}).\n`,
    readCommit: (_slug, sha) => (sha === foreignMergeSha
      ? { sha: foreignMergeSha, tree: { sha: foreignTree }, parents: [{ sha: nonBaseParent }, { sha: hMismatch }] }
      : sha === hMismatch ? { sha: hMismatch, tree: { sha: tMismatch }, parents: [{ sha: mismatchEnv.base }] } : null),
    isBaseAncestor: () => false,
  });
  assert.equal(nonBaseMergeRes.status, "red");
  assert.equal(nonBaseMergeRes.conclusion, "tree-mismatch");
  assert.match(nonBaseMergeRes.reason, new RegExp(`base parent ${nonBaseParent.slice(0, 8)} is not on base branch`));

  const pushMismatchRes = await watchPinnedCiCheck({
    pins: mismatchEnv.pins,
    repo: mismatchEnv.repo,
    head: hMismatch,
    readPrHead: () => hMismatch,
    readChecks: () => [makeActionsRun({ id: 10793, head: hMismatch, conclusion: "success", wfRunId: 51008023927 })],
    readWorkflowRun: () => ({
      id: 51008023927,
      event: "push",
      path: ".github/workflows/validate.yml",
      head_sha: hMismatch,
      head_repository: { full_name: "darkdepot/mono" },
      head_commit: { id: hMismatch, tree_id: foreignTree },
      status: "completed",
      conclusion: "success",
    }),
  });
  assert.equal(pushMismatchRes.status, "red");
  assert.equal(pushMismatchRes.conclusion, "tree-mismatch");
  assert.match(pushMismatchRes.reason, new RegExp(`verified tree ${foreignTree.slice(0, 12)}, expected ${tMismatch.slice(0, 12)}`));

  // 3. Regression (Astra #2): after a red re-run (#102) on the SAME SHA, gate must NOT accept
  // a previously cached green validate #101 from ci-verified/<head>.json; it asks CI for the latest run.
  const rerunEnv = makeMonoParallelEnv(t, { issue: "MONO-1085" });
  const hRerun = rerunEnv.commit("rerun.txt", "same sha\n");
  writeCiVerified(hRerun, { check: "validate", runId: 101 }, rerunEnv.binding);
  assert.equal(readCiVerified(hRerun, "validate", rerunEnv.binding)?.runId, 101);
  const reqRerun = rerunEnv.makeRequest(hRerun, { n: 1 });
  const admRerun = admitRound(rerunEnv.root, "MONO-1085", 1, reqRerun);
  let askedCiAfterCache = 0;
  await assert.rejects(
    () => verifyPreflight({ ...reqRerun, collect: true }, null, false, {
      runHostVerification: forbidHost,
      readPrHead: () => hRerun,
      readCiChecks: () => {
        askedCiAfterCache += 1;
        return [
          makeActionsRun({ id: 101, head: hRerun, conclusion: "success", completed_at: "2026-12-22T07:00:00Z" }),
          makeActionsRun({ id: 102, head: hRerun, conclusion: "failure", completed_at: "2026-12-22T07:10:00Z" }),
        ];
      },
      runReviewRound: async () => cleanReviewRecord,
    }),
    new RegExp(`CI check validate on ${hRerun} concluded failure`),
  );
  recordResult(rerunEnv.root, "MONO-1085", 1, admRerun, { status: "done" });
  assert.equal(askedCiAfterCache, 1, "gate must query latest CI run despite cached green #101");
  assert.equal(readCiVerified(hRerun, "validate", rerunEnv.binding), null, "stale green cache must be cleared on red rerun");

  // 4. Red CI (failure, cancelled, skipped) is NEVER counted green and spends no round;
  // per MONO-1101 it lets the running review finish and returns its result alongside the CI failure
  // so the worker fixes CI and review in one turn. A stale/moved PR head still aborts immediately.
  for (const [idx, conclusion] of ["failure", "cancelled", "skipped"].entries()) {
    const redEnv = makeMonoParallelEnv(t, { issue: `MONO-${1080 + idx}` });
    const hRed = redEnv.commit(`red-${idx}.txt`, `${conclusion}\n`);
    const reqRed = redEnv.makeRequest(hRed, { n: 1 });
    const admRed = admitRound(redEnv.root, `MONO-${1080 + idx}`, 1, reqRed);
    let reviewAborted = false;
    let reviewFinishedNormally = false;
    await assert.rejects(
      () => verifyPreflight({ ...reqRed, collect: true }, null, false, {
        runHostVerification: forbidHost,
        readPrHead: () => hRed,
        readCiChecks: () => [makeActionsRun({ id: 2000 + idx, head: hRed, conclusion })],
        runReviewRound: async (_input, { signal }) => {
          signal?.addEventListener("abort", () => { reviewAborted = true; }, { once: true });
          reviewFinishedNormally = true;
          return cleanReviewRecord;
        },
      }),
      new RegExp(`CI check validate on ${hRed} concluded ${conclusion}`),
    );
    recordResult(redEnv.root, `MONO-${1080 + idx}`, 1, admRed, { status: "done" });
    assert.equal(reviewAborted, false, `${conclusion} must preserve running review for one-turn fix`);
    assert.equal(reviewFinishedNormally, true, `${conclusion} must let running review settle`);
    const redReceipt = JSON.parse(fs.readFileSync(path.join(redEnv.evidenceRoot, `${hRed}.json`), "utf8")).receipt;
    assert.equal(redReceipt.review.outcome, "refused", `${conclusion} must refuse`);
    assert.equal(redReceipt.review.spent, false, `${conclusion} must spend no round`);
    assert.equal(redReceipt.verification.host, undefined);
    assert.equal(readCiVerified(hRed, "validate", redEnv.binding), null);
  }
  // Moved PR head (stale) still aborts the obsolete parallel review immediately.
  {
    const staleEnv = makeMonoParallelEnv(t, { issue: "MONO-1088" });
    const hOld = staleEnv.commit("stale-old.txt", "old\n");
    const hNew = staleEnv.commit("stale-new.txt", "new\n");
    execFileSync("git", ["checkout", "-q", hOld], { cwd: staleEnv.repo });
    const reqStale = staleEnv.makeRequest(hOld, { n: 1 });
    const admStale = admitRound(staleEnv.root, "MONO-1088", 1, reqStale);
    let staleAborted = false;
    await assert.rejects(
      () => verifyPreflight({ ...reqStale, collect: true }, null, false, {
        runHostVerification: forbidHost,
        readPrHead: () => hNew,
        readCiChecks: () => [],
        runReviewRound: async (_input, { signal }) => new Promise(resolve => {
          signal?.addEventListener("abort", () => { staleAborted = true; }, { once: true });
          const timer = setTimeout(() => resolve(cleanReviewRecord), 30_000);
          timer.unref?.();
        }),
      }),
      new RegExp(`PR head moved to ${hNew}`),
    );
    recordResult(staleEnv.root, "MONO-1088", 1, admStale, { status: "done" });
    assert.equal(staleAborted, true, "stale PR head must abort obsolete review immediately");
  }
  assert.equal(hostCalls, 0);

  // 5. Missing / unavailable / absent CI responses keep waiting without host fallback,
  // then accept once validate turns green on the exact tree (push event), reusing the completed parallel review.
  const missingEnv = makeMonoParallelEnv(t, { issue: "MONO-1089" });
  const hMissing = missingEnv.commit("missing-recover.txt", "recover\n");
  const tMissing = treeOf(missingEnv.repo, hMissing);
  const reqMissing = missingEnv.makeRequest(hMissing, { n: 1 });
  const admMissing = admitRound(missingEnv.root, "MONO-1089", 1, reqMissing);
  const missingEvents = [];
  let pollCount = 0;
  let reviewCount = 0;
  let clock = Date.parse("2026-12-22T08:00:00.000Z");
  const resRecovered = await verifyPreflight({ ...reqMissing, collect: true }, null, false, {
    runHostVerification: forbidHost,
    ciPollMs: 15_000,
    now: () => clock,
    sleep: async ms => { clock += ms; },
    onCiEvent: event => missingEvents.push(event),
    readPrHead: () => {
      if (pollCount === 1) throw new Error("HTTP 502 Bad Gateway");
      return hMissing;
    },
    readCiChecks: () => {
      pollCount += 1;
      if (pollCount === 1) throw new Error("HTTP 502 Bad Gateway");
      if (pollCount === 2) return [];
      if (pollCount === 3) return [makeActionsRun({ id: 10782, head: hMissing, status: "in_progress", conclusion: null })];
      return [makeActionsRun({ id: 10782, head: hMissing, status: "completed", conclusion: "success", wfRunId: 60782 })];
    },
    readWorkflowRun: () => ({
      id: 60782,
      event: "push",
      path: ".github/workflows/validate.yml",
      head_sha: hMissing,
      head_repository: { full_name: "darkdepot/mono" },
      head_commit: { id: hMissing, tree_id: tMissing },
      status: "completed",
      conclusion: "success",
    }),
    runReviewRound: async () => {
      reviewCount += 1;
      return cleanReviewRecord;
    },
  });
  recordResult(missingEnv.root, "MONO-1089", 1, admMissing, { status: "done" });
  assert.equal(hostCalls, 0, "missing CI responses must not fall back to host verification");
  assert.equal(reviewCount, 1, "completed parallel review must be reused once CI recovers");
  assert.equal(pollCount, 5, "4 polls until green plus 1 fresh post-review check-runs re-read");
  assert.equal(missingEvents.some(e => e.type === "waiting" && e.state === "unavailable"), true);
  assert.equal(missingEvents.some(e => e.type === "waiting" && e.state === "absent"), true);
  assert.equal(missingEvents.some(e => e.type === "pending"), true);
  assert.equal(missingEvents.some(e => e.type === "completed" && e.state === "green"), true);
  assert.match(resRecovered.reason, /CI \(validate #10782\) verification verified on head/);

  // 6. Permanently missing CI response until waitSec ceiling refuses cleanly (never green, never host verify).
  let timeoutClock = Date.parse("2026-12-22T09:00:00.000Z");
  const timeoutRes = await watchPinnedCiCheck({
    pins: missingEnv.pins,
    repo: missingEnv.repo,
    head: hMissing,
    waitSec: 60,
    pollMs: 20_000,
    now: () => timeoutClock,
    sleep: async ms => { timeoutClock += ms; },
    readPrHead: () => hMissing,
    readChecks: () => [],
  });
  assert.equal(timeoutRes.status, "timeout");
  assert.match(timeoutRes.reason, /did not complete within 60s/);
  assert.deepEqual(hostRunsInProgress(missingEnv.root), []);
});

test("MONO-1078 e2e: collector.mjs launches gate immediately with hostVerification=false and overlaps gh check-runs with review CLI", async t => {
  const env = makeMonoParallelEnv(t, { issue: "MONO-1078", waitSec: 3600, hostVerification: true });
  const bin = path.join(env.scratch, "bin");
  fs.mkdirSync(bin);
  installReviewClis(bin, { packRoot: PACK_ROOT, model: env.modelRoutes.roles["code-review"].model });

  const traceFile = path.join(env.scratch, "trace.jsonl");
  const reviewStartedFile = path.join(env.scratch, "review-started");
  const ghCounterFile = path.join(env.scratch, "gh-calls.txt");
  const reviewExe = env.modelRoutes.roles["code-review"].engine === "codex" ? "codex" : "claude";
  const realReview = path.join(bin, `${reviewExe}.real`);
  fs.renameSync(path.join(bin, reviewExe), realReview);
  fs.writeFileSync(path.join(bin, reviewExe), `#!${process.execPath}
const fs = require('node:fs'), { spawnSync } = require('node:child_process');
const isReview = process.argv.includes('exec') || process.argv.includes('-p');
const start = Date.now();
if (isReview) fs.writeFileSync(${JSON.stringify(reviewStartedFile)}, String(start));
const r = spawnSync(${JSON.stringify(realReview)}, process.argv.slice(2), { stdio: 'inherit' });
if (isReview) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
const end = Date.now();
if (isReview) fs.appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ who: 'review', start, end }) + '\\n');
process.exit(r.status ?? 1);
`, { mode: 0o700 });

  const head = env.commit("app.txt", "mono 1078 e2e\n");
  const mergeSha = "3".repeat(40);
  const mergedTree = "9".repeat(40);
  const remoteBase = "6".repeat(40);
  fs.writeFileSync(path.join(bin, "gh"), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'pr' && args[1] === 'list') {
  console.log(JSON.stringify([{ number: 777, headRefOid: ${JSON.stringify(head)}, isCrossRepository: false }]));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1] || '').includes('/check-runs')) {
  const start = Date.now();
  const count = (fs.existsSync(${JSON.stringify(ghCounterFile)}) ? Number(fs.readFileSync(${JSON.stringify(ghCounterFile)}, 'utf8')) : 0) + 1;
  fs.writeFileSync(${JSON.stringify(ghCounterFile)}, String(count));
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !fs.existsSync(${JSON.stringify(reviewStartedFile)})) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  const sawReview = fs.existsSync(${JSON.stringify(reviewStartedFile)});
  if (sawReview) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
  const end = Date.now();
  fs.appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({ who: 'ci', count, start, end, sawReview }) + '\\n');
  console.log(JSON.stringify({
    total_count: 1,
    check_runs: [{
      id: 10789,
      name: 'validate',
      head_sha: ${JSON.stringify(head)},
      status: 'completed',
      conclusion: 'success',
      completed_at: '2026-12-22T08:10:00Z',
      app: { slug: 'github-actions' },
      details_url: 'https://github.com/darkdepot/mono/actions/runs/60789/job/10789',
    }],
  }));
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'repos/darkdepot/mono/actions/runs/60789') {
  console.log(JSON.stringify({
    id: 60789,
    event: 'pull_request',
    path: '.github/workflows/validate.yml',
    head_sha: ${JSON.stringify(head)},
    head_repository: { full_name: 'darkdepot/mono' },
    pull_requests: [{ number: 777, head: { sha: ${JSON.stringify(head)} }, base: { ref: 'review-base', sha: ${JSON.stringify(env.base)} } }],
    status: 'completed',
    conclusion: 'success',
  }));
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'repos/darkdepot/mono/actions/jobs/10789/logs') {
  console.log('2026-12-22T08:10:00Z Verification passed (174 checks on 24 machines, commit ${mergeSha}).');
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'repos/darkdepot/mono/git/commits/${mergeSha}') {
  console.log(JSON.stringify({
    sha: ${JSON.stringify(mergeSha)},
    tree: { sha: ${JSON.stringify(mergedTree)} },
    parents: [{ sha: ${JSON.stringify(remoteBase)} }, { sha: ${JSON.stringify(head)} }],
  }));
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'repos/darkdepot/mono/compare/review-base...${remoteBase}?per_page=1') {
  console.log(JSON.stringify({ status: 'behind', ahead_by: 0, behind_by: 1 }));
  process.exit(0);
}
console.error('unexpected gh call: ' + args.join(' '));
process.exit(1);
`, { mode: 0o700 });

  const savedEnv = {
    PATH: process.env.PATH,
    MONO_HOST_SLOTS_DIR: process.env.MONO_HOST_SLOTS_DIR,
    MONO_CLAUDE_LOGIN_CHECK: process.env.MONO_CLAUDE_LOGIN_CHECK,
    MONO_LOGIN_PROBE_BIN: process.env.MONO_LOGIN_PROBE_BIN,
  };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.MONO_HOST_SLOTS_DIR = path.join(env.scratch, "slots");
  process.env.MONO_CLAUDE_LOGIN_CHECK = "off";
  process.env.MONO_LOGIN_PROBE_BIN = path.join(process.cwd(), "scripts/test-fixtures/fake-login-probe.mjs");
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const req = env.makeRequest(head, { n: 1 });
  admitRound(env.root, "MONO-1078", 1, req);
  await collectOnce(env.options);

  const ledger = readLedger(env.root, "MONO-1078", 1);
  assert.equal(ledger.at(-1).result.status, "done", `expected done, got ${JSON.stringify(ledger.at(-1).result)}`);
  const receipt = JSON.parse(fs.readFileSync(ledger.at(-1).result.receipt, "utf8")).receipt;
  assert.equal(receipt.verification.source, "ci");
  assert.equal(receipt.verification.host, undefined, "scripts/verify.mjs must not have run on host");
  assert.deepEqual(receipt.verification.ci, { check: "validate", head, runId: 10789 });
  assert.equal(receipt.review.outcome, "clean");
  assert.deepEqual(hostRunsInProgress(env.root), []);

  const events = fs.readFileSync(traceFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const ciEv = events.find(e => e.who === "ci");
  const revEv = events.find(e => e.who === "review");
  assert.ok(ciEv && revEv, `expected both ci and review trace entries, got ${JSON.stringify(events)}`);
  assert.equal(ciEv.sawReview, true, "CI poll observed concurrent reviewer start before returning");
  assert.ok(Math.max(ciEv.start, revEv.start) < Math.min(ciEv.end, revEv.end),
    `CI (${ciEv.start}-${ciEv.end}) and review (${revEv.start}-${revEv.end}) must overlap concurrently`);
});

test("MONO-1102 Astra #2: post-review check-runs re-read catches failing/pending rerun #102 on the same SHA after green #101 and updates to newer green #102", async t => {
  const cleanReviewRecord = { outcome: "clean", findings: [], failures: [], unreviewedFiles: [] };
  const forbidHost = async () => { throw new Error("host verification must not run under ciVerification"); };

  const makeCheckRun = ({ id, name = "ci-tests", head, status = "completed", conclusion = "success", completed_at = "2026-12-23T01:00:00Z", wfRunId = 90000 + id }) => ({
    id,
    name,
    head_sha: head,
    status,
    conclusion,
    completed_at: status === "completed" ? completed_at : null,
    app: { slug: "github-actions" },
    details_url: `https://github.com/${REPO_SLUG}/actions/runs/${wfRunId}/job/${id}`,
  });

  // 1. Run #101 finishes green while review is still running; rerun #102 on the SAME SHA fails
  //    before review finishes. Gate must re-read check runs after review and refuse without spending a round.
  {
    const env = makeCollectorEnv(t, {
      issue: "APP-1121",
      hostVerification: false,
      ciVerification: { check: "ci-tests", waitSec: 3600 },
      verification: FAIL_CMD,
    });
    const head = env.commit("race-fail.txt", "v1\n");
    const req = env.makeRequest(head, { n: 1 });
    const adm = admitRound(env.root, "APP-1121", 1, req);
    let releaseReview;
    const reviewGate = new Promise(resolve => { releaseReview = resolve; });
    let rerunFailed = false;
    let checkReads = 0;

    await assert.rejects(
      () => verifyPreflight({ ...req, collect: true }, null, false, {
        runHostVerification: forbidHost,
        readPrHead: () => head,
        readCiChecks: async () => {
          checkReads += 1;
          if (!rerunFailed) {
            // Return green #101 during initial parallel watch, then simulate rerun #102 failing while review runs.
            rerunFailed = true;
            setImmediate(() => releaseReview());
            return [
              makeCheckRun({ id: 101, head, conclusion: "success", completed_at: "2026-12-23T01:00:00Z" }),
              makeCheckRun({ id: 501, name: "lint", head, conclusion: "success", completed_at: "2026-12-23T01:00:00Z" }),
            ];
          }
          return [
            makeCheckRun({ id: 101, head, conclusion: "success", completed_at: "2026-12-23T01:00:00Z" }),
            makeCheckRun({ id: 102, head, conclusion: "failure", completed_at: "2026-12-23T01:02:00Z" }),
            makeCheckRun({ id: 501, name: "lint", head, conclusion: "success", completed_at: "2026-12-23T01:00:00Z" }),
          ];
        },
        readWorkflowRun: (_slug, wfId) => ({
          id: wfId,
          event: "pull_request",
          path: ".github/workflows/ci.yml",
          head_sha: head,
          head_repository: { full_name: REPO_SLUG },
          pull_requests: [{ number: 42, head: { sha: head }, base: { ref: "review-base", sha: env.base } }],
          status: "completed",
          conclusion: "success",
        }),
        runReviewRound: async () => {
          await reviewGate;
          return cleanReviewRecord;
        },
      }),
      new RegExp(`CI check ci-tests on ${head} concluded failure \\(run #102\\) while review ran`),
    );
    recordResult(env.root, "APP-1121", 1, adm, { status: "done" });
    assert.equal(checkReads, 2, "must re-read check runs after review completes");
    const receipt = JSON.parse(fs.readFileSync(path.join(env.evidenceRoot, `${head}.json`), "utf8")).receipt;
    assert.equal(receipt.review.outcome, "refused");
    assert.equal(receipt.review.spent, false, "late failing rerun must spend no review round");
    assert.equal(receipt.verification.exitCode, null, "refused receipt must not record stale exitCode 0");
    assert.equal(receipt.verification.ci, undefined, "refused receipt must not store stale #101 success");
    assert.equal(readCiVerified(head, "ci-tests", env.binding), null, "stale ci-verified #101 must be cleared");
  }

  // 2. Run #101 is green while review runs, then rerun #102 starts (in_progress) on the same SHA
  //    before review finishes. Gate must refuse rather than accepting superseded #101.
  {
    const env = makeCollectorEnv(t, {
      issue: "APP-1122",
      hostVerification: false,
      ciVerification: { check: "ci-tests", waitSec: 3600 },
      verification: FAIL_CMD,
    });
    const head = env.commit("race-pending.txt", "v1\n");
    const req = env.makeRequest(head, { n: 1 });
    const adm = admitRound(env.root, "APP-1122", 1, req);
    let releaseReview;
    const reviewGate = new Promise(resolve => { releaseReview = resolve; });
    let rerunStarted = false;

    await assert.rejects(
      () => verifyPreflight({ ...req, collect: true }, null, false, {
        runHostVerification: forbidHost,
        readPrHead: () => head,
        readCiChecks: async () => {
          if (!rerunStarted) {
            rerunStarted = true;
            setImmediate(() => releaseReview());
            return [makeCheckRun({ id: 101, head, conclusion: "success", completed_at: "2026-12-23T01:00:00Z" })];
          }
          return [
            makeCheckRun({ id: 101, head, conclusion: "success", completed_at: "2026-12-23T01:00:00Z" }),
            makeCheckRun({ id: 102, head, status: "in_progress", conclusion: null }),
          ];
        },
        readWorkflowRun: (_slug, wfId) => ({
          id: wfId,
          event: "pull_request",
          path: ".github/workflows/ci.yml",
          head_sha: head,
          head_repository: { full_name: REPO_SLUG },
          pull_requests: [{ number: 42, head: { sha: head }, base: { ref: "review-base", sha: env.base } }],
          status: "completed",
          conclusion: "success",
        }),
        runReviewRound: async () => {
          await reviewGate;
          return cleanReviewRecord;
        },
      }),
      new RegExp(`CI check ci-tests on ${head} has a newer run in progress after review completed`),
    );
    recordResult(env.root, "APP-1122", 1, adm, { status: "done" });
    const receipt = JSON.parse(fs.readFileSync(path.join(env.evidenceRoot, `${head}.json`), "utf8")).receipt;
    assert.equal(receipt.review.outcome, "refused");
    assert.equal(receipt.review.spent, false);
    assert.equal(readCiVerified(head, "ci-tests", env.binding), null);
  }

  // 3. Run #101 is green while review runs, then rerun #102 also finishes green on the same SHA.
  //    Gate accepts and records the latest verified runId #102.
  {
    const env = makeCollectorEnv(t, {
      issue: "APP-1123",
      hostVerification: false,
      ciVerification: { check: "ci-tests", waitSec: 3600 },
      verification: FAIL_CMD,
    });
    const head = env.commit("race-green.txt", "v1\n");
    const req = env.makeRequest(head, { n: 1 });
    const adm = admitRound(env.root, "APP-1123", 1, req);
    let releaseReview;
    const reviewGate = new Promise(resolve => { releaseReview = resolve; });
    let rerunDone = false;

    const result = await verifyPreflight({ ...req, collect: true }, null, false, {
      runHostVerification: forbidHost,
      readPrHead: () => head,
      readCiChecks: async () => {
        if (!rerunDone) {
          rerunDone = true;
          setImmediate(() => releaseReview());
          return [makeCheckRun({ id: 101, head, conclusion: "success", completed_at: "2026-12-23T01:00:00Z" })];
        }
        return [
          makeCheckRun({ id: 101, head, conclusion: "success", completed_at: "2026-12-23T01:00:00Z" }),
          makeCheckRun({ id: 102, head, conclusion: "success", completed_at: "2026-12-23T01:02:00Z" }),
        ];
      },
      readWorkflowRun: (_slug, wfId) => ({
        id: wfId,
        event: "pull_request",
        path: ".github/workflows/ci.yml",
        head_sha: head,
        head_repository: { full_name: REPO_SLUG },
        pull_requests: [{ number: 42, head: { sha: head }, base: { ref: "review-base", sha: env.base } }],
        status: "completed",
        conclusion: "success",
      }),
      runReviewRound: async () => {
        await reviewGate;
        return cleanReviewRecord;
      },
    });
    recordResult(env.root, "APP-1123", 1, adm, { status: "done" });
    const receipt = JSON.parse(fs.readFileSync(result.receipt.path, "utf8")).receipt;
    assert.equal(receipt.review.outcome, "clean");
    assert.deepEqual(receipt.verification.ci, { check: "ci-tests", head, runId: 102 });
    assert.equal(readCiVerified(head, "ci-tests", env.binding)?.runId, 102);
  }

  // 4. Worker fallback mode (source: "worker"): async post-review re-read catches failing rerun #102
  //    that superseded earlier skipped/green #101 while review ran.
  {
    const env = makeCollectorEnv(t, {
      issue: "APP-1124",
      hostVerification: false,
      ciVerification: { check: "ci-tests", waitSec: 3600 },
      verification: PASS_CMD,
    });
    const head = env.commit("race-worker.txt", "v1\n");
    writeCiFallback(head, "CI skipped", env.binding);
    const req = env.makeRequest(head, { n: 1, workerVerification: { head, exitCode: 0 } });
    const adm = admitRound(env.root, "APP-1124", 1, req);
    await assert.rejects(
      () => verifyPreflight({ ...req, collect: true }, null, false, {
        readCiChecks: async () => [
          makeCheckRun({ id: 101, head, conclusion: "skipped", completed_at: "2026-12-23T01:00:00Z" }),
          makeCheckRun({ id: 102, head, conclusion: "failure", completed_at: "2026-12-23T01:02:00Z" }),
        ],
        runReviewRound: async () => cleanReviewRecord,
      }),
      new RegExp(`CI check ci-tests on ${head} concluded failure during worker verification`),
    );
    recordResult(env.root, "APP-1124", 1, adm, { status: "done" });
    const receipt = JSON.parse(fs.readFileSync(path.join(env.evidenceRoot, `${head}.json`), "utf8")).receipt;
    assert.equal(receipt.review.outcome, "refused");
    assert.equal(receipt.review.spent, false);
  }
});

test("MONO-1119: watchPinnedCiCheck excludes host sleep from waitSec deadline without post-wake power() storms", async t => {
  const env = makeCollectorEnv(t, {
    issue: "APP-1119",
    hostVerification: false,
    ciVerification: { check: "ci-tests", waitSec: 90 },
  });
  const head = env.commit("sleep-ci.txt", "awake ci wait\n");
  const t0 = Date.UTC(2026, 11, 22, 10, 0, 0);
  let clock = t0;
  let polls = 0;
  let powerCalls = 0;
  const sleepEvents = [
    { at: t0 + 10_000, type: "Sleep", reason: "Clamshell Sleep" },
    { at: t0 + 7_210_000, type: "Wake", reason: null },
  ];
  const res = await watchPinnedCiCheck({
    pins: env.pins,
    repo: env.repo,
    head,
    waitSec: 90,
    pollMs: 10_000,
    now: () => clock,
    power: () => { powerCalls += 1; return sleepEvents; },
    sleep: async ms => {
      clock += ms;
      // Simulate a 2-hour Mac sleep right after poll 1 (> waitSec=90s wall time, only 10s awake).
      if (polls === 1) clock = t0 + 7_210_000;
    },
    readPrHead: () => head,
    readChecks: () => {
      polls += 1;
      // Return green on poll 6 (10s awake before sleep + 40s awake after wake = 50s awake < 90s).
      if (polls < 6) {
        return [{ id: 5119, name: "ci-tests", head_sha: head, status: "in_progress", conclusion: null }];
      }
      return [{ id: 5119, name: "ci-tests", head_sha: head, status: "completed", conclusion: "success", completed_at: "2026-12-22T12:01:00Z" }];
    },
  });
  assert.equal(res.status, "green", `2-hour sleep must not cause 90s CI timeout: ${res.reason}`);
  assert.equal(polls, 6);
  assert.equal(powerCalls, 1, `expected 1 power() call across 4 post-wake polls, got ${powerCalls}`);
});

test("MONO-1119 Astra #7: CI polling uses 3s for first 2 minutes after push and first 2 workflow-registration retries, then 30s", async t => {
  const env = makeCollectorEnv(t, {
    issue: "APP-1120",
    hostVerification: false,
    ciVerification: { check: "ci-tests", waitSec: 900 },
  });
  const head = env.commit("ci-cadence.txt", "cadence\n");

  // 1. Registered pending CI: polls every 3s during the first 2 minutes (120s), then switches to 30s.
  {
    let clock = Date.UTC(2026, 11, 22, 10, 0, 0);
    const sleeps = [];
    let polls = 0;
    const res = await watchPinnedCiCheck({
      pins: env.pins,
      repo: env.repo,
      head,
      waitSec: 900,
      now: () => clock,
      power: () => [],
      sleep: async ms => { sleeps.push(ms); clock += ms; },
      readPrHead: () => head,
      readChecks: () => {
        polls += 1;
        // 40 polls * 3s = 120s fast window, then 2 slow polls at 30s -> green on poll 43.
        if (polls <= 42) {
          return [{ id: 5200, name: "ci-tests", head_sha: head, status: "in_progress", conclusion: null }];
        }
        return [{ id: 5200, name: "ci-tests", head_sha: head, status: "completed", conclusion: "success", completed_at: "2026-12-22T10:03:00Z" }];
      },
    });
    assert.equal(res.status, "green");
    assert.equal(sleeps.length, 42);
    assert.equal(sleeps.slice(0, 40).every(ms => ms === 3_000), true, `first 2 minutes must poll every 3s, got: ${sleeps.slice(0, 5)}`);
    assert.deepEqual(sleeps.slice(40), [30_000, 30_000], `after 2 minutes must step down to 30s, got: ${sleeps.slice(40)}`);
  }

  // 2. Waiting for workflow registration (absent check-run): first 2 retries at 3s, 3rd+ retry at 30s.
  {
    let clock = Date.UTC(2026, 11, 22, 11, 0, 0);
    const sleeps = [];
    let polls = 0;
    const res = await watchPinnedCiCheck({
      pins: env.pins,
      repo: env.repo,
      head,
      waitSec: 900,
      now: () => clock,
      power: () => [],
      sleep: async ms => { sleeps.push(ms); clock += ms; },
      readPrHead: () => head,
      readChecks: () => {
        polls += 1;
        if (polls <= 4) return [];
        return [{ id: 5201, name: "ci-tests", head_sha: head, status: "completed", conclusion: "success", completed_at: "2026-12-22T11:02:00Z" }];
      },
    });
    assert.equal(res.status, "green");
    assert.deepEqual(sleeps, [3_000, 3_000, 30_000, 30_000], "workflow registration: 2 retries at 3s then 30s");
  }

  // 3. reviewCI workflow-registration retries use 3s on first 2 retries, and pending run uses 3s for first 2m then 30s.
  {
    const reviewRepo = fs.mkdtempSync(path.join(os.tmpdir(), "mono-review-ci-1119-"));
    t.after(() => fs.rmSync(reviewRepo, { recursive: true, force: true }));
    const rgit = (...args) => execFileSync("git", args, { cwd: reviewRepo, encoding: "utf8" }).trim();
    rgit("init", "-q");
    const rcommit = () => {
      rgit("add", ".");
      rgit("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
      return rgit("rev-parse", "HEAD");
    };
    const vfiles = [
      ".github/workflows/validate.yml",
      "scripts/verify.mjs",
      "scripts/ci-wait-parts.mjs",
      "scripts/host-verification-sandbox.mjs",
      "scripts/host-verification-sandbox.test.mjs",
    ];
    for (const name of vfiles) {
      const f = path.join(reviewRepo, name);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "trusted");
    }
    const rBase = rcommit();
    fs.writeFileSync(path.join(reviewRepo, "change"), "change");
    const rTip = rcommit();
    const monoPins = {
      shipRepo: "darkdepot/mono",
      branch: "sasha/mono-1121",
      verification: { command: "node", args: ["scripts/verify.mjs"] },
      release: false,
      base: rBase,
    };
    const regSleeps = [];
    let regClock = Date.UTC(2026, 11, 22, 12, 0, 0);
    const absent = await reviewCI(monoPins, reviewRepo, rTip, rBase, {
      platform: "darwin",
      now: () => regClock,
      power: () => [],
      sleep: async ms => { regSleeps.push(ms); regClock += ms; },
      read: async () => ({ workflow_runs: [] }),
    });
    assert.equal(absent, null);
    assert.deepEqual(regSleeps, [3_000, 3_000], "reviewCI registration retries must be 3s each");

    const pendingSleeps = [];
    let pendingClock = Date.UTC(2026, 11, 22, 13, 0, 0);
    let pendingPolls = 0;
    const pendingRes = await reviewCI(monoPins, reviewRepo, rTip, rBase, {
      platform: "darwin",
      now: () => pendingClock,
      power: () => [],
      sleep: async ms => { pendingSleeps.push(ms); pendingClock += ms; },
      read: async () => {
        pendingPolls += 1;
        return {
          workflow_runs: [{
            id: 5202,
            head_sha: rTip,
            head_repository: { full_name: "darkdepot/mono" },
            head_branch: monoPins.branch,
            event: "pull_request",
            path: ".github/workflows/validate.yml",
            status: pendingPolls <= 41 ? "in_progress" : "completed",
            conclusion: pendingPolls <= 41 ? null : "success",
            pull_requests: [{ head: { sha: rTip }, base: { ref: "main" } }],
          }],
        };
      },
    });
    assert.equal(pendingRes?.conclusion, "success");
    assert.equal(pendingSleeps.slice(0, 40).every(ms => ms === 3_000), true, "reviewCI first 2 minutes must poll every 3s");
    assert.deepEqual(pendingSleeps.slice(40), [30_000], "reviewCI after 2 minutes must step down to 30s");
  }
});

test("MONO-1120: watchPinnedCiCheck accepts docs-only CI scope only for strictly docs-only PR diffs and rejects it otherwise", async t => {
  const treeOf = (repo, sha) => execFileSync("git", ["rev-parse", `${sha}^{tree}`], { cwd: repo, encoding: "utf8" }).trim();
  const makeActionsRun = ({ id, head, status = "completed", conclusion = "success", wfRunId = id + 50000, completed_at = "2026-12-22T08:00:00Z" }) => ({
    ...makeRun({ id, name: "validate", head, status, conclusion, completed_at }),
    app: { slug: "github-actions" },
    details_url: `https://github.com/darkdepot/mono/actions/runs/${wfRunId}/job/${id}`,
  });
  const nonDocsEnv = makeMonoParallelEnv(t, { issue: "MONO-1120" });
  const hSkill = nonDocsEnv.commit("skills/deliver/SKILL.md", "# edited skill\n");
  const tSkill = treeOf(nonDocsEnv.repo, hSkill);
  const mergeSkill = execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", tSkill, "-p", nonDocsEnv.base, "-p", hSkill, "-m", "synthetic merge"], { cwd: nonDocsEnv.repo, encoding: "utf8" }).trim();
  const mergeTreeSkill = tSkill;
  const makeWfRun = (id, head, event = "pull_request") => ({
    id,
    event,
    path: ".github/workflows/validate.yml",
    head_sha: head,
    head_repository: { full_name: "darkdepot/mono" },
    pull_requests: event === "pull_request" ? [{ number: 789, head: { sha: head }, base: { ref: "review-base", sha: nonDocsEnv.base } }] : [],
    status: "completed",
    conclusion: "success",
  });

  // 1. Non-docs PR diff (skills/deliver/SKILL.md) with docs-only CI log must be REJECTED.
  const rejected = await watchPinnedCiCheck({
    pins: nonDocsEnv.pins,
    repo: nonDocsEnv.repo,
    head: hSkill,
    binding: nonDocsEnv.binding,
    readPrHead: () => hSkill,
    readChecks: () => [makeActionsRun({ id: 11201, head: hSkill, conclusion: "success", wfRunId: 51326000001 })],
    readWorkflowRun: () => makeWfRun(51326000001, hSkill, "pull_request"),
    readJobLogs: () => `Verification passed (9 checks on 1 machines, scope docs-only, commit ${mergeSkill}).\n`,
    readCommit: (_slug, sha) => (sha === mergeSkill
      ? { sha: mergeSkill, tree: { sha: mergeTreeSkill }, parents: [{ sha: nonDocsEnv.base }, { sha: hSkill }] }
      : sha === hSkill ? { sha: hSkill, tree: { sha: tSkill }, parents: [{ sha: nonDocsEnv.base }] } : null),
    isBaseAncestor: () => true,
  });
  assert.equal(rejected.status, "red");
  assert.equal(rejected.conclusion, "tree-mismatch");
  assert.match(rejected.reason, /ran docs-only scope.*skills\/deliver\/SKILL\.md.*full CI run required/);
  assert.equal(readCiVerified(hSkill, "validate", nonDocsEnv.binding), null);

  // 2. Same non-docs PR diff with a FULL CI log is ACCEPTED and records scope="full".
  const acceptedFull = await watchPinnedCiCheck({
    pins: nonDocsEnv.pins,
    repo: nonDocsEnv.repo,
    head: hSkill,
    binding: nonDocsEnv.binding,
    readPrHead: () => hSkill,
    readChecks: () => [makeActionsRun({ id: 11202, head: hSkill, conclusion: "success", wfRunId: 51326000002 })],
    readWorkflowRun: () => makeWfRun(51326000002, hSkill, "pull_request"),
    readJobLogs: () => `Verification passed (158 checks on 24 machines, commit ${mergeSkill}).\n`,
    readCommit: (_slug, sha) => (sha === mergeSkill
      ? { sha: mergeSkill, tree: { sha: mergeTreeSkill }, parents: [{ sha: nonDocsEnv.base }, { sha: hSkill }] }
      : sha === hSkill ? { sha: hSkill, tree: { sha: tSkill }, parents: [{ sha: nonDocsEnv.base }] } : null),
    isBaseAncestor: () => true,
  });
  assert.equal(acceptedFull.status, "green");
  assert.equal(acceptedFull.scope, "full");
  assert.equal(readCiVerified(hSkill, "validate", nonDocsEnv.binding)?.scope, "full");

  // 3. Strictly docs-only PR diff (docs/** + changelog.d/**) with docs-only CI log is ACCEPTED.
  const docsEnv = makeMonoParallelEnv(t, { issue: "MONO-1121" });
  docsEnv.commit("docs/guide.md", "# guide\n");
  const hDocs = docsEnv.commit("changelog.d/MONO-1121.md", "- Doc tweak (MONO-1121)\n");
  const tDocs = treeOf(docsEnv.repo, hDocs);
  const mergeDocs = execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", tDocs, "-p", docsEnv.base, "-p", hDocs, "-m", "synthetic merge"], { cwd: docsEnv.repo, encoding: "utf8" }).trim();
  const mergeTreeDocs = tDocs;
  const acceptedDocs = await watchPinnedCiCheck({
    pins: docsEnv.pins,
    repo: docsEnv.repo,
    head: hDocs,
    binding: docsEnv.binding,
    readPrHead: () => hDocs,
    readChecks: () => [makeActionsRun({ id: 11203, head: hDocs, conclusion: "success", wfRunId: 51326000003 })],
    readWorkflowRun: () => ({
      id: 51326000003,
      event: "pull_request",
      path: ".github/workflows/validate.yml",
      head_sha: hDocs,
      head_repository: { full_name: "darkdepot/mono" },
      pull_requests: [{ number: 790, head: { sha: hDocs }, base: { ref: "review-base", sha: docsEnv.base } }],
      status: "completed",
      conclusion: "success",
    }),
    readJobLogs: () => `Verification passed (9 checks on 1 machines, scope docs-only, commit ${mergeDocs}).\n`,
    readCommit: (_slug, sha) => (sha === mergeDocs
      ? { sha: mergeDocs, tree: { sha: mergeTreeDocs }, parents: [{ sha: docsEnv.base }, { sha: hDocs }] }
      : sha === hDocs ? { sha: hDocs, tree: { sha: tDocs }, parents: [{ sha: docsEnv.base }] } : null),
    isBaseAncestor: () => true,
  });
  assert.equal(acceptedDocs.status, "green");
  assert.equal(acceptedDocs.scope, "docs-only");
  assert.equal(readCiVerified(hDocs, "validate", docsEnv.binding)?.scope, "docs-only");

  // 4. docs-only CI log outside pull_request (workflow_dispatch) must be REJECTED even for a docs-only diff.
  const rejectedEvent = await watchPinnedCiCheck({
    pins: docsEnv.pins,
    repo: docsEnv.repo,
    head: hDocs,
    readPrHead: () => hDocs,
    readChecks: () => [makeActionsRun({ id: 11204, head: hDocs, conclusion: "success", wfRunId: 51326000004 })],
    readWorkflowRun: () => makeWfRun(51326000004, hDocs, "workflow_dispatch"),
    readJobLogs: () => `Verification passed (9 checks on 1 machines, scope docs-only, commit ${hDocs}).\n`,
    readCommit: (_slug, sha) => (sha === hDocs ? { sha: hDocs, tree: { sha: tDocs }, parents: [{ sha: docsEnv.base }] } : null),
  });
  assert.equal(rejectedEvent.status, "red");
  assert.equal(rejectedEvent.conclusion, "tree-mismatch");
  assert.match(rejectedEvent.reason, /docs-only scope outside pull_request/);

  // 5. Unverifiable / empty diff with docs-only CI log fails closed.
  const rejectedEmpty = await watchPinnedCiCheck({
    pins: docsEnv.pins,
    repo: docsEnv.repo,
    head: hDocs,
    readPrHead: () => hDocs,
    readChecks: () => [makeActionsRun({ id: 11205, head: hDocs, conclusion: "success", wfRunId: 51326000005 })],
    readWorkflowRun: () => ({
      id: 51326000005,
      event: "pull_request",
      path: ".github/workflows/validate.yml",
      head_sha: hDocs,
      head_repository: { full_name: "darkdepot/mono" },
      pull_requests: [{ number: 790, head: { sha: hDocs }, base: { ref: "review-base", sha: docsEnv.base } }],
      status: "completed",
      conclusion: "success",
    }),
    readJobLogs: () => `Verification passed (9 checks on 1 machines, scope docs-only, commit ${mergeDocs}).\n`,
    readCommit: (_slug, sha) => (sha === mergeDocs
      ? { sha: mergeDocs, tree: { sha: mergeTreeDocs }, parents: [{ sha: docsEnv.base }, { sha: hDocs }] }
      : sha === hDocs ? { sha: hDocs, tree: { sha: tDocs }, parents: [{ sha: docsEnv.base }] } : null),
    isBaseAncestor: () => true,
    readDiffFiles: () => [],
  });
  assert.equal(rejectedEmpty.status, "red");
  assert.equal(rejectedEmpty.conclusion, "tree-mismatch");
  assert.match(rejectedEmpty.reason, /empty diff/);
});

test("MONO-1120 Astra R2 #1: post-review rerun with transient log failure or unavailable expectedTree preserves prior verified CI confirmation and never turns unknown scope into full", async t => {
  const cleanReviewRecord = { outcome: "clean", findings: [], failures: [], unreviewedFiles: [] };
  const forbidHost = async () => { throw new Error("host verification must not run under ciVerification"); };
  const makeActionsRun = ({ id, head, status = "completed", conclusion = "success", wfRunId = id + 60000, completed_at = "2026-12-23T01:00:00Z" }) => ({
    ...makeRun({ id, name: "validate", head, status, conclusion, completed_at }),
    app: { slug: "github-actions" },
    details_url: `https://github.com/darkdepot/mono/actions/runs/${wfRunId}/job/${id}`,
  });
  const makeWfRun = (id, head, base) => ({
    id,
    event: "pull_request",
    path: ".github/workflows/validate.yml",
    head_sha: head,
    head_repository: { full_name: "darkdepot/mono" },
    pull_requests: [{ number: 789, head: { sha: head }, base: { ref: "review-base", sha: base } }],
    status: "completed",
    conclusion: "success",
  });

  // 1. Initial run #101 verified as docs-only; during review, rerun #102 completes green on the
  //    same SHA, but GitHub temporarily fails to serve job logs for #102 (transient: true).
  //    Collector must keep the prior verified #101 (scope "docs-only") instead of writing #102 as "full".
  {
    const env = makeMonoParallelEnv(t, { issue: "MONO-1125" });
    const head = env.commit("docs/r2-transient.md", "# transient\n");
    const git = (...args) => execFileSync("git", args, { cwd: env.repo, encoding: "utf8" }).trim();
    const headTree = git("rev-parse", `${head}^{tree}`);
    const mergeSha = git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", headTree, "-p", env.base, "-p", head, "-m", "synthetic merge");
    const req = env.makeRequest(head, { n: 1 });
    const adm = admitRound(env.root, "MONO-1125", 1, req);
    let releaseReview;
    const reviewGate = new Promise(resolve => { releaseReview = resolve; });
    let firstRead = true;

    const result = await verifyPreflight({ ...req, collect: true }, null, false, {
      runHostVerification: forbidHost,
      readPrHead: () => head,
      readCiChecks: async () => {
        if (firstRead) {
          firstRead = false;
          setImmediate(() => releaseReview());
          return [makeActionsRun({ id: 101, head, completed_at: "2026-12-23T01:00:00Z" })];
        }
        return [
          makeActionsRun({ id: 101, head, completed_at: "2026-12-23T01:00:00Z" }),
          makeActionsRun({ id: 102, head, completed_at: "2026-12-23T01:02:00Z" }),
        ];
      },
      readWorkflowRun: (_slug, wfId) => makeWfRun(Number(wfId), head, env.base),
      readJobLogs: async (_slug, jobId) => {
        if (String(jobId) === "102") throw new Error("HTTP 502 temporary log outage");
        return `Verification passed (9 checks on 1 machines, scope docs-only, commit ${mergeSha}).\n`;
      },
      readCommit: (_slug, sha) => (sha === mergeSha
        ? { sha: mergeSha, tree: { sha: headTree }, parents: [{ sha: env.base }, { sha: head }] }
        : sha === head ? { sha: head, tree: { sha: headTree }, parents: [{ sha: env.base }] } : null),
      isBaseAncestor: () => true,
      runReviewRound: async () => {
        await reviewGate;
        return cleanReviewRecord;
      },
    });
    recordResult(env.root, "MONO-1125", 1, adm, { status: "done" });
    const receipt = JSON.parse(fs.readFileSync(result.receipt.path, "utf8")).receipt;
    assert.equal(receipt.review.outcome, "clean");
    assert.deepEqual(receipt.verification.ci, { check: "validate", head, runId: 101 }, "transient log outage must keep prior verified runId #101");
    const cached = readCiVerified(head, "validate", env.binding);
    assert.equal(cached?.runId, 101, "transient log outage must not overwrite cached verified runId with #102");
    assert.equal(cached?.scope, "docs-only", "transient log outage must not turn docs-only into full");
  }

  // 2. Unavailable expectedTree during post-review rerun #202 must also preserve prior verified #201.
  {
    const env = makeMonoParallelEnv(t, { issue: "MONO-1126" });
    const head = env.commit("docs/r2-notree.md", "# notree\n");
    const git = (...args) => execFileSync("git", args, { cwd: env.repo, encoding: "utf8" }).trim();
    const headTree = git("rev-parse", `${head}^{tree}`);
    const mergeSha = git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", headTree, "-p", env.base, "-p", head, "-m", "synthetic merge");
    const req = env.makeRequest(head, { n: 1 });
    const adm = admitRound(env.root, "MONO-1126", 1, req);
    let releaseReview;
    const reviewGate = new Promise(resolve => { releaseReview = resolve; });
    let firstRead = true;
    let failExpectedTree = false;

    const result = await verifyPreflight({ ...req, collect: true }, null, false, {
      runHostVerification: forbidHost,
      readPrHead: () => head,
      readCiChecks: async () => {
        if (firstRead) {
          firstRead = false;
          setImmediate(() => releaseReview());
          return [makeActionsRun({ id: 201, head, completed_at: "2026-12-23T01:00:00Z" })];
        }
        failExpectedTree = true;
        return [
          makeActionsRun({ id: 201, head, completed_at: "2026-12-23T01:00:00Z" }),
          makeActionsRun({ id: 202, head, completed_at: "2026-12-23T01:02:00Z" }),
        ];
      },
      readWorkflowRun: (_slug, wfId) => makeWfRun(Number(wfId), head, env.base),
      readJobLogs: () => `Verification passed (9 checks on 1 machines, scope docs-only, commit ${mergeSha}).\n`,
      readCommit: (_slug, sha) => {
        if (failExpectedTree && sha === head) throw new Error("temporary commit lookup failure");
        if (sha === mergeSha) return { sha: mergeSha, tree: { sha: headTree }, parents: [{ sha: env.base }, { sha: head }] };
        if (sha === head) return { sha: head, tree: { sha: headTree }, parents: [{ sha: env.base }] };
        return null;
      },
      isBaseAncestor: () => true,
      runReviewRound: async () => {
        await reviewGate;
        return cleanReviewRecord;
      },
    });
    recordResult(env.root, "MONO-1126", 1, adm, { status: "done" });
    const receipt = JSON.parse(fs.readFileSync(result.receipt.path, "utf8")).receipt;
    assert.deepEqual(receipt.verification.ci, { check: "validate", head, runId: 201 }, "unavailable expectedTree must keep prior verified runId #201");
    const cached = readCiVerified(head, "validate", env.binding);
    assert.equal(cached?.runId, 201);
    assert.equal(cached?.scope, "docs-only");
  }

  // 3. Verified rerun with unknown/omitted scope must never fabricate scope="full".
  {
    const env = makeMonoParallelEnv(t, { issue: "MONO-1127" });
    const head = env.commit("docs/r2-unknown-scope.md", "# unknown scope\n");
    const git = (...args) => execFileSync("git", args, { cwd: env.repo, encoding: "utf8" }).trim();
    const headTree = git("rev-parse", `${head}^{tree}`);
    const req = env.makeRequest(head, { n: 1 });
    const adm = admitRound(env.root, "MONO-1127", 1, req);
    let releaseReview;
    const reviewGate = new Promise(resolve => { releaseReview = resolve; });
    let firstRead = true;

    const result = await verifyPreflight({ ...req, collect: true }, null, false, {
      runHostVerification: forbidHost,
      readPrHead: () => head,
      readCiChecks: async () => {
        if (firstRead) {
          firstRead = false;
          setImmediate(() => releaseReview());
          return [makeActionsRun({ id: 301, head, completed_at: "2026-12-23T01:00:00Z" })];
        }
        return [
          makeActionsRun({ id: 301, head, completed_at: "2026-12-23T01:00:00Z" }),
          makeActionsRun({ id: 302, head, completed_at: "2026-12-23T01:02:00Z" }),
        ];
      },
      verifyCheckTree: async () => ({ ok: true, verifiedCommit: head, verifiedTree: headTree, event: "pull_request" }),
      runReviewRound: async () => {
        await reviewGate;
        return cleanReviewRecord;
      },
    });
    recordResult(env.root, "MONO-1127", 1, adm, { status: "done" });
    const receipt = JSON.parse(fs.readFileSync(result.receipt.path, "utf8")).receipt;
    assert.deepEqual(receipt.verification.ci, { check: "validate", head, runId: 302 });
    const cached = readCiVerified(head, "validate", env.binding);
    assert.equal(cached?.runId, 302);
    assert.equal(cached?.scope, undefined, "unknown scope must stay undefined, never default to full");
  }
});

test("MONO-1120 Astra R2 #2: synthetic merge docs-only check compares baseParent and verifiedCommit in local git and GitHub Compare when branch code fix is already on main", async t => {
  const env = makeMonoParallelEnv(t, { issue: "MONO-1128" });
  const git = (...args) => execFileSync("git", args, { cwd: env.repo, encoding: "utf8" }).trim();
  const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
  const makeActionsRun = ({ id, head, wfRunId = id + 70000 }) => ({
    ...makeRun({ id, name: "validate", head, status: "completed", conclusion: "success", completed_at: "2026-12-23T02:00:00Z" }),
    app: { slug: "github-actions" },
    details_url: `https://github.com/darkdepot/mono/actions/runs/${wfRunId}/job/${id}`,
  });

  // Feature branch contains both a code fix and a doc change.
  env.commit("scripts/already-landed.mjs", "export const fixed = true;\n");
  const head = env.commit("docs/r2-note.md", "# note\n");
  const headTree = git("rev-parse", `${head}^{tree}`);

  // Meanwhile, main (review-base) independently receives the exact same code fix.
  git("checkout", "-q", "review-base");
  fs.mkdirSync(path.join(env.repo, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(env.repo, "scripts/already-landed.mjs"), "export const fixed = true;\n");
  git("add", "scripts/already-landed.mjs");
  git(...author, "commit", "-q", "-m", "land code fix on main");
  const mainTip = git("rev-parse", "HEAD");
  git("checkout", "-q", env.pins.branch);

  // Confirm the branch triple-dot diff against mainTip still reports the code file,
  // whereas the synthetic merge commit M (parents [mainTip, head]) only changes docs/r2-note.md.
  assert.deepEqual(
    git("diff", "--name-only", "--no-renames", `${mainTip}...${head}`).split("\n").filter(Boolean).sort(),
    ["docs/r2-note.md", "scripts/already-landed.mjs"],
  );
  const mergeSha = git(...author, "commit-tree", headTree, "-p", mainTip, "-p", head, "-m", "synthetic PR merge");
  assert.deepEqual(
    git("diff", "--name-only", "--no-renames", `${mainTip}...${mergeSha}`).split("\n").filter(Boolean).sort(),
    ["docs/r2-note.md"],
  );

  // 1. Local Git path: verifiedCommit (mergeSha) exists locally; collector must diff mainTip...mergeSha.
  const localRes = await watchPinnedCiCheck({
    pins: env.pins,
    repo: env.repo,
    head,
    binding: env.binding,
    readPrHead: () => head,
    readChecks: () => [makeActionsRun({ id: 11281, head, wfRunId: 51339000001 })],
    readWorkflowRun: () => ({
      id: 51339000001,
      event: "pull_request",
      path: ".github/workflows/validate.yml",
      head_sha: head,
      head_repository: { full_name: "darkdepot/mono" },
      pull_requests: [{ number: 789, head: { sha: head }, base: { ref: "review-base", sha: mainTip } }],
      status: "completed",
      conclusion: "success",
    }),
    readJobLogs: () => `Verification passed (9 checks on 1 machines, scope docs-only, commit ${mergeSha}).\n`,
    readCommit: (_slug, sha) => (sha === mergeSha
      ? { sha: mergeSha, tree: { sha: headTree }, parents: [{ sha: mainTip }, { sha: head }] }
      : sha === head ? { sha: head, tree: { sha: headTree }, parents: [{ sha: env.base }] } : null),
    isBaseAncestor: () => true,
  });
  assert.equal(localRes.status, "green", `expected local synthetic merge docs-only pass, got: ${localRes.reason}`);
  assert.equal(localRes.scope, "docs-only");
  assert.equal(readCiVerified(head, "validate", env.binding)?.scope, "docs-only");

  // 2. GitHub Compare path: remoteMergeSha is NOT in the local repo (typical refs/pull/N/merge);
  //    collector must NOT fall back to local mainTip...head and must query compare/mainTip...remoteMergeSha.
  const remoteMergeSha = "e".repeat(40);
  const binDir = path.join(env.scratch, "gh-stub-bin");
  const compareLog = path.join(env.scratch, "compare-endpoints.log");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "gh"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const endpoint = args[1] ?? "";
fs.appendFileSync(${JSON.stringify(compareLog)}, endpoint + "\\n");
if (endpoint === ${JSON.stringify(`repos/darkdepot/mono/compare/${mainTip}...${remoteMergeSha}`)}) {
  console.log(JSON.stringify({ files: [{ filename: "docs/r2-note.md" }] }));
  process.exit(0);
}
console.log(JSON.stringify({ files: [{ filename: "scripts/already-landed.mjs" }, { filename: "docs/r2-note.md" }] }));
`, { mode: 0o700 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;
  try {
    const compareRes = await watchPinnedCiCheck({
      pins: env.pins,
      repo: env.repo,
      head,
      binding: env.binding,
      readPrHead: () => head,
      readChecks: () => [makeActionsRun({ id: 11282, head, wfRunId: 51339000002 })],
      readWorkflowRun: () => ({
        id: 51339000002,
        event: "pull_request",
        path: ".github/workflows/validate.yml",
        head_sha: head,
        head_repository: { full_name: "darkdepot/mono" },
        pull_requests: [{ number: 789, head: { sha: head }, base: { ref: "review-base", sha: mainTip } }],
        status: "completed",
        conclusion: "success",
      }),
      readJobLogs: () => `Verification passed (9 checks on 1 machines, scope docs-only, commit ${remoteMergeSha}).\n`,
      readCommit: (_slug, sha) => (sha === remoteMergeSha
        ? { sha: remoteMergeSha, tree: { sha: headTree }, parents: [{ sha: mainTip }, { sha: head }] }
        : sha === head ? { sha: head, tree: { sha: headTree }, parents: [{ sha: env.base }] } : null),
      isBaseAncestor: () => true,
    });
    assert.equal(compareRes.status, "green", `expected GitHub Compare synthetic merge docs-only pass, got: ${compareRes.reason}`);
    assert.equal(compareRes.scope, "docs-only");
    const queried = fs.readFileSync(compareLog, "utf8").trim().split("\n").filter(Boolean);
    assert.deepEqual(queried, [`repos/darkdepot/mono/compare/${mainTip}...${remoteMergeSha}`]);
  } finally {
    process.env.PATH = savedPath;
  }
});

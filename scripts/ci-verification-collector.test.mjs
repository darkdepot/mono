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
import {
  admitRound,
  hostRunMarker,
  hostRunsInProgress,
  inFlight,
  isMonoCiReview,
  openHostRun,
  readCiFallback,
  readCiVerified,
  readLedger,
  recordResult,
  RoundWaiting,
  writeCiVerified,
} from "./review-rounds.mjs";
import {
  evaluateNamedCheckRuns,
  readCommitCheckRuns,
} from "./orchestrator/landing-guard.mjs";
import {
  CI_API_SILENCE_MS,
  CI_APPEAR_WAIT_MS,
  CI_MAX_WAIT_SEC,
  collectOnce,
  waitCiBeforeCollection,
} from "./orchestrator/collector.mjs";
import {
  judgeHeadVerification,
  validatePreflight,
  verifyPreflight,
  watchPinnedCiCheck,
} from "./gate.mjs";
import {
  READY_APPEAR_MS,
  READY_WAIT_MS,
  requiredReadyState,
  waitForReadyChecks,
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

test("MONO-885 U7/U8: green CI on exact head skips host verification, keeps slot free while waiting, preserves deadline across restarts, and logs measure.mjs lines", async t => {
  const env = makeCollectorEnv(t, { hostVerification: true, ciVerification: CI_PIN, verification: FAIL_CMD });
  const h1 = env.commit("a.txt", "first\n");
  env.seedPriorRound(h1, { outcome: "not-converged" });
  const head = env.commit("a.txt", "fixed\n");

  const req = env.makeRequest(head, { n: 1 });
  const admission = admitRound(env.root, "MONO-885", 1, req);

  let clock = Date.parse("2026-12-21T01:00:00.000Z");
  let checksResponse = [makeRun({ id: 500, name: "validate", head: h1, conclusion: "success" })];

  // Poll 1: green CI exists ONLY on older head h1 -> must wait, not register collection or occupy host slot.
  await assert.rejects(
    () => waitCiBeforeCollection(env.options, env.entry, admission, env.pins, {
      now: () => clock,
      readPrHead: () => head,
      readChecks: () => checksResponse.filter(r => r.head_sha === head),
      checkGitRemote: () => {},
    }),
    RoundWaiting,
  );
  assert.deepEqual(hostRunsInProgress(env.root), [], "host slot must stay free while waiting for CI");
  const waitFile = path.join(env.evidenceRoot, "ci-wait", `${head}.json`);
  assert.equal(fs.existsSync(waitFile), true, "first-observation deadline persisted in evidenceRoot");
  const savedAfterPoll1 = JSON.parse(fs.readFileSync(waitFile, "utf8"));
  assert.equal(savedAfterPoll1.firstObservedAt, "2026-12-21T01:00:00.000Z");
  assert.equal(savedAfterPoll1.deadlineAt, "2026-12-21T01:15:00.000Z");

  // Poll 2 after simulated collector restart 5 minutes later: deadline must NOT be extended; start logged once.
  clock += 5 * 60_000;
  checksResponse = [makeRun({ id: 777, name: "validate", head, status: "in_progress", conclusion: null })];
  await assert.rejects(
    () => waitCiBeforeCollection(env.options, env.entry, admission, env.pins, {
      now: () => clock,
      readPrHead: () => head,
      readChecks: () => checksResponse,
      checkGitRemote: () => {},
    }),
    RoundWaiting,
  );
  const savedAfterRestart = JSON.parse(fs.readFileSync(waitFile, "utf8"));
  assert.equal(savedAfterRestart.firstObservedAt, savedAfterPoll1.firstObservedAt);
  assert.equal(savedAfterRestart.deadlineAt, savedAfterPoll1.deadlineAt);

  // Poll 3: green CI on exact head -> writes ci-verified and logs ci wait end.
  clock += 60_000;
  checksResponse = [makeRun({ id: 777, name: "validate", head, status: "completed", conclusion: "success" })];
  const decision = await waitCiBeforeCollection(env.options, env.entry, admission, env.pins, {
    now: () => clock,
    readPrHead: () => head,
    readChecks: () => checksResponse,
    checkGitRemote: () => {},
  });
  assert.deepEqual(decision, { action: "ci-verified", runId: 777 });
  const verifiedRecord = readCiVerified(head, "validate", env.binding);
  assert.equal(verifiedRecord?.runId, 777);

  // Collector log lines match measure.mjs regexes exactly.
  const logLines = env.readLog().trim().split("\n");
  const starts = logLines.filter(line => MEASURE_CI_START.test(line));
  const ends = logLines.filter(line => MEASURE_CI_END.test(line));
  assert.equal(starts.length, 1, "ci wait start logged once per collection");
  assert.equal(ends.length, 1);
  assert.equal(MEASURE_CI_START.exec(starts[0])[1], head);
  assert.deepEqual(MEASURE_CI_END.exec(ends[0]).slice(1, 3), [head, "success"]);

  // Real gate collection with FAIL_CMD (exit 42 if host ran) skips host verification and records source='ci'.
  const result = await verifyPreflight({ ...req, collect: true });
  assert.match(result.reason, /review clean/);
  const receipt = JSON.parse(fs.readFileSync(result.receipt.path, "utf8")).receipt;
  assert.equal(receipt.verification.source, "ci");
  assert.deepEqual(receipt.verification.ci, { check: "validate", head, runId: 777 });
  assert.equal(receipt.verification.host, undefined, "host verification must not have run");
  assert.equal(receipt.review.ciVerified, true);
  assert.match(validatePreflight(receipt, head, env.base, { pins: env.pins, binding: env.binding, expectedVerification: FAIL_CMD }), /review clean/);
});

test("MONO-885 U8: head change starts fresh deadline for new head; red failure and cancelled refuse without spending round or fallback", async t => {
  const env = makeCollectorEnv(t, { hostVerification: true, ciVerification: CI_PIN });
  const head1 = env.commit("a.txt", "one\n");
  const head2 = env.commit("a.txt", "two\n");
  const head3 = env.commit("a.txt", "three\n");

  let clock = Date.parse("2026-12-21T02:00:00.000Z");

  // 1. Head moved while waiting -> refuses stale request; new head gets fresh deadline.
  const req1 = env.makeRequest(head1, { n: 1 });
  const adm1 = admitRound(env.root, "MONO-885", 1, req1);
  await assert.rejects(
    () => waitCiBeforeCollection(env.options, env.entry, adm1, env.pins, {
      now: () => clock,
      readPrHead: () => head1,
      readChecks: () => [],
      checkGitRemote: () => {},
    }),
    RoundWaiting,
  );
  clock += 10 * 60_000;
  await collectOnce(env.options, {
    now: () => clock,
    readPrHead: () => head2,
    readChecks: () => [],
    checkGitRemote: () => {},
  });
  const afterMove = readLedger(env.root, "MONO-885", 1);
  assert.equal(afterMove.at(-1).result.status, "refused");
  assert.match(afterMove.at(-1).result.reason, /PR head moved/);
  assert.equal(inFlight(afterMove).length, 0);

  // New head2 starts a fresh deadline at clock (02:10 -> 02:25), not head1's 02:00 deadline.
  const req2 = env.makeRequest(head2, { n: 1 });
  const adm2 = admitRound(env.root, "MONO-885", 1, req2);
  await assert.rejects(
    () => waitCiBeforeCollection(env.options, env.entry, adm2, env.pins, {
      now: () => clock,
      readPrHead: () => head2,
      readChecks: () => [],
      checkGitRemote: () => {},
    }),
    RoundWaiting,
  );
  const head2Wait = JSON.parse(fs.readFileSync(path.join(env.evidenceRoot, "ci-wait", `${head2}.json`), "utf8"));
  assert.equal(head2Wait.firstObservedAt, "2026-12-21T02:10:00.000Z");
  assert.equal(head2Wait.deadlineAt, "2026-12-21T02:25:00.000Z");

  // 2. Red CI (failure) refuses without spending a round and without fallback.
  await collectOnce(env.options, {
    now: () => clock + 30_000,
    readPrHead: () => head2,
    readChecks: () => [makeRun({ id: 801, name: "validate", head: head2, conclusion: "failure" })],
    checkGitRemote: () => {},
  });
  const afterRed = readLedger(env.root, "MONO-885", 1);
  assert.equal(afterRed.at(-1).result.status, "refused");
  assert.match(afterRed.at(-1).result.reason, /concluded failure/);
  assert.equal(readCiFallback(head2, env.binding), null);
  assert.equal(readCiVerified(head2, "validate", env.binding), null);
  assert.equal(fs.existsSync(path.join(env.evidenceRoot, "ci-wait", `${head2}.json`)), false, "red refusal clears wait record for a future manual rerun");

  // 3. Cancelled CI is also treated as a red head (no fallback, no round spent).
  const req3 = env.makeRequest(head3, { n: 1 });
  admitRound(env.root, "MONO-885", 1, req3);
  await collectOnce(env.options, {
    now: () => clock + 60_000,
    readPrHead: () => head3,
    readChecks: () => [makeRun({ id: 802, name: "validate", head: head3, conclusion: "cancelled" })],
    checkGitRemote: () => {},
  });
  const afterCancelled = readLedger(env.root, "MONO-885", 1);
  assert.equal(afterCancelled.at(-1).result.status, "refused");
  assert.match(afterCancelled.at(-1).result.reason, /concluded cancelled/);
  assert.equal(readCiFallback(head3, env.binding), null);
  assert.match(env.readLog(), new RegExp(`ci wait end ${head1} head-changed`));
  assert.match(env.readLog(), new RegExp(`ci wait end ${head2} red-failure`));
  assert.match(env.readLog(), new RegExp(`ci wait end ${head3} red-cancelled`));
});

test("MONO-885 U8: skipped, neutral, deadline expiry (no restart extension), 2-min API silence trigger host fallback; whole GitHub outage routes to git fetch", async t => {
  const env = makeCollectorEnv(t, { hostVerification: true, ciVerification: CI_PIN });
  const hSkipped = env.commit("f1.txt", "1\n");
  const hNeutral = env.commit("f2.txt", "2\n");
  const hDeadline = env.commit("f3.txt", "3\n");
  const hApiSilent = env.commit("f4.txt", "4\n");
  const hOutage = env.commit("f5.txt", "5\n");

  const t0 = Date.parse("2026-12-21T03:00:00.000Z");

  // skipped -> host-fallback
  const admSkipped = { collectionId: `preflight-collect:${hSkipped}:1`, request: env.makeRequest(hSkipped) };
  const resSkipped = await waitCiBeforeCollection(env.options, env.entry, admSkipped, env.pins, {
    now: () => t0,
    readPrHead: () => hSkipped,
    readChecks: () => [makeRun({ id: 901, name: "validate", head: hSkipped, conclusion: "skipped" })],
    checkGitRemote: () => {},
  });
  assert.equal(resSkipped.action, "host-fallback");

  // neutral -> host-fallback
  const admNeutral = { collectionId: `preflight-collect:${hNeutral}:1`, request: env.makeRequest(hNeutral) };
  const resNeutral = await waitCiBeforeCollection(env.options, env.entry, admNeutral, env.pins, {
    now: () => t0,
    readPrHead: () => hNeutral,
    readChecks: () => [makeRun({ id: 902, name: "validate", head: hNeutral, conclusion: "neutral" })],
    checkGitRemote: () => {},
  });
  assert.equal(resNeutral.action, "host-fallback");

  // deadline expiry: observed at t0, still pending at t0 + 899s (after restart), expires at t0 + 900s
  const admDeadline = { collectionId: `preflight-collect:${hDeadline}:1`, request: env.makeRequest(hDeadline) };
  let clock = t0;
  for (const offset of [0, 899_000]) {
    clock = t0 + offset;
    await assert.rejects(
      () => waitCiBeforeCollection(env.options, env.entry, admDeadline, env.pins, {
        now: () => clock,
        readPrHead: () => hDeadline,
        readChecks: () => [makeRun({ id: 903, name: "validate", head: hDeadline, status: "in_progress", conclusion: null })],
        checkGitRemote: () => {},
      }),
      RoundWaiting,
    );
  }
  clock = t0 + 900_000;
  const resDeadline = await waitCiBeforeCollection(env.options, env.entry, admDeadline, env.pins, {
    now: () => clock,
    readPrHead: () => hDeadline,
    readChecks: () => [makeRun({ id: 903, name: "validate", head: hDeadline, status: "in_progress", conclusion: null })],
    checkGitRemote: () => {},
  });
  assert.equal(resDeadline.action, "host-fallback");

  // check-runs API silent for 2 minutes while GitHub Git remains reachable -> fallback at >= CI_API_SILENCE_MS
  const admApi = { collectionId: `preflight-collect:${hApiSilent}:1`, request: env.makeRequest(hApiSilent) };
  for (const offset of [0, CI_API_SILENCE_MS - 1_000]) {
    await assert.rejects(
      () => waitCiBeforeCollection(env.options, env.entry, admApi, env.pins, {
        now: () => t0 + offset,
        readPrHead: () => hApiSilent,
        readChecks: () => { throw new Error("HTTP 502 Bad Gateway"); },
        checkGitRemote: () => {},
      }),
      RoundWaiting,
    );
  }
  const resApi = await waitCiBeforeCollection(env.options, env.entry, admApi, env.pins, {
    now: () => t0 + CI_API_SILENCE_MS,
    readPrHead: () => hApiSilent,
    readChecks: () => { throw new Error("HTTP 502 Bad Gateway"); },
    checkGitRemote: () => {},
  });
  assert.equal(resApi.action, "host-fallback");

  // Whole GitHub unreachable (API fails AND git remote fails) -> github-unreachable (falls through to git fetch)
  const admOutage = { collectionId: `preflight-collect:${hOutage}:1`, request: env.makeRequest(hOutage) };
  const resOutage = await waitCiBeforeCollection(env.options, env.entry, admOutage, env.pins, {
    now: () => t0,
    readPrHead: () => { throw new Error("dial tcp: no such host"); },
    readChecks: () => { throw new Error("dial tcp: no such host"); },
    checkGitRemote: () => { throw new Error("fatal: unable to access"); },
  });
  assert.equal(resOutage.action, "github-unreachable");

  const logText = env.readLog();
  assert.match(logText, new RegExp(`ci wait end ${hSkipped} fallback-host-skipped`));
  assert.match(logText, new RegExp(`ci wait end ${hNeutral} fallback-host-neutral`));
  assert.match(logText, new RegExp(`ci wait end ${hDeadline} fallback-host-deadline`));
  assert.match(logText, new RegExp(`ci wait end ${hApiSilent} fallback-host-api-silent`));
  assert.match(logText, new RegExp(`ci wait end ${hOutage} github-unreachable`));
});

test("MONO-885 U10 & R3: worker fallback without hostVerification records fallback and accepts follow-up request; both sources unavailable refuses with reason", async t => {
  // Part A: without hostVerification -> refusal + ci-fallback record -> retry without workerVerification refuses (R3) -> retry with workerVerification accepted.
  const workerEnv = makeCollectorEnv(t, { hostVerification: false, ciVerification: CI_PIN });
  const head = workerEnv.commit("w.txt", "worker\n");
  const t0 = Date.parse("2026-12-21T04:00:00.000Z");

  const req1 = workerEnv.makeRequest(head, { n: 1 });
  const adm1 = admitRound(workerEnv.root, "MONO-885", 1, req1);
  const first = await waitCiBeforeCollection(workerEnv.options, workerEnv.entry, adm1, workerEnv.pins, {
    now: () => t0,
    readPrHead: () => head,
    readChecks: () => [makeRun({ id: 910, name: "validate", head, conclusion: "skipped" })],
    checkGitRemote: () => {},
  });
  assert.equal(first.action, "refuse");
  assert.match(first.reason, /workerVerification/);
  assert.ok(readCiFallback(head, workerEnv.binding), "collector records host-owned ci-fallback for exact head");

  // Second request on same head still WITHOUT workerVerification -> stops with reason (R3: neither source available).
  const req2NoWorker = workerEnv.makeRequest(head, { n: 2 });
  const adm2NoWorker = { collectionId: req2NoWorker.collectionId, request: req2NoWorker };
  const secondMissing = await waitCiBeforeCollection(workerEnv.options, workerEnv.entry, adm2NoWorker, workerEnv.pins, {
    now: () => t0 + 10_000,
    readPrHead: () => head,
    readChecks: () => [makeRun({ id: 910, name: "validate", head, conclusion: "skipped" })],
    checkGitRemote: () => {},
  });
  assert.equal(secondMissing.action, "refuse");
  assert.match(secondMissing.reason, /host verification is disabled and workerVerification is missing/);

  // Second request on same head WITH workerVerification -> accepted immediately without re-waiting waitSec.
  const req2WithWorker = workerEnv.makeRequest(head, { n: 3, workerVerification: { head, exitCode: 0 } });
  const adm2WithWorker = { collectionId: req2WithWorker.collectionId, request: req2WithWorker };
  const secondReady = await waitCiBeforeCollection(workerEnv.options, workerEnv.entry, adm2WithWorker, workerEnv.pins, {
    now: () => t0 + 20_000,
    readPrHead: () => head,
    readChecks: () => [makeRun({ id: 910, name: "validate", head, conclusion: "skipped" })],
    checkGitRemote: () => {},
  });
  assert.equal(secondReady.action, "worker-fallback-ready");

  // Even on worker fallback retry, red CI on the same head still refuses.
  const secondRedCi = await waitCiBeforeCollection(workerEnv.options, workerEnv.entry, adm2WithWorker, workerEnv.pins, {
    now: () => t0 + 30_000,
    readPrHead: () => head,
    readChecks: () => [makeRun({ id: 911, name: "validate", head, conclusion: "failure" })],
    checkGitRemote: () => {},
  });
  assert.equal(secondRedCi.action, "refuse");
  assert.match(secondRedCi.reason, /concluded failure/);

  // Part B: with hostVerification=true and host unavailable -> stops with reason (R3).
  const hostEnv = makeCollectorEnv(t, { hostVerification: true, ciVerification: CI_PIN });
  const hHost = hostEnv.commit("h.txt", "host\n");
  const admHost = { collectionId: `preflight-collect:${hHost}:1`, request: hostEnv.makeRequest(hHost) };
  const noHost = await waitCiBeforeCollection(hostEnv.options, hostEnv.entry, admHost, hostEnv.pins, {
    now: () => t0,
    readPrHead: () => hHost,
    readChecks: () => [makeRun({ id: 912, name: "validate", head: hHost, conclusion: "skipped" })],
    checkGitRemote: () => {},
    hostAvailable: () => false,
  });
  assert.equal(noHost.action, "refuse");
  assert.match(noHost.reason, /host verification unavailable and worker verification is not allowed/);
});

// Runs the configured command in a clean detached checkout while opening the
// real host-run marker, so U8 keeps proving red-CI override even when verify.mjs
// executes inside a macOS Seatbelt sandbox (where nested sandbox-exec is denied).
async function localRunHost(expected, repo, head, evidenceRoot, collectionId, pinsFile, onMarker) {
  openHostRun(evidenceRoot, collectionId, pinsFile, { sandboxed: true, onOpen: onMarker });
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), "mono-ci-host-co-"));
  const log = hostRunMarker(evidenceRoot, collectionId).replace(/\.running$/, ".log");
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  try {
    execFileSync("git", ["clone", "-q", repo, checkout], { env: gitEnv, stdio: "ignore" });
    execFileSync("git", ["checkout", "-q", "--detach", head], { cwd: checkout, env: gitEnv, stdio: "ignore" });
    const res = spawnSync(expected.command, expected.args, { cwd: checkout, encoding: "utf8" });
    const output = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    fs.writeFileSync(log, output);
    return { command: expected.command, args: expected.args, host: true, head, exitCode: res.status ?? 1, log, tail: output.slice(-4000) };
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
}

test("MONO-885 U8: red CI during host verification fallback overrides local host pass in gate.mjs", async t => {
  const env = makeCollectorEnv(t, { hostVerification: true, ciVerification: CI_PIN, verification: PASS_CMD });
  const h1 = env.commit("a.txt", "round1\n");
  env.seedPriorRound(h1, { outcome: "not-converged" });
  const head = env.commit("a.txt", "round2\n");

  // 1. Host passes (exit 0), but CI concluded failure on this head -> refused, no round spent.
  const reqRed = env.makeRequest(head, { n: 1 });
  const admRed = admitRound(env.root, "MONO-885", 1, reqRed);
  await assert.rejects(
    () => verifyPreflight({ ...reqRed, collect: true }, null, false, {
      readCiChecks: () => [makeRun({ id: 920, name: "validate", head, conclusion: "failure" })],
      runHostVerification: localRunHost,
    }),
    /red CI overrides local host pass/,
  );
  recordResult(env.root, "MONO-885", 1, admRed, { status: "done" });
  const redReceipt = JSON.parse(fs.readFileSync(path.join(env.evidenceRoot, `${head}.json`), "utf8")).receipt;
  assert.equal(redReceipt.verification.source, "host");
  assert.equal(redReceipt.verification.exitCode, 0);
  assert.equal(redReceipt.review.outcome, "refused");
  assert.equal(redReceipt.review.spent, false);

  // 2. Host passes (exit 0) and CI concluded cancelled -> also overrides local host pass.
  const reqCancelled = env.makeRequest(head, { n: 2 });
  const admCancelled = admitRound(env.root, "MONO-885", 1, reqCancelled);
  await assert.rejects(
    () => verifyPreflight({ ...reqCancelled, collect: true }, null, false, {
      readCiChecks: () => [makeRun({ id: 921, name: "validate", head, conclusion: "cancelled" })],
      runHostVerification: localRunHost,
    }),
    /concluded cancelled.*red CI overrides local host pass/,
  );
  recordResult(env.root, "MONO-885", 1, admCancelled, { status: "done" });

  // 3. Host passes (exit 0) while CI is still pending (or API unavailable) -> host pass accepted with source='host'.
  const reqOk = env.makeRequest(head, { n: 3 });
  const admOk = admitRound(env.root, "MONO-885", 1, reqOk);
  const okResult = await verifyPreflight({ ...reqOk, collect: true }, null, false, {
    readCiChecks: () => [makeRun({ id: 922, name: "validate", head, status: "in_progress", conclusion: null })],
    runHostVerification: localRunHost,
  });
  recordResult(env.root, "MONO-885", 1, admOk, { status: "done" });
  assert.match(okResult.reason, /review clean/);
  const okReceipt = JSON.parse(fs.readFileSync(okResult.receipt.path, "utf8")).receipt;
  assert.equal(okReceipt.verification.source, "host");
  assert.equal(okReceipt.verification.host, true);
  assert.equal(okReceipt.verification.exitCode, 0);
  assert.match(validatePreflight(okReceipt, head, env.base, { pins: env.pins, binding: env.binding, expectedVerification: PASS_CMD }), /review clean/);
});

test("MONO-885 U9: ship-pr.mjs ready holds draft on red CI, waits while pending up to 60m, refuses missing required checks at 10m, allows missing optional checks and skipped/neutral", async () => {
  const head = "c".repeat(40);
  const older = "d".repeat(40);
  const checkRun = (name, { status = "COMPLETED", conclusion = "SUCCESS", sha = head, appSlug = "github-actions" } = {}) => ({
    __typename: "CheckRun",
    name,
    status,
    conclusion: status === "COMPLETED" ? conclusion : null,
    head: sha,
    checkSuite: { commit: { oid: sha }, app: { slug: appSlug } },
  });
  const makeSnap = (checks, requiredChecks = ["ship-req"]) => ({
    snapshot: { head, checks, requiredChecks, rules: { available: true } },
  });

  // 1. Missing optional check does not block; skipped and neutral on required checks pass.
  const passState = requiredReadyState({
    snapshot: makeSnap([
      checkRun("validate", { conclusion: "SKIPPED" }),
      checkRun("ship-req", { conclusion: "NEUTRAL" }),
    ]).snapshot,
    head,
    policy: { requiredChecks: ["ship-req"] },
    ciCheck: "validate",
  });
  assert.equal(passState.ok, true);
  assert.deepEqual(passState.missing, []);

  // 2. Pending required check waits until green, then succeeds.
  let clock = Date.parse("2026-12-21T05:00:00.000Z");
  let polls = 0;
  const snapshots = [
    makeSnap([checkRun("validate", { status: "IN_PROGRESS" }), checkRun("ship-req", { conclusion: "SUCCESS" })]),
    makeSnap([checkRun("validate", { status: "IN_PROGRESS" }), checkRun("ship-req", { conclusion: "SUCCESS" })]),
    makeSnap([checkRun("validate", { conclusion: "SUCCESS" }), checkRun("ship-req", { conclusion: "SUCCESS" })]),
  ];
  const readyOk = await waitForReadyChecks({
    initial: snapshots[0],
    readSnapshot: () => snapshots[Math.min(++polls, snapshots.length - 1)],
    head,
    policy: {},
    ciCheck: "validate",
    timeoutMs: READY_WAIT_MS,
    pollMs: 60_000,
    now: () => clock,
    sleep: ms => { clock += ms; },
  });
  assert.equal(polls, 2);
  assert.equal(readyOk.snapshot.head, head);

  // 3. Missing required check (only present on older head) stops after appear window (10m) with a distinct never-appeared refusal, keeping PR draft.
  clock = Date.parse("2026-12-21T06:00:00.000Z");
  const startClock = clock;
  await assert.rejects(
    () => waitForReadyChecks({
      initial: makeSnap([
        checkRun("validate", { conclusion: "SUCCESS", sha: older }),
        checkRun("ship-req", { conclusion: "SUCCESS" }),
      ]),
      readSnapshot: () => makeSnap([
        checkRun("validate", { conclusion: "SUCCESS", sha: older }),
        checkRun("ship-req", { conclusion: "SUCCESS" }),
      ]),
      head,
      policy: {},
      ciCheck: "validate",
      timeoutMs: READY_WAIT_MS,
      pollMs: 60_000,
      now: () => clock,
      sleep: ms => { clock += ms; },
    }),
    /stays draft: required CI checks never appeared after 10m \(missing: validate\)/,
  );
  assert.equal(clock - startClock, READY_APPEAR_MS, "must stop after the 10-minute appear window instead of waiting the full 60m ceiling");

  // 4. Red check on head (even optional) refuses immediately without sleeping.
  let slept = 0;
  await assert.rejects(
    () => waitForReadyChecks({
      initial: makeSnap([
        checkRun("validate", { conclusion: "SUCCESS" }),
        checkRun("ship-req", { conclusion: "SUCCESS" }),
        checkRun("optional-lint", { conclusion: "FAILURE" }),
      ]),
      readSnapshot: () => { throw new Error("should not re-read after red check"); },
      head,
      policy: {},
      ciCheck: "validate",
      timeoutMs: READY_WAIT_MS,
      pollMs: 60_000,
      now: () => clock,
      sleep: ms => { slept += ms; },
    }),
    /stays draft: failed CI on head: optional-lint/,
  );
  assert.equal(slept, 0);

  // 5. Ignored Greptile app failure does not block draft exit.
  const greptileIgnored = requiredReadyState({
    snapshot: makeSnap([
      checkRun("validate", { conclusion: "SUCCESS" }),
      checkRun("ship-req", { conclusion: "SUCCESS" }),
      checkRun("Greptile Review", { conclusion: "FAILURE", appSlug: "greptile-apps" }),
    ]).snapshot,
    head,
    policy: { shipBotMode: "on-demand" },
    ciCheck: "validate",
  });
  assert.equal(greptileIgnored.ok, true);
});

test("MONO-885 round-1 regressions: collector restart recovery imports readCiVerified, deadline re-checks PR head, and ready enforces 60m ceiling", async t => {
  // Regression 1: collector restarts after gate started (startedFile exists, no receipt yet) with ci-verified recorded.
  const env = makeCollectorEnv(t, { hostVerification: true, ciVerification: CI_PIN, verification: FAIL_CMD });
  const h1 = env.commit("r1.txt", "first\n");
  env.seedPriorRound(h1, { outcome: "not-converged" });
  const head = env.commit("r1.txt", "fixed\n");
  const req = env.makeRequest(head, { n: 1 });
  const adm = admitRound(env.root, "MONO-885", 1, req);
  writeCiVerified(head, { check: "validate", runId: 999 }, env.binding);
  const startedFile = path.join(env.root, "consumed", "MONO-885-a1", "collections", `${req.collectionId}.json`);
  atomicJson(startedFile, {
    collectionId: req.collectionId,
    requestDigest: adm.requestDigest,
    startedAt: "2026-12-21T00:00:00.000Z",
    launches: 1,
  });
  await collectOnce(env.options);
  const ledgerAfterRestart = readLedger(env.root, "MONO-885", 1);
  assert.equal(ledgerAfterRestart.at(-1).result.status, "done", `expected done after restart recovery, got ${JSON.stringify(ledgerAfterRestart.at(-1).result)}`);
  const recoveredReceipt = JSON.parse(fs.readFileSync(ledgerAfterRestart.at(-1).result.receipt, "utf8")).receipt;
  assert.equal(recoveredReceipt.verification.source, "ci");
  assert.equal(recoveredReceipt.verification.host, undefined);

  // Regression 2: PR head moves during the final check-runs read right at the CI deadline -> refuse as head-changed, no host fallback.
  const head2 = env.commit("r2.txt", "newer\n");
  const reqStale = env.makeRequest(head, { n: 2 });
  const admStale = { collectionId: reqStale.collectionId, request: reqStale };
  const t0 = Date.parse("2026-12-21T07:00:00.000Z");
  let prHeadReads = 0;
  // Seed initial wait at t0, then move PR head during readChecks at t0 + 900s.
  await assert.rejects(
    () => waitCiBeforeCollection(env.options, env.entry, admStale, env.pins, {
      now: () => t0,
      readPrHead: () => head,
      readChecks: () => [makeRun({ id: 950, name: "validate", head, status: "in_progress", conclusion: null })],
      checkGitRemote: () => {},
    }),
    RoundWaiting,
  );
  const atDeadline = await waitCiBeforeCollection(env.options, env.entry, admStale, env.pins, {
    now: () => t0 + 900_000,
    readPrHead: () => (++prHeadReads === 1 ? head : head2),
    readChecks: () => [makeRun({ id: 950, name: "validate", head, status: "in_progress", conclusion: null })],
    checkGitRemote: () => {},
  });
  assert.equal(atDeadline.action, "refuse");
  assert.match(atDeadline.reason, /PR head moved/);
  assert.equal(prHeadReads, 2);
  assert.match(env.readLog(), new RegExp(`ci wait end ${head} head-changed`));

  // Regression 3: ship-pr.mjs ready rejects a required check that turns green after the 10m deadline (10m 5s),
  // both when readSnapshot finishes after deadline and when sleep overshoots past deadline.
  const checkRun = (name, { status = "COMPLETED", conclusion = "SUCCESS" } = {}) => ({
    __typename: "CheckRun",
    name,
    status,
    conclusion: status === "COMPLETED" ? conclusion : null,
    head,
    checkSuite: { commit: { oid: head }, app: { slug: "github-actions" } },
  });
  const pendingSnap = { snapshot: { head, checks: [checkRun("validate", { status: "IN_PROGRESS" })], requiredChecks: [], rules: { available: true } } };
  const greenSnap = { snapshot: { head, checks: [checkRun("validate", { conclusion: "SUCCESS" })], requiredChecks: [], rules: { available: true } } };

  // 3a. readSnapshot finishes at 60m 5s with green check -> still fails ceiling timeout and keeps PR draft.
  let clockA = Date.parse("2026-12-21T08:00:00.000Z");
  await assert.rejects(
    () => waitForReadyChecks({
      initial: pendingSnap,
      readSnapshot: () => {
        clockA += 5_000;
        return clockA > Date.parse("2026-12-21T09:00:00.000Z") ? greenSnap : pendingSnap;
      },
      head,
      policy: {},
      ciCheck: "validate",
      timeoutMs: READY_WAIT_MS,
      pollMs: 600_000,
      now: () => clockA,
      sleep: ms => { clockA += ms; },
    }),
    /stays draft: required CI checks not green after 60m \(pending: validate\)/,
  );

  // 3b. sleep overshoots to 60m 5s -> refuses immediately without accepting post-ceiling green snapshot.
  let clockB = Date.parse("2026-12-21T09:00:00.000Z");
  let readsAfterOvershoot = 0;
  await assert.rejects(
    () => waitForReadyChecks({
      initial: pendingSnap,
      readSnapshot: () => { readsAfterOvershoot += 1; return greenSnap; },
      head,
      policy: {},
      ciCheck: "validate",
      timeoutMs: READY_WAIT_MS,
      pollMs: READY_WAIT_MS,
      now: () => clockB,
      sleep: ms => { clockB += ms + 5_000; },
    }),
    /stays draft: required CI checks not green after 60m \(pending: validate\)/,
  );
  assert.equal(readsAfterOvershoot, 0);
});

test("MONO-1037: ship-pr.mjs ready waits while checks are queued/running up to 60m ceiling, stops immediately on red, and refuses distinctly when checks never appear", async () => {
  assert.equal(READY_WAIT_MS, 60 * 60_000);
  assert.equal(READY_APPEAR_MS, 10 * 60_000);
  const head = "e".repeat(40);
  const checkRun = (name, { status = "COMPLETED", conclusion = "SUCCESS" } = {}) => ({
    __typename: "CheckRun",
    name,
    status,
    conclusion: status === "COMPLETED" ? conclusion : null,
    head,
    checkSuite: { commit: { oid: head }, app: { slug: "github-actions" } },
  });
  const snap = (checks, requiredChecks = []) => ({
    snapshot: { head, checks, requiredChecks, rules: { available: true } },
  });

  // 1. CI missing for 2m, queued for 8m, in-progress for 15m (25m total), then green -> succeeds.
  let clock = Date.parse("2026-12-21T10:00:00.000Z");
  const start = clock;
  const readyPassed = await waitForReadyChecks({
    head,
    policy: {},
    ciCheck: "validate",
    pollMs: 60_000,
    now: () => clock,
    sleep: ms => { clock += ms; },
    readSnapshot: () => {
      const elapsedMin = (clock - start) / 60_000;
      if (elapsedMin < 2) return snap([]);
      if (elapsedMin < 10) return snap([checkRun("validate", { status: "QUEUED" })]);
      if (elapsedMin < 25) return snap([checkRun("validate", { status: "IN_PROGRESS" })]);
      return snap([checkRun("validate", { conclusion: "SUCCESS" })]);
    },
  });
  assert.equal(readyPassed.snapshot.head, head);
  assert.equal(clock - start, 25 * 60_000);

  // 2. Red CI terminates immediately without sleeping.
  let redSlept = 0;
  await assert.rejects(
    () => waitForReadyChecks({
      head,
      policy: {},
      ciCheck: "validate",
      pollMs: 60_000,
      now: () => clock,
      sleep: ms => { redSlept += ms; },
      readSnapshot: () => snap([checkRun("validate", { conclusion: "FAILURE" })]),
    }),
    /stays draft: failed CI on head: validate/,
  );
  assert.equal(redSlept, 0);

  // 3. Checks never appeared -> distinct refusal after 10m (even if another required check is IN_PROGRESS).
  let missingClock = Date.parse("2026-12-21T11:00:00.000Z");
  const missingStart = missingClock;
  await assert.rejects(
    () => waitForReadyChecks({
      head,
      policy: {},
      ciCheck: "validate",
      pollMs: 60_000,
      now: () => missingClock,
      sleep: ms => { missingClock += ms; },
      readSnapshot: () => snap([checkRun("ship-req", { status: "IN_PROGRESS" })], ["ship-req"]),
    }),
    /stays draft: required CI checks never appeared after 10m \(missing: validate\)/,
  );
  assert.equal(missingClock - missingStart, READY_APPEAR_MS);

  // 4. 60-minute safety ceiling triggers cleanly while check stays IN_PROGRESS.
  let ceilingClock = Date.parse("2026-12-21T12:00:00.000Z");
  const ceilingStart = ceilingClock;
  await assert.rejects(
    () => waitForReadyChecks({
      head,
      policy: {},
      ciCheck: "validate",
      pollMs: 5 * 60_000,
      now: () => ceilingClock,
      sleep: ms => { ceilingClock += ms; },
      readSnapshot: () => snap([checkRun("validate", { status: "IN_PROGRESS" })]),
    }),
    /stays draft: required CI checks not green after 60m \(pending: validate\)/,
  );
  assert.equal(ceilingClock - ceilingStart, READY_WAIT_MS);
});

test("MONO-1037: collector waits 25m while CI is queued/running, stops immediately on red, reports distinct never-appeared refusal, and enforces 60m ceiling", async t => {
  assert.equal(CI_MAX_WAIT_SEC, 3600);
  assert.equal(CI_APPEAR_WAIT_MS, 10 * 60_000);
  const monoCfg = JSON.parse(fs.readFileSync(new URL("../.agents/mono-workflow.config.json", import.meta.url), "utf8"));
  assert.equal(monoCfg.orchestration.delivery.ciVerification.waitSec, 3600);

  const ciPin60m = { check: "validate", waitSec: 3600 };
  const hostEnv = makeCollectorEnv(t, { issue: "MONO-1037", hostVerification: true, ciVerification: ciPin60m });
  const workerEnv = makeCollectorEnv(t, { issue: "MONO-1037", hostVerification: false, ciVerification: ciPin60m });
  const t0 = Date.parse("2026-12-21T13:00:00.000Z");

  // 1. CI absent at 0m, queued at 2m, in_progress at 15m and 24m, then green at 25m -> succeeds.
  const hLong = hostEnv.commit("long.txt", "1\n");
  const admLong = { collectionId: `preflight-collect:${hLong}:1`, request: hostEnv.makeRequest(hLong) };
  for (const [offsetMin, runs] of [
    [0, []],
    [2, [makeRun({ id: 1001, name: "validate", head: hLong, status: "queued", conclusion: null })]],
    [15, [makeRun({ id: 1001, name: "validate", head: hLong, status: "in_progress", conclusion: null })]],
    [24, [makeRun({ id: 1001, name: "validate", head: hLong, status: "in_progress", conclusion: null })]],
  ]) {
    await assert.rejects(
      () => waitCiBeforeCollection(hostEnv.options, hostEnv.entry, admLong, hostEnv.pins, {
        now: () => t0 + offsetMin * 60_000,
        readPrHead: () => hLong,
        readChecks: () => runs,
        checkGitRemote: () => {},
      }),
      RoundWaiting,
      `expected RoundWaiting at ${offsetMin}m`,
    );
  }
  const longGreen = await waitCiBeforeCollection(hostEnv.options, hostEnv.entry, admLong, hostEnv.pins, {
    now: () => t0 + 25 * 60_000,
    readPrHead: () => hLong,
    readChecks: () => [makeRun({ id: 1001, name: "validate", head: hLong, conclusion: "success" })],
    checkGitRemote: () => {},
  });
  assert.equal(longGreen.action, "ci-verified");
  assert.equal(longGreen.runId, 1001);

  // 2. Red CI refuses immediately on the first poll without waiting.
  const hRed = hostEnv.commit("red.txt", "2\n");
  const admRed = { collectionId: `preflight-collect:${hRed}:1`, request: hostEnv.makeRequest(hRed) };
  const redRes = await waitCiBeforeCollection(hostEnv.options, hostEnv.entry, admRed, hostEnv.pins, {
    now: () => t0,
    readPrHead: () => hRed,
    readChecks: () => [makeRun({ id: 1002, name: "validate", head: hRed, conclusion: "failure" })],
    checkGitRemote: () => {},
  });
  assert.equal(redRes.action, "refuse");
  assert.match(redRes.reason, /concluded failure/);

  // 3a. Checks never appeared (hostVerification=true) -> distinct never-appeared fallback at 10m (preserved across restart), not 60m ceiling.
  const hAbsentHost = hostEnv.commit("absent-host.txt", "3\n");
  const admAbsentHost = { collectionId: `preflight-collect:${hAbsentHost}:1`, request: hostEnv.makeRequest(hAbsentHost) };
  for (const offsetSec of [0, 300, 599]) {
    await assert.rejects(
      () => waitCiBeforeCollection(hostEnv.options, hostEnv.entry, admAbsentHost, hostEnv.pins, {
        now: () => t0 + offsetSec * 1000,
        readPrHead: () => hAbsentHost,
        readChecks: () => [],
        checkGitRemote: () => {},
      }),
      RoundWaiting,
    );
  }
  const absentHostRes = await waitCiBeforeCollection(hostEnv.options, hostEnv.entry, admAbsentHost, hostEnv.pins, {
    now: () => t0 + 600_000,
    readPrHead: () => hAbsentHost,
    readChecks: () => [],
    checkGitRemote: () => {},
  });
  assert.equal(absentHostRes.action, "host-fallback");
  assert.match(absentHostRes.reason, /never appeared.*after 600s/);

  // 3b. Checks never appeared (hostVerification=false) -> distinct never-appeared refusal at 10m.
  const hAbsentWorker = workerEnv.commit("absent-worker.txt", "4\n");
  const admAbsentWorker = { collectionId: `preflight-collect:${hAbsentWorker}:1`, request: workerEnv.makeRequest(hAbsentWorker) };
  await assert.rejects(
    () => waitCiBeforeCollection(workerEnv.options, workerEnv.entry, admAbsentWorker, workerEnv.pins, {
      now: () => t0,
      readPrHead: () => hAbsentWorker,
      readChecks: () => [],
      checkGitRemote: () => {},
    }),
    RoundWaiting,
  );
  const absentWorkerRes = await waitCiBeforeCollection(workerEnv.options, workerEnv.entry, admAbsentWorker, workerEnv.pins, {
    now: () => t0 + 600_000,
    readPrHead: () => hAbsentWorker,
    readChecks: () => [],
    checkGitRemote: () => {},
  });
  assert.equal(absentWorkerRes.action, "refuse");
  assert.match(absentWorkerRes.reason, /never appeared.*after 600s/);

  // 3c. No open PR found -> distinct never-appeared outcome at 10m instead of waiting 60m.
  const hNoPr = hostEnv.commit("no-pr.txt", "5\n");
  const admNoPr = { collectionId: `preflight-collect:${hNoPr}:1`, request: hostEnv.makeRequest(hNoPr) };
  await assert.rejects(
    () => waitCiBeforeCollection(hostEnv.options, hostEnv.entry, admNoPr, hostEnv.pins, {
      now: () => t0,
      readPrHead: () => null,
      readChecks: () => [],
      checkGitRemote: () => {},
    }),
    RoundWaiting,
  );
  const noPrRes = await waitCiBeforeCollection(hostEnv.options, hostEnv.entry, admNoPr, hostEnv.pins, {
    now: () => t0 + 600_000,
    readPrHead: () => null,
    readChecks: () => [],
    checkGitRemote: () => {},
  });
  assert.equal(noPrRes.action, "host-fallback");
  assert.match(noPrRes.reason, /no open PR found.*never appeared after 600s/);

  // 4. 60-minute safety ceiling triggers cleanly while check stays in_progress (and is not extended across polls/restarts).
  const hCeiling = hostEnv.commit("ceiling.txt", "6\n");
  const admCeiling = { collectionId: `preflight-collect:${hCeiling}:1`, request: hostEnv.makeRequest(hCeiling) };
  for (const offsetSec of [0, 1500, 3599]) {
    await assert.rejects(
      () => waitCiBeforeCollection(hostEnv.options, hostEnv.entry, admCeiling, hostEnv.pins, {
        now: () => t0 + offsetSec * 1000,
        readPrHead: () => hCeiling,
        readChecks: () => [makeRun({ id: 1003, name: "validate", head: hCeiling, status: "in_progress", conclusion: null })],
        checkGitRemote: () => {},
      }),
      RoundWaiting,
    );
  }
  const ceilingRes = await waitCiBeforeCollection(hostEnv.options, hostEnv.entry, admCeiling, hostEnv.pins, {
    now: () => t0 + 3600_000,
    readPrHead: () => hCeiling,
    readChecks: () => [makeRun({ id: 1003, name: "validate", head: hCeiling, status: "in_progress", conclusion: null })],
    checkGitRemote: () => {},
  });
  assert.equal(ceilingRes.action, "host-fallback");
  assert.match(ceilingRes.reason, /still pending at 3600s ceiling/);

  const hostLog = hostEnv.readLog();
  assert.match(hostLog, new RegExp(`ci wait end ${hLong} success`));
  assert.match(hostLog, new RegExp(`ci wait end ${hRed} red-failure`));
  assert.match(hostLog, new RegExp(`ci wait end ${hAbsentHost} fallback-host-never-appeared`));
  assert.match(hostLog, new RegExp(`ci wait end ${hNoPr} fallback-host-never-appeared`));
  assert.match(hostLog, new RegExp(`ci wait end ${hCeiling} fallback-host-deadline`));
  assert.match(workerEnv.readLog(), new RegExp(`ci wait end ${hAbsentWorker} fallback-worker-never-appeared`));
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
  assert.equal(isMonoCiReview(env.pins), true);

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

  // 4. Red CI (failure, cancelled, skipped) is NEVER counted green and FAILS FAST by aborting
  // the parallel review without waiting for review to finish.
  for (const [idx, conclusion] of ["failure", "cancelled", "skipped"].entries()) {
    const redEnv = makeMonoParallelEnv(t, { issue: `MONO-${1080 + idx}` });
    const hRed = redEnv.commit(`red-${idx}.txt`, `${conclusion}\n`);
    const reqRed = redEnv.makeRequest(hRed, { n: 1 });
    const admRed = admitRound(redEnv.root, `MONO-${1080 + idx}`, 1, reqRed);
    let reviewAborted = false;
    let reviewFinishedNormally = false;
    const tStart = Date.now();
    await assert.rejects(
      () => verifyPreflight({ ...reqRed, collect: true }, null, false, {
        runHostVerification: forbidHost,
        readPrHead: () => hRed,
        readCiChecks: () => [makeActionsRun({ id: 2000 + idx, head: hRed, conclusion })],
        runReviewRound: async (_input, { signal }) => new Promise(resolve => {
          signal?.addEventListener("abort", () => { reviewAborted = true; }, { once: true });
          const timer = setTimeout(() => { reviewFinishedNormally = true; resolve(cleanReviewRecord); }, 30_000);
          timer.unref?.();
        }),
      }),
      new RegExp(`CI check validate on ${hRed} concluded ${conclusion}`),
    );
    const elapsedMs = Date.now() - tStart;
    recordResult(redEnv.root, `MONO-${1080 + idx}`, 1, admRed, { status: "done" });
    assert.equal(reviewAborted, true, `${conclusion} must abort parallel review immediately`);
    assert.equal(reviewFinishedNormally, false, `${conclusion} must fail fast without waiting for review`);
    assert.ok(elapsedMs < 5_000, `expected fail-fast refusal, took ${elapsedMs}ms`);
    const redReceipt = JSON.parse(fs.readFileSync(path.join(redEnv.evidenceRoot, `${hRed}.json`), "utf8")).receipt;
    assert.equal(redReceipt.review.outcome, "refused", `${conclusion} must refuse`);
    assert.equal(redReceipt.review.spent, false, `${conclusion} must spend no round`);
    assert.equal(redReceipt.verification.host, undefined);
    assert.equal(readCiVerified(hRed, "validate", redEnv.binding), null);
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
  assert.equal(pollCount, 4);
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

import { fixturePack, registerFixtureCatalog } from "./test-fixtures/decision-home.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test, { atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { digest, REVIEW_PRODUCER } from "./runtime.mjs";
import { effectivePins, sha256File } from "./orchestrator/command-state.mjs";
import {
  admitRound,
  hostRunMarker,
  hostRunsInProgress,
  inFlight,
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
  validatePreflight,
  verifyPreflight,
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

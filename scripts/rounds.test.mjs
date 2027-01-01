import './test-fixtures/orphan-guard.mjs';
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { COUNTERCHECK_ROUND_LIMIT, nextRound, showRound } from "./orchestrator/rounds.mjs";
import { execFileSync } from "node:child_process";
import { digest, packLayout, resolveModelRoutes, REVIEW_PRODUCER } from "./runtime.mjs";
import { sha256File } from "./orchestrator/command-state.mjs";
import { fixturePack, registerFixtureCatalog } from "./test-fixtures/decision-home.mjs";
import { workerTiming } from "./timing.mjs";
import { reviewContext, reviewHistory, runHostVerification, verifyPreflight } from "./gate.mjs";
import { evidenceSnapshot, evidenceTouched, issueSpentRounds, settleHostRun, spentRounds } from "./review-rounds.mjs";
import { fixtureGitEnv } from "./fixtures/workbench.mjs";
import { ideaAttemptFixture } from "./fixtures/idea-dispatch.mjs";
import { atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { usableHostVerificationSandbox } from "./test-fixtures/host-verification-sandbox.mjs";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptsDir, "..");
const roundsCli = path.join(scriptsDir, "orchestrator", "rounds.mjs");

function runCli(...args) {
  return spawnSync(process.execPath, [roundsCli, ...args], { encoding: "utf8" });
}

test("MONO-851: two rounds per subject pass, third refuses, and a new text version does not reset the count", (t) => {
  assert.equal(COUNTERCHECK_ROUND_LIMIT, 2);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-rounds-cli-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const subject = "ee19e179-2e8d-4ab1-90c5-0975862f10f7:package";

  const before = runCli("show", "--root", root, "--subject", subject);
  assert.equal(before.status, 0, before.stderr);
  assert.deepEqual(JSON.parse(before.stdout), { subject, used: 0, limit: 2, remaining: 2, rounds: [] });

  const r1 = runCli("next", "--root", root, "--subject", subject, "--version", "sha256:v1");
  assert.equal(r1.status, 0, r1.stderr);
  assert.deepEqual(JSON.parse(r1.stdout), { ok: true, subject, round: 1, limit: 2, remaining: 1, version: "sha256:v1" });

  // A new text version on round 2 advances to 2 rather than resetting to 1.
  const r2 = runCli("next", "--root", root, "--subject", subject, "--version", "sha256:v2-rewritten");
  assert.equal(r2.status, 0, r2.stderr);
  assert.deepEqual(JSON.parse(r2.stdout), { ok: true, subject, round: 2, limit: 2, remaining: 0, version: "sha256:v2-rewritten" });

  // Round 3 refuses even with a brand-new text version and leaves stored count at 2.
  const r3 = runCli("next", "--root", root, "--subject", subject, "--version", "sha256:v3-fresh-draft");
  assert.equal(r3.status, 1);
  assert.equal(r3.stdout, "");
  assert.match(r3.stderr, /refused:.*already used 2 of 2 rounds/);
  assert.match(r3.stderr, /new text version does not reset/);
  assert.match(r3.stderr, /stage lead decides/);

  const after = showRound(root, subject);
  assert.equal(after.used, 2);
  assert.equal(after.remaining, 0);
  assert.deepEqual(after.rounds.map(item => [item.round, item.version]), [[1, "sha256:v1"], [2, "sha256:v2-rewritten"]]);
});

test("MONO-851: different subjects are counted separately and 04-06.12.2026 4-5 round cases stop at round 3", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-rounds-subjects-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectA = "ee19e179-2e8d-4ab1-90c5-0975862f10f7";
  const projectB = "11111111-2222-4333-8444-555555555555";
  const prdA = `${projectA}:prd`;
  const pkgA = `${projectA}:package`;
  const prdB = `${projectB}:prd`;

  // Simulate the 04-06.12.2026 incident where PRD and package approvals attempted 4-5 rounds.
  for (const [subject, versions] of [
    [prdA, ["2026-12-04T10:00:00Z", "2026-12-04T12:00:00Z", "2026-12-05T09:00:00Z", "2026-12-05T15:00:00Z"]],
    [pkgA, ["v1", "v2", "v3", "v4", "v5"]],
  ]) {
    assert.equal(nextRound(root, subject, { version: versions[0] }).round, 1);
    assert.equal(nextRound(root, subject, { version: versions[1] }).round, 2);
    for (const version of versions.slice(2)) {
      assert.throws(() => nextRound(root, subject, { version }), /refused:.*already used 2 of 2 rounds/);
    }
    assert.equal(showRound(root, subject).used, 2);
  }

  // Another project's PRD still starts cleanly at round 1.
  assert.equal(nextRound(root, prdB, { version: "v1" }).round, 1);
  assert.equal(showRound(root, prdB).remaining, 1);
});

test("MONO-851: CLI validates required arguments and rejects relative roots or unknown flags", () => {
  assert.equal(runCli("--help").status, 0);
  assert.equal(runCli("next", "--root", "relative/dir", "--subject", "p:prd").status, 1);
  assert.equal(runCli("next", "--root", "/tmp", "--subject", "   ").status, 1);
  assert.equal(runCli("next", "--root", "/tmp", "--subject", "p:prd", "--limit", "5").status, 1);
  assert.equal(runCli("unknown").status, 1);
});

test("MONO-851: no three-round cross-check or package-review rules remain in pack docs", () => {
  const files = [
    "skills/handoff/references/review.md",
    "skills/review/SKILL.md",
    "references/readiness-gates.md",
    "skills/review/references/review-rubric.md",
    "references/second-voice.md",
    "skills/orchestrator/references/stages.md",
    "HANDBOOK.md",
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    assert.doesNotMatch(content, /до трёх\s+кругов|раунд,\s*до трёх|up to three rounds|capped at 3|--round-limit 3/iu, `${rel} still contains a three-round countercheck/package limit`);
  }
});

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function deliveryFixture(t, { risk = "risky" } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-void-round-")));
  const catalog = registerFixtureCatalog(scratch);
  t.after(() => { catalog.unregister(); fs.rmSync(scratch, { recursive: true, force: true }); });
  const root = path.join(scratch, "root"), repo = path.join(scratch, "repo");
  const origin = path.join(scratch, "origin.git"), evidence = path.join(scratch, "evidence");
  const issue = "MONO-1263", config = path.join(repo, ".agents/mono-workflow.config.json");
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const env = {
    ...clean, ...fixtureGitEnv, MONO_HOST: "cli",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  for (const dir of [repo, path.join(root, "reports"), path.join(evidence, "history")]) fs.mkdirSync(dir, { recursive: true });
  const policy = JSON.parse(fs.readFileSync(path.join(repoRoot, ".agents/mono.config.json"), "utf8"));
  policy.orchestration.transport = "codex-cli";
  policy.orchestration.delivery = { hostVerification: false };
  policy.models = { ...policy.models, roles: { ...policy.models?.roles, "worker-default": { engine: "codex" }, "worker-complex": { engine: "codex" } } };
  policy.ideaGate = { since: "2026-10-17" };
  policy.orchestration.dispatch = {
    product: "void-round-fixture", evidenceRoot: evidence, openDecisions: 0,
    lifecycle_moves: [], verification: { command: "node", args: ["scripts/verify.mjs"] },
  };
  atomicJson(config, policy);
  writeFile(path.join(repo, ".gitignore"), ".worktrees/\n.orchestrator/\n");
  git(repo, "init", "-b", "main"); git(repo, "add", "."); git(repo, "commit", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "init", "--bare", origin); git(repo, "remote", "add", "origin", origin); git(repo, "push", "origin", "main");
  const wt = path.join(repo, ".worktrees", issue);
  git(repo, "worktree", "add", "-b", `fixture/${issue}`, wt, "origin/main");
  const issueBody = `# Void round fixture\n# Что сделать\nFix false round.\n# Готовность агента\nAFK\n# Как проверить\nTests pass.\n# Ключевые контракты\nKeep round cap.\nРиск: ${risk}\n`;
  let nextAttempt = 0;
  const pack = fixturePack();
  const installed = packLayout(pack).identity();
  const seedAttempt = () => {
    const attempt = ++nextAttempt;
    const dir = path.join(root, "dispatch", `${issue}-a${attempt}`);
    const snapDir = path.join(dir, "snapshot");
    const issueFile = path.join(snapDir, `issue-${issue}.md`);
    writeFile(issueFile, issueBody);
    const idea = ideaAttemptFixture(dir, issue);
    const pinsFile = path.join(dir, "pins.json");
    const pinsData = {
      product: "void-round-fixture", root, worktree: wt, branch: `fixture/${issue}`, base, baseRef: "origin/main", evidenceRoot: evidence, contractFile: issueFile,
      risk, critical: null, verification: { command: "node", args: ["scripts/verify.mjs"] },
      hostVerification: false, packRoot: pack, skillsRoot: pack, idea,
      modelRoutes: resolveModelRoutes(wt, base, "worker-default", { packRoot: pack, workerTransport: "codex-cli" }),
      workerWritableRoots: [wt, path.join(root, "reports")],
    };
    atomicJson(pinsFile, pinsData);
    const binding = { file: pinsFile, digest: sha256File(pinsFile) };
    atomicJson(path.join(root, "workers.json"), {
      [issue]: {
        issue, attempt, stage: "mono-deliver", worktree: wt, branch: `fixture/${issue}`,
        packRoot: pack, skillsRoot: pack, ...installed,
        workerWritableRoots: pinsData.workerWritableRoots, pins: binding, pinsVersion: 0,
      },
    });
    return { attempt, pins: binding, pinsData };
  };
  const sealSpent = (pins, { head, round, runId, recordedAt, findings = [] }) => {
    const receipt = {
      producer: REVIEW_PRODUCER, pins, head, base, risk, critical: null,
      collectionId: `preflight-collect:${head}:${round}`, runId, recordedAt,
      review: {
        spent: true, round, outcome: "not-converged", contractDigest: digest(issueBody),
        record: { schemaVersion: 1, base, contractDigest: digest(issueBody), rounds: [{ number: round, head, base, reviewedFiles: ["work.txt"] }], findings, failures: [] },
      },
    };
    atomicJson(path.join(evidence, "history", `${runId}.json`), { receipt });
    return receipt;
  };
  return { root, repo, wt, evidence, issue, base, git, seedAttempt, sealSpent };
}

test("MONO-1263: workerTiming and reviewHistory report real spent rounds and exclude voided rounds", () => {
  const start = "2026-12-26T10:00:00.000Z", now = Date.parse(start);
  assert.match(workerTiming({ start, counted: 1, cap: 3, round: 1, spent: 0, limit: 2 }, now), /попытка 1 из 3, круг 1 из 2/u);
  assert.match(workerTiming({ start, counted: 2, cap: 3, round: 2, spent: 1, limit: 2 }, now), /круг 2 из 2 \(потрачено 1\)/u);
  assert.match(workerTiming({ start, counted: 2, cap: 3, round: 3, spent: 2, limit: 2 }, now), /круг 3 \(повторная проверка, потрачено 2 из 2\)/u);
  assert.match(workerTiming({ start, counted: 3, cap: 3, round: 4, spent: 3, limit: 2 }, now), /круги ревью исчерпаны \(потрачено 3 из 2 \+ 1\)/u);
  const pins = { file: "/tmp/root/dispatch/MONO-1263-a1/pins.json" }, head = "a".repeat(40), base = "b".repeat(40);
  const r1 = { producer: REVIEW_PRODUCER, pins, head, base, runId: "r-1", recordedAt: start, review: { spent: true, round: 1, outcome: "not-converged", contractDigest: "c" } };
  const r2 = { ...r1, runId: "r-2", recordedAt: "2026-12-26T10:05:00.000Z" };
  assert.equal(reviewHistory([r1, r2], { pins, head, base, contractDigest: "c", voided: [{ runId: "r-1", round: 1 }] }).spent, 1);
});

test("MONO-1263: rounds.mjs void frees a false Mono-bug round across attempts", async (t) => {
  const f = deliveryFixture(t, { risk: "risky" });
  const a1 = f.seedAttempt();

  const wt = f.wt, heads = [];
  for (let i = 1; i <= 3; i++) {
    writeFile(path.join(wt, "work.txt"), `v${i}\n`);
    f.git(wt, "add", "work.txt"); f.git(wt, "commit", "-m", `round ${i}`);
    const sha = f.git(wt, "rev-parse", "HEAD");
    heads.push(sha);
    f.sealSpent(a1.pins, {
      head: sha, round: i, runId: `11111111-1111-4111-8111-11111111111${i}`,
      recordedAt: `2026-12-26T11:00:0${i}Z`,
      findings: [{ key: `f-${i}`, status: "unresolved", title: i === 3 ? "false missing PNG" : `real ${i}` }],
    });
  }
  const a2 = f.seedAttempt();
  const a2Pins = a2.pinsData;
  const preflightReq = {
    ...a2Pins, head: heads[2], collectionId: `preflight-collect:${heads[2]}:1`,
    pins: a2.pins, workerVerification: { head: heads[2], exitCode: 0 }, collect: false,
  };
  // Before voiding: attempt 2 is blocked by closedRefusal (MONO-996 cross-attempt cap preserved).
  await assert.rejects(verifyPreflight(preflightReq, null, true), /review round limit reached \(2 strict rounds \+ 1 recheck\)/);
  assert.equal(spentRounds(f.evidence, a1.pins.file), 3);

  // Void round 3 of attempt 1 with reason and evidence link.
  const voidArgs = ["void", "--root", f.root, "--issue", f.issue, "--attempt", "1", "--round", "3",
    "--reason", "Ложное замечание «нет PNG» из-за бага Mono до 0.92.0", "--evidence", "https://linear.app/darkdepot/issue/MONO-1263"];
  const voidRes = runCli(...voidArgs);
  assert.equal(voidRes.status, 0, voidRes.stderr + voidRes.stdout);
  const voided = JSON.parse(voidRes.stdout);
  assert.equal(voided.ok, true);
  assert.equal(voided.entry.runId, "11111111-1111-4111-8111-111111111113");
  assert.equal(JSON.parse(runCli(...voidArgs).stdout).alreadyVoided, true);

  // Voided round disappears in attempt 1 and attempt 2, real rounds 1 and 2 stay counted.
  assert.equal(spentRounds(f.evidence, a1.pins.file), 2);
  assert.equal(reviewContext({ worktree: wt, baseRef: "origin/main", evidenceRoot: f.evidence, pins: a1.pins, risk: "risky", critical: null }, a2Pins).history.reuse, null);
  const a2Ctx = reviewContext({ worktree: wt, baseRef: "origin/main", evidenceRoot: f.evidence, pins: a2.pins, risk: "risky", critical: null }, a2Pins);
  assert.equal(a2Ctx.history.spent, 2);
  assert.equal(a2Ctx.history.record.carried.head, heads[1], "carried record skips voided round 3");
  assert.ok((await verifyPreflight(preflightReq, null, true)).publishRequest);

  // Attempt 3 sees 2 spent rounds across earlier attempts (recheck round 3 left).
  const a3 = f.seedAttempt();
  assert.equal(issueSpentRounds({ evidenceRoot: f.evidence, pinsFile: a3.pins.file, worktree: wt, branch: `fixture/${f.issue}`, base: f.base, risk: "risky", critical: null }), 2);

  // Host verification evidenceSnapshot protects voided-rounds.json against tampering.
  const snap = evidenceSnapshot(f.evidence, a2.pins.file);
  fs.writeFileSync(path.join(f.root, "dispatch", `${f.issue}-a1`, "voided-rounds.json"), "[]\n");
  assert.match(evidenceTouched(snap, f.evidence, a2.pins.file), /voided-rounds\.json/);

  // A new round recorded after voiding with the same round number (new runId) still counts.
  f.sealSpent(a1.pins, { head: heads[2], round: 3, runId: "22222222-2222-4222-8222-222222222223", recordedAt: "2026-12-26T12:00:00Z" });
  assert.equal(spentRounds(f.evidence, a1.pins.file), 3);

  // CLI rejects bad arguments and unknown round numbers.
  assert.equal(runCli("void", "--root", f.root, "--issue", f.issue, "--attempt", "1", "--round", "9", "--reason", "bug", "--evidence", "https://example.com/1").status, 1);
  assert.equal(runCli("void", "--root", f.root, "--issue", f.issue, "--attempt", "1", "--round", "1", "--reason", "bug", "--evidence", "not-a-url").status, 1);
  assert.equal(runCli("void", "--root", f.root, "--issue", f.issue, "--attempt", "1", "--round", "1", "--reason", "   ", "--evidence", "https://example.com/1").status, 1);
});

test("MONO-1285: repeat round on the same commit keeps the voided round's verification log intact", async (t) => {
  const f = deliveryFixture(t, { risk: "risky" });
  // macOS refuses a sandbox inside a sandbox, and the full suite on a Mac host already runs in one.
  if (!usableHostVerificationSandbox(t, f.repo, fs.mkdtempSync(path.join(f.root, "probe-")))) return;
  const prevCache = process.env.MONO_SANDBOX_PROBE_CACHE;
  process.env.MONO_SANDBOX_PROBE_CACHE = path.join(f.root, "sandbox-probe.json");
  t.after(() => {
    if (prevCache === undefined) delete process.env.MONO_SANDBOX_PROBE_CACHE;
    else process.env.MONO_SANDBOX_PROBE_CACHE = prevCache;
  });

  const a1 = f.seedAttempt();
  const wt = f.wt;
  writeFile(path.join(wt, "work.txt"), "same-head\n");
  f.git(wt, "add", "work.txt");
  f.git(wt, "commit", "-m", "round 1 commit");
  const head = f.git(wt, "rev-parse", "HEAD");
  const collectionId = `preflight-collect:${head}:1`;

  const r1 = await runHostVerification(
    { command: process.execPath, args: ["-e", "console.log('VOIDED_ROUND_EVIDENCE')"], noSlot: true },
    wt, head, f.evidence, collectionId, a1.pins.file,
  );
  settleHostRun(f.evidence, collectionId, a1.pins.file);
  assert.equal(r1.exitCode, 0, fs.readFileSync(r1.log, "utf8"));
  f.sealSpent(a1.pins, {
    head, round: 1, runId: "11111111-1111-4111-8111-111111111111",
    recordedAt: "2026-12-26T11:00:01Z",
    findings: [{ key: "f-1", status: "unresolved", title: "Mono bug" }],
  });

  const voidRes = runCli("void", "--root", f.root, "--issue", f.issue, "--attempt", "1", "--round", "1",
    "--reason", "Сбой самого Mono", "--evidence", "https://linear.app/darkdepot/issue/MONO-1285");
  assert.equal(voidRes.status, 0, voidRes.stderr + voidRes.stdout);

  // Repeat round on the exact same commit and collectionId in a new attempt.
  const a2 = f.seedAttempt();
  const r2 = await runHostVerification(
    { command: process.execPath, args: ["-e", "console.log('REPEAT_ROUND_OUTPUT')"], noSlot: true },
    wt, head, f.evidence, collectionId, a2.pins.file,
  );
  settleHostRun(f.evidence, collectionId, a2.pins.file);
  assert.equal(r2.exitCode, 0, fs.readFileSync(r2.log, "utf8"));

  assert.notEqual(r2.log, r1.log, "repeat round must not reuse the voided round's log path");
  const voidedLog = fs.readFileSync(r1.log, "utf8");
  assert.match(voidedLog, /VOIDED_ROUND_EVIDENCE/);
  assert.doesNotMatch(voidedLog, /REPEAT_ROUND_OUTPUT/);
  assert.match(fs.readFileSync(r2.log, "utf8"), /REPEAT_ROUND_OUTPUT/);
});

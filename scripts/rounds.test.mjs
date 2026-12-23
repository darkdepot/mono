import './test-fixtures/orphan-guard.mjs';
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { COUNTERCHECK_ROUND_LIMIT, nextRound, showRound } from "./orchestrator/rounds.mjs";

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

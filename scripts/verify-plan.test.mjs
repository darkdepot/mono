import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadCatalog } from "./skills-catalog.mjs";
import { fileURLToPath } from "node:url";
import { decide, nextPoll, partNames } from "./ci-wait-parts.mjs";
import { directToolPath, localJobs, localFileConcurrency, stepCommandArgs } from "./verify.mjs";

const verify = fileURLToPath(new URL("./verify.mjs", import.meta.url));
const SHA = "0123456789abcdef0123456789abcdef01234567";

// Fixture executables stand in for the suites: `node` passes unless its
// arguments name the failing check, `git rev-parse HEAD` answers a fixed SHA.
function fixture(t, { failing = null, sha = SHA } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-verify-plan-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const bin = path.join(scratch, "bin");
  fs.mkdirSync(bin);
  // Each test file of a sharded check reports five tests and keeps its share.
  const shardReport = `if [ -n "$MONO_TEST_SHARD_REPORT" ]; then
k=\${MONO_TEST_SHARD%/*}; n=\${MONO_TEST_SHARD#*/}; total=\${FIXTURE_SHARD_TOTAL:-5}; kept=0; i=0
while [ $i -lt $total ]; do if [ $((i % n)) -eq $((k - 1)) ]; then kept=$((kept + 1)); fi; i=$((i + 1)); done
mkdir -p "$MONO_TEST_SHARD_REPORT"
for file in "$@"; do case "$file" in *.mjs)
printf '{"file":"%s","shard":"%s","total":%d,"kept":%d}' "$file" "$MONO_TEST_SHARD" "$total" "$kept" > "$MONO_TEST_SHARD_REPORT/$(basename "$file").$$.json";;
esac; done
fi
`;
  fs.writeFileSync(path.join(bin, "node"), `#!/bin/sh\n${failing ? `case "$*" in *${failing}*) echo "fixture failure" >&2; exit 1;; esac\n` : ""}${shardReport}exit 0\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ "$1" = rev-parse ]; then echo ${sha}; fi\nexit 0\n`, { mode: 0o700 });
  const monoStub = path.join(bin, "mono-stub");
  fs.writeFileSync(monoStub, `#!/bin/sh\n${failing ? `case "$*" in *${failing}*) echo "fixture failure" >&2; exit 1;; esac\n` : ""}exit 0\n`, { mode: 0o700 });
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TMPDIR: scratch, MONO_VERIFY_JOBS: "2", MONO_BIN: monoStub };
  delete env.GITHUB_BASE_REF;
  delete env.CI;
  const run = (...args) => spawnSync(process.execPath, [verify, ...args], { cwd: scratch, env, encoding: "utf8" });
  return { scratch, env, run };
}

const listPlan = (run, machines) => JSON.parse(run("--list", "--machines", String(machines)).stdout);

test("MONO-1079: verify, skills-suite, and skills-run do not refuse execution by host origin", t => {
  const { scratch, env } = fixture(t);
  const cwd = path.join(scratch, ".linear/local-coding-worker/worktrees/test");
  fs.mkdirSync(cwd, { recursive: true });
  const wbEnv = { ...env, HOME: scratch, MONO_HOST: "workbench", ANTIGRAVITY_CONVERSATION_ID: "conv-1" };
  const run = (...args) => spawnSync(process.execPath, args, { env: wbEnv, cwd, encoding: "utf8" });
  const selectionFile = path.join(scratch, "selection.json"), request = path.join(scratch, "request.json");
  const suite = fileURLToPath(new URL("./skills-suite.mjs", import.meta.url));
  const skillsRun = fileURLToPath(new URL("./skills-run.mjs", import.meta.url));
  const { indexFile, digest } = loadCatalog(fileURLToPath(new URL("../evals/scenarios/index.json", import.meta.url)));
  const outputDir = path.join(scratch, "results");
  fs.writeFileSync(selectionFile, JSON.stringify({
    hosts: ["claude"], units: [], expectedItems: [], indexFile, catalogDigest: digest, head: SHA,
  }));
  fs.writeFileSync(request, JSON.stringify({ selectionFile, indexFile, outputDir, cwd, packRoot: scratch, runId: "origin" }));
  fs.writeFileSync(path.join(scratch, "bin/git"), `#!/bin/sh
case "$*" in
  *--show-toplevel) echo "$2";;
  *HEAD) echo ${SHA};;
esac
`);
  fs.writeFileSync(path.join(scratch, "VERSION"), "0.75.6\n");
  assert.equal(run(verify).status, 0);
  assert.equal(run(suite, request).status, 0);
  const reqFile = path.join(scratch, "single-request.json");
  fs.writeFileSync(reqFile, JSON.stringify({ host: "claude", cwd, packRoot: scratch, outputDir: path.join(scratch, "run-out") }));
  const claudeRes = run(skillsRun, reqFile);
  assert.equal(claudeRes.status, 2);
  assert.doesNotMatch(claudeRes.stderr, /Workbench|источник.*Linear/);
  assert.match(JSON.parse(claudeRes.stdout).reason, /scenario prompt/);
});

test("the plan puts every check on exactly one machine and is stable", (t) => {
  const { run } = fixture(t);
  const whole = listPlan(run, 1);
  assert.ok(whole.units.length > 20, "the plan lists the checks");
  const splits = new Map([3, 4, 6, 12, 16, 20, 24, 40].map((machines) => [machines, listPlan(run, machines)]));
  for (const [machines, split] of splits) {
    assert.deepEqual(split.units.map((unit) => unit.id).sort(), whole.units.map((unit) => unit.id).sort());
    assert.ok(split.units.every((unit) => Number.isInteger(unit.machine) && unit.machine >= 1 && unit.machine <= machines));
  }
  assert.equal(listPlan(run, 6).digest, splits.get(6).digest, "same code and count give the same plan");
  assert.notEqual(splits.get(3).digest, splits.get(4).digest);
  const ci = splits.get(24);
  const claude = ci.units.filter(unit => unit.step === "claude-worker");
  assert.deepEqual(claude.map(unit => unit.shard).sort(), ["1/4", "2/4", "3/4", "4/4"]);
  assert.ok(claude.every(unit => unit.files === 2));
  assert.ok(ci.units.every(unit => Number.isFinite(unit.weight) && unit.weight > 0));
  const busy = ["orchestrator-commands-5", "delivery-runtime-2", "delivery-runtime-1", "pack-install-23", "pack-install-24", "pack-install-1", "pack-install-6", "pack-install-4"];
  for (const machines of [12, 16, 20, 24]) {
    const split = splits.get(machines);
    const heavy = split.units.filter(unit => busy.includes(unit.id));
    assert.equal(new Set(heavy.map(unit => unit.machine)).size, busy.length);
    assert.equal(split.parallelism.filter(value => value === 3).length, machines - busy.length);
    for (const unit of heavy) {
      assert.equal(split.parallelism[unit.machine - 1], 2);
      const [first, second] = split.units.filter(other => other.machine === unit.machine);
      assert.equal(first.id, unit.id);
      assert.doesNotMatch(second.id, /^(?:delivery-runtime|code-review|skills|idea-gates)-\d+$/);
    }
  }
  for (const [step, count, files] of [["agent-launch", 4, 2], ["orchestrator-commands", 10, 1], ["delivery-runtime", 8, 21], ["code-review", 7, 9],
    ["skills", 5, 11], ["idea-gates", 3, 8], ["watcher-launch", 5, 5], ["pack-install", 25, 1], ["sim-seats", 3, 1], ["qa-gpt-launch", 4, 1],
    ["validate-workflow", 3, 1], ["fast-review-auto-merge", 2, 1]]) {
    const group = ci.units.filter(unit => unit.step === step);
    assert.deepEqual(group.map(unit => unit.shard).sort(), Array.from({ length: count }, (_, index) => `${index + 1}/${count}`).sort());
    assert.ok(group.every(unit => unit.files === files));
  }
  for (const id of ["code-review-real", "skills-continuation", "model-routes", "orphan-guard", "decision-storage", "validate-plugin"]) {
    assert.ok(ci.units.some((unit) => unit.id === id), `expected ${id} in plan`);
  }
  assert.equal(ci.units.some((unit) => unit.id === "other-tests"), false, "every repo script test is assigned explicitly or to workbench");
  const six = splits.get(6);
  const heaviest = [...six.units].sort((left, right) => right.weight - left.weight).slice(0, 3);
  assert.equal(new Set(heaviest.map((unit) => unit.machine)).size, 3, "the three heaviest checks go to different machines");
});

test("parts run their own checks and the collection passes only with every part green on one commit", (t) => {
  const { scratch, run } = fixture(t);
  const machines = 3;
  const reports = path.join(scratch, "reports");
  for (let machine = 1; machine <= machines; machine += 1) {
    const result = run("--machine", `${machine}/${machines}`, "--report", path.join(reports, `part-${machine}.json`));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`Verification passed \\(\\d+ checks, machine ${machine}/${machines}\\)\\.`));
  }
  const plan = listPlan(run, machines);
  const ran = [1, 2, 3].flatMap((machine) => JSON.parse(fs.readFileSync(path.join(reports, `part-${machine}.json`), "utf8")).units.map((unit) => unit.id));
  assert.deepEqual(ran.sort(), plan.units.map((unit) => unit.id).sort(), "parts together run every check once");
  const collected = run("--collect", reports, "--machines", String(machines));
  assert.equal(collected.status, 0, collected.stdout);
  assert.match(collected.stdout, new RegExp(`Verification passed \\(${plan.units.length} checks on 3 machines, commit ${SHA}\\)\\.`));
});

test("a red, missing, duplicated, foreign or re-planned part fails the collection", (t) => {
  const { scratch, run } = fixture(t);
  const machines = 3;
  const good = path.join(scratch, "good");
  for (let machine = 1; machine <= machines; machine += 1) run("--machine", `${machine}/${machines}`, "--report", path.join(good, `part-${machine}.json`));
  const variant = (name, edit) => {
    const dir = path.join(scratch, name);
    fs.cpSync(good, dir, { recursive: true });
    edit(dir);
    return run("--collect", dir, "--machines", String(machines));
  };
  const rewrite = (dir, machine, change) => {
    const file = path.join(dir, `part-${machine}.json`);
    fs.writeFileSync(file, JSON.stringify(change(JSON.parse(fs.readFileSync(file, "utf8")))));
  };
  // Edits the shard report of the first deploy shard wherever it ran.
  const editShard = (dir, change) => {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      const report = JSON.parse(fs.readFileSync(file, "utf8"));
      const unit = report.units.find((candidate) => candidate.id === "deploy-1");
      if (!unit) continue;
      const shards = unit.shards.map(change).filter(Boolean);
      unit.shards = shards;
      fs.writeFileSync(file, JSON.stringify(report));
    }
  };
  const cases = {
    red: [(dir) => rewrite(dir, 2, (report) => ({ ...report, units: report.units.map((unit, index) => index ? unit : { ...unit, ok: false }) })), /: failed/],
    missing: [(dir) => fs.rmSync(path.join(dir, "part-3.json")), /machine 3\/3: report missing/],
    "dropped check": [(dir) => rewrite(dir, 1, (report) => ({ ...report, units: report.units.slice(1) })), /no result/],
    duplicated: [(dir) => rewrite(dir, 1, (report) => ({ ...report, units: [...report.units, JSON.parse(fs.readFileSync(path.join(dir, "part-2.json"), "utf8")).units[0]] })), /also reported by/],
    "foreign commit": [(dir) => rewrite(dir, 2, (report) => ({ ...report, sha: "f".repeat(40) })), /is not 0123/],
    "other plan": [(dir) => rewrite(dir, 3, (report) => ({ ...report, digest: "0".repeat(64) })), /plan differs/],
    "machine twice": [(dir) => fs.writeFileSync(path.join(dir, "part-x.json"), fs.readFileSync(path.join(dir, "part-1.json"))), /reported twice/],
    "unknown check": [(dir) => rewrite(dir, 1, (report) => ({ ...report, units: [...report.units, { id: "invented", ok: true, ms: 1 }] })), /invented: not in the plan/],
    garbage: [(dir) => fs.writeFileSync(path.join(dir, "part-2.json"), "{"), /unreadable report/],
    "shard kept too little": [(dir) => editShard(dir, (report) => ({ ...report, kept: report.kept - 1 })), /shards kept \d+ of 5 tests/],
    "shard saw other tests": [(dir) => editShard(dir, (report) => ({ ...report, total: 6 })), /registered (5 vs 6|6 vs 5) tests/],
    "shard did not split": [(dir) => editShard(dir, () => null), /no shard report/],
    "shard ran as another": [(dir) => editShard(dir, (report) => ({ ...report, shard: "1/1" })), /ran as shard 1\/1/],
  };
  for (const [name, [edit, message]] of Object.entries(cases)) {
    const result = variant(name.replace(/ /g, "-"), edit);
    assert.equal(result.status, 1, `${name}: ${result.stdout}`);
    assert.match(result.stdout, message, name);
    assert.match(result.stdout, /Verification failed/, name);
  }
  const empty = path.join(scratch, "empty");
  fs.mkdirSync(empty);
  assert.equal(run("--collect", empty, "--machines", "3").status, 1);
  assert.equal(run("--collect", good, "--machines", "4").status, 1, "a different machine count is another plan");
});

test("a failing check fails its part and its report", (t) => {
  const { scratch, run } = fixture(t, { failing: "scripts/deploy.test.mjs" });
  const plan = listPlan(run, 2);
  const machine = plan.units.find((unit) => unit.id === "deploy-1").machine;
  const report = path.join(scratch, "part.json");
  const result = run("--machine", `${machine}/2`, "--report", report);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /FAIL node --test deploy \[1\/12\]/);
  assert.match(result.stdout, /fixture failure/);
  assert.equal(JSON.parse(fs.readFileSync(report, "utf8")).units.find((unit) => unit.id === "deploy-1").ok, false);
});

test("the final job waits for every part and stops on the first red, cancelled, skipped or missing one", () => {
  const job = (name, status, conclusion = null) => ({ name, status, conclusion });
  assert.deepEqual(partNames(2), ["verify 1/2", "verify 2/2"]);
  assert.equal(decide([job("validate", "in_progress")], 2).state, "pending");
  assert.equal(decide([job("scope", "completed", "success"), job("validate", "in_progress")], 2).state, "pending");
  assert.equal(decide([job("validate", "in_progress"), job("verify 1/2", "completed", "success"), job("verify 2/2", "in_progress")], 2).state, "pending");
  assert.equal(decide([job("validate", "in_progress"), job("verify 1/2", "completed", "success"), job("verify 2/2", "completed", "success")], 2).state, "done");
  assert.equal(decide([job("scope", "completed", "skipped"), job("validate", "in_progress"), job("verify 1/2", "completed", "success"), job("verify 2/2", "completed", "success")], 2).state, "done");
  assert.equal(decide([job("scope", "completed", "success"), job("validate", "in_progress"), job("verify 1/2", "completed", "success"), job("verify 2/2", "completed", "success")], 2, { requireScope: true }).state, "done");
  for (const conclusion of ["failure", "cancelled", "timed_out", null]) {
    const verdict = decide([job("scope", "completed", conclusion), job("validate", "in_progress"), job("verify 1/2", "completed", "success"), job("verify 2/2", "completed", "success")], 2);
    assert.equal(verdict.state, "failed", `scope ${String(conclusion)} must fail validate even when all verify parts succeeded`);
    assert.match(verdict.reasons.join("\n"), /^scope:/);
    const prVerdict = decide([job("scope", "completed", conclusion), job("validate", "in_progress"), job("verify 1/2", "completed", "success"), job("verify 2/2", "completed", "success")], 2, { requireScope: true });
    assert.equal(prVerdict.state, "failed", `PR scope ${String(conclusion)} must fail validate`);
  }
  assert.equal(decide([job("scope", "completed", "skipped"), job("validate", "in_progress"), job("verify 1/2", "completed", "success"), job("verify 2/2", "completed", "success")], 2, { requireScope: true }).state, "failed", "skipped scope fails on PR");
  assert.deepEqual(
    decide([job("validate", "in_progress"), job("verify 1/2", "completed", "success"), job("verify 2/2", "completed", "success")], 2, { requireScope: true }),
    { state: "failed", reasons: ["scope: missing from the run"] },
  );
  for (const conclusion of ["failure", "cancelled", "skipped", "timed_out", null]) {
    const verdict = decide([job("validate", "in_progress"), job("verify 1/2", "in_progress"), job("verify 2/2", "completed", conclusion)], 2);
    assert.equal(verdict.state, "failed", String(conclusion));
  }
  const missing = decide([job("validate", "in_progress"), job("verify 1/2", "completed", "success")], 2);
  assert.deepEqual(missing, { state: "failed", reasons: ["verify 2/2: missing from the run"] });
  assert.equal(decide([job("validate", "in_progress"), job("verify 1/2", "completed", "success"), job("verify 2/2", "completed", "success"), job("verify 3/3", "completed", "success")], 2).state, "failed");
  assert.equal(decide([job("validate", "in_progress"), job("verify 1/2", "completed", "success"), job("verify 1/2", "completed", "success"), job("verify 2/2", "completed", "success")], 2).state, "failed");
});

test("validate.yml keeps scope and build-mono fail-closed, parts use explicit --scope and MONO_BIN, and release.yml builds all 4 platforms", () => {
  const workflow = fs.readFileSync(fileURLToPath(new URL("../.github/workflows/validate.yml", import.meta.url)), "utf8");
  const buildSection = workflow.slice(workflow.indexOf("\n  build-mono:\n"), workflow.indexOf("\n  part:\n"));
  const partSection = workflow.slice(workflow.indexOf("\n  part:\n"), workflow.indexOf("\n  validate:\n"));
  const validateSection = workflow.slice(workflow.indexOf("\n  validate:\n"));
  assert.match(buildSection, /name:\s*build-mono\b/);
  assert.match(buildSection, /name:\s*build-mono-macos\b/);
  assert.match(buildSection, /name:\s*build-mono-linux-x64\b/);
  assert.doesNotMatch(buildSection, /^\s*name:\s*verify\s/m, "build jobs must never use the 'verify ' prefix tracked by ci-wait-parts.mjs");
  assert.match(buildSection, /BLOOD_CPU=generic blood build --release --opt 3/);
  assert.match(buildSection, /--target x86_64-apple-darwin/);
  assert.match(partSection, /needs:\s*\[scope,\s*build-mono\]/);
  assert.match(partSection, /needs\.build-mono\.result == 'success'/);
  assert.match(partSection, /needs\.scope\.result != 'success' \|\| needs\.scope\.outputs\.scope != 'docs-only'/);
  assert.match(partSection, /MONO_BIN:/);
  assert.match(partSection, /--scope full/);
  assert.doesNotMatch(partSection, /--pr-scope/, "part runners must not re-decide PR scope");
  assert.match(validateSection, /needs:\s*\[scope,\s*build-mono\]/);
  assert.match(validateSection, /if:\s*\$\{\{\s*always\(\)\s*\}\}/, "validate must use always() without !cancelled() so cancellation fails instead of skipping");
  assert.match(validateSection, /if:\s*\$\{\{\s*cancelled\(\)\s*\}\}/, "validate must fail explicitly when the run is cancelled");
  assert.doesNotMatch(workflow, /^(?!\s*if:).*\$\{\{[^}]*\b(?:cancelled|always|success|failure)\(\)/m, "GitHub status functions are only valid inside if: expressions");
  assert.match(validateSection, /SCOPE_RESULT:\s*\$\{\{\s*needs\.scope\.result\s*\}\}/);
  assert.match(validateSection, /SCOPE_VALUE:\s*\$\{\{\s*needs\.scope\.outputs\.scope\s*\}\}/);
  assert.match(validateSection, /BUILD_MONO_RESULT:\s*\$\{\{\s*needs\.build-mono\.result\s*\}\}/);
  assert.match(validateSection, /MONO_BIN:/);
  assert.match(validateSection, /--require-scope/);
  assert.match(validateSection, /--scope docs-only/);
  assert.match(validateSection, /--scope full/);
  assert.doesNotMatch(validateSection, /--pr-scope/, "validate must consume the single scope decision via --scope");

  const installScript = fileURLToPath(new URL("../.github/scripts/install-blood.sh", import.meta.url));
  assert.equal(fs.statSync(installScript).mode & 0o111, 0o111);
  assert.equal(spawnSync("/bin/sh", ["-n", installScript], { timeout: 5000 }).status, 0);
  const installSrc = fs.readFileSync(installScript, "utf8");
  for (const sha of [
    "302e8fa1c7cdf15822870f8c4577eb7fd1f4796f06beedba6f545f2ac55007ed",
    "634709a5df3dcea0b6922ad6d48c426cfe92987f1457c4a13e678ab4915cf1ab",
    "db755c912a1de54152ba1cb7bebcc0cf7266356416df4f29e650df3bae96a387",
  ]) {
    assert.ok(installSrc.includes(sha), `install-blood.sh must pin SHA-256 ${sha}`);
  }

  const releaseWorkflow = fs.readFileSync(fileURLToPath(new URL("../.github/workflows/release.yml", import.meta.url)), "utf8");
  assert.match(releaseWorkflow, /\n  build-binaries:\n/);
  assert.match(releaseWorkflow, /needs:\s*\[build-binaries\]/);
  for (const token of [
    "macos-15",
    "ubuntu-24.04",
    "ubuntu-24.04-arm",
    "BLOOD_CPU=generic blood build --release --opt 3",
    "mono-${ver}-macos-arm64",
    "mono-${ver}-macos-x64",
    "mono-${ver}-linux-x64",
    "mono-${ver}-linux-arm64",
    "SHA256SUMS.txt",
    "gh release upload",
    "--clobber",
  ]) {
    assert.ok(releaseWorkflow.includes(token), `release.yml must include ${token}`);
  }
});

test("MONO-1476: verify.mjs skips bin/mono steps explicitly without Blood locally (never passing), fails in CI, and warms once before parallel checks", (t) => {
  const { scratch, env } = fixture(t);
  const noBloodHome = path.join(scratch, "no-blood-home");
  fs.mkdirSync(noBloodHome, { recursive: true });
  const baseEnv = { ...env, HOME: noBloodHome };
  delete baseEnv.MONO_BIN;
  delete baseEnv.CI;
  // Strip any directory containing a real blood binary from PATH.
  baseEnv.PATH = baseEnv.PATH.split(path.delimiter).filter((dir) => {
    try { return !fs.existsSync(path.join(dir, "blood")); } catch { return true; }
  }).join(path.delimiter);

  // 1. Local without Blood and without MONO_BIN: explicit SKIP, Verification incomplete, exit 1 (never Verification passed).
  const localNoBlood = spawnSync(process.execPath, [verify, "--scope", "docs-only"], { cwd: scratch, env: baseEnv, encoding: "utf8" });
  assert.equal(localNoBlood.status, 1, localNoBlood.stdout + localNoBlood.stderr);
  assert.match(localNoBlood.stdout, /SKIP bin\/mono docs-check \(skipped: blood compiler not found and MONO_BIN is not set\)/);
  assert.match(localNoBlood.stdout, /SKIP bin\/mono read-budget \(skipped: blood compiler not found and MONO_BIN is not set\)/);
  assert.match(localNoBlood.stdout, /Verification incomplete:.*skipped because blood compiler is not installed/);
  assert.doesNotMatch(localNoBlood.stdout, /Verification passed/);

  // 2. CI without Blood and without MONO_BIN: explicit FAIL and failing report.
  const ciReport = path.join(scratch, "ci-no-blood.json");
  const ciNoBlood = spawnSync(process.execPath, [verify, "--machine", "1/1", "--report", ciReport, "--scope", "docs-only"], {
    cwd: scratch,
    env: { ...baseEnv, CI: "true" },
    encoding: "utf8",
  });
  assert.equal(ciNoBlood.status, 1, ciNoBlood.stdout + ciNoBlood.stderr);
  assert.match(ciNoBlood.stdout, /FAIL bin\/mono docs-check \(blood compiler not found and MONO_BIN is not set \(required in CI\)\)/);
  assert.match(ciNoBlood.stdout, /FAIL bin\/mono read-budget \(blood compiler not found and MONO_BIN is not set \(required in CI\)\)/);
  const parsedReport = JSON.parse(fs.readFileSync(ciReport, "utf8"));
  assert.equal(parsedReport.units.find((u) => u.id === "docs-check").ok, false);
  assert.equal(parsedReport.units.find((u) => u.id === "read-budget").ok, false);

  // 3. Local with Blood available and MONO_BIN unset: pre-warms bin/mono ONCE before parallel workers start.
  const fakeBloodDir = path.join(scratch, "fake-blood-bin");
  const xdgCache = path.join(scratch, "warm-xdg");
  const buildLog = path.join(scratch, "warm-blood.log");
  fs.mkdirSync(fakeBloodDir, { recursive: true });
  fs.mkdirSync(xdgCache, { recursive: true });
  fs.writeFileSync(path.join(fakeBloodDir, "blood"), `#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done
printf 'build\\n' >> ${JSON.stringify(buildLog)}
printf '#!/bin/sh\\nexit 0\\n' > "$out"
chmod 0755 "$out"
`, { mode: 0o755 });
  const warmEnv = {
    ...baseEnv,
    PATH: `${fakeBloodDir}${path.delimiter}${baseEnv.PATH}`,
    XDG_CACHE_HOME: xdgCache,
    MONO_VERIFY_JOBS: "4",
  };
  const warmRun = spawnSync(process.execPath, [verify, "--scope", "docs-only"], { cwd: scratch, env: warmEnv, encoding: "utf8" });
  assert.equal(warmRun.status, 0, warmRun.stdout + warmRun.stderr);
  assert.match(warmRun.stdout, /PASS bin\/mono docs-check/);
  assert.match(warmRun.stdout, /PASS bin\/mono read-budget/);
  const buildCount = fs.readFileSync(buildLog, "utf8").trim().split("\n").filter(Boolean).length;
  assert.equal(buildCount, 1, `expected single pre-warm blood build before parallel steps, got ${buildCount}`);
});

test("the final job polls faster near completion within the original request budget", () => {
  assert.equal(nextPoll(40000, 16, 12, 16), 600);
  assert.equal(nextPoll(40000, 16, null, 16), 2000);
  assert.equal(nextPoll(90000, 36, 15, 16), 600);
  assert.equal(nextPoll(150000, 60, 15, 16), 5000);
  assert.equal(nextPoll(600000, 40, 15, 16), 10000);
  for (const nearEnd of [0, 8000, 30000, 50000, 90000]) {
    for (let elapsed = 0, polls = 1; elapsed <= 120000; polls++) {
      assert.ok(polls <= 1 + Math.floor(elapsed / 2000));
      const delay = nextPoll(elapsed, polls, elapsed >= nearEnd ? 15 : 0, 16);
      assert.ok(delay >= 600);
      elapsed += delay;
    }
  }
});

test("--pr-scope narrows only PR diffs strictly inside docs/, plans/ or changelog.d/ and fails closed otherwise", (t) => {
  const { scratch, env } = fixture(t);
  const runWithDiff = (diffFiles, { baseRef = "main", failDiff = false } = {}) => {
    const gitBin = path.join(scratch, "bin/git");
    const payload = diffFiles.map((file) => `${file}\\0`).join("");
    fs.writeFileSync(gitBin, `#!/bin/sh
if [ "$1" = rev-parse ]; then echo ${SHA}; exit 0; fi
if [ "$1" = diff ] && [ "$2" = "--name-only" ]; then
  ${failDiff ? "exit 1" : `printf '${payload}'`}
  exit 0
fi
exit 0
`, { mode: 0o700 });
    const runEnv = { ...env };
    if (baseRef) runEnv.GITHUB_BASE_REF = baseRef; else delete runEnv.GITHUB_BASE_REF;
    return (...args) => spawnSync(process.execPath, [verify, ...args], { cwd: scratch, env: runEnv, encoding: "utf8" });
  };

  const docsRun = runWithDiff([
    "docs/index.md", "docs/sources.lock.json", "changelog.d/MONO-1.md", "plans/note.md",
  ]);
  const docsPlan = JSON.parse(docsRun("--list", "--machines", "1", "--pr-scope").stdout);
  assert.equal(docsPlan.scope, "docs-only");
  assert.deepEqual(docsPlan.units.map((u) => u.id).sort(), [
    "docs-check", "docs-check-test", "lint-artifacts", "prose-check",
    "read-budget", "release-notes", "validate-workflow-fast", "whitespace", "wiki-sync",
  ]);
  // Explicit --scope overrides without re-inspecting git diff and conflicts with --pr-scope.
  assert.equal(JSON.parse(runWithDiff(["scripts/verify.mjs"])("--list", "--machines", "1", "--scope", "docs-only").stdout).scope, "docs-only");
  assert.equal(JSON.parse(docsRun("--list", "--machines", "20", "--scope", "full").stdout).scope, "full");
  assert.equal(docsRun("--list", "--scope", "full", "--pr-scope").status, 2);
  assert.equal(docsRun("--list", "--scope", "bogus").status, 2);

  // Without --pr-scope, even a docs-only diff plans the full suite.
  const forcedFull = JSON.parse(docsRun("--list", "--machines", "20").stdout);
  assert.equal(forcedFull.scope, "full");
  assert.notEqual(forcedFull.digest, docsPlan.digest);

  // Single-machine docs-only run produces a report and --collect passes only under matching scope.
  const reports = path.join(scratch, "docs-reports");
  const r = docsRun("--machine", "1/1", "--report", path.join(reports, "part-1.json"), "--scope", "docs-only");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const okCollect = docsRun("--collect", reports, "--machines", "1", "--scope", "docs-only");
  assert.equal(okCollect.status, 0, okCollect.stdout + okCollect.stderr);
  assert.match(okCollect.stdout, /scope docs-only/);
  assert.equal(docsRun("--collect", reports, "--machines", "1", "--scope", "full").status, 1, "docs-only reports cannot satisfy a full collection");

  // Any skill, reference, template, agent, example, test-read root markdown, code, schema, empty diff, missing ref, or git failure runs full.
  for (const [label, files, opts] of [
    ["review example 1: deliver skill", ["skills/deliver/SKILL.md"], {}],
    ["review example 2: worker-contract reference", ["references/worker-contract.md"], {}],
    ["review example 3: orchestrate delivery reference", ["skills/orchestrate/references/delivery.md"], {}],
    ["review example 4: settings-check reference", ["references/settings-check.md"], {}],
    ["AGENTS.md", ["AGENTS.md"], {}],
    ["HANDBOOK.md", ["HANDBOOK.md"], {}],
    ["README.md (read by validate-workflow/plugin-fixture)", ["README.md"], {}],
    ["UPGRADING.md (read by validate-workflow)", ["UPGRADING.md"], {}],
    ["CHANGELOG.md (read by validate-workflow/release-notes)", ["CHANGELOG.md"], {}],
    ["SECURITY.md", ["SECURITY.md"], {}],
    ["template markdown", ["templates/issue.md"], {}],
    ["agent markdown", ["agents/code-scout.md"], {}],
    ["example markdown", ["examples/profile-workbench-regression.md"], {}],
    ["code file", ["docs/a.md", "scripts/verify.mjs"], {}],
    ["non-doc file inside docs", ["docs/helper.mjs"], {}],
    ["plugin agent markdown", ["agents/idea.md"], {}],
    ["skill shell hook", ["skills/orchestrate/templates/orchestrator-compaction-hook.sh"], {}],
    ["skill json schema", ["skills/code-review/reviewer.schema.json"], {}],
    ["example json config", ["examples/landing-config.json"], {}],
    ["empty diff", [], {}],
    ["missing base ref", ["docs/a.md"], { baseRef: "" }],
    ["git error", ["docs/a.md"], { failDiff: true }],
  ]) {
    const p = JSON.parse(runWithDiff(files, opts)("--list", "--machines", "20", "--pr-scope").stdout);
    assert.equal(p.scope, "full", label);
    assert.ok(p.units.length > 100, label);
  }
});

test("the shard helper splits a test file so the shards run every test exactly once", (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-shard-helper-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const helper = new URL("./test-fixtures/shard.mjs", import.meta.url).href;
  const file = path.join(scratch, "sample.test.mjs");
  fs.writeFileSync(file, `import { test } from ${JSON.stringify(helper)};
for (let index = 0; index < 7; index += 1) test(\`case \${index}\`, (t) => t.test("nested", () => {}));
`);
  const names = (shard) => {
    const env = { ...process.env, MONO_TEST_SHARD_REPORT: path.join(scratch, "reports", shard || "all") };
    if (shard) env.MONO_TEST_SHARD = shard; else delete env.MONO_TEST_SHARD;
    delete env.NODE_TEST_CONTEXT; // run as a top-level node --test, not as this runner's child
    env.MONO_TEST_SHARD_REPORT = path.join(scratch, "reports", (shard || "all").replace("/", "-"));
    const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", file], { cwd: scratch, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const [report] = fs.readdirSync(env.MONO_TEST_SHARD_REPORT).map((name) => JSON.parse(fs.readFileSync(path.join(env.MONO_TEST_SHARD_REPORT, name), "utf8")));
    return { ran: [...result.stdout.matchAll(/^ok \d+ - (case \d+)$/gm)].map((match) => match[1]), report };
  };
  const all = names("");
  assert.equal(all.ran.length, 7);
  assert.deepEqual(all.report, { file: "sample.test.mjs", shard: null, total: 7, kept: 7 });
  const shards = ["1/3", "2/3", "3/3"].map(names);
  assert.deepEqual(shards.flatMap((shard) => shard.ran).sort(), all.ran.sort());
  assert.deepEqual(shards.map((shard) => shard.report.kept), [3, 2, 2]);
  assert.ok(shards.every((shard) => shard.report.total === 7));
  const badEnv = { ...process.env, MONO_TEST_SHARD: "4/3" };
  delete badEnv.NODE_TEST_CONTEXT;
  const bad = spawnSync(process.execPath, ["--test", file], { cwd: scratch, env: badEnv, encoding: "utf8" });
  assert.notEqual(bad.status, 0, "an impossible shard fails instead of running nothing");
});

test("named sections split by weight so the shards run each section exactly once", (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-shard-sections-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const helper = new URL("./test-fixtures/shard.mjs", import.meta.url).href;
  const script = path.join(scratch, "sections.mjs");
  fs.writeFileSync(script, `import { shardSections } from ${JSON.stringify(helper)};
const list = [["a", 50], ["b", 10], ["c", 30], ["d", 5], ["e", 5]].map(([name, weight]) => ({ name, weight, run: () => {} }));
console.log(shardSections(list).map((section) => section.name).join(","));
console.log(process.env.MONO_TEST_SHARD ?? "cleared");
`);
  const run = (shard) => {
    const env = { ...process.env, MONO_TEST_SHARD: shard, MONO_TEST_SHARD_REPORT: path.join(scratch, shard.replace("/", "-")) };
    const result = spawnSync(process.execPath, [script], { cwd: scratch, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const [names, leaked] = result.stdout.trim().split("\n");
    assert.equal(leaked, "cleared", "children never inherit the split");
    const [report] = fs.readdirSync(env.MONO_TEST_SHARD_REPORT).map((name) => JSON.parse(fs.readFileSync(path.join(env.MONO_TEST_SHARD_REPORT, name), "utf8")));
    return { names: names ? names.split(",") : [], report };
  };
  const shards = ["1/3", "2/3", "3/3"].map(run);
  assert.deepEqual(shards.map((shard) => shard.names), [["a"], ["c"], ["b", "d", "e"]]);
  assert.ok(shards.every((shard) => shard.report.total === 5));
  assert.equal(shards.reduce((sum, shard) => sum + shard.report.kept, 0), 5);
});

test("local retry runs only failed checks and rejects stale or incomplete reports", t => {
  const { scratch, run } = fixture(t, { failing: "scripts/deploy.test.mjs" });
  const report = path.join(scratch, "local.json");
  const failed = run("--report", report);
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stdout, /FAIL node --test deploy/, failed.stderr);
  const original = JSON.parse(fs.readFileSync(report));
  const retry = fixture(t).run;
  for (const edit of [{ sha: "0".repeat(40) }, { digest: "changed" }, { machine: 1 }, { units: original.units.slice(1) }]) {
    fs.writeFileSync(report, JSON.stringify({ ...original, ...edit }));
    assert.match(retry("--rerun-failed", report).stderr, /complete local report/);
  }
  fs.writeFileSync(report, JSON.stringify(original));
  const result = retry("--rerun-failed", report);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(result.stdout.match(/^PASS /gm).length, 12);
  assert.doesNotMatch(result.stdout, /^PASS (?!node --test deploy)/m);
  const updated = JSON.parse(fs.readFileSync(report));
  assert.equal(updated.units.length, original.units.length);
  assert.ok(updated.units.every(unit => unit.ok));
  assert.match(retry("--rerun-failed", report).stderr, /no failed checks/);
});

test("local verification scales jobs with performance cores and memory and bounds nested test-file concurrency", (t) => {
  const GiB = 1024 ** 3;
  assert.equal(localJobs({ env: {}, platform: "darwin", cores: 18, perfCores: 6, memBytes: 128 * GiB }), 12);
  assert.equal(localJobs({ env: {}, platform: "darwin", cores: 16, perfCores: 12, memBytes: 64 * GiB }), 12);
  assert.equal(localJobs({ env: {}, platform: "darwin", cores: 14, perfCores: 10, memBytes: 36 * GiB }), 9);
  assert.equal(localJobs({ env: {}, platform: "darwin", cores: 8, perfCores: 4, memBytes: 16 * GiB }), 4);
  assert.equal(localJobs({ env: {}, platform: "darwin", cores: 8, perfCores: 4, memBytes: 8 * GiB }), 2);
  assert.equal(localJobs({ env: {}, platform: "darwin", cores: 28, perfCores: 20, memBytes: 192 * GiB }), 12);
  assert.equal(localJobs({ env: {}, platform: "linux", cores: 16, memBytes: 64 * GiB }), 8);
  assert.equal(localJobs({ env: {}, platform: "linux", cores: 4, memBytes: 16 * GiB }), 2);
  assert.equal(localJobs({ env: {}, platform: "linux", cores: 4, memBytes: 2 * GiB }), 1);
  assert.equal(localJobs({ env: { MONO_VERIFY_JOBS: "7" }, platform: "darwin", cores: 18, perfCores: 6, memBytes: 128 * GiB }), 7);
  assert.equal(localJobs({ env: { MONO_VERIFY_JOBS: "0" }, platform: "darwin", cores: 18, perfCores: 6, memBytes: 128 * GiB }), 12);

  assert.equal(localFileConcurrency(18, 12, 2), 1);
  assert.equal(localFileConcurrency(18, 12, 4, true), 1);
  assert.equal(localFileConcurrency(18, 12, 4, false), 2);
  assert.equal(localFileConcurrency(18, 12, 5), 2);
  assert.equal(localFileConcurrency(18, 9, 2), 2);
  assert.equal(localFileConcurrency(18, 4, 2), 4);
  assert.equal(localFileConcurrency(18, 18, 2), 1);
  assert.equal(localFileConcurrency(8, 4, 2), 2);
  assert.equal(localFileConcurrency(4, 4, 8), 1);

  assert.equal(
    directToolPath("/fixture/bin:/opt/homebrew/bin:/usr/bin:/bin", {
      platform: "darwin",
      resolveGit: () => "/Applications/Xcode.app/Contents/Developer/usr/bin/git\n",
    }),
    "/fixture/bin:/opt/homebrew/bin:/Applications/Xcode.app/Contents/Developer/usr/bin:/usr/bin:/bin",
  );
  assert.equal(
    directToolPath("/usr/bin:/bin", { platform: "linux", resolveGit: () => "/xcode/bin/git" }),
    "/usr/bin:/bin",
  );

  const multi = { id: "skills-1", cmd: "node", cmdArgs: ["--test", "scripts/a.test.mjs", "scripts/b.test.mjs", "scripts/c.test.mjs"] };
  const explicit4 = { id: "delivery-1", cmd: "node", cmdArgs: ["--test", "--test-concurrency=4", "scripts/a.test.mjs", "scripts/b.test.mjs"] };
  const serial = { id: "serial-1", cmd: "node", cmdArgs: ["--test", "--test-concurrency=1", "scripts/a.test.mjs", "scripts/b.test.mjs"] };
  const single = { id: "pack-1", cmd: "node", cmdArgs: ["--test", "scripts/pack-install.test.mjs"] };
  const script = { id: "validate-1", cmd: "node", cmdArgs: ["scripts/validate-workflow.mjs"] };

  assert.deepEqual(stepCommandArgs(multi, { fileConcurrency: 2 }), ["--test", "--test-concurrency=2", "scripts/a.test.mjs", "scripts/b.test.mjs", "scripts/c.test.mjs"]);
  assert.deepEqual(stepCommandArgs(explicit4, { fileConcurrency: 2 }), ["--test", "--test-concurrency=2", "scripts/a.test.mjs", "scripts/b.test.mjs"]);
  assert.deepEqual(stepCommandArgs(explicit4, { fileConcurrency: 4 }), ["--test", "--test-concurrency=4", "scripts/a.test.mjs", "scripts/b.test.mjs"]);
  assert.deepEqual(stepCommandArgs(serial, { fileConcurrency: 2 }), ["--test", "--test-concurrency=1", "scripts/a.test.mjs", "scripts/b.test.mjs"]);
  assert.deepEqual(stepCommandArgs(single, { fileConcurrency: 2 }), single.cmdArgs);
  assert.deepEqual(stepCommandArgs(script, { fileConcurrency: 2 }), script.cmdArgs);
  assert.deepEqual(stepCommandArgs(multi, { machine: 1, fileConcurrency: 2 }), multi.cmdArgs);
  assert.deepEqual(stepCommandArgs(multi, { timings: "/tmp/t", fileConcurrency: 2 }), [
    "--test", "--test-reporter=spec", "--test-reporter-destination=stdout",
    "--test-reporter=junit", "--test-reporter-destination=/tmp/t/skills-1.xml",
    "--test-concurrency=2", "scripts/a.test.mjs", "scripts/b.test.mjs", "scripts/c.test.mjs",
  ]);

  // End-to-end check on a local run: multi-file steps use bounded file concurrency, never forced to 1.
  const { scratch, env, run } = fixture(t);
  const log = path.join(scratch, "invocations.log");
  const nodeBin = path.join(scratch, "bin", "node");
  fs.writeFileSync(nodeBin, fs.readFileSync(nodeBin, "utf8").replace("exit 0", `printf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 0`), { mode: 0o700 });
  const expectedClaude = localFileConcurrency(os.availableParallelism(), Number(env.MONO_VERIFY_JOBS), 2);
  const expectedDelivery = localFileConcurrency(os.availableParallelism(), Number(env.MONO_VERIFY_JOBS), 21);
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n");
  const claudeCall = calls.find((line) => line.includes("scripts/claude-worker.test.mjs"));
  const deliveryCall = calls.find((line) => line.includes("scripts/delivery-runtime.test.mjs"));
  const packCall = calls.find((line) => line.includes("scripts/pack-install.test.mjs"));
  assert.ok(claudeCall?.includes(`--test-concurrency=${expectedClaude}`), claudeCall);
  assert.ok(deliveryCall?.includes(`--test-concurrency=${expectedDelivery}`), deliveryCall);
  assert.ok(packCall && !packCall.includes("--test-concurrency="), packCall);
});

test("a validate-workflow shard runs its own part and never starts more validators", (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-validator-shard-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  // Replaces spawn, so a regression is reported instead of flooding the machine.
  const stub = path.join(scratch, "stub.mjs");
  fs.writeFileSync(stub, `import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
cp.spawn = (cmd, args) => { console.log("SPAWN " + args.join(" ")); process.exit(77); };
syncBuiltinESMExports();
`);
  const validator = fileURLToPath(new URL("./validate-workflow.mjs", import.meta.url));
  // The last of 1000 parts holds no section, so the run ends at once.
  const env = { ...process.env, MONO_TEST_SHARD: "1000/1000" };
  for (const key of ["CI", "MONO_VERIFY_JOBS", "MONO_SECTION_TIMINGS", "MONO_TEST_SHARD_REPORT"]) delete env[key];
  const result = spawnSync(process.execPath, ["--import", stub, validator, "--full"], { cwd: path.dirname(path.dirname(validator)), env, encoding: "utf8" });
  assert.doesNotMatch(result.stdout, /SPAWN/);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("MONO-1073: validate-workflow.mjs --fast runs static and structural checks in seconds without heavy fixtures", () => {
  const validator = fileURLToPath(new URL("./validate-workflow.mjs", import.meta.url));
  const env = { ...process.env };
  delete env.MONO_TEST_SHARD;
  delete env.MONO_TEST_SHARD_REPORT;
  delete env.MONO_SECTION_TIMINGS;
  const started = Date.now();
  const result = spawnSync(process.execPath, [validator, "--fast"], { cwd: path.dirname(path.dirname(validator)), env, encoding: "utf8" });
  const elapsedMs = Date.now() - started;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Mono workflow fast validation passed \(\d+ skills checked in /);
  assert.ok(elapsedMs < 60_000, `expected --fast to complete well under 60s, took ${elapsedMs}ms`);
});

test("MONO-1183: verify.mjs stays quiet on fast runs and names the active test on slow steps and SIGTERM", async (t) => {
  const { spawn } = await import("node:child_process");
  // Fast runs stay completely free of SLOW/INTERRUPTED lines.
  const fast = fixture(t);
  const fastRun = fast.run("--machine", "1/1", "--scope", "docs-only");
  assert.equal(fastRun.status, 0, fastRun.stdout + fastRun.stderr);
  assert.doesNotMatch(fastRun.stdout + fastRun.stderr, /\bSLOW\b|\bINTERRUPTED\b/);

  // Slow/hanging test: verify.mjs reports the exact test name on slow threshold and on SIGTERM.
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-verify-hang-vis-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const hangTest = path.join(scratch, "hang.test.mjs");
  fs.writeFileSync(hangTest, `import { test } from "node:test";
test("fast precursor", () => {});
test("stalled target test name", () => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
});
`);
  const bin = path.join(scratch, "bin");
  fs.mkdirSync(bin);
  // Real node runs our hanging test when invoked for docs-check-test; other steps pass instantly.
  fs.writeFileSync(path.join(bin, "node"), `#!/bin/sh
case "$*" in
  *docs-check.test.mjs*)
    tracker=""
    for arg in "$@"; do
      case "$arg" in --import=*) tracker="$arg";; esac
    done
    exec ${JSON.stringify(process.execPath)} "$tracker" --test ${JSON.stringify(hangTest)}
    ;;
esac
exit 0
`, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ "$1" = rev-parse ]; then echo ${SHA}; fi\nexit 0\n`, { mode: 0o700 });
  const monoStub = path.join(bin, "mono-stub");
  fs.writeFileSync(monoStub, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    TMPDIR: scratch,
    MONO_BIN: monoStub,
    MONO_VERIFY_JOBS: "1",
    MONO_VERIFY_SLOW_SEC: "0.3",
  };
  delete env.GITHUB_BASE_REF;
  const child = spawn(process.execPath, [verify, "--machine", "1/1", "--scope", "docs-only"], { cwd: scratch, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { err += chunk; });
  const exited = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
  try {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !out.includes("stalled target test name")) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.match(out, /SLOW node --test docs check \(\d+s\): .*hang\.test\.mjs :: stalled target test name \(\d+s, pid \d+\)/, out + err);
    child.kill("SIGTERM");
    const closed = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve(null), 10_000))]);
    assert.ok(closed, "verify.mjs must exit promptly on SIGTERM");
    assert.match(out, /INTERRUPTED \(SIGTERM\) SLOW node --test docs check \(\d+s\): .*hang\.test\.mjs :: stalled target test name/, out + err);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { try { child.kill("SIGKILL"); } catch {} }
  }
});

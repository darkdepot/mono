import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { decide, nextPoll, partNames } from "./ci-wait-parts.mjs";
import { resolveNativeBin } from "./mono-parity.mjs";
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
  delete env.MONO_REQUIRE_NATIVE_PARITY;
  const run = (...args) => spawnSync(process.execPath, [verify, ...args], { cwd: scratch, env, encoding: "utf8" });
  return { scratch, env, run };
}

const listPlan = (run, machines) => JSON.parse(run("--list", "--machines", String(machines)).stdout);

test("MONO-1079: verify, skills suite, and skills run do not refuse execution by host origin", t => {
  const { scratch, env } = fixture(t);
  const cwd = path.join(scratch, ".linear/local-coding-worker/worktrees/test");
  fs.mkdirSync(cwd, { recursive: true });
  const wbEnv = { ...env, HOME: scratch, MONO_HOST: "workbench", ANTIGRAVITY_CONVERSATION_ID: "conv-1" };
  const run = (...args) => spawnSync(process.execPath, args, { env: wbEnv, cwd, encoding: "utf8" });
  fs.writeFileSync(path.join(scratch, "bin/git"), `#!/bin/sh
case "$*" in
  *--show-toplevel) echo "$2";;
  *HEAD) echo ${SHA};;
esac
`);
  fs.writeFileSync(path.join(scratch, "VERSION"), "0.75.6\n");
  assert.equal(run(verify).status, 0);
  const nativeInfo = resolveNativeBin({ label: "verify-plan-skills", direct: true });
  if (!nativeInfo.bin) return;
  const monoEnv = { ...wbEnv };
  delete monoEnv.MONO_BIN;
  const runMono = (...args) => spawnSync(nativeInfo.bin, ["skills", ...args], { env: monoEnv, cwd, encoding: "utf8" });
  const catalogPath = fileURLToPath(new URL("../evals/scenarios/index.json", import.meta.url));
  const catOut = runMono("catalog", catalogPath);
  assert.equal(catOut.status, 0, catOut.stderr);
  const { indexFile, digest } = JSON.parse(catOut.stdout);
  const selectionFile = path.join(scratch, "selection.json"), request = path.join(scratch, "request.json");
  const outputDir = path.join(scratch, "results");
  fs.writeFileSync(selectionFile, JSON.stringify({
    hosts: ["claude"], units: [], expectedItems: [], indexFile, catalogDigest: digest, head: SHA,
  }));
  fs.writeFileSync(request, JSON.stringify({ selectionFile, indexFile, outputDir, cwd, packRoot: scratch, runId: "origin" }));
  assert.equal(runMono("suite", request).status, 0);
  const reqFile = path.join(scratch, "single-request.json");
  fs.writeFileSync(reqFile, JSON.stringify({ host: "claude", cwd, packRoot: scratch, outputDir: path.join(scratch, "run-out") }));
  const claudeRes = runMono("run", reqFile);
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
  const agentLaunch = ci.units.filter(unit => unit.step === "agent-launch");
  assert.deepEqual(agentLaunch.map(unit => unit.shard).sort(), ["1/4", "2/4", "3/4", "4/4"]);
  assert.ok(agentLaunch.every(unit => unit.files === 2));
  assert.ok(ci.units.every(unit => Number.isFinite(unit.weight) && unit.weight > 0));
  const busy = ["delivery-runtime-2", "delivery-runtime-1", "pack-install-23", "pack-install-24", "pack-install-1", "pack-install-6", "pack-install-4"];
  for (const machines of [12, 16, 20, 24]) {
    const split = splits.get(machines);
    const heavy = split.units.filter(unit => busy.includes(unit.id));
    assert.equal(new Set(heavy.map(unit => unit.machine)).size, busy.length);
    assert.equal(split.parallelism.filter(value => value === 3).length, machines - busy.length);
    for (const unit of heavy) {
      assert.equal(split.parallelism[unit.machine - 1], 2);
      const [first, second] = split.units.filter(other => other.machine === unit.machine);
      assert.equal(first.id, unit.id);
      assert.doesNotMatch(second.id, /^(?:delivery-runtime|skills)-\d+$/);
    }
  }
  for (const [step, count, files] of [["agent-launch", 4, 2], ["delivery-runtime", 8, 8],
    ["pack-install", 25, 1], ["sim-seats", 3, 1]]) {
    const group = ci.units.filter(unit => unit.step === step);
    assert.deepEqual(group.map(unit => unit.shard).sort(), Array.from({ length: count }, (_, index) => `${index + 1}/${count}`).sort());
    assert.ok(group.every(unit => unit.files === files));
  }
  for (const id of ["login-preflight", "skills", "model-routes", "orphan-guard", "mono-home", "validate-plugin", "validate-workflow", "validate-workflow-test"]) {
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

test("validate.yml keeps scope and build-mono fail-closed, parts use explicit --scope and MONO_BIN, and release.yml builds tag refs via publish-release.mjs", () => {
  const workflow = fs.readFileSync(fileURLToPath(new URL("../.github/workflows/validate.yml", import.meta.url)), "utf8");
  const buildSection = workflow.slice(workflow.indexOf("\n  build-mono:\n"), workflow.indexOf("\n  part:\n"));
  const partSection = workflow.slice(workflow.indexOf("\n  part:\n"), workflow.indexOf("\n  validate:\n"));
  const validateSection = workflow.slice(workflow.indexOf("\n  validate:\n"));
  assert.match(buildSection, /name:\s*build-mono\b/);
  assert.match(buildSection, /name:\s*build-mono-macos\b/);
  assert.match(buildSection, /name:\s*build-mono-linux-x64\b/);
  assert.doesNotMatch(buildSection, /^\s*name:\s*verify\s/m, "build jobs must never use the 'verify ' prefix tracked by ci-wait-parts.mjs");
  assert.match(buildSection, /~\/\.cache\/blood\/archives\/v0\.0\.30/);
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

  // Execute the actual Require build-mono success shell block from validate.yml.
  const buildCheckMatch = validateSection.match(/- name: Require build-mono success[\s\S]*?run:\s*\|\n((?: {10}.*\n)+)/);
  assert.ok(buildCheckMatch, "Require build-mono success block must exist");
  const buildCheckScript = buildCheckMatch[1].replace(/^ {10}/gm, "");
  assert.equal(spawnSync("bash", ["-euo", "pipefail", "-c", buildCheckScript], { env: { ...process.env, BUILD_MONO_RESULT: "success" } }).status, 0);
  for (const bad of ["failure", "cancelled", "skipped", ""]) {
    assert.notEqual(spawnSync("bash", ["-euo", "pipefail", "-c", buildCheckScript], { env: { ...process.env, BUILD_MONO_RESULT: bad } }).status, 0, `BUILD_MONO_RESULT=${bad} must fail`);
  }

  const releaseWorkflow = fs.readFileSync(fileURLToPath(new URL("../.github/workflows/release.yml", import.meta.url)), "utf8");
  assert.match(releaseWorkflow, /ref:\s*refs\/tags\/\$\{\{\s*inputs\.tag \|\| github\.ref_name\s*\}\}/, "release build must check out refs/tags/<tag>, never a short ref that can match a branch");
  assert.match(releaseWorkflow, /~\/\.cache\/blood\/archives\/v0\.0\.30/);
  assert.match(releaseWorkflow, /node \.github\/scripts\/build-release-pack\.mjs/);
  assert.match(releaseWorkflow, /node \.github\/scripts\/publish-release\.mjs/);
  assert.doesNotMatch(releaseWorkflow, /--clobber/, "release.yml must never pass --clobber inline on published releases");
});

test("MONO-1542: build-release-pack.mjs builds deterministic pack archive and manifest from tag commit (not HEAD)", async (t) => {
  const { buildReleasePack } = await import("../.github/scripts/build-release-pack.mjs");
  const { verifyReleaseDir } = await import("./pack-releases.mjs");
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-build-pack-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const repo = path.join(scratch, "repo");
  fs.mkdirSync(path.join(repo, "skills", "idea"), { recursive: true });
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(repo, "VERSION"), "0.115.0\n");
  fs.writeFileSync(path.join(repo, "scripts", "runtime.mjs"), "export const SURFACE_REVISION = 9;\n");
  fs.writeFileSync(path.join(repo, "skills", "idea", "SKILL.md"), "# Idea 0.115.0\n");
  const git = (args) => {
    const r = spawnSync("git", ["-C", repo, ...args], {
      env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@e.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@e.invalid", GIT_AUTHOR_DATE: "2027-01-02T10:00:00Z", GIT_COMMITTER_DATE: "2027-01-02T10:00:00Z" },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(["init"]);
  git(["add", "."]);
  git(["commit", "-m", "v0.115.0"]);
  const tagCommit = git(["rev-parse", "HEAD"]);
  git(["tag", "v0.115.0"]);
  // Advance HEAD past the tag (including SURFACE_REVISION) to prove build-release-pack reads the tag commit, not HEAD or running code.
  fs.writeFileSync(path.join(repo, "VERSION"), "0.116.0\n");
  fs.writeFileSync(path.join(repo, "scripts", "runtime.mjs"), "export const SURFACE_REVISION = 10;\n");
  git(["add", "VERSION", "scripts/runtime.mjs"]);
  git(["commit", "-m", "later commit on HEAD"]);

  const out1 = path.join(scratch, "out1");
  const out2 = path.join(scratch, "out2");
  const r1 = buildReleasePack({ repo, tag: "v0.115.0", outDir: out1 });
  const r2 = buildReleasePack({ repo, tag: "v0.115.0", outDir: out2 });
  assert.equal(r1.commit, tagCommit);
  assert.equal(r1.version, "0.115.0");
  assert.equal(r1.manifest.surfaceRevision, 9, "surfaceRevision must come from the tag commit, not HEAD or running checkout");
  assert.deepEqual(fs.readFileSync(r1.archivePath), fs.readFileSync(r2.archivePath), "archive must be byte-deterministic");
  assert.deepEqual(fs.readFileSync(r1.manifestPath), fs.readFileSync(r2.manifestPath), "manifest must be byte-deterministic");

  // Unpack archive and verify pack-releases.mjs verifyReleaseDir accepts it (including with extra installer marker).
  const unpackDir = path.join(scratch, "unpacked");
  fs.mkdirSync(unpackDir, { recursive: true });
  assert.equal(spawnSync("tar", ["-xzf", r1.archivePath, "-C", unpackDir]).status, 0);
  const manifestWithMarker = { ...r1.manifest, installer: "mono" };
  fs.writeFileSync(path.join(unpackDir, "release-manifest.json"), `${JSON.stringify(manifestWithMarker, null, 2)}\n`);
  const check = verifyReleaseDir(unpackDir, { expectedCommit: tagCommit, fullHash: true });
  assert.equal(check.ok, true, check.reason);
});

test("MONO-1476: install-blood.sh caches archive, verifies SHA-256 before every install, and never trusts unpacked cache", (t) => {
  const installScript = fileURLToPath(new URL("../.github/scripts/install-blood.sh", import.meta.url));
  assert.equal(fs.statSync(installScript).mode & 0o111, 0o111);
  assert.equal(spawnSync("/bin/sh", ["-n", installScript], { timeout: 5000 }).status, 0);

  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-install-blood-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const target = process.platform === "darwin"
    ? "macos-arm64"
    : process.arch === "arm64" ? "linux-arm64" : "linux-x86_64";
  const pinnedByTarget = {
    "macos-arm64": "302e8fa1c7cdf15822870f8c4577eb7fd1f4796f06beedba6f545f2ac55007ed",
    "linux-x86_64": "634709a5df3dcea0b6922ad6d48c426cfe92987f1457c4a13e678ab4915cf1ab",
    "linux-arm64": "db755c912a1de54152ba1cb7bebcc0cf7266356416df4f29e650df3bae96a387",
  };
  const pinnedSha = pinnedByTarget[target];
  const archiveName = `blood-0.0.30-${target}.tar.gz`;

  // Build a real tar.gz containing a genuine stub blood binary.
  const payloadDir = path.join(scratch, "payload");
  fs.mkdirSync(payloadDir, { recursive: true });
  fs.writeFileSync(path.join(payloadDir, "blood"), "#!/bin/sh\necho 'genuine-blood'\n", { mode: 0o755 });
  const goodTar = path.join(scratch, archiveName);
  assert.equal(spawnSync("tar", ["-czf", goodTar, "-C", payloadDir, "blood"]).status, 0);

  // 1. Tampered unpacked toolchain + forged .archive-sha256 without a verified archive MUST fail (offline).
  const home1 = path.join(scratch, "home1");
  const tc1 = path.join(home1, ".blood", "toolchains", "v0.0.30");
  fs.mkdirSync(tc1, { recursive: true });
  fs.writeFileSync(path.join(tc1, "blood"), "#!/bin/sh\necho 'broken'\n", { mode: 0o755 });
  fs.writeFileSync(path.join(tc1, ".archive-sha256"), `${pinnedSha}\n`);
  const r1 = spawnSync("/bin/sh", [installScript], {
    env: { ...process.env, HOME: home1, XDG_CACHE_HOME: path.join(home1, ".cache"), BLOOD_RELEASE_BASE_URL: "http://127.0.0.1:1" },
    encoding: "utf8",
  });
  assert.notEqual(r1.status, 0, "unpacked cache with forged marker must never be trusted without verified archive");

  // 2. Tampered cached archive MUST be rejected by SHA-256 mismatch (never extracted).
  const cacheDir2 = path.join(home1, ".cache", "blood", "archives", "v0.0.30");
  fs.mkdirSync(cacheDir2, { recursive: true });
  fs.writeFileSync(path.join(cacheDir2, archiveName), "corrupted-archive-bytes\n");
  const localRepo = path.join(scratch, "local-rel", "v0.0.30");
  fs.mkdirSync(localRepo, { recursive: true });
  fs.writeFileSync(path.join(localRepo, archiveName), "also-wrong-bytes\n");
  const r2 = spawnSync("/bin/sh", [installScript], {
    env: { ...process.env, HOME: home1, XDG_CACHE_HOME: path.join(home1, ".cache"), BLOOD_RELEASE_BASE_URL: `file://${path.join(scratch, "local-rel")}` },
    encoding: "utf8",
  });
  assert.notEqual(r2.status, 0, "tampered cached + downloaded archive must fail SHA-256 check");
  assert.match(r2.stderr, /SHA-256 mismatch/);

  // 3. Verified cached archive replaces a tampered unpacked binary offline without network access.
  const stubBin = path.join(scratch, "stub-bin");
  fs.mkdirSync(stubBin, { recursive: true });
  const goodTarBytes = fs.readFileSync(goodTar);
  fs.writeFileSync(path.join(cacheDir2, archiveName), goodTarBytes);
  // Stub sha256sum/shasum returns pinnedSha ONLY for the exact byte length of goodTar; any other file fails.
  const hashStub = `#!/bin/sh
f=""
for a in "$@"; do f="$a"; done
sz=$(wc -c < "$f" | tr -d ' ')
if [ "$sz" = "${goodTarBytes.length}" ]; then printf '%s  %s\\n' "${pinnedSha}" "$f"; exit 0; fi
printf '%s  %s\\n' "0000000000000000000000000000000000000000000000000000000000000000" "$f"
`;
  fs.writeFileSync(path.join(stubBin, "sha256sum"), hashStub, { mode: 0o755 });
  const ghPath = path.join(scratch, "github-path");
  const r3 = spawnSync("/bin/sh", [installScript], {
    env: {
      ...process.env,
      PATH: `${stubBin}${path.delimiter}${process.env.PATH}`,
      HOME: home1,
      XDG_CACHE_HOME: path.join(home1, ".cache"),
      GITHUB_PATH: ghPath,
      BLOOD_RELEASE_BASE_URL: "http://127.0.0.1:1",
    },
    encoding: "utf8",
  });
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(spawnSync(path.join(tc1, "blood"), [], { encoding: "utf8" }).stdout.trim(), "genuine-blood", "verified cached archive must replace forged unpacked binary");
  assert.equal(fs.readFileSync(ghPath, "utf8").trim(), tc1);
});

test("MONO-1476: publish-release.mjs handles all five release states safely without --clobber on published assets", async (t) => {
  const crypto = await import("node:crypto");
  const publishScript = fileURLToPath(new URL("../.github/scripts/publish-release.mjs", import.meta.url));
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-publish-rel-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const tag = "v0.110.0";
  const ver = "0.110.0";
  const notesFile = path.join(scratch, "notes.md");
  fs.writeFileSync(notesFile, "## Notes\n- item\n");
  const assetsDir = path.join(scratch, "assets");
  fs.mkdirSync(assetsDir, { recursive: true });
  const names = [
    `mono-${ver}-linux-arm64`,
    `mono-${ver}-linux-x64`,
    `mono-${ver}-macos-arm64`,
    `mono-${ver}-macos-x64`,
    `mono-${ver}-pack.tar.gz`,
    `mono-${ver}-manifest.json`,
  ];
  const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
  const sumsLines = [];
  const contents = new Map();
  for (const name of names) {
    const buf = Buffer.from(`binary-payload-${name}\n`);
    fs.writeFileSync(path.join(assetsDir, name), buf);
    contents.set(name, buf);
    sumsLines.push(`${sha(buf)}  ${name}`);
  }
  const sumsBuf = Buffer.from(`${sumsLines.join("\n")}\n`);
  fs.writeFileSync(path.join(assetsDir, "SHA256SUMS.txt"), sumsBuf);
  contents.set("SHA256SUMS.txt", sumsBuf);
  const allNames = [...names, "SHA256SUMS.txt"];

  function runCase(name, stateObj) {
    const caseDir = path.join(scratch, name);
    const binDir = path.join(caseDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const logFile = path.join(caseDir, "gh-calls.jsonl");
    const stateFile = path.join(caseDir, "state.json");
    fs.writeFileSync(stateFile, JSON.stringify(stateObj));
    const ghStub = path.join(binDir, "gh");
    fs.writeFileSync(ghStub, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
if (args[0] === "release" && args[1] === "view") {
  if (!state.exists) { process.stderr.write("release not found\\n"); process.exit(1); }
  process.stdout.write(JSON.stringify({ isDraft: state.isDraft, assets: state.assets }));
  process.exit(0);
}
if (args[0] === "release" && args[1] === "download") {
  const pat = args[args.indexOf("--pattern") + 1];
  const out = args[args.indexOf("--output") + 1];
  const data = state.downloads?.[pat];
  if (data === undefined) { process.stderr.write("asset not found\\n"); process.exit(1); }
  fs.writeFileSync(out, Buffer.from(data, "base64"));
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });
    const res = spawnSync(process.execPath, [publishScript, "--tag", tag, "--notes-file", notesFile, "--assets-dir", assetsDir], {
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
      encoding: "utf8",
    });
    const calls = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    return { res, calls };
  }

  // 1. No release: creates draft with all 5 assets, then publishes (--draft=false).
  const c1 = runCase("no-release", { exists: false });
  assert.equal(c1.res.status, 0, c1.res.stderr);
  assert.ok(c1.calls.some((a) => a[1] === "create" && a.includes("--draft") && a.includes("--verify-tag") && allNames.every((n) => a.some((x) => x.endsWith(n)))));
  assert.ok(c1.calls.some((a) => a[1] === "edit" && a.includes("--draft=false")));

  // 2. Draft exists: uploads all 5 assets and publishes (--draft=false).
  const c2 = runCase("draft", { exists: true, isDraft: true, assets: [{ name: names[0], digest: `sha256:${"0".repeat(64)}` }] });
  assert.equal(c2.res.status, 0, c2.res.stderr);
  assert.ok(c2.calls.some((a) => a[1] === "upload" && a.includes("--clobber") && allNames.every((n) => a.some((x) => x.endsWith(n)))));
  assert.ok(c2.calls.some((a) => a[1] === "edit" && a.includes("--draft=false")));

  // 3. Published completely with matching SHA-256 (mixing digest + download fallback): no upload, no edit.
  const c3 = runCase("published-complete", {
    exists: true,
    isDraft: false,
    assets: allNames.map((n, idx) => (idx === 0 ? { name: n } : { name: n, digest: `sha256:${sha(contents.get(n))}` })),
    downloads: { [allNames[0]]: contents.get(allNames[0]).toString("base64") },
  });
  assert.equal(c3.res.status, 0, c3.res.stderr);
  assert.equal(c3.calls.some((a) => a[1] === "upload" || a[1] === "create" || a[1] === "edit"), false, "complete published release must never be overwritten");
  assert.ok(c3.calls.some((a) => a[1] === "download" && a.includes(allNames[0])), "missing digest must fall back to downloading and hashing asset");

  // 4. Published partially: verifies present assets, uploads ONLY missing ones WITHOUT --clobber.
  const presentNames = allNames.slice(0, 3);
  const missingNames = allNames.slice(3);
  const c4 = runCase("published-partial", {
    exists: true,
    isDraft: false,
    assets: presentNames.map((n) => ({ name: n, digest: `sha256:${sha(contents.get(n))}` })),
  });
  assert.equal(c4.res.status, 0, c4.res.stderr);
  const uploadCall = c4.calls.find((a) => a[1] === "upload");
  assert.ok(uploadCall, "must upload missing assets");
  assert.equal(uploadCall.includes("--clobber"), false, "must NEVER pass --clobber on a published release");
  for (const m of missingNames) assert.ok(uploadCall.some((x) => x.endsWith(m)), `must upload missing ${m}`);
  for (const p of presentNames) assert.equal(uploadCall.some((x) => x.endsWith(p)), false, `must not re-upload present ${p}`);

  // 5. Published with SHA-256 mismatch: fails with error and never uploads or edits.
  const c5 = runCase("published-mismatch", {
    exists: true,
    isDraft: false,
    assets: [{ name: names[0], digest: `sha256:${"f".repeat(64)}` }],
  });
  assert.notEqual(c5.res.status, 0, "mismatched published asset must fail");
  assert.match(c5.res.stderr, /SHA-256 mismatch/);
  assert.equal(c5.calls.some((a) => a[1] === "upload" || a[1] === "edit"), false);

  // 6. Legacy published tag with 4 matching binaries and 4-line SHA256SUMS.txt (pre-pack release): succeeds cleanly with no upload/edit.
  const legacyBinaryNames = names.slice(0, 4);
  const legacySumsBuf = Buffer.from(`${legacyBinaryNames.map((n) => `${sha(contents.get(n))}  ${n}`).join("\n")}\n`);
  const c6 = runCase("published-legacy-4-line", {
    exists: true,
    isDraft: false,
    assets: [
      ...legacyBinaryNames.map((n) => ({ name: n, digest: `sha256:${sha(contents.get(n))}` })),
      { name: "SHA256SUMS.txt", digest: `sha256:${sha(legacySumsBuf)}` },
    ],
    downloads: { "SHA256SUMS.txt": legacySumsBuf.toString("base64") },
  });
  assert.equal(c6.res.status, 0, c6.res.stderr);
  assert.equal(c6.calls.some((a) => a[1] === "upload" || a[1] === "create" || a[1] === "edit"), false, "legacy published release must not be modified");

  // 7. Tampered 4-line SHA256SUMS.txt on legacy release must still fail.
  const badLegacySums = Buffer.from(`${legacyBinaryNames.map((n) => `${"0".repeat(64)}  ${n}`).join("\n")}\n`);
  const c7 = runCase("published-legacy-4-line-bad", {
    exists: true,
    isDraft: false,
    assets: [
      ...legacyBinaryNames.map((n) => ({ name: n, digest: `sha256:${sha(contents.get(n))}` })),
      { name: "SHA256SUMS.txt", digest: `sha256:${sha(badLegacySums)}` },
    ],
    downloads: { "SHA256SUMS.txt": badLegacySums.toString("base64") },
  });
  assert.notEqual(c7.res.status, 0, "tampered legacy 4-line SHA256SUMS.txt must fail");
  assert.match(c7.res.stderr, /SHA-256 mismatch/);
  assert.equal(c7.calls.some((a) => a[1] === "upload" || a[1] === "edit"), false);
});

test("MONO-1476: verify.mjs skips bin/mono and native parity explicitly without Blood locally (re-entering --rerun-failed), runs ordinary docs tests, fails in CI, and warms once", (t) => {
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

  // Instrument stub node to log invocations and observe MONO_REQUIRE_NATIVE_PARITY.
  const nodeCallsLog = path.join(scratch, "node-calls.log");
  const nodeBin = path.join(scratch, "bin", "node");
  fs.writeFileSync(nodeBin, `#!/bin/sh
printf 'req=%s args=%s\\n' "\${MONO_REQUIRE_NATIVE_PARITY:-0}" "$*" >> ${JSON.stringify(nodeCallsLog)}
if [ "\${MONO_REQUIRE_NATIVE_PARITY:-0}" = "1" ] && [ -z "\${MONO_BIN:-}" ]; then
  if ! command -v blood >/dev/null 2>&1 || ! blood --version >/dev/null 2>&1; then
    case "$*" in *docs-check.test.mjs*) echo "native check failed: blood unavailable" >&2; exit 1;; esac
  fi
fi
if [ -n "\${FAIL_ORDINARY_DOCS:-}" ]; then
  case "$*" in *docs-check.test.mjs*) echo "ordinary docs test failed" >&2; exit 1;; esac
fi
exit 0
`, { mode: 0o700 });

  // 1. Local without Blood and without MONO_BIN: runs ordinary docs tests, marks bin/mono AND native test steps SKIP + ok:false, and --rerun-failed re-runs them.
  const localReport = path.join(scratch, "local-no-blood.json");
  const localNoBlood = spawnSync(process.execPath, [verify, "--scope", "docs-only", "--report", localReport], { cwd: scratch, env: baseEnv, encoding: "utf8" });
  assert.equal(localNoBlood.status, 1, localNoBlood.stdout + localNoBlood.stderr);
  assert.match(localNoBlood.stdout, /SKIP bin\/mono read-budget \(skipped: blood compiler not found and MONO_BIN is not set\)/);
  assert.match(localNoBlood.stdout, /SKIP bin\/mono validate-workflow --fast \(skipped: blood compiler not found and MONO_BIN is not set\)/);
  assert.match(localNoBlood.stdout, /SKIP node --test docs check \(.*ordinary tests passed, native parity skipped/);
  assert.match(localNoBlood.stdout, /SKIP node --test wiki sync program \(.*ordinary tests passed, native parity skipped/);
  assert.match(localNoBlood.stdout, /Verification incomplete:.*4 skipped/);
  assert.doesNotMatch(localNoBlood.stdout, /Verification passed/);
  assert.match(fs.readFileSync(nodeCallsLog, "utf8"), /docs-check\.test\.mjs/, "ordinary docs tests must still execute when Blood is missing");

  const parsedLocal = JSON.parse(fs.readFileSync(localReport, "utf8"));
  for (const id of ["read-budget", "validate-workflow-fast", "docs-check-test", "wiki-sync"]) {
    const u = parsedLocal.units.find((entry) => entry.id === id);
    assert.equal(u.ok, false, `${id} must not be ok:true when native checks are skipped`);
  }

  // Ordinary Node test failure in docs-check-test must still report FAIL (never masked by SKIP).
  const ordFail = spawnSync(process.execPath, [verify, "--scope", "docs-only"], {
    cwd: scratch,
    env: { ...baseEnv, FAIL_ORDINARY_DOCS: "1" },
    encoding: "utf8",
  });
  assert.equal(ordFail.status, 1);
  assert.match(ordFail.stdout, /FAIL node --test docs check/);
  assert.match(ordFail.stdout, /ordinary docs test failed/);

  // Adding MONO_BIN and running --rerun-failed must re-run all skipped checks.
  const rerun = spawnSync(process.execPath, [verify, "--scope", "docs-only", "--rerun-failed", localReport], {
    cwd: scratch,
    env: { ...baseEnv, MONO_BIN: env.MONO_BIN },
    encoding: "utf8",
  });
  assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr);
  assert.match(rerun.stdout, /PASS bin\/mono read-budget/);
  assert.match(rerun.stdout, /PASS bin\/mono validate-workflow --fast/);
  assert.match(rerun.stdout, /PASS node --test docs check/);
  assert.match(rerun.stdout, /PASS node --test wiki sync program/);
  assert.match(rerun.stdout, /Verification passed \(4 checks, failed checks only\)\./);

  // 2. CI / --machine without Blood and without MONO_BIN (even without CI=true): fails bin/mono AND requires native checks.
  const ciReport = path.join(scratch, "ci-no-blood.json");
  const ciNoBlood = spawnSync(process.execPath, [verify, "--machine", "1/1", "--report", ciReport, "--scope", "docs-only"], {
    cwd: scratch,
    env: baseEnv,
    encoding: "utf8",
  });
  assert.equal(ciNoBlood.status, 1, ciNoBlood.stdout + ciNoBlood.stderr);
  assert.match(ciNoBlood.stdout, /FAIL bin\/mono read-budget \(blood compiler not found and MONO_BIN is not set \(required in CI\)\)/);
  assert.match(ciNoBlood.stdout, /FAIL bin\/mono validate-workflow --fast \(blood compiler not found and MONO_BIN is not set \(required in CI\)\)/);
  assert.match(ciNoBlood.stdout, /FAIL node --test docs check/);
  const parsedReport = JSON.parse(fs.readFileSync(ciReport, "utf8"));
  for (const id of ["read-budget", "validate-workflow-fast", "docs-check-test"]) {
    assert.equal(parsedReport.units.find((u) => u.id === id).ok, false, `CI must mark ${id} failed`);
  }

  // 3. Local with Blood available and MONO_BIN unset: pre-warms bin/mono ONCE before parallel workers start and requires parity.
  const fakeBloodDir = path.join(scratch, "fake-blood-bin");
  const xdgCache = path.join(scratch, "warm-xdg");
  const buildLog = path.join(scratch, "warm-blood.log");
  fs.mkdirSync(fakeBloodDir, { recursive: true });
  fs.mkdirSync(xdgCache, { recursive: true });
  fs.writeFileSync(path.join(fakeBloodDir, "blood"), `#!/bin/sh
set -eu
if [ "\${1:-}" = "--version" ]; then echo "blood 0.0.30"; exit 0; fi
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
  fs.writeFileSync(nodeCallsLog, "");
  const warmRun = spawnSync(process.execPath, [verify, "--scope", "docs-only"], { cwd: scratch, env: warmEnv, encoding: "utf8" });
  assert.equal(warmRun.status, 0, warmRun.stdout + warmRun.stderr);
  assert.match(warmRun.stdout, /PASS bin\/mono read-budget/);
  assert.match(warmRun.stdout, /PASS bin\/mono validate-workflow --fast/);
  assert.match(fs.readFileSync(nodeCallsLog, "utf8"), /req=1 args=.*docs-check\.test\.mjs/, "verify must set MONO_REQUIRE_NATIVE_PARITY=1 when Blood is available");
  const buildCount = fs.readFileSync(buildLog, "utf8").trim().split("\n").filter(Boolean).length;
  assert.equal(buildCount, 1, `expected single pre-warm blood build before parallel steps, got ${buildCount}`);

  // 4. Broken Blood (executable exists, --version exits 1) with an already-warmed dev cache:
  // verify.mjs must NOT treat Blood as available (no false-green PASS); it must report SKIP + Verification incomplete.
  const brokenBloodDir = path.join(scratch, "broken-blood-bin");
  fs.mkdirSync(brokenBloodDir, { recursive: true });
  fs.writeFileSync(path.join(brokenBloodDir, "blood"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const brokenReport = path.join(scratch, "broken-blood.json");
  const brokenEnv = {
    ...baseEnv,
    PATH: `${brokenBloodDir}${path.delimiter}${baseEnv.PATH}`,
    XDG_CACHE_HOME: xdgCache,
    MONO_VERIFY_JOBS: "2",
  };
  const brokenRun = spawnSync(process.execPath, [verify, "--scope", "docs-only", "--report", brokenReport], {
    cwd: scratch,
    env: brokenEnv,
    encoding: "utf8",
  });
  assert.equal(brokenRun.status, 1, brokenRun.stdout + brokenRun.stderr);
  assert.match(brokenRun.stdout, /SKIP bin\/mono read-budget/);
  assert.match(brokenRun.stdout, /SKIP bin\/mono validate-workflow --fast/);
  assert.match(brokenRun.stdout, /SKIP node --test docs check/);
  assert.match(brokenRun.stdout, /Verification incomplete:.*4 skipped/);
  assert.doesNotMatch(brokenRun.stdout, /Verification passed/);
  const parsedBroken = JSON.parse(fs.readFileSync(brokenReport, "utf8"));
  for (const id of ["read-budget", "validate-workflow-fast", "docs-check-test", "wiki-sync"]) {
    assert.equal(parsedBroken.units.find((entry) => entry.id === id).ok, false, `broken Blood must not mark ${id} ok:true`);
  }

  // 5. Sharded native test steps (delivery-runtime-1..8) must match by step.step, mark SKIP + ok:false without Blood, and re-enter --rerun-failed.
  const fullReport = path.join(scratch, "full-no-blood.json");
  const fullNoBlood = spawnSync(process.execPath, [verify, "--scope", "full", "--report", fullReport], { cwd: scratch, env: baseEnv, encoding: "utf8" });
  assert.equal(fullNoBlood.status, 1, fullNoBlood.stdout + fullNoBlood.stderr);
  const parsedFull = JSON.parse(fs.readFileSync(fullReport, "utf8"));
  for (let i = 1; i <= 8; i += 1) {
    const unit = parsedFull.units.find((entry) => entry.id === `delivery-runtime-${i}`);
    assert.ok(unit, `delivery-runtime-${i} missing from full report`);
    assert.equal(unit.ok, false, `delivery-runtime-${i} must not be ok:true when Blood and MONO_BIN are absent`);
    assert.equal(unit.skipped, true, `delivery-runtime-${i} must record skipped:true`);
  }
  const fullRerun = spawnSync(process.execPath, [verify, "--scope", "full", "--rerun-failed", fullReport], {
    cwd: scratch,
    env: { ...baseEnv, MONO_BIN: env.MONO_BIN },
    encoding: "utf8",
  });
  assert.equal(fullRerun.status, 0, fullRerun.stdout + fullRerun.stderr);
  assert.match(fullRerun.stdout, /PASS node --test delivery runtime fixtures \[1\/8\]/);
  assert.match(fullRerun.stdout, /PASS node --test delivery runtime fixtures \[8\/8\]/);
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
    "docs-check-test",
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
    assert.ok(p.units.length > 80, label);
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
  const expectedAgentLaunch = localFileConcurrency(os.availableParallelism(), Number(env.MONO_VERIFY_JOBS), 2);
  const expectedDelivery = localFileConcurrency(os.availableParallelism(), Number(env.MONO_VERIFY_JOBS), 19);
  const result = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n");
  const agentLaunchCall = calls.find((line) => line.includes("scripts/agent-launch.test.mjs"));
  const deliveryCall = calls.find((line) => line.includes("scripts/delivery-runtime.test.mjs"));
  const packCall = calls.find((line) => line.includes("scripts/pack-install.test.mjs"));
  assert.ok(agentLaunchCall?.includes(`--test-concurrency=${expectedAgentLaunch}`), agentLaunchCall);
  assert.ok(deliveryCall?.includes(`--test-concurrency=${expectedDelivery}`), deliveryCall);
  assert.ok(packCall && !packCall.includes("--test-concurrency="), packCall);
});

test("validate-workflow runs directly without spawning child validators", async (t) => {
  const { resolveNativeBin, REPO_ROOT } = await import("./mono-parity.mjs");
  const nativeEnv = resolveNativeBin({ label: "verify-plan" });
  if (!nativeEnv.bin) { t.skip(nativeEnv.skipReason); return; }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-validator-nospawn-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const log = path.join(scratch, "spawn.log");
  for (const name of ["node", "mono", "blood"]) {
    fs.writeFileSync(path.join(scratch, name), `#!/bin/sh\necho "SPAWN ${name} $*" >> ${JSON.stringify(log)}\nexit 77\n`, { mode: 0o755 });
  }
  const directBin = process.env.MONO_BIN ? path.resolve(process.env.MONO_BIN) : null;
  const result = directBin
    ? spawnSync(directBin, ["validate-workflow", "--full", "--root", REPO_ROOT], {
      cwd: REPO_ROOT,
      env: { PATH: scratch, HOME: scratch, MONO_PACK_ROOT: REPO_ROOT },
      encoding: "utf8",
    })
    : spawnSync(nativeEnv.bin, ["validate-workflow", "--full", "--root", REPO_ROOT], {
      cwd: REPO_ROOT,
      env: { ...process.env, PATH: `${scratch}${path.delimiter}${process.env.PATH}`, MONO_PACK_ROOT: REPO_ROOT },
      encoding: "utf8",
    });
  assert.equal(fs.existsSync(log), false);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("MONO-1073: bin/mono validate-workflow --fast runs static and structural checks in seconds without heavy fixtures", async (t) => {
  const { envWithoutPackRoot, resolveNativeBin, REPO_ROOT } = await import("./mono-parity.mjs");
  const nativeEnv = resolveNativeBin({ label: "verify-plan" });
  if (!nativeEnv.bin) { t.skip(nativeEnv.skipReason); return; }
  const env = envWithoutPackRoot();
  delete env.MONO_TEST_SHARD;
  delete env.MONO_TEST_SHARD_REPORT;
  delete env.MONO_SECTION_TIMINGS;
  const started = Date.now();
  const result = spawnSync(nativeEnv.bin, ["validate-workflow", "--fast"], { cwd: REPO_ROOT, env, encoding: "utf8" });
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

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { decide, partNames } from "./ci-wait-parts.mjs";

const verify = fileURLToPath(new URL("./verify.mjs", import.meta.url));
const SHA = "0123456789abcdef0123456789abcdef01234567";

// Fixture executables stand in for the suites: `node` passes unless its
// arguments name the failing check, `git rev-parse HEAD` answers a fixed SHA.
function fixture(t, { failing = null, sha = SHA } = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-verify-plan-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const bin = path.join(scratch, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "node"), `#!/bin/sh\n${failing ? `case "$*" in *${failing}*) echo "fixture failure" >&2; exit 1;; esac\n` : ""}exit 0\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nif [ "$1" = rev-parse ]; then echo ${sha}; fi\nexit 0\n`, { mode: 0o700 });
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TMPDIR: scratch, MONO_VERIFY_JOBS: "2" };
  delete env.GITHUB_BASE_REF;
  const run = (...args) => spawnSync(process.execPath, [verify, ...args], { env, encoding: "utf8" });
  return { scratch, env, run };
}

const listPlan = (run, machines) => JSON.parse(run("--list", "--machines", String(machines)).stdout);

test("the plan puts every check on exactly one machine and is stable", (t) => {
  const { run } = fixture(t);
  const whole = listPlan(run, 1);
  assert.ok(whole.units.length > 20, "the plan lists the checks");
  const splits = new Map([3, 4, 6, 40].map((machines) => [machines, listPlan(run, machines)]));
  for (const [machines, split] of splits) {
    assert.deepEqual(split.units.map((unit) => unit.id).sort(), whole.units.map((unit) => unit.id).sort());
    assert.ok(split.units.every((unit) => Number.isInteger(unit.machine) && unit.machine >= 1 && unit.machine <= machines));
  }
  assert.equal(listPlan(run, 6).digest, splits.get(6).digest, "same code and count give the same plan");
  assert.notEqual(splits.get(3).digest, splits.get(4).digest);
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
  const machine = plan.units.find((unit) => unit.id === "deploy").machine;
  const report = path.join(scratch, "part.json");
  const result = run("--machine", `${machine}/2`, "--report", report);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /FAIL node --test deploy/);
  assert.match(result.stdout, /fixture failure/);
  assert.equal(JSON.parse(fs.readFileSync(report, "utf8")).units.find((unit) => unit.id === "deploy").ok, false);
});

test("the final job waits for every part and stops on the first red, cancelled, skipped or missing one", () => {
  const job = (name, status, conclusion = null) => ({ name, status, conclusion });
  assert.deepEqual(partNames(2), ["verify 1/2", "verify 2/2"]);
  assert.equal(decide([job("validate", "in_progress")], 2).state, "pending");
  assert.equal(decide([job("validate", "in_progress"), job("verify 1/2", "completed", "success"), job("verify 2/2", "in_progress")], 2).state, "pending");
  assert.equal(decide([job("validate", "in_progress"), job("verify 1/2", "completed", "success"), job("verify 2/2", "completed", "success")], 2).state, "done");
  for (const conclusion of ["failure", "cancelled", "skipped", "timed_out", null]) {
    const verdict = decide([job("validate", "in_progress"), job("verify 1/2", "in_progress"), job("verify 2/2", "completed", conclusion)], 2);
    assert.equal(verdict.state, "failed", String(conclusion));
  }
  const missing = decide([job("validate", "in_progress"), job("verify 1/2", "completed", "success")], 2);
  assert.deepEqual(missing, { state: "failed", reasons: ["verify 2/2: missing from the run"] });
  assert.equal(decide([job("validate", "in_progress"), job("verify 1/2", "completed", "success"), job("verify 2/2", "completed", "success"), job("verify 3/3", "completed", "success")], 2).state, "failed");
  assert.equal(decide([job("validate", "in_progress"), job("verify 1/2", "completed", "success"), job("verify 1/2", "completed", "success"), job("verify 2/2", "completed", "success")], 2).state, "failed");
});

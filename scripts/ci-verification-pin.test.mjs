import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test, { atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { packLayout, readJson } from "./runtime.mjs";
import { deliveryConfig, validateCiVerification } from "./settings.mjs";
import { ciVerificationTargetRefusal } from "./deploy-config.mjs";
import { validateConfig } from "./project-config.mjs";
import { settingsCheck, settingsChoose } from "./settings-check.mjs";
import { effectivePins, sha256File, unfinishedCiPinnedAttempts } from "./orchestrator/command-state.mjs";
import { dispatchDeliveryPins } from "./orchestrator/dispatch.mjs";
import { validatePreapplyDelivery, validateWorktreeDelivery } from "./orchestrator/preapply.mjs";
import {
  publishPackRelease,
  releaseVerificationFile,
  releaseVerificationRequired,
  RELEASE_VERIFICATION_CONTEXT,
} from "./pack-release.mjs";

process.env.MONO_LOGIN_PROBE_BIN ??= new URL("./test-fixtures/fake-login-probe.mjs", import.meta.url).pathname;

const PACK_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const PACK_IDENTITY = packLayout(PACK_ROOT).identity();
const VERIFY_CMD = { command: "node", args: ["scripts/verify.mjs"] };
const CI_OPT = { check: "validate", waitSec: 900 };
const LOCAL_TARGET = { kind: "local", command: "node local.mjs", check: "node health.mjs" };
const COMMAND_TARGET = { kind: "command", command: "node release.mjs", check: "node health.mjs" };
const VERCEL_TARGET = { kind: "vercel", domain: "app.example.com", team: "team_demo", check: "node health.mjs" };
const NONE_TARGET = { kind: "none", reason: "mobile app released via store" };

const sha256 = text => crypto.createHash("sha256").update(text).digest("hex");

function baseProductConfig({ targets, releaseVerification = true, ciVerification = CI_OPT, verification = VERIFY_CMD, extra = {} } = {}) {
  const delivery = { releaseVerification, ...(ciVerification !== undefined ? { ciVerification } : {}) };
  const dispatch = verification ? { verification } : {};
  return {
    schemaVersion: 1,
    projectName: "Probe Product",
    linearTeam: "Mono",
    languages: { linear: "Russian", repo: "English" },
    ...(targets !== undefined ? { deploy: { targets } } : {}),
    orchestration: {
      ...(Object.keys(dispatch).length ? { dispatch } : {}),
      delivery,
    },
    ...extra,
  };
}

function makeGitRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-ci-pin-"));
  const repo = path.join(dir, "repo");
  const root = path.join(dir, "state");
  const home = path.join(dir, "home");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: home,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/example/mono.git");
  const commitConfig = (version, config, { tag = false } = {}) => {
    fs.writeFileSync(path.join(repo, "VERSION"), `${version}\n`);
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    atomicJson(path.join(repo, ".agents/mono-workflow.config.json"), config);
    git("add", "VERSION", ".agents/mono-workflow.config.json");
    git("commit", "-qm", `v${version}`);
    const sha = git("rev-parse", "HEAD");
    const tree = git("rev-parse", "HEAD^{tree}");
    if (tag) git("tag", `v${version}`, sha);
    return { sha, tree, tag: `v${version}`, version };
  };
  return { dir, repo, root, home, env, git, commitConfig };
}

function writeAttemptFixture({ root, repo, issue, attempt, head, ciVerification, landed = false, repoSlug = "example/mono" }) {
  const worktree = path.join(root, "worktrees", issue);
  const dispatchDir = path.join(root, "dispatch", `${issue}-a${attempt}`);
  const evidenceRoot = path.join(root, "evidence");
  const configFile = path.join(repo, ".agents/mono-workflow.config.json");
  fs.mkdirSync(worktree, { recursive: true });
  fs.mkdirSync(dispatchDir, { recursive: true });
  fs.mkdirSync(evidenceRoot, { recursive: true });
  const realWorktree = fs.realpathSync(worktree);
  const pinsFile = path.join(dispatchDir, "pins.json");
  const pins = {
    worktree: realWorktree, branch: `mono/${issue.toLowerCase()}`, base: "a".repeat(40), baseRef: "origin/main",
    packRoot: PACK_ROOT, skillsRoot: PACK_ROOT, ...PACK_IDENTITY,
    product: "probe-product", root, evidenceRoot, verification: VERIFY_CMD,
    risk: "standard", critical: null, afk: true, openDecisions: 0,
    workerWritableRoots: [realWorktree], packageKind: "project-first",
    idea: { path: dispatchDir, projectId: null, recordId: null, fingerprint: "fp", digest: "dg", artifactDigest: "ad", verdict: "pass" },
    ...(ciVerification ? { ciVerification } : {}),
  };
  atomicJson(pinsFile, pins);
  const digest = sha256File(pinsFile);
  const entry = {
    issue, attempt, stage: "mono-deliver", worktree: realWorktree, config: configFile,
    packRoot: PACK_ROOT, ...PACK_IDENTITY,
    pid: landed ? 999999 : process.pid,
    procStart: landed ? "old-start" : undefined,
    thread_id: `thread-${issue}-a${attempt}`,
    spawned_at: new Date(Date.now() - 60_000).toISOString(),
    workerWritableRoots: [realWorktree],
    pins: { file: pinsFile, digest },
  };
  const workersFile = path.join(root, "workers.json");
  const workers = fs.existsSync(workersFile) ? readJson(workersFile) : {};
  workers[issue] = entry;
  atomicJson(workersFile, workers);
  if (landed) {
    const baseReport = {
      issue, attempt, stage: "mono-deliver", kind: "phase",
      packRoot: PACK_ROOT, ...PACK_IDENTITY,
      publishedAt: new Date(Date.now() - 10_000).toISOString(),
    };
    const cert = `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: https://github.com/${repoSlug}/pull/12`;
    atomicJson(path.join(root, "reports", `${issue}-phase-code.json`), {
      ...baseReport, phase: "code", sequence: 1, status: "green", head,
      capsule: { phase: "code", head, decisions: [], writable_roots: [realWorktree] },
    });
    atomicJson(path.join(root, "reports", `${issue}-phase-preflight.json`), {
      ...baseReport, phase: "preflight", sequence: 2, status: "green", head,
      capsule: { phase: "preflight", head, decisions: [], writable_roots: [realWorktree] },
    });
    atomicJson(path.join(root, "reports", `${issue}-phase-ship.json`), {
      ...baseReport, phase: "ship", sequence: 3, status: "green", head, certificate: cert,
      capsule: { phase: "ship", head, decisions: [], writable_roots: [realWorktree] },
    });
    atomicJson(path.join(root, "landing/pending-install.json"), [{
      issue, attempt, repo: repoSlug, pr: 12, head, mergeSha: "b".repeat(40), mergedAt: new Date(Date.now() - 5_000).toISOString(),
    }]);
  }
  return { entry, pinsFile, digest };
}

test("MONO-883 U6: ciVerification accepts pack/local (+none) with releaseVerification and refuses vercel, none-only, or disabled releaseVerification", () => {
  for (const [label, targets] of [
    ["pack", [{ kind: "pack" }]],
    ["local", [LOCAL_TARGET]],
    ["command", [COMMAND_TARGET]],
    ["pack + none", [{ kind: "pack" }, NONE_TARGET]],
    ["local + none", [LOCAL_TARGET, NONE_TARGET]],
    ["command + none", [COMMAND_TARGET, NONE_TARGET]],
  ]) {
    const cfg = baseProductConfig({ targets });
    assert.deepEqual(deliveryConfig(cfg).ciVerification, CI_OPT, label);
    assert.equal(ciVerificationTargetRefusal(cfg.deploy), null, label);
    const failures = [];
    validateConfig(cfg, failures);
    assert.deepEqual(failures, [], `${label}: ${failures.join("; ")}`);
  }

  for (const [label, cfg, pattern] of [
    ["without releaseVerification", baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: false }), /releaseVerification: true/],
    ["vercel only", baseProductConfig({ targets: [VERCEL_TARGET] }), /vercel/],
    ["pack + vercel", baseProductConfig({ targets: [{ kind: "pack" }, VERCEL_TARGET] }), /vercel/],
    ["local + vercel", baseProductConfig({ targets: [LOCAL_TARGET, VERCEL_TARGET] }), /vercel/],
    ["command + vercel", baseProductConfig({ targets: [COMMAND_TARGET, VERCEL_TARGET] }), /vercel/],
    ["none only", baseProductConfig({ targets: [NONE_TARGET] }), /none недостаточно|хотя бы одну/],
    ["missing deploy", baseProductConfig({ targets: undefined }), /deploy\.targets/],
    ["extra field", baseProductConfig({ targets: [{ kind: "pack" }], ciVerification: { check: "validate", waitSec: 900, extra: 1 } }), /may only contain/],
    ["blank check", baseProductConfig({ targets: [{ kind: "pack" }], ciVerification: { check: " ", waitSec: 900 } }), /\.check/],
    ["non-positive waitSec", baseProductConfig({ targets: [{ kind: "pack" }], ciVerification: { check: "validate", waitSec: 0 } }), /\.waitSec/],
  ]) {
    assert.throws(() => deliveryConfig(cfg), pattern, label);
    const failures = [];
    validateConfig(cfg, failures);
    assert.ok(failures.some(line => pattern.test(line)), `${label}: expected ${pattern}, got ${failures.join("; ")}`);
  }

  assert.equal(validateCiVerification(undefined), null);
  assert.equal(validateCiVerification(null), null);
});

test("MONO-883 U6: Notes and Shop config shapes without new keys behave identically to before", async t => {
  const notes = {
    schemaVersion: 1,
    projectName: "Notes",
    linearTeam: "Notes",
    languages: { linear: "Russian", repo: "English" },
    deploy: { targets: [LOCAL_TARGET, NONE_TARGET] },
    orchestration: { delivery: { evidenceLimitSec: 5400 } },
    qa: { beforeMerge: false },
  };
  const shop = {
    schemaVersion: 1,
    projectName: "Shop",
    linearTeam: "Shop",
    languages: { linear: "Russian", repo: "English" },
    deploy: { targets: [VERCEL_TARGET, NONE_TARGET] },
    orchestration: { delivery: { evidenceLimitSec: 6000 } },
    qa: { beforeMerge: false },
  };

  for (const [name, cfg] of [["Notes", notes], ["Shop", shop]]) {
    const d = deliveryConfig(cfg);
    assert.equal(d.releaseVerification, false, name);
    assert.equal(d.ciVerification, null, name);
    const failures = [];
    validateConfig(cfg, failures);
    assert.deepEqual(failures, [], `${name}: ${failures.join("; ")}`);

    const f = makeGitRepo(t);
    f.commitConfig("1.0.0", cfg);
    const check = await settingsCheck({
      repo: f.repo, root: f.root, home: f.home, env: f.env, roles: [],
      host: { delivery: () => ({ ok: true }) },
    });
    assert.deepEqual(check.errors, [], `${name}: ${check.errors.join("; ")}`);
  }
});

test("MONO-883 U6: attempt pins ciVerification from BASE; disabling CI affects only new attempts while in-flight keeps pin", async t => {
  const f = makeGitRepo(t);
  const withCi = baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: true, ciVerification: CI_OPT, extra: { qa: { beforeMerge: false } } });
  const withoutCi = baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: true, ciVerification: null, extra: { qa: { beforeMerge: false } } });
  const head = "c".repeat(40);

  // Attempt 1 launched while BASE has ciVerification enabled -> dispatch pins ciVerification.
  f.commitConfig("1.0.0", withCi);
  const a1Pins = dispatchDeliveryPins(withCi);
  assert.deepEqual(a1Pins, { ciVerification: CI_OPT });
  const a1 = writeAttemptFixture({ root: f.root, repo: f.repo, issue: "MONO-901", attempt: 1, head, ciVerification: a1Pins.ciVerification });
  assert.deepEqual(effectivePins(a1.entry).ciVerification, CI_OPT);

  // Turn off ciVerification on BASE -> new attempt 2 gets no ciVerification pin; in-flight attempt 1 retains its pin.
  f.commitConfig("1.0.1", withoutCi);
  const a2Pins = dispatchDeliveryPins(withoutCi);
  assert.deepEqual(a2Pins, {});
  const a2 = writeAttemptFixture({ root: f.root, repo: f.repo, issue: "MONO-902", attempt: 1, head, ciVerification: a2Pins.ciVerification });
  assert.equal(effectivePins(a2.entry).ciVerification, undefined);
  assert.deepEqual(effectivePins(a1.entry).ciVerification, CI_OPT);
});

test("MONO-883 U6/U15 rollback end-to-end: disabling releaseVerification is refused while CI or CI-pinned attempt is active, then allowed once landed while next release still requires previous-release status", async t => {
  const f = makeGitRepo(t);
  const head = "d".repeat(40);
  const cfgCiOn = baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: true, ciVerification: CI_OPT, extra: { qa: { beforeMerge: false } } });
  const cfgCiOff = baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: true, ciVerification: null, extra: { qa: { beforeMerge: false } } });
  const cfgReleaseOff = baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: false, ciVerification: null, extra: { qa: { beforeMerge: false } } });
  const preapplyManifestFor = cfg => {
    const bytes = JSON.stringify(cfg, null, 2) + "\n";
    return { entries: [{ path: ".agents/mono-workflow.config.json", sha256: sha256(bytes), bytes }] };
  };

  // 1. Turning off releaseVerification while BASE still has ciVerification enabled is refused by preapply even if new bytes clear ciVerification too.
  assert.throws(
    () => validatePreapplyDelivery(preapplyManifestFor(cfgReleaseOff), { baseConfig: cfgCiOn, root: f.root }),
    /при включённом ciVerification на BASE/,
  );

  // 2. Turning off CI while keeping releaseVerification: true is allowed (rollback step 1).
  assert.doesNotThrow(() => validatePreapplyDelivery(preapplyManifestFor(cfgCiOff), { baseConfig: cfgCiOn, root: f.root }));

  // 3. v1.0.0 released with releaseVerification: true (published on GitHub).
  const r10 = f.commitConfig("1.0.0", cfgCiOff, { tag: true });
  // An active attempt with ciVerification pin is still in flight.
  writeAttemptFixture({ root: f.root, repo: f.repo, issue: "MONO-910", attempt: 1, head, ciVerification: CI_OPT, landed: false });
  assert.equal(unfinishedCiPinnedAttempts(f.root).length, 1);

  // 4. With CI off on BASE but unfinished CI-pinned attempt active:
  //    (a) preapply refuses bytes disabling releaseVerification;
  assert.throws(
    () => validatePreapplyDelivery(preapplyManifestFor(cfgReleaseOff), { baseConfig: cfgCiOff, root: f.root }),
    /незавершённые попытки с пином CI \(MONO-910 a1\)/,
  );

  //    (b) settingsCheck refuses config disabling releaseVerification;
  const r11 = f.commitConfig("1.1.0", cfgReleaseOff, { tag: true });
  const checkBlocked = await settingsCheck({
    repo: f.repo, root: f.root, home: f.home, env: f.env, roles: [],
    host: { delivery: () => ({ ok: true }) },
  });
  assert.ok(checkBlocked.errors.some(line => /незавершённые попытки с пином CI \(MONO-910 a1\)/.test(line)), checkBlocked.errors.join("; "));

  //    (c) publishPackRelease & releaseVerificationRequired treat releaseVerification as enabled and state the reason (even with no prior published releases!).
  const ghEmpty = args => {
    if (args.some(arg => arg.startsWith("repos/example/mono/releases"))) return JSON.stringify([[]]);
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  const reqActive = releaseVerificationRequired({ repo: f.repo, tag: "v1.1.0", commit: r11.sha, root: f.root, githubRepo: "example/mono", gh: ghEmpty, env: f.env });
  assert.equal(reqActive.required, true);
  assert.match(reqActive.reason, /незавершённые попытки с пином CI \(MONO-910 a1\)/);
  assert.throws(
    () => publishPackRelease({ root: f.root, repo: f.repo, tag: "v1.1.0", commit: r11.sha, githubRepo: "example/mono", push: false, gh: ghEmpty, env: f.env }),
    /незавершённые попытки с пином CI \(MONO-910 a1\)/,
  );

  //    (d) pack-install.mjs also treats releaseVerification as enabled and names the unfinished CI-pinned attempt.
  const binDir = path.join(f.dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "gh"), `#!/usr/bin/env node\nconst a=process.argv.slice(2);if(a.some(x=>x.includes('/releases')))console.log('[[]]');else if(a.some(x=>x.includes('/status')))console.log(JSON.stringify({statuses:[]}));else process.exit(1);\n`);
  fs.chmodSync(path.join(binDir, "gh"), 0o755);
  atomicJson(path.join(f.root, "control.json"), { state: "idle" });
  const installAttempt = spawnSync(process.execPath, [
    path.join(PACK_ROOT, "scripts/pack-install.mjs"),
    "--repo", f.repo, "--tag", "v1.1.0", "--root", f.root,
    "--config", path.join(f.repo, ".agents/mono-workflow.config.json"),
    "--issue", "MONO-911", "--profile", path.join(f.home, ".claude"),
  ], { env: { ...f.env, PATH: `${binDir}:${f.env.PATH}` }, encoding: "utf8" });
  // Must stop before replacing files (either waiting on active worker or refusing release verification); check direct admission helper via releaseVerificationRequired + pack-install CLI with --antigravity-only:
  assert.notEqual(installAttempt.status, 0);
  // Check installAntigravity path (which invokes checkPackReleaseVerification directly without waiting on Claude profiles):
  fs.writeFileSync(path.join(binDir, "agy"), `#!/usr/bin/env node\nconsole.log('[]');\n`);
  fs.chmodSync(path.join(binDir, "agy"), 0o755);
  const agyAttempt = spawnSync(process.execPath, [
    path.join(PACK_ROOT, "scripts/pack-install.mjs"),
    "--repo", f.repo, "--tag", "v1.1.0", "--root", f.root,
    "--config", path.join(f.repo, ".agents/mono-workflow.config.json"),
    "--antigravity-only",
  ], { env: { ...f.env, PATH: `${binDir}:${f.env.PATH}` }, encoding: "utf8" });
  assert.notEqual(agyAttempt.status, 0);
  assert.match(agyAttempt.stdout + agyAttempt.stderr, /незавершённые попытки с пином CI \(MONO-910 a1\)/);

  // 5. Once the CI-pinned attempt lands, disabling releaseVerification passes in preapply & settingsCheck,
  //    AND the next release (v1.1.0) still requires release verification because v1.0.0 had it enabled.
  writeAttemptFixture({ root: f.root, repo: f.repo, issue: "MONO-910", attempt: 1, head, ciVerification: CI_OPT, landed: true });
  assert.deepEqual(unfinishedCiPinnedAttempts(f.root), []);
  assert.doesNotThrow(() => validatePreapplyDelivery(preapplyManifestFor(cfgReleaseOff), { baseConfig: cfgCiOff, root: f.root }));
  const checkUnblocked = await settingsCheck({
    repo: f.repo, root: f.root, home: f.home, env: f.env, roles: [],
    host: { delivery: () => ({ ok: true }) },
  });
  assert.deepEqual(checkUnblocked.errors, [], checkUnblocked.errors.join("; "));

  const ghWithPrev10 = args => {
    if (args.some(arg => arg.startsWith("repos/example/mono/releases"))) return JSON.stringify([[{ tag_name: "v1.0.0", draft: false }]]);
    if (args.includes(`repos/example/mono/statuses/${r11.sha}`)) return JSON.stringify({ context: RELEASE_VERIFICATION_CONTEXT, state: "success", id: 1 });
    if (args.includes(`repos/example/mono/commits/${r11.sha}/status`)) return JSON.stringify({ statuses: [{ context: RELEASE_VERIFICATION_CONTEXT, state: "success", id: 1, updated_at: "2026-12-20T00:00:00Z" }] });
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  const reqAfterLand = releaseVerificationRequired({ repo: f.repo, tag: "v1.1.0", commit: r11.sha, root: f.root, githubRepo: "example/mono", gh: ghWithPrev10, env: f.env });
  assert.equal(reqAfterLand.required, true);
  assert.match(reqAfterLand.reason, /предыдущем выпуске v1\.0\.0/);
  assert.throws(
    () => publishPackRelease({ root: f.root, repo: f.repo, tag: "v1.1.0", commit: r11.sha, githubRepo: "example/mono", push: false, gh: ghWithPrev10, env: f.env }),
    /предыдущем выпуске v1\.0\.0/,
  );

  // Writing valid green record for v1.1.0 lets publish succeed and post status.
  atomicJson(releaseVerificationFile(f.root, r11.tree), {
    tree: r11.tree, commit: r11.sha, command: VERIFY_CMD.command, args: VERIFY_CMD.args,
    result: "green", failed: [], startedAt: "2026-12-20T00:00:00Z", finishedAt: "2026-12-20T00:01:00Z", history: [],
  });
  const published = publishPackRelease({ root: f.root, repo: f.repo, tag: "v1.1.0", commit: r11.sha, githubRepo: "example/mono", push: false, gh: ghWithPrev10, env: f.env });
  assert.equal(published.ok, true);
  assert.equal(published.statusPosted, true);
});

test("MONO-883 regression(1): settingsChoose refuses disabling releaseVerification or switching to vercel while ciVerification is enabled or CI-pinned attempts are unfinished", async t => {
  const f = makeGitRepo(t);
  const head = "e".repeat(40);
  const cfgCiOn = baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: true, ciVerification: CI_OPT, extra: { qa: { beforeMerge: false } } });
  f.commitConfig("1.0.0", cfgCiOn);

  // Even with an empty worker registry, disabling ciVerification and releaseVerification in one settingsChoose write is refused.
  await assert.rejects(
    () => settingsChoose({
      repo: f.repo, root: f.root, home: f.home, env: f.env,
      values: { "orchestration.delivery.ciVerification": null, "orchestration.delivery.releaseVerification": false },
      host: { delivery: () => ({ ok: true }) },
    }),
    /нельзя выключать orchestration\.delivery\.releaseVerification, пока включён orchestration\.delivery\.ciVerification/,
  );

  // Switching deploy.targets to vercel while disabling ciVerification in the same write is also refused.
  await assert.rejects(
    () => settingsChoose({
      repo: f.repo, root: f.root, home: f.home, env: f.env,
      values: { "orchestration.delivery.ciVerification": null, "deploy.targets": [VERCEL_TARGET] },
      host: { delivery: () => ({ ok: true }) },
    }),
    /нельзя менять deploy\.targets на несовместимые с CI, пока включён orchestration\.delivery\.ciVerification/,
  );

  // Rollback step 1: turning off ciVerification alone (keeping releaseVerification: true and pack target) succeeds.
  await settingsChoose({
    repo: f.repo, root: f.root, home: f.home, env: f.env,
    values: { "orchestration.delivery.ciVerification": null },
    host: { delivery: () => ({ ok: true }) },
  });
  const afterStep1 = readJson(path.join(f.repo, ".agents/mono-workflow.config.json"));
  assert.equal(afterStep1.orchestration.delivery.ciVerification, null);
  assert.equal(afterStep1.orchestration.delivery.releaseVerification, true);

  // With an unfinished CI-pinned attempt, both disabling releaseVerification and switching deploy.targets to vercel are refused.
  writeAttemptFixture({ root: f.root, repo: f.repo, issue: "MONO-920", attempt: 1, head, ciVerification: CI_OPT, landed: false });
  await assert.rejects(
    () => settingsChoose({
      repo: f.repo, root: f.root, home: f.home, env: f.env,
      values: { "orchestration.delivery.releaseVerification": false },
      host: { delivery: () => ({ ok: true }) },
    }),
    /незавершённые попытки с пином CI \(MONO-920 a1\)/,
  );
  await assert.rejects(
    () => settingsChoose({
      repo: f.repo, root: f.root, home: f.home, env: f.env,
      values: { "deploy.targets": [VERCEL_TARGET] },
      host: { delivery: () => ({ ok: true }) },
    }),
    /нельзя менять deploy\.targets.*незавершённые попытки с пином CI \(MONO-920 a1\)/,
  );

  // Once the CI-pinned attempt lands, both changes succeed.
  writeAttemptFixture({ root: f.root, repo: f.repo, issue: "MONO-920", attempt: 1, head, ciVerification: CI_OPT, landed: true });
  await settingsChoose({
    repo: f.repo, root: f.root, home: f.home, env: f.env,
    values: { "orchestration.delivery.releaseVerification": false, "deploy.targets": [VERCEL_TARGET] },
    host: { delivery: () => ({ ok: true }) },
  });
  const afterStep2 = readJson(path.join(f.repo, ".agents/mono-workflow.config.json"));
  assert.equal(afterStep2.orchestration.delivery.releaseVerification, false);
  assert.deepEqual(afterStep2.deploy.targets, [VERCEL_TARGET]);
});

test("MONO-883 regression(2): preapply and settingsCheck refuse switching deploy.targets to vercel while CI is enabled on BASE or CI-pinned attempts are unfinished", async t => {
  const f = makeGitRepo(t);
  const head = "f".repeat(40);
  const cfgCiOn = baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: true, ciVerification: CI_OPT, extra: { qa: { beforeMerge: false } } });
  const cfgCiOff = baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: true, ciVerification: null, extra: { qa: { beforeMerge: false } } });
  const cfgVercel = baseProductConfig({ targets: [VERCEL_TARGET], releaseVerification: true, ciVerification: null, extra: { qa: { beforeMerge: false } } });
  const preapplyManifestFor = cfg => {
    const bytes = JSON.stringify(cfg, null, 2) + "\n";
    return { entries: [{ path: ".agents/mono-workflow.config.json", sha256: sha256(bytes), bytes }] };
  };

  // BASE has pack + CI enabled -> preapply disables CI and switches deploy.targets to vercel while keeping releaseVerification: true -> refused.
  assert.throws(
    () => validatePreapplyDelivery(preapplyManifestFor(cfgVercel), { baseConfig: cfgCiOn, root: f.root }),
    /нельзя менять deploy\.targets на несовместимые с CI при включённом ciVerification на BASE/,
  );

  // BASE has CI off, but unfinished CI-pinned attempt exists -> switching deploy.targets to vercel is refused in preapply and settingsCheck.
  writeAttemptFixture({ root: f.root, repo: f.repo, issue: "MONO-921", attempt: 1, head, ciVerification: CI_OPT, landed: false });
  assert.throws(
    () => validatePreapplyDelivery(preapplyManifestFor(cfgVercel), { baseConfig: cfgCiOff, root: f.root }),
    /нельзя менять deploy\.targets.*незавершённые попытки с пином CI \(MONO-921 a1\)/,
  );
  f.commitConfig("1.0.0", cfgVercel);
  const check = await settingsCheck({
    repo: f.repo, root: f.root, home: f.home, env: f.env, roles: [],
    host: { delivery: () => ({ ok: true }) },
  });
  assert.ok(check.errors.some(line => /нельзя менять deploy\.targets.*MONO-921 a1/.test(line)), check.errors.join("; "));
});

test("MONO-883 regression(3): validateWorktreeDelivery catches preapplied releaseVerification disable or config removal after a concurrent CI-pinned attempt registers", t => {
  const f = makeGitRepo(t);
  const head = "1".repeat(40);
  const cfgCiOn = baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: true, ciVerification: CI_OPT, extra: { qa: { beforeMerge: false } } });
  const cfgCiOff = baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: true, ciVerification: null, extra: { qa: { beforeMerge: false } } });
  const cfgReleaseOff = baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: false, ciVerification: null, extra: { qa: { beforeMerge: false } } });

  // BASE has CI off + releaseVerification: true; branch preapplies releaseVerification: false.
  const base = f.commitConfig("1.0.0", cfgCiOff);
  f.commitConfig("1.0.1", cfgReleaseOff);
  assert.doesNotThrow(() => validateWorktreeDelivery(f.repo, base.sha, { root: f.root }));

  // Concurrent CI-pinned attempt registers before spawn acquires launch.lock -> direct retry check refuses.
  writeAttemptFixture({ root: f.root, repo: f.repo, issue: "MONO-930", attempt: 1, head, ciVerification: CI_OPT, landed: false });
  assert.throws(
    () => validateWorktreeDelivery(f.repo, base.sha, { root: f.root }),
    /незавершённые попытки с пином CI \(MONO-930 a1\)/,
  );

  // Removing .agents/mono-workflow.config.json in worktree when BASE has ciVerification enabled is also refused.
  const ciBase = f.commitConfig("1.0.2", cfgCiOn);
  fs.rmSync(path.join(f.repo, ".agents/mono-workflow.config.json"));
  assert.throws(
    () => validateWorktreeDelivery(f.repo, ciBase.sha, { root: f.root }),
    /при включённом ciVerification на BASE/,
  );
});

test("MONO-1253: settings are guarded under both names, and a new file beside the old one is no way around it", t => {
  const f = makeGitRepo(t), names = [".agents/mono.config.json", ".agents/mono-workflow.config.json"];
  const on = baseProductConfig({ targets: [{ kind: "pack" }] });
  const off = baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: false, ciVerification: null });
  const bytes = config => JSON.stringify(config) + "\n", refused = /при включённом ciVerification на BASE/;
  for (const name of names) assert.throws(() => validatePreapplyDelivery({ entries: [{ path: name, bytes: bytes(off) }] }, { baseConfig: on, root: f.root }), refused);
  assert.throws(() => validatePreapplyDelivery({ entries: [{ path: names[0], bytes: bytes(on) }, { path: names[1], bytes: bytes(off) }] }, { baseConfig: on, root: f.root }), refused);
  const base = f.commitConfig("1.0.0", on), check = () => validateWorktreeDelivery(f.repo, base.sha, { root: f.root });
  const [added, old] = names.map(name => path.join(f.repo, name));
  assert.doesNotThrow(check);
  fs.writeFileSync(added, bytes(off));
  assert.throws(check, refused);
  fs.writeFileSync(added, bytes(on));
  assert.doesNotThrow(check);
  fs.writeFileSync(old, bytes(off));
  assert.throws(check, refused);
  fs.rmSync(old);
  assert.doesNotThrow(check);
  fs.rmSync(added);
  assert.throws(check, refused);
  // Both on BASE, the older one stale: an untouched branch starts, a changed stale file or the loss of the new one does not.
  fs.writeFileSync(added, bytes(on));
  fs.writeFileSync(old, bytes(off));
  f.git("add", "-f", ".");
  f.git("commit", "-qm", "both");
  const both = f.git("rev-parse", "HEAD");
  const checkBoth = () => validateWorktreeDelivery(f.repo, both, { root: f.root });
  assert.doesNotThrow(checkBoth);
  fs.appendFileSync(old, "\n");
  assert.throws(checkBoth, refused);
  fs.writeFileSync(old, bytes(off));
  fs.rmSync(added);
  assert.throws(checkBoth, refused);
});

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test, { atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { packLayout, readJson, sha256File } from "./runtime.mjs";
import { deliveryConfig, validateCiVerification } from "./settings.mjs";
import { ciVerificationTargetRefusal } from "./deploy-config.mjs";
import { validateConfig } from "./project-config.mjs";
import { REPO_ROOT, resolveNativeBin } from "./mono-parity.mjs";
import {
  publishPackRelease,
  releaseVerificationFile,
  releaseVerificationRequired,
  RELEASE_VERIFICATION_CONTEXT,
} from "./pack-release.mjs";

const nativeEnv = resolveNativeBin({ label: "ci-verification-pin", direct: true });
function runMonoSettings(args, env = process.env) {
  return spawnSync(nativeEnv.bin, ["settings", ...args], {
    encoding: "utf8",
    env: { ...env, MONO_PACK_ROOT: REPO_ROOT },
  });
}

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
    if (nativeEnv.bin) {
      const checked = runMonoSettings(["check", "--repo", f.repo, "--json"], f.env);
      assert.equal(checked.status, 0, checked.stderr);
      const check = JSON.parse(checked.stdout);
      assert.deepEqual(check.errors, [], `${name}: ${check.errors.join("; ")}`);
    }
  }
});

test("MONO-883 U6/U15 rollback end-to-end: next release still requires previous-release status after disabling releaseVerification", async t => {
  const f = makeGitRepo(t);
  const cfgCiOff = baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: true, ciVerification: null, extra: { qa: { beforeMerge: false } } });
  const cfgReleaseOff = baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: false, ciVerification: null, extra: { qa: { beforeMerge: false } } });

  // 1. v1.0.0 released with releaseVerification: true (published on GitHub).
  f.commitConfig("1.0.0", cfgCiOff, { tag: true });
  const r11 = f.commitConfig("1.1.0", cfgReleaseOff, { tag: true });

  // 2. Disabling releaseVerification passes in settings check when ciVerification is off,
  //    AND the next release (v1.1.0) still requires release verification because v1.0.0 had it enabled.
  if (nativeEnv.bin) {
    const checked = runMonoSettings(["check", "--repo", f.repo, "--json"], f.env);
    assert.equal(checked.status, 0, checked.stderr);
    const checkUnblocked = JSON.parse(checked.stdout);
    assert.deepEqual(checkUnblocked.errors, [], checkUnblocked.errors.join("; "));
  }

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

test("MONO-883 regression(1): settings choose refuses disabling releaseVerification or switching to vercel while ciVerification is enabled", t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const f = makeGitRepo(t);
  const cfgCiOn = baseProductConfig({ targets: [{ kind: "pack" }], releaseVerification: true, ciVerification: CI_OPT, extra: { qa: { beforeMerge: false } } });
  f.commitConfig("1.0.0", cfgCiOn);
  const choose = (...sets) => runMonoSettings(["choose", "--repo", f.repo, ...sets.flatMap(s => ["--set", s])], f.env);

  // Disabling ciVerification and releaseVerification in one write is refused.
  const r1 = choose("orchestration.delivery.ciVerification=null", "orchestration.delivery.releaseVerification=false");
  assert.equal(r1.status, 3, r1.stderr);
  assert.match(r1.stderr, /нельзя выключать orchestration\.delivery\.releaseVerification, пока включён orchestration\.delivery\.ciVerification/);

  // Switching deploy.targets to vercel while disabling ciVerification in the same write is also refused.
  const r2 = choose("orchestration.delivery.ciVerification=null", `deploy.targets=${JSON.stringify([VERCEL_TARGET])}`);
  assert.equal(r2.status, 3, r2.stderr);
  assert.match(r2.stderr, /нельзя менять deploy\.targets на несовместимые с CI, пока включён orchestration\.delivery\.ciVerification/);

  // Rollback step 1: turning off ciVerification alone (keeping releaseVerification: true and pack target) succeeds.
  const s1 = choose("orchestration.delivery.ciVerification=null");
  assert.equal(s1.status, 0, s1.stderr);
  const afterStep1 = readJson(path.join(f.repo, ".agents/mono-workflow.config.json"));
  assert.equal(afterStep1.orchestration.delivery.ciVerification, null);
  assert.equal(afterStep1.orchestration.delivery.releaseVerification, true);

  // Step 2: once ciVerification is off, disabling releaseVerification and switching deploy.targets to vercel succeed.
  const s2 = choose("orchestration.delivery.releaseVerification=false", `deploy.targets=${JSON.stringify([VERCEL_TARGET])}`);
  assert.equal(s2.status, 0, s2.stderr);
  const afterStep2 = readJson(path.join(f.repo, ".agents/mono-workflow.config.json"));
  assert.equal(afterStep2.orchestration.delivery.releaseVerification, false);
  assert.deepEqual(afterStep2.deploy.targets, [VERCEL_TARGET]);
});

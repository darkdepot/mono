import { registerFixtureCatalog } from "./test-fixtures/decision-home.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { test, atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { deliveryConfig, readJson } from "./runtime.mjs";
import { productCatalogsFile, readProductCatalogs } from "./decision-storage.mjs";
import { settingsCheck } from "./settings-check.mjs";
import { openHostRun } from "./host-verification.mjs";
import { installAntigravity, installPack } from "./pack-install.mjs";
import { usableHostVerificationSandbox } from "./test-fixtures/host-verification-sandbox.mjs";
import {
  RELEASE_VERIFICATION_CONTEXT,
  checkReleaseStatus,
  compareSemver,
  parseFailedChecks,
  probeReleaseCi,
  publishPackRelease,
  pushGitEnv,
  readAndValidateReleaseRecord,
  releaseVerificationFile,
  releaseVerificationRequired,
  verifyPackRelease,
} from "./pack-release.mjs";
import { MAC_TESTS, RELEASE_MAC_PATTERNS, RELEASE_MAC_RUNS } from "./host-verification.mjs";

process.env.MONO_LOGIN_PROBE_BIN ??= new URL("./test-fixtures/fake-login-probe.mjs", import.meta.url).pathname;

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function makeRepo(t, { withRemote = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mono-pack-release-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, "repo");
  const root = path.join(tmp, "state/mono");
  const bare = path.join(tmp, "origin.git");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  registerFixtureCatalog(path.dirname(root), { t });
  const env = { ...process.env, ...GIT_ENV, MONO_HOST_SLOTS_DIR: path.join(tmp, "slots") };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(repo, "init", "-q", "-b", "main");
  if (withRemote) {
    fs.mkdirSync(bare, { recursive: true });
    git(bare, "init", "--bare", "-q");
    git(repo, "remote", "add", "origin", bare);
  }
  const commitVersion = (version, { releaseVerification = false, verification = null, extraFiles = {}, tag = false } = {}) => {
    const config = {
      schemaVersion: 1,
      projectName: "Mono Fixture",
      linearTeam: "Mono",
      languages: { linear: "Russian", repo: "English" },
      deploy: { targets: [{ kind: "pack" }] },
      qa: { beforeMerge: false },
      orchestration: {
        ...(verification ? { dispatch: { verification } } : {}),
        delivery: { releaseVerification },
      },
    };
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    atomicJson(path.join(repo, ".agents/mono-workflow.config.json"), config);
    fs.writeFileSync(path.join(repo, "VERSION"), `${version}\n`);
    for (const [rel, content] of Object.entries(extraFiles)) {
      const full = path.join(repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    git(repo, "add", ".");
    git(repo, "commit", "-qm", `release ${version}`);
    const sha = git(repo, "rev-parse", "HEAD");
    const tree = git(repo, "rev-parse", "HEAD^{tree}");
    if (tag) git(repo, "tag", `v${version}`, sha);
    return { sha, tree, version, tag: `v${version}` };
  };
  return { tmp, repo, root, bare, env, git, commitVersion };
}

function fakeGh({ releases = [], statuses = new Map(), failReleases = false, failStatus = false } = {}) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    const endpoint = args.find(arg => arg.startsWith("repos/"));
    if (/\/releases(?:\?|$)/.test(endpoint ?? "")) {
      if (failReleases) throw new Error("HTTP 500 releases unavailable");
      return JSON.stringify([releases]);
    }
    const statusRead = /^repos\/[^/]+\/[^/]+\/commits\/([a-f0-9]{40})\/status$/.exec(endpoint ?? "");
    if (statusRead) {
      if (failStatus) throw new Error("HTTP 500 status unavailable");
      const list = statuses.get(statusRead[1]) ?? [];
      return JSON.stringify({ state: list.length ? list[0].state : "pending", statuses: list, total_count: list.length, sha: statusRead[1] });
    }
    const statusWrite = /^repos\/[^/]+\/[^/]+\/statuses\/([a-f0-9]{40})$/.exec(endpoint ?? "");
    if (statusWrite && args.includes("POST")) {
      const fields = {};
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "-f" && args[i + 1]) {
          const idx = args[i + 1].indexOf("=");
          fields[args[i + 1].slice(0, idx)] = args[i + 1].slice(idx + 1);
        }
      }
      const entry = {
        id: calls.length,
        context: fields.context,
        state: fields.state,
        description: fields.description,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      const existing = statuses.get(statusWrite[1]) ?? [];
      statuses.set(statusWrite[1], [...existing.filter(item => item.context !== entry.context), entry]);
      return JSON.stringify(entry);
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  return { gh, calls, statuses };
}

// Runs the commit's configured command in a clean detached checkout while opening
// the real host-run marker, so U3/U4 tests stay runnable even when verify.mjs
// executes tests inside a macOS Seatbelt sandbox (where nested sandbox-exec is denied).
async function localRunHost(expected, repo, head, evidenceRoot, collectionId, pinsFile, onMarker) {
  openHostRun(evidenceRoot, collectionId, pinsFile, { sandboxed: true, onOpen: onMarker });
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), "mono-pack-rel-co-"));
  const log = path.join(evidenceRoot, "verification", `${collectionId.replace(/[^A-Za-z0-9.-]+/g, "-")}.log`);
  try {
    execFileSync("git", ["clone", "-q", repo, checkout], { env: { ...process.env, ...GIT_ENV }, stdio: "ignore" });
    execFileSync("git", ["checkout", "-q", "--detach", head], { cwd: checkout, env: { ...process.env, ...GIT_ENV }, stdio: "ignore" });
    const res = spawnSync(expected.command, expected.args, { cwd: checkout, encoding: "utf8" });
    const output = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    fs.writeFileSync(log, output);
    return { command: expected.command, args: expected.args, host: true, head, exitCode: res.status ?? 1, log, tail: output.slice(-4000) };
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
}

test("MONO-881 settings: releaseVerification defaults to false and requires orchestration.dispatch.verification", async t => {
  assert.equal(deliveryConfig().releaseVerification, false);
  for (const bad of ["true", 1, {}]) {
    assert.throws(() => deliveryConfig({ orchestration: { delivery: { releaseVerification: bad } } }), /releaseVerification must be true or false/);
  }
  assert.throws(
    () => deliveryConfig({ orchestration: { delivery: { releaseVerification: true } } }),
    /releaseVerification requires orchestration\.dispatch\.verification/
  );
  assert.equal(
    deliveryConfig({
      orchestration: {
        dispatch: { verification: { command: "node", args: ["scripts/verify.mjs"] } },
        delivery: { releaseVerification: true },
      },
    }).releaseVerification,
    true
  );

  const f = makeRepo(t, { withRemote: false });
  f.commitVersion("1.0.0", { releaseVerification: true, verification: null });
  const cli = spawnSync(process.execPath, [path.resolve("scripts/project-config.mjs"), "--repo", f.repo, "--check"], { encoding: "utf8" });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /releaseVerification requires orchestration\.dispatch\.verification/);
  const checked = await settingsCheck({ repo: f.repo, root: f.root, home: f.tmp, env: f.env, roles: [], host: { modelProbes: { probe: async () => ({ ok: true }) }, delivery: () => ({ ok: true }) } });
  assert.ok(checked.errors.some(line => /releaseVerification requires orchestration\.dispatch\.verification/.test(line)));
});

test("MONO-881 U3: verify writes green/red records, preserves history, recovers interrupted runs, and refuses tampering", async t => {
  const f = makeRepo(t, { withRemote: false });
  const rel = f.commitVersion("1.0.0", {
    releaseVerification: true,
    verification: { command: process.execPath, args: ["check.mjs"] },
    extraFiles: {
      "check.mjs": "import fs from 'node:fs';\nif (process.env.FORCE_FAIL) { console.log('not ok 1 - macOS test'); process.exit(1); }\nconsole.log('ok 1 - all good');\n",
    },
  });

  // First run: red (simulate failure via commit script that fails, then rerun green on same tree? Use file outside? No — clean checkout has committed files, so verify red commit then green commit AND test red->green history on same tree via runHost).
  const first = await verifyPackRelease({ root: f.root, repo: f.repo, commit: rel.sha, runHost: localRunHost, env: f.env });
  assert.equal(first.ok, true);
  assert.equal(first.record.tree, rel.tree);
  assert.equal(first.record.commit, rel.sha);
  assert.deepEqual(first.record.command, process.execPath);
  assert.deepEqual(first.record.args, ["check.mjs"]);
  assert.equal(first.record.result, "green");
  assert.deepEqual(first.record.failed, []);
  assert.deepEqual(first.record.history, []);
  assert.equal(f.git(f.repo, "tag", "-l"), "", "verify never creates a tag");

  // Red run on a second commit, then green retry on the same tree appends to history rather than erasing it.
  const redRel = f.commitVersion("1.0.1", {
    releaseVerification: true,
    verification: { command: process.execPath, args: ["fail.mjs"] },
    extraFiles: {
      "fail.mjs": "console.log('not ok 1 - darwin timeout check\\nFAIL suite-alpha'); process.exit(1);\n",
    },
  });
  const redRun = await verifyPackRelease({ root: f.root, repo: f.repo, commit: redRel.sha, runHost: localRunHost, env: f.env });
  assert.equal(redRun.ok, false);
  assert.equal(redRun.record.result, "red");
  assert.deepEqual(redRun.record.failed, ["darwin timeout check", "suite-alpha"]);
  assert.deepEqual(redRun.record.history, []);

  // Re-run on the same tree (simulated flake passing on retry via custom runHost opening real marker).
  const retry = await verifyPackRelease({
    root: f.root,
    repo: f.repo,
    commit: redRel.sha,
    env: f.env,
    runHost: async (expected, _repo, head, evidenceRoot, collectionId, pinsFile, onMarker) => {
      openHostRun(evidenceRoot, collectionId, pinsFile, { sandboxed: true, onOpen: onMarker });
      return { command: expected.command, args: expected.args, host: true, head, exitCode: 0 };
    },
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.record.result, "green");
  assert.deepEqual(retry.record.failed, []);
  assert.equal(retry.record.history.length, 1);
  assert.equal(retry.record.history[0].result, "red");
  assert.deepEqual(retry.record.history[0].failed, ["darwin timeout check", "suite-alpha"]);
  assert.equal("history" in retry.record.history[0], false);

  // Interrupted run leaves marker and writes NO record; retry recovers the stale marker and succeeds.
  const interRel = f.commitVersion("1.0.2", {
    releaseVerification: true,
    verification: { command: process.execPath, args: ["check.mjs"] },
  });
  await assert.rejects(
    verifyPackRelease({
      root: f.root,
      repo: f.repo,
      commit: interRel.sha,
      env: f.env,
      runHost: async (_expected, _repo, _head, evidenceRoot, collectionId, pinsFile, onMarker) => {
        openHostRun(evidenceRoot, collectionId, pinsFile, { sandboxed: true, onOpen: onMarker });
        throw new Error("simulated crash before settleHostRun");
      },
    }),
    /simulated crash/
  );
  assert.equal(fs.existsSync(releaseVerificationFile(f.root, interRel.tree)), false, "interrupted run writes no record");
  const verDir = path.join(fs.realpathSync(f.root), "landing/release-verification/verification");
  assert.equal(fs.readdirSync(verDir).filter(name => name.endsWith(".running")).length, 1, "marker remains until recovery");

  const recovered = await verifyPackRelease({ root: f.root, repo: f.repo, commit: interRel.sha, runHost: localRunHost, env: f.env });
  assert.equal(recovered.ok, true);
  assert.equal(fs.readdirSync(verDir).filter(name => name.endsWith(".running")).length, 0, "recovery cleared stale marker");

  // Tampering with release-verification directory during host run is caught by settleHostRun.
  const tamperRel = f.commitVersion("1.0.3", {
    releaseVerification: true,
    verification: { command: process.execPath, args: ["check.mjs"] },
  });
  await assert.rejects(
    verifyPackRelease({
      root: f.root,
      repo: f.repo,
      commit: tamperRel.sha,
      env: f.env,
      runHost: async (expected, _repo, head, evidenceRoot, collectionId, pinsFile, onMarker) => {
        openHostRun(evidenceRoot, collectionId, pinsFile, { sandboxed: true, onOpen: onMarker });
        atomicJson(path.join(evidenceRoot, `${tamperRel.tree}.json`), { forged: true });
        return { command: expected.command, args: expected.args, host: true, head, exitCode: 0 };
      },
    }),
    /evidence changed during host verification/
  );
  assert.equal(fs.existsSync(releaseVerificationFile(f.root, tamperRel.tree)), false, "forged record quarantined and rejected");
});

test("MONO-881 U4/AE4: publish, release.yml check-status, previous-release rule, and read errors", async t => {
  const f = makeRepo(t);
  const cmd = { command: process.execPath, args: ["check.mjs"] };
  const okScript = { "check.mjs": "console.log('ok');\n" };
  const r1 = f.commitVersion("1.0.0", { releaseVerification: true, verification: cmd, extraFiles: okScript });

  // Publish without record -> refused.
  const stub = fakeGh();
  assert.throws(
    () => publishPackRelease({ root: f.root, repo: f.repo, tag: "v1.0.0", commit: r1.sha, githubRepo: "example/mono", gh: stub.gh, env: f.env }),
    /нет записи проверки выпуска/
  );

  // Record with another tree -> refused.
  const wrongTree = "a".repeat(40);
  atomicJson(releaseVerificationFile(f.root, r1.tree), {
    tree: wrongTree, commit: r1.sha, command: cmd.command, args: cmd.args, result: "green", failed: [],
    startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), history: [],
  });
  assert.throws(
    () => publishPackRelease({ root: f.root, repo: f.repo, tag: "v1.0.0", commit: r1.sha, githubRepo: "example/mono", gh: stub.gh, env: f.env }),
    /дерево записи .* не совпадает/
  );

  // Record with different command (e.g. CLI override differing from commit config) -> refused.
  atomicJson(releaseVerificationFile(f.root, r1.tree), {
    tree: r1.tree, commit: r1.sha, command: "node", args: ["other.mjs"], result: "green", failed: [],
    startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), history: [],
  });
  assert.throws(
    () => publishPackRelease({ root: f.root, repo: f.repo, tag: "v1.0.0", commit: r1.sha, githubRepo: "example/mono", gh: stub.gh, env: f.env }),
    /команда записи .* не совпадает/
  );

  // Red record -> refused.
  atomicJson(releaseVerificationFile(f.root, r1.tree), {
    tree: r1.tree, commit: r1.sha, command: cmd.command, args: cmd.args, result: "red", failed: ["suite-x"],
    startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), history: [],
  });
  assert.throws(
    () => publishPackRelease({ root: f.root, repo: f.repo, tag: "v1.0.0", commit: r1.sha, githubRepo: "example/mono", gh: stub.gh, env: f.env }),
    /проверка выпуска красная/
  );

  // Verify legitimately -> publish posts status, reads it back, creates & pushes tag.
  fs.rmSync(releaseVerificationFile(f.root, r1.tree));
  await verifyPackRelease({ root: f.root, repo: f.repo, commit: r1.sha, runHost: localRunHost, env: f.env });
  const pub = publishPackRelease({ root: f.root, repo: f.repo, tag: "v1.0.0", commit: r1.sha, githubRepo: "example/mono", gh: stub.gh, env: f.env });
  assert.equal(pub.ok, true);
  assert.equal(pub.statusPosted, true);
  assert.equal(f.git(f.bare, "rev-parse", "refs/tags/v1.0.0^{commit}"), r1.sha);

  // release.yml check-status succeeds with green status, fails if status absent or non-success.
  const okStatus = checkReleaseStatus({ repo: f.repo, tag: "v1.0.0", githubRepo: "example/mono", gh: stub.gh, env: f.env });
  assert.equal(okStatus.ok, true);
  assert.equal(okStatus.skipped, false);

  const emptyGh = fakeGh();
  assert.throws(
    () => checkReleaseStatus({ repo: f.repo, tag: "v1.0.0", githubRepo: "example/mono", gh: emptyGh.gh, env: f.env }),
    /отсутствует зелёный статус mono\/release-verification/
  );

  // Previous release rule:
  // v1.0.0 is published (draft: false) with releaseVerification: true.
  // v1.1.0 turns releaseVerification: false, fails (no release page / draft: true).
  // v1.2.0 also has releaseVerification: false -> STILL required because v1.1.0 has no release page!
  const r11 = f.commitVersion("1.1.0", { releaseVerification: false, verification: cmd, tag: true });
  const r12 = f.commitVersion("1.2.0", { releaseVerification: false, verification: cmd, tag: true });
  const releases = [
    { id: 1, tag_name: "v1.0.0", draft: false, prerelease: false, target_commitish: "main" },
    { id: 2, tag_name: "v1.1.0", draft: true, prerelease: false, target_commitish: "main" },
  ];
  const ghPrev = fakeGh({ releases });
  const req12 = releaseVerificationRequired({ repo: f.repo, tag: "v1.2.0", commit: r12.sha, githubRepo: "example/mono", gh: ghPrev.gh, env: f.env });
  assert.equal(req12.required, true);
  assert.equal(req12.previous.tag, "v1.0.0");

  // Hotfix on older line after a newer release:
  // Suppose v0.9.0 (OFF, published), v1.0.0 (ON, published), v2.0.0 (OFF, published).
  // Hotfix v0.9.1 (OFF): highest published below v0.9.1 is v0.9.0 (OFF) -> NOT required!
  // Hotfix v1.0.1 (OFF): highest published below v1.0.1 is v1.0.0 (ON) -> REQUIRED even though v2.0.0 is OFF!
  const r09 = f.commitVersion("0.9.0", { releaseVerification: false, tag: true });
  const r091 = f.commitVersion("0.9.1", { releaseVerification: false, tag: true });
  const r101 = f.commitVersion("1.0.1", { releaseVerification: false, verification: cmd, tag: true });
  const r20 = f.commitVersion("2.0.0", { releaseVerification: false, tag: true });
  const hotfixGh = fakeGh({
    releases: [
      { id: 10, tag_name: "v0.9.0", draft: false, prerelease: false, target_commitish: "main" },
      { id: 11, tag_name: "v1.0.0", draft: false, prerelease: false, target_commitish: "main" },
      { id: 12, tag_name: "v2.0.0", draft: false, prerelease: false, target_commitish: "main" },
    ],
  });
  const req091 = releaseVerificationRequired({ repo: f.repo, tag: "v0.9.1", commit: r091.sha, githubRepo: "example/mono", gh: hotfixGh.gh, env: f.env });
  assert.equal(req091.required, false);
  assert.equal(req091.previous.tag, "v0.9.0");
  const skippedCheck = checkReleaseStatus({ repo: f.repo, tag: "v0.9.1", githubRepo: "example/mono", gh: hotfixGh.gh, env: f.env });
  assert.equal(skippedCheck.ok, true);
  assert.equal(skippedCheck.skipped, true);

  const req101 = releaseVerificationRequired({ repo: f.repo, tag: "v1.0.1", commit: r101.sha, githubRepo: "example/mono", gh: hotfixGh.gh, env: f.env });
  assert.equal(req101.required, true);
  assert.equal(req101.previous.tag, "v1.0.0");

  // Read errors fail closed.
  const errReleases = fakeGh({ failReleases: true });
  assert.throws(
    () => releaseVerificationRequired({ repo: f.repo, tag: "v0.9.1", commit: r091.sha, githubRepo: "example/mono", gh: errReleases.gh, env: f.env }),
    /не удалось прочитать список выпусков/
  );
  const errStatus = fakeGh({ releases, failStatus: true });
  assert.throws(
    () => checkReleaseStatus({ repo: f.repo, tag: "v1.0.0", githubRepo: "example/mono", gh: errStatus.gh, env: f.env }),
    /не удалось прочитать статус/
  );
  // SSH-alias remote + missing local previous tag fails closed even with allowLocalWithoutGithub.
  const sshFixture = makeRepo(t, { withRemote: false });
  sshFixture.git(sshFixture.repo, "remote", "add", "origin", "git@github-work:example/mono.git");
  const rSsh = sshFixture.commitVersion("2.0.0", { releaseVerification: false, tag: true });
  const envNoGhRepo = { ...sshFixture.env };
  delete envNoGhRepo.GH_REPO;
  assert.throws(
    () => releaseVerificationRequired({ repo: sshFixture.repo, tag: "v2.0.0", commit: rSsh.sha, env: envNoGhRepo, allowLocalWithoutGithub: true }),
    /не удалось определить GitHub-репозиторий из remote/
  );

  // Missing local git tag for previous published GitHub release fails closed.
  const ghMissingTag = fakeGh({
    releases: [{ id: 99, tag_name: "v1.9.0", draft: false, prerelease: false, target_commitish: "main" }],
  });
  assert.throws(
    () => releaseVerificationRequired({ repo: sshFixture.repo, tag: "v2.0.0", commit: rSsh.sha, githubRepo: "example/mono", gh: ghMissingTag.gh, env: envNoGhRepo, allowLocalWithoutGithub: true }),
    /коммит предыдущего выпуска v1\.9\.0 не найден в локальном git/
  );

  // Keep unused variables referenced cleanly.
  assert.ok(r09.sha && r11.sha && r20.sha);
});

test("MONO-881 U3: verify runs default runHostVerification when host sandbox is available", async t => {
  const f = makeRepo(t, { withRemote: false });
  const probeTemp = fs.mkdtempSync(path.join(os.tmpdir(), "mono-pack-rel-probe-"));
  t.after(() => fs.rmSync(probeTemp, { recursive: true, force: true }));
  if (!usableHostVerificationSandbox(t, f.repo, probeTemp)) return;
  const rel = f.commitVersion("1.0.0", {
    releaseVerification: true,
    verification: { command: process.execPath, args: ["check.mjs"] },
    extraFiles: { "check.mjs": "console.log('ok 1 - sandboxed');\n" },
  });
  const res = await verifyPackRelease({ root: f.root, repo: f.repo, commit: rel.sha, env: f.env });
  assert.equal(res.ok, true);
  assert.equal(res.record.tree, rel.tree);
});

test("MONO-881 pack-install admission enforces releaseVerification record + status outside testerMode and allows rollback", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mono-pack-rel-install-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home"), repo = path.join(tmp, "repo"), root = path.join(tmp, "products/mono"), bin = path.join(tmp, "bin");
  for (const dir of [home, repo, root, bin]) fs.mkdirSync(dir, { recursive: true });
  const env = { ...process.env, ...GIT_ENV, HOME: home, CLAUDE_CONFIG_DIR: "", CODEX_HOME: path.join(home, ".codex"), GH_REPO: "example/mono", PATH: `${bin}:${process.env.PATH}` };
  const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
  fs.mkdirSync(path.join(repo, "skills/ship"), { recursive: true });
  fs.writeFileSync(path.join(repo, "skills/ship/SKILL.md"), "# Ship\n");
  const cmd = { command: process.execPath, args: ["-e", "process.exit(0)"] };

  // v1.0.0 without releaseVerification
  atomicJson(path.join(repo, ".agents/mono-workflow.config.json"), {
    schemaVersion: 1, projectName: "Demo", linearTeam: "Mono", languages: { linear: "Russian", repo: "English" },
    qa: { beforeMerge: false }, orchestration: { delivery: { releaseVerification: false } },
  });
  fs.writeFileSync(path.join(repo, "VERSION"), "1.0.0\n");
  git("add", "."); git("commit", "-qm", "v1.0.0"); git("tag", "v1.0.0");

  // v1.1.0 with releaseVerification: true and qa.beforeMerge: false (testerMode off)
  atomicJson(path.join(repo, ".agents/mono-workflow.config.json"), {
    schemaVersion: 1, projectName: "Demo", linearTeam: "Mono", languages: { linear: "Russian", repo: "English" },
    qa: { beforeMerge: false },
    orchestration: { dispatch: { verification: cmd }, delivery: { releaseVerification: true } },
  });
  fs.writeFileSync(path.join(repo, "VERSION"), "1.1.0\n");
  git("add", "."); git("commit", "-qm", "v1.1.0"); git("tag", "v1.1.0");
  const sha11 = git("rev-parse", "v1.1.0^{commit}"), tree11 = git("rev-parse", "v1.1.0^{tree}");

  atomicJson(path.join(root, "control.json"), { state: "idle" });
  atomicJson(path.join(root, "workers.json"), {});
  const config = path.join(repo, ".agents/mono-workflow.config.json");
  // Minimal fake claude/codex so pack-install --check-admission runs without touching real profiles.
  for (const tool of ["claude", "codex"]) {
    const script = path.join(bin, tool);
    fs.writeFileSync(script, tool === "codex"
      ? `#!${process.execPath}\nif (process.argv.includes('list')) console.log(JSON.stringify({ installed: [] }));\n`
      : `#!${process.execPath}\nconsole.log('ok');\n`);
    fs.chmodSync(script, 0o755);
  }
  const baseOpts = { root, repo, tag: "v1.1.0", config, home, env, profiles: [], removePlaces: [], checkAdmission: true };
  const host = { processes: () => [], cwdOf: () => tmp };

  // 1. No record -> stopped.
  const ghNoStatus = fakeGh();
  const rNoRecord = await installPack(baseOpts, { ...host, gh: ghNoStatus.gh });
  assert.equal(rNoRecord.outcome, "stopped");
  assert.match(rNoRecord.reason, /нет записи проверки выпуска/);

  // 2. Green record, but NO GitHub status -> stopped.
  atomicJson(releaseVerificationFile(root, tree11), {
    tree: tree11, commit: sha11, command: cmd.command, args: cmd.args, result: "green", failed: [],
    startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), history: [],
  });
  const rNoStatus = await installPack(baseOpts, { ...host, gh: ghNoStatus.gh });
  assert.equal(rNoStatus.outcome, "stopped");
  assert.match(rNoStatus.reason, /отсутствует зелёный статус mono\/release-verification/);

  // 3. Green record + green GitHub status -> admitted even with qa.beforeMerge: false!
  const ghGreen = fakeGh({
    statuses: new Map([[sha11, [{ id: 1, context: RELEASE_VERIFICATION_CONTEXT, state: "success", updated_at: new Date().toISOString() }]]]),
  });
  const rOk = await installPack(baseOpts, { ...host, gh: ghGreen.gh });
  assert.equal(rOk.outcome, "admitted", rOk.reason);

  // 4. Antigravity-only path refuses when record is missing (stub agy binary).
  const agyBin = path.join(bin, "agy");
  fs.writeFileSync(agyBin, `#!${process.execPath}\nif (process.argv.includes('list')) console.log(JSON.stringify([]));\n`);
  fs.chmodSync(agyBin, 0o755);
  fs.rmSync(releaseVerificationFile(root, tree11));
  const rAgy = await installAntigravity({ root, repo, tag: "v1.1.0", home, env, removePlaces: [] }, { ...host, gh: ghGreen.gh });
  assert.equal(rAgy.outcome, "stopped");
  assert.match(rAgy.reason, /нет записи проверки выпуска/);

  // 5. v1.0.0 (key off, no previous release) -> admitted without record or status!
  const rOff = await installPack({ ...baseOpts, tag: "v1.0.0" }, { ...host, gh: ghNoStatus.gh });
  assert.equal(rOff.outcome, "admitted", rOff.reason);
});

test("MONO-881 helpers: compareSemver and parseFailedChecks", () => {
  assert.equal(compareSemver("v0.74.1", "v0.74.2"), -1);
  assert.equal(compareSemver("v0.75.0", "v0.74.2"), 1);
  assert.equal(compareSemver("v1.0.0-alpha.1", "v1.0.0"), -1);
  assert.equal(compareSemver("v1.0.0", "v1.0.0"), 0);
  assert.deepEqual(parseFailedChecks("not ok 1 - alpha (12ms)\n✖ beta (4.5ms)\nFAIL gamma\nnot ok 2 - alpha"), ["alpha", "beta", "gamma"]);
  assert.deepEqual(parseFailedChecks("plain stderr", "exit 1"), ["exit 1"]);
});

test("pack-release publish pushGitEnv keeps credential config, strips repo-routing GIT_*, and disables prompts", () => {
  const out = pushGitEnv({
    PATH: "/usr/bin",
    HOME: "/tmp/user-home",
    GIT_DIR: "/tmp/hijack/.git",
    GIT_WORK_TREE: "/tmp/hijack",
    GIT_COMMON_DIR: "/tmp/hijack/common",
    GIT_INDEX_FILE: "/tmp/hijack/index",
    GIT_OBJECT_DIRECTORY: "/tmp/hijack/objects",
    GIT_CONFIG_PARAMETERS: "'credential.helper=evil'",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_GLOBAL: "/tmp/user-home/.gitconfig",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_SSH_COMMAND: "ssh -i /tmp/key",
    GIT_ASKPASS: "/tmp/interactive-askpass",
    GIT_TERMINAL_PROMPT: "1",
    GCM_INTERACTIVE: "always",
  });
  assert.equal(out.HOME, "/tmp/user-home");
  assert.equal(out.GIT_CONFIG_GLOBAL, "/tmp/user-home/.gitconfig");
  assert.equal(out.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(out.GIT_SSH_COMMAND, "ssh -i /tmp/key");
  for (const dropped of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"]) {
    assert.equal(Object.hasOwn(out, dropped), false, `${dropped} must be stripped`);
  }
  assert.equal(out.GIT_TERMINAL_PROMPT, "0");
  assert.equal(out.GCM_INTERACTIVE, "never");
  assert.equal(out.GIT_ASKPASS, "false");
  assert.equal(out.SSH_ASKPASS_REQUIRE, "never");
  assert.equal(out.GIT_NO_REPLACE_OBJECTS, "1");
  assert.equal(out.GIT_GRAFT_FILE, "/dev/null");
  assert.equal(out.GIT_NO_LAZY_FETCH, "1");
});

test("pack-release publish uses global credential.helper on git push and fails fast without prompting when credentials are missing", async t => {
  const f = makeRepo(t, { withRemote: false });
  const cmd = { command: process.execPath, args: ["check.mjs"] };
  const r1 = f.commitVersion("1.0.0", { releaseVerification: true, verification: cmd, extraFiles: { "check.mjs": "console.log('ok');\n" } });
  await verifyPackRelease({ root: f.root, repo: f.repo, commit: r1.sha, runHost: localRunHost, env: f.env });

  // Run the localhost HTTP server in a child process because publishPackRelease uses spawnSync.
  const authLog = path.join(f.tmp, "auth-seen.jsonl");
  const serverCode = `
const fs = require("node:fs");
const http = require("node:http");
const logFile = process.argv[1];
const server = http.createServer((req, res) => {
  const auth = req.headers.authorization ?? null;
  fs.appendFileSync(logFile, JSON.stringify(auth) + "\\n");
  if (!auth) {
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="mono-pack-release-test"' });
    res.end("auth required\\n");
    return;
  }
  res.writeHead(403, { "Content-Type": "text/plain" });
  res.end("credential-helper-reached\\n");
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(String(server.address().port) + "\\n");
});
`;
  const serverChild = spawn(process.execPath, ["-e", serverCode, authLog], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { try { serverChild.kill("SIGKILL"); } catch {} });
  const port = await new Promise((resolve, reject) => {
    let out = "", err = "";
    serverChild.stdout.on("data", chunk => {
      out += chunk.toString("utf8");
      if (!out.includes("\n")) return;
      const line = out.split("\n")[0].trim();
      if (/^\d+$/.test(line)) resolve(Number(line));
    });
    serverChild.stderr.on("data", chunk => { err += chunk.toString("utf8"); });
    serverChild.once("exit", code => reject(new Error(`http server exited early (${code}): ${err}`)));
  });
  const readAuthSeen = () => fs.existsSync(authLog) ? fs.readFileSync(authLog, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];

  f.git(f.repo, "remote", "add", "origin", `http://127.0.0.1:${port}/example/mono.git`);

  const tmpHome = path.join(f.tmp, "push-home");
  fs.mkdirSync(tmpHome, { recursive: true });
  // Empty global config with helper reset and system config disabled: no credentials available.
  fs.writeFileSync(path.join(tmpHome, ".gitconfig"), "[credential]\n\thelper =\n");
  const baseEnv = {
    ...f.env,
    HOME: tmpHome,
    XDG_CONFIG_HOME: path.join(tmpHome, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  delete baseEnv.GIT_CONFIG_GLOBAL;

  // 1. Missing credentials must fail fast (GIT_TERMINAL_PROMPT=0) instead of hanging on a prompt.
  const stub = fakeGh();
  const started = Date.now();
  assert.throws(
    () => publishPackRelease({ root: f.root, repo: f.repo, tag: "v1.0.0", commit: r1.sha, githubRepo: "example/mono", gh: stub.gh, env: baseEnv }),
    /git push failed:[\s\S]*(?:terminal prompts disabled|could not read Username|Authentication failed|401)/i
  );
  assert.ok(Date.now() - started < 15_000, "missing credentials must fail fast instead of hanging");
  const seenNoHelper = readAuthSeen();
  assert.ok(seenNoHelper.length >= 1 && seenNoHelper.every(value => value === null), `unexpected auth header without helper: ${JSON.stringify(seenNoHelper)}`);

  // 2. Global ~/.gitconfig credential.helper must be preserved and invoked by git push (not wiped by GIT_CONFIG_GLOBAL=/dev/null).
  const helperPath = path.join(tmpHome, "cred-helper.mjs");
  const helperLog = path.join(tmpHome, "cred-helper.log");
  fs.writeFileSync(helperPath, `#!${process.execPath}
import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(helperLog)}, process.argv.slice(2).join(" ") + "\\n");
if (process.argv[2] === "get") {
  process.stdout.write("username=release-bot\\npassword=test-secret\\n");
}
`);
  fs.chmodSync(helperPath, 0o755);
  fs.writeFileSync(path.join(tmpHome, ".gitconfig"), `[credential]\n\thelper =\n\thelper = ${JSON.stringify(helperPath)}\n`);

  fs.rmSync(authLog, { force: true });
  assert.throws(
    () => publishPackRelease({ root: f.root, repo: f.repo, tag: "v1.0.0", commit: r1.sha, githubRepo: "example/mono", gh: stub.gh, env: baseEnv }),
    /git push failed:[\s\S]*403/
  );
  const expectedAuth = `Basic ${Buffer.from("release-bot:test-secret").toString("base64")}`;
  const seenWithHelper = readAuthSeen();
  assert.ok(seenWithHelper.includes(expectedAuth), `expected global credential.helper Basic auth, saw: ${JSON.stringify(seenWithHelper)}`);
  assert.match(fs.readFileSync(helperLog, "utf8"), /\bget\b/);
});

test("pack-release publish ignores global push.followTags=true and pushes only the requested tag", async t => {
  const f = makeRepo(t);
  const cmd = { command: process.execPath, args: ["check.mjs"] };
  const extra = f.commitVersion("1.0.0-rc.1", { releaseVerification: true, verification: cmd, extraFiles: { "check.mjs": "console.log('ok');\n" } });
  f.git(f.repo, "tag", "-a", "v1.0.0-rc.1", "-m", "unreleased rc", extra.sha);
  const r101 = f.commitVersion("1.0.1", { releaseVerification: true, verification: cmd, extraFiles: { "check.mjs": "console.log('ok');\n" } });
  await verifyPackRelease({ root: f.root, repo: f.repo, commit: r101.sha, runHost: localRunHost, env: f.env });

  const tmpHome = path.join(f.tmp, "follow-home");
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.writeFileSync(path.join(tmpHome, ".gitconfig"), "[push]\n\tfollowTags = true\n");
  const env = { ...f.env, HOME: tmpHome, XDG_CONFIG_HOME: path.join(tmpHome, ".config"), GIT_CONFIG_NOSYSTEM: "1" };
  delete env.GIT_CONFIG_GLOBAL;

  const stub = fakeGh();
  const pub = publishPackRelease({ root: f.root, repo: f.repo, tag: "v1.0.1", commit: r101.sha, githubRepo: "example/mono", gh: stub.gh, env });
  assert.equal(pub.ok, true);
  assert.equal(f.git(f.bare, "tag", "-l"), "v1.0.1");
});

test("MONO-908 C11=A: verifyPackRelease forwards darwinUserTemp only when hostVerificationDarwinUserTemp is true", async t => {
  const f = makeRepo(t);
  const cmd = { command: process.execPath, args: ["-e", "process.exit(0)"] };
  const seen = [];
  const runHost = async (spec, repo, head, evidenceRoot, collectionId, pinsFile, onMarker) => {
    seen.push(spec);
    return localRunHost(spec, repo, head, evidenceRoot, collectionId, pinsFile, onMarker);
  };
  const off = f.commitVersion("1.0.0", { releaseVerification: true, verification: cmd });
  await verifyPackRelease({ root: f.root, repo: f.repo, commit: off.sha, runHost, env: f.env });
  assert.deepEqual(seen.at(-1), cmd);

  atomicJson(path.join(f.repo, ".agents/mono-workflow.config.json"), {
    schemaVersion: 1, projectName: "Mono", linearTeam: "Mono", languages: { linear: "Russian", repo: "English" },
    orchestration: {
      dispatch: { verification: cmd },
      delivery: { releaseVerification: true, hostVerificationDarwinUserTemp: true },
    },
  });
  f.git(f.repo, "add", ".");
  f.git(f.repo, "commit", "-qm", "enable darwinUserTemp");
  const onSha = f.git(f.repo, "rev-parse", "HEAD");
  await verifyPackRelease({ root: f.root, repo: f.repo, commit: onSha, runHost, env: f.env });
  assert.deepEqual(seen.at(-1), { ...cmd, darwinUserTemp: true });
});

test("MONO-908 S9 bootstrap: verify on a host with no product-catalogs.json registers its catalog and fails closed on a symlinked catalog", async t => {
  const f = makeRepo(t);
  const probeTemp = fs.mkdtempSync(path.join(f.tmp, "sandbox-probe-"));
  if (!usableHostVerificationSandbox(t, f.repo, probeTemp)) return;
  const cmd = { command: process.execPath, args: ["-e", "console.log('bootstrap-ok')"] };
  const commit = f.commitVersion("1.0.0", { releaseVerification: true, verification: cmd });

  const freshHome = path.join(f.tmp, "fresh-verify-home");
  fs.mkdirSync(freshHome, { recursive: true });
  const catalogFile = productCatalogsFile(freshHome);
  assert.equal(fs.existsSync(catalogFile), false);

  const cli = path.resolve("scripts/pack-release.mjs");
  const res = spawnSync(process.execPath, [cli, "verify", "--root", f.root, "--repo", f.repo, "--commit", commit.sha], {
    env: { ...f.env, HOME: freshHome },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(fs.existsSync(catalogFile), true, "verify must bootstrap missing product-catalogs.json");
  const { catalogs } = readProductCatalogs([], { home: freshHome });
  assert.ok(catalogs.includes(fs.realpathSync(path.dirname(f.root))), `expected ${path.dirname(f.root)} in ${JSON.stringify(catalogs)}`);

  // If product-catalogs.json is a symlink, verify must still fail closed (never overwrite or follow).
  const symlinkHome = path.join(f.tmp, "symlink-verify-home");
  const badTarget = path.join(f.tmp, "outside-target.json");
  fs.writeFileSync(badTarget, JSON.stringify({ version: 1, catalogs: [path.dirname(f.root)] }));
  const badCatalogFile = productCatalogsFile(symlinkHome);
  fs.mkdirSync(path.dirname(badCatalogFile), { recursive: true });
  fs.symlinkSync(badTarget, badCatalogFile);
  const badRes = spawnSync(process.execPath, [cli, "verify", "--root", f.root, "--repo", f.repo, "--commit", commit.sha], {
    env: { ...f.env, HOME: symlinkHome },
    encoding: "utf8",
  });
  assert.notEqual(badRes.status, 0, "symlinked product-catalogs.json must fail closed");
  assert.match(badRes.stdout + badRes.stderr, /without symlinks|regular file/i);
});

test("MONO-1073: verifyPackRelease uses green GitHub CI for the exact tree + host-only checks, validates provenance/consumers, never silently re-runs full verify, and supports --full", async t => {
  const f = makeRepo(t);
  const stdCmd = { command: "node", args: ["scripts/verify.mjs"] };
  const writeMonoCommit = (version, { extraFiles = {}, ciCheck = "validate" } = {}) => {
    const config = {
      schemaVersion: 1,
      projectName: "Mono Fixture",
      linearTeam: "Mono",
      languages: { linear: "Russian", repo: "English" },
      deploy: { targets: [{ kind: "pack" }] },
      qa: { beforeMerge: false },
      landing: { validation: { check: ciCheck, timeoutSec: 1800 } },
      orchestration: {
        dispatch: { verification: stdCmd },
        delivery: { releaseVerification: true, ciVerification: { check: ciCheck, waitSec: 3600 } },
      },
    };
    fs.mkdirSync(path.join(f.repo, ".agents"), { recursive: true });
    atomicJson(path.join(f.repo, ".agents/mono-workflow.config.json"), config);
    fs.writeFileSync(path.join(f.repo, "VERSION"), `${version}\n`);
    for (const [rel, content] of Object.entries(extraFiles)) {
      const full = path.join(f.repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    f.git(f.repo, "add", ".");
    f.git(f.repo, "commit", "-qm", `release ${version}`);
    return { sha: f.git(f.repo, "rev-parse", "HEAD"), tree: f.git(f.repo, "rev-parse", "HEAD^{tree}") };
  };

  const macFiles = Object.fromEntries([MAC_TESTS, ...RELEASE_MAC_RUNS].flat().filter(arg => arg.endsWith(".test.mjs")).map(file => [file, ""]));
  macFiles["scripts/host-verification-sandbox.test.mjs"] = 'test("SwiftPM builds", () => {});\n';
  const macTests = [...MAC_TESTS.find(arg => arg.startsWith("--test-name-pattern=")).match(/\^\((.+)\)$/)[1].split("|"), ...RELEASE_MAC_PATTERNS, "SwiftPM builds"];
  const r1 = writeMonoCommit("1.0.0", { extraFiles: { "scripts/verify.mjs": "console.log('full');\n", ...macFiles } });
  const stubHost = () => {
    const seen = [];
    const runHost = async (spec, _repo, head, evidenceRoot, collectionId, pinsFile, onMarker) => {
      seen.push(spec);
      openHostRun(evidenceRoot, collectionId, pinsFile, { sandboxed: true, onOpen: onMarker });
      return { command: spec.command, args: spec.args, host: true, head, exitCode: 0, ...(spec.releaseMac ? { tests: macTests } : {}) };
    };
    return { seen, runHost };
  };
  const makeCiGh = ({ checkRuns = new Map(), pulls = new Map(), gitCommits = new Map(), workflowRuns = new Map(), jobLogs = new Map(), statuses = new Map(), failCheckRuns = false } = {}) => {
    const calls = [];
    const gh = args => {
      calls.push(args);
      const endpoint = args.find(arg => arg.startsWith("repos/")) ?? "";
      const crMatch = /^repos\/[^/]+\/[^/]+\/commits\/([a-f0-9]{40})\/check-runs/.exec(endpoint);
      if (crMatch) {
        if (failCheckRuns) throw new Error("HTTP 503 GitHub API unavailable");
        const val = checkRuns.get(crMatch[1]);
        if (typeof val === "function") return JSON.stringify(val());
        const list = val ?? [];
        return JSON.stringify({ total_count: list.length, check_runs: list });
      }
      const wfMatch = /^repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)$/.exec(endpoint);
      if (wfMatch) {
        const entry = workflowRuns.get(Number(wfMatch[1]));
        if (!entry) throw new Error("HTTP 404 workflow run not found");
        return JSON.stringify(entry);
      }
      const logMatch = /^repos\/[^/]+\/[^/]+\/actions\/jobs\/(\d+)\/logs$/.exec(endpoint);
      if (logMatch) {
        const text = jobLogs.get(Number(logMatch[1]));
        if (text === undefined) throw new Error("HTTP 404 job logs not found");
        return text;
      }
      const pullsMatch = /^repos\/[^/]+\/[^/]+\/commits\/([a-f0-9]{40})\/pulls$/.exec(endpoint);
      if (pullsMatch) return JSON.stringify(pulls.get(pullsMatch[1]) ?? []);
      const gitCommitMatch = /^repos\/[^/]+\/[^/]+\/git\/commits\/([a-f0-9]{40})$/.exec(endpoint);
      if (gitCommitMatch) {
        const entry = gitCommits.get(gitCommitMatch[1]);
        if (!entry) throw new Error("HTTP 404 commit not found");
        return JSON.stringify(entry);
      }
      const statusRead = /^repos\/[^/]+\/[^/]+\/commits\/([a-f0-9]{40})\/status$/.exec(endpoint);
      if (statusRead) {
        const list = statuses.get(statusRead[1]) ?? [];
        return JSON.stringify({ state: list.length ? list[0].state : "pending", statuses: list, total_count: list.length, sha: statusRead[1] });
      }
      const statusWrite = /^repos\/[^/]+\/[^/]+\/statuses\/([a-f0-9]{40})$/.exec(endpoint);
      if (statusWrite && args.includes("POST")) {
        const fields = {};
        for (let i = 0; i < args.length; i++) {
          if (args[i] === "-f" && args[i + 1]) {
            const idx = args[i + 1].indexOf("=");
            fields[args[i + 1].slice(0, idx)] = args[i + 1].slice(idx + 1);
          }
        }
        const entry = { id: calls.length, ...fields, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
        statuses.set(statusWrite[1], [entry]);
        return JSON.stringify(entry);
      }
      throw new Error(`unexpected gh call: ${args.join(" ")}`);
    };
    return { gh, calls, statuses };
  };

  // 1. Green push CI on the commit itself -> runs host-only (macOnly + mono + noSlot), writes shared CI+host provenance accepted by publishPackRelease.
  const h1 = stubHost();
  const gh1 = makeCiGh({
    checkRuns: new Map([[r1.sha, [{
      id: 101, name: "validate", status: "completed", conclusion: "success", head_sha: r1.sha,
      completed_at: "2026-12-22T05:00:00Z", app: { slug: "github-actions" },
      details_url: "https://github.com/example/mono/actions/runs/9001/job/101",
    }]]]),
    workflowRuns: new Map([[9001, {
      id: 9001, path: ".github/workflows/validate.yml", event: "push", head_branch: "main",
      head_sha: r1.sha, head_commit: { id: r1.sha, tree_id: r1.tree }, status: "completed", conclusion: "success", run_attempt: 1,
      html_url: "https://github.com/example/mono/actions/runs/9001",
      head_repository: { full_name: "example/mono" },
    }]]),
  });
  const res1 = await verifyPackRelease({ root: f.root, repo: f.repo, commit: r1.sha, githubRepo: "example/mono", runHost: h1.runHost, gh: gh1.gh, env: f.env });
  assert.equal(res1.ok, true);
  assert.equal(h1.seen.length, 1);
  assert.equal(h1.seen[0].macOnly, true);
  assert.equal(h1.seen[0].mono, true);
  assert.equal(h1.seen[0].noSlot, true);
  assert.equal(h1.seen[0].releaseMac, true);
  assert.deepEqual(res1.record.host.tests, macTests);
  assert.equal(res1.record.ci.repo, "example/mono");
  assert.equal(res1.record.ci.commit, r1.sha);
  assert.equal(res1.record.ci.tree, r1.tree);
  assert.equal(res1.record.ci.scope, "full");
  assert.equal(res1.record.ci.event, "push");
  assert.equal(res1.record.ci.runId, 101);
  assert.equal(res1.record.ci.runAttempt, 1);
  assert.equal(res1.record.host.platform, process.platform);
  assert.equal(res1.record.host.result, "green");
  assert.equal(res1.record.host.exitCode, 0);
  assert.ok(Number.isFinite(res1.record.phases.ciMs) && Number.isFinite(res1.record.phases.hostMs) && Number.isFinite(res1.record.phases.totalMs));
  const pub1 = publishPackRelease({ root: f.root, repo: f.repo, tag: "v1.0.0", commit: r1.sha, githubRepo: "example/mono", gh: gh1.gh, env: f.env });
  assert.equal(pub1.ok, true);
  assert.match(pub1.status.description, /CI \(validate #101\)/);

  // 1b. When GitHub API is temporarily unavailable, verifyPackRelease reuses the existing valid green record instead of re-running full verify!
  const h1Reuse = stubHost();
  const ghDown = makeCiGh({ failCheckRuns: true });
  const reused1 = await verifyPackRelease({ root: f.root, repo: f.repo, commit: r1.sha, githubRepo: "example/mono", runHost: h1Reuse.runHost, gh: ghDown.gh, env: f.env });
  assert.equal(reused1.ok, true);
  assert.equal(reused1.reused, true);
  assert.equal(h1Reuse.seen.length, 0);

  // 2. Green pull_request CI on a linked PR commit whose verified merge commit has the EXACT SAME tree
  //    AND full scope in its validate job log (even if the last commit only edited a doc file) -> accepted!
  const r2 = writeMonoCommit("1.0.1", { extraFiles: { "docs/note.md": "last commit doc edit\n" } });
  const sameTreeCommit = f.git(f.repo, "commit-tree", r2.tree, "-p", r1.sha, "-m", "PR head before squash");
  const verifiedMergeSha = "a".repeat(40);
  const h2 = stubHost();
  const gh2 = makeCiGh({
    checkRuns: new Map([
      [r2.sha, [{ id: 201, name: "validate", status: "in_progress", conclusion: null, head_sha: r2.sha, completed_at: null }]],
      [sameTreeCommit, [{
        id: 202, name: "validate", status: "completed", conclusion: "success", head_sha: sameTreeCommit,
        completed_at: "2026-12-22T05:01:00Z", app: { slug: "github-actions" },
        details_url: "https://github.com/example/mono/actions/runs/9002/job/202",
      }]],
    ]),
    workflowRuns: new Map([[9002, {
      id: 9002, path: ".github/workflows/validate.yml", event: "pull_request", head_branch: "owner/release",
      head_sha: sameTreeCommit, status: "completed", conclusion: "success", run_attempt: 1,
      html_url: "https://github.com/example/mono/actions/runs/9002",
      head_repository: { full_name: "example/mono" },
    }]]),
    jobLogs: new Map([[202, `2026-12-22T05:01:00Z Verification passed (174 checks on 24 machines, commit ${verifiedMergeSha}).\n`]]),
    gitCommits: new Map([[verifiedMergeSha, { sha: verifiedMergeSha, tree: { sha: r2.tree } }]]),
    pulls: new Map([[r2.sha, [{ number: 716, head: { sha: sameTreeCommit } }]]]),
  });
  const res2 = await verifyPackRelease({ root: f.root, repo: f.repo, commit: r2.sha, githubRepo: "example/mono", runHost: h2.runHost, gh: gh2.gh, env: f.env });
  assert.equal(res2.ok, true);
  assert.equal(h2.seen[0].macOnly, true);
  assert.equal(res2.record.ci.commit, sameTreeCommit);
  assert.equal(res2.record.ci.tree, r2.tree);

  // 2b. Regression (Astra #1, run 51008023925): pull_request run on r2.sha that verified a synthetic
  //     merge commit with a DIFFERENT tree (c0e34d37 != r2.tree), OR ran docs-only scope on the final diff,
  //     must NEVER be counted green!
  const otherMergeSha = "b".repeat(40);
  const otherTree = "c0e34d37778c78bb73de27e1f199217eed984334";
  assert.notEqual(otherTree, r2.tree);
  for (const [label, logLine, commitTree] of [
    ["merge-commit tree mismatch", `Verification passed (174 checks on 24 machines, commit ${otherMergeSha}).\n`, otherTree],
    ["docs-only final diff scope", `Verification passed (10 checks on 24 machines, scope docs-only, commit ${otherMergeSha}).\n`, r2.tree],
  ]) {
    const ghBad = makeCiGh({
      checkRuns: new Map([[r2.sha, [{
        id: 205, name: "validate", status: "completed", conclusion: "success", head_sha: r2.sha,
        completed_at: "2026-12-22T05:01:30Z", app: { slug: "github-actions" },
        details_url: "https://github.com/example/mono/actions/runs/51008023925/job/205",
      }]]]),
      workflowRuns: new Map([[51008023925, {
        id: 51008023925, path: ".github/workflows/validate.yml", event: "pull_request", head_branch: "owner/pr",
        head_sha: r2.sha, status: "completed", conclusion: "success", run_attempt: 1,
        html_url: "https://github.com/example/mono/actions/runs/51008023925",
        head_repository: { full_name: "example/mono" },
      }]]),
      jobLogs: new Map([[205, logLine]]),
      gitCommits: new Map([[otherMergeSha, { sha: otherMergeSha, tree: { sha: commitTree } }]]),
    });
    const probe = probeReleaseCi({ repo: f.repo, sha: r2.sha, tree: r2.tree, ghRepo: "example/mono", checkName: "validate", gh: ghBad.gh, env: f.env });
    assert.notEqual(probe.status, "green", `${label} must not be accepted as green`);
  }

  // 3. Untrusted app / mismatched tree must NOT be accepted, and missing CI must refuse IMMEDIATELY
  //    with default options (no 1-minute sleep, no silent full local verification)!
  const r3 = writeMonoCommit("1.0.2");
  const h3 = stubHost();
  let sleepCallsOnMissing = 0;
  const gh3 = makeCiGh({
    checkRuns: new Map([
      [r3.sha, [{
        id: 302, name: "validate", status: "completed", conclusion: "success", head_sha: r3.sha,
        completed_at: "2026-12-22T05:02:00Z", app: { slug: "third-party-bot" },
        details_url: "https://github.com/example/mono/actions/runs/9003/job/302",
      }]],
      [r1.sha, [{
        id: 301, name: "validate", status: "completed", conclusion: "success", head_sha: r1.sha,
        completed_at: "2026-12-22T05:02:00Z", app: { slug: "github-actions" },
        details_url: "https://github.com/example/mono/actions/runs/9001/job/301",
      }]],
    ]),
    workflowRuns: new Map([[9001, {
      id: 9001, path: ".github/workflows/validate.yml", event: "push", head_branch: "main",
      head_sha: r1.sha, head_commit: { id: r1.sha, tree_id: r1.tree }, status: "completed", conclusion: "success", run_attempt: 1,
      head_repository: { full_name: "example/mono" },
    }]]),
    pulls: new Map([[r3.sha, [{ number: 717, head: { sha: r1.sha } }]]]),
  });
  await assert.rejects(
    verifyPackRelease({
      root: f.root, repo: f.repo, commit: r3.sha, githubRepo: "example/mono", runHost: h3.runHost, gh: gh3.gh,
      sleep: async () => { sleepCallsOnMissing += 1; },
      env: f.env,
    }),
    /CI validate не найден/,
  );
  assert.equal(h3.seen.length, 0, "missing CI must never silently trigger full local re-run");
  assert.equal(sleepCallsOnMissing, 0, "missing CI must refuse immediately without waiting 1 minute");

  // 3b. Regression (Astra #2): parallel verify of treeB must NOT stop or recover an active .running
  //     marker belonging to another treeA!
  const evidenceRoot = path.join(fs.realpathSync(f.root), "landing", "release-verification");
  const otherTreeMarker = path.join(evidenceRoot, "verification", `release-verify:${r1.tree}:live-other.running`);
  fs.mkdirSync(path.dirname(otherTreeMarker), { recursive: true });
  atomicJson(otherTreeMarker, {
    collectionId: `release-verify:${r1.tree}:live-other`,
    pinsFile: path.join(evidenceRoot, "pins.json"),
    group: process.pid,
    startedAt: new Date().toISOString(),
    snapshot: [],
  });
  let sawOtherMarkerAlive = false;
  await assert.rejects(
    verifyPackRelease({
      root: f.root, repo: f.repo, commit: r2.sha, githubRepo: "example/mono",
      runHost: async (spec, _repo, head) => {
        sawOtherMarkerAlive = fs.existsSync(otherTreeMarker);
        return { command: spec.command, args: spec.args, host: true, head, exitCode: null, busy: "another release verification is running" };
      },
      gh: gh2.gh, env: f.env,
    }),
    /проверка выпуска не запущена: another release verification is running/,
  );
  assert.equal(sawOtherMarkerAlive, true, "recoverReleaseHostRuns for treeB must leave treeA's live marker untouched");
  assert.equal(fs.existsSync(otherTreeMarker), true, "verifying treeB must never remove or stop treeA's live marker");
  fs.rmSync(otherTreeMarker, { force: true });

  // 4. Red CI on sha fails closed immediately without invoking host verification or accepting another commit.
  const r4 = writeMonoCommit("1.0.3");
  const h4 = stubHost();
  const gh4 = makeCiGh({
    checkRuns: new Map([[r4.sha, [{ id: 401, name: "validate", status: "completed", conclusion: "failure", head_sha: r4.sha, completed_at: "2026-12-22T05:03:00Z" }]]]),
  });
  const res4 = await verifyPackRelease({ root: f.root, repo: f.repo, commit: r4.sha, githubRepo: "example/mono", runHost: h4.runHost, gh: gh4.gh, env: f.env });
  assert.equal(res4.ok, false);
  assert.equal(res4.record.result, "red");
  assert.deepEqual(res4.record.failed, ["CI validate: failure"]);
  assert.equal(h4.seen.length, 0, "red CI must fail closed before running host checks");

  // 5. Pending CI on sha transitioning to green waits concurrently with host-only check and passes.
  const r5 = writeMonoCommit("1.0.4");
  const h5 = stubHost();
  let polls = 0;
  const gh5 = makeCiGh({
    checkRuns: new Map([[r5.sha, () => {
      polls += 1;
      return polls < 2
        ? { total_count: 1, check_runs: [{ id: 501, name: "validate", status: "in_progress", conclusion: null, head_sha: r5.sha, completed_at: null }] }
        : { total_count: 1, check_runs: [{
          id: 501, name: "validate", status: "completed", conclusion: "success", head_sha: r5.sha,
          completed_at: "2026-12-22T05:04:00Z", app: { slug: "github-actions" },
          details_url: "https://github.com/example/mono/actions/runs/9005/job/501",
        }] };
    }]]),
    workflowRuns: new Map([[9005, {
      id: 9005, path: ".github/workflows/validate.yml", event: "push", head_branch: "main",
      head_sha: r5.sha, head_commit: { id: r5.sha, tree_id: r5.tree }, status: "completed", conclusion: "success", run_attempt: 1,
      html_url: "https://github.com/example/mono/actions/runs/9005",
      head_repository: { full_name: "example/mono" },
    }]]),
  });
  const res5 = await verifyPackRelease({ root: f.root, repo: f.repo, commit: r5.sha, githubRepo: "example/mono", runHost: h5.runHost, gh: gh5.gh, sleep: async () => {}, ciPollMs: 1, env: f.env });
  assert.equal(res5.ok, true);
  assert.equal(h5.seen[0].macOnly, true);
  assert.equal(res5.record.ci.runId, 501);
  assert.ok(polls >= 2);

  // 6. full: true explicitly bypasses CI shortcut and runs the full host verification even when CI is green.
  const h6 = stubHost();
  const res6 = await verifyPackRelease({ root: f.root, repo: f.repo, commit: r1.sha, githubRepo: "example/mono", full: true, runHost: h6.runHost, gh: gh1.gh, env: f.env });
  assert.equal(res6.ok, true);
  assert.equal(h6.seen[0].macOnly, undefined, "--full must run full verification");
  assert.equal(h6.seen[0].unsandboxed, true, "the full suite cannot pass inside the sandbox");
  assert.equal(h6.seen[0].releaseMac, true, "--full proves the macOS tests too");
  assert.equal(res6.record.ci, undefined);
  assert.deepEqual([res6.record.host.args, res6.record.host.tests], [stdCmd.args, macTests]);

  // 6b. QA reads the record of its own tree; another tree's record, a missing or a red one is refused.
  const checkRecord = commit => spawnSync(process.execPath, [new URL("./pack-release.mjs", import.meta.url).pathname,
    "check-record", "--root", f.root, "--repo", f.repo, "--commit", commit], { env: f.env, encoding: "utf8" });
  const own = checkRecord(r1.sha);
  assert.equal(own.status, 0, own.stderr);
  assert.equal(JSON.parse(own.stdout).tree, r1.tree);
  // A green record that does not prove every required macOS test, or the full suite, is no answer for QA.
  const file1 = releaseVerificationFile(f.root, r1.tree), { history: _, ...fullRecord } = res6.record;
  const { history: __, ...ciRecord } = res1.record;
  for (const [record, expected] of [
    [ciRecord, null],
    [{ ...ciRecord, host: undefined }, /нет Mac-теста/],
    [{ ...fullRecord, host: undefined }, /нет Mac-теста/],
    ...[undefined, [], ["macOS test"], macTests.filter(name => name !== "SwiftPM builds"), "SwiftPM builds"]
      .map(tests => [{ ...ciRecord, host: { ...ciRecord.host, tests } }, /нет Mac-теста/]),
    [{ ...ciRecord, ci: undefined }, /нет ни CI, ни полного прогона/],
  ]) {
    atomicJson(file1, { ...JSON.parse(JSON.stringify(record)), history: [] });
    const read = checkRecord(r1.sha);
    assert.equal(read.status, expected ? 1 : 0, read.stderr + read.stdout);
    if (expected) assert.match(read.stderr, expected);
  }
  const r6 = writeMonoCommit("1.0.45"), file6 = releaseVerificationFile(f.root, r6.tree);
  assert.match(checkRecord(r6.sha).stderr, /нет записи проверки выпуска для дерева/);
  fs.copyFileSync(releaseVerificationFile(f.root, r1.tree), file6);
  assert.match(checkRecord(r6.sha).stderr, /дерево записи .* не совпадает/);
  fs.rmSync(file6);
  const h6b = stubHost();
  const red6 = await verifyPackRelease({ root: f.root, repo: f.repo, commit: r6.sha, githubRepo: "example/mono", runHost: h6b.runHost, env: f.env,
    gh: makeCiGh({ checkRuns: new Map([[r6.sha, [{ id: 601, name: "validate", status: "completed", conclusion: "failure", head_sha: r6.sha,
      completed_at: "2026-12-22T05:05:00Z", app: { slug: "github-actions" }, details_url: "https://github.com/example/mono/actions/runs/9006/job/601" }]]]) }).gh });
  assert.equal(red6.ok, false);
  assert.equal(h6b.seen.length, 0);
  const redRead = checkRecord(r6.sha);
  assert.equal(redRead.status, 1);
  assert.match(redRead.stderr, /проверка выпуска красная \(CI validate: failure\)/);

  // 7. Consumer validation rejects abbreviated (docs-only), cancelled, or red-host provenance records,
  //    and clearly marks separate ownerOverride records on publish.
  const r7 = writeMonoCommit("1.0.5");
  const baseRec = {
    tree: r7.tree, commit: r7.sha, command: stdCmd.command, args: stdCmd.args, result: "green", failed: [],
    startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), history: [],
  };
  for (const [label, broken, pattern] of [
    ["docs-only CI scope", { ...baseRec, ci: { tree: r7.tree, commit: r7.sha, check: "validate", scope: "docs-only", runId: 701, conclusion: "success" } }, /ci\.scope должен быть full/],
    ["cancelled CI conclusion", { ...baseRec, ci: { tree: r7.tree, commit: r7.sha, check: "validate", scope: "full", runId: 701, conclusion: "cancelled" } }, /ci\.conclusion=success/],
    ["red host part", { ...baseRec, host: { platform: "darwin", result: "red", exitCode: 1 } }, /успешную локальную часть host/],
    ["malformed ownerOverride", { ...baseRec, ownerOverride: { by: "", reason: "" } }, /неверное поле ownerOverride/],
  ]) {
    atomicJson(releaseVerificationFile(f.root, r7.tree), broken);
    assert.throws(() => readAndValidateReleaseRecord({ root: f.root, repo: f.repo, commit: r7.sha, env: f.env }), pattern, label);
  }
  atomicJson(releaseVerificationFile(f.root, r7.tree), {
    ...baseRec,
    ownerOverride: { by: "owner", reason: "accepted with green CI", recordedAt: new Date().toISOString() },
  });
  const gh7 = makeCiGh();
  const pub7 = publishPackRelease({ root: f.root, repo: f.repo, tag: "v1.0.5", commit: r7.sha, githubRepo: "example/mono", gh: gh7.gh, env: f.env });
  assert.equal(pub7.ok, true);
  assert.match(pub7.status.description, /Owner override \(owner\)/);
});

test("MONO-1485 P3: release macOS test suite covers every test skipped outside macOS and requireMacTests enforces completeness", async () => {
  const {
    MAC_TESTS,
    RELEASE_MAC_PATTERNS,
    RELEASE_MAC_RUNS,
    LINUX_ONLY_TESTS,
    declaredTests,
    missingMacTest,
    requireMacTests,
  } = await import("./host-verification.mjs");

  const macOnlyTitles = source => {
    const platform = `process\\.platform(?!\\s*!==\\s*["']linux["'])`;
    const names = [...source.matchAll(new RegExp(`^const (\\w+) = [^\\n]*${platform}`, "gm"))].map(match => match[1]);
    const only = new RegExp([
      `\\bskip\\b[^\\n]*(?:${[platform, ...names.map(name => `\\b${name}\\b`)].join("|")})`,
      `process\\.platform\\s*!==\\s*["']darwin["']`,
      `^[^\\n]*process\\.platform\\s*===\\s*["']darwin["']\\s*\\)\\s*test\\(`,
    ].join("|"));
    return declaredTests(source).filter(item => only.test(item.block)).map(item => item.title);
  };

  // 1. Every declared pattern in MAC_TESTS and RELEASE_MAC_PATTERNS exists in its selected file.
  const macTitles = MAC_TESTS.filter(arg => arg.endsWith(".test.mjs")).flatMap(file =>
    [...fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8").matchAll(/^\s*test\((["'`])(.+?)\1/gm)].map(match => match[2]));
  const macNames = MAC_TESTS.find(arg => arg.startsWith("--test-name-pattern=")).match(/\^\((.+)\)$/)[1].split("|");
  assert.deepEqual(macNames.filter(name => !macTitles.some(title => title.startsWith(name))), []);
  const releaseSources = RELEASE_MAC_RUNS.flat().filter(arg => arg.endsWith(".test.mjs"))
    .map(file => fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
  const releaseTitles = releaseSources.flatMap(macOnlyTitles);
  assert.deepEqual(RELEASE_MAC_PATTERNS.filter(name => !name.startsWith("AE8 teardown ") && !releaseTitles.some(title => title?.startsWith(name))), []);
  assert.ok(LINUX_ONLY_TESTS.every(name => releaseSources.some(source => declaredTests(source).some(item => item.title === name))));

  // 2. Every test skipped outside macOS across scripts/*.test.mjs runs in MAC_TESTS or RELEASE_MAC_RUNS.
  const selected = [MAC_TESTS, ...RELEASE_MAC_RUNS].map(run => ({
    files: run.filter(arg => arg.endsWith(".test.mjs")),
    pattern: new RegExp(run.find(arg => arg.startsWith("--test-name-pattern="))?.split("=")[1] ?? ""),
  }));
  const missing = (file, source) => macOnlyTitles(source).filter(title =>
    !selected.some(run => run.files.includes(file) && (run.pattern.source === "(?:)" || (title !== null && run.pattern.test(title)))));
  const dir = new URL("./", import.meta.url);
  const found = [];
  for (const name of fs.readdirSync(dir, { recursive: true }).filter(name => name.endsWith(".test.mjs"))) {
    const source = fs.readFileSync(new URL(name, dir), "utf8");
    const file = `scripts/${name}`;
    assert.deepEqual(missing(file, source), [], `${file}: add these macOS tests to RELEASE_MAC_RUNS in scripts/host-verification.mjs`);
    if (macOnlyTitles(source).length) found.push(name);
  }
  for (const name of ["host-verification-sandbox.test.mjs", "orphan-guard.test.mjs"]) {
    assert.ok(found.includes(name), `${name}: its macOS tests are no longer detected`);
  }

  // 3. requireMacTests fails on any skipped, failed, or missing test (except LINUX_ONLY_TESTS).
  const sources = {
    "scripts/host-verification-sandbox.test.mjs": `test("SwiftPM builds", () => {});\n]) test("refuses: " + label, () => {});\ntest("${LINUX_ONLY_TESTS[0]}", () => {});\n`,
  };
  const read = file => sources[file] ?? "";
  const names = [...macNames, ...RELEASE_MAC_PATTERNS, "SwiftPM builds", "refuses: a"];
  const tap = (change = {}) => names.filter(name => change[name] !== null)
    .map((name, i) => `${change[name] === "not ok" ? "not ok" : "ok"} ${i + 1} - ${name.replaceAll("#", "\\#")}${change[name]?.startsWith("#") ? ` ${change[name]}` : ""}\n`).join("");
  requireMacTests(tap() + `ok 99 - ${LINUX_ONLY_TESTS[0]} # SKIP Linux required\n`, read, true);
  for (const name of ["SwiftPM builds", "refuses: a"]) {
    assert.throws(() => requireMacTests(tap({ [name]: "# SKIP reason" }), read, true), err => err.message.includes(`macOS test skipped: ${name}`), name);
    assert.throws(() => requireMacTests(tap({ [name]: "not ok" }), read, true), /macOS test failed: /, name);
    assert.throws(() => requireMacTests(tap({ [name]: null }), read, true), /no passing macOS test for /, name);
    assert.ok(missingMacTest(names.filter(item => item !== name), read, true), name);
  }
  assert.throws(() => requireMacTests(tap() + "    ok 1 - inner # SKIP\n", read, true), /macOS test skipped: inner/);
  assert.throws(() => requireMacTests(tap() + `not ok 99 - ${LINUX_ONLY_TESTS[0]}\n`, read, true), /macOS test failed: Linux/);
  assert.equal(missingMacTest(names, read, true), null);
});

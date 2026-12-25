import { registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
import { copyPluginFixture, writeWatcherFixture } from './plugin-fixture.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test, atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { changedPaths, withLock } from "./runtime.mjs";
import { effectivePins, sha256File, admitCollection } from "./orchestrator/command-state.mjs";
import { checkSpawnAvailability } from "./orchestrator/launch.mjs";
import { renderDispatch } from "./orchestrator/dispatch.mjs";
import { ideaDispatchFixture } from './fixtures/idea-dispatch.mjs';
import { guardScratch, ownerWatchdog, reapScratch } from './test-fixtures/fixture-processes.mjs';
process.env.MONO_CODEX_PROBE_BIN ??= new URL('./test-fixtures/fake-codex-linear.mjs', import.meta.url).pathname; // MONO-509 Linear path probe
process.env.MONO_LOGIN_PROBE_BIN ??= new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname; // MONO-516: never the real CLI login

const scenarios = ["clean-branch", "file-edit", "prefix-edit", "rename", "release", "forged-release", "branch-removes-policy", "inherited-after-rebase", "no-pins", "no-policy", "branch-introduces-policy", "own-fragment", "other-fragment", "own-fragment-symlink"];
test("landing U2 named gate fixtures", async t => {
  for (const scenario of scenarios) await t.test(scenario, async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-landing-gate-"));
    const catalog = registerFixtureCatalog(scratch);
    try {
      const repo = path.join(scratch, "repo"), root = path.join(scratch, "root"), evidence = path.join(scratch, "evidence"), skills = path.join(scratch, "skills");
      for (const dir of [repo, root, evidence, skills]) fs.mkdirSync(dir);
      const git = (...args) => { const r = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
      const write = (file, body) => { const target = path.join(repo, file); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, body); };
      // MONO-518: own-fragment/other-fragment put the fragment dir under serialPaths: only the task's own fragment passes.
      const fragments = ["own-fragment", "other-fragment", "own-fragment-symlink"].includes(scenario);
      const policy = { serialPaths: ["CHANGELOG.md", "shared/", ...(fragments ? ["changelog.d/"] : [])], changelog: { fragmentDir: "changelog.d", target: "CHANGELOG.md", heading: "## [Unreleased]" } };
      const config = ["no-policy", "branch-introduces-policy"].includes(scenario) ? {} : { landing: policy };
      write(".agents/mono-workflow.config.json", JSON.stringify(config)); write("CHANGELOG.md", "original\n"); write("shared/file.md", "original\n");
      git("init", "-b", "main"); git("add", "."); git("commit", "-m", "base"); const launchBase = git("rev-parse", "HEAD"); git("checkout", "-b", "task");
      if (["file-edit", "release", "forged-release", "branch-removes-policy", "no-pins", "no-policy", "branch-introduces-policy"].includes(scenario)) write("CHANGELOG.md", "task change\n");
      if (scenario === "prefix-edit") write("shared/new.md", "task change\n");
      if (scenario === "own-fragment") write("changelog.d/MONO-999.md", "- own note\n");
      if (scenario === "other-fragment") write("changelog.d/MONO-1.md", "- other note\n");
      if (scenario === "own-fragment-symlink") { fs.mkdirSync(path.join(repo, "changelog.d")); fs.symlinkSync("../CHANGELOG.md", path.join(repo, "changelog.d/MONO-999.md")); }
      if (scenario === "rename") git("mv", "CHANGELOG.md", "renamed.md");
      if (scenario === "branch-removes-policy") write(".agents/mono-workflow.config.json", "{}");
      if (scenario === "branch-introduces-policy") write(".agents/mono-workflow.config.json", JSON.stringify({ landing: policy }));
      write("task.md", "task\n"); git("add", "."); git("commit", "-m", "task");
      if (scenario === "inherited-after-rebase") {
        git("checkout", "main"); write("CHANGELOG.md", "sibling release\n"); git("add", "."); git("commit", "-m", "sibling release"); git("checkout", "task"); git("rebase", "main");
      }
      const head = git("rev-parse", "HEAD"), base = git("merge-base", "main", head);
      if (scenario === "rename") assert.ok(changedPaths(repo, base, head).includes("CHANGELOG.md"));
      if (scenario === "inherited-after-rebase") assert.ok(!changedPaths(repo, base, head).includes("CHANGELOG.md"));
      const pinsFile = path.join(root, "dispatch/MONO-999-a1/pins.json");
      const pins = { base: launchBase, release: scenario === "release", product: "fixture", root, worktree: repo, skillsRoot: skills, baseRef: "main", evidenceRoot: evidence,
        risk: "deep", critical: null, verification: { command: process.execPath, args: ["-e", "process.exit(0)"] }, workerWritableRoots: [repo] };
      atomicJson(pinsFile, pins); const binding = { file: pinsFile, digest: sha256File(pinsFile) };
      atomicJson(path.join(root, "workers.json"), { "MONO-999": { issue: "MONO-999", attempt: 1, stage: "mono-deliver", worktree: repo, packVersion: "fixture", sourceCommit: launchBase, surfaceRevision: 4, pins: binding, pinsVersion: 0 } });
      const request = { ...pins, head, collectionId: `preflight-collect:${head}:1`, pins: binding, collect: false };
      if (scenario === "forged-release") request.release = true;
      if (scenario === "no-pins") delete request.pins;
      const file = path.join(scratch, "request.json");
      const refused = ["file-edit", "prefix-edit", "rename", "forged-release", "branch-removes-policy", "no-pins", "other-fragment", "own-fragment-symlink"].includes(scenario);
      if (refused && scenario !== "no-pins") {
        await admitCollection(root, { issue: "MONO-999", attempt: 1, request: { ...request, collect: false } });
      }
      for (const collect of refused ? [false, true] : [false]) {
        atomicJson(file, { ...request, collect });
        const r = spawnSync(process.execPath, ["scripts/gate.mjs", "preflight", "--request", file], { encoding: "utf8" });
        assert.equal(r.status, refused ? 1 : 2, r.stdout + r.stderr);
        if (scenario === "no-pins") assert.match(r.stdout, /collection request mismatch: pins;/);
        else if (refused) {
          const touched = scenario === "prefix-edit" ? "shared/new.md" : scenario === "other-fragment" ? "changelog.d/MONO-1.md" : scenario === "own-fragment-symlink" ? "changelog.d/MONO-999.md" : "CHANGELOG.md";
          assert.ok(r.stdout.includes(`serial path touched: ${touched}`), r.stdout);
          assert.ok(r.stdout.includes(`landing.serialPaths on ${launchBase}`), r.stdout);
          assert.ok(r.stdout.includes("write changelog.d/<KEY>.md or dispatch a release task"), r.stdout);
        }
        assert.equal(fs.existsSync(path.join(evidence, `${head}.json`)), false, "no review receipt processed or collected");
      }
    } finally { catalog.unregister(); fs.rmSync(scratch, { recursive: true, force: true }); }
  });
});

test("landing U2 release stays the launch pin; an amended attempt is refused", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-landing-pins-"));
  try {
    const file = path.join(root, "pins.json"); atomicJson(file, { release: false });
    const entry = { pins: { file, digest: sha256File(file) } };
    assert.equal(effectivePins(entry).release, false);
    atomicJson(path.join(root, "pins.v1.json"), { pinsVersion: 1, release: true });
    assert.throws(() => effectivePins({ ...entry, pinsVersion: 1 }), /pins versions no longer exist/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("landing U2 two releases are refused under launch.lock, including direct spawn availability", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-landing-release-"));
  try {
    atomicJson(path.join(root, "control.json"), { state: "active" });
    const binding = key => { const file = path.join(root, `dispatch/${key}-a1/pins.json`); atomicJson(file, { release: true }); return { file, digest: sha256File(file) }; };
    const first = binding("MONO-998"), second = binding("MONO-999");
    atomicJson(path.join(root, "workers.json"), { "MONO-998": { issue: "MONO-998", pins: first, pinsVersion: 0, pid: null } });
    const request = { root, issue: "MONO-999", pins: second, config: {} };
    await withLock(path.join(root, "launch.lock"), () => assert.throws(() => checkSpawnAvailability(request), /release.*MONO-998/));
    atomicJson(path.join(root, "workers.json"), {});
    await withLock(path.join(root, "launch.lock"), () => assert.doesNotThrow(() => checkSpawnAvailability(request)));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("landing U2 dispatch renders landing block only with BASE policy", () => {
  const template = "before\n<!-- landing:start -->\n## Посадка\n{{landing_paths}}\n{{landing_fragments}}\n{{landing_release}}\n<!-- landing:end -->\nafter";
  assert.equal(renderDispatch(template, {}), "before\nafter");
  assert.match(renderDispatch(template, { landing_paths: "CHANGELOG.md", landing_fragments: "changelog.d", landing_release: "false" }), /## Посадка/);
  // MONO-457: the host verification block only for an attempt pinned with hostVerification.
  const host = "a\n<!-- host-verification:start -->\n## Проверка на хосте\n<!-- host-verification:end -->\nb";
  assert.equal(renderDispatch(host, {}), "a\nb");
  assert.equal(renderDispatch(host, { host_verification: true }), "a\n<!-- host-verification:start -->\n## Проверка на хосте\n<!-- host-verification:end -->\nb");
});

test("landing U2 installed dispatch validates release and reserves a single release for direct spawn", async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-landing-dispatch-"));
  guardScratch(scratch);
  const catalog = registerFixtureCatalog(scratch);
  const skills = path.join(scratch, "skills"), repo = path.join(scratch, "repo"), root = path.join(scratch, "root"), bin = path.join(scratch, "bin");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`,
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  const run = (cmd, args, cwd = process.cwd()) => spawnSync(cmd, args, { cwd, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const pass = r => { assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout.trim(); };
  const git = (...args) => pass(run("git", args, repo));
  const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  let pid, passed = false;
  try {
    for (const dir of [repo, bin, root]) fs.mkdirSync(dir, { recursive: true });
    copyPluginFixture(skills);
    write(path.join(bin, "codex"), `#!/usr/bin/env node\n${ownerWatchdog()}\nconsole.log(JSON.stringify({type:"thread.started",thread_id:"landing-fixture"}));setInterval(()=>{},1000);\n`); fs.chmodSync(path.join(bin, "codex"), 0o700);
    atomicJson(path.join(root, "control.json"), { state: "active" }); atomicJson(path.join(root, "workers.json"), {});
    writeWatcherFixture(root, env);
    git("init", "-b", "main"); const origin = path.join(scratch, "origin.git"); pass(run("git", ["init", "--bare", origin])); git("remote", "add", "origin", origin);
    const config = JSON.parse(fs.readFileSync(".agents/mono-workflow.config.json"));
    config.orchestration.transport = "codex-cli";
    config.models = { ...config.models, roles: { ...config.models?.roles, "worker-default": { engine: "codex" }, "worker-complex": { engine: "codex" } } };
    config.ideaGate = { since: '2026-10-17' };
    delete config.landing;
    config.orchestration.dispatch = { product: "landing", evidenceRoot: path.join(scratch, "evidence"), openDecisions: 0, lifecycle_moves: [], verification: { command: "node", args: ["scripts/verify.mjs"] } };
    const configFile = path.join(repo, ".agents/mono-workflow.config.json"); write(configFile, JSON.stringify(config)); write(path.join(repo, ".gitignore"), ".worktrees/\n");
    git("add", "."); git("commit", "-m", "base"); git("push", "origin", "main");
    const snapshot = path.join(scratch, "snapshot");
    write(path.join(snapshot, "issue-MONO-999.md"), "# Landing fixture\n# Что сделать\nLanding.\n# Готовность агента\nAFK\n# Покрытие PRD/Spec\nU1\n# Как проверить\nLanding.\n# Ключевые контракты\nLanding.\nРиск: standard\n");
    for (const file of ["approval.md", "project-brief.md", "prd.md", "tech-spec.md"]) write(path.join(snapshot, file), "Approved landing fixture.\n");
    ideaDispatchFixture(snapshot);
    const runtime = path.join(skills, "scripts"), extras = path.join(scratch, "roots.json"); atomicJson(extras, [path.join(scratch, "temp")]); fs.mkdirSync(path.join(scratch, "temp"));
    const args = [path.join(runtime, "orchestrator/dispatch.mjs"), "--root", root, "--config", configFile, "--snapshot", snapshot, "--issue", "MONO-999", "--profile", "full", "--worker-writable-roots", extras];
    await t.test("invalid-release-flag", () => {
      for (const value of ["yes", "TRUE", "1"]) { const r = run(process.execPath, [...args, "--release", value]); assert.equal(r.status, 1); assert.match(r.stderr, /--release must be true or false/); }
      assert.equal(fs.existsSync(path.join(root, "attempts.json")), false);
    });
    await t.test("no-policy-dispatch", () => {
      const launched = JSON.parse(pass(run(process.execPath, args))); pid = launched.pid;
      const pins = JSON.parse(fs.readFileSync(launched.pins.file)); assert.equal(pins.release, false);
      assert.equal(fs.readFileSync(launched.dispatchFile, "utf8").includes("## Посадка"), false);
      process.kill(pid, "SIGTERM"); pid = null; atomicJson(path.join(root, "workers.json"), {});
    });
    config.landing = { serialPaths: ["CHANGELOG.md"], changelog: { fragmentDir: "changelog.d", target: "CHANGELOG.md", heading: "## [Unreleased]" } };
    write(configFile, JSON.stringify(config)); git("add", ".agents/mono-workflow.config.json"); git("commit", "-m", "enable landing"); git("push", "origin", "main");
    // A new dispatch still reuses its existing task worktree, whose branch can
    // change config independently. Rendering must use the new main BASE.
    const worktree = path.join(repo, ".worktrees/MONO-999"); pass(run("git", ["reset", "--hard", "origin/main"], worktree));
    await t.test("release-dispatch-and-direct-second-release", () => {
      const launched = JSON.parse(pass(run(process.execPath, [...args, "--release", "true"]))); pid = launched.pid;
      const pins = JSON.parse(fs.readFileSync(launched.pins.file)); assert.equal(pins.release, true);
      const text = fs.readFileSync(launched.dispatchFile, "utf8"); assert.match(text, /## Посадка/); assert.match(text, /Каталог записей: `changelog.d`; своя запись `changelog.d\/MONO-999.md` всегда в границах задачи/); assert.match(text, /Задача-релиз: true/);
      const request = JSON.parse(fs.readFileSync(launched.spawnFile)); request.issue = "MONO-998";
      const direct = path.join(scratch, "direct.json"); atomicJson(direct, request);
      const r = run(process.execPath, [path.join(runtime, "orchestrator/spawn.mjs"), "--request", direct]);
      assert.equal(r.status, 1); assert.match(r.stderr, /release task already registered: MONO-999/);
      assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(root, "workers.json")))).length, 1);
      assert.equal(JSON.parse(fs.readFileSync(path.join(root, "attempts.json")))["MONO-998"], undefined);
    });
    passed = true;
  } finally {
    if (pid) { try { process.kill(pid, "SIGTERM"); } catch { /* already exited */ } }
    catalog.unregister();
    // The detached collector may still write one more file while its folder goes.
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    // MONO-463: detached worker and collector children never outlive the test.
    const leaked = await reapScratch(scratch, { graceMs: 20_000 });
    if (passed) assert.deepEqual(leaked.map(row => row.command), [], "no fixture child outlives its test");
  }
});

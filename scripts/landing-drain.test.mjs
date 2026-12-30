import { registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
import { pinLegacyQaFixtureReports } from './test-fixtures/qa-publication.mjs';
import { copyPluginFixture, writeWatcherFixture } from './plugin-fixture.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { after, test, atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { ownerWatchdog } from "./test-fixtures/fixture-processes.mjs";
import { digest, processStart, withLock } from "./runtime.mjs";
import * as state from "./orchestrator/command-state.mjs";
import { checkSpawnAvailability, isLiveRegisteredWorker, resumeWorker } from "./orchestrator/launch.mjs";
import { stopWorker } from "./orchestrator/stop.mjs";
import { updateBlockers } from './verify-pack-state.mjs';
process.env.MONO_CODEX_PROBE_BIN ??= new URL('./test-fixtures/fake-codex-linear.mjs', import.meta.url).pathname; // MONO-509 Linear path probe

const script = path.resolve("scripts/orchestrator/landing-drain.mjs");
test('plugin update checks all products, including paused attempts, without changing registries', t => {
  const f = fixture(t), folder = path.join(f.scratch, 'plugin');
  fs.mkdirSync(folder); f.entry.packRoot = folder;
  atomicJson(f.pending, [f.record]); f.registry();
  const foreign = path.join(f.scratch, 'other-product'); fs.mkdirSync(foreign);
  const active = { ...f.entry, issue: 'MONO-902', pid: process.pid, pins: undefined, procStart: null };
  const paused = { ...active, issue: 'MONO-903', pid: null, packRoot: path.join(folder, 'older') };
  const unrelated = { ...active, issue: 'MONO-904', packRoot: path.join(f.scratch, 'elsewhere') };
  atomicJson(path.join(foreign, 'workers.json'), { active, paused, unrelated });
  const files = [path.join(f.root, 'workers.json'), path.join(foreign, 'workers.json')];
  const before = files.map(file => fs.readFileSync(file));
  const result = spawnSync(process.execPath, [path.resolve('scripts/verify-pack-state.mjs'), 'before-update', '--folder', folder, '--products-root', f.scratch], { env: f.env, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /other-product\/MONO-902/); assert.match(result.stderr, /other-product\/MONO-903/);
  assert.doesNotMatch(result.stderr, /MONO-901|MONO-904/);
  files.forEach((file, index) => assert.deepEqual(fs.readFileSync(file), before[index]));
});

test('plugin update lists unknown entries and still checks later products', t => {
  const products = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-update-'));
  t.after(() => fs.rmSync(products, { recursive: true, force: true }));
  const folder = path.join(products, 'plugin');
  const first = path.join(products, 'a-product'), second = path.join(products, 'z-product');
  for (const dir of [folder, first, second]) fs.mkdirSync(dir);
  const unknownFile = path.join(first, 'workers.json'), knownFile = path.join(second, 'workers.json');
  atomicJson(unknownFile, { foreign: { issue: 'X-1', attempt: 1, stage: 'mono-deploy' } });
  const paused = { issue: 'MONO-902', attempt: 1, stage: 'mono-deliver', pid: null, packRoot: path.join(folder, 'older') };
  const run = () => spawnSync(process.execPath, [path.resolve('scripts/verify-pack-state.mjs'), 'before-update', '--folder', folder, '--products-root', products], { encoding: 'utf8' });
  for (const blocking of [true, false]) {
    atomicJson(knownFile, { paused: { ...paused, packRoot: blocking ? paused.packRoot : path.join(products, 'elsewhere') } });
    const before = [unknownFile, knownFile].map(file => fs.readFileSync(file));
    const result = run();
    assert.equal(result.status, blocking ? 1 : 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^pack-state: unknown entries: a-product\/foreign$/m);
    if (blocking) assert.match(result.stderr, /update blocked: z-product\/MONO-902 attempt 1/);
    else {
      assert.match(result.stdout, /pack-state: update allowed/);
      assert.equal(result.stderr, '');
    }
    assert.deepEqual(updateBlockers(folder, products).unknown, [{ product: 'a-product', key: 'foreign' }]);
    [unknownFile, knownFile].forEach((file, index) => assert.deepEqual(fs.readFileSync(file), before[index]));
  }
  for (const field of ['packRoot']) {
    for (const value of ['relative/path', '', null, 42]) {
      atomicJson(unknownFile, { foreign: { [field]: value } });
      const result = run();
      assert.equal(result.status, 1, `${field}=${value}: ${result.stdout + result.stderr}`);
      assert.match(result.stderr, /packRoot unavailable: a-product\/foreign/);
    }
  }
  for (const contents of ['{', '[]']) {
    fs.writeFileSync(unknownFile, contents);
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /cannot read workers.json|invalid registry/);
  }
  fs.rmSync(unknownFile); fs.mkdirSync(unknownFile);
  assert.equal(run().status, 1, 'unreadable registry still refuses the update');
});
// Build the two commits once per test process. Copy the entire repository
// (including .git) so even a changed remote, branch or index stays local.
let seed;
after(() => { if (seed) fs.rmSync(seed.path, { recursive: true, force: true }); });
function copyRepository(repo, env) {
  const gitAt = (cwd, ...args) => {
    const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  if (!seed) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-drain-seed-"));
    try {
      gitAt(dir, "init", "-b", "main");
      gitAt(dir, "remote", "add", "origin", "https://github.com/owner/repo.git");
      const commit = (name, message) => {
        fs.writeFileSync(path.join(dir, name), name);
        gitAt(dir, "add", ".");
        gitAt(dir, "commit", "-m", message);
        return gitAt(dir, "rev-parse", "HEAD");
      };
      seed = { path: dir, mergeSha: commit("first", "merged"), tip: commit("second", "tip") };
    } catch (error) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }
  fs.cpSync(seed.path, repo, { recursive: true });
  return { git: (...args) => gitAt(repo, ...args), mergeSha: seed.mergeSha, tip: seed.tip };
}

function fixture(t, commandScript = script) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-drain-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const root = path.join(scratch, "root"), repo = path.join(scratch, "repo"), bin = path.join(scratch, "bin");
  for (const dir of [root, repo, bin]) fs.mkdirSync(dir);
  const env = { ...process.env, MONO_HOUSEKEEP_BACKGROUND: "0", PATH: bin + path.delimiter + process.env.PATH, DRAIN_MOCK: path.join(scratch, "github.json"),
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  // macOS worker sandbox denies ps. Substitute that OS boundary while real
  // process.kill, file locks, Git repositories and report confirmation run.
  fs.writeFileSync(path.join(bin, "ps"), `#!/bin/bash
for arg do
  if [[ "$arg" == -axo ]]; then
    echo "$PPID 1 $PPID S $UID fixture start"
    exit 0
  fi
done
echo "fixture start"
`);
  fs.chmodSync(path.join(bin, "ps"), 0o755);
  const { git, mergeSha, tip } = copyRepository(repo, env);
  const head = "a".repeat(40), issue = "MONO-901", config = path.join(repo, "config.json");
  atomicJson(config, { landing: { install: "wave-drain", validation: { check: "validate", timeoutSec: 1800 } } });
  const pinsFile = path.join(root, `dispatch/${issue}-a1/pins.json`);
  atomicJson(pinsFile, { baseRef: "origin/main", worktree: repo, release: true });
  const entry = { issue, attempt: 1, stage: "mono-deliver", worktree: repo, pid: 99999999, procStart: "old process", thread_id: "thread",
    config,
    packVersion: "fixture", sourceCommit: mergeSha, surfaceRevision: 4, spawned_at: "2020-01-01T00:00:00Z",
    pins: { file: pinsFile, digest: state.sha256File(pinsFile) }, pinsVersion: 0 };
  const reportFile = path.join(root, `reports/${issue}-phase-ship.json`);
  const report = { ...entry, phase: "ship", sequence: 1, kind: "phase", head, status: "green", publishedAt: new Date().toISOString(),
    certificate: `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nPR: https://github.com/owner/repo/pull/901\nHead SHA: ${head}\n`,
    linear_mutations_pending: [], capsule: { phase: "ship", head, decisions: [], open_queue: [], writable_roots: [repo] } };
  const confirmFile = path.join(root, `confirmations/${issue}-phase-ship-a1-s1.confirmed.json`);
  const predecessors = (value, file) => { for (const phase of ["code", "preflight"]) atomicJson(file.replace("-phase-ship.json", `-phase-${phase}.json`),
    { ...value, phase, status: undefined, certificate: undefined, capsule: { ...value.capsule, phase } }); };
  const publish = () => { predecessors(report, reportFile); atomicJson(reportFile, report); atomicJson(confirmFile, { report, issue, attempt: 1, phase: "ship", sequence: 1, status: "confirmed", reportDigest: digest(report), results: [] }); };
  const workers = { [issue]: entry }, registry = () => atomicJson(path.join(root, "workers.json"), workers);
  registry(); publish(); atomicJson(path.join(root, "control.json"), { state: "active", halt: false });
  const record = { repo: "owner/repo", issue, attempt: 1, pr: 901, head, mergeSha, mergedAt: "2026-10-01T00:00:00Z", guard: { code: 0, outcome: "pass" } };
  const pending = path.join(root, "landing/pending-install.json");
  const mock = { pr: { number: 901, merged: true, state: "closed", merged_at: record.mergedAt, merge_commit_sha: mergeSha, head: { sha: head }, base: { ref: "main", repo: { full_name: "owner/repo" } } }, tip, conclusion: "success" };
  const github = () => atomicJson(env.DRAIN_MOCK, mock); github();
  fs.writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env node
const fs = require('node:fs'), m = JSON.parse(fs.readFileSync(process.env.DRAIN_MOCK)), e = process.argv[3];
if (e.startsWith('repos/owner/repo/pulls/')) console.log(JSON.stringify(m.prs?.[e.split('/')[4]] ?? m.pr));
else if (e === 'repos/owner/repo/branches/main') console.log(JSON.stringify({name:'main',commit:{sha:m.tip}}));
else if (e.startsWith('repos/owner/repo/commits/') && e.endsWith('/check-runs?filter=all&per_page=100&page=1')) console.log(JSON.stringify({total_count:1,check_runs:[{id:1,name:'validate',head_sha:e.split('/')[4],status:'completed',conclusion:m.conclusion,completed_at:'2026-10-01T00:00:00Z'}]}));
else { console.error('unexpected GitHub endpoint: '+e); process.exit(71); }
`); fs.chmodSync(path.join(bin, "gh"), 0o755);
  const args = (command, more = []) => [commandScript, command, "--root", root, "--config", config, "--json", ...more];
  const run = (command, more = []) => spawnSync(process.execPath, args(command, more), { cwd: repo, env, encoding: "utf8" });
  return { scratch, root, repo, env, git, tip, mergeSha, head, issue, entry, workers, registry, report, reportFile, confirmFile, publish, predecessors, record, pending, mock, github, run, args, config };
}

test("landing fixtures keep Git changes private and report the requesting process", t => {
  const first = fixture(t);
  first.git("remote", "set-url", "origin", "https://github.com/fork/repo.git");
  first.git("checkout", "-b", "local");
  first.git("rm", "second");
  const next = fixture(t);
  assert.equal(next.git("remote", "get-url", "origin"), "https://github.com/owner/repo.git");
  assert.equal(next.git("branch", "--show-current"), "main");
  assert.equal(next.git("rev-parse", "HEAD"), first.tip);
  assert.equal(next.git("rev-parse", "HEAD^"), first.mergeSha);
  assert.equal(next.git("status", "--porcelain", "--untracked-files=no"), "");
  const ps = (...args) => spawnSync("ps", args, { env: next.env, encoding: "utf8" }).stdout.trim();
  assert.equal(ps("-p", String(process.pid), "-o", "lstart="), "fixture start");
  assert.equal(ps("-ww", "-axo", "pid=,command="), `${process.pid} 1 ${process.pid} S ${process.getuid()} fixture start`);
});

function prFieldFixture(t, value) {
  const f = fixture(t);
  f.report.certificate = f.report.certificate.replace("PR: https://github.com/owner/repo/pull/901", `PR: ${value}`);
  f.record.pr = f.mock.pr.number = 121;
  f.publish(); f.github();
  return f;
}

function assertRecordRefused(f, args, reason, pr = "121") {
  atomicJson(f.pending, [{ ...f.record, issue: "MONO-900", pr: 900 }]);
  const ledger = path.join(f.root, "ledger.md"); fs.writeFileSync(ledger, "existing ledger\n");
  const before = [fs.readFileSync(f.pending), fs.readFileSync(ledger)];
  const r = f.run("record", ["--issue", f.issue, "--attempt", "1", "--pr", pr, ...args]);
  assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stderr, reason);
  assert.deepEqual(fs.readFileSync(f.pending), before[0], "refusal preserves pending records byte for byte");
  assert.deepEqual(fs.readFileSync(ledger), before[1], "refusal preserves the ledger byte for byte");
  assert.doesNotMatch(fs.readFileSync(ledger, "utf8"), / LANDED /);
}

const acceptedPrFields = [
  ["bare-number", "121"],
  ["hash-number", "#121"],
  ["URL", "https://github.com/owner/repo/pull/121"],
  ["number-and-URL", "121 https://github.com/owner/repo/pull/121"],
  ["slash-separated", "121 / https://github.com/owner/repo/pull/121"],
  ["Markdown-link", "[#121](https://github.com/owner/repo/pull/121)"],
  ["comma-separated", "121, https://github.com/owner/repo/pull/121"]
];
for (const [name, value] of acceptedPrFields) {
  test(`landing MONO-116 ${name} certificate records one PR`, t => {
    const f = prFieldFixture(t, value);
    const r = f.run("record", ["--issue", f.issue, "--attempt", "1", "--pr", "121"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const [record] = JSON.parse(fs.readFileSync(f.pending));
    assert.equal(record.repo, "owner/repo"); assert.equal(record.pr, 121); assert.equal(record.head, f.head);
    assert.equal(fs.readFileSync(path.join(f.root, "ledger.md"), "utf8").split(" LANDED ").length, 2);
    assert.equal(f.run("status").status, 0, "accepted certificate also classifies a stopped attempt as landed");
  });
  for (const scenario of ["different-pr-same-head", "wrong-head", "another-attempt", "foreign-repo", "wrong-branch"]) {
    test(`landing MONO-116 ${name} certificate rejects ${scenario} without writes`, t => {
      const f = prFieldFixture(t, value); let pr = "121";
      if (scenario === "different-pr-same-head") {
        pr = "122"; f.mock.prs = { 122: { ...f.mock.pr, number: 122 } };
      }
      if (scenario === "wrong-head") f.mock.pr.head.sha = "b".repeat(40);
      if (scenario === "another-attempt") f.report.attempt = 2;
      if (scenario === "foreign-repo") f.mock.pr.base.repo.full_name = "other/repo";
      if (scenario === "wrong-branch") f.mock.pr.base.ref = "other";
      f.publish(); f.github();
      assertRecordRefused(f, [], scenario === "different-pr-same-head" ? /PR does not match confirmed ship certificate/ : /mismatch|registry-correlated|absent/, pr);
    });
  }
}

for (const [name, value, reason] of [
  ["foreign-URL-repository", "https://github.com/other/repo/pull/121", /repository mismatch/],
  ["empty", "", /valid PR number/],
  ["missing-component-separator", "121#121", /valid PR number/],
  ["unsafe-number", "9007199254740992", /valid PR number/],
  ["separators-only", " / , []() ", /valid PR number/]
]) {
  test(`landing MONO-116 rejects ${name} PR field without writes`, t => {
    const f = prFieldFixture(t, value); assertRecordRefused(f, [], reason);
  });
}

test("landing U7 attempt state: conservative order and stopped landed identity", async t => {
  const f = fixture(t);
  const priorPath = process.env.PATH; process.env.PATH = f.env.PATH; t.after(() => { process.env.PATH = priorPath; });
  assert.equal(typeof state.attemptState, "function", "shared attempt classification is required");
  const classify = () => state.attemptState(f.root, f.entry);
  assert.equal(classify().state, "active", "stopped without landing is active");
  atomicJson(f.pending, [f.record]); assert.equal(classify().state, "landed");
  f.entry.pid = process.pid; f.entry.procStart = processStart(process.pid); assert.equal(classify().state, "active", "live pid wins over landing");
  f.entry.procStart = "different start"; assert.equal(classify().state, "landed", "reused pid is stopped");
  f.entry.pid = null; assert.equal(classify().state, "active", "unfinished start is active");
  const { pid, thread_id, procStart, ...session } = f.entry, visible = { ...session, visible: true };
  assert.equal(state.attemptState(f.root, visible).state, "active", "MONO-1215: a merged but unstopped visible session is active");
  const workersFile = path.join(f.root, "workers.json"); atomicJson(workersFile, { [f.issue]: visible });
  assert.equal(isLiveRegisteredWorker(visible), true);
  await stopWorker({ root: f.root, issue: f.issue, reason: "merged", kill: () => assert.fail("no process to signal") });
  const stopped = JSON.parse(fs.readFileSync(workersFile, "utf8"))[f.issue];
  assert.equal(isLiveRegisteredWorker(stopped), false);
  assert.equal(state.attemptState(f.root, stopped).state, "landed", "a stopped visible session is landed");
  f.registry();
  f.entry.pid = 99999999;
  f.report.attempt = 2; f.publish(); assert.equal(classify().state, "active", "foreign report is active");
  fs.writeFileSync(f.reportFile, "unreadable JSON"); assert.equal(classify().state, "active");
  f.report.attempt = 1; f.publish(); fs.unlinkSync(f.confirmFile); assert.equal(classify().state, "landed", "a green ship report needs no confirmation: the worker read its certificate back");
  f.publish(); const mergeSha = f.record.mergeSha; f.record.mergeSha = "invalid"; atomicJson(f.pending, [f.record]);
  assert.equal(classify().state, "active", "malformed landing is uncertain"); f.record.mergeSha = mergeSha;
  f.publish(); f.record.attempt = 2; atomicJson(f.pending, [f.record]); assert.equal(classify().state, "active", "another attempt's landing cannot release this one");
  f.record.attempt = 1; atomicJson(f.pending, [f.record]); f.entry.pins = null; assert.equal(classify().state, "active", "missing pins is active");
});

test("landing U7 release slot is released only by stopped landed attempts", t => {
  const f = fixture(t), file = path.join(f.root, "next-pins.json"); atomicJson(file, { release: true });
  const request = { root: f.root, issue: "MONO-902", pins: { file, digest: state.sha256File(file) }, config: {} };
  assert.throws(() => checkSpawnAvailability(request), /release.*MONO-901/);
  atomicJson(f.pending, [f.record]);
  assert.doesNotThrow(() => checkSpawnAvailability(request));
  f.entry.pid = process.pid; f.entry.procStart = processStart(process.pid); f.registry(); assert.throws(() => checkSpawnAvailability(request), /release.*MONO-901/);
});

test("landing U7 record authenticates merged PR and preserves first guard outcome", t => {
  const f = fixture(t), args = ["--issue", f.issue, "--attempt", "1", "--pr", "901"];
  f.mock.conclusion = "failure"; f.github();
  let r = f.run("record", args); assert.equal(r.status, 0, r.stdout + r.stderr);
  const records = JSON.parse(fs.readFileSync(f.pending)); assert.equal(records.length, 1); assert.equal(records[0].guard.code, 1);
  f.mock.conclusion = "success"; f.github(); r = f.run("record", args); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pending)), records, "identical record is immutable");
  assert.equal(fs.readFileSync(path.join(f.root, "ledger.md"), "utf8").split(" LANDED ").length, 2);
  f.mock.pr.merge_commit_sha = f.tip; f.github(); r = f.run("record", args); assert.equal(r.status, 1); assert.match(r.stderr, /conflict/);
});

for (const scenario of ["foreign-repo", "different-pr-same-head", "wrong-branch", "wrong-head", "not-merged", "queued-write", "foreign-certificate"]) {
  test(`landing U7 record rejects ${scenario}`, t => {
    const f = fixture(t); let pr = "901";
    if (scenario === "foreign-repo") f.mock.pr.base.repo.full_name = "other/repo";
    if (scenario === "different-pr-same-head") pr = "902";
    if (scenario === "wrong-branch") f.mock.pr.base.ref = "other";
    if (scenario === "wrong-head") f.mock.pr.head.sha = "b".repeat(40);
    if (scenario === "not-merged") f.mock.pr.merged = false;
    if (scenario === "queued-write") {
      const id = `preflight-collect:${f.head}:1`;
      f.report.linear_mutations_pending = f.report.capsule.open_queue = [{ id, operation: "preflight-collect", target: f.head, payload: { request: { collectionId: id } } }];
      f.publish();
    }
    if (scenario === "foreign-certificate") { f.report.certificate = f.report.certificate.replace(f.issue, "MONO-902"); f.publish(); }
    f.github(); const r = f.run("record", ["--issue", f.issue, "--attempt", "1", "--pr", pr]);
    assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stderr, /mismatch|certificate|ENOENT|queued writes/); assert.equal(fs.existsSync(f.pending), false);
  });
}

test("landing U7 numeric certificate records the right PR in the request repository", t => {
  const f = fixture(t);
  f.report.certificate = f.report.certificate.replace("https://github.com/owner/repo/pull/901", "901"); f.publish();
  const r = f.run("record", ["--issue", f.issue, "--attempt", "1", "--pr", "901"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [record] = JSON.parse(fs.readFileSync(f.pending)), { guard, ...identity } = record;
  const { guard: expectedGuard, ...expectedIdentity } = f.record;
  assert.deepEqual(identity, expectedIdentity); assert.equal(guard.code, expectedGuard.code);
  assert.equal(f.run("status").status, 0, "numeric certificate also classifies the stopped attempt as landed");
  atomicJson(path.join(f.root, "control.json"), { state: "active", halt: true });
  const verified = f.run("verify", ["--install-sha", f.tip]); assert.equal(verified.status, 0, verified.stdout + verified.stderr);
});

for (const scenario of ["different-pr-same-head", "wrong-head", "another-attempt", "wrong-branch", "foreign-repo"]) {
  test(`landing U7 numeric certificate rejects ${scenario}`, t => {
    const f = fixture(t); let pr = "901";
    f.report.certificate = f.report.certificate.replace("https://github.com/owner/repo/pull/901", "901");
    if (scenario === "different-pr-same-head") pr = "902";
    if (scenario === "wrong-head") f.mock.pr.head.sha = "b".repeat(40);
    if (scenario === "another-attempt") f.report.attempt = 2;
    if (scenario === "wrong-branch") f.mock.pr.base.ref = "other";
    if (scenario === "foreign-repo") f.mock.pr.base.repo.full_name = "other/repo";
    f.publish(); f.github();
    const r = f.run("record", ["--issue", f.issue, "--attempt", "1", "--pr", pr]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /mismatch|certificate|registry-correlated|absent/); assert.equal(fs.existsSync(f.pending), false);
  });
}

test("landing U7 URL certificate must name the explicit record repository", t => {
  const f = fixture(t);
  const r = f.run("record", ["--repo", "other/repo", "--issue", f.issue, "--attempt", "1", "--pr", "901"]);
  assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stderr, /repository.*mismatch/);
  assert.equal(fs.existsSync(f.pending), false);
});

test("landing U7 numeric certificate binds to an explicit repository with a fork origin", t => {
  const f = fixture(t); f.git("remote", "set-url", "origin", "git@github.com:fork/repo.git");
  f.report.certificate = f.report.certificate.replace("https://github.com/owner/repo/pull/901", "901"); f.publish();
  const r = f.run("record", ["--repo", "owner/repo", "--issue", f.issue, "--attempt", "1", "--pr", "901"]);
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(JSON.parse(fs.readFileSync(f.pending))[0].repo, "owner/repo");
});

test("landing U7 status lists every active attempt and excludes stopped landed", t => {
  const f = fixture(t); atomicJson(f.pending, [f.record]);
  let r = f.run("status"); assert.equal(r.status, 0, r.stdout + r.stderr);
  f.entry.pid = process.pid; f.entry.procStart = "fixture start"; f.registry();
  f.workers["MONO-902"] = { ...f.entry, issue: "MONO-902", pid: null }; f.registry();
  r = f.run("status"); assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).blockers.map(row => row.issue), ["MONO-901", "MONO-902"]);
  assert.ok(JSON.parse(r.stdout).blockers.every(row => row.reason));
});

test('landing pack installer reuses verify and close while holding dispatch and launch locks', t => {
  const f = fixture(t); atomicJson(f.pending, [f.record]);
  atomicJson(path.join(f.root, 'control.json'), { state: 'idle', halt: true });
  const args = { root: f.root, config: f.config, worktree: f.repo, 'install-sha': f.tip, evidence: 'all installed places and fresh sessions verified' };
  const code = `import {withLock} from ${JSON.stringify(path.resolve('scripts/runtime.mjs'))};
import {verify,close} from ${JSON.stringify(script)};
import {verifyInstallQuiescence} from ${JSON.stringify(path.resolve('scripts/pack-install.mjs'))};
const args=${JSON.stringify(args)};
await withLock(args.root+'/dispatch.lock',()=>withLock(args.root+'/launch.lock',async()=>{
  verifyInstallQuiescence(args.root,[args.root],args.config,true);
  const verified=await verify(args,{underInstallLocks:true});if(verified.code!==0)throw new Error('verify failed');
  const closed=await close(args,{underInstallLocks:true});if(closed.code!==0)throw new Error('close failed');
}));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: f.repo, env: f.env, encoding: 'utf8', timeout: 120_000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pending)), []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, `landing/installed/${f.tip}.json`))).evidence, args.evidence);
  assert.ok(JSON.parse(fs.readFileSync(path.join(f.root, 'workers.json')))[f.issue], 'landed provenance remains intact');
});

test('landing breaking installation does not count a paused record as landed quiescence', t => {
  const f = fixture(t); atomicJson(f.pending, [f.record]); f.entry.pid = null; f.registry();
  atomicJson(path.join(f.root, 'control.json'), { state: 'idle', halt: true });
  const code = `import {verifyInstallQuiescence} from ${JSON.stringify(path.resolve('scripts/pack-install.mjs'))};verifyInstallQuiescence(${JSON.stringify(f.root)},[${JSON.stringify(f.root)}],${JSON.stringify(f.config)},true);`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: f.repo, env: f.env, encoding: 'utf8' });
  assert.equal(result.status, 1); assert.match(result.stderr, /not quiescent/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'workers.json')))[f.issue].pid, null);
});

test('landing installer recovers dead pending and guard locks left by a killed wave process', t => {
  const f = fixture(t); atomicJson(f.pending, [f.record]); atomicJson(path.join(f.root, 'control.json'), { state: 'idle', halt: true });
  const pendingLock = `${f.pending}.lock`, guardLock = path.join(f.root, `landing/guard/${f.tip}.json.lock`);
  const writer = `import {withLock} from ${JSON.stringify(path.resolve('scripts/runtime.mjs'))};await withLock(${JSON.stringify(pendingLock)},()=>withLock(${JSON.stringify(guardLock)},()=>process.kill(process.pid,'SIGKILL')));`;
  const killed = spawnSync(process.execPath, ['--input-type=module', '-e', writer], { cwd: f.repo, env: f.env, detached: true, encoding: 'utf8' });
  assert.equal(killed.signal, 'SIGKILL'); assert.ok(fs.existsSync(pendingLock)); assert.ok(fs.existsSync(guardLock));
  const args = { root: f.root, config: f.config, worktree: f.repo, 'install-sha': f.tip, evidence: 'all installed places verified' };
  const recovery = `import {withLock} from ${JSON.stringify(path.resolve('scripts/runtime.mjs'))};import {recoverInstallWave,verifyInstallQuiescence} from ${JSON.stringify(path.resolve('scripts/pack-install.mjs'))};import {verify,close} from ${JSON.stringify(script)};const args=${JSON.stringify(args)};
await withLock(args.root+'/dispatch.lock',()=>withLock(args.root+'/launch.lock',async()=>{await recoverInstallWave(args.root,args['install-sha']);verifyInstallQuiescence(args.root,[args.root],args.config,true);await verify(args,{underInstallLocks:true});await close(args,{underInstallLocks:true});}));`;
  const recovered = spawnSync(process.execPath, ['--input-type=module', '-e', recovery], { cwd: f.repo, env: f.env, detached: true, encoding: 'utf8', timeout: 120_000 });
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pending)), []); assert.ok(!fs.existsSync(pendingLock)); assert.ok(!fs.existsSync(guardLock));
  assert.ok(JSON.parse(fs.readFileSync(path.join(f.root, 'workers.json')))[f.issue]);
});

test('landing installer does not reclaim a live nested lock', t => {
  const f = fixture(t), file = `${f.pending}.lock`;
  const code = `import fs from 'node:fs';import {withLock} from ${JSON.stringify(path.resolve('scripts/runtime.mjs'))};import {recoverInstallWave} from ${JSON.stringify(path.resolve('scripts/pack-install.mjs'))};
await withLock(${JSON.stringify(file)},async()=>{const before=fs.readFileSync(${JSON.stringify(file)});let refused=false;try{await recoverInstallWave(${JSON.stringify(f.root)},${JSON.stringify(f.tip)});}catch(error){refused=/live\\/unverified/.test(error.message);}if(!refused||!before.equals(fs.readFileSync(${JSON.stringify(file)})))throw new Error('live nested lock changed');});`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: f.repo, env: f.env, detached: true, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('landing breaking-wave recovery settles identical pending/archive overlap before proving quiescence', t => {
  const f = fixture(t); atomicJson(f.pending, [f.record]); atomicJson(path.join(f.root, 'control.json'), { state: 'idle', halt: true });
  assert.equal(f.run('verify', ['--install-sha', f.tip]).status, 0);
  assert.equal(f.run('close', ['--install-sha', f.tip, '--evidence', 'all places verified']).status, 0);
  atomicJson(f.pending, [f.record]);
  const registry = fs.readFileSync(path.join(f.root, 'workers.json'));
  const code = `import {withLock} from ${JSON.stringify(path.resolve('scripts/runtime.mjs'))};import {recoverInstallWave,replayClosedWave,verifyInstallQuiescence} from ${JSON.stringify(path.resolve('scripts/pack-install.mjs'))};
const args=${JSON.stringify({ root: f.root, config: f.config, worktree: f.repo, 'install-sha': f.tip })};
await withLock(args.root+'/dispatch.lock',()=>withLock(args.root+'/launch.lock',async()=>{await recoverInstallWave(args.root,args['install-sha']);if(!await replayClosedWave(args,[{verified:true}]))throw new Error('archive not observed');verifyInstallQuiescence(args.root,[args.root],args.config,true);}));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: f.repo, env: f.env, detached: true, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr); assert.deepEqual(JSON.parse(fs.readFileSync(f.pending)), []);
  assert.deepEqual(fs.readFileSync(path.join(f.root, 'workers.json')), registry);
  atomicJson(f.pending, [{ ...f.record, mergeSha: 'b'.repeat(40) }]);
  const refused = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: f.repo, env: f.env, detached: true, encoding: 'utf8' });
  assert.equal(refused.status, 1); assert.match(refused.stderr, /pending batch changed/);
  assert.equal(JSON.parse(fs.readFileSync(f.pending))[0].mergeSha, 'b'.repeat(40));
});

for (const scenario of ["no-halt", "active", "red-tip", "non-ancestor", "checkout-mismatch", "github-tip-mismatch"]) {
  test(`landing U7 verify rejects ${scenario} without moving records`, t => {
    const f = fixture(t); atomicJson(f.pending, [f.record]);
    atomicJson(path.join(f.root, "control.json"), { state: "active", halt: scenario !== "no-halt" });
    if (scenario === "active") { f.entry.pid = null; f.registry(); }
    if (scenario === "red-tip") { f.mock.conclusion = "failure"; f.github(); }
    if (scenario === "non-ancestor") {
      f.git("checkout", "--orphan", "other"); f.git("rm", "-rf", "."); fs.writeFileSync(path.join(f.repo, "other"), "other"); f.git("add", "other"); f.git("commit", "-m", "other root");
      f.mock.tip = f.git("rev-parse", "HEAD"); f.github();
    }
    if (scenario === "checkout-mismatch") f.git("checkout", "--detach", f.mergeSha);
    const installSha = scenario === "github-tip-mismatch" ? f.mergeSha : f.mock.tip;
    const r = f.run("verify", ["--install-sha", installSha]);
    assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stderr, /halt|active|check|ancestor|checkout|GitHub/);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.pending)), [f.record]);
    assert.equal(fs.existsSync(path.join(f.root, `landing/batch-${installSha}.json`)), false);
  });
}

test("landing U7 verify freezes per-task proof; failed install and close interruption recover", t => {
  const f = fixture(t); atomicJson(f.pending, [f.record]); atomicJson(path.join(f.root, "control.json"), { state: "active", halt: true });
  let r = f.run("verify", ["--install-sha", f.tip]); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).proofs, [{ issue: f.issue, attempt: 1, pr: 901, mergeSha: f.mergeSha, installSha: f.tip }]);
  const batchFile = path.join(f.root, `landing/batch-${f.tip}.json`), original = fs.readFileSync(batchFile, "utf8");
  r = f.run("verify", ["--install-sha", f.tip]); assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(fs.readFileSync(batchFile, "utf8"), original);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pending)), [f.record], "installation is outside this script; failure retains records");
  atomicJson(path.join(f.root, "control.json"), { state: "active", halt: false });
  assert.doesNotThrow(() => checkSpawnAvailability({ root: f.root, issue: "MONO-902", config: {} }), "fix-forward can launch after unhalt");
  fs.writeFileSync(path.join(f.repo, "repair"), "repair"); f.git("add", "repair"); f.git("commit", "-m", "repair"); f.mock.tip = f.git("rev-parse", "HEAD"); f.github();
  atomicJson(path.join(f.root, "control.json"), { state: "active", halt: true });
  r = f.run("verify", ["--install-sha", f.mock.tip]); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).proofs[0].mergeSha, f.mergeSha, "new T includes earlier failed installation");
  // Simulate loss after installed archive is durable but before pending removal.
  const batch = JSON.parse(fs.readFileSync(path.join(f.root, `landing/batch-${f.mock.tip}.json`)));
  const installed = path.join(f.root, `landing/installed/${f.mock.tip}.json`);
  atomicJson(installed, { ...batch, evidence: "installed roots checked" });
  r = f.run("close", ["--install-sha", f.mock.tip, "--evidence", "installed roots checked"]); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pending)), []);
  r = f.run("close", ["--install-sha", f.mock.tip, "--evidence", "installed roots checked"]); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(path.join(f.root, "ledger.md"), "utf8").split(" DRAIN-CLOSE ").length, 2);
  r = f.run("record", ["--issue", f.issue, "--attempt", "1", "--pr", "901"]); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pending)), [], "already installed replay is never requeued");
});

for (const transition of ["spawn", "resume"]) test(`landing U7 verify waits for ${transition} pid publication under launch.lock`, async t => {
  const f = fixture(t); f.entry.pid = null; f.registry(); atomicJson(f.pending, [f.record]);
  let child, completed = false, stdout = "", stderr = "";
  await withLock(path.join(f.root, "launch.lock"), async () => {
    atomicJson(path.join(f.root, "control.json"), { state: "active", halt: true });
    child = spawn(process.execPath, f.args("verify", ["--install-sha", f.tip]), { cwd: f.repo, env: f.env });
    child.stdout.on("data", data => { stdout += data; }); child.stderr.on("data", data => { stderr += data; });
    child.on("exit", () => { completed = true; });
    await new Promise(resolve => setTimeout(resolve, 350)); assert.equal(completed, false, "verify must wait for launch.lock");
    f.entry.pid = process.pid; f.entry.procStart = "fixture start"; f.registry();
  });
  const code = await new Promise(resolve => child.on("close", resolve)); assert.equal(code, 1, stdout + stderr); assert.match(stderr, /active.*MONO-901|MONO-901.*active/);
});

test("landing U7 halt rejects both spawn and resume; per-merge and absent block are inert", async t => {
  const f = fixture(t); atomicJson(path.join(f.root, "control.json"), { state: "active", halt: true });
  assert.throws(() => checkSpawnAvailability({ root: f.root, issue: "MONO-902", config: {} }), /halt/);
  await assert.rejects(resumeWorker({ root: f.root, issue: f.issue }), /halt/);
  for (const config of [{ landing: { install: "per-merge" } }, {}]) {
    atomicJson(f.config, config);
    for (const command of ["record", "status", "verify", "close"]) {
      const r = f.run(command); assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(JSON.parse(r.stdout).outcome, "not configured");
    }
    assert.equal(fs.existsSync(f.pending), false);
  }
});

test("landing U7 concurrent records retain both landings; landed tasks do not block each other", async t => {
  const f = fixture(t), second = { ...f.entry, issue: "MONO-902" }, report = { ...f.report, issue: "MONO-902",
    certificate: f.report.certificate.replaceAll("MONO-901", "MONO-902").replace("/pull/901", "/pull/902") };
  f.workers[second.issue] = second; f.registry();
  f.predecessors(report, path.join(f.root, "reports/MONO-902-phase-ship.json"));
  atomicJson(path.join(f.root, "reports/MONO-902-phase-ship.json"), report);
  atomicJson(path.join(f.root, "confirmations/MONO-902-phase-ship-a1-s1.confirmed.json"), { report, issue: second.issue, attempt: 1, phase: "ship", sequence: 1, status: "confirmed", reportDigest: digest(report), results: [] });
  f.mock.prs = { 901: f.mock.pr, 902: { ...f.mock.pr, number: 902 } }; f.github();
  const run = (issue, pr) => new Promise(resolve => {
    const child = spawn(process.execPath, f.args("record", ["--issue", issue, "--attempt", "1", "--pr", pr]), { cwd: f.repo, env: f.env });
    let output = ""; child.stdout.on("data", data => { output += data; }); child.stderr.on("data", data => { output += data; }); child.on("close", code => resolve({ code, output }));
  });
  for (const r of await Promise.all([run(f.issue, "901"), run(second.issue, "902")])) assert.equal(r.code, 0, r.output);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pending)).map(row => row.issue).sort(), ["MONO-901", "MONO-902"]);
  assert.equal(f.run("status").status, 0);
  atomicJson(path.join(f.root, "control.json"), { state: "active", halt: true });
  const verified = f.run("verify", ["--install-sha", f.tip]); assert.equal(verified.status, 0, verified.stdout + verified.stderr); assert.equal(JSON.parse(verified.stdout).proofs.length, 2);
});

test("landing U7 fixed batch composition refuses changed records and close requires proof", t => {
  const f = fixture(t); atomicJson(f.pending, [f.record]); atomicJson(path.join(f.root, "control.json"), { state: "active", halt: true });
  let r = f.run("close", ["--install-sha", f.tip, "--evidence", "checked"]); assert.equal(r.status, 1); assert.match(r.stderr, /ENOENT/);
  r = f.run("verify", ["--install-sha", f.tip]); assert.equal(r.status, 0, r.stdout + r.stderr);
  f.record.guard.code = 1; atomicJson(f.pending, [f.record]);
  r = f.run("verify", ["--install-sha", f.tip]); assert.equal(r.status, 1); assert.match(r.stderr, /composition/);
  r = f.run("close", ["--install-sha", f.tip, "--evidence", "checked"]); assert.equal(r.status, 1); assert.match(r.stderr, /changed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pending)), [f.record]);
});

function assertJournalEntry(ledger, manual, event, value) {
  const contents = fs.readFileSync(ledger);
  assert.deepEqual(contents.subarray(0, manual.length), manual, "manual row is preserved byte for byte");
  const marker = new RegExp(`^- \\S+ ${event} (.+)$`);
  const entries = [];
  for (const row of contents.toString("utf8").split("\n")) {
    const match = marker.exec(row);
    if (!match) continue;
    try { entries.push(JSON.parse(match[1])); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  assert.deepEqual(entries, [value], "one structured row contains the saved value");
  return contents;
}

for (const recovering of [false, true]) {
  test(`MONO-628 record ${recovering ? "recovers a pending landing" : "records a new landing"} with a manual LANDED row`, t => {
    const f = fixture(t), ledger = path.join(f.root, "ledger.md");
    const manual = Buffer.from("- 2026-12-04T20:34:12Z LANDED MONO-595 merged by hand\n");
    fs.writeFileSync(ledger, manual);
    if (recovering) atomicJson(f.pending, [f.record]);
    const pendingBefore = recovering ? fs.readFileSync(f.pending) : null;

    const args = ["--issue", f.issue, "--attempt", "1", "--pr", "901"];
    const first = f.run("record", args);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const pending = fs.readFileSync(f.pending);
    const { record } = JSON.parse(first.stdout);
    assert.deepEqual(JSON.parse(pending), [record]);
    if (recovering) assert.deepEqual(pending, pendingBefore);
    const afterFirst = assertJournalEntry(ledger, manual, "LANDED", record);

    const replay = f.run("record", args);
    assert.equal(replay.status, 0, replay.stdout + replay.stderr);
    assert.deepEqual(fs.readFileSync(f.pending), pending);
    assert.deepEqual(assertJournalEntry(ledger, manual, "LANDED", record), afterFirst);
  });

  test(`MONO-628 close ${recovering ? "recovers an archived batch" : "archives a new batch"} with a manual DRAIN-CLOSE row`, t => {
    const f = fixture(t), ledger = path.join(f.root, "ledger.md");
    atomicJson(f.pending, [f.record]);
    atomicJson(path.join(f.root, "control.json"), { state: "active", halt: true });
    const verify = f.run("verify", ["--install-sha", f.tip]);
    assert.equal(verify.status, 0, verify.stdout + verify.stderr);

    const archive = path.join(f.root, `landing/installed/${f.tip}.json`);
    const evidence = "installed roots checked";
    const batch = JSON.parse(fs.readFileSync(path.join(f.root, `landing/batch-${f.tip}.json`)));
    const expected = { ...batch, evidence };
    if (recovering) {
      atomicJson(archive, expected);
      atomicJson(f.pending, []);
    }
    const archiveBefore = recovering ? fs.readFileSync(archive) : null;
    const manual = Buffer.from("- 2026-12-04T20:34:12Z DRAIN-CLOSE installed by hand\n");
    fs.writeFileSync(ledger, manual);

    const args = ["--install-sha", f.tip, "--evidence", evidence];
    const first = f.run("close", args);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const installed = fs.readFileSync(archive);
    assert.deepEqual(JSON.parse(installed), expected);
    if (recovering) assert.deepEqual(installed, archiveBefore);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.pending)), []);
    const afterFirst = assertJournalEntry(ledger, manual, "DRAIN-CLOSE", expected);

    const replay = f.run("close", args);
    assert.equal(replay.status, 0, replay.stdout + replay.stderr);
    assert.deepEqual(fs.readFileSync(archive), installed);
    assert.deepEqual(assertJournalEntry(ledger, manual, "DRAIN-CLOSE", expected), afterFirst);
  });
}

test("landing U7 journal event words inside evidence cannot corrupt record replay", t => {
  const f = fixture(t); atomicJson(f.pending, [f.record]); atomicJson(path.join(f.root, "control.json"), { state: "active", halt: true });
  let r = f.run("verify", ["--install-sha", f.tip]); assert.equal(r.status, 0, r.stdout + r.stderr);
  r = f.run("close", ["--install-sha", f.tip, "--evidence", "installed LANDED evidence"]); assert.equal(r.status, 0, r.stdout + r.stderr);
  r = f.run("record", ["--issue", f.issue, "--attempt", "1", "--pr", "901"]); assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("landing U7 record preserves dispatch-before-launch lock order during thread publication", async t => {
  const f = fixture(t); let child, output = "", completion, failure;
  try {
    await withLock(path.join(f.root, "dispatch.lock"), async () => {
      child = spawn(process.execPath, f.args("record", ["--issue", f.issue, "--attempt", "1", "--pr", "901"]), { cwd: f.repo, env: f.env });
      child.stdout.on("data", data => { output += data; }); child.stderr.on("data", data => { output += data; });
      completion = new Promise(resolve => child.on("close", resolve));
      await new Promise(resolve => setTimeout(resolve, 400));
      // Real dispatch holds dispatch.lock while waitForThread reacquires
      // launch.lock. A record must not hold launch while waiting for dispatch.
      await withLock(path.join(f.root, "launch.lock"), () => {});
    });
  } catch (error) { failure = error; }
  assert.equal(await completion, 0, output);
  if (failure) throw failure;
});

test("landing U7 status waits for a resumed landed worker's new pid", async t => {
  const f = fixture(t); atomicJson(f.pending, [f.record]); let completion, completed = false, output = "", failure;
  try {
    await withLock(path.join(f.root, "launch.lock"), async () => {
      const child = spawn(process.execPath, f.args("status"), { cwd: f.repo, env: f.env });
      child.stdout.on("data", data => { output += data; }); child.stderr.on("data", data => { output += data; });
      completion = new Promise(resolve => child.on("close", code => { completed = true; resolve(code); }));
      await new Promise(resolve => setTimeout(resolve, 400)); assert.equal(completed, false, "status cannot observe an old landed pid during resume");
      f.entry.pid = process.pid; f.entry.procStart = "fixture start"; f.registry();
    });
  } catch (error) { failure = error; }
  const code = await completion;
  if (failure) throw failure;
  assert.equal(code, 2, output); assert.equal(JSON.parse(output).blockers[0].issue, f.issue);
});

test("landing U7 default status output names blocking attempts and reasons", t => {
  const f = fixture(t); f.entry.pid = null; f.registry();
  const r = spawnSync(process.execPath, f.args("status").filter(arg => arg !== "--json"), { cwd: f.repo, env: f.env, encoding: "utf8" });
  assert.equal(r.status, 2, r.stdout + r.stderr); assert.match(r.stdout, /MONO-901/); assert.match(r.stdout, /unfinished start/);
});

test("MONO-542 a retired attempt with only a pending installation record still verifies from its retire receipt and archive", t => {
  const f = fixture(t); atomicJson(f.pending, [f.record]);
  const retire = spawnSync(process.execPath, [path.resolve("scripts/orchestrator/retire.mjs"), "--root", f.root, "--issue", f.issue, "--attempt", "1", "--mode", "retry"], { cwd: f.repo, env: f.env, encoding: "utf8" });
  assert.equal(retire.status, 0, retire.stdout + retire.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, "workers.json")))[f.issue], undefined);
  assert.ok(fs.existsSync(path.join(f.root, `consumed/${f.issue}-a1/retired/reports/${f.issue}-phase-ship.json`)));
  atomicJson(path.join(f.root, "control.json"), { state: "active", halt: true });
  const r = f.run("verify", ["--install-sha", f.tip]);
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(JSON.parse(r.stdout).outcome, "verified");
  // A receipt whose head differs from the archived Ship is refused.
  fs.rmSync(path.join(f.root, `landing/batch-${f.tip}.json`));
  const receipt = path.join(f.root, `consumed/${f.issue}-a1/retired.json`);
  atomicJson(receipt, { ...JSON.parse(fs.readFileSync(receipt)), deployHead: "b".repeat(40) });
  const refused = f.run("verify", ["--install-sha", f.tip]);
  assert.notEqual(refused.status, 0); assert.match(refused.stderr + refused.stdout, /retire receipt head differs/);
});

test("landing U7 default verify output includes per-task installation evidence", t => {
  const f = fixture(t); atomicJson(f.pending, [f.record]); atomicJson(path.join(f.root, "control.json"), { state: "active", halt: true });
  const r = spawnSync(process.execPath, f.args("verify", ["--install-sha", f.tip]).filter(arg => arg !== "--json"), { cwd: f.repo, env: f.env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /MONO-901/); assert.ok(r.stdout.includes(f.mergeSha)); assert.ok(r.stdout.includes(f.tip)); assert.match(r.stdout, /installSha/);
});

test("landing U7 resuming a landed release cannot bypass another active release", async t => {
  const f = fixture(t), priorPath = process.env.PATH; process.env.PATH = f.env.PATH;
  t.after(() => { process.env.PATH = priorPath; });
  writeWatcherFixture(f.root);
  const skills = path.join(f.scratch, "skills"); fs.mkdirSync(skills); fs.mkdirSync(path.join(f.scratch, "evidence"));
  copyPluginFixture(skills); f.entry.packRoot = skills; f.entry.skillsRoot = skills;
  f.entry.surfaceRevision = 6; // Current protocol from MONO-450; the report must share this identity.
  f.report.surfaceRevision = f.entry.surfaceRevision; f.publish();
  f.entry.model_launch = { model_parameter: "fixture", effort_parameter: "high" }; f.entry.model_policy = { role: "worker-default" };
  f.entry.log = path.join(f.root, "logs/fixture.jsonl"); fs.mkdirSync(path.dirname(f.entry.log)); fs.writeFileSync(f.entry.log, "");
  f.entry.capsule = f.report.capsule;
  f.entry.writable_roots = [f.repo, path.join(f.repo, ".git"), path.join(f.root, "reports")].sort(); f.entry.workerWritableRoots = f.entry.writable_roots;
  f.entry.evidenceRoot = path.join(f.scratch, "evidence"); f.registry(); atomicJson(f.pending, [f.record]);
  assert.equal(state.attemptState(f.root, f.entry).state, "landed");
  f.workers["MONO-902"] = { ...f.entry, issue: "MONO-902", pid: process.pid, procStart: "fixture start" }; f.registry();
  const prompt = path.join(f.scratch, "resume.md"); fs.writeFileSync(prompt, "fixture resume");
  const bin = path.join(f.scratch, "bin/codex"); fs.writeFileSync(bin, `#!/usr/bin/env node\n${ownerWatchdog()}\nif (process.argv[2] === 'debug') process.exit(1);\nsetInterval(()=>{},1000);\n`); fs.chmodSync(bin, 0o755);
  let launched; t.after(() => { if (launched?.pid) process.kill(launched.pid, "SIGTERM"); });
  await assert.rejects(async () => { launched = await resumeWorker({ root: f.root, issue: f.issue, resumeFile: prompt }); }, /release.*MONO-902/);
  delete f.workers["MONO-902"]; f.registry();
  // MONO-542: an attempt with an unfinished retire plan is finished by retire.mjs, never resumed.
  const plan = path.join(f.root, `consumed/${f.issue}-a1/retire-plan.json`);
  atomicJson(plan, { issue: f.issue, attempt: 1 });
  await assert.rejects(resumeWorker({ root: f.root, issue: f.issue, resumeFile: prompt }), /retire plan of MONO-901 a1 is unfinished/);
  atomicJson(plan, { issue: f.issue, attempt: 1, completedAt: new Date().toISOString() });
  launched = await resumeWorker({ root: f.root, issue: f.issue, resumeFile: prompt }); assert.ok(launched.pid > 0); process.kill(launched.pid, 0);
});

test("landing U7 plugin layout runs record, status, verify and close outside source checkout", t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-drain-install-")); t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const skills = path.join(scratch, "skills"), installed = path.join(skills, "scripts/orchestrator/landing-drain.mjs");
  copyPluginFixture(skills);
  assert.equal(fs.existsSync(installed), true, "plugin contains drain and its imports");
  const f = fixture(t, installed);
  let r = f.run("record", ["--issue", f.issue, "--attempt", "1", "--pr", "901"]); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(f.run("status").status, 0);
  atomicJson(path.join(f.root, "control.json"), { state: "active", halt: true });
  r = f.run("verify", ["--install-sha", f.tip]); assert.equal(r.status, 0, r.stdout + r.stderr);
  r = f.run("close", ["--install-sha", f.tip, "--evidence", "all roots checked"]); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.pending)), []);
});


function qaFixture(t) {
  const f = fixture(t);
  atomicJson(f.entry.pins.file, { baseRef: 'origin/main', worktree: f.repo, release: false, risk: 'risky' });
  f.entry.pins.digest = state.sha256File(f.entry.pins.file);
  f.entry.risk = 'risky';
  f.registry();
  const config = JSON.parse(fs.readFileSync(f.config));
  config.qa = { mode: 'terminal', install: [], start: 'node --version',
    ready: { command: 'git rev-parse HEAD', identity: 'detached copy SHA' },
    data: { source: 'local-fixtures', description: 'scratch inputs' }, forbiddenActions: ['external writes'] };
  atomicJson(f.config, config);
  fs.mkdirSync(path.join(f.repo, '.agents'));
  atomicJson(path.join(f.repo, '.agents/mono-workflow.config.json'), config);
  const qaRoot = path.join(f.root, 'qa'), dir = path.join(qaRoot, f.issue, f.head);
  fs.mkdirSync(dir, { recursive: true });
  const evidence = path.join(dir, 'session.cast'); fs.writeFileSync(evidence, 'recorded scratch session');
  const expected = { issue: f.issue, head: f.head, base: f.mergeSha, scope: 'task', mode: 'ship',
    recipeSource: 'config', kind: 'behavior', evidenceRoot: qaRoot, expectedItems: [{ id: 'C1', source: 'task', expectation: 'Reject missing certificate' }], taskCriteria: ['C1'] };
  const certificate = { ...expected, gateEligible: true, verdict: 'passed',
    items: [{ id: 'C1', source: 'task', expectation: 'Reject missing certificate', outcome: 'passed', evidence: [evidence] }] };
  const current = { tasks: { [f.issue]: { head: f.head, project: null } }, projects: {} };
  const saveState = () => atomicJson(path.join(qaRoot, 'state.json'), current);
  const save = (scope = 'task', cert = certificate, exp = expected, target = dir) => {
    atomicJson(path.join(target, scope + '-report.json'), { certificate: 'mono-qa certificate\n' + JSON.stringify(cert) });
    atomicJson(path.join(target, scope + '-expected.json'), exp);
    pinLegacyQaFixtureReports(f.root);
  };
  saveState();
  const prepare = () => spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'prepare',
    '--root', f.root, '--config', f.config, '--issue', f.issue, '--head', f.head, '--ship-report', f.reportFile], { env: f.env, encoding: 'utf8' });
  const qaStatus = () => spawnSync(process.execPath, [path.resolve('scripts/delivery-state.mjs'), 'qa-status',
    '--root', f.root, '--config', f.config, '--report', f.reportFile], { env: f.env, encoding: 'utf8' });
  return { ...f, dir, expected, certificate, current, save, saveState, prepare, qaStatus };
}

for (const scenario of ['missing', 'foreign-head', 'foreign-issue', 'failed', 'unverified', 'given-version', 'file-recipe', 'short-without-reason']) {
  test(`QA deploy preparation and landing refuse ${scenario} without writes`, t => {
    const f = qaFixture(t);
    if (scenario !== 'missing') {
      if (scenario === 'foreign-head') f.certificate.head = 'f'.repeat(40);
      if (scenario === 'foreign-issue') f.certificate.issue = 'MONO-999';
      if (['failed', 'unverified'].includes(scenario)) f.certificate.verdict = scenario;
      if (scenario === 'given-version') Object.assign(f.certificate, { mode: scenario, gateEligible: false });
      if (scenario === 'file-recipe') Object.assign(f.certificate, { recipeSource: 'file', gateEligible: false });
      if (scenario === 'short-without-reason') {
        f.expected.kind = f.certificate.kind = 'no-behavior'; delete f.certificate.items;
      }
      f.save();
    }
    const r = f.prepare(); assert.notEqual(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout + r.stderr, /QA|qa/);
    assertRecordRefused(f, [], /QA|qa/, '901');
    const status = f.qaStatus(); assert.notEqual(status.status, 0, status.stdout + status.stderr);
    assert.match(status.stdout, /waiting|failed/);
    atomicJson(f.pending, [f.record]);
    const shared = state.attemptState(f.root, f.entry);
    assert.equal(shared.state, 'active'); assert.match(shared.reason, /QA|qa/);
    assert.notEqual(f.run('status').status, 0);
  });
}

for (const short of [false, true]) {
  test(`QA deploy preparation and landing accept green ${short ? 'short' : 'behavior'} certificate`, t => {
    const f = qaFixture(t);
    if (short) {
      f.expected.kind = f.certificate.kind = 'no-behavior'; f.certificate.reason = 'Punctuation only'; delete f.certificate.items;
    }
    f.save();
    assert.equal(f.prepare().status, 0);
    assert.equal(f.qaStatus().status, 0);
    const r = f.run('record', ['--issue', f.issue, '--attempt', '1', '--pr', '901']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(f.run('status').status, 0);
    // Advancing main is deliberately not compared to the recorded QA base.
    f.mock.tip = 'e'.repeat(40); f.github(); assert.equal(f.prepare().status, 0);
  });
}

test('QA final project certificate blocks landing and wave on missing or changed composition', t => {
  const f = qaFixture(t); f.save();
  f.current.tasks[f.issue].project = 'example-project';
  const project = f.current.projects['example-project'] = { issues: [
    { issue: 'MONO-900', head: 'c'.repeat(40), statusType: 'started', mergedAt: '2026-09-30T00:00:00Z', labels: [] },
    { issue: f.issue, head: f.head, statusType: 'started', mergedAt: null, labels: [] },
    { issue: 'MONO-899', statusType: 'started', labels: ['Этап'] }
  ] };
  f.saveState();
  assert.notEqual(f.prepare().status, 0, 'last implementation needs a project certificate');
  assertRecordRefused(f, [], /project|QA/, '901');
  const build = project.issues.filter(row => !row.labels.includes('Этап')).map(({ issue, head }) => ({ issue, head }));
  const cert = { ...f.certificate, scope: 'project', project: 'example-project', build };
  const exp = { ...f.expected, scope: 'project', project: 'example-project', build,
    expectedItems: ['R1', 'AE1'].map(id => ({id,source:'requirement',expectation:'Reject missing certificate'})), taskCriteria: [] };
  cert.items = exp.expectedItems.map(item => ({ ...f.certificate.items[0], ...item }));
  f.save('project', cert, exp);
  atomicJson(f.pending, []);
  assert.equal(f.prepare().status, 0);
  assert.equal(f.run('record', ['--issue', f.issue, '--attempt', '1', '--pr', '901']).status, 0);
  project.issues[1].mergedAt = f.record.mergedAt; f.saveState();
  atomicJson(path.join(f.root, 'control.json'), { halt: true });
  const projectReport = path.join(f.dir, 'project-report.json');
  const reportBytes = fs.readFileSync(projectReport); fs.unlinkSync(projectReport);
  assert.notEqual(f.run('verify', ['--install-sha', f.tip, '--worktree', f.repo]).status, 0,
    'all merged PRs still need project QA before wave installation');
  fs.writeFileSync(projectReport, reportBytes);
  const verified = f.run('verify', ['--install-sha', f.tip, '--worktree', f.repo]);
  assert.equal(verified.status, 0, verified.stdout + verified.stderr);
  for (const change of ['head', 'add', 'remove']) {
    const original = structuredClone(project.issues);
    if (change === 'head') project.issues[0].head = 'd'.repeat(40);
    if (change === 'add') project.issues.push({ issue: 'MONO-898', head: 'd'.repeat(40), statusType: 'completed', mergedAt: '2026-09-29T00:00:00Z', labels: [] });
    if (change === 'remove') project.issues.shift();
    f.saveState();
    assert.notEqual(f.prepare().status, 0, change);
    assert.notEqual(f.run('verify', ['--install-sha', f.tip, '--worktree', f.repo]).status, 0, change);
    project.issues = original;
  }
});

test('QA wave installation keeps the later final certificate after a held chain merges', t => {
  const f = qaFixture(t), finalIssue = 'MONO-902', finalHead = 'e'.repeat(40); f.save();
  f.current.tasks[f.issue].project = 'example-project';
  f.current.tasks['MONO-900'] = { head: 'd'.repeat(40), project: 'example-project' };
  f.current.tasks[finalIssue] = { head: finalHead, project: 'example-project' };
  const project = f.current.projects['example-project'] = { heldIssues: [f.issue, 'MONO-900'], issues: [
    { issue: f.issue, head: f.head, statusType: 'started', mergedAt: f.record.mergedAt, labels: [] },
    { issue: 'MONO-900', head: 'd'.repeat(40), statusType: 'started', mergedAt: '2026-10-02T00:00:00Z', labels: [] },
    { issue: finalIssue, head: finalHead, statusType: 'started', mergedAt: null, labels: [] }
  ] };
  const build = project.issues.map(({ issue, head }) => ({ issue, head }));
  const identity = { issue: finalIssue, head: finalHead, scope: 'project', project: 'example-project', build };
  f.save('project', { ...f.certificate, ...identity }, { ...f.expected, ...identity,
    shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${finalIssue}\nHead SHA: ${finalHead}\nPR: #902` },
    path.join(f.root, 'qa', finalIssue, finalHead));
  f.saveState();
  assert.equal(f.prepare().status, 0, 'held predecessor accepts the sole unmerged final project certificate');
  atomicJson(f.pending, []);
  const recorded = f.run('record', ['--issue', f.issue, '--attempt', '1', '--pr', '901']);
  assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
  project.issues.at(-1).mergedAt = '2026-10-03T00:00:00Z'; f.saveState();
  atomicJson(path.join(f.root, 'control.json'), { halt: true });
  const result = f.run('verify', ['--install-sha', f.tip, '--worktree', f.repo]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('MONO-522 QA wave installation counts a polish task closed without changes as merged at its main SHA', t => {
  const f = qaFixture(t), polish = 'MONO-903', main = 'e'.repeat(40); f.save();
  f.current.tasks[f.issue].project = 'example-project';
  f.current.tasks[polish] = { head: main, project: 'example-project', closedWithoutChanges: true };
  const project = f.current.projects['example-project'] = { issues: [
    { issue: f.issue, head: f.head, statusType: 'started', mergedAt: f.record.mergedAt, labels: [] },
    { issue: polish, head: main, statusType: 'completed', mergedAt: '2026-10-05T00:00:00Z', labels: ['Доводка'], closedWithoutChanges: true }
  ] };
  f.saveState();
  const gate = path.join(f.root, 'qa', polish, main, 'gate.json');
  fs.mkdirSync(path.dirname(gate), { recursive: true });
  atomicJson(gate, { issue: polish, head: main, state: 'passed', mode: 'main-final',
    closedWithoutChanges: true, polish: 'project', lists: { passed: [], holding: [], polish: [], standGap: [], separate: [] } });
  atomicJson(f.pending, []);
  const recorded = f.run('record', ['--issue', f.issue, '--attempt', '1', '--pr', '901']);
  assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
  atomicJson(path.join(f.root, 'control.json'), { halt: true });
  const result = f.run('verify', ['--install-sha', f.tip, '--worktree', f.repo]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  // Without its gate.json the closed row is not trusted: no PR, no merge.
  fs.unlinkSync(gate);
  assert.notEqual(f.run('verify', ['--install-sha', f.tip, '--worktree', f.repo]).status, 0);
  assert.equal(project.issues.length, 2);
});

test('QA no recipe preserves deploy and landing and reports that the owner has not enabled the tester (MONO-1135)', t => {
  const f = qaFixture(t);
  atomicJson(f.config, { landing: { install: 'wave-drain' } });
  const r = f.prepare(); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /тестировщик не включён, нужен ответ владельца/);
  assert.equal(f.run('record', ['--issue', f.issue, '--attempt', '1', '--pr', '901']).status, 0);
  f.report.certificate = f.report.certificate.replace('https://github.com/owner/repo/pull/901', '#901');
  f.publish();
  const numeric = f.prepare();
  assert.equal(numeric.status, 0, numeric.stdout + numeric.stderr);
});

test('QA no-recipe preparation does not require orchestrator worker records', t => {
  const f = fixture(t);
  const r = spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'prepare', '--config', f.config], { env: f.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /тестировщик не включён, нужен ответ владельца/);
});

test('QA default observers read host config even when worker config is missing', t => {
  const f = qaFixture(t); f.entry.config = f.config; f.registry();
  fs.unlinkSync(path.join(f.repo, '.agents/mono-workflow.config.json'));
  atomicJson(f.pending, [f.record]);
  const result = state.attemptState(f.root, f.entry);
  assert.equal(result.state, 'active', JSON.stringify(result));
  assert.equal(result.qa.state, 'waiting');
  assert.throws(() => state.landedShip(f.root, f.entry), /QA/);
});

test('QA default observers ignore stale worker recipe when host has no recipe', t => {
  const f = qaFixture(t); f.entry.config = f.config; f.registry();
  atomicJson(f.config, { landing: { install: 'wave-drain' } });
  atomicJson(f.pending, [f.record]);
  const result = state.attemptState(f.root, f.entry);
  assert.equal(result.state, 'landed', JSON.stringify(result));
  assert.equal(result.qa.state, 'not-connected');
});

test('QA unknown host configuration cannot establish a landed attempt', t => {
  const f = fixture(t); delete f.entry.config; f.registry();
  atomicJson(f.pending, [f.record]);
  const result = state.attemptState(f.root, f.entry);
  assert.equal(result.state, 'active', JSON.stringify(result));
});

test('QA legacy dispatch recovers the original host config, never the worker copy', t => {
  const f = qaFixture(t); delete f.entry.config; f.registry();
  atomicJson(path.join(path.dirname(f.entry.pins.file), 'spawn.json'), { root: f.root, issue: f.issue,
    attempt: 1, worktree: f.repo, pins: f.entry.pins, config: f.config });
  fs.unlinkSync(path.join(f.repo, '.agents/mono-workflow.config.json'));
  atomicJson(f.pending, [f.record]);
  assert.equal(state.attemptState(f.root, f.entry).qa.state, 'waiting');
  f.save(); assert.equal(state.attemptState(f.root, f.entry).state, 'landed');
  assert.throws(() => state.landedShip(f.root, f.entry, undefined, {}), /host configuration mismatch/);
});

test('QA connected standalone preparation uses read-back ship and still requires QA', t => {
  const f = qaFixture(t);
  fs.unlinkSync(path.join(f.root, 'workers.json'));
  fs.unlinkSync(f.confirmFile);
  const recovered = path.join(f.root, 'qa', 'read-back-ship.json');
  atomicJson(recovered, { issue: f.issue, head: f.head, certificate: f.report.certificate });
  const run = head => spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'prepare',
    '--root', f.root, '--config', f.config, '--issue', f.issue, '--head', head, '--ship-report', recovered], { env: f.env, encoding: 'utf8' });
  const status = () => spawnSync(process.execPath, [path.resolve('scripts/delivery-state.mjs'), 'qa-status',
    '--root', f.root, '--config', f.config, '--report', recovered], { env: f.env, encoding: 'utf8' });
  // The launch pins keep the risk after the registry entry is gone; with neither, preparation proceeds with a line.
  assert.notEqual(run(f.head).status, 0, 'connected risky task cannot skip missing QA');
  fs.unlinkSync(f.entry.pins.file);
  const unrecorded = run(f.head);
  assert.equal(unrecorded.status, 0, unrecorded.stdout + unrecorded.stderr);
  assert.deepEqual(JSON.parse(unrecorded.stdout), { state: 'not-connected', reason: 'риск задачи не записан, тестировщик проверит её в выпуске' });
  // With host-recorded risky class, standalone read-back ship still requires QA without confirmFile.
  atomicJson(path.join(f.root, 'workers.json'), { [f.issue]: { issue: f.issue, risk: 'risky' } });
  assert.notEqual(run(f.head).status, 0, 'connected risky task cannot skip missing QA');
  const waiting = status(); assert.match(waiting.stdout, /waiting/, waiting.stderr);
  assert.equal(JSON.parse(waiting.stdout).state, 'waiting');
  f.save();
  const good = run(f.head); assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.deepEqual(JSON.parse(status().stdout), JSON.parse(good.stdout), 'one standalone record gives identical QA status');
  f.certificate.head = 'f'.repeat(40); f.save();
  assert.equal(JSON.parse(status().stdout).state, 'failed');
  assert.notEqual(run(f.head).status, 0);
  assert.notEqual(run('f'.repeat(40)).status, 0, 'read-back certificate is still bound to live head');
  atomicJson(recovered, { issue: f.issue, head: f.head, certificate: f.report.certificate, stage: 'mono-deliver' });
  const malformedWorker = status();
  assert.notEqual(malformedWorker.status, 0);
  assert.match(malformedWorker.stderr, /invalid phase identity/, 'worker-shaped records still require the full worker contract');
});

test('QA preparation names a missing config without raw ENOENT', t => {
  const f = qaFixture(t), config = path.join(f.root, 'missing-config.json');
  const result = spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'prepare', '--config', config],
    { env: f.env, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim().split('\n').length, 1);
  assert.match(result.stderr, /QA:/);
  assert.ok(result.stderr.includes(config));
  assert.doesNotMatch(result.stderr, /ENOENT/);
});

test('QA preparation names missing required flags without a Node path error', t => {
  const f = qaFixture(t);
  const script = path.resolve('scripts/orchestrator/qa.mjs');
  const cases = [ [[], 'config'], [['--config', f.config], 'root'],
    [['--config', f.config, '--root', f.root], 'issue'],
    [['--config', f.config, '--root', f.root, '--issue', f.issue], 'head'],
    [['--config', f.config, '--root', f.root, '--issue', f.issue, '--head', f.head], 'ship-report'] ];
  for (const [args, flag] of cases) {
    const result = spawnSync(process.execPath, [script, 'prepare', ...args], { env: f.env, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Usage:/);
    assert.match(result.stderr, new RegExp(`missing --${flag}`));
    assert.doesNotMatch(result.stderr, /Received undefined|The "path" argument/);
  }
});

test('MONO-1132 landedShip, attemptState and landing-drain close attempt with PR-based Ship report and no manual certificate', t => {
  const f = qaFixture(t);
  delete f.report.certificate;
  f.report.pr = 901;
  f.report.repo = 'owner/repo';
  f.report.prReport = { repo: 'owner/repo', pr: 901, head: f.head, issue: f.issue };
  f.publish();
  f.expected.ship = { issue: f.issue, head: f.head, pr: 901, repo: 'owner/repo' };
  f.save();
  atomicJson(f.pending, [f.record]);
  const config = JSON.parse(fs.readFileSync(f.config, 'utf8'));

  // Direct landedShip() and attemptState() succeed without manual certificate.
  assert.deepEqual(state.landedShip(f.root, f.entry, 'owner/repo', config),
    { repo: 'owner/repo', pr: 901, head: f.head, branch: 'main' });
  const attempt = state.attemptState(f.root, f.entry, config);
  assert.equal(attempt.state, 'landed', JSON.stringify(attempt));

  // Foreign repo is rejected by landedShip().
  assert.throws(() => state.landedShip(f.root, f.entry, 'other/repo', config), /repository mismatch/);

  // landing-drain record + verify also pass end-to-end without manual certificate.
  atomicJson(f.pending, []);
  const recorded = f.run('record', ['--issue', f.issue, '--attempt', '1', '--pr', '901', '--repo', 'owner/repo']);
  assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
  atomicJson(path.join(f.root, 'control.json'), { halt: true });
  const verified = f.run('verify', ['--install-sha', f.tip, '--worktree', f.repo]);
  assert.equal(verified.status, 0, verified.stdout + verified.stderr);
});

test('MONO-1132 round 2: landedShip and attemptState keep 0.80.0 attempts landed with mixed-case repo or PR URL and reject foreign URL', t => {
  const f = qaFixture(t);
  const config = JSON.parse(fs.readFileSync(f.config, 'utf8'));
  const mixedRecord = { ...f.record, repo: 'Owner/Repo' };
  atomicJson(f.pending, [mixedRecord]);

  // 1. Completed attempt with mixed-case repo vs lowercase/.git repo and #N PR stays landed and preserves 'Owner/Repo'.
  delete f.report.certificate;
  f.report.pr = '#901';
  f.report.repo = 'owner/repo.git';
  f.report.prReport = { repo: 'https://github.com/owner/repo.git', pr: '901', head: f.head, issue: f.issue };
  f.publish();
  f.expected.shipCertificate = `mono-ship green certificate\nShip: green\nIssue(s): ${f.issue}\nHead SHA: ${f.head}\nPR: https://github.com/owner/repo/pull/901`;
  f.save();
  assert.deepEqual(
    state.landedShip(f.root, f.entry, 'Owner/Repo', config),
    { repo: 'Owner/Repo', pr: 901, head: f.head, branch: 'main' },
  );
  assert.equal(state.attemptState(f.root, f.entry, config).state, 'landed');

  // 2. 0.80.0 attempt with PR URL in report.pr (without or with certificate) stays landed.
  delete f.report.repo;
  delete f.report.prReport;
  f.report.pr = 'https://github.com/owner/repo/pull/901';
  f.publish();
  delete f.expected.shipCertificate;
  f.expected.ship = { issue: f.issue, head: f.head, pr: 'https://github.com/Owner/Repo/pull/901' };
  f.save();
  assert.deepEqual(
    state.landedShip(f.root, f.entry, 'Owner/Repo', config),
    { repo: 'Owner/Repo', pr: 901, head: f.head, branch: 'main' },
  );
  assert.equal(state.attemptState(f.root, f.entry, config).state, 'landed');

  f.report.certificate = `mono-ship green certificate\nShip: green\nIssue(s): ${f.issue}\nHead SHA: ${f.head}\nPR: #901`;
  f.publish();
  assert.equal(state.attemptState(f.root, f.entry, config).state, 'landed');

  // 3. Foreign repo or foreign PR specified as PR URL is rejected (attempt stays active).
  delete f.report.certificate;
  f.report.pr = 'https://github.com/other/repo/pull/901';
  f.publish();
  assert.throws(() => state.landedShip(f.root, f.entry, 'Owner/Repo', config), /repository mismatch/);
  assert.equal(state.attemptState(f.root, f.entry, config).state, 'active');

  f.report.pr = 'https://github.com/owner/repo/pull/999';
  f.publish();
  assert.throws(() => state.landedShip(f.root, f.entry, 'Owner/Repo', config), /PR number mismatch/);
  assert.equal(state.attemptState(f.root, f.entry, config).state, 'active');
});

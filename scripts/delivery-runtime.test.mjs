import './test-fixtures/host-slots-isolation.mjs';
import { fixturePack, registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
import { recordProductCatalog } from './decision-storage.mjs';
import { packLayout, canonical } from './runtime.mjs';
import { copyPluginFixture, writeWatcherFixture } from './plugin-fixture.mjs';
import { DELIVERY_SKILLS, READ_BUDGET_MAX_BYTES } from './read-budget.mjs';
import assert from "node:assert/strict";
import { ideaDispatchFixture, ideaAttemptFixture } from './fixtures/idea-dispatch.mjs';
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import childProcess, { spawnSync, execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { test, atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { startShipCli } from "./test-fixtures/cli-worker.mjs";
import { shipReply } from "./test-fixtures/ship-cli.mjs";
import { installReviewClis, setReview, reviewCalls, reviewFinding } from "./test-fixtures/review-clis.mjs";
import { guardScratch, ownerWatchdog, reapScratch } from "./test-fixtures/fixture-processes.mjs";
process.env.MONO_CODEX_PROBE_BIN ??= new URL('./test-fixtures/fake-codex-linear.mjs', import.meta.url).pathname; // MONO-509 Linear path probe
process.env.MONO_LOGIN_PROBE_BIN ??= new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname; // MONO-516: never the real CLI login

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value)); };
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const run = (command, args, cwd, env) => spawnSync(command, args, { cwd, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const pass = result => { assert.equal(result.status, 0, result.stderr + result.stdout); return result; };
// Each collection experiment has its own registered Issue and a real admission.
// Logical IDs in these older sandbox/route fixtures follow their current receipt;
// recollection gets a new ID, while an unknown ID still exercises missing proof.
let fixtureIssueSequence = 0;
function installedAdmissionFixture(runtime, file, cwd, env) {
  let sequence = 0;
  const logicalIds = new Map();
  return () => {
    const request = json(file);
    const logicalId = [...logicalIds].find(([, ids]) => ids.has(request.collectionId))?.[0] ?? request.collectionId;
    if (request.collect === true) {
      sequence = ++fixtureIssueSequence;
      const history = path.join(request.evidenceRoot, 'history');
      const used = fs.existsSync(history) && fs.readdirSync(history).filter(n => n.endsWith('.json'))
        .some(n => json(path.join(history, n)).receipt?.collectionId === logicalId);
      if (used) request.collectionId = `preflight-collect:${request.head}:${1000 + sequence}`;
      request.issue = `FIXTURE-${sequence}`;
      const known = logicalIds.get(logicalId) ?? new Set(); known.add(request.collectionId); logicalIds.set(logicalId, known);
      write(file, request);
      const admissionScript = path.join(path.dirname(file), 'fixture-admission.mjs');
      write(admissionScript, `import fs from 'node:fs';import path from 'node:path';
import {atomicJson,packLayout} from ${JSON.stringify(pathToFileURL(path.join(runtime, 'runtime.mjs')).href)};
import {admitCollection,sha256File} from ${JSON.stringify(pathToFileURL(path.join(runtime, 'orchestrator/command-state.mjs')).href)};
import {ideaAttemptFixture} from ${JSON.stringify(pathToFileURL(path.join(runtime, 'fixtures/idea-dispatch.mjs')).href)};
const request=JSON.parse(fs.readFileSync(process.argv[2],'utf8')),root=request.root;delete request.pins;
fs.mkdirSync(request.evidenceRoot,{recursive:true});
const identity=packLayout(request.skillsRoot).identity(),pinsFile=path.join(root,'dispatch',request.issue+'-a1','pins.json');
request.idea=ideaAttemptFixture(path.join(path.dirname(pinsFile),'snapshot'),request.issue);
fs.writeFileSync(path.join(path.dirname(pinsFile),'snapshot','issue-'+request.issue+'.md'),'# '+request.issue+'\\n\\nFixture task contract.\\n');
atomicJson(pinsFile,{...request,base:request.head});
const entry={issue:request.issue,attempt:1,stage:'mono-deliver',worktree:request.worktree,...identity,pins:{file:pinsFile,digest:sha256File(pinsFile)},pinsVersion:0};
atomicJson(path.join(root,'workers.json'),{[entry.issue]:entry});
request.pins=entry.pins;atomicJson(process.argv[2],request);
await admitCollection(root,{issue:entry.issue,attempt:1,request:{...request,collect:false}});
`);
      pass(run(process.execPath, [admissionScript, file], cwd, env));
    } else {
      const receiptFile = path.join(request.evidenceRoot, `${request.head}.json`);
      const receipt = fs.existsSync(receiptFile) ? json(receiptFile).receipt : null;
      if (receipt?.issue) request.issue = receipt.issue;
      if (logicalIds.get(logicalId)?.has(receipt?.collectionId)) request.collectionId = receipt.collectionId;
      write(file, request);
    }
    const result=run(process.execPath, [path.join(runtime, 'gate.mjs'), 'preflight', '--request', file], cwd, env);
    // Archive a legacy mutable fixture for old route/sandbox readback cases.
    // Keep the native pinned immutable history untouched for admission/counting.
    if(request.collect===true) {
      fs.unlinkSync(path.join(request.root, "workers.json"));
      const receiptFile=path.join(request.evidenceRoot,request.head+'.json');
      if(fs.existsSync(receiptFile)) {
        const envelope=json(receiptFile);delete envelope.receipt.pins;delete envelope.receipt.idea;write(receiptFile,envelope);
      }
    }
    return result;
  };
}

test("standalone read-budget CLI exits nonzero only in strict mode on an oversized fixture", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-read-budget-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const skill of [...DELIVERY_SKILLS, "deploy"]) write(path.join(root, "skills", skill, "SKILL.md"), "Read now:\n1. `AGENTS.md`\n");
  write(path.join(root, "AGENTS.md"), "x".repeat(READ_BUDGET_MAX_BYTES));
  const args = [path.join(checkout, "scripts/read-budget.mjs"), "--root", root];
  const strict = run(process.execPath, args, root);
  assert.equal(strict.status, 1, strict.stderr);
  assert.match(strict.stdout, /^Read budget: .*FAIL$/m);
  const advisory = pass(run(process.execPath, [...args, "--advisory"], root));
  assert.match(advisory.stdout, /^Read budget: .*WARNING$/m);
});

// Each path installs a clean pack, obtains a real receipt from the collector
// and reads it through the installed gate before changing the fixture.
test("clean installed runtime: tool evidence, spawn/resume, halt, attempts and durable ack", t => installedRuntime(t, false));
test("clean installed runtime: Ship checks receipts, remote bases and live GitHub evidence", t => installedRuntime(t, true));

async function installedRuntime(t, ship) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-delivery-installed-"));
  guardScratch(root);
  const catalog = registerFixtureCatalog(root);
  const skills = path.join(root, "skills"), state = path.join(root, "orchestrator"), repo = path.join(root, "repo"), bin = path.join(root, "bin");
  const mailbox = path.join(state, "reports");
  const env = { ...process.env, HOME: path.join(root, "home"), PATH: `${bin}:${process.env.PATH}` };
  fs.mkdirSync(env.HOME, { recursive: true });
  write(path.join(bin, "pmset"), "#!/bin/sh\nexit 1\n");
  fs.chmodSync(path.join(bin, "pmset"), 0o700);
  recordProductCatalog(root, { home: env.HOME, env: {} });
  let livePid, passed = false;
  const oldPath = process.env.PATH;
  const oldMcpProbe = process.env.MONO_FAKE_CODEX_LINEAR;
  try {
    copyPluginFixture(skills);
    const runtime = path.join(skills, "scripts");
    for (const script of ["gate.mjs", "delivery-state.mjs", "orchestrator/spawn.mjs", "orchestrator/resume.mjs", "orchestrator/consume-gate-ack.mjs"]) {
      pass(run(process.execPath, [path.join(runtime, script), "--help"], root, env));
    }
    assert.ok(fs.existsSync(path.join(skills, "skills/deliver/SKILL.md")));
    const budget = jsonFromRun(pass(run(process.execPath, [path.join(runtime, "read-budget.mjs"), "--advisory", "--json"], root, env)));
    assert.equal(budget.ceiling_bytes, 99_882);
    assert.ok(budget.files.some(file => file.path === "skills/deliver/SKILL.md"));
    assert.ok(budget.files.some(file => file.path === "references/worker-contract.md"));
    fs.mkdirSync(repo); pass(run("git", ["init", "-b", "delivery"], repo, env));
    write(path.join(repo, "tracked.txt"), "tracked\n");
    const fixtureSettings = ".agents/mono-workflow.config.json";
    write(path.join(repo, fixtureSettings), { orchestration: { codex: { mcpServers: { mode: "replace", allow: ["product-docs"] } }, ...(ship ? { delivery: { quietSec: 0.01, pollSec: 0.01, evidenceLimitSec: 30 } } : {}) } });
    pass(run("git", ["add", "tracked.txt", fixtureSettings], repo, env));
    pass(run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture"], repo, env));
    const head = pass(run("git", ["rev-parse", "HEAD"], repo, env)).stdout.trim();
    const pins = packLayout(skills).identity();
    const baseRequest = { root: state, issue: "MONO-999", worktree: repo, branch: "delivery", base: head, packRoot: skills, skillsRoot: skills,
      packVersion: pins.packVersion, ...(pins.sourceCommit ? { sourceCommit: pins.sourceCommit } : {}), surfaceRevision: pins.surfaceRevision };
    const fsmonitor = path.join(root, "fsmonitor"), monitorMarker = path.join(root, "fsmonitor-ran");
    write(fsmonitor, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(monitorMarker)},'unsafe git invocation');`);
    fs.chmodSync(fsmonitor, 0o700);
    pass(run("git", ["config", "core.fsmonitor", fsmonitor], repo, env));
    const gateRequest = path.join(root, "gate.json"); write(gateRequest, baseRequest);
    pass(run(process.execPath, [path.join(runtime, "gate.mjs"), "start", "--request", gateRequest], root, env));
    write(path.join(skills, "VERSION"), "99.0.0\n");
    pass(run(process.execPath, [path.join(runtime, "gate.mjs"), "start", "--request", gateRequest], root, env));
    write(gateRequest, { ...baseRequest, surfaceRevision: pins.surfaceRevision + 1 });
    const incompatibleStart = run(process.execPath, [path.join(runtime, "gate.mjs"), "start", "--request", gateRequest], root, env);
    assert.equal(incompatibleStart.status, 1);
    assert.match(incompatibleStart.stdout + incompatibleStart.stderr, /surfaceRevision.*new attempt/);
    write(gateRequest, baseRequest);
    // End the compatibility experiment before creating new legacy admissions.
    write(path.join(skills, "VERSION"), pins.packVersion + "\n");
    const globalConfig = path.join(root, "global-gitconfig"), globalIgnore = path.join(root, "global-ignore");
    write(globalIgnore, "global-only.tmp\n");
    write(globalConfig, `[core]\nexcludesFile = ${JSON.stringify(globalIgnore)}\nfsmonitor = ${JSON.stringify(fsmonitor)}\n`);
    const globalEnv = { ...env, GIT_CONFIG_GLOBAL: globalConfig };
    write(path.join(repo, "global-only.tmp"), "ignored only by global config");
    const installedStart = () => run(process.execPath, [path.join(runtime, "gate.mjs"), "start", "--request", gateRequest], root, globalEnv);
    pass(installedStart());
    const localIgnore = path.join(root, "local-ignore"); write(localIgnore, "local-only.tmp\n");
    pass(run("git", ["config", "core.excludesFile", localIgnore], repo, env));
    assert.match(installedStart().stdout, /working tree is dirty/, "local excludes overrides global excludes");
    fs.unlinkSync(path.join(repo, "global-only.tmp")); write(path.join(repo, "local-only.tmp"), "local override");
    pass(installedStart()); fs.unlinkSync(path.join(repo, "local-only.tmp"));
    pass(run("git", ["config", "--unset", "core.excludesFile"], repo, env));
    assert.equal(fs.existsSync(monitorMarker), false, "global fsmonitor was never imported");
    write(path.join(repo, "dirty"), "dirty");
    const dirtyResult = run(process.execPath, [path.join(runtime, "gate.mjs"), "start", "--request", gateRequest], root, env);
    assert.match(dirtyResult.stdout, /fail: working tree is dirty/, JSON.stringify(dirtyResult));
    fs.unlinkSync(path.join(repo, "dirty"));

    assert.equal(fs.existsSync(monitorMarker), false);

    // The collection runs only the review roles; any other codex call fails the fixture.
    installReviewClis(bin);
    const blocking = [reviewFinding("tracked.txt")];
    fs.mkdirSync(mailbox, { recursive: true });
    const preflight = { product: "fixture", workerVerification: { head: head, exitCode: 0 }, collectionId: `preflight-collect:${head}:1`, root: state, worktree: repo, head, skillsRoot: skills, risk: "risky", critical: null, baseRef: "HEAD", evidenceRoot: path.join(root, "evidence"), workerWritableRoots: [repo, mailbox], collect: false,
      verification: { command: process.execPath, args: ["-e", "const fs=require('node:fs'),os=require('node:os');fs.writeFileSync(fs.mkdtempSync(os.tmpdir()+'/fixture-')+'/temp','ok')"] } };
    write(gateRequest, preflight);
    const preflightCall = installedAdmissionFixture(runtime, gateRequest, root, env);
    assert.equal(preflightCall().status, 1, "missing artifact must refuse");
    const submoduleReason = "submodules unsupported by the collector (executable-filter inspection covers the superproject only)";
    const refusesSubmodules = () => {
      write(gateRequest, baseRequest);
      const start = run(process.execPath, [path.join(runtime, "gate.mjs"), "start", "--request", gateRequest], root, env);
      assert.equal(start.status, 1); assert.equal(start.stdout.trim(), `gate start: fail: ${submoduleReason}`);
      write(gateRequest, { ...preflight, collect: true });
      const collect = preflightCall();
      assert.equal(collect.status, 1); assert.equal(collect.stdout.trim(), `gate preflight: fail: ${submoduleReason}`);
    };
    write(path.join(repo, ".gitmodules"), ""); refusesSubmodules(); fs.unlinkSync(path.join(repo, ".gitmodules"));
    // A missing .gitmodules must not hide an indexed gitlink.
    pass(run("git", ["-c", "core.fsmonitor=false", "update-index", "--add", "--cacheinfo", `160000,${head},nested`], repo, env));
    refusesSubmodules();
    pass(run("git", ["-c", "core.fsmonitor=false", "update-index", "--force-remove", "nested"], repo, env));
    // The fixture controller models the orchestrator. Its evidence root is
    // outside both modeled worker grants; the worker only invokes collect:false.
    const { publishPhase: publishCollection } = await import(pathToFileURL(path.join(runtime, "delivery-state.mjs")));
    const { digest: receiptDigest, canonical, resolveModelRoutes } = await import(pathToFileURL(path.join(runtime, "runtime.mjs")));
    for (const [overlap, expected] of [
      [path.join(state, "dispatch"), /dispatch must be outside/],
      [path.join(state, "consumed"), /consumed must be outside/],
      [preflight.evidenceRoot, /evidenceRoot must be outside/],
      [path.parse(root).root, /evidenceRoot must be outside/],
    ]) {
      write(gateRequest, { ...preflight, workerWritableRoots: [...preflight.workerWritableRoots, overlap] });
      const rejected = preflightCall();
      assert.equal(rejected.status, 1);
      assert.match(rejected.stdout, expected);
    }
    const collectionRequest = { ...preflight, collect: true };
    fs.mkdirSync(preflight.evidenceRoot, { recursive: true });
    const collectionLock = path.join(preflight.evidenceRoot, `${head}.collect.lock`);
    write(collectionLock, { pid: process.pid });
    write(gateRequest, collectionRequest);
    assert.match(preflightCall().stdout, /fail: operation locked: .*live holder .*do not remove/);
    fs.unlinkSync(collectionLock);

    collectionRequest.collectionId = `preflight-collect:${head}:1`; preflight.collectionId = collectionRequest.collectionId;
    publishCollection({ ...baseRequest, issue: "MONO-998", stage: "mono-deliver", attempt: 1,
      phase: "code", sequence: 1, kind: "phase", head, capsule: { phase: "code", head, decisions: [], writable_roots: [repo, mailbox] } }, path.join(state, "reports/MONO-998-phase-code.json"));
    // The collector admits the round and runs collect:true; no confirmation file exists.
    write(gateRequest, collectionRequest); pass(preflightCall());
    assert.equal(fs.existsSync(path.join(state, "confirmations")), false);
    write(gateRequest, preflight); pass(preflightCall());
    const receiptFile = path.join(preflight.evidenceRoot, `${head}.json`), envelope = json(receiptFile);
    assert.deepEqual([envelope.receipt.producer, envelope.receipt.review.outcome, envelope.receipt.review.round, envelope.receipt.verification.exitCode], ["gate-review-v3", "clean", 1, null]);
    // MONO-977: the collection measures the change against the base via scripts/change-size.mjs.
    assert.deepEqual(envelope.receipt.size, {
      lines: 0, testLines: 0, testShare: null, files: 0,
      excluded: { files: 0, lines: 0, lock: 0, snapshot: 0, generated: 0, binary: 0 },
      taskChanges: 0, forecast: null, actual: "XS", reasons: [], oversized: false,
    });
    assert.deepEqual(reviewCalls(bin), ["reviewer"], "the gate ran the review round itself: a risky first round runs a single all-defects pass");
    assert.equal(Object.hasOwn(envelope, "signature"), false, "receipts are trusted by the write boundary, not a signature");
    write(gateRequest, preflight); pass(preflightCall());
    const tree = pass(run("git", ["rev-parse", "HEAD^{tree}"], repo, env)).stdout.trim();
    const alternate = pass(run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", tree, "-m", "alternate"], repo, env)).stdout.trim();
    const baseRef = "refs/heads/review-base";
    pass(run("git", ["update-ref", baseRef, head], repo, env));
    if (ship) {
      assert.equal(fs.existsSync(monitorMarker), false);
      pass(run("git", ["config", "--unset", "core.fsmonitor"], repo, env));
      await checkInstalledShip(t, { root, runtime, repo, env, state, bin, head, pins, tree, alternate,
        preflight, gateRequest, preflightCall, receiptFile, envelope, fsmonitor, monitorMarker });
      passed = true;
      return;
    }
    const defaultModelRoutes = resolveModelRoutes(repo, head, 'worker-default');
    write(gateRequest, { ...preflight, modelRoutes: defaultModelRoutes, collect: true }); pass(preflightCall());
    assert.deepEqual(json(receiptFile).receipt.modelRoutes, defaultModelRoutes);
    write(gateRequest, { ...preflight, modelRoutes: defaultModelRoutes }); pass(preflightCall());
    assert.deepEqual(Object.keys(defaultModelRoutes.roles).sort(), ['code-review', 'code-review-checker', 'worker-default']);
    for (const role of ['code-review', 'code-review-checker']) {
      const wrongDefaultPins = structuredClone(defaultModelRoutes);
      wrongDefaultPins.roles[role].fingerprint = '0'.repeat(64);
      write(gateRequest, { ...preflight, modelRoutes: wrongDefaultPins, collect: true });
      assert.match(preflightCall().stdout, new RegExp(`model route fingerprint mismatch: ${role}`));
    }
    // An attempt launched before the review roles were pinned keeps its legacy reviewer pin through collection.
    const legacyModelRoutes = resolveModelRoutes(repo, head, 'worker-default', { legacyReviewer: true });
    assert.deepEqual(Object.keys(legacyModelRoutes.roles).sort(), ['autoreview', 'worker-default']);
    write(gateRequest, { ...preflight, modelRoutes: legacyModelRoutes, collect: true }); pass(preflightCall());
    assert.deepEqual(json(receiptFile).receipt.modelRoutes, legacyModelRoutes);
    write(gateRequest, { ...preflight, modelRoutes: legacyModelRoutes }); pass(preflightCall());
    const wrongLegacyPins = structuredClone(legacyModelRoutes);
    wrongLegacyPins.roles.autoreview.fingerprint = '0'.repeat(64);
    write(gateRequest, { ...preflight, modelRoutes: wrongLegacyPins, collect: true });
    assert.match(preflightCall().stdout, /model route fingerprint mismatch: autoreview/);
    const reviewerless = structuredClone(defaultModelRoutes); delete reviewerless.roles['code-review-checker'];
    write(gateRequest, { ...preflight, modelRoutes: reviewerless, collect: true });
    assert.match(preflightCall().stdout, /model route config fingerprint mismatch/);
    const old = { ...envelope.receipt, producer: "gate-autoreview-v2" };
    write(receiptFile, { receipt: old });
    write(gateRequest, preflight); assert.match(preflightCall().stdout, /old receipt format/, "receipts of the previous producer are refused");
    write(receiptFile, envelope);

    assert.equal(envelope.receipt.base, head);
    setReview(bin, { findings: blocking });
    write(gateRequest, { ...preflight, collect: true });
    assert.match(preflightCall().stdout.trim(), /^gate preflight: fail: review not-converged \(round 1 of 2\); fix and request the next round with gate.mjs preflight; 1 open: P2 tracked\.txt:1 Invalid input is accepted \(when: value is negative; why: The changed line accepts the value\.\); начало .*Z, прошло \d+ мин; Размер: прогноза нет, факт 0 строк \(тесты: нет строк\), XS$/u);
    setReview(bin, { findings: [] });
    write(receiptFile, envelope); write(gateRequest, preflight); pass(preflightCall());
    // Request pins describe the worker boundary; they never become collector grants.
    const broadRequest = { ...preflight, workerWritableRoots: [repo, state, path.join(state, "consumed")] };
    for (const [collect, expected] of [
      [false, /dispatch must be outside/],
      [true, /(worker registry|dispatch(?: directory)?) must be outside/],
    ]) {
      write(gateRequest, { ...broadRequest, collect });
      const rejected = preflightCall();
      assert.equal(rejected.status, 1);
      assert.match(rejected.stdout, expected);
      if (collect) {
        const rejectedIssue = json(gateRequest).issue;
        assert.match(rejectedIssue, /^FIXTURE-\d+$/);
        fs.rmSync(path.join(state, 'dispatch', rejectedIssue + '-a1'), { recursive: true });
      }
    }
    const separate = { ...preflight, workerWritableRoots: [repo, mailbox, path.join(root, "worker-scratch")] };
    write(gateRequest, { ...separate, collect: true }); pass(preflightCall());
    write(gateRequest, separate); pass(preflightCall());
    setReview(bin, { findings: blocking });
    write(gateRequest, { ...preflight, collect: true });
    const findingResult = preflightCall();
    assert.equal(findingResult.status, 1);
    assert.match(findingResult.stdout.trim(), /^gate preflight: fail: review not-converged \(round 1 of 2\); fix and request the next round with gate.mjs preflight; 1 open: P2 tracked\.txt:1 Invalid input is accepted \(when: value is negative; why: The changed line accepts the value\.\); начало .*Z, прошло \d+ мин; Размер: прогноза нет, факт 0 строк \(тесты: нет строк\), XS$/u);
    const failedReview = json(receiptFile).receipt;
    assert.deepEqual([failedReview.review.outcome, failedReview.review.spent, failedReview.verification.exitCode], ["not-converged", true, null], "no verification after an unaccepted review");
    setReview(bin, { findings: [] });
    write(gateRequest, preflight);
    assert.match(preflightCall().stdout.trim(), /^gate preflight: fail: review not-converged \(round 1 of 2\); fix and request the next round with gate.mjs preflight; 1 open: P2 tracked\.txt:1 Invalid input is accepted \(when: value is negative; why: The changed line accepts the value\.\); начало .*Z, прошло \d+ мин; Размер: прогноза нет, факт 0 строк \(тесты: нет строк\), XS$/u);
    write(receiptFile, envelope);
    write(receiptFile, envelope); write(gateRequest, preflight);
    const retry = { ...preflight, collectionId: `preflight-collect:${head}:2` };
    write(gateRequest, retry);
    assert.match(preflightCall().stdout, /receipt collectionId differs/);
    write(gateRequest, { ...retry, collect: true }); pass(preflightCall());
    write(gateRequest, retry); pass(preflightCall());
    assert.equal(json(receiptFile).receipt.head, head);
    write(receiptFile, envelope);
    for (const nested of ["history", `${head}.json`]) {
      for (const collect of [true, false]) {
        write(gateRequest, { ...preflight, collect, workerWritableRoots: [...preflight.workerWritableRoots, path.join(preflight.evidenceRoot, nested)] });
        assert.match(preflightCall().stdout, /evidenceRoot must be outside/);
        if (collect) {
          const rejectedIssue = json(gateRequest).issue;
          assert.match(rejectedIssue, /^FIXTURE-\d+$/);
          fs.rmSync(path.join(state, 'dispatch', rejectedIssue + '-a1'), { recursive: true });
        }
      }
    }
    const filter = path.join(root, "clean-filter"), filterMarker = path.join(root, "filter-ran");
    write(filter, `#!/usr/bin/env node\nconst fs=require('node:fs');fs.writeFileSync(${JSON.stringify(filterMarker)},'unsafe');process.stdout.write(fs.readFileSync(0));`);
    fs.chmodSync(filter, 0o700);
    pass(run("git", ["config", "filter.unsafe.clean", filter], repo, env));
    write(path.join(repo, ".git/info/attributes"), "tracked.txt filter=unsafe\n");
    fs.utimesSync(path.join(repo, "tracked.txt"), new Date(), new Date(Date.now() + 10_000));
    write(gateRequest, baseRequest);
    assert.match(run(process.execPath, [path.join(runtime, "gate.mjs"), "start", "--request", gateRequest], root, env).stdout, /repository Git filters require/);
    write(gateRequest, { ...preflight, collect: true });
    assert.match(preflightCall().stdout, /repository Git filters require/);
    assert.equal(fs.existsSync(filterMarker), false);
    pass(run("git", ["config", "--unset", "filter.unsafe.clean"], repo, env));
    fs.unlinkSync(path.join(repo, ".git/info/attributes"));
    const attack = path.join(preflight.evidenceRoot, "untrusted-proof");
    write(gateRequest, { ...preflight, collect: true, verification: { command: process.execPath,
      args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(attack)},'forged')`] } });
    pass(preflightCall());
    assert.equal(fs.existsSync(attack), false, "the collection never runs the verification command");
    write(receiptFile, envelope); write(gateRequest, preflight); pass(preflightCall());
    for (const collect of [true, false]) {
      for (const extra of [{ probe: "/not-the-evidence-root" }, { exitCode: 0 }, { args: [42] }]) {
        write(gateRequest, { ...preflight, collect, verification: { ...preflight.verification, ...extra } });
        assert.match(preflightCall().stdout, /fail: verification must contain only command and string-array args/);
      }
    }
    assert.equal(fs.existsSync(monitorMarker), false);
    pass(run("git", ["config", "--unset", "core.fsmonitor"], repo, env));
    for (const [field, value] of [["skillsRoot", path.join(root, "other-skills")], ["risk", "standard"], ["critical", "different escalation"], ["verification", { command: process.execPath, args: ["-e", "process.exit(1)"] }]]) {
      write(gateRequest, { ...preflight, [field]: value });
      assert.match(preflightCall().stdout, new RegExp(`fail: receipt ${field} differs`));
    }
    for (const parent of [repo, mailbox]) {
      const planted = path.join(parent, "planted-proof"); fs.mkdirSync(planted);
      fs.copyFileSync(receiptFile, path.join(planted, `${head}.json`));
      for (const collect of [false, true]) {
        write(gateRequest, { ...preflight, evidenceRoot: planted, collect });
        assert.match(preflightCall().stdout, /fail: evidenceRoot must be outside/);
      }
      // The mock admission wrote intentionally invalid pins. They never
      // belonged to an accepted attempt and must not model retired evidence.
      const rejected = json(gateRequest).issue;
      assert.match(rejected, /^FIXTURE-\d+$/);
      fs.rmSync(path.join(state, 'dispatch', rejected + '-a1'), { recursive: true });
      fs.rmSync(planted, { recursive: true });
    }
    const writable = path.join(root, "worker-extra"); fs.mkdirSync(writable);
    write(gateRequest, { ...preflight, evidenceRoot: writable, workerWritableRoots: [repo, mailbox, writable] });
    assert.match(preflightCall().stdout, /fail: evidenceRoot must be outside/);
    const aliasDir = path.join(root, "aliases"); fs.mkdirSync(aliasDir);
    const alias = path.join(aliasDir, "evidence-alias"); fs.symlinkSync(state, alias);
    write(gateRequest, { ...preflight, evidenceRoot: alias });
    assert.match(preflightCall().stdout, /fail: evidenceRoot must be outside/);
    const externalAlias = path.join(aliasDir, "external-alias");
    fs.symlinkSync(preflight.evidenceRoot, externalAlias);
    write(gateRequest, { ...preflight, evidenceRoot: externalAlias });
    assert.match(preflightCall().stdout, /fail: evidenceRoot must have a real path without symlinks/);
    const linkedState = path.join(root, "linked-orchestrator"); fs.symlinkSync(state, linkedState);
    write(gateRequest, preflight);
    assert.match(preflightCall().stdout, /fail: dispatch directory must have a real path without symlinks/);
    fs.unlinkSync(linkedState);
    write(gateRequest, preflight); pass(preflightCall());
    fs.rmSync(aliasDir, { recursive: true });

    write(path.join(state, "control.json"), { state: "active", halt: false }); writeWatcherFixture(state, env); write(path.join(state, "workers.json"), {});
    const capture = path.join(root, "codex-args.json"), threadReady = path.join(root, "thread-ready");
    write(path.join(bin, "codex"), `#!/usr/bin/env node
${ownerWatchdog()}
const fs=require('node:fs'); fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify(process.argv.slice(2)));
fs.writeSync(1,JSON.stringify({type:'startup-noise',text:'x'.repeat(2*1024*1024)})+'\\n');
const wait=setInterval(()=>{if(fs.existsSync(${JSON.stringify(threadReady)})){clearInterval(wait);console.log(JSON.stringify({type:'thread.started',thread_id:'fixture-thread'}));}},10);setInterval(()=>{},1000);
`); fs.chmodSync(path.join(bin, "codex"), 0o700);
    const dispatchFile = path.join(root, "dispatch.md"); write(dispatchFile, "fixture prompt with literal $(do-not-execute) and `backticks`");
    const request = { ...baseRequest, evidenceRoot: preflight.evidenceRoot, workerWritableRoots: [repo, mailbox, path.join(repo, ".git")], role: "worker-default", dispatchFile, writable_roots: [repo], gates: ["identity", "context"], lifecycle_moves: [] };
    process.env.PATH = env.PATH;
    const { spawnWorker, resumeWorker } = await import(pathToFileURL(path.join(runtime, "orchestrator/launch.mjs")));
    const policyFile = path.join(skills, "references/model-policy.md");
    const originalPolicy = fs.readFileSync(policyFile, "utf8");
    write(policyFile, originalPolicy.replace(/(\| `worker-default` \| )`[^`]+` \| `[^`]+`/, '$1`fixture-model` | `medium`'));
    // MONO-545: the role defaults are read from the pack's defaults file; the table mirrors it.
    const defaultsFile = path.join(skills, "scripts/settings-defaults.json"), originalDefaults = fs.readFileSync(defaultsFile, "utf8");
    const changedDefaults = JSON.parse(originalDefaults); changedDefaults.models.roles["worker-default"].gpt = { model: "fixture-model", effort: "medium" };
    write(defaultsFile, changedDefaults);
    await assert.rejects(spawnWorker({ ...request, writable_roots: [root], workerWritableRoots: [root, repo, mailbox] }), /evidenceRoot must be outside/);
    await assert.rejects(spawnWorker({ ...request, workerWritableRoots: [repo] }), /effective write grants differ/);
    await assert.rejects(spawnWorker({ ...request, writable_roots: [state], workerWritableRoots: [repo, mailbox, state] }), /only reports may be worker-writable/);
    await assert.rejects(spawnWorker({ ...request, base: "f".repeat(40) }), /not a tree object|invalid object/);
    assert.deepEqual(json(path.join(state, "workers.json")), {});
    assert.equal(fs.existsSync(path.join(state, "attempts.json")), false);
    process.env.MONO_FAKE_CODEX_LINEAR = JSON.stringify({ servers: ["product-docs", "paper"].map(name => ({
      name, enabled: true, transport: { type: "stdio" },
    })) });
    const starting = spawnWorker(request);
    for (let i = 0; i < 100; i++) {
      livePid = json(path.join(state, "workers.json"))[request.issue]?.pid;
      if (livePid && !fs.existsSync(path.join(state, "launch.lock"))) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(livePid); assert.equal(fs.existsSync(path.join(state, "launch.lock")), false);
    const { withLock: shortControlLock } = await import(pathToFileURL(path.join(runtime, "runtime.mjs")));
    await shortControlLock(path.join(state, "launch.lock"), () => write(threadReady, "allow thread.started"));
    const launched = await starting; livePid = launched.pid;
    const entry = json(path.join(state, "workers.json"))[request.issue];
    assert.deepEqual(entry.capsule.writable_roots, entry.workerWritableRoots);
    assert.equal(entry.capsule.head, head);
    assert.equal(entry.pins, null);
    assert.deepEqual(entry.mcpServers, ["linear", "product-docs"], "a direct start without pins uses the product policy in BASE");
    assert.deepEqual(entry.disabledMcpServers, ["paper"]);
    assert.equal(entry.modelRoutes.roles['worker-default'].model, entry.model);
    for (const role of ['code-review', 'code-review-checker']) assert.match(entry.modelRoutes.roles[role].fingerprint, /^[a-f0-9]{64}$/);
    assert.equal(entry.stage, "mono-deliver"); assert.equal(entry.attempt, 1);
    assert.equal(entry.model, "fixture-model"); assert.equal(entry.effort, "medium");
    const argv = json(capture); assert.ok(argv.includes(`model=${JSON.stringify(entry.model)}`));
    assert.ok(argv.includes(`model_reasoning_effort=${JSON.stringify(entry.effort)}`));
    assert.ok(argv.includes('sandbox_workspace_write.network_access=true'));
    const linearGrants = args => args.filter(arg => arg.startsWith('mcp_servers.linear.'));
    assert.deepEqual(linearGrants(argv), [
      'mcp_servers.linear.tools.save_comment.approval_mode="approve"',
      'mcp_servers.linear.tools.save_issue.approval_mode="approve"',
      'mcp_servers.linear.tools.PostComment.approval_mode="approve"',
      'mcp_servers.linear.tools.EditComment.approval_mode="approve"',
      'mcp_servers.linear.tools.UpdateIssue.approval_mode="approve"',
    ], 'the worker may write only its comments and statuses');
    assert.deepEqual(argv.filter(arg => arg.startsWith("mcp_servers.") && !arg.startsWith("mcp_servers.linear.")),
      ['mcp_servers.paper={command="false",enabled=false}'], "a direct launch keeps the product's added server and disables the excluded server");
    assert.ok(!argv.includes('--ignore-user-config'), 'the worker keeps the user Linear MCP login');
    assert.equal(argv[argv.indexOf('--disable') + 1], 'apps', 'built-in apps stay off so Linear goes through the linear server');
    assert.equal(argv[argv.indexOf('--add-dir') + 1], mailbox);
    assert.ok(!entry.workerWritableRoots.includes(state));
    assert.ok(argv.at(-1).includes(fs.readFileSync(dispatchFile, "utf8")));
    assert.ok(argv.at(-1).includes(`начало ${entry.spawned_at}`));
    assert.match(argv.at(-1), /прошло 0 мин.*попытка 1 из 3.*круг 1 из 1/u);
    assert.equal(JSON.parse(fs.readFileSync(entry.log, "utf8").split("\n")[0]).model, entry.model);
    await assert.rejects(resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile }), /still live/);
    write(path.join(state, "control.json"), { state: "active", halt: true });
    await assert.rejects(spawnWorker(request), /halt/);
    await assert.rejects(resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile }), /halt/);
    process.kill(livePid, 0);
    const watch = pass(run(process.execPath, [path.join(runtime, "watch-workers.mjs"), "--root", state, "--once"], root, env));
    assert.match(watch.stdout, /EVENT:halt/);
    write(path.join(state, "control.json"), { state: "active", halt: false }); writeWatcherFixture(state, env);
    write(path.join(state, "reports/MONO-999-gate-ack-a1.json"), { issue: request.issue, phase: "gate", status: "gates-passed",
      gates: request.gates.map(gate => ({ gate, status: "pass", evidence: "fixture" })) });
    const { consumeAck } = await import(pathToFileURL(path.join(runtime, "orchestrator/consume-gate-ack.mjs")));
    await assert.rejects(consumeAck({ root: state, issue: request.issue, attempt: 1, outcome: "applied", readback: [] }), /resumed writer registration for this ack/);
    process.kill(livePid, "SIGTERM"); livePid = null;
    await new Promise(resolve => setTimeout(resolve, 100));
    await assert.rejects(consumeAck({ root: state, issue: request.issue, attempt: 1, outcome: "applied", readback: [] }), /resumed writer registration for this ack/);
    const ackPath = path.join(state, "reports/MONO-999-gate-ack-a1.json"), ackBytes = fs.readFileSync(ackPath);
    fs.unlinkSync(ackPath);
    writeWatcherFixture(state);
    const gateRecovery = await resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile }); livePid = gateRecovery.pid;
    assert.equal(json(path.join(state, "workers.json"))[request.issue].last_resume.gateAckDigest, null);
    fs.writeFileSync(ackPath, ackBytes);
    await assert.rejects(consumeAck({ root: state, issue: request.issue, attempt: 1, outcome: "applied", readback: [] }), /resumed writer registration for this ack/);
    process.kill(livePid, "SIGTERM"); livePid = null;
    await new Promise(resolve => setTimeout(resolve, 100));
    const postGate = await resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile }); livePid = postGate.pid;
    assert.equal(json(path.join(state, "workers.json"))[request.issue].last_resume.pid, livePid);
    await consumeAck({ root: state, issue: request.issue, attempt: 1, outcome: "applied", readback: [] });
    await consumeAck({ root: state, issue: request.issue, attempt: 1, outcome: "applied", readback: [] });
    assert.equal(json(path.join(state, "workers.json"))[request.issue].gates, undefined);
    assert.equal(json(path.join(state, "consumed/MONO-999-gate-ack-a1.json")).outcome, "applied");
    const { publishPhase } = await import(pathToFileURL(path.join(runtime, "delivery-state.mjs")));
    const report = publishPhase({ ...baseRequest, stage: "mono-deliver", attempt: 1, phase: "code", head,
      sequence: 1, kind: "phase", capsule: { phase: "code", head, decisions: [], writable_roots: [repo, mailbox] } }, path.join(state, "reports/MONO-999-phase-code.json"));
    const phaseWatch = pass(run(process.execPath, [path.join(runtime, "watch-workers.mjs"), "--root", state, "--once"], root, env));
    assert.match(phaseWatch.stdout, /EVENT:phase.*MONO-999/);
    assert.doesNotMatch(phaseWatch.stdout, /EVENT:(dead|deadline)/);
    const codeReportPath = path.join(state, "reports/MONO-999-phase-code.json");
    for (const [field, value] of [["packVersion", "99.0.0"], ["sourceCommit", "b".repeat(40)], ["surfaceRevision", pins.surfaceRevision + 1]]) {
      write(codeReportPath, { ...report, [field]: value });
      const rejectedPhase = pass(run(process.execPath, [path.join(runtime, "watch-workers.mjs"), "--root", state, "--once"], root, env));
      assert.match(rejectedPhase.stdout, /EVENT:phase-rejected MONO-999/);
      assert.match(rejectedPhase.stdout, /attempt 1: identity mismatch/);
      assert.ok(rejectedPhase.stdout.includes(field), rejectedPhase.stdout);
      assert.doesNotMatch(rejectedPhase.stdout, /EVENT:phase MONO-999/);
    }
    write(codeReportPath, report);
    // MONO-481: a round held for the host's screen check reaches the orchestrator as a watcher event, not only the collector log.
    const screenNote = path.join(state, "consumed/MONO-999-a1/screen-check-request.json");
    write(screenNote, { issue: request.issue, attempt: 1, head, collectionId: `preflight-collect:${head}:1`, pins: "fixture", requestedAt: new Date().toISOString() });
    const screenWatch = pass(run(process.execPath, [path.join(runtime, "watch-workers.mjs"), "--root", state, "--once"], root, env));
    assert.ok(screenWatch.stdout.includes(`EVENT:screen-check MONO-999 screen check needed: MONO-999 head ${head} attempt 1`), screenWatch.stdout);
    // MONO-521: a check by items with unfinished items asks for its continuation under the same event.
    const screenResult = path.join(state, "consumed/MONO-999-a1/screen-check", `${head}.json`);
    write(screenResult, { head, outcome: "continue", unfinished: ["L1", "A1"] });
    assert.ok(pass(run(process.execPath, [path.join(runtime, "watch-workers.mjs"), "--root", state, "--once"], root, env)).stdout
      .includes(`EVENT:screen-check MONO-999 screen check needed: MONO-999 head ${head} attempt 1 (continuation: 2 items without a result)`));
    fs.rmSync(path.dirname(screenResult), { recursive: true, force: true });
    fs.unlinkSync(screenNote);
    assert.doesNotMatch(pass(run(process.execPath, [path.join(runtime, "watch-workers.mjs"), "--root", state, "--once"], root, env)).stdout, /EVENT:screen-check/);
    const preflightReport = publishPhase({ ...report, phase: "preflight", capsule: { ...report.capsule, phase: "preflight" } }, path.join(state, "reports/MONO-999-phase-preflight.json"));
    const laterPhaseWatch = pass(run(process.execPath, [path.join(runtime, "watch-workers.mjs"), "--root", state, "--once"], root, env));
    assert.match(laterPhaseWatch.stdout, /EVENT:phase.*phase preflight sequence 1/);
    assert.doesNotMatch(laterPhaseWatch.stdout, /EVENT:(dead|deadline)/);
    publishPhase({ ...report, phase: "ship", capsule: { ...report.capsule, phase: "ship" } }, path.join(state, "reports/MONO-999-phase-ship.json"));
    const shipPhaseWatch = pass(run(process.execPath, [path.join(runtime, "watch-workers.mjs"), "--root", state, "--once"], root, env));
    assert.match(shipPhaseWatch.stdout, /EVENT:phase.*phase ship sequence 1/);
    write(policyFile, originalPolicy); write(defaultsFile, originalDefaults);
    process.kill(livePid, "SIGTERM"); livePid = null;
    await new Promise(resolve => setTimeout(resolve, 100));
    write(path.join(repo, "recovery-dirty.txt"), "preserve recovery work");
    const extra = path.join(root, "extra"); fs.mkdirSync(extra);
    writeWatcherFixture(state);
    // Grants and network never change on resume: a risk or grant change is a new attempt on the same branch.
    for (const extraFields of [{ extraWritable: [extra] }, { workerWritableRoots: [repo, mailbox, extra] }, { network_access: false }])
      await assert.rejects(resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile, ...extraFields }), /a risk or grant change is a new attempt/);
    const before = json(path.join(state, "workers.json"))[request.issue];
    const resumed = await resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile }); livePid = resumed.pid;
    const resumedEntry = json(path.join(state, "workers.json"))[request.issue];
    assert.deepEqual(resumedEntry.workerWritableRoots, before.workerWritableRoots);
    assert.deepEqual(resumedEntry.capsule.writable_roots, before.capsule.writable_roots);
    assert.equal(resumedEntry.network_access, true);
    await new Promise(resolve => setTimeout(resolve, 100));
    const resumedArgs = json(capture);
    assert.ok(resumedArgs.at(-1).includes(`начало ${entry.spawned_at}`));
    assert.match(resumedArgs.at(-1), /прошло \d+ мин.*попытка 1 из 3.*круг 1 из 1/u);
    assert.deepEqual(resumedArgs.slice(0, 3), ["exec", "resume", "fixture-thread"]);
    assert.ok(resumedArgs.includes(`model=${JSON.stringify(entry.model)}`));
    assert.ok(resumedArgs.includes('sandbox_workspace_write.network_access=true'));
    assert.deepEqual(linearGrants(resumedArgs), linearGrants(argv), 'resume keeps the same Linear write grants');
    assert.equal(resumedArgs[resumedArgs.indexOf('--disable') + 1], 'apps', 'resume keeps built-in apps off');
    assert.ok(resumedArgs.includes(`model_reasoning_effort=${JSON.stringify(entry.effort)}`));
    assert.ok(!resumedArgs.includes("--sandbox") && !resumedArgs.includes("--cd") && !resumedArgs.includes("--add-dir"));
    assert.match(resumedArgs.at(-1), /найди уже сделанное и сверь результат/);
    process.kill(livePid, "SIGTERM"); livePid = null;
    assert.equal(fs.readFileSync(path.join(repo, "recovery-dirty.txt"), "utf8"), "preserve recovery work");
    write(path.join(state, "workers.json"), {});
    await assert.rejects(spawnWorker(request), /working tree is dirty/);
    assert.equal(json(path.join(state, "attempts.json"))[request.issue], 1);
    fs.unlinkSync(path.join(repo, "recovery-dirty.txt"));
    const uncounted = path.join(state, "attempts-uncounted.json");
    assert.deepEqual(json(uncounted)[request.issue].map(item => [item.attempt, item.reason]), [[1, "без смены подхода"]]);
    write(path.join(state, "attempts.json"), { "MONO-999": 3 });
    write(uncounted, {});
    const price = pass(run(process.execPath, [path.join(runtime, "wave-cost.mjs"), request.issue, "--root", state], root, env));
    assert.equal(JSON.parse(price.stdout.split("\nЦена волны")[0]).model.model, entry.model);
    // A previously recorded count of three warns. A new attempt with no approach change records the last failure.
    fs.writeFileSync(path.join(state, "logs", `${request.issue}-mono-deliver-a3.jsonl`), JSON.stringify({ type: "turn.failed", error: { message: "Selected model is at capacity." } }) + "\n");
    const free = await spawnWorker(request); livePid = free.pid;
    assert.equal(free.attempt, 4);
    assert.deepEqual(json(path.join(state, "attempts-uncounted.json"))[request.issue].map(item => [item.attempt, item.reason]), [[4, "attempt 3: cause=capacity"]]);
    process.kill(livePid, "SIGTERM"); livePid = null;
    passed = true;
  } finally {
    process.env.PATH = oldPath;
    if (oldMcpProbe === undefined) delete process.env.MONO_FAKE_CODEX_LINEAR;
    else process.env.MONO_FAKE_CODEX_LINEAR = oldMcpProbe;
    if (livePid) { try { process.kill(livePid, "SIGTERM"); } catch { /* already exited */ } }
    // MONO-463: detached worker children never outlive the test.
    // Retire the fixture entry so its collector exits before the scratch tree disappears.
    const registryFile = path.join(state, "workers.json");
    if (fs.existsSync(registryFile)) atomicJson(registryFile, {});
    const leaked = await reapScratch(root, { graceMs: 20_000 });
    catalog.unregister();
    fs.rmSync(root, { recursive: true, force: true });
    if (passed) assert.deepEqual(leaked.map(row => row.command), [], "no fixture child outlives its test");
  }
}

async function checkInstalledShip(t, { root, runtime, repo, env, state, bin, head, pins, tree, alternate,
  preflight, gateRequest, preflightCall, receiptFile, envelope, fsmonitor, monitorMarker }) {
  const github = { headRefOid: head, state: "OPEN", mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", baseRefName: "main", baseRefOid: head, baseRef: { branchProtectionRule: null } };
  const checks = [
    { __typename: "CheckRun", name: "validate", status: "COMPLETED", conclusion: "SUCCESS", checkSuite: { commit: { oid: head } } },
    { __typename: "StatusContext", context: "Devin Review", state: "SUCCESS", createdAt: "2026-09-14T20:17:00Z" },
    { __typename: "CheckRun", name: "Greptile Review", status: "COMPLETED", conclusion: "SUCCESS", checkSuite: { commit: { oid: head } } },
  ];
  const githubFile = path.join(root, "github.json"); write(githubFile, { github, checks });
  const cli = await startShipCli(githubFile);
  t.after(() => cli.close());
  write(path.join(bin, "gh"), cli.script);
  fs.chmodSync(path.join(bin, "gh"), 0o700);
  const judgmentFile = path.join(root, "judgment.json"), config = path.join(root, "config.json");
  write(judgmentFile, { head, preShipReview: "выполнено", readinessCheck: "пройдена", documentation: "без изменений", closures: [], botRemarks: [] });
  write(config, { orchestration: { delivery: { quietSec: 0.01, pollSec: 0.01, evidenceLimitSec: 30 } } });
  const shipRequest = { preflight, repo: "fixture/repo", number: 87, attempt: 1, stateFile: path.join(root, "ship-state.json"), judgmentFile, config, watch: true };
  write(gateRequest, shipRequest);
  const cliShipCall = () => run(process.execPath, [path.join(runtime, "gate.mjs"), "ship", "--request", gateRequest], root, env);
  const { shipGate: installedShipGate } = await import(pathToFileURL(path.join(runtime, "gate.mjs")));
  const shipCall = async () => {
    const savedHome = process.env.HOME, savedPath = process.env.PATH;
    const origExec = childProcess.execFileSync, origError = console.error;
    let stderr = "";
    process.env.HOME = env.HOME;
    process.env.PATH = env.PATH;
    console.error = (...parts) => { stderr += parts.join(" ") + "\n"; };
    childProcess.execFileSync = (cmd, args, opts) => {
      if (cmd !== "gh") return origExec(cmd, args, opts);
      const reply = shipReply(githubFile, args ?? []);
      if (reply.status !== 0) {
        const err = new Error(`Command failed: gh ${(args ?? []).join(" ")}`);
        err.status = reply.status; err.stdout = reply.out; err.stderr = reply.err;
        throw err;
      }
      return reply.out;
    };
    syncBuiltinESMExports();
    try {
      const reason = await installedShipGate(json(gateRequest), { journal: () => null });
      return { status: 0, stdout: `gate ship: pass: ${reason}\n`, stderr };
    } catch (error) {
      const pending = Boolean(error?.liveRun);
      return { status: pending ? 2 : 1, stdout: `gate ship: ${pending ? "pending" : "fail"}: ${error.message.replace(/\s+/g, " ")}\n`, stderr };
    } finally {
      childProcess.execFileSync = origExec;
      syncBuiltinESMExports();
      console.error = origError;
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
    }
  };
  // Exercise proof failures before even opening the worker judgment file.
  const proofRequest = { ...shipRequest, judgmentFile: path.join(root, "absent-judgment.json") };
  write(gateRequest, { ...proofRequest, preflight: undefined });
  assert.match(cliShipCall().stdout, /fail: ship requires preflight or head SHA/);
  // MONO-1085: omitting preflight with a matching head passes directly without a collector receipt or judgmentFile.
  write(gateRequest, { repo: "fixture/repo", number: 87, head, targetVerification: { head, exitCode: 0 } });
  assert.match(pass(await shipCall()).stdout, /^gate ship: pass: PR fixture\/repo#87 ready on /);
  write(gateRequest, { ...proofRequest, preflight: { ...preflight, collect: true } });
  assert.match((await shipCall()).stdout, /fail: ship requires preflight collect:false/);
  write(gateRequest, proofRequest);
  fs.unlinkSync(receiptFile);
  assert.match((await shipCall()).stdout, /fail: .*ENOENT.*\.json/);
  // U13 absence must fail ship before judgment without a publishRequest.
  const registryFile = path.join(state, "workers.json"), registryBefore = fs.existsSync(registryFile) ? fs.readFileSync(registryFile) : null;
  const launchPins = path.join(state, "dispatch/MONO-998-a1/pins.json");
  const idea = ideaAttemptFixture(path.join(path.dirname(launchPins), 'snapshot'), 'MONO-998');
  const boundPins = { ...preflight, idea };
  write(launchPins, boundPins);
  const pinsBinding = { file: launchPins, digest: crypto.createHash("sha256").update(fs.readFileSync(launchPins)).digest("hex") };
  write(registryFile, { "MONO-998": { ...pins, issue: "MONO-998", attempt: 1, stage: "mono-deliver", worktree: repo, pins: pinsBinding, pinsVersion: 0 } });
  const history = path.join(preflight.evidenceRoot, "history"), savedHistory = history + ".saved";
  fs.renameSync(history, savedHistory);
  try {
    write(gateRequest, { ...proofRequest, preflight: { ...preflight, idea, pins: pinsBinding } });
    const missing = await shipCall(); assert.equal(missing.status, 1); assert.match(missing.stdout, /missing or stale review receipt/u);
    assert.ok(!missing.stdout.includes("publishRequest") && !missing.stdout.includes("pending"));
  } finally {
    fs.renameSync(savedHistory, history);
    if (registryBefore) fs.writeFileSync(registryFile, registryBefore); else fs.unlinkSync(registryFile);
  }
  write(gateRequest, proofRequest);
  write(receiptFile, envelope);
  write(githubFile, { github: { ...github, headRefOid: alternate }, checks });
  assert.match((await shipCall()).stdout, /fail: (?:PR head moved|preflight request does not match live PR head)/);
  write(githubFile, { github: { ...github, baseRefOid: alternate }, checks });
  assert.equal((await shipCall()).status, 1, "unrelated base history refuses");
  write(githubFile, { github, checks });
  // The fixture collector owns evidenceRoot; write invalid outputs to test semantic validation too.
  const saveFixtureReceipt = receipt => write(receiptFile, { receipt });
  for (const [change, reason] of [
    [r => { r.head = alternate; }, /missing or stale review receipt\/head\/base/],
    [r => { r.base = alternate; }, /missing or stale review receipt\/head\/base/],
    [r => { r.producer = "gate-autoreview-v2"; }, /old receipt format/],
    [r => { r.review.outcome = "not-converged"; }, /review not-converged \(round 1 of 2\)/],
    [r => { r.verification.exitCode = 1; }, /verification failed on the reviewed head/],
    [r => { r.workerVerification.exitCode = 1; }, /receipt workerVerification differs from the request/],
  ]) {
    const invalid = structuredClone(envelope.receipt); change(invalid); saveFixtureReceipt(invalid);
    assert.match((await shipCall()).stdout, reason);
  }
  write(receiptFile, envelope);
  write(gateRequest, shipRequest);
  const greenShip = pass(cliShipCall());
  assert.match(greenShip.stdout, /^gate ship: pass:/);
  assert.ok(greenShip.stdout.includes(`preflight receipt: ${fs.realpathSync(receiptFile)}`));
  assert.equal(json(shipRequest.stateFile).preflightReceipt.path, fs.realpathSync(receiptFile));
  assert.equal(json(shipRequest.stateFile).preflightReceipt.runId, envelope.receipt.runId);

  // MONO-1085: pending Greptile never blocks Ship (no 5m/30m bot wait).
  const silentState = path.join(root, 'silent-bot-state.json');
  const silentChecks = checks.map(c => c.name === 'Greptile Review'
    ? { ...c, status: 'IN_PROGRESS', conclusion: null }
    : c);
  write(githubFile, { github, checks: silentChecks });
  write(gateRequest, { ...shipRequest, stateFile: silentState });
  assert.match(pass(await shipCall()).stdout, /^gate ship: pass: PR fixture\/repo#87 ready on /);
  write(githubFile, { github, checks });

  // AC4: ship also reads both historical signed receipt shapes under registered pins.
  for (const populated of [false, true]) {
    const archive = path.join(preflight.evidenceRoot, "datasets/old.v1.md"); write(archive, "Old archived context.\n");
    const legacyFields = { reviewDataset: populated ? archive : null, reviewDatasetVersion: populated ? 1 : 0,
      reviewDatasetDigest: populated ? crypto.createHash("sha256").update(fs.readFileSync(archive)).digest("hex") : null };
    write(launchPins, { ...boundPins, ...legacyFields });
    const binding = { file: launchPins, digest: crypto.createHash("sha256").update(fs.readFileSync(launchPins)).digest("hex") };
    write(registryFile, { "MONO-998": { ...pins, issue: "MONO-998", attempt: 1, stage: "mono-deliver", worktree: repo, pins: binding, pinsVersion: 0 } });
    const oldReceipt = { ...envelope.receipt, runId: crypto.randomUUID(), idea, pins: binding, reviewDataset: populated ? { source: archive, archive,
      version: 1, digest: legacyFields.reviewDatasetDigest, copy: ".orchestrator/review-dataset-old.md" } : null };
    write(path.join(history, `${oldReceipt.runId}.json`), { receipt: oldReceipt });
    saveFixtureReceipt(oldReceipt);
    const oldRequest = { ...preflight, idea, pins: binding, reviewDatasetVersion: legacyFields.reviewDatasetVersion,
      ...(populated ? { reviewDataset: archive } : {}) };
    const compatibilityShip = { ...shipRequest, preflight: oldRequest, stateFile: path.join(root, `old-shape-${populated}.json`) };
    write(gateRequest, compatibilityShip); assert.match(pass(await shipCall()).stdout, /^gate ship: pass:/);
  }
  if (registryBefore) fs.writeFileSync(registryFile, registryBefore); else fs.unlinkSync(registryFile);
  write(receiptFile, envelope);

  for (const status of [403, 404]) {
    const unavailable = { ...shipRequest, stateFile: path.join(root, `rules-${status}.json`) };
    write(gateRequest, unavailable);
    write(githubFile, { github: { ...github, baseRefName: "release/stable" }, checks, rulesStatus: status });
    assert.match(pass(await shipCall()).stdout, /^gate ship: pass:/);
    assert.deepEqual(json(unavailable.stateFile).rules, { available: false, reason: `rules unavailable on this plan/visibility (HTTP ${status})` });
    write(gateRequest, { ...unavailable, watch: false, policy: { requiredChecks: ["required-missing"] } });
    assert.match((await shipCall()).stdout, /required check required-missing absent or pending/);
  }
  for (const status of [401, 500]) {
    const unavailable = { ...shipRequest, stateFile: path.join(root, `rules-refuse-${status}.json`), watch: false };
    write(gateRequest, unavailable); write(githubFile, { github, checks, rulesStatus: status });
    assert.ok((await shipCall()).stdout.includes(`gate ship: fail: GitHub read unavailable (HTTP ${status})`));
    write(gateRequest, { ...unavailable, stateFile: path.join(root, `rules-recover-${status}.json`) });
    write(githubFile, { github, checks, rulesStatus: status, rulesFailuresLeft: 1 });
    assert.ok((await shipCall()).stdout.includes(`gate ship: fail: GitHub read unavailable (HTTP ${status})`), 'single-pass Ship fails cleanly without a polling loop');
    assert.match(pass(await shipCall()).stdout, /^gate ship: pass:/, 'subsequent call passes once GitHub recovers');
  }
  write(githubFile, { github, checks });
  // A remote base can advance without changing the reviewed diff or PR head.
  const remoteRepo = path.join(root, "base-remote.git");
  pass(run("git", ["init", "--bare", remoteRepo], root, env));
  pass(run("git", ["remote", "add", "origin", remoteRepo], repo, env));
  pass(run("git", ["push", "origin", `${head}:refs/heads/main`], repo, env));
  const remotePreflight = { ...preflight, baseRef: "origin/main" };
  // Fetch needs the trusted global rewrite; reads must keep executable config disabled.
  const rewriteConfig = path.join(root, "fetch-global-config"), rewriteURL = "mono-fixture://base";
  write(rewriteConfig, `[url "${remoteRepo}"]\n  insteadOf = ${rewriteURL}\n[core]\n  fsmonitor = ${JSON.stringify(fsmonitor)}\n`);
  pass(run("git", ["remote", "set-url", "origin", rewriteURL], repo, env));
  const fetchEnv = { ...env, GIT_CONFIG_GLOBAL: rewriteConfig };
  pass(run("git", ["-c", "core.fsmonitor=false", "config", "core.fsmonitor", fsmonitor], repo, env));
  write(gateRequest, remotePreflight);
  const credentialedCall = installedAdmissionFixture(runtime, gateRequest, root, fetchEnv);
  const credentialedPreflight = collect => {
    write(gateRequest, { ...remotePreflight, collect });
    return credentialedCall();
  };
  pass(credentialedPreflight(false));
  pass(credentialedPreflight(true));
  assert.equal(fs.existsSync(monitorMarker), false, "global and local fsmonitor remain disabled for reads/fetch");
  pass(run("git", ["-c", "core.fsmonitor=false", "config", "--unset", "core.fsmonitor"], repo, env));
  write(receiptFile, envelope);
  write(gateRequest, remotePreflight);
  assert.match(preflightCall().stdout, /gate preflight: fail: base fetch failed/);
  const failedFetch = { ...shipRequest, preflight: remotePreflight, stateFile: path.join(root, "fetch-refusal.json"), watch: false };
  write(gateRequest, failedFetch);
  assert.match(cliShipCall().stdout, /gate ship: fail: base fetch failed/);
  pass(run("git", ["remote", "set-url", "origin", remoteRepo], repo, env));

  const advanced = pass(run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit-tree", tree, "-p", head, "-m", "base advanced"], repo, env)).stdout.trim();
  pass(run("git", ["push", "origin", `${advanced}:refs/heads/main`], repo, env));
  assert.equal(pass(run("git", ["rev-parse", "origin/main"], repo, env)).stdout.trim(), advanced);
  pass(run("git", ["update-ref", "refs/remotes/origin/main", head], repo, env)); // Simulate a stale tracking ref.
  write(gateRequest, remotePreflight); pass(preflightCall());
  assert.equal(pass(run("git", ["rev-parse", "origin/main"], repo, env)).stdout.trim(), advanced, "collect:false refreshes the remote base");
  write(githubFile, { github: { ...github, baseRefOid: advanced }, checks });
  write(gateRequest, { ...shipRequest, preflight: remotePreflight, stateFile: path.join(root, "advanced-base.json") });
  assert.match(pass(await shipCall()).stdout, /^gate ship: pass:/);
  // A captured base may no longer be reachable from the ref fetched after a force-push.
  const captured = pass(run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit-tree", tree, "-p", advanced, "-m", "captured before force-push"], remoteRepo, env)).stdout.trim();
  assert.notEqual(run("git", ["cat-file", "-e", captured], repo, env).status, 0);
  write(githubFile, { github: { ...github, baseRefOid: captured }, checks });
  write(gateRequest, { ...shipRequest, preflight: remotePreflight, stateFile: path.join(root, "captured-base.json") });
  assert.match(pass(await shipCall()).stdout, /^gate ship: pass:/);
  pass(run("git", ["cat-file", "-e", captured], repo, env));
  write(githubFile, { github: { ...github, baseRefOid: advanced }, checks });
  write(gateRequest, { ...remotePreflight, collect: true }); pass(preflightCall());
  assert.equal(json(receiptFile).receipt.base, head, "collector records merge-base, not advanced tip");
  write(receiptFile, envelope);
  const rebased = pass(run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit-tree", tree, "-p", advanced, "-m", "rebased head"], repo, env)).stdout.trim();
  pass(run("git", ["update-ref", "refs/heads/delivery", rebased], repo, env));
  write(githubFile, { github: { ...github, headRefOid: rebased, baseRefOid: advanced }, checks });
  write(gateRequest, { ...shipRequest, preflight: { ...remotePreflight, head: rebased, collectionId: `preflight-collect:${rebased}:1` },
    stateFile: path.join(root, "rebased-head.json") });
  assert.match((await shipCall()).stdout, /fail: .*ENOENT.*\.json/, "new head has no receipt");
  pass(run("git", ["update-ref", "refs/heads/delivery", head], repo, env));
  write(githubFile, { github, checks });
  const oneShotState = path.join(root, "one-shot-checks.json");
  write(gateRequest, { ...shipRequest, watch: false, stateFile: oneShotState });
  write(githubFile, { github, checks: [] });
  assert.match((await shipCall()).stdout, /fail: checks not created/);
  write(githubFile, { github: { ...github, mergeStateStatus: "UNKNOWN" }, checks });
  assert.match((await shipCall()).stdout, /fail: mergeability pending/);
  write(githubFile, { github, checks });
  assert.match(pass(await shipCall()).stdout, /^gate ship: pass:/);

  const nonBlocking = { ...shipRequest, stateFile: path.join(root, "accepted-red.json"),
    policy: { nonBlockingChecks: [{ name: "validate", reason: "repository accepts this optional check" }] } };
  write(githubFile, { github: { ...github, mergeStateStatus: "UNSTABLE" }, checks: checks.map(c => c.name === "validate" ? { ...c, conclusion: "FAILURE" } : c) });
  write(gateRequest, nonBlocking);
  assert.match(pass(await shipCall()).stdout, /^gate ship: pass:/);
  write(gateRequest, { ...shipRequest, stateFile: path.join(root, "unaccepted-red.json") });
  assert.match((await shipCall()).stdout, /gate ship: fail: check validate not green/);
  write(gateRequest, { ...shipRequest, stateFile: path.join(root, "blocked-green.json") });
  write(githubFile, { github: { ...github, mergeStateStatus: "BLOCKED" }, checks });
  assert.match((await shipCall()).stdout, /gate ship: fail: merge state is not clean/);
  // Ship evaluates the current PR snapshot in a single read without a polling loop.
  for (const pendingMode of ["empty", "check", "unstable", "unknown", "unknown-green", "blocked"]) {
    write(gateRequest, { ...shipRequest, stateFile: path.join(root, `wait-${pendingMode}.json`) });
    write(githubFile, { github, checks, pendingMode, pendingReads: 1 });
    assert.equal((await shipCall()).status, 1, `single-pass Ship reports pending ${pendingMode} without polling`);
    assert.equal(json(githubFile).pendingReads, 0);
    assert.match(pass(await shipCall()).stdout, /^gate ship: pass:/, `next read passes once ${pendingMode} clears`);
  }
  for (const state of ["BLOCKED", "UNKNOWN"]) {
    const pendingChecks = state === "UNKNOWN" ? [] : checks.map(c => c.name === "validate" ? { ...c, status: "IN_PROGRESS", conclusion: null } : c);
    write(githubFile, { github: { ...github, mergeStateStatus: state, mergeable: state === "UNKNOWN" ? "UNKNOWN" : "MERGEABLE" }, checks: pendingChecks });
    const waiting = { ...shipRequest, policy: { requiredChecks: ["validate"] }, stateFile: path.join(root, `one-shot-${state}.json`), watch: false };
    write(gateRequest, waiting);
    const oneShot = await shipCall(); assert.equal(oneShot.status, 1);
    assert.match(oneShot.stdout, /gate ship: fail: (check validate pending on head|checks not created on head)/);
  }
  for (const unknown of [{ mergeable: "UNKNOWN" }, { mergeStateStatus: "UNKNOWN" }]) {
    const waiting = { ...shipRequest, stateFile: path.join(root, `complete-${Object.keys(unknown)[0]}.json`), watch: false };
    write(githubFile, { github: { ...github, ...unknown }, checks });
    write(gateRequest, waiting);
    assert.match((await shipCall()).stdout, /gate ship: fail: mergeability pending/);
  }
  write(gateRequest, { ...shipRequest, stateFile: path.join(root, "wait-red.json") });
  write(githubFile, { github, checks: checks.map(c => c.name === "validate" ? { ...c, conclusion: "FAILURE" } : c) });
  assert.match((await shipCall()).stdout, /fail: check validate not green/);
}

function jsonFromRun(result) { return JSON.parse(result.stdout); }

test("launch and resume derive exact Git grants from the requested worktree", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-git-grants-")));
  const catalog = registerFixtureCatalog(root);
  const skills = path.join(root, "skills"), state = path.join(root, "state"), main = path.join(root, "main");
  const worktree = path.join(root, "linked"), mailbox = path.join(state, "reports"), bin = path.join(root, "bin");
  const common = path.join(main, ".git"), metadata = path.join(common, "worktrees/linked");
  const env = { ...process.env, };
  const oldEnv = { ...process.env };
  try {
    copyPluginFixture(skills);
    fs.mkdirSync(main); pass(run("git", ["init", "-b", "delivery"], main, env));
    pass(run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "base"], main, env));
    const head = pass(run("git", ["rev-parse", "HEAD"], main, env)).stdout.trim();
    pass(run("git", ["worktree", "add", "-b", "linked", worktree], main, env));
    const pins = packLayout(skills).identity();
    const dispatchFile = path.join(root, "prompt.md"), capture = path.join(root, "starts.jsonl");
    write(dispatchFile, "fixture"); write(path.join(state, "control.json"), { state: "active", halt: false }); writeWatcherFixture(state, env);
    write(path.join(state, "workers.json"), {}); fs.mkdirSync(mailbox);
    write(path.join(bin, "codex"), `#!/usr/bin/env node
const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(capture)},JSON.stringify({args:process.argv.slice(2),gitDir:process.env.GIT_DIR,gitSentinel:process.env.GIT_MONO_SENTINEL,credentialDigests:Object.fromEntries(['GITHUB_TOKEN','PRODUCT_API_KEY','OPENAI_API_KEY'].map(k=>[k,require('node:crypto').createHash('sha256').update(process.env[k]??'').digest('hex')]))})+'\\n');
console.log(JSON.stringify({type:'thread.started',thread_id:'grants-fixture'}));
`); fs.chmodSync(path.join(bin, "codex"), 0o700);
    process.env.PATH = `${bin}:${process.env.PATH}`;
    writeWatcherFixture(state);
    const { spawnWorker, resumeWorker } = await import(pathToFileURL(path.join(skills, "scripts/orchestrator/launch.mjs")));
    const expected = [worktree, mailbox, common, metadata].sort();
    const request = { root: state, issue: "MONO-997", worktree, branch: "linked", base: head, packRoot: skills, skillsRoot: skills,
      packVersion: pins.packVersion, ...(pins.sourceCommit ? { sourceCommit: pins.sourceCommit } : {}), surfaceRevision: pins.surfaceRevision,
      evidenceRoot: path.join(root, "evidence"), workerWritableRoots: expected, writable_roots: [],
      role: "worker-default", dispatchFile, lifecycle_moves: [] };
    const starts = () => fs.existsSync(capture) ? fs.readFileSync(capture, "utf8").trim().split("\n").map(JSON.parse) : [];
    const extra = path.join(root, "extra"); fs.mkdirSync(extra);
    for (const badPin of [expected.filter(p => p !== metadata), expected.filter(p => p !== common), [...expected, extra]]) {
      await assert.rejects(spawnWorker({ ...request, workerWritableRoots: badPin }), /effective write grants differ/);
      assert.equal(starts().length, 0, "a mismatched pin must refuse before codex starts");
    }
    const second = path.join(root, "second"); fs.mkdirSync(second);
    pass(run("git", ["init", "-b", "other"], second, env));
    pass(run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "other repo"], second, env));
    assert.notEqual(pass(run("git", ["rev-parse", "HEAD"], second, env)).stdout.trim(), head);
    process.env.GIT_DIR = path.join(second, ".git");
    process.env.GIT_MONO_SENTINEL = "preserve worker env";
    const credentialDigests = {};
    for (const name of ['GITHUB_TOKEN', 'PRODUCT_API_KEY', 'OPENAI_API_KEY']) {
      process.env[name] = crypto.randomBytes(24).toString('hex');
      credentialDigests[name] = crypto.createHash('sha256').update(process.env[name]).digest('hex');
    }
    const alias = path.join(root, "linked-alias"); fs.symlinkSync(worktree, alias);
    const commonReal = path.join(root, "common-real"); fs.renameSync(common, commonReal); fs.symlinkSync(commonReal, common);
    const canonicalExpected = [worktree, mailbox, commonReal, path.join(commonReal, "worktrees/linked")].sort();
    // Shared tool pins require Linear MCP. A cached app alone cannot admit a new attempt.
    const codexHome = path.join(root, "codex-home"), appId = "asdk_app_69a089a326dc8191b32a3f2553f5be2c";
    process.env.CODEX_HOME = codexHome;
    const cache = () => write(path.join(codexHome, "cache/codex_apps_tools/fixture.json"), { tools: ["linear.save_comment", "linear.save_issue", "linear.get_issue"]
      .map(name => ({ connector_id: appId, connector_name: "Linear", tool: { name } })) });
    for (const [spec, message] of [[{ mcp: "absent" }, /linear-unavailable: the linear MCP server is missing/],
      [{ mcp: "not_logged_in" }, /linear-unavailable: the linear MCP server is not usable/],
      [{ mcp: "absent", cache: true }, /linear-unavailable: the linear MCP server is missing/]]) {
      if (spec.cache) cache();
      process.env.MONO_FAKE_CODEX_LINEAR = JSON.stringify(spec);
      await assert.rejects(spawnWorker({ ...request, worktree: alias }), message);
      assert.equal(starts().length, 0); assert.equal(fs.existsSync(path.join(state, "attempts.json")), false, "a Linear refusal spends no attempt");
      assert.deepEqual(json(path.join(state, "workers.json")), {});
      assert.equal(fs.existsSync(path.join(state, "logs", `${request.issue}-mono-deliver-a1.jsonl`)), false);
    }
    // MONO-516: a logged-out CLI of a pinned review role refuses before the attempt exists, naming engine and the
    // profile the role runs with; once logged in again the same launch passes. The probe is a fixture binary.
    const loginProfile = path.join(root, "profiles/second"), seenFile = path.join(root, "login-seen.jsonl");
    process.env.CLAUDE_CONFIG_DIR = loginProfile;
    process.env.MONO_LOGIN_PROBE_BIN = new URL("./test-fixtures/fake-login-probe.mjs", import.meta.url).pathname;
    process.env.MONO_FAKE_CODEX_LINEAR = JSON.stringify({ mcp: "absent" });
    for (const [spec, message] of [[{ claude: false }, /login-expired: войди в Claude в профиле \S*profiles\/second: CLAUDE_CONFIG_DIR=\S*profiles\/second claude \/login \(нужен для code-review\)/],
      [{ codex: false }, /login-expired: worker-default \(gpt-[^)]+\): войди в Codex в профиле \S*codex-home: CODEX_HOME=\S*codex-home codex login \(нужен для code-review-checker, remark-check, worker-default\)/]]) {
      process.env.MONO_FAKE_LOGIN = JSON.stringify({ ...spec, seenFile, lockFile: path.join(state, "launch.lock") });
      await assert.rejects(spawnWorker({ ...request, worktree: alias }), message);
      assert.equal(starts().length, 0); assert.equal(fs.existsSync(path.join(state, "attempts.json")), false, "a login refusal spends no attempt");
      assert.deepEqual(json(path.join(state, "workers.json")), {});
      assert.equal(json(path.join(state, "launch-refusals", `${request.issue}-a1.json`)).attempt_registered, false);
    }
    const seen = fs.readFileSync(seenFile, "utf8").trim().split("\n").map(JSON.parse);
    assert.ok(seen.some(probe => probe.engine === "claude" && probe.profile === loginProfile), "the Claude login is probed in the review roles' profile");
    assert.ok(seen.every(probe => probe.locked === false), "login probes run before the shared launch lock is taken");
    process.env.MONO_FAKE_LOGIN = JSON.stringify({});
    const oneOff = { name: "product-help", reason: "Owner requested it for this attempt" };
    const listed = { name: oneOff.name, enabled: true, transport: { type: "streamable_http", url: "https://docs.example/mcp" } };
    const oneOffPin = { ...oneOff, urlDigest: crypto.createHash("sha256").update(listed.transport.url).digest("hex") };
    const figma = { name: "figma", enabled: true, transport: { type: "streamable_http", url: "https://figma.example/mcp" } };
    process.env.MONO_FAKE_CODEX_LINEAR = JSON.stringify({ servers: [listed, figma], failedDiscovery: ["figma"], plugins: ["data"] });
    await spawnWorker({ ...request, worktree: alias });
    const entry = json(path.join(state, "workers.json"))[request.issue];
    // The attempt records each checked profile as its roles see it; the watcher checks exactly these.
    assert.deepEqual(entry.loginTargets.map(({ engine, configDir, uses }) => ({ engine, configDir, uses })),
      [{ engine: "claude", configDir: loginProfile, uses: ["code-review"] }, { engine: "codex", configDir: codexHome, uses: ["code-review-checker", "remark-check", "worker-default"] }]);
    assert.deepEqual(entry.linearPath, { kind: "mcp" });
    assert.ok(starts().at(-1).args.includes(`mcp_servers.${oneOff.name}={url="http://127.0.0.1:9/",enabled=false}`));
    const launch = jsonFromRun({ stdout: fs.readFileSync(entry.log, "utf8").split("\n")[0] });
    assert.deepEqual(launch.mcpServers, ["linear", "playwright"]);
    assert.deepEqual(launch.missingMcpServers, ["context7", "exa", "figma", "wonder", "paper"]);
    assert.match(starts().at(-1).args.at(-1), /report.*figma/i);
    for (const actual of [entry.writable_roots, entry.workerWritableRoots, entry.capsule.writable_roots]) assert.deepEqual(actual, canonicalExpected);
    const argsRoots = args => JSON.parse(args.find(a => a.startsWith("sandbox_workspace_write.writable_roots=")).split("=").slice(1).join("="));
    assert.deepEqual(argsRoots(starts().at(-1).args), canonicalExpected);
    assert.equal(entry.capsule.head, head);
    assert.equal(starts().at(-1).gitDir, path.join(second, ".git"));
    assert.equal(starts().at(-1).gitSentinel, "preserve worker env");
    assert.deepEqual(starts().at(-1).credentialDigests, credentialDigests);
    // The fixture child exits immediately after its observable launch event.
    await new Promise(resolve => setTimeout(resolve, 100));
    if (process.platform === 'darwin') {
      const { dispatch } = await import(pathToFileURL(path.join(skills, 'scripts/orchestrator/dispatch.mjs')));
      const source = path.join(root, 'grants.json'), registry = path.join(state, 'workers.json');
      const original = json(registry), shared = path.join(root, 'shared');
      fs.symlinkSync('/Users/Shared', shared);
      const snapshot = () => ({
        files: fs.readdirSync(state, { recursive: true }).sort(),
        modified: fs.statSync(state, { bigint: true }).mtimeNs, // even a transient lock changes this
        workers: fs.readFileSync(registry, 'utf8'), starts: starts().length,
      });
      const volume = '/Users/Shared/.mvAbC123';
      const dangling = path.join(root, 'pending-mount');
      fs.symlinkSync(volume, dangling);
      for (const grant of [volume, volume + '/t/child', '/Users/Shared', '/System/Volumes/Data/Users/Shared',
        '/System/Volumes/Data/Users/Shared/.mvAbC123/t', '/Users', '/',
        shared + '/.mvX9y8Z7/checkout', dangling + '/t', '/uSERS/sHaRed/.MVabC456/t']) {
        write(source, [grant]);
        const grants = { writable_roots: [grant], workerWritableRoots: [...expected, grant] };
        const before = snapshot(), refusal = /private host verification volumes/;
        await assert.rejects(dispatch({ root: state, issue: request.issue, config: path.join(main, '.agents/config.json'),
          snapshot: root, 'worker-writable-roots': source }), refusal);
        await assert.rejects(spawnWorker({ ...request, ...grants }), refusal);
        assert.deepEqual(snapshot(), before, grant);
        write(registry, { ...original, [request.issue]: { ...entry, ...grants } });
        const saved = snapshot();
        await assert.rejects(resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile }), refusal);
        assert.deepEqual(snapshot(), saved, grant);
        write(registry, original);
      }
      fs.unlinkSync(shared);
      fs.unlinkSync(dangling);
    }
    for (const badPin of [canonicalExpected.filter(p => p !== path.join(commonReal, "worktrees/linked")), canonicalExpected.filter(p => p !== commonReal), [...canonicalExpected, extra]]) {
      // Resume compares the derived Git grants with the registered launch grants only.
      const registered = json(path.join(state, "workers.json")), saved = registered[request.issue].workerWritableRoots;
      registered[request.issue].workerWritableRoots = badPin; write(path.join(state, "workers.json"), registered);
      await assert.rejects(resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile }), /effective write grants differ/);
      registered[request.issue].workerWritableRoots = saved; write(path.join(state, "workers.json"), registered);
      assert.equal(starts().length, 1);
    }
    const incompatible = json(path.join(state, "workers.json")); incompatible[request.issue].surfaceRevision = pins.surfaceRevision - 1; write(path.join(state, "workers.json"), incompatible);
    await assert.rejects(resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile }), /surfaceRevision.*new attempt/);
    assert.equal(starts().length, 1);
    write(path.join(skills, "VERSION"), "99.0.0\n");
    const beforeResume = json(path.join(state, "workers.json"));
    beforeResume[request.issue].surfaceRevision = pins.surfaceRevision;
    beforeResume[request.issue].writable_roots = [];
    write(path.join(state, "workers.json"), beforeResume);
    fs.writeFileSync(path.join(worktree, 'own-unfinished.txt'), 'own staged work survives interruption\n');
    fs.writeFileSync(path.join(worktree, 'foreign-unfinished.txt'), 'foreign unstaged work survives interruption\n');
    pass(run('git', ['add', 'own-unfinished.txt'], worktree, env));
    const interruptedDiff = pass(run('git', ['diff', '--binary', 'HEAD'], worktree, env)).stdout;
    // Both shared and older MCP attempts refuse an app-only resume.
    process.env.MONO_FAKE_CODEX_LINEAR = JSON.stringify({ mcp: "absent" });
    await assert.rejects(resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile, addTool: oneOff }), /linear-unavailable/);
    const pinned = json(path.join(state, "workers.json")), legacy = structuredClone(pinned);
    delete legacy[request.issue].linearPath; delete legacy[request.issue].tools;
    write(path.join(state, "workers.json"), legacy);
    await assert.rejects(resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile }), /this attempt writes Linear through the linear MCP server, which is no longer usable/);
    write(path.join(state, "workers.json"), pinned); assert.equal(starts().length, 1);
    // MONO-516: a resume checks the same logins and leaves the registry untouched when one is gone.
    process.env.MONO_FAKE_LOGIN = JSON.stringify({ claude: false, seenFile, lockFile: path.join(state, "launch.lock") });
    fs.rmSync(seenFile);
    await assert.rejects(resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile }), /login-expired: войди в Claude/);
    assert.deepEqual(json(path.join(state, "workers.json")), pinned); assert.equal(starts().length, 1);
    assert.ok(fs.readFileSync(seenFile, "utf8").trim().split("\n").map(JSON.parse).every(probe => probe.locked === false), "resume probes before the lock too");
    process.env.MONO_FAKE_LOGIN = JSON.stringify({});
    process.env.MONO_FAKE_CODEX_LINEAR = JSON.stringify({ servers: [listed, figma] });
    await resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile, addTool: oneOff });
    for (const name of ["MONO_FAKE_LOGIN", "CLAUDE_CONFIG_DIR"]) delete process.env[name];
    for (let i = 0; i < 100 && starts().length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(starts().length, 2);
    assert.ok(starts().at(-1).args.includes("--disable"));
    assert.deepEqual(argsRoots(starts().at(-1).args), canonicalExpected);
    assert.deepEqual(starts().at(-1).credentialDigests, credentialDigests);
    assert.equal(fs.readFileSync(path.join(worktree, 'own-unfinished.txt'), 'utf8'), 'own staged work survives interruption\n');
    assert.equal(fs.readFileSync(path.join(worktree, 'foreign-unfinished.txt'), 'utf8'), 'foreign unstaged work survives interruption\n');
    assert.equal(pass(run('git', ['diff', '--binary', 'HEAD'], worktree, env)).stdout, interruptedDiff);
    pass(run('git', ['rm', '--cached', '--', 'own-unfinished.txt'], worktree, env));
    fs.unlinkSync(path.join(worktree, 'own-unfinished.txt'));
    fs.unlinkSync(path.join(worktree, 'foreign-unfinished.txt'));
    const resumed = json(path.join(state, "workers.json"))[request.issue];
    assert.deepEqual(resumed.toolAdditions, [oneOffPin]);
    assert.ok(resumed.mcpServers.includes(oneOff.name));
    assert.ok(resumed.mcpServers.includes("figma"));
    assert.ok(!resumed.missingMcpServers.includes("figma"));
    assert.equal(resumed.packVersion, pins.packVersion);
    assert.equal(resumed.sourceCommit, pins.sourceCommit);
    for (const actual of [resumed.writable_roots, resumed.workerWritableRoots, resumed.capsule.writable_roots]) assert.deepEqual(actual, canonicalExpected);
    assert.equal(starts().at(-1).gitDir, path.join(second, ".git"));
    assert.equal(process.env.GIT_DIR, path.join(second, ".git"));
    delete process.env.GIT_DIR;
    await new Promise(resolve => setTimeout(resolve, 100));
    await resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile });
    assert.ok(json(path.join(state, "workers.json"))[request.issue].mcpServers.includes(oneOff.name));
    await new Promise(resolve => setTimeout(resolve, 100));
    process.env.MONO_FAKE_CODEX_LINEAR = JSON.stringify({ servers: [
      { ...listed, transport: { ...listed.transport, url: "https://changed.example/mcp" } }, figma,
    ] });
    await resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile });
    const movedEndpoint = json(path.join(state, "workers.json"))[request.issue];
    assert.deepEqual(movedEndpoint.toolAdditions, [oneOffPin]);
    assert.ok(movedEndpoint.missingMcpServers.includes(oneOff.name));
    assert.ok(!movedEndpoint.mcpServers.includes(oneOff.name));
    const siblings = process.platform === 'darwin' ? ['/Users/Shared/project'] : [];
    const regularExpected = [second, mailbox, path.join(second, ".git"), ...siblings].sort();
    const regularHead = pass(run("git", ["rev-parse", "HEAD"], second, env)).stdout.trim();
    await spawnWorker({ ...request, issue: "MONO-996", worktree: second, branch: "other", base: regularHead,
      writable_roots: siblings, workerWritableRoots: regularExpected });
    const regular = json(path.join(state, "workers.json"))["MONO-996"];
    for (const actual of [regular.writable_roots, regular.workerWritableRoots, regular.capsule.writable_roots, argsRoots(starts().at(-1).args)]) assert.deepEqual(actual, regularExpected);
    if (siblings.length) {
      await new Promise(resolve => setTimeout(resolve, 100));
      await resumeWorker({ root: state, issue: "MONO-996", resumeFile: dispatchFile });
      assert.deepEqual(argsRoots(starts().at(-1).args), regularExpected);
    }

    const guarded = [
      [path.join(root, "evidence/git"), /evidenceRoot must be outside/],
      [path.join(skills, "git"), /installed skillsRoot must be outside/],
      [path.join(state, "git"), /only reports may be worker-writable/],
    ];
    for (const [index, [gitDir, reason]] of guarded.entries()) {
      const guardedTree = path.join(root, `guarded-${index}`); fs.mkdirSync(guardedTree);
      fs.mkdirSync(path.dirname(gitDir), { recursive: true });
      pass(run("git", ["init", "-b", "guarded", "--separate-git-dir", gitDir], guardedTree, env));
      pass(run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "guarded"], guardedTree, env));
      const guardedHead = pass(run("git", ["rev-parse", "HEAD"], guardedTree, env)).stdout.trim();
      const count = starts().length;
      const grantPin = [guardedTree, mailbox, gitDir];
      await assert.rejects(spawnWorker({ ...request, issue: `MONO-${990-index}`, worktree: guardedTree, branch: "guarded", base: guardedHead, workerWritableRoots: grantPin }), reason);
      const registry = json(path.join(state, "workers.json"));
      const saved = registry[request.issue];
      registry[request.issue] = { ...entry, pid: null, worktree: guardedTree, writable_roots: [], workerWritableRoots: grantPin };
      write(path.join(state, "workers.json"), registry);
      await assert.rejects(resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile }), reason);
      assert.equal(starts().length, count, "guarded derived directories must refuse before codex starts");
      // The next spawn checks every registered grant, including this one.
      registry[request.issue] = saved;
      write(path.join(state, "workers.json"), registry);
    }
    const registry = json(path.join(state, "workers.json"));
    registry[request.issue] = { ...entry, pid: null, writable_roots: [] };
    write(path.join(state, "workers.json"), registry);
    const realGit = pass(run("which", ["git"], root, env)).stdout.trim();
    write(path.join(bin, "git"), `#!/usr/bin/env node
const cp=require('node:child_process'),a=process.argv.slice(2);
if(a[0]==='rev-parse'&&a.includes('--absolute-git-dir')){console.log('relative/git');process.exit(0);}
const r=cp.spawnSync(${JSON.stringify(realGit)},a,{stdio:'inherit'});process.exit(r.status??1);
`); fs.chmodSync(path.join(bin, "git"), 0o700);
    const count = starts().length;
    await assert.rejects(spawnWorker({ ...request, issue: "MONO-980" }), /Git directory must be absolute/);
    await assert.rejects(resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile }), /Git directory must be absolute/);
    fs.unlinkSync(path.join(bin, "git"));
    const empty = path.join(root, "not-a-repo"); fs.mkdirSync(empty);
    write(path.join(empty, ".git"), "gitdir: missing\n");
    registry[request.issue].worktree = empty; write(path.join(state, "workers.json"), registry);
    await assert.rejects(resumeWorker({ root: state, issue: request.issue, resumeFile: dispatchFile }), /Cannot read worktree Git/);
    assert.equal(starts().length, count);
    delete registry[request.issue]; // Retirement leaves the attempt count and removes the active entry.
    write(path.join(state, "workers.json"), registry);
    await spawnWorker({ ...request, worktree: alias });
    const fresh = json(path.join(state, "workers.json"))[request.issue];
    assert.equal(fresh.attempt, 2);
    assert.equal(fresh.toolAdditions, undefined);
    assert.ok(!fresh.mcpServers.includes(oneOff.name));

  } finally {
    try {
      const current = json(path.join(state, "workers.json"))[request.issue];
      if (current?.pid) process.kill(current.pid, "SIGKILL");
    } catch {}
    for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
    Object.assign(process.env, oldEnv);
    catalog.unregister();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("wave cost independently selects delivery, legacy and ledger metrics", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-cost-sources-"));
  const issue = "MONO-995", reportDir = path.join(root, "reports");
  const dispatch = "- 2026-09-15T10:00:00Z MONO-995 DISPATCHED\n";
  const green = "2026-09-15T10:10:00Z", merge = "2026-09-15T10:20:00Z";
  const deliverFile = path.join(reportDir, `${issue}-mono-deliver.json`), shipFile = path.join(reportDir, `${issue}-mono-ship.json`);
  const marker = "- 2026-09-15T10:30:00Z MONO-995 SHIP GREEN\n- 2026-09-15T10:40:00Z MONO-995 MERGED\n";
  const measure = ({ deliver, ship, ledger = dispatch }) => {
    fs.rmSync(reportDir, { recursive: true, force: true }); fs.mkdirSync(reportDir);
    if (deliver) write(deliverFile, { issue, stage: "mono-deliver", ...deliver });
    if (ship) write(shipFile, { issue, stage: "mono-ship", ...ship });
    write(path.join(root, "ledger.md"), ledger);
    const output = pass(run(process.execPath, [path.join(checkout, "scripts/wave-cost.mjs"), issue, "--root", root], checkout, process.env)).stdout;
    const [data, line] = output.split("\nЦена волны");
    return { data: JSON.parse(data), line };
  };
  try {
    write(path.join(root, "logs", `${issue}-mono-deliver-a1.jsonl`), JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }) + "\n");
    fs.mkdirSync(reportDir);
    let result = measure({ deliver: { green_at: green, review_rounds: 0 } });
    assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
    assert.equal(result.data.intervals.sources.green_pr, deliverFile);
    assert.equal(result.data.review_rounds, 0);
    assert.equal(result.data.review_rounds_source, deliverFile);
    assert.match(result.line, /круги ревью 0/);
    assert.match(result.line, /до слияния н\/д \([^)]+\)/);
    for (const field of ["merged_at", "merge_at"]) {
      result = measure({ deliver: { green_at: green, [field]: merge } });
      assert.equal(result.data.intervals.dispatch_to_merge.seconds, 1200);
      assert.equal(result.data.intervals.sources.merge, deliverFile);
    }
    result = measure({ deliver: { green_at: green, completed_at: merge }, ledger: dispatch + marker });
    assert.equal(result.data.intervals.dispatch_to_merge.seconds, 2400);
    assert.match(result.data.intervals.sources.merge, /^ledger.md:/);
    result = measure({ deliver: { completed_at: green } });
    assert.match(result.line, /до зелёного PR н\/д \([^)]+\), до слияния н\/д \([^)]+\)/);
    result = measure({ deliver: { green_at: green, merged_at: merge }, ledger: "" });
    assert.match(result.line, /до зелёного PR н\/д \([^)]+\), до слияния н\/д \([^)]+\)/);
    for (const topLevel of [{}, { green_at: "bad", merged_at: "bad", merge_at: "bad" }]) {
      const deliver = { ...topLevel, capsule: { green_at: "2026-09-15T10:01:00Z", merged_at: "2026-09-15T10:02:00Z" }, tests: { merge_at: "2026-09-15T10:03:00Z" } };
      result = measure({ deliver, ship: { green_at: green, merged_at: merge } });
      assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
      assert.equal(result.data.intervals.dispatch_to_merge.seconds, 1200);
      assert.equal(result.data.intervals.sources.green_pr, shipFile);
      assert.equal(result.data.intervals.sources.merge, shipFile);
      result = measure({ deliver, ledger: dispatch + marker });
      assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 1800);
      assert.equal(result.data.intervals.dispatch_to_merge.seconds, 2400);
      result = measure({ deliver });
      assert.match(result.line, /до зелёного PR н\/д \([^)]+\), до слияния н\/д \([^)]+\)/);
    }
    result = measure({ ship: { legacy: { green_at: green, merge_at: merge } } });
    assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
    assert.equal(result.data.intervals.dispatch_to_merge.seconds, 1200);
    const legacyForms = [
      { review_rounds: 2 }, { review_rounds: { novel_resolver_rounds: 2 } },
      { notes: "review rounds: 2" }, { tests: { result: "novel_resolver_rounds=2" } },
    ];
    for (const timestamp of ["green_at", "completed_at", "reported_at"]) {
      for (const rounds of legacyForms) {
        result = measure({ ship: { [timestamp]: green, merge_at: merge, ...rounds } });
        assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
        assert.equal(result.data.intervals.dispatch_to_merge.seconds, 1200);
        assert.equal(result.data.review_rounds, 2);
        assert.equal(result.data.review_rounds_source, shipFile);
        assert.equal(result.data.intervals.sources.green_pr, shipFile);
      }
    }
    result = measure({ deliver: { green_at: green, merged_at: merge, review_rounds: 0 }, ship: { green_at: merge, merged_at: "2026-09-15T10:25:00Z", review_rounds: 3 }, ledger: dispatch + marker });
    assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
    assert.equal(result.data.intervals.dispatch_to_merge.seconds, 1200);
    assert.equal(result.data.review_rounds, 0);
    for (const invalid of [undefined, "bad date", 123, null]) {
      result = measure({ deliver: { green_at: invalid, merged_at: merge }, ship: { green_at: green, review_rounds: 2 } });
      assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
      assert.equal(result.data.intervals.sources.green_pr, shipFile);
      assert.equal(result.data.intervals.dispatch_to_merge.seconds, 1200);
      assert.equal(result.data.intervals.sources.merge, deliverFile);
      assert.equal(result.data.review_rounds, 2);
    }
    for (const invalid of [-1, 1.5, "3", { novel_resolver_rounds: 9 }, null]) {
      result = measure({ deliver: { review_rounds: invalid }, ship: { notes: "review rounds: 2" } });
      assert.equal(result.data.review_rounds, 2);
      assert.equal(result.data.review_rounds_source, shipFile);
    }
    result = measure({ deliver: { green_at: "bad", merged_at: "bad", review_rounds: -1 }, ship: { green_at: "bad", merged_at: "bad" }, ledger: dispatch + marker });
    assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 1800);
    assert.equal(result.data.intervals.dispatch_to_merge.seconds, 2400);
    assert.match(result.line, /круги ревью н\/д \([^)]+\)/);
    result = measure({ ship: { reported_at: merge, completed_at: merge, green_at: green } });
    assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
    result = measure({ ship: { green_at: "bad", completed_at: green, merged_at: "bad", merge_at: merge, review_rounds: -1, notes: "review rounds: 2" } });
    assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
    assert.equal(result.data.intervals.dispatch_to_merge.seconds, 1200);
    assert.equal(result.data.review_rounds, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('wave cost ignores newer retired registry reports', () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mono-review-cost-')),issue='MONO-995';
  try {
    write(path.join(root,'logs',`${issue}-mono-deliver-a1.jsonl`),JSON.stringify({type:'turn.completed',usage:{input_tokens:1,cached_input_tokens:0,output_tokens:1}})+'\n');
    write(path.join(root,'consumed',`${issue}-mono-deliver.json`),{issue,stage:'mono-deliver',review_rounds:2});
    write(path.join(root,'reports',`${issue}-registry-retired.json`),{issue,stage:'mono-deliver',retired_at:'2026-09-15T15:34:24Z',review_rounds:999});
    const result=run(process.execPath,[path.join(checkout,'scripts/wave-cost.mjs'),issue,'--root',root,'--evidence-root',path.join(root,'evidence')],checkout,process.env);
    pass(result);const output=JSON.parse(result.stdout.split('\nЦена волны')[0]);
    assert.equal(output.review_rounds,2);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('phase reports keep free-form capsule decisions and refuse the removed decision-entry fields',async()=>{
  const {validatePhase}=await import('./delivery-state.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mono-phase-report-'));
  const report={issue:'MONO-999',stage:'mono-deliver',attempt:1,packVersion:'test',sourceCommit:'a'.repeat(40),surfaceRevision:4,phase:'code',sequence:1,kind:'phase',head:'b'.repeat(40),linear_mutations_pending:[],capsule:{phase:'code',head:'b'.repeat(40),decisions:[],open_queue:[],writable_roots:[path.join(root,'reports')]}};
  try {
    assert.equal(validatePhase(report),report);
    const started={...report,capsule:{...report.capsule,decisions:['Start: approved package, attempt 1']},review_dispositions:[],behaviour_matrices:[]};
    assert.equal(validatePhase(started),started);
    for(const fields of [{review_dispositions:[{type:'decision',id:'d1'}]},{review_dispositions:{}},{behaviour_matrices:[{type:'matrix',id:'m1'}]},{checkpoint:{confirmedDefects:'one'}},{progress_claim:{progress:'none',evidence:'e',eventIds:['1']}}])
      assert.throws(()=>validatePhase({...report,...fields}),/decision entries no longer exist/);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('worker provider overrides preserve product credentials and replace only Codex routing', async () => {
  const { workerEnvironment } = await import('./orchestrator/launch.mjs');
  const source = Object.fromEntries(['GITHUB_TOKEN', 'PRODUCT_API_KEY', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'MODEL_CREDENTIAL'].map(name => [name, crypto.randomBytes(24).toString('hex')]));
  source.OPENAI_BASE_URL = 'https://old.example.invalid/v1';
  const route = { engine: 'codex', provider: { id: 'example', endpoint: 'https://route.example.invalid/v1' }, credentialEnv: 'MODEL_CREDENTIAL' };
  const env = workerEnvironment(route, source);
  assert.equal(env.GITHUB_TOKEN, source.GITHUB_TOKEN);
  assert.equal(env.PRODUCT_API_KEY, source.PRODUCT_API_KEY);
  assert.equal(env.OPENAI_API_KEY, source.MODEL_CREDENTIAL);
  assert.equal(env.OPENAI_BASE_URL, route.provider.endpoint);
  assert.equal(env.CODEX_API_KEY, undefined);
  assert.deepEqual(workerEnvironment({ engine: 'codex', provider: { id: 'openai', endpoint: null }, credentialEnv: null }, source), source);
  assert.deepEqual(workerEnvironment(undefined, source), source);
});

test('launch pins resolve BASE config and refuse unsupported transport before launch', async () => {
  const { resolveWorkerPins } = await import('./orchestrator/launch.mjs');
  const { requiredPairings, resolveModelRoutes } = await import('./runtime.mjs');
  const { verifyModelPins } = await import('./gate.mjs');
  assert.equal(typeof resolveWorkerPins, 'function');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-base-models-'));
  const env = {...process.env,GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid'};
  try {
    pass(run('git',['init','-b','main'],root,env));
    const config={orchestration:{transport:'codex-cli'},models:{roles:{'worker-default':{engine:'codex',model:'example-worker',effort:'medium'}}}};
    config.models.pairingAccepted=[...requiredPairings(config),...requiredPairings(config,{reviewerRole:'code-review'})].map(pair=>({...pair,linearDecision:'https://linear.app/example/issue/TEST-1#comment',by:'owner',date:'2026-09-16'}));
    write(path.join(root,'.agents/mono-workflow.config.json'),config);
    pass(run('git',['add','.'],root,env));pass(run('git',['commit','-m','base config'],root,env));
    const base=pass(run('git',['rev-parse','HEAD'],root,env)).stdout.trim();
    const request={worktree:root,base,role:'worker-default',transport:'codex-cli'};
    const pins=resolveWorkerPins(request);
    assert.equal(pins.roles['worker-default'].model,'example-worker');assert.equal(pins.roles['worker-default'].effort,'medium');
    assert.deepEqual(Object.keys(pins.roles).sort(),['code-review','code-review-checker','worker-default']);
    // A dispatch prepared before the review roles were pinned still launches with its legacy reviewer pin.
    const legacy=resolveModelRoutes(root,base,'worker-default',{legacyReviewer:true});
    assert.deepEqual(Object.keys(legacy.roles).sort(),['autoreview','worker-default']);
    assert.deepEqual(resolveWorkerPins({...request,modelRoutes:legacy}),legacy);
    assert.throws(()=>resolveWorkerPins({...request,modelRoutes:{...legacy,configDigest:'changed'}}),/fingerprint mismatch/);
    for(const transport of ['kimi','fallback','claude-code-desktop']) assert.throws(()=>resolveWorkerPins({...request,transport}),/transport/);
    assert.throws(()=>resolveWorkerPins({...request,role:'worker-claude'}),/role|transport/);
    write(path.join(root,'.agents/mono-workflow.config.json'),{models:{roles:{autoreview:{engine:'invalid'}}}});
    pass(run('git',['add','.'],root,env));pass(run('git',['commit','-m','diff changes config'],root,env));
    assert.deepEqual(resolveWorkerPins(request),pins);
    for (const modelRoutes of [pins,legacy]) assert.doesNotThrow(()=>verifyModelPins({worktree:root,modelRoutes,risk:'risky',critical:null},base));
    assert.throws(()=>verifyModelPins({worktree:root,modelRoutes:{...pins,configDigest:'changed'},risk:'risky',critical:null},base),/fingerprint/);
    assert.throws(()=>verifyModelPins({worktree:root,modelRoutes:pins,risk:'deep',critical:'signal'},base),/unresolved final risk route/);
    assert.throws(()=>verifyModelPins({worktree:root,modelRoutes:pins,risk:'riskyCritical',critical:null},base),/unresolved final risk route/);
    const voice = resolveModelRoutes(root, base, 'second-voice');
    assert.equal(voice.roles['second-voice'].engine, 'codex');
    assert.doesNotThrow(() => verifyModelPins({ worktree: root, modelRoutes: voice, risk: 'risky', critical: null }, base));
    const codexVoice = resolveModelRoutes(root, base, 'second-voice', { host: 'codex' });
    assert.equal(codexVoice.roles['second-voice'].engine, 'claude');
    assert.doesNotThrow(() => verifyModelPins({ worktree: root, modelRoutes: codexVoice, risk: 'risky', critical: null }, base));
    for (const transport of ['fallback', 'claude-code-desktop']) {
      write(path.join(root,'.agents/mono-workflow.config.json'),{...config,orchestration:{transport}});
      pass(run('git',['add','.'],root,env));pass(run('git',['commit','-m',`base transport ${transport}`],root,env));
      const transportBase=pass(run('git',['rev-parse','HEAD'],root,env)).stdout.trim();
      assert.throws(()=>resolveWorkerPins({...request,base:transportBase}),/transport/,`request codex-cli must not override BASE ${transport}`);
      assert.throws(()=>resolveWorkerPins({...request,base:transportBase,transport}),/transport/);
      assert.throws(()=>resolveWorkerPins({...request,base:transportBase,transport:undefined}),/transport/);
    }
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('MONO-601: verifyModelPins handles first-host exception before checking second host for second-voice', async t => {
  const { digest, resolveModelRoutes, resolveRole } = await import('./runtime.mjs');
  const { verifyModelPins } = await import('./gate.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-host-err-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = (...args) => pass(run('git', args, root, env)).stdout.trim();
  git('init', '-b', 'main');
  const commitConfig = config => {
    write(path.join(root, '.agents/mono-workflow.config.json'), config);
    git('add', '.');
    git('commit', '--allow-empty', '-m', 'host error fixture');
    return git('rev-parse', 'HEAD');
  };

  // 1. First host (claude-code) throws while second host (codex) matches the pinned second-voice route.
  const anthropic = { id: 'anthropic', endpoint: null, credentialEnv: null };
  const openai = { id: 'openai', endpoint: null, credentialEnv: null };
  const codexOnlyConfig = { models: { roles: { 'second-voice': { provider: anthropic } } } };
  const codexOnlyBase = commitConfig(codexOnlyConfig);
  const codexVoice = resolveModelRoutes(root, codexOnlyBase, 'second-voice', { host: 'codex' });
  assert.doesNotThrow(() => verifyModelPins({ worktree: root, modelRoutes: codexVoice, risk: 'risky', critical: null }, codexOnlyBase));

  // 2. First host throws and second host mismatches: first host name and reason stay visible.
  const tamperedCodex = { ...codexVoice, roles: { ...codexVoice.roles, 'second-voice': { ...codexVoice.roles['second-voice'], effort: 'low' } } };
  assert.throws(() => verifyModelPins({ worktree: root, modelRoutes: tamperedCodex, risk: 'risky', critical: null }, codexOnlyBase),
    error => /claude-code/.test(error.message) && /external provider requires credentialEnv/.test(error.message) && /fingerprint mismatch/.test(error.message));

  // 3. First host throws error A (idea-helper on claude-code) and second host throws error B (scout on codex):
  //    second host must not mask the first host's name and reason.
  const bothFailConfig = { models: { roles: { 'idea-helper': { provider: openai }, scout: { provider: anthropic } } } };
  const bothFailBase = commitConfig(bothFailConfig);
  const placeholder = resolveRole('second-voice', {});
  const reviewPlaceholder = { 'code-review': resolveRole('code-review', {}), 'code-review-checker': resolveRole('code-review-checker', {}) };
  const bothFailPins = { base: bothFailBase, configDigest: digest(bothFailConfig), choices: true,
    roles: { 'second-voice': placeholder, ...reviewPlaceholder } };
  assert.throws(() => verifyModelPins({ worktree: root, modelRoutes: bothFailPins, risk: 'risky', critical: null }, bothFailBase),
    error => /claude-code/.test(error.message) && /idea-helper/.test(error.message) &&
      /codex/.test(error.message) && /scout/.test(error.message));

  // 4. First host mismatches without error while second host throws: second host name and reason stay visible.
  const secondOnlyFailConfig = { models: { roles: { scout: { provider: anthropic } } } };
  const secondOnlyFailBase = commitConfig(secondOnlyFailConfig);
  const secondOnlyFailPins = { base: secondOnlyFailBase, configDigest: digest(secondOnlyFailConfig), choices: true,
    roles: { 'second-voice': { ...placeholder, effort: 'low' }, ...reviewPlaceholder } };
  assert.throws(() => verifyModelPins({ worktree: root, modelRoutes: secondOnlyFailPins, risk: 'risky', critical: null }, secondOnlyFailBase),
    error => /codex/.test(error.message) && /scout/.test(error.message));

  // 5. Both hosts mismatch with no exceptions: original mismatch error stays intact.
  const cleanBase = commitConfig({});
  const cleanPins = resolveModelRoutes(root, cleanBase, 'second-voice');
  const badCleanPins = { ...cleanPins, roles: { ...cleanPins.roles, 'second-voice': { ...cleanPins.roles['second-voice'], effort: 'low' } } };
  assert.throws(() => verifyModelPins({ worktree: root, modelRoutes: badCleanPins, risk: 'risky', critical: null }, cleanBase),
    /^Error: model route fingerprint mismatch: second-voice$|model route fingerprint mismatch: second-voice$/);
});

test('MONO-646: new launches refuse conflicting routes and preexisting pins still resolve', async t => {
  const { resolveWorkerPins, spawnWorker } = await import('./orchestrator/launch.mjs');
  const { resolveModelRoutes, resolveRole } = await import('./runtime.mjs');
  const { packDefaults } = await import('./settings.mjs');
  const { verifyModelPins } = await import('./gate.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-worker-conflict-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = (...args) => pass(run('git', args, root, env)).stdout.trim();
  git('init', '-b', 'main');
  const configure = (config, choices = {}) => {
    write(path.join(root, '.agents/mono-workflow.config.json'), config);
    write(path.join(root, '.agents/mono-workflow.choices.json'), choices);
    git('add', '.');
    git('commit', '--allow-empty', '-m', 'worker settings fixture');
    return { root, worktree: root, base: git('rev-parse', 'HEAD'), issue: 'MONO-646', risk: 'risky', critical: null };
  };
  const model = packDefaults().models.roles['worker-default'].gpt.model;
  const conflict = {
    orchestration: { transport: 'claude-cli' },
    models: { roles: { 'worker-default': { engine: 'codex', model, effort: 'xhigh' } } },
  };
  const previous = configure(conflict);
  const oldRoutes = resolveModelRoutes(root, previous.base, 'worker-claude');
  const oldPins = {
    base: oldRoutes.base, configDigest: oldRoutes.configDigest, choices: true, workerTransport: 'claude-cli', roles: oldRoutes.roles,
  };
  const pinned = { ...previous, role: 'worker-claude', modelRoutes: oldPins };
  assert.equal(JSON.stringify(resolveWorkerPins(pinned)), JSON.stringify(oldPins));
  assert.doesNotThrow(() => verifyModelPins(pinned, previous.base));
  const refusal = error => [`worker-default (${model})`, 'claude-cli', 'исправь настройки исполнителя']
    .every(detail => error.message.includes(detail));
  assert.throws(() => resolveWorkerPins(previous), refusal);
  await assert.rejects(() => spawnWorker(pinned), refusal);

  const fixed = configure({ ...conflict, orchestration: { transport: 'codex-cli' } });
  assert.equal(resolveWorkerPins(fixed).roles['worker-default'].effort, 'xhigh');
  assert.equal(JSON.stringify(resolveWorkerPins(pinned)), JSON.stringify(oldPins));
  assert.doesNotThrow(() => verifyModelPins(pinned, fixed.base));

  const inherited = configure({ orchestration: { transport: 'codex-cli' }, models: { roles: {
    'worker-default': { engine: 'claude' },
    'worker-claude': { model: 'sonnet' },
  } } });
  assert.throws(() => resolveWorkerPins(inherited), /worker-default \(sonnet\).*codex-cli.*исправь настройки исполнителя/);

  const { orchestration } = conflict;
  const defaultClaude = resolveWorkerPins(configure({ orchestration }));
  const defaults = resolveRole('worker-claude');
  assert.equal(defaultClaude.roles['worker-claude'].model, defaults.model);
  assert.equal(defaultClaude.roles['worker-claude'].effort, defaults.effort);

  const effortOnly = { orchestration, models: { roles: {
    'worker-default': { effort: 'low' },
    'worker-complex': { effort: 'medium' },
    'worker-claude': { model: 'sonnet', effort: 'xhigh' },
  } } };
  const ordinary = configure(effortOnly);
  const complex = { ...ordinary, role: 'worker-complex' };
  const ordinaryPins = resolveWorkerPins(ordinary);
  const complexPins = resolveWorkerPins(complex);
  assert.equal(ordinaryPins.workerTransport, 'claude-cli');
  assert.equal(ordinaryPins.roles['worker-claude'].model, 'sonnet');
  assert.equal(ordinaryPins.roles['worker-claude'].effort, 'low');
  assert.equal(complexPins.roles['worker-complex'].effort, 'medium');
  assert.doesNotThrow(() => verifyModelPins({ ...ordinary, modelRoutes: ordinaryPins }, ordinary.base));
  assert.doesNotThrow(() => verifyModelPins({ ...complex, modelRoutes: complexPins }, complex.base));
  const priorEffortPins = { ...ordinaryPins, roles: {
    ...ordinaryPins.roles, 'worker-claude': resolveRole('worker-claude', effortOnly, { configDigest: ordinaryPins.configDigest }),
  } };
  const priorEffort = { ...ordinary, role: 'worker-claude', modelRoutes: priorEffortPins };
  assert.equal(JSON.stringify(resolveWorkerPins(priorEffort)), JSON.stringify(priorEffortPins));
  assert.doesNotThrow(() => verifyModelPins(priorEffort, ordinary.base));
  assert.throws(() => verifyModelPins({ ...ordinary, modelRoutes: { ...priorEffortPins, roles: {
    ...priorEffortPins.roles, 'worker-claude': { ...priorEffortPins.roles['worker-claude'], effort: 'high' },
  } } }, ordinary.base), /fingerprint mismatch/);

  const byFamily = configure({}, { models: { roles: { 'worker-complex': { model: 'claude-latest', effort: 'low' } } } });
  const byFamilyPins = resolveWorkerPins({ ...byFamily, role: 'worker-complex' });
  assert.equal(byFamilyPins.workerTransport, 'claude-cli');
  assert.equal(byFamilyPins.roles['worker-complex'].effort, 'low');
});

test('installed collector accepts an all-Claude review from immutable BASE pins (AE2)', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mono-engines-'));
  const skills=path.join(root,'skills'),repo=path.join(root,'repo'),state=path.join(root,'state'),bin=path.join(root,'bin');
  const env={...process.env,HOME:path.join(root,'home'),MONO_WORKFLOW_STATE_ROOT:path.join(root,'state-root'),
    PATH:bin+path.delimiter+process.env.PATH,GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid'};
  fs.mkdirSync(env.HOME,{recursive:true});
  recordProductCatalog(root,{home:env.HOME,env:{}});
  try {
    copyPluginFixture(skills);
    const runtime=path.join(skills,'scripts');
    const {requiredPairings,resolveModelRoutes}=await import(pathToFileURL(path.join(runtime,'runtime.mjs')));
    const oldFile = '.agents/mono-workflow.config.json';
    const harmless = reviewFinding(oldFile, {weight:'P1',origin:'preexisting'});
    installReviewClis(bin,{packRoot:skills, loggedOut:'codex', findings:[harmless]});
    setReview(bin,{verdict:{...json(path.join(bin,'review.json')).verdict, origin:'pre-existing'}});
    fs.mkdirSync(repo);fs.mkdirSync(state);pass(run('git',['init','-b','fixture'],repo,env));
    const commit=(message,config)=>{
      if(config)write(path.join(repo,'.agents/mono-workflow.config.json'),config);
      pass(run('git',['add','.'],repo,env));pass(run('git',['commit','--allow-empty','-m',message],repo,env));
      return pass(run('git',['rev-parse','HEAD'],repo,env)).stdout.trim();
    };
    const ancestor=commit('ancestor without models');
    // The pinned base puts the checker in the reviewer's family.
    const config={models:{roles:{
      'code-review':{engine:'claude',model:'sonnet'},
      'code-review-checker':{engine:'claude',model:'sonnet'},
      'second-voice':{model:'claude-latest'},
    }}};
    config.models.pairingAccepted=requiredPairings(config,{packRoot:skills,reviewerRole:'code-review'}).map(pair=>({...pair,linearDecision:'https://linear.app/example/issue/TEST-1#decision',by:'owner',date:'2026-11-10'}));
    const base=commit('base with one family',config),head=commit('head config differs',{});
    const request=(baseRef,n)=>({product:'fixture',workerVerification:{ head:head, exitCode:0 }, collectionId:`preflight-collect:${head}:${n}`,root:state,worktree:repo,head,skillsRoot:skills,risk:'risky',critical:null,baseRef,evidenceRoot:path.join(root,'evidence'),
      workerWritableRoots:[repo,path.join(state,"reports")],collect:true,modelRoutes:resolveModelRoutes(repo,baseRef,'worker-default'),verification:{command:process.execPath,args:['-e','process.exit(0)']}});
    const file=path.join(root,'request.json'),call=installedAdmissionFixture(runtime,file,repo,env);
    const pinned = request(base,1);
    assert.equal(pinned.modelRoutes.roles['code-review'].model,'sonnet');
    assert.equal(pinned.modelRoutes.roles['code-review-checker'].engine,'claude');
    write(file,pinned);
    assert.match(pass(call()).stdout,/pass: review clean(?:-with-successors)? \(round 1 of 2\)/);
    assert.deepEqual(reviewCalls(bin),['reviewer','checker'],'both roles completed with Codex logged out');
    assert.equal(request(ancestor,2).modelRoutes.roles['code-review'].engine,'claude');
    assert.equal(request(ancestor,2).modelRoutes.roles['code-review-checker'].engine,'codex');
    const receipt = JSON.parse(fs.readFileSync(path.join(root,'evidence',head+'.json'),'utf8')).receipt;
    assert.equal(receipt.review.record.reviewPair,'одна семья');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('wait-mode consumption verifies the live writer incarnation and outstanding command', async () => {
  const { consumeAck } = await import('./orchestrator/consume-gate-ack.mjs');
  const { digest } = await import('./runtime.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-live-wait-'));
  const issue = 'MONO-993', log = path.join(root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
  // Process inspection is denied inside the worker sandbox; model the outside
  // orchestrator's ps boundary without making a provider/process-inspection call.
  const procStart = 'Mon Jan  1 00:00:00 2024', oldPath = process.env.PATH;
  const bin = path.join(root, 'bin');
  write(path.join(bin, 'ps'), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(procStart)});\n`);
  fs.chmodSync(path.join(bin, 'ps'), 0o700); process.env.PATH = bin + path.delimiter + oldPath;
  const ack = { issue, phase: 'gate', status: 'gates-passed', gates: [{ gate: 'identity', status: 'pass', evidence: 'fixture' }] };
  const entry = { issue, stage: 'mono-deliver', attempt: 1, handshake: 'wait', pid: process.pid, procStart, thread_id: 'fixture-thread', log,
    worktree: path.join(root, 'repo'), gates: ['identity'], lifecycle_moves: [{ entity: 'issue', key: issue, from: 'Backlog', to: 'In Progress' }] };
  const started = { type: 'item.started', item: { id: 'item_18', type: 'command_execution', command: `/bin/zsh -lc 'node /fixture/skills/scripts/delivery-state.mjs wait-ack --root /fixture/state --issue ${issue} --attempt 1 --ack /fixture/ack.json --moves /fixture/moves.json'`, aggregated_output: '', exit_code: null, status: 'in_progress' } };
  const events = [{ type: 'thread.started', thread_id: entry.thread_id }, started, { type: 'item.completed', item: { id: 'item_19', type: 'agent_message', text: 'Waiting for gate-ack consumption.' } }];
  const setLog = list => write(log, list.map(e => JSON.stringify(e)).join('\n') + '\n');
  const request = { root, issue, attempt: 1, outcome: 'applied', readback: [{ moveDigest: digest(entry.lifecycle_moves[0]), evidence: { state: 'In Progress' } }] };
  try {
    setLog(events); write(path.join(root, 'reports', `${issue}-gate-ack-a1.json`), ack);
    for (const change of [{ pid: 2147483647 }, { procStart: procStart + ' foreign' }, { thread_id: 'other' }]) {
      write(path.join(root, 'workers.json'), { [issue]: { ...entry, ...change } });
      await assert.rejects(consumeAck(request), /waiting writer not verified/);
    }
    write(path.join(root, 'workers.json'), { [issue]: entry });
    for (const list of [events.slice(0, 1), [...events, { type: 'item.completed', item: { ...started.item, status: 'completed', exit_code: 0 } }],
      [started, events[0]], [...events, { type: 'thread.started', thread_id: 'other' }],
      [events[0], { ...started, item: { ...started.item, command: started.item.command.replace('--attempt 1', '--attempt 2') } }]]) {
      setLog(list); await assert.rejects(consumeAck(request), /waiting writer not verified/);
    }
    setLog(events);
    await consumeAck(request);
    const registered = json(path.join(root, 'workers.json'))[issue];
    assert.equal(registered.last_wait.pid, entry.pid);
    assert.equal(registered.last_wait.procStart, procStart);
    assert.equal(registered.last_wait.thread_id, entry.thread_id);
    assert.equal(registered.last_wait.gateAckDigest, digest(ack));
    assert.ok(Number.isFinite(Date.parse(registered.last_wait.consumedAt)));
    const consumedAt = registered.last_wait.consumedAt;
    // Recover the earlier crash window too: registry persisted, private record absent.
    fs.unlinkSync(path.join(root, 'consumed', `${issue}-gate-ack-a1.json`));
    fs.renameSync(path.join(root, 'reports', `${issue}-gate-ack-a1.applied.json`), path.join(root, 'reports', `${issue}-gate-ack-a1.json`));
    write(path.join(root, 'workers.json'), { [issue]: { ...registered, gates: entry.gates } });
    await consumeAck(request);
    assert.equal(json(path.join(root, 'workers.json'))[issue].last_wait.consumedAt, consumedAt);
    // Recover after private-record publication with no live writer: prior identical intent wins.
    write(path.join(root, 'workers.json'), { [issue]: { ...registered, pid: 2147483647, gates: entry.gates } });
    await consumeAck(request);
    assert.equal(json(path.join(root, 'workers.json'))[issue].last_wait.consumedAt, consumedAt);
    assert.equal(json(path.join(root, 'workers.json'))[issue].gates, undefined);
  } finally { process.env.PATH = oldPath; fs.rmSync(root, { recursive: true, force: true }); }
});

test('scratch short launch pins profile, handshake, pins digest, version and process start', async () => {
  const { spawnWorker } = await import('./orchestrator/launch.mjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-short-launch-')));
  const catalog = registerFixtureCatalog(root);
  const skills = path.join(root, 'skills'), state = path.join(root, 'state'), repo = path.join(root, 'repo'), bin = path.join(root, 'bin');
  const env = { ...process.env, };
  const oldPath = process.env.PATH; let pid;
  try {
    copyPluginFixture(skills);
    fs.mkdirSync(repo); pass(run('git', ['init', '-b', 'delivery'], repo, env));
    pass(run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'base'], repo, env));
    const base = pass(run('git', ['rev-parse', 'HEAD'], repo, env)).stdout.trim();
    const identity = packLayout(skills).identity();
    const dispatchFile = path.join(root, 'dispatch.md'), pinsFile = path.join(root, 'pins.json');
    const idea = ideaAttemptFixture(path.join(root, 'snapshot'), 'MONO-993');
    write(dispatchFile, 'fixture'); write(pinsFile, { profile: 'short', handshake: 'wait', idea });
    const pins = { file: pinsFile, digest: crypto.createHash('sha256').update(fs.readFileSync(pinsFile)).digest('hex') };
    write(path.join(state, 'control.json'), { state: 'active', halt: false }); write(path.join(state, 'workers.json'), {});
    fs.mkdirSync(path.join(state, 'reports'));
    write(path.join(bin, 'codex'), '#!/usr/bin/env node\nconsole.log(JSON.stringify({type:"thread.started",thread_id:"short-fixture"}));setTimeout(()=>process.exit(0),10000);\n');
    write(path.join(bin, 'ps'), '#!/usr/bin/env node\nconsole.log("Mon Jan  1 00:00:00 2024");\n');
    for (const tool of ['codex', 'ps']) fs.chmodSync(path.join(bin, tool), 0o700);
    process.env.PATH = bin + path.delimiter + oldPath;
    writeWatcherFixture(state);
    const request = { root: state, issue: 'MONO-993', worktree: repo, branch: 'delivery', base, packRoot: skills, skillsRoot: skills, ...identity,
      role: 'worker-default', dispatchFile, evidenceRoot: path.join(root, 'evidence'), writable_roots: [],
      workerWritableRoots: [repo, path.join(repo, '.git'), path.join(state, 'reports')], lifecycle_moves: [],
      handshake: 'wait', profile: 'short', risk: 'standard', critical: null, afk: true, openDecisions: 0, pins };
    for (const change of [{ risk: 'deep' }, { risk: 'risky' }, { critical: 'release blocker' }, { critical: undefined }, { afk: false },
      { afk: undefined }, { openDecisions: 1 }, { openDecisions: undefined }, { handshake: 'unknown' }, { profile: 'unknown' },
      { pins: { ...pins, digest: '0'.repeat(64) } }]) {
      await assert.rejects(spawnWorker({ ...request, ...change }), /short|handshake|profile|pins/);
      assert.deepEqual(json(path.join(state, 'workers.json')), {}, 'refusal never registers an attempt');
    }
    ({ pid } = await spawnWorker(request));
    const entry = json(path.join(state, 'workers.json'))[request.issue];
    assert.equal(entry.profile, 'short'); assert.equal(entry.handshake, 'wait');
    assert.deepEqual(entry.pins, pins); assert.equal(entry.pinsVersion, undefined);
    assert.equal(entry.procStart, 'Mon Jan  1 00:00:00 2024');
  } finally { process.env.PATH = oldPath; if (pid) { try { process.kill(pid, 'SIGTERM'); } catch {} } catalog.unregister(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-623: Codex death before thread.started restarts the same attempt (MONO-684: starts and resumes attempt one)', async t => {
  const { spawnWorker, resumeWorker } = await import('./orchestrator/launch.mjs');
  const { attemptCapState } = await import('./orchestrator/command-state.mjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-early-codex-')));
  const state = path.join(root, 'state'), repo = path.join(root, 'repo'), bin = path.join(root, 'bin');
  const dispatchFile = path.join(root, 'dispatch.md'), resumeFile = path.join(root, 'resume.md');
  const capture = path.join(root, 'args.json'), marker = path.join(root, 'first-start');
  const issue = 'MONO-993', oldPath = process.env.PATH;
  let pid;
  t.after(() => {
    process.env.PATH = oldPath;
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  registerFixtureCatalog(root, { t });
  fs.mkdirSync(repo);
  pass(run('git', ['init', '-b', 'delivery'], repo, process.env));
  pass(run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'base'], repo, process.env));
  const base = pass(run('git', ['rev-parse', 'HEAD'], repo, process.env)).stdout.trim();
  write(dispatchFile, 'fixture original task and attempt');
  write(resumeFile, 'fixture continue after failure');
  write(path.join(state, 'control.json'), { state: 'active', halt: false });
  write(path.join(state, 'workers.json'), {});
  write(path.join(bin, 'codex'), `#!/usr/bin/env node
${ownerWatchdog()}
const fs = require('node:fs');
const tmpCapture = ${JSON.stringify(capture)} + '.' + process.pid + '.tmp';
fs.writeFileSync(tmpCapture, JSON.stringify(process.argv.slice(2)));
fs.renameSync(tmpCapture, ${JSON.stringify(capture)});
if (!fs.existsSync(${JSON.stringify(marker)})) {
  fs.writeFileSync(${JSON.stringify(marker)}, 'started');
  process.exit(1);
}
console.log(JSON.stringify({type:'thread.started',thread_id:'replacement-thread'}));
setTimeout(() => process.exit(0), 10000);
`);
  fs.chmodSync(path.join(bin, 'codex'), 0o700);
  process.env.PATH = bin + path.delimiter + oldPath;
  writeWatcherFixture(state);
  const request = { root: state, issue, worktree: repo, branch: 'delivery', base, packRoot: fixturePack(), skillsRoot: fixturePack(),
    ...packLayout(fixturePack()).identity(), role: 'worker-default', risk: 'risky', dispatchFile, evidenceRoot: path.join(root, 'evidence'), writable_roots: [],
    workerWritableRoots: [repo, path.join(repo, '.git'), path.join(state, 'reports')], lifecycle_moves: [] };
  await assert.rejects(spawnWorker(request), /exited before thread.started/);
  const registryFile = path.join(state, 'workers.json');
  const failed = json(registryFile)[issue];
  assert.equal(failed.thread_id, null);
  assert.match(json(capture).at(-1), /попытка 1 из 3, круг 1 из 2/u);
  assert.ok(json(capture).at(-1).includes(`начало ${failed.spawned_at}, прошло 0 мин`));
  const resumed = await resumeWorker({ root: state, issue, resumeFile });
  pid = resumed.pid;
  assert.equal(resumed.thread_id, 'replacement-thread');
  const current = json(registryFile)[issue];
  assert.equal(current.attempt, failed.attempt);
  assert.equal(current.log, failed.log);
  assert.deepEqual(current.modelRoutes, failed.modelRoutes);
  assert.deepEqual(current.workerWritableRoots, failed.workerWritableRoots);
  assert.equal(json(path.join(state, 'attempts.json'))[issue], 1);
  assert.equal(attemptCapState(state, issue).counted, 0);
  const args = json(capture);
  assert.ok(args.at(-1).includes(`начало ${failed.spawned_at}`));
  assert.match(args.at(-1), /прошло \d+ мин, попытка 1 из 3, круг 1 из 2/u);
  assert.deepEqual(args.slice(0, 2), ['exec', '--json']);
  assert.match(args.at(-1), /fixture original task and attempt[\s\S]*fixture continue after failure[\s\S]*найди уже сделанное/);

  // If thread.started made it to the log, recover that thread before launching another.
  process.kill(pid, 'SIGTERM');
  await new Promise(resolve => setTimeout(resolve, 100));
  pid = null;
  write(registryFile, { [issue]: { ...current, thread_id: null } });
  const recovered = await resumeWorker({ root: state, issue, resumeFile });
  pid = recovered.pid;
  assert.equal(recovered.thread_id, 'replacement-thread');
  for (let i = 0; i < 50 && json(capture)[1] !== 'resume'; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(json(capture).slice(0, 3), ['exec', 'resume', 'replacement-thread']);
  assert.equal(json(path.join(state, 'attempts.json'))[issue], 1);
});

function watcherProcessFixture(root) {
  const bin = path.join(root, 'bin');
  write(path.join(bin, 'ps'), '#!/usr/bin/env node\nconsole.log("fixture-start");\n');
  fs.chmodSync(path.join(bin, 'ps'), 0o700);
  return { ...process.env, PATH: bin + path.delimiter + process.env.PATH };
}

test('watcher wakes the orchestrator on a parked or green attempt and repeats while it stands', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-stop-watch-'));
  const env = watcherProcessFixture(root);
  const issue = 'MONO-994', log = path.join(root, 'logs', `${issue}-mono-deliver-a1.jsonl`), head = 'c'.repeat(40);
  const entry = { issue, stage: 'mono-deliver', transport: 'codex-cli', attempt: 1, packVersion: 'test', sourceCommit: 'a'.repeat(40), surfaceRevision: 4,
    pid: process.pid, procStart: 'fixture-start', thread_id: 'fixture-thread', worktree: path.join(root, 'repo'), log };
  const attemptPins = path.join(root, 'dispatch', `${issue}-a1`, 'pins.json');
  const phase = (name, sequence, extra) => write(path.join(root, 'reports', `${issue}-phase-${name}.json`), { ...entry, head, phase: name, sequence, kind: 'phase',
    publishedAt: new Date().toISOString(), capsule: { phase: name, head, decisions: [], writable_roots: [entry.worktree] }, ...extra });
  const watch = () => pass(run(process.execPath, ['scripts/watch-workers.mjs', '--root', root, '--once'], checkout, env)).stdout;
  try {
    write(attemptPins, { root, worktree: entry.worktree, packVersion: entry.packVersion, sourceCommit: entry.sourceCommit,
      surfaceRevision: entry.surfaceRevision, workerWritableRoots: [entry.worktree, path.join(root, 'reports')] });
    entry.pins = { file: attemptPins, digest: crypto.createHash('sha256').update(fs.readFileSync(attemptPins)).digest('hex') };
    write(log, JSON.stringify({ type: 'thread.started', thread_id: 'fixture-thread' }) + '\n');
    write(path.join(root, 'workers.json'), { [issue]: entry }); write(path.join(root, 'control.json'), { state: 'active' });
    phase('code', 1, { status: 'parked', reason: 'blocked', next: 'owner', phase_result: 'in-progress' });
    const parked = watch();
    assert.match(parked, new RegExp(`EVENT:phase ${issue}`), 'the existing phase event stays');
    assert.match(parked, new RegExp(`EVENT:parked ${issue} reason=blocked next=owner phase=code sequence=1 attempt=1 report=${issue}-phase-code.json`));
    assert.doesNotMatch(parked, /EVENT:green/);

    // Repeat: a live watcher reminds again after --repeat-sec while the state stands.
    const { spawn } = await import('node:child_process');
    const child = spawn(process.execPath, ['scripts/watch-workers.mjs', '--root', root, '--interval-sec', '1', '--repeat-sec', '1'], { cwd: checkout, env });
    let out = ''; child.stdout.on('data', chunk => { out += chunk; });
    try {
      for (let waited = 0; waited < 30000 && (out.match(/EVENT:parked/g) ?? []).length < 2; waited += 100) await new Promise(resolve => setTimeout(resolve, 100));
    } finally { child.kill('SIGTERM'); }
    assert.ok((out.match(new RegExp(`EVENT:parked ${issue}`, 'g')) ?? []).length >= 2, out);

    // A worker that runs again after the stop (log grows past the shutdown tail) is not reminded.
    const later = new Date(Date.now() + 200_000); fs.utimesSync(log, later, later);
    assert.doesNotMatch(watch(), /EVENT:parked/);
    const now = new Date(); fs.utimesSync(log, now, now);
    // A resume registers a launch time after the publication, even before the log grows.
    write(path.join(root, 'workers.json'), { [issue]: { ...entry, last_activity_at: new Date(Date.now() + 1000).toISOString() } });
    assert.doesNotMatch(watch(), /EVENT:parked/);
    write(path.join(root, 'workers.json'), { [issue]: entry });
    // A final stage report names its phase only in the capsule.
    const stageReport = path.join(root, 'reports', `${issue}-mono-deliver.json`);
    write(stageReport, { ...entry, status: 'parked', reason: 'needs-decision', next: 'orchestrator', text: 'pick one', capsule: { phase: 'code' },
      publishedAt: new Date(Date.now() + 500).toISOString() });
    assert.match(watch(), new RegExp(`EVENT:parked ${issue} reason=needs-decision next=orchestrator phase=code .*report=${issue}-mono-deliver.json`));
    // The event reflects the stage report snapshot correlation checked, even if the file is replaced between reads.
    const runner = path.join(root, 'replace-runner.mjs');
    write(runner, `import fs from 'node:fs';
const read = fs.readFileSync; let reads = 0;
fs.readFileSync = function (file, ...rest) {
  const text = read.call(fs, file, ...rest);
  if (String(file).endsWith('${issue}-mono-deliver.json') && ++reads > 1)
    return JSON.stringify({ ...JSON.parse(text), status: 'green', phase_result: 'green', reason: null, capsule: { phase: 'ship' } });
  return text;
};
await import(${JSON.stringify(pathToFileURL(path.join(checkout, 'scripts/watch-workers.mjs')).href)});
`);
    const snapshot = pass(run(process.execPath, [runner, '--root', root, '--once'], checkout, env)).stdout;
    assert.match(snapshot, new RegExp(`EVENT:parked ${issue} reason=needs-decision`), snapshot);
    assert.doesNotMatch(snapshot, /EVENT:green/);
    fs.unlinkSync(stageReport);

    // A normal transition is not a stop.
    phase('code', 2, { phase_result: 'implemented-needs-preflight', next: 'mono:preflight', summary: 'done', not_built: [], not_verified: [],
      criteria: [{ criterion: 'c1', done: true, outcome: 'confirmed', proof: 'p', result: 'r', head, worktree_fingerprint: 'd'.repeat(64) }] });
    const transition = watch();
    assert.match(transition, new RegExp(`EVENT:phase ${issue} phase code sequence 2`), 'the transition capsule is read');
    assert.doesNotMatch(transition, /EVENT:(parked|green)/, transition);
    phase('code', 3, { status: 'parked', reason: null, phase_result: 'implemented-needs-preflight', next: 'mono:preflight', summary: 'done', not_built: [], not_verified: [],
      criteria: [{ criterion: 'c1', done: true, outcome: 'confirmed', proof: 'p', result: 'r', head, worktree_fingerprint: 'd'.repeat(64) }] });
    const legacy = watch();
    assert.match(legacy, new RegExp(`EVENT:phase ${issue} phase code sequence 3`));
    assert.doesNotMatch(legacy, /EVENT:(parked|green)/, 'a parked status on a transition without a reason is a hand-off');

    // A preflight stop expressed only through phase_result still wakes.
    phase('preflight', 1, { phase_result: 'drift-candidate', next: 'mono:ship' });
    assert.match(watch(), new RegExp(`EVENT:parked ${issue} reason=drift-candidate next=mono:ship phase=preflight`));

    const certificate = `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: #1`;
    const { publishPhase } = await import('./delivery-state.mjs');
    const shipFile = path.join(root, 'reports', `${issue}-phase-ship.json`);
    const candidate = { ...entry, head, phase: 'ship', sequence: 1, kind: 'phase', status: 'green',
      phase_result: 'green', next: 'mono:deploy', reason: null, certificate,
      capsule: { phase: 'ship', head, decisions: [], writable_roots: [entry.worktree, path.join(root, 'reports')] } };
    const published = publishPhase(candidate, shipFile);
    const repeated = { ...candidate, sequence: 2 };
    assert.deepEqual(publishPhase(candidate, shipFile), published, 'replaying a publication preserves its timestamp');
    assert.throws(() => publishPhase(repeated, shipFile), /green Ship publication unconfirmed/);
    assert.throws(() => publishPhase({ ...repeated, status: 'parked', certificate: null }, shipFile), /green Ship publication unconfirmed/);
    assert.deepEqual(json(shipFile), published);
    const { openHostRun, settleHostRun } = await import('./review-rounds.mjs');
    const evidenceRoot = path.join(root, 'evidence');
    const pinsFile = path.join(root, 'dispatch', 'MONO-999-a1', 'pins.json');
    write(pinsFile, { evidenceRoot });
    const collectionId = `preflight-collect:${head}:1`;
    openHostRun(evidenceRoot, collectionId, pinsFile);
    write(stageReport, { ...entry, status: 'green', phase_result: 'green', next: 'mono:deploy', capsule: { phase: 'ship' },
      publishedAt: published.publishedAt });
    assert.doesNotMatch(watch(), /EVENT:green/, 'the final report cannot announce Ship before its history is sealed');
    assert.equal(settleHostRun(evidenceRoot, collectionId, pinsFile).touched, null);
    fs.unlinkSync(stageReport);
    const green = watch();
    assert.match(green, new RegExp(`EVENT:green ${issue} phase=ship next=mono:deploy sequence=1 attempt=1 report=${issue}-phase-ship.json`));
    assert.doesNotMatch(green, /EVENT:parked/);
    const history = path.join(root, 'dispatch', `${issue}-a1`, 'green-ship.json');
    const first = json(history);
    assert.equal(first[0].head, head);
    phase('ship', 1, { status: 'green', certificate });
    watch();
    assert.deepEqual(json(history), first, 'rewriting the phase cannot move the observed publication');
    write(shipFile, published);
    const second = publishPhase(repeated, shipFile);
    watch();
    assert.deepEqual(json(history), [...first, { ...first[0], sequence: 2, at: Date.parse(second.publishedAt) }]);

    // Deregistration ends the reminder.
    write(path.join(root, 'workers.json'), {});
    assert.doesNotMatch(watch(), /EVENT:(parked|green)/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// MONO-504: a dead worker's line names the cause its log ended on, so an environmental death is resumed in the same attempt.
test('watcher names the cause a dead worker died of: capacity, rate-limit, network or other', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-death-cause-'));
  const env = watcherProcessFixture(root);
  const capacity = 'Selected model is at capacity. Please try a different model.';
  const tails = {
    'MONO-981': [{ type: 'error', message: capacity }, { type: 'turn.failed', error: { message: capacity } }],
    'MONO-982': [{ type: 'error', message: 'unexpected status 429 Too Many Requests' }],
    'MONO-983': [{ type: 'turn.failed', error: { message: 'stream disconnected before completion: error sending request' } }],
    // A capacity error the worker recovered from, then a death of its own: not the environment.
    'MONO-984': [{ type: 'error', message: capacity }, { type: 'turn.completed' }, { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'the server is at capacity (529)' } }],
  };
  try {
    const workers = {};
    for (const [issue, events] of Object.entries(tails)) {
      const log = path.join(root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
      write(log, [{ type: 'thread.started', thread_id: 'fixture-thread' }, { type: 'turn.started' }, ...events].map(event => JSON.stringify(event)).join('\n') + '\n');
      const old = new Date(Date.now() - 3600_000); fs.utimesSync(log, old, old);
      workers[issue] = { issue, stage: 'mono-deliver', transport: 'codex-cli', attempt: 1, packVersion: 'test', sourceCommit: 'a'.repeat(40), surfaceRevision: 4,
        pid: 999_999_999, procStart: 'fixture-start', thread_id: 'fixture-thread', worktree: path.join(root, 'repo'), log };
    }
    write(path.join(root, 'workers.json'), workers); write(path.join(root, 'control.json'), { state: 'active' });
    const out = pass(run(process.execPath, ['scripts/watch-workers.mjs', '--root', root, '--once'], checkout, env)).stdout;
    for (const [issue, cause] of [['MONO-981', 'capacity'], ['MONO-982', 'rate-limit'], ['MONO-983', 'network'], ['MONO-984', 'other']])
      assert.match(out, new RegExp(`EVENT:dead ${issue} .* cause=${cause}$`, 'm'), issue);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('watcher shares configured clocks and bounds wait continuation after consumption', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-wait-watch-'));
  const env = watcherProcessFixture(root);
  const issue = 'MONO-993', log = path.join(root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
  const config = path.join(root, 'config.json'), ackFile = path.join(root, 'reports', `${issue}-gate-ack-a1.json`);
  const applied = ackFile.replace('.json', '.applied.json');
  const events = json(path.join(checkout, 'scripts/fixtures/blocked-command-events.json'));
  const ack = { issue, phase: 'gate', status: 'gates-passed', gates: [{ gate: 'identity', status: 'pass', evidence: 'fixture' }] };
  const entry = { issue, stage: 'mono-deliver', transport: 'codex-cli', attempt: 1, packVersion: 'test', sourceCommit: 'a'.repeat(40), surfaceRevision: 4,
    pid: process.pid, procStart: 'fixture-start', thread_id: 'fixture-thread', handshake: 'wait', worktree: path.join(root, 'repo'), log, gates: ['identity'] };
  const registry = change => write(path.join(root, 'workers.json'), { [issue]: { ...entry, ...change } });
  const clockFile = path.join(root, 'fixed-clock.mjs');
  write(clockFile, 'if (process.env.MONO_TEST_NOW) { const fixed = Number(process.env.MONO_TEST_NOW); Date.now = () => fixed; }\n');
  const watch = (extra = [], fixedNow = null) => run(process.execPath,
    ['--import', pathToFileURL(clockFile).href, 'scripts/watch-workers.mjs', '--root', root, '--config', config, '--once', ...extra],
    checkout, fixedNow === null ? env : { ...env, MONO_TEST_NOW: String(fixedNow) });
  const silence = (seconds, now = Date.now()) => { const past = new Date(now - seconds * 1000); fs.utimesSync(log, past, past); };
  try {
    const defaultClock = run(process.execPath, ['scripts/watch-workers.mjs', '--root', root, '--stall-sec', '90', '--once'], checkout);
    assert.equal(defaultClock.status, 0, defaultClock.stderr);
    write(config, { orchestration: { delivery: { stallSec: 150, ackWaitSec: 500, pollSec: 10 } } });
    write(log, events.slice(0, 3).map(e => JSON.stringify(e)).join('\n') + '\n'); registry();
    write(path.join(root, 'control.json'), { state: 'active' }); write(ackFile, ack);
    const pendingNow = Date.now();
    silence(400, pendingNow);
    const pending = pass(watch([], pendingNow)); assert.match(pending.stderr, /stall-sec=150/); assert.doesNotMatch(pending.stdout, /EVENT:(deadline|dead)\b/);
    const widerAck = watch(['--stall-sec', '120'], pendingNow); assert.equal(widerAck.status, 0, widerAck.stderr);
    write(config, { orchestration: { delivery: { stallSec: 120, ackWaitSec: 420, pollSec: 10 } } });
    const warnNow = Date.now();
    silence(481, warnNow);
    const past = new Date(warnNow - 421_000); fs.utimesSync(ackFile, past, past);
    const warning = pass(watch([], warnNow)).stdout;
    assert.match(warning, /EVENT:deadline MONO-993 ackWaitSec exceeded.*начало .*Z, прошло \d+ мин/u);
    assert.doesNotMatch(warning, /EVENT:(stall|dead|parked)\b/);
    if (process.platform === 'darwin') {
      const pmset = path.join(root, 'bin', 'pmset'), start = past.getTime();
      const stamp = offset => new Date(start + offset * 1000).toISOString().slice(0, 19).replace('T', ' ') + ' +0000';
      const journal = [[-10, 'Sleep'], [10, 'Wake'], [250, 'Sleep'], [260, 'Wake']]
        .map(([offset, type]) => stamp(offset) + ' ' + type + '\tfixture').join('\n');
      fs.writeFileSync(pmset, "#!/bin/sh\ncat <<'EOF'\n" + journal + "\nEOF\n", { mode: 0o700 });
      assert.doesNotMatch(pass(watch([], warnNow)).stdout, /ackWaitSec exceeded/u);
      fs.writeFileSync(pmset, '#!/bin/sh\nexit 1\n');
      assert.match(pass(watch([], warnNow)).stdout, /ackWaitSec exceeded.*сон не учтён/u);
    }
    fs.renameSync(ackFile, applied);
    for (const age of [0, 100, 119]) {
      const contNow = Date.now();
      silence(481, contNow);
      registry({ gates: undefined, last_wait: { pid: entry.pid, procStart: entry.procStart, thread_id: entry.thread_id, gateAckDigest: crypto.createHash('sha256').update('fixture').digest('hex'), consumedAt: new Date(contNow - age * 1000).toISOString() } });
      assert.doesNotMatch(pass(watch([], contNow)).stdout, /EVENT:(deadline|dead)/, `bounded continuation at age ${age}`);
    }
    for (const change of [{ pid: 2147483647 }, { procStart: 'reused-pid-start' }]) {
      const writer = { ...entry, ...change };
      const checkNow = Date.now();
      silence(481, checkNow);
      registry({ ...change, gates: undefined, last_wait: { pid: writer.pid, procStart: writer.procStart, thread_id: writer.thread_id, consumedAt: new Date(checkNow).toISOString() } });
      assert.match(pass(watch([], checkNow)).stdout, /EVENT:(deadline|dead)/, 'continuation must not hide a dead or reused writer');
    }
    const edgeNow = Date.now();
    silence(481, edgeNow);
    for (const stamp of [new Date(edgeNow - 120_500).toISOString(), new Date(edgeNow + 30_000).toISOString(), 'invalid']) {
      registry({ gates: undefined, last_wait: { consumedAt: stamp } }); assert.match(pass(watch([], edgeNow)).stdout, /EVENT:deadline/);
    }
    registry({ gates: undefined, handshake: 'resume', last_wait: { consumedAt: new Date(edgeNow).toISOString() } }); assert.match(pass(watch([], edgeNow)).stdout, /EVENT:deadline/);
    registry({ gates: undefined, last_wait: { consumedAt: new Date(edgeNow).toISOString() } });
    fs.unlinkSync(applied); assert.match(pass(watch([], edgeNow)).stdout, /EVENT:deadline/, 'no tombstone, no continuation');
    write(applied, ack);
    fs.appendFileSync(log, JSON.stringify(events[3]) + '\n');
    assert.doesNotMatch(pass(watch()).stdout, /EVENT:(deadline|dead)/, 'completed command makes the log live');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('watcher consumption between scans suppresses only one fixed continuation window', async () => {
  const { spawn } = await import('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-wait-scans-'));
  const env = watcherProcessFixture(root);
  const issue = 'MONO-993', log = path.join(root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
  const config = path.join(root, 'config.json'), ack = path.join(root, 'reports', `${issue}-gate-ack-a1.json`);
  const entry = { issue, stage: 'mono-deliver', transport: 'codex-cli', attempt: 1, packVersion: 'test', sourceCommit: 'a'.repeat(40), surfaceRevision: 4,
    handshake: 'wait', pid: process.pid, procStart: 'fixture-start', thread_id: 'fixture-thread', log, worktree: path.join(root, 'repo'), gates: ['identity'] };
  let watcher; let output = ''; let errors = ''; let launchError;
  const waitFor = async (predicate, description) => {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
      assert.ok(!launchError && watcher.exitCode === null && watcher.signalCode === null && Date.now() < deadline,
        `Timed out or watcher stopped waiting for ${description}\n${launchError ?? ''}\nstdout:\n${output}\nstderr:\n${errors}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  try {
    const events = json(path.join(checkout, 'scripts/fixtures/blocked-command-events.json'));
    write(log, events.slice(0, 3).map(e=>JSON.stringify(e)).join('\n')+'\n');
    const quiet = new Date(Date.now()-400_000); fs.utimesSync(log, quiet, quiet);
    write(config, { orchestration: { delivery: { stallSec: 120, ackWaitSec: 420, pollSec: 10 } } });
    write(path.join(root, 'workers.json'), { [issue]: entry }); write(path.join(root, 'control.json'), { state: 'active' });
    write(ack, { issue, phase: 'gate', status: 'gates-passed', gates: [{ gate: 'identity', status: 'pass', evidence: 'fixture' }] });
    // The pulse is written at scan START. A callback in the watcher's event loop
    // sees it only after that synchronous scan returns; its stdout marker also
    // orders delivery of every event emitted by that scan before our assertion.
    const runner = path.join(root, 'watcher-runner.mjs');
    write(runner, `import fs from 'node:fs';
await import(${JSON.stringify(pathToFileURL(path.join(checkout, 'scripts/watch-workers.mjs')).href)});
let previousBeat;
setInterval(() => {
  const { beatAt } = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(root, 'watcher.json'))}, 'utf8'));
  if (beatAt !== previousBeat) { previousBeat = beatAt; console.log('fixture:scan-complete ' + beatAt); }
}, 25);
`);
    watcher = spawn(process.execPath, [runner, '--root', root, '--config', config, '--interval-sec', '1'], { cwd: checkout, env, stdio: ['ignore', 'pipe', 'pipe'] });
    watcher.stdout.on('data', chunk => { output += chunk.toString(); });
    watcher.stderr.on('data', chunk => { errors += chunk.toString(); });
    watcher.on('error', error => { launchError = error; });
    await waitFor(() => /EVENT:gate-ack/.test(output), 'EVENT:gate-ack');
    assert.doesNotMatch(output, /EVENT:(deadline|dead)/);
    // The consumer publishes last_wait before renaming, between watcher scans.
    const consumedAt = new Date().toISOString();
    const continued = { ...entry, gates: undefined, last_wait: { pid: entry.pid, procStart: entry.procStart,
      thread_id: entry.thread_id, gateAckDigest: crypto.createHash('sha256').update(canonical(json(ack))).digest('hex'), consumedAt } };
    write(path.join(root, 'workers.json'), { [issue]: continued });
    fs.renameSync(ack, ack.replace('.json', '.applied.json'));
    const publishedAt = Date.now();
    await waitFor(() => {
      assert.doesNotMatch(output, /EVENT:(deadline|dead)/);
      return [...output.matchAll(/^fixture:scan-complete (.+)\n/gm)].some(([, beat]) => Date.parse(beat) > publishedAt);
    }, 'completed scan of consumed state and its stdout');
    assert.doesNotMatch(output, /EVENT:(deadline|dead)/);
    assert.equal(json(path.join(root, 'workers.json'))[issue].last_wait.consumedAt, consumedAt);
    write(path.join(root, 'workers.json'), { [issue]: { ...continued,
      last_wait: { ...continued.last_wait, consumedAt: new Date(Date.now()-121_000).toISOString() } } });
    await waitFor(() => /EVENT:deadline/.test(output), 'EVENT:deadline after continuation expiry');
  } finally {
    if (watcher && watcher.exitCode === null) { watcher.kill('SIGTERM'); await new Promise(resolve=>watcher.once('exit',resolve)); }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watcher defers a silent live Codex command but still detects an idle CLI and dead writer', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-command-watch-'));
  const env = watcherProcessFixture(root), issue = 'MONO-994';
  const log = path.join(root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
  const entry = { issue, stage: 'mono-deliver', transport: 'codex-cli', attempt: 1,
    pid: process.pid, procStart: 'fixture-start', thread_id: 'fixture-thread', log };
  const start = id => ({ type: 'item.started', item: { type: 'command_execution', id } });
  const done = id => ({ type: 'item.completed', item: { type: 'command_execution', id } });
  const thread = { type: 'thread.started', thread_id: entry.thread_id };
  const journal = (events, change = {}) => {
    write(log, events.map(e => JSON.stringify(e)).join('\n') + '\n');
    const quiet = new Date(Date.now() - 400_000); fs.utimesSync(log, quiet, quiet);
    write(path.join(root, 'workers.json'), { [issue]: { ...entry, ...change } });
  };
  const watch = () => pass(run(process.execPath, ['scripts/watch-workers.mjs', '--root', root, '--once'], checkout, env)).stdout;
  try {
    write(path.join(root, 'control.json'), { state: 'active' });
    journal([thread, start('one')]); assert.doesNotMatch(watch(), /EVENT:(deadline|dead)/);
    journal([thread, start('one'), start('two'), done('one')]); assert.doesNotMatch(watch(), /EVENT:(deadline|dead)/);
    journal([thread, start('one'), done('one')]); assert.match(watch(), /EVENT:deadline/);
    const largeDone = { ...done('one'), item: { ...done('one').item, aggregated_output: 'x'.repeat(300_000) } };
    journal([thread, start('one'), start('two'), largeDone]); assert.doesNotMatch(watch(), /EVENT:(deadline|dead)/);
    journal([thread, start('one'), largeDone]); assert.match(watch(), /EVENT:deadline/);
    journal([thread, start('one'), thread]); assert.match(watch(), /EVENT:deadline/);
    journal([thread]); assert.match(watch(), /EVENT:deadline/);
    journal([thread, start('one')], { pid: 2147483647 }); assert.match(watch(), /EVENT:dead\b/);
    journal([thread, start('one')], { pid: null }); assert.match(watch(), /EVENT:dead\b/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('watcher command allowance uses observation time, expires once and restarts with the watcher', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-command-clock-'));
  const env = watcherProcessFixture(root), pack = path.join(root, 'pack'), issue = 'MONO-994';
  try {
    copyPluginFixture(pack);
    const watcher = path.join(pack, 'scripts/watch-workers.mjs');
    write(watcher, fs.readFileSync(watcher, 'utf8').replace('const RUNNING_COMMAND_LIMIT_MS = 60 * 60 * 1000;', 'const RUNNING_COMMAND_LIMIT_MS = 2000;'));
    const log = path.join(root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
    const entry = { issue, stage: 'mono-deliver', transport: 'codex-cli', attempt: 1, pid: process.pid,
      procStart: 'fixture-start', thread_id: 'fixture-thread', log };
    write(log, [{ type: 'thread.started', thread_id: entry.thread_id },
      { type: 'item.started', item: { id: 'command', type: 'command_execution' } }].map(e => JSON.stringify(e)).join('\n') + '\n');
    const quiet = new Date(Date.now() - 7200_000); fs.utimesSync(log, quiet, quiet);
    const claudeIssue = 'MONO-995', claudeLog = path.join(root, 'logs', `${claudeIssue}-mono-deliver-a1.jsonl`);
    const claudeEntry = { ...entry, issue: claudeIssue, transport: 'claude-cli', log: claudeLog };
    write(claudeLog, [{ type: 'mono.worker-instance', ...claudeEntry },
      { type: 'system', subtype: 'init', session_id: entry.thread_id },
      { type: 'assistant', session_id: entry.thread_id, message: { content: [
        { type: 'tool_use', id: 'bash', name: 'Bash', input: { command: 'node scripts/verify.mjs' } }] } }
    ].map(e => JSON.stringify(e)).join('\n') + '\n');
    fs.utimesSync(claudeLog, quiet, quiet);
    write(path.join(root, 'workers.json'), { [issue]: entry, [claudeIssue]: claudeEntry });
    write(path.join(root, 'control.json'), { state: 'active' });
    const runner = path.join(root, 'clock.mjs');
    write(runner, `let clock = Date.now(); Date.now = () => clock;
// Run actual scan callbacks with a controlled observer clock; no production flag.
globalThis.setInterval = scan => {
  clock += 1999; scan(); console.log('fixture:before-limit');
  clock += 1; scan(); console.log('fixture:at-limit');
  clock += 301000; scan(); console.log('fixture:after-repeat');
};
await import(${JSON.stringify(pathToFileURL(watcher).href)});
`);
    const watch = () => pass(run(process.execPath, [runner, '--root', root], checkout, env)).stdout;
    for (let restart = 0; restart < 2; restart++) {
      const output = watch();
      assert.doesNotMatch(output.split('fixture:before-limit')[0], /EVENT:(deadline|stall|long-command)/, 'old log cannot backdate the observation clock');
      assert.match(output.split('fixture:at-limit')[0], /EVENT:long-command.*идёт команда дольше 60 минут/);
      for (const key of [issue, claudeIssue]) {
        assert.equal((output.match(new RegExp('EVENT:long-command ' + key, 'g')) ?? []).length, 1,
          'each transport emits one timeout for the same unfinished command');
        assert.match(output.split('fixture:at-limit')[0], new RegExp('EVENT:long-command ' + key + '.*идёт команда дольше 60 минут'));
      }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('watcher protocol deadlines take priority on the first scan of a large command log', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-command-deadline-'));
  const env = watcherProcessFixture(root), issue = 'MONO-994';
  try {
    const log = path.join(root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
    const entry = { issue, stage: 'mono-deliver', transport: 'codex-cli', attempt: 1,
      packVersion: 'test', sourceCommit: 'a'.repeat(40), surfaceRevision: 4,
      pid: process.pid, procStart: 'fixture-start', thread_id: 'fixture-thread', log,
      worktree: path.join(root, 'repo'), gates: ['identity'] };
    write(log, [{ type: 'thread.started', thread_id: entry.thread_id },
      { type: 'item.started', item: { type: 'command_execution', id: 'running' } },
      { type: 'item.completed', item: { type: 'agent_message', id: 'message', text: 'x'.repeat(600_000) } }
    ].map(e => JSON.stringify(e)).join('\n') + '\n');
    const quiet = new Date(Date.now() - 600_000); fs.utimesSync(log, quiet, quiet);
    write(path.join(root, 'workers.json'), { [issue]: entry }); write(path.join(root, 'control.json'), { state: 'active' });
    write(path.join(root, 'reports', `${issue}-gate-ack-a1.json`), { issue, phase: 'gate', status: 'gates-passed',
      gates: [{ gate: 'identity', status: 'pass', evidence: 'fixture' }] });
    const runner = path.join(root, 'first-scan.mjs');
    write(runner, `globalThis.setInterval = () => console.log('fixture:after-first-scan');
await import(${JSON.stringify(pathToFileURL(path.join(checkout, 'scripts/watch-workers.mjs')).href)});
`);
    const check = description => {
      const output = pass(run(process.execPath, [runner, '--root', root], checkout, env)).stdout;
      assert.match(output.split('fixture:after-first-scan')[0], /EVENT:deadline/,
        description + ' must not wait for log catch-up');
    };
    check('expired gate wait');
    const ackFile = path.join(root, 'reports', `${issue}-gate-ack-a1.json`);
    fs.renameSync(ackFile, ackFile.replace('.json', '.applied.json'));
    write(path.join(root, 'workers.json'), { [issue]: { ...entry, gates: undefined, handshake: 'wait',
      last_wait: { pid: entry.pid, procStart: entry.procStart, thread_id: entry.thread_id,
        consumedAt: new Date(Date.now() - 121_000).toISOString() } } });
    check('expired continuation window');
    write(path.join(root, 'workers.json'), { [issue]: { ...entry, gates: undefined } });
    const head = 'b'.repeat(40);
    write(path.join(root, 'reports', `${issue}-phase-code.json`), { ...entry, head, phase: 'code', sequence: 1,
      kind: 'phase', publishedAt: new Date(Date.now() - 1_300_000).toISOString(), capsule: { phase: 'code', head, decisions: [], writable_roots: [entry.worktree] } });
    write(path.join(root, 'reports', `${issue}-round-a1.json`), { issue, attempt: 1, request: { collectionId: `preflight-collect:${head}:1`, head, root, collect: false } });
    check('a round request without a live collector');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('watcher releases the bounded startup snapshot after thread.started', async t => {
  const fixture = runCase => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-startup-transition-'));
    const env = watcherProcessFixture(root), issue = 'MONO-994';
    try {
      const log = path.join(root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
      const entry = { issue, stage: 'mono-deliver', transport: 'codex-cli', attempt: 1,
        packVersion: 'test', sourceCommit: 'a'.repeat(40), surfaceRevision: 4,
        pid: process.pid, procStart: 'fixture-start', thread_id: null, log,
        worktree: path.join(root, 'repo'), gates: ['identity'], spawned_at: new Date(Date.now() - 600_000).toISOString() };
      const event = value => JSON.stringify(value) + '\n';
      write(log, event({ type: 'startup-progress', text: 'x'.repeat(300_000) }) +
        event({ type: 'thread.started', thread_id: 'fixture-thread' }) +
        event({ type: 'item.completed', item: { type: 'agent_message', id: 'large', text: 'x'.repeat(400_000) } }));
      const quiet = new Date(Date.now() - 600_000); fs.utimesSync(log, quiet, quiet);
      write(path.join(root, 'workers.json'), { [issue]: entry }); write(path.join(root, 'control.json'), { state: 'active' });
      const start = event({ type: 'item.started', item: { type: 'command_execution', id: 'later' } });
      const done = event({ type: 'item.completed', item: { type: 'command_execution', id: 'later' } });
      const runner = path.join(root, 'transition.mjs');
      runCase({ root, env, issue, log, entry, quiet, start, done, runner });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  };
  await t.test('reads new command starts and completions after the frozen scan', () => fixture(f => {
    write(f.runner, `import fs from 'node:fs';
const log = ${JSON.stringify(f.log)}, quiet = new Date(${JSON.stringify(f.quiet)});
globalThis.setInterval = scan => {
  scan(); // Discover thread.started inside the fixed startup snapshot.
  fs.writeFileSync(${JSON.stringify(path.join(f.root, 'workers.json'))}, JSON.stringify({[${JSON.stringify(f.issue)}]: ${JSON.stringify({ ...f.entry, gates: undefined, thread_id: 'fixture-thread' })}}));
  fs.appendFileSync(log, ${JSON.stringify(f.start)}); fs.utimesSync(log, quiet, quiet);
  scan(); scan(); console.log('fixture:command-running');
  fs.appendFileSync(log, ${JSON.stringify(f.done)}); fs.utimesSync(log, quiet, quiet);
  scan(); console.log('fixture:command-completed');
};
await import(${JSON.stringify(pathToFileURL(path.join(checkout, 'scripts/watch-workers.mjs')).href)});
`);
    const output = pass(run(process.execPath, [f.runner, '--root', f.root], checkout, f.env)).stdout;
    assert.doesNotMatch(output.split('fixture:command-running')[0], /EVENT:(deadline|dead|spawn-fail)/);
    assert.match(output.split('fixture:command-running')[1], /EVENT:deadline/, 'completed new command restores real idle detection');
  }));
  await t.test('--once terminates when a new write follows thread.started during startup catch-up', () => fixture(f => {
    write(f.runner, `import fs from 'node:fs';
const read = fs.readSync; let appended = false;
fs.readSync = (fd, buffer, offset, length, position) => {
  const count = read(fd, buffer, offset, length, position);
  if (!appended && buffer.subarray(offset, offset + count).includes(Buffer.from('"type":"thread.started"'))) {
    appended = true;
    fs.appendFileSync(${JSON.stringify(f.log)}, ${JSON.stringify(f.start + f.done)});
    fs.utimesSync(${JSON.stringify(f.log)}, new Date(${JSON.stringify(f.quiet)}), new Date(${JSON.stringify(f.quiet)}));
  }
  return count;
};
await import(${JSON.stringify(pathToFileURL(path.join(checkout, 'scripts/watch-workers.mjs')).href)});
console.log('fixture:once-exited');
`);
    const result = spawnSync(process.execPath, [f.runner, '--root', f.root, '--once'], { cwd: checkout, env: f.env,
      encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 });
    pass(result);
    assert.match(result.stdout, /fixture:once-exited/);
    assert.match(result.stdout, /EVENT:deadline/, 'completed appended command must not hide ordinary idle');
    assert.doesNotMatch(result.stdout, /EVENT:(dead|spawn-fail)\b/);
  }));
});

test('watcher preserves a command observation across bounded catch-up at minute 59', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-command-original-clock-'));
  const env = watcherProcessFixture(root), issue = 'MONO-994';
  try {
    const log = path.join(root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
    const entry = { issue, stage: 'mono-deliver', transport: 'codex-cli', attempt: 1,
      pid: process.pid, procStart: 'fixture-start', thread_id: 'fixture-thread', log };
    const event = value => JSON.stringify(value) + '\n';
    const start = id => ({ type: 'item.started', item: { type: 'command_execution', id } });
    write(log, event({ type: 'thread.started', thread_id: entry.thread_id }) + event(start('long')));
    const quiet = new Date(Date.now() - 600_000); fs.utimesSync(log, quiet, quiet);
    write(path.join(root, 'workers.json'), { [issue]: entry }); write(path.join(root, 'control.json'), { state: 'active' });
    const outputBurst = event(start('parallel')) + event({ type: 'item.completed', item: {
      type: 'command_execution', id: 'parallel', aggregated_output: 'x'.repeat(300_000) } });
    const runner = path.join(root, 'original-clock.mjs');
    write(runner, `import fs from 'node:fs';
let clock = Date.now(); Date.now = () => clock;
const log = ${JSON.stringify(log)}, quiet = new Date(${JSON.stringify(quiet)});
globalThis.setInterval = scan => {
  clock += 59 * 60 * 1000;
  fs.appendFileSync(log, ${JSON.stringify(outputBurst)}); fs.utimesSync(log, quiet, quiet);
  scan(); // The large completion exceeds one bounded pass.
  scan(); // Reconcile the still-running original command after catch-up.
  console.log('fixture:minute-59');
  clock += 60 * 1000;
  scan(); console.log('fixture:original-minute-60');
};
await import(${JSON.stringify(pathToFileURL(path.join(checkout, 'scripts/watch-workers.mjs')).href)});
`);
    const output = pass(run(process.execPath, [runner, '--root', root], checkout, env)).stdout;
    assert.doesNotMatch(output.split('fixture:minute-59')[0], /EVENT:(deadline|stall|dead|long-command)/);
    assert.match(output.split('fixture:minute-59')[1], /EVENT:long-command.*идёт команда дольше 60 минут/,
      'parallel completion must not renew the original command allowance');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('watcher catches up a quiet no-command log without waiting for interval ticks', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-quiet-catchup-'));
  const env = watcherProcessFixture(root), issue = 'MONO-994';
  try {
    const log = path.join(root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
    const entry = { issue, stage: 'mono-deliver', transport: 'codex-cli', attempt: 1,
      pid: process.pid, procStart: 'fixture-start', thread_id: 'fixture-thread', log };
    const event = value => JSON.stringify(value) + '\n';
    write(log, event({ type: 'thread.started', thread_id: entry.thread_id }) +
      event({ type: 'item.completed', item: { type: 'agent_message', text: 'x'.repeat(1000) } }).repeat(4000));
    const quiet = new Date(Date.now() - 600_000); fs.utimesSync(log, quiet, quiet);
    write(path.join(root, 'workers.json'), { [issue]: entry }); write(path.join(root, 'control.json'), { state: 'active' });
    const runner = path.join(root, 'catchup.mjs');
    write(runner, `// Do not deliver ordinary interval ticks: catch-up must make progress independently.
globalThis.setInterval = () => {};
await import(${JSON.stringify(pathToFileURL(path.join(checkout, 'scripts/watch-workers.mjs')).href)});
`);
    const result = spawnSync(process.execPath, [runner, '--root', root], { cwd: checkout, env,
      encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 });
    pass(result);
    assert.match(result.stdout, /EVENT:deadline/, 'quiet idle history must not cost one interval per 256 KiB');
    assert.doesNotMatch(result.stdout, /EVENT:(dead|spawn-fail)\b/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('watcher bounds unfinished record retention and still matches a large parallel completion', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-record-retention-'));
  const env = watcherProcessFixture(root), issue = 'MONO-994';
  try {
    const log = path.join(root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
    const entry = { issue, stage: 'mono-deliver', transport: 'codex-cli', attempt: 1,
      pid: process.pid, procStart: 'fixture-start', thread_id: 'fixture-thread', log };
    const event = value => JSON.stringify(value) + '\n';
    const start = id => ({ type: 'item.started', item: { type: 'command_execution', id } });
    // Put the completion ID after the large output; a prefix-only heuristic loses it.
    const completion = JSON.stringify({ type: 'item.completed', item: {
      type: 'command_execution', aggregated_output: 'x'.repeat(4 * 1024 * 1024), id: 'one' } });
    write(log, event({ type: 'thread.started', thread_id: entry.thread_id }) +
      event(start('one')) + event(start('two')) + completion.slice(0, -1));
    const quiet = new Date(Date.now() - 600_000); fs.utimesSync(log, quiet, quiet);
    write(path.join(root, 'workers.json'), { [issue]: entry }); write(path.join(root, 'control.json'), { state: 'active' });
    const runner = path.join(root, 'retention.mjs');
    write(runner, `import fs from 'node:fs';
const log = ${JSON.stringify(log)}, quiet = new Date(${JSON.stringify(quiet)});
globalThis.setInterval = scan => {
  globalThis.gc(); const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < 40; i++) scan();
  globalThis.gc(); console.log('fixture:retained:' + (process.memoryUsage().heapUsed - before));
  fs.appendFileSync(log, '}\\n'); fs.utimesSync(log, quiet, quiet);
  scan(); console.log('fixture:one-completed');
  fs.appendFileSync(log, ${JSON.stringify(event({ type: 'item.completed', item: { type: 'command_execution', id: 'two' } }))});
  fs.utimesSync(log, quiet, quiet);
  scan(); console.log('fixture:all-completed');
};
await import(${JSON.stringify(pathToFileURL(path.join(checkout, 'scripts/watch-workers.mjs')).href)});
`);
    const output = pass(run(process.execPath, ['--expose-gc', runner, '--root', root], checkout, env)).stdout;
    const retained = Number(output.match(/fixture:retained:(-?\d+)/)?.[1]);
    assert.ok(retained < 2 * 1024 * 1024, `unfinished record retained ${retained} bytes`);
    assert.doesNotMatch(output.split('fixture:one-completed')[0], /EVENT:(deadline|dead)/,
      'unfinished and completed first command must leave the parallel command pending');
    assert.match(output.split('fixture:one-completed')[1], /EVENT:deadline/,
      'both completions restore ordinary no-command stall');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-1084 blocker 2: control.halt set while waiting for workers.lock stops both spawnWorker and resumeWorker before spawn', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1084-halt-race-')));
  guardScratch(root);
  const catalog = registerFixtureCatalog(root);
  const savedEnv = {
    PATH: process.env.PATH,
    MONO_FAKE_LOGIN: process.env.MONO_FAKE_LOGIN,
    MONO_FAKE_CODEX_LINEAR: process.env.MONO_FAKE_CODEX_LINEAR,
    CODEX_HOME: process.env.CODEX_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  };
  try {
    const skills = path.join(root, 'skills'), state = path.join(root, 'state');
    const main = path.join(root, 'main'), worktree = path.join(root, 'linked');
    const bin = path.join(root, 'bin'), mailbox = path.join(state, 'reports');
    const capture = path.join(root, 'codex-spawned.jsonl');
    const common = path.join(main, '.git'), metadata = path.join(common, 'worktrees/linked');
    fs.mkdirSync(bin, { recursive: true }); fs.mkdirSync(mailbox, { recursive: true });
    copyPluginFixture(skills);
    const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    fs.mkdirSync(main); pass(run('git', ['init', '-b', 'delivery'], main, gitEnv));
    pass(run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-m', 'base'], main, gitEnv));
    const head = pass(run('git', ['rev-parse', 'HEAD'], main, gitEnv)).stdout.trim();
    pass(run('git', ['worktree', 'add', '-b', 'linked', worktree], main, gitEnv));
    const pins = packLayout(skills).identity();
    const dispatchFile = path.join(root, 'prompt.md'), resumeFile = path.join(root, 'resume.md');
    write(dispatchFile, 'fixture dispatch'); write(resumeFile, 'fixture resume');
    write(path.join(state, 'control.json'), { state: 'active', halt: false });
    write(path.join(state, 'workers.json'), {});
    write(path.join(bin, 'codex'), `#!/usr/bin/env node\nconst fs=require('node:fs');fs.appendFileSync(${JSON.stringify(capture)},JSON.stringify(process.argv.slice(2))+'\\n');console.log(JSON.stringify({type:'thread.started',thread_id:'halt-race-thread'}));\n`);
    fs.chmodSync(path.join(bin, 'codex'), 0o700);
    process.env.PATH = `${bin}:${savedEnv.PATH}`;
    process.env.CODEX_HOME = path.join(root, 'codex-home');
    process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude-home');
    process.env.MONO_FAKE_LOGIN = JSON.stringify({});
    process.env.MONO_FAKE_CODEX_LINEAR = JSON.stringify({});

    const { spawnWorker, resumeWorker, workersLockFile } = await import(pathToFileURL(path.join(skills, 'scripts/orchestrator/launch.mjs')));
    const { currentBootUuid, processStart, processStartEpoch } = await import(pathToFileURL(path.join(skills, 'scripts/runtime.mjs')));
    const lockFile = workersLockFile(state);
    const holdLiveLock = () => atomicJson(lockFile, {
      pid: process.pid, procStart: processStart(process.pid), procStartEpoch: processStartEpoch(process.pid),
      bootUuid: currentBootUuid(), lockId: crypto.randomUUID(), createdAt: new Date().toISOString(),
    });
    const spawnedCount = () => fs.existsSync(capture) ? fs.readFileSync(capture, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    const expectedRoots = [worktree, mailbox, common, metadata].sort();
    const request = {
      root: state, issue: 'MONO-988', worktree, branch: 'linked', base: head,
      packRoot: skills, skillsRoot: skills,
      packVersion: pins.packVersion, ...(pins.sourceCommit ? { sourceCommit: pins.sourceCommit } : {}),
      surfaceRevision: pins.surfaceRevision,
      evidenceRoot: path.join(root, 'evidence'), workerWritableRoots: expectedRoots, writable_roots: [],
      role: 'worker-default', dispatchFile, lifecycle_moves: [],
    };

    // 1. spawnWorker: owner sets control.halt=true while launch waits to acquire workers.lock.
    holdLiveLock();
    let spawnWaited = false;
    await assert.rejects(
      spawnWorker(request, {
        registryLockOptions: {
          onWait() {
            spawnWaited = true;
            atomicJson(path.join(state, 'control.json'), { state: 'active', halt: true });
            fs.unlinkSync(lockFile);
            return true;
          },
        },
      }),
      /halt:/,
    );
    assert.equal(spawnWaited, true, 'spawn must have waited on workers.lock before re-checking halt');
    assert.equal(spawnedCount(), 0, 'halted spawn must never launch the worker process');
    assert.deepEqual(json(path.join(state, 'workers.json')), {});
    assert.equal(fs.existsSync(path.join(state, 'attempts.json')), false);

    // Launch a real attempt 1 with halt=false so we can test resumeWorker under the exact same race.
    atomicJson(path.join(state, 'control.json'), { state: 'active', halt: false });
    await spawnWorker(request);
    assert.equal(spawnedCount(), 1);
    const beforeResume = json(path.join(state, 'workers.json'))[request.issue];
    // Mark attempt 1 process dead so resume is eligible.
    atomicJson(path.join(state, 'workers.json'), { [request.issue]: { ...beforeResume, pid: 999999999 } });

    // 2. resumeWorker: owner sets control.halt=true while resume waits to acquire workers.lock.
    holdLiveLock();
    let resumeWaited = false;
    await assert.rejects(
      resumeWorker({ root: state, issue: request.issue, resumeFile }, {
        registryLockOptions: {
          onWait() {
            resumeWaited = true;
            atomicJson(path.join(state, 'control.json'), { state: 'active', halt: true });
            fs.unlinkSync(lockFile);
            return true;
          },
        },
      }),
      /halt:/,
    );
    assert.equal(resumeWaited, true, 'resume must have waited on workers.lock before re-checking halt');
    assert.equal(spawnedCount(), 1, 'halted resume must never launch a second worker process');
    assert.equal(json(path.join(state, 'workers.json'))[request.issue].last_resume, undefined);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await reapScratch(root, { graceMs: 0 });
    catalog.unregister();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

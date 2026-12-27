import "./test-fixtures/orphan-guard.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { monoHome } from "./mono-home.mjs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "./test-fixtures/shard.mjs";
import { ownerWatchdog } from "./test-fixtures/fixture-processes.mjs";
import {
  DEFAULT_NOTIFY_INTERVAL_SEC,
  DEFAULT_RECONCILE_INTERVAL_SEC,
  DEFAULT_REMIND_INTERVAL_SEC,
  ackOutbox,
  enqueueIssueCanceled,
  enqueueIssueInReview,
  enqueueIssueMerged,
  enqueueIssueStarted,
  enqueueReconcile,
  enqueueReleaseUpdate,
  formatPendingOutput,
  formatRecordInstruction,
  groupPendingRecords,
  isNotifyDue,
  isReconcileDue,
  isRemindDue,
  outboxDir,
  outboxRecordFile,
  readLinearSyncState,
  readOutbox,
  readPendingOutbox,
  resolveOutboxRoot,
  stableEventId,
  writeLinearSyncState,
} from "./linear-sync.mjs";
import * as speedReportModule from "./speed-report.mjs";
import { autoMergePr, tryAutoMergeAttempt } from "./orchestrator/auto-merge.mjs";
import { hasOpenReleaseDeploy, syncPackReleaseToLinear } from "./pack-release.mjs";
import { runDeploy } from "./deploy.mjs";
import { readEvents } from "./orchestrator/wait.mjs";
import { REVIEW_PRODUCER, atomicJson, digest, verificationEnvironment } from "./runtime.mjs";
import { startDeployCli } from "./test-fixtures/cli-worker.mjs";
import { copyPluginFixture } from "./plugin-fixture.mjs";
import { ideaDispatchFixture } from "./fixtures/idea-dispatch.mjs";
import { fixtureGitEnv } from "./fixtures/workbench.mjs";
import { recordProductCatalog } from "./decision-storage.mjs";

delete process.env.MONO_WORKFLOW_STATE_ROOT; // the state of a test lives in its own home

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const linearSyncScript = path.join(checkout, "scripts", "linear-sync.mjs");
const watchScript = path.join(checkout, "scripts", "watch-workers.mjs");
const retireScript = path.join(checkout, "scripts", "orchestrator", "retire.mjs");

const NOW_ISO = "2026-12-23T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function makeVerifyDir(t, prefix = "linear-sync-") {
  const base = (() => {
    const preferred = path.join(monoHome(), "verify-wt");
    try { fs.mkdirSync(preferred, { recursive: true }); return preferred; }
    catch { return os.tmpdir(); }
  })();
  const raw = fs.mkdtempSync(path.join(base, prefix));
  const dir = `${raw}.noindex`;
  fs.renameSync(raw, dir);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeWatcherRoot(t, prefix = "ls-watch-") {
  const root = makeVerifyDir(t, prefix);
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports", "linear-outbox"), { recursive: true });
  atomicJson(path.join(root, "control.json"), { state: "active" });
  atomicJson(path.join(root, "workers.json"), {});
  return root;
}

function envWithoutLinearKey(extra = {}) {
  const env = { ...verificationEnvironment(process.env), MONO_HOUSEKEEP_BACKGROUND: "0", ...extra };
  delete env.LINEAR_API_KEY;
  delete env.MONO_ORCHESTRATOR_ROOT;
  delete env.MONO_LINEAR_SYNC_DIR;
  return env;
}

function pmsetStamp(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

function writeMutableClockPreload(dir, initialMs) {
  const clockStateFile = path.join(dir, "clock-ms.txt");
  const clockPreloadFile = path.join(dir, "clock-preload.mjs");
  fs.writeFileSync(clockStateFile, String(initialMs));
  fs.writeFileSync(
    clockPreloadFile,
    [
      'import fs from "node:fs";',
      `const statePath = ${JSON.stringify(clockStateFile)};`,
      "Date.now = () => {",
      '  try { const n = Number(fs.readFileSync(statePath, "utf8").trim()); if (Number.isFinite(n)) return n; } catch {}',
      `  return ${initialMs};`,
      "};",
    ].join("\n") + "\n",
  );
  return {
    preloadUrl: pathToFileURL(clockPreloadFile).href,
    setNow: (ms) => fs.writeFileSync(clockStateFile, String(ms)),
  };
}

async function waitFor(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

// ---- 1. Architecture, zero network/API-key, cleaned speed-report exports ------------------

test("linear-sync.mjs is compact (<=400 lines), uses immutable per-file outbox, zero network/key/global fallback, and speed-report cleaned", () => {
  const src = fs.readFileSync(linearSyncScript, "utf8");
  const lineCount = src.split("\n").length;
  assert.ok(lineCount <= 400, `expected linear-sync.mjs <= 400 lines, got ${lineCount}`);
  assert.doesNotMatch(src, /api\.linear\.app/);
  assert.doesNotMatch(src, /\bLINEAR_API_KEY\b/);
  assert.doesNotMatch(src, /\blinearGraphql\b/);
  assert.doesNotMatch(src, /\bfetch\s*\(/);
  assert.doesNotMatch(src, /\bspawn\s*\(/);
  assert.doesNotMatch(src, /node:http/);
  assert.doesNotMatch(src, /\.mono(?:-agent-workflow)?\//);
  assert.doesNotMatch(src, /replaceIfPending/);

  assert.equal("LINEAR_GRAPHQL_URL" in speedReportModule, false);
  assert.equal("formatSafeLinearError" in speedReportModule, false);
  assert.equal("linearGraphql" in speedReportModule, false);
  assert.equal(typeof speedReportModule.buildSpeedReport, "function");
  assert.equal(typeof speedReportModule.extractIssueKey, "function");
  assert.equal(typeof speedReportModule.fetchLinearProjectsApi, "function");
});

// ---- 2. Immutable per-file records, content-hash IDs (without time), second attempt -------

test("immutable per-file records use content-hash IDs without timestamps, deduplicate identical pending content, never overwrite, and allow second attempt after ack", (t) => {
  const root = makeVerifyDir(t);
  const env = envWithoutLinearKey();

  const s1 = enqueueIssueStarted({ issueKey: "acme-1", attempt: 1, root, sizeForecast: "m", projectId: "proj-1", repo: "acme/app", nowMs: NOW_MS, env });
  assert.equal(s1.queued, true);
  assert.match(s1.id, /^issue-started--ACME-1--[a-f0-9]{8}$/);
  assert.equal(s1.record.dueDate, "2026-12-25");
  assert.equal(fs.existsSync(outboxRecordFile(root, s1.id)), true);
  const firstDiskBody = fs.readFileSync(outboxRecordFile(root, s1.id), "utf8");

  // Repeat identical content at a later timestamp while pending -> deduplicated and file is immutable!
  const s1Dup = enqueueIssueStarted({ issueKey: "ACME-1", attempt: 1, root, sizeForecast: "M", projectId: "proj-1", repo: "acme/app", nowMs: NOW_MS + 10_000, env });
  assert.equal(s1Dup.duplicate, true);
  assert.equal(s1Dup.id, s1.id);
  assert.equal(readPendingOutbox(root).length, 1);
  assert.equal(fs.readFileSync(outboxRecordFile(root, s1.id), "utf8"), firstDiskBody, "existing outbox file must never be overwritten");

  // Ack deletes the file cleanly.
  const ack1 = ackOutbox({ root, ids: [s1.id], env });
  assert.deepEqual(ack1.acked, [s1.id]);
  assert.equal(ack1.remainingPending, 0);
  assert.equal(fs.existsSync(outboxRecordFile(root, s1.id)), false);

  // Second attempt after ack creates a fresh record with a distinct hash.
  const s2 = enqueueIssueStarted({ issueKey: "ACME-1", attempt: 2, root, sizeForecast: "L", nowMs: NOW_MS + 20_000, env });
  assert.equal(s2.queued, true);
  assert.match(s2.id, /^issue-started--ACME-1--[a-f0-9]{8}$/);
  assert.notEqual(s2.id, s1.id);
  assert.equal(s2.record.attempt, 2);

  // Repeat of same content after ack is permitted (orchestrator checks Linear before writing).
  const s1Again = enqueueIssueStarted({ issueKey: "ACME-1", attempt: 1, root, sizeForecast: "M", projectId: "proj-1", repo: "acme/app", nowMs: NOW_MS + 30_000, env });
  assert.equal(s1Again.queued, true);
  assert.equal(s1Again.id, s1.id);

  // Distinct PR / summary / attempt / project / date all produce distinct content-hash IDs.
  const r1 = enqueueIssueInReview({ issueKey: "ACME-1", attempt: 1, pr: 42, root, repo: "acme/app", summary: "Очередь — без ключа", nowMs: NOW_MS, env });
  const r2 = enqueueIssueInReview({ issueKey: "ACME-1", attempt: 1, pr: 43, root, repo: "acme/app", nowMs: NOW_MS, env });
  assert.notEqual(r1.id, r2.id);
  assert.equal(r1.record.summary, "Очередь: без ключа");

  const c1 = enqueueIssueCanceled({ issueKey: "ACME-2", attempt: 1, reason: "Не актуально — закрыли иначе", root, nowMs: NOW_MS, env });
  const c2 = enqueueIssueCanceled({ issueKey: "ACME-2", attempt: 2, reason: "Второй раз", root, nowMs: NOW_MS, env });
  assert.notEqual(c1.id, c2.id);
  assert.match(c1.id, /^issue-canceled--ACME-2--[a-f0-9]{8}$/);

  const relAll = enqueueReleaseUpdate({ version: "v0.81.0", issues: ["ACME-1", "ACME-2"], projects: ["P-1", "P-2"], root, nowMs: NOW_MS, env });
  const relProj = enqueueReleaseUpdate({ version: "0.81.0", issues: ["ACME-1"], projectId: "proj-core", root, nowMs: NOW_MS, env });
  assert.match(relAll.id, /^release-update--0\.81\.0--[a-f0-9]{8}$/);
  assert.notEqual(relAll.id, relProj.id);
  assert.deepEqual(relAll.record.projects, ["P-1", "P-2"]);
  assert.match(formatRecordInstruction(relAll.record), /skills\/deploy\/references\/pack\.md/);
  assert.match(formatRecordInstruction(relAll.record), /сгруппируй задачи по проектам.*один апдейт на проект.*Completed/);

  const rec1 = enqueueReconcile({ root, repos: ["acme/app"], nowMs: NOW_MS, env });
  const rec2 = enqueueReconcile({ root, repos: ["acme/app"], nowMs: NOW_MS + 86_400_000, env });
  assert.match(rec1.id, /^reconcile--2026-12-23--[a-f0-9]{8}$/);
  assert.match(rec2.id, /^reconcile--2026-12-24--[a-f0-9]{8}$/);
  assert.notEqual(rec1.id, rec2.id);

  // Deadlines & overdue rules in start and reconcile instructions.
  assert.match(formatRecordInstruction(s2.record), /targetDate.*короткой причиной в апдейте/);
  assert.match(formatRecordInstruction(rec1.record), /просроченных проектов.*короткой причиной в апдейте/);
});

// ---- 3. Round 2 #2 & #4: deploy merge + confirmed outcome + Ship binding PR + old ack -----

test("Round 2 #2 & #4: runDeploy resolves PR from Ship binding without request.pr, and old ack after confirmed outcome never erases confirmed outcome", async (t) => {
  const cli = await startDeployCli();
  t.after(async () => { await cli.close(); });

  const root = makeVerifyDir(t, "ls-deploy-");
  const H = "a".repeat(40), M = "b".repeat(40), OLD = "e".repeat(40);
  const T = NOW_MS;
  const vercelFixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/vercel/${name}.json`, import.meta.url), "utf8")).response;
  const web = { kind: "vercel", paths: ["src/**"], domain: "probe.vercel.app", team: "team_probe", check: "node health.mjs" };
  const cert = `mono-ship green certificate\nShip: green\nIssue(s): MONO-423\nHead SHA: ${H}\nPR: https://github.com/test/product/pull/1`;

  const file = path.join(root, "fake.json");
  const config = path.join(root, "config.json");
  cli.register(file);
  const baseline = { ...vercelFixture("06-domain-read-before-rollback"), id: "old", url: "old.vercel.app", projectId: "prj_probe", meta: { githubCommitSha: OLD }, gitSource: { sha: OLD } };
  const fresh = { ...vercelFixture("11-new-deploy-ready-staged"), id: "new", url: "new.vercel.app", projectId: "prj_probe", readySubstate: "PROMOTED", createdAt: T, meta: { githubCommitSha: M }, gitSource: { sha: M } };
  const project = { ...vercelFixture("05-project-before-rollback"), id: "prj_probe", name: "probe", link: { repoId: 123, productionBranch: "main" }, latestDeployments: [], targets: { production: baseline } };
  fs.writeFileSync(file, JSON.stringify({
    clock: T, head: H, merge: M, merged: false, files: [{ filename: "src/a.js", patch: "+hello" }],
    comments: [{ user: { login: "owner" }, body: `<!-- mono:ship --> ${H}`, created_at: new Date(T - 1000).toISOString() }],
    reviewComments: [], reviews: [],
    checks: [{ __typename: "CheckRun", name: "validate", status: "COMPLETED", conclusion: "SUCCESS", checkSuite: { commit: { oid: H } } }],
    threads: [], domain: baseline, deployments: { old: baseline, new: fresh }, project, main: M,
    comparisons: {}, commitConfigs: { [M]: {}, [OLD]: {} }, calls: [], health: 0,
  }));
  fs.writeFileSync(config, JSON.stringify({ projectName: "Проба", deploy: { targets: [web] } }));
  for (const name of ["gh", "vercel"]) { fs.writeFileSync(path.join(root, name), cli.script); fs.chmodSync(path.join(root, name), 0o755); }
  fs.writeFileSync(path.join(root, "health.mjs"), "process.exit(0);\n");

  const savedEnv = { PATH: process.env.PATH, MONO_DEPLOY_FIXTURE: process.env.MONO_DEPLOY_FIXTURE };
  process.env.PATH = root + path.delimiter + savedEnv.PATH;
  process.env.MONO_DEPLOY_FIXTURE = file;
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });

  const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const mutate = (fn) => { const s = read(); fn(s); fs.writeFileSync(file, JSON.stringify(s)); };
  // Notice: request has certificate ONLY (NO request.pr), matching requestFromAttempt (deploy.mjs:1742)!
  const request = { root, worktree: root, config, repo: "test/product", issue: "MONO-423", head: H, certificate: cert };
  const call = (cmd, extra = {}) => runDeploy(cmd, { ...request, target: 0, ...extra }, {
    now: () => read().clock,
    sleep: async (ms) => mutate((s) => { s.clock += ms; }),
  });

  // 1. Merge writes immutable issue-merged with pr=1 resolved from Ship binding and projectUpdateAllowed=false.
  const merged = await call("merge");
  assert.equal(merged.state, "merged");
  const afterMerge = readPendingOutbox(root);
  assert.equal(afterMerge.length, 1);
  const mergeRec = afterMerge[0];
  assert.equal(mergeRec.event, "issue-merged");
  assert.equal(mergeRec.pr, 1, "PR number must be resolved from Ship binding when request.pr is absent");
  assert.equal(mergeRec.projectUpdateAllowed, false);
  assert.match(formatRecordInstruction(mergeRec), /пока не публикуй/);

  // 2. Agent reads `pending` (sees mergeRec.id). Meanwhile deploy prove + checks + outcome finish!
  mutate((s) => { s.clock += 5_000; s.domain = s.deployments.new; s.project.latestDeployments = [s.deployments.new]; });
  assert.equal((await call("prove")).state, "proven");
  await call("check", { kind: "quick", result: "green", id: "new", surface: "browser", attempt: 1, url: "https://new.vercel.app" });
  await call("check", { kind: "scenario", result: "green", id: "new", surface: "browser", attempt: 1, url: "https://new.vercel.app" });
  mutate((s) => { s.clock += 5_000; });
  const closed = await call("outcome");
  assert.equal(closed.state, "closed");
  assert.equal(closed.projectUpdateAllowed, true);

  // 3. Confirmed outcome created a SECOND immutable file; pending groups both with confirmed outcome active!
  const beforeOldAck = readPendingOutbox(root);
  assert.equal(beforeOldAck.length, 2);
  const outcomeRec = beforeOldAck.find((r) => r.id !== mergeRec.id);
  assert.ok(outcomeRec, "confirmed outcome must create a distinct immutable file");
  assert.equal(outcomeRec.pr, 1);
  assert.equal(outcomeRec.mergeSha, M);
  assert.equal(outcomeRec.projectUpdateAllowed, true);
  const groups = groupPendingRecords(beforeOldAck);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].active.id, outcomeRec.id);
  assert.deepEqual(groups[0].ids, [mergeRec.id, outcomeRec.id]);

  // 4. Stale `ack --id <mergeRec.id>` deletes ONLY the old merge record; confirmed outcome survives!
  const env = envWithoutLinearKey();
  const staleAck = ackOutbox({ root, ids: [mergeRec.id], env });
  assert.deepEqual(staleAck.acked, [mergeRec.id]);
  assert.equal(staleAck.remainingPending, 1);
  const remaining = readPendingOutbox(root);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, outcomeRec.id);
  assert.equal(remaining[0].projectUpdateAllowed, true);
  assert.match(formatRecordInstruction(remaining[0]), /не завершай тематический проект/);
  assert.match(formatRecordInstruction(remaining[0]), /где все задачи отменены/);
});

// ---- 4. Round 2 #3: start a1 -> review PR -> start a2 -> review PR without ack ------------

test("Round 2 #3: start a1 -> review PR -> start a2 -> review PR without ack keeps 4 immutable records and pending picks review a2 as active with all group ids for one ack", (t) => {
  const root = makeVerifyDir(t, "ls-retry-review-");
  const env = envWithoutLinearKey();

  const s1 = enqueueIssueStarted({ issueKey: "ACME-10", attempt: 1, root, repo: "acme/app", nowMs: NOW_MS, env });
  const r1 = enqueueIssueInReview({ issueKey: "ACME-10", attempt: 1, pr: 42, root, repo: "acme/app", nowMs: NOW_MS + 1000, env });
  const s2 = enqueueIssueStarted({ issueKey: "ACME-10", attempt: 2, root, repo: "acme/app", nowMs: NOW_MS + 2000, env });
  const r2 = enqueueIssueInReview({ issueKey: "ACME-10", attempt: 2, pr: 42, root, repo: "acme/app", nowMs: NOW_MS + 3000, env });

  assert.equal(s1.queued, true);
  assert.equal(r1.queued, true);
  assert.equal(s2.queued, true);
  assert.equal(r2.queued, true);
  assert.notEqual(r1.id, r2.id, "attempt number must differentiate review PR events across attempts");
  assert.equal(r1.record.attempt, 1);
  assert.equal(r2.record.attempt, 2);

  const pending = readPendingOutbox(root);
  assert.equal(pending.length, 4);
  assert.equal(pending.at(-1).id, r2.id, "latest event must be review a2");

  const cliText = spawnSync(process.execPath, [linearSyncScript, "pending", "--root", root], { env, encoding: "utf8" });
  assert.equal(cliText.status, 0, cliText.stderr);
  assert.match(cliText.stdout, new RegExp(`ACME-10 \\(записей: 4, действует последнее событие \\[${r2.id}\\]\\)`));
  assert.match(cliText.stdout, new RegExp(`Действует: \\[${r2.id}\\].*ревью ACME-10.*попытка 2.*PR #42`));
  assert.match(cliText.stdout, new RegExp(`Ack группы:.*--id ${s1.id} --id ${r1.id} --id ${s2.id} --id ${r2.id}`));
  assert.doesNotMatch(cliText.stdout, /[—–]/);

  const cliJson = spawnSync(process.execPath, [linearSyncScript, "pending", "--root", root, "--json"], { env, encoding: "utf8" });
  assert.equal(cliJson.status, 0, cliJson.stderr);
  const parsed = JSON.parse(cliJson.stdout);
  assert.equal(parsed.count, 4);
  assert.equal(parsed.groups.length, 1);
  assert.equal(parsed.groups[0].issue, "ACME-10");
  assert.equal(parsed.groups[0].activeId, r2.id);
  assert.deepEqual(parsed.groups[0].ids, [s1.id, r1.id, s2.id, r2.id]);

  // Same-millisecond tie-break also puts review a2 last!
  const sameMsRoot = makeVerifyDir(t, "ls-same-ms-");
  const t1 = enqueueIssueStarted({ issueKey: "ACME-11", attempt: 1, root: sameMsRoot, nowMs: NOW_MS, env });
  const t2 = enqueueIssueInReview({ issueKey: "ACME-11", attempt: 1, pr: 42, root: sameMsRoot, nowMs: NOW_MS, env });
  const t3 = enqueueIssueStarted({ issueKey: "ACME-11", attempt: 2, root: sameMsRoot, nowMs: NOW_MS, env });
  const t4 = enqueueIssueInReview({ issueKey: "ACME-11", attempt: 2, pr: 42, root: sameMsRoot, nowMs: NOW_MS, env });
  const sameGroups = groupPendingRecords(readPendingOutbox(sameMsRoot));
  assert.equal(sameGroups[0].active.id, t4.id);
  assert.deepEqual(sameGroups[0].ids, [t1.id, t2.id, t3.id, t4.id]);

  // Single ack with all 4 IDs clears the entire group.
  const acked = ackOutbox({ root, ids: [s1.id, r1.id, s2.id, r2.id], env });
  assert.equal(acked.remainingPending, 0);
});

// ---- 5. Round 2 #1 (blocker): launch outbox dir failure warns only and never blocks -------

test("Round 2 #1 (blocker): launch outbox dir creation failure warns only and never blocks worker spawn", (t) => {
  const scratch = makeVerifyDir(t, "ls-launch-warn-");
  const home = path.join(scratch, "home");
  const root = path.join(scratch, "root");
  const pack = path.join(scratch, "pack");
  const repo = path.join(scratch, "repo");
  const bin = path.join(scratch, "bin");
  const snapshot = path.join(scratch, "snapshot");
  const evidence = path.join(scratch, "evidence");
  const issue = "MONO-998";
  const config = path.join(repo, ".agents/mono-workflow.config.json");
  for (const d of [home, repo, bin, path.join(root, "reports")]) fs.mkdirSync(d, { recursive: true });
  // Block <root>/reports/linear-outbox with a regular file so fs.mkdirSync fails!
  fs.writeFileSync(path.join(root, "reports", "linear-outbox"), "blocked-not-a-directory");

  copyPluginFixture(pack);
  recordProductCatalog(scratch, { home, env: {} });
  const put = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  put(path.join(bin, "codex"), `#!/usr/bin/env node\n${ownerWatchdog()}\nconsole.log(JSON.stringify({type:"thread.started",thread_id:"ls-launch"}));setInterval(()=>{},1000);\n`);
  fs.chmodSync(path.join(bin, "codex"), 0o700);
  put(path.join(bin, "ps"), "#!/bin/sh\necho fixture-start\n");
  fs.chmodSync(path.join(bin, "ps"), 0o700);

  const policy = JSON.parse(fs.readFileSync(path.join(checkout, ".agents/mono.config.json"), "utf8"));
  policy.orchestration.transport = "codex-cli";
  policy.models = { ...policy.models, roles: { ...policy.models?.roles, "worker-default": { engine: "codex" }, "worker-complex": { engine: "codex" } } };
  policy.ideaGate = { since: "2026-10-17" };
  policy.orchestration.dispatch = { product: "ls-launch-fixture", evidenceRoot: evidence, openDecisions: 0, lifecycle_moves: [], verification: { command: "node", args: ["scripts/verify.mjs"] } };
  atomicJson(config, policy);
  put(path.join(repo, ".gitignore"), ".worktrees/\n.orchestrator/\n");

  const env = envWithoutLinearKey({
    ...fixtureGitEnv,
    HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
    MONO_CODEX_PROBE_BIN: new URL("./test-fixtures/fake-codex-linear.mjs", import.meta.url).pathname,
    MONO_LOGIN_PROBE_BIN: new URL("./test-fixtures/fake-login-probe.mjs", import.meta.url).pathname,
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  });
  const git = (args) => assert.equal(spawnSync("git", args, { cwd: repo, env, encoding: "utf8" }).status, 0);
  git(["init", "-b", "main"]);
  git(["add", "."]);
  git(["commit", "-m", "base"]);
  const origin = path.join(scratch, "origin.git");
  assert.equal(spawnSync("git", ["init", "--bare", origin], { env, encoding: "utf8" }).status, 0);
  git(["remote", "add", "origin", origin]);
  git(["push", "origin", "main"]);

  atomicJson(path.join(root, "control.json"), { state: "active" });
  atomicJson(path.join(root, "workers.json"), {});
  put(path.join(snapshot, `issue-${issue}.md`), "# Fixture\n# Что сделать\nWork.\n# Готовность агента\nAFK\n# Как проверить\nTest.\n# Ключевые контракты\nSafe.\nРиск: risky\n");
  for (const name of ["approval", "project-brief", "prd", "tech-spec"]) put(path.join(snapshot, `${name}.md`), "Approved\n");
  ideaDispatchFixture(snapshot, issue);
  const writable = path.join(scratch, "writable.json");
  atomicJson(writable, []);

  const disp = spawnSync(
    process.execPath,
    [path.join(pack, "scripts/orchestrator/dispatch.mjs"), "--issue", issue, "--root", root, "--config", config, "--snapshot", snapshot, "--skills-root", pack, "--worker-writable-roots", writable],
    { cwd: repo, env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  );
  // Read the pid now: the scratch folder is already gone when the after hooks reach the worker.
  const pid = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"))[issue]?.pid;
  t.after(() => { try { if (pid) process.kill(pid, "SIGKILL"); } catch {} });
  assert.equal(disp.status, 0, `dispatch must succeed despite blocked linear-outbox: ${disp.stderr}\n${disp.stdout}`);
  assert.match(disp.stderr, /linear-sync: warning: outbox dir\(MONO-998\) failed/);
  assert.match(disp.stderr, /linear-sync: warning: outbox write failed/);
  const workers = JSON.parse(fs.readFileSync(path.join(root, "workers.json"), "utf8"));
  assert.equal(workers[issue]?.attempt, 1);
});

// ---- 6. End-to-end with worker permissions (only reports/ writable) -----------------------

test("end-to-end with worker permissions: only reports/ is writable; watcher and retire ignore reports/linear-outbox/", (t) => {
  const scratch = makeVerifyDir(t, "ls-worker-perms-");
  const root = path.join(scratch, "root");
  const wt = path.join(scratch, "wt");
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports", "linear-outbox"), { recursive: true });
  fs.mkdirSync(wt, { recursive: true });
  atomicJson(path.join(root, "control.json"), { state: "active" });
  atomicJson(path.join(root, "attempts.json"), { "ACME-30": 1 });
  atomicJson(path.join(root, "workers.json"), {
    "ACME-30": { issue: "ACME-30", attempt: 1, stage: "mono-deliver", worktree: wt, pid: 999991, procStart: "Mon Jan  1 00:00:00 2020", procStartEpoch: 1577836800 },
  });

  const env = envWithoutLinearKey();
  fs.chmodSync(root, 0o500);
  t.after(() => { try { fs.chmodSync(root, 0o700); } catch {} });

  const queued = enqueueIssueInReview({ issueKey: "ACME-30", attempt: 1, pr: 30, root, repo: "acme/app", nowMs: NOW_MS, env });
  assert.equal(queued.ok, true, queued.warning);
  assert.equal(queued.queued, true);
  assert.equal(fs.existsSync(outboxRecordFile(root, queued.id)), true);

  const watchOnce = spawnSync(process.execPath, [watchScript, "--root", root, "--once"], { env, encoding: "utf8" });
  assert.equal(watchOnce.status, 0, watchOnce.stderr);
  assert.doesNotMatch(watchOnce.stdout, /EVENT:(report|phase|phase-rejected)/);

  fs.chmodSync(root, 0o700);
  const ret = spawnSync(process.execPath, [retireScript, "--root", root, "--issue", "ACME-30", "--attempt", "1", "--mode", "retry"], { env, encoding: "utf8" });
  assert.equal(ret.status, 0, ret.stdout + ret.stderr);
  assert.equal(fs.existsSync(outboxRecordFile(root, queued.id)), true, "retire must not touch pending outbox records");
});

// ---- 7. Round 2 #6: Corrupted JSON & invalid field types skipped; unreadable dir errors ---

test("Round 2 #6: corrupted JSON and invalid field types are skipped with warning while valid records remain visible, and unreadable dir errors in pending", (t) => {
  const root = makeVerifyDir(t, "ls-corrupt-");
  const env = envWithoutLinearKey();
  const dir = outboxDir(root);
  fs.mkdirSync(dir, { recursive: true });

  const valid = enqueueIssueStarted({ issueKey: "ACME-5", attempt: 1, root, sizeForecast: "S", nowMs: NOW_MS, env });
  fs.writeFileSync(path.join(dir, "broken.json"), "{not-valid-json");
  fs.writeFileSync(path.join(dir, "missing-fields.json"), JSON.stringify({ hello: "world" }));
  fs.writeFileSync(path.join(dir, "bad-sha-type.json"), JSON.stringify({ id: "issue-merged--ACME-5--11111111", event: "issue-merged", issue: "ACME-5", mergeSha: 12345678 }));
  fs.writeFileSync(path.join(dir, "bad-issues-type.json"), JSON.stringify({ id: "release-update--1.0.0--22222222", event: "release-update", version: "1.0.0", issues: "ACME-5" }));
  fs.writeFileSync(path.join(dir, "bad-projects-type.json"), JSON.stringify({ id: "release-update--1.0.0--33333333", event: "release-update", version: "1.0.0", projects: [1, 2] }));
  fs.writeFileSync(path.join(dir, "bad-pr-type.json"), JSON.stringify({ id: "issue-in-review--ACME-5--44444444", event: "issue-in-review", issue: "ACME-5", pr: "42" }));
  fs.writeFileSync(path.join(dir, "bad-at-type.json"), JSON.stringify({ id: "issue-started--ACME-5--55555555", event: "issue-started", issue: "ACME-5", at: { bad: true } }));
  fs.writeFileSync(path.join(dir, "bad-bool-type.json"), JSON.stringify({ id: "issue-merged--ACME-5--66666666", event: "issue-merged", issue: "ACME-5", projectUpdateAllowed: "yes" }));
  fs.writeFileSync(path.join(dir, "missing-issue.json"), JSON.stringify({ id: "issue-started--ACME-5--77777777", event: "issue-started" }));
  fs.writeFileSync(path.join(dir, ".tmp-in-flight.json"), "{partial");

  const runCli = (args) => spawnSync(process.execPath, [linearSyncScript, ...args], { env, encoding: "utf8" });
  const pendingRes = runCli(["pending", "--root", root]);
  assert.equal(pendingRes.status, 0, pendingRes.stderr);
  assert.match(pendingRes.stdout, /linear-sync: 1 pending/);
  assert.match(pendingRes.stdout, new RegExp(valid.id));
  assert.doesNotMatch(pendingRes.stdout, /[—–]/);
  for (const name of ["broken.json", "missing-fields.json", "bad-sha-type.json", "bad-issues-type.json", "bad-projects-type.json", "bad-pr-type.json", "bad-at-type.json", "bad-bool-type.json", "missing-issue.json"]) {
    assert.match(pendingRes.stderr, new RegExp(`skipping corrupted outbox file ${name.replace(".", "\\.")}`));
  }
  assert.doesNotMatch(pendingRes.stderr, /\.tmp-in-flight\.json/);

  const jsonRes = runCli(["pending", "--root", root, "--json"]);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  assert.equal(JSON.parse(jsonRes.stdout).count, 1);

  // Unreadable / non-directory outbox must fail loudly in `pending`, NOT print "0 pending"!
  const badRoot = makeVerifyDir(t, "ls-bad-dir-");
  fs.mkdirSync(path.join(badRoot, "reports"), { recursive: true });
  fs.writeFileSync(outboxDir(badRoot), "not-a-directory");
  const badPending = runCli(["pending", "--root", badRoot]);
  assert.notEqual(badPending.status, 0);
  assert.doesNotMatch(badPending.stdout, /0 pending/);
  assert.match(badPending.stderr, /outbox unreadable/);

  const warnings = [];
  const failedWrite = enqueueIssueStarted({ issueKey: "ACME-50", attempt: 1, root: badRoot, warn: (m) => warnings.push(m), env });
  assert.equal(failedWrite.ok, false);
  assert.equal(warnings.length, 1);
});

// ---- 8. Round 2 #4: single merge = single record + --preflight root + inline fallback -----

test("Round 2 #4: tryAutoMergeAttempt delegates issue-merged to runDeploy without duplicating, autoMergePr resolves root from --preflight, and unknown root prints inline", async (t) => {
  const scratch = makeVerifyDir(t, "ls-preflight-");
  const root = path.join(scratch, "orch-root");
  const attemptDir = path.join(root, "dispatch", "ACME-88-a1");
  fs.mkdirSync(attemptDir, { recursive: true });
  fs.mkdirSync(outboxDir(root), { recursive: true });

  const head = "e".repeat(40);
  const mergeSha = "f".repeat(40);
  const pinsFile = path.join(attemptDir, "pins.json");
  atomicJson(pinsFile, { root, issue: "ACME-88", attempt: 1 });
  const preflightFile = path.join(scratch, "preflight.json");
  atomicJson(preflightFile, { issue: "ACME-88", head, pins: { file: pinsFile } });

  // A. Direct PR merge via autoMergePr writes exactly 1 issue-merged record resolving root from --preflight.
  const res = await autoMergePr({ repo: "acme/app", pr: 88, head, root: null, preflightFile, judgment: { head } }, {
    verifyPreflight: async () => ({ receipt: { head } }),
    readShipSnapshot: async () => ({
      state: "OPEN", isDraft: false, viewer: "owner", head,
      mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
      reviews: [{ id: 1, state: "APPROVED", commit_id: head, submitted_at: NOW_ISO, user: { login: "owner" } }],
      threads: [], botComments: [],
      checks: [{ __typename: "CheckRun", name: "validate", status: "COMPLETED", conclusion: "SUCCESS", head }],
    }),
    gh: () => "",
    ghJson: () => ({
      merge_commit_sha: mergeSha,
      html_url: "https://github.com/acme/app/pull/88",
      head: { ref: "owner/ACME-88-feature" },
      title: "ACME-88: Ship feature",
    }),
  });
  assert.equal(res.merged, true);
  const pending = readPendingOutbox(root);
  assert.equal(pending.length, 1);
  assert.match(pending[0].id, /^issue-merged--ACME-88--[a-f0-9]{8}$/);
  assert.equal(pending[0].pr, 88);

  // B. tryAutoMergeAttempt delegates merge to runDeploy: auto-merge itself must NOT write a second issue-merged record!
  const amScratch = makeVerifyDir(t, "ls-am-single-");
  const amHome = path.join(amScratch, "home");
  const amRoot = path.join(amScratch, "root");
  const amRepo = path.join(amScratch, "repo");
  const amEvidence = path.join(amScratch, "evidence");
  const cfgPath = path.join(amRepo, ".agents", "mono-workflow.config.json");
  fs.mkdirSync(amHome, { recursive: true });
  fs.mkdirSync(path.join(amRoot, "reports", "linear-outbox"), { recursive: true });
  fs.mkdirSync(amEvidence, { recursive: true });
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  recordProductCatalog(amScratch, { home: amHome, env: {} });
  atomicJson(cfgPath, { projectName: "Test", deploy: { targets: [{ kind: "pack" }] }, orchestration: { delivery: { autoMerge: true } }, qa: { beforeMerge: false } });
  const issue = "ACME-89";
  const amGitEnv = envWithoutLinearKey({ GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com" });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: amRepo, env: amGitEnv });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/app.git"], { cwd: amRepo, env: amGitEnv });
  const identity = { packVersion: "0.80.0", sourceCommit: "1".repeat(40), surfaceRevision: 6 };
  const spawnedIso = new Date(NOW_MS - 120_000).toISOString();
  const codeIso = new Date(NOW_MS - 60_000).toISOString();
  const shipIso = new Date(NOW_MS - 10_000).toISOString();
  const passingReceipt = { producer: REVIEW_PRODUCER, head, base: "3".repeat(40), review: { outcome: "clean", round: 1 }, consistency: { passed: true, error: null }, verification: { source: "ci", exitCode: 0 } };
  atomicJson(path.join(amEvidence, `${head}.json`), { receipt: passingReceipt, checksum: digest(passingReceipt) });
  atomicJson(path.join(amRoot, "workers.json"), {
    [issue]: { issue, attempt: 1, stage: "mono-deliver", worktree: amRepo, config: cfgPath, evidenceRoot: amEvidence, spawned_at: spawnedIso, ...identity },
  });
  const phaseBase = { issue, attempt: 1, stage: "mono-deliver", kind: "phase", ...identity };
  atomicJson(path.join(amRoot, "reports", `${issue}-phase-code.json`), {
    ...phaseBase, phase: "code", sequence: 1, status: "done", head, publishedAt: codeIso,
    capsule: { phase: "code", head, decisions: [], writable_roots: [amRepo] },
  });
  atomicJson(path.join(amRoot, "reports", `${issue}-phase-ship.json`), {
    ...phaseBase, phase: "ship", sequence: 2, status: "green", head, publishedAt: shipIso,
    capsule: { phase: "ship", head, decisions: [], writable_roots: [amRepo] },
    pr: 89, prReport: { repo: "acme/app", number: 89, head, checks: { passed: 1, total: 1 }, mergeState: "CLEAN" },
  });
  const savedHome = process.env.HOME;
  process.env.HOME = amHome;
  let amRes;
  try {
    amRes = await tryAutoMergeAttempt({ root: amRoot, issue, attempt: 1 }, {
      now: () => NOW_MS,
      recordGreenShip: () => {},
      runDeploy: async (cmd) => {
        if (cmd === "merge") {
          // Simulates runDeploy writing the single merge record.
          enqueueIssueMerged({ issueKey: issue, root: amRoot, repo: "acme/app", pr: 89, mergeSha, deployState: "merged", projectUpdateAllowed: false, nowMs: NOW_MS });
          return { state: "merged", closed: true, merge: mergeSha, outcome: "влито, ждёт выпуска" };
        }
        throw new Error(`unexpected ${cmd}`);
      },
    });
  } finally {
    process.env.HOME = savedHome;
  }
  assert.equal(amRes.action, "merged", JSON.stringify(amRes));
  assert.equal(readPendingOutbox(amRoot).length, 1, "single merge must produce exactly one outbox record");

  // C. Unknown root prints one ready instruction line without $HOME fallback.
  const env = envWithoutLinearKey();
  assert.equal(resolveOutboxRoot({ root: null, env }), null);
  const inlineLines = [];
  const inlineRes = enqueueIssueInReview({
    issueKey: "ACME-99", attempt: 1, pr: 99, root: null, repo: "acme/app",
    env, printInline: (line) => inlineLines.push(line),
  });
  assert.equal(inlineRes.ok, true);
  assert.equal(inlineRes.queued, false);
  assert.equal(inlineRes.inline, true);
  assert.equal(inlineLines.length, 1);
  assert.match(inlineLines[0], /ревью ACME-99.*PR #99/);
});

// ---- 9. Wired callers: retire --mode cancel and Round 2 #5 pack-release -------------------

test("wired callers: retire --mode cancel uses content-hash ID with attempt, ignores old attempt, and survives unwritable outbox", (t) => {
  const scratch = makeVerifyDir(t, "ls-retire-");
  const root = path.join(scratch, "root");
  const wt = path.join(scratch, "wt");
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports", "linear-outbox"), { recursive: true });
  fs.mkdirSync(wt, { recursive: true });

  atomicJson(path.join(root, "attempts.json"), { "ACME-71": 2, "ACME-72": 2, "ACME-73": 1 });
  atomicJson(path.join(root, "workers.json"), {
    "ACME-71": { issue: "ACME-71", attempt: 1, stage: "mono-deliver", worktree: wt, pid: 999999, procStart: "Mon Jan  1 00:00:00 2020", procStartEpoch: 1577836800 },
    "ACME-72": { issue: "ACME-72", attempt: 2, stage: "mono-deliver", worktree: wt, pid: 999998, procStart: "Mon Jan  1 00:00:00 2020", procStartEpoch: 1577836800 },
  });

  const env = envWithoutLinearKey();
  const runRetire = (r, issueKey, attemptNum, reason) => spawnSync(
    process.execPath,
    [retireScript, "--root", r, "--issue", issueKey, "--attempt", String(attemptNum), "--mode", "cancel", "--reason", reason],
    { env, encoding: "utf8" },
  );

  assert.equal(runRetire(root, "ACME-71", 1, "Старая").status, 0);
  assert.equal(readPendingOutbox(root).length, 0);

  assert.equal(runRetire(root, "ACME-72", 2, "Отменили фичу").status, 0);
  const pending = readPendingOutbox(root);
  assert.equal(pending.length, 1);
  assert.match(pending[0].id, /^issue-canceled--ACME-72--[a-f0-9]{8}$/);
  assert.equal(pending[0].attempt, 2);
  assert.equal(pending[0].reason, "Отменили фичу");

  const badRoot = path.join(scratch, "bad-root");
  fs.mkdirSync(path.join(badRoot, "logs"), { recursive: true });
  fs.mkdirSync(path.join(badRoot, "reports"), { recursive: true });
  fs.writeFileSync(outboxDir(badRoot), "not-a-dir");
  atomicJson(path.join(badRoot, "attempts.json"), { "ACME-73": 1 });
  atomicJson(path.join(badRoot, "workers.json"), {
    "ACME-73": { issue: "ACME-73", attempt: 1, stage: "mono-deliver", worktree: wt, pid: 999997, procStart: "Mon Jan  1 00:00:00 2020", procStartEpoch: 1577836800 },
  });
  const badRun = runRetire(badRoot, "ACME-73", 1, "Сбой очереди");
  assert.equal(badRun.status, 0, badRun.stdout + badRun.stderr);
  assert.match(badRun.stderr, /linear-sync: warning:/);
});

test("Round 2 #5: one release = one record (pack-release skips when open release deploy exists so confirmed outcome writes it, and writes when no open deploy exists)", async (t) => {
  const scratch = makeVerifyDir(t, "ls-release-");
  const root = path.join(scratch, "root");
  const repoDir = path.join(scratch, "repo");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const env = envWithoutLinearKey({ GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com" });
  const git = (args) => execFileSync("git", args, { cwd: repoDir, env, encoding: "utf8" }).trim();
  git(["init", "-q"]);
  fs.writeFileSync(path.join(repoDir, "VERSION"), "2.4.0\n");
  fs.writeFileSync(path.join(repoDir, "CHANGELOG.md"), "# Changelog\n\n## [2.4.0] - 2026-12-23\n\n- Первая (ACME-11)\n- Вторая (ACME-12)\n");
  git(["add", "VERSION", "CHANGELOG.md"]);
  git(["commit", "-q", "-m", "Release 2.4.0"]);
  const sha = git(["rev-parse", "HEAD"]);

  // 1. Not pushed -> skipped.
  assert.equal((await syncPackReleaseToLinear({ root, repo: repoDir, tag: "v2.4.0", commit: sha, githubRepo: "acme/app", pushed: false, env })).skipped, true);

  // 2. Open release deploy run in <root>/landing/deploy/ -> publish skips so confirmed deploy outcome is the sole writer!
  const openRunFile = path.join(root, "landing", "deploy", `${"c".repeat(40)}.json`);
  atomicJson(openRunFile, { head: "c".repeat(40), repo: "acme/app", issue: "ACME-100", merge: sha, release: true, targets: [{ recipe: { kind: "pack" } }] });
  assert.equal(hasOpenReleaseDeploy({ root, repo: repoDir, commit: sha, githubRepo: "acme/app", env }), true);
  const duringDeploy = await syncPackReleaseToLinear({ root, repo: repoDir, tag: "v2.4.0", commit: sha, githubRepo: "acme/app", pushed: true, env });
  assert.equal(duringDeploy.skipped, true);
  assert.equal(duringDeploy.reason, "deploy-in-progress");
  assert.equal(readPendingOutbox(root).length, 0);

  // 3. No open release deploy (closed or absent) -> publish writes exactly 1 release-update record and deduplicates repeats!
  fs.rmSync(openRunFile);
  assert.equal(hasOpenReleaseDeploy({ root, repo: repoDir, commit: sha, githubRepo: "acme/app", env }), false);
  const pushed = await syncPackReleaseToLinear({ root, repo: repoDir, tag: "v2.4.0", commit: sha, githubRepo: "acme/app", projects: ["Mono"], pushed: true, env });
  assert.equal(pushed.queued, true);
  assert.match(pushed.id, /^release-update--2\.4\.0--[a-f0-9]{8}$/);
  assert.deepEqual(pushed.record.issues, ["ACME-11", "ACME-12"]);
  assert.deepEqual(pushed.record.projects, ["Mono"]);
  assert.equal((await syncPackReleaseToLinear({ root, repo: repoDir, tag: "v2.4.0", commit: sha, githubRepo: "acme/app", projects: ["Mono"], pushed: true, env })).duplicate, true);
  assert.equal(readPendingOutbox(root).length, 1);
});

// ---- 10. Watcher: immediate emit, missed event + hourly awake reminder, 10m batch, 24h rec

test("watch-workers emits immediately on pending records, reminds once per awake hour if missed, and stops after ack", async (t) => {
  const root = makeWatcherRoot(t, "ls-watch-remind-");
  const clock = writeMutableClockPreload(root, NOW_MS);
  const sleepStart = NOW_MS + 25 * 60_000;
  const sleepEnd = NOW_MS + 55 * 60_000; // 30 min asleep
  const powerLogFile = path.join(root, "pmset.log");
  fs.writeFileSync(
    powerLogFile,
    [
      `${pmsetStamp(sleepStart)} Sleep               \tEntering Sleep state due to 'Idle Sleep'`,
      `${pmsetStamp(sleepEnd)} Wake                \tWake from Normal Sleep`,
    ].join("\n") + "\n",
  );
  const env = envWithoutLinearKey({ MONO_POWER_LOG_FILE: powerLogFile });

  const s1 = enqueueIssueStarted({ issueKey: "ACME-101", attempt: 1, root, nowMs: NOW_MS, env });
  const r1 = enqueueIssueInReview({ issueKey: "ACME-101", attempt: 1, pr: 5, root, nowMs: NOW_MS, env });

  const child = spawn(
    process.execPath,
    [
      "--import", clock.preloadUrl,
      watchScript,
      "--root", root,
      "--interval-sec", "1",
      "--linear-sync-interval-sec", String(DEFAULT_NOTIFY_INTERVAL_SEC),
      "--linear-sync-remind-sec", String(DEFAULT_REMIND_INTERVAL_SEC),
      "--idle-sec", "360000",
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  t.after(() => { try { child.kill("SIGTERM"); } catch {} });

  assert.equal(await waitFor(() => /EVENT:linear-sync 2 pending/.test(stdout)), true, stderr);
  assert.equal((stdout.match(/EVENT:linear-sync/g) ?? []).length, 1);

  clock.setNow(NOW_MS + 70 * 60_000);
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal((stdout.match(/EVENT:linear-sync/g) ?? []).length, 1, "must not remind before 60 awake minutes");

  clock.setNow(NOW_MS + 91 * 60_000);
  assert.equal(await waitFor(() => (stdout.match(/EVENT:linear-sync 2 pending/g) ?? []).length === 2), true, `expected hourly reminder; stdout=${stdout} stderr=${stderr}`);

  ackOutbox({ root, ids: [s1.id, r1.id], env });
  clock.setNow(NOW_MS + 160 * 60_000);
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal((stdout.match(/EVENT:linear-sync/g) ?? []).length, 2, "no reminder once outbox is empty");
  assert.equal(readEvents(root).events.filter((e) => e.event === "linear-sync").length, 2);

  child.kill("SIGTERM");
  await new Promise((r) => child.once("exit", r));
});

test("watch-workers batches new records under 10-awake-minute throttle and enqueues daily reconcile after 24 awake hours", async (t) => {
  const root = makeWatcherRoot(t, "ls-watch-batch-rec-");
  const clock = writeMutableClockPreload(root, NOW_MS);
  const sleepStart = NOW_MS + 3 * 60_000;
  const sleepEnd = NOW_MS + 13 * 60_000; // 10 min sleep
  const powerLogFile = path.join(root, "pmset.log");
  fs.writeFileSync(
    powerLogFile,
    [
      `${pmsetStamp(sleepStart)} Sleep               \tEntering Sleep state due to 'Idle Sleep'`,
      `${pmsetStamp(sleepEnd)} Wake                \tWake from Normal Sleep`,
    ].join("\n") + "\n",
  );
  const env = envWithoutLinearKey({ MONO_POWER_LOG_FILE: powerLogFile });
  enqueueIssueStarted({ issueKey: "ACME-201", attempt: 1, root, nowMs: NOW_MS, env });

  const child = spawn(
    process.execPath,
    [
      "--import", clock.preloadUrl,
      watchScript,
      "--root", root,
      "--repo", "acme/app",
      "--interval-sec", "1",
      "--linear-sync-interval-sec", String(DEFAULT_NOTIFY_INTERVAL_SEC),
      "--reconcile-interval-sec", String(DEFAULT_RECONCILE_INTERVAL_SEC),
      "--idle-sec", "360000",
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  t.after(() => { try { child.kill("SIGTERM"); } catch {} });

  assert.equal(await waitFor(() => /EVENT:linear-sync 1 pending/.test(stdout)), true, stderr);

  clock.setNow(NOW_MS + 2 * 60_000);
  enqueueIssueInReview({ issueKey: "ACME-201", attempt: 1, pr: 9, root, nowMs: NOW_MS + 2 * 60_000, env });
  enqueueIssueMerged({ issueKey: "ACME-201", pr: 9, root, nowMs: NOW_MS + 2 * 60_000, env });
  clock.setNow(NOW_MS + 15 * 60_000);
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal((stdout.match(/EVENT:linear-sync/g) ?? []).length, 1);

  clock.setNow(NOW_MS + 21 * 60_000);
  assert.equal(await waitFor(() => /EVENT:linear-sync 3 pending/.test(stdout)), true, stderr);

  clock.setNow(NOW_MS + 86_400_000 + 15 * 60_000);
  assert.equal(await waitFor(() => /EVENT:linear-sync 4 pending/.test(stdout)), true, `expected reconcile + 4 pending; stdout=${stdout} stderr=${stderr}`);
  assert.ok(readPendingOutbox(root).some((r) => r.event === "reconcile" && r.repos?.includes("acme/app")));
  assert.ok(readLinearSyncState(root).lastReconcileAt);

  child.kill("SIGTERM");
  await new Promise((r) => child.once("exit", r));
});

test("isNotifyDue, isRemindDue, and isReconcileDue compute awake intervals accurately", () => {
  const sleep = [{ type: "Sleep", at: NOW_MS + 60_000 }, { type: "Wake", at: NOW_MS + 660_000 }]; // 10 min sleep
  assert.equal(isNotifyDue({ lastEmittedAt: null }, NOW_MS, 600, () => []), true);
  assert.equal(isNotifyDue({ lastEmittedAt: NOW_ISO }, NOW_MS + 15 * 60_000, 600, () => sleep), false);
  assert.equal(isNotifyDue({ lastEmittedAt: NOW_ISO }, NOW_MS + 20 * 60_000, 600, () => sleep), true);

  assert.equal(isRemindDue({ lastEmittedAt: null }, NOW_MS, 3600, () => []), false);
  assert.equal(isRemindDue({ lastEmittedAt: NOW_ISO }, NOW_MS + 65 * 60_000, 3600, () => sleep), false);
  assert.equal(isRemindDue({ lastEmittedAt: NOW_ISO }, NOW_MS + 70 * 60_000, 3600, () => sleep), true);

  assert.equal(isReconcileDue({ reconcileAnchorAt: null, lastReconcileAt: null }, NOW_MS, 86_400, () => []), false);
  assert.equal(isReconcileDue({ reconcileAnchorAt: NOW_ISO }, NOW_MS + 86_400_000, 86_400, () => sleep), false);
  assert.equal(isReconcileDue({ reconcileAnchorAt: NOW_ISO }, NOW_MS + 86_400_000 + 600_000, 86_400, () => sleep), true);

  const id = stableEventId({ event: "issue-started", issue: "ACME-1", attempt: 1 });
  const formatted = formatPendingOutput([{ id, at: NOW_ISO, date: "23.12.2026", event: "issue-started", issue: "ACME-1" }], "/var/root");
  assert.match(formatted, new RegExp(id));
});

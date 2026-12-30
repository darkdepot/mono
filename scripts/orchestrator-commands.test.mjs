import "./test-fixtures/host-slots-isolation.mjs";
import { registerFixtureCatalog } from "./test-fixtures/decision-home.mjs";
import { copyPluginFixture, writeWatcherFixture } from './plugin-fixture.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { monoHome } from "./mono-home.mjs";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, spawnSync, execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { test, atomicFixtureJson as atomicJson } from "./test-fixtures/shard.mjs";
import { guardScratch, ownerWatchdog, reapScratch } from "./test-fixtures/fixture-processes.mjs";
import { screenDesignFixture } from "./test-fixtures/qa-screen.mjs";
import { extractSnapshot, references, section } from "./orchestrator/snapshot.mjs";
import { renderDispatch } from "./orchestrator/dispatch.mjs";
import { hasActivePreapplyLedger, preapplyRollbackBody } from "./orchestrator/launch.mjs";
import { ideaDispatchFixture, ideaProjectId } from './fixtures/idea-dispatch.mjs';
import { applyPreapply, preapplyManifest } from "./orchestrator/preapply.mjs";
import { digest, readJson, withLock, canonical, REVIEW_PRODUCER } from "./runtime.mjs";
import { publishPhase } from "./delivery-state.mjs";
import { effectivePins, admitCollection, collectionPinsBinding, checkCollectionRequest, pinnedShipPolicy, verifyIssueOnlyOwner } from "./orchestrator/command-state.mjs";
import { readLedger, recordResult, roundRequestName, writeScreenCheck, writeScreenItems, writeScreenFindings } from "./review-rounds.mjs";
import { fixtureReport, writeFixtureVideo, writeQaFixtureInputs } from "./fixtures/qa-publication.mjs";
import { confirmQaPublication, formatQaPublication, recordQaLaunch } from "./qa-publication.mjs";
import { runReviewRound } from "./code-review.mjs";
import { roundOutcome } from "./gate.mjs";
process.env.MONO_CODEX_PROBE_BIN ??= new URL('./test-fixtures/fake-codex-linear.mjs', import.meta.url).pathname; // MONO-509 Linear path probe
process.env.MONO_LOGIN_PROBE_BIN ??= new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname; // MONO-516: never the real CLI login

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = name => fs.readFileSync(path.join(checkout, "scripts/fixtures", name), "utf8");
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2)); };
// MONO-548: an issue-only start re-verifies the owner on a fresh comment read (RetrieveEntities shape).
const ownerApprovalComment = (author = "owner-fixture", at = "2026-12-02T10:00:00.000Z", id = "approval-fixture", fingerprint = "", start = "сейчас") => ({ id, createdAt: at, author: { id: author },
  body: `Одобрено, отпечаток ${fingerprint}.\nВладелец: ответил «да»\nСтарт: ${start}\nOwner principal: ${author}` });
const protectedComment = name => path.join(monoHome(), "decisions", name);
const ownerComments = (file, comments) => { write(file, { comments }); return file; };
const pass = result => { assert.equal(result.status, 0, result.stderr + result.stdout); return result.stdout.trim(); };
const issueFor = ids => `# Покрытие PRD/Spec\n${ids}\n`;

function smallFixFixture(root, fingerprint) {
  const source = "TEST-1", head = "a".repeat(40), commentId = "e94806dd-91a2-4d1a-8714-8f5ea604d884";
  const qa = writeQaFixtureInputs({ root, issue: source, head, base: "b".repeat(40) });
  const { launch } = recordQaLaunch({ ...qa, family: "claude", model: "fixture", effort: "high", kind: "behavior", mainVideo: qa.mainVideo });
  const report = fixtureReport(qa, { launch, verdict: "failed" });
  const bodyFile = path.join(root, "qa-comment.md"), downloadedFile = path.join(root, "download.mp4");
  write(path.join(qa.dir, "task-report.json"), report);
  const body = formatQaPublication({ ...qa, launchId: launch.id });
  const rawReport = fs.readFileSync(path.join(qa.dir, "task-report.json"), "utf8");
  const legacyBody = `\`\`\`\`\`\n${rawReport}\n\`\`\`\`\`\n\n\`\`\`\n${report.certificate}\n\`\`\``;
  write(bodyFile, body);
  writeFixtureVideo(qa.mainVideo);
  fs.copyFileSync(qa.mainVideo, downloadedFile);
  const permission = "https://linear.app/fixture/project/probe#comment-permission";
  const approved = ownerApprovalComment("owner-fixture", undefined, undefined, fingerprint);
  const fields = [
    "Решение оркестратора: мелкая починка по постоянному разрешению владельца",
    `Разрешение: ${permission}`,
    `Источник: ${source} https://linear.app/fixture/issue/${source}/probe#comment-${commentId}`,
    "Критерий приёмки: C1 — команда печатает ready",
    "Причина: восстановить утверждённый вывод",
  ];
  const approval = { ...approved, body: approved.body.replace("Владелец: ответил «да»", fields.join("\n")) + "\n\n```text\nmono-issue: approve by=orchestrator\n```" };
  const sourceComments = protectedComment("source.json");
  const refresh = (value = body, id = commentId) => ownerComments(sourceComments, [{ id, body: value }]);
  const confirm = () => confirmQaPublication({ ...qa, launchId: launch.id, commentId, bodyFile, attachmentId: "fixture-video", downloadedFile });
  return { permission, body, legacyBody, sourceComments, fields, approval, commentId, refresh, confirm };
}

test("owner and QA source reads reject worker grants, symlinks, shared inodes and unregistered roots before parsing", t => {
  const good = ownerComments(protectedComment("safe.json"), []);
  const unsafe = ownerComments(path.join(os.tmpdir(), "unsafe.json"), []);
  const config = path.join(os.tmpdir(), "owner-check-config.json");
  write(config, { schemaVersion: 1 });
  assert.throws(() => verifyIssueOnlyOwner({}, good, config, { workerWritableRoots: [config] }), /--config must be outside/);
  const configAlias = path.join(os.tmpdir(), 'owner-check-alias.json');
  fs.symlinkSync(config, configAlias);
  t.after(() => fs.rmSync(configAlias, { force: true }));
  assert.throws(() => verifyIssueOnlyOwner({}, good, configAlias), /--config must have a real path/);
  const direct = spawnSync(process.execPath, [path.join(checkout, "scripts/resolve-issue-context.mjs"),
    "--verify-owner", unsafe, "--config", config], { encoding: "utf8" });
  assert.notEqual(direct.status, 0);
  assert.match(direct.stderr, /--verify-owner.*decisions/);
  const owner = protectedComment('owner.json');
  write(owner, ownerApprovalComment());
  const indirect = spawnSync(process.execPath, [path.join(checkout, "scripts/resolve-issue-context.mjs"),
    "--verify-owner", owner, "--config", configAlias], { encoding: "utf8" });
  assert.notEqual(indirect.status, 0);
  assert.match(indirect.stderr, /--config must have a real path/);
  const unregistered = fs.mkdtempSync(path.join(os.tmpdir(), "mono-unreg-owner-"));
  t.after(() => fs.rmSync(unregistered, { recursive: true, force: true }));
  const unregRoot = path.join(unregistered, "product");
  fs.mkdirSync(unregRoot);
  const unregCheck = spawnSync(process.execPath, [path.join(checkout, "scripts/resolve-issue-context.mjs"),
    "--verify-owner", owner, "--config", config, "--root", unregRoot], { encoding: "utf8" });
  assert.notEqual(unregCheck.status, 0);
  assert.match(unregCheck.stderr, /--root is not in product catalog list/);
  const alias = protectedComment("alias.json"), hard = protectedComment("shared.json");
  fs.symlinkSync(unsafe, alias);
  fs.linkSync(unsafe, hard);
  t.after(() => { for (const f of [alias, hard]) fs.rmSync(f, { force: true }); });
  for (const [file, workerWritableRoots] of [[good, [path.dirname(good)]], [unsafe, []], [alias, []], [hard, []]]) {
    for (const source of [false, true]) {
      assert.throws(() => verifyIssueOnlyOwner({}, source ? good : file, null,
        { workerWritableRoots, sourceComments: source ? file : undefined }),
        source ? /--source-comments.*decisions/ : /--owner-comments.*decisions/);
    }
  }
});

test("MONO-958: without an installed pack --verify-owner reads the approval where it was saved", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-capy-owner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home"), work = path.join(root, "capy work");
  fs.mkdirSync(home);
  const config = path.join(root, "product/.agents/mono.config.json");
  write(config, { schemaVersion: 1 });
  const env = { ...process.env, HOME: home, TMPDIR: work };
  delete env.MONO_HOME;
  const check = (comment, extra = []) => spawnSync(process.execPath, [path.join(checkout, "scripts/resolve-issue-context.mjs"),
    "--verify-owner", comment, "--config", config, ...extra], { encoding: "utf8", env });
  const owner = path.join(work, "approval.json");
  write(owner, ownerApprovalComment("owner-capy"));
  const verified = check(owner);
  assert.equal(verified.status, 0, verified.stderr);
  assert.deepEqual(JSON.parse(verified.stdout), { owner: "owner-capy", source: "line" });
  const forged = path.join(work, "forged.json");
  write(forged, { ...ownerApprovalComment("owner-capy"), author: { id: "someone-else" } });
  assert.match(check(forged).stderr, /owner mismatch: author someone-else/);
  assert.match(check(owner, ["--root", path.join(root, "product")]).stderr, /product catalog file missing/);
  const resolver = args => spawnSync(process.execPath, [path.join(checkout, "scripts/resolve-issue-context.mjs"), ...args], { encoding: "utf8", env });
  const absent = path.join(root, "bare/.agents/mono.config.json");
  const principal = resolver(["--owner-principal", "--session-user", "owner-capy", "--config", absent]);
  assert.equal(principal.status, 0, principal.stderr);
  assert.equal(principal.stdout.trim(), "owner-capy");
  assert.equal(resolver(["--verify-owner", owner, "--config", absent]).status, 0);
  write(path.join(root, "old/.agents/mono-workflow.config.json"), { issueOnlyLane: { ownerPrincipal: "pinned-owner" } });
  const pinned = path.join(root, "old/.agents/mono.config.json");
  assert.equal(resolver(["--owner-principal", "--session-user", "owner-capy", "--config", pinned]).stdout.trim(), "pinned-owner");
  assert.match(resolver(["--verify-owner", owner, "--config", pinned]).stderr, /not issueOnlyLane.ownerPrincipal pinned-owner/);
  assert.deepEqual(fs.readdirSync(home), []);
  const installed = path.join(root, "mac-home");
  write(path.join(installed, ".mono/product-catalogs.json"), { version: 1, catalogs: [path.join(root, "products")] });
  const mac = args => spawnSync(process.execPath, [path.join(checkout, "scripts/resolve-issue-context.mjs"), ...args], { encoding: "utf8", env: { ...env, HOME: installed } });
  const wrongPath = mac(["--owner-principal", "--session-user", "owner-capy", "--config", absent]);
  assert.equal(wrongPath.status, 1);
  assert.match(wrongPath.stderr, /cannot read config/);
  assert.equal(mac(["--verify-owner", owner, "--config", absent]).status, 1);
  assert.equal(mac(["--owner-principal", "--session-user", "owner-capy", "--config", pinned]).stdout.trim(), "pinned-owner");
});

test("small fix start binds the latest approval to permission, risk and the confirmed QA comment", t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-small-fix-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const root = path.join(scratch, "delivery");
  fs.mkdirSync(root);
  const fingerprint = "b".repeat(64);
  const { permission, body, legacyBody, sourceComments, fields, approval, commentId, refresh, confirm } = smallFixFixture(root, fingerprint);
  const config = path.join(root, "config.json"), comments = protectedComment("comments.json");
  const writeConfig = value => write(config, { schemaVersion: 1, issueOnlyLane: { ownerPrincipal: "owner-fixture" },
    orchestration: { smallFixes: value === undefined ? {} : { permission: value } } });
  writeConfig(permission);
  refresh();
  const check = (risk = "standard", reply = approval, extra = []) => verifyIssueOnlyOwner(
    { fingerprint, ownerApproval: { id: approval.id }, seam: { risk_class: risk } },
    ownerComments(comments, [reply, ...extra]), config, { root, sourceComments, risk });
  assert.throws(() => check(), /publication confirmation/u);
  confirm();
  for (const risk of ["tiny", "standard"]) assert.equal(check(risk).approval, approval.id);
  for (const risk of ["deep", "risky"]) assert.throws(() => check(risk), /risk/u);
  for (const line of fields)
    assert.throws(() => check("standard", { ...approval, body: approval.body.replace(line, "") }), new RegExp(line.split(":")[0], "u"));
  assert.throws(() => check("standard", { ...approval, body: approval.body.replace("/issue/TEST-1", "/issue/TEST-10") }), /Источник.*TEST-1/u);
  assert.throws(() => check("standard", { ...approval, body: approval.body.replace(permission, permission + "-other") }), /Разрешение/u);
  writeConfig(undefined);
  assert.throws(() => check(), /orchestration\.smallFixes\.permission/u);
  const owner = ownerApprovalComment('owner-fixture', '2026-12-02T11:00:00.000Z', 'fresh-owner', fingerprint);
  assert.equal(check('standard', approval, [owner]).approval, owner.id);
  assert.throws(() => check('standard', approval, [{ ...owner, author: { id: 'stranger' } }]), /author stranger/u);
  writeConfig(permission);
  refresh(body, commentId + "-copy");
  assert.throws(() => check(), /fresh.*comments/u);
  assert.throws(() => check("standard", { ...approval, body: approval.body.replace("#comment-" + commentId, "#comment-" + commentId + "-copy") }), /publication confirmation/u);
  refresh("Обычный комментарий");
  assert.throws(() => check(), /Источник.*QA certificate/u);
  refresh("```\nmono-review round receipt\n```");
  assert.throws(() => check(), /Источник.*QA certificate/u);
  const tamperHex = (text, key) => text.replace(new RegExp(`^(${key}: )([a-f0-9])`, "m"), (_, p, c) => `${p}${c === "a" ? "b" : "a"}`);
  refresh(tamperHex(body, "reportSha256"));
  assert.throws(() => check(), /Linear report digest differs/u);
  refresh(tamperHex(body, "certificateSha256"));
  assert.throws(() => check(), /Linear certificate digest differs/u);
  assert.equal(check('standard', approval, [owner]).approval, owner.id);
  refresh("Новая вводная\n\n" + body + "\n\n```text\nПояснение изменилось.\n```");
  assert.equal(check().approval, approval.id);
  refresh(legacyBody);
  assert.equal(check().approval, approval.id);
  refresh(legacyBody.replace("Fixture report", "Changed report"));
  assert.throws(() => check(), /Linear report digest differs/u);
  const stop = { ...approval, id: "stop", createdAt: "2026-12-02T11:00:00.000Z", body: "Решение владельца: остановить." };
  assert.throws(() => check("standard", approval, [stop]), /latest decision \(comment stop\)/u);
  const revoked = { ...stop, body: "mono-issue-only marker\nApproval: superseded" };
  assert.throws(() => check("standard", approval, [revoked]), /latest marker.*superseded/u);
});

async function reviewSmallFixFixture(root, scratch, { blocker = false } = {}) {
  const worktree = fs.mkdtempSync(path.join(scratch, "review-worktree-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args],
    { cwd: worktree, encoding: "utf8" }).trim();
  git("init", "-q");
  const file = "input.mjs";
  write(path.join(worktree, file), "export const value = 0;\n");
  git("add", file);
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  write(path.join(worktree, file), "export const value = 1;\n");
  git("commit", "-qam", "head");
  const head = git("rev-parse", "HEAD");
  const cases = [
    ["single", "single", false], ["group-1", "group", false], ["group-2", "group", false],
    ["danger", "danger", true, "readiness"], ["unknown-danger", "unknown-danger", null, "unknown"],
    ["closed", "closed", false], ["rejected", "rejected", false],
    ...(blocker ? [["blocked", "blocked", true, "security"]] : []),
  ];
  const findings = cases.map(([title, , danger]) => ({
    title, class: "diagnostic", file, line: 1, anchor: title, trigger: "Read the diagnostic", evidence: "The diagnostic reads value", danger,
    weight: "P1", origin: title === "blocked" ? "task" : "preexisting",
  }));
  const record = await runReviewRound({ worktree, head, base, contract: "Retain the diagnostic contract.", packRoot: checkout, risk: "risky" }, {
    runRole: async () => ({ response: { completed: true, reviewedFiles: [file], findings } }),
  });
  assert.notEqual(record.outcome, "not-reviewed", JSON.stringify(record.failures));
  // Annotate fixture-specific grouping & historical closed/rejected states so small-fix verification tests every safety boundary.
  for (const item of record.findings) {
    const row = cases.find(entry => entry[0] === item.title);
    if (!row) continue;
    const [, mergeKey, , dangerCase = null] = row;
    if (mergeKey !== item.title) item.mergeKey = mergeKey;
    if (dangerCase) item.dangerCase = dangerCase;
    if (item.title === "unknown-danger") item.dangerMaximum = null;
    if (item.title === "closed") { item.status = "closed"; item.outcome = "rejected"; item.closed = true; }
    if (item.title === "rejected") { item.status = "rejected"; item.outcome = "rejected"; }
  }
  record.successorKeys = record.findings.filter(item => !["closed", "rejected", "blocked"].includes(item.title)).map(item => item.key);
  const evidenceRoot = path.join(scratch, "host-evidence");
  const pins = path.join(root, "dispatch/TEST-9-a2/pins.json");
  write(pins, { evidenceRoot, worktree, workerWritableRoots: [path.join(root, "reports"), worktree] });
  const review = { ...roundOutcome(record, record.round.number, true), record };
  const receipt = { producer: REVIEW_PRODUCER, runId: randomUUID(), pins: { file: pins },
    consistency: { passed: true, error: null }, review };
  const historyFile = path.join(evidenceRoot, "history", `${receipt.runId}.json`);
  write(historyFile, { receipt });
  return { receipt, historyFile, worktree };
}

function useReviewSource(approval, receipt, finding) {
  return { ...approval, body: approval.body.replace(/^Источник: .+$/mu,
    `Источник: TEST-9 a2 квитанция ${receipt.runId} находка ${finding.key}\nНаходка: ${finding.title} (${finding.file})`) };
}

test("small fix start trusts only safe findings from the named host review receipt", async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-small-review-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const root = path.join(scratch, "delivery"), fingerprint = "b".repeat(64);
  fs.mkdirSync(root);
  const { permission, approval } = smallFixFixture(root, fingerprint);
  const config = path.join(root, "config.json"), comments = protectedComment("comments.json"), comment = protectedComment("approval.json");
  write(config, { schemaVersion: 1, issueOnlyLane: { ownerPrincipal: "owner-fixture" }, orchestration: { smallFixes: { permission } } });
  const { receipt, historyFile, worktree } = await reviewSmallFixFixture(root, scratch);
  const { review } = receipt;
  const finding = title => review.record.findings.find(item => item.title === title);
  const single = finding("single");
  const group = review.successors.find(item => item.keys);
  assert.equal(review.outcome, "clean-with-successors");
  assert.ok(review.successors.some(item => item.key === single.key && !item.keys));
  const grouped = review.record.findings.find(item => item.key === group.keys.find(key => key !== group.key));
  const reviewApproval = useReviewSource(approval, receipt, single);
  const cli = reply => {
    write(comment, reply);
    return spawnSync(process.execPath, [path.join(checkout, "scripts/resolve-issue-context.mjs"),
      "--verify-owner", comment, "--config", config, "--root", root, "--risk", "standard"], { encoding: "utf8" });
  };
  const refuse = (reply, pattern) => {
    const result = cli(reply);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, pattern);
  };
  const edit = transform => ({ ...reviewApproval, body: transform(reviewApproval.body) });
  await t.test("single and grouped member match their own title and file without source comments", () => {
    for (const item of [single, grouped]) {
      assert.equal(item.dangerMaximum, false);
      const reply = useReviewSource(approval, receipt, item);
      pass(cli(reply));
      assert.equal(verifyIssueOnlyOwner({ fingerprint, ownerApproval: { id: reply.id }, seam: { risk_class: "standard" } },
        ownerComments(comments, [reply]), config, { root }).approval, reply.id);
    }
  });
  await t.test("receipt location, producer and attempt binding", () => {
    fs.unlinkSync(historyFile);
    for (const dir of [path.join(root, "reports"), worktree]) {
      const copy = path.join(dir, path.basename(historyFile));
      write(copy, { receipt });
      refuse(reviewApproval, /small fix: Источник: .*history/u);
      fs.symlinkSync(copy, historyFile);
      refuse(reviewApproval, /small fix: Источник: .*history/u);
      fs.unlinkSync(historyFile);
    }
    for (const suffix of ["TEST-8-a2", "TEST-9-a1"]) {
      write(historyFile, { receipt: { ...receipt, pins: { file: path.join(root, "dispatch", suffix, "pins.json") } } });
      refuse(reviewApproval, /small fix: Источник: .*pins\.file/u);
    }
    write(historyFile, { receipt: { ...receipt, producer: "other-producer" } });
    refuse(reviewApproval, /small fix: Источник: .*producer/u);
    write(historyFile, { receipt: { ...receipt, consistency: { passed: false, error: "head or base changed during verification" } } });
    refuse(reviewApproval, /small fix: Источник: .*consistency/u);
    write(historyFile, { receipt });
  });
  await t.test("only explicitly safe and open actual successors qualify", async () => {
    for (const [title, danger] of [["danger", true], ["unknown-danger", null]]) {
      const item = finding(title);
      assert.equal(item.dangerMaximum, danger);
      assert.ok(review.record.successorKeys.includes(item.key));
      refuse(useReviewSource(approval, receipt, item), /small fix: Источник: .*dangerMaximum/u);
    }
    const altered = structuredClone(receipt);
    const alteredFinding = altered.review.record.findings.find(item => item.key === single.key);
    delete alteredFinding.dangerMaximum;
    write(historyFile, { receipt: altered });
    refuse(reviewApproval, /small fix: Источник: .*dangerMaximum/u);
    alteredFinding.dangerMaximum = false;
    altered.review.record.successorKeys.push(single.key);
    altered.review.successors = altered.review.successors.filter(item => item.key !== single.key);
    write(historyFile, { receipt: altered });
    refuse(reviewApproval, /small fix: Источник: .*review\.successors/u);
    write(historyFile, { receipt });
    for (const title of ["closed", "rejected", "unknown"]) {
      const item = title === "unknown" ? { ...single, key: "f".repeat(64) } : finding(title);
      refuse(useReviewSource(approval, receipt, item), /small fix: Источник: .*review\.successors/u);
    }
    const blocked = await reviewSmallFixFixture(root, scratch, { blocker: true });
    assert.deepEqual(blocked.receipt.review.successors, []);
    refuse(useReviewSource(approval, blocked.receipt, single), /small fix: Источник: .*review\.successors/u);
  });
  await t.test("visible finding must match title and file", () => {
    refuse(edit(body => body.replace("Находка: single", "Находка: altered")), /small fix: Находка: .*title/u);
    refuse(edit(body => body.replace("(input.mjs)", "(other.mjs)")), /small fix: Находка: .*file/u);
    refuse(edit(body => body.replace(/^Находка: .+$/mu, "")), /small fix: Находка:/u);
  });
});

test("MONO-612 QA CLI automatically detects the Save difference and records an accepted decision", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-screen-cli-")), issue = "MONO-999";
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const design = screenDesignFixture(path.join(root, "snapshot"), issue);
  const build = design.capture(root, "a".repeat(40), actual => { actual.children[1].props.label = "Save"; });
  const cli = (...args) => spawnSync(process.execPath, [path.join(checkout, "scripts/orchestrator/qa.mjs"), ...args], { encoding: "utf8" });
  const approved = path.join(root, "snapshot/design/01-settings-default.json");
  const result = JSON.parse(pass(cli("screen-compare", "--approved", approved, "--build", build.screens[0].composition, "--tool", "wonder")));
  assert.deepEqual(result.differences.map(({ point }) => point), ["children/2/props/label"]);
  assert.match(result.differences[0].description, /Save changes.*Save/);
  const accept = ["screen-accept", "--root", root, "--issue", issue, "--screen", "Settings", "--point", "default/children/2/props/label",
    "--description", result.differences[0].description, "--decision", "update-design", "--reason", "Approved wording."];
  assert.match(cli(...accept).stderr, /needs the screen link/);
  const row = JSON.parse(pass(cli(...accept, "--link", "https://example.test/working-file/settings")));
  assert.equal(row.status, "принято");
  assert.equal(row.head, undefined);
});

test("MONO-956 QA CLI compares a Capy page design like Paper", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-screen-cli-")), issue = "MONO-999";
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const design = screenDesignFixture(path.join(root, "snapshot"), issue, { tool: "page" });
  const build = design.capture(root, "a".repeat(40), actual => { actual.children[1].text = "Save"; });
  const cli = (...args) => spawnSync(process.execPath, [path.join(checkout, "scripts/orchestrator/qa.mjs"), ...args], { encoding: "utf8" });
  const compare = tool => JSON.parse(pass(cli("screen-compare", "--approved", path.join(root, "snapshot/design/01-settings-default.json"),
    "--build", build.screens[0].composition, "--tool", tool))).differences;
  assert.ok(compare("page").length);
  assert.deepEqual(compare("page"), compare("paper"));
});

test("MONO-1309 QA CLI help shows <state>/<point>, screen-accept warns without refusing, and screen-check mentions unmatched accept remarks only", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-1309-cli-")), issue = "MONO-999";
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = (...args) => spawnSync(process.execPath, [path.join(checkout, "scripts/orchestrator/qa.mjs"), ...args], {
    encoding: "utf8",
    env: { ...process.env, MONO_HOST: "cli" },
  });

  // Usage/help names <state>/<point> for screen-accept.
  const help = cli("unknown-command");
  assert.match(help.stderr, /screen-accept[^\n]*--point <state>\/<point>/);

  // Without any snapshot under root, screen-accept succeeds with a warning on stderr and in JSON.
  const noSnap = cli("screen-accept", "--root", root, "--issue", "MONO-998", "--screen", "Settings", "--point", "card/padding",
    "--description", "Padding differs.", "--decision", "accept", "--reason", "Before snapshot.");
  assert.equal(noSnap.status, 0, noSnap.stderr);
  assert.match(noSnap.stderr, /нет.*снимк/iu);
  assert.match(JSON.parse(noSnap.stdout).warning ?? "", /<state>\/<point>/);

  // With an approved snapshot, missing state still saves the record and warns with the matching <state>/<point>.
  const attemptDir = path.join(root, "dispatch", `${issue}-a1`), pinsFile = path.join(attemptDir, "pins.json");
  fs.mkdirSync(attemptDir, { recursive: true });
  fs.writeFileSync(pinsFile, JSON.stringify({ screenCheck: true }));
  const design = screenDesignFixture(path.join(attemptDir, "snapshot"), issue);
  const bad = cli("screen-accept", "--root", root, "--issue", issue, "--screen", "Settings", "--point", "children/2/props/label",
    "--description", 'Ожидалось "Save changes". Получено "Save".', "--decision", "accept", "--reason", "Forgot state.");
  assert.equal(bad.status, 0, bad.stderr);
  assert.match(bad.stderr, /<state>\/<point>/);
  assert.match(bad.stderr, /default\/children\/2\/props\/label/);
  assert.equal(JSON.parse(bad.stdout).status, "принято");
  assert.match(JSON.parse(bad.stdout).warning ?? "", /default\/children\/2\/props\/label/);

  // update-design entry does not appear in unmatchedAccepted.
  const upd = cli("screen-accept", "--root", root, "--issue", issue, "--screen", "Settings", "--point", "default/screen/layout/padding",
    "--description", "Updated mockup.", "--decision", "update-design", "--reason", "Mockup updated.", "--link", "https://example.test/design");
  assert.equal(upd.status, 0, upd.stderr);
  assert.equal(JSON.parse(upd.stdout).warning, undefined);

  // Unmatched decision:"accept" remark is reported by screen-check in stdout JSON and stderr, while update-design is silent.
  const head = "a".repeat(40);
  const itemsFile = path.join(root, "items.json"), findingsFile = path.join(root, "findings.json"), shot = path.join(root, "shot.png");
  fs.writeFileSync(shot, "png");
  fs.writeFileSync(itemsFile, JSON.stringify([{ id: "L", source: "design", kind: "look", artboard: "settings", mode: "default", expectation: "Settings matches." }]));
  pass(cli("screen-items", "--pins", pinsFile, "--head", head, "--items", itemsFile));
  const comparison = design.capture(root, head, actual => { actual.children[1].props.label = "Save"; });
  fs.writeFileSync(findingsFile, JSON.stringify({
    items: [{ id: "L", outcome: "holds", actual: 'Ожидалось "Save changes". Получено "Save".', evidence: [shot] }],
    comparison,
  }));
  const checked = cli("screen-check", "--pins", pinsFile, "--head", head, "--findings", findingsFile, "--report", "https://linear.app/x#comment-1");
  assert.equal(checked.status, 0, checked.stderr);
  const payload = JSON.parse(checked.stdout);
  assert.equal(payload.outcome, "mismatches");
  assert.deepEqual(payload.unmatchedAccepted.map(row => `${row.screen}/${row.point}`), ["Settings/children/2/props/label"]);
  assert.match(checked.stderr, /Settings\/children\/2\/props\/label/);
  assert.doesNotMatch(checked.stderr, /screen\/layout\/padding/);
});

const fixtureProcessExists = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; }
};
const stopFixtureProcess = async pid => {
  if (!pid || !fixtureProcessExists(pid)) return;
  const signal = value => { try { process.kill(pid, value); } catch (error) { if (error.code !== "ESRCH") throw error; } };
  signal("SIGTERM");
  let deadline = Date.now() + 5000;
  while (fixtureProcessExists(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  if (fixtureProcessExists(pid)) {
    signal("SIGKILL"); deadline = Date.now() + 5000;
    while (fixtureProcessExists(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(fixtureProcessExists(pid), false, `fixture pid ${pid} must no longer exist`);
};
async function stopFixtureCollection(root, issue, attempt) {
  const directory = path.join(root, "consumed", `${issue}-a${attempt}`);
  const read = name => {
    try { return readJson(path.join(directory, name)); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  };
  // The collector can register a gate while stopping. Wait for it first, then
  // stop any detached gate still recorded after its collector has exited.
  await stopFixtureProcess(read("collector.json")?.pid);
  await stopFixtureProcess(read("collection-running.json")?.gate?.pid);
}
const fixtureProcesses = () => {
  const pids = new Set(), registrations = new Map(), retired = new Set();
  const track = pid => { if (pid) pids.add(pid); return pid; };
  const registry = file => {
    if (fs.existsSync(file)) for (const worker of Object.values(readJson(file))) {
      const registration = JSON.stringify([file, worker.pid, worker.spawned_at, worker.last_resume?.registeredAt]);
      if (retired.has(registration)) continue;
      track(worker.pid);
      if (!registrations.has(worker.pid)) registrations.set(worker.pid, new Set());
      registrations.get(worker.pid).add(registration);
    }
  };
  const stop = async pid => {
    if (!pids.has(pid)) return;
    await stopFixtureProcess(pid);
    pids.delete(pid);
    for (const registration of registrations.get(pid) ?? []) retired.add(registration);
  };
  const cleanup = async () => {
    const results = await Promise.allSettled([...pids].map(stop));
    const failures = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, "fixture process cleanup failed");
    assert.equal(pids.size, 0, "all tracked fixture processes have exited");
  };
  return { track, registry, stop, cleanup };
};

const fixtureReady = child => new Promise((resolve, reject) => {
  const finished = error => {
    child.off("message", ready); child.off("error", failed); child.off("close", closed);
    if (error) reject(error); else resolve();
  };
  const ready = () => finished();
  const failed = error => finished(error);
  const closed = () => finished(new Error("fixture child exited before readiness"));
  child.once("message", ready); child.once("error", failed); child.once("close", closed);
});

test("removed flags are unknown to dispatch", () => {
  for (const flag of ["--review-dataset", "--review-dataset-version", "--handshake", "--gates"]) {
    const result = spawnSync(process.execPath, [path.join(checkout, "scripts/orchestrator/dispatch.mjs"), "--root", os.tmpdir(), flag, "1"], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr + result.stdout, new RegExp("unknown.*" + flag.slice(2), "i"));
  }
});

test("fixture cleanup waits for its own delayed child to exit", async () => {
  const child = spawn(process.execPath, ["-e", `
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 200));
setInterval(() => {}, 1000);
process.send("ready");
`], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exited = new Promise(resolve => child.once("close", resolve));
  try {
    await fixtureReady(child);
    await stopFixtureProcess(child.pid);
    assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" }, `fixture pid ${child.pid} must no longer exist`);
  } finally { child.kill("SIGKILL"); await exited; }
});

test("fixture readiness rejects a child that exits before ready", async () => {
  const child = spawn(process.execPath, ["-e", "process.exit(1)"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exited = new Promise(resolve => child.once("close", resolve));
  try { await assert.rejects(fixtureReady(child), /exited before readiness/u); }
  finally { child.kill("SIGKILL"); await exited; }
});

test("launch pins are immutable: amended attempts and pins versions are refused", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-immutable-pins-"));
  try {
    const file = path.join(scratch, 'pins.json'), idea = { path: '/saved/idea', projectId: ideaProjectId, digest: 'a'.repeat(64) };
    atomicJson(file, { packVersion: '0.32.0', idea });
    const entry = { pins: { file, digest: createHash('sha256').update(fs.readFileSync(file)).digest('hex') } };
    assert.deepEqual(effectivePins(entry).idea, idea);
    atomicJson(path.join(scratch, 'pins.v1.json'), { pinsVersion: 1, risk: 'risky' });
    assert.throws(() => effectivePins({ ...entry, pinsVersion: 1 }), /pins versions no longer exist; start a new attempt on the same branch/u,
      'an escalated risk is never silently read back as the launch risk');
    assert.deepEqual(collectionPinsBinding(entry), entry.pins);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test("snapshot document sections ignore a nested Issue copy", () => {
  for (const depth of [2, 3]) {
    const body = fixture("nested-issue-sections.md").replace(/^## /gmu, "#".repeat(depth) + " ");
    for (const [title, content] of [
      ["Готовность агента", "AFK (агент справится без тебя): синтетическая проверка."],
      ["Что сделать", "Использовать разделы самой задачи."],
      ["Как проверить", "Проверить разделы и снимок."],
    ]) assert.equal(section(body, title, true), `# ${title}\n${content}`);
    assert.deepEqual(extractSnapshot(body, "- R1. Требование.\n", "- U1. Решение.\n").ids, ["R1", "U1"]);
    assert.ok(section(body, "Снимок контекста", true).includes(`${"#".repeat(depth)} Покрытие PRD/Spec\nR99, U99`));
  }
});

test("snapshot document sections retain duplicate and missing refusals", () => {
  const body = fixture("nested-issue-sections.md");
  assert.throws(() => section(body + "\n# Готовность агента\nAFK\n", "Готовность агента", true), /missing or duplicate section: Готовность агента/u);
  const nestedOnly = body.replace("# Готовность агента\nAFK (агент справится без тебя): синтетическая проверка.\n", "");
  assert.throws(() => section(nestedOnly, "Готовность агента", true), /missing or duplicate section: Готовность агента/u);
  assert.equal(section(nestedOnly, "Готовность агента"), "");
  assert.throws(() => extractSnapshot(body.replace("# Покрытие PRD/Spec\nR1, U1\n", ""), "", ""), /missing or duplicate section: Покрытие PRD\/Spec/u);
});

test("snapshot extracts R and U lines written by the PRD and Tech Spec templates", () => {
  // MONO-561: the template example lines are what stages copy; they must stay extractable.
  const block = name => /```markdown\n([\s\S]*?)\n```/u.exec(fs.readFileSync(new URL(`../templates/${name}`, import.meta.url), "utf8"))[1];
  const result = extractSnapshot(issueFor("R1, U1"), block("prd.md"), block("tech-spec.md"));
  assert.deepEqual(result.ids, ["R1", "U1"]);
  assert.ok(result.prd.includes("- R1. ") && result.spec.includes("- U1. "));
  // A condition moved out of the requirement reaches the worker only when coverage names its example.
  const prd = "## Требования\n\n- R2. Один раз.\n  Примеры: AE1.\n\n## Примеры приемки\n\n- AE1 (часовой пояс). Покрывает R2. Дано смена пояса, тогда одно напоминание.\n";
  assert.ok(extractSnapshot(issueFor("R2, AE1"), prd, "").prd.includes("Дано смена пояса"));
});

test("snapshot document sections under a sole title preserve common section bytes", () => {
  const prd = "# PRD: Пример\n## Кратко\nОбщее описание.\n## Требования\n- R1. Требование.\n## Допущения\n### Кратко\nВложенное описание.\n";
  const spec = "# Tech Spec: Пример\n## Кратко\nОбщее решение.\n## Решения\n- U1. Реализация.\n## Детали\n### Кратко\nВложенное решение.\n";
  const result = extractSnapshot(issueFor("R1, U1"), prd, spec);
  assert.equal(result.prd, "## Кратко\nОбщее описание.\n\n- R1. Требование.\n\n## Допущения\n### Кратко\nВложенное описание.\n");
  assert.equal(result.spec, "## Кратко\nОбщее решение.\n\n- U1. Реализация.\n");
  assert.equal(section(prd, "Кратко", true), "## Кратко\nОбщее описание.");
  assert.equal(section(spec.replace("## Кратко\nОбщее решение.\n", ""), "Кратко"), "");
  assert.throws(() => section(prd + "\n## Кратко\nДубликат.\n", "Кратко"), /missing or duplicate section/u);
  assert.equal(section("# Один\n## Кратко\nОдин.\n# Два\n## Кратко\nДва.\n", "Кратко"), "");
});

test("snapshot U12 named contracts", async t => {
  for (const name of fs.readdirSync(path.join(checkout, "scripts/fixtures")).filter(name => /^snapshot-u12-.*\.json$/u.test(name) && !name.endsWith("package-bytes.json"))) {
    await t.test(name, () => {
      const input = JSON.parse(fixture(name));
      const run = () => extractSnapshot(input.issue ?? issueFor(input.coverage), input.prd ?? "", input.spec ?? "");
      if (input.error) { assert.throws(run, error => error.message === input.error); return; }
      const result = run();
      assert.equal(result.full, input.full ?? false);
      if (input.ids) assert.deepEqual(result.ids, input.ids);
      if (input.note) assert.ok(result.note.includes(input.note));
      for (const text of input.includes ?? []) assert.ok(result.prd.includes(text), text);
      for (const text of input.specIncludes ?? []) assert.ok(result.spec.includes(text), text);
      for (const text of input.once ?? []) assert.equal(result.prd.split(text).length - 1, 1, text);
      for (const text of input.excludes ?? []) assert.ok(!result.prd.includes(text), text);
      if (input.full) { assert.equal(result.prd, input.prd); assert.equal(result.spec, input.spec ?? ""); }
    });
  }
});

test("snapshot-single-task-short-record: compressed U coverage retains decisions and preapply", () => {
  const input = JSON.parse(fixture("snapshot-single-task-short-record.json"));
  const result = extractSnapshot(input.issue, input.prd, input.spec);
  assert.equal(result.full, false);
  assert.deepEqual(result.ids, ["R1", "U1", "U2"]);
  assert.match(result.prd, /R1\. Источник виден/u);
  assert(!result.prd.includes("R2."));
  for (const decision of ["U1. Источник после имени", "U2. Настройка источника"]) assert(result.spec.includes(decision));
  assert(!result.spec.includes("U3."));
  assert.deepEqual(preapplyManifest(input.issue, input.prd, result.spec, false).entries, input.entries);
  assert.deepEqual(preapplyManifest(input.issue, input.prd, input.spec, false).entries, input.entries);
  const withoutConfig = issueFor("R1, U1");
  assert.equal(preapplyManifest(withoutConfig, input.prd, input.spec, false), null);
  assert(!extractSnapshot(withoutConfig, input.prd, input.spec).spec.includes("Предприменение"));
  assert.throws(() => preapplyManifest(input.issue, input.prd,
    result.spec.replace(input.entries[0].sha256, "0".repeat(64)), false), /sha256 mismatch/u);
});

test("snapshot U12 package extracts retain baseline bytes", () => {
  for (const expected of JSON.parse(fixture("snapshot-u12-package-bytes.json"))) {
    assert.deepEqual(extractSnapshot(issueFor(expected.coverage), fixture("cheap-waves-prd.md"), fixture("cheap-waves-spec.md")),
      { full: expected.full, note: expected.note, ids: expected.ids, prd: expected.prd, spec: expected.spec });
  }
});

test("snapshot grammar: template sections, exact IDs, source fixtures, closure and ambiguity", () => {
  const templateBody = text => /```markdown\n([\s\S]*?)```/u.exec(text)[1];
  const prd = templateBody(fixture("prd-template.md")).replace("## Требования", "## Требования\n\n- R1. Requirement.").replace("## Примеры приемки", "## Примеры приемки\n\n- AE1. Покрывает R1. Example.");
  const spec = templateBody(fixture("spec-template.md")).replace("## Единицы реализации", "## Единицы реализации\n\n### U1 (implementation; R1; I1)\nImplementation.");
  const templates = extractSnapshot(issueFor("AE1, U1"), prd, spec);
  assert.deepEqual(new Set(templates.ids), new Set(["AE1", "U1", "R1"]));
  assert.match(templates.prd, /## Допущения/u); assert.match(templates.spec, /## Архитектура/u);
  const measured = extractSnapshot(issueFor("R8–R9, U5′, U1"), fixture("mono-92-prd.md"), fixture("mono-92-spec.md"));
  assert.equal(measured.full, false); assert.ok(measured.ids.includes("R3"), "inline coverage reaches R3");
  assert.match(measured.prd, /\* R8 /u); assert.match(measured.spec, /\* U5′ /u);
  const noOptional = fixture("mono-92-spec.md").replace(/## Что может сломаться и как защищаемся\n[\s\S]*?(?=\n## )/u, "");
  assert.doesNotThrow(() => extractSnapshot(issueFor("U1"), fixture("mono-92-prd.md"), noOptional), "absent optional section is skipped");
  const cheap = extractSnapshot(issueFor("AE3а, U5, U6"), fixture("cheap-waves-prd.md"), fixture("cheap-waves-spec.md"));
  assert.equal(cheap.full, false); assert.ok(cheap.ids.includes("R1")); assert.match(cheap.prd, /AE3а/u);
  const cheapInline = fixture("cheap-waves-spec.md").replace("- U6 (команды, адаптер, сеансы)", "- U6 (команды, адаптер, сеансы; R1, R3; I2)");
  assert.ok(extractSnapshot(issueFor("U6"), fixture("cheap-waves-prd.md"), cheapInline).ids.includes("R3"), "package inline coverage fixture reaches its additional requirement");
  assert.deepEqual(references("R8-R9, AE3а, U5′, U5'"), ["R8", "R9", "AE3а", "U5′", "U5'"]);
  assert.throws(() => extractSnapshot(issueFor("R99"), prd, spec), /unknown.*R99/u);
  assert.throws(() => extractSnapshot(issueFor("AE1"), prd.replace("Покрывает R1", "Покрывает R99"), spec), /unknown.*R99/u);
  const duplicate = extractSnapshot(issueFor("R1"), prd + "\n- R1. Duplicate.\n", spec);
  assert.equal(duplicate.full, true); assert.equal(duplicate.prd, prd + "\n- R1. Duplicate.\n"); assert.match(duplicate.note, /Duplicate/u);
  assert.throws(() => extractSnapshot(issueFor("R99"), duplicate.prd, spec), /unknown/u);
  const cycle = extractSnapshot(issueFor("R1"), "## Кратко\nBrief\n- R1. Покрывает R2. One\n- R2. Покрывает R1. Two", "## Кратко\nSpec\n");
  assert.deepEqual(cycle.ids, ["R1", "R2"]);
  const fenced = "## Кратко\nBrief\n```\n- R1. Not a definition\n```\n- R1. Real definition\n  details\n- R2. Other\n";
  assert.equal(extractSnapshot(issueFor("R1"), fenced, spec).full, false);
  for (const marker of ["`", "~"]) {
    const nestedFence = ["### R1. Requirement", "Before example.", `${marker.repeat(4)}markdown`,
      marker.repeat(3), "### R99. Example heading", "- R98. Example list item", marker.repeat(3),
      `${marker.repeat(4)} still-example`, "### R97. Example after an invalid closing fence",
      marker.repeat(5), "After example.", "### R2. Next requirement", "Unselected content."].join("\n");
    const extracted = extractSnapshot(issueFor("R1"), nestedFence, spec);
    assert.match(extracted.prd, /After example\./u, "shorter or info-bearing delimiters cannot close the outer fence");
    assert.ok(!extracted.prd.includes("Unselected content"));
    for (const id of ["R99", "R98", "R97"]) assert.throws(() => extractSnapshot(issueFor(id), nestedFence, spec), /unknown/u);
  }
  const headingBoundary = "## Требования\n### R1 Requirement\nSelected content.\n#### Details\nSeparate section. Покрывает R99.\n";
  const headingExtract = extractSnapshot(issueFor("R1"), headingBoundary, spec);
  assert.match(headingExtract.prd, /Selected content/u); assert.ok(!headingExtract.prd.includes("Separate section"), "contract ends at the next heading regardless of its level");
  for (const marker of ["#", "####", "#####", "######"]) {
    assert.throws(() => extractSnapshot(issueFor("R1"), `${marker} R1. Internal note\nNo contracted definition.\n`, spec), /unknown.*R1/u);
  }
  assert.match(extractSnapshot(issueFor("R1"), "## R1. Requirement\nContent\n", spec).prd, /Content/u);
  assert.throws(() => renderDispatch("{{missing}}", {}), /unfilled/u);
});

test("extract-stops-at-any-peer-definition: unrelated coverage stays outside a selected definition", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-peer-definition-"));
  try {
    for (const next of ["AE1", "U1", "I1", "A1", "F1", "R2"]) {
      const file = path.join(scratch, "prd.md");
      write(file, `## Требования\n- R1. Selected requirement.\n  Selected detail.\n* ${next}. Unselected neighbour. Покрывает R99.\n  Other detail.\n`);
      const extracted = extractSnapshot(issueFor("R1"), fs.readFileSync(file, "utf8"), "");
      assert.deepEqual(extracted.ids, ["R1"]);
      assert.match(extracted.prd, /Selected detail/u);
      assert.ok(!extracted.prd.includes("Unselected neighbour"), next);
      assert.throws(() => extractSnapshot(issueFor("R99"), fs.readFileSync(file, "utf8"), ""), /unknown.*R99/u);
    }
    const nested = extractSnapshot(issueFor("R1"), "- R1. Parent.\n  - AE1. Nested detail.\n- U1. Peer. Покрывает R99.\n", "");
    assert.match(nested.prd, /Nested detail/u, "a nested list definition is not a peer boundary");
    assert.ok(!nested.prd.includes("Peer."));
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test("extract-stops-on-list-outdent: a nested selection cannot copy an outer neighbour", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-outdent-definition-"));
  try {
    for (const next of ["R2", "AE1", "U1", "I1", "A1", "F1"]) {
      for (const indent of ["", "  "]) {
        const file = path.join(scratch, "prd.md");
        write(file, `## Требования\n    - R1. Selected nested definition.\n      Selected detail.\n${indent}- ${next}. Outer neighbour. Покрывает R99.\n`);
        const extracted = extractSnapshot(issueFor("R1"), fs.readFileSync(file, "utf8"), "");
        assert.deepEqual(extracted.ids, ["R1"]);
        assert.match(extracted.prd, /Selected detail/u);
        assert.ok(!extracted.prd.includes("Outer neighbour"), next);
        assert.throws(() => extractSnapshot(issueFor("R99"), fs.readFileSync(file, "utf8"), ""), /unknown.*R99/u);
      }
    }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test("extract-mixed-indent-columns: retain deeper detail and stop at equal or shallower columns", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-tab-definition-"));
  try {
    for (const [parent, child, next] of [["  ", "\t", ""], ["\t", "\t\t", "  "], [" \t", "\t  ", "   "], ["\t", "\t  ", "    "]]) {
      const file = path.join(scratch, "prd.md");
      write(file, `## Требования\n- A1. Outer context.\n${parent}- R1. Selected requirement.\n${child}- AE1. Retained nested detail.\n${next}- U1. Unselected neighbour. Покрывает R99.\n`);
      const extracted = extractSnapshot(issueFor("R1"), fs.readFileSync(file, "utf8"), "");
      assert.deepEqual(extracted.ids, ["R1"]);
      assert.match(extracted.prd, /Retained nested detail/u);
      assert.ok(!extracted.prd.includes("Unselected neighbour"));
      assert.throws(() => extractSnapshot(issueFor("R99"), fs.readFileSync(file, "utf8"), ""), /unknown.*R99/u);
    }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test("extract-indented-heading-boundaries: valid indentation retains definitions and common sections", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-heading-indent-"));
  try {
    for (const indent of [" ", "  ", "   "]) {
      for (const level of [1, 2, 3, 4, 5, 6]) {
        const file = path.join(scratch, "prd.md");
        write(file, `${indent}## Кратко\nRequired common context.\n## Требования\n${indent}### R1 Requirement\nSelected content.\n${indent}${"#".repeat(level)} Details\nUnselected content. Покрывает R99.\n`);
        const extracted = extractSnapshot(issueFor("R1"), fs.readFileSync(file, "utf8"), "");
        assert.deepEqual(extracted.ids, ["R1"]);
        assert.match(extracted.prd, /Required common context/u);
        assert.match(extracted.prd, /Selected content/u);
        assert.ok(!extracted.prd.includes("Unselected content"));
        assert.throws(() => extractSnapshot(issueFor("R99"), fs.readFileSync(file, "utf8"), ""), /unknown.*R99/u);
      }
    }
    const code = "## Требования\n### R1 Requirement\nSelected content.\n\n    ### R2 Code example\n";
    assert.match(extractSnapshot(issueFor("R1"), code, "").prd, /R2 Code example/u);
    assert.throws(() => extractSnapshot(issueFor("R2"), code, ""), /unknown.*R2/u);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test("extract-fence-indent: indented delimiter text cannot close or open a top-level fence", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-fence-indent-"));
  try {
    for (const character of ["`", "~"]) {
      for (const indent of ["    ", "\t", "  \t"]) {
        const fence = character.repeat(3), file = path.join(scratch, "prd.md");
        write(file, `## Требования\n### R1 Requirement\n${fence}markdown\n${indent}${fence}\n### R99 Example\n${fence}\nAfter example.\n### R2 Requirement\nSecond selected detail.\n`);
        const source = fs.readFileSync(file, "utf8");
        assert.match(extractSnapshot(issueFor("R1"), source, "").prd, /After example/u);
        assert.match(extractSnapshot(issueFor("R2"), source, "").prd, /Second selected detail/u);
        assert.throws(() => extractSnapshot(issueFor("R99"), source, ""), /unknown.*R99/u);
        assert.match(extractSnapshot(issueFor("R2"), `## Требования\n${indent}${fence}\n### R2 Requirement\n`, "").prd, /R2 Requirement/u);
      }
      for (const indent of ["", " ", "  ", "   "]) {
        const fence = character.repeat(3);
        assert.match(extractSnapshot(issueFor("R2"), `## Требования\n${indent}${fence}\n### R99 Example\n${indent}${fence}\n### R2 Requirement\n`, "").prd, /R2 Requirement/u);
      }
    }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test("extract-empty-and-closed-headings: section titles normalize while every heading ends a definition", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-empty-heading-"));
  try {
    for (const ending of ["", " ##", "\t###  "]) {
      for (const empty of ["#", "##", "### ###", "   ####\t### \t"]) {
        const file = path.join(scratch, "prd.md");
        write(file, `## Кратко${ending}\nRequired common context.\n## Требования\n### R1 Requirement${ending}\nSelected detail.\n${empty}\nUnselected coverage. Покрывает R99.\n`);
        const extracted = extractSnapshot(issueFor("R1"), fs.readFileSync(file, "utf8"), "");
        assert.match(extracted.prd, /Required common context/u);
        assert.match(extracted.prd, /Selected detail/u);
        assert.ok(!extracted.prd.includes("Unselected coverage"));
        assert.throws(() => extractSnapshot(issueFor("R99"), fs.readFileSync(file, "utf8"), ""), /unknown.*R99/u);
      }
    }
    assert.match(extractSnapshot(issueFor("R1"), "## Требования\n### R1 Requirement\n#hashtag\n####### Too many\nRetained detail.\n", "").prd, /Retained detail/u);
    assert.equal(section("## Literal#\nRetained text.\n", "Literal#"), "## Literal#\nRetained text.");
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test("dispatch-placeholder-scope: inserted Issue fields stay literal and template holes refuse", () => {
  assert.equal(renderDispatch("Issue: {{issue_body}}", { issue_body: "Use {{field_name}} and {{}} literally." }),
    "Issue: Use {{field_name}} and {{}} literally.");
  for (const template of ["{{missing}}", "{{}}", "{{issue_body}} {{missing}}"])
    assert.throws(() => renderDispatch(template, { issue_body: "Issue text" }), /unfilled dispatch placeholder/u);
  assert.throws(() => renderDispatch("{{issue_body}}", { issue_body: "" }), /unfilled dispatch placeholder/u);
  const realTemplate = fs.readFileSync(path.join(checkout, "skills/orchestrator/templates/orchestrator-dispatch.md"), "utf8");
  for (const retired of ["{{outcome}}", "{{verification_items}}", "{{constraints}}", "{{decisions}}", "{{model_routes}}", "{{preflight_pins}}"])
    assert.equal(realTemplate.includes(retired), false, `retired duplicate placeholder ${retired} must stay removed`);
  assert.equal(renderDispatch("a\n<!-- screen-check:start -->\nSC\n<!-- screen-check:end -->\nb", {}), "a\nb");
  assert.match(renderDispatch("a\n<!-- screen-check:start -->\nSC\n<!-- screen-check:end -->\nb", { screen_check: true }), /SC/u);
  assert.equal(renderDispatch("a\n<!-- issue-only:start -->\n- Marker: {{marker}}\n<!-- issue-only:end -->\nb", {}), "a\nb");
  assert.match(renderDispatch("a\n<!-- issue-only:start -->\n- Marker: {{marker}}\n<!-- issue-only:end -->\nb", { issue_only: true, marker: "m1" }), /- Marker: m1/u);
  assert.equal(renderDispatch("a\n<!-- project-brief:start -->\n- Бриф: {{project_brief}}\n<!-- project-brief:end -->\nb", {}), "a\nb");
  assert.match(renderDispatch("a\n<!-- project-brief:start -->\n- Бриф: {{project_brief}}\n<!-- project-brief:end -->\nb", { include_brief: true, project_brief: "Краткий бриф" }), /- Бриф: Краткий бриф/u);
});

// A real executable is invoked for every lock read. The process consuming
// the table is its parent, including when a detached collector reads it.
const callerPs = `#!/bin/bash
for arg do
  if [[ "$arg" == -axo ]]; then
    echo "$PPID 1 $PPID S $UID fixture-start"
    exit 0
  fi
done
echo fixture-start
`;

const codexFixtureStub = threadId => `#!/usr/bin/env node\n${ownerWatchdog()}\nif (process.argv[2] === "debug") process.exit(1);\nconsole.log(JSON.stringify({type:"thread.started",thread_id:${JSON.stringify(threadId)}}));setInterval(()=>{},1000);\n`;

test("installed command workflow on scratch: refusals, dispatch, sessions, round admission and task change", async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-command-fixture-"));
  guardScratch(scratch);
  const catalog = registerFixtureCatalog(scratch);
  const skills = path.join(scratch, "skills"), root = path.join(scratch, "orchestrator"), repo = path.join(scratch, "repo"), bin = path.join(scratch, "bin"), temp = path.join(scratch, "worker-temp");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  const processes = fixtureProcesses();
  const run = (cmd, args, cwd = checkout) => {
    const result = spawnSync(cmd, args, { cwd, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    processes.registry(path.join(root, "workers.json"));
    processes.registry(path.join(scratch, "lane-orchestrator/workers.json"));
    return result;
  };
  const git = (...args) => pass(run("git", args, repo));
  let livePid;
  try {
    for (const directory of [repo, bin, temp, path.join(root, "reports")]) fs.mkdirSync(directory, { recursive: true });
    copyPluginFixture(skills);
    const runtime = path.join(skills, "scripts");
    for (const script of ["dispatch", "collector"]) pass(run(process.execPath, [path.join(runtime, `orchestrator/${script}.mjs`), "--help"]));
    write(path.join(bin, "codex"), codexFixtureStub("fixture-thread")); fs.chmodSync(path.join(bin, "codex"), 0o700);
    // The collector started with the attempt reads its own process group from the table.
    write(path.join(bin, "ps"), callerPs); fs.chmodSync(path.join(bin, "ps"), 0o700);
    atomicJson(path.join(root, "control.json"), { state: "active", halt: false }); atomicJson(path.join(root, "workers.json"), {}); writeWatcherFixture(root, env);
    git("init", "-b", "main");
    const origin = path.join(scratch, "origin.git"); pass(run("git", ["init", "--bare", origin])); git("remote", "add", "origin", origin);
    const config = path.join(repo, ".agents/mono-workflow.config.json");
    write(config, { projectName: "Fixture", ideaGate: { since: '2026-10-17' }, researchGate: { since: '2026-10-19' }, orchestration: { transport: "codex-cli", ship: { greptile: { mode: 'none' } }, dispatch: { product: "fixture", evidenceRoot: path.join(scratch, "evidence"), openDecisions: 0,
      verification: { command: "node", args: ["scripts/verify.mjs"] }, lifecycle_moves: [{ entity: "issue", key: "MONO-999", from: "Backlog", to: "In Progress" }] } } });
    write(path.join(repo, ".gitignore"), ".worktrees/\n.orchestrator/\n"); git("add", "."); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture"); git("push", "origin", "main");
    const snapshot = path.join(scratch, "snapshot"), writable = path.join(scratch, "writable.json"); write(writable, [temp]);
    const body = "# MONO-999 — fixture\n# Что сделать\nImplement commands. Keep {{field_name}} literal.\n# Готовность агента\nAFK\n# Покрытие PRD/Spec\nR4, U5\n# Как проверить\n1. node scripts/verify.mjs\n# Ключевые контракты\nNo direct writes.\n# Что не входит\nDeploy.\nРиск: standard\n";
    write(path.join(snapshot, "issue-MONO-999.md"), body); write(path.join(snapshot, "approval.md"), "Approved package and start; current project Delivery.");
    write(path.join(snapshot, "project-brief.md"), "# Fixture\nBrief\n"); write(path.join(snapshot, "prd.md"), fixture("cheap-waves-prd.md")); write(path.join(snapshot, "tech-spec.md"), fixture("cheap-waves-spec.md"));
    const command = path.join(runtime, "orchestrator/dispatch.mjs"), options = ["--issue", "MONO-999", "--root", root, "--config", config, "--snapshot", snapshot, "--worker-writable-roots", writable];
    await t.test('dispatch rejects control inputs from worker grants before registering attempts', () => {
      const denied = path.join(temp, 'control.json');
      write(denied, [temp]);
      for (const flag of ['--worker-writable-roots', '--moves', '--verification']) {
        const args = flag === '--worker-writable-roots' ? [...options.slice(0, -1), denied] : [...options, flag, denied];
        const result = run(process.execPath, [command, ...args]);
        assert.notEqual(result.status, 0);
        assert.ok(result.stderr.includes(flag + ' must be outside'), result.stderr);
      }
      assert.equal(fs.existsSync(path.join(root, 'attempts.json')), false);
    });
    await t.test('idea dispatch refuses missing records before registering attempts', () => {
      ideaDispatchFixture(snapshot, 'MONO-999', input => { input.records.comments = input.records.comments.filter(c => c.id !== 'idea-1'); });
      const result = run(process.execPath, [command, ...options]);
      assert.notEqual(result.status, 0, 'a project without an approved idea cannot launch');
      assert.match(result.stderr, new RegExp(`no-record project=${ideaProjectId}`));
      assert.equal(fs.existsSync(path.join(root, 'attempts.json')), false);
      assert.deepEqual(readJson(path.join(root, 'workers.json')), {});
    });
    ideaDispatchFixture(snapshot);
    // A pre-spawn start-gate refusal leaves no attempt registration.
    const worktree = path.join(repo, ".worktrees/MONO-999"); git("worktree", "add", "-b", "mono/mono-999", worktree, "origin/main"); write(path.join(worktree, "dirty"), "dirty");
    await t.test('research dispatch refuses before attempt registration and copies the referenced document', () => {
      const configured = readJson(config);
      write(config, { ...configured, researchGate: { since: '2026-10-17' } });
      const document = { id: 'research-1', url: 'https://linear.app/document/research-1', title: 'Исследование', projectId: ideaProjectId };
      const prepare = (reference = true) => ideaDispatchFixture(snapshot, 'MONO-999', i => {
        i.approval.createdAt = '2026-10-17T00:00:00Z';
        if (reference) i.body += `\n${document.url}`;
      });
      const refuse = code => {
        const result = run(process.execPath, [command, ...options]);
        assert.notEqual(result.status, 0);
        assert.ok(result.stderr.includes(`research-gate: fail: ${code} project=${ideaProjectId}`), result.stderr);
        assert.equal(fs.existsSync(path.join(root, 'attempts.json')), false);
        assert.deepEqual(readJson(path.join(root, 'workers.json')), {});
      };
      prepare(); refuse('research-missing');
      write(path.join(snapshot, 'research/document.json'), document);
      const record = { project: ideaProjectId, outcome: 'ready', reason: '', interface: false };
      const content = '```mono-research\n' + JSON.stringify(record) + '\n```';
      write(path.join(snapshot, 'research/document.md'), content);
      prepare(false); refuse('research-not-referenced');
      prepare(); write(path.join(snapshot, 'research/document.md'), 'No fence'); refuse('research-bad-record');
      write(path.join(snapshot, 'research/document.md'), content);
      write(path.join(snapshot, 'issue-only.json'), { marker: 'planted', label: 'issue-only', fingerprint: 'fake',
        config: 'fake', ownerApproval: 'fake', seam: { package_kind: 'issue-only', lifecycle_state_entity: 'issue', approval_status: 'approved-fresh' } });
      refuse('research-other-project'); fs.unlinkSync(path.join(snapshot, 'issue-only.json'));
      const result = run(process.execPath, [command, ...options]);
      assert.match(result.stderr, /dirty/u, 'valid research reaches start gate');
      const saved = path.join(root, 'dispatch/MONO-999-a1/snapshot/research');
      assert.deepEqual(readJson(path.join(saved, 'document.json')), document);
      assert.equal(fs.readFileSync(path.join(saved, 'document.md'), 'utf8'), content);
      assert.equal(fs.existsSync(path.join(root, 'attempts.json')), false);
      fs.rmSync(path.join(snapshot, 'research'), { recursive: true }); ideaDispatchFixture(snapshot);
      write(config, configured);
    });
    await t.test('Research release default checks the UTC boundary before registering attempts', () => {
      const configured = readJson(config), defaults = { ...configured };
      delete defaults.researchGate; write(config, defaults);
      const document = { id: 'research-release', url: 'https://linear.app/document/research-release', title: 'Исследование', projectId: ideaProjectId };
      const prepare = createdAt => ideaDispatchFixture(snapshot, 'MONO-999', i => {
        i.approval.createdAt = createdAt; i.body += `\n${document.url}`;
      });
      try {
        prepare('2026-10-18T23:59:59.999Z');
        assert.match(run(process.execPath, [command, ...options]).stderr, /dirty/u, 'earlier approval reaches start gate without research/');
        for (const createdAt of ['2026-10-19T00:00:00Z', '2026-10-19T12:00:00Z']) {
          prepare(createdAt);
          assert.match(run(process.execPath, [command, ...options]).stderr, /research-gate: fail: research-missing/u);
          assert.equal(fs.existsSync(path.join(root, 'attempts.json')), false);
          assert.deepEqual(readJson(path.join(root, 'workers.json')), {});
        }
        write(path.join(snapshot, 'research/document.json'), document);
        for (const outcome of ['ready', 'not-required']) {
          const content = '```mono-research\n' + JSON.stringify({ project: ideaProjectId, outcome, reason: 'Обратимая правка текста', interface: false }) + '\n```';
          write(path.join(snapshot, 'research/document.md'), content);
          assert.match(run(process.execPath, [command, ...options]).stderr, /dirty/u, `${outcome} reaches start gate`);
          assert.equal(fs.readFileSync(path.join(root, 'dispatch/MONO-999-a1/snapshot/research/document.md'), 'utf8'), content);
        }
      } finally {
        fs.rmSync(path.join(snapshot, 'research'), { recursive: true, force: true });
        ideaDispatchFixture(snapshot); write(config, configured);
      }
    });
    await t.test('release default refuses missing records after cutoff, accepts records and preserves earlier approvals', () => {
      const configured = readJson(config);
      const defaults = { ...configured }; delete defaults.ideaGate;
      write(config, defaults);
      try {
        ideaDispatchFixture(snapshot, 'MONO-999', i => {
          i.project.createdAt = '2026-10-18T00:00:00Z';
          i.approval.createdAt = '2026-10-18T00:00:00Z';
          i.records.comments = i.records.comments.filter(c => c.id !== 'idea-1');
        });
        assert.match(run(process.execPath, [command, ...options]).stderr, /no-record project=/u);
        ideaDispatchFixture(snapshot, 'MONO-999', i => {
          i.project.createdAt = '2026-10-18T00:00:00Z';
          i.approval.createdAt = '2026-10-18T00:00:00Z';
        });
        assert.match(run(process.execPath, [command, ...options]).stderr, /dirty/u, 'matching record reaches start gate');
        ideaDispatchFixture(snapshot, 'MONO-999', i => {
          i.project.createdAt = '2026-10-17T00:00:00Z';
          i.approval.createdAt = '2026-10-17T23:59:59Z';
          i.records.comments = i.records.comments.filter(c => c.id !== 'idea-1');
        });
        const legacy = run(process.execPath, [command, ...options]);
        assert.match(legacy.stderr, /legacy-before-cutoff/u);
        assert.match(legacy.stderr, /dirty/u, 'pre-cutoff package reaches start gate');
        assert.equal(fs.existsSync(path.join(root, 'attempts.json')), false);
        assert.deepEqual(readJson(path.join(root, 'workers.json')), {});
      } finally { write(config, configured); ideaDispatchFixture(snapshot); }
    });
    await t.test('idea dispatch refuses foreign, incomplete and unapproved package snapshots', async t => {
      const other = '11111111-1111-1111-1111-111111111111';
      for (const [name, change, code] of [
        ['foreign-record', i => { i.records.comments[0].body = i.records.comments[0].body.replaceAll(ideaProjectId, other); }, 'other-project'],
        ['complete-foreign-project', i => { i.project.id = other; i.records.comments[0].body = i.records.comments[0].body.replaceAll(ideaProjectId, other); }, 'other-project'],
        ['wrong-issue', i => { i.context.issueKey = 'MONO-998'; }, 'read-failed'],
        ['pending', i => { i.body = 'approval_status=pending'; }, 'read-failed'],
        ['rejected', i => { i.body = 'approval_status=rejected'; }, 'read-failed'],
        ['two-approved', i => { i.body = 'approval_status=approved\napproval_status=approved'; }, 'read-failed'],
        ['approved-and-pending', i => { i.body = 'approval_status=approved\napproval_status=pending'; }, 'read-failed'],
        ['new-unmarked', i => { i.body = 'Approved'; i.approval.createdAt = '2026-10-17T00:00:00Z'; }, 'read-failed'],
        ['old-foreign-approval', i => { i.project.createdAt = '2026-10-01T00:00:00Z'; i.approval.commentId = 'foreign-approval'; }, 'other-project'],
        ['incomplete-comments', i => { i.records.complete = false; }, 'read-failed'],
      ]) await t.test(name, () => {
        ideaDispatchFixture(snapshot, 'MONO-999', change);
        const response = run(process.execPath, [command, ...options]);
        assert.notEqual(response.status, 0); assert.match(response.stderr, new RegExp(`${code} project=`));
        assert.equal(fs.existsSync(path.join(root, 'attempts.json')), false); assert.deepEqual(readJson(path.join(root, 'workers.json')), {});
      });
      for (const name of ['approval.json', 'issue-context.json', 'idea/project.json', 'idea/idea-records.json']) {
        ideaDispatchFixture(snapshot); fs.unlinkSync(path.join(snapshot, name));
        assert.match(run(process.execPath, [command, ...options]).stderr, /read-failed project=/u);
      }
      ideaDispatchFixture(snapshot); write(path.join(snapshot, 'approval.json'), { ...readJson(path.join(snapshot, 'approval.json')), bodySha256: '0'.repeat(64) });
      assert.match(run(process.execPath, [command, ...options]).stderr, /read-failed project=/u);
      ideaDispatchFixture(snapshot, 'MONO-999', i => { i.project.createdAt = '2026-10-01T00:00:00Z'; i.records.comments = i.records.comments.filter(c => c.id !== 'idea-1'); i.body = 'Approved legacy package'; });
      const legacy = run(process.execPath, [command, ...options]);
      assert.match(legacy.stderr, /legacy-before-cutoff/u); assert.match(legacy.stderr, /dirty/u);
      assert.equal(fs.existsSync(path.join(root, 'attempts.json')), false);
      // Old research can enter handoff without a record, but dispatch cannot.
      const { checkIdea } = await import('./idea-gate.mjs');
      const old = ideaDispatchFixture(snapshot, 'MONO-999', i => { i.project.createdAt = '2026-10-01T00:00:00Z'; i.records.comments = i.records.comments.filter(c => c.id !== 'idea-1'); i.approval.createdAt = '2026-10-18T00:00:00Z'; });
      assert.equal(checkIdea({ mode: 'fresh', project: old.project, records: old.records, since: '2026-10-17' }).code, 'legacy-migrate');
      assert.match(run(process.execPath, [command, ...options]).stderr, /no-record project=/u);
      ideaDispatchFixture(snapshot, 'MONO-999', i => { i.project.createdAt = old.project.createdAt; i.approval.createdAt = old.approval.createdAt; });
      assert.match(run(process.execPath, [command, ...options]).stderr, /dirty/u, 'package with a record now reaches start gate');
      ideaDispatchFixture(snapshot);
    });
    const refused = run(process.execPath, [command, ...options, "--profile", "full"]); assert.notEqual(refused.status, 0); assert.match(refused.stderr, /dirty/u);
    assert.equal(fs.existsSync(path.join(root, "attempts.json")), false); assert.deepEqual(readJson(path.join(root, "workers.json")), {});
    await t.test("dispatch-refused-snapshot-rebuild: each retry contains only its current composition", async () => {
      const preparedSnapshot = path.join(root, "dispatch/MONO-999-a1/snapshot");
      const names = () => fs.readdirSync(preparedSnapshot).sort();
      assert.deepEqual(names(), ["approval.json", "approval.md", "idea", "issue-MONO-999.md", "issue-context.json", "prd.md", "project-brief.md", "tech-spec.md"]);
      const retry = (source, profile, extra = []) => {
        const current = [...options]; current[current.indexOf("--snapshot") + 1] = source;
        const result = run(process.execPath, [command, ...current, "--profile", profile, ...extra]);
        assert.notEqual(result.status, 0); assert.match(result.stderr, /dirty/u);
        assert.equal(fs.existsSync(path.join(root, "attempts.json")), false); assert.deepEqual(readJson(path.join(root, "workers.json")), {});
      };
      retry(preparedSnapshot, "short"); // A full generated snapshot may itself be the next input.
      assert.deepEqual(names(), ["approval.json", "approval.md", "idea", "issue-MONO-999.md", "issue-context.json", "prd-extract.md", "project-brief.md", "spec-extract.md"]);
      retry(snapshot, "full");
      assert.deepEqual(names(), ["approval.json", "approval.md", "idea", "issue-MONO-999.md", "issue-context.json", "prd.md", "project-brief.md", "tech-spec.md"]);
      ideaDispatchFixture(snapshot, 'MONO-999', input => {
        input.context.blockedBy = ['MONO-998'];
        input.body += '\nmono-package: start issues=T1:MONO-998,T2:MONO-999';
      });
      const merged = git('rev-parse', 'origin/main');
      write(path.join(snapshot, 'predecessors/MONO-998/code-report.json'), {
        issue: 'MONO-998', phase: 'code', phase_result: 'implemented-needs-preflight', head: merged,
        summary: 'Предшественница: команды работают.',
        criteria: [{ criterion: 'Команды работают', done: true, outcome: 'confirmed', proof: 'raw proof '.repeat(400) }],
        not_verified: [{ what: 'Живой прогон', why: 'Отложен', risk: 'Низкий риск' }],
        capsule: { confirmed_queue: 'C'.repeat(8000) },
      });
      write(path.join(snapshot, 'predecessors/MONO-998/merge.json'), { issue: 'MONO-998', mergeCommit: merged });
      retry(snapshot, 'full');
      assert.equal(readJson(path.join(preparedSnapshot, 'chain.json')).predecessors[0].mergeCommit, merged);
      const chainDispatch = fs.readFileSync(path.join(root, 'dispatch/MONO-999-a1/dispatch.md'), 'utf8');
      assert.match(chainDispatch, /Предшественница: команды работают/);
      assert.equal(chainDispatch.includes(path.join(preparedSnapshot, 'predecessors/MONO-998/code-report.json')), true, 'reportPath must point to final snapshot path');
      assert.equal(chainDispatch.includes('confirmed_queue'), false, 'dispatch.md must omit capsule bloat from predecessor card');
      assert.equal(chainDispatch.includes('snapshot/predecessors/*'), true, 'dispatch.md must advertise snapshot/predecessors/* read access');
      assert.equal(readJson(path.join(preparedSnapshot, 'predecessors/MONO-998/code-report.json')).capsule.confirmed_queue.length, 8000);
      fs.unlinkSync(path.join(snapshot, 'predecessors/MONO-998/code-report.json'));
      ideaDispatchFixture(snapshot);
      retry(snapshot, 'full');
      assert.equal(fs.existsSync(path.join(preparedSnapshot, 'chain.json')), false, 'stray source reports do not create a chain');
      assert.equal(fs.existsSync(path.join(preparedSnapshot, 'predecessors')), false);
      const renderedProject = fs.readFileSync(path.join(root, 'dispatch/MONO-999-a1/dispatch.md'), 'utf8');
      const count = (text, needle) => text.split(needle).length - 1;
      const approvalText = fs.readFileSync(path.join(snapshot, 'approval.md'), 'utf8').trim();
      assert.equal(count(renderedProject, approvalText), 1, 'approval must appear once (no Решения duplicate)');
      assert.equal(count(renderedProject, 'verify-pack-state.mjs'), 1, 'identity command must appear once');
      assert.equal(count(renderedProject, '"modelRoutes"'), 1, 'modelRoutes must appear once inside collection_request');
      assert.equal(renderedProject.includes('"workerVerification"'), true, 'non-host/non-CI dispatch must include workerVerification in collection_request');
      assert.equal(count(renderedProject, '# Что сделать'), 1, 'Issue Что сделать must not be duplicated in Договор цели');
      assert.equal(count(renderedProject, '# Как проверить'), 1, 'Issue Как проверить must not be duplicated in Договор цели');
      for (const absent of ['- Preflight pins:', '- Model routes:', '- Решения:', '- Issue-only marker:', '- Бриф:', 'screenCheck: true'])
        assert.equal(renderedProject.includes(absent), false, `project-first dispatch must omit ${absent}`);
      assert.equal(fs.existsSync(path.join(preparedSnapshot, 'project-brief.md')), true, 'project-brief.md stays archived in snapshot even when omitted from dispatch.md');
      assert.match(renderedProject, new RegExp(`Worktree/branch/base: .* / ${merged}`), 'base SHA stays visible without Preflight pins');
      const laneSource = path.join(scratch, "refused-lane-snapshot");
      write(path.join(laneSource, "issue-MONO-999.md"), body); write(path.join(laneSource, "approval.md"), "Approved lane fixture.");
      write(path.join(laneSource, "issue-only.json"), { marker: "fixture marker", label: "issue-only", fingerprint: createHash("sha256").update(body.trimEnd()).digest("hex"),
        config: "enabled=true; ownerPrincipal=fixture", ownerApproval: { id: "approval-fixture", body: "approved fixture fingerprint" },
        seam: { package_kind: "issue-only", lifecycle_state_entity: "issue", behavioral_oracle: "fixture oracle", risk_class: "standard", approval_status: "approved-fresh" } });
      retry(laneSource, "short", ["--owner-comments", ownerComments(protectedComment("refused-lane-comments.json"),
        [ownerApprovalComment("owner-fixture", undefined, undefined, createHash("sha256").update(body.trimEnd()).digest("hex"))])]);
      assert.deepEqual(names(), ["approval.md", "idea", "issue-MONO-999.md", "issue-only.json"]);
      const renderedLane = fs.readFileSync(path.join(root, 'dispatch/MONO-999-a1/dispatch.md'), 'utf8');
      for (const present of ['- Issue-only marker: fixture marker', '- Verified label: issue-only', '- Scope fingerprint:', '- Issue-only config: enabled=true', '"id":"approval-fixture"'])
        assert.equal(renderedLane.includes(present), true, `issue-only dispatch must keep ${present}`);
      assert.equal(renderedLane.includes('[object Object]'), false, 'object ownerApproval must serialize cleanly');
      assert.equal(renderedLane.includes('- Бриф:'), false, 'issue-only dispatch must omit project-brief line');
      const shortNoPrd = path.join(scratch, "refused-short-brief-snapshot");
      fs.cpSync(snapshot, shortNoPrd, { recursive: true });
      fs.unlinkSync(path.join(shortNoPrd, "prd.md"));
      fs.unlinkSync(path.join(shortNoPrd, "tech-spec.md"));
      ideaDispatchFixture(shortNoPrd, "MONO-999", input => {
        input.context.blockedBy = [];
        input.body = `Старт короткого пакета.\n\n>>> **Для агента**\n\`\`\`text\nmono-package: start project=${ideaProjectId} mode=short issues=T1:MONO-999 by=idea idea=idea-1\napproval_status=approved\n\`\`\`\n>>>`;
      });
      retry(shortNoPrd, "full");
      const renderedShort = fs.readFileSync(path.join(root, 'dispatch/MONO-999-a1/dispatch.md'), 'utf8');
      assert.match(renderedShort, /- Бриф: # Fixture\nBrief/u, 'short package without PRD keeps project-brief in dispatch.md');
      retry(snapshot, "short");
      assert.deepEqual(names(), ["approval.json", "approval.md", "idea", "issue-MONO-999.md", "issue-context.json", "prd-extract.md", "project-brief.md", "spec-extract.md"]);
    });
    await t.test("dispatch-required-issue-sections: missing sections still refuse without duplicate placeholders", () => {
      try {
        for (const [label, mutated, missing] of [
          ["missing-what", body.replace("# Что сделать", "# Другое"), "Что сделать"],
          ["missing-verify", body.replace("# Как проверить", "# Другое"), "Как проверить"],
          ["missing-constraints", body.replace("# Ключевые контракты", "# Другое").replace("# Что не входит", "# Ещё другое"), "Что не входит"],
        ]) {
          write(path.join(snapshot, "issue-MONO-999.md"), mutated);
          const response = run(process.execPath, [command, ...options]);
          assert.notEqual(response.status, 0, label);
          assert.match(response.stderr, new RegExp(`missing or duplicate section: ${missing}`, "u"), label);
        }
      } finally { write(path.join(snapshot, "issue-MONO-999.md"), body); }
    });
    await t.test("dispatch-afk-leading-token: only leading AFK selects the short profile", async t => {
      try {
        for (const [readiness, afk] of [
          ["HITL (нужно твоё участие: проверка, после неё задача станет AFK)", false],
          ["Not AFK", false], ["AFK (агент справится без тебя)", true]
        ]) await t.test(readiness, () => {
          write(path.join(snapshot, "issue-MONO-999.md"), body.replace("\nAFK\n", `\n${readiness}\n`));
          const response = run(process.execPath, [command, ...options]);
          assert.match(response.stderr, /dirty/u, "the scratch start gate refuses code entry");
          const prepared = readJson(path.join(root, "dispatch/MONO-999-a1/pins.json"));
          assert.equal(prepared.afk, afk);
          assert.equal(prepared.profile, afk ? "short" : "full");
          if (!afk) assert.match(run(process.execPath, [command, ...options, "--profile", "short"]).stderr, /short requires/u);
        });
      } finally { write(path.join(snapshot, "issue-MONO-999.md"), body); }
    });
    fs.unlinkSync(path.join(worktree, "dirty"));
    write(path.join(snapshot, "issue-MONO-999.md"), body.replace("R4, U5", "R99"));
    assert.match(run(process.execPath, [command, ...options]).stderr, /unknown.*R99/u); assert.equal(fs.existsSync(path.join(root, "attempts.json")), false);
    write(path.join(snapshot, "issue-MONO-999.md"), body);
    const laneRoot = path.join(scratch, "lane-orchestrator"), laneSnapshot = path.join(scratch, "lane-snapshot");
    fs.mkdirSync(path.join(laneRoot, "reports"), { recursive: true });
    writeWatcherFixture(laneRoot, env); atomicJson(path.join(laneRoot, "control.json"), { state: "active", halt: false }); atomicJson(path.join(laneRoot, "workers.json"), {});
    const laneBody = body.replaceAll("MONO-999", "MONO-998"), fingerprint = createHash("sha256").update(laneBody.trimEnd()).digest("hex");
    write(path.join(laneSnapshot, "issue-MONO-998.md"), laneBody); write(path.join(laneSnapshot, "approval.md"), "Approved issue-only fixture.");
    const lane = { marker: "fixture marker", label: "issue-only", fingerprint, config: "enabled=true; ownerPrincipal=fixture", ownerApproval: { id: "approval-fixture", body: "approved fixture fingerprint" },
      seam: { package_kind: "issue-only", lifecycle_state_entity: "issue", behavioral_oracle: "fixture oracle", risk_class: "standard", approval_status: "approved-fresh" } };
    const laneMoves = path.join(scratch, "lane-moves.json"); write(laneMoves, []);
    const laneOptions = ["--issue", "MONO-998", "--root", laneRoot, "--config", config, "--snapshot", laneSnapshot, "--moves", laneMoves, "--worker-writable-roots", writable];
    for (const invalid of [undefined, null, "", "   ", 123]) {
      write(path.join(laneSnapshot, "issue-only.json"), { ...lane, fingerprint: invalid });
      const response = run(process.execPath, [command, ...laneOptions]);
      if (response.status === 0) livePid = JSON.parse(response.stdout).pid;
      assert.notEqual(response.status, 0, "issue-only fingerprint is required before spawn");
      assert.match(response.stderr, /issue-only/u);
      assert.equal(fs.existsSync(path.join(laneRoot, "attempts.json")), false); assert.deepEqual(readJson(path.join(laneRoot, "workers.json")), {});
      assert.equal(fs.existsSync(path.join(repo, ".worktrees/MONO-998")), false, "incomplete lane refuses before worktree preparation");
    }
    write(path.join(laneSnapshot, "issue-only.json"), lane);
    write(path.join(laneSnapshot, "issue-MONO-998.md"), laneBody + "edited");
    assert.match(run(process.execPath, [command, ...laneOptions]).stderr, /differs from the approval fingerprint/);
    write(path.join(laneSnapshot, "issue-MONO-998.md"), laneBody);
    // MONO-548: the owner is verified again on a fresh comment read before anything of the attempt exists. Without the
    // read, or with a later approval by another author planted after the snapshot was saved, the task does not start.
    const laneComments = name => protectedComment(`lane-comments-${name}.json`), later = "2026-12-02T11:00:00.000Z";
    const approved = ownerApprovalComment("owner-fixture", undefined, undefined, fingerprint);
    for (const [label, extra, reason] of [
      ["no fresh read", [], /--owner-comments/u],
      // A stranger's own approval with its own Owner principal line names another owner than the saved approval's.
      ["planted foreign approval", ["--owner-comments", ownerComments(laneComments("planted"), [approved,
        ownerApprovalComment("stranger-fixture", later, "planted-fixture", fingerprint)])], /owner approval not verified.*planted-fixture.*another owner/u],
      // A stranger's comment that names the owner's ID is not the owner's.
      ["planted approval naming the owner", ["--owner-comments", ownerComments(laneComments("named"), [approved,
        { ...ownerApprovalComment("owner-fixture", later, "named-fixture", fingerprint), author: { id: "stranger-fixture" } }])],
        /owner approval not verified.*named-fixture.*author stranger-fixture is not the recorded owner owner-fixture/u],
      // The owner moved the start to later after the snapshot was saved, or approved another body.
      ["later deferral", ["--owner-comments", ownerComments(laneComments("deferred"), [approved,
        ownerApprovalComment("owner-fixture", later, "deferred-fixture", fingerprint, "потом")])], /latest decision \(comment deferred-fixture\) is not one «Старт: сейчас»/u],
      ["another body", ["--owner-comments", ownerComments(laneComments("other-body"), [ownerApprovalComment("owner-fixture", undefined, undefined, "0".repeat(64))])],
        /latest decision \(comment approval-fixture\) is not one «Старт: сейчас» for fingerprint/u],
      // A later stop by the owner (owner words, no start line) is the latest decision.
      ["later stop", ["--owner-comments", ownerComments(laneComments("stop"), [approved,
        { id: "stop-fixture", createdAt: later, author: { id: "owner-fixture" }, body: "Владелец: ответил «стоп»\nOwner principal: owner-fixture" }])],
        /latest decision \(comment stop-fixture\) is not one «Старт: сейчас»/u],
      // MONO-567: a later refusal in the owner decision line stops the start just the same.
      ["later refusal by decision line", ["--owner-comments", ownerComments(laneComments("decision-stop"), [approved,
        { id: "decision-stop-fixture", createdAt: later, author: { id: "owner-fixture" }, body: "Решение владельца: отложить старт.\nOwner principal: owner-fixture" }])],
        /latest decision \(comment decision-stop-fixture\) is not one «Старт: сейчас»/u],
      // A quoted earlier approval in a fence does not count; the decision outside it is a deferral.
      ["quoted approval over a deferral", ["--owner-comments", ownerComments(laneComments("quoted"), [approved,
        { ...ownerApprovalComment("owner-fixture", later, "quoted-fixture", fingerprint, "потом"), body: `\`\`\`\n${approved.body}\n\`\`\`\nВладелец: ответил «позже»\nСтарт: потом\nOwner principal: owner-fixture` }])],
        /latest decision \(comment quoted-fixture\) is not one «Старт: сейчас»/u],
      // Without the saved approval, a stranger's self-attributed approval cannot become the owner.
      ["saved approval gone", ["--owner-comments", ownerComments(laneComments("gone"), [ownerApprovalComment("stranger-fixture", later, "planted-fixture", fingerprint)])],
        /saved approval approval-fixture is not in the fresh Issue comments/u],
      // The latest marker superseded this body's approval.
      ["superseded marker", ["--owner-comments", ownerComments(laneComments("superseded"), [approved,
        { id: "marker-fixture", createdAt: later, author: { id: "owner-fixture" }, body: "mono-issue-only marker\nApproval: superseded" }])],
        /latest marker \(comment marker-fixture\) approves superseded/u],
      // The legacy marker name supersedes just the same (the resolver reads both names).
      ["superseded legacy marker", ["--owner-comments", ownerComments(laneComments("legacy-marker"), [approved,
        { id: "legacy-marker-fixture", createdAt: later, author: { id: "owner-fixture" }, body: "Маркер обновлён.\n\nlinear-issue-only marker\nApproval: superseded" }])],
        /latest marker \(comment legacy-marker-fixture\) approves superseded/u],
    ]) {
      const response = run(process.execPath, [command, ...laneOptions, ...extra]);
      if (response.status === 0) livePid = JSON.parse(response.stdout).pid;
      assert.notEqual(response.status, 0, label); assert.match(response.stderr, reason, label);
      assert.equal(fs.existsSync(path.join(laneRoot, "attempts.json")), false, label); assert.deepEqual(readJson(path.join(laneRoot, "workers.json")), {}, label);
      assert.equal(fs.existsSync(path.join(repo, ".worktrees/MONO-998")), false, `${label}: refused before worktree preparation`);
    }
    // A fenced example of a marker is not a marker and does not block the approved start. MONO-567: the approval carries
    // the owner decision line instead of the owner words, and a later plain note about the owner changes nothing.
    laneOptions.push("--owner-comments", ownerComments(laneComments("owner"), [{ ...approved, body: approved.body.replace("Владелец: ответил «да»", "Решение владельца: согласен запустить сейчас.") },
      { id: "note-fixture", createdAt: later, author: { id: "owner-fixture" }, body: "Владелец согласен подождать с отчётом." },
      { id: "example-fixture", createdAt: later, author: { id: "stranger-fixture" }, body: "Пример:\n```\nmono-issue-only marker\nApproval: superseded\n```" }]));
    // AC4 config compatibility: obsolete defaults are ignored even when unreadable.
    const laneConfigFile = laneOptions[laneOptions.indexOf("--config") + 1], laneConfig = readJson(laneConfigFile);
    laneConfig.orchestration.dispatch = { ...laneConfig.orchestration.dispatch, reviewDataset: "/missing/retired.md", reviewDatasetVersion: 7 };
    atomicJson(laneConfigFile, laneConfig);
    const laneLaunch = JSON.parse(pass(run(process.execPath, [command, ...laneOptions]))); livePid = processes.track(laneLaunch.pid);
    const lanePins = readJson(laneLaunch.pins.file);
    assert.equal(lanePins.idea.verdict, 'issue-only');
    assert.equal(fs.existsSync(path.join(laneLaunch.snapshot, 'research')), false, 'projectless dispatch succeeds without research/');
    await t.test("AC4 new launch schema ignores old config defaults", () => {
      const sample = JSON.parse(/## Запрос сбора[\s\S]*?```json\n([\s\S]*?)```/u.exec(fs.readFileSync(laneLaunch.dispatchFile, "utf8"))[1]);
      for (const value of [lanePins, sample]) for (const field of ["reviewDataset", "reviewDatasetVersion", "reviewDatasetDigest"])
        assert.equal(Object.hasOwn(value, field), false);
    });
    const laneRendered = fs.readFileSync(laneLaunch.dispatchFile, "utf8");
    assert.ok(laneRendered.includes(fingerprint));
    assert.equal(fs.existsSync(path.join(laneLaunch.snapshot, "prd.md")), false); assert.equal(fs.existsSync(path.join(laneLaunch.snapshot, "tech-spec.md")), false);
    await processes.stop(livePid); livePid = undefined;
    // MONO-548: a retry of the saved request through spawn.mjs re-checks the owner too; spawn.json carries no comment read.
    assert.equal(Object.hasOwn(readJson(laneLaunch.spawnFile), "ownerComments"), false);
    const spawnScript = path.join(runtime, "orchestrator/spawn.mjs");
    assert.match(run(process.execPath, [spawnScript, "--request", laneLaunch.spawnFile]).stderr, /issue-only start requires --owner-comments/u);
    assert.match(run(process.execPath, [spawnScript, "--request", laneLaunch.spawnFile, "--owner-comments", laneComments("planted")]).stderr,
      /owner approval not verified.*planted-fixture/u);
    // A path saved in the request is never the fresh read; a request without pins cannot skip a prepared issue-only dispatch.
    const saved = path.join(scratch, "lane-spawn-saved.json"), unpinned = path.join(scratch, "lane-spawn-unpinned.json");
    write(saved, { ...readJson(laneLaunch.spawnFile), ownerComments: laneComments("owner") });
    assert.match(run(process.execPath, [spawnScript, "--request", saved]).stderr, /issue-only start requires --owner-comments/u);
    const small = smallFixFixture(laneRoot, fingerprint);
    small.refresh(); small.confirm();
    const smallOwner = ["--owner-comments", ownerComments(laneComments("small-fix"), [small.approval])];
    const smallSource = ["--source-comments", small.sourceComments];
    const smallConfig = { ...laneConfig, orchestration: { ...laneConfig.orchestration, smallFixes: { permission: small.permission } } };
    atomicJson(laneConfigFile, smallConfig);
    const retrySmall = (...extra) => run(process.execPath, [spawnScript, "--request", saved, ...smallOwner, ...extra]).stderr;
    assert.equal(Object.hasOwn(readJson(laneLaunch.spawnFile), "sourceComments"), false);
    write(saved, { ...readJson(laneLaunch.spawnFile), sourceComments: small.sourceComments });
    for (const [flag, original] of [smallOwner, smallSource]) {
      const unsafe = path.join(temp, flag + ".json");
      fs.copyFileSync(original, unsafe);
      const extra = flag === "--owner-comments" ? [flag, unsafe] : [...smallOwner, flag, unsafe];
      for (const args of [[spawnScript, "--request", saved], [command, ...laneOptions.slice(0, -2)]]) {
        const refused = run(process.execPath, [...args, ...extra]);
        assert.notEqual(refused.status, 0);
        assert.ok(refused.stderr.includes(flag) && refused.stderr.includes(path.join(monoHome(), "decisions")), refused.stderr);
      }
    }
    assert.match(retrySmall(), /Источник requires absolute --source-comments/u);
    atomicJson(laneConfigFile, laneConfig);
    assert.match(retrySmall(...smallSource), /orchestration\.smallFixes\.permission/u);
    assert.match(run(process.execPath, [command, ...laneOptions.slice(0, -2), ...smallOwner, ...smallSource]).stderr,
      /orchestration\.smallFixes\.permission/u);
    atomicJson(laneConfigFile, smallConfig);
    const tamperHex = (text, key) => text.replace(new RegExp(`^(${key}: )([a-f0-9])`, "m"), (_, p, c) => `${p}${c === "a" ? "b" : "a"}`);
    small.refresh(tamperHex(small.body, "reportSha256"));
    assert.match(retrySmall(...smallSource), /Linear report digest differs/u);
    small.refresh(tamperHex(small.body, "certificateSha256"));
    assert.match(retrySmall(...smallSource), /Linear certificate digest differs/u);
    small.refresh(small.body + "\n\nОбновлено пояснение.");
    assert.match(retrySmall(...smallSource), /Issue already registered|stale dispatch attempt|duplicate dispatch/u);
    const { receipt: sourceReceipt } = await reviewSmallFixFixture(laneRoot, scratch);
    for (const [key, source] of [
      ["MONO-996", [small.approval, smallSource]],
      ["MONO-997", [useReviewSource(small.approval, sourceReceipt, sourceReceipt.review.record.findings.find(item => item.title === "single")), []]],
    ]) {
      const [decision, sourceArgs] = source;
      const dir = path.join(scratch, `lane-snapshot-${key}`), body = laneBody.replaceAll("MONO-998", key);
      const scope = createHash("sha256").update(body.trimEnd()).digest("hex");
      write(path.join(dir, `issue-${key}.md`), body);
      write(path.join(dir, "approval.md"), "Approved issue-only fixture.");
      write(path.join(dir, "issue-only.json"), { ...lane, fingerprint: scope });
      const fresh = ownerComments(laneComments(key), [{ ...decision, body: decision.body.replace(fingerprint, scope) }]);
      const options = laneOptions.slice(0, -2).map(value => value === "MONO-998" ? key : value === laneSnapshot ? dir : value);
      const launched = JSON.parse(pass(run(process.execPath, [command, ...options, "--owner-comments", fresh, ...sourceArgs])));
      livePid = processes.track(launched.pid);
      assert.equal(readJson(launched.pins.file).packageKind, "issue-only");
      await processes.stop(livePid); livePid = undefined;
    }
    atomicJson(laneConfigFile, laneConfig);
    const { pins: _pins, ...withoutPins } = readJson(laneLaunch.spawnFile);
    write(unpinned, { ...withoutPins, profile: "full" });
    write(path.join(laneRoot, "dispatch/MONO-998-a2/pins.json"), { packageKind: "issue-only" });
    assert.match(run(process.execPath, [spawnScript, "--request", unpinned]).stderr, /issue-only start requires its dispatch pins/u);
    fs.rmSync(path.join(laneRoot, "dispatch/MONO-998-a2"), { recursive: true, force: true });
    await t.test("MONO-1102: publishing new pins succeeds while a live attempt holds a host marker and leaves live marker intact", async () => {
      const { openHostRun, settleHostRun } = await import("./review-rounds.mjs");
      const livePins = path.join(laneRoot, "dispatch", "MONO-998-a1", "pins.json");
      const liveEvidence = readJson(livePins).evidenceRoot;
      const liveId = `preflight-collect:${"a".repeat(40)}:1`;
      const laneRegistryFile = path.join(laneRoot, "workers.json"), originalLaneRegistry = readJson(laneRegistryFile);
      atomicJson(laneRegistryFile, { ...originalLaneRegistry, "MONO-998": { attempt: 1 } });
      const liveMarker = openHostRun(liveEvidence, liveId, livePins);
      let concurrentPid;
      try {
        const dir = path.join(scratch, "lane-snapshot-MONO-995"), body = laneBody.replaceAll("MONO-998", "MONO-995");
        const scope = createHash("sha256").update(body.trimEnd()).digest("hex");
        write(path.join(dir, "issue-MONO-995.md"), body);
        write(path.join(dir, "approval.md"), "Approved issue-only fixture.");
        write(path.join(dir, "issue-only.json"), { ...lane, fingerprint: scope });
        const fresh = ownerComments(laneComments("MONO-995"), [{ ...approved, body: approved.body.replace("Владелец: ответил «да»", "Решение владельца: согласен запустить сейчас.").replace(fingerprint, scope) }]);
        const concurrentOptions = laneOptions.slice(0, -2).map(value => value === "MONO-998" ? "MONO-995" : value === laneSnapshot ? dir : value);
        const dispatched = JSON.parse(pass(run(process.execPath, [command, ...concurrentOptions, "--owner-comments", fresh])));
        concurrentPid = processes.track(dispatched.pid);
        assert.equal(readJson(laneRegistryFile)["MONO-995"]?.attempt, 1, "dispatch succeeds while another live attempt runs host verification");
        assert.equal(fs.existsSync(liveMarker), true, "live attempt host marker stays untouched");
      } finally {
        if (concurrentPid) await processes.stop(concurrentPid);
        settleHostRun(liveEvidence, liveId, livePins);
        atomicJson(laneRegistryFile, originalLaneRegistry);
      }
      // Leave a retired attempt's host marker in root so the next dispatch verifies retired-marker settlement.
      const priorPins = path.join(root, "dispatch", "MONO-998-a1", "pins.json");
      const priorEvidence = path.join(scratch, "prior-evidence");
      atomicJson(priorPins, { evidenceRoot: priorEvidence });
      openHostRun(priorEvidence, liveId, priorPins);
    });
    const launched = JSON.parse(pass(run(process.execPath, [command, ...options]))); livePid = processes.track(launched.pid);
    assert.equal(fs.existsSync(path.join(scratch, "prior-evidence/verification", `preflight-collect-${"a".repeat(40)}-1.running`)), false,
      "publishing the next attempt settles the retired attempt's marker");
    const registry = readJson(path.join(root, "workers.json")), entry = registry["MONO-999"];
    assert.equal(entry.attempt, 1); assert.equal(entry.pinsVersion, undefined); assert.equal(entry.profile, "short");
    assert.equal(launched.collector?.status, "running", `the collector starts with the attempt: ${JSON.stringify(launched.collector)}`);
    assert.equal(Object.hasOwn(entry, "confirmationTimeoutSec") || Object.hasOwn(entry, "collectionTimeoutSec"), false, "no collection windows");
    assert.equal(entry.pins.digest, (await import("./orchestrator/command-state.mjs")).sha256File(entry.pins.file));
    const launchedPins = readJson(entry.pins.file);
    assert.equal(fs.existsSync(path.join(launched.snapshot, 'research')), false, 'pre-cutoff package dispatch succeeds without research/');
    assert.equal(launchedPins.idea.verdict, 'pass'); assert.equal(launchedPins.idea.projectId, ideaProjectId);
    assert.equal(readJson(path.join(launched.snapshot, 'idea/selected-record.json')).id, 'idea-1');
    assert.equal(readJson(launched.gateFile).worktree, worktree);
    assert.deepEqual(readJson(launched.pins.file).shipBotChecks, ["Greptile Review"]);
    assert.equal(launchedPins.shipBotMode, "none");
    assert.ok(fs.readFileSync(launched.dispatchFile, "utf8").includes("Keep {{field_name}} literal.")); assert.match(fs.readFileSync(path.join(root, "ledger.md"), "utf8"), /\d{4}-\d\d-\d\dT.*Z DISPATCHED MONO-999/u);
    const rendered = fs.readFileSync(launched.dispatchFile, "utf8");
    assert.ok(rendered.includes("- Конфиг продукта: `.agents/mono-workflow.config.json`"), "MONO-1265: the older settings name");
    await t.test("dispatch-project-seam: project approval is separate from the five-field lane contract", () => {
      const seam = JSON.parse(/^- Context seam: (.+)$/mu.exec(rendered)[1]);
      assert.deepEqual(seam, { package_kind: "project-first", lifecycle_state_entity: "project",
        behavioral_oracle: null, risk_class: null, approval_status: "absent" });
    });
    const collectionSample = JSON.parse(/## Запрос сбора[\s\S]*?```json\n([\s\S]*?)```/u.exec(rendered)[1]);
    assert.deepEqual(collectionSample.pins, entry.pins);
    assert.equal(collectionSample.collect, false);
    assert.throws(() => renderDispatch("{{collection_request}}", { collection_request: "" }), /unfilled dispatch placeholder/u);
    assert.ok(fs.existsSync(path.join(launched.snapshot, "prd-extract.md"))); assert.equal(fs.existsSync(path.join(launched.snapshot, "prd.md")), false);
    const baseline = JSON.parse(fixture("snapshot-u12-package-bytes.json")).find(item => item.coverage === "R4, U5");
    assert.equal(fs.readFileSync(path.join(launched.snapshot, "prd-extract.md"), "utf8"), baseline.prd, "scratch dispatch retains baseline PRD bytes");
    assert.equal(fs.readFileSync(path.join(launched.snapshot, "spec-extract.md"), "utf8"), baseline.spec, "scratch dispatch retains baseline Spec bytes");
    const reportFile = path.join(root, "reports/MONO-999-phase-code.json"), head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim();
    const base = { issue: "MONO-999", stage: "mono-deliver", attempt: 1, packVersion: entry.packVersion, ...(entry.sourceCommit ? { sourceCommit: entry.sourceCommit } : {}), surfaceRevision: entry.surfaceRevision,
      phase: "code", sequence: 1, kind: "phase", head, linear_mutations_pending: [], capsule: { phase: "code", head, decisions: [], writable_roots: entry.workerWritableRoots, open_queue: [] } };
    await t.test("report-linear-writes-not-queued: the worker writes its comments and statuses", () => {
      for (const write of [{ id: "fixture:comment", operation: "comment", target: "MONO-999", payload: { body: "Russian lead" } },
        { id: "fixture:state", operation: "issue-state", target: "MONO-999", payload: { state: "In Progress" } }])
        assert.throws(() => publishPhase({ ...base, linear_mutations_pending: [write], capsule: { ...base.capsule, open_queue: [write] } }, reportFile), /queued writes no longer exist/u);
      assert.equal(fs.existsSync(reportFile), false);
    });
    const report = publishPhase(base, reportFile);
    assert.equal(fs.existsSync(path.join(root, "confirmations")), false, "an empty phase report advances without any confirmation");
    // The assertions below drive admission and results directly. The background
    // collector would also consume these admissions and contend for launch.lock.
    await stopFixtureCollection(root, "MONO-999", 1);
    const pins = effectivePins(readJson(path.join(root, "workers.json"))["MONO-999"]);
    const request = { ...pins, pins: entry.pins, head, collect: false, workerVerification: { head: head, exitCode: 0 }, collectionId: `preflight-collect:${head}:1` };
    const round = { issue: "MONO-999", attempt: 1, request };
    await withLock(path.join(root, "launch.lock"), async () => { await assert.rejects(admitCollection(root, round), /locked/u); });
    const { admission, refusal } = await admitCollection(root, round);
    assert.equal(refusal, null); assert.equal(admission.manifestDigest, digest(pins)); assert.equal(admission.ordinal, 1);
    assert.deepEqual((await admitCollection(root, round)).admission, admission, "the same request replays its admission");
    await assert.rejects(admitCollection(root, { ...round, request: { ...request, risk: "risky" } }), /already admitted for another request/u);
    await assert.rejects(admitCollection(root, { ...round, request: { ...request, collectionId: `preflight-collect:${head}:2` } }), /has no result yet/u);
    recordResult(root, "MONO-999", 1, admission, { status: "refused", reason: "fixture" });
    const mismatched = await admitCollection(root, { ...round, request: { ...request, risk: "tiny", collectionId: `preflight-collect:${head}:2` } });
    assert.match(mismatched.refusal, /collection pin mismatch: risk/u, "a request off the launch pins is admitted only to record its refusal");
    recordResult(root, "MONO-999", 1, mismatched.admission, { status: "refused", reason: mismatched.refusal });
    assert.deepEqual(readLedger(root, "MONO-999", 1).map(item => item.result.status), ["refused", "refused"]);
    // MONO-1252: the registry keeps the old name of the Mono folder, a new request names the same pins by the new one.
    // The copy differs from its pins only in root, so any other refusal means the pins were not recognized.
    const [old, next] = [".mono-agent-workflow", ".mono"].map(name => path.join(fs.realpathSync(scratch), name, "control"));
    fs.cpSync(root, next, { recursive: true }); fs.symlinkSync(".mono", path.dirname(old));
    const pinsIn = dir => path.join(dir, path.relative(root, entry.pins.file));
    atomicJson(path.join(next, "workers.json"), { "MONO-999": { ...entry, pins: { ...entry.pins, file: pinsIn(old) } } });
    const renamed = await admitCollection(next, { ...round, request: { ...request, root: next, pins: { ...entry.pins, file: pinsIn(next) }, collectionId: `preflight-collect:${head}:3` } });
    assert.equal(renamed.refusal, "collection pin mismatch: root");
    await processes.stop(livePid); livePid = null;
    const oldPath = process.env.PATH; process.env.PATH = env.PATH;
    try {
      await t.test("task-change-resume: an «Изменение задачи» link resumes the same session and reaches the reviewer; grants and risk never change", async () => {
        const resume = path.join(runtime, "orchestrator/resume.mjs"), resumeFile = path.join(scratch, "task-change.md"), requestFile = path.join(scratch, "resume-request.json");
        const url = "https://linear.app/example/issue/MONO-999/fixture#comment-1";
        write(resumeFile, `Изменение задачи: ${url}\nRead the comment and follow it.\n`);
        write(requestFile, { root, issue: "MONO-999", resumeFile, workerWritableRoots: [...entry.workerWritableRoots, scratch] });
        const widened = run(process.execPath, [resume, "--request", requestFile]);
        assert.notEqual(widened.status, 0); assert.match(widened.stderr, /a risk or grant change is a new attempt on the same branch/u);
        write(requestFile, { root, issue: "MONO-999", resumeFile, taskChange: "https://linear.app/example/issue/MONO-999/fixture#comment-2" });
        const unquoted = run(process.execPath, [resume, "--request", requestFile]);
        assert.notEqual(unquoted.status, 0); assert.match(unquoted.stderr, /quoted in the resume file/u);
        write(requestFile, { root, issue: "MONO-999", resumeFile, taskChange: url });
        const resumed = JSON.parse(pass(run(process.execPath, [resume, "--request", requestFile]))); livePid = processes.track(resumed.pid);
        assert.equal(resumed.thread_id, entry.thread_id, "the same session resumes");
        assert.equal(resumed.collector?.status, "running");
        const changes = readJson(path.join(path.dirname(entry.pins.file), "task-changes.json"));
        assert.deepEqual(changes.map(change => [change.number, change.url]), [[1, url]]);
        assert.deepEqual(readJson(path.join(root, "workers.json"))["MONO-999"].workerWritableRoots, entry.workerWritableRoots);
        assert.equal(readJson(entry.pins.file).risk, pins.risk, "launch pins stay unchanged");
        assert.equal(fs.readdirSync(path.dirname(entry.pins.file)).some(name => /^pins\.v\d+\.json$/u.test(name)), false);
        await processes.stop(livePid); livePid = null;
      });
    } finally { process.env.PATH = oldPath; }
  } finally {
    processes.track(livePid);
    processes.registry(path.join(root, "workers.json"));
    processes.registry(path.join(scratch, "lane-orchestrator/workers.json"));
    try {
      await Promise.all([
        stopFixtureCollection(root, "MONO-999", 1),
        stopFixtureCollection(path.join(scratch, "lane-orchestrator"), "MONO-998", 1),
      ]);
    } finally {
      try { await processes.cleanup(); }
      finally { await reapScratch(scratch, { graceMs: 0 }); }
    }
    catalog.unregister();
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("collector locks retain incarnation and reclaim only dead isolated process trees", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-collector-lock-"));
  const file = path.join(dir, "head.collect.lock");
  const oldPath = process.env.PATH;
  write(path.join(dir, "ps"), `#!/usr/bin/env node
if (process.argv.includes("-axo")) console.log("${process.pid} 1 ${process.pid} S ${process.getuid()} fixture-start"); else console.log("fixture-start");
`); fs.chmodSync(path.join(dir, "ps"), 0o700); process.env.PATH = `${dir}:${oldPath}`;
  try {
    await withLock(file, async () => {
      assert.equal(readJson(file).procStart, (await import("./runtime.mjs")).processStart(process.pid));
      await assert.rejects(withLock(file, () => {}, { reclaim: true }), /locked/u);
    });
    const { reclaimLock } = await import("./runtime.mjs");
    atomicJson(file, { pid: 99999999, procStart: "dead incarnation", processGroup: 99999999 });
    reclaimLock(file);
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(file + ".reclaim"), false);
    atomicJson(file, { pid: process.pid, procStart: "old incarnation", processGroup: process.pid });
    reclaimLock(file);
    assert.equal(fs.existsSync(file), false, "a reused PID does not make the old incarnation live");
  } finally { process.env.PATH = oldPath; fs.rmSync(dir, { recursive: true, force: true }); }
});

test("collector ignores phase reports and refuses a round request before the code report", async () => {
  await collectorAttentionFixture(async f => {
    await f.poll();
    assert.deepEqual(readLedger(f.options.root, f.options.issue, 1), [], "phase reports never wait for the collector");
    fs.unlinkSync(path.join(f.options.root, "reports", `${f.options.issue}-phase-code.json`));
    await f.signedHistory(f.request(1)); atomicJson(f.roundFile, f.round(1)); await f.poll();
    const [only] = readLedger(f.options.root, f.options.issue, 1);
    assert.equal(only.result.status, "refused"); assert.match(only.result.reason, /phase code report is missing/u);
    assert.equal(fs.existsSync(path.join(f.options.root, "confirmations")), false);
  });
});

async function collectorAttentionFixture(runFixture, plugin = false, extraPins = {}) {
  const { collectOnce } = await import("./orchestrator/collector.mjs");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-collector-attention-"));
  const root = path.join(scratch, "root"), repo = path.join(scratch, "repo"), skillsRoot = path.join(scratch, "skills"), evidenceRoot = path.join(scratch, "evidence");
  const issue = "MONO-999", head = "d".repeat(40), options = { root, issue, attempt: 1 };
  const identity = { packVersion: "0.21.0", sourceCommit: head, surfaceRevision: 4 };
  const pins = { ...(plugin ? { packRoot: path.join(scratch, "task-plugin") } : {}), product: "fixture", root, worktree: repo, skillsRoot, evidenceRoot, baseRef: "origin/main", risk: "standard", critical: null,
    verification: { command: "node", args: ["verify.mjs"] }, workerWritableRoots: [repo], ...extraPins };
  const pinsFile = path.join(root, "dispatch", `${issue}-a1`, "pins.json");
  const log = path.join(root, "reports", `${issue}-collector-a1.log`);
  const roundFile = path.join(root, "reports", roundRequestName(issue, 1)), registry = path.join(root, "workers.json");
  const phase = (name, sequence) => ({ ...identity, issue, stage: "mono-deliver", attempt: 1, phase: name, kind: "phase", sequence, head,
    publishedAt: new Date().toISOString(), capsule: { phase: name, head, decisions: [], writable_roots: [repo] } });
  const request = number => ({ ...pins, pins: { file: pinsFile, digest: createHash("sha256").update(fs.readFileSync(pinsFile)).digest("hex") }, head, collect: false, workerVerification: { head: head, exitCode: 0 }, collectionId: `preflight-collect:${head}:${number}` });
  const round = (number, overrides = {}) => ({ issue, attempt: 1, request: { ...request(number), ...overrides } });
  const poll = () => collectOnce(options);
  const lines = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(line => line.includes("attention: ")) : [];
  const oldPath = process.env.PATH;
  try {
    for (const dir of [repo, skillsRoot, evidenceRoot]) fs.mkdirSync(dir, { recursive: true });
    atomicJson(pinsFile, pins);
    const entry = { ...identity, issue, stage: "mono-deliver", attempt: 1, worktree: repo, workerWritableRoots: [repo],
      pins: { file: pinsFile, digest: createHash("sha256").update(fs.readFileSync(pinsFile)).digest("hex") }, spawned_at: new Date(Date.now() - 10000).toISOString() };
    atomicJson(registry, { [issue]: entry });
    atomicJson(path.join(root, "reports", `${issue}-phase-code.json`), phase("code", 1));
    const bin = path.join(scratch, "bin");
    write(path.join(bin, "ps"), callerPs); fs.chmodSync(path.join(bin, "ps"), 0o700);
    process.env.PATH = `${bin}:${oldPath}`;
    if (plugin) write(path.join(pins.packRoot, 'VERSION'), '0.22.0\n');
    write(plugin ? path.join(pins.packRoot, 'scripts/gate.mjs') : path.join(skillsRoot, "scripts/gate.mjs"), "console.log('gate preflight: pass: fixture admission');\n");
    // A receipt in history, as the gate writes it: evidenceRoot is outside every worker grant, so it carries no signature.
    const signedHistory = async value => {
      const { randomUUID } = await import("node:crypto");
      const receipt = { issue, ...value, root: fs.realpathSync(root), worktree: fs.realpathSync(value.worktree), evidenceRoot: fs.realpathSync(value.evidenceRoot), workerWritableRoots: value.workerWritableRoots.map(dir => fs.realpathSync(dir)).sort(),
        producer: REVIEW_PRODUCER, runId: randomUUID(), modelRoutes: null };
      const file = path.join(value.evidenceRoot, "history", `${receipt.runId}.json`);
      atomicJson(file, { receipt });
      return { receipt: file, receiptDigest: digest({ receipt }) };
    };
    await runFixture({ poll, lines, roundFile, round, registry, entry, phase, request, signedHistory, options, scratch, evidenceRoot, head, skillsRoot, pinsFile });
  } finally { process.env.PATH = oldPath; fs.rmSync(scratch, { recursive: true, force: true }); }
}

test("plugin collector executes the task folder gate with a separate helper root", async () => {
  await collectorAttentionFixture(async f => {
    atomicJson(f.roundFile, f.round(1));
    const history = await f.signedHistory(f.request(1)); await f.poll();
    const [only] = readLedger(f.options.root, f.options.issue, 1);
    assert.equal(only.result.status, 'done', JSON.stringify(only.result));
    assert.equal(only.result.gate, 'gate preflight: pass: fixture admission');
    assert.equal(only.result.receipt, history.receipt);
    assert.notEqual(f.request(1).packRoot, f.request(1).skillsRoot);
  }, true);
});

for (const sharedId of [false, true]) test(`MONO-1102: an open host verification on another attempt does not freeze a peer collector (shared ID: ${sharedId})`, async () => {
  await collectorAttentionFixture(async f => {
    const { openHostRun, settleHostRun } = await import("./review-rounds.mjs");
    const { root, issue, attempt } = f.options;
    const foreignPins = path.join(root, "dispatch", "MONO-998-a1", "pins.json");
    atomicJson(foreignPins, { evidenceRoot: f.evidenceRoot, hostVerification: true });
    const registry = readJson(f.registry);
    atomicJson(f.registry, { ...registry, "MONO-998": { attempt: 1 } });
    const id = f.request(sharedId ? 1 : 2).collectionId;
    const own = await f.signedHistory(f.request(1));
    const foreign = await f.signedHistory({ ...f.request(1), collectionId: id, pins: { file: foreignPins, digest: "a".repeat(64) } });
    const kept = fs.readFileSync(foreign.receipt);
    const marker = openHostRun(f.evidenceRoot, id, foreignPins);
    try {
      atomicJson(f.roundFile, f.round(1));
      await f.poll();
      const { result } = readLedger(root, issue, attempt)[0];
      assert.equal(result.status, "done");
      assert.equal(result.receiptDigest, own.receiptDigest);
      assert.equal(fs.existsSync(marker), true, "foreign attempt host marker stays untouched");
      assert.deepEqual(fs.readFileSync(foreign.receipt), kept);
    } finally {
      settleHostRun(f.evidenceRoot, id, foreignPins);
    }
  });
});

test("MONO-489: recovery quarantines the interrupted collection's receipt and keeps the peer's", async () => {
  await collectorAttentionFixture(async f => {
    const { openHostRun, recoverHostRun } = await import("./review-rounds.mjs");
    const request = f.request(1), own = await f.signedHistory(request);
    const peerPins = { file: path.join(f.options.root, "dispatch/MONO-998-a1/pins.json"), digest: "b".repeat(64) };
    const peer = await f.signedHistory({ ...request, pins: peerPins });
    const kept = fs.readFileSync(peer.receipt);
    const marker = openHostRun(f.evidenceRoot, request.collectionId, f.pinsFile);
    await recoverHostRun(f.evidenceRoot, request.collectionId, f.pinsFile, { binding: request.pins });
    assert.equal(fs.existsSync(marker), false);
    assert.equal(fs.existsSync(own.receipt), false);
    assert.deepEqual(fs.readFileSync(peer.receipt), kept);
  });
});

test("MONO-489: a read-denied mutable head receipt does not block the peer's collector", async () => {
  await collectorAttentionFixture(async f => {
    const { openHostRun, settleHostRun } = await import("./review-rounds.mjs");
    const { root, issue, attempt } = f.options;
    const otherPins = path.join(root, "dispatch/MONO-998-a1/pins.json");
    atomicJson(otherPins, { evidenceRoot: f.evidenceRoot, hostVerification: true });
    const own = await f.signedHistory(f.request(1));
    const headReceipt = path.join(f.evidenceRoot, `${f.head}.json`);
    const history = readJson(own.receipt);
    atomicJson(headReceipt, history);
    const id = f.request(2).collectionId;
    const fd = fs.openSync(headReceipt, "r");
    try {
      // S17 starts with a copy the host cannot read and can identify from history.
      fs.chmodSync(headReceipt, 0);
      openHostRun(f.evidenceRoot, id, otherPins);
      assert.equal(settleHostRun(f.evidenceRoot, id, otherPins).touched, null);
      const stat = fs.statSync(headReceipt);
      assert.equal(stat.mode & 0o777, 0);
      assert.equal(stat.ino, fs.fstatSync(fd).ino);
      assert.deepEqual(fs.readFileSync(fd), fs.readFileSync(own.receipt));
    } finally { fs.closeSync(fd); }
    atomicJson(f.roundFile, f.round(1));
    await f.poll();
    const { result } = readLedger(root, issue, attempt)[0];
    assert.equal(result.status, "done");
    assert.equal(result.receiptDigest, own.receiptDigest);
    assert.deepEqual(readJson(headReceipt), history);
    assert.deepEqual(readJson(own.receipt), history);
  });
});

test("MONO-489: the collector stops after an explicit evidence refusal without a receipt", async () => {
  await collectorAttentionFixture(async f => {
    const launches = path.join(f.scratch, "launches");
    const reason = "collection consistency failed: evidence changed during host verification: marker unavailable";
    write(path.join(f.skillsRoot, "scripts/gate.mjs"), `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(launches)}, "launch\\n");
console.log(${JSON.stringify(`gate preflight: fail: ${reason}`)});`);
    atomicJson(f.roundFile, f.round(1));
    await f.poll();
    const { root, issue, attempt } = f.options;
    const { result } = readLedger(root, issue, attempt)[0];
    assert.equal(result.status, "failed");
    assert.equal(result.reason, reason);
    assert.equal(fs.readFileSync(launches, "utf8"), "launch\n");
  });
});

test("MONO-661: an interrupted gate leaves its verification checkpoint with the collector", async () => {
  await collectorAttentionFixture(async f => {
    const { openHostRun } = await import("./review-rounds.mjs");
    const { collectionId } = f.request(1);
    const saved = path.join(f.evidenceRoot, "history", "saved.json");
    atomicJson(saved, { receipt: null });
    const original = fs.readFileSync(saved);
    let checkpoint;
    const marker = openHostRun(f.evidenceRoot, collectionId, f.pinsFile, { onOpen: state => { checkpoint = state; } });
    fs.rmSync(marker);
    fs.rmSync(saved);

    write(path.join(f.skillsRoot, "scripts/gate.mjs"), `
await globalThis.monoHostRunCheckpoint(${JSON.stringify(checkpoint)});
process.exitCode = 1;
`);
    atomicJson(f.roundFile, f.round(1));
    await f.poll();

    const { root, issue, attempt } = f.options;
    const { result } = readLedger(root, issue, attempt)[0];
    assert.equal(result.status, "failed");
    assert.match(result.reason, /evidence changed during host verification: history\/saved\.json/u);
    assert.deepEqual(fs.readFileSync(saved), original);
  }, false, { hostVerification: true });
});

test("MONO-1102: host-verified peer collector proceeds concurrently during another attempt's active collection", async () => {
  await collectorAttentionFixture(async f => {
    const { beginCollection, openHostRun, settleHostRun } = await import("./review-rounds.mjs");
    const { root, issue, attempt } = f.options;
    const foreignPins = path.join(root, "dispatch/MONO-998-a1/pins.json");
    atomicJson(foreignPins, { evidenceRoot: f.evidenceRoot, hostVerification: true });
    const peer = { file: foreignPins, digest: "a".repeat(64) }, id = f.request(2).collectionId;
    const active = beginCollection(peer, id, true);
    try {
      await f.signedHistory(f.request(1));
      atomicJson(f.roundFile, f.round(1));
      await f.poll();
      assert.equal(readLedger(root, issue, attempt)[0].result.status, "done", "peer collector must not freeze on another attempt's active collection");
      const record = path.join(root, "consumed/MONO-998-a1/collection-running.json");
      assert.equal(fs.existsSync(record), true, "other attempt's own reservation stays intact");
      openHostRun(f.evidenceRoot, id, foreignPins);
      settleHostRun(f.evidenceRoot, id, foreignPins);
    } finally { active.end(false); }
  }, false, { hostVerification: true });
});

test("MONO-1102: simultaneous host-pinned collectors proceed concurrently without blocking each other", async () => {
  await collectorAttentionFixture(async f => {
    const { collectOnce } = await import("./orchestrator/collector.mjs");
    const { root, attempt } = f.options, peerIssue = "MONO-998";
    const peerWorktree = path.join(f.scratch, "peer"), peerEvidence = path.join(f.scratch, "peer-evidence");
    for (const directory of [peerWorktree, peerEvidence]) fs.mkdirSync(directory);
    const peerPins = path.join(root, "dispatch", `${peerIssue}-a1`, "pins.json");
    const peer = { ...readJson(f.pinsFile), worktree: peerWorktree, evidenceRoot: peerEvidence, workerWritableRoots: [peerWorktree] };
    atomicJson(peerPins, peer);
    const binding = { file: peerPins, digest: createHash("sha256").update(fs.readFileSync(peerPins)).digest("hex") };
    atomicJson(f.registry, { ...readJson(f.registry), [peerIssue]: { ...f.entry, issue: peerIssue, worktree: peerWorktree, pins: binding, workerWritableRoots: [peerWorktree] } });
    const phase = f.phase("code", 1);
    atomicJson(path.join(root, "reports", `${peerIssue}-phase-code.json`), { ...phase, issue: peerIssue, capsule: { ...phase.capsule, writable_roots: [peerWorktree] } });
    const peerRequest = { ...f.request(1), ...peer, pins: binding };
    const peerRound = path.join(root, "reports", roundRequestName(peerIssue, attempt));
    atomicJson(peerRound, { issue: peerIssue, attempt, request: peerRequest });
    atomicJson(f.roundFile, f.round(1));
    await f.signedHistory(f.request(1));
    await f.signedHistory(peerRequest);

    const release = path.join(f.scratch, "release-gate");
    const reached = path.join(f.scratch, "gate-started");
    write(path.join(f.skillsRoot, "scripts/gate.mjs"), `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(reached)}, 'gate\\n');
const request = JSON.parse(fs.readFileSync(process.argv.at(-1)));
if (request.pins.file === ${JSON.stringify(f.pinsFile)})
  while (!fs.existsSync(${JSON.stringify(release)})) await new Promise(resolve => setTimeout(resolve, 20));
console.log('gate preflight: pass: fixture reconciliation');
`);
    const first = f.poll();
    const collectPeer = () => collectOnce({ root, issue: peerIssue, attempt });
    try {
      // The file appears before its text does.
      for (let i = 0; i < 200 && !(fs.existsSync(reached) && fs.readFileSync(reached, "utf8")); i++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(fs.readFileSync(reached, "utf8"), "gate\n");
      // Peer collector completes immediately while first attempt's gate is still running.
      await collectPeer();
      assert.equal(readLedger(root, peerIssue, attempt)[0].result.status, "done");
    } finally {
      fs.writeFileSync(release, "");
      await first;
    }
    for (const issue of [f.options.issue, peerIssue]) {
      const { result } = readLedger(root, issue, attempt)[0];
      assert.equal(result.status, "done", JSON.stringify(result));
      assert.match(result.gate, /pass: fixture reconciliation/);
    }
  }, false, { hostVerification: true });
});

test("MONO-481 collector keeps the first round in flight without a gate launch until the host's screen check of the head", async () => {
  await collectorAttentionFixture(async f => {
    const launches = path.join(f.scratch, "gate-launches");
    write(path.join(f.skillsRoot, "scripts/gate.mjs"), `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(launches)}, 'gate\\n'); console.log('gate preflight: pass: fixture admission');\n`);
    atomicJson(f.roundFile, f.round(1));
    await f.poll(); await f.poll();
    const [waiting] = readLedger(f.options.root, f.options.issue, 1);
    assert.equal(waiting.result ?? null, null, "the round stays in flight: the worker keeps waiting, no new park");
    assert.equal(fs.existsSync(launches), false, "no gate launch, no collection retry consumed");
    assert.equal(fs.existsSync(path.join(f.options.root, "consumed", `${f.options.issue}-a1`, "collection-running.json")), false);
    assert.deepEqual(f.lines().map(line => line.replace(/^\S+ /u, "")),
      [`attention: screen check waiting: ${f.head}: run mono:qa given-version on this head, then qa.mjs screen-check`], "logged once for the orchestrator");
    // The note the watcher turns into EVENT:screen-check, in the host-owned ledger.
    const note = path.join(f.options.root, "consumed", `${f.options.issue}-a1`, "screen-check-request.json"), noted = JSON.parse(fs.readFileSync(note, "utf8"));
    assert.deepEqual([noted.head, noted.collectionId], [f.head, `preflight-collect:${f.head}:1`]);
    // Another head's result, or this head's result bound to other pins (a forgery), does not release it.
    const binding = f.entry.pins;
    writeScreenCheck("e".repeat(40), "passed", "report", binding); await f.poll();
    writeScreenCheck(f.head, "passed", "report", { file: f.pinsFile, digest: "0".repeat(64) }); await f.poll();
    assert.equal(fs.existsSync(launches), false);
    // Results live only in the host-owned ledger, never in evidenceRoot.
    assert.equal(fs.existsSync(path.join(f.evidenceRoot, "screen-check")), false);
    // The host's result for this head releases the round to the gate (mismatches too: the gate refuses them with a receipt).
    writeScreenCheck(f.head, "mismatches", "https://linear.app/x#comment-1", binding);
    await f.poll();
    assert.ok(fs.readFileSync(launches, "utf8").length > 0, "the gate runs once the head has a result");
    assert.equal(fs.existsSync(note), false, "the note is removed once the head has a result");
    // The stub gate writes no receipt, so the round ends like any receipt-less collection.
    assert.match(readLedger(f.options.root, f.options.issue, 1)[0].result.reason, /collection retries exhausted/);
  }, false, { screenCheck: true });
});

for (const liveRun of [true, undefined]) test(`MONO-691: first collection starts with no live run (pin ${liveRun})`, async () => {
  await collectorAttentionFixture(async f => {
    const { root, issue, attempt } = f.options;
    const log = path.join(root, "logs", `${issue}-mono-deliver-a${attempt}.jsonl`);
    write(log, '{"type":"thread.started","thread_id":"fixture"}\n');
    atomicJson(f.registry, { [issue]: { ...f.entry, log, transport: "codex-cli" } });
    atomicJson(path.join(root, "control.json"), { state: "active", halt: false });
    const note = path.join(root, "consumed", `${issue}-a${attempt}`, "live-run-request", `${f.head}.json`);
    const gateStarted = path.join(f.scratch, "gate-started"), release = path.join(f.scratch, "release");
    write(path.join(f.skillsRoot, "scripts/gate.mjs"), `import fs from "node:fs";
if (JSON.parse(fs.readFileSync(process.argv.at(-1))).collect) {
  fs.writeFileSync(${JSON.stringify(gateStarted)}, "");
  while (!fs.existsSync(${JSON.stringify(release)})) await new Promise(resolve => setTimeout(resolve, 20));
}
console.log("gate preflight: pass: fixture admission");\n`);
    atomicJson(f.roundFile, f.round(1));
    const polling = f.poll();
    try {
      for (let i = 0; i < 200 && !fs.existsSync(gateStarted); i++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(fs.existsSync(gateStarted), "collection starts without a live result");
      assert.equal(readLedger(root, issue, attempt)[0].result, null);
      assert.equal(fs.existsSync(note), liveRun === true);
      if (liveRun) assert.equal(readJson(note).head, f.head);
      const output = pass(spawnSync(process.execPath, ["scripts/watch-workers.mjs", "--root", root, "--once"], { encoding: "utf8" }));
      if (liveRun) assert.match(output, new RegExp(`EVENT:live-run ${issue} .*head ${f.head}`));
      else assert.doesNotMatch(output, /EVENT:live-run/u);
    } finally {
      write(release, "");
      await polling;
    }
  }, false, { liveRun });
});

test("MONO-521 collector keeps the first round in flight while the host's screen check by items needs a continuation", async () => {
  await collectorAttentionFixture(async f => {
    const launches = path.join(f.scratch, "gate-launches");
    write(path.join(f.skillsRoot, "scripts/gate.mjs"), `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(launches)}, 'gate\\n'); console.log('gate preflight: pass: fixture admission');\n`);
    const binding = f.entry.pins, shot = path.join(f.scratch, "shot.png");
    write(shot, "png");
    writeScreenItems(f.head, [{ id: "A1", source: "design", kind: "action", artboard: "01", mode: "light", expectation: "Save stores the entry." },
      { id: "L1", source: "design", kind: "look", artboard: "01", mode: "dark", expectation: "Artboard 01 in dark mode." }], binding);
    atomicJson(f.roundFile, f.round(1));
    await f.poll();
    // The dark mode was not reached: no holding item, but the check is not finished.
    assert.equal(writeScreenFindings(f.head, [{ id: "A1", outcome: "passed", evidence: [shot] }], "https://linear.app/x#comment-1", binding).outcome, "continue");
    await f.poll(); await f.poll();
    assert.equal(fs.existsSync(launches), false, "no gate launch while the continuation is missing");
    assert.equal(readLedger(f.options.root, f.options.issue, 1)[0].result ?? null, null, "the round stays in flight");
    assert.ok(f.lines().some(line => line.includes(`attention: screen check continuation waiting: ${f.head}`)), f.lines().join("\n"));
    const note = path.join(f.options.root, "consumed", `${f.options.issue}-a1`, "screen-check-request.json");
    assert.equal(JSON.parse(fs.readFileSync(note, "utf8")).head, f.head, "the note stands, so the watcher keeps asking");
    assert.equal(writeScreenFindings(f.head, [{ id: "L1", outcome: "remark", actual: "Smaller title.", evidence: [shot] }], "https://linear.app/x#comment-2", binding).outcome, "passed");
    await f.poll();
    assert.ok(fs.readFileSync(launches, "utf8").length > 0, "the finished check releases the round to the gate");
    assert.equal(fs.existsSync(note), false);
  }, false, { screenCheck: true });
});

test("collector records a refused round once for a request off the launch pins, also after a restart", async () => {
  await collectorAttentionFixture(async f => {
    atomicJson(f.roundFile, f.round(1, { risk: "deep" })); await f.poll();
    const ledger = readLedger(f.options.root, f.options.issue, 1);
    assert.deepEqual(ledger.map(item => [item.admission.ordinal, item.result.status, item.result.reason]), [[1, "refused", "collection pin mismatch: risk"]]);
    const logFile = path.join(f.options.root, "reports", `${f.options.issue}-collector-a1.log`), beforeLog = fs.readFileSync(logFile, "utf8");
    await f.poll();
    const module = new URL("./orchestrator/collector.mjs", import.meta.url).href;
    pass(spawnSync(process.execPath, ["--input-type=module", "-e", `const {collectOnce}=await import(${JSON.stringify(module)});await collectOnce(${JSON.stringify(f.options)});`], { encoding: "utf8" }));
    assert.deepEqual(readLedger(f.options.root, f.options.issue, 1), ledger);
    assert.equal(fs.readFileSync(logFile, "utf8"), beforeLog, "a known request is skipped silently");
  });
});

test("collector-replaced-request: an admitted collectionId never takes another request; the next one is admitted after the result", async () => {
  await collectorAttentionFixture(async f => {
    atomicJson(f.roundFile, f.round(1, { risk: "deep" })); await f.poll();
    const before = readLedger(f.options.root, f.options.issue, 1);
    atomicJson(f.roundFile, f.round(1)); await f.poll(); await f.poll();
    assert.deepEqual(readLedger(f.options.root, f.options.issue, 1), before, "the refused result stays bound to the first request");
    assert.deepEqual(f.lines().map(line => line.replace(/^\S+ /u, "")), [`attention: collectionId preflight-collect:${"d".repeat(40)}:1 already admitted for another request`]);
    atomicJson(f.roundFile, f.round(2)); await f.signedHistory(f.request(2)); await f.poll();
    const after = readLedger(f.options.root, f.options.issue, 1);
    assert.deepEqual(after.map(item => [item.admission.ordinal, item.admission.collectionId.endsWith(":2") || item.admission.ordinal === 1, item.result.status]), [[1, true, "refused"], [2, true, "done"]]);
  });
});

test("collector finishes an admitted round before reading a newer request", async () => {
  await collectorAttentionFixture(async f => {
    const { admitRound } = await import("./review-rounds.mjs");
    admitRound(f.options.root, f.options.issue, 1, f.request(1));
    await f.signedHistory(f.request(1));
    atomicJson(f.roundFile, f.round(2)); await f.poll();
    const ledger = readLedger(f.options.root, f.options.issue, 1);
    assert.deepEqual(ledger.map(item => [item.admission.ordinal, item.result?.status]), [[1, "done"]], "the overwritten mailbox cannot skip the admitted round");
    await f.signedHistory(f.request(2)); await f.poll();
    assert.deepEqual(readLedger(f.options.root, f.options.issue, 1).map(item => item.result.status), ["done", "done"]);
  });
});

test("collector-refusal-persisted: a refused admission is recorded after a restart and never runs", async () => {
  await collectorAttentionFixture(async f => {
    const { admitRound } = await import("./review-rounds.mjs");
    admitRound(f.options.root, f.options.issue, 1, f.request(1), { refusal: "collection pin mismatch: packRoot" });
    await f.signedHistory(f.request(1)); await f.poll();
    const [only] = readLedger(f.options.root, f.options.issue, 1);
    assert.deepEqual([only.result.status, only.result.reason, only.result.gate], ["refused", "collection pin mismatch: packRoot", undefined]);
  });
});

test("collector launch lock error records nothing", async () => {
  await collectorAttentionFixture(async f => {
    atomicJson(f.roundFile, f.round(1));
    await withLock(path.join(f.options.root, "launch.lock"), async () => { await assert.rejects(f.poll(), /operation locked/u); });
    assert.deepEqual(readLedger(f.options.root, f.options.issue, 1), []); assert.equal(f.lines().length, 0);
  });
});

test("MONO-489: an admitted round stays in flight while the launch lock is occupied", async t => {
  await collectorAttentionFixture(async f => {
    const { admitRound } = await import("./review-rounds.mjs");
    const { root, issue, attempt } = f.options, request = f.request(1);
    admitRound(root, issue, attempt, request);
    await f.signedHistory(request);
    const lock = path.join(root, "launch.lock");
    atomicJson(lock, { pid: process.pid });
    const wait = t.mock.method(Atomics, "wait", () => "timed-out");
    try { await f.poll(); }
    finally { wait.mock.restore(); fs.unlinkSync(lock); }
    assert.equal(readLedger(root, issue, attempt)[0].result, null);
    assert.match(f.lines().at(-1), /launch\.lock/);
    await f.poll();
    assert.equal(readLedger(root, issue, attempt)[0].result.status, "done");
  });
});

async function waitForFixture(predicate, {
  quietMs = 60_000,
  maxMs = 180_000,
  pollMs = 150,
  progress = () => "",
  describeFailure = () => "no log",
  now = Date.now,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const startedAt = now();
  let lastProgress = progress();
  let lastActivityAt = startedAt;
  while (!predicate()) {
    const current = now();
    const currentProgress = progress();
    if (currentProgress !== lastProgress) {
      lastProgress = currentProgress;
      lastActivityAt = current;
    }
    if (current - lastActivityAt > quietMs || current - startedAt > maxMs) {
      assert.fail(`fixture deadline: ${describeFailure()}`);
    }
    await wait(pollMs);
  }
}

test("MONO-1306: waitForFixture extends quiet window while progress advances and still catches hangs", async () => {
  let clock = 0;
  const tick = ms => { clock += ms; };
  await waitForFixture(() => clock >= 150_000, {
    quietMs: 60_000,
    maxMs: 180_000,
    pollMs: 10_000,
    progress: () => String(Math.floor(clock / 30_000)),
    now: () => clock,
    wait: tick,
  });
  assert.equal(clock, 150_000);

  clock = 0;
  await assert.rejects(
    () => waitForFixture(() => false, {
      quietMs: 60_000,
      maxMs: 180_000,
      pollMs: 10_000,
      describeFailure: () => "hung silently",
      now: () => clock,
      wait: tick,
    }),
    /fixture deadline: hung silently/,
  );
  assert.ok(clock > 60_000 && clock <= 70_000, `silent hang must trip quietMs, tripped at ${clock}ms`);

  clock = 0;
  let noise = 0;
  await assert.rejects(
    () => waitForFixture(() => false, {
      quietMs: 60_000,
      maxMs: 180_000,
      pollMs: 10_000,
      progress: () => String(++noise),
      describeFailure: () => "hung noisily",
      now: () => clock,
      wait: tick,
    }),
    /fixture deadline: hung noisily/,
  );
  assert.ok(clock > 180_000 && clock <= 190_000, `noisy hang must trip maxMs, tripped at ${clock}ms`);
});

test("collector installed scratch: gate crash leaves both locks, admitted recovery, binding checks and commands", async t => {
  const { collectorStart, collectorStop, collectorStatus, collectOnce } = await import("./orchestrator/collector.mjs");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-collector-recovery-"));
  const root = path.join(scratch, "root"), repo = path.join(scratch, "repo"), evidence = path.join(scratch, "evidence"), skills = path.join(scratch, "skills"), bin = path.join(scratch, "bin");
  const issue = "MONO-999", head = "b".repeat(40), attempt = 1, options = { root, issue, attempt };
  const lock = path.join(root, "reports", `${issue}-collector-a1.lock`), headLock = path.join(evidence, `${head}.collect.lock`);
  const oldPath = process.env.PATH, rows = path.join(scratch, "rows.json");
  const oldRows = process.env.MONO_FIXTURE_ROWS;
  const runtimeUrl = new URL("./runtime.mjs", import.meta.url).href;
  const countFile = path.join(scratch, "count.json"), modeFile = path.join(scratch, "mode.json");
  const collectorLog = path.join(root, "reports", `${issue}-collector-a1.log`);
  const processes = fixtureProcesses();
  let started, validatorPid;
  const validationFile = path.join(scratch, "validation.json");
  const roundFile = path.join(root, "reports", roundRequestName(issue, 1));
  const result = ordinal => readLedger(root, issue, 1).find(item => item.admission.ordinal === ordinal)?.result ?? null;
  const collectorProgress = () => {
    const logSize = fs.existsSync(collectorLog) ? fs.statSync(collectorLog).size : 0;
    const historyDir = path.join(evidence, "history");
    const historyCount = fs.existsSync(historyDir) ? fs.readdirSync(historyDir).length : 0;
    const ledger = readLedger(root, issue, 1);
    const settled = ledger.filter(item => item.result !== null).length;
    return `${logSize}:${historyCount}:${ledger.length}:${settled}:${fs.existsSync(validationFile) ? 1 : 0}`;
  };
  const waitUntil = predicate => waitForFixture(predicate, {
    progress: collectorProgress,
    describeFailure: () => (fs.existsSync(collectorLog) ? fs.readFileSync(collectorLog, "utf8") : "no log"),
  });
  try {
    for (const dir of [repo, evidence, bin, path.dirname(lock)]) fs.mkdirSync(dir, { recursive: true });
    write(rows, [lock, headLock]);
    // Seatbelt denies host ps in a worker. This adapter supplies process telemetry
    // for real detached fixture children, checking their OS liveness by signal 0.
    write(path.join(bin, "ps"), `#!/usr/bin/env node
const fs=require('fs');
if(!process.argv.includes('-axo')) { console.log('fixture-start'); process.exit(); }
const live=p=>{try{process.kill(p,0);return true}catch{return false}};
const found=new Map([[process.ppid,{pid:process.ppid,processGroup:process.ppid}]]);
for(const file of JSON.parse(fs.readFileSync(process.env.MONO_FIXTURE_ROWS))) if(fs.existsSync(file)) {
 const holder=JSON.parse(fs.readFileSync(file)); for(const row of [holder,holder.gate,...(holder.descendants??[])].filter(Boolean)) if(live(row.pid)) found.set(row.pid,row);
}
for(const row of found.values()) console.log(row.pid+' 1 '+row.processGroup+' S '+process.getuid()+' fixture-start');
`); fs.chmodSync(path.join(bin, "ps"), 0o700);
    process.env.PATH = `${bin}:${oldPath}`; process.env.MONO_FIXTURE_ROWS = rows;
    atomicJson(modeFile, { crash: false }); atomicJson(countFile, { collections: 0 });
    write(path.join(skills, "scripts/gate.mjs"), `import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';
import {withLock,atomicJson,readJson} from ${JSON.stringify(runtimeUrl)};
const request=readJson(process.argv[process.argv.indexOf('--request')+1]);
if(!request.collect){if(readJson(${JSON.stringify(modeFile)}).holdValidation){atomicJson(${JSON.stringify(validationFile)},{pid:process.pid});while(readJson(${JSON.stringify(modeFile)}).holdValidation)await new Promise(r=>setTimeout(r,50));}const receipt=readJson(path.join(request.evidenceRoot,request.head+'.json')).receipt;console.log(receipt.verification.exitCode===0?'gate preflight: pass: fixture recovered':'gate preflight: fail: fixture verification failed');process.exit();}
await withLock(path.join(request.evidenceRoot,request.head+'.collect.lock'),async()=>{
 const countFile=${JSON.stringify(countFile)},mode=readJson(${JSON.stringify(modeFile)});const count=readJson(countFile);count.collections++;atomicJson(countFile,count);if(mode.noReceipt)process.exit(78);
 const receipt={issue:${JSON.stringify(issue)},producer:'gate-review-v3',runId:crypto.randomUUID(),head:request.head,base:request.head,collectionId:request.collectionId,product:request.product,skillsRoot:request.skillsRoot,
 root:fs.realpathSync(request.root),worktree:fs.realpathSync(request.worktree),evidenceRoot:fs.realpathSync(request.evidenceRoot),risk:request.risk,critical:request.critical,workerWritableRoots:request.workerWritableRoots.map(p=>fs.realpathSync(p)).sort(),
 ...(request.pins?{pins:request.pins}:{}),verification:{...request.verification,exitCode:mode.failed?1:0}};
 if(mode.corrupt) receipt[mode.corrupt]=mode.value;
 const envelope={receipt};
 atomicJson(path.join(request.evidenceRoot,'history',receipt.runId+'.json'),envelope);
 if(mode.crash){const holder=readJson(${JSON.stringify(lock)});process.kill(holder.pid,'SIGKILL');process.exit(77);}
 atomicJson(path.join(request.evidenceRoot,request.head+'.json'),envelope);
 console.log(mode.failed?'gate preflight: fail: fixture verification failed':'gate preflight: pass: fixture collected');
});
`);
    const pins = { product: "fixture", root, worktree: repo, skillsRoot: skills, baseRef: "origin/main", evidenceRoot: evidence,
      risk: "standard", critical: null, verification: { command: "node", args: ["verify.mjs"] }, workerWritableRoots: [repo] };
    const pinsFile = path.join(root, "dispatch", `${issue}-a1`, "pins.json"); atomicJson(pinsFile, pins);
    const identity = { packVersion: "0.21.0", sourceCommit: head, surfaceRevision: 4 };
    const entry = { ...identity, issue, stage: "mono-deliver", attempt, worktree: repo, workerWritableRoots: [repo],
      pins: { file: pinsFile, digest: createHash("sha256").update(fs.readFileSync(pinsFile)).digest("hex") }, spawned_at: new Date(Date.now() - 10000).toISOString() };
    atomicJson(path.join(root, "workers.json"), { [issue]: entry });
    const code = { ...identity, issue, stage: "mono-deliver", attempt, phase: "code", kind: "phase", sequence: 1, head,
      publishedAt: new Date().toISOString(), capsule: { phase: "code", head, writable_roots: [repo], decisions: [] } };
    atomicJson(path.join(root, "reports", `${issue}-phase-code.json`), code);
    started = await collectorStart(options); processes.track(started.pid); assert.ok(started.procStart);
    await assert.rejects(collectorStart(options), /locked/u);
    assert.equal(collectorStatus(options).status, "running-or-unverified");
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.deepEqual(readLedger(root, issue, 1), [], "the running collector waits for a round request");
    const request = { ...pins, pins: collectionPinsBinding(entry), head, collect: false, workerVerification: { head: head, exitCode: 0 }, collectionId: `preflight-collect:${head}:1` };
    atomicJson(modeFile, { crash: true }); atomicJson(roundFile, { issue, attempt, request });
    await waitUntil(() => fs.existsSync(path.join(evidence, "history")) && fs.readdirSync(path.join(evidence, "history")).length === 1 && collectorStatus(options).status === "stale");
    await processes.stop(started.pid);
    assert.equal(fs.existsSync(lock), true); assert.equal(fs.existsSync(headLock), true); assert.equal(fs.existsSync(path.join(evidence, `${head}.json`)), false);
    assert.equal(readLedger(root, issue, 1)[0].result, null, "the crashed round stays admitted without a result");
    // The worker overwrites its mailbox: the admitted round is still finished first.
    atomicJson(roundFile, { issue, attempt, request: { ...request, collectionId: `preflight-collect:${head}:9` } });
    atomicJson(modeFile, { holdValidation: true }); started = await collectorStart(options); processes.track(started.pid);
    await waitUntil(() => fs.existsSync(validationFile)); validatorPid = processes.track(readJson(validationFile).pid);
    const recoveryPid = started.pid; process.kill(recoveryPid, "SIGKILL"); started = null;
    await waitUntil(() => { try { process.kill(recoveryPid, 0); return false; } catch { return true; } });
    await processes.stop(recoveryPid);
    const { reclaimLock: reclaimHead } = await import("./runtime.mjs");
    assert.throws(() => reclaimHead(headLock), /locked/u, "a live detached validation gate protects the head lock after collector death");
    await assert.rejects(collectorStart(options), /locked/u);
    atomicJson(modeFile, { crash: false });
    await waitUntil(() => collectorStatus(options).status === "stale"); await processes.stop(validatorPid); validatorPid = null;
    atomicJson(roundFile, { issue, attempt, request });
    started = await collectorStart(options); processes.track(started.pid);
    await waitUntil(() => result(1) !== null);
    assert.equal(result(1).status, "done"); assert.equal(result(1).gate, "gate preflight: pass: fixture recovered");
    assert.equal(readJson(countFile).collections, 1, "history recovery never repeats review");
    assert.equal(fs.existsSync(headLock), false); assert.deepEqual(readJson(path.join(evidence, `${head}.json`)), readJson(result(1).receipt));
    collectorStop(options); await waitUntil(() => !fs.existsSync(lock)); await processes.stop(started.pid); started = null;
    assert.equal(collectorStatus(options).status, "stopped");
    await t.test("dead holder cannot reclaim a live orphan descendant", async () => {
      const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
      const exited = new Promise(resolve => child.once("exit", resolve));
      try {
        const holder = { pid: 99999999, procStart: "fixture-start", processGroup: 99999999,
          descendants: [{ pid: child.pid, procStart: "fixture-start", processGroup: 99999999 }] };
        atomicJson(lock, holder); atomicJson(headLock, holder);
        await assert.rejects(collectorStart(options), /locked/u);
        const { reclaimLock } = await import("./runtime.mjs");
        assert.throws(() => reclaimLock(headLock), /locked/u);
        assert.equal(fs.existsSync(headLock + ".reclaim"), false);
        child.kill("SIGKILL"); await exited;
        reclaimLock(headLock); collectorStop(options);
        assert.equal(fs.existsSync(lock), false); assert.equal(fs.existsSync(headLock), false);
      } finally { child.kill("SIGKILL"); await exited; }
    });
    const next = () => { const ordinal = readLedger(root, issue, 1).length + 1, id = `preflight-collect:${head}:${ordinal + 10}`;
      atomicJson(roundFile, { issue, attempt, request: { ...request, collectionId: id } }); return ordinal; };
    await t.test("receipt binding rejects mismatches and ignores a receipt for another attempt", async () => {
      for (const [field, value] of [["risk", "deep"], ["critical", "wrong"], ["workerWritableRoots", []], ["verification", { command: "wrong", args: [] }], ["pins", { file: "wrong", digest: "0".repeat(64) }]]) {
        const ordinal = next(); atomicJson(modeFile, { corrupt: field, value });
        await collectOnce(options);
        const reason = field === "pins" ? /collection retries exhausted without a receipt/ : new RegExp(`binding mismatch: ${field}`);
        assert.equal(result(ordinal).status, "failed"); assert.match(result(ordinal).reason, reason);
      }
    });
    await t.test("failed collections are completed and never reviewed twice", async () => {
      const ordinal = next(), count = readJson(countFile).collections; atomicJson(modeFile, { failed: true });
      await collectOnce(options);
      assert.equal(result(ordinal).status, "done"); assert.match(result(ordinal).gate, /^gate preflight: fail:/);
      assert.equal(readJson(countFile).collections, count + 1);
      await collectOnce(options); assert.equal(readJson(countFile).collections, count + 1);
    });
    await t.test("a started run without a receipt retries only within its allowance, then fails", async () => {
      const ordinal = next(), count = readJson(countFile).collections; atomicJson(modeFile, { noReceipt: true });
      await collectOnce(options);
      assert.equal(result(ordinal).status, "failed"); assert.match(result(ordinal).reason, /retries exhausted/);
      await collectOnce(options);
      assert.equal(readJson(countFile).collections, count + 2);
    });
  } finally {
    try {
      if (started) collectorStop(options);
    } finally {
      try { await processes.cleanup(); } finally {
        process.env.PATH = oldPath;
        if (oldRows === undefined) delete process.env.MONO_FIXTURE_ROWS; else process.env.MONO_FIXTURE_ROWS = oldRows;
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    }
  }
});

test("AC4 collector accepts old reviewDataset receipts and new receipts without the field", async t => {
  for (const shape of ["new", "0.49.x", "before-0.49.0"]) await t.test(shape, async () => {
    await collectorAttentionFixture(async f => {
      const pinsFile = f.entry.pins.file, base = readJson(pinsFile);
      const archive = path.join(f.scratch, "evidence/datasets/scope.v1.md"); write(archive, "Archived context.\n");
      const hash = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
      if (shape !== "new") Object.assign(base, { reviewDataset: shape === "0.49.x" ? null : archive,
        reviewDatasetVersion: shape === "0.49.x" ? 0 : 1, reviewDatasetDigest: shape === "0.49.x" ? null : hash });
      atomicJson(pinsFile, base);
      const registry = readJson(f.registry); registry[f.entry.issue].pins.digest = createHash("sha256").update(fs.readFileSync(pinsFile)).digest("hex"); atomicJson(f.registry, registry);
      const request = { ...f.request(1), ...(shape === "new" ? {} : { reviewDatasetVersion: base.reviewDatasetVersion }),
        ...(shape === "before-0.49.0" ? { reviewDataset: archive } : {}) };
      atomicJson(f.roundFile, { issue: f.options.issue, attempt: 1, request });
      const signed = await f.signedHistory(request), envelope = readJson(signed.receipt);
      if (shape !== "new") envelope.receipt.reviewDataset = shape === "0.49.x" ? null : { source: archive,
        archive, version: 1, digest: hash, copy: ".orchestrator/review-dataset-old.md" };
      atomicJson(signed.receipt, envelope); fs.unlinkSync(archive);
      await f.poll();
      const [only] = readLedger(f.options.root, f.options.issue, 1);
      assert.equal(only.result.status, "done", JSON.stringify(only.result));
      assert.equal(only.admission.manifestDigest, digest(base));
      const receipt = readJson(path.join(base.evidenceRoot, f.request(1).head + ".json")).receipt;
      assert.equal(Object.hasOwn(receipt, "reviewDataset"), shape !== "new");
    });
  });
});

test("collector startup timeout stops its detached child before reporting failure", async () => {
  const { awaitCollectorReady } = await import("./orchestrator/collector.mjs");
  const { spawn } = await import("node:child_process");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-collector-timeout-"));
  const lock = path.join(scratch, "late.lock");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {require('fs').writeFileSync(process.argv[1], JSON.stringify({pid:process.pid,ready:true}));}, 800);setInterval(()=>{},1000);", lock], { detached: true, stdio: "ignore" });
  try {
    await assert.rejects(awaitCollectorReady(child, lock, 100), /did not acquire attempt lock/u);
    assert.ok(child.signalCode || child.exitCode !== null, "the child has exited before the rejection reaches the caller");
    assert.equal(fs.existsSync(lock), false, "no collector can acquire a late lock after failed startup");
  } finally { await stopFixtureProcess(child.pid); fs.rmSync(scratch, { recursive: true, force: true }); }
});


test("preapply AE12 named contracts on installed scratch", { concurrency: 2 }, async t => {
  // Keep a single shard registration. Each group owns its installed copy,
  // bare remote, worktree and worker registry. Only the groups overlap.
  await Promise.all([
    t.test("AE12 early refusals", group => runPreapplyAE12(group, { refusalsOnly: true })),
    t.test("AE12 ordered rollback and recovery", group => runPreapplyAE12(group, { refusalsOnly: false })),
  ]);
});

async function runPreapplyAE12(t, { refusalsOnly }) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-preapply-ae12-"));
  guardScratch(scratch);
  const catalog = registerFixtureCatalog(scratch);
  const skills = path.join(scratch, "skills"), repo = path.join(scratch, "repo"), root = path.join(scratch, "orchestrator"), bin = path.join(scratch, "bin");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`,
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  const processes = fixtureProcesses();
  const commandOptions = { env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 };
  const runGit = (cwd, ...args) => {
    const result = spawnSync("git", args, { ...commandOptions, cwd });
    processes.registry(path.join(root, "workers.json"));
    return result;
  };
  const git = (cwd, ...args) => pass(runGit(cwd, ...args));
  const execute = promisify(execFile);
  const cli = async args => {
    try {
      const { stdout, stderr } = await execute(process.execPath, args, { ...commandOptions, cwd: checkout });
      return { status: 0, stdout, stderr };
    } catch (error) {
      // Only a normal nonzero exit can be an expected refusal.
      if (!Number.isInteger(error.code)) throw error;
      return { status: error.code, stdout: error.stdout, stderr: error.stderr };
    } finally {
      processes.registry(path.join(root, "workers.json"));
    }
  };
  const input = JSON.parse(fixture("preapply-ae12.json"));
  let pid;
  try {
    for (const dir of [repo, bin, path.join(root, "reports")]) fs.mkdirSync(dir, { recursive: true });
    copyPluginFixture(skills);
    const runtime = path.join(skills, "scripts");
    write(path.join(bin, "codex"), codexFixtureStub("ae12")); fs.chmodSync(path.join(bin, "codex"), 0o700);
    atomicJson(path.join(root, "control.json"), { state: "active", halt: false }); atomicJson(path.join(root, "workers.json"), {}); writeWatcherFixture(root, env);
    git(repo, "init", "-b", "main"); const origin = path.join(scratch, "origin.git"); git(scratch, "init", "--bare", origin); git(repo, "remote", "add", "origin", origin);
    const config = path.join(repo, ".agents/mono-workflow.config.json"), policy = readJson(path.join(checkout, ".agents/mono.config.json"));
    policy.orchestration.transport = "codex-cli";
    policy.models = { ...policy.models, roles: { ...policy.models?.roles, "worker-default": { engine: "codex" }, "worker-complex": { engine: "codex" } } };
    policy.ideaGate = { since: '2026-10-17' };
    policy.orchestration.preapply = { mandate: input.mandate };
    // MONO-505: a task has 3 counted attempts; this fixture's many attempts are recorded as uncounted (MONO-504).
    atomicJson(path.join(root, "attempts-uncounted.json"), { "MONO-997": Array.from({ length: 10 }, (_, index) => ({ attempt: index + 1, reason: "AE12 fixture attempt" })) });
    policy.orchestration.dispatch = { product: "ae12", evidenceRoot: path.join(scratch, "evidence"), openDecisions: 0, lifecycle_moves: [], verification: { command: "node", args: ["scripts/verify.mjs"] } };
    write(config, JSON.stringify(policy, null, 2) + "\n"); write(path.join(repo, ".gitignore"), ".worktrees/\n.agents/ignored.txt\n"); write(path.join(repo, ".agents/directory/file"), "fixture\n"); write(path.join(repo, ".gitattributes"), ".agents/filtered.txt ident\n");
    git(repo, "add", "."); git(repo, "commit", "-m", "AE12 mandate bootstrap"); git(repo, "push", "origin", "main");
    const worktree = path.join(repo, ".worktrees/MONO-997"); git(repo, "worktree", "add", "-b", "mono/mono-997", worktree, "origin/main");
    const base = git(worktree, "rev-parse", "HEAD"), snapshot = path.join(scratch, "snapshot");
    const body = "# AE12\n# Что сделать\nPreapply.\n# Готовность агента\nAFK\n# Покрытие PRD/Spec\nU7\n# Как проверить\n1. AE12\n# Ключевые контракты\nMandate.\nРиск: standard\n";
    const rawConfig = fs.readFileSync(config, "utf8");
    const bytes = rawConfig.replace('"projectName": "Mono"', '"projectName": "AE12 applied"');
    const hash = value => createHash("sha256").update(value).digest("hex");
    const manifest = (filename, content, sha = hash(content)) => `    - \`${filename}\` sha256 \`${sha}\`\n\`\`\`text\n${content}\`\`\`\n`;
    const target = ".agents/mono-workflow.config.json", opaquePath = ".agents/opaque.txt", opaqueBytes = JSON.parse(fixture("preapply-opaque-bytes.json")).bytes;
    const good = manifest(target, bytes) + manifest(opaquePath, opaqueBytes);
    write(path.join(snapshot, "approval.md"), "Approved AE12; project Delivery."); write(path.join(snapshot, "project-brief.md"), "AE12"); write(path.join(snapshot, "prd.md"), "## Кратко\nAE12 scratch.\n");
    ideaDispatchFixture(snapshot, 'MONO-997');
    const setSpec = value => { write(path.join(snapshot, "issue-MONO-997.md"), body); write(path.join(snapshot, "tech-spec.md"), `- U7. AE12\n  - Предприменение:\n${value}- U8. Uncovered\n`); };
    setSpec(good);
    const writable = path.join(scratch, "writable.json"), temp = path.join(scratch, "worker-temp"); fs.mkdirSync(temp); write(writable, [temp]);
    const options = [path.join(runtime, "orchestrator/dispatch.mjs"), "--issue", "MONO-997", "--root", root, "--config", config, "--snapshot", snapshot, "--worker-writable-roots", writable];
    const refusal = async (pattern, flags = ["--preapply"]) => {
      const result = await cli([...options, ...flags]); if (result.status === 0) processes.track(JSON.parse(result.stdout).pid); assert.notEqual(result.status, 0, result.stdout); assert.match(result.stderr, pattern);
      assert.equal(git(worktree, "rev-parse", "HEAD"), base); assert.equal(fs.existsSync(path.join(root, "attempts.json")), false); assert.deepEqual(readJson(path.join(root, "workers.json")), {});
      assert.equal(fs.readFileSync(path.join(worktree, target), "utf8"), rawConfig);
      assert.equal(fs.existsSync(path.join(worktree, opaquePath)), false);
    };
    if (refusalsOnly) {
      await t.test("preapply-flag-required", async () => { setSpec(good); await refusal(/--preapply/u, []); });
      await t.test("preapply-mandate-required", async () => { delete policy.orchestration.preapply; write(config, policy); await refusal(/mandate/u); policy.orchestration.preapply = { mandate: input.mandate }; write(config, policy); });
      for (const [name, value, pattern] of [
        ["preapply-outside-agents", manifest("other.json", bytes), /path/u],
        ["preapply-parent-traversal", manifest(".agents/../outside", bytes), /path/u],
        ["preapply-nonregular", manifest(".agents", bytes), /path|regular/u],
        ["preapply-directory-target", manifest(".agents/directory", bytes), /regular/u],
        ["preapply-hash-mismatch", manifest(target, bytes, "0".repeat(64)), /sha256/u],
        ["preapply-table-form-refused", `| path | sha256 |\n| --- | --- |\n| ${target} | ${hash(bytes)} |\n\n    - \`${target}\`\n\`\`\`text\n${bytes}\`\`\`\n`, /path|manifest/u],
        ["preapply-malformed-second-item", manifest(target, bytes) + manifest(opaquePath, opaqueBytes, "invalid").replace("    -", "  -"), /path|sha256/u],
        ["preapply-malformed-second-extra-space", manifest(target, bytes) + manifest(opaquePath, opaqueBytes, "invalid").replace("    - ", "  -  "), /path|sha256/u],
        ["preapply-malformed-second-tab", manifest(target, bytes) + manifest(opaquePath, opaqueBytes, "invalid").replace("    - ", "  -\t"), /path|sha256/u],
        ["preapply-malformed-second-star-spacing", manifest(target, bytes) + manifest(opaquePath, opaqueBytes, "invalid").replace("    - ", "  *  "), /path|sha256/u],
        ["preapply-duplicate-path", manifest(target, bytes) + manifest(target, bytes).replace("    -", "  -"), /duplicate|repeated/u],
        ["preapply-truncated-hash", manifest(target, bytes) + manifest(opaquePath, opaqueBytes, "a".repeat(63)).replace("    -", "  -"), /path|sha256/u],
        ["preapply-missing-sha256", manifest(target, bytes) + manifest(opaquePath, opaqueBytes).replace("sha256 ", "").replace("    -", "  -"), /path|sha256/u],
        ["preapply-unclosed-path", manifest(target, bytes) + manifest(opaquePath, opaqueBytes).replace(`${opaquePath}\``, opaquePath).replace("    -", "  -"), /path|sha256/u],
        ["preapply-fence-without-path", good.replace(`    - \`${target}\` sha256 \`${hash(bytes)}\`\n`, ""), /path/u],
        ["preapply-path-without-fence", manifest(target, bytes).replace(/```text\n[\s\S]*?```\n/u, ""), /fence/u],
        ["preapply-indented-fence", good.replaceAll("```", " ```"), /column|indent/u],
        ["preapply-four-space-fence", good.replaceAll("```", "    ```"), /column|indent/u],
        ["preapply-multiple-candidates", good + "  - Предприменение:\n" + good, /multiple/u],
      ]) await t.test(name, async () => { setSpec(value); await refusal(pattern); });
      await t.test("preapply-dirty-tree", async () => { setSpec(good); const dirty = path.join(worktree, "dirty"); write(dirty, "dirty"); await refusal(/dirty/u); fs.unlinkSync(dirty); });
      await t.test("preapply-conflicting-file-parent", async () => {
        const prefix = ".agents/new-file", child = prefix + "/child";
        const value = good + manifest(prefix, "one\n") + manifest(child, "two\n");
        setSpec(value); await refusal(/regular|parent/u);
        assert.equal(fs.existsSync(path.join(worktree, prefix)), false);
      });
      return;
    }

    // The remaining cases build on earlier commits, attempts and ledger entries.
    await t.test("preapply-paused-launch-no-commit", async () => { setSpec(good); atomicJson(path.join(root, "control.json"), { state: "paused", halt: true }); try { await refusal(/halt|paused/u); } finally { git(worktree, "reset", "--hard", base); atomicJson(path.join(root, "control.json"), { state: "active", halt: false }); } });
    await t.test("preapply-late-refusal-rolls-back-commit-and-ledger", async () => {
      setSpec(good); const log = path.join(root, "logs/MONO-997-mono-deliver-a1.jsonl"); write(log, "existing log fixture\n");
      try {
        await refusal(/EEXIST/u);
        const text = fs.readFileSync(path.join(root, "ledger.md"), "utf8");
        const preapplyMatch = text.match(/^- \S+ (PREAPPLY MONO-997 [^\n]+)$/mu);
        assert.ok(preapplyMatch, "PREAPPLY line should be appended before refusal");
        assert.ok(text.includes(preapplyRollbackBody(preapplyMatch[1])), "rollback must append PREAPPLY_ROLLBACK instead of rewriting ledger");
        assert.equal(hasActivePreapplyLedger(path.join(root, "ledger.md"), preapplyMatch[1]), false);
      }
      finally { fs.unlinkSync(log); fs.rmSync(path.join(root, "ledger.md"), { force: true }); }
    });
    await t.test("MONO-1084 blocker 5: preapply rollback appends PREAPPLY_ROLLBACK and preserves concurrent B DISPATCHED line", async () => {
      setSpec(good);
      const ledgerFile = path.join(root, "ledger.md");
      const gate = path.join(runtime, "gate.mjs"), originalGate = fs.readFileSync(gate, "utf8"), backupGate = path.join(runtime, "gate-preapply-backup.mjs");
      const concurrentLine = "- 2026-12-22T10:00:00Z DISPATCHED MONO-998 a1: /tmp/concurrent-b.md; pins cafebabe; profile full; snapshot extracts";
      write(backupGate, originalGate);
      write(gate, `import fs from "node:fs"; import {isMain} from "./runtime.mjs"; export * from "./gate-preapply-backup.mjs";
if (isMain(import.meta.url)) {
  fs.appendFileSync(${JSON.stringify(ledgerFile)}, ${JSON.stringify(concurrentLine + "\n")});
  console.log("gate start: fail: injected-concurrent-refusal");
  process.exit(1);
}
`);
      try {
        await refusal(/injected-concurrent-refusal/u);
        const text = fs.readFileSync(ledgerFile, "utf8");
        const lines = text.trim().split("\n");
        const preapplyMatch = text.match(/^- \S+ (PREAPPLY MONO-997 [^\n]+)$/mu);
        assert.ok(preapplyMatch, "A must have appended PREAPPLY before gate ran");
        const preIdx = lines.findIndex(line => line.endsWith(` ${preapplyMatch[1]}`));
        const bIdx = lines.indexOf(concurrentLine);
        const rbIdx = lines.findIndex(line => line.endsWith(` ${preapplyRollbackBody(preapplyMatch[1])}`));
        assert.ok(preIdx >= 0 && bIdx > preIdx && rbIdx > bIdx,
          `expected append-only order PREAPPLY (${preIdx}) -> B DISPATCHED (${bIdx}) -> PREAPPLY_ROLLBACK (${rbIdx}); got:\n${text}`);
        assert.equal(hasActivePreapplyLedger(ledgerFile, preapplyMatch[1]), false);
      } finally {
        write(gate, originalGate); fs.rmSync(backupGate, { force: true }); fs.rmSync(ledgerFile, { force: true });
      }
    });
    await t.test("preapply-late-refusal-preserves-existing-ignored-bytes", async () => {
      const name = ".agents/ignored.txt", original = "existing local ignored bytes\n", replacement = "approved replacement\n";
      const value = good + manifest(name, replacement);
      const file = path.join(worktree, name), log = path.join(root, "logs/MONO-997-mono-deliver-a1.jsonl"); write(file, original); write(log, "existing log fixture\n");
      try { setSpec(value); await refusal(/EEXIST/u); assert.equal(fs.readFileSync(file, "utf8"), original); }
      finally { fs.unlinkSync(log); fs.rmSync(file, { force: true }); fs.rmSync(path.join(root, "ledger.md"), { force: true }); }
    });
    await t.test("preapply-transformed-staging-no-mutation", async () => {
      const name = ".agents/filtered.txt", raw = "$Id: expanded-token $\n";
      const value = good + manifest(name, raw);
      try { setSpec(value); await refusal(/staged|blob|transform/u);
        assert.equal(fs.existsSync(path.join(worktree, name)), false); assert.equal(git(worktree, "status", "--porcelain"), "");
      } finally { git(worktree, "reset", "--hard", base); atomicJson(path.join(root, "workers.json"), {}); }
    });
    await t.test("preapply-symlink", async () => {
      const link = path.join(worktree, ".agents/link"); fs.symlinkSync(config, link); git(worktree, "add", ".agents/link"); git(worktree, "commit", "-m", "link fixture");
      const linkHead = git(worktree, "rev-parse", "HEAD"); setSpec(manifest(".agents/link", bytes));
      const result = await cli([...options, "--preapply"]); assert.notEqual(result.status, 0); assert.match(result.stderr, /symbolic|symlink/u); assert.equal(git(worktree, "rev-parse", "HEAD"), linkHead);
      assert.equal(fs.existsSync(path.join(root, "attempts.json")), false); git(worktree, "reset", "--hard", base);
    });
    await t.test("preapply-AE12-commit-before-start-gate", async () => {
      setSpec(good); const launched = JSON.parse(pass(await cli([...options, "--preapply"]))); pid = processes.track(launched.pid);
      const head = git(worktree, "rev-parse", "HEAD"); assert.notEqual(head, base);
      assert.equal(git(worktree, "log", "-1", "--format=%s"), "MONO-997: pre-applied .agents changes (orchestrator)");
      assert.equal(fs.readFileSync(path.join(worktree, target), "utf8"), bytes);
      assert.equal(fs.readFileSync(path.join(worktree, opaquePath), "utf8"), opaqueBytes);
      assert.match(pass(await cli([path.join(runtime, "gate.mjs"), "start", "--request", launched.gateFile])), /gate start: pass/u);
      assert.ok(fs.readFileSync(launched.dispatchFile, "utf8").includes(head)); assert.ok(fs.readFileSync(launched.dispatchFile, "utf8").includes(hash(bytes)));
      assert.ok(fs.readFileSync(path.join(root, "ledger.md"), "utf8").includes(`PREAPPLY MONO-997 ${head} per mandate ${input.mandate}`));
      assert.ok(fs.readFileSync(path.join(launched.snapshot, "issue-MONO-997.md"), "utf8").endsWith(`# Предприменение\n${good}`));
      await processes.stop(pid); pid = null; atomicJson(path.join(root, "workers.json"), {});
      // Idempotence is observed even when a later dispatch refusal prevents another worker.
      atomicJson(path.join(root, "control.json"), { state: "paused", halt: true });
      const retry = await cli([...options, "--preapply"]); assert.notEqual(retry.status, 0); assert.equal(git(worktree, "rev-parse", "HEAD"), head);
      assert.equal(fs.readFileSync(path.join(root, "ledger.md"), "utf8").split("PREAPPLY").length - 1, 1);
      fs.writeFileSync(path.join(root, "ledger.md"), "");
      atomicJson(path.join(root, "control.json"), { state: "active", halt: false });
      const recovered = JSON.parse(pass(await cli([...options, "--preapply"]))); pid = processes.track(recovered.pid);
      assert.equal(git(worktree, "rev-parse", "HEAD"), head);
      assert.ok(fs.readFileSync(path.join(root, "ledger.md"), "utf8").includes(`PREAPPLY MONO-997 ${head} per mandate ${input.mandate}`));
      await processes.stop(pid); pid = null; atomicJson(path.join(root, "workers.json"), {});
    });
    await t.test("preapply-repaired-manifest-new-commit", async () => {
      const previous = git(worktree, "rev-parse", "HEAD"), repairedBytes = bytes.replace("AE12 applied", "AE12 repaired");
      const repaired = good.replace(hash(bytes), hash(repairedBytes)).replace(bytes, repairedBytes);
      setSpec(repaired); const launched = JSON.parse(pass(await cli([...options, "--preapply"]))); pid = processes.track(launched.pid);
      const repairedHead = git(worktree, "rev-parse", "HEAD"); assert.notEqual(repairedHead, previous);
      assert.equal(fs.readFileSync(path.join(worktree, target), "utf8"), repairedBytes);
      await processes.stop(pid); pid = null; atomicJson(path.join(root, "workers.json"), {});
      const retry = JSON.parse(pass(await cli([...options, "--preapply"]))); pid = processes.track(retry.pid);
      assert.equal(git(worktree, "rev-parse", "HEAD"), repairedHead);
      await processes.stop(pid); pid = null; atomicJson(path.join(root, "workers.json"), {});
    });
    await t.test("preapply-full-materialized-snapshot-retry", async () => {
      const launched = JSON.parse(pass(await cli([...options, "--preapply", "--full-snapshot"]))); pid = processes.track(launched.pid);
      const head = git(worktree, "rev-parse", "HEAD"), materialized = fs.readFileSync(path.join(launched.snapshot, "issue-MONO-997.md"), "utf8");
      await processes.stop(pid); pid = null; atomicJson(path.join(root, "workers.json"), {});
      const retryOptions = [...options]; retryOptions[retryOptions.indexOf("--snapshot") + 1] = launched.snapshot;
      const retried = JSON.parse(pass(await cli([...retryOptions, "--preapply", "--full-snapshot"]))); pid = processes.track(retried.pid);
      assert.equal(git(worktree, "rev-parse", "HEAD"), head);
      assert.equal(fs.readFileSync(path.join(retried.snapshot, "issue-MONO-997.md"), "utf8"), materialized);
      await processes.stop(pid); pid = null; atomicJson(path.join(root, "workers.json"), {});
      const attempts = fs.readFileSync(path.join(root, "attempts.json"), "utf8");
      write(path.join(retried.snapshot, "issue-MONO-997.md"), materialized.replace("AE12 repaired", "AE12 forged"));
      retryOptions[retryOptions.indexOf("--snapshot") + 1] = retried.snapshot;
      const refused = await cli([...retryOptions, "--preapply", "--full-snapshot"]);
      assert.notEqual(refused.status, 0); assert.match(refused.stderr, /sha256|materialized/u);
      assert.equal(git(worktree, "rev-parse", "HEAD"), head); assert.equal(fs.readFileSync(path.join(root, "attempts.json"), "utf8"), attempts);
      const approvedBytes = bytes.replace("AE12 applied", "AE12 repaired"), forgedBytes = approvedBytes.replace("AE12 repaired", "AE12 forged");
      write(path.join(retried.snapshot, "issue-MONO-997.md"), materialized.replace(approvedBytes, forgedBytes).replace(hash(approvedBytes), hash(forgedBytes)));
      const divergent = await cli([...retryOptions, "--preapply", "--full-snapshot"]);
      assert.notEqual(divergent.status, 0); assert.match(divergent.stderr, /materialized.*differs/u);
      assert.equal(git(worktree, "rev-parse", "HEAD"), head); assert.equal(fs.readFileSync(path.join(root, "attempts.json"), "utf8"), attempts);
    });
    await t.test("preapply-launch-lock-covers-commit-through-registration", async () => {
      const gate = path.join(runtime, "gate.mjs"), original = fs.readFileSync(gate, "utf8"), backup = path.join(runtime, "gate-original.mjs"), probe = path.join(scratch, "competing-launch.json");
      write(backup, original);
      write(gate, `import fs from "node:fs"; import path from "node:path"; import {spawnSync,execFileSync} from "node:child_process"; import {isMain} from "./runtime.mjs"; export * from "./gate-original.mjs";
if(isMain(import.meta.url)){ const args=process.argv.slice(2), request=path.join(path.dirname(args[args.indexOf("--request")+1]),"spawn.json"); const other=spawnSync(process.execPath,[${JSON.stringify(path.join(runtime, "orchestrator/spawn.mjs"))},"--request",request],{encoding:"utf8"}); fs.writeFileSync(${JSON.stringify(probe)},JSON.stringify({status:other.status,stderr:other.stderr})); if(other.status===0)process.kill(JSON.parse(other.stdout).pid,"SIGTERM"); process.stdout.write(execFileSync(process.execPath,[${JSON.stringify(backup)},...args],{encoding:"utf8"})); }
`);
      try {
        const launched = JSON.parse(pass(await cli([...options, "--preapply"]))); pid = processes.track(launched.pid);
        const other = readJson(probe); assert.notEqual(other.status, 0); assert.match(other.stderr, /operation locked/u);
        await processes.stop(pid); pid = null; atomicJson(path.join(root, "workers.json"), {});
      } finally { write(gate, original); fs.rmSync(backup, { force: true }); }
    });
    await t.test("preapply-issue-only-direct-section", async () => {
      const ignored = ".agents/ignored.txt", ignoredBytes = "approved ignored target\n";
      const ignoredManifest = good + manifest(ignored, ignoredBytes);
      const laneBody = body + "# Предприменение\n" + ignoredManifest;
      const laneSnapshot = path.join(scratch, "issue-only-snapshot");
      write(path.join(laneSnapshot, "approval.md"), "Approved issue-only AE12.");
      write(path.join(laneSnapshot, "issue-MONO-996.md"), laneBody);
      const approvedScope = execFileSync(process.execPath, [path.join(runtime, 'resolve-issue-context.mjs'),
        '--issue', path.join(laneSnapshot, 'issue-MONO-996.md'), '--emit-fingerprint'], { encoding: 'utf8' }).trim();
      write(path.join(laneSnapshot, "issue-only.json"), { marker: "fixture", label: "issue-only", fingerprint: approvedScope, config: "fixture enabled", ownerApproval: { id: "approval-fixture", body: "approved" },
        seam: { package_kind: "issue-only", lifecycle_state_entity: "issue", behavioral_oracle: "AE12", risk_class: "standard", approval_status: "approved-fresh" } });
      atomicJson(path.join(root, "control.json"), { state: "active", halt: false });
      const laneOptions = [...options]; laneOptions[laneOptions.indexOf("--issue") + 1] = "MONO-996";
      laneOptions[laneOptions.indexOf("--snapshot") + 1] = laneSnapshot;
      const principal = readJson(laneOptions[laneOptions.indexOf("--config") + 1]).issueOnlyLane?.ownerPrincipal ?? "owner-fixture";
      laneOptions.push("--owner-comments", ownerComments(protectedComment("issue-only-comments.json"), [ownerApprovalComment(principal, undefined, undefined, approvedScope)]));
      const launched = JSON.parse(pass(await cli([...laneOptions, "--preapply"]))); pid = processes.track(launched.pid);
      assert.equal(fs.readFileSync(path.join(launched.snapshot, "issue-MONO-996.md"), "utf8"), laneBody);
      assert.equal(fs.readFileSync(path.join(repo, ".worktrees/MONO-996", target), "utf8"), bytes);
      assert.equal(git(path.join(repo, ".worktrees/MONO-996"), "show", `HEAD:${ignored}`), ignoredBytes.trimEnd());
      await processes.stop(pid); pid = null;
    });
    await t.test("preapply-requires-new-dispatch: resume carries text only", async () => {
      const { resumeWorker } = await import("./orchestrator/launch.mjs");
      await assert.rejects(resumeWorker({ root, issue: "MONO-997", resumeFile: path.join(root, "absent.md"), preapply: true }), /a risk or grant change is a new attempt/u);
    });
    const preapplyCommit = git(worktree, "log", "--format=%H", "--fixed-strings",
      "--grep=MONO-997: pre-applied .agents changes (orchestrator)").split("\n").at(-1);
    setSpec(good);
    const launchWithManifest = issue => {
      const launchOptions = [...options];
      launchOptions[launchOptions.indexOf("--issue") + 1] = issue;
      write(path.join(snapshot, `issue-${issue}.md`), body);
      ideaDispatchFixture(snapshot, issue);
      return cli([...launchOptions, "--preapply"]);
    };
    const addTask = (issue, ref) => {
      const directory = path.join(repo, ".worktrees", issue);
      git(repo, "worktree", "add", "-b", `mono/${issue.toLowerCase()}`, directory, ref);
      return directory;
    };
    const ledger = () => fs.readFileSync(path.join(root, "ledger.md"), "utf8");

    await t.test("preapply-head-only-bytes-from-another-task-require-own-commit", async () => {
      const other = "MONO-995", directory = addTask(other, base);
      git(directory, "cherry-pick", preapplyCommit);
      const head = git(directory, "rev-parse", "HEAD");
      const attempts = fs.readFileSync(path.join(root, "attempts.json"), "utf8");
      const refused = await launchWithManifest(other);
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, /preapply identical bytes have no matching orchestrator commit/u);
      assert.equal(git(directory, "rev-parse", "HEAD"), head);
      assert.equal(fs.readFileSync(path.join(root, "attempts.json"), "utf8"), attempts);
      assert.ok(!ledger().includes(`PREAPPLY ${other} `));
    });
    const next = "MONO-994", nextTree = addTask(next, base);
    write(path.join(nextTree, "next.txt"), "existing branch work\n");
    git(nextTree, "add", "next.txt"); git(nextTree, "commit", "-m", "existing branch work");
    write(config, rawConfig);
    git(repo, "merge", "--squash", preapplyCommit);
    git(repo, "commit", "-m", "Squash first task"); git(repo, "push", "origin", "main");
    const squashBase = git(repo, "rev-parse", "HEAD");
    assert.equal(runGit(repo, "merge-base", "--is-ancestor", preapplyCommit, squashBase).status, 1);

    await t.test("preapply-base-reuse-late-refusal-reverts-merge-and-ledger-entry", async () => {
      const head = git(nextTree, "rev-parse", "HEAD");
      const attempts = fs.readFileSync(path.join(root, "attempts.json"), "utf8");
      const previousLedger = ledger(), log = path.join(root, `logs/${next}-mono-deliver-a1.jsonl`);
      write(log, "existing log fixture\n");
      try {
        const refused = await launchWithManifest(next);
        assert.notEqual(refused.status, 0);
        assert.match(refused.stderr, /EEXIST/u);
        assert.equal(git(nextTree, "rev-parse", "HEAD"), head);
        assert.equal(fs.readFileSync(path.join(root, "attempts.json"), "utf8"), attempts);
        assert.ok(ledger().startsWith(previousLedger), "append-only rollback must preserve every prior ledger line");
        const basePreapply = `PREAPPLY ${next} base ${squashBase} per mandate ${input.mandate}`;
        assert.ok(ledger().includes(preapplyRollbackBody(basePreapply)));
        assert.equal(hasActivePreapplyLedger(path.join(root, "ledger.md"), basePreapply), false);
      } finally { fs.unlinkSync(log); }
    });
    await t.test("preapply-squashed-bytes-reuse-launch-base-through-merge", async () => {
      const launched = JSON.parse(pass(await launchWithManifest(next))); pid = processes.track(launched.pid);
      assert.equal(git(nextTree, "rev-parse", "HEAD^2"), squashBase);
      assert.equal(git(nextTree, "log", "--format=%s", `${squashBase}..HEAD`, "--", target), "");
      assert.ok(ledger().includes(`PREAPPLY ${next} base ${squashBase} per mandate ${input.mandate}`));
      assert.ok(fs.readFileSync(launched.dispatchFile, "utf8").includes(`База запуска: ${squashBase}`));
      assert.equal(fs.readFileSync(path.join(nextTree, target), "utf8"), bytes);
      assert.equal(fs.readFileSync(path.join(nextTree, opaquePath), "utf8"), opaqueBytes);
      await processes.stop(pid); pid = null; atomicJson(path.join(root, "workers.json"), {});
    });
    await t.test("preapply-branch-divergence-overrides-matching-base", async () => {
      const other = "MONO-993", directory = addTask(other, squashBase);
      write(path.join(directory, target), rawConfig);
      git(directory, "commit", "-am", "change approved bytes on branch");
      const launched = JSON.parse(pass(await launchWithManifest(other))); pid = processes.track(launched.pid);
      const head = git(directory, "rev-parse", "HEAD");
      assert.equal(git(directory, "log", "-1", "--format=%s"), `${other}: pre-applied .agents changes (orchestrator)`);
      assert.ok(ledger().includes(`PREAPPLY ${other} ${head} per mandate ${input.mandate}`));
      assert.ok(!ledger().includes(`PREAPPLY ${other} base `));
      assert.ok(fs.readFileSync(launched.dispatchFile, "utf8").includes(`Коммит: ${head}`));
      assert.equal(fs.readFileSync(path.join(directory, target), "utf8"), bytes);
      assert.equal(fs.readFileSync(path.join(directory, opaquePath), "utf8"), opaqueBytes);
      await processes.stop(pid); pid = null;
    });
  } finally {
    processes.track(pid); processes.registry(path.join(root, "workers.json"));
    try { await processes.cleanup(); } finally { await reapScratch(scratch, { graceMs: 0 }); catalog.unregister(); fs.rmSync(scratch, { recursive: true, force: true }); }
  }
}

// MONO-543 (U1, U2): a new attempt on an existing task branch merges the pinned base itself, or refuses and changes nothing.
test("MONO-543 AE1 AE2: launch merge of fresh main on real git with a bare remote", async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-launch-merge-"));
  guardScratch(scratch);
  const catalog = registerFixtureCatalog(scratch);
  const skills = path.join(scratch, "skills"), repo = path.join(scratch, "repo"), root = path.join(scratch, "orchestrator"), bin = path.join(scratch, "bin");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`,
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  const processes = fixtureProcesses();
  const run = (cmd, args, cwd = checkout, runEnv = env) => {
    const result = spawnSync(cmd, args, { cwd, env: runEnv, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    processes.registry(path.join(root, "workers.json"));
    return result;
  };
  const git = (cwd, ...args) => pass(run("git", args, cwd));
  const issue = "MONO-996", branch = "mono/mono-996", worktree = path.join(repo, ".worktrees", issue), attemptsFile = path.join(root, "attempts.json");
  const { validatePreflight } = await import("./gate.mjs");
  try {
    for (const dir of [repo, bin, path.join(root, "reports")]) fs.mkdirSync(dir, { recursive: true });
    copyPluginFixture(skills);
    const runtime = path.join(skills, "scripts");
    write(path.join(bin, "codex"), codexFixtureStub("ae543")); fs.chmodSync(path.join(bin, "codex"), 0o700);
    atomicJson(path.join(root, "control.json"), { state: "active", halt: false }); atomicJson(path.join(root, "workers.json"), {}); writeWatcherFixture(root, env);
    git(repo, "init", "-b", "main"); const origin = path.join(scratch, "origin.git"); git(scratch, "init", "--bare", origin); git(repo, "remote", "add", "origin", origin);
    const config = path.join(repo, ".agents/mono-workflow.config.json"), policy = readJson(path.join(checkout, ".agents/mono.config.json"));
    const mandate = JSON.parse(fixture("preapply-ae12.json")).mandate;
    Object.assign(policy, { ideaGate: { since: "2026-10-17" },
      models: { ...policy.models, roles: { ...policy.models?.roles, "worker-default": { engine: "codex" }, "worker-complex": { engine: "codex" } } } });
    Object.assign(policy.orchestration, { transport: "codex-cli", preapply: { mandate },
      dispatch: { product: "ae543", evidenceRoot: path.join(scratch, "evidence"), openDecisions: 0, lifecycle_moves: [], verification: { command: "node", args: ["scripts/verify.mjs"] } } });
    atomicJson(path.join(root, "attempts-uncounted.json"), { [issue]: Array.from({ length: 10 }, (_, index) => ({ attempt: index + 1, reason: "MONO-543 fixture attempt" })) });
    write(config, JSON.stringify(policy, null, 2) + "\n"); write(path.join(repo, ".gitignore"), ".worktrees/\ncache/\n");
    write(path.join(repo, "a.txt"), "one\ntwo\nthree\n"); write(path.join(repo, ".agents/notes.txt"), "main notes\n");
    git(repo, "add", "."); git(repo, "commit", "-m", "base"); git(repo, "push", "-q", "origin", "main");
    const base0 = git(repo, "rev-parse", "HEAD");
    // Attempt a1 worked on the branch: a task commit and a local ignored file inside an ignored directory.
    git(repo, "worktree", "add", "-b", branch, worktree, "origin/main");
    write(path.join(worktree, "a.txt"), "one\ntwo task\nthree\n"); git(worktree, "commit", "-qam", "a1 task change");
    const a1Head = git(worktree, "rev-parse", "HEAD"), ignoredBytes = Buffer.from([0, 1, 2, 255, 10]);
    fs.mkdirSync(path.join(worktree, "cache")); fs.writeFileSync(path.join(worktree, "cache/data.bin"), ignoredBytes);
    atomicJson(attemptsFile, { [issue]: 1 });
    const snapshot = path.join(scratch, "snapshot");
    write(path.join(snapshot, "approval.md"), "Approved MONO-543 fixture; project Delivery."); write(path.join(snapshot, "project-brief.md"), "Launch merge"); write(path.join(snapshot, "prd.md"), "## Кратко\nLaunch merge.\n");
    ideaDispatchFixture(snapshot, issue);
    write(path.join(snapshot, `issue-${issue}.md`), "# Launch merge\n# Что сделать\nMerge.\n# Готовность агента\nAFK\n# Покрытие PRD/Spec\nU7\n# Как проверить\n1. AE1\n# Ключевые контракты\nU1.\nРиск: standard\n");
    const hash = value => createHash("sha256").update(value).digest("hex");
    const setSpec = (manifest = "") => write(path.join(snapshot, "tech-spec.md"), `- U7. Launch merge\n${manifest ? `  - Предприменение:\n${manifest}` : ""}- U8. Uncovered\n`);
    setSpec();
    const writable = path.join(scratch, "writable.json"), temp = path.join(scratch, "worker-temp"); fs.mkdirSync(temp); write(writable, [temp]);
    const options = [path.join(runtime, "orchestrator/dispatch.mjs"), "--issue", issue, "--root", root, "--config", config, "--snapshot", snapshot, "--worker-writable-roots", writable];
    // Main moves on the server; the main checkout follows it.
    const mainAt = sha => { git(repo, "reset", "-q", "--hard", sha); git(repo, "push", "-q", "-f", "origin", "main"); return sha; };
    const mainCommit = (files, message) => { mainAt(base0); for (const [name, value] of Object.entries(files)) write(path.join(repo, name), value); git(repo, "add", "-A"); git(repo, "commit", "-qm", message); git(repo, "push", "-q", "-f", "origin", "main"); return git(repo, "rev-parse", "HEAD"); };
    const read = file => fs.existsSync(file) ? fs.readFileSync(file).toString("base64") : null;
    const state = () => ({ head: git(repo, "rev-parse", `refs/heads/${branch}`), index: fs.existsSync(worktree) ? git(worktree, "ls-files", "-s") : null,
      status: fs.existsSync(worktree) ? git(worktree, "status", "--porcelain", "--untracked-files=all", "--ignored") : null,
      remote: git(repo, "ls-remote", origin, `refs/heads/${branch}`), attempts: fs.readFileSync(attemptsFile, "utf8"), workers: fs.readFileSync(path.join(root, "workers.json"), "utf8"),
      files: Object.fromEntries(["a.txt", "b.txt", ".gitignore", ".agents/notes.txt", "cache/data.bin", "cache/new.bin", "scratch.txt"].map(name => [name, read(path.join(worktree, name))])) });
    const refused = (pattern, { flags = [], runEnv = env } = {}) => {
      const before = state(), result = run(process.execPath, [...options, ...flags], checkout, runEnv);
      if (result.status === 0) processes.track(JSON.parse(result.stdout).pid);
      assert.notEqual(result.status, 0, result.stdout); assert.match(result.stderr, pattern);
      assert.deepEqual(state(), before, "branch, index, files, new files, the server branch and the attempt counter as they were");
      return result.stderr;
    };
    const m1 = mainCommit({ "b.txt": "b from main\n", ".agents/mono.config.json": fs.readFileSync(config, "utf8") }, "main moves on");

    await t.test("AE2 author not configured: refused before any change, even when no commit would follow", () => {
      const bare = { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
      for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]) delete bare[key];
      refused(/author is not configured/u, { runEnv: bare });
      mainAt(base0); try { refused(/author is not configured/u, { runEnv: bare }); } finally { mainAt(m1); }
    });
    await t.test("AE2 dirty tree: new, staged and unstaged work stay", () => {
      write(path.join(worktree, "scratch.txt"), "local work\n"); refused(/working tree is dirty/u); fs.unlinkSync(path.join(worktree, "scratch.txt"));
      write(path.join(worktree, "a.txt"), "one\ntwo staged\nthree\n"); git(worktree, "add", "a.txt"); refused(/working tree is dirty/u);
      write(path.join(worktree, "a.txt"), "one\ntwo unstaged\nthree\n"); refused(/working tree is dirty/u);
      git(worktree, "reset", "-q", "--hard", a1Head);
    });
    // MONO-738: conflicts with main are deferred to the worker instead of refusing launch (tested in AE3 below).
    await t.test("AE2 a merge that would overwrite an ignored file, in its place or under it", () => {
      for (const name of ["cache/data.bin", "cache/data.bin/inner"]) {
        mainAt(base0); write(path.join(repo, name), "tracked by main\n"); git(repo, "add", "-f", name); git(repo, "commit", "-qm", `main tracks ${name}`); git(repo, "push", "-q", "-f", "origin", "main");
        refused(/the merge would overwrite ignored file cache\/data\.bin;/u);
        assert.equal(fs.readFileSync(path.join(worktree, "cache/data.bin")).equals(ignoredBytes), true);
      }
      mainAt(m1);
    });
    await t.test("AE2 a commit on the server that the local branch lacks", () => {
      const serverOnly = git(worktree, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "pushed from elsewhere");
      git(worktree, "push", "-q", "origin", `${serverOnly}:refs/heads/${branch}`);
      refused(/origin\/mono\/mono-996 has commits that are not in the local branch/u);
      git(worktree, "push", "-q", "origin", "--delete", branch);
      // A tip this repository has never seen: pushed from another clone.
      const clone = path.join(scratch, "clone"); git(scratch, "clone", "-q", "--branch", "main", origin, clone);
      write(path.join(clone, "remote.txt"), "remote only\n"); git(clone, "add", "remote.txt"); git(clone, "commit", "-qm", "remote only");
      git(clone, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
      try { refused(/origin\/mono\/mono-996 has commits that are not in the local branch/u); }
      finally { git(clone, "push", "-q", "origin", "--delete", branch); fs.rmSync(clone, { recursive: true, force: true }); }
    });
    await t.test("AE2 repository settings that would run a program during the merge", () => {
      git(repo, "config", "merge.task.driver", "touch merged-by-driver %A");
      try { refused(/run programs during a checkout or merge: merge\.task\.driver/u); } finally { git(repo, "config", "--unset", "merge.task.driver"); }
    });
    await t.test("AE2 server unreachable on git fetch and on git ls-remote", () => {
      git(repo, "remote", "set-url", "origin", path.join(scratch, "missing.git"));
      try { refused(/remote unreachable on git fetch origin main/u); } finally { git(repo, "remote", "set-url", "origin", origin); }
      git(repo, "config", "core.repositoryformatversion", "1"); git(repo, "config", "extensions.worktreeConfig", "true");
      git(worktree, "config", "--worktree", "remote.origin.uploadpack", path.join(scratch, "missing-upload-pack"));
      try { refused(/remote unreachable on git ls-remote/u); } finally { git(worktree, "config", "--worktree", "--unset", "remote.origin.uploadpack"); }
    });
    await t.test("AE2 gate refusal after the merge: main dropped the ignore rule, the ignored file is kept byte for byte", () => {
      mainCommit({ ".gitignore": ".worktrees/\n" }, "main drops the cache rule");
      assert.match(refused(/working tree is dirty/u), /launch merge undone: branch back at/u);
      assert.equal(fs.readFileSync(path.join(worktree, "cache/data.bin")).equals(ignoredBytes), true);
      // With pre-application too: the visible ignored file refuses it, and the merge is undone the same way.
      const approved = "approved notes\n";
      setSpec(`    - \`.agents/notes.txt\` sha256 \`${hash(approved)}\`\n\`\`\`text\n${approved}\`\`\`\n`);
      try { assert.match(refused(/dirty/u, { flags: ["--preapply"] }), /launch merge undone/u); } finally { setSpec(); }
    });
    await t.test("AE2 a new file in that directory after the merge stops the rollback", () => {
      const gate = path.join(runtime, "gate.mjs"), original = fs.readFileSync(gate, "utf8"), backup = path.join(runtime, "gate-original.mjs");
      write(backup, original);
      write(gate, `import fs from "node:fs"; import {isMain} from "./runtime.mjs"; export * from "./gate-original.mjs";
if(isMain(import.meta.url)){ fs.writeFileSync(${JSON.stringify(path.join(worktree, "cache/new.bin"))},"new\\n"); console.log("gate start: fail: fixture"); process.exit(1); }
`);
      try {
        const result = run(process.execPath, options); assert.notEqual(result.status, 0); assert.match(result.stderr, /launch merge kept: the tree changed after the merge: cache\/new\.bin/u);
        const head = git(worktree, "rev-parse", "HEAD"); assert.notEqual(head, a1Head); assert.equal(git(worktree, "rev-parse", "HEAD^1"), a1Head);
        assert.equal(fs.readFileSync(path.join(worktree, "cache/data.bin")).equals(ignoredBytes), true); assert.deepEqual(readJson(attemptsFile), { [issue]: 1 });
      } finally { write(gate, original); fs.rmSync(backup, { force: true }); fs.rmSync(path.join(worktree, "cache/new.bin"), { force: true }); git(worktree, "reset", "-q", "--hard", a1Head); }
      mainAt(m1);
    });
    await t.test("AE2 ignored files inside a directory that replaced a file keep the merge and are not deleted", () => {
      mainAt(base0); fs.rmSync(path.join(repo, ".agents/notes.txt")); write(path.join(repo, ".agents/notes.txt/inner.txt"), "now a directory\n");
      write(path.join(repo, ".gitignore"), ".worktrees/\ncache/\n*.log\n"); git(repo, "add", "-A"); git(repo, "commit", "-qm", "main turns a file into a directory"); git(repo, "push", "-q", "-f", "origin", "main");
      const gate = path.join(runtime, "gate.mjs"), original = fs.readFileSync(gate, "utf8"), backup = path.join(runtime, "gate-original.mjs"), log = path.join(worktree, ".agents/notes.txt/new.log");
      write(backup, original);
      write(gate, `import fs from "node:fs"; import {isMain} from "./runtime.mjs"; export * from "./gate-original.mjs";
if(isMain(import.meta.url)){ fs.writeFileSync(${JSON.stringify(log)},"local log\\n"); console.log("gate start: fail: fixture"); process.exit(1); }
`);
      try {
        const result = run(process.execPath, options); assert.notEqual(result.status, 0);
        assert.match(result.stderr, /launch merge rollback not done: ignored files appeared in \.agents\/notes\.txt/u);
        assert.equal(git(worktree, "rev-parse", "HEAD^1"), a1Head); assert.equal(fs.readFileSync(log, "utf8"), "local log\n"); assert.deepEqual(readJson(attemptsFile), { [issue]: 1 });
      } finally {
        write(gate, original); fs.rmSync(backup, { force: true }); fs.rmSync(path.join(worktree, ".agents/notes.txt"), { recursive: true, force: true });
        git(worktree, "reset", "-q", "--hard", a1Head); mainAt(m1);
      }
    });
    await t.test("AE2 late refusal after the merge and pre-application of an .agents file main also changed", () => {
      mainCommit({ ".agents/notes.txt": "main notes v2\n", "b.txt": "b from main\n" }, "main edits the .agents file");
      const approved = "approved notes\n", log = path.join(root, `logs/${issue}-mono-deliver-a2.jsonl`);
      setSpec(`    - \`.agents/notes.txt\` sha256 \`${hash(approved)}\`\n\`\`\`text\n${approved}\`\`\`\n`); write(log, "existing log fixture\n");
      try {
        assert.match(refused(/EEXIST/u, { flags: ["--preapply"] }), /launch merge undone/u);
        assert.equal(fs.readFileSync(path.join(worktree, ".agents/notes.txt"), "utf8"), "main notes\n");
        const ledgerPath = path.join(root, "ledger.md");
        const ledgerText = fs.readFileSync(ledgerPath, "utf8");
        const preapplyMatch = ledgerText.match(new RegExp(`^- \\S+ (PREAPPLY ${issue} [^\\n]+)$`, "mu"));
        assert.ok(preapplyMatch);
        assert.ok(ledgerText.includes(preapplyRollbackBody(preapplyMatch[1])));
        assert.equal(hasActivePreapplyLedger(ledgerPath, preapplyMatch[1]), false);
      } finally { fs.unlinkSync(log); setSpec(); }
      mainAt(m1);
    });
    await t.test("AE2 branch taken by another worktree", () => {
      git(worktree, "push", "-q", "origin", branch);
      git(repo, "worktree", "remove", "--force", worktree);
      const other = path.join(scratch, "other");
      git(repo, "worktree", "add", other, branch);
      try { refused(/branch mono\/mono-996 is checked out in another worktree/u); assert.equal(fs.existsSync(worktree), false); }
      finally { git(repo, "worktree", "remove", "--force", other); }
      // A filter in the repository settings refuses before the checkout of a new worktree could run it.
      git(repo, "config", "filter.task.smudge", "touch smudged-by-filter");
      try { refused(/run programs during a checkout or merge: filter\.task\.smudge/u); assert.equal(fs.existsSync(worktree), false); }
      finally { git(repo, "config", "--unset", "filter.task.smudge"); }
      // A separate clone at the worktree path is not this repository's worktree.
      git(scratch, "clone", "-q", "--branch", branch, origin, worktree);
      try { refused(/is not a worktree of this repository/u); } finally { fs.rmSync(worktree, { recursive: true, force: true }); }
      // A refused launch on the free branch removes the worktree it created for it.
      git(repo, "config", "merge.task.driver", "touch merged-by-driver %A");
      try { refused(/run programs during a checkout or merge: merge\.task\.driver/u); assert.equal(fs.existsSync(worktree), false); } finally { git(repo, "config", "--unset", "merge.task.driver"); }
    });
    await t.test("AE1 a2 on a lagging clean branch without a worktree: merge commit with the pinned base, nothing pushed", async () => {
      const launched = JSON.parse(pass(run(process.execPath, options))); const pid = processes.track(launched.pid);
      const head = git(worktree, "rev-parse", "HEAD");
      assert.deepEqual(git(worktree, "rev-list", "--parents", "-n", "1", head).split(" "), [head, a1Head, m1], "parents: the old head and the pinned base");
      assert.equal(git(worktree, "branch", "--show-current"), branch);
      assert.equal(git(repo, "ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0], a1Head, "the server branch is untouched");
      assert.equal(launched.attempt, 2); assert.deepEqual(readJson(attemptsFile), { [issue]: 2 });
      const pins = readJson(path.join(root, `dispatch/${issue}-a2/pins.json`)); assert.equal(pins.base, m1);
      assert.equal(Object.hasOwn(pins, "liveRun"), false);
      assert.doesNotMatch(fs.readFileSync(launched.dispatchFile, "utf8"), /закреплён `liveRun`/u);
      assert.ok(fs.readFileSync(launched.dispatchFile, "utf8").includes("- Конфиг продукта: `.agents/mono.config.json`"), "MONO-1265: the name main brings into the branch");
      assert.throws(() => validatePreflight({ producer: REVIEW_PRODUCER, review: { outcome: "clean" }, head: a1Head, base: base0 }, head, m1), /stale/u, "a1's verdicts do not admit the new head");
      assert.ok(fs.readFileSync(path.join(root, "ledger.md"), "utf8").includes(`DISPATCHED ${issue} a2:`) && fs.readFileSync(path.join(root, "ledger.md"), "utf8").includes(`merged main ${m1} as ${head}`));
      assert.match(fs.readFileSync(launched.dispatchFile, "utf8"), new RegExp(`## Влитый main[\\s\\S]*${head}`, "u"));
      assert.match(pass(run(process.execPath, [path.join(runtime, "gate.mjs"), "start", "--request", launched.gateFile])), /gate start: pass/u);
      await processes.stop(pid); atomicJson(path.join(root, "workers.json"), {});
      // The branch already holds the base: the next attempt starts without another commit.
      const next = JSON.parse(pass(run(process.execPath, [...options, "--live-run"]))); processes.track(next.pid);
      assert.equal(next.attempt, 3); assert.equal(git(worktree, "rev-parse", "HEAD"), head);
      assert.equal(readJson(next.pins.file).liveRun, true);
      assert.match(fs.readFileSync(next.dispatchFile, "utf8"), /закреплён `liveRun`/u);
      await processes.stop(next.pid); atomicJson(path.join(root, "workers.json"), {});
    });
    await t.test("AE1 first launch on an existing branch without a worktree", async () => {
      const other = "MONO-995", otherBranch = "mono/mono-995", otherSnapshot = path.join(scratch, "snapshot-995");
      fs.cpSync(snapshot, otherSnapshot, { recursive: true }); fs.renameSync(path.join(otherSnapshot, `issue-${issue}.md`), path.join(otherSnapshot, `issue-${other}.md`));
      ideaDispatchFixture(otherSnapshot, other);
      git(repo, "branch", otherBranch, git(repo, "commit-tree", `${base0}^{tree}`, "-p", base0, "-m", "earlier work on the branch"));
      const before = git(repo, "rev-parse", otherBranch), otherOptions = [...options];
      otherOptions[otherOptions.indexOf("--issue") + 1] = other; otherOptions[otherOptions.indexOf("--snapshot") + 1] = otherSnapshot;
      const launched = JSON.parse(pass(run(process.execPath, otherOptions))); processes.track(launched.pid);
      const otherTree = path.join(repo, ".worktrees", other), head = git(otherTree, "rev-parse", "HEAD");
      assert.equal(launched.attempt, 1); assert.equal(git(otherTree, "branch", "--show-current"), otherBranch);
      assert.deepEqual(git(otherTree, "rev-list", "--parents", "-n", "1", head).split(" "), [head, before, m1]);
      await processes.stop(launched.pid); atomicJson(path.join(root, "workers.json"), {});
    });
    await t.test("MONO-738 AE3: conflict with main (plus .agents updates) launches worker instead of refusing", async () => {
      const conflictIssue = "MONO-994", conflictBranch = "mono/mono-994", conflictTree = path.join(repo, ".worktrees", conflictIssue);
      const conflictSnapshot = path.join(scratch, "snapshot-994");
      fs.cpSync(snapshot, conflictSnapshot, { recursive: true });
      fs.renameSync(path.join(conflictSnapshot, `issue-${issue}.md`), path.join(conflictSnapshot, `issue-${conflictIssue}.md`));
      ideaDispatchFixture(conflictSnapshot, conflictIssue);
      git(repo, "worktree", "add", "-b", conflictBranch, conflictTree, base0);
      write(path.join(conflictTree, "a.txt"), "one\ntwo branch\nthree\n");
      git(conflictTree, "commit", "-qam", "branch edits a.txt");
      const branchHead = git(conflictTree, "rev-parse", "HEAD");
      const conflictMain = mainCommit({
        "a.txt": "one\ntwo main\nthree\n",
        ".agents/skills/updated.md": "# skill from main\n",
      }, "main conflicts on a.txt and updates .agents/skills");
      const conflictOptions = [...options];
      conflictOptions[conflictOptions.indexOf("--issue") + 1] = conflictIssue;
      conflictOptions[conflictOptions.indexOf("--snapshot") + 1] = conflictSnapshot;
      try {
        const launched = JSON.parse(pass(run(process.execPath, conflictOptions)));
        processes.track(launched.pid);
        assert.equal(launched.attempt, 1);
        assert.equal(git(conflictTree, "rev-parse", "HEAD"), branchHead, "branch stays untouched at its head for worker merge");
        const promptText = fs.readFileSync(launched.dispatchFile, "utf8");
        assert.match(promptText, /## Слияние main \(конфликт\)/u);
        assert.match(promptText, new RegExp(`${conflictMain}[\\s\\S]*a\\.txt`, "u"));
        assert.ok(fs.readFileSync(path.join(root, "ledger.md"), "utf8").includes(`main ${conflictMain} merge deferred to worker (conflict in a.txt)`));
        assert.match(pass(run(process.execPath, [path.join(runtime, "gate.mjs"), "start", "--request", launched.gateFile])), /gate start: pass/u);
        // Worker resolves the conflict and pulls in main's .agents/skills update cleanly.
        const mergeAttempt = run("git", ["merge", "--no-edit", conflictMain], conflictTree);
        assert.equal(mergeAttempt.status, 1, "git merge stops with the expected conflict in a.txt");
        write(path.join(conflictTree, "a.txt"), "one\ntwo resolved\nthree\n");
        git(conflictTree, "add", "a.txt");
        git(conflictTree, "commit", "--no-edit");
        const resolvedHead = git(conflictTree, "rev-parse", "HEAD");
        assert.deepEqual(git(conflictTree, "rev-list", "--parents", "-n", "1", resolvedHead).split(" "), [resolvedHead, branchHead, conflictMain]);
        assert.equal(fs.readFileSync(path.join(conflictTree, ".agents/skills/updated.md"), "utf8"), "# skill from main\n");
        await processes.stop(launched.pid);
        atomicJson(path.join(root, "workers.json"), {});
      } finally {
        mainAt(m1);
      }
    });
  } finally {
    processes.registry(path.join(root, "workers.json"));
    try { await processes.cleanup(); } finally { await reapScratch(scratch, { graceMs: 0 }); catalog.unregister(); fs.rmSync(scratch, { recursive: true, force: true }); }
  }
});


test("preapply-literal-pathspec: only the literal approved filename enters the commit", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "mono-preapply-literal-"));
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main"); write(path.join(repo, ".gitignore"), ".agents/*\n");
    git("add", ".gitignore"); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture");
    git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
    const name = ".agents/literal*", unicode = ".agents/байты.txt", bytes = "approved literal filename\n", extra = ".agents/literal-extra";
    write(path.join(repo, extra), "outside manifest\n");
    const manifest = { entries: [name, unicode].map(path => ({ path, bytes, sha256: createHash("sha256").update(bytes).digest("hex") })) };
    const result = applyPreapply(repo, "MONO-994", manifest);
    assert.deepEqual(git("diff-tree", "--no-commit-id", "--name-only", "-r", "-z", result.commit).split("\0").filter(Boolean), [name, unicode]);
    assert.equal(fs.readFileSync(path.join(repo, extra), "utf8"), "outside manifest\n");
    assert.equal(applyPreapply(repo, "MONO-994", manifest).created, false);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test("preapply-current-head-missing-ignored-file: reapply instead of reusing ancestor", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "mono-preapply-head-"));
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
    write(path.join(repo, ".gitignore"), ".agents/*\n"); git("add", ".gitignore"); git("commit", "-m", "fixture");
    const name = ".agents/ignored.txt", bytes = "approved bytes\n", manifest = { entries: [{ path: name, bytes, sha256: createHash("sha256").update(bytes).digest("hex") }] };
    const first = applyPreapply(repo, "MONO-993", manifest);
    git("rm", "--cached", "--", name); git("commit", "-m", "remove from current revision");
    assert.equal(fs.readFileSync(path.join(repo, name), "utf8"), bytes); assert.equal(git("status", "--porcelain"), "");
    const reapplied = applyPreapply(repo, "MONO-993", manifest); assert.equal(reapplied.created, true); assert.notEqual(reapplied.commit, first.commit);
    assert.equal(git("show", `HEAD:${name}`), bytes.trimEnd());
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test("preapply-covered-unit-selection: unrelated approved units are not dispatch candidates", () => {
  const bytes = "fixture\n", hash = createHash("sha256").update(bytes).digest("hex");
  const manifest = `  - Предприменение:\n    - \`.agents/fixture\` sha256 \`${hash}\`\n\`\`\`text\n${bytes}\`\`\`\n`;
  const issue = "# Покрытие PRD/Spec\nU7\n", prd = "## Кратко\nFixture\n";
  assert.equal(preapplyManifest(issue, prd, `- U7. Current\n- U8. Other\n${manifest}`, false), null);
  const selected = preapplyManifest(issue, prd, `- U7. Current\n${manifest}- U8. Other\n${manifest}`, false);
  assert.deepEqual(selected.entries.map(entry => entry.path), [".agents/fixture"]);
});


test("preapply-linear-serialized: bytes survive materialization and U12 extraction", () => {
  const spec = fixture("preapply-linear-serialized.md");
  const issue = "# Покрытие PRD/Spec\nU7\n", prd = "## Кратко\nFixture\n";
  const bytes = '{\n  "fixture": "neutral",\n  "enabled": true\n}\n';
  const expected = [{ path: ".agents/fixture.json", sha256: createHash("sha256").update(bytes).digest("hex"), bytes }];
  const parsed = preapplyManifest(issue, prd, spec, false);
  assert.deepEqual(parsed.entries, expected);
  assert.equal(parsed.materialized, "# Предприменение\n" + spec.slice(spec.indexOf("  * Предприменение:\n") + "  * Предприменение:\n".length));
  assert.deepEqual(preapplyManifest(parsed.materialized, null, null, true).entries, expected);
  const repeated = preapplyManifest(issue + parsed.materialized, prd, spec, false);
  assert.equal(repeated.alreadyMaterialized, true);
  assert.equal(repeated.materialized, parsed.materialized);
  const extracted = extractSnapshot(issue, prd, spec);
  assert.equal(extracted.spec, spec);
  assert.deepEqual(preapplyManifest(issue, prd, extracted.spec, false).entries, expected);
});

test("preapply-ordinary-sibling-boundary: notes after the manifest remain outside it", () => {
  const spec = fixture("preapply-linear-serialized.md");
  const issue = "# Покрытие PRD/Spec\nU7\n", prd = "## Кратко\nFixture\n";
  const expected = preapplyManifest(issue, prd, spec, false);
  for (const marker of ["-", "*"]) {
    const parsed = preapplyManifest(issue, prd, spec + `  ${marker} Verification notes\n`, false);
    assert.deepEqual(parsed, expected);
  }
});

test("preapply-whitespace-blank-lines: surrounding whitespace and raw content survive", () => {
  const spec = fixture("preapply-linear-serialized.md").replaceAll("\n\n", "\n \t \n");
  const issue = "# Покрытие PRD/Spec\nU7\n", prd = "## Кратко\nFixture\n";
  const bytes = '{\n  "fixture": "neutral",\n  "enabled": true\n}\n';
  const parsed = preapplyManifest(issue, prd, spec, false);
  assert.deepEqual(parsed.entries, [{ path: ".agents/fixture.json", sha256: createHash("sha256").update(bytes).digest("hex"), bytes }]);
  assert.ok(parsed.materialized.includes("\n \t \n"));
  assert.deepEqual(preapplyManifest(parsed.materialized, null, null, true).entries, parsed.entries);
  assert.equal(preapplyManifest(issue + parsed.materialized, prd, spec, false).alreadyMaterialized, true);
  assert.equal(extractSnapshot(issue, prd, spec).spec, spec);
});

test('collection admission: registered attempts require pins for reads and collection', async () => {
  await collectorAttentionFixture(async f => {
    const request = f.request(1); delete request.pins;
    for (const collect of [false, true]) assert.throws(() => checkCollectionRequest({ ...request, collect }), /mismatch: pins;/);
    const { refusal } = await admitCollection(f.options.root, { issue: f.options.issue, attempt: 1, request });
    assert.match(refusal, /mismatch: pins/);
  });
});

test('collection admission: unregistered and unbound direct collection cannot skip admission',async()=>{
  await collectorAttentionFixture(async f=>{
    const request=f.request(1),registry=readJson(f.registry); delete request.pins;
    delete registry['MONO-999'].pins;atomicJson(f.registry,registry);
    assert.equal(checkCollectionRequest(request),null);
    assert.throws(()=>checkCollectionRequest({...request,collect:true}),/admission/);
    fs.unlinkSync(f.registry);
    assert.equal(checkCollectionRequest(request),null);
    assert.throws(()=>checkCollectionRequest({...request,collect:true}),/admission/);
  });
});

test('collection admission: direct collect:true needs the collector admission bound to this request; repeated execution cannot reuse it',async()=>{
  await collectorAttentionFixture(async f=>{
    const request=f.request(1);
    assert.doesNotThrow(()=>checkCollectionRequest(request));
    assert.throws(()=>checkCollectionRequest({...request,collect:true}),/admission/);
    await admitCollection(f.options.root,{issue:f.options.issue,attempt:1,request});
    assert.doesNotThrow(()=>checkCollectionRequest({...request,collect:true}));
    assert.throws(()=>checkCollectionRequest({...request,workerVerification:{head:request.head,exitCode:1},collect:true}),/mismatch: admission/,
      'a replaced request under the admitted collectionId is refused, also for collect:false reads');
    assert.throws(()=>checkCollectionRequest({...request,head:'e'.repeat(40),collect:true}),/collectionId/);
    await f.signedHistory(request);
    assert.throws(()=>checkCollectionRequest({...request,collect:true}),/already executed/);
    assert.doesNotThrow(()=>checkCollectionRequest(request));
  });
});

async function collectionRetryFixture(mode, run) {
  await collectorAttentionFixture(async f => {
    const request = f.request(1), round = { issue: f.options.issue, attempt: 1, request };
    const template = await f.signedHistory(request), envelope = readJson(template.receipt);
    fs.unlinkSync(template.receipt);
    const stateFile = path.join(f.scratch, 'retry-state.json');
    const script = path.join(request.skillsRoot, 'scripts/gate.mjs');
    const startFile = path.join(f.options.root, 'consumed/MONO-999-a1/collections', request.collectionId + '.json');
    const runtime = new URL('./runtime.mjs', import.meta.url).href;
    atomicJson(stateFile, { collections: 0, reconciles: 0 });
    f.entry.collectionRetries = 1;
    atomicJson(f.registry, { [f.options.issue]: f.entry });
    write(script, `import fs from 'node:fs';import path from 'node:path';import {spawn} from 'node:child_process';
import {atomicJson,readJson,withLock} from ${JSON.stringify(runtime)};
const q=readJson(process.argv.at(-1)),stateFile=${JSON.stringify(stateFile)},mode=${JSON.stringify(mode)};
const state=readJson(stateFile);state[q.collect?'collections':'reconciles']++;atomicJson(stateFile,state);
if(!q.collect)console.log('gate preflight: '+(mode==='signed-failure'?'fail: provider unavailable':mode==='task-change'?'fail: the task changed after this review round':'pass: reconciled'));
else await withLock(path.join(q.evidenceRoot,q.head+'.collect.lock'),async()=>{
 if(mode==='crash-always'||(mode==='crash-once'&&state.collections===1))process.exit(78);
 if(mode==='hang'){setInterval(()=>{},1000);await new Promise(()=>{});}
 if(mode==='orphan'||mode==='orphan-pipe'){
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:mode==='orphan-pipe'?['ignore','inherit','inherit']:'ignore'});
  child.unref();atomicJson(stateFile,{...state,descendant:child.pid,group:process.pid});
 }
 const envelope=${JSON.stringify(envelope)};
 atomicJson(${JSON.stringify(template.receipt)},envelope);
 if(mode==='task-change')atomicJson(path.join(path.dirname(q.pins.file),'task-changes.json'),[{number:1,url:'https://linear.app/example/issue/MONO-999/x#comment-tc',text:'Изменение задачи: scope narrowed',recordedAt:new Date().toISOString()}]);
 if(mode==='crash-after-receipt')process.exit(78);
 console.log('gate preflight: '+(mode==='signed-failure'?'fail: provider unavailable':'pass: collected'));
});
`);
    // Model host process telemetry inside the worker sandbox. Group signals and
    // fixture processes are real; only the denied ps query is replaced.
    const ps = path.join(f.scratch, 'bin/ps');
    write(ps, `#!${process.execPath}
const fs=require('node:fs'),{execFileSync}=require('node:child_process'),state=JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}));
if(!process.argv.includes('-axo')){console.log('fixture-start');process.exit();}
const live=pid=>{try{
 if(state.probeError)throw Object.assign(new Error('fixture telemetry '+state.probeError),{code:state.probeError});
 process.kill(pid,0);return true;
}catch(error){if(error.code==='ESRCH')return false;throw error}};
const file=${JSON.stringify(startFile)},gate=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)).gate:null;
for(const row of [gate, state.descendant?{pid:state.descendant,processGroup:state.group}:null].filter(Boolean))
 if(live(row.pid))console.log(row.pid+' 1 '+row.processGroup+' S '+process.getuid()+' fixture-start');
if(process.argv.at(-1)==='pid=,ppid=,pgid=,stat=,uid=,lstart='){
 const group=Number(execFileSync('python3',['-I','-S','-c','import os;print(os.getpgrp())'],{encoding:'utf8'}).trim());
 console.log(process.pid+' '+process.ppid+' '+group+' S '+process.getuid()+' fixture-start');
}
`);
    const admit = async () => (await admitCollection(f.options.root, round)).admission;
    const started = async launches => { const admission = await admit();
      atomicJson(startFile, { collectionId: admission.collectionId, requestDigest: admission.requestDigest, launches, startedAt: new Date().toISOString() }); };
    const publish = () => atomicJson(f.roundFile, round);
    const result = () => readLedger(f.options.root, f.options.issue, 1)[0]?.result ?? null;
    await run({ ...f, request, round, publish, stateFile, startFile, started, admit, result, template });
  });
}

test('retry-normal-completion: one collection uses its verified receipt without a redundant collect:false spawn', async () => {
  await collectionRetryFixture('complete', async f => {
    f.publish(); await f.poll();
    assert.deepEqual(readJson(f.stateFile), { collections: 1, reconciles: 0 });
    assert.equal(f.result().status, 'done'); assert.equal(f.result().receipt, f.template.receipt);
    assert.match(f.result().gate, /pass: collected/);
    assert.doesNotMatch(fs.readFileSync(path.join(f.options.root, 'reports/MONO-999-collector-a1.log'), 'utf8'), /retry refused|attention:/);
  });
});

test('retry-crash-after-receipt: a receipt left by a crashed gate still reconciles via collect:false', async () => {
  await collectionRetryFixture('crash-after-receipt', async f => {
    f.publish(); await f.poll();
    assert.deepEqual(readJson(f.stateFile), { collections: 1, reconciles: 1 });
    assert.equal(f.result().status, 'done'); assert.equal(f.result().receipt, f.template.receipt);
    assert.match(f.result().gate, /pass: reconciled/);
  });
});

test('retry-task-change-during-collection: a task change during collection still runs collect:false confirmation', async () => {
  await collectionRetryFixture('task-change', async f => {
    f.publish(); await f.poll();
    assert.deepEqual(readJson(f.stateFile), { collections: 1, reconciles: 1 });
    assert.equal(f.result().status, 'done'); assert.equal(f.result().receipt, f.template.receipt);
    assert.match(f.result().gate, /fail: the task changed after this review round/);
  });
});

test('retry-crash-before-receipt: retry uses the same admission and collectionId; late history wins', async () => {
  await collectionRetryFixture('crash-once', async f => {
    f.publish(); await f.poll();
    assert.equal(readJson(f.stateFile).collections, 2); assert.equal(readJson(f.startFile).launches, 2);
    assert.equal(f.result().receipt, f.template.receipt);
    const ledger = readLedger(f.options.root, f.options.issue, 1); await f.poll();
    assert.deepEqual(readLedger(f.options.root, f.options.issue, 1), ledger);
    assert.equal(readJson(f.stateFile).collections, 2);
  });
});
test('retry-provider-failure: a failure receipt is reconciled without another collection', async () => {
  await collectionRetryFixture('signed-failure', async f => {
    f.publish(); await f.poll();
    assert.equal(readJson(f.stateFile).collections, 1);
    assert.equal(f.result().status, 'done'); assert.match(f.result().gate, /fail: provider unavailable/);
    const bytes = fs.readFileSync(f.template.receipt); await f.poll();
    assert.deepEqual(fs.readFileSync(f.template.receipt), bytes);
  });
});
test('retry-budget-after-restart: persisted launches cannot refill; a late receipt is never collected again', async () => {
  await collectionRetryFixture('crash-always', async f => {
    f.publish(); await f.started(2);
    const module = new URL('./orchestrator/collector.mjs', import.meta.url).href;
    pass(spawnSync(process.execPath, ['--input-type=module', '-e', `const {collectOnce}=await import(${JSON.stringify(module)});await collectOnce(${JSON.stringify(f.options)});`], { encoding: 'utf8' }));
    assert.equal(readJson(f.stateFile).collections, 0);
    assert.equal(f.result().status, 'failed'); assert.match(f.result().reason, /retries exhausted/);
    assert.equal(readJson(f.startFile).launches, 2);
    await f.signedHistory(f.request); await f.poll();
    assert.equal(readJson(f.stateFile).collections, 0, 'late first receipt is never executed again');
  });
});
test('retry-live-descendant: a live prior group keeps the round in flight and blocks every retry', async () => {
  await collectionRetryFixture('crash-once', async f => {
    f.publish(); await f.started(1);
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    const closed = new Promise(resolve => child.once('close', resolve));
    try {
      atomicJson(f.startFile, { ...readJson(f.startFile), gate: { pid: child.pid, procStart: 'fixture-start', processGroup: child.pid } });
      await f.poll(); assert.equal(readJson(f.stateFile).collections, 0);
      assert.equal(f.result(), null, 'a live gate may still write its receipt');
      assert.match(f.lines().at(-1), /descendants live/);
      const { openHostRun } = await import("./review-rounds.mjs");
      const root = f.options.root, foreignPins = path.join(root, "dispatch/MONO-998-a1/pins.json");
      atomicJson(foreignPins, { evidenceRoot: f.evidenceRoot, hostVerification: true });
      assert.throws(() => openHostRun(f.evidenceRoot, f.request.collectionId, foreignPins), { code: "EHOSTRUN" });
      const hold = readJson(path.join(root, "consumed/MONO-999-a1/collection-running.json"));
      assert.deepEqual([hold.owner, hold.gate.pid], [null, child.pid]);
    } finally { child.kill('SIGTERM'); await closed; }
  });
});
test('MONO-659: live prior gate group blocks reconciliation even after history receipt arrives, then recovers past ceiling', async () => {
  await collectionRetryFixture('crash-once', async f => {
    f.publish(); await f.started(1);
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', detached: true });
    const closed = new Promise(resolve => child.once('close', resolve));
    try {
      atomicJson(f.startFile, { ...readJson(f.startFile), gate: { pid: child.pid, procStart: 'fixture-start', processGroup: child.pid } });
      await f.poll();
      assert.equal(f.result(), null);
      // Receipt appears in history while the old gate group is still alive.
      await f.signedHistory(f.request);
      await f.poll();
      assert.equal(f.result(), null, 'collector must not reconcile while the prior gate group is still alive');
      const hold = readJson(path.join(f.options.root, 'consumed/MONO-999-a1/collection-running.json'));
      assert.deepEqual([hold.owner, hold.gate.pid], [null, child.pid]);
      // Once past gateStuckMs, collector reclaims its own reservation (no self-deadlock), stops the stuck group, and reconciles.
      atomicJson(f.startFile, { ...readJson(f.startFile), startedAt: '1970-01-01T00:00:00.000Z' });
      await f.poll();
      assert.equal(f.result()?.status, 'done', JSON.stringify(f.result()));
      assert.equal(fs.existsSync(path.join(f.options.root, 'consumed/MONO-999-a1/collection-running.json')), false);
    } finally { try { process.kill(-child.pid, 'SIGKILL'); } catch {} await closed; }
  });
});
for (const probeError of ['EPERM', 'unavailable']) test(`retry-unverified-group: ${probeError} telemetry refuses a relaunch`, async () => {
  await collectionRetryFixture('crash-once', async f => {
    f.publish(); await f.started(1);
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', detached: true });
    const closed = new Promise(resolve => child.once('close', resolve));
    try {
      atomicJson(f.startFile, { ...readJson(f.startFile), gate: { pid: child.pid, procStart: 'fixture-start', processGroup: child.pid } });
      atomicJson(f.stateFile, { ...readJson(f.stateFile), probeError });
      await f.poll();
      assert.equal(readJson(f.stateFile).collections, 0);
      assert.equal(readJson(f.startFile).launches, 1);
      assert.equal(f.result(), null, 'unknown telemetry keeps the round in flight, never failed');
      assert.match(f.lines().at(-1), /previous gate telemetry unavailable; retry refused/);
    } finally { child.kill('SIGKILL'); await closed; }
  });
});
test('retry-stuck-gate: a gate stuck past the safety ceiling is stopped and the round fails', async () => {
  await collectionRetryFixture('hang', async f => {
    f.entry.collectionRetries = 0; atomicJson(f.registry, { [f.options.issue]: f.entry });
    const { collectOnce } = await import('./orchestrator/collector.mjs');
    f.publish(); await collectOnce({ ...f.options, gateStuckMs: 800 });
    assert.equal(f.result().status, 'failed'); assert.match(f.result().reason, /retries exhausted/);
    assert.match(fs.readFileSync(path.join(f.options.root, 'reports/MONO-999-collector-a1.log'), 'utf8'), /gate stuck past the safety ceiling|gate terminated without an answer/);
    const gate = readJson(f.startFile).gate; assert.throws(() => process.kill(-gate.processGroup, 0), { code: 'ESRCH' });
  });
});
// macOS answers a group signal with EPERM once every member is an unreaped zombie: the collector probes
// again instead of refusing, and fails the round once the group is gone (a live group stays refused above).
// The short ceiling lets the collector signal before the gate's own one-second ceiling check.
test('retry-stuck-gate-eperm: an EPERM group signal after the group ended fails the round', async () => {
  await collectionRetryFixture('hang', async f => {
    f.entry.collectionRetries = 0; atomicJson(f.registry, { [f.options.issue]: f.entry });
    const { collectOnce } = await import('./orchestrator/collector.mjs'), kill = process.kill;
    let injected = 0;
    process.kill = (pid, signal) => {
      if (pid >= 0 || signal === 0 || signal === undefined) return kill.call(process, pid, signal);
      kill.call(process, pid, 'SIGKILL'); injected++;
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    };
    try { f.publish(); await collectOnce({ ...f.options, gateStuckMs: 300 }); }
    finally { process.kill = kill; }
    assert.ok(injected > 0, 'the collector signalled the stuck group and got EPERM');
    assert.match(fs.readFileSync(path.join(f.options.root, 'reports/MONO-999-collector-a1.log'), 'utf8'), /gate stuck past the safety ceiling/);
    assert.equal(f.result()?.status, 'failed'); assert.match(f.result().reason, /retries exhausted/);
    const gate = readJson(f.startFile).gate; assert.throws(() => process.kill(-gate.processGroup, 0), { code: 'ESRCH' });
  });
});
test('retry-stuck-gate-collector-death: the gate holds the wall-clock ceiling itself after its collector dies', async () => {
  await collectionRetryFixture('hang', async f => {
    f.entry.collectionRetries = 0; atomicJson(f.registry, { [f.options.issue]: f.entry }); f.publish();
    const module = new URL('./orchestrator/collector.mjs', import.meta.url).href;
    const parent = spawn(process.execPath, ['--input-type=module', '-e', `const {collectOnce}=await import(${JSON.stringify(module)});await collectOnce(${JSON.stringify({ ...f.options, gateStuckMs: 2500 })});`], { stdio: 'ignore', detached: true });
    const closed = new Promise(resolve => parent.once('close', resolve));
    const live = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
    let gate;
    try {
      for (let i = 0; i < 160 && !gate; i++) { await new Promise(r => setTimeout(r, 50)); try { gate = readJson(f.startFile).gate; } catch {} }
      assert.ok(gate, 'the gate registers before the collector dies');
      parent.kill('SIGKILL'); await closed;
      assert.equal(live(-gate.processGroup), true, 'the stuck gate outlives its collector until the ceiling');
      for (let i = 0; i < 120 && live(-gate.processGroup); i++) await new Promise(r => setTimeout(r, 50));
      assert.equal(live(-gate.processGroup), false, 'the gate group ends at its own ceiling');
    } finally { parent.kill('SIGKILL'); if (gate && live(-gate.processGroup)) process.kill(-gate.processGroup, 'SIGKILL'); }
  });
});
for (const mode of ['orphan', 'orphan-pipe']) test(`retry-${mode}-group: a descendant left by a finished gate is stopped before reconciliation, even holding its pipes`, async () => {
  await collectionRetryFixture(mode, async f => {
    f.publish(); await f.poll();
    const { descendant } = readJson(f.stateFile);
    assert.ok(descendant); assert.throws(() => process.kill(descendant, 0), { code: 'ESRCH' });
    assert.equal(f.result().status, 'done');
  });
});

test('ship-bot-policy: launch pins decide the bots; an amended attempt is refused', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ship-policy-'));
  const root = path.join(scratch, 'root'), issue = 'MONO-162', head = 'a'.repeat(40);
  const file = path.join(root, 'dispatch', `${issue}-a1`, 'pins.json');
  const pins = { root, worktree: scratch, workerWritableRoots: [scratch], shipBotChecks: ['Custom Review'] };
  const entry = { issue, worktree: scratch, attempt: 1, stage: 'mono-deliver', packVersion: 'test', surfaceRevision: 4, pins: { file } };
  try {
    atomicJson(file, pins); entry.pins.digest = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    atomicJson(path.join(root, 'workers.json'), { [issue]: entry });
    const request = { ...pins, pins: collectionPinsBinding(entry), head, collect: false, workerVerification: { head: head, exitCode: 0 }, collectionId: `preflight-collect:${head}:1` };
    assert.deepEqual(pinnedShipPolicy(request), { botChecks: ['Custom Review'], botUnavailable: null });
    atomicJson(path.join(root, 'workers.json'), { [issue]: { ...entry, pinsVersion: 1 } });
    assert.throws(() => pinnedShipPolicy(request), /pins versions no longer exist/);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});


test('ship-bot-policy: immutable attempt pins accept an empty bot list', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-no-bots-'));
  const root = path.join(scratch, 'root'), issue = 'MONO-162', head = 'a'.repeat(40);
  const file = path.join(root, 'dispatch', `${issue}-a1`, 'pins.json');
  const pins = { root, worktree: scratch, workerWritableRoots: [scratch], shipBotChecks: [] };
  try {
    atomicJson(file, pins);
    const binding = { file, digest: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
    atomicJson(path.join(root, 'workers.json'), { [issue]: { issue, worktree: scratch, attempt: 1, stage: 'mono-deliver', packVersion: 'test', surfaceRevision: 5, pins: binding } });
    assert.deepEqual(pinnedShipPolicy({ ...pins, pins: binding, head, collect: false, collectionId: `preflight-collect:${head}:1` }), { botChecks: [], botUnavailable: null });
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('Greptile none in immutable Ship pins preserves the mode and refuses worker mention', t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ship-greptile-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, 'root'), issue = 'MONO-162', head = 'a'.repeat(40);
  const file = path.join(root, 'dispatch', `${issue}-a1`, 'pins.json');
  const pins = { root, worktree: scratch, workerWritableRoots: [scratch], shipBotChecks: ['Greptile Review'], shipBotMode: 'none' };
  atomicJson(file, pins);
  const binding = { file, digest: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
  atomicJson(path.join(root, 'workers.json'), { [issue]: { issue, worktree: scratch, attempt: 1, stage: 'mono-deliver', packVersion: 'test', surfaceRevision: 5, pins: binding } });
  const request = { ...pins, pins: binding, head, collect: false, collectionId: `preflight-collect:${head}:1` };
  assert.deepEqual(pinnedShipPolicy(request), { botChecks: ['Greptile Review'], botUnavailable: null, shipBotMode: 'none' });
  const requestFile = path.join(scratch, 'preflight.json');
  write(requestFile, request);
  fs.writeFileSync(path.join(scratch, 'gh'), '#!/bin/sh\nexit 97\n', { mode: 0o755 });
  const cli = spawnSync(process.execPath, [path.join(checkout, 'scripts/ship-pr.mjs'), 'mention', '--repo', 'test/product',
    '--pr', '1', '--preflight', requestFile], { encoding: 'utf8', env: { ...process.env, PATH: `${scratch}${path.delimiter}${process.env.PATH}` } });
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /orchestrated attempt/);
});

// MONO-567: the issue-only start reads the owner decision line («Решение владельца: …») beside the older owner words
// line; every other admission condition stays (author, Owner principal, fingerprint, marker, «Старт: сейчас»).
test("issue-only start reads the owner decision line beside the owner words line", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-decision-line-"));
  try {
    const fingerprint = "a".repeat(64), early = "2026-12-02T10:00:00.000Z", later = "2026-12-02T11:00:00.000Z";
    const config = path.join(scratch, "config.json");
    write(config, { schemaVersion: 1, issueOnlyLane: { ownerPrincipal: "owner-fixture" } });
    const lane = { fingerprint, ownerApproval: { id: "approval-fixture" } };
    const comment = (body, { id = "approval-fixture", at = early, author = "owner-fixture" } = {}) => ({ id, createdAt: at, author: { id: author }, body });
    const approval = (decision, { tail = "Owner principal: owner-fixture", start = "сейчас" } = {}) =>
      `Задача без проекта утверждена.\nОтпечаток: ${fingerprint}\n${decision}\nСтарт: ${start}${tail ? `\n${tail}` : ""}`;
    let files = 0;
    const check = comments => verifyIssueOnlyOwner(lane, ownerComments(protectedComment(`comments-${files++}.json`), comments), config);
    const decided = approval("Решение владельца: согласен запустить сейчас.");
    const allowed = [
      ["decision line", [comment(decided)]],
      ["old single-line words", [comment(approval("Владелец: ответил «да»"))]],
      ["old multi-line words", [comment(approval("Владелец: ответил «Да.\nЗапускай.»"))]],
      ["old approval without Owner principal from the configured author", [comment(approval("Владелец: ответил «да»", { tail: "" }))]],
      ["decision line without Owner principal from the configured author", [comment(approval("Решение владельца: согласен запустить сейчас.", { tail: "" }))]],
      ["later note paraphrasing without the prefix", [comment(decided),
        comment("Владелец согласен подождать до следующей недели.", { id: "note-fixture", at: later })]],
      ["later note with the prefix mid-line", [comment(decided),
        comment("Заметка: Решение владельца: отложить.", { id: "note-fixture", at: later })]],
      ["later decision line in a fence or a quote", [comment(decided),
        comment("```text\nРешение владельца: отложить.\n```\n> Решение владельца: отложить.", { id: "note-fixture", at: later })]],
      ["later decision line in an HTML comment", [comment(decided),
        comment("Заметка.\n<!--\nРешение владельца: отложить.\n-->", { id: "note-fixture", at: later })]],
      ["later empty decision prefix", [comment(decided), comment("Решение владельца:", { id: "note-fixture", at: later })]],
      ["decision line after a quoted comment opener", [comment(`Задача без проекта утверждена.\nОтпечаток: ${fingerprint}\nOwner principal: owner-fixture\n> <!--\n\nРешение владельца: согласен запустить сейчас.\nСтарт: сейчас`)]],
      ["later decision prefix split by an inline comment", [comment(decided),
        comment("Решение владельца<!-- x -->: отложить.", { id: "note-fixture", at: later })]],
    ];
    for (const [label, comments] of allowed) assert.deepEqual(check(comments), { owner: "owner-fixture", approval: "approval-fixture" }, label);
    const refused = [
      ["later refusal by decision line", [comment(decided),
        comment("Решение владельца: отложить старт до следующей недели.\nOwner principal: owner-fixture", { id: "refusal-fixture", at: later })],
        /latest decision \(comment refusal-fixture\) is not one «Старт: сейчас»/u],
      ["later refusal by decision line without Owner principal", [comment(decided),
        comment("Решение владельца: не запускать.", { id: "refusal-fixture", at: later })],
        /latest decision \(comment refusal-fixture\) is not one «Старт: сейчас»/u],
      ["later deferral by decision line", [comment(decided),
        comment(approval("Решение владельца: запустить позже.", { start: "потом" }), { id: "refusal-fixture", at: later })],
        /latest decision \(comment refusal-fixture\) is not one «Старт: сейчас»/u],
      ["foreign author with its own owner line", [comment(decided.replace("owner-fixture", "stranger-fixture"), { author: "stranger-fixture" })],
        /recorded owner stranger-fixture is not issueOnlyLane\.ownerPrincipal owner-fixture/u],
      ["foreign author naming the owner", [comment(decided, { author: "stranger-fixture" })], /author stranger-fixture is not the recorded owner owner-fixture/u],
      ["by=orchestrator", [comment(`${decided}\n\`\`\`text\nmono-issue: approve by=orchestrator\n\`\`\``)], /the orchestrator does not approve/u],
      ["decision line only in a fence", [comment(approval("```text\nРешение владельца: согласен запустить сейчас.\n```"))], /no owner decision line/u],
      ["decision line only in a quote", [comment(approval("> Решение владельца: согласен запустить сейчас."))], /no owner decision line/u],
      ["space before the colon", [comment(approval("Решение владельца : согласен запустить сейчас."))], /no owner decision line/u],
      ["HTML comment before the colon", [comment(approval("Решение владельца<!-- x -->: согласен запустить сейчас."))], /no owner decision line/u],
      // A fence opener inside an HTML comment does not hide the visible refusal after the comment.
      ["later refusal after a fence opener in an HTML comment", [comment(decided),
        comment("<!--\n```\n-->\nРешение владельца: не запускать.\nOwner principal: owner-fixture", { id: "refusal-fixture", at: later })],
        /latest decision \(comment refusal-fixture\) is not one «Старт: сейчас»/u],
      ...[
        ["after a comment opener in a quote", "> <!--\n\nРешение владельца: не запускать."],
        ["after an unclosed comment", "<!--\nРешение владельца: не запускать."],
        ["after a comment on the same line", "<!-- x --> Решение владельца: не запускать."],
        ["between comments on the same line", "<!-- hidden --> Решение владельца: не запускать. <!-- note -->"],
        ["after a tilde fence with a false closer", "~~~\n~~~example\n~~~\nРешение владельца: не запускать."],
      ].map(([label, body]) => [`later refusal ${label}`, [comment(decided), comment(body, { id: "refusal-fixture", at: later })],
        /latest decision \(comment refusal-fixture\) is not one «Старт: сейчас»/u]),
      ["start line split by an inline comment", [comment(approval("Решение владельца: согласен запустить.", { start: "с<!-- x -->ейчас" }))],
        /latest decision \(comment approval-fixture\) is not one «Старт: сейчас»/u],
    ];
    for (const [label, comments, reason] of refused) assert.throws(() => check(comments), reason, label);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test("issue-only start rejects a fingerprint only inside a code fence or quote and accepts a plain line", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-fingerprint-line-"));
  try {
    const fingerprint = "b".repeat(64), at = "2026-12-21T10:00:00.000Z";
    const config = path.join(scratch, "config.json");
    write(config, { schemaVersion: 1, issueOnlyLane: { ownerPrincipal: "owner-fixture" } });
    const lane = { fingerprint, ownerApproval: { id: "approval-fixture" } };
    const base = "Задача без проекта утверждена.\nРешение владельца: согласен запустить сейчас.\nСтарт: сейчас\nOwner principal: owner-fixture";
    let files = 0;
    const check = body => verifyIssueOnlyOwner(lane, ownerComments(protectedComment(`fingerprint-line-${files++}.json`), [
      { id: "approval-fixture", createdAt: at, author: { id: "owner-fixture" }, body },
    ]), config);
    const refused = new RegExp(`latest decision \\(comment approval-fixture\\) is not one «Старт: сейчас» for fingerprint ${fingerprint}`, "u");
    for (const [label, body] of [
      ["fingerprint only in a text fence", `${base}\n\n\`\`\`text\nОтпечаток: ${fingerprint}\n\`\`\``],
      ["fingerprint only in a text fence inside a collapsible section", `${base}\n\n>>> **Для агента**\n\n\`\`\`text\nОтпечаток: ${fingerprint}\n\`\`\`\n\n>>>`],
      ["fingerprint only in a blockquote", `Задача без проекта утверждена.\n> Отпечаток: ${fingerprint}\nРешение владельца: согласен запустить сейчас.\nСтарт: сейчас\nOwner principal: owner-fixture`],
    ]) {
      assert.throws(() => check(body), refused, label);
    }
    for (const [label, body] of [
      ["fingerprint on a plain line", `Задача без проекта утверждена.\nОтпечаток: ${fingerprint}\nРешение владельца: согласен запустить сейчас.\nСтарт: сейчас\nOwner principal: owner-fixture`],
      ["fingerprint on a plain line inside a collapsible section", `${base}\n\n>>> **Для агента**\n\nОтпечаток: ${fingerprint}\n\n>>>`],
    ]) {
      assert.deepEqual(check(body), { owner: "owner-fixture", approval: "approval-fixture" }, label);
    }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test("MONO-1432: one-line issue-only consent requires a later approving marker and enforces author, hold, stop, body drift and plain-line rules", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-one-line-consent-"));
  try {
    const fp = "c".repeat(64), fp2 = "d".repeat(64);
    const t0 = "2026-12-22T09:00:00.000Z", t1 = "2026-12-22T10:00:00.000Z", t2 = "2026-12-22T11:00:00.000Z", t3 = "2026-12-22T12:00:00.000Z";
    const pinnedConfig = path.join(scratch, "pinned.json"), openConfig = path.join(scratch, "open.json");
    write(pinnedConfig, { schemaVersion: 1, issueOnlyLane: { ownerPrincipal: "owner-fixture" } });
    write(openConfig, { schemaVersion: 1 });
    const markerBody = (approval = fp) => `Пакет переведён в issue-only.\n\nmono-issue-only marker\nMarker version: 1\nScope fingerprint: ${approval}\nAcceptance IDs: AC1\nRisk class: standard\nApproval: ${approval}`;
    const comment = (body, { id = "approval-fixture", at = t1, author = "owner-fixture" } = {}) => ({ id, createdAt: at, author: { id: author }, body });
    const startLine = "Решение владельца: делаем правку без новых настроек. Можно начинать.";
    const holdLine = "Решение владельца: делаем правку без новых настроек. Старт за владельцем.";
    const marker = (at = t2, approval = fp, id = "marker-fixture") => comment(markerBody(approval), { id, at });
    let files = 0;
    const check = (comments, { config = pinnedConfig, fingerprint = fp, savedId = "approval-fixture" } = {}) =>
      verifyIssueOnlyOwner({ fingerprint, ownerApproval: { id: savedId } }, ownerComments(protectedComment(`one-line-${files++}.json`), comments), config);

    // Valid one-line consent with later approving marker passes with and without configured ownerPrincipal.
    assert.deepEqual(check([comment(startLine), marker()]), { owner: "owner-fixture", approval: "approval-fixture" }, "pinned owner");
    assert.deepEqual(check([comment(startLine, { author: "author-fixture" }), marker()], { config: openConfig }),
      { owner: "author-fixture", approval: "approval-fixture" }, "unpinned owner defaults to comment author");
    // Preceding hold then start by the same author (unpinned) passes.
    assert.deepEqual(check([
      comment(holdLine, { id: "hold-1", at: t0, author: "author-fixture" }),
      comment(startLine, { id: "approval-fixture", at: t1, author: "author-fixture" }),
      marker(t2),
    ], { config: openConfig }), { owner: "author-fixture", approval: "approval-fixture" }, "hold then start same author");
    // Quoted prompt above the single plain consent line still counts as one line outside quotes.
    assert.deepEqual(check([comment(`> Запускать правку?\n\n${startLine}`), marker()], { config: openConfig }),
      { owner: "owner-fixture", approval: "approval-fixture" }, "quote above one-line consent");

    const refused = [
      ["foreign author with pinned ownerPrincipal", [comment(startLine, { author: "stranger-fixture" }), marker()], {}, /author stranger-fixture/u],
      ["mixed authors across decisions without ownerPrincipal", [
        comment(holdLine, { id: "hold-1", at: t0, author: "owner-a" }),
        comment(startLine, { id: "approval-fixture", at: t1, author: "owner-b" }),
        marker(t2),
      ], { config: openConfig }, /another owner owner-b/u],
      ["hold line («Старт за владельцем.»)", [comment(holdLine), marker()], {}, /owner approval:/u],
      ["later hold after valid start", [comment(startLine), marker(t2), comment(holdLine, { id: "hold-2", at: t3 })], {}, /owner approval:/u],
      ["later stop after valid start", [comment(startLine), marker(t2), comment("Решение владельца: стоп, отменяю.", { id: "stop-1", at: t3 })], {}, /latest decision \(comment stop-1\)/u],
      ["body edited after consent (marker approves old fp)", [comment(startLine), marker(t2, fp)], { fingerprint: fp2 }, new RegExp(`approves ${fp}, not ${fp2}`, "u")],
      ["missing marker", [comment(startLine)], {}, /marker/u],
      ["marker older than consent", [marker(t0), comment(startLine, { at: t1 })], {}, /marker/u],
      ["marker with same timestamp as consent", [comment(startLine, { at: t1 }), marker(t1)], {}, /marker/u],
      ["consent only in a blockquote", [comment(`> ${startLine}`), marker()], {}, /owner approval:/u],
      ["consent only in a code fence", [comment(`\`\`\`text\n${startLine}\n\`\`\``), marker()], {}, /owner approval:/u],
      ["consent in a 4-space indented code block", [comment(`    ${startLine}`), marker()], {}, /owner approval:/u],
      ["extra plain line disqualifies one-line form", [comment(`${startLine}\nНо сначала уточни.`), marker()], {}, /owner approval:/u],
      ["by=orchestrator in fence is still refused", [comment(`${startLine}\n\`\`\`text\nby=orchestrator\n\`\`\``), marker()], {}, /orchestrator/u],
      ["legacy Отпечаток: line keeps legacy check (missing Старт: сейчас)", [comment(`Отпечаток: ${fp}\n${startLine}`), marker()], {}, /Старт: сейчас/u],
      ["legacy Старт: line keeps legacy check (deferred start)", [comment(`${startLine}\nСтарт: по слову «запускай»`), marker()], {}, /Старт: сейчас/u],
    ];
    for (const [label, comments, opts, pattern] of refused) {
      assert.throws(() => check(comments, opts), pattern, label);
    }

    // Direct --verify-owner checks: accepts one-line without Owner principal/ownerPrincipal, rejects quote/fence/foreign author.
    const verifyDirect = (body, { author = "owner-fixture", config = openConfig } = {}) => {
      const f = protectedComment(`direct-one-line-${files++}.json`);
      write(f, { id: "c1", author: { id: author }, body });
      return spawnSync(process.execPath, [path.join(checkout, "scripts/resolve-issue-context.mjs"), "--verify-owner", f, "--config", config], { encoding: "utf8" });
    };
    const okUnpinned = verifyDirect(startLine, { author: "author-fixture", config: openConfig });
    assert.equal(okUnpinned.status, 0, okUnpinned.stderr);
    assert.equal(JSON.parse(okUnpinned.stdout).owner, "author-fixture");
    const okHold = verifyDirect(holdLine, { author: "author-fixture", config: openConfig });
    assert.equal(okHold.status, 0, okHold.stderr);
    assert.notEqual(verifyDirect(startLine, { author: "stranger-fixture", config: pinnedConfig }).status, 0);
    assert.notEqual(verifyDirect(`> ${startLine}`, { config: pinnedConfig }).status, 0);
    assert.notEqual(verifyDirect(`\`\`\`text\n${startLine}\n\`\`\``, { config: pinnedConfig }).status, 0);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

function decisionFixture(t, number = 596, setup = () => ({ head: 'a'.repeat(40), base: 'b'.repeat(40) })) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-decide-')));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const root = path.join(scratch, 'root'), evidenceRoot = path.join(scratch, 'evidence'), worktree = path.join(scratch, 'work');
  const issue = 'MONO-596', attempt = 1, repo = 'test/product';
  const branch = 'mono/mono-596', file = path.join(root, 'dispatch', `${issue}-a1/pins.json`);
  fs.mkdirSync(evidenceRoot); fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  execFileSync('git', ['init', '-q', worktree]);
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${repo}.git`], { cwd: worktree });
  const { head, base } = setup(worktree);
  const pins = { root, base, branch, evidenceRoot, worktree, workerWritableRoots: [worktree],
    shipRepo: repo, shipBotChecks: [], shipBotMode: 'on-demand' };
  atomicJson(file, pins);
  const binding = { file, digest: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
  const entry = { issue, attempt, worktree, branch, stage: 'mono-deliver', packVersion: 'test', surfaceRevision: 6, pins: binding };
  atomicJson(path.join(root, 'workers.json'), { [issue]: entry });
  const request = { ...pins, pins: binding, head, collect: false, collectionId: `preflight-collect:${head}:1` };
  const fixture = { repo, number, root, issue, attempt, head, decision: 'call', reason: 'Риск в воротах Ship' };
  const comments = [], pr = { state: 'open', draft: true, head: { sha: head, ref: branch, repo: { full_name: repo } }, base: { sha: base } };
  const io = {
    json: (...args) => {
      if (args[0] === 'pr') {
        assert.ok(args.includes(branch) && args.includes(repo) && args.includes('open'));
        return [{ number, headRefOid: head, isCrossRepository: false }];
      }
      if (args.includes('POST')) {
        const comment = { id: comments.length + 1, created_at: new Date().toISOString(), body: args.at(-1).slice('body='.length), user: { login: 'leader', id: 42 } };
        comments.push(comment);
        return comment;
      }
      if (args.includes('user')) return { login: 'leader', id: 42 };
      if (args.includes('--slurp')) return [comments];
      assert.equal(args.at(-1), `repos/${repo}/pulls/${number}`);
      return pr;
    },
    verify: (actual, live) => {
      assert.equal(fs.existsSync(path.join(root, 'launch.lock')), false);
      assert.deepEqual(actual, request);
      assert.deepEqual(live, { head, baseRefOid: base });
      assert.equal(fs.existsSync(path.join(evidenceRoot, `${head}.json`)), false, 'only history is available');
      assert.equal(readJson(path.join(evidenceRoot, 'history/clean.json')).receipt.head, head);
      return { receipt: { path: path.join(evidenceRoot, 'history/clean.json') } };
    },
  };
  return { fixture, request, io, comments, pr, root, issue, attempt, head, base, repo, number, evidenceRoot, branch, pins };
}

test('collector decide binds a late decision to the admitted head and records only the published comment', async t => {
  const { decideGreptile } = await import('./orchestrator/collector.mjs');
  const { admitRound, hostRunMarker, openHostRun, settleHostRun } = await import('./review-rounds.mjs');
  const { greptilePublications, readGreptileDecision } = await import('./greptile-ship.mjs');
  const { fixture, request, io, comments, pr, root, issue, attempt, head, base, repo, number, evidenceRoot, branch, pins } = decisionFixture(t);
  await assert.rejects(decideGreptile(fixture, io), /no clean review receipt/);
  assert.throws(() => checkCollectionRequest({ ...request, greptileDecision: { action: 'call' } }), /greptileDecision/);
  const round = admitRound(root, issue, attempt, request);
  const receipt = path.join(evidenceRoot, 'history/clean.json');
  atomicJson(receipt, { receipt: { head } });
  const clean = recordResult(root, issue, attempt, round, { status: 'done', receipt, gate: 'gate preflight: pass: reviewed' });
  await assert.rejects(decideGreptile({ ...fixture, reason: ' ' }, io), /nonempty reason/);
  pr.head.ref = 'foreign-branch';
  await assert.rejects(decideGreptile(fixture, io), /PR branch/);
  pr.head.ref = branch;
  assert.equal(comments.length, 0);
  const marker = hostRunMarker(evidenceRoot, request.collectionId);
  atomicJson(marker, { collectionId: request.collectionId });
  await assert.rejects(decideGreptile(fixture, io), /waits for host verification/);
  fs.unlinkSync(marker);
  const published = await decideGreptile(fixture, io);
  assert.equal(published.commentId, 1);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /Причина: Риск в воротах Ship/);
  assert.match(comments[0].body, new RegExp(head));
  assert.doesNotMatch(comments[0].body, /@greptileai/);
  const publications = greptilePublications(comments, 'worker-uses-another-account');
  fs.chmodSync(root, 0o555);
  try {
    assert.deepEqual(readGreptileDecision(request, repo, number, publications), { action: 'call', reason: fixture.reason, origin: 'manual', firstCleanAt: clean.recordedAt });
  } finally { fs.chmodSync(root, 0o755); }
  const otherAttempt = path.join(root, 'dispatch', `${issue}-a2/pins.json`);
  atomicJson(otherAttempt, pins);
  const otherRun = `preflight-collect:${base}:1`;
  const originalRead = fs.readFileSync;
  let triedToLaunch = false;
  const intercept = t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (!triedToLaunch && typeof name === 'string' && name.startsWith(evidenceRoot) && name.includes('.greptile-')) {
      triedToLaunch = true;
      assert.throws(() => openHostRun(evidenceRoot, otherRun, otherAttempt), { code: 'EHOSTRUN' });
    }
    return originalRead(name, ...args);
  });
  assert.deepEqual(readGreptileDecision(request, repo, number, publications), { action: 'call', reason: fixture.reason, origin: 'manual', firstCleanAt: clean.recordedAt });
  intercept.mock.restore();
  assert.ok(triedToLaunch);

  const foreign = greptilePublications([{ ...comments[0], user: { login: 'another-author', id: 43 } }]);
  assert.throws(() => readGreptileDecision(request, repo, number, foreign), /does not match host evidence/);
  assert.equal(readGreptileDecision(request, repo, number + 1, publications), null);
  assert.equal(readGreptileDecision({ ...request, head: base }, repo, number, publications), null);
  assert.throws(() => readGreptileDecision(request, repo, number, greptilePublications([], 'leader')), /does not match host evidence/);
  await assert.rejects(decideGreptile(fixture, io), /already recorded/);
  assert.equal(comments.length, 1);
});

function commitChange(worktree) {
  const git = (...args) => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8' }).trim();
  git('add', '.');
  git('-c', 'user.name=fixture', '-c', 'user.email=test@example.com', 'commit', '-qm', 'change');
  return git('rev-parse', 'HEAD');
}

test('MONO-780: a clean PR triggers one collector decision, even after a lost POST response and restart', async t => {
  const { collectOnce } = await import('./orchestrator/collector.mjs');
  const { admitRound } = await import('./review-rounds.mjs');
  const { greptilePublications, readGreptileDecision } = await import('./greptile-ship.mjs');
  const { request, io, comments, root, issue, attempt, head, repo, number, evidenceRoot, pr } =
    decisionFixture(t, 512, worktree => {
      write(path.join(worktree, 'VERSION'), '0.70.0');
      const base = commitChange(worktree);
      for (const name of ['scripts/agent-launch.mjs', 'scripts/qa-gpt-launch.mjs', 'scripts/qa-gpt-launch.test.mjs', 'changelog.d/MONO-708.md'])
        write(path.join(worktree, name), 'change');
      return { base, head: commitChange(worktree) };
    });
  const options = { root, issue, attempt };
  // MONO-791: worker reports are not proof of a publication.
  atomicJson(path.join(root, 'reports', `greptile-calls-${digest({ repo, number })}.json`),
    [{ head, at: 1, scope: 'a'.repeat(64), commentId: 99 }]);
  const finish = (req, gate) => recordResult(root, issue, attempt, admitRound(root, issue, attempt, req),
    { status: 'done', gate, receipt: path.join(evidenceRoot, 'history/clean.json') });
  finish({ ...request, collectionId: `preflight-collect:${head}:2` }, 'gate preflight: fail: findings');
  await collectOnce(options, io);
  assert.equal(comments.length, 0);
  atomicJson(path.join(evidenceRoot, 'history/clean.json'), { receipt: { head, base: request.base } });
  const clean = finish(request, 'gate preflight: pass: reviewed');
  const remote = repo => execFileSync('git', ['remote', 'set-url', 'origin', `https://github.com/${repo}.git`], { cwd: request.worktree });
  remote('other/repo');
  const noAccess = t.mock.fn(io.json);
  await collectOnce(options, { ...io, json: noAccess });
  assert.equal(noAccess.mock.callCount(), 0);
  remote(repo);
  const read = () => readGreptileDecision(request, repo, number, greptilePublications(comments, 'leader'));
  await collectOnce(options, { ...io, json: () => [] });
  assert.equal(read(), null);
  await collectOnce(options, { ...io, json: (...args) => {
    const result = io.json(...args);
    if (args.includes('POST')) throw new Error('lost decision POST response');
    return result;
  } });
  assert.equal(comments.length, 1);
  assert.equal(read(), null);
  const prior = { user: { login: 'new' }, created_at: new Date().toISOString(),
    body: `<!-- mono:ship -->\n@greptileai review ${request.base}` };
  comments.push(prior);
  await collectOnce({ ...options }, { ...io, json: (...args) => args.includes('user') ? { login: 'new', id: 77 } : io.json(...args) });
  comments.pop();
  assert.equal(read().action, 'call');
  assert.equal(read().origin, 'auto');
  assert.equal(read().firstCleanAt, clean.recordedAt);
  await collectOnce(options, io);
  assert.equal(comments.length, 1);
  assert.equal(readLedger(root, issue, attempt).length, 2);

  const { requestGreptileCall, readAcceptedCalls } = await import('./greptile-ship.mjs');
  const signal = () => requestGreptileCall({ preflight: request, repo, number });
  const accepted = () => readAcceptedCalls(request, repo, number);
  signal();
  await collectOnce(options, io);
  assert.deepEqual(await accepted(), [], 'no acceptance in draft or from reports');
  pr.draft = false;
  await collectOnce({ ...options }, { ...io, json: (...args) => {
    const result = io.json(...args);
    if (args.includes('POST')) throw new Error('lost call POST response');
    return result;
  } });
  const call = comments.pop();
  assert.match(call.body, /mono:greptile call/);
  await collectOnce({ ...options }, io);
  assert.equal(comments.length, 1, 'ambiguous POST is not retried after restart');
  comments.push(call);
  await collectOnce({ ...options }, io);
  assert.equal((await accepted())[0].commentId, call.id);
  comments.pop();
  signal();
  await collectOnce({ ...options }, io);
  assert.equal(comments.length, 1, 'a replayed signal cannot repeat an accepted call');
});

test('MONO-780: Ship rechecks PR-wide calls under lock and only manual risk can repeat on a new head', async t => {
  const { greptilePublications, greptileDecisionBinding, publishGreptileDecision, publishGreptileCall,
    readGreptileDecision, decisionFile, greptileCallReason } = await import('./greptile-ship.mjs');
  const { request, io, comments, head, base, repo, number, evidenceRoot, pr } = decisionFixture(t, 513);
  pr.draft = false;
  const publications = () => greptilePublications(comments, 'leader');
  const oldCall = sha => ({ user: { login: 'leader' }, created_at: new Date().toISOString(),
    body: `<!-- mono:ship -->\n@greptileai review ${sha}` });
  const args = { root: request.root, repo, number, evidenceRoot, head, binding: greptileDecisionBinding(request, repo, number) };
  const risk = { action: 'call', reason: 'Риск потери сигнала завершения процесса' };
  const auto = await publishGreptileDecision({ ...args, automatic: true }, io);
  const decision = () => readGreptileDecision(request, repo, number, publications());
  assert.equal(auto.action, 'call');
  await assert.rejects(publishGreptileDecision({ ...args, ...risk }, io), /already recorded/);
  comments.push(oldCall(base)); // An earlier attempt published between decision and posting.
  const call = reason => publishGreptileCall({ repo, number, head, reason, preflight: request }, io);
  assert.equal((await call(auto.reason)).posted, false);
  assert.equal(greptileCallReason({ snapshot: { head }, policy: { shipBotMode: 'on-demand' },
    publications: publications(), decision: decision() }), null);
  const second = { ...args.binding, attempt: 'MONO-596-a2' };
  const retry = { ...args, binding: second, automatic: true };
  await assert.rejects(publishGreptileDecision({ ...args, binding: second, ...risk }, { json: (...params) => {
    const response = io.json(...params);
    if (params.includes('POST')) throw new Error('lost manual POST');
    return response;
  } }), /lost manual POST/);
  assert.equal((await publishGreptileDecision(retry, io)).reason, risk.reason);
  await assert.rejects(publishGreptileDecision(retry, io), /already recorded/);
  request.pins.file = request.pins.file.replace('-a1/', '-a2/');
  assert.equal(decision().origin, 'manual');
  const file = decisionFile(evidenceRoot, second);
  const legacy = readJson(file);
  delete legacy.origin;
  atomicJson(file, legacy);
  assert.equal(decision().origin, 'manual');
  assert.equal((await call(risk.reason)).posted, true);
  assert.equal((await call(risk.reason)).posted, false);
  assert.equal(publications().calls.length, 2);
  assert.equal(greptilePublications(comments, 'other', 'author', true).calls.length, 2);
  assert.equal(greptilePublications(comments, 'other', 'author').calls.length, 0);
  const third = { ...args.binding, attempt: 'MONO-596-a3' };
  await assert.rejects(publishGreptileDecision({ ...args, binding: third, ...risk }, io), /already called/);
  const former = { login: 'former-worker', id: 99 };
  comments[1].user = comments.at(-1).user = former;
  const managed = input => greptilePublications(input, 'other', 'author', true);
  assert.equal(managed([comments[1]]).calls.length, 1, 'legacy command, lost permissions');
  assert.equal(managed([comments.at(-1)]).calls.length, 1, 'scoped command, new evidence directory');
  assert.equal(managed([{ ...comments[1], body: '@greptileai review' }]).calls.length, 0);
  const revoked = { json: (...args) => args.at(-1).endsWith('/permission') ? { permission: 'read' } : io.json(...args) };
  assert.equal((await publishGreptileCall({ repo, number, head, reason: risk.reason, preflight: request }, revoked)).posted, false);
  const reuse = await publishGreptileDecision({ ...args, binding: third, automatic: true }, revoked);
  assert.equal(reuse.action, 'skip');
  assert.equal(reuse.reason, 'ответ на прежней версии сохраняется');
});

test('MONO-780: release #514 skips, manifest skill, reference and #513 code count as code', async t => {
  const { collectOnce, releaseTextOnly } = await import('./orchestrator/collector.mjs');
  const { admitRound } = await import('./review-rounds.mjs');
  const { greptilePublications, greptileCallReason } = await import('./greptile-ship.mjs');
  const manifests = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json'];
  const { request, io, comments, root, issue, attempt, head, base, evidenceRoot } = decisionFixture(t, 514, work => {
    for (const file of manifests) write(path.join(work, file), { version: '0.70.0', skills: './skills' });
    for (const key of [708, 722, 723, 729]) write(path.join(work, 'changelog.d', `MONO-${key}.md`), 'entry');
    const base = commitChange(work);
    fs.rmSync(path.join(work, 'changelog.d'), { recursive: true });
    for (const file of manifests) write(path.join(work, file), { version: '0.71.0', skills: './skills' });
    for (const file of ['VERSION', 'CHANGELOG.md', 'UPGRADING.md']) write(path.join(work, file), '0.71.0');
    return { base, head: commitChange(work) };
  });
  atomicJson(path.join(evidenceRoot, 'history/clean.json'), { receipt: { head, base } });
  recordResult(root, issue, attempt, admitRound(root, issue, attempt, request), { status: 'done', gate: 'gate preflight: pass: reviewed' });
  const { decideGreptile } = await import('./orchestrator/collector.mjs');
  const options = { root, issue, attempt, repo: request.shipRepo, number: 514, head };
  const race = await Promise.allSettled([
    decideGreptile(options, io, true),
    decideGreptile({ ...options, decision: 'call', reason: 'Риск изменения правил' }, io),
  ]);
  assert.deepEqual(race.map(result => result.status), ['fulfilled', 'rejected']);
  await collectOnce({ root, issue, attempt }, io);
  const publications = greptilePublications(comments, 'leader');
  assert.equal(publications.decisions.length, 1);
  const [decision] = publications.decisions;
  assert.deepEqual([decision.action, decision.reason], ['skip', 'только текст выпуска']);
  assert.equal(greptileCallReason({ snapshot: { head }, decision, policy: { shipBotMode: 'on-demand' }, publications }), null);
  const work = request.worktree;
  for (const files of [[manifests[1]], ['references/ship-feedback-loop.md'],
    ['scripts/agent-launch.mjs', 'scripts/agent-launch.test.mjs', 'scripts/claude-worker.test.mjs',
      'scripts/transports/claude-runner.mjs', 'changelog.d/MONO-722.md']]) {
    for (const file of files) write(path.join(work, file), { version: '0.71.1', skills: './changed' });
    assert.equal(releaseTextOnly(work, head, commitChange(work)), false);
    for (const file of files) {
      if (manifests.includes(file)) write(path.join(work, file), { version: '0.71.0', skills: './skills' });
      else fs.unlinkSync(path.join(work, file));
    }
  }
});

test('MONO-792: a commit made before a PR comment and pushed later is a later Ship observation', async t => {
  const { collectOnce } = await import('./orchestrator/collector.mjs');
  const { collectRemarks } = await import('./ship-pr.mjs');
  const { bindGreptileComments } = await import('./greptile-ship.mjs');
  const { verifiesGreptileFix } = await import('./late-pr-remarks.mjs');
  const { prRemarkFindings } = await import('./code-review.mjs');
  const { request, io, root, issue, attempt, repo, number, head, pr, comments } = decisionFixture(t);
  const options = { root, issue, attempt }, next = 'e'.repeat(40);
  const user = { login: 'greptile-apps[bot]' }, createdAt = '2026-12-12T10:00:00Z';
  const comment = { id: 'IC', user, body: 'P1 lost records', createdAt, updatedAt: createdAt };
  comments.push({ node_id: comment.id, user, body: comment.body, created_at: createdAt, updated_at: createdAt });
  const read = async sha => {
    const snapshot = { head: sha, headStartedAt: '2026-12-11T00:00:00Z', botComments: [{ ...comment }] };
    pr.head.sha = sha;
    const json = (...args) => args[0] === 'pr' ? [{ number, headRefOid: sha }] : io.json(...args);
    const bind = () => bindGreptileComments({ ...request, head: sha }, repo, number, snapshot);
    assert.equal(bind(), false);
    await collectOnce(options, { json });
    assert.equal(bind(), true);
    const [remark] = collectRemarks({ snapshot });
    return { remark, heads: snapshot.botComments[0].observedHeads };
  };
  const first = await read(head);
  assert.equal(first.remark.head, head);
  const later = await read(next);
  assert.equal(later.remark.head, head);
  assert.deepEqual(later.heads, [head, next]);
  const input = { id: comment.id, source: 'bot', file: '(pr)', line: 1, title: 'P1 lost records', body: comment.body, urgent: true, head };
  const [finding] = prRemarkFindings([input]);
  const receiptFor = sha => ({ head: sha, recordedAt: '2026-12-12T11:00:00Z', prRemarks: [input], review: {
    outcome: 'clean', spent: true, round: 1, record: { rounds: [{ number: 1, head: sha, findingKeys: [finding.key] }],
      findings: [{ ...finding, lastCheckedHead: sha, status: 'closed', unchecked: false }] } } });
  const remarkObj = { id: comment.id, source: 'bot', comment: { body: comment.body }, at: Date.parse(createdAt), head, observedHeads: later.heads };
  assert.equal(verifiesGreptileFix(receiptFor(head), remarkObj, head), false, 'first observed head cannot verify its own fix');
  assert.equal(verifiesGreptileFix(receiptFor(next), remarkObj, next), true, 'later observed head verifies fix even when commit date predated comment');
});

test('MONO-867: a lasting GitHub refusal stops the retries and Ship reports its reason', async t => {
  const { collectOnce, decideGreptile } = await import('./orchestrator/collector.mjs');
  const { admitRound } = await import('./review-rounds.mjs');
  const { requestGreptileCall } = await import('./greptile-ship.mjs');
  const { evaluateReadyShip } = await import('./ship-pr.mjs');
  const { fixture, request, io, comments, pr, root, issue, attempt, head, base, repo, number, evidenceRoot } = decisionFixture(t, 867, worktree => {
    write(path.join(worktree, 'VERSION'), '1');
    const base = commitChange(worktree);
    write(path.join(worktree, 'code.mjs'), 'change');
    return { base, head: commitChange(worktree) };
  });
  atomicJson(path.join(evidenceRoot, 'history/clean.json'), { receipt: { head, base } });
  recordResult(root, issue, attempt, admitRound(root, issue, attempt, request),
    { status: 'done', gate: 'gate preflight: pass: reviewed', receipt: path.join(evidenceRoot, 'history/clean.json') });
  let posts = 0;
  const refusing = (status, message) => ({ ...io, json: (...args) => {
    if (!args.includes('POST')) return io.json(...args);
    posts++;
    throw Object.assign(new Error('Command failed: gh api'), { status: 1,
      stdout: JSON.stringify({ message, status: String(status) }), stderr: `gh: ${message} (HTTP ${status})` });
  } });
  const passes = async refusal => {
    posts = 0;
    // A fresh options object is a restarted collector.
    const options = { root, issue, attempt };
    for (const current of [options, options, { ...options }]) await collectOnce(current, refusal);
    return posts;
  };
  const ship = async () => (await evaluateReadyShip({ repo, number, head, snapshot: { head }, preflight: request }, {
    readSnapshot: () => ({ head }), shipGateResult: () => ({ line: 'pass', prReport: {} }) }));

  assert.equal(await passes(refusing(403, 'You have exceeded a secondary rate limit')), 3, 'a rate limit is temporary');
  assert.equal((await ship()).greptileRefused, undefined);
  assert.equal(await passes(refusing(403, 'Resource not accessible')), 1, 'one refused decision POST');
  const refused = await ship();
  assert.equal(refused.ship, 'green', 'an optional bot never blocks Ship');
  assert.equal(refused.greptileRefused, 'HTTP 403: Resource not accessible');

  // The leader can still decide after access is restored; a refused call then stops the same way.
  assert.equal((await decideGreptile(fixture, io)).action, 'call');
  assert.equal((await ship()).greptileRefused, undefined);
  pr.draft = false;
  requestGreptileCall({ preflight: request, repo, number });
  assert.equal(await passes(refusing(422, 'Validation Failed')), 1, 'one refused call POST');
  assert.equal((await ship()).greptileRefused, 'HTTP 422: Validation Failed');
  assert.equal(comments.length, 1);
  assert.equal(fs.readdirSync(path.join(root, 'reports')).some(name => name.startsWith('greptile-request-')), false);
});

test('MONO-866: a new attempt with a different evidenceRoot sees earlier accepted and pending Greptile calls', async t => {
  const { collectOnce, decideGreptile } = await import('./orchestrator/collector.mjs');
  const { admitRound } = await import('./review-rounds.mjs');
  const { greptileDecisionBinding, publishGreptileCall, readAcceptedCalls, requestGreptileCall } = await import('./greptile-ship.mjs');
  const { request, io, comments, root, issue, attempt, head, base, repo, number, evidenceRoot, pr, pins } =
    decisionFixture(t, 866, worktree => {
      write(path.join(worktree, 'VERSION'), '0.75.0');
      const b = commitChange(worktree);
      write(path.join(worktree, 'scripts/gate.mjs'), 'change 1');
      return { base: b, head: commitChange(worktree) };
    });
  pr.draft = false;
  atomicJson(path.join(evidenceRoot, 'history/clean.json'), { receipt: { head, base } });
  recordResult(root, issue, attempt, admitRound(root, issue, attempt, request),
    { status: 'done', gate: 'gate preflight: pass: reviewed', receipt: path.join(evidenceRoot, 'history/clean.json') });

  // Attempt 1 decides call and publishes call #1 into evidenceRoot (evidence-1).
  await collectOnce({ root, issue, attempt }, io);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /action=call/);
  requestGreptileCall({ preflight: request, repo, number });
  await collectOnce({ root, issue, attempt }, io);
  assert.equal(comments.length, 2);
  assert.match(comments[1].body, /mono:greptile call/);
  // Delete the call comment on GitHub.
  comments.pop();
  assert.equal(comments.length, 1);

  // Attempt 2 runs on the same PR and orchestrator root, but with a DIFFERENT evidenceRoot!
  write(path.join(request.worktree, 'scripts/gate.mjs'), 'change 2');
  const head2 = commitChange(request.worktree);
  pr.head.sha = head2;
  const evidenceRoot2 = path.join(path.dirname(evidenceRoot), 'evidence-2');
  fs.mkdirSync(evidenceRoot2, { recursive: true });
  const pins2File = path.join(root, 'dispatch', `${issue}-a2/pins.json`);
  const pins2 = { ...pins, evidenceRoot: evidenceRoot2 };
  atomicJson(pins2File, pins2);
  const binding2 = { file: pins2File, digest: createHash('sha256').update(fs.readFileSync(pins2File)).digest('hex') };
  atomicJson(path.join(root, 'workers.json'), { [issue]: {
    issue, attempt: 2, worktree: pins.worktree, branch: pins.branch, stage: 'mono-deliver',
    packVersion: 'test', surfaceRevision: 6, pins: binding2,
  } });
  const request2 = { ...pins2, pins: binding2, head: head2, collect: false, collectionId: `preflight-collect:${head2}:1` };
  atomicJson(path.join(evidenceRoot2, 'history/clean.json'), { receipt: { head: head2, base } });
  recordResult(root, issue, 2, admitRound(root, issue, 2, request2),
    { status: 'done', gate: 'gate preflight: pass: reviewed', receipt: path.join(evidenceRoot2, 'history/clean.json') });
  const io2 = {
    json: (...args) => args[0] === 'pr' ? [{ number, headRefOid: head2, isCrossRepository: false }] : io.json(...args),
    verify: () => ({ receipt: { path: path.join(evidenceRoot2, 'history/clean.json') } }),
  };

  // Attempt 2 reads accepted calls from Attempt 1's evidenceRoot.
  assert.equal((await readAcceptedCalls(request2, repo, number)).length, 1);
  // Automatic decision in Attempt 2 must choose skip (not call) because Attempt 1 already paid.
  const decision2 = await decideGreptile({ root, issue, attempt: 2, repo, number, head: head2 }, io2, true);
  assert.equal(decision2.action, 'skip');
  assert.equal(decision2.reason, 'ответ на прежней версии сохраняется');
  // Even a direct publishGreptileCall with oncePerPr on Attempt 2 must not POST.
  assert.equal((await publishGreptileCall({ repo, number, head: head2, reason: 'retry', oncePerPr: true, history: request2 }, io2)).posted, false);

  // Unreconciled pending call in Attempt 1's evidenceRoot blocks Attempt 3 in evidence-3 until reconciled.
  const evidenceRoot3 = path.join(path.dirname(evidenceRoot), 'evidence-3');
  fs.mkdirSync(evidenceRoot3, { recursive: true });
  const pins3File = path.join(root, 'dispatch', `${issue}-a3/pins.json`);
  const pins3 = { ...pins, evidenceRoot: evidenceRoot3 };
  atomicJson(pins3File, pins3);
  const binding3 = { file: pins3File, digest: createHash('sha256').update(fs.readFileSync(pins3File)).digest('hex') };
  atomicJson(path.join(root, 'workers.json'), { [issue]: {
    issue, attempt: 3, worktree: pins.worktree, branch: pins.branch, stage: 'mono-deliver',
    packVersion: 'test', surfaceRevision: 6, pins: binding3,
  } });
  const request3 = { ...pins3, pins: binding3, head: head2, collect: false, collectionId: `preflight-collect:${head2}:2` };
  atomicJson(path.join(evidenceRoot3, 'history/clean.json'), { receipt: { head: head2, base } });
  recordResult(root, issue, 3, admitRound(root, issue, 3, request3),
    { status: 'done', gate: 'gate preflight: pass: reviewed', receipt: path.join(evidenceRoot3, 'history/clean.json') });
  const callsFile1 = path.join(evidenceRoot, `greptile-calls-${digest({ repo: repo.toLowerCase(), number })}.json`);
  const pendingScope = digest(greptileDecisionBinding(request, repo, number));
  atomicJson(callsFile1, { calls: [], pending: { head, scope: pendingScope } });
  // Without the comment on GitHub, Attempt 3 must refuse instead of paying again.
  await assert.rejects(decideGreptile({ root, issue, attempt: 3, repo, number, head: head2 }, io2, true), /awaiting read-back/);
  // Once the comment is visible on GitHub, Attempt 3 reconciles evidence-1 and skips cleanly.
  comments.push({
    id: 99, created_at: new Date().toISOString(), user: { login: 'leader', id: 42 },
    body: `<!-- mono:ship -->\n<!-- mono:greptile call head=${head} -->\n@greptileai review ${head}\n\nПричина: Первый чистый круг ревью PR с кодом\n\n<!-- mono:greptile scope=${pendingScope} -->`,
  });
  const decision3 = await decideGreptile({ root, issue, attempt: 3, repo, number, head: head2 }, io2, true);
  assert.equal(decision3.action, 'skip');
  const reconciled = readJson(callsFile1);
  assert.equal(reconciled.pending, undefined);
  assert.equal(reconciled.calls[0].commentId, 99);
});

test('MONO-866: pinned own and botChecks silence calls delegate through collector and persist across deletion', async t => {
  const { collectOnce } = await import('./orchestrator/collector.mjs');
  const { admitRound } = await import('./review-rounds.mjs');
  const { requestGreptileCall, readAcceptedCalls } = await import('./greptile-ship.mjs');
  for (const mode of [
    { name: 'own', pinsPatch: { shipBotMode: 'own', shipBotChecks: [] }, greptileJson: { autoReview: ['opened'] } },
    { name: 'botChecks', pinsPatch: { shipBotMode: undefined, shipBotChecks: ['Greptile Review'] } },
  ]) {
    const { request, io, comments, root, issue, attempt, head, base, repo, number, evidenceRoot, pr, pins } =
      decisionFixture(t, 867, worktree => {
        write(path.join(worktree, 'VERSION'), '0.75.0');
        if (mode.greptileJson) write(path.join(worktree, '.greptile/config.json'), mode.greptileJson);
        const b = commitChange(worktree);
        write(path.join(worktree, 'scripts/gate.mjs'), `change ${mode.name}`);
        return { base: b, head: commitChange(worktree) };
      });
    const updatedPins = { ...pins, ...mode.pinsPatch };
    if (updatedPins.shipBotMode === undefined) delete updatedPins.shipBotMode;
    atomicJson(request.pins.file, updatedPins);
    const updatedBinding = { file: request.pins.file, digest: createHash('sha256').update(fs.readFileSync(request.pins.file)).digest('hex') };
    atomicJson(path.join(root, 'workers.json'), { [issue]: {
      issue, attempt, worktree: pins.worktree, branch: pins.branch, stage: 'mono-deliver',
      packVersion: 'test', surfaceRevision: 6, pins: updatedBinding,
    } });
    const req = { ...updatedPins, pins: updatedBinding, head, collect: false, collectionId: `preflight-collect:${head}:1` };
    pr.draft = false;
    atomicJson(path.join(evidenceRoot, 'history/clean.json'), { receipt: { head, base } });
    recordResult(root, issue, attempt, admitRound(root, issue, attempt, req),
      { status: 'done', gate: 'gate preflight: pass: reviewed', receipt: path.join(evidenceRoot, 'history/clean.json') });
    let checkRuns = [], reviews = [], failGitHubOnce = false;
    const ioMode = {
      json: (...args) => {
        if (failGitHubOnce) {
          failGitHubOnce = false;
          throw new Error('temporary GitHub read outage');
        }
        const endpoint = args.at(-1);
        if (args.includes('--slurp') && endpoint.includes('/check-runs')) return [{ total_count: checkRuns.length, check_runs: checkRuns }];
        if (args.includes('--slurp') && endpoint.endsWith('/statuses')) return [[]];
        if (args.includes('--slurp') && endpoint.endsWith('/reviews')) return [reviews];
        if (args.includes('--slurp') && endpoint.endsWith(`/pulls/${number}/comments`)) return [[]];
        return io.json(...args);
      },
      verify: () => ({ receipt: { path: path.join(evidenceRoot, 'history/clean.json') } }),
    };

    // Without a signal, collector does not post anything in own/botChecks mode.
    await collectOnce({ root, issue, attempt }, ioMode);
    assert.equal(comments.length, 0, `${mode.name}: no automatic comment without signal`);

    // If GitHub temporarily fails and Greptile reviews before the collector retries, collector must NOT post.
    requestGreptileCall({ preflight: req, repo, number });
    failGitHubOnce = true;
    await collectOnce({ root, issue, attempt }, ioMode);
    assert.equal(comments.length, 0, `${mode.name}: transient outage posts nothing`);
    reviews = [{ user: { login: 'greptile-apps[bot]' }, commit_id: head, state: 'COMMENTED', submitted_at: new Date().toISOString() }];
    await collectOnce({ root, issue, attempt }, ioMode);
    assert.equal(comments.length, 0, `${mode.name}: collector skips silence call when Greptile already reviewed`);
    assert.equal((await readAcceptedCalls(req, repo, number)).length, 0);
    // Also verify a Greptile check run on head suppresses posting.
    reviews = [];
    checkRuns = [{ name: 'Greptile Review', head_sha: head, status: 'IN_PROGRESS', conclusion: null }];
    requestGreptileCall({ preflight: req, repo, number });
    await collectOnce({ root, issue, attempt }, ioMode);
    assert.equal(comments.length, 0, `${mode.name}: collector skips silence call when Greptile check run exists`);

    // With no Greptile activity on head, collector publishes once and writes history.
    checkRuns = [];
    requestGreptileCall({ preflight: req, repo, number });
    await collectOnce({ root, issue, attempt }, ioMode);
    assert.equal(comments.length, 1, `${mode.name}: collector publishes silence call`);
    assert.match(comments[0].body, /@greptileai review /);
    assert.equal((await readAcceptedCalls(req, repo, number)).length, 1);

    // Delete the comment and replay the signal -> collector sees accepted call and does NOT re-post.
    comments.pop();
    requestGreptileCall({ preflight: req, repo, number });
    await collectOnce({ root, issue, attempt }, ioMode);
    assert.equal(comments.length, 0, `${mode.name}: replayed signal after deletion must not re-post`);
  }
});

test("MONO-690: standing-permission release verifies composition, owner approvals, small-fix boundary, revocation and candidate drift", async t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-standing-release-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const root = path.join(scratch, "delivery");
  const repo = path.join(scratch, "product");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args],
    { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const permission = "https://linear.app/example/initiative/I-30#comment-fef16e23-af8f-4e53-9f29-9c9a7a8bee4f";
  const smallFixPerm = "https://linear.app/example/project/probe#comment-small-fix";
  const configFile = path.join(repo, ".agents", "mono-workflow.config.json");
  const writeConfig = ({ releases = { permission }, smallFixes = { permission: smallFixPerm } } = {}) => write(configFile, {
    schemaVersion: 1,
    projectName: "Fixture Product",
    linearTeam: "Fixture",
    languages: { linear: "Russian", repo: "English" },
    deploy: { targets: [{ kind: "pack" }] },
    issueOnlyLane: { ownerPrincipal: "owner-fixture" },
    landing: {
      serialPaths: ["CHANGELOG.md", "VERSION"],
      changelog: { fragmentDir: "changelog.d", target: "CHANGELOG.md", heading: "## [Unreleased]" },
    },
    orchestration: {
      dispatch: { verification: { command: "node", args: ["scripts/verify.mjs"] } },
      delivery: { releaseVerification: true, ciVerification: { check: "validate", waitSec: 120 } },
      ...(smallFixes ? { smallFixes } : {}),
      ...(releases ? { releases } : {}),
    },
  });
  writeConfig();
  write(path.join(repo, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n");
  write(path.join(repo, "VERSION"), "0.1.0\n");
  git("add", ".");
  git("commit", "-qm", "Initial release 0.1.0");
  git("tag", "v0.1.0");

  const commitTask = (key, message, files) => {
    for (const [rel, content] of Object.entries(files)) write(path.join(repo, rel), content);
    git("add", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  const recordProjectDispatch = (key, approvalBody) => {
    write(path.join(root, "dispatch", `${key}-a1`, "pins.json"), { packageKind: "project-first", risk: "standard" });
    write(path.join(root, "dispatch", `${key}-a1`, "snapshot", "approval.md"), approvalBody);
  };
  const recordIssueOnlyDispatch = (key, approvalBody) => {
    write(path.join(root, "dispatch", `${key}-a1`, "pins.json"), { packageKind: "issue-only", risk: "standard" });
    write(path.join(root, "dispatch", `${key}-a1`, "snapshot", "issue-only.json"), {
      seam: { package_kind: "issue-only", approval_status: "approved-fresh" },
      ownerApproval: { id: `appr-${key}` },
    });
    write(path.join(root, "dispatch", `${key}-a1`, "snapshot", "approval.md"), approvalBody);
  };
  const recordDeploy = (key, mergeSha) => {
    write(path.join(root, "landing", "deploy", `${mergeSha}.json`), { issue: key, merge: mergeSha, head: mergeSha });
  };

  // Task 1: project-first owner-approved.
  const sha1 = commitTask("TEST-1", "TEST-1: project task", { "a.txt": "1\n", "changelog.d/TEST-1.md": "- Task 1 (TEST-1)\n" });
  recordProjectDispatch("TEST-1", "Старт работ утверждён владельцем.\n\n```text\nmono-package: start project=p1 issues=T1:TEST-1 by=owner\napproval_status=approved\n```");
  recordDeploy("TEST-1", sha1);

  // Task 2: issue-only owner-approved.
  const sha2 = commitTask("TEST-2", "fix: issue-only task (TEST-2) (#12)", { "b.txt": "2\n", "changelog.d/TEST-2.md": "- Task 2 (TEST-2)\n" });
  recordIssueOnlyDispatch("TEST-2", "Решение владельца: утверждаю.\nСтарт: сейчас\nOwner principal: owner-fixture");
  recordDeploy("TEST-2", sha2);

  const fingerprint = "c".repeat(64);
  const commentsFile = protectedComment("release-comments.json");
  const makeReleaseApproval = ({ prevTag = "v0.1.0", candidate = sha2, tasks = "TEST-1, TEST-2", perm = permission } = {}) => {
    const base = ownerApprovalComment("owner-fixture", "2026-12-22T10:00:00.000Z", "rel-appr", fingerprint);
    const fields = [
      "Решение оркестратора: выпуск по постоянному разрешению владельца",
      `Разрешение: ${perm}`,
      `База выпуска: ${prevTag}..${candidate}`,
      `Задачи выпуска: ${tasks}`,
      "Причина: в выпуске только ранее утверждённые владельцем задачи",
    ];
    return { ...base, body: base.body.replace("Владелец: ответил «да»", fields.join("\n")) + "\n\n```text\nmono-issue: approve by=orchestrator\n```" };
  };
  const checkRelease = (reply, extra = [], opts = {}) => verifyIssueOnlyOwner(
    { fingerprint, ownerApproval: { id: reply.id }, seam: { risk_class: opts.risk ?? "standard" } },
    ownerComments(commentsFile, [reply, ...extra]),
    configFile,
    { root, release: opts.release ?? true, repo, base: opts.base, risk: opts.risk ?? "standard", sourceComments: opts.sourceComments },
  );

  // 1. All tasks confirmed (project-first + issue-only) with releaseVerification active -> passes.
  const good = makeReleaseApproval();
  const res = checkRelease(good, [], { base: sha2 });
  assert.equal(res.approval, good.id);
  assert.deepEqual(res.standingRelease, { prevTag: "v0.1.0", candidate: sha2, issues: ["TEST-1", "TEST-2"] });

  // Non-release launch and deep/risky risk are refused.
  assert.throws(() => checkRelease(good, [], { release: false }), /--release/u);
  for (const risk of ["deep", "risky"]) assert.throws(() => checkRelease(good, [], { risk }), /risk/u);

  // 3. Permission revoked in config, mismatched URL, later owner stop, or superseded marker -> refused.
  assert.throws(() => checkRelease(makeReleaseApproval({ perm: permission + "-other" })), /orchestration\.releases\.permission/u);
  writeConfig({ releases: null });
  assert.throws(() => checkRelease(good), /orchestration\.releases\.permission/u);
  writeConfig();
  const stop = { ...good, id: "stop", createdAt: "2026-12-22T11:00:00.000Z", body: "Решение владельца: остановить выпуск." };
  assert.throws(() => checkRelease(good, [stop]), /latest decision \(comment stop\)/u);
  const superseded = { ...stop, id: "sup", body: "mono-issue-only marker\nApproval: superseded" };
  assert.throws(() => checkRelease(good, [superseded]), /latest marker.*superseded/u);

  // External task merged outside host dispatch/ verified via --source-comments -> passes.
  const sha3 = commitTask("TEST-3", "TEST-3: owner session task", { "c.txt": "3\n", "changelog.d/TEST-3.md": "- Task 3 (TEST-3)\n" });
  const goodWithExternal = makeReleaseApproval({ candidate: sha3, tasks: "TEST-1, TEST-2, TEST-3" });
  assert.throws(() => checkRelease(goodWithExternal, [], { base: sha3 }), /TEST-3.*no verified owner approval/u);
  const sourceFile = protectedComment("release-source-comments.json");
  write(sourceFile, {
    "TEST-3": { comments: [ownerApprovalComment("owner-fixture", "2026-12-22T09:00:00.000Z", "ext-3", "d".repeat(64))] },
  });
  assert.equal(checkRelease(goodWithExternal, [], { base: sha3, sourceComments: sourceFile }).approval, goodWithExternal.id);

  // 4. Candidate changed after verification -> refused.
  assert.throws(() => checkRelease(good, [], { base: sha3 }), /candidate changed after verification/u);

  // 5. Mixed release with delegated small fix: refused by default, accepted only when includeSmallFixes: true.
  const sha4 = commitTask("TEST-4", "TEST-4: delegated small fix", { "d.txt": "4\n", "changelog.d/TEST-4.md": "- Small fix (TEST-4)\n" });
  recordIssueOnlyDispatch("TEST-4", [
    "Решение оркестратора: мелкая починка по постоянному разрешению владельца",
    `Разрешение: ${smallFixPerm}`,
    "Источник: TEST-1 a1 квитанция run-1 находка f1",
    "Критерий приёмки: AC1",
    "Причина: восстановить вывод",
    "Старт: сейчас",
    "Owner principal: owner-fixture",
    "```text\nmono-issue: approve by=orchestrator\n```",
  ].join("\n"));
  recordDeploy("TEST-4", sha4);
  const mixed = makeReleaseApproval({ candidate: sha4, tasks: "TEST-1, TEST-2, TEST-3, TEST-4" });
  assert.throws(() => checkRelease(mixed, [], { base: sha4, sourceComments: sourceFile }), /TEST-4.*includeSmallFixes/u);
  writeConfig({ releases: { permission, includeSmallFixes: true } });
  assert.equal(checkRelease(mixed, [], { base: sha4, sourceComments: sourceFile }).approval, mixed.id);
  // Revoking smallFixes permission breaks the mixed release even when includeSmallFixes: true.
  writeConfig({ releases: { permission, includeSmallFixes: true }, smallFixes: null });
  assert.throws(() => checkRelease(mixed, [], { base: sha4, sourceComments: sourceFile }), /TEST-4.*smallFixes\.permission/u);
  writeConfig({ releases: { permission, includeSmallFixes: true } });

  // 2. Unknown edit (commit without a task key) -> refused even when changelog.d is untouched.
  const shaUnknown = commitTask("UNKNOWN", "chore: direct tweak without issue", { "e.txt": "5\n" });
  const withUnknown = makeReleaseApproval({ candidate: shaUnknown, tasks: "TEST-1, TEST-2, TEST-3, TEST-4" });
  assert.throws(() => checkRelease(withUnknown, [], { base: shaUnknown, sourceComments: sourceFile }), /unknown commit/u);

  // Delegated project task (by=orchestrator) -> refused naming the task.
  git("reset", "--hard", sha4);
  writeConfig({ releases: { permission, includeSmallFixes: true } });
  const shaDelegated = commitTask("TEST-5", "TEST-5: delegated project task", { "f.txt": "6\n", "changelog.d/TEST-5.md": "- Delegated (TEST-5)\n" });
  recordProjectDispatch("TEST-5", "Старт делегированного проекта.\n\n```text\nmono-package: start project=p2 issues=T1:TEST-5 by=orchestrator\napproval_status=approved\n```");
  const withDelegated = makeReleaseApproval({ candidate: shaDelegated, tasks: "TEST-1, TEST-2, TEST-3, TEST-4, TEST-5" });
  assert.throws(() => checkRelease(withDelegated, [], { base: shaDelegated, sourceComments: sourceFile }), /TEST-5.*by=orchestrator/u);

  // Newer semver tag already merged on candidate -> refused.
  git("reset", "--hard", sha2);
  writeConfig();
  git("tag", "v0.1.1", sha1);
  assert.throws(() => checkRelease(good, [], { base: sha2 }), /newer tag v0\.1\.1/u);
});

test("MONO-1432: standing-permission release accepts tasks approved with one-line consent", t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-one-line-release-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const root = path.join(scratch, "delivery"), repo = path.join(scratch, "product");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args],
    { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const permission = "https://linear.app/example/initiative/I-30#comment-release-perm";
  const configFile = path.join(repo, ".agents", "mono.config.json");
  write(configFile, {
    schemaVersion: 1, projectName: "Fixture Product", linearTeam: "Fixture",
    languages: { linear: "Russian", repo: "English" }, deploy: { targets: [{ kind: "pack" }] },
    issueOnlyLane: { ownerPrincipal: "owner-fixture" },
    landing: { serialPaths: ["CHANGELOG.md", "VERSION"], changelog: { fragmentDir: "changelog.d", target: "CHANGELOG.md", heading: "## [Unreleased]" } },
    orchestration: {
      dispatch: { verification: { command: "node", args: ["scripts/verify.mjs"] } },
      delivery: { releaseVerification: true, ciVerification: { check: "validate", waitSec: 120 } },
      releases: { permission },
    },
  });
  write(path.join(repo, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n");
  write(path.join(repo, "VERSION"), "0.1.0\n");
  git("add", "."); git("commit", "-qm", "Initial release 0.1.0"); git("tag", "v0.1.0");
  const commitTask = (rel, content, msg) => { write(path.join(repo, rel), content); git("add", "."); git("commit", "-qm", msg); return git("rev-parse", "HEAD"); };
  const startLine = "Решение владельца: делаем задачу в одном PR. Можно начинать.";
  const holdLine = "Решение владельца: делаем задачу в одном PR. Старт за владельцем.";
  const markerBody = fp => `Пакет переведён в issue-only.\n\nmono-issue-only marker\nMarker version: 1\nScope fingerprint: ${fp}\nAcceptance IDs: AC1\nRisk class: standard\nApproval: ${fp}`;

  // Task 1: dispatched on host with one-line approval.md.
  const sha1 = commitTask("changelog.d/TEST-11.md", "- Dispatched one-line (TEST-11)\n", "TEST-11: dispatched one-line");
  write(path.join(root, "dispatch/TEST-11-a1/pins.json"), { packageKind: "issue-only", risk: "standard" });
  write(path.join(root, "dispatch/TEST-11-a1/snapshot/issue-only.json"), { seam: { package_kind: "issue-only", approval_status: "approved-fresh" }, ownerApproval: { id: "d1" } });
  write(path.join(root, "dispatch/TEST-11-a1/snapshot/approval.md"), startLine);
  write(path.join(root, "landing/deploy", `${sha1}.json`), { issue: "TEST-11", merge: sha1, head: sha1 });

  // Task 2: external task verified via --source-comments with one-line consent + later marker.
  const sha2 = commitTask("changelog.d/TEST-12.md", "- External one-line (TEST-12)\n", "TEST-12: external one-line");
  const relFp = "e".repeat(64);
  const relApproval = {
    ...ownerApprovalComment("owner-fixture", "2026-12-22T12:00:00.000Z", "rel-1", relFp),
    body: [
      `Отпечаток: ${relFp}`,
      "Решение оркестратора: выпуск по постоянному разрешению владельца",
      `Разрешение: ${permission}`,
      `База выпуска: v0.1.0..${sha2}`,
      "Задачи выпуска: TEST-11, TEST-12",
      "Причина: в выпуске только ранее утверждённые владельцем задачи",
      "Старт: сейчас",
      "Owner principal: owner-fixture",
      "```text\nmono-issue: approve by=orchestrator\n```",
    ].join("\n"),
  };
  const commentsFile = protectedComment("one-line-rel-comments.json"), sourceFile = protectedComment("one-line-rel-sources.json");
  const runCheck = sources => {
    write(sourceFile, sources);
    return verifyIssueOnlyOwner(
      { fingerprint: relFp, ownerApproval: { id: relApproval.id }, seam: { risk_class: "standard" } },
      ownerComments(commentsFile, [relApproval]), configFile,
      { root, release: true, repo, base: sha2, risk: "standard", sourceComments: sourceFile },
    );
  };
  const t1 = "2026-12-22T09:00:00.000Z", t2 = "2026-12-22T09:01:00.000Z";
  const goodSource = {
    "TEST-12": { comments: [
      { id: "c1", createdAt: t1, author: { id: "owner-fixture" }, body: startLine },
      { id: "m1", createdAt: t2, author: { id: "owner-fixture" }, body: markerBody("f".repeat(64)) },
    ] },
  };
  const res = runCheck(goodSource);
  assert.deepEqual(res.standingRelease, { prevTag: "v0.1.0", candidate: sha2, issues: ["TEST-11", "TEST-12"] });

  // Refusals on external one-line source: no marker, older marker, hold line, wrong author.
  assert.throws(() => runCheck({ "TEST-12": { comments: [{ id: "c1", createdAt: t1, author: { id: "owner-fixture" }, body: startLine }] } }), /TEST-12.*marker/u);
  assert.throws(() => runCheck({ "TEST-12": { comments: [
    { id: "m1", createdAt: t1, author: { id: "owner-fixture" }, body: markerBody("f".repeat(64)) },
    { id: "c1", createdAt: t2, author: { id: "owner-fixture" }, body: startLine },
  ] } }), /TEST-12.*marker/u);
  assert.throws(() => runCheck({ "TEST-12": { comments: [
    { id: "c1", createdAt: t1, author: { id: "owner-fixture" }, body: holdLine },
    { id: "m1", createdAt: t2, author: { id: "owner-fixture" }, body: markerBody("f".repeat(64)) },
  ] } }), /TEST-12.*immediate start/u);
  assert.throws(() => runCheck({ "TEST-12": { comments: [
    { id: "c1", createdAt: t1, author: { id: "stranger-fixture" }, body: startLine },
    { id: "m1", createdAt: t2, author: { id: "owner-fixture" }, body: markerBody("f".repeat(64)) },
  ] } }), /TEST-12.*ownerPrincipal/u);

  // Dispatched hold line is also refused.
  write(path.join(root, "dispatch/TEST-11-a1/snapshot/approval.md"), holdLine);
  assert.throws(() => runCheck(goodSource), /TEST-11.*immediate start/u);
});

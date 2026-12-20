// MONO-1016: corrupted audit sessions preserve audit marking and parent links
// without double-parent or false-exclusion regressions, and corrupted/compressed
// Codex fork parents preserve fork deduplication and collect-report accounting.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PACK, makePackRepo } from "../fixtures/pack.mjs";
import { BOUNDARY, IDS, NOW, OLD, at, buildWorld, claude, codex, execCmd, jsonl } from "../fixtures/sessions.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "session-audit.mjs");
const AUDIT_SESSION = IDS.audit;

function scratch(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "session-audit-mono-1016-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function world(t) {
  const root = scratch(t);
  const repo = makePackRepo(path.join(root, "pack-repo"));
  const built = buildWorld(root, { repo });
  const data = path.join(root, "data");
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, "config.json"), JSON.stringify({ runPrefixes: ["~/stands"] }));
  const env = { PATH: process.env.PATH, HOME: built.home, SESSION_AUDIT_HOME: data, SESSION_AUDIT_REPO: repo };
  return { root, repo, data, env, ...built };
}

function run(env, args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });
  const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
  return { status: result.status, out: parse(result.stdout), err: parse(result.stderr), stdout: result.stdout, stderr: result.stderr };
}

function touch(file, stamp = NOW) {
  fs.utimesSync(file, new Date(stamp), new Date(stamp));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function byId(map, id) {
  return map.sessions.find((session) => session.ids.includes(id));
}

function writeHeadlessCodexReview(w, id, minuteOffset) {
  const codexDay = path.join(w.home, ".codex", "sessions", "2026", "11", "22");
  const file = path.join(codexDay, `rollout-2026-11-22T17-00-00-${id}.jsonl`);
  const worker = codex(id, { cwd: w.alpha });
  jsonl(file, [
    ...worker.meta(at(BOUNDARY, minuteOffset)),
    worker.exec(at(BOUNDARY, minuteOffset + 1), `call_${id.slice(0, 8)}`, execCmd(`cat ${path.join(w.clone, "skills", "review", "SKILL.md")}`)),
    worker.output(at(BOUNDARY, minuteOffset + 1), `call_${id.slice(0, 8)}`, [PACK["v0.2.0"]["skills/review/SKILL.md"]]),
    worker.say(at(BOUNDARY, minuteOffset + 2), "Done."),
  ]);
  touch(file);
  return file;
}

test("MONO-1016 oracle 1: subagent and headless child of a corrupted audit session stay out of map.json", (t) => {
  const w = world(t);
  const auditChildId = "66666666-9999-4111-8111-111111111111";
  writeHeadlessCodexReview(w, auditChildId, 205);

  const auditFile = path.join(w.projectDir, `${IDS.audit}.jsonl`);
  const c4 = claude(IDS.audit, w.repo);
  const existing = fs.readFileSync(auditFile, "utf8");
  const extra = [
    c4.use(at(BOUNDARY, 205), "toolu_audit_cx", "Bash", { command: "codex exec 'check'" }),
    c4.result(at(BOUNDARY, 206), "toolu_audit_cx", `session id: ${auditChildId}\ndone`),
  ].map((r) => JSON.stringify(r)).join("\n") + "\n{corrupt json line\n";
  fs.writeFileSync(auditFile, existing + extra);
  touch(auditFile);

  const result = run(w.env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
  assert.equal(result.status, 0, result.stderr);
  const map = readJson(result.out.map);
  const report = readJson(result.out.collectReport);

  // Corrupted audit file is skipped as unparsable and never in map/read.
  assert.equal(report.skipped.find((s) => s.file === auditFile)?.reason, "unparsable");
  assert.equal(report.read.find((r) => r.ids.includes(IDS.audit)), undefined);

  // Both the healthy subagent and headless child of the corrupted audit session stay out of map.json.
  assert.equal(byId(map, `agent-${IDS.auditAgent}`), undefined, "subagent of corrupted audit session must stay out of map");
  assert.equal(byId(map, auditChildId), undefined, "headless child of corrupted audit session must stay out of map");
  assert.equal(report.read.find((r) => r.id === `agent-${IDS.auditAgent}`)?.excludedReason, "audit");
  assert.equal(report.read.find((r) => r.id === auditChildId)?.excludedReason, "audit");
  assert.equal(map.sessions.length, 12);
});

test("MONO-1016 oracle 2: corrupted out-of-window Codex fork parent preserves fork deduplication (2 events, 4 copies skipped) and extract", (t) => {
  const w = world(t);
  const parentFile = path.join(w.home, ".codex", "sessions", "2026", "11", "22", `rollout-2026-11-22T13-00-00-${IDS.codexOwner}.jsonl`);
  fs.appendFileSync(parentFile, "{corrupt json line\n");
  touch(parentFile, OLD);

  const result = run(w.env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
  assert.equal(result.status, 0, result.stderr);
  const map = readJson(result.out.map);
  const report = readJson(result.out.collectReport);

  assert.equal(report.skipped.find((s) => s.file === parentFile)?.reason, "unparsable");
  const fork = byId(map, IDS.codexFork);
  assert.ok(fork, "fork should remain in map");
  assert.equal(fork.newEvents, 2, "fork dedupe must yield 2 new events, not 6");
  assert.equal(fork.forkCopiesSkipped, 4);

  // Extract on the fork also deduplicates the copied parent events.
  const extracted = run(w.env, ["extract", IDS.codexFork, "--session", AUDIT_SESSION]);
  assert.equal(extracted.status, 0, extracted.stderr);
  const eventsText = fs.readFileSync(extracted.out.chunks[0].file, "utf8").split("## events")[1];
  assert.ok(eventsText.includes("In the fork: try another wording."));
  assert.ok(!eventsText.includes("Review page four."), "fork copies must stay deduplicated in extract");
});

test("MONO-1016: compressed out-of-window Codex fork parent (.jsonl.zst) is recorded in collect-report.json without crashing", (t) => {
  const w = world(t);
  const parentFile = path.join(w.home, ".codex", "sessions", "2026", "11", "22", `rollout-2026-11-22T13-00-00-${IDS.codexOwner}.jsonl`);
  const parentZst = `${parentFile}.zst`;
  fs.rmSync(parentFile);
  fs.writeFileSync(parentZst, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]));
  touch(parentZst, OLD);

  const result = run(w.env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
  assert.equal(result.status, 0, result.stderr);
  const report = readJson(result.out.collectReport);
  assert.equal(report.skipped.find((s) => s.file === parentZst)?.reason, "compressed");
});

test("MONO-1016 regression 1 (577-579): corrupted audit session mentioning another session's worker preserves single-parent rule", (t) => {
  const w = world(t);
  const auditFile = path.join(w.projectDir, `${IDS.audit}.jsonl`);
  const c4 = claude(IDS.audit, w.repo);
  const existing = fs.readFileSync(auditFile, "utf8");
  const extra = [
    c4.use(at(BOUNDARY, 205), "toolu_read_worker", "Bash", { command: "cat map.json" }),
    c4.result(at(BOUNDARY, 206), "toolu_read_worker", `inspecting unrelated worker ${IDS.childWorker}`),
  ].map((r) => JSON.stringify(r)).join("\n") + "\n{corrupt json line\n";
  fs.writeFileSync(auditFile, existing + extra);
  touch(auditFile);

  const result = run(w.env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
  assert.equal(result.status, 0, result.stderr);
  const map = readJson(result.out.map);

  // childWorker is mentioned by BOTH owner and corrupted audit -> 2 candidate parents -> stays in map.
  assert.ok(byId(map, IDS.childWorker), "unrelated childWorker must not be excluded by a corrupted audit mention");
  // The audit session's own subagent still stays out of map.
  assert.equal(byId(map, `agent-${IDS.auditAgent}`), undefined);
});

test("MONO-1016 regression 2 (693): corrupted Claude subagent loading session-audit does not mark its non-audit parent as audit", (t) => {
  const w = world(t);
  const subagentChildId = "66666666-8888-4111-8111-111111111111";
  writeHeadlessCodexReview(w, subagentChildId, 125);

  const ownerSubagents = path.join(w.projectDir, IDS.owner, "subagents");
  const corruptAuditSubagentFile = path.join(ownerSubagents, "agent-a0000000000000099.jsonl");
  const sub = claude(IDS.owner, w.repo);
  const auditDir = path.join(w.repo, ".claude", "skills", "session-audit");
  const records = [
    { ...sub.load(at(BOUNDARY, 124), auditDir, "# Session audit\n\nInvented body."), agentId: "a0000000000000099" },
    { ...sub.use(at(BOUNDARY, 125), "toolu_sub_cx", "Bash", { command: "codex exec 'audit sub'" }), agentId: "a0000000000000099" },
    { ...sub.result(at(BOUNDARY, 126), "toolu_sub_cx", `session id: ${subagentChildId}\nok`), agentId: "a0000000000000099" },
  ];
  fs.mkdirSync(ownerSubagents, { recursive: true });
  fs.writeFileSync(corruptAuditSubagentFile, records.map((r) => JSON.stringify(r)).join("\n") + "\n{corrupt json line\n");
  touch(corruptAuditSubagentFile);

  const result = run(w.env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
  assert.equal(result.status, 0, result.stderr);
  const map = readJson(result.out.map);
  const report = readJson(result.out.collectReport);

  assert.equal(report.skipped.find((s) => s.file === corruptAuditSubagentFile)?.reason, "unparsable");
  assert.ok(byId(map, IDS.owner), "non-audit parent owner must stay in map when its corrupted subagent loaded session-audit");
  assert.equal(byId(map, subagentChildId), undefined, "headless child spawned by the corrupted audit subagent stays out of map");
});

test("MONO-1016 regression 3 (568-571): corrupted audit session and its healthy resume copy count as one parent, excluding audit children", (t) => {
  const w = world(t);
  const auditChildId = "66666666-7777-4111-8111-111111111111";
  const resumeOnlyChildId = "66666666-7778-4111-8111-111111111111";
  writeHeadlessCodexReview(w, auditChildId, 205);
  writeHeadlessCodexReview(w, resumeOnlyChildId, 215);

  // 1) Corrupted original audit session prints auditChildId.
  const auditFile = path.join(w.projectDir, `${IDS.audit}.jsonl`);
  const auditLines = fs.readFileSync(auditFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const c4 = claude(IDS.audit, w.repo);
  const origRecords = [
    ...auditLines,
    c4.use(at(BOUNDARY, 205), "toolu_audit_resume_cx", "Bash", { command: "codex exec 'audit child'" }),
    c4.result(at(BOUNDARY, 206), "toolu_audit_resume_cx", `session id: ${auditChildId}\nok`),
  ];
  fs.writeFileSync(auditFile, origRecords.map((r) => JSON.stringify(r)).join("\n") + "\n{corrupt json line\n");
  touch(auditFile);

  // 2) Healthy resume copy of the audit session copies those events (including auditChildId)
  //    AND spawns resumeOnlyChildId; even without copying the audit load itself, it joins the audit group.
  const auditResumeId = "44444444-2222-4111-8111-111111111111";
  const c4r = claude(auditResumeId, w.repo);
  const copiedWithoutAuditLoad = origRecords
    .filter((r) => !r.isMeta)
    .map((r) => ({ ...r, sessionId: auditResumeId }));
  const resumeFile = path.join(w.projectDir, `${auditResumeId}.jsonl`);
  jsonl(resumeFile, [
    ...copiedWithoutAuditLoad,
    c4r.load(at(BOUNDARY, 214), path.join(w.clone, "skills", "review"), "Resumed review body"),
    c4r.use(at(BOUNDARY, 215), "toolu_resume_only_cx", "Bash", { command: "codex exec 'resume child'" }),
    c4r.result(at(BOUNDARY, 216), "toolu_resume_only_cx", `session id: ${resumeOnlyChildId}\nok`),
    c4r.say(at(BOUNDARY, 217), "Audit resumed and finished."),
  ]);
  touch(resumeFile);

  const result = run(w.env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
  assert.equal(result.status, 0, result.stderr);
  const map = readJson(result.out.map);
  const report = readJson(result.out.collectReport);

  assert.equal(report.skipped.find((s) => s.file === auditFile)?.reason, "unparsable");
  assert.equal(byId(map, auditResumeId), undefined, "healthy resume copy of corrupted audit session must stay out of map");
  assert.equal(byId(map, auditChildId), undefined, "headless child printed in both corrupted audit and its resume copy must stay out of map");
  assert.equal(byId(map, resumeOnlyChildId), undefined, "headless child printed in resume copy of corrupted audit must stay out of map");
  assert.equal(byId(map, `agent-${IDS.auditAgent}`), undefined, "subagent of corrupted audit session must stay out of map");
});

test("MONO-1016 regression 3b: corrupted audit session and healthy resume copy that both carry the audit load count as one parent", (t) => {
  const w = world(t);
  const auditChildId = "66666666-7779-4111-8111-111111111111";
  writeHeadlessCodexReview(w, auditChildId, 205);

  const auditFile = path.join(w.projectDir, `${IDS.audit}.jsonl`);
  const auditLines = fs.readFileSync(auditFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const c4 = claude(IDS.audit, w.repo);
  const origRecords = [
    ...auditLines,
    c4.use(at(BOUNDARY, 205), "toolu_audit_r3_cx", "Bash", { command: "codex exec 'audit child'" }),
    c4.result(at(BOUNDARY, 206), "toolu_audit_r3_cx", `session id: ${auditChildId}\nok`),
  ];
  fs.writeFileSync(auditFile, origRecords.map((r) => JSON.stringify(r)).join("\n") + "\n{corrupt json line\n");
  touch(auditFile);

  const auditResumeId = "44444444-3333-4111-8111-111111111111";
  const c4r = claude(auditResumeId, w.repo);
  const resumeFile = path.join(w.projectDir, `${auditResumeId}.jsonl`);
  jsonl(resumeFile, [
    ...origRecords.map((r) => ({ ...r, sessionId: auditResumeId })),
    c4r.say(at(BOUNDARY, 210), "Audit resumed with audit load intact."),
  ]);
  touch(resumeFile);

  const result = run(w.env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
  assert.equal(result.status, 0, result.stderr);
  const map = readJson(result.out.map);
  const report = readJson(result.out.collectReport);

  assert.equal(report.skipped.find((s) => s.file === auditFile)?.reason, "unparsable");
  assert.equal(byId(map, auditResumeId), undefined);
  assert.equal(byId(map, auditChildId), undefined, "corrupted audit + healthy resume copy must not double-count parents");
});

test("MONO-1016 round-1 blocker 1: Codex fork with corrupted first session_meta and audit load does not merge with or exclude its healthy parent", (t) => {
  const w = world(t);
  const forkAuditChildId = "66666666-7780-4111-8111-111111111111";
  writeHeadlessCodexReview(w, forkAuditChildId, 705);

  const forkFile = path.join(w.home, ".codex", "sessions", "2026", "11", "22", `rollout-2026-11-22T14-00-00-${IDS.codexFork}.jsonl`);
  const auditSkill = path.join(w.repo, ".claude", "skills", "session-audit", "SKILL.md");
  const lines = fs.readFileSync(forkFile, "utf8").trim().split("\n");
  const f1 = codex(IDS.codexFork, { cwd: w.alpha, originator: "Codex Desktop", source: "vscode", forkedFrom: IDS.codexOwner });
  const extra = [
    f1.exec(at(BOUNDARY, 703), "call_f_audit", execCmd(`cat ${auditSkill}`)),
    f1.output(at(BOUNDARY, 703), "call_f_audit", ["# Session audit\n"]),
    f1.exec(at(BOUNDARY, 704), "call_f_child", execCmd("codex exec 'audit fork child'")),
    f1.output(at(BOUNDARY, 704), "call_f_child", [`session id: ${forkAuditChildId}\nok`]),
  ].map((record) => JSON.stringify(record));
  // Corrupt line 1 (the fork's own session_meta), leaving line 2 (the copied parent session_meta) intact.
  fs.writeFileSync(forkFile, ["{corrupt first session_meta", ...lines.slice(1), ...extra].join("\n") + "\n");
  touch(forkFile);

  const result = run(w.env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
  assert.equal(result.status, 0, result.stderr);
  const map = readJson(result.out.map);
  const report = readJson(result.out.collectReport);

  assert.equal(report.skipped.find((s) => s.file === forkFile)?.reason, "unparsable");
  assert.ok(byId(map, IDS.codexOwner), "healthy non-audit parent codexOwner must stay in map.json");
  assert.equal(byId(map, IDS.codexFork), undefined, "corrupted audit fork must stay out of map.json");
  assert.equal(byId(map, forkAuditChildId), undefined, "headless child of corrupted audit fork must stay out of map.json");
});

test("MONO-1016 round-1 blocker 2: links.parent.id points to the healthy resume parent present in map.json when original Claude file is corrupted", (t) => {
  const w = world(t);
  const ownerFile = path.join(w.projectDir, `${IDS.owner}.jsonl`);
  const ownerResumeFile = path.join(w.projectDir, `${IDS.ownerResume}.jsonl`);
  const ownerRecords = fs.readFileSync(ownerFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const resumeRecords = fs.readFileSync(ownerResumeFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));

  // Ensure BOTH the corrupted original and the healthy resume copy contain childWorker's UUID,
  // while the corrupted original has an earlier firstTs than the healthy resume copy.
  const childCall = ownerRecords.filter((r) => JSON.stringify(r).includes(IDS.childWorker) || JSON.stringify(r).includes("toolu_cx"));
  const updatedResume = [
    ...resumeRecords.slice(1),
    ...childCall.map((r) => ({ ...r, sessionId: IDS.ownerResume })),
  ];
  fs.writeFileSync(ownerFile, fs.readFileSync(ownerFile, "utf8") + "{corrupt json line\n");
  jsonl(ownerResumeFile, updatedResume);
  touch(ownerFile);
  touch(ownerResumeFile);

  const result = run(w.env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
  assert.equal(result.status, 0, result.stderr);
  const map = readJson(result.out.map);
  const report = readJson(result.out.collectReport);

  assert.equal(report.skipped.find((s) => s.file === ownerFile)?.reason, "unparsable");
  const healthyOwner = byId(map, IDS.ownerResume);
  assert.ok(healthyOwner, "healthy resume parent must be in map.json");
  assert.equal(healthyOwner.id, IDS.ownerResume);

  const child = byId(map, IDS.childWorker);
  assert.ok(child, "childWorker must remain in map.json");
  assert.deepEqual(child.links.parent, { id: IDS.ownerResume, via: "parent-output" }, "links.parent.id must point to the healthy parent in map.json, not the skipped original");
});

test("MONO-1016: unknown record type in corrupted out-of-window Codex fork parent still stops collect loudly", (t) => {
  const w = world(t);
  const parentFile = path.join(w.home, ".codex", "sessions", "2026", "11", "22", `rollout-2026-11-22T13-00-00-${IDS.codexOwner}.jsonl`);
  fs.appendFileSync(parentFile, `{corrupt json line\n${JSON.stringify({ timestamp: at(BOUNDARY, 603), type: "mystery-codex-record", payload: {} })}\n`);
  touch(parentFile, OLD);

  const result = run(w.env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
  assert.equal(result.status, 2);
  assert.match(result.err.error, /unknown session records \(1\)/);
  assert.match(result.err.problems[0], /unknown Codex record type "mystery-codex-record"/);
});

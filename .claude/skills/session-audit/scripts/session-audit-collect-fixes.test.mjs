// MONO-879: long sessions, large reports, three new Claude service record types,
// and the collect report of read sessions and skipped files.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { makePackRepo } from "../fixtures/pack.mjs";
import { BOUNDARY, IDS, NOW, at, buildWorld, claude, jsonl } from "../fixtures/sessions.mjs";
import { collectSources } from "./commands.mjs";
import { TagIndex, sharedConfig } from "./lib.mjs";
import { parseFile } from "./sessions.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "session-audit.mjs");
const AUDIT_SESSION = IDS.audit;
const LARGE_COUNT = 300_000;

function scratch(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "session-audit-mono-879-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(env, args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });
  const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
  return { status: result.status, out: parse(result.stdout), err: parse(result.stderr), stdout: result.stdout, stderr: result.stderr };
}

function writeStreamed(file, count, lineAt) {
  const fd = fs.openSync(file, "w");
  try {
    let chunk = "";
    for (let i = 0; i < count; i += 1) {
      chunk += lineAt(i);
      if (chunk.length >= 1 << 16) {
        fs.writeSync(fd, chunk);
        chunk = "";
      }
    }
    if (chunk) fs.writeSync(fd, chunk);
  } finally {
    fs.closeSync(fd);
  }
}

test("MONO-879: parseFile handles 300,000-event Claude and Codex sessions and empty/invalid timestamps", (t) => {
  const root = scratch(t);
  const repo = makePackRepo(path.join(root, "pack-repo"));
  const index = new TagIndex(repo);
  const config = sharedConfig();
  const minTs = "2026-11-20T01:02:03.000Z";
  const midTs = "2026-11-21T05:06:07.000Z";
  const maxTs = "2026-11-24T23:59:59.000Z";

  const claudeFile = path.join(root, "11111111-1111-4111-8111-111111111111.jsonl");
  writeStreamed(claudeFile, LARGE_COUNT, (i) => {
    const ts = i === 123_456 ? minTs : i === 234_567 ? maxTs : i === 5 ? "not-a-date" : midTs;
    return `{"type":"user","uuid":"u${i}","timestamp":"${ts}"}\n`;
  });
  const claudeProblems = [];
  const claudeStart = Date.now();
  const claudeInfo = parseFile({ file: claudeFile, profile: ".claude" }, "claude", index, config, claudeProblems);
  const claudeMs = Date.now() - claudeStart;
  assert.deepEqual(claudeProblems, []);
  assert.equal(claudeInfo.events.length, LARGE_COUNT);
  assert.equal(claudeInfo.firstTs, Date.parse(minTs));
  assert.equal(claudeInfo.lastTs, Date.parse(maxTs));
  assert.ok(claudeMs < 15_000, `Claude parseFile took ${claudeMs}ms`);

  const codexFile = path.join(root, "rollout-2026-11-21T00-00-00-22222222-2222-4222-8222-222222222222.jsonl");
  writeStreamed(codexFile, LARGE_COUNT, (i) => {
    const ts = i === 100_000 ? maxTs : i === 250_000 ? minTs : i === 7 ? "" : midTs;
    return `{"type":"response_item","timestamp":"${ts}","payload":{"type":"reasoning","id":"r${i}"}}\n`;
  });
  const codexProblems = [];
  const codexStart = Date.now();
  const codexInfo = parseFile({ file: codexFile, home: root }, "codex", index, config, codexProblems);
  const codexMs = Date.now() - codexStart;
  assert.deepEqual(codexProblems, []);
  assert.equal(codexInfo.events.length, LARGE_COUNT);
  assert.equal(codexInfo.firstTs, Date.parse(minTs));
  assert.equal(codexInfo.lastTs, Date.parse(maxTs));
  assert.ok(codexMs < 15_000, `Codex parseFile took ${codexMs}ms`);

  // Empty session and session with only unparsable timestamps give null.
  const emptyFile = path.join(root, "33333333-3333-4333-8333-333333333333.jsonl");
  fs.writeFileSync(emptyFile, "");
  const emptyInfo = parseFile({ file: emptyFile, profile: ".claude" }, "claude", index, config, []);
  assert.equal(emptyInfo.firstTs, null);
  assert.equal(emptyInfo.lastTs, null);

  const badTsFile = path.join(root, "44444444-4444-4444-8444-444444444444.jsonl");
  fs.writeFileSync(badTsFile, '{"type":"user","uuid":"b1","timestamp":"invalid"}\n{"type":"user","uuid":"b2","timestamp":null}\n');
  const badTsInfo = parseFile({ file: badTsFile, profile: ".claude" }, "claude", index, config, []);
  assert.equal(badTsInfo.firstTs, null);
  assert.equal(badTsInfo.lastTs, null);
});

test("MONO-879: collectSources finds max timestamp across 300,000 report stamps without stack overflow", (t) => {
  const root = scratch(t);
  const orchRoot = path.join(root, "orchestrator");
  const reportsDir = path.join(orchRoot, "alpha", "reports");
  fs.mkdirSync(reportsDir, { recursive: true });
  const reportFile = path.join(reportsDir, "huge-report.txt");
  const maxTs = "2026-11-24T19:45:00.000Z";
  writeStreamed(reportFile, LARGE_COUNT, (i) => (i === 150_000 ? `${maxTs}\n` : "2026-11-21T10:00Z\n"));
  const config = sharedConfig();
  const window = { start: BOUNDARY, end: NOW };
  const start = Date.now();
  const sources = collectSources(orchRoot, window, config, { HOME: root, MONO_WORKFLOW_STATE_ROOT: root });
  const elapsedMs = Date.now() - start;
  assert.equal(sources.reports.length, 1);
  assert.equal(sources.reports[0].path, reportFile);
  assert.equal(sources.reports[0].ts, maxTs);
  assert.ok(elapsedMs < 15_000, `collectSources took ${elapsedMs}ms`);
});

test("MONO-879: Claude session with api-request-route, agent-setting and denial-counts parses cleanly with identical events", (t) => {
  const root = scratch(t);
  const repo = makePackRepo(path.join(root, "pack-repo"));
  const index = new TagIndex(repo);
  const config = sharedConfig();
  const sessionId = "55555555-5555-4555-8555-555555555555";
  const c = claude(sessionId, path.join(root, "alpha"));
  const baseRecords = [
    c.user(at(BOUNDARY, 10), "Check the report."),
    c.say(at(BOUNDARY, 11), "Checked."),
  ];
  const serviceRecords = [
    { type: "api-request-route", provider: "anthropic", credential: "oauth", sessionId },
    { type: "agent-setting", agentSetting: "default", sessionId },
    { type: "denial-counts", sessionId, consecutive: 0, total: 2 },
  ];
  const plainFile = path.join(root, `${sessionId}.plain.jsonl`);
  const withServiceFile = path.join(root, `${sessionId}.jsonl`);
  jsonl(plainFile, baseRecords);
  jsonl(withServiceFile, [serviceRecords[0], baseRecords[0], serviceRecords[1], baseRecords[1], serviceRecords[2]]);

  const plainProblems = [];
  const plain = parseFile({ file: plainFile, profile: ".claude" }, "claude", index, config, plainProblems);
  assert.deepEqual(plainProblems, []);

  const serviceProblems = [];
  const withService = parseFile({ file: withServiceFile, profile: ".claude" }, "claude", index, config, serviceProblems);
  assert.deepEqual(serviceProblems, []);
  assert.equal(withService.events.length, plain.events.length);
  assert.deepEqual(withService.events.map((e) => e.key), plain.events.map((e) => e.key));
  assert.equal(withService.firstTs, plain.firstTs);
  assert.equal(withService.lastTs, plain.lastTs);
});

test("MONO-879: collect writes collect-report.json with read sessions and skipped files (compressed, unreadable, unparsable) and prints summary", (t) => {
  const root = scratch(t);
  const repo = makePackRepo(path.join(root, "pack-repo"));
  const built = buildWorld(root, { repo });
  const data = path.join(root, "data");
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, "config.json"), JSON.stringify({ runPrefixes: ["~/stands"] }));

  const touch = (file) => fs.utimesSync(file, new Date(NOW), new Date(NOW));

  // Compressed Codex session (.zst) inside the window.
  const codexZst = path.join(built.home, ".codex", "archived_sessions", "rollout-2026-11-24T10-00-00-66666666-6666-4666-8666-666666666666.jsonl.zst");
  fs.mkdirSync(path.dirname(codexZst), { recursive: true });
  fs.writeFileSync(codexZst, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]));
  touch(codexZst);

  // Compressed Claude session (.zst) inside the window.
  const claudeZst = path.join(built.projectDir, "66666666-7777-4666-8666-666666666666.jsonl.zst");
  fs.writeFileSync(claudeZst, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]));
  touch(claudeZst);

  // Unreadable Claude session file (chmod 000).
  const unreadable = path.join(built.projectDir, "77777777-7777-4777-8777-777777777777.jsonl");
  fs.writeFileSync(unreadable, '{"type":"user","uuid":"u1","timestamp":"2026-11-24T10:00:00.000Z"}\n');
  touch(unreadable);
  fs.chmodSync(unreadable, 0o000);
  t.after(() => { try { fs.chmodSync(unreadable, 0o600); } catch {} });

  // Unparsable Codex session file (corrupt JSON line).
  const unparsable = path.join(built.home, ".codex", "sessions", "2026", "11", "24", "rollout-2026-11-24T11-00-00-88888888-8888-4888-8888-888888888888.jsonl");
  fs.mkdirSync(path.dirname(unparsable), { recursive: true });
  fs.writeFileSync(unparsable, "{corrupt json line\n");
  touch(unparsable);

  const env = { PATH: process.env.PATH, HOME: built.home, SESSION_AUDIT_HOME: data, SESSION_AUDIT_REPO: repo };
  const result = run(env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.out, "stdout remains valid JSON");

  // Map is built for the remaining sessions with its exact existing keys.
  const map = JSON.parse(fs.readFileSync(result.out.map, "utf8"));
  assert.deepEqual(Object.keys(map).sort(), ["counters", "deferredTails", "passUuid", "queueLength", "schema", "sessions", "sources", "startedAt", "tags", "window"].sort());
  assert.equal(map.sessions.length, 12);

  // Separate collect report lives next to map.json.
  const reportFile = path.join(path.dirname(result.out.map), "collect-report.json");
  assert.equal(result.out.collectReport, reportFile);
  assert.ok(fs.existsSync(reportFile));
  const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));

  // Lists read sessions (every map session is present) and all 4 skipped files with reasons.
  const readIds = new Set(report.read.map((entry) => entry.id));
  for (const session of map.sessions) {
    assert.ok(readIds.has(session.id), `read list missing ${session.id}`);
  }
  const byFile = new Map(report.skipped.map((entry) => [entry.file, entry]));
  assert.equal(report.skipped.length, 4);
  assert.equal(byFile.get(codexZst)?.reason, "compressed");
  assert.match(byFile.get(codexZst)?.detail ?? "", /\.zst/);
  assert.equal(byFile.get(claudeZst)?.reason, "compressed");
  assert.equal(byFile.get(unreadable)?.reason, "unreadable");
  assert.equal(byFile.get(unparsable)?.reason, "unparsable");

  const expectedLine = `прочитано ${report.read.length}, пропущено ${report.skipped.length}`;
  assert.equal(report.summary, expectedLine);
  assert.equal(result.out.summary, expectedLine);
  assert.ok(result.stderr.includes(expectedLine), `stderr should contain "${expectedLine}", got: ${result.stderr}`);
});

test("MONO-879: unknown record type still stops collect loudly even when compressed or unreadable files exist", (t) => {
  const root = scratch(t);
  const repo = makePackRepo(path.join(root, "pack-repo"));
  const built = buildWorld(root, { repo });
  const data = path.join(root, "data");
  fs.mkdirSync(data, { recursive: true });
  const touch = (file) => fs.utimesSync(file, new Date(NOW), new Date(NOW));

  const zst = path.join(built.home, ".codex", "archived_sessions", "rollout-2026-11-24T10-00-00-99999999-1111-4999-8999-999999999999.jsonl.zst");
  fs.mkdirSync(path.dirname(zst), { recursive: true });
  fs.writeFileSync(zst, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]));
  touch(zst);

  const badRecordFile = path.join(built.projectDir, "99999999-2222-4999-8999-999999999999.jsonl");
  jsonl(badRecordFile, [
    { type: "user", uuid: "u-ok", timestamp: at(BOUNDARY, 5), message: { role: "user", content: "hi" } },
    { type: "mystery-record", timestamp: at(BOUNDARY, 6) },
  ]);
  touch(badRecordFile);

  const env = { PATH: process.env.PATH, HOME: built.home, SESSION_AUDIT_HOME: data, SESSION_AUDIT_REPO: repo };
  const result = run(env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
  assert.equal(result.status, 2);
  assert.match(result.err.error, /unknown session records \(1\)/);
  assert.deepEqual(result.err.problems, [`${badRecordFile}:2: unknown Claude record type "mystery-record"`]);
});

test("MONO-879 review fixes: non-string Read file_path never hides unknown record; corrupt audit session still excludes subagent; corrupt out-of-window fork parent keeps dedup and is reported", (t) => {
  // 1. Unknown record followed by Read with array file_path still stops collect loudly.
  {
    const root = scratch(t);
    const repo = makePackRepo(path.join(root, "pack-repo"));
    const built = buildWorld(root, { repo });
    const data = path.join(root, "data");
    fs.mkdirSync(data, { recursive: true });
    const badFile = path.join(built.projectDir, "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa.jsonl");
    const c = claude("aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa", built.alpha);
    jsonl(badFile, [
      c.load(at(BOUNDARY, 5), path.join(built.clone, "skills", "review"), "body"),
      { type: "mystery-record", timestamp: at(BOUNDARY, 6) },
      {
        type: "assistant", uuid: "u-read-use", timestamp: at(BOUNDARY, 7),
        message: { role: "assistant", content: [{ type: "tool_use", id: "tu-bad", name: "Read", input: { file_path: ["/not/a/string.md"] } }] },
      },
      {
        type: "user", uuid: "u-read-res", timestamp: at(BOUNDARY, 8),
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-bad", content: "1\ttext" }] },
      },
    ]);
    fs.utimesSync(badFile, new Date(NOW), new Date(NOW));
    const env = { PATH: process.env.PATH, HOME: built.home, SESSION_AUDIT_HOME: data, SESSION_AUDIT_REPO: repo };
    const result = run(env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
    assert.equal(result.status, 2);
    assert.match(result.err.error, /unknown session records \(1\)/);
    assert.deepEqual(result.err.problems, [`${badFile}:2: unknown Claude record type "mystery-record"`]);
  }

  // 2. Corrupt line in the audit session skips it as unparsable without leaking its subagent into map.json.
  {
    const root = scratch(t);
    const repo = makePackRepo(path.join(root, "pack-repo"));
    const built = buildWorld(root, { repo });
    const data = path.join(root, "data");
    fs.mkdirSync(data, { recursive: true });
    const auditFile = path.join(built.projectDir, `${AUDIT_SESSION}.jsonl`);
    fs.appendFileSync(auditFile, "{corrupt audit line\n");
    fs.utimesSync(auditFile, new Date(NOW), new Date(NOW));
    const env = { PATH: process.env.PATH, HOME: built.home, SESSION_AUDIT_HOME: data, SESSION_AUDIT_REPO: repo };
    const result = run(env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
    assert.equal(result.status, 0, result.stderr);
    const map = JSON.parse(fs.readFileSync(result.out.map, "utf8"));
    const report = JSON.parse(fs.readFileSync(result.out.collectReport, "utf8"));
    assert.equal(map.sessions.find((s) => s.id === `agent-${IDS.auditAgent}`), undefined, "audit subagent must stay excluded");
    assert.equal(report.skipped.find((s) => s.file === auditFile)?.reason, "unparsable");
  }

  // 3. Corrupt line in an out-of-window Codex fork parent preserves fork dedup and reports the parent as skipped.
  {
    const root = scratch(t);
    const repo = makePackRepo(path.join(root, "pack-repo"));
    const built = buildWorld(root, { repo });
    const data = path.join(root, "data");
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, "state.json"), JSON.stringify({ boundary: BOUNDARY, pending: null }));
    const parentFile = built.files.find((file) => file.includes(IDS.codexOwner));
    assert.ok(parentFile);
    fs.appendFileSync(parentFile, "{corrupt parent line\n");
    const beforeBoundary = new Date(Date.parse(BOUNDARY) - 60_000);
    fs.utimesSync(parentFile, beforeBoundary, beforeBoundary);
    const env = { PATH: process.env.PATH, HOME: built.home, SESSION_AUDIT_HOME: data, SESSION_AUDIT_REPO: repo };
    const result = run(env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
    assert.equal(result.status, 0, result.stderr);
    const map = JSON.parse(fs.readFileSync(result.out.map, "utf8"));
    const report = JSON.parse(fs.readFileSync(result.out.collectReport, "utf8"));
    const fork = map.sessions.find((s) => s.ids.includes(IDS.codexFork));
    assert.equal(fork.newEvents, 2, "fork dedup still strips the 4 parent copies");
    assert.equal(fork.forkCopiesSkipped, 4);
    assert.equal(report.skipped.find((s) => s.file === parentFile)?.reason, "unparsable");
  }

  // 4. Corrupt audit session mentioning a worker UUID alongside another parent does not exclude the worker;
  //    and a corrupt audit subagent does not exclude its non-audit parent session.
  {
    const root = scratch(t);
    const repo = makePackRepo(path.join(root, "pack-repo"));
    const built = buildWorld(root, { repo });
    const data = path.join(root, "data");
    fs.mkdirSync(data, { recursive: true });
    // Mention IDS.childWorker (whose real parent is IDS.owner) in the corrupt audit session's tool output.
    const auditFile = path.join(built.projectDir, `${AUDIT_SESSION}.jsonl`);
    const cAudit = claude(AUDIT_SESSION, built.alpha);
    fs.appendFileSync(auditFile, [
      JSON.stringify({
        ...cAudit.user(at(BOUNDARY, 90), "audit output"),
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-mention", content: `seen worker ${IDS.childWorker}` }] },
      }),
      "{corrupt audit tail",
    ].join("\n") + "\n");
    fs.utimesSync(auditFile, new Date(NOW), new Date(NOW));

    // Add a corrupt subagent that loaded session-audit under IDS.owner (a real non-audit session).
    const ownerSubDir = path.join(built.projectDir, IDS.owner, "subagents");
    fs.mkdirSync(ownerSubDir, { recursive: true });
    const cSub = claude(IDS.owner, built.alpha);
    const ownerAuditSub = path.join(ownerSubDir, "agent-subaudit123.jsonl");
    jsonl(ownerAuditSub, [
      { ...cSub.load(at(BOUNDARY, 91), path.join(built.alpha, ".claude", "skills", "session-audit"), "audit body"), isSidechain: true, agentId: "subaudit123" },
    ]);
    fs.appendFileSync(ownerAuditSub, "{corrupt subagent line\n");
    fs.writeFileSync(path.join(ownerSubDir, "agent-subaudit123.meta.json"), JSON.stringify({ agentType: "general-purpose" }));
    fs.utimesSync(ownerAuditSub, new Date(NOW), new Date(NOW));

    const env = { PATH: process.env.PATH, HOME: built.home, SESSION_AUDIT_HOME: data, SESSION_AUDIT_REPO: repo };
    const result = run(env, ["collect", "--session", AUDIT_SESSION, "--now", NOW]);
    assert.equal(result.status, 0, result.stderr);
    const map = JSON.parse(fs.readFileSync(result.out.map, "utf8"));
    assert.ok(map.sessions.find((s) => s.ids.includes(IDS.childWorker)), "childWorker stays in map when also printed by owner");
    assert.ok(map.sessions.find((s) => s.ids.includes(IDS.owner)), "owner stays in map when its subagent loaded session-audit and had a corrupt line");
    assert.equal(map.sessions.find((s) => s.id === `agent-${IDS.auditAgent}`), undefined, "real audit subagent stays excluded");
  }
});

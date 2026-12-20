// MONO-880: delivery measurement (`measure`) tests covering U1, U3, R9,
// UTC window bounds, interval union, raw Claude/Codex/.zst sessions,
// per-executor 5-minute wait goal, byte-for-byte cache reuse, and release verification.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import { makePackRepo } from "../fixtures/pack.mjs";
import {
  analyzeCheckSuites, classifyReleaseVerification, measure, parseRawSessionFiles,
  renderMeasurementSection,
} from "./measure.mjs";
import { renderReport } from "./publish.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "session-audit.mjs");

function scratch(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "session-audit-measure-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writeJsonl(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
}

function writeZstJsonl(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(text, "utf8")));
}

function makeGhStub(dir, responses) {
  const binDir = path.join(dir, "bin");
  const dataFile = path.join(dir, "gh-responses.json");
  fs.mkdirSync(binDir, { recursive: true });
  writeJson(dataFile, responses);
  const ghPath = path.join(binDir, "gh");
  fs.writeFileSync(ghPath, `#!/usr/bin/env node
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(${JSON.stringify(dataFile)}, "utf8"));
const args = process.argv.slice(2);
if (args[0] !== "api") { console.error("unexpected gh command:", args); process.exit(1); }
const endpoint = args[1];
if (!Object.prototype.hasOwnProperty.call(data, endpoint)) {
  console.error("missing stub endpoint:", endpoint);
  process.exit(1);
}
process.stdout.write(JSON.stringify(data[endpoint]));
`, { mode: 0o755 });
  return binDir;
}

function runCli(env, args) {
  const res = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });
  const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
  return { status: res.status, out: parse(res.stdout), err: parse(res.stderr), stdout: res.stdout, stderr: res.stderr };
}

test("MONO-880: measure computes 5 R9 metrics, U1 interval rules, CI readiness, multi-attempt, zst/resumed/dedup sessions, 5-min goal, and byte-for-byte cache", (t) => {
  const root = scratch(t);
  const repo = makePackRepo(path.join(root, "pack-repo"));
  const home = path.join(root, "home");
  const stateRoot = path.join(home, ".mono-agent-workflow");
  const orchProduct = path.join(stateRoot, "orchestrator", "mono-agent-workflow");
  const evidenceRoot = path.join(stateRoot, "evidence", "mono-agent-workflow");
  const dataRoot = path.join(root, "data");
  fs.mkdirSync(dataRoot, { recursive: true });

  const shaA1 = "a".repeat(40);
  const shaA2 = "b".repeat(40);
  const shaB1 = "c".repeat(40);
  const shaB2 = "d".repeat(40);
  const shaRedCi = "e".repeat(40);
  const shaBoundary = "f".repeat(40);

  // Pins for MONO-10 (2 attempts), MONO-11 (CI wait + fallback + red CI without receipt), MONO-12 (exact UTC boundary).
  writeJson(path.join(orchProduct, "dispatch", "MONO-10-a1", "pins.json"), {
    shipRepo: "example/mono", branch: "mono/mono-10", evidenceRoot, worktree: path.join(root, "wt", ".worktrees", "MONO-10"),
    thread_id: "11111111-1111-4111-8111-111111111111",
  });
  writeJson(path.join(orchProduct, "dispatch", "MONO-10-a2", "pins.json"), {
    shipRepo: "example/mono", branch: "mono/mono-10", evidenceRoot, worktree: path.join(root, "wt", ".worktrees", "MONO-10"),
    thread_id: "22222222-2222-4222-8222-222222222222",
  });
  writeJson(path.join(orchProduct, "dispatch", "MONO-11-a1", "pins.json"), {
    shipRepo: "example/mono", branch: "mono/mono-11", evidenceRoot, worktree: path.join(root, "wt", ".worktrees", "MONO-11"),
    thread_id: "33333333-3333-4333-8333-333333333333",
  });
  writeJson(path.join(orchProduct, "dispatch", "MONO-12-a1", "pins.json"), {
    shipRepo: "example/mono", branch: "mono/mono-12", evidenceRoot, worktree: path.join(root, "wt", ".worktrees", "MONO-12"),
  });

  // Verification log files with controlled mtimes for fallback rules.
  const verifLogFast = path.join(evidenceRoot, "verification", "fast.log");
  const verifLogLegacy = path.join(evidenceRoot, "verification", "legacy.log");
  fs.mkdirSync(path.dirname(verifLogFast), { recursive: true });
  fs.writeFileSync(verifLogFast, "ok\n");
  fs.utimesSync(verifLogFast, new Date("2026-12-13T10:50:00.000Z"), new Date("2026-12-13T10:50:00.000Z"));
  fs.writeFileSync(verifLogLegacy, "ok\n");
  fs.utimesSync(verifLogLegacy, new Date("2026-12-14T10:25:00.000Z"), new Date("2026-12-14T10:25:00.000Z"));

  // MONO-10 attempt 1 (retired collector log): round 1 host verified (review.spent=true, review.startedAt=10:20 -> 10m verify).
  const mono10A1Collector = path.join(orchProduct, "consumed", "MONO-10-a1", "retired", "reports", "MONO-10-collector-a1.log");
  fs.mkdirSync(path.dirname(mono10A1Collector), { recursive: true });
  fs.writeFileSync(mono10A1Collector, [
    "2026-12-13T10:00:00.000Z started",
    `2026-12-13T10:10:00.000Z admitted round 1 preflight-collect:${shaA1}:1`,
    `2026-12-13T10:12:00.000Z collection preflight-collect:${shaA1}:1 launch 1`,
    `2026-12-13T10:25:00.000Z round 1 preflight-collect:${shaA1}:1: done`,
  ].join("\n") + "\n");
  writeJson(path.join(evidenceRoot, "history", "rec-a1.json"), {
    receipt: {
      producer: "gate-review-v3",
      collectionId: `preflight-collect:${shaA1}:1`,
      head: shaA1,
      recordedAt: "2026-12-13T10:12:00.000Z",
      verification: { durationMs: 420_000, exitCode: 0, log: verifLogFast },
      review: { spent: true, startedAt: "2026-12-13T10:20:00.000Z", outcome: "not-converged", record: { rounds: [{ costs: [{ elapsedMs: 300_000 }] }] } },
    },
  });

  // MONO-10 attempt 2: round 1 reused/fast-path (review.spent=false, copied old review.startedAt 10:20 -> must use verifLogFast mtime 10:50 -> 10m verify).
  const mono10A2Collector = path.join(orchProduct, "reports", "MONO-10-collector-a2.log");
  fs.mkdirSync(path.dirname(mono10A2Collector), { recursive: true });
  fs.writeFileSync(mono10A2Collector, [
    "2026-12-13T10:30:00.000Z started",
    `2026-12-13T10:40:00.000Z admitted round 1 preflight-collect:${shaA2}:1`,
    `2026-12-13T10:55:00.000Z round 1 preflight-collect:${shaA2}:1: done`,
  ].join("\n") + "\n");
  writeJson(path.join(evidenceRoot, "history", "rec-a2.json"), {
    receipt: {
      producer: "gate-review-v3",
      collectionId: `preflight-collect:${shaA2}:1`,
      head: shaA2,
      recordedAt: "2026-12-13T10:41:00.000Z",
      verification: { durationMs: 480_000, exitCode: 0, log: verifLogFast },
      review: { spent: false, reusedFrom: "rec-a1", startedAt: "2026-12-13T10:20:00.000Z", outcome: "clean" },
    },
  });

  // MONO-11 attempt 1:
  //  - Red CI without admission/receipt: ci wait 10:05..10:10 (5m)
  //  - CI wait 10:12..10:20 (8m) overlapping with fallback admitted round 1 at 10:18..10:25 (verifLogLegacy mtime 10:25, legacy receipt without review.startedAt)
  //    Union of [10:12, 10:20] U [10:18, 10:25] = [10:12, 10:25] = 13m (NO double count of 10:18..10:20!).
  //  - Pure CI round 2: ci wait 10:30..10:34 (4m) + admitted 10:34..10:38 with source="ci".
  //  Total verification for MONO-11 = 5m + 13m + 4m = 22m = 1,320,000 ms!
  const mono11Collector = path.join(orchProduct, "reports", "MONO-11-collector-a1.log");
  fs.writeFileSync(mono11Collector, [
    "2026-12-14T10:00:00.000Z started",
    `2026-12-14T10:05:00.000Z ci wait start ${shaRedCi}`,
    `2026-12-14T10:10:00.000Z ci wait end ${shaRedCi} red`,
    `2026-12-14T10:12:00.000Z ci wait start ${shaB1}`,
    `2026-12-14T10:18:00.000Z admitted round 1 preflight-collect:${shaB1}:1`,
    `2026-12-14T10:20:00.000Z ci wait end ${shaB1} fallback`,
    `2026-12-14T10:28:00.000Z round 1 preflight-collect:${shaB1}:1: done`,
    `2026-12-14T10:30:00.000Z ci wait start ${shaB2}`,
    `2026-12-14T10:34:00.000Z ci wait end ${shaB2} green`,
    `2026-12-14T10:34:00.000Z admitted round 2 preflight-collect:${shaB2}:1`,
    `2026-12-14T10:38:00.000Z round 2 preflight-collect:${shaB2}:1: done`,
  ].join("\n") + "\n");
  writeJson(path.join(evidenceRoot, "history", "rec-b1.json"), {
    receipt: {
      producer: "gate-review-v3",
      collectionId: `preflight-collect:${shaB1}:1`,
      head: shaB1,
      recordedAt: "2026-12-14T10:18:00.000Z",
      verification: { source: "host", durationMs: 360_000, exitCode: 0, log: verifLogLegacy },
      review: { spent: true, outcome: "not-converged" }, // legacy: no review.startedAt
    },
  });
  writeJson(path.join(evidenceRoot, "history", "rec-b2.json"), {
    receipt: {
      producer: "gate-review-v3",
      collectionId: `preflight-collect:${shaB2}:1`,
      head: shaB2,
      recordedAt: "2026-12-14T10:34:00.000Z",
      verification: { source: "ci", durationMs: 240_000, exitCode: 0 },
      review: { spent: true, startedAt: "2026-12-14T10:34:05.000Z", outcome: "clean" },
    },
  });

  // Raw sessions:
  // 1) MONO-10 attempt 1: Compressed Codex .jsonl.zst session with cumulative resumed counters, duplicate id,
  //    unknown record type (ignored), and self-written polling inside round wait (10:10..10:25) with gaps < 5 min (2m, 2m -> VIOLATED).
  const codexZstFile = path.join(home, ".codex", "archived_sessions", "rollout-2026-12-13T10-00-00-11111111-1111-4111-8111-111111111111.jsonl.zst");
  writeZstJsonl(codexZstFile, [
    { type: "session_meta", timestamp: "2026-12-13T10:00:00.000Z", payload: { id: "11111111-1111-4111-8111-111111111111", cwd: path.join(root, "wt", ".worktrees", "MONO-10") } },
    { type: "brand_new_unknown_codex_record", timestamp: "2026-12-13T10:01:00.000Z", payload: {} },
    // Initial work call (1000 in, 800 cached)
    { id: "tc-1", type: "event_msg", timestamp: "2026-12-13T10:05:00.000Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100 }, last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100 } } } },
    // Duplicate of tc-1 (same id -> ignored!)
    { id: "tc-1", type: "event_msg", timestamp: "2026-12-13T10:05:00.000Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100 } } } },
    // Self-written poll at 10:12 (delta: 500 in, 400 cached) inside wait [10:10, 10:25]
    { id: "tc-2", type: "event_msg", timestamp: "2026-12-13T10:12:00.000Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1500, cached_input_tokens: 1200, output_tokens: 120 }, last_token_usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 20 } } } },
    // Self-written poll at 10:14 (delta: 500 in, 400 cached) -> 2m gap < 5m!
    { id: "tc-3", type: "event_msg", timestamp: "2026-12-13T10:14:00.000Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 2000, cached_input_tokens: 1600, output_tokens: 140 }, last_token_usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 20 } } } },
    // Result call right at 10:25 (delta: 400 in -> excluded from wait!)
    { id: "tc-4", type: "event_msg", timestamp: "2026-12-13T10:25:00.000Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 2400, cached_input_tokens: 1900, output_tokens: 180 }, last_token_usage: { input_tokens: 400, cached_input_tokens: 300, output_tokens: 40 } } } },
  ]);

  // 2) MONO-10 attempt 2: Claude session with duplicate message.id, unknown record type,
  //    clean wait-round with 1 call after 6 min (>= 5 min -> NOT violated), AND draft-exit CI wait (ship-pr.mjs ready) with 0 wakeups.
  const claudeDir = path.join(home, ".claude", "projects", "-work-mono");
  const claudeFile = path.join(claudeDir, "22222222-2222-4222-8222-222222222222.jsonl");
  writeJsonl(claudeFile, [
    { type: "unknown_future_claude_record", timestamp: "2026-12-13T10:31:00.000Z" },
    // Work call (100 + 200 + 700 = 1000 in, 700 cached) + duplicate smaller chunk with same message.id
    { type: "assistant", uuid: "c1a", sessionId: "22222222-2222-4222-8222-222222222222", cwd: path.join(root, "wt", ".worktrees", "MONO-10"), timestamp: "2026-12-13T10:35:00.000Z", message: { id: "msg_work", content: [{ type: "text", text: "coding" }], usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 } } },
    { type: "assistant", uuid: "c1b", sessionId: "22222222-2222-4222-8222-222222222222", timestamp: "2026-12-13T10:35:01.000Z", message: { id: "msg_work", content: [{ type: "text", text: "coding" }], usage: { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 700, output_tokens: 50 } } },
    // Wait-init call launching wait-round at 10:40:02 (excluded as wait-init!)
    { type: "assistant", uuid: "c2", sessionId: "22222222-2222-4222-8222-222222222222", timestamp: "2026-12-13T10:40:02.000Z", message: { id: "msg_init", content: [{ type: "tool_use", id: "tu_wait", name: "Bash", input: { command: "node scripts/delivery-state.mjs wait-round --request r.json" } }], usage: { input_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 450, output_tokens: 20 } } },
    // Single wakeup at 10:46:30 (6m28s after 10:40:02 -> >= 5 min -> goal MET! 300 in, 250 cached)
    { type: "assistant", uuid: "c3", sessionId: "22222222-2222-4222-8222-222222222222", timestamp: "2026-12-13T10:46:30.000Z", message: { id: "msg_poll6m", content: [{ type: "text", text: "still waiting" }], usage: { input_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 250, output_tokens: 10 } } },
    { type: "user", uuid: "c4", sessionId: "22222222-2222-4222-8222-222222222222", timestamp: "2026-12-13T10:55:00.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_wait", content: "done" }] } },
    // Draft-exit CI wait (ship-pr.mjs ready) from 10:56:00 to 11:02:00 with 0 wakeups -> goal MET!
    { type: "assistant", uuid: "c5", sessionId: "22222222-2222-4222-8222-222222222222", timestamp: "2026-12-13T10:56:00.000Z", message: { id: "msg_ready", content: [{ type: "tool_use", id: "tu_ready", name: "Bash", input: { command: "node scripts/ship-pr.mjs ready --pr 10" } }], usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 400, output_tokens: 20 } } },
    { type: "user", uuid: "c6", sessionId: "22222222-2222-4222-8222-222222222222", timestamp: "2026-12-13T11:02:00.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_ready", content: "ready" }] } },
  ]);

  // 3) Unreadable session file (chmod 000) linked to MONO-11 -> goes to skipped with reason, measure succeeds.
  const unreadableFile = path.join(claudeDir, "33333333-3333-4333-8333-333333333333.jsonl");
  writeJsonl(unreadableFile, [{ type: "user", timestamp: "2026-12-14T10:01:00.000Z" }]);
  fs.chmodSync(unreadableFile, 0o000);
  t.after(() => { try { fs.chmodSync(unreadableFile, 0o600); } catch {} });

  // Release verification records (U3):
  // - tree-env: red then green later on same tree -> environment failure
  // - tree-a: red with ["test-mac"] -> new distinct cause
  // - tree-b: red with ["test-mac"] -> repeat of tree-a
  writeJson(path.join(orchProduct, "landing", "release-verification", "tree-env.json"), {
    tree: "tree-env", commit: "111", command: "node", args: ["scripts/verify.mjs"],
    result: "green", failed: [], startedAt: "2026-12-15T12:00:00.000Z", finishedAt: "2026-12-15T12:10:00.000Z",
    history: [
      { tree: "tree-env", commit: "111", command: "node", args: ["scripts/verify.mjs"], result: "red", failed: ["flaky-check"], startedAt: "2026-12-15T11:00:00.000Z", finishedAt: "2026-12-15T11:10:00.000Z" },
    ],
  });
  writeJson(path.join(orchProduct, "landing", "release-verification", "tree-a.json"), {
    tree: "tree-a", commit: "222", command: "node", args: ["scripts/verify.mjs"],
    result: "red", failed: ["test-mac"], startedAt: "2026-12-16T10:00:00.000Z", finishedAt: "2026-12-16T10:05:00.000Z",
    history: [],
  });
  writeJson(path.join(orchProduct, "landing", "release-verification", "tree-b.json"), {
    tree: "tree-b", commit: "333", command: "node", args: ["scripts/verify.mjs"],
    result: "red", failed: ["test-mac"], startedAt: "2026-12-17T10:00:00.000Z", finishedAt: "2026-12-17T10:05:00.000Z",
    history: [],
  });

  // GitHub API stub responses:
  // Includes PRs before window (11.12 23:59:59Z), exact start (12.12 00:00:00Z), inside window, and after window (20.12 00:00:00Z).
  // Check suites for shaA1 include: queued app suite with 0 runs at push time (10:06:00Z), initial Actions suite (10:06:05Z..10:08:00Z),
  // second app suite (10:06:10Z..10:09:00Z), and a rerun of Actions (10:15:00Z..10:18:00Z -> separate!).
  const ghResponses = {
    "repos/example/mono/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1": [
      { number: 99, title: "After window (MONO-99)", head: { ref: "mono/mono-99", sha: "9".repeat(40) }, base: { ref: "main" }, created_at: "2026-12-19T23:00:00Z", updated_at: "2026-12-20T00:00:00Z", merged_at: "2026-12-20T00:00:00Z" },
      { number: 11, title: "CI fallback task (MONO-11)", head: { ref: "mono/mono-11", sha: shaB2 }, base: { ref: "main" }, created_at: "2026-12-14T10:00:00Z", updated_at: "2026-12-14T11:00:00Z", merged_at: "2026-12-14T11:00:00Z" },
      { number: 10, title: "Two attempts task (MONO-10)", head: { ref: "mono/mono-10", sha: shaA2 }, base: { ref: "main" }, created_at: "2026-12-13T10:00:00Z", updated_at: "2026-12-13T12:00:00Z", merged_at: "2026-12-13T12:00:00Z" },
      { number: 12, title: "Boundary start (MONO-12)", head: { ref: "mono/mono-12", sha: shaBoundary }, base: { ref: "main" }, created_at: "2026-12-11T23:30:00Z", updated_at: "2026-12-12T00:00:00Z", merged_at: "2026-12-12T00:00:00Z" },
      { number: 9, title: "Before window (MONO-9)", head: { ref: "mono/mono-9", sha: "8".repeat(40) }, base: { ref: "main" }, created_at: "2026-12-11T22:00:00Z", updated_at: "2026-12-11T23:59:59Z", merged_at: "2026-12-11T23:59:59Z" },
    ],
    [`repos/example/mono/commits/${shaA1}/check-suites?per_page=100&page=1`]: {
      total_count: 4,
      check_suites: [
        { id: 1, app: { slug: "empty-app" }, head_sha: shaA1, status: "queued", conclusion: null, created_at: "2026-12-13T10:06:00Z", updated_at: "2026-12-13T10:06:00Z", latest_check_runs_count: 0, rerequestable: false },
        { id: 2, app: { slug: "github-actions" }, head_sha: shaA1, status: "completed", conclusion: "failure", created_at: "2026-12-13T10:06:05Z", updated_at: "2026-12-13T10:08:00Z", latest_check_runs_count: 3, rerequestable: true },
        { id: 3, app: { slug: "other-bot" }, head_sha: shaA1, status: "completed", conclusion: "success", created_at: "2026-12-13T10:06:10Z", updated_at: "2026-12-13T10:09:00Z", latest_check_runs_count: 1, rerequestable: false },
        { id: 4, app: { slug: "github-actions" }, head_sha: shaA1, status: "completed", conclusion: "success", created_at: "2026-12-13T10:15:00Z", updated_at: "2026-12-13T10:18:00Z", latest_check_runs_count: 3, rerequestable: true },
      ],
    },
    [`repos/example/mono/commits/${shaA2}/check-suites?per_page=100&page=1`]: { total_count: 0, check_suites: [] },
    [`repos/example/mono/commits/${shaB1}/check-suites?per_page=100&page=1`]: { total_count: 0, check_suites: [] },
    [`repos/example/mono/commits/${shaB2}/check-suites?per_page=100&page=1`]: { total_count: 0, check_suites: [] },
    [`repos/example/mono/commits/${shaRedCi}/check-suites?per_page=100&page=1`]: { total_count: 0, check_suites: [] },
    [`repos/example/mono/commits/${shaBoundary}/check-suites?per_page=100&page=1`]: { total_count: 0, check_suites: [] },
  };
  const ghBin = makeGhStub(root, ghResponses);
  const env = {
    PATH: `${ghBin}:${process.env.PATH}`,
    HOME: home,
    MONO_WORKFLOW_STATE_ROOT: stateRoot,
    SESSION_AUDIT_HOME: dataRoot,
    SESSION_AUDIT_REPO: repo,
  };

  // Run 1 via CLI with --compare
  const first = runCli(env, ["measure", "--product", "Mono", "--from", "2026-12-12", "--to", "2026-12-19", "--compare"]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.out.fromCache, false);
  const report = first.out.report;

  // UTC boundary filtering: MONO-10, MONO-11, MONO-12 included; MONO-9 and MONO-99 excluded.
  assert.deepEqual(report.tasks.map((task) => task.issue), ["MONO-10", "MONO-11", "MONO-12"]);
  assert.equal(report.mergedTasks, 3);

  // MONO-10: two attempts [1, 2], first launch 10:00 -> merge 12:00 = 120 min (7,200,000 ms).
  // Round 1 (review.startedAt = 10:20 - 10:10 = 10m), Round 2 (reused review, spent=false -> verifLogFast 10:50 - 10:40 = 10m).
  const t10 = report.tasks.find((x) => x.issue === "MONO-10");
  assert.deepEqual(t10.attempts, [1, 2]);
  assert.equal(t10.launchToMergeMs, 120 * 60_000);
  assert.equal(t10.verificationAndCiMs, 20 * 60_000);
  assert.equal(t10.rounds[0].rule, "review.startedAt");
  assert.equal(t10.rounds[1].rule, "verification.log");

  // MONO-11: launch 10:00 -> merge 11:00 = 60 min; union verification = 5m (red CI) + 13m (CI 10:12..10:20 U fallback 10:18..10:25) + 4m (green CI) = 22m.
  const t11 = report.tasks.find((x) => x.issue === "MONO-11");
  assert.equal(t11.launchToMergeMs, 60 * 60_000);
  assert.equal(t11.verificationAndCiMs, 22 * 60_000);
  assert.equal(t11.rounds[0].rule, "verification.log");
  assert.equal(t11.rounds[1].source, "ci");

  // Tokens: Codex (zst, cumulative deltas, dedup) = 2400 in (1900 cached), wait = 500 + 500 = 1000 (tc-4 at 10:25 excluded).
  // Claude (dedup msg_work) = 1000 + 500 (init) + 300 (poll6m) + 500 (ready) = 2300 in (700+450+250+400 = 1800 cached), wait = 300.
  assert.equal(t10.inputTokens, 4700);
  assert.equal(t10.cachedTokens, 3700);
  assert.equal(t10.waitInputTokens, 1300);
  assert.equal(report.metrics.cacheShare, Math.round((3700 / 4700) * 10000) / 10000);
  assert.equal(report.metrics.waitInputTokenShare.ratio, Math.round((1300 / 4700) * 10000) / 10000);

  // Per-executor 5-minute goal:
  // codex: 1 wait, gaps [2m, 2m] -> violated (1/1 = 1.0).
  // claude: 2 waits (round wait with 1 call at 6m28s; draft-exit wait with 0 calls) -> violated 0/2 = 0.
  assert.equal(report.executors.codex.waitsTotal, 1);
  assert.equal(report.executors.codex.waitsViolated, 1);
  assert.equal(report.executors.codex.violatedFiveMinShare, 1);
  assert.deepEqual(report.executors.codex.callGapsMs.min, 2 * 60_000);
  assert.equal(report.executors.claude.waitsTotal, 2);
  assert.equal(report.executors.claude.waitsViolated, 0);
  assert.equal(report.executors.claude.violatedFiveMinShare, 0);

  // CI readiness on shaA1: push 10:06:00Z, first 10:08:00Z (2m), last 10:09:00Z (3m), round admitted 10:10:00Z (gap +1m), rerun 1 (3m).
  assert.equal(report.metrics.ciReadinessMs.firstConclusionMedian, 2 * 60_000);
  assert.equal(report.metrics.ciReadinessMs.lastConclusionMedian, 3 * 60_000);
  assert.equal(report.metrics.ciReadinessMs.gapToRoundRequestMedian, 1 * 60_000);
  assert.equal(report.metrics.ciReadinessMs.rerunsCount, 1);
  assert.equal(report.metrics.ciReadinessMs.rerunsDurationMedian, 3 * 60_000);

  // Unreadable session file is recorded in skipped.
  assert.ok(report.skipped.some((s) => s.file === unreadableFile && s.reason === "unreadable"));

  // Release verification stop reasons: 1 environment, 1 distinct new, 1 repeat.
  assert.equal(report.releaseVerification.environment, 1);
  assert.equal(report.releaseVerification.distinct, 1);
  assert.equal(report.releaseVerification.repeat, 1);
  assert.equal(report.releaseVerification.green, 1);

  // Reference comparison names the 01-14.12.2026 numbers and what was missing.
  assert.equal(report.referenceComparison.reference.mergedTasks, 79);
  assert.ok(report.referenceComparison.missingInReference.length >= 2);
  assert.match(first.out.section, /Сверка с разбором 01–14\.12\.2026/);
  assert.match(first.out.section, /Чего не было в отчёте/);

  // Snapshot exact bytes of report.json and section.md.
  const firstReportBytes = fs.readFileSync(first.out.reportFile);
  const firstSectionBytes = fs.readFileSync(first.out.sectionFile);

  // Mutate and delete raw session files, AND break the gh stub to prove cached observations are reused!
  fs.writeFileSync(claudeFile, "{mutated\n");
  fs.rmSync(codexZstFile);
  fs.rmSync(path.join(root, "gh-responses.json"));

  const second = runCli(env, ["measure", "--product", "Mono", "--from", "2026-12-12", "--to", "2026-12-19", "--compare"]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.out.fromCache, true);
  assert.equal(Buffer.compare(fs.readFileSync(second.out.reportFile), firstReportBytes), 0, "report.json must be byte-for-byte identical on rerun");
  assert.equal(Buffer.compare(fs.readFileSync(second.out.sectionFile), firstSectionBytes), 0, "section.md must be byte-for-byte identical on rerun");
});

test("MONO-880: release verification says 'записей нет' when absent; products (Whispr/Zeni) stay isolated; weekly report embeds measurement section", (t) => {
  const root = scratch(t);
  const repo = makePackRepo(path.join(root, "pack-repo"));
  const home = path.join(root, "home");
  const stateRoot = path.join(home, ".mono-agent-workflow");
  const dataRoot = path.join(root, "data");
  fs.mkdirSync(path.join(stateRoot, "orchestrator", "whispr"), { recursive: true });
  fs.mkdirSync(path.join(stateRoot, "orchestrator", "zeni"), { recursive: true });
  fs.mkdirSync(dataRoot, { recursive: true });

  const env = { PATH: process.env.PATH, HOME: home, MONO_WORKFLOW_STATE_ROOT: stateRoot, SESSION_AUDIT_HOME: dataRoot, SESSION_AUDIT_REPO: repo };

  const whispr = measure({
    env,
    product: "Whispr",
    from: "2026-12-12",
    to: "2026-12-19",
    repo: "example/whispr",
    compare: true,
    ghJson: () => [],
  });
  const zeni = measure({
    env,
    product: "Zeni",
    from: "2026-12-12",
    to: "2026-12-19",
    repo: "example/zeni",
    compare: true,
    ghJson: () => [],
  });

  assert.equal(whispr.productDir, "whispr");
  assert.equal(zeni.productDir, "zeni");
  assert.notEqual(whispr.reportFile, zeni.reportFile);
  assert.equal(whispr.report.releaseVerification.text, "записей нет");
  assert.match(whispr.section, /Причины остановки выпуска: записей нет\./);
  assert.equal(whispr.report.referenceComparison.reference.mergedTasks, 49);
  assert.equal(zeni.report.referenceComparison.reference.mergedTasks, 9);

  // Weekly report embeds the measurement section cleanly without altering existing reports when omitted.
  const map = {
    window: { start: "2026-12-12T00:00:00.000Z", end: "2026-12-19T23:59:59.999Z" },
    counters: { sessions: 0, byProduct: {}, byKind: {}, byVersion: {} },
    sessions: [],
  };
  const withSection = renderReport({
    passUuid: "p-1", map, findings: [], selection: { triage: [], queued: [], rows: [] },
    signals: { order: [], signals: [] }, opened: { signals: [], sessions: [] }, checks: { dropped: [] },
    measurements: [renderMeasurementSection(whispr.report)],
  });
  assert.match(withSection, /## Замер доставки: Whispr/);
  assert.match(withSection, /Причины остановки выпуска: записей нет\./);

  const withoutSection = renderReport({
    passUuid: "p-1", map, findings: [], selection: { triage: [], queued: [], rows: [] },
    signals: { order: [], signals: [] }, opened: { signals: [], sessions: [] }, checks: { dropped: [] },
  });
  assert.doesNotMatch(withoutSection, /Замер доставки/);
});

test("MONO-880: unit checks for corrupt .zst, Codex token_usage_record dedup, check suites edge cases, and release classification", (t) => {
  const root = scratch(t);
  // Corrupt .zst -> skipped as unreadable
  const badZst = path.join(root, "bad.jsonl.zst");
  fs.writeFileSync(badZst, Buffer.from("not-valid-zstd"));
  const skipped = [];
  const resBad = parseRawSessionFiles([badZst], "codex", skipped);
  assert.equal(resBad.validFiles, 0);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].reason, "unreadable");

  // Codex token_usage_record deduplicates by response_id and ignores token_count when token_usage_record is present.
  const turFile = path.join(root, "tur.jsonl");
  writeJsonl(turFile, [
    { type: "token_usage_record", timestamp: "2026-12-13T10:00:00.000Z", payload: { response_id: "resp-1", usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 50 } } },
    { type: "token_usage_record", timestamp: "2026-12-13T10:00:01.000Z", payload: { response_id: "resp-1", usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 50 } } },
    { type: "event_msg", timestamp: "2026-12-13T10:00:02.000Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 400, output_tokens: 50 } } } },
  ]);
  const resTur = parseRawSessionFiles([turFile], "codex", []);
  assert.equal(resTur.inputTokens, 500);
  assert.equal(resTur.calls.length, 1);

  // Check suites with only queued app suites (0 runs) return null conclusions.
  const queuedOnly = analyzeCheckSuites([
    { id: 1, appSlug: "app", status: "queued", conclusion: null, createdAt: "2026-12-13T10:00:00Z", updatedAt: "2026-12-13T10:00:00Z", latestCheckRunsCount: 0 },
  ]);
  assert.equal(queuedOnly.firstConclusionMs, null);
  assert.equal(queuedOnly.lastConclusionMs, null);

  // Empty release verification gives 'записей нет'.
  assert.equal(classifyReleaseVerification([], { start: "2026-12-12T00:00:00.000Z", end: "2026-12-19T23:59:59.999Z" }).text, "записей нет");

  // Multi-file resumed Codex session carries cumulative counters across files without double-counting.
  const resume1 = path.join(root, "rollout-2026-12-13T09-00-00-44444444-4444-4444-8444-444444444444.jsonl");
  const resume2 = path.join(root, "rollout-2026-12-13T10-00-00-44444444-4444-4444-8444-444444444444.jsonl");
  writeJsonl(resume1, [
    { type: "event_msg", timestamp: "2026-12-13T09:05:00.000Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 }, last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 } } } },
  ]);
  writeJsonl(resume2, [
    // Exact duplicate cumulative snapshot right after resume -> 0 delta
    { type: "event_msg", timestamp: "2026-12-13T10:00:00.000Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 } } } },
    // Next call after resume -> delta 600 in, 500 cached, 30 out (total across both files = 1600, NOT 2600)
    { type: "event_msg", timestamp: "2026-12-13T10:05:00.000Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1600, cached_input_tokens: 1300, output_tokens: 80 }, last_token_usage: { input_tokens: 600, cached_input_tokens: 500, output_tokens: 30 } } } },
  ]);
  const resResume = parseRawSessionFiles([resume2, resume1], "codex", []);
  assert.equal(resResume.inputTokens, 1600);
  assert.equal(resResume.cachedTokens, 1300);
  assert.equal(resResume.calls.length, 2);

  // Corrupt single-line JSONL without trailing newline goes to skipped as unparsable.
  const noNlCorrupt = path.join(root, "corrupt-no-nl.jsonl");
  fs.writeFileSync(noNlCorrupt, "{broken-json");
  const skippedCorrupt = [];
  const resCorrupt = parseRawSessionFiles([noNlCorrupt], "claude", skippedCorrupt);
  assert.equal(resCorrupt.validFiles, 0);
  assert.equal(skippedCorrupt.length, 1);
  assert.equal(skippedCorrupt[0].reason, "unparsable");

  // Pre-window red release verification marks an in-window red run with the same failed checks as a repeat.
  const rv = classifyReleaseVerification([
    { tree: "t-old", timeline: [{ tree: "t-old", commit: "000", result: "red", failed: ["suite-x"], finishedAt: "2026-12-10T10:00:00.000Z" }] },
    { tree: "t-new", timeline: [{ tree: "t-new", commit: "111", result: "red", failed: ["suite-x"], finishedAt: "2026-12-13T10:00:00.000Z" }] },
  ], { start: "2026-12-12T00:00:00.000Z", end: "2026-12-19T23:59:59.999Z" });
  assert.equal(rv.repeat, 1);
  assert.equal(rv.distinct, 0);
});

test("MONO-880: regressions for resumed Codex thread, second Actions workflow, post-merge owner session, mono.launch, Process running wait, and plan integration", (t) => {
  const root = scratch(t);

  // 1. Resumed Codex worker log on the same thread_id: cumulative 1000 -> 1600 must total 1600, not 2600.
  const resumedLog = path.join(root, "resumed-worker.jsonl");
  writeJsonl(resumedLog, [
    { type: "thread.started", thread_id: "thr-same", timestamp: "2026-12-13T10:00:00.000Z" },
    { type: "turn.completed", timestamp: "2026-12-13T10:05:00.000Z", usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 } },
    { type: "thread.started", thread_id: "thr-same", timestamp: "2026-12-13T10:10:00.000Z" },
    { type: "turn.completed", timestamp: "2026-12-13T10:15:00.000Z", usage: { input_tokens: 1600, cached_input_tokens: 1300, output_tokens: 80 } },
  ]);
  const resSame = parseRawSessionFiles([resumedLog], "codex", []);
  assert.equal(resSame.inputTokens, 1600);
  assert.equal(resSame.cachedTokens, 1300);

  // 2. Second independent GitHub Actions workflow starting after first completes is NOT a rerun (8 min, not 2 min),
  //    including two independent runs of the SAME workflowId when runAttempt === 1.
  const twoWorkflows = analyzeCheckSuites([
    { id: 10, appSlug: "github-actions", status: "completed", conclusion: "success", createdAt: "2026-12-13T10:00:00Z", updatedAt: "2026-12-13T10:02:00Z", latestCheckRunsCount: 3 },
    { id: 11, appSlug: "github-actions", status: "completed", conclusion: "success", createdAt: "2026-12-13T10:03:00Z", updatedAt: "2026-12-13T10:08:00Z", latestCheckRunsCount: 1 },
  ]);
  assert.equal(twoWorkflows.firstConclusionMs, 2 * 60_000);
  assert.equal(twoWorkflows.lastConclusionMs, 8 * 60_000);
  assert.equal(twoWorkflows.reruns.length, 0);

  const sameWfAttemptOne = analyzeCheckSuites([
    { id: 20, appSlug: "github-actions", workflowId: 500, runAttempt: 1, status: "completed", conclusion: "success", createdAt: "2026-12-13T10:00:00Z", updatedAt: "2026-12-13T10:02:00Z", latestCheckRunsCount: 3 },
    { id: 21, appSlug: "github-actions", workflowId: 500, runAttempt: 1, status: "completed", conclusion: "success", createdAt: "2026-12-13T10:03:00Z", updatedAt: "2026-12-13T10:08:00Z", latestCheckRunsCount: 3 },
  ]);
  assert.equal(sameWfAttemptOne.firstConclusionMs, 2 * 60_000);
  assert.equal(sameWfAttemptOne.lastConclusionMs, 8 * 60_000);
  assert.equal(sameWfAttemptOne.reruns.length, 0);

  // 3, 4, 5 & 6 end-to-end: mono.launch (10:00 -> 10:20 = 20m), post-merge owner session excluded (100 not 1000),
  // Codex `Process running` keeps draft-exit wait open across 2m CI polls, and `plan` embeds the measurement section.
  const repo = makePackRepo(path.join(root, "pack-repo"));
  const home = path.join(root, "home");
  const stateRoot = path.join(home, ".mono-agent-workflow");
  const orchProduct = path.join(stateRoot, "orchestrator", "mono-agent-workflow");
  const dataRoot = path.join(root, "data");
  const worktree = path.join(root, "wt", ".worktrees", "MONO-20");
  const sha = "a".repeat(40);
  const workerSid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const ownerSid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  writeJson(path.join(orchProduct, "dispatch", "MONO-20-a1", "pins.json"), {
    shipRepo: "example/mono", branch: "mono/mono-20", worktree, thread_id: workerSid,
  });
  // Worker log has mono.launch at 10:00:00Z while raw session starts at 10:01:00Z; merge at 10:20:00Z => 20m.
  writeJsonl(path.join(orchProduct, "logs", "MONO-20-mono-deliver-a1.jsonl"), [
    { type: "mono.launch", timestamp: "2026-12-13T10:00:00.000Z", issue: "MONO-20", attempt: 1 },
    { type: "thread.started", thread_id: workerSid, timestamp: "2026-12-13T10:00:05.000Z" },
  ]);
  // Worker raw Codex session: total 100 tokens, starts at 10:01, calls `ship-pr.mjs ready` at 10:10 -> `Process running`,
  // polls CI at 10:12 (30 tokens) and `write_stdin` finishes at 10:14 (20 tokens), final result at 10:14:10 (10 tokens).
  writeJsonl(path.join(home, ".codex", "sessions", `rollout-2026-12-13T10-01-00-${workerSid}.jsonl`), [
    { type: "session_meta", timestamp: "2026-12-13T10:01:00.000Z", payload: { id: workerSid, cwd: worktree, originator: "codex_exec", source: "exec" } },
    { id: "r1", type: "event_msg", timestamp: "2026-12-13T10:10:00.000Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 40, cached_input_tokens: 30, output_tokens: 5 }, last_token_usage: { input_tokens: 40, cached_input_tokens: 30, output_tokens: 5 } } } },
    { type: "response_item", timestamp: "2026-12-13T10:10:00.000Z", payload: { type: "function_call", name: "exec_command", call_id: "c1", arguments: JSON.stringify({ cmd: "node scripts/ship-pr.mjs ready --pr 20" }) } },
    { type: "response_item", timestamp: "2026-12-13T10:10:10.000Z", payload: { type: "function_call_output", call_id: "c1", output: "Wall time: 10s\nProcess running with session ID 777\nwaiting..." } },
    // Unrelated PTY session 999 finishing via write_stdin must NOT close wait session 777!
    { type: "response_item", timestamp: "2026-12-13T10:10:20.000Z", payload: { type: "function_call", name: "write_stdin", call_id: "c_other", arguments: JSON.stringify({ session_id: 999, chars: "" }) } },
    { type: "response_item", timestamp: "2026-12-13T10:10:21.000Z", payload: { type: "function_call_output", call_id: "c_other", output: "Process exited with code 0\nother done" } },
    { id: "r2", type: "event_msg", timestamp: "2026-12-13T10:12:00.000Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 70, cached_input_tokens: 55, output_tokens: 8 }, last_token_usage: { input_tokens: 30, cached_input_tokens: 25, output_tokens: 3 } } } },
    { type: "response_item", timestamp: "2026-12-13T10:12:00.000Z", payload: { type: "function_call", name: "exec_command", call_id: "c2", arguments: JSON.stringify({ cmd: "gh pr checks 20" }) } },
    { type: "response_item", timestamp: "2026-12-13T10:12:02.000Z", payload: { type: "function_call_output", call_id: "c2", output: "validate pending" } },
    { id: "r3", type: "event_msg", timestamp: "2026-12-13T10:14:00.000Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 90, cached_input_tokens: 70, output_tokens: 10 }, last_token_usage: { input_tokens: 20, cached_input_tokens: 15, output_tokens: 2 } } } },
    { type: "response_item", timestamp: "2026-12-13T10:14:00.000Z", payload: { type: "function_call", name: "write_stdin", call_id: "c3", arguments: JSON.stringify({ session_id: 777, chars: "" }) } },
    { type: "response_item", timestamp: "2026-12-13T10:14:02.000Z", payload: { type: "function_call_output", call_id: "c3", output: "Process exited with code 0\nready" } },
    { id: "r4", type: "event_msg", timestamp: "2026-12-13T10:14:10.000Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 78, output_tokens: 12 }, last_token_usage: { input_tokens: 10, cached_input_tokens: 8, output_tokens: 2 } } } },
  ]);
  // Owner session in the SAME worktree AFTER merge (10:30:00Z, 900 tokens) -> must be EXCLUDED!
  writeJsonl(path.join(home, ".claude", "projects", "-wt-mono", `${ownerSid}.jsonl`), [
    { type: "assistant", uuid: "o1", sessionId: ownerSid, cwd: worktree, entrypoint: "cli", timestamp: "2026-12-13T10:30:00.000Z", message: { id: "msg_owner", content: [{ type: "text", text: "post-merge check" }], usage: { input_tokens: 900, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 50 } } },
  ]);

  const ghBin = makeGhStub(root, {
    "repos/example/mono/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1": [
      { number: 20, title: "Fix (MONO-20)", head: { ref: "mono/mono-20", sha }, base: { ref: "main" }, created_at: "2026-12-13T10:05:00Z", updated_at: "2026-12-13T10:20:00Z", merged_at: "2026-12-13T10:20:00Z" },
    ],
    [`repos/example/mono/commits/${sha}/check-suites?per_page=100&page=1`]: { total_count: 0, check_suites: [] },
  });
  const env = {
    PATH: `${ghBin}:${process.env.PATH}`,
    HOME: home,
    MONO_WORKFLOW_STATE_ROOT: stateRoot,
    SESSION_AUDIT_HOME: dataRoot,
    SESSION_AUDIT_REPO: repo,
  };

  const measured = runCli(env, ["measure", "--product", "Mono", "--from", "2026-12-12", "--to", "2026-12-19", "--compare"]);
  assert.equal(measured.status, 0, measured.stderr);
  const task = measured.out.report.tasks[0];
  // Blocker 4: mono.launch at 10:00 -> merge 10:20 = 20m (not 19m from 10:01 raw session)
  assert.equal(task.launchToMergeMs, 20 * 60_000);
  // Blocker 3: owner post-merge session (900 tokens) excluded -> total 100 (not 1000)
  assert.equal(task.inputTokens, 100);
  // Blocker 5: Process running kept draft-exit wait [10:10:00, 10:14:02] open -> 30 + 20 = 50 wait tokens, 1 violated wait (gaps 2m, 2m)
  assert.equal(task.waitInputTokens, 50);
  assert.equal(measured.out.report.executors.codex.waitsTotal, 1);
  assert.equal(measured.out.report.executors.codex.waitsViolated, 1);
  assert.deepEqual(measured.out.report.executors.codex.callGapsMs.min, 2 * 60_000);

  // Blocker 6: standard `plan` automatically loads saved measurements for the pass window and embeds them (passing guardText!).
  const callerSession = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  fs.writeFileSync(path.join(orchProduct, "ledger.md"), "- 2026-12-13T10:00:00Z MONO-20 DISPATCHED\n");
  writeJson(path.join(dataRoot, "config.json"), { reportTeam: "MONO", triageTeam: "MONO" });
  const collected = runCli(env, ["collect", "--session", callerSession, "--now", "2026-12-19T12:00:00.000Z"]);
  assert.equal(collected.status, 0, collected.stderr);
  assert.ok(collected.out.passUuid, `expected passUuid, got: ${collected.stdout}`);
  const passDir = path.join(dataRoot, "runs", collected.out.passUuid);
  writeJson(path.join(passDir, "signals.json"), { order: [], signals: [] });
  writeJson(path.join(passDir, "findings.json"), { findings: [] });
  writeJson(path.join(passDir, "selection.json"), { triage: [], queued: [], rows: [], carried: [] });
  const planned = runCli(env, ["plan", "--session", callerSession]);
  assert.equal(planned.status, 0, planned.stderr);
  const planDoc = JSON.parse(fs.readFileSync(planned.out.plan, "utf8"));
  const reportOp = planDoc.ops.find((op) => op.key === "report");
  assert.ok(reportOp, "report op must exist in plan");
  assert.match(reportOp.body, /## Замер доставки: Mono/);
  assert.match(reportOp.body, /Сверка с разбором 01–14\.12\.2026/);

  // Adjacent previous-week measurement whose end equals the current pass's start must NOT be included in `plan`.
  const prevOnlyData = path.join(root, "data-prev-only");
  fs.mkdirSync(prevOnlyData, { recursive: true });
  const prevEnv = { ...env, SESSION_AUDIT_HOME: prevOnlyData };
  writeJson(path.join(prevOnlyData, "config.json"), { reportTeam: "MONO", triageTeam: "MONO" });
  const prevMeasure = measure({
    env: prevEnv,
    product: "Mono",
    from: "2026-12-05T12:00:00.000Z",
    to: "2026-12-12T12:00:00.000Z",
    repo: "example/mono",
    ghJson: () => [],
  });
  assert.equal(prevMeasure.window.end, "2026-12-12T12:00:00.000Z");
  const prevCollected = runCli(prevEnv, ["collect", "--session", callerSession, "--now", "2026-12-19T12:00:00.000Z"]);
  assert.equal(prevCollected.status, 0, prevCollected.stderr);
  assert.equal(prevCollected.out.window.start, "2026-12-12T12:00:00.000Z");
  const prevPassDir = path.join(prevOnlyData, "runs", prevCollected.out.passUuid);
  writeJson(path.join(prevPassDir, "signals.json"), { order: [], signals: [] });
  writeJson(path.join(prevPassDir, "findings.json"), { findings: [] });
  writeJson(path.join(prevPassDir, "selection.json"), { triage: [], queued: [], rows: [], carried: [] });
  const prevPlanned = runCli(prevEnv, ["plan", "--session", callerSession]);
  assert.equal(prevPlanned.status, 0, prevPlanned.stderr);
  const prevReportOp = JSON.parse(fs.readFileSync(prevPlanned.out.plan, "utf8")).ops.find((op) => op.key === "report");
  assert.doesNotMatch(prevReportOp.body, /## Замер доставки:/, "previous-week measurement touching window start must not enter current week report");
});

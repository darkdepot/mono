import './test-fixtures/orphan-guard.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { atomicJson, readJson } from "./runtime.mjs";
import {
  ackLateRemark,
  compareRemarkPoint,
  discoverLateRemarkRepos,
  lateRemarksFile,
  readLateRemarksJournal,
  scanLateRemarks,
} from "./late-pr-remarks.mjs";
import { readEvents } from "./orchestrator/wait.mjs";

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const watchScript = path.join(checkout, "scripts", "watch-workers.mjs");
const remarksScript = path.join(checkout, "scripts", "late-pr-remarks.mjs");

// Real PR #477 (11.12.2026 / merged 2026-12-09T16:19:52Z) post-merge Greptile P1 inline review remark.
const PR477_MERGED_AT = "2026-12-09T16:19:52Z";
const PR477_UPDATED_AT = "2026-12-09T16:21:08Z";
const PR477_REMARK_ID = "PRRC_kwDOSf2ZUM8AAAABIaqFGA";
const PR477_REMARK_UPDATED_AT = "2026-12-09T16:21:06Z";
const PR477_INLINE_REMARK = {
  id: 4859790616,
  node_id: PR477_REMARK_ID,
  pull_request_review_id: 6264502796,
  path: "scripts/delivery-state.mjs",
  line: 121,
  user: { login: "greptile-apps[bot]", type: "Bot" },
  body: '<a href=""><img alt="P1" src="https://greptile-static-assets.s3.amazonaws.com/badges/p1.svg?v=9" align="top"></a> **Repeat fallback Ship publication fails**\n\nPass the actual orchestrator root into this check, or require `--root` explicitly for fallback publications.',
  created_at: "2026-12-09T16:21:05Z",
  updated_at: PR477_REMARK_UPDATED_AT,
  html_url: "https://github.com/darkdepot/mono/pull/477#discussion_r4859790616",
};
const PR477_EMPTY_REVIEW = {
  id: "PRR_kwDOSf2ZUM8AAAABdWS6DA",
  body: "",
  state: "COMMENTED",
  submittedAt: "2026-12-09T16:21:06Z",
  updatedAt: "2026-12-09T16:21:06Z",
  url: "https://github.com/darkdepot/mono/pull/477#pullrequestreview-6264502796",
  author: { __typename: "Bot", login: "greptile-apps" },
};
const PR477_PRE_MERGE_BOT_COMMENT = {
  id: 4859700001,
  node_id: "IC_kwDOSf2ZUM8AAAABPreMerge",
  user: { login: "greptile-apps[bot]", type: "Bot" },
  body: "Pre-merge review summary before merge",
  created_at: "2026-12-09T16:10:00Z",
  updated_at: "2026-12-09T16:10:00Z",
  html_url: "https://github.com/darkdepot/mono/pull/477#issuecomment-4859700001",
};
const PR477_POST_MERGE_HUMAN_COMMENT = {
  id: 4859799999,
  node_id: "IC_kwDOSf2ZUM8AAAABHumanPost",
  user: { login: "sasha-darkdepot", type: "User" },
  body: "Thanks, filing follow-up.",
  created_at: "2026-12-09T16:22:00Z",
  updated_at: "2026-12-09T16:22:00Z",
  html_url: "https://github.com/darkdepot/mono/pull/477#issuecomment-4859799999",
};

function makeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-854-"));
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  atomicJson(path.join(root, "control.json"), { state: "active" });
  atomicJson(path.join(root, "workers.json"), {});
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeClockFile(root) {
  const clockFile = path.join(root, "fixed-clock.mjs");
  fs.writeFileSync(
    clockFile,
    "if (process.env.MONO_TEST_NOW) { const fixed = Number(process.env.MONO_TEST_NOW); Date.now = () => fixed; }\n"
  );
  return clockFile;
}

function pmsetTimestampUtc(ms) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

// Install a fixture `gh` binary backed by a JSON state file on disk.
function installFakeGh(root, initialState) {
  const binDir = path.join(root, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const stateFile = path.join(root, "gh-fixture.json");
  const callsFile = path.join(root, "gh-calls.jsonl");
  atomicJson(stateFile, initialState);
  const ghImpl = path.join(binDir, "gh-impl.mjs");
  fs.writeFileSync(ghImpl, `
import fs from "node:fs";
const state = JSON.parse(fs.readFileSync(process.env.MONO_FAKE_GH_STATE, "utf8"));
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.MONO_FAKE_GH_CALLS, JSON.stringify(argv) + "\\n");

if (state.failAll) {
  console.error(typeof state.failAll === "string" ? state.failAll : "error connecting to api.github.com");
  process.exit(1);
}

const getArg = (flag, prefix) => {
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === flag && argv[i + 1].startsWith(prefix)) return argv[i + 1].slice(prefix.length);
  }
  return null;
};

if (argv[0] === "api" && argv[1] === "graphql") {
  const query = getArg("-f", "query=") || "";
  const owner = getArg("-F", "owner=");
  const name = getArg("-F", "name=");
  const repo = owner + "/" + name;
  if (state.failRepos && state.failRepos[repo]) {
    console.error(state.failRepos[repo]);
    process.exit(1);
  }
  const repoData = (state.repos && state.repos[repo]) || {};
  if (query.includes("pullRequests(states:MERGED")) {
    const after = getArg("-f", "after=");
    const pages = repoData.mergedPrPages || [{ nodes: repoData.mergedPrs || [], pageInfo: { hasNextPage: false, endCursor: null } }];
    const idx = after ? Number(after.replace(/^page-/, "")) : 0;
    const page = pages[idx] || { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    console.log(JSON.stringify({ data: { repository: { pullRequests: page } } }));
    process.exit(0);
  }
  if (query.includes("reviews(first:100")) {
    const num = Number(getArg("-F", "number="));
    const after = getArg("-f", "after=");
    const prData = (repoData.prs && repoData.prs[String(num)]) || {};
    const pages = prData.reviewPages || [{ nodes: prData.reviews || [], pageInfo: { hasNextPage: false, endCursor: null } }];
    const idx = after ? Number(after.replace(/^rev-/, "")) : 0;
    const page = pages[idx] || { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    console.log(JSON.stringify({ data: { repository: { pullRequest: { reviews: page } } } }));
    process.exit(0);
  }
  console.error("unexpected graphql query: " + query);
  process.exit(1);
}

if (argv[0] === "api") {
  const endpoint = argv.find(a => a.startsWith("repos/"));
  const m = /^repos\\/([^/]+\\/[^/]+)\\/(issues|pulls)\\/(\\d+)\\/comments$/.exec(endpoint || "");
  if (m) {
    const [, repo, kind, num] = m;
    if (state.failRepos && state.failRepos[repo]) {
      console.error(state.failRepos[repo]);
      process.exit(1);
    }
    const prData = (state.repos && state.repos[repo] && state.repos[repo].prs && state.repos[repo].prs[num]) || {};
    const list = kind === "issues" ? (prData.issueComments || []) : (prData.reviewComments || []);
    console.log(JSON.stringify([list]));
    process.exit(0);
  }
}

console.error("unexpected gh args: " + JSON.stringify(argv));
process.exit(1);
`);
  const ghBin = path.join(binDir, "gh");
  fs.writeFileSync(
    ghBin,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(ghImpl)} "$@"\n`,
    { mode: 0o700 }
  );
  const readCalls = () => {
    if (!fs.existsSync(callsFile)) return [];
    return fs.readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  };
  const resetCalls = () => { if (fs.existsSync(callsFile)) fs.unlinkSync(callsFile); };
  const setState = next => atomicJson(stateFile, next);
  const env = {
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    MONO_FAKE_GH_STATE: stateFile,
    MONO_FAKE_GH_CALLS: callsFile,
  };
  return { binDir, stateFile, callsFile, readCalls, resetCalls, setState, env };
}

function runWatchOnce(root, { clockFile = null, nowMs = null, extraArgs = [], env = {} } = {}) {
  const nodeArgs = [
    ...(clockFile ? ["--import", pathToFileURL(clockFile).href] : []),
    watchScript,
    "--root", root,
    "--once",
    ...extraArgs,
  ];
  const res = spawnSync(process.execPath, nodeArgs, {
    cwd: checkout,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      ...env,
      ...(nowMs !== null ? { MONO_TEST_NOW: String(nowMs) } : {}),
    },
  });
  assert.equal(res.status, 0, `watch-workers failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
  return res;
}

function runAckCli(args, env = {}) {
  return spawnSync(process.execPath, [remarksScript, "ack", ...args], {
    cwd: checkout,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, ...env },
  });
}

test("MONO-854: PR #477 late P1 emits one EVENT:late-remark, cursor stays put until ack, repeat pass stays quiet", t => {
  const root = makeRoot(t);
  const clockFile = makeClockFile(root);
  const initialCursor = { updatedAt: "2026-12-09T16:19:52.000Z", id: null };
  atomicJson(lateRemarksFile(root), {
    schemaVersion: 1,
    repos: {
      "darkdepot/mono": { cursor: initialCursor },
    },
  });

  const gh = installFakeGh(root, {
    repos: {
      "darkdepot/mono": {
        mergedPrs: [
          { number: 477, mergedAt: PR477_MERGED_AT, updatedAt: PR477_UPDATED_AT },
          { number: 476, mergedAt: "2026-12-09T15:00:00Z", updatedAt: "2026-12-09T15:00:02Z" },
        ],
        prs: {
          "477": {
            issueComments: [PR477_PRE_MERGE_BOT_COMMENT, PR477_POST_MERGE_HUMAN_COMMENT],
            reviewComments: [PR477_INLINE_REMARK],
            reviews: [PR477_EMPTY_REVIEW],
          },
        },
      },
    },
  });

  // Pass 1: discovers PR #477's post-merge P1 bot remark (ignoring pre-merge bot comment, human comment, empty review).
  const t1 = Date.parse("2026-12-09T16:30:00.000Z");
  const pass1 = runWatchOnce(root, { clockFile, nowMs: t1, env: gh.env });
  const lateLines1 = pass1.stdout.split("\n").filter(line => line.includes("EVENT:late-remark "));
  assert.equal(lateLines1.length, 1, `expected exactly one EVENT:late-remark:\n${pass1.stdout}`);
  assert.match(
    lateLines1[0],
    new RegExp(`EVENT:late-remark darkdepot/mono 477 ${PR477_REMARK_ID}\\b.*author=greptile-apps\\[bot\\].*urgent=true`)
  );

  // Event is also recorded in events.jsonl.
  const recordedEvents = readEvents(root, { since: 0 }).events.filter(e => e.event === "late-remark");
  assert.equal(recordedEvents.length, 1);
  assert.equal(recordedEvents[0].target, "darkdepot/mono");
  assert.match(recordedEvents[0].detail, new RegExp(`^477 ${PR477_REMARK_ID}\\b`));

  // Cursor MUST NOT move before `ack`.
  const beforeAck = readLateRemarksJournal(root);
  assert.deepEqual(beforeAck.repos["darkdepot/mono"].cursor, initialCursor);
  assert.ok(beforeAck.repos["darkdepot/mono"].pending[PR477_REMARK_ID]);

  // Pass 2 (11 awake minutes later, still before ack, no new remarks): stays quiet, cursor still unchanged.
  gh.resetCalls();
  const t2 = Date.parse("2026-12-09T16:41:00.000Z");
  const pass2 = runWatchOnce(root, { clockFile, nowMs: t2, env: gh.env });
  assert.ok(gh.readCalls().length > 0, "10m awake interval elapsed, so watcher should poll gh");
  assert.doesNotMatch(pass2.stdout, /EVENT:late-remark\b/, `repeat pass without new remarks must stay quiet:\n${pass2.stdout}`);
  assert.deepEqual(readLateRemarksJournal(root).repos["darkdepot/mono"].cursor, initialCursor);

  // Ack via CLI: moves cursor and reads it back.
  const ackRes = runAckCli(["--root", root, "--remark", PR477_REMARK_ID, "--issue", "MONO-999"]);
  assert.equal(ackRes.status, 0, ackRes.stderr);
  const ackOut = JSON.parse(ackRes.stdout);
  assert.equal(ackOut.ok, true);
  assert.equal(ackOut.repo, "darkdepot/mono");
  assert.equal(ackOut.remark, PR477_REMARK_ID);
  assert.equal(ackOut.pr, 477);
  assert.equal(ackOut.issue, "MONO-999");
  assert.equal(ackOut.pendingCount, 0);
  assert.deepEqual(ackOut.cursor, {
    updatedAt: "2026-12-09T16:21:06.000Z",
    id: PR477_REMARK_ID,
  });

  const afterAck = readLateRemarksJournal(root);
  assert.deepEqual(afterAck.repos["darkdepot/mono"].cursor, ackOut.cursor);
  assert.equal(Object.keys(afterAck.repos["darkdepot/mono"].pending).length, 0);
  assert.equal(afterAck.repos["darkdepot/mono"].acked[PR477_REMARK_ID]?.issue, "MONO-999");

  // Idempotent repeat ack via MONO_ORCHESTRATOR_ROOT env (without --root flag) succeeds; conflicting issue fails.
  const repeatAck = runAckCli(["--remark", PR477_REMARK_ID, "--issue", "MONO-999"], { MONO_ORCHESTRATOR_ROOT: root });
  assert.equal(repeatAck.status, 0, repeatAck.stderr);
  assert.equal(JSON.parse(repeatAck.stdout).alreadyAcked, true);

  const conflictAck = runAckCli(["--root", root, "--remark", PR477_REMARK_ID, "--issue", "MONO-998"]);
  assert.notEqual(conflictAck.status, 0);
  assert.match(conflictAck.stderr, /already acknowledged for MONO-999/);

  // Pass 3 (11 awake minutes after pass 2, after ack, no new remarks): stays quiet, cursor stays at ack point.
  const t3 = Date.parse("2026-12-09T16:52:00.000Z");
  const pass3 = runWatchOnce(root, { clockFile, nowMs: t3, env: gh.env });
  assert.doesNotMatch(pass3.stdout, /EVENT:late-remark\b/, pass3.stdout);
  assert.deepEqual(readLateRemarksJournal(root).repos["darkdepot/mono"].cursor, ackOut.cursor);
});

test("MONO-854: 10-minute awake cadence excludes Mac sleep and DarkWake", t => {
  const root = makeRoot(t);
  const clockFile = makeClockFile(root);
  const lastScanAt = Date.parse("2026-12-09T16:30:00.000Z");
  const sleepAt = Date.parse("2026-12-09T16:35:00.000Z");
  const darkWakeAt = Date.parse("2026-12-09T17:30:00.000Z");
  const darkSleepAt = Date.parse("2026-12-09T17:31:00.000Z");
  const wakeAt = Date.parse("2026-12-09T18:35:00.000Z");

  const powerLog = path.join(root, "pmset.log");
  fs.writeFileSync(powerLog, [
    `${pmsetTimestampUtc(sleepAt)} Sleep               \tEntering Sleep state due to 'Clamshell Sleep' Using AC (Charge:100%)`,
    `${pmsetTimestampUtc(darkWakeAt)} DarkWake            \tDarkWake from Deep Idle : due to rtc/Maintenance Using AC (Charge:100%)`,
    `${pmsetTimestampUtc(darkSleepAt)} Sleep               \tEntering Sleep state due to 'Maintenance Sleep' Using AC (Charge:100%)`,
    `${pmsetTimestampUtc(wakeAt)} Wake                \tWake from Deep Idle : due to UserActivity Using AC (Charge:100%)`,
  ].join("\n") + "\n");

  atomicJson(lateRemarksFile(root), {
    schemaVersion: 1,
    repos: {
      "darkdepot/mono": {
        cursor: { updatedAt: "2026-12-09T16:21:06.000Z", id: PR477_REMARK_ID },
        lastScanAt: new Date(lastScanAt).toISOString(),
      },
    },
  });

  const gh = installFakeGh(root, {
    repos: {
      "darkdepot/mono": {
        mergedPrs: [{ number: 478, mergedAt: "2026-12-09T16:31:00Z", updatedAt: "2026-12-09T18:36:00Z" }],
        prs: {
          "478": {
            issueComments: [{
              id: 9001,
              node_id: "IC_after_wake_478",
              user: { login: "greptile-apps[bot]", type: "Bot" },
              body: "Late P2 note after wake",
              created_at: "2026-12-09T18:36:00Z",
              updated_at: "2026-12-09T18:36:00Z",
              html_url: "https://github.com/darkdepot/mono/pull/478#issuecomment-9001",
            }],
            reviewComments: [],
            reviews: [],
          },
        },
      },
    },
  });

  const env = { ...gh.env, MONO_POWER_LOG_FILE: powerLog };

  // 18:38:00Z => 2h08m wall elapsed, but only 8m awake (5m before sleep + 3m after wake) < 10m -> MUST skip gh.
  const beforeDue = Date.parse("2026-12-09T18:38:00.000Z");
  const skipped = runWatchOnce(root, { clockFile, nowMs: beforeDue, env });
  assert.equal(gh.readCalls().length, 0, "must not call gh before 10 awake minutes");
  assert.doesNotMatch(skipped.stdout, /EVENT:late-remark\b/);

  // 18:41:00Z => 11m awake >= 10m -> scans gh and emits EVENT:late-remark for PR #478.
  const afterDue = Date.parse("2026-12-09T18:41:00.000Z");
  const due = runWatchOnce(root, { clockFile, nowMs: afterDue, env });
  assert.ok(gh.readCalls().length > 0, "should call gh once 10 awake minutes elapsed");
  assert.match(due.stdout, /EVENT:late-remark darkdepot\/mono 478 IC_after_wake_478\b/);
});

test("MONO-854: unavailable gh or network error leaves cursor untouched, warns once, and retries on next pass", async t => {
  const root = makeRoot(t);
  const clockFile = makeClockFile(root);
  const initialCursor = { updatedAt: "2026-12-09T16:19:52.000Z", id: null };
  atomicJson(lateRemarksFile(root), {
    schemaVersion: 1,
    repos: {
      "darkdepot/mono": { cursor: initialCursor },
    },
  });
  const rawBefore = fs.readFileSync(lateRemarksFile(root), "utf8");

  const gh = installFakeGh(root, {
    failAll: "error connecting to api.github.com: dial tcp: no such host",
  });

  // 1. Failing gh in --once mode: watcher exits 0, warns once, late-remarks.json untouched.
  const t1 = Date.parse("2026-12-09T16:30:00.000Z");
  const failed = runWatchOnce(root, { clockFile, nowMs: t1, env: gh.env });
  assert.match(failed.stdout, /EVENT:warning darkdepot\/mono late-remark check failed:/);
  assert.doesNotMatch(failed.stdout, /EVENT:late-remark\b/);
  assert.equal(fs.readFileSync(lateRemarksFile(root), "utf8"), rawBefore, "cursor and journal must stay untouched on gh error");

  // 2. Missing gh executable on PATH: watcher still exits 0 without touching cursor.
  const emptyBin = path.join(root, "empty-bin");
  fs.mkdirSync(emptyBin, { recursive: true });
  const missingGh = runWatchOnce(root, { clockFile, nowMs: t1 + 1000, env: { PATH: emptyBin } });
  assert.match(missingGh.stdout, /EVENT:warning darkdepot\/mono late-remark check failed:/);
  assert.equal(fs.readFileSync(lateRemarksFile(root), "utf8"), rawBefore);

  // 3. Recovery immediately on next pass (even 10s later, because failed pass did not advance lastScanAt).
  gh.setState({
    repos: {
      "darkdepot/mono": {
        mergedPrs: [{ number: 477, mergedAt: PR477_MERGED_AT, updatedAt: PR477_UPDATED_AT }],
        prs: {
          "477": {
            issueComments: [],
            reviewComments: [PR477_INLINE_REMARK],
            reviews: [PR477_EMPTY_REVIEW],
          },
        },
      },
    },
  });
  const recovered = runWatchOnce(root, { clockFile, nowMs: t1 + 10_000, env: gh.env });
  assert.match(recovered.stdout, new RegExp(`EVENT:late-remark darkdepot/mono 477 ${PR477_REMARK_ID}\\b`));
  assert.deepEqual(readLateRemarksJournal(root).repos["darkdepot/mono"].cursor, initialCursor);

  // 4. Persistent mode stays alive across multiple failing ticks, emits only ONE warning, then recovers.
  const pRoot = makeRoot(t);
  atomicJson(lateRemarksFile(pRoot), {
    schemaVersion: 1,
    repos: { "darkdepot/mono": { cursor: initialCursor } },
  });
  const pGh = installFakeGh(pRoot, { failAll: "network unreachable" });
  const child = spawn(
    process.execPath,
    [watchScript, "--root", pRoot, "--interval-sec", "1", "--late-remark-interval-sec", "600"],
    { cwd: checkout, env: { ...process.env, ...pGh.env }, stdio: ["ignore", "pipe", "pipe"] }
  );
  let stdout = "";
  child.stdout.on("data", chunk => { stdout += chunk.toString("utf8"); });
  t.after(() => { try { child.kill("SIGTERM"); } catch {} });

  const waitFor = async (predicate, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  };

  assert.ok(await waitFor(() => pGh.readCalls().length >= 2), "persistent watcher should retry failing gh on subsequent ticks");
  assert.equal(child.exitCode, null, "watcher must stay running when gh fails");
  const warningCount = stdout.split("\n").filter(l => l.includes("EVENT:warning darkdepot/mono late-remark check failed:")).length;
  assert.equal(warningCount, 1, `expected exactly one warning across failing ticks:\n${stdout}`);
  assert.deepEqual(readLateRemarksJournal(pRoot).repos["darkdepot/mono"].cursor, initialCursor);

  // Flip fake gh to healthy: watcher delivers PR #477 remark on the next tick.
  pGh.setState({
    repos: {
      "darkdepot/mono": {
        mergedPrs: [{ number: 477, mergedAt: PR477_MERGED_AT, updatedAt: PR477_UPDATED_AT }],
        prs: {
          "477": {
            issueComments: [],
            reviewComments: [PR477_INLINE_REMARK],
            reviews: [PR477_EMPTY_REVIEW],
          },
        },
      },
    },
  });
  assert.ok(await waitFor(() => stdout.includes(`EVENT:late-remark darkdepot/mono 477 ${PR477_REMARK_ID}`)), `expected recovery event:\n${stdout}`);
  child.kill("SIGTERM");
});

test("MONO-854: out-of-order ack preserves contiguous cursor, edits re-emit (even without updatedAt), pagination and multi-repo isolation work", async t => {
  const root = makeRoot(t);
  const t0 = "2026-12-09T16:19:52.000Z";
  atomicJson(lateRemarksFile(root), {
    schemaVersion: 1,
    repos: {
      "darkdepot/mono": { cursor: { updatedAt: t0, id: null } },
      "darkdepot/other": { cursor: { updatedAt: t0, id: null } },
    },
  });

  // Two remarks across two paginated merged-PR pages in darkdepot/mono; darkdepot/other fails independently.
  const reviewNoUpdatedAt = {
    id: "PRR_body_edit_478",
    body: "Original P1 review body without updatedAt",
    state: "COMMENTED",
    submittedAt: "2026-12-09T16:25:00Z",
    url: "https://github.com/darkdepot/mono/pull/478#pullrequestreview-999",
    author: { __typename: "Bot", login: "greptile-apps" },
  };
  let pr478UpdatedAt = "2026-12-09T16:25:00Z";

  const mockGh = (...ghArgs) => {
    const joined = ghArgs.join(" ");
    if (joined.includes("name=other")) throw new Error("other repo 503");
    if (ghArgs[1] === "graphql" && joined.includes("pullRequests(states:MERGED")) {
      const after = ghArgs.find(a => a.startsWith("after="));
      if (!after) {
        return {
          data: {
            repository: {
              pullRequests: {
                nodes: [{ number: 478, mergedAt: "2026-12-09T16:20:00Z", updatedAt: pr478UpdatedAt }],
                pageInfo: { hasNextPage: true, endCursor: "c2" },
              },
            },
          },
        };
      }
      return {
        data: {
          repository: {
            pullRequests: {
              nodes: [
                { number: 477, mergedAt: PR477_MERGED_AT, updatedAt: PR477_UPDATED_AT },
                { number: 475, mergedAt: "2026-12-09T10:00:00Z", updatedAt: "2026-12-09T10:00:05Z" },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    }
    if (ghArgs[1] === "graphql" && joined.includes("reviews(first:100")) {
      const num = joined.includes("number=478") ? 478 : 477;
      return {
        data: {
          repository: {
            pullRequest: {
              reviews: {
                nodes: num === 478 ? [reviewNoUpdatedAt] : [PR477_EMPTY_REVIEW],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      };
    }
    if (joined.includes("repos/darkdepot/mono/pulls/477/comments")) return [[PR477_INLINE_REMARK]];
    return [[]];
  };

  const scan1 = await scanLateRemarks({
    root,
    nowMs: Date.parse("2026-12-09T16:30:00.000Z"),
    ghJson: mockGh,
    power: () => [],
  });
  assert.deepEqual(scan1.scanned, ["darkdepot/mono"]);
  assert.equal(scan1.errors.length, 1);
  assert.equal(scan1.errors[0].repo, "darkdepot/other");
  assert.deepEqual(scan1.remarks.map(r => r.id), [PR477_REMARK_ID, "PRR_body_edit_478"]);

  // Ack the NEWER remark (R2) first -> cursor MUST NOT jump past older unacked R1!
  const ack2 = ackLateRemark({ root, remarkId: "PRR_body_edit_478", issue: "MONO-902" });
  assert.deepEqual(ack2.cursor, { updatedAt: t0, id: null });
  assert.equal(ack2.pendingCount, 1);

  // Rescan while R1 is still pending -> neither R1 nor R2 re-emits.
  const scan2 = await scanLateRemarks({
    root,
    nowMs: Date.parse("2026-12-09T16:45:00.000Z"),
    ghJson: mockGh,
    power: () => [],
  });
  assert.deepEqual(scan2.remarks, []);

  // Ack the OLDER remark (R1) -> contiguous cursor now advances all the way to R2!
  const ack1 = ackLateRemark({ root, remarkId: PR477_REMARK_ID, issue: "MONO-901" });
  assert.deepEqual(ack1.cursor, { updatedAt: "2026-12-09T16:25:00.000Z", id: "PRR_body_edit_478" });
  assert.equal(ack1.pendingCount, 0);

  // Edit the review body WITHOUT changing submittedAt (no updatedAt on the review) -> PR updatedAt bumps -> re-emits!
  reviewNoUpdatedAt.body = "Edited P1 review body with additional finding";
  pr478UpdatedAt = "2026-12-09T17:00:00Z";
  const scan3 = await scanLateRemarks({
    root,
    nowMs: Date.parse("2026-12-09T17:05:00.000Z"),
    ghJson: mockGh,
    power: () => [],
  });
  assert.deepEqual(scan3.remarks.map(r => r.id), ["PRR_body_edit_478"]);
  assert.equal(scan3.remarks[0].updatedAt, "2026-12-09T17:00:00.000Z");

  // Repeat scan before acking the edit (even if PR updatedAt bumps again without changing the review body) stays quiet!
  pr478UpdatedAt = "2026-12-09T17:16:00Z";
  const scan4 = await scanLateRemarks({
    root,
    nowMs: Date.parse("2026-12-09T17:20:00.000Z"),
    ghJson: mockGh,
    power: () => [],
  });
  assert.deepEqual(scan4.remarks, []);

  // Ack the edit with a new follow-up Issue advances cursor to 17:00:00Z.
  const ackEdit = ackLateRemark({ root, remarkId: "PRR_body_edit_478", issue: "MONO-903" });
  assert.deepEqual(ackEdit.cursor, { updatedAt: "2026-12-09T17:00:00.000Z", id: "PRR_body_edit_478" });
});

test("MONO-854: first-time repo discovery from --config git origin seeds cursor at now without history flood", async t => {
  const root = makeRoot(t);
  const productDir = path.join(root, "product-repo");
  fs.mkdirSync(path.join(productDir, ".agents"), { recursive: true });
  const cfgPath = path.join(productDir, ".agents", "mono-workflow.config.json");
  atomicJson(cfgPath, { schemaVersion: 1, projectName: "Example" });
  execFileSync("git", ["init", "-q", productDir]);
  execFileSync("git", ["-C", productDir, "remote", "add", "origin", "https://github.com/example/product.git"]);

  assert.deepEqual(discoverLateRemarkRepos({ root, config: cfgPath }), ["example/product"]);

  const nowMs = Date.parse("2026-12-23T05:00:00.000Z");
  let calls = 0;
  const res = await scanLateRemarks({
    root,
    config: cfgPath,
    nowMs,
    power: () => [],
    ghJson: () => {
      calls += 1;
      return { data: { repository: { pullRequests: { nodes: [{ number: 1 }] } } } };
    },
  });
  assert.equal(calls, 1, "first-time init should only probe gh once");
  assert.deepEqual(res.initialized, ["example/product"]);
  assert.deepEqual(res.remarks, []);
  const journal = readLateRemarksJournal(root);
  assert.deepEqual(journal.repos["example/product"].cursor, {
    updatedAt: "2026-12-23T05:00:00.000Z",
    id: null,
  });
  assert.equal(compareRemarkPoint({ updatedAt: "2026-12-23T05:00:00.000Z", id: "a" }, journal.repos["example/product"].cursor), 1);
});

test("MONO-854: manual Late bot feedback rule is removed and watcher never writes to Linear", () => {
  const deliveryDoc = fs.readFileSync(path.join(checkout, "references", "orchestration-delivery.md"), "utf8");
  const orchestrateSkill = fs.readFileSync(path.join(checkout, "skills", "orchestrate", "SKILL.md"), "utf8");
  const watcherSrc = fs.readFileSync(watchScript, "utf8");
  const remarksSrc = fs.readFileSync(remarksScript, "utf8");

  assert.doesNotMatch(deliveryDoc, /^### Late bot feedback$/m);
  assert.match(deliveryDoc, /EVENT:<[^>]*late-remark[^>]*>/);
  assert.match(deliveryDoc, /late-pr-remarks\.mjs['"]?\s+ack\b/);
  assert.doesNotMatch(orchestrateSkill, /late-bot-feedback/i);
  assert.doesNotMatch(watcherSrc, /CreateIssue|UpdateIssue|PostComment|api\.linear\.app/i);
  assert.doesNotMatch(remarksSrc, /CreateIssue|UpdateIssue|PostComment|api\.linear\.app/i);
});

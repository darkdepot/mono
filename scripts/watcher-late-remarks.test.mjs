import './test-fixtures/orphan-guard.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { atomicJson, digest, processStart } from "./runtime.mjs";
import {
  ackLateRemark,
  LATE_REMARK_WINDOW_MS,
  lateRemarksFile,
  lateRemarksLockFile,
  markLateRemarksEmitted,
  MAX_LATE_REMARK_EMITS_PER_TICK,
  readLateRemarksJournal,
  remarkVersion,
  resolveConfigGithubRepo,
  scanLateRemarks,
} from "./late-pr-remarks.mjs";
import { parsePmsetLog } from "./qa-sleep.mjs";
import { appendEvents, eventsLockFile, readEvents } from "./orchestrator/wait.mjs";

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const watchScript = path.join(checkout, "scripts", "watch-workers.mjs");
const remarksScript = path.join(checkout, "scripts", "late-pr-remarks.mjs");

// Real PR #477 (merged 2026-12-09T16:19:52Z) post-merge Greptile P1 inline review remark.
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
  body: '<a href=""><img alt="P1" src="https://greptile-static-assets.s3.amazonaws.com/badges/p1.svg?v=9" align="top"></a> **Repeat fallback Ship publication fails**\n\nPass the actual orchestrator root into this check.',
  created_at: "2026-12-09T16:21:05Z",
  updated_at: PR477_REMARK_UPDATED_AT,
  html_url: "https://github.com/darkdepot/mono/pull/477#discussion_r4859790616",
};
const PR477_VERSION = remarkVersion("2026-12-09T16:21:06.000Z", digest(PR477_INLINE_REMARK.body));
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

async function waitFor(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  return false;
}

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

function startPersistentWatcher(t, root, { clockFile = null, nowMs = null, extraArgs = [], env = {} } = {}) {
  const nodeArgs = [
    ...(clockFile ? ["--import", pathToFileURL(clockFile).href] : []),
    watchScript,
    "--root", root,
    "--interval-sec", "1",
    ...extraArgs,
  ];
  const child = spawn(process.execPath, nodeArgs, {
    cwd: checkout,
    env: {
      ...process.env,
      ...env,
      ...(nowMs !== null ? { MONO_TEST_NOW: String(nowMs) } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", chunk => { stderr += chunk.toString("utf8"); });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGTERM"); } catch {}
      await waitFor(() => child.exitCode !== null || child.signalCode !== null, 5_000);
    }
  };
  t.after(stop);
  return { child, stdout: () => stdout, stderr: () => stderr, stop };
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [remarksScript, ...args], {
    cwd: checkout,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, ...env },
  });
}

test("MONO-854: plain --once skips GitHub crawl; persistent watcher emits PR #477 with version, stamps emittedAt, and ack moves pending -> acked", async t => {
  const root = makeRoot(t);
  const clockFile = makeClockFile(root);
  const nowMs = Date.parse("2026-12-09T16:30:00.000Z");

  // Seed firstStartedAt before PR #477's remark (16:21:06Z) so PR #477 is a post-start remark.
  atomicJson(lateRemarksFile(root), {
    schemaVersion: 2,
    firstStartedAt: "2026-12-09T16:19:52.000Z",
    repos: { "darkdepot/mono": { lastScanAt: null, prs: {}, pending: {}, acked: {} } },
  });

  const gh = installFakeGh(root, {
    repos: {
      "darkdepot/mono": {
        mergedPrs: [
          { number: 477, mergedAt: PR477_MERGED_AT, updatedAt: PR477_UPDATED_AT },
          { number: 476, mergedAt: "2026-11-01T10:00:00Z", updatedAt: "2026-11-01T10:00:05Z" },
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

  // 1. Plain `--once` MUST NOT crawl GitHub.
  const onceRes = spawnSync(
    process.execPath,
    ["--import", pathToFileURL(clockFile).href, watchScript, "--root", root, "--repo", "darkdepot/mono", "--once"],
    { cwd: checkout, encoding: "utf8", timeout: 15_000, env: { ...process.env, ...gh.env, MONO_TEST_NOW: String(nowMs) } }
  );
  assert.equal(onceRes.status, 0, onceRes.stderr);
  assert.equal(gh.readCalls().length, 0, "plain --once must never invoke gh");
  assert.doesNotMatch(onceRes.stdout, /EVENT:late-remark\b/);

  // 2. Persistent watcher discovers PR #477's post-merge P1, emits once with version=<ver>, stamps emittedAt.
  const w1 = startPersistentWatcher(t, root, {
    clockFile, nowMs, extraArgs: ["--repo", "darkdepot/mono"], env: gh.env,
  });
  assert.ok(
    await waitFor(() => w1.stdout().includes(`EVENT:late-remark darkdepot/mono 477 ${PR477_REMARK_ID} version=${PR477_VERSION}`)),
    `expected PR #477 late-remark with version:\nSTDOUT:\n${w1.stdout()}\nSTDERR:\n${w1.stderr()}`
  );
  assert.ok(
    await waitFor(() => Boolean(readLateRemarksJournal(root).repos["darkdepot/mono"]?.pending[PR477_REMARK_ID]?.emittedAt)),
    "emittedAt should be stamped in late-remarks.json"
  );
  await new Promise(resolve => setTimeout(resolve, 1200));
  const lines1 = w1.stdout().split("\n").filter(l => l.includes("EVENT:late-remark "));
  assert.equal(lines1.length, 1);
  assert.match(lines1[0], /author=greptile-apps\[bot\].*urgent=true/);
  assert.equal(readEvents(root, { since: 0 }).events.filter(e => e.event === "late-remark").length, 1);
  await w1.stop();

  // 3. `ack --version` moves pending -> acked; `scan`, `--updated-at`, `--pr` are rejected.
  assert.notEqual(runCli(["scan", "--root", root]).status, 0);
  assert.notEqual(runCli(["ack", "--root", root, "--remark", "X", "--issue", "MONO-1", "--updated-at", PR477_REMARK_UPDATED_AT]).status, 0);
  assert.notEqual(runCli(["ack", "--root", root, "--remark", "X", "--issue", "MONO-1", "--pr", "477"]).status, 0);

  const ackRes = runCli(["ack", "--root", root, "--remark", PR477_REMARK_ID, "--version", PR477_VERSION, "--issue", "MONO-999"]);
  assert.equal(ackRes.status, 0, ackRes.stderr);
  const ackOut = JSON.parse(ackRes.stdout);
  assert.equal(ackOut.ok, true);
  assert.equal(ackOut.version, PR477_VERSION);
  assert.equal(ackOut.pendingKept, false);
  assert.equal(ackOut.pendingCount, 0);

  const statusOut = JSON.parse(runCli(["status", "--root", root]).stdout);
  assert.equal(Object.keys(statusOut.repos["darkdepot/mono"].pending).length, 0);
  assert.equal(statusOut.repos["darkdepot/mono"].acked[PR477_REMARK_ID]?.issue, "MONO-999");

  // Idempotent repeat ack via MONO_ORCHESTRATOR_ROOT; conflicting issue fails.
  const repeatAck = runCli(["ack", "--remark", PR477_REMARK_ID, "--version", PR477_VERSION, "--issue", "MONO-999"], { MONO_ORCHESTRATOR_ROOT: root });
  assert.equal(repeatAck.status, 0, repeatAck.stderr);
  assert.equal(JSON.parse(repeatAck.stdout).alreadyAcked, true);
  assert.notEqual(runCli(["ack", "--root", root, "--remark", PR477_REMARK_ID, "--version", PR477_VERSION, "--issue", "MONO-998"]).status, 0);
});

test("MONO-854 round-2 blocker 1: old pending remarks are pruned after 14d, and restart emits ONLY pending remarks missing emittedAt", async t => {
  const root = makeRoot(t);
  const clockFile = makeClockFile(root);
  const nowMs = Date.parse("2026-12-23T05:00:00.000Z");
  const oldDate = new Date(nowMs - 20 * 24 * 60 * 60 * 1000).toISOString();
  const recentDate = new Date(nowMs - 60 * 60 * 1000).toISOString();

  // Seed: 1 old unacked pending (> 14d), 1 recent already-emitted pending, 1 recent unsent pending (crash between save & emit).
  atomicJson(lateRemarksFile(root), {
    schemaVersion: 2,
    firstStartedAt: oldDate,
    repos: {
      "darkdepot/mono": {
        lastScanAt: new Date(nowMs - 60_000).toISOString(),
        prs: {
          "100": { mergedAt: oldDate, updatedAt: oldDate, seen: {} },
          "477": { mergedAt: recentDate, updatedAt: recentDate, seen: {} },
        },
        pending: {
          OLD_PENDING: {
            id: "OLD_PENDING", pr: 100, mergedAt: oldDate, author: "greptile-apps[bot]",
            updatedAt: oldDate, bodyDigest: "d-old", version: remarkVersion(oldDate, "d-old"),
            urgent: false, url: null, emittedAt: oldDate,
          },
          ALREADY_EMITTED: {
            id: "ALREADY_EMITTED", pr: 477, mergedAt: recentDate, author: "greptile-apps[bot]",
            updatedAt: recentDate, bodyDigest: "d-sent", version: remarkVersion(recentDate, "d-sent"),
            urgent: false, url: null, emittedAt: recentDate,
          },
          CRASH_BEFORE_EMIT: {
            id: "CRASH_BEFORE_EMIT", pr: 477, mergedAt: recentDate, author: "greptile-apps[bot]",
            updatedAt: recentDate, bodyDigest: "d-crash", version: remarkVersion(recentDate, "d-crash"),
            urgent: true, url: null, emittedAt: null,
          },
        },
        acked: {
          OLD_ACKED: { id: "OLD_ACKED", pr: 100, mergedAt: oldDate, issue: "MONO-1", updatedAt: oldDate, ackedAt: oldDate },
        },
      },
    },
  });

  // 1. On watcher start: emits ONLY CRASH_BEFORE_EMIT (emittedAt === null), NEVER ALREADY_EMITTED or OLD_PENDING!
  const gh = installFakeGh(root, { failAll: "must not be called before 10m" });
  const w1 = startPersistentWatcher(t, root, { clockFile, nowMs, env: gh.env });
  assert.ok(await waitFor(() => w1.stdout().includes("EVENT:late-remark darkdepot/mono 477 CRASH_BEFORE_EMIT")), w1.stdout());
  assert.ok(
    await waitFor(() => Boolean(readLateRemarksJournal(root).repos["darkdepot/mono"].pending.CRASH_BEFORE_EMIT?.emittedAt)),
    "CRASH_BEFORE_EMIT must have emittedAt stamped"
  );
  assert.doesNotMatch(w1.stdout(), /ALREADY_EMITTED|OLD_PENDING/, `must not re-emit already-emitted remarks on start:\n${w1.stdout()}`);
  await w1.stop();

  // 2. Restart watcher again (all pending now have emittedAt set): emits NOTHING!
  const w2 = startPersistentWatcher(t, root, { clockFile, nowMs: nowMs + 10_000, env: gh.env });
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.doesNotMatch(w2.stdout(), /EVENT:late-remark\b/, `restart must not re-emit already-emitted pending:\n${w2.stdout()}`);
  await w2.stop();

  // 3. Next scan pass prunes OLD_PENDING (along with old PR 100 and OLD_ACKED) while keeping recent pending.
  await scanLateRemarks({
    root,
    nowMs: nowMs + 15 * 60 * 1000,
    power: () => [],
    ghJson: () => ({ data: { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }),
  });
  const pruned = readLateRemarksJournal(root).repos["darkdepot/mono"];
  assert.equal(pruned.pending.OLD_PENDING, undefined, "pending older than 14d must be pruned");
  assert.equal(pruned.prs["100"], undefined, "prs older than 14d must be pruned");
  assert.equal(pruned.acked.OLD_ACKED, undefined, "acked older than 14d must be pruned");
  assert.ok(pruned.pending.ALREADY_EMITTED && pruned.pending.CRASH_BEFORE_EMIT, "recent pending entries remain");
});

test("MONO-854 round-2 blocker 2: firstStartedAt prevents 14d flood (even after initial outage), caps emits at 20/tick, and batches events.jsonl in one write", async t => {
  // Part A: firstStartedAt recorded on very first start even when gh fails; historical 14d remarks are stored as seen (no flood), outage remark IS emitted.
  const rootA = makeRoot(t);
  const clockA = makeClockFile(rootA);
  const startMs = Date.parse("2026-12-09T16:20:00.000Z");

  const ghA = installFakeGh(rootA, { failAll: "dial tcp: no such host" });
  const wA = startPersistentWatcher(t, rootA, {
    clockFile: clockA,
    nowMs: startMs,
    extraArgs: ["--repo", "darkdepot/mono", "--late-remark-interval-sec", "600"],
    env: ghA.env,
  });
  assert.ok(await waitFor(() => wA.stdout().includes("EVENT:warning - late-remark check failed:")), wA.stdout());
  assert.ok(await waitFor(() => Boolean(readLateRemarksJournal(rootA).firstStartedAt)), "firstStartedAt must be written even when initial gh fails");
  assert.equal(readLateRemarksJournal(rootA).firstStartedAt, "2026-12-09T16:20:00.000Z");
  await wA.stop();

  // Now gh recovers 10m later: PR #470 has an old remark from 3 days before firstStartedAt; PR #477 got a remark at 16:21:06Z (during outage, >= firstStartedAt).
  const oldRemark470 = {
    id: 47001, node_id: "IC_OLD_470",
    user: { login: "greptile-apps[bot]", type: "Bot" },
    body: "Historical P1 from 3 days ago before watcher first started",
    created_at: "2026-12-06T12:00:00Z", updated_at: "2026-12-06T12:00:00Z",
    html_url: "https://github.com/darkdepot/mono/pull/470#issuecomment-47001",
  };
  ghA.setState({
    repos: {
      "darkdepot/mono": {
        mergedPrs: [
          { number: 477, mergedAt: PR477_MERGED_AT, updatedAt: PR477_UPDATED_AT },
          { number: 470, mergedAt: "2026-12-06T11:00:00Z", updatedAt: "2026-12-06T12:00:05Z" },
        ],
        prs: {
          "477": { issueComments: [], reviewComments: [PR477_INLINE_REMARK], reviews: [PR477_EMPTY_REVIEW] },
          "470": { issueComments: [oldRemark470], reviewComments: [], reviews: [] },
        },
      },
    },
  });

  const wA2 = startPersistentWatcher(t, rootA, {
    clockFile: clockA,
    nowMs: startMs + 11 * 60 * 1000,
    extraArgs: ["--repo", "darkdepot/mono", "--late-remark-interval-sec", "600"],
    env: ghA.env,
  });
  assert.ok(
    await waitFor(() => wA2.stdout().includes(`EVENT:late-remark darkdepot/mono 477 ${PR477_REMARK_ID}`)),
    `remark written during initial outage must be emitted:\n${wA2.stdout()}`
  );
  assert.doesNotMatch(wA2.stdout(), /IC_OLD_470/, "historical remark before firstStartedAt must NOT flood");
  const journalA = readLateRemarksJournal(rootA).repos["darkdepot/mono"];
  assert.equal(journalA.pending.IC_OLD_470, undefined, "historical remark must not enter pending");
  assert.ok(journalA.prs["470"]?.seen?.IC_OLD_470, "historical remark must still be recorded as seen");
  await wA2.stop();

  // Part B: 25 unemitted pending remarks -> capped at 20 on tick 1, remaining 5 on tick 2, written to events.jsonl in batched writes.
  const rootB = makeRoot(t);
  const clockB = makeClockFile(rootB);
  const nowB = Date.parse("2026-12-23T05:00:00.000Z");
  const pending25 = {};
  for (let i = 1; i <= 25; i++) {
    const id = `REM_${String(i).padStart(2, "0")}`;
    const ts = new Date(nowB - (30 - i) * 1000).toISOString();
    pending25[id] = {
      id, pr: 500 + i, mergedAt: ts, author: "greptile-apps[bot]",
      updatedAt: ts, bodyDigest: `d-${i}`, version: remarkVersion(ts, `d-${i}`),
      urgent: false, url: null, emittedAt: null,
    };
  }
  atomicJson(lateRemarksFile(rootB), {
    schemaVersion: 2,
    firstStartedAt: new Date(nowB - 60_000).toISOString(),
    repos: { "darkdepot/mono": { lastScanAt: new Date(nowB - 10_000).toISOString(), prs: {}, pending: pending25, acked: {} } },
  });
  assert.equal(MAX_LATE_REMARK_EMITS_PER_TICK, 20);

  const ghB = installFakeGh(rootB, { failAll: "must not scan" });
  const wB = startPersistentWatcher(t, rootB, { clockFile: clockB, nowMs: nowB, env: ghB.env });
  // Wait for first tick to stamp 20, then verify 5 remain unsent before tick 2 finishes, and all 25 finish after tick 2.
  assert.ok(
    await waitFor(() => {
      const p = Object.values(readLateRemarksJournal(rootB).repos["darkdepot/mono"].pending);
      return p.filter(r => r.emittedAt).length >= 20;
    }),
    "tick 1 should stamp 20 remarks"
  );
  const afterTick1 = Object.values(readLateRemarksJournal(rootB).repos["darkdepot/mono"].pending);
  assert.equal(afterTick1.filter(r => r.emittedAt).length, 20, "tick 1 must cap emits at 20");
  assert.equal(afterTick1.filter(r => !r.emittedAt).length, 5, "remaining 5 stay pending with emittedAt null for next tick");

  assert.ok(
    await waitFor(() => {
      const p = Object.values(readLateRemarksJournal(rootB).repos["darkdepot/mono"].pending);
      return p.filter(r => r.emittedAt).length === 25;
    }),
    "tick 2 should emit remaining 5 remarks"
  );
  const logged = readEvents(rootB, { since: 0 }).events.filter(e => e.event === "late-remark");
  assert.equal(logged.length, 25);
  assert.deepEqual(logged.map(e => e.seq), Array.from({ length: 25 }, (_, i) => i + 1));
  await wB.stop();

  // Verify nonBlocking appendEvents skips immediately when events.lock is held by a live holder (no 30s Atomics.wait).
  const rootC = makeRoot(t);
  atomicJson(eventsLockFile(rootC), {
    pid: process.pid, procStart: processStart(process.pid), lockId: "live-events-lock", createdAt: new Date().toISOString(),
  });
  const tLock = Date.now();
  assert.throws(
    () => appendEvents(rootC, [{ event: "late-remark", target: "darkdepot/mono", detail: "1 R1", nowMs: nowB }], { nonBlocking: true }),
    error => error?.code === "ELOCKED"
  );
  assert.ok(Date.now() - tLock < 500, "nonBlocking appendEvents must not wait on events.lock");
});

test("MONO-854 round-2 blocker 3: ack --version acks only version A and keeps newer edit B pending (preserving emittedAt)", async t => {
  const root = makeRoot(t);
  const nowMs = Date.parse("2026-12-09T16:30:00.000Z");

  let bodyText = "Version A finding";
  let remarkUpdated = "2026-12-09T16:21:06Z";
  let prUpdated = "2026-12-09T16:21:08Z";

  const mockGh = (...ghArgs) => {
    const joined = ghArgs.join(" ");
    if (ghArgs[1] === "graphql" && joined.includes("pullRequests(states:MERGED")) {
      return {
        data: {
          repository: {
            pullRequests: {
              nodes: [{ number: 477, mergedAt: PR477_MERGED_AT, updatedAt: prUpdated }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    }
    if (ghArgs[1] === "graphql" && joined.includes("reviews(first:100")) {
      return { data: { repository: { pullRequest: { reviews: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } };
    }
    if (joined.includes("pulls/477/comments")) {
      return [[{ ...PR477_INLINE_REMARK, body: bodyText, updated_at: remarkUpdated }]];
    }
    return [[]];
  };

  atomicJson(lateRemarksFile(root), {
    schemaVersion: 2,
    firstStartedAt: "2026-12-09T16:19:52.000Z",
    repos: { "darkdepot/mono": { lastScanAt: null, prs: {}, pending: {}, acked: {} } },
  });

  // 1. Watcher stores version A and stamps emittedAt.
  await scanLateRemarks({ root, nowMs, ghJson: mockGh, power: () => [] });
  const pendingA = readLateRemarksJournal(root).repos["darkdepot/mono"].pending[PR477_REMARK_ID];
  assert.ok(pendingA);
  const versionA = pendingA.version;
  markLateRemarksEmitted(root, [{ ...pendingA, repo: "darkdepot/mono" }], { nowMs });

  // 2. While orchestrator handles A, bot edits remark to version B (watcher stores B with emittedAt: null).
  bodyText = "Version B edited finding with a new security bug";
  remarkUpdated = "2026-12-09T16:35:00Z";
  prUpdated = "2026-12-09T16:35:02Z";
  await scanLateRemarks({ root, nowMs: nowMs + 15 * 60 * 1000, ghJson: mockGh, power: () => [] });
  const pendingB = readLateRemarksJournal(root).repos["darkdepot/mono"].pending[PR477_REMARK_ID];
  assert.ok(pendingB);
  const versionB = pendingB.version;
  assert.notEqual(versionB, versionA);
  assert.equal(pendingB.emittedAt, null, "unemitted version B starts with emittedAt: null");

  // 3. Late ack for version A MUST NOT delete pending B (and MUST keep B's emittedAt === null)!
  const ackA = ackLateRemark({ root, remarkId: PR477_REMARK_ID, version: versionA, issue: "MONO-901", nowMs: nowMs + 16 * 60 * 1000 });
  assert.equal(ackA.pendingKept, true);
  assert.equal(ackA.pendingVersion, versionB);
  assert.equal(ackA.pendingCount, 1);

  const afterAckA = readLateRemarksJournal(root).repos["darkdepot/mono"];
  assert.equal(afterAckA.pending[PR477_REMARK_ID]?.version, versionB);
  assert.equal(afterAckA.pending[PR477_REMARK_ID]?.emittedAt, null, "unemitted B must keep emittedAt: null after ack for A");

  // Also test when B already has emittedAt set: repeat ack for A preserves B's emittedAt!
  markLateRemarksEmitted(root, [{ ...pendingB, repo: "darkdepot/mono" }], { nowMs: nowMs + 17 * 60 * 1000 });
  const emittedAtB = readLateRemarksJournal(root).repos["darkdepot/mono"].pending[PR477_REMARK_ID].emittedAt;
  assert.ok(emittedAtB);
  const ackARepeat = ackLateRemark({ root, remarkId: PR477_REMARK_ID, version: versionA, issue: "MONO-901", nowMs: nowMs + 18 * 60 * 1000 });
  assert.equal(ackARepeat.alreadyAcked, true);
  assert.equal(ackARepeat.pendingKept, true);
  assert.equal(readLateRemarksJournal(root).repos["darkdepot/mono"].pending[PR477_REMARK_ID]?.emittedAt, emittedAtB);

  // 4. Now ack version B -> removes pending and records MONO-902 while keeping A's ack record too.
  const ackB = ackLateRemark({ root, remarkId: PR477_REMARK_ID, version: versionB, issue: "MONO-902", nowMs: nowMs + 19 * 60 * 1000 });
  assert.equal(ackB.pendingKept, false);
  assert.equal(ackB.pendingCount, 0);
  const afterAckB = readLateRemarksJournal(root).repos["darkdepot/mono"];
  assert.equal(afterAckB.pending[PR477_REMARK_ID], undefined);
  assert.equal(afterAckB.acked[PR477_REMARK_ID]?.versions?.[versionA]?.issue, "MONO-901");
  assert.equal(afterAckB.acked[PR477_REMARK_ID]?.versions?.[versionB]?.issue, "MONO-902");
});

test("MONO-854 round-2 blocker 4: persistent PR-list and single-PR errors advance lastScanAt so retries follow 10m cadence (no 15s hammering)", async t => {
  // Part A: Repo-level persistent gh error in persistent watcher -> advances lastScanAt, calls gh ONCE across multiple 1s ticks, emits 1 combined warning.
  const rootA = makeRoot(t);
  const clockA = makeClockFile(rootA);
  const t0 = Date.parse("2026-12-09T16:20:00.000Z");

  const ghA = installFakeGh(rootA, { failAll: "HTTP 503 service unavailable" });
  const w = startPersistentWatcher(t, rootA, {
    clockFile: clockA,
    nowMs: t0,
    extraArgs: ["--repo", "darkdepot/mono", "--repo", "darkdepot/other", "--late-remark-interval-sec", "600"],
    env: ghA.env,
  });
  assert.ok(await waitFor(() => w.stdout().includes("EVENT:warning - late-remark check failed:")), w.stdout());
  assert.ok(
    await waitFor(() => Boolean(readLateRemarksJournal(rootA).repos["darkdepot/mono"]?.lastScanAt)),
    "failed pass must still advance lastScanAt"
  );
  const callsAfterFirst = ghA.readCalls().length;
  assert.equal(callsAfterFirst, 2, "one attempt per repo on the initial cadence pass");
  // Wait 2.5 seconds (2+ more 1s ticks): MUST NOT call gh again before 10 awake minutes!
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(ghA.readCalls().length, callsAfterFirst, "persistent failure must wait for 10m cadence instead of polling every tick");
  assert.equal(w.stdout().split("\n").filter(l => l.includes("EVENT:warning - late-remark check failed:")).length, 1);
  await w.stop();

  // Part B: Single-PR failure saves other PRs, advances lastScanAt, skips before 10m, and retries failed PR on next 10m pass (without refetching succeeded PR).
  const rootB = makeRoot(t);
  atomicJson(lateRemarksFile(rootB), {
    schemaVersion: 2,
    firstStartedAt: "2026-12-09T16:19:52.000Z",
    repos: { "darkdepot/mono": { lastScanAt: null, prs: {}, pending: {}, acked: {} } },
  });
  let failPr477 = true;
  let pr478Fetches = 0;
  let totalCalls = 0;
  const mockGh = (...ghArgs) => {
    totalCalls += 1;
    const joined = ghArgs.join(" ");
    if (ghArgs[1] === "graphql" && joined.includes("pullRequests(states:MERGED")) {
      return {
        data: {
          repository: {
            pullRequests: {
              nodes: [
                { number: 478, mergedAt: "2026-12-09T16:20:00Z", updatedAt: "2026-12-09T16:25:00Z" },
                { number: 477, mergedAt: PR477_MERGED_AT, updatedAt: PR477_UPDATED_AT },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      };
    }
    if (joined.includes("477") && failPr477) throw new Error("PR 477 502");
    if (joined.includes("478")) pr478Fetches += 1;
    if (ghArgs[1] === "graphql" && joined.includes("reviews(first:100")) {
      return {
        data: {
          repository: {
            pullRequest: {
              reviews: {
                nodes: joined.includes("number=478") ? [{
                  id: "PRR_478", body: "P1 on 478", state: "COMMENTED",
                  submittedAt: "2026-12-09T16:25:00Z", updatedAt: "2026-12-09T16:25:00Z",
                  url: "https://github.com/darkdepot/mono/pull/478#pullrequestreview-1",
                  author: { __typename: "Bot", login: "greptile-apps" },
                }] : [PR477_EMPTY_REVIEW],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      };
    }
    if (joined.includes("pulls/477/comments")) return [[PR477_INLINE_REMARK]];
    return [[]];
  };

  const tScan = Date.parse("2026-12-09T16:30:00.000Z");
  const pass1 = await scanLateRemarks({ root: rootB, nowMs: tScan, ghJson: mockGh, power: () => [] });
  assert.equal(pass1.errors.length, 1);
  assert.equal(pass1.errors[0].pr, 477);
  const j1 = readLateRemarksJournal(rootB).repos["darkdepot/mono"];
  assert.ok(j1.pending.PRR_478, "PR #478 succeeded and was saved despite PR #477 failing");
  assert.equal(j1.lastScanAt, new Date(tScan).toISOString(), "lastScanAt advances even on partial PR failure");

  // 2 minutes later (< 10m): skipped, ZERO gh calls!
  const callsAfter1 = totalCalls;
  const passSoon = await scanLateRemarks({ root: rootB, nowMs: tScan + 2 * 60 * 1000, ghJson: mockGh, power: () => [] });
  assert.deepEqual(passSoon.skipped, ["darkdepot/mono"]);
  assert.equal(totalCalls, callsAfter1, "must not retry failed PR before 10m cadence");

  // 11 minutes later (>= 10m): PR #477 retries and succeeds, while unchanged PR #478 is NOT refetched!
  failPr477 = false;
  const pr478Before = pr478Fetches;
  const passNext = await scanLateRemarks({ root: rootB, nowMs: tScan + 11 * 60 * 1000, ghJson: mockGh, power: () => [] });
  assert.equal(passNext.errors.length, 0);
  assert.equal(pr478Fetches, pr478Before, "already-saved PR #478 is not refetched");
  assert.ok(readLateRemarksJournal(rootB).repos["darkdepot/mono"].pending[PR477_REMARK_ID], "PR #477 recovered on next cadence pass");
});

test("MONO-854: busy lock skips pass instantly without blocking, and 10m awake cadence excludes Mac sleep", async t => {
  const root = makeRoot(t);
  const nowMs = Date.parse("2026-12-09T18:38:00.000Z");

  atomicJson(lateRemarksLockFile(root), {
    pid: process.pid,
    procStart: processStart(process.pid),
    lockId: "live-holder",
    createdAt: new Date().toISOString(),
  });
  let ghCalls = 0;
  const t0 = Date.now();
  const busyScan = await scanLateRemarks({
    root, repos: ["darkdepot/mono"], nowMs, power: () => [],
    ghJson: () => { ghCalls += 1; return {}; },
  });
  assert.equal(busyScan.busy, true);
  assert.equal(ghCalls, 0);
  assert.ok(Date.now() - t0 < 500, "busy lock must skip immediately");

  const t1 = Date.now();
  const busyMark = markLateRemarksEmitted(root, [{ repo: "darkdepot/mono", id: "R1", version: "v1" }]);
  assert.equal(busyMark.locked, false);
  assert.ok(Date.now() - t1 < 500);

  const gh = installFakeGh(root, { failAll: "must not be called while lock is busy" });
  const w = startPersistentWatcher(t, root, { extraArgs: ["--repo", "darkdepot/mono"], env: gh.env });
  assert.ok(await waitFor(() => fs.existsSync(path.join(root, "watcher.json")), 5_000));
  assert.equal(gh.readCalls().length, 0);
  await w.stop();
  fs.unlinkSync(lateRemarksLockFile(root));

  // 10-minute awake cadence excludes 2-hour Mac sleep + DarkWake.
  const lastScanMs = Date.parse("2026-12-09T16:30:00.000Z");
  const power = parsePmsetLog([
    `${pmsetTimestampUtc(Date.parse("2026-12-09T16:35:00Z"))} Sleep               \tEntering Sleep state due to 'Clamshell Sleep' Using AC (Charge:100%)`,
    `${pmsetTimestampUtc(Date.parse("2026-12-09T17:30:00Z"))} DarkWake            \tDarkWake from Deep Idle : due to rtc/Maintenance Using AC (Charge:100%)`,
    `${pmsetTimestampUtc(Date.parse("2026-12-09T17:31:00Z"))} Sleep               \tEntering Sleep state due to 'Maintenance Sleep' Using AC (Charge:100%)`,
    `${pmsetTimestampUtc(Date.parse("2026-12-09T18:35:00Z"))} Wake                \tWake from Deep Idle : due to UserActivity Using AC (Charge:100%)`,
  ].join("\n"));
  atomicJson(lateRemarksFile(root), {
    schemaVersion: 2,
    firstStartedAt: "2026-12-09T16:00:00.000Z",
    repos: { "darkdepot/mono": { lastScanAt: new Date(lastScanMs).toISOString(), prs: {}, pending: {}, acked: {} } },
  });

  const beforeDue = await scanLateRemarks({
    root, nowMs: Date.parse("2026-12-09T18:38:00.000Z"), power: () => power,
    ghJson: () => { ghCalls += 1; return { data: { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }; },
  });
  assert.deepEqual(beforeDue.skipped, ["darkdepot/mono"]);
  assert.equal(ghCalls, 0);

  const afterDue = await scanLateRemarks({
    root, nowMs: Date.parse("2026-12-09T18:41:00.000Z"), power: () => power,
    ghJson: () => { ghCalls += 1; return { data: { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }; },
  });
  assert.deepEqual(afterDue.scanned, ["darkdepot/mono"]);
  assert.equal(ghCalls, 1);
  assert.equal(LATE_REMARK_WINDOW_MS, 14 * 24 * 60 * 60 * 1000);
});

test("MONO-854: config git origin discovery, manual rule removal, and no Linear writes", t => {
  const root = makeRoot(t);
  const productDir = path.join(root, "product-repo");
  fs.mkdirSync(path.join(productDir, ".agents"), { recursive: true });
  const cfgPath = path.join(productDir, ".agents", "mono-workflow.config.json");
  atomicJson(cfgPath, { schemaVersion: 1, projectName: "Example" });
  execFileSync("git", ["init", "-q", productDir]);
  execFileSync("git", ["-C", productDir, "remote", "add", "origin", "https://github.com/example/product.git"]);
  assert.equal(resolveConfigGithubRepo(cfgPath), "example/product");

  const deliveryDoc = fs.readFileSync(path.join(checkout, "skills", "orchestrator", "references", "delivery.md"), "utf8");
  const orchestrateSkill = fs.readFileSync(path.join(checkout, "skills", "orchestrator", "SKILL.md"), "utf8");
  const watcherSrc = fs.readFileSync(watchScript, "utf8");
  const remarksSrc = fs.readFileSync(remarksScript, "utf8");

  assert.doesNotMatch(deliveryDoc, /^### Late bot feedback$/m);
  assert.match(deliveryDoc, /EVENT:<[^>]*late-remark[^>]*>/);
  assert.match(deliveryDoc, /late-pr-remarks\.mjs['"]?\s+ack\b/);
  assert.doesNotMatch(orchestrateSkill, /late-bot-feedback/i);
  assert.doesNotMatch(watcherSrc, /CreateIssue|UpdateIssue|PostComment|api\.linear\.app/i);
  assert.doesNotMatch(remarksSrc, /CreateIssue|UpdateIssue|PostComment|api\.linear\.app/i);
});

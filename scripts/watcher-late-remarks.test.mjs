import './test-fixtures/orphan-guard.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { atomicJson, processStart } from "./runtime.mjs";
import {
  ackLateRemark,
  LATE_REMARK_WINDOW_MS,
  lateRemarksFile,
  lateRemarksLockFile,
  markLateRemarksEmitted,
  readLateRemarksJournal,
  resolveConfigGithubRepo,
  scanLateRemarks,
} from "./late-pr-remarks.mjs";
import { parsePmsetLog } from "./qa-sleep.mjs";
import { readEvents } from "./orchestrator/wait.mjs";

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

test("MONO-854: plain --once skips GitHub crawl; persistent watcher emits PR #477 once, stamps emittedAt, and ack moves pending -> acked", async t => {
  const root = makeRoot(t);
  const clockFile = makeClockFile(root);
  const nowMs = Date.parse("2026-12-09T16:30:00.000Z");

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

  // 1. Plain `--once` MUST NOT crawl GitHub (keeps deploy.mjs --once instant and offline).
  const onceRes = spawnSync(
    process.execPath,
    ["--import", pathToFileURL(clockFile).href, watchScript, "--root", root, "--repo", "darkdepot/mono", "--once"],
    { cwd: checkout, encoding: "utf8", timeout: 15_000, env: { ...process.env, ...gh.env, MONO_TEST_NOW: String(nowMs) } }
  );
  assert.equal(onceRes.status, 0, onceRes.stderr);
  assert.equal(gh.readCalls().length, 0, "plain --once must never invoke gh");
  assert.doesNotMatch(onceRes.stdout, /EVENT:late-remark\b/);

  // 2. Persistent watcher discovers PR #477's post-merge P1, emits once, stamps emittedAt, ignores pre-merge/human/empty.
  const w1 = startPersistentWatcher(t, root, {
    clockFile, nowMs, extraArgs: ["--repo", "darkdepot/mono"], env: gh.env,
  });
  assert.ok(
    await waitFor(() => w1.stdout().includes(`EVENT:late-remark darkdepot/mono 477 ${PR477_REMARK_ID}`)),
    `expected PR #477 late-remark:\nSTDOUT:\n${w1.stdout()}\nSTDERR:\n${w1.stderr()}`
  );
  assert.ok(
    await waitFor(() => Boolean(readLateRemarksJournal(root).repos["darkdepot/mono"]?.pending[PR477_REMARK_ID]?.emittedAt)),
    "emittedAt should be stamped in late-remarks.json"
  );
  // Wait one extra tick: same watcher process stays quiet.
  await new Promise(resolve => setTimeout(resolve, 1200));
  const lines1 = w1.stdout().split("\n").filter(l => l.includes("EVENT:late-remark "));
  assert.equal(lines1.length, 1, `expected single emit in same watcher:\n${w1.stdout()}`);
  assert.match(lines1[0], /author=greptile-apps\[bot\].*urgent=true/);
  assert.equal(readEvents(root, { since: 0 }).events.filter(e => e.event === "late-remark").length, 1);
  await w1.stop();

  // 3. `ack` CLI moves pending -> acked and reads back; `scan` and manual `--updated-at`/`--pr` are gone.
  assert.notEqual(runCli(["scan", "--root", root]).status, 0, "scan CLI must be removed");
  assert.notEqual(runCli(["ack", "--root", root, "--remark", "X", "--issue", "MONO-1", "--updated-at", PR477_REMARK_UPDATED_AT]).status, 0);
  assert.notEqual(runCli(["ack", "--root", root, "--remark", "X", "--issue", "MONO-1", "--pr", "477"]).status, 0);

  const ackRes = runCli(["ack", "--root", root, "--remark", PR477_REMARK_ID, "--issue", "MONO-999"]);
  assert.equal(ackRes.status, 0, ackRes.stderr);
  const ackOut = JSON.parse(ackRes.stdout);
  assert.equal(ackOut.ok, true);
  assert.equal(ackOut.repo, "darkdepot/mono");
  assert.equal(ackOut.pr, 477);
  assert.equal(ackOut.issue, "MONO-999");
  assert.equal(ackOut.pendingCount, 0);
  assert.equal(ackOut.alreadyAcked, false);

  const statusOut = JSON.parse(runCli(["status", "--root", root]).stdout);
  assert.equal(Object.keys(statusOut.repos["darkdepot/mono"].pending).length, 0);
  assert.equal(statusOut.repos["darkdepot/mono"].acked[PR477_REMARK_ID]?.issue, "MONO-999");

  // Idempotent repeat ack via MONO_ORCHESTRATOR_ROOT; conflicting issue fails.
  const repeatAck = runCli(["ack", "--remark", PR477_REMARK_ID, "--issue", "MONO-999"], { MONO_ORCHESTRATOR_ROOT: root });
  assert.equal(repeatAck.status, 0, repeatAck.stderr);
  assert.equal(JSON.parse(repeatAck.stdout).alreadyAcked, true);
  assert.notEqual(runCli(["ack", "--root", root, "--remark", PR477_REMARK_ID, "--issue", "MONO-998"]).status, 0);

  // 4. Restarted watcher after ack stays quiet (no re-emit, even when forced to rescan).
  const w2 = startPersistentWatcher(t, root, {
    clockFile, nowMs: nowMs + 15 * 60 * 1000, extraArgs: ["--repo", "darkdepot/mono"], env: gh.env,
  });
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.doesNotMatch(w2.stdout(), /EVENT:late-remark\b/, `acked remark must not re-emit:\n${w2.stdout()}`);
  await w2.stop();
});

test("MONO-854 blocker 1: first gh outage emits one combined warning across repos, and recovery still catches remarks written during outage", async t => {
  const root = makeRoot(t);
  const clockFile = makeClockFile(root);
  const outageTime = Date.parse("2026-12-09T16:20:00.000Z");

  // Start with NO late-remarks.json and failing gh across TWO repos.
  const gh = installFakeGh(root, { failAll: "dial tcp: lookup api.github.com: no such host" });
  const w = startPersistentWatcher(t, root, {
    clockFile,
    nowMs: outageTime,
    extraArgs: ["--repo", "darkdepot/mono", "--repo", "darkdepot/other"],
    env: gh.env,
  });

  assert.ok(await waitFor(() => gh.readCalls().length >= 4), "watcher should retry failing gh across ticks");
  assert.equal(w.child.exitCode, null, "watcher must stay alive when gh fails");
  assert.equal(fs.existsSync(lateRemarksFile(root)), false, "failed startup must not seed a journal");

  // ONE combined warning across both failing repos and across repeated failing ticks (not one per repo).
  const warnLines = w.stdout().split("\n").filter(l => l.includes("EVENT:warning - late-remark check failed:"));
  assert.equal(warnLines.length, 1, `expected exactly one combined warning:\n${w.stdout()}`);

  // During the outage, PR #477 receives a late P1 remark. Now gh recovers!
  gh.setState({
    repos: {
      "darkdepot/mono": {
        mergedPrs: [{ number: 477, mergedAt: PR477_MERGED_AT, updatedAt: PR477_UPDATED_AT }],
        prs: { "477": { issueComments: [], reviewComments: [PR477_INLINE_REMARK], reviews: [PR477_EMPTY_REVIEW] } },
      },
      "darkdepot/other": { mergedPrs: [], prs: {} },
    },
  });

  assert.ok(
    await waitFor(() => w.stdout().includes(`EVENT:late-remark darkdepot/mono 477 ${PR477_REMARK_ID}`)),
    `remark written during initial outage must be found on recovery:\n${w.stdout()}`
  );
  await w.stop();
});

test("MONO-854 blocker 2: restart between save and emit delivers pending remark, and unacked pending re-emits on watcher restart (at-least-once)", async t => {
  const root = makeRoot(t);
  const clockFile = makeClockFile(root);
  const nowMs = Date.parse("2026-12-09T16:30:00.000Z");

  // Simulate crash right after saving remark to pending (emittedAt: null) with recent lastScanAt (so no gh scan runs).
  atomicJson(lateRemarksFile(root), {
    schemaVersion: 2,
    repos: {
      "darkdepot/mono": {
        lastScanAt: new Date(nowMs - 60_000).toISOString(),
        prs: {
          "477": {
            mergedAt: PR477_MERGED_AT,
            updatedAt: PR477_UPDATED_AT,
            seen: { [PR477_REMARK_ID]: { updatedAt: "2026-12-09T16:21:06.000Z", bodyDigest: "abc" } },
          },
        },
        pending: {
          [PR477_REMARK_ID]: {
            id: PR477_REMARK_ID,
            pr: 477,
            mergedAt: PR477_MERGED_AT,
            author: "greptile-apps[bot]",
            updatedAt: "2026-12-09T16:21:06.000Z",
            bodyDigest: "abc",
            urgent: true,
            url: PR477_INLINE_REMARK.html_url,
            emittedAt: null,
          },
        },
        acked: {},
      },
    },
  });

  // Start watcher #1: emits unsent pending remark immediately and stamps emittedAt without calling gh.
  const gh = installFakeGh(root, { failAll: "gh must not even be called before 10m" });
  const w1 = startPersistentWatcher(t, root, { clockFile, nowMs, env: gh.env });
  assert.ok(await waitFor(() => w1.stdout().includes(`EVENT:late-remark darkdepot/mono 477 ${PR477_REMARK_ID}`)), w1.stdout());
  assert.ok(
    await waitFor(() => Boolean(readLateRemarksJournal(root).repos["darkdepot/mono"].pending[PR477_REMARK_ID]?.emittedAt)),
    "emittedAt must be stamped after emit"
  );
  assert.equal(gh.readCalls().length, 0, "pending emit does not require a network scan");
  await w1.stop();

  // Start watcher #2 while remark is STILL unacked (emittedAt already set): re-emits once on startup (at-least-once).
  const w2 = startPersistentWatcher(t, root, { clockFile, nowMs: nowMs + 30_000, env: gh.env });
  assert.ok(await waitFor(() => w2.stdout().includes(`EVENT:late-remark darkdepot/mono 477 ${PR477_REMARK_ID}`)), w2.stdout());
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(w2.stdout().split("\n").filter(l => l.includes("EVENT:late-remark ")).length, 1);
  await w2.stop();

  // Ack remark, then start watcher #3: stays quiet.
  assert.equal(runCli(["ack", "--root", root, "--remark", PR477_REMARK_ID, "--issue", "MONO-999"]).status, 0);
  const w3 = startPersistentWatcher(t, root, { clockFile, nowMs: nowMs + 60_000, env: gh.env });
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.doesNotMatch(w3.stdout(), /EVENT:late-remark\b/);
  await w3.stop();
});

test("MONO-854 blockers 3 & 4: A/B ordering, partial PR failure saves other PRs, edits re-enter pending, and 14-day window prunes old PRs/acks", async t => {
  const root = makeRoot(t);
  const nowMs = Date.parse("2026-12-09T16:30:00.000Z");

  // Seed 20 old PRs & acks (> 14 days old) to verify bounded pruning.
  const oldPrs = {}, oldAcked = {};
  for (let i = 1; i <= 20; i++) {
    const oldDate = new Date(nowMs - (15 + i) * 24 * 60 * 60 * 1000).toISOString();
    oldPrs[String(100 + i)] = { mergedAt: oldDate, updatedAt: oldDate, seen: { [`OLD_${i}`]: { updatedAt: oldDate } } };
    oldAcked[`OLD_${i}`] = { id: `OLD_${i}`, pr: 100 + i, mergedAt: oldDate, issue: `MONO-${i}`, updatedAt: oldDate, ackedAt: oldDate };
  }
  atomicJson(lateRemarksFile(root), {
    schemaVersion: 2,
    repos: { "darkdepot/mono": { lastScanAt: null, prs: oldPrs, pending: {}, acked: oldAcked } },
  });

  // PR #478 (B, newer remark) succeeds while PR #477 (A, older remark) fails on pass 1!
  let failPr477 = true;
  let pr478UpdatedAt = "2026-12-09T16:25:00Z";
  const reviewB = {
    id: "PRR_B_478",
    body: "Original P1 review on PR B without updatedAt",
    state: "COMMENTED",
    submittedAt: "2026-12-09T16:25:00Z",
    url: "https://github.com/darkdepot/mono/pull/478#pullrequestreview-999",
    author: { __typename: "Bot", login: "greptile-apps" },
  };
  let pr478FetchCount = 0;

  const mockGh = (...ghArgs) => {
    const joined = ghArgs.join(" ");
    if (ghArgs[1] === "graphql" && joined.includes("pullRequests(states:MERGED")) {
      return {
        data: {
          repository: {
            pullRequests: {
              nodes: [
                { number: 478, mergedAt: "2026-12-09T16:20:00Z", updatedAt: pr478UpdatedAt },
                { number: 477, mergedAt: PR477_MERGED_AT, updatedAt: PR477_UPDATED_AT },
                // Outside 14-day window -> must stop pagination and be ignored.
                { number: 200, mergedAt: "2026-11-01T10:00:00Z", updatedAt: "2026-11-01T10:00:02Z" },
              ],
              pageInfo: { hasNextPage: true, endCursor: "should-not-fetch" },
            },
          },
        },
      };
    }
    if (joined.includes("477") && failPr477) throw new Error("PR 477 transient 503");
    if (joined.includes("478")) pr478FetchCount += 1;
    if (ghArgs[1] === "graphql" && joined.includes("reviews(first:100")) {
      const is478 = joined.includes("number=478");
      return {
        data: {
          repository: {
            pullRequest: {
              reviews: { nodes: is478 ? [reviewB] : [PR477_EMPTY_REVIEW], pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        },
      };
    }
    if (joined.includes("pulls/477/comments")) return [[PR477_INLINE_REMARK]];
    return [[]];
  };

  // Pass 1: PR #477 fails, PR #478 succeeds and IS STILL SAVED, and all 20 old PRs/acks are pruned!
  const pass1 = await scanLateRemarks({ root, nowMs, ghJson: mockGh, power: () => [] });
  assert.equal(pass1.busy, false);
  assert.equal(pass1.errors.length, 1);
  assert.equal(pass1.errors[0].pr, 477);

  const after1 = readLateRemarksJournal(root).repos["darkdepot/mono"];
  assert.deepEqual(Object.keys(after1.prs), ["478"], "PR #478 saved while old PRs > 14d are pruned");
  assert.deepEqual(Object.keys(after1.acked), [], "old acked entries > 14d are pruned");
  assert.deepEqual(Object.keys(after1.pending), ["PRR_B_478"]);
  assert.equal(after1.lastScanAt, null, "partial PR failure leaves lastScanAt unset so PR #477 retries next pass");

  // Ack PR B's newer remark BEFORE PR A (#477) has ever been read!
  const ackB = ackLateRemark({ root, remarkId: "PRR_B_478", issue: "MONO-902", nowMs: nowMs + 1000 });
  assert.equal(ackB.pendingCount, 0);

  // Pass 2: PR #477 recovers -> PR A's OLDER remark (16:21Z < 16:25Z) IS STILL FOUND, while unchanged PR #478 is NOT refetched!
  failPr477 = false;
  const fetchesBefore = pr478FetchCount;
  const pass2 = await scanLateRemarks({ root, nowMs: nowMs + 2000, ghJson: mockGh, power: () => [] });
  assert.equal(pass2.errors.length, 0);
  assert.equal(pr478FetchCount, fetchesBefore, "unchanged PR #478 must not be refetched");
  const after2 = readLateRemarksJournal(root).repos["darkdepot/mono"];
  assert.deepEqual(Object.keys(after2.pending), [PR477_REMARK_ID], "older PR A remark still found after newer PR B was acked");
  assert.ok(after2.lastScanAt, "clean pass stamps lastScanAt");

  // Edit PR B's review body (no updatedAt on review) -> PR #478 updatedAt bumps -> re-enters pending with emittedAt: null!
  reviewB.body = "Edited P1 review body on PR B";
  pr478UpdatedAt = "2026-12-09T17:00:00Z";
  const pass3 = await scanLateRemarks({ root, nowMs: nowMs + 35 * 60 * 1000, ghJson: mockGh, power: () => [] });
  assert.equal(pass3.errors.length, 0);
  const pendingB = readLateRemarksJournal(root).repos["darkdepot/mono"].pending["PRR_B_478"];
  assert.ok(pendingB, "edited review body must re-enter pending");
  assert.equal(pendingB.emittedAt, null);
  assert.equal(pendingB.updatedAt, "2026-12-09T17:00:00.000Z");

  // Mark emitted, bump PR updatedAt again without editing body -> stays emitted (no duplicate).
  markLateRemarksEmitted(root, [{ ...pendingB, repo: "darkdepot/mono" }], { nowMs: nowMs + 35 * 60 * 1000 });
  pr478UpdatedAt = "2026-12-09T17:12:00Z";
  await scanLateRemarks({ root, nowMs: nowMs + 50 * 60 * 1000, ghJson: mockGh, power: () => [] });
  assert.ok(readLateRemarksJournal(root).repos["darkdepot/mono"].pending["PRR_B_478"].emittedAt, "unchanged edit must keep emittedAt");
});

test("MONO-854 blocker 5: busy lock skips pass instantly without Atomics.wait, and 10m awake cadence excludes Mac sleep", async t => {
  const root = makeRoot(t);
  const nowMs = Date.parse("2026-12-09T18:38:00.000Z");

  // 1. Live lock held by this process -> scanLateRemarks and markLateRemarksEmitted skip instantly (< 500ms, 0 gh calls).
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
  const elapsed = Date.now() - t0;
  assert.equal(busyScan.busy, true);
  assert.equal(ghCalls, 0);
  assert.ok(elapsed < 500, `busy lock must skip immediately without blocking, took ${elapsed}ms`);

  const t1 = Date.now();
  const busyMark = markLateRemarksEmitted(root, [{ repo: "darkdepot/mono", id: "R1", updatedAt: new Date(nowMs).toISOString(), bodyDigest: "d" }]);
  assert.equal(busyMark.locked, false);
  assert.ok(Date.now() - t1 < 500, "markLateRemarksEmitted must not block on busy lock");

  // Persistent watcher with live lock still writes watcher.json immediately and never invokes gh.
  const gh = installFakeGh(root, { failAll: "must not be called while lock is busy" });
  const w = startPersistentWatcher(t, root, { extraArgs: ["--repo", "darkdepot/mono"], env: gh.env });
  assert.ok(await waitFor(() => fs.existsSync(path.join(root, "watcher.json")), 5_000), "watcher must stay responsive with busy lock");
  assert.equal(gh.readCalls().length, 0);
  await w.stop();
  fs.unlinkSync(lateRemarksLockFile(root));

  // 2. 10-minute awake cadence excludes 2-hour Mac sleep + DarkWake.
  const lastScanMs = Date.parse("2026-12-09T16:30:00.000Z");
  const power = parsePmsetLog([
    `${pmsetTimestampUtc(Date.parse("2026-12-09T16:35:00Z"))} Sleep               \tEntering Sleep state due to 'Clamshell Sleep' Using AC (Charge:100%)`,
    `${pmsetTimestampUtc(Date.parse("2026-12-09T17:30:00Z"))} DarkWake            \tDarkWake from Deep Idle : due to rtc/Maintenance Using AC (Charge:100%)`,
    `${pmsetTimestampUtc(Date.parse("2026-12-09T17:31:00Z"))} Sleep               \tEntering Sleep state due to 'Maintenance Sleep' Using AC (Charge:100%)`,
    `${pmsetTimestampUtc(Date.parse("2026-12-09T18:35:00Z"))} Wake                \tWake from Deep Idle : due to UserActivity Using AC (Charge:100%)`,
  ].join("\n"));
  atomicJson(lateRemarksFile(root), {
    schemaVersion: 2,
    repos: { "darkdepot/mono": { lastScanAt: new Date(lastScanMs).toISOString(), prs: {}, pending: {}, acked: {} } },
  });

  // 18:38:00Z => 8m awake (< 10m) despite 2h08m wall -> skipped, 0 gh calls.
  const beforeDue = await scanLateRemarks({
    root, nowMs: Date.parse("2026-12-09T18:38:00.000Z"), power: () => power,
    ghJson: () => { ghCalls += 1; return { data: { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }; },
  });
  assert.deepEqual(beforeDue.skipped, ["darkdepot/mono"]);
  assert.equal(ghCalls, 0);

  // 18:41:00Z => 11m awake (>= 10m) -> scans gh!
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

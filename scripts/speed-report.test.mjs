import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "./test-fixtures/shard.mjs";
import {
  buildSpeedReport,
  extractIssueKey,
  fetchLinearProjectsApi,
  fetchMergedPrs,
  formatMarkdownReport,
  normalizeLinearApiKey,
  parseArgs,
  parseCollectorLog,
  parseLedger,
  resolveProductTeam,
} from "./speed-report.mjs";

const CLI = fileURLToPath(new URL("./speed-report.mjs", import.meta.url));

function makeFixtureRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-speed-report-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "reports"), { recursive: true });
  fs.mkdirSync(path.join(dir, "consumed", "MONO-201-a1", "retired", "reports"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dispatch", "MONO-201-a1"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dispatch-src", "MONO-201", "idea"), { recursive: true });

  // Local Linear project snapshot with mono-idea + mono-package markers
  fs.writeFileSync(
    path.join(dir, "dispatch-src", "MONO-201", "idea", "idea-records.json"),
    JSON.stringify({
      complete: true,
      comments: [
        {
          id: "c-idea-1",
          createdAt: "2026-12-16T06:00:00Z",
          body: "Approved\nmono-idea: approved project=11111111-1111-4111-8111-111111111111 sha256=aaa",
        },
        {
          id: "c-pkg-1",
          createdAt: "2026-12-16T07:30:00Z",
          body: "Recorded\nmono-package: recorded project=11111111-1111-4111-8111-111111111111 version=1",
        },
        {
          id: "c-start-1",
          createdAt: "2026-12-16T07:45:00Z",
          body: "Start\nmono-package: start project=11111111-1111-4111-8111-111111111111 issues=T1:MONO-201,T2:MONO-202 by=owner",
        },
      ],
    }),
  );

  // Ledger with DISPATCHED, gate-ack, LANDED, and a project key P-MONO-414 that must NOT match as MONO-414
  fs.writeFileSync(
    path.join(dir, "ledger.md"),
    [
      "- 2026-12-16T08:00:00Z DISPATCHED MONO-201 a1: dispatch/MONO-201-a1/dispatch.md",
      "- 2026-12-16T08:05:00Z MONO-201 a1 gate-ack gates-passed consumed applied: Backlog->In Progress",
      "- 2026-12-16T10:00:00Z LANDED {\"repo\":\"darkdepot/mono\",\"issue\":\"MONO-201\",\"attempt\":1,\"pr\":101,\"mergedAt\":\"2026-12-16T10:00:00Z\"}",
      "- 2026-12-17T09:00:00Z P-MONO-414 note without issue dispatch",
      "- 2026-12-17T10:00:00Z DISPATCHED MONO-203 a1: dispatch/MONO-203-a1/dispatch.md",
    ].join("\n") + "\n",
  );

  // Collector logs: MONO-201 in consumed/retired, MONO-203 in reports/
  fs.writeFileSync(
    path.join(dir, "consumed", "MONO-201-a1", "retired", "reports", "MONO-201-collector-a1.log"),
    [
      "2026-12-16T08:00:01Z started",
      "2026-12-16T08:20:00Z admitted round 1 preflight-collect:aaaa1111:1",
      "2026-12-16T08:50:00Z round 1 preflight-collect:aaaa1111:1: done",
      "2026-12-16T08:55:00Z admitted round 2 preflight-collect:bbbb2222:2",
      "2026-12-16T09:15:00Z round 2 preflight-collect:bbbb2222:2: done",
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(dir, "reports", "MONO-203-collector-a1.log"),
    [
      "2026-12-17T10:00:01Z started",
      "2026-12-17T10:10:00Z admitted round 1 preflight-collect:cccc3333:1",
      "2026-12-17T10:20:00Z round 1 preflight-collect:cccc3333:1: done",
      "2026-12-17T10:20:05Z ci wait start cccc3333",
      "2026-12-17T10:22:05Z ci wait end cccc3333 green",
    ].join("\n") + "\n",
  );

  return dir;
}

test("extractIssueKey skips P-* project and I-* initiative prefixes", () => {
  assert.equal(extractIssueKey("P-MONO-414"), null);
  assert.equal(extractIssueKey("I-30"), null);
  assert.equal(extractIssueKey("P-MONO-414 MONO-907 fix"), "MONO-907");
  assert.equal(extractIssueKey("sasha/MONO-1084-direct-start"), "MONO-1084");
  assert.equal(extractIssueKey("mono/mono-907"), "MONO-907");
  assert.equal(extractIssueKey("sasha/fix-W-240-check"), "W-240");
});

test("parseLedger and parseCollectorLog parse stamps without creating files", (t) => {
  const root = makeFixtureRoot(t);
  const { dispatches, gateAcks, landed } = parseLedger(path.join(root, "ledger.md"));
  assert.equal(dispatches.get("MONO-201"), Date.parse("2026-12-16T08:00:00Z"));
  assert.equal(dispatches.has("MONO-414"), false);
  assert.equal(gateAcks.get("MONO-201"), Date.parse("2026-12-16T08:05:00Z"));
  assert.equal(landed.get("MONO-201")?.pr, 101);

  const col = parseCollectorLog(path.join(root, "reports", "MONO-203-collector-a1.log"));
  assert.equal(col.rounds.length, 1);
  assert.equal(col.rounds[0].doneAt - col.rounds[0].admittedAt, 10 * 60_000);
  assert.equal(col.ciWaits.length, 1);
  assert.equal(col.ciWaits[0].end - col.ciWaits[0].start, 2 * 60_000);
});

test("buildSpeedReport computes all 4 metrics, deduplicates split PRs per task, and ranks 3 slowest steps", async (t) => {
  const root = makeFixtureRoot(t);
  const linearJsonPath = path.join(root, "linear-export.json");
  fs.writeFileSync(
    linearJsonPath,
    JSON.stringify({
      projects: [
        {
          id: "22222222-2222-4222-8222-222222222222",
          identifier: "P-MONO-999",
          name: "Short package",
          createdAt: "2026-12-17T06:00:00Z",
          comments: [
            {
              id: "c-short",
              createdAt: "2026-12-17T06:20:00Z",
              body: "mono-package: start project=22222222-2222-4222-8222-222222222222 mode=short issues=T1:MONO-204 by=owner",
            },
          ],
        },
      ],
    }),
  );

  const mockGh = (args) => {
    const endpoint = args[1] || "";
    if (endpoint.startsWith("repos/darkdepot/mono/pulls?")) {
      return [
        // MONO-201 split into two PRs: counts as 2 merged PRs/day, 1 task ending at #102
        {
          number: 101,
          title: "MONO-201 (1/2)",
          head: { ref: "sasha/MONO-201-part1", sha: "sha101" },
          created_at: "2026-12-16T08:15:00Z",
          updated_at: "2026-12-16T09:30:00Z",
          merged_at: "2026-12-16T09:30:00Z",
        },
        {
          number: 102,
          title: "MONO-201 (2/2)",
          head: { ref: "sasha/MONO-201-part2", sha: "sha102" },
          created_at: "2026-12-16T09:35:00Z",
          updated_at: "2026-12-16T10:00:00Z",
          merged_at: "2026-12-16T10:00:00Z",
        },
        // MONO-202 started via mono-package: start (no DISPATCHED line)
        {
          number: 103,
          title: "MONO-202 start-record task",
          head: { ref: "sasha/MONO-202-direct", sha: "sha103" },
          created_at: "2026-12-16T08:05:00Z",
          updated_at: "2026-12-16T08:25:00Z",
          merged_at: "2026-12-16T08:25:00Z",
        },
        // MONO-203 dispatched on Dec 17
        {
          number: 104,
          title: "MONO-203 fast task",
          head: { ref: "sasha/MONO-203-fast", sha: "sha104" },
          created_at: "2026-12-17T10:12:00Z",
          updated_at: "2026-12-17T10:30:00Z",
          merged_at: "2026-12-17T10:30:00Z",
        },
        // Un-dispatched PR on Dec 17: still counts in merged PRs/day
        {
          number: 105,
          title: "docs tweak",
          head: { ref: "sasha/docs-tweak", sha: "sha105" },
          created_at: "2026-12-17T12:00:00Z",
          updated_at: "2026-12-17T12:05:00Z",
          merged_at: "2026-12-17T12:05:00Z",
        },
      ];
    }
    if (endpoint.includes("/commits?")) return [];
    if (endpoint.includes("/commits/sha102/check-suites")) {
      return {
        check_suites: [
          { conclusion: "success", latest_check_runs_count: 25, created_at: "2026-12-16T09:16:00Z", updated_at: "2026-12-16T09:20:00Z" },
        ],
      };
    }
    if (endpoint.includes("/commits/sha103/check-suites")) {
      return {
        check_suites: [
          { conclusion: "success", latest_check_runs_count: 25, created_at: "2026-12-16T08:10:00Z", updated_at: "2026-12-16T08:13:00Z" },
        ],
      };
    }
    if (endpoint.includes("/commits/sha104/check-suites")) {
      return {
        check_suites: [
          { conclusion: "success", latest_check_runs_count: 25, created_at: "2026-12-17T10:20:00Z", updated_at: "2026-12-17T10:22:00Z" },
        ],
      };
    }
    return [];
  };

  const report = await buildSpeedReport({
    root,
    repo: "darkdepot/mono",
    since: "2026-12-15",
    until: "2026-12-17",
    linearJson: linearJsonPath,
    env: {},
    ghJson: mockGh,
  });

  // (1) idea -> package: 90 min (local snapshot) and 20 min (short package in linear-json) => median 55 min
  assert.equal(report.ideaToPackage.summary.n, 2);
  assert.equal(report.ideaToPackage.summary.medianMin, 55);

  // (2) task start -> merged: MONO-201 (120m), MONO-202 (40m from start record), MONO-203 (30m) => median 40m
  assert.equal(report.taskStartToMerged.summary.n, 3);
  assert.equal(report.taskStartToMerged.summary.medianMin, 40);

  // (3) merged PRs/day across Dec 15 (0), Dec 16 (3), Dec 17 (2) => total 5, median 2
  assert.equal(report.mergedPrsPerDay.totalMergedPrs, 5);
  assert.equal(report.mergedPrsPerDay.days, 3);
  assert.deepEqual(report.mergedPrsPerDay.perDay, [
    { date: "2026-12-15", count: 0 },
    { date: "2026-12-16", count: 3 },
    { date: "2026-12-17", count: 2 },
  ]);

  // (4) per-step breakdown & 3 slowest steps (DISPATCHED tasks only: MONO-201, MONO-203; excludes MONO-202)
  assert.equal(report.slowestSteps.length, 3);
  const byId = new Map(report.steps.map((s) => [s.id, s]));
  // dispatch -> first push uses real push/PR creation only (ignores review start 10:10): MONO-201=15m, MONO-203=12m => median 13.5m
  assert.equal(byId.get("dispatch_to_first_push").n, 2);
  assert.equal(byId.get("dispatch_to_first_push").medianMin, 13.5);
  assert.equal(byId.get("review_rounds_total").medianMin, 30); // MONO-201=50m, MONO-203=10m -> median 30m
  assert.equal(byId.get("ci_green_run").n, 2);
  assert.equal(byId.get("ci_green_run").medianMin, 3); // MONO-201=4m, MONO-203=2m -> median 3m (MONO-202 excluded)
  assert.equal(byId.get("last_review_to_merge").medianMin, 27.5); // MONO-201=45m, MONO-203=10m -> median 27.5m
  assert.equal(byId.get("ci_green_to_merge").n, 2);
  assert.equal(byId.get("ci_green_to_merge").medianMin, 24); // MONO-201=40m, MONO-203=8m -> median 24m (MONO-202 excluded)
  assert.equal(report.slowestSteps[0].id, "review_rounds_total");
  assert.equal(report.slowestSteps[1].id, "last_review_to_merge");
  assert.equal(report.slowestSteps[2].id, "ci_green_to_merge");

  const md = formatMarkdownReport(report);
  assert.match(md, /# Speed Report — darkdepot\/mono/);
  assert.match(md, /idea → package/);
  assert.match(md, /task start → merged/);
  assert.match(md, /## 3 Slowest Steps/);
  assert.match(md, /50 PR\/day/);
});

test("CLI --help exits 0 and parseArgs validates required flags", () => {
  const res = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
  assert.equal(res.status, 0);
  assert.match(res.stderr, /--root/);
  assert.throws(() => parseArgs(["--repo", "bad-repo", "--root", "/tmp", "--since", "2026-12-15"]), /--repo/);
});

test("regression #1: invalid LINEAR_API_KEY with embedded newline never leaks key or headers", async (t) => {
  const root = makeFixtureRoot(t);
  const secretKey = "lin_api_SUPERSECRET_999\ninjected-header: evil";
  let fetchCalled = false;

  assert.equal(normalizeLinearApiKey(secretKey), null);
  assert.equal(normalizeLinearApiKey("  lin_api_valid_trimmed\n"), "lin_api_valid_trimmed");
  await assert.rejects(
    () => fetchLinearProjectsApi("2026-12-15T00:00:00Z", secretKey, fetch, { teamKey: "MONO" }),
    (err) => err.message === "LINEAR_API_KEY invalid" && !err.message.includes("SUPERSECRET"),
  );

  // Even if fetchImpl throws an error containing the key or header text, it is never echoed.
  await assert.rejects(
    () => fetchLinearProjectsApi(
      "2026-12-15T00:00:00Z",
      "lin_api_LEAKME_777",
      async () => { throw new TypeError('Headers.append: authorization "lin_api_LEAKME_777" rejected'); },
      { teamKey: "MONO" },
    ),
    (err) => err.message === "LINEAR_API_KEY invalid" && !err.message.includes("LEAKME") && !err.message.includes("authorization"),
  );

  const report = await buildSpeedReport({
    root,
    repo: "darkdepot/mono",
    since: "2026-12-15",
    until: "2026-12-17",
    env: { LINEAR_API_KEY: secretKey },
    ghJson: () => [],
    fetchImpl: async () => { fetchCalled = true; throw new Error("should not be called"); },
  });
  assert.equal(fetchCalled, false);
  assert.ok(report.notes.some((n) => n.includes("LINEAR_API_KEY invalid")));
  const serialized = JSON.stringify(report) + "\n" + formatMarkdownReport(report);
  assert.equal(serialized.includes("SUPERSECRET"), false);
  assert.equal(serialized.includes("lin_api_"), false);
  assert.equal(serialized.includes("injected-header"), false);
  assert.equal(/authorization/i.test(serialized), false);
});

test("regression #2: Linear projects query filters by --root team/product and excludes foreign projects", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-speed-team-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "workbench"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "workbench", "products.json"),
    JSON.stringify([
      { product: "mono-agent-workflow", repository: "darkdepot/mono", teamName: "Mono", teamKey: "MONO", teamId: "5042d156-099a-4bcd-8880-447b1dea2ebe" },
      { product: "zeni", repository: "darkdepot/zeni", teamName: "Zeni", teamKey: "ZENI", teamId: "fccd623f-04d1-413f-a10e-41e92c713d90" },
    ]),
  );

  const team = resolveProductTeam(root, "darkdepot/mono");
  assert.equal(team?.teamKey, "MONO");

  let sentBody = null;
  let sentAuth = null;
  const mockFetch = async (_url, init) => {
    sentBody = JSON.parse(init.body);
    sentAuth = init.headers.authorization;
    return {
      ok: true,
      json: async () => ({
        data: {
          projects: {
            nodes: [
              {
                id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                slugId: "mono-fast",
                name: "Mono project",
                createdAt: "2026-12-16T06:00:00Z",
                teams: { nodes: [{ id: "5042d156-099a-4bcd-8880-447b1dea2ebe", key: "MONO", name: "Mono" }] },
                comments: {
                  nodes: [
                    { id: "m1", createdAt: "2026-12-16T06:20:00Z", body: "mono-package: recorded project=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
                  ],
                },
              },
              {
                id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                slugId: "zeni-slow",
                name: "Foreign Zeni project",
                createdAt: "2026-12-16T01:00:00Z",
                teams: { nodes: [{ id: "fccd623f-04d1-413f-a10e-41e92c713d90", key: "ZENI", name: "Zeni" }] },
                comments: {
                  nodes: [
                    { id: "z1", createdAt: "2026-12-16T09:20:00Z", body: "mono-package: recorded project=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
                  ],
                },
              },
            ],
          },
        },
      }),
    };
  };

  const report = await buildSpeedReport({
    root,
    repo: "darkdepot/mono",
    since: "2026-12-15",
    until: "2026-12-17",
    env: { LINEAR_API_KEY: "  lin_api_ok_123\n" },
    ghJson: () => [],
    fetchImpl: mockFetch,
  });

  assert.equal(sentAuth, "lin_api_ok_123");
  assert.match(sentBody.query, /accessibleTeams:\s*\{\s*some:\s*\{\s*key:\s*\{\s*eq:\s*\$teamKey/);
  assert.equal(sentBody.variables.teamKey, "MONO");
  assert.equal(report.ideaToPackage.summary.n, 1);
  assert.equal(report.ideaToPackage.summary.medianMin, 20);
  assert.equal(report.ideaToPackage.cycles[0].name, "Mono project");
});

test("regression #3: fetchMergedPrs deduplicates PRs across shifted GitHub pages", () => {
  const sinceMs = Date.parse("2026-12-15T00:00:00Z");
  const untilMs = Date.parse("2026-12-17T23:59:59Z");
  const makePr = (num) => ({
    number: num,
    title: `PR #${num}`,
    head: { ref: `sasha/pr-${num}`, sha: `sha${num}` },
    created_at: "2026-12-16T08:00:00Z",
    updated_at: "2026-12-16T09:00:00Z",
    merged_at: "2026-12-16T09:00:00Z",
  });
  const page1 = Array.from({ length: 100 }, (_, i) => makePr(200 - i)); // #200 .. #101
  const page2 = [makePr(101), makePr(100)]; // shifted overlap: #101 repeated on page 2

  const merged = fetchMergedPrs("darkdepot/mono", sinceMs, untilMs, (args) => {
    const endpoint = args[1] || "";
    if (endpoint.endsWith("&page=1")) return page1;
    if (endpoint.endsWith("&page=2")) return page2;
    return [];
  });

  assert.equal(merged.length, 101);
  assert.equal(new Set(merged.map((p) => p.number)).size, 101);
});

test("regression #4: dispatch -> first push uses real push or PR creation, never local commits or review start", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-speed-push-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "ledger.md"),
    [
      "- 2026-12-16T10:00:00Z DISPATCHED MONO-301 a1: dispatch/MONO-301-a1/dispatch.md",
      "- 2026-12-16T10:00:00Z DISPATCHED MONO-302 a1: dispatch/MONO-302-a1/dispatch.md",
    ].join("\n") + "\n",
  );
  // Collector admits round 1 BEFORE real push on both tasks
  fs.writeFileSync(
    path.join(root, "reports", "MONO-301-collector-a1.log"),
    "2026-12-16T10:05:00Z admitted round 1 preflight-collect:aaa:1\n2026-12-16T10:07:00Z round 1 preflight-collect:aaa:1: done\n",
  );
  fs.writeFileSync(
    path.join(root, "reports", "MONO-302-collector-a1.log"),
    "2026-12-16T10:05:00Z admitted round 1 preflight-collect:bbb:1\n2026-12-16T10:07:00Z round 1 preflight-collect:bbb:1: done\n",
  );

  const mockGh = (args) => {
    const endpoint = args[1] || "";
    if (endpoint.includes("/pulls/") && endpoint.includes("/commits")) {
      throw new Error("must not query local commit dates");
    }
    if (endpoint.startsWith("repos/darkdepot/mono/pulls?")) {
      return [
        // MONO-301: no push before PR creation -> uses PR created_at (10:15 = 15m)
        {
          number: 301,
          title: "MONO-301",
          head: { ref: "sasha/MONO-301", sha: "sha301" },
          created_at: "2026-12-16T10:15:00Z",
          updated_at: "2026-12-16T10:30:00Z",
          merged_at: "2026-12-16T10:30:00Z",
        },
        // MONO-302: head pushed at 10:11 (before PR created at 10:15) -> uses real push (11m)
        {
          number: 302,
          title: "MONO-302",
          head: { ref: "sasha/MONO-302", sha: "sha302" },
          created_at: "2026-12-16T10:15:00Z",
          updated_at: "2026-12-16T10:30:00Z",
          merged_at: "2026-12-16T10:30:00Z",
        },
      ];
    }
    if (endpoint.includes("/issues/301/timeline")) {
      return [{ event: "committed", created_at: null, committer: { date: "2026-12-16T10:02:00Z" } }];
    }
    if (endpoint.includes("/issues/302/timeline")) {
      return [
        { event: "committed", created_at: null, committer: { date: "2026-12-16T10:02:00Z" } },
        { event: "pushed", created_at: "2026-12-16T10:11:00Z" },
      ];
    }
    if (endpoint.includes("/commits/sha301/check-suites")) {
      return {
        check_suites: [
          { conclusion: "success", latest_check_runs_count: 10, created_at: "2026-12-16T10:15:10Z", updated_at: "2026-12-16T10:17:10Z" },
        ],
      };
    }
    if (endpoint.includes("/commits/sha302/check-suites")) {
      return {
        check_suites: [
          { conclusion: "success", latest_check_runs_count: 10, created_at: "2026-12-16T10:15:10Z", updated_at: "2026-12-16T10:17:10Z" },
        ],
      };
    }
    return [];
  };

  const report = await buildSpeedReport({
    root,
    repo: "darkdepot/mono",
    since: "2026-12-15",
    until: "2026-12-17",
    env: {},
    ghJson: mockGh,
  });

  const byIssue = new Map(report.taskStartToMerged.tasks.map((task) => [task.issue, task]));
  assert.equal(byIssue.get("MONO-301").steps.dispatchToFirstPushMs, 15 * 60_000);
  assert.equal(byIssue.get("MONO-302").steps.dispatchToFirstPushMs, 11 * 60_000);
  const step = report.steps.find((s) => s.id === "dispatch_to_first_push");
  assert.equal(step.medianMin, 13);
});

test("regression #5: post-merge check suite is ignored; latest completed-before-merge run is picked", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-speed-postmerge-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "ledger.md"), "- 2026-12-16T09:40:00Z DISPATCHED MONO-401 a1: dispatch/MONO-401-a1/dispatch.md\n");

  const mockGh = (args) => {
    const endpoint = args[1] || "";
    if (endpoint.startsWith("repos/darkdepot/mono/pulls?")) {
      return [{
        number: 401,
        title: "MONO-401",
        head: { ref: "sasha/MONO-401", sha: "sha401" },
        created_at: "2026-12-16T09:45:00Z",
        updated_at: "2026-12-16T10:10:00Z",
        merged_at: "2026-12-16T10:10:00Z",
      }];
    }
    if (endpoint.includes("/commits/sha401/check-suites")) {
      return {
        check_suites: [
          // Earlier pre-merge run (4m)
          { status: "completed", conclusion: "success", latest_check_runs_count: 10, created_at: "2026-12-16T09:50:00Z", updated_at: "2026-12-16T09:54:00Z" },
          // Latest pre-merge run (2m, finished 8m before merge at 10:10)
          { status: "completed", conclusion: "success", latest_check_runs_count: 25, created_at: "2026-12-16T10:00:00Z", updated_at: "2026-12-16T10:02:00Z" },
          // Post-merge run finishing 30s AFTER merge -> MUST be ignored
          { status: "completed", conclusion: "success", latest_check_runs_count: 5, created_at: "2026-12-16T10:10:05Z", updated_at: "2026-12-16T10:10:30Z" },
        ],
      };
    }
    return [];
  };

  const report = await buildSpeedReport({
    root,
    repo: "darkdepot/mono",
    since: "2026-12-15",
    until: "2026-12-17",
    env: {},
    ghJson: mockGh,
  });

  const byId = new Map(report.steps.map((s) => [s.id, s]));
  assert.equal(byId.get("ci_green_to_merge").medianMin, 8);
  assert.equal(byId.get("ci_green_run").medianMin, 2);
});

test("regression #6: GitHub unreachable marks CI metrics unavailable instead of summing collector ciWaits", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-speed-ci-unavail-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  fs.writeFileSync(path.join(root, "ledger.md"), "- 2026-12-16T10:00:00Z DISPATCHED MONO-501 a1: dispatch/MONO-501-a1/dispatch.md\n");
  // Collector log with failed earlier heads (7m + 5m) + final head (2m) = 14m total
  fs.writeFileSync(
    path.join(root, "reports", "MONO-501-collector-a1.log"),
    [
      "2026-12-16T10:05:00Z ci wait start aaaa1111",
      "2026-12-16T10:12:00Z ci wait end aaaa1111 failure",
      "2026-12-16T10:13:00Z ci wait start bbbb2222",
      "2026-12-16T10:18:00Z ci wait end bbbb2222 failure",
      "2026-12-16T10:20:00Z ci wait start cccc3333",
      "2026-12-16T10:22:00Z ci wait end cccc3333 success",
    ].join("\n") + "\n",
  );

  const pr = {
    number: 501,
    title: "MONO-501",
    head: { ref: "sasha/MONO-501", sha: "cccc3333" },
    created_at: "2026-12-16T10:04:00Z",
    updated_at: "2026-12-16T10:25:00Z",
    merged_at: "2026-12-16T10:25:00Z",
  };

  // Case A: GitHub check-suites unreachable -> mark unavailable (never 14m)
  const reportOffline = await buildSpeedReport({
    root,
    repo: "darkdepot/mono",
    since: "2026-12-15",
    until: "2026-12-17",
    env: {},
    ghJson: (args) => {
      const endpoint = args[1] || "";
      if (endpoint.startsWith("repos/darkdepot/mono/pulls?")) return [pr];
      if (endpoint.includes("/check-suites")) throw new Error("network unreachable");
      return [];
    },
  });
  const offlineById = new Map(reportOffline.steps.map((s) => [s.id, s]));
  assert.equal(offlineById.get("ci_green_run").n, 0);
  assert.equal(offlineById.get("ci_green_run").medianMin, null);
  assert.equal(offlineById.get("ci_green_run").unavailable, true);
  assert.equal(offlineById.get("ci_green_to_merge").unavailable, true);
  assert.ok(reportOffline.notes.some((n) => /check-suites unreachable/i.test(n)));
  assert.match(formatMarkdownReport(reportOffline), /CI green \(final head run\) \| unavailable \| unavailable \| n=0 \| unavailable \(GitHub unreachable\)/);

  // Case B: GitHub reachable -> uses final head run (2m), ignoring earlier failed heads
  const reportOnline = await buildSpeedReport({
    root,
    repo: "darkdepot/mono",
    since: "2026-12-15",
    until: "2026-12-17",
    env: {},
    ghJson: (args) => {
      const endpoint = args[1] || "";
      if (endpoint.startsWith("repos/darkdepot/mono/pulls?")) return [pr];
      if (endpoint.includes("/commits/cccc3333/check-suites")) {
        return {
          check_suites: [
            { status: "completed", conclusion: "success", latest_check_runs_count: 25, created_at: "2026-12-16T10:20:00Z", updated_at: "2026-12-16T10:22:00Z" },
          ],
        };
      }
      return [];
    },
  });
  const onlineById = new Map(reportOnline.steps.map((s) => [s.id, s]));
  assert.equal(onlineById.get("ci_green_run").n, 1);
  assert.equal(onlineById.get("ci_green_run").medianMin, 2);
  assert.equal(onlineById.get("ci_green_run").unavailable, false);
});

test("regression #7: Dispatched Tasks table includes only tasks with a DISPATCHED ledger line", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-speed-dispatched-only-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "dispatch-src", "MONO-601", "idea"), { recursive: true });
  fs.mkdirSync(path.join(root, "dispatch", "MONO-603-a1"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "dispatch-src", "MONO-601", "idea", "idea-records.json"),
    JSON.stringify({
      comments: [{
        id: "c-start",
        createdAt: "2026-12-16T09:00:00Z",
        body: "mono-package: start project=33333333-3333-4333-8333-333333333333 issues=T1:MONO-601,T2:MONO-602 by=owner",
      }],
    }),
  );
  // Only MONO-601 has a DISPATCHED line; MONO-602 only has mono-package:start; MONO-603 only has spawn.json/workers.json
  fs.writeFileSync(path.join(root, "ledger.md"), "- 2026-12-16T10:00:00Z DISPATCHED MONO-601 a1: dispatch/MONO-601-a1/dispatch.md\n");
  fs.writeFileSync(path.join(root, "dispatch", "MONO-603-a1", "spawn.json"), JSON.stringify({ spawned_at: "2026-12-16T10:00:00Z" }));
  fs.writeFileSync(path.join(root, "workers.json"), JSON.stringify({ "MONO-603": { spawned_at: "2026-12-16T10:00:00Z" } }));

  const mockGh = (args) => {
    const endpoint = args[1] || "";
    if (endpoint.startsWith("repos/darkdepot/mono/pulls?")) {
      return [
        { number: 601, title: "MONO-601", head: { ref: "sasha/MONO-601", sha: "sha601" }, created_at: "2026-12-16T10:05:00Z", updated_at: "2026-12-16T10:15:00Z", merged_at: "2026-12-16T10:15:00Z" },
        { number: 602, title: "MONO-602", head: { ref: "sasha/MONO-602", sha: "sha602" }, created_at: "2026-12-16T10:05:00Z", updated_at: "2026-12-16T10:25:00Z", merged_at: "2026-12-16T10:25:00Z" },
        { number: 603, title: "MONO-603", head: { ref: "sasha/MONO-603", sha: "sha603" }, created_at: "2026-12-16T10:05:00Z", updated_at: "2026-12-16T10:35:00Z", merged_at: "2026-12-16T10:35:00Z" },
      ];
    }
    if (endpoint.includes("/commits/sha601/check-suites")) {
      return { check_suites: [{ conclusion: "success", latest_check_runs_count: 25, created_at: "2026-12-16T10:06:00Z", updated_at: "2026-12-16T10:08:00Z" }] }; // 2m
    }
    if (endpoint.includes("/commits/sha602/check-suites")) {
      return { check_suites: [{ conclusion: "success", latest_check_runs_count: 25, created_at: "2026-12-16T10:06:00Z", updated_at: "2026-12-16T10:15:00Z" }] }; // 9m (would make median 5.5m if included)
    }
    if (endpoint.includes("/commits/sha603/check-suites")) {
      return { check_suites: [{ conclusion: "success", latest_check_runs_count: 25, created_at: "2026-12-16T10:06:00Z", updated_at: "2026-12-16T10:21:00Z" }] }; // 15m
    }
    return [];
  };

  const report = await buildSpeedReport({
    root,
    repo: "darkdepot/mono",
    since: "2026-12-15",
    until: "2026-12-17",
    env: {},
    ghJson: mockGh,
  });

  const byId = new Map(report.steps.map((s) => [s.id, s]));
  assert.equal(report.taskStartToMerged.dispatchedSummary.n, 1);
  assert.equal(byId.get("ci_green_run").n, 1);
  assert.equal(byId.get("ci_green_run").medianMin, 2);
  assert.equal(byId.get("ci_green_to_merge").n, 1);
  assert.equal(byId.get("ci_green_to_merge").medianMin, 7);
});

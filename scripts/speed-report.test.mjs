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
  formatMarkdownReport,
  parseArgs,
  parseCollectorLog,
  parseLedger,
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

  // (4) per-step breakdown & 3 slowest steps
  assert.equal(report.slowestSteps.length, 3);
  const byId = new Map(report.steps.map((s) => [s.id, s]));
  // dispatch -> first push excludes MONO-202 (mono-package:start only): MONO-201=15m, MONO-203=10m => median 12.5m
  assert.equal(byId.get("dispatch_to_first_push").n, 2);
  assert.equal(byId.get("dispatch_to_first_push").medianMin, 12.5);
  assert.equal(byId.get("review_rounds_total").medianMin, 30); // MONO-201=50m, MONO-203=10m -> median 30m
  assert.equal(byId.get("ci_green_run").medianMin, 3); // 4m, 3m, 2m -> median 3m
  assert.equal(byId.get("last_review_to_merge").medianMin, 27.5); // MONO-201=45m, MONO-203=10m -> median 27.5m
  assert.equal(byId.get("ci_green_to_merge").medianMin, 12); // MONO-201=40m, MONO-202=12m, MONO-203=8m -> median 12m
  assert.equal(report.slowestSteps[0].id, "review_rounds_total");
  assert.equal(report.slowestSteps[1].id, "last_review_to_merge");
  assert.equal(report.slowestSteps[2].id, "dispatch_to_first_push");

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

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
  formatDuration,
  formatMarkdownReport,
  normalizeLinearApiKey,
  parseArgs,
  parseLedger,
  resolveProductTeam,
} from "./speed-report.mjs";

const CLI = fileURLToPath(new URL("./speed-report.mjs", import.meta.url));

function makeTempDir(t, prefix = "mono-speed-report-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("extractIssueKey skips P-* project and I-* initiative prefixes", () => {
  assert.equal(extractIssueKey("P-MONO-434"), null);
  assert.equal(extractIssueKey("I-30"), null);
  assert.equal(extractIssueKey("P-MONO-434 MONO-1143 fix"), "MONO-1143");
  assert.equal(extractIssueKey("sasha/MONO-1141-agent-time-report"), "MONO-1141");
  assert.equal(extractIssueKey("sasha/fix-W-240-check"), "W-240");
});

test("formatDuration formats seconds, minutes, hours, and missing values", () => {
  assert.equal(formatDuration(null), "нет данных");
  assert.equal(formatDuration(-5), "нет данных");
  assert.equal(formatDuration(45_000), "45 с");
  assert.equal(formatDuration(20 * 60_000 + 36_000), "20 мин 36 с");
  assert.equal(formatDuration(34 * 60_000), "34 мин");
  assert.equal(formatDuration(90 * 60_000), "1 ч 30 мин");
});

test("preparation requires mono-idea consent, skips owner-led packages, and uses ready package stamp", async (t) => {
  const root = makeTempDir(t);
  const linearJsonPath = path.join(root, "linear.json");
  fs.writeFileSync(
    linearJsonPath,
    JSON.stringify({
      entities: [
        // Valid orchestrator-led project (like P-MONO-434): mono-idea: approved -> mono-package: start (by=idea)
        {
          id: "11111111-1111-4111-8111-111111111111",
          entityName: "Project",
          identifier: "P-MONO-434",
          name: "Простые решения по умолчанию",
          createdAt: "2026-12-23T17:00:00Z",
          comments: [
            {
              id: "c-idea",
              createdAt: "2026-12-23T17:24:36Z",
              body: "Ведёт оркестратор.\n```mono-idea-snapshot\nВ тексте упомянуто «Ведёт владелец.»\n```\n```text\nmono-idea: approved project=11111111-1111-4111-8111-111111111111 sha256=aaa consent=start\n```",
            },
            {
              id: "c-rec",
              createdAt: "2026-12-23T17:42:44Z",
              body: "```text\nmono-package: recorded project=11111111-1111-4111-8111-111111111111 version=1\n```",
            },
            {
              id: "c-start",
              createdAt: "2026-12-23T17:43:25Z",
              body: "```text\nmono-package: start project=11111111-1111-4111-8111-111111111111 issues=T1:MONO-1143,T2:MONO-1144 by=idea\n```",
            },
          ],
        },
        // No mono-idea consent (only createdAt + mono-package: start) -> must NOT fall back to createdAt
        {
          id: "22222222-2222-4222-8222-222222222222",
          entityName: "Project",
          identifier: "P-MONO-431",
          name: "Без согласия",
          createdAt: "2026-12-22T06:00:00Z",
          comments: [
            { id: "c-noconsent", createdAt: "2026-12-23T06:20:00Z", body: "mono-package: start project=22222222-2222-4222-8222-222222222222 mode=short issues=T1:MONO-900 by=orchestrator" },
          ],
        },
        // Owner-led via consent=defer -> must NOT be counted
        {
          id: "33333333-3333-4333-8333-333333333333",
          entityName: "Project",
          identifier: "P-MONO-501",
          name: "Вёл владелец (defer)",
          comments: [
            { id: "c-o1", createdAt: "2026-12-23T08:00:00Z", body: "mono-idea: approved project=33333333-3333-4333-8333-333333333333 sha256=bbb consent=defer" },
            { id: "c-o2", createdAt: "2026-12-23T09:00:00Z", body: "mono-package: recorded project=33333333-3333-4333-8333-333333333333 version=1" },
          ],
        },
        // Owner-led via human line «Ведёт владелец.» -> must NOT be counted
        {
          id: "44444444-4444-4444-8444-444444444444",
          entityName: "Project",
          identifier: "P-MONO-502",
          name: "Вёл владелец (строка)",
          comments: [
            { id: "c-o3", createdAt: "2026-12-23T10:00:00Z", body: "Ведёт владелец.\nmono-idea: approved project=44444444-4444-4444-8444-444444444444 sha256=ccc" },
            { id: "c-o4", createdAt: "2026-12-23T10:40:00Z", body: "mono-package: recorded project=44444444-4444-4444-8444-444444444444 version=1" },
          ],
        },
        // Mid-way switch to owner (mono-idea: defer before package) -> must NOT be counted
        {
          id: "55555555-5555-4555-8555-555555555555",
          entityName: "Project",
          identifier: "P-MONO-503",
          name: "Перехватил владелец",
          comments: [
            { id: "c-o5", createdAt: "2026-12-23T11:00:00Z", body: "mono-idea: approved project=55555555-5555-4555-8555-555555555555 sha256=ddd consent=start" },
            { id: "c-o6", createdAt: "2026-12-23T11:10:00Z", body: "Ведёт владелец.\nmono-idea: defer project=55555555-5555-4555-8555-555555555555" },
            { id: "c-o7", createdAt: "2026-12-23T12:00:00Z", body: "mono-package: recorded project=55555555-5555-4555-8555-555555555555 version=1" },
          ],
        },
        // Legacy project with recorded -> start by=owner stops at recorded (excludes owner wait)
        {
          id: "66666666-6666-4666-8666-666666666666",
          entityName: "Project",
          identifier: "P-MONO-504",
          name: "Старый пакет",
          comments: [
            { id: "c-l1", createdAt: "2026-12-23T13:00:00Z", body: "mono-idea: approved project=66666666-6666-4666-8666-666666666666 sha256=eee" },
            { id: "c-l2", createdAt: "2026-12-23T13:20:00Z", body: "mono-package: recorded project=66666666-6666-4666-8666-666666666666 version=1" },
            { id: "c-l3", createdAt: "2026-12-23T14:00:00Z", body: "mono-package: start project=66666666-6666-4666-8666-666666666666 issues=T1:MONO-901 by=owner" },
          ],
        },
      ],
    }),
  );

  const report = await buildSpeedReport({
    root,
    repo: "darkdepot/mono",
    since: "2026-12-23",
    until: "2026-12-24",
    linearJson: linearJsonPath,
    env: {},
    ghJson: () => [],
  });

  assert.equal(report.preparation.summary.n, 2);
  assert.equal(report.preparation.projects[0].identifier, "P-MONO-504");
  assert.equal(report.preparation.projects[0].durationMin, 20);
  assert.equal(report.preparation.projects[1].identifier, "P-MONO-434");
  assert.equal(report.preparation.projects[1].durationMs, (18 * 60 + 49) * 1000);
  assert.deepEqual(
    report.preparation.skippedOwnerLed.map((p) => p.identifier),
    ["P-MONO-501", "P-MONO-502", "P-MONO-503"],
  );
  // No legacy metrics or total package duration
  assert.equal("mergedPrsPerDay" in report, false);
  assert.equal("steps" in report, false);
  assert.equal("slowestSteps" in report, false);
});

test("tasks use DISPATCHED or Linear startedAt, never mono-package:start, show unmeasured as нет данных, and filter by --project", async (t) => {
  const root = makeTempDir(t);
  fs.writeFileSync(
    path.join(root, "ledger.md"),
    "- 2026-12-23T10:00:00Z DISPATCHED MONO-201 a1: dispatch/MONO-201-a1/dispatch.md\n",
  );
  assert.equal(parseLedger(path.join(root, "ledger.md")).dispatches.get("MONO-201"), Date.parse("2026-12-23T10:00:00Z"));

  const linearJsonPath = path.join(root, "linear.json");
  fs.writeFileSync(
    linearJsonPath,
    JSON.stringify({
      entities: [
        {
          id: "e54cc826-a96d-4719-95c1-a794c6c437ed",
          entityName: "Project",
          identifier: "P-MONO-434",
          name: "Простые решения по умолчанию",
          comments: [
            { id: "c1", createdAt: "2026-12-23T17:24:36Z", body: "mono-idea: approved project=e54cc826-a96d-4719-95c1-a794c6c437ed sha256=aaa consent=start" },
            { id: "c2", createdAt: "2026-12-23T17:43:25Z", body: "mono-package: start project=e54cc826-a96d-4719-95c1-a794c6c437ed issues=T1:MONO-1143,T2:MONO-1144,T3:MONO-1149 by=idea" },
          ],
        },
        { entityName: "Issue", identifier: "MONO-1143", startedAt: "2026-12-23T17:45:07Z", project: { id: "e54cc826-a96d-4719-95c1-a794c6c437ed" } },
        { entityName: "Issue", identifier: "MONO-1144", startedAt: "2026-12-23T17:45:09Z", project: { id: "e54cc826-a96d-4719-95c1-a794c6c437ed" } },
        // MONO-1149 has NO startedAt and NO DISPATCHED -> must show нет данных (never fall back to mono-package:start)
        { entityName: "Issue", identifier: "MONO-1149", startedAt: null, project: { id: "e54cc826-a96d-4719-95c1-a794c6c437ed" } },
      ],
    }),
  );

  const mockGh = () => [
    // Split PRs for MONO-201 (outside P-MONO-434)
    { number: 101, title: "MONO-201 (1/2)", head: { ref: "sasha/MONO-201-a" }, updated_at: "2026-12-23T10:20:00Z", merged_at: "2026-12-23T10:20:00Z" },
    { number: 102, title: "MONO-201 (2/2)", head: { ref: "sasha/MONO-201-b" }, updated_at: "2026-12-23T10:30:00Z", merged_at: "2026-12-23T10:30:00Z" },
    { number: 821, title: "MONO-1143: simple", head: { ref: "sasha/mono-1143" }, updated_at: "2026-12-23T18:19:08Z", merged_at: "2026-12-23T18:19:08Z" },
    { number: 824, title: "MONO-1144: review", head: { ref: "sasha/mono-1144" }, updated_at: "2026-12-23T18:32:32Z", merged_at: "2026-12-23T18:32:32Z" },
    { number: 825, title: "MONO-1149: unstarted", head: { ref: "sasha/mono-1149" }, updated_at: "2026-12-23T18:40:00Z", merged_at: "2026-12-23T18:40:00Z" },
  ];

  // Unfiltered report includes MONO-201 (ledger: 30m), MONO-1143 (linear: 34m 1s), MONO-1144 (linear: 47m 23s), MONO-1149 (unmeasured)
  const full = await buildSpeedReport({ root, repo: "darkdepot/mono", since: "2026-12-23", until: "2026-12-24", linearJson: linearJsonPath, env: {}, ghJson: mockGh });
  assert.equal(full.tasks.summary.n, 3);
  assert.equal(full.tasks.summary.unmeasured, 1);
  assert.equal(full.tasks.summary.longest, "MONO-1144");
  const m201 = full.tasks.items.find((x) => x.issue === "MONO-201");
  assert.deepEqual(m201.prs, [101, 102]);
  assert.equal(m201.startSource, "ledger");
  assert.equal(m201.durationMin, 30);

  // Filtered by --project P-MONO-434 excludes MONO-201, keeps P-MONO-434 tasks
  const proj = await buildSpeedReport({ root, repo: "darkdepot/mono", since: "2026-12-23", until: "2026-12-24", project: "P-MONO-434", linearJson: linearJsonPath, env: {}, ghJson: mockGh });
  assert.deepEqual(proj.tasks.items.map((x) => x.issue), ["MONO-1143", "MONO-1144", "MONO-1149"]);
  assert.equal(proj.tasks.items[0].durationMs, (34 * 60 + 1) * 1000);
  assert.equal(proj.tasks.items[1].durationMs, (47 * 60 + 23) * 1000);
  assert.equal(proj.tasks.items[2].durationMs, null);
  assert.equal(proj.tasks.summary.n, 2);
  assert.equal(proj.tasks.summary.unmeasured, 1);
  assert.equal(proj.tasks.summary.longest, "MONO-1144");

  const md = formatMarkdownReport(proj);
  assert.match(md, /## 1\. Подготовка \(согласие → готовый пакет\)/);
  assert.match(md, /P-MONO-434 Простые решения по умолчанию.*18 мин 49 с/);
  assert.match(md, /## 2\. Выполнение задач \(передана исполнителю → PR влит\)/);
  assert.match(md, /\| MONO-1143 \| #821 \| .* \| 34 мин 1 с \|/);
  assert.match(md, /\| MONO-1144 \| #824 \| .* \| 47 мин 23 с \|/);
  assert.match(md, /\| MONO-1149 \| #825 \| нет данных \| .* \| нет данных \| нет данных \|/);
  assert.match(md, /медиана 40 мин 42 с, самая долгая 47 мин 23 с \(MONO-1144/);
  assert.doesNotMatch(md, /PR\/day|Slowest Steps|весь пакет/i);
});

test("CLI --help exits 0 and parseArgs validates required flags", () => {
  const res = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
  assert.equal(res.status, 0);
  assert.match(res.stderr, /--project/);
  assert.throws(() => parseArgs(["--repo", "bad-repo", "--root", "/tmp", "--since", "2026-12-23"]), /--repo/);
});

test("invalid LINEAR_API_KEY never leaks key or headers", async (t) => {
  const root = makeTempDir(t);
  const secretKey = "lin_api_SUPERSECRET_999\ninjected-header: evil";
  let fetchCalled = false;

  assert.equal(normalizeLinearApiKey(secretKey), null);
  assert.equal(normalizeLinearApiKey("  lin_api_valid_trimmed\n"), "lin_api_valid_trimmed");
  await assert.rejects(
    () => fetchLinearProjectsApi("2026-12-23T00:00:00Z", secretKey, fetch, { teamKey: "MONO" }),
    (err) => err.message === "LINEAR_API_KEY invalid" && !err.message.includes("SUPERSECRET"),
  );
  await assert.rejects(
    () => fetchLinearProjectsApi("2026-12-23T00:00:00Z", "lin_api_LEAKME_777", async () => {
      throw new TypeError('Headers.append: authorization "lin_api_LEAKME_777" rejected');
    }, { teamKey: "MONO" }),
    (err) => err.message === "LINEAR_API_KEY invalid" && !err.message.includes("LEAKME"),
  );

  const report = await buildSpeedReport({
    root, repo: "darkdepot/mono", since: "2026-12-23", until: "2026-12-24",
    env: { LINEAR_API_KEY: secretKey }, ghJson: () => [],
    fetchImpl: async () => { fetchCalled = true; throw new Error("should not be called"); },
  });
  assert.equal(fetchCalled, false);
  const serialized = JSON.stringify(report) + formatMarkdownReport(report);
  assert.equal(serialized.includes("SUPERSECRET"), false);
  assert.equal(serialized.includes("lin_api_"), false);
});

test("Linear API query filters by --root team and pulls project issues startedAt", async (t) => {
  const root = makeTempDir(t, "mono-speed-team-");
  fs.mkdirSync(path.join(root, "workbench"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "workbench", "products.json"),
    JSON.stringify([
      { product: "mono-agent-workflow", repository: "darkdepot/mono", teamName: "Mono", teamKey: "MONO", teamId: "5042d156-099a-4bcd-8880-447b1dea2ebe" },
      { product: "zeni", repository: "darkdepot/zeni", teamName: "Zeni", teamKey: "ZENI", teamId: "fccd623f-04d1-413f-a10e-41e92c713d90" },
    ]),
  );
  assert.equal(resolveProductTeam(root, "darkdepot/mono")?.teamKey, "MONO");

  let sentBody = null;
  const mockFetch = async (_url, init) => {
    sentBody = JSON.parse(init.body);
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
                teams: { nodes: [{ id: "5042d156-099a-4bcd-8880-447b1dea2ebe", key: "MONO", name: "Mono" }] },
                comments: {
                  nodes: [
                    { id: "m0", createdAt: "2026-12-23T06:00:00Z", body: "mono-idea: approved project=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa sha256=aaa consent=start" },
                    { id: "m1", createdAt: "2026-12-23T06:20:00Z", body: "mono-package: recorded project=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
                  ],
                },
                issues: { nodes: [{ identifier: "MONO-701", startedAt: "2026-12-23T06:25:00Z" }] },
              },
              {
                id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                slugId: "zeni-slow",
                name: "Foreign Zeni project",
                teams: { nodes: [{ id: "fccd623f-04d1-413f-a10e-41e92c713d90", key: "ZENI", name: "Zeni" }] },
                comments: {
                  nodes: [
                    { id: "z0", createdAt: "2026-12-23T01:00:00Z", body: "mono-idea: approved project=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb sha256=bbb consent=start" },
                    { id: "z1", createdAt: "2026-12-23T09:20:00Z", body: "mono-package: recorded project=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
                  ],
                },
                issues: { nodes: [] },
              },
            ],
          },
        },
      }),
    };
  };

  const report = await buildSpeedReport({
    root, repo: "darkdepot/mono", since: "2026-12-23", until: "2026-12-24",
    env: { LINEAR_API_KEY: "  lin_api_ok_123\n" },
    ghJson: () => [{ number: 701, title: "MONO-701", head: { ref: "sasha/MONO-701" }, updated_at: "2026-12-23T06:50:00Z", merged_at: "2026-12-23T06:50:00Z" }],
    fetchImpl: mockFetch,
  });

  assert.equal(sentBody.variables.teamKey, "MONO");
  assert.equal(report.preparation.summary.n, 1);
  assert.equal(report.preparation.summary.medianMin, 20);
  assert.equal(report.tasks.summary.n, 1);
  assert.equal(report.tasks.items[0].durationMin, 25);
});

test("fetchMergedPrs deduplicates PRs across shifted GitHub pages", () => {
  const sinceMs = Date.parse("2026-12-22T00:00:00Z");
  const untilMs = Date.parse("2026-12-24T23:59:59Z");
  const makePr = (num) => ({
    number: num, title: `PR #${num}`, head: { ref: `sasha/pr-${num}` },
    updated_at: "2026-12-23T09:00:00Z", merged_at: "2026-12-23T09:00:00Z",
  });
  const merged = fetchMergedPrs("darkdepot/mono", sinceMs, untilMs, (args) => {
    const ep = args[1] || "";
    if (ep.endsWith("&page=1")) return Array.from({ length: 100 }, (_, i) => makePr(200 - i));
    if (ep.endsWith("&page=2")) return [makePr(101), makePr(100)];
    return [];
  });
  assert.equal(merged.length, 101);
});

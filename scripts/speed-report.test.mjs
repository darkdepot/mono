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
  filterLinearProjectsByTeam,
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

test("extractIssueKey, formatDuration, and parseLedger (incl. timezone offsets)", (t) => {
  assert.equal(extractIssueKey("P-MONO-434"), null);
  assert.equal(extractIssueKey("I-30"), null);
  assert.equal(extractIssueKey("P-MONO-434 MONO-1143 fix"), "MONO-1143");
  assert.equal(extractIssueKey("owner/MONO-1141-agent-time-report"), "MONO-1141");
  assert.equal(extractIssueKey("owner/fix-N-240-check"), "N-240");

  assert.equal(formatDuration(null), "нет данных");
  assert.equal(formatDuration(-5), "нет данных");
  assert.equal(formatDuration(45_000), "45 с");
  assert.equal(formatDuration(20 * 60_000 + 36_000), "20 мин 36 с");
  assert.equal(formatDuration(34 * 60_000), "34 мин");
  assert.equal(formatDuration(90 * 60_000), "1 ч 30 мин");

  const root = makeTempDir(t);
  fs.writeFileSync(
    path.join(root, "ledger.md"),
    [
      "- 2026-12-24T01:45:07+08:00 DISPATCHED MONO-801 a1: dispatch/MONO-801-a1/dispatch.md",
      "- 2026-12-23T17:55:07Z DISPATCHED MONO-801 a2: dispatch/MONO-801-a2/dispatch.md",
    ].join("\n") + "\n",
  );
  assert.equal(parseLedger(path.join(root, "ledger.md")).dispatches.get("MONO-801"), Date.parse("2026-12-23T17:45:07Z"));
});

test("preparation requires mono-idea consent, skips owner-led, and treats lone recorded as preparing", async (t) => {
  const root = makeTempDir(t);
  const linearJsonPath = path.join(root, "linear.json");
  fs.writeFileSync(
    linearJsonPath,
    JSON.stringify({
      entities: [
        // Ready via recorded -> start (like P-MONO-434): 18m 49s
        {
          id: "11111111-1111-4111-8111-111111111111", entityName: "Project", identifier: "P-MONO-434", name: "Простые решения по умолчанию",
          comments: [
            { id: "c1", createdAt: "2026-12-23T17:24:36Z", body: "Ведёт оркестратор.\n```mono-idea-snapshot\n«Ведёт владелец.»\n```\n```text\nmono-idea: approved project=11111111-1111-4111-8111-111111111111 sha256=aaa consent=start\n```" },
            { id: "c2", createdAt: "2026-12-23T17:42:44Z", body: "mono-package: recorded project=11111111-1111-4111-8111-111111111111 version=1" },
            { id: "c3", createdAt: "2026-12-23T17:43:25Z", body: "mono-package: start project=11111111-1111-4111-8111-111111111111 issues=T1:MONO-1143,T2:MONO-1144 by=idea" },
          ],
        },
        // Ready via mono-package: ready (20m) with new lead line «Ведёт сессия проекта.»
        {
          id: "66666666-6666-4666-8666-666666666666", entityName: "Project", identifier: "P-MONO-504", name: "Готов через ready",
          comments: [
            { id: "l1", createdAt: "2026-12-23T13:00:00Z", body: "Ведёт сессия проекта.\nmono-idea: approved project=66666666-6666-4666-8666-666666666666 sha256=eee consent=start" },
            { id: "l2", createdAt: "2026-12-23T13:20:00Z", body: "mono-package: ready project=66666666-6666-4666-8666-666666666666 version=1" },
          ],
        },
        // Lone mono-package: recorded (no ready/start) -> «ещё готовится», excluded from median
        {
          id: "77777777-7777-4777-8777-777777777777", entityName: "Project", identifier: "P-MONO-505", name: "Только recorded",
          comments: [
            { id: "r1", createdAt: "2026-12-23T14:00:00Z", body: "mono-idea: approved project=77777777-7777-4777-8777-777777777777 sha256=fff consent=start" },
            { id: "r2", createdAt: "2026-12-23T14:10:00Z", body: "mono-package: recorded project=77777777-7777-4777-8777-777777777777 version=1" },
          ],
        },
        // No mono-idea consent -> never falls back to createdAt
        {
          id: "22222222-2222-4222-8222-222222222222", entityName: "Project", identifier: "P-MONO-431", name: "Без согласия", createdAt: "2026-12-22T06:00:00Z",
          comments: [{ id: "n1", createdAt: "2026-12-23T06:20:00Z", body: "mono-package: start project=22222222-2222-4222-8222-222222222222 mode=short issues=T1:MONO-900 by=orchestrator" }],
        },
        // Owner-led via consent=defer, human line, or mid-way defer -> skipped
        {
          id: "33333333-3333-4333-8333-333333333333", entityName: "Project", identifier: "P-MONO-501", name: "Defer",
          comments: [
            { id: "o1", createdAt: "2026-12-23T08:00:00Z", body: "mono-idea: approved project=33333333-3333-4333-8333-333333333333 sha256=bbb consent=defer" },
            { id: "o2", createdAt: "2026-12-23T09:00:00Z", body: "mono-package: start project=33333333-3333-4333-8333-333333333333 issues=T1:MONO-901 by=owner" },
          ],
        },
        {
          id: "44444444-4444-4444-8444-444444444444", entityName: "Project", identifier: "P-MONO-502", name: "Строка",
          comments: [
            { id: "o3", createdAt: "2026-12-23T10:00:00Z", body: "Ведёт владелец.\nmono-idea: approved project=44444444-4444-4444-8444-444444444444 sha256=ccc" },
            { id: "o4", createdAt: "2026-12-23T10:40:00Z", body: "mono-package: ready project=44444444-4444-4444-8444-444444444444 version=1" },
          ],
        },
        {
          id: "55555555-5555-4555-8555-555555555555", entityName: "Project", identifier: "P-MONO-503", name: "Перехват",
          comments: [
            { id: "o5", createdAt: "2026-12-23T11:00:00Z", body: "mono-idea: approved project=55555555-5555-4555-8555-555555555555 sha256=ddd consent=start" },
            { id: "o6", createdAt: "2026-12-23T11:10:00Z", body: "Ведёт владелец.\nmono-idea: defer project=55555555-5555-4555-8555-555555555555" },
            { id: "o7", createdAt: "2026-12-23T12:00:00Z", body: "mono-package: ready project=55555555-5555-4555-8555-555555555555 version=1" },
          ],
        },
      ],
    }),
  );

  const report = await buildSpeedReport({ root, repo: "darkdepot/mono", since: "2026-12-23", until: "2026-12-24", linearJson: linearJsonPath, env: {}, ghJson: () => [] });
  assert.equal(report.preparation.summary.n, 2);
  assert.equal(report.preparation.summary.unmeasured, 1);
  assert.equal(report.preparation.summary.longest, "P-MONO-504");
  const byId = new Map(report.preparation.projects.map((p) => [p.identifier, p]));
  assert.equal(byId.get("P-MONO-434").durationMs, (18 * 60 + 49) * 1000);
  assert.equal(byId.get("P-MONO-504").durationMin, 20);
  assert.equal(byId.get("P-MONO-505").status, "preparing");
  assert.equal(byId.get("P-MONO-505").durationMs, null);
  assert.deepEqual(report.preparation.skippedOwnerLed.map((p) => p.identifier), ["P-MONO-501", "P-MONO-502", "P-MONO-503"]);
  assert.equal("mergedPrsPerDay" in report, false);
  assert.equal("steps" in report, false);
  assert.match(formatMarkdownReport(report), /P-MONO-505 Только recorded \| .* \| ещё готовится \| ещё готовится \|/);
});

test("tasks take earliest of DISPATCHED and Linear startedAt, show unmeasured as нет данных, and filter by --project", async (t) => {
  const root = makeTempDir(t);
  // MONO-201: DISPATCHED earlier than startedAt -> picks ledger (30m).
  // MONO-1143: only DISPATCHED a2 (17:55:07Z), Linear startedAt earlier (17:45:07Z) -> picks startedAt (34m 1s, not 24m 1s!).
  fs.writeFileSync(
    path.join(root, "ledger.md"),
    [
      "- 2026-12-23T10:00:00Z DISPATCHED MONO-201 a1: dispatch/MONO-201-a1/dispatch.md",
      "- 2026-12-23T17:55:07Z DISPATCHED MONO-1143 a2: dispatch/MONO-1143-a2/dispatch.md",
    ].join("\n") + "\n",
  );
  const linearJsonPath = path.join(root, "linear.json");
  fs.writeFileSync(
    linearJsonPath,
    JSON.stringify({
      entities: [
        {
          id: "e54cc826-a96d-4719-95c1-a794c6c437ed", entityName: "Project", identifier: "P-MONO-434", name: "Простые решения по умолчанию",
          comments: [
            { id: "c1", createdAt: "2026-12-23T17:24:36Z", body: "mono-idea: approved project=e54cc826-a96d-4719-95c1-a794c6c437ed sha256=aaa consent=start" },
            { id: "c2", createdAt: "2026-12-23T17:43:25Z", body: "mono-package: start project=e54cc826-a96d-4719-95c1-a794c6c437ed issues=T1:MONO-1143,T2:MONO-1144,T3:MONO-1149 by=idea" },
          ],
        },
        { entityName: "Issue", identifier: "MONO-201", startedAt: "2026-12-23T10:02:00Z" },
        { entityName: "Issue", identifier: "MONO-1143", startedAt: "2026-12-23T17:45:07Z", project: { id: "e54cc826-a96d-4719-95c1-a794c6c437ed" } },
        { entityName: "Issue", identifier: "MONO-1144", startedAt: "2026-12-23T17:45:09Z", project: { id: "e54cc826-a96d-4719-95c1-a794c6c437ed" } },
        { entityName: "Issue", identifier: "MONO-1149", startedAt: null, project: { id: "e54cc826-a96d-4719-95c1-a794c6c437ed" } },
      ],
    }),
  );

  const mockGh = () => [
    { number: 101, title: "MONO-201 (1/2)", head: { ref: "owner/MONO-201-a" }, updated_at: "2026-12-23T10:20:00Z", merged_at: "2026-12-23T10:20:00Z" },
    { number: 102, title: "MONO-201 (2/2)", head: { ref: "owner/MONO-201-b" }, updated_at: "2026-12-23T10:30:00Z", merged_at: "2026-12-23T10:30:00Z" },
    { number: 821, title: "MONO-1143: simple", head: { ref: "owner/mono-1143" }, updated_at: "2026-12-23T18:19:08Z", merged_at: "2026-12-23T18:19:08Z" },
    { number: 824, title: "MONO-1144: review", head: { ref: "owner/mono-1144" }, updated_at: "2026-12-23T18:32:32Z", merged_at: "2026-12-23T18:32:32Z" },
    { number: 825, title: "MONO-1149: unstarted", head: { ref: "owner/mono-1149" }, updated_at: "2026-12-23T18:40:00Z", merged_at: "2026-12-23T18:40:00Z" },
  ];

  const full = await buildSpeedReport({ root, repo: "darkdepot/mono", since: "2026-12-23", until: "2026-12-24", linearJson: linearJsonPath, env: {}, ghJson: mockGh });
  const m201 = full.tasks.items.find((x) => x.issue === "MONO-201");
  assert.deepEqual(m201.prs, [101, 102]);
  assert.equal(m201.startSource, "ledger");
  assert.equal(m201.durationMin, 30);

  const proj = await buildSpeedReport({ root, repo: "darkdepot/mono", since: "2026-12-23", until: "2026-12-24", project: "P-MONO-434", linearJson: linearJsonPath, env: {}, ghJson: mockGh });
  assert.deepEqual(proj.tasks.items.map((x) => x.issue), ["MONO-1143", "MONO-1144", "MONO-1149"]);
  assert.equal(proj.tasks.items[0].startSource, "linear-started");
  assert.equal(proj.tasks.items[0].durationMs, (34 * 60 + 1) * 1000);
  assert.equal(proj.tasks.items[1].durationMs, (47 * 60 + 23) * 1000);
  assert.equal(proj.tasks.items[2].durationMs, null);
  assert.equal(proj.tasks.summary.n, 2);
  assert.equal(proj.tasks.summary.unmeasured, 1);
  assert.equal(proj.tasks.summary.longest, "MONO-1144");

  const md = formatMarkdownReport(proj);
  assert.match(md, /\| MONO-1143 \| #821 \| .* \| 34 мин 1 с \|/);
  assert.match(md, /\| MONO-1144 \| #824 \| .* \| 47 мин 23 с \|/);
  assert.match(md, /\| MONO-1149 \| #825 \| нет данных \| .* \| нет данных \| нет данных \|/);
  assert.match(md, /медиана 40 мин 42 с, самая долгая 47 мин 23 с \(MONO-1144/);
  assert.doesNotMatch(md, /PR\/day|Slowest Steps|весь пакет/i);
});

test("GraphQL response without identifier works with --project P-KEY (via project(id:)), slugId/url, and team filter", async (t) => {
  const root = makeTempDir(t, "mono-speed-team-");
  fs.mkdirSync(path.join(root, "workbench"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "workbench", "products.json"),
    JSON.stringify([
      { product: "mono-agent-workflow", repository: "darkdepot/mono", teamName: "Mono", teamKey: "MONO", teamId: "5042d156-099a-4bcd-8880-447b1dea2ebe" },
      { product: "shop", repository: "owner/shop", teamName: "Shop", teamKey: "SHOP", teamId: "22222222-2222-4222-8222-222222222222" },
    ]),
  );
  assert.equal(resolveProductTeam(root, "darkdepot/mono")?.teamKey, "MONO");

  // Exact Linear GraphQL Project node shape (id, slugId, name, url — NO identifier field)
  const p434Node = {
    id: "e54cc826-a96d-4719-95c1-a794c6c437ed",
    slugId: "4dd6786b546d",
    name: "Простые решения по умолчанию",
    url: "https://linear.app/example/project/prostye-resheniya-po-umolchaniyu-4dd6786b546d",
    teams: { nodes: [{ id: "5042d156-099a-4bcd-8880-447b1dea2ebe", key: "MONO", name: "Mono" }] },
    comments: {
      nodes: [
        { id: "m0", createdAt: "2026-12-23T17:24:36Z", body: "mono-idea: approved project=e54cc826-a96d-4719-95c1-a794c6c437ed sha256=aaa consent=start" },
        { id: "m1", createdAt: "2026-12-23T17:42:44Z", body: "mono-package: recorded project=e54cc826-a96d-4719-95c1-a794c6c437ed version=1" },
        { id: "m2", createdAt: "2026-12-23T17:43:25Z", body: "mono-package: start project=e54cc826-a96d-4719-95c1-a794c6c437ed issues=T1:MONO-1143,T2:MONO-1144 by=idea" },
      ],
    },
    issues: {
      nodes: [
        { identifier: "MONO-1143", startedAt: "2026-12-23T17:45:07Z" },
        { identifier: "MONO-1144", startedAt: "2026-12-23T17:45:09Z" },
      ],
    },
  };
  const shopNode = {
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", slugId: "shop-slow", name: "Foreign Shop",
    teams: { nodes: [{ id: "22222222-2222-4222-8222-222222222222", key: "SHOP", name: "Shop" }] },
    comments: { nodes: [{ id: "z0", createdAt: "2026-12-23T01:00:00Z", body: "mono-idea: approved project=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb sha256=bbb consent=start" }, { id: "z1", createdAt: "2026-12-23T09:20:00Z", body: "mono-package: ready project=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }] },
    issues: { nodes: [] },
  };
  const prs = [
    { number: 821, title: "MONO-1143", head: { ref: "owner/mono-1143" }, updated_at: "2026-12-23T18:19:08Z", merged_at: "2026-12-23T18:19:08Z" },
    { number: 824, title: "MONO-1144", head: { ref: "owner/mono-1144" }, updated_at: "2026-12-23T18:32:32Z", merged_at: "2026-12-23T18:32:32Z" },
  ];

  // 1. Live Linear API with --project P-MONO-434 resolves via project(id: $id) even without identifier in response
  let lastReq = null;
  const mockFetch = async (_url, init) => {
    lastReq = JSON.parse(init.body);
    if (lastReq.query.includes("project(id:")) {
      return { ok: true, json: async () => ({ data: { project: p434Node } }) };
    }
    return { ok: true, json: async () => ({ data: { projects: { nodes: [p434Node, shopNode] } } }) };
  };
  const byKey = await buildSpeedReport({ root, repo: "darkdepot/mono", since: "2026-12-23", until: "2026-12-24", project: "P-MONO-434", env: { LINEAR_API_KEY: "  lin_api_ok_123\n" }, ghJson: () => prs, fetchImpl: mockFetch });
  assert.equal(lastReq.variables.id, "P-MONO-434");
  assert.equal(byKey.preparation.summary.n, 1);
  assert.equal(byKey.preparation.projects[0].identifier, "P-MONO-434");
  assert.equal(byKey.preparation.projects[0].durationMs, (18 * 60 + 49) * 1000);
  assert.equal(byKey.tasks.summary.n, 2);

  // 2. Saved GraphQL JSON without identifier matches by slugId and URL slug, and filters foreign team
  const gqlFile = path.join(root, "gql.json");
  fs.writeFileSync(gqlFile, JSON.stringify({ data: { projects: { nodes: [p434Node, shopNode] } } }));
  const byUrlSlug = await buildSpeedReport({ root, repo: "darkdepot/mono", since: "2026-12-23", until: "2026-12-24", project: "prostye-resheniya-po-umolchaniyu-4dd6786b546d", linearJson: gqlFile, env: {}, ghJson: () => prs });
  assert.equal(byUrlSlug.preparation.summary.n, 1);
  assert.equal(byUrlSlug.tasks.summary.n, 2);

  const allTeam = await buildSpeedReport({ root, repo: "darkdepot/mono", since: "2026-12-23", until: "2026-12-24", env: { LINEAR_API_KEY: "lin_api_ok_123" }, ghJson: () => prs, fetchImpl: mockFetch });
  assert.equal(allTeam.preparation.summary.n, 1);
});

test("CLI --help, invalid LINEAR_API_KEY redaction, and fetchMergedPrs page-shift deduplication", async (t) => {
  const res = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
  assert.equal(res.status, 0);
  assert.match(res.stderr, /--project/);
  assert.throws(() => parseArgs(["--repo", "bad-repo", "--root", "/tmp", "--since", "2026-12-23"]), /--repo/);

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

  const makePr = (num) => ({ number: num, title: `PR #${num}`, head: { ref: `owner/pr-${num}` }, updated_at: "2026-12-23T09:00:00Z", merged_at: "2026-12-23T09:00:00Z" });
  const merged = fetchMergedPrs("darkdepot/mono", Date.parse("2026-12-22T00:00:00Z"), Date.parse("2026-12-24T23:59:59Z"), (args) => {
    const ep = args[1] || "";
    if (ep.endsWith("&page=1")) return Array.from({ length: 100 }, (_, i) => makePr(200 - i));
    if (ep.endsWith("&page=2")) return [makePr(101), makePr(100)];
    return [];
  });
  assert.equal(merged.length, 101);
});

test("MONO-1403: speed-report prefers teamId in API query and filterLinearProjectsByTeam, falling back to key/name only without UUID", async () => {
  const teamA = "11111111-1111-4111-8111-111111111111";
  const teamB = "22222222-2222-4222-8222-222222222222";
  const renamedOwn = { id: "aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaaa", slugId: "own", name: "Own", teams: { nodes: [{ id: teamA, key: "REN", name: "Renamed" }] }, comments: { nodes: [] }, issues: { nodes: [] } };
  const foreignOldKey = { id: "bbbbbbb2-bbbb-4bbb-8bbb-bbbbbbbbbbbb", slugId: "foreign", name: "Foreign", teams: { nodes: [{ id: teamB, key: "OLD", name: "Old" }] }, comments: { nodes: [] }, issues: { nodes: [] } };
  let seenReq = null;
  const projects = await fetchLinearProjectsApi("2026-12-23T00:00:00Z", "lin_api_test_123", async (_url, init) => {
    seenReq = JSON.parse(init.body);
    return { ok: true, json: async () => ({ data: { projects: { nodes: [renamedOwn, foreignOldKey] } } }) };
  }, { teamId: teamA, teamKey: "OLD", teamName: "Old" });
  assert.match(seenReq.query, /accessibleTeams: \{ some: \{ id: \{ eq: \$teamId \} \} \}/);
  assert.equal(seenReq.variables.teamId, teamA);
  assert.equal(seenReq.variables.teamKey, undefined);
  assert.deepEqual(projects.map((p) => p.id), [renamedOwn.id]);

  // Fallback to key/name only when teamId is absent in settings or in the response.
  const withoutRespId = [{ id: "c1", teams: [{ id: null, key: "OLD", name: "Old" }] }, { id: "c2", teams: [{ id: null, key: "OTHER", name: "Other" }] }];
  assert.deepEqual(filterLinearProjectsByTeam(withoutRespId, { teamId: teamA, teamKey: "OLD", teamName: "Old" }).map((p) => p.id), ["c1"]);
  const withRespIds = [{ id: "d1", teams: [{ id: teamA, key: "REN", name: "Renamed" }] }, { id: "d2", teams: [{ id: teamB, key: "OLD", name: "Old" }] }];
  assert.deepEqual(filterLinearProjectsByTeam(withRespIds, { teamKey: "OLD", teamName: "Old" }).map((p) => p.id), ["d2"]);

  let keyReq = null;
  await fetchLinearProjectsApi("2026-12-23T00:00:00Z", "lin_api_test_123", async (_url, init) => {
    keyReq = JSON.parse(init.body);
    return { ok: true, json: async () => ({ data: { projects: { nodes: [] } } }) };
  }, { teamKey: "OLD" });
  assert.match(keyReq.query, /accessibleTeams: \{ some: \{ key: \{ eq: \$teamKey \} \} \}/);
  assert.equal(keyReq.variables.teamKey, "OLD");
});

test("MONO-1506 R7: speed-report parses new human consent/package/start comments alongside legacy formats", async (t) => {
  const root = makeTempDir(t);
  const linearJsonPath = path.join(root, "linear-new.json");
  fs.writeFileSync(
    linearJsonPath,
    JSON.stringify({
      entities: [
        // New human format: Утверждена идея -> Записана версия 1 пакета -> Старт работ записан (15m)
        {
          id: "aaaa1111-1111-4111-8111-111111111111", entityName: "Project", identifier: "P-MONO-601", name: "Новый формат готов",
          comments: [
            { id: "h1", createdAt: "2027-01-02T10:00:00Z", body: "Утверждена идея: прямой формат записи. От владельца ничего не нужно.\n\nРешение владельца: делаем.\nВедёт сессия проекта." },
            { id: "h2", createdAt: "2027-01-02T10:12:00Z", body: "Записана версия 1 пакета: 2 задачи. От владельца: ничего." },
            { id: "h3", createdAt: "2027-01-02T10:15:00Z", body: "Старт работ записан: MONO-1601, MONO-1602. Пакет v1.\n\nСоответствие: T1:MONO-1601, T2:MONO-1602." },
          ],
        },
        // New human format: lone package without start -> preparing
        {
          id: "aaaa2222-2222-4222-8222-222222222222", entityName: "Project", identifier: "P-MONO-602", name: "Новый формат готовится",
          comments: [
            { id: "h4", createdAt: "2027-01-02T11:00:00Z", body: "Утверждена идея: нарезка.\n\nРешение владельца: ок.\nВедёт сессия проекта." },
            { id: "h5", createdAt: "2027-01-02T11:10:00Z", body: "Записана версия 1 пакета: 1 задача. От владельца: ничего." },
          ],
        },
        // New human format: deferred start («Старт работ за владельцем.») -> skipped as owner-led
        {
          id: "aaaa3333-3333-4333-8333-333333333333", entityName: "Project", identifier: "P-MONO-603", name: "Отложенный старт",
          comments: [
            { id: "h6", createdAt: "2027-01-02T12:00:00Z", body: "Утверждена идея: позже.\n\nРешение владельца: да, но позже.\nВедёт сессия проекта.\nСтарт работ за владельцем." },
            { id: "h7", createdAt: "2027-01-02T12:20:00Z", body: "Старт работ записан: MONO-1603. Пакет v1." },
          ],
        },
        // Legacy format still parsed alongside new format (10m)
        {
          id: "aaaa4444-4444-4444-8444-444444444444", entityName: "Project", identifier: "P-MONO-604", name: "Старый формат",
          comments: [
            { id: "o1", createdAt: "2027-01-02T13:00:00Z", body: "Ведёт оркестратор.\n```text\nmono-idea: approved project=aaaa4444-4444-4444-8444-444444444444 sha256=aaa consent=start\n```" },
            { id: "o2", createdAt: "2027-01-02T13:10:00Z", body: "mono-package: start project=aaaa4444-4444-4444-8444-444444444444 issues=T1:MONO-1604 by=idea" },
          ],
        },
      ],
    }),
  );

  const report = await buildSpeedReport({ root, repo: "darkdepot/mono", since: "2027-01-02", until: "2027-01-03", linearJson: linearJsonPath, env: {}, ghJson: () => [] });
  assert.equal(report.preparation.summary.n, 2);
  const readyIds = report.preparation.projects.filter((c) => c.status === "ready").map((c) => c.identifier).sort();
  assert.deepEqual(readyIds, ["P-MONO-601", "P-MONO-604"]);
  const prepIds = report.preparation.projects.filter((c) => c.status === "preparing").map((c) => c.identifier);
  assert.deepEqual(prepIds, ["P-MONO-602"]);
  assert.deepEqual(report.preparation.skippedOwnerLed.map((s) => s.identifier), ["P-MONO-603"]);

  // Verify issue key extraction on project selector for new human start comment
  const scoped = await buildSpeedReport({ root, repo: "darkdepot/mono", since: "2027-01-02", until: "2027-01-03", linearJson: linearJsonPath, project: "P-MONO-601", env: {}, ghJson: () => [] });
  assert.equal(scoped.preparation.summary.n, 1);
  assert.equal(scoped.preparation.projects[0].durationMin, 15);
});

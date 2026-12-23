import "./test-fixtures/orphan-guard.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "./test-fixtures/shard.mjs";
import {
  CANCEL_COMMENT_MARKER,
  STALE_COMMENT_MARKER,
  computeProjectTargetDate,
  formatDateRu,
  formatProjectUpdateBody,
  formatReleaseUpdateBody,
  isReconcileDue,
  issueCanceled,
  issueInReview,
  issueMerged,
  issueStarted,
  projectCompleted,
  projectUpdate,
  readReconcileState,
  reconcile,
  releaseUpdate,
  sanitizeProductText,
  setDates,
} from "./linear-sync.mjs";
import { check as proseCheck } from "./prose-check.mjs";
import { autoMergePr } from "./orchestrator/auto-merge.mjs";
import { collectReleaseIssues, syncPackReleaseToLinear } from "./pack-release.mjs";
import { retire } from "./orchestrator/retire.mjs";
import { atomicJson, processStart, verificationEnvironment } from "./runtime.mjs";

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const watchScript = path.join(checkout, "scripts", "watch-workers.mjs");
const cliScript = path.join(checkout, "scripts", "linear-sync.mjs");

const NOW_ISO = "2026-12-23T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const FAKE_KEY = "lin_api_fake_test_key_0001";

function createFakeLinear({
  teams = null,
  projectStatuses = null,
  projects = [],
  issues = [],
  failMode = null,
} = {}) {
  const defaultTeams = teams ?? [
    {
      id: "team-acme",
      key: "ACME",
      name: "Acme Product",
      states: [
        { id: "st-backlog", name: "Backlog", type: "backlog", position: 1 },
        { id: "st-todo", name: "Todo", type: "unstarted", position: 2 },
        { id: "st-in-progress", name: "In Progress", type: "started", position: 3 },
        { id: "st-in-review", name: "In Review", type: "started", position: 4 },
        { id: "st-done", name: "Done", type: "completed", position: 5 },
        { id: "st-canceled", name: "Canceled", type: "canceled", position: 6 },
      ],
    },
    {
      id: "team-norev",
      key: "NOREV",
      name: "NoReview Team",
      states: [
        { id: "nr-backlog", name: "Backlog", type: "backlog", position: 1 },
        { id: "nr-in-progress", name: "In Progress", type: "started", position: 2 },
        { id: "nr-done", name: "Done", type: "completed", position: 3 },
        { id: "nr-canceled", name: "Canceled", type: "canceled", position: 4 },
      ],
    },
  ];
  const statuses = projectStatuses ?? [
    { id: "ps-backlog", name: "Backlog", type: "backlog", position: 1 },
    { id: "ps-planned", name: "Planned", type: "planned", position: 2 },
    { id: "ps-started", name: "In Progress", type: "started", position: 3 },
    { id: "ps-completed", name: "Completed", type: "completed", position: 4 },
    { id: "ps-canceled", name: "Canceled", type: "canceled", position: 5 },
  ];

  const teamsById = new Map(defaultTeams.map((t) => [t.id, t]));
  const teamsByKey = new Map(defaultTeams.map((t) => [t.key.toUpperCase(), t]));
  const statusesById = new Map(statuses.map((s) => [s.id, s]));

  const projectsById = new Map();
  for (const p of projects) {
    const teamList = (p.teamKeys ?? ["ACME"]).map((k) => teamsByKey.get(k.toUpperCase())).filter(Boolean);
    const st = statusesById.get(p.statusId) ?? statuses.find((s) => s.type === (p.statusType ?? "planned")) ?? statuses[1];
    projectsById.set(p.id, {
      id: p.id,
      slugId: p.slugId ?? p.id,
      name: p.name,
      url: p.url ?? `https://linear.app/acme/project/${p.slugId ?? p.id}`,
      state: st.type,
      status: { id: st.id, name: st.name, type: st.type },
      startDate: p.startDate ?? null,
      targetDate: p.targetDate ?? null,
      createdAt: p.createdAt ?? "2026-12-20T08:00:00.000Z",
      updatedAt: p.updatedAt ?? "2026-12-20T08:00:00.000Z",
      teams: teamList.map((t) => ({ id: t.id, key: t.key, name: t.name })),
      projectUpdates: [...(p.projectUpdates ?? [])],
    });
  }

  const issuesById = new Map();
  const issuesByKey = new Map();
  for (const raw of issues) {
    const team = teamsByKey.get((raw.teamKey ?? "ACME").toUpperCase());
    const st = team.states.find((s) => s.id === raw.stateId || s.name === raw.stateName || s.type === raw.stateType) ?? team.states[0];
    const issue = {
      id: raw.id ?? `iss-${raw.identifier.toLowerCase()}`,
      identifier: raw.identifier.toUpperCase(),
      title: raw.title ?? `Task ${raw.identifier}`,
      url: raw.url ?? `https://linear.app/acme/issue/${raw.identifier.toUpperCase()}`,
      description: raw.description ?? "",
      dueDate: raw.dueDate ?? null,
      estimate: raw.estimate ?? null,
      startedAt: raw.startedAt ?? null,
      completedAt: raw.completedAt ?? null,
      canceledAt: raw.canceledAt ?? null,
      createdAt: raw.createdAt ?? "2026-12-20T08:00:00.000Z",
      updatedAt: raw.updatedAt ?? "2026-12-20T08:00:00.000Z",
      teamId: team.id,
      state: { id: st.id, name: st.name, type: st.type },
      projectId: raw.projectId ?? null,
      comments: [...(raw.comments ?? [])],
    };
    issuesById.set(issue.id, issue);
    issuesByKey.set(issue.identifier, issue);
  }

  const mutations = [];
  const queries = [];
  let seq = 1;

  function hydrateIssue(issue) {
    const team = teamsById.get(issue.teamId);
    const proj = issue.projectId ? projectsById.get(issue.projectId) : null;
    return {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      url: issue.url,
      description: issue.description,
      dueDate: issue.dueDate,
      estimate: issue.estimate,
      startedAt: issue.startedAt,
      completedAt: issue.completedAt,
      canceledAt: issue.canceledAt,
      createdAt: issue.createdAt,
      updatedAt: issue.updatedAt,
      state: { ...issue.state },
      team: {
        id: team.id,
        key: team.key,
        name: team.name,
        states: { nodes: team.states.map((s) => ({ ...s })) },
      },
      project: proj
        ? {
          id: proj.id,
          slugId: proj.slugId,
          name: proj.name,
          url: proj.url,
          state: proj.state,
          status: { ...proj.status },
          startDate: proj.startDate,
          targetDate: proj.targetDate,
          createdAt: proj.createdAt,
          updatedAt: proj.updatedAt,
        }
        : null,
      comments: { nodes: issue.comments.map((c) => ({ ...c })) },
    };
  }

  function hydrateProject(proj) {
    const projIssues = [...issuesById.values()]
      .filter((i) => i.projectId === proj.id)
      .map((i) => ({
        id: i.id,
        identifier: i.identifier,
        title: i.title,
        url: i.url,
        dueDate: i.dueDate,
        estimate: i.estimate,
        startedAt: i.startedAt,
        completedAt: i.completedAt,
        canceledAt: i.canceledAt,
        updatedAt: i.updatedAt,
        state: { ...i.state },
      }));
    return {
      id: proj.id,
      slugId: proj.slugId,
      name: proj.name,
      url: proj.url,
      state: proj.state,
      status: { ...proj.status },
      startDate: proj.startDate,
      targetDate: proj.targetDate,
      createdAt: proj.createdAt,
      updatedAt: proj.updatedAt,
      teams: { nodes: proj.teams.map((t) => ({ ...t })) },
      issues: { nodes: projIssues },
      projectUpdates: { nodes: proj.projectUpdates.map((u) => ({ ...u })) },
    };
  }

  function matchesTeamFilter(teamsArr, vars) {
    if (vars.teamKey) return teamsArr.some((t) => t.key.toUpperCase() === vars.teamKey.toUpperCase());
    if (vars.teamId) return teamsArr.some((t) => t.id.toLowerCase() === vars.teamId.toLowerCase());
    if (vars.teamName) return teamsArr.some((t) => t.name.toLowerCase() === vars.teamName.toLowerCase());
    return true;
  }

  function handleGraphql(query, variables = {}, headers = {}) {
    if (failMode === "http-500") {
      return { status: 500, body: { error: "internal error" } };
    }
    if (failMode === "graphql-error") {
      return { status: 200, body: { errors: [{ message: "Linear rate limit exceeded" }] } };
    }
    if (failMode === "network-leak") {
      throw new Error(`request failed with authorization ${headers.authorization}`);
    }
    queries.push({ query, variables });

    if (query.includes("mutation LinearSyncIssueUpdate")) {
      const issue = issuesById.get(variables.id) ?? issuesByKey.get(String(variables.id).toUpperCase());
      if (!issue) return { status: 200, body: { errors: [{ message: "Issue not found" }] } };
      const team = teamsById.get(issue.teamId);
      const input = variables.input ?? {};
      mutations.push({ op: "issueUpdate", id: issue.identifier, input: { ...input } });
      if (input.stateId) {
        const nextState = team.states.find((s) => s.id === input.stateId);
        if (!nextState) return { status: 200, body: { errors: [{ message: "Unknown stateId" }] } };
        issue.state = { id: nextState.id, name: nextState.name, type: nextState.type };
        if (nextState.type === "started" && !issue.startedAt) issue.startedAt = NOW_ISO;
        if (nextState.type === "completed") issue.completedAt = NOW_ISO;
        if (nextState.type === "canceled") issue.canceledAt = NOW_ISO;
      }
      if (Object.hasOwn(input, "dueDate")) issue.dueDate = input.dueDate;
      issue.updatedAt = NOW_ISO;
      return { status: 200, body: { data: { issueUpdate: { success: true, issue: hydrateIssue(issue) } } } };
    }

    if (query.includes("mutation LinearSyncProjectUpdate(")) {
      const proj = projectsById.get(variables.id);
      if (!proj) return { status: 200, body: { errors: [{ message: "Project not found" }] } };
      const input = variables.input ?? {};
      mutations.push({ op: "projectUpdate", id: proj.id, input: { ...input } });
      if (input.statusId) {
        const nextStatus = statusesById.get(input.statusId);
        if (!nextStatus) return { status: 200, body: { errors: [{ message: "Unknown statusId" }] } };
        proj.status = { id: nextStatus.id, name: nextStatus.name, type: nextStatus.type };
        proj.state = nextStatus.type;
      }
      if (Object.hasOwn(input, "startDate")) proj.startDate = input.startDate;
      if (Object.hasOwn(input, "targetDate")) proj.targetDate = input.targetDate;
      proj.updatedAt = NOW_ISO;
      return { status: 200, body: { data: { projectUpdate: { success: true, project: hydrateProject(proj) } } } };
    }

    if (query.includes("mutation LinearSyncProjectUpdateCreate")) {
      const input = variables.input ?? {};
      const proj = projectsById.get(input.projectId);
      if (!proj) return { status: 200, body: { errors: [{ message: "Project not found" }] } };
      const created = {
        id: `upd-${seq++}`,
        body: input.body,
        health: input.health ?? "onTrack",
        createdAt: NOW_ISO,
      };
      proj.projectUpdates.unshift(created);
      mutations.push({ op: "projectUpdateCreate", projectId: proj.id, body: created.body, health: created.health });
      return { status: 200, body: { data: { projectUpdateCreate: { success: true, projectUpdate: created } } } };
    }

    if (query.includes("mutation LinearSyncCommentCreate")) {
      const input = variables.input ?? {};
      const issue = issuesById.get(input.issueId);
      if (!issue) return { status: 200, body: { errors: [{ message: "Issue not found" }] } };
      const created = { id: `cmt-${seq++}`, body: input.body, createdAt: NOW_ISO };
      issue.comments.push(created);
      mutations.push({ op: "commentCreate", issueKey: issue.identifier, body: created.body });
      return { status: 200, body: { data: { commentCreate: { success: true, comment: created } } } };
    }

    if (query.includes("query LinearSyncIssue")) {
      const id = String(variables.id ?? "");
      const found = issuesById.get(id) ?? issuesByKey.get(id.toUpperCase()) ?? null;
      return { status: 200, body: { data: { issue: found ? hydrateIssue(found) : null } } };
    }

    if (query.includes("query LinearSyncProject(")) {
      const found = projectsById.get(variables.id) ?? null;
      return { status: 200, body: { data: { project: found ? hydrateProject(found) : null } } };
    }

    if (query.includes("query LinearSyncProjectStatuses")) {
      return { status: 200, body: { data: { projectStatuses: { nodes: statuses.map((s) => ({ ...s })) } } } };
    }

    if (query.includes("query LinearSyncTeamProjects")) {
      const nodes = [...projectsById.values()]
        .filter((p) => matchesTeamFilter(p.teams, variables))
        .map(hydrateProject);
      return { status: 200, body: { data: { projects: { nodes } } } };
    }

    if (query.includes("query LinearSyncTeamIssues")) {
      const nodes = [...issuesById.values()]
        .filter((i) => matchesTeamFilter([teamsById.get(i.teamId)], variables))
        .map(hydrateIssue);
      return { status: 200, body: { data: { issues: { nodes } } } };
    }

    return { status: 400, body: { errors: [{ message: `Unhandled query: ${query.slice(0, 60)}` }] } };
  }

  const fetchImpl = async (_url, init) => {
    const parsed = JSON.parse(init.body);
    const res = handleGraphql(parsed.query, parsed.variables, init.headers ?? {});
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      json: async () => res.body,
    };
  };

  async function startHttpServer(t) {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body || "{}");
          const out = handleGraphql(parsed.query, parsed.variables, req.headers);
          res.writeHead(out.status, { "content-type": "application/json" });
          res.end(JSON.stringify(out.body));
        } catch (err) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ errors: [{ message: err.message }] }));
        }
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const { port } = server.address();
    return `http://127.0.0.1:${port}/graphql`;
  }

  return {
    fetchImpl,
    startHttpServer,
    mutations,
    queries,
    getIssue: (key) => issuesByKey.get(key.toUpperCase()),
    getProject: (id) => projectsById.get(id),
  };
}

function assertCleanRussianUpdate(body, label = "update") {
  assert.equal(/[—–]/.test(body), false, `${label} must not contain long dashes: ${body}`);
  assert.doesNotMatch(body, /\bPR\s*#?\d+\b|#\d+\b/i, `${label} must not contain PR numbers: ${body}`);
  assert.doesNotMatch(body, /\b(?=[a-f0-9]*\d)(?=[a-f0-9]*[a-f])[a-f0-9]{7,40}\b/, `${label} must not contain commit SHAs: ${body}`);
  const hints = proseCheck(body, { kind: "update" });
  assert.deepEqual(hints, [], `${label} failed prose-check: ${JSON.stringify(hints)}\n${body}`);
}

test("issueStarted moves Backlog issue to In Progress, activates project, sets dates, and is idempotent", async () => {
  const linear = createFakeLinear({
    projects: [{ id: "proj-1", name: "Ускорение поиска", statusType: "planned" }],
    issues: [{ identifier: "ACME-10", title: "Кэш подсказок поиска", projectId: "proj-1", stateType: "backlog", estimate: 3 }],
  });

  const first = await issueStarted("ACME-10", {
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    nowMs: NOW_MS,
  });
  assert.equal(first.ok, true);
  assert.equal(first.updated.issueState, "In Progress");
  assert.equal(first.updated.issueDueDate, "2026-12-25"); // estimate 3 -> +2 days from 2026-12-23
  assert.equal(first.updated.projectStatus, "In Progress");
  assert.equal(first.updated.projectStartDate, "2026-12-23");
  assert.equal(first.updated.projectTargetDate, "2026-12-25");
  assert.equal(linear.getIssue("ACME-10").state.name, "In Progress");
  assert.equal(linear.getProject("proj-1").status.name, "In Progress");

  const mutCount = linear.mutations.length;
  const second = await issueStarted("ACME-10", {
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    nowMs: NOW_MS,
  });
  assert.equal(second.ok, true);
  assert.equal(second.skipped, true);
  assert.equal(linear.mutations.length, mutCount);
});

test("issueInReview moves issue to In Review when team has it, skips when team lacks it or issue is closed", async () => {
  const linear = createFakeLinear({
    issues: [
      { identifier: "ACME-20", teamKey: "ACME", stateName: "In Progress" },
      { identifier: "ACME-21", teamKey: "ACME", stateName: "Done" },
      { identifier: "NOREV-1", teamKey: "NOREV", stateName: "In Progress" },
    ],
  });

  const res1 = await issueInReview("ACME-20", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl });
  assert.equal(res1.ok, true);
  assert.equal(linear.getIssue("ACME-20").state.name, "In Review");

  // Idempotent second call
  const mutsAfterFirst = linear.mutations.length;
  const res1Again = await issueInReview("ACME-20", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl });
  assert.equal(res1Again.ok, true);
  assert.equal(res1Again.skipped, true);
  assert.equal(linear.mutations.length, mutsAfterFirst);

  // Already Done issue stays Done
  const resClosed = await issueInReview("ACME-21", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl });
  assert.equal(resClosed.skipped, true);
  assert.equal(linear.getIssue("ACME-21").state.name, "Done");

  // Team without In Review state skips gracefully
  const resNoState = await issueInReview("NOREV-1", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl });
  assert.equal(resNoState.ok, true);
  assert.equal(resNoState.skipped, true);
  assert.equal(resNoState.reason, "no-review-state");
  assert.equal(linear.getIssue("NOREV-1").state.name, "In Progress");
});

test("issueMerged marks issue Done, posts clean Russian project update, completes project on last issue, and is idempotent", async () => {
  const linear = createFakeLinear({
    projects: [
      { id: "proj-2", name: "Новый импорт выписок", statusType: "started", startDate: "2026-12-20", targetDate: "2026-12-21" },
    ],
    issues: [
      {
        identifier: "ACME-30",
        title: "ACME-30: Авторазбор PDF выписок — PR #441 deadbeef",
        description: "## Цель PR\nВыписки банка теперь разбираются без ручной правки.\n",
        projectId: "proj-2",
        stateName: "In Review",
        dueDate: "2026-12-23",
      },
      {
        identifier: "ACME-31",
        title: "Поддержка мультивалютных операций",
        projectId: "proj-2",
        stateName: "In Progress",
        dueDate: "2026-12-28",
      },
    ],
  });

  // Merge first of two issues -> Done + update + overdue targetDate recalculated to 2026-12-28
  const m1 = await issueMerged("ACME-30", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, nowMs: NOW_MS });
  assert.equal(m1.ok, true);
  assert.equal(linear.getIssue("ACME-30").state.name, "Done");
  assert.equal(linear.getProject("proj-2").status.name, "In Progress");
  assert.equal(linear.getProject("proj-2").targetDate, "2026-12-28");
  const firstUpdate = linear.getProject("proj-2").projectUpdates[0];
  assert.ok(firstUpdate, "expected project update after first merge");
  assertCleanRussianUpdate(firstUpdate.body, "first merge update");
  assert.match(firstUpdate.body, /\[ACME-30\]\(https:\/\/linear\.app\/acme\/issue\/ACME-30\)$/);
  assert.match(firstUpdate.body, /Остаётся: Поддержка мультивалютных операций/);

  // Idempotent repeat of first merge -> zero extra mutations
  const mutsBeforeRepeat = linear.mutations.length;
  const m1Repeat = await issueMerged("ACME-30", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, nowMs: NOW_MS });
  assert.equal(m1Repeat.ok, true);
  assert.equal(linear.mutations.length, mutsBeforeRepeat);

  // Merge last remaining issue -> Done + project Completed + final update with «Проект завершён: »
  const m2 = await issueMerged("ACME-31", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, nowMs: NOW_MS });
  assert.equal(m2.ok, true);
  assert.equal(linear.getIssue("ACME-31").state.name, "Done");
  assert.equal(linear.getProject("proj-2").status.name, "Completed");
  const finalUpdate = linear.getProject("proj-2").projectUpdates[0];
  assert.match(finalUpdate.body, /^\*\*Проект завершён:/);
  assertCleanRussianUpdate(finalUpdate.body, "final completion update");
  assert.match(finalUpdate.body, /\[ACME-31\]\(https:\/\/linear\.app\/acme\/issue\/ACME-31\)$/);

  // Repeat completion -> idempotent
  const mutsAfterComplete = linear.mutations.length;
  const m2Repeat = await issueMerged("ACME-31", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, nowMs: NOW_MS });
  assert.equal(m2Repeat.ok, true);
  assert.equal(linear.mutations.length, mutsAfterComplete);
});

test("issueMerged posts to Тематический проект for issue-only task without changing project status", async () => {
  const linear = createFakeLinear({
    projects: [{ id: "proj-theme", name: "Устойчивость оплаты", statusType: "completed" }],
    issues: [{
      identifier: "ACME-39",
      title: "Повторная отправка чека при обрыве сети",
      description: "## Связи\nТематический проект: Устойчивость оплаты\n",
      projectId: null,
      stateName: "In Progress",
    }],
  });

  const res = await issueMerged("ACME-39", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, nowMs: NOW_MS });
  assert.equal(res.ok, true);
  assert.equal(linear.getIssue("ACME-39").state.name, "Done");
  assert.equal(linear.getProject("proj-theme").projectUpdates.length, 1);
  assertCleanRussianUpdate(linear.getProject("proj-theme").projectUpdates[0].body, "theme update");
  assert.equal(linear.mutations.some((m) => m.op === "projectUpdate"), false);
});

test("issueCanceled moves issue to Canceled with DD.MM.YYYY reason comment, skips Done issues, and is idempotent", async () => {
  const linear = createFakeLinear({
    issues: [
      { identifier: "ACME-40", stateName: "In Progress" },
      { identifier: "ACME-41", stateName: "Done" },
    ],
  });

  const res = await issueCanceled("ACME-40", "Дубль задачи — закрыто в другом проекте", {
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    nowMs: NOW_MS,
  });
  assert.equal(res.ok, true);
  assert.equal(linear.getIssue("ACME-40").state.name, "Canceled");
  assert.equal(linear.getIssue("ACME-40").comments.length, 1);
  const comment = linear.getIssue("ACME-40").comments[0].body;
  assert.match(comment, /23\.12\.2026/);
  assert.ok(comment.includes(CANCEL_COMMENT_MARKER));
  assert.equal(/[—–]/.test(comment), false, "cancel comment must not contain long dashes");

  const muts = linear.mutations.length;
  const repeat = await issueCanceled({
    issueKey: "ACME-40",
    reason: "Дубль задачи",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    nowMs: NOW_MS,
  });
  assert.equal(repeat.skipped, true);
  assert.equal(linear.mutations.length, muts);

  // Never cancel an already Done issue
  const doneRes = await issueCanceled("ACME-41", "поздно", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, nowMs: NOW_MS });
  assert.equal(doneRes.skipped, true);
  assert.equal(linear.getIssue("ACME-41").state.name, "Done");
});

test("projectUpdate, projectCompleted, releaseUpdate, and setDates work cleanly and idempotently", async () => {
  const linear = createFakeLinear({
    projects: [
      { id: "proj-dates", name: "Платежи по расписанию", statusType: "started", startDate: "2026-12-20" },
      { id: "proj-est", name: "Оценка без сроков", statusType: "started", startDate: "2026-12-20" },
    ],
    issues: [
      { identifier: "ACME-50", projectId: "proj-dates", stateName: "In Progress", estimate: 5 },
      { identifier: "ACME-51", projectId: "proj-est", stateName: "Todo", estimate: 3 },
      { identifier: "ACME-52", projectId: "proj-est", stateName: "Todo", estimate: 5 },
    ],
  });

  // projectUpdate(summary, next, opts)
  const pu = await projectUpdate(
    "Списания по расписанию — проходят без дублей PR #99 a1b2c3d",
    "Уведомления об ошибках оплаты",
    { projectId: "proj-dates", apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl },
  );
  assert.equal(pu.ok, true);
  assertCleanRussianUpdate(pu.body, "projectUpdate");

  // Duplicate projectUpdate skipped
  const puDup = await projectUpdate(
    "Списания по расписанию — проходят без дублей PR #99 a1b2c3d",
    "Уведомления об ошибках оплаты",
    { projectId: "proj-dates", apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl },
  );
  assert.equal(puDup.skipped, true);

  // releaseUpdate(version, issues, opts) resolves project from issues and deduplicates per version
  const rel = await releaseUpdate("v1.4.0", ["ACME-50"], {
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    nowMs: NOW_MS,
  });
  assert.equal(rel.ok, true);
  assert.equal(rel.projectId, "proj-dates");
  assert.match(rel.body, /^\*\*Вышла версия 1\.4\.0\*\*/);
  assert.match(rel.body, /23\.12\.2026/);
  assert.match(rel.body, /\[ACME-50\]\(https:\/\/linear\.app\/acme\/issue\/ACME-50\)/);
  assert.equal(/[—–]/.test(rel.body), false);

  const relDup = await releaseUpdate("1.4.0", ["ACME-50"], {
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    nowMs: NOW_MS,
  });
  assert.equal(relDup.skipped, true);
  assert.equal(relDup.reason, "already-posted");

  // setDates: sets dueDate on ACME-50 (+3 days for estimate 5 -> 2026-12-26) and project targetDate
  const d1 = await setDates({ issueKey: "ACME-50", apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, nowMs: NOW_MS });
  assert.equal(d1.ok, true);
  assert.equal(linear.getIssue("ACME-50").dueDate, "2026-12-26");
  assert.equal(linear.getProject("proj-dates").targetDate, "2026-12-26");

  // setDates on project with no issue due dates -> startDate (2026-12-20) + (2 + 3 = 5 days) -> 2026-12-25
  const d2 = await setDates({ projectId: "proj-est", apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, nowMs: NOW_MS });
  assert.equal(d2.ok, true);
  assert.equal(linear.getProject("proj-est").targetDate, "2026-12-25");

  // projectCompleted standalone
  const pc = await projectCompleted("proj-est", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, nowMs: NOW_MS });
  assert.equal(pc.ok, true);
  assert.equal(linear.getProject("proj-est").status.name, "Completed");
  assert.match(linear.getProject("proj-est").projectUpdates[0].body, /^\*\*Проект завершён:/);
  assertCleanRussianUpdate(linear.getProject("proj-est").projectUpdates[0].body, "standalone projectCompleted");
});

test("reconcile fixes all 5 drift categories without a model, writes one ledger line, and is idempotent", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-linear-reconcile-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".agents"), { recursive: true });
  const configPath = path.join(root, ".agents", "mono-workflow.config.json");
  atomicJson(configPath, { schemaVersion: 1, projectName: "Acme App", linearTeam: "Acme Product" });
  atomicJson(path.join(root, "workers.json"), {
    "ACME-102": { issue: "ACME-102", pid: process.pid, procStart: processStart(process.pid), spawned_at: "2026-12-21T08:00:00.000Z" },
  });

  const linear = createFakeLinear({
    projects: [
      // P1: moved issues, last update >24h ago -> needs status update
      {
        id: "p-stale-upd",
        name: "Каталог шаблонов",
        statusType: "started",
        startDate: "2026-12-18",
        targetDate: "2026-12-30",
        projectUpdates: [{ id: "u-old", body: "Старый апдейт", health: "onTrack", createdAt: "2026-12-20T08:00:00.000Z" }],
      },
      // P2: missing targetDate, has issue with dueDate -> set from issue dueDate
      {
        id: "p-no-date-due",
        name: "Поиск по тегам",
        statusType: "started",
        startDate: "2026-12-22",
        targetDate: null,
        projectUpdates: [{ id: "u-fresh", body: "Свежий апдейт", health: "onTrack", createdAt: "2026-12-23T08:00:00.000Z" }],
      },
      // P3: missing targetDate, no issue dueDates -> set from startDate + estimate
      {
        id: "p-no-date-est",
        name: "Экспорт отчётов",
        statusType: "started",
        startDate: "2026-12-22",
        targetDate: null,
        projectUpdates: [{ id: "u-fresh-2", body: "Свежий апдейт", health: "onTrack", createdAt: "2026-12-23T08:00:00.000Z" }],
      },
      // P4: all issues closed (after ACME-100 gets marked Done from merged PR) -> Completed + final update
      {
        id: "p-all-closed",
        name: "Быстрая авторизация",
        statusType: "started",
        startDate: "2026-12-19",
        targetDate: "2026-12-24",
      },
    ],
    issues: [
      // Merged PR on GitHub, still In Progress in Linear -> Done (which also completes p-all-closed!)
      { identifier: "ACME-100", title: "Вход по одноразовому коду", projectId: "p-all-closed", stateName: "In Progress", startedAt: "2026-12-22T10:00:00.000Z", updatedAt: "2026-12-22T10:00:00.000Z" },
      // Stale In Progress (>24h, no live worker) -> one comment, keep status
      { identifier: "ACME-101", title: "Фильтр по категориям", projectId: "p-stale-upd", stateName: "In Progress", startedAt: "2026-12-21T08:00:00.000Z", updatedAt: "2026-12-21T08:00:00.000Z", dueDate: "2026-12-27" },
      // Live worker -> must NOT get stale comment
      { identifier: "ACME-102", title: "Живой воркер", projectId: "p-no-date-due", stateName: "In Progress", startedAt: "2026-12-21T08:00:00.000Z", updatedAt: "2026-12-21T08:00:00.000Z", dueDate: "2026-12-29" },
      // No dueDate, estimate 5 (3 days) on p-no-date-est
      { identifier: "ACME-103", title: "Выгрузка CSV", projectId: "p-no-date-est", stateName: "Todo", estimate: 5 },
    ],
  });

  const mockGhJson = (args) => {
    if (String(args[1] || "").startsWith("repos/acme/app/pulls?")) {
      return [{
        number: 77,
        title: "ACME-100: Вход по одноразовому коду",
        head: { ref: "sasha/ACME-100-otp", sha: "1234567890abcdef1234567890abcdef12345678" },
        created_at: "2026-12-22T11:00:00.000Z",
        updated_at: "2026-12-22T12:00:00.000Z",
        merged_at: "2026-12-22T12:00:00.000Z",
      }];
    }
    return [];
  };

  const r1 = await reconcile({
    root,
    repo: "acme/app",
    configPath,
    nowMs: NOW_MS,
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    ghJson: mockGhJson,
    isLiveWorker: (entry) => entry?.issue === "ACME-102",
  });

  assert.equal(r1.ok, true);
  assert.deepEqual(r1.counts, { done: 1, stale: 1, updates: 1, dates: 2, completed: 1 });
  assert.equal(linear.getIssue("ACME-100").state.name, "Done");
  assert.equal(linear.getIssue("ACME-101").state.name, "In Progress");
  assert.equal(linear.getIssue("ACME-101").comments.length, 1);
  assert.ok(linear.getIssue("ACME-101").comments[0].body.includes(STALE_COMMENT_MARKER));
  assert.match(linear.getIssue("ACME-101").comments[0].body, /23\.12\.2026/);
  assert.equal(linear.getIssue("ACME-102").comments.length, 0);
  assert.equal(linear.getProject("p-no-date-due").targetDate, "2026-12-29");
  assert.equal(linear.getProject("p-no-date-est").targetDate, "2026-12-25");
  assert.equal(linear.getProject("p-all-closed").status.name, "Completed");
  assertCleanRussianUpdate(linear.getProject("p-all-closed").projectUpdates[0].body, "reconcile completion update");
  assertCleanRussianUpdate(linear.getProject("p-stale-upd").projectUpdates[0].body, "reconcile state update");

  // One line written to ledger.md + state persisted
  const ledgerLines = fs.readFileSync(path.join(root, "ledger.md"), "utf8").trim().split("\n");
  assert.equal(ledgerLines.length, 1);
  assert.match(ledgerLines[0], /LINEAR_RECONCILE linear-sync reconcile \(23\.12\.2026\): done=1 stale=1 updates=1 dates=2 completed=1 warnings=0/);
  const savedState = readReconcileState(root);
  assert.equal(savedState.lastRunAt, NOW_ISO);

  // Idempotent 2nd pass: zero mutations, all counts zero
  const mutsBeforeSecond = linear.mutations.length;
  const r2 = await reconcile({
    root,
    repo: "acme/app",
    configPath,
    nowMs: NOW_MS + 60_000,
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    ghJson: mockGhJson,
    isLiveWorker: (entry) => entry?.issue === "ACME-102",
  });
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.counts, { done: 0, stale: 0, updates: 0, dates: 0, completed: 0 });
  assert.equal(linear.mutations.length, mutsBeforeSecond);
});

test("Linear failures are warning-only, never throw, and never leak LINEAR_API_KEY", async () => {
  const secretKey = "lin_api_TOPSECRET_XYZ_999";
  const warnings = [];
  const warn = (msg) => warnings.push(msg);

  for (const failMode of ["http-500", "graphql-error", "network-leak"]) {
    const linear = createFakeLinear({ failMode });
    const opts = { apiKey: secretKey, fetchImpl: linear.fetchImpl, warn, nowMs: NOW_MS };
    for (const res of [
      await issueStarted("ACME-1", opts),
      await issueInReview("ACME-1", opts),
      await issueMerged("ACME-1", opts),
      await issueCanceled("ACME-1", "причина", opts),
      await projectUpdate("итог", "дальше", { ...opts, projectId: "p-1" }),
      await projectCompleted("p-1", opts),
      await releaseUpdate("1.0.0", ["ACME-1"], { ...opts, projectId: "p-1" }),
      await setDates({ issueKey: "ACME-1", ...opts }),
      await reconcile({ ...opts, teamKey: "ACME", writeLedger: false, persistState: false }),
    ]) {
      assert.equal(res.ok, false, `expected ok:false on ${failMode}`);
      assert.ok(typeof res.warning === "string" && res.warning.length > 0);
      assert.equal(res.warning.includes(secretKey), false, "warning leaked secret");
      assert.equal(res.warning.includes("TOPSECRET"), false, "warning leaked secret piece");
    }
  }

  // Invalid key with newline never calls fetch and never leaks key
  let called = false;
  const badKey = "lin_api_BADSECRET\ninjected: yes";
  const badRes = await issueStarted("ACME-1", {
    apiKey: badKey,
    fetchImpl: async () => { called = true; throw new Error("must not call"); },
    warn,
  });
  assert.equal(called, false);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.warning.includes("BADSECRET"), false);
  assert.equal(warnings.join("\n").includes("TOPSECRET"), false);
  assert.equal(warnings.join("\n").includes("BADSECRET"), false);

  // Missing key skips quietly without warnings
  const silentWarnings = [];
  const noKey = await issueStarted("ACME-1", { env: {}, apiKey: "", warn: (m) => silentWarnings.push(m) });
  assert.equal(noKey.ok, true);
  assert.equal(noKey.skipped, true);
  assert.equal(silentWarnings.length, 0);
});

test("awake-time cadence excludes Mac sleep from daily reconcile interval", () => {
  const lastRunMs = Date.parse("2026-12-22T12:00:00.000Z");
  const nowMs = Date.parse("2026-12-23T14:00:00.000Z"); // 26h wall clock
  // Slept 10 hours -> only 16h awake (< 24h)
  const sleepEvents = [
    { type: "Sleep", at: Date.parse("2026-12-22T22:00:00.000Z"), reason: "Idle" },
    { type: "Wake", at: Date.parse("2026-12-23T08:00:00.000Z"), reason: "User" },
  ];
  assert.equal(isReconcileDue({ lastRunAt: new Date(lastRunMs).toISOString() }, nowMs, 86_400, () => sleepEvents), false);
  // 35h wall clock with 10h sleep -> 25h awake (>= 24h) -> due!
  const laterMs = Date.parse("2026-12-23T23:00:00.000Z");
  assert.equal(isReconcileDue({ lastRunAt: new Date(lastRunMs).toISOString() }, laterMs, 86_400, () => sleepEvents), true);
  // First run ever -> due
  assert.equal(isReconcileDue({ lastRunAt: null }, nowMs, 86_400, () => []), true);
});

test("wired integration: autoMergePr calls issueMerged and never blocks merge when Linear fails", async () => {
  const head = "a".repeat(40);
  const mergeSha = "b".repeat(40);
  const linear = createFakeLinear({
    projects: [{ id: "p-auto", name: "Автомерж", statusType: "started", startDate: "2026-12-20", targetDate: "2026-12-25" }],
    issues: [{ identifier: "ACME-60", title: "Автоматическое вливание", projectId: "p-auto", stateName: "In Review" }],
  });

  const okRes = await autoMergePr(
    { repo: "acme/app", pr: 12, head, issue: "ACME-60", judgment: { head } },
    {
      readShipSnapshot: async () => ({
        state: "OPEN",
        isDraft: false,
        viewer: "owner",
        head,
        headRefName: "sasha/ACME-60-automerge",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviews: [{ id: 1, state: "APPROVED", commit_id: head, submitted_at: NOW_ISO, user: { login: "owner" } }],
        threads: [],
        botComments: [],
        checks: [{ __typename: "CheckRun", name: "validate", status: "COMPLETED", conclusion: "SUCCESS", head }],
      }),
      gh: () => "",
      ghJson: () => ({ merge_commit_sha: mergeSha }),
      issueMerged: (opts) => issueMerged({ ...opts, apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, nowMs: NOW_MS }),
    },
  );
  assert.equal(okRes.merged, true);
  assert.equal(linear.getIssue("ACME-60").state.name, "Done");
  assert.equal(linear.getProject("p-auto").status.name, "Completed");

  // Even if Linear throws/fails, autoMergePr STILL returns merged: true
  const failRes = await autoMergePr(
    { repo: "acme/app", pr: 13, head, issue: "ACME-60", judgment: { head } },
    {
      readShipSnapshot: async () => ({
        state: "OPEN",
        isDraft: false,
        viewer: "owner",
        head,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviews: [{ id: 1, state: "APPROVED", commit_id: head, submitted_at: NOW_ISO, user: { login: "owner" } }],
        threads: [],
        botComments: [],
        checks: [{ __typename: "CheckRun", name: "validate", status: "COMPLETED", conclusion: "SUCCESS", head }],
      }),
      gh: () => "",
      ghJson: () => ({ merge_commit_sha: mergeSha }),
      issueMerged: async () => { throw new Error("Linear outage"); },
    },
  );
  assert.equal(failRes.merged, true);
});

test("wired integration: retire --mode cancel cancels Linear issue with reason", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-retire-cancel-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, "root");
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  atomicJson(path.join(root, "workers.json"), {
    "ACME-70": {
      issue: "ACME-70",
      attempt: 1,
      stage: "mono-deliver",
      pid: null,
      worktree: path.join(scratch, "wt"),
    },
  });

  const linear = createFakeLinear({
    issues: [{ identifier: "ACME-70", stateName: "In Progress" }],
  });
  const apiUrl = await linear.startHttpServer(t);

  // Run retire asynchronously so the in-process fake Linear HTTP server stays responsive.
  const res = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        path.join(checkout, "scripts", "orchestrator", "retire.mjs"),
        "--root", root,
        "--issue", "ACME-70",
        "--attempt", "1",
        "--mode", "cancel",
        "--reason", "Перенесли в другой этап",
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...verificationEnvironment(process.env), LINEAR_API_KEY: FAKE_KEY, MONO_LINEAR_API_URL: apiUrl },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", reject);
    child.on("exit", (status) => resolve({ status, stdout, stderr }));
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /ACME-70 a1 retired \(cancel\)/);
  assert.equal(linear.getIssue("ACME-70").state.name, "Canceled");
  assert.equal(linear.getIssue("ACME-70").comments.length, 1);
  assert.match(linear.getIssue("ACME-70").comments[0].body, /Перенесли в другой этап/);
});

test("wired integration: pack-release collectReleaseIssues + syncPackReleaseToLinear posts one release update", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mono-release-sync-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, "repo");
  const root = path.join(tmp, "root");
  fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const git = (...args) => execFileSync("git", args, { cwd: repo, env: gitEnv, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  atomicJson(path.join(repo, ".agents/mono-workflow.config.json"), { schemaVersion: 1, projectName: "Acme", linearTeam: "Acme Product" });
  fs.writeFileSync(path.join(repo, "VERSION"), "2.1.0\n");
  fs.writeFileSync(
    path.join(repo, "CHANGELOG.md"),
    [
      "# Changelog",
      "",
      "## [2.1.0] - 2026-12-23",
      "",
      "<!-- fragment: ACME-80 sha256:0000000000000000000000000000000000000000000000000000000000000001 -->",
      "- Новый экспорт отчётов (ACME-80).",
      "<!-- fragment: ACME-81 sha256:0000000000000000000000000000000000000000000000000000000000000002 -->",
      "- Исправлена загрузка выписок (ACME-81).",
      "",
    ].join("\n"),
  );
  git("add", ".");
  git("commit", "-qm", "release 2.1.0");
  const sha = git("rev-parse", "HEAD");

  const collected = collectReleaseIssues(repo, sha, "v2.1.0", gitEnv);
  assert.deepEqual(collected, ["ACME-80", "ACME-81"]);

  const linear = createFakeLinear({
    projects: [{ id: "p-rel", name: "Выпуски Acme", statusType: "started", startDate: "2026-12-01", targetDate: "2026-12-31" }],
    issues: [
      { identifier: "ACME-80", projectId: "p-rel", stateName: "Done" },
      { identifier: "ACME-81", projectId: "p-rel", stateName: "Done" },
    ],
  });

  const res = await syncPackReleaseToLinear({
    root,
    repo,
    tag: "v2.1.0",
    commit: sha,
    env: { ...gitEnv, LINEAR_API_KEY: FAKE_KEY },
    releaseUpdateFn: (opts) => releaseUpdate({ ...opts, fetchImpl: linear.fetchImpl, nowMs: NOW_MS }),
  });
  assert.equal(res.ok, true);
  assert.equal(linear.getProject("p-rel").projectUpdates.length, 1);
  assert.match(linear.getProject("p-rel").projectUpdates[0].body, /^\*\*Вышла версия 2\.1\.0\*\*/);
  assert.match(linear.getProject("p-rel").projectUpdates[0].body, /ACME-80/);
  assert.match(linear.getProject("p-rel").projectUpdates[0].body, /ACME-81/);
});

test("wired integration: watch-workers runs daily reconcile on awake cadence without stopping workers", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-watcher-reconcile-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, "root");
  const repoDir = path.join(scratch, "acme-repo");
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".agents"), { recursive: true });
  const configPath = path.join(repoDir, ".agents", "mono-workflow.config.json");
  atomicJson(configPath, { schemaVersion: 1, projectName: "Acme", linearTeam: "Acme Product" });
  atomicJson(path.join(root, "control.json"), { state: "active" });
  atomicJson(path.join(root, "workers.json"), {});

  const linear = createFakeLinear({
    projects: [{ id: "p-watch", name: "Автосинк сторожа", statusType: "started", startDate: "2026-12-20", targetDate: null }],
    issues: [{ identifier: "ACME-90", projectId: "p-watch", stateName: "Todo", estimate: 3 }],
  });
  const apiUrl = await linear.startHttpServer(t);

  const child = spawn(
    process.execPath,
    [
      watchScript,
      "--root", root,
      "--config", configPath,
      "--interval-sec", "1",
      "--reconcile-interval-sec", "3600",
      "--idle-sec", "3600",
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, LINEAR_API_KEY: FAKE_KEY, MONO_LINEAR_API_URL: apiUrl },
    },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  t.after(() => { try { child.kill("SIGTERM"); } catch {} });

  const stateFile = path.join(root, "linear-reconcile.json");
  const ledgerFile = path.join(root, "ledger.md");
  const deadline = Date.now() + 15_000;
  while (
    Date.now() < deadline &&
    (!fs.existsSync(stateFile) || !fs.existsSync(ledgerFile) || !/watch-workers: linear-sync reconcile/.test(stderr))
  ) {
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));

  assert.ok(fs.existsSync(stateFile), `expected linear-reconcile.json to be written; stderr=${stderr}`);
  assert.ok(fs.existsSync(ledgerFile), `expected ledger.md to be written; stderr=${stderr}`);
  assert.equal(linear.getProject("p-watch").targetDate, "2026-12-22");
  const ledger = fs.readFileSync(ledgerFile, "utf8");
  assert.match(ledger, /LINEAR_RECONCILE/);
  assert.match(stderr, /watch-workers: linear-sync reconcile/);
});

test("CLI --help exits 0 and text helpers strip long dashes, SHAs, PR numbers, and format DD.MM.YYYY", () => {
  const res = spawnSync(process.execPath, [cliScript, "--help"], { encoding: "utf8" });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /reconcile/);
  assert.equal(formatDateRu("2026-12-23"), "23.12.2026");
  const clean = sanitizeProductText("ACME-1: Новая кнопка — PR #123 abc1234 (2026-12-23)");
  assert.equal(/[—–]/.test(clean), false);
  assert.doesNotMatch(clean, /#123|abc1234|ACME-1/);
  assert.match(clean, /23\.12\.2026/);
  const body = formatProjectUpdateBody({
    title: "Кнопка оплаты — теперь работает быстрее PR #9",
    summary: "Оплата проходит за один шаг без задержки.",
    next: "История платежей",
    issueKey: "ACME-1",
    issueUrl: "https://linear.app/acme/issue/ACME-1",
  });
  assertCleanRussianUpdate(body, "formatProjectUpdateBody");
  const relBody = formatReleaseUpdateBody({
    version: "v3.0.0",
    issues: [{ identifier: "ACME-1", url: "https://linear.app/acme/issue/ACME-1" }],
    dateMs: NOW_MS,
  });
  assert.equal(/[—–]/.test(relBody), false);
  assert.match(relBody, /23\.12\.2026/);
  assert.equal(computeProjectTargetDate({ startDate: "2026-12-20", issues: [{ estimate: 2, state: { type: "unstarted" } }] }), "2026-12-21");
});

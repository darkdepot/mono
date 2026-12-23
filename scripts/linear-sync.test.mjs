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
  STALE_JOURNAL_KEY_MS,
  canAutoCompleteProject,
  computeProjectTargetDate,
  formatDateRu,
  formatProjectUpdateBody,
  formatReleaseUpdateBody,
  isReconcileDue,
  isReconcileLockHeld,
  issueCanceled,
  issueInReview,
  issueMerged,
  issueStarted,
  journalKeyIssueCanceled,
  journalKeyProjectCompleted,
  journalKeyProjectIssueUpdate,
  journalKeyReleaseUpdate,
  pickIssueState,
  postedJournalDir,
  projectCompleted,
  projectUpdate,
  readReconcileState,
  reconcile,
  reconcileLockFile,
  releaseUpdate,
  resolveReleaseTargetProject,
  sanitizeProductText,
  setDates,
  triggerIssueInReview,
  triggerIssueMerged,
  triggerIssueStarted,
} from "./linear-sync.mjs";
import { check as proseCheck } from "./prose-check.mjs";
import { autoMergePr } from "./orchestrator/auto-merge.mjs";
import { collectReleaseIssues, syncPackReleaseToLinear } from "./pack-release.mjs";
import { retire } from "./orchestrator/retire.mjs";
import { atomicJson, processStart, processStartEpoch, verificationEnvironment } from "./runtime.mjs";

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const watchScript = path.join(checkout, "scripts", "watch-workers.mjs");
const cliScript = path.join(checkout, "scripts", "linear-sync.mjs");

const NOW_ISO = "2026-12-23T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const FAKE_KEY = "lin_api_fake_test_key_0001";
const MAX_LINEAR_COMPLEXITY = 10_000;
const MAX_LINEAR_PAGE_SIZE = 50;

function makeJournalDir(t, prefix = "mono-ls-journal-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Conservative Linear GraphQL query complexity & page-size validator:
// - Rejects any `first: N` where N > 50.
// - Multiplies child selection cost by `first` on list connections (nested lists multiply!).
function analyzeGraphqlQuery(query) {
  const clean = String(query ?? "").replace(/#[^\n]*/g, " ");
  const listFields = new Set([
    "projects",
    "issues",
    "comments",
    "projectUpdates",
    "states",
    "teams",
    "projectStatuses",
  ]);
  const openIdx = clean.indexOf("{");
  if (openIdx < 0) return { complexity: 1, maxFirst: 0 };

  let maxFirst = 0;
  let pos = openIdx;

  function parseBlock() {
    if (clean[pos] !== "{") return 0;
    pos += 1;
    let cost = 0;
    while (pos < clean.length) {
      while (pos < clean.length && /[\s,]/.test(clean[pos])) pos += 1;
      if (pos >= clean.length) break;
      if (clean[pos] === "}") {
        pos += 1;
        break;
      }
      const nameMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(clean.slice(pos));
      if (!nameMatch) {
        pos += 1;
        continue;
      }
      const fieldName = nameMatch[0];
      pos += fieldName.length;
      while (pos < clean.length && /\s/.test(clean[pos])) pos += 1;

      let firstArg = null;
      if (clean[pos] === "(") {
        let depth = 0;
        const start = pos;
        while (pos < clean.length) {
          if (clean[pos] === "(") depth += 1;
          else if (clean[pos] === ")") {
            depth -= 1;
            if (depth === 0) { pos += 1; break; }
          }
          pos += 1;
        }
        const argsStr = clean.slice(start, pos);
        const m = /\bfirst\s*:\s*(\d+)/.exec(argsStr);
        if (m) {
          firstArg = Number(m[1]);
          if (firstArg > maxFirst) maxFirst = firstArg;
        }
      }
      while (pos < clean.length && /\s/.test(clean[pos])) pos += 1;

      if (clean[pos] === "{") {
        const subCost = parseBlock();
        if (listFields.has(fieldName)) {
          const multiplier = firstArg ?? 50;
          cost += multiplier * Math.max(1, subCost);
        } else {
          cost += 1 + subCost;
        }
      } else {
        cost += 1;
      }
    }
    return cost;
  }

  const complexity = parseBlock();
  return { complexity, maxFirst };
}

function paginateSlice(items, first = MAX_LINEAR_PAGE_SIZE, after = null) {
  const limit = Math.min(MAX_LINEAR_PAGE_SIZE, Math.max(1, Number(first) || MAX_LINEAR_PAGE_SIZE));
  let start = 0;
  if (after != null) {
    const parsed = Number(String(after).replace(/^cursor:/, ""));
    if (Number.isInteger(parsed) && parsed >= 0) start = parsed;
  }
  const slice = items.slice(start, start + limit);
  const nextIdx = start + slice.length;
  const hasNextPage = nextIdx < items.length;
  return {
    nodes: slice,
    pageInfo: {
      hasNextPage,
      endCursor: hasNextPage ? `cursor:${nextIdx}` : null,
    },
  };
}

function createFakeLinear({
  teams = null,
  projectStatuses = null,
  projects = [],
  issues = [],
  failMode = null,
  mutationFail = null,
  delayMs = 0,
  maxComplexity = MAX_LINEAR_COMPLEXITY,
  maxPageSize = MAX_LINEAR_PAGE_SIZE,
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
    { id: "ps-paused", name: "Paused", type: "paused", position: 3 },
    { id: "ps-started", name: "In Progress", type: "started", position: 4 },
    { id: "ps-completed", name: "Completed", type: "completed", position: 5 },
    { id: "ps-canceled", name: "Canceled", type: "canceled", position: 6 },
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
    const numMatch = /-(\d+)$/.exec(raw.identifier);
    const issue = {
      id: raw.id ?? `iss-${raw.identifier.toLowerCase()}`,
      identifier: raw.identifier.toUpperCase(),
      number: numMatch ? Number(numMatch[1]) : 1,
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
  const mutFail = { ...(mutationFail ?? {}) };
  let currentFailMode = failMode;
  let currentNowIso = NOW_ISO;
  let onQueryHook = null;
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
    };
  }

  function hydrateProject(proj) {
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
    };
  }

  function matchesTeamFilter(teamsArr, vars) {
    if (vars.teamKey) return teamsArr.some((t) => t.key.toUpperCase() === vars.teamKey.toUpperCase());
    if (vars.teamId) return teamsArr.some((t) => t.id.toLowerCase() === vars.teamId.toLowerCase());
    if (vars.teamName) return teamsArr.some((t) => t.name.toLowerCase() === vars.teamName.toLowerCase());
    return true;
  }

  function matchesIssueFilter(issue, filter) {
    if (!filter || typeof filter !== "object") return true;
    if (Array.isArray(filter.or)) {
      return filter.or.some((clause) => matchesIssueFilter(issue, clause));
    }
    if (filter.team?.key?.eq) {
      const team = teamsById.get(issue.teamId);
      if (!team || team.key.toUpperCase() !== String(filter.team.key.eq).toUpperCase()) return false;
    }
    if (filter.number) {
      if (Array.isArray(filter.number.in) && !filter.number.in.includes(issue.number)) return false;
      if (filter.number.eq != null && issue.number !== Number(filter.number.eq)) return false;
    }
    if (filter.project?.id?.eq && issue.projectId !== filter.project.id.eq) return false;
    return true;
  }

  function handleGraphql(query, variables = {}, headers = {}) {
    if (currentFailMode === "http-500") {
      return { status: 500, body: { error: "internal error" } };
    }
    if (currentFailMode === "graphql-error") {
      return { status: 200, body: { errors: [{ message: "Linear rate limit exceeded" }] } };
    }
    if (currentFailMode === "network-leak") {
      throw new Error(`request failed with authorization ${headers.authorization}`);
    }

    const analysis = analyzeGraphqlQuery(query);
    if (analysis.maxFirst > maxPageSize) {
      return {
        status: 200,
        body: { errors: [{ message: `Query page size ${analysis.maxFirst} exceeds limit ${maxPageSize}` }] },
      };
    }
    if (analysis.complexity > maxComplexity) {
      return {
        status: 200,
        body: { errors: [{ message: `Query complexity ${analysis.complexity} exceeds max ${maxComplexity}` }] },
      };
    }

    queries.push({ query, variables, complexity: analysis.complexity });
    if (typeof onQueryHook === "function") onQueryHook({ query, variables });

    if (query.includes("mutation LinearSyncIssueUpdate")) {
      if (mutFail.issueUpdate === "success-false") {
        mutations.push({ op: "issueUpdate", id: variables.id, input: { ...(variables.input ?? {}) }, failed: true });
        return { status: 200, body: { data: { issueUpdate: { success: false, issue: null } } } };
      }
      if (mutFail.issueUpdate === "error") {
        return { status: 200, body: { errors: [{ message: "issueUpdate denied" }] } };
      }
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
      if (mutFail.projectUpdate === "success-false") {
        mutations.push({ op: "projectUpdate", id: variables.id, input: { ...(variables.input ?? {}) }, failed: true });
        return { status: 200, body: { data: { projectUpdate: { success: false, project: null } } } };
      }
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
      if (mutFail.projectUpdateCreate === "success-false") {
        mutations.push({ op: "projectUpdateCreate", projectId: variables.input?.projectId, failed: true });
        return { status: 200, body: { data: { projectUpdateCreate: { success: false, projectUpdate: null } } } };
      }
      const input = variables.input ?? {};
      const proj = projectsById.get(input.projectId);
      if (!proj) return { status: 200, body: { errors: [{ message: "Project not found" }] } };
      const created = {
        id: `upd-${seq++}`,
        body: input.body,
        health: input.health ?? "onTrack",
        createdAt: currentNowIso,
      };
      proj.projectUpdates.unshift(created);
      mutations.push({ op: "projectUpdateCreate", projectId: proj.id, body: created.body, health: created.health });
      return { status: 200, body: { data: { projectUpdateCreate: { success: true, projectUpdate: created } } } };
    }

    if (query.includes("mutation LinearSyncCommentCreate")) {
      if (mutFail.commentCreate === "success-false") {
        mutations.push({ op: "commentCreate", issueId: variables.input?.issueId, failed: true });
        return { status: 200, body: { data: { commentCreate: { success: false, comment: null } } } };
      }
      const input = variables.input ?? {};
      const issue = issuesById.get(input.issueId);
      if (!issue) return { status: 200, body: { errors: [{ message: "Issue not found" }] } };
      const created = { id: `cmt-${seq++}`, body: input.body, createdAt: currentNowIso };
      issue.comments.push(created);
      mutations.push({ op: "commentCreate", issueKey: issue.identifier, body: created.body });
      return { status: 200, body: { data: { commentCreate: { success: true, comment: created } } } };
    }

    if (query.includes("query LinearSyncIssueState")) {
      const id = String(variables.id ?? "");
      const found = issuesById.get(id) ?? issuesByKey.get(id.toUpperCase()) ?? null;
      return {
        status: 200,
        body: {
          data: {
            issue: found ? { id: found.id, state: { ...found.state } } : null,
          },
        },
      };
    }

    if (query.includes("query LinearSyncIssueComments")) {
      const id = String(variables.id ?? "");
      const found = issuesById.get(id) ?? issuesByKey.get(id.toUpperCase()) ?? null;
      if (!found) return { status: 200, body: { data: { issue: null } } };
      return {
        status: 200,
        body: {
          data: {
            issue: {
              id: found.id,
              comments: paginateSlice(found.comments.map((c) => ({ ...c })), maxPageSize, variables.after),
            },
          },
        },
      };
    }

    if (query.includes("query LinearSyncIssue(")) {
      const id = String(variables.id ?? "");
      const found = issuesById.get(id) ?? issuesByKey.get(id.toUpperCase()) ?? null;
      return { status: 200, body: { data: { issue: found ? hydrateIssue(found) : null } } };
    }

    if (query.includes("query LinearSyncProjectUpdates")) {
      const found = projectsById.get(variables.id) ?? null;
      if (!found) return { status: 200, body: { data: { project: null } } };
      return {
        status: 200,
        body: {
          data: {
            project: {
              id: found.id,
              projectUpdates: paginateSlice(found.projectUpdates.map((u) => ({ ...u })), maxPageSize, variables.after),
            },
          },
        },
      };
    }

    if (query.includes("query LinearSyncProjectIssues")) {
      const list = [...issuesById.values()]
        .filter((i) => i.projectId === variables.projectId)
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
      return { status: 200, body: { data: { issues: paginateSlice(list, maxPageSize, variables.after) } } };
    }

    if (query.includes("query LinearSyncProject(")) {
      const found = projectsById.get(variables.id) ?? null;
      return { status: 200, body: { data: { project: found ? hydrateProject(found) : null } } };
    }

    if (query.includes("query LinearSyncReleaseIssues")) {
      const list = [...issuesById.values()]
        .filter((i) => matchesIssueFilter(i, variables.filter))
        .map((i) => ({
          id: i.id,
          identifier: i.identifier,
          title: i.title,
          url: i.url,
          project: i.projectId ? { id: i.projectId } : null,
        }));
      return { status: 200, body: { data: { issues: paginateSlice(list, maxPageSize, variables.after) } } };
    }

    if (query.includes("query LinearSyncProjectStatuses")) {
      return { status: 200, body: { data: { projectStatuses: { nodes: statuses.map((s) => ({ ...s })) } } } };
    }

    if (query.includes("query LinearSyncTeamStates")) {
      const matched = defaultTeams
        .filter((t) => matchesTeamFilter([t], variables))
        .map((t) => ({
          id: t.id,
          key: t.key,
          name: t.name,
          states: { nodes: t.states.map((s) => ({ ...s })) },
        }));
      return { status: 200, body: { data: { teams: { nodes: matched } } } };
    }

    if (query.includes("query LinearSyncTeamProjects")) {
      const list = [...projectsById.values()]
        .filter((p) => matchesTeamFilter(p.teams, variables))
        .map(hydrateProject);
      return { status: 200, body: { data: { projects: paginateSlice(list, maxPageSize, variables.after) } } };
    }

    if (query.includes("query LinearSyncTeamIssues")) {
      const list = [...issuesById.values()]
        .filter((i) => matchesTeamFilter([teamsById.get(i.teamId)], variables))
        .map((i) => {
          const team = teamsById.get(i.teamId);
          return {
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
            createdAt: i.createdAt,
            state: { ...i.state },
            team: { id: team.id, key: team.key },
            project: i.projectId ? { id: i.projectId } : null,
          };
        });
      return { status: 200, body: { data: { issues: paginateSlice(list, maxPageSize, variables.after) } } };
    }

    return { status: 400, body: { errors: [{ message: `Unhandled query: ${query.slice(0, 60)}` }] } };
  }

  const fetchImpl = async (_url, init) => {
    if (currentFailMode === "hang") {
      return new Promise((_resolve, reject) => {
        if (init?.signal) {
          init.signal.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")), { once: true });
        }
      });
    }
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    const parsed = JSON.parse(init.body);
    const res = handleGraphql(parsed.query, parsed.variables, init.headers ?? {});
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      json: async () => res.body,
    };
  };

  async function startHttpServer(t) {
    const openSockets = new Set();
    const server = http.createServer((req, res) => {
      if (currentFailMode === "hang") {
        // Deliberately keep connection open without sending a response.
        req.resume();
        return;
      }
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const respond = () => {
          try {
            const parsed = JSON.parse(body || "{}");
            const out = handleGraphql(parsed.query, parsed.variables, req.headers);
            res.writeHead(out.status, { "content-type": "application/json" });
            res.end(JSON.stringify(out.body));
          } catch (err) {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ errors: [{ message: err.message }] }));
          }
        };
        if (delayMs > 0) setTimeout(respond, delayMs);
        else respond();
      });
    });
    server.on("connection", (sock) => {
      openSockets.add(sock);
      sock.on("close", () => openSockets.delete(sock));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
      for (const sock of openSockets) sock.destroy();
      await new Promise((resolve) => server.close(resolve));
    });
    const { port } = server.address();
    return `http://127.0.0.1:${port}/graphql`;
  }

  return {
    fetchImpl,
    startHttpServer,
    mutations,
    queries,
    mutFail,
    handleGraphql,
    setNow: (iso) => { currentNowIso = iso; },
    setFailMode: (mode) => { currentFailMode = mode; },
    setOnQuery: (fn) => { onQueryHook = fn; },
    setIssueState: (key, stateName) => {
      const iss = issuesByKey.get(key.toUpperCase());
      if (!iss) throw new Error(`unknown issue ${key}`);
      const team = teamsById.get(iss.teamId);
      const st = team.states.find((s) => s.name === stateName || s.type === stateName);
      if (!st) throw new Error(`unknown state ${stateName}`);
      iss.state = { id: st.id, name: st.name, type: st.type };
      iss.updatedAt = currentNowIso;
    },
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

test("issueStarted moves Backlog issue to In Progress, activates Backlog and Paused projects, sets dates, and is idempotent", async (t) => {
  const journalDir = makeJournalDir(t);
  const linear = createFakeLinear({
    projects: [
      { id: "proj-backlog", name: "Ускорение поиска", statusType: "backlog" },
      { id: "proj-paused", name: "Новые уведомления", statusType: "paused" },
    ],
    issues: [
      { identifier: "ACME-10", title: "Кэш подсказок поиска", projectId: "proj-backlog", stateType: "backlog", estimate: 3 },
      { identifier: "ACME-11", title: "Повторная отправка пушей", projectId: "proj-paused", stateType: "unstarted", estimate: 2 },
    ],
  });

  const first = await issueStarted("ACME-10", {
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
  });
  assert.equal(first.ok, true);
  assert.equal(first.updated.issueState, "In Progress");
  assert.equal(first.updated.issueDueDate, "2026-12-25");
  assert.equal(first.updated.projectStatus, "In Progress");
  assert.equal(first.updated.projectStartDate, "2026-12-23");
  assert.equal(first.updated.projectTargetDate, "2026-12-25");
  assert.equal(linear.getProject("proj-backlog").status.type, "started");

  // Paused project also activates to In Progress when work starts.
  const pausedRes = await issueStarted("ACME-11", {
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
  });
  assert.equal(pausedRes.ok, true);
  assert.equal(linear.getProject("proj-paused").status.type, "started");

  // Idempotent second call.
  const mutCount = linear.mutations.length;
  const second = await issueStarted("ACME-10", {
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
  });
  assert.equal(second.ok, true);
  assert.equal(second.skipped, true);
  assert.equal(linear.mutations.length, mutCount);
});

test("issueInReview picks only started states matching Review/Ревью/Проверка and never non-started states", async (t) => {
  const journalDir = makeJournalDir(t);
  const linear = createFakeLinear({
    teams: [
      {
        id: "t-ru",
        key: "RU",
        name: "Russian Team",
        states: [
          { id: "ru-todo", name: "Проверка", type: "unstarted", position: 1 }, // wrong type!
          { id: "ru-prog", name: "В работе", type: "started", position: 2 },
          { id: "ru-rev", name: "На проверке", type: "started", position: 3 }, // right type + name!
          { id: "ru-done", name: "Готово", type: "completed", position: 4 },
        ],
      },
      {
        id: "t-wrong",
        key: "WRONG",
        name: "Wrong Type Review Team",
        states: [
          { id: "w-rev-backlog", name: "Review", type: "backlog", position: 1 },
          { id: "w-rev-unstarted", name: "Ревью", type: "unstarted", position: 2 },
          { id: "w-prog", name: "In Progress", type: "started", position: 3 },
          { id: "w-rev-done", name: "Review Done", type: "completed", position: 4 },
        ],
      },
    ],
    issues: [
      { identifier: "RU-1", teamKey: "RU", stateName: "В работе" },
      { identifier: "RU-2", teamKey: "RU", stateName: "Готово" },
      { identifier: "WRONG-1", teamKey: "WRONG", stateName: "In Progress" },
    ],
  });

  // Picks started "На проверке", skipping unstarted "Проверка".
  const resRu = await issueInReview("RU-1", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir });
  assert.equal(resRu.ok, true);
  assert.equal(linear.getIssue("RU-1").state.id, "ru-rev");

  // Team with Review/Ревью only in backlog/unstarted/completed -> must NOT move issue!
  const resWrong = await issueInReview("WRONG-1", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir });
  assert.equal(resWrong.ok, true);
  assert.equal(resWrong.skipped, true);
  assert.equal(resWrong.reason, "no-review-state");
  assert.equal(linear.getIssue("WRONG-1").state.id, "w-prog");

  // Closed issue is not reopened.
  const resClosed = await issueInReview("RU-2", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir });
  assert.equal(resClosed.skipped, true);
  assert.equal(linear.getIssue("RU-2").state.id, "ru-done");

  // Direct unit check on pickIssueState.
  assert.equal(
    pickIssueState([{ id: "1", name: "Review", type: "unstarted" }, { id: "2", name: "In Progress", type: "started" }], "in_review"),
    null,
  );
  assert.equal(
    pickIssueState([{ id: "1", name: "Code Review", type: "started" }], "in_review")?.id,
    "1",
  );
});

test("issueMerged paginates >100 project issues before concluding allClosed (101st Todo prevents completion)", async (t) => {
  const journalDir = makeJournalDir(t);
  const issues = [];
  for (let i = 1; i <= 99; i += 1) {
    issues.push({ identifier: `ACME-${i}`, title: `Закрытая задача ${i}`, projectId: "p-big", stateName: "Done" });
  }
  issues.push({ identifier: "ACME-100", title: "Сотая задача вливается", projectId: "p-big", stateName: "In Review" });
  issues.push({ identifier: "ACME-101", title: "Сто первая открытая задача", projectId: "p-big", stateName: "Todo" });

  const linear = createFakeLinear({
    projects: [{ id: "p-big", name: "Большой проект", statusType: "started", startDate: "2026-12-01", targetDate: "2026-12-30" }],
    issues,
  });

  // Merging ACME-100 must inspect page 3 (finding ACME-101 still Todo) and NOT complete project!
  const res100 = await issueMerged("ACME-100", {
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
  });
  assert.equal(res100.ok, true);
  assert.equal(linear.getIssue("ACME-100").state.name, "Done");
  assert.equal(linear.getProject("p-big").status.type, "started", "project must stay started while 101st issue is open");
  assert.equal(linear.getProject("p-big").projectUpdates.length, 1);
  assertCleanRussianUpdate(linear.getProject("p-big").projectUpdates[0].body, "ACME-100 update");

  // Confirm pagination actually made 3 pages of LinearSyncProjectIssues (50 + 50 + 1).
  const projIssuePages = linear.queries.filter((q) => q.query.includes("query LinearSyncProjectIssues"));
  assert.equal(projIssuePages.length, 3);

  // Now merge the 101st issue -> all 101 issues closed -> project completes!
  const res101 = await issueMerged("ACME-101", {
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
  });
  assert.equal(res101.ok, true);
  assert.equal(res101.updated.projectCompleted, true);
  assert.equal(linear.getProject("p-big").status.type, "completed");
  assert.match(linear.getProject("p-big").projectUpdates[0].body, /^\*\*Проект завершён:/);
  assertCleanRussianUpdate(linear.getProject("p-big").projectUpdates[0].body, "p-big completion");
});

test("concurrent issueMerged from auto-merge and deploy posts exactly one update via O_EXCL journal, and retries after failure", async (t) => {
  const journalDir = makeJournalDir(t);
  const linear = createFakeLinear({
    projects: [{ id: "p-race", name: "Оплата картой", statusType: "started", startDate: "2026-12-20", targetDate: "2026-12-30" }],
    issues: [
      { identifier: "ACME-30", title: "Быстрый возврат платежа", projectId: "p-race", stateName: "In Review" },
      { identifier: "ACME-31", title: "Квитанция на почту", projectId: "p-race", stateName: "Todo" },
    ],
    delayMs: 30,
  });

  // Two concurrent callers racing (simulating auto-merge and deploy firing at the same time).
  const [r1, r2] = await Promise.all([
    issueMerged("ACME-30", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir, nowMs: NOW_MS }),
    issueMerged("ACME-30", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir, nowMs: NOW_MS }),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(linear.getProject("p-race").projectUpdates.length, 1, "concurrent merge paths must post at most one update");
  const keyFile = path.join(journalDir, journalKeyProjectIssueUpdate("p-race", "ACME-30"));
  assert.equal(fs.existsSync(keyFile), true);

  // If create fails (success: false), the O_EXCL file is deleted so a subsequent retry posts cleanly.
  const linearRetry = createFakeLinear({
    projects: [{ id: "p-retry", name: "Поиск заказов", statusType: "started", startDate: "2026-12-20", targetDate: "2026-12-30" }],
    issues: [
      { identifier: "ACME-32", title: "Фильтр по дате", projectId: "p-retry", stateName: "In Review" },
      { identifier: "ACME-33", title: "Экспорт списка", projectId: "p-retry", stateName: "Todo" },
    ],
    mutationFail: { projectUpdateCreate: "success-false" },
  });
  const journalDir2 = makeJournalDir(t);
  const failRes = await issueMerged("ACME-32", {
    apiKey: FAKE_KEY,
    fetchImpl: linearRetry.fetchImpl,
    journalDir: journalDir2,
    nowMs: NOW_MS,
    warn: () => {},
  });
  assert.equal(failRes.ok, false);
  const retryKeyFile = path.join(journalDir2, journalKeyProjectIssueUpdate("p-retry", "ACME-32"));
  assert.equal(fs.existsSync(retryKeyFile), false, "failed create must unlink O_EXCL journal file");

  // Retry succeeds once Linear recovers.
  linearRetry.mutFail.projectUpdateCreate = null;
  const okRes = await issueMerged("ACME-32", {
    apiKey: FAKE_KEY,
    fetchImpl: linearRetry.fetchImpl,
    journalDir: journalDir2,
    nowMs: NOW_MS,
  });
  assert.equal(okRes.ok, true);
  assert.equal(linearRetry.getProject("p-retry").projectUpdates.length, 1);
  assert.equal(fs.existsSync(retryKeyFile), true);
});

test("mutation success:false does not mutate in-memory state or falsely complete project", async (t) => {
  const journalDir = makeJournalDir(t);
  const linear = createFakeLinear({
    projects: [{ id: "p-sf", name: "Личный кабинет", statusType: "started", startDate: "2026-12-20", targetDate: "2026-12-30" }],
    issues: [{ identifier: "ACME-40", title: "Единственная задача", projectId: "p-sf", stateName: "In Review" }],
    mutationFail: { issueUpdate: "success-false" },
  });

  const mergedRes = await issueMerged("ACME-40", {
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
    warn: () => {},
  });
  assert.equal(mergedRes.ok, false);
  assert.match(mergedRes.warning, /success=false/);
  assert.equal(linear.getIssue("ACME-40").state.name, "In Review");
  assert.equal(linear.getProject("p-sf").status.type, "started", "must not complete project when issueUpdate returned success:false");
  assert.equal(linear.getProject("p-sf").projectUpdates.length, 0);

  // Also test reconcile when issueUpdate returns success:false on a merged PR -> must NOT complete project!
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-sf-rec-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const recRes = await reconcile({
    root,
    repo: "acme/app",
    teamKey: "ACME",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
    warn: () => {},
    ghJson: () => [
      { number: 99, title: "ACME-40: Единственная задача", head: { ref: "sasha/ACME-40-only" }, merged_at: "2026-12-23T11:00:00Z", updated_at: "2026-12-23T11:00:00Z" },
    ],
  });
  assert.equal(recRes.ok, false);
  assert.equal(recRes.counts.done, 0);
  assert.equal(recRes.counts.completed, 0);
  assert.equal(linear.getProject("p-sf").status.type, "started");
});

test("projectCompleted never transitions Canceled to Completed and skips open issues unless explicit owner CLI call", async (t) => {
  const journalDir = makeJournalDir(t);
  const linear = createFakeLinear({
    projects: [
      { id: "p-canceled", name: "Отменённый проект", statusType: "canceled" },
      { id: "p-open", name: "Проект с открытой задачей", statusType: "started", startDate: "2026-12-20" },
    ],
    issues: [
      { identifier: "ACME-45", title: "Закрытая задача", projectId: "p-canceled", stateName: "Done" },
      { identifier: "ACME-46", title: "Открытая задача", projectId: "p-open", stateName: "Todo" },
    ],
  });

  // Never completes Canceled project (neither programmatic nor manual).
  const cancelAuto = await projectCompleted("p-canceled", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir, nowMs: NOW_MS });
  assert.equal(cancelAuto.ok, true);
  assert.equal(cancelAuto.skipped, true);
  assert.equal(cancelAuto.reason, "project-canceled");
  assert.equal(linear.getProject("p-canceled").status.type, "canceled");
  assert.equal(linear.getProject("p-canceled").projectUpdates.length, 0);

  const cancelManual = await projectCompleted("p-canceled", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir, nowMs: NOW_MS, manual: true });
  assert.equal(cancelManual.skipped, true);
  assert.equal(cancelManual.reason, "project-canceled");
  assert.equal(linear.getProject("p-canceled").status.type, "canceled");

  // Programmatic projectCompleted skips when open Todo issues remain.
  const openAuto = await projectCompleted("p-open", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir, nowMs: NOW_MS });
  assert.equal(openAuto.ok, true);
  assert.equal(openAuto.skipped, true);
  assert.equal(openAuto.reason, "open-issues-remain");
  assert.equal(linear.getProject("p-open").status.type, "started");

  // Explicit owner CLI command can close a non-canceled project manually, and still refuses Canceled.
  const apiUrl = await linear.startHttpServer(t);
  const cliOpen = await new Promise((resolve) => {
    const child = spawn(process.execPath, [cliScript, "project-completed", "--project", "p-open", "--journal-dir", journalDir], {
      env: { ...process.env, LINEAR_API_KEY: FAKE_KEY, MONO_LINEAR_API_URL: apiUrl },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.once("exit", (code) => resolve({ code, out }));
  });
  assert.equal(cliOpen.code, 0);
  assert.equal(linear.getProject("p-open").status.type, "completed");

  const cliCanceled = await new Promise((resolve) => {
    const child = spawn(process.execPath, [cliScript, "project-completed", "--project", "p-canceled", "--journal-dir", journalDir], {
      env: { ...process.env, LINEAR_API_KEY: FAKE_KEY, MONO_LINEAR_API_URL: apiUrl },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.once("exit", (code) => resolve({ code, out }));
  });
  assert.equal(cliCanceled.code, 0);
  assert.equal(linear.getProject("p-canceled").status.type, "canceled");
});

test("issueMerged cross-machine dedup paginates projectUpdates beyond page 1 and supports Тематический проект", async (t) => {
  const journalDir = makeJournalDir(t);
  // Put the existing ACME-35 update on page 2 (index 55 of 56 updates).
  const oldUpdates = [];
  for (let i = 0; i < 55; i += 1) {
    oldUpdates.push({ id: `u-${i}`, body: `**Апдейт ${i}**\n\nДругое изменение.\n\n[ACME-${200 + i}](https://linear.app/acme/issue/ACME-${200 + i})`, createdAt: "2026-12-22T10:00:00.000Z" });
  }
  oldUpdates.push({ id: "u-55", body: "**Старая запись**\n\nУже опубликовано на другой машине.\n\n[ACME-35](https://linear.app/acme/issue/ACME-35)", createdAt: "2026-12-21T10:00:00.000Z" });

  const linear = createFakeLinear({
    projects: [{ id: "p-theme", name: "Скорость интерфейса", statusType: "started", projectUpdates: oldUpdates }],
    issues: [
      {
        identifier: "ACME-35",
        title: "Быстрее открывается меню",
        description: "Тематический проект: Скорость интерфейса",
        projectId: null,
        stateName: "In Review",
      },
      {
        identifier: "ACME-36",
        title: "Кэш аватаров",
        description: "Тематический проект: Скорость интерфейса",
        projectId: null,
        stateName: "In Review",
      },
    ],
  });

  // Empty local journal (simulating second machine): must paginate to page 2 and skip duplicate!
  const dupRes = await issueMerged("ACME-35", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir, nowMs: NOW_MS });
  assert.equal(dupRes.ok, true);
  assert.equal(linear.getProject("p-theme").projectUpdates.length, 56, "must find existing update on page 2");

  // New issue-only task posts to theme project without changing project status.
  const newRes = await issueMerged("ACME-36", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir, nowMs: NOW_MS });
  assert.equal(newRes.ok, true);
  assert.equal(linear.getProject("p-theme").projectUpdates.length, 57);
  assert.equal(linear.getProject("p-theme").status.type, "started");
});

test("issueCanceled paginates comments across pages, moves issue to Canceled, skips Done, and dedups", async (t) => {
  const journalDir = makeJournalDir(t);
  const page2Comments = [];
  for (let i = 0; i < 52; i += 1) {
    page2Comments.push({ id: `c-${i}`, body: `Комментарий ${i}`, createdAt: "2026-12-21T10:00:00.000Z" });
  }
  page2Comments.push({ id: "c-cancel", body: `Задача снята (22.12.2026): Дубль.\n${CANCEL_COMMENT_MARKER}`, createdAt: "2026-12-22T10:00:00.000Z" });

  const linear = createFakeLinear({
    issues: [
      { identifier: "ACME-41", stateName: "In Progress" },
      { identifier: "ACME-42", stateName: "Done" },
      { identifier: "ACME-43", stateName: "Canceled", comments: page2Comments },
    ],
  });

  const res = await issueCanceled("ACME-41", "Задача устарела — решили иначе", {
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
  });
  assert.equal(res.ok, true);
  assert.equal(linear.getIssue("ACME-41").state.type, "canceled");
  assert.equal(linear.getIssue("ACME-41").comments.length, 1);
  assert.match(linear.getIssue("ACME-41").comments[0].body, /23\.12\.2026/);
  assert.equal(/[—–]/.test(linear.getIssue("ACME-41").comments[0].body), false);

  // Page 2 cancel marker detected on second machine with empty local journal.
  const resPage2 = await issueCanceled("ACME-43", "Другая формулировка", {
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
  });
  assert.equal(resPage2.ok, true);
  assert.equal(linear.getIssue("ACME-43").comments.length, 53);

  // Done issue untouched.
  const doneRes = await issueCanceled("ACME-42", "Не трогать", {
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
  });
  assert.equal(doneRes.skipped, true);
  assert.equal(linear.getIssue("ACME-42").state.name, "Done");
});

test("releaseUpdate batch-reads issues in one query, shares project picker between publish and deploy, and skips --no-push", async (t) => {
  const journalDir = makeJournalDir(t);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-pack-rel-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, "root");
  const repo = path.join(scratch, "repo");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@t.local", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@t.local" };
  execFileSync("git", ["init", "-b", "main"], { cwd: repo, env: gitEnv });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/product.git"], { cwd: repo, env: gitEnv });
  atomicJson(path.join(repo, ".agents/mono-workflow.config.json"), { schemaVersion: 1, projectName: "Acme", linearTeam: "Acme Product" });
  fs.writeFileSync(path.join(repo, "CHANGELOG.md"), [
    "# Changelog",
    "",
    "## [2.1.0] - 2026-12-23",
    "",
    "- Ускорили поиск (ACME-80).",
    "- Исправили оплату (ACME-81).",
    "- Обновили профиль (ACME-82).",
    "",
  ].join("\n"));
  execFileSync("git", ["add", "."], { cwd: repo, env: gitEnv });
  execFileSync("git", ["commit", "-m", "Release v2.1.0"], { cwd: repo, env: gitEnv });
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8", env: gitEnv }).trim();

  assert.deepEqual(collectReleaseIssues(repo, sha, "v2.1.0", gitEnv), ["ACME-80", "ACME-81", "ACME-82"]);

  const linear = createFakeLinear({
    projects: [
      { id: "p-rel", name: "Выпуски Acme", statusType: "started", startDate: "2026-12-01", targetDate: "2026-12-31" },
      { id: "p-other", name: "Другой проект", statusType: "started", startDate: "2026-12-01", targetDate: "2026-12-31" },
    ],
    issues: [
      { identifier: "ACME-80", projectId: "p-rel", stateName: "Done" },
      { identifier: "ACME-81", projectId: "p-rel", stateName: "Done" },
      { identifier: "ACME-82", projectId: "p-other", stateName: "Done" },
    ],
  });

  // publish --no-push (pushed: false) must NOT post a release update!
  const noPushRes = await syncPackReleaseToLinear({
    root,
    repo,
    tag: "v2.1.0",
    commit: sha,
    pushed: false,
    env: { ...gitEnv, LINEAR_API_KEY: FAKE_KEY },
    releaseUpdateFn: (opts) => releaseUpdate({ ...opts, fetchImpl: linear.fetchImpl, journalDir, nowMs: NOW_MS }),
  });
  assert.equal(noPushRes.skipped, true);
  assert.equal(noPushRes.reason, "not-pushed");
  assert.equal(linear.getProject("p-rel").projectUpdates.length, 0);

  // Real publish posts one release update using ONE batched query (zero per-issue LinearSyncIssue calls).
  const pubRes = await syncPackReleaseToLinear({
    root,
    repo,
    tag: "v2.1.0",
    commit: sha,
    pushed: true,
    env: { ...gitEnv, LINEAR_API_KEY: FAKE_KEY },
    releaseUpdateFn: (opts) => releaseUpdate({ ...opts, fetchImpl: linear.fetchImpl, journalDir, nowMs: NOW_MS }),
  });
  assert.equal(pubRes.ok, true);
  assert.equal(pubRes.projectId, "p-rel");
  assert.equal(linear.queries.filter((q) => q.query.includes("query LinearSyncReleaseIssues")).length, 1);
  assert.equal(linear.queries.filter((q) => q.query.includes("query LinearSyncIssue(")).length, 0, "release must batch-read issues, not query one-by-one");
  assert.equal(linear.getProject("p-rel").projectUpdates.length, 1);

  // Deploy closeout calling releaseUpdate for the same version resolves the same project and dedups via O_EXCL journal.
  const deployRes = await releaseUpdate({
    version: "2.1.0",
    issues: ["ACME-80", "ACME-81", "ACME-82"],
    root,
    configPath: path.join(repo, ".agents/mono-workflow.config.json"),
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
  });
  assert.equal(deployRes.skipped, true);
  assert.equal(linear.getProject("p-rel").projectUpdates.length, 1);

  // Shared resolver picks the same project directly.
  const resolvedId = await resolveReleaseTargetProject(
    { request: async (q, v) => linear.handleGraphql(q, v).body.data },
    { configPath: path.join(repo, ".agents/mono-workflow.config.json") },
    [{ project: { id: "p-rel" } }, { project: { id: "p-rel" } }, { project: { id: "p-other" } }],
  );
  assert.equal(resolvedId, "p-rel");
});

test("reconcile obeys 10,000 complexity limit, skips Backlog/Paused/Canceled/empty projects, honors lock, and fixes all 5 drift categories", async (t) => {
  const journalDir = makeJournalDir(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-reconcile-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Sanity-check that our fake Linear really rejects an oversized nested query (> 10,000 complexity).
  const dummyLinear = createFakeLinear();
  const oversized = dummyLinear.handleGraphql(`
    query TooBig {
      projects(first: 100) {
        nodes { id issues(first: 100) { nodes { id title state { id } } } }
      }
    }
  `, {});
  assert.ok(oversized.body.errors?.length > 0, "fake Linear must reject >50 page size / >10,000 complexity");

  const linear = createFakeLinear({
    projects: [
      { id: "p-done", name: "Экспорт отчётов", statusType: "started", startDate: "2026-12-10", targetDate: "2026-12-24" },
      { id: "p-backlog-closed", name: "Бэклог с закрытой задачей", statusType: "backlog" },
      { id: "p-paused-closed", name: "Пауза с закрытой задачей", statusType: "paused" },
      { id: "p-canceled-closed", name: "Отменённый с закрытой задачей", statusType: "canceled" },
      { id: "p-empty", name: "Пустой проект", statusType: "started", startDate: "2026-12-10", targetDate: null },
      { id: "p-nodate", name: "Платежи по счёту", statusType: "started", startDate: "2026-12-15", targetDate: null },
      {
        id: "p-quiet",
        name: "Умный поиск",
        statusType: "started",
        startDate: "2026-12-10",
        targetDate: "2026-12-30",
        projectUpdates: [{ id: "u-old", body: "**Старт проекта**\n\nНачали работы.", createdAt: "2026-12-20T10:00:00.000Z" }],
      },
    ],
    issues: [
      // 1. Merged PR not Done -> Done -> closes p-done
      { identifier: "ACME-50", title: "Выгрузка в CSV", projectId: "p-done", stateName: "In Review", updatedAt: "2026-12-23T10:00:00.000Z" },
      // 2. Stale In Progress >24h -> 1 comment, keep status
      { identifier: "ACME-51", title: "Синхронизация календаря", projectId: "p-quiet", stateName: "In Progress", startedAt: "2026-12-21T08:00:00.000Z", updatedAt: "2026-12-21T08:00:00.000Z" },
      // 3. Closed issues inside Backlog / Paused / Canceled projects -> must NOT complete those projects!
      { identifier: "ACME-52", title: "Задача в бэклоге", projectId: "p-backlog-closed", stateName: "Done" },
      { identifier: "ACME-53", title: "Задача на паузе", projectId: "p-paused-closed", stateName: "Done" },
      { identifier: "ACME-54", title: "Задача в отменённом", projectId: "p-canceled-closed", stateName: "Done" },
      // 4. Project without targetDate gets date from due dates
      { identifier: "ACME-55", title: "Форма реквизитов", projectId: "p-nodate", stateName: "Todo", dueDate: "2026-12-29" },
      // 5. Moved issue on p-quiet with no update >24h
      { identifier: "ACME-56", title: "Подсказки запросов", projectId: "p-quiet", stateName: "Done", completedAt: "2026-12-22T09:00:00.000Z", updatedAt: "2026-12-22T09:00:00.000Z" },
    ],
  });

  // Live lock skips reconcile immediately.
  atomicJson(reconcileLockFile(root), {
    pid: process.pid,
    procStart: processStart(process.pid),
    procStartEpoch: processStartEpoch(process.pid),
    startedAt: NOW_ISO,
  });
  assert.equal(isReconcileLockHeld(root, { nowMs: NOW_MS }), true);
  const lockedRes = await reconcile({
    root,
    repo: "acme/app",
    teamKey: "ACME",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
    ghJson: () => [],
  });
  assert.equal(lockedRes.skipped, true);
  assert.equal(lockedRes.reason, "lock-held");
  fs.unlinkSync(reconcileLockFile(root));

  const res = await reconcile({
    root,
    repo: "acme/app",
    teamKey: "ACME",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
    ghJson: () => [
      { number: 42, title: "ACME-50: Выгрузка в CSV", head: { ref: "sasha/ACME-50-csv" }, merged_at: "2026-12-23T11:00:00Z", updated_at: "2026-12-23T11:00:00Z" },
    ],
  });

  assert.equal(res.ok, true);
  assert.equal(res.counts.done, 1);
  assert.equal(res.counts.stale, 1);
  assert.equal(res.counts.completed, 1);
  assert.equal(res.counts.dates, 1);
  assert.equal(res.counts.updates, 1);

  // Every query obeyed the 10,000 complexity limit.
  assert.ok(linear.queries.every((q) => q.complexity <= MAX_LINEAR_COMPLEXITY));
  // Lock was cleaned up.
  assert.equal(fs.existsSync(reconcileLockFile(root)), false);

  // Backlog, Paused, Canceled projects were NOT completed!
  assert.equal(linear.getProject("p-done").status.type, "completed");
  assert.equal(linear.getProject("p-backlog-closed").status.type, "backlog");
  assert.equal(linear.getProject("p-paused-closed").status.type, "paused");
  assert.equal(linear.getProject("p-canceled-closed").status.type, "canceled");

  // Empty project did NOT get a targetDate!
  assert.equal(linear.getProject("p-empty").targetDate, null);
  assert.equal(linear.getProject("p-nodate").targetDate, "2026-12-29");
  assert.equal(computeProjectTargetDate({ startDate: "2026-12-10" }, { issues: [] }), null);

  // Stale issue kept status and got 1 comment.
  assert.equal(linear.getIssue("ACME-51").state.name, "In Progress");
  assert.equal(linear.getIssue("ACME-51").comments.length, 1);
  assert.match(linear.getIssue("ACME-51").comments[0].body, new RegExp(STALE_COMMENT_MARKER));

  // Idempotent on immediate second run (even with a fresh empty local journal -> cross-machine check!).
  const journalDir2 = makeJournalDir(t);
  const second = await reconcile({
    root,
    repo: "acme/app",
    teamKey: "ACME",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir: journalDir2,
    nowMs: NOW_MS + 60_000,
    ghJson: () => [
      { number: 42, title: "ACME-50: Выгрузка в CSV", head: { ref: "sasha/ACME-50-csv" }, merged_at: "2026-12-23T11:00:00Z", updated_at: "2026-12-23T11:00:00Z" },
    ],
  });
  assert.equal(second.ok, true);
  assert.deepEqual(second.counts, { done: 0, stale: 0, updates: 0, dates: 0, completed: 0 });
});

test("failed reconcile does not advance lastRunAt and enforces 1-hour retry backoff plus awake-time sleep exclusion", async (t) => {
  const journalDir = makeJournalDir(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-rec-backoff-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const broken = createFakeLinear({ failMode: "http-500" });
  const failRes = await reconcile({
    root,
    teamKey: "ACME",
    apiKey: FAKE_KEY,
    fetchImpl: broken.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
    warn: () => {},
  });
  assert.equal(failRes.ok, false);

  const stateAfterFail = readReconcileState(root);
  assert.equal(stateAfterFail.lastRunAt, null, "failed reconcile must NOT write lastRunAt");
  assert.equal(stateAfterFail.lastFailedAt, NOW_ISO);

  // Retry suppressed for < 1 hour (no spam!).
  assert.equal(isReconcileDue(stateAfterFail, NOW_MS + 5 * 60_000, 86_400, () => []), false);
  assert.equal(isReconcileDue(stateAfterFail, NOW_MS + 59 * 60_000, 86_400, () => []), false);
  // Retry allowed after >= 1 hour.
  assert.equal(isReconcileDue(stateAfterFail, NOW_MS + 60 * 60_000, 86_400, () => []), true);

  // Awake-time cadence excludes Mac sleep.
  const okState = { lastRunAt: "2026-12-22T12:00:00.000Z", lastFailedAt: null };
  const sleepEvents = [
    { type: "Sleep", at: Date.parse("2026-12-22T22:00:00.000Z") },
    { type: "Wake", at: Date.parse("2026-12-23T08:00:00.000Z") },
  ];
  assert.equal(isReconcileDue(okState, Date.parse("2026-12-23T12:00:00.000Z"), 86_400, () => sleepEvents), false);
  assert.equal(isReconcileDue(okState, Date.parse("2026-12-23T22:00:00.000Z"), 86_400, () => sleepEvents), true);
});

test("hung Linear never blocks callers (detached background) and synchronous calls honor timeout and never leak LINEAR_API_KEY", async (t) => {
  const journalDir = makeJournalDir(t);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-hung-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, "root");
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });

  const hung = createFakeLinear({ failMode: "hang" });
  const hungUrl = await hung.startHttpServer(t);
  const env = {
    ...process.env,
    LINEAR_API_KEY: FAKE_KEY,
    MONO_LINEAR_API_URL: hungUrl,
    MONO_LINEAR_SYNC_DIR: journalDir,
    MONO_LINEAR_SYNC_TIMEOUT_MS: "400",
    MONO_LINEAR_SYNC_BUDGET_MS: "800",
  };

  // Detached background triggers return immediately without waiting for hung Linear!
  const startedAt = Date.now();
  const s1 = triggerIssueStarted({ issueKey: "ACME-91", root, env });
  const s2 = triggerIssueInReview({ issueKey: "ACME-91", root, env });
  const s3 = triggerIssueMerged({ issueKey: "ACME-91", root, env });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(s1.spawned, true);
  assert.equal(s2.spawned, true);
  assert.equal(s3.spawned, true);
  assert.ok(elapsedMs < 2000, `background triggers must return immediately, took ${elapsedMs}ms`);
  t.after(() => {
    for (const pid of [s1.pid, s2.pid, s3.pid]) {
      if (pid) try { process.kill(pid, "SIGTERM"); } catch {}
    }
  });

  // autoMergePr completes immediately even against hung Linear (no network wait in main process)!
  const mergeStart = Date.now();
  const prevUrl = process.env.MONO_LINEAR_API_URL;
  const prevKey = process.env.LINEAR_API_KEY;
  const prevDir = process.env.MONO_LINEAR_SYNC_DIR;
  const prevTimeout = process.env.MONO_LINEAR_SYNC_TIMEOUT_MS;
  process.env.MONO_LINEAR_API_URL = hungUrl;
  process.env.LINEAR_API_KEY = FAKE_KEY;
  process.env.MONO_LINEAR_SYNC_DIR = journalDir;
  process.env.MONO_LINEAR_SYNC_TIMEOUT_MS = "400";
  t.after(() => {
    if (prevUrl === undefined) delete process.env.MONO_LINEAR_API_URL; else process.env.MONO_LINEAR_API_URL = prevUrl;
    if (prevKey === undefined) delete process.env.LINEAR_API_KEY; else process.env.LINEAR_API_KEY = prevKey;
    if (prevDir === undefined) delete process.env.MONO_LINEAR_SYNC_DIR; else process.env.MONO_LINEAR_SYNC_DIR = prevDir;
    if (prevTimeout === undefined) delete process.env.MONO_LINEAR_SYNC_TIMEOUT_MS; else process.env.MONO_LINEAR_SYNC_TIMEOUT_MS = prevTimeout;
  });

  const head = "a".repeat(40);
  const mergeRes = await autoMergePr(
    {
      repo: "acme/app",
      pr: 7,
      head,
      issue: "ACME-91",
      root,
      judgment: { head },
    },
    {
      readShipSnapshot: async () => ({
        state: "OPEN",
        isDraft: false,
        viewer: "owner",
        head,
        headRefName: "sasha/ACME-91-hung",
        title: "ACME-91: Hung test",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviews: [{ id: 1, state: "APPROVED", commit_id: head, submitted_at: NOW_ISO, user: { login: "owner" } }],
        threads: [],
        botComments: [],
        checks: [{ __typename: "CheckRun", name: "validate", status: "COMPLETED", conclusion: "SUCCESS", head }],
      }),
      gh: () => "",
      ghJson: () => ({ merge_commit_sha: "b".repeat(40) }),
    },
  );
  const mergeElapsed = Date.now() - mergeStart;
  assert.equal(mergeRes.merged, true);
  assert.ok(mergeElapsed < 2000, `autoMergePr must not wait on hung Linear, took ${mergeElapsed}ms`);

  // Synchronous call times out cleanly within timeoutMs and never leaks LINEAR_API_KEY.
  const warnings = [];
  const syncStart = Date.now();
  const syncRes = await issueStarted("ACME-91", {
    apiKey: FAKE_KEY,
    fetchImpl: hung.fetchImpl,
    timeoutMs: 150,
    budgetMs: 300,
    warn: (m) => warnings.push(m),
  });
  assert.equal(syncRes.ok, false);
  assert.ok(Date.now() - syncStart < 2000);
  assert.ok(!warnings.join("\n").includes(FAKE_KEY));

  // Secret redaction on leaking network error.
  const secretKey = "lin_api_SUPER_SECRET_TOKEN_987654";
  const leakWarnings = [];
  const leakLinear = createFakeLinear({ failMode: "network-leak" });
  const leakRes = await issueStarted("ACME-91", {
    apiKey: secretKey,
    fetchImpl: leakLinear.fetchImpl,
    warn: (m) => leakWarnings.push(m),
  });
  assert.equal(leakRes.ok, false);
  assert.ok(!leakWarnings.join("\n").includes(secretKey));
  assert.ok(!String(leakRes.warning).includes(secretKey));
});

test("wired integration: autoMergePr extracts issue key from PR branch/title when --issue is omitted", async () => {
  const head = "c".repeat(40);
  const calls = [];
  const res = await autoMergePr(
    {
      repo: "acme/app",
      pr: 12,
      head,
      issue: null,
      judgment: { head },
    },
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
      ghJson: () => ({
        merge_commit_sha: "d".repeat(40),
        head: { ref: "sasha/ACME-77-from-pr-branch" },
        title: "ACME-77: From PR title",
      }),
      issueMerged: async (opts) => { calls.push(opts); },
    },
  );
  assert.equal(res.merged, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].issueKey, "ACME-77");
});

test("wired integration: retire --mode cancel cancels current attempt only and ignores old superseded attempts", async (t) => {
  const journalDir = makeJournalDir(t);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-retire-cancel-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, "root");
  const wt = path.join(scratch, "wt");
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  fs.mkdirSync(wt, { recursive: true });

  const linear = createFakeLinear({
    issues: [
      { identifier: "ACME-71", stateName: "In Progress" },
      { identifier: "ACME-72", stateName: "In Progress" },
    ],
  });
  const apiUrl = await linear.startHttpServer(t);

  // Case A: OLD attempt (retiring a1 while attempts.json already has a2) -> must NOT cancel ACME-71!
  atomicJson(path.join(root, "attempts.json"), { "ACME-71": 2, "ACME-72": 2 });
  atomicJson(path.join(root, "workers.json"), {
    "ACME-71": {
      issue: "ACME-71",
      attempt: 1,
      stage: "mono-deliver",
      worktree: wt,
      pid: 999999,
      procStart: "Mon Jan  1 00:00:00 2020",
      procStartEpoch: 1577836800,
    },
    "ACME-72": {
      issue: "ACME-72",
      attempt: 2,
      stage: "mono-deliver",
      worktree: wt,
      pid: 999998,
      procStart: "Mon Jan  1 00:00:00 2020",
      procStartEpoch: 1577836800,
    },
  });

  const envClean = {
    ...verificationEnvironment(process.env),
    LINEAR_API_KEY: FAKE_KEY,
    MONO_LINEAR_API_URL: apiUrl,
    MONO_LINEAR_SYNC_DIR: journalDir,
  };

  const runRetire = (issueKey, attemptNum, reason) => new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        path.join(checkout, "scripts/orchestrator/retire.mjs"),
        "--root", root,
        "--issue", issueKey,
        "--attempt", String(attemptNum),
        "--mode", "cancel",
        "--reason", reason,
      ],
      { env: envClean, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
  });

  const oldRun = await runRetire("ACME-71", 1, "Снимаем старую попытку");
  assert.equal(oldRun.code, 0, oldRun.stdout + oldRun.stderr);
  // Give a brief moment in case anything mistakenly spawned.
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(linear.getIssue("ACME-71").state.name, "In Progress", "retiring old attempt must NOT touch Linear");
  assert.equal(linear.getIssue("ACME-71").comments.length, 0);

  // Case B: CURRENT unfinished attempt (a2 === attempts.json["ACME-72"]) -> spawns detached cancel and updates Linear!
  const curRun = await runRetire("ACME-72", 2, "Передумали делать фичу");
  assert.equal(curRun.code, 0, curRun.stdout + curRun.stderr);

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && (linear.getIssue("ACME-72").state.type !== "canceled" || linear.getIssue("ACME-72").comments.length === 0)) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(linear.getIssue("ACME-72").state.type, "canceled");
  assert.match(linear.getIssue("ACME-72").comments[0].body, /Передумали делать фичу/);

  // Verify already-retired attempt (receipt already finalized) does NOT cancel Linear either.
  const reRun = await runRetire("ACME-71", 1, "Повторный вызов на старой попытке");
  assert.equal(reRun.code, 0, reRun.stdout + reRun.stderr);
  assert.equal(linear.getIssue("ACME-71").state.name, "In Progress");
});

test("wired integration: watch-workers runs daily reconcile in a separate background process without blocking", async (t) => {
  const journalDir = makeJournalDir(t);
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
      env: { ...process.env, LINEAR_API_KEY: FAKE_KEY, MONO_LINEAR_API_URL: apiUrl, MONO_LINEAR_SYNC_DIR: journalDir },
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

test("projectUpdate and setDates update dates and post clean updates idempotently", async (t) => {
  const journalDir = makeJournalDir(t);
  const linear = createFakeLinear({
    projects: [{ id: "p-dates", name: "Даты и апдейты", statusType: "started", startDate: null, targetDate: null }],
    issues: [{ identifier: "ACME-65", title: "Поправить фильтр", projectId: "p-dates", stateName: "In Progress", estimate: 5 }],
  });

  const dRes = await setDates("ACME-65", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir, nowMs: NOW_MS });
  assert.equal(dRes.ok, true);
  assert.equal(linear.getIssue("ACME-65").dueDate, "2026-12-26");
  assert.equal(linear.getProject("p-dates").startDate, "2026-12-23");
  assert.equal(linear.getProject("p-dates").targetDate, "2026-12-26");

  const uRes = await projectUpdate({
    projectId: "p-dates",
    summary: "Фильтр работает без задержек",
    next: "Выгрузка отчёта",
    issueKey: "ACME-65",
    issueUrl: "https://linear.app/acme/issue/ACME-65",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
  });
  assert.equal(uRes.ok, true);
  assertCleanRussianUpdate(uRes.body, "direct projectUpdate");

  const uRes2 = await projectUpdate({
    projectId: "p-dates",
    summary: "Фильтр работает без задержек",
    issueKey: "ACME-65",
    issueUrl: "https://linear.app/acme/issue/ACME-65",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
  });
  assert.equal(uRes2.skipped, true);
  assert.equal(linear.getProject("p-dates").projectUpdates.length, 1);
});

test("round 2: two separate machine journals re-read Linear marker before write so second write is skipped, and reconcile applies 0-120s jitter", async (t) => {
  const journalA = makeJournalDir(t, "mono-machine-a-");
  const journalB = makeJournalDir(t, "mono-machine-b-");
  const linear = createFakeLinear({
    projects: [{ id: "p-cross", name: "Синхронизация машин", statusType: "started", startDate: "2026-12-20", targetDate: "2026-12-30" }],
    issues: [
      { identifier: "ACME-201", title: "Быстрый экспорт", projectId: "p-cross", stateName: "In Review" },
      { identifier: "ACME-202", title: "История действий", projectId: "p-cross", stateName: "Todo" },
    ],
  });

  // Machine A writes update using journalA.
  const resA = await issueMerged("ACME-201", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir: journalA, nowMs: NOW_MS });
  assert.equal(resA.ok, true);
  assert.equal(linear.getProject("p-cross").projectUpdates.length, 1);

  // Machine B runs with a completely separate empty journalB -> re-reads Linear right before write and skips!
  const resB = await issueMerged("ACME-201", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir: journalB, nowMs: NOW_MS });
  assert.equal(resB.ok, true);
  assert.equal(linear.getProject("p-cross").projectUpdates.length, 1, "second machine must see first write and skip");

  // Same for releaseUpdate across two separate journals.
  const relA = await releaseUpdate({ version: "3.1.0", issues: ["ACME-201"], projectId: "p-cross", apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir: journalA, nowMs: NOW_MS });
  assert.equal(relA.ok, true);
  const relB = await releaseUpdate({ version: "3.1.0", issues: ["ACME-201"], projectId: "p-cross", apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir: journalB, nowMs: NOW_MS });
  assert.equal(relB.skipped, true);
  assert.equal(linear.getProject("p-cross").projectUpdates.filter((u) => u.body.includes("Вышла версия 3.1.0")).length, 1);

  // Reconcile random jitter 0-120s is applied before pass when enabled.
  const slept = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-jitter-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const jitRes = await reconcile({
    root,
    teamKey: "ACME",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir: journalA,
    nowMs: NOW_MS,
    jitterMs: 120_000,
    random: () => 0.5,
    sleep: async (ms) => { slept.push(ms); },
    ghJson: () => [],
  });
  assert.equal(jitRes.ok, true);
  assert.deepEqual(slept, [60_000]);
});

test("round 2: stale journal key (>10m, dead PID, absent in Linear) is reclaimed and published while live/fresh/posted keys hold", async (t) => {
  const journalDir = makeJournalDir(t);
  const linear = createFakeLinear({
    projects: [{ id: "p-stale", name: "Восстановление ключа", statusType: "started", startDate: "2026-12-20", targetDate: "2026-12-30" }],
    issues: [
      { identifier: "ACME-210", title: "Первая фича", projectId: "p-stale", stateName: "Done" },
      { identifier: "ACME-211", title: "Вторая фича", projectId: "p-stale", stateName: "Done" },
      { identifier: "ACME-212", title: "Третья фича", projectId: "p-stale", stateName: "Todo" },
    ],
  });

  // 1. Fresh key (2 min old, dead PID) -> NOT stale yet -> skipped.
  const key210 = journalKeyProjectIssueUpdate("p-stale", "ACME-210");
  atomicJson(path.join(journalDir, key210), {
    key: key210,
    pid: 999999,
    procStartEpoch: 1577836800,
    claimedAt: new Date(NOW_MS - 2 * 60_000).toISOString(),
  });
  const freshSkip = await projectUpdate({
    projectId: "p-stale",
    summary: "Первая фича готова",
    issueKey: "ACME-210",
    issueUrl: "https://linear.app/acme/issue/ACME-210",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
  });
  assert.equal(freshSkip.skipped, true);
  assert.equal(linear.getProject("p-stale").projectUpdates.length, 0);

  // 2. Old key (15 min old > 10m), LIVE PID -> NOT stale -> skipped.
  atomicJson(path.join(journalDir, key210), {
    key: key210,
    pid: process.pid,
    procStart: processStart(process.pid),
    procStartEpoch: processStartEpoch(process.pid),
    claimedAt: new Date(NOW_MS - STALE_JOURNAL_KEY_MS - 5 * 60_000).toISOString(),
  });
  const liveSkip = await projectUpdate({
    projectId: "p-stale",
    summary: "Первая фича готова",
    issueKey: "ACME-210",
    issueUrl: "https://linear.app/acme/issue/ACME-210",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
  });
  assert.equal(liveSkip.skipped, true);
  assert.equal(linear.getProject("p-stale").projectUpdates.length, 0);

  // 3. Stale key (15 min old > 10m, DEAD PID, absent in Linear) -> deleted, re-claimed, and published!
  atomicJson(path.join(journalDir, key210), {
    key: key210,
    pid: 999999,
    procStartEpoch: 1577836800,
    claimedAt: new Date(NOW_MS - STALE_JOURNAL_KEY_MS - 5 * 60_000).toISOString(),
  });
  const reclaimed = await projectUpdate({
    projectId: "p-stale",
    summary: "Первая фича готова",
    issueKey: "ACME-210",
    issueUrl: "https://linear.app/acme/issue/ACME-210",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
  });
  assert.equal(reclaimed.ok, true);
  assert.equal(reclaimed.skipped, undefined);
  assert.equal(linear.getProject("p-stale").projectUpdates.length, 1);

  // 4. Old key (15 min old, DEAD PID), marker IS present in Linear -> stays skipped, no duplicate!
  atomicJson(path.join(journalDir, key210), {
    key: key210,
    pid: 999999,
    procStartEpoch: 1577836800,
    claimedAt: new Date(NOW_MS - STALE_JOURNAL_KEY_MS - 5 * 60_000).toISOString(),
  });
  const presentSkip = await projectUpdate({
    projectId: "p-stale",
    summary: "Первая фича готова",
    issueKey: "ACME-210",
    issueUrl: "https://linear.app/acme/issue/ACME-210",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
  });
  assert.equal(presentSkip.skipped, true);
  assert.equal(linear.getProject("p-stale").projectUpdates.length, 1);
});

test("round 2: Done issue never reverts to In Review or In Progress even when closed between read and write", async (t) => {
  const journalDir = makeJournalDir(t);
  const linear = createFakeLinear({
    issues: [
      { identifier: "ACME-220", stateName: "In Progress" },
      { identifier: "ACME-221", stateName: "Backlog" },
      { identifier: "ACME-222", stateName: "Canceled" },
    ],
  });

  // Simulate race: ACME-220 merges to Done right after LinearSyncIssue read, before LinearSyncIssueState re-read!
  linear.setOnQuery(({ query }) => {
    if (query.includes("query LinearSyncIssueState")) {
      linear.setIssueState("ACME-220", "Done");
    }
  });
  const revRes = await issueInReview("ACME-220", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir });
  assert.equal(revRes.ok, true);
  assert.equal(revRes.skipped, true);
  assert.equal(revRes.reason, "already-closed");
  assert.equal(linear.getIssue("ACME-220").state.name, "Done");
  assert.equal(linear.mutations.filter((m) => m.op === "issueUpdate").length, 0);

  // Same race for issueStarted: ACME-221 closes to Done before LinearSyncIssueState -> must NOT revert to In Progress!
  linear.setOnQuery(({ query }) => {
    if (query.includes("query LinearSyncIssueState")) {
      linear.setIssueState("ACME-221", "Done");
    }
  });
  const startRes = await issueStarted("ACME-221", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir, nowMs: NOW_MS });
  assert.equal(startRes.ok, true);
  assert.equal(startRes.skipped, true);
  assert.equal(startRes.reason, "already-closed");
  assert.equal(linear.getIssue("ACME-221").state.name, "Done");
  assert.equal(linear.mutations.filter((m) => m.op === "issueUpdate").length, 0);

  // Already-Canceled issue is also never moved by issueStarted or issueInReview.
  linear.setOnQuery(null);
  const canceledStart = await issueStarted("ACME-222", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir, nowMs: NOW_MS });
  assert.equal(canceledStart.skipped, true);
  assert.equal(linear.getIssue("ACME-222").state.type, "canceled");
});

test("round 2: issueMerged never completes Paused or Backlog project (shared canAutoCompleteProject rule)", async (t) => {
  const journalDir = makeJournalDir(t);
  const linear = createFakeLinear({
    projects: [
      { id: "p-paused-merge", name: "Замороженный проект", statusType: "paused" },
      { id: "p-backlog-merge", name: "Проект в бэклоге", statusType: "backlog" },
    ],
    issues: [
      { identifier: "ACME-230", title: "Единственная задача на паузе", projectId: "p-paused-merge", stateName: "In Review" },
      { identifier: "ACME-231", title: "Единственная задача в бэклоге", projectId: "p-backlog-merge", stateName: "In Review" },
    ],
  });

  assert.equal(canAutoCompleteProject({ status: { type: "paused" } }, [{ state: { type: "completed" } }]), false);
  assert.equal(canAutoCompleteProject({ status: { type: "backlog" } }, [{ state: { type: "completed" } }]), false);
  assert.equal(canAutoCompleteProject({ status: { type: "canceled" } }, [{ state: { type: "completed" } }]), false);
  assert.equal(canAutoCompleteProject({ status: { type: "started" } }, [{ state: { type: "completed" } }]), true);

  const resPaused = await issueMerged("ACME-230", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir, nowMs: NOW_MS });
  assert.equal(resPaused.ok, true);
  assert.equal(linear.getIssue("ACME-230").state.name, "Done");
  assert.equal(linear.getProject("p-paused-merge").status.type, "paused", "merge must NOT complete Paused project");
  assert.equal(linear.getProject("p-paused-merge").projectUpdates.length, 1);
  assert.doesNotMatch(linear.getProject("p-paused-merge").projectUpdates[0].body, /^\*\*Проект завершён:/);

  const resBacklog = await issueMerged("ACME-231", { apiKey: FAKE_KEY, fetchImpl: linear.fetchImpl, journalDir, nowMs: NOW_MS });
  assert.equal(resBacklog.ok, true);
  assert.equal(linear.getProject("p-backlog-merge").status.type, "backlog", "merge must NOT complete Backlog project");
});

test("round 2: projectCompleted publishes final update FIRST; if publication fails, status stays unchanged and next reconcile completes it", async (t) => {
  const journalDir = makeJournalDir(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-fail-final-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const linear = createFakeLinear({
    projects: [{ id: "p-final-fail", name: "Финальный апдейт", statusType: "started", startDate: "2026-12-10", targetDate: "2026-12-30" }],
    issues: [{ identifier: "ACME-240", title: "Последняя задача", projectId: "p-final-fail", stateName: "In Review" }],
    mutationFail: { projectUpdateCreate: "success-false" },
  });

  // Merge marks issue Done, tries final update FIRST -> fails -> project MUST stay started (NOT Completed)!
  const failRes = await issueMerged("ACME-240", {
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS,
    warn: () => {},
  });
  assert.equal(failRes.ok, false);
  assert.equal(linear.getIssue("ACME-240").state.name, "Done");
  assert.equal(linear.getProject("p-final-fail").status.type, "started", "project must stay started when final update fails");
  assert.equal(linear.getProject("p-final-fail").projectUpdates.length, 0);
  assert.equal(fs.existsSync(path.join(journalDir, journalKeyProjectCompleted("p-final-fail"))), false);

  // Next reconcile after Linear recovers posts final update FIRST, then transitions project to Completed!
  linear.mutFail.projectUpdateCreate = null;
  const mutsBefore = linear.mutations.length;
  const recRes = await reconcile({
    root,
    teamKey: "ACME",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: NOW_MS + 60_000,
    ghJson: () => [],
  });
  assert.equal(recRes.ok, true);
  assert.equal(recRes.counts.completed, 1);
  assert.equal(linear.getProject("p-final-fail").status.type, "completed");
  assert.equal(linear.getProject("p-final-fail").projectUpdates.length, 1);
  // Verify exact mutation order: projectUpdateCreate happened BEFORE projectUpdate!
  const newMuts = linear.mutations.slice(mutsBefore).filter((m) => !m.failed);
  const idxCreate = newMuts.findIndex((m) => m.op === "projectUpdateCreate");
  const idxStatus = newMuts.findIndex((m) => m.op === "projectUpdate");
  assert.ok(idxCreate >= 0 && idxStatus > idxCreate, `expected projectUpdateCreate before projectUpdate, got ${JSON.stringify(newMuts)}`);
});

test("round 2: repeating retire --mode cancel on current attempt retries failed Linear cancel and is idempotent afterwards", async (t) => {
  const journalDir = makeJournalDir(t);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-retire-repeat-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const root = path.join(scratch, "root");
  const wt = path.join(scratch, "wt");
  fs.mkdirSync(path.join(root, "logs"), { recursive: true });
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  fs.mkdirSync(wt, { recursive: true });

  const linear = createFakeLinear({
    issues: [{ identifier: "ACME-250", stateName: "In Progress" }],
    failMode: "http-500",
  });
  const apiUrl = await linear.startHttpServer(t);

  atomicJson(path.join(root, "attempts.json"), { "ACME-250": 2 });
  atomicJson(path.join(root, "workers.json"), {
    "ACME-250": {
      issue: "ACME-250",
      attempt: 2,
      stage: "mono-deliver",
      worktree: wt,
      pid: 999995,
      procStart: "Mon Jan  1 00:00:00 2020",
      procStartEpoch: 1577836800,
    },
  });

  const envClean = {
    ...verificationEnvironment(process.env),
    LINEAR_API_KEY: FAKE_KEY,
    MONO_LINEAR_API_URL: apiUrl,
    MONO_LINEAR_SYNC_DIR: journalDir,
  };

  const runRetire = () => new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        path.join(checkout, "scripts/orchestrator/retire.mjs"),
        "--root", root,
        "--issue", "ACME-250",
        "--attempt", "2",
        "--mode", "cancel",
        "--reason", "Отменили задачу",
      ],
      { env: envClean, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    child.once("exit", (code) => resolve({ code, out }));
  });

  // 1st call while Linear returns 500 -> local retire completes (plan.completedAt + receipt written), Linear still In Progress.
  const r1 = await runRetire();
  assert.equal(r1.code, 0, r1.out);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(linear.getIssue("ACME-250").state.name, "In Progress");

  // 2nd call on the same current attempt after Linear recovers -> retries background issueCanceled even though local plan is complete!
  linear.setFailMode(null);
  const r2 = await runRetire();
  assert.equal(r2.code, 0, r2.out);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && (linear.getIssue("ACME-250").state.type !== "canceled" || linear.getIssue("ACME-250").comments.length === 0)) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(linear.getIssue("ACME-250").state.type, "canceled");
  assert.equal(linear.getIssue("ACME-250").comments.length, 1);

  // 3rd call is idempotent (no duplicate comment).
  const r3 = await runRetire();
  assert.equal(r3.code, 0, r3.out);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(linear.getIssue("ACME-250").comments.length, 1);
  assert.equal(fs.existsSync(path.join(journalDir, "posted", journalKeyIssueCanceled("ACME-250"))), true);
});

test("round 2: repeat reconcile 3 days later advances lastRunAt without spamming unchanged items and posts when new movement occurs", async (t) => {
  const journalDir = makeJournalDir(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-rec-3days-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const DAY0_ISO = "2026-12-23T12:00:00.000Z";
  const DAY0_MS = Date.parse(DAY0_ISO);
  const DAY3_ISO = "2026-12-26T12:00:00.000Z";
  const DAY3_MS = Date.parse(DAY3_ISO);
  const DAY6_ISO = "2026-12-29T12:00:00.000Z";
  const DAY6_MS = Date.parse(DAY6_ISO);

  const linear = createFakeLinear({
    projects: [
      {
        id: "p-3d",
        name: "Регулярная сверка",
        statusType: "started",
        startDate: "2026-12-10",
        targetDate: "2026-12-31",
        projectUpdates: [{ id: "u-init", body: "**Старт**\n\nНачали работы.", createdAt: "2026-12-20T10:00:00.000Z" }],
      },
    ],
    issues: [
      { identifier: "ACME-260", title: "Зависшая задача", projectId: "p-3d", stateName: "In Progress", startedAt: "2026-12-21T08:00:00.000Z", updatedAt: "2026-12-21T08:00:00.000Z" },
      { identifier: "ACME-261", title: "Первая закрытая задача", projectId: "p-3d", stateName: "Done", completedAt: "2026-12-22T09:00:00.000Z", updatedAt: "2026-12-22T09:00:00.000Z" },
      { identifier: "ACME-262", title: "Будущая задача", projectId: "p-3d", stateName: "Todo", updatedAt: "2026-12-20T09:00:00.000Z" },
    ],
  });

  // Day 0: posts 1 stale comment on ACME-260 and 1 progress update on p-3d.
  linear.setNow(DAY0_ISO);
  const run0 = await reconcile({
    root,
    teamKey: "ACME",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: DAY0_MS,
    ghJson: () => [],
  });
  assert.equal(run0.ok, true);
  assert.equal(run0.counts.stale, 1);
  assert.equal(run0.counts.updates, 1);
  assert.equal(readReconcileState(root).lastRunAt, DAY0_ISO);

  // Day 3 (+72h): due again; nothing moved -> advances lastRunAt, ZERO spam comments or updates!
  assert.equal(isReconcileDue(readReconcileState(root), DAY3_MS, 86_400, () => []), true);
  linear.setNow(DAY3_ISO);
  const run3 = await reconcile({
    root,
    teamKey: "ACME",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: DAY3_MS,
    ghJson: () => [],
  });
  assert.equal(run3.ok, true);
  assert.deepEqual(run3.counts, { done: 0, stale: 0, updates: 0, dates: 0, completed: 0 });
  assert.equal(readReconcileState(root).lastRunAt, DAY3_ISO);
  assert.equal(linear.getIssue("ACME-260").comments.length, 1);
  assert.equal(linear.getProject("p-3d").projectUpdates.length, 2);

  // Day 4: ACME-262 moves to Done; Day 6 (+72h): reconcile posts 1 new progress update while ACME-260 stays at 1 stale comment!
  linear.setNow("2026-12-27T10:00:00.000Z");
  linear.setIssueState("ACME-262", "Done");
  linear.getIssue("ACME-262").completedAt = "2026-12-27T10:00:00.000Z";
  linear.setNow(DAY6_ISO);
  const run6 = await reconcile({
    root,
    teamKey: "ACME",
    apiKey: FAKE_KEY,
    fetchImpl: linear.fetchImpl,
    journalDir,
    nowMs: DAY6_MS,
    ghJson: () => [],
  });
  assert.equal(run6.ok, true);
  assert.equal(run6.counts.updates, 1);
  assert.equal(run6.counts.stale, 0);
  assert.equal(linear.getProject("p-3d").projectUpdates.length, 3);
  assert.equal(linear.getIssue("ACME-260").comments.length, 1);
  assert.equal(typeof journalKeyReleaseUpdate("p-3d", "1.0.0"), "string");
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
  assert.match(relBody, /^\*\*Вышла версия 3\.0\.0\*\*/);
  assert.match(relBody, /23\.12\.2026/);
  assert.equal(typeof postedJournalDir(), "string");
});

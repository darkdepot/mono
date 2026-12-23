#!/usr/bin/env node
// MONO-1118: Automatic, non-blocking Linear sync for every product running on Mono.
// Keeps issues, projects, statuses, project updates, and dates current directly in code
// using LINEAR_API_KEY via Linear GraphQL (reusing scripts/speed-report.mjs client helpers).
// Any Linear failure logs a warning only and never blocks work; no new gates.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  LINEAR_GRAPHQL_URL,
  defaultGhJson,
  extractIssueKey,
  fetchMergedPrs,
  formatSafeLinearError,
  linearGraphql,
  normalizeLinearApiKey,
  resolveProductTeam,
} from "./speed-report.mjs";
import { atomicJson, isMain, processStart, processStartEpoch, currentBootUuid } from "./runtime.mjs";
import { awakeWindow, powerEvents } from "./qa-sleep.mjs";
import { resolveConfigGithubRepo, readLateRemarksJournal, reposFromJournal } from "./late-pr-remarks.mjs";

export const DEFAULT_RECONCILE_INTERVAL_SEC = 86_400; // 24 awake hours
export const STALE_IN_PROGRESS_HOURS = 24;
export const PROJECT_UPDATE_QUIET_HOURS = 24;
export const MERGED_PR_LOOKBACK_DAYS = 14;
export const DEFAULT_TIMEOUT_MS = 120_000;

export const STALE_COMMENT_MARKER = "<!-- mono:linear-sync stale-in-progress -->";
export const CANCEL_COMMENT_MARKER = "<!-- mono:linear-sync canceled -->";

const ISSUE_KEY_EXACT_RE = /^[A-Z][A-Z0-9]{0,9}-[1-9][0-9]*$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CLOSED_ISSUE_TYPES = new Set(["completed", "canceled", "duplicate"]);
const CLOSED_PROJECT_TYPES = new Set(["completed", "canceled"]);
const REVIEW_STATE_NAME_RE = /^(?:in\s*review|code\s*review|review|на\s*проверке|на\s*ревью)$/i;
const IN_PROGRESS_NAME_RE = /^(?:in\s*progress|в\s*работе)$/i;
const DONE_NAME_RE = /^(?:done|готово|выполнено)$/i;
const CANCELED_NAME_RE = /^(?:canceled|cancelled|отменено|отменена)$/i;
const BOOT_UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

const SIZE_DAYS = Object.freeze({ XS: 1, S: 1, M: 2, L: 3, XL: 5 });

// ---- Date helpers -------------------------------------------------------------------------

export function formatDateIso(value = Date.now()) {
  if (typeof value === "string" && ISO_DATE_RE.test(value.trim())) return value.trim();
  const ms = typeof value === "number" ? value : Date.parse(String(value ?? ""));
  const date = new Date(Number.isFinite(ms) ? ms : Date.now());
  return date.toISOString().slice(0, 10);
}

export function formatDateRu(value = Date.now()) {
  const iso = formatDateIso(value);
  const [y, m, d] = iso.split("-");
  return `${d}.${m}.${y}`;
}

export function addDaysIso(isoDate, days) {
  const base = formatDateIso(isoDate);
  const delta = Number.isFinite(days) ? Math.max(0, Math.round(days)) : 0;
  const ms = Date.parse(`${base}T00:00:00.000Z`) + delta * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

export function estimateDays(issueOrSize = null) {
  if (typeof issueOrSize === "string") {
    const upper = issueOrSize.trim().toUpperCase();
    if (Object.hasOwn(SIZE_DAYS, upper)) return SIZE_DAYS[upper];
  }
  const size = typeof issueOrSize === "object" && issueOrSize ? issueOrSize.sizeForecast : null;
  if (typeof size === "string") {
    const upper = size.trim().toUpperCase();
    if (Object.hasOwn(SIZE_DAYS, upper)) return SIZE_DAYS[upper];
  }
  const rawEstimate = typeof issueOrSize === "number"
    ? issueOrSize
    : (issueOrSize && typeof issueOrSize === "object" ? Number(issueOrSize.estimate) : NaN);
  if (Number.isFinite(rawEstimate) && rawEstimate > 0) {
    if (rawEstimate <= 2) return 1;
    if (rawEstimate <= 3) return 2;
    if (rawEstimate <= 5) return 3;
    if (rawEstimate <= 8) return 5;
    return 7;
  }
  return 1;
}

// ---- Text formatting (Russian, templates/project-update.md, DD.MM.YYYY, no long dashes) ---

const FILE_EXT = "mjs|cjs|js|ts|tsx|jsx|json|md|mdx|ya?ml|sh|py|rb|go|rs|swift|kt|sql|toml|css|html|lock";
const FILE_PATH_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_/@.:-])(?:~?/(?:[\\w.-]+/)*|(?:[\\w.-]+/)+)[\\w.-]+\\.(?:${FILE_EXT})(?![\\p{L}\\p{N}_])|(?<![\\p{L}\\p{N}_/@.:-])[\\w-]+(?:\\.[\\w-]+)*\\.(?:${FILE_EXT})(?![\\p{L}\\p{N}_]|\\.[\\p{L}\\p{N}])`,
  "gu",
);
const SHA_RE = /(?<![\p{L}\p{N}_/.-])(?=[a-f0-9]*\d)(?=[a-f0-9]*[a-f])[a-f0-9]{7,64}(?![\p{L}\p{N}_])/gu;
const PR_REF_RE = /\(\s*(?:PR\s*)?#\d+\s*\)|(?<![\p{L}\p{N}_])(?:PR\s*#?\d+|#\d+)(?![\p{L}\p{N}_])/giu;
const INTERNAL_CODE_RE = /(?<![\p{L}\p{N}_-])(?:(?:R|U|AE|Ф|Н)\d+(?:[–-](?:R|U|AE|Ф|Н)?\d+)?|P[0-3]-\w*)(?![\p{L}\p{N}_])/gu;
const ISSUE_PREFIX_RE = /^\s*(?:\[?[A-Z][A-Z0-9]{0,9}-[1-9][0-9]*\]?\s*[:.-]\s*)+/i;
const ISO_DATE_INLINE_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;

export function stripLongDashes(text) {
  return String(text ?? "")
    .replace(/\s*[—–]\s*/g, ": ")
    .replace(/[—–]/g, "-");
}

export function sanitizeProductText(text, { keepDatesRu = true } = {}) {
  let out = String(text ?? "");
  out = out.replace(/```[\s\S]*?```/g, " ");
  out = out.replace(/<!--[\s\S]*?-->/g, " ");
  out = out.replace(/`([^`]*)`/g, "$1");
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  out = out.replace(/<https?:[^>]*>|https?:\/\/\S+/g, " ");
  out = stripLongDashes(out);
  out = out.replace(ISSUE_PREFIX_RE, "");
  out = out.replace(PR_REF_RE, " ");
  out = out.replace(SHA_RE, " ");
  out = out.replace(FILE_PATH_RE, " ");
  out = out.replace(INTERNAL_CODE_RE, " ");
  if (keepDatesRu) {
    out = out.replace(ISO_DATE_INLINE_RE, (_, y, m, d) => `${d}.${m}.${y}`);
  }
  out = out.replace(/^#+\s*/gm, "");
  out = out.replace(/\*\*(.*?)\*\*/g, "$1");
  out = out.replace(/\s+/g, " ").trim();
  out = out.replace(/^[,:;.!?-]+\s*/, "").replace(/\s+([,.;:!?])/g, "$1").trim();
  return out;
}

function limitWords(text, maxWords) {
  const words = String(text ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return words.join(" ");
  return words.slice(0, maxWords).join(" ").replace(/[,:;/-]+$/, "");
}

function ensureSentence(text) {
  const clean = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!clean) return "";
  return /[.!?…]$/.test(clean) ? clean : `${clean}.`;
}

function firstSentenceFromSection(description, headings) {
  if (typeof description !== "string" || !description.trim()) return null;
  const lines = description.replace(/\r\n?/g, "\n").split("\n");
  for (const heading of headings) {
    const pattern = new RegExp(`^#{1,4}\\s+${heading}\\s*$`, "i");
    const idx = lines.findIndex((line) => pattern.test(line.trim()));
    if (idx < 0) continue;
    const collected = [];
    let inFence = false;
    for (let i = idx + 1; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (/^```/.test(trimmed)) { inFence = !inFence; continue; }
      if (inFence) continue;
      if (/^#{1,4}\s+/.test(trimmed)) break;
      if (!trimmed || /^>>>/.test(trimmed)) continue;
      collected.push(trimmed.replace(/^[-*+]\s+/, ""));
      if (collected.join(" ").length >= 220) break;
    }
    const clean = sanitizeProductText(collected.join(" "));
    if (!clean) continue;
    const first = clean.split(/(?<=[.!?])\s+/)[0] || clean;
    const words = first.split(/\s+/).filter(Boolean);
    if (words.length >= 3) return limitWords(first, 24);
  }
  return null;
}

export function deriveIssueSummary(issue, explicitSummary = null) {
  const explicit = sanitizeProductText(explicitSummary ?? "");
  const cleanTitle = sanitizeProductText(issue?.title ?? "");
  const headline = limitWords(explicit || cleanTitle || "Изменения вошли в продукт", 10);
  const fromDesc = !explicit ? firstSentenceFromSection(issue?.description, ["Цель PR", "Желаемое поведение", "Коротко", "Что сделать", "Зачем"]) : null;
  const titleWords = cleanTitle ? cleanTitle.split(/\s+/).filter(Boolean).length : 0;
  const fallbackBody = titleWords > 10 ? cleanTitle : "Изменение готово и доступно в продукте";
  const bodyBase = explicit || fromDesc || fallbackBody;
  return { headline, bodyBase };
}

// Follows templates/project-update.md:
//   **<Заголовок <= 10 слов>**
//
//   <1-2 предложения <= 35 слов (до 3 в итоговом апдейте), без длинных тире, SHA и PR>
//
//   [<ISSUE-KEY>](<issue url>)
export function formatProjectUpdateBody({
  title,
  summary,
  next = null,
  issueKey = null,
  issueUrl = null,
  completed = false,
  stateOnly = false,
} = {}) {
  const cleanTitleRaw = sanitizeProductText(title || summary || "Продукт обновлён");
  const prefix = completed ? "Проект завершён: " : "";
  const maxTitleWords = completed ? 8 : 10;
  const trimmedTitle = cleanTitleRaw.replace(/^Проект\s+завершён\s*:\s*/i, "");
  const headingText = `${prefix}${limitWords(trimmedTitle || "все задачи выполнены", maxTitleWords)}`;

  const cleanSummary = sanitizeProductText(summary || title || "");
  const cleanNext = sanitizeProductText(next || "");

  const sentences = [];
  if (completed) {
    if (cleanSummary) sentences.push(ensureSentence(limitWords(cleanSummary, 22)));
    else sentences.push("Все задачи проекта выполнены.");
    if (cleanNext) sentences.push(ensureSentence(limitWords(cleanNext, 12)));
  } else if (stateOnly) {
    if (cleanSummary) sentences.push(ensureSentence(limitWords(cleanSummary, 22)));
    if (cleanNext) sentences.push(ensureSentence(`Остаётся: ${limitWords(cleanNext, 12)}`));
  } else {
    if (cleanSummary) sentences.push(ensureSentence(limitWords(cleanSummary, 22)));
    else sentences.push("Изменения вошли в продукт.");
    if (cleanNext) sentences.push(ensureSentence(`Остаётся: ${limitWords(cleanNext, 12)}`));
  }

  let body = stripLongDashes(sentences.filter(Boolean).join(" ").trim());
  const bodyWords = body.split(/\s+/).filter(Boolean);
  if (bodyWords.length > 35) {
    body = ensureSentence(limitWords(body, 34));
  }

  const parts = [`**${stripLongDashes(headingText)}**`, body];
  if (issueKey && issueUrl) {
    parts.push(`[${issueKey}](${issueUrl})`);
  }
  return parts.join("\n\n");
}

export function formatReleaseUpdateBody({ version, issues = [], dateMs = Date.now() } = {}) {
  const cleanVersion = String(version ?? "").trim().replace(/^v/i, "");
  const dateRu = formatDateRu(dateMs);
  const title = `**Вышла версия ${cleanVersion}**`;
  const items = [];
  const seen = new Set();
  for (const item of Array.isArray(issues) ? issues : []) {
    const key = typeof item === "string" ? extractIssueKey(item) || item.trim() : (item?.identifier || item?.key || null);
    if (!key) continue;
    const upper = key.toUpperCase();
    if (seen.has(upper)) continue;
    seen.add(upper);
    const url = typeof item === "object" && item?.url ? item.url : null;
    items.push(url ? `[${upper}](${url})` : upper);
  }
  const body = items.length > 0
    ? `Выпуск от ${dateRu}: вошли задачи ${items.join(", ")}.`
    : `Выпуск от ${dateRu} опубликован.`;
  return stripLongDashes(`${title}\n\n${body}`);
}

// ---- Product / repo / client resolution ---------------------------------------------------

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

export function resolveApiUrl(opts = {}) {
  const env = opts.env ?? process.env;
  const candidate = opts.apiUrl ?? env.MONO_LINEAR_API_URL ?? LINEAR_GRAPHQL_URL;
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : LINEAR_GRAPHQL_URL;
}

export function linearSyncConfigured(opts = {}) {
  const env = opts.env ?? process.env;
  const rawKey = opts.apiKey !== undefined ? opts.apiKey : env.LINEAR_API_KEY;
  if (typeof rawKey !== "string" || !rawKey.trim()) {
    return { configured: false, reason: "no-api-key" };
  }
  const apiUrl = resolveApiUrl(opts);
  if (Boolean(env.NODE_TEST_CONTEXT) && !opts.fetchImpl && apiUrl === LINEAR_GRAPHQL_URL && opts.allowRealLinearInTest !== true) {
    return { configured: false, reason: "test-no-network" };
  }
  const cleanKey = normalizeLinearApiKey(rawKey);
  if (!cleanKey) {
    return { configured: false, reason: "invalid-api-key" };
  }
  return { configured: true, apiKey: rawKey, cleanKey, apiUrl };
}

function createLinearClient(opts = {}) {
  const check = linearSyncConfigured(opts);
  if (!check.configured) return { ...check, request: null };
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    ...check,
    async request(query, variables = {}) {
      const payload = await linearGraphql({
        query,
        variables,
        apiKey: check.apiKey,
        fetchImpl,
        timeoutMs,
        apiUrl: check.apiUrl,
      });
      return payload?.data ?? {};
    },
  };
}

function emitWarning(opts, message, err = null, secrets = []) {
  const safe = err ? formatSafeLinearError(err, ...secrets) : message;
  const full = err ? `${message}: ${safe}` : message;
  const warn = opts.warn ?? ((line) => console.error(`linear-sync: warning: ${line}`));
  try { warn(full); } catch {}
  return full;
}

export function resolveTeamScope({ root = null, repo = null, config = null, configPath = null, teamKey = null, teamId = null, teamName = null } = {}) {
  if (teamKey || teamId || teamName) {
    return {
      teamKey: teamKey ? String(teamKey).trim().toUpperCase() : null,
      teamId: teamId ? String(teamId).trim().toLowerCase() : null,
      teamName: teamName ? String(teamName).trim() : null,
      projectIds: null,
      source: "explicit",
    };
  }
  const cfg = config && typeof config === "object"
    ? config
    : (typeof configPath === "string" && configPath ? readJsonSafe(configPath) : null);
  if (cfg && typeof cfg === "object") {
    const key = typeof cfg.teamKey === "string" && cfg.teamKey.trim() ? cfg.teamKey.trim().toUpperCase() : null;
    const id = typeof cfg.teamId === "string" && cfg.teamId.trim() ? cfg.teamId.trim().toLowerCase() : null;
    const name = typeof (cfg.linearTeam || cfg.teamName) === "string" && (cfg.linearTeam || cfg.teamName).trim()
      ? (cfg.linearTeam || cfg.teamName).trim()
      : null;
    if (key || id || name) {
      return { teamKey: key, teamId: id, teamName: name, projectIds: null, source: "config" };
    }
  }
  if (typeof root === "string" && root && isDir(root)) {
    const scope = resolveProductTeam(root, repo);
    if (scope) return scope;
    const workers = readJsonSafe(path.join(root, "workers.json"));
    if (workers && typeof workers === "object") {
      for (const entry of Object.values(workers)) {
        if (typeof entry?.config === "string") {
          const entryCfg = readJsonSafe(entry.config);
          if (entryCfg && typeof entryCfg === "object") {
            const name = typeof (entryCfg.linearTeam || entryCfg.teamName) === "string" && (entryCfg.linearTeam || entryCfg.teamName).trim()
              ? (entryCfg.linearTeam || entryCfg.teamName).trim()
              : null;
            if (name) return { teamKey: null, teamId: null, teamName: name, projectIds: null, source: "workers.json" };
          }
        }
      }
    }
  }
  return null;
}

function resolveGithubRepos({ root = null, repo = null, repos = [], configPath = null } = {}) {
  const list = [];
  if (typeof repo === "string" && repo.trim()) list.push(repo.trim());
  for (const r of Array.isArray(repos) ? repos : []) {
    if (typeof r === "string" && r.trim()) list.push(r.trim());
  }
  if (configPath) {
    const fromConfig = resolveConfigGithubRepo(configPath);
    if (fromConfig) list.push(fromConfig);
  }
  let journal = null;
  if (root && isDir(root)) {
    try { journal = readLateRemarksJournal(root); } catch {}
    const workers = readJsonSafe(path.join(root, "workers.json"));
    if (workers && typeof workers === "object") {
      for (const entry of Object.values(workers)) {
        if (typeof entry?.repo === "string" && entry.repo.trim()) list.push(entry.repo.trim());
        if (typeof entry?.config === "string") {
          const fromEntry = resolveConfigGithubRepo(entry.config);
          if (fromEntry) list.push(fromEntry);
        }
      }
    }
  }
  return reposFromJournal(journal, list);
}

// ---- Workflow state / project status selection --------------------------------------------

export function pickIssueState(states = [], target) {
  const list = [...(Array.isArray(states) ? states : [])].sort((a, b) => (a?.position ?? 0) - (b?.position ?? 0));
  if (target === "in_progress") {
    const started = list.filter((s) => s?.type === "started");
    return started.find((s) => IN_PROGRESS_NAME_RE.test(s.name ?? ""))
      ?? started.find((s) => !REVIEW_STATE_NAME_RE.test(s.name ?? ""))
      ?? started[0]
      ?? null;
  }
  if (target === "in_review") {
    return list.find((s) => REVIEW_STATE_NAME_RE.test(s?.name ?? "")) ?? null;
  }
  if (target === "done") {
    const completed = list.filter((s) => s?.type === "completed");
    return completed.find((s) => DONE_NAME_RE.test(s.name ?? "")) ?? completed[0] ?? null;
  }
  if (target === "canceled") {
    const canceled = list.filter((s) => s?.type === "canceled");
    return canceled.find((s) => CANCELED_NAME_RE.test(s.name ?? "")) ?? canceled[0] ?? null;
  }
  return null;
}

export function pickProjectStatus(statuses = [], targetType) {
  const list = [...(Array.isArray(statuses) ? statuses : [])].sort((a, b) => (a?.position ?? 0) - (b?.position ?? 0));
  const matching = list.filter((s) => String(s?.type ?? "").toLowerCase() === targetType);
  if (!matching.length) return null;
  if (targetType === "started") {
    return matching.find((s) => IN_PROGRESS_NAME_RE.test(s.name ?? "")) ?? matching[0];
  }
  if (targetType === "completed") {
    return matching.find((s) => /^(?:completed|завершён|завершен)$/i.test(s.name ?? "")) ?? matching[0];
  }
  return matching[0];
}

function projectStatusType(project) {
  const raw = String(project?.status?.type ?? project?.state ?? "").toLowerCase();
  if (raw === "completed" || raw === "canceled" || raw === "started" || raw === "planned" || raw === "backlog" || raw === "paused") {
    return raw;
  }
  return raw;
}

// ---- GraphQL queries and mutations --------------------------------------------------------

const ISSUE_QUERY = `
  query LinearSyncIssue($id: String!) {
    issue(id: $id) {
      id
      identifier
      title
      url
      description
      dueDate
      estimate
      startedAt
      completedAt
      canceledAt
      updatedAt
      state {
        id
        name
        type
      }
      team {
        id
        key
        name
        states(first: 50) {
          nodes {
            id
            name
            type
            position
          }
        }
      }
      project {
        id
        slugId
        name
        url
        state
        status {
          id
          name
          type
        }
        startDate
        targetDate
        createdAt
        updatedAt
      }
      comments(first: 50) {
        nodes {
          id
          body
          createdAt
        }
      }
    }
  }
`;

const PROJECT_QUERY = `
  query LinearSyncProject($id: String!) {
    project(id: $id) {
      id
      slugId
      name
      url
      state
      status {
        id
        name
        type
      }
      startDate
      targetDate
      createdAt
      updatedAt
      teams(first: 20) {
        nodes {
          id
          key
          name
        }
      }
      issues(first: 100) {
        nodes {
          id
          identifier
          title
          url
          dueDate
          estimate
          startedAt
          completedAt
          canceledAt
          updatedAt
          state {
            id
            name
            type
          }
        }
      }
      projectUpdates(first: 25) {
        nodes {
          id
          body
          health
          createdAt
        }
      }
    }
  }
`;

const PROJECT_STATUSES_QUERY = `
  query LinearSyncProjectStatuses {
    projectStatuses(first: 50) {
      nodes {
        id
        name
        type
        position
      }
    }
  }
`;

const ISSUE_UPDATE_MUTATION = `
  mutation LinearSyncIssueUpdate($id: String!, $input: IssueUpdateInput!) {
    issueUpdate(id: $id, input: $input) {
      success
      issue {
        id
        identifier
        dueDate
        state {
          id
          name
          type
        }
      }
    }
  }
`;

const PROJECT_UPDATE_MUTATION = `
  mutation LinearSyncProjectUpdate($id: String!, $input: ProjectUpdateInput!) {
    projectUpdate(id: $id, input: $input) {
      success
      project {
        id
        name
        startDate
        targetDate
        status {
          id
          name
          type
        }
      }
    }
  }
`;

const PROJECT_UPDATE_CREATE_MUTATION = `
  mutation LinearSyncProjectUpdateCreate($input: ProjectUpdateCreateInput!) {
    projectUpdateCreate(input: $input) {
      success
      projectUpdate {
        id
        body
        health
        createdAt
      }
    }
  }
`;

const COMMENT_CREATE_MUTATION = `
  mutation LinearSyncCommentCreate($input: CommentCreateInput!) {
    commentCreate(input: $input) {
      success
      comment {
        id
        body
        createdAt
      }
    }
  }
`;

function teamFilterFragment(scope, kind) {
  if (scope?.teamKey) {
    return {
      varDecl: "$teamKey: String!",
      filter: kind === "projects"
        ? "accessibleTeams: { some: { key: { eq: $teamKey } } }"
        : "team: { key: { eq: $teamKey } }",
      variables: { teamKey: scope.teamKey },
    };
  }
  if (scope?.teamId) {
    return {
      varDecl: "$teamId: ID!",
      filter: kind === "projects"
        ? "accessibleTeams: { some: { id: { eq: $teamId } } }"
        : "team: { id: { eq: $teamId } }",
      variables: { teamId: scope.teamId },
    };
  }
  if (scope?.teamName) {
    return {
      varDecl: "$teamName: String!",
      filter: kind === "projects"
        ? "accessibleTeams: { some: { name: { eqIgnoreCase: $teamName } } }"
        : "team: { name: { eqIgnoreCase: $teamName } }",
      variables: { teamName: scope.teamName },
    };
  }
  return null;
}

async function fetchTeamProjects(client, scope) {
  const tf = teamFilterFragment(scope, "projects");
  if (!tf) return [];
  const query = `
    query LinearSyncTeamProjects(${tf.varDecl}) {
      projects(first: 100, filter: { ${tf.filter} }) {
        nodes {
          id
          slugId
          name
          url
          state
          status {
            id
            name
            type
          }
          startDate
          targetDate
          createdAt
          updatedAt
          teams(first: 20) {
            nodes {
              id
              key
              name
            }
          }
          issues(first: 100) {
            nodes {
              id
              identifier
              title
              url
              dueDate
              estimate
              startedAt
              completedAt
              canceledAt
              updatedAt
              state {
                id
                name
                type
              }
            }
          }
          projectUpdates(first: 20) {
            nodes {
              id
              body
              health
              createdAt
            }
          }
        }
      }
    }
  `;
  const data = await client.request(query, tf.variables);
  const nodes = Array.isArray(data?.projects?.nodes) ? data.projects.nodes : [];
  if (Array.isArray(scope?.projectIds) && scope.projectIds.length) {
    const allowed = new Set(scope.projectIds.map((id) => String(id).toLowerCase()));
    return nodes.filter((p) => allowed.has(String(p?.id ?? "").toLowerCase()));
  }
  return nodes;
}

async function fetchTeamIssues(client, scope) {
  const tf = teamFilterFragment(scope, "issues");
  if (!tf) return [];
  const query = `
    query LinearSyncTeamIssues(${tf.varDecl}) {
      issues(first: 100, filter: { ${tf.filter} }) {
        nodes {
          id
          identifier
          title
          url
          dueDate
          estimate
          startedAt
          completedAt
          canceledAt
          updatedAt
          createdAt
          state {
            id
            name
            type
          }
          team {
            id
            key
            name
            states(first: 50) {
              nodes {
                id
                name
                type
                position
              }
            }
          }
          project {
            id
            name
            url
          }
          comments(first: 30) {
            nodes {
              id
              body
              createdAt
            }
          }
        }
      }
    }
  `;
  const data = await client.request(query, tf.variables);
  return Array.isArray(data?.issues?.nodes) ? data.issues.nodes : [];
}

async function fetchProjectStatuses(client) {
  const data = await client.request(PROJECT_STATUSES_QUERY, {});
  return Array.isArray(data?.projectStatuses?.nodes) ? data.projectStatuses.nodes : [];
}

// ---- Project date & update helpers --------------------------------------------------------

export function computeProjectTargetDate(project, { extraIssueDueDates = [], nowMs = Date.now() } = {}) {
  const issues = Array.isArray(project?.issues?.nodes)
    ? project.issues.nodes
    : (Array.isArray(project?.issues) ? project.issues : []);
  const activeIssues = issues.filter((i) => !["canceled", "duplicate"].includes(i?.state?.type));
  const dueDates = [];
  for (const item of activeIssues) {
    if (typeof item?.dueDate === "string" && ISO_DATE_RE.test(item.dueDate.trim())) {
      dueDates.push(item.dueDate.trim());
    }
  }
  for (const d of extraIssueDueDates) {
    if (typeof d === "string" && ISO_DATE_RE.test(d.trim())) dueDates.push(d.trim());
  }
  if (dueDates.length > 0) {
    dueDates.sort();
    return dueDates.at(-1);
  }
  const startIso = (typeof project?.startDate === "string" && ISO_DATE_RE.test(project.startDate.trim()))
    ? project.startDate.trim()
    : formatDateIso(nowMs);
  const totalDays = activeIssues.length > 0
    ? activeIssues.reduce((sum, item) => sum + estimateDays(item), 0)
    : 1;
  return addDaysIso(startIso, Math.max(1, totalDays));
}

function projectUpdatesList(project) {
  if (Array.isArray(project?.projectUpdates?.nodes)) return project.projectUpdates.nodes;
  if (Array.isArray(project?.projectUpdates)) return project.projectUpdates;
  return [];
}

function projectIssuesList(project) {
  if (Array.isArray(project?.issues?.nodes)) return project.issues.nodes;
  if (Array.isArray(project?.issues)) return project.issues;
  return [];
}

function hasIssueUpdateAlready(updates, issueKey) {
  if (!issueKey) return false;
  const upper = issueKey.toUpperCase();
  const keyRe = new RegExp(`(?:^|\\[)${upper.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}(?:\\]\\(|\\b)`, "i");
  return updates.some((u) => {
    const lines = String(u?.body ?? "").trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const last = lines.at(-1) ?? "";
    return keyRe.test(last);
  });
}

function hasCompletionUpdateAlready(updates) {
  return updates.some((u) => /^\s*(?:\*\*)?Проект\s+завершён\s*:/i.test(String(u?.body ?? "")));
}

function hasReleaseUpdateAlready(updates, version) {
  const clean = String(version ?? "").trim().replace(/^v/i, "");
  if (!clean) return false;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`Вышла\\s+версия\\s+v?${escaped}(?![0-9A-Za-z.-])`, "i");
  return updates.some((u) => re.test(String(u?.body ?? "")));
}

function extractThemeProjectName(description) {
  if (typeof description !== "string") return null;
  const match = /^\s*(?:[-*]\s+)?(?:\*\*)?Тематический\s+проект(?:\*\*)?\s*:\s*(.+)$/im.exec(description);
  if (!match) return null;
  const raw = match[1].replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[*`]/g, "").trim();
  if (!raw || /^(?:нет|none|-|n\/a)$/i.test(raw)) return null;
  return raw;
}

// ---- Core idempotent event functions ------------------------------------------------------

export async function issueStarted(issueKeyOrOpts, maybeOpts = {}) {
  const opts = typeof issueKeyOrOpts === "string"
    ? { ...maybeOpts, issueKey: issueKeyOrOpts }
    : { ...(issueKeyOrOpts ?? {}) };
  const issueKey = opts.issueKey ? String(opts.issueKey).trim().toUpperCase() : null;
  if (!issueKey || !ISSUE_KEY_EXACT_RE.test(issueKey)) {
    return { ok: true, skipped: true, reason: "invalid-issue-key" };
  }
  const client = createLinearClient(opts);
  if (!client.configured) {
    if (client.reason === "invalid-api-key") {
      return { ok: false, warning: emitWarning(opts, `issueStarted(${issueKey}): LINEAR_API_KEY invalid`) };
    }
    return { ok: true, skipped: true, reason: client.reason };
  }
  const nowMs = opts.nowMs ?? Date.now();
  const todayIso = formatDateIso(nowMs);
  try {
    const data = await client.request(ISSUE_QUERY, { id: issueKey });
    const issue = data?.issue;
    if (!issue) return { ok: true, skipped: true, reason: "issue-not-found" };

    const updated = {};
    const issueInput = {};
    const curType = issue.state?.type;
    if (!["started", "completed", "canceled", "duplicate"].includes(curType)) {
      const targetState = pickIssueState(issue.team?.states?.nodes, "in_progress");
      if (targetState && targetState.id !== issue.state?.id) {
        issueInput.stateId = targetState.id;
        updated.issueState = targetState.name;
      }
    }
    let effectiveIssueDueDate = issue.dueDate || null;
    if (!effectiveIssueDueDate && !CLOSED_ISSUE_TYPES.has(curType)) {
      const days = opts.dueDate ? null : estimateDays({ estimate: issue.estimate, sizeForecast: opts.sizeForecast });
      effectiveIssueDueDate = opts.dueDate ? formatDateIso(opts.dueDate) : addDaysIso(todayIso, days);
      issueInput.dueDate = effectiveIssueDueDate;
      updated.issueDueDate = effectiveIssueDueDate;
    }
    if (Object.keys(issueInput).length > 0) {
      await client.request(ISSUE_UPDATE_MUTATION, { id: issue.id, input: issueInput });
    }

    const projectId = issue.project?.id ?? opts.projectId ?? null;
    if (projectId) {
      const projData = await client.request(PROJECT_QUERY, { id: projectId });
      const project = projData?.project;
      if (project && !CLOSED_PROJECT_TYPES.has(projectStatusType(project))) {
        const projInput = {};
        if (projectStatusType(project) !== "started") {
          const statuses = await fetchProjectStatuses(client);
          const startedStatus = pickProjectStatus(statuses, "started");
          if (startedStatus && startedStatus.id !== project.status?.id) {
            projInput.statusId = startedStatus.id;
            updated.projectStatus = startedStatus.name;
          }
        }
        if (!project.startDate) {
          projInput.startDate = todayIso;
          updated.projectStartDate = todayIso;
        }
        const projectForDate = { ...project, startDate: project.startDate || projInput.startDate || todayIso };
        const computedTarget = computeProjectTargetDate(projectForDate, {
          extraIssueDueDates: effectiveIssueDueDate ? [effectiveIssueDueDate] : [],
          nowMs,
        });
        if (!project.targetDate || (computedTarget && computedTarget > project.targetDate)) {
          projInput.targetDate = computedTarget;
          updated.projectTargetDate = computedTarget;
        }
        if (Object.keys(projInput).length > 0) {
          await client.request(PROJECT_UPDATE_MUTATION, { id: project.id, input: projInput });
        }
      }
    }

    return { ok: true, issueKey: issue.identifier, updated, skipped: Object.keys(updated).length === 0 };
  } catch (err) {
    return {
      ok: false,
      issueKey,
      warning: emitWarning(opts, `issueStarted(${issueKey}) failed`, err, [client.apiKey, client.cleanKey]),
    };
  }
}

export async function issueInReview(issueKeyOrOpts, maybeOpts = {}) {
  const opts = typeof issueKeyOrOpts === "string"
    ? { ...maybeOpts, issueKey: issueKeyOrOpts }
    : { ...(issueKeyOrOpts ?? {}) };
  const issueKey = opts.issueKey ? String(opts.issueKey).trim().toUpperCase() : null;
  if (!issueKey || !ISSUE_KEY_EXACT_RE.test(issueKey)) {
    return { ok: true, skipped: true, reason: "invalid-issue-key" };
  }
  const client = createLinearClient(opts);
  if (!client.configured) {
    if (client.reason === "invalid-api-key") {
      return { ok: false, warning: emitWarning(opts, `issueInReview(${issueKey}): LINEAR_API_KEY invalid`) };
    }
    return { ok: true, skipped: true, reason: client.reason };
  }
  try {
    const data = await client.request(ISSUE_QUERY, { id: issueKey });
    const issue = data?.issue;
    if (!issue) return { ok: true, skipped: true, reason: "issue-not-found" };
    if (CLOSED_ISSUE_TYPES.has(issue.state?.type)) {
      return { ok: true, skipped: true, reason: "already-closed", issueKey: issue.identifier };
    }
    const reviewState = pickIssueState(issue.team?.states?.nodes, "in_review");
    if (!reviewState) {
      return { ok: true, skipped: true, reason: "no-review-state", issueKey: issue.identifier };
    }
    if (issue.state?.id === reviewState.id) {
      return { ok: true, skipped: true, reason: "already-in-review", issueKey: issue.identifier };
    }
    await client.request(ISSUE_UPDATE_MUTATION, { id: issue.id, input: { stateId: reviewState.id } });
    return { ok: true, issueKey: issue.identifier, updated: { issueState: reviewState.name } };
  } catch (err) {
    return {
      ok: false,
      issueKey,
      warning: emitWarning(opts, `issueInReview(${issueKey}) failed`, err, [client.apiKey, client.cleanKey]),
    };
  }
}

export async function projectUpdate(summaryOrOpts, nextOrOpts = null, maybeOpts = {}) {
  let opts;
  if (summaryOrOpts && typeof summaryOrOpts === "object") {
    opts = { ...summaryOrOpts };
  } else {
    opts = {
      ...(nextOrOpts && typeof nextOrOpts === "object" ? nextOrOpts : maybeOpts),
      summary: summaryOrOpts,
      ...(typeof nextOrOpts === "string" ? { next: nextOrOpts } : {}),
    };
  }
  const projectId = opts.projectId ?? opts.project?.id ?? null;
  if (!projectId) return { ok: true, skipped: true, reason: "no-project-id" };
  const client = createLinearClient(opts);
  if (!client.configured) {
    if (client.reason === "invalid-api-key") {
      return { ok: false, warning: emitWarning(opts, `projectUpdate(${projectId}): LINEAR_API_KEY invalid`) };
    }
    return { ok: true, skipped: true, reason: client.reason };
  }
  try {
    const project = opts.project ?? (await client.request(PROJECT_QUERY, { id: projectId }))?.project;
    if (!project) return { ok: true, skipped: true, reason: "project-not-found" };
    const existingUpdates = projectUpdatesList(project);
    if (opts.issueKey && hasIssueUpdateAlready(existingUpdates, opts.issueKey)) {
      return { ok: true, skipped: true, reason: "already-posted", projectId: project.id };
    }
    const body = opts.body ?? formatProjectUpdateBody({
      title: opts.title ?? opts.summary ?? project.name,
      summary: opts.summary ?? opts.title ?? project.name,
      next: opts.next ?? null,
      issueKey: opts.issueKey ?? null,
      issueUrl: opts.issueUrl ?? null,
      completed: Boolean(opts.completed),
      stateOnly: Boolean(opts.stateOnly),
    });
    if (existingUpdates.some((u) => String(u?.body ?? "").trim() === body.trim())) {
      return { ok: true, skipped: true, reason: "duplicate-body", projectId: project.id };
    }
    const health = ["onTrack", "atRisk", "offTrack"].includes(opts.health) ? opts.health : "onTrack";
    const res = await client.request(PROJECT_UPDATE_CREATE_MUTATION, {
      input: { projectId: project.id, body, health },
    });
    return {
      ok: true,
      projectId: project.id,
      projectUpdateId: res?.projectUpdateCreate?.projectUpdate?.id ?? null,
      body,
      health,
    };
  } catch (err) {
    return {
      ok: false,
      projectId,
      warning: emitWarning(opts, `projectUpdate(${projectId}) failed`, err, [client.apiKey, client.cleanKey]),
    };
  }
}

export async function projectCompleted(projectIdOrOpts, maybeOpts = {}) {
  const opts = typeof projectIdOrOpts === "string"
    ? { ...maybeOpts, projectId: projectIdOrOpts }
    : { ...(projectIdOrOpts ?? {}) };
  const projectId = opts.projectId ?? opts.project?.id ?? null;
  if (!projectId) return { ok: true, skipped: true, reason: "no-project-id" };
  const client = createLinearClient(opts);
  if (!client.configured) {
    if (client.reason === "invalid-api-key") {
      return { ok: false, warning: emitWarning(opts, `projectCompleted(${projectId}): LINEAR_API_KEY invalid`) };
    }
    return { ok: true, skipped: true, reason: client.reason };
  }
  const nowMs = opts.nowMs ?? Date.now();
  const todayIso = formatDateIso(nowMs);
  try {
    const project = opts.project ?? (await client.request(PROJECT_QUERY, { id: projectId }))?.project;
    if (!project) return { ok: true, skipped: true, reason: "project-not-found" };

    const updated = {};
    const projInput = {};
    if (projectStatusType(project) !== "completed") {
      const statuses = opts.projectStatuses ?? await fetchProjectStatuses(client);
      const completedStatus = pickProjectStatus(statuses, "completed");
      if (completedStatus && completedStatus.id !== project.status?.id) {
        projInput.statusId = completedStatus.id;
        updated.projectStatus = completedStatus.name;
      }
    }
    if (!project.targetDate) {
      projInput.targetDate = todayIso;
      updated.projectTargetDate = todayIso;
    }
    if (Object.keys(projInput).length > 0) {
      await client.request(PROJECT_UPDATE_MUTATION, { id: project.id, input: projInput });
    }

    const existingUpdates = projectUpdatesList(project);
    let postedUpdate = false;
    let body = null;
    if (!hasCompletionUpdateAlready(existingUpdates)) {
      const closing = opts.closingIssue ?? null;
      const summary = opts.summary
        ?? (closing
          ? `Все задачи проекта выполнены. Последним вошло изменение: ${sanitizeProductText(closing.title)}.`
          : `Все задачи проекта ${sanitizeProductText(project.name)} выполнены.`);
      body = formatProjectUpdateBody({
        title: opts.title ?? project.name,
        summary,
        issueKey: opts.issueKey ?? closing?.identifier ?? null,
        issueUrl: opts.issueUrl ?? closing?.url ?? null,
        completed: true,
      });
      await client.request(PROJECT_UPDATE_CREATE_MUTATION, {
        input: { projectId: project.id, body, health: "onTrack" },
      });
      postedUpdate = true;
      updated.finalUpdate = true;
    }
    return {
      ok: true,
      projectId: project.id,
      updated,
      postedUpdate,
      body,
      skipped: Object.keys(updated).length === 0,
    };
  } catch (err) {
    return {
      ok: false,
      projectId,
      warning: emitWarning(opts, `projectCompleted(${projectId}) failed`, err, [client.apiKey, client.cleanKey]),
    };
  }
}

export async function issueMerged(issueKeyOrOpts, maybeOpts = {}) {
  const opts = typeof issueKeyOrOpts === "string"
    ? { ...maybeOpts, issueKey: issueKeyOrOpts }
    : { ...(issueKeyOrOpts ?? {}) };
  const issueKey = opts.issueKey ? String(opts.issueKey).trim().toUpperCase() : null;
  if (!issueKey || !ISSUE_KEY_EXACT_RE.test(issueKey)) {
    return { ok: true, skipped: true, reason: "invalid-issue-key" };
  }
  const client = createLinearClient(opts);
  if (!client.configured) {
    if (client.reason === "invalid-api-key") {
      return { ok: false, warning: emitWarning(opts, `issueMerged(${issueKey}): LINEAR_API_KEY invalid`) };
    }
    return { ok: true, skipped: true, reason: client.reason };
  }
  const nowMs = opts.nowMs ?? Date.now();
  const todayIso = formatDateIso(nowMs);
  try {
    const data = await client.request(ISSUE_QUERY, { id: issueKey });
    const issue = data?.issue;
    if (!issue) return { ok: true, skipped: true, reason: "issue-not-found" };

    const updated = {};
    if (issue.state?.type !== "completed") {
      const doneState = pickIssueState(issue.team?.states?.nodes, "done");
      if (doneState && doneState.id !== issue.state?.id) {
        await client.request(ISSUE_UPDATE_MUTATION, { id: issue.id, input: { stateId: doneState.id } });
        updated.issueState = doneState.name;
      }
    }

    if (opts.skipProjectUpdate === true) {
      return { ok: true, issueKey: issue.identifier, updated };
    }

    let targetProject = null;
    let isOwnProject = false;
    const ownProjectId = issue.project?.id ?? opts.projectId ?? null;
    if (ownProjectId) {
      const projData = await client.request(PROJECT_QUERY, { id: ownProjectId });
      targetProject = projData?.project ?? null;
      isOwnProject = Boolean(targetProject);
    } else {
      const themeName = extractThemeProjectName(issue.description);
      if (themeName && issue.team?.key) {
        const teamProjects = await fetchTeamProjects(client, { teamKey: issue.team.key });
        const matches = teamProjects.filter((p) => {
          const name = String(p?.name ?? "").trim().toLowerCase();
          const slug = String(p?.slugId ?? "").trim().toLowerCase();
          const want = themeName.toLowerCase();
          return name === want || slug === want;
        });
        if (matches.length === 1) targetProject = matches[0];
      }
    }

    if (!targetProject) {
      return { ok: true, issueKey: issue.identifier, updated };
    }

    const projectIssues = projectIssuesList(targetProject).map((item) =>
      item?.id === issue.id || item?.identifier === issue.identifier
        ? { ...item, state: { ...(item.state ?? {}), type: "completed" } }
        : item,
    );
    const openIssues = projectIssues.filter((item) => !CLOSED_ISSUE_TYPES.has(item?.state?.type));
    const allClosed = isOwnProject && projectIssues.length > 0 && openIssues.length === 0;
    const { headline, bodyBase } = deriveIssueSummary(issue, opts.summary);

    if (allClosed) {
      const completedRes = await projectCompleted({
        ...opts,
        project: { ...targetProject, issues: { nodes: projectIssues } },
        projectId: targetProject.id,
        closingIssue: issue,
        title: targetProject.name,
        summary: opts.summary
          ? `${ensureSentence(sanitizeProductText(opts.summary))} Все задачи проекта выполнены.`
          : `${ensureSentence(bodyBase)} Все задачи проекта выполнены.`,
        nowMs,
      });
      if (completedRes.ok === false) return { ok: false, issueKey: issue.identifier, updated, warning: completedRes.warning };
      updated.projectCompleted = !completedRes.skipped;
      if (completedRes.postedUpdate) updated.projectUpdate = true;
      return { ok: true, issueKey: issue.identifier, projectId: targetProject.id, updated };
    }

    // Recalculate project targetDate if missing or overdue while open tasks remain.
    if (isOwnProject && !CLOSED_PROJECT_TYPES.has(projectStatusType(targetProject))) {
      const openProjectView = { ...targetProject, issues: { nodes: openIssues.length ? openIssues : projectIssues } };
      const computedTarget = computeProjectTargetDate(openProjectView, { nowMs });
      if (!targetProject.targetDate || (targetProject.targetDate < todayIso && computedTarget > targetProject.targetDate)) {
        await client.request(PROJECT_UPDATE_MUTATION, { id: targetProject.id, input: { targetDate: computedTarget } });
        updated.projectTargetDate = computedTarget;
      }
    }

    const nextText = opts.next !== undefined
      ? opts.next
      : (openIssues[0]?.title ? sanitizeProductText(openIssues[0].title) : null);

    const updRes = await projectUpdate({
      ...opts,
      project: targetProject,
      projectId: targetProject.id,
      title: headline,
      summary: bodyBase,
      next: nextText,
      issueKey: issue.identifier,
      issueUrl: issue.url,
      health: "onTrack",
    });
    if (updRes.ok === false) return { ok: false, issueKey: issue.identifier, updated, warning: updRes.warning };
    if (!updRes.skipped) updated.projectUpdate = true;
    return { ok: true, issueKey: issue.identifier, projectId: targetProject.id, updated };
  } catch (err) {
    return {
      ok: false,
      issueKey,
      warning: emitWarning(opts, `issueMerged(${issueKey}) failed`, err, [client.apiKey, client.cleanKey]),
    };
  }
}

export async function issueCanceled(issueKeyOrOpts, reasonOrOpts = null, maybeOpts = {}) {
  let opts;
  if (issueKeyOrOpts && typeof issueKeyOrOpts === "object") {
    opts = { ...issueKeyOrOpts };
  } else if (typeof issueKeyOrOpts === "string" && ISSUE_KEY_EXACT_RE.test(issueKeyOrOpts.trim())) {
    opts = {
      ...(reasonOrOpts && typeof reasonOrOpts === "object" ? reasonOrOpts : maybeOpts),
      issueKey: issueKeyOrOpts,
      ...(typeof reasonOrOpts === "string" ? { reason: reasonOrOpts } : {}),
    };
  } else {
    opts = {
      ...(reasonOrOpts && typeof reasonOrOpts === "object" ? reasonOrOpts : maybeOpts),
      reason: issueKeyOrOpts,
    };
  }
  const issueKey = opts.issueKey ? String(opts.issueKey).trim().toUpperCase() : null;
  if (!issueKey || !ISSUE_KEY_EXACT_RE.test(issueKey)) {
    return { ok: true, skipped: true, reason: "invalid-issue-key" };
  }
  const client = createLinearClient(opts);
  if (!client.configured) {
    if (client.reason === "invalid-api-key") {
      return { ok: false, warning: emitWarning(opts, `issueCanceled(${issueKey}): LINEAR_API_KEY invalid`) };
    }
    return { ok: true, skipped: true, reason: client.reason };
  }
  const nowMs = opts.nowMs ?? Date.now();
  const cleanReason = stripLongDashes(String(opts.reason ?? "Задача снята").trim()) || "Задача снята";
  try {
    const data = await client.request(ISSUE_QUERY, { id: issueKey });
    const issue = data?.issue;
    if (!issue) return { ok: true, skipped: true, reason: "issue-not-found" };
    if (issue.state?.type === "completed") {
      return { ok: true, skipped: true, reason: "already-completed", issueKey: issue.identifier };
    }

    const updated = {};
    if (issue.state?.type !== "canceled") {
      const canceledState = pickIssueState(issue.team?.states?.nodes, "canceled");
      if (canceledState && canceledState.id !== issue.state?.id) {
        await client.request(ISSUE_UPDATE_MUTATION, { id: issue.id, input: { stateId: canceledState.id } });
        updated.issueState = canceledState.name;
      }
    }

    const comments = Array.isArray(issue.comments?.nodes) ? issue.comments.nodes : [];
    const normalizedReason = cleanReason.toLowerCase();
    const alreadyCommented = comments.some((c) => {
      const body = String(c?.body ?? "");
      return body.includes(CANCEL_COMMENT_MARKER) || body.toLowerCase().includes(normalizedReason);
    });
    if (!alreadyCommented) {
      const body = `Задача снята (${formatDateRu(nowMs)}): ${cleanReason}.\n${CANCEL_COMMENT_MARKER}`;
      await client.request(COMMENT_CREATE_MUTATION, { input: { issueId: issue.id, body } });
      updated.comment = true;
    }

    return { ok: true, issueKey: issue.identifier, updated, skipped: Object.keys(updated).length === 0 };
  } catch (err) {
    return {
      ok: false,
      issueKey,
      warning: emitWarning(opts, `issueCanceled(${issueKey}) failed`, err, [client.apiKey, client.cleanKey]),
    };
  }
}

export async function releaseUpdate(versionOrOpts, issuesOrOpts = null, maybeOpts = {}) {
  let opts;
  if (versionOrOpts && typeof versionOrOpts === "object") {
    opts = { ...versionOrOpts };
  } else {
    opts = {
      ...(Array.isArray(issuesOrOpts) ? maybeOpts : (issuesOrOpts ?? {})),
      version: versionOrOpts,
      ...(Array.isArray(issuesOrOpts) ? { issues: issuesOrOpts } : {}),
    };
  }
  const cleanVersion = String(opts.version ?? "").trim().replace(/^v/i, "");
  if (!cleanVersion) return { ok: true, skipped: true, reason: "no-version" };
  const client = createLinearClient(opts);
  if (!client.configured) {
    if (client.reason === "invalid-api-key") {
      return { ok: false, warning: emitWarning(opts, `releaseUpdate(${cleanVersion}): LINEAR_API_KEY invalid`) };
    }
    return { ok: true, skipped: true, reason: client.reason };
  }
  const nowMs = opts.nowMs ?? Date.now();
  try {
    const rawIssues = Array.isArray(opts.issues) ? opts.issues : [];
    const enrichedIssues = [];
    const discoveredProjectIds = [];
    for (const item of rawIssues) {
      if (typeof item === "object" && item?.identifier && item?.url) {
        enrichedIssues.push(item);
        if (item.project?.id) discoveredProjectIds.push(item.project.id);
        continue;
      }
      const key = typeof item === "string" ? (extractIssueKey(item) || item.trim().toUpperCase()) : item?.identifier;
      if (!key || !ISSUE_KEY_EXACT_RE.test(key)) continue;
      try {
        const res = await client.request(ISSUE_QUERY, { id: key });
        const found = res?.issue;
        if (found) {
          enrichedIssues.push({ identifier: found.identifier, title: found.title, url: found.url, project: found.project });
          if (found.project?.id) discoveredProjectIds.push(found.project.id);
        } else {
          enrichedIssues.push({ identifier: key, url: null });
        }
      } catch {
        enrichedIssues.push({ identifier: key, url: null });
      }
    }

    // Resolve target project(s) without hardcoding any Mono project or team.
    let targetProjectId = opts.projectId ?? null;
    if (!targetProjectId && opts.releaseIssue && ISSUE_KEY_EXACT_RE.test(String(opts.releaseIssue))) {
      const rel = await client.request(ISSUE_QUERY, { id: String(opts.releaseIssue).toUpperCase() });
      if (rel?.issue?.project?.id) targetProjectId = rel.issue.project.id;
    }
    if (!targetProjectId && discoveredProjectIds.length > 0) {
      // Pick the most frequent project among the release's issues.
      const counts = new Map();
      for (const id of discoveredProjectIds) counts.set(id, (counts.get(id) ?? 0) + 1);
      targetProjectId = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }
    if (!targetProjectId) {
      const scope = resolveTeamScope(opts);
      if (scope) {
        const projects = await fetchTeamProjects(client, scope);
        const active = projects
          .filter((p) => !CLOSED_PROJECT_TYPES.has(projectStatusType(p)))
          .sort((a, b) => (Date.parse(b.updatedAt || "") || 0) - (Date.parse(a.updatedAt || "") || 0));
        targetProjectId = (active[0] ?? projects[0])?.id ?? null;
      }
    }
    if (!targetProjectId) {
      return { ok: true, skipped: true, reason: "no-target-project", version: cleanVersion };
    }

    const projData = await client.request(PROJECT_QUERY, { id: targetProjectId });
    const project = projData?.project;
    if (!project) return { ok: true, skipped: true, reason: "project-not-found", version: cleanVersion };

    const existingUpdates = projectUpdatesList(project);
    if (hasReleaseUpdateAlready(existingUpdates, cleanVersion)) {
      return { ok: true, skipped: true, reason: "already-posted", projectId: project.id, version: cleanVersion };
    }

    const body = formatReleaseUpdateBody({ version: cleanVersion, issues: enrichedIssues, dateMs: nowMs });
    const res = await client.request(PROJECT_UPDATE_CREATE_MUTATION, {
      input: { projectId: project.id, body, health: "onTrack" },
    });
    return {
      ok: true,
      version: cleanVersion,
      projectId: project.id,
      issues: enrichedIssues.map((i) => i.identifier),
      projectUpdateId: res?.projectUpdateCreate?.projectUpdate?.id ?? null,
      body,
    };
  } catch (err) {
    return {
      ok: false,
      version: cleanVersion,
      warning: emitWarning(opts, `releaseUpdate(${cleanVersion}) failed`, err, [client.apiKey, client.cleanKey]),
    };
  }
}

export async function setDates(targetOrOpts, maybeOpts = {}) {
  const opts = typeof targetOrOpts === "string"
    ? {
      ...maybeOpts,
      ...(ISSUE_KEY_EXACT_RE.test(targetOrOpts.trim()) ? { issueKey: targetOrOpts } : { projectId: targetOrOpts }),
    }
    : { ...(targetOrOpts ?? {}) };
  const client = createLinearClient(opts);
  if (!client.configured) {
    if (client.reason === "invalid-api-key") {
      return { ok: false, warning: emitWarning(opts, "setDates: LINEAR_API_KEY invalid") };
    }
    return { ok: true, skipped: true, reason: client.reason };
  }
  const nowMs = opts.nowMs ?? Date.now();
  const todayIso = formatDateIso(nowMs);
  try {
    const updated = {};
    let projectId = opts.projectId ?? null;
    let extraDueDates = [];

    if (opts.issueKey && ISSUE_KEY_EXACT_RE.test(String(opts.issueKey).trim())) {
      const key = String(opts.issueKey).trim().toUpperCase();
      const data = await client.request(ISSUE_QUERY, { id: key });
      const issue = data?.issue;
      if (issue) {
        if (!projectId && issue.project?.id) projectId = issue.project.id;
        const desiredDue = opts.dueDate
          ? formatDateIso(opts.dueDate)
          : (!issue.dueDate || opts.force
            ? addDaysIso(todayIso, estimateDays({ estimate: issue.estimate, sizeForecast: opts.sizeForecast }))
            : issue.dueDate);
        if (desiredDue && desiredDue !== issue.dueDate && !CLOSED_ISSUE_TYPES.has(issue.state?.type)) {
          await client.request(ISSUE_UPDATE_MUTATION, { id: issue.id, input: { dueDate: desiredDue } });
          updated.issueDueDate = desiredDue;
        }
        if (desiredDue) extraDueDates.push(desiredDue);
      }
    }

    if (projectId) {
      const projData = await client.request(PROJECT_QUERY, { id: projectId });
      const project = projData?.project;
      if (project) {
        const projInput = {};
        const desiredStart = opts.startDate
          ? formatDateIso(opts.startDate)
          : (project.startDate || (projectStatusType(project) === "started" || opts.ensureStart ? todayIso : null));
        if (desiredStart && desiredStart !== project.startDate && (opts.startDate || !project.startDate)) {
          projInput.startDate = desiredStart;
          updated.projectStartDate = desiredStart;
        }
        const computedTarget = opts.targetDate
          ? formatDateIso(opts.targetDate)
          : computeProjectTargetDate({ ...project, startDate: desiredStart || project.startDate }, { extraIssueDueDates: extraDueDates, nowMs });
        const shouldSetTarget = Boolean(
          computedTarget &&
          computedTarget !== project.targetDate &&
          (opts.targetDate || opts.force || !project.targetDate || (opts.recalculate && computedTarget > project.targetDate)),
        );
        if (shouldSetTarget) {
          projInput.targetDate = computedTarget;
          updated.projectTargetDate = computedTarget;
        }
        if (Object.keys(projInput).length > 0) {
          await client.request(PROJECT_UPDATE_MUTATION, { id: project.id, input: projInput });
        }
      }
    }

    return { ok: true, updated, skipped: Object.keys(updated).length === 0 };
  } catch (err) {
    return {
      ok: false,
      warning: emitWarning(opts, "setDates failed", err, [client.apiKey, client.cleanKey]),
    };
  }
}

// ---- Reconcile state & awake-time cadence -------------------------------------------------

export function reconcileStateFile(root) {
  return path.join(root, "linear-reconcile.json");
}

export function readReconcileState(root) {
  if (!root || !isDir(root)) return { schemaVersion: 1, lastRunAt: null, lastSummary: null, lastCounts: null };
  const raw = readJsonSafe(reconcileStateFile(root));
  if (!raw || typeof raw !== "object") return { schemaVersion: 1, lastRunAt: null, lastSummary: null, lastCounts: null };
  return {
    schemaVersion: 1,
    lastRunAt: typeof raw.lastRunAt === "string" && Number.isFinite(Date.parse(raw.lastRunAt)) ? raw.lastRunAt : null,
    lastSummary: typeof raw.lastSummary === "string" ? raw.lastSummary : null,
    lastCounts: raw.lastCounts && typeof raw.lastCounts === "object" ? raw.lastCounts : null,
  };
}

export function writeReconcileState(root, state) {
  if (!root || !isDir(root)) return;
  try {
    atomicJson(reconcileStateFile(root), {
      schemaVersion: 1,
      lastRunAt: state.lastRunAt ?? null,
      lastSummary: state.lastSummary ?? null,
      lastCounts: state.lastCounts ?? null,
    });
  } catch {}
}

export function isReconcileDue(state, nowMs = Date.now(), intervalSec = DEFAULT_RECONCILE_INTERVAL_SEC, getPower = powerEvents) {
  const lastMs = Date.parse(state?.lastRunAt ?? "");
  if (!Number.isFinite(lastMs)) return true;
  const intervalMs = Math.max(1, Number(intervalSec) || DEFAULT_RECONCILE_INTERVAL_SEC) * 1000;
  if (nowMs - lastMs < intervalMs) return false;
  const events = typeof getPower === "function" ? getPower() : getPower;
  return awakeWindow(lastMs, nowMs, events).ms >= intervalMs;
}

function isLiveWorkerEntry(entry, { kill = process.kill, readEpoch = processStartEpoch, readStart = processStart, readBoot = currentBootUuid } = {}) {
  if (!entry || !Number.isInteger(entry.pid) || entry.pid <= 0) return false;
  if (typeof entry.bootUuid === "string" && BOOT_UUID_RE.test(entry.bootUuid)) {
    const current = readBoot();
    if (typeof current === "string" && BOOT_UUID_RE.test(current) && entry.bootUuid !== current) return false;
  }
  try { kill(entry.pid, 0); }
  catch (err) { if (err.code !== "EPERM") return false; }
  if (Number.isFinite(entry.procStartEpoch)) {
    const actual = readEpoch(entry.pid);
    if (Number.isFinite(actual)) return actual === entry.procStartEpoch;
  } else if (typeof entry.procStart === "string" && entry.procStart.trim()) {
    const actual = readStart(entry.pid);
    if (actual && actual !== entry.procStart) return false;
  }
  return true;
}

function scanLocalAttempts(root) {
  const registry = (root && isDir(root) ? readJsonSafe(path.join(root, "workers.json")) : null) ?? {};
  const issueByBranch = new Map();
  const lastActivityMs = new Map();
  const bump = (key, ms) => {
    if (!key || !Number.isFinite(ms)) return;
    const upper = key.toUpperCase();
    if (!lastActivityMs.has(upper) || ms > lastActivityMs.get(upper)) lastActivityMs.set(upper, ms);
  };
  for (const [key, entry] of Object.entries(registry)) {
    const upper = extractIssueKey(key);
    if (!upper || !entry || typeof entry !== "object") continue;
    if (typeof entry.branch === "string" && entry.branch) issueByBranch.set(entry.branch, upper);
    bump(upper, Date.parse(entry.last_activity_at || ""));
    bump(upper, Date.parse(entry.spawned_at || ""));
  }
  if (root && isDir(root)) {
    const dispatchDir = path.join(root, "dispatch");
    if (isDir(dispatchDir)) {
      for (const entry of fs.readdirSync(dispatchDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const m = /^([A-Z][A-Z0-9]{0,9}-[1-9][0-9]*)-a[1-9][0-9]*$/i.exec(entry.name);
        if (!m) continue;
        const upper = m[1].toUpperCase();
        const pins = readJsonSafe(path.join(dispatchDir, entry.name, "pins.json"));
        if (typeof pins?.branch === "string" && pins.branch) issueByBranch.set(pins.branch, upper);
      }
    }
    const ledgerPath = path.join(root, "ledger.md");
    if (fs.existsSync(ledgerPath)) {
      try {
        for (const line of fs.readFileSync(ledgerPath, "utf8").split("\n")) {
          const m = /^-\s+(\d{4}-\d{2}-\d{2}T\S+)\s+(.*)$/.exec(line);
          if (!m) continue;
          const ms = Date.parse(m[1]);
          const key = extractIssueKey(m[2]);
          if (key) bump(key, ms);
        }
      } catch {}
    }
  }
  return { registry, issueByBranch, lastActivityMs };
}

function appendReconcileLedger(root, logLine, nowMs) {
  if (!root || !isDir(root)) return;
  try {
    const file = path.join(root, "ledger.md");
    const fd = fs.openSync(file, "a", 0o600);
    try {
      fs.writeSync(fd, `- ${new Date(nowMs).toISOString()} LINEAR_RECONCILE ${logLine}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
}

// Daily reconcile pass (no model; writes Linear only; never stops workers).
//   1. Merged PRs whose issue is not Done -> Done
//   2. In Progress issues with no live attempt for >24h -> one comment and keep status
//   3. Projects whose issues are all closed -> Completed with a final update
//   4. Projects without target date -> set from issue due dates or start date + estimate
//   5. Projects with moved issues and no update for >24h -> post a short update
export async function reconcile(opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const todayIso = formatDateIso(nowMs);
  const staleMs = (opts.staleHours ?? STALE_IN_PROGRESS_HOURS) * 3600_000;
  const quietMs = (opts.updateQuietHours ?? PROJECT_UPDATE_QUIET_HOURS) * 3600_000;
  const lookbackDays = opts.mergedWindowDays ?? MERGED_PR_LOOKBACK_DAYS;
  const counts = { done: 0, stale: 0, updates: 0, dates: 0, completed: 0 };
  const actions = [];
  const warnings = [];

  const finish = ({ ok, skipped = false, reason = null }) => {
    const logLine = `linear-sync reconcile (${formatDateRu(nowMs)}): done=${counts.done} stale=${counts.stale} updates=${counts.updates} dates=${counts.dates} completed=${counts.completed} warnings=${warnings.length}`;
    if (!skipped && opts.root && opts.writeLedger !== false) {
      appendReconcileLedger(opts.root, logLine, nowMs);
    }
    if (!skipped && opts.root && opts.persistState !== false) {
      writeReconcileState(opts.root, { lastRunAt: new Date(nowMs).toISOString(), lastSummary: logLine, lastCounts: counts });
    }
    return {
      ok,
      ...(skipped ? { skipped: true, reason } : {}),
      ...(warnings.length ? { warning: warnings[0] } : {}),
      counts,
      actions,
      warnings,
      logLine,
    };
  };

  const client = createLinearClient(opts);
  if (!client.configured) {
    if (client.reason === "invalid-api-key") {
      warnings.push(emitWarning(opts, "reconcile: LINEAR_API_KEY invalid"));
      return finish({ ok: false });
    }
    return finish({ ok: true, skipped: true, reason: client.reason });
  }

  const scope = resolveTeamScope(opts);
  if (!scope) {
    warnings.push(emitWarning(opts, "reconcile: team scope not resolved from config or root"));
    return finish({ ok: false });
  }

  try {
    const [teamIssues, teamProjects, projectStatuses] = await Promise.all([
      fetchTeamIssues(client, scope),
      fetchTeamProjects(client, scope),
      fetchProjectStatuses(client),
    ]);

    const issuesByKey = new Map();
    for (const issue of teamIssues) {
      if (issue?.identifier) issuesByKey.set(issue.identifier.toUpperCase(), issue);
    }
    const local = scanLocalAttempts(opts.root);
    const workerCheck = opts.isLiveWorker ?? isLiveWorkerEntry;

    // Track in-memory updates so project checks see issues closed in step 1.
    const movedIssuesInPass = new Set();

    // 1. Merged PRs whose issue is not Done -> Done
    const repos = resolveGithubRepos(opts);
    const ghJson = opts.ghJson ?? defaultGhJson;
    const sinceMs = nowMs - lookbackDays * 86_400_000;
    for (const repo of repos) {
      let mergedPrs = [];
      try {
        mergedPrs = fetchMergedPrs(repo, sinceMs, nowMs, ghJson);
      } catch (err) {
        warnings.push(emitWarning(opts, `reconcile: gh merged PRs unavailable for ${repo}`, err));
        continue;
      }
      for (const pr of mergedPrs) {
        const key = local.issueByBranch.get(pr.headRefName)
          || extractIssueKey(pr.headRefName)
          || extractIssueKey(pr.title);
        if (!key) continue;
        const issue = issuesByKey.get(key.toUpperCase());
        if (!issue) continue;
        if (CLOSED_ISSUE_TYPES.has(issue.state?.type)) continue;
        const doneState = pickIssueState(issue.team?.states?.nodes, "done");
        if (!doneState || doneState.id === issue.state?.id) continue;
        try {
          await client.request(ISSUE_UPDATE_MUTATION, { id: issue.id, input: { stateId: doneState.id } });
          issue.state = { id: doneState.id, name: doneState.name, type: "completed" };
          issue.completedAt = pr.mergedAt || new Date(nowMs).toISOString();
          issue.updatedAt = new Date(nowMs).toISOString();
          movedIssuesInPass.add(issue.identifier.toUpperCase());
          counts.done += 1;
          actions.push({ kind: "done", issueKey: issue.identifier });
        } catch (err) {
          warnings.push(emitWarning(opts, `reconcile: failed to mark ${issue.identifier} Done`, err, [client.apiKey, client.cleanKey]));
        }
      }
    }

    // 2. In Progress issues with no live attempt for >24h -> one comment and keep status
    for (const issue of teamIssues) {
      if (issue?.state?.type !== "started") continue;
      if (REVIEW_STATE_NAME_RE.test(issue.state?.name ?? "")) continue;
      const key = issue.identifier.toUpperCase();
      const entry = local.registry[key] ?? local.registry[issue.identifier] ?? null;
      if (entry && workerCheck(entry)) continue;
      const localAct = local.lastActivityMs.get(key) ?? 0;
      const startedMs = Date.parse(issue.startedAt || "") || 0;
      const updatedMs = Date.parse(issue.updatedAt || "") || 0;
      const createdMs = Date.parse(issue.createdAt || "") || 0;
      const lastActivity = Math.max(localAct, startedMs, updatedMs, createdMs);
      if (!lastActivity || nowMs - lastActivity < staleMs) continue;
      const comments = Array.isArray(issue.comments?.nodes) ? issue.comments.nodes : [];
      const alreadyNoted = comments.some((c) => {
        const body = String(c?.body ?? "");
        const cMs = Date.parse(c?.createdAt || "") || 0;
        return (body.includes(STALE_COMMENT_MARKER) || /без активной попытки/i.test(body)) && cMs >= localAct;
      });
      if (alreadyNoted) continue;
      try {
        const body = `Задача в работе больше 24 часов без активной попытки (${formatDateRu(nowMs)}). Статус сохранён: проверь, нужно ли продолжить или снять задачу.\n${STALE_COMMENT_MARKER}`;
        await client.request(COMMENT_CREATE_MUTATION, { input: { issueId: issue.id, body } });
        counts.stale += 1;
        actions.push({ kind: "stale", issueKey: issue.identifier });
      } catch (err) {
        warnings.push(emitWarning(opts, `reconcile: failed to comment stale issue ${issue.identifier}`, err, [client.apiKey, client.cleanKey]));
      }
    }

    // Propagate step-1 Done updates into each project's issue list.
    for (const project of teamProjects) {
      const pIssues = projectIssuesList(project);
      for (const item of pIssues) {
        const upper = item?.identifier?.toUpperCase();
        if (upper && movedIssuesInPass.has(upper)) {
          const fresh = issuesByKey.get(upper);
          if (fresh) {
            item.state = fresh.state;
            item.completedAt = fresh.completedAt;
            item.updatedAt = fresh.updatedAt;
          }
        }
      }
    }

    const completedProjectIds = new Set();

    // 3. Projects whose issues are all closed -> Completed with a final update
    for (const project of teamProjects) {
      if (CLOSED_PROJECT_TYPES.has(projectStatusType(project))) continue;
      const pIssues = projectIssuesList(project);
      if (pIssues.length === 0) continue;
      const allClosed = pIssues.every((i) => CLOSED_ISSUE_TYPES.has(i?.state?.type));
      if (!allClosed) continue;
      const res = await projectCompleted({
        ...opts,
        project,
        projectId: project.id,
        projectStatuses,
        nowMs,
      });
      if (res.ok === false) {
        warnings.push(res.warning);
      } else if (!res.skipped) {
        completedProjectIds.add(project.id);
        counts.completed += 1;
        actions.push({ kind: "completed", projectId: project.id, projectName: project.name });
      }
    }

    // 4. Projects without target date -> set from issue due dates or start date + estimate
    for (const project of teamProjects) {
      if (completedProjectIds.has(project.id) || CLOSED_PROJECT_TYPES.has(projectStatusType(project))) continue;
      if (project.targetDate) continue;
      const targetDate = computeProjectTargetDate(project, { nowMs });
      if (!targetDate) continue;
      const input = { targetDate };
      const pIssues = projectIssuesList(project);
      if (!project.startDate && (projectStatusType(project) === "started" || pIssues.some((i) => i?.startedAt || i?.state?.type === "started" || i?.state?.type === "completed"))) {
        input.startDate = todayIso;
      }
      try {
        await client.request(PROJECT_UPDATE_MUTATION, { id: project.id, input });
        project.targetDate = targetDate;
        counts.dates += 1;
        actions.push({ kind: "targetDate", projectId: project.id, targetDate });
      } catch (err) {
        warnings.push(emitWarning(opts, `reconcile: failed to set targetDate on project ${project.name}`, err, [client.apiKey, client.cleanKey]));
      }
    }

    // 5. Projects with moved issues and no update for >24h -> post a short update
    for (const project of teamProjects) {
      if (completedProjectIds.has(project.id) || CLOSED_PROJECT_TYPES.has(projectStatusType(project))) continue;
      const pIssues = projectIssuesList(project);
      if (pIssues.length === 0) continue;
      const updates = projectUpdatesList(project);
      const lastUpdateMs = updates.reduce((max, u) => {
        const ms = Date.parse(u?.createdAt || "") || 0;
        return ms > max ? ms : max;
      }, 0);
      if (lastUpdateMs > 0 && nowMs - lastUpdateMs < quietMs) continue;
      if (lastUpdateMs === 0) {
        const earliestMoveMs = pIssues.reduce((min, i) => {
          const ms = Date.parse(i?.startedAt || i?.completedAt || i?.updatedAt || "") || Infinity;
          return ms < min ? ms : min;
        }, Infinity);
        const startRef = Date.parse(project.startDate ? `${project.startDate}T00:00:00Z` : "") || Infinity;
        const createdRef = Date.parse(project.createdAt || "") || Infinity;
        const projectAgeRef = Math.min(startRef, createdRef, earliestMoveMs);
        if (Number.isFinite(projectAgeRef) && nowMs - projectAgeRef < quietMs) continue;
      }
      const hasMovedIssue = pIssues.some((i) => {
        const type = i?.state?.type;
        if (!["started", "completed", "canceled", "duplicate"].includes(type) && !i?.startedAt && !i?.completedAt) {
          return false;
        }
        const moveMs = Math.max(
          Date.parse(i?.completedAt || "") || 0,
          Date.parse(i?.startedAt || "") || 0,
          Date.parse(i?.canceledAt || "") || 0,
          Date.parse(i?.updatedAt || "") || 0,
        );
        return moveMs > lastUpdateMs;
      });
      if (!hasMovedIssue) continue;

      const doneCount = pIssues.filter((i) => i?.state?.type === "completed").length;
      const inProgressCount = pIssues.filter((i) => i?.state?.type === "started").length;
      const openIssues = pIssues.filter((i) => !CLOSED_ISSUE_TYPES.has(i?.state?.type));
      const nextIssue = openIssues.find((i) => i?.state?.type === "started") ?? openIssues[0] ?? null;
      const isOverdue = Boolean(project.targetDate && project.targetDate < todayIso);

      const summary = doneCount > 0
        ? `Выполнено задач: ${doneCount}, в работе: ${inProgressCount}, открыто: ${openIssues.length}`
        : `В работе задач: ${inProgressCount}, всего открыто: ${openIssues.length}`;
      const body = formatProjectUpdateBody({
        title: `${sanitizeProductText(project.name)}: прогресс по задачам`,
        summary,
        next: nextIssue?.title ? sanitizeProductText(nextIssue.title) : null,
        issueKey: nextIssue?.identifier ?? null,
        issueUrl: nextIssue?.url ?? null,
        stateOnly: true,
      });
      try {
        await client.request(PROJECT_UPDATE_CREATE_MUTATION, {
          input: { projectId: project.id, body, health: isOverdue ? "atRisk" : "onTrack" },
        });
        counts.updates += 1;
        actions.push({ kind: "update", projectId: project.id, projectName: project.name });
      } catch (err) {
        warnings.push(emitWarning(opts, `reconcile: failed to post update for project ${project.name}`, err, [client.apiKey, client.cleanKey]));
      }
    }

    return finish({ ok: warnings.length === 0 });
  } catch (err) {
    warnings.push(emitWarning(opts, "reconcile failed", err, [client.apiKey, client.cleanKey]));
    return finish({ ok: false });
  }
}

// ---- CLI ----------------------------------------------------------------------------------

const USAGE = `Usage: node scripts/linear-sync.mjs <command> [flags]
  issue-started   --issue KEY [--root DIR] [--config FILE] [--size XS|S|M|L|XL] [--due-date YYYY-MM-DD]
  issue-in-review --issue KEY
  issue-merged    --issue KEY [--summary TEXT] [--next TEXT]
  issue-canceled  --issue KEY --reason TEXT
  project-update  --project ID --summary TEXT [--next TEXT] [--issue KEY] [--health onTrack|atRisk|offTrack]
  project-completed --project ID [--summary TEXT] [--issue KEY]
  release-update  --version VER [--issues KEY1,KEY2] [--project ID] [--root DIR] [--config FILE]
  set-dates       [--issue KEY] [--project ID] [--due-date YYYY-MM-DD] [--start-date YYYY-MM-DD] [--target-date YYYY-MM-DD]
  reconcile       --root DIR [--config FILE] [--repo OWNER/REPO] [--team-key KEY]
All Linear failures log a warning only and never block work.`;

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") return { help: true };
  const opts = { command, repos: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    if (flag === "--help" || flag === "-h") return { help: true };
    const next = () => {
      if (i + 1 >= rest.length) throw new Error(`${flag} requires a value`);
      return rest[++i];
    };
    if (flag === "--issue") opts.issueKey = next();
    else if (flag === "--project") opts.projectId = next();
    else if (flag === "--root") opts.root = path.resolve(next());
    else if (flag === "--config") opts.configPath = path.resolve(next());
    else if (flag === "--repo") opts.repos.push(next());
    else if (flag === "--team-key") opts.teamKey = next();
    else if (flag === "--summary") opts.summary = next();
    else if (flag === "--next") opts.next = next();
    else if (flag === "--reason") opts.reason = next();
    else if (flag === "--health") opts.health = next();
    else if (flag === "--version") opts.version = next();
    else if (flag === "--issues") opts.issues = next().split(",").map((s) => s.trim()).filter(Boolean);
    else if (flag === "--size") opts.sizeForecast = next();
    else if (flag === "--due-date") opts.dueDate = next();
    else if (flag === "--start-date") opts.startDate = next();
    else if (flag === "--target-date") opts.targetDate = next();
    else throw new Error(`unknown argument: ${flag}`);
  }
  return opts;
}

async function runCli(argv) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    console.log(USAGE);
    return;
  }
  let res;
  if (opts.command === "issue-started") res = await issueStarted(opts);
  else if (opts.command === "issue-in-review") res = await issueInReview(opts);
  else if (opts.command === "issue-merged") res = await issueMerged(opts);
  else if (opts.command === "issue-canceled") res = await issueCanceled(opts);
  else if (opts.command === "project-update") res = await projectUpdate(opts);
  else if (opts.command === "project-completed") res = await projectCompleted(opts);
  else if (opts.command === "release-update") res = await releaseUpdate(opts);
  else if (opts.command === "set-dates") res = await setDates(opts);
  else if (opts.command === "reconcile") res = await reconcile(opts);
  else throw new Error(`unknown command: ${opts.command}`);
  console.log(JSON.stringify(res));
}

if (isMain(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(`linear-sync: ${err.message}`);
    process.exitCode = 1;
  });
}

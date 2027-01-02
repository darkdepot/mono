#!/usr/bin/env node
// Read-only agent speed report for Mono:
//   1. Preparation (per project): owner consent (mono-idea: approved) -> ready package (skips no-consent and owner-led).
//   2. Execution (per task): handed to worker (DISPATCHED or Linear Issue.startedAt) -> GitHub PR merged.
// Never computes total package duration. Read-only, generous timeouts.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { currentProduct, folderProduct, productFolder, sameProduct } from "./mono-home.mjs";
import { withWorkingGitPath } from "./os-tools.mjs";
import { CONFIG_FILES } from "./settings.mjs";

const DEFAULT_TIMEOUT_MS = 120_000;
const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const PROJECT_KEY_RE = /^P-[A-Z][A-Z0-9]*-[1-9][0-9]*$/i;
const PROJECT_OR_INIT_PREFIX_RE = /\b(?:P-[A-Za-z][A-Za-z0-9]*-[1-9][0-9]*|I-[1-9][0-9]*)\b/gi;
const ISSUE_KEY_RE = /(?:^|[^A-Za-z0-9])([A-Za-z][A-Za-z0-9]{0,9}-[1-9][0-9]*)(?![A-Za-z0-9])/;
const LEDGER_LINE_RE = /^[-*]?\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))\s+(.*)$/i;
const DISPATCHED_RE = /\bDISPATCHED\s+([A-Za-z][A-Za-z0-9]{0,9}-[1-9][0-9]*)\b/i;
const PROJECT_GQL_FIELDS = "id slugId name url teams(first: 20) { nodes { id key name } } comments(first: 100) { nodes { id createdAt body } } issues(first: 100) { nodes { identifier title startedAt } }";

export const OWNER_GOALS = Object.freeze({ preparationMin: 30, taskMin: 30 });

function usage(exitCode = 2) {
  console.error("Usage: node scripts/speed-report.mjs --root <dir> --repo <owner/repo> --since <YYYY-MM-DD|ISO> [--until <date|ISO>] [--project <P-KEY|UUID|slugId|name>] [--linear-json <file>] [--json]");
  process.exit(exitCode);
}

export function parseUtcBound(value, isEnd = false) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`missing UTC ${isEnd ? "--until" : "--since"} bound`);
  const raw = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const iso = `${raw}T${isEnd ? "23:59:59.999" : "00:00:00.000"}Z`;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms) || !new Date(ms).toISOString().startsWith(`${raw}T`)) {
      throw new Error(`invalid UTC date: ${value}`);
    }
    return { iso: new Date(ms).toISOString(), ms };
  }
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(raw)) {
    throw new Error(`timestamp must include timezone (Z or offset): ${value}`);
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throw new Error(`invalid UTC timestamp: ${value}`);
  return { iso: new Date(ms).toISOString(), ms };
}

export function parseArgs(argv) {
  const options = { json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a value`);
      return argv[++i];
    };
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      return options;
    } else if (arg === "--root") {
      options.root = path.resolve(next());
    } else if (arg === "--repo") {
      options.repo = next().trim();
    } else if (arg === "--since") {
      options.since = next().trim();
    } else if (arg === "--until") {
      options.until = next().trim();
    } else if (arg === "--project") {
      options.project = next().trim();
    } else if (arg === "--linear-json") {
      options.linearJson = path.resolve(next());
    } else if (arg === "--json") {
      options.json = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!options.root && !options.linearJson) throw new Error("--root is required");
  if (!options.repo || !REPO_RE.test(options.repo)) throw new Error("--repo must be <owner/repo>");
  if (!options.since) throw new Error("--since is required");
  return options;
}

const round1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "нет данных";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} с`;
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return s === 0 ? `${m} мин` : `${m} мин ${s} с`;
  }
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return m === 0 ? `${h} ч` : `${h} ч ${m} мин`;
}

function summarizeDurations(items, labelOf) {
  const valid = items.filter((item) => Number.isFinite(item.durationMs) && item.durationMs >= 0);
  const unmeasured = items.length - valid.length;
  if (!valid.length) {
    return { n: 0, unmeasured, medianMs: null, medianMin: null, maxMs: null, maxMin: null, longest: null };
  }
  const sorted = [...valid].sort((a, b) => a.durationMs - b.durationMs);
  const mid = Math.floor(sorted.length / 2);
  const medianMs = sorted.length % 2 === 1
    ? sorted[mid].durationMs
    : (sorted[mid - 1].durationMs + sorted[mid].durationMs) / 2;
  const maxItem = sorted.at(-1);
  return {
    n: sorted.length,
    unmeasured,
    medianMs: Math.round(medianMs),
    medianMin: round1(medianMs / 60_000),
    maxMs: maxItem.durationMs,
    maxMin: round1(maxItem.durationMs / 60_000),
    longest: labelOf(maxItem),
  };
}

export function extractIssueKeys(text) {
  const cleaned = String(text ?? "").replace(PROJECT_OR_INIT_PREFIX_RE, " ");
  return [...new Set([...cleaned.matchAll(new RegExp(ISSUE_KEY_RE, "gi"))].map(m => m[1].toUpperCase()))];
}
export const extractIssueKey = text => extractIssueKeys(text)[0] ?? null;

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function isDirectory(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

export function parseLedger(ledgerPath) {
  const dispatches = new Map();
  if (!isFile(ledgerPath)) return { dispatches };
  for (const line of fs.readFileSync(ledgerPath, "utf8").split("\n")) {
    const m = LEDGER_LINE_RE.exec(line);
    if (!m) continue;
    const ms = Date.parse(m[1]);
    if (!Number.isFinite(ms)) continue;
    const dm = DISPATCHED_RE.exec(m[2]);
    if (dm) {
      const key = dm[1].toUpperCase();
      if (!dispatches.has(key) || ms < dispatches.get(key)) dispatches.set(key, ms);
    }
  }
  return { dispatches };
}

function walkBounded(dir, maxDepth, predicate, out = [], depth = 0) {
  if (depth > maxDepth || !isDirectory(dir)) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== ".git") walkBounded(full, maxDepth, predicate, out, depth + 1);
    } else if (entry.isFile() && predicate(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export function scanOrchestratorRoot(rootDir) {
  const { dispatches } = parseLedger(path.join(rootDir, "ledger.md"));
  const issueByBranch = new Map();
  const localProjectComments = new Map();

  const dispatchDir = path.join(rootDir, "dispatch");
  if (isDirectory(dispatchDir)) {
    for (const entry of fs.readdirSync(dispatchDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const m = /^([A-Za-z][A-Za-z0-9]{0,9}-[1-9][0-9]*)-a[1-9][0-9]*$/i.exec(entry.name);
      if (!m) continue;
      const key = m[1].toUpperCase();
      const pins = readJsonSafe(path.join(dispatchDir, entry.name, "pins.json"));
      if (typeof pins?.branch === "string" && pins.branch) issueByBranch.set(pins.branch, key);
      if (dispatches.has(key)) {
        const sp = readJsonSafe(path.join(dispatchDir, entry.name, "spawn.json"));
        const ts = Date.parse(sp?.spawned_at || sp?.timestamp || "");
        if (Number.isFinite(ts) && ts < dispatches.get(key)) dispatches.set(key, ts);
      }
    }
  }

  const workers = readJsonSafe(path.join(rootDir, "workers.json"));
  if (workers && typeof workers === "object") {
    for (const [key, entry] of Object.entries(workers)) {
      const normalized = extractIssueKey(key);
      if (!normalized || !entry || typeof entry !== "object") continue;
      if (typeof entry.branch === "string" && entry.branch) issueByBranch.set(entry.branch, normalized);
      if (dispatches.has(normalized)) {
        for (const field of [entry.spawned_at, entry.startedAt]) {
          const ts = Date.parse(field || "");
          if (Number.isFinite(ts) && ts < dispatches.get(normalized)) dispatches.set(normalized, ts);
        }
      }
    }
  }

  for (const sub of ["dispatch-src", "dispatch", "snapshots"]) {
    for (const file of walkBounded(path.join(rootDir, sub), 4, (name) => name === "idea-records.json")) {
      const data = readJsonSafe(file);
      for (const c of Array.isArray(data?.comments) ? data.comments : []) {
        const body = String(c?.body || "");
        const pm = /\bproject=([0-9a-f-]{36})\b/i.exec(body);
        if (!pm || !c?.createdAt) continue;
        const pid = pm[1].toLowerCase();
        if (!localProjectComments.has(pid)) localProjectComments.set(pid, new Map());
        localProjectComments.get(pid).set(c.id || `${c.createdAt}:${body.slice(0, 48)}`, {
          id: c.id || null, createdAt: c.createdAt, body,
        });
      }
    }
  }

  return { dispatches, issueByBranch, localProjectComments };
}

export function normalizeLinearApiKey(apiKey) {
  if (typeof apiKey !== "string") return null;
  const trimmed = apiKey.trim();
  if (!trimmed) return null;
  return /^(?:Bearer )?[\x21-\x7e]+$/.test(trimmed) ? trimmed : null;
}

function formatSafeLinearError(err, ...secrets) {
  const raw = String(err?.message || "");
  if (raw === "LINEAR_API_KEY invalid" || /\bheaders?\b|authorization|bearer|invalid header/i.test(raw)) {
    return "LINEAR_API_KEY invalid";
  }
  const sanitized = raw.replace(/[\r\n\x00-\x1f\x7f]+/g, " ").trim();
  for (const secret of secrets) {
    if (typeof secret !== "string") continue;
    const pieces = [
      secret,
      secret.trim(),
      secret.trim().replace(/^Bearer\s+/i, ""),
      ...secret.split(/[\r\n]+/).map((line) => line.trim()),
    ];
    for (const piece of pieces) {
      if (piece && piece.length >= 3 && sanitized.includes(piece)) {
        return "LINEAR_API_KEY invalid";
      }
    }
  }
  return sanitized || "Linear API request failed";
}

export function resolveProductTeam(rootDir, repo = null, dispatches = null) {
  if (!rootDir) return null;
  const absRoot = path.resolve(rootDir);
  const productName = folderProduct(absRoot);
  const repoLower = typeof repo === "string" && repo.trim() ? repo.trim().toLowerCase() : null;

  const pickBinding = (items, allowRepoFallback) => {
    if (!Array.isArray(items)) return null;
    const list = items
      .map((x) => (x && typeof x === "object" && x.binding ? x.binding : x))
      .filter((x) => x && typeof x === "object");
    if (repoLower) {
      const exact = list.find(
        (e) => sameProduct(e.product, productName) && typeof e.repository === "string" && e.repository.toLowerCase() === repoLower,
      );
      if (exact) return exact;
    }
    const byProduct = list.find((e) => sameProduct(e.product, productName));
    if (byProduct) return byProduct;
    if (allowRepoFallback && repoLower) {
      const repoMatches = list.filter((e) => typeof e.repository === "string" && e.repository.toLowerCase() === repoLower);
      if (repoMatches.length === 1) return repoMatches[0];
    }
    return null;
  };

  const toScope = (entry, source) => {
    if (!entry || typeof entry !== "object") return null;
    const teamKey = typeof entry.teamKey === "string" && entry.teamKey.trim() ? entry.teamKey.trim().toUpperCase() : null;
    const teamId = typeof entry.teamId === "string" && entry.teamId.trim() ? entry.teamId.trim().toLowerCase() : null;
    const rawName = entry.teamName || entry.linearTeam;
    const teamName = typeof rawName === "string" && rawName.trim() ? rawName.trim() : null;
    const projectIds = Array.isArray(entry.targets?.projectIds) && entry.targets.projectIds.length
      ? entry.targets.projectIds.map((id) => String(id).toLowerCase())
      : null;
    if (!teamKey && !teamId && !teamName && !projectIds) return null;
    return { product: currentProduct(entry.product) || productName, teamKey, teamId, teamName, projectIds, source };
  };

  for (const [rel, unwrap] of [
    [path.join("workbench", "products.json"), (d) => d],
    [path.join("workbench", "ready.json"), (d) => d?.products],
    [path.join("workbench", "owners.json"), (d) => d],
  ]) {
    const data = readJsonSafe(path.join(absRoot, rel));
    const scope = toScope(pickBinding(unwrap(data), true), rel);
    if (scope) return scope;
  }

  for (const rel of ["config.json", "orchestrator.json", ...CONFIG_FILES.map((name) => path.basename(name)), ...CONFIG_FILES]) {
    const scope = toScope(readJsonSafe(path.join(absRoot, rel)), rel);
    if (scope) return scope;
  }

  const siblingWb = path.join(productFolder(path.dirname(absRoot), "mono"), "workbench");
  if (isDirectory(siblingWb)) {
    for (const [name, unwrap] of [
      ["products.json", (d) => d],
      ["ready.json", (d) => d?.products],
      ["owners.json", (d) => d],
    ]) {
      const file = path.join(siblingWb, name);
      const data = readJsonSafe(file);
      const scope = toScope(pickBinding(unwrap(data), false), file);
      if (scope) return scope;
    }
  }

  if (dispatches && dispatches.size > 0) {
    const prefixes = new Set();
    for (const key of dispatches.keys()) {
      const m = /^([A-Z][A-Z0-9]{0,9})-[1-9][0-9]*$/.exec(key);
      if (m) prefixes.add(m[1]);
    }
    if (prefixes.size === 1) {
      return { product: productName, teamKey: [...prefixes][0], teamId: null, teamName: null, projectIds: null, source: "dispatches" };
    }
  }

  return null;
}

const listOf = (v) => (Array.isArray(v) ? v : Array.isArray(v?.nodes) ? v.nodes : Array.isArray(v?.items) ? v.items : []);

function normalizeIssue(item, fallbackProjectId = null) {
  if (!item || typeof item !== "object") return null;
  const identifier = extractIssueKey(item.identifier);
  if (!identifier) return null;
  const rawProjectId = item.project?.id || item.projectId || fallbackProjectId;
  return {
    identifier,
    title: item.title || "",
    startedAt: item.startedAt || null,
    projectId: rawProjectId ? String(rawProjectId).toLowerCase() : null,
  };
}

export function normalizeLinearData(raw) {
  const entities = Array.isArray(raw?.entities) ? raw.entities : [];
  const rawProjects = Array.isArray(raw)
    ? raw.filter((x) => x?.entityName !== "Issue" && x?.type !== "Issue")
    : Array.isArray(raw?.projects) ? raw.projects
      : Array.isArray(raw?.data?.projects?.nodes) ? raw.data.projects.nodes
        : raw?.data?.project && typeof raw.data.project === "object" ? [raw.data.project]
          : entities.filter((e) => e?.entityName === "Project" || e?.type === "Project" || (!e?.entityName && !e?.type && (e?.comments || e?.slugId)));

  const issues = [];
  const projects = [];
  for (const p of rawProjects) {
    if (!p || typeof p !== "object" || !p.id) continue;
    const id = String(p.id).toLowerCase();
    const comments = listOf(p.comments)
      .filter((c) => c?.createdAt && c?.body)
      .map((c) => ({ id: c.id || null, createdAt: c.createdAt, body: String(c.body) }));
    const rawTeams = listOf(p.teams).length ? listOf(p.teams) : (p.team && typeof p.team === "object" ? [p.team] : []);
    const teams = rawTeams.filter((t) => t && typeof t === "object").map((t) => ({
      id: t.id ? String(t.id).toLowerCase() : null,
      key: t.key ? String(t.key).toUpperCase() : null,
      name: t.name ? String(t.name) : null,
    }));
    if (!teams.length && (p.teamId || p.teamKey || p.teamName)) {
      teams.push({
        id: p.teamId ? String(p.teamId).toLowerCase() : null,
        key: p.teamKey ? String(p.teamKey).toUpperCase() : null,
        name: p.teamName ? String(p.teamName) : null,
      });
    }
    const projIssues = listOf(p.issues).map((i) => normalizeIssue(i, id)).filter(Boolean);
    issues.push(...projIssues);
    projects.push({
      id,
      identifier: p.identifier || p.slugId || id.slice(0, 8),
      hasIdentifier: Boolean(p.identifier),
      slugId: p.slugId || null,
      url: p.url || null,
      name: p.name || "",
      teams,
      comments,
      issues: projIssues,
    });
  }

  const extraIssues = [
    ...listOf(raw?.issues),
    ...listOf(raw?.data?.issues),
    ...entities.filter((e) => e?.entityName === "Issue" || e?.type === "Issue"),
    ...(Array.isArray(raw) ? raw.filter((x) => x?.entityName === "Issue" || x?.type === "Issue") : []),
  ];
  for (const item of extraIssues) {
    const norm = normalizeIssue(item);
    if (norm) issues.push(norm);
  }
  return { projects, issues };
}

export function filterLinearProjectsByTeam(projects, teamScope) {
  if (!teamScope) return projects;
  const targetProjectIds = Array.isArray(teamScope.projectIds) && teamScope.projectIds.length
    ? new Set(teamScope.projectIds.map((id) => String(id).toLowerCase()))
    : null;
  const targetKey = teamScope.teamKey ? String(teamScope.teamKey).toUpperCase() : null;
  const targetId = teamScope.teamId ? String(teamScope.teamId).toLowerCase() : null;
  const targetName = teamScope.teamName ? String(teamScope.teamName).toLowerCase() : null;
  return projects.filter((p) => {
    if (targetProjectIds && !targetProjectIds.has(String(p.id || "").toLowerCase())) return false;
    if (Array.isArray(p.teams) && p.teams.length > 0) {
      if (targetId && p.teams.some((t) => t.id)) {
        return p.teams.some((t) => t.id && t.id.toLowerCase() === targetId);
      }
      return p.teams.some((t) => (
        (targetKey && t.key && t.key.toUpperCase() === targetKey)
        || (targetName && t.name && t.name.toLowerCase() === targetName)
      ));
    }
    if (targetKey && typeof p.identifier === "string") {
      const m = /^P-([A-Z][A-Z0-9]*)-[1-9][0-9]*$/i.exec(p.identifier.trim());
      if (m) return m[1].toUpperCase() === targetKey;
    }
    return true;
  });
}

async function linearGraphql({
  query,
  variables = {},
  apiKey,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  apiUrl = LINEAR_GRAPHQL_URL,
}) {
  const cleanKey = normalizeLinearApiKey(apiKey);
  if (!cleanKey) throw new Error("LINEAR_API_KEY invalid");
  let resp;
  try {
    resp = await fetchImpl(apiUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: cleanKey },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(formatSafeLinearError(err, apiKey, cleanKey));
  }
  if (!resp.ok) throw new Error(`Linear API HTTP ${resp.status}`);
  const payload = await resp.json();
  if (payload?.errors?.length) {
    throw new Error(formatSafeLinearError(new Error(payload.errors.map((e) => e.message).join("; ")), apiKey, cleanKey));
  }
  return payload;
}

export async function fetchLinearProjectsApi(sinceIso, apiKey, fetchImpl = fetch, teamScope = null, projectSelector = null) {
  const cleanKey = normalizeLinearApiKey(apiKey);
  if (!cleanKey) throw new Error("LINEAR_API_KEY invalid");
  const scope = typeof teamScope === "string" ? { teamKey: teamScope.trim().toUpperCase() } : teamScope;
  if (!scope?.teamKey && !scope?.teamId && !scope?.teamName) throw new Error("Linear team filter required for --root");

  const trimmedSel = typeof projectSelector === "string" ? projectSelector.trim() : "";
  if (trimmedSel && PROJECT_KEY_RE.test(trimmedSel)) {
    const query = `query SpeedReportProject($id: String!) { project(id: $id) { ${PROJECT_GQL_FIELDS} } }`;
    const payload = await linearGraphql({ query, variables: { id: trimmedSel.toUpperCase() }, apiKey, fetchImpl });
    const projects = normalizeLinearData(payload).projects.map((p) => (
      p.hasIdentifier ? p : { ...p, identifier: trimmedSel.toUpperCase(), hasIdentifier: true }
    ));
    return filterLinearProjectsByTeam(projects, scope);
  }

  const variables = { since: sinceIso };
  let varDecl = "";
  let teamFilter = "";
  if (scope.teamId) {
    varDecl = ", $teamId: ID!";
    teamFilter = ", accessibleTeams: { some: { id: { eq: $teamId } } }";
    variables.teamId = scope.teamId;
  } else if (scope.teamKey) {
    varDecl = ", $teamKey: String!";
    teamFilter = ", accessibleTeams: { some: { key: { eq: $teamKey } } }";
    variables.teamKey = scope.teamKey;
  } else {
    varDecl = ", $teamName: String!";
    teamFilter = ", accessibleTeams: { some: { name: { eqIgnoreCase: $teamName } } }";
    variables.teamName = scope.teamName;
  }

  const query = `query SpeedReportProjects($since: DateTimeOrDuration!${varDecl}) { projects(first: 100, filter: { updatedAt: { gte: $since }${teamFilter} }) { nodes { ${PROJECT_GQL_FIELDS} } } }`;
  const payload = await linearGraphql({ query, variables, apiKey, fetchImpl });
  return filterLinearProjectsByTeam(normalizeLinearData(payload).projects, scope);
}

function linesOutsideFences(body) {
  let fence = null;
  const out = [];
  for (const line of String(body || "").split(/\r?\n/)) {
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (m) {
      if (!fence) { fence = { ch: m[1][0], len: m[1].length }; continue; }
      if (m[1][0] === fence.ch && m[1].length >= fence.len && !m[2].trim()) { fence = null; continue; }
    }
    if (!fence) out.push(line);
  }
  return out;
}

function parseProjectComment(body) {
  const text = String(body || "");
  const outside = linesOutsideFences(text);
  const ideaLine = /^\s*mono-idea:\s*approved\b.*$/im.exec(text)?.[0] || null;
  const humanIdea = outside.some((l) => /^\s*Утверждена идея(?::|\s|$)/i.test(l));
  const pkgStartLine = /^\s*mono-package:\s*start\b.*$/im.exec(text)?.[0] || null;
  const humanPkgStart = outside.some((l) => /^\s*Старт работ записан(?::|\s|$)/i.test(l));
  const humanPkgRecorded = outside.some((l) => /^\s*Записана версия\s+\d+\s+пакета(?::|\s|$)/i.test(l));
  const isOwnerLedLine = outside.some((l) => /^\s*Ведёт владелец(?:\.|:|\s|$)/i.test(l));
  const isStartDeferredLine = outside.some((l) => /^\s*Старт работ за владельцем(?:\.|:|\s|$)/i.test(l));
  const issueKeySet = new Set();
  if (pkgStartLine) {
    const im = /\bissues=([^\s\n]+)/i.exec(pkgStartLine);
    if (im) {
      for (const token of im[1].split(",")) {
        const key = extractIssueKey(token.includes(":") ? token.split(":").pop() : token);
        if (key) issueKeySet.add(key);
      }
    }
  }
  if (humanPkgStart) {
    for (const line of outside) {
      if (!/^\s*(?:Старт работ записан|Соответствие(?:\s+задач)?)(?::|\s|$)/i.test(line)) continue;
      for (const match of line.matchAll(/\b[A-Z][A-Z0-9]*-\d+\b/g)) {
        const key = extractIssueKey(match[0]);
        if (key) issueKeySet.add(key);
      }
    }
  }
  return {
    isIdea: Boolean(ideaLine || humanIdea),
    hasConsentDefer: Boolean((ideaLine && /\bconsent=defer\b/i.test(ideaLine)) || isStartDeferredLine),
    isIdeaDefer: /^\s*mono-idea:\s*defer\b/im.test(text) || isStartDeferredLine,
    isOwnerLedLine,
    isPkgRecorded: /^\s*mono-package:\s*recorded\b/im.test(text) || humanPkgRecorded,
    isPkgReady: /^\s*mono-package:\s*ready\b/im.test(text),
    isPkgStart: Boolean(pkgStartLine || humanPkgStart),
    issueKeys: [...issueKeySet],
  };
}

function matchesProjectSelector(proj, selector) {
  if (!selector) return true;
  const target = selector.trim().toLowerCase();
  const urlSlug = proj.url ? String(proj.url).replace(/\/+$/, "").split("/").pop() : null;
  return [proj.id, proj.identifier, proj.slugId, proj.url, urlSlug, proj.name]
    .filter(Boolean)
    .some((v) => String(v).trim().toLowerCase() === target);
}

export function collectPreparation({ localProjectComments, linearProjects = [], linearIssues = [], sinceMs, untilMs, projectSelector = null }) {
  const merged = new Map();
  const ensure = (id) => {
    const key = id.toLowerCase();
    if (!merged.has(key)) {
      merged.set(key, { id: key, identifier: key.slice(0, 8), slugId: null, url: null, name: "", comments: new Map(), issueKeys: new Set() });
    }
    return merged.get(key);
  };
  for (const [id, comments] of localProjectComments || []) {
    const rec = ensure(id);
    for (const [k, c] of comments) rec.comments.set(k, c);
  }
  for (const p of linearProjects) {
    const rec = ensure(p.id);
    if (p.identifier) rec.identifier = p.identifier;
    if (p.slugId) rec.slugId = p.slugId;
    if (p.url) rec.url = p.url;
    if (p.name) rec.name = p.name;
    for (const c of p.comments || []) {
      const k = c.id || `${c.createdAt}:${c.body.slice(0, 48)}`;
      const prev = rec.comments.get(k);
      if (!prev || String(c.body || "").length >= String(prev.body || "").length) rec.comments.set(k, c);
    }
    for (const issue of p.issues || []) rec.issueKeys.add(issue.identifier);
  }
  for (const issue of linearIssues) {
    if (issue.projectId && merged.has(issue.projectId)) merged.get(issue.projectId).issueKeys.add(issue.identifier);
  }

  const matchedProjects = [...merged.values()].filter((p) => matchesProjectSelector(p, projectSelector));
  const cycles = [];
  const skippedOwnerLed = [];
  const projectIssueKeys = projectSelector ? new Set() : null;

  for (const proj of matchedProjects) {
    if (projectIssueKeys) for (const k of proj.issueKeys) projectIssueKeys.add(k);
    const comments = [...proj.comments.values()]
      .map((c) => ({ ...c, ms: Date.parse(c.createdAt) }))
      .filter((c) => Number.isFinite(c.ms))
      .sort((a, b) => a.ms - b.ms);

    let activeIdeaMs = null;
    let ownerLed = false;
    let currentCycle = null;
    let pendingRecordedMs = null;
    let recordedOwnerSkip = false;

    for (const c of comments) {
      const parsed = parseProjectComment(c.body);
      if (projectIssueKeys) for (const k of parsed.issueKeys) projectIssueKeys.add(k);

      if (parsed.isIdea) {
        activeIdeaMs = c.ms;
        ownerLed = parsed.hasConsentDefer || parsed.isOwnerLedLine;
        currentCycle = null;
        pendingRecordedMs = null;
        recordedOwnerSkip = false;
        continue;
      }
      if (activeIdeaMs === null) continue;
      if (!currentCycle && (parsed.isIdeaDefer || parsed.isOwnerLedLine)) ownerLed = true;

      if (parsed.isPkgRecorded || parsed.isPkgReady || parsed.isPkgStart) {
        if (c.ms < activeIdeaMs) continue;
        if (ownerLed) {
          if (!recordedOwnerSkip && c.ms >= sinceMs && c.ms <= untilMs) {
            skippedOwnerLed.push({ projectId: proj.id, identifier: proj.identifier, name: proj.name });
            recordedOwnerSkip = true;
          }
          continue;
        }
        if (currentCycle) continue;
        if (parsed.isPkgReady || parsed.isPkgStart) {
          const durationMs = c.ms - activeIdeaMs;
          currentCycle = {
            projectId: proj.id,
            identifier: proj.identifier,
            name: proj.name,
            status: "ready",
            ideaApprovedAt: new Date(activeIdeaMs).toISOString(),
            packageReadyAt: new Date(c.ms).toISOString(),
            endSource: parsed.isPkgReady ? "mono-package:ready" : "mono-package:start",
            startMs: activeIdeaMs,
            endMs: c.ms,
            durationMs,
            durationMin: round1(durationMs / 60_000),
          };
          pendingRecordedMs = null;
          cycles.push(currentCycle);
        } else if (pendingRecordedMs === null) {
          pendingRecordedMs = c.ms;
        }
      }
    }

    if (!currentCycle && !ownerLed && pendingRecordedMs !== null) {
      cycles.push({
        projectId: proj.id,
        identifier: proj.identifier,
        name: proj.name,
        status: "preparing",
        ideaApprovedAt: new Date(activeIdeaMs).toISOString(),
        packageReadyAt: null,
        endSource: "mono-package:recorded",
        startMs: activeIdeaMs,
        endMs: pendingRecordedMs,
        durationMs: null,
        durationMin: null,
      });
    }
  }

  return {
    cycles: cycles.filter((c) => c.endMs >= sinceMs && c.endMs <= untilMs).sort((a, b) => a.endMs - b.endMs),
    skippedOwnerLed,
    matchedProjectCount: matchedProjects.length,
    projectIssueKeys,
  };
}

export function defaultGhJson(args, { env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const out = execFileSync("gh", args, {
    env: withWorkingGitPath(env),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 << 20,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out);
}

export function fetchMergedPrs(repo, sinceMs, untilMs, ghJson = defaultGhJson) {
  const byNumber = new Map();
  for (let page = 1; page <= 50; page += 1) {
    const batch = ghJson([
      "api",
      `repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`,
    ]);
    if (!Array.isArray(batch) || !batch.length) break;
    let oldestUpdated = Infinity;
    for (const pr of batch) {
      const updatedMs = Date.parse(pr.updated_at || "");
      if (Number.isFinite(updatedMs) && updatedMs < oldestUpdated) oldestUpdated = updatedMs;
      const mergedMs = Date.parse(pr.merged_at || "");
      if (!Number.isFinite(mergedMs)) continue;
      const num = Number(pr.number);
      if (!Number.isFinite(num)) continue;
      if (mergedMs >= sinceMs && mergedMs <= untilMs && !byNumber.has(num)) {
        byNumber.set(num, {
          number: num,
          title: pr.title || "",
          headRefName: pr.head?.ref || "",
          mergedAt: new Date(mergedMs).toISOString(),
          mergedMs,
        });
      }
    }
    if (batch.length < 100 || oldestUpdated < sinceMs) break;
  }
  const merged = [...byNumber.values()];
  merged.sort((a, b) => a.mergedMs - b.mergedMs || a.number - b.number);
  return merged;
}

export async function buildSpeedReport({
  root = null,
  repo,
  since,
  until = null,
  project = null,
  linearJson = null,
  env = process.env,
  ghJson = defaultGhJson,
  fetchImpl = fetch,
  nowMs = Date.now(),
}) {
  if (root && !isDirectory(root)) throw new Error(`orchestrator state root not found: ${root}`);
  const sinceBound = parseUtcBound(since, false);
  const untilBound = until ? parseUtcBound(until, true) : { iso: new Date(nowMs).toISOString(), ms: nowMs };
  if (untilBound.ms < sinceBound.ms) throw new Error("--until must be on or after --since");

  const notes = [];
  const local = root ? scanOrchestratorRoot(root) : { dispatches: new Map(), issueByBranch: new Map(), localProjectComments: new Map() };
  const teamScope = resolveProductTeam(root, repo, local.dispatches);

  let linearProjects = [];
  let linearIssues = [];
  if (linearJson) {
    const raw = readJsonSafe(linearJson);
    if (!raw) throw new Error(`failed to read --linear-json: ${linearJson}`);
    const parsed = normalizeLinearData(raw);
    const keptProjects = filterLinearProjectsByTeam(parsed.projects, teamScope);
    const droppedProjectIds = new Set(parsed.projects.filter((p) => !keptProjects.includes(p)).map((p) => p.id));
    linearProjects = keptProjects;
    linearIssues = parsed.issues.filter((i) => !i.projectId || !droppedProjectIds.has(i.projectId));
  } else if (typeof env.LINEAR_API_KEY === "string" && env.LINEAR_API_KEY.length > 0) {
    const cleanKey = normalizeLinearApiKey(env.LINEAR_API_KEY);
    if (!cleanKey) notes.push("Linear API skipped (LINEAR_API_KEY invalid); used local snapshots only.");
    else if (!teamScope) notes.push("Linear API skipped (no team/product found in --root config); used local snapshots only.");
    else {
      try {
        linearProjects = await fetchLinearProjectsApi(sinceBound.iso, cleanKey, fetchImpl, teamScope, project);
        linearIssues = linearProjects.flatMap((p) => p.issues || []);
      } catch (err) {
        notes.push(`Linear API skipped (${formatSafeLinearError(err, env.LINEAR_API_KEY, cleanKey)}); used local snapshots only.`);
      }
    }
  } else {
    notes.push("Linear API key not set; pass --linear-json or set LINEAR_API_KEY to read Linear projects and task start times.");
  }

  const prep = collectPreparation({
    localProjectComments: local.localProjectComments,
    linearProjects,
    linearIssues,
    sinceMs: sinceBound.ms,
    untilMs: untilBound.ms,
    projectSelector: project,
  });
  if (project && prep.matchedProjectCount === 0) {
    const noIdHint = PROJECT_KEY_RE.test(project) && linearProjects.length > 0 && linearProjects.every((p) => !p.hasIdentifier)
      ? " (в загруженных данных нет поля identifier; передай UUID, slugId, название или используй Linear API / экспорт MCP)"
      : "";
    notes.push(`Проект «${project}» не найден в доступных данных Linear и локальных снимках${noIdHint}.`);
  }

  const linearStartedByIssue = new Map();
  for (const issue of linearIssues) {
    const ms = Date.parse(issue.startedAt || "");
    if (!Number.isFinite(ms)) continue;
    const prev = linearStartedByIssue.get(issue.identifier);
    if (prev === undefined || ms < prev) linearStartedByIssue.set(issue.identifier, ms);
  }

  const mergedPrs = fetchMergedPrs(repo, sinceBound.ms, untilBound.ms, ghJson);
  const prsByIssue = new Map();
  for (const pr of mergedPrs) {
    const key = local.issueByBranch.get(pr.headRefName) || extractIssueKey(pr.headRefName) || extractIssueKey(pr.title);
    if (!key) continue;
    if (prep.projectIssueKeys && !prep.projectIssueKeys.has(key)) continue;
    if (!prsByIssue.has(key)) prsByIssue.set(key, []);
    prsByIssue.get(key).push(pr);
  }

  const tasks = [];
  for (const [issue, prs] of prsByIssue) {
    const sortedPrs = [...prs].sort((a, b) => a.mergedMs - b.mergedMs);
    const finalPr = sortedPrs.at(-1);
    const dispatchMs = local.dispatches.get(issue) ?? null;
    const linearStartMs = linearStartedByIssue.get(issue) ?? null;
    const candidates = [];
    if (dispatchMs !== null && dispatchMs <= finalPr.mergedMs) candidates.push({ ms: dispatchMs, source: "ledger" });
    if (linearStartMs !== null && linearStartMs <= finalPr.mergedMs) candidates.push({ ms: linearStartMs, source: "linear-started" });
    candidates.sort((a, b) => a.ms - b.ms);
    const startMs = candidates[0]?.ms ?? null;
    const startSource = candidates[0]?.source ?? null;
    const durationMs = startMs !== null ? finalPr.mergedMs - startMs : null;
    tasks.push({
      issue,
      prs: sortedPrs.map((p) => p.number),
      startSource,
      startAt: startMs !== null ? new Date(startMs).toISOString() : null,
      mergedAt: finalPr.mergedAt,
      durationMs,
      durationMin: durationMs !== null ? round1(durationMs / 60_000) : null,
    });
  }
  tasks.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt) || a.issue.localeCompare(b.issue));

  return {
    repo,
    root,
    project,
    window: { since: sinceBound.iso, until: untilBound.iso },
    goals: OWNER_GOALS,
    preparation: {
      summary: summarizeDurations(prep.cycles, (c) => c.identifier),
      projects: prep.cycles,
      skippedOwnerLed: prep.skippedOwnerLed,
    },
    tasks: {
      summary: summarizeDurations(tasks, (t) => t.issue),
      items: tasks,
    },
    notes,
  };
}

const fmtUtc = (iso) => (iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "нет данных");
const fmtStartSource = (src) => (src === "ledger" ? "ledger (DISPATCHED)" : src === "linear-started" ? "Linear (startedAt)" : "нет данных");

export function formatMarkdownReport(report) {
  const lines = [];
  const titleScope = report.project ? ` / ${report.project}` : "";
  lines.push(`# Отчёт о скорости агента — ${report.repo}${titleScope} (${report.window.since.slice(0, 10)} .. ${report.window.until.slice(0, 10)} UTC)`);
  lines.push("");

  lines.push("## 1. Подготовка (согласие → готовый пакет)");
  lines.push("");
  if (report.preparation.projects.length) {
    lines.push("| Проект | Согласие | Готовый пакет | Время |");
    lines.push("|---|---|---|---:|");
    for (const p of report.preparation.projects) {
      const label = p.name ? `${p.identifier} ${p.name}` : p.identifier;
      const readyCell = p.status === "preparing" ? "ещё готовится" : fmtUtc(p.packageReadyAt);
      const durCell = p.status === "preparing" ? "ещё готовится" : formatDuration(p.durationMs);
      lines.push(`| ${label} | ${fmtUtc(p.ideaApprovedAt)} | ${readyCell} | ${durCell} |`);
    }
    lines.push("");
    const ps = report.preparation.summary;
    if (ps.n > 0) {
      const extra = ps.unmeasured > 0 ? `, ещё готовится: ${ps.unmeasured}` : "";
      lines.push(`Итого: медиана ${formatDuration(ps.medianMs)}, самая долгая ${formatDuration(ps.maxMs)} (${ps.longest}, n=${ps.n}${extra}, цель ≤ ${OWNER_GOALS.preparationMin} мин).`);
    } else {
      lines.push(`Итого: нет готовых пакетов (ещё готовится: ${ps.unmeasured}, цель ≤ ${OWNER_GOALS.preparationMin} мин).`);
    }
  } else {
    lines.push(`Нет замеров подготовки (цель ≤ ${OWNER_GOALS.preparationMin} мин).`);
  }
  if (report.preparation.skippedOwnerLed.length) {
    const names = report.preparation.skippedOwnerLed.map((p) => (p.name ? `${p.identifier} (${p.name})` : p.identifier)).join(", ");
    lines.push(`Пропущено (вёл владелец): ${names}.`);
  }
  lines.push("");

  lines.push("## 2. Выполнение задач (передана исполнителю → PR влит)");
  lines.push("");
  if (report.tasks.items.length) {
    lines.push("| Задача | PR | Передана | Влит | Источник старта | Время |");
    lines.push("|---|---|---|---|---|---:|");
    for (const t of report.tasks.items) {
      const prList = t.prs.map((n) => `#${n}`).join(", ");
      lines.push(`| ${t.issue} | ${prList} | ${fmtUtc(t.startAt)} | ${fmtUtc(t.mergedAt)} | ${fmtStartSource(t.startSource)} | ${formatDuration(t.durationMs)} |`);
    }
    lines.push("");
    const ts = report.tasks.summary;
    if (ts.n > 0) {
      const extra = ts.unmeasured > 0 ? `, без старта: ${ts.unmeasured}` : "";
      lines.push(`Итого: медиана ${formatDuration(ts.medianMs)}, самая долгая ${formatDuration(ts.maxMs)} (${ts.longest}, n=${ts.n}${extra}, цель ≤ ${OWNER_GOALS.taskMin} мин).`);
    } else {
      lines.push(`Итого: нет данных (без старта: ${ts.unmeasured}, цель ≤ ${OWNER_GOALS.taskMin} мин).`);
    }
  } else {
    lines.push(`Нет влитых задач в окне (цель ≤ ${OWNER_GOALS.taskMin} мин).`);
  }

  if (report.notes.length) {
    lines.push("");
    for (const note of report.notes) lines.push(`> Примечание: ${note}`);
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`speed-report: ${err.message}`);
    usage(2);
  }
  if (options.help) usage(0);
  const report = await buildSpeedReport(options);
  process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : formatMarkdownReport(report));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`speed-report: ${err.message}`);
    process.exit(1);
  });
}

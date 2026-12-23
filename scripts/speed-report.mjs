#!/usr/bin/env node
// Read-only weekly speed report for Mono:
//   (1) idea -> package (Linear project created / mono-idea approved -> mono-package recorded/start)
//   (2) task start -> merged (DISPATCHED ledger line or start record -> GitHub PR merged)
//   (3) merged PRs per day for the target repo
//   (4) per-step breakdown where stamps exist (dispatch, gate-ack, first push, review rounds, CI green, merge)
// No new gates, read-only, generous timeouts.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DEFAULT_TIMEOUT_MS = 120_000;
export const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const PROJECT_OR_INIT_PREFIX_RE = /\b(?:P-[A-Za-z][A-Za-z0-9]*-[1-9][0-9]*|I-[1-9][0-9]*)\b/gi;
const ISSUE_KEY_RE = /(?:^|[^A-Za-z0-9])([A-Za-z][A-Za-z0-9]{0,9}-[1-9][0-9]*)(?![A-Za-z0-9])/;
const LEDGER_LINE_RE = /^[-*]?\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z)\s+(.*)$/;
const DISPATCHED_RE = /\bDISPATCHED\s+([A-Za-z][A-Za-z0-9]{0,9}-[1-9][0-9]*)\b/i;
const GATE_ACK_RE = /\bgate-ack\b.*\b(?:consumed|applied)\b/i;

export const OWNER_GOALS = Object.freeze({
  ideaToPackageMin: 30,
  taskStartToMergedMin: 30,
  mergedPrsPerDay: 50,
});

function usage(exitCode = 2) {
  console.error("Usage: node scripts/speed-report.mjs --root <orchestrator-state-dir> --repo <owner/repo> --since <YYYY-MM-DD|ISO>");
  console.error("Options:");
  console.error("  --root <dir>          Orchestrator product state directory (ledger.md, dispatch*, reports/, consumed/)");
  console.error("  --repo <owner/repo>   GitHub repository slug (e.g. darkdepot/mono)");
  console.error("  --since <date|ISO>    UTC start bound inclusive (e.g. 2026-12-15)");
  console.error("  --until <date|ISO>    UTC end bound inclusive (default: now)");
  console.error("  --linear-json <file>  Optional exported Linear projects/comments JSON for idea->package metrics");
  console.error("  --json                Emit machine-readable JSON instead of Markdown");
  console.error("  --help, -h            Show this help and exit");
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
    } else if (arg === "--linear-json") {
      options.linearJson = path.resolve(next());
    } else if (arg === "--json") {
      options.json = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!options.root) throw new Error("--root is required");
  if (!options.repo || !REPO_RE.test(options.repo)) throw new Error("--repo must be <owner/repo>");
  if (!options.since) throw new Error("--since is required");
  return options;
}

export function percentile(values, p) {
  const nums = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!nums.length) return null;
  if (nums.length === 1) return nums[0];
  const rank = (p / 100) * (nums.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return nums[low];
  return nums[low] + (nums[high] - nums[low]) * (rank - low);
}

export function summarizeMinutes(msValues) {
  const mins = msValues.filter((v) => Number.isFinite(v) && v >= 0).map((v) => v / 60_000);
  if (!mins.length) return { n: 0, medianMin: null, p90Min: null, minMin: null, maxMin: null, meanMin: null };
  const sorted = [...mins].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    n: sorted.length,
    medianMin: round1(percentile(sorted, 50)),
    p90Min: round1(percentile(sorted, 90)),
    minMin: round1(sorted[0]),
    maxMin: round1(sorted.at(-1)),
    meanMin: round1(sum / sorted.length),
  };
}

function round1(value) {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
}

export function formatMinutes(min) {
  if (!Number.isFinite(min)) return "n/a";
  if (min < 120) return `${round1(min)} min`;
  return `${round1(min)} min (${round1(min / 60)} h)`;
}

export function extractIssueKey(text) {
  if (!text) return null;
  const cleaned = String(text).replace(PROJECT_OR_INIT_PREFIX_RE, " ");
  const m = ISSUE_KEY_RE.exec(cleaned);
  return m ? m[1].toUpperCase() : null;
}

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
  const gateAcks = new Map();
  const landed = new Map();
  if (!isFile(ledgerPath)) return { dispatches, gateAcks, landed };
  const text = fs.readFileSync(ledgerPath, "utf8");
  for (const line of text.split("\n")) {
    const m = LEDGER_LINE_RE.exec(line);
    if (!m) continue;
    const ms = Date.parse(m[1]);
    if (!Number.isFinite(ms)) continue;
    const rest = m[2];
    const dm = DISPATCHED_RE.exec(rest);
    if (dm) {
      const key = dm[1].toUpperCase();
      if (!dispatches.has(key) || ms < dispatches.get(key)) dispatches.set(key, ms);
    }
    if (GATE_ACK_RE.test(rest)) {
      const key = extractIssueKey(rest);
      if (key && (!gateAcks.has(key) || ms < gateAcks.get(key))) gateAcks.set(key, ms);
    }
    if (rest.startsWith("LANDED ")) {
      try {
        const obj = JSON.parse(rest.slice(7));
        if (obj?.issue && obj?.mergedAt) {
          const mergedMs = Date.parse(obj.mergedAt);
          if (Number.isFinite(mergedMs)) {
            const key = String(obj.issue).toUpperCase();
            const prev = landed.get(key);
            if (!prev || mergedMs > prev.mergedMs) landed.set(key, { ...obj, mergedMs });
          }
        }
      } catch { /* ignore malformed LANDED payload */ }
    }
  }
  return { dispatches, gateAcks, landed };
}

export function parseCollectorLog(filePath) {
  const rounds = [];
  const openRounds = new Map();
  const ciWaits = [];
  const openCi = new Map();
  let startedAt = null;
  if (!isFile(filePath)) return { startedAt, rounds, ciWaits };
  let text = "";
  try { text = fs.readFileSync(filePath, "utf8"); } catch { return { startedAt, rounds, ciWaits }; }
  for (const line of text.split("\n")) {
    let m;
    if ((m = /^(\S+)\s+started\s*$/.exec(line))) {
      const ms = Date.parse(m[1]);
      if (Number.isFinite(ms) && (startedAt === null || ms < startedAt)) startedAt = ms;
    } else if ((m = /^(\S+)\s+admitted round (\d+) (\S+)/.exec(line))) {
      const ms = Date.parse(m[1]);
      if (Number.isFinite(ms)) {
        const entry = { round: Number(m[2]), collectionId: m[3], admittedAt: ms, doneAt: null, status: null };
        rounds.push(entry);
        openRounds.set(m[3], entry);
      }
    } else if ((m = /^(\S+)\s+round (\d+) (\S+):\s*(done|refused|failed)\b/.exec(line))) {
      const ms = Date.parse(m[1]);
      const entry = openRounds.get(m[3]);
      if (entry && Number.isFinite(ms) && ms >= entry.admittedAt) {
        entry.doneAt = ms;
        entry.status = m[4];
      }
    } else if ((m = /^(\S+)\s+ci wait start ([a-fA-F0-9]{7,64})\b/.exec(line))) {
      const ms = Date.parse(m[1]);
      if (Number.isFinite(ms)) openCi.set(m[2].toLowerCase(), ms);
    } else if ((m = /^(\S+)\s+ci wait end ([a-fA-F0-9]{7,64})(?:\s+(.+))?$/.exec(line))) {
      const ms = Date.parse(m[1]);
      const sha = m[2].toLowerCase();
      const start = openCi.get(sha);
      openCi.delete(sha);
      if (Number.isFinite(start) && Number.isFinite(ms) && ms >= start) {
        ciWaits.push({ head: sha, start, end: ms, outcome: (m[3] || "").trim() || null });
      }
    }
  }
  return { startedAt, rounds, ciWaits };
}

function walkBounded(dir, maxDepth, predicate, out = [], depth = 0) {
  if (depth > maxDepth || !isDirectory(dir)) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      walkBounded(full, maxDepth, predicate, out, depth + 1);
    } else if (entry.isFile() && predicate(entry.name, full)) {
      out.push(full);
    }
  }
  return out;
}

export function scanOrchestratorRoot(rootDir) {
  const { dispatches, gateAcks, landed } = parseLedger(path.join(rootDir, "ledger.md"));
  const issueByBranch = new Map();
  const collectorFilesByIssue = new Map();
  const localProjectComments = new Map(); // projectId -> Map<commentKey, { id, createdAt, body }>

  const addComment = (projectId, comment) => {
    if (!projectId || !comment?.createdAt || !comment?.body) return;
    if (!localProjectComments.has(projectId)) localProjectComments.set(projectId, new Map());
    const key = comment.id || `${comment.createdAt}:${comment.body.slice(0, 48)}`;
    localProjectComments.get(projectId).set(key, comment);
  };

  // 1. dispatch/<KEY>-a<N>/{pins.json, spawn.json}
  const dispatchDir = path.join(rootDir, "dispatch");
  if (isDirectory(dispatchDir)) {
    for (const entry of fs.readdirSync(dispatchDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const m = /^([A-Za-z][A-Za-z0-9]{0,9}-[1-9][0-9]*)-a([1-9][0-9]*)$/i.exec(entry.name);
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

  // 2. workers.json
  const workers = readJsonSafe(path.join(rootDir, "workers.json"));
  if (workers && typeof workers === "object") {
    for (const [key, entry] of Object.entries(workers)) {
      const normalized = extractIssueKey(key);
      if (!normalized || !entry || typeof entry !== "object") continue;
      if (typeof entry.branch === "string" && entry.branch) issueByBranch.set(entry.branch, normalized);
      if (dispatches.has(normalized)) {
        for (const field of [entry.spawned_at, entry.startedAt]) {
          const ts = Date.parse(field || "");
          if (Number.isFinite(ts) && ts < dispatches.get(normalized)) {
            dispatches.set(normalized, ts);
          }
        }
      }
    }
  }

  // 3. Collector logs in reports/ and consumed/<KEY>-a<N>/retired/reports/
  const scanCollectorDir = (dir) => {
    if (!isDirectory(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      const m = /^([A-Za-z][A-Za-z0-9]{0,9}-[1-9][0-9]*)-collector-a([1-9][0-9]*)\.log$/i.exec(name);
      if (!m) continue;
      const key = m[1].toUpperCase();
      if (!collectorFilesByIssue.has(key)) collectorFilesByIssue.set(key, []);
      collectorFilesByIssue.get(key).push(path.join(dir, name));
    }
  };
  scanCollectorDir(path.join(rootDir, "reports"));
  const consumedDir = path.join(rootDir, "consumed");
  if (isDirectory(consumedDir)) {
    for (const entry of fs.readdirSync(consumedDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      scanCollectorDir(path.join(consumedDir, entry.name, "retired", "reports"));
    }
  }

  // 4. Local Linear project comment snapshots (idea-records.json) under dispatch-src/, dispatch/, snapshots/
  for (const sub of ["dispatch-src", "dispatch", "snapshots"]) {
    const files = walkBounded(path.join(rootDir, sub), 4, (name) => name === "idea-records.json");
    for (const file of files) {
      const data = readJsonSafe(file);
      const comments = Array.isArray(data?.comments) ? data.comments : [];
      for (const c of comments) {
        const body = String(c?.body || "");
        const pm = /\bproject=([0-9a-f-]{36})\b/i.exec(body);
        if (pm) addComment(pm[1].toLowerCase(), { id: c.id || null, createdAt: c.createdAt, body });
      }
    }
  }

  const collectorsByIssue = new Map();
  for (const [key, files] of collectorFilesByIssue) {
    const rounds = [];
    const ciWaits = [];
    let firstStartedAt = null;
    for (const f of [...new Set(files)].sort()) {
      const parsed = parseCollectorLog(f);
      if (parsed.startedAt !== null && (firstStartedAt === null || parsed.startedAt < firstStartedAt)) {
        firstStartedAt = parsed.startedAt;
      }
      rounds.push(...parsed.rounds);
      ciWaits.push(...parsed.ciWaits);
    }
    collectorsByIssue.set(key, { firstStartedAt, rounds, ciWaits });
  }

  return { dispatches, gateAcks, landed, issueByBranch, collectorsByIssue, localProjectComments };
}

export function normalizeLinearApiKey(apiKey) {
  if (typeof apiKey !== "string") return null;
  const trimmed = apiKey.trim();
  if (!trimmed) return null;
  return /^(?:Bearer )?[\x21-\x7e]+$/.test(trimmed) ? trimmed : null;
}

export function formatSafeLinearError(err, ...secrets) {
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
  const absRoot = path.resolve(rootDir);
  const productName = path.basename(absRoot);
  const repoLower = typeof repo === "string" && repo.trim() ? repo.trim().toLowerCase() : null;

  const pickBinding = (items, allowRepoFallback) => {
    if (!Array.isArray(items)) return null;
    const list = items
      .map((x) => (x && typeof x === "object" && x.binding ? x.binding : x))
      .filter((x) => x && typeof x === "object");
    if (repoLower) {
      const exact = list.find(
        (e) => e.product === productName && typeof e.repository === "string" && e.repository.toLowerCase() === repoLower,
      );
      if (exact) return exact;
    }
    const byProduct = list.find((e) => e.product === productName);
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
    return { product: entry.product || productName, teamKey, teamId, teamName, projectIds, source };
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

  for (const rel of ["config.json", "orchestrator.json", "mono-workflow.config.json", path.join(".agents", "mono-workflow.config.json")]) {
    const scope = toScope(readJsonSafe(path.join(absRoot, rel)), rel);
    if (scope) return scope;
  }

  const siblingWb = path.join(path.dirname(absRoot), "mono-agent-workflow", "workbench");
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

export function normalizeLinearProjects(raw) {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.projects)
      ? raw.projects
      : Array.isArray(raw?.entities)
        ? raw.entities
        : Array.isArray(raw?.data?.projects?.nodes)
          ? raw.data.projects.nodes
          : [];
  const projects = [];
  for (const p of list) {
    if (!p || typeof p !== "object") continue;
    const id = String(p.id || "").toLowerCase();
    if (!id) continue;
    const rawComments = Array.isArray(p.comments)
      ? p.comments
      : Array.isArray(p.comments?.items)
        ? p.comments.items
        : Array.isArray(p.comments?.nodes)
          ? p.comments.nodes
          : [];
    const comments = rawComments
      .filter((c) => c && typeof c === "object" && c.createdAt && c.body)
      .map((c) => ({ id: c.id || null, createdAt: c.createdAt, body: String(c.body) }));
    const rawTeams = Array.isArray(p.teams)
      ? p.teams
      : Array.isArray(p.teams?.nodes)
        ? p.teams.nodes
        : Array.isArray(p.teams?.items)
          ? p.teams.items
          : p.team && typeof p.team === "object"
            ? [p.team]
            : [];
    const teams = rawTeams
      .filter((t) => t && typeof t === "object")
      .map((t) => ({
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
    projects.push({
      id,
      identifier: p.identifier || p.slugId || id.slice(0, 8),
      name: p.name || "",
      createdAt: p.createdAt || null,
      teams,
      comments,
    });
  }
  return projects;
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
      return p.teams.some((t) => (
        (targetKey && t.key && t.key.toUpperCase() === targetKey)
        || (targetId && t.id && t.id.toLowerCase() === targetId)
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

export async function linearGraphql({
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

export async function fetchLinearProjectsApi(sinceIso, apiKey, fetchImpl = fetch, teamScope = null) {
  const cleanKey = normalizeLinearApiKey(apiKey);
  if (!cleanKey) throw new Error("LINEAR_API_KEY invalid");

  const scope = typeof teamScope === "string" ? { teamKey: teamScope.trim().toUpperCase() } : teamScope;
  let varDecl = "";
  let teamFilter = "";
  const variables = { since: sinceIso };
  if (scope?.teamKey) {
    varDecl = ", $teamKey: String!";
    teamFilter = ", accessibleTeams: { some: { key: { eq: $teamKey } } }";
    variables.teamKey = scope.teamKey;
  } else if (scope?.teamId) {
    varDecl = ", $teamId: ID!";
    teamFilter = ", accessibleTeams: { some: { id: { eq: $teamId } } }";
    variables.teamId = scope.teamId;
  } else if (scope?.teamName) {
    varDecl = ", $teamName: String!";
    teamFilter = ", accessibleTeams: { some: { name: { eqIgnoreCase: $teamName } } }";
    variables.teamName = scope.teamName;
  } else {
    throw new Error("Linear team filter required for --root");
  }

  const query = `
    query SpeedReportProjects($since: DateTimeOrDuration!${varDecl}) {
      projects(first: 100, filter: { updatedAt: { gte: $since }${teamFilter} }) {
        nodes {
          id
          slugId
          name
          createdAt
          teams(first: 20) {
            nodes {
              id
              key
              name
            }
          }
          comments(first: 100) {
            nodes {
              id
              createdAt
              body
            }
          }
        }
      }
    }
  `;
  const payload = await linearGraphql({ query, variables, apiKey, fetchImpl });
  return filterLinearProjectsByTeam(normalizeLinearProjects(payload), scope);
}

export function collectIdeaToPackage({ localProjectComments, linearProjects = [], sinceMs, untilMs }) {
  const merged = new Map();
  const ensure = (id) => {
    const key = id.toLowerCase();
    if (!merged.has(key)) {
      merged.set(key, { id: key, identifier: key.slice(0, 8), name: "", createdAt: null, comments: new Map() });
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
    if (p.name) rec.name = p.name;
    if (p.createdAt) rec.createdAt = p.createdAt;
    for (const c of p.comments || []) {
      const k = c.id || `${c.createdAt}:${c.body.slice(0, 48)}`;
      const prev = rec.comments.get(k);
      if (!prev || String(c.body || "").length >= String(prev.body || "").length) {
        rec.comments.set(k, c);
      }
    }
  }

  const cycles = [];
  const startRecordByIssue = new Map();

  for (const proj of merged.values()) {
    const comments = [...proj.comments.values()]
      .map((c) => ({ ...c, ms: Date.parse(c.createdAt) }))
      .filter((c) => Number.isFinite(c.ms))
      .sort((a, b) => a.ms - b.ms);
    const createdMs = proj.createdAt ? Date.parse(proj.createdAt) : null;
    let activeIdeaMs = null;
    let currentCycle = null;

    for (const c of comments) {
      const isIdea = /^\s*mono-idea:\s*approved\b/im.test(c.body);
      const isPkgRecorded = /^\s*mono-package:\s*(?:recorded|ready)\b/im.test(c.body);
      const isPkgStart = /^\s*mono-package:\s*start\b/im.test(c.body);

      if (isPkgStart) {
        const issuesMatch = /\bissues=([^\s\n]+)/i.exec(c.body);
        if (issuesMatch) {
          for (const token of issuesMatch[1].split(",")) {
            const key = extractIssueKey(token.includes(":") ? token.split(":").pop() : token);
            if (key && (!startRecordByIssue.has(key) || c.ms < startRecordByIssue.get(key))) {
              startRecordByIssue.set(key, c.ms);
            }
          }
        }
      }

      if (isIdea) {
        activeIdeaMs = c.ms;
        currentCycle = null;
      } else if (isPkgRecorded || isPkgStart) {
        const startMs = activeIdeaMs ?? (Number.isFinite(createdMs) ? createdMs : null);
        if (startMs === null || c.ms < startMs) continue;
        if (!currentCycle) {
          currentCycle = {
            projectId: proj.id,
            identifier: proj.identifier,
            name: proj.name,
            startSource: activeIdeaMs !== null ? "mono-idea" : "project-created",
            projectCreatedAt: Number.isFinite(createdMs) ? new Date(createdMs).toISOString() : null,
            ideaApprovedAt: activeIdeaMs !== null ? new Date(activeIdeaMs).toISOString() : null,
            packageReadyAt: isPkgRecorded ? new Date(c.ms).toISOString() : null,
            packageStartAt: isPkgStart ? new Date(c.ms).toISOString() : null,
            startMs,
            endMs: c.ms,
            endSource: isPkgRecorded ? "mono-package:recorded" : "mono-package:start",
            durationMs: c.ms - startMs,
            ideaToStartMs: isPkgStart ? c.ms - startMs : null,
          };
          cycles.push(currentCycle);
        } else if (isPkgStart && !currentCycle.packageStartAt) {
          currentCycle.packageStartAt = new Date(c.ms).toISOString();
          currentCycle.ideaToStartMs = c.ms - currentCycle.startMs;
        }
      }
    }
  }

  const inWindow = cycles
    .filter((c) => c.endMs >= sinceMs && c.endMs <= untilMs)
    .sort((a, b) => a.endMs - b.endMs);
  return { cycles: inWindow, startRecordByIssue };
}

export function defaultGhJson(args, { env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const out = execFileSync("gh", args, {
    env,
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
          headSha: pr.head?.sha || "",
          createdAt: pr.created_at || null,
          createdMs: Date.parse(pr.created_at || ""),
          mergedAt: new Date(mergedMs).toISOString(),
          mergedMs,
          url: pr.html_url || null,
        });
      }
    }
    if (batch.length < 100 || oldestUpdated < sinceMs) break;
  }
  const merged = [...byNumber.values()];
  merged.sort((a, b) => a.mergedMs - b.mergedMs || a.number - b.number);
  return merged;
}

function fetchCheckSuitesForSha(repo, sha, ghJson) {
  const resp = ghJson(["api", `repos/${repo}/commits/${sha}/check-suites?per_page=100`]);
  return Array.isArray(resp?.check_suites) ? resp.check_suites : Array.isArray(resp) ? resp : [];
}

function fetchPrPushEventMs(repo, pr, ghJson) {
  let firstPushEventMs = null;
  try {
    const events = ghJson(["api", `repos/${repo}/issues/${pr.number}/timeline?per_page=100`]);
    if (Array.isArray(events)) {
      for (const ev of events) {
        if (ev?.event !== "pushed" && ev?.event !== "head_ref_force_pushed") continue;
        const ms = Date.parse(ev.created_at || "");
        if (Number.isFinite(ms) && ms <= pr.mergedMs && (firstPushEventMs === null || ms < firstPushEventMs)) {
          firstPushEventMs = ms;
        }
      }
    }
  } catch { /* optional enrichment */ }
  return firstPushEventMs;
}

function fetchPrTimingDetails(repo, earliestPr, finalPr, ghJson) {
  let ciRunMs = null;
  let ciGreenMs = null;
  let headPushMs = null;
  let ghCheckSuitesUnavailable = false;

  if (finalPr.headSha) {
    try {
      const suites = fetchCheckSuitesForSha(repo, finalPr.headSha, ghJson);
      for (const s of suites) {
        const ms = Date.parse(s?.created_at || "");
        if (Number.isFinite(ms) && ms <= finalPr.mergedMs && (headPushMs === null || ms < headPushMs)) {
          headPushMs = ms;
        }
      }
      const preMergeSuccess = suites
        .filter((s) => (!s?.status || s.status === "completed") && s?.conclusion === "success")
        .map((s) => ({
          suite: s,
          createdMs: Date.parse(s.started_at || s.created_at || ""),
          completedMs: Date.parse(s.completed_at || s.updated_at || ""),
        }))
        .filter(
          (s) => Number.isFinite(s.createdMs)
            && Number.isFinite(s.completedMs)
            && s.completedMs >= s.createdMs
            && s.completedMs <= finalPr.mergedMs,
        );
      const preferred = preMergeSuccess.filter(
        ({ suite: s }) => Number(s.latest_check_runs_count) > 0 || s.app?.slug === "github-actions",
      );
      const preMerge = preferred.length ? preferred : preMergeSuccess;
      if (preMerge.length) {
        const latest = preMerge.reduce((best, cur) => (
          cur.completedMs > best.completedMs
          || (cur.completedMs === best.completedMs && (cur.completedMs - cur.createdMs) > (best.completedMs - best.createdMs))
            ? cur
            : best
        ));
        ciGreenMs = latest.completedMs;
        ciRunMs = latest.completedMs - latest.createdMs;
      }
    } catch {
      ghCheckSuitesUnavailable = true;
    }
  }

  let earliestHeadPushMs = earliestPr.number === finalPr.number ? headPushMs : null;
  if (earliestPr.number !== finalPr.number && earliestPr.headSha) {
    if (earliestPr.headSha === finalPr.headSha) {
      earliestHeadPushMs = headPushMs;
    } else {
      try {
        const suites = fetchCheckSuitesForSha(repo, earliestPr.headSha, ghJson);
        for (const s of suites) {
          const ms = Date.parse(s?.created_at || "");
          if (Number.isFinite(ms) && ms <= earliestPr.mergedMs && (earliestHeadPushMs === null || ms < earliestHeadPushMs)) {
            earliestHeadPushMs = ms;
          }
        }
      } catch { /* optional enrichment */ }
    }
  }

  const firstPushEventMs = fetchPrPushEventMs(repo, earliestPr, ghJson);
  return { earliestHeadPushMs, firstPushEventMs, ciRunMs, ciGreenMs, ghCheckSuitesUnavailable };
}

function enumerateUtcDays(sinceMs, untilMs) {
  const days = [];
  const start = new Date(Date.UTC(
    new Date(sinceMs).getUTCFullYear(),
    new Date(sinceMs).getUTCMonth(),
    new Date(sinceMs).getUTCDate(),
  ));
  const endDay = new Date(untilMs).toISOString().slice(0, 10);
  for (let cur = start; cur.toISOString().slice(0, 10) <= endDay; cur = new Date(cur.getTime() + 86_400_000)) {
    days.push(cur.toISOString().slice(0, 10));
  }
  return days;
}

export async function buildSpeedReport({
  root,
  repo,
  since,
  until = null,
  linearJson = null,
  env = process.env,
  ghJson = defaultGhJson,
  fetchImpl = fetch,
  nowMs = Date.now(),
}) {
  if (!isDirectory(root)) throw new Error(`orchestrator state root not found: ${root}`);
  const sinceBound = parseUtcBound(since, false);
  const untilBound = until ? parseUtcBound(until, true) : { iso: new Date(nowMs).toISOString(), ms: nowMs };
  if (untilBound.ms < sinceBound.ms) throw new Error("--until must be on or after --since");

  const notes = [];
  const local = scanOrchestratorRoot(root);
  const teamScope = resolveProductTeam(root, repo, local.dispatches);

  let linearProjects = [];
  if (linearJson) {
    const raw = readJsonSafe(linearJson);
    if (!raw) throw new Error(`failed to read --linear-json: ${linearJson}`);
    linearProjects = filterLinearProjectsByTeam(normalizeLinearProjects(raw), teamScope);
  } else if (typeof env.LINEAR_API_KEY === "string" && env.LINEAR_API_KEY.length > 0) {
    const cleanKey = normalizeLinearApiKey(env.LINEAR_API_KEY);
    if (!cleanKey) {
      notes.push("Linear API skipped (LINEAR_API_KEY invalid); used local snapshots only.");
    } else if (!teamScope) {
      notes.push("Linear API skipped (no team/product found in --root config); used local snapshots only.");
    } else {
      try {
        linearProjects = await fetchLinearProjectsApi(sinceBound.iso, cleanKey, fetchImpl, teamScope);
      } catch (err) {
        notes.push(`Linear API skipped (${formatSafeLinearError(err, env.LINEAR_API_KEY, cleanKey)}); used local snapshots only.`);
      }
    }
  } else {
    notes.push("Linear API key not set; idea->package uses local orchestrator snapshots (pass --linear-json or set LINEAR_API_KEY to include un-dispatched projects).");
  }

  const { cycles: ideaCycles, startRecordByIssue } = collectIdeaToPackage({
    localProjectComments: local.localProjectComments,
    linearProjects,
    sinceMs: sinceBound.ms,
    untilMs: untilBound.ms,
  });

  const mergedPrs = fetchMergedPrs(repo, sinceBound.ms, untilBound.ms, ghJson);

  // Metric 3: merged PRs per UTC day (including zero-PR days in window)
  const dayKeys = enumerateUtcDays(sinceBound.ms, untilBound.ms);
  const dayCounts = new Map(dayKeys.map((d) => [d, 0]));
  for (const pr of mergedPrs) {
    const d = pr.mergedAt.slice(0, 10);
    dayCounts.set(d, (dayCounts.get(d) || 0) + 1);
  }
  const perDay = [...dayCounts.entries()].map(([date, count]) => ({ date, count }));
  const counts = perDay.map((d) => d.count);
  const peak = perDay.reduce((best, cur) => (!best || cur.count > best.count ? cur : best), null);
  const prsPerDaySummary = {
    totalMergedPrs: mergedPrs.length,
    days: perDay.length,
    meanPerDay: perDay.length ? round1(mergedPrs.length / perDay.length) : 0,
    medianPerDay: round1(percentile(counts, 50)),
    peakDay: peak,
    perDay,
  };

  // Group merged PRs by unique issue key (branch mapping / headRefName takes precedence over title)
  const prsByIssue = new Map();
  for (const pr of mergedPrs) {
    const key = local.issueByBranch.get(pr.headRefName)
      || extractIssueKey(pr.headRefName)
      || extractIssueKey(pr.title);
    if (!key) continue;
    if (!prsByIssue.has(key)) prsByIssue.set(key, []);
    prsByIssue.get(key).push(pr);
  }

  // Metric 2 & 4: match unique issues with a start stamp (DISPATCHED ledger line or mono-package: start)
  const tasks = [];
  let ciUnavailableTasks = 0;
  for (const [issue, prs] of prsByIssue) {
    const dispatchMs = local.dispatches.get(issue) ?? null;
    const startRecordMs = startRecordByIssue.get(issue) ?? null;
    const startMs = dispatchMs ?? startRecordMs;
    if (startMs === null) continue;
    const sortedPrs = [...prs].sort((a, b) => a.mergedMs - b.mergedMs);
    const earliestPr = [...sortedPrs].sort(
      (a, b) => (Number.isFinite(a.createdMs) ? a.createdMs : a.mergedMs) - (Number.isFinite(b.createdMs) ? b.createdMs : b.mergedMs),
    )[0];
    const finalPr = sortedPrs.at(-1);
    if (finalPr.mergedMs < startMs) continue;

    const isDispatched = dispatchMs !== null;
    const collector = isDispatched
      ? (local.collectorsByIssue.get(issue) || { firstStartedAt: null, rounds: [], ciWaits: [] })
      : { firstStartedAt: null, rounds: [], ciWaits: [] };
    const details = isDispatched
      ? fetchPrTimingDetails(repo, earliestPr, finalPr, ghJson)
      : { earliestHeadPushMs: null, firstPushEventMs: null, ciRunMs: null, ciGreenMs: null, ghCheckSuitesUnavailable: false };
    if (isDispatched && details.ghCheckSuitesUnavailable) ciUnavailableTasks += 1;

    const gateAckMs = isDispatched ? (local.gateAcks.get(issue) ?? null) : null;
    const validGateAckMs = gateAckMs !== null && gateAckMs >= startMs && gateAckMs <= finalPr.mergedMs ? gateAckMs : null;

    // Real post-dispatch GitHub push time only (first PR head push / pushed event or PR creation; never local commits or review start)
    const earliestPrCreatedMs = sortedPrs.reduce(
      (min, p) => (Number.isFinite(p.createdMs) && p.createdMs >= startMs && p.createdMs <= finalPr.mergedMs && (min === null || p.createdMs < min) ? p.createdMs : min),
      null,
    );
    const pushCandidates = isDispatched
      ? [earliestPrCreatedMs, details.firstPushEventMs, details.earliestHeadPushMs]
        .filter((ms) => Number.isFinite(ms) && ms >= startMs && ms <= finalPr.mergedMs)
      : [];
    const firstPushMs = pushCandidates.length ? Math.min(...pushCandidates) : null;

    const finishedRounds = collector.rounds.filter((r) => Number.isFinite(r.doneAt) && r.doneAt >= r.admittedAt);
    const reviewRoundsMs = finishedRounds.length
      ? finishedRounds.reduce((sum, r) => sum + (r.doneAt - r.admittedAt), 0)
      : null;
    const lastReviewDoneMs = finishedRounds.length
      ? Math.max(...finishedRounds.map((r) => r.doneAt))
      : null;

    // Use only the final merged head's GitHub CI run; if GitHub is unreachable, leave unavailable instead of guessing from collector waits.
    const ciDurationMs = Number.isFinite(details.ciRunMs) ? details.ciRunMs : null;
    const ciGreenMs = Number.isFinite(details.ciGreenMs) && details.ciGreenMs >= startMs && details.ciGreenMs <= finalPr.mergedMs
      ? details.ciGreenMs
      : null;

    tasks.push({
      issue,
      prs: sortedPrs.map((p) => p.number),
      startSource: isDispatched ? "DISPATCHED" : "mono-package:start",
      startAt: new Date(startMs).toISOString(),
      mergedAt: finalPr.mergedAt,
      totalMs: finalPr.mergedMs - startMs,
      steps: {
        dispatchToGateAckMs: validGateAckMs !== null ? validGateAckMs - startMs : null,
        dispatchToFirstPushMs: isDispatched && firstPushMs !== null ? firstPushMs - startMs : null,
        reviewRoundsMs: isDispatched ? reviewRoundsMs : null,
        reviewRoundCount: isDispatched ? finishedRounds.length : 0,
        singleRoundMsList: isDispatched ? finishedRounds.map((r) => r.doneAt - r.admittedAt) : [],
        ciGreenRunMs: isDispatched ? ciDurationMs : null,
        firstPushToCiGreenMs: isDispatched && firstPushMs !== null && ciGreenMs !== null && ciGreenMs >= firstPushMs ? ciGreenMs - firstPushMs : null,
        lastReviewToMergeMs: isDispatched && lastReviewDoneMs !== null && finalPr.mergedMs >= lastReviewDoneMs ? finalPr.mergedMs - lastReviewDoneMs : null,
        ciGreenToMergeMs: isDispatched && ciGreenMs !== null && finalPr.mergedMs >= ciGreenMs ? finalPr.mergedMs - ciGreenMs : null,
      },
    });
  }
  tasks.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));

  const dispatchedTasks = tasks.filter((t) => t.startSource === "DISPATCHED");
  if (ciUnavailableTasks > 0) {
    notes.push(`GitHub check-suites unreachable for ${ciUnavailableTasks}/${dispatchedTasks.length} dispatched task(s); CI green run and CI→merge marked unavailable.`);
  }
  const prOpenToMergedMs = mergedPrs
    .filter((p) => Number.isFinite(p.createdMs) && p.mergedMs >= p.createdMs)
    .map((p) => p.mergedMs - p.createdMs);

  const ciGreenRunSummary = summarizeMinutes(dispatchedTasks.map((t) => t.steps.ciGreenRunMs));
  const ciGreenToMergeSummary = summarizeMinutes(dispatchedTasks.map((t) => t.steps.ciGreenToMergeMs));
  const firstPushToCiGreenSummary = summarizeMinutes(dispatchedTasks.map((t) => t.steps.firstPushToCiGreenMs));

  const stepRows = [
    {
      id: "dispatch_to_gate_ack",
      label: "dispatch → gate-ack",
      atomic: true,
      ...summarizeMinutes(dispatchedTasks.map((t) => t.steps.dispatchToGateAckMs)),
    },
    {
      id: "dispatch_to_first_push",
      label: "dispatch → first push",
      atomic: true,
      ...summarizeMinutes(dispatchedTasks.map((t) => t.steps.dispatchToFirstPushMs)),
    },
    {
      id: "review_rounds_total",
      label: "review rounds (total/task)",
      atomic: true,
      ...summarizeMinutes(dispatchedTasks.map((t) => t.steps.reviewRoundsMs)),
      medianRounds: round1(percentile(dispatchedTasks.filter((t) => t.steps.reviewRoundCount > 0).map((t) => t.steps.reviewRoundCount), 50)),
      perRoundMedianMin: summarizeMinutes(dispatchedTasks.flatMap((t) => t.steps.singleRoundMsList)).medianMin,
    },
    {
      id: "ci_green_run",
      label: "CI green (final head run)",
      atomic: true,
      ...ciGreenRunSummary,
      unavailableCount: ciUnavailableTasks,
      unavailable: ciGreenRunSummary.n === 0 && ciUnavailableTasks > 0,
    },
    {
      id: "last_review_to_merge",
      label: "last review → merge",
      atomic: true,
      ...summarizeMinutes(dispatchedTasks.map((t) => t.steps.lastReviewToMergeMs)),
    },
    {
      id: "ci_green_to_merge",
      label: "CI green → merge",
      atomic: true,
      ...ciGreenToMergeSummary,
      unavailableCount: ciUnavailableTasks,
      unavailable: ciGreenToMergeSummary.n === 0 && ciUnavailableTasks > 0,
    },
    {
      id: "first_push_to_ci_green",
      label: "first push → CI green (iteration span)",
      atomic: false,
      ...firstPushToCiGreenSummary,
      unavailableCount: ciUnavailableTasks,
      unavailable: firstPushToCiGreenSummary.n === 0 && ciUnavailableTasks > 0,
    },
  ];

  const slowestSteps = stepRows
    .filter((s) => s.atomic && s.n > 0 && Number.isFinite(s.medianMin))
    .sort((a, b) => b.medianMin - a.medianMin)
    .slice(0, 3);

  return {
    repo,
    root,
    window: { since: sinceBound.iso, until: untilBound.iso },
    goals: OWNER_GOALS,
    ideaToPackage: {
      summary: summarizeMinutes(ideaCycles.map((c) => c.durationMs)),
      toStartSummary: summarizeMinutes(ideaCycles.map((c) => c.ideaToStartMs)),
      cycles: ideaCycles,
    },
    taskStartToMerged: {
      summary: summarizeMinutes(tasks.map((t) => t.totalMs)),
      dispatchedSummary: summarizeMinutes(dispatchedTasks.map((t) => t.totalMs)),
      allPrOpenToMergedSummary: summarizeMinutes(prOpenToMergedMs),
      tasks,
    },
    mergedPrsPerDay: prsPerDaySummary,
    steps: stepRows,
    slowestSteps,
    notes,
  };
}

export function formatMarkdownReport(report) {
  const lines = [];
  const sinceDate = report.window.since.slice(0, 10);
  const untilDate = report.window.until.slice(0, 10);
  lines.push(`# Speed Report — ${report.repo} (${sinceDate} .. ${untilDate} UTC)`);
  lines.push("");

  const i2p = report.ideaToPackage.summary;
  const t2m = report.taskStartToMerged.summary;
  const disp = report.taskStartToMerged.dispatchedSummary;
  const prOpen = report.taskStartToMerged.allPrOpenToMergedSummary;
  const prs = report.mergedPrsPerDay;

  lines.push("## Summary vs Owner Goals");
  lines.push("");
  lines.push("| Metric | Median | P90 | Sample | Owner Goal |");
  lines.push("|---|---:|---:|---:|---:|");
  lines.push(`| idea → package | ${formatMinutes(i2p.medianMin)} | ${formatMinutes(i2p.p90Min)} | n=${i2p.n} | ≤ ${OWNER_GOALS.ideaToPackageMin} min |`);
  lines.push(`| task start → merged (DISPATCHED) | ${formatMinutes(disp.medianMin)} | ${formatMinutes(disp.p90Min)} | n=${disp.n} | ≤ ${OWNER_GOALS.taskStartToMergedMin} min |`);
  if (t2m.n > disp.n) {
    lines.push(`| task start → merged (incl. start records) | ${formatMinutes(t2m.medianMin)} | ${formatMinutes(t2m.p90Min)} | n=${t2m.n} | ≤ ${OWNER_GOALS.taskStartToMergedMin} min |`);
  }
  lines.push(`| PR opened → merged (all PRs) | ${formatMinutes(prOpen.medianMin)} | ${formatMinutes(prOpen.p90Min)} | n=${prOpen.n} | — |`);
  lines.push(`| merged PRs / day | ${prs.medianPerDay ?? "n/a"}/day (avg ${prs.meanPerDay}/day) | peak ${prs.peakDay ? `${prs.peakDay.count} (${prs.peakDay.date})` : "n/a"} | ${prs.totalMergedPrs} PRs / ${prs.days}d | ${OWNER_GOALS.mergedPrsPerDay} PR/day |`);
  lines.push("");

  lines.push("## Merged PRs per Day (UTC)");
  lines.push("");
  lines.push("| Date | Merged PRs |");
  lines.push("|---|---:|");
  for (const d of prs.perDay) lines.push(`| ${d.date} | ${d.count} |`);
  lines.push("");

  lines.push("## Per-Step Breakdown (Dispatched Tasks)");
  lines.push("");
  lines.push("| Step | Median | P90 | Sample | Notes |");
  lines.push("|---|---:|---:|---:|---|");
  for (const s of report.steps) {
    const extraParts = [];
    if (s.id === "review_rounds_total" && s.n > 0) {
      extraParts.push(`median ${s.medianRounds} rounds, ${formatMinutes(s.perRoundMedianMin)}/round`);
    } else if (!s.atomic) {
      extraParts.push("overlaps rounds + CI");
    }
    if (s.unavailable) {
      extraParts.push("unavailable (GitHub unreachable)");
    } else if (s.unavailableCount > 0) {
      extraParts.push(`${s.unavailableCount} unavailable (GitHub unreachable)`);
    }
    const medianCell = s.unavailable ? "unavailable" : formatMinutes(s.medianMin);
    const p90Cell = s.unavailable ? "unavailable" : formatMinutes(s.p90Min);
    lines.push(`| ${s.label} | ${medianCell} | ${p90Cell} | n=${s.n} | ${extraParts.join("; ")} |`);
  }
  lines.push("");

  lines.push("## 3 Slowest Steps (by Median)");
  lines.push("");
  if (report.slowestSteps.length) {
    report.slowestSteps.forEach((s, idx) => {
      lines.push(`${idx + 1}. **${s.label}** — median **${formatMinutes(s.medianMin)}** (p90 ${formatMinutes(s.p90Min)}, n=${s.n})`);
    });
  } else {
    lines.push("No stamped step intervals found in this window.");
  }

  if (report.notes.length) {
    lines.push("");
    for (const note of report.notes) lines.push(`> Note: ${note}`);
  }
  return lines.join("\n") + "\n";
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

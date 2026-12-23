#!/usr/bin/env node
// MONO-1118: Keyless local Linear outbox queue for every product running on Mono.
// Callers append deduplicated events synchronously to <root>/linear-outbox.jsonl with no network.
// watch-workers.mjs emits batched EVENT:linear-sync and enqueues daily reconcile; the orchestrator
// (or manual mono:deliver) applies entries via connected Linear MCP and confirms with `ack`.
// Write failures warn only and never block primary operations.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { atomicJson, isMain } from "./runtime.mjs";
import { awakeWindow, powerEvents } from "./qa-sleep.mjs";

export const OUTBOX_FILE_NAME = "linear-outbox.jsonl";
export const STATE_FILE_NAME = "linear-sync-state.json";
export const DEFAULT_NOTIFY_INTERVAL_SEC = 600; // 10 awake minutes
export const DEFAULT_RECONCILE_INTERVAL_SEC = 86_400; // 24 awake hours

const ISSUE_KEY_RE = /^[A-Z][A-Z0-9]{0,9}-[1-9][0-9]*$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SIZE_DAYS = Object.freeze({ XS: 1, S: 1, M: 2, L: 3, XL: 5 });
const OPTIONAL_FIELDS = [
  "issue", "repo", "pr", "prUrl", "mergeSha", "projectId", "sizeForecast",
  "dueDate", "reason", "version", "issues", "repos", "summary", "next",
];

export function formatDateIso(value = Date.now()) {
  if (typeof value === "string" && ISO_DATE_RE.test(value.trim())) return value.trim();
  const ms = typeof value === "number" ? value : Date.parse(String(value ?? ""));
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString().slice(0, 10);
}

export function formatDateRu(value = Date.now()) {
  const [y, m, d] = formatDateIso(value).split("-");
  return `${d}.${m}.${y}`;
}

export function addDaysIso(isoDate, days) {
  const base = formatDateIso(isoDate);
  const delta = Number.isFinite(days) ? Math.max(0, Math.round(days)) : 0;
  return new Date(Date.parse(`${base}T00:00:00.000Z`) + delta * 86_400_000).toISOString().slice(0, 10);
}

export function estimateDays(sizeForecast = null) {
  if (typeof sizeForecast !== "string") return null;
  const upper = sizeForecast.trim().toUpperCase();
  return Object.hasOwn(SIZE_DAYS, upper) ? SIZE_DAYS[upper] : null;
}

function normalizeIssueKey(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toUpperCase();
  return ISSUE_KEY_RE.test(trimmed) ? trimmed : null;
}

function normalizeVersion(value) {
  return String(value ?? "").trim().replace(/^v/i, "") || null;
}

function cleanText(value) {
  if (typeof value !== "string") return null;
  return value.replace(/\s*[—–]\s*/g, ": ").replace(/[—–]/g, "-").replace(/\s+/g, " ").trim() || null;
}

function normalizePrNumber(value) {
  const num = Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

function emitWarning(opts, message) {
  const warn = opts?.warn ?? ((line) => console.error(`linear-sync: warning: ${line}`));
  try { warn(message); } catch {}
  return message;
}

export function resolveOutboxRoot({ root = null, env = process.env } = {}) {
  for (const candidate of [root, env?.MONO_ORCHESTRATOR_ROOT, env?.MONO_LINEAR_SYNC_DIR]) {
    if (typeof candidate === "string" && candidate.trim()) return path.resolve(candidate.trim());
  }
  return env?.NODE_TEST_CONTEXT ? null : path.join(os.homedir(), ".mono-agent-workflow", "linear-sync");
}

export const outboxFile = (root) => path.join(path.resolve(root), OUTBOX_FILE_NAME);
export const syncStateFile = (root) => path.join(path.resolve(root), STATE_FILE_NAME);

export function stableEventId({ event, issue = null, version = null, dateIso = null } = {}) {
  if (event === "release-update") return `release-update:${normalizeVersion(version) ?? "unknown"}`;
  if (event === "reconcile") return `reconcile:${formatDateIso(dateIso ?? Date.now())}`;
  const key = normalizeIssueKey(issue);
  return `${event}:${key ?? formatDateIso(dateIso ?? Date.now())}`;
}

export function readOutbox(root) {
  const file = outboxFile(root);
  const events = new Map();
  const acked = new Set();
  let raw = "";
  try { raw = fs.readFileSync(file, "utf8"); }
  catch (err) { if (err?.code === "ENOENT") return { file, events, acked, pending: [] }; throw err; }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string" || !parsed.id) continue;
    if (parsed.type === "ack") acked.add(parsed.id);
    else if (typeof parsed.event === "string" && parsed.event && !events.has(parsed.id)) events.set(parsed.id, parsed);
  }
  return { file, events, acked, pending: [...events.values()].filter((rec) => !acked.has(rec.id)) };
}

export function readPendingOutbox(root, { issue = null } = {}) {
  if (!root) return [];
  let pending;
  try { pending = readOutbox(root).pending; } catch { return []; }
  const filterKey = normalizeIssueKey(issue);
  if (!filterKey) return pending;
  return pending.filter((rec) => rec.issue === filterKey || (Array.isArray(rec.issues) && rec.issues.includes(filterKey)));
}

export function enqueueLinearEvent(record, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const root = resolveOutboxRoot({ root: opts.root ?? record?.root ?? null, env: opts.env ?? process.env });
  if (!root) return { ok: true, queued: false, skipped: true, reason: "no-root" };

  const dateIso = record.dateIso ? formatDateIso(record.dateIso) : formatDateIso(nowMs);
  const id = record.id || stableEventId({ event: record.event, issue: record.issue, version: record.version, dateIso });
  const file = outboxFile(root);
  try {
    const current = readOutbox(root);
    if (current.events.has(id)) return { ok: true, queued: false, duplicate: true, id, file };
    const entry = { id, at: new Date(nowMs).toISOString(), date: formatDateRu(nowMs), event: record.event };
    for (const key of OPTIONAL_FIELDS) {
      const val = record[key];
      if (Array.isArray(val) ? val.length > 0 : val !== null && val !== undefined && val !== "") entry[key] = val;
    }
    fs.mkdirSync(root, { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    return { ok: true, queued: true, duplicate: false, id, record: entry, file };
  } catch (err) {
    const warning = emitWarning(opts, `outbox write failed (${id}): ${err?.message ?? err}`);
    return { ok: false, queued: false, id, file, warning };
  }
}

export function ackOutbox({ root = null, ids = [], nowMs = Date.now(), env = process.env } = {}) {
  const uniqueIds = [...new Set(
    (Array.isArray(ids) ? ids : [ids]).flatMap((item) => String(item ?? "").split(",")).map((s) => s.trim()).filter(Boolean),
  )];
  if (!uniqueIds.length) throw new Error("ack requires at least one --id <id>");
  const resolvedRoot = resolveOutboxRoot({ root, env });
  if (!resolvedRoot) throw new Error("ack requires --root <dir>");

  const current = readOutbox(resolvedRoot);
  const acked = [], alreadyAcked = [], notFound = [];
  for (const id of uniqueIds) {
    if (current.acked.has(id)) alreadyAcked.push(id);
    else if (current.events.has(id)) acked.push(id);
    else notFound.push(id);
  }
  if (acked.length > 0) {
    const ackedAt = new Date(nowMs).toISOString();
    fs.mkdirSync(resolvedRoot, { recursive: true });
    fs.appendFileSync(current.file, acked.map((id) => JSON.stringify({ type: "ack", id, ackedAt })).join("\n") + "\n", { mode: 0o600 });
  }
  return { ok: true, file: current.file, acked, alreadyAcked, notFound, remainingPending: Math.max(0, current.pending.length - acked.length) };
}

export function enqueueIssueStarted({ issueKey, root = null, sizeForecast = null, dueDate = null, projectId = null, repo = null, nowMs = Date.now(), env = process.env, warn = null } = {}) {
  const issue = normalizeIssueKey(issueKey);
  if (!issue) return { ok: true, queued: false, skipped: true, reason: "invalid-issue-key" };
  const cleanSize = typeof sizeForecast === "string" && sizeForecast.trim() ? sizeForecast.trim().toUpperCase() : null;
  const days = estimateDays(cleanSize);
  const resolvedDue = dueDate && ISO_DATE_RE.test(String(dueDate).trim())
    ? String(dueDate).trim()
    : (days ? addDaysIso(formatDateIso(nowMs), days) : null);
  return enqueueLinearEvent(
    { event: "issue-started", issue, sizeForecast: cleanSize, dueDate: resolvedDue, projectId: cleanText(projectId), repo: cleanText(repo) },
    { root, nowMs, env, warn },
  );
}

export function enqueueIssueInReview({ issueKey, root = null, repo = null, pr = null, prUrl = null, summary = null, nowMs = Date.now(), env = process.env, warn = null } = {}) {
  const issue = normalizeIssueKey(issueKey);
  if (!issue) return { ok: true, queued: false, skipped: true, reason: "invalid-issue-key" };
  return enqueueLinearEvent(
    { event: "issue-in-review", issue, repo: cleanText(repo), pr: normalizePrNumber(pr), prUrl: cleanText(prUrl), summary: cleanText(summary) },
    { root, nowMs, env, warn },
  );
}

export function enqueueIssueMerged({ issueKey, root = null, repo = null, pr = null, prUrl = null, mergeSha = null, projectId = null, summary = null, next = null, nowMs = Date.now(), env = process.env, warn = null } = {}) {
  const issue = normalizeIssueKey(issueKey);
  if (!issue) return { ok: true, queued: false, skipped: true, reason: "invalid-issue-key" };
  return enqueueLinearEvent(
    {
      event: "issue-merged", issue, repo: cleanText(repo), pr: normalizePrNumber(pr), prUrl: cleanText(prUrl),
      mergeSha: typeof mergeSha === "string" && mergeSha.trim() ? mergeSha.trim() : null,
      projectId: cleanText(projectId), summary: cleanText(summary), next: cleanText(next),
    },
    { root, nowMs, env, warn },
  );
}

export function enqueueIssueCanceled({ issueKey, reason = null, root = null, nowMs = Date.now(), env = process.env, warn = null } = {}) {
  const issue = normalizeIssueKey(issueKey);
  if (!issue) return { ok: true, queued: false, skipped: true, reason: "invalid-issue-key" };
  return enqueueLinearEvent(
    { event: "issue-canceled", issue, reason: cleanText(reason) ?? "Попытка снята, задача отменена" },
    { root, nowMs, env, warn },
  );
}

export function enqueueReleaseUpdate({ version, issues = [], projectId = null, root = null, repo = null, summary = null, nowMs = Date.now(), env = process.env, warn = null } = {}) {
  const cleanVer = normalizeVersion(version);
  if (!cleanVer) return { ok: true, queued: false, skipped: true, reason: "no-version" };
  const keys = [...new Set(
    (Array.isArray(issues) ? issues : []).map((item) => normalizeIssueKey(typeof item === "string" ? item : (item?.identifier ?? item?.key))).filter(Boolean),
  )];
  return enqueueLinearEvent(
    { event: "release-update", version: cleanVer, issues: keys, projectId: cleanText(projectId), repo: cleanText(repo), summary: cleanText(summary) },
    { root, nowMs, env, warn },
  );
}

export function enqueueReconcile({ root = null, repos = [], repo = null, nowMs = Date.now(), env = process.env, warn = null } = {}) {
  const repoList = [...new Set([...(typeof repo === "string" ? [repo] : []), ...(Array.isArray(repos) ? repos : [])].map(cleanText).filter(Boolean))];
  return enqueueLinearEvent({ event: "reconcile", dateIso: formatDateIso(nowMs), repos: repoList }, { root, nowMs, env, warn });
}

// ---- Watcher state & awake-time cadence ---------------------------------------------------

export function readLinearSyncState(root) {
  const empty = { lastEmittedAt: null, emittedIds: [], reconcileAnchorAt: null, lastReconcileAt: null };
  if (!root) return empty;
  try {
    const raw = JSON.parse(fs.readFileSync(syncStateFile(root), "utf8"));
    if (!raw || typeof raw !== "object") return empty;
    return {
      lastEmittedAt: typeof raw.lastEmittedAt === "string" ? raw.lastEmittedAt : null,
      emittedIds: Array.isArray(raw.emittedIds) ? raw.emittedIds.filter((s) => typeof s === "string" && s) : [],
      reconcileAnchorAt: typeof raw.reconcileAnchorAt === "string" ? raw.reconcileAnchorAt : null,
      lastReconcileAt: typeof raw.lastReconcileAt === "string" ? raw.lastReconcileAt : null,
    };
  } catch { return empty; }
}

export function writeLinearSyncState(root, state) {
  if (!root) return;
  try {
    atomicJson(syncStateFile(root), {
      lastEmittedAt: state.lastEmittedAt ?? null,
      emittedIds: Array.isArray(state.emittedIds) ? state.emittedIds : [],
      reconcileAnchorAt: state.reconcileAnchorAt ?? null,
      lastReconcileAt: state.lastReconcileAt ?? null,
    });
  } catch {}
}

function isAwakeElapsed(sinceIso, nowMs, intervalSec, getPower) {
  const sinceMs = Date.parse(sinceIso ?? "");
  if (!Number.isFinite(sinceMs)) return false;
  const intervalMs = Math.max(1, Number(intervalSec) || 1) * 1000;
  if (nowMs - sinceMs < intervalMs) return false;
  return awakeWindow(sinceMs, nowMs, typeof getPower === "function" ? getPower(sinceMs) : getPower).ms >= intervalMs;
}

export function isNotifyDue(state, nowMs = Date.now(), intervalSec = DEFAULT_NOTIFY_INTERVAL_SEC, getPower = powerEvents) {
  return !state?.lastEmittedAt || isAwakeElapsed(state.lastEmittedAt, nowMs, intervalSec, getPower);
}

export function isReconcileDue(state, nowMs = Date.now(), intervalSec = DEFAULT_RECONCILE_INTERVAL_SEC, getPower = powerEvents) {
  const anchor = state?.lastReconcileAt ?? state?.reconcileAnchorAt ?? null;
  return Boolean(anchor) && isAwakeElapsed(anchor, nowMs, intervalSec, getPower);
}

// ---- Compact pending instruction formatter & CLI ------------------------------------------

export function formatRecordInstruction(rec) {
  const meta = [
    rec.repo, rec.pr != null && `PR #${rec.pr}`, rec.mergeSha && `sha ${rec.mergeSha.slice(0, 7)}`,
    rec.sizeForecast && `размер ${rec.sizeForecast}`, rec.dueDate && `срок ${rec.dueDate}`,
    rec.projectId && `проект ${rec.projectId}`, rec.version && `версия ${rec.version}`,
    rec.issues?.length && `задачи: ${rec.issues.join(", ")}`, rec.repos?.length && `репо: ${rec.repos.join(", ")}`,
    rec.reason && `причина: ${rec.reason}`, rec.summary && `итог: ${rec.summary}`,
  ].filter(Boolean);
  const detail = meta.length ? ` (${meta.join("; ")})` : "";

  if (rec.event === "issue-started") {
    return `старт ${rec.issue}${detail}: переведи в In Progress (закрытую не возвращай), поставь ${rec.dueDate ? `dueDate=${rec.dueDate}` : "dueDate"} если пусто; у проекта поставь статус выполнения, startDate и targetDate если пусто.`;
  }
  if (rec.event === "issue-in-review") {
    return `ревью ${rec.issue}${detail}: переведи в статус ревью среди состояний типа started (если есть в команде; закрытую не возвращай).`;
  }
  if (rec.event === "issue-merged") {
    return `слияние ${rec.issue}${detail}: переведи в Done; для проекта (или «Тематический проект:») проверь в Linear, нет ли уже апдейта по ${rec.issue}, и опубликуй апдейт по templates/project-update.md; если закрыты все задачи проекта и он не Backlog/Paused/Canceled, закрой проект с итоговым апдейтом.`;
  }
  if (rec.event === "issue-canceled") {
    return `снятие ${rec.issue}${detail}: переведи в Canceled (закрытую Done не трогай) и оставь комментарий с причиной, если такого ещё нет.`;
  }
  if (rec.event === "release-update") {
    return `выпуск ${rec.version}${detail}: проверь в Linear, нет ли уже апдейта версии ${rec.version}, и опубликуй один апдейт выпуска по templates/project-update.md.`;
  }
  if (rec.event === "reconcile") {
    return `суточная сверка${detail}: переведи в Done открытые задачи со влитыми PR, оставь комментарий задачам In Progress без живой попытки >24 ч без смены статуса, заполни пустые targetDate, опубликуй апдейт по templates/project-update.md проектам с движением без апдейта >24 ч (проверив отсутствие свежего) и закрой проекты без открытых задач (кроме Backlog/Paused/Canceled).`;
  }
  return `${rec.event}${detail}: обнови Linear через MCP.`;
}

export function formatPendingOutput(pending, root) {
  if (!pending.length) return "linear-sync: 0 pending";
  const lines = [`linear-sync: ${pending.length} pending (${outboxFile(root)})`];
  for (const rec of pending) lines.push(`- [${rec.id}] ${rec.date || formatDateRu(rec.at)} | ${formatRecordInstruction(rec)}`);
  lines.push(`Подтверди после выполнения: node scripts/linear-sync.mjs ack --root ${JSON.stringify(root)} ${pending.map((r) => `--id ${r.id}`).join(" ")}`);
  return lines.join("\n");
}

const USAGE = `Usage: node scripts/linear-sync.mjs <command> [flags]
  pending         [--root DIR] [--issue KEY] [--json]
  ack             [--root DIR] --id ID [--id ID2 ...] [--ids ID1,ID2]
  issue-started   --issue KEY [--root DIR] [--size XS|S|M|L|XL] [--due-date YYYY-MM-DD] [--project ID] [--repo OWNER/REPO]
  issue-in-review --issue KEY [--root DIR] [--pr N] [--pr-url URL] [--repo OWNER/REPO] [--summary TEXT]
  issue-merged    --issue KEY [--root DIR] [--pr N] [--pr-url URL] [--merge-sha SHA] [--repo OWNER/REPO] [--project ID] [--summary TEXT]
  issue-canceled  --issue KEY [--reason TEXT] [--root DIR]
  release-update  --version VER [--issues KEY1,KEY2] [--project ID] [--root DIR] [--repo OWNER/REPO] [--summary TEXT]
  reconcile       [--root DIR] [--repo OWNER/REPO]
Writes local outbox records only (no network, no API key).`;

const VALUE_FLAGS = {
  "--issue": "issueKey", "--project": "projectId", "--pr-url": "prUrl", "--merge-sha": "mergeSha",
  "--size": "sizeForecast", "--due-date": "dueDate", "--reason": "reason", "--version": "version",
  "--summary": "summary", "--next": "next",
};

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") return { help: true };
  const opts = { command, ids: [], repos: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    if (flag === "--help" || flag === "-h") return { help: true };
    if (flag === "--json") { opts.json = true; continue; }
    if (flag === "--id") {
      if (i + 1 >= rest.length || rest[i + 1].startsWith("--")) throw new Error("--id requires a value");
      while (i + 1 < rest.length && !rest[i + 1].startsWith("--")) opts.ids.push(rest[++i]);
      continue;
    }
    const next = () => { if (i + 1 >= rest.length) throw new Error(`${flag} requires a value`); return rest[++i]; };
    if (flag === "--ids") opts.ids.push(next());
    else if (flag === "--root") opts.root = path.resolve(next());
    else if (flag === "--repo") opts.repos.push(next());
    else if (flag === "--pr") opts.pr = Number(next());
    else if (flag === "--issues") opts.issues = next().split(",").map((s) => s.trim()).filter(Boolean);
    else if (Object.hasOwn(VALUE_FLAGS, flag)) opts[VALUE_FLAGS[flag]] = next();
    else throw new Error(`unknown argument: ${flag}`);
  }
  if (!opts.repo && opts.repos.length) opts.repo = opts.repos[0];
  return opts;
}

const ENQUEUE_HANDLERS = {
  "issue-started": enqueueIssueStarted,
  "issue-in-review": enqueueIssueInReview,
  "issue-merged": enqueueIssueMerged,
  "issue-canceled": enqueueIssueCanceled,
  "release-update": enqueueReleaseUpdate,
  reconcile: enqueueReconcile,
};

function runCli(argv) {
  const opts = parseCliArgs(argv);
  if (opts.help) { console.log(USAGE); return; }
  if (opts.command === "pending") {
    const root = resolveOutboxRoot({ root: opts.root });
    if (!root) throw new Error("pending requires --root <dir>");
    const pending = readPendingOutbox(root, { issue: opts.issueKey ?? null });
    console.log(opts.json
      ? JSON.stringify({ root, file: outboxFile(root), count: pending.length, pending: pending.map((rec) => ({ ...rec, instruction: formatRecordInstruction(rec) })) })
      : formatPendingOutput(pending, root));
    return;
  }
  if (opts.command === "ack") { console.log(JSON.stringify(ackOutbox({ root: opts.root, ids: opts.ids }))); return; }
  const fn = ENQUEUE_HANDLERS[opts.command];
  if (!fn) throw new Error(`unknown command: ${opts.command}`);
  console.log(JSON.stringify(fn(opts)));
}

if (isMain(import.meta.url)) {
  try { runCli(process.argv.slice(2)); }
  catch (err) { console.error(`linear-sync: ${err.message}`); process.exitCode = 1; }
}

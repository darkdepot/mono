#!/usr/bin/env node
// MONO-1118: Keyless local Linear outbox queue for every product running on Mono.
// One record = one file in <root>/reports/linear-outbox/<id>.json (worker-writable reports/).
// Atomic temp+rename write; ack deletes the file; write failures warn only and never block.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { atomicJson, isMain } from "./runtime.mjs";
import { awakeWindow, powerEvents } from "./qa-sleep.mjs";

export const OUTBOX_REL_DIR = path.join("reports", "linear-outbox");
export const STATE_FILE_NAME = "linear-sync-state.json";
export const DEFAULT_NOTIFY_INTERVAL_SEC = 600; // 10 awake minutes for new records
export const DEFAULT_REMIND_INTERVAL_SEC = 3_600; // 1 awake hour reminder while non-empty
export const DEFAULT_RECONCILE_INTERVAL_SEC = 86_400; // 24 awake hours

const ISSUE_KEY_RE = /^[A-Z][A-Z0-9]{0,9}-[1-9][0-9]*$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,160}$/;
const SIZE_DAYS = Object.freeze({ XS: 1, S: 1, M: 2, L: 3, XL: 5 });
const OPTIONAL_FIELDS = [
  "issue", "attempt", "repo", "pr", "prUrl", "mergeSha", "projectId", "projects",
  "sizeForecast", "dueDate", "reason", "version", "issues", "repos", "summary",
  "next", "deployState", "projectUpdateAllowed",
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
  const delta = Number.isFinite(days) ? Math.max(0, Math.round(days)) : 0;
  return new Date(Date.parse(`${formatDateIso(isoDate)}T00:00:00.000Z`) + delta * 86_400_000).toISOString().slice(0, 10);
}

export const estimateDays = (size = null) =>
  typeof size === "string" && Object.hasOwn(SIZE_DAYS, size.trim().toUpperCase()) ? SIZE_DAYS[size.trim().toUpperCase()] : null;

const normalizeIssueKey = (v) => (typeof v === "string" && ISSUE_KEY_RE.test(v.trim()) ? v.trim().toUpperCase() : null);
const normalizeVersion = (v) => String(v ?? "").trim().replace(/^v/i, "") || null;
const safeIdPart = (v) => String(v ?? "").trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "").slice(0, 64) || null;
const cleanText = (v) => (typeof v === "string" ? v.replace(/\s*[—–]\s*/g, ": ").replace(/[—–]/g, "-").replace(/\s+/g, " ").trim() || null : null);
const normalizePosInt = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const readJsonQuiet = (f) => { if (typeof f !== "string" || !f.trim()) return null; try { return JSON.parse(fs.readFileSync(path.resolve(f.trim()), "utf8")); } catch { return null; } };
const emitWarning = (opts, msg) => { try { (opts?.warn ?? ((l) => console.error(`linear-sync: warning: ${l}`)))(msg); } catch {} return msg; };

export function resolvePreflightRoot(preflight = null, preflightFile = null) {
  const pf = (preflight && typeof preflight === "object" ? preflight : null) ?? readJsonQuiet(preflightFile);
  if (!pf || typeof pf !== "object") return null;
  if (typeof pf.root === "string" && pf.root.trim()) return path.resolve(pf.root.trim());
  const pinsFile = typeof pf.pins?.file === "string" && pf.pins.file.trim() ? path.resolve(pf.pins.file.trim()) : null;
  if (!pinsFile) return null;
  const pinsData = readJsonQuiet(pinsFile);
  if (typeof pinsData?.root === "string" && pinsData.root.trim()) return path.resolve(pinsData.root.trim());
  const dispatchDir = path.dirname(path.dirname(pinsFile));
  return path.basename(dispatchDir) === "dispatch" ? path.dirname(dispatchDir) : null;
}

export function resolveOutboxRoot({ root = null, preflight = null, preflightFile = null, pins = null, env = process.env } = {}) {
  for (const c of [root, pins?.root, resolvePreflightRoot(preflight, preflightFile), env?.MONO_ORCHESTRATOR_ROOT]) {
    if (typeof c === "string" && c.trim()) return path.resolve(c.trim());
  }
  return null;
}

export const outboxDir = (root) => path.join(path.resolve(root), OUTBOX_REL_DIR);
export const outboxRecordFile = (root, id) => path.join(outboxDir(root), `${id}.json`);
export const syncStateFile = (root) => path.join(path.resolve(root), STATE_FILE_NAME);

export function stableEventId({ event, issue = null, attempt = null, pr = null, version = null, projectId = null, dateIso = null } = {}) {
  const key = normalizeIssueKey(issue);
  const att = normalizePosInt(attempt);
  const prNum = normalizePosInt(pr);
  if (event === "issue-started" || event === "issue-canceled") return `${event}--${key ?? formatDateIso(dateIso ?? Date.now())}${att ? `--a${att}` : ""}`;
  if (event === "issue-in-review" || event === "issue-merged") return `${event}--${key ?? formatDateIso(dateIso ?? Date.now())}${prNum ? `--pr${prNum}` : ""}`;
  if (event === "release-update") {
    const ver = safeIdPart(normalizeVersion(version)) ?? "unknown";
    const proj = safeIdPart(projectId);
    return `release-update--${ver}${proj ? `--${proj}` : ""}`;
  }
  if (event === "reconcile") return `reconcile--${formatDateIso(dateIso ?? Date.now())}`;
  return `${safeIdPart(event) ?? "event"}--${key ?? formatDateIso(dateIso ?? Date.now())}`;
}

function buildEntry(record, id, nowMs) {
  const entry = { id, at: new Date(nowMs).toISOString(), date: formatDateRu(nowMs), event: record.event };
  for (const key of OPTIONAL_FIELDS) {
    const val = record[key];
    if (Array.isArray(val) ? val.length > 0 : val !== null && val !== undefined && val !== "") entry[key] = val;
  }
  return entry;
}

export function readOutbox(root, { strict = false, warn = null } = {}) {
  const dir = outboxDir(root);
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (err) {
    if (err?.code === "ENOENT") return { dir, pending: [], corrupted: [] };
    if (strict) throw new Error(`outbox unreadable (${dir}): ${err?.message ?? err}`);
    emitWarning({ warn }, `outbox unreadable (${dir}): ${err?.message ?? err}`);
    return { dir, pending: [], corrupted: [], error: err?.message ?? String(err) };
  }
  const pending = [], corrupted = [];
  for (const ent of entries) {
    if (ent.name.startsWith(".") || !ent.name.endsWith(".json")) continue;
    try {
      if (!ent.isFile()) throw new Error("not a regular file");
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, ent.name), "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.id !== "string" || !parsed.id || typeof parsed.event !== "string" || !parsed.event) {
        throw new Error("missing required fields (id, event)");
      }
      pending.push(parsed);
    } catch (err) {
      corrupted.push(ent.name);
      emitWarning({ warn }, `skipping corrupted outbox file ${ent.name}: ${err?.message ?? err}`);
    }
  }
  pending.sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")) || a.id.localeCompare(b.id));
  return { dir, pending, corrupted };
}

export function readPendingOutbox(root, { issue = null, strict = false, warn = null } = {}) {
  if (!root) return [];
  const { pending } = readOutbox(root, { strict, warn });
  const filterKey = normalizeIssueKey(issue);
  return filterKey ? pending.filter((rec) => rec.issue === filterKey || (Array.isArray(rec.issues) && rec.issues.includes(filterKey))) : pending;
}

export function enqueueLinearEvent(record, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const dateIso = record.dateIso ? formatDateIso(record.dateIso) : formatDateIso(nowMs);
  const id = record.id || stableEventId({ event: record.event, issue: record.issue, attempt: record.attempt, pr: record.pr, version: record.version, projectId: record.projectId, dateIso });
  if (!SAFE_ID_RE.test(id)) return { ok: false, queued: false, id, warning: emitWarning(opts, `invalid outbox id: ${id}`) };

  const entry = buildEntry(record, id, nowMs);
  const root = resolveOutboxRoot({ root: opts.root ?? record?.root ?? null, preflight: opts.preflight ?? null, preflightFile: opts.preflightFile ?? null, pins: opts.pins ?? null, env: opts.env ?? process.env });
  if (!root) {
    const instruction = formatRecordInstruction(entry);
    try { (opts.printInline ?? ((line) => console.error(`linear-sync: ${line}`)))(instruction); } catch {}
    return { ok: true, queued: false, inline: true, id, record: entry, instruction };
  }

  const dir = outboxDir(root), file = outboxRecordFile(root, id);
  let tmp = null;
  try {
    if (!opts.replaceIfPending && fs.existsSync(file)) return { ok: true, queued: false, duplicate: true, id, file };
    fs.mkdirSync(dir, { recursive: true });
    tmp = path.join(dir, `.tmp-${id}-${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`);
    fs.writeFileSync(tmp, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    tmp = null;
    return { ok: true, queued: true, duplicate: false, id, record: entry, file };
  } catch (err) {
    if (tmp) { try { fs.rmSync(tmp, { force: true }); } catch {} }
    return { ok: false, queued: false, id, file, warning: emitWarning(opts, `outbox write failed (${id}): ${err?.message ?? err}`) };
  }
}

export function ackOutbox({ root = null, ids = [], env = process.env } = {}) {
  const uniqueIds = [...new Set((Array.isArray(ids) ? ids : [ids]).flatMap((x) => String(x ?? "").split(",")).map((s) => s.trim()).filter(Boolean))];
  if (!uniqueIds.length) throw new Error("ack requires at least one --id <id>");
  const resolvedRoot = resolveOutboxRoot({ root, env });
  if (!resolvedRoot) throw new Error("ack requires --root <dir>");
  const dir = outboxDir(resolvedRoot), acked = [], notFound = [];
  for (const id of uniqueIds) {
    if (!SAFE_ID_RE.test(id)) throw new Error(`invalid outbox id: ${id}`);
    try { fs.unlinkSync(outboxRecordFile(resolvedRoot, id)); acked.push(id); }
    catch (err) { if (err?.code === "ENOENT") notFound.push(id); else throw err; }
  }
  return { ok: true, dir, acked, notFound, remainingPending: readOutbox(resolvedRoot, { strict: true }).pending.length };
}

export function enqueueIssueStarted({ issueKey, attempt = null, root = null, sizeForecast = null, dueDate = null, projectId = null, repo = null, nowMs = Date.now(), env = process.env, warn = null, printInline = null } = {}) {
  const issue = normalizeIssueKey(issueKey);
  if (!issue) return { ok: true, queued: false, skipped: true, reason: "invalid-issue-key" };
  const cleanSize = typeof sizeForecast === "string" && sizeForecast.trim() ? sizeForecast.trim().toUpperCase() : null;
  const days = estimateDays(cleanSize);
  const resolvedDue = dueDate && ISO_DATE_RE.test(String(dueDate).trim()) ? String(dueDate).trim() : (days ? addDaysIso(formatDateIso(nowMs), days) : null);
  return enqueueLinearEvent({ event: "issue-started", issue, attempt: normalizePosInt(attempt), sizeForecast: cleanSize, dueDate: resolvedDue, projectId: cleanText(projectId), repo: cleanText(repo) }, { root, nowMs, env, warn, printInline });
}

export function enqueueIssueInReview({ issueKey, root = null, preflight = null, preflightFile = null, pins = null, repo = null, pr = null, prUrl = null, summary = null, nowMs = Date.now(), env = process.env, warn = null, printInline = null } = {}) {
  const issue = normalizeIssueKey(issueKey);
  if (!issue) return { ok: true, queued: false, skipped: true, reason: "invalid-issue-key" };
  return enqueueLinearEvent({ event: "issue-in-review", issue, repo: cleanText(repo), pr: normalizePosInt(pr), prUrl: cleanText(prUrl), summary: cleanText(summary) }, { root, preflight, preflightFile, pins, nowMs, env, warn, printInline });
}

export function enqueueIssueMerged({ issueKey, root = null, preflight = null, preflightFile = null, pins = null, repo = null, pr = null, prUrl = null, mergeSha = null, projectId = null, summary = null, next = null, deployState = null, projectUpdateAllowed = null, replaceIfPending = false, nowMs = Date.now(), env = process.env, warn = null, printInline = null } = {}) {
  const issue = normalizeIssueKey(issueKey);
  if (!issue) return { ok: true, queued: false, skipped: true, reason: "invalid-issue-key" };
  return enqueueLinearEvent({
    event: "issue-merged", issue, repo: cleanText(repo), pr: normalizePosInt(pr), prUrl: cleanText(prUrl),
    mergeSha: typeof mergeSha === "string" && mergeSha.trim() ? mergeSha.trim() : null,
    projectId: cleanText(projectId), summary: cleanText(summary), next: cleanText(next), deployState: cleanText(deployState),
    ...(typeof projectUpdateAllowed === "boolean" ? { projectUpdateAllowed } : {}),
  }, { root, preflight, preflightFile, pins, replaceIfPending, nowMs, env, warn, printInline });
}

export function enqueueIssueCanceled({ issueKey, attempt = null, reason = null, root = null, nowMs = Date.now(), env = process.env, warn = null, printInline = null } = {}) {
  const issue = normalizeIssueKey(issueKey);
  if (!issue) return { ok: true, queued: false, skipped: true, reason: "invalid-issue-key" };
  return enqueueLinearEvent({ event: "issue-canceled", issue, attempt: normalizePosInt(attempt), reason: cleanText(reason) ?? "Попытка снята, задача отменена" }, { root, nowMs, env, warn, printInline });
}

export function enqueueReleaseUpdate({ version, issues = [], projectId = null, projects = [], root = null, repo = null, summary = null, nowMs = Date.now(), env = process.env, warn = null, printInline = null } = {}) {
  const cleanVer = normalizeVersion(version);
  if (!cleanVer) return { ok: true, queued: false, skipped: true, reason: "no-version" };
  const keys = [...new Set((Array.isArray(issues) ? issues : []).map((x) => normalizeIssueKey(typeof x === "string" ? x : (x?.identifier ?? x?.key))).filter(Boolean))];
  const projList = [...new Set((Array.isArray(projects) ? projects : []).map(cleanText).filter(Boolean))];
  return enqueueLinearEvent({ event: "release-update", version: cleanVer, issues: keys, projectId: cleanText(projectId), projects: projList, repo: cleanText(repo), summary: cleanText(summary) }, { root, nowMs, env, warn, printInline });
}

export function enqueueReconcile({ root = null, repos = [], repo = null, nowMs = Date.now(), env = process.env, warn = null, printInline = null } = {}) {
  const repoList = [...new Set([...(typeof repo === "string" ? [repo] : []), ...(Array.isArray(repos) ? repos : [])].map(cleanText).filter(Boolean))];
  return enqueueLinearEvent({ event: "reconcile", dateIso: formatDateIso(nowMs), repos: repoList }, { root, nowMs, env, warn, printInline });
}

// ---- Watcher state & awake-time cadence ---------------------------------------------------

export function readLinearSyncState(root) {
  const empty = { lastEmittedAt: null, emittedIds: [], reconcileAnchorAt: null, lastReconcileAt: null };
  const raw = root ? readJsonQuiet(syncStateFile(root)) : null;
  if (!raw || typeof raw !== "object") return empty;
  return {
    lastEmittedAt: typeof raw.lastEmittedAt === "string" ? raw.lastEmittedAt : null,
    emittedIds: Array.isArray(raw.emittedIds) ? raw.emittedIds.filter((s) => typeof s === "string" && s) : [],
    reconcileAnchorAt: typeof raw.reconcileAnchorAt === "string" ? raw.reconcileAnchorAt : null,
    lastReconcileAt: typeof raw.lastReconcileAt === "string" ? raw.lastReconcileAt : null,
  };
}

export function writeLinearSyncState(root, state) {
  if (!root) return;
  try {
    atomicJson(syncStateFile(root), {
      lastEmittedAt: state.lastEmittedAt ?? null, emittedIds: Array.isArray(state.emittedIds) ? state.emittedIds : [],
      reconcileAnchorAt: state.reconcileAnchorAt ?? null, lastReconcileAt: state.lastReconcileAt ?? null,
    });
  } catch {}
}

function isAwakeElapsed(sinceIso, nowMs, intervalSec, getPower) {
  const sinceMs = Date.parse(sinceIso ?? "");
  if (!Number.isFinite(sinceMs)) return false;
  const intervalMs = Math.max(1, Number(intervalSec) || 1) * 1000;
  return nowMs - sinceMs >= intervalMs && awakeWindow(sinceMs, nowMs, typeof getPower === "function" ? getPower(sinceMs) : getPower).ms >= intervalMs;
}

export const isNotifyDue = (state, nowMs = Date.now(), intervalSec = DEFAULT_NOTIFY_INTERVAL_SEC, getPower = powerEvents) =>
  !state?.lastEmittedAt || isAwakeElapsed(state.lastEmittedAt, nowMs, intervalSec, getPower);

export const isRemindDue = (state, nowMs = Date.now(), intervalSec = DEFAULT_REMIND_INTERVAL_SEC, getPower = powerEvents) =>
  Boolean(state?.lastEmittedAt) && isAwakeElapsed(state.lastEmittedAt, nowMs, intervalSec, getPower);

export const isReconcileDue = (state, nowMs = Date.now(), intervalSec = DEFAULT_RECONCILE_INTERVAL_SEC, getPower = powerEvents) => {
  const anchor = state?.lastReconcileAt ?? state?.reconcileAnchorAt ?? null;
  return Boolean(anchor) && isAwakeElapsed(anchor, nowMs, intervalSec, getPower);
};

// ---- Compact pending instruction formatter & CLI ------------------------------------------

export function formatRecordInstruction(rec) {
  const meta = [
    rec.attempt && `попытка ${rec.attempt}`, rec.repo, rec.pr != null && `PR #${rec.pr}`,
    rec.mergeSha && `sha ${rec.mergeSha.slice(0, 7)}`, rec.sizeForecast && `размер ${rec.sizeForecast}`,
    rec.dueDate && `срок ${rec.dueDate}`, rec.projectId && `проект ${rec.projectId}`,
    rec.projects?.length && `проекты: ${rec.projects.join(", ")}`, rec.version && `версия ${rec.version}`,
    rec.issues?.length && `задачи: ${rec.issues.join(", ")}`, rec.repos?.length && `репо: ${rec.repos.join(", ")}`,
    rec.deployState && `статус: ${rec.deployState}`, rec.reason && `причина: ${rec.reason}`, rec.summary && `итог: ${rec.summary}`,
  ].filter(Boolean);
  const detail = meta.length ? ` (${meta.join("; ")})` : "";

  if (rec.event === "issue-started") {
    return `старт ${rec.issue}${detail}: переведи в In Progress (закрытую не возвращай), поставь ${rec.dueDate ? `dueDate=${rec.dueDate}` : "dueDate"} если пусто; у проекта поставь статус выполнения, startDate и targetDate если пусто; если срок задачи позже targetDate проекта или проект просрочен, обнови targetDate с короткой причиной в апдейте (templates/project-update.md).`;
  }
  if (rec.event === "issue-in-review") {
    return `ревью ${rec.issue}${detail}: переведи в статус ревью среди состояний типа started (если есть в команде; закрытую не возвращай).`;
  }
  if (rec.event === "issue-merged") {
    if (rec.projectUpdateAllowed === false) {
      return `слияние ${rec.issue}${detail}: переведи в Done; апдейт и закрытие проекта пока не публикуй (для целей с выкладкой и обычных PR пака жди подтверждённого итога по skills/deploy/references/project-update.md).`;
    }
    return `слияние ${rec.issue}${detail}: переведи в Done; проверь отсутствие дубля апдейта и оформи апдейт/завершение строго по skills/deploy/references/project-update.md и templates/project-update.md (для целей с выкладкой только после подтверждённого итога; не завершай тематический проект, Backlog/Paused/Canceled и проект, где все задачи отменены).`;
  }
  if (rec.event === "issue-canceled") {
    return `снятие ${rec.issue}${detail}: переведи в Canceled (закрытую Done не трогай) и оставь комментарий с причиной, если его ещё нет.`;
  }
  if (rec.event === "release-update") {
    return `выпуск ${rec.version}${detail}: действуй по skills/deploy/references/pack.md (Release closeout) и templates/project-update.md; для задач без апдейта напиши обычный апдейт (без закрытия проекта), а если апдейты по задачам уже есть, общий апдейт выпуска только перечисляет версию и ссылки без повторов (сначала проверь отсутствие такого апдейта).`;
  }
  if (rec.event === "reconcile") {
    return `суточная сверка${detail}: переведи в Done открытые задачи со влитыми PR, оставь комментарий задачам In Progress без живой попытки >24 ч без смены статуса, заполни пустые targetDate, для просроченных проектов и сроков задач позже targetDate обнови срок с короткой причиной в апдейте, напиши апдейт проектам с движением без апдейта >24 ч (проверив отсутствие свежего, templates/project-update.md) и закрой завершённые проекты по skills/deploy/references/project-update.md (кроме Backlog/Paused/Canceled, тематических и где все задачи отменены).`;
  }
  return `${rec.event}${detail}: обнови Linear через MCP.`;
}

export function formatPendingOutput(pending, root) {
  if (!pending.length) return "linear-sync: 0 pending";
  const lines = [`linear-sync: ${pending.length} pending (${outboxDir(root)})`];
  for (const rec of pending) lines.push(`- [${rec.id}] ${rec.date || formatDateRu(rec.at)} | ${formatRecordInstruction(rec)}`);
  lines.push(`Подтверди после выполнения: node scripts/linear-sync.mjs ack --root ${JSON.stringify(root)} ${pending.map((r) => `--id ${r.id}`).join(" ")}`);
  return lines.join("\n");
}

const USAGE = `Usage: node scripts/linear-sync.mjs <command> [flags]
  pending         --root DIR [--issue KEY] [--json]
  ack             --root DIR --id ID [--id ID2 ...] [--ids ID1,ID2]
  issue-started   --issue KEY [--attempt N] [--root DIR] [--size XS|S|M|L|XL] [--due-date YYYY-MM-DD] [--project ID] [--repo OWNER/REPO]
  issue-in-review --issue KEY [--pr N] [--pr-url URL] [--root DIR] [--repo OWNER/REPO] [--summary TEXT]
  issue-merged    --issue KEY [--pr N] [--pr-url URL] [--merge-sha SHA] [--root DIR] [--repo OWNER/REPO] [--project ID] [--summary TEXT]
  issue-canceled  --issue KEY [--attempt N] [--reason TEXT] [--root DIR]
  release-update  --version VER [--issues KEY1,KEY2] [--project ID] [--projects P1,P2] [--root DIR] [--repo OWNER/REPO]
  reconcile       [--root DIR] [--repo OWNER/REPO]
Stores one file per record in <root>/reports/linear-outbox/<id>.json (no network, no API key).`;

const VALUE_FLAGS = {
  "--issue": "issueKey", "--project": "projectId", "--pr-url": "prUrl", "--merge-sha": "mergeSha",
  "--size": "sizeForecast", "--due-date": "dueDate", "--reason": "reason", "--version": "version",
  "--summary": "summary", "--next": "next", "--deploy-state": "deployState",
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
    else if (flag === "--preflight") opts.preflightFile = path.resolve(next());
    else if (flag === "--repo") opts.repos.push(next());
    else if (flag === "--pr") opts.pr = Number(next());
    else if (flag === "--attempt") opts.attempt = Number(next());
    else if (flag === "--issues") opts.issues = next().split(",").map((s) => s.trim()).filter(Boolean);
    else if (flag === "--projects") opts.projects = next().split(",").map((s) => s.trim()).filter(Boolean);
    else if (Object.hasOwn(VALUE_FLAGS, flag)) opts[VALUE_FLAGS[flag]] = next();
    else throw new Error(`unknown argument: ${flag}`);
  }
  if (!opts.repo && opts.repos.length) opts.repo = opts.repos[0];
  return opts;
}

const ENQUEUE_HANDLERS = {
  "issue-started": enqueueIssueStarted, "issue-in-review": enqueueIssueInReview,
  "issue-merged": enqueueIssueMerged, "issue-canceled": enqueueIssueCanceled,
  "release-update": enqueueReleaseUpdate, reconcile: enqueueReconcile,
};

function runCli(argv) {
  const opts = parseCliArgs(argv);
  if (opts.help) { console.log(USAGE); return; }
  if (opts.command === "pending") {
    const root = resolveOutboxRoot({ root: opts.root, preflightFile: opts.preflightFile });
    if (!root) throw new Error("pending requires --root <dir>");
    const pending = readPendingOutbox(root, { issue: opts.issueKey ?? null, strict: true });
    console.log(opts.json
      ? JSON.stringify({ root, dir: outboxDir(root), count: pending.length, pending: pending.map((rec) => ({ ...rec, instruction: formatRecordInstruction(rec) })) })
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

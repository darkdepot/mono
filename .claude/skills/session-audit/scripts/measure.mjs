// Delivery measurement (`measure`) for the session-audit project skill (U1/U3/R9).
// Reads raw Claude/Codex sessions (including .jsonl.zst), orchestrator collector logs,
// review receipts, release-verification records, and read-only GitHub API data; persists
// observations in the data root so repeated runs on the same window are byte-for-byte identical.

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

import {
  AuditError, checkName, isDirectory, isFile, orchestratorRoot, readJson, readLines,
  safeFile, stateRoot, writeJsonAtomic,
} from "./lib.mjs";
import { codexOutputText, commandStrings } from "./records.mjs";
import { claudeProjectRoots, codexRoots, taskOf } from "./sessions.mjs";
import { setup } from "./commands.mjs";

export const MEASURE_SCHEMA = 1;
const FIVE_MIN_MS = 5 * 60_000;
const WAIT_CMD = /\bwait-round\b|\bship-pr\.mjs\s+ready\b|\bgate\.mjs\s+ship\b|\bgh\s+(?:pr\s+checks\b[^\n]*--watch|run\s+watch)\b/;
const DRAFT_EXIT_CMD = /\bship-pr\.mjs\s+ready\b|\bgate\.mjs\s+ship\b|\bgh\s+(?:pr\s+checks\b[^\n]*--watch|run\s+watch)\b/;
const STILL_RUNNING_RE = /Process running\b|still running\b|running in background/i;
const PTY_SID_RE = /(?:session ID|with ID:?)\s+([A-Za-z0-9._-]+)/i;
const POLL_CMD_RE = /\b(?:wait-round|ship-pr\.mjs\s+ready|gate\.mjs\s+ship|gh\s+(?:pr\s+checks|run\s+(?:list|view|watch)|pr\s+view|api\b[^\n]*(?:check-runs|check-suites|status|pulls))|sleep\b|ps\b)\b/i;
const WORK_CMD_RE = /\b(?:git\s+(?:add|commit|push|rebase|merge|checkout)|npm\s+test|node\s+--test)\b/i;
const NON_SUCCESS_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "action_required", "stale", "startup_failure"]);
const ISSUE_KEY_RE = /\b([A-Z][A-Z0-9]*-[1-9][0-9]*)\b/g;
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

// Reference numbers from the 01-14.12.2026 audit (MONO-880 context snapshot).
export const BASELINE_DEC_01_14 = Object.freeze({
  window: { start: "2026-12-01T00:00:00.000Z", end: "2026-12-14T23:59:59.999Z" },
  products: Object.freeze({
    mono: Object.freeze({
      mergedTasks: 79,
      launchToMergeMedianHours: 3.17,
      launchToMergeP90Hours: 9.6,
      buckets: Object.freeze({ queueShare: 0.088, validHostRunShare: 0.138, wastedHostRunShare: 0.08, ciAndBotShare: 0.089 }),
      hostRuns: 293,
      hostVerificationHours: 97.9,
      ciValidateAfterDec12MedianMin: 1.3,
      ciValidateAfterDec12P90Min: 4.0,
      ciValidateBeforeDec12MedianMin: 13.6,
      workerInputTokensTotal: 6_571_000_000,
      workerThreads: 118,
      cacheShare: 0.9934,
      waitInputShare: 0.55,
      waitInputShareFromDec12LowerBound: 0.30,
    }),
    whispr: Object.freeze({ mergedTasks: 49, launchToMergeMedianHours: 1.21 }),
    zeni: Object.freeze({ mergedTasks: 9, launchToMergeMedianHours: 14.35 }),
  }),
  missingInReference: Object.freeze([
    "ciReadiness: время готовности CI от отправки головы до первого и последнего итога с зазором к запросу круга в отчёте за 01–14.12.2026 не считалось",
    "verificationAndCiShare: доля проверки и ожидания её результата вместе с CI одним числом в отчёте за 01–14.12.2026 не считалась",
  ]),
});

// ---------------------------------------------------------------- dates & math

export function parseUtcBound(value, isEnd) {
  if (typeof value !== "string" || !value.trim()) throw new AuditError(`missing UTC ${isEnd ? "--to" : "--from"} bound`);
  const raw = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const iso = `${raw}T${isEnd ? "23:59:59.999" : "00:00:00.000"}Z`;
    const date = new Date(iso);
    if (Number.isNaN(date.getTime()) || !date.toISOString().startsWith(`${raw}T`)) {
      throw new AuditError(`invalid UTC date: ${value}`);
    }
    return { iso: date.toISOString(), ms: date.getTime() };
  }
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(raw)) {
    throw new AuditError(`timestamp must include UTC timezone (Z or offset): ${value}`);
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throw new AuditError(`invalid UTC timestamp: ${value}`);
  return { iso: new Date(ms).toISOString(), ms };
}

export function percentile(values, p) {
  const nums = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!nums.length) return null;
  if (nums.length === 1) return nums[0];
  const rank = (p / 100) * (nums.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return nums[low];
  return Math.round(nums[low] + (nums[high] - nums[low]) * (rank - low));
}

export function mergeIntervals(intervals) {
  const valid = intervals
    .filter((iv) => iv && Number.isFinite(iv[0]) && Number.isFinite(iv[1]) && iv[1] >= iv[0])
    .map((iv) => [iv[0], iv[1]])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [start, end] of valid) {
    if (!merged.length || start > merged.at(-1)[1]) merged.push([start, end]);
    else if (end > merged.at(-1)[1]) merged.at(-1)[1] = end;
  }
  let totalMs = 0;
  for (const [start, end] of merged) totalMs += end - start;
  return { intervals: merged, totalMs };
}

function windowSlug(fromIso, toIso) {
  return checkName(`${fromIso}__${toIso}`.replace(/:/g, "-"), "measurement window");
}

function round(value, digits = 4) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function minMax(values) {
  let min = null;
  let max = null;
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    if (min === null || v < min) min = v;
    if (max === null || v > max) max = v;
  }
  return { min, max };
}

function writeTextAtomic(root, segments, text) {
  const file = safeFile(root, segments);
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temp, text, { flag: "wx" });
  fs.renameSync(temp, file);
  return file;
}

// ---------------------------------------------------------------- product & GitHub

const PRODUCT_ALIASES = { mono: "mono-agent-workflow", "mono-agent-workflow": "mono-agent-workflow", whispr: "whispr", zeni: "zeni" };

export function resolveProductDir(orchRoot, product) {
  if (typeof product !== "string" || !product.trim()) throw new AuditError("measure needs --product <name>");
  const requested = checkName(product.trim(), "product");
  const key = requested.toLowerCase();
  const alias = PRODUCT_ALIASES[key] || null;
  if (isDirectory(orchRoot)) {
    const entries = fs.readdirSync(orchRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    if (entries.includes(requested)) return checkName(requested, "product");
    if (alias && entries.includes(alias)) return checkName(alias, "product");
    const ciMatch = entries.find((name) => name.toLowerCase() === key) || (alias && entries.find((name) => name.toLowerCase() === alias.toLowerCase()));
    if (ciMatch) return checkName(ciMatch, "product");
  }
  return checkName(alias || key, "product");
}

function canonicalProductKey(product, productDir) {
  const lower = String(product || productDir || "").toLowerCase();
  if (lower === "mono" || lower === "mono-agent-workflow") return "mono";
  if (lower === "whispr") return "whispr";
  if (lower === "zeni") return "zeni";
  return lower;
}

function defaultGhJson(args, env) {
  const output = execFileSync("gh", args, { env, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] });
  return JSON.parse(output);
}

function fetchMergedPrs(repo, from, to, ghJson) {
  const merged = [];
  for (let page = 1; page <= 50; page += 1) {
    const batch = ghJson(["api", `repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`]);
    if (!Array.isArray(batch) || !batch.length) break;
    let oldestUpdated = Infinity;
    for (const pr of batch) {
      const updatedMs = Date.parse(pr.updated_at);
      if (Number.isFinite(updatedMs) && updatedMs < oldestUpdated) oldestUpdated = updatedMs;
      const mergedMs = Date.parse(pr.merged_at);
      if (!Number.isFinite(mergedMs)) continue;
      if (mergedMs >= from.ms && mergedMs <= to.ms) {
        merged.push({
          number: pr.number,
          title: pr.title || "",
          headRefName: pr.head?.ref || "",
          headSha: pr.head?.sha || "",
          baseRefName: pr.base?.ref || "",
          createdAt: pr.created_at || null,
          mergedAt: new Date(mergedMs).toISOString(),
          url: pr.html_url || null,
        });
      }
    }
    if (batch.length < 100 || oldestUpdated < from.ms) break;
  }
  merged.sort((a, b) => a.mergedAt.localeCompare(b.mergedAt) || a.number - b.number);
  return merged;
}

function fetchCheckSuites(repo, sha, ghJson) {
  const suites = [];
  for (let page = 1; page <= 20; page += 1) {
    const response = ghJson(["api", `repos/${repo}/commits/${sha}/check-suites?per_page=100&page=${page}`]);
    const list = Array.isArray(response?.check_suites) ? response.check_suites : Array.isArray(response) ? response : [];
    for (const suite of list) {
      const runAttempt = suite.run_attempt ?? suite.runAttempt;
      const workflowId = suite.workflow_id ?? suite.workflowId;
      const workflowName = suite.workflow_name ?? suite.workflowName ?? suite.name;
      suites.push({
        id: suite.id ?? null,
        appSlug: suite.app?.slug ?? null,
        headSha: suite.head_sha ?? sha,
        status: suite.status ?? null,
        conclusion: suite.conclusion ?? null,
        createdAt: suite.created_at ?? null,
        updatedAt: suite.updated_at ?? null,
        latestCheckRunsCount: Number.isFinite(suite.latest_check_runs_count) ? suite.latest_check_runs_count : 0,
        rerequestable: Boolean(suite.rerequestable),
        ...(Number.isFinite(runAttempt) ? { runAttempt } : {}),
        ...(workflowId != null ? { workflowId } : {}),
        ...(workflowName ? { workflowName } : {}),
      });
    }
    if (list.length < 100 || (Number.isFinite(response?.total_count) && suites.length >= response.total_count)) break;
  }
  // Enrich GitHub Actions check suites with workflow identity & run_attempt when available.
  if (suites.some((s) => s.appSlug === "github-actions" && s.latestCheckRunsCount > 0)) {
    try {
      const runsResp = ghJson(["api", `repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`]);
      const runs = Array.isArray(runsResp?.workflow_runs) ? runsResp.workflow_runs : [];
      const bySuiteId = new Map();
      for (const run of runs) {
        if (run?.check_suite_id == null) continue;
        const prev = bySuiteId.get(run.check_suite_id);
        const attempt = Number.isFinite(run.run_attempt) ? run.run_attempt : 1;
        if (!prev || attempt > prev.runAttempt) {
          bySuiteId.set(run.check_suite_id, {
            workflowId: run.workflow_id ?? null,
            workflowName: run.name || null,
            runAttempt: attempt,
          });
        }
      }
      for (const suite of suites) {
        const meta = bySuiteId.get(suite.id);
        if (!meta) continue;
        if (suite.workflowId == null && meta.workflowId != null) suite.workflowId = meta.workflowId;
        if (!suite.workflowName && meta.workflowName) suite.workflowName = meta.workflowName;
        if (!Number.isFinite(suite.runAttempt) && Number.isFinite(meta.runAttempt)) suite.runAttempt = meta.runAttempt;
      }
    } catch { /* optional enrichment; check-suites alone remains valid */ }
  }
  suites.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || Number(a.id || 0) - Number(b.id || 0));
  return suites;
}

// ---------------------------------------------------------------- raw session reader

function* streamSessionLines(file) {
  if (file.endsWith(".zst")) {
    const raw = fs.readFileSync(file);
    const text = zlib.zstdDecompressSync(raw).toString("utf8");
    const parts = text.split("\n");
    const endedWithNewline = text.endsWith("\n");
    for (let i = 0; i < parts.length; i += 1) {
      const complete = i < parts.length - 1 || endedWithNewline;
      if (i === parts.length - 1 && parts[i] === "") break;
      yield { text: parts[i], lineNo: i + 1, complete };
    }
    return;
  }
  for (const line of readLines(file)) yield line;
}

function normalizeClaudeUsage(u) {
  if (!u || typeof u !== "object") return null;
  const input = (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0);
  const cached = Number(u.cache_read_input_tokens) || 0;
  const cacheWrite = Number(u.cache_creation_input_tokens) || 0;
  const output = Number(u.output_tokens) || 0;
  if (input < 0 || cached < 0 || output < 0) return null;
  return { inputTokens: input, cachedTokens: Math.min(cached, input), cacheWriteTokens: cacheWrite, outputTokens: output };
}

function normalizeCodexUsage(u) {
  if (!u || typeof u !== "object") return null;
  const input = Number(u.input_tokens) || 0;
  const cached = Number(u.cached_input_tokens) || 0;
  const cacheWrite = Number(u.cache_write_input_tokens) || 0;
  const output = Number(u.output_tokens) || 0;
  if (input < 0 || cached < 0 || output < 0) return null;
  return { inputTokens: input, cachedTokens: Math.min(cached, input), cacheWriteTokens: cacheWrite, outputTokens: output };
}

function usageSum(u) {
  return (u?.inputTokens || 0) + (u?.outputTokens || 0);
}

function parseToolArgs(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch { return null; }
}

function claudeResultText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (typeof b === "string" ? b : b?.text || "")).join("\n");
}

// Parse one or more files of a single session (Claude or Codex, .jsonl or .jsonl.zst).
// Unknown record types are ignored; unreadable or corrupt files go into `skipped`.
export function parseRawSessionFiles(files, host, skipped) {
  const sortedFiles = [...files].sort();
  let sessionId = null;
  let cwd = null;
  let entrypoint = null;
  let originator = null;
  let source = null;
  let sawCodexMeta = false;
  let firstTs = null;
  let lastTs = null;
  const noteTs = (ms) => {
    if (!Number.isFinite(ms)) return;
    if (firstTs === null || ms < firstTs) firstTs = ms;
    if (lastTs === null || ms > lastTs) lastTs = ms;
  };

  // Claude state
  const claudeByMsgId = new Map();
  const claudeResultFallback = [];
  const claudePendingWait = new Map();
  const claudePendingBgCheck = new Map();
  const claudePendingBgPoll = new Map();
  const claudeBgWaits = [];
  // Codex state
  const codexByResponseId = new Map();
  const codexTokenCountCalls = [];
  const codexTurnSegments = [[]];
  let codexCurrentThreadId = null;
  const codexSeenIds = new Set();
  let codexPrevTotal = null;
  const codexPendingWait = new Map();
  const codexPendingBgCheck = new Map();
  const codexPendingBgPoll = new Map();
  const codexBgWaits = [];
  const codexWaitInitTs = [];
  const codexMidWaitPollTs = [];

  const waitIntervals = [];
  let validFiles = 0;

  const closeBgWait = (list, bg, endTs) => {
    const idx = list.indexOf(bg);
    if (idx >= 0) list.splice(idx, 1);
    const end = Number.isFinite(endTs) && endTs >= bg.start ? endTs : bg.lastSeenTs;
    if (Number.isFinite(end) && end >= bg.start) {
      waitIntervals.push({ kind: bg.kind, start: bg.start, end });
    }
  };

  // Order multi-file sessions chronologically by first timestamp (computed once per file).
  let orderedFiles = sortedFiles;
  if (sortedFiles.length > 1) {
    const firstTsByFile = new Map();
    for (const f of sortedFiles) {
      let earliest = Infinity;
      try {
        for (const { text } of streamSessionLines(f)) {
          if (!text.trim()) continue;
          let r;
          try { r = JSON.parse(text); } catch { continue; }
          const ms = Date.parse(r?.timestamp || r?.payload?.timestamp || "");
          if (Number.isFinite(ms)) { earliest = ms; break; }
        }
      } catch { /* fall through */ }
      firstTsByFile.set(f, earliest);
    }
    orderedFiles = [...sortedFiles].sort((a, b) => firstTsByFile.get(a) - firstTsByFile.get(b) || a.localeCompare(b));
  }

  for (const file of orderedFiles) {
    let parsedRecords = 0;
    let badLines = 0;
    try {
      for (const { text, lineNo, complete } of streamSessionLines(file)) {
        if (!text.trim()) continue;
        let record;
        try { record = JSON.parse(text); } catch {
          if (!complete && parsedRecords > 0) continue;
          badLines += 1;
          continue;
        }
        if (!record || typeof record !== "object" || Array.isArray(record)) { badLines += 1; continue; }
        parsedRecords += 1;
        const ts = Date.parse(record.timestamp || record.payload?.timestamp || "");
        noteTs(ts);

        if (host === "claude") {
          if (record.sessionId && !sessionId) sessionId = record.sessionId;
          if (record.cwd && !cwd) cwd = record.cwd;
          if (record.entrypoint && !entrypoint) entrypoint = record.entrypoint;
          if (record.type === "assistant") {
            const content = Array.isArray(record.message?.content) ? record.message.content : [];
            let isWaitInit = false;
            let isMidWaitPoll = false;
            for (const block of content) {
              if (block?.type !== "tool_use") continue;
              if (block.name === "Bash") {
                const cmd = String(block.input?.command || "");
                if (WAIT_CMD.test(cmd)) {
                  const kind = DRAFT_EXIT_CMD.test(cmd) ? "draft-exit" : "round";
                  const existingBg = claudeBgWaits.find((bg) => bg.kind === kind);
                  if (existingBg) {
                    isMidWaitPoll = true;
                    if (block.id) claudePendingBgPoll.set(block.id, existingBg);
                  } else {
                    isWaitInit = true;
                    if (block.id && Number.isFinite(ts)) claudePendingWait.set(block.id, { kind, start: ts });
                  }
                } else if (claudeBgWaits.length > 0) {
                  if (POLL_CMD_RE.test(cmd)) {
                    isMidWaitPoll = true;
                    if (block.id) claudePendingBgPoll.set(block.id, claudeBgWaits.at(-1));
                  } else if (WORK_CMD_RE.test(cmd)) {
                    for (const bg of [...claudeBgWaits]) closeBgWait(claudeBgWaits, bg, bg.lastSeenTs);
                  }
                }
              } else if ((block.name === "TaskOutput" || block.name === "BashOutput") && claudeBgWaits.length > 0) {
                const sid = block.input?.task_id ?? block.input?.bash_id ?? block.input?.shell_id ?? null;
                const matchedBg = sid != null
                  ? (claudeBgWaits.find((bg) => bg.ptySessionId === String(sid)) || claudeBgWaits.find((bg) => bg.ptySessionId === null) || null)
                  : claudeBgWaits.at(-1);
                if (matchedBg && block.id) {
                  isMidWaitPoll = true;
                  claudePendingBgCheck.set(block.id, matchedBg);
                }
              } else if ((block.name === "Edit" || block.name === "Write") && claudeBgWaits.length > 0) {
                for (const bg of [...claudeBgWaits]) closeBgWait(claudeBgWaits, bg, bg.lastSeenTs);
              }
            }
            const usage = normalizeClaudeUsage(record.message?.usage);
            if (usage) {
              const id = record.message?.id || record.uuid || `claude:${file}:${lineNo}`;
              const prev = claudeByMsgId.get(id);
              if (!prev || usageSum(usage) > usageSum(prev)) {
                claudeByMsgId.set(id, {
                  id,
                  ts: Number.isFinite(ts) ? ts : (prev?.ts ?? null),
                  ...usage,
                  isWaitInit: isWaitInit || Boolean(prev?.isWaitInit),
                  isMidWaitPoll: isMidWaitPoll || Boolean(prev?.isMidWaitPoll),
                });
              } else {
                if (isWaitInit) prev.isWaitInit = true;
                if (isMidWaitPoll) prev.isMidWaitPoll = true;
              }
            }
          } else if (record.type === "user") {
            const content = Array.isArray(record.message?.content) ? record.message.content : [];
            for (const block of content) {
              if (block?.type !== "tool_result") continue;
              const out = claudeResultText(block.content);
              const stillRunning = STILL_RUNNING_RE.test(out);
              if (claudePendingWait.has(block.tool_use_id)) {
                const open = claudePendingWait.get(block.tool_use_id);
                claudePendingWait.delete(block.tool_use_id);
                if (stillRunning) {
                  const sid = PTY_SID_RE.exec(out)?.[1] || null;
                  claudeBgWaits.push({ kind: open.kind, start: open.start, lastSeenTs: Number.isFinite(ts) ? ts : open.start, ptySessionId: sid });
                } else if (Number.isFinite(ts) && ts >= open.start) {
                  waitIntervals.push({ kind: open.kind, start: open.start, end: ts });
                }
              } else if (claudePendingBgCheck.has(block.tool_use_id)) {
                const bg = claudePendingBgCheck.get(block.tool_use_id);
                claudePendingBgCheck.delete(block.tool_use_id);
                if (Number.isFinite(ts) && ts > bg.lastSeenTs) bg.lastSeenTs = ts;
                if (!stillRunning) closeBgWait(claudeBgWaits, bg, ts);
              } else if (claudePendingBgPoll.has(block.tool_use_id)) {
                const bg = claudePendingBgPoll.get(block.tool_use_id);
                claudePendingBgPoll.delete(block.tool_use_id);
                if (Number.isFinite(ts) && ts > bg.lastSeenTs) bg.lastSeenTs = ts;
              }
            }
          } else if (record.type === "result" && record.usage) {
            const usage = normalizeClaudeUsage(record.usage);
            if (usage) {
              const id = record.uuid || `claude-result:${file}:${lineNo}`;
              claudeResultFallback.push({ id, ts: Number.isFinite(ts) ? ts : null, ...usage, isWaitInit: false, isMidWaitPoll: false });
            }
          }
          continue;
        }

        // Codex session or worker log
        const payload = record.payload || {};
        if (record.type === "session_meta") {
          if (!sawCodexMeta) {
            sawCodexMeta = true;
            if (payload.originator) originator = payload.originator;
            if (payload.source != null) source = payload.source;
          }
          if (!sessionId && (payload.id || payload.session_id)) sessionId = payload.id || payload.session_id;
          if (!cwd && payload.cwd) cwd = payload.cwd;
        } else if (record.type === "thread.started") {
          const tid = record.thread_id || null;
          if (tid && !sessionId) sessionId = tid;
          // Only start a new turn segment when switching to a different thread; resuming the same thread keeps cumulative continuity.
          if (tid && codexCurrentThreadId && tid !== codexCurrentThreadId && codexTurnSegments.at(-1).length > 0) {
            codexTurnSegments.push([]);
          }
          if (tid) codexCurrentThreadId = tid;
        } else if (record.type === "turn_context" && payload.cwd && !cwd) {
          cwd = payload.cwd;
        } else if (record.type === "token_usage_record" && payload.usage) {
          const usage = normalizeCodexUsage(payload.usage);
          if (usage) {
            const id = payload.response_id || record.id || `tur:${file}:${lineNo}`;
            const prev = codexByResponseId.get(id);
            if (!prev || usageSum(usage) > usageSum(prev)) {
              codexByResponseId.set(id, { id, ts: Number.isFinite(ts) ? ts : (prev?.ts ?? null), ...usage, isWaitInit: false, isMidWaitPoll: false });
            }
          }
        } else if (record.type === "event_msg" && payload.type === "token_count" && payload.info) {
          const recId = record.id || payload.id || null;
          if (recId) {
            if (codexSeenIds.has(recId)) continue;
            codexSeenIds.add(recId);
          }
          const total = normalizeCodexUsage(payload.info.total_token_usage);
          const last = normalizeCodexUsage(payload.info.last_token_usage);
          if (total) {
            let delta;
            if (!codexPrevTotal) {
              delta = total;
            } else if (
              total.inputTokens === codexPrevTotal.inputTokens &&
              total.outputTokens === codexPrevTotal.outputTokens &&
              total.cachedTokens === codexPrevTotal.cachedTokens
            ) {
              delta = null;
            } else if (total.inputTokens >= codexPrevTotal.inputTokens && total.outputTokens >= codexPrevTotal.outputTokens) {
              const dIn = Math.max(0, total.inputTokens - codexPrevTotal.inputTokens);
              const dCached = Math.min(dIn, Math.max(0, total.cachedTokens - codexPrevTotal.cachedTokens));
              const dWrite = Math.max(0, total.cacheWriteTokens - codexPrevTotal.cacheWriteTokens);
              const dOut = Math.max(0, total.outputTokens - codexPrevTotal.outputTokens);
              delta = { inputTokens: dIn, cachedTokens: dCached, cacheWriteTokens: dWrite, outputTokens: dOut };
            } else {
              // Counter reset on a resumed/new thread segment.
              delta = last || total;
            }
            codexPrevTotal = total;
            if (delta && usageSum(delta) > 0) {
              codexTokenCountCalls.push({ id: recId || `tc:${file}:${lineNo}`, ts: Number.isFinite(ts) ? ts : null, ...delta, isWaitInit: false, isMidWaitPoll: false });
            }
          } else if (last && usageSum(last) > 0) {
            codexTokenCountCalls.push({ id: recId || `tc:${file}:${lineNo}`, ts: Number.isFinite(ts) ? ts : null, ...last, isWaitInit: false, isMidWaitPoll: false });
          }
        } else if (record.type === "turn.completed" && record.usage) {
          const recId = record.turn_id || record.id || null;
          if (recId) {
            if (codexSeenIds.has(`turn:${recId}`)) continue;
            codexSeenIds.add(`turn:${recId}`);
          }
          const raw = normalizeCodexUsage(record.usage);
          if (raw) {
            codexTurnSegments.at(-1).push({ id: recId || `turn:${file}:${lineNo}`, ts: Number.isFinite(ts) ? ts : null, raw });
          }
        } else if (record.type === "response_item") {
          if (payload.type === "custom_tool_call" || payload.type === "function_call") {
            const rawInput = payload.input ?? payload.arguments ?? "";
            const parsedArgs = parseToolArgs(rawInput);
            if ((payload.name === "write_stdin" || parsedArgs?.session_id != null) && codexBgWaits.length > 0) {
              const sid = parsedArgs?.session_id != null ? String(parsedArgs.session_id) : null;
              const matchedBg = sid !== null
                ? (codexBgWaits.find((bg) => bg.ptySessionId === sid) || codexBgWaits.find((bg) => bg.ptySessionId === null) || null)
                : codexBgWaits.at(-1);
              if (matchedBg) {
                if (Number.isFinite(ts)) codexMidWaitPollTs.push(ts);
                if (payload.call_id) codexPendingBgCheck.set(payload.call_id, matchedBg);
              }
            } else {
              const cmds = commandStrings(rawInput);
              const matched = cmds.find((cmd) => WAIT_CMD.test(cmd));
              if (matched && Number.isFinite(ts)) {
                const kind = DRAFT_EXIT_CMD.test(matched) ? "draft-exit" : "round";
                const existingBg = codexBgWaits.find((bg) => bg.kind === kind);
                if (existingBg) {
                  codexMidWaitPollTs.push(ts);
                  if (payload.call_id) codexPendingBgPoll.set(payload.call_id, existingBg);
                } else {
                  codexWaitInitTs.push(ts);
                  if (payload.call_id) codexPendingWait.set(payload.call_id, { kind, start: ts });
                }
              } else if (codexBgWaits.length > 0) {
                if (cmds.some((cmd) => POLL_CMD_RE.test(cmd))) {
                  if (Number.isFinite(ts)) codexMidWaitPollTs.push(ts);
                  if (payload.call_id) codexPendingBgPoll.set(payload.call_id, codexBgWaits.at(-1));
                } else if (payload.name === "apply_patch" || cmds.some((cmd) => WORK_CMD_RE.test(cmd))) {
                  for (const bg of [...codexBgWaits]) closeBgWait(codexBgWaits, bg, bg.lastSeenTs);
                }
              }
            }
          } else if (payload.type === "custom_tool_call_output" || payload.type === "function_call_output") {
            const out = codexOutputText(payload.output);
            const stillRunning = STILL_RUNNING_RE.test(out);
            if (codexPendingWait.has(payload.call_id)) {
              const open = codexPendingWait.get(payload.call_id);
              codexPendingWait.delete(payload.call_id);
              if (stillRunning) {
                const sid = PTY_SID_RE.exec(out)?.[1] || null;
                codexBgWaits.push({ kind: open.kind, start: open.start, lastSeenTs: Number.isFinite(ts) ? ts : open.start, ptySessionId: sid });
              } else if (Number.isFinite(ts) && ts >= open.start) {
                waitIntervals.push({ kind: open.kind, start: open.start, end: ts });
              }
            } else if (codexPendingBgCheck.has(payload.call_id)) {
              const bg = codexPendingBgCheck.get(payload.call_id);
              codexPendingBgCheck.delete(payload.call_id);
              if (Number.isFinite(ts) && ts > bg.lastSeenTs) bg.lastSeenTs = ts;
              if (!stillRunning) closeBgWait(codexBgWaits, bg, ts);
            } else if (codexPendingBgPoll.has(payload.call_id)) {
              const bg = codexPendingBgPoll.get(payload.call_id);
              codexPendingBgPoll.delete(payload.call_id);
              if (Number.isFinite(ts) && ts > bg.lastSeenTs) bg.lastSeenTs = ts;
            }
          }
        }
      }
      if (parsedRecords === 0 && badLines > 0) {
        skipped.push({ file, host, reason: "unparsable", detail: `файл не разбирается (${badLines} битых строк)` });
      } else {
        validFiles += 1;
      }
    } catch (error) {
      skipped.push({ file, host, reason: "unreadable", detail: `файл не читается: ${error?.code || error?.message || "unknown"}` });
    }
  }

  for (const bg of [...claudeBgWaits]) closeBgWait(claudeBgWaits, bg, bg.lastSeenTs);
  for (const bg of [...codexBgWaits]) closeBgWait(codexBgWaits, bg, bg.lastSeenTs);

  let calls = [];
  if (host === "claude") {
    calls = claudeByMsgId.size > 0 ? [...claudeByMsgId.values()] : claudeResultFallback;
  } else if (codexByResponseId.size > 0) {
    calls = [...codexByResponseId.values()];
  } else if (codexTokenCountCalls.length > 0) {
    calls = codexTokenCountCalls;
  } else if (codexTurnSegments.some((seg) => seg.length > 0)) {
    // Handle monotonic cumulative thread totals vs per-turn worker logs per thread segment.
    for (const seg of codexTurnSegments) {
      if (!seg.length) continue;
      const series = seg.map((c) => c.raw);
      const cumulative = series.length > 1 && series.every((cur, i) => i === 0 || (
        cur.inputTokens >= series[i - 1].inputTokens &&
        cur.cachedTokens >= series[i - 1].cachedTokens &&
        cur.outputTokens >= series[i - 1].outputTokens
      ));
      let prev = null;
      for (const entry of seg) {
        let delta = entry.raw;
        if (cumulative && prev) {
          const dIn = Math.max(0, entry.raw.inputTokens - prev.inputTokens);
          const dCached = Math.min(dIn, Math.max(0, entry.raw.cachedTokens - prev.cachedTokens));
          const dOut = Math.max(0, entry.raw.outputTokens - prev.outputTokens);
          delta = { inputTokens: dIn, cachedTokens: dCached, cacheWriteTokens: 0, outputTokens: dOut };
        }
        prev = entry.raw;
        calls.push({ id: entry.id, ts: entry.ts, ...delta, isWaitInit: false, isMidWaitPoll: false });
      }
    }
  }

  calls.sort((a, b) => (a.ts ?? Infinity) - (b.ts ?? Infinity) || String(a.id).localeCompare(String(b.id)));
  if (host === "codex") {
    const tagNearest = (timestamps, field) => {
      for (const targetTs of timestamps) {
        let best = null;
        for (const call of calls) {
          if (!Number.isFinite(call.ts)) continue;
          if (Math.abs(call.ts - targetTs) <= 15_000 && (!best || Math.abs(call.ts - targetTs) < Math.abs(best.ts - targetTs))) {
            best = call;
          }
        }
        if (best) best[field] = true;
      }
    };
    if (codexWaitInitTs.length) tagNearest(codexWaitInitTs, "isWaitInit");
    if (codexMidWaitPollTs.length) tagNearest(codexMidWaitPollTs, "isMidWaitPoll");
  }

  let inputTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  for (const call of calls) {
    inputTokens += call.inputTokens;
    cachedTokens += call.cachedTokens;
    outputTokens += call.outputTokens;
  }

  return {
    validFiles,
    sessionId,
    host,
    cwd,
    entrypoint,
    originator,
    source,
    files: sortedFiles,
    firstTs,
    lastTs,
    inputTokens,
    cachedTokens,
    outputTokens,
    calls,
    waitIntervals: waitIntervals.sort((a, b) => a.start - b.start || a.end - b.end),
  };
}

// ---------------------------------------------------------------- discovery of sessions, collectors, receipts & release-verification

function walkSessionFiles(dir, host, out, skipped) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) {
    if (error?.code !== "ENOENT") skipped.push({ file: dir, host, reason: "unreadable", detail: `файл не читается: ${error?.code || error?.message}` });
    return;
  }
  for (const entry of entries) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) walkSessionFiles(child, host, out, skipped);
    else if (entry.isFile() && (entry.name.endsWith(".jsonl") || entry.name.endsWith(".jsonl.zst"))) out.push(child);
  }
}

function sessionIdFromPath(file, host) {
  const base = path.basename(file).replace(/\.jsonl(?:\.zst)?$/, "");
  if (host === "codex") {
    const match = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base);
    return match ? match[1] : base;
  }
  return base;
}

function indexRawSessionFiles(config, env, skipped) {
  const byId = new Map();
  const add = (host, file) => {
    const id = sessionIdFromPath(file, host);
    const key = `${host}:${id}`;
    if (!byId.has(key)) byId.set(key, { host, id, files: [] });
    byId.get(key).files.push(file);
  };
  for (const projects of claudeProjectRoots(config, env)) {
    const files = [];
    walkSessionFiles(projects, "claude", files, skipped);
    for (const file of files) {
      if (path.basename(path.dirname(file)) === "subagents") continue;
      add("claude", file);
    }
  }
  for (const root of codexRoots(config, env)) {
    const files = [];
    walkSessionFiles(root, "codex", files, skipped);
    for (const file of files) add("codex", file);
  }
  return byId;
}

function parseCollectorLog(file) {
  const rounds = [];
  const roundsById = new Map();
  const ciWaits = [];
  const openCi = new Map();
  const reconciled = new Map();
  let startedAt = null;
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return { startedAt, rounds, ciWaits, reconciled }; }
  for (const line of text.split("\n")) {
    let m;
    if ((m = /^(\S+)\s+started\s*$/.exec(line))) {
      const ms = Date.parse(m[1]);
      if (Number.isFinite(ms) && (startedAt === null || ms < startedAt)) startedAt = ms;
    } else if ((m = /^(\S+)\s+admitted round (\d+) (\S+)/.exec(line))) {
      const ms = Date.parse(m[1]);
      const collectionId = m[3];
      const head = /([a-f0-9]{40})/i.exec(collectionId)?.[1]?.toLowerCase() || null;
      const entry = { round: Number(m[2]), collectionId, head, admittedAt: Number.isFinite(ms) ? ms : null, launchAt: null, doneAt: null, status: null };
      rounds.push(entry);
      roundsById.set(collectionId, entry);
    } else if ((m = /^(\S+)\s+collection (\S+) launch \d+/.exec(line))) {
      const ms = Date.parse(m[1]);
      const entry = roundsById.get(m[2]);
      if (entry && entry.launchAt === null && Number.isFinite(ms)) entry.launchAt = ms;
    } else if ((m = /^(\S+)\s+reconciled (\S+) from (.+)$/.exec(line))) {
      reconciled.set(m[2], m[3].trim());
    } else if ((m = /^(\S+)\s+round (\d+) (\S+):\s*(done|refused|failed)\b/.exec(line))) {
      const ms = Date.parse(m[1]);
      const entry = roundsById.get(m[3]);
      if (entry && Number.isFinite(ms)) {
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
  return { startedAt, rounds, ciWaits, reconciled };
}

function readReceiptMeta(file) {
  let envelope;
  try { envelope = readJson(file); } catch { return null; }
  const r = envelope?.receipt;
  if (!r || typeof r !== "object" || !r.collectionId) return null;
  let verificationLogMtimeMs = null;
  if (typeof r.verification?.log === "string" && r.verification.log) {
    try { verificationLogMtimeMs = fs.statSync(r.verification.log).mtimeMs; } catch { verificationLogMtimeMs = null; }
  }
  return {
    file,
    collectionId: r.collectionId,
    head: r.head || null,
    recordedAt: r.recordedAt || null,
    pinsFile: r.pins?.file || null,
    verification: {
      source: r.verification?.source || null,
      durationMs: Number.isFinite(r.verification?.durationMs) ? r.verification.durationMs : null,
      exitCode: Number.isFinite(r.verification?.exitCode) ? r.verification.exitCode : null,
      log: r.verification?.log || null,
      logMtimeMs: verificationLogMtimeMs,
    },
    review: {
      outcome: r.review?.outcome || null,
      spent: r.review?.spent === true,
      startedAt: r.review?.startedAt || null,
      reusedFrom: r.review?.reusedFrom || null,
    },
  };
}

function indexReceiptsForProduct(productDirPath, productDirName, env) {
  const roots = new Set([path.join(stateRoot(env), "evidence", productDirName)]);
  const dispatchDir = path.join(productDirPath, "dispatch");
  if (isDirectory(dispatchDir)) {
    for (const entry of fs.readdirSync(dispatchDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pf = path.join(dispatchDir, entry.name, "pins.json");
      if (!isFile(pf)) continue;
      try {
        const pins = readJson(pf);
        if (typeof pins.evidenceRoot === "string" && path.isAbsolute(pins.evidenceRoot)) roots.add(pins.evidenceRoot);
      } catch { /* ignore unreadable pin */ }
    }
  }
  const byCollectionId = new Map();
  for (const root of [...roots].sort()) {
    const history = path.join(root, "history");
    if (!isDirectory(history)) continue;
    for (const name of fs.readdirSync(history).filter((n) => n.endsWith(".json")).sort()) {
      const meta = readReceiptMeta(path.join(history, name));
      if (meta) byCollectionId.set(meta.collectionId, meta);
    }
  }
  return byCollectionId;
}

function discoverProductContext(productDirPath) {
  const issueByBranch = new Map();
  const attemptsByIssue = new Map();
  let inferredRepo = null;
  const ensure = (issue) => {
    if (!attemptsByIssue.has(issue)) {
      attemptsByIssue.set(issue, {
        issue,
        attempts: new Set(),
        collectorLogs: new Map(),
        workerLogs: new Map(),
        sessionIds: new Set(),
        attemptBySessionId: new Map(),
        worktrees: new Set(),
        dispatchTimes: [],
      });
    }
    return attemptsByIssue.get(issue);
  };

  // 1. dispatch/<KEY>-a<N>/pins.json
  const dispatchDir = path.join(productDirPath, "dispatch");
  if (isDirectory(dispatchDir)) {
    for (const entry of fs.readdirSync(dispatchDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const m = /^([A-Z][A-Z0-9]*-[1-9][0-9]*)-a([1-9][0-9]*)$/.exec(entry.name);
      if (!m) continue;
      const [, issue, attemptStr] = m;
      const ctx = ensure(issue);
      ctx.attempts.add(Number(attemptStr));
      const pf = path.join(dispatchDir, entry.name, "pins.json");
      if (isFile(pf)) {
        try {
          const pins = readJson(pf);
          if (!inferredRepo && typeof pins.shipRepo === "string" && pins.shipRepo) inferredRepo = pins.shipRepo;
          if (typeof pins.branch === "string" && pins.branch) issueByBranch.set(pins.branch, issue);
          if (typeof pins.worktree === "string" && pins.worktree) ctx.worktrees.add(pins.worktree);
          if (typeof pins.thread_id === "string" && pins.thread_id) {
            ctx.sessionIds.add(pins.thread_id);
            ctx.attemptBySessionId.set(pins.thread_id, Number(attemptStr));
          }
        } catch { /* ignore */ }
      }
      const sf = path.join(dispatchDir, entry.name, "spawn.json");
      if (isFile(sf)) {
        try {
          const sp = readJson(sf);
          const ts = Date.parse(sp?.spawned_at || sp?.timestamp || "");
          if (Number.isFinite(ts)) ctx.dispatchTimes.push(ts);
        } catch { /* ignore */ }
      }
    }
  }

  // 2. Collector logs in reports/ and consumed/<KEY>-a<N>/retired/reports/
  const scanCollectorDir = (dir) => {
    if (!isDirectory(dir)) return;
    for (const name of fs.readdirSync(dir).sort()) {
      const m = /^([A-Z][A-Z0-9]*-[1-9][0-9]*)-collector-a([1-9][0-9]*)\.log$/.exec(name);
      if (!m) continue;
      const ctx = ensure(m[1]);
      const attempt = Number(m[2]);
      ctx.attempts.add(attempt);
      ctx.collectorLogs.set(path.join(dir, name), attempt);
    }
  };
  scanCollectorDir(path.join(productDirPath, "reports"));
  const consumedDir = path.join(productDirPath, "consumed");
  if (isDirectory(consumedDir)) {
    for (const entry of fs.readdirSync(consumedDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const m = /^([A-Z][A-Z0-9]*-[1-9][0-9]*)-a([1-9][0-9]*)$/.exec(entry.name);
      if (!m) continue;
      ensure(m[1]).attempts.add(Number(m[2]));
      scanCollectorDir(path.join(consumedDir, entry.name, "retired", "reports"));
    }
  }

  // 3. Worker logs in logs/<KEY>-*-a<N>.jsonl
  const logsDir = path.join(productDirPath, "logs");
  if (isDirectory(logsDir)) {
    for (const name of fs.readdirSync(logsDir).sort()) {
      const m = /^([A-Z][A-Z0-9]*-[1-9][0-9]*)-.+-a([1-9][0-9]*)\.jsonl$/.exec(name);
      if (!m) continue;
      const ctx = ensure(m[1]);
      const attempt = Number(m[2]);
      ctx.attempts.add(attempt);
      ctx.workerLogs.set(path.join(logsDir, name), attempt);
    }
  }

  // 4. workers.json & ledger.md (for dispatch times and session/thread ids)
  const workersFile = path.join(productDirPath, "workers.json");
  if (isFile(workersFile)) {
    try {
      const workers = readJson(workersFile);
      for (const [issue, entry] of Object.entries(workers || {})) {
        if (!/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/.test(issue)) continue;
        const ctx = ensure(issue);
        if (entry?.thread_id) ctx.sessionIds.add(entry.thread_id);
        if (entry?.branch) issueByBranch.set(entry.branch, issue);
        for (const field of [entry?.spawned_at, entry?.startedAt]) {
          const ts = Date.parse(field || "");
          if (Number.isFinite(ts)) ctx.dispatchTimes.push(ts);
        }
      }
    } catch { /* ignore */ }
  }
  const ledgerFile = path.join(productDirPath, "ledger.md");
  if (isFile(ledgerFile)) {
    try {
      for (const { text } of readLines(ledgerFile)) {
        const tsMatch = /^[-*]?\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z)\s+([A-Z][A-Z0-9]*-[1-9][0-9]*)\b/.exec(text);
        if (!tsMatch) continue;
        const ms = Date.parse(tsMatch[1]);
        const issue = tsMatch[2];
        const ctx = ensure(issue);
        if (Number.isFinite(ms) && /\bDISPATCHED\b|GATE-PHASE SPAWN/i.test(text)) ctx.dispatchTimes.push(ms);
        const uuids = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [];
        for (const id of uuids) ctx.sessionIds.add(id);
      }
    } catch { /* ignore */ }
  }

  return { inferredRepo, issueByBranch, attemptsByIssue };
}

function inspectWorkerLogHead(file) {
  let host = null;
  let threadId = null;
  let firstTs = null;
  let launchTs = null;
  try {
    for (const { text } of readLines(file)) {
      if (!text.trim()) continue;
      let rec;
      try { rec = JSON.parse(text); } catch { continue; }
      const ts = Date.parse(rec.timestamp || rec.spawned_at || rec.at || "");
      if (Number.isFinite(ts)) {
        if (firstTs === null || ts < firstTs) firstTs = ts;
        if ((rec.type === "mono.launch" || rec.type === "mono.worker-instance") && (launchTs === null || ts < launchTs)) {
          launchTs = ts;
        }
      }
      if (rec.type === "thread.started") { host = "codex"; if (rec.thread_id) threadId = rec.thread_id; }
      else if (rec.type === "turn.completed") { host ||= "codex"; }
      else if (rec.type === "mono.worker-instance" || (rec.type === "system" && rec.subtype === "init")) {
        host = "claude";
        threadId ||= rec.thread_id || rec.session_id || null;
      } else if (rec.type === "assistant" && rec.message) {
        host ||= "claude";
        threadId ||= rec.session_id || rec.sessionId || null;
      }
    }
  } catch { /* unreadable worker log handled during parse */ }
  return { host, threadId, firstTs, launchTs };
}

function readReleaseVerificationRecords(productDirPath) {
  const dir = path.join(productDirPath, "landing", "release-verification");
  if (!isDirectory(dir)) return [];
  const records = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    const file = path.join(dir, name);
    try {
      const doc = readJson(file);
      if (!doc || typeof doc !== "object" || typeof doc.tree !== "string") continue;
      const { history = [], ...current } = doc;
      const timeline = [...(Array.isArray(history) ? history : []), current]
        .filter((entry) => entry && typeof entry === "object" && ["green", "red"].includes(entry.result) && (!entry.tree || entry.tree === doc.tree))
        .map((entry) => ({
          tree: doc.tree,
          commit: entry.commit || null,
          command: entry.command || null,
          args: Array.isArray(entry.args) ? entry.args : [],
          result: entry.result,
          failed: Array.isArray(entry.failed) ? [...entry.failed].sort() : [],
          startedAt: entry.startedAt || null,
          finishedAt: entry.finishedAt || null,
        }))
        .sort((a, b) => (Date.parse(a.finishedAt || a.startedAt || "") || 0) - (Date.parse(b.finishedAt || b.startedAt || "") || 0));
      records.push({ tree: doc.tree, timeline });
    } catch { /* skip unreadable record */ }
  }
  return records;
}

function issueKeyForPr(pr, issueByBranch) {
  if (pr.headRefName && issueByBranch.has(pr.headRefName)) return issueByBranch.get(pr.headRefName);
  for (const text of [pr.title, pr.headRefName]) {
    const upper = String(text || "").toUpperCase();
    const match = [...upper.matchAll(ISSUE_KEY_RE)][0];
    if (match) return match[1];
  }
  return `PR-${pr.number}`;
}

// ---------------------------------------------------------------- pure computation from observations

export function classifyReleaseVerification(releaseRecords, window) {
  const fromMs = Date.parse(window.start);
  const toMs = Date.parse(window.end);
  const priorFailedSets = new Set();
  const inWindow = [];
  for (const { tree, timeline } of releaseRecords || []) {
    for (let i = 0; i < timeline.length; i += 1) {
      const run = timeline[i];
      const ts = Date.parse(run.finishedAt || run.startedAt || "");
      if (!Number.isFinite(ts) || ts > toMs) continue;
      const laterGreenSameTree = run.result === "red" && timeline.slice(i + 1).some((later) => later.result === "green");
      if (ts < fromMs) {
        if (run.result === "red" && !laterGreenSameTree && run.failed.length > 0) {
          priorFailedSets.add(JSON.stringify([...new Set(run.failed)].sort()));
        }
        continue;
      }
      inWindow.push({ ...run, tree, ts, laterGreenSameTree });
    }
  }
  inWindow.sort((a, b) => a.ts - b.ts || a.tree.localeCompare(b.tree) || String(a.commit || "").localeCompare(String(b.commit || "")));
  if (!inWindow.length) {
    return { status: "no-records", text: "записей нет", total: 0, green: 0, red: 0, environment: 0, repeat: 0, distinct: 0, entries: [] };
  }
  const seenFailedSets = new Set(priorFailedSets);
  let green = 0, red = 0, environment = 0, repeat = 0, distinct = 0;
  const entries = [];
  for (const run of inWindow) {
    if (run.result === "green") {
      green += 1;
      entries.push({ tree: run.tree, commit: run.commit, result: "green", classification: "green", failed: run.failed, finishedAt: run.finishedAt || run.startedAt });
      continue;
    }
    red += 1;
    let classification;
    const failedKey = JSON.stringify([...new Set(run.failed)].sort());
    if (run.laterGreenSameTree) {
      classification = "environment";
      environment += 1;
    } else if (run.failed.length > 0 && seenFailedSets.has(failedKey)) {
      classification = "repeat";
      repeat += 1;
    } else {
      classification = "new";
      distinct += 1;
      if (run.failed.length > 0) seenFailedSets.add(failedKey);
    }
    entries.push({ tree: run.tree, commit: run.commit, result: "red", classification, failed: run.failed, finishedAt: run.finishedAt || run.startedAt });
  }
  return {
    status: "measured",
    text: `всего ${inWindow.length}, зелёных ${green}, красных ${red} (новых причин ${distinct}, повторов ${repeat}, сбоев среды ${environment})`,
    total: inWindow.length,
    green,
    red,
    environment,
    repeat,
    distinct,
    entries,
  };
}

export function analyzeCheckSuites(suites, earliestRoundAdmittedMs = null) {
  if (!Array.isArray(suites) || !suites.length) return null;
  let pushMs = null;
  for (const suite of suites) {
    const created = Date.parse(suite.createdAt || "");
    if (Number.isFinite(created) && (pushMs === null || created < pushMs)) pushMs = created;
  }
  if (pushMs === null) return null;

  const completed = suites
    .filter((suite) => suite.status === "completed" && suite.conclusion !== null && (suite.latestCheckRunsCount || 0) > 0)
    .map((suite) => ({
      ...suite,
      createdMs: Date.parse(suite.createdAt || ""),
      updatedMs: Date.parse(suite.updatedAt || ""),
    }))
    .filter((suite) => Number.isFinite(suite.createdMs) && Number.isFinite(suite.updatedMs))
    .sort((a, b) => a.createdMs - b.createdMs || a.updatedMs - b.updatedMs || Number(a.id || 0) - Number(b.id || 0));

  const seenSuiteIds = new Set();
  const seenWorkflows = new Set();
  const failedDoneByApp = new Map();
  const initial = [];
  const reruns = [];
  for (const suite of completed) {
    const appKey = suite.appSlug || "unknown";
    const hasWorkflowIdentity = suite.workflowId != null || Boolean(suite.workflowName) || Number.isFinite(suite.runAttempt);
    const wfKey = suite.workflowId != null ? `${appKey}:wf:${suite.workflowId}` : suite.workflowName ? `${appKey}:name:${suite.workflowName}` : null;
    const priorFailedDone = failedDoneByApp.get(appKey);
    const isRerun = Number.isFinite(suite.runAttempt)
      ? suite.runAttempt > 1
      : (
        (suite.id != null && seenSuiteIds.has(suite.id)) ||
        (wfKey !== null && seenWorkflows.has(wfKey)) ||
        (!hasWorkflowIdentity && priorFailedDone !== undefined && suite.createdMs >= priorFailedDone)
      );
    if (isRerun) {
      reruns.push({
        id: suite.id,
        appSlug: suite.appSlug,
        conclusion: suite.conclusion,
        createdAt: suite.createdAt,
        updatedAt: suite.updatedAt,
        durationMs: Math.max(0, suite.updatedMs - suite.createdMs),
      });
    } else {
      initial.push(suite);
      if (suite.id != null) seenSuiteIds.add(suite.id);
      if (wfKey !== null) seenWorkflows.add(wfKey);
      if (NON_SUCCESS_CONCLUSIONS.has(suite.conclusion) && (priorFailedDone === undefined || suite.updatedMs < priorFailedDone)) {
        failedDoneByApp.set(appKey, suite.updatedMs);
      }
    }
  }
  if (!initial.length) return { pushAt: new Date(pushMs).toISOString(), firstConclusionMs: null, lastConclusionMs: null, gapToRoundRequestMs: null, reruns };
  let firstDone = null;
  let lastDone = null;
  for (const suite of initial) {
    if (firstDone === null || suite.updatedMs < firstDone) firstDone = suite.updatedMs;
    if (lastDone === null || suite.updatedMs > lastDone) lastDone = suite.updatedMs;
  }
  return {
    pushAt: new Date(pushMs).toISOString(),
    firstConclusionMs: Math.max(0, firstDone - pushMs),
    lastConclusionMs: Math.max(0, lastDone - pushMs),
    gapToRoundRequestMs: Number.isFinite(earliestRoundAdmittedMs) ? earliestRoundAdmittedMs - lastDone : null,
    reruns,
  };
}

function roundVerificationEnd(round, receipt) {
  const admitted = round.admittedAt;
  if (!Number.isFinite(admitted)) return { end: null, rule: null };
  const withinRound = (ts) => Number.isFinite(ts) && ts >= admitted && (!Number.isFinite(round.doneAt) || ts <= round.doneAt);
  // Rule 1: review.startedAt only when review.spent === true and within [admittedAt, doneAt].
  const reviewStart = receipt?.review?.spent === true ? Date.parse(receipt.review.startedAt || "") : NaN;
  if (withinRound(reviewStart)) {
    return { end: reviewStart, rule: "review.startedAt" };
  }
  // Rule 2: verification.log mtime when within [admittedAt, doneAt].
  const logMtime = receipt?.verification?.logMtimeMs;
  if (withinRound(logMtime)) {
    return { end: logMtime, rule: "verification.log" };
  }
  // Rule 3: collector `round N ... done` (or refused/failed).
  if (Number.isFinite(round.doneAt) && round.doneAt >= admitted) {
    return { end: round.doneAt, rule: "collector.done" };
  }
  return { end: null, rule: null };
}

export function computeReport(observations) {
  const { product, productDir, repo, window, tasks: obsTasks, checkSuitesBySha, releaseVerificationRecords, skipped } = observations;
  const launchToMergeList = [];
  let totalTaskDurationMs = 0;
  let totalVerificationMs = 0;
  const verificationShares = [];
  let totalInputTokens = 0;
  let totalCachedTokens = 0;
  let totalWaitInputTokens = 0;
  let tasksWithTokens = 0;

  const executorStats = {};
  const ensureExec = (host) => {
    if (!executorStats[host]) executorStats[host] = { waitsTotal: 0, waitsViolated: 0, gapsMs: [], inputTokens: 0, waitInputTokens: 0 };
    return executorStats[host];
  };

  const headFirstAdmitted = new Map();
  const taskResults = [];

  for (const task of obsTasks) {
    const mergedMs = Date.parse(task.mergedAt);
    const verifIntervals = [];
    const collectorWaitIntervals = [];
    const roundSummaries = [];

    for (const ci of task.ciWaits || []) {
      if (Number.isFinite(ci.start) && Number.isFinite(ci.end) && ci.end >= ci.start) {
        verifIntervals.push([ci.start, ci.end]);
        collectorWaitIntervals.push({ start: ci.start, end: ci.end, attempt: ci.attempt ?? null });
      }
    }
    for (const round of task.rounds || []) {
      const head = round.head || round.receipt?.head || null;
      if (head && Number.isFinite(round.admittedAt)) {
        const prev = headFirstAdmitted.get(head);
        if (prev === undefined || round.admittedAt < prev) headFirstAdmitted.set(head, round.admittedAt);
      }
      if (Number.isFinite(round.admittedAt) && Number.isFinite(round.doneAt) && round.doneAt >= round.admittedAt) {
        collectorWaitIntervals.push({ start: round.admittedAt, end: round.doneAt, attempt: round.attempt ?? null });
      }
      const receipt = round.receipt || null;
      if (receipt?.verification?.source === "ci") {
        // CI verification interval comes from ci wait start..end above.
        roundSummaries.push({ collectionId: round.collectionId, source: "ci", rule: "ci-wait", verificationMs: null, runDurationMs: receipt.verification.durationMs });
      } else if (round.status === "refused" && !receipt) {
        roundSummaries.push({ collectionId: round.collectionId, source: "none", rule: "admission-refused", verificationMs: null, runDurationMs: null });
      } else {
        const { end, rule } = roundVerificationEnd(round, receipt);
        if (Number.isFinite(round.admittedAt) && Number.isFinite(end)) {
          verifIntervals.push([round.admittedAt, end]);
        }
        roundSummaries.push({
          collectionId: round.collectionId,
          source: receipt?.verification?.source || "host",
          rule,
          verificationMs: Number.isFinite(round.admittedAt) && Number.isFinite(end) ? end - round.admittedAt : null,
          runDurationMs: receipt?.verification?.durationMs ?? null,
        });
      }
    }

    const mergedVerif = mergeIntervals(verifIntervals);

    // First worker launch across all attempts.
    const launchCandidates = [
      ...(task.dispatchTimes || []),
      ...(task.collectorStarts || []),
      ...(task.sessions || []).map((s) => s.firstTs),
    ].filter((ms) => Number.isFinite(ms) && ms <= mergedMs);
    const firstLaunchMs = minMax(launchCandidates).min;
    const durationMs = firstLaunchMs !== null ? mergedMs - firstLaunchMs : null;
    if (durationMs !== null && durationMs >= 0) {
      launchToMergeList.push(durationMs);
      totalTaskDurationMs += durationMs;
      totalVerificationMs += mergedVerif.totalMs;
      if (durationMs > 0) verificationShares.push(mergedVerif.totalMs / durationMs);
    }

    // Sessions: tokens, cache share, and wait intervals (collector waits + draft-exit CI waits).
    let taskInput = 0;
    let taskCached = 0;
    let taskWaitInput = 0;
    const sessionSummaries = [];

    for (const session of task.sessions || []) {
      const exec = ensureExec(session.host);
      taskInput += session.inputTokens;
      taskCached += session.cachedTokens;
      exec.inputTokens += session.inputTokens;

      // Match collector waits belonging to this attempt (or strictly overlapping this session's lifespan when attempt is unknown).
      const matchingCollectorWaits = collectorWaitIntervals
        .filter((w) => {
          if (session.attempt !== null && session.attempt !== undefined && w.attempt !== null && w.attempt !== undefined) {
            return w.attempt === session.attempt;
          }
          if (!Number.isFinite(session.firstTs) || !Number.isFinite(session.lastTs)) return true;
          return w.start < session.lastTs && w.end > session.firstTs;
        })
        .map((w) => [w.start, w.end]);
      const rawWaits = [
        ...(session.waitIntervals || []).map((w) => [w.start, w.end]),
        ...matchingCollectorWaits,
      ];
      const mergedWaits = mergeIntervals(rawWaits).intervals;
      let sessionWaitInput = 0;
      const sessionWaitReports = [];

      for (const [wStart, wEnd] of mergedWaits) {
        let effectiveStart = wStart;
        let skippedInit = false;
        const inWaitCalls = [];
        for (const call of session.calls || []) {
          if (!Number.isFinite(call.ts)) continue;
          if (call.ts <= wStart) continue;
          if (call.ts > wEnd || (call.ts === wEnd && !call.isMidWaitPoll)) continue;
          // Exclude at most one wait-initiating call near wStart (advancing effectiveStart).
          if (!skippedInit && call.isWaitInit && call.ts <= wStart + 15_000) {
            skippedInit = true;
            if (call.ts > effectiveStart) effectiveStart = call.ts;
            continue;
          }
          inWaitCalls.push(call);
          sessionWaitInput += call.inputTokens;
        }
        inWaitCalls.sort((a, b) => a.ts - b.ts);
        const gaps = [];
        let prevTs = effectiveStart;
        for (const call of inWaitCalls) {
          gaps.push(Math.max(0, call.ts - prevTs));
          prevTs = call.ts;
        }
        const violated = gaps.some((g) => g < FIVE_MIN_MS);
        exec.waitsTotal += 1;
        if (violated) exec.waitsViolated += 1;
        for (const g of gaps) exec.gapsMs.push(g);
        sessionWaitReports.push({
          start: new Date(wStart).toISOString(),
          end: new Date(wEnd).toISOString(),
          durationMs: wEnd - wStart,
          inWaitCalls: inWaitCalls.length,
          gapsMs: gaps,
          violatedFiveMinGoal: violated,
        });
      }

      taskWaitInput += sessionWaitInput;
      exec.waitInputTokens += sessionWaitInput;
      sessionSummaries.push({
        id: session.id,
        host: session.host,
        inputTokens: session.inputTokens,
        cachedTokens: session.cachedTokens,
        waitInputTokens: sessionWaitInput,
        waits: sessionWaitReports,
      });
    }

    if (taskInput > 0) tasksWithTokens += 1;
    totalInputTokens += taskInput;
    totalCachedTokens += taskCached;
    totalWaitInputTokens += taskWaitInput;

    taskResults.push({
      issue: task.issue,
      prNumber: task.prNumber,
      attempts: task.attempts,
      firstLaunchAt: firstLaunchMs !== null ? new Date(firstLaunchMs).toISOString() : null,
      mergedAt: task.mergedAt,
      launchToMergeMs: durationMs,
      verificationAndCiMs: mergedVerif.totalMs,
      verificationAndCiShare: durationMs && durationMs > 0 ? round(mergedVerif.totalMs / durationMs) : null,
      inputTokens: taskInput,
      cachedTokens: taskCached,
      waitInputTokens: taskWaitInput,
      rounds: roundSummaries,
      sessions: sessionSummaries,
    });
  }

  // CI readiness across observed heads.
  const firstConcs = [];
  const lastConcs = [];
  const gapsToRound = [];
  const allReruns = [];
  const ciByHead = [];
  for (const sha of Object.keys(checkSuitesBySha || {}).sort()) {
    const analyzed = analyzeCheckSuites(checkSuitesBySha[sha], headFirstAdmitted.get(sha) ?? null);
    if (!analyzed) continue;
    if (Number.isFinite(analyzed.firstConclusionMs)) firstConcs.push(analyzed.firstConclusionMs);
    if (Number.isFinite(analyzed.lastConclusionMs)) lastConcs.push(analyzed.lastConclusionMs);
    if (Number.isFinite(analyzed.gapToRoundRequestMs)) gapsToRound.push(analyzed.gapToRoundRequestMs);
    for (const rerun of analyzed.reruns) allReruns.push({ head: sha, ...rerun });
    ciByHead.push({ head: sha, ...analyzed });
  }

  const executors = {};
  for (const host of Object.keys(executorStats).sort()) {
    const s = executorStats[host];
    const gapBounds = minMax(s.gapsMs);
    executors[host] = {
      waitsTotal: s.waitsTotal,
      waitsViolated: s.waitsViolated,
      violatedFiveMinShare: s.waitsTotal > 0 ? round(s.waitsViolated / s.waitsTotal) : null,
      callGapsMs: {
        count: s.gapsMs.length,
        min: gapBounds.min,
        median: percentile(s.gapsMs, 50),
        p90: percentile(s.gapsMs, 90),
        max: gapBounds.max,
      },
      inputTokens: s.inputTokens,
      waitInputTokens: s.waitInputTokens,
      waitInputShare: s.inputTokens > 0 ? round(s.waitInputTokens / s.inputTokens) : null,
    };
  }

  const releaseVerification = classifyReleaseVerification(releaseVerificationRecords, window);
  const productKey = canonicalProductKey(product, productDir);
  const reference = BASELINE_DEC_01_14.products[productKey] || null;

  return {
    schema: MEASURE_SCHEMA,
    product,
    productDir,
    repo,
    window,
    mergedTasks: taskResults.length,
    metrics: {
      launchToMergeMs: {
        count: launchToMergeList.length,
        median: percentile(launchToMergeList, 50),
        p90: percentile(launchToMergeList, 90),
      },
      verificationAndCiShare: {
        totalRatio: totalTaskDurationMs > 0 ? round(totalVerificationMs / totalTaskDurationMs) : null,
        medianPerTask: verificationShares.length ? round(percentile(verificationShares.map((x) => x * 10000), 50) / 10000) : null,
        totalVerificationMs,
        totalTaskDurationMs,
      },
      workerInputTokensPerTask: {
        mean: tasksWithTokens > 0 ? Math.round(totalInputTokens / tasksWithTokens) : null,
        median: percentile(taskResults.filter((t) => t.inputTokens > 0).map((t) => t.inputTokens), 50),
        total: totalInputTokens,
        tasksMeasured: tasksWithTokens,
      },
      cacheShare: totalInputTokens > 0 ? round(totalCachedTokens / totalInputTokens) : null,
      waitInputTokenShare: {
        ratio: totalInputTokens > 0 ? round(totalWaitInputTokens / totalInputTokens) : null,
        waitInputTokens: totalWaitInputTokens,
        totalInputTokens,
      },
      ciReadinessMs: {
        headsMeasured: firstConcs.length,
        firstConclusionMedian: percentile(firstConcs, 50),
        firstConclusionP90: percentile(firstConcs, 90),
        lastConclusionMedian: percentile(lastConcs, 50),
        lastConclusionP90: percentile(lastConcs, 90),
        gapToRoundRequestMedian: percentile(gapsToRound, 50),
        gapToRoundRequestP90: percentile(gapsToRound, 90),
        rerunsCount: allReruns.length,
        rerunsDurationMedian: percentile(allReruns.map((r) => r.durationMs), 50),
      },
    },
    executors,
    releaseVerification,
    referenceComparison: {
      baselineWindow: BASELINE_DEC_01_14.window,
      product: productKey,
      reference,
      missingInReference: [...BASELINE_DEC_01_14.missingInReference],
    },
    skipped: [...(skipped || [])].sort((a, b) => a.file.localeCompare(b.file)),
    tasks: taskResults,
    ciByHead,
  };
}

// ---------------------------------------------------------------- Russian report section (no paths/secrets)

function fmtMinutes(ms) {
  if (!Number.isFinite(ms)) return "нет данных";
  const min = ms / 60_000;
  if (Math.abs(min) >= 120) return `${(min / 60).toFixed(2)} ч`;
  return `${min.toFixed(1)} мин`;
}

function fmtPct(ratio) {
  return Number.isFinite(ratio) ? `${(ratio * 100).toFixed(1)}%` : "нет данных";
}

function fmtTokens(n) {
  if (!Number.isFinite(n)) return "нет данных";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(3)} млрд`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)} млн`;
  if (n >= 1_000) return `${Math.round(n / 1_000)} тыс.`;
  return String(n);
}

export function renderMeasurementSection(report, { includeComparison = false } = {}) {
  const m = report.metrics;
  const lines = [];
  lines.push(`## Замер доставки: ${report.product} (${report.window.start} — ${report.window.end} UTC)`);
  lines.push(`Влитых задач в окне: ${report.mergedTasks}.`);
  lines.push(`1. От первого запуска исполнителя до вливания: медиана ${fmtMinutes(m.launchToMergeMs.median)}, p90 ${fmtMinutes(m.launchToMergeMs.p90)}.`);
  lines.push(`2. Доля проверки и ожидания её результата вместе с CI: ${fmtPct(m.verificationAndCiShare.totalRatio)} (медиана по задаче ${fmtPct(m.verificationAndCiShare.medianPerTask)}).`);
  lines.push(`3. Входные токены исполнителей на задачу: среднее ${fmtTokens(m.workerInputTokensPerTask.mean)}, медиана ${fmtTokens(m.workerInputTokensPerTask.median)}, всего ${fmtTokens(m.workerInputTokensPerTask.total)} (доля входа из кэша: ${fmtPct(m.cacheShare)}).`);
  lines.push(`4. Доля ожидания во входных токенах: ${fmtPct(m.waitInputTokenShare.ratio)} (${fmtTokens(m.waitInputTokenShare.waitInputTokens)} из ${fmtTokens(m.waitInputTokenShare.totalInputTokens)}).`);
  lines.push(`5. Готовность CI: первый итог медиана ${fmtMinutes(m.ciReadinessMs.firstConclusionMedian)} (p90 ${fmtMinutes(m.ciReadinessMs.firstConclusionP90)}), последний итог медиана ${fmtMinutes(m.ciReadinessMs.lastConclusionMedian)} (p90 ${fmtMinutes(m.ciReadinessMs.lastConclusionP90)}), зазор к запросу круга медиана ${fmtMinutes(m.ciReadinessMs.gapToRoundRequestMedian)}, перезапусков ${m.ciReadinessMs.rerunsCount}.`);

  const execEntries = Object.entries(report.executors || {});
  if (execEntries.length) {
    lines.push("Ожидание по исполнителям (цель: не чаще 1 вызова на 5 мин, вызов с результатом не в счёт):");
    for (const [host, stats] of execEntries) {
      lines.push(`- ${host}: ожиданий ${stats.waitsTotal}, цель 5 мин не выдержана в ${stats.waitsViolated} (${fmtPct(stats.violatedFiveMinShare)}), промежутки между вызовами медиана ${fmtMinutes(stats.callGapsMs.median)}, мин ${fmtMinutes(stats.callGapsMs.min)}, p90 ${fmtMinutes(stats.callGapsMs.p90)}.`);
    }
  }
  lines.push(`Причины остановки выпуска: ${report.releaseVerification.text}.`);
  if (report.skipped.length) {
    const byReason = {};
    for (const item of report.skipped) byReason[item.reason] = (byReason[item.reason] || 0) + 1;
    lines.push(`Пропущено файлов сессий: ${report.skipped.length} (${Object.keys(byReason).sort().map((k) => `${k}: ${byReason[k]}`).join(", ")}).`);
  }
  if (includeComparison) {
    const ref = report.referenceComparison;
    lines.push("Сверка с разбором 01–14.12.2026:");
    if (ref.reference) {
      const r = ref.reference;
      lines.push(`- Опорные (${ref.product}): влитых задач ${r.mergedTasks}, медиана от запуска до вливания ${r.launchToMergeMedianHours} ч${r.launchToMergeP90Hours ? `, p90 ${r.launchToMergeP90Hours} ч` : ""}${r.cacheShare ? `, кэш ${(r.cacheShare * 100).toFixed(2)}%` : ""}${r.waitInputShare ? `, ожидание ${(r.waitInputShare * 100).toFixed(0)}% (с 12.12 нижняя граница ${(r.waitInputShareFromDec12LowerBound * 100).toFixed(0)}%)` : ""}.`);
    } else {
      lines.push(`- Опорных чисел за 01–14.12.2026 для продукта ${ref.product} нет.`);
    }
    lines.push("- Чего не было в отчёте за 01–14.12.2026:");
    for (const missing of ref.missingInReference) lines.push(`  - ${missing}.`);
  }
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------- main command

function isInteractiveOwnerSession(parsed, config) {
  const claudeHeadless = config?.kinds?.claudeHeadlessEntrypoints || [];
  const codexHeadless = config?.kinds?.codexHeadlessOriginators || [];
  if (parsed.host === "claude") {
    return Boolean(parsed.entrypoint) && !claudeHeadless.includes(parsed.entrypoint);
  }
  return Boolean(parsed.originator || parsed.source) && !codexHeadless.includes(parsed.originator) && parsed.source !== "exec";
}

function toSessionObs(id, host, attempt, parsed) {
  return {
    id, host, attempt, files: parsed.files, firstTs: parsed.firstTs, lastTs: parsed.lastTs,
    inputTokens: parsed.inputTokens, cachedTokens: parsed.cachedTokens, outputTokens: parsed.outputTokens,
    calls: parsed.calls, waitIntervals: parsed.waitIntervals,
  };
}

export function measure({ env = process.env, product, from, to, repo = null, compare = false, ghJson = null } = {}) {
  const { dataRoot, config } = setup(env);
  const fromBound = parseUtcBound(from, false);
  const toBound = parseUtcBound(to, true);
  if (fromBound.ms > toBound.ms) throw new AuditError(`--from (${fromBound.iso}) is after --to (${toBound.iso})`);
  const window = { start: fromBound.iso, end: toBound.iso };

  const orchRoot = orchestratorRoot(env);
  const productDir = resolveProductDir(orchRoot, product);
  const slug = windowSlug(window.start, window.end);
  const baseSegments = ["measurements", productDir, slug];
  const obsPath = path.join(dataRoot, ...baseSegments, "observations.json");

  let observations;
  let fromCache = false;
  if (isFile(obsPath)) {
    observations = readJson(obsPath);
    if (repo && observations.repo && repo !== observations.repo) {
      throw new AuditError(`cached measurement for ${productDir} uses repo ${observations.repo}, not ${repo}`);
    }
    fromCache = true;
  } else {
    const productDirPath = path.join(orchRoot, productDir);
    const ctx = discoverProductContext(productDirPath);
    const resolvedRepo = repo || ctx.inferredRepo || config.measureRepos?.[productDir] || null;
    if (!resolvedRepo) throw new AuditError(`cannot determine GitHub repo for ${productDir}; pass --repo owner/repo`);
    if (!REPO_RE.test(resolvedRepo)) throw new AuditError(`invalid GitHub repo: ${resolvedRepo}`);

    const runGh = ghJson || ((args) => defaultGhJson(args, env));
    const mergedPrs = fetchMergedPrs(resolvedRepo, fromBound, toBound, runGh);
    const receiptsByCollectionId = indexReceiptsForProduct(productDirPath, productDir, env);
    const skipped = [];
    const rawSessionsById = indexRawSessionFiles(config, env, skipped);
    const parsedCache = new Map();
    const parseCached = (key, entry, skipSink) => {
      if (!parsedCache.has(key)) {
        const localSkip = [];
        const parsed = parseRawSessionFiles(entry.files, entry.host, localSkip);
        parsedCache.set(key, { parsed, localSkip });
      }
      const cached = parsedCache.get(key);
      if (skipSink) for (const item of cached.localSkip) skipSink.push(item);
      return cached.parsed;
    };

    const issueToPr = new Map();
    for (const pr of mergedPrs) {
      const issue = issueKeyForPr(pr, ctx.issueByBranch);
      if (!issueToPr.has(issue)) issueToPr.set(issue, []);
      issueToPr.get(issue).push(pr);
    }

    // Build a one-time cwd index for raw sessions near the window (isolated to issues/worktrees of this product).
    const issuesInWindow = new Set(issueToPr.keys());
    const issueByWorktree = new Map();
    for (const issue of issuesInWindow) {
      const ic = ctx.attemptsByIssue.get(issue);
      if (ic) for (const wt of ic.worktrees) issueByWorktree.set(wt, issue);
    }
    const cwdMatchedByIssue = new Map();
    if (issuesInWindow.size > 0) {
      const windowLookbackMs = fromBound.ms - 14 * 86_400_000;
      const issueMatchers = [...issuesInWindow].map((iss) => new RegExp(`(?:^|[^A-Za-z0-9])${iss}(?:$|[^0-9])`, "i"));
      for (const [key, entry] of [...rawSessionsById.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const relevant = entry.files.some((f) => {
          try { return fs.statSync(f).mtimeMs >= windowLookbackMs; } catch { return true; }
        });
        if (!relevant) continue;
        const probeSkipped = [];
        const parsed = parseCached(key, entry, probeSkipped);
        for (const item of probeSkipped) {
          if (issueMatchers.some((re) => re.test(item.file))) skipped.push(item);
        }
        const matchedIssue = parsed.validFiles > 0 ? (issuesInWindow.has(taskOf(parsed.cwd)) ? taskOf(parsed.cwd) : issueByWorktree.get(parsed.cwd) || null) : null;
        if (matchedIssue) {
          if (!cwdMatchedByIssue.has(matchedIssue)) cwdMatchedByIssue.set(matchedIssue, []);
          cwdMatchedByIssue.get(matchedIssue).push({ entry, parsed });
        }
      }
    }

    const headShas = new Set();
    const tasks = [];

    for (const [issue, prs] of [...issueToPr.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const latestPr = prs.at(-1);
      for (const pr of prs) if (pr.headSha) headShas.add(pr.headSha);
      const issueCtx = ctx.attemptsByIssue.get(issue);
      const rounds = [];
      const ciWaits = [];
      const collectorStarts = [];

      if (issueCtx) {
        for (const [logFile, attempt] of [...issueCtx.collectorLogs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
          const parsed = parseCollectorLog(logFile);
          if (parsed.startedAt !== null) collectorStarts.push(parsed.startedAt);
          for (const ci of parsed.ciWaits) {
            ciWaits.push({ ...ci, attempt });
            if (ci.head) headShas.add(ci.head);
          }
          for (const r of parsed.rounds) {
            if (r.head) headShas.add(r.head);
            const recPath = parsed.reconciled.get(r.collectionId);
            const receipt = receiptsByCollectionId.get(r.collectionId) || (recPath ? readReceiptMeta(recPath) : null);
            if (receipt?.head) headShas.add(receipt.head);
            rounds.push({ ...r, attempt, receipt });
          }
        }
      }

      // Gather sessions across all attempts of this issue.
      const mergedMs = Date.parse(latestPr.mergedAt);
      const candidateIds = new Set(issueCtx ? [...issueCtx.sessionIds] : []);
      const attemptById = new Map(issueCtx ? issueCtx.attemptBySessionId : []);
      const workerLaunchTimes = [];
      const fallbackWorkerLogs = [];
      if (issueCtx) {
        for (const [wl, attempt] of [...issueCtx.workerLogs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
          const meta = inspectWorkerLogHead(wl);
          if (Number.isFinite(meta.launchTs)) workerLaunchTimes.push(meta.launchTs);
          if (Number.isFinite(meta.firstTs)) workerLaunchTimes.push(meta.firstTs);
          if (meta.threadId) {
            candidateIds.add(meta.threadId);
            if (!attemptById.has(meta.threadId)) attemptById.set(meta.threadId, attempt);
          }
          fallbackWorkerLogs.push({ file: wl, attempt, ...meta });
        }
      }

      const sessions = [];
      const coveredIds = new Set();
      for (const id of [...candidateIds].sort()) {
        for (const host of ["claude", "codex"]) {
          const key = `${host}:${id}`;
          const found = rawSessionsById.get(key);
          if (!found) continue;
          const parsed = parseCached(key, found, skipped);
          if (parsed.validFiles > 0) {
            coveredIds.add(id);
            sessions.push(toSessionObs(id, host, attemptById.get(id) ?? null, parsed));
          }
        }
      }
      // Fallback to worker log when raw session file is absent.
      for (const wl of fallbackWorkerLogs) {
        if (wl.threadId && coveredIds.has(wl.threadId)) continue;
        const host = wl.host || "codex";
        const parsed = parseRawSessionFiles([wl.file], host, skipped);
        if (parsed.validFiles > 0) {
          const id = wl.threadId || path.basename(wl.file, ".jsonl");
          coveredIds.add(id);
          sessions.push(toSessionObs(id, host, wl.attempt ?? null, parsed));
        }
      }
      // Add any pre-merge worker sessions matched by worktree/task cwd (excluding post-merge & interactive owner sessions).
      for (const { entry, parsed } of cwdMatchedByIssue.get(issue) || []) {
        if (coveredIds.has(entry.id)) continue;
        if (Number.isFinite(parsed.firstTs) && Number.isFinite(mergedMs) && parsed.firstTs > mergedMs) continue;
        if (isInteractiveOwnerSession(parsed, config)) continue;
        coveredIds.add(entry.id);
        sessions.push(toSessionObs(entry.id, entry.host, attemptById.get(entry.id) ?? null, parsed));
      }

      const dispatchTimes = [...(issueCtx ? issueCtx.dispatchTimes : []), ...workerLaunchTimes].sort((a, b) => a - b);
      sessions.sort((a, b) => a.host.localeCompare(b.host) || a.id.localeCompare(b.id));
      tasks.push({
        issue,
        prNumber: latestPr.number,
        mergedAt: latestPr.mergedAt,
        attempts: issueCtx ? [...issueCtx.attempts].sort((a, b) => a - b) : [],
        dispatchTimes,
        collectorStarts: collectorStarts.sort((a, b) => a - b),
        rounds: rounds.sort((a, b) => (a.admittedAt ?? Infinity) - (b.admittedAt ?? Infinity) || a.collectionId.localeCompare(b.collectionId)),
        ciWaits: ciWaits.sort((a, b) => a.start - b.start || a.end - b.end),
        sessions,
      });
    }

    // Fetch GitHub check suites for every observed head SHA.
    const checkSuitesBySha = {};
    for (const sha of [...headShas].sort()) {
      checkSuitesBySha[sha] = fetchCheckSuites(resolvedRepo, sha, runGh);
    }

    const releaseVerificationRecords = readReleaseVerificationRecords(productDirPath);
    const dedupSkipped = [...new Map(skipped.map((item) => [item.file, item])).values()].sort((a, b) => a.file.localeCompare(b.file));

    observations = {
      schema: MEASURE_SCHEMA,
      product,
      productDir,
      repo: resolvedRepo,
      window,
      mergedPrs,
      checkSuitesBySha,
      releaseVerificationRecords,
      skipped: dedupSkipped,
      tasks,
    };
    writeJsonAtomic(dataRoot, [...baseSegments, "observations.json"], observations);
  }

  const report = computeReport(observations);
  const reportFile = writeJsonAtomic(dataRoot, [...baseSegments, "report.json"], report);
  const sectionText = renderMeasurementSection(report, { includeComparison: compare });
  const sectionFile = writeTextAtomic(dataRoot, [...baseSegments, "section.md"], sectionText);

  return {
    product: report.product,
    productDir: report.productDir,
    repo: report.repo,
    window: report.window,
    fromCache,
    observationsFile: obsPath,
    reportFile,
    sectionFile,
    report,
    section: sectionText,
  };
}

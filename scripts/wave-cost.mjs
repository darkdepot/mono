#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { legacyLogReader, readWorkerLog } from "./legacy-worker-logs.mjs";
import { zeroUsage, addUsage, finalizeUsage } from "./token-usage.mjs";
import { canonical, packLayout, REVIEW_PRODUCER } from "./runtime.mjs";
import { folderProduct, monoHome, productFolder } from "./mono-home.mjs";

const PHASE_USAGE_NOTE = "по фазам недоступно";
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9]*-[1-9][0-9]*$/;
const LEDGER_LINE_RE = /^[-*]?\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))\s+(.*)$/i;
const DISPATCHED_RE = /\bDISPATCHED\s+([A-Za-z][A-Za-z0-9]{0,9}-[1-9][0-9]*)\b/i;
const PACK_DOC_REL = "(?:AGENTS\\.md|skills/[^/]+/(?:SKILL\\.md|(?:references|templates)/(?:[^/]+/)*[^/]+\\.md)|(?:references|templates|agents)/(?:[^/]+/)*[^/]+\\.md)";
const PACK_DOC_REL_RE = new RegExp(`^${PACK_DOC_REL}$`);
const INSTALLED_PACK_FILE_RE = new RegExp(
  `/(?:` +
    `\\.mono(?:-agent-workflow)?/releases/[^/]+/${PACK_DOC_REL}` +
    `|(?:\\.claude[^/]*|\\.codex)/plugins/(?:cache/mono-marketplace/mono/[^/]+|marketplaces/mono-marketplace)/${PACK_DOC_REL}` +
    `|\\.gemini/config/plugins/mono/${PACK_DOC_REL}` +
    `|(?:\\.codex|\\.claude[^/]*)/skills/mono-[^/]+/(?:SKILL\\.md|AGENTS\\.md|(?:references|templates)/(?:[^/]+/)*[^/]+\\.md)` +
  `)$`
);

function usage(exitCode = 2) {
  console.error(
    "Usage: node wave-cost.mjs <ISSUE-KEY> [--root <orchestrator-root>] [--orchestrator-transcript <jsonl>] [--evidence-root <dir>]"
  );
  process.exit(exitCode);
}

function parseArgs(argv) {
  const args = { issue: "", root: "", orchestratorTranscript: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--root") {
      args.root = argv[(index += 1)] || "";
      if (!args.root) usage();
    } else if (arg === "--evidence-root") {
      args.evidenceRoot = argv[(index += 1)] || "";
      if (!args.evidenceRoot) usage();
    } else if (arg === "--orchestrator-transcript") {
      args.orchestratorTranscript = argv[(index += 1)] || "";
      if (!args.orchestratorTranscript) usage();
    } else if (arg === "--help" || arg === "-h") {
      usage(0);
    } else if (arg.startsWith("-")) {
      console.error(`Unknown argument: ${arg}`);
      usage();
    } else if (!args.issue) {
      args.issue = arg;
    } else {
      usage();
    }
  }
  if (!/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/.test(args.issue)) {
    console.error("ISSUE-KEY must look like MONO-72");
    usage();
  }
  return args;
}

function isDirectory(candidate) {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function hasIssueLogs(candidate, issue) {
  const logsDir = path.join(candidate, "logs");
  if (!isDirectory(logsDir)) return false;
  return fs.readdirSync(logsDir).some((name) => name.startsWith(`${issue}-`) && name.endsWith(".jsonl"));
}

function resolveRoot(explicitRoot, issue) {
  if (explicitRoot) {
    const resolved = path.resolve(explicitRoot);
    if (!hasIssueLogs(resolved, issue)) {
      throw new Error(`orchestrator root has no logs for ${issue}: ${resolved}`);
    }
    return resolved;
  }

  const cwd = process.cwd();
  if (hasIssueLogs(cwd, issue)) return cwd;

  const stateRoot = path.resolve(
    process.env.MONO_WORKFLOW_STATE_ROOT || monoHome()
  );
  const productsRoot = path.join(stateRoot, "orchestrator");
  const candidates = isDirectory(productsRoot)
    ? fs
        .readdirSync(productsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(productsRoot, entry.name))
        .filter((candidate) => hasIssueLogs(candidate, issue))
    : [];
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0) {
    throw new Error(`no orchestrator root contains logs for ${issue}; pass --root`);
  }
  throw new Error(`more than one orchestrator root contains ${issue}; pass --root: ${candidates.join(", ")}`);
}

function unavailable(reason) {
  return `unavailable: ${reason}`;
}

function containsIssueKey(value, issue) {
  const escaped = issue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Z0-9])${escaped}(?![A-Z0-9])`, "i").test(String(value));
}

function attemptLogFiles(root, issue) {
  const logsDir = path.join(root, "logs");
  const escapedIssue = issue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escapedIssue}-(.+)-a([1-9][0-9]*)\\.jsonl$`);
  const seen = new Set();
  const logs = [];
  for (const name of fs.readdirSync(logsDir).sort()) {
    const match = pattern.exec(name);
    if (!match) continue;
    const filename = path.join(logsDir, name);
    const canonical = fs.realpathSync(filename);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    logs.push({ filename, canonical, name, stage: match[1], attempt: Number(match[2]) });
  }
  return logs;
}

function stringsIn(value, collected = []) {
  if (typeof value === "string") collected.push(value);
  else if (Array.isArray(value)) for (const item of value) stringsIn(item, collected);
  else if (value && typeof value === "object") {
    for (const item of Object.values(value)) stringsIn(item, collected);
  }
  return collected;
}

function pinnedPackRoots(root, issue) {
  const roots = new Set();
  const add = (candidate, worktree = null) => {
    if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return;
    try {
      const layout = packLayout(candidate);
      if (worktree && fs.existsSync(worktree) && fs.realpathSync(worktree) === layout.root) return;
      if (fs.existsSync(path.join(layout.root, "VERSION"))) roots.add(layout.root.split(path.sep).join("/"));
    } catch {}
  };
  const registryPath = path.join(root, "workers.json");
  if (fs.existsSync(registryPath)) {
    try {
      const entry = JSON.parse(fs.readFileSync(registryPath, "utf8"))?.[issue];
      add(entry?.packRoot, entry?.worktree);
    } catch {}
  }
  const dispatchDir = path.join(root, "dispatch");
  if (isDirectory(dispatchDir)) {
    const prefix = `${issue}-a`;
    for (const name of fs.readdirSync(dispatchDir)) {
      if (!name.startsWith(prefix)) continue;
      try {
        const pins = JSON.parse(fs.readFileSync(path.join(dispatchDir, name, "pins.json"), "utf8"));
        add(pins?.packRoot, pins?.worktree);
      } catch {}
    }
  }
  return [...roots];
}

function looksLikeInstalledPackFile(filename, extraRoots = []) {
  const normalized = filename.split(path.sep).join("/");
  if (INSTALLED_PACK_FILE_RE.test(normalized)) return true;
  for (const packRoot of extraRoots) {
    if (normalized.startsWith(`${packRoot}/`) && PACK_DOC_REL_RE.test(normalized.slice(packRoot.length + 1))) {
      return true;
    }
  }
  return false;
}

function candidatePaths(text) {
  const expanded = text.replace(/~(?=\/)/g, os.homedir());
  const matches = expanded.match(/\/[A-Za-z0-9_@%+=:,./-]+/g) || [];
  return matches.map((candidate) => candidate.replace(/[:),\]}]+$/, ""));
}

function collectPackReading(logResults, extraRoots = []) {
  const readCounts = new Map();
  for (const log of logResults) {
    for (const { value } of log.events) {
      const inputs = log.transport.readingInputs(value);
      if (inputs === null) continue;
      const pathsInCommand = new Set();
      for (const text of inputs) {
        for (const candidate of candidatePaths(text)) {
          let canonicalPath = null;
          let matched = looksLikeInstalledPackFile(candidate, extraRoots);
          if (!matched && extraRoots.length > 0) {
            try {
              canonicalPath = fs.realpathSync(candidate);
              matched = looksLikeInstalledPackFile(canonicalPath, extraRoots);
            } catch {
              continue;
            }
          }
          if (!matched) continue;
          try {
            canonicalPath ??= fs.realpathSync(candidate);
            if (!fs.statSync(canonicalPath).isFile()) continue;
          } catch {
            continue;
          }
          pathsInCommand.add(canonicalPath);
        }
      }
      for (const canonical of pathsInCommand) {
        readCounts.set(canonical, (readCounts.get(canonical) || 0) + 1);
      }
    }
  }
  const files = [...readCounts.entries()]
    .map(([filename, readCount]) => ({
      path: filename,
      bytes: fs.statSync(filename).size,
      approx_tokens: Math.ceil(fs.statSync(filename).size / 4),
      read_commands: readCount,
    }))
    .sort((left, right) => left.path.localeCompare(right.path));
  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  return {
    method: "unique installed Mono skill/reference/template files named by logged read commands; repeated commands are reported but bytes are counted once",
    files,
    total_bytes: totalBytes,
    approx_tokens: Math.ceil(totalBytes / 4),
  };
}

function collectWorker(root, logs) {
  const total = zeroUsage();
  const oldRule = zeroUsage();
  const errors = [];
  let turns = 0;
  const attempts = [];
  const logResults = [];

  for (const log of logs) {
    const parsed = readWorkerLog(log.filename);
    const transport = parsed.transport;
    const measured = transport.attemptUsage(parsed, log.name);
    if (measured.usage) addUsage(total, measured.usage);
    if (measured.lastUsage) addUsage(oldRule, measured.lastUsage);
    errors.push(...measured.errors);
    turns += measured.turns;
    attempts.push({
      log: path.relative(root, log.filename), stage: log.stage, attempt: log.attempt,
      turns: measured.turns, usage: measured.usage, usage_status: measured.status,
      ...(measured.counting ? { counting: measured.counting } : {}),
    });
    logResults.push({ ...log, ...parsed, transport });
  }

  const complete = turns > 0 && attempts.every(attempt => attempt.usage_status === "measured");
  const usageStatus = errors.length
    ? unavailable("worker logs contain malformed JSON or invalid turn usage")
    : complete ? "measured"
    : attempts.some(attempt => attempt.usage_status.startsWith("incomplete:"))
      ? "incomplete: attempt interrupted before final usage"
      : unavailable("worker log contains no usage events");
  return {
    worker: {
      subtotal_kind: "diagnostic worker subtotal; not the full PR cost",
      attempt_count: logs.length,
      turns,
      usage: turns ? finalizeUsage(total) : null,
      usage_status: usageStatus,
      attempts,
      complete,
      errors,
    },
    oldRule: turns ? finalizeUsage(oldRule) : null,
    logResults,
  };
}

function loadJsonReports(root, issue) {
  const reports = [];
  // MONO-542: a retired attempt keeps its reports in consumed/KEY-aN/retired/{reports,fallback}/.
  const consumed = path.join(root, "consumed");
  const retired = isDirectory(consumed) ? fs.readdirSync(consumed).filter((name) => name.startsWith(`${issue}-a`))
    .flatMap((name) => ["reports", "fallback"].map((place) => path.join("consumed", name, "retired", place))) : [];
  for (const directory of ["reports", "consumed", ...retired]) {
    const absoluteDir = path.join(root, directory);
    if (!isDirectory(absoluteDir)) continue;
    for (const name of fs.readdirSync(absoluteDir)) {
      if (!name.startsWith(`${issue}-`) || !name.endsWith(".json")) continue;
      const filename = path.join(absoluteDir, name);
      try {
        const value = JSON.parse(fs.readFileSync(filename, "utf8"));
        reports.push({ filename, directory, name, value, mtimeMs: fs.statSync(filename).mtimeMs });
      } catch {
        // A malformed report cannot become evidence; other sources remain usable.
      }
    }
  }
  return reports;
}

function latestStageReport(reports, stage, issue) {
  return reports
    .filter((report) => report.value?.issue === issue && report.value?.stage === stage && !report.value.retired_at && !report.name.endsWith("-registry-retired.json") &&
      report.value.kind !== "confirmation-request" && (report.value.kind !== "phase" || (report.value.phase === "ship" && report.name === `${issue}-${stage}.json`)))
    .sort((left, right) => right.mtimeMs - left.mtimeMs)[0] ?? null;
}

function collectAutoreview(logResults) {
  let passes = 0;
  let outputs = 0;
  const helperUsage = zeroUsage();
  let usageEvents = 0;
  for (const log of logResults) {
    for (const { value } of log.events) {
      const output = log.transport.commandOutput(value);
      if (output === null) continue;
      if (!output.includes("autoreview target:") || !output.includes("review passes:")) continue;
      outputs += 1;
      const passMatch = /review passes:\s*([0-9]+)/.exec(output);
      if (passMatch) passes += Number(passMatch[1]);
      for (const line of output.split("\n")) {
        const usageMatch = /autoreview usage:\s*input=([0-9]+)\s+cached=([0-9]+)\s+output=([0-9]+)/i.exec(line);
        if (!usageMatch) continue;
        addUsage(helperUsage, {
          input_tokens: Number(usageMatch[1]),
          cached_input_tokens: Number(usageMatch[2]),
          cache_write_input_tokens: 0,
          output_tokens: Number(usageMatch[3]),
          reasoning_output_tokens: 0,
        });
        usageEvents += 1;
      }
    }
  }
  return {
    passes: outputs > 0 ? passes : unavailable("no autoreview helper output found in worker logs"),
    usage:
      usageEvents > 0
        ? finalizeUsage(helperUsage)
        : unavailable("autoreview helper output does not report token usage"),
  };
}

function receiptUsage(raw) {
  const counted = (key) => Number.isSafeInteger(raw?.[key]) && raw[key] >= 0;
  // Claude reports cache counters beside input; Codex reports cached input as a part of input.
  if (["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"].every(counted)) {
    return {
      ...zeroUsage(),
      input_tokens: raw.input_tokens + raw.cache_creation_input_tokens + raw.cache_read_input_tokens,
      cached_input_tokens: raw.cache_read_input_tokens,
      cache_write_input_tokens: raw.cache_creation_input_tokens,
      output_tokens: raw.output_tokens,
    };
  }
  if (["input_tokens", "cached_input_tokens", "output_tokens"].every(counted) && raw.cached_input_tokens <= raw.input_tokens) {
    return {
      ...zeroUsage(),
      input_tokens: raw.input_tokens,
      cached_input_tokens: raw.cached_input_tokens,
      output_tokens: raw.output_tokens,
      reasoning_output_tokens: counted("reasoning_output_tokens") ? raw.reasoning_output_tokens : 0,
    };
  }
  return null;
}

// Review cost comes from the gate's receipts: <evidenceRoot>/history/<runId>.json holds {receipt}
// (older ones also a signature); evidenceRoot is outside every worker grant.
// A receipt repeats every earlier round of its task attempt (task changes keep the record) and a reused
// round repeats an earlier receipt, so each round is counted once. Returns null when the Issue has no such receipt.
function collectReviewReceipts(evidenceRoot, issue) {
  const history = path.join(evidenceRoot, "history");
  if (!isDirectory(history)) return null;
  const attemptDirectory = new RegExp(`^${issue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-a[1-9][0-9]*$`);
  const rounds = new Map();
  const notReviewed = new Map();
  let receipts = 0;
  for (const name of fs.readdirSync(history).sort()) {
    if (!name.endsWith(".json")) continue;
    let receipt;
    try {
      const envelope = JSON.parse(fs.readFileSync(path.join(history, name), "utf8"));
      receipt = envelope.receipt;
    } catch {
      continue;
    }
    const pinsFile = receipt?.pins?.file;
    if (receipt?.producer !== REVIEW_PRODUCER || typeof pinsFile !== "string") continue;
    if (!attemptDirectory.test(path.basename(path.dirname(pinsFile)))) continue;
    receipts += 1;
    const review = receipt.review;
    for (const round of review?.record?.rounds ?? []) {
      rounds.set(canonical([path.dirname(pinsFile), round]), round.costs ?? []);
    }
    if (review?.outcome === "not-reviewed") notReviewed.set(receipt.runId ?? name, review.costs ?? []);
  }
  if (receipts === 0) return null;
  const total = zeroUsage();
  let calls = 0;
  let measuredCalls = 0;
  for (const cost of [...rounds.values(), ...notReviewed.values()].flat()) {
    calls += 1;
    const measured = receiptUsage(cost?.usage);
    // A Codex role call also runs a boundary probe; its tokens are part of the call.
    const probe = cost?.boundary?.probeUsage ?? null;
    const measuredProbe = probe === null ? null : receiptUsage(probe);
    if (measured) addUsage(total, measured);
    if (measuredProbe) addUsage(total, measuredProbe);
    if (measured && (probe === null || measuredProbe)) measuredCalls += 1;
  }
  return {
    passes: rounds.size,
    usage: measuredCalls > 0 ? finalizeUsage(total) : unavailable("review receipts carry no token usage"),
    receipts: { receipts, rounds: rounds.size, not_reviewed: notReviewed.size, calls, measured_calls: measuredCalls },
    source: history,
  };
}

function parseTranscriptUsage(filename, issue) {
  if (!filename) return unavailable("orchestrator session transcript path was not provided");
  const resolved = path.resolve(filename);
  if (!fs.existsSync(resolved)) return unavailable(`orchestrator transcript does not exist: ${resolved}`);
  const transport = legacyLogReader("codex-cli");
  return transport.transcriptUsage(transport.readLog(resolved), issue, resolved);
}

function ledgerEntryIssue(line) {
  const legacy = /^-\s+\d{2}:\d{2}\s+\(\d{2}\.\d{2}\)\s+([A-Z][A-Z0-9]*-[1-9][0-9]*)\b/.exec(line);
  if (legacy) return legacy[1];
  const iso = LEDGER_LINE_RE.exec(line);
  if (iso) {
    const rest = iso[2];
    const leading = /^([A-Z][A-Z0-9]*-[1-9][0-9]*)\b/.exec(rest);
    if (leading) return leading[1];
    const dispatched = DISPATCHED_RE.exec(rest);
    if (dispatched) return dispatched[1].toUpperCase();
    if (rest.startsWith("AUTO-MERGED ")) {
      try {
        const payload = JSON.parse(rest.slice("AUTO-MERGED ".length));
        if (typeof payload?.issue === "string" && ISSUE_KEY_RE.test(payload.issue)) return payload.issue;
      } catch {}
    }
    return null;
  }
  const bareIso = /^-\s+\d{4}-\d{2}-\d{2}T\S+\s+([A-Z][A-Z0-9]*-[1-9][0-9]*)\b/.exec(line);
  return bareIso?.[1] ?? null;
}

function ledgerEntries(root, issue) {
  const filename = path.join(root, "ledger.md");
  if (!fs.existsSync(filename)) return { filename, entries: [], allIssueLines: [] };
  let sectionYear = new Date().getUTCFullYear();
  const entries = [];
  const allIssueLines = [];
  for (const [index, line] of fs.readFileSync(filename, "utf8").split("\n").entries()) {
    const heading = /^##\s+(\d{4})-/.exec(line);
    if (heading) sectionYear = Number(heading[1]);
    if (ledgerEntryIssue(line) !== issue) continue;
    allIssueLines.push(line);
    let timestamp = null;
    const legacy = /^-\s+(\d{2}):(\d{2})\s+\((\d{2})\.(\d{2})\)/.exec(line);
    const iso = LEDGER_LINE_RE.exec(line) ?? /^-\s+(\d{4}-\d{2}-\d{2}T\S+)/.exec(line);
    if (legacy) {
      timestamp = new Date(
        Date.UTC(sectionYear, Number(legacy[4]) - 1, Number(legacy[3]), Number(legacy[1]), Number(legacy[2]))
      );
    } else if (iso) {
      const parsed = new Date(iso[1]);
      if (!Number.isNaN(parsed.getTime())) timestamp = parsed;
    }
    entries.push({ line: index + 1, text: line, timestamp });
  }
  return { filename, entries, allIssueLines };
}

function explicitReportTimestamp(report, names, { nested = true } = {}) {
  if (!report) return null;
  for (const name of names) {
    const queue = [report.value];
    while (queue.length > 0) {
      const value = queue.shift();
      if (!value || typeof value !== "object") continue;
      if (typeof value[name] === "string") {
        const parsed = new Date(value[name]);
        if (!Number.isNaN(parsed.getTime())) return parsed;
      }
      for (const child of Object.values(value)) {
        if (nested && child && typeof child === "object") queue.push(child);
      }
    }
  }
  return null;
}

function duration(start, end, missingReason) {
  if (!start || !end) return unavailable(missingReason);
  const milliseconds = end.getTime() - start.getTime();
  if (milliseconds < 0) return unavailable("recorded timestamps are non-monotonic");
  return {
    milliseconds,
    seconds: Math.round(milliseconds / 1000),
    human: formatDuration(milliseconds),
  };
}

function firstByTimestamp(entries, timestampOf = (entry) => entry.timestamp) {
  return entries
    .filter((entry) => timestampOf(entry))
    .sort((left, right) => timestampOf(left).getTime() - timestampOf(right).getTime())[0] ?? null;
}

function lastByTimestamp(entries) {
  return entries
    .filter((entry) => entry.timestamp)
    .sort((left, right) => right.timestamp.getTime() - left.timestamp.getTime())[0] ?? null;
}

function dispatchAnchor(entry) {
  const match = /thread\.started\s*≈\s*(\d{4}-\d{2}-\d{2}T\S+)/i.exec(entry.text);
  if (match) {
    const parsed = new Date(match[1]);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return entry.timestamp;
}

function collectIntervals(ledger, reports, issue) {
  const isDispatchEntry = (entry) => /\bDISPATCHED\b|GATE-PHASE SPAWN/i.test(entry.text);
  const dispatchEntries = ledger.entries.filter(isDispatchEntry);
  const nonDispatchEntries = ledger.entries.filter((entry) => !isDispatchEntry(entry));
  const isoDispatchEntries = dispatchEntries.filter((entry) =>
    LEDGER_LINE_RE.test(entry.text) || /^-\s+\d{4}-\d{2}-\d{2}T\S+/.test(entry.text)
  );
  const dispatchEntry = firstByTimestamp(
    isoDispatchEntries.length > 0 ? isoDispatchEntries : dispatchEntries,
    dispatchAnchor
  );
  const greenEntry = lastByTimestamp(
    nonDispatchEntries.filter((entry) => /\bSHIP GREEN\b|mono-ship[^\n]*\bgreen\b/i.test(entry.text))
  );
  const mergeEntry = lastByTimestamp(
    nonDispatchEntries.filter((entry) => /MERGED AND DEPLOYED|landed\/deployed|\bMERGED\b/i.test(entry.text))
  );
  const implementReport = latestStageReport(reports, "mono-implement", issue);
  const deliverReport = latestStageReport(reports, "mono-deliver", issue);
  const shipReport = latestStageReport(reports, "mono-ship", issue);
  const reportDispatchAt = explicitReportTimestamp(implementReport, [
    "dispatch_at",
    "dispatched_at",
    "started_at",
  ]);
  const deliverGreenAt = explicitReportTimestamp(deliverReport, ["green_at"], { nested: false })
    ?? (deliverReport?.value?.status === "green" && deliverReport.value.phase === "ship" ? explicitReportTimestamp(deliverReport, ["publishedAt"], { nested: false }) : null);
  const shipGreenAt = explicitReportTimestamp(shipReport, ["green_at", "completed_at", "reported_at"]);
  const deliverMergeAt = explicitReportTimestamp(deliverReport, ["merged_at", "merge_at"], { nested: false });
  const shipMergeAt = explicitReportTimestamp(shipReport, ["merged_at", "merge_at"]);
  const dispatchAt = reportDispatchAt ?? (dispatchEntry ? dispatchAnchor(dispatchEntry) : null);
  const greenAt = deliverGreenAt ?? shipGreenAt ?? greenEntry?.timestamp ?? null;
  const mergeAt = deliverMergeAt ?? shipMergeAt ?? mergeEntry?.timestamp ?? null;

  return {
    event_definitions: {
      start: "dispatch recorded for the Issue",
      green_pr: "green PR recorded for the Issue",
      merge: "merge recorded for the Issue",
    },
    sources: {
      dispatch: reportDispatchAt
        ? implementReport.filename
        : dispatchEntry?.timestamp
          ? `ledger.md:${dispatchEntry.line}`
          : unavailable("dispatch event not found"),
      green_pr: deliverGreenAt
        ? deliverReport.filename
        : shipGreenAt
          ? shipReport.filename
          : greenEntry?.timestamp
            ? `ledger.md:${greenEntry.line}`
            : unavailable("green PR event not found"),
      merge: deliverMergeAt
        ? deliverReport.filename
        : shipMergeAt
          ? shipReport.filename
          : mergeEntry?.timestamp
            ? `ledger.md:${mergeEntry.line}`
            : unavailable("merge event not found"),
    },
    dispatch_to_green_pr: duration(dispatchAt, greenAt, "dispatch or green PR event not found"),
    dispatch_to_merge: duration(dispatchAt, mergeAt, "dispatch or merge event not found; parked runs have no merge duration"),
  };
}

function collectModel(root, issue, logResults) {
  const registryPath = path.join(root, "workers.json");
  if (fs.existsSync(registryPath)) {
    try {
      const entry = JSON.parse(fs.readFileSync(registryPath, "utf8"))[issue];
      const model = entry?.model_policy?.model ?? entry?.model ?? entry?.model_launch?.model_parameter;
      const effort = entry?.model_policy?.effort ?? entry?.effort ?? entry?.model_launch?.effort_parameter;
      if (model || effort) {
        return {
          model: model ?? unavailable("registry entry has no model"),
          effort: effort ?? unavailable("registry entry has no effort"),
          source: "workers.json",
        };
      }
    } catch {
      // Fall through to log metadata.
    }
  }
  for (const log of logResults) {
    for (const { value } of log.events) {
      const metadata = log.transport.modelMetadata(value, log.name);
      if (metadata) return metadata;
    }
  }
  return {
    model: unavailable("registry entry was retired and logs carry no model metadata"),
    effort: unavailable("registry entry was retired and logs carry no effort metadata"),
    source: unavailable("no registry or log metadata"),
  };
}

function collectReviewRounds(shipReport) {
  const direct = shipReport?.value?.review_rounds;
  if (Number.isSafeInteger(direct) && direct >= 0) return direct;
  if (
    direct &&
    typeof direct === "object" &&
    Number.isSafeInteger(direct.novel_resolver_rounds) &&
    direct.novel_resolver_rounds >= 0
  ) {
    return direct.novel_resolver_rounds;
  }

  const candidates = stringsIn({
    notes: shipReport?.value?.notes,
    test_result: shipReport?.value?.tests?.result,
  });
  for (const candidate of candidates) {
    const match =
      /review rounds\s*[:=]\s*([0-9]+)/i.exec(candidate) ??
      /novel_resolver_rounds["'`]?\s*[:=]\s*([0-9]+)/i.exec(candidate);
    if (match && Number.isSafeInteger(Number(match[1]))) return Number(match[1]);
  }
  return unavailable("ship report does not report review rounds");
}

function formatTokenCount(value) {
  if (value >= 1_000_000) {
    return `${new Intl.NumberFormat("ru-RU", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value / 1_000_000)} млн`;
  }
  if (value >= 1_000) {
    return `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(
      Math.round(value / 1_000)
    )} тыс.`;
  }
  return new Intl.NumberFormat("ru-RU").format(value);
}

function formatDuration(milliseconds) {
  const minutes = Math.round(milliseconds / 60000);
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return hours > 0 ? `${hours} ч ${remainder} мин` : `${remainder} мин`;
}

function shortUnavailable(value) {
  if (String(value).startsWith("incomplete:")) return "неполно (попытка прервана)";
  const reason = String(value).replace(/^unavailable:\s*/, "").toLowerCase();
  if (reason.includes("autoreview helper output does not report token usage")) {
    return "н/д (помощник не сообщает учёт)";
  }
  if (reason.includes("no autoreview helper output")) return "н/д (вывод помощника не найден)";
  if (reason.includes("review receipts carry no token usage")) return "н/д (в квитанциях нет учёта)";
  if (reason.includes("transcript path was not provided")) return "н/д (транскрипт не передан)";
  if (reason.includes("transcript does not exist")) return "н/д (транскрипт не найден)";
  if (reason.includes("no orchestrator turns")) return "н/д (ходы задачи не найдены)";
  if (reason.includes("multi-issue turn")) return "н/д (ход затрагивает несколько задач)";
  if (reason.includes("worker logs contain malformed json or invalid turn usage")) {
    return "н/д (неполные данные в логах)";
  }
  if (reason.includes("ship report does not report review rounds")) {
    return "н/д (отчёт не содержит число)";
  }
  if (reason.includes("non-monotonic")) return "н/д (время записано несогласованно)";
  if (reason.includes("event not found")) return "н/д (событие не записано)";
  if (reason.includes("registry entry was retired")) return "н/д (запись реестра снята)";
  if (reason.includes("registry entry has no") || reason.includes("metadata has no")) {
    return "н/д (метаданные не записаны)";
  }
  return "н/д (данные недоступны)";
}

function compactComponent(value) {
  if (typeof value === "string") return shortUnavailable(value);
  return formatTokenCount(value.non_overlapping_total_tokens);
}

function compactDuration(value) {
  return typeof value === "string" ? shortUnavailable(value) : value.human;
}

function compactModel(model) {
  const modelMissing = typeof model.model === "string" && model.model.startsWith("unavailable:");
  const effortMissing = typeof model.effort === "string" && model.effort.startsWith("unavailable:");
  if (modelMissing && effortMissing) return shortUnavailable(model.model);
  const modelValue = modelMissing ? shortUnavailable(model.model) : model.model;
  const effortValue = effortMissing ? shortUnavailable(model.effort) : model.effort;
  return `${modelValue}/${effortValue}`;
}

function reviewCostLine(autoreview) {
  const { rounds, not_reviewed: notReviewed, calls, measured_calls: measuredCalls } = autoreview.receipts;
  const failed = notReviewed ? ` (не состоялось: ${notReviewed})` : "";
  const coverage = measuredCalls > 0 && measuredCalls < calls ? ` (измерено ${measuredCalls} из ${calls} вызовов)` : "";
  const tokens = typeof autoreview.usage === "string" ? shortUnavailable(autoreview.usage) : `${compactComponent(autoreview.usage)} токенов`;
  return `авто-ревью: кругов ${rounds}${failed}, ${tokens}${coverage}`;
}

function russianLine(result) {
  const totalIsMeasured = result.measurable_total_status === "measured";
  const measured = totalIsMeasured
    ? formatTokenCount(result.measurable_total.non_overlapping_total_tokens)
    : shortUnavailable(result.measurable_total_status);
  const measuredInput = totalIsMeasured ? formatTokenCount(result.measurable_total.input_tokens) : null;
  const measuredOutput = totalIsMeasured ? formatTokenCount(result.measurable_total.output_tokens) : null;
  const cachedPercent =
    !totalIsMeasured || result.measurable_total.input_tokens === 0
      ? 0
      : Math.round(
          (result.measurable_total.cached_input_tokens / result.measurable_total.input_tokens) * 100
        );
  const worker =
    result.worker.usage_status === "measured"
      ? formatTokenCount(result.worker.usage.non_overlapping_total_tokens)
      : shortUnavailable(result.worker.usage_status);
  const autoreview = result.autoreview.receipts ? reviewCostLine(result.autoreview) : `авто-ревью ${compactComponent(result.autoreview.usage)}`;
  const orchestrator = compactComponent(
    typeof result.orchestrator.usage === "string"
      ? result.orchestrator.usage
      : result.orchestrator.usage.usage
  );
  const green = compactDuration(result.intervals.dispatch_to_green_pr);
  const merge = compactDuration(result.intervals.dispatch_to_merge);
  const rounds =
    typeof result.review_rounds === "string"
      ? shortUnavailable(result.review_rounds)
      : String(result.review_rounds);
  const model = compactModel(result.model);
  const measuredClause = totalIsMeasured
    ? `${measured} токенов измеримо (вход ${measuredInput}, из кэша ${cachedPercent}%, выход ${measuredOutput})`
    : `${measured}; итог неполный`;
  return `Цена волны ${result.issue}: ${measuredClause}; исполнитель ${worker}, ${autoreview}, оркестратор ${orchestrator}; чтение пака ~${formatTokenCount(result.pack_reading.approx_tokens)} токенов; до зелёного PR ${green}, до слияния ${merge}; круги ревью ${rounds}${result.autoreview.receipts ? "" : `; проходов авто-ревью ${typeof result.autoreview.passes === "number" ? result.autoreview.passes : shortUnavailable(result.autoreview.passes)}`}; модель/усилие ${model}; ${PHASE_USAGE_NOTE}.`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = resolveRoot(args.root, args.issue);
  const logs = attemptLogFiles(root, args.issue);
  if (logs.length === 0) throw new Error(`no attempt logs found for ${args.issue}`);
  const { worker, oldRule, logResults } = collectWorker(root, logs);
  const reports = loadJsonReports(root, args.issue);
  const ledger = ledgerEntries(root, args.issue);
  const evidenceRoot = args.evidenceRoot || productFolder(path.join(process.env.MONO_WORKFLOW_STATE_ROOT || monoHome(), "evidence"), folderProduct(root));
  // Attempts from before review moved into the gate have no such receipts: their logs hold the helper output.
  const autoreview = collectReviewReceipts(evidenceRoot, args.issue) ?? collectAutoreview(logResults);
  const orchestratorUsage = parseTranscriptUsage(args.orchestratorTranscript, args.issue);
  const orchestrator = {
    ledger_entries: ledger.allIssueLines.length,
    usage: orchestratorUsage,
  };
  const measuredUsage = zeroUsage();
  if (worker.usage) addUsage(measuredUsage, worker.usage);
  if (typeof autoreview.usage !== "string") addUsage(measuredUsage, autoreview.usage);
  if (typeof orchestratorUsage !== "string") addUsage(measuredUsage, orchestratorUsage.usage);
  const shipReport = latestStageReport(reports, "mono-ship", args.issue);
  const deliverReport = latestStageReport(reports, "mono-deliver", args.issue);
  const directRounds = deliverReport?.value?.review_rounds;
  const deliveryRoundsValid = Number.isSafeInteger(directRounds) && directRounds >= 0;
  const reviewRounds = deliveryRoundsValid ? directRounds : collectReviewRounds(shipReport);
  const result = {
    schema_version: 1,
    issue: args.issue,
    orchestrator_root: root,
    accounting: {
      rule: logResults.some(log => log.transport.transport === "claude-cli")
        ? "count every attempt log exactly once: sum each Claude result; sum Codex turn.completed usage when a log reports each run separately and take the last value when its counters never decrease (thread totals, per attempt `counting`); Claude cache reads and creation join normalized input; cached input is not added again"
        : "count every stage and attempt log exactly once: sum turn.completed usage when a log reports each run separately, take the last value when its counters never decrease (thread totals, per attempt `counting`); cached input remains a subset of input and is not added again",
      attempt_logs: logs.map((log) => path.relative(root, log.filename)),
    },
    worker,
    accounting_comparison: {
      old_last_event_rule: oldRule,
      corrected_all_turns: worker.usage,
      input_delta_tokens: worker.usage ? worker.usage.input_tokens - oldRule.input_tokens : null,
      explanation:
        logResults.some(log => log.transport.transport === "claude-cli")
          ? "The last-event comparison retains one result per attempt. Claude results and Codex logs that report each run separately are summed across continuations; a Codex log that reports thread totals already carries the whole attempt in its last event. Missing final events preserve incomplete coverage."
          : "The retired hand-count rule kept only the last turn.completed event of each attempt. Logs that report each run separately are summed, so the corrected figure is larger whenever such an attempt has more than one completed turn; logs that report thread totals already carry the whole attempt in the last event, so both figures match.",
    },
    autoreview,
    orchestrator,
    measurable_total: worker.usage || typeof autoreview.usage !== "string" || typeof orchestratorUsage !== "string"
      ? finalizeUsage(measuredUsage) : null,
    measurable_total_status: worker.usage_status,
    pack_reading: collectPackReading(logResults, pinnedPackRoots(root, args.issue)),
    intervals: collectIntervals(ledger, reports, args.issue),
    review_rounds: reviewRounds,
    review_rounds_source: deliveryRoundsValid
      ? deliverReport.filename
      : typeof reviewRounds === "number" ? shipReport.filename : unavailable("no valid review rounds in delivery or ship report"),
    model: collectModel(root, args.issue, logResults),
    phase_usage_note: PHASE_USAGE_NOTE,
  };
  console.log(JSON.stringify(result, null, 2));
  console.log(russianLine(result));
}

main().catch(error => {
  console.error(`wave-cost: ${error.message}`);
  process.exit(1);
});

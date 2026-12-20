// Unified change-size counting rule (P-MONO-425 U4, U6): single source of truth for
// Handoff forecasting categories, post-work review receipts, progressStop warnings,
// and merge closeout size summaries.
import path from "node:path";
import { execFileSync } from "node:child_process";

export const TSHIRT_SIZES = Object.freeze(["XS", "S", "M", "L", "XL"]);
export const TSHIRT_THRESHOLDS = Object.freeze({ XS: 50, S: 200, M: 500, L: 800, XL: 1000 });
export const OVER_XL = "больше XL";
export const SIZE_THRESHOLDS = Object.freeze({ lines: 1000, files: 50, taskChanges: 2 });

export const LOCK_SUFFIX = ".lock";
export const LOCK_FILENAMES = Object.freeze([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "bun.lockb",
  "go.sum",
  "Package.resolved",
]);
export const SNAPSHOT_DIR = "__snapshots__/";
export const SNAPSHOT_SUFFIX = ".snap";
export const GENERATED_MARKER = ".generated.";
export const GENERATED_ATTR = "linguist-generated";

export const TEST_DIRS = Object.freeze(["test/", "tests/", "__tests__/", "Tests/"]);
export const TEST_PATTERNS = Object.freeze([
  "*.test.*",
  "*.spec.*",
  "*Tests.swift",
  "*_test.go",
  "test_*.py",
]);

const SAFE_GIT_ARGS = [
  "--no-pager",
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.pager=cat",
  "-c", "advice.graftFileDeprecated=false",
];

function safeGitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_GRAFT_FILE: "/dev/null",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  });
  return env;
}

function runGit(repo, args, { input } = {}) {
  return execFileSync("git", [...SAFE_GIT_ARGS, ...args], {
    cwd: repo,
    env: safeGitEnv(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...(input !== undefined ? { input } : {}),
  });
}

export function normalizePath(filePath) {
  return String(filePath ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
}

export function exclusionCategory(filePath, { generatedAttrs } = {}) {
  const normalized = normalizePath(filePath);
  const base = path.posix.basename(normalized);
  if (base.endsWith(LOCK_SUFFIX) || LOCK_FILENAMES.includes(base)) return "lock";
  if (/(?:^|\/)__snapshots__\//.test(normalized) || base.endsWith(SNAPSHOT_SUFFIX)) return "snapshot";
  if (base.includes(GENERATED_MARKER) || generatedAttrs?.has(normalized)) return "generated";
  return null;
}

export function isTestPath(filePath) {
  const normalized = normalizePath(filePath);
  if (/(?:^|\/)(?:test|tests|__tests__|Tests)\//.test(normalized)) return true;
  const base = path.posix.basename(normalized);
  return /\.test\.[^/]+$/.test(base)
    || /\.spec\.[^/]+$/.test(base)
    || /Tests\.swift$/.test(base)
    || /_test\.go$/.test(base)
    || /^test_[^/]+\.py$/.test(base);
}

export function tshirtForLines(lines) {
  if (!Number.isFinite(lines) || lines <= TSHIRT_THRESHOLDS.XS) return "XS";
  if (lines <= TSHIRT_THRESHOLDS.S) return "S";
  if (lines <= TSHIRT_THRESHOLDS.M) return "M";
  if (lines <= TSHIRT_THRESHOLDS.L) return "L";
  if (lines <= TSHIRT_THRESHOLDS.XL) return "XL";
  return OVER_XL;
}

export function parseNumstatZ(output) {
  const tokens = String(output ?? "").split("\0");
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(token);
    if (!match) continue;
    const binary = match[1] === "-" || match[2] === "-";
    const lines = binary ? 0 : Number(match[1]) + Number(match[2]);
    let filePath = match[3];
    let previousPath = null;
    if (filePath === "") {
      previousPath = tokens[++i] ?? "";
      filePath = tokens[++i] ?? "";
    }
    if (!filePath) continue;
    entries.push({
      path: normalizePath(filePath),
      ...(previousPath ? { previousPath: normalizePath(previousPath) } : {}),
      lines,
      binary,
    });
  }
  return entries;
}

function readLinguistGeneratedAttrs(repo, head, paths) {
  const generated = new Set();
  if (!paths.length) return generated;
  const output = runGit(
    repo,
    ["check-attr", `--source=${head}`, "--stdin", "-z", GENERATED_ATTR],
    { input: `${paths.join("\0")}\0` },
  );
  const tokens = output.split("\0");
  for (let i = 0; i + 2 < tokens.length; i += 3) {
    const filePath = tokens[i];
    const attr = tokens[i + 1];
    const value = tokens[i + 2];
    if (attr === GENERATED_ATTR && (value === "set" || value === "true")) {
      generated.add(normalizePath(filePath));
    }
  }
  return generated;
}

export function summarizeEntries(entries, { taskChanges = 0, forecast = null, generatedAttrs } = {}) {
  const normalizedForecast = TSHIRT_SIZES.includes(forecast) ? forecast : null;
  let lines = 0;
  let testLines = 0;
  let files = 0;
  const excluded = { files: 0, lines: 0, lock: 0, snapshot: 0, generated: 0, binary: 0 };
  for (const entry of entries) {
    const category = exclusionCategory(entry.path, { generatedAttrs });
    if (category) {
      excluded.files += 1;
      excluded.lines += entry.lines;
      excluded[category] += 1;
      continue;
    }
    if (entry.binary) {
      excluded.files += 1;
      excluded.binary += 1;
      continue;
    }
    files += 1;
    lines += entry.lines;
    if (isTestPath(entry.path)) testLines += entry.lines;
  }
  const testShare = lines === 0 ? null : Math.round((testLines / lines) * 100);
  const actual = tshirtForLines(lines);
  const reasons = [];
  if (lines > SIZE_THRESHOLDS.lines) reasons.push("lines");
  if (files > SIZE_THRESHOLDS.files) reasons.push("files");
  if (taskChanges > SIZE_THRESHOLDS.taskChanges) reasons.push("taskChanges");
  return {
    lines,
    testLines,
    testShare,
    files,
    excluded,
    taskChanges,
    forecast: normalizedForecast,
    actual,
    reasons,
    oversized: reasons.length > 0,
  };
}

export function measureChangeSize(repo, base, head, { taskChanges = 0, forecast = null } = {}) {
  let fork = base;
  try {
    const merged = runGit(repo, ["merge-base", base, head]).trim();
    if (merged) fork = merged;
  } catch {
    // Unrelated commits in synthetic fixtures fall back to direct diff against base.
  }
  const output = runGit(repo, ["-c", "diff.renames=true", "diff", "--find-renames", "--numstat", "-z", fork, head, "--"]);
  const entries = parseNumstatZ(output);
  const attrCandidates = entries.filter(entry => !exclusionCategory(entry.path)).map(entry => entry.path);
  const generatedAttrs = readLinguistGeneratedAttrs(repo, head, attrCandidates);
  return summarizeEntries(entries, { taskChanges, forecast, generatedAttrs });
}

export function measureChangeSizeFromPrFiles(files, { taskChanges = 0, forecast = null } = {}) {
  const entries = (Array.isArray(files) ? files : []).map(file => {
    const additions = Number(file.additions) || 0;
    const deletions = Number(file.deletions) || 0;
    const binary = file.binary === true || (additions === 0 && deletions === 0 && file.patch === undefined && file.status !== "renamed");
    return {
      path: normalizePath(file.filename),
      lines: binary ? 0 : additions + deletions,
      binary,
    };
  });
  return summarizeEntries(entries, { taskChanges, forecast });
}

// Reads both new receipts (with `reasons`) and legacy receipts (with only `oversized`).
export function sizeReasons(size) {
  if (!size || typeof size !== "object") return [];
  if (Array.isArray(size.reasons)) {
    return size.reasons.filter(reason => ["lines", "files", "taskChanges"].includes(reason));
  }
  if (size.oversized !== true) return [];
  const reasons = [];
  if (Number.isFinite(size.lines) && size.lines > SIZE_THRESHOLDS.lines) reasons.push("lines");
  if (Number.isFinite(size.files) && size.files > SIZE_THRESHOLDS.files) reasons.push("files");
  if (Number.isFinite(size.taskChanges) && size.taskChanges > SIZE_THRESHOLDS.taskChanges) reasons.push("taskChanges");
  return reasons.length ? reasons : ["oversized"];
}

export function formatSizeLine(size) {
  if (!size || !Number.isFinite(size.lines)) return "";
  const forecast = TSHIRT_SIZES.includes(size.forecast) ? `прогноз ${size.forecast}` : "прогноза нет";
  const actual = size.actual ?? tshirtForLines(size.lines);
  const share = size.lines === 0
    ? " (тесты: нет строк)"
    : Number.isFinite(size.testShare)
      ? ` (тесты ${size.testShare}%)`
      : Number.isFinite(size.testLines)
        ? ` (тесты ${Math.round((size.testLines / size.lines) * 100)}%)`
        : "";
  return `Размер: ${forecast}, факт ${size.lines} строк${share}, ${actual}`;
}

export function formatSizeWarningReasons(size) {
  return sizeReasons(size).map(reason => {
    if (reason === "lines") return `строк ${size.lines} > ${SIZE_THRESHOLDS.lines} (${OVER_XL})`;
    if (reason === "files") return `файлов ${size.files} > ${SIZE_THRESHOLDS.files}`;
    if (reason === "taskChanges") return `смен задачи ${size.taskChanges} > ${SIZE_THRESHOLDS.taskChanges}`;
    return `прежний флаг oversized (${size.lines} строк, ${size.files} файлов, ${size.taskChanges} смен задачи)`;
  }).join(", ");
}

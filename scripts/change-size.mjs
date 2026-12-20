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

function runGit(repo, args, { input, binary = false } = {}) {
  return execFileSync("git", [...SAFE_GIT_ARGS, ...args], {
    cwd: repo,
    env: safeGitEnv(),
    ...(binary ? {} : { encoding: "utf8" }),
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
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

export function parseNameStatusZ(output) {
  const tokens = String(output ?? "").split("\0");
  const statuses = new Map();
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    if (!status) continue;
    const code = status[0];
    if (code === "R" || code === "C") {
      i += 1; // previousPath
      const nextPath = tokens[++i] ?? "";
      if (nextPath) statuses.set(normalizePath(nextPath), code);
    } else {
      const filePath = tokens[++i] ?? "";
      if (filePath) statuses.set(normalizePath(filePath), code);
    }
  }
  return statuses;
}

export function attributePathsFor(paths) {
  const dirs = new Set([""]);
  for (const raw of paths ?? []) {
    const normalized = normalizePath(raw);
    if (!normalized) continue;
    let dir = path.posix.dirname(normalized);
    while (dir && dir !== ".") {
      dirs.add(dir);
      const parent = path.posix.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return [...dirs]
    .sort((a, b) => (a ? a.split("/").length : 0) - (b ? b.split("/").length : 0) || a.localeCompare(b))
    .map(dir => (dir ? `${dir}/.gitattributes` : ".gitattributes"));
}

const POSIX_CLASSES = Object.freeze({
  alnum: "0-9A-Za-z",
  alpha: "A-Za-z",
  ascii: "\\x00-\\x7F",
  blank: " \\t",
  cntrl: "\\x00-\\x1F\\x7F",
  digit: "0-9",
  graph: "\\x21-\\x7E",
  lower: "a-z",
  print: "\\x20-\\x7E",
  punct: "!\"#$%&'()*+,\\-./:;<=>?@\\[\\\\\\]^_`{|}~",
  space: " \\t\\n\\r\\v\\f",
  upper: "A-Z",
  word: "0-9A-Za-z_",
  xdigit: "0-9A-Fa-f",
});

function escapeRegexChar(ch) {
  return /[.+^${}()|\\[\]]/.test(ch) ? `\\${ch}` : ch;
}

function escapeCharClassChar(ch) {
  return /[\\\]^[-]/u.test(ch) ? `\\${ch}` : ch;
}

function globToRegex(pattern) {
  let body = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "\\" && i + 1 < pattern.length) {
      body += escapeRegexChar(pattern[++i]);
      continue;
    }
    if (ch === "/" && pattern.slice(i, i + 4) === "/**/") {
      body += "/(?:.*/)?";
      i += 3;
      continue;
    }
    if (ch === "/" && pattern.slice(i) === "/**") {
      body += "/.*";
      break;
    }
    if (i === 0 && pattern.startsWith("**/")) {
      body += "(?:.*/)?";
      i += 2;
      continue;
    }
    if (ch === "*" && pattern[i + 1] === "*") {
      body += ".*";
      i += 1;
      continue;
    }
    if (ch === "*") {
      body += "[^/]*";
      continue;
    }
    if (ch === "?") {
      body += "[^/]";
      continue;
    }
    if (ch === "[") {
      let j = i + 1;
      let neg = false;
      if (j < pattern.length && (pattern[j] === "!" || pattern[j] === "^")) {
        neg = true;
        j += 1;
      }
      let inner = "";
      let closed = false;
      if (j < pattern.length && pattern[j] === "]") {
        inner += "\\]";
        j += 1;
      }
      for (; j < pattern.length; j += 1) {
        if (pattern[j] === "\\" && j + 1 < pattern.length) {
          inner += escapeCharClassChar(pattern[++j]);
          continue;
        }
        if (pattern[j] === "[" && pattern[j + 1] === ":") {
          const end = pattern.indexOf(":]", j + 2);
          if (end !== -1) {
            const name = pattern.slice(j + 2, end);
            if (Object.hasOwn(POSIX_CLASSES, name)) {
              inner += POSIX_CLASSES[name];
              j = end + 1;
              continue;
            }
          }
        }
        if (pattern[j] === "]") {
          closed = true;
          break;
        }
        inner += pattern[j] === "[" ? "\\[" : pattern[j];
      }
      if (closed && inner) {
        body += `(?:(?!/)[${neg ? "^" : ""}${inner}])`;
        i = j;
        continue;
      }
      body += "\\[";
      continue;
    }
    body += escapeRegexChar(ch);
  }
  try {
    return new RegExp(`^${body}$`, "u");
  } catch {
    return null;
  }
}

function splitAttrLine(trimmed) {
  let pattern = "";
  let i = 0;
  if (trimmed[0] === '"') {
    i = 1;
    while (i < trimmed.length && trimmed[i] !== '"') {
      if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
        const next = trimmed[++i];
        pattern += next === "t" ? "\t" : next === "n" ? "\n" : next;
      } else {
        pattern += trimmed[i];
      }
      i += 1;
    }
    if (trimmed[i] === '"') i += 1;
  } else {
    while (i < trimmed.length && trimmed[i] !== " " && trimmed[i] !== "\t") {
      if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
        pattern += trimmed[++i];
      } else {
        pattern += trimmed[i];
      }
      i += 1;
    }
  }
  const rest = trimmed.slice(i).trim();
  const tokens = rest ? rest.split(/[ \t]+/) : [];
  return { pattern, tokens };
}

function resolveAttrTokens(tokens, macros) {
  let hasUpdate = false;
  let value = undefined;
  const apply = (list, depth = 0) => {
    if (depth > 8) return;
    for (const token of list) {
      if (token === GENERATED_ATTR || token === `${GENERATED_ATTR}=true`) {
        hasUpdate = true;
        value = true;
      } else if (token === `-${GENERATED_ATTR}` || token === `${GENERATED_ATTR}=false`) {
        hasUpdate = true;
        value = false;
      } else if (token === `!${GENERATED_ATTR}`) {
        hasUpdate = true;
        value = undefined;
      } else if (token.startsWith(`${GENERATED_ATTR}=`)) {
        hasUpdate = true;
        value = false;
      } else if (macros.has(token)) {
        apply(macros.get(token), depth + 1);
      } else if (token.startsWith("-") && macros.has(token.slice(1))) {
        apply(macros.get(token.slice(1)).map(item => (item.startsWith("-") || item.startsWith("!") ? item : `-${item.split("=")[0]}`)), depth + 1);
      } else if (token.startsWith("!") && macros.has(token.slice(1))) {
        apply(macros.get(token.slice(1)).map(item => `!${item.replace(/^[-!]/, "").split("=")[0]}`), depth + 1);
      }
    }
  };
  apply(tokens);
  return { hasUpdate, value };
}

function parseGitattributes(content, macros = new Map(), allowMacros = false) {
  const rules = [];
  for (const rawLine of String(content ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = rawLine.replace(/^[ \t]+/, "");
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) continue;
    if (trimmed.startsWith("[attr]")) {
      if (allowMacros) {
        const parts = trimmed.slice(6).trim().split(/[ \t]+/);
        if (parts.length >= 2) macros.set(parts[0], parts.slice(1));
      }
      continue;
    }
    const { pattern, tokens } = splitAttrLine(trimmed);
    if (!pattern || !tokens.length || pattern.endsWith("/")) continue;
    const { hasUpdate, value } = resolveAttrTokens(tokens, macros);
    if (!hasUpdate) continue;
    const anchored = pattern.includes("/");
    const effective = pattern.startsWith("/") ? pattern.slice(1) : pattern;
    if (!effective) continue;
    const regex = globToRegex(effective);
    if (regex) rules.push({ anchored, regex, value });
  }
  return rules;
}

export function evaluateLinguistGenerated(paths, attrFiles) {
  const generated = new Set();
  if (!paths?.length || !attrFiles) return generated;
  const entries = attrFiles instanceof Map ? [...attrFiles.entries()] : Object.entries(attrFiles);
  if (!entries.length) return generated;
  const byDir = new Map();
  const sorted = entries
    .map(([attrPath, content]) => {
      const norm = normalizePath(attrPath);
      const dir = norm === ".gitattributes" ? "" : norm.endsWith("/.gitattributes") ? norm.slice(0, -("/.gitattributes".length)) : null;
      return dir === null || typeof content !== "string" ? null : { dir, content };
    })
    .filter(Boolean)
    .sort((a, b) => (a.dir ? a.dir.split("/").length : 0) - (b.dir ? b.dir.split("/").length : 0) || a.dir.localeCompare(b.dir));
  const macros = new Map();
  for (const { dir, content } of sorted) {
    const rules = parseGitattributes(content, macros, dir === "");
    if (rules.length) byDir.set(dir, rules);
  }
  if (!byDir.size) return generated;
  for (const raw of paths) {
    const normalized = normalizePath(raw);
    if (!normalized) continue;
    const segments = normalized.split("/");
    const ancestorDirs = [""];
    for (let i = 0; i < segments.length - 1; i += 1) {
      ancestorDirs.push(segments.slice(0, i + 1).join("/"));
    }
    let state = undefined;
    for (const dir of ancestorDirs) {
      const rules = byDir.get(dir);
      if (!rules) continue;
      const rel = dir ? normalized.slice(dir.length + 1) : normalized;
      const base = path.posix.basename(rel);
      for (const rule of rules) {
        if (rule.regex.test(rule.anchored ? rel : base)) state = rule.value;
      }
    }
    if (state === true) generated.add(normalized);
  }
  return generated;
}

export function readLinguistGeneratedFromTree(repo, ref, paths) {
  const generated = new Set();
  if (!paths?.length) return generated;
  const attrPaths = attributePathsFor(paths);
  const treeOut = runGit(repo, ["--literal-pathspecs", "ls-tree", "-r", "-z", ref, "--", ...attrPaths]);
  const blobs = [];
  for (const entry of treeOut.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const meta = entry.slice(0, tab).split(" ");
    const filePath = normalizePath(entry.slice(tab + 1));
    if (meta[1] === "blob" && /^[a-f0-9]{40,64}$/.test(meta[2] ?? "")) {
      blobs.push({ path: filePath, sha: meta[2] });
    }
  }
  if (!blobs.length) return generated;
  const uniqueShas = [...new Set(blobs.map(blob => blob.sha))];
  const raw = runGit(repo, ["cat-file", "--batch"], { input: `${uniqueShas.join("\n")}\n`, binary: true });
  const contentsBySha = new Map();
  let pos = 0;
  while (pos < raw.length) {
    const nl = raw.indexOf(0x0a, pos);
    if (nl === -1) break;
    const header = raw.subarray(pos, nl).toString("utf8");
    pos = nl + 1;
    const parts = header.split(" ");
    if (parts.length < 3 || parts[1] === "missing") continue;
    const size = Number(parts[2]);
    if (!Number.isFinite(size) || size < 0 || pos + size > raw.length) break;
    contentsBySha.set(parts[0], raw.subarray(pos, pos + size).toString("utf8"));
    pos += size;
    if (raw[pos] === 0x0a) pos += 1;
  }
  const attrFiles = new Map();
  for (const blob of blobs) {
    if (contentsBySha.has(blob.sha)) attrFiles.set(blob.path, contentsBySha.get(blob.sha));
  }
  return evaluateLinguistGenerated(paths, attrFiles);
}

function readLinguistGeneratedAttrs(repo, ref, paths) {
  const generated = new Set();
  if (!paths.length) return generated;
  let output;
  try {
    output = runGit(
      repo,
      ["check-attr", `--source=${ref}`, "--stdin", "-z", GENERATED_ATTR],
      { input: `${paths.join("\0")}\0` },
    );
  } catch (error) {
    // Git < 2.40 (for example Git 2.39) does not support `check-attr --source`.
    const detail = `${error?.stderr ?? ""} ${error?.message ?? ""}`;
    if (error?.status === 129 || /unknown option|usage:\s*git check-attr/i.test(detail)) {
      return readLinguistGeneratedFromTree(repo, ref, paths);
    }
    throw error;
  }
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
  const statusOutput = runGit(repo, ["-c", "diff.renames=true", "diff", "--find-renames", "--name-status", "-z", fork, head, "--"]);
  const statuses = parseNameStatusZ(statusOutput);
  const presentCandidates = [];
  const deletedCandidates = [];
  for (const entry of entries) {
    if (exclusionCategory(entry.path)) continue;
    if (statuses.get(entry.path) === "D") deletedCandidates.push(entry.path);
    else presentCandidates.push(entry.path);
  }
  const generatedAttrs = new Set([
    ...readLinguistGeneratedAttrs(repo, head, presentCandidates),
    ...readLinguistGeneratedAttrs(repo, fork, deletedCandidates),
  ]);
  return summarizeEntries(entries, { taskChanges, forecast, generatedAttrs });
}

export function measureChangeSizeFromPrFiles(files, {
  taskChanges = 0,
  forecast = null,
  generatedAttrs = null,
  gitattributes = null,
  baseGitattributes = null,
} = {}) {
  const entries = (Array.isArray(files) ? files : []).map(file => {
    const additions = Number(file.additions) || 0;
    const deletions = Number(file.deletions) || 0;
    const binary = file.binary === true || (additions === 0 && deletions === 0 && file.patch === undefined && file.status !== "renamed");
    return {
      path: normalizePath(file.filename),
      status: file.status ?? null,
      lines: binary ? 0 : additions + deletions,
      binary,
    };
  });
  const combinedGenerated = new Set(generatedAttrs ?? []);
  if (gitattributes || baseGitattributes) {
    const presentPaths = entries.filter(entry => !entry.binary && entry.status !== "removed" && !exclusionCategory(entry.path)).map(entry => entry.path);
    const removedPaths = entries.filter(entry => !entry.binary && entry.status === "removed" && !exclusionCategory(entry.path)).map(entry => entry.path);
    for (const p of evaluateLinguistGenerated(presentPaths, gitattributes)) combinedGenerated.add(p);
    for (const p of evaluateLinguistGenerated(removedPaths, baseGitattributes ?? gitattributes)) combinedGenerated.add(p);
  }
  return summarizeEntries(entries, { taskChanges, forecast, generatedAttrs: combinedGenerated });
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

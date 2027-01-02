#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { validateConfig } from "./project-config.mjs";
import { readingPaths, resolveReadingPath } from "./read-budget.mjs";
import { isMain } from "./runtime.mjs";
import { checkPlugin, resolveSkillPath } from "./validate-plugin.mjs";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MARKDOWN_DIRS = ["skills", "references", "templates", "agents"];
const ROOT_MARKDOWN_FILES = ["AGENTS.md", "HANDBOOK.md", "README.md"];
const MARKDOWN_LINK = /(!?)\[([^\[\]]*)\]\(((?:<(?:корень|pack-root)>\/)?[^()\s<>]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\)/g;
const PACK_PREFIX_PATH = /(?<![\w/.-])((?:<(?:корень|pack-root)>\/)(?:skills|references|templates|scripts|evals|agents)\/[\w./-]+\.(?:md|mjs|json|sh))(?![\w.-])/g;
const BACKTICK_PACK_PATH = /`((?:(?:\.\.?\/)+|(?:skills|references|templates|scripts|evals|agents)\/)[\w./-]+\.(?:md|mjs|json|sh))`/g;
const EXTERNAL_URL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

const toPosix = (filePath) => filePath.split(path.sep).join("/");

function walkMarkdown(root, dir) {
  const fullDir = path.join(root, dir);
  if (!fs.existsSync(fullDir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkMarkdown(root, rel));
    else if (entry.isFile() && entry.name.endsWith(".md")) results.push(rel);
  }
  return results.sort();
}

function stripFences(text, { keepMarkdown = false } = {}) {
  let fence = null;
  let keep = false;
  return text.split(/\r?\n/).map((line) => {
    const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (match) {
      const marker = match[1];
      const info = match[2];
      if (fence === null) {
        if (marker[0] !== "`" || !info.includes("`")) {
          fence = marker;
          keep = keepMarkdown && /^markdown\b/i.test(info.trim());
          return "";
        }
      } else {
        if (marker[0] === fence[0] && marker.length >= fence.length && info.trim() === "") {
          fence = null;
          keep = false;
        }
        return "";
      }
    }
    return fence === null || keep ? line : "";
  });
}

function maskInlineCode(line) {
  return line.replace(/(`+)(.+?)\1(?!`)/g, (span) => "c".repeat(span.length));
}

function stripQuotes(value) {
  const trimmed = String(value ?? "").trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return null;
  const fields = {};
  let folded = null;
  for (const line of match[1].split(/\r?\n/)) {
    if (folded && /^\s+\S/.test(line)) {
      fields[folded] += (fields[folded] ? " " : "") + line.trim();
      continue;
    }
    folded = null;
    const field = line.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/);
    if (field) {
      fields[field[1]] = /^[>|]-?$/.test(field[2]) ? "" : field[2].trim();
      if (/^[>|]-?$/.test(field[2])) folded = field[1];
    }
  }
  return fields;
}

function listSkillNames(root) {
  const skillsDir = path.join(root, "skills");
  if (!fs.existsSync(skillsDir) || !fs.statSync(skillsDir).isDirectory()) return [];
  return fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
}

function validateSkills(root, failures) {
  const skills = listSkillNames(root);
  if (skills.length === 0) {
    failures.push("skills/: no skill directories found");
    return skills;
  }
  for (const skill of skills) {
    const rel = `skills/${skill}/SKILL.md`;
    const full = path.join(root, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      failures.push(`Missing ${rel}`);
      continue;
    }
    const frontmatter = parseFrontmatter(fs.readFileSync(full, "utf8"));
    if (!frontmatter) {
      failures.push(`${rel}: missing YAML frontmatter`);
      continue;
    }
    if (stripQuotes(frontmatter.name) !== skill) {
      failures.push(`${rel}: frontmatter name must be ${skill}`);
    }
    if (stripQuotes(frontmatter.description).length === 0) {
      failures.push(`${rel}: frontmatter missing description`);
    }
  }
  return skills;
}

function validateProjectConfig(root, failures) {
  const rel = ".agents/mono.config.json";
  const full = path.join(root, rel);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    failures.push(`Missing project config: ${rel}`);
    return;
  }
  let config;
  try {
    config = JSON.parse(fs.readFileSync(full, "utf8"));
  } catch (error) {
    failures.push(`${rel}: invalid JSON (${error.message})`);
    return;
  }
  const configFailures = [];
  validateConfig(config, configFailures);
  for (const message of configFailures) failures.push(`${rel}: ${message}`);
}

function isInsideRoot(realRoot, targetPath) {
  const resolved = path.resolve(targetPath);
  if (resolved !== realRoot && !resolved.startsWith(realRoot + path.sep)) return false;
  if (!fs.existsSync(resolved)) return false;
  const realTarget = fs.realpathSync(resolved);
  return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
}

function resolveLinkTarget(root, fromFile, rawTarget) {
  const withoutHash = rawTarget.split("#")[0];
  if (!withoutHash) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(withoutHash);
  } catch {
    return { error: `malformed % escape in link ${rawTarget}` };
  }
  if (decoded.startsWith("<корень>/") || decoded.startsWith("<pack-root>/")) {
    return { path: resolveSkillPath(root, fromFile, decoded) };
  }
  if (/^skills\/[^/]+\//.test(fromFile) && /^(?:references|templates)\//.test(decoded)) {
    return { path: resolveSkillPath(root, fromFile, decoded) };
  }
  return { path: path.resolve(path.dirname(path.join(root, fromFile)), decoded) };
}

function validateLinks(root, failures) {
  const realRoot = fs.realpathSync(root);
  const files = [
    ...ROOT_MARKDOWN_FILES.filter((file) => fs.existsSync(path.join(root, file))),
    ...MARKDOWN_DIRS.flatMap((dir) => walkMarkdown(root, dir)),
  ];

  for (const relFile of files) {
    const text = fs.readFileSync(path.join(root, relFile), "utf8");
    const lines = stripFences(text, { keepMarkdown: relFile.startsWith("templates/") });

    for (let index = 0; index < lines.length; index += 1) {
      const rawLine = lines[index];
      const maskedLine = maskInlineCode(rawLine);

      const brokenLinksOnLine = new Set();
      for (const match of maskedLine.matchAll(MARKDOWN_LINK)) {
        if (match[1]) continue;
        const target = match[3];
        if (!target || target.startsWith("#") || EXTERNAL_URL.test(target)) continue;
        if (target.startsWith("/")) {
          failures.push(`${relFile}:${index + 1}: link ${target} must be relative`);
          continue;
        }
        const stripped = target.replace(/^<(?:корень|pack-root)>\//, "");
        if (/[<>*]/.test(stripped) || stripped.includes("…") || stripped.includes("...")) continue;

        const resolved = resolveLinkTarget(realRoot, relFile, target);
        if (!resolved) continue;
        if (resolved.error) {
          failures.push(`${relFile}:${index + 1}: ${resolved.error}`);
          continue;
        }
        if (!isInsideRoot(realRoot, resolved.path)) {
          brokenLinksOnLine.add(target.split("#")[0]);
          failures.push(`${relFile}:${index + 1}: broken link ${target}`);
        }
      }

      for (const match of rawLine.matchAll(PACK_PREFIX_PATH)) {
        const named = match[1];
        if (brokenLinksOnLine.has(named)) continue;
        const resolved = resolveSkillPath(realRoot, relFile, named);
        if (!isInsideRoot(realRoot, resolved) || !fs.statSync(resolved).isFile()) {
          brokenLinksOnLine.add(named);
          failures.push(`${relFile}:${index + 1}: broken pack path ${named}`);
        }
      }

      for (const match of rawLine.matchAll(BACKTICK_PACK_PATH)) {
        const named = match[1];
        if (brokenLinksOnLine.has(named) || /[<>*]/.test(named)) continue;
        const candidates = named.startsWith(".")
          ? [path.resolve(path.dirname(path.join(realRoot, relFile)), named)]
          : [resolveSkillPath(realRoot, relFile, named), path.resolve(realRoot, named)];
        const ok = candidates.some((candidate) => isInsideRoot(realRoot, candidate) && fs.statSync(candidate).isFile());
        if (!ok) {
          brokenLinksOnLine.add(named);
          failures.push(`${relFile}:${index + 1}: broken pack path ${named}`);
        }
      }
    }

    if (relFile.startsWith("skills/")) {
      for (const ref of readingPaths(text, { file: relFile })) {
        const resolved = resolveReadingPath(realRoot, relFile, ref);
        if (resolved.error) {
          failures.push(resolved.error);
        } else if (resolved.path && !fs.statSync(path.join(realRoot, resolved.path)).isFile()) {
          failures.push(`${relFile}: broken reading path ${ref}`);
        }
      }
    }
  }
}

export function validateWorkflow(targetRoot = DEFAULT_ROOT) {
  const root = path.resolve(targetRoot);
  const failures = [];
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return { skills: [], failures: [`Repository root does not exist: ${toPosix(root)}`] };
  }
  try {
    failures.push(...checkPlugin(root));
  } catch (error) {
    failures.push(`plugin check failed: ${error.message}`);
  }
  const skills = validateSkills(root, failures);
  validateProjectConfig(root, failures);
  validateLinks(root, failures);
  return { skills, failures };
}

function parseArgs(argv) {
  const options = { root: DEFAULT_ROOT, fast: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--fast") {
      options.fast = true;
    } else if (arg === "--full" || arg === "--serial") {
      // Accepted for CLI compatibility; structural validation is already fast.
    } else if (arg === "--root") {
      if (!argv[i + 1]) throw new Error("--root needs a directory");
      options.root = path.resolve(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    console.error("Usage: node scripts/validate-workflow.mjs [--root <dir>] [--fast | --full]");
    return 2;
  }
  if (options.help) {
    console.log("Usage: node scripts/validate-workflow.mjs [--root <dir>] [--fast | --full]");
    return 0;
  }
  const started = Date.now();
  const { skills, failures } = validateWorkflow(options.root);
  if (failures.length > 0) {
    console.error("Mono workflow validation failed:");
    for (const failure of failures) console.error(`- ${failure}`);
    return 1;
  }
  const sec = ((Date.now() - started) / 1000).toFixed(2);
  if (options.fast) {
    console.log(`Mono workflow fast validation passed (${skills.length} skills checked in ${sec}s).`);
  } else {
    console.log(`Mono workflow validation passed (${skills.length} skills checked in ${sec}s).`);
  }
  return 0;
}

if (isMain(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}

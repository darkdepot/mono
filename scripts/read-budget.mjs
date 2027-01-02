#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packLayout, runtimePackRoot } from './runtime.mjs';
import { resolveSkillPath } from './validate-plugin.mjs';

export const DELIVERY_SKILLS = ["delivery", "implementation", "ship"];
// Runtime state files (under ~/.mono/orchestrator/<product>/) are not pack inputs.
const STATE_FILES = new Set(["ledger.md"]);

function withoutFences(text) {
  let fence = null;
  return text.split(/\r?\n/).map((line) => {
    const delimiter = /^\s*(`{3,}|~{3,})/.exec(line);
    if (delimiter) {
      if (!fence) fence = delimiter[1][0];
      else if (fence === delimiter[1][0]) fence = null;
      return "";
    }
    return fence ? "" : line;
  }).join("\n");
}

function namedPaths(text, list = false) {
  // Reading prose may name a path in backticks, a link, or plain text.
  return [...text.matchAll(/(?<![A-Za-z0-9_<:/.-])((?:<(?:корень|pack-root)>\/)?(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.md)(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g)]
    .filter((match) => list || match[1].includes("/") || match[1] === "AGENTS.md" || /(?:read|load|consult|follow|use|apply)\s+[`(]?$/i.test(text.slice(0, match.index)))
    .map((match) => match[1]);
}

// Reading tiers are a union. Inline reading instructions are also edges;
// conditions are never evaluated. Non-reading mentions and code examples
// (output paths, sample artifacts) are not reading instructions.
export function readingPaths(text, { includeConditional = true, file = "", warnings = null } = {}) {
  const source = withoutFences(text);
  const result = new Set();
  let tier = null, started = false;
  const paragraphs = [];
  const labels = /^(?:#{1,6}\s+)?(Read (?:first|now|when)\b|Прочитай сразу|Прочитай, когда)/;
  for (const line of source.split("\n")) {
    const label = labels.exec(line);
    if (label) {
      tier = /^(?:Read when|Прочитай, когда)$/.test(label[1]) ? 'conditional' : 'mandatory';
      started = false;
      if (includeConditional || tier === 'mandatory') for (const file of namedPaths(line, true)) result.add(file);
      continue;
    }
    if (!line.trim()) { paragraphs.push(line); continue; }
    if (tier && (/^\s*(?:[-*+] |\d+[.)] )/.test(line) || (started && /^\s+/.test(line)))) {
      started = true;
      if (includeConditional || tier === 'mandatory') for (const file of namedPaths(line, true)) result.add(file);
      continue;
    }
    tier = null; started = false;
    paragraphs.push(line);
  }
  for (const paragraph of paragraphs.join("\n").split(/(?<=[.!?])\s+|\n\s*\n|\n(?=\s*(?:[-*+] |\d+[.)] |\|))/)) {
    if (/\b(?:read|re-read|load|consult|follow|use|apply|render|recover|resolve)\b/i.test(paragraph.replace(/`[^`]*`/g, ""))) {
      for (const file of namedPaths(paragraph)) result.add(file);
    }
    // Role links always resolve a policy input, including inside tables.
    for (const match of paragraph.matchAll(/\[role:[^\]]+\]\(([^)]+\.md)(?:#[^)]+)?\)/g)) result.add(match[1]);
  }
  return [...result];
}

export function resolveReadingPath(root, from, reference, { fileFor = (name) => path.join(root, name) } = {}) {
  if (STATE_FILES.has(reference)) return { skipped: true };
  if (/^mono-[^/]+\/SKILL\.md$/.test(reference)) reference = `skills/${reference}`;
  if (/^<(?:корень|pack-root)>\//.test(reference) || (/^skills\/[^/]+\//.test(from) && /^(?:references|templates)\//.test(reference)))
    reference = path.relative(root, resolveSkillPath(root, from, reference)).split(path.sep).join('/');
  if (/^(?:https?:|\/)/.test(reference) || /[<>*]/.test(reference)) return { skipped: true };
  const candidate = /^(?:AGENTS\.md|skills\/|references\/|templates\/|docs\/|plans\/|examples\/|evals\/)/.test(reference)
    ? path.posix.normalize(reference)
    : path.posix.normalize(path.posix.join(path.posix.dirname(from), reference));
  if (candidate.startsWith("../")) {
    return { error: `${from}: reading input escapes corpus: ${reference}` };
  }
  const absolute = fileFor(candidate);
  if (!fs.existsSync(absolute)) {
    return { error: `${from}: missing reading input ${reference} (${candidate})` };
  }
  const actual = fs.realpathSync(absolute);
  if (actual !== root && !actual.startsWith(root + path.sep)) {
    return { error: `${from}: reading input escapes root: ${reference}` };
  }
  return { path: path.relative(root, actual).split(path.sep).join("/") };
}

export function measureReadBudget(root, { skills = DELIVERY_SKILLS, includeConditional = true } = {}) {
  root = fs.realpathSync(root);
  const layout = packLayout(root);
  const fileFor = name => layout.file(name);
  const warnings = [];
  const entries = new Map();
  const queue = skills.map((skill) => [`skills/${skill}/SKILL.md`, "stage root"]);
  for (let index = 0; index < queue.length; index++) {
    const [name, from] = queue[index];
    if (entries.has(name)) { entries.get(name).read_by.add(from); continue; }
    const data = fs.readFileSync(fileFor(name));
    entries.set(name, { path: name, bytes: data.length, read_by: new Set([from]) });
    for (const ref of readingPaths(data.toString("utf8"), { includeConditional, file: name, warnings })) {
      const resolved = resolveReadingPath(root, name, ref, { fileFor });
      if (resolved.error) warnings.push(resolved.error);
      else if (resolved.path) queue.push([resolved.path, name]);
    }
  }
  const files = [...entries.values()].sort((a, b) => a.path.localeCompare(b.path))
    .map((entry) => ({ ...entry, approximate_tokens: entry.bytes / 4, read_by: [...entry.read_by].sort() }));
  const bytes = files.reduce((total, entry) => total + entry.bytes, 0);
  return { files, bytes, approximate_tokens: bytes / 4, warnings };
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(self)) {
  try {
    let root = runtimePackRoot();
    let json = false;
    let skills = DELIVERY_SKILLS, includeConditional = true;
    for (let i = 2; i < process.argv.length; i++) {
      const arg = process.argv[i];
      if (arg === "--root" && process.argv[i + 1]) root = path.resolve(process.argv[++i]);
      else if (arg === "--json") json = true;
      else if (arg === "--advisory") { /* kept for CLI compatibility; read-budget always warns without failing */ }
      else if (arg === "--skill" && /^[a-z][a-z-]*$/.test(process.argv[i + 1] ?? "")) skills = [process.argv[++i]];
      else if (arg === "--mandatory") includeConditional = false;
      else if (arg === "--help" || arg === "-h") {
        console.log("Usage: node scripts/read-budget.mjs [--root <pack-root>] [--skill <name>] [--mandatory] [--json] [--advisory]");
        process.exit(0);
      } else throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
    const result = measureReadBudget(root, { skills, includeConditional });
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const entry of result.files) console.log(`${entry.bytes}\t${entry.approximate_tokens}\t${entry.path}`);
      for (const warning of result.warnings) console.warn(`warning: ${warning}`);
      console.log(`Read budget: ${result.bytes} bytes / ~${result.approximate_tokens} tokens; ${result.files.length} files`);
    }
    const deploy = skills === DELIVERY_SKILLS ? measureReadBudget(root, { skills: ['deploy'] }) : null;
    if (deploy && !json) {
      for (const warning of deploy.warnings) console.warn(`warning: ${warning}`);
      console.log(`Deploy: ${deploy.bytes} bytes / ~${deploy.approximate_tokens} tokens; ${deploy.files.length} files`);
    }
    process.exitCode = 0;
  } catch (error) {
    console.error(`Read budget: ${error.message}`);
    process.exitCode = 1;
  }
}

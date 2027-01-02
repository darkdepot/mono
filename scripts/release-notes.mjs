#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { MissingGitError, requireWorkingGit } from "./os-tools.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const maskPattern = /`[^`]+`|\[[^\[\]]*\]\([^()\s]+\)|<https?:\/\/[^>\s]+>|https?:\/\/[^\s<>()]+|«[^»]*»|\([^()]*\)/gi;
const sentenceEnd = /(?<!\.)[.!?](?!\.)[ \t]+(?=[\p{Lu}\d`«\[])/u;
const issueKey = "`?[A-Z][A-Z0-9]*-[1-9]\\d*`?";
const leadingIssueKey = new RegExp(`^(?:\\*\\*)?(?:[A-Z]\\d+[ \\t]+\\()?${issueKey}\\)?(?:\\*\\*)?[ \\t]*[:—–-](?:\\*\\*)?[ \\t]+`);
const trailingIssueKeys = new RegExp(`[ \\t]*(?:\\(closes[ \\t]+${issueKey}\\)[ \\t]+)?\\((?:closes[ \\t]+)?${issueKey}(?:[ \\t]*,[ \\t]*(?:closes[ \\t]+)?${issueKey})*\\)(?:[ \\t]*([.!?]))?[ \\t]*$`);

function isFragmentLine(line) {
  const trimmed = line.trim();
  return /^<!--\s*fragment:/i.test(trimmed) && trimmed.endsWith("-->") && trimmed.indexOf("-->") === trimmed.length - 3;
}

function firstSentence(text) {
  const masked = text.replace(maskPattern, match => {
    const body = /^https?:/i.test(match) ? match.replace(/[.,!?;:]+$/, "") : match;
    return body[0] + "_".repeat(body.length - 1) + match.slice(body.length);
  });
  const match = sentenceEnd.exec(masked);
  return (match ? text.slice(0, match.index + 1) : text).trim();
}

function stripIssueKeys(text) {
  const out = text.trim()
    .replace(leadingIssueKey, "")
    .replace(trailingIssueKeys, (_, punct = "") => punct);
  return out.trim() || text.trim();
}

function collectBullets(rows) {
  const bullets = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].inCode || rows[i].isDef) continue;
    const match = /^[-*][ \t]+(.+)$/.exec(rows[i].line);
    if (!match) continue;
    const parts = [match[1].trim()];
    for (; i + 1 < rows.length; i++) {
      const next = rows[i + 1], trimmed = next.line.trim();
      if (next.inCode || next.isDef || !trimmed || /^(?:#{1,6}(?:\s|$)|[-*+][ \t]|\d+[.)][ \t]|>|\|)/.test(trimmed)) break;
      parts.push(trimmed);
    }
    bullets.push(parts.join(" "));
  }
  return bullets;
}

function markdownRows(lines) {
  let fence = null;
  const code = lines.map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence.char && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      return true;
    }
    if (marker && !(marker[1][0] === "`" && marker[2].includes("`"))) {
      fence = { char: marker[1][0], length: marker[1].length };
      return true;
    }
    return false;
  });
  const definitions = new Set(), versionDefinitions = new Set();
  const destination = /^(?:<[^<>]*>|[^\s]+)(?:[ \t]+(.+?))?[ \t]*$/;
  const title = /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^)\\])*\))[ \t]*$/;
  const finishTitle = (value, row) => {
    if (!/^["'(]/.test(value)) return null;
    while (!title.test(value)) {
      row++;
      if (row >= lines.length || code[row] || !lines[row].trim()) return null;
      value += "\n" + lines[row].trim();
    }
    return row;
  };
  for (let i = 0; i < lines.length; i++) {
    if (code[i]) continue;
    const definition = /^ {0,3}\[([^\]]+)\]:[ \t]*(.*)$/.exec(lines[i]);
    if (!definition) continue;
    const isVersion = versionPattern.test(definition[1].trim());
    if (isVersion) { definitions.add(i); versionDefinitions.add(i); }
    let end = i, value = definition[2].trim();
    if (!value && i + 1 < lines.length && !code[i + 1]) {
      value = lines[i + 1].trim();
      if (destination.test(value)) end++;
    }
    const parsed = destination.exec(value);
    if (!parsed) continue;
    if (parsed[1]) {
      const closing = finishTitle(parsed[1], end);
      if (closing === null) continue;
      end = closing;
    } else if (end + 1 < lines.length && !code[end + 1]) {
      const closing = finishTitle(lines[end + 1].trim(), end + 1);
      if (closing !== null) end = closing;
    }
    for (let row = i; row <= end; row++) {
      definitions.add(row);
      if (isVersion) versionDefinitions.add(row);
    }
    i = end;
  }
  return { code, definitions, versionDefinitions };
}

export function extractReleaseNotes(changelog, version) {
  if (!versionPattern.test(version)) throw new Error(`invalid release version: ${version}`);
  const lines = changelog.split(/\r?\n/);
  const { code, definitions, versionDefinitions } = markdownRows(lines);
  const start = lines.findIndex((line, index) => !code[index] && !definitions.has(index) && (line === `## [${version}]` || line.startsWith(`## [${version}] - `)));
  if (start < 0) throw new Error(`missing changelog section: ${version}`);
  const next = lines.findIndex((line, index) => {
    const heading = /^## \[([^\]]+)\]/.exec(line);
    return index > start && !code[index] && !definitions.has(index) && heading && versionPattern.test(heading[1]);
  });
  const end = next < 0 ? lines.length : next;
  const isFragment = (line, index) => !code[index] && isFragmentLine(line);
  if (!lines.some((line, index) => index > start && index < end && !definitions.has(index) && !isFragment(line, index) && line.trim())) {
    throw new Error(`empty changelog section: ${version}`);
  }
  const cleanRows = (from, to) => {
    const rows = [];
    for (let row = from; row < to; row++) {
      if (versionDefinitions.has(row) || isFragment(lines[row], row)) continue;
      const isBlank = !code[row] && !lines[row].trim();
      if (isBlank && rows.length && !rows.at(-1).inCode && !rows.at(-1).line.trim()) continue;
      rows.push({ line: lines[row], inCode: code[row], isDef: definitions.has(row) });
    }
    while (rows.length && !rows[0].inCode && !rows[0].line.trim()) rows.shift();
    while (rows.length && !rows.at(-1).inCode && !rows.at(-1).line.trim()) rows.pop();
    return rows;
  };
  let firstFragment = -1;
  for (let row = start + 1; row < end; row++) {
    if (isFragment(lines[row], row)) { firstFragment = row; break; }
  }
  if (firstFragment >= 0) {
    const manual = cleanRows(start + 1, firstFragment);
    const details = cleanRows(firstFragment + 1, end);
    if (collectBullets(manual).length && details.some(row => !row.isDef)) {
      return `## Коротко\n\n${manual.map(row => row.line).join("\n")}\n\n## Полный список\n\n${details.map(row => row.line).join("\n")}\n`;
    }
  }
  const kept = cleanRows(start + 1, end);
  const fullBody = kept.map(row => row.line).join("\n");
  const bullets = collectBullets(kept);
  if (!bullets.length) return fullBody + "\n";
  const summary = bullets.map(item => `- ${stripIssueKeys(firstSentence(item))}`).join("\n");
  return `## Коротко\n\n${summary}\n\n## Полный список\n\n${fullBody}\n`;
}

export function releaseNotes(repo, tag) {
  const gitBin = requireWorkingGit(process.env, { cwd: repo });
  const git = (...args) => execFileSync(gitBin, args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const ref = `refs/tags/${tag}`;
  let commit;
  try {
    git("check-ref-format", ref);
    commit = git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim();
  } catch (error) {
    if (error instanceof MissingGitError) throw error;
    throw new Error(`not an existing version tag: ${tag}`);
  }
  const read = file => {
    try { return git("show", `${commit}:${file}`); }
    catch { throw new Error(`missing release file: ${file}`); }
  };
  const version = read("VERSION").trim();
  if (!versionPattern.test(version)) throw new Error(`invalid release version: ${version}`);
  if (tag !== `v${version}`) throw new Error(`tag/version mismatch: ${tag} vs ${version}`);
  for (const file of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
    const manifestVersion = JSON.parse(read(file))?.version;
    if (typeof manifestVersion !== "string" || !versionPattern.test(manifestVersion)) throw new Error(`${file} invalid plugin version`);
  }
  return extractReleaseNotes(read("CHANGELOG.md"), version);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = { repo: process.cwd() };
    for (let i = 2; i < process.argv.length; i++) {
      const flag = process.argv[i];
      if (!["--repo", "--tag"].includes(flag) || !process.argv[i + 1]) throw new Error("Usage: release-notes.mjs [--repo DIR] --tag TAG");
      args[flag.slice(2)] = process.argv[++i];
    }
    if (!args.tag) throw new Error("Usage: release-notes.mjs [--repo DIR] --tag TAG");
    process.stdout.write(releaseNotes(args.repo, args.tag));
  } catch (error) {
    console.error(`release-notes: ${error.message}`);
    process.exitCode = 1;
  }
}

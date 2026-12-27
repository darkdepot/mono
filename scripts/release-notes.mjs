#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const nonIssuePrefix = new Set(["UTF", "SHA", "MD", "ISO", "RFC", "HTTP", "HTTPS", "TLS", "SSL", "AES", "RSA", "ARM", "AMD", "IEEE", "ES", "ECMA", "PR"]);
const abbreviationBeforeDot = /(?:^|[\s(«"])(?:т\.е|см|напр|гл|стр|рис|табл|e\.g|i\.e|vs|cf|fig|no|mr|mrs|ms|dr|st)$/i;
const sentenceStarter = /^(?:[\p{Lu}\d`«"“(\[]|\*\*?[\p{Lu}\d`«"“(])/u;

function isFragmentLine(line) {
  const trimmed = line.trim();
  return /^<!--\s*fragment:/i.test(trimmed) && trimmed.endsWith("-->") && trimmed.indexOf("-->") === trimmed.length - 3;
}

function skipInlineCode(text, start) {
  let end = start;
  while (text[end] === "`") end++;
  const ticks = end - start;
  for (let i = end; i < text.length; i++) {
    if (text[i] !== "`") continue;
    let close = i;
    while (text[close] === "`") close++;
    if (close - i === ticks) return close;
    i = close - 1;
  }
  return -1;
}

function skipMarkdownLink(text, start) {
  let i = start + 1, brackets = 1;
  while (i < text.length && brackets > 0) {
    if (text[i] === "\\") { i += 2; continue; }
    if (text[i] === "`") { const next = skipInlineCode(text, i); if (next > 0) { i = next; continue; } }
    if (text[i] === "[") brackets++;
    else if (text[i] === "]") brackets--;
    i++;
  }
  if (brackets !== 0 || i >= text.length) return -1;
  if (text[i] === "(") {
    let parens = 1;
    for (i++; i < text.length && parens > 0; i++) {
      if (text[i] === "\\") { i++; continue; }
      if (text[i] === "(") parens++;
      else if (text[i] === ")") parens--;
    }
    return parens === 0 ? i : -1;
  }
  if (text[i] === "[") { const close = text.indexOf("]", i + 1); return close > 0 ? close + 1 : -1; }
  return -1;
}

function skipUrl(text, start) {
  if (text[start] === "<") {
    const close = text.indexOf(">", start + 1);
    return close > start + 1 && /^<https?:\/\/[^\s<>]+>$/i.test(text.slice(start, close + 1)) ? close + 1 : -1;
  }
  const head = text.slice(start, start + 8).toLowerCase();
  if (!head.startsWith("https://") && !head.startsWith("http://")) return -1;
  let end = start;
  while (end < text.length && !/[\s<>()]/.test(text[end])) end++;
  while (end > start && /[.,!?;:]/.test(text[end - 1])) end--;
  return end > start ? end : -1;
}

function firstSentence(text) {
  let paren = 0, guil = 0, curly = 0, dquote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "`") { const next = skipInlineCode(text, i); if (next > 0) { i = next - 1; continue; } }
    if (ch === "[") { const next = skipMarkdownLink(text, i); if (next > 0) { i = next - 1; continue; } }
    if ((ch === "<" || ch === "h" || ch === "H") && (i === 0 || /[\s(«":]/.test(text[i - 1]))) {
      const next = skipUrl(text, i); if (next > 0) { i = next - 1; continue; }
    }
    if (ch === "(") paren++;
    else if (ch === ")" && paren > 0) paren--;
    else if (ch === "«") guil++;
    else if (ch === "»" && guil > 0) guil--;
    else if (ch === "“") curly++;
    else if (ch === "”" && curly > 0) curly--;
    else if (ch === "\"" && text[i - 1] !== "\\") dquote = !dquote;
    else if ((ch === "." || ch === "!" || ch === "?") && paren === 0 && guil === 0 && curly === 0 && !dquote) {
      if (ch === "." && (text[i - 1] === "." || text[i + 1] === ".")) continue;
      if (i + 1 === text.length) return text.trim();
      if (!/\s/.test(text[i + 1])) continue;
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (j >= text.length) return text.slice(0, i + 1).trim();
      if (!sentenceStarter.test(text.slice(j))) continue;
      if (ch === "." && abbreviationBeforeDot.test(text.slice(0, i))) continue;
      return text.slice(0, i + 1).trim();
    }
  }
  return text.trim();
}

function isIssueKeyGroup(inner) {
  const parts = inner.split(/\s*[,;/]\s*|\s+(?:and|и)\s+/i).map(part => part.trim()).filter(Boolean);
  return parts.length > 0 && parts.every(part => {
    const cleaned = part.replace(/^(?:closes|fixes|refs?)\s+/i, "").trim();
    const link = /^\[([^\]]+)\]\([^()\s]+\)$/.exec(cleaned);
    const match = /^([A-Z][A-Z0-9]*)-([1-9]\d*)$/.exec((link ? link[1] : cleaned).replace(/^`(.+)`$/, "$1"));
    return Boolean(match && !nonIssuePrefix.has(match[1]));
  });
}

function stripIssueKeys(text) {
  let out = text.trim();
  const lead = /^(`?[A-Z][A-Z0-9]*-[1-9]\d*`?(?:\s*[,/]\s*`?[A-Z][A-Z0-9]*-[1-9]\d*`?)*)\s*[:—–-]\s+/.exec(out);
  if (lead && isIssueKeyGroup(lead[1])) out = out.slice(lead[0].length);
  for (let tail; (tail = /\s*\(([^()]+)\)([ \t]*[.!?]?)[ \t]*$/.exec(out)) && isIssueKeyGroup(tail[1]); ) {
    out = out.slice(0, tail.index).trimEnd() + tail[2].trim();
  }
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
  const kept = [];
  for (let row = start + 1; row < end; row++) {
    if (versionDefinitions.has(row) || isFragment(lines[row], row)) continue;
    const isBlank = !code[row] && !lines[row].trim();
    if (isBlank && kept.length && !kept.at(-1).inCode && !kept.at(-1).line.trim()) continue;
    kept.push({ line: lines[row], inCode: code[row], isDef: definitions.has(row) });
  }
  while (kept.length && !kept[0].inCode && !kept[0].line.trim()) kept.shift();
  while (kept.length && !kept.at(-1).inCode && !kept.at(-1).line.trim()) kept.pop();
  const fullBody = kept.map(row => row.line).join("\n");
  const bullets = collectBullets(kept);
  if (!bullets.length) return fullBody + "\n";
  const summary = bullets.map(item => `- ${stripIssueKeys(firstSentence(item))}`).join("\n");
  return `## Коротко\n\n${summary}\n\n## Полный список\n\n${fullBody}\n`;
}

export function releaseNotes(repo, tag) {
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const ref = `refs/tags/${tag}`;
  let commit;
  try {
    git("check-ref-format", ref);
    commit = git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim();
  } catch {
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

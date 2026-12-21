#!/usr/bin/env node

// Keeps the wiki in docs/ honest against the repository it describes.
//
// Hard failures (deterministic, fixed by an edit or by --write / --stamp):
//   - a page without the required frontmatter, or naming a source that is gone;
//   - a repo count in the text that no longer matches the repository, or a
//     count mark that is not written on one line around a number;
//   - a skill, reference or template missing from, or extra in, its reference page;
//   - a link that points nowhere, out of the repository or by an absolute path;
//   - markup outside the set the wiki site can show (samples of both kinds
//     live in scripts/fixtures/wiki-markup/), reported as page:line;
//   - two pages with the same file name, which is the page address on the site;
//   - a page whose sources are not recorded in docs/sources.lock.json.
// Advisory (never fails): a recorded source changed since the page was last
// checked against it. The page may still be right; someone has to read it.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const LOCK_FILE = "docs/sources.lock.json";
export const SECTIONS = ["Начало", "Этапы", "Устройство", "Справка"];
// The lifecycle's stages, each owned by one skill folder.
export const STAGE_SKILLS = ["idea", "research", "discovery", "design", "tech-evaluation", "handoff", "implement", "preflight", "ship", "qa", "deploy"];

const posix = (file) => file.split(path.sep).join("/");

function walk(dir, keep) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    // Dotfiles such as .DS_Store are the machine's, not the repository's.
    if (entry.name.startsWith(".")) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full, keep);
    return keep(entry.name) ? [full] : [];
  }).sort();
}

export function parsePage(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { meta: null, body: text };
  const meta = {};
  let list = null;
  for (const raw of match[1].split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim()) continue;
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && list) {
      meta[list].push(item[1].trim());
      continue;
    }
    const pair = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!pair) continue;
    const value = pair[2].trim().replace(/^(["'])(.*)\1$/, "$2");
    if (value === "") {
      meta[pair[1]] = [];
      list = pair[1];
    } else {
      meta[pair[1]] = value;
      list = null;
    }
  }
  return { meta, body: text.slice(match[0].length) };
}

function withoutCode(text) {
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

export function repoFacts(root) {
  const skills = fs.existsSync(path.join(root, "skills"))
    ? fs.readdirSync(path.join(root, "skills"), { withFileTypes: true })
      // Every folder counts, with or without SKILL.md yet: a skill that is
      // being added must already have its row on the reference page.
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => `skills/${entry.name}/SKILL.md`).sort()
    : [];
  const references = walk(path.join(root, "references"), (name) => name.endsWith(".md")).map((file) => posix(path.relative(root, file)));
  const templates = walk(path.join(root, "templates"), () => true).map((file) => posix(path.relative(root, file)));
  return {
    skills,
    references,
    templates,
    counts: {
      skills: skills.length,
      references: references.length,
      templates: templates.length,
      "template-docs": templates.filter((file) => file.endsWith(".md")).length,
      stages: STAGE_SKILLS.filter((name) => skills.includes(`skills/${name}/SKILL.md`)).length,
    },
  };
}

// Reference pages: page → the repo files every row set must cover exactly once.
const COVERAGE = {
  "docs/reference/skills.md": { key: "skills", prefix: "skills/" },
  "docs/reference/references.md": { key: "references", prefix: "references/" },
  "docs/reference/templates.md": { key: "templates", prefix: "templates/" },
};

// A count mark opens and closes on one line around a number.
const COUNT_MARK = /<!--\s*count:([a-z-]+)\s*-->(\d+)<!--\s*\/count\s*-->/g;
const COUNT_MARK_PIECE = /<!--\s*\/?\s*count\b/i;

// GitHub's heading anchor: lower case, punctuation dropped, spaces to hyphens.
export function headingSlug(heading) {
  return heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
}

// A source is a file, or `file#anchor` for one section of a long file, so a
// page that leans on one handbook section is not flagged by every other edit.
// Returns the text the page was read against, or null when it is gone.
export function sourceText(root, source) {
  const [file, anchor] = source.split("#");
  const full = path.join(root, file);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
  const text = fs.readFileSync(full, "utf8");
  if (!anchor) return text;
  const lines = withoutCode(text).split("\n");
  const original = text.split(/\r?\n/);
  const start = lines.findIndex((line) => {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    return heading && headingSlug(heading[2]) === anchor;
  });
  if (start === -1) return null;
  const level = /^(#+)/.exec(lines[start])[1].length;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const heading = /^(#{1,6})\s/.exec(lines[index]);
    if (heading && heading[1].length <= level) {
      end = index;
      break;
    }
  }
  return original.slice(start, end).join("\n");
}

function sha256(root, source) {
  return crypto.createHash("sha256").update(sourceText(root, source)).digest("hex");
}

function readLock(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, LOCK_FILE), "utf8"));
  } catch {
    return { pages: {} };
  }
}

function pageFiles(root) {
  return walk(path.join(root, "docs"), (name) => name.endsWith(".md")).map((file) => posix(path.relative(root, file)));
}

// The one link form the site carries: text without brackets and an address
// without spaces, a title, angle brackets or parentheses, all on one line.
const LINK = /(!?)\[([^\[\]]*)\]\(([^()\s<>]+)\)/g;
const TABLE_DELIMITER_CELL = /^\s*:?-+:?\s*$/;
const LIST_MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/;

const maskInlineCode = (line) => line.replace(/(`+)(.+?)\1(?!`)/g, (span) => "c".repeat(span.length));

// Body lines with code blanked in place, so line numbers and columns survive:
// a fenced block becomes empty lines and inline code a run of filler letters
// of the same length. Also returns which lines were fenced and the body line
// of a fence that is never closed.
function maskCode(body) {
  let fence = null;
  const fenced = [];
  const lines = body.split(/\r?\n/).map((line, index) => {
    const delimiter = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    fenced[index] = Boolean(fence || delimiter);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence.char && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = null;
      return "";
    }
    if (delimiter) {
      fence = { char: delimiter[1][0], length: delimiter[1].length, index };
      return "";
    }
    return maskInlineCode(line);
  });
  return { lines, fenced, unclosed: fence ? fence.index : null };
}

// The whole page, frontmatter included, as masked lines. `firstLine` is the
// file line of the first body line.
function maskPage(text) {
  const { body } = parsePage(text);
  const head = text.slice(0, text.length - body.length);
  const headLines = head.split(/\r?\n/).slice(0, -1).map(maskInlineCode);
  return { body, firstLine: headLines.length + 1, lines: [...headLines, ...maskCode(body).lines] };
}

// Count marks on masked lines: the well-formed ones with the place of their
// number, and the lines that hold a piece of a mark that is not well formed.
function countMarks(maskedLines) {
  const marks = [];
  const malformed = [];
  maskedLines.forEach((line, index) => {
    for (const match of line.matchAll(COUNT_MARK)) {
      const start = match.index + match[0].indexOf("-->") + 3;
      marks.push({ index, key: match[1], value: match[2], start, end: start + match[2].length });
    }
    if (COUNT_MARK_PIECE.test(line.replace(COUNT_MARK, ""))) malformed.push(index);
  });
  return { marks, malformed };
}

const MALFORMED_COUNT = "count mark must sit on one line around a number: <!-- count:name -->N<!-- /count -->";

function links(maskedLines) {
  return maskedLines.flatMap((line, index) => [...line.matchAll(LINK)]
    .filter((match) => !match[1])
    .map((match) => ({ index, target: match[3] })));
}

// Where a relative link lands, as a repo path; null when it leaves the repository.
function landing(page, target) {
  const file = path.posix.normalize(path.posix.join(path.posix.dirname(page), target.split("#")[0]));
  return file === ".." || file.startsWith("../") ? null : file;
}

const isExternal = (target) => /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target);

function tableCells(line) {
  return line.trim().replace(/\\\|/g, "c").replace(/^\|/, "").replace(/\|$/, "").split("|");
}

// The wiki site shows a fixed set of Markdown: level 2 and 3 headings,
// paragraphs, flat lists, tables, fenced code, bold, inline code, links and
// count marks. Anything else in a page body is an error here, before the sync
// program meets it; what cannot be read strictly is rejected, not interpreted.
// `page` is the repo path (links are judged from it), `body` the text after
// the frontmatter and `firstLine` its line number in the file. Text inside
// fenced and inline code is not judged.
export function markupErrors(page, body, firstLine = 1) {
  const errors = [];
  const { lines, fenced, unclosed } = maskCode(body);
  const fail = (index, message) => errors.push(`${page}:${firstLine + index}: ${message}`);
  if (unclosed !== null) fail(unclosed, "code block is never closed");

  const isText = (index) => index >= 0 && index < lines.length && !fenced[index] && lines[index].trim() !== "";
  const badCount = new Set(countMarks(lines).malformed);
  for (const index of badCount) fail(index, MALFORMED_COUNT);

  lines.forEach((line, index) => {
    if (!isText(index)) return;
    const item = LIST_MARKER.exec(line);
    const rest = item ? line.slice(item[0].length) : null;

    if (/^\s{0,3}(?:=+|-+)\s*$/.test(line) && isText(index - 1) && !lines[index - 1].trim().startsWith("|")) return fail(index, "setext heading (text underlined with = or -); write ## or ### before the text");
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) return fail(index, "horizontal rule is not in the wiki markup set");

    const heading = /^\s{0,3}(#{1,6})(?:\s|$)/.exec(line);
    if (heading && heading[1].length !== 2 && heading[1].length !== 3) fail(index, `heading of level ${heading[1].length}; the site shows levels 2 and 3 only`);
    if (/^\s{0,3}>/.test(line)) fail(index, "block quote is not in the wiki markup set");

    if (item && (/^(?:\t| {2,})/.test(line) || LIST_MARKER.test(rest))) fail(index, "nested list; lists must be flat");
    else if (/^(?:\t| {4,})/.test(line) && !isText(index - 1)) fail(index, "indented code block; fence code with ``` and a language");
    if (item && /^\[[ xX]\]\s/.test(rest)) fail(index, "task list item is not in the wiki markup set");
    if (item && /^(?:#{1,6}(?:\s|$)|>|`{3,}|~{3,})/.test(rest)) fail(index, "heading, quote or code block inside a list item; a list item holds text only");

    if (!line.trim().startsWith("|") && /^\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/.test(line)) fail(index, "table rows must start with |");
    if (/~~/.test(line)) fail(index, "strikethrough is not in the wiki markup set");

    if (/\[\^[^\]]*\]/.test(line)) fail(index, "footnote is not in the wiki markup set");
    else if (/^\s{0,3}\[[^\]]+\]:(?:\s|$)/.test(line)) fail(index, "link definition; reference-style links are not in the wiki markup set");
    else if (/\]\[[^\]]*\]/.test(line)) fail(index, "reference-style link or image; write the address in the link itself");

    if (/!\[[^\]]*\]\(/.test(line)) fail(index, "image is not in the wiki markup set");
    else if (line.replace(LINK, "").includes("](")) fail(index, "link does not parse; keep [text](address) on one line, without brackets in the text and without spaces, a title, <> or parentheses in the address");
  });

  for (const { index, target } of links(lines)) {
    if (target.startsWith("#")) fail(index, `link ${target} points to a section of this page; the site has no section addresses`);
    else if (isExternal(target)) {
      if (!target.startsWith("https://")) fail(index, `link ${target} must be relative or start with https://`);
    } else if (target.startsWith("/")) fail(index, `link ${target} must be relative to the page`);
    else {
      const file = landing(page, target);
      if (file === null) fail(index, `link ${target} points outside the repository`);
      else if (target.includes("#") && file.startsWith("docs/") && file.endsWith(".md")) fail(index, `link ${target} points to a section of a wiki page; link to the page itself`);
    }
  }

  // Emphasis and HTML tags may run over the lines of one block: a paragraph,
  // a heading, a list item or a table row with the lines that continue it.
  for (let index = 0; index < lines.length; index += 1) {
    if (!isText(index)) continue;
    const start = index;
    while (isText(index + 1) && !LIST_MARKER.test(lines[index + 1]) && !/^\s*(?:\||#{1,6}(?:\s|$))/.test(lines[index + 1])) index += 1;
    const block = lines.slice(start, index + 1).map((line, offset) => (badCount.has(start + offset) ? "" : line.replace(COUNT_MARK, "$2")));
    const lineOf = (text, match) => start + text.slice(0, match.index).split("\n").length - 1;

    const html = block.join("\n");
    const tag = /<!--|<\/?[A-Za-z][^<>]*>/.exec(html);
    if (tag) fail(lineOf(html, tag), "HTML outside code; only the count mark <!-- count:name -->N<!-- /count --> is allowed");

    // Link addresses are not prose: drop them before looking for emphasis.
    block[0] = block[0].replace(LIST_MARKER, "");
    const prose = block.map((line) => line.replace(LINK, "$1[$2]()")).join("\n");
    const withoutBold = prose.replace(/\*\*(?=\S)([\s\S]+?)(?<=\S)\*\*/g, "$1");
    const star = /(?<![\\*])\*(?=[^\s*])[^*]*?(?<=[^\s*])\*(?!\*)/.exec(withoutBold);
    if (star) fail(start + withoutBold.slice(0, star.index).split("\n").length - 1, "italic with * is not in the wiki markup set; bold is **text**");
    const underscore = /(?<![\p{L}\p{N}\\_])_{1,2}(?=[^\s_])[^_]*?(?<=[^\s_])_{1,2}(?![\p{L}\p{N}_])/u.exec(prose);
    if (underscore) fail(lineOf(prose, underscore), "emphasis with _ is not in the wiki markup set; bold is **text**");
  }

  // A table is a run of lines that start with a pipe.
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].trim().startsWith("|")) continue;
    const start = index;
    while (index + 1 < lines.length && lines[index + 1].trim().startsWith("|")) index += 1;
    const rows = lines.slice(start, index + 1).map(tableCells);
    if (rows.length < 2 || !rows[1].every((cell) => TABLE_DELIMITER_CELL.test(cell))) {
      fail(start, "table has no delimiter row (| --- | --- |) under its first row");
      continue;
    }
    rows.forEach((cells, row) => {
      if (row > 0 && cells.length !== rows[0].length) fail(start + row, `table row has ${cells.length} cell(s), the first row has ${rows[0].length}`);
    });
  }

  return errors;
}

export function checkDocs(root = DEFAULT_ROOT) {
  const errors = [];
  const stale = [];
  const facts = repoFacts(root);
  const lock = readLock(root);
  const pages = pageFiles(root);
  if (pages.length === 0) errors.push("docs/: no pages found");
  const orders = new Map();

  // The site address of a page is its file name without the extension.
  const names = new Map();
  for (const page of pages) {
    const name = path.posix.basename(page, ".md").toLowerCase();
    if (names.has(name)) errors.push(`${page}: file name "${name}" is already used by ${names.get(name)}; the site address is the file name`);
    else names.set(name, page);
  }

  for (const page of pages) {
    const text = fs.readFileSync(path.join(root, page), "utf8");
    const { meta, body } = parsePage(text);
    if (!meta) {
      errors.push(`${page}: no frontmatter`);
      continue;
    }
    for (const key of ["title", "order", "summary"]) if (!meta[key] || Array.isArray(meta[key])) errors.push(`${page}: frontmatter needs ${key}`);
    if (Object.hasOwn(meta, "tagline") && (!meta.tagline || Array.isArray(meta.tagline))) errors.push(`${page}: frontmatter needs tagline`);
    if (page !== "docs/README.md" && !SECTIONS.includes(meta.section)) errors.push(`${page}: section must be one of ${SECTIONS.join(", ")}`);
    if (meta.order && !Array.isArray(meta.order)) {
      if (!/^\d+$/.test(meta.order)) errors.push(`${page}: order must be a whole number`);
      // The site shows the record with order 0 as the start page and keeps it out of the menu.
      // The order is written exactly "0": the wiki sync program refuses leading zeros.
      else if (page === "docs/README.md" && String(meta.order) !== "0") errors.push(`${page}: the start page must have order 0, it has ${meta.order}`);
      else if (page !== "docs/README.md" && Number(meta.order) === 0) errors.push(`${page}: order 0 belongs to the start page docs/README.md alone`);
      else if (orders.has(meta.order)) errors.push(`${page}: order ${meta.order} is already used by ${orders.get(meta.order)}`);
      else orders.set(meta.order, page);
    }
    const sources = Array.isArray(meta.sources) ? meta.sources : [];
    if (sources.length === 0) errors.push(`${page}: frontmatter needs at least one entry in sources`);
    for (const source of sources) {
      if (sourceText(root, source) === null) errors.push(`${page}: source ${source} does not exist`);
    }

    const masked = maskPage(text);
    const { firstLine } = masked;
    const counted = countMarks(masked.lines);
    for (const mark of counted.marks) {
      if (!(mark.key in facts.counts)) errors.push(`${page}:${mark.index + 1}: unknown count "${mark.key}"`);
      else if (mark.value !== String(facts.counts[mark.key])) errors.push(`${page}:${mark.index + 1}: count ${mark.key} says ${mark.value}, the repository has ${facts.counts[mark.key]}; run node scripts/docs-check.mjs --write`);
    }
    // The body's malformed marks are reported with the rest of its markup.
    for (const index of counted.malformed) if (index + 1 < firstLine) errors.push(`${page}:${index + 1}: ${MALFORMED_COUNT}`);

    errors.push(...markupErrors(page, body, firstLine));

    const resolved = [];
    for (const { index, target } of links(masked.lines.slice(firstLine - 1))) {
      // Section, external, absolute and outbound links are judged as markup.
      if (target.startsWith("#") || target.startsWith("/") || isExternal(target) || landing(page, target) === null) continue;
      let file;
      try {
        file = landing(page, decodeURIComponent(target));
      } catch {
        errors.push(`${page}:${firstLine + index}: link ${target} has a malformed % escape`);
        continue;
      }
      if (file === null || !fs.existsSync(path.join(root, file))) errors.push(`${page}:${firstLine + index}: link ${target} points to a missing file`);
      else resolved.push(file);
    }

    const coverage = COVERAGE[page];
    if (coverage) {
      const expected = facts[coverage.key];
      const listed = resolved.filter((file) => file.startsWith(coverage.prefix));
      for (const file of expected) {
        const times = listed.filter((entry) => entry === file).length;
        if (times === 0) errors.push(`${page}: ${file} has no row; add one with a short description`);
        if (times > 1) errors.push(`${page}: ${file} is listed ${times} times`);
      }
    }

    const recorded = lock.pages?.[page];
    const existing = sources.filter((source) => sourceText(root, source) !== null);
    if (!recorded || JSON.stringify(Object.keys(recorded.sources ?? {}).sort()) !== JSON.stringify([...existing].sort())) {
      errors.push(`${page}: sources are not recorded in ${LOCK_FILE}; after reading the page against them run node scripts/docs-check.mjs --stamp ${page}`);
    } else {
      const changed = existing.filter((source) => recorded.sources[source] !== sha256(root, source));
      if (changed.length) stale.push({ page, version: recorded.version, changed });
    }
  }

  for (const page of Object.keys(lock.pages ?? {})) {
    if (!pages.includes(page)) errors.push(`${LOCK_FILE}: ${page} is recorded but the page is gone; run node scripts/docs-check.mjs --stamp`);
  }
  for (const page of Object.keys(COVERAGE)) if (!pages.includes(page)) errors.push(`${page}: reference page is missing`);

  return { errors, stale, pages, facts };
}

export function writeCounts(root = DEFAULT_ROOT) {
  const { counts } = repoFacts(root);
  const changed = [];
  for (const page of pageFiles(root)) {
    const file = path.join(root, page);
    const text = fs.readFileSync(file, "utf8");
    // Only the number of a well-formed mark outside code is ever rewritten.
    const lines = text.split("\n");
    const marks = countMarks(maskPage(text).lines).marks.filter((mark) => mark.key in counts);
    for (const mark of marks.reverse()) lines[mark.index] = `${lines[mark.index].slice(0, mark.start)}${counts[mark.key]}${lines[mark.index].slice(mark.end)}`;
    const next = lines.join("\n");
    if (next !== text) {
      fs.writeFileSync(file, next);
      changed.push(page);
    }
  }
  return changed;
}

function version(root) {
  try {
    return fs.readFileSync(path.join(root, "VERSION"), "utf8").trim();
  } catch {
    return "";
  }
}

// Records that the named pages (all pages when none are named) were read
// against their sources as they are now.
export function stamp(root = DEFAULT_ROOT, only = []) {
  const lock = readLock(root);
  const pages = pageFiles(root);
  const targets = only.length ? only.map((page) => posix(path.relative(root, path.resolve(root, page)))) : pages;
  const next = {};
  for (const page of pages) {
    if (!targets.includes(page)) {
      if (lock.pages?.[page]) next[page] = lock.pages[page];
      continue;
    }
    const { meta } = parsePage(fs.readFileSync(path.join(root, page), "utf8"));
    const sources = {};
    for (const source of Array.isArray(meta?.sources) ? [...meta.sources].sort() : []) {
      if (sourceText(root, source) !== null) sources[source] = sha256(root, source);
    }
    next[page] = { version: version(root), sources };
  }
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.writeFileSync(path.join(root, LOCK_FILE), `${JSON.stringify({ pages: next }, null, 2)}\n`);
  return targets.filter((page) => pages.includes(page));
}

function main(argv) {
  let root = DEFAULT_ROOT;
  const at = argv.indexOf("--root");
  if (at !== -1) {
    if (!argv[at + 1]) {
      console.error("--root needs a directory");
      return 2;
    }
    root = path.resolve(argv[at + 1]);
    argv = [...argv.slice(0, at), ...argv.slice(at + 2)];
  }
  const [mode, ...rest] = argv;
  if (mode === "--help" || mode === "-h") {
    console.log("Usage: node scripts/docs-check.mjs [--root <dir>] [--write | --stamp [page ...]]");
    console.log("  (no option)  check docs/ against the repository");
    console.log("  --write      rewrite repo counts in the pages");
    console.log("  --stamp      record that pages were read against their current sources");
    console.log("  --root <dir> work on the repository in <dir>, not on the one this script is in");
    return 0;
  }
  if (mode === "--write") {
    const changed = writeCounts(root);
    console.log(changed.length ? `Docs: counts updated in ${changed.join(", ")}` : "Docs: counts already match");
    return 0;
  }
  if (mode === "--stamp") {
    const done = stamp(root, rest);
    console.log(`Docs: recorded sources for ${done.length} page(s)`);
    return 0;
  }
  if (mode) {
    console.error(`Unknown argument: ${mode}`);
    return 2;
  }
  const { errors, stale, pages } = checkDocs(root);
  for (const entry of stale) console.log(`Docs: ${entry.page} may be out of date, changed since ${entry.version || "last check"}: ${entry.changed.join(", ")}`);
  if (errors.length) {
    for (const error of errors) console.error(error);
    console.error(`Docs: ${errors.length} problem(s) in ${pages.length} page(s); FAIL`);
    return 1;
  }
  console.log(`Docs: ${pages.length} pages; ${stale.length} to re-read; PASS`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
